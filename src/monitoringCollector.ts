import * as vscode from 'vscode';
import {
  collectComponentScan,
  ComponentSample,
  DbmgrCounters,
  DbPoolInterfaceSample,
  PoolSample
} from './backend/componentMetricsSource';
import {
  AppsLoadRow,
  KBEngineComponentInfo,
  MachineDiscoveryOptions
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
  source: 'collector' | 'machine' | 'watcher' | 'load' | 'objectPool';
  component?: string;
  message: string;
}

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
  private paused = false;

  private _onMetricsUpdate = new vscode.EventEmitter<void>();
  readonly onMetricsUpdate = this._onMetricsUpdate.event;

  constructor(
    private context: vscode.ExtensionContext,
    private readonly discoveryOptions: MachineDiscoveryOptions = {}
  ) {}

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

      if (scan.samples.length === 0) {
        this.metrics.length = 0;
        this.diagnostics = [
          {
            timestamp: new Date(),
            severity: 'error',
            source: 'machine',
            message: 'machine discovery 未发现任何本地 KBEngine 组件。'
          }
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

      this.metrics.splice(0, this.metrics.length, ...nextMetrics);
      this.diagnostics = diagnostics;

      for (const metric of nextMetrics) {
        const history = this.metricsHistory.get(metric.component) || [];
        history.push(metric);
        if (history.length > 300) {
          history.splice(0, history.length - 300);
        }
        this.metricsHistory.set(metric.component, history);
      }

      const incompleteCount = nextMetrics.filter(metric => metric.statusLevel !== 'info').length;
      this.lastError = null;
      this.lastStatus = incompleteCount > 0
        ? `已连接本地 machine，发现 ${nextMetrics.length} 个组件，其中 ${incompleteCount} 个 watcher 无响应。${MonitoringCollector.PARTIAL_DATA_WARNING}`
        : `已连接本地 machine，发现 ${nextMetrics.length} 个组件，watcher 数据完整。`;
      this._onMetricsUpdate.fire();
    } catch (error) {
      this.metrics.length = 0;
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
      status: sample.watcherResponded ? 'watcher 已响应' : '仅 machine 可见，watcher 无返回',
      statusLevel: sample.watcherResponded ? 'info' : 'warning',
      details: this.buildDetails(
        sample.info,
        sample.rootValues,
        sample.statsValues,
        sample.witnessPoolValues,
        sample.entityRefPoolValues,
        sample.appsLoads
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
    appsLoads?: AppsLoadRow[] | null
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
