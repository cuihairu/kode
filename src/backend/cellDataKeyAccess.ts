/**
 * The cellData key-access scan (KSEM-CELL-05 jump/references): landing-point detection and full-text scanning for
 * `self.cellData["key"]` / `self.cellData.get("key")` string-literal keys.
 *
 * The division of labor with cellDataCompletion: completion only cares about the open quote + fragment (mid-typing);
 * this module only accepts fully closed string-literal keys (the landing point must be on the key to jump/reference). Honest
 * boundaries:
 * - the CELL-05 face (jump/references) only takes string-literal keys; dynamic keys (`self.cellData[var]`)/
 *   f-strings/concatenation -> no jump, no references (not statically relatable, never hard-guessed);
 * - the CELL-06/07 faces (read types/aliases) take `rawKey` from parseCellDataKeyAccess
 *   (key=null + keyLiteral=false) and do their own constant resolution; this module never crosses that line;
 * - the lexical mask removes pseudo-accesses inside comments/strings (the same criteria for cross-line triple quotes/docstrings);
 * - key-literal dereferencing supports escapes (\\ \' \" \n \t and other single-character + octal/hex/Unicode;
 *   an illegal escape -> that key is skipped, the key value never rewritten).
 */
import { buildPythonCodeMask, findLineCommentIndex } from './globalDataIndexCore';

/** One cellData key access (a string-literal key, closed). */
export interface CellDataKeyAccessSite {
  /** The dereferenced key (the string-literal value). */
  key: string;
  /** The key content's start column (0-based character column, in-line; quotes excluded). */
  keyStart: number;
  /** One past the key content's end column (0-based, quotes excluded). */
  keyEnd: number;
  /** The line number (0-based). */
  line: number;
  /** The access form: subscript `[..]` or `.get(..)`. */
  kind: 'subscript' | 'get';
}

export interface ParsedKeyAccess {
  /** The dereferenced key (a string literal); non-constant (a variable/number/concatenation) -> null (the caller decides constant resolution). */
  key: string | null;
  /** The key's raw text (inside quotes/parens, trimmed); e.g. `hp`, `k`, `0`. */
  rawKey: string;
  /** Whether the key is a string literal (dereference succeeded). */
  keyLiteral: boolean;
  keyStart: number;
  keyEnd: number;
  /** One past the whole access expression's end column (the scan's advance position). */
  accessEnd: number;
  kind: 'subscript' | 'get';
  /** The get form's second argument (default) text (trimmed); absent/empty -> null. */
  defaultExpr: string | null;
}

/** Each line's start offset across the text (split on `\n`, `\r\n` compatible). */
function lineStartOffsetsOf(text: string): number[] {
  const starts: number[] = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      starts.push(index + 1);
    }
  }
  return starts;
}

/** Whether the whole `[start,start+length)` range is code (mask all zero). */
function spanIsCode(mask: Uint8Array, start: number, length: number): boolean {
  for (let index = start; index < start + length; index += 1) {
    if (mask[index] !== 0) {
      return false;
    }
  }
  return true;
}

/** Skips in-line whitespace, then takes the column. */
function skipWhitespace(lineText: string, from: number): number {
  let index = from;
  while (index < lineText.length && /[ \t]/.test(lineText[index])) {
    index += 1;
  }
  return index;
}

/**
 * Escape-sequence decoding: the character after `\` is resolved per Python literal semantics. Supports single-character escapes
 * (\\ \' \" \n \t \r \a \b \f \v), octal 1-3 digits, hex \xNN, Unicode
 * \uNNNN / \UNNNNNNNN; unsupported/illegal -> null (honestly skipped). next = the last index consumed.
 */
function decodeEscape(text: string, index: number): { value: string; next: number } | null {
  const next = text[index + 1];
  if (next === undefined) {
    return null;
  }
  const simple: Record<string, string> = {
    '\\': '\\',
    "'": "'",
    '"': '"',
    n: '\n',
    t: '\t',
    r: '\r',
    a: '\x07',
    b: '\b',
    f: '\f',
    v: '\x0b'
  };
  if (next in simple) {
    return { value: simple[next], next: index + 1 };
  }
  if (/[0-7]/.test(next)) {
    let octal = '';
    let j = index + 1;
    while (j < text.length && j < index + 4 && /[0-7]/.test(text[j])) {
      octal += text[j];
      j += 1;
    }
    const code = parseInt(octal, 8);
    if (code > 0xff) {
      return null;
    }
    return { value: String.fromCharCode(code), next: j - 1 };
  }
  if (next === 'x') {
    const hex = text.slice(index + 2, index + 4);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
      return null;
    }
    return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 3 };
  }
  if (next === 'u') {
    const hex = text.slice(index + 2, index + 6);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
      return null;
    }
    return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 5 };
  }
  if (next === 'U') {
    const hex = text.slice(index + 2, index + 10);
    if (!/^[0-9a-fA-F]{8}$/.test(hex)) {
      return null;
    }
    return { value: String.fromCodePoint(parseInt(hex, 16)), next: index + 9 };
  }
  return null;
}

/**
 * A string literal (the whole thing `'...'`/`"..."`) -> dereferences the content per its Python value; a non-literal/
 * containing an unescaped same quote/containing an illegal escape -> null. CELL-07's constant-key resolution reuses this (`k = "hp"`).
 */
export function decodeStringLiteral(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2) {
    return null;
  }
  const quote = trimmed[0];
  if ((quote !== "'" && quote !== '"') || trimmed[trimmed.length - 1] !== quote) {
    return null;
  }
  let inner = '';
  for (let index = 1; index < trimmed.length - 1; index += 1) {
    const ch = trimmed[index];
    if (ch === '\\') {
      const decoded = decodeEscape(trimmed, index);
      if (decoded === null) {
        return null;
      }
      inner += decoded.value;
      index = decoded.next;
      continue;
    }
    if (ch === quote) {
      return null;
    }
    inner += ch;
  }
  return inner;
}

/** Trims a range; an empty range -> null. */
function trimSpan(lineText: string, start: number, end: number): { raw: string; lo: number; hi: number } | null {
  let lo = start;
  let hi = end;
  while (lo < hi && /\s/.test(lineText[lo])) {
    lo += 1;
  }
  while (hi > lo && /\s/.test(lineText[hi - 1])) {
    hi -= 1;
  }
  if (lo >= hi) {
    return null;
  }
  return { raw: lineText.slice(lo, hi), lo, hi };
}

/** Finds the matching close paren/bracket from the open column (quote/depth aware); unclosed (cross-line) returns -1. */
function matchCloseParen(lineText: string, openParen: number): number {
  let depth = 0;
  let inString: string | null = null;
  for (let index = openParen; index < lineText.length; index += 1) {
    const ch = lineText[index];
    if (inString) {
      if (ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      inString = ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
      continue;
    }
  }
  return -1;
}

/**
 * Parses the key access inside `[..]` / `.get(..)` following `self.cellData` (or an alias, CELL-07). A string-literal
 * key -> `key` holds the dereferenced value + `keyLiteral: true`; a non-constant key (a variable/number/concatenation/
 * f-string) -> `key: null` + `rawKey` (the caller decides constant resolution, CELL-07);
 * the CELL-05 face (jump/references) only accepts `keyLiteral`. An unclosed `[`/`(` (cross-line) or an empty key
 * segment -> null (not one relatable key access).
 */
export function parseCellDataKeyAccess(lineText: string, from: number): ParsedKeyAccess | null {
  const after = skipWhitespace(lineText, from);
  const ch = lineText[after];
  if (ch === '[') {
    // find the closing `]` (quote/depth aware, same line)
    let depth = 0;
    let inString: string | null = null;
    let close = -1;
    for (let index = after; index < lineText.length; index += 1) {
      const c = lineText[index];
      if (inString) {
        if (c === '\\') {
          index += 1;
          continue;
        }
        if (c === inString) {
          inString = null;
        }
        continue;
      }
      if (c === "'" || c === '"') {
        inString = c;
        continue;
      }
      if (c === '[') {
        depth += 1;
        continue;
      }
      if (c === ']') {
        depth -= 1;
        if (depth === 0) {
          close = index;
          break;
        }
        continue;
      }
    }
    if (close === -1) {
      return null;
    }
    const span = trimSpan(lineText, after + 1, close);
    if (!span) {
      return null;
    }
    const key = decodeStringLiteral(span.raw);
    return {
      key,
      rawKey: span.raw,
      keyLiteral: key !== null,
      keyStart: span.lo + 1,
      keyEnd: span.hi - 1,
      accessEnd: close + 1,
      kind: 'subscript',
      defaultExpr: null
    };
  }
  if (ch === '.') {
    const head = /^\.get[ \t]*\(/.exec(lineText.slice(after));
    if (!head) {
      return null;
    }
    const openParen = after + head[0].length - 1;
    const close = matchCloseParen(lineText, openParen);
    if (close < 0) {
      return null;
    }
    // the first argument: bounded by the first top-level comma or the close paren
    let depth = 0;
    let inString: string | null = null;
    let firstEnd = close;
    for (let index = openParen + 1; index < close; index += 1) {
      const c = lineText[index];
      if (inString) {
        if (c === '\\') {
          index += 1;
          continue;
        }
        if (c === inString) {
          inString = null;
        }
        continue;
      }
      if (c === "'" || c === '"') {
        inString = c;
        continue;
      }
      if (c === '(' || c === '[' || c === '{') {
        depth += 1;
        continue;
      }
      if (c === ')' || c === ']' || c === '}') {
        depth -= 1;
        continue;
      }
      if (depth === 0 && c === ',') {
        firstEnd = index;
        break;
      }
    }
    const span = trimSpan(lineText, openParen + 1, firstEnd);
    if (!span) {
      return null;
    }
    const key = decodeStringLiteral(span.raw);
    // the second argument (default): the text from after the first top-level comma to the close paren; no comma/empty -> null
    let defaultExpr: string | null = null;
    if (firstEnd < close) {
      const defaultRaw = lineText.slice(firstEnd + 1, close).trim();
      defaultExpr = defaultRaw.length > 0 ? defaultRaw : null;
    }
    return {
      key,
      rawKey: span.raw,
      keyLiteral: key !== null,
      keyStart: span.lo + 1,
      keyEnd: span.hi - 1,
      accessEnd: close + 1,
      kind: 'get',
      defaultExpr
    };
  }
  return null;
}

/**
 * Whether the landing point is inside a cellData key string literal (the key content range, both ends included; quotes
 * excluded). Same-line detection; not a self.cellData key access/a dynamic key/unclosed -> null. Pseudo-accesses
 * landing in comments are excluded by the caller via isKeyInsideLineComment (the same criteria as globalData).
 */
export function cellDataKeyAccessAtPosition(
  lineText: string,
  character: number
): { key: string; keyStart: number; keyEnd: number; kind: 'subscript' | 'get' } | null {
  let search = 0;
  while (search < lineText.length) {
    const match = /self\.cellData\b/.exec(lineText.slice(search));
    if (!match) {
      break;
    }
    const receiverStart = search + match.index;
    const receiverEnd = receiverStart + match[0].length;
    const parsed = parseCellDataKeyAccess(lineText, receiverEnd);
    // The key content range [keyStart, keyEnd) (keyEnd = one past the end = the closing quote's column): a landing point on the
    // closing quote/close paren is not key content, no hit. A non-constant key (keyLiteral=false) is never statically
    // related; the CELL-05 jump face only accepts literal keys.
    if (parsed && parsed.key !== null && character >= parsed.keyStart && character < parsed.keyEnd) {
      return { key: parsed.key, keyStart: parsed.keyStart, keyEnd: parsed.keyEnd, kind: parsed.kind };
    }
    search = parsed ? Math.max(parsed.accessEnd, receiverEnd) : receiverEnd;
  }
  return null;
}

/**
 * Full-text scan of cellData string-literal key accesses (reference queries). The lexical mask removes pseudo-accesses
 * inside comments/plain strings/triple-quoted strings; dynamic keys are skipped. Only accesses closed on their own line are collected.
 */
export function scanCellDataKeyAccesses(text: string): CellDataKeyAccessSite[] {
  const mask = buildPythonCodeMask(text);
  const lineStarts = lineStartOffsetsOf(text);
  const lines = text.split(/\r?\n/);
  const sites: CellDataKeyAccessSite[] = [];
  for (let line = 0; line < lines.length; line += 1) {
    const raw = lines[line];
    const lineStart = lineStarts[line] ?? 0;
    let search = 0;
    while (search < raw.length) {
      const match = /self\.cellData\b/.exec(raw.slice(search));
      if (!match) {
        break;
      }
      const receiverStart = search + match.index;
      const receiverEnd = receiverStart + match[0].length;
      // the self.cellData segment must be in the lexical code domain (pseudo-accesses inside comments/strings never enter the index)
      if (!spanIsCode(mask, lineStart + receiverStart, match[0].length)) {
        search = receiverEnd;
        continue;
      }
      const parsed = parseCellDataKeyAccess(raw, receiverEnd);
      // only key !== null enters the index; keyLiteral is a boolean alias, not enough to narrow key's nullability
      if (parsed && parsed.key !== null && parsed.keyLiteral) {
        sites.push({ key: parsed.key, keyStart: parsed.keyStart, keyEnd: parsed.keyEnd, line, kind: parsed.kind });
        search = parsed.accessEnd;
        continue;
      }
      search = parsed ? parsed.accessEnd : receiverEnd;
    }
  }
  return sites;
}

/**
 * The in-line comment check before the landing point (the same criteria as globalData): a `#` outside quotes existing
 * before the key's start means a pseudo-access inside a comment; the provider uses this to exclude it.
 */
export function isCellDataKeyInsideLineComment(lineText: string, keyStart: number): boolean {
  const commentAt = findLineCommentIndex(lineText);
  return commentAt !== -1 && commentAt < keyStart;
}
