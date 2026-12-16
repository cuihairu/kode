import { describe, expect, it } from 'vitest';
import { inferredElementMembers, inferredMemberContext, inferredMemberProducer } from '../src/backend/inferredMemberCompletion';

describe('inferred iterable member completion facts', () => {
  const source = [
    'class Item:',
    '    name: str',
    '    def save(self) -> None: ...',
    '',
    'def make_items() -> list[Item]: ...',
    'items = make_items()',
    'items[0].na'
  ].join('\n');

  it('extracts the element class members for a known list[Item] fact', () => {
    expect(inferredMemberContext('items[0].na')).toEqual({ receiver: 'items', partial: 'na' });
    expect(inferredMemberContext('items.na')).toBeNull();
    expect(inferredMemberProducer(source, 'items')).toBe('make_items');
    expect(inferredElementMembers(source, 'items', {
      kind: 'named', name: 'list', args: [{ kind: 'named', name: 'Item' }]
    })).toEqual([
      { name: 'name', kind: 'property' },
      { name: 'save', kind: 'method' }
    ]);
  });

  it('does not fabricate candidates for unknown or ambiguous element types', () => {
    expect(inferredElementMembers(source, 'items', { kind: 'unknown', reason: 'Incomplete' })).toEqual([]);
    expect(inferredElementMembers(source, 'items', {
      kind: 'named', name: 'list', args: [{ kind: 'any', explicit: false }]
    })).toEqual([]);
    expect(inferredElementMembers(source, 'items', {
      kind: 'named', name: 'list', args: [{ kind: 'union', options: [
        { kind: 'named', name: 'Item' }, { kind: 'named', name: 'Other' }
      ] }]
    })).toEqual([]);
  });

  it('requires one unambiguous element class declaration and a local producer assignment', () => {
    expect(inferredElementMembers('items = make_items()\n', 'items', {
      kind: 'named', name: 'list', args: [{ kind: 'named', name: 'Item' }]
    })).toEqual([]);
    expect(inferredElementMembers(`${source}\nclass Item:\n    other: int\n`, 'items', {
      kind: 'named', name: 'list', args: [{ kind: 'named', name: 'Item' }]
    })).toEqual([]);
  });
});
