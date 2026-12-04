/**
 * File change meta info (plan B): the watcher merger only delivers the path and the on-disk version token
 * (`SharedFileEvent.version`, see src/sharedFileEvents.ts); this module lazily resolves the remaining fields
 * by identity+version — on a cache hit the same version is read once; only a version change or a cache miss
 * (eviction / retry after failure / path or scriptRoot change) re-reads, and delete events never read.
 *
 * Conventions (the implementation must align item by item with the assertion face of tests/fileChangeMeta.test.ts):
 * - Field face: fsPath/identity/kind/fileName/ext/module/package/process*
 *   /sha256/size/mtimeMs/version/reason; path-resolvable fields are always given, fields whose read/stat
 *   failed are honestly defaulted with a reason, and it **never throws** (consumers often do not await).
 * - Same-convention module names: module/package are Python concepts and are resolved **only for .py
 *   (case-insensitive, same origin as resolveModuleDualName)**; for non-py (e.g. cell/Avatar.json)
 *   both fields are always defaulted and never leak out; within py it reuses hotReloadTempEdit.resolveModuleDualName
 *   (book §19.1 dual-name rule); outside the script root / __init__ / single-level scripts are always defaulted, never invented.
 * - hash: node:crypto createHash('sha256'), the same primitive as hotReloadDefHash/hotReload's
 *   sentDigest (no invented hash, no algorithm swap).
 * - Version key: if the event carries a version, zero stats (size/mtime are decoded from the token); only
 *   otherwise this module stats once and uses `${mtimeMs}:${size}` as the key (a delete event has no content
 *   to check, so no stat and no read).
 * - hash is a **content snapshot at read time**: when the event carries a version the read happens after
 *   delivery, so a concurrent write in between may leave sha256 matching content newer than the version — to
 *   hold the "version present means zero stat" contract, this module does **not** stat again for the check and
 *   writes this boundary honestly into the field contract (docs/design/file-change-meta.md §3): when the cache
 *   entry exists and the full cache key matches, content changes under the same token do not trigger a re-read
 *   (invisible); on a cache miss (e.g. eviction, retry after failure, or a path/scriptRoot change) non-delete
 *   events may still re-read the file; only a successful read refreshes the snapshot.
 * - Memoization: key = identity + version + path shape (fsPath, scriptRoot); the same key returns the same
 *   object (one derived object kept per kind: switching kind only swaps fields, registers once,
 *   never re-reads; switching back still yields the same object), and path fields do not expire on a script root
 *   hot swap; capacity is LRU-capped (after eviction later non-delete events may re-read). **Failure states are
 *   never cached** (so one EACCES is not pinned to that version).
 * - Process attribution: judged from the path by KBEngine script directory conventions, returning unresolved
 *   when undecidable, **never invented**; see resolveProcessKind's comments and docs/design/file-change-meta.md.
 * Pure logic + injected IO (defaults to the real fs), no vscode dependency.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { resolveModuleDualName } from './hotReloadTempEdit';
import { normalizeFileIdentity } from './pathIdentity';
import type { SharedFileEvent, SharedFileEventKind } from './sharedFileEvents';

/** Process attribution verdict: KBEngine component process / shared / multi-section conflict (candidates side by side, never picking one as a guess) */
export type FileChangeProcessKind =
  | 'baseapp'
  | 'cellapp'
  | 'loginapp'
  | 'interfaces'
  | 'logger'
  | 'shared'
  | 'ambiguous';

/** Attribution source: path = resolved from the script-root-relative path; unresolved = undecidable (never invented) */
export type FileChangeProcessSource = 'path' | 'unresolved';

/** One path's info bundle (built lazily; a blank slot = that fact was unobtainable, never an empty-string placeholder) */
export interface FileChangeMeta {
  /** Event path as-is (consumers use it under their own key rules) */
  readonly fsPath: string;
  /** Normalized identity key (same conventions as the merger, normalizeFileIdentity) */
  readonly identity: string;
  readonly kind: SharedFileEventKind;
  /** File short name (basename): Avatar.py */
  readonly fileName: string;
  /** Extension with dot: .py; empty string when there is none */
  readonly ext: string;
  /** Script-root-relative full module name (cell.Avatar); resolved only for .py (case-insensitive), always defaulted otherwise */
  readonly module?: string;
  /** First segment of the module name (cell); lives and dies with module */
  readonly package?: string;
  /** Process attribution verdict; defaulted when undecidable (paired with processSource='unresolved') */
  readonly processKind?: FileChangeProcessKind;
  /** Attribution source: path / unresolved */
  readonly processSource: FileChangeProcessSource;
  /** Attribution explanation (given for shared, conflict, and undecidable; always defaulted for a single process) */
  readonly processReason?: string;
  /** Candidates on a multi-process-section conflict (deduped in path order of appearance); defaulted otherwise */
  readonly processCandidates?: readonly string[];
  /** Content sha256 hex (64 chars); defaulted on delete or read failure */
  readonly sha256?: string;
  /** Byte count; from the version token or stat; defaulted when neither is available */
  readonly size?: number;
  /** File modification time (ms); same source as size */
  readonly mtimeMs?: number;
  /** On-disk version token (`${mtimeMs}:${size}`); defaulted when the event carries none and stat fails */
  readonly version?: string;
  /** Why some fields are unobtainable (joined stat/read failures); always defaulted on a full resolution */
  readonly reason?: string;
}

/** Injected IO and root path accessors (scriptRoot/assetsRoot fetched each time; config can hot swap) */
export interface FileChangeMetaDeps {
  /** Script resource root (the resolution starting point for module name and process attribution) */
  readonly scriptRoot: () => string;
  /** Asset root (fallback `<assetsRoot>/scripts` when scriptRoot is empty) */
  readonly assetsRoot: () => string;
  /** Read file content (defaults to real fs.promises.readFile); returns a Buffer for sha256 */
  readonly readFile?: (file: string) => Promise<Buffer>;
  /** stat (defaults to real fs.promises.stat); only the mtimeMs/size two fields are used */
  readonly stat?: (file: string) => Promise<{ mtimeMs: number; size: number }>;
}

export interface FileChangeMetaResolver {
  /** Event path resolution (same implementation and cache as metaForPath; consumers need not await) */
  metaFor(event: SharedFileEvent): Promise<FileChangeMeta>;
  /** Manual path resolution (the same face when the watcher is off or there are no events) */
  metaForPath(fsPath: string): Promise<FileChangeMeta>;
}

/** Script-root top-level/nested process dirs → component process (KBEngine directory conventions) */
const PROCESS_DIRS: Readonly<Record<string, FileChangeProcessKind>> = Object.freeze({
  base: 'baseapp',
  cell: 'cellapp',
  login: 'loginapp',
  interfaces: 'interfaces',
  logger: 'logger'
});

/** Shared script dirs (never pinning a single process) */
const SHARED_DIRS: ReadonlySet<string> = new Set(['common', 'user']);

const toPosix = (value: string): string => value.replace(/\\/g, '/');

const trimTrailingSlashes = (value: string): string => value.replace(/\/+$/, '');

/** Error → readable reason (message only, type info not swallowed) */
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Version token (`${mtimeMs}:${size}`) parsing. A token with the wrong shape (e.g. 'v1' in tests)
 * → both fields defaulted, **no fallback stat** (an event already carrying a version counts as zero stat on the resolution side).
 */
const parseVersionToken = (token: string): { size?: number; mtimeMs?: number } => {
  // mtimeMs may carry decimals (fs.stat's fractional milliseconds); token shape = `<mtimeMs>:<size>`
  const match = /^(\d+(?:\.\d+)?):(\d+)$/.exec(token);
  if (!match) {
    return {};
  }
  return { mtimeMs: Number(match[1]), size: Number(match[2]) };
};

/**
 * Process attribution (by KBEngine script directory conventions; undecidable is never invented):
 * - must lie inside the script root (non-script areas of the asset root such as res/ are always unresolved);
 * - scan the script-root-relative dir segment by segment: `base/cell/login/logger` count as process sections
 *   at any depth, while `interfaces` counts as a process section only at the **top-level directory** (a
 *   nested base/interfaces/ is the outer process's interface package, belonging to the outer process, not conflicting with it);
 * - 0 hits: common/user in the dir → shared (with a reason, never pinning a single process);
 *   otherwise unresolved (reason='unresolved');
 * - ≥2 hits of distinct process sections (an abnormal layout like base/cell) → ambiguous + a candidate array,
 *   deduped in path order of appearance, **never picking one as a guess**;
 * - 1 hit → that process, source='path' (attribution reason always defaulted).
 */
const resolveProcessKind = (
  scriptRoot: string,
  fsPath: string
): Pick<FileChangeMeta, 'processKind' | 'processSource' | 'processReason' | 'processCandidates'> => {
  // Root and file go through the same identity key (normalizeFileIdentity): slash/dot-segment normalization + Windows
  // drive letter and UNC lowercasing — without normalizing the root, `C:\Proj\Scripts` would fail to match
  // `c:/proj/scripts/...` and produce a false unresolved. The `/` root is special-cased (after normalization only one slash remains,
  // and trim would eat it into an empty string).
  const identityRoot = normalizeFileIdentity(scriptRoot);
  const root = trimTrailingSlashes(identityRoot) || (identityRoot === '/' ? '/' : '');
  const identity = normalizeFileIdentity(fsPath);
  const insideRoot =
    root === '/'
      ? identity.startsWith('/')
      : root.length > 0 && (identity === root || identity.startsWith(`${root}/`));
  if (!insideRoot) {
    return { processSource: 'unresolved', processReason: 'unresolved' };
  }
  const relative = root === '/' ? identity.slice(1) : identity.slice(root.length + 1);
  const segments = relative.split('/').filter(segment => segment.length > 0);
  // Attribution needs at least "one directory + file name"; a single-level file in the script root is undecidable
  if (segments.length < 2) {
    return { processSource: 'unresolved', processReason: 'unresolved' };
  }
  const directories = segments.slice(0, -1);
  if (directories.some(segment => segment === '.' || segment === '..')) {
    return { processSource: 'unresolved', processReason: 'unresolved' };
  }
  const markers: FileChangeProcessKind[] = [];
  directories.forEach((directory, index) => {
    if (directory === 'interfaces') {
      if (index === 0) {
        markers.push('interfaces');
      }
      return;
    }
    const kind = PROCESS_DIRS[directory];
    if (kind) {
      markers.push(kind);
    }
  });
  if (markers.length === 0) {
    if (directories.some(directory => SHARED_DIRS.has(directory))) {
      return {
        processKind: 'shared',
        processSource: 'path',
        processReason: '共享脚本(common/user):不指认单一进程'
      };
    }
    return { processSource: 'unresolved', processReason: 'unresolved' };
  }
  const candidates = [...new Set(markers)];
  if (candidates.length > 1) {
    return {
      processKind: 'ambiguous',
      processSource: 'path',
      processCandidates: candidates,
      processReason: `多个进程段冲突:${candidates.join('|')}`
    };
  }
  return { processKind: candidates[0], processSource: 'path' };
};

/**
 * Single-line formatting (one shared shape for hot-reload audit and index logs):
 * `Avatar.py kind=change ext=.py module=cell.Avatar package=cell process=cellapp
 *  sha256=abcd1234ef0… version=1700000000000:19 [reason=…]`
 * An undecidable process is written out explicitly as unresolved; the hash shows only the first 12 chars + an
 * ellipsis; reason appears only when there was a failure (success lines carry no reason=).
 */
export function formatFileChangeMeta(meta: FileChangeMeta): string {
  const parts: string[] = [
    meta.fileName,
    `kind=${meta.kind}`,
    `ext=${meta.ext}`,
    `module=${meta.module ?? '-'}`,
    `package=${meta.package ?? '-'}`,
    `process=${meta.processKind ?? 'unresolved'}`
  ];
  if (meta.processKind === 'ambiguous' && meta.processCandidates) {
    parts.push(`candidates=${meta.processCandidates.join('|')}`);
  }
  parts.push(`sha256=${meta.sha256 ? `${meta.sha256.slice(0, 12)}…` : '-'}`);
  parts.push(`version=${meta.version ?? '-'}`);
  // Failure reason and attribution explanation are rendered as separate tokens: a success line never carries reason= (assertion face)
  if (meta.reason !== undefined) {
    parts.push(`reason=${meta.reason}`);
  } else if (meta.processReason !== undefined) {
    parts.push(`note=${meta.processReason}`);
  }
  return parts.join(' ');
}

/**
 * Build a resolver: one identity+version cache per instance (instances never cross wires; the tests prove
 * "not a shared singleton" by having two instances compute it independently). All IO and root paths go through deps.
 */
export function createFileChangeMetaResolver(deps: FileChangeMetaDeps): FileChangeMetaResolver {
  const readFile =
    deps.readFile ?? ((file: string): Promise<Buffer> => fs.promises.readFile(file));
  const stat =
    deps.stat ??
    (async (file: string): Promise<{ mtimeMs: number; size: number }> => {
      const stats = await fs.promises.stat(file);
      return { mtimeMs: stats.mtimeMs, size: stats.size };
    });
  /** scriptRoot accessor: config first; when empty fall back to the asset root convention `<assets>/scripts` */
  const effectiveScriptRoot = (): string => {
    const configured = (deps.scriptRoot() ?? '').trim();
    if (configured.length > 0) {
      return configured;
    }
    const assets = trimTrailingSlashes(toPosix((deps.assetsRoot() ?? '').trim()));
    return assets.length > 0 ? `${assets}/scripts` : '';
  };

  // Cache: key → {first-computed promise, per-kind reused derived object} (the promise is stored, so a concurrent first
  // computation still reads only once). Derived objects are kept per kind: the same key and kind always return the same object (across kinds only the
  // kind fields swap, no re-read, and after one switch switching back still yields the same object).
  // Capacity cap (LRU): every save in a long session is a new version key; without a cap it would grow unbounded.
  const CACHE_LIMIT = 512;
  interface CacheEntry {
    readonly resolved: Promise<FileChangeMeta>;
    readonly variants: Map<SharedFileEventKind, FileChangeMeta>;
  }
  const cache = new Map<string, CacheEntry>();

  const reinsert = (key: string, value: CacheEntry): void => {
    cache.delete(key);
    cache.set(key, value);
  };

  /** Insert the key and evict the least recently used by LRU (in-flight and completed alike; eviction only affects later hits) */
  const remember = (key: string, value: CacheEntry): void => {
    reinsert(key, value);
    while (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      cache.delete(oldest);
    }
  };

  /** Remove only our own failed record: the key may have been overwritten by a later request, so the new one must not be deleted along with it */
  const dropIfCurrent = (key: string, value: CacheEntry): void => {
    if (cache.get(key) === value) {
      cache.delete(key);
    }
  };

  /**
   * Get the derived object by kind: the first computed object registers under its own kind; other kinds get one frozen copy
   * then registered -- the same key and kind return the same object every later call (toBe contract); copying does not re-read disk.
   */
  const variantOf = (entry: CacheEntry, kind: SharedFileEventKind): Promise<FileChangeMeta> =>
    entry.resolved.then(meta => {
      const existing = entry.variants.get(kind);
      if (existing) {
        return existing;
      }
      const derived = meta.kind === kind ? meta : Object.freeze({ ...meta, kind });
      entry.variants.set(kind, derived);
      return derived;
    });

  const metaFor = async (event: SharedFileEvent): Promise<FileChangeMeta> => {
    const fsPath = event.fsPath;
    const identity = event.identity ?? normalizeFileIdentity(fsPath);
    const scriptRoot = effectiveScriptRoot();
    const isDelete = event.kind === 'delete';

    // 1) Version key: event carries version -> no stat (size/mtime decoded from the token);
    //    delete -> no stat, no read (no content to verify); otherwise -> one stat to get the key.
    //    stat failure records reason only: no throw, no cache entry (failure is not pinned to that key).
    let version = event.version;
    let size: number | undefined;
    let mtimeMs: number | undefined;
    let statReason: string | undefined;
    if (version !== undefined) {
      const parsed = parseVersionToken(version);
      size = parsed.size;
      mtimeMs = parsed.mtimeMs;
    } else if (!isDelete) {
      try {
        const stats = await stat(fsPath);
        version = `${stats.mtimeMs}:${stats.size}`;
        size = stats.size;
        mtimeMs = stats.mtimeMs;
      } catch (error) {
        statReason = messageOf(error);
      }
    }

    const build = (): Promise<FileChangeMeta> => {
      const posixPath = toPosix(fsPath);
      const fileName = posixPath.slice(posixPath.lastIndexOf('/') + 1);
      // module/package are Python concepts: only .py (repo-wide case-insensitive, same as
      // resolveModuleDualName) is parsed; non-py (e.g. cell/Avatar.json) leaves both fields
      // always unset -- this module guards that boundary itself, not relying on the dual-name resolver's internal rejection.
      const isPythonSource = fileName.toLowerCase().endsWith('.py');
      const dual = isPythonSource
        ? resolveModuleDualName(fsPath, scriptRoot)
        : ({ unsupported: `非 .py 文件不解析模块名: ${posixPath}` } as const);
      const moduleName = 'fullModule' in dual ? dual.fullModule : undefined;
      const processVerdict = resolveProcessKind(scriptRoot, fsPath);
      const compute = async (): Promise<FileChangeMeta> => {
        const reasons: string[] = statReason !== undefined ? [statReason] : [];
        let sha256: string | undefined;
        if (!isDelete) {
          // delete has no content to read: omitting sha256 is not a failure (only a read failure goes into reasons)
          try {
            const content = await readFile(fsPath);
            sha256 = createHash('sha256').update(content).digest('hex');
          } catch (error) {
            reasons.push(messageOf(error));
          }
        }
        return Object.freeze({
          fsPath,
          identity,
          kind: event.kind,
          fileName,
          ext: path.posix.extname(fileName),
          module: moduleName,
          // top-level module (no '.') has no package name: after stripping the process role dir from cell/Avatar.py the module name
          // is Avatar, and split('.')[0] would treat the module name itself as the package (wrong).
          package:
            moduleName !== undefined && moduleName.includes('.')
              ? moduleName.split('.')[0]
              : undefined,
          ...processVerdict,
          sha256,
          size,
          mtimeMs,
          version,
          reason: reasons.length > 0 ? reasons.join('; ') : undefined
        });
      };
      return compute();
    };

    // 2) Memoization: even concurrent first computations read once. Key = identity + version + path shape
    //    (fsPath, scriptRoot) -- content is deduped by version while path fields
    //    (module/package/process) do not go stale on a hot script-root config switch or alias paths:
    //    changing root/spelling recomputes (rare event, one re-read is acceptable); same root and version is still the same object.
    const isCacheable = version !== undefined && !isDelete;
    if (!isCacheable) {
      return build();
    }
    const key = `${identity}|${version}|${fsPath}|${scriptRoot}`;
    const cached = cache.get(key);
    if (cached) {
      reinsert(key, cached); // LRU: move hits to the tail
      return variantOf(cached, event.kind);
    }
    const entry: CacheEntry = { resolved: build(), variants: new Map() };
    remember(key, entry);
    void entry.resolved.then(
      meta => {
        if (meta.reason !== undefined) {
          dropIfCurrent(key, entry); // Failure states are not cached: a later non-delete event may read again
        }
      },
      () => dropIfCurrent(key, entry)
    );
    return variantOf(entry, event.kind);
  };

  return {
    metaFor,
    metaForPath(fsPath: string): Promise<FileChangeMeta> {
      return metaFor({ fsPath, identity: normalizeFileIdentity(fsPath), kind: 'change' });
    }
  };
}
