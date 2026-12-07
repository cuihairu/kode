/**
 * The KBEngine monitoring panel WebView
 * visualizes server performance and status metrics
 */

import * as vscode from 'vscode';
import {
  ComponentMetrics,
  MonitoringCollector,
  MonitoringDiagnostic,
  SystemOverview
} from './monitoringCollector';
import { webviewAssetUri } from './webviewSecurity';
import { renderMonitoringWebview, escapeHtml, formatMetricCard, formatDiagnostic } from './monitoringWebViewHtml';
import { SpaceViewerPanel } from './spaceViewerWebView';


/**
 * The monitoring panel WebView
 */
export class MonitoringWebView {
  private panel: vscode.WebviewPanel | null = null;
  private updateTimer: NodeJS.Timeout | null = null;
  private componentFilter = '';
  private diagnosticFilter = '';
  private keywordFilter = '';
  private refreshIntervalMs = 2000;
  private historyWindow = 30;
  /**
 * The KR-AUD-44 data-update throttle window: the collector's onMetricsUpdate
 * rebuilds the whole page every beat (HTML + JSON snapshot + Chart.js
 * rebuild), so bursts merge on the trailing edge into at most one render per
 * window; user and lifecycle actions such as filter/refresh/visibility still
 * render immediately through updateWebView.
 */
  private static readonly RENDER_THROTTLE_MS = 150;

  constructor(
    private context: vscode.ExtensionContext,
    private collector: MonitoringCollector
  ) {
    // Listens for data updates (updateWebView self-guards: zero rendering with no panel or when hidden)
    collector.onMetricsUpdate(() => {
      this.scheduleUpdate();
    });
  }

  /** The data-update entry: schedules at most one render per window (trailing edge); all in-window bursts merge */
  private scheduleUpdate(): void {
    if (this.updateTimer !== null) {
      return;
    }
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null;
      this.updateWebView();
    }, MonitoringWebView.RENDER_THROTTLE_MS);
  }

  /**
 * Shows the monitoring panel
 */
  show(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'kbengine.monitoring',
      'KBEngine Monitoring',
      vscode.ViewColumn.Two,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.context.extensionUri, 'resources'),
          // KB-VIS-009: chart.min.js lives under media/ — without this root the
          // webview refuses to serve it and every chart canvas stays blank
          vscode.Uri.joinPath(this.context.extensionUri, 'media')
        ]
      }
    );

    // Start data collection
    this.collector.start(this.refreshIntervalMs);

    // Update the WebView
    this.updateWebView();

    // Handle messages
    this.panel.webview.onDidReceiveMessage(
      message => {
        this.handleMessage(message);
      },
      undefined,
      this.context.subscriptions
    );

    // Refreshing stops while hidden (IDE-RES-007): updateWebView renders nothing for an invisible panel;
    // when visibility returns, one immediate catch-up render happens here, showing the latest state (no waiting for the next beat).
    this.panel.onDidChangeViewState(
      event => {
        if (event.webviewPanel.visible) {
          this.updateWebView();
        }
      },
      undefined,
      this.context.subscriptions
    );

    void this.panel.webview.postMessage({
      command: 'protocolCapabilities',
      capabilities: {
        profile: true,
        spaces: true,
        watcher: true
      }
    });

    // Clean up on close
    this.panel.onDidDispose(
      () => {
        this.collector.stop();
        this.panel = null;
        // Pending throttled renders are invalidated when the panel is destroyed (reachable after the KR-AUD-44 wiring)
        if (this.updateTimer) {
          clearTimeout(this.updateTimer);
          this.updateTimer = null;
        }
      },
      undefined,
      this.context.subscriptions
    );
  }

  /**
 * Updates the WebView content
 */
  private updateWebView(): void {
    // An immediate render preempts the pending throttled render (user actions never wait for the window)
    if (this.updateTimer !== null) {
      clearTimeout(this.updateTimer);
      this.updateTimer = null;
    }
    // Hidden panels render nothing (IDE-RES-007): the full chart snapshot (historySeries JSON +
    // Chart.js rebuild) goes only to visible pages; onDidChangeViewState catches up when visibility returns.
    if (!this.panel || !this.panel.visible) {
      return;
    }

    const allMetrics = this.collector.getAllMetrics();
    const metrics = this.applyMetricFilter(allMetrics);
    const diagnostics = this.applyDiagnosticFilter(this.collector.getDiagnostics(), allMetrics);
    // KB-VIS-002: stale rows (broadcast stopped) show only in the topology
    // table — cards/overview/history stay the fresh face.
    const freshMetrics = metrics.filter(metric => !metric.stale);
    const staleMetrics = metrics.filter(metric => metric.stale);
    const overview = this.buildOverview(freshMetrics);
    const html = this.getHtml(overview, freshMetrics, diagnostics, staleMetrics);
    this.panel.webview.html = html;
  }

  /**
 * Handles messages from the WebView
 */
  private handleMessage(message: any): void {
    switch (message.command) {
      case 'refresh':
        void this.collector.refreshNow();
        break;
      case 'setFilters':
        this.componentFilter = typeof message.componentType === 'string' ? message.componentType : '';
        this.diagnosticFilter = typeof message.diagnosticSeverity === 'string' ? message.diagnosticSeverity : '';
        this.keywordFilter = typeof message.keyword === 'string' ? message.keyword : '';
        this.updateWebView();
        break;
      case 'setRefreshInterval':
        if (typeof message.intervalMs === 'number' && message.intervalMs > 0) {
          this.refreshIntervalMs = message.intervalMs;
          this.collector.setRefreshInterval(this.refreshIntervalMs);
          this.updateWebView();
        }
        break;
      case 'setHistoryWindow':
        if (typeof message.historyWindow === 'number' && message.historyWindow > 0) {
          this.historyWindow = message.historyWindow;
          this.updateWebView();
        }
        break;
      case 'togglePause':
        if (this.collector.isPaused()) {
          this.collector.resume();
        } else {
          this.collector.pause();
          this.updateWebView();
        }
        break;
      case 'exportMetrics':
        this.exportMetrics();
        break;
      case 'startProfile':
        vscode.commands.executeCommand('kbengine.profile.start', message.componentType, message.kind);
        break;
      case 'querySpaces':
        vscode.commands.executeCommand('kbengine.spaces.query');
        break;
      case 'openSpaceViewer':
        if (typeof message.spaceID === 'number' && Number.isFinite(message.spaceID)) {
          void SpaceViewerPanel.show(this.context, message.spaceID);
        }
        break;
    }
  }

  /**
 * Exports the monitoring data
 */
  exportMetrics(): void {
    const allMetrics = this.collector.getAllMetrics();
    const metrics = this.applyMetricFilter(allMetrics);
    // Stale rows keep their place in the dump but never pollute totals/history.
    const freshMetrics = metrics.filter(metric => !metric.stale);
    const diagnostics = this.applyDiagnosticFilter(this.collector.getDiagnostics(), allMetrics);
    const history = this.buildHistorySeries(freshMetrics, this.historyWindow);
    const data = JSON.stringify(
      {
        overview: this.buildOverview(freshMetrics),
        filters: {
          componentType: this.componentFilter,
          diagnosticSeverity: this.diagnosticFilter,
          keyword: this.keywordFilter,
          historyWindow: this.historyWindow
        },
        metrics,
        diagnostics,
        history
      },
      null,
      2
    );

    vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file('kbengine_metrics.json'),
      filters: {
        'JSON Files': ['json'],
        'All Files': ['*']
      }
    }).then(uri => {
      if (uri) {
        vscode.workspace.fs.writeFile(uri, Buffer.from(data, 'utf8'))
          .then(() => {
            vscode.window.showInformationMessage(`监控数据已导出到 ${uri.fsPath}`);
          }, (error: unknown) => {
            vscode.window.showErrorMessage(`导出监控数据失败: ${error}`);
          });
      }
    });
  }

  /**
 * Generates the HTML
 */
  /**
 * Generates the HTML
 */
  private getHtml(
    overview: SystemOverview,
    metrics: ComponentMetrics[],
    diagnostics: MonitoringDiagnostic[],
    staleMetrics: ComponentMetrics[] = []
  ): string {
    return renderMonitoringWebview({
      overview,
      metrics,
      staleMetrics,
      // The spaces face rides the real collector; stub collectors in tests
      // predate it, so degrade to "no topology" instead of assuming the method.
      spaces: typeof this.collector.getSpacesSnapshot === 'function'
        ? this.collector.getSpacesSnapshot()
        : null,
      diagnostics,
      componentFilter: this.componentFilter,
      diagnosticFilter: this.diagnosticFilter,
      keywordFilter: this.keywordFilter,
      historyWindow: this.historyWindow,
      statusSummary: this.collector.getStatusSummary(),
      isPaused: this.collector.isPaused(),
      refreshInterval: this.collector.getRefreshInterval(),
      historySeries: this.buildHistorySeries(metrics, this.historyWindow),
      cspSource: this.panel?.webview.cspSource ?? 'vscode-webview:',
      chartAssetUri: webviewAssetUri(this.panel?.webview, this.context.extensionUri, 'media', 'chart.min.js')
    });
  }

  private escapeHtml(text: string): string {
    return escapeHtml(text);
  }

  private formatMetricCard(metric: ComponentMetrics): string {
    return formatMetricCard(metric);
  }

  private formatDiagnostic(item: MonitoringDiagnostic): string {
    return formatDiagnostic(item);
  }

  private applyMetricFilter(metrics: ComponentMetrics[]): ComponentMetrics[] {
    const keyword = this.keywordFilter.trim().toLowerCase();

    return metrics.filter(metric => {
      if (this.componentFilter && metric.componentType !== this.componentFilter) {
        return false;
      }

      if (!keyword) {
        return true;
      }

      const haystack = [
        metric.component,
        metric.componentType,
        metric.internalAddress,
        metric.status,
        ...metric.details.map(detail => `${detail.label}:${detail.value}`)
      ]
        .join(' ')
        .toLowerCase();

      return haystack.includes(keyword);
    });
  }

  private applyDiagnosticFilter(
    diagnostics: MonitoringDiagnostic[],
    metrics: ComponentMetrics[]
  ): MonitoringDiagnostic[] {
    const keyword = this.keywordFilter.trim().toLowerCase();

    return diagnostics.filter(item => {
      if (this.diagnosticFilter && item.severity !== this.diagnosticFilter) {
        return false;
      }

      if (this.componentFilter && item.component) {
        const component = metrics.find(metric => metric.component === item.component);
        if (component && component.componentType !== this.componentFilter) {
          return false;
        }
      }

      if (!keyword) {
        return true;
      }

      const haystack = [item.source, item.component || '', item.message]
        .join(' ')
        .toLowerCase();

      return haystack.includes(keyword);
    });
  }

  private buildOverview(metrics: ComponentMetrics[]): SystemOverview {
    return metrics.reduce<SystemOverview>(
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

  private buildHistorySeries(metrics: ComponentMetrics[], length: number): Array<{
    component: string;
    points: Array<{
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
      /** Buffered + queued task backlog summed over db interfaces (null = no pool face). */
      dbmgrBacklogTasks: number | null;
      /** ThreadPool bufferedTaskSize summed over db interfaces (null = no pool face). */
      dbmgrBufferedTasks: number | null;
      /** KB-VIS-009: memory bytes summed over the objectPools face (null = face off). */
      poolMemoryBytes: number | null;
    }>;
  }> {
    return metrics.map(metric => {
      const raw = this.collector.getMetricsHistory(metric.component, length);
      return {
        component: metric.component,
        points: raw.map((item, index) => {
          const prev = index > 0 ? raw[index - 1] : null;
          let writesPerSecond: number | null = null;
          if (item.dbmgrCounters && prev?.dbmgrCounters) {
            const dtSeconds = (item.lastUpdate.getTime() - prev.lastUpdate.getTime()) / 1000;
            if (dtSeconds > 0) {
              writesPerSecond = (item.dbmgrCounters.written - prev.dbmgrCounters.written) / dtSeconds;
            }
          }
          const backlog = item.dbPoolsAvailable
            ? item.dbPoolInterfaces.reduce(
                (sum, iface) => sum + iface.dbidTasksSize + iface.entityidTasksSize,
                0
              )
            : null;
          const buffered = item.dbPoolsAvailable
            ? item.dbPoolInterfaces.reduce((sum, iface) => sum + iface.bufferedTaskSize, 0)
            : null;
          const poolMemoryBytes = item.poolsFaceAvailable
            ? item.objectPools.reduce((sum, pool) => sum + pool.memoryBytes, 0)
            : null;
          return {
            timestamp: item.lastUpdate.toISOString(),
            cpuUsage: item.cpuUsage,
            memoryUsage: item.memoryUsage,
            load: item.load,
            messagesPerSecond: item.messagesPerSecond,
            objectPoolMemory: item.objectPoolMemory,
            objectPoolSize: item.objectPoolSize,
            connections: item.connections,
            entityCount: item.entityCount,
            dbmgrWrittenTotal: item.dbmgrCounters ? item.dbmgrCounters.written : null,
            dbmgrWritesPerSecond: writesPerSecond,
            dbmgrBacklogTasks: backlog,
            dbmgrBufferedTasks: buffered,
            poolMemoryBytes
          };
        })
      };
    });
  }

  /**
 * Formats the metric cards (the UI-01 category-management redesign): the
 * former 13 flat rows are grouped by real business domain — server processes
 * (component type/state/uptime/PID), performance (CPU/memory/load/messages),
 * connections (connection count/listen address), storage (entity count/object
 * pool); the group header <details> collapses and carries an entry count; copy
 * goes through the string table (zh/en).
 */

  /**
 * Disposes resources
 */
  dispose(): void {
    if (this.panel) {
      this.panel.dispose();
      this.panel = null;
    }
    // Pending throttled renders are invalidated too (reachable after the KR-AUD-44 wiring)
    if (this.updateTimer) {
      clearTimeout(this.updateTimer);
      this.updateTimer = null;
    }
    this.collector.dispose();
  }
}

