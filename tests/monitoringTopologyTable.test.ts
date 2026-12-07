import type { ComponentMetrics } from '../src/monitoringCollector';
import { describe, expect, it } from 'vitest';
import { formatTopologyTable, renderMonitoringWebview } from '../src/monitoringWebViewHtml';

// KB-VIS-002 topology table face: manager/infra rows are roots, managed apps
// (cellapp/baseapp) sit indented and sorted last, the status dot mirrors
// statusLevel, per-type columns only fill for their owning type (never
// invented), and stale rows render red with their frozen numbers.

const metric = (overrides: Partial<ComponentMetrics> = {}): ComponentMetrics => ({
  component: 'cellapp1',
  componentID: 101,
  componentType: 'cellapp',
  pid: 1000,
  internalAddress: '127.0.0.1:20001',
  cpuUsage: 12.34,
  memoryUsage: 3.6,
  load: 0.5,
  connections: 2,
  cellCount: 3,
  proxices: 0,
  telnetPort: 32000,
  state: 1,
  rssKb: 2048,
  entityCount: 5,
  messagesPerSecond: 7,
  objectPoolMemory: 1,
  objectPoolSize: 2,
  objectPools: [],
  poolsFaceAvailable: false,
  uptime: 10,
  status: 'watcher 已响应',
  statusLevel: 'info',
  stale: false,
  details: [],
  lastUpdate: new Date(0),
  ...overrides
});

const renderOptions = (metrics: ComponentMetrics[], staleMetrics: ComponentMetrics[]) => ({
  overview: {
    totalEntities: 0,
    totalConnections: 0,
    totalMessagesPerSecond: 0,
    runningComponents: 1,
    totalMemoryUsage: 0,
    totalCpuUsage: 0
  },
  metrics,
  staleMetrics,
  diagnostics: [],
  componentFilter: '',
  diagnosticFilter: '',
  keywordFilter: '',
  historyWindow: 60,
  statusSummary: 'ok',
  isPaused: false,
  refreshInterval: 2000,
  historySeries: [] as never,
  cspSource: 'vscode-webview:',
  chartAssetUri: 'vscode-webview-resource:chart.js'
});

describe('formatTopologyTable', () => {
  it('sorts manager/infra rows first and indents managed apps last', () => {
    const html = formatTopologyTable([
      metric({ component: 'cellapp1', componentType: 'cellapp', componentID: 5 }),
      metric({ component: 'baseappmgr', componentType: 'baseappmgr', componentID: 1 }),
      metric({ component: 'baseapp1', componentType: 'baseapp', componentID: 6 }),
      metric({ component: 'dbmgr', componentType: 'dbmgr', componentID: 2 })
    ]);
    const order = [
      html.indexOf('>baseappmgr<'),
      html.indexOf('>dbmgr<'),
      html.indexOf('>baseapp1<'),
      html.indexOf('>cellapp1<')
    ];
    expect(order.every(pos => pos > 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // managed rows carry the indent class; infra rows do not
    expect(html).toContain('topo-name topo-name-managed">cellapp1');
    expect(html).toContain('topo-name topo-name-managed">baseapp1');
    expect(html).not.toContain('topo-name topo-name-managed">dbmgr');
    expect(html).not.toContain('topo-name topo-name-managed">baseappmgr');
  });

  it('fills per-type columns only for the owning type and formats the vitals', () => {
    const html = formatTopologyTable([
      metric({ component: 'cellapp1', componentType: 'cellapp' }),
      metric({
        component: 'baseapp1',
        componentType: 'baseapp',
        componentID: 9,
        pid: 2000,
        connections: 4,
        proxices: 1,
        telnetPort: 33000,
        cpuUsage: 0,
        memoryUsage: 0,
        rssKb: 4096,
        entityCount: 0
      })
    ]);
    // cells column: cellapp only; clients column: baseapp only
    expect(html).toContain('<td>3</td>');
    expect(html).toContain('<td>4</td>');
    // vitals formatting: cpu/mem percent + RSS MB conversion from KB
    expect(html).toContain('<td>12.3%</td>');
    expect(html).toContain('<td>2.0 MB</td>');
    expect(html).toContain('<td>4.0 MB</td>');
    // telnet port shows the port; the other row is not asserted here
    expect(html).toContain('<td>32000</td>');
    expect(html).toContain('<td>33000</td>');
  });

  it('renders telnet off and absent markers for zero values', () => {
    const html = formatTopologyTable([
      metric({ component: 'cellapp1', componentType: 'cellapp', telnetPort: 0, proxices: 0 })
    ]);
    expect(html).toContain('>关</td>');
    // non-owning columns show the absent marker (proxices for a cellapp row)
    expect(html).toContain('>—</td>');
  });

  it('marks stale rows with the stale class and red error dot', () => {
    const html = formatTopologyTable([
      metric({
        component: 'cellapp1',
        stale: true,
        statusLevel: 'error',
        status: 'machine 广播已停 12s（组件可能已退出）'
      }),
      metric({ component: 'baseapp1', componentType: 'baseapp', componentID: 9 })
    ]);
    expect(html).toContain('topo-row topo-row-stale');
    expect(html).toContain('topo-dot topo-dot-error');
    expect(html).toContain('machine 广播已停 12s');
    expect(html).toContain('topo-dot topo-dot-info');
    // the fresh baseapp row never gets the stale class
    expect(html.match(/topo-row-stale/g)).toHaveLength(1);
  });

  it('mirrors warning and shutting-down levels on the dot', () => {
    const html = formatTopologyTable([
      metric({ component: 'cellapp1', statusLevel: 'warning', status: '关停中(COMPONENT_STATE=2)' })
    ]);
    expect(html).toContain('topo-dot topo-dot-warning');
    expect(html).toContain('关停中(COMPONENT_STATE=2)');
  });
});

describe('renderMonitoringWebview topology mount', () => {
  it('mounts the topology table before the metric cards and includes stale rows', () => {
    const fresh = metric({ component: 'cellapp1', componentType: 'cellapp' });
    const stale = metric({
      component: 'baseapp1',
      componentType: 'baseapp',
      componentID: 9,
      stale: true,
      statusLevel: 'error',
      status: 'machine 广播已停 3s（组件可能已退出）'
    });
    const html = renderMonitoringWebview(renderOptions([fresh], [stale]));
    expect(html).toContain('<div class="topo-card">');
    expect(html).toContain('>baseapp1<');
    // stale rows appear in the table but never as fresh metric cards;
    // needle uses the DOM mount (bare class names also live in the CSS block)
    expect(html.indexOf('<div class="topo-card">'))
      .toBeLessThan(html.indexOf('<div class="metrics-grid'));
  });

  it('renders the topology table even when both faces are empty', () => {
    const html = renderMonitoringWebview(renderOptions([], []));
    expect(html).toContain('<div class="topo-card">');
    // the CSS block carries the selector; assert no stale row element renders
    expect(html).not.toContain('<tr class="topo-row topo-row-stale">');
  });
});
