/**
 * Empty-project scaffold prompt (DEMO-GAME-006): when the user opens an empty directory, proactively
 * offer to "create the first KBEngine project from the demo game template".
 *
 * Trigger conditions are strict: exactly one workspace folder and no non-dot entry at the root
 * (only things like .git/.vscode count as empty) -- a workspace that already has content is never
 * disturbed. A failure of the prompt face (window API exception) is swallowed silently and does not
 * disturb activation.
 *
 * To cover the "open an empty directory" moment the extension needs the onStartupFinished activation
 * event (workspaceContains cannot express "empty"); the decision itself is one readdir, and in an
 * empty project the index/scan faces have nothing to do anyway, so the extra cost of a resident
 * activation is negligible.
 */

import * as fs from 'fs';
import * as vscode from 'vscode';

/** Decision dependencies (injected for tests; the product face uses the real fs) */
export interface EmptyWorkspaceCheckDeps {
  readdirSync: (dirPath: string) => string[];
}

const realDeps: EmptyWorkspaceCheckDeps = {
  readdirSync: dirPath => fs.readdirSync(dirPath)
};

/** Whether a single root is "empty": unreadable (permissions / missing) counts as non-empty, no nagging */
export function isEmptyWorkspaceRoot(root: string | undefined, deps: EmptyWorkspaceCheckDeps = realDeps): boolean {
  if (!root) {
    return false;
  }
  let names: string[];
  try {
    names = deps.readdirSync(root);
  } catch {
    return false;
  }
  return names.every(name => name.startsWith('.'));
}

/** Prompt condition: exactly one workspace folder, and that root is empty */
export function shouldOfferDemoGameScaffold(
  workspaceFolders: readonly { uri: { fsPath: string } }[] | undefined,
  deps: EmptyWorkspaceCheckDeps = realDeps
): boolean {
  if (!workspaceFolders || workspaceFolders.length !== 1) {
    return false;
  }
  return isEmptyWorkspaceRoot(workspaceFolders[0].uri.fsPath, deps);
}

/** Prompt face dependencies (injected for tests; the product face uses vscode) */
export interface ScaffoldPromptDeps extends EmptyWorkspaceCheckDeps {
  workspaceFolders: readonly { uri: { fsPath: string } }[] | undefined;
  showInformationMessage: (message: string, ...items: string[]) => Thenable<string | undefined>;
  executeCommand: (command: string) => Thenable<unknown>;
}

const DEMO_GAME_SCAFFOLD_BUTTON = '创建 demo 游戏';

/**
 * Activation-time wiring (extension.ts): when the condition holds, show the prompt once; clicking the button goes
 * through kbengine.project.createDemoGame (the same guarded flow as the command palette).
 */
export async function maybeOfferDemoGameScaffold(deps: ScaffoldPromptDeps): Promise<void> {
  try {
    if (!shouldOfferDemoGameScaffold(deps.workspaceFolders, deps)) {
      return;
    }
    const picked = await deps.showInformationMessage(
      '检测到空工程:从 demo 游戏模板创建第一个 KBEngine 项目?(迷你 ARPG:登录建角 / 刷怪 / 战斗 / 重生)',
      DEMO_GAME_SCAFFOLD_BUTTON
    );
    if (picked === DEMO_GAME_SCAFFOLD_BUTTON) {
      await deps.executeCommand('kbengine.project.createDemoGame');
    }
  } catch {
    // a prompt-face failure must not disturb activation
  }
}

/**
 * Prompt delay (ms): wait a little after activation completes before showing -- in a real window this lets
 * the first frame settle, while in the test face (fake activate + empty temporary workspace) the
 * synchronous assertions finish first, undisturbed by the prompt (a delayed callback landing on the
 * restored stand-in is swallowed by the internal catch in maybeOffer).
 */
export const SCAFFOLD_PROMPT_DELAY_MS = 2000;

/** Product-face wiring (workspace/window/commands from vscode; delay see SCAFFOLD_PROMPT_DELAY_MS) */
export function offerDemoGameScaffoldFromVscode(): void {
  const deps = {
    readdirSync: (dirPath: string) => fs.readdirSync(dirPath),
    workspaceFolders: vscode.workspace.workspaceFolders,
    showInformationMessage: (message: string, ...items: string[]) =>
      vscode.window.showInformationMessage(message, ...items),
    executeCommand: (command: string) => vscode.commands.executeCommand(command)
  };
  setTimeout(() => {
    void maybeOfferDemoGameScaffold(deps);
  }, SCAFFOLD_PROMPT_DELAY_MS);
}
