/**
 * Click handling for the "Listening" row of the Debug Targets tree (IDE-DBG-008 x IDE-PDBG-002 port-mode
 * follow-up controls): clicking the row no longer stops at the one sentence "go find it in
 * launch.json" -- after the hint it offers two next actions:
 * - Attach now: goes through the whole port-mode chain (when the port is not open it automatically
 *   enters the "start listening and attach / retry attach / listening guidance" next-step flow);
 * - Open launch.json: first writes the connect entry for that port dynamically, then opens it (if the
 *   write fails it says so honestly instead of pretending it can open).
 * Named instance rows (`component#instance`) only get "Open launch.json": attachToComponent attaches by
 * component configuration/port table and cannot point at the instance's own port -- honestly no button
 * that would point at the wrong target.
 * Side effects go through injected effects; the wiring layer and tests share the same behaviour face.
 */

import { l10nText } from '../nlsRuntime';

/** Follow-up control copy for the "Listening" row (single source of truth: shared by extension wiring and tests) */
export const DEBUG_LISTENING_ROW_ACTIONS = {
  attachNow: '立即附加',
  openLaunch: '打开 launch.json'
} as const;

/** Control order for default instance rows (i.e. the popup button order) */
export const DEBUG_LISTENING_ROW_ACTION_LIST: readonly string[] = [
  DEBUG_LISTENING_ROW_ACTIONS.attachNow,
  DEBUG_LISTENING_ROW_ACTIONS.openLaunch
];

/** Row key -> component name: a named instance `component#instance` only takes the component part */
export function componentNameFromServerKey(serverKey: string): string {
  return serverKey.split('#')[0];
}

export interface ListeningRowEffects {
  /** Attach now (the whole port-mode chain) */
  attach(componentName: string): Promise<boolean>;
  /** Dynamically write the connect entry for that port and open launch.json */
  openLaunchJson(componentName: string, port: number): Promise<{ ok: boolean; detail: string }>;
  /** Hint + actions (wiring layer = showInformationMessage) */
  show(message: string, actions: readonly string[]): Promise<string | undefined>;
}

export type ListeningRowOutcome =
  | 'attached'
  | 'launch-opened'
  | 'write-failed'
  | 'dismissed';

export interface ListeningRowResult {
  outcome: ListeningRowOutcome;
  /** Carried on write-failed (honestly reported by the wiring layer) */
  detail?: string;
}

/** Default port: when the row carries no port, write the entry with the official debugpy default port (same criteria as the attach default) */
const FALLBACK_PORT = 5678;

export async function runListeningRowFocus(
  serverKey: string,
  port: number | undefined,
  effects: ListeningRowEffects
): Promise<ListeningRowResult> {
  const componentName = componentNameFromServerKey(serverKey);
  const isInstance = serverKey.includes('#');
  const actions = isInstance ? [DEBUG_LISTENING_ROW_ACTIONS.openLaunch] : DEBUG_LISTENING_ROW_ACTION_LIST;
  const message =
    l10nText('{serverKey} listening on debugpy {port}:', { serverKey, port: port ?? '?' }) +
    '用 launch.json 里对应的 attach 配置附加';
  const pick = await effects.show(message, actions);
  if (pick === DEBUG_LISTENING_ROW_ACTIONS.attachNow && !isInstance) {
    await effects.attach(componentName);
    return { outcome: 'attached' };
  }
  if (pick === DEBUG_LISTENING_ROW_ACTIONS.openLaunch) {
    const state = await effects.openLaunchJson(componentName, port ?? FALLBACK_PORT);
    return state.ok
      ? { outcome: 'launch-opened', detail: state.detail }
      : { outcome: 'write-failed', detail: state.detail };
  }
  return { outcome: 'dismissed' };
}
