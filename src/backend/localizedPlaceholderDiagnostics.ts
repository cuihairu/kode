import type { LocalizedPlaceholderFormat } from './localizedPlaceholderPreview';

export interface LocalizedPlaceholderTranslation {
  languageId: string;
  text: string;
}

export type LocalizedPlaceholderDiagnostic =
  | { code: 'placeholder-mismatch'; languageId: string; missing: readonly string[]; extra: readonly string[] }
  | { code: 'argument-count'; expected: number; actual: number };

export type LocalizedPlaceholderCheck =
  | { status: 'checked'; diagnostics: readonly LocalizedPlaceholderDiagnostic[] }
  | { status: 'unknown-format'; reason: string };

function placeholders(text: string, format: LocalizedPlaceholderFormat): string[] | null {
  if (format === 'brace-indexed') {
    if (/[{}]/.test(text.replace(/\{\d+\}/g, ''))) return null;
    return [...text.matchAll(/\{(\d+)\}/g)].map(match => match[1]);
  }
  if (format === 'brace-named') {
    if (/[{}]/.test(text.replace(/\{[A-Za-z_]\w*\}/g, ''))) return null;
    return [...text.matchAll(/\{([A-Za-z_]\w*)\}/g)].map(match => match[1]);
  }
  if (text.replace(/%(?:%|s|d|r)/g, '').includes('%')) return null;
  const values: string[] = [];
  let index = 0;
  for (const match of text.matchAll(/%(%)|%([sdr])/g)) {
    if (match[1]) continue;
    values.push(String(index++));
  }
  return values;
}

function multiset(values: readonly string[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const value of values) result.set(value, (result.get(value) ?? 0) + 1);
  return result;
}

/** Compare placeholders by identity/count, so reordering a translation does not create a mismatch. */
export function checkLocalizedPlaceholderConsistency(
  source: string,
  translations: readonly LocalizedPlaceholderTranslation[],
  format: LocalizedPlaceholderFormat,
  knownArgumentCount?: number
): LocalizedPlaceholderCheck {
  const sourceTokens = placeholders(source, format);
  if (!sourceTokens) return { status: 'unknown-format', reason: 'source uses unsupported placeholder syntax' };
  const expected = multiset(sourceTokens);
  const diagnostics: LocalizedPlaceholderDiagnostic[] = [];
  if (format === 'brace-indexed' && knownArgumentCount !== undefined) {
    const required = sourceTokens.reduce((max, token) => Math.max(max, Number(token) + 1), 0);
    if (required !== knownArgumentCount) diagnostics.push({ code: 'argument-count', expected: required, actual: knownArgumentCount });
  }
  for (const translation of translations) {
    const tokens = placeholders(translation.text, format);
    if (!tokens) return { status: 'unknown-format', reason: `${translation.languageId} uses unsupported placeholder syntax` };
    const actual = multiset(tokens);
    const missing: string[] = [];
    const extra: string[] = [];
    for (const [key, count] of expected) for (let i = actual.get(key) ?? 0; i < count; i += 1) missing.push(key);
    for (const [key, count] of actual) for (let i = expected.get(key) ?? 0; i < count; i += 1) extra.push(key);
    if (missing.length || extra.length) diagnostics.push({ code: 'placeholder-mismatch', languageId: translation.languageId, missing, extra });
  }
  return { status: 'checked', diagnostics };
}
