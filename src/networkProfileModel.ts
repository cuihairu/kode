import type { NetworkProfileRow } from './backend/kbengineProtocol';

/**
 * KB-VIS-006 network bandwidth/packet-size ranking model (pure face, no
 * vscode import).
 *
 * Engine semantics (profile_handler.cpp:395-440): send_size/send_count
 * accumulate from the profile handler's start (no per-window reset), while
 * avgsize and the total_* pair come from the MessageHandler's lifetime stats.
 * One sampling round therefore yields that round's window traffic (rate =
 * window bytes / timing length) plus process-lifetime context.
 */

export interface NetworkProfileSample {
  /** Wall-clock receipt time (ms epoch) for the rate-series x axis */
  receivedAtMs: number;
  timingLengthSeconds: number;
  rows: NetworkProfileRow[];
}

export interface RankedNetworkRow {
  name: string;
  size: number;
  count: number;
  averageSize: number;
  /** Window bytes / timing length (bytes per second, honest for the round) */
  bytesPerSecond: number;
}

/** Sample ring capacity for the rate curve (oldest dropped past the cap). */
export const RATE_SAMPLE_CAP = 12;

/**
 * Rank rows by window bytes in one direction, largest first. Rows with no
 * traffic in that direction are dropped (a zero row is not a ranking member),
 * the result is capped, and rate is derived from the row's own timing length.
 */
export function rankByBytes(
  rows: NetworkProfileRow[],
  direction: 'send' | 'recv',
  timingLengthSeconds: number,
  limit = 10
): RankedNetworkRow[] {
  const seconds = timingLengthSeconds > 0 ? timingLengthSeconds : 1;
  return rows
    .map(row => {
      const size = direction === 'send' ? row.sendSize : row.recvSize;
      const count = direction === 'send' ? row.sendCount : row.recvCount;
      const averageSize =
        direction === 'send' ? row.sendAverageSize : row.recvAverageSize;
      return {
        name: row.name,
        size,
        count,
        averageSize,
        bytesPerSecond: size / seconds
      };
    })
    .filter(row => row.size > 0 || row.count > 0)
    .sort((left, right) => right.size - left.size)
    .slice(0, limit);
}

export interface AvgScatterPoint {
  name: string;
  sendAverageSize: number;
  recvAverageSize: number;
}

/**
 * Average packet size scatter: the top-N rows ranked by combined window
 * traffic, each carrying its MessageHandler lifetime average sizes.
 */
export function buildAvgScatter(
  rows: NetworkProfileRow[],
  limit = 10
): AvgScatterPoint[] {
  return [...rows]
    .sort(
      (left, right) =>
        right.sendSize + right.recvSize - (left.sendSize + left.recvSize)
    )
    .slice(0, limit)
    .map(row => ({
      name: row.name,
      sendAverageSize: row.sendAverageSize,
      recvAverageSize: row.recvAverageSize
    }));
}

/**
 * The fattest message of the sample: largest window send bytes, tie-broken by
 * recv bytes. An all-quiet sample yields null -- nothing is invented.
 */
export function fattestRow(rows: NetworkProfileRow[]): NetworkProfileRow | null {
  let best: NetworkProfileRow | null = null;
  for (const row of rows) {
    if (row.sendSize === 0 && row.recvSize === 0 && row.sendCount === 0 && row.recvCount === 0) {
      continue;
    }
    if (
      best === null ||
      row.sendSize + row.recvSize > best.sendSize + best.recvSize
    ) {
      best = row;
    }
  }
  return best;
}

/**
 * Rate series for one message name across samples: window send bytes divided
 * by that sample's timing length. A sample missing the name pushes null (the
 * curve pauses rather than inventing a point).
 */
export function sendRateSeries(
  samples: NetworkProfileSample[],
  name: string
): Array<number | null> {
  return samples.map(sample => {
    const row = sample.rows.find(candidate => candidate.name === name);
    if (!row) {
      return null;
    }
    const seconds = sample.timingLengthSeconds > 0 ? sample.timingLengthSeconds : 1;
    return row.sendSize / seconds;
  });
}

/** Push one sample into the rate ring, dropping the oldest past the cap. */
export function pushSample(samples: NetworkProfileSample[], sample: NetworkProfileSample): NetworkProfileSample[] {
  const next = [...samples, sample];
  return next.length > RATE_SAMPLE_CAP ? next.slice(next.length - RATE_SAMPLE_CAP) : next;
}
