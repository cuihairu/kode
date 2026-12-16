export type LocalizedPlaceholderFormat = 'brace-indexed' | 'brace-named' | 'python-percent';
export type PlaceholderArgument = string | number | boolean | null;

export type LocalizedPlaceholderPreview =
  | { status: 'previewed'; text: string; replaced: number; dynamic: number }
  | { status: 'unknown-format'; text: string; reason: string };

/** Preview only an explicitly selected placeholder grammar; null arguments represent dynamic values. */
export function previewLocalizedPlaceholders(
  source: string,
  format: LocalizedPlaceholderFormat,
  positional: readonly PlaceholderArgument[] = [],
  named: Readonly<Record<string, PlaceholderArgument>> = {}
): LocalizedPlaceholderPreview {
  const fail = (reason: string): LocalizedPlaceholderPreview => ({ status: 'unknown-format', text: source, reason });
  let replaced = 0;
  let dynamic = 0;
  let output = source;
  try {
  if (format === 'brace-indexed') {
    if (/[{}]/.test(source.replace(/\{\d+\}/g, ''))) return fail('unrecognized brace placeholder');
    output = source.replace(/\{(\d+)\}/g, (match, indexText: string) => {
      const index = Number(indexText);
      if (index >= positional.length) throw new RangeError('placeholder argument is missing');
      const value = positional[index];
      if (value === null) { dynamic += 1; return match; }
      replaced += 1;
      return String(value);
    });
  } else if (format === 'brace-named') {
    if (/[{}]/.test(source.replace(/\{[A-Za-z_]\w*\}/g, ''))) return fail('unrecognized named placeholder');
    output = source.replace(/\{([A-Za-z_]\w*)\}/g, (match, name: string) => {
      if (!(name in named)) throw new RangeError(`placeholder '${name}' is missing`);
      const value = named[name];
      if (value === null) { dynamic += 1; return match; }
      replaced += 1;
      return String(value);
    });
  } else {
    const markers = source.match(/%(?:%|s|d|r)/g) ?? [];
    if (source.replace(/%(?:%|s|d|r)/g, '').includes('%')) return fail('unsupported percent placeholder');
    let index = 0;
    output = source.replace(/%(%)|%([sdr])/g, (match, escaped: string | undefined, conversion: string | undefined) => {
      if (escaped) return '%';
      if (index >= positional.length) throw new RangeError('placeholder argument is missing');
      const value = positional[index++];
      if (value === null) { dynamic += 1; return match; }
      if (conversion === 'd' && typeof value !== 'number') throw new TypeError('%d requires a numeric value');
      replaced += 1;
      return String(value);
    });
    if (markers.length < index) return fail('unsupported percent placeholder');
  }
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'placeholder preview failed');
  }
  return { status: 'previewed', text: output, replaced, dynamic };
}
