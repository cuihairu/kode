import { describe, expect, it } from 'vitest';
import { buildPythonConfigValueSnapshot } from '../src/backend/pythonConfigValueIndex';
import { queryLocalizedValue } from '../src/backend/localizedValueQuery';
import type { LanguageTableBindingConfig } from '../src/backend/languageTableBinding';

const config: LanguageTableBindingConfig = {
  tableName: 'LANG_TEXT', idColumn: 'rowId',
  languages: [
    { languageId: { kind: 'int', value: 1 }, column: 'zh_CN' },
    { languageId: { kind: 'str', value: '1' }, column: 'en_US' },
    { languageId: { kind: 'int', value: 2 }, column: 'fr_FR' }
  ]
};
const selected = { kind: 'int' as const, value: 1 };
const english = { kind: 'str' as const, value: '1' };
const french = { kind: 'int' as const, value: 2 };

function makeSnapshot(text: string) {
  return buildPythonConfigValueSnapshot('D:/game', [{ file: 'config/lang.py', text }]);
}

describe('localized value query', () => {
  it('returns a selected-language hit with source range', () => {
    const snapshot = makeSnapshot('LANG_TEXT = {100: {"rowId": 100, "zh_CN": "你好", "en_US": "Hello", "fr_FR": "Bonjour"}}\n');
    expect(queryLocalizedValue(snapshot, config, { kind: 'int', value: 100 }, english))
      .toMatchObject({ status: 'resolved', text: 'Hello', languageId: english, usedFallback: false, uri: 'config/lang.py' });
  });

  it('uses explicit fallback order and reports selected versus fallback resolution', () => {
    const snapshot = makeSnapshot(`LANG_TEXT = {
  100: {"rowId": 100, "zh_CN": "你好", "en_US": "Hello", "fr_FR": "Bonjour"},
  101: {"rowId": 101, "en_US": "Only English", "fr_FR": "Seulement français"},
}
`);
    expect(queryLocalizedValue(snapshot, config, { kind: 'int', value: 100 }, english))
      .toMatchObject({ status: 'resolved', text: 'Hello', usedFallback: false });
    expect(queryLocalizedValue(snapshot, config, { kind: 'int', value: 101 }, selected, [french, english]))
      .toMatchObject({ status: 'resolved', text: 'Seulement français', languageId: french, usedFallback: true });
  });

  it('returns missing for two absent translations, and a duplicate state for repeated IDs', () => {
    const noText = makeSnapshot(`LANG_TEXT = {
  100: {"rowId": 100, "zh_CN": "你好", "en_US": "Hello", "fr_FR": "Bonjour"},
  101: {"rowId": 101},
}
`);
    expect(queryLocalizedValue(noText, config, { kind: 'int', value: 101 }, selected, [english]))
      .toEqual({ status: 'missing' });
    const duplicate = makeSnapshot(`LANG_TEXT = {
  100: {"rowId": 7, "zh_CN": "a", "en_US": "b"},
  101: {"rowId": 7, "zh_CN": "c", "en_US": "d"},
}
`);
    expect(queryLocalizedValue(duplicate, config, { kind: 'int', value: 7 }, selected))
      .toMatchObject({ status: 'duplicate' });
  });

  it('does not hide dynamic text behind fallback and keeps empty text as a present value', () => {
    const dynamic = makeSnapshot(`LANG_TEXT = {
  100: {"rowId": 100, "zh_CN": build_text(), "en_US": "fallback", "fr_FR": "fallback-fr"},
}
`);
    expect(queryLocalizedValue(dynamic, config, { kind: 'int', value: 100 }, selected, [english]))
      .toMatchObject({ status: 'dynamic', languageId: selected });
    const empty = makeSnapshot('LANG_TEXT = {100: {"rowId": 100, "zh_CN": "", "en_US": "fallback", "fr_FR": "fallback-fr"}}\n');
    expect(queryLocalizedValue(empty, config, { kind: 'int', value: 100 }, selected, [english]))
      .toMatchObject({ status: 'resolved', text: '', usedFallback: false });
  });

  it('reports language IDs that are not configured instead of guessing a fallback', () => {
    const snapshot = makeSnapshot('LANG_TEXT = {100: {"rowId": 100, "zh_CN": "你好", "en_US": "Hello", "fr_FR": "Bonjour"}}\n');
    expect(queryLocalizedValue(snapshot, config, { kind: 'int', value: 100 }, { kind: 'int', value: 9 }))
      .toMatchObject({ status: 'language-unconfigured', languageId: { kind: 'int', value: 9 } });
  });
});
