import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMetricsStore, type MemmonSample } from '../src/backend/memmonStore';

// Persistence store (MEMMON-RELIA-001 ③ / MEMMON-STORE-001): SQLite
// (node:sqlite, Node >= 22) with jsonl fallback on older hosts. The backend
// is host-detected by the factory, so the sqlite group skips on hosts that
// cannot load node:sqlite and the jsonl group forces nodeMajor: 20.

const dirs: string[] = [];
const newDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memmon-store-'));
  dirs.push(dir);
  return dir;
};

/** Teardown is best-effort: WAL/teardown races must never flake the gate. */
const rmBestEffort = async (dir: string): Promise<void> => {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    }
  }
};

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rmBestEffort(dir);
  }
});

const row = (ts: number, component: string, rssKb: number, watcherOk: 0 | 1 = 1): MemmonSample => ({
  ts,
  component,
  rssKb,
  entities: 1,
  watcherOk
});

// Production gate probe: whichever backend the factory picks on this host
// decides whether the sqlite group runs at all.
const sqliteOnHost = (() => {
  try {
    const dir = newDir();
    const store = createMetricsStore(dir);
    const ok = store?.kind === 'sqlite';
    store?.close();
    return ok;
  } catch {
    return false;
  }
})();

describe.skipIf(!sqliteOnHost)('memmon store: sqlite backend', () => {
  it('roundtrips rows newest-first with strict (fromTs, toTs] bounds', () => {
    const store = createMetricsStore(newDir());
    expect(store?.kind).toBe('sqlite');
    store?.write([row(100, 'cellapp1', 100), row(200, 'cellapp2', 999), row(150, 'cellapp1', 150), row(300, 'baseapp1', 300)]);
    store?.flush();
    expect(store?.queryRange('cellapp1', 99, 300)).toEqual([row(150, 'cellapp1', 150), row(100, 'cellapp1', 100)]);
    // other components never leak into the read
    expect(store?.queryRange('baseapp1', 0, 1000)).toEqual([row(300, 'baseapp1', 300)]);
  });

  it('INSERT OR REPLACE: same (component, ts) keeps the newest value once', () => {
    const store = createMetricsStore(newDir());
    store?.write([row(500, 'cellapp1', 1000)]);
    store?.flush();
    store?.write([row(500, 'cellapp1', 1111)]);
    store?.flush();
    expect(store?.queryRange('cellapp1', 0, 1000)).toEqual([row(500, 'cellapp1', 1111)]);
  });

  it('buffers writes and auto-flushes at 64 records', () => {
    const store = createMetricsStore(newDir());
    for (let ts = 1; ts <= 64; ts++) {
      store?.write([row(ts, 'cellapp1', ts)]);
    }
    // the 64-record batch flushed itself into the database
    expect(store?.queryRange('cellapp1', 0, 1000)).toHaveLength(64);
    store?.write([row(65, 'cellapp1', 65)]);
    // row 65 still rides the buffer until an explicit flush
    expect(store?.queryRange('cellapp1', 0, 1000)).toHaveLength(64);
    store?.flush();
    expect(store?.queryRange('cellapp1', 0, 1000)).toHaveLength(65);
  });

  it('prune removes only rows older than the retention window', () => {
    const store = createMetricsStore(newDir());
    const nowS = Math.floor(Date.now() / 1000);
    store?.write([row(nowS - 3 * 86400, 'cellapp1', 1), row(nowS, 'cellapp1', 2)]);
    store?.flush();
    expect(store?.prune(2)).toBe(1);
    expect(store?.queryRange('cellapp1', 0, nowS + 1)).toEqual([row(nowS, 'cellapp1', 2)]);
    expect(store?.prune(2)).toBe(0);
  });

  it('history survives close + reopen (the backfill face)', () => {
    const dir = newDir();
    const store = createMetricsStore(dir);
    store?.write([row(10, 'cellapp1', 100), row(20, 'cellapp1', 200), row(30, 'cellapp1', 300)]);
    store?.close(); // close flushes the pending buffer
    const reopened = createMetricsStore(dir);
    expect(reopened?.queryRange('cellapp1', 0, 100)).toEqual([
      row(30, 'cellapp1', 300),
      row(20, 'cellapp1', 200),
      row(10, 'cellapp1', 100)
    ]);
    reopened?.close();
    expect(fs.existsSync(path.join(dir, 'memmon.db'))).toBe(true);
  });
});

describe('memmon store: jsonl fallback (nodeMajor 20)', () => {
  it('roundtrips rows newest-first with strict bounds; file is json lines', () => {
    const dir = newDir();
    const store = createMetricsStore(dir, { nodeMajor: 20 });
    expect(store?.kind).toBe('jsonl');
    store?.write([row(100, 'cellapp1', 100), row(200, 'cellapp2', 999), row(150, 'cellapp1', 150)]);
    store?.flush();
    expect(store?.queryRange('cellapp1', 99, 300)).toEqual([row(150, 'cellapp1', 150), row(100, 'cellapp1', 100)]);
    const lines = fs.readFileSync(path.join(dir, 'memmon.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ ts: 100, component: 'cellapp1' });
  });

  it('buffers writes and auto-flushes at 64 records', () => {
    const dir = newDir();
    const store = createMetricsStore(dir, { nodeMajor: 20 });
    for (let ts = 1; ts <= 64; ts++) {
      store?.write([row(ts, 'cellapp1', ts)]);
    }
    const lines = fs.readFileSync(path.join(dir, 'memmon.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(64);
  });

  it('a torn line (crash mid-append) is skipped, never fails the query', () => {
    const dir = newDir();
    const store = createMetricsStore(dir, { nodeMajor: 20 });
    store?.write([row(100, 'cellapp1', 100), row(200, 'cellapp1', 200)]);
    store?.flush();
    fs.appendFileSync(path.join(dir, 'memmon.jsonl'), '{"ts":999,"component":"cellapp1","rss', 'utf8');
    expect(store?.queryRange('cellapp1', 0, 1000)).toEqual([row(200, 'cellapp1', 200), row(100, 'cellapp1', 100)]);
  });

  it('tail-follows appended bytes on repeat queries', () => {
    const store = createMetricsStore(newDir(), { nodeMajor: 20 });
    store?.write([row(100, 'cellapp1', 100)]);
    store?.flush();
    expect(store?.queryRange('cellapp1', 0, 1000)).toHaveLength(1);
    store?.write([row(200, 'cellapp1', 200)]);
    store?.flush();
    // second read only parses the appended tail, still returns both rows
    expect(store?.queryRange('cellapp1', 0, 1000)).toHaveLength(2);
  });

  it('prune rewrites the file under the supplied clock', () => {
    const dir = newDir();
    const nowMs = 1_700_000_000_000;
    const nowS = Math.floor(nowMs / 1000);
    const store = createMetricsStore(dir, { nodeMajor: 20, nowMs: () => nowMs });
    store?.write([row(nowS - 3 * 86400, 'cellapp1', 1), row(nowS, 'cellapp1', 2)]);
    store?.flush();
    expect(store?.prune(2)).toBe(1);
    expect(store?.queryRange('cellapp1', 0, nowS + 1)).toEqual([row(nowS, 'cellapp1', 2)]);
    const lines = fs.readFileSync(path.join(dir, 'memmon.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
  });

  it('an unwritable target never throws into the sampling path', () => {
    const dir = newDir();
    // memmon.jsonl occupied by a directory: every append fails with EISDIR
    fs.mkdirSync(path.join(dir, 'memmon.jsonl'));
    const store = createMetricsStore(dir, { nodeMajor: 20 });
    expect(() => {
      store?.write([row(100, 'cellapp1', 100)]);
      store?.flush();
      store?.write([row(200, 'cellapp1', 200)]);
      store?.flush();
    }).not.toThrow();
    expect(store?.queryRange('cellapp1', 0, 1000)).toEqual([]);
    expect(() => store?.close()).not.toThrow();
  });
});

describe('createMetricsStore factory', () => {
  it('a blocked directory degrades to null (memory-only mode)', () => {
    const dir = newDir();
    const blocker = path.join(dir, 'wall');
    fs.writeFileSync(blocker, 'x', 'utf8');
    // mkdir under a regular file fails -> no store, no throw
    expect(createMetricsStore(path.join(blocker, 'memmon'))).toBeNull();
  });

  it('creates the directory tree on demand', () => {
    const dir = newDir();
    const store = createMetricsStore(path.join(dir, 'a', 'b', 'memmon'));
    expect(store).not.toBeNull();
    store?.close();
  });
});
