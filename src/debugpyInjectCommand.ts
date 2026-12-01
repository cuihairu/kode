/**
 * KODE-DBG-001 plan (2) one-click injection command (the preferred option
 * "Console injection command" proposed in docs/design/debugpy-attach.md): one
 * command does "telnet :python layer sends debugpy.listen + debugpy connect
 * attach", no engine change, zero file modifications.
 *
 * The orchestration only reuses existing faces and starts no second injection
 * channel (same rule as the IDE-AUD/reuse constraint):
 * - Start listening = startDebugpyListenerNow in extension.ts (sync the asset
 *   tree debugpy package + wait for telnet readiness + injectDebugpyListen,
 *   i.e. the single-shot form of the autoDebugpy injection itself, also the
 *   same path as the next-step control of the IDE-PDBG-002 port mode "start
 *   listening and attach");
 * - Attach = DebugConfigManager.attachViaDebugpyPort (probe the port ->
 *   connect, tunnels/triage included).
 * - Port = the DEBUGPY_PORT_TABLE per-component table; components outside the
 *   table fall back to 5678 (same fallback as the IDE-PDBG-001 port mode).
 *
 * Switch kbengine.debug.debugpyInject (default true, KODE-DBG-001 batch
 * rule): when off the command only shows a notice and does nothing —
 * injection is an explicit user action, and the point of the gate is to give
 * workspaces that do not want the command a clean off position. Early
 * start-up breakpoints (plan (1)) are covered by
 * kbengine.debug.waitAtStartup and are not this command's responsibility.
 */

import * as vscode from 'vscode';
import { debugpyPortFor } from './autoDebugpy';

/** Command id (locked to the same name in package.json contributes) */
export const DEBUGPY_INJECT_COMMAND = 'kbengine.debug.debugpyInject';

/** Default of the switch (KODE-DBG-001: on by default) */
export const DEBUGPY_INJECT_ENABLED_DEFAULT = true;

/** Fallback port for components outside the table (same fallback as the debugConfig port mode) */
export const DEFAULT_DEBUGPY_INJECT_PORT = 5678;

export function debugpyInjectEnabled(): boolean {
  return vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('debug.debugpyInject', DEBUGPY_INJECT_ENABLED_DEFAULT);
}

export interface DebugpyInjectChoice {
  readonly component: string;
  readonly label: string;
}

export interface DebugpyInjectListenerResult {
  readonly ok: boolean;
  readonly detail: string;
}

export interface DebugpyInjectCommandDeps {
  isEnabled(): boolean;
  listRunningComponents(): DebugpyInjectChoice[];
  portFor(component: string): number | undefined;
  ensureListener(component: string, port: number): Promise<DebugpyInjectListenerResult>;
  attachViaDebugpyPort(component: string): Promise<boolean>;
  pickComponent(choices: DebugpyInjectChoice[]): Promise<DebugpyInjectChoice | undefined>;
  showInformationMessage(message: string): unknown;
  showErrorMessage(message: string): unknown;
}

export async function runDebugpyInjectCommand(deps: DebugpyInjectCommandDeps): Promise<void> {
  if (!deps.isEnabled()) {
    deps.showInformationMessage(
      'debugpy 一键注入已关闭(kbengine.debug.debugpyInject=false)——可在设置中重新开启'
    );
    return;
  }
  const choices = deps.listRunningComponents();
  if (choices.length === 0) {
    deps.showInformationMessage('没有运行中的 KBEngine 组件——先启动服务,再一键注入 debugpy');
    return;
  }
  const picked = await deps.pickComponent(choices);
  if (picked === undefined) {
    return;
  }
  const port = deps.portFor(picked.component);
  if (port === undefined) {
    deps.showErrorMessage(`${picked.component} 没有可用的 debugpy 端口`);
    return;
  }
  const ensured = await deps.ensureListener(picked.component, port);
  if (!ensured.ok) {
    deps.showErrorMessage(`${picked.component} 起监听失败——${ensured.detail}`);
    return;
  }
  const attached = await deps.attachViaDebugpyPort(picked.component);
  if (attached) {
    deps.showInformationMessage(
      `${picked.component} debugpy 已在 127.0.0.1:${port} 监听,调试器已附加——可以下断点`
    );
  } else {
    deps.showErrorMessage(
      `${picked.component} 监听已就绪(127.0.0.1:${port})但附加未完成——可用 Attach to Component 重试`
    );
  }
}

/** extension.ts wiring side: the real vscode input side + injected inject/attach closures */
export interface DebugpyInjectWiringDeps {
  listRunningComponents(): DebugpyInjectChoice[];
  ensureListener(component: string, port: number): Promise<DebugpyInjectListenerResult>;
  attachViaDebugpyPort(component: string): Promise<boolean>;
}

export function registerDebugpyInjectCommand(context: vscode.ExtensionContext, deps: DebugpyInjectWiringDeps): void {
  const command = vscode.commands.registerCommand(DEBUGPY_INJECT_COMMAND, () =>
    runDebugpyInjectCommand({
      isEnabled: debugpyInjectEnabled,
      listRunningComponents: deps.listRunningComponents,
      portFor: component => debugpyPortFor(component) ?? DEFAULT_DEBUGPY_INJECT_PORT,
      ensureListener: deps.ensureListener,
      attachViaDebugpyPort: deps.attachViaDebugpyPort,
      pickComponent: async choices => {
        const picked = await vscode.window.showQuickPick(
          choices.map(choice => ({ label: choice.label, choice })),
          { placeHolder: '选择要注入 debugpy 的运行中组件' }
        );
        return picked?.choice;
      },
      showInformationMessage: message => {
        void vscode.window.showInformationMessage(message);
      },
      showErrorMessage: message => {
        void vscode.window.showErrorMessage(message);
      }
    })
  );
  context.subscriptions.push(command);
}
