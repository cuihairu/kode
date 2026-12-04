/**
 * IDE-GIT-008: maps an editor selection to committed (HEAD) line ranges.
 * User constraint (2026-10-29): on by default, queried on demand — this module runs only when the user
 * explicitly requests a mapping (gated at the call face), never prefetching/polling. Semantics:
 * - the frame of reference is HEAD: one `git diff HEAD --unified=0 -- <rel>`'s hunk arithmetic converts
 *   the current workspace line numbers into HEAD line numbers, covering offsets from insertions/deletions/modifications.
 * - the current line number is never taken directly as the HEAD line number: if a workspace line falls inside a changed
 *   region (added/modified), there is no accurate HEAD counterpart, so it honestly counts into unmapped, and the call
 *   face explicitly prompts "not committed/not saved, cannot map accurately; save and retry or pick the committed version".
 * - Unsaved editor content is outside this module (what is read is the on-disk workspace); the dirty check and
 *   interactive prompts belong to the command layer (IDE-GIT-010); this module gives acceptance-matching copy via describeSelectionMap.
 * - A single-line selection = startLine == endLine; multi-line selections supported; crossing multiple changed
 *   regions yields multiple segments.
 * Pure functions (the executor injected via deps.runGit; the default uses IDE-GIT-003's read-only executor).
 */

import { type GitRunOutcome } from './gitRunner';
import { summarizeGitError } from '../gitHistoryTree';
import { relativeVersionPath } from '../gitHistoryDiff';
import { sharedGitQueryGate, type GitQueryRequest } from './gitQueryGate';
import { l10nText } from '../nlsRuntime';

/** The selection (1-based, endpoints included; the editor's 0-based positions are converted by the call face). */
export interface SelectionRange {
  startLine: number;
  endLine: number;
}

/** One hunk of `git diff --unified=0` (a missing count is treated as 1). */
export interface DiffHunk {
  /** The old side's start line (1-based; 0 for a new file). */
  oldStart: number;
  /** The old side's line count (may be 0 = pure addition). */
  oldCount: number;
  /** The new side's start line (1-based; 0 carries the insertion-point semantics of a pure deletion). */
  newStart: number;
  /** The new side's line count (may be 0 = pure deletion). */
  newCount: number;
}

/**
 * A committed (HEAD) mapped segment: one run of contiguous, line-by-line corresponding workspace lines <-> HEAD lines.
 * Segments are separated by unmappable changed regions, so HEAD lines may be non-contiguous (segmented honestly).
 */
export interface CommittedRangeSegment {
  /** The workspace start line (1-based, inclusive). */
  firstLine: number;
  /** The workspace end line (1-based, inclusive). */
  lastLine: number;
  /** The HEAD start line (1-based, inclusive; line-by-line corresponding to the workspace lines). */
  headFirstLine: number;
  /** The HEAD end line (1-based, inclusive). */
  headLastLine: number;
}

export type SelectionMapResult =
  | { kind: 'mapped'; segments: CommittedRangeSegment[]; selectionLineCount: number }
  | {
      kind: 'has-uncommitted';
      segments: CommittedRangeSegment[];
      /** The number of selection lines that cannot be mapped accurately to HEAD (added/modified, including unsaved structural differences). */
      unmappedLines: number;
      selectionLineCount: number;
    }
  | { kind: 'untracked' }
  | { kind: 'no-commits' }
  | { kind: 'binary' }
  | { kind: 'invalid-selection'; reason: string }
  | { kind: 'git-error'; outcome: GitRunOutcome };

/** The query dependency-injection face (the default goes through IDE-GIT-011's coordination gate, then IDE-GIT-003's read-only executor). */
export interface GitSelectionMapDeps {
  runGit(args: readonly string[], cwd: string, request?: GitQueryRequest): Promise<GitRunOutcome>;
}

export function defaultGitSelectionMapDeps(): GitSelectionMapDeps {
  return {
    // The -U0 diff includes whole-line content, so a big file with a big change produces big output; 8MiB leaves headroom and stays bounded; token/refresh follow the request.
    runGit: (args, cwd, request) =>
      sharedGitQueryGate.run(
        args,
        { cwd, timeoutMs: 10_000, maxOutputBytes: 8_388_608, token: request?.token },
        { bypassCache: request?.bypassCache }
      ),
  };
}

/** Parses `git diff --unified=0` output's hunk headers (non-hunk lines ignored). */
export function parseDiffHunks(stdout: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  for (const line of stdout.split('\n')) {
    const m = re.exec(line);
    if (!m) continue;
    hunks.push({
      oldStart: Number(m[1]),
      oldCount: m[2] === undefined ? 1 : Number(m[2]),
      newStart: Number(m[3]),
      newCount: m[4] === undefined ? 1 : Number(m[4]),
    });
  }
  return hunks;
}

/**
 * The pure mapping: converts selection lines into HEAD line segments via hunk arithmetic.
 * Clean regions (outside hunks) correspond 1:1 line by line with HEAD; the new side's lines inside changed regions
 * have no accurate HEAD counterpart and count into unmappedLines. Hunks are processed in ascending change-point
 * order (git guarantees sorted and non-overlapping; still defensively sorted).
 *
 * The key convention (verified by measurement, `--unified=0`): a hunk's change-point position counts "how many
 * lines precede it on that side", not the first line of a count>0 — in `@@ -a,b +c,0 @@` (pure deletion), c is
 * the new side's line count before the change point (the deletion sits between new-side lines c and c+1); in
 * `@@ -a,0 +c,d @@` (pure insertion), a is the old side's line count before the change point. So oldBefore/newBefore
 * (the pre-change-point line counts) drive everything uniformly, never newStart directly.
 */
export function mapRangeViaHunks(
  hunks: readonly DiffHunk[],
  range: SelectionRange
): { segments: CommittedRangeSegment[]; unmappedLines: number } {
  // Normalization: the line count before the change point (one before the first line when count>0, exactly the count when count=0).
  const normalized = hunks.map((h) => ({
    oldBefore: h.oldCount > 0 ? h.oldStart - 1 : h.oldStart,
    oldCount: h.oldCount,
    newBefore: h.newCount > 0 ? h.newStart - 1 : h.newStart,
    newCount: h.newCount,
  }));
  const sorted = [...normalized].sort((a, b) => a.newBefore - b.newBefore);
  const segments: CommittedRangeSegment[] = [];
  let unmappedLines = 0;
  // cur = the next workspace line to assign; head = cur's HEAD counterpart in clean regions.
  let cur = 1;
  let head = 1;
  for (const h of sorted) {
    // clean region: [cur, h.newBefore] (workspace lines and HEAD lines 1:1)
    if (h.newBefore >= cur) {
      const cleanLen = h.newBefore - cur + 1;
      const s = Math.max(cur, range.startLine);
      const e = Math.min(h.newBefore, range.endLine);
      if (s <= e) {
        segments.push({
          firstLine: s,
          lastLine: e,
          headFirstLine: head + (s - cur),
          headLastLine: head + (e - cur),
        });
      }
      head += cleanLen;
      cur = h.newBefore + 1;
    }
    // changed region: the new side's lines [newBefore+1, newBefore+newCount] have no HEAD counterpart (added/modified)
    if (h.newCount > 0) {
      const s = Math.max(h.newBefore + 1, range.startLine);
      const e = Math.min(h.newBefore + h.newCount, range.endLine);
      if (s <= e) unmappedLines += e - s + 1;
    }
    // the changed region's old-side line count is consumed on the HEAD side (absent on the workspace side)
    cur = h.newBefore + h.newCount + 1;
    head += h.oldCount;
  }
  // trailing clean region: [cur, ∞)
  const s = Math.max(cur, range.startLine);
  if (s <= range.endLine) {
    segments.push({
      firstLine: s,
      lastLine: range.endLine,
      headFirstLine: head + (s - cur),
      headLastLine: head + (range.endLine - cur),
    });
  }
  return { segments, unmappedLines };
}

/** Validates the selection: 1-based, integers, start <= end. */
function validateSelection(range: SelectionRange): string | null {
  const { startLine, endLine } = range;
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) {
    return '选区行号必须为整数';
  }
  if (startLine < 1) return '选区起始行必须 ≥ 1(调用面需把 0 基编辑器位置 +1)';
  if (endLine < startLine) return '选区结束行不能小于起始行';
  return null;
}

/**
 * Maps the selection onto committed (HEAD) line ranges.
 * Order: ls-files probes untracked (untracked files have no committed version) -> diff HEAD -U0 -> hunk
 * arithmetic. The error path (no commits) distinguishes no-commits from git-error via one rev-parse probe.
 */
export async function mapSelectionToHeadRange(
  filePath: string,
  repoRoot: string,
  range: SelectionRange,
  deps: GitSelectionMapDeps = defaultGitSelectionMapDeps(),
  request?: GitQueryRequest
): Promise<SelectionMapResult> {
  const rel = relativeVersionPath(repoRoot, filePath);
  if (rel === null) {
    return { kind: 'invalid-selection', reason: '文件不在仓库内,无法映射' };
  }
  const invalid = validateSelection(range);
  if (invalid) return { kind: 'invalid-selection', reason: invalid };

  // untracked: neither the index nor HEAD has the file; there is no committed version to map.
  // ls-files itself failing (startup/timeout) is a Git error, never posing as "untracked".
  const tracked = await deps.runGit(['ls-files', '--', rel], repoRoot, request);
  if (tracked.kind !== 'ok') return { kind: 'git-error', outcome: tracked };
  if (tracked.stdout.trim() === '') return { kind: 'untracked' };

  const diff = await deps.runGit(['diff', 'HEAD', '--unified=0', '--', rel], repoRoot, request);
  if (
    diff.kind === 'exit' &&
    diff.exitCode === 128 &&
    /unknown revision|bad revision|not a valid|does not have any commits/.test(diff.stderr)
  ) {
    // no commits (HEAD unborn): one rev-parse probe distinguishes no-commits from other git errors.
    const head = await deps.runGit(['rev-parse', '--verify', 'HEAD'], repoRoot, request);
    if (head.kind !== 'ok') return { kind: 'no-commits' };
    return { kind: 'git-error', outcome: diff };
  }
  if (diff.kind !== 'ok') return { kind: 'git-error', outcome: diff };

  const hunks = parseDiffHunks(diff.stdout);
  if (hunks.length === 0 && diff.stdout.includes('Binary files')) {
    // A binary change cannot map by line (no hunks yet a binary difference was reported).
    return { kind: 'binary' };
  }
  const { segments, unmappedLines } = mapRangeViaHunks(hunks, range);
  const selectionLineCount = range.endLine - range.startLine + 1;
  if (unmappedLines > 0) {
    return { kind: 'has-uncommitted', segments, unmappedLines, selectionLineCount };
  }
  return { kind: 'mapped', segments, selectionLineCount };
}

/** The mapping-result copy matching acceptance (including the "not committed/not saved, never taken directly as HEAD line numbers" prompt). */
export function describeSelectionMap(result: SelectionMapResult): string {
  switch (result.kind) {
    case 'mapped': {
      if (result.segments.length === 1) {
        const s = result.segments[0];
        return `已映射到已提交(HEAD)行 ${s.headFirstLine}-${s.headLastLine}(共 ${s.lastLine - s.firstLine + 1} 行)`;
      }
      const parts = result.segments.map((s) => `${s.headFirstLine}-${s.headLastLine}`).join('、');
      return `已映射到已提交(HEAD)行 ${parts}(共 ${result.segments.length} 段)`;
    }
    case 'has-uncommitted': {
      const segText =
        result.segments.length > 0
            ? `;已提交部分映射到 HEAD 行 ${result.segments
                .map((s) => `${s.headFirstLine}-${s.headLastLine}`)
                .join('、')}`
            : '';
      return (
        `选区 ${result.selectionLineCount} 行中 ${result.unmappedLines} 行为未提交/未保存的新增或修改,无法准确映射` +
        `(未提交行不直接当作 HEAD 行号)${segText};请保存后重试或选择已提交版本`
      );
    }
    case 'untracked':
      return '文件未纳入 Git 跟踪,没有已提交版本可映射';
    case 'no-commits':
      return '仓库尚无提交,没有 HEAD 行可映射';
    case 'binary':
      return '二进制文件不支持按行映射到已提交版本';
    case 'invalid-selection':
      return result.reason;
    case 'git-error':
      return l10nText('Git query failed: {reason}', { reason: summarizeGitError(result.outcome) });
  }
}

/** For the call face to convert the editor's 0-based lines -> 1-based selection lines. */
export function editorSelectionToRange(
  startLine: number,
  endLine: number
): SelectionRange {
  return { startLine: startLine + 1, endLine: endLine + 1 };
}
