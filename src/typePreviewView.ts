/**
 * RUST-167 type preview view adapter layer: the TreeView shell around the
 * pure-core typePreviewModel. Data is not cached — every getChildren computes
 * fresh through deps.getModel (the view follows export/registry changes
 * naturally, no event chain attached); jumps go through internal commands,
 * line numbers 1-based -> editor 0-based. A restricted host (fake-vscode has
 * no createTreeView) degrades to registerTreeDataProvider (same rule as
 * hotReloadHistoryView).
 */

import * as vscode from 'vscode';
import {
  type TypePreviewJump,
  type TypePreviewModel,
  type TypePreviewNode
} from './backend/typePreviewModel';

export const TYPE_PREVIEW_VIEW_ID = 'kbengine.typePreview';
export const TYPE_PREVIEW_JUMP_COMMAND = 'kbengine.typePreview.jump';
export const TYPE_PREVIEW_REFRESH_COMMAND = 'kbengine.typePreview.refresh';

export interface TypePreviewViewDeps {
  /** Production passes vscode.window.registerTreeDataProvider; tests inject a recording stand-in */
  registerTreeDataProvider: (viewId: string, provider: vscode.TreeDataProvider<TypePreviewNode>) => unknown;
  registerCommand: (id: string, callback: (...args: never[]) => unknown) => unknown;
  /** Source jump execution side: production = openTextDocument+showTextDocument (reveal the line); tests inject a recording stand-in */
  openSource: (jump: TypePreviewJump) => void | Promise<void>;
  /** Model supply side (computed fresh): the wiring layer builds it from the managers / custom type registry on the spot */
  getModel: () => TypePreviewModel;
}

export interface TypePreviewViewHandle {
  refresh(): void;
  dispose(): void;
}

export function registerTypePreviewView(deps: TypePreviewViewDeps): TypePreviewViewHandle {
  const emitter = new vscode.EventEmitter<void>();
  let model: TypePreviewModel;

  const provider: vscode.TreeDataProvider<TypePreviewNode> = {
    onDidChangeTreeData: emitter.event,
    getTreeItem(node: TypePreviewNode): vscode.TreeItem {
      const item = new vscode.TreeItem(
        node.label,
        node.children && node.children.length > 0
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.None
      );
      if (node.description) {
        item.description = node.description;
      }
      if (node.jump) {
        item.command = {
          command: TYPE_PREVIEW_JUMP_COMMAND,
          title: '跳转来源',
          arguments: [node.jump]
        };
      }
      return item;
    },
    getChildren(node?: TypePreviewNode): TypePreviewNode[] {
      if (!node) {
        model = deps.getModel();
        return model.root.children ?? [];
      }
      return node.children ?? [];
    }
  };

  const jumpDisposable = deps.registerCommand(TYPE_PREVIEW_JUMP_COMMAND, ((jump: TypePreviewJump) => {
    return deps.openSource(jump);
  }) as never);
  const refreshDisposable = deps.registerCommand(TYPE_PREVIEW_REFRESH_COMMAND, (() => {
    emitter.fire(undefined);
  }) as never);
  const providerDisposable = deps.registerTreeDataProvider(TYPE_PREVIEW_VIEW_ID, provider);

  return {
    refresh: (): void => {
      emitter.fire(undefined);
    },
    dispose: (): void => {
      emitter.dispose();
      for (const disposable of [jumpDisposable, refreshDisposable, providerDisposable]) {
        (disposable as { dispose?: () => void })?.dispose?.();
      }
    }
  };
}

/** Default jump execution side of the wiring layer: open the real source file and reveal the 1-based line (editor 0-based) */
export async function openTypePreviewSource(jump: TypePreviewJump): Promise<void> {
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(jump.uri));
  const editor = await vscode.window.showTextDocument(document);
  const line = Math.max(0, Math.min(jump.line - 1, document.lineCount - 1));
  editor.revealRange(
    new vscode.Range(line, 0, line, 0),
    vscode.TextEditorRevealType.InCenter
  );
}

/** Pure-core re-export: the wiring layer (buildTypePreviewInputFromManagers) and the tests share one entry */
export { buildTypePreviewModel } from './backend/typePreviewModel';
export type { TypePreviewModel, TypePreviewNode, TypePreviewInput, TypePreviewCoverage, TypePreviewJump } from './backend/typePreviewModel';
