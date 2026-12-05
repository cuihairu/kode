// TELNET-BAR-002: the dependent-feature registry behind the telnet statusbar click QuickPick.
//
// Design final draft docs/design/telnet-statusbar-and-memtrace.md, section "click QuickPick":
// clicking the status light no longer opens the panel directly; it pops an aggregated entry — panel / re-probe / dependent-feature groups /
// telnet settings. This module does only two things (a pure face, easy to unit-test):
//
// 1. the `TELNET_DEPENDENT_FEATURES` registry: each dependent feature declares its entry command,
//    the telnet component state it depends on, and satisfied/unsatisfied copy;
// 2. `buildTelnetQuickPickItems`: projects the registry into QuickPick
//    items by the current targets state — unmet dependency -> a kind with no command + a grayed description carrying the reason (never vanishing).
//
// Orchestration (executeCommand / the re-probe loop) is injected by the assembly layer (serverControls.ts);
// this module never directly imports any runtime face beyond vscode.

import type { TelnetProbeState } from './telnetService';

/** A registry entry: one telnet-dependent feature entry */
export interface TelnetDependentFeature {
  /** The QuickPick display label */
  label: string;
  /** The command id executed when the dependency is met (must be in package.json contributes.commands) */
  command: string;
  /**
 * The dependent component-state predicate: takes "the state set of any
 * target" and returns clickability. Design criteria: bots control / memory
 * tracing need connected; debugpy injection and hot-reload channels need the
 * port reachable (any of open/auth-required/connected).
 */
  enabledWhen: (states: readonly TelnetProbeState[]) => boolean;
  /** The reason copy when the dependency is unmet (the grayed row's description) */
  blockedReason: string;
}

/** The QuickPick item shape (a structural type, avoiding the vscode namespace dependency) */
export interface TelnetQuickPickItem {
  label: string;
  description?: string;
  detail?: string;
  /** Feature items with met dependencies carry commands; the rest (panel/settings/grayed features) are undefined */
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
 * The dependent-feature registry (design section "click QuickPick" feature
 * groups). Kept in sync with package.json contributes.commands — completeness
 * is pinned by tests/telnetStatusBarQuickPick.test.ts against package.json.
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
  },
  {
    // MEMTRACE-001: the Memory Tracing tab entry — same injection mechanism
    // as autoDebugpy (a short-lived telnet :python session), so the honest
    // gate is the same portReachable, not the panel-session 'connected' state
    label: '$(wand) 内存追踪分析 (memoryTrace)',
    command: 'kbengine.memoryTrace.show',
    enabledWhen: portReachable,
    blockedReason: '需要 telnet 端口可达(当前全部关闭)'
  }
];

export interface TelnetQuickPickDeps {
  /** The probe-state set of any target */
  states: readonly TelnetProbeState[];
  /** connected count / total, for the title-line copy */
  connectedCount: number;
  targetCount: number;
}

/**
 * Assembles the QuickPick item list (the design's "click QuickPick"
 * structure): title row (state summary, not selectable) -> open panel /
 * re-probe -> a "dependent features" separator -> registry items one by one
 * (unmet ones grayed with the reason, never vanishing) -> a separator ->
 * telnet settings.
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
    // STATUS-STANDALONE-001 (3): a standalone-terminal telnet (the same portReachable
    // grayed predicate as dependent features; the command body runs telnet host port via createTerminal in the assembly layer; the ext host
    // holds no child process)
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
