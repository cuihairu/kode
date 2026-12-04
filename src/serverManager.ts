import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { ChildProcess } from 'child_process';
import { networkInterfaces } from 'os';
import { l10nText } from './nlsRuntime';
import { ensureConfigResolved } from './serverConfigResolve';
import { buildMysqlConnectionOptions } from './backend/databaseDrift';
import { probeLoginappReady } from './backend/loginappReadiness';
import { LogHub, RuntimeLogLevel } from './backend/logHub';
import { ProcessManager, killProcessTree, processLaunchLogOrigin, spawnProcess } from './backend/processManager';
import {
  listProcesses,
  matchComponentProcesses,
  type ProcessScanRow
} from './backend/processScan';
import { joinWorkspacePath, usesPosixPath } from './backend/workspacePath';
import { hasEngineConfigProbe, resolveDiscoveredConfigRoot, resolveKbeSourceRoot } from './workspaceDiscovery';
import { makeProbeOne, readTelnetTargetsFromSettings, type TelnetTarget } from './telnetService';
import {
  isDependencySatisfied,
  resolveLaunchOrder,
  type DependencyReadyState,
  type LaunchTargetSpec
} from './backend/launchDependencies';
import { resolveActiveProfile } from './activeProfile';
import { applyWaitAtStartupEnv } from './debugpyWaitAtStartup';

/**
 * KBEngine server component info
 */
export interface ServerComponent {
  name: string;
  displayName: string;
  executable: string;
  defaultArgs?: string[];
  order: number;
  required: boolean;
  description: string;
  /** Direct dependencies (RUN-005): dependency keys are component names; out-of-group dependencies do not join ordering and are intercepted by the runtime readiness check */
  dependsOn?: readonly string[];
}

/**
 * KBEngine server component definition
 */
export const SERVER_COMPONENTS: ServerComponent[] = [
  {
    name: 'machine',
    displayName: 'Machine',
    executable: 'machine',
    defaultArgs: ['--cid=2129652375332859700', '--gus=1'],
    order: 1,
    required: true,
    description: '机器管理器（必须最先启动）',
    dependsOn: []
  },
  {
    name: 'logger',
    displayName: 'Logger',
    executable: 'logger',
    defaultArgs: ['--cid=1129653375331859700', '--gus=2'],
    order: 2,
    required: false,
    description: '日志服务器',
    dependsOn: ['machine']
  },
  {
    name: 'interfaces',
    displayName: 'Interfaces',
    executable: 'interfaces',
    defaultArgs: ['--cid=1129652375332859700', '--gus=3'],
    order: 3,
    required: false,
    description: '外部接口服务',
    dependsOn: ['machine']
  },
  {
    name: 'dbmgr',
    displayName: 'DBMgr',
    executable: 'dbmgr',
    defaultArgs: ['--cid=3129652375332859700', '--gus=4'],
    order: 4,
    required: true,
    description: '数据库管理器',
    dependsOn: ['machine']
  },
  {
    name: 'baseappmgr',
    displayName: 'BaseAppMgr',
    executable: 'baseappmgr',
    defaultArgs: ['--cid=4129652375332859700', '--gus=5'],
    order: 5,
    required: true,
    description: 'BaseApp 管理器',
    dependsOn: ['dbmgr']
  },
  {
    name: 'cellappmgr',
    displayName: 'CellAppMgr',
    executable: 'cellappmgr',
    defaultArgs: ['--cid=5129652375332859700', '--gus=6'],
    order: 6,
    required: true,
    description: 'CellApp 管理器',
    dependsOn: ['dbmgr']
  },
  {
    name: 'baseapp',
    displayName: 'BaseApp',
    executable: 'baseapp',
    defaultArgs: ['--cid=6129652375332859700', '--gus=7'],
    order: 7,
    required: true,
    description: '网关服务器',
    dependsOn: ['baseappmgr']
  },
  {
    name: 'cellapp',
    displayName: 'CellApp',
    executable: 'cellapp',
    defaultArgs: ['--cid=7129652375332859700', '--gus=8'],
    order: 8,
    required: true,
    description: '游戏服务器',
    dependsOn: ['cellappmgr']
  },
  {
    name: 'loginapp',
    displayName: 'LoginApp',
    executable: 'loginapp',
    defaultArgs: ['--cid=8129652375332859700', '--gus=9'],
    order: 9,
    required: true,
    description: '登录服务器',
    dependsOn: ['baseappmgr']
  },
  {
    name: 'bots',
    displayName: 'Bots',
    executable: 'bots',
    defaultArgs: ['--gus=1'],
    order: 10,
    required: false,
    description: '机器人测试客户端',
    dependsOn: ['loginapp']
  }
];

/**
 * Server process state
 */
export enum ServerStatus {
  Stopped = 'stopped',
  Starting = 'starting',
  Running = 'running',
  Stopping = 'stopping',
  Error = 'error'
}

/**
 * Running server info
 */
export interface RunningServer {
  component: ServerComponent;
  /** Instance identifier (RUN-001): the default instance is DEFAULT_TARGET_ID; explicitly named multi-instances each hold their own */
  targetId: string;
  /**
   * The IDE-owned child handle; null for IDE-UX-011 adopted instances (started
   * by project scripts) — their output stream is not attached, stopping goes
   * through a pid-based process-tree kill, and every other registry semantic
   * (duplicate refusal / dependency readiness / tree face) is unchanged.
   */
  process: ChildProcess | null;
  /** IDE-UX-011: discovered and registered by adopt-running-cluster, not launched by the IDE */
  adopted?: boolean;
  /** IDE-UX-011: full command line from the adoption scan snapshot (evidence face) */
  commandLine?: string;
  pid: number;
  status: ServerStatus;
  startTime: Date;
  logs: string[];
  logOrigin?: string;
  /**
   * Launch-resolution snapshot (PRJ-012): the engine bin and config root actually used at this instance's launch moment
   * and the stable ID of the then-active profile (null when there is no profile). Written once at launch;
   * afterwards profile switching does not change a running instance's identity — the next launch uses the new selection.
   */
  binPath: string;
  configPath: string;
  profileId: string | null;
  /**
   * IDE-UX-007: the instance scope this instance was started under —
   * `profileId@configPath` captured at start (same snapshot semantics as
   * binPath/configPath). Same-named components from different projects get
   * different registry keys and never collide or block each other.
   */
  scopeId: string;
  /**
   * IDE-UX-007: the registry/process-manager key this instance lives under
   * (`base::scopeId`). stop/re-probe go through the entry's own key so a
   * scoped process record is always addressed exactly.
   */
  key: string;
  /** Readiness-wait abandonment reason (RUN-004): after timeout/cancel the wait terminates, state stays Starting, never mislabeled Running */
  readinessGivenUp?: 'timeout' | 'cancelled';
  /** Readiness-wait cancel handle (RUN-004): stopComponent sets it, and the wait polling terminates immediately */
  readinessCancel?: { aborted: boolean };
}

/**
 * Multi-instance target ID (RUN-001): launches omitting targetId go to the default instance, the registration key stays the pure
 * component name, and existing call faces like the UI tree/commands/debug injection are unchanged; an explicitly named instance's registration key
 * is `<component>#targetId`, so multiple instances of one component never overwrite each other's process records.
 */
export const DEFAULT_TARGET_ID = 'default';

/**
 * kbengine.binPath default value (CFG-01): with zero config, assume the engine binary is in the workspace's own
 * `<ws>/kbe/bin/server`; when not on disk fall back to a detectBinPath scan (candidates like the standard-layout assets
 * and kbe/ sibling directories); when the scan also fails, return an empty string and let the launch check chain raise the alarm.
 */
export const KBENGINE_BIN_PATH_DEFAULT = '${workspaceFolder}/kbe/bin/server';

export function buildServerKey(componentName: string, targetId: string, scopeId?: string): string {
  const base = !targetId || targetId === DEFAULT_TARGET_ID
    ? componentName
    : `${componentName}#${targetId}`;
  // IDE-UX-007: the scope suffix only joins when a scope exists; the 2-arg
  // legacy form is byte-identical to the pinned contract
  return scopeId ? `${base}::${scopeId}` : base;
}

/**
 * IDE-UX-007: instance scope id — project root (the resolved config root) and
 * the launch profile fixed together, taken from the start-time resolution
 * snapshot. Two projects using same-named components produce distinct scopes,
 * so neither instance blocks or answers for the other.
 */
export function instanceScopeId(profileId: string | null, configPath: string | null): string {
  return `${profileId ?? '-'}@${configPath ?? '-'}`;
}

/**
 * IDE-UX-007: human-facing instance scope label for pickers/tree rows —
 * the profile id when present, otherwise the config root's basename.
 */
export function formatInstanceScopeLabel(scopeId: string): string {
  const at = scopeId.indexOf('@');
  const profile = at >= 0 ? scopeId.slice(0, at) : '-';
  const root = at >= 0 ? scopeId.slice(at + 1) : scopeId;
  if (profile !== '-') {
    return profile;
  }
  const base = root.split(/[\\/]/).filter(part => part.length > 0).pop();
  return base ?? root;
}

/**
 * IDE-UX-003: the status-bar Running count by actual readiness — registered
 * instances whose probe has not passed (still Starting/Stopping/Error) do not
 * count; the registry size is not the running count.
 */
export function countReadyRunning(servers: Iterable<Pick<RunningServer, 'status'>>): number {
  let count = 0;
  for (const server of servers) {
    if (server.status === ServerStatus.Running) {
      count += 1;
    }
  }
  return count;
}

export function parseServerKey(key: string): { componentName: string; targetId: string; scopeId?: string } {
  // IDE-UX-007: the `::scope` suffix strips before legacy parsing, so scoped
  // registry keys keep yielding the same component/target pair
  const scopeIndex = key.indexOf('::');
  const base = scopeIndex >= 0 ? key.slice(0, scopeIndex) : key;
  const scopeId = scopeIndex >= 0 ? key.slice(scopeIndex + 2) : undefined;
  const hashIndex = base.indexOf('#');
  if (hashIndex < 0) {
    return { componentName: base, targetId: DEFAULT_TARGET_ID, ...(scopeId ? { scopeId } : {}) };
  }
  return {
    componentName: base.slice(0, hashIndex),
    targetId: base.slice(hashIndex + 1),
    ...(scopeId ? { scopeId } : {})
  };
}

const READINESS_PROBE_TIMEOUT_MS = 1000;
const READINESS_PROBE_INTERVAL_MS = 250;
/** Readiness-wait default cap (RUN-004): on expiry give up waiting and report the target; null explicitly disables it */
const READINESS_WAIT_TIMEOUT_MS = 60000;

/** Dependency-wait deadline in milliseconds (same source as READINESS_WAIT_TIMEOUT_MS): explicit null = wait
 * forever (consistent with waitForTargetDependencies's null contract), undefined = the default 60s.
 * startTargetGroup narrows with this, not `??`, so an explicit null is not rewritten into the default. */
export function resolveDependencyWaitDeadline(
  dependencyTimeoutMs: number | null | undefined,
  defaultMs: number = READINESS_WAIT_TIMEOUT_MS
): number | null {
  return dependencyTimeoutMs === null ? null : (dependencyTimeoutMs ?? defaultMs);
}

/**
 * Group launch request (RUN-006): component = component name, targetId = instance (dependsOn defaults to the
 * component declaration chain and can be overridden explicitly; readinessProbe passes through the startComponent injection port)
 */
export interface GroupTargetRequest {
  component: string;
  targetId?: string;
  dependsOn?: readonly string[];
  readinessProbe?: (() => Promise<boolean>) | null;
}

/** Group launch per-target outcome (already-running = target already registered, no restart, reported as-is; probe-* = IDE-UX-005 timeout instance re-probe) */
export type TargetOutcomeKind = 'started' | 'already-running' | 'probe-ready' | 'probe-still-starting' | 'dependency-failed' | 'dependency-timeout' | 'spawn-failed' | 'not-found';

export interface TargetOutcome {
  key: string;
  component: string;
  targetId: string;
  outcome: TargetOutcomeKind;
  /** Owed dependency keys, un-started case */
  dependency?: string;
}

/** Group launch report: on a cycle, zero launches and only the cycle path is reported */
export interface TargetGroupReport {
  order?: string[];
  cycle?: string[];
  outcomes: TargetOutcome[];
}

/**
 * IDE-UX-013: archive of the most recent unexpected exit. The registry entry is
 * removed the moment the process dies, so this keeps the identity (scope/key/pid)
 * and the exit facts (code/signal) for the tree's failed-state row to jump to that
 * launch's logs in one click; cleared when the same key relaunches successfully.
 */
export interface FailedLaunchRecord {
  readonly component: ServerComponent;
  readonly targetId: string;
  readonly scopeId: string;
  readonly key: string;
  readonly pid: number;
  readonly exitCode: number | null | undefined;
  readonly signal: string | null | undefined;
  readonly at: Date;
  readonly logOrigin?: string;
}

/**
 * Component readiness probe (RUN-003): a component with telnet configured uses its target port for a real TCP
 * connectivity probe (makeProbeOne real socket); Running is advanced only when the probe passes; with no matching target
 * (no telnet/invalid port) the port is not guessed — returns undefined and falls back to the fixed grace period.
 * getTargets is injectable (tests).
 */
export function createComponentReadinessProbe(
  componentName: string,
  deps: { getTargets?: () => TelnetTarget[] } = {}
): (() => Promise<boolean>) | undefined {
  const target = (deps.getTargets ?? readTelnetTargetsFromSettings)()
    .find(item => item.component === componentName);
  if (!target || !(target.port > 0)) {
    return undefined;
  }
  const probeOne = makeProbeOne(READINESS_PROBE_TIMEOUT_MS);
  return () => probeOne(target.host, target.port);
}

/**
 * Process launch port (docs/redesign.md L2): the default implementation passes through child_process.spawn,
 * so production behavior is unchanged; tests can inject a recording/fault-injecting runner, or combine with the
 * fake component binary at tests/sim/fakeComponentBin for real process orchestration.
 * detached (RUN-007): on POSIX create a process group so a stop can kill the whole group.
 */
export interface ProcessRunner {
  spawn(command: string, args: string[], options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    windowsHide: true;
    detached?: boolean;
  }): ChildProcess;
}

const defaultProcessRunner: ProcessRunner = {
  // WIN-2: .cmd/.bat go through cmd /c (see spawnProcess), the rest are used as-is
  spawn: (command, args, options) => spawnProcess(command, args, options)
};

function ensureTrailingSeparator(value: string): string {
  if (!value) {
    return value;
  }

  return value.endsWith(path.sep) ? value : `${value}${path.sep}`;
}

/**
 * IDE-UX-007: registry map with a legacy alias in `get` — keys are scoped
 * (`base::scopeId`), but a bare base lookup still resolves when exactly one
 * instance of that base exists (the single-project case). Ambiguous bases
 * (two projects running the same component) honestly miss: callers that need
 * to distinguish scopes use getComponentInstances.
 */
class ServerRegistryMap extends Map<string, RunningServer> {
  override get(key: string): RunningServer | undefined {
    const direct = super.get(key);
    if (direct) {
      return direct;
    }
    const matches = [...this.entries()].filter(([entryKey]) => keyMatchesBase(entryKey, key));
    return matches.length === 1 ? matches[0][1] : undefined;
  }

  /** same alias rule as get: membership means "resolvable under this key" */
  override has(key: string): boolean {
    if (super.has(key)) {
      return true;
    }
    return [...this.keys()].filter(entryKey => keyMatchesBase(entryKey, key)).length === 1;
  }
}

/** base-key shape: the key itself, or any scoped form of it (`base::scope`) */
function keyMatchesBase(entryKey: string, base: string): boolean {
  return entryKey === base || entryKey.startsWith(`${base}::`);
}

/**
 * KBEngine server manager
 */
export class KBEngineServerManager {
  private runningServers: Map<string, RunningServer> = new ServerRegistryMap();
  private disposed = false;
  readonly logHub: LogHub;
  readonly processManager: ProcessManager;
  private readonly logSubscriptions: Array<() => void> = [];
  private _onDidChangeStatus = new vscode.EventEmitter<void>();
  readonly onDidChangeStatus = this._onDidChangeStatus.event;

  private outputChannels: Map<string, vscode.OutputChannel> = new Map();
  // AUD-038 (R2-F14): registry of failed targets from group launches (for the command layer to pick retries). Key = buildServerKey;
  // cleared when a target turns started/already-running (no longer failed); failed outcomes keep their reason.
  private failedTargets = new Map<string, TargetOutcome>();
  // IDE-UX-013: latest failure archive keyed by registry key ('error' state not
  // initiated by a stop); the tree face hangs the one-jump failed-log row on it,
  // cleared when the same key relaunches successfully.
  private failedLaunches = new Map<string, FailedLaunchRecord>();

  constructor(
    private context: vscode.ExtensionContext,
    private readonly processRunner: ProcessRunner = defaultProcessRunner,
    logHub?: LogHub
  ) {
    this.logHub = logHub ?? new LogHub({ flushIntervalMs: 25, maxListeners: 256 });
    // TODO: Watch process-owned log files once the server manager exposes a
    // component-to-logfile mapping. Registering arbitrary guessed paths would
    // repeatedly emit fs errors into the runtime log stream.
    this.processManager = new ProcessManager(request => this.processRunner.spawn(request.command, [...(request.args ?? [])], {
      cwd: request.cwd ?? process.cwd(),
      env: request.env ?? process.env,
      windowsHide: true,
      // On POSIX set as process-group leader: a stop kills the whole group with a negative pid (RUN-007); Windows uses a taskkill tree kill
      detached: process.platform !== 'win32'
    }), this.logHub);
    this.logSubscriptions.push(this.processManager.onState(event => {
      const server = this.runningServers.get(event.id);
      if (!server) return;
      if (event.state === 'starting') server.status = ServerStatus.Starting;
      if (event.state === 'running') server.status = ServerStatus.Running;
      if (event.state === 'stopping') server.status = ServerStatus.Stopping;
      if (event.state === 'error') {
        server.status = ServerStatus.Error;
        // IDE-UX-013: an unexpected exit must stay reachable — the registry
        // entry is removed below, so the failure facts (identity + exit
        // status) are kept aside for the tree's one-jump-to-logs row.
        this.failedLaunches.set(event.id, {
          component: server.component,
          targetId: server.targetId,
          scopeId: server.scopeId,
          key: server.key,
          pid: server.pid,
          exitCode: event.exitCode,
          signal: event.signal,
          at: new Date(),
          logOrigin: server.logOrigin
        });
      }
      if (event.state === 'error') {
        const details = l10nText('Show logs');
        void Promise.resolve(vscode.window.showWarningMessage(l10nText('{component} exited during operation (PID {pid}).', {
          component: server.component.displayName, pid: server.pid
        }), details)).then(action => {
          if (action === details) void vscode.commands.executeCommand('kbengine.server.showLogs', server.component, server.logOrigin);
        });
      }
      if (event.state === 'exited' || event.state === 'error') {
        this.runningServers.delete(event.id);
        if (server.component.required && this.verifiedLoginInstance?.scopeId === server.scopeId) {
          this.verifiedLoginInstance = undefined;
        }
      }
      this._onDidChangeStatus.fire();
    }));
    this.logSubscriptions.push(this.logHub.onBatch(batch => {
      const current = [...this.runningServers.entries()];
      current.forEach(([, server]) => {
        const events = batch.events.filter(event => event.component === server.component.name);
        if (events.length > 0) server.logs.push(...events.map(event => event.text));
      });
      batch.events.forEach(event => {
        const level = event.level <= RuntimeLogLevel.INFO ? '[INFO]' : event.level === RuntimeLogLevel.WARNING ? '[WARN]' : '[ERROR]';
        this.outputChannels.get(event.component)?.appendLine(`${level} ${event.text}`);
      });
    }));
  }

  /**
   * Active-profile launch overrides (PRJ-012): read the current selection by stable ID (resolved at read time,
   * not cached — after a profile switch the next launch picks it up naturally; running instances are unaffected).
   * engineRoot non-empty → derive binPath from bin/server (engineRoot is the engine install root,
   * 2026-11-24 semantics: the kbe directory itself); assetsRoot non-empty → config root; an empty field does not override
   * that item and falls back to the settings/discovery chain as-is. No selection / minimal assembly without a memento / deleted record (stale
   * selection) all return null.
   */
  private getActiveProfileLaunchRoots(): { profileId: string; binPath?: string; configPath?: string } | null {
    const profile = resolveActiveProfile(this.context.workspaceState);
    if (!profile) {
      return null;
    }
    return {
      profileId: profile.id,
      binPath: profile.engineRoot ? path.join(profile.engineRoot, 'bin', 'server') : undefined,
      configPath: profile.assetsRoot || undefined
    };
  }

  /**
   * Get the KBEngine binary path
   */
  getBinPath(): string {
    // The active profile's engine root takes priority (an explicit selection beats settings and auto-discovery)
    const profileBinPath = this.getActiveProfileLaunchRoots()?.binPath;
    if (profileBinPath) {
      return profileBinPath;
    }

    const config = vscode.workspace.getConfiguration('kbengine');
    let binPath = config.get<string>('binPath', '');
    const engineRoot = config.get<string>('engineRoot', '');
    if (engineRoot) {
      binPath = path.join(engineRoot, 'bin', 'server');
    }
    if (!binPath) {
      // Unconfigured (empty setting value): falls to the default-value literal (CFG-01), going through "probe → fallback scan"
      binPath = KBENGINE_BIN_PATH_DEFAULT;
    }

    // CFG-01 three branches: when unconfigured (or exactly equal to the default-value literal), the default value is only the preferred
    // candidate — an on-disk probe passing takes effect directly; a failed probe falls back to a detectBinPath scan;
    // when the scan also fails, return an empty string and let the launch check chain raise a "cannot find engine" alarm.
    // Values explicitly configured by the user stay authoritative; a probe miss never overwrites them with scan output.
    const isExplicit = binPath.length > 0 && binPath !== KBENGINE_BIN_PATH_DEFAULT;

    // Resolve variables
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    const hadPlaceholder = /\$\{(workspaceFolder|env:[^}]+)\}/.test(binPath);
    binPath = binPath
      .replace(/\$\{workspaceFolder\}/g, workspaceFolder)
      .replace(/\$\{env:(.+?)\}/g, (_, envVar) => process.env[envVar] || '');
    // WIN-3: normalize mixed separators produced by placeholder concatenation (same as getConfigPath: only win32 drive-letter-anchored
    // results; `/bin`-style POSIX root results and pure setting values are left untouched).
    if (hadPlaceholder && binPath && process.platform === 'win32' && /^[A-Za-z]:[\\/]/.test(binPath)) {
      binPath = path.normalize(binPath);
    }
    // Relative values are anchored to the repo root (never assume cwd); no root to anchor to → empty string.
    // Absolute detection includes win32 semantics: on Linux/macOS hosts path.isAbsolute judges
    // `D:\...` false, which would anchor a Windows-style binPath under the workspace root.
    if (binPath && !path.isAbsolute(binPath) && !path.win32.isAbsolute(binPath)) {
      binPath = workspaceFolder ? path.join(workspaceFolder, binPath) : '';
    }

    if (!isExplicit) {
      if (binPath && fs.existsSync(binPath)) {
        return binPath;
      }
      return this.detectBinPath();
    }

    return binPath;
  }

  /**
   * Auto-detect the KBEngine binary path
   */
  private detectBinPath(): string {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceFolder) {
      return '';
    }

    // Batch 125 auto-discovery: engine source-root anchors (entitydef.cpp / entity_table_mysql.cpp)
    // when hit, derive kbe/bin/server directly, taking priority over guessing sibling directories one by one
    const kbeSourceRoot = resolveKbeSourceRoot(workspaceFolder);
    const possiblePaths = [
      kbeSourceRoot ? path.join(kbeSourceRoot, 'bin', 'server') : '',
      joinWorkspacePath(workspaceFolder, '../kbe/bin/server'),
      joinWorkspacePath(workspaceFolder, '../../kbe/bin/server'),
      joinWorkspacePath(workspaceFolder, '../kbengine/kbe/bin/server'),
      joinWorkspacePath(workspaceFolder, '../../kbengine/kbe/bin/server'),
      process.env.KBENGINE_HOME ? path.join(process.env.KBENGINE_HOME, 'kbe/bin/server') : '',
      process.env.KBENGINE_HOME ? path.join(process.env.KBENGINE_HOME, 'kbe/bin') : '',
      'D:/kbengine/kbe/bin/server',
      'D:/kbengine/kbe/bin',
      'D:/kbe/bin/server',
      '/usr/local/kbengine/kbe/bin',
      '/opt/kbengine/kbe/bin'
    ];

    for (const p of possiblePaths) {
      if (fs.existsSync(p)) {
        return p;
      }
    }

    return '';
  }

  /**
   * Get the config file path: the original value (default or explicit) is validated by the engine load probe; when it fails, use
   * discovery as fallback (convention → remembered selection → unique deep scan, batch 128); when all fail, return it as-is so
   * the launch check chain raises an error stating the expected shape
   */
  getConfigPath(): string {
    // The active profile's assets root takes priority: the selected profile's config root is the authoritative input; even if the probe
    // fails we do not fall back to workspace discovery (falling back would silently launch on another profile's config)
    const profileConfigPath = this.getActiveProfileLaunchRoots()?.configPath;
    if (profileConfigPath) {
      return profileConfigPath;
    }

    const config = vscode.workspace.getConfiguration('kbengine');
    let configPath = config.get<string>('assetsRoot', '');

    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    const hadPlaceholder = configPath.includes('${workspaceFolder}');
    configPath = configPath.replace(/\$\{workspaceFolder\}/g, workspaceFolder);
    // WIN-3: literal suffixes after placeholders are joined with / (e.g. ${workspaceFolder}/server) —
    // normalized only when win32 and drive-letter anchored (`/bin`-style POSIX root results stay as-is).
    if (
      hadPlaceholder &&
      configPath &&
      process.platform === 'win32' &&
      /^[A-Za-z]:[\\/]/.test(configPath)
    ) {
      configPath = path.normalize(configPath);
    }
    // Relative values are anchored to the repo root (never assume cwd); no root to anchor to → empty string (the launch check chain reports "not configured")
    if (configPath && !path.isAbsolute(configPath)) {
      configPath = workspaceFolder ? path.join(workspaceFolder, configPath) : '';
    }

    if (configPath && hasEngineConfigProbe(configPath)) {
      return configPath;
    }
    const discovered = workspaceFolder ? resolveDiscoveredConfigRoot(workspaceFolder) : null;
    return discovered || configPath;
  }

  private detectKbeRoot(binPath: string): string {
    if (process.env.KBE_ROOT) {
      return process.env.KBE_ROOT;
    }

    if (!binPath) {
      return '';
    }

    const normalized = path.normalize(binPath);
    if (!path.isAbsolute(normalized)) {
      return '';
    }
    const suffix = path.normalize(path.join('bin', 'server'));
    if (normalized.endsWith(suffix)) {
      return normalized.slice(0, -(suffix.length + 1));
    }

    return '';
  }

  private buildComponentEnvironment(configPath: string, binPath: string): NodeJS.ProcessEnv {
    const env = { ...process.env };
    const kbeRoot = this.detectKbeRoot(binPath);

    if (kbeRoot) {
      // KBE_ROOT = engine install root (the kbe directory itself, 2026-11-24 semantics): the engine loads
      // res from it. An explicit KBE_ROOT environment variable wins (detectKbeRoot above already takes it).
      env.KBE_ROOT = kbeRoot;
      env.KBE_RES_PATH = [
        joinWorkspacePath(kbeRoot, 'res'),
        configPath,
        joinWorkspacePath(configPath, 'res'),
        joinWorkspacePath(configPath, 'scripts')
      ].join(path.delimiter);
    }

    env.KBE_BIN_PATH = ensureTrailingSeparator(binPath);
    return env;
  }

  /**
   * Get the full path of an executable
   */
  getExecutablePath(component: ServerComponent): string {
    const binPath = this.getBinPath();
    const isWindows = process.platform === 'win32' && !usesPosixPath(binPath);
    if (!isWindows) {
      return joinWorkspacePath(binPath, component.executable);
    }
    // WIN-2: the real engine is .exe (preferred); custom/test components are often .cmd — existence probing,
    // when both are missing fall back to .exe to keep the "executable not found" error convention (serverManagerRunner
    // 's pure derive unit test still gets .exe under an empty binPath).
    const exe = joinWorkspacePath(binPath, `${component.executable}.exe`);
    if (fs.existsSync(exe)) {
      return exe;
    }
    const cmd = joinWorkspacePath(binPath, `${component.executable}.cmd`);
    if (fs.existsSync(cmd)) {
      return cmd;
    }
    return exe;
  }

  /**
   * Get the output channel
   */
  private getOutputChannel(component: ServerComponent): vscode.OutputChannel {
    let channel = this.outputChannels.get(component.name);
    if (!channel) {
      channel = vscode.window.createOutputChannel(`KBEngine: ${component.displayName}`);
      this.outputChannels.set(component.name, channel);
    }
    return channel;
  }

  private log(component: ServerComponent, level: RuntimeLogLevel, text: string): void {
    this.getOutputChannel(component).appendLine(`${level === RuntimeLogLevel.WARNING ? '[WARN]' : level === RuntimeLogLevel.ERROR ? '[ERROR]' : '[INFO]'} ${text}`);
    this.logHub.ingest({ source: 'process', component: component.name, level, text });
  }

  /**
   * Launch one component; options.targetId picks the instance (default instance key = pure component name),
   * options.readinessProbe overrides the default probe (null explicitly disables it, falling back to the grace period),
   * options.readinessTimeoutMs is the wait cap (null explicitly disables it, default 60s),
   * options.cancel is the cancel handle (once set the wait is abandoned; stopComponent also sets it)
   */
  async startComponent(
    component: ServerComponent,
    options?: {
      targetId?: string;
      readinessProbe?: (() => Promise<boolean>) | null;
      readinessTimeoutMs?: number | null;
      cancel?: { aborted: boolean };
    }
  ): Promise<boolean> {
    const targetId = options?.targetId ?? DEFAULT_TARGET_ID;
    const readinessProbe = options?.readinessProbe !== undefined
      ? options.readinessProbe
      : createComponentReadinessProbe(component.name);
    const readinessTimeoutMs = options?.readinessTimeoutMs !== undefined
      ? options.readinessTimeoutMs
      : READINESS_WAIT_TIMEOUT_MS;
    const readinessCancel = options?.cancel ?? { aborted: false };

    const exePath = this.getExecutablePath(component);
    const binPath = this.getBinPath();
    const configPath = this.getConfigPath();
    const launchProfile = this.getActiveProfileLaunchRoots();

    // IDE-UX-007: the instance scope (profile + config root) fixes the
    // registry key; the same-project instance refuses a re-start, while a
    // same-named instance from ANOTHER project never blocks this start
    const scopeId = instanceScopeId(launchProfile?.profileId ?? null, configPath || null);
    const serverKey = buildServerKey(component.name, targetId, scopeId);
    if (this.runningServers.has(serverKey)) {
      vscode.window.showWarningMessage(
        targetId === DEFAULT_TARGET_ID
          ? `${component.displayName} 已在运行中`
          : `${component.displayName} 实例 ${targetId} 已在运行中`
      );
      return false;
    }

    // Check whether the executable exists
    if (!fs.existsSync(exePath)) {
      vscode.window.showErrorMessage(
        `找不到 ${component.executable} 可执行文件：${exePath}`
      );
      return false;
    }

    if (!configPath) {
      vscode.window.showErrorMessage(
        'KBEngine 配置目录为空，请检查 kbengine.assetsRoot（应指向资产根，其下应有 res/server/kbengine.xml 与 scripts/）'
      );
      return false;
    }

    // KR-AUD-48: directory existence judged with a single statSync (inside a try) — the old existsSync+
    // statSync two-step lets statSync throw raw to the caller if the directory is deleted/swapped during the check gap
    let configStat: fs.Stats;
    try {
      configStat = fs.statSync(configPath);
    } catch {
      vscode.window.showErrorMessage(
        `找不到 KBEngine 配置目录：${configPath}（应指向资产根，其下应有 res/server/kbengine.xml 与 scripts/）`
      );
      return false;
    }
    if (!configStat.isDirectory()) {
      vscode.window.showErrorMessage(`KBEngine 配置路径不是目录：${configPath}`);
      return false;
    }

    // Batch 127: when the engine-expected res/server/kbengine.xml is missing, do not block launch (the engine may
    // have other ways to get it), but leave a visible warning on the output channel so the user can paste logs back for diagnosis
    if (!hasEngineConfigProbe(configPath)) {
      this.log(component, RuntimeLogLevel.WARNING,
        `期望的引擎配置文件不存在：${path.join(configPath, 'res', 'server', 'kbengine.xml')}（启动可能失败）`);
    }

    this.log(component, RuntimeLogLevel.INFO, `正在启动 ${component.displayName}...`);
    this.log(component, RuntimeLogLevel.INFO, `可执行文件: ${exePath}`);
    this.log(component, RuntimeLogLevel.INFO, `配置目录: ${configPath}`);
    if (launchProfile) {
      this.log(component, RuntimeLogLevel.INFO, `活动 profile: ${launchProfile.profileId}（引擎与配置根来自该 profile）`);
    }
    this.log(component, RuntimeLogLevel.INFO, `启动参数: ${(component.defaultArgs || []).join(' ') || '(none)'}`);

    try {
      const env = this.buildComponentEnvironment(configPath, binPath);
      // DBG-004 wait-for-connection mode: the default instance carries KODE_DEBUGPY_WAIT_PORT per the port table,
      // and the entry script's bootstrap block, once read, does listen+wait_for_client (not depending on post-launch telnet
      // injection); named instances do not carry it (per-instance ports are assigned by the launch linkage window; wait mode does not
      // cover them yet, recorded faithfully in the module header note).
      if (targetId === DEFAULT_TARGET_ID) {
        applyWaitAtStartupEnv(env, component.name);
      }
      const managed = this.processManager.start({
        id: serverKey,
        command: exePath,
        args: component.defaultArgs || [],
        cwd: configPath,
        env,
        component: component.name,
        readyAfterMs: 1000,
        readiness: readinessProbe
          ? {
            probe: readinessProbe,
            intervalMs: READINESS_PROBE_INTERVAL_MS,
            timeoutMs: readinessTimeoutMs === null ? undefined : readinessTimeoutMs,
            cancelHandle: readinessCancel,
            onGiveUp: reason => this.handleReadinessGiveUp(serverKey, component, targetId, readinessTimeoutMs, reason)
          }
          : undefined
      });
      void managed;

      const runningServer: RunningServer = {
        component,
        targetId,
        process: managed.process,
        pid: managed.pid,
        status: ServerStatus.Starting,
        startTime: new Date(managed.startedAt),
        logOrigin: processLaunchLogOrigin(managed),
        logs: [],
        // Launch-resolution snapshot (PRJ-012): this moment's engine/config root and active profile; switching does not retroact
        binPath,
        configPath,
        profileId: launchProfile?.profileId ?? null,
        // IDE-UX-007: the instance scope and its registry/process key
        scopeId,
        key: serverKey,
        readinessCancel
      };

      this.runningServers.set(serverKey, runningServer);
      // IDE-UX-013: same key relaunched — the old failure record is stale
      this.failedLaunches.delete(serverKey);

      this._onDidChangeStatus.fire();
      return true;

    } catch (error) {
      this.log(component, RuntimeLogLevel.ERROR, `启动失败: ${String(error)}`);
      return false;
    }
  }

  /**
   * Readiness-wait abandonment (RUN-004): after reporting the corresponding target the wait terminates, the state stays Starting,
   * never mislabeled Running; cancel-type reasons are only logged (user-initiated, no more popup disturbance)
   */
  private handleReadinessGiveUp(
    serverKey: string,
    component: ServerComponent,
    targetId: string,
    timeoutMs: number | null | undefined,
    reason: 'timeout' | 'cancelled'
  ): void {
    const runningServer = this.runningServers.get(serverKey);
    if (runningServer) {
      runningServer.readinessGivenUp = reason;
    }
    const targetLabel = targetId === DEFAULT_TARGET_ID ? component.displayName : `${component.displayName} 实例 ${targetId}`;
    if (reason === 'timeout') {
      this.log(component, RuntimeLogLevel.WARNING,
        `${targetLabel} 就绪等待超时(${timeoutMs ?? '∞'}ms)，停止等待（仍为 Starting，未误标 Running）`);
      vscode.window.showWarningMessage(`${targetLabel} 就绪等待超时，停止等待（仍为 Starting）`);
    } else {
      this.log(component, RuntimeLogLevel.INFO, `${targetLabel} 就绪等待已取消`);
    }
    this._onDidChangeStatus.fire();
  }

  /**
   * Stop one component; targetId picks the instance (when omitted, componentName is the registration key,
   * and a composite key passed by stopAll matches as-is). IDE-UX-007: lookup first hits instances in the current scope,
   * then falls back to the registration table's only fallback; the process is stopped precisely by the instance's own registration key.
   */
  async stopComponent(componentName: string, targetId?: string): Promise<boolean> {
    const base = targetId ? buildServerKey(componentName, targetId) : componentName;
    const runningServer =
      this.runningServers.get(buildServerKey(componentName, targetId ?? DEFAULT_TARGET_ID, this.getInstanceScopeId())) ??
      this.runningServers.get(base);
    if (!runningServer) {
      return false;
    }
    // RUN-004: stopping cancels the readiness wait — flip the handle before signaling (the wait polling terminates immediately)
    if (runningServer.readinessCancel) {
      runningServer.readinessCancel.aborted = true;
    }

    this.log(runningServer.component, RuntimeLogLevel.INFO, `正在停止 ${runningServer.component.displayName}...`);

    // IDE-UX-011: adopted (externally started) instances have no IDE-owned
    // child handle, so the stop goes through a direct process-tree kill by the
    // discovered pid instead of the process-manager entry that does not exist.
    if (runningServer.process === null) {
      const killed = await killProcessTree(runningServer.pid, 'SIGTERM');
      this.runningServers.delete(runningServer.key);
      this.log(
        runningServer.component,
        RuntimeLogLevel.INFO,
        `${runningServer.component.displayName}(外部实例 pid ${runningServer.pid}) ${killed ? '已停止' : '停止失败(进程可能已自行退出)'}`
      );
      this._onDidChangeStatus.fire();
      return killed;
    }

    const stopped = await this.processManager.stop(runningServer.key);
    this.log(
      runningServer.component,
      RuntimeLogLevel.INFO,
      `${runningServer.component.displayName} ${stopped ? '已停止' : '停止失败'}`
    );
    return stopped;
  }

  /**
   * Launch all configured components (IDE-AUD-037/R2-F13): uniformly go through startTargetGroup's dependency
   * readiness graph instead of blind sequential launches — when machine fails to launch/is not ready, dependent
   * logger/dbmgr and other later components no longer continue (failure propagates along the group; the old order only logged false and kept going).
   */
  private developmentLaunch?: Promise<void>;
  private verifiedLoginInstance?: RunningServer;
  private developmentLoginPendingScope?: string;

  isDevelopmentLoginReady(): boolean {
    const current = this.runningServers.get(buildServerKey('loginapp', DEFAULT_TARGET_ID, this.getInstanceScopeId()));
    return current !== undefined && current === this.verifiedLoginInstance && current.status === ServerStatus.Running;
  }

  isDevelopmentLoginPending(): boolean {
    return this.developmentLoginPendingScope === this.getInstanceScopeId();
  }

  startDevelopmentServer(): Promise<void> {
    if (!this.developmentLaunch) {
      this.developmentLaunch = this.launchLocalDevelopmentServer().catch(() => {
        void vscode.window.showWarningMessage(l10nText('Could not start the development server. Check the engine configuration and startup logs.'));
      }).finally(() => {
        this.developmentLaunch = undefined;
        this.developmentLoginPendingScope = undefined;
        this._onDidChangeStatus.fire();
      });
    }
    return this.developmentLaunch;
  }

  private async launchLocalDevelopmentServer(): Promise<void> {
    if (vscode.workspace.isTrusted === false) {
      void vscode.window.showWarningMessage(l10nText('Trust this workspace before starting the development server.'));
      return;
    }
    const scope = this.getInstanceScopeId();
    const config = await ensureConfigResolved({ binPath: this.getBinPath(), configRoot: this.getConfigPath() });
    if (!config.defaultsPath || !config.customPath || !config.merged || !config.dbInterface) {
      void vscode.window.showWarningMessage(l10nText('Configure the engine and the default database in res/server/kbengine.xml before starting.'));
      return;
    }
    const database = buildMysqlConnectionOptions(config.dbInterface);
    try {
      if (config.dbInterface.encrypt) {
        if (!await makeProbeOne(1500)(database.host, database.port)) throw new Error('Database port unavailable');
      } else {
        const mysql = await import('mysql2/promise');
        const connection = await mysql.createConnection({ ...database, connectTimeout: 1500 });
        connection.destroy();
      }
    } catch {
      const open = l10nText('Open engine configuration');
      const action = await vscode.window.showWarningMessage(l10nText('Database preflight failed for {host}:{port}. Check the service and the database settings.', {
        host: database.host, port: database.port
      }), open);
      if (action === open) await vscode.window.showTextDocument(vscode.Uri.file(config.customPath));
      return;
    }
    const node = config.merged.children.find(child => child.name === 'root') ?? config.merged;
    const dbmgr = node.children.find(child => child.name === 'dbmgr');
    const interfaces = dbmgr?.children.find(child => child.name === 'InterfacesServiceAddr');
    const requireInterfaces = interfaces?.children.find(child => child.name === 'enable')?.text.trim() !== 'false';
    const components = SERVER_COMPONENTS.filter(component => component.name !== 'bots' &&
      (component.name !== 'interfaces' || requireInterfaces));
    const missing = components.find(component => !fs.existsSync(this.getExecutablePath(component)));
    if (missing) {
      void vscode.window.showWarningMessage(l10nText('Engine executable missing: {component}', { component: missing.executable }));
      return;
    }
    const login = node.children.find(child => child.name === 'loginapp');
    const port = Number(login?.children.find(child => child.name === 'externalTcpPorts_min')?.text);
    const nic = login?.children.find(child => child.name === 'externalInterface')?.text.trim();
    const addresses = networkInterfaces();
    const ipv4 = Object.values(addresses).flat().filter(address => address?.family === 'IPv4');
    const host = (nic && (addresses[nic]?.find(address => address.family === 'IPv4')?.address ??
      ipv4.find(address => address?.address === nic)?.address)) || '127.0.0.1';
    if (scope !== this.getInstanceScopeId()) return;
    const key = buildServerKey('loginapp', DEFAULT_TARGET_ID, scope);
    const canProbe = Number.isInteger(port) && port > 0 && port <= 65535;
    if (canProbe && !this.runningServers.get(key) && await makeProbeOne(600)(host, port)) {
      void vscode.window.showWarningMessage(l10nText('Login port {port} is already in use. Stop or adopt the existing server before starting.', { port }));
      return;
    }
    if (scope !== this.getInstanceScopeId()) return;
    this.developmentLoginPendingScope = scope;
    this._onDidChangeStatus.fire();
    const report = await this.startTargetGroup(components.map(component => ({
      component: component.name,
      ...(component.name === 'dbmgr' && requireInterfaces ? { dependsOn: ['machine', 'interfaces'] } : {})
    })));
    const instance = this.runningServers.get(key);
    if (!instance || report.outcomes.some(target => target.outcome !== 'started' && target.outcome !== 'already-running' && target.outcome !== 'probe-ready')) {
      void vscode.window.showWarningMessage(l10nText('Development server startup failed. Check the failed targets in the Servers view.'));
      return;
    }
    const deadline = Date.now() + READINESS_WAIT_TIMEOUT_MS;
    while (canProbe && scope === this.getInstanceScopeId() && this.runningServers.get(key) === instance && Date.now() < deadline) {
      if (instance.status === ServerStatus.Running && await probeLoginappReady(host, port) &&
          this.runningServers.get(key) === instance && instance.status === ServerStatus.Running) {
        this.verifiedLoginInstance = instance;
        this._onDidChangeStatus.fire();
        void vscode.window.showInformationMessage(l10nText('Development server accepts logins at {host}:{port}.', { host, port }));
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    void vscode.window.showWarningMessage(l10nText('Development server login readiness could not be verified. Check LoginApp and its startup logs.'));
  }

  async startAutoComponents(): Promise<TargetGroupReport> {
    const config = vscode.workspace.getConfiguration('kbengine');
    const autoStart: string[] = config.get('autoStart', ['machine', 'logger', 'dbmgr']);

    // Filtering by component declaration order is the stable base order; within the group-launch face resolveLaunchOrder still orders by
    // dependencies (downstream no longer launches when a machine/process fails). dependsOn defaults to the component standard chain.
    const componentsToStart = SERVER_COMPONENTS
      .filter(c => autoStart.includes(c.name))
      .sort((a, b) => a.order - b.order);

    return this.startTargetGroup(
      componentsToStart.map(component => ({ component: component.name }))
    );
  }

  /**
   * IDE-UX-011: adopt engine components that were started outside the IDE (for
   * example by a project start script). A process-table scan matches component
   * executables plus the engine's --gus/--cid argument signature (or a command
   * line under the configured bin path); each candidate is liveness-checked and
   * registered as a Running instance. The first match per component takes the
   * component's default instance key, so the start entry reports
   * already-running instead of relaunching the same instance; extra matches
   * become named `ext<pid>` instances. Adopted entries carry no child process
   * handle — the IDE cannot tap their output streams, and their log face
   * records the adoption facts instead (tests inject pre-scanned rows).
   */
  async adoptExternalServers(options?: { scan?: ProcessScanRow[] }): Promise<{ adopted: RunningServer[] }> {
    const rows = options?.scan ?? await listProcesses();
    const binPath = this.getBinPath();
    const configPath = this.getConfigPath();
    const launchProfile = this.getActiveProfileLaunchRoots();
    const scopeId = instanceScopeId(launchProfile?.profileId ?? null, configPath || null);
    const adopted: RunningServer[] = [];

    for (const component of SERVER_COMPONENTS) {
      const candidates = matchComponentProcesses(rows, component.executable, { binPath })
        .filter(row => this.isPidAlive(row.pid));
      if (candidates.length === 0) {
        continue;
      }
      // An IDE-managed instance of this component in the current scope wins:
      // adopting over it would shadow a process record the IDE actually owns.
      const currentScopeKey = buildServerKey(component.name, DEFAULT_TARGET_ID, scopeId);
      if (this.runningServers.has(currentScopeKey)) {
        continue;
      }
      candidates.forEach((row, index) => {
        const targetId = index === 0 ? DEFAULT_TARGET_ID : `ext${row.pid}`;
        const serverKey = buildServerKey(component.name, targetId, scopeId);
        if (this.runningServers.has(serverKey)) {
          return;
        }
        const runningServer: RunningServer = {
          component,
          targetId,
          process: null,
          adopted: true,
          commandLine: row.args,
          pid: row.pid,
          status: ServerStatus.Running,
          startTime: new Date(),
          logs: [],
          binPath,
          configPath,
          profileId: launchProfile?.profileId ?? null,
          scopeId,
          key: serverKey
        };
        this.runningServers.set(serverKey, runningServer);
        adopted.push(runningServer);
        this.log(component, RuntimeLogLevel.INFO,
          `接管外部实例: ${component.displayName} pid ${row.pid}（IDE 外启动,输出流未接管;引擎自身日志在资产 logs 目录）`);
        this.log(component, RuntimeLogLevel.INFO, `  命令行: ${row.args || '(不可得)'}`);
      });
    }

    if (adopted.length > 0) {
      this.log(SERVER_COMPONENTS[0], RuntimeLogLevel.INFO, `接管完成: 共 ${adopted.length} 个实例入册（启动入口对已接管组件报已在运行,不重复拉起）`);
    } else {
      this.log(SERVER_COMPONENTS[0], RuntimeLogLevel.INFO, '未发现可接管的外部引擎进程（组件名+引擎参数签名双条件,零误报时零接管）');
    }
    this._onDidChangeStatus.fire();
    return { adopted };
  }

  /** Liveness gate for adoption candidates: the ps snapshot may be stale */
  private isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Readiness view: compress the registration table into the minimal face the dependency readiness check needs (RUN-005/006)
   */
  private dependencyReadyView(scopeId: string): Map<string, DependencyReadyState> {
    const view = new Map<string, DependencyReadyState>();
    this.runningServers.forEach((server, key) => {
      if (server.scopeId !== scopeId) return;
      view.set(key, { status: server.status, readinessGivenUp: server.readinessGivenUp });
    });
    return view;
  }

  /**
   * Wait until a set of direct dependencies is all "registered and Running" (RUN-006). Returns on failure:
   * - a dependency judged failed/skipped in-group (failedKeys)
   * - a dependency launched then exited (registered → unregistered)
   * - a dependency gave up the readiness wait (RUN-004, stuck at Starting)
   * For out-of-group dependencies never ready, wait up to the timeoutMs cap (default 60s, null disables).
   */
  private async waitForTargetDependencies(
    scopeId: string,
    deps: readonly string[],
    failedKeys: ReadonlySet<string>,
    options: { intervalMs?: number; timeoutMs?: number | null }
  ): Promise<{ ok: true } | { ok: false; reason: 'dependency-failed' | 'dependency-timeout'; dependency: string }> {
    if (deps.length === 0) {
      return { ok: true };
    }
    const intervalMs = options.intervalMs ?? 250;
    const deadline = options.timeoutMs === null || options.timeoutMs === undefined
      ? Number.POSITIVE_INFINITY
      : Date.now() + options.timeoutMs;
    const seenPresent = new Set<string>();
    // The polling start first registers the currently registered dependencies: out-of-group dependencies long since Running are outside the
    // "was registered then vanished" failure-observation scope, and are handled directly by the readiness check
    const initial = this.dependencyReadyView(scopeId);
    for (const dep of deps) {
      if (initial.get(dep) || (dep.indexOf('#') < 0 && [...initial.keys()].some(key => keyMatchesBase(key, dep) || key.startsWith(`${dep}#`)))) {
        seenPresent.add(dep);
      }
    }
    for (;;) {
      const view = this.dependencyReadyView(scopeId);
      for (const dep of deps) {
        if (failedKeys.has(dep)) {
          return { ok: false, reason: 'dependency-failed', dependency: dep };
        }
        const entry = view.get(dep)
          ?? (dep.indexOf('#') < 0
            ? [...view.entries()].find(([key]) => keyMatchesBase(key, dep) || key.startsWith(`${dep}#`))?.[1]
            : undefined);
        if (entry && entry.readinessGivenUp) {
          return { ok: false, reason: 'dependency-failed', dependency: dep };
        }
        if (entry) {
          seenPresent.add(dep);
        } else if (seenPresent.has(dep)) {
          // Was registered then unregistered: the dependency process has exited
          return { ok: false, reason: 'dependency-failed', dependency: dep };
        }
      }
      if (deps.every(dep => isDependencySatisfied(dep, view))) {
        return { ok: true };
      }
      if (Date.now() >= deadline) {
        return { ok: false, reason: 'dependency-timeout', dependency: deps.find(dep => !isDependencySatisfied(dep, view)) ?? deps[0] };
      }
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
  }

  /**
   * Launch a set of targets in dependency-ready order (RUN-006): first a topological ordering (cycle → zero launches + cycle report);
   * each target waits until all direct dependencies are "registered and Running" before launching; on an upstream failure (exit/gave-up
   * readiness wait/launch failure/in-group skip) dependent later launches do not continue — failure propagates along the group.
   * dependsOn defaults to the component-declared standard chain and can be overridden explicitly (custom launch graphs/tests).
   */
  async startTargetGroup(
    requests: readonly GroupTargetRequest[],
    options?: { dependencyTimeoutMs?: number | null; readinessTimeoutMs?: number | null }
  ): Promise<TargetGroupReport> {
    const resolved: Array<{
      key: string;
      componentName: string;
      targetId: string;
      component: ServerComponent;
      dependsOn: readonly string[];
      readinessProbe?: (() => Promise<boolean>) | null;
    }> = [];
    const unknown: Array<{ key: string; componentName: string; targetId: string }> = [];
    for (const request of requests) {
      const targetId = request.targetId ?? DEFAULT_TARGET_ID;
      const component = SERVER_COMPONENTS.find(item => item.name === request.component);
      if (!component) {
        unknown.push({ key: buildServerKey(request.component, targetId), componentName: request.component, targetId });
        continue;
      }
      resolved.push({
        key: buildServerKey(component.name, targetId),
        componentName: component.name,
        targetId,
        component,
        dependsOn: request.dependsOn ?? component.dependsOn ?? [],
        readinessProbe: request.readinessProbe
      });
    }
    if (unknown.length > 0) {
      const outcomes = unknown.map(item => ({
        key: item.key, component: item.componentName, targetId: item.targetId, outcome: 'not-found' as const
      }));
      this.recordOutcomes(outcomes);
      return { outcomes };
    }

    const specs: LaunchTargetSpec[] = resolved.map(target => ({ key: target.key, dependsOn: target.dependsOn }));
    const order = resolveLaunchOrder(specs);
    if (!order.ok) {
      return { cycle: order.cycle, outcomes: [] };
    }

    const scopeId = this.getInstanceScopeId();
    const byKey = new Map(resolved.map(target => [target.key, target]));
    const failedKeys = new Set<string>();
    const outcomes: TargetOutcome[] = [];
    for (const key of order.order) {
      const target = byKey.get(key) as typeof resolved[number];
      // Registered targets are not restarted (RUN-008 single-target retry convention): report already-running as-is,
      // healthy registered instances keep their process record and pid.
      // Exception (IDE-UX-005): a registered-but-timed-out live instance
      // re-probes instead of falling back to a meaningless already-running.
      // IDE-UX-007: the check is scope-exact — a same-named instance from a
      // different project (different key) never answers for this target.
      if (scopeId !== this.getInstanceScopeId()) {
        outcomes.push({ key, component: target.componentName, targetId: target.targetId, outcome: 'spawn-failed' });
        break;
      }
      const scopedKey = buildServerKey(target.componentName, target.targetId, scopeId);
      if (this.runningServers.has(scopedKey)) {
        const entry = this.runningServers.get(scopedKey);
        if (entry && entry.status === ServerStatus.Starting && entry.readinessGivenUp === 'timeout') {
          outcomes.push(await this.reprobeRegisteredTarget(
            scopedKey, target.componentName, target.targetId, target.readinessProbe
          ));
          continue;
        }
        outcomes.push({ key: scopedKey, component: target.componentName, targetId: target.targetId, outcome: 'already-running' });
        continue;
      }
      const wait = await this.waitForTargetDependencies(scopeId, target.dependsOn, failedKeys, {
        timeoutMs: resolveDependencyWaitDeadline(options?.dependencyTimeoutMs)
      });
      if (!wait.ok) {
        failedKeys.add(key);
        outcomes.push({
          key, component: target.componentName, targetId: target.targetId,
          outcome: wait.reason, dependency: wait.dependency
        });
        continue;
      }
      const started = scopeId === this.getInstanceScopeId() && await this.startComponent(target.component, {
        targetId: target.targetId,
        readinessTimeoutMs: options?.readinessTimeoutMs,
        readinessProbe: target.readinessProbe
      });
      if (!started) {
        failedKeys.add(key);
        outcomes.push({ key, component: target.componentName, targetId: target.targetId, outcome: 'spawn-failed' });
        continue;
      }
      outcomes.push({ key, component: target.componentName, targetId: target.targetId, outcome: 'started' });
    }
    this.recordOutcomes(outcomes);
    return { order: order.order, outcomes };
  }

  /**
   * IDE-UX-005: re-probe a registered instance whose readiness wait timed out
   * while the process is still alive (no restart — the timeout-side supplement
   * to RUN-008). Probe passes: status flips to Running and the timeout mark is
   * cleared (outcome probe-ready). Probe fails: honest probe-still-starting
   * (process alive, stays Starting), recorded into the failed table for
   * another retry. User-visible outcome reporting belongs to the command
   * layer; this method only writes the component log.
   */
  private async reprobeRegisteredTarget(
    key: string,
    componentName: string,
    targetId: string,
    requestProbe?: (() => Promise<boolean>) | null
  ): Promise<TargetOutcome> {
    const component = SERVER_COMPONENTS.find(item => item.name === componentName) as ServerComponent;
    const base = { key, component: componentName, targetId };
    const probe = requestProbe ?? createComponentReadinessProbe(componentName);
    if (!probe) {
      this.log(component, RuntimeLogLevel.WARNING,
        `${component.displayName} 重新探测无可用探针(telnet 目标未配置),保持 Starting`);
      return { ...base, outcome: 'probe-still-starting' };
    }
    const ready = await probe();
    const entry = this.runningServers.get(key);
    if (ready && entry) {
      entry.status = ServerStatus.Running;
      entry.readinessGivenUp = undefined;
      this._onDidChangeStatus.fire();
      this.log(component, RuntimeLogLevel.INFO, `${component.displayName} 重新探测通过,标记 Running`);
      return { ...base, outcome: 'probe-ready' };
    }
    this.log(component, RuntimeLogLevel.WARNING,
      `${component.displayName} 重新探测仍未就绪(进程存活,探针未通过),保持 Starting`);
    return { ...base, outcome: 'probe-still-starting' };
  }

  /**
   * AUD-038 (R2-F14): register a set of group-launch outcomes into the failure table — failed outcomes (spawn-failed/
   * dependency-failed/dependency-timeout/not-found/probe-still-starting) are kept
   * for the command layer to pick retries, and cleared when a target turns started/already-running/probe-ready
   * (no longer a failed target).
   */
  private recordOutcomes(outcomes: readonly TargetOutcome[]): void {
    for (const outcome of outcomes) {
      if (outcome.outcome === 'started' || outcome.outcome === 'already-running' || outcome.outcome === 'probe-ready') {
        this.failedTargets.delete(outcome.key);
      } else {
        this.failedTargets.set(outcome.key, outcome);
      }
    }
  }

  /**
   * AUD-038 (R2-F14): currently retryable failed targets (component/instance/failure reason); the command layer
   * presents the selection list from this; failure reasons are faithfully the outcomes registered by startTargetGroup.
   */
  getFailedTargetsForRetry(): TargetOutcome[] {
    return Array.from(this.failedTargets.values());
  }

  /**
   * Single-target retry (RUN-008): only acts on failed targets (spawn-failed/dependency-failed/
   * dependency-timeout); registered targets report already-running as-is without restart; already-ready
   * other instances are outside the retry face, with pid and records unchanged.
   */
  async retryTarget(
    request: GroupTargetRequest,
    options?: { dependencyTimeoutMs?: number | null; readinessTimeoutMs?: number | null }
  ): Promise<TargetOutcome> {
    const report = await this.startTargetGroup([request], options);
    return report.outcomes[0];
  }

  /**
   * Stop all components
   */
  async stopAll(): Promise<void> {
    const running = Array.from(this.runningServers.entries());

    // Stop in reverse launch order
    running.sort((a, b) => b[1].component.order - a[1].component.order);

    for (const [name] of running) {
      await this.stopComponent(name);
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }

  /**
   * Get all server states
   */
  getAllServers(): ServerComponent[] {
    return SERVER_COMPONENTS;
  }

  /**
   * Get running servers
   */
  getRunningServers(): Map<string, RunningServer> {
    return this.runningServers;
  }

  /**
   * IDE-UX-007: the current instance scope (active profile + resolved config
   * root), same derivation startComponent uses at registration time
   */
  getInstanceScopeId(): string {
    const profile = this.getActiveProfileLaunchRoots();
    return instanceScopeId(profile?.profileId ?? null, this.getConfigPath() || null);
  }

  /**
   * IDE-UX-007: every registered instance of a component across all scopes —
   * the tree/attach faces iterate this to distinguish same-named instances
   * started under different projects/profiles
   */
  getComponentInstances(componentName: string): RunningServer[] {
    return [...this.runningServers.values()].filter(server => server.component.name === componentName);
  }

  /**
   * IDE-UX-013: recent unexpected exits, newest first — the tree face turns
   * each into a failed-state row whose click opens that launch's logs.
   */
  getFailedLaunches(): FailedLaunchRecord[] {
    return [...this.failedLaunches.values()].sort((a, b) => b.at.getTime() - a.at.getTime());
  }

  /**
   * Show a component's output channel
   */
  showComponentLogs(componentName: string): boolean {
    const component = SERVER_COMPONENTS.find(item => item.name === componentName);
    if (!component) {
      return false;
    }

    const outputChannel = this.getOutputChannel(component);
    this.logHub.getRetained()
      .filter(event => event.component === componentName)
      .forEach(event => outputChannel.appendLine(event.text));
    outputChannel.show(true);
    return true;
  }

  /**
   * Get server state; targetId picks the instance
   */
  getServerStatus(componentName: string, targetId?: string): ServerStatus {
    const serverKey = targetId ? buildServerKey(componentName, targetId) : componentName;
    const server = this.runningServers.get(serverKey);
    return server?.status || ServerStatus.Stopped;
  }

  /**
   * Restart a component; targetId picks the instance
   */
  async restartComponent(componentName: string, targetId?: string): Promise<boolean> {
    await this.stopComponent(componentName, targetId);
    await new Promise(resolve => setTimeout(resolve, 1000));

    const component = SERVER_COMPONENTS.find(c => c.name === componentName);
    if (!component) {
      return false;
    }

    return this.startComponent(component, targetId === undefined ? undefined : { targetId });
  }

  /**
   * Clean up resources (idempotent: UI-7 — extension.ts once called this twice in a row; after the guard a second call short-circuits,
   * no longer releasing processManager/the event bus twice)
   */
  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    await this.processManager.dispose();
    this.logSubscriptions.forEach(dispose => dispose());
    this.outputChannels.forEach(channel => channel.dispose());
    this.runningServers.clear();
    this._onDidChangeStatus.dispose();
  }
}
