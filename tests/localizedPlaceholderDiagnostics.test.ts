import { describe, expect, it } from 'vitest';
import { checkLocalizedPlaceholderConsistency } from '../src/backend/localizedPlaceholderDiagnostics';

describe('localized placeholder consistency', () => {
  it('allows parameter reordering and reports missing or duplicated placeholder identities', () => {
    const result = checkLocalizedPlaceholderConsistency('Use {0} near {1}', [
      { languageId: 'zh', text: '把 {1} 放在 {0} 附近' },
      { languageId: 'ja', text: '{0} の近くに配置' }
    ], 'brace-indexed', 2);
    expect(result).toEqual({ status: 'checked', diagnostics: [
      { code: 'placeholder-mismatch', languageId: 'ja', missing: ['1'], extra: [] }
    ] });
  });

  it('checks known argument counts and safely skips unknown formats', () => {
    expect(checkLocalizedPlaceholderConsistency('{0} {2}', [], 'brace-indexed', 2)).toMatchObject({
      status: 'checked', diagnostics: [{ code: 'argument-count', expected: 3, actual: 2 }]
    });
    expect(checkLocalizedPlaceholderConsistency('Use {name!r}', [], 'brace-named')).toMatchObject({ status: 'unknown-format' });
  });
});
