/**
 * Query lifecycle wiring (IDE-REV-017): lands databaseQueryLifecycle's timeout/cancellation
 * on the real database entry -- connection setup and every read-only query go through the same polling probe. The command layer
 * gets the user cancellation token via withProgress and the per-query time limit via kbengine.databaseQueryTimeoutMs;
 * timeout/cancellation immediately returns with a reason-carrying exception, the connection is closed/destroyed exactly
 * once after the underlying settlement (bounded); a connection landing after the command exited is closed by the fallback too, no leaked connection.
 */

import {
  runReadOnlyQueryLifecycle,
  type QueryLifecycleOptions
} from './backend/databaseQueryLifecycle';
import type { ConnectionAbortHooks, DriftConnectionFactory, DriftQueryExecutor } from './backend/databaseDrift';

/** Single query / connection setup timeout: the command layer shows the "timed out and released" reason from it */
export class QueryTimeoutError extends Error {
  /** Structural-face terminal-state marker: recognisable by the command layer without importing this module (connection already being released) */
  readonly lifecycleTerminal = true as const;
  constructor(
    public readonly what: string,
    public readonly elapsedMs: number,
    public readonly timeoutMs: number
  ) {
    super(`查询超时(${elapsedMs}ms 超过 ${timeoutMs}ms 上限),连接已释放:${what}`);
  }
}

/** User cancellation: the command layer shows the "cancelled and released" reason from it */
export class QueryCancelledError extends Error {
  readonly lifecycleTerminal = true as const;
  constructor(
    public readonly what: string,
    public readonly elapsedMs: number
  ) {
    super(`查询已取消(用户取消,${elapsedMs}ms 后),连接已释放:${what}`);
  }
}

/** Guard face injected by the command layer: time limit + cancellation probe (production = withProgress's token) */
export interface QueryGuard {
  timeoutMs: number;
  isCancelled(): boolean;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  releaseDeadlineMs?: number;
  pollMs?: number;
}

const defaultNow = (): number => Date.now();
const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const lifecycleOptions = (guard: QueryGuard): QueryLifecycleOptions => ({
  timeoutMs: guard.timeoutMs,
  isCancelled: guard.isCancelled,
  now: guard.now ?? defaultNow,
  sleep: guard.sleep ?? defaultSleep,
  releaseDeadlineMs: guard.releaseDeadlineMs,
  pollMs: guard.pollMs
});

/**
 * Query-face guard: every runQuery goes through the lifecycle polling; completed/failed passed through as is
 * (the connection left for the next query/command wrap-up), timeout/cancelled immediately throws a reason-carrying exception and
 * puts the release in the background -- close exactly once after the underlying settlement (destroy forced beyond the limit);
 * after the terminal state no new query is accepted, close() first waits for the in-flight release to complete.
 */
export function guardExecutorWithQueryLifecycle(
  executor: DriftQueryExecutor,
  guard: QueryGuard
): DriftQueryExecutor {
  let dead = false; // terminal-state marker: no new queries after timeout/cancellation
  let releasedDone = false; // close/destroy exactly once
  let releaseTail: Promise<void> | null = null;
  const closeOnce = async (): Promise<void> => {
    if (releasedDone) {
      return;
    }
    releasedDone = true;
    await executor.close();
  };
  const destroyOnce = async (): Promise<void> => {
    if (releasedDone) {
      return;
    }
    releasedDone = true;
    if (executor.destroy) {
      await executor.destroy();
      return;
    }
    await executor.close();
  };
  return {
    runQuery: async sql => {
      if (dead) {
        throw new Error(`查询未执行:连接已被上一条查询的超时/取消释放:${sql}`);
      }
      const outcome = await runReadOnlyQueryLifecycle(
        () => executor.runQuery(sql),
        () => undefined,
        { ...lifecycleOptions(guard), destroy: destroyOnce }
      );
      if (outcome.kind === 'completed') {
        return outcome.result;
      }
      if (outcome.kind === 'failed') {
        throw outcome.error;
      }
      dead = true;
      // release goes to the background: released waits for the underlying settlement (destroyOnce
      // when it never settles before releaseDeadlineMs), then closeOnce -- the two paths total exactly once
      releaseTail = outcome.released.then(() => closeOnce(), () => closeOnce());
      throw outcome.kind === 'timeout'
        ? new QueryTimeoutError(sql, outcome.elapsedMs, guard.timeoutMs)
        : new QueryCancelledError(sql, outcome.elapsedMs);
    },
    close: async () => {
      if (releaseTail) {
        await releaseTail;
        return;
      }
      await closeOnce();
    }
  };
}

/**
 * Connection factory guard: connection setup itself goes through the lifecycle (a hung handshake also returns on time); timeout/
 * cancellation immediately throws a reason-carrying exception, a connection landing later is closed by the in-flight promise fallback, no leak.
 */
export function guardConnectionFactoryWithQueryLifecycle(
  inner: DriftConnectionFactory,
  guard: QueryGuard
): DriftConnectionFactory {
  return async database => {
    let landed: DriftQueryExecutor | null = null;
    let wantClose = false;
    // IDE-AUD-010: once the inner factory's connection succeeds it registers here as the in-flight force-kill face; when the initialisation (SET READ
    // ONLY) hangs, the lifecycle release limit destroys and tears off the in-flight connection on time, no leak
    let inFlightDestroy: (() => Promise<void>) | null = null;
    const abortHooks: ConnectionAbortHooks = {
      registerInFlight: destroy => {
        inFlightDestroy = destroy;
      }
    };
    // the command already exited and the connection just landed: close the just-obtained connection (exactly once, nulled to prevent repeats)
    const closeIfAsked = async (): Promise<void> => {
      if (!wantClose || !landed) {
        return;
      }
      const executor = landed;
      landed = null;
      await executor.close();
    };
    // IDE-AUD-009: inner connection setup is lazy -- inner is called only when the lifecycle really starts;
    // with pre-cancellation inner gets zero calls (the connection is never built, no socket opened for nothing)
    const outcome = await runReadOnlyQueryLifecycle(
      async () => {
        landed = await inner(database, abortHooks);
        await closeIfAsked();
      },
      () => undefined,
      {
        ...lifecycleOptions(guard),
        // IDE-AUD-010: when connection setup never settles the release limit tears off the in-flight connection on time (not registered = noop,
        // the connection never even succeeded; registered = the connection hung on SET READ ONLY is destroyed)
        destroy: async () => {
          await inFlightDestroy?.();
        }
      }
    );
    if (outcome.kind === 'completed') {
      return guardExecutorWithQueryLifecycle(landed!, guard);
    }
    if (outcome.kind === 'failed') {
      throw outcome.error;
    }
    // timeout/cancellation: one already landed is closed immediately; one still in flight waits a bit (bounded) and tries once more,
    // one landing even later is finished by connecting's own closeIfAsked
    wantClose = true;
    await closeIfAsked();
    await outcome.released;
    await closeIfAsked();
    throw outcome.kind === 'timeout'
      ? new QueryTimeoutError('建连', outcome.elapsedMs, guard.timeoutMs)
      : new QueryCancelledError('建连', outcome.elapsedMs);
  };
}
