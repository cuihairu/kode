import * as path from 'path';
import * as vscode from 'vscode';
import { performance } from 'perf_hooks';
import { findFilesAcrossRoots, getExternalScanRoots } from './scanRoots';
import { PY_SCAN_EXCLUDE } from './backend/pythonScanRules';
import { createWatcherPathFilter, isExcludedScanPath } from './indexWatcherScope';
import { getKbeAliases } from './kbeModuleIndex';

// GLOBDATA-001 (user order 2026-10-30): key-access index over KBEngine.globalData / baseAppData /
// cellAppData, the three cross-process data dicts. Engine-side facts (verified against source at
// /home/cui/workspaces/kbengine): all three are GlobalDataClient (Dict[str, Any]) module attributes;
// key/value go through script::Pickler (pickle.dumps) serialization → dbmgr
// GlobalDataServer broadcast → the receiving side's Pickler::unpickle restores the same Python object
// (globaldata_client.cpp:98-104, entity_app.h:1261-1308) — a type set on one side
// is recoverable on the other, so write-site value types can be inferred at read sites. Topology: globalData → all
// processes, baseAppData → baseapp only, cellAppData → cellapp only (globaldata_
// server.cpp:60-110)。
//
// Key granularity (user-set caliber): string literals by their value, identifiers by their name text; computed keys
// `"SERVER_" + str(id)` / f"SERVER_{id}" normalize to a "literal skeleton + `*` wildcard"
// signature (e.g. SERVER_*); the same signature links keys into one family; fully dynamic (a + b, no literal anchor)
// is not indexed. Write sites `[K] = RHS` (augmented assignment counts as a write with no value type), read sites `[K]`, and
// `.get(K[, default])`. The pure-logic scan face does not depend on vscode; the index class mirrors WorkspaceIndex
// (cache/revisions/building + findFilesAcrossRoots + watcher + noteSaved)。

import {
  EDIT_ASYNC_THRESHOLD_BYTES,
  EDIT_COMMIT_ACCESS_SLICE,
  EDIT_SCAN_LINE_SLICE,
  diffFunctionDefs,
  yieldToHost,
  extractFunctionReturns,
  findKbeDataDictAccesses,
  findKbeDataDictAccessesSliced,
  resolveFunctionReturns,
  type KbeDataDictAccess,
  type KbeDataDictSite,
  type SlicedScanStats
} from './backend/globalDataIndexCore';

export {
  KBENGINE_DATA_DICTS,
  buildPythonCodeMask,
  extractFunctionReturns,
  extractModuleConstantBindings,
  findKbeDataDictAccesses,
  findKbeDataDictAccessesSliced,
  findLineCommentIndex,
  getDataDictAccessInCodeContext,
  getKbeDataDictAccessAtPosition,
  inferDataDictValueType,
  isKeyInsideLineComment,
  normalizeKeySignature,
  resolveFunctionReturns,
  type KbeDataDictAccess,
  type KbeDataDictName,
  type KbeDataDictSite,
  type SlicedScanStats
} from './backend/globalDataIndexCore';

/**
 * AUD-068: the scope root a file belongs to (cross-process dicts do not share a namespace across projects/clusters).
 * Deepest workspace root prefix, else the external scan root (assetsRoot) prefix, else '' (independent
 * scope). Both inverted keys and queries carry root identity; same-named keys in different roots no longer cross-jump.
 */
export function resolveScopeRoot(fsPath: string): string {
  let best: string | null = null;
  const consider = (root: string): void => {
    const base = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (fsPath === root || fsPath.startsWith(base)) {
      if (best === null || root.length > best.length) {
        best = root;
      }
    }
  };
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    consider(folder.uri.fsPath);
  }
  if (best === null) {
    for (const root of getExternalScanRoots()) {
      consider(root);
    }
  }
  return best ?? '';
}

const siteKey = (root: string, dict: string, keySignature: string): string =>
  `${root}\u0000${dict}\u0000${keySignature}`;

/**
 * AUD-076 (R4-F11): budgeted inverted-index commit — remove old accesses + add new accesses, yielding a macro-task
 * beat every `EDIT_COMMIT_ACCESS_SLICE` accesses. The commit itself cannot be cancelled midway
 * (an interruption would leave a half-committed state), but yielding between slices keeps the host from being
 * held continuously; whether to proceed is re-checked once by the caller before the commit (only the newest generation commits).
 */
export async function replaceFileSitesSliced(
  byKey: Map<string, KbeDataDictSite[]>,
  fsPath: string,
  previous: KbeDataDictAccess[],
  next: KbeDataDictAccess[],
  accessSlice = EDIT_COMMIT_ACCESS_SLICE,
  keysByFile?: Map<string, Set<string>>,
  isStale?: () => boolean
): Promise<SlicedScanStats> {
  const root = resolveScopeRoot(fsPath);
  let sliceCount = 0;
  let maxSliceMs = 0;
  // P1-1: total-withdrawal data source — files with a forward map are swept by that map (covers any in-flight interleaving: sync commit/
  // root removal/invalidation clearing the inverted index sweeps all old sites of this file in one pass, so old keys are not revived); callers
  // without bookkeeping fall back to the previous list.
  const owned = keysByFile?.get(fsPath);
  const removalKeys: string[] = owned
    ? [...owned]
    : previous
        .filter(access => access.keySignature !== null)
        .map(access => siteKey(root, access.dict, access.keySignature as string));
  for (let start = 0; start < removalKeys.length; start += accessSlice) {
    // P1 (review 2026-11-24): the yield resume point re-checks before writing. Before the fix the check came only after writing,
    // so if the text was deleted/replaced during the yielded beat, resuming the first slice always missed one slice before stopping.
    if (isStale?.()) {
      return { sliceCount, maxSliceMs };
    }
    const t0 = performance.now();
    const end = Math.min(start + accessSlice, removalKeys.length);
    for (let i = start; i < end; i += 1) {
      const key = removalKeys[i];
      owned?.delete(key);
      const sites = byKey.get(key);
      if (!sites) {
        continue;
      }
      const kept = sites.filter(site => site.file !== fsPath);
      if (kept.length === 0) {
        byKey.delete(key);
      } else {
        byKey.set(key, kept);
      }
    }
    sliceCount += 1;
    maxSliceMs = Math.max(maxSliceMs, performance.now() - t0);
    if (end < removalKeys.length) {
      // P1-1: text replaced during commit (file shrank / new edit) → stop writing remaining old slices. Sites already
      // committed are registered in keysByFile and left for the next commit's total withdrawal; old keys are not revived.
      if (isStale?.()) {
        return { sliceCount, maxSliceMs };
      }
      await yieldToHost();
    }
  }
  let keys = keysByFile?.get(fsPath);
  if (keysByFile && !keys) {
    keys = new Set<string>();
    keysByFile.set(fsPath, keys);
  }
  for (let start = 0; start < next.length; start += accessSlice) {
    // P1 (review 2026-11-24): same resume-point re-check — when a deletion lands in the yield window, writing
    // new slices must stop first, otherwise the deleted file's keys leak a whole slice back into the inverted index.
    if (isStale?.()) {
      return { sliceCount, maxSliceMs };
    }
    const t0 = performance.now();
    const end = Math.min(start + accessSlice, next.length);
    for (let i = start; i < end; i += 1) {
      const access = next[i];
      if (access.keySignature === null) {
        continue;
      }
      const key = siteKey(root, access.dict, access.keySignature);
      const sites = byKey.get(key) ?? [];
      sites.push({ ...access, file: fsPath });
      byKey.set(key, sites);
      keys?.add(key);
    }
    sliceCount += 1;
    maxSliceMs = Math.max(maxSliceMs, performance.now() - t0);
    if (end < next.length) {
      if (isStale?.()) {
        return { sliceCount, maxSliceMs };
      }
      await yieldToHost();
    }
  }
  return { sliceCount, maxSliceMs };
}

export const INITIAL_SCAN_CONCURRENCY = 8;
export const REBUILD_SCAN_CONCURRENCY = 8;

/** Per-file index cache entry: access records + the set of function names referenced by the file's call keys (dependency tracking) */
interface FileIndexEntry {
  accesses: KbeDataDictAccess[];
  callFns: Set<string>;
}

/**
 * Cross-file dict key index (modeled on WorkspaceIndex): the first query builds the full index +
 * watcher-driven incremental invalidation; `noteSaved` takes the editor path to skip disk reads; queries hit the
 * in-memory `(dict, key signature) → access sites[]` without rescanning every time. A single instance is
 * assembled by extension and shared by references/definition.
 */
export class GlobalDataDictIndex {
  private readonly cache = new Map<string, FileIndexEntry>();
  private readonly building = new Map<string, Promise<{ accesses: KbeDataDictAccess[] } | null>>();
  private readonly byKey = new Map<string, KbeDataDictSite[]>();
  /**
   * P1-1: file → all inverted keys it currently contributes (forward map). Withdrawals sweep against this table,
   * not the previous access list — under any window where in-flight sliced commits interleave with sync commits/
   * root removal/invalidation, the file's old sites are swept in one pass and deleted keys are not revived by old tasks still writing.
   */
  private readonly keysByFile = new Map<string, Set<string>>();
  /** Per file: `def Fn` → list of return expressions (for cross-file resolution of function call keys) */
  private readonly fnDefsByFile = new Map<string, Map<string, string[]>>();
  /** Function name → set of files whose call keys reference it (rescan those files when the function definition changes) */
  private readonly callKeyDependents = new Map<string, Set<string>>();
  /** Pending call-key dependency rescans (awaited together on cold start/rebuild, so queries never see an unconverged index) */
  private readonly pendingDependentIndexes = new Set<Promise<unknown>>();
  private readonly revisions = new Map<string, number>();
  private watchers: vscode.Disposable[] = [];
  private documentListener?: vscode.Disposable;
  private saveListener?: vscode.Disposable;
  private closeListener?: vscode.Disposable;
  private foldersListener?: vscode.Disposable;
  private renameListener?: vscode.Disposable;
  /** .py documents currently dirty (unsaved) from edits; used to read the disk version back on a discard-close. */
  private readonly dirtyDocs = new Set<string>();
  /** Root-set generation: advanced by removeRoot/invalidate so in-flight old reads cannot publish the old root (AUD-071). */
  private generation = 0;
  private started = false;
  private starting?: Promise<void>;
  private disposed = false;
  /**
   * AUD-076: latest buffered snapshot of the large-file edit path (registered by noteSaved and read at the
   * start of each async rescan iteration — consecutive edits of the same file naturally coalesce into the newest one).
   */
  private readonly editBuffers = new Map<string, string>();
  /** AUD-076: per-file in-flight async rescan (merge window: while in flight, a new edit only updates the buffer + revision) */
  private readonly editInProgress = new Set<string>();
  /** AUD-076: stats of the latest large-file edit rescan (tests and diagnostics capture the largest execution slice) */
  readonly lastEditStats = {
    commits: 0,
    scansCancelled: 0,
    maxSliceMs: 0,
    sliceCount: 0
  };

  /** KODE-PERF-003: test face — count of leftover edit-buffer entries (should drop to zero after a converged commit). */
  editBufferEntryCountForTests(): number {
    return this.editBuffers.size;
  }

  constructor(private readonly pyGlob = '**/*.py') {}

  /** Builds the full index and attaches the watcher on first use (idempotent). */
  async ensureStarted(): Promise<void> {
    if (this.started || this.disposed) {
      return;
    }
    const starting = this.starting ??= this.startIndex();
    try {
      await starting;
    } catch (error) {
      if (this.starting === starting) {
        this.starting = undefined;
      }
      throw error;
    }
  }

  private async startIndex(): Promise<void> {
    this.documentListener ??= vscode.workspace.onDidChangeTextDocument(event => {
      this.noteSaved(event.document);
    });
    this.saveListener ??= vscode.workspace.onDidSaveTextDocument(document => {
      this.dirtyDocs.delete(document.uri.fsPath);
    });
    this.closeListener ??= vscode.workspace.onDidCloseTextDocument(document => {
      if (this.disposed) {
        return;
      }
      const fsPath = document.uri.fsPath;
      if (!fsPath.endsWith('.py')) {
        return;
      }
      // KODE-AUD-005: closing a document releases its async buffer — if an in-flight async scan still holds old text, the source is gone,
      // so its pre-commit source check mismatches and it skips, never writing the closed file's buffered text back into the index.
      this.editBuffers.delete(fsPath);
      // Discard-close: the buffer vanishes and the disk version is read back over the index (a clean close is a no-op that keeps the correct index)
      if (this.dirtyDocs.delete(fsPath)) {
        this.revisions.set(fsPath, (this.revisions.get(fsPath) ?? 0) + 1);
        void this.indexFile(document.uri);
      }
    });
    this.foldersListener ??= vscode.workspace.onDidChangeWorkspaceFolders(event => {
      // AUD-071: root-set change — removing a root withdraws its contributions immediately; adding a root/switching the assets root rebuilds the whole library
      const removed = (event as { removed?: ReadonlyArray<{ uri: { fsPath: string } }> }).removed ?? [];
      const added = (event as { added?: ReadonlyArray<{ uri: { fsPath: string } }> }).added ?? [];
      for (const folder of removed) {
        this.removeRoot(folder.uri.fsPath);
      }
      if (added.length > 0) {
        this.invalidate();
      }
    });
    this.renameListener ??= vscode.workspace.onDidRenameFiles(event => {
      for (const { oldUri, newUri } of event.files) {
        this.revisions.set(oldUri.fsPath, (this.revisions.get(oldUri.fsPath) ?? 0) + 1);
        this.revisions.set(newUri.fsPath, (this.revisions.get(newUri.fsPath) ?? 0) + 1);
        const entry = this.cache.get(oldUri.fsPath);
        this.replaceFileSites(oldUri.fsPath, []);
        this.cache.delete(oldUri.fsPath);
        // P1 (review 2026-11-24): same family as deletion — if the old-path buffer is not cleared, the recompute
        // loop resubmits all keys of the moved file under the old path.
        this.editBuffers.delete(oldUri.fsPath);
        if (newUri.fsPath.endsWith('.py')) {
          if (entry) {
            this.cache.set(newUri.fsPath, entry);
            this.replaceFileSites(newUri.fsPath, entry.accesses);
            // The function definition table moves with the file; call-key dependency table keys change from the old path to the new path
            const defs = this.fnDefsByFile.get(oldUri.fsPath);
            if (defs) {
              this.fnDefsByFile.delete(oldUri.fsPath);
              this.fnDefsByFile.set(newUri.fsPath, defs);
            }
            for (const fn of entry.callFns) {
              const deps = this.callKeyDependents.get(fn);
              if (deps) {
                deps.delete(oldUri.fsPath);
                deps.add(newUri.fsPath);
              }
            }
          } else {
            void this.indexFile(newUri);
          }
        } else {
          this.fnDefsByFile.delete(oldUri.fsPath);
        }
      }
    });
    for (const document of vscode.workspace.textDocuments) {
      if (document.isDirty) {
        this.noteSaved(document);
      }
    }
    const initialRevisions = new Map(this.revisions);
    // AUD-074 (R4-F09): attach the listener first — the gap between the initial scan and attaching the watcher loses real
    // create/change/delete events (old bytes captured, then the file deleted → phantom write site; captured, then
    // the file changed → stale content published). The watcher is created before findFiles/the scan: a change bumps revision
    // so in-flight old reads are invalidated (AUD-070 catch-up read takes over), a deletion withdraws cache + revision; the scan worker
    // skips files whose revision rose and defers to the listener, so listener and full scan never overwrite each other (newest wins).
    const watcher = vscode.workspace.createFileSystemWatcher(this.pyGlob);
    const isExcluded = createWatcherPathFilter(this.pyGlob);
    watcher.onDidCreate(uri => {
      if (!isExcluded(uri.fsPath)) void this.indexFile(uri);
    });
    watcher.onDidChange(uri => {
      if (isExcluded(uri.fsPath)) return;
      // AUD-070: a change bumps revision — an in-flight disk read that captured old bytes is invalidated, and the catch-up read takes over
      this.revisions.set(uri.fsPath, (this.revisions.get(uri.fsPath) ?? 0) + 1);
      void this.indexFile(uri);
    });
    watcher.onDidDelete(uri => {
      this.revisions.set(uri.fsPath, (this.revisions.get(uri.fsPath) ?? 0) + 1);
      this.replaceFileSites(uri.fsPath, []);
      this.cache.delete(uri.fsPath);
      // P1 (review 2026-11-24): deletion must clear the edit buffer — with buffer residue, an in-flight recompute
      // loop re-reads the old text under a new generation and resubmits all keys of the deleted file (old keys revived).
      this.editBuffers.delete(uri.fsPath);
    });
    this.watchers.push(watcher);
    const files = await findFilesAcrossRoots(this.pyGlob, PY_SCAN_EXCLUDE);
    if (this.disposed) {
      return;
    }
    let nextFile = 0;
    // KR-AUD-29: the loop head captures the generation at scan start — once removeRoot/invalidate
    // bumps the generation mid-scan, unclaimed files must not commit under the new generation's identity (reviving an empty-root identity, AUD-071).
    // In-flight indexFile calls are already guarded by their own call-time generation; this adds the same-caliber check at the loop head.
    const scanGeneration = this.generation;
    const scanWorker = async (): Promise<void> => {
      while (!this.disposed && nextFile < files.length) {
        const uri = files[nextFile++];
        if (this.generation !== scanGeneration) {
          continue;
        }
        if ((this.revisions.get(uri.fsPath) ?? 0) !== (initialRevisions.get(uri.fsPath) ?? 0)) {
          continue;
        }
        await this.indexFile(uri);
      }
    };
    await Promise.all(Array.from({ length: Math.min(INITIAL_SCAN_CONCURRENCY, files.length) }, scanWorker));
    if (this.disposed) {
      return;
    }
    // The index counts as ready only after call-key dependency rescans (triggered by late-arriving function definitions) converge
    await this.drainPendingDependents();
    if (this.disposed) {
      return;
    }
    this.started = true;
  }

  dispose(): void {
    this.disposed = true;
    this.documentListener?.dispose();
    this.documentListener = undefined;
    this.saveListener?.dispose();
    this.saveListener = undefined;
    this.closeListener?.dispose();
    this.closeListener = undefined;
    this.foldersListener?.dispose();
    this.foldersListener = undefined;
    this.renameListener?.dispose();
    this.renameListener = undefined;
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
    this.watchers = [];
    this.cache.clear();
    this.byKey.clear();
    this.keysByFile.clear();
    this.revisions.clear();
    this.dirtyDocs.clear();
    this.editBuffers.clear();
    this.editInProgress.clear();
    this.fnDefsByFile.clear();
    this.callKeyDependents.clear();
    this.pendingDependentIndexes.clear();
  }

  /** Builds/rebuilds the index for one file; concurrent calls are deduped (the same file is never read twice). */
  private indexFile(uri: vscode.Uri): Promise<{ accesses: KbeDataDictAccess[] } | null> {
    if (this.disposed || isExcludedScanPath(uri.fsPath)) {
      return Promise.resolve(null);
    }
    const fsPath = uri.fsPath;
    // AUD-070: a change arrives while a disk read is in flight — do not swallow it; once the earlier read ends, compare revisions,
    // and if a newer version exists (revision rose) this read chases it and re-reads the latest; otherwise it reuses the earlier result.
    const prior = this.building.get(fsPath) ?? null;
    const revision = this.revisions.get(fsPath) ?? 0;
    // AUD-071: root-set changes (removeRoot/invalidate) bump generation, invalidating old reads so the old root is never published
    const generation = this.generation;
    const holder: { task: Promise<{ accesses: KbeDataDictAccess[] } | null> } = {
      task: Promise.resolve(null)
    };
    holder.task = (async (): Promise<{ accesses: KbeDataDictAccess[] } | null> => {
      try {
        if (prior) {
          await prior.catch(() => undefined);
          if (this.disposed || (this.revisions.get(fsPath) ?? 0) !== revision) {
            return this.cache.get(fsPath) ?? null;
          }
        }
        const bytes = await vscode.workspace.fs.readFile(uri);
        if (this.disposed) {
          return null;
        }
        if ((this.revisions.get(fsPath) ?? 0) !== revision || this.generation !== generation) {
          return this.cache.get(fsPath) ?? null;
        }
        const dirty = vscode.workspace.textDocuments.find(
          document => document.uri.fsPath === fsPath && document.isDirty
        );
        if (dirty) {
          this.noteSaved(dirty);
          return this.cache.get(fsPath) ?? null;
        }
        const text = Buffer.from(bytes).toString('utf8');
        // Cold scans yield the host: regex scanning is cheap, so one macro-task beat per file suffices
        await new Promise<void>(resolve => setImmediate(resolve));
        if (
          this.disposed ||
          (this.revisions.get(fsPath) ?? 0) !== revision ||
          this.generation !== generation
        ) {
          return this.cache.get(fsPath) ?? null;
        }
        this.commitFile(fsPath, text);
        return this.cache.get(fsPath) ?? null;
      } catch {
        if ((this.revisions.get(fsPath) ?? 0) === revision) {
          this.replaceFileSites(fsPath, []);
          this.cache.delete(fsPath);
        }
        return null;
      } finally {
        // Clear only the entries this read occupies (a later change overwrites the slot and its catch-up read must not be removed by mistake)
        if (this.building.get(fsPath) === holder.task) {
          this.building.delete(fsPath);
        }
      }
    })();
    this.building.set(fsPath, holder.task);
    return holder.task;
  }

  /** Rescan a file's text and update the inverted index (byKey) + function definition table + call-key dependency refresh */
  private commitFile(fsPath: string, text: string): void {
    // Land the function definition table first (the resolver resolves live from it; same-file call chains are visible too), recording changed functions
    const changedFns = this.updateFnDefs(fsPath, text);
    const aliases = getKbeAliases(text);
    const newCallFns = new Set<string>();
    const accesses =
      aliases.size > 0
        ? findKbeDataDictAccesses(
            text,
            aliases,
            this.buildCallKeyResolver(),
            fn => {
              newCallFns.add(fn);
            }
          )
        : [];
    const previous = this.cache.get(fsPath);
    this.updateCallKeyDependents(fsPath, previous?.callFns ?? new Set<string>(), newCallFns);
    this.cache.set(fsPath, { accesses, callFns: newCallFns });
    this.replaceFileSites(fsPath, accesses);
    this.reindexCallKeyDependents(changedFns, fsPath);
  }

  /** Live resolver for function call keys (cross-file; the closure reads fnDefsByFile live, no caching) */
  private buildCallKeyResolver(): (fn: string) => string[] | null {
    return (fn: string) => resolveFunctionReturns(fn, this.fnDefsByFile, 0, new Set());
  }

  /** Updates a file's function definition table, returning the set of function names that differ from the old table (added/removed/return changed) */
  private updateFnDefs(fsPath: string, text: string): string[] {
    const fnDefs = extractFunctionReturns(text);
    const prev = this.fnDefsByFile.get(fsPath);
    const changed = diffFunctionDefs(prev, fnDefs);
    this.fnDefsByFile.set(fsPath, fnDefs);
    return changed;
  }

  /** Call-key dependency table: a file no longer referencing an fn → remove it; a new reference → add it */
  private updateCallKeyDependents(
    fsPath: string,
    previousCallFns: ReadonlySet<string>,
    newCallFns: ReadonlySet<string>
  ): void {
    for (const fn of previousCallFns) {
      if (newCallFns.has(fn)) {
        continue;
      }
      const deps = this.callKeyDependents.get(fn);
      deps?.delete(fsPath);
      if (deps && deps.size === 0) {
        this.callKeyDependents.delete(fn);
      }
    }
    for (const fn of newCallFns) {
      const deps = this.callKeyDependents.get(fn) ?? new Set<string>();
      deps.add(fsPath);
      this.callKeyDependents.set(fn, deps);
    }
  }

  /** Function definition changed → rescan the other files whose call keys reference that function (signature changed / became resolvable) */
  private reindexCallKeyDependents(
    changedFns: ReadonlySet<string> | readonly string[],
    exceptFile: string
  ): void {
    if (this.disposed) {
      return;
    }
    for (const fn of changedFns) {
      for (const dep of this.callKeyDependents.get(fn) ?? []) {
        if (dep === exceptFile) {
          continue;
        }
        this.revisions.set(dep, (this.revisions.get(dep) ?? 0) + 1);
        const task = this.indexFile(vscode.Uri.file(dep));
        this.pendingDependentIndexes.add(task);
        void task.finally(() => this.pendingDependentIndexes.delete(task));
      }
    }
  }

  /** On cold start/rebuild, wait for all in-flight call-key dependency rescans to converge (so queries never see an unsettled index) */
  private async drainPendingDependents(): Promise<void> {
    while (!this.disposed && this.pendingDependentIndexes.size > 0) {
      await Promise.all([...this.pendingDependentIndexes]);
    }
  }

  /**
   * Live-resolved signatures for a function call key (cross-file, computed fresh, not cached); Fn not in the workspace/
   * no statically computable return/recursively self-referential/depth exceeded → null (no hard guessing). Shared by the query and index faces.
   */
  resolveCallSignatures(fn: string): string[] | null {
    return resolveFunctionReturns(fn, this.fnDefsByFile, 0, new Set());
  }

  /**
   * Refreshed directly by the editor path on save (no disk read); the dirty flag is maintained alongside.
   * AUD-076 (R4-F11): documents over budget switch to an async budgeted rescan (coalescing consecutive edits/
   * cancelling the old generation/slicing to bound blocking), while small files within budget keep synchronous instant refresh.
   */
  noteSaved(document: vscode.TextDocument): void {
    if (this.disposed) {
      return;
    }
    if (!document.uri.fsPath.endsWith('.py') || isExcludedScanPath(document.uri.fsPath)) {
      return;
    }
    if (document.isDirty) {
      this.dirtyDocs.add(document.uri.fsPath);
    } else {
      this.dirtyDocs.delete(document.uri.fsPath);
    }
    this.revisions.set(document.uri.fsPath, (this.revisions.get(document.uri.fsPath) ?? 0) + 1);
    const text = document.getText();
    if (text.length > EDIT_ASYNC_THRESHOLD_BYTES) {
      this.editBuffers.set(document.uri.fsPath, text);
      this.scheduleEditRecompute(document.uri.fsPath);
      return;
    }
    // KODE-AUD-005: release the async buffer before a sync commit. If this file previously exceeded the threshold (an in-flight async scan
    // holding its old text in editBuffers) and has since shrunk to a small file taking the sync path, skipping the clear lets the in-flight loop
    // (top of runEditRecompute) re-read the old editBuffers text and write it back, overwriting the content just committed here.
    // Once cleared: the in-flight loop reads undefined next round and returns, or skips on a pre-commit source check mismatch.
    // P1-1: when the same file has an in-flight scan (large-file async rescan not yet converged), a sync commit interleaves with the in-flight
    // loop's sliced commits — after the sync commit clears the buffer and withdraws everything, the in-flight loop's remaining slices still backfill old keys, reviving them.
    // Instead, register the buffer and hand it back to the in-flight loop (overwriting the old snapshot); the already-bumped revision makes
    // the in-flight commit's inter-slice checks see stale and drop the remaining slices; this loop re-reads the new buffer next round and converges on the latest text.
    // The commit itself cannot be cancelled midway, so buffer + revision are the only safe lever.
    if (this.editInProgress.has(document.uri.fsPath)) {
      this.editBuffers.set(document.uri.fsPath, text);
      return;
    }
    this.editBuffers.delete(document.uri.fsPath);
    this.commitFile(document.uri.fsPath, text);
  }

  /**
   * AUD-076: schedule a large-file async rescan. Merge window = while the same file is in flight, only update the buffer + revision,
   * and the in-flight loop re-checks then rescans (cancelling the old generation); with nothing in flight, start one (newest per generation wins).
   */
  private scheduleEditRecompute(fsPath: string): void {
    if (this.disposed) {
      return;
    }
    if (this.editInProgress.has(fsPath)) {
      return;
    }
    this.editInProgress.add(fsPath);
    void this.runEditRecompute(fsPath);
  }

  /**
   * AUD-076: budgeted edit rescan loop. Each iteration captures revision/generation and the newest
   * buffer, then scans in slices (yielding between slices + re-checking for cancellation); a cancelled scan (old generation)
   * makes the loop rescan; after scanning, a one-shot re-check lets only the newest into the inverted commit (the commit itself cannot be cancelled midway).
   * A new edit arriving during the commit → the loop rescans after the commit completes (the ledger cannot be interrupted), finally converging on the latest.
   */
  private async runEditRecompute(fsPath: string): Promise<void> {
    try {
      // When a scan is cancelled (a new edit arrived), the definition table has advanced but dependencies were not rescanned; function diffs accumulate
      // across iterations and are rescanned once after a successful commit, so cancelled rounds do not lose dependency refreshes
      const pendingReindex = new Set<string>();
      while (!this.disposed) {
        const text = this.editBuffers.get(fsPath);
        if (text === undefined) {
          return;
        }
        const revision = this.revisions.get(fsPath) ?? 0;
        const generation = this.generation;
        const isCancelled = (): boolean =>
          this.disposed ||
          (this.revisions.get(fsPath) ?? 0) !== revision ||
          this.generation !== generation;
        // Land the function definition table first (the resolver resolves live from it; same-file call chains are visible too), recording diffs into
        // pendingReindex — cancelled rounds lose nothing, and referrers are rescanned together after a successful commit
        const changedFns = this.updateFnDefs(fsPath, text);
        for (const fn of changedFns) {
          pendingReindex.add(fn);
        }
        const aliases = getKbeAliases(text);
        const newCallFns = new Set<string>();
        const scanned = await findKbeDataDictAccessesSliced(
          text,
          aliases,
          isCancelled,
          EDIT_SCAN_LINE_SLICE,
          this.buildCallKeyResolver(),
          fn => {
            newCallFns.add(fn);
          }
        );
        if (scanned.accesses === null) {
          this.lastEditStats.scansCancelled += 1;
          this.lastEditStats.maxSliceMs = Math.max(this.lastEditStats.maxSliceMs, scanned.maxSliceMs);
          continue;
        }
        if (isCancelled()) {
          this.lastEditStats.scansCancelled += 1;
          this.lastEditStats.maxSliceMs = Math.max(this.lastEditStats.maxSliceMs, scanned.maxSliceMs);
          continue;
        }
        this.lastEditStats.maxSliceMs = Math.max(this.lastEditStats.maxSliceMs, scanned.maxSliceMs);
        this.lastEditStats.sliceCount = Math.max(this.lastEditStats.sliceCount, scanned.sliceCount);
        // KODE-AUD-005: re-check the buffer source before commit — if a sync commit cleared the buffer or a new edit replaced it,
        // this iteration's scan results are based on the old text, and committing would write old content back over new. On a source mismatch,
        // drop this round (the next round re-reads the newest buffer), closing the "old task keeps writing back" race window.
        if (this.editBuffers.get(fsPath) !== text) {
          this.lastEditStats.scansCancelled += 1;
          continue;
        }
        const previous = this.cache.get(fsPath);
        this.updateCallKeyDependents(
          fsPath,
          previous?.callFns ?? new Set<string>(),
          newCallFns
        );
        this.cache.set(fsPath, { accesses: scanned.accesses, callFns: newCallFns });
        const committed = await replaceFileSitesSliced(
          this.byKey,
          fsPath,
          previous?.accesses ?? [],
          scanned.accesses,
          EDIT_COMMIT_ACCESS_SLICE,
          this.keysByFile,
          // P1-1: this generation superseded during commit (a new edit/disk change/invalidation/root removal bumped revision or
          // generation, or the buffer swapped text) → stop writing remaining old slices. Keys from committed slices are all in the forward map,
          // so the next round (or the superseding party's total withdrawal) sweeps them in one pass; old keys are not revived.
          () =>
            this.disposed ||
            (this.revisions.get(fsPath) ?? 0) !== revision ||
            this.generation !== generation ||
            this.editBuffers.get(fsPath) !== text
        );
        this.lastEditStats.maxSliceMs = Math.max(this.lastEditStats.maxSliceMs, committed.maxSliceMs);
        this.lastEditStats.commits += 1;
        this.reindexCallKeyDependents(pendingReindex, fsPath);
        pendingReindex.clear();
        // A new edit arriving during the commit (revision/generation advanced) → the loop rescans; otherwise this round completes
        if ((this.revisions.get(fsPath) ?? 0) === revision && this.generation === generation) {
          // KODE-PERF-003: after a converged commit the text is fully indexed into cache, so release the large-file snapshot and
          // stop stockpiling full text for converged open documents (later new edits re-register via noteSaved,
          // losing nothing; the KODE-AUD-005 sync path and document-close buffer clearing are unaffected).
          this.editBuffers.delete(fsPath);
          return;
        }
      }
    } finally {
      this.editInProgress.delete(fsPath);
    }
  }

  /** All write + read sites of (scope root, dict, key signature) (via the in-memory index, no rescan). */
  query(dict: string, keySignature: string, root = ''): KbeDataDictSite[] {
    return this.byKey.get(siteKey(root, dict, keySignature)) ?? [];
  }

  /** RUST-004: readiness = initial scan done and not discarded. This index is an incremental event-driven face
   * (noteSaved can bank content without an initial scan), so readiness means "workspace initial scan" only,
   * not "content available" — a strict readiness gate would hurt event-driven usage; the gate stays with upstream
   * ensureStarted discipline + the explicit annotation on this marked face. */
  get isReady(): boolean {
    return this.started && !this.disposed;
  }

  /** RUST-004: explicitly annotated query — ready=false annotates "initial scan unfinished" while sites still hold
   * partially indexed real content (partial-real); callers can thereby tell "a partial set before readiness"
   * from "a genuinely empty set after readiness", never reading "index not built" as "query result empty", and never
   * hiding already-indexed content as an empty family (W1 audit fix: forcing an empty family loses real keys the event-driven face has banked).
   * plain query() semantics unchanged (all production consumers pass the ensureStarted gate first). */
  queryMarked(
    dict: string,
    keySignature: string,
    root = ''
  ): { sites: KbeDataDictSite[]; ready: boolean } {
    return { sites: this.query(dict, keySignature, root), ready: this.isReady };
  }

  /**
   * All key families of (scope root, dict) (key signature → sites), for the completion face (KSEM-DATA-02).
   * Same root-identity caliber as query: key families of other roots/other dicts are not listed (project isolation and the three dicts'
   * key spaces never mix). Key signatures have a deterministic order, so completion items do not drift with inverted traversal order.
   */
  queryKeyFamilies(
    dict: string,
    root = ''
  ): Array<{ keySignature: string; sites: KbeDataDictSite[] }> {
    const prefix = `${root}\u0000${dict}\u0000`;
    const families: Array<{ keySignature: string; sites: KbeDataDictSite[] }> = [];
    for (const [key, sites] of this.byKey) {
      if (!key.startsWith(prefix)) {
        continue;
      }
      families.push({ keySignature: key.slice(prefix.length), sites });
    }
    return families.sort((a, b) => a.keySignature.localeCompare(b.keySignature));
  }

  /** RUST-004: explicitly annotated variant of the key-family face (same caliber as queryMarked; completion face use).
   * Before readiness, families stream out the partially indexed real key families (W1 audit fix: forcing an empty family
   * loses content); ready=false is surfaced by consumers as isIncomplete/a degraded view. */
  queryKeyFamiliesMarked(
    dict: string,
    root = ''
  ): { families: Array<{ keySignature: string; sites: KbeDataDictSite[] }>; ready: boolean } {
    return { families: this.queryKeyFamilies(dict, root), ready: this.isReady };
  }

  /**
   * AUD-071: whole-root removal (workspace root or external assetsRoot). Immediately withdraw the contributions of
   * the files under that root (by that root's identity keys) and bump generation so in-flight old reads cannot republish the old root;
   * files still belonging to another root (nested) or an external root are rebuilt, otherwise the withdrawal stands.
   */
  removeRoot(rootPath: string): void {
    if (this.disposed) {
      return;
    }
    this.generation += 1;
    const base = rootPath.endsWith(path.sep) ? rootPath : `${rootPath}${path.sep}`;
    for (const [fsPath, entry] of [...this.cache]) {
      if (fsPath !== rootPath && !fsPath.startsWith(base)) {
        continue;
      }
      // Withdraw this file's contributions under the rootPath identity (nested-root files carry no rootPath keys in the first place,
      // so there is nothing to withdraw). Per-file forward-map total withdrawal + root-identity prefix filter: when interleaved with
      // in-flight sliced commits, already-committed old-root sites leave no residue.
      this.sweepFileSites(fsPath, rootPath);
      // Withdraw the call-key dependency and function definition table contributions
      this.fnDefsByFile.delete(fsPath);
      for (const fn of entry.callFns) {
        const deps = this.callKeyDependents.get(fn);
        deps?.delete(fsPath);
        if (deps && deps.size === 0) {
          this.callKeyDependents.delete(fn);
        }
      }
      this.cache.delete(fsPath);
      // Still belongs to another root → rebuild immediately; dirty document → buffer takes priority; no root → keep withdrawn
      const dirty = vscode.workspace.textDocuments.find(
        document => document.uri.fsPath === fsPath && document.isDirty
      );
      if (dirty) {
        this.noteSaved(dirty);
      } else if (resolveScopeRoot(fsPath)) {
        void this.indexFile(vscode.Uri.file(fsPath));
      }
    }
  }

  /**
   * AUD-071: root-set addition/assets-root switch — invalidate the whole library then rebuild, keying files under the new root by the new root identity;
   * old tasks (if in flight) are voided via generation and never publish the old root.
   */
  invalidate(): void {
    if (this.disposed) {
      return;
    }
    this.generation += 1;
    this.byKey.clear();
    this.keysByFile.clear();
    this.cache.clear();
    this.fnDefsByFile.clear();
    this.callKeyDependents.clear();
    void this.rebuild();
  }

  /** Rescan everything under the current root set (the rebuild takes over; abandoned if the root changes again, handed to the new invalidate). */
  private async rebuild(): Promise<void> {
    const generation = this.generation;
    if (this.disposed) {
      return;
    }
    const files = await findFilesAcrossRoots(this.pyGlob, PY_SCAN_EXCLUDE);
    if (this.disposed || this.generation !== generation) {
      return;
    }
    // KR-AUD-35: bounded concurrent worker pool (same caliber as the initial scan's INITIAL_SCAN_CONCURRENCY) —
    // the original Promise.all(files.map(indexFile)) was unbounded, letting one large-library invalidate slam
    // thousands of readFile calls at once. The loop head re-checks generation (same caliber as the initial scan's KR-AUD-29).
    let nextFile = 0;
    const rebuildWorker = async (): Promise<void> => {
      while (!this.disposed && this.generation === generation && nextFile < files.length) {
        await this.indexFile(files[nextFile++]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(REBUILD_SCAN_CONCURRENCY, files.length) }, rebuildWorker));
    await this.drainPendingDependents();
  }

  /**
   * Withdraw all of a file's inverted contributions via its forward map (when restricted to a rootPrefix identity, only that root's identity
   * keys). P1-1: the withdrawal source does not rely on the previous access list — when an in-flight sliced commit has registered only part of
   * the keys, previous is incomplete and list-based withdrawal always leaves residue; the forward map registers incrementally and is complete at any moment.
   */
  private sweepFileSites(fsPath: string, rootPrefix: string | null): void {
    const owned = this.keysByFile.get(fsPath);
    if (!owned) {
      return;
    }
    const prefix = rootPrefix === null ? null : `${rootPrefix}\u0000`;
    for (const key of [...owned]) {
      if (prefix !== null && !key.startsWith(prefix)) {
        continue;
      }
      owned.delete(key);
      const sites = this.byKey.get(key);
      if (!sites) {
        continue;
      }
      const kept = sites.filter(site => site.file !== fsPath);
      if (kept.length === 0) {
        this.byKey.delete(key);
      } else {
        this.byKey.set(key, kept);
      }
    }
    if (owned.size === 0) {
      this.keysByFile.delete(fsPath);
    }
  }

  /** After a file rescan, replace its contributed inverted entries (withdraw old first, then add new). */
  private replaceFileSites(fsPath: string, next: KbeDataDictAccess[]): void {
    const root = resolveScopeRoot(fsPath);
    this.sweepFileSites(fsPath, null);
    let keys = this.keysByFile.get(fsPath);
    if (!keys) {
      keys = new Set<string>();
      this.keysByFile.set(fsPath, keys);
    }
    for (const access of next) {
      if (access.keySignature === null) {
        continue;
      }
      const key = siteKey(root, access.dict, access.keySignature);
      const sites = this.byKey.get(key) ?? [];
      sites.push({ ...access, file: fsPath });
      this.byKey.set(key, sites);
      keys.add(key);
    }
  }
}

/**
 * Unified query-face routing: plain key → single-key query; function call key (callFn) → resolve all live signatures
 * and union the per-signature queries (one access site maps to multiple signatures); unresolved → empty array (keeps the
 * existing null caliber, no hard guessing). definition/references/hover/inlay all share this source.
 */
export function queryDataDictSitesForAccess(
  index: GlobalDataDictIndex,
  access: KbeDataDictAccess,
  root = ''
): KbeDataDictSite[] {
  if (!access.callFn) {
    if (access.keySignature === null) {
      return [];
    }
    return index.query(access.dict, access.keySignature, root);
  }
  const sigs = index.resolveCallSignatures(access.callFn);
  if (sigs === null) {
    return [];
  }
  const seen = new Set<string>();
  const sites: KbeDataDictSite[] = [];
  for (const sig of sigs) {
    for (const site of index.query(access.dict, sig, root)) {
      const id = `${site.file}\u0000${site.dict}\u0000${site.keySignature ?? ''}\u0000${site.line}\u0000${site.keyStart}`;
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      sites.push(site);
    }
  }
  return sites;
}

/**
 * RUST-004-W1: explicitly annotated variant of the above — the definition/references production routes go through here,
 * where ready=false means the initial scan is still in flight and sites hold partially indexed real content (partial-real),
 * letting callers tell "a partial set before readiness" from "a genuinely empty set after readiness", never treating a cold empty set as complete.
 * Same caliber as queryMarked (single source for ready = index.isReady); site routing reuses the original function
 * (one query identity with root isolation, no second resolution path invented).
 */
export function queryDataDictSitesForAccessMarked(
  index: GlobalDataDictIndex,
  access: KbeDataDictAccess,
  root = ''
): { sites: KbeDataDictSite[]; ready: boolean } {
  return { sites: queryDataDictSitesForAccess(index, access, root), ready: index.isReady };
}
