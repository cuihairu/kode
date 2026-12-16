import { describe, expect, it } from 'vitest';
import {
  entityMethodTypeQueries,
  normalizeEntityMethodAnnotationForPython37,
  publishEntityMethodReturnFacts
} from '../src/backend/entityMethodTypeFacts';
import { buildEntityTypeMethodReturns, buildEntityTypeStubPlan } from '../src/entityTypeStubs';
import type { EntityMapping, EntityMappingManager } from '../src/entityMapping';
import type { CustomTypeInfo } from '../src/definitionWorkspace';

describe('entity and mailbox return TypeFacts', () => {
  it('keeps missing implementation, unknown return and confirmed None distinct', () => {
    const results = publishEntityMethodReturnFacts('/workspace/facts', [
      { entity: 'Avatar', method: 'missing', processPath: '/workspace/scripts/base/Avatar.py', status: 'missing-implementation', source: 'engine', reason: 'no implementation' },
      { entity: 'Avatar', method: 'missing_but_declared', processPath: '/workspace/scripts/base/Avatar.py', status: 'missing-implementation', annotation: 'int', source: 'engine', reason: 'def contract exists but no implementation' },
      { entity: 'Avatar', method: 'unknown', processPath: '/workspace/scripts/base/Avatar.py', status: 'unknown', source: 'inference', reason: 'unresolved call' },
      { entity: 'Avatar', method: 'none', processPath: '/workspace/scripts/base/Avatar.py', status: 'known', annotation: 'None', source: 'annotation' }
    ]);
    expect(results.get('Avatar.missing')).toMatchObject({ status: 'missing-implementation', annotation: 'Any', fact: { type: { kind: 'unknown' } } });
    expect(results.get('Avatar.missing_but_declared')).toMatchObject({ status: 'missing-implementation', annotation: 'int', fact: { type: { kind: 'named', name: 'int' } } });
    expect(results.get('Avatar.unknown')).toMatchObject({ status: 'unknown', annotation: 'Any', fact: { type: { kind: 'unknown' } } });
    expect(results.get('Avatar.none')).toMatchObject({ status: 'known', annotation: 'None', fact: { type: { kind: 'none' } } });
    for (const result of results.values()) {
      expect(entityMethodTypeQueries.read(result.key, result.version)).toEqual(result.fact);
    }
  });

  it('rewrites Python 3.9 containers and PEP 604 unions into Python 3.7 typing forms', () => {
    const noNames = new Set<string>();
    expect(normalizeEntityMethodAnnotationForPython37('list[dict[str, int]]', noNames, noNames)).toBe('List[Dict[str, int]]');
    expect(normalizeEntityMethodAnnotationForPython37('int | None', noNames, noNames)).toBe('Union[int, None]');
    expect(normalizeEntityMethodAnnotationForPython37('UnknownModule.Item', noNames, noNames)).toBeNull();
  });

  it('uses one published return fact for entity and mailbox faces and validates their annotations', async () => {
    const source = [
      'class Avatar:',
      '    def confirmed_none(self):',
      '        return None',
      '    def unknown(self):',
      '        return self.runtime_value()',
      '    def items(self):',
      '        return [1]'
    ].join('\n');
    const pythonFile = '/workspace/scripts/base/Avatar.py';
    const method = (line: number, declaredReturnType?: string) => ({
      defFile: '/workspace/scripts/entity_defs/Avatar.def', line, section: 'BaseMethods' as const,
      exposed: true, declaredArgs: [], declaredReturnType
    });
    const mapping = {
      name: 'Avatar', defFile: '/workspace/scripts/entity_defs/Avatar.def', pythonFile,
      pythonFiles: [pythonFile], properties: {}, methods: {
        missing: [method(1, 'UINT32')], confirmed_none: [method(2)],
        unknown: [method(4)], items: [method(6)]
      }
    } as unknown as EntityMapping;
    const manager = {
      resolveMethodImplementation: async (_entity: string, name: string) => name === 'missing'
        ? null
        : { filePath: pythonFile, methodName: name, line: name === 'items' ? 6 : name === 'unknown' ? 4 : 2, character: 4 },
      resolvePropertyDefinitionInfo: async () => null
    } as unknown as EntityMappingManager;
    const returns = await buildEntityTypeMethodReturns('/workspace', [mapping], manager, { readFile: () => source });
    expect(returns.get('Avatar.missing')).toMatchObject({ status: 'missing-implementation', annotation: 'int', fact: { type: { kind: 'named', name: 'int' } } });
    expect(returns.get('Avatar.unknown')?.status).toBe('unknown');
    expect(returns.get('Avatar.confirmed_none')).toMatchObject({ status: 'known', annotation: 'None', fact: { type: { kind: 'none' } } });
    expect(returns.get('Avatar.items')).toMatchObject({ status: 'known', annotation: 'List[int]' });

    const content = buildEntityTypeStubPlan([mapping], [], { workspaceRoot: '/workspace', methodReturns: returns }).content!;
    expect(content.match(/def missing\(\) -> int: \.\.\./g)).toHaveLength(2);
    expect(content.match(/def unknown\(\) -> Any: \.\.\./g)).toHaveLength(2);
    expect(content.match(/def confirmed_none\(\) -> None: \.\.\./g)).toHaveLength(2);
    expect(content.match(/def items\(\) -> List\[int\]: \.\.\./g)).toHaveLength(2);
    expect(content.split('\n').find(line => line.startsWith('from typing import'))).toContain('List');
  });

  it('imports custom types referenced only by a return annotation', () => {
    const customType: CustomTypeInfo = {
      name: 'ITEM_INFO', filePath: '/workspace/scripts/entity_defs/types.xml', line: 1,
      implementedByLine: 1, startOffset: 0, endOffset: 1, aliasType: 'FIXED_DICT', rawValue: 'FIXED_DICT',
      structure: { name: 'FIXED_DICT', rawValue: 'FIXED_DICT', children: [], line: 1 }, properties: []
    };
    const mapping = {
      name: 'Avatar', defFile: '/workspace/scripts/entity_defs/Avatar.def',
      pythonFile: '/workspace/scripts/base/Avatar.py', pythonFiles: ['/workspace/scripts/base/Avatar.py'],
      properties: {}, methods: { getItem: [{ defFile: '/workspace/scripts/entity_defs/Avatar.def', line: 4, section: 'BaseMethods', exposed: true, declaredArgs: [] }] }
    } as unknown as EntityMapping;
    const returns = publishEntityMethodReturnFacts('/workspace', [{
      entity: 'Avatar', method: 'getItem', processPath: mapping.pythonFile,
      status: 'known', annotation: 'ITEM_INFO', source: 'engine'
    }]);
    const content = buildEntityTypeStubPlan([mapping], [customType], {
      workspaceRoot: '/workspace', methodReturns: returns
    }).content!;
    expect(content).toContain('from scripts.entity_defs.kbe_types import ITEM_INFO');
    expect(content.match(/def getItem\(\) -> ITEM_INFO: \.\.\./g)).toHaveLength(2);
  });
});
