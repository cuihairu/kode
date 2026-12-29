// SRC-001 L4 abstraction layer (KODE-ARCH pure move, zero behavior change): the composition root's server/debug domain activator.
// Responsibilities (analysis doc docs/design/src-001-extension-abstraction-layers.md L4):
// serverManager init and state subscription, telnet probe service and status light/panel, player-data read-only
// panel, remote server management view and add/remove/select commands, the debugpy injection chain (auto inject/pre-check/named
// instance port windows), the debug session registry and Debug Targets status tree, server control commands,
// debug config commands (start/attach/attachRemote/py-spy dump/flame graph/waitAtStartup),
// bot control commands, and the server running status bar.
// Shape: deps injects only context; the four shared instances (serverManager/telnetService/
// telnetWebView/debugConfigManager) are returned to the composition root; logging wiring/discovery report/release
// closures are consumed via the handle; subscriptions push entries move along as-is, disposal ownership unchanged.

import { l10nText } from '../nlsRuntime';
import * as vscode from 'vscode';
import { registerDebugpyInjectCommand } from '../debugpyInjectCommand';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  KBEngineServerManager,
  SERVER_COMPONENTS,
  countReadyRunning,
  parseServerKey,
  DEFAULT_TARGET_ID,
  formatInstanceScopeLabel,
  type TargetOutcome,
} from '../serverManager';
import {
  injectDebugpyAfterStart,
  injectDebugpyListen,
  syncDebugpyPackage,
  allocateDebugpyInstancePort,
  autoDebugpyEnabled,
  debugpyPortFor,
  type DebugpyInjectTarget,
} from '../autoDebugpy';
import { checkInterpreterDebugpy, debugpyPreflightAllowsInjection, debugpyPreflightDeps, readAssetsDebugpyVersion } from '../backend/debugpyPreflight';
import {
  debugExtensionCompatFor,
  pythonTargetDeps,
  readDebugpyExtensionVersion,
  resolvePythonTarget
} from '../backend/pythonTarget';
import {
  findEngineEntryScript,
  injectWaitBootstrap,
  removeWaitBootstrap,
  debugpyWaitAtStartupEnabled,
} from '../debugpyWaitAtStartup';
import { prefillEntryScriptBreakpoints } from '../entryScriptBreakpoint';
import {
  DebugSessionRegistry,
  applySessionEndBehavior,
  SESSION_END_BEHAVIOR_DEFAULT,
  type DebugSessionEndBehavior,
  type DebugSessionLike,
} from '../debug/debugSessionRegistry';
import { buildDebugStatusRows, type DebugInjectionEntry } from '../debug/debugStatusBoard';
import { DebugTargetTreeProvider } from '../debug/debugStatusTree';
import { runListeningRowFocus } from '../debug/debugTargetFocus';
import { RuntimeLogLevel } from '../backend/logHub';
import { DEBUG_ATTACH_MODE_STATE_KEY, DebugConfigManager } from '../debugConfig';
import {
  PYSPY_RECORD_DEFAULTS,
  defaultSpawnRunner,
  ensurePyspyReady,
  resolvePyspyCommand,
  runPyspyDump,
  runPyspySchedule,
} from '../backend/pyspyDump';
import { resolveProfileInterpreter } from '../profileInterpreter';
import { buildSshExecArgs, readSshHostsFromHome, type SshHostsSnapshot } from '../backend/remoteConnection';
import { listRemoteProcesses, pickRemoteProcessId } from '../backend/remoteProcessList';
import {
  LOCAL_SERVER_ID,
  REMOTE_SERVERS_MANUAL_KEY,
  REMOTE_SERVERS_SELECTED_KEY,
  RemoteServerTreeProvider,
  buildRemoteServerNodes,
} from '../remoteServerTree';
import { pickServerComponent, ServerControlProvider } from '../explorerProviders';
import { resolveServerComponent } from '../backend/serverCommandTarget';
import { setDefaultScriptRuntime } from '../quickActions';
import { readDerivedTelnetTargets } from '../telnetDeriveTargets';
import { makeProbeOne, TelnetService, updateTelnetStatusBar } from '../telnetService';
import { buildTelnetQuickPickItems, type TelnetQuickPickItem } from '../telnetStatusBarQuickPick';
import { wireMemoryMonitorAutoStart } from '../memoryMonitorAutoStart';
import { TelnetWebView } from '../telnetWebView';
import { MemoryMonitorPanel, MEMORY_MONITOR_COMMAND, MEMORY_TRACE_COMMAND } from '../memoryMonitorPanel';
import { MEMORY_MONITOR_VIEW, supportsDiagnosticsSidebar } from '../diagnosticsSidebar';
import { runPythonConsoleEntry } from '../telnetPythonConsole';
import { runBotsAddCommand, runBotsCountCommand, type BotsControlDeps } from '../backend/botsControl';
import { TelnetTreeProvider } from '../telnetTree';
import { ensureConfigDerivedScanRoot, getDerivedDatabaseProfile } from '../configDerive';
import { ensureConfigResolved } from '../serverConfigResolve';
import {
  PlayerDataTreeProvider,
  playerTaskStatusStore,
  runPlayerConnectionTest,
  runPlayerQueryByDbid,
  readOnlyQueryConfigGate,
  showPlayerDataResult,
  playerTaskRetryLabel,
  playerTaskShowDetailLabel,
  readOnlyQueryCheckConnectionLabel,
  readOnlyQueryOpenReportLabel,
  type PlayerTaskRunResult
} from '../playerDataPanel';
import { PLAYER_TASK_RESULT_COMMAND } from '../backend/playerTaskStatus';
import { runRedisKeyspacePreviewCommand } from '../redisKeyspaceCommand';
import { DatabaseManagementWebView } from '../databaseManagementWebView';

export interface ServerControlsDeps {
  context: vscode.ExtensionContext;
}

/** L4 shared handle: logging wiring/discovery report/release closures consume the server/debug domain instances through this */
export interface ServerControlsShared {
  serverManager: KBEngineServerManager;
  telnetService: TelnetService;
  telnetWebView: TelnetWebView;
  debugConfigManager: DebugConfigManager;
}

export function activateServerControls(deps: ServerControlsDeps): ServerControlsShared {
  const { context } = deps;

  // Initialize the server manager
  const serverManager = new KBEngineServerManager(context);
  setDefaultScriptRuntime(serverManager.processManager, serverManager.logHub);

  // telnet probing and linkage (ticket: telnet probe + linkage): target resolution settings ->
  // kbengine.xml <telnet_service> (when no path is given, probe by configPath/conventional paths)
  // -> engine kbengine_defaults.xml (batch 112 user order); telnet disabled in config -> empty target;
  // 5s low-frequency probing
  const telnetService = new TelnetService({
    getTargets: () => {
      // CFG-007: the target list derives from config (telnet section on -> list with derived port, off
      // -> empty; legacy path as fallback when derivation is unavailable/explicit port/password protection not covered, reading the same config).
      const targets = readDerivedTelnetTargets();
      // Batch 111 user order: with telnet off in config, show nothing telnet-related - status light,
      // standalone tree view and command palette entries hide naturally with the empty target/context key. Each probe round
      // re-reads the targets, and the context refreshes in sync.
      void vscode.commands.executeCommand(
        'setContext',
        'kbengine.telnetConfigured',
        targets.length > 0
      );
      return targets;
    },
    intervalMs: Math.max(1, vscode.workspace.getConfiguration('kbengine').get<number>('telnet.probeIntervalSeconds', 5)) * 1000,
    // RUST-422 (HR-QA-010): the telnet target host comes from workspace config; an untrusted workspace
    // sends no probes and builds no sessions (read at execution time; after "trust workspace" the next round recovers)
    isWorkspaceTrusted: () => vscode.workspace.isTrusted
  });
  telnetService.start();

  // Servers process tree (batch 112 user order: telnet is not mixed with server processes and has moved out of this tree)
  const serverControlProvider = new ServerControlProvider(serverManager);
  const serverControlRegistration = vscode.window.registerTreeDataProvider(
    'kbengine.serverControl',
    serverControlProvider
  );
  context.subscriptions.push(serverControlRegistration);

  // telnet standalone tree view (batch 112 user order: its own category, separate from server processes)
  const telnetTreeProvider = new TelnetTreeProvider(telnetService);
  const telnetTreeRegistration = vscode.window.registerTreeDataProvider(
    'kbengine.telnetStatus',
    telnetTreeProvider
  );
  context.subscriptions.push(telnetTreeRegistration);

  // CLONE-P5 skeleton: a dedicated read-only "player data" panel (user order 2026-11-06: no general-purpose
  // MySQL client, zero editable fields, query only). The connection profile source of truth lives in Rust
  // derive_database (configDerive cache); queries run through the databaseDrift read-only executor.
  const playerDataProvider = new PlayerDataTreeProvider();
  // Database management WebView panel (MySQL/Redis dual backend, read-only browse + preview; persistent visible surface)
  const databaseManagementWebView = new DatabaseManagementWebView(context);
  // UX-REVIEW-008b action presentation matched to the real reason: success/empty result show the usual info message;
  // failure/refusal offer "Retry" (re-enters the same command) + "View Details" (raw diagnostics go to the channel,
  // password masked), and with missing config also "Open Discovery and Location Report" (config location). All actions
  // point at real executable commands; no fake buttons.
  const presentPlayerTaskResult = async (
    run: PlayerTaskRunResult,
    /** "Retry" implementation on failure (retry-inside-retry passes a no-op so nesting converges, avoiding unbounded depth) */
    retry: () => Promise<void>
  ): Promise<void> => {
    if (run.outcome !== 'failed') {
      void vscode.window.showInformationMessage(run.message);
      return;
    }
    // UX-REVIEW-010d: action decisions key off language-independent reason codes (missing config gets the report entry),
    // labels fetch their word once at call time, selected value = compared value share one translation, not tied to fixed language strings
    const retryLabel = playerTaskRetryLabel();
    const detailLabel = playerTaskShowDetailLabel();
    const actions = [retryLabel, detailLabel];
    if (run.reason === 'missing-config') {
      actions.push(readOnlyQueryOpenReportLabel());
    }
    const picked = await vscode.window.showWarningMessage(run.message, ...actions);
    if (picked === retryLabel) {
      await retry();
    } else if (picked === detailLabel) {
      showPlayerDataResult();
    } else if (picked === readOnlyQueryOpenReportLabel()) {
      await vscode.commands.executeCommand('kbengine.discovery.report');
    }
  };
  const runConnectionTask = async (): Promise<void> => {
    await ensureConfigDerivedScanRoot().catch(() => {
      /* Derivation failure falls back to degraded copy */
    });
    // Cold-cache self-warm (2026-11-27 user order: the connection inputs for read-only queries/connection tests must prefer
    // the final config) - the connection surface reads the resolve cache, always empty before ensureConfigResolved has run;
    // resolve once in place first (idempotent and cached; on failure fall back to the derived profile).
    await ensureConfigResolved().catch(() => undefined);
    // UX-REVIEW-008a: ledger the status (in progress -> terminal state) so the panel can review the latest status
    const begun = playerTaskStatusStore.begin('connection', l10nText('Checking connection (read-only SELECT 1)'));
    playerDataProvider.refresh();
    const run = await runPlayerConnectionTest();
    // 008c: a late result does not overwrite a newer task (if another begin happened in between, this terminal state is dropped by the guard)
    playerTaskStatusStore.finish('connection', run.outcome, run.message, Date.now(), begun.attempt);
    playerDataProvider.refresh();
    await presentPlayerTaskResult(run, runConnectionTask);
  };
  const runQueryTask = async (): Promise<void> => {
    await ensureConfigDerivedScanRoot().catch(() => {
      /* Same as above */
    });
    // Cold-cache self-warm: the missing-config gate keys off the derived profile, but the actual query takes the final config - a cold cache
    // would report "missing config/unreadable password" and ignore the user's local synthetic config values.
    await ensureConfigResolved().catch(() => undefined);
    // UX-REVIEW-004d: when engine database config is missing, degrade honestly and provide config location and connection
    // check on the two real entries; the read-only query's connection inputs come only from engine config derivation, never
    // treat a clone Source/Target ledger as the config source for read-only queries.
    const gateMessage = readOnlyQueryConfigGate(getDerivedDatabaseProfile());
    if (gateMessage) {
      const reportLabel = readOnlyQueryOpenReportLabel();
      const checkLabel = readOnlyQueryCheckConnectionLabel();
      const picked = await vscode.window.showWarningMessage(gateMessage, reportLabel, checkLabel);
      if (picked === reportLabel) {
        await vscode.commands.executeCommand('kbengine.discovery.report');
      } else if (picked === checkLabel) {
        await runConnectionTask();
      }
      return;
    }
    // UX-REVIEW-008a: once past the gate, ledger in progress (including waiting for input); input cancel = cancelled
    const begunQuery = playerTaskStatusStore.begin('query', l10nText('Waiting for DBID input (read-only query tbl_Account)'));
    playerDataProvider.refresh();
    const dbid = await vscode.window.showInputBox({
      prompt: l10nText('Player DBID (decimal positive integer; read-only query tbl_Account)'),
      placeHolder: l10nText('e.g. 1'),
      validateInput: value =>
        /^\d+$/.test(value.trim()) || value.trim() === ''
          ? null
          : l10nText('Decimal positive integers only')
    });
    if (dbid === undefined || dbid.trim() === '') {
      playerTaskStatusStore.finish('query', 'cancelled', l10nText('Cancelled (no DBID entered, query not run)'), Date.now(), begunQuery.attempt);
      playerDataProvider.refresh();
      return;
    }
    const run = await runPlayerQueryByDbid(dbid);
    playerTaskStatusStore.finish('query', run.outcome, run.message, Date.now(), begunQuery.attempt);
    playerDataProvider.refresh();
    // Retry = rerun the same dbid directly (no more input box); a failed retry can itself be retried
    const retryQuery = async (): Promise<void> => {
      const begunRetry = playerTaskStatusStore.begin('query', l10nText('Re-querying dbid {dbid} (read-only)', { dbid: dbid.trim() }));
      playerDataProvider.refresh();
      const retryRun = await runPlayerQueryByDbid(dbid);
      playerTaskStatusStore.finish('query', retryRun.outcome, retryRun.message, Date.now(), begunRetry.attempt);
      playerDataProvider.refresh();
      await presentPlayerTaskResult(retryRun, retryQuery);
    };
    await presentPlayerTaskResult(run, retryQuery);
  };
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('kbengine.playerData', playerDataProvider),
    vscode.commands.registerCommand('kbengine.playerData.refresh', async () => {
      await ensureConfigDerivedScanRoot().catch(() => {
        /* Derivation failure: the panel honestly shows not found */
      });
      playerDataProvider.refresh();
    }),
    vscode.commands.registerCommand('kbengine.playerData.testConnection', runConnectionTask),
    vscode.commands.registerCommand('kbengine.playerData.queryByDbid', runQueryTask),
    // UX-REVIEW-008a result entry: open the "Player Data (read-only)" output channel (details land in the channel,
    // an info message that flashes by is no longer the only presentation)
    vscode.commands.registerCommand(PLAYER_TASK_RESULT_COMMAND, () => {
      showPlayerDataResult();
    }),
    // KODE-REDIS-UI-001: redis keyspace read-only preview (effective only when dbType='redis';
    // mysql backend honestly shows a degradation note). The keyspace is enumerated per kbe source semantics, never
    vscode.commands.registerCommand('kbengine.playerData.previewRedisKeyspace', async () => {
      await ensureConfigDerivedScanRoot().catch(() => {
        /* Same as above: derivation failure falls back to degraded copy */
      });
      const message = await runRedisKeyspacePreviewCommand();
      void vscode.window.showInformationMessage(message);
    }),
    // Database management WebView panel (the command entry waits for derivation first, failure degrades to no-profile,
    // the panel honestly notifies; persistently visible, not scattered across commands/output channels/virtual documents).
    vscode.commands.registerCommand('kbengine.database.showManagement', async () => {
      await ensureConfigDerivedScanRoot().catch(() => {
        /* Derivation failure: the panel honestly shows not found */
      });
      databaseManagementWebView.show();
    })
  );

  // IDE-PDBG-004 remote server management view: ~/.ssh/config hosts + manual entries, "Local"
  // is always first and selected by default; the selected state feeds debug/py-spy dispatch (debug.json component-level declaration still takes
  // precedence). The snapshot starts empty, then refreshes after reading config in the background.
  let sshHostsSnapshot: SshHostsSnapshot | null = null;
  const readManualHosts = (): string[] =>
    context.workspaceState.get<string[]>(REMOTE_SERVERS_MANUAL_KEY) ?? [];
  const selectedServerId = (): string =>
    context.workspaceState.get<string>(REMOTE_SERVERS_SELECTED_KEY) ?? LOCAL_SERVER_ID;
  const remoteServerTreeProvider = new RemoteServerTreeProvider({
    getSnapshot: () => sshHostsSnapshot,
    getManualHosts: readManualHosts,
    getSelected: selectedServerId
  });
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('kbengine.remoteServers', remoteServerTreeProvider)
  );
  const loadSshHosts = async (): Promise<void> => {
    sshHostsSnapshot = await readSshHostsFromHome(
      configPath => fs.promises.readFile(configPath, 'utf8'),
      os.homedir()
    );
    remoteServerTreeProvider.refresh();
  };
  void loadSshHosts();
  const selectRemoteServerCommand = vscode.commands.registerCommand(
    'kbengine.remoteServers.select',
    async (hostId?: string) => {
      const candidates = buildRemoteServerNodes(
        sshHostsSnapshot ?? { hosts: [] },
        readManualHosts(),
        selectedServerId()
      );
      const target = typeof hostId === 'string'
        ? candidates.find(node => node.id === hostId)?.id
        : (await vscode.window.showQuickPick(
            candidates.map(node => ({
              label: node.id === LOCAL_SERVER_ID ? '本地(直接执行)' : node.id,
              description: node.selected ? '当前' : '',
              id: node.id
            })),
            { placeHolder: '选择 debug 与 py-spy 的执行服务器(debug.json 组件级声明优先)' }
          ))?.id;
      if (target === undefined) {
        return; // Cancel or invalid id: do not touch the selection
      }
      await context.workspaceState.update(REMOTE_SERVERS_SELECTED_KEY, target);
      remoteServerTreeProvider.refresh();
      vscode.window.showInformationMessage(
        target === LOCAL_SERVER_ID
          ? '已切回本地:debug 与 py-spy 在本机执行'
          : `已选择 ${target}:debug 与 py-spy 经 ssh 执行(端口模式走 -L 隧道)`
      );
    }
  );
  context.subscriptions.push(selectRemoteServerCommand);
  const addRemoteServerCommand = vscode.commands.registerCommand(
    'kbengine.remoteServers.add',
    async () => {
      const host = await vscode.window.showInputBox({
        prompt: '手动添加远程主机(ssh 别名或 user@host;ProxyJump 等参数请写 ~/.ssh/config)',
        validateInput: value => value.trim().length > 0 ? null : '主机名不能为空'
      });
      if (!host) {
        return;
      }
      const manual = [...new Set([...readManualHosts(), host.trim()])];
      await context.workspaceState.update(REMOTE_SERVERS_MANUAL_KEY, manual);
      remoteServerTreeProvider.refresh();
      vscode.window.showInformationMessage(`已添加远程主机 ${host.trim()}`);
    }
  );
  context.subscriptions.push(addRemoteServerCommand);
  const removeRemoteServerCommand = vscode.commands.registerCommand(
    'kbengine.remoteServers.remove',
    async (node?: { id?: string }) => {
      const hostId = typeof node?.id === 'string' ? node.id : undefined;
      if (!hostId) {
        return;
      }
      const manual = readManualHosts().filter(item => item !== hostId);
      await context.workspaceState.update(REMOTE_SERVERS_MANUAL_KEY, manual);
      // The current selection is deleted -> fall back to local (no dangling reference to a nonexistent selection)
      if (selectedServerId() === hostId) {
        await context.workspaceState.update(REMOTE_SERVERS_SELECTED_KEY, LOCAL_SERVER_ID);
      }
      remoteServerTreeProvider.refresh();
      vscode.window.showInformationMessage(`已移除手动主机 ${hostId}`);
    }
  );
  context.subscriptions.push(removeRemoteServerCommand);
  const refreshRemoteServersCommand = vscode.commands.registerCommand(
    'kbengine.remoteServers.refresh',
    async () => {
      await loadSshHosts();
      vscode.window.showInformationMessage(
        `远程主机已刷新:${sshHostsSnapshot?.hosts.length ?? 0} 台来自 ~/.ssh/config${sshHostsSnapshot?.configExists === false ? '(文件不存在)' : ''}`
      );
    }
  );
  context.subscriptions.push(refreshRemoteServersCommand);

  // Refresh the view when server state changes
  // Debug launch attaches immediately (2026-10-27 ③b): when kbengine.debug.autoDebugpy is on,
  // as soon as a component enters Running it injects (injectDebugpyAfterStart carries its own switch gate/wait-for-telnet
  // ready-poll/single-component failure only logs); injection uses a short-lived client, not the panel's persistent session.
  // The injected set clears its slot when a component exits; restarting a component can inject again.
  const debugpyInjected = new Set<string>();
  // DBG-001: named instance -> window-assigned debugpy port; cleared when the instance exits, the freed port
  // can be reused by a later instance. The default instance does not enter the Map (it goes through the port allocation table).
  const debugpyPortByServerKey = new Map<string, number>();
  // DBG-008 injection result surface (serverKey -> listening/failed): autoDebugpy's
  // report callback, pre-check interception, wait-mode seeding, window-exhaustion four feeds; on process exit
  // the slot clears with the instance. The state tree attributes four states from this (not-injected = no entry).
  const debugInjections = new Map<string, DebugInjectionEntry>();
  // State tree refresh surface (the tree provider is created below; the injection callback may fire before its definition,
  // resolved via a forward holder)
  let refreshDebugTargets = (): void => undefined;
  // DBG-COMPAT-05 extension-line warning session dedup: played once per activation only (per-component would play 5 in a row)
  let extensionCompatWarned = false;
  const recordInjection = (serverKey: string, entry: DebugInjectionEntry): void => {
    debugInjections.set(serverKey, entry);
    refreshDebugTargets();
  };
  // DBG-003 unified injection entry (default instance string form/named instance object form share): before initiating
  // run the debugpy pre-check for the selected interpreter - missing dependencies give an actionable state before injection; once the asset tree
  // package sync passes, inject as normal (the engine imports the asset tree package, not the local interpreter).
  const runDebugpyInjection = (injectTarget: DebugpyInjectTarget): void => {
    const log = (componentName: string, level: 'info' | 'warning' | 'error', text: string): void => {
      serverManager.logHub.ingest({
        source: 'process',
        component: componentName,
        level: level === 'error' ? RuntimeLogLevel.ERROR : level === 'warning' ? RuntimeLogLevel.WARNING : RuntimeLogLevel.INFO,
        text
      });
    };
    void (async () => {
      try {
        if (autoDebugpyEnabled()) {
          // Engine targets resolve per workspace (settings > engine binary scan; DBG-COMPAT-01),
          // the pre-check trims the version by target policy; the asset tree package reads its version for the policy check, not just existence
          // (DBG-COMPAT-04)
          const pythonTarget = resolvePythonTarget(pythonTargetDeps(context.workspaceState));
          const preflight = await checkInterpreterDebugpy(debugpyPreflightDeps(), pythonTarget);
          const allows = debugpyPreflightAllowsInjection(
            preflight,
            pythonTarget,
            readAssetsDebugpyVersion(serverManager.getConfigPath())
          );
          if (!allows) {
            const componentName = typeof injectTarget === 'string' ? injectTarget : injectTarget.component;
            log(componentName, 'warning', preflight.message);
            recordInjection(
              typeof injectTarget === 'string' ? injectTarget : `${injectTarget.component}#${injectTarget.targetId}`,
              { outcome: 'failed', detail: preflight.message }
            );
            return;
          }
          // DBG-COMPAT-05: 3.7 target x debug extension line cross-check (ms-python.debugpy
          // removed Python 3.7 debugging support as of 2024.1, attach always fails) - only give this fixed version
          // this install/disable-auto-update path, never auto-downgrade; non-3.7 targets/online versions stay silent.
          // Engine-side injection proceeds as usual (listening does not depend on the extension, the extension is the attach-side dependency); session dedup.
          const extensionCompat = debugExtensionCompatFor(pythonTarget, readDebugpyExtensionVersion());
          if (extensionCompat.message !== null && !extensionCompatWarned) {
            extensionCompatWarned = true;
            const componentName = typeof injectTarget === 'string' ? injectTarget : injectTarget.component;
            log(componentName, 'warning', `autoDebugpy:${extensionCompat.message}`);
          }
        }
        // DBG-004 wait-for-connection mode: the default instance is guided by the entry script bootstrap block at the earliest startup
        // listen+wait (port from the same table), telnet injection no longer repeats listen, skip it and note it.
        // DBG-008: the bootstrap block holding the table port listen = "listening" state (off-table component machine has no env, does not play).
        if (debugpyWaitAtStartupEnabled() && typeof injectTarget === 'string') {
          const waitPort = debugpyPortFor(injectTarget);
          log(injectTarget, 'info', 'autoDebugpy:等待连接模式已由启动引导监听,跳过 telnet 注入');
          if (waitPort !== undefined) {
            recordInjection(injectTarget, { outcome: 'listening', port: waitPort });
          }
          return;
        }
        await injectDebugpyAfterStart([injectTarget], () => telnetService.getTargets(), {
          log,
          report: (serverKey, outcome, detail, port) =>
            recordInjection(serverKey, { outcome, detail, port }),
          // RUST-422 (HR-QA-010) trust gate: the injection target telnet host comes from workspace config, an untrusted workspace
          // sends no probe packets and no debugpy.listen command; the assembled injection
          // vscode.workspace.isTrusted, the same standard as the telnet probe/session trust gate.
          isWorkspaceTrusted: () => vscode.workspace.isTrusted
        });
        // RUST-009 fallback: any unexpected failure in the autoDebugpy auto-injection chain no longer becomes an unhandled
        // rejection; it goes through the same log/recordInjection surface for an honest trace (no popup interrupting the user).
    } catch (error) {
      const detail = (error as Error).message;
      const componentName =
        typeof injectTarget === 'string'
          ? injectTarget
          : `${injectTarget.component}#${injectTarget.targetId}`;
      log(componentName, 'error', `autoDebugpy:${detail}`);
      recordInjection(componentName, { outcome: 'failed', detail });
    }
    })();
  };
  const serverStatusSubscription = serverManager.onDidChangeStatus(() => {
    serverControlProvider.refresh();
    updateStatusBar(serverManager);
    refreshDebugTargets();
    const running = new Set(serverManager.getRunningServers().keys());
    for (const gone of [...debugpyInjected]) {
      if (!running.has(gone)) {
        debugpyInjected.delete(gone);
        debugpyPortByServerKey.delete(gone);
        debugInjections.delete(gone);
      }
    }
    for (const component of running) {
      if (debugpyInjected.has(component)) {
        continue;
      }
      debugpyInjected.add(component);
      // RUN-001: the registration key can carry a #targetId suffix (multiple instances of one component); default instance telnet
      // target and debug port key off the pure component name (allocation table); DBG-001 named instances get
      // a dedicated port per component window - multiple instances of the same type each hold one port, attach can point at a given instance.
      const { componentName: targetName, targetId } = parseServerKey(component);
      if (targetId === DEFAULT_TARGET_ID) {
        runDebugpyInjection(targetName);
        continue;
      }
      const port = allocateDebugpyInstancePort(targetName, debugpyPortByServerKey.values());
      if (port === undefined) {
        serverManager.logHub.ingest({
          source: 'process',
          component: targetName,
          level: RuntimeLogLevel.WARNING,
          text: `autoDebugpy:实例 ${targetId} 组件端口窗口已耗尽(${targetName} 同组件命名实例超过 8 个),跳过注入`
        });
        recordInjection(component, {
          outcome: 'failed',
          detail: `同组件命名实例超过 8 个,端口窗口耗尽,未注入`
        });
        continue;
      }
      debugpyPortByServerKey.set(component, port);
      runDebugpyInjection({ component: targetName, targetId, port });
    }
  });
  context.subscriptions.push(serverStatusSubscription);

  // DBG-005 debug session registry: by generated entry name (table entry = default instance, `#` entry = named
  // instance) the VS Code debug session is hung back onto the run target - the sessions and processes
  // of the two cellapps are individually distinguishable; the workbench consumption surface is in DBG-008.
  const debugSessionRegistry = new DebugSessionRegistry({
    // vscode.DebugSession is a superset of the identification surface (configuration index signature), narrowed to the
    // registry's minimal surface
    onStart: listener =>
      vscode.debug.onDidStartDebugSession(session => listener(session as unknown as DebugSessionLike)),
    onTerminate: listener =>
      vscode.debug.onDidTerminateDebugSession(session => listener(session as unknown as DebugSessionLike))
  });
  context.subscriptions.push(debugSessionRegistry);

  // DBG-006 disconnect only affects the specified target: session end follows kbengine.debug.sessionEndBehavior
  // to decide whether to stop the process - detach (default) zero stops; stop-process stops only that session's own
  // target (serverKey precise to the instance, other instances of the same component are unaffected).
  context.subscriptions.push(
    debugSessionRegistry.onLinkTerminated(link => {
      const behavior = vscode.workspace
        .getConfiguration('kbengine')
        .get<DebugSessionEndBehavior>('debug.sessionEndBehavior', SESSION_END_BEHAVIOR_DEFAULT);
      applySessionEndBehavior(behavior, link, (component, targetId) => {
        void serverManager.stopComponent(
          component,
          targetId === DEFAULT_TARGET_ID ? undefined : targetId
        );
      });
    })
  );

  // DBG-008 Debug Targets status tree: process-registry surface x injection-result surface x session-hook surface
  // composes the four-state board (not-injected/listening/attached/failed) workbench surface; any change of the three surfaces
  // refreshes (injection reports go via recordInjection, process changes via the state subscription, session start/end via
  // the debug event dual subscription).
  const getDebugStatusRows = () => {
    const runningLike = new Map<string, { component: string; targetId: string; status: string }>();
    for (const [serverKey, server] of serverManager.getRunningServers()) {
      runningLike.set(serverKey, {
        component: server.component.name,
        targetId: server.targetId,
        status: String(server.status)
      });
    }
    return buildDebugStatusRows(runningLike, debugInjections, debugSessionRegistry);
  };
  const debugTargetTreeProvider = new DebugTargetTreeProvider({ getRows: getDebugStatusRows });
  refreshDebugTargets = () => debugTargetTreeProvider.refresh();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('kbengine.debugTargets', debugTargetTreeProvider)
  );
  context.subscriptions.push(
    vscode.debug.onDidStartDebugSession(() => debugTargetTreeProvider.refresh())
  );
  context.subscriptions.push(
    vscode.debug.onDidTerminateDebugSession(() => debugTargetTreeProvider.refresh())
  );

  // KODE-CFG-006: entryScriptFile auto-breakpoint - attach/port-mode debug target startup
  // prefills the entry script per the config derivation result (CFG-004 derivation chain via the configDerive cache)
  // as a breakpoint, no manual click; derivation not ready/entry missing -> honestly no prefill plus diagnostics (see
  // entryScriptBreakpoint), never disturbing the debug session.
  context.subscriptions.push(
    vscode.debug.onDidStartDebugSession(session => {
      const name = (session.configuration as { name?: string } | undefined)?.name ?? '';
      if (name.startsWith('KBEngine: Python attach to ')) {
        void prefillEntryScriptBreakpoints();
      }
    })
  );

  // DBG-008 click-to-locate: attached = open the Run and Debug view (visible in the call stack,
  // that session, entry name given along); listening/failed/not-injected = honestly prompt for port/detail/enable
  // path; a no-arg call (command palette) = guidance to click the view.
  const focusDebugTargetCommand = vscode.commands.registerCommand(
    'kbengine.debug.focusTarget',
    async (serverKey?: string) => {
      if (!serverKey) {
        void vscode.window.showInformationMessage(
          '在 KBEngine Explorer 的 Debug Targets 视图中点击某个目标,查看/定位其调试状态'
        );
        return;
      }
      const row = getDebugStatusRows().find(item => item.serverKey === serverKey);
      if (!row) {
        void vscode.window.showInformationMessage(`${serverKey} 不在运行中(进程已停)`);
        return;
      }
      if (row.phase === 'attached') {
        await vscode.commands.executeCommand('workbench.view.debug');
        const names = debugSessionRegistry
          .linksFor(serverKey)
          .map(link => link.session.name)
          .join(' / ');
        void vscode.window.showInformationMessage(
          l10nText(
            '{serverKey} attached: {names} (Run and Debug view opened; the session is visible in the call stack)',
            { serverKey, names }
          )
        );
        return;
      }
      if (row.phase === 'listening') {
        // Next-step control (port mode): attach now / open launch.json (write the dynamic content first, then open),
        // the behavior surface is collected in debugTargetFocus, side effects assembled here
        const result = await runListeningRowFocus(serverKey, row.port, {
          attach: componentName => debugConfigManager.attachToComponent(componentName),
          openLaunchJson: async (componentName, port) => {
            const folder = vscode.workspace.workspaceFolders?.[0];
            if (!folder) {
              return { ok: false, detail: '没有打开的工作区,写不了 launch.json' };
            }
            // written per the component-declared host (default 127.0.0.1), same source as attach port lookup
            const host =
              debugConfigManager.getComponentConfig(componentName).debugpyHost || '127.0.0.1';
            const state = await debugConfigManager.ensurePortLaunchConfig(
              componentName,
              host,
              port
            );
            if (!state.ok) {
              return state;
            }
            const document = await vscode.workspace.openTextDocument(
              vscode.Uri.joinPath(folder.uri, '.vscode', 'launch.json')
            );
            await vscode.window.showTextDocument(document);
            return state;
          },
          show: async (message, actions) => vscode.window.showInformationMessage(message, ...actions)
        });
        if (result.outcome === 'write-failed') {
          void vscode.window.showWarningMessage(
            `launch.json 未写入:${result.detail}(可手动跑 kbengine.debug.updateLaunchJson)`
          );
        }
        return;
      }
      if (row.phase === 'failed') {
        void vscode.window.showErrorMessage(
          `${serverKey} 注入失败:${row.detail ?? '(无细节)'}——处理后在 Debug Targets 视图确认,或重启组件重试`
        );
        return;
      }
      void vscode.window.showInformationMessage(
        l10nText(
          '{serverKey} not injected: enable kbengine.debug.autoDebugpy (launch-time injection) or kbengine.debug.waitAtStartup (startup wait) and restart the component',
          { serverKey }
        )
      );
    }
  );
  context.subscriptions.push(focusDebugTargetCommand);
  // telnet panel and status light
  const telnetWebView = new TelnetWebView(context, telnetService);
  const telnetStatusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    // TELNET-BAR-001: the right column 100..91 is already filled by server(100)/hotReload(98)/interpreter(97)/
    // channel(96)/tail(95)/core(94)/mcp(93)/language service(92)/healthLight(91),
    // the design's 94 is unusable, drop to 90 (also the last one, lowest priority)
    90
  );
  const showTelnetPanelCommand = vscode.commands.registerCommand('kbengine.telnet.showPanel', () => {
    telnetWebView.show();
  });
  // TELNET-BAR-002: the two action commands of the statusbar click QuickPick
  const telnetReprobeCommand = vscode.commands.registerCommand('kbengine.telnet.reprobe', () => {
    return telnetService.probeOnce();
  });
  // STATUS-STANDALONE-001 ③: standalone-terminal telnet — take the first
  // target whose port is reachable, createTerminal runs `telnet host port`
  // (the terminal belongs to the terminal host; the ext host holds no child
  // process). The QuickPick layer already gates on portReachable greying;
  // this path is the honest fallback notice.
  const telnetStandaloneCommand = vscode.commands.registerCommand(
    'kbengine.telnet.standaloneTerminal',
    () => {
      const reachable = telnetService
        .getTargets()
        .find(target =>
          ['open', 'auth-required', 'connected'].includes(telnetService.getState(target.key))
        );
      if (!reachable) {
        void vscode.window.showInformationMessage(
          l10nText('No reachable telnet target: all component ports are closed')
        );
        return;
      }
      const terminal = vscode.window.createTerminal({ name: `telnet ${reachable.key}` });
      terminal.show();
      terminal.sendText(`telnet ${reachable.host} ${reachable.port}`, true);
    }
  );
  const telnetOpenSettingsCommand = vscode.commands.registerCommand(
    'kbengine.telnet.openSettings',
    () => {
      return vscode.commands.executeCommand('workbench.action.openSettings', '@ext:kbengine');
    }
  );
  // statusbar light click = QuickPick (dependency-feature aggregation entry); the panel entry is the QuickPick first item
  telnetStatusBarItem.command = 'kbengine.telnet.quickPick';
  const telnetQuickPickCommand = vscode.commands.registerCommand(
    'kbengine.telnet.quickPick',
    async () => {
      const targets = telnetService.getTargets();
      const states = targets.map(target => telnetService.getState(target.key));
      const connectedCount = states.filter(state => state === 'connected').length;
      const items = buildTelnetQuickPickItems({ states, connectedCount, targetCount: targets.length });
      const picked = await vscode.window.showQuickPick(
        items.map(item =>
          item.kind === 'separator'
            ? // vscode QuickPick separator: kind passes through, label serves as the separator title
              ({ label: item.label, kind: item.kind })
            : {
                label: item.label,
                description: item.description,
                detail: item.detail,
                quickPickItem: item
              }
        ) as (vscode.QuickPickItem & { quickPickItem?: TelnetQuickPickItem })[],
        { placeHolder: 'KBEngine telnet 操作与依赖功能' }
      );
      if (picked?.quickPickItem?.command) {
        await vscode.commands.executeCommand(picked.quickPickItem.command);
      }
    }
  );
  // Disconnect the current telnet session: the panel Ctrl+]/Ctrl+D and the top entry (telnet tree title-bar
  // button/command palette) share this command
  const disconnectTelnetCommand = vscode.commands.registerCommand('kbengine.telnet.disconnect', () => {
    telnetWebView.disconnectActive();
  });
  // Python console shallow entry (TELNET-EZ-001 ②): telnet tree title-bar button + command palette
  // double entry - probe -> select an opened component -> enter the panel session, all closed -> one-shot guidance (zero config knowledge)
  const openPythonConsoleCommand = vscode.commands.registerCommand('kbengine.telnet.openPythonConsole', () => {
    return runPythonConsoleEntry({
      probeOnce: () => telnetService.probeOnce(),
      getTargets: () => telnetService.getTargets(),
      getState: key => telnetService.getState(key),
      showQuickPick: (items, options) => vscode.window.showQuickPick(items, options),
      showInformationMessage: (message, ...actions) =>
        vscode.window.showInformationMessage(message, ...actions),
      openPanelWithTarget: key => telnetWebView.openPythonConsoleTarget(key),
      openPanel: () => telnetWebView.show()
    });
  });
  context.subscriptions.push(
    showTelnetPanelCommand,
    telnetReprobeCommand,
    telnetStandaloneCommand,
    telnetOpenSettingsCommand,
    telnetQuickPickCommand,
    disconnectTelnetCommand,
    openPythonConsoleCommand,
    telnetStatusBarItem
  );
  const telnetStateSubscription = telnetService.onDidChange(() => {
    telnetTreeProvider.refresh();
    updateTelnetStatusBar(telnetService, telnetStatusBarItem);
  });
  context.subscriptions.push(telnetStateSubscription);
  updateTelnetStatusBar(telnetService, telnetStatusBarItem);

  // Memory monitor panel (right-column webview): per-process RSS / entity
  // count / object-pool counters sampled over the shared machine+watcher
  // data face (same pipeline as Server Monitoring). The Memory Tracing tab
  // (MEMTRACE-001) rides the telnet probe registry — injection targets are
  // the probe targets, gated by their probe state.
  const memoryMonitorPanel = new MemoryMonitorPanel({
    getTargets: () =>
      telnetService.getTargets().map(target => ({
        key: target.key,
        label: target.label,
        host: target.host,
        port: target.port,
        password: target.password
      })),
    getState: key => telnetService.getState(key),
    intervalSeconds: () =>
      vscode.workspace.getConfiguration('kbengine').get<number>('memoryTrace.intervalSeconds', 30)
  });
  const dockMemoryMonitor = supportsDiagnosticsSidebar();
  if (dockMemoryMonitor) {
    context.subscriptions.push(vscode.window.registerWebviewViewProvider(MEMORY_MONITOR_VIEW, memoryMonitorPanel, {
      webviewOptions: { retainContextWhenHidden: true }
    }));
  }
  const showMemoryMonitorCommand = vscode.commands.registerCommand(MEMORY_MONITOR_COMMAND, async () => {
    if (dockMemoryMonitor) {
      await vscode.commands.executeCommand(`${MEMORY_MONITOR_VIEW}.focus`, { preserveFocus: true });
      return;
    }
    memoryMonitorPanel.show();
  });
  context.subscriptions.push(showMemoryMonitorCommand, memoryMonitorPanel);

  // MEMTRACE-001: the Memory Tracing tab entry — same panel, tracing tab active
  const showMemoryTraceCommand = vscode.commands.registerCommand(MEMORY_TRACE_COMMAND, async () => {
    if (dockMemoryMonitor) {
      await vscode.commands.executeCommand(`${MEMORY_MONITOR_VIEW}.focus`, { preserveFocus: true });
    }
    memoryMonitorPanel.markTraceTabActive();
    if (!dockMemoryMonitor) {
      memoryMonitorPanel.show();
    }
  });
  context.subscriptions.push(showMemoryTraceCommand);

  // MEMMON-AUTO-001 (user ask 2026-12-02): auto-start memory monitoring
  // when the telnet probe first reports a live engine component. Modes via
  // kbengine.memoryMonitor.autoStart = off (default, zero cost) / panel
  // (auto-open once; closing it suppresses re-opens this session) /
  // background (silent sampling, the opened panel shows the accumulated
  // history). See src/memoryMonitorAutoStart.ts.
  const autoOpenFlag = { suppressed: false };
  memoryMonitorPanel.autoOpenFlag = autoOpenFlag;
  const memoryMonitorAutoStart = wireMemoryMonitorAutoStart(context, {
    service: telnetService,
    panel: {
      ensureBackgroundController: () => memoryMonitorPanel.ensureBackgroundController(),
      hasBackgroundController: () => memoryMonitorPanel.hasBackgroundController(),
      openPanel: () => {
        memoryMonitorPanel.openByAutoStart();
      },
      flag: autoOpenFlag
    }
  });
  context.subscriptions.push(memoryMonitorAutoStart);

  // Bot control (IDE-BOT-001 plan A: local single-machine closed loop): via the bots process telnet
  // python-layer addBots/counting; the engine has no per-entity removal API, removal = stopping the process (orchestration layer and
  // command hints all state this honestly). The whitelist gate is at the telnet service layer; here only orchestration.
  const botsChannel = vscode.window.createOutputChannel(l10nText('KBEngine Bots'));
  const botsControlDeps: BotsControlDeps = {
    getBotsTarget: () => telnetService.getTargets().find(target => target.component === 'bots') ?? null,
    connectTarget: key => telnetService.connectTarget(key),
    getSessionState: key => telnetService.getSessionState(key),
    sendCommand: (key, command) => telnetService.sendCommand(key, command),
    getOutput: key => telnetService.getOutput(key),
    sleep: ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
    withInput: (prompt, placeholder, validate) =>
      vscode.window.showInputBox({ prompt, placeHolder: placeholder, validateInput: validate }),
    showInformationMessage: message => vscode.window.showInformationMessage(message),
    showErrorMessage: message => vscode.window.showErrorMessage(message),
    channel: botsChannel
  };
  const botsAddCommand = vscode.commands.registerCommand('kbengine.bots.add', () => {
    void runBotsAddCommand(botsControlDeps);
  });
  const botsCountCommand = vscode.commands.registerCommand('kbengine.bots.count', () => {
    void runBotsCountCommand(botsControlDeps);
  });
  context.subscriptions.push(botsChannel, botsAddCommand, botsCountCommand);
  // Register server control commands
  const startServerCommand = vscode.commands.registerCommand(
    'kbengine.server.start',
    (target) => {
      if (target?.development === true) return serverManager.startDevelopmentServer();
      const component = resolveServerComponent(target);
      // 2026-10-10 fix (CI 38027480815): must return a Promise, otherwise executeCommand returns
      // immediately and in-flight start errors seep into subsequent tests (beforeEach has cleared, the old async still emits errors).
      return component
        ? serverManager.startComponent(component)
        : serverManager.startAutoComponents();
    }
  );
  context.subscriptions.push(startServerCommand);

  const stopServerCommand = vscode.commands.registerCommand(
    'kbengine.server.stop',
    (target) => {
      const component = resolveServerComponent(target);
      return component
        ? serverManager.stopComponent(component.name)
        : serverManager.stopAll();
    }
  );
  context.subscriptions.push(stopServerCommand);

  const restartServerCommand = vscode.commands.registerCommand(
    'kbengine.server.restart',
    (target) => {
      const component = resolveServerComponent(target);
      if (!component) {
        return undefined;
      }

      return serverManager.restartComponent(component.name);
    }
  );
  context.subscriptions.push(restartServerCommand);

  // AUD-038 (R2-F14): failed single-target retry product entry - retryTarget was previously only used by the manager and
  // tests; this command wires it to the command surface. With a target payload, retry that component directly; without a payload
  // QuickPick from the failed-group started targets, failure reasons shown honestly. Retry only acts
  // on that failed target, registered instances (report already-running) are not restarted; cancel/timeout reuse
  // startTargetGroup's existing dependency/readiness guards (dependency and readiness timeouts).
  interface RetryTargetPickItem extends vscode.QuickPickItem {
    outcome: TargetOutcome;
  }
  const describeServerRetryOutcome = (outcome: TargetOutcome): string => {
    switch (outcome.outcome) {
      case 'started': return '已启动';
      case 'already-running': return '已在运行,未重启';
      case 'probe-ready': return '重试探测通过(已就绪)';
      case 'probe-still-starting': return '重试探测仍未就绪(进程存活)';
      case 'spawn-failed': return '启动失败(进程未启动)';
      case 'dependency-failed': return `依赖未就绪: ${outcome.dependency}`;
      case 'dependency-timeout': return `依赖等待超时: ${outcome.dependency}`;
      case 'not-found': return '未知组件';
      default: return outcome.outcome;
    }
  };
  const reportServerRetryOutcome = (outcome: TargetOutcome): void => {
    const label = outcome.targetId === DEFAULT_TARGET_ID
      ? outcome.component
      : `${outcome.component} 实例 ${outcome.targetId}`;
    switch (outcome.outcome) {
      case 'started':
        vscode.window.showInformationMessage(`${label} 已启动`);
        break;
      case 'already-running':
        vscode.window.showInformationMessage(`${label} 已在运行,未重启`);
        break;
      case 'probe-ready':
        vscode.window.showInformationMessage(`${label} 重新探测通过,已标记 Running`);
        break;
      case 'probe-still-starting':
        vscode.window.showWarningMessage(`${label} 重新探测仍未就绪(进程存活,保持 Starting)`);
        break;
      case 'spawn-failed':
        vscode.window.showErrorMessage(`${label} 启动失败`);
        break;
      case 'dependency-failed':
        vscode.window.showErrorMessage(`${label} 未启动: 依赖 ${outcome.dependency} 未就绪`);
        break;
      case 'dependency-timeout':
        vscode.window.showErrorMessage(`${label} 未启动: 等待依赖 ${outcome.dependency} 超时`);
        break;
      case 'not-found':
        vscode.window.showErrorMessage(`${label} 未知组件`);
        break;
      default:
        vscode.window.showErrorMessage(`${label} ${outcome.outcome}`);
    }
  };
  const retryServerCommand = vscode.commands.registerCommand(
    'kbengine.server.retry',
    async (target) => {
      const component = resolveServerComponent(target);
      if (component) {
        const outcome = await serverManager.retryTarget({ component: component.name });
        reportServerRetryOutcome(outcome);
        return outcome;
      }
      const failed = serverManager.getFailedTargetsForRetry();
      if (failed.length === 0) {
        vscode.window.showInformationMessage('没有可重试的失败目标');
        return undefined;
      }
      const picked = await vscode.window.showQuickPick<RetryTargetPickItem>(
        failed.map(item => ({
          label: item.targetId === DEFAULT_TARGET_ID ? item.component : `${item.component} 实例 ${item.targetId}`,
          description: describeServerRetryOutcome(item),
          outcome: item
        })),
        { placeHolder: '选择要重试的失败目标' }
      );
      if (!picked) {
        return undefined;
      }
      const outcome = await serverManager.retryTarget({
        component: picked.outcome.component,
        targetId: picked.outcome.targetId
      });
      reportServerRetryOutcome(outcome);
      return outcome;
    }
  );
  context.subscriptions.push(retryServerCommand);

  // IDE-UX-011: explicit takeover of a cluster started outside the IDE (project
  // start scripts). The manager scans the process table, registers live
  // matches, and the start entry then reports already-running for adopted
  // components instead of relaunching them.
  const adoptExternalCommand = vscode.commands.registerCommand(
    'kbengine.server.adopt',
    async () => {
      const result = await serverManager.adoptExternalServers();
      if (result.adopted.length === 0) {
        vscode.window.showInformationMessage(l10nText('No running engine components found to adopt.'));
        return result;
      }
      const names = [...new Set(result.adopted.map(server => server.component.displayName))].join(', ');
      vscode.window.showInformationMessage(l10nText(
        'Adopted {count} running instance(s): {names}. The start entry will not relaunch them.',
        { count: result.adopted.length, names }
      ));
      return result;
    }
  );
  context.subscriptions.push(adoptExternalCommand);
  // Initialize the debug configuration manager
  // IDE-PDBG-004: the connection-dispatch ssh surface (host table + view selection state) wires into the debug manager
  // Port-mode "next step" (IDE-PDBG-002 dead-end fix): one-click start the listening surface and wire it into the manager -
  // the engine imports the asset tree package (system pip installed != engine importable), sync if missing,
  // then wait for that component's telnet ready and send debugpy.listen via the :python layer; the result is recorded into
  // the status board (listening/failed), the Debug Targets view can see this step.
  const startDebugpyListenerNow = async (
    componentName: string,
    port: number
  ): Promise<{ ok: boolean; detail: string }> => {
    const target = telnetService.getTargets().find(item => item.component === componentName);
    if (!target) {
      return {
        ok: false,
        detail:
          `${componentName} 未开 telnet(缺 <telnet_service>),发不了 listen——改用 kbengine.debug.waitAtStartup ` +
          `启动等待,或在代码里 debugpy.listen(("127.0.0.1", ${port}))`
      };
    }
    const assetsRoot = serverManager.getConfigPath();
    if (readAssetsDebugpyVersion(assetsRoot) === null) {
      // No readable debugpy package in the asset tree: sync (the sync side goes through the same engine target policy gate, version
      // incompatible/unknown target all honestly report errors, no more forcing a package that cannot start)
      const synced = await syncDebugpyPackage(
        context,
        assetsRoot,
        resolvePythonTarget(pythonTargetDeps(context.workspaceState))
      );
      if (synced.status === 'error') {
        return { ok: false, detail: `资产树缺 debugpy 包且同步失败:${synced.message}` };
      }
    }
    if (!(await makeProbeOne(1500)(target.host, target.port))) {
      const detail = `telnet ${target.host}:${target.port} 连不上(组件未运行或 telnet 未开)`;
      recordInjection(componentName, { outcome: 'failed', detail });
      return { ok: false, detail };
    }
    const result = await injectDebugpyListen(target, port);
    if (result.status === 'injected') {
      recordInjection(componentName, { outcome: 'listening', detail: result.detail, port });
      return { ok: true, detail: result.detail };
    }
    recordInjection(componentName, { outcome: 'failed', detail: result.detail });
    return { ok: false, detail: `${componentName} telnet 注入失败——${result.detail}` };
  };

  const debugConfigManager = new DebugConfigManager(context, {
    listSshHosts: () => sshHostsSnapshot?.hosts ?? [],
    selectedServer: selectedServerId,
    startDebugpyListener: startDebugpyListenerNow
  });

  // Only replace the generated local attach token in memory. On Windows without
  // WMIC the debugger's native enumeration fallback may never settle.
  if (process.platform === 'win32' && vscode.debug?.registerDebugConfigurationProvider) {
    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider('debugpy', {
      async resolveDebugConfiguration(_folder, config, token) {
        const component = /^KBEngine: Python attach to ([\w.-]+)$/.exec(config.name)?.[1];
        if (!component || config.request !== 'attach' || config.processId !== '${command:pickProcess}' ||
            config.connect || config.listen || !process.env.SystemRoot) { return config; }
        const wmic = path.join(process.env.SystemRoot, 'System32', 'wbem', 'WMIC.exe');
        try { await fs.promises.access(wmic); return config; }
        catch { /* use the existing, bounded tasklist picker */ }
        if (token?.isCancellationRequested) { return undefined; }
        const pid = await debugConfigManager.pickProcessId(component);
        if (!pid || token?.isCancellationRequested) { return undefined; }
        return { ...config, processId: pid };
      }
    }));
  }

  // Register debug-related commands (DBG-001: running named instances pass through one by one, launch.json gets
  // one attach entry each pointing at its own allocated port)
  const updateLaunchJsonCommand = vscode.commands.registerCommand(
    'kbengine.debug.updateLaunchJson',
    async () => {
      const runningInstances = [...serverManager.getRunningServers().keys()]
        .map(serverKey => {
          const { componentName, targetId } = parseServerKey(serverKey);
          const port = debugpyPortByServerKey.get(serverKey);
          return port === undefined ? null : { component: componentName, targetId, port };
        })
        .filter((instance): instance is { component: string; targetId: string; port: number } => instance !== null);
      await debugConfigManager.updateLaunchJson(runningInstances);
    }
  );
  context.subscriptions.push(updateLaunchJsonCommand);

  // KODE-DBG-001 plan ② one-click injection command (docs/design/debugpy-attach.md first choice):
  // telnet console sends debugpy.listen + port-mode connect attach, one command zero file
  // change, engine unchanged. Starting the listener reuses startDebugpyListenerNow (asset tree sync + short-lived
  // telnet client), attach reuses attachViaDebugpyPort, no second injection path;
  // toggle kbengine.debug.debugpyInject defaults true (see src/debugpyInjectCommand.ts),
  // when off the command only notifies, no action. Earliest-startup breakpoints belong to plan ①, covered by waitAtStartup.
  registerDebugpyInjectCommand(context, {
    listRunningComponents: () =>
      [...serverManager.getRunningServers().keys()].map(serverKey => {
        const { componentName, targetId } = parseServerKey(serverKey);
        return {
          component: componentName,
          label: targetId === DEFAULT_TARGET_ID ? componentName : `${componentName}#${targetId}`
        };
      }),
    ensureListener: (component, port) => startDebugpyListenerNow(component, port),
    attachViaDebugpyPort: component => debugConfigManager.attachViaDebugpyPort(component)
  });

  // (a) one of the trio: copy system debugpy into <assets>/scripts/common/debugpy
  // (2026-10-27 ③; version gate/no-clobber of user-placed directory per src/autoDebugpy.ts)
  const debugpySyncCommand = vscode.commands.registerCommand(
    'kbengine.python.debugpySync',
    async () => {
      const assetsRoot = serverManager.getConfigPath();
      const result = await syncDebugpyPackage(
        context,
        assetsRoot,
        resolvePythonTarget(pythonTargetDeps(context.workspaceState))
      );
      if (result.status === 'error') {
        void vscode.window.showErrorMessage(`debugpy 同步失败: ${result.message}`);
      } else {
        void vscode.window.showInformationMessage(`debugpy 同步: ${result.message}`);
      }
    }
  );
  context.subscriptions.push(debugpySyncCommand);

  // DBG-004 wait-for-connection mode toggle command: on = write the bootstrap-block entry script + enable the setting (explicit
  // opt-in); off = delete the block byte-for-byte restore + disable the setting. Block and setting double safety: either absent means no effect.
  const waitAtStartupOnCommand = vscode.commands.registerCommand(
    'kbengine.debug.waitAtStartup.on',
    async () => {
      const assetsRoot = serverManager.getConfigPath();
      const entry = assetsRoot ? findEngineEntryScript(assetsRoot) : null;
      if (!entry) {
        void vscode.window.showErrorMessage(
          `未找到入口脚本 ${assetsRoot ? `${assetsRoot}/scripts/kbengine.py` : '(资产根未知)'},等待连接模式需要它`
        );
        return;
      }
      const result = injectWaitBootstrap(entry);
      if (result.status === 'error') {
        void vscode.window.showErrorMessage(`开启等待连接模式失败: ${result.message}`);
        return;
      }
      await vscode.workspace
        .getConfiguration('kbengine')
        .update('debug.waitAtStartup', true, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(
        `等待连接模式已开:${result.message}(组件启动将停住,直到 VS Code 附加对应 debugpy attach 配置)`
      );
    }
  );
  context.subscriptions.push(waitAtStartupOnCommand);
  const waitAtStartupOffCommand = vscode.commands.registerCommand(
    'kbengine.debug.waitAtStartup.off',
    async () => {
      await vscode.workspace
        .getConfiguration('kbengine')
        .update('debug.waitAtStartup', false, vscode.ConfigurationTarget.Global);
      const assetsRoot = serverManager.getConfigPath();
      const entry = assetsRoot ? findEngineEntryScript(assetsRoot) : null;
      const result = entry ? removeWaitBootstrap(entry) : null;
      if (result && result.status === 'error') {
        void vscode.window.showErrorMessage(`移除等待引导块失败: ${result.message}(设置已关,引导块不再生效)`);
        return;
      }
      void vscode.window.showInformationMessage(
        `等待连接模式已关${result ? `:${result.message}` : '(入口脚本未定位,引导块若在可手动移除)'}`
      );
    }
  );
  context.subscriptions.push(waitAtStartupOffCommand);
  const createDebugConfigCommand = vscode.commands.registerCommand(
    'kbengine.debug.createConfig',
    async () => {
      await debugConfigManager.createExampleConfig();
    }
  );
  context.subscriptions.push(createDebugConfigCommand);

  const startDebuggingCommand = vscode.commands.registerCommand(
    'kbengine.debug.start',
    async (target) => {
      const component = resolveServerComponent(target);
      if (component) {
        await debugConfigManager.startDebugging(component.name);
      } else {
        const selection = await pickServerComponent('选择要调试的组件');
        if (selection) {
          await debugConfigManager.startDebugging(selection.name);
        }
      }
    }
  );
  context.subscriptions.push(startDebuggingCommand);

  const attachToComponentCommand = vscode.commands.registerCommand(
    'kbengine.debug.attach',
    async (target) => {
      const component = resolveServerComponent(target);
      const componentName = component?.name ??
        (await pickServerComponent('选择要附加的组件'))?.name;
      if (!componentName) {
        return;
      }
      // IDE-UX-008: with several same-named instances running, the attach
      // entry must use the identity of the instance the user picks — the
      // chosen PID goes straight into the attach config so breakpoints hit
      // only that instance's embedded Python. A single (or zero) registered
      // instance keeps the old behavior (plain component attach, OS picker).
      const instances = serverManager.getComponentInstances(componentName);
      let identity: { preferredPid?: number; instanceLabel?: string } = {};
      if (instances.length > 1) {
        const picks = instances.map(instance => ({
          label: instance.targetId === DEFAULT_TARGET_ID
            ? componentName
            : `${componentName}#${instance.targetId}`,
          description: `PID ${instance.pid} · ${formatInstanceScopeLabel(instance.scopeId)}`,
          instance,
        }));
        const chosen = await vscode.window.showQuickPick(picks, {
          placeHolder: `${componentName}: 选择要附加的运行实例`,
        });
        if (!chosen) {
          return;
        }
        identity = {
          preferredPid: chosen.instance.pid,
          instanceLabel: chosen.label,
        };
      }
      await debugConfigManager.attachToComponent(componentName, identity);
    }
  );
  context.subscriptions.push(attachToComponentCommand);

  // Remote attach (batch 112 user order: configured server IP array, clicking remote pops a target selection)
  const attachRemoteCommand = vscode.commands.registerCommand(
    'kbengine.debug.attachRemote',
    async () => {
      await debugConfigManager.attachRemote();
    }
  );
  context.subscriptions.push(attachRemoteCommand);

  // IDE-PDBG-001: clear the remembered attach mode (port/process attach) - the next attach reselects
  const resetAttachModeCommand = vscode.commands.registerCommand(
    'kbengine.debug.resetAttachMode',
    async () => {
      await context.workspaceState.update(DEBUG_ATTACH_MODE_STATE_KEY, undefined);
      vscode.window.showInformationMessage('已清除附加模式选择:下次附加时会重新询问');
    }
  );
  context.subscriptions.push(resetAttachModeCommand);

  // IDE-PDBG-003: the py-spy profiling entry after the serverControl tree debug icon
  // ($(pulse)); dumps the target component process's Python call stack to the output channel, process selection
  // reuses the existing selector (component name on top); if not installed, one-click install per the selected interpreter pip, install failure
  // honestly pops the reason, no retry storm; dump failure appends the ptrace permission guidance to the reason.
  const pyspyChannel = vscode.window.createOutputChannel('KBEngine py-spy');
  context.subscriptions.push(pyspyChannel);
  const pyspyDumpCommand = vscode.commands.registerCommand(
    'kbengine.debug.pyspyDump',
    async (target: unknown) => {
      const fromTree = resolveServerComponent(target);
      const component = fromTree ?? (await pickServerComponent('选择要性能分析的组件'));
      if (!component) {
        return; // Tree node invalid and selector cancelled: no spin
      }
      // IDE-PDBG-004: a component connection declared remote -> py-spy probe/install/dump all go
      // via the ssh prefix (remote python3 installs packages); the process list and selection align with the local criteria (PDBG-005)
      const connection = debugConfigManager.getConnectionFor(component.name);
      const isRemote = connection !== 'local';
      const runner = isRemote
        ? (command: string, args: string[], timeoutMs: number) => {
            // target declaration illegal (leading '-'/control chars, the ssh injection defense) treated as a one-shot failed command
            // accounting: the SpawnRunner contract does not throw, exceptions go to stderr/exitCode=null
            try {
              return defaultSpawnRunner(
                'ssh',
                buildSshExecArgs(connection.ssh, [command, ...args]),
                timeoutMs
              );
            } catch (error) {
              return Promise.resolve({ stdout: '', stderr: String(error), exitCode: null });
            }
          }
        : defaultSpawnRunner;
      const hostPrefix = isRemote ? `[${connection.ssh.host}] ` : '';
      const uiFace = {
        warn: (message: string, ...actions: string[]) =>
          vscode.window.showWarningMessage(`${hostPrefix}${message}`, ...actions),
        info: (message: string) => vscode.window.showInformationMessage(`${hostPrefix}${message}`),
        error: (message: string) => vscode.window.showErrorMessage(`${hostPrefix}${message}`)
      };
      // IDE-PDBG-006: locate the py-spy entry beside the local-chain interpreter (venv bin/~/.local/bin),
      // probe and dump are the same command, once installed into the interpreter environment it is no longer misjudged as not-installed by PATH; the remote keeps
      // the ssh bare-command convention
      const localResolution = isRemote
        ? null
        : resolveProfileInterpreter(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
      const ready = await ensurePyspyReady(runner, uiFace, isRemote
        ? () => ({ interpreterPath: 'python3', interpreterSource: 'path' })
        : () => localResolution ?? { interpreterPath: '', interpreterSource: 'setting' });
      if (!ready) {
        return; // Not installed and not successfully installed/user cancelled: do not run further
      }
      let pid: number | undefined;
      if (isRemote) {
        // IDE-PDBG-005: the remote process list via ssh ps, selector criteria the same as local
        // (shares buildProcessPickItems); list unavailable is honestly reported, no local fallback
        pid = await pickRemoteProcessId(component.name, connection.ssh.host, {
          listRemote: () => listRemoteProcesses(connection.ssh),
          showQuickPick: (items, options) => vscode.window.showQuickPick(items, options),
          showErrorMessage: message => vscode.window.showErrorMessage(`${hostPrefix}${message}`)
        });
      } else {
        pid = await debugConfigManager.pickProcessId(component.name);
      }
      if (pid === undefined || !Number.isFinite(pid) || pid <= 0) {
        return; // Cancel/empty list: pickProcessId or the input box already explained itself
      }
      pyspyChannel.appendLine(
        `\n===== py-spy dump ${component.name}${isRemote ? ` @${connection.ssh.host}` : ''} pid=${pid} ${new Date().toISOString()} =====`
      );
      pyspyChannel.show(true);
      const dump = await runPyspyDump(runner, pid, localResolution && resolvePyspyCommand(localResolution.interpreterPath));
      pyspyChannel.appendLine(dump.output);
      if (!dump.ok) {
        vscode.window.showErrorMessage(`py-spy dump 失败(pid=${pid}),详情见「KBEngine py-spy」输出通道`);
      }
    }
  );
  context.subscriptions.push(pyspyDumpCommand);

  // IDE-PYSPY-001: py-spy flamegraph capture (record --format flamegraph). Foolproof
  // default parameters (10s window, 100/s sampling, non-blocking) one-click capture; scheduled/periodic capture via two
  // input prompts (capture X times every N seconds). record lands an SVG on disk, after a successful capture it opens in the editor
  // (rendered by VS Code's native image preview, no extra render surface); per-capture results go to the same output channel.
  // This batch is local-only: remote record file output needs scp transfer back, first honestly prompt to use dump for the stack.
  const pyspyFlamegraphCommand = vscode.commands.registerCommand(
    'kbengine.debug.pyspyFlamegraph',
    async (target: unknown) => {
      const fromTree = resolveServerComponent(target);
      const component = fromTree ?? (await pickServerComponent('选择要采集火焰图的组件'));
      if (!component) {
        return;
      }
      const connection = debugConfigManager.getConnectionFor(component.name);
      if (connection !== 'local') {
        vscode.window.showWarningMessage(
          '火焰图 record 暂仅支持本地组件(远端文件需回传);远端组件先用 py-spy dump 拿调用栈'
        );
        return;
      }
      const runner = defaultSpawnRunner;
      const uiFace = {
        warn: (message: string, ...actions: string[]) =>
          vscode.window.showWarningMessage(message, ...actions),
        info: (message: string) => vscode.window.showInformationMessage(message),
        error: (message: string) => vscode.window.showErrorMessage(message)
      };
      const resolution =
        resolveProfileInterpreter(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
      const ready = await ensurePyspyReady(
        runner,
        uiFace,
        () => resolution ?? { interpreterPath: '', interpreterSource: 'setting' }
      );
      if (!ready) {
        return;
      }
      const pid = await debugConfigManager.pickProcessId(component.name);
      if (pid === undefined || !Number.isFinite(pid) || pid <= 0) {
        return;
      }
      // Capture config: defaults are the foolproof criteria (1 time / every 5 seconds); non-integer/out-of-range input is rejected
      const countRaw = await vscode.window.showInputBox({
        prompt: '采集次数 X(每 N 秒采一次,共 X 次)',
        value: '1',
        validateInput: text => (/^[1-9][0-9]*$/.test(text) ? null : '请输入正整数(如 1)')
      });
      if (countRaw === undefined) {
        return;
      }
      const intervalRaw = await vscode.window.showInputBox({
        prompt: '采集间隔秒 N(相邻两次采集之间的秒数)',
        value: '5',
        validateInput: text => (/^[1-9][0-9]*$/.test(text) ? null : '请输入正整数秒(如 5)')
      });
      if (intervalRaw === undefined) {
        return;
      }
      const outDir = path.join(os.tmpdir(), 'kode-pyspy-flamegraphs');
      try {
        fs.mkdirSync(outDir, { recursive: true });
      } catch (error) {
        vscode.window.showErrorMessage(`创建输出目录失败: ${String(error)}`);
        return;
      }
      pyspyChannel.appendLine(
        `\n===== py-spy flamegraph ${component.name} pid=${pid} ×${countRaw} 次/${intervalRaw}s ${new Date().toISOString()} =====`
      );
      pyspyChannel.show(true);
      const runs = await runPyspySchedule(
        runner,
        pid,
        {
          count: Number(countRaw),
          intervalSec: Number(intervalRaw),
          outDir,
          durationSec: PYSPY_RECORD_DEFAULTS.durationSec,
          rateHz: PYSPY_RECORD_DEFAULTS.rateHz,
          format: PYSPY_RECORD_DEFAULTS.format,
          nonblocking: PYSPY_RECORD_DEFAULTS.nonblocking
        },
        resolution && resolvePyspyCommand(resolution.interpreterPath)
      );
      for (const run of runs) {
        pyspyChannel.appendLine(
          run.ok
            ? `第 ${run.index + 1} 次: ${run.file}`
            : `第 ${run.index + 1} 次: 采集失败(已中止后续采集)——${run.output}`
        );
        if (run.ok) {
          void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(run.file));
        }
      }
      const succeeded = runs.filter(run => run.ok).length;
      if (succeeded === 0) {
        vscode.window.showErrorMessage('py-spy 火焰图采集失败,详情见「KBEngine py-spy」输出通道');
      } else {
        pyspyChannel.appendLine(`共 ${succeeded}/${runs.length} 次采集成功,SVG 已在编辑器打开`);
      }
    }
  );
  context.subscriptions.push(pyspyFlamegraphCommand);
  // Create the status bar item
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'workbench.view.extension.kbengine-explorer';
  context.subscriptions.push(statusBarItem);

  // Update the status bar
  function updateStatusBar(manager: KBEngineServerManager) {
    // IDE-UX-003: count by actual readiness — registered instances whose probe
    // has not passed (still Starting) must not count as Running
    const runningCount = countReadyRunning(manager.getRunningServers().values());
    const totalCount = SERVER_COMPONENTS.length;

    if (runningCount > 0) {
      statusBarItem.text = `$(server) KBEngine: ${runningCount}/${totalCount} Running`;
      if (manager.isDevelopmentLoginPending()) {
        statusBarItem.text += ` · ${l10nText('Checking login readiness')}`;
      } else if (manager.isDevelopmentLoginReady()) {
        statusBarItem.text += ` · ${l10nText('Login ready')}`;
      }
      statusBarItem.show();
    } else {
      statusBarItem.hide();
    }
  }

  // Update the status bar at startup
  updateStatusBar(serverManager);

  return {
    serverManager,
    telnetService,
    telnetWebView,
    debugConfigManager
  };
}
