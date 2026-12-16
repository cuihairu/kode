import { describe, expect, it } from 'vitest';
import { previewLocalizedPlaceholders } from '../src/backend/localizedPlaceholderPreview';

describe('localized placeholder preview', () => {
  it('replaces only static indexed, named and Python percent arguments', () => {
    expect(previewLocalizedPlaceholders('Hello {0}, {1}', 'brace-indexed', ['Ada', 3]))
      .toEqual({ status: 'previewed', text: 'Hello Ada, 3', replaced: 2, dynamic: 0 });
    expect(previewLocalizedPlaceholders('{player} has {count}', 'brace-named', [], { player: 'Ada', count: null }))
      .toEqual({ status: 'previewed', text: 'Ada has {count}', replaced: 1, dynamic: 1 });
    expect(previewLocalizedPlaceholders('HP %d, owner %s (%%)', 'python-percent', [8, null]))
      .toEqual({ status: 'previewed', text: 'HP 8, owner %s (%)', replaced: 1, dynamic: 1 });
  });

  it('returns the original text for unknown syntax, missing values or incompatible conversions', () => {
    for (const result of [
      previewLocalizedPlaceholders('Hello {name!r}', 'brace-named', [], { name: 'Ada' }),
      previewLocalizedPlaceholders('Hello {1}', 'brace-indexed', ['Ada']),
      previewLocalizedPlaceholders('HP %d', 'python-percent', ['high']),
      previewLocalizedPlaceholders('unknown {thing}', 'brace-indexed', ['x'])
    ]) {
      expect(result.status).toBe('unknown-format');
      expect(result.text).toMatch(/Hello|HP|unknown/);
    }
  });
});
