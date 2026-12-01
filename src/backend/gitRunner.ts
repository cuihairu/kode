/**
 * IDE-GIT-003: cancellable, bounded, read-only Git runner.
 * User constraints (2026-10-29): on by default, queried on demand -- this runner starts a Git subprocess only when a
 * enable-gated caller face is entered, never polls/prefetches; the history swimlanes (004 paged log, 006 version diff,
 * 007 rename tracking) all go through this single exit, guaranteeing:
 * - argument array + no shell: special file names (spaces/CJK/quotes) pass verbatim, never become commands;
 * - read-only whitelist: write subcommands (commit/push/reset...) and options that execute externally (--ext-diff/
 *   --textconv/--upload-pack...) are refused before any process starts;
 * - explicit cwd and path boundary: cwd required, path arguments after `--` must still resolve inside cwd
 *   (`..` escapes and absolute paths outside cwd both refused);
 * - bounded: timeout, cancellation and output overflow all SIGKILL the current subprocess, clear the timers and
 *   settle exactly once (a late close never overrides the result), resources released;
 * - non-blocking: async spawn only, synchronous process calls forbidden (pinned by source-lock tests).
 * All external dependencies (spawn/timers) injected; tests cover every failure path with fake subprocesses.
 */

import { pathApiFor } from './workspacePath';
import { spawnProcess } from './processManager';

/** Cancellation token (structurally compatible with vscode.CancellationToken; without a callback, polled at settlement points only). */
export interface GitCancellationToken {
  readonly isCancellationRequested: boolean;
  /** Cancellation callback (registration returns a dispose function); used to kill the subprocess immediately while running. */
  onRequestCancel?(cb: () => void): { dispose(): void };
}

/** Minimal subprocess face the runner needs (structurally compatible with a real ChildProcess). */
export interface GitChildProcess {
  stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): void };
  stderr: { on(event: 'data', listener: (chunk: Buffer | string) => void): void };
  kill(signal?: string): boolean;
  on(event: 'close', listener: (code: number | null, signal: string | null) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
}

/** Runner dependency-injection face (default implementation wraps nodeSpawn + native timers). */
export interface GitExecutorDeps {
  spawn(command: string, args: readonly string[], options: { cwd: string }): GitChildProcess;
  setTimeout(handler: () => void, timeoutMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export function defaultGitExecutorDeps(): GitExecutorDeps {
  return {
    spawn: (command, args, options) =>
      spawnProcess(command, [...args], { ...options, windowsHide: true }) as unknown as GitChildProcess,
    setTimeout: (handler, timeoutMs) => setTimeout(handler, timeoutMs),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

/**
 * Read-only subcommand whitelist -- write operations (commit/push/reset/checkout/branch...) are never in the table,
 * refused before any process starts. Covers the history swimlanes: 004 paged log/rev-list, 006 version
 * show/diff/cat-file, 007 rename tracking (log --follow / diff-tree), locating
 * rev-parse/ls-files/status/blame/merge-base etc.
 */
export const READONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'log',
  'show',
  'diff',
  'diff-tree',
  'cat-file',
  'rev-parse',
  'rev-list',
  'blame',
  'ls-files',
  'status',
  'describe',
  'name-rev',
  'name-status',
  'shortlog',
  'symbolic-ref',
  'for-each-ref',
  'merge-base',
  'version',
]);

/** Options that execute externally / inject execution -- forbidden even under read-only subcommands. */
const FORBIDDEN_OPTION_PATTERN = /^--(ext-diff|textconv|upload-pack|receive-pack|exec)(=.*)?$/;

/** Argument validation: null when passing, otherwise a structured refusal reason (the process never starts). */
export function validateGitArgs(args: readonly string[], cwd: string): { reason: string } | null {
  if (!Array.isArray(args) || args.length === 0) {
    return { reason: 'args 为空:需要至少一个只读子命令' };
  }
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    return { reason: 'cwd 未提供:执行 Git 需要明确的工作目录' };
  }
  const sub = args[0];
  if (!READONLY_GIT_SUBCOMMANDS.has(sub)) {
    return { reason: `非只读子命令被拒绝:${sub}(只读白名单外不放行)` };
  }
  const dashdash = args.indexOf('--');
  const head = dashdash === -1 ? args.slice(1) : args.slice(1, dashdash);
  const tail = dashdash === -1 ? [] : args.slice(dashdash + 1);
  for (const arg of head) {
    if (FORBIDDEN_OPTION_PATTERN.test(arg)) {
      return { reason: `禁止的选项(会外联执行外部命令):${arg}` };
    }
    if (arg === '-c' || arg.startsWith('-c=')) {
      return { reason: '禁止注入全局配置(-c)' };
    }
  }
  for (const p of tail) {
    if (p === '') {
      return { reason: '路径参数为空' };
    }
    // WIN-3: resolve by cwd style -- a POSIX cwd goes through posix, otherwise win32 would anchor /repo
    // to the current drive and judge legitimate in-cwd paths as out of bounds.
    const P = pathApiFor(cwd);
    const abs = P.resolve(cwd, p);
    if (abs !== cwd && !abs.startsWith(cwd + P.sep)) {
      return { reason: `路径越界(解析后逃出 cwd):${p}` };
    }
  }
  return null;
}

/** Single execution result: success data, or a structured failure (the caller maps the user copy from it). */
export type GitRunOutcome =
  | { kind: 'ok'; stdout: string; stderr: string }
  | { kind: 'exit'; exitCode: number | null; stderr: string }
  | { kind: 'timeout'; timeoutMs: number }
  | { kind: 'cancelled' }
  | { kind: 'output-limit'; limitBytes: number; receivedBytes: number }
  | { kind: 'spawn'; message: string }
  | { kind: 'invalid-args'; reason: string };

/** Upper bound of stderr echoed into the error message (keeps huge output out of the copy). */
const STDERR_MESSAGE_CAP = 2000;

function truncateForMessage(s: string): string {
  return s.length > STDERR_MESSAGE_CAP ? s.slice(0, STDERR_MESSAGE_CAP) + '…(截断)' : s;
}

export interface GitRunOptions {
  /** Explicit working directory (required; the base of the path boundary). */
  cwd: string;
  /** Timeout in milliseconds (>0; SIGKILL the subprocess when reached). */
  timeoutMs: number;
  /** Per-stream output byte limit (>0; terminated once stdout or stderr exceeds it). */
  maxOutputBytes: number;
  /** Cancellation token (pre-cancelled short-circuits without starting; cancelled while running = terminated). */
  token?: GitCancellationToken;
}

/**
 * Run one read-only Git command with an argument array.
 * Validation failure / pre-cancellation starts no process; timeout, cancellation while running, output overflow all SIGKILL the
 * current subprocess, clear the timers and settle exactly once; a start failure (git not on PATH etc.) returns a
 * structured spawn result, mapped by the caller into an actionable hint.
 */
export function runGitReadOnly(
  args: readonly string[],
  options: GitRunOptions,
  deps: GitExecutorDeps = defaultGitExecutorDeps()
): Promise<GitRunOutcome> {
  const invalid = validateGitArgs(args, options.cwd);
  if (invalid) {
    return Promise.resolve({ kind: 'invalid-args', reason: invalid.reason });
  }
  if (!(options.timeoutMs > 0)) {
    return Promise.resolve({ kind: 'invalid-args', reason: 'timeoutMs 必须为正数(有界执行不允许无限等待)' });
  }
  if (!(options.maxOutputBytes > 0)) {
    return Promise.resolve({ kind: 'invalid-args', reason: 'maxOutputBytes 必须为正数(有界执行不允许无限读)' });
  }
  const token = options.token;
  if (token?.isCancellationRequested) {
    return Promise.resolve({ kind: 'cancelled' });
  }

  return new Promise<GitRunOutcome>((resolve) => {
    let settled = false;
    // the timer handle is written back through a holder object (the finish closure is defined before the assignment, so a const handle works)
    const timer: { handle: unknown } = { handle: undefined };
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const child = deps.spawn('git', [...args], { cwd: options.cwd });

    const finish = (outcome: GitRunOutcome): void => {
      if (settled) return;
      settled = true;
      deps.clearTimeout(timer.handle);
      child.kill('SIGKILL');
      resolve(outcome);
    };

    timer.handle = deps.setTimeout(
      () => finish({ kind: 'timeout', timeoutMs: options.timeoutMs }),
      options.timeoutMs
    );

    const collect = (stream: GitChildProcess['stdout'], chunks: Buffer[], isStdout: boolean) => {
      stream.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        chunks.push(buf);
        if (isStdout) {
          stdoutBytes += buf.length;
          if (stdoutBytes > options.maxOutputBytes) {
            finish({ kind: 'output-limit', limitBytes: options.maxOutputBytes, receivedBytes: stdoutBytes });
          }
        } else {
          stderrBytes += buf.length;
          if (stderrBytes > options.maxOutputBytes) {
            finish({ kind: 'output-limit', limitBytes: options.maxOutputBytes, receivedBytes: stderrBytes });
          }
        }
      });
    };
    collect(child.stdout, stdoutChunks, true);
    collect(child.stderr, stderrChunks, false);

    child.on('close', (code: number | null, _signal: string | null) => {
      if (settled) return; // timeout/cancellation/overflow already settled, a late close does not override
      settled = true;
      deps.clearTimeout(timer.handle);
      if (code === 0) {
        resolve({
          kind: 'ok',
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      } else {
        resolve({
          kind: 'exit',
          exitCode: code,
          stderr: truncateForMessage(Buffer.concat(stderrChunks).toString('utf8')),
        });
      }
    });

    child.on('error', (err: Error) => {
      finish({ kind: 'spawn', message: `Git 进程启动失败:${err.message}` });
    });

    token?.onRequestCancel?.(() => finish({ kind: 'cancelled' }));
  });
}
