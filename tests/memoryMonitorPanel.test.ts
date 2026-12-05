import { describe, expect, it, vi } from 'vitest';
import {
  bucketForRange,
  capacityFor,
  computeYRange,
  expandTargets,
  FROZEN_BEATS,
  HEARTBEAT_DEAD_BEATS,
  MemoryMonitorController,
  MEMORY_WINDOW_DEFAULT_SECONDS,
  MemorySampleWindow,
  PANEL_RANGES_S,
  STICKY_KEEP_MS,
  type LeakAlert,
  type MemoryMonitorDeps,
  type MemoryMonitorTarget,
  type MetricsSourceLike
} from '../src/memoryMonitorPanel';
import type { MemmonSample, MetricsStore } from '../src/backend/memmonStore';
import type { ComponentSample, ComponentScan } from '../src/backend/componentMetricsSource';

// Memory monitor controller state machine (MEMMON-002 shared data face):
// target expansion (configured types x discovered instances), 500ms sample
// beats gated by fresh sampleHz, parallel per-instance windows (select never
// clears), dot semantics (ok=watcher / warn=machine-only / err=absent),
// pool-chip honesty (hidden when the watcher is silent), pause/clear,
// unavailable face. The vscode webview shell is not exercised here (DOM
// contract, per task spec webview DOM is not unit-tested).

// ---------------------------------------------------------------------------
// Harnesses
// ---------------------------------------------------------------------------

/** Manual timer wheel: fires callbacks on demand, records intervals/ms */
class TimerHarness {
  private next = 1;
  private readonly entries = new Map<number, { cb: () => void; ms: number; cleared: boolean }>();

  readonly setInterval = vi.fn((cb: () => void, ms: number) => {
    const id = this.next++;
    this.entries.set(id, { cb, ms, cleared: false });
    return id;
  });

  readonly clearInterval = vi.fn((handle: unknown) => {
    const entry = this.entries.get(handle as number);
    if (entry) {
      entry.cleared = true;
    }
  });

  fire(handle: unknown): void {
    const entry = this.entries.get(handle as number);
    if (entry && !entry.cleared) {
      entry.cb();
    }
  }

  /** most recently armed timer handle */
  lastHandle(): number {
    return this.next - 1;
  }

  /** latest live handle armed with exactly this interval ms (500 = sample beat) */
  handleWithMs(ms: number): number {
    let found: number | null = null;
    for (const [id, entry] of [...this.entries]) {
      if (!entry.cleared && entry.ms === ms) {
        found = id;
      }
    }
    return found ?? -1;
  }

  activeCount(): number {
    return [...this.entries.values()].filter(entry => !entry.cleared).length;
  }
}

/** Manual source double: scan/error fan-out under test control */
class FakeSource implements MetricsSourceLike {
  refreshCount = 0;
  disposed = false;
  inFlight = false;
  private readonly scanListeners: Array<(scan: ComponentScan) => void> = [];
  private readonly errorListeners: Array<(error: Error) => void> = [];

  async refreshOnce(): Promise<ComponentScan | null> {
    this.refreshCount += 1;
    if (this.inFlight) {
      return null;
    }
    return null;
  }

  addScanListener(listener: (scan: ComponentScan) => void): () => void {
    this.scanListeners.push(listener);
    return () => {
      const index = this.scanListeners.indexOf(listener);
      if (index >= 0) {
        this.scanListeners.splice(index, 1);
      }
    };
  }

  addErrorListener(listener: (error: Error) => void): () => void {
    this.errorListeners.push(listener);
    return () => {
      const index = this.errorListeners.indexOf(listener);
      if (index >= 0) {
        this.errorListeners.splice(index, 1);
      }
    };
  }

  emitScan(scan: ComponentScan): void {
    for (const listener of [...this.scanListeners]) {
      listener(scan);
    }
  }

  emitError(error: Error): void {
    for (const listener of [...this.errorListeners]) {
      listener(error);
    }
  }

  dispose(): void {
    this.disposed = true;
  }
}

const flush = async (): Promise<void> => {
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let sampleSeq = 0;
const makeSample = (overrides: Partial<ComponentSample> = {}): ComponentSample => {
  sampleSeq += 1;
  return {
    component: 'cellapp1',
    componentType: 5,
    componentTypeName: 'cellapp',
    componentID: sampleSeq,
    pid: 1000 + sampleSeq,
    internalAddress: '127.0.0.1:20010',
    cpu: 1.5,
    rssKb: 51200,
    memPercent: 3.2,
    load: 0.4,
    entityCount: 7,
    connections: 0,
    uptime: 120,
    messagesPerSecond: 30,
    objectPools: [
      { type: 'Witness', size: 2, memoryBytes: 2048 },
      { type: 'EntityRef', size: 5, memoryBytes: 5120 }
    ],
    poolsAvailable: true,
    watcherResponded: true,
    rootValues: {},
    statsValues: {},
    witnessPoolValues: { size: 2, memory: 2048 },
    entityRefPoolValues: { size: 5, memory: 5120 },
    info: {
      uid: 0,
      username: 'demo',
      componentType: 5,
      componentID: BigInt(sampleSeq),
      componentIDEx: 0n,
      globalOrderID: 1,
      groupOrderID: 1,
      genuuidSections: 0,
      intaddr: '127.0.0.1',
      intport: 20010,
      extaddr: '',
      extport: 0,
      extaddrEx: '',
      pid: 1000 + sampleSeq,
      cpu: 1.5,
      mem: 3.2,
      usedmem: 52428800,
      state: 1,
      machineID: 0,
      extradata: 7n,
      extradata1: 0n,
      extradata2: 0n,
      extradata3: 0n,
      backaddr: 0,
      backport: 0,
      componentName: 'cellapp',
      fullName: 'cellapp1'
    },
    ...overrides
  };
};

interface Rig {
  controller: MemoryMonitorController;
  timers: TimerHarness;
  source: FakeSource;
  posts: Array<Record<string, unknown>>;
  /** Controller clock (deterministic; setScan advances it per scan). */
  nowMs(): number;
  /** advanceMs lets slope tests stamp scans at 15s cadence instead of 1s. */
  setScan(samples: ComponentSample[], advanceMs?: number): void;
  scanError(error: Error): void;
  sampleTimerHandle(): unknown;
}

const makeRig = (
  overrides: Partial<MemoryMonitorDeps> = {},
  hz = 1,
  configured = ['baseapp', 'cellapp']
): Rig => {
  const timers = new TimerHarness();
  const source = new FakeSource();
  const posts: Array<Record<string, unknown>> = [];
  // Deterministic clock aligned to a 30s bucket boundary (ts 1700000010) so
  // bucket-aggregation tests can predict bucket membership exactly.
  let clockMs = 1_700_000_010_000;
  const controller = new MemoryMonitorController({
    resolveTargets: () => configured,
    getSampleHz: () => hz,
    post: message => posts.push(message as Record<string, unknown>),
    createSource: () => source,
    formatUnavailable: error =>
      error !== null ? `UNAVAILABLE:${error.message}` : 'UNAVAILABLE:none',
    nowMs: () => clockMs,
    timers,
    ...overrides
  });
  const pushScan = (samples: ComponentSample[], advanceMs = 1000): void => {
    clockMs += advanceMs; // each scan lands one step later (default 1Hz cadence)
    source.emitScan({ samples, discoveredCount: samples.length });
  };
  return {
    controller,
    timers,
    source,
    posts,
    nowMs: () => clockMs,
    setScan: pushScan,
    scanError: error => source.emitError(error),
    sampleTimerHandle: () => timers.handleWithMs(500)
  };
};

const commandsOf = (posts: Array<Record<string, unknown>>): string[] =>
  posts.map(post => String(post.command));

const lastOf = (
  posts: Array<Record<string, unknown>>,
  command: string
): Record<string, unknown> | undefined =>
  posts.filter(post => post.command === command).pop();

// ---------------------------------------------------------------------------
// Pure core: window + range
// ---------------------------------------------------------------------------

describe('MemorySampleWindow', () => {
  it('slides oldest points out at capacity and reports the window peak', () => {
    const window = new MemorySampleWindow(3);
    for (const [ts, rss, entities] of [[10, 100, 1], [20, 200, 2], [30, 300, 3], [40, 150, 4]] as const) {
      window.push({ ts, rssKb: rss, entities });
    }
    expect(window.length).toBe(3);
    expect(window.rss()).toEqual([200, 300, 150]);
    expect(window.entitiesSeries()).toEqual([2, 3, 4]);
    expect(window.windowPeakKb()).toBe(300);
  });

  it('same-second pushes collapse to the newest row (matches store INSERT OR REPLACE)', () => {
    const window = new MemorySampleWindow(10);
    window.push({ ts: 500, rssKb: 100, entities: 1 });
    window.push({ ts: 500, rssKb: 200, entities: 2 });
    expect(window.length).toBe(1);
    expect(window.rss()).toEqual([200]);
    expect(window.entitiesSeries()).toEqual([2]);
  });

  it('seedFromRows backfills history; capacity still slides oldest out', () => {
    const window = new MemorySampleWindow(3);
    window.seedFromRows([
      { ts: 10, rssKb: 1, entities: 1 },
      { ts: 20, rssKb: 2, entities: 2 },
      { ts: 30, rssKb: 3, entities: 3 }
    ]);
    expect(window.rss()).toEqual([1, 2, 3]);
    // live sample at ts 40 evicts the seeded head, not the live tail
    window.push({ ts: 40, rssKb: 4, entities: 4 });
    expect(window.rss()).toEqual([2, 3, 4]);
  });

  it('default window is 300s; capacity derives from windowSeconds x Hz', () => {
    expect(MEMORY_WINDOW_DEFAULT_SECONDS).toBe(300);
    // 300s at 1Hz -> one point per second for the whole window
    expect(capacityFor(300, 1)).toBe(300);
    // 60s at 2Hz doubles the point budget
    expect(capacityFor(60, 2)).toBe(120);
    // 0.5Hz floors at 30 points so the chart never goes near-empty
    expect(capacityFor(60, 0.5)).toBe(30);
    expect(capacityFor(3600, 1)).toBe(3600);
    const window = new MemorySampleWindow(3);
    window.clear();
    expect(window.length).toBe(0);
    expect(window.windowPeakKb()).toBeNull();
  });

  it('capacity derives from the configured windowSeconds (config drives the ring)', async () => {
    const rig = makeRig({ getWindowSeconds: () => 60 }, 1, ['cellapp']);
    rig.controller.start();
    for (let i = 0; i < 70; i++) {
      rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: i, entityCount: i })]);
    }
    await flush();
    rig.controller.select('cellapp1');
    const window = lastOf(rig.posts, 'window');
    // 60s window at 1Hz holds exactly 60 points; the 10 oldest slid out
    expect((window?.rssKb as number[])).toHaveLength(60);
    expect((window?.rssKb as number[])[0]).toBe(10);
    expect(rig.controller.getWindowSeconds()).toBe(60);
  });
});

describe('computeYRange', () => {
  it('empty data yields null (no invented axis)', () => {
    expect(computeYRange([], 6)).toBeNull();
  });

  it('tidy steps, padded bounds, lo clamps at zero only near it', () => {
    // data far from zero: range follows the window, never anchored at 0
    const range = computeYRange([1000, 1100], 6);
    expect(range).not.toBeNull();
    expect(range!.lo).toBeGreaterThan(0);
    expect(range!.lo).toBeLessThanOrEqual(1000);
    expect(range!.hi).toBeGreaterThanOrEqual(1100);
    expect(range!.step).toBeGreaterThan(0);
    // tiny data near zero: lo clamps at 0 (memory has no negatives)
    const nearZero = computeYRange([2, 8], 6);
    expect(nearZero!.lo).toBe(0);
    expect(nearZero!.hi).toBeGreaterThanOrEqual(8);
  });
});

// ---------------------------------------------------------------------------
// Target expansion
// ---------------------------------------------------------------------------

describe('expandTargets', () => {
  it('expands configured types into instance buttons keyed by fullName', () => {
    const samples = [
      makeSample({ component: 'baseapp1', componentTypeName: 'baseapp' }),
      makeSample({ component: 'cellapp1', componentTypeName: 'cellapp' }),
      makeSample({ component: 'cellapp2', componentTypeName: 'cellapp' })
    ];
    const targets = expandTargets(['baseapp', 'cellapp'], samples);
    expect(targets.map(target => target.key)).toEqual(['baseapp1', 'cellapp1', 'cellapp2']);
    expect(targets.map(target => target.label)).toEqual(['baseapp1', 'cellapp1', 'cellapp2']);
  });

  it('a type with no live instance keeps a #down placeholder button', () => {
    const targets = expandTargets(['baseapp', 'cellapp'], [
      makeSample({ component: 'cellapp1', componentTypeName: 'cellapp' })
    ]);
    expect(targets).toHaveLength(2);
    expect(targets[0]).toMatchObject({ key: 'baseapp#down', label: 'baseapp' } as Partial<MemoryMonitorTarget>);
    expect(targets[1]).toMatchObject({ key: 'cellapp1' });
  });

  it('no scan yet: one placeholder per configured type', () => {
    const targets = expandTargets(['baseapp', 'cellapp'], []);
    expect(targets.map(target => target.key)).toEqual(['baseapp#down', 'cellapp#down']);
  });

  it('instances outside the configured list never get buttons', () => {
    const targets = expandTargets(['cellapp'], [
      makeSample({ component: 'cellapp1', componentTypeName: 'cellapp' }),
      makeSample({ component: 'logger1', componentTypeName: 'logger' }),
      makeSample({ component: 'baseapp1', componentTypeName: 'baseapp' })
    ]);
    expect(targets.map(target => target.key)).toEqual(['cellapp1']);
  });
});

// ---------------------------------------------------------------------------
// Controller lifecycle
// ---------------------------------------------------------------------------

describe('MemoryMonitorController.start', () => {
  it('posts init with placeholder buttons and starts the beat timer only', async () => {
    const rig = makeRig();
    rig.controller.start();
    const init = lastOf(rig.posts, 'init');
    expect(init).toMatchObject({ paused: false, selected: null, hz: 1, unavailable: null });
    expect((init?.targets as Array<{ key: string }>).map(target => target.key)).toEqual([
      'baseapp#down',
      'cellapp#down'
    ]);
    expect(rig.timers.handleWithMs(500)).toBeGreaterThan(0);
    // no side timers: the scan face IS the discovery face
    expect(rig.timers.activeCount()).toBe(1);
    // nothing posts until a scan lands
    expect(commandsOf(rig.posts)).not.toContain('window');
  });

  it('first scan selects the first live instance and posts window+pools+status', async () => {
    const rig = makeRig();
    rig.controller.start();
    rig.setScan([
      makeSample({
        component: 'baseapp1',
        componentTypeName: 'baseapp',
        watcherResponded: false,
        poolsAvailable: false
      }),
      makeSample({ component: 'cellapp1', componentTypeName: 'cellapp' })
    ]);
    await flush();
    const init = lastOf(rig.posts, 'init');
    expect(init).toMatchObject({ selected: 'baseapp1', unavailable: null });
    expect((init?.targets as Array<{ key: string }>).map(target => target.key)).toEqual([
      'baseapp1',
      'cellapp1'
    ]);
    const window = lastOf(rig.posts, 'window');
    expect(window).toMatchObject({ rssKb: [51200], entities: [7] });
    expect(window?.rssRange).toMatchObject({ lo: expect.any(Number), hi: expect.any(Number) });
    const pools = lastOf(rig.posts, 'pools');
    // baseapp has no pool face: honest unavailable chips, never invented counters
    expect(pools).toMatchObject({ available: false, counters: [] });
    const status = lastOf(rig.posts, 'status');
    expect(status?.states).toMatchObject({ baseapp1: 'warn', cellapp1: 'ok' });
    expect(commandsOf(rig.posts)).not.toContain('unavailable');
  });

  it('empty scan: unavailable face carries the no-components wording', async () => {
    const rig = makeRig();
    rig.controller.start();
    rig.setScan([]);
    await flush();
    expect(lastOf(rig.posts, 'unavailable')).toMatchObject({ reason: 'UNAVAILABLE:none' });
    const init = lastOf(rig.posts, 'init');
    expect(init).toMatchObject({ unavailable: 'UNAVAILABLE:none' });
    expect((init?.targets as Array<{ key: string }>).map(target => target.key)).toEqual([
      'baseapp#down',
      'cellapp#down'
    ]);
  });

  it('discovery error: unavailable face carries the error message, dots err', async () => {
    const rig = makeRig();
    rig.controller.start();
    rig.scanError(new Error('machine :20086 timeout'));
    await flush();
    expect(lastOf(rig.posts, 'unavailable')).toMatchObject({
      reason: 'UNAVAILABLE:machine :20086 timeout'
    });
    const status = lastOf(rig.posts, 'status');
    expect(status?.states).toMatchObject({ 'baseapp#down': 'err', 'cellapp#down': 'err' });
  });

  it('recovery: a later good scan clears the unavailable face', async () => {
    const rig = makeRig();
    rig.controller.start();
    rig.scanError(new Error('down'));
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp' })]);
    await flush();
    expect(lastOf(rig.posts, 'unavailable')).toMatchObject({ reason: null });
  });
});

describe('sampling beats', () => {
  it('1Hz scans on every 2nd 500ms beat via the shared source', () => {
    const rig = makeRig();
    rig.controller.start();
    const handle = rig.sampleTimerHandle();
    rig.timers.fire(handle);
    expect(rig.source.refreshCount).toBe(0);
    rig.timers.fire(handle);
    expect(rig.source.refreshCount).toBe(1);
    rig.timers.fire(handle);
    expect(rig.source.refreshCount).toBe(1);
    rig.timers.fire(handle);
    expect(rig.source.refreshCount).toBe(2);
  });

  it('Hz read fresh every beat: config change takes effect on the next beat pair', () => {
    let hz = 1;
    const rig = makeRig({ getSampleHz: () => hz });
    rig.controller.start();
    const handle = rig.sampleTimerHandle();
    rig.timers.fire(handle);
    rig.timers.fire(handle);
    expect(rig.source.refreshCount).toBe(1);
    hz = 2;
    // 2Hz scans every beat now
    rig.timers.fire(handle);
    expect(rig.source.refreshCount).toBe(2);
    rig.timers.fire(handle);
    expect(rig.source.refreshCount).toBe(3);
  });

  it('pause stops scans without dropping the timer; resume re-fires', () => {
    const rig = makeRig();
    rig.controller.start();
    const handle = rig.sampleTimerHandle();
    rig.timers.fire(handle);
    rig.timers.fire(handle);
    expect(rig.source.refreshCount).toBe(1);
    rig.controller.setPaused(true);
    for (let i = 0; i < 8; i++) {
      rig.timers.fire(handle);
    }
    expect(rig.source.refreshCount).toBe(1);
    rig.controller.setPaused(false);
    rig.timers.fire(handle);
    rig.timers.fire(handle);
    expect(rig.source.refreshCount).toBe(2);
  });

  it('pause state is posted back so the badge survives reloads', () => {
    const rig = makeRig();
    rig.controller.start();
    rig.controller.setPaused(true);
    expect(lastOf(rig.posts, 'init')).toMatchObject({ paused: true });
  });
});

describe('select and windows', () => {
  const twoInstances = (): ComponentSample[] => [
    makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 1000, entityCount: 5 }),
    makeSample({ component: 'cellapp2', componentTypeName: 'cellapp', rssKb: 2000, entityCount: 6 })
  ];

  it('select switches the drawn window without clearing either', async () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.setScan(twoInstances());
    await flush();
    expect(rig.controller.getSelectedKey()).toBe('cellapp1');
    rig.controller.select('cellapp2');
    expect(lastOf(rig.posts, 'init')).toMatchObject({ selected: 'cellapp2' });
    const window = lastOf(rig.posts, 'window');
    expect(window).toMatchObject({ rssKb: [2000], entities: [6] });
    // switch back: the first window kept accumulating in parallel
    rig.controller.select('cellapp1');
    expect(lastOf(rig.posts, 'window')).toMatchObject({ rssKb: [1000], entities: [5] });
    expect(commandsOf(rig.posts.filter(post => post.command === 'select' || post.command === 'clear'))).toHaveLength(0);
  });

  it('subsequent scans extend every instance window in parallel', async () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    // 1s buckets: the assertions below read raw per-second points
    rig.controller.setRange(60);
    rig.setScan(twoInstances());
    rig.setScan(twoInstances());
    await flush();
    rig.controller.select('cellapp2');
    const window = lastOf(rig.posts, 'window');
    expect(window?.rssKb).toEqual([2000, 2000]);
    expect(window?.entities).toEqual([6, 6]);
  });

  it('selecting a placeholder (#down) draws an empty face and hides chips', async () => {
    const rig = makeRig({}, 1, ['baseapp', 'cellapp']);
    rig.controller.start();
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp' })]);
    await flush();
    rig.controller.select('baseapp#down');
    const window = lastOf(rig.posts, 'window');
    expect(window).toMatchObject({ rssKb: [], entities: [] });
    expect(window?.rssRange).toBeNull();
    expect(lastOf(rig.posts, 'pools')).toMatchObject({ available: false });
  });

  it('unknown key is ignored', () => {
    const rig = makeRig();
    rig.controller.start();
    const before = rig.posts.length;
    rig.controller.select('nope');
    expect(rig.posts.length).toBe(before);
  });

  it('selection sticks to a just-died instance (stale keep), then falls back after expiry', async () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.setScan(twoInstances());
    rig.controller.select('cellapp2');
    // cellapp2 dies: the button stays grayed for STICKY_KEEP_MS and the
    // selection rides on it (the user asked for THIS instance)
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 1000, entityCount: 5 })]);
    await flush();
    expect(rig.controller.getSelectedKey()).toBe('cellapp2');
    const targets = rig.controller.getTargets();
    const staleTarget = targets.find(target => target.key === 'cellapp2');
    expect(staleTarget?.stale).toBe(true);
    expect(lastOf(rig.posts, 'status')?.states).toMatchObject({ cellapp2: 'stale', cellapp1: 'ok' });
    // keep window expires (scan clock advances past STICKY_KEEP_MS): the
    // stale button is replaced by the #down placeholder and the selection
    // falls back to the first live button
    const expiryScans = Math.ceil(STICKY_KEEP_MS / 1000) + 2;
    for (let i = 0; i < expiryScans; i++) {
      rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 1000, entityCount: 5 })]);
    }
    await flush();
    expect(rig.controller.getSelectedKey()).toBe('cellapp1');
    expect(rig.controller.getTargets().map(target => target.key)).toEqual(['cellapp1']);
    expect(lastOf(rig.posts, 'init')).toMatchObject({ selected: 'cellapp1' });
  });
});

describe('pool chips', () => {
  it('watcher pools surface as size+memory chips for a responding cellapp', async () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp' })]);
    await flush();
    expect(lastOf(rig.posts, 'pools')).toMatchObject({
      available: true,
      counters: [
        { type: 'Witness', size: 2, memoryBytes: 2048 },
        { type: 'EntityRef', size: 5, memoryBytes: 5120 }
      ]
    });
  });

  it('silent watcher: chips hide (available=false), never invented', async () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.setScan([
      makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', watcherResponded: false, poolsAvailable: false })
    ]);
    await flush();
    expect(lastOf(rig.posts, 'pools')).toMatchObject({ available: false, counters: [] });
  });
});

describe('clear and dispose', () => {
  it('clearWindow drops only the selected curve and reposts it', async () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.controller.setRange(60); // 1s buckets: raw points, no averaging
    rig.setScan(twoInstancesLocal());
    await flush();
    rig.controller.select('cellapp2');
    rig.controller.clearWindow();
    expect(commandsOf(rig.posts).filter(command => command === 'clear')).toHaveLength(1);
    // cellapp2 emptied, cellapp1 untouched
    rig.setScan(twoInstancesLocal());
    await flush();
    rig.controller.select('cellapp1');
    const window = lastOf(rig.posts, 'window');
    expect(window?.rssKb).toEqual([1000, 1000]);
    rig.controller.select('cellapp2');
    const window2 = lastOf(rig.posts, 'window');
    expect(window2?.rssKb).toEqual([2000]);

    function twoInstancesLocal(): ComponentSample[] {
      return [
        makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 1000, entityCount: 5 }),
        makeSample({ component: 'cellapp2', componentTypeName: 'cellapp', rssKb: 2000, entityCount: 6 })
      ];
    }
  });

  it('dispose stops the timer, detaches listeners and disposes the source', async () => {
    const rig = makeRig();
    rig.controller.start();
    const handle = rig.sampleTimerHandle();
    rig.controller.dispose();
    expect(rig.timers.activeCount()).toBe(0);
    expect(rig.source.disposed).toBe(true);
    void handle;
    // post-dispose scans and selects are no-ops
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp' })]);
    rig.controller.select('cellapp1');
    const after = rig.posts.length;
    await flush();
    expect(rig.posts.length).toBe(after);
    expect(rig.controller.getSelectedKey()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// MEMMON-AUTO-001: background controller face swap (rebindPost/resendState)
// — the auto-start background mode keeps a controller sampling with a no-op
// post face; a panel attach rebinds the face and pulls the full state.
// ---------------------------------------------------------------------------

describe('MemoryMonitorController background face swap', () => {
  it('rebindPost reroutes traffic and resendState replays init/status/unavailable', async () => {
    // Background run: no-op post, accumulate two scans.
    const timers = new TimerHarness();
    const source = new FakeSource();
    const controller = new MemoryMonitorController({
      resolveTargets: () => ['cellapp'],
      getSampleHz: () => 1,
      post: () => {},
      createSource: () => source,
      formatUnavailable: error => (error !== null ? `UNAVAILABLE:${error.message}` : 'UNAVAILABLE:none'),
      timers
    });
    controller.start();
    source.emitScan({ samples: [makeSample({ component: 'cellapp1', rssKb: 1000 })], discoveredCount: 1 });
    source.emitScan({ samples: [makeSample({ component: 'cellapp1', rssKb: 2000 })], discoveredCount: 1 });

    // Panel attaches: rebind + replay.
    const posts: Array<Record<string, unknown>> = [];
    controller.rebindPost(message => posts.push(message as Record<string, unknown>));
    controller.resendState();
    const commands = posts.map(post => String(post.command));
    expect(commands).toContain('init');
    expect(commands).toContain('status');
    expect(commands).toContain('window');
    // The replayed init carries the accumulated targets (instance discovered
    // during the background run).
    const init = posts.find(post => post.command === 'init') as { targets: Array<{ key: string }> };
    expect(init.targets.some(target => target.key === 'cellapp1')).toBe(true);

    // Post-rebind scans flow to the new face.
    source.emitScan({ samples: [makeSample({ component: 'cellapp1', rssKb: 3000 })], discoveredCount: 1 });
    expect(posts.some(post => post.command === 'window')).toBe(true);
    controller.dispose();
  });

  it('start() after rebind would restart sampling — resendState never re-arms the timer', () => {
    const timers = new TimerHarness();
    const source = new FakeSource();
    const controller = new MemoryMonitorController({
      resolveTargets: () => ['cellapp'],
      getSampleHz: () => 1,
      post: () => {},
      createSource: () => source,
      formatUnavailable: () => 'none',
      timers
    });
    controller.start();
    const beatHandle = timers.handleWithMs(500);
    const activeBefore = timers.activeCount();
    controller.rebindPost(() => {});
    controller.resendState();
    // Same single beat timer, nothing re-armed.
    expect(timers.activeCount()).toBe(activeBefore);
    expect(timers.handleWithMs(500)).toBe(beatHandle);
    controller.dispose();
  });
});

// ---------------------------------------------------------------------------
// MEMMON-RELIA-001: reliability pass — the five user-reported defects.
// ① sticky targets, ② range selector + bucket aggregation, ③ store
// backfill/write, ④ heartbeat face, ⑤ leak slope alarm.
// ---------------------------------------------------------------------------

describe('MEMMON-RELIA-001 ① sticky targets', () => {
  it('a reappeared instance loses the stale flag and the dot returns to ok', async () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.setScan([
      makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 1000, entityCount: 5 }),
      makeSample({ component: 'cellapp2', componentTypeName: 'cellapp', rssKb: 2000, entityCount: 6 })
    ]);
    // cellapp2 disappears: button stays, grayed
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 1000, entityCount: 5 })]);
    // cellapp2 comes back within the keep window: normal button, ok dot
    rig.setScan([
      makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 1000, entityCount: 5 }),
      makeSample({ component: 'cellapp2', componentTypeName: 'cellapp', rssKb: 2000, entityCount: 6 })
    ]);
    expect(rig.controller.getTargets().map(target => target.key)).toEqual(['cellapp1', 'cellapp2']);
    expect(rig.controller.getTargets().some(target => target.stale === true)).toBe(false);
    expect(lastOf(rig.posts, 'status')?.states).toMatchObject({ cellapp2: 'ok' });
  });

  it('two instances of one type can be live+stale at once (both buttons)', async () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.setScan([
      makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 1000 }),
      makeSample({ component: 'cellapp2', componentTypeName: 'cellapp', rssKb: 2000 })
    ]);
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 1100 })]);
    const targets = rig.controller.getTargets();
    expect(targets.map(target => `${target.key}:${target.stale === true}`)).toEqual(['cellapp1:false', 'cellapp2:true']);
    expect(lastOf(rig.posts, 'status')?.states).toMatchObject({ cellapp1: 'ok', cellapp2: 'stale' });
  });
});

describe('MEMMON-RELIA-001 ② range selector + bucket aggregation', () => {
  it('bucketForRange: 1s buckets for short ranges, 5s at 5m, 30s beyond', () => {
    expect(bucketForRange(60)).toBe(1);
    expect(bucketForRange(120)).toBe(1);
    expect(bucketForRange(300)).toBe(5);
    expect(bucketForRange(600)).toBe(5);
    expect(bucketForRange(900)).toBe(30);
    expect(bucketForRange(3600)).toBe(30);
  });

  it('init carries the selector ranges and the active range', () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    const init = lastOf(rig.posts, 'init');
    expect(init?.ranges).toEqual([...PANEL_RANGES_S]);
    expect(init?.rangeS).toBe(MEMORY_WINDOW_DEFAULT_SECONDS);
    expect(rig.controller.getSelectedRangeS()).toBe(300);
  });

  it('setRange redraws with the matched bucket size', () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.controller.setRange(900);
    expect(rig.controller.getSelectedRangeS()).toBe(900);
    expect(lastOf(rig.posts, 'init')).toMatchObject({ rangeS: 900 });
    expect(lastOf(rig.posts, 'window')).toMatchObject({ bucketS: 30, rangeS: 900 });
    rig.controller.setRange(60);
    expect(lastOf(rig.posts, 'window')).toMatchObject({ bucketS: 1, rangeS: 60 });
  });

  it('a range outside the selector is ignored', () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.controller.setRange(77);
    expect(rig.controller.getSelectedRangeS()).toBe(300);
  });

  it('1s samples collapse into 30s buckets (averaged, empty buckets skipped)', async () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.controller.setRange(900);
    // 31 scans, 1s apart, rss 1000..1030 (clock base ts=1700000010 is 30s-aligned)
    for (let i = 0; i <= 30; i++) {
      rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 1000 + i, entityCount: i })]);
    }
    await flush();
    rig.controller.select('cellapp1');
    const window = lastOf(rig.posts, 'window');
    expect(window).toMatchObject({ bucketS: 30, rangeS: 900 });
    // bucket [1700000010..1700000039): 29 points avg(1000..1028) = 1014;
    // bucket [1700000040..1700000069): 2 points avg(1029,1030) = 1030;
    // the empty leading bucket is skipped, never drawn as a zero
    expect(window?.rssKb).toEqual([1014, 1030]);
    expect(window?.entities).toEqual([14, 30]);
  });
});

/** Store double: rows pre-seeded for the backfill face, writes recorded. */
class FakeStore implements MetricsStore {
  readonly kind = 'sqlite' as const;
  readonly written: MemmonSample[] = [];
  constructor(private readonly rows: MemmonSample[]) {}
  write(samples: readonly MemmonSample[]): void {
    this.written.push(...samples);
  }
  queryRange(component: string, fromTs: number, toTs: number): MemmonSample[] {
    return this.rows
      .filter(row => row.component === component && row.ts > fromTs && row.ts <= toTs)
      .sort((left, right) => right.ts - left.ts);
  }
  prune(_keepDays: number): number {
    return 0;
  }
  flush(): void {}
  close(): void {}
}

describe('MEMMON-RELIA-001 ③ store backfill + write passthrough', () => {
  it('a fresh window continues from persisted history (reopen never draws from zero)', async () => {
    // Seeded rows sit just before the first live scan (clock base ts
    // 1700000010; first scan lands ts 1700000011, range 300s covers both).
    const store = new FakeStore([
      { ts: 1700000005, component: 'cellapp1', rssKb: 9000, entities: 3, watcherOk: 1 },
      { ts: 1699999995, component: 'cellapp1', rssKb: 8000, entities: 2, watcherOk: 1 }
    ]);
    const rig = makeRig({ createStore: () => store }, 1, ['cellapp']);
    rig.controller.start();
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 10000, entityCount: 7 })]);
    await flush();
    rig.controller.select('cellapp1');
    const window = lastOf(rig.posts, 'window');
    // history rows + the live sample in one continuous series (5s buckets)
    expect(window?.rssKb).toEqual([8000, 9000, 10000]);
    // every live scan is journaled for the next reopen
    expect(store.written).toContainEqual({
      ts: 1700000011,
      component: 'cellapp1',
      rssKb: 10000,
      entities: 7,
      watcherOk: 1
    });
  });

  it('watcherOk rides from watcherResponded (silent watcher journaled as 0)', async () => {
    const store = new FakeStore([]);
    const rig = makeRig({ createStore: () => store }, 1, ['cellapp']);
    rig.controller.start();
    rig.setScan([
      makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', watcherResponded: false, poolsAvailable: false })
    ]);
    await flush();
    expect(store.written).toHaveLength(1);
    expect(store.written[0]?.watcherOk).toBe(0);
  });
});

describe('MEMMON-RELIA-001 ④ heartbeat face', () => {
  it('consecutive discovery failures climb to the dead bar at 3 beats', () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp' })]);
    rig.scanError(new Error('beat 1'));
    expect(lastOf(rig.posts, 'heartbeat')).toMatchObject({ failedBeats: 1, dead: false });
    rig.scanError(new Error('beat 2'));
    rig.scanError(new Error('beat 3'));
    expect(lastOf(rig.posts, 'heartbeat')).toMatchObject({
      failedBeats: HEARTBEAT_DEAD_BEATS,
      dead: true
    });
  });

  it('an empty scan is an unavailable face, not a failed beat', () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp' })]);
    rig.setScan([]);
    expect(lastOf(rig.posts, 'unavailable')).toMatchObject({ reason: 'UNAVAILABLE:none' });
    // machine is up (it answered) — the heartbeat keeps its last good state
    expect(lastOf(rig.posts, 'heartbeat')).toMatchObject({ failedBeats: 0, dead: false });
  });

  it('a good scan resets the dead bar and stamps lastSampleAt in epoch seconds', () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp' })]);
    rig.scanError(new Error('down'));
    rig.scanError(new Error('down'));
    rig.scanError(new Error('down'));
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp' })]);
    const heartbeat = lastOf(rig.posts, 'heartbeat');
    expect(heartbeat).toMatchObject({ failedBeats: 0, dead: false });
    expect(heartbeat?.lastSampleAt).toBe(Math.floor(rig.nowMs() / 1000));
  });

  it('RSS unchanged for FROZEN_BEATS samples raises the frozen tag, then a change clears it', () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    // 1 settling scan + FROZEN_BEATS identical ones crosses the threshold
    for (let i = 0; i <= FROZEN_BEATS; i++) {
      rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 1000, entityCount: 5 })]);
    }
    const heartbeats = rig.posts.filter(post => post.command === 'heartbeat');
    // lastSampleAt rides every scan (the panel clock ticks); the frozen flag
    // is what must never appear early: all pre-threshold posts are false
    expect(heartbeats.slice(0, FROZEN_BEATS - 1).every(post => post.frozen === false)).toBe(true);
    expect(lastOf(rig.posts, 'heartbeat')).toMatchObject({ frozen: true });
    // a changed RSS clears it immediately
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 1001, entityCount: 5 })]);
    expect(lastOf(rig.posts, 'heartbeat')).toMatchObject({ frozen: false });
  });
});

describe('MEMMON-RELIA-001 ⑤ leak slope alarm', () => {
  // 15s scan cadence: the 300s short window then holds 20 points (>= the
  // 10-point floor, span 285s >= half-window), and +1024KB per scan is a
  // 4096 KB/min ramp = 20MB/5min, twice the default 10MB/5min threshold.
  const rampScan = (rig: Rig, i: number): void => {
    rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 51200 + i * 1024, entityCount: 5 })], 15000);
  };

  it('sustained growth trips the alarm once with the real MB/5min payload', () => {
    const alerts: LeakAlert[] = [];
    const rig = makeRig({ onLeakAlert: alert => alerts.push(alert) }, 1, ['cellapp']);
    rig.controller.start();
    for (let i = 0; i < 40; i++) {
      rampScan(rig, i);
    }
    const leaks = rig.posts.filter(post => post.command === 'leak');
    expect(leaks).toHaveLength(1); // hysteresis: one post for the whole ramp
    expect(leaks[0]).toMatchObject({ active: true, component: 'cellapp1', mbPer5Min: 20, windowS: 300 });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ component: 'cellapp1', mbPer5Min: 20, windowS: 300 });
  });

  it('flat and noisy-flat series never alarm', () => {
    const flat = makeRig({}, 1, ['cellapp']);
    flat.controller.start();
    for (let i = 0; i < 60; i++) {
      flat.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 51200, entityCount: 5 })], 15000);
    }
    const noisy = makeRig({}, 1, ['cellapp']);
    noisy.controller.start();
    for (let i = 0; i < 60; i++) {
      // deterministic ± jitter around a constant: slope stays ~0
      noisy.setScan(
        [makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: 51200 + (i % 5) * 200, entityCount: 5 })],
        15000
      );
    }
    expect(flat.posts.some(post => post.command === 'leak')).toBe(false);
    expect(noisy.posts.some(post => post.command === 'leak')).toBe(false);
  });

  it('growth that stops clears the alarm (slope falls back under threshold)', () => {
    const rig = makeRig({}, 1, ['cellapp']);
    rig.controller.start();
    for (let i = 0; i < 40; i++) {
      rampScan(rig, i);
    }
    const plateauKb = 51200 + 39 * 1024;
    for (let i = 0; i < 25; i++) {
      rig.setScan([makeSample({ component: 'cellapp1', componentTypeName: 'cellapp', rssKb: plateauKb, entityCount: 5 })], 15000);
    }
    const leaks = rig.posts.filter(post => post.command === 'leak');
    expect(leaks).toHaveLength(2);
    expect(leaks[0]).toMatchObject({ active: true });
    expect(leaks[1]).toMatchObject({ active: false, component: 'cellapp1' });
  });
});
