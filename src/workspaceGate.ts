import * as vscode from 'vscode';
import { ensureAnchorScanRoot, getExternalScanRoots } from './scanRoots';

/**
 * Workspace gating (book PR-002 / AUDIT-003 negative case):
 *
 * Status before gating: onLanguage:python activation had no workspace-feature check -- any Python workspace
 * (with nothing to do with KBEngine) activated and pulled up the whole KBEngine machinery: IndexScheduler first scan
 * enqueued, EntityMappingManager three watchers plus a full .def scan, PythonClassIndex
 * background full .py scan. After gating: at activation a bounded feature probe runs first and confirms the workspace really has
 * KBEngine features (.def / entities.xml / types.xml / alias.xml / kbengine*.xml)
 * before the indexing machinery starts; a pure Python workspace without features gets zero background scans, zero watchers.
 *
 * Two guarantees that behaviour results stay unchanged:
 * 1. fail-open: if the probe itself throws (VS Code API exception etc.) it is always treated as "is a KBEngine workspace",
 *    back to the full pre-gate startup path;
 * 2. on-demand startup fallback: when the gate did not open, any call through EntityMappingManager's public query/command
 *    entries first runs an idempotent ensureStartup() -- the result is the same as before gating (queries always wait for
 *    the full criteria), only the startup cost moves from "unconditional at activation" to "real evidence of use".
 */

/** KBEngine workspace features (one merged vscode.workspace.findFiles probe, true on the first hit) */
const KBENGINE_SIGNAL_GLOB =
  '{**/*.def,**/entities.xml,**/types.xml,**/alias.xml,**/kbengine*.xml}';

export interface WorkspaceGateDeps {
  /** findFiles injection (fake-vscode test face); production uses vscode.workspace.findFiles */
  findFiles: (
    include: string,
    maxResults: number
  ) => Thenable<Array<{ fsPath: string }>>;
  /** Workspace folder root list (empty = no workspace, directly judged non-KBEngine) */
  workspaceRoots: readonly string[];
}

/**
 * Bounded feature probe: one merged-glob findFiles (maxResults=1, short-circuits on the first hit),
 * no whole-repo walk; no workspace folders -> false (no KBEngine features to speak of).
 * Any exception -> true (fail-open, pre-gate behaviour kept).
 */
export async function detectKbEngineWorkspace(
  deps: WorkspaceGateDeps
): Promise<boolean> {
  if (deps.workspaceRoots.length === 0) {
    return false;
  }
  try {
    const hits = await deps.findFiles(KBENGINE_SIGNAL_GLOB, 1);
    return hits.length > 0;
  } catch {
    // fail-open: a failed probe does not punish KBEngine workspaces, falls back to the full startup
    return true;
  }
}

/**
 * Activation-time gating decision entry. Production: reads the real vscode.workspace.
 * Returns true = let the indexing machinery start (same as before gating).
 */
export async function shouldStartKbEngineIndexing(): Promise<boolean> {
  const roots = (vscode.workspace.workspaceFolders ?? [])
    .map(folder => folder?.uri?.fsPath)
    .filter((fsPath): fsPath is string => typeof fsPath === 'string');
  // an external scan root is itself KBEngine intent (2026-11-23): when kbengine.assetsRoot points outside the workspace
  // the workspace findFiles of the signal globs below finds no feature -> the gate never opens ->
  // the warm-up pipeline (status bar progress) never starts, an external-root workspace never shows progress. Same
  // criteria as the generators' external-root awareness: a scan root present = let through, the signal globs only serve
  // workspaces "without an external root". A parse failure does not punish, falls through to signal probing (fail-open unchanged).
  try {
    if (getExternalScanRoots().length > 0) {
      return true;
    }
  } catch {
    // falls into the signal glob probe below
  }
  // anchor awareness (2026-11-23 second-stage order): when config/derived/folder top level are all absent but the workspace has
  // the engine default layout (entities.xml/entity_defs), the warm-up pipeline (status bar progress) is likewise
  // let through -- otherwise the gate never opens and status bar progress and the index are both missing. Same
  // criteria as the anchor leg of findFilesAcrossRoots; a probe failure does not punish (fail-open: falls into signal probing).
  try {
    const anchorRoot = await ensureAnchorScanRoot();
    if (anchorRoot) {
      return true;
    }
  } catch {
    // falls into the signal glob probe below
  }
  return detectKbEngineWorkspace({
    workspaceRoots: roots,
    findFiles: (include, maxResults) =>
      vscode.workspace.findFiles(include, null, maxResults)
  });
}
