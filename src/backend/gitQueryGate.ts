/**
 * IDE-GIT-011: history-query convergence and cache lifecycle (the Git subprocess coordination gate for the whole
 * extension history face). User constraints (2026-10-29): on by default, query on demand — this gate acts only when a
 * history query starts, never prefetching/polling; it coordinates only *history-lane* Git subprocess calls, no other
 * Git usage face.
*
 * Semantics (acceptance):
 * - **same-query merge**: concurrent queries with the same (cwd, args) share one subprocess (merged while queued too).
 * - **concurrency cap 2, at most 1 high-cost range trace**: `git log -L` (line-range tracing) counts as high-cost
 *   (cost='range'), at most 1 at a time; all other standard queries at most 2 combined.
 * - **bounded wait queue**: a full queue rejects new requests (a gate rejection result, honest feedback, never
 *   unbounded piling); "keep only the latest" for repeated selections is the view layer's generation-guard job (this
 *   gate dedupes by identity).
 * - **cache isolated by repo/commit/path/range/options with entry-count and byte caps**: key = (cwd, args) (encoding
 *   repo root, commit, path, line-range, query options), LRU eviction, caps on both entry count and total bytes; only
 *   successful (ok) results are cached — failure/timeout/cancel never.
 * - **commit-content cache reusable**: `git show <commit>:<path>` with the same key hits and is reused.
 * - **explicit log-page refresh re-fetches HEAD**: `bypassCache` skips the cache read but still writes back.
 * - **close-view/disable/uninstall cancels + cleans up**: `dispose()` cancels all in-flight/queued requests and empties
 *   the cache and queue, leaving no Git subprocess behind (terminated via the injected cancel token).  A pure state machine (testable) + injected spawn/cancel faces; the default spawn goes through the IDE-GIT-003 bounded read-only executor.
 */

import { runGitReadOnly, type GitCancellationToken, type GitRunOptions, type GitRunOutcome } from './gitRunner';

/** high-cost query: `git log -L` line-range tracing (at most 1 concurrent). */
export type GitQueryCost = 'standard' | 'range';

/**
 * query-request modifiers (propagated through the gate): token = caller cancel (close view / uninstall);
 * bypassCache = explicit refresh (the log page re-fetches HEAD: skip the cache read, still write back).
 */
export interface GitQueryRequest {
  token?: GitCancellationToken;
  bypassCache?: boolean;
}

/**
 * a cancellable signal source (the provider holds one; on dispose it cancels all in-flight queries of that view;
 * structurally compatible with GitCancellationToken, passable to runGitReadOnly to terminate the subprocess).
 */
export class GitCancelSource implements GitCancellationToken {
  private cancelled = false;
  private readonly callbacks: Array<() => void> = [];

  get isCancellationRequested(): boolean {
    return this.cancelled;
  }

  onRequestCancel(cb: () => void): { dispose(): void } {
    this.callbacks.push(cb);
    return { dispose: () => {} };
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    for (const cb of this.callbacks) cb();
  }
}

/** cost judged from the args: `-L` means line-range tracing (high-cost); everything else is standard. */
export function deriveQueryCost(args: readonly string[]): GitQueryCost {
  return args.includes('-L') ? 'range' : 'standard';
}

/** query identity key: cwd + the args array (encoding repo/commit/path/range/options). */
export function gitQueryIdentity(cwd: string, args: readonly string[]): string {
  return `${cwd}\u001f${args.join('\u001f')}`;
}

/**
 * git log without an explicit revision range starts at HEAD by default (audit-fix finding): queries like
 * `git log`, `git log -L s,e:path`, `git log --skip=N -- path` change with new commits and must be judged
 * volatile, not cached (matching 3c04ab2's "HEAD-touching queries are not cached"). The test = scan the bare
 * positional args before the `--` separator; `-L` and its value, and other options, do not count.
 */
function gitLogHasExplicitRevision(args: readonly string[]): boolean {
  for (let i = 1; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') return false; // everything after the separator is a path; no bare revision before it → implicit HEAD
    if (a.startsWith('-L')) {
      // -L line-range tracing: the detached form takes the next arg as its value (the attached form has no next arg)
      if (a === '-L') i += 1;
      continue;
    }
    if (a.startsWith('-')) continue; // other options (attached-value form, not swallowing the next arg)
    return true; // the first bare positional arg = an explicit revision range
  }
  return false;
}

/**
 * detect whether a query contains a volatile ref: results referencing HEAD (bare `HEAD`, `HEAD:<path>`,
 * `HEAD~N` etc.) change with commits/workspace — caching such queries would serve a stale diff/HEAD later
 * (audit finding: after edit/commit, a range-history query read the old mapping/old history). Fixed hashes/
 * paths/reflog/dates are unaffected; the read-only gate still lets every query through.
 */
export function queryTouchesHead(args: readonly string[]): boolean {
  if (args.some((arg) => /(^|[/~^])HEAD([:~^/]|$)/.test(arg))) return true;
  // implicit HEAD: git log with no explicit revision range → HEAD is the default start (audit-fix finding)
  if (args[0] === 'log' && !gitLogHasExplicitRevision(args)) return true;
  return false;
}

/** coordination-gate limits and cache caps (all bounded, never unbounded piling). */
export interface GitQueryGateLimits {
  /** concurrent-subprocess total cap (default 2). */
  maxConcurrent: number;
  /** high-cost (`git log -L`) concurrency cap (default 1). */
  maxRangeConcurrent: number;
  /** wait-queue cap (default 8; full = new requests rejected). */
  maxQueue: number;
  /** cache entry-count cap (default 128). */
  maxCacheEntries: number;
  /** cache total-byte cap (default 8 MiB; stdout+stderr counted). */
  maxCacheBytes: number;
}

export function defaultGitQueryGateLimits(): GitQueryGateLimits {
  return { maxConcurrent: 2, maxRangeConcurrent: 1, maxQueue: 8, maxCacheEntries: 128, maxCacheBytes: 8 * 1024 * 1024 };
}

/** injection face: spawn (default read-only executor) and cancel/timing (test-controlled). */
export interface GitQueryGateDeps {
  /** run one read-only Git command (default runGitReadOnly; invoked after gate scheduling). */
  spawn(args: readonly string[], options: GitRunOptions): Promise<GitRunOutcome>;
}

export function defaultGitQueryGateDeps(): GitQueryGateDeps {
  return { spawn: (args, options) => runGitReadOnly(args, options) };
}

interface QueuedRequest {
  identity: string;
  args: readonly string[];
  options: GitRunOptions;
  cost: GitQueryCost;
  bypassCache: boolean;
  volatile: boolean;
  resolve: (outcome: GitRunOutcome) => void;
  cancel: () => void;
}

interface PendingEntry {
  promise: Promise<GitRunOutcome>;
  cancel: () => void;
  addCaller: (token: GitCancellationToken | undefined) => void;
}

/**
 * history-query coordination gate (singleton; held by the extension assembly layer).
 * Scheduling = dedupe (queued+running share) → cache → concurrency slots (2/1) → bounded queue → injected spawn.
 * Settlement: success writes the cache (ok and cacheable); cancel/timeout/failure do not. dispose cancels all and clears the cache.
 */
export class GitQueryGate {
  private readonly limits: GitQueryGateLimits;
  private readonly deps: GitQueryGateDeps;
  private running = 0;
  private rangeRunning = 0;
  private readonly queue: QueuedRequest[] = [];
  private readonly pending = new Map<string, PendingEntry>();
  private readonly cache = new Map<string, { outcome: GitRunOutcome; bytes: number }>();
  private cachedBytes = 0;
  private spawns = 0;
  private disposed = false;

  constructor(limits?: Partial<GitQueryGateLimits>, deps?: Partial<GitQueryGateDeps>) {
    this.limits = { ...defaultGitQueryGateLimits(), ...(limits ?? {}) };
    this.deps = { ...defaultGitQueryGateDeps(), ...(deps ?? {}) };
  }

  /** currently running subprocess count (test probe). */
  runningCount(): number {
    return this.running;
  }

  /** currently queued request count (test probe). */
  queuedCount(): number {
    return this.queue.length;
  }

  /** cache entry count (test probe). */
  cacheCount(): number {
    return this.cache.size;
  }

  /** cache byte count (test probe, the IDE-GIT-012 host-impact acceptance face). */
  cacheBytes(): number {
    return this.cachedBytes;
  }

  /** cumulative Git subprocess launches (test probe; IDE-GIT-012 records the Git call count). */
  spawnCount(): number {
    return this.spawns;
  }

  /**
   * Run one history Git query through the gate.
   * Same (cwd, args) in flight/queued → merge and share; cache hit (non-bypassCache) → return immediately;
   * concurrency/queue over the limit → a gate-rejected result; after dispose → reject. A successful, ok settlement writes the cache.
   */
  run(args: readonly string[], options: GitRunOptions, opts?: { bypassCache?: boolean }): Promise<GitRunOutcome> {
    const identity = gitQueryIdentity(options.cwd, args);
    const cost = deriveQueryCost(args);
    const bypassCache = opts?.bypassCache === true;
    const volatile = queryTouchesHead(args);

    if (this.disposed) {
      return Promise.resolve({ kind: 'spawn', message: '历史查询已停用(功能已卸载)' });
    }
    if (options.token?.isCancellationRequested) {
      // pre-cancelled short-circuit: takes no concurrency slot, starts no subprocess.
      return Promise.resolve({ kind: 'cancelled' });
    }
    // same-query merge: in flight or queued (whatever the cost), share one run.
    const existing = this.pending.get(identity);
    if (existing) {
      // later callers share the same subprocess, but their cancellation semantics must fold in:
      // the query terminates only when nobody needs it (all callers cancelled) or the gate itself cancels.
      existing.addCaller(options.token);
      return existing.promise;
    }
    // cache hit (an explicit refresh bypassCache skips the read; volatile queries never read — HEAD moves).
    if (!bypassCache && !volatile) {
      const hit = this.cache.get(identity);
      if (hit) {
        return Promise.resolve(hit.outcome);
      }
    }

    const signal = new GitCancelSource();
    // the subprocess only honors the gate-side signal: a caller cancel does not directly kill a shared query (all callers
    // must cancel, or the gate cancels, before signal.cancel) — otherwise one view's cancel would wrongly kill another's.
    const runOptions = { ...options, token: signal };

    let resolvePromise!: (o: GitRunOutcome) => void;
    const promise = new Promise<GitRunOutcome>((resolve) => {
      resolvePromise = resolve;
    });
    const callers: Array<GitCancellationToken | undefined> = [options.token];
    const isCallerCancelled = (token?: GitCancellationToken): boolean => Boolean(token?.isCancellationRequested);
    const maybeCancelWhenNoCallersNeedIt = (): void => {
      if (callers.every(isCallerCancelled)) signal.cancel();
    };
    options.token?.onRequestCancel?.(() => maybeCancelWhenNoCallersNeedIt());
    const request: QueuedRequest = {
      identity,
      args,
      options: runOptions,
      cost,
      bypassCache,
      volatile,
      resolve: resolvePromise,
      cancel: () => {
        signal.cancel();
      },
    };
    this.pending.set(identity, {
      promise,
      cancel: () => request.cancel(),
      addCaller: (token: GitCancellationToken | undefined) => {
        if (!token) return;
        callers.push(token);
        token.onRequestCancel?.(() => maybeCancelWhenNoCallersNeedIt());
        maybeCancelWhenNoCallersNeedIt();
      }
    });

    // queued duplicate selections keep only the latest: a new queued request with the same identity is merged above;
    // different identities do not exclude each other (the view-layer generation guard handles "keep latest").
    if (this.canStart(cost)) {
      this.start(request);
    } else if (this.queue.length >= this.limits.maxQueue) {
      // bounded queue full: reject new requests (no piling up; settle pending).
      this.pending.delete(identity);
      resolvePromise({ kind: 'spawn', message: '历史查询队列已满,请稍后重试' });
    } else {
      this.queue.push(request);
    }
    return promise;
  }

  /** explicit refresh: skip the cache read (still writes back); affects only the cache key. */
  invalidate(identity: string): void {
    const hit = this.cache.get(identity);
    if (hit) {
      this.cache.delete(identity);
      this.cachedBytes -= hit.bytes;
    }
  }

  /** clear the cache (entry count / bytes back to zero). */
  clearCache(): void {
    this.cache.clear();
    this.cachedBytes = 0;
  }

  /**
   * Cancel all in-flight and queued requests and clear the cache (triggered by the disable config), but the
   * **gate stays usable** — after re-enabling, new queries are accepted as usual (unlike terminal dispose).
   */
  cancelAll(): void {
    const queued = this.queue.splice(0, this.queue.length);
    for (const q of queued) {
      this.pending.delete(q.identity);
      q.resolve({ kind: 'cancelled' });
    }
    for (const [, p] of this.pending) {
      p.cancel();
    }
    this.clearCache();
  }

  /**
   * Close/disable/unload: cancel all in-flight and queued requests (subprocesses terminated via cancel tokens),
   * clear the queue and the cache. Idempotent; afterwards run returns a rejected result.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const queued = this.queue.splice(0, this.queue.length);
    for (const q of queued) {
      this.pending.delete(q.identity);
      q.resolve({ kind: 'cancelled' });
    }
    for (const [, p] of this.pending) {
      p.cancel();
    }
    this.pending.clear();
    this.clearCache();
  }

  private canStart(cost: GitQueryCost): boolean {
    if (this.running >= this.limits.maxConcurrent) return false;
    if (cost === 'range' && this.rangeRunning >= this.limits.maxRangeConcurrent) return false;
    return true;
  }

  private start(request: QueuedRequest): void {
    this.running += 1;
    this.spawns += 1;
    if (request.cost === 'range') this.rangeRunning += 1;
    void this.deps
      .spawn(request.args, request.options)
      .then((outcome) => {
        if (outcome.kind === 'ok' && !request.volatile && !this.disposed) {
          this.writeCache(request.identity, outcome);
        }
        this.finish(request, outcome);
      })
      .catch(() => {
        // spawn throws (runGitReadOnly should never throw): map as a launch failure.
        this.finish(request, { kind: 'spawn', message: 'Git 进程启动失败' });
      });
  }

  private finish(request: QueuedRequest, outcome: GitRunOutcome): void {
    if (request.cost === 'range') this.rangeRunning -= 1;
    this.running -= 1;
    this.pending.delete(request.identity);
    request.resolve(outcome);
    // after releasing a slot, promote the next startable request (bounded queue).
    this.drain();
  }

  private drain(): void {
    while (this.queue.length > 0) {
      const next = this.queue[0];
      if (!this.canStart(next.cost)) return;
      this.queue.shift();
      this.start(next);
    }
  }

  private writeCache(identity: string, outcome: GitRunOutcome): void {
    if (outcome.kind !== 'ok') return;
    const bytes = outcome.stdout.length + outcome.stderr.length;
    const existing = this.cache.get(identity);
    if (existing) this.cachedBytes -= existing.bytes;
    this.cache.set(identity, { outcome, bytes });
    this.cachedBytes += bytes;
    // LRU: when over the entry count or byte cap, evict the oldest (insertion-order approximate LRU).
    while (this.cache.size > this.limits.maxCacheEntries || this.cachedBytes > this.limits.maxCacheBytes) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      const key = oldest.value;
      const evicted = this.cache.get(key);
      if (!evicted) break;
      this.cache.delete(key);
      this.cachedBytes -= evicted.bytes;
    }
  }
}

/** shared singleton (the assembly layer injects it as the default face for each query; tests build their own instances). */
export const sharedGitQueryGate = new GitQueryGate();
