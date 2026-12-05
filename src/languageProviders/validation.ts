// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as vscode from 'vscode';
import { DefDocument, DefElementNode, getDirectChildElement, getDirectChildElements, getScalarChildValue } from '../backend/defParser';
import { analyzeEntitiesXml } from '../backend/entitiesXmlAnalysis';
import { getOrParseDocumentSync } from '../backend/documentStore';
import { getKodeCoreShadowGate, serveDiagnosticsFromRust, shadowObserveDefDocument, type LspDiagnosticReportFace } from '../backend/kodeCoreShadowFaces';
import { analyzeDefDocumentInRust, type DefAnalysisFinding } from '../backend/defAnalyzer';
import { collectDefPythonParityInput } from '../backend/defPythonParity';
import { computeTypesXmlStructureFindings, type PreloadedRegistryName } from '../backend/typesXmlStructureCheck';
import {
  computePersistentEntityCallFindings,
  PERSISTENT_ENTITY_CALL_DIAGNOSTIC_CODE
} from '../backend/persistentEntityCallCheck';
import { getEntityCustomTypesSnapshot, getWorkspaceRootForDocument } from '../definitionWorkspace';
import { DETAIL_LEVELS, KBENGINE_FLAGS } from '../backend/kbengineMetadata';
import { FLAG_DOMAIN_ALIAS, normalizeFlagTokens } from '../generated/flagDomains';
import { ALLOWED_TOP_LEVEL_SECTIONS, KBEngineSectionName, createNodeRange, getLanguageFeatureConfig, getNodeValue, getSectionLabel, parseDefAst, pushDiagnosticForNodeValue, toSectionName, visitElementNodes } from './shared';
import { ENTITY_BASE_DATA_FLAGS, ENTITY_CELL_DATA_FLAGS, ENTITY_CLIENT_DATA_FLAGS, KnownTypeContext, PROPERTY_SCOPE_LABELS, PropertyScope, getKnownTypeContext } from './completion';
import { resolveCustomTypeReference } from './navigation';
export function validateDocument(
  document: vscode.TextDocument,
  diagnostics: vscode.DiagnosticCollection
): void {
  const featureConfig = getLanguageFeatureConfig();
  if (!featureConfig.enableDiagnostics) {
    diagnostics.delete(document.uri);
    return;
  }

  const diagnosticsList: vscode.Diagnostic[] = [];

  // batch 92 performance optimization: scalar validation and structure validation share one parseDefAst result.
  // parseDefDocument is deterministic over the same text; the two phases each parsed it before,
  // doubling the pure parsing overhead on large .def documents.
  const ast = parseDefAst(document);
  validateScalarTagValues(document, diagnosticsList, featureConfig, ast);
  if (featureConfig.enableStructureDiagnostics) {
    validateDefStructure(document, diagnosticsList, featureConfig, ast);
  }

  diagnostics.set(document.uri, diagnosticsList);
  // Phase2 first slice: shadow dual-track comparison (diagnostics face) + corpus mirror leg. fire-and-forget,
  // reads only diagnosticsList's comparable face, never changes the collection's content.
  shadowObserveDefDocument(document, diagnosticsList);
  // Rust lint registry consumer leg: merges analyzeDef's analysis findings (Rust face) into diagnostics as a union.
  // fire-and-forget + version guard + zero overhead in default ts mode (see observeRustDefFindings).
  observeRustDefFindings(document, diagnostics);
  // diagnostics-face rust service leg (2026-11-08 user order "switch directly to rust", the last slice of the service face):
  // the TS synchronous face lands first (initial paint stays zero-latency); the Rust face arrives async and replaces by message key
  // its own codes, keeping foreign codes (lint union / missingPythonFile). Zero overhead outside the service track.
  serveRustDiagnosticsFace(document, diagnostics, featureConfig);
  // RUST-177: def property Persistent×ENTITYCALL silent degradation (appended to the main collection,
  // not in the comparison input face, see the function note)
  appendPersistentEntityCallDiagnostics(document, diagnostics);
}

// ---- diagnostics-face rust service leg -----------------------------------------------------
// Rust face = the full validateDocument set reproducible from the corpus (three scalar codes: unknown Type reference/
// unknown Flags/unknown DetailLevel + structure codes: duplicate definition/missing <Type>/<Flags>).
// the message text is byte-identical with TS (locked by golden comparison), so the message key is the "code" key:
// the merge = any TS-face item with the same text as Rust yields (the Rust version lands); foreign codes (lint union,
// missingPythonFile on-disk probing) are kept as-is.

/** LSP severity → vscode.DiagnosticSeverity (-1; 1=Error…3=Information) */
export const lspSeverityToVscode = (severity: number): vscode.DiagnosticSeverity => {
  if (severity < 1 || severity > 3) {
    return vscode.DiagnosticSeverity.Error;
  }
  return severity - 1;
};

/**
 * merge formula (idempotent): the TS face drops items whose text matches Rust (they yield); the Rust face lands whole,
 * but items matching a kept item's text do not land twice (defensive: when the two tracks' texts accidentally coincide, the TS version wins,
 * zero visual change). Re-entry stable: the Rust face is a full replacement of its own codes; repeated arrivals do not stack.
 */
export function mergeRustDiagnosticsFace(
  existing: readonly vscode.Diagnostic[],
  report: LspDiagnosticReportFace
): vscode.Diagnostic[] {
  const rustMessages = new Set(report.items.map(item => item.message));
  const kept = existing.filter(diagnostic => !rustMessages.has(diagnostic.message));
  const keptMessages = new Set(kept.map(diagnostic => diagnostic.message));
  const additions = report.items
    .filter(item => !keptMessages.has(item.message))
    .map(item =>
      new vscode.Diagnostic(
        new vscode.Range(
          item.range.start.line,
          item.range.start.character,
          item.range.end.line,
          item.range.end.character
        ),
        item.message,
        lspSeverityToVscode(item.severity)
      )
    );
  return [...kept, ...additions];
}

/** The Rust face aligns with the default all-on corpus; any sub-switch off → the TS face and Rust face are no longer isomorphic, and the whole face falls back to TS. */
export function rustDiagnosticsFaceGateOpen(
  featureConfig: ReturnType<typeof getLanguageFeatureConfig>
): boolean {
  return (
    featureConfig.enableStructureDiagnostics &&
    featureConfig.diagnosticsCheckUnknownFlags &&
    featureConfig.diagnosticsCheckUnknownDetailLevels &&
    featureConfig.diagnosticsCheckUnknownTypes &&
    featureConfig.diagnosticsCheckDuplicateDefinitions &&
    featureConfig.diagnosticsCheckMissingPropertyFields
  );
}

/**
 * diagnostics-face rust service leg: after validateDocument's synchronous face settles, an async request is issued. Within the
 * version guard (document.version untouched at arrival) the collection lands by the merge formula; Rust failure/null
 * (non-.def/outside the service track) does not land — the TS set is kept. Arrival order is insensitive between the lint leg and this leg:
 * each leg's get→merge→set completes atomically within one microtask; the earlier arrival's output is the later arrival's
 * existing, neither swallowing the other.
 */
export function serveRustDiagnosticsFace(
  document: vscode.TextDocument,
  diagnostics: vscode.DiagnosticCollection,
  featureConfig: ReturnType<typeof getLanguageFeatureConfig>
): void {
  const gate = getKodeCoreShadowGate();
  if (!gate || !gate.serveFromRust() || !rustDiagnosticsFaceGateOpen(featureConfig)) {
    return;
  }
  const version = document.version;
  void serveDiagnosticsFromRust(document)
    .then(report => {
      if (!report || document.version !== version) {
        return;
      }
      const existing = diagnostics.get(document.uri) ?? [];
      diagnostics.set(document.uri, mergeRustDiagnosticsFace(existing, report));
    })
    .catch(() => undefined);
}

/**
 * Python-side rust diagnostics leg (DEMO-GAME-026-GAP-B): the create-params
 * face has no TS parallel (unlike the .def face, whose mirror gate keeps the
 * def feature switches coupled), so the leg gates only on the serve track
 * and merges by the same message-key formula. Fired from the python publish
 * arm; version guard identical to the .def leg.
 */
export function serveRustPythonDiagnosticsFace(
  document: vscode.TextDocument,
  diagnostics: vscode.DiagnosticCollection
): void {
  const gate = getKodeCoreShadowGate();
  if (!gate || !gate.serveFromRust()) {
    return;
  }
  const version = document.version;
  void serveDiagnosticsFromRust(document)
    .then(report => {
      if (!report || document.version !== version) {
        return;
      }
      const existing = diagnostics.get(document.uri) ?? [];
      diagnostics.set(document.uri, mergeRustDiagnosticsFace(existing, report));
    })
    .catch(() => undefined);
}

// Rust lint registry consumer leg (validateDocument side): merges the analysis findings of `$/kode/lint/analyzeDef`
// into the diagnostics collection as a union. Only analysis finding codes validateDocument does not cover are unioned
// (phantom-type / duplicate-type-tag / heavy-sync-broadcast /
// redundant-detail-level / invalid-identifier / method-property-collision /
// engine-limited-name / inherited-name-collision) — structure codes (unknown-type-
// reference / unknown-flag-value / unknown-detail-level / duplicate-definition /
// missing-flags / missing-type) are produced fresh by validateDefStructure; landing them twice would
// double-report. Default ts mode (no serverPath configured / backend=ts) is a zero-overhead pass-through.
export const RUST_LIVE_MERGE_CODES = new Set<string>([
  'phantom-type',
  'duplicate-type-tag',
  'heavy-sync-broadcast',
  'redundant-detail-level',
  'invalid-identifier',
  'method-property-collision',
  'engine-limited-name',
  'inherited-name-collision',
  // C-19: def↔Python method consistency (warning; the two-way related locating is converted in
  // mergeRustDefFindings to relatedInformation).
  'def-method-missing-in-python',
  // CREATE-05: creation-API params cellData special key not a dict literal
  // (error; .py face, not covered by validateDocument's def validation, no double-report face).
  'create-params-celldata-not-dict'
]);

export const toDiagnosticSeverity = (severity: DefAnalysisFinding['severity']): vscode.DiagnosticSeverity =>
  severity === 'error'
    ? vscode.DiagnosticSeverity.Error
    : severity === 'warning'
      ? vscode.DiagnosticSeverity.Warning
      : vscode.DiagnosticSeverity.Information;

export function observeRustDefFindings(
  document: vscode.TextDocument,
  diagnostics: vscode.DiagnosticCollection
): void {
  const gate = getKodeCoreShadowGate();
  if (!gate || gate.mode === 'ts') {
    return;
  }
  const version = document.version;
  // C-19: def↔Python consistency inputs are gathered fresh in the standard layout (open buffers read from disk first);
  // non-scripts/entity_defs layout → null, the Rust parity rules produce nothing. Gathering failure
  // (on-disk anomaly) does not block the diagnostics face; falls back to zero output (Rust rules not verified).
  let pythonParity: unknown;
  try {
    pythonParity = collectDefPythonParityInput(document.fileName) ?? undefined;
  } catch {
    pythonParity = undefined;
  }
  // empty inheritedNames: the live validation side unions only single-file analysis findings; the inheritance-chain same-name is handled by the batch analysis command
  // (kbengine.def.analyze), avoiding ancestor-closure disk I/O on every keystroke.
  void analyzeDefDocumentInRust(document.getText(), new Map(), { pythonParity })
    .then(findings => {
      if (!findings || findings.length === 0) {
        return;
      }
      if (document.version !== version) {
        return;
      }
      const existing = diagnostics.get(document.uri) ?? [];
      const rustDiags = mergeRustDefFindings(document, findings, existing);
      if (rustDiags.length > 0) {
        diagnostics.set(document.uri, [...existing, ...rustDiags]);
      }
    })
    .catch(() => undefined);
}

export function mergeRustDefFindings(
  document: vscode.TextDocument,
  findings: DefAnalysisFinding[],
  existing: readonly vscode.Diagnostic[]
): vscode.Diagnostic[] {
  // diagnostics at the same position with the same text are not landed twice (cross-response idempotence: re-entry/repeated probes do not stack).
  const existingKeys = new Set(
    existing.map(
      diag =>
        `${diag.range.start.line}:${diag.range.start.character}:${diag.message}`
    )
  );
  const seen = new Set<string>();
  const out: vscode.Diagnostic[] = [];
  for (const item of findings) {
    if (!RUST_LIVE_MERGE_CODES.has(item.check)) {
      continue;
    }
    const key = `${item.check}:${item.offset}:${item.message}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const start = document.positionAt(item.offset);
    const end = document.positionAt(item.offset + item.length);
    const diag = new vscode.Diagnostic(
      new vscode.Range(start, end),
      item.message,
      toDiagnosticSeverity(item.severity)
    );
    // C-19 two-way locating: target Python file + class name → relatedInformation
    // (vscode face; CodeAction locates the target file through the same face, no re-parse needed).
    if (item.related) {
      const relatedUri = vscode.Uri.file(item.related.file);
      diag.relatedInformation = [
        new vscode.DiagnosticRelatedInformation(
          new vscode.Location(relatedUri, new vscode.Range(0, 0, 0, 0)),
          item.related.className
        )
      ];
    }
    const positionKey = `${diag.range.start.line}:${diag.range.start.character}:${diag.message}`;
    if (existingKeys.has(positionKey)) {
      continue;
    }
    out.push(diag);
  }
  return out;
}

// ---- RUST-142 push consumer face ---------------------------------------------------
// the server push face `$/kode/publishDiagnostics` carries a finding-shaped payload (same shape as
// analyzeDef; uri = mirror leg's original string = document.uri.fsPath). The bridge's onNotification
// extension slot (PR-003) lands this consumer face. Routing by layer: localSyntax (the only layer with a Rust true source)
// merges into the main collection via mergeRustDefFindings (same idempotence/version guard as the pull leg);
// the semantic/engineCompat/runtimeConfig three families enter the table after their own lanes are wired
// (honest boundary). C-19 (def-method-missing-in-python) inputs are gathered on the TS side;
// the Rust push runs with default parity inputs and produces nothing; still covered by observeRustDefFindings'
// pull leg (push/pull same-key idempotence, no double report).

/** `$/kode/publishDiagnostics` payload face (Rust-side ServerNotification.params). */
export interface RustDiagnosticsPushParams {
  /** client original string (mirror leg = document.uri.fsPath) */
  uri: string;
  version: number | null;
  layer: string;
  findings: DefAnalysisFinding[];
}

/** push consumer face: with the document present and within the version guard, the collection lands by the merge formula (idempotent). */
export function applyRustDiagnosticsPush(
  params: RustDiagnosticsPushParams,
  diagnostics: vscode.DiagnosticCollection,
  textDocuments: readonly vscode.TextDocument[]
): void {
  if (params.layer !== 'localSyntax' || typeof params.version !== 'number') {
    return;
  }
  const document = textDocuments.find(doc => doc.uri.fsPath === params.uri);
  if (!document || document.version !== params.version) {
    return; // closed/late stale versions are discarded (same caliber as the pull leg's version guard).
  }
  const existing = diagnostics.get(document.uri) ?? [];
  const rustDiags = mergeRustDefFindings(document, params.findings, existing);
  if (rustDiags.length > 0) {
    diagnostics.set(document.uri, [...existing, ...rustDiags]);
  }
}

/**
 * bridge assembly: gate notification callback → localSyntax findings merged into the main collection.
 * textDocuments injected (vscode.workspace.textDocuments; test doubles may inject).
 */
export function wireDiagnosticsPush(
  gate: {
    setNotificationHandler(
      handler: ((notification: { method: string; params?: unknown }) => void) | null
    ): void;
  },
  diagnostics: vscode.DiagnosticCollection,
  textDocuments: () => readonly vscode.TextDocument[]
): void {
  gate.setNotificationHandler(notification => {
    if (notification.method !== '$/kode/publishDiagnostics') {
      return;
    }
    const params = notification.params as RustDiagnosticsPushParams | undefined;
    if (!params) {
      return;
    }
    applyRustDiagnosticsPush(params, diagnostics, textDocuments());
  });
}

// entities.xml manifest diagnostics (source-analysis design D3): same-name duplicate entries are silently merged by the engine keeping the first,
// (entitydef.cpp:255-262); this is the collection-landing face linked to document events;
// the switch is shared with validateDocument's kbengine.enableDiagnostics.
// PR6 A6-3: analysis results go through documentStore's synchronized parse cache, namespaced and versioned —
// same-version repeated validation hits the cache directly (analyzeEntitiesXml not rerun); version advance
// invalidates old slots wholesale via the snapshot mechanism; a version-less stand-in computes fresh each time (same cost as before).
export function validateEntitiesXmlDocument(
  document: vscode.TextDocument,
  diagnostics: vscode.DiagnosticCollection
): void {
  const featureConfig = getLanguageFeatureConfig();
  if (!featureConfig.enableDiagnostics) {
    diagnostics.delete(document.uri);
    return;
  }

  const { result: findings } = getOrParseDocumentSync(
    document,
    text => analyzeEntitiesXml(text),
    'entities-analysis'
  );

  diagnostics.set(
    document.uri,
    findings.map(item => {
      const start = document.positionAt(item.offset);
      const end = document.positionAt(item.offset + item.length);
      return new vscode.Diagnostic(
        new vscode.Range(start, end),
        item.message,
        vscode.DiagnosticSeverity.Warning
      );
    })
  );
}

// types.xml structural integrity diagnostics (RUST-177/KBE-007): alias load-order sensitivity (forward references/
// cycles), the reserved `_` prefix, redefinition (Warning, non-fatal in the engine), missing/unknown ARRAY <of>,
// FIXED_DICT structure (missing Properties/field missing Type=Warning/unknown field type)
// and FD field ENTITYCALL silently demoting persistence. Engine true-source anchors are in the module header note
// (src/backend/typesXmlStructureCheck.ts). Same style as the entities.xml face: shares the
// main collection; the switch shares kbengine.enableDiagnostics with validateDocument;
// analysis results go through documentStore's namespaced version cache ('types-analysis').
export function validateTypesXmlDocument(
  document: vscode.TextDocument,
  diagnostics: vscode.DiagnosticCollection
): void {
  const featureConfig = getLanguageFeatureConfig();
  if (!featureConfig.enableDiagnostics) {
    diagnostics.delete(document.uri);
    return;
  }

  const { result: findings } = getOrParseDocumentSync(
    document,
    text => computeTypesXmlStructureFindings(text),
    'types-analysis'
  );

  diagnostics.set(
    document.uri,
    findings.map(item => {
      const start = document.positionAt(item.offset);
      const end = document.positionAt(item.offset + item.length);
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(start, end),
        item.message,
        item.severity === 'warning'
          ? vscode.DiagnosticSeverity.Warning
          : vscode.DiagnosticSeverity.Error
      );
      diagnostic.code = item.code;
      return diagnostic;
    })
  );
}

// alias.xml structural integrity diagnostics (KODE-SYN-003): the same check core as types.xml
// (computeTypesXmlStructureFindings); the difference is only the loading context — the engine loads
// types.xml first and then alias.xml in one pass (datatypes.cpp loadTypes call order); the alias document domain
// preloads types.xml registered names (names + pointers only; filtered to alias.xml origin: alias entries are judged
// within this file's domain by this file's load order; cross-file references accept only types.xml — alias→later
// alias forward references remain an engine abort face). Unsaved edits double channel: this file validates by
// buffer text; a dirty types.xml takes effect immediately through getEntityCustomTypesSnapshot's open-version
// advance. The switch and cache namespace ('alias-analysis') match the types face.
export function validateAliasXmlDocument(
  document: vscode.TextDocument,
  diagnostics: vscode.DiagnosticCollection
): void {
  const featureConfig = getLanguageFeatureConfig();
  if (!featureConfig.enableDiagnostics) {
    diagnostics.delete(document.uri);
    return;
  }

  const { result: findings } = getOrParseDocumentSync(
    document,
    text => computeTypesXmlStructureFindings(text, typesXmlRegistryNamesForDocument(document)),
    'alias-analysis'
  );

  diagnostics.set(
    document.uri,
    findings.map(item => {
      const start = document.positionAt(item.offset);
      const end = document.positionAt(item.offset + item.length);
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(start, end),
        item.message,
        item.severity === 'warning'
          ? vscode.DiagnosticSeverity.Warning
          : vscode.DiagnosticSeverity.Error
      );
      diagnostic.code = item.code;
      return diagnostic;
    })
  );
}

/** types.xml preloaded registration face for the alias.xml document domain (names + pointers; empty without a workspace context) */
function typesXmlRegistryNamesForDocument(
  document: vscode.TextDocument
): PreloadedRegistryName[] {
  const root = getWorkspaceRootForDocument(document) ?? '';
  if (!root) {
    return [];
  }
  return getEntityCustomTypesSnapshot(root)
    .filter(info => !info.filePath.endsWith('alias.xml'))
    .map(info => ({
      name: info.name,
      // extractCustomTypeAliasType's empty-pointer sentinel 'ALIAS' restores to an empty string:
      // the engine's getDataType("") for an empty pointer is guaranteed to miss; the sentinel word must not look falsely resolvable
      target: info.aliasType === 'ALIAS' ? '' : info.aliasType
    }));
}

// .def property Persistent×ENTITYCALL silent-degradation diagnostics (RUST-177/KBE-007 diagnostics face,
// "non-serializable field" sub-item): after validateDocument's main face settles, **appended into the main
// collection** — not into diagnosticsList (that is the Rust-reproducible face for comparison/service legs;
// this code is not in it, keeping the shadow-comparison input shape unchanged, sharing with lint union/missingPythonFile
// the "foreign codes kept" architecture). The types.xml registry snapshot and consumers like scalarAssign
// share one source (getEntityCustomTypesSnapshot); an empty registry (unparseable) fabricates no diagnostics.
// re-entry idempotence: remove this code's old items first, then append.
export function appendPersistentEntityCallDiagnostics(
  document: vscode.TextDocument,
  diagnostics: vscode.DiagnosticCollection
): void {
  const featureConfig = getLanguageFeatureConfig();
  if (!featureConfig.enableDiagnostics) {
    return;
  }
  const customTypes = getEntityCustomTypesSnapshot(getWorkspaceRootForDocument(document) ?? '');
  if (customTypes.length === 0) {
    return; // types.xml unparseable: registry empty, no diagnostics fabricated
  }
  const findings = computePersistentEntityCallFindings(document.getText(), customTypes);
  // a real DiagnosticCollection always has get; test doubles may be minimal stubs with only set/delete
  // — without get, existing items cannot be read; the zero-finding old-item cleanup face is skipped (no throw)
  const hasGet = typeof diagnostics.get === 'function';
  if (findings.length === 0) {
    // zero findings still land: clear any old items of this code possibly left by the last round (fix the alias and the diagnostic disappears)
    if (!hasGet) {
      return;
    }
    const existing = diagnostics.get(document.uri) ?? [];
    const kept = existing.filter(diagnostic => diagnostic.code !== PERSISTENT_ENTITY_CALL_DIAGNOSTIC_CODE);
    if (kept.length !== existing.length) {
      diagnostics.set(document.uri, kept);
    }
    return;
  }
  const existing = hasGet ? diagnostics.get(document.uri) ?? [] : [];
  const kept = existing.filter(diagnostic => diagnostic.code !== PERSISTENT_ENTITY_CALL_DIAGNOSTIC_CODE);
  const additions = findings.map(item => {
    const diagnostic = new vscode.Diagnostic(
      new vscode.Range(document.positionAt(item.offset), document.positionAt(item.offset + item.length)),
      item.message,
      vscode.DiagnosticSeverity.Warning
    );
    diagnostic.code = PERSISTENT_ENTITY_CALL_DIAGNOSTIC_CODE;
    return diagnostic;
  });
  diagnostics.set(document.uri, [...kept, ...additions]);
}

export function validateScalarTagValues(
  document: vscode.TextDocument,
  diagnosticsList: vscode.Diagnostic[],
  featureConfig: ReturnType<typeof getLanguageFeatureConfig>,
  ast: DefDocument | null
): void {
  if (!ast?.root) {
    return;
  }

  const knownTypeContext = getKnownTypeContext(document);
  const knownFlags = new Set(KBENGINE_FLAGS.map(flag => flag.name));
  const knownLevels = new Set(DETAIL_LEVELS);

  visitElementNodes(ast.root, node => {
    if (node.name === 'Type') {
      validateTypeNode(document, diagnosticsList, node, knownTypeContext, featureConfig);
      return;
    }

    if (node.name === 'Flags') {
      const rawValue = getNodeValue(node);
      const normalizedValue = rawValue.toUpperCase();
      if (featureConfig.diagnosticsCheckUnknownFlags && normalizedValue) {
        // KR-AUD-84: the engine looks up the whole string per single flag value, no word splitting. The '|' combined form gets its own
        // "engine does not support" diagnostic (same text as Rust's UnknownFlagValueRule).
        if (rawValue.includes('|')) {
          pushDiagnosticForNodeValue(
            document,
            diagnosticsList,
            node,
            rawValue,
            `未知的 KBEngine Flags 值: ${rawValue}。引擎按单个映射值整串查表，不支持 '|' 组合形态；请改为单个词表值。`,
            vscode.DiagnosticSeverity.Error
          );
        } else if (!knownFlags.has(normalizedValue)) {
          pushDiagnosticForNodeValue(
            document,
            diagnosticsList,
            node,
            rawValue,
            `未知的 KBEngine Flags 值: ${rawValue}。KBEngine 源码按单个映射值解析 <Flags>，不支持此写法。`,
            vscode.DiagnosticSeverity.Error
          );
        }
      }
      return;
    }

    if (node.name === 'DetailLevel') {
      const value = getNodeValue(node);
      if (featureConfig.diagnosticsCheckUnknownDetailLevels && value && !knownLevels.has(value)) {
        pushDiagnosticForNodeValue(
          document,
          diagnosticsList,
          node,
          value,
          `未知的 DetailLevel: ${value}`,
          vscode.DiagnosticSeverity.Error
        );
      }
    }
  });
}

export function validateDefStructure(
  document: vscode.TextDocument,
  diagnosticsList: vscode.Diagnostic[],
  featureConfig: ReturnType<typeof getLanguageFeatureConfig>,
  ast: DefDocument | null
): void {
  const root = ast?.root;
  if (!root) {
    return;
  }

  for (const sectionNode of getDirectChildElements(root)) {
    const sectionName = toSectionName(sectionNode.name);
    if (!sectionName || !ALLOWED_TOP_LEVEL_SECTIONS.has(sectionName)) {
      continue;
    }

    validateSectionStructure(document, diagnosticsList, sectionNode, sectionName, featureConfig);
  }
}

// IDE-NAV-013: stable code for unregistered-type diagnostics — the Code Action side reconciles candidates by it,
// not by matching the message string (text evolution does not move the contract).
export const UNKNOWN_TYPE_DIAGNOSTIC_CODE = 'kbengine.unknownType';

export function validateTypeNode(
  document: vscode.TextDocument,
  diagnosticsList: vscode.Diagnostic[],
  typeNode: DefElementNode,
  knownTypeContext: KnownTypeContext,
  featureConfig: ReturnType<typeof getLanguageFeatureConfig>
): void {
  const value = getNodeValue(typeNode);
  if (!value || getDirectChildElements(typeNode).length > 0 || !featureConfig.diagnosticsCheckUnknownTypes) {
    return;
  }

  const typeCandidateRegex = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;
  let typeCandidateMatch: RegExpExecArray | null;

  while ((typeCandidateMatch = typeCandidateRegex.exec(value)) !== null) {
    const candidate = typeCandidateMatch[0];
    if (knownTypeContext.builtins.has(candidate) || knownTypeContext.entityTypes.has(candidate)) {
      continue;
    }

    const customTypeResolution = resolveCustomTypeReference(document, candidate, knownTypeContext.customTypes);
    if (customTypeResolution.status === 'resolved' || customTypeResolution.status === 'unverifiable') {
      continue;
    }

    if (customTypeResolution.status === 'missingPythonFile') {
      pushDiagnosticForNodeValue(
        document,
        diagnosticsList,
        typeNode,
        candidate,
        `自定义类型 ${candidate} 已在 types.xml 中注册，但未找到对应的 user_type Python 文件，请检查 user_type/${candidate}.py`,
        vscode.DiagnosticSeverity.Warning
      );
      continue;
    }

    // unreachable (batch 64 verdict): CustomTypeResolutionStatus has four values; resolved/
    // unverifiable/missingPythonFile are exhausted by the three continue branches above; reaching here means
    // missingTypeRegistration. The exact single-line range removes only that if's branch entry;
    // diagnostic construction keeps the covered one counted in the denominator.
    /* istanbul ignore start */
    if (customTypeResolution.status === 'missingTypeRegistration') {
    /* istanbul ignore stop */
      pushDiagnosticForNodeValue(
        document,
        diagnosticsList,
        typeNode,
        candidate,
        `自定义类型 ${candidate} 未在 types.xml 中注册，请先在 types.xml 注册后再引用`,
        vscode.DiagnosticSeverity.Error,
        UNKNOWN_TYPE_DIAGNOSTIC_CODE
      );
    }
  }
}

export function validateSectionStructure(
  document: vscode.TextDocument,
  diagnosticsList: vscode.Diagnostic[],
  sectionNode: DefElementNode,
  sectionName: KBEngineSectionName,
  featureConfig: ReturnType<typeof getLanguageFeatureConfig>
): void {
  const seenSymbols = new Map<string, vscode.Range>();
  const seenPropertyScopes = new Map<string, Map<PropertyScope, vscode.Range>>();

  for (const symbolNode of getDirectChildElements(sectionNode)) {
    const symbolRange = createNodeRange(document, symbolNode);
    // interface section entries are text-form (`<interface>Name</interface>`; the tag is only one of four spellings):
    // identity comes from the node value (interface name) not the tag name — same tag different interfaces is a legal form
    // (an entity may carry multiple interfaces); dedup by tag name would falsely report the second interface as a duplicate.
    const symbolIdentity = sectionName === 'Interfaces' ? getNodeValue(symbolNode) : symbolNode.name;
    if (featureConfig.diagnosticsCheckDuplicateDefinitions && sectionName === 'Properties') {
      const propertyScopes = getPropertyFlagScopes(symbolNode);
      const seenScopes = seenPropertyScopes.get(symbolNode.name) || new Map<PropertyScope, vscode.Range>();

      for (const scope of propertyScopes) {
        const existing = seenScopes.get(scope);
        if (!existing) {
          continue;
        }

        diagnosticsList.push(new vscode.Diagnostic(
          symbolRange,
          `${getSectionLabel(sectionName)}中存在重复定义: ${symbolNode.name} (${describePropertyScope(scope)})`,
          vscode.DiagnosticSeverity.Warning
        ));
        diagnosticsList.push(new vscode.Diagnostic(
          existing,
          `${symbolNode.name} 在 ${getSectionLabel(sectionName)} 中已在 ${describePropertyScope(scope)} 作用域定义`,
          vscode.DiagnosticSeverity.Information
        ));
      }

      for (const scope of propertyScopes) {
        if (!seenScopes.has(scope)) {
          seenScopes.set(scope, symbolRange);
        }
      }

      if (propertyScopes.length > 0) {
        seenPropertyScopes.set(symbolNode.name, seenScopes);
      }
    } else {
      const existing = seenSymbols.get(symbolIdentity);
      if (featureConfig.diagnosticsCheckDuplicateDefinitions && existing) {
        diagnosticsList.push(new vscode.Diagnostic(
          symbolRange,
          `${getSectionLabel(sectionName)}中存在重复定义: ${symbolIdentity}`,
          vscode.DiagnosticSeverity.Warning
        ));
        diagnosticsList.push(new vscode.Diagnostic(
          existing,
          `${symbolIdentity} 在 ${getSectionLabel(sectionName)} 中已定义`,
          vscode.DiagnosticSeverity.Information
        ));
      } else {
        seenSymbols.set(symbolIdentity, symbolRange);
      }
    }

    if (sectionName === 'Properties' && featureConfig.diagnosticsCheckMissingPropertyFields) {
      validatePropertyStructure(document, diagnosticsList, symbolNode);
    }
  }
}

export function validatePropertyStructure(
  document: vscode.TextDocument,
  diagnosticsList: vscode.Diagnostic[],
  propertyNode: DefElementNode
): void {
  const propertyRange = createNodeRange(document, propertyNode);

  if (!getDirectChildElement(propertyNode, 'Type')) {
    diagnosticsList.push(new vscode.Diagnostic(
      propertyRange,
      `属性 ${propertyNode.name} 缺少 <Type> 定义`,
      vscode.DiagnosticSeverity.Error
    ));
  }

  if (!getDirectChildElement(propertyNode, 'Flags')) {
    // engine semantics (entitydef.cpp:1170-1178): a Properties section property missing <Flags> makes
    // loadDefPropertys ERROR+return false directly — the server cannot start, it is not "use the default
    // value". The hint gives writable values and common choices so the admiral fixes it in one go. (Only
    // component properties in the Components section have engine defaults BASE|CELL_PUBLIC|CLIENT; that path is not this check's business.)
    diagnosticsList.push(new vscode.Diagnostic(
      propertyRange,
      `属性 ${propertyNode.name} 缺少 <Flags> 定义 — 引擎会拒绝加载(entitydef.cpp 缺 flagsNode 即 return false,无默认值)。` +
        `常用: ALL_CLIENTS / BASE_AND_CLIENT / CELL_PUBLIC Own 系。组件属性(Components 段)才可省略(默认 BASE|CELL_PUBLIC|CLIENT)。`,
      vscode.DiagnosticSeverity.Error
    ));
  }
}

export function getPropertyFlagScopes(propertyNode: DefElementNode): PropertyScope[] {
  // per-token bucket judgment (normalizeFlagTokens splits `|` + aliases + legacy folding): a combined Flags
  // string (BASE | ALL_CLIENTS) misses every bucket in whole-string Set membership; the dedup check would be silently
  // skipped — kode leniently splits combined strings (def-flags §traps); only after splitting, per-token bucket landing lets
  // bucket-intersection dedup cover combined forms.
  const tokens = normalizeFlagTokens(getScalarChildValue(propertyNode, 'Flags') ?? '');
  if (tokens.length === 0) {
    return [];
  }

  const inSet = (set: Set<string>): boolean => tokens.some(token => set.has(token));
  const scopes: PropertyScope[] = [];
  if (inSet(ENTITY_BASE_DATA_FLAGS)) {
    scopes.push('base');
  }
  if (inSet(ENTITY_CELL_DATA_FLAGS)) {
    scopes.push('cell');
  }
  if (inSet(ENTITY_CLIENT_DATA_FLAGS)) {
    scopes.push('client');
  }
  return scopes;
}

export function normalizePropertyFlag(flags: string | undefined): string | undefined {
  const normalizedFlag = flags?.trim().toUpperCase();
  if (!normalizedFlag) {
    return undefined;
  }

  // g_entityFlagMapping's 12 entries (entitydef.cpp:161-174) alias normalization, same table as the
  // src/generated/flagDomains.ts single source — previously CELL normalization was missing,
  // so `<Flags>CELL</Flags>` domain judgment lost the cell face.
  return FLAG_DOMAIN_ALIAS[normalizedFlag] ?? normalizedFlag;
}

export function describePropertyScope(scope: PropertyScope): string {
  return PROPERTY_SCOPE_LABELS[scope];
}
