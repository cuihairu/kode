/**
 * TELNET-EZ-001 (2) "Python console" shallow entry: a button at the top of the sidebar telnet tree plus
 * a command palette entry; click -> auto-detect the telnet port of every component (existing detection
 * chain; port/password come from the real values in kbengine.xml / engine defaults) -> one-click
 * selection of the components that are up -> enter the panel session; all down -> one-time guidance
 * (with the kbengine.xml snippet criteria; the full snippet is in the panel). Zero configuration
 * knowledge throughout. The orchestration face is a pure function (dependency injection); the
 * session/allowlist gate stays in the service layer.
 */

import type { TelnetProbeState, TelnetTarget } from './telnetService';

export interface PythonConsolePickItem {
  key: string;
  label: string;
  detail: string;
  description: string;
}

export interface TelnetPythonConsoleDeps {
  /** Run one detection round immediately (without waiting for the cache): the detection chain reuses the existing TelnetService.probeOnce */
  probeOnce(): Promise<void>;
  getTargets(): TelnetTarget[];
  getState(key: string): TelnetProbeState;
  showQuickPick(
    items: PythonConsolePickItem[],
    options: { placeHolder: string }
  ): Thenable<PythonConsolePickItem | undefined>;
  showInformationMessage(
    message: string,
    ...actions: string[]
  ): Thenable<string | undefined>;
  /** Open the telnet panel and select the given target */
  openPanelWithTarget(key: string): void;
  /** Only open the panel (the "open Telnet panel" action of the guidance message) */
  openPanel(): void;
}

/** Status copy (QuickPick description): same criteria as the panel status light */
function stateText(state: TelnetProbeState): string {
  switch (state) {
    case 'connected':
      return '已连接';
    case 'open':
      return '已开启';
    case 'auth-required':
      return '端口开·未配密码';
    case 'auth-rejected':
      return '密码被拒';
    default:
      return '未开启';
  }
}

/** Detection -> component selection -> session orchestration. The return value serves tests and logs; never throws outward. */
export async function runPythonConsoleEntry(
  deps: TelnetPythonConsoleDeps
): Promise<'picked' | 'no-targets' | 'cancelled' | 'guided'> {
  // detect one round immediately: do not judge "all down" from a stale cache (the detection chain is a low-frequency poll anyway)
  await deps.probeOnce();
  const targets = deps.getTargets();
  if (targets.length === 0) {
    const action = await deps.showInformationMessage(
      '未发现 telnet 目标:请在设置 kbengine.telnet.host/port 配置,或在元件 kbengine.xml 的 <telnet_service> 段开启(面板内有配置片段)。',
      '打开 Telnet 面板'
    );
    if (action === '打开 Telnet 面板') {
      deps.openPanel();
    }
    return 'no-targets';
  }
  // components that are up: an open port (open/connected) can be entered with one click; auth-required ports are open too
  // and selectable as well (enter the panel to see the password guidance, no forced connection); closed ones do not enter the selection list
  const openStates: TelnetProbeState[] = ['open', 'connected', 'auth-required'];
  const openTargets = targets.filter(target => openStates.includes(deps.getState(target.key)));
  if (openTargets.length === 0) {
    const action = await deps.showInformationMessage(
      '全部组件的 telnet 均未开启:在元件 kbengine.xml 中加入 <telnet_service> 段(端口/密码)并重启组件即可,面板内有完整配置片段。',
      '打开 Telnet 面板'
    );
    if (action === '打开 Telnet 面板') {
      deps.openPanel();
    }
    return 'guided';
  }
  const picked = await deps.showQuickPick(
    openTargets.map(target => ({
      key: target.key,
      label: target.label,
      detail: `${target.host}:${target.port}`,
      description: stateText(deps.getState(target.key))
    })),
    { placeHolder: '选择要进入 Python 交互的组件(已开启)' }
  );
  if (!picked) {
    return 'cancelled';
  }
  deps.openPanelWithTarget(picked.key);
  return 'picked';
}
