import { describe, expect, it } from 'vitest';
import { buildPythonConfigValueSnapshot } from '../src/backend/pythonConfigValueIndex';
import { findDuplicateLocalizedIds } from '../src/backend/localizedDuplicateIds';

const config = { tableName: 'LANG', idColumn: 'id', languages: [{ languageId: { kind: 'str' as const, value: 'en' }, column: 'en' }] };

describe('localized duplicate ID diagnostics', () => {
  it('returns every duplicate definition location without choosing one', () => {
    const snapshot = buildPythonConfigValueSnapshot('/game', [{ file: 'lang.py', text:
      'LANG = {0: {"id": 10001, "en": "first"}, 1: {"id": 10001, "en": "second"}, 2: {"id": 10002, "en": "ok"}}\n'
    }]);
    const result = findDuplicateLocalizedIds(snapshot, config);
    expect(result).toMatchObject({ status: 'checked', duplicates: [{ id: { kind: 'int', value: 10001 }, definitions: [
      { uri: 'lang.py', range: { line: 0 } }, { uri: 'lang.py', range: { line: 0 } }
    ] }] });
    if (result.status === 'checked') expect(result.duplicates[0].definitions).toHaveLength(2);
  });

  it('does not report dynamic IDs as duplicates and explains unbound tables', () => {
    const dynamic = buildPythonConfigValueSnapshot('/game', [{ file: 'lang.py', text:
      'LANG = {0: {"id": load(), "en": "x"}, 1: {"id": load(), "en": "y"}}\n'
    }]);
    expect(findDuplicateLocalizedIds(dynamic, config)).toEqual({ status: 'checked', duplicates: [] });
    expect(findDuplicateLocalizedIds(dynamic, { ...config, tableName: 'MISSING' }))
      .toEqual({ status: 'unbound', reason: 'table-missing' });
  });
});
