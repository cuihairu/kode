import type { CProfileRow } from './backend/kbengineProtocol';

export const BUILTIN_CPROFILE_NAMES = ['scriptCall', 'onMove', 'onNavigate', 'clientUpdate', 'onTimer'] as const;
export const CPROFILE_SAMPLE_CAP = 24;

export interface CProfileSample {
  receivedAtMs: number;
  timingLengthSeconds: number;
  rows: CProfileRow[];
}

export interface RankedCProfileRow extends CProfileRow {
  /** Share of total inclusive time in this sample, clamped for display. */
  share: number;
}

/** Combine duplicate rows defensively; normal engine receipts contain one row/name. */
export function mergeCProfileRows(rows: CProfileRow[]): CProfileRow[] {
  const merged = new Map<string, CProfileRow>();
  for (const row of rows) {
    if (![row.count, row.lastTime, row.totalTime, row.lastInclusiveTime, row.totalInclusiveTime].every(Number.isFinite)) continue;
    if (row.count < 0 || row.totalTime < 0 || row.totalInclusiveTime < 0) continue;
    const previous = merged.get(row.name);
    if (!previous) { merged.set(row.name, { ...row }); continue; }
    previous.count += row.count;
    previous.lastTime += row.lastTime;
    previous.totalTime += row.totalTime;
    previous.lastInclusiveTime += row.lastInclusiveTime;
    previous.totalInclusiveTime += row.totalInclusiveTime;
  }
  return [...merged.values()];
}

/** Highest inclusive window cost first, useful for finding hot functions. */
export function rankCProfileRows(rows: CProfileRow[], limit = 20): RankedCProfileRow[] {
  const total = rows.reduce((sum, row) => sum + Math.max(0, row.totalTime), 0);
  return [...rows]
    .filter(row => row.count > 0 || row.totalTime > 0 || row.totalInclusiveTime > 0)
    .sort((a, b) => b.totalTime - a.totalTime || a.name.localeCompare(b.name))
    .slice(0, Math.max(0, limit))
    .map(row => ({ ...row, share: total > 0 ? Math.min(1, Math.max(0, row.totalTime / total)) : 0 }));
}

/** The engine's cprofile response carries a sample-window delta, not a lifetime counter. */
export function builtInProfileSeries(samples: CProfileSample[]): Record<(typeof BUILTIN_CPROFILE_NAMES)[number], Array<number | null>> {
  return Object.fromEntries(BUILTIN_CPROFILE_NAMES.map(name => [
    name,
    samples.map(sample => sample.rows.find(row => row.name === name)?.totalTime ?? null)
  ])) as Record<(typeof BUILTIN_CPROFILE_NAMES)[number], Array<number | null>>;
}

export function pushCProfileSample(samples: CProfileSample[], sample: CProfileSample): CProfileSample[] {
  const next = [...samples, sample];
  return next.length > CPROFILE_SAMPLE_CAP ? next.slice(-CPROFILE_SAMPLE_CAP) : next;
}
