// SRC-001 L8: monitoring/panel layer (KODE-ARCH-002 pure move). Region includes monitoring panel
// (collector+webview), runtime queries (profile/spaces/runtimeQuery), exception source
// jump/compatibility check/workbench commands, background warmup controller (BG-WARM) and dependency/entity flow
// panel/python callgraph command wiring. Assembly order maintained by composition-root call site; registration face pushes directly
// context.subscriptions (dispose ownership unchanged); entityMappingManager (coreServices
// L1)/indexScheduler(coreServices L1)/sharedWorkspaceIndex(languageServices
// L2) injected via deps; panel instance and region-built outputChannel returned to composition root for
// deactivate closure dispose.

import * as vscode from 'vscode';
import * as path from 'path';
import { l10nText } from '../nlsRuntime';
import { DIAGNOSTICS_SIDEBAR_CONTEXT, DIAGNOSTICS_TOOLS_VIEW, supportsDiagnosticsSidebar } from '../diagnosticsSidebar';
import {
  INDEX_CACHE_DIR_NAME,
  INDEX_CACHE_SCHEMA_VERSION,
  readIndexCache,
  writeIndexCache
} from '../backend/indexDiskCache';
import { BackgroundWarmupController, WARMUP_SCAN_CONCURRENCY } from '../backend/backgroundWarmup';
import { EntityDependencyWebView } from '../entityDependencyWebView';
import { EntityFlowWebView } from '../entityFlowWebView';
import { FlowSwimlanePanel } from '../flowSwimlanePanel';
import { TraceReplayPanel } from '../traceReplayPanel';
import { IndexTaskPriority } from '../backend/indexScheduler';
import { indexLog } from '../backend/indexLog';
import { MonitoringCollector } from '../monitoringCollector';
import { MonitoringWebView } from '../monitoringWebView';
import { RuntimeQueryWebView } from '../runtimeQueryWebView';
import { WatcherTreeWebView } from '../watcherTreeWebView';
import { NetworkProfileWebView } from '../networkProfileWebView';
import { EventProfileWebView } from '../eventProfileWebView';
import { CProfileWebView } from '../cProfileWebView';
import { createWarmupStages } from '../backend/warmupStages';
import { discoverLocalComponents, querySpaces, startProfileQuery } from '../backend/kbengineProtocol';
import { findEngineRoot, formatEngineCompatibilityReport, runCompatibilityCheck, ExtensionCompatibilityTarget } from '../backend/engineCompatibility';
import { resolveBackendMode } from '../backend/kodeCoreGate';
import { formatUnresolvedException, parseExceptionSourceLocation, resolveExceptionSource } from '../backend/exceptionSourceLocator';
import { getDefinitionWorkspaceLayout } from '../definitionWorkspace';
import { shouldStartKbEngineIndexing } from '../workspaceGate';
import { findMethodScriptLocationInDef } from '../languageProviders/navigation';
import type { DefLutConventionResolver, EntityMappingManager } from '../entityMapping';
import type { IndexScheduler } from '../backend/indexScheduler';
import type { WorkspaceIndex } from '../workspaceIndex';
import type { PythonClassIndex } from '../backend/pythonClassIndex';

export interface MonitoringDeps {
  context: vscode.ExtensionContext;
  entityMappingManager: EntityMappingManager;
  indexScheduler: IndexScheduler;
  sharedWorkspaceIndex: WorkspaceIndex;
  pythonClassIndex: PythonClassIndex;
}

export interface MonitoringShared {
  monitoringCollector: MonitoringCollector;
  monitoringWebView: MonitoringWebView;
  watcherTreeWebView: WatcherTreeWebView;
  networkProfileWebView: NetworkProfileWebView;
  eventProfileWebView: EventProfileWebView;
  cProfileWebView: CProfileWebView;
  dependencyWebView: EntityDependencyWebView;
  flowWebView: EntityFlowWebView;
  outputChannel: vscode.OutputChannel;
}

export function activateMonitoring(deps: MonitoringDeps): MonitoringShared {
  const { context, entityMappingManager, indexScheduler, sharedWorkspaceIndex, pythonClassIndex } = deps;
  // DEF-LUT-001: convention chain arm adapter -- LUT background rebuild needs "find implementation in parent def/interface script"
  // (navigation convention chain), but navigation depends on entityMapping (cycle), so open def
  // document adapter injection here. Position converted to 1-based (same shape as resolution face); document unopenable/no implementation -> null.
  const defLutConventionResolver: DefLutConventionResolver = async (defPath, methodName, section) => {
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(defPath));
      const location = findMethodScriptLocationInDef(document, methodName, section);
      return location
        ? {
            filePath: location.uri.fsPath,
            line: location.range.start.line + 1,
            character: location.range.start.character
          }
        : null;
    } catch {
      return null;
    }
  };
  // Initialize monitoring panel
  // KB-VIS-007: wire the real querySpaces so the topology section rides each beat.
  const monitoringCollector = new MonitoringCollector(context, {}, querySpaces);
  const monitoringWebView = new MonitoringWebView(context, monitoringCollector);

  // Register monitoring-related commands
  const showMonitoringCommand = vscode.commands.registerCommand(
    'kbengine.monitoring.show',
    () => {
      monitoringWebView.show();
    }
  );
  context.subscriptions.push(showMonitoringCommand);

  // Classic runtime observability: these commands use the guiconsole-compatible
  // fixed IDs already parsed in kbengineProtocol and degrade to a clear warning
  // when machine discovery finds no running components.
  const runtimeOutputChannel = vscode.window.createOutputChannel('KBEngine Runtime');
  const startRuntimeProfileCommand = vscode.commands.registerCommand(
    'kbengine.profile.start',
    async (componentName = 'cellapp', kind = 'pyprofile') => {
      const components = await discoverLocalComponents();
      const selected = components.find(component => component.componentName === componentName);
      if (!selected) {
        vscode.window.showWarningMessage('未发现可查询的 KBEngine 组件');
        return;
      }
      const results = await startProfileQuery(selected, {
        profileName: 'kode-runtime',
        kind: kind === 'cprofile' ? 'cprofile' : kind === 'eventprofile' ? 'eventprofile' : kind === 'networkprofile' ? 'networkprofile' : 'pyprofile',
        timingLengthSeconds: 5
      });
      runtimeOutputChannel.clear();
      if (results.length === 0) {
        runtimeOutputChannel.appendLine('No profile response received.');
      } else {
        runtimeOutputChannel.appendLine(JSON.stringify(results, null, 2));
      }
      runtimeOutputChannel.show(true);
    }
  );
  const querySpacesCommand = vscode.commands.registerCommand('kbengine.spaces.query', async () => {
    const components = await discoverLocalComponents();
    const manager = components.find(component => component.componentType === 4);
    if (!manager) {
      vscode.window.showWarningMessage('未发现可查询的 KBEngine 组件');
      return;
    }
    const result = await querySpaces(manager);
    runtimeOutputChannel.clear();
    runtimeOutputChannel.appendLine(JSON.stringify(result, null, 2));
    runtimeOutputChannel.show(true);
  });
  context.subscriptions.push(startRuntimeProfileCommand, querySpacesCommand, runtimeOutputChannel);

  const runtimeQueryWebView = new RuntimeQueryWebView(context);
  const showRuntimeQueryCommand = vscode.commands.registerCommand(
    'kbengine.runtimeQuery.show',
    () => runtimeQueryWebView.show()
  );
  context.subscriptions.push(showRuntimeQueryCommand);

  // KB-VIS-004: lazy watcher tree browser. Expansion is one queryWatcherPath
  // connection per directory (double Bundle receipt); the auto sparkline
  // sampling rides the runtime-query operation gate and one connection per
  // expanded directory per round -- never per-leaf, never a full dump.
  const watcherTreeWebView = new WatcherTreeWebView(context);
  const showWatcherTreeCommand = vscode.commands.registerCommand(
    'kbengine.watcherTree.show',
    () => watcherTreeWebView.show()
  );
  context.subscriptions.push(showWatcherTreeCommand);

  // KB-VIS-006: network bandwidth/packet-size ranking. One startProfileQuery
  // (profileType=3) per sampling window; send_size accumulates from the
  // handler's start so consecutive back-to-back windows tile the timeline and
  // rate = window bytes / timing length. Manual start button is the
  // deliberate switch.
  const networkProfileWebView = new NetworkProfileWebView(context);
  const showNetworkProfileCommand = vscode.commands.registerCommand(
    'kbengine.networkProfile.show',
    () => networkProfileWebView.show()
  );
  context.subscriptions.push(showNetworkProfileCommand);

  const eventProfileWebView = new EventProfileWebView(context);
  const showEventProfileCommand = vscode.commands.registerCommand(
    'kbengine.eventProfile.show',
    () => eventProfileWebView.show()
  );
  context.subscriptions.push(showEventProfileCommand);

  const cProfileWebView = new CProfileWebView(context);
  const showCProfileCommand = vscode.commands.registerCommand(
    'kbengine.cProfile.show',
    () => cProfileWebView.show()
  );
  context.subscriptions.push(showCProfileCommand);

  // IDE-LIV-007: link runtime exception to source location -- exception with a resolvable file line jumps to
  // the real workspace file line; when source cannot be resolved, warning box keeps original info verbatim.
  const openExceptionSourceCommand = vscode.commands.registerCommand(
    'kbengine.liveObservation.openExceptionSource',
    async (argument?: { file?: unknown; line?: unknown; raw?: unknown }) => {
      const raw = typeof argument?.raw === 'string' ? argument.raw : '';
      const parsed =
        argument && typeof argument.file === 'string' && typeof argument.line === 'number'
          ? { file: argument.file, line: argument.line, qualifier: 'logpath' as const }
          : parseExceptionSourceLocation(raw);
      if (!parsed) {
        void vscode.window.showWarningMessage(formatUnresolvedException(raw || '无原始信息', null));
        return;
      }
      const roots = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
      const resolved = resolveExceptionSource(roots, parsed);
      if (!resolved) {
        void vscode.window.showWarningMessage(formatUnresolvedException(raw, parsed));
        return;
      }
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved.absolutePath));
      const editor = await vscode.window.showTextDocument(document, { preview: false });
      const targetLine = Math.max(0, Math.min(parsed.line - 1, document.lineCount - 1));
      const position = new vscode.Position(targetLine, 0);
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
      editor.selection = new vscode.Selection(position, position);
    }
  );
  context.subscriptions.push(openExceptionSourceCommand);

  const compatibilityChannel = vscode.window.createOutputChannel('KBEngine Compatibility');
  // R2-F22: engines is the "KBEngine engine support matrix" slot; when undeclared, engine compatibility marked unknown,
  // do not mix engine version with VS Code requirements. Host (extension host) version passed in within command for comparison.
  const compatibilityTarget: ExtensionCompatibilityTarget = {
    displayName: 'Kode KBEngine',
    vscodeEngine: '^1.84.0',
    files: [{ relativePath: 'out/extension.js', exported: true }]
  };
  const checkCompatibilityCommand = vscode.commands.registerCommand('kbengine.compatibility.check', async () => {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      vscode.window.showWarningMessage('未打开工作区,无法检查引擎兼容性');
      return;
    }
    const engineRoot = findEngineRoot(root, vscode.workspace.getConfiguration('kbengine').get<string>('engineRoot', '') || undefined);
    const report = runCompatibilityCheck(context.extensionUri.fsPath, engineRoot, compatibilityTarget, vscode.version);
    compatibilityChannel.clear();
    compatibilityChannel.appendLine(formatEngineCompatibilityReport(report));
    compatibilityChannel.show(true);
    if (report.checks.some(check => check.status === 'error')) {
      vscode.window.showWarningMessage('兼容性检查存在错误,详见输出面板');
    } else {
      vscode.window.showInformationMessage('兼容性检查完成');
    }
  });
  context.subscriptions.push(checkCompatibilityCommand, compatibilityChannel);

  const workbenchCommand = vscode.commands.registerCommand('kbengine.workbench.show', async () => {
    const selection = await vscode.window.showQuickPick([
      { label: l10nText('Project and environment'), kind: vscode.QuickPickItemKind.Separator },
      { label: `$(search) ${l10nText('Find project files')}`, description: l10nText('Check which project paths were found'), detail: 'Discovery & Positioning', command: 'kbengine.discovery.report' },
      { label: `$(info) ${l10nText('Extension information')}`, description: l10nText('See the installed and active extension'), detail: 'Extension Identity', command: 'kbengine.extension.identity' },
      { label: `$(checklist) ${l10nText('Check project definitions')}`, description: l10nText('Find errors in entity definitions'), detail: 'Project Doctor', command: 'kbengine.project.doctor' },
      { label: `$(shield) ${l10nText('Check compatibility')}`, description: l10nText('Check the editor and engine environment'), detail: 'Compatibility', command: 'kbengine.compatibility.check' },
      { label: l10nText('Server and runtime'), kind: vscode.QuickPickItemKind.Separator },
      { label: `$(graph) ${l10nText('Monitor servers')}`, description: l10nText('View component status and metrics'), detail: 'Monitoring', command: 'kbengine.monitoring.show' },
      { label: `$(pulse) ${l10nText('Open Memory Monitor')}`, description: l10nText('View process memory, entity counts, and object counters'), command: 'kbengine.memoryMonitor.show' },
      { label: `$(list-tree) ${l10nText('Open engine logs')}`, description: l10nText('Search and filter KBEngine log output'), command: 'kbengine.logs.showViewer' },
      { label: `$(history) ${l10nText('Open hot reload history')}`, description: l10nText('Review reload results by file or target'), command: 'kbengine.hotReload.historyPanel' },
      { label: `$(terminal) ${l10nText('Open Python console')}`, description: l10nText('Choose a component with Telnet enabled'), command: 'kbengine.telnet.openPythonConsole' },
      { label: `$(pulse) ${l10nText('Profile a running component')}`, description: l10nText('Collect runtime performance information'), detail: 'Runtime Profile', command: 'kbengine.profile.start' },
      { label: `$(search) ${l10nText('Query a running component')}`, description: l10nText('Inspect watcher values'), detail: 'Runtime Queries', command: 'kbengine.runtimeQuery.show' },
      { label: `$(map) ${l10nText('View spaces')}`, description: l10nText('Query running spaces'), detail: 'Spaces', command: 'kbengine.spaces.query' },
      { label: l10nText('Data and development'), kind: vscode.QuickPickItemKind.Separator },
      { label: `$(database) ${l10nText('View database schema')}`, description: l10nText('Inspect the derived database structure'), detail: 'Database Schema', command: 'kbengine.database.open' },
      { label: `$(database) ${l10nText('Check database differences')}`, description: l10nText('Compare definitions with the database'), detail: 'Database Drift', command: 'kbengine.database.checkAllDrift' },
      { label: `$(graph) ${l10nText('Find symbol references')}`, description: l10nText('Explore where definitions are used'), detail: 'Symbol References', command: 'kbengine.symbolReferences.show' },
      { label: `$(file-binary) ${l10nText('Generate client SDK')}`, description: l10nText('Generate client files from entity definitions'), detail: 'Client SDK', command: 'kbengine.clientSdk.generate' }
    ], { placeHolder: l10nText('Choose a KBEngine task'), ignoreFocusOut: true, matchOnDescription: true, matchOnDetail: true });
    if (selection && 'command' in selection && selection.command) await vscode.commands.executeCommand(selection.command);
  });
  context.subscriptions.push(workbenchCommand);
  const hasSidebar = supportsDiagnosticsSidebar();
  if (hasSidebar) {
    context.subscriptions.push(vscode.window.registerTreeDataProvider(DIAGNOSTICS_TOOLS_VIEW, {
      getTreeItem: item => item,
      getChildren: () => []
    } satisfies vscode.TreeDataProvider<vscode.TreeItem>));
  }
  const sidebarReady = hasSidebar
    ? vscode.commands.executeCommand('setContext', DIAGNOSTICS_SIDEBAR_CONTEXT, true)
    : undefined;
  context.subscriptions.push(vscode.commands.registerCommand('kbengine.diagnostics.open', async () => {
    if (sidebarReady) {
      await sidebarReady;
      return vscode.commands.executeCommand(`${DIAGNOSTICS_TOOLS_VIEW}.focus`);
    }
    return vscode.commands.executeCommand('kbengine.workbench.show');
  }));

  // Initialize entity dependency graph
  const outputChannel = vscode.window.createOutputChannel('KBEngine Dependency');

  // -- BG-WARM: background warmup on activation (stage pipeline src/warmupStages.ts, controller src/backgroundWarmup.ts) --
  // controller constructed before panels (panels inject artifact source as read-only cache); stage body via warmupPanels handle
  // lazily fetches the panel instances assembled below -- stage start always follows the activation sync section, so the handle is already in place.
  const warmupPanels: {
    dependency: EntityDependencyWebView | null;
    flow: EntityFlowWebView | null;
  } = { dependency: null, flow: null };
  // Status bar progress message face: withProgress task body wiring (null when not started, silent no-report)
  let reportWarmupDetail: ((detail: string) => void) | null = null;
  // BG-WARM index disk cache: stage def reference (set cached after restore hit; mutable face after construction)
  let warmupStageDefs: import('../backend/backgroundWarmup').WarmupStageDef[] | null = null;
  // Extension shutdown flag: scheduler rejects tasks after dispose (existing semantics); such rejections are host teardown,
  // not index failure -- only it is swallowed in place; real initial-scan errors still propagate to controller (failed/no marker).
  let warmupDisposing = false;
  // Generation = extension version + workspace root fingerprint: version or root change means upgraded (upgrade/re-root rebuild round,
  // also via background, no fallback to synchronous rescan on panel open).
  const warmupGeneration = (() => {
    const version = String(context.extension?.packageJSON?.version ?? 'dev');
    const roots = (vscode.workspace.workspaceFolders ?? [])
      .map(folder => folder?.uri?.fsPath ?? '')
      .filter(Boolean)
      .sort()
      .join('|');
    return `${version}@${roots}`;
  })();

  const backgroundWarmup = new BackgroundWarmupController({
    stages: (() => {
      // BG-WARM index disk cache: stage def hoisted to variable -- after restore hit, before start() set by key
      // set cached (see withProgress callback); snapshot reads projection "cached (skip)" now.
      const defs = createWarmupStages({
      // Discovery chain initial scan: reuse the same round already started by startKbEngineIndexing (ensureStartup idempotent),
      // here only wait for terminal state, do not start a second scan set (KR-AUD-34 session cache semantics unchanged).
      waitForDiscovery: onProgress => entityMappingManager.waitForInitialScan(onProgress),
      // Event/method full initial scan: enqueue via unified scheduler non-interactive priority (interactive tasks yield),
      // ensureStarted idempotently reuses running task; scheduler rejection (already disposed) settles as terminal state.
      // onProgress (WARM-VISIBILITY-004 cutter A): initial-scan progress callback passed through into scan loop,
      // status bar message advances stepwise with "event/method index N/M".
      ensureEventIndex: async onProgress => {
        const handle = indexScheduler.enqueue({
          kind: 'non-interactive',
          priority: IndexTaskPriority.NonInteractive,
          run: () => sharedWorkspaceIndex.ensureStarted(onProgress)
        });
        try {
          await handle.wait;
        } catch (error) {
          if (warmupDisposing) {
            return; // Host teardown (scheduler disposed): this round stops with the extension, not counted as failure
          }
          // Real initial-scan failure propagates up: stage failed, later stages do not run, no completion marker written
          throw error;
        }
      },
      // python class index full scan: directly await waitForInitialScan (same as discovery chain, not occupying
      // a slot in the scheduler to wait) -- class index chunk parsing already enqueues via scheduler full-reindex lane; if
      // the wait itself were wrapped as a NonInteractive task, the single-concurrency slot would be held by this lowest-priority task, and inner
      // chunk tasks queued behind it would never run (scheduler starvation; both warmup and toggle paths deadlock).
      // waitForInitialScan single-flight idempotent: when class index already started itself, only wait on same round, no second set.
      ensurePythonClassIndex: async onProgress => {
        // Self-start gating same semantics (languageServices startKbEngineIndexing is the only self-start face):
        // rust track (pythonClassIndex lazy start, RUST-TRACK-FREEZE-007 cutter 2) or
        // enableMroJump=false (P0-3e): warmup does not start TS full scan -- toggling back is
        // taken over by extension config path; first TS query still lazily fills in idempotently.
        const backendMode = resolveBackendMode(
          vscode.workspace.getConfiguration('kbengine.core').get<string>('backend')
        ).mode;
        const mroJumpEnabled = vscode.workspace.getConfiguration('kbengine.python')
          .get<boolean>('enableMroJump', true);
        if (backendMode === 'rust' || !mroJumpEnabled) {
          return;
        }
        try {
          await pythonClassIndex.waitForInitialScan(onProgress);
        } catch (error) {
          if (warmupDisposing) {
            return;
          }
          throw error;
        }
      },
      // Dependency graph: same exit as panel on-demand computation (same analyzer instance, same Rust fallback semantics)
      buildDependencyGraph: async () => {
        if (!warmupPanels.dependency) {
          throw new Error('dependency panel not assembled');
        }
        return warmupPanels.dependency.buildWarmupGraphSource();
      },
      listFlowEntities: () => entityMappingManager.getAllMappings().map(mapping => mapping.name),
      // Flow graph: same exit as panel graph build (unregistered entity returns null; stage honestly skips, not published)
      buildFlowGraph: entityName => warmupPanels.flow?.buildGraph(entityName) ?? null,
      // Definition layout warmup: KR-AUD-36 hot-path first query no longer pays cold layout resolution (only timing moved, semantics unchanged)
      preheatDefinitionLayout: () => {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (root) { getDefinitionWorkspaceLayout(root); }
      },
      report: detail => { reportWarmupDetail?.(detail); }
      });
      warmupStageDefs = defs;
      return defs;
    })(),
    // Completion marker persistence face: minimal context (existing tests/hosts lacking workspaceState) honestly degrades to
    // "not persistent" -- this round still runs and warms, just no cross-session bookkeeping; never crash activation due to missing face.
    workspaceState: {
      get: <T,>(key: string): T | undefined => context.workspaceState?.get<T>(key),
      update: (key: string, value: unknown): Thenable<void> =>
        context.workspaceState ? context.workspaceState.update(key, value) : Promise.resolve()
    },
    generation: warmupGeneration,
    concurrency: WARMUP_SCAN_CONCURRENCY,
    onDidChange: snapshot => {
      if (snapshot.state === 'failed') {
        const failed = snapshot.stages.filter(stage => stage.state === 'failed');
        outputChannel.appendLine(
          `后台预热失败:${failed
            .map(stage => `${stage.label}${stage.error ? `(${stage.error})` : ''}`)
            .join(';')}`
        );
        return;
      }
      if (snapshot.state === 'running') {
        reportWarmupDetail?.(
          `${snapshot.completedStages}/${snapshot.totalStages}` +
            `${snapshot.currentLabel ? ` · ${snapshot.currentLabel}` : ''}`
        );
      }
    }
  });
  context.subscriptions.push({
    dispose: (): void => {
      warmupDisposing = true;
      backgroundWarmup.cancel('extension-dispose');
    }
  });

  const dependencyWebView = new EntityDependencyWebView(context, outputChannel, backgroundWarmup);
  warmupPanels.dependency = dependencyWebView;

  // Register dependency-related commands
  const showDependencyCommand = vscode.commands.registerCommand(
    'kbengine.dependency.show',
    () => dependencyWebView.show()
  );
  context.subscriptions.push(showDependencyCommand);

  // C-20: call graph mode (same panel switches mode='callgraph').
  const showPythonCallGraphCommand = vscode.commands.registerCommand(
    'kbengine.pythonCallGraph.show',
    () => dependencyWebView.show('callgraph')
  );
  context.subscriptions.push(showPythonCallGraphCommand);

  // RUST-178: entity relations browser (same panel switches mode='relations') -- focused entity bidirectional
  // adjacency lazily loads subgraph; clicking unexpanded node expands level by level, clicking expanded node opens file.
  const showEntityRelationsCommand = vscode.commands.registerCommand(
    'kbengine.entityRelations.show',
    () => dependencyWebView.show('relations')
  );
  context.subscriptions.push(showEntityRelationsCommand);

  // Entity architecture flow graph (batch 124): method calls and property auto-sync from client to base/cell,
  // edge semantics per Flags bits with engine provenance. Entity name defaults to active .def editor.
  const flowWebView = new EntityFlowWebView(context, backgroundWarmup);
  warmupPanels.flow = flowWebView;
  const showEntityFlowCommand = vscode.commands.registerCommand(
    'kbengine.flow.show',
    (entityName?: string) => flowWebView.show(entityName)
  );
  context.subscriptions.push(showEntityFlowCommand);

  // KFLOW G2 static call path swimlane panel (FLOW-015): active Python editor function entry
  // -> lanes by role (static role, does not pretend to be running instance); each edge evidence traceable.
  const flowSwimlanePanel = new FlowSwimlanePanel({
    entityMappingManager
  });
  const openCallGraphCommand = vscode.commands.registerCommand(
    'kbengine.flow.openCallGraph',
    () => flowSwimlanePanel.show()
  );
  context.subscriptions.push(openCallGraphCommand);

  // KFLOW G3 replay instance-level flow panel (FLOW-028): select trace session JSON -> real
  // component instance lanes show local stack segments and message flow (causal/candidate/broadcast/missing distinguishable);
  // zero-script static page.
  const traceReplayPanel = new TraceReplayPanel();
  const openTraceReplayCommand = vscode.commands.registerCommand(
    'kbengine.flow.openTraceReplay',
    () => traceReplayPanel.show()
  );
  context.subscriptions.push(openTraceReplayCommand);

  // BG-WARM: gate release starts background warmup (same gate as index machinery; zero start in pure Python workspaces).
  // withProgress Window bit = status bar progress, cancellable: cancel stops without writing completion marker; next activation
  // re-runs as usual; panel opened during this sees progress page + reuses running artifacts, auto-switches to real graph when done.
  void shouldStartKbEngineIndexing().then(gated => {
    if (!gated) { return; }
    vscode.window
      .withProgress(
        {
          location: vscode.ProgressLocation.Window,
          title: 'KBEngine 后台索引预热',
          cancellable: true
        },
        async (progress, token) => {
          reportWarmupDetail = detail => { void progress.report({ message: detail }); };
          token.onCancellationRequested(() => backgroundWarmup.cancel('user-cancel'));
          // BG-WARM index disk cache (2026-11-18): after staggered cold window (same cadence as warmup) try restore first.
          // discovery=inject defParseCache (initial-scan batch mtime hit = zero re-parse);
          // eventIndex=take over WorkspaceIndex starting slot (hit entries taken directly, drifted files incremental
          // rebuild). Version mismatch/hash mismatch/any exception -> silent degrade to usual full scan (no user disturbance).
          const kodeVersion = String(context.extension?.packageJSON?.version ?? 'dev');
          // Version key (2026-11-18 user ruling): eviction key is only INDEX_CACHE_SCHEMA_VERSION
          // (kode index data format constant); extension version only for provenance, engine version not involved.
          const cacheDir = context.globalStorageUri?.fsPath
            ? path.join(context.globalStorageUri.fsPath, INDEX_CACHE_DIR_NAME)
            : null;
          if (cacheDir) {
            try {
              const cached = readIndexCache(cacheDir, { schemaVersion: INDEX_CACHE_SCHEMA_VERSION, kodeVersion });
              if (cached?.payload.discovery?.length) {
                const restore = await entityMappingManager.restoreDefParseCacheFromDisk(cached.payload.discovery);
                if (restore.injected > 0) {
                  if (warmupStageDefs && restore.injected === restore.discovered) {
                    warmupStageDefs.find(stage => stage.key === 'discovery')!.cached = true;
                  }
                  outputChannel.appendLine(
                    `索引缓存命中(discovery):注入 ${restore.injected}/${restore.discovered},漂移拒收 ${restore.rejected}`
                  );
                  indexLog('cache',
                    `索引缓存命中(discovery):注入 ${restore.injected}/${restore.discovered},漂移拒收 ${restore.rejected}`);
                }
              }
              if (cached?.payload.eventIndex?.length) {
                // Restore path progress (WARM-VISIBILITY-004 cutter A): drift rebuild reports stepwise,
                // status bar no longer silent on large drift (near full scan)
                const restore = await sharedWorkspaceIndex.restoreFromCache(
                  cached.payload.eventIndex,
                  detail => { reportWarmupDetail?.(detail); }
                );
                if (restore.tookOver) {
                  if (warmupStageDefs) {
                    warmupStageDefs.find(stage => stage.key === 'eventIndex')!.cached = true;
                  }
                  outputChannel.appendLine(
                    `索引缓存命中(eventIndex):直取 ${restore.restored},增量重建 ${restore.rebuilt},丢弃 ${restore.dropped}`
                  );
                  indexLog('cache',
                    `索引缓存命中(eventIndex):直取 ${restore.restored},增量重建 ${restore.rebuilt},丢弃 ${restore.dropped}`);
                }
              }
              if (cached?.payload.defLut?.length) {
                // DEF-LUT-001: jump reverse lookup table second-start load (per-def stat validation, drift
                // rejected); table-only zero build, gating red line unchanged (already inside release block here)
                const restore = entityMappingManager.restoreDefMethodLutFromDisk(cached.payload.defLut);
                if (restore.adoptedEntries > 0) {
                  outputChannel.appendLine(
                    `索引缓存命中(defLUT):载入 ${restore.adoptedDefs} def / ${restore.adoptedEntries} 条,漂移拒收 ${restore.rejectedDefs}`
                  );
                  indexLog('cache',
                    `索引缓存命中(defLUT):载入 ${restore.adoptedDefs} def / ${restore.adoptedEntries} 条,漂移拒收 ${restore.rejectedDefs}`);
                }
              }
              if (cached?.payload.pythonDefIndex?.length) {
                // whole-project python method-name inverted index second-start load (per-file stat
                // verification, drift rejected); the fallback layer's first query then hits without a full
                // scan. Not persisted: the volatile parameter-gate cache derived from it.
                const restore = entityMappingManager.restorePythonDefIndexFromDisk(cached.payload.pythonDefIndex);
                if (restore.adopted > 0) {
                  outputChannel.appendLine(
                    `索引缓存命中(pythonDefIndex):载入 ${restore.adopted} py,漂移拒收 ${restore.rejected}`
                  );
                  indexLog('cache',
                    `索引缓存命中(pythonDefIndex):载入 ${restore.adopted} py,漂移拒收 ${restore.rejected}`);
                }
              }
              if (warmupStageDefs?.some(stage => stage.cached)) {
                reportWarmupDetail?.('索引缓存命中(跳过重扫) ⏭');
              }
            } catch {
              // Cache face failure silently degrades: this round does usual full scan
            }
          }
          try {
            const final = await backgroundWarmup.start();
            const snapshot = backgroundWarmup.snapshot();
            const cachedCount = snapshot.stages.filter(stage => stage.cached).length;
            outputChannel.appendLine(
              final === 'completed'
                ? `后台预热完成:${snapshot.completedStages}/${snapshot.totalStages} 阶段${cachedCount ? `(缓存命中 ${cachedCount} ⏭)` : ''}`
                : `后台预热${final === 'cancelled' ? '已取消' : '未完成'}:${snapshot.completedStages}/${snapshot.totalStages} 阶段`
            );
            // WARM-VISIBILITY-004 cutter B: warmup terminal line mirrored into unified channel (always on)
            indexLog('cache', () =>
              final === 'completed'
                ? `后台预热完成:${snapshot.completedStages}/${snapshot.totalStages} 阶段${cachedCount ? `(缓存命中 ${cachedCount} ⏭)` : ''}`
                : `后台预热${final === 'cancelled' ? '已取消' : '未完成'}:${snapshot.completedStages}/${snapshot.totalStages} 阶段`);
            // async write-back after completion (queue-tail setImmediate cadence, does not block interaction; failure/cancel
            // not written -- same semantics as completion marker, no persistence from incomplete round). Write failure silently degrades.
            // DEF-LUT-001: first queue low-priority LUT rebuild (keyed task, interactive rate-limited; gating
            // initiated only inside release block); write back after settled -- defLut artifacts not persisted from empty table.
            if (final === 'completed') {
              // Gate already released (this block only in gated branch), idempotently supplement ensureStartup --
              // prevents warmup, under scheduling order jitter, from completing before language service release callback, making LUT rebuild
              // idle because startupStarted=false (zero-build red line borne by the release block itself).
              entityMappingManager.ensureStartup();
              const lutBuilt = entityMappingManager
                .scheduleDefMethodLutRebuild(defLutConventionResolver)
                .catch(() => undefined);
              if (cacheDir) {
                void lutBuilt.then(() => {
                  setImmediate(() => {
                    void (async () => {
                      try {
                        const ok = writeIndexCache(cacheDir, { schemaVersion: INDEX_CACHE_SCHEMA_VERSION, kodeVersion }, {
                          discovery: await entityMappingManager.captureDefParseCacheSnapshot(),
                          eventIndex: await sharedWorkspaceIndex.captureEventIndexSnapshot(),
                          defLut: entityMappingManager.captureDefMethodLutSnapshot(),
                          pythonDefIndex: await entityMappingManager.capturePythonDefIndexSnapshot()
                        });
                        if (!ok) {
                          outputChannel.appendLine('索引缓存写盘失败(静默降级,下次启动照旧全扫)');
                        }
                      } catch {
                        outputChannel.appendLine('索引缓存写盘异常(静默降级)');
                      }
                    })();
                  });
                });
              }
            }
          } finally {
            reportWarmupDetail = null;
          }
        }
      )
      .then(undefined, () => undefined);
  });
  return { monitoringCollector, monitoringWebView, watcherTreeWebView, networkProfileWebView, eventProfileWebView, cProfileWebView, dependencyWebView, flowWebView, outputChannel };
}
