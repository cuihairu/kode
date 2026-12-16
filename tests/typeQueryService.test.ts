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
  it('records reverse and transitive caller edges, then clears them on delete without crossing roots', () => {
    const service = new TypeQueryService();
    const field: TypeQueryKey = { ...key, qualifiedSymbol: 'GameTables.GAME_ITEMS.price' };
    const expression: TypeQueryKey = { ...key, qualifiedSymbol: 'Avatar.getPrice' };
    const caller: TypeQueryKey = { ...key, moduleName: 'Shop', qualifiedSymbol: 'Shop.buy' };
    const otherRoot: TypeQueryKey = { ...caller, workspaceRoot: 'D:/other', qualifiedSymbol: 'Shop.buy' };
    service.recordDependencies(expression, [field]);
    service.recordDependencies(caller, [expression]);
    service.recordDependencies(otherRoot, [{ ...otherRoot, qualifiedSymbol: 'Shop.tax' }]);

    expect(service.dependentsOf(field).map(item => item.qualifiedSymbol)).toEqual(['Avatar.getPrice']);
    expect(service.dependentsOf(field, true).map(item => item.qualifiedSymbol).sort()).toEqual(['Avatar.getPrice', 'Shop.buy']);
    service.write(field, 1, fact('int'));
    service.write(expression, 1, fact('int'));
    service.write(caller, 1, fact('None'));
    const removed = service.remove(field);
    expect(removed.map(item => item.qualifiedSymbol).sort()).toEqual(['Avatar.getPrice', 'Shop.buy']);
    expect(service.read(field, 1)).toBeNull();
    expect(service.read(expression, 1)).toBeNull();
    expect(service.read(caller, 1)).toBeNull();
    expect(service.dependentsOf(field, true)).toEqual([]);
    expect(service.dependentsOf({ ...otherRoot, qualifiedSymbol: 'Shop.tax' })).toEqual([otherRoot]);
  });

  it('removes only one workspace dependency graph and its cached facts', () => {
    const service = new TypeQueryService();
    const local: TypeQueryKey = { ...key, qualifiedSymbol: 'Avatar.a' };
    const localCaller: TypeQueryKey = { ...key, qualifiedSymbol: 'Avatar.b' };
    const remote: TypeQueryKey = { ...key, workspaceRoot: 'D:/other', qualifiedSymbol: 'Avatar.a' };
    const remoteCaller: TypeQueryKey = { ...remote, qualifiedSymbol: 'Avatar.b' };
    service.recordDependencies(localCaller, [local]);
    service.recordDependencies(remoteCaller, [remote]);
    service.write(local, 1, fact('int'));
    service.write(remote, 1, fact('str'));
    expect(service.removeWorkspace('D:/project')).toBe(2);
    expect(service.read(local, 1)).toBeNull();
    expect(service.read(remote, 1)).toEqual(fact('str'));
    expect(service.dependentsOf(remote)).toEqual([remoteCaller]);
  });
});
