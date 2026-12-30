// SRC-003 (phase 1): globalDataIndex.ts's pure-logic face (key normalization / lexical mask / access scan /
// function return / value-type inference, originally 25..1374) moved out. Pure move: region text untouched, no
// vscode/path/fs dependency, only perf_hooks timing; lifecycle classes are imported back through this module,
// and public exports keep existing import paths via re-export in globalDataIndex.ts (consumers
// unchanged).
import { performance } from 'perf_hooks';

/** KBEngine module-level cross-process data dictionary name (the receiver must be an already-imported kbe alias) */
export const KBENGINE_DATA_DICTS = ['globalData', 'baseAppData', 'cellAppData'] as const;
export type KbeDataDictName = (typeof KBENGINE_DATA_DICTS)[number];

/** One dictionary-key access (single-line convention; not taken when spanning lines or brackets unclosed) */
export interface KbeDataDictAccess {
  dict: KbeDataDictName;
  /**
   * Normalized key signature: literal → original value, identifier → name, computed key → literal skeleton + `*`;
   * null while a function-call key is unresolved (no resolver query face); callFn is set then.
   */
  keySignature: string | null;
  /**
   * The called function's name when the key is a pure function-call form `Fn(args)` (set for both resolved records and
   * marker records); resolver-less (query face) marker records use it to recognize call keys and resolve on the spot.
   */
  callFn?: string;
  /** Line number (0-based) */
  line: number;
  /** Key expression start column (0-based, within the line) */
  keyStart: number;
  /** One column past the key expression's end */
  keyEnd: number;
  kind: 'write' | 'read' | 'delete';
  /** Raw RHS text of the write point (null for augmented assignment / no value) */
  valueText: string | null;
  /**
   * Raw DEFAULT text of a `.get(KEY, DEFAULT)` read point (KSEM-DATA-04: a read point's effective
   * type = write-point type union ∪ default type); unset for non-get read points / write points.
   */
  defaultText?: string | null;
  /** One column past the access expression's end (write point = RHS end, read point = `]`/`)` end); inlay/hover marker position */
  exprEnd: number;
}

/** One access point hit by an index query (with file) */
export interface KbeDataDictSite extends KbeDataDictAccess {
  file: string;
}

const DATA_DICT_PATTERN = new RegExp(`(\\w+)\\.(${KBENGINE_DATA_DICTS.join('|')})\\b`, 'g');

/** Chunk size for the sync-mask wrapper (output byte-identical to unchunked; only bounds per-segment time) */
const MASK_CHUNK = 1 << 20;

/**
 * AUD-076 (R4-F11): edit-path scheduling budget —
 * - `EDIT_ASYNC_THRESHOLD_BYTES`: documents over this byte count switch to an async budgeted rescan
 *   (one sync full scan of a large file blocks the host repeatedly; audit measured 292ms for one file);
 *   regular small files within budget keep sync refresh (immediately consistent, no scheduling latency).
 * - `EDIT_SCAN_LINE_SLICE`: rows per async-scan slice (mask + row scan slice).
 * - `EDIT_COMMIT_ACCESS_SLICE`: accesses per async inverted-index commit slice (removal + addition).
 */
const EDIT_ASYNC_THRESHOLD_BYTES = 64 * 1024;
const EDIT_SCAN_LINE_SLICE = 4000;
const EDIT_COMMIT_ACCESS_SLICE = 8000;

/** Yield one host macrotask tick (same as the cold scan) */
const yieldToHost = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve));

/** Augmented-assignment operators (count as write points, but value type is not inferable); longer operators first to prevent prefix truncation */
const AUGMENTED_ASSIGN_OPS = [
  '**=', '//=', '<<=', '>>=',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '@='
].sort((a, b) => b.length - a.length);

const NUMERIC_PATTERN = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** Bare identifier (static-constant resolution slot for keys: not a numeric literal; KODE-DICTTYPE-001 also consumes) */
export const IDENTIFIER_PATTERN = /^[A-Za-z_]\w*$/;

/**
 * Module-level static constant binding (KSEM-DATA-02): flush-left `NAME = "literal"` / annotated
 * `NAME: str = "literal"`. Multiple assignments to one name: all values equal → that value; conflicting values → null
 * (conditional branch order is statically unknowable, so no guessing of the runtime final value); an RHS that is not one string-literal segment
 * (f-string/concatenation/call/reference) is not bound (dynamic, unresolved). Indented assignments (function/
 * class bodies) are not module scope and are not collected — class-constant resolution needs class-scope tracking, not on this face.
 */
export function extractModuleConstantBindings(text: string): Map<string, string | null> {
  const bindings = new Map<string, string[]>();
  for (const lineText of text.split(/\r?\n/)) {
    const match = /^([A-Za-z_]\w*)\s*(?::[^=]*)?=\s*(\S.*)$/.exec(lineText);
    if (!match) {
      continue;
    }
    const rhs = match[2].replace(/\s+#.*$/, '').trim();
    const literal = matchStringLiteral(rhs);
    if (literal === null) {
      continue;
    }
    const values = bindings.get(match[1]) ?? [];
    values.push(literal);
    bindings.set(match[1], values);
  }
  const resolved = new Map<string, string | null>();
  for (const [name, values] of bindings) {
    resolved.set(name, values.every(value => value === values[0]) ? values[0] : null);
  }
  return resolved;
}

/**
 * Bare-identifier key static-constant resolution (KSEM-DATA-02 acceptance sentence "static constants resolve against their real bindings,
 * never treating same-named identifiers as one key value"): the key expression is a bare identifier and this file's module-level binding
 * value is determined (all equal) → resolve to the bound value (two files each binding `KEY` to a different literal → two
 * different key families, no longer merged into one family by identifier name); no binding / conflicting binding / not a bare identifier →
 * the original signature (identifier name, current semantics).
 */
function resolveIdentifierSignature(
  signature: string,
  rawKey: string,
  bindings?: ReadonlyMap<string, string | null>
): string {
  if (!bindings || !IDENTIFIER_PATTERN.test(rawKey.trim())) {
    return signature;
  }
  return bindings.get(signature) ?? signature;
}

/**
 * Normalized key signature. Exact forms (unquoted string literal / identifier / numeric literal) → original text;
 * f-string and top-level `+` concatenation (at least one literal segment) → literal skeleton + `*` wildcard
 * (f"SERVER_{id}" → SERVER_*, "A"+str(x)+"B" → A*B); fully dynamic / complex expressions
 * → null (not indexed, no hard guessing).
 */
export function normalizeKeySignature(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const literal = matchStringLiteral(trimmed);
  if (literal !== null) {
    return literal;
  }
  if (/^[A-Za-z_]\w*$/.test(trimmed) || NUMERIC_PATTERN.test(trimmed)) {
    return trimmed;
  }
  const fstring = matchFStringSignature(trimmed);
  if (fstring !== null) {
    return fstring;
  }
  return matchConcatSignature(trimmed);
}

/**
 * Escape-sequence decoding (AUD-067): the one character after `\` is decoded per Python literal semantics.
 * Supports single-character escapes (\\ \' \" \n \t \r \a \b \f \v), octal 1-3 digits
 * (\0-\377), hex \xNN, Unicode \uNNNN / \UNNNNNNNN; unsupported/illegal
 * escapes → null (skipped as-is, key value not rewritten). next = last consumed index.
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
    while (j < text.length - 1 && j < index + 4 && /[0-7]/.test(text[j])) {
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
 * One-segment string literal → content unquoted per its Python value (AUD-067); not a literal / contains an unescaped
 * same-quote / contains an unsupported escape → null. Supported prefixes: bare quotes (ordinary escapes) and r/R (raw,
 * backslashes kept, only `\` still prevents the next quote from closing, same as Python); b/B/u/U/f prefixes
 * are not handled here (each goes through byte/Unicode/f-string handling or is skipped as-is).
 */
export function matchStringLiteral(text: string): string | null {
  const head = /^([rR]?)(['"])/.exec(text);
  if (!head) {
    return null;
  }
  const raw = head[1] !== '';
  const quote = head[2];
  if (text.length < 2 || text[text.length - 1] !== quote) {
    return null;
  }
  let inner = '';
  for (let index = head[0].length; index < text.length - 1; index += 1) {
    const ch = text[index];
    if (ch === '\\') {
      if (raw) {
        if (index + 1 >= text.length - 1) {
          return null;
        }
        inner += '\\';
        inner += text[index + 1];
        index += 1;
        continue;
      }
      const decoded = decodeEscape(text, index);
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

/** f-string → literal skeleton, each {interpolation} folds to `*`; non-f-string → null */
function matchFStringSignature(text: string): string | null {
  if (!/^[fF]['"]/.test(text) || text.length < 3 || text[text.length - 1] !== text[1]) {
    return null;
  }
  const inner = text.slice(2, -1);
  let skeleton = '';
  let index = 0;
  while (index < inner.length) {
    const ch = inner[index];
    if (ch === '{' && inner[index + 1] === '{') {
      skeleton += '{';
      index += 2;
      continue;
    }
    if (ch === '}' && inner[index + 1] === '}') {
      skeleton += '}';
      index += 2;
      continue;
    }
    if (ch === '{') {
      let depth = 1;
      let scan = index + 1;
      while (scan < inner.length && depth > 0) {
        if (inner[scan] === '{') {
          depth += 1;
        } else if (inner[scan] === '}') {
          depth -= 1;
        }
        scan += 1;
      }
      skeleton += '*';
      index = scan;
      continue;
    }
    skeleton += ch;
    index += 1;
  }
  return skeleton;
}

/**
 * Top-level `+` concatenation → per-segment signature: literal/f-string segments emit content, other segments (identifiers/
 * str(...) etc.) fold to `*`; valid only with at least one literal segment (fully dynamic cannot be reliably correlated).
 */
function matchConcatSignature(text: string): string | null {
  const parts = splitTopLevelPlus(text);
  if (parts.length < 2) {
    return null;
  }
  const emitted: string[] = [];
  let literalSegments = 0;
  for (const part of parts) {
    const piece = part.trim();
    const literal = matchStringLiteral(piece);
    if (literal !== null) {
      emitted.push(literal);
      literalSegments += 1;
      continue;
    }
    const fstring = matchFStringSignature(piece);
    if (fstring !== null) {
      emitted.push(fstring);
      literalSegments += 1;
      continue;
    }
    if (NUMERIC_PATTERN.test(piece)) {
      emitted.push(piece);
      literalSegments += 1;
      continue;
    }
    emitted.push('*');
  }
  if (literalSegments === 0) {
    return null;
  }
  return emitted.join('');
}

// KODE-DICTTYPE-001: exported for the ordinary-dict core module so both
// faces parse accesses through the exact same helpers (single judgment chain).
export interface KeySpan {
  keyRaw: string;
  keyStart: number;
  keyEnd: number;
}

export interface SubscriptParse extends KeySpan {
  kind: 'write' | 'read';
  valueText: string | null;
  exprEnd: number;
}

/** One column past the access expression's end (write point = RHS end, read point = `]`/`)` end); inlay/hover marker position */
export type AccessSpan = KeySpan & { exprEnd: number };

/** Take the column after skipping inline whitespace */
function skipWhitespace(lineText: string, from: number): number {
  let index = from;
  while (index < lineText.length && /[ \t]/.test(lineText[index])) {
    index += 1;
  }
  return index;
}

/**
 * `[KEY]` subscript access: the closing `]` must be on the same line (depth counter, not counted inside strings); after `]`
 * comes `=` (not `==`) for a write point (RHS is the same-line remainder); augmented assignment counts as a write with no value text,
 * everything else is a read point.
 */
export function parseSubscriptAccess(lineText: string, openBracket: number): SubscriptParse | null {
  let depth = 0;
  let inString: string | null = null;
  let close = -1;
  for (let index = openBracket; index < lineText.length; index += 1) {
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
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth < 0) {
        return null;
      }
      if (depth === 0 && ch === ']') {
        close = index;
        break;
      }
    }
  }
  if (close === -1) {
    return null;
  }
  const span = trimSpan(lineText, openBracket + 1, close);
  if (!span) {
    return null;
  }
  const after = skipWhitespace(lineText, close + 1);
  const nextChar = lineText[after];
  if (nextChar === '=' && lineText[after + 1] !== '=') {
    // RHS strips trailing comments (`#` inside quotes is not a comment); valueText = the comment-stripped, whitespace-stripped original,
    // exprEnd = one column past the value expression's end (inlay marker position)
    const raw = lineText.slice(after + 1);
    const commentAt = findLineCommentIndex(raw);
    const valueText = (commentAt >= 0 ? raw.slice(0, commentAt) : raw).trim() || null;
    const valueStart = valueText !== null ? raw.indexOf(valueText) : -1;
    return {
      ...span,
      kind: 'write',
      valueText,
      exprEnd: valueText !== null && valueStart >= 0 ? after + 1 + valueStart + valueText.length : close + 1
    };
  }
  if (AUGMENTED_ASSIGN_OPS.some(op => lineText.startsWith(op, after))) {
    return { ...span, kind: 'write', valueText: null, exprEnd: close + 1 };
  }
  return { ...span, kind: 'read', valueText: null, exprEnd: close + 1 };
}

/** Find the matching close bracket from the open-bracket column (quote/depth aware); returns -1 when unclosed (spans lines) */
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
 * `.get(KEY[, default])` read point: the first actual argument is the key (bounded by the first top-level comma or close bracket),
 * not taken when brackets stay unclosed (spans lines); with a top-level comma, the trimmed text from after the comma to the close bracket is
 * default (KSEM-DATA-04: read-point effective type union ∪ default type; when absent, default not taken is
 * null). exprEnd = one column past the close bracket's end (inlay/hover marker position).
 */
export function parseGetAccess(
  lineText: string,
  from: number
): (AccessSpan & { defaultText: string | null }) | null {
  const head = /^\.get[ \t]*\(/.exec(lineText.slice(from));
  if (!head) {
    return null;
  }
  const openParen = from + head[0].length - 1;
  const close = matchCloseParen(lineText, openParen);
  if (close < 0) {
    return null;
  }
  let depth = 0;
  let inString: string | null = null;
  let firstComma = -1;
  let secondComma = -1;
  for (let index = openParen + 1; index < close; index += 1) {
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
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      continue;
    }
    if (depth === 0 && ch === ',') {
      if (firstComma < 0) {
        firstComma = index;
      } else if (secondComma < 0) {
        secondComma = index;
        break;
      }
    }
  }
  const span = trimSpan(lineText, openParen + 1, firstComma < 0 ? close : firstComma);
  if (!span) {
    return null;
  }
  // default = the second argument (from the first top-level comma to the next top-level comma / close bracket); an over-argument form takes only the second
  const defaultText =
    firstComma >= 0
      ? trimSpan(lineText, firstComma + 1, secondComma < 0 ? close : secondComma)?.keyRaw ?? null
      : null;
  return { ...span, defaultText, exprEnd: close + 1 };
}

/** Trim both ends of a range; an empty range → null */
export function trimSpan(lineText: string, start: number, end: number): KeySpan | null {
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
  return { keyRaw: lineText.slice(lo, hi), keyStart: lo, keyEnd: hi };
}

/**
 * Lexical classification mask (AUD-065): each character is annotated 0 = code / 1 = string / 2 = comment, for the scanner
 * to drop fake accesses inside comments, ordinary strings and triple-quoted strings (including multi-line docstrings).
 * Supports single/double-quoted literals and `'''`/`"""` triple-quoted literals; inside a string `\` skips the next
 * character (including `\<newline>` line continuation); outside quotes `#` to end of line is a comment. Literal prefixes
 * (r/b/f/u) do not affect the mask — the prefix character stays in the code domain; only at the quote does it enter the string.
 */
/** Resumable state of the mask scan (string/comment continuing across chunks). */
interface MaskState {
  inString: { quote: string; triple: boolean } | null;
  index: number;
}

/**
 * Continue writing the lexical mask from state.index to `end` (including state continuation). Chunked calls produce output byte-identical
 * to one-shot `buildPythonCodeMask` — only the iteration sequence is segmented at `end`,
 * each segment carrying the inString state; comment/triple-quote fast-forward may pass `end`, and the next chunk resumes from there.
 */
function extendPythonCodeMask(
  text: string,
  mask: Uint8Array,
  state: MaskState,
  end: number
): void {
  let inString = state.inString;
  let index = state.index;
  for (; index < end && index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      mask[index] = 1;
      if (ch === '\\') {
        if (index + 1 < text.length) {
          mask[index + 1] = 1;
          index += 1;
        }
        continue;
      }
      if (inString.triple) {
        if (text.startsWith(inString.quote, index)) {
          mask[index + 1] = 1;
          mask[index + 2] = 1;
          index += 2;
          inString = null;
        }
      } else if (ch === inString.quote) {
        inString = null;
      }
      continue;
    }
    if (ch === '#') {
      for (let j = index; j < text.length && text[j] !== '\n'; j += 1) {
        mask[j] = 2;
      }
      while (index < text.length && text[index] !== '\n') {
        index += 1;
      }
      index -= 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const triple = text.startsWith(ch.repeat(3), index);
      inString = { quote: ch, triple };
      mask[index] = 1;
      if (triple) {
        mask[index + 1] = 1;
        mask[index + 2] = 1;
        index += 2;
      }
      continue;
    }
    mask[index] = 0;
  }
  state.inString = inString;
  state.index = index;
}

let recentCodeMask: { text: string; mask: Uint8Array } | undefined;

export function buildPythonCodeMask(text: string): Uint8Array {
  if (recentCodeMask?.text === text) return recentCodeMask.mask.slice();
  const mask = new Uint8Array(text.length);
  const state: MaskState = { inString: null, index: 0 };
  while (state.index < text.length) {
    extendPythonCodeMask(text, mask, state, Math.min(state.index + MASK_CHUNK, text.length));
  }
  if (text.length <= 512 * 1024) recentCodeMask = { text, mask: mask.slice() };
  return mask;
}

/** Whether the whole `[start,start+length)` span is code (mask all 0) */
function spanIsCode(mask: Uint8Array, start: number, length: number): boolean {
  for (let index = start; index < start + length; index += 1) {
    if (mask[index] !== 0) {
      return false;
    }
  }
  return true;
}

/** Start offset of every line in the full text (split on `\n`, tolerating `\r\n`) */
function lineStartOffsets(text: string): number[] {
  const starts: number[] = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      starts.push(index + 1);
    }
  }
  return starts;
}

/**
 * Full-text scan of dictionary-key accesses: the receiver must be an already-imported kbe alias (non-`alias.dict` is
 * not recognized); if a `.` precedes the alias (e.g. x.KBEngine.globalData) it is treated as a property chain and not taken over, with the
 * same guard as resolveKbeAccessAtPosition. Accesses whose key-signature normalization fails (fully dynamic / complex
 * expressions) are skipped. AUD-065: only accesses in the lexical code domain are collected — fake write/read points inside
 * comments, ordinary strings, triple-quoted strings do not enter the index; real subscripts and get's string keys are collected as usual.
 */
/**
 * Scan single-line dictionary-key accesses (lineOffset = the line's start offset in the full text); shared by the sync and
 * sliced scans. When resolveCallKey is provided, a function-call key `Fn(args)` is expanded per the current resolved
 * signature, signature by signature (one access point may hold several records); without a resolver (query face) the record is kept as a callFn
 * marker record, and the provider resolves on the spot. onCallKey is called whether or not it resolves (dependency tracking).
 */
function scanLineDictAccesses(
  lineText: string,
  line: number,
  lineOffset: number,
  aliases: Set<string>,
  mask: Uint8Array,
  accesses: KbeDataDictAccess[],
  resolveCallKey?: (fn: string) => string[] | null,
  onCallKey?: (fn: string) => void,
  bindings?: ReadonlyMap<string, string | null>
): void {
  DATA_DICT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DATA_DICT_PATTERN.exec(lineText)) !== null) {
    if (!aliases.has(match[1])) {
      continue;
    }
    // A '.' precedes the alias (x.KBEngine.globalData / self.kbe) → property access, not module access
    if (match.index > 0 && lineText[match.index - 1] === '.') {
      continue;
    }
    // Lexical context: the whole alias.dict span must be code; fake accesses inside comments/strings do not enter the index
    if (!spanIsCode(mask, lineOffset + match.index, match[0].length)) {
      continue;
    }
    const dict = match[2] as KbeDataDictName;
    const after = skipWhitespace(lineText, match.index + match[0].length);
    // KSEM-DATA-04: `del alias.dict[...]` delete point (inline `del` token prefix; `del
    // x.get(k)` illegal syntax is not judged — the .get arm never lands delete). The lexical mask already removes fake del inside comments/
    // strings (the access span must be code).
    const isDelete = /(?:^|[^\w])del[ \t]+$/.test(lineText.slice(0, match.index));
    const push = (
      span: AccessSpan,
      kind: 'write' | 'read' | 'delete',
      valueText: string | null,
      defaultText?: string | null
    ): void => {
      const keySignature = normalizeKeySignature(span.keyRaw);
      if (keySignature !== null) {
        accesses.push({
          dict,
          keySignature: resolveIdentifierSignature(keySignature, span.keyRaw, bindings),
          line,
          keyStart: span.keyStart,
          keyEnd: span.keyEnd,
          kind,
          valueText,
          defaultText,
          exprEnd: span.exprEnd
        });
        return;
      }
      // Normalization failed: only pure function-call forms go through call-key resolution; other complex keys (e.g. data[k]) are not indexed
      const callForm = matchCallForm(span.keyRaw);
      if (!callForm) {
        return;
      }
      onCallKey?.(callForm.fn);
      if (resolveCallKey) {
        const sigs = resolveCallKey(callForm.fn);
        if (sigs !== null) {
          for (const sig of sigs) {
            accesses.push({
              dict,
              keySignature: sig,
              callFn: callForm.fn,
              line,
              keyStart: span.keyStart,
              keyEnd: span.keyEnd,
              kind,
              valueText,
              defaultText,
              exprEnd: span.exprEnd
            });
          }
        }
        return;
      }
      // No resolver on the query face: keep a marker record (key signature null + callFn), the provider resolves the signature on the spot
      accesses.push({
        dict,
        keySignature: null,
        callFn: callForm.fn,
        line,
        keyStart: span.keyStart,
        keyEnd: span.keyEnd,
        kind,
        valueText,
        defaultText,
        exprEnd: span.exprEnd
      });
    };
    if (lineText[after] === '[') {
      const subscript = parseSubscriptAccess(lineText, after);
      if (subscript) {
        push(subscript, isDelete ? 'delete' : subscript.kind, isDelete ? null : subscript.valueText);
      }
      continue;
    }
    const getCall = parseGetAccess(lineText, after);
    if (getCall) {
      push(getCall, 'read', null, getCall.defaultText);
    }
  }
}

export function findKbeDataDictAccesses(
  text: string,
  aliases: Set<string>,
  resolveCallKey?: (fn: string) => string[] | null,
  onCallKey?: (fn: string) => void,
  bindings?: ReadonlyMap<string, string | null>
): KbeDataDictAccess[] {
  if (aliases.size === 0) {
    return [];
  }
  const mask = buildPythonCodeMask(text);
  const lineStarts = lineStartOffsets(text);
  const accesses: KbeDataDictAccess[] = [];
  // Module-constant bindings default to this full text (a full-text scan = the same file); per-line-scan callers
  // (inlay viewport lines) pass the full-text binding explicitly; a single-line self-check has no module-level assignment face
  const moduleBindings = bindings ?? extractModuleConstantBindings(text);
  const lines = text.split(/\r?\n/);
  for (let line = 0; line < lines.length; line += 1) {
    scanLineDictAccesses(
      lines[line],
      line,
      lineStarts[line] ?? 0,
      aliases,
      mask,
      accesses,
      resolveCallKey,
      onCallKey,
      moduleBindings
    );
  }
  return accesses;
}

/** Sliced-scan statistics (AUD-076: the largest execution slice for tests and diagnostics) */
export interface SlicedScanStats {
  sliceCount: number;
  maxSliceMs: number;
}

/**
 * AUD-076 (R4-F11): budgeted sliced scan — the mask and row scan share one streaming traversal (the streaming
 * mask is enough for this row: spanIsCode only queries this row's range), every `EDIT_SCAN_LINE_SLICE`
 * rows yield one macrotask tick; between slices `isCancelled` is re-checked, and on cancel the whole result is abandoned
 * (old result dropped, rescanned by the newest generation). The output is item-for-item identical to the sync `findKbeDataDictAccesses`
 * (same per-row body + same chunked mask).
 */
export async function findKbeDataDictAccessesSliced(
  text: string,
  aliases: Set<string>,
  isCancelled: () => boolean,
  lineSlice = EDIT_SCAN_LINE_SLICE,
  resolveCallKey?: (fn: string) => string[] | null,
  onCallKey?: (fn: string) => void,
  bindings?: ReadonlyMap<string, string | null>
): Promise<{ accesses: KbeDataDictAccess[] | null } & SlicedScanStats> {
  if (aliases.size === 0) {
    return { accesses: [], sliceCount: 0, maxSliceMs: 0 };
  }
  const moduleBindings = bindings ?? extractModuleConstantBindings(text);
  const mask = new Uint8Array(text.length);
  const maskState: MaskState = { inString: null, index: 0 };
  const accesses: KbeDataDictAccess[] = [];
  let offset = 0;
  let line = 0;
  let sliceCount = 0;
  let maxSliceMs = 0;
  while (offset < text.length) {
    const sliceStartedAt = performance.now();
    const sliceStart = offset;
    // Slice end = count lineSlice newlines forward (including the trailing newline); the last slice runs to end of text
    for (let i = 0; i < lineSlice && offset < text.length; i += 1) {
      const nl = text.indexOf('\n', offset);
      offset = nl === -1 ? text.length : nl + 1;
    }
    extendPythonCodeMask(text, mask, maskState, offset);
    let cursor = sliceStart;
    while (cursor < offset) {
      const nl = text.indexOf('\n', cursor);
      const lineEnd = nl === -1 ? text.length : nl;
      let lineText = text.slice(cursor, lineEnd);
      if (lineText.endsWith('\r')) {
        lineText = lineText.slice(0, -1);
      }
      scanLineDictAccesses(lineText, line, cursor, aliases, mask, accesses, resolveCallKey, onCallKey, moduleBindings);
      line += 1;
      cursor = lineEnd + 1;
    }
    sliceCount += 1;
    maxSliceMs = Math.max(maxSliceMs, performance.now() - sliceStartedAt);
    if (isCancelled()) {
      return { accesses: null, sliceCount, maxSliceMs };
    }
    await yieldToHost();
  }
  return { accesses, sliceCount, maxSliceMs };
}

/**
 * Returns the access when the landing point hits an access's key-expression range (both ends inclusive); used by the provider to locate.
 * When locating per line, pass the owning file's module-constant bindings explicitly — a bare-identifier key's signature must match the
 * index side (full-text binding resolution), otherwise the query signature cannot find the resolved key families by identifier name.
 */
export function getKbeDataDictAccessAtPosition(
  lineText: string,
  character: number,
  aliases: Set<string>,
  bindings?: ReadonlyMap<string, string | null>
): KbeDataDictAccess | null {
  for (const access of findKbeDataDictAccesses(lineText, aliases, undefined, undefined, bindings)) {
    if (character >= access.keyStart && character <= access.keyEnd) {
      return access;
    }
  }
  return null;
}

/** Rescan that line, locating the alias.dict hit span aligned with the access key range */
function findAliasDictSpanForAccess(
  lineText: string,
  access: KbeDataDictAccess
): { start: number; length: number } | null {
  DATA_DICT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DATA_DICT_PATTERN.exec(lineText)) !== null) {
    if (match[2] !== access.dict) {
      continue;
    }
    const after = skipWhitespace(lineText, match.index + match[0].length);
    if (lineText[after] === '[') {
      const subscript = parseSubscriptAccess(lineText, after);
      if (subscript && subscript.keyStart === access.keyStart) {
        return { start: match.index, length: match[0].length };
      }
    } else {
      const getCall = parseGetAccess(lineText, after);
      if (getCall && getCall.keyStart === access.keyStart) {
        return { start: match.index, length: match[0].length };
      }
    }
  }
  return null;
}

/**
 * AUD-066: query-source lexical-context validation. Returns the access when the landing point hits a dictionary-key access and its alias.dict
 * span is inside the full-text lexical code domain (fake accesses inside cross-line triple quotes, outer strings, comments are always null;
 * real subscripts and get's string keys are allowed). Called before the provider's cold lookup, ensuring
 * fake accesses inside outer strings/comments never start a full index build and never return definitions/references.
 */
export function getDataDictAccessInCodeContext(
  documentText: string,
  line: number,
  character: number,
  aliases: Set<string>,
  bindings?: ReadonlyMap<string, string | null>
): KbeDataDictAccess | null {
  const lineStart = lineStartOffsets(documentText)[line];
  if (lineStart === undefined) {
    return null;
  }
  const rawLine = documentText.slice(lineStart).split(/\r?\n/, 1)[0];
  // Query signature uses the same convention as the index side: bare-identifier keys resolve against this file's module-constant bindings
  const moduleBindings = bindings ?? extractModuleConstantBindings(documentText);
  const access = getKbeDataDictAccessAtPosition(rawLine, character, aliases, moduleBindings);
  if (!access) {
    return null;
  }
  const aliasSpan = findAliasDictSpanForAccess(rawLine, access);
  if (!aliasSpan) {
    return null;
  }
  const mask = buildPythonCodeMask(documentText);
  return spanIsCode(mask, lineStart + aliasSpan.start, aliasSpan.length) ? access : null;
}

/** Shared-data-key completion context (KSEM-DATA-02: list this domain's known keys at the key position) */
export interface DataDictKeyCompletionContext {
  /** Target shared-data domain (globalData/baseAppData/cellAppData) */
  dict: KbeDataDictName;
  /** The typed fragment inside the quotes (no quote or backslash inside the fragment; empty when the cursor just passed `[`/`.get(`) */
  partial: string;
  /** The fragment's first column (start of the replacement range, excluding the quotes) */
  replaceStart: number;
}

/**
 * Data-dictionary key-position context (KSEM-DATA-02, same convention as cellData key positions):
 * `alias.globalData["fragment` / `alias.globalData.get("fragment` / cursor just passed `[`
 * / `.get(`. The receiver must be an already-imported kbe alias prefix (not the `x.KBEngine.globalData`
 * property chain, same guard as the scanner); unquoted fragments (empty range) and not-yet-opened key positions also return
 * context (the insertion position is right after the quote).
 */
export function dataDictKeyCompletionContext(
  lineText: string,
  character: number,
  aliases: ReadonlySet<string>
): DataDictKeyCompletionContext | null {
  const text = lineText.slice(0, character);
  // The alias comes from import resolution (a Python identifier, no regex metacharacters)
  for (const alias of aliases) {
    const quoted = new RegExp(
      `(?:^|[^.\\w])${alias}\\.(globalData|baseAppData|cellAppData)\\s*(?:\\[\\s*|\\.get\\s*\\(\\s*)(["'])([^"'\\\\]*)$`
    );
    const bare = new RegExp(
      `(?:^|[^.\\w])${alias}\\.(globalData|baseAppData|cellAppData)\\s*(?:\\[\\s*|\\.get\\s*\\(\\s*)$`
    );
    const quotedMatch = quoted.exec(text);
    if (quotedMatch) {
      return {
        dict: quotedMatch[1] as KbeDataDictName,
        partial: quotedMatch[3],
        replaceStart: character - quotedMatch[3].length
      };
    }
    const bareMatch = bare.exec(text);
    if (bareMatch) {
      return { dict: bareMatch[1] as KbeDataDictName, partial: '', replaceStart: character };
    }
  }
  return null;
}

/** The first inline `#` comment column outside quotes; returns -1 when no comment (`#` inside quotes is a literal, not counted).
 * Lets the scanner strip RHS trailing comments and the provider exclude fake accesses inside comments.
 */
export function findLineCommentIndex(lineText: string, from = 0): number {
  let inString: string | null = null;
  for (let index = from; index < lineText.length; index += 1) {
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
    if (ch === '#') {
      return index;
    }
  }
  return -1;
}

/** A `#` outside quotes before the key start means a fake access inside a comment (used by the provider to exclude) */
export function isKeyInsideLineComment(lineText: string, keyStart: number): boolean {
  const commentAt = findLineCommentIndex(lineText);
  return commentAt !== -1 && commentAt < keyStart;
}

/**
 * Whether the key expression is a pure function-call form `Fn(args)` (the whole thing is the call, nothing left after it).
 * Returns the called function's name; otherwise null. For function-call key recognition and resolution (also the fallback after
 * f-string/concatenation normalization fails).
 */
function matchCallForm(raw: string): { fn: string } | null {
  const trimmed = raw.trim();
  const head = /^([A-Za-z_]\w*)[ \t]*\(/.exec(trimmed);
  if (!head) {
    return null;
  }
  const fn = head[1];
  const open = head[0].length - head[1].length;
  const close = matchCloseParen(trimmed, open);
  if (close < 0 || trimmed.slice(close + 1).trim() !== '') {
    return null;
  }
  return { fn };
}

/**
 * Extract the return-expression list of every module-level `def Fn(...)` in the full text (Fn → expression list,
 * dropping `return None`/bare return; nested def bodies are skipped entirely — closure functions cannot be called by name at
 * module level and are not on the call-key resolution face; fake def/return inside comments and strings are removed by the lexical
 * mask, same convention as the index scan). Used for cross-file static resolution of the function-call key `Fn(args)`.
 */
export function extractFunctionReturns(text: string): Map<string, string[]> {
  // Fast path: the full text has no `def` word (a def inside strings/comments also counts as a hit, only affecting whether the
  // slow path runs) → there can be no function definitions, skipping the full-text lexical mask (large-file interaction budget)
  if (!/(^|\W)def(\W|$)/.test(text)) {
    return new Map();
  }
  const mask = buildPythonCodeMask(text);
  const lineStarts = lineStartOffsets(text);
  const lines = text.split(/\r?\n/);
  const result = new Map<string, string[]>();
  const pushReturn = (fn: string, expr: string): void => {
    const list = result.get(fn) ?? [];
    list.push(expr);
    result.set(fn, list);
  };
  let line = 0;
  while (line < lines.length) {
    const raw = lines[line];
    const lineStart = lineStarts[line] ?? 0;
    const defMatch = /^(\s*)(?:async\s+)?def[ \t]+([A-Za-z_]\w*)[ \t]*\(/.exec(raw);
    if (defMatch) {
      const kwIndex = raw.indexOf('def', defMatch[1].length);
      if (spanIsCode(mask, lineStart + kwIndex, 3)) {
        const fn = defMatch[2];
        const defIndent = defMatch[1].length;
        // Same-line return (`def f(): return expr` single-line form; the header colon sits after the parameter list's
        // close bracket, the first flush-left token)
        const openParen = defMatch[0].length - 1;
        const closeParen = matchCloseParen(raw, openParen);
        if (closeParen >= 0) {
          const colon = raw.indexOf(':', closeParen + 1);
          if (colon >= 0) {
            const inlineRet = /^(\s*)return\b(.*)$/.exec(raw.slice(colon + 1));
            if (inlineRet) {
              const exprRaw = inlineRet[2];
              const commentAt = findLineCommentIndex(exprRaw);
              const expr = (commentAt >= 0 ? exprRaw.slice(0, commentAt) : exprRaw).trim();
              if (expr.length > 0 && expr !== 'None') {
                pushReturn(fn, expr);
              }
            }
          }
        }
        let cursor = line + 1;
        while (cursor < lines.length) {
          const bodyRaw = lines[cursor];
          if (bodyRaw.trim().length === 0) {
            cursor += 1;
            continue;
          }
          const bodyIndent = (/^[ \t]*/.exec(bodyRaw)?.[0].length) ?? 0;
          if (bodyIndent <= defIndent) {
            break;
          }
          // Nested def: skip the whole segment (its return belongs to the nested function; the outer loop will scan it anyway)
          if (/^[ \t]*(?:async\s+)?def[ \t]+/.test(bodyRaw)) {
            const nestedIndent = bodyIndent;
            cursor += 1;
            while (cursor < lines.length) {
              const nr = lines[cursor];
              if (nr.trim().length === 0) {
                cursor += 1;
                continue;
              }
              if (((/^[ \t]*/.exec(nr)?.[0].length) ?? 0) <= nestedIndent) {
                break;
              }
              cursor += 1;
            }
            continue;
          }
          // return statement (the keyword is in the code domain; trailing comment stripped, bare/None counted as dynamic)
          const retMatch = /^(\s*)return\b(.*)$/.exec(bodyRaw);
          if (retMatch) {
            const kwPos = bodyRaw.indexOf('return', retMatch[1].length);
            if (spanIsCode(mask, (lineStarts[cursor] ?? 0) + kwPos, 6)) {
              const exprRaw = retMatch[2];
              const commentAt = findLineCommentIndex(exprRaw);
              const expr = (commentAt >= 0 ? exprRaw.slice(0, commentAt) : exprRaw).trim();
              if (expr.length > 0 && expr !== 'None') {
                pushReturn(fn, expr);
              }
            }
          }
          cursor += 1;
        }
        line = cursor;
        continue;
      }
    }
    line += 1;
  }
  return result;
}

/** Nested-call resolution depth cap (over the cap → not statically evaluable, no hard guessing) */
const MAX_RETURN_CALL_DEPTH = 3;

/**
 * The signature set of one return expression (multiple signatures come from multiple returns of nested calls):
 * literal → original value; f-string/top-level `+` concatenation → skeleton + `*`; bare identifier/number → original text;
 * pure call `G(...)` → recursively resolve G's return signatures; everything else (dynamic) → null.
 */
function returnExprSignatures(
  expr: string,
  fnDefs: ReadonlyMap<string, Map<string, string[]>>,
  depth: number,
  visiting: ReadonlySet<string>,
  onVisit?: (fn: string) => void
): string[] | null {
  const trimmed = expr.trim();
  if (trimmed.length === 0 || trimmed === 'None') {
    return null;
  }
  const literal = matchStringLiteral(trimmed);
  if (literal !== null) {
    return [literal];
  }
  if (/^[A-Za-z_]\w*$/.test(trimmed) || NUMERIC_PATTERN.test(trimmed)) {
    return [trimmed];
  }
  const fstring = matchFStringSignature(trimmed);
  if (fstring !== null) {
    return [fstring];
  }
  const concat = matchConcatSignature(trimmed);
  if (concat !== null) {
    return [concat];
  }
  const call = matchCallForm(trimmed);
  if (call) {
    return resolveFunctionReturns(call.fn, fnDefs, depth + 1, visiting, onVisit);
  }
  return null;
}

/**
 * Cross-file resolution of function Fn's static return signature set (a union: the same Fn across multiple files / multiple returns
 * all counted). Rules: Fn not in the workspace → null; recursion/self-reference (visiting cycle) → null;
 * depth over cap → null; all returns dynamic (no static signature) → null (no hard guessing).
 * onVisit records each visited function (for caller dependency tracking).
 */
export function resolveFunctionReturns(
  fn: string,
  fnDefs: ReadonlyMap<string, Map<string, string[]>>,
  depth = 0,
  visiting: ReadonlySet<string> = new Set(),
  onVisit?: (fn: string) => void
): string[] | null {
  if (depth > MAX_RETURN_CALL_DEPTH || visiting.has(fn)) {
    return null;
  }
  onVisit?.(fn);
  const nextVisiting = new Set(visiting).add(fn);
  const allReturns: string[] = [];
  let found = false;
  for (const fileDefs of fnDefs.values()) {
    const returns = fileDefs.get(fn);
    if (returns && returns.length > 0) {
      found = true;
      for (const expr of returns) {
        allReturns.push(expr);
      }
    }
  }
  if (!found) {
    return null;
  }
  const signatures = new Set<string>();
  for (const expr of allReturns) {
    const sigs = returnExprSignatures(expr, fnDefs, depth, nextVisiting, onVisit);
    if (sigs !== null) {
      for (const sig of sigs) {
        signatures.add(sig);
      }
    }
  }
  return signatures.size > 0 ? [...signatures] : null;
}

/** The set of changed function names between the before/after function definition tables (added/removed/return list changed) */
function diffFunctionDefs(
  prev: Map<string, string[]> | undefined,
  next: Map<string, string[]>
): string[] {
  const changed: string[] = [];
  const all = new Set([...(prev?.keys() ?? []), ...next.keys()]);
  for (const fn of all) {
    const a = prev?.get(fn) ?? [];
    const b = next.get(fn) ?? [];
    if (a.length !== b.length || a.some((value, index) => value !== b[index])) {
      changed.push(fn);
    }
  }
  return changed;
}

/** Top-level (depth 0, outside strings) split by the separator; segments keep their original text */
function splitTopLevel(text: string, sep: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inString: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      current += ch;
      if (ch === '\\') {
        index += 1;
        if (index < text.length) {
          current += text[index];
        }
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      inString = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      current += ch;
      continue;
    }
    if (ch === sep && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * Top-level (depth 0, outside strings) `+` split (the old splitTopLevelPlus now goes through the generic splitTopLevel);
 * segments keep their original text.
 */
function splitTopLevelPlus(text: string): string[] {
  return splitTopLevel(text, '+');
}

/** Take the content inside matched brackets: `[..]`/`{..}`/`(..)` fully closed and followed only by whitespace to count; unclosed → null */
function bracketedInner(text: string, open: string, close: string): string | null {
  if (!text.startsWith(open)) {
    return null;
  }
  let depth = 0;
  let inString: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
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
    if (ch === open) {
      depth += 1;
      continue;
    }
    if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        return text.slice(index + 1).trim() === '' ? text.slice(open.length, index) : null;
      }
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      continue;
    }
  }
  return null;
}

/** A colon exists at top level (depth 0, outside strings) (the dictionary pair `k: v` test) */
function hasTopLevelColon(text: string): boolean {
  let depth = 0;
  let inString: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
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
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      continue;
    }
    if (ch === ':' && depth === 0) {
      return true;
    }
  }
  return false;
}

/** Dedup keeping order, joined by `|` (single type is not wrapped) */
function unionJoin(types: Array<string | null>): string | null {
  const distinct: string[] = [];
  for (const type of types) {
    if (type !== null && !distinct.includes(type)) {
      distinct.push(type);
    }
  }
  return distinct.length > 0 ? distinct.join(' | ') : null;
}

/**
 * Dictionary value-type inference (shown only when inferable, strict face): literals/sets/tuples/known constructions are inferable,
 * any unknown ingredient (Any/uninferred element/operator/chained/lowercase function call) nulls the whole thing,
 * never showing Any, no hard guessing. Write-point RHS → type; the read-point side unions same-key write-point types by the caller.
 */
export function inferDataDictValueType(valueText: string | null): string | null {
  if (!valueText) {
    return null;
  }
  return inferTypeExpr(valueText.trim());
}

function inferTypeExpr(text: string): string | null {
  const t = text.trim();
  if (!t) {
    return null;
  }
  if (t === 'None') {
    return 'None';
  }
  if (t === 'True' || t === 'False') {
    return 'bool';
  }
  if (NUMERIC_PATTERN.test(t)) {
    return /^[+-]?\d+$/.test(t) ? 'int' : 'float';
  }
  if (matchStringLiteral(t) !== null || matchFStringSignature(t) !== null) {
    return 'str';
  }
  const listInner = bracketedInner(t, '[', ']');
  if (listInner !== null) {
    const elements = splitTopLevel(listInner, ',')
      .map(piece => piece.trim())
      .filter(piece => piece.length > 0);
    if (elements.length === 0) {
      return null;
    }
    const elementType = unionJoin(elements.map(inferTypeExpr));
    return elementType === null ? null : `List[${elementType}]`;
  }
  const tupleInner = bracketedInner(t, '(', ')');
  if (tupleInner !== null) {
    const elements = splitTopLevel(tupleInner, ',')
      .map(piece => piece.trim())
      .filter(piece => piece.length > 0);
    if (elements.length === 0) {
      return null;
    }
    const memberTypes = elements.map(inferTypeExpr);
    if (memberTypes.some(type => type === null)) {
      return null;
    }
    return `Tuple[${memberTypes.join(', ')}]`;
  }
  const braceInner = bracketedInner(t, '{', '}');
  if (braceInner !== null) {
    const pairs = splitTopLevel(braceInner, ',')
      .map(piece => piece.trim())
      .filter(piece => piece.length > 0);
    if (pairs.length === 0) {
      return null;
    }
    if (hasTopLevelColon(braceInner)) {
      const keyTypes: string[] = [];
      const valueTypes: string[] = [];
      for (const pair of pairs) {
        const colon = splitTopLevel(pair, ':');
        if (colon.length < 2) {
          return null;
        }
        const keyType = inferTypeExpr(colon[0]);
        const valueType = inferTypeExpr(colon.slice(1).join(':'));
        if (keyType === null || valueType === null) {
          return null;
        }
        keyTypes.push(keyType);
        valueTypes.push(valueType);
      }
      const keyUnion = unionJoin(keyTypes);
      const valueUnion = unionJoin(valueTypes);
      return keyUnion === null || valueUnion === null ? null : `Dict[${keyUnion}, ${valueUnion}]`;
    }
    const elementType = unionJoin(pairs.map(inferTypeExpr));
    return elementType === null ? null : `Set[${elementType}]`;
  }
  const call = /^([A-Za-z_]\w*)\s*\(/.exec(t);
  if (call && t.endsWith(')')) {
    const fn = call[1];
    if (fn === 'str' || fn === 'int' || fn === 'float' || fn === 'bool') {
      return fn;
    }
    // list()/dict()/set() elements unknown (Any) → strict face shows nothing; class construction (uppercase) returns the instance class name
    if (fn === 'list' || fn === 'dict' || fn === 'set') {
      return null;
    }
    if (/^[A-Z]/.test(fn)) {
      return fn;
    }
    return null;
  }
  // Bare identifier/property chain/operator/other calls → unknown (shown only when inferable, no hard guessing)
  return null;
}

// SRC-003: non-public internal symbols imported back for globalDataIndex.ts's lifecycle face.
export {
  EDIT_ASYNC_THRESHOLD_BYTES,
  EDIT_COMMIT_ACCESS_SLICE,
  EDIT_SCAN_LINE_SLICE,
  diffFunctionDefs,
  yieldToHost
};
