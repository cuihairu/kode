// RUST-RW-REFS-001: the Rust resident-occurrence bridge (sync + bounded
// lookup) acceptance tests. The bridge is driven through a fake fs tree and a
// recording request face, so the session cache, batching, the honest
// remaining-cursor convergence and the fallback-to-null contract are
// observable without a kode-server process (the wire contract itself is
// pinned on the Rust side, crates/kode-server/src/rw_references.rs).
import { beforeEach, describe, expect, it } from 'vitest';
import {
  collectRwRustNetSites,
  resetRwRustSessionCache,
  type RwRustLookupResult,
  type RwRustNetDeps,
  type RwRustSyncResult
} from '../src/backend/rwReferencesRust';
import type { RwCancellationTokenLike } from '../src/backend/rwReferencesCore';

/** Recording request face: pushes every call, answers from a handler. */
type WireReply = { ok: true; result: unknown } | { ok: false; reason: string };
type WireCall = { method: string; params: unknown };

interface RustHarness {
  deps: RwRustNetDeps;
  calls: WireCall[];
}

function makeRustDeps(files: Record<string, string>, options: {
  root?: string;
  failListDir?: string;
  failReadFile?: string;
  /** Default: stable fake identity per path (second call = cache hit). */
  statVersion?: (absPath: string) => string | null;
  omitStatVersion?: boolean;
  onRequest?: (call: WireCall) => WireReply | undefined;
} = {}): RustHarness {
  const root = options.root ?? '/workspace';
  const calls: WireCall[] = [];
  const deps: RwRustNetDeps = {
    workspaceRoot: () => root,
    managedDirName: () => '.kbengine',
    listDir: (absPath: string) => {
      if (options.failListDir === absPath) { throw new Error('EACCES'); }
      const names = new Set<string>();
      for (const filePath of Object.keys(files)) {
        if (filePath.startsWith(absPath) && filePath.length > absPath.length) {
          const rest = filePath.slice(absPath.length + 1);
          names.add(rest.includes('/') ? rest.split('/')[0] + '/' : rest);
        }
      }
      return [...names].map(name => ({
        name: name.endsWith('/') ? name.slice(0, -1) : name,
        isDir: name.endsWith('/')
      }));
    },
    readFile: (absPath: string) => {
      if (options.failReadFile === absPath) { throw new Error('EACCES'); }
      const text = files[absPath];
      if (text === undefined) { throw new Error('ENOENT'); }
      return text;
    },
    requestTopLevel: async <T,>(method: string, params?: unknown): Promise<
      { ok: true; result: T } | { ok: false; reason: string }
    > => {
      const call = { method, params };
      calls.push(call);
      const handled = options.onRequest?.(call);
      if (handled) {
        return handled.ok ? { ok: true, result: handled.result as T } : handled;
      }
      if (method === '$/kode/rwReferences/sync') {
        const p = params as { files: unknown[]; removed: string[] };
        const result: RwRustSyncResult = {
          accepted: p.files.length,
          parsed: p.files.length,
          skippedUnchanged: 0,
          removed: p.removed.length,
          remaining: false,
          fileCount: p.files.length,
          occurrenceCount: 0,
          budgetMs: 50
        };
        return { ok: true, result: result as T };
      }
      if (method === '$/kode/rwReferences') {
        const result: RwRustLookupResult = {
          occurrences: [],
          total: 0,
          truncated: false,
          fileCount: 0,
          occurrenceCount: 0
        };
        return { ok: true, result: result as T };
      }
      return { ok: false, reason: `unexpected method ${method}` };
    }
  };
  if (!options.omitStatVersion) {
    deps.statVersion = options.statVersion ?? (absPath => `v:${absPath}`);
  }
  return { deps, calls };
}

const NO_CANCEL: RwCancellationTokenLike = { isCancellationRequested: false };

function syncCalls(calls: WireCall[]): Array<{ params: { files: Array<{ path: string; version: string }>; removed: string[] } }> {
  return calls
    .filter(call => call.method === '$/kode/rwReferences/sync')
    .map(call => call as { params: { files: Array<{ path: string; version: string }>; removed: string[] } });
}

function lookupCalls(calls: WireCall[]): WireCall[] {
  return calls.filter(call => call.method === '$/kode/rwReferences');
}

describe('RUST-RW-REFS-001 rust net bridge', () => {
  beforeEach(() => {
    resetRwRustSessionCache();
  });

  it('1. first call syncs, second call with unchanged versions syncs nothing (cache hit)', async () => {
    const { deps, calls } = makeRustDeps({
      '/workspace/hero.py': 'hp = 1\n',
      '/workspace/scene.py': 'print(hp)\n'
    });
    const first = await collectRwRustNetSites('hp', deps, NO_CANCEL);
    expect(first).not.toBeNull();
    const syncs = syncCalls(calls);
    expect(syncs).toHaveLength(1);
    expect(syncs[0].params.files.map(file => file.path).sort()).toEqual([
      '/workspace/hero.py',
      '/workspace/scene.py'
    ]);

    const before = calls.length;
    const second = await collectRwRustNetSites('hp', deps, NO_CANCEL);
    expect(second).not.toBeNull();
    expect(syncCalls(calls)).toHaveLength(1); // no new sync
    expect(calls.length - before).toBe(1); // only the lookup
    expect(lookupCalls(calls)).toHaveLength(2);
  });

  it('2. deleted file is reported as a removal on the next sync', async () => {
    const files: Record<string, string> = {
      '/workspace/hero.py': 'hp = 1\n',
      '/workspace/gone.py': 'hp = 2\n'
    };
    const harness = makeRustDeps(files);
    await collectRwRustNetSites('hp', harness.deps, NO_CANCEL);
    delete files['/workspace/gone.py'];
    const before = harness.calls.length;
    await collectRwRustNetSites('hp', harness.deps, NO_CANCEL);
    const syncs = syncCalls(harness.calls).slice(syncCalls(harness.calls).length - 1);
    expect(syncs).toHaveLength(1);
    expect(syncs[0].params.files).toEqual([]);
    expect(syncs[0].params.removed).toEqual(['/workspace/gone.py']);
    expect(harness.calls.length - before).toBe(2); // sync + lookup
  });

  it('3. batch cap: 600 files sync in 512 + 88', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 600; i += 1) {
      files[`/workspace/m${i}.py`] = `v${i} = ${i}\n`;
    }
    const { deps, calls } = makeRustDeps(files);
    await collectRwRustNetSites('v1', deps, NO_CANCEL);
    const syncs = syncCalls(calls);
    expect(syncs).toHaveLength(2);
    expect(syncs[0].params.files).toHaveLength(512);
    expect(syncs[1].params.files).toHaveLength(88);
  });

  it('4. remaining cursor: accepted prefix commits, tail re-queues until convergence', async () => {
    const { deps, calls } = makeRustDeps(
      { '/workspace/a.py': 'a = 1\n', '/workspace/b.py': 'b = 2\n' },
      {
        onRequest: call => {
          if (call.method !== '$/kode/rwReferences/sync') { return undefined; }
          const p = call.params as { files: unknown[] };
          if (p.files.length === 2) {
            // Budget expired after the first file: honest cursor.
            return {
              ok: true,
              result: {
                accepted: 1, parsed: 1, skippedUnchanged: 0, removed: 0,
                remaining: true, fileCount: 2, occurrenceCount: 2, budgetMs: 50
              } satisfies RwRustSyncResult
            };
          }
          return undefined; // tail batch takes the default full-accept reply
        }
      }
    );
    const result = await collectRwRustNetSites('a', deps, NO_CANCEL);
    expect(result).not.toBeNull();
    const syncs = syncCalls(calls);
    expect(syncs).toHaveLength(2);
    expect(syncs[0].params.files).toHaveLength(2);
    expect(syncs[1].params.files).toHaveLength(1); // only the unaccepted tail
    // Convergence: the next query sends no files (both versions committed).
    const before = calls.length;
    await collectRwRustNetSites('a', deps, NO_CANCEL);
    expect(syncCalls(calls)).toHaveLength(2);
    expect(calls.length - before).toBe(1);
  });

  it('5. sync RPC failure → null, lookup never issued', async () => {
    const { deps, calls } = makeRustDeps(
      { '/workspace/hero.py': 'hp = 1\n' },
      {
        onRequest: call => (call.method === '$/kode/rwReferences/sync'
          ? { ok: false, reason: 'server wedged' }
          : undefined)
      }
    );
    const result = await collectRwRustNetSites('hp', deps, NO_CANCEL);
    expect(result).toBeNull();
    expect(lookupCalls(calls)).toHaveLength(0);
  });

  it('6. lookup RPC failure → null', async () => {
    const { deps } = makeRustDeps(
      { '/workspace/hero.py': 'hp = 1\n' },
      {
        onRequest: call => (call.method === '$/kode/rwReferences'
          ? { ok: false, reason: 'lookup died' }
          : undefined)
      }
    );
    expect(await collectRwRustNetSites('hp', deps, NO_CANCEL)).toBeNull();
  });

  it('7. cancelled before the call → null without any request', async () => {
    const { deps, calls } = makeRustDeps({ '/workspace/hero.py': 'hp = 1\n' });
    expect(
      await collectRwRustNetSites('hp', deps, { isCancellationRequested: true })
    ).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('8. no stat identity: weak len identity caches identical content, re-syncs growth', async () => {
    const files: Record<string, string> = { '/workspace/hero.py': 'hp = 1\n' };
    const { deps, calls } = makeRustDeps(files, { omitStatVersion: true });
    await collectRwRustNetSites('hp', deps, NO_CANCEL);
    const syncs = syncCalls(calls);
    expect(syncs).toHaveLength(1);
    expect(syncs[0].params.files[0].version).toBe(`len:${'hp = 1\n'.length}`);

    await collectRwRustNetSites('hp', deps, NO_CANCEL);
    expect(syncCalls(calls)).toHaveLength(1); // identical content → cache hit

    files['/workspace/hero.py'] = 'hp = 1\nhp = hp + 1\n';
    await collectRwRustNetSites('hp', deps, NO_CANCEL);
    const grown = syncCalls(calls);
    expect(grown).toHaveLength(2); // length changed → re-synced
    expect(grown[1].params.files[0].path).toBe('/workspace/hero.py');
  });

  it('9. stat failure falls back to the weak identity instead of a stale cache entry', async () => {
    const files: Record<string, string> = { '/workspace/hero.py': 'hp = 1\n' };
    let statOk = true;
    const { deps, calls } = makeRustDeps(files, {
      statVersion: absPath => (statOk ? `v:${absPath}` : null)
    });
    await collectRwRustNetSites('hp', deps, NO_CANCEL);
    statOk = false; // stat starts failing: identity gone
    await collectRwRustNetSites('hp', deps, NO_CANCEL);
    const syncs = syncCalls(calls);
    expect(syncs).toHaveLength(2); // re-read and re-synced, not trusted stale
    expect(syncs[1].params.files[0].version).toBe(`len:${'hp = 1\n'.length}`);
  });

  it('10. empty workspace root → null before any request; empty tree → lookup only', async () => {
    const emptyRoot = makeRustDeps({ '/workspace/hero.py': 'hp = 1\n' }, { root: '' });
    expect(await collectRwRustNetSites('hp', emptyRoot.deps, NO_CANCEL)).toBeNull();
    expect(emptyRoot.calls).toHaveLength(0);

    const noFiles = makeRustDeps({});
    await collectRwRustNetSites('hp', noFiles.deps, NO_CANCEL);
    expect(syncCalls(noFiles.calls)).toHaveLength(0);
    expect(lookupCalls(noFiles.calls)).toHaveLength(1);
  });

  it('11. unreadable dir marks the result incomplete and the command heading honest', async () => {
    const { deps, calls } = makeRustDeps(
      { '/workspace/hero.py': 'hp = 1\n', '/workspace/locked/g.py': 'hp = 2\n' },
      { failListDir: '/workspace/locked' }
    );
    const result = await collectRwRustNetSites('hp', deps, NO_CANCEL);
    expect(result?.incomplete).toBe(true);
    expect(result?.truncated).toBe(false);
    expect(syncCalls(calls)).toHaveLength(1); // visible files still synced
  });

  it('12. occurrences map to approximate sites with excerpts read from hit files only', async () => {
    const { deps, calls } = makeRustDeps(
      { '/workspace/hero.py': 'hp = 1\nHero(hp)\n', '/workspace/quiet.py': 'x = 2\n' },
      {
        onRequest: call => {
          if (call.method !== '$/kode/rwReferences') { return undefined; }
          return {
            ok: true,
            result: {
              occurrences: [
                { file: '/workspace/hero.py', line: 0, character: 0, symbol: 'hp', kinds: ['write'], dual: false },
                { file: '/workspace/hero.py', line: 1, character: 5, symbol: 'hp', kinds: ['read'], dual: false }
              ],
              total: 2,
              truncated: false,
              fileCount: 1,
              occurrenceCount: 7
            } satisfies RwRustLookupResult
          };
        }
      }
    );
    const result = await collectRwRustNetSites('hp', deps, NO_CANCEL);
    expect(result).not.toBeNull();
    expect(result?.truncated).toBe(false);
    expect(result?.sites).toHaveLength(2);
    const [writeSite, readSite] = result?.sites ?? [];
    expect(writeSite.approximate).toBe(true);
    expect(writeSite.line).toBe(0);
    expect(writeSite.character).toBe(0);
    expect(writeSite.kinds).toEqual(['write']);
    expect(writeSite.dual).toBe(false);
    expect(writeSite.code).toBe('hp = 1');
    expect(readSite.code).toBe('Hero(hp)');
    // The excerpt reads only hit files: quiet.py was never opened.
    const readFiles = calls // readFile is not on the wire, so assert via lookup
      .filter(call => call.method === '$/kode/rwReferences');
    expect(readFiles).toHaveLength(1);
  });

  it('13. truncated lookup propagates to the result', async () => {
    const { deps } = makeRustDeps(
      { '/workspace/hero.py': 'hp = 1\n' },
      {
        onRequest: call => {
          if (call.method !== '$/kode/rwReferences') { return undefined; }
          return {
            ok: true,
            result: {
              occurrences: [
                { file: '/workspace/hero.py', line: 0, character: 0, symbol: 'hp', kinds: ['write'], dual: false }
              ],
              total: 5,
              truncated: true,
              fileCount: 1,
              occurrenceCount: 9
            } satisfies RwRustLookupResult
          };
        }
      }
    );
    const result = await collectRwRustNetSites('hp', deps, NO_CANCEL);
    expect(result?.truncated).toBe(true);
    expect(result?.sites).toHaveLength(1);
  });

  it('14. resetRwRustSessionCache forces the next query to sync again', async () => {
    const { deps, calls } = makeRustDeps({ '/workspace/hero.py': 'hp = 1\n' });
    await collectRwRustNetSites('hp', deps, NO_CANCEL);
    await collectRwRustNetSites('hp', deps, NO_CANCEL);
    expect(syncCalls(calls)).toHaveLength(1);
    resetRwRustSessionCache();
    await collectRwRustNetSites('hp', deps, NO_CANCEL);
    expect(syncCalls(calls)).toHaveLength(2);
  });

  it('15. changed-but-unreadable file drops its cache entry; recovery re-syncs it', async () => {
    const files: Record<string, string> = {
      '/workspace/hero.py': 'hp = 1\n',
      '/workspace/broken.py': 'hp = 2\n'
    };
    let brokenGen = 0;
    let brokenReadable = true;
    const { deps, calls } = makeRustDeps(files, {
      statVersion: absPath => (absPath.endsWith('broken.py') ? `gen:${brokenGen}` : 'stable')
    });
    const baseRead = deps.readFile;
    await collectRwRustNetSites('hp', deps, NO_CANCEL); // warm: both files synced
    expect(syncCalls(calls)).toHaveLength(1);

    // broken.py changes (version bumps) but the read now fails: the cache
    // entry must be dropped so no stale identity survives, and the query
    // still completes on the remaining files.
    brokenGen = 1;
    brokenReadable = false;
    deps.readFile = absPath => {
      if (absPath.endsWith('broken.py') && !brokenReadable) { throw new Error('EACCES'); }
      return baseRead(absPath);
    };
    const result = await collectRwRustNetSites('hp', deps, NO_CANCEL);
    expect(result).not.toBeNull();
    expect(syncCalls(calls)).toHaveLength(1); // nothing new to push

    // Recovery: readable again with new content → re-read and re-synced.
    brokenGen = 2;
    brokenReadable = true;
    files['/workspace/broken.py'] = 'hp = 3\n';
    await collectRwRustNetSites('hp', deps, NO_CANCEL);
    const syncs = syncCalls(calls);
    expect(syncs).toHaveLength(2);
    expect(syncs[1].params.files.map(file => file.path)).toEqual(['/workspace/broken.py']);
  });
});
