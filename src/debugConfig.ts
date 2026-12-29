import * as path from 'path';
import * as child_process from 'child_process';
import * as vscode from 'vscode';
import { DEBUGPY_PORT_TABLE, debugpyPortFor } from './autoDebugpy';
import {
  DEBUG_ATTACH_TIMEOUT_DEFAULT_MS,
  attachWithDeadline,
  type AttachGuardOutcome
} from './backend/debugAttachGuard';
import { parseDebugConfigText, resolveManagerWorkspaceRoot } from './backend/debugConfigBootstrap';
import { MANAGED_DIR_DEFAULT, MANAGED_DIR_SETTING_KEY, resolveManagedDirName } from './backend/managedDir';
import { confineAbsolutePath } from './backend/pathConfine';
import {
  DEBUGPY_PORT_PROBE_TIMEOUT_MS,
  PORT_NEXT_STEP_ACTION_LIST,
  PORT_NEXT_STEP_ACTIONS,
  buildAfterInstallStillClosedMessage,
  buildListenManualGuide,
  buildManualInstallGuide,
  buildPortClosedGuidance,
  buildPortNextStepMessage,
  defaultDebugpyInstallRunner,
  defaultTcpConnect,
  portClosedReasonText,
  type DebugpyInstallRunner,
  type TcpConnectFn,
  type TcpProbeResult
} from './backend/debugpyPortProbe';
import {
  checkInterpreterDebugpy,
  debugpyPreflightDeps,
  type DebugpyPreflightStatus
} from './backend/debugpyPreflight';
import { pythonTargetDeps, resolvePythonTarget } from './backend/pythonTarget';
import { openSshTunnel, resolveComponentConnection, type ServerConnection } from './backend/remoteConnection';
import type { SshHostEntry } from './backend/sshConfig';
import {
  DEFAULT_DEBUGPY_PORT,
  buildPortLaunchEntry,
  buildProcessPickItems,
  dropSupersededPortEntries,
  isKbengineGeneratedEntry,
  makeProcessLister,
  mergePortLaunchEntry,
  nextAttachAttemptId,
  pidFromPick,
  portLaunchEntryName,
  readRemoteTargets,
  remoteTargetPathMappings,
  withGeneratedMarker
} from './debugConfigLaunch';

export interface ComponentDebugConfig {
  telnetHost?: string;
  telnetPort?: number;
  telnetPassword?: string;
  telnetDefaultLayer?: string;
  telnetEnableCommands?: string[];
  /**
   * IDE-PDBG-001: the debugpy listen port of this component (port mode). If configured (>0),
   * attach connects directly to debugpyHost:debugpyPort and no longer pops the process picker; if unconfigured
   * (default/0) = go through mode selection (first time) or the remembered mode. The engine Python process has no built-in
   * debugpy listener — you must embed debugpy.listen(port) in the code or enable it via the injection surface;
   * see the "Debugging" section of the docs.
   */
  debugpyHost?: string;
  debugpyPort?: number;
  /**
   * IDE-PDBG-004: connection declaration — where this component's debug/py-spy runs. 'local'/
   * default = run locally; an ssh host alias makes it run remotely (commands prefixed with ssh,
   * port mode attaches via a -L tunnel connect). The alias need not be in ~/.ssh/config
   * (absent means connect by bare hostname); jump chains follow the config's ProxyJump.
   */
  sshHost?: string;
  pathMappings?: Array<{
    localRoot: string;
    remoteRoot: string;
  }>;
}

/** Attach mode (IDE-PDBG-001): port mode connects directly / process attach mode by PID */
export type DebugAttachMode = 'debugpy-port' | 'process-attach';

/** Mode selection memory key (workspaceState): remembered after first pick; "Clear" asks again */
export const DEBUG_ATTACH_MODE_STATE_KEY = 'kbengine.debug.attachMode.v1';

export interface KBEngineDebugConfig {
  defaultTelnetHost?: string;
  defaultTelnetPort?: number;
  /** IDE-PDBG-004: global connection declaration (component-level sshHost overrides it; 'local'/default = local) */
  defaultSshHost?: string;
  components: { [componentName: string]: ComponentDebugConfig };
}

export interface DebugConfigFile {
  version: string;
  debug: KBEngineDebugConfig;
}

/** Component default list: component name + telnet port (since batch 143 the scaffold comment example reuses this source of truth) */
export const SOURCE_DEFAULT_COMPONENTS: Array<{
  name: string;
  telnetPort: number;
}> = [
  { name: 'loginapp', telnetPort: 31000 },
  { name: 'dbmgr', telnetPort: 32000 },
  { name: 'interfaces', telnetPort: 33000 },
  { name: 'logger', telnetPort: 34000 },
  { name: 'baseapp', telnetPort: 40000 },
  { name: 'cellapp', telnetPort: 50000 },
  { name: 'bots', telnetPort: 51000 }
];

/** Process list entry (batch 112 user order: attach filters by process name, not just a bare PID list) */
export interface ProcessEntry {
  pid: number;
  name: string;
}

/** Run the process list command and return stdout (injected for testing, does not really run ps/tasklist);
 * RUST-001: promise-returning surface; default implementation uses async execFile, no longer blocking the host with execSync */
export type ProcessCommandRunner = (command: string) => string | Promise<string>;

export class DebugConfigManager {
  private config: KBEngineDebugConfig;
  private configWatcher: vscode.FileSystemWatcher | null = null;
  private _onDidChangeConfig = new vscode.EventEmitter<void>();
  readonly onDidChangeConfig = this._onDidChangeConfig.event;
  /**
   * IDE-AUD-001: session tracking subscription not yet settled (timeout/cancel returned but start still pending).
   * Such subscriptions must live until start settles to capture late session handles; a start that never settles is
   * released by the manager dispose fallback, preventing subscription leaks.
   */
  private readonly pendingAttachTrackers = new Set<{ dispose(): void }>();

  /**
   * IDE-AUD-003: tunnel teardown handler that survives a successful attach. The tunnel closes when its own session terminates,
   * closes immediately on failure/cancel; when the session start event is late or unattributed the tunnel lives until manager dispose
   * as a fallback — never leave a background ssh behind.
   */
  private readonly tunnelTeardowns = new Set<() => void>();

  constructor(
    private context: vscode.ExtensionContext,
    private readonly deps: {
      listProcesses?: () => ProcessEntry[] | Promise<ProcessEntry[]>;
      /** IDE-PDBG-002: port probe injection surface (default real net.connect) */
      probeTcpPort?: TcpConnectFn;
      /** IDE-PDBG-002: local debugpy preflight injection surface (default existing debugpyPreflight chain) */
      checkDebugpy?: () => Promise<DebugpyPreflightStatus>;
      /** IDE-PDBG-002: one-click install injection surface (default `<interpreter> -m pip <preflight installSpec>`,
       * exact version comes from the engine target policy, no more blind -U) */
      installDebugpy?: DebugpyInstallRunner;
      /** IDE-PDBG-004: ssh host table (connection declaration looks up params by alias; default empty table = connect by bare hostname) */
      listSshHosts?: () => SshHostEntry[];
      /** IDE-PDBG-004: server selected in the view (dispatch layer when debug.json does not declare one) */
      selectedServer?: () => string;
      /** IDE-PDBG-004: tunnel process injection surface (default real spawn ssh -N -L) */
      spawnTunnel?: (args: string[]) => { onExit(cb: () => void): void; kill(): void };
      /**
       * RUST-065: effective working directory injection surface (default goes through the existing chain: KBENGINE_WORKSPACE >
       * file workspaceRoot > first workspace root). In multi-root workspaces read/write/watch/preflight
       * uniformly get the root via currentWorkspaceRoot, no longer scattered "first workspace root" hardcoding.
       */
      resolveWorkspaceRoot?: () => string | null;
      /**
       * Port mode next step (dead-end fix): one-click start of the debugpy listener — the assembly layer syncs
       * debugpy into the asset tree and sends `debugpy.listen` over the component's telnet; the receipt is truthful
       * (ok=false with a reason). Default (not wired) = the one-click action degrades to a start-listener guide,
       * never pretending it can start.
       */
      startDebugpyListener?: (
        componentName: string,
        port: number
      ) => Promise<{ ok: boolean; detail: string }>;
    } = {}
  ) {
    this.config = this.getDefaultConfig();
    this.loadConfig();
    this.watchConfig();
  }

  private getDefaultConfig(): KBEngineDebugConfig {
    const workspaceFolder = this.currentWorkspaceRoot() ?? '';
    const defaultPathMappings = [{
      localRoot: workspaceFolder,
      remoteRoot: workspaceFolder
    }];
    const components = Object.fromEntries(
      SOURCE_DEFAULT_COMPONENTS.map(({ name, telnetPort }) => [
        name,
        {
          telnetHost: '127.0.0.1',
          telnetPort,
          // KR-AUD-41: the default surface carries no password — the hardcoded pwd123456 fallback is abolished; a missing one is
          // explicitly prompted to the user by startDebugging to fill in themselves
          telnetDefaultLayer: 'python',
          telnetEnableCommands: [],
          pathMappings: ['baseapp', 'cellapp', 'interfaces', 'bots', 'loginapp', 'dbmgr'].includes(name)
            ? defaultPathMappings
            : undefined
        }
      ])
    );

    return {
      defaultTelnetHost: '127.0.0.1',
      defaultTelnetPort: 0,
      components
    };
  }

  private async loadConfig(): Promise<void> {
    // RUST-065: the effective root is decided via the existing chain (env > file workspaceRoot > first workspace root),
    // the path carries the managed dir name (kbengine.managedDir); the root may lie outside the workspace (vscode.workspace.fs is not root-bound).
    const root = this.currentWorkspaceRoot();
    if (root === null || root === '') {
      return;
    }

    // Audit 2026-12-27: confined join — never read a debug.json outside the root.
    const configPath = this.debugConfigUriFor(root);
    if (configPath === null) {
      return;
    }

    try {
      const configData = await vscode.workspace.fs.readFile(configPath);
      // batch 143: scaffold is written as JSONC (with comments); config reads uniformly strip comments then parse
      const configFile = parseDebugConfigText(Buffer.from(configData).toString('utf8')) as DebugConfigFile | null;
      if (configFile === null) {
        return;
      }
      this.config = {
        ...this.config,
        ...configFile.debug
      };
      this._onDidChangeConfig.fire();
    } catch {
      this.config = this.getDefaultConfig();
    }
  }

  private watchConfig(): void {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
      return;
    }

    // RUST-065: watch the debug.json of every workspace root (under multi-root any root's config change
    // triggers reload; the effective root is decided by currentWorkspaceRoot, the watch surface wider than the decision surface — inter-root
    // migration also triggers reload). When the effective root is outside the workspace (KBENGINE_WORKSPACE points there) watch it too.
    const dirName = this.managedDirName();
    const roots = new Map<string, vscode.Uri>(
      folders.map(folder => [folder.uri.toString(), folder.uri])
    );
    const resolvedRoot = this.currentWorkspaceRoot();
    if (resolvedRoot !== null && resolvedRoot !== '') {
      const rootUri = vscode.Uri.file(resolvedRoot);
      roots.set(rootUri.toString(), rootUri);
    }

    for (const rootUri of roots.values()) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(rootUri, `${dirName}/debug.json`)
      );
      watcher.onDidChange(() => {
        this.loadConfig();
        vscode.window.showInformationMessage('KBEngine 调试配置已更新');
      });
      watcher.onDidCreate(() => {
        this.loadConfig();
        vscode.window.showInformationMessage('KBEngine 调试配置已创建');
      });
      watcher.onDidDelete(() => {
        this.loadConfig();
        vscode.window.showWarningMessage('KBEngine 调试配置已删除，已恢复默认配置');
      });
      this.context.subscriptions.push(watcher);
      this.configWatcher = watcher;
    }
  }

  /**
   * RUST-065: current effective working directory (KBENGINE_WORKSPACE > file workspaceRoot >
   * first workspace root, the same chain as activation-time ensureDebugConfig); returns null with no workspace.
   * Injection surface for test replacement; default goes through the bootstrap sync chain (real fs reads folder[0]'s
   * debug.json for workspaceRoot).
   */
  private currentWorkspaceRoot(): string | null {
    if (this.deps.resolveWorkspaceRoot) {
      return this.deps.resolveWorkspaceRoot();
    }
    return resolveManagerWorkspaceRoot(
      (vscode.workspace.workspaceFolders ?? []).map(folder => ({
        name: folder.name,
        fsPath: folder.uri.fsPath
      })),
      this.managedDirName()
    )?.root ?? null;
  }

  /** Managed dir name (effective value of kbengine.managedDir; default .kbengine, same chain as the stub export) */
  private managedDirName(): string {
    const resolved = resolveManagedDirName(
      vscode.workspace.getConfiguration('kbengine').get(MANAGED_DIR_SETTING_KEY, MANAGED_DIR_DEFAULT)
    );
    // Audit 2026-12-27 (out-of-bounds write): `vscode.Uri.joinPath(root, dirName, 'debug.json')`
    // follows this name. resolveManagedDirName now rejects `..`/absolute/drive
    // forms and falls back to `.kbengine`, so the Uri join can no longer walk
    // out of the workspace — the rejection is surfaced once per read here.
    if (resolved.rejected === true) {
      console.warn(
        `[kbengine] managedDir 配置值已拒绝并回退默认 ${resolved.name}: ${resolved.rejectedRaw ?? ''}(不得含 .. / 绝对路径 / 盘符 / UNC)`
      );
    }
    return resolved.name;
  }

  /**
   * Confined `<root>/<managedDir>/debug.json` path (audit 2026-12-27): returns
   * null when the join would leave the root. Callers must skip the operation
   * rather than read/write outside the workspace.
   */
  private debugConfigUriFor(root: string): vscode.Uri | null {
    const rootUri = vscode.Uri.file(root);
    const dirName = this.managedDirName();
    const dirUri = vscode.Uri.joinPath(rootUri, dirName);
    const configUri = vscode.Uri.joinPath(dirUri, 'debug.json');
    const confined = confineAbsolutePath(root, configUri.fsPath);
    return confined === null ? null : vscode.Uri.file(confined);
  }

  /**
   * Confined `<root>/.vscode/launch.json` (audit 2026-12-27). The *effective* root may legitimately
   * live outside the open workspace folders — RUST-065 (`KBENGINE_WORKSPACE` / the config file's
   * `workspaceRoot` / an injected resolver) is user intent and the existing tests lock that the
   * write lands there. What must never happen is a *segment* walking back out of that root, so the
   * joined path is confined to `root` itself and a null result means "do not touch disk".
   */
  private launchJsonUriFor(root: string): vscode.Uri | null {
    const rootUri = vscode.Uri.file(root);
    const launchJsonPath = vscode.Uri.joinPath(rootUri, '.vscode', 'launch.json');
    const confined = confineAbsolutePath(root, launchJsonPath.fsPath);
    return confined === null ? null : vscode.Uri.file(confined);
  }

  getComponentConfig(componentName: string): ComponentDebugConfig {
    const userConfig = this.config.components[componentName];
    const workspaceFolder = this.currentWorkspaceRoot() ?? '';

    return {
      telnetHost: userConfig?.telnetHost || this.config.defaultTelnetHost,
      telnetPort: userConfig?.telnetPort || this.config.defaultTelnetPort,
      // KR-AUD-41: no default password fallback — give what the user configured; unconfigured/explicit empty is honestly undefined,
      // explicitly prompted by startDebugging, no longer fabricating pwd123456
      telnetPassword: userConfig?.telnetPassword,
      telnetDefaultLayer: userConfig?.telnetDefaultLayer || 'python',
      telnetEnableCommands: userConfig?.telnetEnableCommands || [],
      debugpyHost: userConfig?.debugpyHost,
      debugpyPort:
        typeof userConfig?.debugpyPort === 'number' && userConfig.debugpyPort > 0
          ? userConfig.debugpyPort
          : undefined,
      sshHost: typeof userConfig?.sshHost === 'string' && userConfig.sshHost.trim().length > 0
        ? userConfig.sshHost.trim()
        : undefined,
      pathMappings: userConfig?.pathMappings || [{
        localRoot: workspaceFolder,
        remoteRoot: workspaceFolder
      }]
    };
  }

  private getDebuggerType(): string {
    return 'debugpy';
  }

  private generateLaunchInputs(existingInputs: any[] = []): any[] {
    // batch 111 user order: process selection switches to VS Code built-in ${command:pickProcess}
    // (after debugpy resolves, pops the native process picker); the promptString manual PID input
    // kbengineProcessId input item is deprecated; when updating launch.json also clean up the old file's
    // leftover such input item.
    return existingInputs.filter(item => item.id !== 'kbengineProcessId');
  }

  /**
   * Running named instances (DBG-001): startup linkage allocated an independent port per component instance window,
   * so attach generates an entry per instance pointing at the specified instance instead of only the default port.
   */
  generateLaunchConfigurations(runningInstances: ReadonlyArray<{ component: string; targetId: string; port: number }> = []): any[] {
    const configurations: any[] = [];
    const workspaceFolder = this.currentWorkspaceRoot() ?? '';

    for (const [componentName, componentConfig] of Object.entries(this.config.components)) {
      configurations.push({
        name: `KBEngine: Python attach to ${componentName}`,
        type: this.getDebuggerType(),
        request: 'attach',
        // batch 111 user order: process selection uses the VS Code built-in process picker (${command:pickProcess})
        processId: '${command:pickProcess}',
        justMyCode: false,
        pathMappings: componentConfig.pathMappings || [{
          localRoot: workspaceFolder,
          remoteRoot: workspaceFolder
        }],
        presentation: {
          group: 'KBEngine',
          order: 1
        }
      });
    }

    // batch 112 user order: remote debug targets are written into launch.json (connect-mode attach,
    // the remote side must already have a debugpy listener). DBG-002: when the target carries a paired localRoot/remoteRoot
    // write pathMappings (half-configured/unconfigured stays omitted, no guessed mapping).
    for (const target of readRemoteTargets()) {
      configurations.push({
        name: `KBEngine: Python attach ${target.name} (remote)`,
        type: this.getDebuggerType(),
        request: 'attach',
        connect: {
          host: target.host,
          port: target.port
        },
        justMyCode: false,
        pathMappings: remoteTargetPathMappings(target),
        presentation: {
          group: 'KBEngine',
          order: 2
        }
      });
    }

    // Port mode explicitly declared (IDE-PDBG-001: debug.json's debugpyPort>0). Port mode's
    // attach takes the port from debug.json, so launch.json must have a connect entry pointing at that port
    // entry — otherwise the "attach with launch.json" guidance in F5/Debug Targets falls through. With the
    // dynamic write entry (ensurePortLaunchConfig) sharing the same name and body, idempotently merged; the default-off
    // autoDebugpy is no longer a prerequisite for port-mode entries.
    const explicitPortComponents = new Set<string>();
    for (const [componentName, componentConfig] of Object.entries(this.config.components)) {
      const explicitPort =
        typeof componentConfig.debugpyPort === 'number' && componentConfig.debugpyPort > 0
          ? componentConfig.debugpyPort
          : undefined;
      if (explicitPort === undefined) {
        continue;
      }
      explicitPortComponents.add(componentName);
      configurations.push(
        buildPortLaunchEntry(
          componentName,
          componentConfig.debugpyHost || '127.0.0.1',
          explicitPort,
          componentConfig.pathMappings,
          this.getDebuggerType()
        )
      );
    }

    // Port mode "remembered choice" (IDE-PDBG-001: for components without an explicitly declared port, the mode selection
    // applies to all components at once). Then Update launch.json must also drop one entry per such component
    // pointing at its actual port (allocation table/default 5678) — otherwise one rerun would
    // wipe out the port-mode F5 landing spot; only then do dynamic writes and full generation stop undermining each other.
    // The memory surface is minimal-usable: a minimalist assembly/double's workspaceState may lack a get surface,
    // so if it can't be fetched, treat as not remembered (don't throw)
    const memento = this.context.workspaceState;
    const rememberedPortMode =
      typeof memento?.get === 'function' &&
      memento.get<string>(DEBUG_ATTACH_MODE_STATE_KEY) === 'debugpy-port';
    if (rememberedPortMode) {
      for (const [componentName, componentConfig] of Object.entries(this.config.components)) {
        if (explicitPortComponents.has(componentName)) {
          continue; // explicit port entries already covered
        }
        explicitPortComponents.add(componentName);
        configurations.push(
          buildPortLaunchEntry(
            componentName,
            componentConfig.debugpyHost || '127.0.0.1',
            debugpyPortFor(componentName) ?? DEFAULT_DEBUGPY_PORT,
            componentConfig.pathMappings,
            this.getDebuggerType()
          )
        );
      }
    }

    // Attach on debug start (2026-10-27 ③c): when kbengine.debug.autoDebugpy is on,
    // append a debugpy connect attach config per component by the port allocation table (localRoot=
    // workspaceFolder, same mapping convention as local attach); injection is handled by startup linkage,
    // here only writes the "component→port" surface into launch.json. Default off = zero appends.
    // Components with an explicitly declared debugpyPort skip the table entry: they already have an entry pointing at their own port,
    // and two entries for the same component would fight each other (different names, different ports).
    // DBG-001 named instance surface: multiple instances of the same component each hold an independent port (startup linkage per component window
    // allocates), appending one connect attach per instance — the entry name carries
    // `component#targetId` to indicate the belonging instance; the default instance is not in this list (the table config above
    // already covers it). Same mapping convention as table entries (localRoot=workspaceFolder).
    if (vscode.workspace.getConfiguration('kbengine').get<boolean>('debug.autoDebugpy', false)) {
      for (const { component, port } of DEBUGPY_PORT_TABLE) {
        if (explicitPortComponents.has(component)) {
          continue;
        }
        configurations.push({
          name: portLaunchEntryName(component, port),
          type: this.getDebuggerType(),
          request: 'attach',
          connect: {
            host: '127.0.0.1',
            port
          },
          justMyCode: false,
          pathMappings: [{
            localRoot: workspaceFolder,
            remoteRoot: workspaceFolder
          }],
          presentation: {
            group: 'KBEngine',
            order: 3
          }
        });
      }

      for (const instance of runningInstances) {
        configurations.push({
          name: `KBEngine: Python attach to ${instance.component}#${instance.targetId} (debugpy ${instance.port})`,
          type: this.getDebuggerType(),
          request: 'attach',
          connect: {
            host: '127.0.0.1',
            port: instance.port
          },
          justMyCode: false,
          pathMappings: [{
            localRoot: workspaceFolder,
            remoteRoot: workspaceFolder
          }],
          presentation: {
            group: 'KBEngine',
            order: 4
          }
        });
      }
    }

    // KR-AUD-42: uniformly stamp a hidden management marker at the exit — all generated entries (component PID entries/
    // remote entries/port entries/named instance entries) can be recognized by updateLaunchJson via the marker,
    // and cleanup reclaims only its own output, touching no user hand-written entries.
    return configurations.map(item => withGeneratedMarker(item as Record<string, unknown>));
  }

  /**
   * launch.json read-modify-write serial gate (shared by Update launch.json and port-mode dynamic writes):
   * only one "read-modify-write" is in flight at a time; later arrivals re-read-modify-write based on the earlier one's persisted result,
   * so concurrency loses no entries; a failed task does not poison the queue (the next queues as usual).
   */
  private launchWriteChain: Promise<unknown> = Promise.resolve();

  private queueLaunchWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.launchWriteChain.then(task);
    this.launchWriteChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Read .vscode/launch.json: file absent = empty scaffold (generate as usual); empty content = empty scaffold;
   * unparseable = refuse to rewrite and give a reason — rewriting JSONC with comments loses comments, rewriting bad JSON loses
   * the entire user config; neither is ever blindly written (preserve existing user config without breaking it).
   */
  private async readLaunchConfig(
    launchJsonPath: vscode.Uri
  ): Promise<{ config: Record<string, any> } | { error: string }> {
    let text = '';
    try {
      const launchData = await vscode.workspace.fs.readFile(launchJsonPath);
      text = Buffer.from(launchData).toString('utf8');
    } catch {
      return { config: { configurations: [], inputs: [] } };
    }
    if (text.trim().length === 0) {
      return { config: { configurations: [], inputs: [] } };
    }
    try {
      return { config: JSON.parse(text) as Record<string, any> };
    } catch {
      // falls to the JSONC/bad file determination
    }
    const jsoncParsed = parseDebugConfigText(text);
    if (jsoncParsed !== null && typeof jsoncParsed === 'object') {
      return {
        error: 'launch.json 带注释(JSONC),扩展改写会丢注释,为免破坏未改写;去掉注释后重跑'
      };
    }
    return { error: 'launch.json 无法按 JSON 解析,为免破坏未改写;修好语法后重跑' };
  }

  /**
   * Port mode dynamically writes launch.json (IDE-PDBG-002 dead-end fix): drop one connect attach entry for this component's
   * `debugpyHost:debugpyPort`. Idempotent (same-name entry only updates
   * managed fields, zero write if already present), preserves user entries and hand-edited fields, and shares the same serial gate as Update launch.json.
   * Never throws: failures are honestly returned in detail (surfaced in guidance text).
   */
  async ensurePortLaunchConfig(
    componentName: string,
    host: string,
    port: number
  ): Promise<{ ok: boolean; detail: string; entryName: string }> {
    const entryName = portLaunchEntryName(componentName, port);
    const root = this.currentWorkspaceRoot();
    if (root === null || root === '') {
      return { ok: false, detail: '没有打开的工作区,未写 launch.json', entryName };
    }
    // Audit 2026-12-27 (out-of-bounds write): the effective root may sit outside the open folders
    // (RUST-065 — user intent, locked by tests), so the gate is on the joined
    // target instead: `<root>/.vscode/launch.json` must stay inside that root.
    const launchJsonPath = this.launchJsonUriFor(root);
    if (launchJsonPath === null) {
      return { ok: false, detail: `拒绝写入越界的 launch.json: ${root}`, entryName };
    }
    const workspaceUri = vscode.Uri.file(root);
    return this.queueLaunchWrite(async () => {
      const vscodeDir = vscode.Uri.joinPath(workspaceUri, '.vscode');
      try {
        await vscode.workspace.fs.createDirectory(vscodeDir);
        const read = await this.readLaunchConfig(launchJsonPath);
        if ('error' in read) {
          return { ok: false, detail: read.error, entryName };
        }
        const entry = buildPortLaunchEntry(
          componentName,
          host,
          port,
          this.getComponentConfig(componentName).pathMappings,
          this.getDebuggerType()
        );
        const cleaned = dropSupersededPortEntries(
          read.config.configurations || [],
          componentName,
          port
        );
        const merged = mergePortLaunchEntry(cleaned.configurations, entry);
        const changed = cleaned.removed > 0 || merged.changed;
        if (changed) {
          const finalConfig = {
            version: read.config.version || '0.2.0',
            configurations: merged.configurations,
            inputs: this.generateLaunchInputs(read.config.inputs || [])
          };
          await vscode.workspace.fs.writeFile(
            launchJsonPath,
            Buffer.from(JSON.stringify(finalConfig, null, 2), 'utf8')
          );
        }
        const note = cleaned.removed > 0
          ? `已写入「${entryName}」并回收 ${cleaned.removed} 条同组件旧端口条目`
          : merged.changed
            ? `已写入「${entryName}」`
            : `「${entryName}」已在位`;
        return { ok: true, detail: note, entryName };
      } catch (error) {
        return { ok: false, detail: String(error), entryName };
      }
    });
  }

  async updateLaunchJson(runningInstances: ReadonlyArray<{ component: string; targetId: string; port: number }> = []): Promise<boolean> {
    const root = this.currentWorkspaceRoot();
    if (root === null || root === '') {
      vscode.window.showErrorMessage('没有打开的工作区');
      return false;
    }

    // Audit 2026-12-27 (out-of-bounds write): same gate as writePortLaunchEntry — the joined
    // `<root>/.vscode/launch.json` must stay inside the effective root (which
    // itself may legitimately live outside the open folders, RUST-065).
    const launchJsonPath = this.launchJsonUriFor(root);
    if (launchJsonPath === null) {
      vscode.window.showErrorMessage(`拒绝写入越界的 launch.json: ${root}`);
      return false;
    }
    const workspaceUri = vscode.Uri.file(root);
    const vscodeDir = vscode.Uri.joinPath(workspaceUri, '.vscode');

    return this.queueLaunchWrite(async () => {
      try {
        await vscode.workspace.fs.createDirectory(vscodeDir);
        const read = await this.readLaunchConfig(launchJsonPath);
        if ('error' in read) {
          vscode.window.showErrorMessage(`更新 launch.json 失败: ${read.error}`);
          return false;
        }
        const existingConfig = read.config;

        const newConfigurations = this.generateLaunchConfigurations(runningInstances);
        // KR-AUD-42: generate/cleanup only trust the hidden management marker — the "KBEngine:" prefix is user-visible
        // text; user hand-written entries with the same prefix would be wrongly deleted if cleanup went by name prefix
        const kbConfigs = newConfigurations.filter(isKbengineGeneratedEntry);
        const userConfigs = (existingConfig.configurations || []).filter(
          (item: unknown) => !isKbengineGeneratedEntry(item)
        );

        const finalConfig = {
          version: existingConfig.version || '0.2.0',
          configurations: [...userConfigs, ...kbConfigs],
          inputs: this.generateLaunchInputs(existingConfig.inputs || [])
        };

        await vscode.workspace.fs.writeFile(
          launchJsonPath,
          Buffer.from(JSON.stringify(finalConfig, null, 2), 'utf8')
        );

        vscode.window.showInformationMessage('launch.json 已更新为 KBEngine Python 附加配置（telnet 开启调试后经进程选择器附加）');
        return true;
      } catch (error) {
        vscode.window.showErrorMessage(`更新 launch.json 失败: ${error}`);
        return false;
      }
    });
  }

  async createExampleConfig(): Promise<boolean> {
    const root = this.currentWorkspaceRoot();
    if (root === null || root === '') {
      vscode.window.showErrorMessage('没有打开的工作区');
      return false;
    }

    const dirName = this.managedDirName();
    // Audit 2026-12-27 (out-of-bounds write): the example config must land inside the root.
    const configUri = this.debugConfigUriFor(root);
    if (configUri === null) {
      vscode.window.showErrorMessage(
        `managedDir 配置值越界(${dirName}),拒绝在工作区外创建示例调试配置`
      );
      return false;
    }
    const kbengineDir = vscode.Uri.joinPath(configUri, '..');

    try {
      await vscode.workspace.fs.createDirectory(kbengineDir);

      const exampleConfig: DebugConfigFile = {
        version: '1.0.0',
        debug: {
          defaultTelnetHost: '127.0.0.1',
          defaultTelnetPort: 0,
          components: {
            baseapp: {
              telnetHost: '127.0.0.1',
              telnetPort: 40000,
              // KR-AUD-41: the example carries no default password — telnetPassword is left for the user to fill in
              // (neither extension nor docs embed pwd123456 anymore)
              telnetDefaultLayer: 'python',
              telnetEnableCommands: [
                '# 先连接源码默认 telnet 端口，再根据项目实际环境输入开启 Python 调试的命令',
                '# KBEngine 源码只明确提供 telnet 控制端口，不内置 debugpy 命令格式'
              ],
              pathMappings: [{
                localRoot: '${workspaceFolder}',
                remoteRoot: '${workspaceFolder}'
              }]
            },
            cellapp: {
              telnetHost: '127.0.0.1',
              telnetPort: 50000,
              telnetDefaultLayer: 'python',
              telnetEnableCommands: []
            },
            loginapp: {
              telnetHost: '127.0.0.1',
              telnetPort: 31000,
              telnetDefaultLayer: 'python',
              telnetEnableCommands: []
            }
          }
        }
      };

      const configPath = configUri;
      await vscode.workspace.fs.writeFile(
        configPath,
        Buffer.from(JSON.stringify(exampleConfig, null, 2), 'utf8')
      );

      vscode.window.showInformationMessage(`示例调试配置已创建: ${dirName}/debug.json`);
      return true;
    } catch (error) {
      vscode.window.showErrorMessage(`创建调试配置失败: ${error}`);
      return false;
    }
  }

  async startDebugging(componentName: string): Promise<boolean> {
    const config = this.getComponentConfig(componentName);
    // IDE-PDBG-001: components with a configured debugpy port attach directly in port mode — the telnet brief
    // report is a guide to enable the process-attach path and is unneeded in port mode, so stop bothering
    if (config.debugpyPort !== undefined) {
      return this.attachViaDebugpyPort(componentName);
    }
    // Unreachable (classified in batch 68): telnetEnableCommands is of the same family as password/layer below —
    // getComponentConfig is already normalized (`userConfig?.telnetEnableCommands || []`),
    // output is always a truthy array ⇒ the `|| []` fallback right arm has no trigger path. The statement and the two branch entries
    // move out of the denominator with the interval (TESTING.md denominator convention registered truthfully); real-arm behavior is
    // locked by the existing startDebugging orchestration cases.
    /* istanbul ignore start */
    const telnetLines = (config.telnetEnableCommands || []).filter(Boolean);
    /* istanbul ignore stop */
    const telnetCommand = `telnet ${config.telnetHost || '127.0.0.1'} ${config.telnetPort || 0}`;
    // KR-AUD-41: no default password fallback — missing/explicit empty yields an explicit warning + the brief honestly reports unconfigured,
    // no longer fabricating pwd123456; a configured user password keeps its semantics, still truthfully displayed
    if (!config.telnetPassword) {
      void vscode.window.showWarningMessage(
        `KBEngine ${componentName} 未配置 telnet 密码:请在 .kbengine/debug.json 的 ${componentName} 下填写 telnetPassword(扩展不带默认密码)`
      );
    }
    const telnetMeta = [
      config.telnetPassword
        ? `password: ${config.telnetPassword}`
        : 'password: 未配置（在 .kbengine/debug.json 填 telnetPassword）',
      // Unreachable (classified in batch 68): config comes from getComponentConfig, whose
      // telnetDefaultLayer already does the same normalization (`userConfig?.x || 'python'`),
      // output is always a non-empty string ⇒ the fallback right arm has no trigger path; the line moves out of the denominator (TESTING.md
      // denominator convention registered truthfully); real-arm behavior is locked by the existing startDebugging brief assertion.
      /* istanbul ignore start */
      `default layer: ${config.telnetDefaultLayer || 'python'}`
      /* istanbul ignore stop */
    ];

    const message = telnetLines.length > 0
      ? [
          `KBEngine ${componentName} 调试以 telnet 控制端口为前提，再经进程选择器做 Python 附加。`,
          telnetCommand,
          ...telnetMeta,
          ...telnetLines
        ].join('\n')
      : [
          `KBEngine ${componentName} 调试不是直接启动 Python 文件。`,
          `请先连接 telnet 控制端口确认或开启你的项目调试入口，再经进程选择器附加。`,
          telnetCommand,
          ...telnetMeta
        ].join('\n');

    const action = await vscode.window.showInformationMessage(
      message,
      { modal: true },
      '继续附加'
    );

    if (action !== '继续附加') {
      return false;
    }

    return this.attachToComponent(componentName);
  }

  /**
   * IDE-PDBG-001 attach mode resolution: components with a configured debugpyPort need no choice — port
   * mode holds directly; when unconfigured, the first time pops mode selection and remembers it (workspaceState), afterwards
   * follows the remembered mode (to reselect, run the kbengine.debug.resetAttachMode command to clear memory);
   * "clear remembered choice" in the first prompt = no attach and no memory this time. Minimalist assembly (no
   * workspaceState): ask every time, no memory.
   */
  async resolveAttachMode(componentName: string): Promise<DebugAttachMode | undefined> {
    const config = this.getComponentConfig(componentName);
    if (config.debugpyPort !== undefined) {
      return 'debugpy-port'; // configured means port mode, no asking
    }
    const memento = this.context.workspaceState;
    const remembered = memento?.get<string>(DEBUG_ATTACH_MODE_STATE_KEY);
    if (remembered === 'debugpy-port' || remembered === 'process-attach') {
      return remembered;
    }
    const picked = await vscode.window.showQuickPick(
      [
        {
          label: '$(plug) 端口模式',
          description: 'connect 到组件 debugpy 监听端口(未配置时用组件默认端口表)',
          mode: 'debugpy-port' as DebugAttachMode
        },
        {
          label: '$(search) 进程附加模式',
          description: '弹出进程选择器按 PID 附加(既有口径)',
          mode: 'process-attach' as DebugAttachMode
        },
        {
          label: '$(discard) 清除记住的选择',
          description: '本次不附加,下次再问',
          mode: 'clear' as const
        }
      ],
      {
        placeHolder: `选择 ${componentName} 的附加模式(选择后记住;引擎进程需先有 debugpy 监听——文档「调试」节)`
      }
    );
    if (!picked) {
      return undefined;
    }
    if (picked.mode === 'clear') {
      await memento?.update(DEBUG_ATTACH_MODE_STATE_KEY, undefined);
      return undefined;
    }
    await memento?.update(DEBUG_ATTACH_MODE_STATE_KEY, picked.mode);
    return picked.mode;
  }

  /**
   * Port mode attach (IDE-PDBG-001): connect to debugpyHost:debugpyPort without going through
   * the process picker; when the port is unconfigured, use the component default port table (autoDebugpy allocation table); components outside
   * the table fall to debugpy's default 5678. host defaults to 127.0.0.1.
   * IDE-PDBG-002: probe the port before connect — if reachable, attach directly with zero extra popups; if not, explain
   * the reason separately (port not open / debugpy not installed), offer one-click install when not installed, attach after install/port opens;
   * if still unreachable, enter "next step" guidance (start listener and attach / retry attach / start listener guide).
   * Dynamically write launch.json (best effort, idempotent, silent): the port-mode F5 landing spot aligns to the actual host:port on each
   * attach; failure does not block attach and is honestly surfaced in the guidance text.
   * IDE-PDBG-004: when the component connection is declared a remote host, switch to ssh -L tunnel connect attach
   * (the remote listen port is forwarded locally; the tunnel closes on session termination, see attachViaTunnel) — the tunnel port
   * is dynamic and not written to launch.json.
   */
  async attachViaDebugpyPort(componentName: string): Promise<boolean> {
    const config = this.getComponentConfig(componentName);
    const port = config.debugpyPort ?? debugpyPortFor(componentName) ?? DEFAULT_DEBUGPY_PORT;
    const host = config.debugpyHost || '127.0.0.1';
    const connection = this.getConnectionFor(componentName);
    if (connection !== 'local') {
      return this.attachViaTunnel(componentName, connection.ssh, port, config.pathMappings);
    }
    // Silently align launch.json: failure does not block attach (it still connects once the port opens; honestly surfaced in guidance text)
    await this.ensurePortLaunchConfig(componentName, host, port);
    const probe = await (this.deps.probeTcpPort ?? defaultTcpConnect)(
      host,
      port,
      DEBUGPY_PORT_PROBE_TIMEOUT_MS
    );
    if (!probe.open) {
      return this.handlePortClosed(componentName, host, port, probe);
    }
    return this.attachPortConfig(componentName, host, port, config.pathMappings);
  }

  /** Component connection declaration (IDE-PDBG-004): shared by py-spy/view and port-mode remote dispatch */
  getConnectionFor(componentName: string): ServerConnection {
    const config = this.getComponentConfig(componentName);
    return resolveComponentConnection(
      config.sshHost,
      this.config.defaultSshHost,
      this.deps.listSshHosts?.() ?? [],
      this.deps.selectedServer?.()
    );
  }

  /**
   * Remote port mode: start an ssh -N -L tunnel and connect-attach on the local end; if the tunnel cannot start
   * (jump host/host unreachable) report the error truthfully. IDE-AUD-003: tunnel liveness binds to the real debug session,
   * not torn down immediately on startDebugging's Boolean (start result ≠ session end) — after a successful
   * attach the tunnel is kept until its own session terminates (onDidTerminateDebugSession); on
   * start failure/cancel close immediately; on manager unload close as a fallback. Never leave a background ssh behind.
   */
  private async attachViaTunnel(
    componentName: string,
    entry: SshHostEntry,
    remotePort: number,
    pathMappings: ComponentDebugConfig['pathMappings']
  ): Promise<boolean> {
    const outcome = await openSshTunnel(entry, remotePort, {
      ...(this.deps.spawnTunnel ? { spawnTunnel: this.deps.spawnTunnel } : {}),
      probe: this.deps.probeTcpPort ?? defaultTcpConnect
    });
    if (!outcome.ok) {
      vscode.window.showErrorMessage(`远程附加失败:${outcome.reason}`);
      return false;
    }
    // The tunnel is torn down only once; the teardown handler is shared across session termination/failure/cancel/unload
    let ownSession: vscode.DebugSession | undefined;
    let tunnelDown = false;
    const stopTunnel = (): void => {
      if (tunnelDown) { return; }
      tunnelDown = true;
      outcome.tunnel.stop();
    };
    const releaseTunnel = (): void => {
      terminateListener.dispose();
      this.tunnelTeardowns.delete(releaseTunnel);
      stopTunnel();
    };
    // Session termination is the close time point for a successfully attached tunnel; when the session start event is late/unattributed (extreme
    // shape) releaseTunnel still registers it, unload closes it as a fallback, never tearing down a live session's tunnel.
    const terminateListener = vscode.debug.onDidTerminateDebugSession(session => {
      if (session !== ownSession) { return; }
      releaseTunnel();
    });
    this.tunnelTeardowns.add(releaseTunnel);
    try {
      const ok = await this.attachPortConfig(
        componentName,
        '127.0.0.1',
        outcome.tunnel.localPort,
        pathMappings,
        session => {
          ownSession = session;
        }
      );
      if (ok) {
        // Success: the tunnel is handed to session termination (terminateListener already subscribed)
        return true;
      }
      releaseTunnel();
      return false;
    } catch (error) {
      releaseTunnel();
      throw error;
    }
  }

  /**
   * Triage for an unreachable port (IDE-PDBG-002): local debugpy preflight → main-cause framing → install/guidance;
   * installed but still not open, or no install action can be given at all (preflight ready/interpreter missing) — neither is
   * a dead end anymore; both funnel into "next step" guidance (guideNextSteps).
   */
  private async handlePortClosed(
    componentName: string,
    host: string,
    port: number,
    probe: TcpProbeResult
  ): Promise<boolean> {
    // The default preflight surface is bound before handing to the ?? expression: a detached method reference loses this (the real
    // interpreter probe's fallback path must still get context)
    const preflight = await (this.deps.checkDebugpy ?? this.defaultCheckDebugpy.bind(this))();
    const guidance = buildPortClosedGuidance(probe, preflight);
    if (guidance.installAction === undefined || preflight.interpreterPath === null) {
      return this.guideNextSteps(componentName, host, port, guidance.message);
    }
    const pick = await vscode.window.showWarningMessage(
      guidance.message,
      guidance.installAction,
      '手动安装指引'
    );
    if (pick === guidance.installAction) {
      // Install args take the preflight's exact spec (DBG-COMPAT-02: the target policy gives ==pin /
      // >=floor, no more blind -U installing the latest; when guidance.installAction is non-empty the spec must exist)
      const install = await (this.deps.installDebugpy ?? defaultDebugpyInstallRunner)(
        preflight.interpreterPath,
        preflight.installSpec ?? ['install', 'debugpy']
      );
      if (!install.ok) {
        // Install failure reports truthfully; no fake success, no retry bombing
        vscode.window.showErrorMessage(`debugpy 安装失败: ${install.detail}`);
        return false;
      }
      const reprobe = await (this.deps.probeTcpPort ?? defaultTcpConnect)(
        host,
        port,
        DEBUGPY_PORT_PROBE_TIMEOUT_MS
      );
      if (!reprobe.open) {
        // Installed but still not open: do not abort, continue to next step (start listener / retry / guidance) — this is exactly
        // the "clicked install, no next step" dead-end mouth; add the controls
        return this.guideNextSteps(
          componentName,
          host,
          port,
          buildAfterInstallStillClosedMessage(host, port)
        );
      }
      return this.attachPortConfig(componentName, host, port, this.getComponentConfig(componentName).pathMappings);
    }
    if (pick === '手动安装指引') {
      vscode.window.showInformationMessage(
        buildManualInstallGuide(
          preflight.interpreterPath,
          preflight.installSpec === null
            ? null
            : `${preflight.interpreterPath} -m pip ${preflight.installSpec.join(' ')}`,
          port
        )
      );
    }
    return false;
  }

  /**
   * Port mode "next step" guidance (the main surface of the dead-end fix): when the port still does not open after triage/install,
   * three controls — start listener and attach / retry attach / start listener guide, plus a note on the dynamically written
   * launch.json. Each action closes truthfully:
   * - start listener and attach: the assembly layer syncs debugpy into the asset tree and sends listen via telnet; on success
   *   re-probe the port and attach if reachable; on failure report truthfully, no fake success (degrades to guidance when unwired);
   * - retry attach: re-probe directly, attach if reachable, otherwise run another round with the latest reason (user clicks each time,
   *   no spinning);
   * - start listener guide: three ready paths + copyable commands, stop after viewing.
   * Canceling the popup = stop here for this time, return false.
   */
  private async guideNextSteps(
    componentName: string,
    host: string,
    port: number,
    baseMessage: string
  ): Promise<boolean> {
    const launchState = await this.ensurePortLaunchConfig(componentName, host, port);
    const launchNote = launchState.ok
      ? `launch.json 已写入/更新「${launchState.entryName}」(Run and Debug 里可 F5 附加)`
      : `launch.json 未更新:${launchState.detail}(可手动跑 kbengine.debug.updateLaunchJson)`;
    let message = buildPortNextStepMessage(baseMessage, launchNote);
    for (;;) {
      const pick = await vscode.window.showWarningMessage(
        message,
        ...PORT_NEXT_STEP_ACTION_LIST
      );
      if (pick === PORT_NEXT_STEP_ACTIONS.listenGuide) {
        vscode.window.showInformationMessage(buildListenManualGuide(port));
        return false;
      }
      if (pick === PORT_NEXT_STEP_ACTIONS.startListen) {
        const outcome = await this.startDebugpyListen(componentName, port);
        if (!outcome.ok) {
          vscode.window.showErrorMessage(`起 debugpy 监听失败:${outcome.detail}`);
          return false;
        }
      } else if (pick !== PORT_NEXT_STEP_ACTIONS.retry) {
        return false; // Popup closed/clicked elsewhere: stop here for this time
      }
      const reprobe = await (this.deps.probeTcpPort ?? defaultTcpConnect)(
        host,
        port,
        DEBUGPY_PORT_PROBE_TIMEOUT_MS
      );
      if (reprobe.open) {
        return this.attachPortConfig(
          componentName,
          host,
          port,
          this.getComponentConfig(componentName).pathMappings
        );
      }
      // listen sent/re-probe still unreachable: give the latest reason truthfully, offer another round of controls (no fake success)
      message = buildPortNextStepMessage(
        `debugpy 端口仍未开(${portClosedReasonText(reprobe)})`,
        launchNote
      );
    }
  }

  /**
   * One-click start listener: the assembly-layer injection surface (startDebugpyListener) syncs debugpy into the asset tree and
   * sends `debugpy.listen` via the component's telnet, with visible progress notification; unwired = do not pretend it can start,
   * return ok=false so the caller gives guidance.
   */
  private async startDebugpyListen(
    componentName: string,
    port: number
  ): Promise<{ ok: boolean; detail: string }> {
    const start = this.deps.startDebugpyListener;
    if (!start) {
      return { ok: false, detail: '本会话未接入 telnet 起监听面——按起监听指引手动处理' };
    }
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `起 debugpy 监听 ${componentName} 127.0.0.1:${port}`,
        cancellable: false
      },
      () => start(componentName, port)
    );
  }

  /** Local debugpy preflight default surface: PRJ-004 interpreter resolution chain + real spawn version probe;
   * compatibility is decided by the engine target policy (DBG-COMPAT-03: settings/engine binary resolve the target,
   * no longer judging all projects by a global constant) */
  private async defaultCheckDebugpy(): Promise<DebugpyPreflightStatus> {
    // RUST-065: the preflight target root uses the same effective-root chain as debug.json/launch.json
    const workspaceRoot = this.currentWorkspaceRoot() ?? undefined;
    // context may be absent (probes/test assemblies are not built via context) — when absent, target resolution
    // uses the no-workspaceState production assembly (the active profile chain works as usual)
    const pythonTarget = resolvePythonTarget(pythonTargetDeps(this.context?.workspaceState));
    return checkInterpreterDebugpy(debugpyPreflightDeps(workspaceRoot), pythonTarget);
  }

  /**
   * Port mode connect attach body (called after the probe passes). IDE-AUD-003: onSession reports when
   * its own session is captured (for tunnel liveness binding); remote tunnel-port attach obtains the real
   * session handle through it.
   */
  private async attachPortConfig(
    componentName: string,
    host: string,
    port: number,
    pathMappings: ComponentDebugConfig['pathMappings'],
    onSession?: (session: vscode.DebugSession) => void
  ): Promise<boolean> {
    const attachConfig: vscode.DebugConfiguration = {
      name: portLaunchEntryName(componentName, port),
      type: this.getDebuggerType(),
      request: 'attach',
      connect: { host, port },
      justMyCode: false,
      pathMappings
    };
    try {
      const outcome = await this.startAttachGuarded(`${componentName} ${host}:${port}`, attachConfig, onSession);
      return outcome.status === 'completed' && outcome.success;
    } catch (error) {
      vscode.window.showErrorMessage(`附加调试失败: ${error}`);
      return false;
    }
  }

  /** List local processes (ps/tasklist; command failure returns an empty list; the lister is injectable for testing).
   * RUST-001: async execFile replaces execSync — the host is no longer blocked during the list command;
   * the command surface is two fixed literals, split into file/args at the first space (no-quote form, deterministic). */
  private async listProcesses(): Promise<ProcessEntry[]> {
    if (this.deps.listProcesses) {
      return this.deps.listProcesses();
    }
    const lister = makeProcessLister(command =>
      new Promise<string>((resolve, reject) => {
        const separator = command.indexOf(' ');
        if (separator <= 0) {
          reject(new Error(`unexpected process command: ${command}`));
          return;
        }
        child_process.execFile(
          process.platform === 'win32' && process.env.SystemRoot
            ? path.join(process.env.SystemRoot, 'System32', 'tasklist.exe') : command.slice(0, separator),
          command.slice(separator + 1).split(' '),
          { encoding: 'utf8', timeout: 5000, windowsHide: true },
          (error, stdout) => {
            if (error) {
              reject(error);
            } else {
              resolve(stdout);
            }
          }
        );
      })
    );
    return lister();
  }

  /**
   * Process selection (batch 112 user order: not just a PID list, but filter by process name): processes matching the component name
   * (case-insensitive substring) are pinned to the top with a $(check) marker, the rest follow
   * (the extension baseline @types/vscode 1.50 lacks QuickPickItemKind separators, so grouping is shown by
   * pinning + icon); cancel/no selection returns undefined and the attach flow ends there.
   */
  async pickProcessId(componentName: string): Promise<number | undefined> {
    const processes = await this.listProcesses();
    if (processes.length === 0) {
      vscode.window.showErrorMessage('未获取到进程列表,无法附加(请确认目标机器上进程可见)');
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      buildProcessPickItems(processes, componentName),
      {
        placeHolder: `选择要附加的 ${componentName} 进程(✓ 匹配组件名的进程已置顶)`
      }
    );
    return pidFromPick(picked);
  }

  async attachToComponent(
    componentName: string,
    options?: { preferredPid?: number; instanceLabel?: string }
  ): Promise<boolean> {
    const config = this.getComponentConfig(componentName);
    // IDE-UX-008: the instance picker already resolved a concrete running
    // instance — attach by that PID directly (no mode question and no second
    // process prompt, and a component-config debugpyPort must not silently
    // redirect the user's chosen instance to port mode). The plain attach
    // entry stays the way into the port/process mode dispatch.
    if (options?.preferredPid !== undefined) {
      return this.attachByPid(componentName, config, options.preferredPid, options.instanceLabel);
    }
    // IDE-PDBG-001 attach mode dispatch: debugpy port configured → port mode direct connect; unconfigured
    // → first selection (remembered)/follow the remembered mode. An undetermined mode (cancel/clear) means no attach.
    const mode = await this.resolveAttachMode(componentName);
    if (mode === undefined) {
      return false;
    }
    if (mode === 'debugpy-port') {
      return this.attachViaDebugpyPort(componentName);
    }
    // batch 112 user order: pop the process picker before attach, processes matching the component name pinned into a group,
    // the selected PID is written directly into the attach config (cancel/empty list means no attach).
    // IDE-AUD-004: remote refusal comes before the process picker — remote components never pop the local PID list
    if (!this.ensureLocalPidAttachAllowed(componentName)) {
      return false;
    }
    const processId = await this.pickProcessId(componentName);
    if (processId === undefined) {
      return false;
    }
    return this.attachByPid(componentName, config, processId);
  }

  /**
   * IDE-AUD-004 gate: the PID-mode debugpy adapter only attaches to local
   * process PIDs. A component declared on a remote host (or routed there via
   * defaultSshHost / the view selection) never presents a local PID list; the
   * refusal names the port-mode escape hatch instead.
   */
  private ensureLocalPidAttachAllowed(componentName: string): boolean {
    const connection = this.getConnectionFor(componentName);
    if (connection !== 'local') {
      vscode.window.showErrorMessage(
        `${componentName} 声明为远程主机(${connection.ssh.host}),进程附加(PID)模式暂不支持远端:` +
          'debugpy 适配器按本地 PID 附加。请改用端口模式——先起 ssh -L 隧道 connect 到组件 debugpy 端口。'
      );
      return false;
    }
    return true;
  }

  /**
   * Common landing point for PID attach: IDE-AUD-004 remote refusal → assemble attach config → guarded start.
   * IDE-UX-008: instanceLabel names the concrete registered instance (config
   * name + progress label), so the breakpoint session is unambiguous about
   * which embedded Python it landed on.
   */
  private async attachByPid(
    componentName: string,
    config: { pathMappings?: unknown },
    processId: number,
    instanceLabel?: string
  ): Promise<boolean> {
    if (!this.ensureLocalPidAttachAllowed(componentName)) {
      return false;
    }
    const targetLabel = instanceLabel ?? componentName;
    const attachConfig: vscode.DebugConfiguration = {
      name: `KBEngine: Python attach to ${targetLabel}`,
      type: this.getDebuggerType(),
      request: 'attach',
      processId,
      pathMappings: config.pathMappings,
      justMyCode: false
    };

    try {
      const outcome = await this.startAttachGuarded(
        `${targetLabel} (pid ${processId})`,
        attachConfig
      );
      return outcome.status === 'completed' && outcome.success;
    } catch (error) {
      vscode.window.showErrorMessage(`附加调试失败: ${error}`);
      return false;
    }
  }

  /**
   * Remote attach (batch 112 user order: an array of server IPs in config, clicking remote pops target selection):
   * debugpy connect mode; the remote side must already be listening (usually send the debug-on command via telnet first);
   * if no target is configured, prompt to go to settings, do not pop an empty picker.
   */
  async attachRemote(): Promise<boolean> {
    const targets = readRemoteTargets();
    if (targets.length === 0) {
      vscode.window.showInformationMessage(
        '尚未配置远程调试目标:请在设置 kbengine.debug.remoteTargets 添加服务器列表(名称 + IP + debugpy 端口)'
      );
      return false;
    }
    const picked = await vscode.window.showQuickPick(
      targets.map(target => ({
        label: target.name,
        description: `${target.host}:${target.port}`
      })),
      { placeHolder: '选择远程调试目标' }
    );
    if (!picked) {
      return false;
    }
    const target = targets.find(
      item => item.name === picked.label && `${item.host}:${item.port}` === picked.description
    );
    if (!target) {
      return false;
    }
    const action = await vscode.window.showInformationMessage(
      `远程附加前请确认 ${target.host}:${target.port} 已有 debugpy 监听(通常先经 telnet 发开启调试命令)。开始附加?`,
      { modal: true },
      '开始附加'
    );
    if (action !== '开始附加') {
      return false;
    }
    const attachConfig: vscode.DebugConfiguration = {
      name: `KBEngine: Python attach ${target.name} (remote)`,
      type: this.getDebuggerType(),
      request: 'attach',
      connect: {
        host: target.host,
        port: target.port
      },
      justMyCode: false,
      // DBG-002: written only when the target carries a paired mapping (same convention as launch.json remote entries)
      pathMappings: remoteTargetPathMappings(target)
    };
    try {
      const outcome = await this.startAttachGuarded(
        `${target.name} ${target.host}:${target.port}`,
        attachConfig
      );
      return outcome.status === 'completed' && outcome.success;
    } catch (error) {
      vscode.window.showErrorMessage(`附加远程调试失败: ${error}`);
      return false;
    }
  }

  /**
   * DBG-007 attach entry with deadline and cancel: the progress notification is cancelable (cancel = stop the stuck
   * session, no more retry); kbengine.debug.attachTimeoutMs stops via the same path at expiry —
   * a port nobody listens on will not make the entry wait forever; <=0 means no limit. Period completion/error semantics
   * match bare startDebugging (errors are thrown as-is to the caller's existing catch).
   * IDE-REV-002: the stop surface only stops this attach — onDidStartDebugSession captures its own session handle
   * by this config name, and deadline/cancel call stopDebugging on that handle; a no-arg call would stop
   * unrelated sessions running in parallel. If its own session has not started yet (pending on the TCP connect) there is no
   * handle to stop, and others are not force-killed; cleanup of a late-started session is handled by IDE-REV-003.
   */
  private async startAttachGuarded(
    label: string,
    attachConfig: vscode.DebugConfiguration,
    /** IDE-AUD-003: report immediately on capturing its own session (external liveness surfaces such as tunnel liveness binding) */
    onSession?: (session: vscode.DebugSession) => void
  ): Promise<AttachGuardOutcome> {
    // IDE-AUD-002: unique identity per attempt. Config names (component/port or process name) may be identical —
    // when two same-name attaches run concurrently, onDidStartDebugSession cannot tell them apart by name alone;
    // stamp the config with this attempt's __kodeAttachId, so the session start event's
    // session.configuration attributes precisely (different workspaces/same-name starts are not misidentified).
    // The custom field passes through via the DebugConfiguration index signature; without resolveDebugConfiguration
    // rewriting the config, the session-side configuration retains the marker.
    const attachAttemptId = nextAttachAttemptId();
    const markedConfig: vscode.DebugConfiguration = {
      ...attachConfig,
      __kodeAttachId: attachAttemptId
    };
    let ownSession: vscode.DebugSession | undefined;
    let cleanupDone = false;
    let trackerDisposed = false;
    // IDE-AUD-001: two flags for the gate-returned state — abandoned = deadline/cancel already concluded (stop was called),
    // at which point a newly appearing own session should stop immediately (start may never settle, cannot wait for onStartSettled);
    // startSettled = the start promise has settled, the sole authoritative time to release the tracking subscription
    let abandoned = false;
    let startSettled = false;
    const sessionTracker = vscode.debug.onDidStartDebugSession(session => {
      // IDE-AUD-002: only trust this attempt's marker, not the name — unrelated same-name sessions/other attempts'
      // sessions (even same-named) are never captured; if this attempt's session is already captured, ignore latecomers.
      if (ownSession || session.configuration?.__kodeAttachId !== attachAttemptId) {
        return;
      }
      ownSession = session;
      // IDE-AUD-003: external liveness surfaces such as the tunnel need the real session handle; report on capture
      onSession?.(session);
      // An own session that starts only after the gate returned (timeout/cancel) stops immediately, not waiting for start to settle;
      // a timely attach's gate has not returned now (abandoned=false), so never harm a normal session
      if (abandoned) {
        cleanupOwnSession();
      }
    });
    this.pendingAttachTrackers.add(sessionTracker);
    // The session tracking subscription must live until start settles: a late-success session starts only after the gate returns,
    // disposing early would fail to capture the handle (F01 counterexample); both settlements (timely/late) each release
    // once, idempotently; a start that never settles is covered by manager dispose
    const disposeTracker = (): void => {
      if (trackerDisposed) { return; }
      trackerDisposed = true;
      sessionTracker.dispose();
      this.pendingAttachTrackers.delete(sessionTracker);
    };
    // Cleanup exactly once: in-window stop (REV-002) and late-success cleanup (REV-003) share it, first to arrive cleans
    const cleanupOwnSession = (): void => {
      if (cleanupDone || !ownSession) { return; }
      cleanupDone = true;
      void vscode.debug.stopDebugging(ownSession).then(() => undefined, () => undefined);
    };
    try {
      return await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `附加调试 ${label}(等待连接,可取消)`,
          cancellable: true
        },
        (_progress, token) =>
          attachWithDeadline({
            label,
            timeoutMs: vscode.workspace
              .getConfiguration('kbengine')
              .get<number>('debug.attachTimeoutMs', DEBUG_ATTACH_TIMEOUT_DEFAULT_MS),
            // IDE-AUD-002: startDebugging uses the config with the attempt marker, so the session start event's
            // configuration can attribute to this attempt via the marker.
            start: () => Promise.resolve(vscode.debug.startDebugging(undefined, markedConfig)),
            // IDE-REV-002: in-window deadline/cancel only stops its own session; stopDebugging(undefined)
            // equals no-arg (stop all) — with no own handle it never stops; the late surface is handled by REV-003
            stop: () => {
              abandoned = true;
              cleanupOwnSession();
            },
            // IDE-REV-003: start settles only after timeout/cancel return — on late success its own session
            // is created only now, cleaned once with no second prompt; late exceptions likewise go only through this callback and do not leak;
            // both settlements release the tracking subscription (AUD-001: the authoritative release time)
            onStartSettled: late => {
              startSettled = true;
              if (late) { cleanupOwnSession(); }
              disposeTracker();
            },
            notify: message => void vscode.window.showWarningMessage(message),
            onCancel: listener => token.onCancellationRequested(() => listener())
          })
      );
    } finally {
      // IDE-AUD-001: the gate return must not release the subscription early (F01 counterexample = unconditional release in finally,
      // so a late session cannot capture the handle) — only when start has settled (onStartSettled already released,
      // idempotent) does it close; a live subscription not yet settled is covered by manager dispose
      if (startSettled) {
        disposeTracker();
      }
    }
  }

  getConfig(): KBEngineDebugConfig {
    return this.config;
  }

  dispose(): void {
    if (this.configWatcher) {
      this.configWatcher.dispose();
    }
    this._onDidChangeConfig.dispose();
    // IDE-AUD-001: tracking subscriptions left by a start that never settles are released by the unload fallback
    for (const tracker of this.pendingAttachTrackers) {
      tracker.dispose();
    }
    this.pendingAttachTrackers.clear();
    // IDE-AUD-003: tunnels still alive after a successful attach (session not terminated/unrecognized) are closed by the unload fallback
    for (const teardown of this.tunnelTeardowns) {
      teardown();
    }
    this.tunnelTeardowns.clear();
  }
}

// SRC-012: process/port launch entry helpers have moved to debugConfigLaunch.ts; re-exporting here keeps
// the existing `from './debugConfig'` import path unchanged (consumers such as remoteProcessList).
export {
  buildPortLaunchEntry,
  buildProcessPickItems,
  dropSupersededPortEntries,
  isKbengineGeneratedEntry,
  KBENGINE_LAUNCH_GENERATED_KEY,
  makeProcessLister,
  mergePortLaunchEntry,
  parsePsProcesses,
  parseTasklistProcesses,
  pidFromPick,
  portLaunchEntryName,
  readRemoteTargets,
  remoteTargetPathMappings
} from './debugConfigLaunch';
export type { RemoteDebugTarget } from './debugConfigLaunch';
