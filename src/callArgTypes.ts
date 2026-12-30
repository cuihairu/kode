// KODE-CALLARG-001: call-site argument → parameter type aggregation (store
// layer; the pure per-file extraction lives in backend/callArgTypesCore).
//
// Aggregation direction: many call sites → one def. For a def in file F the
// facts come from F's own calls plus every file that imports F (the same
// reverse import index discipline as DictValueTypeStore): synced documents
// register their imports on sync, and one lazy workspace scan
// (ensureStarted, fire-and-forget from syncDocument) discovers disk files.
// A callee resolves to a concrete def only through:
//   - same-file module function `f(...)` or same-class `self.m(...)` /
//     same-file class `C.m(...)`;
//   - from-import `from M import f [as g]` → `f(...)` / `g(...)` (the def name
//     is the imported SYMBOL, the alias only names the receiver);
//   - plain `import M` → `M.f(...)` (dotted module paths included);
//   - from-import of a class `from M import C` → `C.m(...)`.
// Instance calls `obj.m(...)` (receiver class unknown), `*args` / `**kwargs`
// unpackings (positional mapping uncertain) and non-literal argument
// expressions are honest unknowns — never guessed.
//
// Results are partial-real while the workspace scan is cold: types cover the
// indexed call sites and the query's scanReady flag says whether more may
// exist. No call sites at all → null (the parameter keeps its ordinary face).
import {
  analyzeCallArgTypesFile,
  callFunctionKey,
  findCallFunctionDef,
  type CallArgTypeAnalysis,
  type CallFunctionDef,
  type CallParamFact,
  type CallSiteFact
} from './backend/callArgTypesCore';
import { pythonImportModuleCandidates } from './backend/pythonClassIndex';
import { readSharedFileSnapshot, readSharedFileSnapshotIdentity } from './sharedFileSnapshot';
import { getWorkspaceImportList, resetWorkspaceImportListForTests } from './workspaceImportList';

export interface CallArgDocumentLike {
  uri: { fsPath: string };
  version: number;
  getText(): string;
}

/** One argument expression that contributed a type to a parameter. */
export interface CallArgSite {
  file: string;
  /** 0-based line of the argument expression. */
  line: number;
  type: string;
}

/** Merged argument facts for one parameter (the hover/inlay face). */
export interface CallParamQuery {
  functionName: string;
  className: string | null;
  param: CallParamFact;
  types: string[];
  sites: CallArgSite[];
  /** Arguments mapped to this parameter whose type could not be inferred. */
  unknownArgs: number;
  /** False while the workspace scan is cold: facts cover indexed call sites
   * only (partial-real, the GLOBDATA honesty contract). */
  scanReady: boolean;
}

interface CacheEntry {
  version: number;
  analysis: CallArgTypeAnalysis;
}

interface FileAnalysisEntry {
  versionKey: string;
  analysis: CallArgTypeAnalysis;
}

interface MergedParamFacts {
  types: string[];
  sites: CallArgSite[];
  unknownArgs: number;
}

interface DocumentMergedFactsEntry {
  revision: number;
  /** callFunctionKey(def.className, def.name) → per-param facts. */
  facts: Map<string, Map<string, MergedParamFacts>>;
  truncated: boolean;
}

const fileKey = (fsPath: string): string => fsPath.replace(/\\/g, '/');

/** The def a call site points at (fileKey + class + name). */
interface CallTarget {
  fileKey: string;
  className: string | null;
  name: string;
}

/**
 * Workspace call-argument index: one pristine analysis per open document,
 * version-keyed, plus the cross-file merge described in the file header.
 */
export class CallArgTypeStore {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly fileCache = new Map<string, FileAnalysisEntry>();
  private readonly fileImportTargets = new Map<string, Set<string>>();
  private readonly importersOf = new Map<string, Set<string>>();
  private readonly targetFileCache = new Map<string, string | null>();
  /** `${fileKey}::${className}::${name}` → per-param merged facts. */
  private readonly mergeCache = new Map<
    string,
    { revision: number; facts: Map<string, MergedParamFacts> | null; truncated: boolean }
  >();
  /** Whole-document inlay aggregation: one source/call walk shared by all defs. */
  private readonly documentMergeCache = new Map<string, DocumentMergedFactsEntry>();
  private revision = 0;
  private scanPromise: Promise<void> | null = null;
  private importScanReady = false;

  /** Bound on importer files merged per def (keeps one hover bounded on
   * huge workspaces); beyond it the query stays honestly partial-real. */
  private static readonly MAX_MERGE_IMPORTERS = 128;

  syncDocument(document: CallArgDocumentLike): CallArgTypeAnalysis {
    const key = fileKey(document.uri.fsPath);
    const cached = this.entries.get(key);
    let analysis: CallArgTypeAnalysis;
    if (cached && cached.version === document.version) {
      analysis = cached.analysis;
    } else {
      analysis = analyzeCallArgTypesFile(document.getText(), document.uri.fsPath);
      this.entries.set(key, { version: document.version, analysis });
      this.registerImports(key, analysis.imports);
      this.revision += 1;
    }
    this.ensureImportScan();
    return analysis;
  }

  close(document: CallArgDocumentLike): void {
    const key = fileKey(document.uri.fsPath);
    this.entries.delete(key);
    this.fileCache.delete(key);
    this.revision += 1;
  }

  /** Lazy workspace scan start; syncDocument kicks it in the background,
   * tests/warmup may await convergence explicitly. */
  async ensureStarted(): Promise<void> {
    this.ensureImportScan();
    await this.scanPromise;
  }

  /** Test-only: drop all cached analyses and the whole import knowledge. */
  reset(): void {
    this.entries.clear();
    this.fileCache.clear();
    this.fileImportTargets.clear();
    this.importersOf.clear();
    this.targetFileCache.clear();
    this.mergeCache.clear();
    this.documentMergeCache.clear();
    this.revision += 1;
    this.scanPromise = null;
    this.importScanReady = false;
    resetWorkspaceImportListForTests();
  }

  /** Position query on a parameter NAME of a def signature. Annotated
   * parameters (declaration type wins), self/cls and variadics are not faces. */
  queryParameterAt(
    document: CallArgDocumentLike,
    line: number,
    character: number
  ): CallParamQuery | null {
    const analysis = this.syncDocument(document);
    const fn = this.functionAtParamPosition(analysis, line, character);
    if (!fn) {
      return null;
    }
    const param = fn.param;
    const merged = this.mergedFacts(analysis.file, fn.def);
    const facts = merged.facts?.get(param.name);
    if (!facts || facts.types.length === 0) {
      return null; // no inferable argument types: no face, no invention
    }
    return {
      functionName: fn.def.name,
      className: fn.def.className,
      param,
      types: facts.types,
      sites: facts.sites,
      unknownArgs: facts.unknownArgs,
      scanReady: this.importScanReady && !merged.truncated
    };
  }

  /** All inferable parameters of this document (the inlay face). Each entry
   * carries the parameter position and its merged types (empty = no hint). */
  collectParamHints(
    document: CallArgDocumentLike,
    startLine: number,
    endLine: number
  ): CallParamQuery[] {
    const analysis = this.syncDocument(document);
    const hints: CallParamQuery[] = [];
    // Visible-range first: a small viewport must never pay for the file's
    // unrelated defs (CALLARG-HOTPATH-001, 2026-12-27).
    const candidates = analysis.functions.filter(def => def.params.some(param =>
      param.line >= startLine && param.line <= endLine &&
      !param.annotated && !param.selfParam && !param.variadic
    ));
    const merged = candidates.length > 0 ? this.mergedFactsForDocument(analysis) : null;
    for (const def of candidates) {
      const facts = merged?.facts.get(callFunctionKey(def.className, def.name));
      for (const param of def.params) {
        if (param.line < startLine || param.line > endLine) {
          continue;
        }
        if (param.annotated || param.selfParam || param.variadic) {
          continue;
        }
        const paramFacts = facts?.get(param.name);
        if (!paramFacts || paramFacts.types.length === 0) {
          continue;
        }
        hints.push({
          functionName: def.name,
          className: def.className,
          param,
          types: paramFacts.types,
          sites: paramFacts.sites,
          unknownArgs: paramFacts.unknownArgs,
          scanReady: this.importScanReady && !(merged?.truncated ?? false)
        });
      }
    }
    return hints;
  }

  // --- cross-file internals -------------------------------------------------

  private functionAtParamPosition(
    analysis: CallArgTypeAnalysis,
    line: number,
    character: number
  ): { def: CallFunctionDef; param: CallParamFact } | null {
    for (const def of analysis.functions) {
      for (const param of def.params) {
        if (param.line !== line) {
          continue;
        }
        if (character < param.nameStart || character > param.nameEnd) {
          continue;
        }
        if (param.annotated || param.selfParam || param.variadic) {
          return null;
        }
        return { def, param };
      }
    }
    return null;
  }

  private ensureImportScan(): void {
    if (this.scanPromise) {
      return;
    }
    this.scanPromise = this.runImportScan();
  }

  private async runImportScan(): Promise<void> {
    try {
      // Resolving previously unseen modules can probe several search roots.
      const entries = await getWorkspaceImportList();
      let slice = performance.now();
      for (const entry of entries) {
        if (performance.now() - slice >= 5) {
          await new Promise<void>(resolve => setImmediate(resolve));
          slice = performance.now();
        }
        if (!this.fileImportTargets.has(entry.fileKey)) this.registerImports(entry.fileKey, entry.imports);
      }
      this.importScanReady = true;
    } catch {
      // scan failure keeps the partial-real flag honest (scanReady=false)
    }
    this.revision += 1;
  }

  private registerImports(
    importerKey: string,
    imports: CallArgTypeAnalysis['imports']
  ): void {
    const previous = this.fileImportTargets.get(importerKey);
    if (previous) {
      for (const targetKey of previous) {
        this.importersOf.get(targetKey)?.delete(importerKey);
      }
    }
    const next = new Set<string>();
    for (const binding of imports.values()) {
      const targetKey = this.resolveTargetFile(importerKey, binding.module);
      if (!targetKey || targetKey === importerKey) {
        continue;
      }
      next.add(targetKey);
      let set = this.importersOf.get(targetKey);
      if (!set) {
        set = new Set();
        this.importersOf.set(targetKey, set);
      }
      set.add(importerKey);
    }
    this.fileImportTargets.set(importerKey, next);
  }

  private resolveTargetFile(importerKey: string, module: string): string | null {
    // Search roots are directory-relative. Reuse misses as well as hits.
    const cacheKey = importerKey.slice(0, importerKey.lastIndexOf('/') + 1) + '|' + module;
    if (this.targetFileCache.has(cacheKey)) {
      return this.targetFileCache.get(cacheKey) ?? null;
    }
    let resolved: string | null = null;
    for (const candidate of pythonImportModuleCandidates(importerKey, module)) {
      if (readSharedFileSnapshotIdentity(candidate)) {
        resolved = fileKey(candidate);
        break;
      }
    }
    this.targetFileCache.set(cacheKey, resolved);
    return resolved;
  }

  private analysisForFile(fsPath: string): CallArgTypeAnalysis | null {
    const key = fileKey(fsPath);
    const snapshot = readSharedFileSnapshot(fsPath);
    if (!snapshot) {
      return null;
    }
    if (snapshot.source === 'document') {
      const openEntry = this.entries.get(key);
      if (openEntry && snapshot.version === openEntry.version) {
        return openEntry.analysis;
      }
    }
    const versionKey = `${snapshot.source}:${snapshot.version ?? 0}`;
    const cached = this.fileCache.get(key);
    if (cached && cached.versionKey === versionKey) {
      return cached.analysis;
    }
    const analysis = analyzeCallArgTypesFile(snapshot.content, snapshot.fsPath);
    this.fileCache.set(key, { versionKey, analysis });
    return analysis;
  }

  /** Resolve one call site against the calling file's own defs + imports. */
  private resolveCallTarget(analysis: CallArgTypeAnalysis, call: CallSiteFact): CallTarget | null {
    const selfKey = fileKey(analysis.file);
    const callee = call.callee;
    if (callee.startsWith('self.')) {
      const className = analysis.classAtLine[call.line];
      if (!className) {
        return null;
      }
      const name = callee.slice('self.'.length);
      return findCallFunctionDef(analysis, className, name)
        ? { fileKey: selfKey, className, name }
        : null;
    }
    if (!callee.includes('.')) {
      if (findCallFunctionDef(analysis, null, callee)) {
        return { fileKey: selfKey, className: null, name: callee };
      }
      const binding = analysis.imports.get(callee);
      if (!binding || binding.symbol === undefined) {
        return null; // unknown name / plain module receiver: not this face
      }
      // from M import f [as g]: the def is the imported SYMBOL (a module
      // function or a class — a class call is not a parameter face of m)
      const targetKey = this.resolveTargetFile(selfKey, binding.module);
      return targetKey ? { fileKey: targetKey, className: null, name: binding.symbol } : null;
    }
    // dotted callee: same-file class first (`C.m`), then imports
    const dot = callee.indexOf('.');
    const head = callee.slice(0, dot);
    const rest = callee.slice(dot + 1);
    if (!rest.includes('.')) {
      if (findCallFunctionDef(analysis, head, rest)) {
        return { fileKey: selfKey, className: head, name: rest };
      }
      const binding = analysis.imports.get(head);
      if (binding && binding.symbol !== undefined) {
        // from M import C: a method of the imported class
        const targetKey = this.resolveTargetFile(selfKey, binding.module);
        return targetKey ? { fileKey: targetKey, className: binding.symbol, name: rest } : null;
      }
    }
    // plain `import M` / `import pkg.mod`: the attribute is a module function
    for (const [, binding] of analysis.imports) {
      if (binding.symbol !== undefined) {
        continue;
      }
      const alias = binding.module.split('.')[0];
      const prefixes = new Set<string>([binding.module, alias]);
      for (const prefix of prefixes) {
        if (!callee.startsWith(`${prefix}.`)) {
          continue;
        }
        const name = callee.slice(prefix.length + 1);
        if (name && !name.includes('.')) {
          const targetKey = this.resolveTargetFile(selfKey, prefix);
          return targetKey ? { fileKey: targetKey, className: null, name } : null;
        }
      }
    }
    return null; // instance call obj.m / deeper chains: honest unknown
  }

  /** Whole-document aggregation for inlay: each source/call is visited once
   * and the resolved target is shared by every def in the document. This
   * replaces the old D × S × C repeated resolution (CALLARG-HOTPATH-001). */
  private mergedFactsForDocument(analysis: CallArgTypeAnalysis): DocumentMergedFactsEntry {
    const key = fileKey(analysis.file);
    const cached = this.documentMergeCache.get(key);
    if (cached && cached.revision === this.revision) {
      return cached;
    }
    const computed = this.computeMergedFactsForDocument(analysis);
    const entry = { revision: this.revision, ...computed };
    this.documentMergeCache.set(key, entry);
    return entry;
  }

  private computeMergedFactsForDocument(
    analysis: CallArgTypeAnalysis
  ): Omit<DocumentMergedFactsEntry, 'revision'> {
    const defKey = fileKey(analysis.file);
    const defsByTarget = new Map<string, CallFunctionDef[]>();
    for (const def of analysis.functions) {
      const key = callFunctionKey(def.className, def.name);
      const defs = defsByTarget.get(key) ?? [];
      defs.push(def);
      defsByTarget.set(key, defs);
    }
    const allImporters = [...(this.importersOf.get(defKey) ?? [])].sort();
    const truncated = allImporters.length > CallArgTypeStore.MAX_MERGE_IMPORTERS;
    const sources = new Set<string>([defKey]);
    for (const importer of allImporters.slice(0, CallArgTypeStore.MAX_MERGE_IMPORTERS)) {
      sources.add(importer);
    }
    const facts = new Map<string, Map<string, MergedParamFacts>>();
    for (const sourceKey of [...sources].sort()) {
      const sourceAnalysis = sourceKey === defKey ? analysis : this.analysisForFile(sourceKey);
      if (!sourceAnalysis) {
        continue;
      }
      for (const call of sourceAnalysis.calls) {
        const target = this.resolveCallTarget(sourceAnalysis, call);
        if (!target || target.fileKey !== defKey) {
          continue;
        }
        const targetKey = callFunctionKey(target.className, target.name);
        const targetDefs = defsByTarget.get(targetKey);
        if (!targetDefs || call.args.some(arg => arg.unpacking)) {
          continue;
        }
        for (const def of targetDefs) {
          const defFacts = facts.get(targetKey) ?? new Map<string, MergedParamFacts>();
          facts.set(targetKey, defFacts);
          let positionalIndex = 0;
          for (const arg of call.args) {
            const param = arg.keyword
              ? def.params.find(
                  candidate =>
                    candidate.name === arg.keyword && !candidate.selfParam && !candidate.variadic
                )
              : def.positional[positionalIndex++];
            if (!param) {
              continue;
            }
            const merged = defFacts.get(param.name) ?? { types: [], sites: [], unknownArgs: 0 };
            defFacts.set(param.name, merged);
            if (arg.type === null) {
              merged.unknownArgs += 1;
              continue;
            }
            if (!merged.types.includes(arg.type)) {
              merged.types.push(arg.type);
            }
            merged.sites.push({ file: sourceAnalysis.file, line: arg.line, type: arg.type });
          }
        }
      }
    }
    return { facts, truncated };
  }

  /** Merge the argument facts of every call site that resolves to this def. */
  private mergedFacts(
    defFile: string,
    def: CallFunctionDef
  ): { facts: Map<string, MergedParamFacts> | null; truncated: boolean } {
    const defKey = fileKey(defFile);
    const cacheKey = `${defKey}::${def.className ?? ''}::${def.name}`;
    const cached = this.mergeCache.get(cacheKey);
    if (cached && cached.revision === this.revision) {
      return cached;
    }
    const computed = this.computeMergedFacts(defKey, def);
    this.mergeCache.set(cacheKey, { revision: this.revision, ...computed });
    return computed;
  }

  private computeMergedFacts(
    defKey: string,
    def: CallFunctionDef
  ): { facts: Map<string, MergedParamFacts> | null; truncated: boolean } {
    const allImporters = [...(this.importersOf.get(defKey) ?? [])].sort();
    const truncated = allImporters.length > CallArgTypeStore.MAX_MERGE_IMPORTERS;
    const sources = new Set<string>([defKey]);
    for (const importer of allImporters.slice(0, CallArgTypeStore.MAX_MERGE_IMPORTERS)) {
      sources.add(importer);
    }
    const facts = new Map<string, MergedParamFacts>();
    let any = false;
    for (const sourceKey of [...sources].sort()) {
      const analysis = this.analysisForFile(sourceKey);
      if (!analysis) {
        continue;
      }
      for (const call of analysis.calls) {
        const target = this.resolveCallTarget(analysis, call);
        if (
          !target ||
          target.fileKey !== defKey ||
          target.className !== def.className ||
          target.name !== def.name
        ) {
          continue;
        }
        if (call.args.some(arg => arg.unpacking)) {
          continue; // positional mapping uncertain: skip honestly
        }
        any = true;
        let positionalIndex = 0;
        for (const arg of call.args) {
          const param = arg.keyword
            ? def.params.find(
                candidate =>
                  candidate.name === arg.keyword && !candidate.selfParam && !candidate.variadic
              )
            : def.positional[positionalIndex++];
          if (!param) {
            continue; // extra positional / unknown keyword: unmapped, no facts
          }
          const merged = facts.get(param.name) ?? { types: [], sites: [], unknownArgs: 0 };
          facts.set(param.name, merged);
          if (arg.type === null) {
            merged.unknownArgs += 1;
            continue;
          }
          if (!merged.types.includes(arg.type)) {
            merged.types.push(arg.type);
          }
          merged.sites.push({ file: analysis.file, line: arg.line, type: arg.type });
        }
      }
    }
    return { facts: any ? facts : null, truncated };
  }
}

let sharedStore: CallArgTypeStore | null = null;

/** Session-wide shared store (same singleton discipline as getSemanticIndex):
 * the hover/inlay faces use it without touching the languageServices assembly
 * lines (perf anchors stay put). */
export function getCallArgTypeStore(): CallArgTypeStore {
  if (!sharedStore) {
    sharedStore = new CallArgTypeStore();
  }
  return sharedStore;
}

/** Test-only: drop the shared store and all of its index knowledge. */
export function resetCallArgTypeStoreForTests(): void {
  sharedStore?.reset();
  sharedStore = null;
}
