import { describe, expect, it } from 'vitest';
import { buildPythonConfigValueSnapshot } from '../src/backend/pythonConfigValueIndex';
import { diagnoseMissingLocalizedReferences } from '../src/backend/localizedReferenceDiagnostics';

const edge = [{ sourceTableName: 'ITEMS', sourceField: 'nameId', targetTableName: 'LANG', targetIdColumn: 'id' }];
const languageTable = {
  tableName: 'LANG', idColumn: 'id',
  languages: [{ languageId: { kind: 'str' as const, value: 'en' }, column: 'en' }]
};
const selected = { kind: 'str' as const, value: 'en' };

describe('localized reference diagnostics', () => {
  it('reports loaded static missing references at their source value range', () => {
    const snapshot = buildPythonConfigValueSnapshot('/game', [
      { file: 'items.py', text: 'ITEMS = {1: {"nameId": 10001}, 2: {"nameId": 10002}}\n' },
      { file: 'lang.py', text: 'LANG = {0: {"id": 10001, "en": "ok"}}\n' }
    ]);
    expect(diagnoseMissingLocalizedReferences(snapshot, edge, languageTable, selected, [], true))
      .toMatchObject([{ value: { kind: 'int', value: 10002 }, uri: 'items.py', range: { line: 0 } }]);
  });

  it('suppresses diagnostics before readiness and for dynamic, ambiguous or unbound data', () => {
    const snapshot = buildPythonConfigValueSnapshot('/game', [
      { file: 'items.py', text: 'ITEMS = {1: {"nameId": lookup()}}\n' }
    ]);
    expect(diagnoseMissingLocalizedReferences(snapshot, edge, languageTable, selected)).toEqual([]);
    expect(diagnoseMissingLocalizedReferences(snapshot, edge, languageTable, selected, [], true)).toEqual([]);
  });
});
