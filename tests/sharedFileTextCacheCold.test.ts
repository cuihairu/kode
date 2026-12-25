/**
 * Cold-path parallel read (2026-12-25 first-read optimization): a cold read
 * runs stat + content read in parallel; warm hits never re-read; failure
 * semantics (stat pass-through / read rethrow) are preserved.
 */
import { describe, expect, it } from 'vitest';
import { SharedFileTextCache } from '../src/backend/sharedFileTextCache';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('SharedFileTextCache cold path', () => {
  it('cold read starts the content read before the stat resolves (parallel)', async () => {
    const stat = deferred<{ mtimeMs: number; size: number }>();
    let statResolved = false;
    let readBeforeStatResolved = false;
    const cache = new SharedFileTextCache(undefined, {
      statAsync: async () => {
        const value = await stat.promise;
        statResolved = true;
        return value;
      },
      readAsync: async () => {
        readBeforeStatResolved = !statResolved;
        return 'x=1\n';
      },
      statSync: () => {
        throw new Error('not used');
      },
      readSync: () => {
        throw new Error('not used');
      }
    });
    const pending = cache.readThroughAsync('/demo/cold.py');
    await new Promise(resolve => setImmediate(resolve));
    expect(readBeforeStatResolved).toBe(true);
    stat.resolve({ mtimeMs: 1000, size: 4 });
    const result = await pending;
    expect(result.text).toBe('x=1\n');
    expect(result.mtimeMs).toBe(1000);
    // warm hit: the loader is never called again
    let warmReads = 0;
    const warm = await cache.readThroughAsync('/demo/cold.py', async () => {
      warmReads += 1;
      return 'x=1\n';
    });
    expect(warm.fromCache).toBe(true);
    expect(warm.text).toBe('x=1\n');
    expect(warmReads).toBe(0);
  });

  it('read failure on the cold path rethrows verbatim and does not poison the cache', async () => {
    const cache = new SharedFileTextCache(undefined, {
      statAsync: async () => ({ mtimeMs: 1000, size: 4 }),
      readAsync: async () => {
        throw new Error('EACCES');
      },
      statSync: () => {
        throw new Error('not used');
      },
      readSync: () => {
        throw new Error('not used');
      }
    });
    await expect(cache.readThroughAsync('/demo/fail.py')).rejects.toThrow('EACCES');
    // a later successful read is honored (the failure was not cached)
    const recovered = await cache.readThroughAsync('/demo/fail.py', async () => 'x=2\n');
    expect(recovered.text).toBe('x=2\n');
  });

  it('stat failure passes through without caching (no fingerprint)', async () => {
    const cache = new SharedFileTextCache(undefined, {
      statAsync: async () => {
        throw new Error('ENOENT');
      },
      readAsync: async () => 'x=1\n',
      statSync: () => {
        throw new Error('not used');
      },
      readSync: () => {
        throw new Error('not used');
      }
    });
    const result = await cache.readThroughAsync('/demo/missing.py');
    expect(result.text).toBe('x=1\n');
    expect(result.mtimeMs).toBeUndefined();
  });
});
