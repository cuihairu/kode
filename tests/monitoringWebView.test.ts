import type * as vscode from 'vscode';
import { describe, expect, it } from 'vitest';
import {
  MonitoringCollector,
  MonitoringDiagnostic
} from '../src/monitoringCollector';
import type { ComponentMetrics } from '../src/monitoringCollector';
import { MonitoringWebView } from '../src/monitoringWebView';

// MonitoringWebView 的纯过滤/聚合/渲染逻辑:webview 面板(show)与消息
// 处理依赖真实 vscode.WebviewPanel,不在纯逻辑测试域。collector 用真实例,
// 私有方法经实例直调,零 mock。

const makeCollector = () =>
  new MonitoringCollector({} as unknown as vscode.ExtensionContext);

const makeWebView = () =>
  new MonitoringWebView({} as unknown as vscode.ExtensionContext, makeCollector());

const internals = (webview: MonitoringWebView) =>
  webview as unknown as {
    componentFilter: string;
    diagnosticFilter: string;
    keywordFilter: string;
    escapeHtml: (text: string) => string;
    applyMetricFilter: (metrics: ComponentMetrics[]) => ComponentMetrics[];
    applyDiagnosticFilter: (
      diagnostics: MonitoringDiagnostic[],
      metrics: ComponentMetrics[]
    ) => MonitoringDiagnostic[];
    buildOverview: (metrics: ComponentMetrics[]) => ReturnType<MonitoringCollector['getSystemOverview']>;
    buildHistorySeries: (metrics: ComponentMetrics[], length: number) => Array<{
      component: string;
      points: Array<{ timestamp: string; cpuUsage: number; entityCount: number }>;
    }>;
    formatMetricCard: (metric: ComponentMetrics) => string;
    formatDiagnostic: (item: MonitoringDiagnostic) => string;
    getHtml: (
      overview: ReturnType<MonitoringCollector['getSystemOverview']>,
      metrics: ComponentMetrics[],
      diagnostics: MonitoringDiagnostic[]
    ) => string;
  };

const metric = (over: Partial<ComponentMetrics> = {}): ComponentMetrics => ({
  component: 'cellapp1',
  componentID: 101,
  componentType: 'cellapp',
  pid: 1000,
  internalAddress: '127.0.0.1:20001',
  cpuUsage: 10,
  memoryUsage: 100,
  load: 0.5,
  connections: 2,
  entityCount: 5,
  messagesPerSecond: 7,
  objectPoolMemory: 1,
  objectPoolSize: 2,
  objectPools: [],
  poolsFaceAvailable: false,
  dbmgrCounters: null,
  dbPoolInterfaces: [],
  dbPoolsAvailable: false,
  uptime: 10,
  status: 'running',
  statusLevel: 'info',
  details: [],
  lastUpdate: new Date(Date.UTC(2026, 8, 24, 12, 0, 0)),
  ...over
});

const diagnostic = (over: Partial<MonitoringDiagnostic> = {}): MonitoringDiagnostic => ({
  timestamp: new Date(Date.UTC(2026, 8, 24, 12, 0, 0)),
  severity: 'info',
  source: 'collector',
  message: 'snapshot ok',
  ...over
});

describe('MonitoringWebView.escapeHtml', () => {
  it('escapes the five html specials', () => {
    const impl = internals(makeWebView());

    expect(impl.escapeHtml('&<>"\'')).toBe('&amp;&lt;&gt;&quot;&#039;');
  });
});

describe('MonitoringWebView.applyMetricFilter', () => {
  it('passes everything through empty filters', () => {
    const impl = internals(makeWebView());
    const metrics = [metric({ componentID: 1 }), metric({ componentID: 2, componentType: 'baseapp' })];

    expect(impl.componentFilter).toBe('');
    expect(impl.keywordFilter).toBe('');
    // 实现无条件走 filter(),空过滤返回内容相同的新数组
    expect(impl.applyMetricFilter(metrics)).toEqual(metrics);
    expect(impl.applyMetricFilter(metrics)).not.toBe(metrics);
  });

  it('filters by exact component type', () => {
    const impl = internals(makeWebView());
    const metrics = [
      metric({ componentID: 1 }),
      metric({ componentID: 2, componentType: 'baseapp', component: 'baseapp1' })
    ];

    impl.componentFilter = 'baseapp';
    expect(impl.applyMetricFilter(metrics).map(m => m.componentID)).toEqual([2]);
  });

  it('matches keywords across component, address, status and details', () => {
    const impl = internals(makeWebView());
    const metrics = [
      metric({
        componentID: 1,
        details: [{ label: 'entities', value: 'Hero*12' }]
      }),
      metric({
        componentID: 2,
        componentType: 'baseapp',
        component: 'baseapp1',
        internalAddress: '127.0.0.1:21001'
      })
    ];

    impl.keywordFilter = 'HERO';
    // 命中 details 的 'entities:Hero*12',大小写不敏感
    expect(impl.applyMetricFilter(metrics).map(m => m.componentID)).toEqual([1]);

    impl.keywordFilter = '  baseapp  ';
    // trim 后命中 componentType
    expect(impl.applyMetricFilter(metrics).map(m => m.componentID)).toEqual([2]);

    impl.keywordFilter = '20001';
    // 命中 internalAddress
    expect(impl.applyMetricFilter(metrics).map(m => m.componentID)).toEqual([1]);
  });
});

describe('MonitoringWebView.applyDiagnosticFilter', () => {
  const metrics = [
    metric({ componentID: 1 }),
    metric({ componentID: 2, componentType: 'baseapp', component: 'baseapp1' })
  ];
  const diagnostics = [
    diagnostic({ source: 'machine', message: 'discovery ok' }),
    diagnostic({ source: 'watcher', severity: 'warning', component: 'cellapp1', message: 'high cpu' }),
    diagnostic({ source: 'collector', severity: 'error', component: 'baseapp1', message: 'query failed' })
  ];

  it('filters by exact severity', () => {
    const impl = internals(makeWebView());

    impl.diagnosticFilter = 'error';
    expect(impl.applyDiagnosticFilter(diagnostics, metrics)).toHaveLength(1);
    expect(impl.applyDiagnosticFilter(diagnostics, metrics)[0].severity).toBe('error');
  });

  it('drops diagnostics whose component is of another filtered type', () => {
    const impl = internals(makeWebView());

    impl.componentFilter = 'baseapp';
    const kept = impl.applyDiagnosticFilter(diagnostics, metrics);
    // cellapp1 属于 cellapp 类型被剔除;machine 诊断无 component 保留
    expect(kept.map(d => d.source)).toEqual(['machine', 'collector']);
  });

  it('matches keywords across source, component and message', () => {
    const impl = internals(makeWebView());

    impl.keywordFilter = 'cpu';
    expect(impl.applyDiagnosticFilter(diagnostics, metrics).map(d => d.message)).toEqual(['high cpu']);

    impl.keywordFilter = 'machine';
    expect(impl.applyDiagnosticFilter(diagnostics, metrics).map(d => d.source)).toEqual(['machine']);
  });
});

describe('MonitoringWebView.buildOverview', () => {
  it('sums every metric into the six-field overview', () => {
    const impl = internals(makeWebView());
    const overview = impl.buildOverview([
      metric({ entityCount: 5, connections: 2, messagesPerSecond: 7, memoryUsage: 100, cpuUsage: 10 }),
      metric({
        componentID: 2,
        componentType: 'baseapp',
        component: 'baseapp1',
        entityCount: 6,
        connections: 3,
        messagesPerSecond: 8,
        memoryUsage: 200,
        cpuUsage: 20
      })
    ]);

    expect(overview).toEqual({
      totalEntities: 11,
      totalConnections: 5,
      totalMessagesPerSecond: 15,
      runningComponents: 2,
      totalMemoryUsage: 300,
      totalCpuUsage: 30
    });
  });

  it('returns the zero overview for no metrics', () => {
    const impl = internals(makeWebView());

    expect(impl.buildOverview([])).toEqual({
      totalEntities: 0,
      totalConnections: 0,
      totalMessagesPerSecond: 0,
      runningComponents: 0,
      totalMemoryUsage: 0,
      totalCpuUsage: 0
    });
  });
});

describe('MonitoringWebView.buildHistorySeries', () => {
  it('maps collector history into per-component chart points', () => {
    const collector = makeCollector();
    const webview = new MonitoringWebView({} as unknown as vscode.ExtensionContext, collector);
    const impl = internals(webview);
    const store = (collector as unknown as {
      metricsHistory: Map<string, ComponentMetrics[]>;
    }).metricsHistory;

    const first = metric({ componentID: 1, cpuUsage: 10, entityCount: 5, uptime: 10 });
    const second = metric({ componentID: 1, cpuUsage: 20, entityCount: 6, uptime: 20 });
    store.set('cellapp1', [first, second]);

    const series = impl.buildHistorySeries([first], 30);

    expect(series).toHaveLength(1);
    expect(series[0].component).toBe('cellapp1');
    expect(series[0].points.map(p => p.cpuUsage)).toEqual([10, 20]);
    expect(series[0].points.map(p => p.entityCount)).toEqual([5, 6]);
    expect(series[0].points[0].timestamp).toBe(first.lastUpdate.toISOString());
  });

  it('derives dbmgr write rate and pool backlog sums from consecutive history points', () => {
    const collector = makeCollector();
    const webview = new MonitoringWebView({} as unknown as vscode.ExtensionContext, collector);
    const impl = internals(webview);
    const store = (collector as unknown as {
      metricsHistory: Map<string, ComponentMetrics[]>;
    }).metricsHistory;

    const first = metric({
      component: 'dbmgr',
      componentType: 'dbmgr',
      lastUpdate: new Date(Date.UTC(2026, 8, 24, 12, 0, 0)),
      dbmgrCounters: { written: 100, removed: 1, queried: 5, rawCommands: 2, createdAccounts: 3 },
      dbPoolsAvailable: true,
      dbPoolInterfaces: [
        {
          name: 'default',
          dbidTasksSize: 2,
          entityidTasksSize: 3,
          bufferedTaskSize: 4,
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
    });
    const second = metric({
      component: 'dbmgr',
      componentType: 'dbmgr',
      lastUpdate: new Date(Date.UTC(2026, 8, 24, 12, 0, 2)),
      dbmgrCounters: { written: 110, removed: 1, queried: 5, rawCommands: 2, createdAccounts: 3 },
      dbPoolsAvailable: true,
      dbPoolInterfaces: [
        {
          name: 'default',
          dbidTasksSize: 0,
          entityidTasksSize: 1,
          bufferedTaskSize: 0,
          finiTaskSize: 0,
          maxThreadCount: 5,
          extraNewAddThreadCount: 5,
          currentFreeThreadCount: 3,
          normalThreadCount: 5,
          busyThreadStates: '0x7f00:(print)',
          printBufferedDbid: '',
          printBufferedEntityId: ''
        }
      ]
    });
    store.set('dbmgr', [first, second]);

    const series = impl.buildHistorySeries([second], 30);

    // rate = (110 - 100) written across the 2s gap between the two points
    expect(series[0].points[0].dbmgrWritesPerSecond).toBeNull();
    expect(series[0].points[1].dbmgrWritesPerSecond).toBeCloseTo(5, 5);
    expect(series[0].points[1].dbmgrWrittenTotal).toBe(110);
    // backlog/buffered are pool-face sums; absent face stays null (no invention)
    expect(series[0].points[1].dbmgrBacklogTasks).toBe(1);
    expect(series[0].points[1].dbmgrBufferedTasks).toBe(0);
    expect(series[0].points[0].dbmgrBacklogTasks).toBe(5);
  });

  it('leaves dbmgr chart fields null for non-dbmgr components', () => {
    const collector = makeCollector();
    const webview = new MonitoringWebView({} as unknown as vscode.ExtensionContext, collector);
    const impl = internals(webview);
    const store = (collector as unknown as {
      metricsHistory: Map<string, ComponentMetrics[]>;
    }).metricsHistory;

    const cellapp = metric({ lastUpdate: new Date(Date.UTC(2026, 8, 24, 12, 0, 0)) });
    store.set('cellapp1', [cellapp]);

    const series = impl.buildHistorySeries([cellapp], 30);
    expect(series[0].points[0].dbmgrWrittenTotal).toBeNull();
    expect(series[0].points[0].dbmgrWritesPerSecond).toBeNull();
    expect(series[0].points[0].dbmgrBacklogTasks).toBeNull();
    expect(series[0].points[0].dbmgrBufferedTasks).toBeNull();
    // pool face off -> pool memory stays null (no invention)
    expect(series[0].points[0].poolMemoryBytes).toBeNull();
  });

  it('sums pool memory bytes over the pools face and stays null when the face is off (KB-VIS-009)', () => {
    const collector = makeCollector();
    const webview = new MonitoringWebView({} as unknown as vscode.ExtensionContext, collector);
    const impl = internals(webview);
    const store = (collector as unknown as {
      metricsHistory: Map<string, ComponentMetrics[]>;
    }).metricsHistory;

    const faceOn = metric({
      lastUpdate: new Date(Date.UTC(2026, 8, 24, 12, 0, 0)),
      objectPools: [
        { type: 'TCPPacket', size: 24, max: 16384, isDestroyed: false, memoryBytes: 35808, totalAllocs: 272, points: {} },
        { type: 'Bundle', size: 25, max: 16384, isDestroyed: false, memoryBytes: 1375, totalAllocs: 256, points: {} }
      ],
      poolsFaceAvailable: true
    });
    store.set('cellapp1', [faceOn]);

    const series = impl.buildHistorySeries([faceOn], 30);
    expect(series[0].points[0].poolMemoryBytes).toBe(35808 + 1375);
  });
});

describe('MonitoringWebView.formatMetricCard', () => {
  it('renders status classes, thresholds and pooled rows', () => {
    const impl = internals(makeWebView());
    const html = impl.formatMetricCard(metric({
      component: 'cellapp1',
      componentType: 'cellapp',
      cpuUsage: 90,
      statusLevel: 'error',
      load: 0.5,
      uptime: 600,
      details: [{ label: 'entities', value: 'Hero<12>' }]
    }));

    expect(html).toContain('CELLAPP1');
    expect(html).toContain('metric-status error');
    expect(html).toContain('progress-fill error');
    expect(html).toContain('90.0%');
    expect(html).toContain('50.0%');
    expect(html).toContain('10 分钟');
    // cellapp 的明细标题是 Object Pools
    expect(html).toContain('Object Pools');
    expect(html).toContain('entities');
    expect(html).toContain('Hero&lt;12&gt;');
    // 对象池行出现(metric helper 默认 size=2/memory=1)
    expect(html).toContain('对象池容量');
    expect(html).toContain('1 B');
  });

  it('warns above 50% cpu and hides pool rows when both pool fields are zero', () => {
    const impl = internals(makeWebView());
    const html = impl.formatMetricCard(metric({
      component: 'baseapp1',
      componentType: 'baseapp',
      cpuUsage: 60,
      statusLevel: 'warning',
      objectPoolSize: 0,
      objectPoolMemory: 0
    }));

    expect(html).toContain('progress-fill warning');
    expect(html).toContain('metric-status warning');
    expect(html).toContain('Watcher 详情');
    expect(html).not.toContain('对象池容量');
  });

  it('keeps neutral classes below thresholds', () => {
    const impl = internals(makeWebView());
    const html = impl.formatMetricCard(metric());

    expect(html).toContain('metric-status ');
    expect(html).toContain('progress-fill ');
    expect(html).not.toContain('progress-fill error');
    expect(html).not.toContain('progress-fill warning');
  });

  it('renders pool bars sorted by totalAllocs with the FULL badge when exhausted (KB-VIS-009)', () => {
    const impl = internals(makeWebView());
    const html = impl.formatMetricCard(metric({
      objectPools: [
        { type: 'Channel', size: 16384, max: 16384, isDestroyed: false, memoryBytes: 1610, totalAllocs: 16, points: {} },
        { type: 'Bundle', size: 16, max: 16384, isDestroyed: false, memoryBytes: 880, totalAllocs: 240, points: {} }
      ],
      poolsFaceAvailable: true
    }));

    // busiest pool first (totalAllocs 240 > 16)
    expect(html.indexOf('Bundle')).toBeGreaterThan(-1);
    expect(html.indexOf('Bundle')).toBeLessThan(html.indexOf('Channel'));
    // utilization bars: Bundle 16/16384 ≈ 0.1%, Channel 16384/16384 = 100% + FULL badge
    expect(html).toContain('width: 100.0%');
    expect(html).toContain('pool-full-badge');
    expect(html).toContain('已满');
    expect(html).toContain('880 B · 分配 240');
    // face-off components render no pool group at all
    const silent = impl.formatMetricCard(metric({ objectPools: [], poolsFaceAvailable: false }));
    expect(silent).not.toContain('pool-full-badge');
  });

  it('renders allocation hot spots TopN from OBJECTPOOL_POINT counters', () => {
    const impl = internals(makeWebView());
    const html = impl.formatMetricCard(metric({
      objectPools: [
        {
          type: 'Bundle', size: 16, max: 16384, isDestroyed: false, memoryBytes: 880, totalAllocs: 240,
          points: { 'processPythonCommand#832': 12, 'onMessage#760': 40 }
        }
      ],
      poolsFaceAvailable: true
    }));

    expect(html).toContain('分配热点 TopN');
    // sorted by count desc: onMessage#760 (40) before processPythonCommand#832 (12)
    expect(html.indexOf('onMessage#760')).toBeLessThan(html.indexOf('processPythonCommand#832'));
    // pools without points render no hot-spot group
    const noPoints = impl.formatMetricCard(metric({
      objectPools: [
        { type: 'Bundle', size: 1, max: 16384, isDestroyed: false, memoryBytes: 8, totalAllocs: 1, points: {} }
      ],
      poolsFaceAvailable: true
    }));
    expect(noPoints).not.toContain('分配热点 TopN');
  });

  it('locks the exact cpu thresholds 80 and 50', () => {
    // 批79 变异抽检补锁:既有用例取值 90/60/10 全在阈值远端,
    // >80 漂移为 >81 全量不可见。progress-fill 类由 cpuUsage 驱动
    // (metric-status 由 statusLevel 驱动,不在本锁内)。
    const impl = internals(makeWebView());

    // (80, 81] 边界:81 即 error
    const at81 = impl.formatMetricCard(metric({ cpuUsage: 81 }));
    expect(at81).toContain('progress-fill error');
    expect(at81).not.toContain('progress-fill warning');

    // 80 本身不越限(error 严格大于),落 warning 区
    const at80 = impl.formatMetricCard(metric({ cpuUsage: 80 }));
    expect(at80).not.toContain('progress-fill error');
    expect(at80).toContain('progress-fill warning');

    // (50, 51] 边界:51 即 warning
    const at51 = impl.formatMetricCard(metric({ cpuUsage: 51 }));
    expect(at51).toContain('progress-fill warning');
    expect(at51).not.toContain('progress-fill error');

    // 50 本身中性
    const at50 = impl.formatMetricCard(metric({ cpuUsage: 50 }));
    expect(at50).not.toContain('progress-fill warning');
    expect(at50).not.toContain('progress-fill error');
  });
});

describe('MonitoringWebView.formatDiagnostic', () => {
  it('renders severity classes and scoped sources', () => {
    const impl = internals(makeWebView());
    const html = impl.formatDiagnostic(diagnostic({
      severity: 'warning',
      source: 'watcher',
      component: 'cellapp1',
      message: 'cpu & load <high>'
    }));

    expect(html).toContain('diagnostic-item warning');
    expect(html).toContain('watcher:cellapp1');
    expect(html).toContain('cpu &amp; load &lt;high&gt;');
  });

  it('uses the bare source without a component and no class for info', () => {
    const impl = internals(makeWebView());
    const html = impl.formatDiagnostic(diagnostic());

    expect(html).toContain('diagnostic-item ');
    // meta 格式为 "scope | 时间",无 component 时 scope 就是裸 source
    expect(html).toContain('>collector |');
  });
});

describe('MonitoringWebView.getHtml', () => {
  it('renders the document skeleton with overview, cards and diagnostics', () => {
    const impl = internals(makeWebView());
    const overview = impl.buildOverview([metric()]);
    const html = impl.getHtml(overview, [metric()], [diagnostic()]);

    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    // 组件类型下拉来自当前 metrics 的去重排序
    expect(html).toContain('cellapp');
    expect(html).toContain('CELLAPP1');
    expect(html).toContain('diagnostic-item');
    expect(html).toContain('snapshot ok');
  });
});
