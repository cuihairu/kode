import * as net from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  collectComponentSample,
  collectComponentScan,
  ComponentMetricsSource,
  MONITORABLE_COMPONENT_TYPES
} from '../src/backend/componentMetricsSource';
import type { KBEngineComponentInfo, MachineDiscoveryOptions } from '../src/backend/kbengineProtocol';
import { MachineSimulator, makeSimComponentInfo } from './sim/machineSimulator';
import { WatcherSimulator } from './sim/watcherSimulator';

// MEMMON-002 shared data face: machine discovery + watcher TCP in one
// pipeline. Part A drives the real UDP/TCP chain through the simulators
// (production codecs, dynamic ports) and pins the engine unit semantics
// (usedmem bytes -> rssKb, mem percent, extradata entity/connection counts,
// cellapp-only pool counters, watcher-silence honesty). Part B drives the
// ComponentMetricsSource pump over an injected discovery face (subscribe
// lifecycle, in-flight dedupe, error vs empty-scan separation).

const discoveryState = vi.hoisted(() => ({
  impl: undefined as undefined
    | ((options?: MachineDiscoveryOptions) => Promise<KBEngineComponentInfo[]>)
}));

vi.mock('../src/backend/kbengineProtocol', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/backend/kbengineProtocol')>();
  return {
    ...actual,
    default: actual,
    get discoverLocalComponents() {
      return discoveryState.impl ?? actual.discoverLocalComponents;
    }
  };
});

const stoppers: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  discoveryState.impl = undefined;
  while (stoppers.length > 0) {
    await stoppers.pop()?.();
  }
});

const startWatcher = async (
  options: Parameters<typeof WatcherSimulator.start>[0]
): Promise<WatcherSimulator> => {
  const watcher = await WatcherSimulator.start(options);
  stoppers.push(() => watcher.stop());
  return watcher;
};

const startMachine = async (
  components: KBEngineComponentInfo[],
  mode: 'components' | 'garbage' = 'components'
): Promise<MachineSimulator> => {
  const machine = await MachineSimulator.start({ components, mode });
  stoppers.push(() => machine.stop());
  return machine;
};

// ---------------------------------------------------------------------------
// Part A: real protocol chain
// ---------------------------------------------------------------------------

describe('collectComponentScan over the real UDP/TCP chain', () => {
  it('returns sorted monitorable samples with engine unit semantics', async () => {
    const watcher = await startWatcher({
      routes: {
        // Engine trees mount every value under root (measured live 2026-12-05); sim routes pin the root prefix
        root: { load: 2, globalOrder: 1, groupOrder: 1 },
        'root/stats': { runningTime: 120, messagesPerSecond: 30, secsNumlogs: 45 },
        'root/objectPools/Witness': { size: 2, memory: 2048, max: 4, totalAllocs: 10, isDestroyed: 0 },
        'root/objectPools/EntityRef': { size: 5, memory: 5120, max: 8, totalAllocs: 20, isDestroyed: 0 }
      }
    });
    const machine = await startMachine([
      makeSimComponentInfo({
        componentType: 5,
        componentName: 'cellapp',
        fullName: 'cellapp1',
        groupOrderID: 1,
        componentID: 900n,
        usedmem: 52428800,
        mem: 3.2,
        extradata: 7n,
        intaddr: '127.0.0.1',
        intport: watcher.port
      }),
      makeSimComponentInfo({
        componentType: 6,
        componentName: 'baseapp',
        fullName: 'baseapp0',
        componentID: 901n,
        usedmem: 2097152,
        mem: 1.3,
        extradata: 3n,
        extradata1: 2n,
        intaddr: '127.0.0.1',
        intport: watcher.port
      }),
      makeSimComponentInfo({
        componentType: 11,
        componentName: 'bots',
        fullName: 'bots',
        componentID: 902n
      }),
      makeSimComponentInfo({
        componentType: 10,
        componentName: 'logger',
        fullName: 'logger',
        componentID: 903n,
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    ]);

    const scan = await collectComponentScan({ host: '127.0.0.1', port: machine.port });

    // bots (11) is in the monitorable set; all four appear, sorted by name
    expect(scan.discoveredCount).toBe(4);
    expect(scan.samples.map(sample => sample.component)).toEqual([
      'baseapp0',
      'bots',
      'cellapp1',
      'logger'
    ]);
    // bots has no reachable watcher port: machine vitals only, watcher lane honest
    const bots = scan.samples[1];
    expect(bots.watcherResponded).toBe(false);

    const cellapp = scan.samples.find(sample => sample.component === 'cellapp1')!;
    // usedmem is BYTES (engine getMemUsedByPID) -> KB rounded; mem is percent
    expect(cellapp.rssKb).toBe(Math.round(52428800 / 1024));
    // mem rides a float32 on the wire (engine packer): compare closely
    expect(cellapp.memPercent).toBeCloseTo(3.2, 5);
    expect(cellapp.entityCount).toBe(7);
    expect(cellapp.connections).toBe(0);
    expect(cellapp.componentTypeName).toBe('cellapp');
    expect(cellapp.watcherResponded).toBe(true);
    expect(cellapp.load).toBe(2);
    expect(cellapp.uptime).toBe(120);
    expect(cellapp.messagesPerSecond).toBe(30);
    // cellapp carries the pool face
    expect(cellapp.poolsAvailable).toBe(true);
    expect(cellapp.objectPools).toEqual([
      { type: 'Witness', size: 2, memoryBytes: 2048 },
      { type: 'EntityRef', size: 5, memoryBytes: 5120 }
    ]);

    const baseapp = scan.samples.find(sample => sample.component === 'baseapp0')!;
    // baseapp entity count from extradata, client connections from extradata1
    expect(baseapp.entityCount).toBe(3);
    expect(baseapp.connections).toBe(2);
    expect(baseapp.rssKb).toBe(Math.round(2097152 / 1024));
    // watcher answered but baseapp has no pool face: counters stay zero and
    // poolsAvailable is false (the panel hides chips instead of inventing)
    expect(baseapp.watcherResponded).toBe(true);
    expect(baseapp.poolsAvailable).toBe(false);
    expect(baseapp.objectPools).toEqual([
      { type: 'Witness', size: 0, memoryBytes: 0 },
      { type: 'EntityRef', size: 0, memoryBytes: 0 }
    ]);

    // logger reads its rate from the stats secsNumlogs lane (not messagesPerSecond)
    const logger = scan.samples.find(sample => sample.component === 'logger')!;
    expect(logger.messagesPerSecond).toBe(45);
    expect(logger.entityCount).toBe(0);
  });

  it('silent watcher: watcherResponded/poolsAvailable false, counters zero, no invention', async () => {
    const watcher = await startWatcher({ behavior: 'silent' });
    const machine = await startMachine([
      makeSimComponentInfo({
        componentType: 5,
        componentName: 'cellapp',
        fullName: 'cellapp1',
        usedmem: 1024000,
        extradata: 4n,
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    ]);

    const scan = await collectComponentScan({ host: '127.0.0.1', port: machine.port });
    const sample = scan.samples[0];
    expect(sample.watcherResponded).toBe(false);
    expect(sample.poolsAvailable).toBe(false);
    expect(sample.load).toBe(0);
    expect(sample.uptime).toBe(0);
    expect(sample.messagesPerSecond).toBe(0);
    // machine vitals still flow: RSS + entity count are broadcast fields
    expect(sample.rssKb).toBe(Math.round(1024000 / 1024));
    expect(sample.entityCount).toBe(4);
    expect(sample.objectPools.every(pool => pool.size === 0 && pool.memoryBytes === 0)).toBe(true);
  });

  it('discovery failure (garbage reply) rejects; watchers keep individual error lanes', async () => {
    const machine = await startMachine([], 'garbage');
    await expect(collectComponentScan({ host: '127.0.0.1', port: machine.port })).rejects.toThrow();
  });

  it('unreachable watcher port degrades one sample, not the whole scan', async () => {
    // grab a port, then close it: connects fail fast
    const dead = net.createServer();
    const port = await new Promise<number>(resolve => {
      dead.listen(0, '127.0.0.1', () => resolve((dead.address() as net.AddressInfo).port));
    });
    await new Promise<void>(resolve => dead.close(() => resolve()));
    const watcher = await startWatcher({ routes: { '': { load: 1 } } });
    void watcher;
    const machine = await startMachine([
      makeSimComponentInfo({
        componentType: 6,
        componentName: 'baseapp',
        fullName: 'baseapp0',
        intaddr: '127.0.0.1',
        intport: port
      })
    ]);
    const scan = await collectComponentScan({ host: '127.0.0.1', port: machine.port });
    expect(scan.samples).toHaveLength(1);
    expect(scan.samples[0].watcherResponded).toBe(false);
  });
});

describe('collectComponentSample', () => {
  it('builds one sample without discovery (component passed straight in)', async () => {
    // Routes intentionally pin bare paths: an answered-but-empty root query must fall back to the bare path (top-level-mount trees)
    const watcher = await startWatcher({
      routes: { '': { load: 2, groupOrder: 3 }, stats: { runningTime: 9 } }
    });
    const sample = await collectComponentSample(
      makeSimComponentInfo({
        componentType: 5,
        componentName: 'cellapp',
        fullName: 'cellapp2',
        groupOrderID: 2,
        componentID: 18446744073709551615n,
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    );
    expect(sample.component).toBe('cellapp2');
    // componentID bigint clamps at MAX_SAFE_INTEGER instead of losing precision silently
    expect(sample.componentID).toBe(Number.MAX_SAFE_INTEGER);
    expect(sample.internalAddress).toContain('127.0.0.1');
    expect(sample.load).toBe(2);
  });

  it('converts runningTime stamps to seconds via stampsPerSecond', async () => {
    // Real-engine shape (profile.cpp:46): runningTime is a TimeStamp delta in
    // stamps; seconds divide by stampsPerSecond. Trees without a stamp rate
    // (bare runningTime) read as seconds directly.
    const watcher = await startWatcher({
      routes: {
        root: { load: 1 },
        'root/stats': { stampsPerSecond: 1000, runningTime: 45000 }
      }
    });
    const sample = await collectComponentSample(
      makeSimComponentInfo({
        componentType: 6,
        componentName: 'baseapp',
        fullName: 'baseapp3',
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    );
    expect(sample.uptime).toBe(45);
    expect(sample.statsValues.stampsPerSecond).toBe(1000);
  });
});

// ---------------------------------------------------------------------------
// KB-VIS-009: the full objectPools face (dir enumeration, never guessed)
// ---------------------------------------------------------------------------

describe('KB-VIS-009 objectPools face', () => {
  it('enumerates the pool dir, reads every pool, filters trigger leaves, captures points', async () => {
    const watcher = await startWatcher({
      routes: {
        root: { load: 1 },
        'root/objectPools/Bundle': {
          size: 16, max: 16384, isDestroyed: false, memory: 880, totalAllocs: 240,
          'processPythonCommand#832': 12
        },
        'root/objectPools/Witness': {
          size: 2, max: 16384, isDestroyed: false, memory: 2048, totalAllocs: 10,
          'lookApp#1805': 3
        }
      },
      dirKeysByPath: { 'root/objectPools': ['Bundle', 'TraceLogs', 'Witness'] }
    });
    const sample = await collectComponentSample(
      makeSimComponentInfo({
        componentType: 5,
        componentName: 'cellapp',
        fullName: 'cellappVis9',
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    );
    expect(sample.poolsFaceAvailable).toBe(true);
    // TraceLogs is a trigger leaf, not a pool — filtered from the bars
    expect(sample.allPools.map(pool => pool.type)).toEqual(['Bundle', 'Witness']);
    const bundle = sample.allPools[0];
    expect(bundle).toMatchObject({
      size: 16,
      max: 16384,
      isDestroyed: false,
      memoryBytes: 880,
      totalAllocs: 240
    });
    // OBJECTPOOL_POINT counters ride the same frame as named points
    expect(bundle.points).toEqual({ 'processPythonCommand#832': 12 });
    expect(sample.allPools[1].points).toEqual({ 'lookApp#1805': 3 });
    // the one-shot point-install kick reads the parent dir value frame once
    await new Promise(resolve => setTimeout(resolve, 50));
    const paths = watcher.getRequests().map(request => request.path);
    expect(paths.filter(path => path === 'root/objectPools')).toHaveLength(2);
    expect(paths.filter(path => path === 'root/objectPools/Bundle')).toHaveLength(1);
  });

  it('answered-but-empty dir face: poolsFaceAvailable true, allPools empty (no invention)', async () => {
    const watcher = await startWatcher({
      routes: { root: { load: 1 } }
    });
    const sample = await collectComponentSample(
      makeSimComponentInfo({
        componentType: 6,
        componentName: 'baseapp',
        fullName: 'baseappVis9',
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    );
    expect(sample.poolsFaceAvailable).toBe(true);
    expect(sample.allPools).toEqual([]);
  });

  it('dead watcher: pool face stays false and costs no extra queries', async () => {
    const dead = net.createServer();
    const port = await new Promise<number>(resolve => {
      dead.listen(0, '127.0.0.1', () => resolve((dead.address() as net.AddressInfo).port));
    });
    await new Promise<void>(resolve => dead.close(() => resolve()));
    const sample = await collectComponentSample(
      makeSimComponentInfo({
        componentType: 5,
        componentName: 'cellapp',
        fullName: 'cellappDead9',
        intaddr: '127.0.0.1',
        intport: port
      })
    );
    expect(sample.poolsFaceAvailable).toBe(false);
    expect(sample.allPools).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Part B: pump class over an injected discovery face
// ---------------------------------------------------------------------------

const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

describe('ComponentMetricsSource', () => {
  const sampleComponent = (): KBEngineComponentInfo[] => [
    makeSimComponentInfo({ componentType: 5, componentName: 'cellapp', fullName: 'cellapp1' })
  ];

  it('subscribe starts polling, fans scans out, stops on last unsubscribe', async () => {
    vi.useFakeTimers();
    let calls = 0;
    discoveryState.impl = async () => {
      calls += 1;
      return sampleComponent();
    };
    const source = new ComponentMetricsSource();
    const received: number[] = [];
    const unsubscribe = source.subscribe(20, scan => {
      received.push(scan.samples.length);
    });
    expect(source.isPolling()).toBe(true);
    await vi.advanceTimersByTimeAsync(70);
    const afterFirstRun = calls;
    expect(received.length).toBeGreaterThanOrEqual(1);
    expect(received.every(length => length === 1)).toBe(true);

    // second listener rides the same pump; first unsubscribe keeps polling
    const extra: number[] = [];
    const unsubscribeExtra = source.subscribe(20, scan => extra.push(scan.samples.length));
    unsubscribe();
    await vi.advanceTimersByTimeAsync(50);
    expect(calls).toBeGreaterThan(afterFirstRun);
    expect(extra.length).toBeGreaterThanOrEqual(1);

    unsubscribeExtra();
    expect(source.isPolling()).toBe(false);
    source.dispose();
  });

  it('refreshOnce dedupes while a scan is in flight', async () => {
    const gate = deferred<KBEngineComponentInfo[]>();
    discoveryState.impl = () => gate.promise;
    const source = new ComponentMetricsSource();
    const first = source.refreshOnce();
    const second = await source.refreshOnce();
    expect(second).toBeNull();
    gate.resolve(sampleComponent());
    expect(await first).not.toBeNull();
    source.dispose();
  });

  it('discovery errors go to error listeners and return null; empty scans are data', async () => {
    const errors: string[] = [];
    discoveryState.impl = async () => {
      throw new Error('machine unreachable');
    };
    const source = new ComponentMetricsSource();
    source.addErrorListener(error => errors.push(error.message));
    expect(await source.refreshOnce()).toBeNull();
    expect(errors).toEqual(['machine unreachable']);

    discoveryState.impl = async () => [];
    const scan = await source.refreshOnce();
    expect(scan).not.toBeNull();
    expect(scan?.samples).toEqual([]);
    // an empty scan never lands in the error lane
    expect(errors).toEqual(['machine unreachable']);
    source.dispose();
  });

  it('addScanListener fans out without starting the timer', async () => {
    discoveryState.impl = async () => sampleComponent();
    const source = new ComponentMetricsSource();
    const received: number[] = [];
    const off = source.addScanListener(scan => received.push(scan.samples.length));
    expect(source.isPolling()).toBe(false);
    await source.refreshOnce();
    expect(received).toEqual([1]);
    off();
    await source.refreshOnce();
    expect(received).toEqual([1]);
    source.dispose();
  });

  it('dispose clears listeners and stops the pump', async () => {
    vi.useFakeTimers();
    let calls = 0;
    discoveryState.impl = async () => {
      calls += 1;
      return sampleComponent();
    };
    const source = new ComponentMetricsSource();
    const received: number[] = [];
    const unsubscribe = source.subscribe(20, () => received.push(1));
    await vi.advanceTimersByTimeAsync(30);
    source.dispose();
    expect(source.isPolling()).toBe(false);
    const afterDispose = calls;
    await vi.advanceTimersByTimeAsync(60);
    expect(calls).toBe(afterDispose);
    // disposed listeners never fire again; unsubscribe stays safe post-dispose
    unsubscribe();
    expect(received.length).toBeGreaterThanOrEqual(1);
  });

  it('monitorable type list covers the engine component set', () => {
    expect(MONITORABLE_COMPONENT_TYPES).toEqual([1, 2, 3, 4, 5, 6, 10, 11, 13]);
  });
});

// ---------------------------------------------------------------------------
// KB-VIS-002: topology fields ride the machine broadcast (components.cpp:901-910)
// ---------------------------------------------------------------------------

describe('KB-VIS-002 broadcast topology fields', () => {
  it('cellapp maps extradata1 to cellCount and extradata3 to telnetPort', async () => {
    const watcher = await startWatcher({ routes: { root: { load: 1 } } });
    const sample = await collectComponentSample(
      makeSimComponentInfo({
        componentType: 5,
        componentName: 'cellapp',
        fullName: 'cellapp1',
        state: 1,
        extradata: 7n,
        extradata1: 3n,
        extradata3: 32000n,
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    );
    expect(sample.entityCount).toBe(7);
    expect(sample.cellCount).toBe(3);
    expect(sample.telnetPort).toBe(32000);
    expect(sample.proxices).toBe(0);
    expect(sample.state).toBe(1);
  });

  it('baseapp maps extradata2 to proxices and extradata3 to telnetPort', async () => {
    const watcher = await startWatcher({ routes: { root: { load: 1 } } });
    const sample = await collectComponentSample(
      makeSimComponentInfo({
        componentType: 6,
        componentName: 'baseapp',
        fullName: 'baseapp1',
        state: 2,
        extradata: 4n,
        extradata1: 2n,
        extradata2: 1n,
        extradata3: 33000n,
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    );
    expect(sample.connections).toBe(2);
    expect(sample.proxices).toBe(1);
    expect(sample.telnetPort).toBe(33000);
    expect(sample.cellCount).toBe(0);
    expect(sample.state).toBe(2);
  });

  it('non-app components carry zero topology vitals (never invented)', async () => {
    const watcher = await startWatcher({ routes: { root: { load: 1 } } });
    const sample = await collectComponentSample(
      makeSimComponentInfo({
        componentType: 1,
        componentName: 'dbmgr',
        fullName: 'dbmgr',
        extradata3: 34000n,
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    );
    expect(sample.cellCount).toBe(0);
    expect(sample.proxices).toBe(0);
    expect(sample.telnetPort).toBe(0);
  });
});
