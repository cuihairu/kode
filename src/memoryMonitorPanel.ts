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
 * - Buttons: one per configured component type (kbengine.memoryMonitor.
 *   defaultTargets, default baseapp+cellapp) expanded into discovered
 *   instances (fullName cellapp1/baseapp1...); a type with no live
 *   instance keeps a red-dot placeholder button;
 * - All selected-type instances accumulate in parallel: switching buttons
 *   never clears curves, only changes which window is drawn;
 * - Sample beats: fixed 500ms base beat, one scan every N beats by
 *   kbengine.memoryMonitor.sampleHz (0.5/1/2) — Hz is read fresh every
 *   beat so a config change takes effect on the next sample;
 * - Status dot: green = sample present and watcher responded, yellow =
 *   machine-only (alive, watcher silent), red = absent from the scan;
 * - Pause: stop scanning, keep curves; Clear: drop the selected curve.
 */

import * as vscode from 'vscode';
import {
  ComponentMetricsSource,
  ComponentSample,
  ComponentScan
} from './backend/componentMetricsSource';
import { randomNonce, toJsonForScript, webviewScriptCsp } from './webviewSecurity';
import { WEBVIEW_THEME_CSS } from './webviewTheme';
import { htmlLang, resolvePanelLocale, strings, type WebviewLocale } from './webviewStrings';

export const MEMORY_MONITOR_COMMAND = 'kbengine.memoryMonitor.show';

/** One top-bar button (= one discovered instance of a configured type; absent type = placeholder row) */
export interface MemoryMonitorTarget {
  /** Draw key: instance fullName (cellapp1) or `<type>#down` placeholder */
  key: string;
  /** Configured component type name (cellapp/baseapp/...) */
  component: string;
  /** Button label (instance fullName, or the type name when absent) */
  label: string;
}

/** Top-bar status dot: green=sample+watcher / yellow=machine-only (watcher silent) / red=no such instance in the scan */
export type MonitorDotState = 'ok' | 'warn' | 'err';

/** Minimal source surface (real = ComponentMetricsSource; tests inject a fake) */
export interface MetricsSourceLike {
  refreshOnce(): Promise<ComponentScan | null>;
  addScanListener(listener: (scan: ComponentScan) => void): () => void;
  addErrorListener(listener: (error: Error) => void): () => void;
  dispose(): void;
}

export interface MemoryMonitorDeps {
  /** Configured component type names (kbengine.memoryMonitor.defaultTargets) */
  resolveTargets(): string[];
  /** Sample frequency Hz (read fresh every beat; config change takes effect next sample; 0.5/1/2) */
  getSampleHz(): number;
  /** Webview outlet (parsed data only reaches the panel) */
  post(message: unknown): void;
  /** Shared data face factory (production = ComponentMetricsSource; tests inject a fake) */
  createSource(): MetricsSourceLike;
  /** Unavailable-face wording: null = no components found, Error = discovery failure */
  formatUnavailable(error: Error | null): string;
  timers?: {
    setInterval(callback: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
  };
}

/** 60-point sample window (60s @ 1Hz; fixed capacity, oldest slides out on overflow) */
export const MEMORY_WINDOW_CAPACITY = 60;

/** Per-instance sliding window of RSS + entity samples */
export class MemorySampleWindow {
  private readonly rssKb: number[] = [];
  private readonly entities: number[] = [];

  constructor(private readonly capacity: number = MEMORY_WINDOW_CAPACITY) {}

  push(sample: { rssKb: number; entities: number }): void {
    this.rssKb.push(sample.rssKb);
    this.entities.push(sample.entities);
    const overflow = this.rssKb.length - this.capacity;
    if (overflow > 0) {
      this.rssKb.splice(0, overflow);
      this.entities.splice(0, overflow);
    }
  }

  get length(): number {
    return this.rssKb.length;
  }

  rss(): number[] {
    return [...this.rssKb];
  }

  entitiesSeries(): number[] {
    return [...this.entities];
  }

  /** Window maximum of the RSS series (same source for the peak line and peak card) */
  windowPeakKb(): number | null {
    return this.rssKb.length > 0 ? Math.max(...this.rssKb) : null;
  }

  clear(): void {
    this.rssKb.length = 0;
    this.entities.length = 0;
  }
}

export interface YRange {
  lo: number;
  hi: number;
  step: number;
}

/**
 * Auto Y range: never anchored at 0 (follows the data window); tick steps
 * take tidy 1/2/2.5/5x10^n values (same algorithm as prototype panel.html;
 * minSpan pads tiny data; lo clamps at 0 — memory has no negatives).
 * Empty data returns null (caller draws no axis, invents nothing).
 */
export function computeYRange(values: readonly number[], minSpan: number): YRange | null {
  if (values.length === 0) {
    return null;
  }
  const dataMin = Math.min(...values);
  const dataMax = Math.max(...values, dataMin + minSpan);
  const rawRange = dataMax - dataMin;
  const padded = rawRange * 1.25;
  const magnitude = Math.pow(10, Math.floor(Math.log10(padded / 3)));
  let step = magnitude * 10;
  for (const candidate of [1, 2, 2.5, 5, 10]) {
    if (magnitude * candidate >= padded / 3) {
      step = magnitude * candidate;
      break;
    }
  }
  const lo = Math.max(0, Math.floor((dataMin - rawRange * 0.08) / step) * step);
  const hi = Math.ceil((dataMax + rawRange * 0.12) / step) * step;
  return { lo, hi, step };
}

export class MemoryMonitorController {
  private targets: MemoryMonitorTarget[] = [];
  private selectedKey: string | null = null;
  /** Per-instance windows: every configured instance accumulates in parallel */
  private readonly windows = new Map<string, MemorySampleWindow>();
  /** Latest sample per instance (dots + pool chips read this) */
  private readonly latest = new Map<string, ComponentSample>();
  private unavailable: string | null = null;
  private postedUnavailable: string | null = null;
  private paused = false;
  private sampleTimer: unknown = null;
  private disposed = false;
  private readonly timers: NonNullable<MemoryMonitorDeps['timers']>;
  private readonly offScan: () => void;
  private readonly offError: () => void;

  constructor(private deps: MemoryMonitorDeps) {
    this.timers = deps.timers ?? {
      setInterval: (callback, ms) => setInterval(callback, ms),
      clearInterval: handle => clearInterval(handle as NodeJS.Timeout)
    };
    const source = deps.createSource();
    this.source = source;
    this.offScan = source.addScanListener(scan => this.handleScan(scan));
    this.offError = source.addErrorListener(error => this.handleError(error));
  }

  private readonly source: MetricsSourceLike;

  /**
   * Runtime post face for auto-start (MEMMON-AUTO-001): the background
   * controller is constructed with a no-op post; when a panel attaches,
   * rebindPost swaps deps.post (the postX helpers read deps.post directly)
   * to the real webview, and when the panel goes away it drops back to the
   * no-op while sampling continues. deps is deliberately mutable
   * (non-readonly) for this face swap.
   */
  rebindPost(post: (message: unknown) => void): void {
    this.deps.post = post;
    // Clear the dedup memo so the rebound face receives the current
    // unavailable wording instead of swallowing it as "already sent".
    this.postedUnavailable = null;
  }

  /**
   * Push the full current state to the (just rebound) post face: init +
   * unavailable + status + selected. Used when a panel attaches to an
   * already-sampling background controller — start() must NOT run again
   * (it would restart the sampling timer), the panel just needs the data.
   */
  resendState(): void {
    if (this.disposed) {
      return;
    }
    // Clear the dedup memo, then re-run the four post paths so the freshly
    // attached webview receives everything the background run accumulated.
    this.postedUnavailable = null;
    this.postInit();
    this.postUnavailable();
    this.postStatus();
    this.postSelected();
  }

  /** Panel open: placeholder buttons + first scan + sampling beats */
  start(): void {
    if (this.disposed) {
      return;
    }
    this.targets = expandTargets(this.deps.resolveTargets(), []);
    this.postInit();
    this.startSamplingTimer();
  }

  dispose(): void {
    this.disposed = true;
    this.stopSamplingTimer();
    this.offScan();
    this.offError();
    this.source.dispose();
  }

  getTargets(): MemoryMonitorTarget[] {
    return this.targets;
  }

  getSelectedKey(): string | null {
    return this.selectedKey;
  }

  isPaused(): boolean {
    return this.paused;
  }

  /** Panel→extension: select a button (windows keep accumulating, only the drawn one changes) */
  select(key: string): void {
    if (this.disposed || !this.targets.some(target => target.key === key)) {
      return;
    }
    this.selectedKey = key;
    this.postInit();
    this.postSelected();
  }

  /** Panel→extension: pause/resume (stop scanning, keep curves) */
  setPaused(value: boolean): void {
    this.paused = value;
    this.postInit();
  }

  /** Panel→extension: clear the selected data window */
  clearWindow(): void {
    const key = this.selectedKey;
    if (key !== null) {
      this.windows.get(key)?.clear();
    }
    this.deps.post({ command: 'clear' });
    this.postSelected();
  }

  /** Panel→extension: one scan on demand */
  refreshOnce(): void {
    void this.source.refreshOnce();
  }

  // ------------------------------------------------------------------
  // Scan consumption
  // ------------------------------------------------------------------

  private handleScan(scan: ComponentScan): void {
    if (this.disposed) {
      return;
    }
    if (scan.samples.length === 0) {
      this.unavailable = this.deps.formatUnavailable(null);
    } else {
      this.unavailable = null;
    }
    this.postUnavailable();
    this.latest.clear();
    for (const sample of scan.samples) {
      this.latest.set(sample.component, sample);
      let window = this.windows.get(sample.component);
      if (!window) {
        window = new MemorySampleWindow();
        this.windows.set(sample.component, window);
      }
      window.push({ rssKb: sample.rssKb, entities: sample.entityCount });
    }
    // Rebuild buttons from the configured types x discovered instances;
    // keep the selection when its instance is still alive.
    const previousSelection = this.selectedKey;
    this.targets = expandTargets(this.deps.resolveTargets(), scan.samples);
    if (previousSelection === null || !this.targets.some(target => target.key === previousSelection)) {
      this.selectedKey = this.targets.length > 0 ? this.targets[0].key : null;
    }
    this.postInit();
    this.postStatus();
    this.postSelected();
  }

  private handleError(error: Error): void {
    if (this.disposed) {
      return;
    }
    this.unavailable = this.deps.formatUnavailable(error);
    this.postUnavailable();
    this.postStatus();
  }

  /** Unavailable face rides to the panel only when the wording changes (no per-beat chatter). */
  private postUnavailable(): void {
    if (this.unavailable === this.postedUnavailable) {
      return;
    }
    this.postedUnavailable = this.unavailable;
    this.deps.post({ command: 'unavailable', reason: this.unavailable });
  }

  /** Status dots: ok=sample+watcher / warn=machine-only / err=absent from the scan */
  private postStatus(): void {
    const states: Record<string, MonitorDotState> = {};
    for (const target of this.targets) {
      const sample = this.latest.get(target.key);
      if (!sample) {
        states[target.key] = 'err';
      } else {
        states[target.key] = sample.watcherResponded ? 'ok' : 'warn';
      }
    }
    this.deps.post({ command: 'status', states });
  }

  /** Draw the selected button's window + pool chips (placeholder buttons draw empty faces) */
  private postSelected(): void {
    const key = this.selectedKey;
    const sample = key !== null ? this.latest.get(key) : undefined;
    const window = key !== null ? this.windows.get(key) : undefined;
    const rss = window ? window.rss() : [];
    const entities = window ? window.entitiesSeries() : [];
    this.deps.post({
      command: 'window',
      rssKb: rss,
      entities,
      rssRange: computeYRange(rss, 6),
      entRange: computeYRange(entities, 4)
    });
    // Pool counters come only from a responding watcher (cellapp); never
    // invented for silent watchers or non-cellapp instances.
    if (sample?.poolsAvailable) {
      this.deps.post({
        command: 'pools',
        available: true,
        counters: sample.objectPools.map(pool => ({
          type: pool.type,
          size: pool.size,
          memoryBytes: pool.memoryBytes
        }))
      });
    } else {
      this.deps.post({ command: 'pools', available: false, counters: [] });
    }
  }

  private startSamplingTimer(): void {
    if (this.sampleTimer !== null) {
      return;
    }
    // Fixed 500ms base beat, one scan every N beats by frequency (0.5Hz=4,
    // 1Hz=2, 2Hz=1): frequency is read fresh every beat so a config change
    // takes effect on the next sample, no activation-time snapshot
    let beat = 0;
    this.sampleTimer = this.timers.setInterval(() => {
      beat += 1;
      if (this.disposed || this.paused) {
        return;
      }
      const hz = clampHz(this.deps.getSampleHz());
      const beatsPerSample = Math.max(1, Math.round(2 / hz));
      if (beat % beatsPerSample !== 0) {
        return;
      }
      void this.source.refreshOnce();
    }, 500);
  }

  private stopSamplingTimer(): void {
    if (this.sampleTimer !== null) {
      this.timers.clearInterval(this.sampleTimer);
      this.sampleTimer = null;
    }
  }

  private postInit(): void {
    this.deps.post({
      command: 'init',
      paused: this.paused,
      targets: this.targets.map(({ key, label }) => ({ key, label })),
      selected: this.selectedKey,
      hz: clampHz(this.deps.getSampleHz()),
      unavailable: this.unavailable
    });
  }
}

function clampHz(hz: number): number {
  return Math.min(Math.max(hz, 0.1), 5);
}

/**
 * Target derivation: configured component types expanded by the latest
 * scan into instance buttons keyed by fullName; a type with no live
 * instance keeps one placeholder button (`<type>#down`, red dot).
 */
export function expandTargets(
  configured: ReadonlyArray<string>,
  samples: ReadonlyArray<ComponentSample>
): MemoryMonitorTarget[] {
  const targets: MemoryMonitorTarget[] = [];
  for (const component of configured) {
    const instances = samples.filter(sample => sample.componentTypeName === component);
    if (instances.length === 0) {
      targets.push({ key: `${component}#down`, component, label: component });
      continue;
    }
    for (const instance of instances) {
      targets.push({ key: instance.component, component, label: instance.component });
    }
  }
  return targets;
}

// ---------------------------------------------------------------------------
// vscode shell: webview panel
// ---------------------------------------------------------------------------

interface MonitorPanelMessage {
  command: 'select' | 'pause' | 'clear' | 'refresh';
  key?: string;
  value?: boolean;
}

export class MemoryMonitorPanel implements vscode.WebviewViewProvider {
  private panel: vscode.WebviewPanel | null = null;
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
    const controller = new MemoryMonitorController({
      resolveTargets: () =>
        vscode.workspace
          .getConfiguration('kbengine')
          .get<string[]>('memoryMonitor.defaultTargets', ['baseapp', 'cellapp']),
      getSampleHz: () =>
        vscode.workspace.getConfiguration('kbengine').get<number>('memoryMonitor.sampleHz', 1),
      // No webview yet: drop outbound messages. A panel attach rebinds
      // this face to the real webview (and back to the no-op on dispose).
      post: () => {},
      createSource: () => new ComponentMetricsSource(),
      formatUnavailable: error =>
        error !== null ? error.message : strings(resolvePanelLocale()).memoryMonitor.noTargets
    });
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
      const controller = new MemoryMonitorController({
        resolveTargets: () =>
          vscode.workspace
            .getConfiguration('kbengine')
            .get<string[]>('memoryMonitor.defaultTargets', ['baseapp', 'cellapp']),
        getSampleHz: () =>
          vscode.workspace.getConfiguration('kbengine').get<number>('memoryMonitor.sampleHz', 1),
        post: message => {
          void view.webview.postMessage(message);
        },
        createSource: () => new ComponentMetricsSource(),
        formatUnavailable: error =>
          error !== null ? error.message : strings(locale).memoryMonitor.noTargets
      });
      this.controller = controller;
    }
    const controller = this.controller as MemoryMonitorController;
    let started = false;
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
      } else if (started) {
        this.handleMessage(controller, message as MonitorPanelMessage);
      }
    });
    const disposal = view.onDidDispose(() => {
      messages.dispose();
      disposal.dispose();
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
    view.webview.html = renderPanelHtml(locale);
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
    if (message.command === 'refresh') {
      controller.refreshOnce();
    }
  }
}

// ---------------------------------------------------------------------------
// Panel HTML (prototype panel.html port: layout/colors/curves match the
// prototype; wording goes through strings(locale); shell uses WEBVIEW_THEME_CSS
// tokens, canvas uses literal colors)
// ---------------------------------------------------------------------------

function renderPanelHtml(locale: WebviewLocale): string {
  const nonce = randomNonce();
  const t = strings(locale).memoryMonitor;
  // Script-side strings only; every other label is inlined directly in HTML
  const ui = {
    deltaLabel: t.deltaLabel,
    pause: t.pause,
    resume: t.resume,
    statusConnected: t.statusConnected,
    statusMachineOnly: t.statusMachineOnly,
    statusNoProcess: t.statusNoProcess,
    poolsUnavailable: t.poolsUnavailable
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
  .paused-badge {
    display: none; padding: 2px 8px; border-radius: 4px;
    background: #cca700; color: #000; font-size: 11px; font-weight: 600;
  }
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
  .canvas-wrap { flex: 1; min-height: 0; position: relative; }
  canvas { width: 100%; height: 100%; display: block; }
  .chart-empty {
    position: absolute; inset: 0; display: none; align-items: center; justify-content: center;
    color: var(--kode-fg-3); font-size: 12px;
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
<div class="topbar">
  <span class="title">${t.title}</span>
  <span id="compButtons"></span>
  <span class="paused-badge" id="pausedBadge">${t.pausedBadge}</span>
  <button class="comp-btn" id="pauseBtn">${t.pause}</button>
  <button class="comp-btn" id="clearBtn">${t.clear}</button>
  <span class="muted" id="noTargets" style="display:none;color:var(--kode-fg-3);font-size:11px;max-width:420px"></span>
</div>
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
    <span class="label">${t.chartTitle(60)}</span>
    <div class="legend">
      <div class="legend-item"><span class="legend-swatch" style="background:#4ec9b0"></span>${t.legendRss}</div>
      <div class="legend-item"><span class="legend-swatch" style="background:#c586c0"></span>${t.legendEntities}</div>
      <div class="legend-item"><span class="legend-swatch" style="background:#808080"></span>${t.legendPeak}</div>
    </div>
  </div>
  <div class="canvas-wrap">
    <canvas id="chart"></canvas>
    <div class="chart-empty" id="chartEmpty">${t.emptyChart}</div>
  </div>
</div>
<div class="counters">
  <div class="label">${t.poolsTitle}</div>
  <div class="counter-row" id="counters"></div>
</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const ui = ${toJsonForScript(ui)};
  const canvas = document.getElementById('chart');
  const ctx = canvas.getContext('2d');
  const emptyEl = document.getElementById('chartEmpty');
  let paused = false;
  // Data window (extension-side sliding window, 60 points; panel only draws)
  let rssKb = [], ent = [];
  let rssRange = null, entRange = null;
  let dotStates = {};
  let lastTargets = [], lastSelected = null;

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
      dot.title = state === 'ok' ? ui.statusConnected : state === 'warn' ? ui.statusMachineOnly : ui.statusNoProcess;
      btn.appendChild(dot);
      btn.appendChild(document.createTextNode(target.label));
      btn.addEventListener('click', () => {
        vscode.postMessage({ command: 'select', key: target.key });
      });
      holder.appendChild(btn);
    }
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
      renderCards();
      draw();
      return;
    }
    if (message.command === 'pools') {
      renderCounters(message);
      return;
    }
    if (message.command === 'status') {
      dotStates = message.states || {};
      renderButtons();
      return;
    }
  });
  resize();
  vscode.postMessage({ command: 'ready' });
</script>
</body>
</html>`;
}
