/**
 * Memory monitor auto-start (MEMMON-AUTO-001, user ask 2026-12-02: start
 * memory monitoring automatically whenever the Telnet probe can reach the
 * engine, as a config option): when a Telnet probe reports a
 * live engine component, start memory monitoring without the user having
 * to open anything first. Three modes via kbengine.memoryMonitor.autoStart:
 *
 * - `off` (default): nothing happens — monitoring only starts when the
 *   user opens the panel themselves (pre-existing behavior, zero cost);
 * - `panel`: the panel auto-opens when a component comes online. If the
 *   user closes it, no further auto-opens this session (anti-nag — the
 *   setting means "open it when the engine appears", not "force a window
 *   back every probe cycle");
 * - `background`: no window ever pops. A controller samples with a no-op
 *   post face so the curves accumulate; when the user later opens the
 *   panel it adopts the background controller and shows the full history.
 *
 * The trigger is the telnet probe state going `open` / `auth-required` /
 * `connected` for any target: telnet reachability is the proxy for "an
 * engine component is alive" (the machine-UDP discovery the monitor
 * itself samples has no state change to hook — probes are the existing
 * periodic signal). Workspace-trust is already enforced inside the probe
 * loop (RUST-422): untrusted workspaces never leave `closed`, so this
 * module never fires there.
 */

import * as vscode from 'vscode';
import type { TelnetService, TelnetProbeState } from './telnetService';

export type MemoryMonitorAutoStartMode = 'off' | 'panel' | 'background';

/** Live telnet probe states (anything else = no engine component reachable). */
const LIVE_STATES: ReadonlySet<TelnetProbeState> = new Set([
  'open',
  'auth-required',
  'connected'
]);

export function readAutoStartMode(): MemoryMonitorAutoStartMode {
  const raw = vscode.workspace
    .getConfiguration('kbengine')
    .get<string>('memoryMonitor.autoStart', 'off');
  return raw === 'panel' || raw === 'background' ? raw : 'off';
}

/** True when any probed telnet target is live (probe reached an engine component). */
export function hasLiveTelnetTarget(service: TelnetService): boolean {
  return service.getTargets().some(target => LIVE_STATES.has(service.getState(target.key)));
}

export interface AutoStartPanelFace {
  /** Background mode: build/keep the no-op-post sampling controller. */
  ensureBackgroundController(): void;
  /** Background mode: true while the silent controller is sampling. */
  hasBackgroundController(): boolean;
  /** Panel mode: opens the panel (command face chosen by the caller). */
  openPanel(): void;
  /** Panel mode anti-nag flag, by reference (view flips it on close). */
  readonly flag: { suppressed: boolean };
}

export interface AutoStartDeps {
  readonly service: TelnetService;
  readonly panel: AutoStartPanelFace;
}

export function wireMemoryMonitorAutoStart(
  context: vscode.ExtensionContext,
  deps: AutoStartDeps
): vscode.Disposable {
  let lastLive = hasLiveTelnetTarget(deps.service);

  const onProbeChange = (): void => {
    const mode = readAutoStartMode();
    const live = hasLiveTelnetTarget(deps.service);
    // Edge-triggered: react to closed→live transitions only, so a stable
    // live state doesn't fight the user closing the panel (panel mode) or
    // re-trigger work every probe beat.
    const becameLive = live && !lastLive;
    lastLive = live;
    if (!becameLive && mode !== 'background') {
      return;
    }
    if (mode === 'off') {
      return;
    }
    if (mode === 'panel') {
      if (!deps.panel.flag.suppressed) {
        deps.panel.openPanel();
      }
      return;
    }
    // background: start/keep the silent sampler — both on the live edge
    // and when the config flips to `background` while already live.
    if (!deps.panel.hasBackgroundController()) {
      deps.panel.ensureBackgroundController();
    }
  };

  const subscription = deps.service.onDidChange(onProbeChange);
  context.subscriptions.push(subscription);
  // Also honor a config flip while telnet is already live (e.g. the user
  // sets `background` after the engine started).
  const configWatch = vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('kbengine.memoryMonitor.autoStart')) {
      onProbeChange();
    }
  });
  context.subscriptions.push(configWatch);
  return {
    dispose: (): void => {
      subscription.dispose();
      configWatch.dispose();
    }
  };
}


