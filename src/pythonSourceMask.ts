/**
 * Python source "non-code face" mask: comment tails and string literal
 * contents (triple quotes, escapes, r/b/f prefixes included) are replaced with
 * spaces as a whole, keeping line breaks and line widths. For line-oriented
 * scanning analyzers (engineSpiCodeLens scope recognition, configDataMutation
 * write-site scan) to share — `def onInit` / `ITEMS[1]=2` shapes inside strings/
 * comments are no longer misrecognized, and low-indentation lines inside
 * multi-line strings no longer disturb the indentation stack.
 *
 * Boundary: a per-character state machine masks, it does not parse
 * expressions; a trailing `\` line continuation is not merged (an existing
 * boundary of line-oriented scanners, documented).
 */

/** Replace comment tails and string literals (triple quotes / f prefix included) with spaces as a whole, keeping line breaks */
export function maskPythonNonCode(source: string): string {
  const out = source.split('');
  let i = 0;
  const n = source.length;
  const blank = (idx: number) => {
    if (out[idx] !== '\n' && out[idx] !== '\r') {
      out[idx] = ' ';
    }
  };
  while (i < n) {
    const ch = source[i];
    if (ch === '#') {
      while (i < n && source[i] !== '\n') {
        blank(i);
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {
      i = consumeMaskedString(source, out, i, blank);
      continue;
    }
    i += 1;
  }
  return out.join('');
}

/** Mask the string literal starting at startIdx; returns the index just past the literal (beyond the closing quote) */
function consumeMaskedString(
  source: string,
  out: string[],
  startIdx: number,
  blank: (idx: number) => void
): number {
  const ch = source[startIdx];
  const triple = source.slice(startIdx, startIdx + 3) === ch.repeat(3);
  const quoteLen = triple ? 3 : 1;
  const closer = ch.repeat(quoteLen);
  for (let k = 0; k < quoteLen; k += 1) {
    blank(startIdx + k);
  }
  let i = startIdx + quoteLen;
  const n = source.length;
  while (i < n) {
    if (source[i] === '\\') {
      blank(i);
      if (i + 1 < n) {
        blank(i + 1);
      }
      i += 2;
      continue;
    }
    if (source.slice(i, i + quoteLen) === closer) {
      for (let k = 0; k < quoteLen; k += 1) {
        blank(i + k);
      }
      return i + quoteLen;
    }
    blank(i);
    i += 1;
  }
  return n;
}
