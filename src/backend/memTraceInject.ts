/**
 * Memory tracing MVP (MEMTRACE-001): inject a tracemalloc probe into a live
 * engine component over a short-lived telnet python session (same
 * connect-inject-disconnect face as autoDebugpy, via the shared
 * telnetPythonSession core), take a baseline snapshot, and after a
 * configurable interval diff it into a top-50 allocation table
 * (file:line aggregated) returned as JSON through the telnet stdout hook.
 *
 * Engine ground truth this rides on (kbe/src/lib/pyscript/script.cpp
 * Script::run_simpleString): each telnet python-layer line runs through
 * PyRun_String(.., Py_single_input, __main__dict, __main__dict) — state
 * persists across commands AND across sessions (the probe baseline global
 * outlives the connection), stdout is captured into the reply buffer, and a
 * syntax/runtime error comes back as a Traceback (the session core surfaces
 * it as a failed run).
 *
 * Probe self-destruct (unload by design): the dump command stops tracing
 * (tracemalloc.stop) and deletes the baseline global; the cancel command does
 * the same without dumping — nothing stays resident. The status probe only
 * reads tracemalloc.is_tracing().
 *
 * Python 3.7 face: tracemalloc is stdlib (3.4+), compare_to(.., 'lineno') and
 * Statistic.size_diff/count_diff/traceback are all 3.7 API; the dump/cancel
 * bodies are compound statements wrapped in one exec("..\n..") line because
 * Py_single_input only accepts simple statements on a single line. No
 * third-party package, no pympler.
 */

import { runTelnetPythonSession, type TelnetPythonSessionDeps } from './telnetPythonSession';

/** Marker prepended to the JSON payload the dump prints (scan-located in the stream) */
export const MEMTRACE_DUMP_SENTINEL = 'KODE_MT_JSON:';
/** Marker prepended to lifecycle/state prints (started/stopped/is_tracing) */
export const MEMTRACE_STATE_SENTINEL = 'KODE_MT_STATE:';
/** Hard cap on returned rows (engine slices [:50]; TS clamps defensively too) */
export const MEMTRACE_TOP_N = 50;

/**
 * Start command: import + start tracemalloc (1-frame traces — the depth the
 * aggregation needs) + take the baseline snapshot into a module global. All
 * simple statements, valid as one Py_single_input line.
 */
export function buildMemTraceStartCommand(): string {
  return (
    "import tracemalloc, json; tracemalloc.start(1); " +
    "__kode_mt_base = tracemalloc.take_snapshot(); " +
    `print('${MEMTRACE_STATE_SENTINEL}started')`
  );
}

/** The dump probe body (compound statements — run through exec as one line) */
export function buildMemTraceDumpBody(): string {
  return (
    'import tracemalloc, json\n' +
    'snap = tracemalloc.take_snapshot()\n' +
    "rows = []\n" +
    "for stat in snap.compare_to(__kode_mt_base, 'lineno')[:50]:\n" +
    '    frame = stat.traceback[0]\n' +
    "    rows.append({'where': '%s:%s' % (frame.filename, frame.lineno), " +
    "'size': stat.size_diff, 'count': stat.count_diff})\n" +
    'tracemalloc.stop()\n' +
    'try:\n' +
    '    del __kode_mt_base\n' +
    'except NameError:\n' +
    '    pass\n' +
    `print('${MEMTRACE_DUMP_SENTINEL}' + json.dumps({'top': rows}))`
  );
}

/** Dump command: diff vs baseline, aggregate top50 file:line, print JSON, then self-destruct */
export function buildMemTraceDumpCommand(): string {
  // The body's newlines travel as \n escapes inside one double-quoted string
  // (Py_single_input accepts one line; exec parses the real newlines after
  // unescaping). The body itself uses single quotes, so the wrapper is safe.
  return `exec("${buildMemTraceDumpBody().replace(/\n/g, '\\n')}")`;
}

/** Cancel command: stop tracing + drop the baseline, no dump (abort face) */
export function buildMemTraceCancelCommand(): string {
  const body =
    'import tracemalloc\n' +
    'tracemalloc.stop()\n' +
    'try:\n' +
    '    del __kode_mt_base\n' +
    'except NameError:\n' +
    '    pass\n' +
    `print('${MEMTRACE_STATE_SENTINEL}stopped')`;
  return `exec("${body.replace(/\n/g, '\\n')}")`;
}

/** Status command: one expression, no exec — reads the engine-side tracing flag */
export function buildMemTraceStatusCommand(): string {
  return `print('${MEMTRACE_STATE_SENTINEL}' + str(__import__('tracemalloc').is_tracing()))`;
}

/** One aggregated allocation site (file:line with its diffed size/count) */
export interface MemTraceRow {
  where: string;
  /** size_diff in bytes vs the baseline snapshot */
  size: number;
  /** count_diff in allocation counts vs the baseline snapshot */
  count: number;
}

export interface MemTraceReport {
  rows: MemTraceRow[];
  /** Engine epoch seconds when the dump reply landed (0 when unavailable) */
  sampledAt: number;
}

/**
 * Extract and validate the dump JSON from session output. The sentinel may
 * sit anywhere in the stream — INCLUDING the typed-command echo (measured
 * live 2026-12-05: the server echoes `>>> exec("...print('KODE_MT_JSON:' +
 * json.dumps...)")` before the receipt, so the first sentinel hit carries
 * echo tail, not the payload). Scan every occurrence and accept the first
 * line whose payload validates as a dump report. Returns null when the run
 * produced no parseable dump (never started, engine too old, truncated).
 */
export function parseMemTraceDump(text: string): MemTraceReport | null {
  let from = 0;
  for (;;) {
    const at = text.indexOf(MEMTRACE_DUMP_SENTINEL, from);
    if (at < 0) {
      return null;
    }
    from = at + MEMTRACE_DUMP_SENTINEL.length;
    const payload = text.slice(from).split(/\r?\n/)[0]?.trim() ?? '';
    if (payload.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    const top = (parsed as { top?: unknown })?.top;
    if (!Array.isArray(top)) {
      continue;
    }
    const rows: MemTraceRow[] = [];
    for (const entry of top) {
      const row = entry as { where?: unknown; size?: unknown; count?: unknown };
      if (typeof row.where !== 'string' || typeof row.size !== 'number' || typeof row.count !== 'number') {
        continue;
      }
      rows.push({ where: row.where, size: row.size, count: row.count });
    }
    // The engine already sorted and sliced; TS clamps defensively (a newer
    // engine must never flood the panel past the pinned cap)
    rows.sort((a, b) => Math.abs(b.size) - Math.abs(a.size));
    return { rows: rows.slice(0, MEMTRACE_TOP_N), sampledAt: Math.floor(Date.now() / 1000) };
  }
}

/** Extract the state marker value ('started'/'stopped'/'True'/'False'); null when absent */
/**
 * Extract the state receipt (started/stopped/True/False) from session output.
 * Like the dump face, the typed-command echo carries the sentinel literal
 * before the genuine receipt (measured live 2026-12-05), so scan every
 * occurrence and accept the first same-line payload that is a bare word —
 * echo tails open with a quote/paren and never match.
 */
export function parseMemTraceState(text: string): string | null {
  let from = 0;
  for (;;) {
    const at = text.indexOf(MEMTRACE_STATE_SENTINEL, from);
    if (at < 0) {
      return null;
    }
    from = at + MEMTRACE_STATE_SENTINEL.length;
    const value = text.slice(from).split(/\r?\n/)[0]?.trim() ?? '';
    if (/^[A-Za-z]+$/.test(value)) {
      return value;
    }
  }
}

/** Session-run face (tests inject a recording stub; production uses the telnet core) */
export type MemTraceSessionRunner = (
  target: { host: string; port: number; password?: string },
  steps: readonly { command: string; label?: string }[],
  deps?: TelnetPythonSessionDeps
) => Promise<{ status: 'ran' | 'failed'; detail: string; output: string }>;

const defaultSessionRunner: MemTraceSessionRunner = (target, steps, deps) =>
  runTelnetPythonSession(target, steps, deps);

/** Probe lifecycle phases the runner reports */
export type MemTracePhase = 'idle' | 'starting' | 'tracing' | 'dumping';

export interface MemTraceEvent {
  phase: MemTracePhase;
  /** The component/target key this event belongs to (null on idle-reset) */
  targetKey: string | null;
  /** Human-facing detail (failure text / started banner) */
  detail: string;
  /** The dump table, present only on a finished dump */
  report?: MemTraceReport;
}

export interface MemTraceRunnerDeps {
  runSession?: MemTraceSessionRunner;
  /** Tracing interval in seconds (dump fires automatically after this); fresh on every start */
  intervalSeconds(): number;
  onEvent(event: MemTraceEvent): void;
}

/**
 * One-tracing-at-a-time runner (MVP honesty: tracemalloc is per-process, but
 * the panel drives one target per session; starting another target while one
 * is tracing is refused with the active key instead of silently interleaving).
 * All flows are short-lived sessions; the runner itself holds no telnet
 * connection — only the auto-dump timer between start and dump.
 */
export class MemTraceRunner {
  private phase: MemTracePhase = 'idle';
  private targetKey: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly runSession: MemTraceSessionRunner;

  constructor(private readonly deps: MemTraceRunnerDeps) {
    this.runSession = deps.runSession ?? defaultSessionRunner;
  }

  getPhase(): MemTracePhase {
    return this.phase;
  }

  /** Narrowing-defeating read (emit() mutates phase across awaits) */
  private phaseNow(): MemTracePhase {
    return this.phase;
  }

  getTargetKey(): string | null {
    return this.targetKey;
  }

  private emit(phase: MemTracePhase, targetKey: string | null, detail: string, report?: MemTraceReport): void {
    this.phase = phase;
    this.targetKey = phase === 'idle' ? null : (targetKey ?? this.targetKey);
    this.deps.onEvent({ phase: this.phase, targetKey: this.targetKey, detail, report });
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Telnet endpoint face from a registry entry (password travels in the session handshake only) */
  static endpointOf(target: { host: string; port: number; password?: string }): {
    host: string;
    port: number;
    password?: string;
  } {
    return { host: target.host, port: target.port, password: target.password || undefined };
  }

  /**
   * Start tracing on the target: baseline snapshot lands engine-side, the
   * auto-dump timer arms for intervalSeconds. Failure leaves idle state and
   * carries the session detail.
   */
  async start(
    targetKey: string,
    endpoint: { host: string; port: number; password?: string },
    sessionDeps?: TelnetPythonSessionDeps
  ): Promise<boolean> {
    // One tracing at a time: re-starting the SAME target while tracing re-arms
    // the baseline (a deliberate re-anchor); switching targets mid-trace is
    // refused with the active key instead of silently interleaving.
    if (
      this.phase === 'starting' ||
      this.phase === 'dumping' ||
      (this.phase === 'tracing' && this.targetKey !== null && this.targetKey !== targetKey)
    ) {
      this.deps.onEvent({
        phase: this.phase,
        targetKey: this.targetKey,
        detail: `已有追踪在进行(${this.targetKey ?? '未知目标'}),先取消或采集后再换目标`
      });
      return false;
    }
    this.clearTimer();
    this.emit('starting', targetKey, `正在注入探针(${endpoint.host}:${endpoint.port})`);
    const result = await this.runSession(
      endpoint,
      [{ command: buildMemTraceStartCommand(), label: '启动探针' }],
      sessionDeps
    );
    if (result.status !== 'ran') {
      this.emit('idle', null, `启动失败:${result.detail}`);
      return false;
    }
    if (this.phaseNow() !== 'starting' || this.targetKey !== targetKey) {
      // A state change landed while the start session was in flight (panel
      // disposed / runner reset): do not arm the auto-dump timer on a trace
      // nobody is waiting for.
      return false;
    }
    const interval = this.deps.intervalSeconds();
    this.emit('tracing', targetKey, `tracemalloc 已启动,${interval}s 后自动采集`);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.dump(endpoint, sessionDeps);
    }, interval * 1000);
    return true;
  }

  /**
   * Stop tracing and fetch the diff table. The dump command self-destructs
   * the probe engine-side, so the runner lands idle on both success and
   * failure (a failed dump leaves nothing tracing — the probe either dumped
   * or was never/dropped baseline; either way the next start re-arms clean).
   */
  async dump(
    endpoint: { host: string; port: number; password?: string },
    sessionDeps?: TelnetPythonSessionDeps
  ): Promise<MemTraceReport | null> {
    if (this.phase !== 'tracing') {
      return null;
    }
    this.clearTimer();
    const key = this.targetKey;
    this.emit('dumping', key, '正在采集对比快照');
    const result = await this.runSession(
      endpoint,
      [{ command: buildMemTraceDumpCommand(), label: '采集对比' }],
      sessionDeps
    );
    const report = result.status === 'ran' ? parseMemTraceDump(result.output) : null;
    if (report === null) {
      this.emit('idle', null, `采集失败:${result.detail}`);
      return null;
    }
    this.emit('idle', null, `采集完成,探针已自毁(${report.rows.length} 行)`, report);
    return report;
  }

  /**
   * Abort tracing without dumping (the cancel probe self-destructs too).
   * Refused during 'starting' on purpose: two concurrent short-lived sessions
   * to one component have no cross-session command ordering (the cancel's
   * exec could land before the start's import and leave the probe tracing
   * with no dump armed) — the start step timeout bounds that window instead.
   */
  async cancel(
    endpoint: { host: string; port: number; password?: string },
    sessionDeps?: TelnetPythonSessionDeps
  ): Promise<boolean> {
    if (this.phase !== 'tracing') {
      return false;
    }
    this.clearTimer();
    const key = this.targetKey;
    this.emit('dumping', key, '正在取消追踪');
    const result = await this.runSession(
      endpoint,
      [{ command: buildMemTraceCancelCommand(), label: '取消追踪' }],
      sessionDeps
    );
    this.emit('idle', null, result.status === 'ran' ? '已取消,探针已自毁' : `取消失败:${result.detail}`);
    return result.status === 'ran';
  }

  /** Read the engine-side is_tracing flag via a short-lived status session */
  async probeState(
    endpoint: { host: string; port: number; password?: string },
    sessionDeps?: TelnetPythonSessionDeps
  ): Promise<string | null> {
    const result = await this.runSession(
      endpoint,
      [{ command: buildMemTraceStatusCommand(), label: '读取状态' }],
      sessionDeps
    );
    return result.status === 'ran' ? parseMemTraceState(result.output) : null;
  }

  /** Drop any armed auto-dump timer (panel dispose); engine-side probe is NOT touched */
  dispose(): void {
    this.clearTimer();
  }
}
