/**
 * Cold-index readiness race, shared core (RUST-004-W1/W2/W3): the data dictionary, SpaceData and
 * event index share the same criteria and budget. This module does not depend on vscode (the
 * token uses a minimal structurally compatible shape); both the provider side and the index
 * implementation side consume it, and the decision logic lives only here.
 *
 * Three states: 'ready' = the initial scan finished within budget (the fast-scan path is exactly
 * the old behaviour); 'pending' = the budget ran out while the initial scan is still in flight --
 * the request returns immediately, consumers use the marked query to get the real content already
 * indexed (partial-real, not faked as complete), the initial scan keeps running as background
 * warm-up (the next request after completion naturally gets the full set); "cancelled" = the
 * cancellation arrived first (the caller stops further lookup work). Programmatic calls without a
 * token still wait for the full set (offline semantics: complete data is required, no request
 * budget to speak of). The budget can be overridden through KODE_DATA_DICT_READY_BUDGET_MS (used
 * to hang the initial scan in tests); invalid values honestly fall back to the default.
 */

/** Cold-index request context (structurally compatible with vscode.CancellationToken) */
export interface ColdIndexToken {
  readonly isCancellationRequested: boolean;
  onCancellationRequested?(listener: () => void): { dispose(): void };
}

export type ColdIndexReadiness = 'ready' | 'pending' | 'cancelled';

export const DATA_DICT_READY_DEFAULT_BUDGET_MS = 1500;

export function resolveColdIndexReadyBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.KODE_DATA_DICT_READY_BUDGET_MS;
  if (raw === undefined || raw === '') {
    return DATA_DICT_READY_DEFAULT_BUDGET_MS;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DATA_DICT_READY_DEFAULT_BUDGET_MS;
}

/**
 * Cold-index readiness race, shared core (same criteria for W1/W2/W3): initial scan done -> ready /
 * budget exhausted -> pending (the initial scan keeps running in the background, warm-up scheduled
 * separately) / cancelled -> cancelled.
 */
export async function raceColdIndexReadiness(
  starting: Promise<void>,
  token: ColdIndexToken,
  budgetMs: number
): Promise<ColdIndexReadiness> {
  return recordColdIndexReadiness(await raceColdIndexReadinessRaw(starting, token, budgetMs));
}

/**
 * IDXRECON-15: query answers served from a cold index (budget exhausted) per face, readable for the
 * health snapshot -- a partial answer is honest, but it must stay countable instead of only visible
 * in per-request logs.
 */
const coldIndexPending: Record<string, number> = {};

export function recordColdIndexReadiness(outcome: ColdIndexReadiness, face = 'cold-index'): ColdIndexReadiness {
  if (outcome === 'pending') {
    coldIndexPending[face] = (coldIndexPending[face] ?? 0) + 1;
  }
  return outcome;
}

/** `data-dict=3 spacedata=1` (faces at zero are omitted; empty when nothing was served partial) */
export function coldIndexPendingSummary(): string {
  return Object.entries(coldIndexPending)
    .filter(([, count]) => count > 0)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([face, count]) => `${face}=${count}`)
    .join(' ');
}

async function raceColdIndexReadinessRaw(
  starting: Promise<void>,
  token: ColdIndexToken,
  budgetMs: number
): Promise<ColdIndexReadiness> {
  let onDone: (() => void) | undefined;
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const clearBudgetTimer = (): void => {
    if (budgetTimer !== undefined) {
      clearTimeout(budgetTimer);
      budgetTimer = undefined;
    }
  };
  // no cancellation subscription face (hand-written stub tokens only carry a flag) -> degrade to budget race + cancellation recheck at the end
  if (typeof token.onCancellationRequested !== 'function') {
    try {
      const winner = await Promise.race([
        starting.then(() => 'ready' as const),
        new Promise<'pending'>(resolve => {
          budgetTimer = setTimeout(() => resolve('pending'), budgetMs);
        })
      ]);
      if (winner === 'pending') {
        // the initial scan keeps running in the background (warm-up scheduled separately); when nobody consumes its
        // failure it becomes an unhandled rejection -- attach a no-op fallback (ensureStarted clears starting on
        // failure, so the next request retries the initial scan; the error is not swallowed into a silent success)
        void starting.catch(() => undefined);
        return token.isCancellationRequested ? 'cancelled' : 'pending';
      }
      return token.isCancellationRequested ? 'cancelled' : 'ready';
    } finally {
      clearBudgetTimer();
    }
  }
  const cancelWins = new Promise<null>(resolve => {
    const d = token.onCancellationRequested!(() => resolve(null));
    onDone = () => d.dispose();
  });
  try {
    const winner = await Promise.race([
      starting.then(() => 'ready' as const),
      cancelWins,
      new Promise<'pending'>(resolve => {
        budgetTimer = setTimeout(() => resolve('pending'), budgetMs);
      })
    ]);
    if (winner === null) {
      return 'cancelled';
    }
    if (winner === 'pending') {
      // same as above: the initial scan keeps running in the background, attach a no-op fallback on failure to avoid an unhandled rejection
      void starting.catch(() => undefined);
    }
    clearBudgetTimer();
    if (winner === null) {
      return 'cancelled';
    }
    return winner === 'pending' && token.isCancellationRequested ? 'cancelled' : winner;
  } finally {
    onDone?.();
  }
}
