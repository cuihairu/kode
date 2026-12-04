/**
 * Associating debug sessions with run targets (IDE-DBG-005): the launch.json
 * generated entry's name itself carries target identity (table entries =
 * component default instances; `component#targetId` entries = named
 * instances, DBG-001) — this maps a VS Code debug session back to its
 * serverKey. Process state comes from the serverManager registered face;
 * after panel merging, the default and named instances of one component (two
 * cellapps) keep their debug sessions and process states distinguishable.
 * The event face is injected (vscode.debug's onStart/onTerminate), so tests
 * can replay.
 * R2-F15: process-mode entries (names without the debugpy port, actually
 * generating `KBEngine: Python attach to cellapp`) also resolve and link —
 * the old regex only matched the ported shape, so process-mode sessions had
 * links=0; process mode has no fixed port, so the attempted identity takes
 * the user-selected process (configuration.processId).
 */

import { DEFAULT_TARGET_ID } from '../serverManager';

/** A session's minimal identity face (id + name; configuration read as fallback) */
export interface DebugSessionLike {
  id: string;
  name: string;
  configuration?: {
    connect?: { port?: number };
    /** The process-mode attach's process selection result (the PID after pickProcess resolves) */
    processId?: number | string;
  };
}

/** The event subscription face (production passes vscode.debug's onDidStart/terminateDebugSession) */
export interface DebugSessionEvents {
  onStart(listener: (session: DebugSessionLike) => void): { dispose(): void };
  onTerminate(listener: (session: DebugSessionLike) => void): { dispose(): void };
}

/** The session->target link chain */
export interface DebugSessionLink {
  session: DebugSessionLike;
  component: string;
  targetId: string;
  /** The debugpy port in connect form; process mode has no fixed port = undefined */
  port?: number;
  /** The process-mode attempted identity (the PID of the user-selected process; concurrent same-named sessions are told apart by it) */
  processId?: number;
  serverKey: string;
}

const TABLE_ENTRY_PATTERN = /^KBEngine: Python attach to (.+?) \(debugpy (\d+)\)$/;
const INSTANCE_ENTRY_PATTERN = /^KBEngine: Python attach to (.+?)#(.+?) \(debugpy (\d+)\)$/;
// Process mode: the name has no debugpy port (debugConfig table entry `KBEngine: Python attach to
// <component>`); `#` may carry a named instance. Must match after the ported shape so it never steals
// the `(debugpy N)` suffix; the remote form is `attach ` (no to), which this pattern does not match.
const PROCESS_ENTRY_PATTERN = /^KBEngine: Python attach to (.+?)(?:#(.+?))?$/;

/**
 * Entry-name resolution: the ported shape = connect (table entry = default
 * instance, `#` = named instance); the portless shape = process mode (same
 * table/`#` instances); everything else (remote/user entries) null.
 * Process mode has no fixed port, port=undefined.
 */
export function parseDebugSessionName(
  name: string
): { component: string; targetId: string; port: number | undefined } | null {
  const instance = INSTANCE_ENTRY_PATTERN.exec(name);
  if (instance) {
    return { component: instance[1], targetId: instance[2], port: Number(instance[3]) };
  }
  const table = TABLE_ENTRY_PATTERN.exec(name);
  if (table) {
    return { component: table[1], targetId: DEFAULT_TARGET_ID, port: Number(table[2]) };
  }
  const process = PROCESS_ENTRY_PATTERN.exec(name);
  if (process) {
    return {
      component: process[1],
      targetId: process[2] ?? DEFAULT_TARGET_ID,
      port: undefined
    };
  }
  return null;
}

/** Process-mode attempted identity: configuration.processId parsed as a number (numeric strings accepted too) */
function attemptProcessId(session: DebugSessionLike): number | undefined {
  const raw = session.configuration?.processId;
  if (typeof raw === 'number') {
    return raw;
  }
  if (typeof raw === 'string' && raw !== '' && !Number.isNaN(Number(raw))) {
    return Number(raw);
  }
  return undefined;
}

/** serverKey assembly (isomorphic to serverManager: componentName[#targetId]) */
function serverKeyOf(component: string, targetId: string): string {
  return targetId === DEFAULT_TARGET_ID ? component : `${component}#${targetId}`;
}

/**
 * The session registry: register/remove keyed by session.id; only sessions
 * whose names resolve (our generated attach entries) are taken; remote and
 * user-created sessions do not link.
 */
export class DebugSessionRegistry {
  private readonly links = new Map<string, DebugSessionLink>();
  private readonly subscriptions: Array<{ dispose(): void }>;

  private readonly linkTerminatedListeners = new Set<(link: DebugSessionLink) => void>();

  constructor(events: DebugSessionEvents) {
    this.subscriptions = [
      events.onStart(session => this.register(session)),
      events.onTerminate(session => this.unregister(session))
    ];
  }

  private register(session: DebugSessionLike): void {
    const parsed = parseDebugSessionName(session.name);
    if (!parsed) {
      return;
    }
    this.links.set(session.id, {
      session,
      component: parsed.component,
      targetId: parsed.targetId,
      port: parsed.port,
      // Only process mode (no fixed port) takes processId as the attempted identity; in connect form the identity is the port
      processId: parsed.port === undefined ? attemptProcessId(session) : undefined,
      serverKey: serverKeyOf(parsed.component, parsed.targetId)
    });
  }

  /** The linked sessions of one run target (all sessions of the same target are returned) */
  linksFor(serverKey: string): DebugSessionLink[] {
    return [...this.links.values()].filter(link => link.serverKey === serverKey);
  }

  /** All links (consumed by the panel/merged panel) */
  all(): DebugSessionLink[] {
    return [...this.links.values()];
  }

  /**
 * Subscribes to the "links removed as the session ends" event (DBG-006):
 * fires only for sessions that had links (unrelated session terminations
 * produce no event); the callback runs before the link is deleted.
 * Disposable.
 */
  onLinkTerminated(listener: (link: DebugSessionLink) => void): { dispose(): void } {
    this.linkTerminatedListeners.add(listener);
    return {
      dispose: () => {
        this.linkTerminatedListeners.delete(listener);
      }
    };
  }

  private unregister(session: DebugSessionLike): void {
    const link = this.links.get(session.id);
    if (!link) {
      return;
    }
    this.links.delete(session.id);
    for (const listener of [...this.linkTerminatedListeners]) {
      listener(link);
    }
  }

  dispose(): void {
    this.links.clear();
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }
}

/** The minimal face of a registered run target (the merged panel reads only these fields) */
export interface RunningTargetLike {
  component: string;
  targetId: string;
  status: string;
}

/**
 * The session x process-state merged panel: one row per run target (serverKey
 * unique; two cellapps occupy two rows), each with its own process state and
 * linked debug-session count — the deciding face for "telling the two
 * cellapps' debug sessions and process states apart".
 */
export function buildDebugTargetBoard(
  running: Map<string, RunningTargetLike>,
  registry: Pick<DebugSessionRegistry, 'linksFor'>
): Array<{
  serverKey: string;
  component: string;
  targetId: string;
  processStatus: string;
  attachedSessions: number;
}> {
  return [...running.entries()].map(([serverKey, target]) => ({
    serverKey,
    component: target.component,
    targetId: target.targetId,
    processStatus: target.status,
    attachedSessions: registry.linksFor(serverKey).length
  }));
}

/** Session-end behavior (DBG-006): detach = the process keeps running after the session ends; stop-process = stop that target's process */
export type DebugSessionEndBehavior = 'detach' | 'stop-process';

/** Default behavior: detach (the process keeps running after the session ends; other instances are never touched) */
export const SESSION_END_BEHAVIOR_DEFAULT: DebugSessionEndBehavior = 'detach';

/**
 * Disconnecting only affects the specified target (DBG-006): config decides
 * whether the process stops when the session ends. detach (the default)
 * stops nothing — other instances and unlinked processes are never touched;
 * stop-process only issues stopTarget(component, targetId) for that session's
 * own target, leaving the same component's other instances unaffected. Pure
 * function: the process-control face is injected by the caller.
 */
export function applySessionEndBehavior(
  behavior: DebugSessionEndBehavior,
  link: DebugSessionLink,
  stopTarget: (component: string, targetId: string) => void
): void {
  if (behavior === 'stop-process') {
    stopTarget(link.component, link.targetId);
  }
}
