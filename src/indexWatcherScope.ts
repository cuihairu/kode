import * as vscode from 'vscode';

import { PY_SCAN_EXCLUDED_DIRS } from './backend/pythonScanRules';
import {
  isManagedDirPath,
  managedDirRoots
} from './backend/managedDirSelfWrites';

// KODE-PERF duplicate scan suppression: watchPythonIndex is torn down and rebuilt as a whole group in two places --
// workspace folders changes and assetsRoot/enableMroJump configuration changes. Both kinds of events may fire repeatedly
// (repeated notifications of the same configuration, folders events with no substantive change), and every rebuild comes with
// invalidate + a full background rescan -- what the user sees is "scanning and loading all the time".
// Three suppression faces:
// 1) Signature guard: when patterns (workspace glob + external root RelativePattern set) are unchanged,
//    skip the whole-group rebuild -- the watcher set is a pure function of patterns, rebuilding with the same signature is idle work;
// 2) Excluded-directory egress filter: path events hitting PY_SCAN_EXCLUDED_DIRS such as node_modules/.git/out/dist
//    are dropped right at the watcher egress, never reaching the merger/consuming index;
// 3) Managed-directory egress filter: generated stubs/debug artifacts are extension-owned inputs, never user source edits.
//    The filter is anchored to actual roots and is captured when a watcher is created, so an event never starts a config read.

/** patterns signature: string globs as is, RelativePattern joined with base::pattern */
export function watcherPatternSignature(
  patterns: ReadonlyArray<vscode.GlobPattern>
): string {
  return patterns
    .map(pattern => {
      if (typeof pattern === 'string') {
        return pattern;
      }
      const relative = pattern as vscode.RelativePattern & { baseUri?: vscode.Uri; base?: string };
      return `${relative.baseUri?.fsPath ?? relative.base ?? ''}::${relative.pattern}`;
    })
    .join('|');
}

/** Managed roots owned by the current window, plus an explicit external/workspace root when supplied. */
export function getManagedDirRoots(additionalRoots: readonly string[] = []): string[] {
  const workspaceRoots = (vscode.workspace.workspaceFolders ?? [])
    .map(folder => folder?.uri?.fsPath ?? '')
    .filter(root => root.length > 0);
  let setting: unknown;
  try {
    setting = vscode.workspace.getConfiguration('kbengine').get('managedDir');
  } catch {
    setting = undefined;
  }
  return managedDirRoots([...workspaceRoots, ...additionalRoots], setting);
}

/** Whether any path segment hits a scan-excluded directory (node_modules/.git/out/dist etc., same criteria). */
export function isExcludedScanPath(
  fsPath: string,
  managedRoots: readonly string[] = getManagedDirRoots()
): boolean {
  return fsPath
    .split(/[\\/]/)
    .some(part => PY_SCAN_EXCLUDED_DIRS.has(part))
    || isManagedDirPath(fsPath, managedRoots);
}

/**
 * Capture a watcher's managed-path scope once. String globs watch the workspace;
 * RelativePattern globs also own the directory named by their base, including an
 * external assets root that is outside every workspace folder.
 */
export function createWatcherPathFilter(pattern: vscode.GlobPattern): (fsPath: string) => boolean {
  const additionalRoots: string[] = [];
  if (typeof pattern !== 'string') {
    const relative = pattern as vscode.RelativePattern & { baseUri?: vscode.Uri; base?: string };
    const fsPath = relative.baseUri?.fsPath ?? relative.base ?? '';
    if (fsPath) {
      additionalRoots.push(fsPath);
    }
  }
  const roots = getManagedDirRoots(additionalRoots);
  return fsPath => isExcludedScanPath(fsPath, roots);
}

/** Generated source files are not business-code diagnostic targets. debug.json remains a config-contract target. */
export function isManagedDirSourceDocument(document: { uri: vscode.Uri }): boolean {
  const fsPath = document.uri.fsPath;
  if (document.uri.scheme !== 'file' || !/\.(?:py|pyi|def|xml)$/i.test(fsPath)) {
    return false;
  }
  const ownerRoot = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
  return isManagedDirPath(fsPath, getManagedDirRoots(ownerRoot ? [ownerRoot] : []));
}
