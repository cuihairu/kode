// KODE-DICTTYPE-001: per-document ordinary-dict analysis cache (activation
// assembly). Same shape as the globalData dict index: sync-document on
// open/change (version-keyed), drop on close. Provider surfaces only read it
// — they never re-run a full-file analysis per hover keystroke.
//
// KODE-DICTTYPE-002 cross-file face: the core stays single-file + zero IO and
// plants `imported` stubs for import-bound receivers. This store is where
// those stubs meet the defining file's facts:
//   - forward leg (query in the importing file): the receiver's import target
//     resolves through pythonImportModuleCandidates (the same criterion the
//     class/base chains use) to a file, whose snapshot is read buffer-first
//     (readSharedFileSnapshot, never opening documents) and analyzed once per
//     snapshot version;
//   - reverse leg (query in the defining file): every known importer's stub
//     mutations fold into the defining module container, so a remote write
//     breaks `frozen` and joins the union with its own file:line provenance.
//   Merged containers are COPIES — the pristine per-file analyses stay
//   untouched, so a revision bump never double-counts — and carry
//   imported=false so buildReadQuery answers them. An import whose target
//   file or module container cannot be resolved is stripped, never guessed.
// Importers are discovered from synced documents plus one lazy workspace
// scan (ensureStarted, GLOBDATA-style, fire-and-forget from syncDocument).
// Until that scan converges, unknown importers may exist, so the frozen
// claim keeps its per-file scope: frozenScope='workspace' is only set on
// merged containers after convergence, and the hover text mirrors the scope.
import {
  analyzeDictValueTypeFile,
  importedContainerKey,
  queryDictValueTypeAtPosition,
  type DictContainerEntry,
  type DictKeyEntry,
  type DictValueTypeAnalysis,
  type DictValueTypeQuery,
  type DictValueKeyCompletionContext
} from './backend/dictValueTypeCore';
import { pythonImportModuleCandidates } from './backend/pythonClassIndex';
import { readSharedFileSnapshot, readSharedFileSnapshotIdentity } from './sharedFileSnapshot';
import { getWorkspaceImportList, resetWorkspaceImportListForTests } from './workspaceImportList';

interface CacheEntry {
  version: number;
  analysis: DictValueTypeAnalysis;
}

/** On-demand (non-open or not-current) file analysis, version-keyed. */
interface FileAnalysisEntry {
  /** `${snapshot.source}:${snapshot.version}` — the two version domains are
   * never compared cross-domain (shared snapshot contract). */
  versionKey: string;
  analysis: DictValueTypeAnalysis;
}

/** Document-like shape accepted by the store (real TextDocument and fake stubs). */
export interface DictValueDocumentLike {
  uri: { fsPath: string };
  version: number;
  getText(): string;
}

/** Slash-normalized file identity (same convention as pythonBaseChain). */
const fileKey = (fsPath: string): string => fsPath.replace(/\\/g, '/');

function cloneKeyEntry(entry: DictKeyEntry): DictKeyEntry {
  return {
    key: entry.key,
    types: [...entry.types],
    sites: [...entry.sites],
    untypedWrites: entry.untypedWrites,
    deletes: entry.deletes
  };
}

function entryOf(map: Map<string, DictKeyEntry>, signature: string): DictKeyEntry {
  let entry = map.get(signature);
  if (!entry) {
    entry = { key: signature, types: [], sites: [], untypedWrites: 0, deletes: 0 };
    map.set(signature, entry);
  }
  return entry;
}

/** Deep-enough copy of one container's fact maps (entries + sites arrays). */
function cloneContainer(container: DictContainerEntry): DictContainerEntry {
  const keys = new Map<string, DictKeyEntry>();
  for (const [signature, entry] of container.keys) {
    keys.set(signature, cloneKeyEntry(entry));
  }
  const nested = new Map<string, Map<string, DictKeyEntry>>();
  for (const [signature, sub] of container.nested) {
    const copy = new Map<string, DictKeyEntry>();
    for (const [subSignature, entry] of sub) {
      copy.set(subSignature, cloneKeyEntry(entry));
    }
    nested.set(signature, copy);
  }
  return { ...container, keys, nested };
}

/** Fold one importer stub's mutation facts into the merged container copy. */
function mergeStubInto(target: DictContainerEntry, stub: DictContainerEntry): void {
  target.initCount += stub.initCount;
  target.tainted = target.tainted || stub.tainted;
  target.subscriptWrites += stub.subscriptWrites;
  target.unknownKeyWrites += stub.unknownKeyWrites;
  target.deletes += stub.deletes;
  for (const [signature, entry] of stub.keys) {
    const merged = entryOf(target.keys, signature);
    for (const type of entry.types) {
      if (!merged.types.includes(type)) {
        merged.types.push(type); // union, first-seen order preserved
      }
    }
    merged.sites.push(...entry.sites);
    merged.untypedWrites += entry.untypedWrites;
    merged.deletes += entry.deletes;
  }
  for (const [signature, sub] of stub.nested) {
    for (const [subSignature, entry] of sub) {
      const merged = entryOf(target.nested.get(signature) ?? (() => {
        const created = new Map<string, DictKeyEntry>();
        target.nested.set(signature, created);
        return created;
      })(), subSignature);
      for (const type of entry.types) {
        if (!merged.types.includes(type)) {
          merged.types.push(type);
        }
      }
      merged.sites.push(...entry.sites);
      merged.untypedWrites += entry.untypedWrites;
      merged.deletes += entry.deletes;
    }
  }
}

/** A remote write of any shape breaks the cross-file frozen claim. */
function stubKeepsFrozen(stub: DictContainerEntry): boolean {
  return (
    stub.subscriptWrites === 0 &&
    stub.deletes === 0 &&
    !stub.tainted &&
    stub.initCount === 0
  );
}

/**
 * Ordinary-dict type index: one pristine analysis per open document,
 * refreshed when the document version changes, plus the KODE-DICTTYPE-002
 * cross-file merge view described in the file header. Provider surfaces only
 * ever see the merged view (never a bare imported stub).
 */
export class DictValueTypeStore {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly fileCache = new Map<string, FileAnalysisEntry>();
  /** importer fileKey → resolved target fileKeys of its imports. */
  private readonly fileImportTargets = new Map<string, Set<string>>();
  /** target fileKey → importer fileKeys (reverse import index). */
  private readonly importersOf = new Map<string, Set<string>>();
  /** `${importerKey}|${module}` → resolved target fileKey (null = unresolved). */
  private readonly targetFileCache = new Map<string, string | null>();
  /** `${targetKey}::${containerName}` → merged container, revision-gated. */
  private readonly mergeCache = new Map<string, { revision: number; container: DictContainerEntry | null }>();
  /** Bumps on every fact change; merged views recompute lazily per revision. */
  private revision = 0;
  private scanPromise: Promise<void> | null = null;
  private importScanReady = false;

  /** Bound on importer files merged per container (bounded hover cost on
   * huge workspaces); beyond it the frozen claim keeps per-file scope. */
  private static readonly MAX_MERGE_IMPORTERS = 128;

  syncDocument(document: DictValueDocumentLike): DictValueTypeAnalysis {
    const key = fileKey(document.uri.fsPath);
    const cached = this.entries.get(key);
    let analysis: DictValueTypeAnalysis;
    if (cached && cached.version === document.version) {
      analysis = cached.analysis;
    } else {
      analysis = analyzeDictValueTypeFile(document.getText(), document.uri.fsPath);
      this.entries.set(key, { version: document.version, analysis });
      this.registerImports(key, analysis.imports);
      this.revision += 1;
    }
    this.ensureImportScan();
    return this.buildView(key, analysis);
  }

  get(document: DictValueDocumentLike): DictValueTypeAnalysis | null {
    const cached = this.entries.get(fileKey(document.uri.fsPath));
    if (!cached || cached.version !== document.version) {
      return null;
    }
    return cached.analysis;
  }

  /** Position query (read key of an ordinary dict); null = not our face. */
  queryAt(
    document: DictValueDocumentLike,
    lineText: string,
    line: number,
    character: number
  ): DictValueTypeQuery | null {
    // Version-keyed sync first: a hover keystroke never re-parses an
    // unchanged document (cache hit), but a stale version can never answer.
    const analysis = this.syncDocument(document);
    return queryDictValueTypeAtPosition(analysis, lineText, line, character);
  }

  /** Resolve a completion context receiver against this document's analysis. */
  resolveReceiver(
    document: DictValueDocumentLike,
    ctx: DictValueKeyCompletionContext
  ): DictValueTypeQuery[] {
    const analysis = this.syncDocument(document);

    const container =
      ctx.receiver.startsWith('self.')
        ? (() => {
            const cls = analysis.classAtLine[ctx.line];
            return cls
              ? analysis.containers.get(`self:${cls}:${ctx.receiver}`) ?? null
              : null;
          })()
        : // module binding wins over an import of the same name (a local
          // `C = {...}` rebind shadows `from M import C`, same order as core)
          analysis.containers.get(`module::${ctx.receiver}`) ??
          analysis.containers.get(importedContainerKey(ctx.receiver)) ??
          null;
    if (!container) {
      return [];
    }
    const results: DictValueTypeQuery[] = [];
    for (const entry of container.keys.values()) {
      if (!entry.key.startsWith(ctx.partial)) {
        continue;
      }
      results.push({
        container,
        entry,
        nestedKey: null,
        types: entry.types,
        frozen: container.frozen,
        frozenScope: container.frozenScope
      });
    }
    return results;
  }

  close(document: DictValueDocumentLike): void {
    const key = fileKey(document.uri.fsPath);
    this.entries.delete(key);
    this.fileCache.delete(key); // the next read re-stats the disk file
    this.revision += 1;
  }

  /** GLOBDATA-style lazy start: syncDocument kicks the workspace import scan
   * in the background; tests/warmup may await convergence explicitly. After
   * it resolves, frozenScope='workspace' claims cover every known importer. */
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
    this.revision += 1;
    this.scanPromise = null;
    this.importScanReady = false;
    resetWorkspaceImportListForTests();
  }

  // --- cross-file internals -------------------------------------------------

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
      // scan failure keeps the per-file frozen scope (honest, no guessing)
    }
    this.revision += 1;
  }

  /** Rebuild one file's contribution to the reverse import index. */
  private registerImports(
    importerKey: string,
    imports: DictValueTypeAnalysis['imports']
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

  /** Module name → file (first matching candidate wins, Python semantics);
   * identity probe only, no content read. Cached: path resolution depends on
   * the file set, not on file contents; reset()/close() lifecycle documented. */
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

  /** Buffer-first analysis of any file (open documents keep their edit
   * serial as the version; disk files use mtimeMs — never compared cross-domain). */
  private analysisForFile(fsPath: string): DictValueTypeAnalysis | null {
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
    const analysis = analyzeDictValueTypeFile(snapshot.content, snapshot.fsPath);
    this.fileCache.set(key, { versionKey, analysis });
    return analysis;
  }

  /** Merged facts of one module container: defining file + every known
   * importer stub (deterministic importer order; self-imports skipped). */
  private mergedContainer(targetKey: string, containerName: string): DictContainerEntry | null {
    const cacheKey = `${targetKey}::${containerName}`;
    const cached = this.mergeCache.get(cacheKey);
    if (cached && cached.revision === this.revision) {
      return cached.container;
    }
    const container = this.computeMergedContainer(targetKey, containerName);
    this.mergeCache.set(cacheKey, { revision: this.revision, container });
    return container;
  }

  private computeMergedContainer(
    targetKey: string,
    containerName: string
  ): DictContainerEntry | null {
    const targetAnalysis = this.analysisForFile(targetKey);
    const def = targetAnalysis?.containers.get(`module::${containerName}`);
    if (!def) {
      return null; // no defining module dict → stripped, never guessed
    }
    const merged = cloneContainer(def);
    const allImporters = [...(this.importersOf.get(targetKey) ?? [])].sort();
    const truncated = allImporters.length > DictValueTypeStore.MAX_MERGE_IMPORTERS;
    const importers = allImporters.slice(0, DictValueTypeStore.MAX_MERGE_IMPORTERS);
    for (const importerKey of importers) {
      if (importerKey === targetKey) {
        continue;
      }
      const importerAnalysis = this.analysisForFile(importerKey);
      if (!importerAnalysis) {
        continue;
      }
      for (const candidate of importerAnalysis.containers.values()) {
        if (!candidate.imported || !candidate.importTarget) {
          continue;
        }
        if (candidate.importTarget.containerName !== containerName) {
          continue;
        }
        if (this.resolveTargetFile(importerKey, candidate.importTarget.module) !== targetKey) {
          continue;
        }
        mergeStubInto(merged, candidate);
      }
    }
    merged.frozen = def.frozen && this.remoteStubsKeepFrozen(targetKey, containerName);
    if (this.importScanReady && !truncated) {
      merged.frozenScope = 'workspace';
    }
    return merged;
  }

  /** Second pass over the same importer set for the frozen verdict; kept
   * separate from mergeStubInto so the union merge and the frozen rule stay
   * independently provable (R5 removes the importer union, not this rule). */
  private remoteStubsKeepFrozen(targetKey: string, containerName: string): boolean {
    const capped = [...(this.importersOf.get(targetKey) ?? [])].sort().slice(0, DictValueTypeStore.MAX_MERGE_IMPORTERS);
    for (const importerKey of capped) {
      if (importerKey === targetKey) {
        continue;
      }
      const importerAnalysis = this.analysisForFile(importerKey);
      if (!importerAnalysis) {
        continue;
      }
      for (const candidate of importerAnalysis.containers.values()) {
        if (!candidate.imported || !candidate.importTarget) {
          continue;
        }
        if (candidate.importTarget.containerName !== containerName) {
          continue;
        }
        if (this.resolveTargetFile(importerKey, candidate.importTarget.module) !== targetKey) {
          continue;
        }
        if (!stubKeepsFrozen(candidate)) {
          return false;
        }
      }
    }
    return true;
  }

  /** The provider-facing view: forward-planted merged containers for import
   * receivers + reverse-merged defining containers for known importers.
   * Zero-copy fast path when the file has no cross-file face at all. */
  private buildView(key: string, analysis: DictValueTypeAnalysis): DictValueTypeAnalysis {
    const importers = this.importersOf.get(key);
    if (analysis.importTargetsUsed.size === 0 && (!importers || importers.size === 0)) {
      return analysis;
    }
    const containers = new Map(analysis.containers);
    for (const [receiver, target] of analysis.importTargetsUsed) {
      const plantedKey = importedContainerKey(receiver);
      const targetKey = this.resolveTargetFile(key, target.module);
      const merged =
        targetKey && targetKey !== key
          ? this.mergedContainer(targetKey, target.containerName)
          : null;
      if (!merged) {
        containers.delete(plantedKey); // unresolved import: stripped, not guessed
        continue;
      }
      containers.set(plantedKey, {
        ...merged,
        id: plantedKey,
        name: receiver,
        scope: 'imported',
        scopeId: target.module,
        importTarget: target
      });
    }
    if (importers && importers.size > 0) {
      for (const container of analysis.containers.values()) {
        if (container.scope !== 'module') {
          continue;
        }
        const merged = this.mergedContainer(key, container.name);
        if (merged) {
          containers.set(container.id, merged);
        }
      }
    }
    return { ...analysis, containers };
  }
}
