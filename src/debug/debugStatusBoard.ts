/**
 * Workbench target debug status board (IDE-DBG-008): merges three facts into
 * a four-state board with one row per target — (1) the process register side
 * (serverManager, only running targets have rows); (2) the injection result
 * side (autoDebugpy's report callback / wait-mode seeding: listening |
 * failed); (3) the session attach chain side (the DBG-005 registry). Four-
 * state attribution: attached (a session is attached, one vote decides) >
 * injection result (listening = listening, failed = failed) > not injected
 * (no injection fact). Pure merge: all three inputs are injected; same family
 * as buildDebugTargetBoard (process x session), with the injection dimension
 * layered on.
 */

import type { RunningTargetLike, DebugSessionRegistry } from './debugSessionRegistry';

export type TargetDebugPhase = 'not-injected' | 'listening' | 'attached' | 'failed';

/** Injection result side entry (fed by the extensions layer: autoDebugpy report / wait-mode seeding) */
export interface DebugInjectionEntry {
  outcome: 'listening' | 'failed';
  /** Listening port (present when listening; consumed by the tree / locate command) */
  port?: number;
  /** Failure detail (present when failed; shown honestly) */
  detail?: string;
}

export interface DebugStatusRow {
  serverKey: string;
  component: string;
  targetId: string;
  /** Process status, verbatim (serverManager register side) */
  processStatus: string;
  phase: TargetDebugPhase;
  port?: number;
  attachedSessions: number;
  detail?: string;
}

/**
 * Four-state attribution: attached sessions > 0 is one vote for "attached"
 * (overrides listening/failed — with a session present, injection must have
 * succeeded at some point); otherwise look at the injection result; no fact =
 * not injected (what users with autoDebugpy off by default normally see).
 */
export function resolveTargetDebugPhase(
  attachedSessions: number,
  injection: DebugInjectionEntry | undefined
): TargetDebugPhase {
  if (attachedSessions > 0) {
    return 'attached';
  }
  if (injection) {
    return injection.outcome;
  }
  return 'not-injected';
}

/**
 * Session x injection x process merged board: one row per running target (the
 * row disappears when the process stops — leftover injection facts do not
 * make rows), carrying the four-state/port/attached session count/failure
 * detail.
 */
export function buildDebugStatusRows(
  running: Map<string, RunningTargetLike>,
  injections: ReadonlyMap<string, DebugInjectionEntry>,
  registry: Pick<DebugSessionRegistry, 'linksFor'>
): DebugStatusRow[] {
  return [...running.entries()].map(([serverKey, target]) => {
    const injection = injections.get(serverKey);
    const attachedSessions = registry.linksFor(serverKey).length;
    const phase = resolveTargetDebugPhase(attachedSessions, injection);
    return {
      serverKey,
      component: target.component,
      targetId: target.targetId,
      processStatus: target.status,
      phase,
      port: phase === 'failed' ? undefined : injection?.port,
      attachedSessions,
      detail: injection?.detail
    };
  });
}
