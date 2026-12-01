// IDE-MET-005: extension host event loop delay collection, unified in milliseconds. Acceptance: the output states
// the raw unit and the sampling window explicitly -- the native unit of the perf_hooks.monitorEventLoopDelay histogram
// is nanoseconds; any reporting face must state "raw unit: nanoseconds" explicitly and list the ms values separately
// after the 1e6 conversion, a nanosecond figure never gets an ms label pasted on it. Rendering is a pure function
// (renderEventLoopDelayReport); the real monitor only does start/stop and window bookkeeping.
//
// IDE-MET-006: CPU and RSS within the same process window. The native unit of process.cpuUsage is already
// microseconds -- the delta is directly the microsecond difference, no conversion factor multiplied any more; RSS splits into the two columns
// "window sample peak" and "monitor-period high water" (the high water persists across report windows, the peak resets with the window).

import { monitorEventLoopDelay, performance } from 'perf_hooks';

type EventLoopDelayMonitor = ReturnType<typeof monitorEventLoopDelay>;

/** Test injection face: shape subset of the perf_hooks histogram */
export interface EventLoopDelayHistogramLike {
  mean: number;
  min: number;
  max: number;
  /** IntervalHistogram of some @types/node builds does not declare stdDev; always present at runtime */
  stdDev?: number;
  count: number;
  percentile(percentile: number): number;
}

/** The histogram's native unit is nanoseconds; converting to milliseconds is a single division, no magic numbers stacked */
const NS_PER_MS = 1e6;

const round1 = (value: number): number => Math.round(value * 10) / 10;

/** Render the delay report: window/resolution/sample count first, ms converted values and raw nanosecond values side by side for reconciliation */
export function renderEventLoopDelayReport(
  histogram: EventLoopDelayHistogramLike | null,
  windowMs: number,
  resolutionMs: number
): string {
  if (!histogram) {
    return 'event loop delay: not started\n';
  }
  const toMs = (nanoseconds: number): number => round1(nanoseconds / NS_PER_MS);
  return [
    `event loop delay (perf_hooks.monitorEventLoopDelay; raw unit: nanoseconds → values below in ms)`,
    `  window: ${(windowMs / 1000).toFixed(1)}s (resolution ${resolutionMs}ms, samples ${histogram.count})`,
    `  ms: mean=${toMs(histogram.mean)} min=${toMs(histogram.min)} ` +
      `p50=${toMs(histogram.percentile(50))} p99=${toMs(histogram.percentile(99))} ` +
      `max=${toMs(histogram.max)} stdDev=${toMs(histogram.stdDev ?? 0)}`,
    `  raw nanoseconds: mean=${histogram.mean} max=${histogram.max}`
  ].join('\n') + '\n';
}

const RESOLUTION_MS = 10;

let monitor: EventLoopDelayMonitor | null = null;
let windowStartPerfMs = 0;

/** Idempotent start: repeated calls while sampling do not reset the window (the window length is the report reconciliation baseline) */
export function startEventLoopDelayMonitor(): void {
  if (monitor) {
    return;
  }
  monitor = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  monitor.enable();
  windowStartPerfMs = performance.now();
}

export function stopEventLoopDelayMonitor(): void {
  monitor?.disable();
  monitor = null;
}

/** Current window report; honestly outputs "not started" when not started */
export function getEventLoopDelayReport(): string {
  if (!monitor) {
    return renderEventLoopDelayReport(null, 0, RESOLUTION_MS);
  }
  return renderEventLoopDelayReport(monitor, performance.now() - windowStartPerfMs, RESOLUTION_MS);
}

/** One window of host resource snapshot: CPU delta (microseconds) and the three RSS columns (current/window peak/high water) */
export interface HostVitalsWindow {
  windowMs: number;
  samples: number;
  cpuUserUs: number;
  cpuSystemUs: number;
  rssCurrentBytes: number;
  rssWindowPeakBytes: number;
  rssHighWaterBytes: number;
}

const BYTES_PER_MB = 1024 * 1024;

const mb = (bytes: number): string => (bytes / BYTES_PER_MB).toFixed(1);

/** Render the host resource report: microsecond raw values on record, ms/single-core share as derived rows, peak and high water in separate columns */
export function renderHostVitalsReport(window: HostVitalsWindow): string {
  const cpuTotalMs = (window.cpuUserUs + window.cpuSystemUs) / 1000;
  const corePercent = window.windowMs > 0 ? (cpuTotalMs / window.windowMs) * 100 : 0;
  return [
    `host vitals (process.cpuUsage raw unit: microseconds; rss bytes)`,
    `  window: ${(window.windowMs / 1000).toFixed(1)}s (samples ${window.samples})`,
    `  cpu: user=${window.cpuUserUs}us system=${window.cpuSystemUs}us ` +
      `→ ${cpuTotalMs.toFixed(1)}ms (${corePercent.toFixed(1)}% of window on one core)`,
    `  rss: current=${mb(window.rssCurrentBytes)}MB peak=${mb(window.rssWindowPeakBytes)}MB ` +
      `(window) high-water=${mb(window.rssHighWaterBytes)}MB (since monitor start)`
  ].join('\n') + '\n';
}

let vitalsActive = false;
let lastCpu: NodeJS.CpuUsage | null = null;
let vitalsWindowStart = 0;
let vitalsSamples = 0;
let vitalsUserUs = 0;
let vitalsSystemUs = 0;
let vitalsCurrentBytes = 0;
let vitalsWindowPeakBytes = 0;
let vitalsHighWaterBytes = 0;
let vitalsInterval: ReturnType<typeof setInterval> | null = null;

/** Idempotent start: the baseline cpuUsage booked immediately, 1s period sampling (unref, does not pin the process lifetime) */
export function startHostVitalsMonitor(): void {
  if (vitalsActive) {
    return;
  }
  vitalsActive = true;
  lastCpu = process.cpuUsage();
  vitalsWindowStart = performance.now();
  const rss = process.memoryUsage().rss;
  vitalsCurrentBytes = rss;
  vitalsWindowPeakBytes = rss;
  vitalsHighWaterBytes = rss;
  vitalsInterval = setInterval(() => sampleHostVitals(), 1000);
  vitalsInterval.unref?.();
}

export function stopHostVitalsMonitor(): void {
  if (vitalsInterval) {
    clearInterval(vitalsInterval);
    vitalsInterval = null;
  }
  vitalsActive = false;
}

/** Test face: clear all window and high-water state */
export function resetHostVitalsMonitor(): void {
  vitalsSamples = 0;
  vitalsUserUs = 0;
  vitalsSystemUs = 0;
  vitalsWindowPeakBytes = 0;
  vitalsHighWaterBytes = 0;
  lastCpu = null;
}

/** Take one sample: CPU delta accumulated since the last sample, RSS updates current/peak/high water */
export function sampleHostVitals(): void {
  if (!vitalsActive || !lastCpu) {
    return;
  }
  const delta = process.cpuUsage(lastCpu);
  lastCpu = process.cpuUsage();
  vitalsUserUs += delta.user;
  vitalsSystemUs += delta.system;
  const rss = process.memoryUsage().rss;
  vitalsCurrentBytes = rss;
  vitalsWindowPeakBytes = Math.max(vitalsWindowPeakBytes, rss);
  vitalsHighWaterBytes = Math.max(vitalsHighWaterBytes, rss);
  vitalsSamples += 1;
}

/** Reporting consumes: the window (peak/delta/sample count) resets with the report, the high water persists across windows */
export function getHostVitalsReport(): string {
  if (!vitalsActive) {
    return 'host vitals: not started\n';
  }
  const window: HostVitalsWindow = {
    windowMs: performance.now() - vitalsWindowStart,
    samples: vitalsSamples,
    cpuUserUs: vitalsUserUs,
    cpuSystemUs: vitalsSystemUs,
    rssCurrentBytes: vitalsCurrentBytes,
    rssWindowPeakBytes: vitalsWindowPeakBytes,
    rssHighWaterBytes: vitalsHighWaterBytes
  };
  vitalsWindowStart = performance.now();
  vitalsSamples = 0;
  vitalsUserUs = 0;
  vitalsSystemUs = 0;
  vitalsWindowPeakBytes = vitalsCurrentBytes;
  return renderHostVitalsReport(window);
}
