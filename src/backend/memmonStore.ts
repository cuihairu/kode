/**
 * Memory-monitor sample persistence (MEMMON-RELIA-001 defect 3, shaped by the
 * MEMMON-STORE-001 benchmark report docs/acceptance-evidence/MEMMON-STORE-001.md):
 * `.kbengine/memmon/memmon.db` single-file SQLite (WAL, WITHOUT ROWID,
 * PRIMARY KEY (component, ts) — the measured winner) when the host runs
 * Node >= 22 (node:sqlite), falling back to `memmon.jsonl` on the same
 * directory with identical schema semantics on older hosts, and to null
 * (memory-only) when neither is writable — persistence must never drag the
 * extension down.
 *
 * Writes are buffered (flush at >= 64 records or 5 s, whichever first) so the
 * sampling path only pays an array push; the flush itself is a small prepared
 * transaction. Queries serve the panel history face (range reads) and the
 * startup backfill that reopens onto accumulated history.
 *
 * `downsample` from the report's interface sketch is intentionally NOT built:
 * the controller aggregates buckets in memory over queryRange results (at
 * most ~3600 rows per read), and an unconsumed method would be a
 * consumer-less abstraction (RUST-189/194/195 ruling).
 */

import fs from 'node:fs';
import path from 'node:path';

/** One stored sample (1 s resolution; seconds epoch). */
export interface MemmonSample {
  ts: number;
  /** Instance fullName (cellapp1). */
  component: string;
  rssKb: number;
  entities: number;
  watcherOk: 0 | 1;
}

/** Persistence face the controller consumes (SQLite or jsonl backend). */
export interface MetricsStore {
  readonly kind: 'sqlite' | 'jsonl';
  /** Buffer rows; auto-flushes at >= 64 records since the last flush. */
  write(samples: readonly MemmonSample[]): void;
  /** Range read for one component, ts in (fromTs, toTs], newest first. */
  queryRange(component: string, fromTs: number, toTs: number): MemmonSample[];
  /** Delete whole segments older than keepDays; returns rows removed. */
  prune(keepDays: number): number;
  /** Flush buffered rows now (also runs on the 5 s cadence). */
  flush(): void;
  close(): void;
}

/** Batch cadence shared by both backends (records / seconds). */
const FLUSH_RECORDS = 64;
const FLUSH_SECONDS = 5;
/** Retention sweep cadence (the controller schedules it hourly). */
const DB_FILE = 'memmon.db';
const JSONL_FILE = 'memmon.jsonl';

function nodeMajor(version: string = process.versions.node): number {
  return parseInt(version.split('.')[0] ?? '0', 10) || 0;
}

export interface CreateStoreOptions {
  /** Host-detection override for tests (e.g. 20 forces the jsonl fallback). */
  nodeMajor?: number;
  /** Clock override for prune cutoffs (tests); default Date.now. */
  nowMs?: () => number;
}

/**
 * Host-detecting factory: SQLite on Node >= 22, jsonl below or on any SQLite
 * failure, null when the directory itself is unusable (memory-only mode).
 */
export function createMetricsStore(dir: string, options: CreateStoreOptions = {}): MetricsStore | null {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return null;
  }
  const major = options.nodeMajor ?? nodeMajor();
  if (major >= 22) {
    try {
      return new SqliteMetricsStore(path.join(dir, DB_FILE));
    } catch {
      // node:sqlite can still be missing/broken on exotic builds — fall through.
    }
  }
  try {
    return new JsonlMetricsStore(path.join(dir, JSONL_FILE), options.nowMs);
  } catch {
    return null;
  }
}

interface SqliteStatement {
  run: (...args: unknown[]) => { changes?: number | bigint };
  all: (...args: unknown[]) => unknown;
}

interface SqliteDatabase {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
}

class SqliteMetricsStore implements MetricsStore {
  readonly kind = 'sqlite' as const;
  private buffer: MemmonSample[] = [];
  private insert: SqliteStatement;
  private selectRange: SqliteStatement;
  private pruneStmt: SqliteStatement;
  private readonly db: SqliteDatabase;
  private timer: NodeJS.Timeout | null = null;

  constructor(file: string) {
    // Lazy require keeps the module loadable on hosts without node:sqlite
    // (the factory only constructs this class when major >= 22, but the
    // import itself must not run on Node 20). Same lazy-require precedent as
    // defParser.ts / pythonProcess.ts.
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load: the module itself must import cleanly on Node 20 where node:sqlite does not exist
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (file: string) => SqliteDatabase;
    };
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    // Key order per MEMMON-STORE-001 measurement: (component, ts) clusters in
    // query order and never loses to (ts, component) on the panel's ranges.
    db.exec(`
      CREATE TABLE IF NOT EXISTS samples (
        ts INTEGER NOT NULL,
        component TEXT NOT NULL,
        rss_kb INTEGER NOT NULL,
        entities INTEGER NOT NULL,
        watcher_ok INTEGER NOT NULL,
        PRIMARY KEY (component, ts)
      ) WITHOUT ROWID
    `);
    db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.db = db;
    this.insert = db.prepare(
      'INSERT OR REPLACE INTO samples (ts, component, rss_kb, entities, watcher_ok) VALUES (?, ?, ?, ?, ?)'
    );
    this.selectRange = db.prepare(
      'SELECT ts, component, rss_kb, entities, watcher_ok FROM samples WHERE component = ? AND ts > ? AND ts <= ? ORDER BY ts DESC'
    );
    this.pruneStmt = db.prepare('DELETE FROM samples WHERE ts < ?');
    this.timer = setInterval(() => this.flush(), FLUSH_SECONDS * 1000);
    this.timer.unref?.();
  }

  write(samples: readonly MemmonSample[]): void {
    for (const sample of samples) {
      this.buffer.push(sample);
    }
    if (this.buffer.length >= FLUSH_RECORDS) {
      this.flush();
    }
  }

  flush(): void {
    if (this.buffer.length === 0) {
      return;
    }
    const batch = this.buffer;
    this.buffer = [];
    this.db.exec('BEGIN');
    try {
      for (const sample of batch) {
        this.insert.run(sample.ts, sample.component, sample.rssKb, sample.entities, sample.watcherOk);
      }
      this.db.exec('COMMIT');
    } catch {
      // Persistence is best-effort: drop the batch rather than throw into the
      // sampling path (the panel keeps drawing from memory).
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // rollback of a failed transaction is best-effort too
      }
    }
  }

  queryRange(component: string, fromTs: number, toTs: number): MemmonSample[] {
    const rows = this.selectRange.all(component, fromTs, toTs) as Array<{
      ts: number; component: string; rss_kb: number; entities: number; watcher_ok: number;
    }>;
    return rows.map(row => ({
      ts: row.ts,
      component: row.component,
      rssKb: row.rss_kb,
      entities: row.entities,
      watcherOk: row.watcher_ok ? 1 : 0
    }));
  }

  prune(keepDays: number): number {
    this.flush();
    const cutoff = Math.floor(Date.now() / 1000) - keepDays * 86400;
    const result = this.pruneStmt.run(cutoff);
    return Number(result.changes ?? 0);
  }

  close(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.flush();
    this.db.close();
  }
}

class JsonlMetricsStore implements MetricsStore {
  readonly kind = 'jsonl' as const;
  private buffer: MemmonSample[] = [];
  /**
   * Full-file cache built on the first query, tail-followed afterwards
   * (append-only file: read only the bytes past the last offset). jsonl is
   * the legacy-host fallback face, so the resident cache is acceptable.
   */
  private cache: MemmonSample[] | null = null;
  private cacheOffset = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly file: string, private readonly nowMs: () => number = Date.now) {
    this.timer = setInterval(() => this.flush(), FLUSH_SECONDS * 1000);
    this.timer.unref?.();
  }

  write(samples: readonly MemmonSample[]): void {
    for (const sample of samples) {
      this.buffer.push(sample);
    }
    if (this.buffer.length >= FLUSH_RECORDS) {
      this.flush();
    }
  }

  flush(): void {
    if (this.buffer.length === 0) {
      return;
    }
    const lines = this.buffer.map(sample => JSON.stringify(sample)).join('\n') + '\n';
    this.buffer = [];
    try {
      fs.appendFileSync(this.file, lines, 'utf8');
    } catch {
      // best-effort: a read-only workspace degrades to memory-only drawing
    }
  }

  private loadCache(): MemmonSample[] {
    let text = '';
    try {
      const stat = fs.statSync(this.file);
      if (this.cache !== null && stat.size > this.cacheOffset) {
        // Tail-follow: read only the appended bytes.
        const fd = fs.openSync(this.file, 'r');
        try {
          const length = stat.size - this.cacheOffset;
          const tail = Buffer.alloc(length);
          fs.readSync(fd, tail, 0, length, this.cacheOffset);
          text = tail.toString('utf8');
        } finally {
          fs.closeSync(fd);
        }
        this.cacheOffset = stat.size;
        for (const line of text.split('\n')) {
          this.parseLine(line, this.cache);
        }
        return this.cache;
      }
      // Fresh (or first) load.
      this.cacheOffset = stat.size;
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      this.cache = this.cache ?? [];
      return this.cache;
    }
    const parsed: MemmonSample[] = [];
    for (const line of text.split('\n')) {
      this.parseLine(line, parsed);
    }
    this.cache = parsed;
    return parsed;
  }

  private parseLine(line: string, into: MemmonSample[]): void {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }
    try {
      const row = JSON.parse(trimmed) as MemmonSample;
      if (
        typeof row.ts === 'number' &&
        typeof row.component === 'string' &&
        typeof row.rssKb === 'number' &&
        typeof row.entities === 'number'
      ) {
        into.push({ ...row, watcherOk: row.watcherOk ? 1 : 0 });
      }
    } catch {
      // skip torn lines (crash mid-append) — never fail the query
    }
  }

  queryRange(component: string, fromTs: number, toTs: number): MemmonSample[] {
    const cache = this.loadCache();
    return cache
      .filter(row => row.component === component && row.ts > fromTs && row.ts <= toTs)
      .sort((left, right) => right.ts - left.ts);
  }

  prune(keepDays: number): number {
    this.flush();
    const cutoff = Math.floor(this.nowMs() / 1000) - keepDays * 86400;
    const cache = this.loadCache();
    const kept = cache.filter(row => row.ts >= cutoff);
    const removed = cache.length - kept.length;
    if (removed > 0) {
      try {
        const text = kept.map(row => JSON.stringify(row)).join('\n') + '\n';
        fs.writeFileSync(this.file, text, 'utf8');
        this.cache = kept;
        this.cacheOffset = Buffer.byteLength(text, 'utf8');
      } catch {
        // keep the in-memory prune result even when the rewrite fails
      }
    }
    return removed;
  }

  close(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.flush();
  }
}
