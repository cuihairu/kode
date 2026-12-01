/**
 * jsonc file association wiring for debug.json (user order 2026-10-27 (2)):
 * `.kbengine/debug.json` is JSONC (with comments, parsed by debugConfigBootstrap with
 * stripJsonComments), not JSON5 -- VS Code treats it as json by default and comment lines
 * get red squiggles. Writing "jsonc" as the value of the debug.json glob key in files.associations (module constant
 * JSONC_ASSOCIATION_PATTERN) into the workspace .vscode/settings.json makes
 * the editor colour and tolerate comments as JSONC.
 *
 * Hosting criteria copied from pythonExtraPaths (inventory G1): touch only our own single key -- a pattern key
 * that already has a value (user-typed json/json5/anything) is never overwritten, zero writes; what was written is
 * booked in workspaceState, the off command reclaims only keys "we wrote and whose value was not changed", values
 * the user changed are kept as is. The parsing side (stripJsonComments) does not accept single quotes / unquoted keys / trailing commas
 * (JSON5 style); the association only affects the editing experience, never the parse facts.
 */

import * as vscode from 'vscode';

/** Sync switch (kbengine.jsoncAssociation, on by default) */
export const JSONC_ASSOCIATION_ENABLED_DEFAULT = true;
/** The only key this extension hosts in files.associations */
export const JSONC_ASSOCIATION_PATTERN = '**/.kbengine/debug.json';
export const JSONC_ASSOCIATION_LANGUAGE = 'jsonc';
/** workspaceState booking key prefix (suffix per workspace identity; single root = root path, multi-root = .code-workspace) */
export const JSONC_ASSOCIATION_MANAGED_KEY = 'kbengine.jsoncAssociation.managed';
/** OUTPUT channel name for error close-out (reason recorded when the update is refused / config read-only, no popup) */
export const JSONC_ASSOCIATION_CHANNEL_NAME = 'KBEngine JSONC 关联';

export interface JsoncAssociationSyncOptions {
  /** Pass true for automatic sync at activation: zero prompts throughout, never disturbs the opening window */
  silent?: boolean;
}

/** The config value shape is not controlled by this extension: a non-object (arrays included) is treated as no existing value, no crash, no whole-table wipe */
function associationsRecord(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

/**
 * Workspace identity (the booking key distinguishes single-root/multi-root workspaces; workspaceState is shared across windows):
 * a multi-root workspace uses the .code-workspace URI, a single root (no workspaceFile) uses the first root path.
 */
function workspaceIdentity(): string {
  return (
    vscode.workspace.workspaceFile?.toString() ??
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
    ''
  );
}

/** Record the reason on refusal/read-only (OUTPUT stream, no show, no popup); refusals are rare, building the channel per call is fine */
function recordAssociationError(reason: unknown): void {
  const channel = vscode.window.createOutputChannel(JSONC_ASSOCIATION_CHANNEL_NAME);
  const detail = reason instanceof Error ? reason.message : String(reason);
  channel.appendLine(`写入 files.associations 失败(debug.json jsonc 关联未生效): ${detail}`);
}

/**
 * Sync entry: write the pattern key into files.associations. **scope fix (audit F18)**:
 * files.associations is window scope; on a real machine `WorkspaceFolder` (folder resource)
 * writes are refused -- uniformly go through the workspace-level `ConfigurationTarget.Workspace` (single root writes
 * <root>/.vscode/settings.json, multi-root writes the .code-workspace settings section, one write shared).
 * When the setting is off only explain, no action; a pattern key with an existing value is skipped silently (user-typed wins);
 * silent mode gives zero prompts throughout; refused update / read-only config records the reason on the OUTPUT channel, no unhandled Promise.
 */
export async function syncJsoncAssociation(
  context: vscode.ExtensionContext,
  options: JsoncAssociationSyncOptions = {}
): Promise<void> {
  const enabled = vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('jsoncAssociation', JSONC_ASSOCIATION_ENABLED_DEFAULT);
  if (!enabled) {
    if (!options.silent) {
      await vscode.window.showInformationMessage(
        'debug.json 的 jsonc 文件关联已关闭(kbengine.jsoncAssociation)'
      );
    }
    return;
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    if (!options.silent) {
      await vscode.window.showInformationMessage('未打开工作区,跳过 debug.json 的 jsonc 文件关联');
    }
    return;
  }
  const scoped = vscode.workspace.getConfiguration('files');
  const associations = associationsRecord(scoped.get<unknown>('associations', {}));
  // an existing value (jsonc/json5/anything) is never touched: only the first write of our own key
  if (Object.prototype.hasOwnProperty.call(associations, JSONC_ASSOCIATION_PATTERN)) {
    return;
  }
  const next = { ...associations, [JSONC_ASSOCIATION_PATTERN]: JSONC_ASSOCIATION_LANGUAGE };
  try {
    await scoped.update('associations', next, vscode.ConfigurationTarget.Workspace);
  } catch (reason) {
    // F18 close-out: refused update / read-only config -> record the reason (OUTPUT stream), no throw, no popup,
    // no unhandled Promise; the activation-time silent convention kept.
    recordAssociationError(reason);
    return;
  }
  const identity = workspaceIdentity();
  if (identity) {
    // the minimal assembly context has no workspaceState: the write still happens, just not booked (the off command treats it as never written)
    await context.workspaceState?.update(
      `${JSONC_ASSOCIATION_MANAGED_KEY}:${identity}`,
      JSONC_ASSOCIATION_LANGUAGE
    );
  }
  if (!options.silent) {
    await vscode.window.showInformationMessage(
      '已写入 files.associations(debug.json 按 JSONC 处理,注释不再划红线)'
    );
  }
}

/**
 * Off command (kbengine.jsoncAssociation.off): set the switch to false (user level),
 * then reclaim the pattern key this extension wrote, per workspace (same Workspace scope as sync).
 * Reclaims only keys "booked and value unchanged"; values the user took over and changed are kept as is, other user keys untouched.
 */
export async function disableJsoncAssociation(context: vscode.ExtensionContext): Promise<void> {
  await vscode.workspace
    .getConfiguration('kbengine')
    .update('jsoncAssociation', false, vscode.ConfigurationTarget.Global);
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    await vscode.window.showInformationMessage(
      '已把 kbengine.jsoncAssociation 设为 false;未打开工作区,无关联可回收。重新启用:设回 true 并重载窗口'
    );
    return;
  }
  const managedKey = `${JSONC_ASSOCIATION_MANAGED_KEY}:${workspaceIdentity()}`;
  const remembered = context.workspaceState?.get<string>(managedKey);
  if (remembered === undefined) {
    await vscode.window.showInformationMessage(
      '已把 kbengine.jsoncAssociation 设为 false。没有找到本扩展写入的关联(未写过/你手填过/状态已清),现有值一律未动;重新启用:设回 true 并重载窗口'
    );
    return;
  }
  const scoped = vscode.workspace.getConfiguration('files');
  const associations = associationsRecord(scoped.get<unknown>('associations', {}));
  // value changed by the user (!= booked value): the key belongs to the user now, not reclaimed
  if (associations[JSONC_ASSOCIATION_PATTERN] !== remembered) {
    await vscode.window.showInformationMessage(
      '已把 kbengine.jsoncAssociation 设为 false。没有找到本扩展写入的关联(你手填过/状态已清),现有值一律未动;重新启用:设回 true 并重载窗口'
    );
    return;
  }
  const rest = { ...associations };
  delete rest[JSONC_ASSOCIATION_PATTERN];
  // with no keys left remove the whole associations entry (undefined), no empty object left in settings.json
  try {
    await scoped.update(
      'associations',
      Object.keys(rest).length === 0 ? undefined : rest,
      vscode.ConfigurationTarget.Workspace
    );
  } catch (reason) {
    // reclaim failed (read-only config etc.): record the reason, neither swallowed nor thrown; a leftover key is harmless (still treated as jsonc)
    recordAssociationError(reason);
  }
  await context.workspaceState?.update(managedKey, undefined);
  await vscode.window.showInformationMessage(
    '已把 kbengine.jsoncAssociation 设为 false。已移除 debug.json 的 jsonc 关联(只回收本扩展写入的条目);重新启用:设回 true 并重载窗口'
  );
}
