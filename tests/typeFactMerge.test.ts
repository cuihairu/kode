import { describe, expect, it } from 'vitest';
import { mergeTypeFacts } from '../src/backend/typeFactMerge';
import type { TypeFact } from '../src/backend/typeFact';

const evidence = (source: 'annotation' | 'pyrefly', version = 1) => ({ source, version });

describe('type fact candidate merging', () => {
  it('fills unknown container elements with an exact candidate', () => {
    const merged = mergeTypeFacts([
      { type: { kind: 'named', name: 'list', args: [{ kind: 'unknown', reason: 'empty list' }] }, evidence: [evidence('inference')] },
      { type: { kind: 'named', name: 'list', args: [{ kind: 'named', name: 'Item' }] }, evidence: [evidence('pyrefly')] }
    ]);
    expect(merged.type).toEqual({ kind: 'named', name: 'list', args: [{ kind: 'named', name: 'Item' }] });
  });

  it('preserves an explicit Any when a more specific inferred type exists', () => {
    const explicitAny: TypeFact = { type: { kind: 'any', explicit: true }, evidence: [evidence('annotation')] };
    const inferred: TypeFact = { type: { kind: 'named', name: 'Item' }, evidence: [evidence('pyrefly')] };
    expect(mergeTypeFacts([explicitAny, inferred]).type).toEqual({ kind: 'any', explicit: true });
  });

  it('makes conflicting declarations explicit and response-order independent', () => {
    const str: TypeFact = { type: { kind: 'named', name: 'str' }, evidence: [evidence('annotation', 2)] };
    const int: TypeFact = { type: { kind: 'named', name: 'int' }, evidence: [evidence('annotation', 3)] };
    expect(mergeTypeFacts([str, int])).toEqual(mergeTypeFacts([int, str]));
    expect(mergeTypeFacts([str, int]).type).toEqual({
      kind: 'conflict', candidates: [{ kind: 'named', name: 'int' }, { kind: 'named', name: 'str' }]
    });
  });

  it('returns unknown when every candidate is unknown and canonicalizes unions', () => {
    const unknown = mergeTypeFacts([
      { type: { kind: 'unknown', reason: 'z' }, evidence: [] },
      { type: { kind: 'unknown', reason: 'a' }, evidence: [] }
    ]);
    expect(unknown.type).toEqual({ kind: 'unknown', reason: 'a; z' });
    const union = mergeTypeFacts([
      { type: { kind: 'named', name: 'str' }, evidence: [evidence('pyrefly')] },
      { type: { kind: 'named', name: 'int' }, evidence: [evidence('pyrefly')] }
    ]);
    expect(union.type).toEqual({ kind: 'union', options: [{ kind: 'named', name: 'int' }, { kind: 'named', name: 'str' }] });
  });
});
