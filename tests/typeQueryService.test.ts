import { describe, expect, it } from 'vitest';
import { TypeQueryService } from '../src/backend/typeQueryService';
import type { TypeQueryKey } from '../src/backend/typeQueryKey';
import type { TypeFact } from '../src/backend/typeFact';

const key: TypeQueryKey = {
  workspaceRoot: 'D:/project', assetsRoot: 'D:/project/assets', process: 'base',
  moduleName: 'Avatar', qualifiedSymbol: 'Avatar.loadItems'
};
const fact = (name: string): TypeFact => ({ type: { kind: 'named', name }, evidence: [{ source: 'inference', version: 1 }] });

describe('versioned TypeQueryService', () => {
  it('reuses the same snapshot without invoking the resolver again', async () => {
    const service = new TypeQueryService();
    let calls = 0;
    const resolver = () => { calls += 1; return fact('list'); };
    expect(await service.query(key, 1, resolver)).toEqual(fact('list'));
    expect(await service.query(key, 1, resolver)).toEqual(fact('list'));
    expect(calls).toBe(1);
  });

  it('does not let a late older response replace a newer snapshot', async () => {
    const service = new TypeQueryService();
    let resolveOld!: (value: TypeFact) => void;
    const oldRequest = service.query(key, 1, () => new Promise<TypeFact>(resolve => { resolveOld = resolve; }));
    expect(await service.query(key, 2, () => fact('Item'))).toEqual(fact('Item'));
    resolveOld(fact('OldItem'));
    expect(await oldRequest).toBeNull();
    expect(service.read(key, 2)).toEqual(fact('Item'));
    expect(service.write(key, 1, fact('Stale'))).toBe(false);
  });
  it('clear fences a resolver that was pending before dependency invalidation', async () => {
    const service = new TypeQueryService();
    let resolvePending!: (value: TypeFact) => void;
    const pending = service.query(key, 3, () => new Promise<TypeFact>(resolve => { resolvePending = resolve; }));
    await Promise.resolve();
    service.clear();
    resolvePending(fact('StaleDependency'));
    expect(await pending).toBeNull();
    expect(service.read(key, 3)).toBeNull();
  });
});
