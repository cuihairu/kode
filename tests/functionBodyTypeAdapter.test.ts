import { describe, expect, it } from 'vitest';
import { functionBodyInferenceToFact, queryFunctionBodyType, typeExpressionFromAnnotation } from '../src/backend/functionBodyTypeAdapter';
import { TypeQueryService } from '../src/backend/typeQueryService';
import type { DefReturnInferred } from '../src/backend/functionReturnBodyInference';
import type { TypeQueryKey } from '../src/backend/typeQueryKey';

const key: TypeQueryKey = {
  workspaceRoot: '/ws', assetsRoot: '/ws/assets', process: 'base',
  moduleName: 'Avatar', qualifiedSymbol: 'values'
};
const resolvers = {
  locator: async () => null,
  annotate: (raw: string) => ({ annotation: raw, reason: null })
};

describe('function body type adapter', () => {
  it('maps nested containers and unions into the recursive shared model', () => {
    expect(typeExpressionFromAnnotation('tuple[int, tuple[int, str]]')).toEqual({
      kind: 'named', name: 'tuple', args: [
        { kind: 'named', name: 'int' },
        { kind: 'named', name: 'tuple', args: [{ kind: 'named', name: 'int' }, { kind: 'named', name: 'str' }] }
      ]
    });
    expect(typeExpressionFromAnnotation('list[int] | None')).toEqual({
      kind: 'union', options: [{ kind: 'named', name: 'list', args: [{ kind: 'named', name: 'int' }] }, { kind: 'none' }]
    });
  });

  it('publishes list append and nested tuple returns through TypeQueryService', async () => {
    const service = new TypeQueryService();
    const list = await queryFunctionBodyType(service, key, 1,
      ['def values():', '    items = []', '    items.append(1)', '    return items'], 'values', resolvers, '/ws/scripts/Avatar.py');
    expect(list?.type).toEqual({ kind: 'named', name: 'list', args: [{ kind: 'named', name: 'int' }] });
    expect(list?.evidence[0]).toMatchObject({ source: 'inference', version: 1, uri: '/ws/scripts/Avatar.py', line: 3 });

    const nestedKey = { ...key, qualifiedSymbol: 'nested' };
    const nested = await queryFunctionBodyType(service, nestedKey, 1,
      ['def nested():', '    return 1, (2, "x")'], 'nested', resolvers);
    expect(nested?.type).toEqual(typeExpressionFromAnnotation('tuple[int, tuple[int, str]]'));
  });

  it('keeps explicit empty returns as None and does not cache unresolved bodies', async () => {
    const service = new TypeQueryService();
    const empty = await queryFunctionBodyType(service, { ...key, qualifiedSymbol: 'empty' }, 1,
      ['def empty():', '    return None'], 'empty', resolvers);
    expect(empty?.type).toEqual({ kind: 'none' });
    const missingKey = { ...key, qualifiedSymbol: 'Avatar.unknown' };
    const miss = await queryFunctionBodyType(service, missingKey, 1,
      ['def unknown():', '    return object()'], 'unknown', resolvers);
    expect(miss).toBeNull();
    expect(service.read(missingKey, 1)).toBeNull();
  });

  it('selects a method by its qualified scope and rejects shadowed or unresolved targets', async () => {
    const service = new TypeQueryService();
    const source = [
      'class First:', '    def get(self):', '        return 1',
      'class Second:', '    def get(self):', '        return "second"'
    ];
    const selected = await queryFunctionBodyType(service, { ...key, qualifiedSymbol: 'Second.get' }, 1,
      source, 'get', resolvers);
    expect(selected?.type).toEqual({ kind: 'named', name: 'str' });
    const shadowedBuiltin = await queryFunctionBodyType(service, { ...key, qualifiedSymbol: 'builtins.len' }, 1,
      ['def len(value):', '    return "local"'], 'len', resolvers);
    expect(shadowedBuiltin).toBeNull();
    const unknownReceiver = await queryFunctionBodyType(service, { ...key, qualifiedSymbol: 'Avatar.missing' }, 1,
      ['class Other:', '    def missing(self):', '        return 1'], 'missing', resolvers);
    expect(unknownReceiver).toBeNull();
  });

  it('retains provenance on an existing body inference result', () => {
    const inferred: DefReturnInferred = { annotation: 'None', returnLines: [4] };
    expect(functionBodyInferenceToFact(inferred, 2).evidence).toEqual([{
      source: 'inference', version: 2, line: 4, detail: 'function body return sites: 4'
    }]);
  });
});
