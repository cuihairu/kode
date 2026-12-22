import * as vscode from 'vscode';
import type { HotReloadTimerDeps } from './hotReload';
import { l10nText } from './nlsRuntime';
import { indexLog } from './backend/indexLog';

// Core health light (2026-11-24 user order "the server died and I cannot tell; until this is solved,
// this extension simply cannot be used"): a status-bar always-on kode-server liveness light + periodic probe.
// The disease: when the server wedges there was previously no visible signal at all -- indexing/goto/CodeLens slow down or stop
// across the chain, and the user cannot tell "slow" from "dead". The light only observes, never drives fallback (liveness is an observational face).
//
// Six states (priority top to bottom, higher wins):
//   off          backend=ts, pure TS track, no Core to judge -> the light hides entirely (zero noise)
//   bypassed     rust/shadow configured but serverPath fell through, silently on TS (automatic
//                discovery failures were invisible to the user before -- exactly the "configured but no effect" disease)
//   unresponsive probe failed: process not started / hung / timed out -> errorBackground
//   degraded     probe passed but the command circuit is open / has timeout records -> some functions fall back to TS
//   ok           probe passed and the command leg is clean
//   idle         Core track ready, probe not yet returned (startup window)
//
// Probe cadence: first probe at assembly, then self-continues (schedule -> probe -> done -> schedule again). Single flight:
// no stacking while a probe is in flight; 2s budget per round (gate.probeHealth races internally, the probe never
// hangs). Status bar click = QuickPick (restart Core / switch track ts|rust|shadow /
// view diagnostics detail); switching writes the config face (kbengine.core.backend), and the existing config event chain
// reassembles the track immediately, no window reload. No new light slot: degradation lights this same lamp.

export const CORE_HEALTH_PANEL_COMMAND = 'kbengine.core.healthPanel';
export const CORE_HEALTH_PROBE_INTERVAL_MS = 10_000;
export const CORE_HEALTH_PROBE_TIMEOUT_MS = 2_000;
/** Consecutive failed rounds before the light turns red (hysteresis: one slow round,
 * e.g. a respawn handshake, must not flash 'no response'). */
export const CORE_HEALTH_FAIL_THRESHOLD = 2;
/** Handshake-phase timeouts get a longer leash: a respawn is ~10s worst case = several rounds. */
export const CORE_HEALTH_HANDSHAKE_FAIL_THRESHOLD = 3;

/** Shown only in the bypassed face (tooltip and panel): a late install still
 * needs a reload if bin/ events were missed during activation. */
export const CORE_RELOAD_WINDOW_HINT =
  'If the extension was just installed or updated, run Developer: Reload Window to let the activation chain discover the binary again.';

export type CoreHealthLightKind =
  | 'off'
  | 'bypassed'
  | 'unresponsive'
  | 'degraded'
  | 'ok'
  | 'idle';

/** Probe snapshot (most recent round; null = not probed yet). reason = the raw error word of the fast-fail arm
 * (TIMEOUT/EXITED/spawn verbatim); default = still pending within the probe budget (suspected hang) */
export interface CoreHealthProbeResult {
  ok: boolean;
  latencyMs: number;
  reason?: string;
}

/** Gate-side observable snapshot (same shape as KodeCoreGate.state/commandCircuitState) */
export interface CoreHealthGateSnapshot {
  backendMode: 'ts' | 'rust' | 'shadow';
  serverPathPresent: boolean;
  clientAlive: boolean;
  commandCircuit: { open: boolean; timeoutStreak: number; reason?: string };
}

export interface CoreHealthLightInputs extends CoreHealthGateSnapshot {
  probe: CoreHealthProbeResult | null;
  /** Consecutive failed rounds including the latest; undefined = treat as already past threshold (pure-function callers keep old semantics). */
  probeFailStreak?: number;
}

export interface CoreHealthLightFace {
  text: string;
  tooltip: string;
  errorBackground?: boolean;
}

/** Six-state face text keys (English source strings; zh-cn translations live in l10n/bundle.l10n.zh-cn.json) */
const CORE_HEALTH_FACE_TEXT: Record<CoreHealthLightKind, string> = {
  off: '$(circle-slash) Core: off',
  bypassed: '$(plug) Core: degraded (not attached)',
  unresponsive: '$(error) Core: no response',
  degraded: '$(warning) Core: degraded',
  ok: '$(check) Core: ok',
  idle: '$(pulse) Core: probing'
};

// Note: keys must be single-line complete literals -- the categoryI18n dead-key gate reconciles backwards by "the key text
// is findable in the source"; keys built with multi-line '+' concatenation cannot spell the original text in source and get judged dead (2026-11-24 precedent).
const CORE_HEALTH_FACE_TOOLTIP: Record<CoreHealthLightKind, string> = {
  off: 'kbengine.core.backend is ts (pure TS track); there is no Rust Core process to probe.',
  bypassed:
    'kbengine.core.backend is configured as rust/shadow but no kode-server binary was found (kbengine.core.serverPath is unset and auto-discovery came up empty); the extension is actually running the TS track. Click this item to switch tracks. If the extension was just installed or updated, run Developer: Reload Window to let the activation chain discover the binary again.',
  unresponsive:
    'kode-server health probe failed (process not started, exited, or hung). Index/jump/CodeLens will fall back to TS or stall.',
  degraded:
    'Core probe passed, but the command leg recently timed out (enough consecutive timeouts opens the circuit and routes commands to the TS fallback).',
  ok: 'kode-server health probe passed. Click this item for details.',
  idle: 'Core track configured; the health probe has not returned yet (normal during startup).'
};

/**
 * Six-state faces (looked up at runtime, hence functions instead of module-level constants): English systems return the source
 * string, Chinese systems return the zh-cn bundle translation; a missing key falls back to the source string, never an empty string nor a bare key.
 */
export function coreHealthLightFaces(): Record<CoreHealthLightKind, CoreHealthLightFace> {
  const faces = {} as Record<CoreHealthLightKind, CoreHealthLightFace>;
  for (const kind of Object.keys(CORE_HEALTH_FACE_TEXT) as CoreHealthLightKind[]) {
    faces[kind] = {
      text: l10nText(CORE_HEALTH_FACE_TEXT[kind]),
      tooltip: l10nText(CORE_HEALTH_FACE_TOOLTIP[kind]),
      errorBackground: CORE_HEALTH_LIGHT_FACE_ERROR_BACKGROUND[kind]
    };
  }
  return faces;
}

/** High-risk background face (same table as the six-state faces; bypassed/unresponsive use errorBackground) */
const CORE_HEALTH_LIGHT_FACE_ERROR_BACKGROUND: Partial<
  Record<CoreHealthLightKind, boolean>
> = {
  bypassed: true,
  unresponsive: true
};

/**
 * Six-state arbitration (pure function): priority off > bypassed > unresponsive > degraded > ok > idle.
 * off/bypassed look only at the config face; the three liveness states look only at the probe and circuit records, and clientAlive takes no part in the
 * arbitration (a gate-side client object existing != process alive; liveness is judged by the probe).
 */
export function resolveCoreHealthLight(inputs: CoreHealthLightInputs): CoreHealthLightKind {
  if (inputs.backendMode === 'ts') {
    return 'off';
  }
  if (!inputs.serverPathPresent) {
    return 'bypassed';
  }
  if (inputs.probe === null) {
    return 'idle';
  }
  if (!inputs.probe.ok) {
    const threshold =
      inputs.probe.reason === 'HANDSHAKE_TIMEOUT'
        ? CORE_HEALTH_HANDSHAKE_FAIL_THRESHOLD
        : CORE_HEALTH_FAIL_THRESHOLD;
    if ((inputs.probeFailStreak ?? threshold) < threshold) {
      return 'idle';
    }
    return 'unresponsive';
  }
  if (inputs.commandCircuit.open || inputs.commandCircuit.timeoutStreak > 0) {
    return 'degraded';
  }
  return 'ok';
}

// Click panel actions (2026-11-24 user order: clicking the light can switch the Core track). Actions are semantic items
// (restart/ts/rust/shadow), display text resolved via l10nText; the selected-item lookup walks the same
// resolution -- storing Chinese string constants directly as the mapping would make the selection unrecognized under a Chinese locale.
export type CoreHealthPanelAction = 'restart' | 'ts' | 'rust' | 'shadow';

/** Action text keys (English source strings; zh-cn translations live in l10n/bundle.l10n.zh-cn.json) */
const CORE_HEALTH_ACTION_TEXT: Record<CoreHealthPanelAction, string> = {
  restart: 'Restart core service',
  ts: 'Switch to ts track',
  rust: 'Switch to rust track',
  shadow: 'Switch to shadow track'
};

/** Action display text (English system = source string, Chinese system = bundle translation) */
export function coreHealthActionLabel(action: CoreHealthPanelAction): string {
  return l10nText(CORE_HEALTH_ACTION_TEXT[action]);
}

/**
 * Click panel action list (pure function, matrix-testable): the restart item appears only when a Rust process can be
 * restarted (backend=ts honestly has none); switch items exclude the current track, and are omitted when a capability
 * face is missing (the wiring layer did not inject the dep) -- the panel prefers one item fewer over lying about what it can do.
 */
export function resolveCoreHealthPanelActions(
  backendMode: 'ts' | 'rust' | 'shadow',
  canRestart: boolean,
  canSwitch: boolean
): CoreHealthPanelAction[] {
  const actions: CoreHealthPanelAction[] = [];
  if (canRestart && backendMode !== 'ts') {
    actions.push('restart');
  }
  if (canSwitch) {
    if (backendMode !== 'ts') {
      actions.push('ts');
    }
    if (backendMode !== 'rust') {
      actions.push('rust');
    }
    if (backendMode !== 'shadow') {
      actions.push('shadow');
    }
  }
  return actions;
}

/** Selected text -> action (undefined/null = cancelled or unrecognized text, caller does nothing) */
export function coreHealthActionFromLabel(
  label: string | undefined | null
): CoreHealthPanelAction | undefined {
  if (label === undefined || label === null) {
    return undefined;
  }
  return (Object.keys(CORE_HEALTH_ACTION_TEXT) as CoreHealthPanelAction[]).find(
    action => coreHealthActionLabel(action) === label
  );
}

/** Minimal status bar item face (same shape as hotReloadStatus.StatusBarItemLike, plus a background color;
 * backgroundColor passes unknown -- the real vscode ThemeColor structure drifts with d.ts versions,
 * tests assert on the {id} shape) */
export interface CoreHealthStatusBarItemLike {
  text: string;
  command: string | vscode.Command | undefined;
  tooltip?: string | vscode.MarkdownString | string;
  backgroundColor?: unknown;
  show(): void;
  hide(): void;
  dispose(): void;
}

export interface KodeCoreHealthLightDeps {
  createStatusBarItem(
    alignment: vscode.StatusBarAlignment,
    priority: number
  ): CoreHealthStatusBarItemLike;
  registerCommand(command: string, handler: () => void): { dispose(): void };
  timers: HotReloadTimerDeps;
  /** Gate snapshot (mode/serverPath/clientAlive/command circuit records) */
  snapshot(): CoreHealthGateSnapshot;
  /** Probe (gate.probeHealth; carries its own 2s racing budget internally, never hangs) */
  probe(): Promise<CoreHealthProbeResult>;
  /** Probe interval in ms (default 10s; tests inject small values) */
  readonly probeIntervalMs?: number;
  /** Time source (for detail text); tests inject a fixed value */
  readonly now?: () => number;
  /** Diagnostics detail face (showInformationMessage etc.; injected by the wiring layer) */
  showMessage(text: string): void;
  /** Action selection face (QuickPick); returns the selected label, cancel = undefined */
  pickAction(labels: readonly string[]): Promise<string | undefined>;
  /** Restart action (wiring layer injects the existing kbengine.core.restart logic; default = panel offers no restart item) */
  readonly restartCore?: () => void;
  /** Track switch action (wiring layer injects writeCoreBackendMode; default = panel offers no switch item) */
  readonly setBackend?: (mode: 'ts' | 'rust' | 'shadow') => void;
  /** Re-discover the packaged binary before a panel read; unset = no behavior. */
  readonly rerediscover?: () => void;
}

export const CORE_ERROR_BACKGROUND_COLOR_ID = 'statusBarItem.errorBackground';

export class KodeCoreHealthLightController {
  private readonly deps: KodeCoreHealthLightDeps;
  private readonly bar: CoreHealthStatusBarItemLike;
  private lastProbe: CoreHealthProbeResult | null = null;
  private probeFailStreak = 0;
  private lastKind: CoreHealthLightKind = 'idle';
  private timerHandle: unknown;
  private disposed = false;
  private readonly commandRegistration: { dispose(): void };

  constructor(deps: KodeCoreHealthLightDeps) {
    this.deps = deps;
    // priority 91: below the existing light band 100 (explorer)/99 (telnet)/98 (hot reload)/97 (interpreter)/
    // 96 (channel)/95 (tail)/94 (Core cross-check)/93 (MCP)/92 (language service), not crowding the existing order
    this.bar = deps.createStatusBarItem(vscode.StatusBarAlignment.Right, 91);
    this.commandRegistration = deps.registerCommand(CORE_HEALTH_PANEL_COMMAND, () => {
      this.showPanel();
    });
    this.render();
    void this.probeOnce();
  }

  /** Current status bar face (for test assertions) */
  get kind(): CoreHealthLightKind {
    return this.lastKind;
  }

  /** One round of probe -> render -> self-continue the next. Repeat calls while in flight return immediately (single flight). */
  private async probeOnce(): Promise<void> {
    if (this.disposed || this.timerHandle !== undefined) {
      return;
    }
    let probe: CoreHealthProbeResult;
    try {
      probe = await this.deps.probe();
    } catch {
      probe = { ok: false, latencyMs: -1 };
    }
    if (this.disposed) {
      return;
    }
    this.lastProbe = probe;
    this.probeFailStreak = probe.ok ? 0 : this.probeFailStreak + 1;
    this.render();
    this.scheduleNext();
  }

  private scheduleNext(): void {
    if (this.disposed) {
      return;
    }
    const intervalMs = this.deps.probeIntervalMs ?? CORE_HEALTH_PROBE_INTERVAL_MS;
    this.timerHandle = this.deps.timers.set(() => {
      this.timerHandle = undefined;
      void this.probeOnce();
    }, intervalMs);
  }

  /** Renders from the latest snapshot; in the off state the whole light hides (pure TS track, zero noise) */
  render(): void {
    const snapshot = this.deps.snapshot();
    const kind = resolveCoreHealthLight({
      ...snapshot,
      probe: this.lastProbe,
      probeFailStreak: this.probeFailStreak
    });
    const face = coreHealthLightFaces()[kind];
    const reason = kind === 'degraded' ? snapshot.commandCircuit.reason
      : kind === 'unresponsive' ? this.lastProbe?.reason : undefined;
    if (kind !== this.lastKind && (kind === 'bypassed' || kind === 'unresponsive')) {
      indexLog('server', `Core: ${kind} | backend=${snapshot.backendMode} | ${reason || face.tooltip}`);
    }
    this.lastKind = kind;
    this.bar.text = face.text;
    this.bar.tooltip = reason
      ? [l10nText('Failure reason: {reason}', { reason }), face.tooltip].join('\n')
      : face.tooltip;
    this.bar.command = CORE_HEALTH_PANEL_COMMAND;
    this.bar.backgroundColor = face.errorBackground
      ? ({ id: CORE_ERROR_BACKGROUND_COLOR_ID } as unknown)
      : undefined;
    if (kind === 'off') {
      this.bar.hide();
      return;
    }
    this.bar.show();
  }

  /** Click panel: diagnostics detail is available immediately (current state + probe records + config); restart and track switch require the user's choice */
  private showPanel(): void {
    // KODE-COREDISCOVER-001: the panel must show the live discovery result, not
    // the activation-time snapshot; a late bin/ landing must be picked up here.
    if (this.deps.rerediscover) {
      try {
        this.deps.rerediscover();
      } catch (error) {
        console.error('Core rediscovery failed; showing last known state', error);
      }
    }
    this.render();
    const snapshot = this.deps.snapshot();
    const kind = resolveCoreHealthLight({
      ...snapshot,
      probe: this.lastProbe,
      probeFailStreak: this.probeFailStreak
    });
    const probeLine = this.lastProbe
      ? l10nText(
          this.lastProbe.ok
            ? 'Last probe: passed ({ms}ms)'
            : 'Last probe: failed ({ms}ms)',
          { ms: this.lastProbe.latencyMs }
        )
      : l10nText('Last probe: no result yet');
    const reasonLine =
      this.lastProbe && !this.lastProbe.ok
        ? this.lastProbe.reason
          ? l10nText('Failure reason: {reason}', { reason: this.lastProbe.reason })
          : l10nText('Failure reason: probe inconclusive within budget (likely hung)')
        : '';
    const circuit = snapshot.commandCircuit;
    const circuitLine = circuit.open
      ? l10nText(
          'Command circuit: open ({streak} consecutive timeouts; new commands fall back to TS immediately)',
          { streak: circuit.timeoutStreak }
        )
      : l10nText('Command circuit: closed ({streak} consecutive timeouts)', {
          streak: circuit.timeoutStreak
        });
    const backendLine =
      snapshot.backendMode === 'ts'
        ? l10nText('backend=ts (pure TS track)')
        : snapshot.serverPathPresent
          ? l10nText('backend={mode}, serverPath configured', { mode: snapshot.backendMode })
          : l10nText('backend={mode}, serverPath missing', { mode: snapshot.backendMode });
    // Strip the icon and the "Core:" prefix for the bare status word, avoiding a duplicated "Core health: Core: ok" in the detail line
    const kindLabel = coreHealthLightFaces()[kind].text.replace(/^\$\([^)]+\)\s*Core:\s*/, '');
    const detail = [
      l10nText('Core health: {kind}', { kind: kindLabel }),
      backendLine,
      probeLine,
      ...(reasonLine ? [reasonLine] : []),
      ...(circuit.reason ? [l10nText('Failure reason: {reason}', { reason: circuit.reason })] : []),
      circuitLine,
      ...(kind === 'bypassed' ? [l10nText(CORE_RELOAD_WINDOW_HINT)] : [])
    ].join('; ');
    this.deps.showMessage(detail);
    const actions = resolveCoreHealthPanelActions(
      snapshot.backendMode,
      Boolean(this.deps.restartCore),
      Boolean(this.deps.setBackend)
    );
    if (actions.length === 0) {
      return;
    }
    void this.deps.pickAction(actions.map(coreHealthActionLabel)).then(label => {
      this.applyPanelAction(coreHealthActionFromLabel(label));
    });
  }

  /** Panel selection dispatch: restart goes through the existing command; toggle items write the config face (live track switch, no window reload) */
  private applyPanelAction(action: CoreHealthPanelAction | undefined): void {
    if (action === 'restart') {
      this.deps.restartCore?.();
      return;
    }
    if (action === 'ts' || action === 'rust' || action === 'shadow') {
      this.deps.setBackend?.(action);
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.timerHandle !== undefined) {
      this.deps.timers.clear(this.timerHandle);
      this.timerHandle = undefined;
    }
    this.commandRegistration.dispose();
    this.bar.dispose();
  }
}
