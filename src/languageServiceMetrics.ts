// The language-service performance recorder (PR1, review docs/review/2026-10-22 section 2.2):
// one unified criteria recording hover/definition/completion/diagnostics and index-scan durations,
// sub-phases, file discovery/read/parse counts, cache hits, and "waited on init".
// Constraints: a monotonic clock (performance.now, no wall-clock rollback); detailed samples off by default
// (only aggregate quantiles kept); no user code text is ever recorded, only path categories/counts/durations.

import { performance } from 'perf_hooks';
import {
  FILE_READ_RING_LIMIT,
  getFileReadTotals,
  getRecentFileReads,
  isFileReadVerbose
} from './backend/fileReadMetrics';
import {
  SHARED_FILE_TEXT_BUDGET_BYTES,
  getSharedFileTextCache
} from './backend/sharedFileTextCache';

export type LanguageServiceEventName =
  | 'hover'
  | 'definition'
  | 'completion'
  | 'signature-help'
  | 'diagnostics'
  | 'python-index-scan'
  | 'python-composition-roots'
  | 'entity-mapping-scan'
  | 'semantic-query'
  | 'type-registry-query'
  | 'file-discovery'
  | 'document-parse'
  | 'document-commit'
  | 'python-mro-resolve'
  | 'python-annotation-query'
  | 'index-scheduler';

export type OperationStatus = 'ok' | 'miss' | 'cancelled' | 'error';

/** The dimension fields of each sample (all numbers/enums, no user text) */
export interface OperationMeta {
  /** 'python' | 'def' | 'xml' | 'entities' | 'types' ... */
  fileKind?: string;
  /** The asset root/workspace root identifier (a path; never exported outside the detailed log body) */
  assetRoot?: string;
  indexGeneration?: number;
  documentVersion?: number;
  /** Whether this request waited on the first scan/index initialization */
  waitedForInit?: boolean;
}

export interface MetricsSample {
  name: LanguageServiceEventName;
  requestId: number;
  /** The monotonic clock's origin (performance.now's raw value, not wall clock) */
  startedAt: number;
  elapsedMs: number;
  status: OperationStatus;
  subPhases: Record<string, number>;
  fileDiscoveryCount: number;
  fileReadCount: number;
  fileParseCount: number;
  cacheHits: number;
  cacheMisses: number;
  waitedForInit: boolean;
  meta: OperationMeta;
}

export interface OperationSummary {
  name: LanguageServiceEventName;
  /** The sample count inside elapsed's quantile sampling window; statusCounts/cache/file counts are not windowed and still accumulate over the whole run */
  count: number;
  /** The number of elapsed samples dropped outside the sampling window (accumulated over the whole run); count + elapsedDropped = that event's full-run observation count */
  elapsedDropped: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  avgMs: number;
  totalMs: number;
  cacheHitRate: number;
  /** The raw hit/miss counts (exported since PR2; the report cites them directly, no longer derived from hit rate) */
  cacheHits: number;
  cacheMisses: number;
  waitedForInitCount: number;
  fileDiscoveryCount: number;
  fileReadCount: number;
  fileParseCount: number;
  statusCounts: Record<OperationStatus, number>;
}

export interface LanguageServiceOperation extends OperationMeta {
  readonly requestId: number;
  /** The accumulating counters (file discovery/read/parse, cache hit/miss) */
  countFileDiscovery(count?: number): void;
  countFileRead(count?: number): void;
  countFileParse(count?: number): void;
  countCacheHit(count?: number): void;
  countCacheMiss(count?: number): void;
  /** Sub-phase timing: after stop(), the duration accumulates into the sample's subPhases[label] */
  startSubPhase(label: string): () => void;
  end(status?: OperationStatus): void;
}

const DETAILED_LIMIT = 500;

/** The aggregated elapsed quantiles' sampling window (IDE-RES-004): keep only the most recent samples per event name,
 *  and when past 2x the cap, drop back to the cap in one shot (chunked truncation, amortized O(1), never per-item shift);
 *  count fields (statusCounts/cache/file counts) never enter the window and still accumulate over the whole run. */
const ELAPSED_SAMPLE_LIMIT = 2000;

const summaries = new Map<LanguageServiceEventName, {
  elapsed: number[];
  elapsedDropped: number;
  cacheHits: number;
  cacheMisses: number;
  waitedForInitCount: number;
  fileDiscoveryCount: number;
  fileReadCount: number;
  fileParseCount: number;
  statusCounts: Record<OperationStatus, number>;
}>();

const detailedSamples: MetricsSample[] = [];
let detailedEnabled = false;
let requestCounter = 0;
let logHub: { info(input: { source: string; component: string; text: string }): void } | null = null;

/** The monotonic clock: Node16+/browser's shared performance.now, milliseconds with decimals */
function monotonicNow(): number {
  return performance.now();
}

export function nextRequestId(): number {
  requestCounter += 1;
  return requestCounter;
}

/** The LogHub injection point (the same shape as hoverBudget): once wired, detailed records can flow into the timeline */
export function setLanguageServiceMetricsLogHub(hub: typeof logHub): void {
  logHub = hub;
}

/** The detailed-sample switch: off by default; turned on demand from the command palette/troubleshooting */
export function setDetailedRecordingEnabled(enabled: boolean): void {
  detailedEnabled = enabled;
}

export function isDetailedRecordingEnabled(): boolean {
  return detailedEnabled;
}

/** The recent detailed samples (an empty array when off; a ring buffer keeping only the latest 500) */
export function getRecentDetailedSamples(): readonly MetricsSample[] {
  return detailedSamples;
}

/** For tests and cross-baseline comparison: clear all aggregates and detailed samples (does not touch the switch or counters) */
export function resetLanguageServiceMetrics(): void {
  summaries.clear();
  detailedSamples.length = 0;
  activeByName.clear();
}

function summaryFor(name: LanguageServiceEventName) {
  let entry = summaries.get(name);
  if (!entry) {
    entry = {
      elapsed: [],
      elapsedDropped: 0,
      cacheHits: 0,
      cacheMisses: 0,
      waitedForInitCount: 0,
      fileDiscoveryCount: 0,
      fileReadCount: 0,
      fileParseCount: 0,
      statusCounts: { ok: 0, miss: 0, cancelled: 0, error: 0 }
    };
    summaries.set(name, entry);
  }
  return entry;
}

function nearestRank(sorted: number[], rank: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(rank * sorted.length) - 1));
  return sorted[index];
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function createSummary(name: LanguageServiceEventName, entry: ReturnType<typeof summaryFor>): OperationSummary {
  const sorted = [...entry.elapsed].sort((left, right) => left - right);
  const totalMs = sorted.reduce((sum, value) => sum + value, 0);
  const cacheTotal = entry.cacheHits + entry.cacheMisses;
  const result: OperationSummary = {
    name,
    count: sorted.length,
    elapsedDropped: entry.elapsedDropped,
    p50Ms: round1(nearestRank(sorted, 0.5)),
    p95Ms: round1(nearestRank(sorted, 0.95)),
    p99Ms: round1(nearestRank(sorted, 0.99)),
    maxMs: round1(sorted.length ? sorted[sorted.length - 1] : 0),
    avgMs: sorted.length ? round1(totalMs / sorted.length) : 0,
    totalMs: round1(totalMs),
    cacheHitRate: cacheTotal ? round1((entry.cacheHits / cacheTotal) * 100) : 0,
    cacheHits: entry.cacheHits,
    cacheMisses: entry.cacheMisses,
    waitedForInitCount: entry.waitedForInitCount,
    fileDiscoveryCount: entry.fileDiscoveryCount,
    fileReadCount: entry.fileReadCount,
    fileParseCount: entry.fileParseCount,
    statusCounts: { ...entry.statusCounts }
  };
  return result;
}

export function getOperationSummary(name: LanguageServiceEventName): OperationSummary | null {
  const entry = summaries.get(name);
  return entry ? createSummary(name, entry) : null;
}

export function getAllOperationSummaries(): OperationSummary[] {
  return [...summaries.entries()].map(([name, entry]) => createSummary(name, entry));
}

const NAME_WIDTH = Math.max(...(['hover', 'definition', 'completion', 'diagnostics', 'python-index-scan',
  'python-composition-roots', 'entity-mapping-scan', 'semantic-query', 'type-registry-query',
  'file-discovery', 'document-parse'] as const).map(name => name.length));

/** The command-palette summary text: one line per event, quantiles/hit rate/counts under one criteria (no user text) */
export function getLanguageServiceSummaryReport(): string {
  const all = getAllOperationSummaries();
  const readTotals = getFileReadTotals();
  const fileReadLine =
    `file reads: ${readTotals.reads} total / ${readTotals.bytes} bytes ` +
    `(detail ring ${getRecentFileReads().length}/${FILE_READ_RING_LIMIT}, ` +
    `verbose ${isFileReadVerbose() ? 'on' : 'off'})`;
  // The shared source-text cache's parity face (the 2026-11-24 index-order section): evictions had zero consumers before,
  // so whether the LRU was really running (corpus text > budget) was unknowable and "is the inverted index worth it" unruled.
  // The budget is reported alongside, so "is evictions>0 caused by a too-small budget" reads directly.
  const cacheStats = getSharedFileTextCache().snapshotStats();
  const cacheLine =
    `shared text cache: entries=${cacheStats.entries} hits=${cacheStats.hits} ` +
    `misses=${cacheStats.misses} evictions=${cacheStats.evictions} ` +
    `failures=${cacheStats.failures} budget=${SHARED_FILE_TEXT_BUDGET_BYTES} bytes`;
  if (all.length === 0) {
    return `No language service metrics recorded yet.\n${fileReadLine}\n${cacheLine}\n`;
  }
  const lines = all.map(summary =>
    `${summary.name.padEnd(NAME_WIDTH)}  count=${String(summary.count).padStart(6)}` +
    (summary.elapsedDropped > 0 ? `(+${summary.elapsedDropped} dropped)` : '') + '  ' +
    `p50=${String(summary.p50Ms).padStart(9)}ms  p95=${String(summary.p95Ms).padStart(9)}ms  ` +
    `p99=${String(summary.p99Ms).padStart(9)}ms  max=${String(summary.maxMs).padStart(9)}ms  ` +
    `hit=${String(summary.cacheHitRate).padStart(5)}%  waitInit=${String(summary.waitedForInitCount).padStart(5)}  ` +
    `discover=${summary.fileDiscoveryCount} read=${summary.fileReadCount} parse=${summary.fileParseCount}  ` +
    `ok=${summary.statusCounts.ok} miss=${summary.statusCounts.miss} ` +
    `cancel=${summary.statusCounts.cancelled} error=${summary.statusCounts.error}`
  );
  return [
    `Kode language service metrics (monotonic clock, elapsed in ms;`,
    `p50/p95/p99/max/avg over recent window when samples were dropped, counts cumulative)`,
    ...lines,
    fileReadLine,
    cacheLine,
    ''
  ].join('\n');
}

function commitSample(sample: MetricsSample): void {
  const entry = summaryFor(sample.name);
  entry.elapsed.push(sample.elapsedMs);
  // The sampling window: only at 2x the cap does it drop back to the cap in one shot (chunked truncation amortizes O(1)); drops accumulate for reconciliation
  if (entry.elapsed.length >= ELAPSED_SAMPLE_LIMIT * 2) {
    const dropped = entry.elapsed.length - ELAPSED_SAMPLE_LIMIT;
    entry.elapsed.splice(0, dropped);
    entry.elapsedDropped += dropped;
  }
  entry.cacheHits += sample.cacheHits;
  entry.cacheMisses += sample.cacheMisses;
  if (sample.waitedForInit) {
    entry.waitedForInitCount += 1;
  }
  entry.fileDiscoveryCount += sample.fileDiscoveryCount;
  entry.fileReadCount += sample.fileReadCount;
  entry.fileParseCount += sample.fileParseCount;
  entry.statusCounts[sample.status] += 1;
  if (detailedEnabled) {
    detailedSamples.push(sample);
    if (detailedSamples.length > DETAILED_LIMIT) {
      detailedSamples.shift();
    }
    logHub?.info({
      source: 'collector',
      component: 'language-service-metrics',
      text: `[kode-lsm] ${sample.name} id=${sample.requestId} ${round1(sample.elapsedMs)}ms ` +
        `status=${sample.status} waitInit=${sample.waitedForInit} ` +
        `discover=${sample.fileDiscoveryCount} read=${sample.fileReadCount} parse=${sample.fileParseCount}`
    });
  }
}

/** Start one operation's timing; end() lands the sample. Samples that forgot end() never enter aggregates (half-way data must not pollute quantiles) */
/**
 * IDE-MET-008: the registered active task ledger — start registers, end un-registers (a cancelled terminal state
 * included). Residual tasks after cancellation are read from the ledger, never inferred from a provider's empty return.
 */
const activeByName = new Map<string, number>();

/** Each operation family's currently registered count (a copied snapshot; an empty object = zero registered) */
export function getActiveOperationCounts(): Record<string, number> {
  return Object.fromEntries(activeByName);
}

/** Renders the active-task report: operation families' registered counts + the diagnostics dispatcher's queued/in-flight (DIA-006's honest face) */
export function renderActiveTasksReport(input: {
  operationCounts: Record<string, number>;
  scheduler: { queued: number; inFlight: number };
}): string {
  const families = Object.keys(input.operationCounts).sort();
  const total = families.reduce((sum, name) => sum + input.operationCounts[name], 0);
  const lines = [
    'active tasks (in-flight operations started..ended; do not infer stopped work from empty return values):',
    ...families.map(name => `  ${name}: ${input.operationCounts[name]}`),
    `  diagnostics scheduler: queued=${input.scheduler.queued} inFlight=${input.scheduler.inFlight}`,
    `  total: ${total}`
  ];
  return `${lines.join('\n')}\n`;
}

export function startLanguageServiceOperation(
  name: LanguageServiceEventName,
  meta: OperationMeta = {}
): LanguageServiceOperation {
  const requestId = nextRequestId();
  const startedAt = monotonicNow();
  const subPhases: Record<string, number> = {};
  let fileDiscoveryCount = 0;
  let fileReadCount = 0;
  let fileParseCount = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  const pending: OperationMeta = { ...meta };
  let ended = false;
  activeByName.set(name, (activeByName.get(name) ?? 0) + 1);

  const operation = {
    requestId,
    countFileDiscovery(count = 1) { fileDiscoveryCount += count; },
    countFileRead(count = 1) { fileReadCount += count; },
    countFileParse(count = 1) { fileParseCount += count; },
    countCacheHit(count = 1) { cacheHits += count; },
    countCacheMiss(count = 1) { cacheMisses += count; },
    startSubPhase(label: string) {
      const subStart = monotonicNow();
      let stopped = false;
      return () => {
        if (stopped) {
          return;
        }
        stopped = true;
        subPhases[label] = round1((subPhases[label] ?? 0) + (monotonicNow() - subStart));
      };
    },
    end(status: OperationStatus = 'ok') {
      if (ended) {
        return;
      }
      ended = true;
      const remaining = (activeByName.get(name) ?? 1) - 1;
      if (remaining > 0) {
        activeByName.set(name, remaining);
      } else {
        activeByName.delete(name);
      }
      commitSample({
        name,
        requestId,
        startedAt,
        elapsedMs: round1(monotonicNow() - startedAt),
        status,
        subPhases,
        fileDiscoveryCount,
        fileReadCount,
        fileParseCount,
        cacheHits,
        cacheMisses,
        waitedForInit: pending.waitedForInit === true,
        meta: { ...pending }
      });
    }
  };
  for (const key of ['fileKind', 'assetRoot', 'indexGeneration', 'documentVersion', 'waitedForInit'] as const) {
    Object.defineProperty(operation, key, {
      set(value: OperationMeta[typeof key]) {
        if (value !== undefined) {
          (pending as Record<string, unknown>)[key] = value;
        }
      },
      get() {
        return pending[key];
      },
      configurable: true,
      enumerable: true
    });
  }
  return operation;
}

/** The hot-path convenience mark (e.g. document-parse): one sample lands straight into the aggregate; subPhases defaults empty (no sub-phases) */
export function recordLanguageServiceOperation(
  name: LanguageServiceEventName,
  elapsedMs: number,
  fields: Partial<Pick<MetricsSample, 'status' | 'cacheHits' | 'cacheMisses' | 'fileDiscoveryCount' |
    'fileReadCount' | 'fileParseCount'>> & OperationMeta & { subPhases?: Record<string, number> } = {}
): void {
  commitSample({
    name,
    requestId: nextRequestId(),
    startedAt: monotonicNow() - elapsedMs,
    elapsedMs: round1(elapsedMs),
    status: fields.status ?? 'ok',
    subPhases: fields.subPhases ?? {},
    fileDiscoveryCount: fields.fileDiscoveryCount ?? 0,
    fileReadCount: fields.fileReadCount ?? 0,
    fileParseCount: fields.fileParseCount ?? 0,
    cacheHits: fields.cacheHits ?? 0,
    cacheMisses: fields.cacheMisses ?? 0,
    waitedForInit: fields.waitedForInit === true,
    meta: {
      fileKind: fields.fileKind,
      assetRoot: fields.assetRoot,
      indexGeneration: fields.indexGeneration,
      documentVersion: fields.documentVersion
    }
  });
}
