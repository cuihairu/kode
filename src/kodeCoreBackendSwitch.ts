/**
 * Core track switch write-back (user order 2026-11-24 "show the downgrade if
 * the core's position was downgraded" + click the light to switch): write
 * `kbengine.core.backend` back to the configuration side (not an in-memory
 * switch); the existing onDidChangeConfiguration -> gate.setConfig chain
 * re-assembles the track at once, no window reload needed.
 *
 * Read/write rule shared with readHotReloadEnabled/writeHotReloadEnabled:
 * nested read inside the section, scope chosen by "with a workspace folder
 * write the workspace level, otherwise the user level" (in a single-folder
 * workspace, selecting by workspaceFile would write the user level by
 * mistake; once shadowed by the workspace override the switch looks
 * successful but has no effect).
 */

import * as vscode from 'vscode';

/** Config key (relative to the kbengine section) */
export const CORE_BACKEND_SETTING = 'core.backend';

export type CoreBackendMode = 'ts' | 'rust' | 'shadow';

/** Legal track values (the enum declared in package.json; default rust) */
export const CORE_BACKEND_MODES: readonly CoreBackendMode[] = ['ts', 'rust', 'shadow'];

export const CORE_BACKEND_DEFAULT_MODE: CoreBackendMode = 'rust';

/** Read back the current track: raw is the config text (possibly illegal), effective is what actually applies */
export interface CoreBackendRead {
  raw: string;
  effective: CoreBackendMode;
}

/** Read the current config value and normalize it to a legal track (an illegal value honestly falls back to the default, same criterion as the gate) */
export function readCoreBackendMode(): CoreBackendRead {
  const raw =
    vscode.workspace
      .getConfiguration('kbengine')
      .get<string>(CORE_BACKEND_SETTING, CORE_BACKEND_DEFAULT_MODE) ?? CORE_BACKEND_DEFAULT_MODE;
  const effective = (CORE_BACKEND_MODES as readonly string[]).includes(raw)
    ? (raw as CoreBackendMode)
    : CORE_BACKEND_DEFAULT_MODE;
  return { raw, effective };
}

/**
 * Write the track back and verify the effective value: when shadowed by another scope, do not report a fake success — throw honestly and let the caller report it.
 */
export async function writeCoreBackendMode(mode: CoreBackendMode): Promise<void> {
  if (!(CORE_BACKEND_MODES as readonly string[]).includes(mode)) {
    throw new Error(`非法 Core 轨道:${mode}(合法值 ${CORE_BACKEND_MODES.join('/')})`);
  }
  const configuration = vscode.workspace.getConfiguration('kbengine');
  const target =
    (vscode.workspace.workspaceFolders ?? []).length > 0
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  await configuration.update(CORE_BACKEND_SETTING, mode, target);
  if (readCoreBackendMode().effective !== mode) {
    throw new Error(
      `Core 轨道写入后未生效(被工作区/文件夹级配置覆盖?),请检查 kbengine.${CORE_BACKEND_SETTING} 的作用域`
    );
  }
}
