import * as vscode from 'vscode';
import { getDefinitionWorkspaceLayout } from './definitionWorkspace';
import { hasKbEngineProjectEvidence } from './backend/kbEngineProjectEvidence';
import { resolveAssetsRootForWorkspace } from './scanRoots';

export function projectContext(root: string, probe = (path: string) =>
  hasKbEngineProjectEvidence(getDefinitionWorkspaceLayout(path)), resolve = resolveAssetsRootForWorkspace) {
  try {
    const assetsRoot = resolve(root) || root;
    const kind = probe(root) ? 'kbengine' : 'other';
    return { root, assetsRoot, kind, automatic: kind === 'kbengine' };
  } catch {
    return { root, assetsRoot: root, kind: 'unknown', automatic: false };
  }
}
export function projectFolders() {
  return (vscode.workspace.workspaceFolders ?? []).filter(folder => projectContext(folder.uri.fsPath).automatic);
}
export function projectRoots() {
  return new Set(projectFolders().map(folder => folder.uri.fsPath));
}
