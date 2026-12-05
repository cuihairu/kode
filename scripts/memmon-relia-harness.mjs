#!/usr/bin/env node
/**
 * MEMMON-RELIA-001 real-machine harness: drives the COMPILED production
 * controller (out/memoryMonitorController.js) against a live demo engine
 * with the real ComponentMetricsSource (machine UDP discovery :20086 +
 * watcher TCP) and the real sqlite store. The panel webview is not involved
 * — every post() the controller would hand the webview is appended to an
 * NDJSON evidence log instead.
 *
 * Legs (subcommands):
 *   sample <seconds>       baseline sampling; store writes + window posts
 *   reopen                 controller B on the same store dir: history backfill
 *   killwatch <sec> <c>    stop consuming samples of <c> after <sec> (simulated
 *                          component death): sticky -> stale -> err within 30s
 *
 * Output: evidence NDJSON one message per line + a final SUMMARY line.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { MemoryMonitorController } = require('../out/memoryMonitorController.js');
const { ComponentMetricsSource } = require('../out/backend/componentMetricsSource.js');
const { createMetricsStore } = require('../out/backend/memmonStore.js');

const [, , leg, arg1, arg2] = process.argv;
if (leg === undefined) {
  console.error('usage: memmon-relia-harness.mjs <sample|reopen|killwatch> [args]');
  process.exit(2);
}

const evidenceDir = process.env.MEMMON_EVIDENCE_DIR ?? '/tmp/memmon-relia';
fs.mkdirSync(evidenceDir, { recursive: true });
const storeDir = path.join(evidenceDir, '.kbengine', 'memmon');
const ndjson = path.join(evidenceDir, `posts-${leg}-${Date.now()}.ndjson`);
const stream = fs.createWriteStream(ndjson);
let postCount = 0;
const post = message => {
  postCount += 1;
  stream.write(`${JSON.stringify(message)}\n`);
};

const store = createMetricsStore(storeDir);
const source = new ComponentMetricsSource();
const controller = new MemoryMonitorController({
  resolveTargets: () => ['baseapp', 'cellapp', 'machine'],
  getSampleHz: () => 1,
  post,
  createSource: () => source,
  formatUnavailable: error => (error !== null ? error.message : 'UNAVAILABLE:none'),
  getWindowSeconds: () => 300,
  getRetentionDays: () => 7,
  getLeakThresholdMbPer5Min: () => 10,
  createStore: () => store
});

const summary = fields => {
  stream.write(`${JSON.stringify({ command: 'SUMMARY', leg, ndjson, postCount, ...fields })}\n`);
  console.log(JSON.stringify({ leg, ndjson, postCount, ...fields }));
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const main = async () => {
if (leg === 'sample') {
  const seconds = Number(arg1 ?? 60);
  controller.start();
  await sleep(seconds * 1000);
  const storeRows = store.queryRange('cellapp1', 0, Math.floor(Date.now() / 1000) + 1).length;
  summary({ seconds, storeDir, storeRows, dbFile: fs.existsSync(path.join(storeDir, 'memmon.db')) });
  controller.dispose();
} else if (leg === 'leak') {
  // Telnet-driven RSS growth happens OUTSIDE this process; this leg only
  // samples and reports the leak posts with their latency vs leg start.
  const seconds = Number(arg1 ?? 480);
  const startedAt = Date.now();
  controller.start();
  let leakAtMs = null;
  let leakPayload = null;
  while (Date.now() - startedAt < seconds * 1000 && leakAtMs === null) {
    await sleep(1000);
    const lines = fs.readFileSync(ndjson, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    const leak = lines.find(message => message.command === 'leak' && message.active === true);
    if (leak) {
      leakAtMs = Date.now() - startedAt;
      leakPayload = leak;
    }
  }
  summary({ seconds, leakWithinMs: leakAtMs, leakPayload });
  controller.dispose();
} else if (leg === 'reopen') {
  // No fresh sampling of history: controller B backfills from the store on
  // the first scan and the FIRST window post must already carry rows.
  controller.start();
  await sleep(5000);
  const lines = fs.readFileSync(ndjson, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const firstWindow = lines.find(message => message.command === 'window');
  const backfilled = Array.isArray(firstWindow?.rssKb) && firstWindow.rssKb.length > 1;
  summary({ firstWindowPoints: firstWindow?.rssKb?.length ?? 0, backfilled });
  controller.dispose();
} else if (leg === 'killwatch') {
  // REAL component death: sample for <sec>s, SIGKILL one cellapp engine
  // process, then watch the dot face — cellapp1 goes stale (sticky keep,
  // ~10s), the #down placeholder replaces it with an err dot (<30s).
  const seconds = Number(arg1 ?? 10);
  const { execSync } = await import('node:child_process');
  controller.start();
  await sleep(seconds * 1000);
  const alive = execSync('pgrep -x cellapp', { encoding: 'utf8' }).trim().split('\n');
  if (alive.length === 0 || !alive[0]) {
    summary({ error: 'no cellapp process found' });
    controller.dispose();
    stream.end();
    return;
  }
  const killedPid = Number(alive[0]);
  process.kill(killedPid, 'SIGKILL');
  const dieAt = Date.now();
  let staleAtMs = null;
  let errAtMs = null;
  while (Date.now() - dieAt < 60_000 && (staleAtMs === null || errAtMs === null)) {
    await sleep(500);
    const lines = fs.readFileSync(ndjson, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    for (const message of lines) {
      if (message.command !== 'status') {
        continue;
      }
      if (message.states?.cellapp1 === 'stale' && staleAtMs === null) {
        staleAtMs = Date.now() - dieAt;
      }
      if (message.states?.['cellapp#down'] === 'err' && errAtMs === null) {
        errAtMs = Date.now() - dieAt;
      }
    }
  }
  summary({ killedPid, staleWithinMs: staleAtMs, errWithinMs: errAtMs });
  controller.dispose();
  return;
} else {
  console.error(`unknown leg ${leg}`);
  process.exit(2);
}
};

await main();
stream.end();
