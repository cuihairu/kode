/**
 * Memory monitor controller (MEMMON-002 shared data face consumer) — kept
 * vscode-free so the real-machine harness (scripts/memmon-relia-harness.mjs)
 * can drive the exact production controller against a live engine.
 *
 * Five-defect reliability pass (MEMMON-RELIA-001, user feedback 2026-12-04):
 * - ① cellapp disappearing: instances are sticky — once seen, an instance
 *   keeps its button (grayed `stale` dot) for STICKY_KEEP_MS after it stops
 *   appearing in scans, instead of snapping back to the `<type>#down`
 *   placeholder on a single missed discovery window;
 * - ② fixed 60 s window: the sample window is configurable
 *   (kbengine.memoryMonitor.windowSeconds, default 300) and the panel picks a
 *   time range (60s/5m/15m/1h); draws bucket-aggregate (1s/5s/30s) over the
 *   raw ring so long ranges stay readable;
 * - ③ volatile in-memory ring: an optional MetricsStore persists samples
 *   (SQLite/jsonl, see backend/memmonStore.ts); new windows backfill from the
 *   store so curves survive reloads, and history merges store rows with the
 *   in-memory ring (real data through sampling gaps, never a straight line);
 * - ④ silent frozen curves: a heartbeat face (last sample time, consecutive
 *   failed beats, dead flag after HEARTBEAT_DEAD_BEATS, per-component
 *   "data frozen" after FROZEN_BEATS unchanged RSS) replaces the one quiet
 *   unavailable message — the panel grays out and raises an error bar;
 * - ⑤ no leak alarm: a dual-window regression slope (backend/
 *   memmonLeakDetector.ts) raises a yellow banner + optional host warning.
 */

import type { ComponentSample, ComponentScan } from './backend/componentMetricsSource';
import { detectLeak, type LeakVerdict } from './backend/memmonLeakDetector';
import type { MetricsStore, MemmonSample } from './backend/memmonStore';

/** One top-bar button (= one discovered instance of a configured type; absent type = placeholder row) */
export interface MemoryMonitorTarget {
  /** Draw key: instance fullName (cellapp1) or `<type>#down` placeholder */
  key: string;
  /** Configured component type name (cellapp/baseapp/...) */
  component: string;
  /** Button label (instance fullName, or the type name when absent) */
  label: string;
  /** True when the instance is kept sticky after disappearing from scans (gray dot) */
  stale?: boolean;
}

/** Top-bar status dot: green=sample+watcher / yellow=machine-only / gray=stale sticky / red=no such instance in the scan */
export type MonitorDotState = 'ok' | 'warn' | 'err' | 'stale';

/** Minimal source surface (real = ComponentMetricsSource; tests inject a fake) */
export interface MetricsSourceLike {
  refreshOnce(): Promise<ComponentScan | null>;
  addScanListener(listener: (scan: ComponentScan) => void): () => void;
  addErrorListener(listener: (error: Error) => void): () => void;
  dispose(): void;
}

/** Default history window seconds (kbengine.memoryMonitor.windowSeconds). */
export const MEMORY_WINDOW_DEFAULT_SECONDS = 300;

/** How long a disappeared instance keeps its (grayed) button before degrading. */
export const STICKY_KEEP_MS = 10_000;
/** Consecutive failed beats before the heartbeat face declares sampling dead. */
export const HEARTBEAT_DEAD_BEATS = 3;
/** Consecutive unchanged-RSS samples (watcher alive) before the "data frozen" tag. */
export const FROZEN_BEATS = 180;
/** Panel time ranges (seconds) with their draw labels' bucket granularity. */
export const PANEL_RANGES_S = [60, 300, 900, 3600] as const;
/** Bucket size for a range: <=120s draws 1s buckets, <=600s 5s, else 30s. */
export function bucketForRange(rangeS: number): number {
  if (rangeS <= 120) {
    return 1;
  }
  if (rangeS <= 600) {
    return 5;
  }
  return 30;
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
  /** History window seconds (kbengine.memoryMonitor.windowSeconds; default 300) */
  getWindowSeconds?(): number;
  /** Retention days for the persistence store (default 7) */
  getRetentionDays?(): number;
  /** Leak alarm threshold MB per 5 min (default 10) */
  getLeakThresholdMbPer5Min?(): number;
  /** Persistence store factory (production = createMetricsStore under .kbengine/memmon); null = memory-only */
  createStore?(): MetricsStore | null;
  /** High-resolution clock override (tests stamp deterministic timestamps) */
  nowMs?(): number;
  /** Host-side leak warning linkage (production = showWarningMessage, config-gated) */
  onLeakAlert?(alert: LeakAlert): void;
  timers?: {
    setInterval(callback: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
  };
}

/** Leak banner payload (panel message `leak` + host warning linkage). */
export interface LeakAlert {
  component: string;
  /** Confirmed short-window growth, MB per 5 min (rounded). */
  mbPer5Min: number;
  /** Window seconds the slope was measured over. */
  windowS: number;
}

/** One ring entry: 1s-resolution sample with its stamp. */
export interface WindowEntry {
  ts: number;
  rssKb: number;
  entities: number;
}

/**
 * Sliding sample window of RSS + entity entries, capacity in points derived
 * from windowSeconds x Hz at construction time; oldest slides out on overflow.
 */
export class MemorySampleWindow {
  private readonly entries: WindowEntry[] = [];
  private readonly byTs = new Map<number, WindowEntry>();

  constructor(readonly capacity: number) {}

  push(entry: WindowEntry): void {
    // Collapse same-second entries (2Hz writes two rows under one ts): the
    // ring keeps the newest, matching the store's INSERT OR REPLACE.
    const existing = this.byTs.get(entry.ts);
    if (existing) {
      existing.rssKb = entry.rssKb;
      existing.entities = entry.entities;
      return;
    }
    this.entries.push(entry);
    this.byTs.set(entry.ts, entry);
    const overflow = this.entries.length - this.capacity;
    if (overflow > 0) {
      for (let i = 0; i < overflow; i += 1) {
        const dropped = this.entries[i];
        this.byTs.delete(dropped.ts);
      }
      this.entries.splice(0, overflow);
    }
  }

  /** Backfill from persisted rows (oldest first), oldest sliding out. */
  seedFromRows(rows: readonly WindowEntry[]): void {
    for (const row of rows) {
      this.push(row);
    }
  }

  get length(): number {
    return this.entries.length;
  }

  entriesList(): WindowEntry[] {
    return [...this.entries];
  }

  rss(): number[] {
    return this.entries.map(entry => entry.rssKb);
  }

  entitiesSeries(): number[] {
    return this.entries.map(entry => entry.entities);
  }

  /** Window maximum of the RSS series (same source for the peak line and peak card) */
  windowPeakKb(): number | null {
    return this.entries.length > 0 ? Math.max(...this.rss()) : null;
  }

  clear(): void {
    this.entries.length = 0;
    this.byTs.clear();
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

/** Window capacity in points: windowSeconds x Hz (clamped like the beat gate). */
export function capacityFor(windowSeconds: number, hz: number): number {
  const clampedHz = Math.min(Math.max(hz, 0.1), 5);
  return Math.max(30, Math.round(windowSeconds * clampedHz));
}

interface StickyInstance {
  sample: ComponentSample;
  lastSeenMs: number;
}

interface FrozenState {
  lastRssKb: number;
  unchangedCount: number;
}

interface LeakState {
  alarmed: boolean;
  /** Payload of the raised alarm (rate banner text); null when clear. */
  alert: LeakAlert | null;
  /** False until the current on/off state rode to the panel (dedupe + resend face). */
  posted: boolean;
}

export interface HeartbeatState {
  /** Epoch seconds of the last sample-bearing scan; null = never. */
  lastSampleAt: number | null;
  /** Consecutive beats whose scan produced no samples (only counts attempted beats). */
  failedBeats: number;
  /** failedBeats >= HEARTBEAT_DEAD_BEATS — the panel raises the error bar. */
  dead: boolean;
  /** Selected component's RSS unchanged for FROZEN_BEATS consecutive samples. */
  frozen: boolean;
}

export class MemoryMonitorController {
  private targets: MemoryMonitorTarget[] = [];
  private selectedKey: string | null = null;
  /** Per-instance windows: every configured instance accumulates in parallel */
  private readonly windows = new Map<string, MemorySampleWindow>();
  /** Latest sample per instance (dots + pool chips read this) */
  private readonly latest = new Map<string, ComponentSample>();
  /** Sticky instances: keep the button (grayed) for STICKY_KEEP_MS after disappearing */
  private readonly sticky = new Map<string, StickyInstance>();
  private unavailable: string | null = null;
  private postedUnavailable: string | null = null;
  private paused = false;
  private sampleTimer: unknown = null;
  private disposed = false;
  private readonly timers: NonNullable<MemoryMonitorDeps['timers']>;
  private readonly offScan: () => void;
  private readonly offError: () => void;
  private readonly store: MetricsStore | null;
  /** Selected draw range seconds (panel selector; default = windowSeconds). */
  private selectedRangeS: number;
  private windowSeconds: number;
  /** Heartbeat bookkeeping (defect ④). */
  private lastSampleAtS: number | null = null;
  private failedBeats = 0;
  private postedHeartbeat: HeartbeatState | null = null;
  private readonly frozen = new Map<string, FrozenState>();
  /** Leak alarm state per component (defect ⑤, hysteresis on transitions). */
  private readonly leakStates = new Map<string, LeakState>();
  /** Retention sweep handle. */
  private pruneTimer: unknown = null;

  constructor(private deps: MemoryMonitorDeps) {
    this.timers = deps.timers ?? {
      setInterval: (callback, ms) => setInterval(callback, ms),
      clearInterval: handle => clearInterval(handle as NodeJS.Timeout)
    };
    const source = deps.createSource();
    this.source = source;
    this.offScan = source.addScanListener(scan => this.handleScan(scan));
    this.offError = source.addErrorListener(error => this.handleError(error));
    this.windowSeconds = clampWindowSeconds(deps.getWindowSeconds?.() ?? MEMORY_WINDOW_DEFAULT_SECONDS);
    this.selectedRangeS = this.windowSeconds;
    this.store = deps.createStore?.() ?? null;
  }

  private readonly source: MetricsSourceLike;

  private nowMs(): number {
    return this.deps.nowMs?.() ?? Date.now();
  }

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
   * unavailable + status + selected + heartbeat + leak. Used when a panel
   * attaches to an already-sampling background controller — start() must NOT
   * run again (it would restart the sampling timer), the panel just needs
   * the data.
   */
  resendState(): void {
    if (this.disposed) {
      return;
    }
    // Clear the dedup memo, then re-run the post paths so the freshly
    // attached webview receives everything the background run accumulated.
    this.postedUnavailable = null;
    this.postInit();
    this.postUnavailable();
    this.postStatus();
    this.postHeartbeat();
    this.postLeak();
    this.postSelected();
  }

  /** Panel open: placeholder buttons + first scan + sampling beats */
  start(): void {
    if (this.disposed) {
      return;
    }
    this.targets = expandTargets(this.deps.resolveTargets(), [], this.stickySnapshot());
    this.postInit();
    this.startSamplingTimer();
    if (this.store !== null) {
      this.pruneStore();
      this.pruneTimer = this.timers.setInterval(() => this.pruneStore(), 3_600_000);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopSamplingTimer();
    if (this.pruneTimer !== null) {
      this.timers.clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    this.offScan();
    this.offError();
    this.source.dispose();
    this.store?.close();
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

  getWindowSeconds(): number {
    return this.windowSeconds;
  }

  /** Panel→extension: select a button (windows keep accumulating, only the drawn one changes) */
  select(key: string): void {
    if (this.disposed || !this.targets.some(target => target.key === key)) {
      return;
    }
    this.selectedKey = key;
    this.postInit();
    this.postSelected();
    this.postHeartbeat();
  }

  /** Panel→extension: pause/resume (stop scanning, keep curves) */
  setPaused(value: boolean): void {
    this.paused = value;
    this.postInit();
  }

  /** Panel→extension: pick the draw range (60s/5m/15m/1h); redraws from ring+store */
  setRange(seconds: number): void {
    if (this.disposed) {
      return;
    }
    const allowed = PANEL_RANGES_S.find(range => range === seconds);
    if (!allowed) {
      return;
    }
    this.selectedRangeS = allowed;
    this.postInit();
    this.postSelected();
  }

  getSelectedRangeS(): number {
    return this.selectedRangeS;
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
    const nowMs = this.nowMs();
    if (scan.samples.length === 0) {
      this.unavailable = this.deps.formatUnavailable(null);
    } else {
      this.unavailable = null;
      this.lastSampleAtS = Math.floor(nowMs / 1000);
      this.failedBeats = 0;
    }
    this.postUnavailable();
    this.latest.clear();
    const rows: MemmonSample[] = [];
    for (const sample of scan.samples) {
      this.latest.set(sample.component, sample);
      this.sticky.set(sample.component, { sample, lastSeenMs: nowMs });
      let window = this.windows.get(sample.component);
      if (window === undefined) {
        window = new MemorySampleWindow(capacityFor(this.windowSeconds, this.deps.getSampleHz()));
        this.windows.set(sample.component, window);
        // Defect ③: reopen/backfill face — a fresh window (extension reload,
        // first discovery) continues from persisted history, never from zero.
        if (this.store !== null) {
          const fromTs = Math.floor(nowMs / 1000) - this.windowSeconds;
          window.seedFromRows(
            this.store
              .queryRange(sample.component, fromTs, Math.floor(nowMs / 1000))
              .sort((left, right) => left.ts - right.ts)
              .map(row => ({ ts: row.ts, rssKb: row.rssKb, entities: row.entities }))
          );
        }
      }
      window.push({ ts: Math.floor(nowMs / 1000), rssKb: sample.rssKb, entities: sample.entityCount });
      rows.push({
        ts: Math.floor(nowMs / 1000),
        component: sample.component,
        rssKb: sample.rssKb,
        entities: sample.entityCount,
        watcherOk: sample.watcherResponded ? 1 : 0
      });
      this.trackFrozen(sample);
      this.trackLeak(sample.component, nowMs);
    }
    if (this.store !== null && rows.length > 0) {
      this.store.write(rows);
    }
    // Rebuild buttons from the configured types x discovered + sticky
    // instances; keep the selection when its instance is still shown.
    const previousSelection = this.selectedKey;
    this.targets = expandTargets(this.deps.resolveTargets(), scan.samples, this.stickySnapshot(nowMs));
    if (previousSelection === null || !this.targets.some(target => target.key === previousSelection)) {
      this.selectedKey = this.targets.length > 0 ? this.targets[0].key : null;
    }
    this.postInit();
    this.postStatus();
    this.postHeartbeat();
    this.postLeak();
    this.postSelected();
  }

  private handleError(error: Error): void {
    if (this.disposed) {
      return;
    }
    this.unavailable = this.deps.formatUnavailable(error);
    this.failedBeats += 1;
    this.postUnavailable();
    this.postStatus();
    this.postHeartbeat();
  }

  /** Sticky map limited to instances within the keep window (absent = expired). */
  private stickySnapshot(nowMs: number = this.nowMs()): Map<string, StickyInstance> {
    const snapshot = new Map<string, StickyInstance>();
    for (const [key, entry] of this.sticky) {
      if (nowMs - entry.lastSeenMs <= STICKY_KEEP_MS) {
        snapshot.set(key, entry);
      } else {
        this.sticky.delete(key);
      }
    }
    return snapshot;
  }

  /** Defect ④: watcher alive but RSS unchanged for FROZEN_BEATS samples. */
  private trackFrozen(sample: ComponentSample): void {
    const state = this.frozen.get(sample.component);
    if (!state || state.lastRssKb !== sample.rssKb) {
      this.frozen.set(sample.component, { lastRssKb: sample.rssKb, unchangedCount: 1 });
      return;
    }
    state.unchangedCount += 1;
  }

  private isFrozen(component: string | null): boolean {
    if (component === null) {
      return false;
    }
    return (this.frozen.get(component)?.unchangedCount ?? 0) >= FROZEN_BEATS;
  }

  /** Defect ⑤: dual-window slope on the ring; alarm only on off→on transitions. */
  private trackLeak(component: string, nowMs: number): void {
    const thresholdMb = this.deps.getLeakThresholdMbPer5Min?.() ?? 10;
    const thresholdKbPerMin = (thresholdMb * 1024) / 5;
    const points = (this.windows.get(component)?.entriesList() ?? []).map(entry => ({
      ts: entry.ts,
      rssKb: entry.rssKb
    }));
    const verdict: LeakVerdict = detectLeak(points, {
      thresholdKbPerMin,
      nowTs: Math.floor(nowMs / 1000)
    });
    const state = this.leakStates.get(component);
    const wasAlarmed = state?.alarmed ?? false;
    if (verdict.alarmed && !wasAlarmed) {
      const alert: LeakAlert = {
        component,
        mbPer5Min: Math.round((verdict.short.slopeKbPerMin * 5) / 1024),
        windowS: verdict.short.windowS
      };
      this.leakStates.set(component, { alarmed: true, alert, posted: false });
      this.deps.onLeakAlert?.(alert);
    } else if (!verdict.alarmed && wasAlarmed) {
      // Hysteresis: clear when the slope falls back under the threshold.
      this.leakStates.set(component, { alarmed: false, alert: null, posted: false });
    }
  }

  private pruneStore(): void {
    if (this.store === null || this.disposed) {
      return;
    }
    try {
      this.store.prune(this.deps.getRetentionDays?.() ?? 7);
    } catch {
      // retention is best-effort; sampling never depends on it
    }
  }

  /** Unavailable face rides to the panel only when the wording changes (no per-beat chatter). */
  private postUnavailable(): void {
    if (this.unavailable === this.postedUnavailable) {
      return;
    }
    this.postedUnavailable = this.unavailable;
    this.deps.post({ command: 'unavailable', reason: this.unavailable });
  }

  /** Status dots: ok=sample+watcher / warn=machine-only / stale=sticky gray / err=absent */
  private postStatus(): void {
    const states: Record<string, MonitorDotState> = {};
    for (const target of this.targets) {
      const sample = this.latest.get(target.key);
      if (sample) {
        states[target.key] = sample.watcherResponded ? 'ok' : 'warn';
      } else if (target.stale) {
        states[target.key] = 'stale';
      } else {
        states[target.key] = 'err';
      }
    }
    this.deps.post({ command: 'status', states });
  }

  /** Heartbeat face (defect ④): rides only when the visible state changes. */
  private postHeartbeat(): void {
    const state: HeartbeatState = {
      lastSampleAt: this.lastSampleAtS,
      failedBeats: this.failedBeats,
      dead: this.failedBeats >= HEARTBEAT_DEAD_BEATS,
      frozen: this.isFrozen(this.selectedKey)
    };
    const before = this.postedHeartbeat;
    if (
      before !== null &&
      before.lastSampleAt === state.lastSampleAt &&
      before.dead === state.dead &&
      before.frozen === state.frozen &&
      before.failedBeats === state.failedBeats
    ) {
      return;
    }
    this.postedHeartbeat = state;
    this.deps.post({ command: 'heartbeat', ...state });
  }

  /** Leak face (defect ⑤): rides once per on/off transition (resend covers reattach). */
  private postLeak(): void {
    for (const [component, state] of this.leakStates) {
      if (state.posted) {
        continue;
      }
      state.posted = true;
      this.deps.post({
        command: 'leak',
        active: state.alarmed,
        component,
        mbPer5Min: state.alert?.mbPer5Min ?? null,
        windowS: state.alert?.windowS ?? 300
      });
    }
  }

  /** Draw the selected button's window + pool chips (placeholder buttons draw empty faces) */
  private postSelected(): void {
    const key = this.selectedKey;
    const sample = key !== null ? this.latest.get(key) : undefined;
    const window = key !== null ? this.windows.get(key) : undefined;
    const nowS = Math.floor(this.nowMs() / 1000);
    const fromTs = nowS - this.selectedRangeS;
    // Merge the in-memory ring with persisted rows (store wins nothing:
    // memory entries shadow same-ts rows) so gaps draw real data, not lines.
    const merged = new Map<number, WindowEntry>();
    if (this.store !== null && key !== null) {
      try {
        for (const row of this.store.queryRange(key, fromTs, nowS)) {
          merged.set(row.ts, { ts: row.ts, rssKb: row.rssKb, entities: row.entities });
        }
      } catch {
        // history merge is best-effort
      }
    }
    for (const entry of window?.entriesList() ?? []) {
      if (entry.ts > fromTs) {
        merged.set(entry.ts, entry);
      }
    }
    const bucketS = bucketForRange(this.selectedRangeS);
    const rss: number[] = [];
    const entities: number[] = [];
    if (merged.size > 0) {
      const times = [...merged.keys()].sort((a, b) => a - b);
      const firstBucket = Math.floor(times[0] / bucketS) * bucketS;
      const lastBucket = Math.floor(nowS / bucketS) * bucketS;
      let index = 0;
      for (let bucket = firstBucket; bucket <= lastBucket; bucket += bucketS) {
        const bucketEnd = bucket + bucketS;
        let sumRss = 0;
        let sumEnt = 0;
        let count = 0;
        while (index < times.length && times[index] < bucketEnd) {
          const entry = merged.get(times[index]) as WindowEntry;
          sumRss += entry.rssKb;
          sumEnt += entry.entities;
          count += 1;
          index += 1;
        }
        if (count > 0) {
          rss.push(Math.round(sumRss / count));
          entities.push(Math.round(sumEnt / count));
        }
      }
    }
    this.deps.post({
      command: 'window',
      rssKb: rss,
      entities,
      rssRange: computeYRange(rss, 6),
      entRange: computeYRange(entities, 4),
      bucketS,
      rangeS: this.selectedRangeS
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
      // Defect ④: a beat whose scan completes empty counts toward the
      // heartbeat dead face (sampling died, UI must not draw frozen lines
      // silently). Discovery errors ride handleError; null = in-flight skip,
      // not a failed beat.
      void this.source.refreshOnce().then(scan => {
        if (this.disposed || scan === null) {
          return;
        }
        if (scan.samples.length === 0) {
          this.failedBeats += 1;
        } else {
          this.failedBeats = 0;
        }
        this.postHeartbeat();
      });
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
      targets: this.targets.map(({ key, label, stale }) => ({ key, label, stale: stale === true })),
      selected: this.selectedKey,
      hz: clampHz(this.deps.getSampleHz()),
      unavailable: this.unavailable,
      rangeS: this.selectedRangeS,
      ranges: [...PANEL_RANGES_S]
    });
  }
}

function clampHz(hz: number): number {
  return Math.min(Math.max(hz, 0.1), 5);
}

function clampWindowSeconds(seconds: number): number {
  return Math.min(Math.max(Math.round(seconds), 60), 86400);
}

/**
 * Target derivation: configured component types expanded by the latest
 * scan into instance buttons keyed by fullName; a type with no live
 * instance keeps one placeholder button (`<type>#down`, red dot) — unless a
 * sticky instance disappeared within STICKY_KEEP_MS, in which case its
 * button survives grayed (`stale`, defect ①).
 */
export function expandTargets(
  configured: ReadonlyArray<string>,
  samples: ReadonlyArray<ComponentSample>,
  sticky: ReadonlyMap<string, StickyInstance> = new Map()
): MemoryMonitorTarget[] {
  const targets: MemoryMonitorTarget[] = [];
  for (const component of configured) {
    const instances = samples.filter(sample => sample.componentTypeName === component);
    const staleInstances = [...sticky.values()].filter(
      entry => entry.sample.componentTypeName === component &&
        !instances.some(sample => sample.component === entry.sample.component)
    );
    if (instances.length === 0 && staleInstances.length === 0) {
      targets.push({ key: `${component}#down`, component, label: component });
      continue;
    }
    for (const instance of instances) {
      targets.push({ key: instance.component, component, label: instance.component });
    }
    for (const stale of staleInstances) {
      targets.push({ key: stale.sample.component, component, label: stale.sample.component, stale: true });
    }
  }
  return targets;
}
