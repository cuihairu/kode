// KODE-SYN-005: optional domain markers for KBEngine symbols (a lightweight decoration pilot).
//
// Produces editor decorations (underline kind, zero color) for **already resolved** KBEngine symbols, coexisting in layers with Pylance
// semantic highlighting (decorations stack on top, without occupying the semantic token namespace —
// RUST-148's generic Semantic Tokens default-off decision stays untouched). Four pilot faces:
// (1) self.<DEF property> — property accesses hit by def declarations (the resolvePropertyDefinitionInfo
//    same index criteria; the inheritance chain is adjudicated by the index side);
// (2) self.base/cell/client.<RPC> — def methods hit by the receiver-section gate
//    (resolveMethodDefinition's same-section filter; same-named methods across the Base/Cell/Client sections are
//    told apart by the receiver section, never guessed by name);
// (3) engine lifecycle hooks — methods declared on class bodies inside the entity script tree whose names hit
//    KBENGINE_HOOKS (the 36-entry table); outside the table / outside the entity tree, never shown;
// (4) data dictionary keys with a definite identity — globalData/baseAppData/cellAppData access points
//    whose key signature has a real write point in the index (queryMarked; when the first sweep is not ready, ready=false skips
//    directly, never reading "index not built" as "no such key").
//
// Honest boundary: resolver misses / index not ready / unknown receivers (self.other.x) always get zero decorations,
// never guessed; every face consumes only existing symbol faces and index snapshots, adds no parsing, never blocks the host.
import * as vscode from 'vscode';
import { parsePythonFile } from './backend/pythonParser';
import { findPythonSelfPropertyAccesses } from './backend/propertyCodeLens';
import { findPythonReceiverCalls } from './backend/pythonLanguageUtils';
import { maskPythonNonCode } from './pythonSourceMask';
import { inferMethodSectionFromPythonFile } from './backend/pythonMethodCallQueries';
import { KBENGINE_HOOKS, getHookByName } from './hooks';
import {
  extractModuleConstantBindings,
  findKbeDataDictAccesses
} from './backend/globalDataIndexCore';
import { getKbeAliases } from './kbeModuleIndex';
import { queryDataDictSitesForAccessMarked, resolveScopeRoot } from './globalDataIndex';
import type { KbeDataDictAccess } from './backend/globalDataIndexCore';
import type { GlobalDataDictIndex } from './globalDataIndex';
import type { EntityMappingManager } from './entityMapping';

/** Switch (optional pilot, off by default; aligned with RUST-148's default-off decision) */
export const DOMAIN_MARKERS_ENABLED_DEFAULT = false;
export const DOMAIN_MARKERS_CONFIG_KEY = 'kbengine.domainMarkers.enabled';

/** Domain face (one decoration type per domain kind) */
export type DomainMarkerFace = 'property' | 'rpc' | 'hook' | 'dataKey';

/** One marker position (0-based line/column + UTF-16 length; the application layer converts to a Range) */
export interface DomainMarkerSpan {
  line: number;
  character: number;
  length: number;
  face: DomainMarkerFace;
  /** Hover note (domain identity and provenance, never invented) */
  tooltip: string;
}

/** Resolver injection face (structurally narrow; production wiring passes EntityMappingManager's two resolver ports) */
export interface DomainMarkerResolvers {
  resolveProperty(
    pythonFile: string,
    fullPath: string
  ): Promise<{
    identity: { symbolName: string };
    domains: readonly string[];
    typeName?: string;
    runtimeTypeName?: string;
    defFile: string;
    line: number;
  } | null>;
  resolveMethod(
    pythonFile: string,
    methodName: string,
    section: 'BaseMethods' | 'CellMethods' | 'ClientMethods'
  ): Promise<{ defFile: string; line: number; section: string } | null>;
  /** Data dictionary key query (ready=false = first sweep not ready, the caller skips directly) */
  queryDataKey(
    dict: string,
    keySignature: string,
    root: string
  ): { sites: ReadonlyArray<{ kind?: string }>; ready: boolean };
}

/** Production wiring's resolver ports (EntityMappingManager + GlobalDataDictIndex direct) */
export function defaultDomainMarkerResolvers(
  entityMappingManager: EntityMappingManager,
  dataDictIndex: GlobalDataDictIndex
): DomainMarkerResolvers {
  return {
    resolveProperty: (pythonFile, fullPath) =>
      entityMappingManager.resolvePropertyDefinitionInfo(pythonFile, fullPath),
    resolveMethod: (pythonFile, methodName, section) =>
      entityMappingManager.resolveMethodDefinition(pythonFile, methodName, section),
    queryDataKey: (dict, keySignature, root) =>
      queryDataDictSitesForAccessMarked(dataDictIndex, {
        dict,
        keySignature,
        line: 0,
        keyStart: 0,
        keyEnd: 0,
        kind: 'read',
        valueText: null,
        exprEnd: 0
      } as KbeDataDictAccess, root)
  };
}

/** Computes all domain marker positions for one document (pure function core; resolver injected, so the real index and stubs test both ways) */
export async function computeDomainMarkerSpans(
  text: string,
  pythonFile: string,
  resolvers: DomainMarkerResolvers
): Promise<DomainMarkerSpan[]> {
  const spans: DomainMarkerSpan[] = [];
  // Masked line domains (columns not shifted): fake accesses inside strings/comments stay out of the discovery face
  const masked = maskPythonNonCode(text);

  // (1) the def property face — the collector masks comments/strings itself (same-length), raw text is enough
  const accesses = findPythonSelfPropertyAccesses(text);
  const propertyHits = await Promise.all(
    accesses.map(access => resolvers.resolveProperty(pythonFile, access.fullPath))
  );
  accesses.forEach((access, index) => {
    const hit = propertyHits[index];
    if (!hit) {
      return;
    }
    spans.push({
      line: access.line,
      character: access.character,
      length: access.fullPath.length,
      face: 'property',
      tooltip: `def Property · ${hit.identity.symbolName} · domains ${hit.domains.join('/')}` +
        `${hit.runtimeTypeName ?? hit.typeName ? ` · ${hit.runtimeTypeName ?? hit.typeName}` : ''}` +
        `${hit.runtimeTypeName && hit.typeName ? ` · wire: ${hit.typeName}` : ''} · ${hit.defFile}:${hit.line}`
    });
  });

  // (2) the RPC face (receiver-section gate; same-name cross-section told apart by section)
  const calls = findPythonReceiverCalls(masked);
  const methodHits = await Promise.all(
    calls.map(call => resolvers.resolveMethod(pythonFile, call.methodName, call.section))
  );
  calls.forEach((call, index) => {
    const hit = methodHits[index];
    if (!hit) {
      return;
    }
    spans.push({
      line: call.line,
      character: call.character,
      length: call.methodName.length,
      face: 'rpc',
      tooltip: `def RPC(${call.receiver}) · ${hit.section} · ${hit.defFile}:${hit.line}`
    });
  });

  // (3) the lifecycle hook face: inside the entity script tree, class-body method declarations, names hitting the 36-entry table
  if (inferMethodSectionFromPythonFile(pythonFile)) {
    for (const cls of parsePythonFile(text, pythonFile).classes) {
      for (const [name, position] of cls.methods) {
        const hook = getHookByName(name);
        if (!hook) {
          continue;
        }
        spans.push({
          line: position.line,
          character: position.character,
          length: name.length,
          face: 'hook',
          tooltip: `引擎生命周期钩子 · ${hook.name} · ${hook.category}`
        });
      }
    }
  }

  // (4) the data dictionary key face: a key signature needs a real write point in the index to have identity; not ready skips directly
  const aliases = getKbeAliases(text);
  if (aliases.size > 0) {
    const bindings = extractModuleConstantBindings(text);
    const root = resolveScopeRoot(pythonFile);
    for (const access of findKbeDataDictAccesses(text, aliases, undefined, undefined, bindings)) {
      if (access.keySignature === null) {
        continue;
      }
      const marked = resolvers.queryDataKey(access.dict, access.keySignature, root);
      if (!marked.ready) {
        continue;
      }
      const writes = marked.sites.filter(site => site.kind === 'write').length;
      if (writes === 0) {
        continue;
      }
      spans.push({
        line: access.line,
        character: access.keyStart,
        length: access.keyEnd - access.keyStart,
        face: 'dataKey',
        tooltip: `数据字典键 · ${access.dict} · ${access.kind} · 写点 ${writes}`
      });
    }
  }

  return spans;
}

/** Decoration styles per face (zero color, pure underline forms; tooltips carry the domain identity) */
function decorationStyleFor(face: DomainMarkerFace): vscode.DecorationRenderOptions {
  switch (face) {
    case 'property':
      return { textDecoration: 'underdotted' };
    case 'rpc':
      return { textDecoration: 'underline' };
    case 'hook':
      return { textDecoration: 'underdouble' };
    case 'dataKey':
      return { textDecoration: 'underdotted' };
  }
}

/** Assembly face: registers decoration types + wires editor events, returning Disposables (released with the context) */
export function setupKbengineDomainMarkers(
  context: vscode.ExtensionContext,
  deps: {
    entityMappingManager: EntityMappingManager;
    dataDictIndex: GlobalDataDictIndex;
  }
): vscode.Disposable {
  const disposables: vscode.Disposable[] = [];
  const resolvers = defaultDomainMarkerResolvers(deps.entityMappingManager, deps.dataDictIndex);
  const decorationTypes: Record<DomainMarkerFace, vscode.TextEditorDecorationType> = {
    property: vscode.window.createTextEditorDecorationType(decorationStyleFor('property')),
    rpc: vscode.window.createTextEditorDecorationType(decorationStyleFor('rpc')),
    hook: vscode.window.createTextEditorDecorationType(decorationStyleFor('hook')),
    dataKey: vscode.window.createTextEditorDecorationType(decorationStyleFor('dataKey'))
  };
  const cache = new Map<string, { version: number; spans: DomainMarkerSpan[] }>();
  const pending = new Map<string, NodeJS.Timeout>();

  const isEnabled = (): boolean =>
    vscode.workspace.getConfiguration('kbengine').get<boolean>(
      'domainMarkers.enabled',
      DOMAIN_MARKERS_ENABLED_DEFAULT
    );

  const applyToEditors = (uri: vscode.Uri): void => {
    const entry = cache.get(uri.fsPath);
    // The real host always gives an array; `?? []` only backstops the fake-vscode stand-in (which builds no editor objects)
    for (const editor of vscode.window.visibleTextEditors ?? []) {
      if (editor.document.uri.fsPath !== uri.fsPath) {
        continue;
      }
      const grouped: Record<DomainMarkerFace, vscode.DecorationOptions[]> = {
        property: [], rpc: [], hook: [], dataKey: []
      };
      for (const span of entry?.spans ?? []) {
        grouped[span.face].push({
          range: new vscode.Range(
            new vscode.Position(span.line, span.character),
            new vscode.Position(span.line, span.character + span.length)
          ),
          hoverMessage: span.tooltip
        });
      }
      for (const face of Object.keys(grouped) as DomainMarkerFace[]) {
        editor.setDecorations(decorationTypes[face], grouped[face]);
      }
    }
  };

  const compute = async (document: vscode.TextDocument): Promise<void> => {
    const capturedVersion = document.version;
    if (!isEnabled() || document.languageId !== 'python') {
      cache.delete(document.uri.fsPath);
      applyToEditors(document.uri);
      return;
    }
    let spans: DomainMarkerSpan[];
    try {
      spans = await computeDomainMarkerSpans(document.getText(), document.uri.fsPath, resolvers);
    } catch {
      spans = [];
    }
    // Version guard: the document changed again during computation -> this round's result is voided (the next change event recomputes)
    if (document.version !== capturedVersion) {
      return;
    }
    cache.set(document.uri.fsPath, { version: capturedVersion, spans });
    applyToEditors(document.uri);
  };

  const schedule = (document: vscode.TextDocument, delay = 250): void => {
    if (document.languageId !== 'python') {
      return;
    }
    const existing = pending.get(document.uri.fsPath);
    if (existing) {
      clearTimeout(existing);
    }
    pending.set(
      document.uri.fsPath,
      setTimeout(() => {
        pending.delete(document.uri.fsPath);
        void compute(document);
      }, delay)
    );
  };

  disposables.push(
    vscode.workspace.onDidChangeTextDocument(event => {
      if (isEnabled() && event.document.languageId === 'python') {
        schedule(event.document);
      }
    }),
    vscode.workspace.onDidCloseTextDocument(document => {
      cache.delete(document.uri.fsPath);
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration('kbengine.domainMarkers')) {
        return;
      }
      if (!isEnabled()) {
        // Gate closed: clear the cache + clear visible editor decorations
        cache.clear();
        for (const editor of vscode.window.visibleTextEditors ?? []) {
          for (const face of Object.keys(decorationTypes) as DomainMarkerFace[]) {
            editor.setDecorations(decorationTypes[face], []);
          }
        }
        return;
      }
      for (const editor of vscode.window.visibleTextEditors ?? []) {
        if (editor.document.languageId === 'python') {
          schedule(editor.document, 0);
        }
      }
    }),
    { dispose: () => { for (const t of pending.values()) { clearTimeout(t); } pending.clear(); } },
    { dispose: () => { for (const face of Object.keys(decorationTypes) as DomainMarkerFace[]) { decorationTypes[face].dispose(); } } }
  );
  context.subscriptions.push(...disposables);
  // Active editor switch -> emit once for the just-activated python document (the real host always fires this event; the fake-vscode
  // stand-in does not, so it yields by the same feature-detect criterion as hotReload)
  if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(editor => {
        if (editor && isEnabled() && editor.document.languageId === 'python') {
          schedule(editor.document, 0);
        }
      })
    );
  }
  // Emit once for the python document being edited on activation (when the gate opens)
  const activeEditor = vscode.window.activeTextEditor;
  if (isEnabled() && activeEditor?.document.languageId === 'python') {
    schedule(activeEditor.document, 0);
  }
  return {
    dispose: () => {
      for (const item of disposables) { item.dispose(); }
    }
  };
}

/** For the pilot face table's size self-check (KODE-SYN-005 acceptance: the full 36-entry table is reachable) */
export const DOMAIN_MARKER_HOOK_ROSTER_SIZE = KBENGINE_HOOKS.length;
