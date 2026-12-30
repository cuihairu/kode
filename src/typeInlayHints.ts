import * as vscode from 'vscode';
import type { EntityMappingManager } from './entityMapping';
import { findPythonSelfPropertyAccesses, propertyAccessKey } from './backend/propertyCodeLens';
import {
  getWorkspaceRootForDocument,
  resolveEntityArgType, resolveEntityAnnotationType,
  resolveEntityAnnotationTypeWithReason,
  resolveEntityFixedDictMember,
  runtimeClassDisplayAnnotationForTypeName,
  findDefinitionTextByCategory,
  defBufferStampForRoot
} from './definitionWorkspace';
import { PYTHON_TYPE_STUB_FALLBACK, resolveAnnotationTypeWithReason } from './pythonTypeStubs';
import { awaitDataDictIndexReady } from './languageProviders/pythonDefinition';
import { resolveSelfPropertyAnnotation, type DefPropertyLocator } from './backend/selfPropertyTypeInference';
import {
  findPythonReceiverCallArguments,
  type PythonReceiverCallWithArguments
} from './backend/pythonLanguageUtils';
import { getKbeAliases } from './kbeModuleIndex';
import { dataDictProcessDomain, dataDictSiteInDomain, pythonProcessFromPath } from './backend/pythonProcess';
import {
  GlobalDataDictIndex,
  extractModuleConstantBindings,
  findKbeDataDictAccesses,
  inferDataDictValueType,
  isKeyInsideLineComment,
  queryDataDictSitesForAccess,
  resolveScopeRoot
} from './globalDataIndex';
import { inferSelfAttributeFlow } from './backend/selfAttributeFlowTypes';
import { inferSelfAttributeFlowFromRust, inferSelfAttributeFlowFromRustBatch, type SelfAttributeFlowFace } from './backend/selfAttributeFlowRust';
import {
  cellScriptRoleAndEntity,
  collectCellDataDefUniverse,
  fetchCellDataKeys,
  type CellDataKeyEntry
} from './backend/cellDataCompletion';
import {
  cellDataAliasNames,
  cellDataAliasState,
  cellDataHintPosition,
  cellDataKeyProvablyPresent,
  resolveCellDataReadType,
  scanCellDataKeyOperations
} from './backend/cellDataReadType';
import { flowVersionKeyForDocument } from './flowVersionKey';
import { DictValueTypeStore } from './dictValueTypes';
import { getCallArgTypeStore } from './callArgTypes';
import { findDictValueAccessesOnLine } from './backend/dictValueTypeCore';
import { wireMethodInlayAnnotations, type WireMethodName } from './backend/runtimeWireSignature';
import { diffGeneratedStubAnnotations } from './backend/inferredEnrichment';
import { readGeneratedStub } from './generatedStubLookup';

/**
 * KSEM-CELL-06 cellData key universe cache: keyed by document version (flowVersionKey) it remembers
 * fetchCellDataKeys results; multiple inlay renders of the same version (diagnostics/scrolling) have zero duplicate RPCs.
 * Bounded against growth: cleared past the threshold (refetched on next render).
 */
const cellDataKeysCache = new Map<string, CellDataKeyEntry[] | null>();
const CELL_DATA_KEYS_CACHE_MAX = 200;

// batch 154 (user order todo:7): types.xml data type inlay hints — python side
// renders the def-declared <Type> annotation in place at self.<property> access sites (user decision 2026-10-29
// criteria: resolve to the end — SERVER_ID (types.xml alias) -> int, VECTOR3 -> KBEngine.Vector3,
// same resolveEntityAnnotationType chain as the RPC argument inlays below, single
// criteria in this file), reads go through the resolvePropertyDefinitionInfo index same as property F12,
// zero duplicate resolution; PYTHON (any picklable object, datatype.cpp PythonType) and
// unknown types finally land on Any, gated off by "show only if inferable". One separate toggle
// kbengine.inlayHints.typeData (default on); inlays have no change event to fire,
// the provider reads config live on every call, effective on the next render.
//
// RPC call-site formal parameter hints (user order 2026-10-21 form upgrade; user-set form 2026-10-29
// type only): insert `: <type>` after each argument of self.base/self.cell/self.client.X(...),
// only what def already declared (no inference at all): same source as resolveMethodDefinition's third-argument section gate
// (segment mismatch/unresolvable -> null, not given), formal types go through formatDefMethodSignature
// (languageProviders.ts) on the same resolveEntityAnnotationType resolution chain; no synthetic
// formal names argN (.def <Arg> has no name to cite, names at call sites are noise — names are left to signature
// help/stub faces); positions with <Arg> absent/empty argument text/type resolving to Any are not shown;
// argument count vs declared count mismatch aligns by position (take min, pairwise); cross-line calls (same-line parens
// unclosed) not shown. The toggle reuses the existing contribution face kbengine.inlayHints.typeData.
export class PythonTypeInlayHintsProvider implements vscode.InlayHintsProvider {
  constructor(
    private entityMappingManager: EntityMappingManager,
    // GLOBDATA-002: data dictionary key index (read-point type plus same-key write-point value type); skipped when not injected
    private dataDictIndex?: GlobalDataDictIndex,
    // KODE-DICTTYPE-001: plain dict container key type face (read-point line end : <type>); skipped when not injected
    private dictValueTypes?: DictValueTypeStore,
    // TYP-DICTGET: dict.get() value type injection (test stub port); defaults to definitionWorkspace
    private dictValueOverride?: (containerAnnotation: string, keyLiteral?: string | null) => string | null,
    // annotation resolution injection (test stub port): real machines default to resolveEntityAnnotationTypeWithReason
    private annotateOverride?: (raw: string) => { annotation: string; reason: string | null }
  ) {}

  // index-ready notification face (2026-11-27 first-show slow feedback): after the cold-start first answer degrades, on index completion
  // fire makes VS Code refetch visible-region inlays — the user need not move the cursor to see annotations.
  private readonly indexReadyEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeInlayHints = this.indexReadyEmitter.event;
  notifyIndexReady(): void {
    this.indexReadyEmitter.fire();
  }

  async provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token?: vscode.CancellationToken
  ): Promise<vscode.InlayHint[]> {
    // KR-AUD-60: consume CancellationToken — entry already cancelled means empty set; the per-visit resolution loop
    // truncates and returns as the token cancels (host page switch/close doc no longer wasted work)
    if (token?.isCancellationRequested) {
      return [];
    }
    if (!vscode.workspace.getConfiguration('kbengine').get<boolean>('inlayHints.typeData', true)) {
      return [];
    }

    // the same property accessed multiple times resolves once: results map one-to-one by (root segment, full path)
    // (same criteria as the property marker provider, sharing the propertyAccessKey key). Sub-member hit
    // (FIXED_DICT fields/dictionary methods) sets member=true, annotation position follows the full path.
    const version = document.version;
    const superseded = () => document.isClosed || document.version !== version;
    const hits = new Map<string, { annotation: string | null; member: boolean }>();
    const hints: vscode.InlayHint[] = [];
    // Keep completed hints on cancellation, but never reuse old coordinates after an edit.
    const stopped = () => superseded() || token?.isCancellationRequested;
    const partial = () => superseded() ? [] : hints;
    const propertyWorkspaceRoot = getWorkspaceRootForDocument(document);
    const documentLines = document.getText().split(/\r?\n/);
    // KODE-PERF-001: document version key — multiple flow queries of the same version (diagnostics/inlay) share one resolution.
    // keyed by instance identity + version (no key collision across instances/reopens, see flowVersionKey.ts).
    const flowVersionKey = flowVersionKeyForDocument(document);
    // 2026-12-24 perf: one batched selfAttributeFlow RPC for the whole
    // document (was one full-text RPC per distinct self.<attr> property).
    // null = batch face unavailable -> per-item fallback, semantics unchanged.
    const selfPropertyAccesses = findPythonSelfPropertyAccesses(document.getText());
    const flowFaces = await prefetchSelfAttributeFlows(
      documentLines,
      selfPropertyAccesses,
      range,
      flowVersionKey
    );
    for (const access of selfPropertyAccesses) {
      // inlays are requested per visible region: access lines outside the viewport get no hint
      if (access.line < range.start.line || access.line > range.end.line) {
        continue;
      }
      const key = propertyAccessKey(access);
      if (!hits.has(key)) {
        if (token?.isCancellationRequested) {
          // KR-AUD-60: cancellation mid-resolution -> truncate and return the hints produced so far
          return hints;
        }
        const location = await this.entityMappingManager.resolvePropertyDefinitionInfo(
          document.fileName,
          access.fullPath,
          access.rootSymbol
        );
        // FIXED_DICT sub-member face (user order 2026-10-30): fullPath has a suffix and the root type is
        // FIXED_DICT: drill into types.xml to resolve sub-field annotations (items/keys/values/get and
        // field reads); on miss fall back to the root annotation (do not fabricate).
        let memberHit: string | null = null;
        if (location?.typeName && access.fullPath !== access.rootSymbol) {
          const suffix = access.fullPath.slice(access.rootSymbol.length + 1);
          const isCall = isMemberCallAt(
            documentLines[access.line],
            access.character + access.fullPath.length
          );
          memberHit = resolveEntityFixedDictMember(
            propertyWorkspaceRoot ?? '',
            location.typeName,
            suffix,
            isCall
          );
        }
        hits.set(
          key,
          memberHit
            ? { annotation: memberHit, member: true }
            : {
                // user-set criteria 2026-10-29: resolve to the end (same chain as RPC argument inlay) —
                // aliases/builtins both reach the final annotation; PYTHON/unknown land on Any, not shown (show only if inferable)
                annotation: location?.runtimeTypeName ?? (location?.typeName
                  ? runtimeClassDisplayAnnotationForTypeName(propertyWorkspaceRoot ?? '', location.typeName) ??
                    resolveEntityAnnotationType(propertyWorkspaceRoot ?? '', location.typeName)
                  : null),
                member: false
              }
        );
      }
      const hit = hits.get(key);
      // LANG-NAR-1: def miss (hit.annotation null) and single-segment self.<attr> -> user
      // self-managed property flow-sensitive narrowing annotation, computed live per current access line, not collected into the hits cache (flow annotations
      // change per line: the same property narrows differently before/after guards on different lines, caching by path would mis-deliver the first line's result
      // to later lines). Nested sub-members belong to the def face, not flow narrowing.
      const annotation =
        hit?.annotation ??
        (hit?.member || access.fullPath !== access.rootSymbol
          ? null
          : await resolveUserSelfAttributeFlowAnnotation(
              document,
              documentLines,
              access.line,
              access.rootSymbol,
              flowVersionKey,
              flowFaces
                ? { face: flowFaces.get(`${access.line}:${access.rootSymbol}`) ?? null }
                : undefined
            ));
      if (!annotation || annotation === PYTHON_TYPE_STUB_FALLBACK) {
        // no typeName or resolution lands on Any (unknown) -> no hint (show only if inferable, don't show Any)
        continue;
      }
      // sub-member hits are marked after the full path (items() right after the method name/field name); root hits after the root segment
      hints.push(
        new vscode.InlayHint(
          new vscode.Position(
            access.line,
            access.character + (hit?.member ? access.fullPath.length : access.rootSymbol.length)
          ),
          `: ${annotation}`,
          vscode.InlayHintKind.Type
        )
      );
    }
    await this.collectSelfPropertyElementHints(document, range, documentLines, propertyWorkspaceRoot, hints);
    await this.collectRpcParameterHints(document, range, hints, documentLines, token);
    await this.collectDataDictHints(document, range, documentLines, hints, token);
    if (stopped()) return partial();
    // Give navigation and cancellation a turn between expensive, independent
    // analyses. Small files keep the single-turn path.
    const large = documentLines.length > 500;
    if (large) await new Promise<void>(resolve => setImmediate(resolve));
    if (stopped()) return partial();
    this.collectDictValueHints(document, range, documentLines, hints, token);
    if (large) await new Promise<void>(resolve => setImmediate(resolve));
    if (stopped()) return partial();
    this.collectCallArgParamHints(document, range, hints);
    if (stopped()) return partial();
    await this.collectCellDataReadHints(document, range, documentLines, hints);
    if (stopped()) return partial();
    this.collectWireMethodSignatureHints(document, range, documentLines, propertyWorkspaceRoot, hints);
    return hints;
  }

  /**
   * Wire↔memory signature inlay for implementedBy conversion methods.
   * On a `def asDict(self):` line show `-> <wire>` after the closing paren;
   * on `def createFromDict(self, dictData):` show `: <wire>` after the dict
   * parameter. Same binding index as the generated .pyi and Kode hover, so the
   * three faces agree. No binding (no implementedBy proof) → no hint.
   */
  private collectWireMethodSignatureHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    documentLines: string[],
    workspaceRoot: string | null,
    hints: vscode.InlayHint[]
  ): void {
    if (!workspaceRoot) {
      return;
    }
    // Dedup against GeneratedStubTypeInlayHintsProvider: it fills the same
    // missing `-> X` / `: X` slots from the pyrefly stub. Positions already
    // covered there are skipped here so one slot never renders twice.
    let inferredReturnLines: Set<number> | null = null;
    let inferredParamSlots: Set<string> | null = null;
    const loadInferred = (): void => {
      if (inferredReturnLines) { return; }
      inferredReturnLines = new Set();
      inferredParamSlots = new Set();
      try {
        const stub = readGeneratedStub(document);
        if (!stub) { return; }
        for (const h of diffGeneratedStubAnnotations(document.getText(), stub)) {
          if (h.label.startsWith('->')) {
            inferredReturnLines.add(h.line);
          } else {
            inferredParamSlots.add(`${h.line}:${h.character}`);
          }
        }
      } catch {
        // stub unreadable → no dedup source, wire hints render as before
      }
    };
    for (let line = range.start.line; line <= range.end.line && line < documentLines.length; line += 1) {
      const text = documentLines[line];
      const methodMatch = /\bdef\s+(asDict|createFromDict|createObjFromDict|getDictFromObj)\s*\(/.exec(text);
      const methodName = methodMatch ? (methodMatch[1] as WireMethodName) : null;
      if (!methodName) {
        continue;
      }
      let ann: ReturnType<typeof wireMethodInlayAnnotations> = null;
      try {
        ann = wireMethodInlayAnnotations(workspaceRoot, document.fileName, text, methodName);
      } catch {
        ann = null;
      }
      if (!ann) {
        continue;
      }
      loadInferred();
      if (ann.returnLabel !== undefined && ann.returnOffset !== undefined && !inferredReturnLines!.has(line)) {
        hints.push(new vscode.InlayHint(
          new vscode.Position(line, ann.returnOffset),
          ann.returnLabel,
          vscode.InlayHintKind.Type
        ));
      }
      if (ann.paramLabel !== undefined && ann.paramOffset !== undefined
        && !inferredParamSlots!.has(`${line}:${ann.paramOffset}`)) {
        hints.push(new vscode.InlayHint(
          new vscode.Position(line, ann.paramOffset),
          ann.paramLabel,
          vscode.InlayHintKind.Parameter
        ));
      }
    }
  }

  /**
   * KODE-DICTTYPE-001 read-point inline types for ordinary dict containers
   * (module CONFIG / self attribute / function-local dict). Only inferable
   * types are shown; unknown values and missing keys stay hidden, same strict
   * contract as the data-dict face. Write/delete points have no value-type
   * face here. KBEngine.* receivers are owned by GLOBDATA-002 and excluded by
   * the core analyzer.
   */
  private collectDictValueHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    documentLines: string[],
    hints: vscode.InlayHint[],
    token?: vscode.CancellationToken
  ): void {
    if (!this.dictValueTypes) {
      return;
    }
    const startLine = Math.max(0, range.start.line);
    const endLine = Math.min(documentLines.length - 1, range.end.line);
    // Both supported read forms require a subscript or a .get call on
    // this line. Do not start whole-document analysis for an empty viewport.
    const candidate = (line: string) => line.includes('[') || line.includes('.get');
    let first = startLine;
    while (first <= endLine && !candidate(documentLines[first])) first++;
    if (first > endLine || token?.isCancellationRequested) return;
    const analysis = this.dictValueTypes.syncDocument(document);
    if (!analysis) return;
    const constantBindings = extractModuleConstantBindings(document.getText());
    for (let line = startLine; line <= endLine; line += 1) {
      if (token?.isCancellationRequested) {
        return;
      }
      const lineText = documentLines[line];
      if (!candidate(lineText)) continue;
      for (const access of findDictValueAccessesOnLine(analysis, lineText, line, constantBindings)) {
        if (access.kind !== 'read') {
          continue;
        }
        const query = access.query;
        if (!query || query.types.length === 0) {
          continue; // no write point/all unknown/key missing -> not shown (show only if inferable)
        }
        const deepest = access.segments[access.segments.length - 1];
        hints.push(
          new vscode.InlayHint(
            new vscode.Position(line, deepest.exprEnd),
            `: ${query.types.join(' | ')}`,
            vscode.InlayHintKind.Type
          )
        );
      }
    }
  }

  /**
   * KODE-CALLARG-001: call-argument inferred types on un-annotated def
   * parameters (`def f(x)` with `f(1)` callers → `x: int`). Only inferable
   * types render; annotated params (declaration wins), self/cls and variadics
   * are skipped. The four implementedBy wire-conversion methods keep their
   * own signature face (collectWireMethodSignatureHints owns those slots).
   */
  private collectCallArgParamHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    hints: vscode.InlayHint[]
  ): void {
    const WIRE_METHOD_NAMES = new Set([
      'asDict', 'createFromDict', 'createObjFromDict', 'getDictFromObj'
    ]);
    const params = getCallArgTypeStore().collectParamHints(
      document,
      Math.max(0, range.start.line),
      range.end.line
    );
    for (const query of params) {
      if (WIRE_METHOD_NAMES.has(query.functionName)) {
        continue;
      }
      hints.push(
        new vscode.InlayHint(
          new vscode.Position(query.param.line, query.param.nameEnd),
          `: ${query.types.join(' | ')}`,
          vscode.InlayHintKind.Type
        )
      );
    }
  }

  /**
   * TYP-ARRAY: array element type inline hint (visual plane 2). `for item in self.<def property>:`
   * -> `item: <element type>`; `x = self.<def property>[i]` -> `x: <element type>`; assignment to a local
   * variable keeps deriving (one level of variable indirection, same source and chain as hover). Empty <of>/cycle/missing -> Any not shown
   * (show only if inferable); non-array/shape mismatch -> not shown. The toggle reads kbengine.inlayHints.typeData live
   * (same as the self-property face, gated at the top already).
   */
  private async collectSelfPropertyElementHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    documentLines: string[],
    workspaceRoot: string | null,
    hints: vscode.InlayHint[]
  ): Promise<void> {
    const startLine = Math.max(0, range.start.line);
    const endLine = Math.min(documentLines.length - 1, range.end.line);
    const locator: DefPropertyLocator = (fullPath, rootSymbol) =>
      this.entityMappingManager.resolvePropertyDefinitionInfo(document.fileName, fullPath, rootSymbol);
    const annotate = this.annotateOverride
      ? this.annotateOverride
      : (raw: string) =>
          workspaceRoot
            ? resolveEntityAnnotationTypeWithReason(workspaceRoot, raw)
            : resolveAnnotationTypeWithReason(raw, []);
    // TYP-DICTGET real-machine wiring (root cause of the user's repeated 2026-11-27 reports of no annotation on get()):
    // the inlay face previously did not pass resolveDictValue -> resolveDictGet was always null, get() read points
    // never got a type. Same source as hover: FIXED_DICT TypedDict name takes its value via the injected face and strips None;
    // a bare string-literal key `.get("key")` resolves the exact field type via the 'field' face (member=keyLiteral,
    // isCall=false), otherwise falls back to the whole value union (`| None` stripped);
    // non-FIXED_DICT/no root -> null, honestly not guessing.
    const dictValue = this.dictValueOverride
      ? this.dictValueOverride
      : (containerAnnotation: string, keyLiteral?: string | null): string | null => {
          if (!workspaceRoot) { return null; }
          if (keyLiteral != null) {
            const fieldType = resolveEntityFixedDictMember(workspaceRoot, containerAnnotation, keyLiteral, false);
            if (fieldType !== null) {
              return fieldType;
            }
          }
          const withNone = resolveEntityFixedDictMember(workspaceRoot, containerAnnotation, 'get', true);
          return withNone !== null && withNone.endsWith(' | None')
            ? withNone.slice(0, -' | None'.length)
            : null;
        };
    const runtimeValueType = (typeName: string) =>
      runtimeClassDisplayAnnotationForTypeName(workspaceRoot ?? '', typeName);

    for (let line = startLine; line <= endLine; line += 1) {
      const lineText = documentLines[line];
      const forMatch = /^(\s*)for\s+([A-Za-z_]\w*)\s+in\s+(.+?)\s*:\s*(?:#.*)?$/.exec(lineText);
      if (forMatch) {
        const resolved = await resolveSelfPropertyAnnotation(
          documentLines, line, forMatch[2], null, locator, annotate, dictValue
        );
        if (resolved && resolved.kind === 'element') {
          // target column = indentation + `for ` prefix (the variable starts 4 columns after the indentation)
          hints.push(this.buildElementHint(line, forMatch[1].length + 'for '.length, forMatch[2], resolved.annotation));
        }
        continue;
      }
      const assign = /^(\s*)([A-Za-z_]\w*)\s*=\s*(?!=)(.+)$/.exec(lineText);
      if (assign) {
        const rhs = assign[3].trim();
        // only subscript, self-source, or entity-lookup/create shapes are recognized
        // (other assignments fall back, no wasted parse); TYP-ENTGET: entities.get /
        // entities[...] / createEntity(.id) resolve the entity class via create provenance
        if (
          /\]$/.test(rhs)
          || /^self\./.test(rhs)
          || /^KBEngine\.(?:entities|createEntity|createEntityLocally|createEntityAnywhere|createEntityRemotely|createEntityFromDBID|createEntityAnywhereFromDBID|createEntityRemotelyFromDBID|deleteEntityByDBID|lookUpEntityByDBID)\b/.test(rhs)
        ) {
          const resolved = await resolveSelfPropertyAnnotation(
            documentLines, line, assign[2], null, locator, annotate, dictValue, runtimeValueType
          );
          if (resolved && resolved.kind === 'element') {
            hints.push(this.buildElementHint(line, assign[1].length, assign[2], resolved.annotation));
          }
        }
      }
    }
  }

  private buildElementHint(
    line: number,
    column: number,
    target: string,
    annotation: string
  ): vscode.InlayHint {
    return new vscode.InlayHint(
      new vscode.Position(line, column + target.length),
      `: ${annotation}`,
      vscode.InlayHintKind.Type
    );
  }

  /**
   * GLOBDATA-002 data dictionary key type hints: write point `[K]=RHS` shows `: <RHS type>`;
   * read point `[K]`/`.get(K)` shows `: <union of same-key write-point value types>` (no write point/not inferable
   * -> not shown). Show only if inferable: inferDataDictValueType strict face (Any/unknown always null).
   * The toggle reads kbengine.python.enableDataDictIndex live (same as typeData);
   * write points read only their own line, no index needed (pure literal face), read points lazily build the index (same source as
   * definition), a pure write-point document has zero scan cost.
   */
  private async collectDataDictHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    documentLines: string[],
    hints: vscode.InlayHint[],
    token?: vscode.CancellationToken
  ): Promise<void> {
    if (!this.dataDictIndex) {
      return;
    }
    if (!vscode.workspace.getConfiguration('kbengine.python').get<boolean>('enableDataDictIndex', true)) {
      return;
    }
    const aliases = getKbeAliases(document.getText());
    if (aliases.size === 0) {
      return;
    }
    let ensured = false;
    const startLine = Math.max(0, range.start.line);
    const endLine = Math.min(documentLines.length - 1, range.end.line);
    // the per-line scan is passed the owning file's full-text module constant bindings (KSEM-DATA-02): bare-identifier keys'
    // signatures must match the index side, otherwise resolved key families' type annotations are not shown
    const constantBindings = extractModuleConstantBindings(document.getText());
    for (let line = startLine; line <= endLine; line += 1) {
      const lineText = documentLines[line];
      for (const access of findKbeDataDictAccesses(lineText, aliases, undefined, undefined, constantBindings)) {
        if (isKeyInsideLineComment(lineText, access.keyStart)) {
          continue;
        }
        // KSEM-DATA-04 process domain: the query file is out of domain (base process accessing cellAppData etc.)
        // = no such property at runtime, no type hint (the hover side gives the mechanism explanation); role unknowable does not block
        const domain = dataDictProcessDomain(access.dict);
        const docRole = pythonProcessFromPath(document.fileName);
        if (domain && docRole && !domain.has(docRole)) {
          continue;
        }
        if (access.kind === 'write') {
          const annotation = inferDataDictValueType(access.valueText);
          if (annotation !== null) {
            hints.push(new vscode.InlayHint(
              new vscode.Position(line, access.exprEnd),
              `: ${annotation}`,
              vscode.InlayHintKind.Type
            ));
          }
          continue;
        }
        // KSEM-DATA-04 delete points: no value type face (del has no RHS; the read-point union is not polluted)
        if (access.kind === 'delete') {
          continue;
        }
        // read points: union of same-key write-point value types (show only if inferable, nothing shown when no write point/all unknown)
        if (!ensured) {
          // AUD-072 same (same criteria as hover/definition/completion): cold index waiting is cancellable.
          // The old implementation awaited full ensureStarted without taking the token — when the host switches pages/closes the doc, the inlay
          // stayed hung waiting for the whole scan round, cancel ineffective. Now it races the shared initial scan, cancellation first means the query is dropped.
          // The lazy trigger point stays at read access points (not write/delete): only a real read-point reverse lookup starts the scan.
          // RUST-004-W1: budget exhausted (pending) no longer waits unbounded on the initial scan — the partially indexed
          // real write points still produce a union (no fabricated types), background warmup proceeds as usual; only cancellation drops the query.
          if ((await awaitDataDictIndexReady(this.dataDictIndex, token)) === 'cancelled') {
            return;
          }
          ensured = true;
        }
        const types: string[] = [];
        // AUD-068 same: the query carries root identity (the index commits keyed by workspace root identity)
        for (const site of queryDataDictSitesForAccess(this.dataDictIndex, access, resolveScopeRoot(document.uri.fsPath))) {
          if (site.kind !== 'write') {
            continue;
          }
          // cross-process-domain write points do not join the types (that process does not register this dictionary)
          if (!dataDictSiteInDomain(site.file, access.dict)) {
            continue;
          }
          const type = inferDataDictValueType(site.valueText);
          if (type !== null && !types.includes(type)) {
            types.push(type);
          }
        }
        // KSEM-DATA-04 get default: read-point effective type = write-point union plus default type
        if (access.kind === 'read' && access.defaultText) {
          const defaultType = inferDataDictValueType(access.defaultText);
          if (defaultType !== null && !types.includes(defaultType)) {
            types.push(defaultType);
          }
        }
        if (types.length > 0) {
          hints.push(new vscode.InlayHint(
            new vscode.Position(line, access.exprEnd),
            `: ${types.join(' | ')}`,
            vscode.InlayHintKind.Type
          ));
        }
      }
    }
  }

  /**
   * KSEM-CELL-06/07 cellData read type hints: subscript read/get field types are derived and
   * passed to local variables (pure assignment RHS) and expressions (other positions); get computes
   * nullable/union from provable existence and default, and after del the key is no longer assumed present. CELL-07 alias propagation:
   * after `data = self.cellData`, same-shaped accesses through the alias derive from the same key universe; constant keys are determinable
   * (`k = "hp"`); after rebinding no association; once the alias escapes (pass as argument/return/property store/
   * non-get method call) existence is no longer provable (get degrades to nullable, subscript type unchanged).
   * The toggle reuses kbengine.inlayHints.typeData (gated at the top). Show only if inferable: key universe lacks
   * this key/field type resolves to Any/get default type unknown -> not shown. The key universe is cached by document
   * version key (zero duplicate RPCs across multiple renders of the same version, bounded against growth).
   */
  private async collectCellDataReadHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    documentLines: string[],
    hints: vscode.InlayHint[]
  ): Promise<void> {
    const role = cellScriptRoleAndEntity(document.fileName);
    if (!role) {
      return; // client/bots/other roles: the cellData face is unreachable
    }
    const workspaceRoot = getWorkspaceRootForDocument(document);
    // KSEM-CELL-15: the cache key carries the def buffer generation — opening unsaved def edits/saving/closing
    // changes the signature and invalidates the cache, the key universe refreshes with it (effective even when the python doc version is unchanged).
    const cacheKey =
      `${flowVersionKeyForDocument(document)}#${workspaceRoot ? defBufferStampForRoot(workspaceRoot) : ''}`;
    let keys = cellDataKeysCache.get(cacheKey);
    if (keys === undefined) {
      const defs = collectCellDataDefUniverse(role.entity, (name, category) =>
        findDefinitionTextByCategory(name, category, document));
      keys = await fetchCellDataKeys(role.entity, defs);
      if (cellDataKeysCache.size >= CELL_DATA_KEYS_CACHE_MAX) {
        cellDataKeysCache.clear();
      }
      cellDataKeysCache.set(cacheKey, keys);
    }
    if (!keys || keys.length === 0) {
      return; // Rust unavailable/malformed/entity missing: no keys fabricated, no hints
    }
    const keyByLiteral = new Map<string, CellDataKeyEntry>();
    for (const entry of keys) {
      keyByLiteral.set(entry.key, entry);
    }
    const text = document.getText();
    const receiverNames = ['self.cellData', ...cellDataAliasNames(text)];
    const ops = scanCellDataKeyOperations(text, receiverNames);
    const annotationCache = new Map<string, string | null>();
    const resolveLabel = (label: string): string | null => {
      const cached = annotationCache.get(label);
      if (cached !== undefined) {
        return cached;
      }
      const annotation = workspaceRoot
        ? resolveEntityAnnotationTypeWithReason(workspaceRoot, label).annotation
        : resolveAnnotationTypeWithReason(label, []).annotation;
      const result = annotation === PYTHON_TYPE_STUB_FALLBACK ? null : annotation;
      annotationCache.set(label, result);
      return result;
    };
    for (const op of ops) {
      // read-only/get show type hints; write/delete do existence only (write type checking belongs to CELL-08)
      if (op.kind !== 'read') {
        continue;
      }
      if (op.line < range.start.line || op.line > range.end.line) {
        continue;
      }
      // alias receivers: associated only when confirmed valid (latest assignment still = self.cellData); after escape
      // existence degrades (get nullable)
      let escape: { line: number } | null = null;
      if (op.receiver !== 'self.cellData') {
        const alias = cellDataAliasState(text, op.receiver, op.line);
        if (!alias.valid) {
          continue;
        }
        if (alias.escaped && alias.escapedLine !== null) {
          escape = { line: alias.escapedLine };
        }
      }
      const entry = keyByLiteral.get(op.key);
      if (!entry || !entry.typeLabel) {
        continue; // unknown key/no type: not shown (show only if inferable)
      }
      const fieldAnnotation = resolveLabel(entry.typeLabel);
      if (fieldAnnotation === null) {
        continue;
      }
      // key in the universe -> initially present; write/delete flows (including through valid aliases) and escape set the current state
      const provablyPresent = cellDataKeyProvablyPresent(ops, op, text, true, escape);
      const hasDefault = op.defaultExpr !== null;
      const defaultAnnotation = hasDefault ? inferDataDictValueType(op.defaultExpr) : null;
      const annotation = resolveCellDataReadType({
        accessKind: op.accessKind,
        fieldAnnotation,
        hasDefault,
        defaultAnnotation,
        provablyPresent
      });
      if (annotation === null) {
        continue;
      }
      const position = cellDataHintPosition(documentLines[op.line] ?? '', op);
      hints.push(
        new vscode.InlayHint(
          new vscode.Position(position.line, position.character),
          `: ${annotation}`,
          vscode.InlayHintKind.Type
        )
      );
    }
  }

  /**
   * RPC call-site formal parameter hints (only what def already declared): each call resolves once via the segment gate
   * (memoized per (receiver, method name), zero duplicate resolution across multiple call sites in one doc); the declared <Arg>
   * sequence pairs with same-line arguments by position, each position emitting `: <type>` (kind=Parameter, same style as the
   * definition-point defParams inlay; no synthetic argN names).
   */
  private async collectRpcParameterHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    hints: vscode.InlayHint[],
    lines: readonly string[],
    token?: vscode.CancellationToken
  ): Promise<void> {
    const workspaceRoot = getWorkspaceRootForDocument(document);
    const resolved = new Map<
      string,
      Awaited<ReturnType<EntityMappingManager['resolveMethodDefinition']>>
    >();
    // RPC argument spans are line-local. Reuse the already split document.
    const first = Math.max(0, range.start.line);
    const visible = lines.slice(first, range.end.line + 1).join('\n');
    for (const relative of findPythonReceiverCallArguments(visible)) {
      if (token?.isCancellationRequested) { return; }
      const call = { ...relative, line: relative.line + first };
      const location = await this.resolveRpcMethod(document, call, resolved);
      // segment mismatch/unresolvable (resolveMethodDefinition segment gate third argument, miss means null)
      // -> no hint
      if (!location) {
        continue;
      }
      const declaredArgs = location.declaredArgs ?? [];
      // only what def already declared: <Arg> not declared in def is not fabricated
      if (declaredArgs.length === 0) {
        continue;
      }
      // count mismatch aligns by position: take min of declared count and argument count, pairwise
      const paired = Math.min(declaredArgs.length, call.arguments.length);
      for (let index = 0; index < paired; index += 1) {
        const declared = declaredArgs[index].trim();
        const argument = call.arguments[index];
        // def has <Arg> with no <Type> direct text, or blank argument (e.g. trailing comma) -> that position not shown
        if (!declared || !argument.text) {
          continue;
        }
        // type and signature formatter use the same resolution chain; chain break/unknown (lands on Any) -> that position not shown
        const annotation = resolveEntityArgType(workspaceRoot ?? '', declared);
        if (annotation === PYTHON_TYPE_STUB_FALLBACK) {
          continue;
        }
        // type only, no argN: .def <Arg> has no formal name to cite, synthetic names at the call site are
        // noise (user-set form 2026-10-29; definition-point defParams inlay same style)
        hints.push(
          new vscode.InlayHint(
            new vscode.Position(call.line, argument.end),
            `: ${annotation}`,
            vscode.InlayHintKind.Parameter
          )
        );
      }
    }
  }

  /** segment-gate resolution memoization: one resolution per (receiver, method name), reused across call sites */
  private async resolveRpcMethod(
    document: vscode.TextDocument,
    call: PythonReceiverCallWithArguments,
    resolved: Map<
      string,
      Awaited<ReturnType<EntityMappingManager['resolveMethodDefinition']>>
    >
  ): Promise<Awaited<ReturnType<EntityMappingManager['resolveMethodDefinition']>>> {
    const key = `${call.receiver}.${call.methodName}`;
    if (!resolved.has(key)) {
      let location: Awaited<ReturnType<EntityMappingManager['resolveMethodDefinition']>>;
      try {
        location = await this.entityMappingManager.resolveMethodDefinition(
          document.fileName,
          call.methodName,
          call.section
        );
      } catch {
        location = null;
      }
      resolved.set(key, location);
    }
    return resolved.get(key) ?? null;
  }
}

/**
 * A member name immediately followed by `(` (whitespace allowed) = method call: the FIXED_DICT dictionary method
 * face (items/keys/values/get) uses this to distinguish "method call" from "field read". endColumn is the
 * member-name end column (last column of fullPath); if the following character is `(` it is a call.
 */
function isMemberCallAt(line: string, endColumn: number): boolean {
  return /^\s*\(/.test(line.slice(endColumn));
}

/**
 * Batch-prefetch the flow faces of every single-segment self.<attr> access in
 * the visible region: one full-document RPC for all of them (the old shape
 * was one full-document RPC per property per pass). Returns null when the
 * batch face is unavailable (gate off / RPC failure / malformed response) —
 * the caller then falls back to the per-item face, semantics unchanged.
 */
async function prefetchSelfAttributeFlows(
  documentLines: string[],
  accesses: ReturnType<typeof findPythonSelfPropertyAccesses>,
  range: vscode.Range,
  versionKey: string
): Promise<Map<string, SelfAttributeFlowFace | null> | null> {
  const items: Array<{ queryLine: number; attr: string }> = [];
  const seen = new Set<string>();
  for (const access of accesses) {
    if (access.fullPath !== access.rootSymbol) {
      continue; // nested sub-members belong to the def face, not flow narrowing
    }
    if (access.line < range.start.line || access.line > range.end.line) {
      continue;
    }
    const key = `${access.line}:${access.rootSymbol}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    items.push({ queryLine: access.line, attr: access.rootSymbol });
  }
  if (items.length === 0) {
    return new Map();
  }
  const flows = await inferSelfAttributeFlowFromRustBatch(documentLines, items, versionKey);
  if (!flows) {
    return null;
  }
  const faces = new Map<string, SelfAttributeFlowFace | null>();
  items.forEach((item, index) => {
    faces.set(`${item.queryLine}:${item.attr}`, flows[index] ?? null);
  });
  return faces;
}

/**
 * LANG-NAR-1: flow-sensitive narrowing annotations for user-managed properties (not declared in .def). Single-segment self.<attr>
 * (fullPath===rootSymbol) only; nested/uninferable returns null (show only if inferable). When narrowing takes effect
 * the guarded expr type is shown (no None); otherwise the converged base class is shown (may contain None).
 *
 * 2026-11-23 user report: the write point `self.spaceUType = self.cellData["spaceUType"]` had
 * no hint. Write-point inlays show the RHS type, but the RHS subscript shape had no resolution branch before -> empty.
 * Here a cellData key type callback is injected into the TS engine (the same
 * key universe as collectCellDataReadHints: def field set + builtins + component slots, true domain bits); base/cell scripts derive against the same
 * key set (the base side is a copy, key set same-source). The Rust leg has no subscript branch yet -> go through the TS engine first.
 */
async function resolveUserSelfAttributeFlowAnnotation(
  document: vscode.TextDocument,
  documentLines: string[],
  line: number,
  attr: string,
  versionKey?: string,
  /** Batch-prefetched Rust face (skips the per-item full-text RPC when set;
   * face=null mirrors the single face's flow:null → TS engine fallback). */
  prefetched?: { face: SelfAttributeFlowFace | null }
): Promise<string | null> {
  // RUST-MIGRATION-AUDIT-006 batch 1: Rust-first (engine verbatim port + versionKey LRU),
  // no gate/failure/malformed null -> TS engine fallback, kill-switch semantics unchanged.
  const fromRust = prefetched
    ? prefetched.face
    : await inferSelfAttributeFlowFromRust(documentLines, line, attr, versionKey);
  if (fromRust) {
    return fromRust.annotation;
  }
  const options = await buildCellDataFlowOptions(document);
  const flow = inferSelfAttributeFlow(documentLines, line, attr, options, versionKey);
  return flow?.annotation ?? null;
}

/** cellData key type callback injection (for the TS flow engine); non-cell/base role or no keys -> undefined */
/**
 * The cache key is same-source with the existing cellData key face (this file's collectCellDataReadHints
 * `flowVersionKeyForDocument # defBufferStampForRoot`): the input no longer takes versionKey —
 * the document flow version key derives from this document itself, taking another copy is just same-value redundancy.
 */
async function buildCellDataFlowOptions(
  document: vscode.TextDocument
): Promise<{ resolveSubscriptType: (target: string, key: string) => string | null } | undefined> {
  const role = cellScriptRoleAndEntity(document.fileName);
  if (!role) {
    return undefined;
  }
  const workspaceRoot = getWorkspaceRootForDocument(document);
  const cacheKey =
    `${flowVersionKeyForDocument(document)}#${workspaceRoot ? defBufferStampForRoot(workspaceRoot) : ''}`;
  let keys = cellDataKeysCache.get(cacheKey);
  if (keys === undefined) {
    const defs = collectCellDataDefUniverse(role.entity, (name, category) =>
      findDefinitionTextByCategory(name, category, document));
    keys = await fetchCellDataKeys(role.entity, defs);
    if (cellDataKeysCache.size >= CELL_DATA_KEYS_CACHE_MAX) {
      cellDataKeysCache.clear();
    }
    cellDataKeysCache.set(cacheKey, keys);
  }
  if (!keys) {
    return undefined;
  }
  const byKey = new Map<string, string>();
  for (const entry of keys) {
    // typeLabel is the displayable type name the engine gives; Any/empty -> not participating (show only if inferable)
    const label = entry.typeLabel?.trim();
    if (label && label !== 'Any' && label !== 'PYTHON') {
      byKey.set(entry.key, label);
    }
  }
  if (byKey.size === 0) {
    return undefined;
  }
  return {
    resolveSubscriptType: (target, key) => (target === 'cellData' ? byKey.get(key) ?? null : null)
  };
}
