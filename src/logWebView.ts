/**
 * KBEngine log viewer WebView
 * Provides a visual log viewing interface
 */

import * as vscode from 'vscode';
import { LogEntry, LogParser, LogLevel } from './backend/logParser';
import { KBEngineLogCollector } from './logCollector';
import { LogEvent, LogHub, RuntimeLogLevel } from './backend/logHub';
import { getWebviewConsoleScript, WEBVIEW_LOG_COMMAND, WebviewLogMessage } from './webviewConsoleBridge';
import { randomNonce, webviewScriptCsp } from './webviewSecurity';
import { WEBVIEW_THEME_CSS } from './webviewTheme';
import { htmlLang, resolvePanelLocale, strings } from './webviewStrings';

/** Component filter business-domain grouping (UI-02): real component domains -> filter optgroups */
const LOG_COMPONENT_GROUPS: Array<{ domain: 'core' | 'manager' | 'game'; components: string[] }> = [
  { domain: 'core', components: ['machine', 'logger', 'dbmgr'] },
  { domain: 'manager', components: ['baseappmgr', 'cellappmgr', 'loginapp'] },
  { domain: 'game', components: ['baseapp', 'cellapp'] }
];

/**
 * Log filter configuration
 */
export interface LogFilter {
  levels: LogLevel[];
  components: string[];
  keyword: string;
  useRegex: boolean;
}

/**
 * Log viewer WebView
 */
export class LogViewerWebView {
  private panel: vscode.WebviewPanel | null = null;
  private currentLogs: Array<LogEntry | LogEvent> = [];
  private logSubscription?: () => void;
  private logHub?: LogHub;
  private readonly displayedLimit = 5000;
  // Send backlog cap (IDE-RES-006): when the webview pauses consuming, only one batch stays in flight, and the
  // pending slot keeps one batch — a new batch replaces the old slot (replacement events count into webviewDropped, observable per batch),
  // the host never piles postMessage up infinitely for a paused page.
  private pendingWebviewBatch: { events: readonly LogEvent[]; dropped: number; capacity: number } | null = null;
  private webviewPosting = false;
  private webviewDropped = 0;
  private launchOrigin?: string;
  private filter: LogFilter = {
    levels: [],
    components: [],
    keyword: '',
    useRegex: false
  };
  /**
   * KR-AUD-44: the batching window on the collector direct path. Previously every log line re-rendered the whole
   * page (getHtml full rebuild + nonce CSP + filter recompute) — a hot path under high-frequency logs; logHub's
   * incremental appendLogs path existed long ago but was never wired in. Now batches accumulate by window and append
   * once at window end (filtering computed host-side first, the page only appends); full-page re-render is reserved
   * for user actions (opening the panel / changing filters / clearing).
   */
  private static readonly COLLECTOR_FLUSH_MS = 250;
  private pendingCollectorEntries: LogEntry[] = [];
  private collectorFlushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private context: vscode.ExtensionContext,
    private collector: KBEngineLogCollector,
    logHub?: LogHub
  ) {
    this.logHub = logHub;
    // Listen to log events
    collector.onLogEntry(entry => {
      this.currentLogs.push(entry);
      if (this.currentLogs.length > this.displayedLimit) {
        this.currentLogs.splice(0, this.currentLogs.length - this.displayedLimit);
      }
      if (this.panel) {
        this.enqueueCollectorEntry(entry);
      }
    });
  }

  /** collector entries enter the window batch: zero re-render within the window, the first entry starts one timer (trailing edge) */
  private enqueueCollectorEntry(entry: LogEntry): void {
    this.pendingCollectorEntries.push(entry);
    if (this.collectorFlushTimer !== null) {
      return;
    }
    this.collectorFlushTimer = setTimeout(
      () => this.flushCollectorEntries(),
      LogViewerWebView.COLLECTOR_FLUSH_MS
    );
  }

  /** Window expiry: the batch filtered by the current filter goes through incremental appendLogs (append-only) */
  private flushCollectorEntries(): void {
    this.collectorFlushTimer = null;
    const pending = this.pendingCollectorEntries;
    this.pendingCollectorEntries = [];
    if (pending.length === 0 || !this.panel) {
      return;
    }
    const matched = this.applyFilter(pending);
    if (matched.length === 0) {
      return;
    }
    this.enqueueWebviewBatch(matched.map(toLogEvent), 0, this.displayedLimit);
  }

  /** Void the pending batch (the full-page re-render already includes the window's entries; appending again would duplicate) */
  private cancelCollectorFlush(): void {
    if (this.collectorFlushTimer !== null) {
      clearTimeout(this.collectorFlushTimer);
      this.collectorFlushTimer = null;
    }
    this.pendingCollectorEntries = [];
  }

  subscribeLogHub(hub: LogHub): void {
    this.logSubscription?.();
    this.logSubscription = hub.onBatch(batch => {
      batch.events.forEach(event => this.currentLogs.push(toLegacyEntry(event)));
      if (this.currentLogs.length > this.displayedLimit) {
        this.currentLogs.splice(0, this.currentLogs.length - this.displayedLimit);
      }
      if (!this.panel) return;
      // Incremental appends pass the current filter too (KR-AUD-44 criteria unified): with a filter active, new entries no longer log verbatim
      const displayEvents = batch.events.filter(event => this.matchesFilter({
        level: event.level as unknown as LogLevel,
        component: event.component,
        message: event.text,
        origin: event.origin
      }));
      if (displayEvents.length === 0) return;
      this.enqueueWebviewBatch(displayEvents, batch.dropped, batch.capacity);
    });
  }

  /** webview send face: when a send is in flight, new batches replace the pending slot (bounded); slot replacement counts are observable */
  private enqueueWebviewBatch(events: readonly LogEvent[], dropped: number, capacity: number): void {
    if (this.webviewPosting) {
      if (this.pendingWebviewBatch) {
        this.webviewDropped += this.pendingWebviewBatch.events.length;
      }
      this.pendingWebviewBatch = { events, dropped, capacity };
      return;
    }
    this.deliverWebviewBatch(events, dropped, capacity);
  }

  private deliverWebviewBatch(events: readonly LogEvent[], dropped: number, capacity: number): void {
    const panel = this.panel;
    if (!panel) return;
    this.webviewPosting = true;
    const settled = (): void => {
      this.webviewPosting = false;
      const next = this.pendingWebviewBatch;
      this.pendingWebviewBatch = null;
      if (next) {
        this.deliverWebviewBatch(next.events, next.dropped, next.capacity);
      }
    };
    void panel.webview.postMessage({
      command: 'appendLogs',
      events,
      dropped,
      capacity,
      displayLimit: this.displayedLimit,
      webviewDropped: this.webviewDropped,
      // Host-side accumulated entry count (pre-filter); the page uses it to refresh the "total" counter
      total: this.currentLogs.length
    }).then(settled, settled);
  }

  attachLogHub(hub: LogHub): void {
    this.logHub = hub;
  }

  /**
   * Shows the log viewer
   */
  show(component?: string, launchOrigin?: string): void {
    const refreshFilter = component !== undefined || this.launchOrigin !== undefined;
    this.launchOrigin = launchOrigin;
    if (refreshFilter) {
      this.filter = { levels: [], components: component ? [component] : [], keyword: '', useRegex: false };
    }
    if (this.panel) {
      if (refreshFilter) this.updateWebView();
      this.panel.reveal();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'kbengine.logViewer',
      'KBEngine Logs',
      vscode.ViewColumn.Two,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.context.extensionUri, 'resources')
        ]
      }
    );

    // On first open keep the history the hub subscription already accumulated, and merge the collector cache.
    const collectorLogs = this.collector.getLogEntries();
    this.currentLogs.push(...collectorLogs);
    if (this.currentLogs.length > this.displayedLimit) {
      this.currentLogs.splice(0, this.currentLogs.length - this.displayedLimit);
    }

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

    // Clean up on close
    this.panel.onDidDispose(
      () => {
        this.panel = null;
      },
      undefined,
      this.context.subscriptions
    );
  }

  /**
   * Updates the WebView content
   */
  private updateWebView(): void {
    if (!this.panel) {
      return;
    }

    // The full-page re-render includes all entries in the window: void the pending batch to avoid appending it again right after (KR-AUD-44)
    this.cancelCollectorFlush();
    const filteredLogs = this.applyFilter(this.currentLogs.map(toLegacyEntry));
    const html = this.getHtml(filteredLogs);
    this.panel.webview.html = html;
  }

  /**
   * Whether one entry matches the current filter (KR-AUD-44: full-page rendering and the two incremental append paths
   * share the same criteria — previously only full-page rendering filtered, incremental batch appends ignored the filter,
   * and with a filter active new entries still logged verbatim).
   */
  private matchesFilter(log: { level: LogLevel; component: string; message: string; origin?: string }): boolean {
    if (this.launchOrigin && log.origin !== this.launchOrigin) return false;
    // Filter by level
    if (this.filter.levels.length > 0 && !this.filter.levels.includes(log.level)) {
      return false;
    }

    // Filter by component
    if (this.filter.components.length > 0 && !this.filter.components.includes(log.component)) {
      return false;
    }

    // Filter by keyword
    if (this.filter.keyword) {
      if (this.filter.useRegex) {
        try {
          const regex = new RegExp(this.filter.keyword, 'i');
          if (!regex.test(log.message)) {
            return false;
          }
        } catch {
          // Regex error, no filtering
        }
      } else if (!log.message.toLowerCase().includes(this.filter.keyword.toLowerCase())) {
        return false;
      }
    }

    return true;
  }

  /**
   * Applies the filter
   */
  private applyFilter(logs: LogEntry[]): LogEntry[] {
    // Empty filter: return as-is (the caller depends on the same reference, no copy)
    if (
      this.filter.levels.length === 0 &&
      this.filter.components.length === 0 &&
      !this.filter.keyword
    ) {
      return logs;
    }
    return logs.filter(log => this.matchesFilter(log));
  }

  /**
   * Handles messages from the WebView
   */
  private handleMessage(message: any): void {
    switch (message.command) {
      case 'clear':
        this.clearLogs();
        break;
      case 'export':
        this.exportLogs();
        break;
      case 'filter':
        if (message.filter.components[0] !== this.filter.components[0]) this.launchOrigin = undefined;
        this.filter = message.filter;
        this.updateWebView();
        break;
      case 'search':
        this.filter.keyword = message.keyword;
        this.filter.useRegex = message.useRegex;
        this.updateWebView();
        break;
      case 'connect':
        void this.connectCollector();
        break;
      case 'disconnect':
        this.collector.disconnect();
        break;
      case WEBVIEW_LOG_COMMAND:
        this.logWebviewMessage(message as WebviewLogMessage);
        break;
    }
  }

  private async connectCollector(): Promise<void> {
    try {
      await this.collector.connect();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      vscode.window.showErrorMessage(`日志连接不可用: ${message}`);
    }
  }

  private logWebviewMessage(message: WebviewLogMessage): void {
    const text = typeof message.text === 'string' ? message.text : String(message.text);
    if (!text.trim()) return;
    const timestamp = Number.isFinite(message.timestamp) ? message.timestamp : Date.now();
    const origin = typeof message.origin === 'string' && message.origin ? message.origin : 'webview:page';
    const levelByMessage: Record<WebviewLogMessage['level'], RuntimeLogLevel> = {
      debug: RuntimeLogLevel.DEBUG,
      info: RuntimeLogLevel.INFO,
      warning: RuntimeLogLevel.WARNING,
      error: RuntimeLogLevel.ERROR
    };
    this.logHub?.ingest({
      source: 'webview',
      component: 'webview',
      text,
      level: levelByMessage[message.level] ?? RuntimeLogLevel.INFO,
      origin,
      timestamp
    });
  }

  /**
   * Clears the logs
   */
  clearLogs(): void {
    this.currentLogs = [];
    this.collector.clearLogs();
    this.updateWebView();
  }

  /**
   * Exports the logs
   */
  exportLogs(): void {
    const filteredLogs = this.applyFilter(this.currentLogs.map(toLegacyEntry));

    vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file('kbengine_logs.txt'),
      filters: {
        'Text Files': ['txt'],
        'Log Files': ['log'],
        'JSON Files': ['json'],
        'All Files': ['*']
      }
    }).then(uri => {
      if (uri) {
        const lowerPath = uri.fsPath.toLowerCase();
        const content = lowerPath.endsWith('.json')
          ? JSON.stringify(filteredLogs, null, 2)
          : filteredLogs.map(log => LogParser.formatLogEntry(log)).join('\n');

        vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'))
          .then(() => {
            vscode.window.showInformationMessage(`日志已导出到 ${uri.fsPath}`);
          }, (error: unknown) => {
            vscode.window.showErrorMessage(`导出日志失败: ${error}`);
          });
      }
    });
  }

  /**
   * Generates the HTML
   */
  private getHtml(logs: LogEntry[]): string {
    const firstError = this.launchOrigin ? logs.findIndex(log => log.level >= LogLevel.ERROR) : -1;
    const nonce = randomNonce();
    const t = strings(resolvePanelLocale()).logs;
    const logsHtml = logs.map((log, index) => this.formatLogEntry(log, index === firstError)).join('\n');
    const statusSummary = this.escapeHtml(this.collector.getStatusSummary());

    return `<!DOCTYPE html>
<html lang="${htmlLang(resolvePanelLocale())}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <!-- 最小 CSP:内联脚本只认本次渲染的 nonce,断掉一切外联/外帧/连接 -->
  <meta http-equiv="Content-Security-Policy" content="${webviewScriptCsp(nonce)}">
  <title>KBEngine Logs</title>
  <style>
    ${WEBVIEW_THEME_CSS}
    body {
      padding: 10px;
    }

    .toolbar {
      display: flex;
      gap: 10px;
      padding: 10px;
      background-color: var(--vscode-editorGroupHeader-tabsBackground);
      border-bottom: 1px solid var(--vscode-panel-border);
      margin-bottom: 10px;
    }

    .toolbar input, .toolbar select {
      padding: 5px;
      background-color: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border);
      border-radius: 2px;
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

    .stats {
      padding: 5px 10px;
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
    }

    .notice {
      margin-bottom: 10px;
      padding: 8px 12px;
      background-color: var(--kode-surface);
      border: 1px solid var(--kode-border);
      border-radius: var(--kode-r);
      color: var(--kode-fg-2);
      font-size: var(--kode-t-meta);
      line-height: 1.5;
    }

    .log-container {
      max-height: calc(100vh - 150px);
      overflow-y: auto;
    }

    .log-entry {
      padding: 8px;
      margin-bottom: 2px;
      border-left: 3px solid transparent;
      font-family: var(--vscode-editor-font-family);
      font-size: var(--vscode-editor-font-size);
      line-height: 1.5;
      cursor: pointer;
    }

    .log-entry:hover {
      background-color: var(--vscode-list-hoverBackground);
    }

    .log-entry.level-debug {
      border-left-color: var(--kode-neutral);
    }

    .log-entry.level-info {
      border-left-color: var(--kode-info);
    }

    .log-entry.level-warning {
      border-left-color: var(--kode-warn);
      background-color: var(--kode-warn-dim);
    }

    .log-entry.level-error {
      border-left-color: var(--kode-err);
      background-color: var(--kode-err-dim);
    }

    .log-entry.level-critical {
      border-left-color: var(--kode-err);
      background-color: rgba(241, 76, 76, 0.22);
    }

    .log-timestamp {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
    }

    .log-component {
      font-weight: bold;
      padding: 2px 6px;
      border-radius: 2px;
      font-size: 11px;
      text-transform: uppercase;
    }

    .log-message {
      white-space: pre-wrap;
      word-break: break-word;
    }

    .empty-state {
      text-align: center;
      padding: 50px;
      color: var(--vscode-descriptionForeground);
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <input type="text" id="search" placeholder="${t.searchPlaceholder}" />
    <select id="levelFilter">
      <option value="">${t.allLevels}</option>
      <option value="0">DEBUG</option>
      <option value="1">INFO</option>
      <option value="2">WARNING</option>
      <option value="3">ERROR</option>
      <option value="4">CRITICAL</option>
    </select>
    <select id="componentFilter">
      <option value="">${t.componentAll}</option>
      ${LOG_COMPONENT_GROUPS.map(group => {
        const label = group.domain === 'core' ? t.groupCore : group.domain === 'manager' ? t.groupManager : t.groupGame;
        return `      <optgroup label="${label}">${group.components
          .map(component => `<option value="${component}"${this.filter.components.includes(component) ? ' selected' : ''}>${component}</option>`)
          .join('')}</optgroup>`;
      }).join('\n')}
    </select>
    <button id="clearBtn">${t.clear}</button>
    <button id="exportBtn">${t.export}</button>
    <button id="connectBtn">${t.connect}</button>
    <button id="disconnectBtn">${t.disconnect}</button>
  </div>
  <div class="notice">${t.statusPrefix}：${statusSummary}</div>
  <div class="stats" id="logStats" data-displayed="${logs.length}" data-total="${this.currentLogs.length}">
    ${t.statsPrefix}${logs.length}${t.statsMid}${this.currentLogs.length}${t.statsSuffix}
  </div>
  <div class="log-container" id="logContainer">
    ${logsHtml || `<div class="empty-state">${t.empty}<br><small>${t.emptyHint}</small></div>`}
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    ${getWebviewConsoleScript({ throttle: true })}

    // 搜索
    document.getElementById('search').addEventListener('input', (e) => {
      vscode.postMessage({
        command: 'search',
        keyword: e.target.value,
        useRegex: false
      });
    });

    // 级别过滤
    document.getElementById('levelFilter').addEventListener('change', (e) => {
      const filter = {
        levels: e.target.value ? [parseInt(e.target.value)] : [],
        components: document.getElementById('componentFilter').value ? [document.getElementById('componentFilter').value] : [],
        keyword: '',
        useRegex: false
      };
      vscode.postMessage({
        command: 'filter',
        filter: filter
      });
    });

    // 组件过滤
    document.getElementById('componentFilter').addEventListener('change', (e) => {
      const filter = {
        levels: [],
        components: e.target.value ? [e.target.value] : [],
        keyword: '',
        useRegex: false
      };
      vscode.postMessage({
        command: 'filter',
        filter: filter
      });
    });

    // 清空
    document.getElementById('clearBtn').addEventListener('click', () => {
      vscode.postMessage({ command: 'clear' });
    });

    // 导出
    document.getElementById('exportBtn').addEventListener('click', () => {
      vscode.postMessage({ command: 'export' });
    });

    // 连接
    document.getElementById('connectBtn').addEventListener('click', () => {
      vscode.postMessage({ command: 'connect' });
    });

    // 断开
    document.getElementById('disconnectBtn').addEventListener('click', () => {
      vscode.postMessage({ command: 'disconnect' });
    });

    const container = document.getElementById('logContainer');
    const levelClasses = ['level-debug', 'level-info', 'level-warning', 'level-error', 'level-critical'];
    const appendEvent = (event, limit = 5000) => {
      const entry = document.createElement('div');
      entry.className = 'log-entry ' + (levelClasses[Number(event.level)] || 'level-info');
      const timestamp = document.createElement('span');
      timestamp.className = 'log-timestamp';
      timestamp.textContent = new Date(event.timestamp).toLocaleTimeString('zh-CN');
      const component = document.createElement('span');
      component.className = 'log-component';
      component.textContent = event.component.toUpperCase();
      const message = document.createElement('span');
      message.className = 'log-message';
      message.textContent = event.text;
      entry.append(timestamp, component, message);
      container.appendChild(entry);
      while (container.querySelectorAll('.log-entry').length > limit) {
        container.querySelector('.log-entry')?.remove();
      }
      container.scrollTop = container.scrollHeight;
    };
    window.addEventListener('message', (event) => {
      const message = event.data;
      if (message.command === 'appendLogs') {
        const events = message.events || [];
        if (events.length > 0) {
          container.querySelector('.empty-state')?.remove();
          const stats = document.getElementById('logStats');
          if (stats) {
            // 追加是增量的,计数也增量走(整页重渲时由宿主重算基准)
            const displayed = Number(stats.dataset.displayed || 0) + events.length;
            const total = Number(message.total ?? stats.dataset.total ?? displayed);
            stats.dataset.displayed = String(displayed);
            stats.dataset.total = String(total);
            // 统计文案模板由宿主按 locale 注入(UI-02):prefix + d + mid + total + suffix
            const statsFmt = ${JSON.stringify([t.statsPrefix, t.statsMid, t.statsSuffix])};
            stats.textContent = statsFmt[0] + displayed + statsFmt[1] + total + statsFmt[2];
          }
        }
        events.forEach(event => appendEvent(event, message.displayLimit ?? 5000));
      }
    });

    document.getElementById('first-launch-error')?.scrollIntoView({ block: 'center' });
  </script>
</body>
</html>`;
  }

  /**
   * Formats a log entry as HTML
   */
  private formatLogEntry(log: LogEntry, focus = false): string {
    const levelClass = `level-${LogLevel[log.level].toLowerCase()}`;
    const levelIcon = LogParser.getLevelIcon(log.level);
    const timestamp = log.timestamp.toLocaleTimeString('zh-CN');

    // Component name colors
    const componentColors: { [key: string]: string } = {
      'machine': '#9C27B0',
      'logger': '#4CAF50',
      'dbmgr': '#FF5722',
      'baseappmgr': '#2196F3',
      'cellappmgr': '#00BCD4',
      'loginapp': '#FF9800',
      'baseapp': '#3F51B5',
      'cellapp': '#E91E63'
    };

    const componentColor = componentColors[log.component] || '#757575';

    return `<div ${focus ? 'id="first-launch-error" ' : ''}class="log-entry ${levelClass}" title="${this.escapeHtml(log.raw)}">
      <span class="log-timestamp">${timestamp}</span>
      <span class="log-component" style="background-color: ${componentColor}; color: white;">
        ${levelIcon} ${this.escapeHtml(log.component.toUpperCase())}
      </span>
      <span class="log-message">${this.escapeHtml(log.message)}</span>
    </div>`;
  }

  /**
   * Escapes HTML special characters
   */
  private escapeHtml(text: string): string {
    const map: { [key: string]: string } = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#039;'
    };
    return text.replace(/[&<>"']/g, m => map[m]);
  }

  /**
   * Cleans up resources
   */
  dispose(): void {
    this.logSubscription?.();
    this.cancelCollectorFlush();
    this.pendingWebviewBatch = null;
    this.webviewPosting = false;
    if (this.panel) {
      this.panel.dispose();
      this.panel = null;
    }
  }
}

/** collector entries -> webview incremental batch event (KR-AUD-44: both paths share appendLogs) */
function toLogEvent(entry: LogEntry): LogEvent {
  return {
    id: String(entry.id),
    timestamp: entry.timestamp.getTime(),
    level: entry.level as unknown as RuntimeLogLevel,
    source: 'collector',
    component: entry.component,
    text: entry.message,
    origin: 'collector',
    duplicateCount: 1
  };
}

function toLegacyEntry(value: LogEvent | LogEntry): LogEntry {
  if ('message' in value && 'raw' in value && value.timestamp instanceof Date) {
    return value;
  }

  const event = value as LogEvent;
  return {
    id: Number.parseInt(event.id.replace(/-/g, '').slice(0, 12), 16),
    timestamp: new Date(event.timestamp),
    component: event.component,
    level: event.level as unknown as LogLevel,
    type: 0,
    message: event.text,
    raw: event.text,
    origin: event.origin
  };
}

export { RuntimeLogLevel };
