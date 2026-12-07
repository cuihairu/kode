import { afterEach, describe, expect, it, vi } from 'vitest';
import { MonitoringCollector } from '../src/monitoringCollector';
import type { ComponentSample, ComponentScan } from '../src/backend/componentMetricsSource';
import type { KBEngineComponentInfo, MachineDiscoveryOptions } from '../src/backend/kbengineProtocol';
import type * as vscode from 'vscode';
import {
  describeComponentStatus,
  isShuttingDownState
} from '../src/monitoringCollector';

// KB-VIS-002 disappearance face (drives the 30s kill-test acceptance):
// refresh() is driven directly over a scripted collectComponentScan queue —
// no real UDP/TCP. Locks: fresh→stale red row, stale excluded from history,
// transition diagnostic fires once per disappearance, reappearance clears the
// ledger, empty-scan and thrown-scan both keep the frozen rows.

const scanState = vi.hoisted(() => ({
  impl: undefined as undefined | ((options?: MachineDiscoveryOptions) => Promise<ComponentScan>)
}));

vi.mock('../src/backend/componentMetricsSource', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/backend/componentMetricsSource')>();
  return {
    ...actual,
    default: actual,
    get collectComponentScan() {
      return scanState.impl ?? actual.collectComponentScan;
    }
  };
});

afterEach(() => {
  scanState.impl = undefined;
});

const makeInfo = (name: string, id: number): KBEngineComponentInfo => ({
  componentType: name === 'cellapp1' ? 5 : 6,
  componentID: id,
  uid: 0,
  globalOrder: 0,
  groupOrder: 0,
  componentTypeReal: 0,
  cpu: 0,
  mem: 0,
  usedmem: 0,
  usedmempeak: 0,
  entities: 0,
  clients: 0,
  proxices: 0,
  tools: 0,
  consolePort: 0,
  telnetPort: 0,
  intaddr: '127.0.0.1',
  extaddr: '127.0.0.1',
  extaddrEx: '',
  pid: 1000 + id,
  cpuAvg1: 0,
  cpuAvg5: 0,
  cpuAvg15: 0,
  startTime: 0,
  machineName: 'localhost'
} as unknown as KBEngineComponentInfo);

const makeSample = (name: string, id: number, overrides: Partial<ComponentSample> = {}): ComponentSample => ({
  component: name,
  componentType: name === 'cellapp1' ? 5 : 6,
  componentTypeName: name.replace(/\d+$/, ''),
  componentID: id,
  pid: 1000 + id,
  internalAddress: '127.0.0.1:2000' + id,
  cpu: 1.5,
  rssKb: 2048,
  memPercent: 3.5,
  load: 0.2,
  entityCount: name === 'cellapp1' ? 7 : 0,
  connections: name === 'baseapp1' ? 2 : 0,
  cellCount: name === 'cellapp1' ? 3 : 0,
  proxices: name === 'baseapp1' ? 1 : 0,
  telnetPort: name === 'cellapp1' ? 32000 : 33000,
  state: 1,
  uptime: 60,
  messagesPerSecond: 0,
  objectPools: [],
  poolsAvailable: false,
  allPools: [],
  poolsFaceAvailable: false,
  watcherResponded: true,
  rootValues: {},
  statsValues: {},
  witnessPoolValues: {},
  entityRefPoolValues: {},
  appsLoads: null,
  dbmgrCounters: null,
  dbPoolInterfaces: [],
  dbPoolsAvailable: false,
  info: makeInfo(name, id),
  ...overrides
});

const makeCollector = (): MonitoringCollector =>
  new MonitoringCollector({} as unknown as vscode.ExtensionContext);

describe('KB-VIS-002 stale rows (broadcast stopped)', () => {
  it('freezes a disappeared component as a red row while fresh rows stay clean', async () => {
    const beats: ComponentScan[] = [
      {
        samples: [makeSample('cellapp1', 11), makeSample('baseapp1', 12)],
        discoveredCount: 2
      },
      {
        samples: [makeSample('baseapp1', 12)],
        discoveredCount: 1
      }
    ];
    scanState.impl = () => Promise.resolve(beats.shift() ?? beats[0]);
    const collector = makeCollector();

    await collector.refreshNow();
    expect(collector.getAllMetrics()).toHaveLength(2);
    expect(collector.getAllMetrics().every(metric => !metric.stale)).toBe(true);

    // cellapp1 vanished from the second beat: frozen red row rides the snapshot
    await collector.refreshNow();
    const metrics = collector.getAllMetrics();
    expect(metrics).toHaveLength(2);
    const stale = metrics.find(metric => metric.component === 'cellapp1');
    expect(stale?.stale).toBe(true);
    expect(stale?.statusLevel).toBe('error');
    expect(stale?.status).toMatch(/machine 广播已停 \d+s/);
    // frozen at the last fresh sample, not zeroed
    expect(stale?.entityCount).toBe(7);
    expect(stale?.cellCount).toBe(3);
    const fresh = metrics.find(metric => metric.component === 'baseapp1');
    expect(fresh?.stale).toBe(false);

    // stale rows never enter history — the cellapp chart stops growing
    expect(collector.getMetricsHistory('cellapp1')).toHaveLength(1);
    expect(collector.getMetricsHistory('baseapp1')).toHaveLength(2);
  });

  it('fires the transition diagnostic once per disappearance, not per beat', async () => {
    const gone: ComponentScan = { samples: [], discoveredCount: 0 };
    const present: ComponentScan = { samples: [makeSample('cellapp1', 11)], discoveredCount: 1 };
    const beats = [present, gone, gone];
    scanState.impl = () => Promise.resolve(beats.shift() ?? gone);
    const collector = makeCollector();

    await collector.refreshNow();
    await collector.refreshNow();
    await collector.refreshNow();

    const transitions = collector
      .getDiagnostics()
      .filter(item => item.message.includes('状态灯转红'));
    expect(transitions).toHaveLength(1);
    expect(transitions[0].component).toBe('cellapp1');
    expect(transitions[0].severity).toBe('error');

    // reappearance resets the ledger so a second disappearance reports again:
    // diagnostics are per-beat, so the count visible at any moment is 1 — the
    // once-per-transition proof is that two gone-beats never accumulate to 2
    // and a fresh disappearance produces a fresh diagnostic
    scanState.impl = () => Promise.resolve(present);
    await collector.refreshNow();
    expect(collector.getAllMetrics().every(metric => !metric.stale)).toBe(true);
    expect(
      collector.getDiagnostics().filter(item => item.message.includes('状态灯转红'))
    ).toHaveLength(0);
    scanState.impl = () => Promise.resolve(gone);
    await collector.refreshNow();
    const second = collector.getDiagnostics().filter(item => item.message.includes('状态灯转红'));
    expect(second).toHaveLength(1);
    expect(second[0].component).toBe('cellapp1');
    await collector.refreshNow();
    expect(
      collector.getDiagnostics().filter(item => item.message.includes('状态灯转红'))
    ).toHaveLength(1);
  });

  it('keeps frozen red rows when discovery returns empty or throws', async () => {
    scanState.impl = () =>
      Promise.resolve({ samples: [makeSample('cellapp1', 11)], discoveredCount: 1 });
    const collector = makeCollector();
    await collector.refreshNow();

    scanState.impl = () => Promise.resolve({ samples: [], discoveredCount: 0 });
    await collector.refreshNow();
    expect(collector.getAllMetrics()).toHaveLength(1);
    expect(collector.getAllMetrics()[0].stale).toBe(true);
    expect(collector.getAllMetrics()[0].statusLevel).toBe('error');

    scanState.impl = () => Promise.reject(new Error('machine unreachable'));
    await collector.refreshNow();
    expect(collector.getAllMetrics()).toHaveLength(1);
    expect(collector.getAllMetrics()[0].stale).toBe(true);
    expect(collector.getUnavailableReason()).toBe('machine unreachable');
  });

  it('never starts stale: a first empty scan yields no rows at all', async () => {
    scanState.impl = () => Promise.resolve({ samples: [], discoveredCount: 0 });
    const collector = makeCollector();
    await collector.refreshNow();
    expect(collector.getAllMetrics()).toEqual([]);
    expect(collector.getDiagnostics().some(item => item.message.includes('状态灯转红'))).toBe(false);
  });
});

describe('KB-VIS-002 component state face', () => {
  it('maps shutting-down states to a warning status with named text', () => {
    expect(isShuttingDownState(2)).toBe(true);
    expect(isShuttingDownState(3)).toBe(true);
    expect(isShuttingDownState(0)).toBe(false);
    expect(isShuttingDownState(1)).toBe(false);
    expect(describeComponentStatus(2, true)).toBe('关停中(COMPONENT_STATE=2)');
    expect(describeComponentStatus(3, false)).toBe('关停中(COMPONENT_STATE=3)');
    expect(describeComponentStatus(1, true)).toBe('watcher 已响应');
    expect(describeComponentStatus(1, false)).toBe('仅 machine 可见，watcher 无返回');
  });

  it('marks a live component reporting COMPONENT_STATE=2 as warning (not info)', async () => {
    scanState.impl = () =>
      Promise.resolve({
        samples: [makeSample('cellapp1', 11, { state: 2 })],
        discoveredCount: 1
      });
    const collector = makeCollector();
    await collector.refreshNow();
    const metric = collector.getAllMetrics()[0];
    expect(metric.statusLevel).toBe('warning');
    expect(metric.status).toContain('关停中');
    expect(metric.stale).toBe(false);
  });
});
