/**
 * The execution face for the test panel running a single test (IDE-TSK-005): per entry
 * `<interpreter> -m pytest <file>::<case> -v --tb=line -p no:cacheprovider`
 * — cwd = the profile's scripts root; the -v lines decide pass/fail, the short summary line gives
 * the failure message, the raw output enters the ledger (the panel Output); `-p no:cacheprovider`
 * keeps .pytest_cache out of the scripts root. Cancellation semantics (acceptance: cancel does not
 * run the next test) = probe interception before each next hop is initiated: finished entries stay
 * in the ledger, uninitiated ones never run; when the interpreter lacks pytest, one honest errored
 * entry names the gap, never posing as a test failure.
 */

import { killProcessTree, spawnProcess } from './backend/processManager';

/** One entry to run (from TSK-004's discovery face) */
export interface PythonTestRunItem {
  /** The panel entry id */
  id: string;
  /** The test file absolute path */
  file: string;
  /** The pytest node suffix: 'test_x' / 'TestX::test_x'; undefined = the whole file */
  caseName?: string;
}

export type PythonTestOutcome = 'passed' | 'failed' | 'errored' | 'skipped';

/** One entry's execution result */
export interface PythonTestRunEntry {
  id: string;
  outcome: PythonTestOutcome;
  /** The failed/errored message (the short summary line or the gap note) */
  message?: string;
  /** This run's raw output (stdout+stderr, for the panel Output) */
  output: string;
  /**
   * This entry's process session issue (R2-F19): attached when the exit is non-zero/killed by a
   * signal/spawn failed; the node body's real result (outcome) is unaffected and reported separately
   * by the consumer face.
   */
  exec?: PythonTestExecIssue;
}

/** One entry's pytest process session-level issue (besides the node result) */
export interface PythonTestExecIssue {
  /** The process exit code; null = killed by a signal or spawn failed */
  code: number | null;
  /** The signal name when killed by a signal (e.g. SIGTERM) */
  signal?: string;
  /** The spawn failure message (interpreter missing etc., the process never started) */
  spawnError?: string;
  stderr: string;
  /** KR-AUD-05: unfinished within the timeout window, SIGKILLed (the hang backstop) */
  timedOut?: boolean;
}

/** The fixed pytest arguments (-p no:cacheprovider: no cache lands in the user's scripts root) */
export const PYTEST_ARGS = ['-m', 'pytest', '-v', '--tb=line', '-p', 'no:cacheprovider'];

export function buildPytestArgs(item: PythonTestRunItem): string[] {
  const node = item.caseName ? `${item.file}::${item.caseName}` : item.file;
  return [...PYTEST_ARGS, node];
}

// Parameterized case names may contain spaces (e.g. test_x[param with space]); the case segment uses a greedy `\S.*` backtracking to
// the rightmost ` <OUTCOME>\b` (the real result always follows the params), never truncating the case name at a space (the old `\S+` disease).
const VERBOSE_OUTCOME_PATTERN = /^(\S+\.py(?:::\S.*)?)\s+(PASSED|FAILED|ERROR|SKIPPED)\b/;
// The summary line's node has the same disease (`\S+` truncating space-bearing parameterized names): the node reads lazily up to the ` - ` separator.
const SUMMARY_PATTERN = /^(FAILED|ERROR) (.+?) - (.+)$/;
const NO_PYTEST_PATTERN = /No module named ['"]?pytest/;

interface PytestNodeResult {
  outcome: PythonTestOutcome;
  message?: string;
}

/**
 * Parses pytest -v output: node lines decide results, summary lines add failure/error messages.
 * The node key = the exact shape passed to pytest (`<file>` or `<file>::<case>`).
 */
export function parsePytestOutput(output: string): Map<string, PytestNodeResult> {
  const results = new Map<string, PytestNodeResult>();
  const outcomeRank: Record<PythonTestOutcome, number> = { failed: 0, errored: 1, skipped: 2, passed: 3 };
  // WIN-3: on Windows pytest output is CRLF — split lines by \r?\n; a residual \r would pierce
  // SUMMARY_PATTERN (`.` does not match \r, $ cannot backtrack past \r) and the failure summary's message would not attach.
  for (const line of output.split(/\r?\n/)) {
    const verbose = VERBOSE_OUTCOME_PATTERN.exec(line);
    if (verbose) {
      const node = verbose[1];
      const outcome = verbose[2].toLowerCase() as PythonTestOutcome;
      const existing = results.get(node);
      if (!existing || outcomeRank[outcome] < outcomeRank[existing.outcome]) {
        results.set(node, existing ? { ...existing, outcome } : { outcome });
      }
      continue;
    }
    const summary = SUMMARY_PATTERN.exec(line);
    if (summary) {
      const node = summary[2];
      const outcome = summary[1].toLowerCase() as PythonTestOutcome;
      const existing = results.get(node);
      if (existing) {
        if (outcomeRank[outcome] < outcomeRank[existing.outcome]) {
          existing.outcome = outcome;
        }
        existing.message = summary[3];
      } else {
        results.set(node, { outcome, message: summary[3] });
      }
    }
  }
  return results;
}

const NO_PYTEST_MESSAGE =
  '所选解释器没有 pytest(python3 -m pytest 不可用):先给该解释器安装 pytest,或换 profile 解释器';

/**
 * Node-line matching: pytest in practice normalizes nodes into rootdir-relative paths (an absolute
 * path is passed, the `-v` line prints `test_x.py::test_ok`), so match by "exact case name + file
 * suffix" (eating both the absolute pass-through and the relative-normalized shapes).
 */
const pathSuffixMatch = (a: string, b: string): boolean => {
  // Both platforms: Windows item.file is a backslash absolute path while the pytest node id uses / — normalize before comparing.
  const na = a.replace(/\\/g, '/');
  const nb = b.replace(/\\/g, '/');
  return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`);
};

function nodeMatchesItem(node: string, item: PythonTestRunItem): boolean {
  const separator = node.indexOf('::');
  const filePart = separator === -1 ? node : node.slice(0, separator);
  const casePart = separator === -1 ? undefined : node.slice(separator + 2);
  if (item.caseName) {
    return casePart === item.caseName && pathSuffixMatch(filePart, item.file);
  }
  return pathSuffixMatch(filePart, item.file);
}

/**
 * Output -> per-entry results: single-case entries take their node match directly; whole-file entries
 * aggregate all matching child nodes taking the worst face, the message takes the first failure/error.
 * An absent node (wrong node name/empty collection/never ran) is an honest errored "no tests
 * collected", never guessed.
 */
export function resolvePytestEntries(output: string, items: PythonTestRunItem[]): PythonTestRunEntry[] {
  const results = parsePytestOutput(output);
  if (results.size === 0) {
    const noPytest = NO_PYTEST_PATTERN.test(output);
    return items.map(item => ({
      id: item.id,
      outcome: 'errored' as const,
      message: noPytest ? NO_PYTEST_MESSAGE : '未收集到测试(pytest 未产出该条目的结果)',
      output
    }));
  }
  return items.map(item => {
    const hits = [...results.entries()].filter(([node]) => nodeMatchesItem(node, item));
    if (hits.length === 0) {
      return {
        id: item.id,
        outcome: 'errored' as const,
        message: '未收集到测试(pytest 未产出该条目的结果)',
        output
      };
    }
    // The worst face: failed > errored > skipped > passed; the message takes the first failure/error
    const rank = (outcome: PythonTestOutcome): number => ({ failed: 0, errored: 1, skipped: 2, passed: 3 })[outcome];
    const sorted = [...hits].sort((a, b) => rank(a[1].outcome) - rank(b[1].outcome));
    const message = sorted.find(([, result]) => result.message !== undefined)?.[1].message;
    return { id: item.id, outcome: sorted[0][1].outcome, message, output };
  });
}

export interface PythonTestRunRequest {
  interpreterPath: string;
  /** The execution cwd = the profile's scripts root (the module import context) */
  cwd: string;
  items: PythonTestRunItem[];
}

export interface PythonTestExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  /** The signal name when the process is killed by a signal (e.g. SIGTERM) */
  signal?: string;
  /** The spawn failure message (interpreter missing etc., the process never started) */
  spawnError?: string;
  /** KR-AUD-05: the process exceeded the timeout window and was SIGKILLed (the hang backstop, not a user cancel) */
  timedOut?: boolean;
}

/** KR-AUD-05: the pytest process timeout window (the cancellable hang backstop; wide enough not to falsely kill legitimate slow suites) */
export const PYTEST_PROCESS_TIMEOUT_MS = 600_000;
/** KR-AUD-05: the per-process stdout/stderr cumulative cap (truncate + mark, against unbounded memory) */
export const MAX_PYTEST_OUTPUT_CHARS = 1_000_000;
const OUTPUT_TRUNCATED_MARKER = `\n[kode] pytest output truncated at ${MAX_PYTEST_OUTPUT_CHARS} chars`;

export interface PythonTestRunDeps {
  exec(request: { command: string; args: string[]; cwd: string }): Promise<PythonTestExecResult>;
  /** The cancel probe: asked once before each next hop is initiated; true stops (finished entries still enter the ledger) */
  isCancelled(): boolean;
}

/**
 * Serial per-entry execution: hop-by-hop probe cancellation between entries (cancel does not run the
 * next test), each hop's result enters the ledger independently. Cancelled before the start = zero initiations.
 */
export async function runPythonTests(
  request: PythonTestRunRequest,
  deps: PythonTestRunDeps
): Promise<PythonTestRunEntry[]> {
  const entries: PythonTestRunEntry[] = [];
  for (const item of request.items) {
    if (deps.isCancelled()) {
      break;
    }
    const { stdout, stderr, code, signal, spawnError, timedOut } = await deps.exec({
      command: request.interpreterPath,
      args: buildPytestArgs(item),
      cwd: request.cwd
    });
    // R2-F19: the exit code is no longer dropped — spawn failure/killed by a signal/non-zero exit all attach a session
    // issue (the node body's real result is still read from the pytest output, never overturned by the exit code)
    const issue: PythonTestExecIssue | undefined =
      spawnError !== undefined
        ? { code: null, spawnError, stderr }
        : signal !== undefined
          ? { code: null, signal, stderr, timedOut: timedOut || undefined }
          : code !== 0
            ? { code, stderr, timedOut: timedOut || undefined }
            : undefined;
    const resolved = resolvePytestEntries(`${stdout}\n${stderr}`, [item]);
    for (const entry of resolved) {
      if (issue) {
        entry.exec = issue;
        // Interpreter missing/killed by a signal: the node is already errored (no pytest output),
        // the message is made explicit — never posing as "no tests collected" nor as a test failure
        if (issue.spawnError) {
          entry.message = `解释器启动失败: ${issue.spawnError}`;
        } else if (issue.signal) {
          entry.message = issue.timedOut
            ? `测试进程超时(${PYTEST_PROCESS_TIMEOUT_MS / 1000}s)被终止`
            : `测试进程被信号终止(${issue.signal})`;
        }
      }
    }
    entries.push(...resolved);
  }
  return entries;
}

/** The session issue's Chinese description (shared by the report and the workbench error) */
export function describePythonTestExecIssue(issue: PythonTestExecIssue): string {
  if (issue.spawnError) {
    return `解释器启动失败: ${issue.spawnError}`;
  }
  if (issue.signal) {
    return issue.timedOut
      ? `测试进程超时(${PYTEST_PROCESS_TIMEOUT_MS / 1000}s)被终止`
      : `进程被信号终止(${issue.signal})`;
  }
  return `进程退出码 ${issue.code}`;
}

/**
 * The R2-F19 session-failure selection: only entries that "look successful (passed/skipped) yet carry
 * a process issue" are picked — a non-zero exit with no failure/error node is exactly the "whole run
 * posing as success" shape; a failure/error node's non-zero exit is already explained by the node
 * body and is not reported twice.
 */
export function selectSessionFailures(entries: PythonTestRunEntry[]): PythonTestRunEntry[] {
  return entries.filter(entry => entry.exec !== undefined && (entry.outcome === 'passed' || entry.outcome === 'skipped'));
}

/**
 * The session-failure banner (for the output panel): lists each failed entry's reason and stderr;
 * returns null when there are no issues.
 */
export function buildPythonTestSessionReport(entries: PythonTestRunEntry[]): string | null {
  if (entries.length === 0) {
    return null;
  }
  const lines: string[] = ['========== 测试会话错误(节点结果仍如实保留) =========='];
  for (const entry of entries) {
    const issue = entry.exec!;
    lines.push(`- ${entry.id}: ${describePythonTestExecIssue(issue)}`);
    if (issue.stderr) {
      lines.push(issue.stderr);
    }
  }
  return lines.join('\n');
}

/** The assembly layer's default injection: a real subprocess capturing stdout/stderr plus exit code/signal.
 * KR-AUD-05: the hang backstop (timeout SIGKILL) and the output cap (truncate + mark).
 * The timeout window is injectable (tests use a short one); the default is wide enough not to falsely kill legitimate slow suites. */
export function spawnTestProcess(
  request: {
    command: string;
    args: string[];
    cwd: string;
  },
  options: { timeoutMs?: number } = {}
): Promise<PythonTestExecResult> {
  const timeoutMs = options.timeoutMs ?? PYTEST_PROCESS_TIMEOUT_MS;
  return new Promise(resolve => {
    // detached (POSIX): pytest's derived child processes form their own group; on timeout RUN-007's tree kill cleans them up
    const child = spawnProcess(request.command, request.args, {
      cwd: request.cwd,
      detached: process.platform !== 'win32'
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const append = (current: string, chunk: string): string => {
      if (current.length >= MAX_PYTEST_OUTPUT_CHARS) {
        return current;
      }
      const room = MAX_PYTEST_OUTPUT_CHARS - current.length;
      if (chunk.length <= room) {
        return current + chunk;
      }
      return current + chunk.slice(0, room) + OUTPUT_TRUNCATED_MARKER;
    };
    child.stdout.on('data', chunk => {
      stdout = append(stdout, String(chunk));
    });
    child.stderr.on('data', chunk => {
      stderr = append(stderr, String(chunk));
    });
    const timer = setTimeout(() => {
      timedOut = true;
      // Tree kill: after a pytest timeout its derived worker children become orphans that keep running (eating CPU/IO);
      // killProcessTree's R2-F23 gate does not signal an invalid pid (the R2-F23 note filled in)
      // Request the leader's termination immediately as well. Windows `taskkill` is
      // asynchronous and can take long enough to delay the child's `close` event;
      // the tree pass still cleans descendants afterward.
      if (process.platform === 'win32') {
        child.kill('SIGKILL');
      }
      void killProcessTree(child.pid ?? 0, 'SIGKILL', child);
    }, timeoutMs);
    child.on('error', error => {
      clearTimeout(timer);
      resolve({
        stdout,
        stderr: `${stderr}${request.command}: ${error.message}`,
        code: null,
        spawnError: error.message
      });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      // Windows reports a force-killed child with a null exit code; expose the
      // same non-zero timeout contract as the POSIX runner.
      const normalizedCode = timedOut && process.platform === 'win32' && code === null ? 1 : code;
      const normalizedSignal = timedOut && process.platform === 'win32' ? undefined : signal ?? undefined;
      resolve({ stdout, stderr, code: normalizedCode, signal: normalizedSignal, timedOut: timedOut || undefined });
    });
  });
}
