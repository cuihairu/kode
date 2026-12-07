import type { ComponentMetrics, MonitoringDiagnostic, SystemOverview } from './monitoringCollector';
import type { PoolSample } from './backend/componentMetricsSource';
import type { SpaceQueryResult, SpaceSnapshot } from './backend/kbengineProtocol';
import { randomNonce, toJsonForScript, webviewScriptCsp } from './webviewSecurity';
import { WEBVIEW_THEME_CSS } from './webviewTheme';
import { htmlLang, resolvePanelLocale, strings } from './webviewStrings';

/** Monitoring panel HTML rendering half (pure strings, no vscode API; vscode-dependent values are precomputed by the controller and passed in). */

export interface MonitoringHistorySeriesPoint {
  timestamp: string;
  cpuUsage: number;
  memoryUsage: number;
  load: number;
  messagesPerSecond: number;
  objectPoolMemory: number;
  objectPoolSize: number;
  connections: number;
  entityCount: number;
  /** KB-VIS-005: cumulative dbmgr write counter (null off-dbmgr / silent). */
  dbmgrWrittenTotal: number | null;
  /** Written-entity rate derived from consecutive counter deltas (1/s). */
  dbmgrWritesPerSecond: number | null;
  /** Queued task backlog summed over db interfaces (null = no pool face). */
  dbmgrBacklogTasks: number | null;
  /** ThreadPool bufferedTaskSize summed over db interfaces (null = no pool face). */
  dbmgrBufferedTasks: number | null;
  /** KB-VIS-009: memory bytes summed over the objectPools face (null = face off). */
  poolMemoryBytes: number | null;
}

export interface MonitoringHistorySeries {
  component: string;
  points: MonitoringHistorySeriesPoint[];
}

export interface MonitoringRenderOptions {
  overview: SystemOverview;
  metrics: ComponentMetrics[];
  /** KB-VIS-002: broadcast-stopped rows — topology table only, never cards/charts. */
  staleMetrics: ComponentMetrics[];
  /** KB-VIS-007: last-good querySpaces receipt (null = mgr silent/absent). */
  spaces?: SpaceQueryResult | null;
  diagnostics: MonitoringDiagnostic[];
  componentFilter: string;
  diagnosticFilter: string;
  keywordFilter: string;
  historyWindow: number;
  statusSummary: string;
  isPaused: boolean;
  refreshInterval: number;
  historySeries: MonitoringHistorySeries[];
  cspSource: string;
  chartAssetUri: string;
}

  export function escapeHtml(text: string): string {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#039;'
    };
    return text.replace(/[&<>"']/g, char => map[char]);
  }


  /**
   * KB-VIS-005: the busy-thread listing under the thread-pool chart, one
   * block per dbmgr × db interface. busyThreadStates is the engine's own
   * STRING watcher ("0x..:(state), ..") — an empty string means every pool
   * thread was idle at the sample instant, and both faces render honestly.
   * The buffered-task print strings (printBuffered_dbid/entityID, also STRING
   * watchers) ride in the same block.
   */
  export function formatDbPoolThreadDetails(metrics: ComponentMetrics[]): string {
    const t = strings(resolvePanelLocale()).monitoring;
    return metrics
      .filter(metric => metric.dbPoolsAvailable && metric.dbPoolInterfaces.length > 0)
      .map(metric =>
        metric.dbPoolInterfaces
          .map(iface => {
            const busy = iface.busyThreadStates.trim();
            const bufferedPrints = [iface.printBufferedDbid, iface.printBufferedEntityId]
              .map(text => text.trim())
              .filter(text => text.length > 0);
            const body = busy.length > 0
              ? `<pre class="db-thread-states">${escapeHtml(busy)}</pre>`
              : `<div class="db-thread-idle">${escapeHtml(t.dbIdleThreads)}</div>`;
            const bufferedHtml = bufferedPrints.length > 0
              ? `<div class="metric-detail"><span class="metric-detail-label">${escapeHtml(t.dbBufferedPrint)}</span><span>${escapeHtml(bufferedPrints.join(' | '))}</span></div>`
              : '';
            const counter = `${iface.currentFreeThreadCount}/${iface.normalThreadCount}`;
            return `<details class="mgroup db-pool-details">
            <summary><span>${escapeHtml(`${metric.component} · DBThreadPool/${iface.name}`)}</span><span class="mcount">${escapeHtml(counter)}</span></summary>
            ${body}${bufferedHtml}
          </details>`;
          })
          .join('\n')
      )
      .join('\n');
  }


  export function formatMetricCard(metric: ComponentMetrics): string {
    const t = strings(resolvePanelLocale()).monitoring;
    const cpuPercent = metric.cpuUsage.toFixed(1);
    const cpuClass = metric.cpuUsage > 80 ? 'error' : (metric.cpuUsage > 50 ? 'warning' : '');
    const memoryMB = metric.memoryUsage.toFixed(1);
    const uptimeMin = Math.floor(metric.uptime / 60);
    const loadPercent = (metric.load * 100).toFixed(1);
    const objectPoolMemoryMB = metric.objectPoolMemory.toFixed(0);
    const statusClass = metric.statusLevel === 'error'
      ? 'error'
      : metric.statusLevel === 'warning'
        ? 'warning'
        : '';
    const detailTitle = metric.componentType === 'cellapp' ? t.objectPools : t.watcherDetails;
    const detailHtml = metric.details
      .map(
        detail => `<div class="metric-detail">
        <span class="metric-detail-label">${escapeHtml(detail.label)}</span>
        <span>${escapeHtml(detail.value)}</span>
      </div>`
      )
      .join('\n');

    const hasObjectPool = metric.objectPoolSize > 0 || metric.objectPoolMemory > 0;
    const group = (
      domain: string,
      label: string,
      rows: Array<{ render: string } | null>
    ): string => {
      const visible = rows.filter(row => row !== null);
      return `<details class="mgroup" data-domain="${domain}" open>
      <summary><span>${label}</span><span class="mcount" data-count="${visible.length}">${visible.length}</span></summary>
      ${visible.map(row => (row as { render: string }).render).join('\n')}
    </details>`;
    };
    const row = (label: string, value: string): { render: string } => ({
      render: `<div class="metric-row">
        <span class="metric-label">${label}</span>
        <span class="metric-value">${value}</span>
      </div>`
    });

    // The uptime value lives in the label (existing wording "10 minutes"); the row keeps the label+value shape
    const processRows = group('process', t.domainProcess, [
      row(t.rowComponentType, escapeHtml(metric.componentType)),
      row(t.rowStatus, escapeHtml(metric.status)),
      { render: `<div class="metric-row">
        <span class="metric-label">${t.rowUptime(uptimeMin)}</span>
        <span class="metric-value"></span>
      </div>` },
      row(t.rowPid, String(metric.pid))
    ]);
    const performanceGroup = group('performance', t.domainPerformance, [
      { render: `<div class="metric-row">
        <span class="metric-label">${t.rowCpu}</span>
        <span class="metric-value">${cpuPercent}%</span>
      </div>
      <div class="progress-bar">
        <div class="progress-fill ${cpuClass}" style="width: ${cpuPercent}%"></div>
      </div>` },
      row(t.rowMemory, `${memoryMB} MB`),
      row(t.rowLoad, `${loadPercent}%`),
      row(t.rowMessages, String(metric.messagesPerSecond))
    ]);
    const connectionsGroup = group('connections', t.domainConnections, [
      row(t.rowConnections, String(metric.connections)),
      row(t.rowAddress, escapeHtml(metric.internalAddress))
    ]);
    const storageGroup = group('storage', t.domainStorage, [
      row(t.rowEntities, String(metric.entityCount)),
      hasObjectPool ? row(t.rowObjectPoolSize, String(metric.objectPoolSize)) : null,
      hasObjectPool ? row(t.rowObjectPoolMemory, `${objectPoolMemoryMB} B`) : null
    ]);

    // KB-VIS-009: one bar per pool, sorted by totalAllocs desc so the busiest
    // pool (the AOI hot spot on cellapp) is the first row. size>=max renders
    // the FULL badge and an error-colored bar (pool stopped recycling,
    // objectpool.h:280 falls back to bare new).
    const poolBar = (pool: PoolSample): { render: string } => {
      const hasMax = pool.max !== undefined && pool.max > 0;
      const utilization = hasMax ? Math.min(100, (pool.size / (pool.max as number)) * 100) : 0;
      const exhausted = hasMax && pool.size >= (pool.max as number);
      const barClass = exhausted ? 'error' : utilization > 80 ? 'warning' : '';
      return {
        render: `<div class="metric-row">
        <span class="metric-label">${escapeHtml(pool.type)}</span>
        <span class="metric-value">${pool.size}/${pool.max ?? '?'}${exhausted ? ` <span class="pool-full-badge">${escapeHtml(t.poolExhaustedBadge)}</span>` : ''}</span>
      </div>
      <div class="progress-bar">
        <div class="progress-fill ${barClass}" style="width: ${utilization.toFixed(1)}%"></div>
      </div>
      <div class="metric-row pool-meta">
        <span class="metric-label"></span>
        <span class="metric-value">${pool.memoryBytes} B · ${t.poolTotalAllocs} ${pool.totalAllocs}</span>
      </div>`
      };
    };
    const poolsByHotness = metric.objectPools
      .slice()
      .sort((left, right) => right.totalAllocs - left.totalAllocs);
    const poolGroup = metric.poolsFaceAvailable && poolsByHotness.length > 0
      ? group('objectPools', t.objectPools, poolsByHotness.map(poolBar))
      : null;

    // Per-allocation-site counters (OBJECTPOOL_POINT) — top 8 across pools.
    const hotSpots = poolsByHotness
      .flatMap(pool =>
        Object.entries(pool.points).map(([point, count]) => ({ pool: pool.type, point, count }))
      )
      .sort((left, right) => right.count - left.count)
      .slice(0, 8);
    const hotSpotsGroup = hotSpots.length > 0
      ? group(
          'poolHotSpots',
          t.poolHotSpotsTitle,
          hotSpots.map(spot =>
            row(`${spot.pool} · ${escapeHtml(spot.point)}`, String(spot.count))
          )
        )
      : null;

    return `<div class="metric-card">
      <div class="metric-header">
        <div class="metric-name">${escapeHtml(metric.component.toUpperCase())}</div>
        <div class="metric-status ${statusClass}"></div>
      </div>
      ${processRows}
      ${performanceGroup}
      ${connectionsGroup}
      ${storageGroup}
      ${poolGroup ?? ''}
      ${hotSpotsGroup ?? ''}
      <div class="metric-details">
        <div class="metric-details-title">${detailTitle}</div>
        ${detailHtml}
      </div>
    </div>`;
  }

  export function formatDiagnostic(item: MonitoringDiagnostic): string {
    const severityClass = item.severity === 'error'
      ? 'error'
      : item.severity === 'warning'
        ? 'warning'
        : '';
    const scope = item.component ? `${item.source}:${item.component}` : item.source;

    return `<div class="diagnostic-item ${severityClass}">
      <div class="diagnostic-meta">${escapeHtml(scope)} | ${item.timestamp.toLocaleTimeString('zh-CN')}</div>
      <div>${escapeHtml(item.message)}</div>
    </div>`;
  }

/**
 * Render the HTML
 */
  /**
   * KB-VIS-002: the component topology table. Manager/infra components are
   * root rows; cellapp/baseapp rows sit indented one level (managed apps —
   * the broadcast carries no explicit mgr→app edge, so the grouping is by
   * role, not per-instance pairing). Stale rows (broadcast stopped, KB-VIS-002
   * kill test) render red with their frozen last-known numbers so the light
   * turns red instead of the row silently vanishing.
   */
  export function formatTopologyTable(all: ComponentMetrics[]): string {
    const t = strings(resolvePanelLocale()).monitoring;
    const MANAGED_TYPES = new Set(['cellapp', 'baseapp']);
    const rows = [...all].sort((left, right) => {
      const leftManaged = MANAGED_TYPES.has(left.componentType) ? 1 : 0;
      const rightManaged = MANAGED_TYPES.has(right.componentType) ? 1 : 0;
      if (leftManaged !== rightManaged) {
        return leftManaged - rightManaged;
      }
      return left.component.localeCompare(right.component);
    });
    const headCells = [
      '',
      t.topoColComponent,
      t.topoColCid,
      t.topoColPid,
      t.topoColCpu,
      t.topoColMem,
      t.topoColRss,
      t.topoColEntities,
      t.topoColCells,
      t.topoColClients,
      t.topoColTelnet,
      t.topoColStatus
    ]
      .map(label => `<th>${escapeHtml(label)}</th>`)
      .join('');
    const bodyRows = rows.map(metric => {
      const managed = MANAGED_TYPES.has(metric.componentType);
      const telnet = metric.telnetPort > 0 ? String(metric.telnetPort) : t.topoTelnetOff;
      const cells = metric.componentType === 'cellapp' ? String(metric.cellCount) : t.topoValueAbsent;
      const clients = metric.componentType === 'baseapp' ? String(metric.connections) : t.topoValueAbsent;
      const td = (value: string): string => `<td>${escapeHtml(value)}</td>`;
      const values = [
        String(metric.componentID),
        String(metric.pid),
        `${metric.cpuUsage.toFixed(1)}%`,
        `${metric.memoryUsage.toFixed(1)}%`,
        `${(metric.rssKb / 1024).toFixed(1)} MB`,
        String(metric.entityCount),
        cells,
        clients,
        telnet,
        metric.status
      ];
      return `<tr class="topo-row${metric.stale ? ' topo-row-stale' : ''}">
      <td><span class="topo-dot topo-dot-${escapeHtml(metric.statusLevel)}"></span></td>
      <td class="topo-name${managed ? ' topo-name-managed' : ''}">${escapeHtml(metric.component)}</td>
      ${values.map(td).join('')}
    </tr>`;
    });
    return `<div class="topo-card">
    <div class="topo-title">${escapeHtml(t.topoTitle)}</div>
    <div class="topo-note">${escapeHtml(t.topoManagedNote)}</div>
    <table class="topo-table">
      <thead><tr>${headCells}</tr></thead>
      <tbody>${bodyRows.join('\n')}</tbody>
    </table>
  </div>`;
  }

  /**
   * KB-VIS-007: the space carrying topology — one CellApp group per cellappID,
   * one node per space, node size encodes the cell count. Numbers come straight
   * from the querySpaces receipt (cellappmgr.cpp:559-604); nothing renders while
   * the mgr has not answered. A node click asks the host for the 100ms
   * SpaceViewer focus view of that space.
   */
  export function formatSpacesTopology(spaces: SpaceQueryResult | null): string {
    const t = strings(resolvePanelLocale()).monitoring;
    if (!spaces || spaces.spaces.length === 0) {
      return `<div class="topo-card">
    <div class="topo-title">${escapeHtml(t.spacesTitle)}</div>
    <div class="empty-state">${escapeHtml(t.spacesEmpty)}</div>
  </div>`;
    }
    const groups = new Map<string, SpaceSnapshot[]>();
    for (const space of spaces.spaces) {
      const key = space.cellappID.toString();
      const bucket = groups.get(key);
      if (bucket) {
        bucket.push(space);
      } else {
        groups.set(key, [space]);
      }
    }
    const groupHtml = [...groups.entries()].map(([cellappID, groupSpaces]) => {
      const nodes = groupSpaces.map(space => {
        const size = Math.min(72, 30 + space.cells.length * 10);
        const tooltip = `${t.spacesCells}: ${space.cells.length} · ${space.scriptModuleName}`;
        return `<div class="space-node" data-space-id="${space.spaceID}" style="width:${size}px;height:${size}px" title="${escapeHtml(tooltip)}">
        <span class="space-node-id">#${space.spaceID}</span>
        <span class="space-node-cells">${space.cells.length}</span>
      </div>`;
      }).join('\n');
      return `<div class="space-cellapp-group">
      <div class="space-cellapp-label">${escapeHtml(t.spacesCellapp)} ${escapeHtml(cellappID)}</div>
      <div class="space-nodes">${nodes}</div>
    </div>`;
    }).join('\n');
    return `<div class="topo-card" id="spaces-topology">
    <div class="topo-title">${escapeHtml(t.spacesTitle)}</div>
    <div class="topo-note">${escapeHtml(t.spacesNote)}</div>
    <div class="space-groups">${groupHtml}</div>
  </div>`;
  }

export function renderMonitoringWebview(options: MonitoringRenderOptions): string {
  const {
    overview,
    metrics,
    staleMetrics,
    spaces,
    diagnostics,
    componentFilter,
    diagnosticFilter,
    keywordFilter,
    historyWindow,
    statusSummary,
    isPaused,
    refreshInterval,
    historySeries,
    cspSource,
    chartAssetUri
  } = options;

    const nonce = randomNonce();
    const t = strings(resolvePanelLocale()).monitoring;
    const c = strings(resolvePanelLocale()).common;
    const componentTypes = [...new Set(metrics.map(metric => metric.componentType))].sort();
    const metricsHtml = metrics.map(m => formatMetricCard(m)).join('\n');
    const topoHtml = formatTopologyTable([...metrics, ...staleMetrics]);
    const spacesHtml = formatSpacesTopology(spaces ?? null);
    const diagnosticsHtml = diagnostics.map(item => formatDiagnostic(item)).join('\n');

    return `<!DOCTYPE html>
<html lang="${htmlLang(resolvePanelLocale())}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>KBEngine Monitoring</title>
  <!-- 最小 CSP:内联脚本只认本次渲染的 nonce;Chart.js 钉死到固定 CDN 路径(本地化 todo) -->
  <meta http-equiv="Content-Security-Policy" content="${webviewScriptCsp(nonce, [cspSource])}">
  <script src="${chartAssetUri}"></script>
  <style>
    ${WEBVIEW_THEME_CSS}
    body {
      padding: 20px;
    }

    .header {
      margin-bottom: 20px;
    }

    .header h1 {
      font-size: var(--kode-t-h1);
      font-weight: 600;
      color: #fff;
    }

    .overview {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 15px;
      margin-bottom: 20px;
    }

    .overview-card {
      background-color: var(--vscode-editorGroupHeader-tabsBackground);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 4px;
      padding: 15px;
      text-align: center;
    }

    .overview-title {
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
      margin-bottom: 5px;
    }

    .overview-value {
      font-size: 24px;
      font-weight: bold;
      color: var(--vscode-editor-foreground);
    }

    .metrics-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 15px;
    }

    .metric-card {
      background-color: var(--vscode-editorGroupHeader-tabsBackground);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 4px;
      padding: 15px;
    }

    .metric-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 10px;
    }

    .metric-name {
      font-weight: bold;
      font-size: 14px;
    }

    .metric-status {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background-color: var(--kode-ok);
    }

    .metric-status.warning {
      background-color: var(--kode-warn);
    }

    .metric-status.error {
      background-color: var(--kode-err);
    }

    .metric-row {
      display: flex;
      justify-content: space-between;
      padding: 5px 0;
      border-bottom: 1px solid var(--vscode-panel-border);
    }

    .metric-row:last-child {
      border-bottom: none;
    }

    .metric-label {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
    }

    .metric-value {
      font-weight: bold;
      font-size: 13px;
    }

    .progress-bar {
      width: 100%;
      height: 8px;
      background-color: var(--vscode-progressBar-background);
      border-radius: 4px;
      overflow: hidden;
      margin-top: 5px;
    }

    .progress-fill {
      height: 100%;
      background-color: var(--kode-ok);
      transition: width 0.3s ease;
    }

    .progress-fill.warning {
      background-color: var(--kode-warn);
    }

    .progress-fill.error {
      background-color: var(--kode-err);
    }

    /* KB-VIS-009: pool exhaustion badge + per-pool memory/allocs caption */
    .pool-full-badge {
      color: var(--kode-err);
      font-weight: 600;
    }

    .pool-meta .metric-value {
      opacity: 0.75;
      font-size: 11px;
    }

    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      gap: 10px;
      padding: 10px;
      background-color: var(--vscode-editorGroupHeader-tabsBackground);
      border-bottom: 1px solid var(--vscode-panel-border);
      margin-bottom: 20px;
    }

    /* UX-REVIEW-007b:工具栏按「筛选组 / 操作组」分组换行。窄面板下筛选组
       先在组内流式折行,刷新/暂停/导出按钮作为整体折到下一行,不再与筛选
       控件交错;筛选控件随面板宽度伸缩。所有取值/事件仍按 id 绑定,筛选值、
       刷新、暂停/恢复和导出行为不变;配色与焦点全部走 VS Code 主题变量。 */
    .toolbar-group {
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      gap: 10px;
      min-width: 0;
    }

    .toolbar-filters {
      flex: 1 1 320px;
    }

    .toolbar-actions {
      flex: 0 2 auto;
    }

    .toolbar label {
      display: grid;
      gap: 4px;
      max-width: 100%;
      flex: 1 1 170px;
      min-width: 150px;
    }

    .toolbar button {
      padding: 5px 15px;
      background-color: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      border-radius: 2px;
      cursor: pointer;
    }

    .toolbar button:hover {
      background-color: var(--vscode-button-hoverBackground);
    }

    .toolbar select,
    .toolbar input {
      padding: 5px 8px;
      background-color: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border);
      border-radius: 2px;
      min-width: 0;
      max-width: 100%;
      width: 100%;
    }

    .toolbar button:focus-visible,
    .toolbar select:focus-visible,
    .toolbar input:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 1px;
    }

    .notice {
      margin-bottom: 20px;
      padding: 8px 12px;
      background-color: var(--kode-surface);
      border: 1px solid var(--kode-border);
      border-radius: var(--kode-r);
      color: var(--kode-fg-2);
      font-size: var(--kode-t-meta);
      line-height: 1.5;
    }

    /* KB-VIS-002 component topology table: status light + per-component vitals.
       Stale rows (broadcast stopped) render red with frozen last-known numbers. */
    .topo-card {
      margin-top: 20px;
      margin-bottom: 20px;
      padding: 12px 14px;
      background-color: var(--vscode-editorGroupHeader-tabsBackground);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 4px;
      overflow-x: auto;
    }

    .topo-title {
      font-weight: 600;
      margin-bottom: 4px;
    }

    .topo-note {
      color: var(--kode-fg-2);
      font-size: var(--kode-t-meta);
      margin-bottom: 8px;
    }

    .topo-table {
      width: 100%;
      border-collapse: collapse;
    }

    .topo-table th {
      text-align: left;
      padding: 4px 12px 4px 0;
      color: var(--kode-fg-2);
      font-weight: 500;
      border-bottom: 1px solid var(--vscode-panel-border);
      white-space: nowrap;
    }

    .topo-table td {
      padding: 4px 12px 4px 0;
      border-bottom: 1px solid var(--kode-border);
      white-space: nowrap;
    }

    .topo-table td.topo-name-managed {
      padding-left: 18px;
    }

    .topo-dot {
      display: inline-block;
      width: 9px;
      height: 9px;
      border-radius: 50%;
    }

    .topo-dot-info {
      background: #89d185;
    }

    .topo-dot-warning {
      background: #cca700;
    }

    .topo-dot-error {
      background: #f14c4c;
    }

    .topo-row-stale td {
      color: var(--vscode-errorForeground);
    }

    /* KB-VIS-007 space carrying topology: CellApp groups with one node per
       space; node box size encodes the cell count, click opens the focus view. */
    .space-groups {
      display: flex;
      flex-wrap: wrap;
      gap: 18px;
      margin-top: 10px;
    }

    .space-cellapp-group {
      border: 1px dashed var(--vscode-panel-border);
      border-radius: 6px;
      padding: 10px 14px;
    }

    .space-cellapp-label {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      margin-bottom: 8px;
    }

    .space-nodes {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      align-items: flex-end;
    }

    .space-node {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      border-radius: 50%;
      background: rgba(117, 190, 255, 0.16);
      border: 1px solid #75beff;
      cursor: pointer;
      user-select: none;
    }

    .space-node:hover {
      background: rgba(117, 190, 255, 0.32);
    }

    .space-node-id {
      font-size: 11px;
      font-weight: 600;
    }

    .space-node-cells {
      font-size: 10px;
      color: var(--vscode-descriptionForeground);
    }

    .charts-container {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(400px, 1fr));
      gap: 15px;
      margin-top: 20px;
    }

    .chart-card {
      background-color: var(--vscode-editorGroupHeader-tabsBackground);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 4px;
      padding: 15px;
    }

    .chart-title {
      font-weight: bold;
      margin-bottom: 10px;
    }

    .empty-state {
      text-align: center;
      padding: 50px;
      color: var(--vscode-descriptionForeground);
    }

    .diagnostics {
      margin-top: 20px;
      display: grid;
      gap: 10px;
    }

    .diagnostic-item {
      background-color: var(--kode-surface);
      border: 1px solid var(--kode-border);
      border-left: 3px solid var(--kode-info);
      border-radius: var(--kode-r);
      padding: 10px 12px;
      line-height: 1.5;
    }

    .diagnostic-item.warning {
      border-left-color: var(--kode-warn);
    }

    .diagnostic-item.error {
      border-left-color: var(--kode-err);
    }

    .diagnostic-meta {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
      margin-bottom: 4px;
    }

    .metric-details {
      margin-top: 10px;
      padding-top: 8px;
      border-top: 1px dashed var(--vscode-panel-border);
      display: grid;
      gap: 4px;
    }

    .metric-details-title {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin-bottom: 2px;
    }

    .metric-detail {
      display: flex;
      justify-content: space-between;
      gap: 10px;
      font-size: 12px;
    }

    .metric-detail-label {
      color: var(--kode-fg-3);
    }

    /* KB-VIS-005: dbmgr thread-pool detail blocks (busy thread states + buffered prints) */
    .db-pool-details {
      margin-top: 8px;
    }

    .db-pool-details summary {
      font-size: 12px;
    }

    .db-thread-states {
      margin: 6px 0 2px;
      padding: 6px 8px;
      background-color: var(--kode-surface);
      border: 1px solid var(--kode-border);
      border-radius: var(--kode-r);
      font-family: var(--kode-mono);
      font-size: 11px;
      white-space: pre-wrap;
      word-break: break-all;
      max-height: 120px;
      overflow: auto;
    }

    .db-thread-idle {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
      padding: 4px 0;
    }

    /* 业务域分组(UI-01):组头可折叠 + 条目计数 */
    .mgroup {
      border-top: 1px dashed var(--kode-border-soft);
    }

    .mgroup > summary {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 0 2px;
      cursor: pointer;
      list-style: none;
      color: var(--kode-fg-3);
      font-size: var(--kode-t-meta);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }

    .mgroup > summary::-webkit-details-marker {
      display: none;
    }

    .mgroup > summary::before {
      content: '▸';
      color: var(--kode-fg-4);
      font-size: 10px;
    }

    .mgroup[open] > summary::before {
      content: '▾';
    }

    .mgroup > summary:hover {
      color: var(--kode-fg-2);
    }

    .mgroup .mcount {
      background: var(--kode-surface-2);
      border: 1px solid var(--kode-border);
      border-radius: 8px;
      color: var(--kode-fg-3);
      font-family: var(--kode-mono);
      font-size: var(--kode-t-tag);
      font-weight: 400;
      padding: 0 7px;
      text-transform: none;
      letter-spacing: 0;
    }
  </style>
</head>
<body>
  <div class="header">
    <h1>${t.title}</h1>
  </div>

  <div class="toolbar">
    <div class="toolbar-group toolbar-filters">
      <label for="componentFilter">${t.componentFilterLabel}<select id="componentFilter">
        <option value="">${c.allComponents}</option>
        ${componentTypes
          .map(
            type =>
              `<option value="${escapeHtml(type)}"${componentFilter === type ? ' selected' : ''}>${escapeHtml(type)}</option>`
          )
          .join('')}
      </select></label>
      <label for="diagnosticFilter">${t.diagnosticFilterLabel}<select id="diagnosticFilter">
        <option value=""${diagnosticFilter === '' ? ' selected' : ''}>${t.filterAllDiagnostics}</option>
        <option value="info"${diagnosticFilter === 'info' ? ' selected' : ''}>${t.diagInfo}</option>
        <option value="warning"${diagnosticFilter === 'warning' ? ' selected' : ''}>${t.diagWarning}</option>
        <option value="error"${diagnosticFilter === 'error' ? ' selected' : ''}>${t.diagError}</option>
      </select></label>
      <label for="keywordFilter">${t.keywordFilterLabel}<input id="keywordFilter" type="text" placeholder="${t.searchPlaceholder}" value="${escapeHtml(keywordFilter)}" /></label>
      <label for="refreshInterval">${t.refreshIntervalLabel}<select id="refreshInterval">
        <option value="1000"${refreshInterval === 1000 ? ' selected' : ''}>1 ${t.second}</option>
        <option value="2000"${refreshInterval === 2000 ? ' selected' : ''}>2 ${t.second}</option>
        <option value="5000"${refreshInterval === 5000 ? ' selected' : ''}>5 ${t.second}</option>
        <option value="10000"${refreshInterval === 10000 ? ' selected' : ''}>10 ${t.second}</option>
      </select></label>
      <label for="historyWindow">${t.historyWindowLabel}<select id="historyWindow">
        <option value="30"${historyWindow === 30 ? ' selected' : ''}>${t.historyWindow(30)}</option>
        <option value="60"${historyWindow === 60 ? ' selected' : ''}>${t.historyWindow(60)}</option>
        <option value="120"${historyWindow === 120 ? ' selected' : ''}>${t.historyWindow(120)}</option>
      </select></label>
    </div>
    <div class="toolbar-group toolbar-actions">
      <button id="refreshBtn">${c.refresh}</button>
      <button id="pauseBtn">${isPaused ? c.resume : c.pause}</button>
      <button id="exportBtn">${c.export}</button>
    </div>
  </div>

  <div class="notice">${t.statusPrefix}：${escapeHtml(statusSummary)} | ${t.autoRefreshPrefix}：${isPaused ? t.pausedLabel : `${refreshInterval / 1000} ${t.second}`} | ${t.historyWindow(historyWindow)}</div>

  <div class="overview">
    <div class="overview-card">
      <div class="overview-title">${t.kpiComponents}</div>
      <div class="overview-value">${overview.runningComponents}</div>
    </div>
    <div class="overview-card">
      <div class="overview-title">${t.kpiEntities}</div>
      <div class="overview-value">${overview.totalEntities}</div>
    </div>
    <div class="overview-card">
      <div class="overview-title">${t.kpiConnections}</div>
      <div class="overview-value">${overview.totalConnections}</div>
    </div>
    <div class="overview-card">
      <div class="overview-title">${t.kpiMessages}</div>
      <div class="overview-value">${overview.totalMessagesPerSecond}</div>
    </div>
    <div class="overview-card">
      <div class="overview-title">${t.kpiMemory}</div>
      <div class="overview-value">${overview.totalMemoryUsage.toFixed(1)} MB</div>
    </div>
    <div class="overview-card">
      <div class="overview-title">${t.kpiCpu}</div>
      <div class="overview-value">${overview.totalCpuUsage.toFixed(1)}%</div>
    </div>
  </div>

  ${topoHtml}

  ${spacesHtml}

  <div class="metrics-grid">
    ${metricsHtml || `<div class="empty-state">${t.empty}<br><small>${t.emptyHint}</small></div>`}
  </div>

  <div class="diagnostics">
    ${diagnosticsHtml || `<div class="empty-state">${t.noDiagnostics}</div>`}
  </div>

  <div class="charts-container">
    <div class="chart-card">
      <div class="chart-title">${t.chartCpu}</div>
      <canvas id="cpuChart"></canvas>
    </div>
    <div class="chart-card">
      <div class="chart-title">${t.chartMemory}</div>
      <canvas id="memoryChart"></canvas>
    </div>
    <div class="chart-card">
      <div class="chart-title">${t.chartLoad}</div>
      <canvas id="loadChart"></canvas>
    </div>
    <div class="chart-card">
      <div class="chart-title">${t.chartLoadRank}</div>
      <canvas id="loadRankChart"></canvas>
    </div>
    <div class="chart-card">
      <div class="chart-title">${t.chartMessages}</div>
      <canvas id="messagesChart"></canvas>
    </div>
    <div class="chart-card">
      <div class="chart-title">${t.chartObjectPoolMemory}</div>
      <canvas id="objectPoolChart"></canvas>
    </div>
    <div class="chart-card">
      <div class="chart-title">${t.chartObjectPoolSize}</div>
      <canvas id="objectPoolSizeChart"></canvas>
    </div>
    <div class="chart-card">
      <div class="chart-title">${t.chartPoolMemory}</div>
      <canvas id="poolMemoryChart"></canvas>
    </div>
    <div class="chart-card">
      <div class="chart-title">${t.chartDbWriteRate}</div>
      <canvas id="dbWriteChart"></canvas>
    </div>
    <div class="chart-card">
      <div class="chart-title">${t.chartDbBacklog}</div>
      <canvas id="dbBacklogChart"></canvas>
    </div>
    <div class="chart-card">
      <div class="chart-title">${t.chartDbThreads}</div>
      <canvas id="dbThreadPoolChart"></canvas>
      ${formatDbPoolThreadDetails(metrics)}
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const metrics = ${toJsonForScript(metrics)};
    const historySeries = ${toJsonForScript(historySeries)};

    // 刷新
    document.getElementById('refreshBtn').addEventListener('click', () => {
      vscode.postMessage({ command: 'refresh' });
    });

    // 导出
    document.getElementById('exportBtn').addEventListener('click', () => {
      vscode.postMessage({ command: 'exportMetrics' });
    });

    document.getElementById('pauseBtn').addEventListener('click', () => {
      vscode.postMessage({ command: 'togglePause' });
    });

    // KB-VIS-007: space node click opens the 100ms SpaceViewer focus view.
    // Delegation survives the per-beat re-render of the topology section.
    document.addEventListener('click', event => {
      const target = event.target instanceof Element ? event.target.closest('.space-node') : null;
      if (target) {
        const spaceId = parseInt(target.getAttribute('data-space-id') ?? '', 10);
        if (Number.isFinite(spaceId)) {
          vscode.postMessage({ command: 'openSpaceViewer', spaceID: spaceId });
        }
      }
    });

    const pushFilters = () => {
      vscode.postMessage({
        command: 'setFilters',
        componentType: document.getElementById('componentFilter').value,
        diagnosticSeverity: document.getElementById('diagnosticFilter').value,
        keyword: document.getElementById('keywordFilter').value
      });
    };

    document.getElementById('componentFilter').addEventListener('change', pushFilters);
    document.getElementById('diagnosticFilter').addEventListener('change', pushFilters);
    document.getElementById('keywordFilter').addEventListener('input', pushFilters);
    document.getElementById('refreshInterval').addEventListener('change', event => {
      vscode.postMessage({
        command: 'setRefreshInterval',
        intervalMs: parseInt(event.target.value, 10)
      });
    });
    document.getElementById('historyWindow').addEventListener('change', event => {
      vscode.postMessage({
        command: 'setHistoryWindow',
        historyWindow: parseInt(event.target.value, 10)
      });
    });

    // 创建图表
    if (typeof Chart !== 'undefined') {
      createCharts(historySeries);
    }

    function createCharts(historySeries) {
      const sampleSize = historySeries.reduce((max, item) => Math.max(max, item.points.length), 0);
      const labels = Array.from({ length: sampleSize }, (_, index) => {
        const point = historySeries.find(item => item.points[index]);
        if (!point) {
          return '';
        }

        const timestamp = point.points[index].timestamp;
        return new Date(timestamp).toLocaleTimeString('zh-CN', {
          hour12: false,
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit'
        });
      });
      // UI-01:图表线色取统一状态色板/强调色(旧 Material 随机彩退场)
      const colors = [
        '#75beff', // info
        '#3794ff', // accent
        '#89d185', // ok
        '#cca700', // warn
        '#f14c4c', // err
        '#808080'  // neutral
      ];

      const createDatasets = (field, fill = false) =>
        historySeries.map((item, index) => ({
          label: item.component,
          data: item.points.map(point => point[field]),
          timestamps: item.points.map(point => point.timestamp),
          borderColor: colors[index % colors.length],
          backgroundColor: colors[index % colors.length].replace(', 1)', ', 0.18)'),
          tension: 0.3,
          fill,
          pointRadius: 0,
          pointHoverRadius: 4
        }));

      // CPU 图表
      new Chart(document.getElementById('cpuChart'), {
        type: 'line',
        data: {
          labels: labels,
          datasets: createDatasets('cpuUsage')
        },
        options: {
          responsive: true,
          interaction: {
            mode: 'nearest',
            intersect: false
          },
          plugins: {
            tooltip: {
              callbacks: {
                title: items => {
                  const item = items[0];
                  const timestamp = item.dataset.timestamps?.[item.dataIndex];
                  if (!timestamp) {
                    return '';
                  }

                  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false });
                }
              }
            }
          },
          scales: {
            y: {
              beginAtZero: true,
              max: 100
            }
          }
        }
      });

      // 内存图表
      new Chart(document.getElementById('memoryChart'), {
        type: 'line',
        data: {
          labels: labels,
          datasets: createDatasets('memoryUsage')
        },
        options: {
          responsive: true,
          interaction: {
            mode: 'nearest',
            intersect: false
          },
          plugins: {
            tooltip: {
              callbacks: {
                title: items => {
                  const item = items[0];
                  const timestamp = item.dataset.timestamps?.[item.dataIndex];
                  if (!timestamp) {
                    return '';
                  }

                  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false });
                }
              }
            }
          },
          scales: {
            y: {
              beginAtZero: true
            }
          }
        }
      });

      // Load chart (KB-VIS-003: load on the left axis 0-1, entities dashed on the right)
      new Chart(document.getElementById('loadChart'), {
        type: 'line',
        data: {
          labels: labels,
          datasets: [
            ...createDatasets('load', true),
            ...createDatasets('entityCount').map(dataset => ({
              ...dataset,
              yAxisID: 'y1',
              borderDash: [6, 4],
              pointRadius: 0,
              borderWidth: 1.5
            }))
          ]
        },
        options: {
          responsive: true,
          interaction: {
            mode: 'nearest',
            intersect: false
          },
          plugins: {
            tooltip: {
              callbacks: {
                title: items => {
                  const item = items[0];
                  const timestamp = item.dataset.timestamps?.[item.dataIndex];
                  if (!timestamp) {
                    return '';
                  }

                  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false });
                }
              }
            }
          },
          scales: {
            y: {
              beginAtZero: true,
              suggestedMax: 1,
              title: { display: true, text: 'load (0-1)' }
            },
            y1: {
              position: 'right',
              beginAtZero: true,
              grid: { drawOnChartArea: false },
              title: { display: true, text: 'entities' }
            }
          }
        }
      });

      // Horizontal bars sorted by the current-beat load (spot skew; bars at 0.9+ alarm color)
      new Chart(document.getElementById('loadRankChart'), {
        type: 'bar',
        data: {
          labels: historySeries
            .map(item => ({
              name: item.component,
              load: item.points.length > 0 ? item.points[item.points.length - 1].load : 0
            }))
            .sort((a, b) => b.load - a.load)
            .map(item => item.name),
          datasets: [{
            label: 'load',
            data: historySeries
              .map(item => ({
                name: item.component,
                load: item.points.length > 0 ? item.points[item.points.length - 1].load : 0
              }))
              .sort((a, b) => b.load - a.load)
              .map(item => item.load),
            backgroundColor: historySeries
              .map(item => (item.points.length > 0 ? item.points[item.points.length - 1].load : 0))
              .sort((a, b) => b - a)
              .map(load => (load >= 0.9 ? '#e53935' : '#42a5f5'))
          }]
        },
        options: {
          indexAxis: 'y',
          responsive: true,
          scales: {
            x: { beginAtZero: true, suggestedMax: 1 }
          }
        }
      });

      // 消息速率图表
      new Chart(document.getElementById('messagesChart'), {
        type: 'line',
        data: {
          labels: labels,
          datasets: createDatasets('messagesPerSecond', true)
        },
        options: {
          responsive: true,
          interaction: {
            mode: 'nearest',
            intersect: false
          },
          plugins: {
            tooltip: {
              callbacks: {
                title: items => {
                  const item = items[0];
                  const timestamp = item.dataset.timestamps?.[item.dataIndex];
                  if (!timestamp) {
                    return '';
                  }

                  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false });
                }
              }
            }
          },
          scales: {
            y: {
              beginAtZero: true
            }
          }
        }
      });

      // Cell 对象池内存图表
      new Chart(document.getElementById('objectPoolChart'), {
        type: 'line',
        data: {
          labels: labels,
          datasets: createDatasets('objectPoolMemory', true).filter(dataset =>
            dataset.data.some(value => value > 0)
          )
        },
        options: {
          responsive: true,
          interaction: {
            mode: 'nearest',
            intersect: false
          },
          plugins: {
            tooltip: {
              callbacks: {
                title: items => {
                  const item = items[0];
                  const timestamp = item.dataset.timestamps?.[item.dataIndex];
                  if (!timestamp) {
                    return '';
                  }

                  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false });
                }
              }
            }
          },
          scales: {
            y: {
              beginAtZero: true
            }
          }
        }
      });

      // Cell 对象池容量图表
      new Chart(document.getElementById('objectPoolSizeChart'), {
        type: 'line',
        data: {
          labels: labels,
          datasets: createDatasets('objectPoolSize', true).filter(dataset =>
            dataset.data.some(value => value > 0)
          )
        },
        options: {
          responsive: true,
          interaction: {
            mode: 'nearest',
            intersect: false
          },
          plugins: {
            tooltip: {
              callbacks: {
                title: items => {
                  const item = items[0];
                  const timestamp = item.dataset.timestamps?.[item.dataIndex];
                  if (!timestamp) {
                    return '';
                  }

                  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false });
                }
              }
            }
          },
          scales: {
            y: {
              beginAtZero: true
            }
          }
        }
      });

      // KB-VIS-009: object pool memory total in bytes (null = pool face off, gap on the line)
      new Chart(document.getElementById('poolMemoryChart'), {
        type: 'line',
        data: {
          labels: labels,
          datasets: createDatasets('poolMemoryBytes', true).filter(dataset =>
            dataset.data.some(value => value > 0)
          )
        },
        options: {
          responsive: true,
          interaction: {
            mode: 'nearest',
            intersect: false
          },
          plugins: {
            tooltip: {
              callbacks: {
                title: items => {
                  const item = items[0];
                  const timestamp = item.dataset.timestamps?.[item.dataIndex];
                  if (!timestamp) {
                    return '';
                  }

                  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false });
                }
              }
            }
          },
          scales: {
            y: {
              beginAtZero: true
            }
          }
        }
      });

      // KB-VIS-005: dbmgr write rate (left axis) vs threadpool buffered tasks (right axis dashed)
      const dbSeries = historySeries.filter(item =>
        item.points.some(point => point.dbmgrWrittenTotal !== null && point.dbmgrWrittenTotal !== undefined)
      );
      if (dbSeries.length > 0 && document.getElementById('dbWriteChart')) {
        new Chart(document.getElementById('dbWriteChart'), {
          type: 'line',
          data: {
            labels: labels,
            datasets: [
              ...dbSeries.map((item, index) => ({
                label: item.component + ' writes/s',
                data: item.points.map(point => point.dbmgrWritesPerSecond),
                timestamps: item.points.map(point => point.timestamp),
                borderColor: colors[index % colors.length],
                backgroundColor: colors[index % colors.length].replace(', 1)', ', 0.18)'),
                tension: 0.3,
                fill: true,
                pointRadius: 0,
                pointHoverRadius: 4
              })),
              ...dbSeries.map((item, index) => ({
                label: item.component + ' buffered',
                data: item.points.map(point => point.dbmgrBufferedTasks),
                timestamps: item.points.map(point => point.timestamp),
                borderColor: colors[(index + 4) % colors.length],
                borderDash: [6, 4],
                borderWidth: 1.5,
                tension: 0.3,
                fill: false,
                pointRadius: 0,
                yAxisID: 'y1'
              }))
            ]
          },
          options: {
            responsive: true,
            interaction: { mode: 'nearest', intersect: false },
            scales: {
              y: { beginAtZero: true, title: { display: true, text: 'writes/s' } },
              y1: {
                position: 'right',
                beginAtZero: true,
                grid: { drawOnChartArea: false },
                title: { display: true, text: 'buffered' }
              }
            }
          }
        });
      }

      // KB-VIS-005: per-interface backlog bars at the current beat (queue backlog = DB bottleneck)
      const dbmgrMetrics = metrics.filter(metric => metric.dbPoolsAvailable && metric.dbPoolInterfaces.length > 0);
      if (dbmgrMetrics.length > 0 && document.getElementById('dbBacklogChart')) {
        const poolLabels = dbmgrMetrics.flatMap(metric =>
          metric.dbPoolInterfaces.map(iface => metric.component + ' · ' + iface.name)
        );
        const poolAt = (index, pick) =>
          dbmgrMetrics.flatMap(metric => metric.dbPoolInterfaces.map(iface => pick(iface)))[index];
        new Chart(document.getElementById('dbBacklogChart'), {
          type: 'bar',
          data: {
            labels: poolLabels,
            datasets: [
              { label: 'dbid queue', data: poolLabels.map((_, index) => poolAt(index, iface => iface.dbidTasksSize)), backgroundColor: '#3794ff' },
              { label: 'entity queue', data: poolLabels.map((_, index) => poolAt(index, iface => iface.entityidTasksSize)), backgroundColor: '#75beff' },
              { label: 'thread buffer', data: poolLabels.map((_, index) => poolAt(index, iface => iface.bufferedTaskSize)), backgroundColor: '#cca700' }
            ]
          },
          options: {
            responsive: true,
            scales: {
              x: { stacked: true },
              y: { stacked: true, beginAtZero: true }
            }
          }
        });
      }

      // KB-VIS-005: thread pool free/busy stacked bars (busy = normal - free, floored at 0)
      if (dbmgrMetrics.length > 0 && document.getElementById('dbThreadPoolChart')) {
        const poolLabels2 = dbmgrMetrics.flatMap(metric =>
          metric.dbPoolInterfaces.map(iface => metric.component + ' · ' + iface.name)
        );
        const poolAt2 = (index, pick) =>
          dbmgrMetrics.flatMap(metric => metric.dbPoolInterfaces.map(iface => pick(iface)))[index];
        new Chart(document.getElementById('dbThreadPoolChart'), {
          type: 'bar',
          data: {
            labels: poolLabels2,
            datasets: [
              { label: 'free', data: poolLabels2.map((_, index) => poolAt2(index, iface => iface.currentFreeThreadCount)), backgroundColor: '#89d185' },
              {
                label: 'busy',
                data: poolLabels2.map((_, index) =>
                  Math.max(poolAt2(index, iface => iface.normalThreadCount - iface.currentFreeThreadCount), 0)
                ),
                backgroundColor: '#f14c4c'
              }
            ]
          },
          options: {
            responsive: true,
            scales: {
              x: { stacked: true },
              y: { stacked: true, beginAtZero: true }
            }
          }
        });
      }
    }
  </script>
</body>
</html>`;
  }


