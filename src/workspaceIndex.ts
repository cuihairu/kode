import { background, measureSync } from './backend/hostResponsiveness';
import * as vscode from 'vscode';
import * as fs from 'fs';
import { findEventCalls } from './eventApi';
import { raceColdIndexReadiness, resolveColdIndexReadyBudgetMs, type ColdIndexToken } from './coldIndexReadiness';
import type { EventCall, EventCallIndex, EventCallsMarkedQuery, EventIndexReadySubscription, IndexedEventCall } from './backend/eventIndexTypes';
import { findFilesAcrossRoots, getExternalScanRoots } from './scanRoots';
import { PY_SCAN_EXCLUDE } from './backend/pythonScanRules';
import { createWatcherPathFilter, isExcludedScanPath } from './indexWatcherScope';
import { createScanStageProgressReporter } from './backend/scanStageProgress';
import { indexLog } from './backend/indexLog';
import { getSharedFileTextCache } from './backend/sharedFileTextCache';
import type { EventIndexDiskEntry } from './backend/indexDiskCache';

// local index cache (user order 2026-10-20: go-to/CodeLens must not rescan the whole repo every time).
// build the index once + watcher incremental invalidation; the instance is held by the provider (tests get fresh instances, no cross-contamination).
// scope (first slice): .py def/class/event calls; later slices merge in .def constants and the type face.
// IDE-ARC-002: the event consumer face exposes only the small EventCallIndex interface (types live in eventIndexTypes).

export interface IndexedFile {
  version: number;
  methods: Array<{ name: string; line: number }>;
  eventCalls: EventCall[];
  eventLines: number[];
}

const INITIAL_SCAN_CONCURRENCY = 8;

/** EVT-012 cold path (2026-10-28 review remediation): first-sweep per-file parsing yields to the host per pass,
 * the cold sweep no longer occupies the interaction thread with a whole-batch synchronous block (setImmediate macrotask boundary). */
// yield cadence observation (test face): how many times the host was actually yielded to; used by prove-red — under the time-slice yield
// (EVT-012 revision) small file batches should yield single digits, the old per-file yield code gives 2x the file count.
let yieldToHostCount = 0;
export function getWorkspaceIndexYieldCountForTests(): number {
  return yieldToHostCount;
}
export function resetWorkspaceIndexYieldClockForTests(): void {
  yieldToHostCount = 0;
}

const yieldToHost = (): Promise<void> => {
  yieldToHostCount += 1;
  return new Promise(resolve => { setImmediate(resolve); });
};

// EVT-012 revision (2026-10-28 joint on-site re-verification): per-file double yields in a 5000-file cold sweep
// produced tens of thousands of macrotask hops, dragging python first-sweep/file discovery on the shared event loop out by
// an order of magnitude (cold first query 1189ms→2526ms with 0 targets inside budget). Switched to time-based slicing: less than
// YIELD_SLICE_MS since the last yield, no yield; after a yield still re-verify disposed/revision as before. The host's single
// continuous synchronous segment upper bound=slice+one file parse, still bound by the timerDelay contract, no longer paying per file.
const YIELD_SLICE_MS = 25;
// test-face slice injection override (2026-10-28 CI on-site fix): the heartbeat assertion depends on "the sweep must exceed one slice",
// on a fast runner a whole pass under 25ms means zero yields and the assertion becomes a machine-relative flake; setting 0 makes every
// batch boundary yield, making the yield→timer heartbeat mechanism verification deterministic (production rule unchanged).
let yieldSliceMsOverride: number | null = null;
export function setWorkspaceIndexYieldSliceMsForTests(ms: number | null): void {
  yieldSliceMsOverride = ms;
}
let lastYieldAt = 0;
const yieldToHostIfDue = async (): Promise<void> => {
  if (Date.now() - lastYieldAt < (yieldSliceMsOverride ?? YIELD_SLICE_MS)) { return; }
  // stamp the timestamp synchronously before suspending: concurrent workers all pass the
  // slice check before the first setImmediate resolves; a late stamp would put the whole batch of workers into yield together (measured 8 concurrent=8 consecutive yields).
  lastYieldAt = Date.now();
  await yieldToHost();
};

export class WorkspaceIndex implements EventCallIndex {
  private readonly cache = new Map<string, IndexedFile>();
  private readonly building = new Map<string, Promise<IndexedFile | null>>();
  private watchers: vscode.Disposable[] = [];
  private externalWatchers: vscode.Disposable[] = [];
  private started = false;
  private starting?: Promise<void>;
  private disposed = false;
  private documentListener?: vscode.Disposable;
  private closeListener?: vscode.Disposable;
  private renameListener?: vscode.Disposable;
  private readonly revisions = new Map<string, number>();
  // RUST-004-W3: readiness broadcast (initial sweep done/discarded) — cold-start pending-face consumers
  // (event CodeLens) re-render on it, and can refresh once done
  private readonly readyEmitter = new vscode.EventEmitter<void>();
  // AUD-034 (R2-F10): trailing-read bookkeeping when an in-flight task is reused (only one scheduled per file).
  private readonly trailingReads = new Set<string>();
  /**
   * First-sweep progress report face (WARM-VISIBILITY-004 blade A): injected while warmup phase 2 waits on the event index;
   * per-file progress on both the cold-sweep and cache-restore paths is pushed to the status bar message
   * "event/method index N/M" via the throttled reporter. The sweep may have started before the waiter injects the callback —
   * the reporter reads this field fresh on every emit, late attachment is still honored; null with no waiter, zero reports.
   */
  private scanProgressSink: ((detail: string) => void) | null = null;

  constructor(private readonly pyGlob = '**/*.py') {}

  /** Build the full index and attach the watcher on first use (idempotent). */
  async ensureStarted(onProgress?: (detail: string) => void): Promise<void> {
    if (onProgress) {
      this.scanProgressSink = onProgress;
    }
    if (this.started || this.disposed) return;
    const starting = this.starting ??= this.startIndex();
    try {
      await starting;
    } catch (error) {
      if (this.starting === starting) this.starting = undefined;
      throw error;
    }
  }

  /**
   * BG-WARM index disk cache (2026-11-18): export the current index snapshot. Per-file stat collects
   * staleness criteria (mtimeMs+size, same source as the restore side); files whose stat fails are skipped, not cached —
   * the restore side naturally rebuilds them as drifted. Output sorted by path: serialization byte order is deterministic,
   * cold-sweep/restore snapshots are byte-for-byte comparable (an equivalence assertion face of the semantics-unchanged iron rule).
   */
  async captureEventIndexSnapshot(): Promise<EventIndexDiskEntry[]> {
    const entries: EventIndexDiskEntry[] = [];
    for (const [filePath, indexed] of this.cache) {
      try {
        const st = await fs.promises.stat(filePath);
        entries.push({ path: filePath, mtimeMs: st.mtimeMs, size: st.size, indexed });
      } catch {
        // no longer stat-able on disk (deletion race): do not cache that entry
      }
    }
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return entries;
  }

  /**
   * BG-WARM index disk cache: restore from the disk payload — hit files (mtime/size snapshot match) take the cached
   * entry directly, drifted/new files go through indexFile incremental rebuild (dedupe/revision/dirty document short-circuit
   * full set, zero second rule), entries gone from disk are dropped, not revived. Mutually exclusive with ensureStarted
   * sharing the starting slot: after restore takes over, ensureStarted (including warmup phase 2) returns instantly; if the full sweep has
   * already started, do not take over (tookOver=false, that cache is discarded).
   */
  async restoreFromCache(entries: EventIndexDiskEntry[], onProgress?: (detail: string) => void): Promise<{ tookOver: boolean; restored: number; rebuilt: number; dropped: number }> {
    if (onProgress) {
      this.scanProgressSink = onProgress;
    }
    if (this.started || this.disposed || this.starting) {
      return { tookOver: false, restored: 0, rebuilt: 0, dropped: 0 };
    }
    const run = this.performRestoreFromCache(entries);
    this.starting = run.then(() => undefined);
    try {
      return await run;
    } catch (error) {
      this.starting = undefined;
      throw error;
    }
  }

  private async performRestoreFromCache(entries: EventIndexDiskEntry[]): Promise<{ tookOver: boolean; restored: number; rebuilt: number; dropped: number }> {
    // incremental maintenance installed first (KR-AUD-27 same conservation): disk changes during and after restore both
    // go through the existing watcher/rename/dirty document incremental chain, the restore result is not a static snapshot
    this.installIncrementalInfrastructure();
    const files = await findFilesAcrossRoots(this.pyGlob, PY_SCAN_EXCLUDE);
    if (this.disposed) return { tookOver: false, restored: 0, rebuilt: 0, dropped: 0 };
    const currentStat = new Map<string, { mtimeMs: number; size: number }>();
    let cursor = 0;
    const statNext = async () => {
      while (!this.disposed && cursor < files.length) {
        const uri = files[cursor++];
        try {
          const st = await background.run(() => fs.promises.stat(uri.fsPath));
          currentStat.set(uri.fsPath, { mtimeMs: st.mtimeMs, size: st.size });
        } catch { /* An unreadable file counts as drift. */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(INITIAL_SCAN_CONCURRENCY, files.length) }, statNext));
    if (this.disposed) { return { tookOver: false, restored: 0, rebuilt: 0, dropped: 0 }; }
    const entriesByPath = new Map(entries.map(entry => [entry.path, entry]));
    const rebuildUris: vscode.Uri[] = [];
    let restored = 0;
    let dropped = 0;
    for (const uri of files) {
      const entry = entriesByPath.get(uri.fsPath);
      const st = currentStat.get(uri.fsPath);
      if (entry && st && entry.mtimeMs === st.mtimeMs && entry.size === st.size) {
        this.cache.set(uri.fsPath, entry.indexed);
        restored += 1;
      } else {
        rebuildUris.push(uri);
      }
    }
    for (const entry of entries) {
      if (!currentStat.has(entry.path)) dropped += 1;
    }
    // WARM-VISIBILITY-004 blade A: restore-path per-file rebuild progress (hit portion instantaneous, not reported)
    const rebuildProgress = createScanStageProgressReporter({
      label: '事件/方法索引',
      total: rebuildUris.length,
      report: detail => { this.scanProgressSink?.(detail); }
    });
    // drifted/new file incremental rebuild: concurrency same rule as the cold sweep
    let nextFile = 0;
    let rebuilt = 0;
    const rebuildWorker = async (): Promise<void> => {
      while (!this.disposed && nextFile < rebuildUris.length) {
        const uri = rebuildUris[nextFile++];
        await background.run(() => this.indexFile(uri));
        rebuilt += 1;
        rebuildProgress.step();
      }
    };
    await Promise.all(Array.from({ length: Math.min(INITIAL_SCAN_CONCURRENCY, rebuildUris.length) }, rebuildWorker));
    rebuildProgress.finish();
    // WARM-VISIBILITY-004 blade B: cache-restore progress walks the unified channel (always on)
    indexLog('event-index', () => `事件索引缓存恢复:直取 ${restored},增量重建 ${rebuilt},丢弃 ${dropped}`);
    if (this.disposed) return { tookOver: false, restored: 0, rebuilt: 0, dropped: 0 };
    this.refreshExternalWatchers();
    this.started = true;
    this.readyEmitter.fire();
    return { tookOver: true, restored, rebuilt, dropped };
  }

  private async startIndex(): Promise<void> {
    this.installIncrementalInfrastructure();
    const initialRevisions = new Map(this.revisions);
    const files = await findFilesAcrossRoots(this.pyGlob, PY_SCAN_EXCLUDE);
    if (this.disposed) return;
    // WARM-VISIBILITY-004 blade B: cold-sweep start/finish progress walks the unified "KBEngine Index" channel (always on)
    const scanStartedAt = Date.now();
    indexLog('event-index', `事件/方法索引首扫开始:${files.length} 个 .py`);
    // WARM-VISIBILITY-004 blade A: cold-sweep per-file throttled progress (emit is a no-op without a sink)
    const scanProgress = createScanStageProgressReporter({
      label: '事件/方法索引',
      total: files.length,
      report: detail => { this.scanProgressSink?.(detail); }
    });
    let nextFile = 0;
    const scanWorker = async (): Promise<void> => {
      while (!this.disposed && nextFile < files.length) {
        const uri = files[nextFile++];
        if ((this.revisions.get(uri.fsPath) ?? 0) !== (initialRevisions.get(uri.fsPath) ?? 0)) continue;
        await background.run(() => this.indexFile(uri));
        scanProgress.step();
      }
    };
    await Promise.all(Array.from({ length: Math.min(INITIAL_SCAN_CONCURRENCY, files.length) }, scanWorker));
    scanProgress.finish();
    indexLog('event-index', () => `事件/方法索引首扫完成:${files.length} 个文件,${Date.now() - scanStartedAt}ms`);
    if (this.disposed) return;
    // IDE-AUD-035 (R2-F11): the event initial sweep supports external roots, but the watcher attaches only the workspace string
    // glob — external assetsRoot add/remove/change does not trigger maintenance. External roots switch to a RelativePattern group
    // (root switches can rebuild), same rule as the entity face's refreshExternalRootWatchers.
    this.refreshExternalWatchers();
    this.started = true;
    // initial sweep completion broadcast (not ready→ready): consumers waiting during the window (budget exhausted pending face)
    // re-render automatically after the notification
    this.readyEmitter.fire();
  }

  /**
   * Incremental maintenance infrastructure: document/close/rename listeners + dirty document seeding + disk
   * watcher (KR-AUD-27: the watcher must precede file discovery, changes during the sweep bump the
   * revision and get indexed instead of lost forever). Shared by the cold sweep (startIndex) and disk cache restore
   * (performRestoreFromCache) — the restore path must equally have the incremental maintenance face,
   * otherwise the index degrades into a static snapshot after restore.
   */
  private installIncrementalInfrastructure(): void {
    this.documentListener ??= vscode.workspace.onDidChangeTextDocument(event => {
      this.noteSaved(event.document);
    });
    // AUD-033 (R2-F09): after a dirty document is abandoned and closed, the event index self-heals back to the disk result —
    // the version invalidates in-flight old dirty tasks (not revived), forcing a disk re-read (not depending on coincidentally
    // receiving the disk watcher to self-heal). @types/vscode 1.82 does not declare onDidRevertTextDocument
    // (the runtime has it from 1.84+), so per acceptance only the close face is wired.
    this.closeListener ??= vscode.workspace.onDidCloseTextDocument(document => {
      this.noteDocumentAbandoned(document);
    });
    this.renameListener ??= vscode.workspace.onDidRenameFiles(event => {
      for (const { oldUri, newUri } of event.files) {
        const oldPath = oldUri.fsPath;
        const newPath = newUri.fsPath;
        const entry = this.cache.get(oldPath);
        this.revisions.set(oldPath, (this.revisions.get(oldPath) ?? 0) + 1);
        this.revisions.set(newPath, (this.revisions.get(newPath) ?? 0) + 1);
        this.cache.delete(oldPath);
        this.cache.delete(newPath);
        if (newPath.endsWith('.py')) {
          if (entry) this.cache.set(newPath, entry);
          else void this.indexFile(newUri);
        }
      }
    });
    for (const document of vscode.workspace.textDocuments) {
      if (document.isDirty) this.noteSaved(document);
    }
    // KR-AUD-27: watcher must precede discovery so changes during the initial
    // scan bump revisions and are indexed instead of being lost forever.
    const watcher = vscode.workspace.createFileSystemWatcher(this.pyGlob);
    const isExcluded = createWatcherPathFilter(this.pyGlob);
    watcher.onDidCreate(uri => { if (!isExcluded(uri.fsPath)) void this.indexFile(uri); });
    watcher.onDidChange(uri => {
      if (isExcluded(uri.fsPath)) return;
      this.revisions.set(uri.fsPath, (this.revisions.get(uri.fsPath) ?? 0) + 1);
      void this.indexFile(uri);
    });
    watcher.onDidDelete(uri => {
      this.revisions.set(uri.fsPath, (this.revisions.get(uri.fsPath) ?? 0) + 1);
      this.cache.delete(uri.fsPath);
    });
    this.watchers.push(watcher);
  }

  /**
   * IDE-AUD-035: external asset root watcher group rebuild — all old root watchers are released, new roots re-attach per
   * the current getExternalScanRoots(), new roots' add/remove/change can trigger maintenance again; wired at
   * startIndex first-time setup, called by the extension layer when the assetsRoot config switches.
   */
  refreshExternalWatchers(): void {
    for (const watcher of this.externalWatchers) {
      watcher.dispose();
    }
    this.externalWatchers = [];
    for (const root of getExternalScanRoots()) {
      const pattern = new vscode.RelativePattern(root, this.pyGlob);
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      const isExcluded = createWatcherPathFilter(pattern);
      watcher.onDidCreate(uri => { if (!isExcluded(uri.fsPath)) void this.indexFile(uri); });
      watcher.onDidChange(uri => { if (!isExcluded(uri.fsPath)) void this.indexFile(uri); });
      watcher.onDidDelete(uri => {
        this.revisions.set(uri.fsPath, (this.revisions.get(uri.fsPath) ?? 0) + 1);
        this.cache.delete(uri.fsPath);
      });
      this.externalWatchers.push(watcher);
    }
  }

  /**
   * AUD-033 (R2-F09): the self-heal face after a dirty document is abandoned and closed. The version invalidates in-flight old dirty
   * tasks (discarded when their version guard mismatches, not revived as dirty results), then forces a disk re-read to rebuild the cache —
   * not depending on coincidentally receiving the disk watcher to self-heal. After close the disk is the source of truth, uniformly re-read from disk
   * (re-reading a clean document on close is idempotent, incidentally recovers missed external disk changes).
   */
  private noteDocumentAbandoned(document: vscode.TextDocument): void {
    if (this.disposed) return;
    const filePath = document.uri.fsPath;
    if (!filePath.endsWith('.py')) return;
    this.revisions.set(filePath, (this.revisions.get(filePath) ?? 0) + 1);
    // clear the in-flight entry: force a fresh disk read (an old in-flight task whose version mismatches naturally discards its write)
    this.building.delete(filePath);
    void this.indexFile(document.uri, true);
  }

  dispose(): void {
    this.disposed = true;
    // discard also broadcasts: consumers re-render (cache cleared, re-queries get an empty face), no stale lenses left behind
    this.readyEmitter.fire();
    this.readyEmitter.dispose();
    this.documentListener?.dispose();
    this.documentListener = undefined;
    this.closeListener?.dispose();
    this.closeListener = undefined;
    this.renameListener?.dispose();
    this.renameListener = undefined;
    for (const w of this.watchers) w.dispose();
    this.watchers = [];
    for (const w of this.externalWatchers) w.dispose();
    this.externalWatchers = [];
    this.cache.clear();
    this.revisions.clear();
    this.trailingReads.clear();
  }

  /**
   * IDE-AUD-036 (R2-F11): the unified root-removal notification covers the shared event index — strip all cached
   * entries of that root and invalidate that root's in-flight tasks by version (after the disk read settles, a revision mismatch discards, no write-back
   * into the deleted cache), other roots' entries kept as is. Removing B does not clear A, old B replies no longer register.
   */
  removeRoot(rootPath: string): void {
    if (this.disposed || !rootPath) { return; }
    // prefix check carries the separator: /ws does not hit /wsX; both separators recognized (keys may be spelled either way)
    const underRoot = (filePath: string): boolean =>
      filePath === rootPath ||
      filePath.startsWith(rootPath + '/') ||
      filePath.startsWith(rootPath + '\\');
    const affected = new Set<string>();
    for (const key of this.cache.keys()) { if (underRoot(key)) { affected.add(key); } }
    for (const key of this.building.keys()) { if (underRoot(key)) { affected.add(key); } }
    for (const key of affected) {
      this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
      this.cache.delete(key);
    }
  }

  /**
   * Index/rebuild one file; concurrent dedupe (the same file is not read twice).
   * preferDisk (AUD-033): the dirty-document-abandon self-heal path forces a disk read — skips the dirty document override,
   * guaranteeing the cache returns to the disk result after close rather than the still in-flight dirty text.
   */
  private indexFile(uri: vscode.Uri, preferDisk = false): Promise<IndexedFile | null> {
    if (this.disposed || isExcludedScanPath(uri.fsPath)) return Promise.resolve(null);
    const inflight = this.building.get(uri.fsPath);
    if (inflight) {
      // AUD-034 (R2-F10): an in-flight task reused by a new disk event — bump the revision (invalidating the
      // old in-flight task's version guard, old replies do not overwrite the new version) and merge-schedule one trailing read
      // (only one per file, re-reading from the latest disk when it settles; multiple events merged, the new version is not lost).
      this.revisions.set(uri.fsPath, (this.revisions.get(uri.fsPath) ?? 0) + 1);
      if (!this.trailingReads.has(uri.fsPath)) {
        this.trailingReads.add(uri.fsPath);
        void inflight.finally(() => {
          this.trailingReads.delete(uri.fsPath);
          void this.indexFile(uri, preferDisk);
        });
      }
      return inflight;
    }
    const revision = this.revisions.get(uri.fsPath) ?? 0;
    const holder: { task: Promise<IndexedFile | null> } = { task: Promise.resolve(null) };
    holder.task = (async () => {
      try {
        // 2026-11-24: disk reads go through the shared raw-text cache (read once, fan out many) — sharing the same raw text
        // with the python class index/def ownership chains; hits skip the read, failures throw as is and are collected by the existing catch below.
        // the loader closure keeps the original uri (scheme preserved, remote/virtual workspaces not rerouted); when stat is unavailable
        // the cache is pure passthrough, the read gap stays vscode.workspace.fs. fresh=true: discard and rebuild
        // (noteDocumentAbandoned) requires a real read this time, not merged into the old in-flight read (concurrency on this face is already
        // deduped by path in the building table; while an old read is in flight, disk content may have changed).
        const text = (
          await getSharedFileTextCache().readThroughAsync(
            uri.fsPath,
            () => vscode.workspace.fs.readFile(uri).then(bytes => Buffer.from(bytes).toString('utf8')),
            { fresh: true }
          )
        ).text;
        if (this.disposed) return null;
        if ((this.revisions.get(uri.fsPath) ?? 0) !== revision) return this.cache.get(uri.fsPath) ?? null;
        const dirty = preferDisk
          ? undefined
          : vscode.workspace.textDocuments.find(document => document.uri.fsPath === uri.fsPath && document.isDirty);
        if (dirty) {
          this.noteSaved(dirty);
          return this.cache.get(uri.fsPath) ?? null;
        }
        // re-verify after the yield boundary: saves/disposals inside the yield window are handled per the existing rule (discard the old parse,
        // do not overwrite newer data), the window itself introduces no behavior difference. Yields are throttled by time slicing.
        await yieldToHostIfDue();
        if (this.disposed || (this.revisions.get(uri.fsPath) ?? 0) !== revision) {
          return this.cache.get(uri.fsPath) ?? null;
        }
        const lineStarts = [0];
        for (let i = 0; i < text.length; i += 1) {
          if (text[i] === '\n') lineStarts.push(i + 1);
        }
        const lineAt = (offset: number): number => {
          let low = 0;
          let high = lineStarts.length;
          while (low + 1 < high) {
            const mid = Math.floor((low + high) / 2);
            if (lineStarts[mid] <= offset) low = mid;
            else high = mid;
          }
          return low;
        };
        const methods = [...text.matchAll(/^[ \t]*(?:async[ \t]+)?def[ \t]+(\w+)[ \t]*\(/gm)].map(m => ({
          name: m[1],
          line: lineAt(m.index || 0),
        }));
        await yieldToHostIfDue();
        if (this.disposed || (this.revisions.get(uri.fsPath) ?? 0) !== revision) {
          return this.cache.get(uri.fsPath) ?? null;
        }
        const eventCalls = measureSync('workspaceIndex.findEventCalls', () => findEventCalls(text));
        // second guard has no triggering input — shares one synchronous segment with the previous guard (185): between the two checks only
        // findEventCalls is synchronous (pure regex scan, no yield points), so state cannot change between the
        // two checks; the previous guard already passed, and this check passes as well.
        if (this.disposed || (this.revisions.get(uri.fsPath) ?? 0) !== revision) {
          /* istanbul ignore start */
          return this.cache.get(uri.fsPath) ?? null;
          /* istanbul ignore stop */
        }
        const indexed: IndexedFile = { version: 0, methods, eventCalls, eventLines: eventCalls.map(c => lineAt(c.eventOffset)) };
        this.cache.set(uri.fsPath, indexed);
        return indexed;
      } catch {
        if ((this.revisions.get(uri.fsPath) ?? 0) === revision) this.cache.delete(uri.fsPath);
        return null;
      } finally {
        // Only clear entries this instance placed: noteDocumentAbandoned does building.delete before creating a new
        // task (new entry); an unconditional delete here would remove the new task, letting later disk events bypass
        // the dedupe/version guards and skip the trailing read, possibly publishing stale content.
        if (this.building.get(uri.fsPath) === holder.task) {
          this.building.delete(uri.fsPath);
        }
      }
    })();
    this.building.set(uri.fsPath, holder.task);
    return holder.task;
  }

  /** On save, refresh directly via the editor document path (no disk read). */
  noteSaved(document: vscode.TextDocument): void {
    if (this.disposed) return;
    if (!document.uri.fsPath.endsWith('.py') || isExcludedScanPath(document.uri.fsPath)) return;
    this.revisions.set(document.uri.fsPath, (this.revisions.get(document.uri.fsPath) ?? 0) + 1);
    const text = document.getText();
    const calls = findEventCalls(text);
    this.cache.set(document.uri.fsPath, {
      version: document.version,
      methods: [...text.matchAll(/^[ \t]*(?:async[ \t]+)?def[ \t]+(\w+)[ \t]*\(/gm)].map(m => ({
        name: m[1],
        line: document.positionAt(m.index || 0).line,
      })),
      eventCalls: calls,
      eventLines: calls.map(c => document.positionAt(c.eventOffset).line),
    });
  }

  /** Workspace-wide event calls (cached; no longer reads disk each time). */
  async allEventCalls(): Promise<IndexedEventCall[]> {
    await this.ensureStarted();
    return this.collectIndexedCalls();
  }

  private collectIndexedCalls(): IndexedEventCall[] {
    const out: IndexedEventCall[] = [];
    for (const [file, indexed] of this.cache) {
      indexed.eventCalls.forEach((call, i) => out.push({ file, call, line: indexed.eventLines[i] ?? 0 }));
    }
    return out;
  }

  /** Readiness flag: before the initial scan finishes, allEventCalls hard-awaits the full scan; the flag distinguishes "not built" from "empty result" without blocking. */
  get isReady(): boolean {
    return this.started && !this.disposed;
  }

  /** Ready notification subscription (RUST-004-W3): invoked when the initial scan finishes or is abandoned, so consumers re-render (refresh becomes possible after completion). */
  onReady(listener: () => void): EventIndexReadySubscription {
    const disposable = this.readyEmitter.event(listener);
    return { dispose: () => disposable.dispose() };
  }

  /**
   * Annotated query (RUST-004-W3, wires consumers rather than only adding a flag method): content always flows out real —
   * before ready, real calls already accumulated by the event-driven path flow as-is (partial-real; forcing an
   * empty set drops real content = same as the W1 audit), ready is only a flag. With a token, races the cold-index budget
   * (cancel -> null; budget exhausted -> partial content + ready:false, initial scan keeps prewarming in the background);
   * without a token, wait for the full set (offline programmatic semantics); initial scan failure is rethrown as-is.
   */
  async allEventCallsMarked(
    token?: ColdIndexToken,
    budgetMs = resolveColdIndexReadyBudgetMs()
  ): Promise<EventCallsMarkedQuery | null> {
    if (token?.isCancellationRequested) {
      return null;
    }
    const starting = this.ensureStarted();
    if (!token) {
      await starting;
      return { calls: this.collectIndexedCalls(), ready: this.isReady };
    }
    const readiness = await raceColdIndexReadiness(starting, token, budgetMs);
    if (readiness === 'cancelled') {
      return null;
    }
    return { calls: this.collectIndexedCalls(), ready: this.isReady };
  }

  /** Method lines for one file (currently edited file uses in-memory text; external files use the cache). */
  async methodsOf(document: vscode.TextDocument): Promise<Array<{ name: string; line: number }>> {
    const text = document.getText();
    return [...text.matchAll(/^[ \t]*(?:async[ \t]+)?def[ \t]+(\w+)[ \t]*\(/gm)].map(m => ({
      name: m[1],
      line: document.positionAt(m.index || 0).line,
    }));
  }
}
