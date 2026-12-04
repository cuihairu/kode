/**
 * IDE-GIT-006: open a historical version and compare the matching change.
 * Clicking a sidebar commit opens a read-only diff of that version against
 * its parent in the main editor area, plus an action to open that version's
 * content read-only. Core constraints (acceptance):
 * - Workspace files are never overwritten: both diff sides and content opens
 *   go through virtual documents (the kode-git-version scheme's
 *   TextDocumentContentProvider); never writes to disk, never opens a real
 *   file URI.
 * - Virtual documents are isolated by repo/commit/path: the URI encodes
 *   repoRoot + commit + filePath together; the provider decodes each URI and
 *   fetches content independently, so different repos/commits/paths never
 *   taint each other.
 * - Root commits / deleted files / contentless versions are handled
 *   explicitly: a missing parent (root or first commit) leaves the left side
 *   empty; a path absent in that commit (deleted / never created) leaves the
 *   right side empty; both empty = a contentless version.
 *
 * The query face uniformly goes through the IDE-GIT-003 bounded read-only
 * executor (`git show <commit>:<path>` for content,
 * `git rev-list --parents -n1 <commit>` for the root-commit verdict) — never
 * unbounded reads, never opening real workspace files.
 */

import * as path from 'path';
import * as vscode from 'vscode';
import {
  type GitRunOptions,
  type GitRunOutcome,
} from './backend/gitRunner';
import { sharedGitQueryGate, type GitQueryRequest } from './backend/gitQueryGate';
import { pathApiFor } from './backend/workspacePath';

/** The virtual-document scheme: content is always read-only (a provider only, no editing capability). */
export const GIT_HISTORY_VERSION_SCHEME = 'kode-git-version';

/** The content-query dependency-injection face (pure and testable; the default goes through the IDE-GIT-011 coordination gate before the executor). */
export interface VersionQueryDeps {
  /** Runs one read-only Git command (default: through the IDE-GIT-011 coordination gate -> IDE-GIT-003 runGitReadOnly). */
  runGit(args: readonly string[], options: GitRunOptions, request?: GitQueryRequest): Promise<GitRunOutcome>;
  /** Timeout (default 10s; content is bounded). */
  timeoutMs: number;
  /** Per-stream output cap (default 2MiB; content is bounded). */
  maxOutputBytes: number;
}

export function defaultVersionQueryDeps(deps?: Partial<VersionQueryDeps>): VersionQueryDeps {
  return {
    // Commit content (git show) is cached through the coordination gate: the same (repo,commit,path) reuses it; entries/bytes bounded.
    runGit: (args, options, request) =>
      sharedGitQueryGate.run(
        args,
        { ...options, token: request?.token },
        { bypassCache: request?.bypassCache }
      ),
    timeoutMs: 10_000,
    maxOutputBytes: 2 * 1024 * 1024,
    ...deps,
  };
}

/**
 * Converts a file's absolute path to a repo-relative path (content queries
 * use `<commit>:<relPath>`). The path must sit inside repoRoot (defensive:
 * an escape is refused), `/`-separated for git.
 */
export function relativeVersionPath(repoRoot: string, filePath: string): string | null {
  // WIN-3: path is chosen by the input's style (on win32, /repo would be anchored by resolve to the current drive, and the rel would
  // then carry \ and trip the escape refusal — POSIX inputs must go through path.posix).
  const P = pathApiFor(filePath);
  const abs = P.resolve(filePath);
  const root = P.resolve(repoRoot);
  if (abs === root) return '';
  if (!abs.startsWith(root + P.sep)) return null;
  const rel = P.relative(root, abs);
  // Exact `..`/`.` parent segments are refused (legitimate file names like a..py are fine); a win32 rel is \-separated
  // as the norm, so normalize to `/` first, then look for leftover backslashes (a literal \ in a POSIX file name keeps the refusal contract).
  const segments = rel.split(P.sep);
  if (segments.some(segment => segment === '..' || segment === '.')) return null;
  const posixRel = rel.split(P.sep).join('/');
  if (posixRel.includes('\\')) return null;
  return posixRel;
}

/** Builds a virtual-document URI (encodes repoRoot + commit + filePath; three-key isolation). */
export function makeVersionUri(repoRoot: string, commit: string, filePath: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: GIT_HISTORY_VERSION_SCHEME,
    path: pathApiFor(filePath).resolve(filePath),
    query: `repo=${encodeURIComponent(repoRoot)}&commit=${encodeURIComponent(commit)}`,
  });
}

/** Decodes a virtual-document URI's three keys (repo/commit/path). */
export function decodeVersionUri(uri: vscode.Uri): { repoRoot: string; commit: string; filePath: string } {
  const query = new URLSearchParams(uri.query);
  const repoRoot = query.get('repo') ?? '';
  const commit = query.get('commit') ?? '';
  const filePath = uri.path;
  return { repoRoot, commit, filePath };
}

/** Content-query result: content / the path absent in that commit (deleted or never created; right side empty) / failure. */
export type VersionContentResult =
  | { kind: 'content'; content: string }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

/** Fetches the `<commit>:<path>` version content (bounded execution; a missing path reports missing). */
export async function queryVersionContent(
  repoRoot: string,
  commit: string,
  filePath: string,
  deps: VersionQueryDeps,
  request?: GitQueryRequest
): Promise<VersionContentResult> {
  const rel = relativeVersionPath(repoRoot, filePath);
  if (rel === null) {
    return { kind: 'error', message: '文件不在该仓库内,无法读取版本内容' };
  }
  // The empty-commit sentinel (a root commit's parent side / a parentless version): the whole side is treated as empty, Git is not queried.
  if (commit === 'EMPTY' || commit === '') {
    return { kind: 'missing' };
  }
  const outcome = await deps.runGit(
    ['show', `${commit}:${rel}`],
    { cwd: repoRoot, timeoutMs: deps.timeoutMs, maxOutputBytes: deps.maxOutputBytes },
    request
  );
  if (outcome.kind === 'ok') {
    return { kind: 'content', content: outcome.stdout };
  }
  if (outcome.kind === 'exit' && /does not exist|exists on disk|no such path/i.test(outcome.stderr)) {
    return { kind: 'missing' };
  }
  return { kind: 'error', message: summarizeVersionError(outcome) };
}

/**
 * Parent-commit verdict result: tells "confirmed root commit (no parent)"
 * from "verdict failed". Audit finding: treating a failed parent query as a
 * root commit makes the diff view wrongly show the whole file as added.
 */
export type ParentCommitResult =
  | { kind: 'parent'; hash: string }
  | { kind: 'root' }
  | { kind: 'error'; outcome: GitRunOutcome };

/** Parent-commit verdict: root commit (no parent) -> root, otherwise the first parent hash -> parent; a failed query -> error. */
export async function getParentCommit(
  repoRoot: string,
  commit: string,
  deps: VersionQueryDeps,
  request?: GitQueryRequest
): Promise<ParentCommitResult> {
  const outcome = await deps.runGit(
    ['rev-list', '--parents', '-n1', commit],
    { cwd: repoRoot, timeoutMs: deps.timeoutMs, maxOutputBytes: 4096 },
    request
  );
  if (outcome.kind !== 'ok') return { kind: 'error', outcome };
  const tokens = outcome.stdout.trim().split(/\s+/);
  if (tokens.length < 2) return { kind: 'root' };
  return { kind: 'parent', hash: tokens[1] ?? '' };
}

/** Git failure summary (reuses the IDE-GIT-005 style: a structured result -> one line of copy). */
export function summarizeVersionError(outcome: GitRunOutcome): string {
  if (outcome.kind === 'exit' && outcome.stderr) return outcome.stderr.trim().split('\n')[0] || 'git 非零退出';
  if (outcome.kind === 'spawn') return outcome.message ?? 'git 进程启动失败';
  if (outcome.kind === 'timeout') return '读取版本超时(有界执行已终止)';
  if (outcome.kind === 'cancelled') return '读取已取消';
  if (outcome.kind === 'output-limit') return '版本内容超限(有界执行已终止)';
  if (outcome.kind === 'invalid-args') return `参数被拒:${outcome.reason ?? ''}`;
  return '未知错误';
}

/**
 * The virtual-document content provider (kode-git-version): decodes the URI's
 * three keys and fetches that version's content independently. A missing path
 * returns an empty string (the deleted side / a root commit's parent side); a
 * failed read throws (user visible).
 */
export class GitHistoryVersionContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly deps: VersionQueryDeps) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { repoRoot, commit, filePath } = decodeVersionUri(uri);
    const result = await queryVersionContent(repoRoot, commit, filePath, this.deps);
    if (result.kind === 'content') return result.content;
    if (result.kind === 'missing') return '';
    throw new Error(`无法读取 ${commit} 版本:${result.message}`);
  }
}

/**
 * Opens a read-only diff of the commit version vs its parent (both sides
 * virtual documents; workspace files are never overwritten). A root commit's
 * parent side is empty (the whole file shows as added); when this commit
 * deletes the file, the right column is empty.
 * parentFilePath (IDE-GIT-007): the file's path in the parent commit — a
 * rename commit's parent side sits at the old path; the default is filePath
 * (non-rename commits have the same path on both sides).
 */
export async function openVersionDiff(
  filePath: string,
  repoRoot: string,
  commit: string,
  deps: VersionQueryDeps,
  parentFilePath?: string
): Promise<void> {
  const parent = await getParentCommit(repoRoot, commit, deps);
  if (parent.kind === 'error') {
    throw new Error(`无法判定父提交(${commit.slice(0, 8)}):${summarizeVersionError(parent.outcome)}`);
  }
  const left = makeVersionUri(
    repoRoot,
    parent.kind === 'parent' ? parent.hash : 'EMPTY',
    parentFilePath ?? filePath
  );
  const right = makeVersionUri(repoRoot, commit, filePath);
  const label = `${path.basename(filePath)} @ ${commit.slice(0, 8)}`;
  await vscode.commands.executeCommand(
    'vscode.diff',
    left,
    right,
    `${label}（本提交 vs 父版本）`
  );
}

/** Opens that version's content read-only (a virtual document, no editing capability, nothing on disk). */
export async function openVersionContent(
  filePath: string,
  repoRoot: string,
  commit: string
): Promise<void> {
  const uri = makeVersionUri(repoRoot, commit, filePath);
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc, { preview: false });
}
