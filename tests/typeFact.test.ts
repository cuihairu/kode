import { describe, expect, it } from 'vitest';
import { deserializeTypeFact, isTypeFact, serializeTypeFact, type TypeFact } from '../src/backend/typeFact';

describe('recursive type facts', () => {
  it('round trips nested types and evidence including explicit Any, unknown reasons and None', () => {
    const fact: TypeFact = {
      type: {
        kind: 'named',
        name: 'list',
        args: [{
          kind: 'named',
          name: 'dict',
          args: [
            { kind: 'named', name: 'str' },
            { kind: 'union', options: [
              { kind: 'named', name: 'Item' },
              { kind: 'none' },
              { kind: 'any', explicit: true },
              { kind: 'unknown', reason: 'callee body is unavailable' }
            ] }
          ]
        }]
      },
      evidence: [{
        source: 'pyrefly', uri: 'file:///project/scripts/base/Avatar.py',
        line: 18, column: 4, version: 12, detail: 'result of Avatar.loadItems'
      }]
    };

    expect(deserializeTypeFact(serializeTypeFact(fact))).toEqual(fact);
    expect(isTypeFact({ ...fact, type: { kind: 'unknown', reason: '' } })).toBe(false);
    expect(() => deserializeTypeFact('{broken')).toThrow(/valid JSON/);
    expect(() => deserializeTypeFact(JSON.stringify({ ...fact, evidence: [{ source: 'bad', version: -1 }] })))
      .toThrow(/invalid shape/);
  });
});
