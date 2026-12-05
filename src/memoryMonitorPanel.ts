/**
 * KBEngine process memory monitor panel (right-column webview): dynamic
 * charts of per-process memory usage over time. Data rides the shared
 * component metrics face (MEMMON-002) — the same machine UDP discovery +
 * watcher TCP pipeline Server Monitoring uses; there is no telnet session
 * and no hand-rolled sampler (the engine already samples RSS via machine
 * broadcasts; the old telnet exec face was Linux-only and died on
 * Windows). RSS comes from the machine `usedmem` bytes field, the entity
 * count from `extradata`, pool counters from watcher `objectPools/*` —
 * nothing is invented when the watcher stays silent (chips hide instead).
 * The panel only draws (canvas must not use CSS variables — var(--xx)
 * silently fails in 2D contexts, literal colors only).
 *
 * The controller/data core lives in ./memoryMonitorController (vscode-free,
 * so the real-machine harness drives the exact production logic); this
 * module re-exports it and owns the vscode shell + production wiring:
 * persistence under `.kbengine/memmon` (MEMMON-RELIA-001 ③), the config
 * reads (windowSeconds / retentionDays / leak threshold), the leak warning
 * linkage, and the webview faces added by the reliability pass — time-range
 * selector (60s/5m/15m/1h), heartbeat line (last sample + failed beats +
 * frozen tag), and the alert bar (sampling-dead red / leak yellow).
 *
 * - Buttons: one per configured component type (kbengine.memoryMonitor.
 *   defaultTargets, default baseapp+cellapp) expanded into discovered
 *   instances; a type with no live instance keeps a red-dot placeholder
 *   button; recently-seen instances stay grayed instead of vanishing;
 * - All selected-type instances accumulate in parallel: switching buttons
 *   never clears curves, only changes which window is drawn;
 * - Sample beats: fixed 500ms base beat, one scan every N beats by
 *   kbengine.memoryMonitor.sampleHz (0.5/1/2) — Hz is read fresh every
 *   beat so a config change takes effect on the next sample;
 * - Status dot: green = sample present and watcher responded, yellow =
 *   machine-only (alive, watcher silent), gray = stale (kept sticky), red =
 *   absent from the scan;
 * - Pause: stop scanning, keep curves; Clear: drop the selected curve.
 */

import * as vscode from 'vscode';
import path from 'node:path';
import {
  MemoryMonitorController,
  type LeakAlert,
  type MemoryMonitorDeps
} from './memoryMonitorController';
import { createMetricsStore } from './backend/memmonStore';
import { ComponentMetricsSource } from './backend/componentMetricsSource';
import {
  MemTracePanelBridge,
  type MemTraceTargetInput
} from './memTracePanelBridge';
import { randomNonce, toJsonForScript, webviewScriptCsp } from './webviewSecurity';
import { WEBVIEW_THEME_CSS } from './webviewTheme';
import { htmlLang, resolvePanelLocale, strings, type WebviewLocale } from './webviewStrings';

export {
  // Re-exported for the existing import surface (tests + harness); the
  // definitions live in the vscode-free controller module.
  bucketForRange,
  capacityFor,
  computeYRange,
  expandTargets,
  FROZEN_BEATS,
  HEARTBEAT_DEAD_BEATS,
  MemoryMonitorController,
  MEMORY_WINDOW_DEFAULT_SECONDS,
  MemorySampleWindow,
  PANEL_RANGES_S,
  STICKY_KEEP_MS
} from './memoryMonitorController';
export type {
  HeartbeatState,
  LeakAlert,
  MemoryMonitorDeps,
  MemoryMonitorTarget,
  MetricsSourceLike,
  MonitorDotState,
  WindowEntry,
  YRange
} from './memoryMonitorController';

export const MEMORY_MONITOR_COMMAND = 'kbengine.memoryMonitor.show';
/** Memory Tracing tab entry (MEMTRACE-001): same panel, tracing tab active */
export const MEMORY_TRACE_COMMAND = 'kbengine.memoryTrace.show';

/**
 * Telnet faces the Memory Tracing tab (MEMTRACE-001) needs from the
 * assembly layer: the probe target registry plus the interval setting read.
 * Optional — a panel built without it renders the tracing tab with an
 * honest "not wired" note instead of pretending.
 */
export interface MemoryMonitorTraceDeps {
  getTargets(): MemTraceTargetInput[];
  getState(key: string): string;
  intervalSeconds(): number;
}

/**
 * Production deps: config reads (fresh on every access — a config change
 * takes effect from the next read, mirroring the sampleHz beat contract),
 * the persistence store under <workspace>/.kbengine/memmon, and the host
 * warning linkage for leak alarms. Shared by the attached panel and the
 * background controller so both faces behave identically.
 */
function productionDeps(post: (message: unknown) => void, locale: WebviewLocale): MemoryMonitorDeps {
  const config = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('kbengine');
  return {
    resolveTargets: () => config().get<string[]>('memoryMonitor.defaultTargets', ['baseapp', 'cellapp']),
    getSampleHz: () => config().get<number>('memoryMonitor.sampleHz', 1),
    getWindowSeconds: () => config().get<number>('memoryMonitor.windowSeconds', 300),
    getRetentionDays: () => config().get<number>('memoryMonitor.retentionDays', 7),
    getLeakThresholdMbPer5Min: () =>
      config().get<number>('memoryMonitor.leakAlertMbPer5Min', 10),
    createStore: () => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      return root ? createMetricsStore(path.join(root, '.kbengine', 'memmon')) : null;
    },
    onLeakAlert: (alert: LeakAlert) => {
      if (config().get<boolean>('memoryMonitor.leakAlertShowWarning', true)) {
        void vscode.window.showWarningMessage(
          strings(locale).memoryMonitor.leakPrefix +
            `${alert.component} +${alert.mbPer5Min}MB/5min` +
            strings(locale).memoryMonitor.leakSuffix
        );
      }
    },
    post,
    createSource: () => new ComponentMetricsSource(),
    formatUnavailable: error =>
      error !== null ? error.message : strings(locale).memoryMonitor.noTargets
  };
}

// ---------------------------------------------------------------------------
// vscode shell: webview panel
// ---------------------------------------------------------------------------

interface MonitorPanelMessage {
  command: 'select' | 'pause' | 'clear' | 'refresh' | 'range' | 'traceTab' | 'traceStart' | 'traceCapture' | 'traceCancel' | 'traceProbe';
  key?: string;
  value?: boolean;
  seconds?: number;
}

export class MemoryMonitorPanel implements vscode.WebviewViewProvider {
  private panel: vscode.WebviewPanel | null = null;
  /** Memory Tracing tab bridge (MEMTRACE-001); null when built without trace deps */
  private traceBridge: MemTracePanelBridge | null = null;

  /**
   * QuickPick/command entry that should land on the tracing tab directly:
   * consumed by the next attach (renderPanelHtml renders the tab active);
   * an already-attached view gets the switch pushed directly.
   */
  private pendingTraceTab = false;
  /** The current view's webview post face (set in attach; used by showTraceTab) */
  private attachedWebview: { postMessage(message: unknown): Thenable<boolean> } | null = null;

  /**
   * @param traceDeps telnet faces for the Memory Tracing tab; omitted = the
   * tab renders an honest "not wired" note (zero tracing behavior).
   */
  constructor(private readonly traceDeps?: MemoryMonitorTraceDeps) {}

  /**
   * Land on the Memory Tracing tab: an already-attached view gets the switch
   * pushed directly (a docked view keeps its HTML — retainContextWhenHidden),
   * an unattached one consumes the flag at render time. The caller opens the
   * panel face (docked focus or floating show) itself.
   */
  markTraceTabActive(): void {
    const webview = this.attachedWebview;
    if (webview) {
      this.pendingTraceTab = false;
      void webview.postMessage({ command: 'traceInitTab' });
    } else {
      this.pendingTraceTab = true;
    }
  }
  private controller: MemoryMonitorController | null = null;
  /**
   * Auto-start background controller (memoryMonitor.autoStart =
   * `background`): samples with a no-op post so curves accumulate before
   * any webview exists. When the panel attaches it adopts this controller
   * (rebinds the post face) instead of building a fresh one, so the
   * accumulated history survives — that is the entire point of the
   * background mode. Null once disposed or when auto-start is off.
   */
  private backgroundController: MemoryMonitorController | null = null;
  /**
   * Panel-mode anti-nag flag (MEMMON-AUTO-001): set by serverControls to a
   * shared object it also hands to the auto-start wiring; the panel flips
   * `suppressed` when the user closes a panel this session auto-opened, so
   * the wiring stops auto-opening (the user has seen it and said no).
   */
  autoOpenFlag: { suppressed: boolean } | null = null;
  /** True when the currently-open panel was opened by auto-start (panel mode). */
  private openedByAutoStart = false;

  /**
   * Panel-mode open (MEMMON-AUTO-001): the auto-start wiring calls this
   * instead of the raw command so the panel can mark itself as auto-opened;
   * if the user closes it, the shared anti-nag flag is set and this
   * session stops auto-opening. A user-command open clears the marker.
   */
  openByAutoStart(): void {
    this.openedByAutoStart = true;
    this.show();
  }

  show(): void {
    this.openedByAutoStart = false;
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    this.panel = vscode.window.createWebviewPanel(
      'kbengine.memoryMonitor',
      strings(resolvePanelLocale()).memoryMonitor.title,
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    this.attach(this.panel);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = { enableScripts: true };
    this.attach(view);
  }

  /**
   * Background mode (memoryMonitor.autoStart = `background`): build the
   * silent controller once and let it sample with a no-op post face. The
   * auto-start wiring calls this when telnet first reports a live
   * component; a later panel attach adopts it via attach()'s rebind path.
   */
  ensureBackgroundController(): void {
    if (this.backgroundController !== null) {
      return;
    }
    // No webview yet: the no-op post drops outbound messages; a panel
    // attach rebinds this face to the real webview (and back on dispose).
    const controller = new MemoryMonitorController(
      productionDeps(() => {}, resolvePanelLocale())
    );
    this.backgroundController = controller;
    controller.start();
  }

  hasBackgroundController(): boolean {
    return this.backgroundController !== null;
  }

  private attach(view: vscode.WebviewView | vscode.WebviewPanel): void {
    const locale = resolvePanelLocale();
    // Background mode: adopt the already-sampling controller so the panel
    // opens onto the accumulated curves; rebind its post face from the
    // no-op to this webview. Otherwise build a fresh controller as before.
    const adopted = this.backgroundController;
    if (adopted !== null) {
      adopted.rebindPost(message => {
        void view.webview.postMessage(message);
      });
      this.controller = adopted;
    } else {
      const controller = new MemoryMonitorController(
        productionDeps(message => {
          void view.webview.postMessage(message);
        }, locale)
      );
      this.controller = controller;
    }
    const controller = this.controller as MemoryMonitorController;
    let started = false;
    // Memory Tracing tab (MEMTRACE-001): rebuild the bridge per attach so
    // its post face lands on the current view (a panel-mode close disposed
    // the previous one); the armed auto-dump timer dies with it honestly —
    // the engine-side probe keeps tracing, and the next start re-arms clean.
    if (this.traceDeps) {
      this.traceBridge?.dispose();
      this.traceBridge = new MemTracePanelBridge({
        getTargets: () => this.traceDeps!.getTargets(),
        getState: key => this.traceDeps!.getState(key),
        intervalSeconds: () => this.traceDeps!.intervalSeconds(),
        post: message => {
          void view.webview.postMessage(message);
        }
      });
    }
    const messages = view.webview.onDidReceiveMessage(message => {
      if (message?.command === 'ready' && !started) {
        started = true;
        // An adopted background controller is already sampling — calling
        // start() again would just re-post init and reset the target list,
        // so only a fresh controller needs the kick.
        if (!adopted) {
          controller.start();
        } else {
          controller.resendState();
        }
        // MEMTRACE-PANEL-002: when a command lands straight on the tracing
        // tab, the webview script posts its traceTab request during script
        // load — before this ready handshake — and the started gate below
        // dropped it, so the target select rendered empty until the user
        // toggled tabs. Post the projection once here; later traceTab clicks
        // keep re-posting through handleMessage as before.
        this.traceBridge?.postTargets();
      } else if (started) {
        this.handleMessage(controller, message as MonitorPanelMessage);
      }
    });
    const disposal = view.onDidDispose(() => {
      messages.dispose();
      disposal.dispose();
      this.traceBridge?.dispose();
      this.traceBridge = null;
      this.attachedWebview = null;
      // Panel-mode anti-nag (MEMMON-AUTO-001): a panel the session
      // auto-opened and the user closed = "stop opening it". The docked
      // webview view (resolveWebviewView face) never fires dispose on tab
      // switches, only on real removal, so this is a genuine close.
      if (this.openedByAutoStart) {
        this.openedByAutoStart = false;
        if (this.autoOpenFlag !== null) {
          this.autoOpenFlag.suppressed = true;
        }
      }
      if (adopted) {
        // Background mode keeps sampling after the panel goes away — only
        // switch the post face back to the no-op, never dispose.
        adopted.rebindPost(() => {});
        this.controller = null;
      } else {
        controller.dispose();
        if (this.controller === controller) {
          this.controller = null;
        }
      }
      if (this.panel === view) {
        this.panel = null;
      }
    });
    this.attachedWebview = view.webview;
    const initialTraceTab = this.pendingTraceTab;
    this.pendingTraceTab = false;
    view.webview.html = renderPanelHtml(locale, this.traceDeps !== undefined, initialTraceTab);
  }

  dispose(): void {
    this.controller?.dispose();
    this.controller = null;
    this.backgroundController?.dispose();
    this.backgroundController = null;
    this.panel?.dispose();
    this.panel = null;
  }

  private handleMessage(controller: MemoryMonitorController, message: MonitorPanelMessage | null): void {
    if (!message) {
      return;
    }
    if (message.command === 'select' && message.key) {
      controller.select(message.key);
      return;
    }
    if (message.command === 'pause') {
      controller.setPaused(message.value === true);
      return;
    }
    if (message.command === 'clear') {
      controller.clearWindow();
      return;
    }
    if (message.command === 'range' && typeof message.seconds === 'number') {
      controller.setRange(message.seconds);
      return;
    }
    if (message.command === 'refresh') {
      controller.refreshOnce();
      return;
    }
    // Memory Tracing tab flows (MEMTRACE-001): the bridge is null when the
    // panel was built without trace deps — the webview's honest "not wired"
    // note covers that face, nothing to answer here.
    if (message.command === 'traceTab') {
      this.traceBridge?.postTargets();
      return;
    }
    if (message.command === 'traceStart' && message.key) {
      void this.traceBridge?.start(message.key);
      return;
    }
    if (message.command === 'traceCapture') {
      void this.traceBridge?.capture();
      return;
    }
    if (message.command === 'traceCancel') {
      void this.traceBridge?.cancel();
      return;
    }
    if (message.command === 'traceProbe') {
      const bridge = this.traceBridge;
      if (!bridge) {
        return;
      }
      void bridge
        .probeState(message.key)
        .then(value => {
          bridge.postPhaseNote(
            `引擎侧 tracemalloc.is_tracing() = ${value ?? '读取失败(会话未建立)'}`
          );
        })
        .catch(() => {
          bridge.postPhaseNote('引擎侧 tracemalloc.is_tracing() = 读取失败(会话未建立)');
        });
    }
  }
}

// ---------------------------------------------------------------------------
// Panel HTML (prototype panel.html port: layout/colors/curves match the
// prototype; wording goes through strings(locale); shell uses WEBVIEW_THEME_CSS
// tokens, canvas uses literal colors)
// ---------------------------------------------------------------------------

function renderPanelHtml(locale: WebviewLocale, traceWired = false, traceInitialTab = false): string {
  const nonce = randomNonce();
  const t = strings(locale).memoryMonitor;
  // Script-side strings only; every other label is inlined directly in HTML.
  // Scalar parts only — toJsonForScript is JSON, function members would drop.
  const ui = {
    deltaLabel: t.deltaLabel,
    pause: t.pause,
    resume: t.resume,
    statusConnected: t.statusConnected,
    statusMachineOnly: t.statusMachineOnly,
    statusNoProcess: t.statusNoProcess,
    statusStale: t.statusStale,
    poolsUnavailable: t.poolsUnavailable,
    rangeLabel: t.rangeLabel,
    lastSample: t.lastSample,
    noSampleYet: t.noSampleYet,
    failedBeatUnit: t.failedBeatUnit,
    frozenTag: t.frozenTag,
    samplingDead: t.samplingDead,
    leakPrefix: t.leakPrefix,
    leakSuffix: t.leakSuffix,
    // Memory Tracing tab (MEMTRACE-001)
    tabMonitor: t.tabMonitor,
    tabTrace: t.tabTrace,
    traceBoundaryNote: t.traceBoundaryNote,
    traceTargetLabel: t.traceTargetLabel,
    traceStart: t.traceStart,
    traceCapture: t.traceCapture,
    traceCancel: t.traceCancel,
    traceProbe: t.traceProbe,
    traceIdle: t.traceIdle,
    traceNoTargets: t.traceNoTargets,
    traceNotWired: t.traceNotWired,
    traceEmpty: t.traceEmpty,
    traceColWhere: t.traceColWhere,
    traceColSize: t.traceColSize,
    traceColCount: t.traceColCount,
    traceStartedPrefix: t.traceStartedPrefix,
    traceWired,
    traceInitialTab
  };
  return `<!DOCTYPE html>
<html lang="${htmlLang(locale)}">
<head>
<meta charset="UTF-8" />
<!-- Minimal CSP: inline script only honors this render's nonce, blocking every outbound source -->
<meta http-equiv="Content-Security-Policy" content="${webviewScriptCsp(nonce)}" />
<style>
  ${WEBVIEW_THEME_CSS}
  body { padding: 12px; height: 100vh; overflow: hidden; display: flex; flex-direction: column; }
  /* Top: component button bar (prototype .topbar) */
  .topbar {
    display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
    background: var(--kode-surface); border: 1px solid var(--kode-border);
    border-radius: 6px; padding: 8px 12px; margin-bottom: 12px; flex: none;
  }
  .topbar .title { font-weight: 600; color: var(--kode-fg); }
  #compButtons { flex-basis: 100%; display: flex; flex-wrap: wrap; gap: 4px; }
  .comp-btn {
    padding: 3px 10px; border-radius: 4px; border: 1px solid var(--kode-border);
    background: var(--kode-bg); color: var(--kode-fg); cursor: pointer; font-size: 12px;
    transition: all .15s;
  }
  .comp-btn:hover { background: var(--kode-surface-2); }
  .comp-btn.active { background: var(--kode-accent); border-color: var(--kode-accent); color: #fff; }
  .comp-btn .dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 5px; vertical-align: middle; }
  /* Canvas-side literals share the VS Code color family */
  .dot-ok { background: #4ec9b0; }
  .dot-warn { background: #cca700; }
  .dot-err { background: #f14c4c; }
  .dot-stale { background: #808080; opacity: .55; }
  .paused-badge {
    display: none; padding: 2px 8px; border-radius: 4px;
    background: #cca700; color: #000; font-size: 11px; font-weight: 600;
  }
  /* Alert bar (MEMMON-RELIA-001 ④⑤): red = sampling dead, yellow = leak/frozen */
  .alert-bar {
    display: none; padding: 6px 12px; border-radius: 6px; margin-bottom: 12px;
    font-size: 12px; font-weight: 600; flex: none;
  }
  .alert-bar.alert-dead { display: block; background: rgba(241,76,76,.16); border: 1px solid #f14c4c; color: #f14c4c; }
  .alert-bar.alert-leak { display: block; background: rgba(204,167,0,.16); border: 1px solid #cca700; color: #cca700; }
  .alert-bar.alert-frozen { display: block; background: rgba(204,167,0,.10); border: 1px dashed #cca700; color: #cca700; font-weight: 400; }
  /* Number cards (prototype .cards) */
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 105px), 1fr)); gap: 10px; margin-bottom: 12px; flex: none; }
  .card {
    background: var(--kode-surface); border: 1px solid var(--kode-border);
    border-radius: 6px; padding: 12px 14px; position: relative; overflow: hidden;
  }
  .card .label { color: var(--kode-fg-3); font-size: 11px; margin-bottom: 6px; letter-spacing: .3px; }
  .card .value { font-size: 22px; font-weight: 600; color: var(--kode-fg); font-variant-numeric: tabular-nums; }
  .card .unit { font-size: 12px; color: var(--kode-fg-3); margin-left: 3px; }
  .card .delta { font-size: 11px; margin-top: 4px; }
  .delta-up { color: #f14c4c; }
  .delta-down { color: #4ec9b0; }
  .delta-flat { color: var(--kode-fg-3); }
  /* Chart area (prototype .chart-area) */
  .chart-area {
    background: var(--kode-surface); border: 1px solid var(--kode-border);
    border-radius: 6px; padding: 14px 16px; flex: 1; min-height: 0;
    display: flex; flex-direction: column;
  }
  .chart-header { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; margin-bottom: 8px; }
  .chart-header .label { color: var(--kode-fg); font-weight: 600; font-size: 13px; }
  .chart-header .legend { display: flex; gap: 14px; margin-left: auto; }
  .legend-item { display: flex; align-items: center; gap: 5px; font-size: 11px; color: var(--kode-fg-3); }
  .legend-swatch { width: 14px; height: 3px; border-radius: 2px; }
  .range-btn {
    padding: 1px 8px; border-radius: 4px; border: 1px solid var(--kode-border);
    background: var(--kode-bg); color: var(--kode-fg-3); cursor: pointer; font-size: 11px;
  }
  .range-btn.active { background: var(--kode-accent); border-color: var(--kode-accent); color: #fff; }
  .canvas-wrap { flex: 1; min-height: 0; position: relative; }
  canvas { width: 100%; height: 100%; display: block; }
  .chart-empty {
    position: absolute; inset: 0; display: none; align-items: center; justify-content: center;
    color: var(--kode-fg-3); font-size: 12px;
  }
  .chart-frozen {
    position: absolute; inset: 0; display: none; align-items: center; justify-content: center;
    color: #cca700; font-size: 13px; background: rgba(204,167,0,.06); pointer-events: none;
  }
  /* Bottom: object pool counters (watcher face) */
  .counters {
    background: var(--kode-surface); border: 1px solid var(--kode-border);
    border-radius: 6px; padding: 12px 16px; margin-top: 12px; flex: none;
  }
  .counters .label { color: var(--kode-fg); font-weight: 600; margin-bottom: 8px; font-size: 12px; }
  .counter-row { display: flex; flex-wrap: wrap; gap: 8px; }
  .counter-chip {
    display: inline-flex; align-items: center; gap: 6px;
    background: var(--kode-bg); border: 1px solid var(--kode-border);
    border-radius: 4px; padding: 5px 10px; font-size: 12px;
  }
  .counter-chip .name { color: var(--kode-fg-3); }
  .counter-chip .num { color: var(--kode-fg); font-weight: 600; font-variant-numeric: tabular-nums; }
  .counters .unavailable { color: var(--kode-fg-3); font-size: 12px; }
  /* Memory Tracing tab (MEMTRACE-001): tab strip + trace controls + results table */
  .tab-strip { display: flex; gap: 4px; margin-bottom: 12px; flex: none; }
  .tab-btn {
    padding: 4px 12px; border-radius: 4px 4px 0 0; border: 1px solid var(--kode-border);
    border-bottom: none; background: var(--kode-bg); color: var(--kode-fg-3);
    cursor: pointer; font-size: 12px;
  }
  .tab-btn.active { background: var(--kode-surface); color: var(--kode-fg); font-weight: 600; }
  .trace-note {
    background: var(--kode-surface); border: 1px dashed var(--kode-border);
    border-radius: 6px; padding: 8px 12px; margin-bottom: 12px; flex: none;
    color: var(--kode-fg-3); font-size: 12px;
  }
  .trace-controls {
    background: var(--kode-surface); border: 1px solid var(--kode-border);
    border-radius: 6px; padding: 12px 14px; margin-bottom: 12px; flex: none;
    display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
  }
  .trace-controls select {
    background: var(--kode-bg); color: var(--kode-fg); border: 1px solid var(--kode-border);
    border-radius: 4px; padding: 4px 8px; font-size: 12px; max-width: 260px;
  }
  .trace-status { color: var(--kode-fg-3); font-size: 12px; flex-basis: 100%; min-height: 1em; }
  .trace-table-wrap {
    background: var(--kode-surface); border: 1px solid var(--kode-border);
    border-radius: 6px; padding: 12px 14px; flex: 1; min-height: 0; overflow: auto;
  }
  .trace-table-wrap .label { color: var(--kode-fg); font-weight: 600; margin-bottom: 8px; font-size: 12px; }
  .trace-table { width: 100%; border-collapse: collapse; font-size: 12px; }
  .trace-table th {
    text-align: left; color: var(--kode-fg-3); font-weight: 600;
    border-bottom: 1px solid var(--kode-border); padding: 4px 8px;
  }
  .trace-table td { padding: 4px 8px; border-bottom: 1px solid var(--kode-border); }
  .trace-table td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .trace-empty { color: var(--kode-fg-3); font-size: 12px; padding: 8px; }
  @media (max-width: 480px), (max-height: 480px) {
    body { height: auto; min-height: 100vh; overflow: auto; padding: 8px; }
    .chart-area { min-height: 180px; padding: 8px; }
    .chart-header .legend { flex-wrap: wrap; gap: 6px 10px; margin-left: 0; }
    .card { padding: 8px; }
    .card .value { font-size: 18px; }
  }
</style>
</head>
<body>
<div class="tab-strip">
  <button class="tab-btn active" id="tabMonitor">${t.tabMonitor}</button>
  <button class="tab-btn" id="tabTrace">${t.tabTrace}</button>
</div>
<div id="monitorView">
<div class="topbar">
  <span class="title">${t.title}</span>
  <span id="compButtons"></span>
  <span class="paused-badge" id="pausedBadge">${t.pausedBadge}</span>
  <button class="comp-btn" id="pauseBtn">${t.pause}</button>
  <button class="comp-btn" id="clearBtn">${t.clear}</button>
  <span class="muted" id="heartbeatLine" style="color:var(--kode-fg-3);font-size:11px"></span>
  <span class="muted" id="noTargets" style="display:none;color:var(--kode-fg-3);font-size:11px;max-width:420px"></span>
</div>
<div class="alert-bar" id="alertBar"></div>
<div class="cards">
  <div class="card">
    <div class="label">${t.cardRss}</div>
    <div class="value" id="cardRss">-<span class="unit">MB</span></div>
    <div class="delta delta-flat" id="cardRssDelta"></div>
  </div>
  <div class="card">
    <div class="label">${t.cardPeak}</div>
    <div class="value" id="cardPeak">-<span class="unit">MB</span></div>
    <div class="delta delta-flat">${t.cardPeakHint}</div>
  </div>
  <div class="card">
    <div class="label">${t.cardEntities}</div>
    <div class="value" id="cardEnt">-</div>
    <div class="delta delta-flat" id="cardEntDelta"></div>
  </div>
  <div class="card">
    <div class="label">${t.cardHz}</div>
    <div class="value" id="cardHz">1.0<span class="unit">Hz</span></div>
    <div class="delta delta-flat">machine</div>
  </div>
</div>
<div class="chart-area">
  <div class="chart-header">
    <span class="label" id="chartTitle">${t.chartTitle(300)}</span>
    <span id="rangeButtons"></span>
    <div class="legend">
      <div class="legend-item"><span class="legend-swatch" style="background:#4ec9b0"></span>${t.legendRss}</div>
      <div class="legend-item"><span class="legend-swatch" style="background:#c586c0"></span>${t.legendEntities}</div>
      <div class="legend-item"><span class="legend-swatch" style="background:#808080"></span>${t.legendPeak}</div>
    </div>
  </div>
  <div class="canvas-wrap">
    <canvas id="chart"></canvas>
    <div class="chart-empty" id="chartEmpty">${t.emptyChart}</div>
    <div class="chart-frozen" id="chartFrozen">${t.frozenTag}</div>
  </div>
</div>
<div class="counters">
  <div class="label">${t.poolsTitle}</div>
  <div class="counter-row" id="counters"></div>
</div>
</div>
<div id="traceView" style="display:none">
  <div class="trace-note">${t.traceBoundaryNote}</div>
  <div class="trace-controls">
    <span class="muted" style="color:var(--kode-fg-3);font-size:12px">${t.traceTargetLabel}</span>
    <select id="traceTarget"></select>
    <button class="comp-btn" id="traceStartBtn">${t.traceStart}</button>
    <button class="comp-btn" id="traceCaptureBtn">${t.traceCapture}</button>
    <button class="comp-btn" id="traceCancelBtn">${t.traceCancel}</button>
    <button class="comp-btn" id="traceProbeBtn">${t.traceProbe}</button>
    <div class="trace-status" id="traceStatus"></div>
  </div>
  <div class="trace-table-wrap">
    <div class="label">${t.tabTrace} · top 50</div>
    <table class="trace-table" id="traceTable" style="display:none">
      <thead><tr><th>${t.traceColWhere}</th><th style="text-align:right">${t.traceColSize}</th><th style="text-align:right">${t.traceColCount}</th></tr></thead>
      <tbody id="traceRows"></tbody>
    </table>
    <div class="trace-empty" id="traceEmpty">${t.traceEmpty}</div>
  </div>
</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const ui = ${toJsonForScript(ui)};
  const canvas = document.getElementById('chart');
  const ctx = canvas.getContext('2d');
  const emptyEl = document.getElementById('chartEmpty');
  const frozenEl = document.getElementById('chartFrozen');
  let paused = false;
  // Data window (extension-side aggregation, bucketed by the selected range;
  // panel only draws)
  let rssKb = [], ent = [];
  let rssRange = null, entRange = null;
  let dotStates = {};
  let lastTargets = [], lastSelected = null;
  let currentRangeS = 300, currentBucketS = 5;
  let deadState = false, frozenState = false;
  let leakState = null;
  // Memory Tracing tab state (MEMTRACE-001)
  let traceTargets = [];
  let tracePhaseBusy = false;
  let traceHasReport = false;

  const RANGE_LABELS = { 60: '60s', 300: '5m', 900: '15m', 3600: '1h' };
  const RANGE_CHOICES = [60, 300, 900, 3600];

  function switchTab(showTrace) {
    document.getElementById('monitorView').style.display = showTrace ? 'none' : 'block';
    document.getElementById('traceView').style.display = showTrace ? 'block' : 'none';
    document.getElementById('tabMonitor').classList.toggle('active', !showTrace);
    document.getElementById('tabTrace').classList.toggle('active', showTrace);
    if (!showTrace) return;
    if (!ui.traceWired) {
      // Panel built without telnet faces: honest note, controls stay dead
      document.getElementById('traceStatus').textContent = ui.traceNotWired;
      document.getElementById('traceStartBtn').disabled = true;
      return;
    }
    vscode.postMessage({ command: 'traceTab', value: true });
  }

  function fmtBytes(v) {
    const abs = Math.abs(v);
    if (abs >= 1048576) return (v / 1048576).toFixed(2) + ' MB';
    if (abs >= 1024) return (v / 1024).toFixed(1) + ' KB';
    return v + ' B';
  }

  function renderTraceTargets(targets) {
    traceTargets = targets || [];
    const select = document.getElementById('traceTarget');
    select.innerHTML = '';
    if (traceTargets.length === 0) {
      const opt = document.createElement('option');
      opt.textContent = ui.traceNoTargets;
      select.appendChild(opt);
      document.getElementById('traceStartBtn').disabled = true;
      return;
    }
    for (const target of traceTargets) {
      const opt = document.createElement('option');
      opt.value = target.key;
      opt.textContent = target.label + ' (' + target.hostPort + ') · ' + target.state;
      if (!target.available) opt.textContent += ' — ' + target.reason;
      opt.disabled = !target.available;
      select.appendChild(opt);
    }
    document.getElementById('traceStartBtn').disabled = false;
  }

  function setTraceButtons(phase) {
    // tracing phase = armed auto-dump running: capture/cancel enabled, start disabled
    const tracing = phase === 'tracing';
    document.getElementById('traceStartBtn').disabled = tracing ||
      !traceTargets.some(t => t.available);
    document.getElementById('traceCaptureBtn').disabled = !tracing;
    document.getElementById('traceCancelBtn').disabled = !tracing;
  }

  function renderTracePhase(message) {
    const el = document.getElementById('traceStatus');
    el.textContent = message.detail || ui.traceIdle;
    tracePhaseBusy = message.phase === 'starting' || message.phase === 'dumping';
    setTraceButtons(message.phase);
  }

  function renderTraceTable(report) {
    traceHasReport = true;
    const tbody = document.getElementById('traceRows');
    tbody.innerHTML = '';
    const rows = report.rows || [];
    document.getElementById('traceTable').style.display = rows.length > 0 ? 'table' : 'none';
    document.getElementById('traceEmpty').style.display = rows.length > 0 ? 'none' : 'block';
    for (const row of rows) {
      const tr = document.createElement('tr');
      const where = document.createElement('td');
      // where comes from engine-reported file paths — textContent only, never innerHTML
      where.textContent = row.where;
      where.title = row.where;
      const size = document.createElement('td');
      size.className = 'num';
      size.textContent = (row.size >= 0 ? '+' : '') + fmtBytes(row.size);
      const count = document.createElement('td');
      count.className = 'num';
      count.textContent = (row.count >= 0 ? '+' : '') + String(row.count);
      tr.appendChild(where);
      tr.appendChild(size);
      tr.appendChild(count);
      tbody.appendChild(tr);
    }
  }

  document.getElementById('tabMonitor').addEventListener('click', () => switchTab(false));
  document.getElementById('tabTrace').addEventListener('click', () => switchTab(true));
  document.getElementById('traceStartBtn').addEventListener('click', () => {
    const key = document.getElementById('traceTarget').value;
    if (key) vscode.postMessage({ command: 'traceStart', key });
  });
  document.getElementById('traceCaptureBtn').addEventListener('click', () => {
    vscode.postMessage({ command: 'traceCapture' });
  });
  document.getElementById('traceCancelBtn').addEventListener('click', () => {
    vscode.postMessage({ command: 'traceCancel' });
  });
  document.getElementById('traceProbeBtn').addEventListener('click', () => {
    vscode.postMessage({ command: 'traceProbe' });
  });

  function resize() {
    const r = canvas.parentElement.getBoundingClientRect();
    canvas.width = r.width * devicePixelRatio;
    canvas.height = r.height * devicePixelRatio;
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    draw();
  }

  function fmtKb(v) { return v >= 1048576 ? (v / 1048576).toFixed(2) : Math.round(v / 1024); }
  function fmtKbUnit(v) { return v >= 1048576 ? 'GB' : 'MB'; }

  function draw() {
    const W = canvas.width / devicePixelRatio;
    const H = canvas.height / devicePixelRatio;
    ctx.clearRect(0, 0, W, H);
    if (rssKb.length === 0 || !rssRange) {
      emptyEl.style.display = 'flex';
      return;
    }
    emptyEl.style.display = 'none';
    const pad = { l: 48, r: 44, t: 10, b: 24 };
    const cw = W - pad.l - pad.r, ch = H - pad.t - pad.b;
    // Grid + left-axis ticks (tick values come from extension-side computeYRange tidy steps)
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    ctx.font = '10px sans-serif';
    const r0 = rssRange;
    const ticks = [];
    for (let v = r0.lo; v <= r0.hi + r0.step * 0.001; v += r0.step) ticks.push(v);
    const nT = Math.max(1, ticks.length - 1);
    for (let i = 0; i < ticks.length; i++) {
      const y = pad.t + ch * i / nT;
      ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y); ctx.stroke();
      ctx.fillStyle = 'rgba(255,255,255,0.4)';
      ctx.textAlign = 'right';
      ctx.fillText(fmtKb(ticks[nT - i]) + fmtKbUnit(ticks[nT - i]), pad.l - 6, y + 3);
    }
    for (let i = 0; i <= 6; i++) {
      const x = pad.l + cw * i / 6;
      ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, H - pad.b); ctx.stroke();
    }
    const lo = r0.lo, hi = r0.hi;
    const n = rssKb.length;
    const xOf = i => pad.l + cw * (n > 1 ? i / (n - 1) : 0);
    const yOf = v => pad.t + ch * (1 - (v - lo) / (hi - lo || 1));
    // Window peak line (max of the drawn RSS window, gray dashed)
    const peak = Math.max(...rssKb);
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(pad.l, yOf(peak)); ctx.lineTo(W - pad.r, yOf(peak)); ctx.stroke();
    ctx.setLineDash([]);
    // RSS line + gradient fill (canvas literal #4ec9b0)
    ctx.beginPath();
    rssKb.forEach((v, i) => i === 0 ? ctx.moveTo(xOf(i), yOf(v)) : ctx.lineTo(xOf(i), yOf(v)));
    ctx.strokeStyle = '#4ec9b0';
    ctx.lineWidth = 2; ctx.stroke();
    ctx.lineTo(xOf(n - 1), H - pad.b); ctx.lineTo(xOf(0), H - pad.b); ctx.closePath();
    const grad = ctx.createLinearGradient(0, pad.t, 0, H - pad.b);
    grad.addColorStop(0, 'rgba(78,201,176,0.25)');
    grad.addColorStop(1, 'rgba(78,201,176,0)');
    ctx.fillStyle = grad; ctx.fill();
    // Entities (right axis, purple dashed #c586c0; range from extension side)
    if (entRange && ent.length > 0) {
      const e0 = entRange;
      const yEnt = v => pad.t + ch * (1 - (v - e0.lo) / (e0.hi - e0.lo || 1));
      ctx.fillStyle = 'rgba(197,134,192,0.75)';
      ctx.textAlign = 'left';
      ctx.fillText(String(Math.round(e0.hi)), W - pad.r + 6, pad.t + 3);
      ctx.fillText(String(Math.round((e0.hi + e0.lo) / 2)), W - pad.r + 6, pad.t + ch / 2 + 3);
      ctx.fillText(String(Math.round(e0.lo)), W - pad.r + 6, pad.t + ch + 3);
      ctx.beginPath();
      ent.forEach((v, i) => i === 0 ? ctx.moveTo(xOf(i), yEnt(v)) : ctx.lineTo(xOf(i), yEnt(v)));
      ctx.strokeStyle = '#c586c0';
      ctx.lineWidth = 2; ctx.setLineDash([5, 3]); ctx.stroke(); ctx.setLineDash([]);
      ctx.beginPath(); ctx.arc(xOf(n - 1), yEnt(ent[n - 1]), 2.5, 0, Math.PI * 2);
      ctx.fillStyle = '#c586c0'; ctx.fill();
    }
    // Latest point (cyan)
    ctx.beginPath(); ctx.arc(xOf(n - 1), yOf(rssKb[n - 1]), 3, 0, Math.PI * 2);
    ctx.fillStyle = '#4ec9b0'; ctx.fill();
  }

  function renderCards() {
    if (rssKb.length === 0) {
      return;
    }
    const last = rssKb[rssKb.length - 1];
    const prev = rssKb.length > 1 ? rssKb[rssKb.length - 2] : last;
    const dRss = last - prev;
    document.getElementById('cardRss').innerHTML =
      fmtKb(last) + '<span class="unit">' + fmtKbUnit(last) + '</span>';
    const dRssEl = document.getElementById('cardRssDelta');
    const mb = Math.round(dRss / 1024 * 10) / 10;
    dRssEl.textContent = ui.deltaLabel + ': ' + (dRss >= 0 ? '+' : '') + mb + 'MB';
    dRssEl.className = 'delta ' + (dRss > 512 ? 'delta-up' : dRss < -512 ? 'delta-down' : 'delta-flat');
    const peak = Math.max(...rssKb);
    document.getElementById('cardPeak').innerHTML =
      fmtKb(peak) + '<span class="unit">' + fmtKbUnit(peak) + '</span>';
    const lastEnt = ent[ent.length - 1];
    const prevEnt = ent.length > 1 ? ent[ent.length - 2] : lastEnt;
    const dEnt = lastEnt - prevEnt;
    document.getElementById('cardEnt').textContent = String(lastEnt);
    const dEntEl = document.getElementById('cardEntDelta');
    dEntEl.textContent = ui.deltaLabel + ': ' + (dEnt >= 0 ? '+' : '') + dEnt;
    dEntEl.className = 'delta ' + (dEnt > 0 ? 'delta-up' : dEnt < 0 ? 'delta-down' : 'delta-flat');
  }

  function renderCounters(message) {
    const row = document.getElementById('counters');
    row.innerHTML = '';
    if (!message.available) {
      const note = document.createElement('span');
      note.className = 'unavailable';
      note.textContent = ui.poolsUnavailable;
      row.appendChild(note);
      return;
    }
    for (const entry of message.counters || []) {
      const chip = document.createElement('span');
      chip.className = 'counter-chip';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = entry.type;
      const num = document.createElement('span');
      num.className = 'num';
      num.textContent = entry.size + ' / ' + fmtKb(entry.memoryBytes) + fmtKbUnit(entry.memoryBytes);
      chip.appendChild(name);
      chip.appendChild(num);
      row.appendChild(chip);
    }
  }

  function renderButtons(targets, selected) {
    // init carries the full set; status only refreshes dots, targets/selection stay cached
    if (targets) lastTargets = targets;
    if (selected !== undefined && selected !== null) lastSelected = selected;
    const holder = document.getElementById('compButtons');
    holder.innerHTML = '';
    document.getElementById('noTargets').style.display = lastTargets.length === 0 ? 'inline' : 'none';
    for (const target of lastTargets) {
      const btn = document.createElement('button');
      btn.className = 'comp-btn' + (target.key === lastSelected ? ' active' : '');
      btn.dataset.key = target.key;
      const dot = document.createElement('span');
      const state = dotStates[target.key] || 'err';
      dot.className = 'dot dot-' + state;
      dot.title = state === 'ok' ? ui.statusConnected
        : state === 'warn' ? ui.statusMachineOnly
        : state === 'stale' ? ui.statusStale
        : ui.statusNoProcess;
      btn.appendChild(dot);
      btn.appendChild(document.createTextNode(target.label));
      btn.addEventListener('click', () => {
        vscode.postMessage({ command: 'select', key: target.key });
      });
      holder.appendChild(btn);
    }
  }

  function renderRangeButtons(activeS) {
    currentRangeS = activeS;
    const holder = document.getElementById('rangeButtons');
    holder.innerHTML = '';
    for (const seconds of RANGE_CHOICES) {
      const btn = document.createElement('button');
      btn.className = 'range-btn' + (seconds === currentRangeS ? ' active' : '');
      btn.textContent = RANGE_LABELS[seconds] || String(seconds) + 's';
      btn.addEventListener('click', () => {
        vscode.postMessage({ command: 'range', seconds });
      });
      holder.appendChild(btn);
      holder.appendChild(document.createTextNode(' '));
    }
  }

  function renderChartTitle() {
    const label = RANGE_LABELS[currentRangeS] || String(currentRangeS) + 's';
    document.getElementById('chartTitle').textContent =
      ui.rangeLabel + ': ' + label + ' / ' + currentBucketS + 's';
  }

  function setUnavailable(reason) {
    const el = document.getElementById('noTargets');
    if (reason) {
      el.textContent = reason;
      el.style.display = 'inline';
    } else {
      el.style.display = 'none';
    }
  }

  function renderHeartbeat(message) {
    const line = document.getElementById('heartbeatLine');
    const time = message.lastSampleAt
      ? new Date(message.lastSampleAt * 1000).toLocaleTimeString()
      : ui.noSampleYet;
    let text = ui.lastSample + ' ' + time;
    if (message.failedBeats > 0) {
      text += ' · ' + message.failedBeats + ' ' + ui.failedBeatUnit;
    }
    if (message.frozen) {
      text += ' · ' + ui.frozenTag;
    }
    line.textContent = text;
    deadState = message.dead === true;
    frozenState = message.frozen === true;
    frozenEl.style.display = frozenState && !deadState ? 'flex' : 'none';
    renderAlertBar();
  }

  function renderAlertBar() {
    const bar = document.getElementById('alertBar');
    // Priority: sampling dead (red) > leak (yellow) > data frozen (dashed).
    if (deadState) {
      bar.className = 'alert-bar alert-dead';
      bar.textContent = ui.samplingDead;
    } else if (leakState) {
      bar.className = 'alert-bar alert-leak';
      bar.textContent = ui.leakPrefix + leakState.component + ' +' + leakState.mbPer5Min + 'MB/5min' + ui.leakSuffix;
    } else if (frozenState) {
      bar.className = 'alert-bar alert-frozen';
      bar.textContent = ui.frozenTag;
    } else {
      bar.className = 'alert-bar';
      bar.textContent = '';
    }
  }

  function setPausedUi(value) {
    paused = value;
    document.getElementById('pauseBtn').textContent = paused ? ui.resume : ui.pause;
    document.getElementById('pausedBadge').style.display = paused ? 'inline-block' : 'none';
  }

  document.getElementById('pauseBtn').addEventListener('click', () => {
    vscode.postMessage({ command: 'pause', value: !paused });
  });
  document.getElementById('clearBtn').addEventListener('click', () => {
    vscode.postMessage({ command: 'clear' });
  });
  window.addEventListener('resize', resize);
  window.addEventListener('message', event => {
    const message = event.data;
    if (message.command === 'init') {
      setPausedUi(message.paused === true);
      renderButtons(message.targets || [], message.selected);
      setUnavailable(message.unavailable || null);
      if (typeof message.hz === 'number') {
        document.getElementById('cardHz').innerHTML =
          message.hz.toFixed(1) + '<span class="unit">Hz</span>';
      }
      if (typeof message.rangeS === 'number') {
        renderRangeButtons(message.rangeS);
        renderChartTitle();
      }
      return;
    }
    if (message.command === 'unavailable') {
      setUnavailable(message.reason || null);
      return;
    }
    if (message.command === 'clear') {
      rssKb = []; ent = [];
      draw();
      return;
    }
    if (message.command === 'window') {
      rssKb = message.rssKb || [];
      ent = message.entities || [];
      rssRange = message.rssRange || null;
      entRange = message.entRange || null;
      if (typeof message.bucketS === 'number') {
        currentBucketS = message.bucketS;
        renderChartTitle();
      }
      renderCards();
      draw();
      return;
    }
    if (message.command === 'pools') {
      renderCounters(message);
      return;
    }
    if (message.command === 'heartbeat') {
      renderHeartbeat(message);
      return;
    }
    if (message.command === 'leak') {
      leakState = message.active ? { component: message.component, mbPer5Min: message.mbPer5Min } : null;
      renderAlertBar();
      return;
    }
    if (message.command === 'status') {
      dotStates = message.states || {};
      renderButtons();
      return;
    }
    if (message.command === 'traceTargets') {
      renderTraceTargets(message.targets);
      return;
    }
    if (message.command === 'tracePhase') {
      renderTracePhase(message);
      return;
    }
    if (message.command === 'traceResult') {
      renderTraceTable(message.report);
      renderTracePhase({ phase: 'idle', detail: ui.traceStartedPrefix + (message.report.rows || []).length });
      return;
    }
    if (message.command === 'traceInitTab') {
      switchTab(true);
      return;
    }
  });
  resize();
  if (ui.traceWired && ui.traceInitialTab) {
    switchTab(true);
  }
  vscode.postMessage({ command: 'ready' });
</script>
</body>
</html>`;
}
