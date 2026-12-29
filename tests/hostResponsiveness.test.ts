import { expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { BackgroundPool, measureSync, monitorHost, prioritizeDebugAttach, interactionActive } from '../src/backend/hostResponsiveness';
import { ProjectionHost } from '../src/backend/configProjectionHost';
import { projectConfig } from '../src/backend/configProjection';
import { CONFIG_DATA_SETTINGS_DEFAULT } from '../src/configDataMutation';
import { DEMO_ASSETS_ROOT } from './helpers/demoAssets';

it('rate limits host alerts and reports sync sites only above 50ms', () => {
  vi.useFakeTimers();
  let clock = 0;
  const lines: string[] = [];
  const monitor = monitorHost(line => lines.push(line), () => clock);
  try {
    clock = 250;
    vi.advanceTimersByTime(250);
    expect(lines).toEqual([]);
    for (let i = 0; i < 2; i++) {
      clock += 400;
      vi.advanceTimersByTime(250);
      measureSync('short', () => vi.advanceTimersByTime(50));
      measureSync('long', () => vi.advanceTimersByTime(51));
    }
    expect(lines).toEqual(['Host lag=150ms', 'Host slow sync site=long elapsed=51ms']);
    monitor.dispose();
    clock += 10000;
    vi.advanceTimersByTime(10000);
    expect(lines).toHaveLength(2);
  } finally { monitor.dispose(); vi.useRealTimers(); }
});

it('drains one background lane under interaction then resumes bounded parallel reads after errors', async () => {
  let busy = true;
  const pool = new BackgroundPool(() => busy);
  let count = 0;
  let peak = 0;
  const jobs = Array.from({ length: 18 }, (_, i) => pool.run(async () => {
    peak = Math.max(peak, ++count);
    await new Promise<void>(resolve => setImmediate(resolve));
    count--;
    if (i === 3) { expect(peak).toBe(1); busy = false; throw new Error('read failed'); }
    return i;
  }));
  const results = await Promise.allSettled(jobs);
  expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
  expect(peak).toBe(6);
  expect(count).toBe(0);
});

it('bundled config worker preserves demo projections, cancellation and incremental state while host ticks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kode-projection-'));
  const file = join(dir, 'pythonParserWorker.js');
  const host = new ProjectionHost(file);
  try {
    await build({ entryPoints: ['src/pythonParserWorker.ts'], outfile: file, bundle: true, platform: 'node', target: 'node18' });
    const table = 'scripts/data/config/GameTables.py';
    const job = { root: dir, declarations: [], settings: CONFIG_DATA_SETTINGS_DEFAULT, sources: [
      { file: table, text: readFileSync(join(DEMO_ASSETS_ROOT, table), 'utf8') },
      { file: 'scripts/data/config/__init__.py',
        text: 'from .GameTables import GAME_ITEMS\nINDEX = {}\nfor k,row in GAME_ITEMS.items():\n    INDEX[k] = row\n' }
    ] };
    const expected = await projectConfig(job, () => false);
    expect(expected.diagnostics.parsed).toBe(2);
    const hot = await projectConfig(job, () => false);
    expect(hot.diagnostics.parsed).toBe(0);
    expect(hot.diagnostics.schema).toEqual(expected.diagnostics.schema);
    expect(hot.shadowTargets).toEqual(expected.shadowTargets);
    const edited = await projectConfig({ ...job, sources: [job.sources[0], {
      ...job.sources[1], text: job.sources[1].text + '\n# edit'
    }] }, () => false);
    expect(edited.diagnostics.parsed).toBe(1);
    job.settings = new Proxy({ ...job.settings, configDirGlobs: new Proxy(job.settings.configDirGlobs, {}) }, {});
    expect(expected.snapshot.recomputed.size).toBeGreaterThan(0);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 2);
    try { expect(await host.run(job, () => false)).toEqual(expected); }
    finally { clearInterval(timer); }
    expect(ticks).toBeGreaterThan(0);
    if (process.env.KODE_HOST_BENCH) {
      // Compare equal cold inputs. Observe the longest host callback gap, including
      // the first synchronous section and final microtask before the next timer.
      const many = { ...job, root: dir + '-bulk', sources: [job.sources[0],
        ...Array.from({ length: 100 }, (_, i) => ({ ...job.sources[1], file: 'scripts/data/config/cache' + i + '.py' }))] };
      for (const mode of ['inline', 'worker']) {
        const start = performance.now();
        let last = start;
        let gap = 0;
        const sample = () => {
          const now = performance.now();
          gap = Math.max(gap, now - last);
          last = now;
        };
        const probe = setInterval(sample, 5);
        try {
          const result = await (mode === 'inline' ? projectConfig(many, () => false) : host.run(many, () => false));
          sample();
          console.log({ mode, totalMs: Math.round(last - start), maxGapMs: Math.round(gap), modules: result.snapshot.recomputed.size });
        } finally { clearInterval(probe); }
      }
    }
    expect((await host.run(job, () => false)).snapshot.rounds).toBe(0);
    host.forget(dir);
    let cancelled = false;
    const stale = host.run(job, () => cancelled);
    await Promise.resolve();
    cancelled = true;
    await expect(stale).rejects.toThrow('cancelled');
    host.dispose();
    expect(await host.run(job, () => false)).toEqual(expected);
  } finally { host.dispose(); rmSync(dir, { recursive: true, force: true }); }
}, 20000);

it('opens a bounded pre-substitution window without changing debugpy process selection', () => {
  vi.useFakeTimers();
  try {
    const config = Object.freeze({ request: 'attach', processId: '${command:pickProcess}' });
    expect(prioritizeDebugAttach({ request: 'launch' })).toEqual({ request: 'launch' });
    expect(interactionActive()).toBe(false);
    expect(prioritizeDebugAttach(config)).toBe(config);
    expect(interactionActive()).toBe(true);
    vi.advanceTimersByTime(1501);
    expect(interactionActive()).toBe(false);
  } finally { vi.useRealTimers(); }
});
