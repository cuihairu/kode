/**
 * TELNET-EZ-001: telnet session console-mode state machine (pure core, zero
 * vscode).
 *
 * Two modes coexist and can be switched:
 * - whitelist: the whitelist gate (safe read-only quick set + user
 *   enableCommands, the default);
 * - python: free Python interaction (directly executes engine-side Python,
 *   marked with the warning colour on the panel side).
 *
 * Contract: the mode is a "session attribute on the target key"; disconnect
 * / reconnect / rebuilding the client must never lose it — after a
 * disconnect the mode is kept, a reconnect to the same target continues with
 * the old mode; only an explicit set-mode switches. Session lifecycle events
 * (connecting/closed) are identity transitions in the reducer, pinning "the
 * mode survives a disconnect" into the types instead of relying on caller
 * discipline.
 */

export type TelnetConsoleMode = 'whitelist' | 'python';

/** Default whitelist mode: safe read-only quick set */
export const DEFAULT_TELNET_CONSOLE_MODE: TelnetConsoleMode = 'whitelist';

export function isTelnetConsoleMode(value: unknown): value is TelnetConsoleMode {
  return value === 'whitelist' || value === 'python';
}

export interface TelnetConsoleModeState {
  mode: TelnetConsoleMode;
}

export type TelnetConsoleModeAction =
  | { type: 'set-mode'; mode: TelnetConsoleMode }
  /** Session established / connectTarget (reconnects that drop the old and build the new included): the mode carries over */
  | { type: 'session-connecting' }
  /** Session disconnected (active / dropped): the mode is kept */
  | { type: 'session-closed' };

export function telnetConsoleModeReducer(
  state: TelnetConsoleModeState,
  action: TelnetConsoleModeAction
): TelnetConsoleModeState {
  switch (action.type) {
    case 'set-mode':
      return { mode: action.mode };
    case 'session-connecting':
    case 'session-closed':
      // Session lifecycle events do not change the mode (kept across disconnect / carried over on reconnect)
      return state;
  }
}
