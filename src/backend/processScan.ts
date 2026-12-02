/**
 * Cross-platform process-table scan (IDE-UX-011): enumerate live processes so
 * engine components started outside the IDE (project scripts such as start.sh)
 * can be discovered and adopted. Parsing is split from the platform command so
 * tests pin both arms without spawning real processes; the injected exec shape
 * is the minimal (file, args) -> stdout promise.
 */

import { execFile } from 'child_process';

export interface ProcessScanRow {
  pid: number;
  /** Process name as the platform reports it (comm basename, or "x.exe") */
  name: string;
  /** Full command line (argv joined; empty when the platform omits it) */
  args: string;
}

/** Minimal exec seam: resolves with stdout, rejects on non-zero exit */
export type ProcessScanExec = (file: string, args: readonly string[]) => Promise<string>;

/**
 * Parse `ps -eo pid=,comm=,args=` output. Each line is "<pid> <comm> <args...>";
 * kernel threads print bracketed comm names and are skipped, malformed rows are
 * skipped rather than guessed.
 */
export function parsePosixPsRows(output: string): ProcessScanRow[] {
  const rows: ProcessScanRow[] = [];
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const match = /^(\d+)\s+(\S+)(?:\s(.*))?$/.exec(line);
    if (!match) {
      continue;
    }
    const name = match[2];
    if (name.startsWith('[')) {
      continue;
    }
    rows.push({ pid: Number(match[1]), name, args: match[3] ?? '' });
  }
  return rows;
}

interface Win32ProcessRecord {
  ProcessId?: number | string;
  Name?: string;
  CommandLine?: string | null;
}

/**
 * Parse the PowerShell `Get-CimInstance Win32_Process | ConvertTo-Json` output.
 * ConvertTo-Json emits a bare object (not an array) when exactly one process
 * matches; both shapes land on the same row list.
 */
export function parseWin32ProcessRows(output: string): ProcessScanRow[] {
  const stripped = output.replace(/^\uFEFF/, '').trim();
  if (stripped.length === 0) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    return [];
  }
  const records: Win32ProcessRecord[] = Array.isArray(parsed)
    ? parsed as Win32ProcessRecord[]
    : [parsed as Win32ProcessRecord];
  const rows: ProcessScanRow[] = [];
  for (const record of records) {
    const pid = typeof record.ProcessId === 'string' ? Number(record.ProcessId) : record.ProcessId;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || typeof record.Name !== 'string') {
      continue;
    }
    rows.push({ pid, name: record.Name, args: record.CommandLine ?? '' });
  }
  return rows;
}

const stripExecutableSuffix = (name: string): string =>
  name.replace(/\.exe$/i, '');

/** Basename of a reported process name (platforms may give a full path) */
export const processNameBase = (name: string): string =>
  stripExecutableSuffix(name.split(/[\\/]/).pop() ?? name).toLowerCase();

export interface ComponentMatchOptions {
  /**
   * Resolved engine bin directory: a candidate whose command line points into
   * it matches even without the engine's argument signature.
   */
  binPath?: string;
}

/**
 * Rows that plausibly ARE this component: the executable basename matches AND
 * the row carries an engine signal — the --gus/--cid argument signature every
 * engine component is launched with, or a command line under the configured
 * bin path. A bare name match alone is not enough (common utilities such as
 * `logger` would false-positive).
 */
export function matchComponentProcesses(
  rows: readonly ProcessScanRow[],
  executable: string,
  options: ComponentMatchOptions = {}
): ProcessScanRow[] {
  const wanted = executable.toLowerCase();
  return rows.filter(row => {
    if (processNameBase(row.name) !== wanted) {
      return false;
    }
    const hasEngineSignature = row.args.includes('--gus=') || row.args.includes('--cid=');
    const underBinPath = options.binPath !== undefined && options.binPath.length > 0
      && row.args.includes(options.binPath);
    return hasEngineSignature || underBinPath;
  });
}

const posixExec: ProcessScanExec = (file, args) => new Promise((resolve, reject) => {
  execFile(file, [...args], { windowsHide: true }, (error, stdout) => {
    if (error) {
      reject(error);
      return;
    }
    resolve(stdout);
  });
});

const win32Exec: ProcessScanExec = (file, args) => new Promise((resolve, reject) => {
  execFile(file, [...args], { windowsHide: true }, (error, stdout) => {
    if (error) {
      reject(error);
      return;
    }
    resolve(stdout);
  });
});

/**
 * List the process table. posix walks `ps`; win32 asks CIM for
 * ProcessId/Name/CommandLine (wmic is deprecated). Both arms resolve to parsed
 * rows; a scan failure rejects (the caller reports honestly, adopting nothing).
 */
export async function listProcesses(options: { platform?: NodeJS.Platform; exec?: ProcessScanExec } = {}): Promise<ProcessScanRow[]> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    const output = await (options.exec ?? win32Exec)('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress -Depth 2'
    ]);
    return parseWin32ProcessRows(output);
  }
  const output = await (options.exec ?? posixExec)('ps', ['-eo', 'pid=,comm=,args=']);
  return parsePosixPsRows(output);
}
