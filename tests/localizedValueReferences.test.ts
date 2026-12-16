import { describe, expect, it } from 'vitest';
import { buildPythonConfigValueSnapshot } from '../src/backend/pythonConfigValueIndex';
import { LocalizedValueReferenceIndex, resolveLocalizedValueReference, type LocalizedValueReferenceEdgeConfig } from '../src/backend/localizedValueReferences';
import type { LanguageTableBindingConfig } from '../src/backend/languageTableBinding';

const languageTable: LanguageTableBindingConfig = {
  tableName: 'LANG', idColumn: 'id',
  languages: [{ languageId: { kind: 'str', value: 'en' }, column: 'en' }, { languageId: { kind: 'str', value: 'zh' }, column: 'zh' }]
};

function resolve(sources: Array<{ file: string; text: string }>, edges: LocalizedValueReferenceEdgeConfig[], table: string, key: number) {
  const snapshot = buildPythonConfigValueSnapshot('/game', sources);
  return resolveLocalizedValueReference(snapshot, edges, table, { kind: 'int', value: key }, languageTable,
    { kind: 'str', value: 'zh' }, [{ kind: 'str', value: 'en' }]);
}

describe('localized configuration value references', () => {
  it('follows a generic item field reference to its localized text record', () => {
    const result = resolve([
      { file: 'items.py', text: 'ITEMS = {1: {"nameId": 10001}}\n' },
      { file: 'lang.py', text: 'LANG = {0: {"id": 10001, "en": "Sword", "zh": "剑"}}\n' }
    ], [{ sourceTableName: 'ITEMS', sourceField: 'nameId', targetTableName: 'LANG', targetIdColumn: 'id' }], 'ITEMS', 1);
    expect(result).toMatchObject({ status: 'resolved', id: { kind: 'int', value: 10001 }, text: '剑', usedFallback: false });
    if (result.status === 'resolved') expect(result.trace).toMatchObject([
      { tableName: 'ITEMS', rowKey: { kind: 'int', value: 1 }, field: 'nameId' },
      { tableName: 'LANG', field: 'id' }
    ]);
  });

  it('follows multiple configured table edges without table-specific logic', () => {
    const result = resolve([
      { file: 'items.py', text: 'ITEMS = {1: {"detailId": 2}}\n' },
      { file: 'details.py', text: 'DETAILS = {20: {"detailId": 2, "nameId": 10001}}\n' },
      { file: 'lang.py', text: 'LANG = {0: {"id": 10001, "en": "Map", "zh": "地图"}}\n' }
    ], [
      { sourceTableName: 'ITEMS', sourceField: 'detailId', targetTableName: 'DETAILS', targetIdColumn: 'detailId' },
      { sourceTableName: 'DETAILS', sourceField: 'nameId', targetTableName: 'LANG', targetIdColumn: 'id' }
    ], 'ITEMS', 1);
    expect(result).toMatchObject({ status: 'resolved', text: '地图' });
  });

  it('uses the same field-edge resolver for item, skill and map data tables', () => {
    for (const example of [
      { table: 'ITEMS', field: 'nameId', text: 'ITEMS = {1: {"nameId": 10001}}\n', translation: 'Sword' },
      { table: 'SKILLS', field: 'descriptionId', text: 'SKILLS = {1: {"descriptionId": 10001}}\n', translation: 'Fireball' },
      { table: 'MAPS', field: 'titleId', text: 'MAPS = {1: {"titleId": 10001}}\n', translation: 'Forest' }
    ]) {
      const result = resolve([
        { file: 'source.py', text: example.text },
        { file: 'lang.py', text: `LANG = {0: {"id": 10001, "en": "${example.translation}", "zh": "${example.translation}"}}\n` }
      ], [{ sourceTableName: example.table, sourceField: example.field, targetTableName: 'LANG', targetIdColumn: 'id' }], example.table, 1);
      expect(result).toMatchObject({ status: 'resolved', text: example.translation });
    }
  });

  it('returns explicit cycle, dynamic, missing, duplicate and unbound states', () => {
    expect(resolve([
      { file: 'a.py', text: 'A = {1: {"id": 1, "next": 2}}\n' }, { file: 'b.py', text: 'B = {2: {"id": 2, "next": 1}}\n' }
    ], [
      { sourceTableName: 'A', sourceField: 'next', targetTableName: 'B', targetIdColumn: 'id' },
      { sourceTableName: 'B', sourceField: 'next', targetTableName: 'A', targetIdColumn: 'id' }
    ], 'A', 1)).toMatchObject({ status: 'cycle' });

    const edge = [{ sourceTableName: 'ITEMS', sourceField: 'nameId', targetTableName: 'LANG', targetIdColumn: 'id' }];
    expect(resolve([{ file: 'items.py', text: 'ITEMS = {1: {"nameId": load_id()}}\n' }], edge, 'ITEMS', 1))
      .toMatchObject({ status: 'dynamic' });
    expect(resolve([{ file: 'items.py', text: 'ITEMS = {1: {"nameId": 10001}}\n' }], edge, 'ITEMS', 1))
      .toMatchObject({ status: 'unbound' });
    expect(resolve([
      { file: 'items.py', text: 'ITEMS = {1: {"nameId": 10001}}\n' },
      { file: 'lang.py', text: 'LANG = {0: {"id": 10002, "en": "x", "zh": "x"}}\n' }
    ], edge, 'ITEMS', 1)).toMatchObject({ status: 'missing' });
    expect(resolve([
      { file: 'items.py', text: 'ITEMS = {1: {"nameId": 10001}}\n' },
      { file: 'lang.py', text: 'LANG = {0: {"id": 10001, "en": "x", "zh": "x"}, 1: {"id": 10001, "en": "y", "zh": "y"}}\n' }
    ], edge, 'ITEMS', 1)).toMatchObject({ status: 'duplicate' });
  });

  it('invalidates only references that touched a changed translation row and clears deleted text', () => {
    const edges = [{ sourceTableName: 'ITEMS', sourceField: 'nameId', targetTableName: 'LANG', targetIdColumn: 'id' }];
    const items = { file: 'items.py', text: 'ITEMS = {1: {"nameId": 10001}, 2: {"nameId": 10002}}\n' };
    const lang = { file: 'lang.py', text: 'LANG = {0: {"id": 10001, "en": "Sword", "zh": "剑"}, 1: {"id": 10002, "en": "Map", "zh": "地图"}}\n' };
    const initial = buildPythonConfigValueSnapshot('/game', [items, lang]);
    const index = new LocalizedValueReferenceIndex(initial, edges, languageTable,
      { kind: 'str', value: 'zh' }, [{ kind: 'str', value: 'en' }]);
    expect(index.resolve('ITEMS', { kind: 'int', value: 1 })).toMatchObject({ status: 'resolved', text: '剑' });
    expect(index.resolve('ITEMS', { kind: 'int', value: 2 })).toMatchObject({ status: 'resolved', text: '地图' });
    expect(index.computations).toBe(2);

    const changed = { ...lang, text: lang.text.replace('"剑"', '"剣"') };
    index.updateSnapshot(buildPythonConfigValueSnapshot('/game', [items, changed]), ['lang.py']);
    expect(index.resolve('ITEMS', { kind: 'int', value: 1 })).toMatchObject({ status: 'resolved', text: '剣' });
    expect(index.resolve('ITEMS', { kind: 'int', value: 2 })).toMatchObject({ status: 'resolved', text: '地图' });
    expect(index.computations).toBe(3);

    const deleted = { ...changed, text: changed.text.replace('0: {"id": 10001, "en": "Sword", "zh": "剣"}, ', '') };
    index.updateSnapshot(buildPythonConfigValueSnapshot('/game', [items, deleted]), ['lang.py']);
    expect(index.resolve('ITEMS', { kind: 'int', value: 1 })).toMatchObject({ status: 'missing' });
    expect(index.resolve('ITEMS', { kind: 'int', value: 2 })).toMatchObject({ status: 'resolved', text: '地图' });
    expect(index.computations).toBe(5); // deleting a row also moves the remaining target's source range
  });
});
