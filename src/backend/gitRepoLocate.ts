/**
 * IDE-GIT-002: locate the owning Git repository by file.
 * User constraints (2026-10-29): on by default, queried on demand -- locating only happens inside requests after
 * enabling, never automatically on activation / file open / cursor / selection changes. This module is a pure function
 * (dependency injection), touches no git subprocess (executability probing is injected by the caller face), no vscode API,
 * and is only entered through the enable-gated caller face (when the `enabled` argument is off there is no probing,
 * no reading or writing).
 *
 * Semantics:
 * - Multiple workspaces: take the longest root containing the file (longest prefix), search upward only within that
 *   root, never crossing the workspace root (guards against unrelated repositories outside the root).
 * - Nested repositories: nearest hit wins (an inner `.git` before an outer one).
 * - worktree/submodule: `.git` is a file (gitdir pointer); a gitDir containing `commondir` is judged a
 *   worktree (independent HEAD per working tree), otherwise a submodule/normal repository. repoRoot is always the working tree root.
 * - Non-Git file / file outside the workspace: returns a structured reason, paired with `describeGitRepoLocation`
 *   to produce explicit feedback.
 */

import * as path from 'path';
import * as fs from 'fs';
import { pathApiFor } from './workspacePath';

/** Locating dependency injection face (pure function testable, no vscode/fs real face). */
export interface GitRepoLocationDeps {
  /** Probe whether <dir> contains `.git` and its form: directory | file (gitdir pointer) | none. */
  probeGitMarker(dir: string): 'dir' | 'file' | null;
  /** Read the `.git` file content (the gitdir pointer of a worktree/submodule). */
  readGitFile(absPath: string): string | null;
  /** Whether a path is a directory (for gitDir/commondir existence). */
  isDirectory(absPath: string): boolean;
}

/** Locating result: a hit repository, or a structured failure reason. */
export type GitRepoLocation =
  | { kind: 'repo'; repoRoot: string; gitDir: string; isWorktree: boolean }
  | { kind: 'none'; reason: 'disabled' | 'no-workspace' | 'outside-repo' };

/** Resolve the `gitdir: <path>` pointer in the `.git` file (resolved relative to the directory holding the .git file). */
function resolveGitDirFile(gitFilePath: string, deps: GitRepoLocationDeps): string | null {
  const content = deps.readGitFile(gitFilePath);
  if (!content) return null;
  const m = /^gitdir:\s*(.+)$/m.exec(content);
  if (!m) return null;
  const P = pathApiFor(gitFilePath);
  return P.resolve(P.dirname(gitFilePath), m[1].trim());
}

/**
 * Locate the owning Git repository by file.
 * @param enabled feature switch -- off returns disabled without probing (locating only in requests after enabling).
 * @returns the hit repository (with worktree flag) or a structured failure reason.
 */
export function locateGitRepository(
  filePath: string,
  workspaceRoots: readonly string[],
  enabled: boolean,
  deps: GitRepoLocationDeps
): GitRepoLocation {
  if (!enabled) {
    return { kind: 'none', reason: 'disabled' };
  }
  const P = pathApiFor(filePath);

  // multiple workspaces: take the longest root containing the file (longest prefix); none -> no-workspace
  const root = workspaceRoots
    .filter((w) => filePath === w || filePath.startsWith(w + P.sep))
    .sort((a, b) => b.length - a.length)[0];
  if (!root) {
    return { kind: 'none', reason: 'no-workspace' };
  }

  // walk up from the file's directory to the workspace root (inclusive); nearest hit wins, never crossing the root
  let dir = P.dirname(filePath);
  for (;;) {
    const marker = deps.probeGitMarker(dir);
    if (marker === 'dir') {
      return { kind: 'repo', repoRoot: dir, gitDir: P.join(dir, '.git'), isWorktree: false };
    }
    if (marker === 'file') {
      const gitFile = P.join(dir, '.git');
      const gitDir = resolveGitDirFile(gitFile, deps) ?? gitFile;
      const isWorktree = deps.isDirectory(P.join(gitDir, 'commondir'));
      return { kind: 'repo', repoRoot: dir, gitDir, isWorktree };
    }
    if (dir === root) {
      break;
    }
    const parent = P.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  return { kind: 'none', reason: 'outside-repo' };
}

/** Real fs dependency face (probe / read pointer / is-directory), for the caller face to wire locating. */
export function realGitRepoLocationDeps(): GitRepoLocationDeps {
  return {
    probeGitMarker(dir: string): 'dir' | 'file' | null {
      const marker = path.join(dir, '.git');
      let stat: fs.Stats | undefined;
      try {
        stat = fs.statSync(marker);
      } catch {
        return null;
      }
      if (stat.isDirectory()) return 'dir';
      if (stat.isFile()) return 'file';
      return null;
    },
    readGitFile(absPath: string): string | null {
      try {
        return fs.readFileSync(absPath, 'utf8');
      } catch {
        return null;
      }
    },
    isDirectory(absPath: string): boolean {
      try {
        return fs.statSync(absPath).isDirectory();
      } catch {
        return false;
      }
    },
  };
}

/** Explicit feedback copy for locating failure/hit (for command/view presentation). */
export function describeGitRepoLocation(result: GitRepoLocation): string {
  if (result.kind === 'repo') {
    return `已定位 Git 仓库:${result.repoRoot}${result.isWorktree ? '（worktree）' : ''}`;
  }
  switch (result.reason) {
    case 'outside-repo':
      return '文件不在任何 Git 仓库内（该工作区无 .git 标记）';
    case 'no-workspace':
      return '文件不属于任何已打开的工作区';
    case 'disabled':
      return '文件历史功能已关闭';
  }
}

/** Actionable hint when Git is unavailable (guide installation / PATH configuration). */
export function describeGitUnavailable(): string {
  return '未检测到 Git 可执行文件（git --version 失败）：请安装 Git，或将其加入 PATH 后重试';
}
