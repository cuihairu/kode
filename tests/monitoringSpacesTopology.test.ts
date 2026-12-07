import { afterEach, describe, expect, it, vi } from 'vitest';
import { MonitoringCollector } from '../src/monitoringCollector';
import { formatSpacesTopology, renderMonitoringWebview } from '../src/monitoringWebViewHtml';
import type { ComponentSample, ComponentScan } from '../src/backend/componentMetricsSource';
import type { KBEngineComponentInfo, MachineDiscoveryOptions, SpaceQueryResult } from '../src/backend/kbengineProtocol';

// KB-VIS-007 spaces face: the collector's per-beat querySpaces against the
// cellappmgr rides the scripted-scan queue (no real UDP/TCP). Locks: last-good
// caching through a console outage (one warning per outage, not per beat),
// cleared when the mgr leaves discovery, inert without an injected querier;
// render encodes the cell count into the node box and shows an honest empty
// note while the mgr has never answered.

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

const makeInfo = (componentType: number, id: number): KBEngineComponentInfo =>
  ({
    componentType,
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
    intport: 2000 + id,
    extaddr: '127.0.0.1',
    extaddrEx: '',
    extport: 0,
    backaddr: '',
    backport: 0,
    pid: 1000 + id,
    cpuAvg1: 0,
    cpuAvg5: 0,
    cpuAvg15: 0,
    startTime: 0,
    componentName: componentType === 4 ? 'cellappmgr' : 'cellapp1',
    machineName: 'localhost'
  } as unknown as KBEngineComponentInfo);

const makeSample = (componentType: number, id: number): ComponentSample =>
  ({
    component: componentType === 4 ? 'cellappmgr' : 'cellapp1',
    componentType,
    componentTypeName: componentType === 4 ? 'cellappmgr' : 'cellapp',
    componentID: id,
    pid: 1000 + id,
    internalAddress: '127.0.0.1:2000' + id,
    cpu: 1.5,
    rssKb: 2048,
    memPercent: 3.5,
    load: 0.2,
    entityCount: componentType === 5 ? 7 : 0,
    connections: 0,
    cellCount: componentType === 5 ? 3 : 0,
    proxices: 0,
    telnetPort: 32000,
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
    info: makeInfo(componentType, id)
  } as unknown as ComponentSample);

const receipt = (spaces: Array<{ cellappID: number; spaceID: number; cells: number[] }>): SpaceQueryResult => ({
  componentType: 4,
  componentID: 100n,
  spaces: spaces.map(space => ({
    componentType: 4,
    componentID: 100n,
    cellappID: BigInt(space.cellappID),
    spaceID: space.spaceID,
    geomappingPath: 'spaces/x1001',
    scriptModuleName: 'Space',
    cells: space.cells
  }))
});

const queueScan = (samples: ComponentSample[]): void => {
  scanState.impl = async () => ({ samples, discoveredCount: samples.length });
};

describe('collector spaces face', () => {
  it('caches the receipt per beat and exposes it', async () => {
    queueScan([makeSample(4, 100), makeSample(5, 101)]);
    const queries: KBEngineComponentInfo[] = [];
    const collector = new MonitoringCollector({} as never, {}, async component => {
      queries.push(component);
      return receipt([{ cellappID: 101, spaceID: 1, cells: [900, 901] }]);
    });
    await collector.refreshNow();
    expect(queries).toHaveLength(1);
    expect(queries[0].componentType).toBe(4);
    expect(collector.getSpacesSnapshot()?.spaces[0].cells).toEqual([900, 901]);

    // Next beat: the face answers again, snapshot refreshes in place.
    queueScan([makeSample(4, 100), makeSample(5, 101)]);
    scanState.impl = async () => ({ samples: [makeSample(4, 100), makeSample(5, 101)], discoveredCount: 2 });
    await collector.refreshNow();
    expect(queries).toHaveLength(2);
    collector.dispose();
  });

  it('keeps the last-good topology through a console outage and warns once', async () => {
    queueScan([makeSample(4, 100), makeSample(5, 101)]);
    let fail = false;
    const collector = new MonitoringCollector({} as never, {}, async () => {
      if (fail) {
        throw new Error('ECONNREFUSED');
      }
      return receipt([{ cellappID: 101, spaceID: 1, cells: [900] }]);
    });
    await collector.refreshNow();
    expect(collector.getSpacesSnapshot()?.spaces[0].spaceID).toBe(1);

    fail = true;
    await collector.refreshNow();
    expect(collector.getSpacesSnapshot()?.spaces[0].spaceID).toBe(1);
    const outage = collector.getDiagnostics().filter(item => item.source === 'spaces');
    expect(outage).toHaveLength(1);
    expect(outage[0].severity).toBe('warning');
    expect(outage[0].message).toContain('ECONNREFUSED');

    // Second failing beat: warning suppressed, snapshot still last-good.
    await collector.refreshNow();
    const outageAgain = collector.getDiagnostics().filter(item => item.source === 'spaces');
    expect(outageAgain).toHaveLength(0);

    // Recovery: info diagnostic, warning flag reset.
    fail = false;
    await collector.refreshNow();
    expect(collector.getSpacesSnapshot()?.spaces[0].spaceID).toBe(1);
    collector.dispose();
  });

  it('clears the face when the cellappmgr leaves discovery', async () => {
    queueScan([makeSample(4, 100), makeSample(5, 101)]);
    const collector = new MonitoringCollector({} as never, {}, async () =>
      receipt([{ cellappID: 101, spaceID: 1, cells: [900] }]));
    await collector.refreshNow();
    expect(collector.getSpacesSnapshot()).not.toBeNull();

    queueScan([makeSample(5, 101)]);
    await collector.refreshNow();
    expect(collector.getSpacesSnapshot()).toBeNull();
    collector.dispose();
  });

  it('stays inert without an injected querier', async () => {
    queueScan([makeSample(4, 100), makeSample(5, 101)]);
    const collector = new MonitoringCollector({} as never);
    await collector.refreshNow();
    expect(collector.getSpacesSnapshot()).toBeNull();
    expect(collector.getDiagnostics().filter(item => item.source === 'spaces')).toHaveLength(0);
    collector.dispose();
  });
});

describe('space topology render', () => {
  it('encodes the cell count into the node box and mounts per cellapp', () => {
    const html = formatSpacesTopology(
      receipt([
        { cellappID: 101, spaceID: 1, cells: [900] },
        { cellappID: 101, spaceID: 2, cells: [901, 902, 903] }
      ])
    );
    expect(html).toContain('data-space-id="1"');
    expect(html).toContain('data-space-id="2"');
    // 1 cell -> 30+10=40px, 3 cells -> 30+30=60px (capped at 72).
    expect(html).toContain('width:40px');
    expect(html).toContain('width:60px');
    expect(html).toContain('CellApp 101');
  });

  it('renders the honest empty note while the mgr has not answered', () => {
    expect(formatSpacesTopology(null)).toContain('尚未应答 querySpaces');
    expect(formatSpacesTopology(receipt([]))).toContain('尚未应答 querySpaces');
  });

  it('mounts into the page after the component topology table', () => {
    const options = {
      overview: {
        totalEntities: 0,
        totalConnections: 0,
        totalMessagesPerSecond: 0,
        runningComponents: 1,
        totalMemoryUsage: 0,
        totalCpuUsage: 0
      },
      metrics: [],
      staleMetrics: [],
      spaces: receipt([{ cellappID: 101, spaceID: 1, cells: [900] }]),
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
      chartAssetUri: 'vscode-webview://chart.min.js'
    };
    const html = renderMonitoringWebview(options);
    expect(html).toContain('id="spaces-topology"');
    expect(html).toContain("command: 'openSpaceViewer'");
    expect(html).toContain('width:40px');
  });
});
