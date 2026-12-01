/**
 * Feature switch and command gate of the IDE-GIT swimlane (file modification history, similar to TortoiseGit).
 *
 * IDE-GIT-001: declare the history feature switch `kbengine.gitHistory.enabled`, on by default.
 * User constraints (2026-10-29): on by default, queried on demand -- being on only provides the entry
 * point; Git is never run on activation, file open, cursor movement or selection changes; no history
 * prefetch, no history-specific listeners, no new resident polling; the query starts only when the user
 * opens the history panel; when the feature is off no Git subprocess or history task is started. This
 * module only carries the switch read and the command gate and never touches a Git subprocess itself.
 */

/** History feature switch setting key (full, with the kbengine. prefix; for onDidChangeConfiguration.affectsConfiguration). */
export const GIT_HISTORY_ENABLED_SETTING = 'kbengine.gitHistory.enabled';
/** Setting key (relative key inside the getConfiguration('kbengine') section, without the kbengine. prefix; for reading). */
export const GIT_HISTORY_ENABLED_KEY = 'gitHistory.enabled';

/** Context key for history view/command visibility (drives `when` clauses through vscode setContext). */
export const GIT_HISTORY_CONTEXT_KEY = 'kode.gitHistoryEnabled';

/** Command ID: view file history (explorer/editor/command palette). */
export const GIT_HISTORY_SHOW_COMMAND = 'kbengine.git.showHistory';

/** Command ID: view history of the selected range (editor selection/command palette). */
export const GIT_HISTORY_SHOW_RANGE_COMMAND = 'kbengine.git.showRangeHistory';

/** Configuration read injection face (same criteria as the rest of the settings read chain). */
export interface GitHistoryConfigReader {
  get<T>(key: string, defaultValue: T): T;
}

/** Read the switch: default (unconfigured) -> true (on by default); explicit true/false read as is.
 * Reading uses the section-relative key (the wiring layer passes the section-scoped reader of getConfiguration('kbengine'),
 * same criteria as engineVersion/managedDir); the full key is only used for the affectsConfiguration check. */
export function readGitHistoryEnabled(reader: GitHistoryConfigReader): boolean {
  return reader.get<boolean>(GIT_HISTORY_ENABLED_KEY, true) === true;
}

/**
 * Command gate: run body only when the switch is on. When the switch is off, even a direct command call runs no Git
 * (body is the only execution face that could touch Git; gate closed = not touched).
 */
export function runGitHistoryWhenEnabled(enabled: boolean, body: () => void): void {
  if (enabled) body();
}

/**
 * Unsaved-content guard before range history (review finding: unsaved insertions/deletions make the disk
 * diff inconsistent with the editor buffer, and mapping the selection against disk content would look up the
 * wrong HEAD lines).
 * Returns null = safe to query; otherwise returns the user-visible rejection reason.
 */
export function rangeHistoryDirtyGuard(isDirty: boolean): string | null {
  if (!isDirty) return null;
  return '编辑器有未保存修改,选中范围历史暂不查询(保存后重试,避免按磁盘旧内容映射到错误 HEAD 行)';
}
