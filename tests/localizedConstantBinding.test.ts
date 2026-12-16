import { describe, expect, it } from 'vitest';
import { resolveLocalizedConstantReference, type LocalizedConstantBindingConfig } from '../src/backend/localizedConstantBinding';
import type { PythonConstantSourceAccess } from '../src/backend/pythonConstantResolver';
import { buildPythonConfigValueSnapshot } from '../src/backend/pythonConfigValueIndex';

const sources: Record<string, string> = {
  'language_ids.py': 'TEXT_MISSING = 100\nTEXT_MISSING_ALIAS = TEXT_MISSING\n',
  'consumer.py': 'from language_ids import TEXT_MISSING_ALIAS as MISSING_ID\nVISIBLE_ID = MISSING_ID\n',
  'unrelated.py': 'TEXT_MISSING = 100\n'
};
const access: PythonConstantSourceAccess = {
  read: uri => sources[uri] ?? null,
  resolveImport: (_from, module) => `${module}.py` in sources ? `${module}.py` : null
};
const snapshot = buildPythonConfigValueSnapshot('D:/game', [{
  file: 'config/language.py',
  text: 'LANG_TEXT = {100: {"rowId": 100, "zh_CN": "缺少金币", "en_US": "Insufficient gold"}}\n'
}]);
const config: LocalizedConstantBindingConfig = {
  languageTable: {
    tableName: 'LANG_TEXT', idColumn: 'rowId',
    languages: [
      { languageId: { kind: 'int', value: 1 }, column: 'zh_CN' },
      { languageId: { kind: 'int', value: 2 }, column: 'en_US' }
    ]
  },
  allowedConstantModules: ['language_ids.py'],
  selectedLanguageId: { kind: 'int', value: 2 }, fallbackLanguageIds: [{ kind: 'int', value: 1 }]
};

describe('localized constant binding', () => {
  it('follows a from-import and constant alias, returning declaration and record positions', () => {
    const result = resolveLocalizedConstantReference(snapshot, 'consumer.py', 'VISIBLE_ID', access, config);
    expect(result).toMatchObject({
      status: 'resolved', value: 'Insufficient gold', usedFallback: false,
      constant: { uri: 'consumer.py', name: 'VISIBLE_ID', line: 1 },
      definition: { uri: 'language_ids.py', name: 'TEXT_MISSING', line: 0 },
      record: { uri: 'config/language.py', line: 0 }
    });
  });

  it('does not bind numeric expressions or same-named constants from unrelated modules', () => {
    expect(resolveLocalizedConstantReference(snapshot, 'consumer.py', '100', access, config))
      .toEqual({ status: 'not-constant' });
    expect(resolveLocalizedConstantReference(snapshot, 'unrelated.py', 'TEXT_MISSING', access, config))
      .toEqual({ status: 'unrelated-module' });
  });

  it('preserves missing translation and duplicate-ID states', () => {
    const missing = buildPythonConfigValueSnapshot('D:/game', [{ file: 'config/language.py',
      text: 'LANG_TEXT = {100: {"rowId": 100}, 101: {"rowId": 101, "zh_CN": "a", "en_US": "b"}}\n' }]);
    expect(resolveLocalizedConstantReference(missing, 'language_ids.py', 'TEXT_MISSING', access, config))
      .toMatchObject({ status: 'missing' });
    const duplicate = buildPythonConfigValueSnapshot('D:/game', [{ file: 'config/language.py', text:
      'LANG_TEXT = {100: {"rowId": 100, "zh_CN": "a", "en_US": "b"}, 101: {"rowId": 100, "zh_CN": "c", "en_US": "d"}}\n' }]);
    expect(resolveLocalizedConstantReference(duplicate, 'language_ids.py', 'TEXT_MISSING', access, config))
      .toMatchObject({ status: 'duplicate' });
  });
});
