import type { EventProfileGroup } from './backend/kbengineProtocol';

/** One event row flattened from the engine's type/event tree. */
export interface EventTrafficRow {
  typeName: string;
  name: string;
  count: number;
  size: number;
  /** Aggregate size / count; the wire format does not contain packet samples. */
  averageSize: number;
}

export interface EventSizeBucket {
  label: string;
  minBytes: number;
  maxBytes: number | null;
  events: number;
  bytes: number;
}

const SIZE_BUCKETS = [
  { label: '0–64 B', minBytes: 0, maxBytes: 64 },
  { label: '>64–128 B', minBytes: 64, maxBytes: 128 },
  { label: '>128–256 B', minBytes: 128, maxBytes: 256 },
  { label: '>256–512 B', minBytes: 256, maxBytes: 512 },
  { label: '>512 B–1 KiB', minBytes: 512, maxBytes: 1024 },
  { label: '>1–4 KiB', minBytes: 1024, maxBytes: 4096 },
  { label: '>4 KiB', minBytes: 4097, maxBytes: null }
] as const;

/** Flatten type groups and ignore malformed/negative counters conservatively. */
export function flattenEventProfile(groups: EventProfileGroup[]): EventTrafficRow[] {
  const rows: EventTrafficRow[] = [];
  for (const group of groups) {
    for (const event of group.events) {
      if (!Number.isFinite(event.count) || !Number.isFinite(event.size) || event.count < 0 || event.size < 0) {
        continue;
      }
      rows.push({
        typeName: group.typeName,
        name: event.name,
        count: event.count,
        size: event.size,
        averageSize: event.count > 0 ? event.size / event.count : 0
      });
    }
  }
  return rows;
}

export function rankEventTraffic(
  rows: EventTrafficRow[],
  metric: 'count' | 'size',
  limit = 12
): EventTrafficRow[] {
  return [...rows]
    .filter(row => row[metric] > 0)
    .sort((left, right) => right[metric] - left[metric] || left.typeName.localeCompare(right.typeName) || left.name.localeCompare(right.name))
    .slice(0, Math.max(0, limit));
}

/**
 * Approximate a packet-size histogram from aggregate event count and bytes.
 * KBEngine returns only count + total size per event, so samples are placed by
 * their mean size and weighted by count. This must not be presented as a raw
 * per-packet distribution.
 */
export function estimateEventSizeHistogram(rows: EventTrafficRow[]): EventSizeBucket[] {
  const buckets: EventSizeBucket[] = SIZE_BUCKETS.map(bucket => ({ ...bucket, events: 0, bytes: 0 }));
  for (const row of rows) {
    if (row.count <= 0 || row.size <= 0) continue;
    const bucket = buckets.find(item => item.maxBytes === null || row.averageSize <= item.maxBytes);
    if (!bucket) continue;
    bucket.events += row.count;
    bucket.bytes += row.size;
  }
  return buckets;
}

export function eventProfileTotals(rows: EventTrafficRow[]): { count: number; size: number; activeEvents: number } {
  return rows.reduce(
    (totals, row) => ({
      count: totals.count + row.count,
      size: totals.size + row.size,
      activeEvents: totals.activeEvents + (row.count > 0 || row.size > 0 ? 1 : 0)
    }),
    { count: 0, size: 0, activeEvents: 0 }
  );
}
