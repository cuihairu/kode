import type { LogHubLike } from './backend/logHub';
import type { ReadinessBudget } from './backend/queryReadinessContract';
import type * as vscode from 'vscode';

// hover/async layer budget gate (2026-10-22 user order "hover spins loading forever without a result"):
// the async chain races an overall budget, timeout resolves null (never spinning forever), the timeout path records
// to LogHub (layer name + elapsed) to locate the guilty layer.

/** Default overall budget of the hover async chain (ms); config key kbengine.hover.asyncBudgetMs */
export const HOVER_ASYNC_BUDGET_MS_DEFAULT = 2500;

/** Unified timeout of waitForInitialScan call sites (ms); the first scan of a large tree can take seconds+, must not hang the caller */
export const INITIAL_SCAN_TIMEOUT_MS = 5000;

/** Cold navigation may wait briefly for shared indexes; later requests reuse them. */
export const INTERACTIVE_INDEX_WAIT_MS = 1000;

/** IDXRECON-17 request-entry freshen: count bound (entries) + wall bound (ms) of the bounded catch-up. */
export const INTERACTIVE_INDEX_FRESHEN_MAX_REQUESTS = 16;
export const INTERACTIVE_INDEX_FRESHEN_BUDGET_MS = 4;

/**
 * The request-entry freshen window, the TS twin of Rust `index_queue`'s
 * `REQUEST_DRAIN_BUDGET` / `REQUEST_DRAIN_BUDGET_MS` (both feed the shared
 * readiness contract; the Rust contract test pins the two pairs equal).
 */
export function interactiveIndexFreshenBudget(): ReadinessBudget {
  return { maxRequests: INTERACTIVE_INDEX_FRESHEN_MAX_REQUESTS, budgetMs: INTERACTIVE_INDEX_FRESHEN_BUDGET_MS };
}

export interface HoverTimeoutRecord {
  layer: string;
  elapsedMs: number;
  budgetMs: number;
  timestamp: number;
}

const RECENT_LIMIT = 100;
const recentTimeouts: HoverTimeoutRecord[] = [];
let logHub: LogHubLike | null = null;

/** LogHub injection point: wired at extension activation (serverManager.logHub); tests reset to null */
export function setHoverBudgetLogHub(hub: LogHubLike | null): void {
  logHub = hub;
}

/** Ring buffer of recent timeout records (tests/evidence, same criteria as getRecentJumpLogs) */
export function getRecentHoverTimeouts(): readonly HoverTimeoutRecord[] {
  return recentTimeouts;
}

export function clearRecentHoverTimeouts(): void {
  recentTimeouts.length = 0;
}

function reportTimeout(layer: string, elapsedMs: number, budgetMs: number): void {
  recentTimeouts.push({ layer, elapsedMs, budgetMs, timestamp: Date.now() });
  if (recentTimeouts.length > RECENT_LIMIT) {
    recentTimeouts.shift();
  }
  logHub?.warning({
    source: 'collector',
    component: 'hover-budget',
    text: `[kode-hover][timeout] layer=${layer} elapsed=${elapsedMs}ms budget=${budgetMs}ms`
  });
}

/**
 * Overall budget race: budgetMs===0 sets no gate (existing behaviour passed through as is);
 * a NEGATIVE budget means the window already expired before entry — honour it immediately
 * (stop + resolve null, same face as timer expiry) instead of the pass-through arm: passing
 * a never-settling work through with no timer would hang the caller forever (the deadline
 * layer can hand remainingMs()<=0 here under load — see hoverGapArms self-property-type).
 * Timeout resolves null and records to LogHub (layer name + elapsed). When the underlying
 * promise wins the timer is cleared, nothing left on the event loop;
 * when the budget wins the underlying may still reject later, swallowed uniformly to avoid unhandled rejections.
 */
export function raceWithBudget<T>(
  layer: string,
  work: Promise<T>,
  budgetMs: number,
  token?: vscode.CancellationToken,
  onStop?: () => void
): Promise<T | null> {
  if (token?.isCancellationRequested) {
    onStop?.();
    void work.catch(() => undefined);
    return Promise.resolve(null);
  }
  if (budgetMs < 0) {
    // Already expired at entry: the gate fires immediately, the work is abandoned with its
    // rejection swallowed uniformly (same contract as the timer branch). The record is
    // booked so the layer stays locatable in LogHub (elapsed counted from gate entry).
    reportTimeout(layer, 0, budgetMs);
    onStop?.();
    void work.catch(() => undefined);
    return Promise.resolve(null);
  }
  if (budgetMs === 0 && !token) {
    return work;
  }
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let cancellationListener: vscode.Disposable | undefined;
  const stopped = new Promise<null>(resolve => {
    if (budgetMs > 0) {
      timer = setTimeout(() => {
        reportTimeout(layer, Date.now() - startedAt, budgetMs);
        onStop?.();
        resolve(null);
      }, budgetMs);
    }
    cancellationListener = token?.onCancellationRequested?.(() => { onStop?.(); resolve(null); });
    if (token?.isCancellationRequested) { onStop?.(); resolve(null); }
  });
  return Promise.race([work, stopped]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
    cancellationListener?.dispose();
    void work.catch(() => undefined);
  });
}

/**
 * IDE-BUD-001: unified deadline context for hover requests. One deadline per request: absolute
 * time + a linked token (parent cancellation cancels), shared by all branches -- each layer uses remainingMs() as
 * its own layer budget (rather than each opening a full budget window), deadline semantics unique; the budget is enforced by the layer gate (the layer
 * timer books the timeout), the body does not auto-cancel the token (cancellation propagation into request-exclusive work is
 * the IDE-BUD-002 face). Synchronous paths cooperate with checks at segment boundaries (isExpired/token) and must not be
 * claimed preemptible.
 */
export interface HoverRequestDeadline {
  /** Linked token: cancelled when the parent token is cancelled (budget expiry does not auto-cancel, see above) */
  readonly token: vscode.CancellationToken;
  readonly startedAt: number;
  readonly budgetMs: number;
  /** Remaining budget (ms); budgetMs===0 (gate off) is always 0. Once the window has elapsed the value goes
   * negative — raceWithBudget honours a negative budget as immediate expiry (fires the gate, resolves null),
   * so an over-budget layer can never pass through unguarded. */
  remainingMs(): number;
  /** Whether the deadline has passed; budgetMs<=0 (gate off) always false */
  isExpired(): boolean;
  /**
   * R2-F18: explicit cancellation of the linked token (budget expiry propagation face). Expiry itself does not auto-cancel
   * (see above); called by the layer gate when the budget runs out -- cancellation propagates into request-exclusive work (if this waiter
   * is the only remainder of the waiter union, the shared computation is cancelled too; others still waiting = no cancellation).
   * Idempotent; safe to call again when already cancelled / already disposed.
   */
  cancel(): void;
  /** Released once the request settles: clears the parent listener (does not cancel the token itself) */
  dispose(): void;
}

export function createHoverRequestDeadline(
  parentToken: vscode.CancellationToken | undefined,
  budgetMs: number
): HoverRequestDeadline {
  const startedAt = Date.now();
  const linked = createLinkedCancellationToken(parentToken);
  return {
    token: linked.token,
    startedAt,
    budgetMs,
    remainingMs(): number {
      return budgetMs > 0 ? budgetMs - (Date.now() - startedAt) : 0;
    },
    isExpired(): boolean {
      return budgetMs > 0 && this.remainingMs() <= 0;
    },
    cancel(): void {
      linked.cancel();
    },
    dispose(): void {
      linked.dispose();
    }
  };
}

/**
 * IDE-BUD-008: waiter union token -- cancellation isolation for coalesced requests (shared computation).
 * The shared token is cancelled only when "every registered waiter has cancelled": cancelling one waiter does not cancel the
 * shared computation others still wait for; cancelling a waiter after unregistering (left with a result) does not affect the union.
 * Zero registered waiters = no cancellation (safe for the window between computation creation and registration).
 */
export interface WaiterUnionToken {
  readonly token: vscode.CancellationToken;
  /** Register a waiter (returns an unregister function); all registered waiters cancelled -> union token cancelled */
  addWaiter(waiterToken: vscode.CancellationToken | undefined): () => void;
  dispose(): void;
}

export function createWaiterUnionToken(): WaiterUnionToken {
  const waiters = new Map<{ isCancellationRequested: boolean }, { cancelled: boolean }>();
  let disposed = false;
  let fired = false;
  const listeners = new Set<(event: unknown) => unknown>();
  const reevaluate = (): void => {
    if (fired || waiters.size === 0) { return; }
    for (const state of waiters.values()) {
      if (!state.cancelled) { return; }
    }
    fired = true;
    for (const listener of [...listeners]) { listener(undefined); }
    listeners.clear();
  };
  const token: vscode.CancellationToken = {
    get isCancellationRequested() { return fired; },
    onCancellationRequested(listener) {
      if (fired) { listener(undefined); return { dispose: () => undefined }; }
      listeners.add(listener);
      return { dispose: () => { listeners.delete(listener); } };
    }
  };
  return {
    token,
    addWaiter(waiterToken) {
      if (!waiterToken || disposed) { return () => undefined; }
      const state = { cancelled: waiterToken.isCancellationRequested };
      waiters.set(waiterToken, state);
      const detach = waiterToken.onCancellationRequested?.(() => {
        state.cancelled = true;
        reevaluate();
      });
      reevaluate();
      return () => {
        waiters.delete(waiterToken);
        detach?.dispose();
      };
    },
    dispose() {
      disposed = true;
      waiters.clear();
      listeners.clear();
    }
  };
}

/** A request-owned token that also stops when its local budget expires. */
export function createLinkedCancellationToken(parent: vscode.CancellationToken | undefined): {
  token: vscode.CancellationToken;
  cancel: () => void;
  dispose: () => void;
} {
  let cancelled = parent?.isCancellationRequested ?? false;
  const listeners = new Set<(event: unknown) => unknown>();
  const cancel = (): void => {
    if (cancelled) { return; }
    cancelled = true;
    for (const listener of listeners) { listener(undefined); }
    listeners.clear();
  };
  const parentListener = parent?.onCancellationRequested?.(cancel);
  const token: vscode.CancellationToken = {
    get isCancellationRequested() { return cancelled || !!parent?.isCancellationRequested; },
    onCancellationRequested(listener) {
      if (cancelled) { listener(undefined); return { dispose: () => undefined }; }
      listeners.add(listener);
      return { dispose: () => { listeners.delete(listener); } };
    }
  };
  return { token, cancel, dispose: () => { parentListener?.dispose(); listeners.clear(); } };
}

/** Unified wrapper for waitForInitialScan call sites: 5s (default) timeout, timeout lets through (null) and records to LogHub */
export async function withInitialScanTimeout(
  scan: Promise<void>,
  timeoutMs: number = INITIAL_SCAN_TIMEOUT_MS,
  token?: vscode.CancellationToken
): Promise<void> {
  await raceWithBudget('initial-scan', scan, timeoutMs, token);
}

/**
 * First-scan fallback wait (2026-11-18 P0 fault C: "index entirely unavailable during the scan"): the query face queries the
 * incremental index first and uses a hit directly; only a miss comes here for the fallback wait -- first scan completes within the
 * interaction budget (1s, cancellable by token) -> true (the caller re-queries once); timeout -> false, let through (does not block the response,
 * records to LogHub). true means "worth re-querying", false means "not obtained within the budget, close as a miss".
 * Difference from withInitialScanTimeout: that one is the full-completion gate (5s normally), this is the last-resort fallback hop.
 */
export async function withInteractiveScanBudget(
  scan: Promise<unknown>,
  token?: vscode.CancellationToken,
  remainingMs = INTERACTIVE_INDEX_WAIT_MS
): Promise<boolean> {
  if (remainingMs <= 0 || token?.isCancellationRequested) { return false; }
  const ready = await raceWithBudget(
    'initial-scan-fallback',
    scan.then(() => true),
    Math.min(remainingMs, INTERACTIVE_INDEX_WAIT_MS),
    token
  );
  return ready === true;
}

/** Per-layer elapsed bookkeeping (LogHub info): same channel as the timeout records, locate slow layers on the real-machine timeline */
export function logLayerTiming(layer: string, elapsedMs: number, detail = ''): void {
  logHub?.info({
    source: 'collector',
    component: 'hover-budget',
    text: `[kode-hover][timing] layer=${layer} elapsed=${Math.round(elapsedMs)}ms${detail ? ` ${detail}` : ''}`
  });
}
