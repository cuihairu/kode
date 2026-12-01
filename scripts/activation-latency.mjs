#!/usr/bin/env node
// RUST-022 measured extension activation segment (RUST-022 remainder, previously recorded as Untested by PERF-005).
//
// Method: open a real VS Code N times in a row on the same compiled output (xvfb), each time with a **fresh user-data**
// cold start (no cache, no warm state), read the host's own exthost.log and parse out the activation segment timestamps.
// All measurements come from host log timestamps (host-side evidence); no in-extension instrumentation is introduced.
//
// Usage:
//   node scripts/activation-latency.mjs [--runs 5] [--out docs/perf/activation-run.txt]
// Requires out/ to be compiled (`pnpm run compile && tsc -p tsconfig.mocha.json`),
// wrap this script with xvfb-run -a when there is no display environment.
//
// Honest boundary: the host log has no activate() return timestamp, so the derived activateToEager is the
// "activation entry -> startup activation fully complete" measure (a host-provable lower bound), not the exact cost of the extension's synchronous body.

import { execFileSync } from 'child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const EXT_ID = 'cuihairu.kode-kbengine';

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const runs = Number(argValue('--runs', '5'));
const outFile = argValue('--out', 'docs/perf/activation-run.txt');

// lazily load the parsing core (compiled output in out/; a static top-level import in the script would fail outright when not compiled)
const loadParser = async () => import(join(process.cwd(), 'out', 'backend', 'activationTiming.js'));

const buffer = [];
const emit = (text) => {
  process.stdout.write(text + '\n');
  buffer.push(text);
};

const percentile = (samples, rank) => {
  if (samples.length === 0) { return null; }
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(rank * samples.length) - 1));
  return Math.round(sorted[index] * 100) / 100;
};

// user-data/logs/<timestamp>/window1/exthost/exthost.log
const findExthostLog = (userDataDir) => {
  const logsRoot = join(userDataDir, 'logs');
  if (!existsSync(logsRoot)) { return null; }
  for (const dir of readdirSync(logsRoot).sort().reverse()) {
    const candidate = join(logsRoot, dir, 'window1', 'exthost', 'exthost.log');
    if (existsSync(candidate)) { return candidate; }
  }
  return null;
};

const main = async () => {
  const entry = join(process.cwd(), 'out', 'test', 'electron', 'runTest.js');
  if (!existsSync(entry)) {
    console.error('缺少已编译入口 out/test/electron/runTest.js(先跑 pnpm run compile 与 tsc -p tsconfig.mocha.json)');
    return 1;
  }
  const parser = await loadParser();

  emit(`# RUST-022 extension activation 段实测`);
  emit(`# runs=${runs} date=${new Date().toISOString()}`);
  try {
    emit(`# loadavg=${readFileSync('/proc/loadavg', 'utf8').trim()}`);
  } catch {
    emit(`# loadavg=n/a (非 Linux)`);
  }
  emit(`# 口径:宿主日志时间戳(每次全新 user-data 冷启)。`);
  emit(`# 非 activate() 同步体精确耗时(那需扩展内埋点,见 docs/perf/2026-11-07-activation-views-first.md)。`);
  emit(`# activateToEager 若带 trailingStartup>0 则是混合窗(含其他扩展激活体),`);
  emit(`# 不可单读本扩展——两者必须同看。`);

  const samples = { hostStartToActivateMs: [], activateToEagerMs: [], hostStartToEagerMs: [] };
  const events = new Set();
  const trailingCounts = [];

  for (let i = 1; i <= runs; i += 1) {
    const userDataDir = mkdtempSync(join(tmpdir(), 'kode-activation-ud-'));
    const startedAt = Date.now();
    try {
      execFileSync(process.execPath, [entry, '--demo'], {
        env: { ...process.env, KODE_ACTIVATION_BENCH_UD: userDataDir },
        stdio: 'ignore',
        timeout: 900_000
      });
    } catch (error) {
      emit(`run#${i}: 宿主运行失败(${error?.message ? String(error.message).slice(0, 120) : 'unknown'}),跳过`);
      rmSync(userDataDir, { recursive: true, force: true });
      continue;
    }
    const wallMs = Date.now() - startedAt;

    const logPath = findExthostLog(userDataDir);
    const parsed = logPath ? parser.parseActivationLog(readFileSync(logPath, 'utf8'), EXT_ID) : null;
    rmSync(userDataDir, { recursive: true, force: true });

    if (!parsed) {
      emit(`run#${i}: 宿主日志里无 ${EXT_ID} 激活行(运行 ${wallMs}ms),跳过`);
      continue;
    }
    events.add(parsed.activationEvent ?? '(none)');
    const {
      hostStartToActivateMs,
      activateToEagerMs,
      hostStartToEagerMs,
      trailingStartupActivations
    } = parsed.derived;
    if (hostStartToActivateMs !== null) { samples.hostStartToActivateMs.push(hostStartToActivateMs); }
    if (activateToEagerMs !== null) { samples.activateToEagerMs.push(activateToEagerMs); }
    if (hostStartToEagerMs !== null) { samples.hostStartToEagerMs.push(hostStartToEagerMs); }
    trailingCounts.push(trailingStartupActivations);
    emit(
      `run#${i}: hostStartToActivate=${hostStartToActivateMs ?? 'n/a'}ms `
      + `activateToEager=${activateToEagerMs ?? 'n/a'}ms `
      + `hostStartToEager=${hostStartToEagerMs ?? 'n/a'}ms `
      + `trailingStartup=${trailingStartupActivations} (wall=${wallMs}ms)`
    );
  }

  emit('');
  for (const [name, values] of [
    ['hostStartToActivateMs', samples.hostStartToActivateMs],
    ['activateToEagerMs', samples.activateToEagerMs],
    ['hostStartToEagerMs', samples.hostStartToEagerMs]
  ]) {
    if (values.length === 0) {
      emit(`METRIC ${name}: no sample`);
      continue;
    }
    emit(
      `METRIC ${name}: n=${values.length} p50=${percentile(values, 0.5)}ms `
      + `p90=${percentile(values, 0.9)}ms max=${percentile(values, 1)}ms min=${percentile(values, 0)}ms`
    );
  }
  emit(`ACTIVATION_EVENT: ${[...events].join(' | ')}`);
  emit(`TRAILING_STARTUP_ACTIVATIONS: ${trailingCounts.length === 0 ? 'n/a' : `${Math.min(...trailingCounts)}-${Math.max(...trailingCounts)}`}`);
  appendFileSync(outFile, buffer.join('\n') + '\n');
  return 0;
};

main()
  .then(code => process.exit(code ?? 0))
  .catch(error => {
    console.error('activation 测量失败:', error);
    process.exit(1);
  });
