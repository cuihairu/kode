import * as vscode from 'vscode';
import * as net from 'net';
import {
  BUILTIN_QUICK_COMMANDS,
  isCommandAllowed,
  isPythonCommandAllowed,
  KBEngineTelnetClient,
  TelnetClientState
} from './backend/telnetClient';
import {
  DEFAULT_TELNET_CONSOLE_MODE,
  isTelnetConsoleMode,
  telnetConsoleModeReducer,
  type TelnetConsoleMode
} from './telnetConsoleMode';
import { expandWorkspacePlaceholders } from './backend/workspacePath';
import {
  ensureConfigResolved,
  getConfigResolved,
  type ConfigResolveOverrides
} from './serverConfigResolve';
export { deriveEngineDefaultsXmlPath } from './serverConfigResolve';

/**
 * telnet 探测与联动服务(工单:telnet 探测+联动):
 * - 目标解析优先级:kode 设置(kbengine.telnet.host/port/password)→
 *   元件 kbengine.xml 的 <telnet_service> 段(未显式指定 xml 路径时按约定
 *   路径探测工作区根)→ 引擎 kbengine_defaults.xml(批112 用户令:经
 *   kbengine.binPath 推导 <引擎根>/kbe/res/server/kbengine_defaults.xml,
 *   解析各组件 <telnet_service> 段的真实端口/密码,替代写死的默认端口表);
 *   批111 用户令:显式端口与元件 xml 段都没有 → 空目标,telnet 状态灯/
 *   树项/面板入口全部不出现(引擎 defaults 只补值,不当开启开关);
 * - 每 probeInterval 秒一轮 TCP connect(低频,不刷流量);
 * - 状态:unconfigured(无目标)/ closed(端口未开)/ open(端口开)/
 *   auth-required(端口开但未配密码,不自动登录)/ auth-rejected(密码拒)/
 *   connected(持久会话在)。状态灯优先级:密码拒 > 未开 > 开启;
 * - 开启时面板可建立持久会话:自动握手登录(密码只写 socket 不落日志)、
 *   白名单命令输入、内置只读快捷命令、输出流回显;
 * - 运行中断线自动回到探测态,重连由用户点面板再建立,面板不崩。
 */

export interface TelnetSettingsInput {
  host: string;
  /** 0 = 未显式指定,回落引擎默认组件端口表 */
  port: number;
  /** 空 = 不自动登录(状态灯停在 auth-required) */
  password: string;
  enableCommands: string[];
}

export interface TelnetTarget {
  key: string;
  label: string;
  component: string;
  host: string;
  port: number;
  password: string;
  enableCommands: string[];
}

/**
 * 目标集 settings 半(KODE-CFG-009 拆分口径落定):显式 kbengine.telnet.port
 * > 0 → 单个「自定义目标」;否则空目标。配置读值(元件 kbengine.xml 段与
 * 引擎 defaults 端口/密码)由 core 派生半单一供给(telnetDeriveTargets 经
 * `derive.telnet`);旧路径的本地 XML 解析已随 parseKbengineXmlTelnet/
 * parseKbengineDefaultsTelnet 下线(core 是唯一解析实现),派生不可用时的
 * 兜底只保留 settings 半,不再自行猜配置。
 */
export function buildTelnetTargets(settings: TelnetSettingsInput): TelnetTarget[] {
  const host = settings.host.trim() || '127.0.0.1';
  const enableCommands = [...settings.enableCommands];
  if (settings.port > 0) {
    return [
      {
        key: `${host}:${settings.port}`,
        label: '自定义目标',
        component: '自定义目标',
        host,
        port: settings.port,
        password: settings.password,
        enableCommands
      }
    ];
  }
  // 配置未显式指定端口且 core 派生不可用:不猜不兜底(批111 口径)
  return [];
}

export type TelnetProbeState =
  | 'unconfigured'
  | 'closed'
  | 'open'
  | 'auth-required'
  | 'auth-rejected'
  | 'connected';

/** kode 设置读取(kbengine.telnet.*):host/port/password/enableCommands(CFG-007 抽出共用) */
export function readTelnetSettings(): TelnetSettingsInput {
  const config = vscode.workspace.getConfiguration('kbengine');
  return {
    host: config.get<string>('telnet.host', '127.0.0.1'),
    port: config.get<number>('telnet.port', 0),
    password: config.get<string>('telnet.password', ''),
    enableCommands: config.get<string[]>('telnet.enableCommands', [])
  };
}

export function readTelnetTargetsFromSettings(): TelnetTarget[] {
  const settings = readTelnetSettings();
  const host = settings.host.trim() || '127.0.0.1';
  const enableCommands = [...settings.enableCommands];
  if (settings.port > 0) {
    return buildTelnetTargets(settings);
  }
  // KODE-CFG-009:配置读值半由 core 供给——显式 telnet.configXmlPath 时
  // core 解析的就是那份文件(派生半只认标准发现链,两半不分口的审核修复
  // 保留);取数未就绪即触发重取(派生半同款先例:首取空,下一轮探测即用)。
  const config = vscode.workspace.getConfiguration('kbengine');
  const rawPath = config.get<string>('telnet.configXmlPath', '').trim();
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const overrides: ConfigResolveOverrides =
    rawPath.length > 0
      ? { customXmlPath: expandWorkspacePlaceholders(rawPath, workspaceRoot) }
      : {};
  void ensureConfigResolved(overrides).catch(() => {});
  const state = getConfigResolved(overrides);
  if (!state || !state.ok) {
    // 门未接线/core 不可知:如实空目标,不本地猜配置
    return [];
  }
  const customTelnet = state.customTelnet;
  if (!customTelnet) {
    // 元件配置缺失或无 telnet_service 段:不开(批111:段不当开关的存在臂)
    return [];
  }
  // 密码链(旧口径):设置 > 元件段 > 引擎 defaults 速览首非空
  const defaultsPassword =
    state.telnetSummary.find(entry => entry.password !== null)?.password ?? null;
  const password = settings.password || customTelnet.password || defaultsPassword || '';
  if (customTelnet.port !== null) {
    return [
      {
        key: `${host}:${customTelnet.port}`,
        label: 'kbengine.xml',
        component: 'kbengine.xml',
        host,
        port: customTelnet.port,
        password,
        enableCommands
      }
    ];
  }
  // 段在而无端口:逐组件端口 = 合成速览值 ?? 引擎写死表(core 唯一真源;
  // defaults 缺席时合成速览为空,写死表项即全量组件面)
  const summaryByComponent = new Map(
    state.telnetSummary.map(entry => [entry.component, entry])
  );
  return Object.entries(state.telnetDefaultPorts).map(([component, defaultPort]) => {
    const port = summaryByComponent.get(component)?.port ?? defaultPort;
    return {
      key: `${host}:${port}`,
      label: component,
      component,
      host,
      port,
      password,
      enableCommands
    };
  });
}

/**
 * TELNET-BAR-001:六态汇总纯函数(设计定稿 docs/design/telnet-statusbar-and-memtrace.md
 * §statusbar 项)。汇总全部 telnet target 的最差关键态:
 * auth-rejected > 已连接 > 端口开(n/m) > 全关 > 无配置(不渲染,由 hide 承担)。
 * 返回 null = 无配置/无目标(statusbar 隐藏)。
 */
export interface TelnetStatusBarSummary {
  /** statusbar 文案(含 codicon 前缀) */
  text: string;
  /** tooltip:逐 target 一行 key=state,便于排查 */
  tooltip: string;
}

export function summarizeTelnetStatusBar(
  targets: readonly { key: string }[],
  getState: (key: string) => TelnetProbeState
): TelnetStatusBarSummary | null {
  if (targets.length === 0) {
    return null;
  }
  const lines = targets.map(target => `${target.key}=${getState(target.key)}`);
  const tooltip = lines.join('\n');
  if (targets.some(target => getState(target.key) === 'auth-rejected')) {
    return { text: '$(error) Telnet: 密码被拒', tooltip };
  }
  const connected = targets.filter(target => getState(target.key) === 'connected').length;
  if (connected > 0) {
    return { text: `$(check) Telnet: 已连接 (${connected}/${targets.length})`, tooltip };
  }
  const openCount = targets.filter(target => {
    const state = getState(target.key);
    return state === 'open' || state === 'auth-required';
  }).length;
  if (openCount > 0) {
    return { text: `$(plug) Telnet: 端口开 (${openCount}/${targets.length})`, tooltip };
  }
  return { text: '$(plug) Telnet: 关', tooltip };
}

/**
 * telnet 状态灯文案(状态栏):优先级 密码拒 > 未开 > 开启/连接(工单口径)。
 * 无目标时隐藏;点击灯打开 telnet 面板。
 */
export function updateTelnetStatusBar(
  service: TelnetService,
  item: vscode.StatusBarItem
): void {
  const targets = service.getTargets();
  const summary = summarizeTelnetStatusBar(targets, key => service.getState(key));
  if (!summary) {
    item.hide();
    return;
  }
  // TELNET-BAR-002:点击命令由装配层设为 kbengine.telnet.quickPick(依赖
  // 功能聚合入口);本函数只刷文案/tooltip,不再覆写 command。
  item.text = summary.text;
  item.tooltip = summary.tooltip;
  item.show();
}

export interface TelnetServiceDeps {
  getTargets(): TelnetTarget[];
  /** TCP 探测:端口可连即 true(默认 net.connect 实现,1.5s 超时) */
  probeOne?(host: string, port: number): Promise<boolean>;
  /** 探测轮询间隔毫秒(默认 5000,低频) */
  intervalMs?: number;
  /**
   * RUST-422(HR-QA-010)工作区信任闸:telnet 目标主机来自工作区配置
   * (kbengine.telnet.host 或元件 kbengine.xml),不受信工作区的配置由仓库
   * 自带(如克隆的第三方工程),自动探测即配置驱动网络出站面。返回 false
   * =未信任:跳过 TCP 探测、拒绝建持久会话,灯面如实回落 closed;用户「信任
   * 工作区」后下一轮探测即恢复。缺省未注入=视为可信(零配置不回归),与
   * HTTP 快捷请求信任闸同口径。
   */
  isWorkspaceTrusted?: () => boolean;
  timers?: {
    setInterval(callback: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
  };
}

export interface TelnetOutputLine {
  key: string;
  text: string;
}

/**
 * 探测单端口:timeoutMs 内连通判开,超时/拒绝判关。
 * connect 可注入——超时臂用停摆 socket 确定性覆盖,不依赖运行环境的路由行为
 * (真实网络下「连不上」既可能是超时也可能是瞬时 ENETUNREACH,后者不触发超时回调)。
 */
export const makeProbeOne =
  (
    timeoutMs: number,
    connect: (options: { host: string; port: number }) => net.Socket = net.connect
  ) =>
  (host: string, port: number): Promise<boolean> =>
    new Promise(resolve => {
      const socket = connect({ host, port });
      const finish = (open: boolean): void => {
        socket.destroy();
        resolve(open);
      };
      socket.setTimeout(timeoutMs, () => finish(false));
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });

const defaultProbeOne = makeProbeOne(1500);

const defaultTimers = {
  setInterval: (callback: () => void, ms: number): unknown => setInterval(callback, ms),
  clearInterval: (handle: unknown): void => clearInterval(handle as NodeJS.Timeout)
};

const MAX_OUTPUT_LINES = 500;

export class TelnetService {
  private targets: TelnetTarget[] = [];
  private readonly states = new Map<string, TelnetProbeState>();
  private readonly clients = new Map<string, KBEngineTelnetClient>();
  private readonly outputs = new Map<string, string[]>();
  /** 会话控制台模式(TELNET-EZ-001):目标键上的会话属性,断线保留 */
  private readonly consoleModes = new Map<string, TelnetConsoleMode>();
  private timer: unknown = null;
  private disposed = false;
  private probing = false;
  private readonly probeOne: (host: string, port: number) => Promise<boolean>;
  private readonly intervalMs: number;
  private readonly timers: NonNullable<TelnetServiceDeps['timers']>;
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;
  private readonly _onOutput = new vscode.EventEmitter<TelnetOutputLine>();
  readonly onOutput = this._onOutput.event;

  constructor(private readonly deps: TelnetServiceDeps) {
    this.probeOne = deps.probeOne ?? defaultProbeOne;
    this.intervalMs = deps.intervalMs ?? 5000;
    this.timers = deps.timers ?? defaultTimers;
  }

  getTargets(): TelnetTarget[] {
    return this.targets;
  }

  getState(key: string): TelnetProbeState {
    return this.states.get(key) ?? 'closed';
  }

  getSessionState(key: string): TelnetClientState | null {
    return this.clients.get(key)?.state ?? null;
  }

  /** 会话控制台模式(TELNET-EZ-001):默认白名单;断线/重连保留 */
  getConsoleMode(key: string): TelnetConsoleMode {
    return this.consoleModes.get(key) ?? DEFAULT_TELNET_CONSOLE_MODE;
  }

  /** 切换控制台模式(白名单 ↔ 自由 Python);未知值忽略不动账 */
  setConsoleMode(key: string, mode: TelnetConsoleMode): void {
    if (!isTelnetConsoleMode(mode)) {
      return;
    }
    const next = telnetConsoleModeReducer({ mode: this.getConsoleMode(key) }, {
      type: 'set-mode',
      mode
    });
    if (next.mode === this.getConsoleMode(key)) {
      return;
    }
    this.consoleModes.set(key, next.mode);
    this._onDidChange.fire();
  }

  getOutput(key: string): string[] {
    return this.outputs.get(key) ?? [];
  }

  start(): void {
    if (this.timer !== null) {
      return;
    }
    this.targets = this.deps.getTargets();
    for (const target of this.targets) {
      if (!this.states.has(target.key)) {
        this.states.set(target.key, 'closed');
      }
    }
    // KODE-CFG-009:目标读值半经 core 解析(`$/kode/config/resolve`),首取
    // 可能未就绪(核心服务冷启动/测试替身在 activate 后才装)——定时器照挂,
    // 下一轮 probeOnce 重读目标集即用(readTelnetTargetsFromSettings 口径
    // 「首取空,下一轮探测即用」);无目标轮询只有一次缓存读,零成本。
    void this.probeOnce();
    this.timer = this.timers.setInterval(() => void this.probeOnce(), this.intervalMs);
  }

  /** 单轮探测:目标集重读(设置可能变),逐目标 TCP connect */
  async probeOnce(): Promise<void> {
    if (this.disposed || this.probing) {
      return;
    }
    // RUST-422(HR-QA-010)信任闸:未信任工作区不发任何探测包(目标主机来自
    // 不受信配置,探测即配置驱动网络出站);灯面如实回落 closed,持久会话键
    // 不受影响(有会话本就跳过探测)。用户信任工作区后下一轮即恢复探测。
    if (this.deps.isWorkspaceTrusted?.() === false) {
      let changed = false;
      for (const [key, state] of this.states) {
        if (state !== 'closed' && !this.clients.has(key)) {
          this.states.set(key, 'closed');
          changed = true;
        }
      }
      if (changed) {
        this._onDidChange.fire();
      }
      return;
    }
    this.probing = true;
    try {
      this.targets = this.deps.getTargets();
      let changed = false;
      for (const target of this.targets) {
        if (this.clients.has(target.key)) {
          // 持久会话在,会话状态即灯色,无需 TCP 探测
          continue;
        }
        const open = await this.probeOne(target.host, target.port);
        const next: TelnetProbeState = open
          ? target.password
            ? 'open'
            : 'auth-required'
          : 'closed';
        if (this.states.get(target.key) !== next) {
          this.states.set(target.key, next);
          changed = true;
        }
      }
      if (this.targets.length === 0 && this.states.size > 0) {
        this.states.clear();
        changed = true;
      }
      if (changed) {
        this._onDidChange.fire();
      }
    } finally {
      this.probing = false;
    }
  }

  /** 面板命令白名单 = 用户 enableCommands + 内置只读快捷命令;:quit 恒拒 */
  isAllowed(key: string, command: string): boolean {
    const target = this.targets.find(item => item.key === key);
    const whitelist = [
      ...(target?.enableCommands ?? []),
      ...BUILTIN_QUICK_COMMANDS.map(entry => entry.command)
    ];
    return isCommandAllowed(command, whitelist);
  }

  /** 建立持久会话(自动握手登录);已存在则先断旧。会话控制台模式沿用
   *  目标键上的旧模式——断线/重连不丢(TELNET-EZ-001 保留契约) */
  connectTarget(key: string): void {
    // RUST-422(HR-QA-010)信任闸:未信任工作区拒绝建持久会话——目标主机
    // 同样来自不受信配置,与自动探测同闸(灯面 closed,不握手不发密码)。
    if (this.deps.isWorkspaceTrusted?.() === false) {
      return;
    }
    const target = this.targets.find(item => item.key === key);
    if (!target || this.disposed) {
      return;
    }
    this.disconnectTarget(key);
    const client = new KBEngineTelnetClient({
      host: target.host,
      port: target.port,
      password: target.password || undefined,
      events: {
        onStateChange: state => {
          const next: TelnetProbeState =
            state === 'ready'
              ? 'connected'
              : state === 'awaiting-password'
                ? target.password
                  ? 'open'
                  : 'auth-required'
                : state === 'auth-rejected'
                  ? 'auth-rejected'
                  : 'closed';
          if (this.states.get(key) !== next) {
            this.states.set(key, next);
            this._onDidChange.fire();
          }
        },
        onData: text => {
          const lines = this.outputs.get(key) ?? [];
          for (const line of text.split(/\r?\n/)) {
            if (line.trim().length > 0) {
              lines.push(line);
            }
          }
          while (lines.length > MAX_OUTPUT_LINES) {
            lines.shift();
          }
          this.outputs.set(key, lines);
          this._onOutput.fire({ key, text });
        },
        onClose: () => {
          // 断线:会话拆除,状态回落由下一轮探测刷新(掉线不崩面板)。
          // 只拆自己:重连断旧建新时,旧 socket 的 close 事件晚到,
          // 不得误删新会话
          if (this.clients.get(key) === client) {
            this.clients.delete(key);
          }
        }
      }
    });
    this.clients.set(key, client);
    client.connect();
  }

  disconnectTarget(key: string): void {
    const client = this.clients.get(key);
    if (!client) {
      return;
    }
    this.clients.delete(key);
    client.disconnect();
  }

  /** 发送命令:白名单模式走白名单闸,自由 Python 模式走 python 闸
   *  (TELNET-EZ-001:两闸都恒拒 :quit);未过闸/无会话返回 false */
  sendCommand(key: string, command: string): boolean {
    const allowed =
      this.getConsoleMode(key) === 'python'
        ? isPythonCommandAllowed(command)
        : this.isAllowed(key, command);
    if (!allowed) {
      return false;
    }
    const client = this.clients.get(key);
    if (!client) {
      return false;
    }
    return client.sendCommand(command);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) {
      this.timers.clearInterval(this.timer);
      this.timer = null;
    }
    for (const key of [...this.clients.keys()]) {
      this.disconnectTarget(key);
    }
    this._onDidChange.dispose();
    this._onOutput.dispose();
  }
}
