import { describe, expect, it } from 'vitest';
import { buildPythonConfigValueSnapshot } from '../src/backend/pythonConfigValueIndex';
import { validateLanguageTableBinding, type LanguageTableBindingConfig } from '../src/backend/languageTableBinding';

const baseConfig: LanguageTableBindingConfig = {
  tableName: 'LANG_TEXT', idColumn: 'rowId',
  languages: [
    { languageId: { kind: 'int', value: 1 }, column: 'zh_CN' },
    { languageId: { kind: 'str', value: '1' }, column: 'en_US' }
  ]
};

function snapshot(text: string, file = 'scripts/data/config/Language.py') {
  return buildPythonConfigValueSnapshot('D:/game', [{ file, text }]);
}

describe('localization table binding validation', () => {
  it('activates an explicit table/ID/locale binding and maps typed IDs to source rows', () => {
    const result = validateLanguageTableBinding(snapshot(`LANG_TEXT = {
  100: {"rowId": 100, "zh_CN": "你好", "en_US": "Hello"},
  101: {"rowId": 101, "zh_CN": "再见", "en_US": "Goodbye"},
}
`), baseConfig);
    expect(result.status).toBe('active');
    if (result.status === 'active') {
      expect(result.idKind).toBe('int');
      expect(result.records.get(JSON.stringify({ kind: 'int', value: 100 }))).toMatchObject({
        tableKey: { kind: 'int', value: 100 }, idRange: { line: 1 }
      });
    }
  });

  it('disables absent and ambiguous table names', () => {
    expect(validateLanguageTableBinding(snapshot('OTHER = {1: {"rowId": 1}}\n'), baseConfig))
      .toMatchObject({ status: 'inactive', reason: 'table-missing' });
    const two = buildPythonConfigValueSnapshot('D:/game', [
      { file: 'a.py', text: 'LANG_TEXT = {1: {"rowId": 1, "zh_CN": "a", "en_US": "b"}}\n' },
      { file: 'b.py', text: 'LANG_TEXT = {1: {"rowId": 1, "zh_CN": "c", "en_US": "d"}}\n' }
    ]);
    expect(validateLanguageTableBinding(two, baseConfig)).toMatchObject({ status: 'inactive', reason: 'table-ambiguous' });
  });

  it('disables missing or dynamic IDs, mixed ID types and duplicate IDs', () => {
    const validate = (text: string) => validateLanguageTableBinding(snapshot(text), baseConfig);
    expect(validate('LANG_TEXT = {1: {"zh_CN": "a", "en_US": "b"}}\n'))
      .toMatchObject({ status: 'inactive', reason: 'id-column-missing' });
    expect(validate('LANG_TEXT = {1: {"rowId": load_id(), "zh_CN": "a", "en_US": "b"}}\n'))
      .toMatchObject({ status: 'inactive', reason: 'id-value-unknown' });
    expect(validate('LANG_TEXT = {1: {"rowId": 1, "zh_CN": "a", "en_US": "b"}, 2: {"rowId": "2", "zh_CN": "c", "en_US": "d"}}\n'))
      .toMatchObject({ status: 'inactive', reason: 'id-type-mismatch' });
    expect(validate('LANG_TEXT = {1: {"rowId": 7, "zh_CN": "a", "en_US": "b"}, 2: {"rowId": 7, "zh_CN": "c", "en_US": "d"}}\n'))
      .toMatchObject({ status: 'inactive', reason: 'duplicate-id' });
  });

  it('disables missing/ambiguous locale columns and duplicate language IDs', () => {
    const validate = (text: string, config = baseConfig) => validateLanguageTableBinding(snapshot(text), config);
    expect(validate('LANG_TEXT = {1: {"rowId": 1, "zh_CN": "a"}}\n'))
      .toMatchObject({ status: 'inactive', reason: 'language-column-missing' });
    expect(validate('LANG_TEXT = {1: {"rowId": 1, "zh_CN": "a", "zh_CN": "b", "en_US": "c"}}\n'))
      .toMatchObject({ status: 'inactive', reason: 'language-column-ambiguous' });
    expect(validate('LANG_TEXT = {1: {"rowId": 1, "zh_CN": "a", "en_US": "b"}}\n', {
      ...baseConfig, languages: [...baseConfig.languages, baseConfig.languages[0]]
    })).toMatchObject({ status: 'inactive', reason: 'language-id-ambiguous' });
  });
});
