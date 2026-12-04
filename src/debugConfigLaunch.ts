import * as vscode from 'vscode';
import type { ProcessEntry, ProcessCommandRunner } from './debugConfig';

/**
 * Parses `ps -axo pid=,comm=` output: leading PID + whitespace + process name
 * (comm may contain spaces).
 */
export function parsePsProcesses(output: string): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    if (match) {
      const pid = Number(match[1]);
      if (Number.isFinite(pid) && pid > 0) {
        entries.push({ pid, name: match[2].trim() });
      }
    }
  }
  return entries;
}

/**
 * Parses `tasklist /fo csv /nh` output: `"name","PID",...`; the last column's
 * memory figure carries thousands separators. Take only the first two columns;
 * do not JSON-parse the whole row.
 */
export function parseTasklistProcesses(output: string): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const line of output.split(/\r?\n/)) {
    const cells = line.trim().split('","');
    if (cells.length < 2) {
      continue;
    }
    const name = cells[0].replace(/^"/, '').trim();
    const pid = Number(cells[1].replace(/"$/, '').trim());
    if (name.length > 0 && Number.isFinite(pid) && pid > 0) {
      entries.push({ pid, name });
    }
  }
  return entries;
}

/**
 * The process picker entry group (shared by local and remote since IDE-PDBG-005,
 * one locked contract): processes whose component name matches go first and are
 * tagged `$(check) `, the rest follow; description = PID (picking it takes that PID).
 */
export function buildProcessPickItems(
  processes: ProcessEntry[],
  componentName: string
): Array<{ label: string; description: string }> {
  const needle = componentName.toLowerCase();
  const matches = processes.filter(item => item.name.toLowerCase().includes(needle));
  const rest = processes.filter(item => !item.name.toLowerCase().includes(needle));
  const toItem = (entry: ProcessEntry): { label: string; description: string } => ({
    label: entry.name,
    description: String(entry.pid)
  });
  return [
    ...matches.map(entry => ({ ...toItem(entry), label: `$(check) ${entry.name}` })),
    ...rest.map(toItem)
  ];
}

/** Picker result -> PID, carried in the description; cancel/invalid value becomes undefined */
export function pidFromPick(picked: { description?: string } | undefined): number | undefined {
  if (!picked) {
    return undefined;
  }
  const pid = Number(picked.description);
  return Number.isFinite(pid) && pid > 0 ? pid : undefined;
}

/**
 * Process lister (batch 112 user order): win32 runs tasklist CSV, the rest run ps;
 * a failed command (no ps / no permission) returns an empty list without throwing —
 * the attach flow reports it itself. RUST-001: the command face is promise-style
 * (run may return a Promise), the lister is async, and the caller injects the
 * default implementation via execFile — no more execSync blocking the host.
 */
export function makeProcessLister(
  run: ProcessCommandRunner,
  platform: NodeJS.Platform = process.platform
): () => Promise<ProcessEntry[]> {
  return async () => {
    try {
      if (platform === 'win32') {
        return parseTasklistProcesses(await run('tasklist /fo csv /nh'));
      }
      return parsePsProcesses(await run('ps -axo pid=,comm='));
    } catch {
      return [];
    }
  };
}

/** Remote debug targets (batch 112 user order: an array of server IPs; clicking remote opens the picker) */
export interface RemoteDebugTarget {
  name: string;
  host: string;
  port: number;
  /** Path mappings (DBG-002): land only when localRoot/remoteRoot come as a pair — one side missing drops the whole pair */
  localRoot?: string;
  remoteRoot?: string;
}

/** The debugpy default listen port (the conventional value when debugpy --listen carries no port) */
export const DEFAULT_DEBUGPY_PORT = 5678;

/**
 * Reads kbengine.debug.remoteTargets (batch 112 user order): an entry is rejected
 * unless both name and host are present; a missing/invalid port falls to the debugpy
 * default 5678. localRoot/remoteRoot (DBG-002) are accepted only as a non-empty
 * pair — mappings need both sides; half a config is never guessed and stays omitted.
 */
export function readRemoteTargets(): RemoteDebugTarget[] {
  const config = vscode.workspace.getConfiguration('kbengine');
  const raw = config.get<Array<{ name?: string; host?: string; port?: number; localRoot?: unknown; remoteRoot?: unknown }>>(
    'debug.remoteTargets',
    []
  );
  const targets: RemoteDebugTarget[] = [];
  for (const item of raw ?? []) {
    // Hand-written arrays in settings inevitably pick up null/non-object entries: drop whole bad entries first, then validate key by key
    if (item === null || typeof item !== 'object') {
      continue;
    }
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const host = typeof item.host === 'string' ? item.host.trim() : '';
    if (name.length === 0 || host.length === 0) {
      continue;
    }
    const port = typeof item.port === 'number' && item.port > 0 ? item.port : DEFAULT_DEBUGPY_PORT;
    const localRoot = typeof item.localRoot === 'string' ? item.localRoot.trim() : '';
    const remoteRoot = typeof item.remoteRoot === 'string' ? item.remoteRoot.trim() : '';
    const target: RemoteDebugTarget = { name, host, port };
    if (localRoot.length > 0 && remoteRoot.length > 0) {
      target.localRoot = localRoot;
      target.remoteRoot = remoteRoot;
    }
    targets.push(target);
  }
  return targets;
}

/** pathMappings for a remote target (DBG-002): exists only as a pair; half-configured/unconfigured returns undefined */
export function remoteTargetPathMappings(
  target: Pick<RemoteDebugTarget, 'localRoot' | 'remoteRoot'>
): Array<{ localRoot: string; remoteRoot: string }> | undefined {
  if (target.localRoot === undefined || target.remoteRoot === undefined) {
    return undefined;
  }
  return [{ localRoot: target.localRoot, remoteRoot: target.remoteRoot }];
}

/**
 * The port-mode attach entry name (one source of truth shared by generation,
 * idempotent merging and the status guidance). The name embeds `debugpy <port>`,
 * so a changed port yields a new entry name and no stale same-named entry
 * pointing at the old port survives.
 */
export function portLaunchEntryName(componentName: string, port: number): string {
  return `KBEngine: Python attach to ${componentName} (debugpy ${port})`;
}

/**
 * KR-AUD-42: the hidden management marker on entries this extension generated.
 * updateLaunchJson cleanup keys on the marker only, no longer on the "KBEngine:"
 * name prefix — the prefix is user-visible copy, and a hand-written entry with the
 * same prefix would be wrongly deleted. The generation face stamps the marker
 * uniformly; cleanup reclaims only its own output.
 */
export const KBENGINE_LAUNCH_GENERATED_KEY = '_kbengineGenerated';

/** Whether this entry was generated by this extension (carries the hidden management marker); user entries and unnamed entries never count */
export function isKbengineGeneratedEntry(item: unknown): boolean {
  return (
    item !== null &&
    typeof item === 'object' &&
    (item as Record<string, unknown>)[KBENGINE_LAUNCH_GENERATED_KEY] === true
  );
}

/** Stamp the hidden management marker onto a generated entry (idempotent; no other field is touched) */
export function withGeneratedMarker<T extends Record<string, unknown>>(entry: T): T {
  return { ...entry, [KBENGINE_LAUNCH_GENERATED_KEY]: true };
}

/**
 * The port-mode connect entry body (the type/request/connect trio is the minimal
 * surface a debugpy attach needs for breakpoints; type uses the debugpy adapter,
 * same as every other generated entry in this repo).
 */
export function buildPortLaunchEntry(
  componentName: string,
  host: string,
  port: number,
  pathMappings: Array<{ localRoot: string; remoteRoot: string }> | undefined,
  debuggerType: string
): Record<string, unknown> {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
  return withGeneratedMarker({
    name: portLaunchEntryName(componentName, port),
    type: debuggerType,
    request: 'attach',
    connect: { host, port },
    justMyCode: false,
    pathMappings: pathMappings || [{ localRoot: workspaceFolder, remoteRoot: workspaceFolder }],
    presentation: { group: 'KBEngine', order: 3 }
  });
}

/**
 * Reclaiming same-component "old port" generated entries: once the port changed, no
 * entry pointing at the dead port should linger in the F5 dropdown. Only the exact
 * name shape this extension generates, `KBEngine: Python attach to <component>
 * (debugpy <port>)`, qualifies (stale means both the component name and the current
 * port fail to match) — user entries, PID entries, named-instance entries
 * (`component#instance`) and remote entries are never touched.
 */
export function dropSupersededPortEntries(
  configurations: unknown[],
  componentName: string,
  port: number
): { configurations: unknown[]; removed: number } {
  const list = Array.isArray(configurations) ? configurations : [];
  const keepName = portLaunchEntryName(componentName, port);
  const prefix = `KBEngine: Python attach to ${componentName} (debugpy `;
  let removed = 0;
  const kept = list.filter(item => {
    const name =
      item !== null && typeof item === 'object' ? (item as { name?: unknown }).name : undefined;
    if (typeof name !== 'string' || name === keepName || !name.startsWith(prefix)) {
      return true;
    }
    // What remains must be `<digits>)` to count as the same component's port entry (named instances and hand-written same-prefix entries are never wrongly deleted)
    if (!/^\d+\)$/.test(name.slice(prefix.length))) {
      return true;
    }
    removed += 1;
    return false;
  });
  return { configurations: kept, removed };
}

/**
 * Idempotent merge of launch.json entries (the merge contract for dynamic writes;
 * user configuration is never damaged):
 * - no same-named entry -> append after the user entries;
 * - a same-named entry exists -> overwrite only the managed fields (type/request/
 *   connect; port/host changes must follow), keep every other field (presentation,
 *   pathMappings, anything the user edited) as-is, keep the position; when already
 *   in place changed=false (repeated calls write nothing);
 * - non-KBEngine entries and unnamed entries are never touched.
 */
export function mergePortLaunchEntry(
  configurations: unknown[],
  entry: Record<string, unknown>
): { configurations: unknown[]; changed: boolean } {
  const list = Array.isArray(configurations) ? configurations : [];
  const name = typeof entry.name === 'string' ? entry.name : '';
  const index = list.findIndex(
    item => item !== null && typeof item === 'object' && (item as { name?: unknown }).name === name
  );
  if (index < 0) {
    return { configurations: [...list, entry], changed: true };
  }
  const current = list[index] as Record<string, unknown>;
  const next: Record<string, unknown> = { ...current };
  next.type = entry.type;
  next.request = entry.request;
  // Merge connect rather than replace it: fields the user hand-added inside connect (if any) are kept too
  next.connect = {
    ...(current.connect !== null && typeof current.connect === 'object' ? current.connect : {}),
    ...(entry.connect !== null && typeof entry.connect === 'object' ? entry.connect : {})
  };
  if (current.pathMappings === undefined && entry.pathMappings !== undefined) {
    next.pathMappings = entry.pathMappings;
  }
  if (current.justMyCode === undefined && entry.justMyCode !== undefined) {
    next.justMyCode = entry.justMyCode;
  }
  const changed = JSON.stringify(current) !== JSON.stringify(next);
  if (!changed) {
    return { configurations: list, changed: false };
  }
  const configurations2 = [...list];
  configurations2[index] = next;
  return { configurations: configurations2, changed };
}

/**
 * IDE-AUD-002: a unique identity per attach attempt. Monotonically increasing
 * in-process, so concurrent same-named attaches (same component/port or same
 * process name) stay distinguishable — session tracking no longer matches on the
 * configuration name alone (two same-named attaches would capture each other's
 * sessions; cancelling one would wrongly stop the other).
 */
let attachAttemptSeq = 0;
export function nextAttachAttemptId(): string {
  attachAttemptSeq += 1;
  return `kode-attach-${attachAttemptSeq}`;
}
