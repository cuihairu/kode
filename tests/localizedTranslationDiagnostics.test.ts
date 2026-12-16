import { describe, expect, it } from 'vitest';
import { buildPythonConfigValueSnapshot } from '../src/backend/pythonConfigValueIndex';
import { diagnoseRequiredTranslations } from '../src/backend/localizedTranslationDiagnostics';

const binding = {
  tableName: 'LANG', idColumn: 'id',
  languages: [
    { languageId: { kind: 'str' as const, value: 'en' }, column: 'en' },
    { languageId: { kind: 'str' as const, value: 'zh' }, column: 'zh' }
  ]
};

describe('required localization diagnostics', () => {
  it('distinguishes an unconfigured language from a missing cell and ignores dynamic/empty values', () => {
    const snapshot = buildPythonConfigValueSnapshot('/game', [{ file: 'lang.py', text:
      'LANG = {1: {"id": 1, "en": "ok", "zh": load_text()}, 2: {"id": 2, "en": "", "zh": ""}, 3: {"id": 3, "en": "ok"}}\n'
    }]);
    const diagnostics = diagnoseRequiredTranslations(snapshot, binding, [
      { kind: 'str', value: 'en' }, { kind: 'str', value: 'zh' }, { kind: 'str', value: 'ja' }
    ], true);
    expect(diagnostics).toMatchObject([
      { code: 'translation-missing', languageId: { kind: 'str', value: 'zh' }, recordId: { kind: 'int', value: 3 } },
      { code: 'language-unconfigured', languageId: { kind: 'str', value: 'ja' } }
    ]);
    expect(diagnostics).toHaveLength(2);
  });

  it('waits for the table index to be ready', () => {
    const snapshot = buildPythonConfigValueSnapshot('/game', []);
    expect(diagnoseRequiredTranslations(snapshot, binding, [{ kind: 'str', value: 'en' }])).toEqual([]);
  });
});
