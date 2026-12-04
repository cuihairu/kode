/**
 * IDE-GIT-009: the per-commit modification timeline of the history line range
 * matching a selection. User constraint (2026-10-29): on by default, queried
 * on demand — this module only runs when the user explicitly issues a query
 * (gated at the call face), never prefetching or polling. Semantics:
 * - One `git log -L <start>,<end>:<rel>` (the bounded read-only executor)
 *   tracks the per-commit modifications of that HEAD line range: lines
 *   inserted before the range do not shadow earlier modifications (-L moves
 *   with the range and compensates offsets automatically, so "still finds the
 *   earlier modifications after leading insertions" holds naturally); it
 *   lists each modification's author and time.
 * - Boundaries are annotated as-is: `-L` follows renames (pre-rename commits
 *   record the old path in entry.path); when the last diff contains additions
 *   only (the point the range was introduced: file creation or line
 *   additions) -> origin; otherwise (merge resolution / copy / cannot
 *   continue) -> stopped, with the stopping commit and path given — the
 *   current blame output never poses as complete history.
 * - The input startLine/endLine are HEAD line numbers (the IDE-GIT-008 mapping
 *   result), not workspace line numbers.
 * Pure function (the executor is injected via deps.runGit; the default uses
 * IDE-GIT-003's read-only executor).
 */

import { type GitRunOutcome } from './gitRunner';
import { summarizeGitError } from '../gitHistoryTree';
import { relativeVersionPath } from '../gitHistoryDiff';
import { sharedGitQueryGate, type GitQueryRequest } from './gitQueryGate';
import { l10nText } from '../nlsRuntime';

/** One modification record (a commit that touched the range, as tracked by -L). */
export interface RangeChangeEntry {
  hash: string;
  authorName: string;
  authorEmail: string;
  authorDate: string;
  commitDate: string;
  subject: string;
  /** The file path in that commit (-L follows renames; pre-rename it is the old path). */
  path: string;
  /** The range's position in that commit's version (1-based, endpoints included; derived from the `-L` diff hunk's new side, for IDE-GIT-010 placement). */
  rangeStart: number;
  rangeEnd: number;
}

/** Tracking boundary: origin = traced to the range's introduction; stopped = merge/copy/cannot continue, not complete history. */
export type RangeTimelineBoundary =
  | { kind: 'origin'; atCommit: string; atPath: string }
  | { kind: 'stopped'; atCommit: string; atPath: string };

export type RangeTimelineResult =
  | { kind: 'timeline'; status: 'ok'; entries: RangeChangeEntry[]; boundary: RangeTimelineBoundary }
  | { kind: 'invalid-range'; reason: string }
  | { kind: 'untracked' }
  | { kind: 'no-commits' }
  | { kind: 'git-error'; outcome: GitRunOutcome };

/** The query's dependency-injection face (the default goes through the IDE-GIT-011 coordination gate, then the IDE-GIT-003 read-only executor). */
export interface GitRangeTimelineDeps {
  runGit(args: readonly string[], cwd: string, request?: GitQueryRequest): Promise<GitRunOutcome>;
}

export function defaultGitRangeTimelineDeps(): GitRangeTimelineDeps {
  return {
    // -L output carries each commit's range diff (bounded to the range, still with 8MiB headroom); the coordination gate
    // judges `-L` an expensive range trace (concurrency cap 1), and token/refresh propagate with the request.
    runGit: (args, cwd, request) =>
      sharedGitQueryGate.run(
        args,
        { cwd, timeoutMs: 10_000, maxOutputBytes: 8_388_608, token: request?.token },
        { bypassCache: request?.bypassCache }
      ),
  };
}

const FIELD_SEP = '\u001f';
const RECORD_SEP = '\u001e';
// The record line (last line) looks like `<40~64 hex chars>%x1f...`; a constructor avoids inlining control chars in a regex literal (lint).
const RECORD_LINE_RE = new RegExp(`^[0-9a-f]{40,64}${FIELD_SEP}`);
// Records end with %x1e (no leading separator); fields are single-line (%b excluded — a multi-line body would break the "last line = record" judgment);
// git appends a newline after each record and then prints that commit's range diff. Layout (measured):
//   `rec0 \x1e \n\n diff0 \n rec1 \x1e \n\n diff1 \n ...` — between a diff and the next record there is
//   no separator, so after splitting on `\x1e`, piece i>=1 looks like `\n\n diff(i-1) \n rec(i)`, with the record on the last line.
const RANGE_FORMAT = ['%H', '%an', '%ae', '%aI', '%cI', '%s'].join('%x1f') + '%x1e';

/** Takes the new-side path from the range diff (`+++ b/<path>`, trailing tab/space stripped). */
function extractNewPath(diff: string): string | null {
  const m = /^\+\+\+ b\/(.+)$/m.exec(diff);
  if (!m) return null;
  return m[1].replace(/[\t ]+$/, '');
}

/** Whether the last diff contains additions only (no deleted content lines): the range's introduction point. */
function isPureAddition(diff: string): boolean {
  return !diff.split('\n').some((l) => l.startsWith('-') && !l.startsWith('---'));
}

/** Derives the range's extent in that commit's version from the range diff's hunk header (1-based, endpoints included; a hunk's default count is 1). */
function extractRangeSpan(diff: string): { start: number; end: number } {
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  let start = Infinity;
  let end = 0;
  for (const m of diff.matchAll(re)) {
    const newStart = Number(m[3]);
    const newCount = m[4] === undefined ? 1 : Number(m[4]);
    start = Math.min(start, newStart);
    end = Math.max(end, newStart + newCount - 1);
  }
  // No hunks (an abnormal shape) fallback: 1,1; never pretends a range exists.
  return { start: start === Infinity ? 1 : start, end: end === 0 ? 1 : end };
}

/** Parses a single-line metadata record (`%H%x1f%an%x1f%ae%x1f%aI%x1f%cI%x1f%s`). */
function parseRecord(meta: string): RangeChangeEntry {
  const fields = meta.split(FIELD_SEP);
  return {
    hash: fields[0] ?? '',
    authorName: fields[1] ?? '',
    authorEmail: fields[2] ?? '',
    authorDate: fields[3] ?? '',
    commitDate: fields[4] ?? '',
    subject: fields[5] ?? '',
    path: '',
    rangeStart: 1,
    rangeEnd: 1,
  };
}

/**
 * Parses `git log -L ... --format=...` output. Split on `\x1e`: piece 0 =
 * record 0; piece i>=1 = `\n\n diff(i-1) \n rec(i)` (the last piece has no
 * rec). When a piece's last line is a record (starting with 40hex\x1f) it is
 * separated from the diff; diff lines always start with ` ` / `-` / `+` /
 * `@@` / `---` / `+++` etc., so no misjudgment.
 * Boundary: the last diff holding additions only -> origin; otherwise
 * stopped.
 */
export function parseRangeTimelineOutput(stdout: string): {
  entries: RangeChangeEntry[];
  boundary: RangeTimelineBoundary;
} {
  const pieces = stdout.split(RECORD_SEP);
  const entries: RangeChangeEntry[] = [];
  const diffs: string[] = [];
  const first = (pieces[0] ?? '').replace(/^\n+/, '');
  if (first.trim() !== '') entries.push(parseRecord(first));
  for (let i = 1; i < pieces.length; i += 1) {
    const body = (pieces[i] ?? '').replace(/^\n+/, '');
    const lastNl = body.lastIndexOf('\n');
    const lastLine = lastNl >= 0 ? body.slice(lastNl + 1) : body;
    if (RECORD_LINE_RE.test(lastLine)) {
      entries.push(parseRecord(lastLine));
      diffs.push(body.slice(0, lastNl));
    } else {
      diffs.push(body);
    }
  }
  if (entries.length === 0) {
    return { entries, boundary: { kind: 'stopped', atCommit: '', atPath: '' } };
  }
  // Each record records path (the new-side path) and the range extent in that version from its own diff (-L follows renames: the introducing commit = the old path).
  for (let i = 0; i < entries.length; i += 1) {
    const d = diffs[i] ?? '';
    const p = extractNewPath(d);
    if (p) entries[i].path = p;
    const span = extractRangeSpan(d);
    entries[i].rangeStart = span.start;
    entries[i].rangeEnd = span.end;
  }
  const last = entries.length - 1;
  const lastDiff = diffs[last] ?? '';
  const atPath = entries[last].path;
  const boundary: RangeTimelineBoundary = isPureAddition(lastDiff)
    ? { kind: 'origin', atCommit: entries[last].hash, atPath }
    : { kind: 'stopped', atCommit: entries[last].hash, atPath };
  return { entries, boundary };
}

/**
 * Queries the per-commit modification timeline of the HEAD range
 * [startLine, endLine].
 * Order: path conversion -> validation -> ls-files untracked probe ->
 * `git log -L`; out-of-range line numbers (git reports "has only N lines")
 * and no commits (unknown revision -> rev-parse probe) are each classified
 * as-is.
 */
export async function queryRangeTimeline(
  filePath: string,
  repoRoot: string,
  range: { startLine: number; endLine: number },
  deps: GitRangeTimelineDeps = defaultGitRangeTimelineDeps(),
  request?: GitQueryRequest
): Promise<RangeTimelineResult> {
  const rel = relativeVersionPath(repoRoot, filePath);
  if (rel === null) return { kind: 'invalid-range', reason: '文件不在仓库内,无法查询' };
  const { startLine, endLine } = range;
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) {
    return { kind: 'invalid-range', reason: '行号必须为整数' };
  }
  if (startLine < 1) return { kind: 'invalid-range', reason: '起始行必须 ≥ 1(HEAD 行号)' };
  if (endLine < startLine) return { kind: 'invalid-range', reason: '结束行不能小于起始行' };

  const tracked = await deps.runGit(['ls-files', '--', rel], repoRoot, request);
  if (tracked.kind !== 'ok') return { kind: 'git-error', outcome: tracked };
  if (tracked.stdout.trim() === '') return { kind: 'untracked' };

  const args = ['log', '-L', `${startLine},${endLine}:${rel}`, `--format=${RANGE_FORMAT}`];
  const outcome = await deps.runGit(args, repoRoot, request);
  if (
    outcome.kind === 'exit' &&
    outcome.exitCode === 128 &&
    /unknown revision|bad revision|not a valid|does not have any commits/.test(outcome.stderr)
  ) {
    const head = await deps.runGit(['rev-parse', '--verify', 'HEAD'], repoRoot, request);
    if (head.kind !== 'ok') return { kind: 'no-commits' };
    return { kind: 'git-error', outcome };
  }
  if (outcome.kind === 'exit' && outcome.exitCode === 128 && /has only \d+ lines/.test(outcome.stderr)) {
    return { kind: 'invalid-range', reason: outcome.stderr.trim() };
  }
  if (outcome.kind !== 'ok') return { kind: 'git-error', outcome };
  const { entries, boundary } = parseRangeTimelineOutput(outcome.stdout);
  // Fallback when the diff gives no path: the current relative path.
  for (const e of entries) if (!e.path) e.path = rel;
  return { kind: 'timeline', status: 'ok', entries, boundary };
}

/** A timeline summary matching the acceptance (including the as-is boundary annotation copy). */
export function describeRangeTimeline(result: RangeTimelineResult): string {
  switch (result.kind) {
    case 'timeline': {
      const b = result.boundary;
      const bText =
        b.kind === 'origin'
          ? `已追溯到行段引入处(${b.atCommit.slice(0, 8)}@${b.atPath})`
          : `追踪止于 ${b.atCommit.slice(0, 8)}@${b.atPath}(合并/复制/无法继续,不代表完整历史)`;
      return `共 ${result.entries.length} 次修改;${bText}`;
    }
    case 'invalid-range':
      return result.reason;
    case 'untracked':
      return '文件未纳入 Git 跟踪,没有历史可查';
    case 'no-commits':
      return '仓库尚无提交,没有历史可查';
    case 'git-error':
      return l10nText('Git query failed: {reason}', { reason: summarizeGitError(result.outcome) });
  }
}
