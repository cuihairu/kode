/**
 * Rust resident-occurrence channel for the Find References (Read/Write)
 * command (RUST-RW-REFS-001 steps ②/③). The TS lexical scan
 * (scanRwLexicalOccurrences) walks the whole workspace per query; this bridge
 * replaces that walk with:
 * - a resident index on kode-server (`$/kode/rwReferences/sync`): TS pushes
 *   only files whose stat identity changed (identity = mtime+size, no content
 *   hash; the server skips unchanged versions without a reparse), one batched
 *   call with a server-side parse budget per call;
 * - a bounded name lookup (`$/kode/rwReferences`, O(log n + limit)) whose
 *   sites arrive already classified (AST truth, mirrors the TS lexical
 *   classifier on the classes it is built for).
 *
 * Semantics: this is still the name-level completeness net, not provider
 * truth — sites are merged as approximate (same '~ ' presentation as the
 * lexical scan). Any failure (no gate / RPC error / cancelled) returns null
 * and the command falls back to the TS lexical scan unchanged. Session state
 * (the version cache) lives at module scope, keyed by absolute path, so
 * consecutive queries in one session sync only what changed.
 */

import { dedupeRwSites, type RwCancellationTokenLike, type RwSite } from './rwReferencesCore';
import { boundRwCode } from './rwReferencesCore';

/** One Rust occurrence on the wire (line is 0-based; kinds are string forms). */
export interface RwRustOccurrence {
  file: string;
  line: number;
  character: number;
  symbol: string;
  kinds: Array<'read' | 'write' | 'delete' | 'other'>;
  dual: boolean;
}

export interface RwRustLookupResult {
  occurrences: RwRustOccurrence[];
  total: number;
  truncated: boolean;
  fileCount: number;
  occurrenceCount: number;
}

export interface RwRustSyncResult {
  accepted: number;
  parsed: number;
  skippedUnchanged: number;
  removed: number;
  remaining: boolean;
  fileCount: number;
  occurrenceCount: number;
  budgetMs: number;
}

export type RwRustCall<T> =
  | { status: 'ok'; result: T }
  | { status: 'no-gate' }
  | { status: 'error'; reason: string };

/** Top-level request face (the kode-core gate's runInRustTopLevel). */
export type RwRustRequestFace = <T = unknown>(
  method: string,
  params?: unknown,
  opts?: { timeoutMs?: number }
) => Promise<{ ok: true; result: T } | { ok: false; reason: string }>;

/**
 * Workspace seam, mirroring the lexical scan seam's shape so the composition
 * root wires both from the same fs handles. `statVersion` is the change
 * signal: null means stat failed (fall back to a full read+sync for that
 * file rather than trusting a stale cache entry).
 */
export interface RwRustNetDeps {
  workspaceRoot(): string;
  listDir(path: string): readonly { name: string; isDir: boolean }[];
  readFile(path: string): string;
  statVersion?(path: string): string | null;
  managedDirName?(): string;
  requestTopLevel: RwRustRequestFace;
}

export interface RwRustNetResult {
  sites: RwSite[];
  /** True when the reply was cut by the lookup cap (honest face). */
  truncated: boolean;
  /**
   * True when a directory listing failed during the walk — the net provably
   * has holes (same honest face as the lexical scan's `incomplete`).
   */
  incomplete: boolean;
}

const EXCLUDED_DIR_NAMES = new Set([
  '__pycache__',
  '.git',
  '.vscode',
  '.svn',
  'node_modules',
  '.venv',
  'venv'
]);

/** Files per sync call — the server's own cap (must match, TS batches below it). */
const FILES_PER_SYNC_BATCH = 512;
/** Sync parse is budgeted server-side (default 50ms/call); the transport
 * backstop only guards a wedged server. */
const SYNC_TIMEOUT_MS = 30_000;
/** Lookup cap sent to the server (bounded; truncated is reported honestly). */
const LOOKUP_LIMIT = 20_000;

/** Session version cache: absolute path -> the version last synced. */
const syncedVersions = new Map<string, string>();

/** Test hook: drop the session cache (module state must not leak across tests). */
export function resetRwRustSessionCache(): void {
  syncedVersions.clear();
}

interface WalkedFile {
  path: string;
  version: string;
}

/** Enumerate workspace .py files (same exclusion rules as the lexical scan). */
function walkWorkspacePyFiles(deps: RwRustNetDeps): { files: WalkedFile[]; incomplete: boolean } {
  const files: WalkedFile[] = [];
  let incomplete = false;
  const managed = deps.managedDirName?.() ?? '.kbengine';
  const walk = (absDir: string): void => {
    let entries: readonly { name: string; isDir: boolean }[];
    try {
      entries = deps.listDir(absDir);
    } catch {
      incomplete = true;
      return;
    }
    for (const entry of entries) {
      const abs = `${absDir}/${entry.name}`;
      if (entry.isDir) {
        if (entry.name === managed || EXCLUDED_DIR_NAMES.has(entry.name)) {
          continue;
        }
        walk(abs);
        continue;
      }
      if (!entry.name.endsWith('.py')) {
        continue;
      }
      const version = deps.statVersion ? deps.statVersion(abs) : null;
      files.push({ path: abs, version: version ?? '' });
    }
  };
  walk(deps.workspaceRoot());
  return { files, incomplete };
}

/**
 * Push the changed files (and removals) to the resident index. Files whose
 * stat identity matches the session cache are skipped without a read; a stat
 * failure (version '') forces a full read so staleness never hides a change.
 * Batches at FILES_PER_SYNC_BATCH and honors the server's honest `remaining`
 * cursor (budget expiry mid-batch — the accepted prefix commits, the tail
 * re-queues; the server always completes removals before budgeting).
 */
async function syncWorkspace(
  deps: RwRustNetDeps,
  walked: WalkedFile[],
  token: RwCancellationTokenLike | undefined
): Promise<boolean> {
  const seen = new Set<string>();
  const pending: Array<{ path: string; version: string; text: string }> = [];
  for (const file of walked) {
    seen.add(file.path);
    const cached = syncedVersions.get(file.path);
    if (cached !== undefined && file.version !== '' && cached === file.version) {
      continue;
    }
    let text: string;
    try {
      text = deps.readFile(file.path);
    } catch {
      // Unreadable since the walk: drop any stale cache entry so the next
      // query re-reads it instead of trusting an outdated identity.
      syncedVersions.delete(file.path);
      continue;
    }
    if (file.version === '') {
      // No stat identity available: key the cache by content length as a
      // weak identity so at least identical re-reads are skipped.
      const weak = `len:${text.length}`;
      if (cached !== undefined && cached === weak) {
        continue;
      }
      pending.push({ path: file.path, version: weak, text });
      continue;
    }
    pending.push({ path: file.path, version: file.version, text });
  }
  const removed = [...syncedVersions.keys()].filter(path => !seen.has(path));
  for (const path of removed) {
    syncedVersions.delete(path);
  }

  const request = deps.requestTopLevel;
  const queue = [...pending];
  while (queue.length > 0 || removed.length > 0) {
    if (token?.isCancellationRequested) {
      return false;
    }
    const files = queue.splice(0, FILES_PER_SYNC_BATCH);
    const removedBatch = removed.splice(0, FILES_PER_SYNC_BATCH);
    const call = await request<RwRustSyncResult>(
      '$/kode/rwReferences/sync',
      { files, removed: removedBatch },
      { timeoutMs: SYNC_TIMEOUT_MS }
    );
    if (!call.ok) {
      return false;
    }
    // Commit the accepted prefix regardless (the server parsed/skipped those
    // files); on budget expiry re-queue the unprocessed tail.
    const accepted = call.result.remaining
      ? Math.max(1, Math.min(call.result.accepted, files.length))
      : files.length;
    for (const file of files.slice(0, accepted)) {
      syncedVersions.set(file.path, file.version);
    }
    if (call.result.remaining) {
      queue.unshift(...files.slice(accepted));
    }
  }
  return true;
}

function isCancelled(token: RwCancellationTokenLike | undefined): boolean {
  return token?.isCancellationRequested === true;
}

/**
 * Sync (only what changed) then look up `symbol`. Returns null on any failure
 * — the command then takes the TS lexical scan path unchanged.
 */
export async function collectRwRustNetSites(
  symbol: string,
  deps: RwRustNetDeps,
  token?: RwCancellationTokenLike
): Promise<RwRustNetResult | null> {
  if (deps.workspaceRoot() === '' || isCancelled(token)) {
    return null;
  }
  const walked = walkWorkspacePyFiles(deps);
  if (walked.files.length > 0 || walked.incomplete) {
    const synced = await syncWorkspace(deps, walked.files, token);
    if (!synced || isCancelled(token)) {
      return null;
    }
  }
  const call = await deps.requestTopLevel< RwRustLookupResult>('$/kode/rwReferences', {
    symbol,
    limit: LOOKUP_LIMIT
  });
  if (!call.ok || isCancelled(token)) {
    return null;
  }
  const sites: RwSite[] = call.result.occurrences.map(occurrence => {
    const site: RwSite = {
      file: occurrence.file,
      line: occurrence.line,
      character: occurrence.character,
      code: '',
      kinds: occurrence.kinds,
      dual: occurrence.dual,
      approximate: true
    };
    return site;
  });
  // Display excerpts: only the hit files are read (warm shared cache), never
  // the whole workspace — that read-everything cost is what this channel
  // removes.
  const lineCache = new Map<string, string[]>();
  for (const site of sites) {
    let lines = lineCache.get(site.file);
    if (!lines) {
      try {
        lines = deps.readFile(site.file).split(/\r?\n/);
      } catch {
        lines = [];
      }
      lineCache.set(site.file, lines);
    }
    site.code = boundRwCode(lines[site.line] ?? '');
  }
  return { sites: dedupeRwSites(sites), truncated: call.result.truncated, incomplete: walked.incomplete };
}
