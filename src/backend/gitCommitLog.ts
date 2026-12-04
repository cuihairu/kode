/**
 * IDE-GIT-004: query the paginated commit log of a single file.
 * User constraint (2026-10-29): on by default, queried on demand -- this query is issued only when the user opens the history
 * panel (caller-side gating), never prefetching or polling. Semantics:
 * - Pagination: `--skip=page*pageSize --max-count=pageSize+1`; one extra record probes hasMore,
 *   no second trip; every call is bounded, never loading the whole log unbounded; page order anchors to the
 *   HEAD at query time (commits added later shift paging; stated as-is, no pretense of global consistency).
 * - Stable order: default reverse-chronological (new→old); merging across pages has no duplicates or gaps.
 * - Output: commit id %H, author identity %an/%ae, author time %aI, commit time %cI, subject %s
 *   and body %b, assembled with field separator %x1f / record separator %x1e (the body can contain newlines/Chinese,
 *   round-tripped verbatim); the first screen takes metadata only, no diff/file content is pre-read.
 * - Status: an empty first page distinguishes "untracked" (ls-files also empty) from "tracked but no commit history";
 *   an empty repository (no commits yet) reports no-commits; other git failures pass through raw for the caller to map.
 * Pure function (the executor is injected via deps.runGit; the default goes through the IDE-GIT-003 read-only executor).
 */

import { pathApiFor } from './workspacePath';
import { type GitRunOutcome } from './gitRunner';
import { sharedGitQueryGate, type GitQueryRequest } from './gitQueryGate';

/** Default page size (acceptance: default 50). */
export const DEFAULT_GIT_LOG_PAGE_SIZE = 50;

/** Hard per-page cap (acceptance: the cap is configurable; anything above clamps to 500). */
export const MAX_GIT_LOG_PAGE_SIZE = 500;

export interface GitCommitEntry {
  /** Full commit identifier (commit hash). */
  hash: string;
  /** First-parent commit hash (first of %P); empty string for root commits. Used to continue paging along the boundary. */
  parentHash: string;
  authorName: string;
  authorEmail: string;
  /** Author time (ISO 8601 with timezone; %aI). */
  authorDate: string;
  /** Commit time (ISO 8601 with timezone; %cI). */
  commitDate: string;
  /** Commit message subject (first line). */
  subject: string;
  /** Commit message body (subject excluded; may be multi-line/Chinese). */
  body: string;
  /**
   * Repository-relative path of the file at that commit (IDE-GIT-007 rename tracking).
   * Only present for follow queries: commits before a rename use the old path, after it the new path,
   * so "open the version content" must fetch `git show <commit>:<path>` with this path, not the current one.
   */
  pathAtCommit?: string;
  /**
   * Tracked path after this commit (paging continuation point): the path continued along the rename chain.
   * A rename commit = the old path (where older commits live); otherwise = pathAtCommit (chain unchanged).
   * Feeds `git log --follow <parent> -- <continuationPath>` to fetch the next page.
   */
  continuationPath?: string;
}

/** Query dependency-injection face (the default goes through the IDE-GIT-011 coordination gate, then the IDE-GIT-003 read-only executor). */
export interface GitCommitLogDeps {
  runGit(args: readonly string[], cwd: string, request?: GitQueryRequest): Promise<GitRunOutcome>;
}

export function defaultGitCommitLogDeps(): GitCommitLogDeps {
  return {
    // Same-query coalescing/concurrency caps/bounded queue/cache isolation all live in the coordination gate; token and explicit refresh propagate with the request.
    runGit: (args, cwd, request) =>
      sharedGitQueryGate.run(
        args,
        { cwd, timeoutMs: 10_000, maxOutputBytes: 2_097_152, token: request?.token },
        { bypassCache: request?.bypassCache }
      ),
  };
}

/** Clamp the page size: non-positive/non-number falls back to the default 50, above 500 to 500. */
export function clampGitLogPageSize(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested < 1) {
    return DEFAULT_GIT_LOG_PAGE_SIZE;
  }
  return Math.min(Math.floor(requested), MAX_GIT_LOG_PAGE_SIZE);
}

// Fields are separated by %x1f, records by %x1e (the body can contain newlines, hence no line separator).
const FIELD_SEP = '\u001f';
const RECORD_SEP = '\u001e';
const LOG_FORMAT = ['%H', '%P', '%an', '%ae', '%aI', '%cI', '%s', '%b'].join('%x1f') + '%x1e';

/** Parse `git log --format` output into commit records (git's appended newline between records stripped). */
export function parseCommitRecords(stdout: string): GitCommitEntry[] {
  return stdout
    .split(RECORD_SEP)
    .filter((record) => record.trim() !== '')
    .map((record) => {
      return parseFormatFields(record.replace(/^\n/, ''));
    });
}

export type GitCommitLogResult =
  | {
      kind: 'page';
      status: 'ok';
      entries: GitCommitEntry[];
      hasMore: boolean;
      page: number;
      pageSize: number;
      /**
       * Tracking boundary (IDE-GIT-007, follow queries only): when the oldest commit ends in a
       * delete/copy, --follow cannot keep walking the rename chain (the file was copied/moved
       * away, not cleanly renamed); reported as-is; null = clean start (A-added) or repository start.
       */
      boundary?: { kind: 'copy-or-move'; atCommit: string; atPath: string } | null;
    }
  | { kind: 'no-commits' }
  | { kind: 'no-history' }
  | { kind: 'untracked' }
  | { kind: 'git-error'; outcome: GitRunOutcome };

export interface GitCommitLogQueryOptions {
  /** Repository root (cwd-relative; located by IDE-GIT-002). */
  repoRoot: string;
  /** Target file: absolute (must be inside repoRoot) or repository-relative; always converted to relative before passing `--`. */
  filePath: string;
  /** Page number (0-based; default 0). */
  page?: number;
  /** Page size (default 50; clamped to [1,500]). */
  pageSize?: number;
  /**
   * Track along renames (IDE-GIT-007): adds `--follow --name-status`; commits before and
   * after the rename both appear, each with pathAtCommit; default false (IDE-GIT-004 semantics unchanged).
   */
  follow?: boolean;
  /**
   * Paging continuation point (IDE-GIT-007 fix): later pages keep tracking from the **parent commit** of
   * the previous page's oldest commit along the path at that commit. `git log --follow --skip=N` breaks at
   * rename boundaries (skip past the boundary returns empty), so skip cannot be replayed against the
   * current path. Defaults to filePath (first page / no renames).
   */
  continuation?: {
    /** Parent commit hash of the previous page's oldest commit (continue from that parent, no duplicates/no gaps). */
    parentCommit: string;
    /** Path at the previous page's oldest commit (the old path once renamed). */
    path: string;
  };
}

/**
 * Query the paginated commit log of a single file.
 * An empty first page runs one ls-files probe to distinguish untracked from tracked-without-history; an empty
 * non-first page returns an empty page directly (paging exhausted, no further probing).
 * follow=true (IDE-GIT-007) adds `--follow --name-status`: commits before and after renames both appear,
 * each with pathAtCommit, and a copy-or-move boundary is reported as-is when the oldest commit ends in a delete/copy.
 */
export async function queryGitCommitLog(
  options: GitCommitLogQueryOptions,
  deps: GitCommitLogDeps = defaultGitCommitLogDeps(),
  request?: GitQueryRequest
): Promise<GitCommitLogResult> {
  const page = Math.max(0, Math.floor(options.page ?? 0));
  const pageSize = clampGitLogPageSize(options.pageSize);
  // Absolute paths convert to repository-relative; out-of-bounds `..` is rejected by the IDE-GIT-003 path boundary check.
  // WIN-3: pick path by the target path style -- the POSIX shape goes through posix; the win32 platform path would
  // anchor /repo to the current drive and produce backslash src\a.py arguments; continuation paths follow the same rule.
  const targetPath = options.continuation?.path ?? options.filePath;
  const P = pathApiFor(targetPath);
  const fileArg = P.relative(P.resolve(options.repoRoot), P.resolve(options.repoRoot, targetPath));
  const args = ['log'];
  if (options.follow && options.continuation) {
    // Continuation: from the parent of the previous page's oldest commit, keep `--follow` along the path at that commit
    // (git log --follow --skip=N breaks at rename boundaries; skip cannot be replayed against the current path).
    args.push(options.continuation.parentCommit);
  } else {
    args.push(`--skip=${page * pageSize}`);
  }
  args.push(`--max-count=${pageSize + 1}`, `--format=${LOG_FORMAT}`);
  if (options.follow) {
    args.push('--follow', '--name-status');
  }
  args.push('--', fileArg);
  const outcome = await deps.runGit(args, options.repoRoot, request);
  if (outcome.kind !== 'ok') {
    if (outcome.kind === 'exit' && outcome.exitCode === 128 && outcome.stderr.includes('does not have any commits')) {
      return { kind: 'no-commits' };
    }
    return { kind: 'git-error', outcome };
  }

  let entries: GitCommitEntry[];
  let boundary: { kind: 'copy-or-move'; atCommit: string; atPath: string } | null = null;
  let hasMore: boolean;
  if (options.follow) {
    // --name-status output interleaves with format records (after `\x1e` git appends a newline then prints status lines),
    // so it must be parsed as one whole; parseCommitRecords cannot be reused (it mistakes status lines for records).
    // Initial tracking path = fileArg (already includes the continuation.path target and style-aware conversion).
    const traced = parseFollowCommitRecords(fileArg, outcome.stdout);
    entries = traced.entries;
    hasMore = entries.length > pageSize;
    // The boundary is reported honestly only when this page runs out (no next page): with hasMore the oldest record is the probe slot,
    // the real boundary lies in deeper pages -- no early assertion.
    boundary = hasMore ? null : traced.boundary;
  } else {
    entries = parseCommitRecords(outcome.stdout);
    hasMore = entries.length > pageSize;
  }
  if (page === 0 && entries.length === 0) {
    // Empty first page: distinguish "untracked" (in neither index nor HEAD) from "tracked but with no commit history yet"
    const probe = await deps.runGit(['ls-files', '--', fileArg], options.repoRoot, request);
    const tracked = probe.kind === 'ok' && probe.stdout.trim() !== '';
    return tracked ? { kind: 'no-history' } : { kind: 'untracked' };
  }

  return {
    kind: 'page',
    status: 'ok',
    entries: entries.slice(0, pageSize),
    hasMore,
    page,
    pageSize,
    boundary,
  };
}

/** `--name-status` status line (follow only; `R<score>`/`C<score>` carry two paths). */

/** `--name-status` status line (follow only; `R<score>`/`C<score>` carry two paths). */
interface FollowStatus {
  kind: 'M' | 'A' | 'D' | 'R' | 'C';
  oldPath?: string;
  newPath?: string;
}

function parseFollowStatus(line: string): FollowStatus | null {
  const m = /^([MADRC])(\d*)\t(.+)$/.exec(line);
  if (!m) return null;
  const kind = m[1] as FollowStatus['kind'];
  const parts = m[3].split('\t');
  if ((kind === 'R' || kind === 'C') && parts.length >= 2) {
    return { kind, oldPath: unquoteGitPath(parts[0]), newPath: unquoteGitPath(parts[1]) };
  }
  return { kind, newPath: unquoteGitPath(parts[0]) };
}

/**
 * C-style named escapes that core.quotepath prints for control characters (not octal).
 */
const C_NAMED_ESCAPES: Record<string, string> = {
  a: '\x07',
  b: '\x08',
  t: '\x09',
  n: '\x0a',
  v: '\x0b',
  f: '\x0c',
  r: '\x0d'
};

/**
 * Undoes the quote escaping git `core.quotepath=true` applies to non-ASCII / quote-needing paths
 * (review-findings fix): git prints paths containing Chinese/spaces as `"\\344\\270\\255..."`
 * (C-style octal escapes) and control characters like tab/newline as `"a\\tb"` (C-style named escapes);
 * if pathAtCommit kept the escaped string, `git show <commit>:<path>` would fail to fetch the version.
 * Only a fully quoted segment is unescaped; plain paths return as-is. Exported so tests can target the unescape semantics directly.
 */
export function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || raw[0] !== '"' || raw[raw.length - 1] !== '"') {
    return raw;
  }
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  let hasBytes = false;
  let out = '';
  const flush = (): void => {
    if (hasBytes) {
      out += new TextDecoder('utf-8').decode(new Uint8Array(bytes));
      bytes.length = 0;
      hasBytes = false;
    }
  };
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (next === '\\' || next === '"') {
        flush();
        out += next;
        i += 1;
        continue;
      }
      // Control-character named escapes \t \n \r \a \b \v \f (review-findings fix: the old implementation missed
      // them, keeping literal escape strings and breaking rename-history paths for filenames with control characters)
      const named = C_NAMED_ESCAPES[next];
      if (named !== undefined) {
        flush();
        out += named;
        i += 1;
        continue;
      }
      // octal escape \NNN
      const oct = /^[0-7]{3}/.exec(inner.slice(i + 1));
      if (oct) {
        bytes.push(parseInt(oct[0], 8));
        hasBytes = true;
        i += oct[0].length;
        continue;
      }
    }
    flush();
    out += ch;
  }
  flush();
  return out;
}

/** Parse one `--format` record slice (FS-separated) into a commit record. */
function parseFormatFields(fmt: string): GitCommitEntry {
  const fields = fmt.split(FIELD_SEP);
  return {
    hash: fields[0] ?? '',
    parentHash: (fields[1] ?? '').split(' ')[0] ?? '',
    authorName: fields[2] ?? '',
    authorEmail: fields[3] ?? '',
    authorDate: fields[4] ?? '',
    commitDate: fields[5] ?? '',
    subject: fields[6] ?? '',
    body: (fields[7] ?? '').replace(/\n$/, ''),
  };
}

/**
 * Parses records and status lines together from `git log --follow --name-status` output, restoring for
 * each record the file path at that commit (rename chain: new→old; on R/C switch the tracked path back to
 * old), and reports a copy-or-move boundary when the oldest commit ends in a delete/copy (--follow
 * cannot keep walking a non-rename chain; stated as-is, never pretending to continue).
 *
 * Output interleaves records and status lines: `<format>\x1e\n<status line>\n<format>\x1e\n...`. Split by `\x1e`:
 * slice 0 is a bare record; slice i>=1 starts with a blank line + status line, then the next record. parseCommitRecords
 * cannot be reused (it mistakes status lines for records, producing ghost entries).
 */
export function parseFollowCommitRecords(
  initialPath: string,
  stdout: string
): { entries: GitCommitEntry[]; boundary: { kind: 'copy-or-move'; atCommit: string; atPath: string } | null } {
  const parts = stdout.split(RECORD_SEP);
  const records: GitCommitEntry[] = [];
  const statuses: FollowStatus[] = [];
  // Slice 0 = the first record (no status prefix); slice i>=1 = blank line + status line + "\n" + the next record.
  const firstPart = parts[0] ?? '';
  if (firstPart.trim() !== '') {
    records.push(parseFormatFields(firstPart));
  }
  for (let i = 1; i < parts.length; i += 1) {
    const lines = parts[i].split('\n');
    let idx = 0;
    while (idx < lines.length && lines[idx].trim() === '') idx += 1;
    // Status line: exactly one follow status per record; missing defaults to no status (defensive).
    const first = parseFollowStatus(lines[idx] ?? '');
    if (first) statuses.push(first);
    // Remaining lines (possibly body newlines) glue back into the format record; the leading newline is stripped.
    const rest = lines.slice(idx + (first ? 1 : 0)).join('\n').replace(/^\n/, '');
    if (rest.trim() !== '') {
      records.push(parseFormatFields(rest));
    }
  }
  // Status-line count should equal the record count; pathAtCommit is converted per record along the rename chain.
  // pathAtCommit is "path within the commit" semantics; git always separates with / -- the fileArg input may
  // be platform-shaped (win32 src\a.py); the tracking chain normalizes to /.
  let tracked = initialPath.replace(/\\/g, '/');
  const traced = records.map((entry, index) => {
    const status = statuses[index];
    if (status && (status.kind === 'R' || status.kind === 'C')) {
      // Rename commit: the path on this commit's tree = new; older commits track old.
      const atCommitPath = status.newPath ?? tracked;
      const nextPath = status.oldPath ?? tracked;
      if (status.oldPath) tracked = status.oldPath;
      return { ...entry, pathAtCommit: atCommitPath, continuationPath: nextPath };
    }
    return { ...entry, pathAtCommit: tracked, continuationPath: tracked };
  });
  const last = statuses[statuses.length - 1];
  const boundary =
    last && (last.kind === 'D' || last.kind === 'C') && traced.length > 0
      ? {
          kind: 'copy-or-move' as const,
          atCommit: traced[traced.length - 1].hash,
          atPath: last.oldPath ?? last.newPath ?? tracked,
        }
      : null;
  return { entries: traced, boundary };
}
