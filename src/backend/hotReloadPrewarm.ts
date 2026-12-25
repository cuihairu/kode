/**
 * HR-WATCH-007 companion (2026-12-26 first-read latency): watcher-driven
 * prewarm. A save / disk-change event is the earliest possible signal that a
 * file's on-disk content just changed; this scheduler turns that signal into a
 * debounced background read so the stability window's snapshot reads hit the
 * shared stat-validated cache instead of paying the (potentially very slow)
 * first disk read on the critical path.
 *
 * Trust model: the watcher is a PREFETCH HINT only, never a validity
 * authority. Freshness stays gated by the shared cache's mtime+size stat check
 * and the stability window's double-hash compare, so a missed watcher event
 * degrades to exactly the pre-existing behavior (slower, never stale). The
 * read callback invalidates the shared-cache entry before reading, which also
 * closes the same-mtime+same-size blind spot a plain stat check has for
 * watcher-observed writes.
 */

export interface HotReloadPrewarmTimerDeps {
  set: (callback: () => void, delayMs: number) => unknown;
  clear: (handle: unknown) => void;
}

export const realHotReloadPrewarmTimerDeps: HotReloadPrewarmTimerDeps = {
  set: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

export interface HotReloadPrewarmOptions {
  /** The warming read itself (invalidate + re-read through the real face). */
  readonly read: (file: string) => Promise<void>;
  /** Settle time after the last event for a file before the background read. */
  readonly debounceMs?: number;
  /** Parallel background reads cap (a batch save must not stampede the disk). */
  readonly maxConcurrent?: number;
  readonly timerDeps?: HotReloadPrewarmTimerDeps;
}

export interface HotReloadPrewarmStats {
  readonly prewarmed: number;
  readonly inflight: number;
  readonly queued: number;
  readonly pendingTimers: number;
}

/**
 * Per-file debounced prewarm with a concurrency cap. Semantics:
 * - notify(file) (re)arms the per-file debounce: the last event wins, so a
 *   multi-write save collapses into one background read after the settle.
 * - An event arriving while that file's read is in flight re-arms one more
 *   read after it settles (the running read may have captured mid-write
 *   content; the re-read is what the stability window will then hit).
 * - An event for an already-queued file keeps a single queue entry (one read
 *   covers the state at dequeue time; the stat-validated window reads remain
 *   the correctness arbiter either way).
 * - A failed prewarm read is swallowed (best-effort): the stability window's
 *   own snapshot read fetches from disk and everything stays correct.
 */
export class HotReloadPrewarmScheduler {
  private readonly timers = new Map<string, unknown>();
  private readonly inflight = new Set<string>();
  private readonly queued = new Set<string>();
  private readonly queue: string[] = [];
  private readonly hotAgain = new Set<string>();
  private readonly read: (file: string) => Promise<void>;
  private readonly debounceMs: number;
  private readonly maxConcurrent: number;
  private readonly timerDeps: HotReloadPrewarmTimerDeps;
  private disposed = false;
  private prewarmed = 0;

  constructor(options: HotReloadPrewarmOptions) {
    this.read = options.read;
    this.debounceMs = options.debounceMs ?? 120;
    this.maxConcurrent = options.maxConcurrent ?? 6;
    this.timerDeps = options.timerDeps ?? realHotReloadPrewarmTimerDeps;
  }

  notify(file: string): void {
    if (this.disposed) {
      return;
    }
    const existing = this.timers.get(file);
    if (existing !== undefined) {
      this.timerDeps.clear(existing);
    }
    this.timers.set(
      file,
      this.timerDeps.set(() => {
        this.timers.delete(file);
        this.requestRead(file);
      }, this.debounceMs)
    );
  }

  stats(): HotReloadPrewarmStats {
    return {
      prewarmed: this.prewarmed,
      inflight: this.inflight.size,
      queued: this.queue.length,
      pendingTimers: this.timers.size
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const handle of this.timers.values()) {
      this.timerDeps.clear(handle);
    }
    this.timers.clear();
    this.queued.clear();
    this.queue.length = 0;
    this.hotAgain.clear();
    // In-flight reads finish on their own; their results only warm the cache.
  }

  private requestRead(file: string): void {
    if (this.disposed) {
      return;
    }
    if (this.inflight.has(file)) {
      this.hotAgain.add(file);
      return;
    }
    if (this.queued.has(file)) {
      return;
    }
    if (this.inflight.size >= this.maxConcurrent) {
      this.queued.add(file);
      this.queue.push(file);
      return;
    }
    void this.runOne(file);
  }

  private async runOne(file: string): Promise<void> {
    this.inflight.add(file);
    let again = false;
    try {
      await this.read(file);
      this.prewarmed += 1;
    } catch {
      // best-effort prewarm: the stability window's own read fetches from disk
    } finally {
      this.inflight.delete(file);
      again = this.hotAgain.delete(file);
      this.drain();
    }
    if (again && !this.disposed) {
      this.notify(file);
    }
  }

  private drain(): void {
    while (!this.disposed && this.inflight.size < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next === undefined) {
        break;
      }
      this.queued.delete(next);
      void this.runOne(next);
    }
  }
}
