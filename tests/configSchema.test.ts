import { describe, expect, it } from 'vitest';
import { mergeConfigSchemas, type ConfigSchemaContribution } from '../src/backend/configSchema';

const literal: ConfigSchemaContribution = {
  target: 'GAME_ITEMS',
  fields: [
    { name: 'itemId', typeText: 'int', optional: false, origins: [{ kind: 'literal', file: 'scripts/config/items.py', line: 4 }] },
    { name: 'nameId', typeText: 'NotRequired[int]', optional: true, origins: [{ kind: 'literal', file: 'scripts/config/items.py', line: 4 }] }
  ]
};

describe('unified config schema merge', () => {
  it('allows explicit types to override matching fields while retaining optionality and both origins', () => {
    const result = mergeConfigSchemas([literal], [{
      target: 'GAME_ITEMS',
      fields: [
        { name: 'nameId', typeText: 'str', optional: false, origins: [{ kind: 'declaration', file: 'settings.json', line: 1 }] },
        { name: 'typo', typeText: 'bytes', optional: false, origins: [{ kind: 'declaration', file: 'settings.json', line: 2 }] }
      ]
    }]);
    expect(result[0].fields).toEqual([
      literal.fields[0],
      {
        name: 'nameId', typeText: 'str', optional: true,
        origins: [literal.fields[1].origins[0], { kind: 'declaration', file: 'settings.json', line: 1 }]
      }
    ]);
  });

  it('keeps declaration-only manager schemas and does not merge same field names across targets', () => {
    const result = mergeConfigSchemas([literal], [
      { target: 'config', fields: [{ name: 'itemId', typeText: 'str', optional: false, origins: [{ kind: 'declaration' }] }] },
      { target: 'OTHER_ITEMS', fields: [{ name: 'itemId', typeText: 'bytes', optional: false, origins: [{ kind: 'declaration' }] }] }
    ]);
    expect(result.find(schema => schema.target === 'GAME_ITEMS')?.fields[0].typeText).toBe('int');
    expect(result.find(schema => schema.target === 'config')?.fields[0].typeText).toBe('str');
    expect(result.find(schema => schema.target === 'OTHER_ITEMS')?.fields[0].typeText).toBe('bytes');
  });
});
