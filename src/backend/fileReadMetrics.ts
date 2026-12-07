// IDE-MET-004: file read count and bytes read recording. Acceptance: one ordinary hover can be
// audited for the real disk range read (which files, how many bytes); bounded overhead when verbose recording is off.
// Design: the cumulative counters (reads/bytes) always do exactly two additions, zero allocation; details (path + bytes)
// enter a fixed-size ring buffer (capacity 256, oldest dropped when full) only when the verbose switch is on; off =
// cleared and no longer kept -- memory use is independent of the read count, this is how "bounded" is honoured.
// The disk-read entries of the language chain (entityMapping owner resolution / parameter gate / method location, definitionWorkspace
// types.xml/alias.xml, python def full-tree walk) uniformly go through readFileUtf8Recorded*
// bookkeeping; tests/audit faces reconcile with resetFileReadMetrics + getRecentFileReads.

import { getSharedFileTextCache } from './sharedFileTextCache';

export interface FileReadRecord {
  path: string;
  bytes: number;
}

/** Detail ring buffer capacity: oldest dropped beyond it (bounded memory, does not grow with read count) */
export const FILE_READ_RING_LIMIT = 256;

let totalReads = 0;
let totalBytes = 0;
let verbose = false;
let ring: FileReadRecord[] = [];

/** verbose on: per-read details recorded; off: details cleared, cumulative counters only (default off) */
export function setFileReadVerbose(enabled: boolean): void {
  verbose = enabled;
  if (!enabled) {
    ring = [];
  }
}

export function isFileReadVerbose(): boolean {
  return verbose;
}

/** Record one successful read; failed reads are not recorded (an incomplete read never enters the audit face) */
export function recordFileRead(path: string, bytes: number): void {
  totalReads += 1;
  totalBytes += bytes;
  if (verbose) {
    ring.push({ path, bytes });
    if (ring.length > FILE_READ_RING_LIMIT) {
      ring.splice(0, ring.length - FILE_READ_RING_LIMIT);
    }
  }
}

/** Cumulative counters (independent of verbose, always reconcilable) */
export function getFileReadTotals(): { reads: number; bytes: number } {
  return { reads: totalReads, bytes: totalBytes };
}

/** Recent read details; always empty when verbose is off */
export function getRecentFileReads(): readonly FileReadRecord[] {
  return ring;
}

/** Reset (for tests and per-operation audit: reset -> operation -> reconcile). The shared raw-text cache is cleared too:
 * the first read after reset must really hit the disk, so the audit criteria "reconcilable after reset" is not polluted by
 * cross-case cache hits. */
export function resetFileReadMetrics(): void {
  totalReads = 0;
  totalBytes = 0;
  ring = [];
  getSharedFileTextCache().clear();
}

/** Synchronous disk-read entry: recorded only when the read succeeds, exceptions thrown as is. Goes through the shared raw-text cache
 * since 2026-11-24 (stat-validated hit skips the read; a hit is not recorded = no disk read; failure clears the entry and throws as is). */
export function readFileSyncUtf8Recorded(path: string): string {
  const read = getSharedFileTextCache().readThroughSync(path);
  if (!read.fromCache) {
    recordFileRead(path, read.bytes);
  }
  return read.text;
}

/** Asynchronous disk-read entry (coroutine paths such as full-tree walk): recorded only when the read succeeds. Same shared cache (same path
 * concurrent reads merge into one flight, the joiners do not record twice). */
export async function readFileUtf8Recorded(path: string): Promise<string> {
  const read = await getSharedFileTextCache().readThroughAsync(path);
  if (!read.fromCache) {
    recordFileRead(path, read.bytes);
  }
  return read.text;
}

export interface RecordedFileSnapshotRead {
  readonly text: string;
  /** The fingerprint the read was validated against; absent when stat was unavailable (pure pass-through) */
  readonly mtimeMs?: number;
}

/** Snapshot-flavored sync entry (stat-cache batch B): the same shared cache and accounting as readFileSyncUtf8Recorded, but it hands
 * the read's own fingerprint through so the shared snapshot's disk leg takes the version identity from here — one stat instead of a
 * read + a second stat. Failure returns null (the snapshot's "unreadable" contract) instead of throwing. */
export function readFileSyncUtf8SnapshotRecorded(path: string): RecordedFileSnapshotRead | null {
  try {
    const read = getSharedFileTextCache().readThroughSync(path);
    if (!read.fromCache) {
      recordFileRead(path, read.bytes);
    }
    return { text: read.text, mtimeMs: read.mtimeMs };
  } catch {
    return null;
  }
}

/** Snapshot-flavored async entry: the same single cache and accounting criteria, fingerprint handed through, failure = null. */
export async function readFileUtf8SnapshotRecordedAsync(path: string): Promise<RecordedFileSnapshotRead | null> {
  try {
    const read = await getSharedFileTextCache().readThroughAsync(path);
    if (!read.fromCache) {
      recordFileRead(path, read.bytes);
    }
    return { text: read.text, mtimeMs: read.mtimeMs };
  } catch {
    return null;
  }
}
