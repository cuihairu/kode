// TELNET-BAR-002: telnet statusbar 点击 QuickPick 的依赖功能注册表。
//
// 设计定稿 docs/design/telnet-statusbar-and-memtrace.md §点击 QuickPick:
// 状态灯点击不再直开面板,而是弹出聚合入口——面板/重探/依赖功能分组/
// telnet 设置。本模块只做两件事(纯面,便于单测):
//
// 1. `TELNET_DEPENDENT_FEATURES` 注册表:每个依赖功能声明其入口命令、
//    依赖的 telnet 组件态、满足/不满足两种文案;
// 2. `buildTelnetQuickPickItems`:按当前 targets 态把注册表投成 QuickPick
//    项——依赖不满足 → kind 无 command + 灰显描述写原因(不消失)。
//
// 编排(executeCommand/重探测循环)由装配层(serverControls.ts)注入,
// 本模块绝不直接 import vscode 以外的运行面。

import type { TelnetProbeState } from './telnetService';

/** 注册表条目:一个依赖 telnet 的功能入口 */
export interface TelnetDependentFeature {
  /** QuickPick 显示标签 */
  label: string;
  /** 依赖满足时执行的命令 id(必须在 package.json contributes.commands) */
  command: string;
  /**
   * 依赖的组件态谓词:输入「任一 target 的态集合」,返回是否可点。
   * 设计口径: bots 控制/内存追踪需要 connected;debugpy 注入与热重载
   * 通道需要端口可达(open/auth-required/connected 任一)。
   */
  enabledWhen: (states: readonly TelnetProbeState[]) => boolean;
  /** 依赖不满足时的原因文案(灰显行 description) */
  blockedReason: string;
}

/** QuickPick 项形状(结构性类型,避免依赖 vscode 命名空间) */
export interface TelnetQuickPickItem {
  label: string;
  description?: string;
  detail?: string;
  /** 依赖满足的功能项带命令;其余(面板/设置/灰显功能)为 undefined */
  command?: string;
  kind?: 'separator' | 'feature' | 'action';
}

const connectedOnly = (states: readonly TelnetProbeState[]): boolean =>
  states.some(state => state === 'connected');

const portReachable = (states: readonly TelnetProbeState[]): boolean =>
  states.some(
    state => state === 'open' || state === 'auth-required' || state === 'connected'
  );

/** STATUS-STANDALONE-001 ③: standalone-terminal telnet entry command id. */
export const TELNET_STANDALONE_COMMAND = 'kbengine.telnet.standaloneTerminal';

/**
 * 依赖功能注册表(设计 §点击 QuickPick 的功能组)。
 * 保持与 package.json contributes.commands 同步——完整性由
 * tests/telnetStatusBarQuickPick.test.ts 对照 package.json 钉死。
 */
export const TELNET_DEPENDENT_FEATURES: readonly TelnetDependentFeature[] = [
  {
    label: '$(play) Bot 控制 (botsControl)',
    command: 'kbengine.bots.add',
    enabledWhen: connectedOnly,
    blockedReason: '需要 telnet 已连接(当前无已连接组件)'
  },
  {
    label: '$(bug) debugpy 自动注入 (autoDebugpy)',
    command: 'kbengine.debug.debugpyInject',
    enabledWhen: portReachable,
    blockedReason: '需要 telnet 端口可达(当前全部关闭)'
  },
  {
    label: '$(sync) 热重载通道 (hotReload telnet)',
    command: 'kbengine.hotReload.toggle',
    enabledWhen: portReachable,
    blockedReason: '需要 telnet 端口可达(当前全部关闭)'
  },
  {
    label: '$(graph) 内存监控面板 (memoryMonitor)',
    command: 'kbengine.memoryMonitor.show',
    enabledWhen: portReachable,
    blockedReason: '需要 telnet 端口可达(当前全部关闭)'
  }
];

export interface TelnetQuickPickDeps {
  /** 任一 target 的探测态集合 */
  states: readonly TelnetProbeState[];
  /** connected 数/总数,用于标题行文案 */
  connectedCount: number;
  targetCount: number;
}

/**
 * 组装 QuickPick 项列表(设计 §点击 QuickPick 的结构):
 * 标题行(状态摘要,不可选) → 打开面板/重新探测 → 分隔「依赖功能」 →
 * 注册表逐项(不满足灰显+原因,不消失) → 分隔 → telnet 设置。
 */
export function buildTelnetQuickPickItems(
  deps: TelnetQuickPickDeps
): TelnetQuickPickItem[] {
  const header: TelnetQuickPickItem = {
    label: `KBEngine telnet (${deps.connectedCount}/${deps.targetCount} 已连接)`,
    detail: undefined,
    kind: 'action'
  };
  const items: TelnetQuickPickItem[] = [
    header,
    { label: '$(window) 打开 telnet 控制面板', command: 'kbengine.telnet.showPanel', kind: 'action' },
    { label: '$(refresh) 重新探测', command: 'kbengine.telnet.reprobe', kind: 'action' },
    // STATUS-STANDALONE-001 ③: 独立终端 telnet(与依赖功能同一 portReachable
    // 灰显谓词;命令体在装配层 createTerminal 跑 telnet host port,ext host
    // 不持有子进程)
    { label: '$(terminal) 独立终端 telnet', command: TELNET_STANDALONE_COMMAND, kind: 'action' },
    { label: '依赖功能', kind: 'separator' }
  ];
  for (const feature of TELNET_DEPENDENT_FEATURES) {
    const enabled = feature.enabledWhen(deps.states);
    items.push(
      enabled
        ? { label: feature.label, command: feature.command, kind: 'feature' }
        : {
            label: `$(circle-slash) ${feature.label}`,
            description: feature.blockedReason,
            kind: 'feature'
          }
    );
  }
  items.push({ label: 'telnet 设置', kind: 'separator' });
  items.push({ label: 'telnet 设置…', command: 'kbengine.telnet.openSettings', kind: 'action' });
  return items;
}
