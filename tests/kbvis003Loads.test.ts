/**
 * KB-VIS-003 component-load faces: the queryAppsLoads wire codec (per-manager
 * row shapes over a real socket), the near-full load alarm text, the mgr
 * managed-app load detail row, and the webview load chart faces (dual axis +
 * ranked bar canvas).
 */
import * as net from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BASEAPPMGR_QUERY_APPS_LOADS_MSG_ID,
  CELLAPPMGR_QUERY_APPS_LOADS_MSG_ID,
  CONSOLE_PROFILE_CB_MSG_ID,
  buildFrame,
  parseAppsLoadsFrame,
  queryAppsLoads,
  type KBEngineComponentInfo
} from '../src/backend/kbengineProtocol';
import { LOAD_NEAR_FULL_THRESHOLD, MonitoringCollector, loadAlarmReason } from '../src/monitoringCollector';
import { renderMonitoringWebview } from '../src/monitoringWebViewHtml';

const servers: net.Server[] = [];
const rawRequests: Buffer[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve())))
  );
  rawRequests.length = 0;
});

const makeComponent = (componentType: number, intport: number): KBEngineComponentInfo => ({
  uid: 0,
  username: 'kbe',
  componentType,
  componentID: 900n,
  componentIDEx: 0n,
  globalOrderID: 1,
  groupOrderID: 1,
  genuuidSections: 0,
  intaddr: '127.0.0.1',
  intport,
  extaddr: '',
  extport: 0,
  extaddrEx: '',
  pid: 1000,
  cpu: 0,
  mem: 0,
  usedmem: 0,
  state: 1,
  machineID: 0,
  extradata: 0n,
  extradata1: 0n,
  extradata2: 0n,
  extradata3: 0n,
  backaddr: 0,
  backport: 0,
  componentName: 'cellappmgr',
  fullName: 'cellappmgr'
});

/** cellappmgr row: uint64 id + float load + int32 n + uint32 flags (20 bytes) */
const cellappmgrRow = (id: bigint, load: number, numEntities: number): Buffer => {
  const row = Buffer.alloc(20);
  row.writeBigUInt64LE(id, 0);
  row.writeFloatLE(load, 8);
  row.writeInt32LE(numEntities, 12);
  row.writeUInt32LE(0, 16);
  return row;
};

/** baseappmgr row: uint64 id + float load + 3×int32 + uint32 flags (28 bytes) */
const baseappmgrRow = (id: bigint, load: number, numEntitys: number, numEntities: number, numProxices: number): Buffer => {
  const row = Buffer.alloc(28);
  row.writeBigUInt64LE(id, 0);
  row.writeFloatLE(load, 8);
  row.writeInt32LE(numEntitys, 12);
  row.writeInt32LE(numEntities, 16);
  row.writeInt32LE(numProxices, 20);
  row.writeUInt32LE(1, 24);
  return row;
};

describe('parseAppsLoadsFrame(线格式)', () => {
  it('cellappmgr 20 字节行:两行全解 + 尾部残行丢弃', () => {
    const body = Buffer.concat([
      cellappmgrRow(901n, 0.25, 5),
      cellappmgrRow(902n, 0.125, 7),
      Buffer.from([0x01, 0x02, 0x03]) // trailing partial row
    ]);
    const rows = parseAppsLoadsFrame(body, 4);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.componentID).toBe(901);
    expect(rows[0]?.load).toBeCloseTo(0.25, 5);
    expect(rows[0]?.numEntities).toBe(5);
    expect(rows[0]?.numBases).toBeNull();
    expect(rows[0]?.numProxices).toBeNull();
    expect(rows[0]?.flags).toBe(0);
    expect(rows[1]?.componentID).toBe(902);
    expect(rows[1]?.load).toBeCloseTo(0.125, 5);
    expect(rows[1]?.numEntities).toBe(7);
  });

  it('baseappmgr 28 字节行:numBases/numProxices 带回', () => {
    const rows = parseAppsLoadsFrame(baseappmgrRow(800n, 0.5, 3, 12, 4), 3);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.componentID).toBe(800);
    expect(rows[0]?.load).toBeCloseTo(0.5, 5);
    expect(rows[0]?.numEntities).toBe(12);
    expect(rows[0]?.numBases).toBe(3);
    expect(rows[0]?.numProxices).toBe(4);
    expect(rows[0]?.flags).toBe(1);
  });

  it('空体与未知类型都回空表', () => {
    expect(parseAppsLoadsFrame(Buffer.alloc(0), 4)).toEqual([]);
    expect(parseAppsLoadsFrame(cellappmgrRow(1n, 0.1, 1), 5)).toEqual([]);
  });
});

describe('queryAppsLoads(真实 socket)', () => {
  it('发 50002 空体帧,解析 65503 回执行', async () => {
    const server = net.createServer(socket => {
      socket.on('data', chunk => {
        rawRequests.push(chunk);
        const body = Buffer.concat([cellappmgrRow(901n, 0.25, 5), cellappmgrRow(902n, 0.5, 9)]);
        socket.write(buildFrame(CONSOLE_PROFILE_CB_MSG_ID, body));
      });
    });
    servers.push(server);
    const port = await new Promise<number>(resolve => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });

    const rows = await queryAppsLoads(makeComponent(4, port), 2000);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.componentID).toBe(901);
    expect(rows[1]?.numEntities).toBe(9);

    // per-request byte-exact assertions: msgid 50002, empty body
    expect(rawRequests).toHaveLength(1);
    expect(rawRequests[0]?.readUInt16LE(0)).toBe(CELLAPPMGR_QUERY_APPS_LOADS_MSG_ID);
    expect(rawRequests[0]?.readUInt16LE(2)).toBe(0);
  });

  it('baseappmgr 走 50001;baseapp(非 mgr)不连接直接回空', async () => {
    const server = net.createServer(socket => {
      socket.on('data', chunk => {
        rawRequests.push(chunk);
        socket.write(buildFrame(CONSOLE_PROFILE_CB_MSG_ID, baseappmgrRow(800n, 0.1, 2, 3, 1)));
      });
    });
    servers.push(server);
    const port = await new Promise<number>(resolve => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });

    const rows = await queryAppsLoads(makeComponent(3, port), 2000);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.load).toBeCloseTo(0.1, 5);
    expect(rows[0]?.numEntities).toBe(3);
    expect(rows[0]?.numBases).toBe(2);
    expect(rows[0]?.numProxices).toBe(1);
    expect(rawRequests[0]?.readUInt16LE(0)).toBe(BASEAPPMGR_QUERY_APPS_LOADS_MSG_ID);

    // non-mgr components: no frame is sent, no connection is made, empty rows
    const baseappRows = await queryAppsLoads(makeComponent(6, port), 2000);
    expect(baseappRows).toEqual([]);
    expect(rawRequests).toHaveLength(1);
  });
});

describe('loadAlarmReason(逼近满载告警文案)', () => {
  it('≥阈值告警,≥1 满载文案,<阈值/NaN/负值静默', () => {
    expect(loadAlarmReason(0.95)).toContain('逼近满载');
    expect(loadAlarmReason(0.95)).toContain('0.950');
    expect(loadAlarmReason(LOAD_NEAR_FULL_THRESHOLD)).toContain('逼近满载');
    expect(loadAlarmReason(1.0)).toContain('满载');
    expect(loadAlarmReason(1.4)).toContain('已达满载');
    expect(loadAlarmReason(0.89)).toBeNull();
    expect(loadAlarmReason(0)).toBeNull();
    expect(loadAlarmReason(Number.NaN)).toBeNull();
    expect(loadAlarmReason(-0.1)).toBeNull();
  });
});

describe('buildDetails 在管 app 负载行(mgr 组件)', () => {
  const makeCollector = () => new MonitoringCollector({} as never);

  it('cellappmgr 带负载行,无回执时不出行', () => {
    const impl = makeCollector() as unknown as {
      buildDetails(
        component: KBEngineComponentInfo,
        rootValues: Record<string, never>,
        statsValues: Record<string, never>,
        witness: Record<string, never>,
        entityRef: Record<string, never>,
        appsLoads: Array<{ componentID: number; load: number; numEntities: number }> | null
      ): Array<{ label: string; value: string }>;
    };
    const info = makeComponent(4, 20000);

    const withRows = impl.buildDetails(info, {}, {}, {}, {}, [
      { componentID: 901, load: 0.25, numEntities: 5 }
    ]);
    const row = withRows.find(entry => entry.label === '在管 app 负载');
    expect(row?.value).toContain('cellapp#901');
    expect(row?.value).toContain('load=0.250');
    expect(row?.value).toContain('n=5');

    const withoutRows = impl.buildDetails(info, {}, {}, {}, {}, null);
    expect(withoutRows.find(entry => entry.label === '在管 app 负载')).toBeUndefined();

    const baseappInfo = makeComponent(3, 20001);
    const baseRows = impl.buildDetails(baseappInfo, {}, {}, {}, {}, [
      { componentID: 800, load: 0.5, numEntities: 3 }
    ]);
    expect(baseRows.find(entry => entry.label === '在管 app 负载')?.value).toContain('baseapp#800');
  });
});

describe('webview 负载图双轴+排行条形', () => {
  const metric = () => ({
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
    status: 'watcher 已响应',
    statusLevel: 'info' as const,
    details: [],
    lastUpdate: new Date(0)
  });

  it('渲染 loadRankChart 画布与实体右轴数据集', () => {
    const html = renderMonitoringWebview({
      overview: {
        totalEntities: 5,
        totalConnections: 2,
        totalMessagesPerSecond: 7,
        runningComponents: 1,
        totalMemoryUsage: 100,
        totalCpuUsage: 10
      },
      metrics: [metric()],
      staleMetrics: [],
      diagnostics: [],
      componentFilter: '',
      diagnosticFilter: '',
      keywordFilter: '',
      historyWindow: 60,
      statusSummary: 'ok',
      isPaused: false,
      refreshInterval: 2000,
      historySeries: [
        {
          component: 'cellapp1',
          points: [
            {
              timestamp: new Date(0).toISOString(),
              cpuUsage: 10,
              memoryUsage: 100,
              load: 0.5,
              messagesPerSecond: 7,
              objectPoolMemory: 1,
              objectPoolSize: 2,
              connections: 2,
              entityCount: 5,
              dbmgrWrittenTotal: null,
              dbmgrWritesPerSecond: null,
              dbmgrBacklogTasks: null,
              dbmgrBufferedTasks: null
            }
          ]
        }
      ],
      cspSource: 'vscode-webview:',
      chartAssetUri: 'vscode-webview-resource:chart.js'
    });
    expect(html).toContain('loadRankChart');
    // dual-axis entity datasets: the entityCount dataset is pinned to the y1 axis
    expect(html).toContain('yAxisID');
    expect(html).toContain("yAxisID: 'y1'");
    // ranked bars plot the current-beat load, x axis 0-1
    expect(html).toContain("indexAxis: 'y'");
    expect(html).toContain('suggestedMax: 1');
  });
});
