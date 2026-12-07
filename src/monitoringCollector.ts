import * as vscode from 'vscode';
import {
  collectComponentScan,
  ComponentSample,
  ComponentScan,
  DbmgrCounters,
  DbPoolInterfaceSample,
  PoolSample
} from './backend/componentMetricsSource';
import {
  AppsLoadRow,
  KBEngineComponentInfo,
  MachineDiscoveryOptions,
  SpaceQueryResult
} from './backend/kbengineProtocol';

export interface ComponentMetrics {
  component: string;
  componentID: number;
  componentType: string;
  pid: number;
  internalAddress: string;
  cpuUsage: number;
  memoryUsage: number;
  load: number;
  connections: number;
  /** KB-VIS-002: cellapp cells count (broadcast extradata1). */
  cellCount: number;
  /** KB-VIS-002: baseapp proxices count (broadcast extradata2). */
  proxices: number;
  /** KB-VIS-002: telnet port (broadcast extradata3, 0 = telnet off). */
  telnetPort: number;
  /** KB-VIS-002: engine COMPONENT_STATE byte (common.h:54, 1 = RUN). */
  state: number;
  /** KB-VIS-002: resident set in KB (usedmem/1024) for the topology table. */
  rssKb: number;
  entityCount: number;
  messagesPerSecond: number;
  objectPoolMemory: number;
  objectPoolSize: number;
  /** KB-VIS-009: full dir-enumerated pool face (empty = face silent). */
  objectPools: PoolSample[];
  /** True when the objectPools directory frame answered. */
  poolsFaceAvailable: boolean;
  /** KB-VIS-005: dbmgr write counters (null when not dbmgr / watcher silent). */
  dbmgrCounters: DbmgrCounters | null;
  /** KB-VIS-005: per-db-interface queue + threadpool face (dbmgr only). */
  dbPoolInterfaces: DbPoolInterfaceSample[];
  dbPoolsAvailable: boolean;
  uptime: number;
  status: string;
  statusLevel: 'info' | 'warning' | 'error';
  /**
   * KB-VIS-002 kill test: true when the component stopped answering the
   * machine broadcast but was seen earlier in this panel session. The row
   * keeps its last-known numbers frozen (honest, labelled with the silence
   * duration) and shows only in the topology table — never in the cards,
   * overview totals, or history series, which stay the fresh face.
   */
  stale: boolean;
  details: Array<{ label: string; value: string }>;
  lastUpdate: Date;
}

export interface SystemOverview {
  totalEntities: number;
  totalConnections: number;
  totalMessagesPerSecond: number;
  runningComponents: number;
  totalMemoryUsage: number;
  totalCpuUsage: number;
}

export interface MonitoringDiagnostic {
  timestamp: Date;
  severity: 'info' | 'warning' | 'error';
  source: 'collector' | 'machine' | 'watcher' | 'load' | 'objectPool' | 'spaces';
  component?: string;
  message: string;
}

/**
 * KB-VIS-007: per-beat querySpaces face against the cellappmgr. Injectable so
 * tests never open sockets; production wiring passes the protocol querySpaces.
 */
export type SpacesQuerier = (component: KBEngineComponentInfo) => Promise<SpaceQueryResult>;

/** KB-VIS-003: load is the engine's 0-1 smoothed value (entity_app.h calcLoad) */
export const LOAD_NEAR_FULL_THRESHOLD = 0.9;

/**
 * The honest load-alarm text for a sample, or null when there is nothing to
 * warn about. Fires at/above the threshold; NaN and negative loads stay
 * silent (a broken read is the watcher-unresponsive arm's business, not a
 * fabricated overload).
 */
export function loadAlarmReason(load: number, threshold: number = LOAD_NEAR_FULL_THRESHOLD): string | null {
  if (!Number.isFinite(load) || load < 0) {
    return null;
  }
  if (load >= 1) {
    return `组件 load=${load.toFixed(3)} 已达满载(≥1),tick 可能被吃满`;
  }
  if (load >= threshold) {
    return `组件 load=${load.toFixed(3)} 逼近满载(阈值 ${threshold}),建议关注实体规模与 tick 负载`;
  }
  return null;
}

/**
 * KB-VIS-002: the broadcast COMPONENT_STATE byte (kbe/src/lib/common/common.h:54:
 * 0=INIT, 1=RUN, 2=SHUTTINGDOWN_BEGIN, 3=SHUTTINGDOWN_RUNNING, 4=STOP). Only
 * 2/3 mean the process is actively going away; any other value keeps the
 * existing watcher-based wording.
 */
export function isShuttingDownState(state: number): boolean {
  return state === 2 || state === 3;
}

/** Honest status text: shutdown states name themselves, otherwise the watcher answer decides. */
export function describeComponentStatus(state: number, watcherResponded: boolean): string {
  if (state === 2 || state === 3) {
    return `关停中(COMPONENT_STATE=${state})`;
  }
  return watcherResponded ? 'watcher 已响应' : '仅 machine 可见，watcher 无返回';
}

type WatcherValueMap = Record<string, string | number | boolean>;

export class MonitoringCollector {
  static readonly PARTIAL_DATA_WARNING =
    '监控数据由 machine discovery 的基础状态与 watcher 的补充指标共同组成；watcher 无响应时，仍可看到 machine 返回的基础状态，但 watcher 指标会缺失。';

  private updateInterval: NodeJS.Timeout | null = null;
  private readonly metrics: ComponentMetrics[] = [];
  private readonly metricsHistory = new Map<string, ComponentMetrics[]>();
  private diagnostics: MonitoringDiagnostic[] = [];
  private refreshInFlight = false;
  private lastError: Error | null = null;
  private lastStatus = '尚未开始监控。';
  private refreshIntervalMs = 2000;
  /** KB-VIS-002: last fresh metrics per component — the raw material for disappearance red rows. */
  private readonly lastSeenMetrics = new Map<string, ComponentMetrics>();
  private readonly lastSeenAt = new Map<string, number>();
  /** The "broadcast stopped" diagnostic fires once per fresh→stale transition, not per beat. */
  private readonly staleReported = new Set<string>();
  /**
   * KB-VIS-002: the transition diagnostic persists (re-emitted each beat) for
   * as long as the component stays stale — this.diagnostics is replaced per
   * beat, so a fire-once event would evaporate and leave the red row
   * unexplained in the diagnostics feed. Cleared on reappearance.
   */
  private readonly staleDiagnostics = new Map<string, MonitoringDiagnostic>();
  private paused = false;
  /** KB-VIS-007: last-good querySpaces receipt (null until the mgr first answers). */
  private spacesSnapshot: SpaceQueryResult | null = null;
  private readonly spacesQuerier: SpacesQuerier | null;
  private spacesWarned = false;

  private _onMetricsUpdate = new vscode.EventEmitter<void>();
  readonly onMetricsUpdate = this._onMetricsUpdate.event;

  constructor(
    private context: vscode.ExtensionContext,
    private readonly discoveryOptions: MachineDiscoveryOptions = {},
    spacesQuerier: SpacesQuerier | null = null
  ) {
    this.spacesQuerier = spacesQuerier;
  }

  start(updateIntervalMs = 1000): void {
    this.refreshIntervalMs = updateIntervalMs;

    if (!this.paused) {
      this.startTimer();
      void this.refresh();
    }
  }

  async refreshNow(): Promise<void> {
    await this.refresh();
  }

  stop(): void {
    if (this.updateInterval) {
      clearInterval(this.updateInterval);
      this.updateInterval = null;
    }
  }

  setRefreshInterval(intervalMs: number): void {
    this.refreshIntervalMs = intervalMs;

    if (!this.paused) {
      this.startTimer();
    }
  }

  pause(): void {
    this.paused = true;
    this.stop();
  }

  resume(): void {
    if (!this.paused) {
      return;
    }

    this.paused = false;
    this.startTimer();
    void this.refresh();
  }

  isPaused(): boolean {
    return this.paused;
  }

  getRefreshInterval(): number {
    return this.refreshIntervalMs;
  }

  getAllMetrics(): ComponentMetrics[] {
    return [...this.metrics];
  }

  getSystemOverview(): SystemOverview {
    return this.metrics.reduce<SystemOverview>(
      (overview, metric) => {
        overview.totalEntities += metric.entityCount;
        overview.totalConnections += metric.connections;
        overview.totalMessagesPerSecond += metric.messagesPerSecond;
        overview.runningComponents += 1;
        overview.totalMemoryUsage += metric.memoryUsage;
        overview.totalCpuUsage += metric.cpuUsage;
        return overview;
      },
      {
        totalEntities: 0,
        totalConnections: 0,
        totalMessagesPerSecond: 0,
        runningComponents: 0,
        totalMemoryUsage: 0,
        totalCpuUsage: 0
      }
    );
  }

  getMetricsHistory(componentName: string, duration = 60): ComponentMetrics[] {
    const history = this.metricsHistory.get(componentName) || [];
    return history.slice(-duration);
  }

  getUnavailableReason(): string {
    if (this.lastError) {
      return this.lastError.message;
    }

    return this.lastStatus;
  }

  getStatusSummary(): string {
    return this.lastStatus;
  }

  getDiagnostics(): MonitoringDiagnostic[] {
    return [...this.diagnostics];
  }

  /** KB-VIS-007: last-good spaces topology (null until the cellappmgr answers). */
  getSpacesSnapshot(): SpaceQueryResult | null {
    return this.spacesSnapshot;
  }

  dispose(): void {
    this.stop();
    this._onMetricsUpdate.dispose();
    void this.context;
  }

  private startTimer(): void {
    this.stop();
    this.updateInterval = setInterval(() => {
      void this.refresh();
    }, this.refreshIntervalMs);
  }

  private async refresh(): Promise<void> {
    if (this.refreshInFlight) {
      return;
    }

    this.refreshInFlight = true;

    try {
      const diagnostics: MonitoringDiagnostic[] = [];
      // Shared data face (MEMMON-002): machine discovery + watcher in one
      // pipeline, the Memory Monitor panel consumes the same scans.
      const scan = await collectComponentScan(this.discoveryOptions);

      // KB-VIS-007: rides every beat, before the empty-scan early return — a
      // vanished cellappmgr must clear the topology face, not freeze it.
      await this.refreshSpaces(scan, diagnostics);

      if (scan.samples.length === 0) {
        // KB-VIS-002: an empty discovery no longer blanks the table — every
        // component seen earlier stays as a frozen red row (kill test: the
        // light must turn red, not silently vanish with the process).
        const staleRows = this.buildStaleRows(Date.now(), diagnostics);
        this.metrics.splice(0, this.metrics.length, ...staleRows);
        this.diagnostics = [
          {
            timestamp: new Date(),
            severity: 'error',
            source: 'machine',
            message: 'machine discovery 未发现任何本地 KBEngine 组件。'
          },
          ...diagnostics
        ];
        this.lastError = new Error('未发现本地 KBEngine 组件，请确认 machine 与各服务已启动。');
        this.lastStatus = this.lastError.message;
        this._onMetricsUpdate.fire();
        return;
      }

      diagnostics.push({
        timestamp: new Date(),
        severity: 'info',
        source: 'machine',
        message: `machine discovery 返回 ${scan.discoveredCount} 个可监控组件。`
      });

      const nextMetrics = scan.samples.map(sample =>
        this.toComponentMetrics(sample, diagnostics)
      );

      // KB-VIS-002 disappearance face: seen in an earlier beat, absent now.
      // The frozen row rides the snapshot (topology table shows it red);
      // cards/overview/history stay fresh-only — stale rows never enter
      // metricsHistory, so their charts stop growing instead of pinning.
      // Components present in this beat must never be frozen: the ledger still
      // holds their previous-beat entry at this point, so buildStaleRows needs
      // the live key set to tell "seen now" from "seen before, gone now".
      const present = new Set(nextMetrics.map(metric => metric.component));
      const staleRows = this.buildStaleRows(Date.now(), diagnostics, present);
      this.metrics.splice(0, this.metrics.length, ...nextMetrics, ...staleRows);
      this.diagnostics = diagnostics;

      for (const metric of nextMetrics) {
        const history = this.metricsHistory.get(metric.component) || [];
        history.push(metric);
        if (history.length > 300) {
          history.splice(0, history.length - 300);
        }
        this.metricsHistory.set(metric.component, history);
        this.lastSeenMetrics.set(metric.component, metric);
        this.lastSeenAt.set(metric.component, Date.now());
        this.staleReported.delete(metric.component);
        this.staleDiagnostics.delete(metric.component);
      }

      const incompleteCount = nextMetrics.filter(metric => metric.statusLevel !== 'info').length;
      this.lastError = null;
      this.lastStatus = incompleteCount > 0
        ? `已连接本地 machine，发现 ${nextMetrics.length} 个组件，其中 ${incompleteCount} 个 watcher 无响应。${MonitoringCollector.PARTIAL_DATA_WARNING}`
        : `已连接本地 machine，发现 ${nextMetrics.length} 个组件，watcher 数据完整。`;
      this._onMetricsUpdate.fire();
    } catch (error) {
      // KB-VIS-002: discovery itself throwing (machine unreachable) keeps the
      // seen components visible as frozen red rows for the same reason.
      const staleRows = this.buildStaleRows(Date.now(), []);
      this.metrics.splice(0, this.metrics.length, ...staleRows);
      this.lastError = error instanceof Error ? error : new Error(String(error));
      this.lastStatus = this.lastError.message;
      this.diagnostics = [
        {
          timestamp: new Date(),
          severity: 'error',
          source: 'collector',
          message: this.lastError.message
        }
      ];
      this._onMetricsUpdate.fire();
    } finally {
      this.refreshInFlight = false;
    }
  }

  /**
   * KB-VIS-002: frozen red rows for components seen in an earlier beat but
   * absent from the current one. Values stay at the last fresh sample (the
   * row says how long the broadcast has been silent); transition diagnostics
   * fire once per disappearance, not once per refresh.
   */
  /**
   * KB-VIS-007: per-beat querySpaces against the discovered cellappmgr (type 4,
   * engine COMPONENT_TYPE CELLAPPMGR). Last-good caching: one failed console beat
   * keeps the previous topology and warns once per outage — a hiccup on the
   * console port must not blank the section. No mgr in discovery clears the face
   * so the section shows its empty note instead of a topology nobody vouches for.
   */
  private async refreshSpaces(scan: ComponentScan, diagnostics: MonitoringDiagnostic[]): Promise<void> {
    if (!this.spacesQuerier) {
      return;
    }
    const manager = scan.samples.find(sample => sample.componentType === 4);
    if (!manager) {
      this.spacesSnapshot = null;
      this.spacesWarned = false;
      return;
    }
    try {
      const result = await this.spacesQuerier(manager.info);
      this.spacesSnapshot = result;
      if (this.spacesWarned) {
        diagnostics.push({
          timestamp: new Date(),
          severity: 'info',
          source: 'spaces',
          message: 'querySpaces 恢复响应，Space 承载拓扑已刷新。'
        });
      }
      this.spacesWarned = false;
    } catch (error) {
      if (!this.spacesWarned) {
        this.spacesWarned = true;
        diagnostics.push({
          timestamp: new Date(),
          severity: 'warning',
          source: 'spaces',
          message: `querySpaces 无响应，沿用上一拍拓扑（${error instanceof Error ? error.message : String(error)}）。`
        });
      }
    }
  }

  private buildStaleRows(
    now: number,
    diagnostics: MonitoringDiagnostic[],
    present?: Set<string>
  ): ComponentMetrics[] {
    const staleRows: ComponentMetrics[] = [];
    for (const [key, last] of this.lastSeenMetrics) {
      if (present?.has(key)) {
        continue;
      }
      const seenAt = this.lastSeenAt.get(key);
      if (seenAt === undefined) {
        continue;
      }
      const silentSec = Math.max(0, Math.round((now - seenAt) / 1000));
      staleRows.push({
        ...last,
        status: `machine 广播已停 ${silentSec}s（组件可能已退出）`,
        statusLevel: 'error',
        stale: true,
        lastUpdate: new Date(now)
      });
      if (!this.staleReported.has(key)) {
        this.staleReported.add(key);
        this.staleDiagnostics.set(key, {
          timestamp: new Date(now),
          severity: 'error',
          source: 'machine',
          component: key,
          message: `组件 ${key} 停止 machine 广播已 ${silentSec}s，状态灯转红。`
        });
      }
      const staleDiag = this.staleDiagnostics.get(key);
      if (staleDiag) {
        diagnostics.push(staleDiag);
      }
    }
    return staleRows;
  }

  /** Presentation mapping: shared sample -> Server Monitoring metric row. */
  private toComponentMetrics(
    sample: ComponentSample,
    diagnostics: MonitoringDiagnostic[]
  ): ComponentMetrics {
    if (!sample.watcherResponded) {
      diagnostics.push({
        timestamp: new Date(),
        severity: 'warning',
        source: 'watcher',
        component: sample.component,
        message: 'TCP 连接已发现组件，但 root/stats watcher 查询没有返回值。'
      });
    } else {
      diagnostics.push({
        timestamp: new Date(),
        severity: 'info',
        source: 'watcher',
        component: sample.component,
        message: `watcher 已返回 root=${Object.keys(sample.rootValues).length} 项, stats=${Object.keys(sample.statsValues).length} 项。`
      });
    }

    // KB-VIS-003: alarm diagnostic as load approaches 1 (engine load is a 0-1
    // smoothed value, entity_app.h calcLoad; alarm from 0.9, 1 = fully
    // loaded). NaN/negative stay silent and fall to the watcher-unresponsive arm.
    const loadAlarm = loadAlarmReason(sample.load);
    if (loadAlarm !== null) {
      diagnostics.push({
        timestamp: new Date(),
        severity: 'warning',
        source: 'load',
        component: sample.component,
        message: loadAlarm
      });
    }

    // KB-VIS-009: a pool whose size reached max has stopped recycling —
    // beyond this point every allocation falls back to bare new/delete until
    // the pool shrinks (objectpool.h:280). Alarm per exhausted pool.
    for (const pool of sample.allPools) {
      if (pool.max !== undefined && pool.max > 0 && pool.size >= pool.max) {
        diagnostics.push({
          timestamp: new Date(),
          severity: 'warning',
          source: 'objectPool',
          component: sample.component,
          message: `objectPools/${pool.type} has filled up (size=${pool.size} >= max=${pool.max}), degraded to bare new`
        });
      }
    }

    return {
      component: sample.component,
      componentID: sample.componentID,
      componentType: sample.componentTypeName,
      pid: sample.pid,
      internalAddress: sample.internalAddress,
      cpuUsage: sample.cpu,
      memoryUsage: sample.memPercent,
      load: sample.load,
      connections: sample.connections,
      cellCount: sample.cellCount,
      proxices: sample.proxices,
      telnetPort: sample.telnetPort,
      state: sample.state,
      rssKb: sample.rssKb,
      entityCount: sample.entityCount,
      messagesPerSecond: sample.messagesPerSecond,
      objectPoolMemory: this.resolveObjectPoolMemory(
        sample.witnessPoolValues,
        sample.entityRefPoolValues
      ),
      objectPoolSize: this.resolveObjectPoolSize(
        sample.witnessPoolValues,
        sample.entityRefPoolValues
      ),
      objectPools: sample.allPools,
      poolsFaceAvailable: sample.poolsFaceAvailable,
      dbmgrCounters: sample.dbmgrCounters,
      dbPoolInterfaces: sample.dbPoolInterfaces,
      dbPoolsAvailable: sample.dbPoolsAvailable,
      uptime: sample.uptime,
      status: describeComponentStatus(sample.state, sample.watcherResponded),
      statusLevel: isShuttingDownState(sample.state) ? 'warning'
        : (sample.watcherResponded ? 'info' : 'warning'),
      stale: false,
      details: this.buildDetails(
        sample.info,
        sample.rootValues,
        sample.statsValues,
        sample.witnessPoolValues,
        sample.entityRefPoolValues,
        sample.appsLoads,
        {
          cellCount: sample.cellCount,
          proxices: sample.proxices,
          telnetPort: sample.telnetPort
        }
      ),
      lastUpdate: new Date()
    };
  }

  private buildDetails(
    component: KBEngineComponentInfo,
    rootValues: WatcherValueMap,
    statsValues: WatcherValueMap,
    witnessPoolValues: WatcherValueMap,
    entityRefPoolValues: WatcherValueMap,
    appsLoads?: AppsLoadRow[] | null,
    /** KB-VIS-002: broadcast topology vitals (cellapp cells / baseapp proxices + telnet). */
    topology?: { cellCount: number; proxices: number; telnetPort: number }
  ): Array<{ label: string; value: string }> {
    const details: Array<{ label: string; value: string }> = [];

    const push = (label: string, value: string | number | boolean | undefined) => {
      if (value === undefined || value === '') {
        return;
      }

      details.push({ label, value: String(value) });
    };

    push('UID', component.uid);
    push('GlobalOrder', this.resolveNumber(rootValues.globalOrder));
    push('GroupOrder', this.resolveNumber(rootValues.groupOrder));

    switch (component.componentType) {
      case 10:
        push('总日志数', this.resolveNumber(statsValues.totalNumlogs));
        push('缓存日志', this.resolveNumber(statsValues.bufferedLogsSize));
        break;
      case 1:
        push('写实体数', this.resolveNumber(rootValues.numWrittenEntity));
        push('删实体数', this.resolveNumber(rootValues.numRemovedEntity));
        push('查实体数', this.resolveNumber(rootValues.numQueryEntity));
        push('建账号数', this.resolveNumber(rootValues.numCreatedAccount));
        break;
      case 3:
      case 4:
        // KB-VIS-003: the manager's own load ledger (queryAppsLoads receipt) —
        // per-app loads as seen by the mgr side, cross-checkable against each
        // app's `load` watcher row in the same panel.
        if (appsLoads && appsLoads.length > 0) {
          const componentName = component.componentType === 3 ? 'baseapp' : 'cellapp';
          push(
            '在管 app 负载',
            appsLoads
              .map(row => `${componentName}#${row.componentID} load=${row.load.toFixed(3)} n=${row.numEntities}`)
              .join(', ')
          );
        }
        break;
      case 6:
        push('Proxy 数', this.resolveNumber(rootValues.numProxices));
        push('客户端数', this.resolveNumber(rootValues.numClients));
        // KB-VIS-002: proxices + telnet ride the machine broadcast
        // (components.cpp:907-910); shown only when non-zero — the topology
        // table columns always carry them, including the off/zero face.
        if (topology && topology.proxices > 0) {
          push('Proxice 数', topology.proxices);
        }
        if (topology && topology.telnetPort > 0) {
          push('Telnet 端口', topology.telnetPort);
        }
        break;
      case 5:
        push('Space 数', this.resolveNumber(rootValues.spaceSize));
        push('Witness 池大小', this.resolveNumber(witnessPoolValues.size));
        push('Witness 池峰值', this.resolveNumber(witnessPoolValues.max));
        push('Witness 池内存', this.resolveNumber(witnessPoolValues.memory));
        push('Witness 分配次数', this.resolveNumber(witnessPoolValues.totalAllocs));
        push('Witness 已销毁', this.resolveBooleanLabel(witnessPoolValues.isDestroyed));
        push('EntityRef 池大小', this.resolveNumber(entityRefPoolValues.size));
        push('EntityRef 池峰值', this.resolveNumber(entityRefPoolValues.max));
        push('EntityRef 池内存', this.resolveNumber(entityRefPoolValues.memory));
        push('EntityRef 分配次数', this.resolveNumber(entityRefPoolValues.totalAllocs));
        push('EntityRef 已销毁', this.resolveBooleanLabel(entityRefPoolValues.isDestroyed));
        // KB-VIS-002: cells + telnet ride the broadcast (components.cpp:901-903)
        // at no extra watcher cost; zero faces live in the topology table.
        if (topology && topology.cellCount > 0) {
          push('Cell 数', topology.cellCount);
        }
        if (topology && topology.telnetPort > 0) {
          push('Telnet 端口', topology.telnetPort);
        }
        break;
      default:
        break;
    }

    if (details.length === 0) {
      push('Watcher', Object.keys(rootValues).length > 0 || Object.keys(statsValues).length > 0 ? '已响应' : '无返回');
    }

    return details.slice(0, component.componentType === 5 ? 10 : 6);
  }

  private resolveObjectPoolMemory(
    witnessPoolValues: WatcherValueMap,
    entityRefPoolValues: WatcherValueMap
  ): number {
    return (
      (this.resolveNumber(witnessPoolValues.memory) ?? 0) +
      (this.resolveNumber(entityRefPoolValues.memory) ?? 0)
    );
  }

  private resolveObjectPoolSize(
    witnessPoolValues: WatcherValueMap,
    entityRefPoolValues: WatcherValueMap
  ): number {
    return (
      (this.resolveNumber(witnessPoolValues.size) ?? 0) +
      (this.resolveNumber(entityRefPoolValues.size) ?? 0)
    );
  }

  private resolveNumber(value: string | number | boolean | undefined): number | undefined {
    if (typeof value === 'number') {
      return value;
    }

    if (typeof value === 'boolean') {
      return value ? 1 : 0;
    }

    if (typeof value === 'string' && value.length > 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    }

    return undefined;
  }

  private resolveBooleanLabel(value: string | number | boolean | undefined): string | undefined {
    if (typeof value === 'boolean') {
      return value ? '是' : '否';
    }

    const resolved = this.resolveNumber(value);
    if (resolved === undefined) {
      return undefined;
    }

    return resolved > 0 ? '是' : '否';
  }

  private toSafeNumber(value: bigint): number {
    return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
  }
}
