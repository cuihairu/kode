// MEMMON-STORE-001 benchmark: 7 days of memmon samples in node:sqlite, timing the
// 60s/5m/1h range queries the memory monitor panel will issue (todo acceptance:
// "current SQLite measured: 7-day queries (60s/5m/1h tiers) all <200ms").
//
// Two candidate key orders are benched against each other, because the two tickets
// disagree on the primary key and the measurement should decide it:
//   schema A: PRIMARY KEY (ts, component)   -- MEMMON-RELIA-001 item 3 wording
//   schema B: PRIMARY KEY (component, ts)   -- clustering that matches the query
//              shape (one component, a time range) of the panel history view
// Both use WITHOUT ROWID (the store ticket's clustering requirement) and WAL.
//
// Volume follows the ticket's estimate: 4 components x 1 Hz x 7 days = 2,419,200
// rows per schema. Run: node scripts/memmon-store-bench.mjs [--dir <tmp dir>]
// The database files are deleted on exit unless --keep is passed.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const keep = args.includes('--keep');
const dirIndex = args.indexOf('--dir');
const dir = dirIndex >= 0 ? args[dirIndex + 1] : fs.mkdtempSync(path.join('/tmp', 'memmon-bench-'));

const COMPONENTS = ['baseapp1', 'cellapp1', 'dbmgr1', 'loginapp1'];
const SEVEN_DAYS_S = 7 * 24 * 3600;
const END_TS = 1_765_000_000; // fixed epoch base so runs are reproducible
const START_TS = END_TS - SEVEN_DAYS_S;

// Deterministic pseudo-random fill: rss walks a slow sine + jitter so range
// scans touch non-constant data and the query planner cannot shortcut.
const rssAt = (ts, componentIndex) => {
  const phase = (ts / 3600) + componentIndex * 1.7;
  return Math.round(180_000 + 30_000 * Math.sin(phase) + ((ts * 2654435761 + componentIndex * 40503) % 4096));
};

const windowQueries = (component) => [
  ['60s', 60],
  ['5m', 300],
  ['1h', 3600]
];

function createDb(file, tsFirst) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  const pk = tsFirst ? '(ts, component)' : '(component, ts)';
  db.exec(`
    CREATE TABLE samples (
      ts INTEGER NOT NULL,
      component TEXT NOT NULL,
      rss_kb INTEGER NOT NULL,
      entities INTEGER NOT NULL,
      watcher_ok INTEGER NOT NULL,
      PRIMARY KEY ${pk}
    ) WITHOUT ROWID
  `);
  return db;
}

function fill(db, tsFirst) {
  const insert = db.prepare(
    'INSERT INTO samples (ts, component, rss_kb, entities, watcher_ok) VALUES (?, ?, ?, ?, ?)'
  );
  db.exec('BEGIN');
  for (let ts = START_TS; ts <= END_TS; ts += 1) {
    for (let c = 0; c < COMPONENTS.length; c += 1) {
      insert.run(ts, COMPONENTS[c], rssAt(ts, c), c % 3, ts % 7 === 0 ? 0 : 1);
    }
    if ((ts - START_TS) % 86400 === 0) {
      process.stdout.write(`  filled day ${(ts - START_TS) / 86400}\n`);
    }
  }
  db.exec('COMMIT');
}

function timeRangeQuery(db, tsFirst, component, windowS, runs) {
  // Last-window range ending at END_TS, newest first (the panel renders the tail).
  const sql = tsFirst
    ? 'SELECT ts, component, rss_kb FROM samples WHERE ts > ? AND ts <= ? AND component = ? ORDER BY ts DESC'
    : 'SELECT ts, component, rss_kb FROM samples WHERE component = ? AND ts > ? AND ts <= ? ORDER BY ts DESC';
  const stmt = db.prepare(sql);
  const times = [];
  let rows = 0;
  for (let i = 0; i < runs; i += 1) {
    const t0 = process.hrtime.bigint();
    const result = tsFirst
      ? stmt.all(END_TS - windowS, END_TS, component)
      : stmt.all(component, END_TS - windowS, END_TS);
    rows = result.length;
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  return { rows, medianMs: times[Math.floor(times.length / 2)], maxMs: times[times.length - 1] };
}

function benchSchema(label, file, tsFirst) {
  console.log(`== schema ${label}: PRIMARY KEY ${tsFirst ? '(ts, component)' : '(component, ts)'} ==`);
  const db = createDb(file, tsFirst);
  const t0 = process.hrtime.bigint();
  fill(db, tsFirst);
  const fillS = Number(process.hrtime.bigint() - t0) / 1e9;
  const count = db.prepare('SELECT COUNT(*) AS n FROM samples').get().n;
  console.log(`rows=${count} fill=${fillS.toFixed(1)}s file=${(fs.statSync(file).size / 1e6).toFixed(1)}MB`);
  const results = {};
  for (const component of COMPONENTS) {
    for (const [name, windowS] of windowQueries(component)) {
      results[`${component}/${name}`] = timeRangeQuery(db, tsFirst, component, windowS, 20);
    }
  }
  db.close();
  return results;
}

const fileA = path.join(dir, 'bench-a.db');
const fileB = path.join(dir, 'bench-b.db');
const results = {
  A: benchSchema('A', fileA, true),
  B: benchSchema('B', fileB, false)
};

console.log('\n== per-query median ms (20 runs; acceptance bound: <200ms) ==');
let worst = 0;
for (const key of Object.keys(results.A)) {
  const a = results.A[key].medianMs;
  const b = results.B[key].medianMs;
  worst = Math.max(worst, a, b);
  console.log(
    `${key.padEnd(20)} A=${a.toFixed(2)}ms B=${b.toFixed(2)}ms rows=${results.A[key].rows}`
  );
}
console.log(`VERDICT worst-median=${worst.toFixed(2)}ms bound=200ms -> ${worst < 200 ? 'PASS' : 'FAIL'}`);

if (!keep) {
  fs.rmSync(dir, { recursive: true, force: true });
} else {
  console.log(`kept: ${dir}`);
}
