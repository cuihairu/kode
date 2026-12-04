/**
 * IDE-GIT-005: file history list entry (the Kode sidebar history view).
 * User constraint (2026-10-29): on by default, query on demand — this view queries only when the user
 * initiates via "Kode: View File History" (explorer/editor context menu/command palette); construction and the
 * idle state make **zero Git calls** (no query, only action guidance shown); when the feature is off the entry is
 * already hidden by the when clause (IDE-GIT-001), the command body short-circuits through
 * runGitHistoryWhenEnabled, and location also returns disabled.
 *
 * Structure: a pure state machine (item construction/paging/guidance text testable) + a thin TreeDataProvider wrapper
 * (the vscode dependency lives only in item mapping, testable via fake-vscode). The history swimlane view hangs under the
 * existing kbengine-explorer container, same family as quickActions/serverControl (TreeDataProvider).
 * View title = file name @ base commit (top bar of the newest page; HEAD when empty).
 */

import * as path from 'path';
import { pathApiFor } from './backend/workspacePath';
import * as vscode from 'vscode';
import {
  DEFAULT_GIT_LOG_PAGE_SIZE,
  queryGitCommitLog,
  type GitCommitEntry,
  type GitCommitLogResult,
} from './backend/gitCommitLog';
import type { GitRunOutcome } from './backend/gitRunner';
import {
  describeGitRepoLocation,
  describeGitUnavailable,
  locateGitRepository,
  realGitRepoLocationDeps,
  type GitRepoLocation,
} from './backend/gitRepoLocate';
import { GitCancelSource, type GitQueryRequest } from './backend/gitQueryGate';
import { l10nText } from './nlsRuntime';

/** View entries: commit records / load next page / guidance or status (zero Git calls without a query). */
export type GitHistoryItem =
  | {
      kind: 'commit';
      entry: GitCommitEntry;
      index: number;
      /** Owning file and repository (the three keys locating the virtual document for IDE-GIT-006 version diff/content). */
      filePath: string;
      repoRoot: string;
      /**
       * The file's path on the parent commit (IDE-GIT-007): a rename commit's parent side holds the old path,
       * so the diff left column can fetch content by the parent version's real path; defaults to filePath.
       */
      parentFilePath: string;
    }
  | { kind: 'next-page'; loadedCount: number }
  | { kind: 'message'; message: string; tone: 'guidance' | 'warning' };

/** View state machine: idle (zero Git) -> locate -> load (page accumulation) / explicit failure. */
export type GitHistoryState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | {
      kind: 'loaded';
      filePath: string;
      repoRoot: string;
      entries: GitCommitEntry[];
      page: number;
      pageSize: number;
      hasMore: boolean;
      /** IDE-GIT-007 tracking boundary (only when the head is reached): the oldest commit ends with a delete/copy, labeled honestly. */
      boundary?: { kind: 'copy-or-move'; atCommit: string; atPath: string } | null;
    }
  | { kind: 'untracked'; filePath: string }
  | { kind: 'no-history'; filePath: string }
  | { kind: 'no-commits' }
  | { kind: 'error'; message: string };

export interface GitHistoryDeps {
  /** Locate the owning repository (default: locateGitRepository + current workspace root + the real fs face). */
  locateGitRepo(filePath: string, enabled: boolean): GitRepoLocation;
  /** Query paged commit records (default: IDE-GIT-004 queryGitCommitLog; the request carries token/refresh). */
  queryLog(
    filePath: string,
    repoRoot: string,
    page: number,
    pageSize: number,
    continuation?: { parentCommit: string; path: string },
    request?: GitQueryRequest
  ): Promise<GitCommitLogResult>;
  /** Entries per page (default 50; the hard cap is clamped by IDE-GIT-004). */
  pageSize: number;
}

export function defaultGitHistoryDeps(deps?: Partial<GitHistoryDeps>): GitHistoryDeps {
  return {
    locateGitRepo: (filePath, enabled) =>
      locateGitRepository(
        filePath,
        (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
        enabled,
        realGitRepoLocationDeps()
      ),
    queryLog: (filePath, repoRoot, page, pageSize, continuation, request) =>
      queryGitCommitLog(
        { repoRoot, filePath, page, pageSize, follow: true, continuation },
        undefined,
        request
      ),
    pageSize: DEFAULT_GIT_LOG_PAGE_SIZE,
    ...deps,
  };
}

/** Build view entries from state (pure function: guidance text / next page / commit rows). */
export function buildHistoryItems(state: GitHistoryState): GitHistoryItem[] {
  switch (state.kind) {
    case 'idle':
      return [
        {
          kind: 'message',
          tone: 'guidance',
          message: l10nText(
            'Not queried yet: right-click a file and choose "Kode: Show File History", or run the same command from the Command Palette'
          ),
        },
      ];
    case 'loading':
      return [{ kind: 'message', tone: 'guidance', message: l10nText('Querying file history…') }];
    case 'loaded': {
      const items: GitHistoryItem[] = state.entries.map((entry, index) => {
        // IDE-GIT-007: opening this version's content must use "the path at that commit", not the current path
        // (pre-rename old-path commits use the old path, otherwise `git show <commit>:<current path>` finds nothing).
        const filePath = entry.pathAtCommit
          ? pathApiFor(state.repoRoot).join(state.repoRoot, entry.pathAtCommit)
          : state.filePath;
        // Path at parent commit = the next (older) record's pathAtCommit; unknown within the page (the oldest entry
        // or non-follow) falls back to the same path — the rename commit's parent side takes the old path accordingly.
        const next = state.entries[index + 1];
        const parentFilePath = next?.pathAtCommit
          ? pathApiFor(state.repoRoot).join(state.repoRoot, next.pathAtCommit)
          : filePath;
        return { kind: 'commit', entry, index, filePath, repoRoot: state.repoRoot, parentFilePath };
      });
      if (state.hasMore) {
        items.push({ kind: 'next-page', loadedCount: state.entries.length });
      }
      // IDE-GIT-007: tracking reached the head and the oldest commit ends with a delete/copy (not a clean rename chain) —
      // backtracking along the rename chain stops here, the boundary is reported honestly, never pretending to continue.
      if (!state.hasMore && state.boundary?.kind === 'copy-or-move') {
        items.push({
          kind: 'message',
          tone: 'warning',
          message: l10nText(
            'History stops at a copy/move boundary (commit {commit} for path {path} cannot continue along the rename chain)',
            { commit: state.boundary.atCommit.slice(0, 8), path: state.boundary.atPath }
          ),
        });
      }
      return items;
    }
    case 'untracked':
      return [{
        kind: 'message',
        tone: 'warning',
        message: l10nText('Untracked file (not in Git index or history): {file}', { file: path.basename(state.filePath) }),
      }];
    case 'no-history':
      return [{
        kind: 'message',
        tone: 'warning',
        message: l10nText('Tracked but no commit history yet (staged, uncommitted): {file}', { file: path.basename(state.filePath) }),
      }];
    case 'no-commits':
      return [{ kind: 'message', tone: 'warning', message: l10nText('This repository has no commits yet') }];
    case 'error':
      return [{ kind: 'message', tone: 'warning', message: state.message }];
  }
}

/** View title: file name @ base commit (short hash of the newest page's top bar; falls back to the default when not loaded). */
export function historyViewTitle(state: GitHistoryState): string {
  if (state.kind !== 'loaded') return l10nText('File History');
  const base = state.entries[0]?.hash.slice(0, 8) ?? 'HEAD';
  return `${path.basename(state.filePath)} @ ${base}`;
}

/**
 * File history tree (sidebar kbengine.gitHistory).
 * showHistory fires only from user entry points; loadNextPage only on an explicit "load next page" click.
 */
export class GitHistoryTreeProvider implements vscode.TreeDataProvider<GitHistoryItem> {
  private readonly changeEmitter = new vscode.EventEmitter<GitHistoryItem | undefined | void>();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private state: GitHistoryState = { kind: 'idle' };
  /**
   * IDE-GIT-011: view-level cancellation token — cancels all in-flight queries of this view when the view
   * closes/unloads, propagated to the child process through the coordination gate (no Git child process left behind).
   */
  private viewToken = new GitCancelSource();
  private lastFile: string | null = null;
  private lastEnabled = true;
  /** IDE-GIT-011 generation guard: incremented on every entry; a restored in-flight query is dropped when the generation has moved on. */
  private generation = 0;

  constructor(private readonly deps: GitHistoryDeps) {}

  /** View close/unload: cancel in-flight queries (no child process left behind). */
  dispose(): void {
    this.generation += 1;
    this.viewToken.cancel();
  }

  /**
   * IDE-GIT-011: view hidden (user collapsed/switched the panel) — cancel the current in-flight query and swap in a new
   * token, so queries stay usable after reopening the view (the token never dies permanently because of one hide).
   */
  cancelInFlight(): void {
    this.generation += 1;
    this.viewToken.cancel();
    this.viewToken = new GitCancelSource();
  }

  /** IDE-GIT-011: explicit refresh — re-fetch the latest HEAD for the current file (bypassing the cache). */
  async refresh(): Promise<void> {
    if (this.lastFile) {
      await this.showHistory(this.lastFile, this.lastEnabled);
    }
  }

  private fire(): void {
    this.changeEmitter.fire();
  }

  getState(): GitHistoryState {
    return this.state;
  }

  getTreeItem(item: GitHistoryItem): vscode.TreeItem {
    const tree = new vscode.TreeItem(item.kind === 'commit' ? item.entry.subject : '');
    if (item.kind === 'commit') {
      tree.description = `${item.entry.authorName} · ${item.entry.authorDate}`;
      tree.tooltip = [
        item.entry.hash,
        `${item.entry.authorName} <${item.entry.authorEmail}>`,
        l10nText('Author date: {date}', { date: item.entry.authorDate }),
        l10nText('Commit date: {date}', { date: item.entry.commitDate }),
        item.entry.subject,
        item.entry.body,
      ]
        .filter((line) => line.trim() !== '')
        .join('\n');
      tree.contextValue = 'gitCommit';
      // IDE-GIT-006: clicking a commit record opens a read-only diff of that version vs the parent in the main editor area;
      // IDE-GIT-007: the 4th argument is the path at the parent commit (a rename commit's parent side takes the old path).
      tree.command = {
        command: 'kbengine.git.openVersionDiff',
        title: l10nText('Open version diff'),
        arguments: [item.entry.hash, item.filePath, item.repoRoot, item.parentFilePath],
      };
    } else if (item.kind === 'next-page') {
      tree.label = l10nText('Load next page ({count} loaded)', { count: item.loadedCount });
      tree.command = { command: 'kbengine.git.historyNextPage', title: l10nText('Load next page') };
      tree.contextValue = 'gitHistoryNextPage';
    } else {
      tree.label = item.message;
      if (item.tone === 'warning') {
        tree.contextValue = 'gitHistoryWarning';
      }
    }
    return tree;
  }

  getChildren(): GitHistoryItem[] {
    return buildHistoryItems(this.state);
  }

  /** Entry: locate the repository -> first-page query (only on user trigger; explicit queries bypass the cache for the latest HEAD). */
  async showHistory(filePath: string, enabled: boolean): Promise<void> {
    const gen = ++this.generation;
    this.lastFile = filePath;
    this.lastEnabled = enabled;
    if (!enabled) {
      this.state = { kind: 'error', message: l10nText('File history feature is disabled') };
      this.fire();
      return;
    }
    this.state = { kind: 'loading' };
    this.fire();
    const location = this.deps.locateGitRepo(filePath, enabled);
    if (location.kind !== 'repo') {
      this.state = { kind: 'error', message: describeGitRepoLocation(location) };
      this.fire();
      return;
    }
    const result = await this.deps.queryLog(
      filePath,
      location.repoRoot,
      0,
      this.deps.pageSize,
      undefined,
      {
        token: this.viewToken,
        // Explicit refresh: re-fetch HEAD without reading the cache (IDE-GIT-011).
        bypassCache: true,
      }
    );
    if (gen !== this.generation) return; // Generation moved on, discard the old result
    this.state = this.applyResult(filePath, location.repoRoot, result, /* append */ false);
    this.fire();
  }

  /** Paging: append the next page (no duplicates, no gaps; queries only on explicit trigger). */
  async loadNextPage(): Promise<void> {
    if (this.state.kind !== 'loaded' || !this.state.hasMore) return;
    const prev = this.state;
    const gen = this.generation;
    // Continuation start: the previous page's oldest commit's parent commit and the path at that commit (IDE-GIT-007 fix).
    // After a rename boundary `git log --follow --skip=N` breaks, so the query must be re-issued from the parent commit + old path.
    const last = prev.entries[prev.entries.length - 1];
    const continuation =
      last && last.parentHash && last.continuationPath
        ? { parentCommit: last.parentHash, path: last.continuationPath }
        : undefined;
    const result = await this.deps.queryLog(
      prev.filePath,
      prev.repoRoot,
      prev.page + 1,
      prev.pageSize,
      continuation,
      { token: this.viewToken }
    );
    if (gen !== this.generation) return; // Generation moved on, discard the old page
    if (result.kind !== 'page' || result.entries.length === 0) {
      // Page failure/end reached: keep the loaded content, honest texture
      this.state = { ...prev, hasMore: false };
      this.fire();
      return;
    }
    this.state = {
      ...prev,
      entries: [...prev.entries, ...result.entries],
      page: result.page,
      hasMore: result.hasMore,
      boundary: result.boundary ?? prev.boundary ?? null,
    };
    this.fire();
  }

  /** Actionable guidance entry when Git is unavailable (the caller feeds in describeGitUnavailable's text). */
  showUnavailable(): void {
    this.state = { kind: 'error', message: describeGitUnavailable() };
    this.fire();
  }

  private applyResult(
    filePath: string,
    repoRoot: string,
    result: GitCommitLogResult,
    append: boolean
  ): GitHistoryState {
    switch (result.kind) {
      case 'page': {
        const prevEntries = append && this.state.kind === 'loaded' ? this.state.entries : [];
        return {
          kind: 'loaded',
          filePath,
          repoRoot,
          entries: [...prevEntries, ...result.entries],
          page: result.page,
          pageSize: result.pageSize,
          hasMore: result.hasMore,
          boundary: result.boundary ?? null,
        };
      }
      case 'untracked':
        return { kind: 'untracked', filePath };
      case 'no-history':
        return { kind: 'no-history', filePath };
      case 'no-commits':
        return { kind: 'no-commits' };
      case 'git-error':
        return {
          kind: 'error',
          message: l10nText('Failed to query file history: {reason}', { reason: summarizeGitError(result.outcome) }),
        };
    }
  }
}

/** Git failure summary (structured result -> one line of text). */
export function summarizeGitError(outcome: GitRunOutcome): string {
  if (outcome.kind === 'exit' && outcome.stderr) return outcome.stderr.trim().split('\n')[0] || l10nText('git exited non-zero');
  if (outcome.kind === 'spawn') return outcome.message ?? l10nText('failed to start the git process');
  if (outcome.kind === 'timeout') return l10nText('Query timed out (bounded execution terminated)');
  if (outcome.kind === 'cancelled') return l10nText('Query cancelled');
  if (outcome.kind === 'output-limit') return l10nText('Output limit exceeded (bounded execution terminated)');
  if (outcome.kind === 'invalid-args') return l10nText('Arguments rejected: {reason}', { reason: outcome.reason ?? '' });
  return l10nText('Unknown error');
}
