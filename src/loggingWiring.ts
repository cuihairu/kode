import { monitorHost } from './backend/hostResponsiveness';
import { indexLog } from './backend/indexLog';
// KODE-ARCH-002: the extension.ts assembly module — log collector / viewer / LogHub and the language-service panel wiring.
// Pure move: migrated out of activate line by line; the subscription push order inside the assembly function stays as it was.
import * as vscode from 'vscode';
import { l10nText } from './nlsRuntime';
import { KBEngineServerManager } from './serverManager';
import { KBEngineLogCollector, LogCollectorConfig } from './logCollector';
import { LogViewerWebView } from './logWebView';
import { setHoverBudgetLogHub } from './hoverBudget';
import {
  getActiveOperationCounts,
  getAllOperationSummaries,
  getLanguageServiceSummaryReport,
  renderActiveTasksReport,
  setDetailedRecordingEnabled,
  setLanguageServiceMetricsLogHub
} from './languageServiceMetrics';
import { renderLintRulesReport } from './lintRuleRegistry';
import { resolveServerComponent } from './backend/serverCommandTarget';
import { getDiagnosticScheduler } from './backend/diagnosticScheduler';
import { setFileReadVerbose } from './backend/fileReadMetrics';
import { setCpuProfileDirectory, startCpuProfile, stopCpuProfile } from './backend/cpuProfileCapture';
import { renderPerformancePanelReport } from './backend/performancePanel';
import { getParsedDocumentCacheGauge } from './backend/defParser';
import { getDatabaseSchemaCacheGauge } from './databaseSchema';
import { getReturnAnnotationCacheGauge } from './backend/pythonReturnTypeInference';
import type { IndexScheduler } from './backend/indexScheduler';
import {
  getEventLoopDelayReport,
  getHostVitalsReport,
  startEventLoopDelayMonitor,
  startHostVitalsMonitor,
  stopEventLoopDelayMonitor,
  stopHostVitalsMonitor
} from './backend/hostVitals';

export interface LoggingWiring {
  logCollector: KBEngineLogCollector;
  logViewer: LogViewerWebView;
  logHub: KBEngineServerManager['logHub'];
}

export function wireLogging(
  context: vscode.ExtensionContext,
  serverManager: KBEngineServerManager,
  indexScheduler: IndexScheduler
): LoggingWiring {
  const showLogsCommand = vscode.commands.registerCommand(
    'kbengine.server.showLogs',
    (target, logOrigin?: string) => {
      const component = resolveServerComponent(target);
      if (!component) {
        return;
      }

      logViewer.show(component.name, logOrigin);
    }
  );
  context.subscriptions.push(showLogsCommand);

  // Initialize the log collector
  const kbengineConfig = vscode.workspace.getConfiguration('kbengine');
  const logAutoConnect = kbengineConfig.get<boolean>('logAutoConnect', true);
  const logConfig: LogCollectorConfig = {
    host: '127.0.0.1',
    port: kbengineConfig.get<number>('loggerPort', 20022),
    autoReconnect: true,
    reconnectInterval: 5000,
    maxBufferSize: kbengineConfig.get<number>('maxLogEntries', 10000)
  };

  const logCollector = new KBEngineLogCollector(logConfig, context);

  if (logAutoConnect) {
    void logCollector.connect().catch(() => {
      // The logger may not have started yet; the collector keeps reconnecting per config on its own
    });
  }

  // Initialize the log viewer
  const logViewer = new LogViewerWebView(context, logCollector);
  const logHub = serverManager.logHub;
  // LogHub wiring for the hover/async-layer budget gate (2026-10-22): timeouts and timing accounting share the same
  // LogHub; on a real machine, filter [kode-hover] in the log viewer to locate slow/timeout layers
  setHoverBudgetLogHub(logHub);

  // PR1: language-service metrics wiring — the LogHub timeline (per-sample [kode-lsm] when detailed logging is on),
  // the detailed switch defaults off (kbengine.metrics.detailed); the command palette kbengine.metrics.showSummary
  // prints the aggregated summary (P50/P95/P99/hit rate/counts).
  setLanguageServiceMetricsLogHub(logHub);
  setDetailedRecordingEnabled(kbengineConfig.get<boolean>('metrics.detailed', false));
  const metricsChannel = vscode.window.createOutputChannel('Kode Language Service Metrics');
  context.subscriptions.push(metricsChannel);
  context.subscriptions.push(vscode.commands.registerCommand('kbengine.metrics.showSummary', () => {
    metricsChannel.clear();
    metricsChannel.append(getLanguageServiceSummaryReport());
    metricsChannel.append(getEventLoopDelayReport());
    metricsChannel.append(getHostVitalsReport());
    metricsChannel.show();
  }));
  // IDE-LINT-011: lint rule capability list — the rule table rendered into the output channel (single source of truth),
  // with switch-enabled states read live from the current vscode config (consistent with Problems).
  const lintRulesChannel = vscode.window.createOutputChannel('Kode Lint Rules');
  context.subscriptions.push(lintRulesChannel);
  context.subscriptions.push(vscode.commands.registerCommand('kbengine.lintRules.showReport', () => {
    lintRulesChannel.clear();
    lintRulesChannel.append(renderLintRulesReport(key => {
      return kbengineConfig.get<boolean>(key.slice('kbengine.'.length), false);
    }));
    lintRulesChannel.show();
  }));
  // IDE-MET-007: the jank-evidence entry — start mines / stop lands to disk (.cpuprofile + .window.txt
  // pairing the request window); falls back to the system temp dir when globalStorage is unavailable.
  if (context.globalStoragePath) {
    setCpuProfileDirectory(context.globalStoragePath);
  }
  context.subscriptions.push(vscode.commands.registerCommand('kbengine.metrics.startCpuProfile', async () => {
    if (await startCpuProfile()) {
      vscode.window.showInformationMessage('Kode: CPU profile started');
    } else {
      vscode.window.showWarningMessage('Kode: CPU profile is already running');
    }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('kbengine.metrics.stopCpuProfile', async () => {
    const result = await stopCpuProfile();
    if (result) {
      vscode.window.showInformationMessage(`Kode: CPU profile saved: ${result.profilePath}`);
    } else {
      vscode.window.showWarningMessage('Kode: no CPU profile is running');
    }
  }));
  // IDE-MET-008: active tasks before/after cancel are reconciled through the ledger; an empty return value never infers that work has stopped
  context.subscriptions.push(vscode.commands.registerCommand('kbengine.metrics.showActiveTasks', () => {
    metricsChannel.clear();
    metricsChannel.append(renderActiveTasksReport({
      operationCounts: getActiveOperationCounts(),
      scheduler: getDiagnosticScheduler().pendingWorkload()
    }));
    metricsChannel.show();
  }));
  // RUST-220 (formerly UI-003) performance panel: queues/caches/index generation/P95·P99/top slow requests and
  // handling advice in one snapshot (the pure core renderPerformancePanelReport; the render layer makes zero judgments);
  // the data face shares sources with the existing ones (diagnostics dispatch DIA-006 + index dispatch RUST-187 + the three cache gauges +
  // the PR1 percentile summary); the full percentile table stays with showSummary — this panel focuses on the leaderboard.
  context.subscriptions.push(vscode.commands.registerCommand('kbengine.metrics.showPerformancePanel', () => {
    const indexStatus = indexScheduler.getStatus();
    metricsChannel.clear();
    metricsChannel.append(renderPerformancePanelReport({
      queue: {
        diagnosticsQueued: getDiagnosticScheduler().pendingWorkload().queued,
        diagnosticsInFlight: getDiagnosticScheduler().pendingWorkload().inFlight,
        indexQueued: indexStatus.queued,
        indexRunning: indexStatus.running !== null,
        indexFailed: indexStatus.failed,
        indexCompleted: indexStatus.completed,
        indexCancelled: indexStatus.cancelled,
        indexQueuedByPriority: indexStatus.queuedByPriority
      },
      index: {
        mergedTasks: indexStatus.metrics.mergedTasks,
        staleDropped: indexStatus.metrics.staleDropped,
        postponedBackground: indexStatus.metrics.postponedBackground,
        backgroundDelayMs: indexStatus.metrics.backgroundDelayMs,
        recoveries: indexStatus.metrics.recoveries
      },
      caches: {
        parsedDocuments: getParsedDocumentCacheGauge(),
        databaseSchemas: getDatabaseSchemaCacheGauge(),
        annotationIndex: getReturnAnnotationCacheGauge()
      },
      latencies: getAllOperationSummaries().map(summary => ({
        name: summary.name,
        count: summary.count,
        p50Ms: summary.p50Ms,
        p95Ms: summary.p95Ms,
        p99Ms: summary.p99Ms,
        maxMs: summary.maxMs,
        cacheHitRate: summary.cacheHitRate
      }))
    }));
    metricsChannel.show();
  }));
  // IDE-MET-005/006: host event-loop lag and CPU/RSS sample as soon as they self-activate (the showSummary face)
  startEventLoopDelayMonitor();
  context.subscriptions.push(monitorHost(line => indexLog('server', line)));
  startHostVitalsMonitor();
  context.subscriptions.push({
    dispose: () => {
      stopEventLoopDelayMonitor();
      stopHostVitalsMonitor();
    }
  });
  // IDE-MET-004: the disk-read detail switch (default off = counts only; the detail ring buffer stays disabled)
  setFileReadVerbose(kbengineConfig.get<boolean>('metrics.fileReadDetail', false));
  logViewer.subscribeLogHub(logHub);

  const enableWebviewConsoleLogs = kbengineConfig.get<boolean>('webviewConsoleLogs', true);
  if (enableWebviewConsoleLogs) {
    logViewer.attachLogHub(logHub);
  }

  // Register the log-related commands
  const showLogViewerCommand = vscode.commands.registerCommand(
    'kbengine.logs.showViewer',
    () => logViewer.show()
  );
  context.subscriptions.push(showLogViewerCommand);

  const connectLoggerCommand = vscode.commands.registerCommand(
    'kbengine.logs.connect',
    async () => {
      vscode.window.showWarningMessage(
        KBEngineLogCollector.PROTOCOL_WARNING
      );
      try {
        await logCollector.connect();
      } catch (error) {
        vscode.window.showErrorMessage(
          l10nText('Failed to connect the log collector: {error}', { error: String(error) })
        );
      }
    }
  );
  context.subscriptions.push(connectLoggerCommand);

  const disconnectLoggerCommand = vscode.commands.registerCommand(
    'kbengine.logs.disconnect',
    () => logCollector.disconnect()
  );
  context.subscriptions.push(disconnectLoggerCommand);

  const clearLogsCommand = vscode.commands.registerCommand(
    'kbengine.logs.clear',
    () => logViewer.clearLogs()
  );
  context.subscriptions.push(clearLogsCommand);

  const exportLogsCommand = vscode.commands.registerCommand(
    'kbengine.logs.export',
    () => logViewer.exportLogs()
  );
  context.subscriptions.push(exportLogsCommand);
  return { logCollector, logViewer, logHub };
}
