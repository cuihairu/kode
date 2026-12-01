/**
 * pythonRefCache LRU bound (adversarial review ADVREV-20): the reference-face
 * cache keys embed every owner file's version/mtime, so each edit produces
 * fresh keys and the old ones were never evicted (unbounded growth over a long
 * session). The accessors are private; the test drives them through a cast to
 * keep the production surface free of test-only hooks, and reads the public
 * stats accessor for the observable.
 */
import { describe, expect, it } from 'vitest';
import { EntityMappingManager } from '../src/entityMapping';

type CacheInternals = {
  pythonRefCache: Map<string, unknown[]>;
  pythonRefCacheGet(key: string): unknown[] | undefined;
  pythonRefCacheSet(key: string, value: unknown[]): void;
};

const internalsOf = (manager: EntityMappingManager): CacheInternals =>
  manager as unknown as CacheInternals;

describe('EntityMappingManager pythonRefCache LRU', () => {
  it('is bounded: beyond capacity the least recently used entry is evicted', () => {
    const manager = new EntityMappingManager({ subscriptions: [] } as never, undefined, { deferStartup: true });
    const internals = internalsOf(manager);
    const capacity = manager.getPythonRefCacheStats().capacity;
    expect(capacity).toBeGreaterThan(0);

    for (let index = 0; index < capacity; index += 1) {
      internals.pythonRefCacheSet(`k${index}`, []);
    }
    expect(manager.getPythonRefCacheStats()).toMatchObject({ entries: capacity, evictions: 0 });

    internals.pythonRefCacheSet('overflow', []);
    const stats = manager.getPythonRefCacheStats();
    expect(stats.entries).toBe(capacity);
    expect(stats.evictions).toBe(1);
    // Insertion order is recency order: the first inserted key is the one gone.
    expect(internals.pythonRefCache.has('k0')).toBe(false);
    expect(internals.pythonRefCache.has('overflow')).toBe(true);
  });

  it('a hit refreshes recency: the touched key survives the next eviction', () => {
    const manager = new EntityMappingManager({ subscriptions: [] } as never, undefined, { deferStartup: true });
    const internals = internalsOf(manager);
    const capacity = manager.getPythonRefCacheStats().capacity;

    for (let index = 0; index < capacity; index += 1) {
      internals.pythonRefCacheSet(`k${index}`, []);
    }
    // Touch the oldest key: it moves to the most-recent end.
    expect(internals.pythonRefCacheGet('k0')).toEqual([]);
    expect(manager.getPythonRefCacheStats().hits).toBe(1);

    internals.pythonRefCacheSet('overflow', []);
    expect(internals.pythonRefCache.has('k0')).toBe(true);
    // The second-oldest key is now the least recently used one.
    expect(internals.pythonRefCache.has('k1')).toBe(false);
    expect(manager.getPythonRefCacheStats().evictions).toBe(1);
  });

  it('re-setting an existing key neither grows the cache nor evicts', () => {
    const manager = new EntityMappingManager({ subscriptions: [] } as never, undefined, { deferStartup: true });
    const internals = internalsOf(manager);
    internals.pythonRefCacheSet('same', [{ filePath: 'a.py', line: 1, character: 0 }]);
    internals.pythonRefCacheSet('same', [{ filePath: 'b.py', line: 2, character: 0 }]);
    expect(manager.getPythonRefCacheStats()).toMatchObject({ entries: 1, evictions: 0 });
    expect(internals.pythonRefCacheGet('same')).toEqual([{ filePath: 'b.py', line: 2, character: 0 }]);
  });
});
