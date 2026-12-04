/**
 * Attach right at debug launch (user order 2026-10-27 item 3, research already done, implemented as ordered):
 * the kbengine.debug.autoDebugpy (default false) trio --
 * (a) kbengine.python.debugpySync command: check the system pip debugpy version against the
 *     engine target Python (pythonTarget.ts resolution: explicit setting > engine binary scan,
 *     no longer one-size-fits-all with the global constant 3.12.13 -- DBG-COMPAT-01/02); once
 *     compatible, copy the package into <assets>/scripts/common/debugpy/
 *     (python_app.cpp:167 puts that directory first in the engine module search path; site_import=0
 *     does not affect the sys.path head insertion; scripts/common is already an engine-conventioned directory);
 * (b) after server start succeeds, connect per component over telnet and inject at the :python layer
 *     `import debugpy; debugpy.listen(("127.0.0.1", <port>))`;
 * (c) updateLaunchJson generates one debugpy attach config per component (localRoot=
 *     workspaceFolder, see debugConfig.ts generateLaunchConfigurations).
 *
 * Injection timing = the moment the component telnet is ready. Limitation (written honestly into docs/tick): the
 * injection goes through the telnet python layer, by which time entitydef loading / the early config phase is
 * over -- early breakpoints are covered by the DBG-004 wait-at-startup mode (debugpyWaitAtStartup.ts: entry-script
 * bootstrap block listen+wait_for_client, does not depend on this injection).
 * The injection never occupies the panel's persistent telnet session: each run builds a short-lived client, connect-inject-disconnect,
 * and the panel session never notices. One component failing only logs to LogHub, never blocks startup nor throws at the caller.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { KBEngineTelnetClient, type TelnetClientEvents } from './backend/telnetClient';
import {
  PYTHON_TARGET_SETTING,
  debugpyPolicyFor,
  debugpyVersionSatisfiesPolicy,
  pythonLineOf,
  type PythonTarget
} from './backend/pythonTarget';
import { resolveProfileInterpreter } from './profileInterpreter';
import type { TelnetTarget } from './telnetService';
import { killProcessTree, spawnProcess } from './backend/processManager';

/** Sync switch (kbengine.debug.autoDebugpy, default off: injection is explicit opt-in) */
export const AUTO_DEBUGPY_ENABLED_DEFAULT = false;

/**
 * debugpy listen port allocation table (one fixed port per component, avoiding the 31000-51000 telnet range and
 * engine ports; 5678 is the debugpy official default port, taken by baseapp first).
 */
export const DEBUGPY_PORT_TABLE: ReadonlyArray<{ component: string; port: number }> = [
  { component: 'baseapp', port: 5678 },
  { component: 'cellapp', port: 5679 },
  { component: 'loginapp', port: 5680 },
  { component: 'dbmgr', port: 5681 },
  { component: 'logger', port: 5682 }
];

export function debugpyPortFor(component: string): number | undefined {
  return DEBUGPY_PORT_TABLE.find(entry => entry.component === component)?.port;
}

/**
 * Named-instance port window (DBG-001): multiple instances of one component each hold their own port. 8 slots per
 * component starting at 5700 -- avoiding the 5678-5682 allocation table and the 31000-51000 engine telnet range;
 * the default instance keeps the allocation-table port and stays out of the window.
 */
export const DEBUGPY_INSTANCE_WINDOW_SIZE = 8;
export const DEBUGPY_INSTANCE_PORT_WINDOWS: ReadonlyArray<{ component: string; start: number }> = [
  { component: 'baseapp', start: 5700 },
  { component: 'cellapp', start: 5708 },
  { component: 'loginapp', start: 5716 },
  { component: 'dbmgr', start: 5724 },
  { component: 'logger', start: 5732 }
];

/**
 * Named-instance port allocation (DBG-001): take the first port inside the component window not already in taken --
 * registered instances of the same type get pairwise distinct ports; window exhausted (8 named instances of one
 * component) honestly returns undefined, caller logs and skips injection; off-table components have no window (undefined).
 */
export function allocateDebugpyInstancePort(component: string, taken: Iterable<number>): number | undefined {
  const window = DEBUGPY_INSTANCE_PORT_WINDOWS.find(entry => entry.component === component);
  if (!window) {
    return undefined;
  }
  const takenSet = new Set(taken);
  for (let offset = 0; offset < DEBUGPY_INSTANCE_WINDOW_SIZE; offset += 1) {
    const port = window.start + offset;
    if (!takenSet.has(port)) {
      return port;
    }
  }
  return undefined;
}

/** debugpy injection command (:python-layer expression, 127.0.0.1 reachable locally only) */
export function buildDebugpyListenCommand(port: number): string {
  return `import debugpy; debugpy.listen(("127.0.0.1", ${port}))`;
}

/** Read __version__ from the debugpy/__init__.py source text (on-disk version probe of the target directory) */
export function readDebugpyVersionFromSource(text: string): string | null {
  const match = text.match(/__version__\s*=\s*['"]([^'"]+)['"]/);
  return match ? match[1] : null;
}

/** workspaceState bookkeeping key (suffix appended per target directory; extraPaths/jsonc same method) */
export const DEBUGPY_SYNC_MANAGED_KEY = 'kbengine.debugpySync.managed';

/** Deadline for the interpreter running a single command (same rule as RUN-007 group kill): a hang no longer waits forever. */
let RUN_PYTHON_TIMEOUT_MS = 30_000;

/** Test injection point: overrides defaultRunPython's deadline in ms (production value 30s). */
export function setRunPythonTimeoutMsForTests(ms: number | null): void {
  RUN_PYTHON_TIMEOUT_MS = ms ?? 30_000;
}

/** Where the debugpy package should land: <assets>/scripts/common/debugpy (python_app.cpp:167) */
export function debugpyPackageDir(assetsRoot: string): string {
  return path.join(assetsRoot, 'scripts', 'common', 'debugpy');
}

export interface DebugpySyncDeps {
  /** Run a snippet of system Python code and capture stdout (injectable for tests; default python3 -> python) */
  runPython(code: string): Promise<{ stdout: string; exitCode: number | null }>;
  exists(candidate: string): boolean;
  readFileText(candidate: string): string;
  copyTree(from: string, to: string): Promise<void>;
}

/** Python snippet probing the system debugpy: failure/not-installed both mean non-zero exit + empty stdout;
 * the python field = the sync-source interpreter's own version (pydevd native extensions are compiled per CPython
 * version, check against the engine target line before syncing -- DBG-COMPAT-01 ABI rule) */
const LOCATE_DEBUGPY_CODE =
  'import json,os,sys\n' +
  'import debugpy\n' +
  'print(json.dumps({"version": debugpy.__version__, "dir": os.path.dirname(debugpy.__file__), ' +
  '"python": "%d.%d.%d" % sys.version_info[:3]}))\n';

/**
 * Sync-source candidates (DBG-003): the probe interpreter chain of syncDebugpyPackage -- the selected interpreter
 * (PRJ-004 resolution chain) ranks first, then PATH's python3/python; missing ones are not listed. The interpreter
 * the precheck points at stays the same one the sync pulls the package from, keeping the story coherent.
 */
export function debugpySyncSourceCandidates(interpreterPath: string | null): string[] {
  return interpreterPath ? [interpreterPath, 'python3', 'python'] : ['python3', 'python'];
}

export const defaultRunPython = async (code: string): Promise<{ stdout: string; exitCode: number | null }> => {
  const candidates = debugpySyncSourceCandidates(resolveProfileInterpreter().interpreterPath);
  for (const command of candidates) {
    const result = await new Promise<{ stdout: string; exitCode: number | null } | null>(resolve => {
      try {
        // WIN-3: the selected interpreter may be a .cmd shim (absolute path) -- a direct spawn is rejected
        // (EINVAL, CVE-2024-27980); run it through spawnProcess via cmd /c.
        const child = spawnProcess(command, ['-c', code], {
          windowsHide: true,
          // On POSIX set the process group leader: timeout group kill (negative pid signal) leaves no interpreter-spawned grandchildren
          detached: process.platform !== 'win32'
        });
        let stdout = '';
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          // The only spawn wrapper in the group with a timeout: an interpreter hang no longer waits forever,
          // group-kills (same rule as ProcessManager.killProcessTree) and honestly reports the timeout failure.
          void killProcessTree(child.pid ?? 0, 'SIGKILL', child);
          resolve({ stdout, exitCode: 124 });
        }, RUN_PYTHON_TIMEOUT_MS);
        child.stdout.on('data', chunk => {
          stdout += String(chunk);
        });
        child.on('error', error => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          // Only a missing interpreter (ENOENT) moves on to the next candidate; anything else returns as a failure state
          resolve((error as NodeJS.ErrnoException).code === 'ENOENT' ? null : { stdout, exitCode: 1 });
        });
        child.on('close', exitCode => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ stdout, exitCode });
        });
      } catch {
        resolve(null);
      }
    });
    if (result !== null) {
      return result;
    }
  }
  return { stdout: '', exitCode: -1 };
};

const defaultDeps: DebugpySyncDeps = {
  runPython: defaultRunPython,
  exists: candidate => fs.existsSync(candidate),
  readFileText: candidate => fs.readFileSync(candidate, 'utf8'),
  copyTree: async (from, to) => {
    fs.cpSync(from, to, { recursive: true, force: true });
  }
};

export type DebugpySyncStatus =
  | 'synced'
  | 'skipped-same'
  | 'skipped-user'
  | 'upgraded'
  | 'error';

export interface DebugpySyncResult {
  status: DebugpySyncStatus;
  message: string;
}

/**
 * (a) Sync the system debugpy into the assets tree. The version gate follows the "engine target Python" policy
 * (DBG-COMPAT-01/02, pythonTarget.ts): unknown target = refuse blind sync; 3.7 strictly
 * locks 1.7.0 (too high is also refused); the sync-source interpreter's Python line must equal the target line (pydevd
 * native extensions are compiled per CPython version; a cross-line package entering the assets tree = import crashes inside the engine).
 * Only directories "written by ourselves" are covered (workspaceState bookkeeping): directories the user placed by hand (no
 * bookkeeping) are never touched; same version skips; our own old versions upgrade. Returns an honest result, never throws
 * -- the command layer reports it directly.
 */
export async function syncDebugpyPackage(
  context: Pick<vscode.ExtensionContext, 'workspaceState'>,
  assetsRoot: string,
  pythonTarget: PythonTarget,
  deps: DebugpySyncDeps = defaultDeps
): Promise<DebugpySyncResult> {
  if (!assetsRoot) {
    return { status: 'error', message: '未配置资产根(kbengine.assetsRoot),不知道该把 debugpy 复制到哪' };
  }
  const policy = debugpyPolicyFor(pythonTarget.version);
  if (policy === null) {
    return {
      status: 'error',
      message: `引擎目标 Python 版本未知(${pythonTarget.detail}),拒绝盲同步 debugpy——` +
        `先在设置 ${PYTHON_TARGET_SETTING} 指定目标版本,再重跑同步`
    };
  }
  const probe = await deps.runPython(LOCATE_DEBUGPY_CODE);
  if (probe.exitCode !== 0 || probe.stdout.trim().length === 0) {
    return {
      status: 'error',
      message: '系统 Python 没有可用的 debugpy 包(pip install debugpy 后重试)'
    };
  }
  let located: { version: string; dir: string; python?: string };
  try {
    located = JSON.parse(probe.stdout.trim()) as { version: string; dir: string; python?: string };
  } catch {
    return { status: 'error', message: `系统 Python 输出无法解析: ${probe.stdout.trim().slice(0, 120)}` };
  }
  const sourcePython = pythonLineOf(located.python ?? null);
  if (sourcePython === null) {
    return {
      status: 'error',
      message: `同步源解释器版本探测失败(${located.python ?? '无输出'}),拒绝同步——` +
        'pydevd 原生扩展按 CPython 版本编译,必须确认源解释器与引擎目标同版本行'
    };
  }
  if (sourcePython !== policy.line) {
    return {
      status: 'error',
      message: `同步源解释器是 Python ${sourcePython},与引擎目标 ${policy.line} 行不一致,拒绝同步` +
        `(pydevd 原生扩展按 CPython 版本编译;请在与引擎同版本的解释器上装 debugpy 后重试)`
    };
  }
  if (!debugpyVersionSatisfiesPolicy(located.version, policy)) {
    const want = policy.pin !== null ? `== ${policy.pin}` : `>= ${policy.floor}`;
    return {
      status: 'error',
      message: `系统 debugpy ${located.version} 不满足引擎 Python ${pythonTarget.version} 的兼容策略(${want})` +
        `${policy.strict ? `;${policy.pin} 是官方支持 Python ${policy.line} 的版本线,过高直接拒(1.8.0 起要求 ≥3.8)` : ''}` +
        ';按 docs/guide/python-debugger-compatibility.md 装对应版本后重试'
    };
  }
  if (!located.dir || !deps.exists(located.dir)) {
    return { status: 'error', message: `系统 debugpy 目录不可读: ${located.dir}` };
  }
  const targetDir = debugpyPackageDir(assetsRoot);
  const managedKey = `${DEBUGPY_SYNC_MANAGED_KEY}:${targetDir}`;
  const remembered = context.workspaceState?.get<string>(managedKey);
  if (deps.exists(targetDir)) {
    // Directory on disk: read __init__.__version__ to judge the content; unreadable (not a debugpy layout)
    // is always treated as user-placed and left alone
    const initPath = path.join(targetDir, '__init__.py');
    if (!deps.exists(initPath)) {
      return { status: 'skipped-user', message: `目录已存在且不是 debugpy 包布局,视为你手放的内容,未动: ${targetDir}` };
    }
    const onDisk = readDebugpyVersionFromSource(deps.readFileText(initPath));
    if (onDisk === null) {
      return { status: 'skipped-user', message: `目录已存在但读不出 debugpy 版本,视为你手放的内容,未动: ${targetDir}` };
    }
    if (onDisk === located.version) {
      return { status: 'skipped-same', message: `debugpy ${onDisk} 已在位(${targetDir}),零写入` };
    }
    if (remembered === undefined) {
      return {
        status: 'skipped-user',
        message: `目录已有 debugpy ${onDisk}(非本扩展写入),未动;确要替换请手动删除后重跑: ${targetDir}`
      };
    }
  }
  try {
    await deps.copyTree(located.dir, targetDir);
  } catch (error) {
    return { status: 'error', message: `复制失败: ${String(error)}` };
  }
  await context.workspaceState?.update(managedKey, located.version);
  const action = remembered === undefined ? '已复制' : '已升级';
  return {
    status: remembered === undefined ? 'synced' : 'upgraded',
    message: `debugpy ${located.version} ${action}到 ${targetDir}(系统源: ${located.dir})`
  };
}

/** Short-lived client face for injection (default KBEngineTelnetClient; tests may swap in a recording one) */
export interface InjectionClient {
  sendCommand(command: string): boolean;
  disconnect(): void;
}

export type InjectionClientFactory = (options: {
  host: string;
  port: number;
  password?: string;
  events: TelnetClientEvents;
}) => InjectionClient;

const defaultClientFactory: InjectionClientFactory = options =>
  new KBEngineTelnetClient(options) as unknown as InjectionClient;

export interface DebugpyInjectDeps {
  createClient?: InjectionClientFactory;
  /** Per-step wait cap in ms (default 8000; tests may shrink it to milliseconds) */
  stepTimeoutMs?: number;
  /** setTimeout/clearTimeout injection (default real timers) */
  schedule?: (ms: number) => Promise<void>;
}

export type DebugpyInjectStatus = 'injected' | 'failed';

export interface DebugpyInjectResult {
  status: DebugpyInjectStatus;
  detail: string;
}

/**
 * (b) Single-component injection: build a short-lived telnet client (never touching the panel's persistent session),
 * wait for the prompt after connecting, switch layers with `:python` (engine telnet_handler.cpp :python command), send
 * the listen command once `>>>` is ready, disconnect after a quiet period. A Traceback in the output means failure;
 * any step timing out or being rejected honestly returns failed, never throws.
 */
export async function injectDebugpyListen(
  target: Pick<TelnetTarget, 'host' | 'port' | 'password'>,
  port: number,
  deps: DebugpyInjectDeps = {}
): Promise<DebugpyInjectResult> {
  const stepTimeoutMs = deps.stepTimeoutMs ?? 8000;
  const schedule = deps.schedule ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const createClient = deps.createClient ?? defaultClientFactory;
  let settled = false;
  let accumulated = '';
  let sawPythonPrompt = false;
  let sawOutputAfterCommand = false;
  let failure: string | null = null;
  const client = createClient({
    host: target.host,
    port: target.port,
    password: target.password || undefined,
    events: {
      onStateChange: state => {
        if (state === 'auth-rejected') {
          failure = 'telnet 密码被拒';
        }
      },
      onData: text => {
        if (sawPythonPrompt) {
          // After the listen command: a new prompt = execution finished; Traceback = injection failed
          if (/>\s*>\s*>/.test(text)) {
            sawOutputAfterCommand = true;
          }
          if (/Traceback/.test(text)) {
            failure = `python 层报错: ${text.trim().split(/\r?\n/).slice(-3).join(' ')}`;
          }
          return;
        }
        accumulated += text;
        if (/>\s*>\s*>/.test(accumulated)) {
          sawPythonPrompt = true;
        }
      }
    }
  });
  const waitUntil = async (predicate: () => boolean, what: string): Promise<boolean> => {
    const deadline = Date.now() + stepTimeoutMs;
    while (!predicate()) {
      if (failure !== null) {
        return false;
      }
      if (Date.now() >= deadline) {
        failure = `等待${what}超时`;
        return false;
      }
      await schedule(50);
    }
    return true;
  };
  try {
    // KBEngineTelnetClient has no start call other than connect(); the factory face stays conservatively compatible
    (client as { connect?: () => void }).connect?.();
    // Readiness verdict: client state advances via onData (prompt detection lives inside telnetClient),
    // here "any prompt has appeared" is the readiness face
    if (!(await waitUntil(() => /\[[^\]]+@[^\]]+ ~\]/.test(accumulated) || sawPythonPrompt, 'telnet 提示符'))) {
      return { status: 'failed', detail: failure ?? '连接未就绪' };
    }
    // The default layer already is python (kbengine_defaults default_layer), but the root layer must also
    // work: :python switches layers idempotently; when already in the python layer the engine resets layer state once
    if (!sawPythonPrompt) {
      client.sendCommand(':python');
      if (!(await waitUntil(() => sawPythonPrompt, ':python 层提示符'))) {
        return { status: 'failed', detail: failure ?? ':python 切层未就绪' };
      }
    }
    client.sendCommand(buildDebugpyListenCommand(port));
    if (!(await waitUntil(() => sawOutputAfterCommand, 'listen 命令回执提示符'))) {
      return {
        status: 'failed',
        detail: failure ?? `listen 命令无回执(不确认 ${port} 已监听)`
      };
    }
    if (failure !== null) {
      return { status: 'failed', detail: failure };
    }
    settled = true;
    return { status: 'injected', detail: `debugpy.listen 127.0.0.1:${port} 已执行(未验证监听)` };
  } finally {
    void settled;
    client.disconnect();
  }
}

/**
 * (b) Orchestration: switch gate + per component "wait telnet ready -> inject", components in parallel, one
 * component failing only logs. Never throws (the caller is a fire-and-forget startup hook).
 */
export interface DebugpyAutoInjectOptions {
  /** Per-component log sink (the wiring layer passes a LogHub wrapper) */
  log(component: string, level: 'info' | 'warning' | 'error', text: string): void;
  /**
   * Per-target result reporting (feeds the DBG-008 status board): serverKey = component name (default instance)
   * or `component#instance`; listening carries the port, failed carries details. Skip paths (not in the
   * port table / telnet not enabled) report nothing -- the board reads absence as "not injected".
   */
  report?(
    serverKey: string,
    outcome: 'listening' | 'failed',
    detail: string,
    port?: number
  ): void;
  /** telnet port connectivity probe (default makeProbeOne(1500), the same 1.5s) */
  probe?(host: string, port: number): Promise<boolean>;
  /** Poll interval / ready-wait cap in ms (defaults 1000/60000) */
  pollIntervalMs?: number;
  readyTimeoutMs?: number;
  deps?: DebugpyInjectDeps;
  schedule?(ms: number): Promise<void>;
  /**
   * RUST-422 (HR-QA-010) workspace trust gate: the injection target telnet host comes from workspace configuration
   * (kbengine.telnet.host or the component kbengine.xml); injecting in an untrusted workspace is config-driven
   * network egress + python command dispatch (debugpy.listen) -- untrusted skips probing and injection, the status
   * board honestly shows "not injected"; restarting the component after the user trusts the workspace restores it. Default
   * not-injected = treated as trusted (zero config, no regression), same rule as the HTTP quick request / telnet trust gates.
   */
  isWorkspaceTrusted?: () => boolean;
}

export function autoDebugpyEnabled(): boolean {
  return vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('debug.autoDebugpy', AUTO_DEBUGPY_ENABLED_DEFAULT);
}

/**
 * Injection target (DBG-001): a string = the component's default instance (port from the allocation table); an object = an
 * explicitly named instance, with port the result of the startup hook allocating from the component instance window. The object
 * form's telnet endpoint lookup still goes by component name (engine telnet targets follow component config, no per-instance
 * endpoint), and logs carry an `instance <targetId>` tag to tell them apart.
 */
export type DebugpyInjectTarget = string | {
  component: string;
  targetId: string;
  port: number;
};

/**
 * Startup-hook entry after a component starts successfully: a component missing from targets (telnet not enabled in
 * config) honestly logs and skips; a component missing from the port table (machine/interfaces/bots) skips too.
 */
export async function injectDebugpyAfterStart(
  targets: readonly DebugpyInjectTarget[],
  getTargets: () => readonly TelnetTarget[],
  options: DebugpyAutoInjectOptions
): Promise<void> {
  if (!autoDebugpyEnabled()) {
    return; // Default off: zero actions, zero logging (no disturbance for users without this feature)
  }
  // RUST-422 (HR-QA-010) trust gate: untrusted workspaces skip injection -- the injection target telnet host
  // comes from untrusted config; injecting = config-driven network egress + python command dispatch (debugpy.listen),
  // no probe packets, no commands sent; the status board honestly shows "not injected", and trusting then restarting the component restores it.
  if (options.isWorkspaceTrusted?.() === false) {
    for (const injectTarget of targets) {
      const component = typeof injectTarget === 'string' ? injectTarget : injectTarget.component;
      options.log(component, 'warning', 'autoDebugpy:未信任工作区,跳过注入(目标 telnet 主机来自工作区配置)');
    }
    return;
  }
  const probe = options.probe ??
    (async (host, port) => {
      const { makeProbeOne } = await import('./telnetService');
      return makeProbeOne(1500)(host, port);
    });
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const readyTimeoutMs = options.readyTimeoutMs ?? 60000;
  const schedule = options.schedule ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  await Promise.all(targets.map(async injectTarget => {
    const isInstance = typeof injectTarget !== 'string';
    const component = isInstance ? injectTarget.component : injectTarget;
    // Named instances get their port allocated from the window in the wiring layer; the default instance looks up the allocation table
    const listenPort = isInstance ? injectTarget.port : debugpyPortFor(component);
    const label = isInstance ? `实例 ${injectTarget.targetId} ` : '';
    // DBG-008 status board key: default instance = component name, named instance = component#id (isomorphic to serverKey)
    const serverKey = isInstance ? `${component}#${injectTarget.targetId}` : component;
    if (listenPort === undefined) {
      options.log(component, 'info', `autoDebugpy:${label}组件不在端口分配表,跳过(machine/interfaces/bots 无 Python 调试面)`);
      return;
    }
    const target = getTargets().find(item => item.component === component);
    if (!target) {
      options.log(component, 'warning', `autoDebugpy:${label}配置未开该组件 telnet(缺 <telnet_service>),无法注入 debugpy`);
      return;
    }
    // Injection timing = the moment the component telnet is ready: poll the port until ready or timeout (engine
    // components start listening at different times; dbmgr/baseapp often lags machine by seconds)
    const deadline = Date.now() + readyTimeoutMs;
    let open = await probe(target.host, target.port);
    while (!open && Date.now() < deadline) {
      await schedule(pollIntervalMs);
      open = await probe(target.host, target.port);
    }
    if (!open) {
      const detail = `telnet ${target.host}:${target.port} ${readyTimeoutMs}ms 内未就绪,放弃注入`;
      options.log(component, 'error', `autoDebugpy:${label}${detail}`);
      options.report?.(serverKey, 'failed', detail);
      return;
    }
    const result = await injectDebugpyListen(target, listenPort, options.deps ?? {});
    if (result.status === 'injected') {
      options.log(component, 'info', `autoDebugpy:${label}${result.detail}`);
      options.report?.(serverKey, 'listening', result.detail, listenPort);
    } else {
      options.log(component, 'error', `autoDebugpy:${label}注入失败——${result.detail}`);
      options.report?.(serverKey, 'failed', result.detail);
    }
  }));
}
