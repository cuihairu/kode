/**
 * Memory Tracing tab bridge (MEMTRACE-001): the vscode-free orchestration
 * between the memory-monitor webview and the telnet injector runner — target
 * projection from the telnet probe states, start/capture/cancel flows, and
 * the post face back to the webview. Lives outside memoryMonitorPanel.ts so
 * unit tests (and the real-machine harness) drive the exact production
 * logic without a webview.
 *
 * Availability rule (honest, per probe state): 'open' and 'connected' are
 * injectable (the engine accepts the handshake with the configured password,
 * or there is no password); 'auth-required' (port open, engine wants a
 * password, none configured) and 'auth-rejected' (configured password is
 * wrong) would fail the injection handshake, so those rows show the reason
 * and the start button stays disabled — the row never vanishes.
 */

import {
  MemTraceRunner,
  type MemTraceEvent,
  type MemTracePhase,
  type MemTraceReport,
  type MemTraceSessionRunner
} from './backend/memTraceInject';
import type { TelnetPythonSessionDeps } from './backend/telnetPythonSession';

/** A telnet registry entry the bridge projects into tracing targets */
export interface MemTraceTargetInput {
  key: string;
  label: string;
  host: string;
  port: number;
  password: string;
}

/** Projected target row the webview renders */
export interface MemTraceTargetView {
  key: string;
  label: string;
  hostPort: string;
  /** probe state text (already localized by the caller's stateText) */
  state: string;
  /** true when the injection handshake can go through */
  available: boolean;
  /** the honest reason when not available (empty when available) */
  reason: string;
}

export interface MemTraceBridgeDeps {
  getTargets(): MemTraceTargetInput[];
  /** telnet probe state for a target key (TelnetProbeState string) */
  getState(key: string): string;
  intervalSeconds(): number;
  /** Post one message to the webview */
  post(message: unknown): void;
  /** Session injection (tests swap a recording runner factory) */
  runSession?: MemTraceSessionRunner;
  sessionDeps?: TelnetPythonSessionDeps;
}

/** Outbound webview messages (the panel HTML script handles these shapes) */
export interface MemTraceTargetsMessage {
  command: 'traceTargets';
  targets: MemTraceTargetView[];
}
export interface MemTracePhaseMessage {
  command: 'tracePhase';
  phase: MemTracePhase;
  targetKey: string | null;
  detail: string;
}
export interface MemTraceResultMessage {
  command: 'traceResult';
  report: MemTraceReport;
  intervalSeconds: number;
}

export class MemTracePanelBridge {
  private readonly runner: MemTraceRunner;
  /** last projected report per posting (the webview keeps its own copy too) */
  private lastReport: MemTraceReport | null = null;

  constructor(private readonly deps: MemTraceBridgeDeps) {
    this.runner = new MemTraceRunner({
      runSession: deps.runSession,
      intervalSeconds: deps.intervalSeconds,
      onEvent: (event: MemTraceEvent) => this.onRunnerEvent(event)
    });
  }

  /** The underlying runner (real-machine harness reads phases directly) */
  getRunner(): MemTraceRunner {
    return this.runner;
  }

  private onRunnerEvent(event: MemTraceEvent): void {
    const message: MemTracePhaseMessage = {
      command: 'tracePhase',
      phase: event.phase,
      targetKey: event.targetKey,
      detail: event.detail
    };
    this.deps.post(message);
    if (event.report) {
      this.lastReport = event.report;
      const result: MemTraceResultMessage = {
        command: 'traceResult',
        report: event.report,
        intervalSeconds: this.deps.intervalSeconds()
      };
      this.deps.post(result);
    }
  }

  /** Availability gate: the injection handshake must be able to complete */
  static availabilityOf(state: string): { available: boolean; reason: string } {
    if (state === 'open' || state === 'connected') {
      return { available: true, reason: '' };
    }
    if (state === 'auth-required') {
      return { available: false, reason: '端口开但未配密码,注入握手进不去' };
    }
    if (state === 'auth-rejected') {
      return { available: false, reason: '已配密码被拒(密码不对),注入握手进不去' };
    }
    if (state === 'closed') {
      return { available: false, reason: 'telnet 端口未开' };
    }
    return { available: false, reason: '无此 telnet 目标' };
  }

  /** Project the current telnet targets into webview rows and post them */
  postTargets(): void {
    const targets: MemTraceTargetView[] = this.deps.getTargets().map(target => {
      const state = this.deps.getState(target.key);
      const availability = MemTracePanelBridge.availabilityOf(state);
      return {
        key: target.key,
        label: target.label,
        hostPort: `${target.host}:${target.port}`,
        state,
        available: availability.available,
        reason: availability.reason
      };
    });
    const message: MemTraceTargetsMessage = { command: 'traceTargets', targets };
    this.deps.post(message);
  }

  /** Start tracing on one target; returns false when refused (busy or unavailable) */
  async start(targetKey: string): Promise<boolean> {
    const target = this.deps.getTargets().find(entry => entry.key === targetKey);
    if (!target) {
      this.deps.post({ command: 'tracePhase', phase: 'idle', targetKey: null, detail: `未知目标 ${targetKey}` });
      return false;
    }
    const availability = MemTracePanelBridge.availabilityOf(this.deps.getState(target.key));
    if (!availability.available) {
      this.deps.post({
        command: 'tracePhase',
        phase: 'idle',
        targetKey: null,
        detail: `${target.label} 不可注入:${availability.reason}`
      });
      return false;
    }
    return this.runner.start(
      targetKey,
      { host: target.host, port: target.port, password: target.password || undefined },
      this.deps.sessionDeps
    );
  }

  /** Capture now (before the auto-dump timer); no-op when not tracing */
  async capture(): Promise<MemTraceReport | null> {
    const target = this.currentEndpoint();
    if (!target) {
      return null;
    }
    return this.runner.dump(target, this.deps.sessionDeps);
  }

  /** Cancel tracing without dumping */
  async cancel(): Promise<boolean> {
    const target = this.currentEndpoint();
    if (!target) {
      return false;
    }
    return this.runner.cancel(target, this.deps.sessionDeps);
  }

  /**
   * Read the engine-side is_tracing flag (honest post-stop acceptance face).
   * Probes the given target, or the runner's active one; with neither it
   * probes the first available target so the status button works while idle.
   */
  async probeState(targetKey?: string): Promise<string | null> {
    const key =
      targetKey ??
      this.runner.getTargetKey() ??
      this.deps.getTargets().find(target => MemTracePanelBridge.availabilityOf(this.deps.getState(target.key)).available)?.key ??
      null;
    if (key === null) {
      return null;
    }
    const target = this.deps.getTargets().find(entry => entry.key === key);
    if (!target) {
      return null;
    }
    return this.runner.probeState(
      { host: target.host, port: target.port, password: target.password || undefined },
      this.deps.sessionDeps
    );
  }

  /** Endpoint of the target the runner is working on (null when idle) */
  private currentEndpoint(): { host: string; port: number; password?: string } | null {
    const key = this.runner.getTargetKey();
    if (key === null) {
      return null;
    }
    const target = this.deps.getTargets().find(entry => entry.key === key);
    return target ? { host: target.host, port: target.port, password: target.password || undefined } : null;
  }

  /**
   * Post a status-line note without changing runner state (probe/status
   * reads report through the same tracePhase message face).
   */
  postPhaseNote(detail: string): void {
    const message: MemTracePhaseMessage = {
      command: 'tracePhase',
      phase: this.runner.getPhase(),
      targetKey: this.runner.getTargetKey(),
      detail
    };
    this.deps.post(message);
  }

  /** Drop the armed auto-dump timer (panel dispose); engine-side probe untouched */
  dispose(): void {
    this.runner.dispose();
  }
}
