/**
 * IDE-GIT-010: shows a selection's history and locates that modification (the Kode sidebar
 * range history view). User constraint (2026-10-29): on by default, queried on demand — it runs only
 * when the user invokes "Kode: view selection history" (editor selection context menu/command palette);
 * never prefetches, never hooks editor-switch/selection-change listeners. Structure: a pure state
 * machine (item construction/testable title) + a thin TreeDataProvider wrapper (vscode dependency
 * only in item mapping, testable via fake-vscode).
 *
 * Semantics:
 * - The entry `showSelectionHistory(filePath, repoRoot, range)` first maps the workspace selection
 *   through IDE-GIT-008 to committed (HEAD) line ranges (never treating current line numbers as HEAD
 *   line numbers), then queries that HEAD range's per-commit modification timeline through IDE-GIT-009;
 *   the view presents the "file @ HEAD lines N-M" baseline along with the original selection.
 * - Switching editors/cursors/selections never mis-applies (the view holds its own query results, does
 *   not re-query on editor change, and never applies back to a different editor).
 * - Clicking an entry opens that version vs the parent version diff via `kbengine.git.openRangeHistoryDiff`
 *   and locates the line range within that version's content (the IDE-GIT-006 virtual document, read-only, never written to disk).
 */

import * as path from 'path';
import { pathApiFor } from './backend/workspacePath';
import * as vscode from 'vscode';
import {
  queryRangeTimeline,
  type GitRangeTimelineDeps,
  type RangeChangeEntry,
  type RangeTimelineBoundary,
  type RangeTimelineResult,
  defaultGitRangeTimelineDeps,
} from './backend/gitRangeTimeline';
import {
  mapSelectionToHeadRange,
  type GitSelectionMapDeps,
  type SelectionMapResult,
  type SelectionRange,
  defaultGitSelectionMapDeps,
} from './backend/gitSelectionMap';
import { summarizeGitError } from './gitHistoryTree';
import {
  describeGitRepoLocation,
  locateGitRepository,
  realGitRepoLocationDeps,
  type GitRepoLocation,
} from './backend/gitRepoLocate';
import { GitCancelSource, type GitQueryRequest } from './backend/gitQueryGate';
import { l10nText } from './nlsRuntime';

/** View entries: a modification record (click opens diff + locate)/ guidance or status. */
export type RangeHistoryItem =
  | {
      kind: 'entry';
      entry: RangeChangeEntry;
      /** The file's absolute path at that commit (renames followed: an older-path commit uses the old path). */
      filePath: string;
      repoRoot: string;
      /** The file's absolute path at the parent commit (a rename commit's parent side is at the old path). */
      parentFilePath: string;
    }
  | { kind: 'message'; message: string; tone: 'guidance' | 'warning' };

/** The view state machine: idle (zero Git) -> map + query -> loaded / explicit failure. */
export type RangeHistoryState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | {
      kind: 'loaded';
      /** The current file's absolute path. */
      filePath: string;
      repoRoot: string;
      /** The committed (HEAD) line range (1-based, endpoints inclusive; derived from the mapping result). */
      headStart: number;
      headEnd: number;
      /** The original editor selection (1-based, endpoints inclusive; for display). */
      selectionStart: number;
      selectionEnd: number;
      entries: RangeChangeEntry[];
      boundary: RangeTimelineBoundary;
      /** The number of lines in the selection that are uncommitted/unsaved and unmappable (>0 gets a top warning; the timeline covers committed lines only). */
      unmappedLines: number;
    }
  | { kind: 'no-selection' }
  | { kind: 'has-uncommitted'; message: string }
  | { kind: 'untracked' }
  | { kind: 'no-commits' }
  | { kind: 'invalid'; message: string }
  | { kind: 'error'; message: string };

export interface RangeHistoryDeps {
  /** Locates the owning repo (default: locateGitRepository + the current workspace root + the real fs face). */
  locateGitRepo(filePath: string, enabled: boolean): GitRepoLocation;
  /** Workspace selection -> committed (HEAD) range (default: IDE-GIT-008 mapSelectionToHeadRange; requests carry a token). */
  mapSelection(
    filePath: string,
    repoRoot: string,
    range: SelectionRange,
    request?: GitQueryRequest
  ): Promise<SelectionMapResult>;
  /** HEAD range -> per-commit modification timeline (default: IDE-GIT-009 queryRangeTimeline; requests carry a token). */
  queryTimeline(
    filePath: string,
    repoRoot: string,
    range: SelectionRange,
    request?: GitQueryRequest
  ): Promise<RangeTimelineResult>;
}

export function defaultRangeHistoryDeps(deps?: Partial<RangeHistoryDeps>): RangeHistoryDeps {
  const mapDeps: GitSelectionMapDeps = defaultGitSelectionMapDeps();
  const queryDeps: GitRangeTimelineDeps = defaultGitRangeTimelineDeps();
  return {
    locateGitRepo: (filePath, enabled) =>
      locateGitRepository(
        filePath,
        (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
        enabled,
        realGitRepoLocationDeps()
      ),
    mapSelection: (filePath, repoRoot, range, request) =>
      mapSelectionToHeadRange(filePath, repoRoot, range, mapDeps, request),
    queryTimeline: (filePath, repoRoot, range, request) =>
      queryRangeTimeline(filePath, repoRoot, range, queryDeps, request),
    ...deps,
  };
}

/** Builds view entries from state (pure function: guidance/warning/modification rows). */
export function buildRangeHistoryItems(state: RangeHistoryState): RangeHistoryItem[] {
  switch (state.kind) {
    case 'idle':
      return [
        {
          kind: 'message',
          tone: 'guidance',
          message: l10nText(
            'Not queried yet: select code, right-click "Kode: Show Selection History", or run the same command from the Command Palette'
          ),
        },
      ];
    case 'loading':
      return [{ kind: 'message', tone: 'guidance', message: l10nText('Querying selection history…') }];
    case 'loaded': {
      const items: RangeHistoryItem[] = [];
      if (state.unmappedLines > 0) {
        items.push({
          kind: 'message',
          tone: 'warning',
          message: l10nText(
            '{count} selection lines are uncommitted/unsaved additions or edits and cannot be mapped (timeline below covers committed lines only)',
            { count: state.unmappedLines }
          ),
        });
      }
      state.entries.forEach((entry, index) => {
        const filePath = pathApiFor(state.repoRoot).join(state.repoRoot, entry.path);
        // The path at the parent commit = the older record's path (a rename commit's parent side is at the old path).
        const next = state.entries[index + 1];
        const parentFilePath = next ? pathApiFor(state.repoRoot).join(state.repoRoot, next.path) : filePath;
        items.push({ kind: 'entry', entry, filePath, repoRoot: state.repoRoot, parentFilePath });
      });
      const b = state.boundary;
      if (b.kind === 'origin') {
        items.push({
          kind: 'message',
          tone: 'guidance',
          message: l10nText('Traced to the commit that introduced the range (commit {commit} @ {path})', {
            commit: b.atCommit.slice(0, 8),
            path: b.atPath,
          }),
        });
      } else {
        items.push({
          kind: 'message',
          tone: 'warning',
          message: l10nText('Trace stopped at {commit} @ {path} (merge/copy/no further history; not necessarily complete)', {
            commit: b.atCommit.slice(0, 8),
            path: b.atPath,
          }),
        });
      }
      return items;
    }
    case 'no-selection':
      return [{ kind: 'message', tone: 'guidance', message: l10nText('Select a code range to view its history first') }];
    case 'has-uncommitted':
      return [{ kind: 'message', tone: 'warning', message: state.message }];
    case 'untracked':
      return [{ kind: 'message', tone: 'warning', message: l10nText('File is not tracked by Git; no history to show') }];
    case 'no-commits':
      return [{ kind: 'message', tone: 'warning', message: l10nText('Repository has no commits; no history to show') }];
    case 'invalid':
      return [{ kind: 'message', tone: 'warning', message: state.message }];
    case 'error':
      return [{ kind: 'message', tone: 'warning', message: state.message }];
  }
}

/** The view title: file @ HEAD range (the baseline commit and the original selection); non-loaded states fall back to the default. */
export function rangeHistoryViewTitle(state: RangeHistoryState): string {
  if (state.kind !== 'loaded') return l10nText('Selection History');
  return l10nText('{file} @ HEAD lines {start}-{end}', {
    file: path.basename(state.filePath),
    start: state.headStart,
    end: state.headEnd,
  });
}

/** Derives the loaded state's HEAD range from the mapping result (the union of the ranges; null when none). */
function headSpanFromSegments(
  segments: readonly { headFirstLine: number; headLastLine: number }[]
): { start: number; end: number } | null {
  if (segments.length === 0) return null;
  let start = Infinity;
  let end = 0;
  for (const s of segments) {
    start = Math.min(start, s.headFirstLine);
    end = Math.max(end, s.headLastLine);
  }
  return { start, end };
}

/**
 * The boundary reaching furthest back (oldest) among all range edges. The resolver guarantees a
 * boundary's atCommit is that range's oldest entry (`entries[last].hash`); comparison uses its commit
 * instant; the older wins, and at the same instant an origin ("introduced here") beats a stopped
 * (merge/copy stop); ranges with no entries (resolver gaps, atCommit='') do not participate, and if
 * none participate it falls back to the last range's boundary (same as the old behavior).
 */
function earliestBoundary(
  timelines: readonly { entries: RangeChangeEntry[]; boundary: RangeTimelineBoundary }[]
): RangeTimelineBoundary {
  let best: RangeTimelineBoundary | null = null;
  let bestTime = -Infinity;
  let bestOrigin = false;
  for (const timeline of timelines) {
    const at = timeline.entries.find(e => e.hash === timeline.boundary.atCommit);
    if (!at) continue; // The boundary commit is not among the entries (gap/anomaly) -> that range does not participate in comparison
    const time = Date.parse(at.commitDate);
    const origin = timeline.boundary.kind === 'origin';
    if (
      best === null ||
      time < bestTime ||
      (time === bestTime && origin && !bestOrigin)
    ) {
      best = timeline.boundary;
      bestTime = time;
      bestOrigin = origin;
    }
  }
  return best ?? timelines[timelines.length - 1].boundary;
}

/**
 * The range history tree (sidebar kbengine.gitRangeHistory).
 * showSelectionHistory fires only at user entry points; no editor-switch/selection-change
 * listeners (the view holds its own state; switching editors neither re-queries nor mis-applies).
 */
export class GitRangeHistoryTreeProvider implements vscode.TreeDataProvider<RangeHistoryItem> {
  private readonly changeEmitter = new vscode.EventEmitter<RangeHistoryItem | undefined | void>();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private state: RangeHistoryState = { kind: 'idle' };
  /**
   * IDE-GIT-011: a view-level cancellation token — closing/unloading the view cancels all
   * in-flight queries of this view.
   */
  private viewToken = new GitCancelSource();
  /**
   * IDE-GIT-011 generation guard: repeated selections keep only the newest — each entry increments
   * the generation; when an in-flight query resumes under a replaced generation it is dropped
   * (no state write, never overwriting a newer query).
   */
  private generation = 0;

  constructor(private readonly deps: RangeHistoryDeps) {}

  /** View close/unload: cancels in-flight queries (no child processes left behind). */
  dispose(): void {
    this.generation += 1;
    this.viewToken.cancel();
  }

  /**
   * IDE-GIT-011: view hidden — cancels the current in-flight query (the replaced generation discards
   * old results) and installs a fresh token, so new queries still work after reopening the view.
   */
  cancelInFlight(): void {
    this.generation += 1;
    this.viewToken.cancel();
    this.viewToken = new GitCancelSource();
  }

  private fire(): void {
    this.changeEmitter.fire();
  }

  getState(): RangeHistoryState {
    return this.state;
  }

  getTreeItem(item: RangeHistoryItem): vscode.TreeItem {
    const tree = new vscode.TreeItem(item.kind === 'entry' ? item.entry.subject : '');
    if (item.kind === 'entry') {
      tree.description = `${item.entry.authorName} · ${item.entry.authorDate}`;
      tree.tooltip = [
        item.entry.hash,
        `${item.entry.authorName} <${item.entry.authorEmail}>`,
        l10nText('Author date: {date}', { date: item.entry.authorDate }),
        l10nText('Commit date: {date}', { date: item.entry.commitDate }),
        item.entry.subject,
        l10nText('Lines {start}-{end} @ {path}', {
          start: item.entry.rangeStart,
          end: item.entry.rangeEnd,
          path: item.entry.path,
        }),
      ]
        .filter((line) => line.trim() !== '')
        .join('\n');
      tree.contextValue = 'gitRangeEntry';
      // Click: open that version vs the parent version diff and locate the line range.
      tree.command = {
        command: 'kbengine.git.openRangeHistoryDiff',
        title: l10nText('Open version diff and reveal'),
        arguments: [item.entry, item.filePath, item.repoRoot, item.parentFilePath],
      };
    } else {
      tree.label = item.message;
      if (item.tone === 'warning') tree.contextValue = 'gitRangeHistoryWarning';
    }
    return tree;
  }

  getChildren(): RangeHistoryItem[] {
    return buildRangeHistoryItems(this.state);
  }

  /** Entry: locate repo -> map selection -> query timeline (happens only on user trigger; no editor listeners). */
  async showSelectionHistory(
    filePath: string,
    range: SelectionRange,
    enabled: boolean
  ): Promise<void> {
    const gen = ++this.generation;
    if (!enabled) {
      this.state = { kind: 'error', message: l10nText('History feature is disabled') };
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
    const repoRoot = location.repoRoot;
    const mapped = await this.deps.mapSelection(filePath, repoRoot, range, {
      token: this.viewToken,
    });
    // Repeated selections keep only the newest: when an in-flight query resumes under a replaced generation -> discard, no state write.
    if (gen !== this.generation) return;
    switch (mapped.kind) {
      case 'mapped':
        await this.queryAndLoad(filePath, repoRoot, range, mapped.segments, 0, gen);
        return;
      case 'has-uncommitted': {
        // The committed part still produces a timeline; uncommitted lines get an honest warning.
        if (mapped.segments.length > 0) {
          await this.queryAndLoad(
            filePath,
            repoRoot,
            range,
            mapped.segments,
            mapped.unmappedLines,
            gen
          );
        } else {
          this.state = {
            kind: 'has-uncommitted',
            message: l10nText(
              '{count} selection lines are all uncommitted/unsaved additions or edits and cannot be mapped accurately to a committed version (save and retry, or pick a committed version)',
              { count: mapped.selectionLineCount }
            ),
          };
          this.fire();
        }
        return;
      }
      case 'untracked':
        this.state = { kind: 'untracked' };
        this.fire();
        return;
      case 'no-commits':
        this.state = { kind: 'no-commits' };
        this.fire();
        return;
      case 'binary':
        this.state = {
          kind: 'invalid',
          message: l10nText('Binary files do not support line mapping to committed versions'),
        };
        this.fire();
        return;
      case 'invalid-selection':
        this.state = { kind: 'invalid', message: mapped.reason };
        this.fire();
        return;
      case 'git-error':
        this.state = {
          kind: 'error',
          message: l10nText('Mapping failed: {reason}', { reason: summarizeGitError(mapped.outcome) }),
        };
        this.fire();
        return;
    }
  }

  /** No-selection notice (when the command is invoked directly with no selection; in-flight queries are dropped too). */
  showNoSelection(): void {
    this.generation += 1;
    this.state = { kind: 'no-selection' };
    this.fire();
  }

  /** Git-unavailable notice (the caller supplies the text; in-flight queries are dropped too). */
  showUnavailable(message: string): void {
    this.generation += 1;
    this.state = { kind: 'error', message };
    this.fire();
  }

  private async queryAndLoad(
    filePath: string,
    repoRoot: string,
    range: SelectionRange,
    segments: readonly { headFirstLine: number; headLastLine: number }[],
    unmappedLines: number,
    gen: number
  ): Promise<void> {
    if (segments.length === 0) {
      this.state = { kind: 'invalid', message: l10nText('Selection has no committed line range to query') };
      this.fire();
      return;
    }
    // Review finding: a multi-segment disjoint mapping must never merge into min..max — otherwise modifications to
    // unselected lines in between would leak in. Query per segment, then merge the timeline deduplicated by commit hash.
    // Review finding (the concurrency face): Promise.all fires all segment queries simultaneously; when the segment
    // count exceeds the threshold (range concurrency 1 + queue 8), later segments get rejected by the gate with "history query queue full",
    // and the whole range history query fails. Switched to serial per segment: the gate face's range queries are naturally serial, so
    // the queue never fills in an instant; the first segment failure stops everything, and the generation is checked between segments — a swapped selection/closed view exits early.
    const results: RangeTimelineResult[] = [];
    for (const segment of segments) {
      if (gen !== this.generation) {
        return;
      }
      const result = await this.deps.queryTimeline(
        filePath,
        repoRoot,
        { startLine: segment.headFirstLine, endLine: segment.headLastLine },
        { token: this.viewToken }
      );
      if (result.kind !== 'timeline') {
        this.state = this.applyTimelineFailure(result);
        this.fire();
        return;
      }
      results.push(result);
    }
    // The generation was replaced (a new selection/view closed) -> discard old results, never overwrite the latest state.
    if (gen !== this.generation) return;
    const timelines = results.map(result => result as Extract<RangeTimelineResult, { kind: 'timeline' }>);
    if (timelines.length > 0) {
      const entriesByKey = new Map<string, RangeChangeEntry>();
      for (const timeline of timelines) {
        for (const entry of timeline.entries) {
          if (!entriesByKey.has(entry.hash)) {
            entriesByKey.set(entry.hash, entry);
          }
        }
      }
      // Review finding: segment-order concatenation != chronological order — each segment's git log -L lists newest
      // first, so commits interleaved across segments concatenated by segment order come out scrambled, and the parent path chain entries[index+1] (documented as
      // the older commit) can grab another segment's newer commit at a segment boundary. After merging, sort globally descending by commit time (stable
      // sort; same-instant entries keep their first-seen segment order); entries[index+1] is then always no newer than the current entry -> the chain points correctly.
      const entries = [...entriesByKey.values()].sort(
        (a, b) => Date.parse(b.commitDate) - Date.parse(a.commitDate)
      );
      const span = headSpanFromSegments(segments)!;
      this.state = {
        kind: 'loaded',
        filePath,
        repoRoot,
        headStart: span.start,
        headEnd: span.end,
        selectionStart: range.startLine,
        selectionEnd: range.endLine,
        entries,
        boundary: earliestBoundary(timelines),
        unmappedLines,
      };
    }
    this.fire();
  }

  private applyTimelineFailure(result: Exclude<RangeTimelineResult, { kind: 'timeline' }>): RangeHistoryState {
    switch (result.kind) {
      case 'invalid-range':
        return { kind: 'invalid', message: result.reason };
      case 'untracked':
        return { kind: 'untracked' };
      case 'no-commits':
        return { kind: 'no-commits' };
      case 'git-error':
        return {
          kind: 'error',
          message: l10nText('Query failed: {reason}', { reason: summarizeGitError(result.outcome) }),
        };
    }
  }
}
