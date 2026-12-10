import * as vscode from 'vscode';

// Live-machine diagnostic log (2026-10-10 user order "you add logs, I read the logs and tell you the analysis"):
// emitted only on the F12 navigation chain, volume = one small chunk per jump the user clicks. On a real
// machine it lands in the "Output -> KBEngine Navigation" panel; the test stub records by channel name
// (windowState.channels); when a real machine cannot find a landing position, paste this chunk back to locate the broken level.
let channel: vscode.OutputChannel | undefined;

/**
 * Jump decision path log (2026-10-16 user order "print the whole jump decision path"; same-day addition
 * "make the switch a configuration item, off by default"):
 * - switch = `kbengine.jumpLog` (boolean, default false), read on extension activation and
 *   refreshed on onDidChangeConfiguration (setJumpLogEnabled); when off, the first line of jumpLog
 *   returns immediately -- messages are passed lazily as () => ..., zero string concatenation cost.
 * - unified prefix [kode-jump], level info (decision path) / debug (details) are both emitted in
 *   full when the switch is on; filter in the output panel by prefix + level tag.
 * - channel "KBEngine Navigation"; the latest RECENT_LIMIT lines are also kept in a ring buffer for
 *   tests/evidence.
 */
export type JumpLogLevel = 'info' | 'debug';

const RECENT_LIMIT = 400;
const recentLines: string[] = [];
let jumpLogEnabled = false;

export function getRecentJumpLogs(): readonly string[] {
  return recentLines;
}

export function clearRecentJumpLogs(): void {
  recentLines.length = 0;
}

/** Switch injection point: extension activation reads the configuration and refreshes on configuration changes; tests set it directly */
export function setJumpLogEnabled(enabled: boolean): void {
  jumpLogEnabled = enabled;
}

export function isJumpLogEnabled(): boolean {
  return jumpLogEnabled;
}

/**
 * Decision path log. message uses the lazy () => form: when the switch is off it returns immediately
 * without evaluating or concatenating strings (user order "zero cost when off"). String arguments are
 * still accepted (test convenience).
 */
export function jumpLog(level: JumpLogLevel, message: string | (() => string)): void {
  if (!jumpLogEnabled) {
    return;
  }
  const text = typeof message === 'function' ? message() : message;
  const line = `[kode-jump][${level}] ${text}`;
  recentLines.push(line);
  if (recentLines.length > RECENT_LIMIT) {
    recentLines.shift();
  }
  logNavigation(line);
}

/**
 * Boot-phase trace marks (IDXRECON-15 cold-start attribution): OFF unless the
 * harness enables them (realNavBurst passes KODE_NAV_TRACE=1). Lines carry a sub-ms monotonic stamp so the gap
 * between two definition requests (framework / command layer) and the in-chain
 * span read off directly at cold start, where every press is slow.
 */
let bootTraceEnabled = false;

export function setBootTraceEnabled(enabled: boolean): void {
  bootTraceEnabled = enabled;
}

/** Coarse marks (ms + label) always kept; detailed one-liners only when detailed jumps are on */
let bootTraceDetailed = false;

export function setBootTraceDetailed(enabled: boolean): void {
  bootTraceDetailed = enabled;
}

export function isBootTraceDetailed(): boolean {
  return bootTraceEnabled && bootTraceDetailed;
}

export function bootTrace(mark: string): void {
  if (!bootTraceEnabled) { return; }
  recentLines.push(`[kode-jump][boot] ${mark} t=${performance.now().toFixed(1)}`);
  if (recentLines.length > RECENT_LIMIT) { recentLines.shift(); }
}

/** Timer: const done = jumpTimeStart(); ... done() -> milliseconds; zero cost when off */
export function jumpTimeStart(): () => number {
  if (!jumpLogEnabled) {
    return () => 0;
  }
  const started = Date.now();
  return () => Date.now() - started;
}

export function logNavigation(message: string): void {
  if (!channel) {
    channel = vscode.window.createOutputChannel('KBEngine Navigation');
  }
  channel.appendLine(message);
}
