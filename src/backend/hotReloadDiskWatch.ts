/**
 * Hot-reload disk-watch assembly core (HR-PR-05, book section 19.4 disk-watch):
 * - zero vscode imports: FileSystemWatcher injected through a factory (real assembly passes a
 *   thin adapter of vscode.createFileSystemWatcher; tests pass an in-memory watcher bus);
 * - HR-WATCH-003 disk events enter the pipeline: change/create events filtered by isWatchableScriptFile
 *   and offered with source='disk-change'; overlap with save events is deduplicated in the pipeline's pure core
 *   (same pending merged, recorded as disk-save-overlap, no double send); delete events are not offered
 *   (a deleted file is honestly dropped by the pipeline's stable wait; simply ignored here, a diagnostic recorded);
 * - HR-WATCH-004 only declared roots watched: a recursive glob derived per root (all .py under the root); events outside
 *   roots never arrive (watcher pattern matching); the filter face additionally blocks excluded directories/backup names;
 * - HR-WATCH-005 lifecycle: dispose clears everything; rebuild = all old watchers disposed
 *   + rebuilt on the new roots (config/root change); the armed state persists across rebuilds (rebuild does not reopen
 *   the baseline window, a real rebuilt watcher never replays events for existing files);
 * - HR-WATCH-015 baseline is not a change: disk events arriving before arm() are dropped with a
 *   diagnostic -- at activation watchers are built first then armed, startup never sends existing files as changes;
 * - Git bulk changes (branch switch/checkout): this core only guarantees per-event handling without swallowing or amplifying; a burst
 *   is absorbed by the pipeline's three layers = wave collection (one batch per window) + same-content dedupe (checkout restoring
 *   identical bytes is not resent) + bulk preview threshold (above the threshold preview only, no auto send, HR-WATCH-016);
 * - remote shapes (WSL //wsl$, UNC, Remote SSH): paths always go through
 *   canonicalizeScriptFilePath before filtering/offering, same key as the send face.
 */

import { canonicalizeScriptFilePath } from './hotReloadModuleIdentity';
import { isWatchableScriptFile, type HotReloadEventSource, type WatchableFileOptions } from './hotReloadSavePipeline';

/** Minimal watcher face (real assembly adapts vscode.FileSystemWatcher's create/change/delete) */
export interface DiskWatcherHandle {
  readonly pattern: string;
  readonly onDidChange: (cb: (uri: string) => void) => void;
  readonly onDidCreate: (cb: (uri: string) => void) => void;
  readonly onDidDelete: (cb: (uri: string) => void) => void;
  readonly dispose: () => void;
}

/** Watcher factory: real assembly = thin adapter of vscode.createFileSystemWatcher; tests = in-memory bus */
export type DiskWatcherFactory = (pattern: string) => DiskWatcherHandle;

/** Disk-watch diagnostic type (reviewable on the assembly face; same idea as HR-WATCH-017, a subset of it in this core) */
export type DiskWatchDiagnosticType =
  | 'watch-created'
  | 'dropped-before-arm'
  | 'filtered'
  | 'delete-ignored'
  | 'disposed';

export interface DiskWatchDiagnostic {
  readonly type: DiskWatchDiagnosticType;
  readonly detail: string;
}

export interface HotReloadDiskWatchOptions {
  /** Event pipeline entry (the pure pipeline core's offer; debounce/merge/dedupe/waves all live there) */
  readonly offer: (file: string, source: HotReloadEventSource) => void;
  /** Watcher factory (injected) */
  readonly createWatcher: DiskWatcherFactory;
  /** Filter options (HR-WATCH-004; default .py + the default exclusion table) */
  readonly filterOptions?: WatchableFileOptions;
  /** Diagnostic exit (optional) */
  readonly onDiagnostic?: (diagnostic: DiskWatchDiagnostic) => void;
}

/** Disk-watch controller (HR-PR-05): builds watchers per root, filters events and feeds the pipeline */
export class HotReloadDiskWatchController {
  private readonly offer: (file: string, source: HotReloadEventSource) => void;
  private readonly createWatcher: DiskWatcherFactory;
  private readonly filterOptions: WatchableFileOptions;
  private readonly onDiagnostic?: (diagnostic: DiskWatchDiagnostic) => void;

  private readonly watchers: DiskWatcherHandle[] = [];
  /** HR-WATCH-015: before the baseline window closes (not armed), disk events are dropped */
  private armed = false;
  private disposed = false;

  constructor(options: HotReloadDiskWatchOptions) {
    this.offer = options.offer;
    this.createWatcher = options.createWatcher;
    this.filterOptions = options.filterOptions ?? {};
    this.onDiagnostic = options.onDiagnostic;
  }

  /** Introspection: the current set of watcher patterns (tests/assembly face check) */
  watchedPatterns(): string[] {
    return this.watchers.map(watcher => watcher.pattern);
  }

  /** Introspection: baseline window state (HR-WATCH-015) */
  isArmed(): boolean {
    return this.armed;
  }

  /**
   * HR-WATCH-004 only declared roots watched: a recursive glob derived per root (all .py under the root).
   * Roots are canonicalised first (same key as the pipeline/send face); an empty canonical root is honestly skipped, no watcher built.
   */
  watchRoots(roots: readonly string[]): void {
    if (this.disposed) {
      return;
    }
    for (const root of roots) {
      const canonical = canonicalizeScriptFilePath(root);
      if (canonical.length === 0) {
        continue;
      }
      const pattern = `${canonical}/**/*.py`;
      const watcher = this.createWatcher(pattern);
      watcher.onDidChange(uri => this.handleDiskEvent(uri));
      watcher.onDidCreate(uri => this.handleDiskEvent(uri));
      watcher.onDidDelete(uri => this.handleDelete(uri));
      this.watchers.push(watcher);
      this.onDiagnostic?.({ type: 'watch-created', detail: pattern });
    }
  }

  /** HR-WATCH-015: the baseline window closes; only afterwards are disk events treated as changes */
  arm(): void {
    if (this.disposed) {
      return;
    }
    this.armed = true;
  }

  /**
   * HR-WATCH-005 lifecycle: rebuild on the new roots (config/root/pattern change).
   * All old watchers disposed; armed unchanged -- rebuild does not reopen the baseline window (a real watcher
   * rebuild never replays events for existing files; reopening would create the risk of a whole-repo send at startup).
   */
  rebuild(roots: readonly string[]): void {
    if (this.disposed) {
      return;
    }
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
    this.watchers.length = 0;
    this.watchRoots(roots);
  }

  /** HR-WATCH-005: disable clears everything (including disposing all watchers); later events are no longer accepted */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
    this.watchers.length = 0;
    this.armed = false;
    this.onDiagnostic?.({ type: 'disposed', detail: 'disk watch disposed' });
  }

  /** Unified disk event entry: baseline window -> filter -> offer (disk-change) */
  private handleDiskEvent(rawUri: string): void {
    if (this.disposed) {
      return;
    }
    if (!this.armed) {
      this.onDiagnostic?.({ type: 'dropped-before-arm', detail: rawUri });
      return;
    }
    if (!isWatchableScriptFile(rawUri, this.filterOptions)) {
      this.onDiagnostic?.({ type: 'filtered', detail: rawUri });
      return;
    }
    const canonical = canonicalizeScriptFilePath(rawUri);
    if (canonical.length === 0) {
      this.onDiagnostic?.({ type: 'filtered', detail: rawUri });
      return;
    }
    this.offer(canonical, 'disk-change');
  }

  /** Delete events do not enter the pipeline (deletion is honestly dropped by the stable wait); a diagnostic is recorded for review */
  private handleDelete(rawUri: string): void {
    if (this.disposed) {
      return;
    }
    this.onDiagnostic?.({ type: 'delete-ignored', detail: rawUri });
  }
}

/** Derived glob (reused by the assembly face: the pattern segment of vscode.RelativePattern) */
export function deriveWatchGlob(root: string): string {
  const canonical = canonicalizeScriptFilePath(root);
  return canonical.length > 0 ? `${canonical}/**/*.py` : '';
}
