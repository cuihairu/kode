/**
 * KB-VIS-005 dbmgr faces: the DBThreadPool watcher subtree (per-interface
 * task queues + thread health, enumerated from the directory frame), the
 * dbmgr write counters, the honest degradation arms (silent watcher / pool
 * face absent), and the webview db chart faces (write-rate line, per-interface
 * backlog bars, free/busy thread bars, busy-thread detail blocks).
 *
 * Live-engine ground truth (2026-12-05 probe, scripts/kbvis005-dbpool-probe.py):
 * the directory under DBThreadPool lists db interface NAMES (['default']),
 * and the same subtree carries both dbmgr's queue counters (dbmgr.cpp:176-185)
 * and the ThreadPool health counters (threadpool.cpp:115-125, pool name
 * "DBThreadPool/<iface>"); busyThreadStates/printBuffered_* are STRING
 * watchers that ride the wire as cstrings.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { collectComponentScan } from '../src/backend/componentMetricsSource';
import type { KBEngineComponentInfo } from '../src/backend/kbengineProtocol';
import { MachineSimulator, makeSimComponentInfo } from './sim/machineSimulator';
import { WatcherSimulator } from './sim/watcherSimulator';
import { formatDbPoolThreadDetails, renderMonitoringWebview } from '../src/monitoringWebViewHtml';
import type { ComponentMetrics } from '../src/monitoringCollector';

const servers: Array<{ stop: () => Promise<void> }> = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()?.stop();
  }
});

const startWatcher = async (options: Parameters<typeof WatcherSimulator.start>[0]): Promise<WatcherSimulator> => {
  const watcher = await WatcherSimulator.start(options);
  servers.push({ stop: () => watcher.stop() });
  return watcher;
};

const startMachine = async (components: KBEngineComponentInfo[]): Promise<MachineSimulator> => {
  const machine = await MachineSimulator.start({ components });
  servers.push({ stop: () => machine.stop() });
  return machine;
};

const dbmgrPoolRoutes = () => ({
  routes: {
    root: {
      numWrittenEntity: 11,
      numRemovedEntity: 2,
      numQueryEntity: 33,
      numExecuteRawDatabaseCommand: 20,
      numCreatedAccount: 5
    },
    'root/stats': { runningTime: 60000, stampsPerSecond: 1000 },
    'root/DBThreadPool': {},
    'root/DBThreadPool/default': {
      dbid_tasksSize: 3,
      entityid_tasksSize: 7,
      bufferedTaskSize: 1,
      finiTaskSize: 2,
      maxThreadCount: 5,
      extraNewAddThreadCount: 5,
      currentFreeThreadCount: 3,
      normalThreadCount: 5,
      busyThreadStates: '0x7f00:(print)',
      printBuffered_dbid: 'DBID@1',
      printBuffered_entityID: 'ENTITY@2'
    }
  },
  dirKeysByPath: { 'root/DBThreadPool': ['default'] }
});

describe('dbmgr DBThreadPool data face (real UDP/TCP chain)', () => {
  it('enumerates the interface directory and carries counters + per-iface pool values', async () => {
    const watcher = await startWatcher(dbmgrPoolRoutes());
    const machine = await startMachine([
      makeSimComponentInfo({
        componentType: 1,
        componentName: 'dbmgr',
        fullName: 'dbmgr',
        componentID: 700n,
        pid: 4310,
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    ]);

    const scan = await collectComponentScan({ host: '127.0.0.1', port: machine.port });
    const sample = scan.samples[0];

    expect(sample.dbmgrCounters).toEqual({
      written: 11,
      removed: 2,
      queried: 33,
      rawCommands: 20,
      createdAccounts: 5
    });
    expect(sample.dbPoolsAvailable).toBe(true);
    expect(sample.dbPoolInterfaces).toHaveLength(1);
    const iface = sample.dbPoolInterfaces[0];
    expect(iface.name).toBe('default');
    expect(iface.dbidTasksSize).toBe(3);
    expect(iface.entityidTasksSize).toBe(7);
    expect(iface.bufferedTaskSize).toBe(1);
    expect(iface.finiTaskSize).toBe(2);
    expect(iface.maxThreadCount).toBe(5);
    expect(iface.extraNewAddThreadCount).toBe(5);
    expect(iface.currentFreeThreadCount).toBe(3);
    expect(iface.normalThreadCount).toBe(5);
    // STRING watchers ride the wire as cstrings; pass through verbatim
    expect(iface.busyThreadStates).toBe('0x7f00:(print)');
    expect(iface.printBufferedDbid).toBe('DBID@1');
    expect(iface.printBufferedEntityId).toBe('ENTITY@2');

    // every query stays on the root-prefixed engine shape; the directory read
    // is single shot (no bare-path fallback on an answered-but-empty values frame)
    // (KB-VIS-009: the pool dir query rides along; empty dir frame -> no pool reads)
    const paths = watcher.getRequests().map(request => request.path);
    expect(paths).toEqual([
      'root',
      'root/stats',
      'root/DBThreadPool',
      'root/DBThreadPool/default',
      'root/objectPools'
    ]);
    expect(paths.every(path => path.startsWith('root'))).toBe(true);
  }, 8000);

  it('silent watcher: counters null and pool face unavailable (no invention)', async () => {
    const watcher = await startWatcher({ behavior: 'silent' });
    const machine = await startMachine([
      makeSimComponentInfo({
        componentType: 1,
        componentName: 'dbmgr',
        fullName: 'dbmgr',
        componentID: 701n,
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    ]);

    const scan = await collectComponentScan({ host: '127.0.0.1', port: machine.port });
    const sample = scan.samples[0];
    expect(sample.watcherResponded).toBe(false);
    expect(sample.dbmgrCounters).toBeNull();
    expect(sample.dbPoolsAvailable).toBe(false);
    expect(sample.dbPoolInterfaces).toEqual([]);
  }, 8000);

  it('answered-but-empty directory (engine without the face): pool face marked available, no interfaces invented', async () => {
    const watcher = await startWatcher({
      routes: { root: { numWrittenEntity: 1 } }
    });
    const machine = await startMachine([
      makeSimComponentInfo({
        componentType: 1,
        componentName: 'dbmgr',
        fullName: 'dbmgr',
        componentID: 702n,
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    ]);

    const scan = await collectComponentScan({ host: '127.0.0.1', port: machine.port });
    const sample = scan.samples[0];
    expect(sample.dbmgrCounters).toEqual({
      written: 1,
      removed: 0,
      queried: 0,
      rawCommands: 0,
      createdAccounts: 0
    });
    expect(sample.dbPoolsAvailable).toBe(true);
    expect(sample.dbPoolInterfaces).toEqual([]);
  }, 8000);

  it('non-dbmgr components carry no dbmgr face', async () => {
    const watcher = await startWatcher({
      routes: { root: { load: 1 }, 'root/stats': { runningTime: 5 } }
    });
    const machine = await startMachine([
      makeSimComponentInfo({
        componentType: 5,
        componentName: 'cellapp',
        fullName: 'cellapp1',
        intaddr: '127.0.0.1',
        intport: watcher.port
      })
    ]);

    const scan = await collectComponentScan({ host: '127.0.0.1', port: machine.port });
    const sample = scan.samples[0];
    expect(sample.dbmgrCounters).toBeNull();
    expect(sample.dbPoolInterfaces).toEqual([]);
    expect(sample.dbPoolsAvailable).toBe(false);
  }, 8000);
});

describe('webview db chart faces', () => {
  const dbmgrMetric = (): ComponentMetrics => ({
    component: 'dbmgr',
    componentID: 7,
    componentType: 'dbmgr',
    pid: 4310,
    internalAddress: '127.0.0.1:20001',
    cpuUsage: 3,
    memoryUsage: 40,
    load: 0,
    connections: 0,
    entityCount: 0,
    messagesPerSecond: 0,
    objectPoolMemory: 0,
    objectPoolSize: 0,
    objectPools: [],
    poolsFaceAvailable: false,
    dbmgrCounters: { written: 110, removed: 2, queried: 33, rawCommands: 20, createdAccounts: 5 },
    dbPoolsAvailable: true,
    dbPoolInterfaces: [
      {
        name: 'default',
        dbidTasksSize: 3,
        entityidTasksSize: 7,
        bufferedTaskSize: 1,
        finiTaskSize: 2,
        maxThreadCount: 5,
        extraNewAddThreadCount: 5,
        currentFreeThreadCount: 3,
        normalThreadCount: 5,
        busyThreadStates: '0x7f00:(print)',
        printBufferedDbid: 'DBID@1',
        printBufferedEntityId: 'ENTITY@2'
      }
    ],
    uptime: 60,
    status: 'watcher 已响应',
    statusLevel: 'info',
    details: [],
    lastUpdate: new Date(0)
  });

  const point = (over: Record<string, unknown> = {}) => ({
    timestamp: new Date(0).toISOString(),
    cpuUsage: 3,
    memoryUsage: 40,
    load: 0,
    messagesPerSecond: 0,
    objectPoolMemory: 0,
    objectPoolSize: 0,
    connections: 0,
    entityCount: 0,
    dbmgrWrittenTotal: null,
    dbmgrWritesPerSecond: null,
    dbmgrBacklogTasks: null,
    dbmgrBufferedTasks: null,
    ...over
  });

  const render = (metrics: ComponentMetrics[], historySeries: unknown[]) =>
    renderMonitoringWebview({
      overview: {
        totalEntities: 0,
        totalConnections: 0,
        totalMessagesPerSecond: 0,
        runningComponents: 1,
        totalMemoryUsage: 40,
        totalCpuUsage: 3
      },
      metrics,
      staleMetrics: [],
      diagnostics: [],
      componentFilter: '',
      diagnosticFilter: '',
      keywordFilter: '',
      historyWindow: 60,
      statusSummary: 'ok',
      isPaused: false,
      refreshInterval: 2000,
      historySeries: historySeries as never,
      cspSource: 'vscode-webview:',
      chartAssetUri: 'vscode-webview-resource:chart.js'
    });

  it('renders the three db canvases, write-rate datasets and the backlog/thread pools from the current beat', () => {
    const metric = dbmgrMetric();
    const html = render([metric], [
      {
        component: 'dbmgr',
        points: [
          point({ dbmgrWrittenTotal: 100, dbmgrWritesPerSecond: null, dbmgrBacklogTasks: 5, dbmgrBufferedTasks: 4 }),
          point({ dbmgrWrittenTotal: 110, dbmgrWritesPerSecond: 5, dbmgrBacklogTasks: 1, dbmgrBufferedTasks: 0 })
        ]
      }
    ]);

    expect(html).toContain('dbWriteChart');
    expect(html).toContain('dbBacklogChart');
    expect(html).toContain('dbThreadPoolChart');
    // write-rate series derives from the point field; backlog rides the right axis
    expect(html).toContain("point.dbmgrWritesPerSecond");
    expect(html).toContain("point.dbmgrBufferedTasks");
    expect(html).toContain("yAxisID: 'y1'");
    // current-beat per-interface bars read off the metrics JSON (queue + thread faces)
    expect(html).toContain('iface.dbidTasksSize');
    expect(html).toContain('iface.entityidTasksSize');
    expect(html).toContain('iface.currentFreeThreadCount');
    expect(html).toContain('normalThreadCount - iface.currentFreeThreadCount');
  });

  it('hides the db chart datasets when no dbmgr sample carries the face', () => {
    const cellapp = { ...dbmgrMetric(), component: 'cellapp1', componentType: 'cellapp', dbmgrCounters: null, dbPoolInterfaces: [], dbPoolsAvailable: false };
    const html = render([cellapp], [
      { component: 'cellapp1', points: [point()] }
    ]);

    // canvases stay in the layout (chart family renders empty like the pool charts)
    expect(html).toContain('dbWriteChart');
    // but no dbmgr dataset wiring: the write series filter sees only nulls
    expect(html).not.toContain('iface.busyThreadStates');
    expect(html).not.toContain('DBThreadPool/default');
  });

  it('formatDbPoolThreadDetails renders busy states, the idle note and the free/normal counter', () => {
    const busy = formatDbPoolThreadDetails([dbmgrMetric()]);
    expect(busy).toContain('dbmgr · DBThreadPool/default');
    expect(busy).toContain('0x7f00:(print)');
    expect(busy).toContain('DBID@1');
    expect(busy).toContain('3/5');

    const idle = formatDbPoolThreadDetails([
      {
        ...dbmgrMetric(),
        dbPoolInterfaces: [
          {
            name: 'default',
            dbidTasksSize: 0,
            entityidTasksSize: 0,
            bufferedTaskSize: 0,
            finiTaskSize: 0,
            maxThreadCount: 5,
            extraNewAddThreadCount: 5,
            currentFreeThreadCount: 5,
            normalThreadCount: 5,
            busyThreadStates: '',
            printBufferedDbid: '',
            printBufferedEntityId: ''
          }
        ]
      }
    ]);
    // empty busyThreadStates = every thread idle at the sample instant (honest note)
    expect(idle).toContain('采样时刻线程全空闲');
    expect(idle).not.toContain('0x7f00:(print)');

    // no pool face: no blocks at all
    const none = formatDbPoolThreadDetails([{ ...dbmgrMetric(), dbPoolsAvailable: false, dbPoolInterfaces: [] }]);
    expect(none).toBe('');
  });
});
