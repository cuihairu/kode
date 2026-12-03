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
 * KBEngine 服务器组件信息
 */
export interface ServerComponent {
  name: string;
  displayName: string;
  executable: string;
  defaultArgs?: string[];
  order: number;
  required: boolean;
  description: string;
  /** 直接依赖(RUN-005):依赖键为组件名;组外依赖不参与排序,运行期就绪判定拦截 */
  dependsOn?: readonly string[];
}

/**
 * KBEngine 服务器组件定义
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
 * 服务器进程状态
 */
export enum ServerStatus {
  Stopped = 'stopped',
  Starting = 'starting',
  Running = 'running',
  Stopping = 'stopping',
  Error = 'error'
}

/**
 * 运行中的服务器信息
 */
export interface RunningServer {
  component: ServerComponent;
  /** 实例标识(RUN-001):默认实例为 DEFAULT_TARGET_ID,显式命名的多实例各自持有 */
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
   * 启动解析快照(PRJ-012):本实例启动那一刻实际使用的引擎 bin 与配置根
   * 及当时活动 profile 的稳定 ID(无 profile 为 null)。启动时一次写定,
   * 此后 profile 切换不改变已运行实例的身份——下一次启动才用新选择。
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
  /** 就绪等待放弃原因(RUN-004):超时/取消后等待终止,状态保持 Starting,绝不误标 Running */
  readinessGivenUp?: 'timeout' | 'cancelled';
  /** 就绪等待取消柄(RUN-004):stopComponent 置位,等待轮询即终止 */
  readinessCancel?: { aborted: boolean };
}

/**
 * 多实例目标 ID(RUN-001):省略 targetId 的启动走默认实例,登记键保持纯
 * 组件名,UI 树/命令/调试注入等既有调用面零变化;显式命名的实例登记键
 * 为 `组件名#targetId`,同组件多实例互不覆盖进程记录。
 */
export const DEFAULT_TARGET_ID = 'default';

/**
 * kbengine.binPath 默认值(CFG-01):零配置时假设引擎二进制在工作区自身
 * `<ws>/kbe/bin/server`;不在盘时回落 detectBinPath 扫描(标准布局 assets
 * 与 kbe/ 兄弟目录等候选),扫描也落空返回空串由启动检查链报警。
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
/** 就绪等待默认上限(RUN-004):到期放弃等待并报告 target;null 可显式关闭 */
const READINESS_WAIT_TIMEOUT_MS = 60000;

/** 依赖等待截止毫秒数(与 READINESS_WAIT_TIMEOUT_MS 同源):显式 null = 无限
 * 等待(与 waitForTargetDependencies 的 null 契约一致),undefined = 默认 60s。
 * startTargetGroup 用此收束,不用 `??` 以免把显式 null 改写成默认值。 */
export function resolveDependencyWaitDeadline(
  dependencyTimeoutMs: number | null | undefined,
  defaultMs: number = READINESS_WAIT_TIMEOUT_MS
): number | null {
  return dependencyTimeoutMs === null ? null : (dependencyTimeoutMs ?? defaultMs);
}

/**
 * 组启动请求(RUN-006):component=组件名,targetId=实例(dependsOn 缺省取
 * 组件声明链,可显式覆盖;readinessProbe 透传 startComponent 注入口)
 */
export interface GroupTargetRequest {
  component: string;
  targetId?: string;
  dependsOn?: readonly string[];
  readinessProbe?: (() => Promise<boolean>) | null;
}

/** 组启动单目标结局(already-running=目标已在册,不重启如实上报;probe-*=IDE-UX-005 超时实例重探测) */
export type TargetOutcomeKind = 'started' | 'already-running' | 'probe-ready' | 'probe-still-starting' | 'dependency-failed' | 'dependency-timeout' | 'spawn-failed' | 'not-found';

export interface TargetOutcome {
  key: string;
  component: string;
  targetId: string;
  outcome: TargetOutcomeKind;
  /** 未启动时的责任依赖键 */
  dependency?: string;
}

/** 组启动报告:环时零启动只报环路径 */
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
 * 组件就绪探针(RUN-003):配置开了 telnet 的组件用其目标端口做真实 TCP
 * 连通探针(makeProbeOne 真套接字),探针通过才推进 Running;无匹配目标
 * (未开 telnet/端口无效)不猜端口,返回 undefined 回落固定宽限期。
 * getTargets 可注入(测试)。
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
 * 进程启动端口(docs/redesign.md L2):默认实现透传 child_process.spawn,
 * 生产行为不变;测试可注入记录型/故障注入型 runner,或与
 * tests/sim/fakeComponentBin 的假组件二进制组合做真实进程编排。
 * detached(RUN-007):POSIX 下建进程组,停止时可全组终止。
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
  // WIN-2:.cmd/.bat 经 cmd /c(见 spawnProcess),其余原样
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
 * KBEngine 服务器管理器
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
  // AUD-038(R2-F14):组启动的失败目标登记(供命令层选择重试)。键=buildServerKey;
  // 目标转为 started/already-running 时清除(不再是失败),失败结局保留原因。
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
      // POSIX 下设进程组长:停止时负 pid 杀全组(RUN-007);Windows 走 taskkill 树杀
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
   * 活动 profile 的启动覆盖(PRJ-012):按稳定 ID 读当前选择(读时解析,
   * 不缓存——profile 切换后下一次启动自然生效,已运行实例不受影响)。
   * engineRoot 非空 → bin/server 推导 binPath(engineRoot 即引擎安装根,
   * 2026-11-24 语义:kbe 目录本身);assetsRoot 非空 → 配置根;字段为空不覆盖
   * 该项,如实回落设置/发现链。无选择/极简装配无 memento/记录已删(陈旧
   * 选择)都返回 null。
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
   * 获取 KBEngine 二进制路径
   */
  getBinPath(): string {
    // 活动 profile 的引擎根优先(显式选择优先于设置与自动发现)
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
      // 未配置(设置值为空):落默认值字面量(CFG-01),走「探测 → 回退扫描」
      binPath = KBENGINE_BIN_PATH_DEFAULT;
    }

    // CFG-01 三分支:未配置(或恰好等于默认值字面量)时默认值只是首选
    // 候选——落盘探测通过直接生效;探测失败回落 detectBinPath 扫描;
    // 扫描也落空返回空串,由启动检查链给出「找不到引擎」报警。
    // 用户显式配置的非默认值保持权威:探测失败不覆盖为扫描结果。
    const isExplicit = binPath.length > 0 && binPath !== KBENGINE_BIN_PATH_DEFAULT;

    // 解析变量
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    const hadPlaceholder = /\$\{(workspaceFolder|env:[^}]+)\}/.test(binPath);
    binPath = binPath
      .replace(/\$\{workspaceFolder\}/g, workspaceFolder)
      .replace(/\$\{env:(.+?)\}/g, (_, envVar) => process.env[envVar] || '');
    // WIN-3:占位符拼出的混合分隔符归一(同 getConfigPath:仅 win32 盘符锚定,
    // `/bin` 类 POSIX 根结果与纯设置值不触碰)。
    if (hadPlaceholder && binPath && process.platform === 'win32' && /^[A-Za-z]:[\\/]/.test(binPath)) {
      binPath = path.normalize(binPath);
    }
    // 相对值以仓库根为基准(不许假设 cwd);无根可锚 → 空串。
    // 绝对判定含 win32 语义:Linux/macOS 主机上 path.isAbsolute 对
    // `D:\...` 判假会把 Windows 风格 binPath 锚到 workspace 根下。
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
   * 自动检测 KBEngine 二进制路径
   */
  private detectBinPath(): string {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceFolder) {
      return '';
    }

    // 批125 自动发现:引擎源码根锚点(entitydef.cpp / entity_table_mysql.cpp)
    // 命中时直接推导 kbe/bin/server,优先于逐个猜兄弟目录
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
   * 获取配置文件路径:原值(默认或显式)以引擎装载探针验收,未通过时用
   * 发现兜底(约定 → 记忆选择 → 唯一深扫描,批128);都失败则原样返回,
   * 让启动检查链给出带期望形态的报错
   */
  getConfigPath(): string {
    // 活动 profile 的资产根优先:所选 profile 的配置根是权威输入,探针未
    // 通过也不回落工作区发现(回落会静默启动到别的 profile 的配置上)
    const profileConfigPath = this.getActiveProfileLaunchRoots()?.configPath;
    if (profileConfigPath) {
      return profileConfigPath;
    }

    const config = vscode.workspace.getConfiguration('kbengine');
    let configPath = config.get<string>('assetsRoot', '');

    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    const hadPlaceholder = configPath.includes('${workspaceFolder}');
    configPath = configPath.replace(/\$\{workspaceFolder\}/g, workspaceFolder);
    // WIN-3:占位符后的字面量后缀用 / 拼接(如 ${workspaceFolder}/server)——
    // 仅 win32 且盘符锚定才归一(`/bin` 这类 POSIX 根结果保持原样)。
    if (
      hadPlaceholder &&
      configPath &&
      process.platform === 'win32' &&
      /^[A-Za-z]:[\\/]/.test(configPath)
    ) {
      configPath = path.normalize(configPath);
    }
    // 相对值以仓库根为基准(不许假设 cwd);无根可锚 → 空串(启动检查链报「未配置」)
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
      // KBE_ROOT = 引擎安装根(kbe 目录本身,2026-11-24 语义):引擎按此
      // 装载 res。显式 KBE_ROOT 环境变量优先(上面 detectKbeRoot 已取)。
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
   * 获取可执行文件的完整路径
   */
  getExecutablePath(component: ServerComponent): string {
    const binPath = this.getBinPath();
    const isWindows = process.platform === 'win32' && !usesPosixPath(binPath);
    if (!isWindows) {
      return joinWorkspacePath(binPath, component.executable);
    }
    // WIN-2:真实引擎是 .exe(优先);自定义/测试组件常为 .cmd——存在性探测,
    // 两者都缺回退 .exe 保持「找不到可执行文件」报错口径(serverManagerRunner
    // 的纯 derive 单测在空 binPath 下仍得 .exe)。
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
   * 获取输出通道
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
   * 启动单个组件;options.targetId 指定实例(默认实例键=纯组件名),
   * options.readinessProbe 覆盖默认探针(null 显式关闭,回落宽限期),
   * options.readinessTimeoutMs 等待上限(null 显式关闭,默认 60s),
   * options.cancel 取消柄(置位即放弃等待,stopComponent 亦会置位)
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

    // 检查可执行文件是否存在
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

    // KR-AUD-48:目录存在性用单次 statSync 判定(入 try)——原 existsSync+
    // statSync 两段式在检查间隙目录被删/被换时 statSync 会裸抛给调用方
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

    // 批127:引擎期望的 res/server/kbengine.xml 不在时不拦截启动(引擎可能
    // 有别的取法),但在输出通道留可见警告,用户可把日志贴回来定位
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
      // DBG-004 等待连接模式:默认实例按端口表带 KODE_DEBUGPY_WAIT_PORT,
      // 入口脚本引导块读到即 listen+wait_for_client(不依赖启动后 telnet
      // 注入);命名实例不带(逐实例口由启动联动窗口分配,等待模式暂不
      // 覆盖,如实记录在模块头注记)。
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
        // 启动解析快照(PRJ-012):此刻的引擎/配置根与活动 profile,切换不回溯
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
   * 就绪等待放弃(RUN-004):报告对应 target 后等待终止,状态保持 Starting,
   * 绝不误标 Running;取消类只记日志(用户发起,不再弹窗惊扰)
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
   * 停止单个组件;targetId 指定实例(省略时 componentName 即登记键,
   * stopAll 传入的复合键原样命中)。IDE-UX-007:查找先命中当前作用域
   * 的实例,再走登记表的唯一回退;进程按实例自带的登记键精确停止。
   */
  async stopComponent(componentName: string, targetId?: string): Promise<boolean> {
    const base = targetId ? buildServerKey(componentName, targetId) : componentName;
    const runningServer =
      this.runningServers.get(buildServerKey(componentName, targetId ?? DEFAULT_TARGET_ID, this.getInstanceScopeId())) ??
      this.runningServers.get(base);
    if (!runningServer) {
      return false;
    }
    // RUN-004:停止即取消就绪等待,先翻柄再发信号(等待轮询即刻终止)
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
   * 启动所有配置的组件(IDE-AUD-037/R2-F13):统一走 startTargetGroup 依赖
   * 就绪图,不再逐个盲目顺序启动——machine 启动失败/未就绪时,依赖它的
   * logger/dbmgr 等后续组件不再继续(失败沿组传染,旧序只记 false 仍继续)。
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

    // 按组件声明序过滤作为稳定底序;组启动面内 resolveLaunchOrder 仍按依赖
    // 定序(机器/进程失败时下游不再启动)。dependsOn 缺省取组件标准链。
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
   * 就绪视图:把登记表压成依赖就绪判定所需的最小面(RUN-005/006)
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
   * 等一组直接依赖全部「在册且 Running」(RUN-006)。失败即返回:
   * - 依赖被组内判定失败/跳过(failedKeys)
   * - 依赖启动过又退出(在册→不在册)
   * - 依赖放弃就绪等待(RUN-004,停在 Starting)
   * 组外依赖若始终未就绪,等到 timeoutMs 上限(缺省 60s,null 关闭)。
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
    // 轮询起点先登记一遍当前在册依赖:组外早已 Running 的依赖不在"曾在册
    // 又消失"的失败观测范围内,直接按就绪判定处理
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
          // 曾在册又不在册:依赖进程已退出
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
   * 按依赖就绪顺序启动一组目标(RUN-006):先拓扑定序(环→零启动+环报告);
   * 逐目标等全部直接依赖「在册且 Running」才启动,前置失败(退出/放弃就绪
   * 等待/启动失败/组内跳过)时依赖它的后续启动不继续,失败沿组传染。
   * dependsOn 缺省取组件声明的标准链,可显式覆盖(自定义启动图/测试)。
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
      // 在册目标不重启(RUN-008 单目标重试口径):如实报 already-running,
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
   * AUD-038(R2-F14):登记一组组启动结局到失败表——失败结局(spawn-failed/
   * dependency-failed/dependency-timeout/not-found/probe-still-starting)保留
   * 供命令层选择重试,目标转为 started/already-running/probe-ready 时清除
   * (不再是失败目标)。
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
   * AUD-038(R2-F14):当前可重试的失败目标(组件/实例/失败原因),命令层
   * 以此呈现选择清单;失败原因如实为 startTargetGroup 登记的结局。
   */
  getFailedTargetsForRetry(): TargetOutcome[] {
    return Array.from(this.failedTargets.values());
  }

  /**
   * 单目标重试(RUN-008):只作用失败 target(spawn-failed/dependency-failed/
   * dependency-timeout),在册目标如实报 already-running 不重启,已就绪的
   * 其他实例不在重试面内、pid 与记录保持不变。
   */
  async retryTarget(
    request: GroupTargetRequest,
    options?: { dependencyTimeoutMs?: number | null; readinessTimeoutMs?: number | null }
  ): Promise<TargetOutcome> {
    const report = await this.startTargetGroup([request], options);
    return report.outcomes[0];
  }

  /**
   * 停止所有组件
   */
  async stopAll(): Promise<void> {
    const running = Array.from(this.runningServers.entries());

    // 按启动顺序的逆序停止
    running.sort((a, b) => b[1].component.order - a[1].component.order);

    for (const [name] of running) {
      await this.stopComponent(name);
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }

  /**
   * 获取所有服务器状态
   */
  getAllServers(): ServerComponent[] {
    return SERVER_COMPONENTS;
  }

  /**
   * 获取运行中的服务器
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
   * 显示组件对应的输出通道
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
   * 获取服务器状态;targetId 指定实例
   */
  getServerStatus(componentName: string, targetId?: string): ServerStatus {
    const serverKey = targetId ? buildServerKey(componentName, targetId) : componentName;
    const server = this.runningServers.get(serverKey);
    return server?.status || ServerStatus.Stopped;
  }

  /**
   * 重启组件;targetId 指定实例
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
   * 清理资源(幂等:UI-7——extension.ts 曾连调两次,守卫后二次调用短路,
   * 不再重复释放 processManager/事件总线)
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
