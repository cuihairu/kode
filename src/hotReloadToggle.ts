/**
 * Hot reload one-click off/on (user order 2026-11-06): the default is on = a
 * save sends the request automatically, so there must be a one-click off —
 * the status-bar click and the command kbengine.hotReload.toggle take the
 * same path and write back to the configuration (not an in-memory switch);
 * the configuration event drives the watcher teardown/rebuild, so it takes
 * effect at once without reloading the window.
 *
 * The read side follows readHotReloadSettings: nested read inside the
 * section, a missing or mistyped value falls back to the default on.
 */

import * as vscode from 'vscode';

export const HOT_RELOAD_TOGGLE_COMMAND = 'kbengine.hotReload.toggle';

/** Current effective value: reads enabled in the kbengine.hotReload section; missing/mistyped = default on */
export function readHotReloadEnabled(): boolean {
  const section = vscode.workspace
    .getConfiguration('kbengine')
    .get<Record<string, unknown> | undefined>('hotReload', undefined);
  const value = section === undefined ? undefined : section['enabled'];
  return typeof value === 'boolean' ? value : true;
}

/**
 * Write back to the configuration: with a workspace folder open always write
 * the **workspace level** (.vscode/settings.json / *.code-workspace) — a
 * single-folder workspace has no workspaceFile, selecting by it would write
 * the user level by mistake, and once shadowed by the workspace override the
 * switch looks successful but has no effect. Only with no folder at all is
 * the user level written. After writing, read the effective value back: when
 * shadowed by another scope, do not report a fake success — throw honestly
 * and let the caller report it.
 */
export async function writeHotReloadEnabled(enabled: boolean): Promise<void> {
  const configuration = vscode.workspace.getConfiguration('kbengine');
  const target =
    (vscode.workspace.workspaceFolders ?? []).length > 0
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  await configuration.update('hotReload.enabled', enabled, target);
  if (readHotReloadEnabled() !== enabled) {
    throw new Error('热更开关写入后未生效(被工作区/文件夹级配置覆盖?),请检查 kbengine.hotReload.enabled 的作用域');
  }
}

/** Negate and write back; returns the new value after the write (shared by the command and the status-bar click) */
export async function toggleHotReloadEnabled(): Promise<boolean> {
  const next = !readHotReloadEnabled();
  await writeHotReloadEnabled(next);
  return next;
}
