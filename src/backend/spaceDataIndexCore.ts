/**
 * KSEM-DATA-06 (SEM-047) space data read/write association — pure core (zero vscode dependency).
 *
 * Engine source of truth (the kbengine fork, kbe/src/server/cellapp/spacememory.cpp):
 *  - `KBEngine.setSpaceData(spaceID, key, value)` / `getSpaceData(spaceID, key)`
 *    / `delSpaceData(spaceID, key)` are registered only on cellapp (cellapp.cpp:183-185),
 *    stored per space; a spaceID that does not exist at runtime raises AssertionError;
 *  - key/value only take strings (PyArg "Iss"/"Is"); an empty key is rejected;
 *  - `_mapping` protection: set and del reject case-insensitively (:740-742/:862-864),
 *    get passes (the geometry mapping path, written by the engine itself :543-554) — the
 *    factual basis for protected-key write diagnostics, not an invented contract.
 *
 * Face boundaries (honest): keys only take the verbatim inner text of string literals
 * (escapes not resolved — "a\nb" and "a\\nb" are different keys, a rare shape honestly
 * kept un-normalized); spaceID only takes an int literal or a module-level int constant
 * binding in this file (conflicts -> dynamic); a call must close on the same line with
 * the exact arity (set=3/get=2/del=2, the engine's argssize assertion criteria); multi-line
 * calls are not indexed. Calls with a dynamic spaceID never join a family (dynamic spaces
 * are not merged into one determined object).
 */
import { buildPythonCodeMask, type KbeDataDictName } from './globalDataIndexCore';

export type KbeSpaceDataFn = 'setSpaceData' | 'getSpaceData' | 'delSpaceData';

export const SPACE_DATA_FNS: readonly KbeSpaceDataFn[] = [
  'setSpaceData',
  'getSpaceData',
  'delSpaceData'
];

/** The engine's arity assertion criteria (spacememory.cpp:703/760/816 argssize checks) */
const SPACE_DATA_ARITY: Record<KbeSpaceDataFn, number> = {
  setSpaceData: 3,
  getSpaceData: 2,
  delSpaceData: 2
};

export interface KbeSpaceDataCall {
  fn: KbeSpaceDataFn;
  line: number;
  /** The key argument signature (verbatim text inside quotes; a non-literal key -> null, not indexed) */
  keySignature: string | null;
  /** The key content range (0-based columns on the line, quotes excluded) */
  keyStart: number;
  keyEnd: number;
  /** The spaceID signature (an int literal/an int constant binding value); dynamic -> null, not in a family */
  spaceIdSignature: string | null;
  /** The alias start column (lexical mask face) */
  callStart: number;
}

export interface SpaceDataProtectedKeyFinding {
  fn: 'setSpaceData' | 'delSpaceData';
  line: number;
  /** Verbatim text inside quotes (original case preserved, for report citations) */
  keyText: string;
  keyStart: number;
  keyEnd: number;
}

/** Whether the line character is a Python quoted-string delimiter */
function isQuote(ch: string): boolean {
  return ch === '"' || ch === "'";
}

/** Skip whitespace starting at `from`; return the first non-whitespace index */
function skipWhitespace(lineText: string, from: number): number {
  let index = from;
  while (index < lineText.length && (lineText[index] === ' ' || lineText[index] === '\t')) {
    index += 1;
  }
  return index;
}

/** Whether the masked range is all code (the same criterion as the data dict scan) */
function spanIsCode(mask: Uint8Array, start: number, length: number): boolean {
  for (let index = start; index < start + length; index += 1) {
    if (mask[index] !== 0) {
      return false;
    }
  }
  return true;
}

interface ArgSpan {
  raw: string;
  start: number;
  end: number;
}

/**
 * Top-level argument splitting inside parentheses (depth+quote aware; commas inside `{...}`/`f(x)`
 * do not split). openParen points at `(`; a null return = unclosed on this line (multi-line
 * calls are not judged, the boundary stays honest).
 */
function splitCallArgs(
  lineText: string,
  openParen: number
): ArgSpan[] | null {
  let depth = 0;
  let inString: string | null = null;
  for (let index = openParen + 1; index < lineText.length; index += 1) {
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
    if (isQuote(ch)) {
      inString = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0 && ch === ')') {
        return sliceArgs(lineText, openParen + 1, index);
      }
      depth -= 1;
      continue;
    }
    if (ch === '#') {
      return null; // An in-line comment (even inside parentheses): argument scanning is unreliable, do not judge
    }
  }
  return null; // Unclosed
}

function sliceArgs(lineText: string, from: number, to: number): ArgSpan[] {
  const args: ArgSpan[] = [];
  let depth = 0;
  let inString: string | null = null;
  let argStart = from;
  for (let index = from; index < to; index += 1) {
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
    if (isQuote(ch)) {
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
      args.push({ raw: lineText.slice(argStart, index), start: argStart, end: index });
      argStart = index + 1;
    }
  }
  args.push({ raw: lineText.slice(argStart, to), start: argStart, end: to });
  return args;
}

function trimSpan(lineText: string, span: ArgSpan): ArgSpan {
  let start = span.start;
  let end = span.end;
  while (start < end && (lineText[start] === ' ' || lineText[start] === '\t')) {
    start += 1;
  }
  while (end > start && (lineText[end - 1] === ' ' || lineText[end - 1] === '\t')) {
    end -= 1;
  }
  return { raw: lineText.slice(start, end), start, end };
}

/**
 * The verbatim inner text of a quoted string literal (single/double quotes; includes quote-delimiter
 * detection, no escape decoding). A null return = not a (simple) literal; inner's start/end are
 * content columns (quotes excluded).
 */
function matchQuotedLiteral(
  span: ArgSpan
): { text: string; start: number; end: number } | null {
  const { raw, start } = span;
  if (raw.length < 2) {
    return null;
  }
  const quote = raw[0];
  // First and last must be the same quote — prefix-qualified forms (r"..."/f'...') start with a non-quote character, already rejected here
  if (!isQuote(quote) || raw[raw.length - 1] !== quote) {
    return null;
  }
  // An unescaped same-quote inside closes the string ('a' + 'b' would be sliced in as a whole) = not a simple literal
  const inner = raw.slice(1, -1);
  if (inner.includes(quote) && !new RegExp(`\\\\${quote}`).test(inner)) {
    return null;
  }
  return { text: inner, start: start + 1, end: start + raw.length - 1 };
}

const INT_LITERAL_PATTERN = /^-?\d+$/;
const IDENTIFIER_PATTERN = /^([A-Za-z_]\w*)$/;

/**
 * Module-level int constant bindings (spaceData-specific; not mixed with the data dict's string
 * bindings): a flush-left `NAME = <int literal>` annotated form is also collected; same name with
 * identical values -> the value, conflicts -> null (dynamic); a non-int RHS/indented assignment
 * -> not in the table.
 */
export function extractModuleIntConstantBindings(text: string): Map<string, number | null> {
  const values = new Map<string, number[]>();
  for (const lineText of text.split(/\r?\n/)) {
    const match = /^([A-Za-z_]\w*)\s*(?::[^=]*)?=\s*(\S.*)$/.exec(lineText);
    if (!match) {
      continue;
    }
    const rhs = match[2].replace(/\s+#.*$/, '').trim();
    if (!INT_LITERAL_PATTERN.test(rhs)) {
      continue;
    }
    const list = values.get(match[1]) ?? [];
    list.push(Number(rhs));
    values.set(match[1], list);
  }
  const resolved = new Map<string, number | null>();
  for (const [name, list] of values) {
    resolved.set(name, list.every(value => value === list[0]) ? list[0] : null);
  }
  return resolved;
}

/** The spaceID argument signature: int literals verbatim; bare identifiers resolve via the int bindings; anything else -> null (dynamic) */
function resolveSpaceIdSignature(
  lineText: string,
  span: ArgSpan,
  intBindings?: ReadonlyMap<string, number | null>
): string | null {
  const raw = span.raw;
  if (INT_LITERAL_PATTERN.test(raw)) {
    return raw;
  }
  if (intBindings && IDENTIFIER_PATTERN.test(raw)) {
    const bound = intBindings.get(raw);
    return bound === undefined ? null : bound === null ? null : String(bound);
  }
  return null;
}

/**
 * Line-by-line scan of spaceData calls (the lexical mask removes comment/string pseudo-calls; aliases
 * use the same guard as the data dict — `x.KBEngine.` attribute chains are not collected). Only the
 * exact arity is collected (the engine's argssize assertion criteria); a non-literal key -> recorded
 * but keySignature null (not in a family); a dynamic spaceID -> spaceIdSignature null (not in a
 * family).
 */
export function findKbeSpaceDataCalls(
  text: string,
  aliases: ReadonlySet<string>,
  intBindings?: ReadonlyMap<string, number | null>
): KbeSpaceDataCall[] {
  if (aliases.size === 0) {
    return [];
  }
  const mask = buildPythonCodeMask(text);
  const lineStarts: number[] = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      lineStarts.push(index + 1);
    }
  }
  const pattern =
    /([A-Za-z_]\w*)\.(setSpaceData|getSpaceData|delSpaceData)[ \t]*\(/g;
  const calls: KbeSpaceDataCall[] = [];
  const lines = text.split(/\r?\n/);
  for (let line = 0; line < lines.length; line += 1) {
    const lineText = lines[line];
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(lineText)) !== null) {
      const [full, alias, fnName] = match;
      if (!aliases.has(alias) || !SPACE_DATA_FNS.includes(fnName as KbeSpaceDataFn)) {
        continue;
      }
      if (match.index > 0 && lineText[match.index - 1] === '.') {
        continue; // An x.KBEngine.setSpaceData attribute chain is not a module access
      }
      if (!spanIsCode(mask, lineStarts[line] + match.index, full.length)) {
        continue; // Pseudo-calls inside comments/strings
      }
      const fn = fnName as KbeSpaceDataFn;
      const openParen = match.index + full.length - 1;
      const args = splitCallArgs(lineText, openParen);
      if (args === null || args.length !== SPACE_DATA_ARITY[fn]) {
        continue; // Multi-line/arity mismatch: not indexed (honest boundary)
      }
      const spaceIdSpan = trimSpan(lineText, args[0]);
      const keySpan = trimSpan(lineText, args[1]);
      const keyLiteral = matchQuotedLiteral(keySpan);
      calls.push({
        fn,
        line,
        keySignature: keyLiteral ? keyLiteral.text : null,
        keyStart: keyLiteral ? keyLiteral.start : keySpan.start,
        keyEnd: keyLiteral ? keyLiteral.end : keySpan.end,
        spaceIdSignature: resolveSpaceIdSignature(lineText, spaceIdSpan, intBindings),
        callStart: match.index
      });
    }
  }
  return calls;
}

/**
 * Protected-key write discovery (the KSEM-DATA-06 diagnostic fact source): a set/del whose key
 * argument is `_mapping` (case-insensitive, the kbe_stricmp criteria) -> the engine's
 * AssertionError. get passes (the engine allows reading _mapping); a set/del on a dynamic
 * spaceID is likewise rejected once the spaceID exists — key protection and space resolvability
 * are orthogonal, always report.
 */
export function findSpaceDataProtectedKeyFindings(
  text: string,
  aliases: ReadonlySet<string>
): SpaceDataProtectedKeyFinding[] {
  const findings: SpaceDataProtectedKeyFinding[] = [];
  for (const call of findKbeSpaceDataCalls(text, aliases)) {
    if (call.fn === 'getSpaceData' || call.keySignature === null) {
      continue;
    }
    if (call.keySignature.toLowerCase() !== '_mapping') {
      continue;
    }
    findings.push({
      fn: call.fn as 'setSpaceData' | 'delSpaceData',
      line: call.line,
      keyText: call.keySignature,
      keyStart: call.keyStart,
      keyEnd: call.keyEnd
    });
  }
  return findings;
}

/** Key completion context (spaceData keys): `alias.fn(<resolvable sid>, "fragment` and the like */
export interface SpaceDataKeyCompletionContext {
  fn: KbeSpaceDataFn;
  /** The resolved spaceID signature; dynamic -> null (no completion offered, dynamic spaces mint no keys) */
  spaceIdSignature: string | null;
  /** The typed fragment inside the quotes */
  partial: string;
  /** The fragment's first column (replace-range start, quotes excluded; no open quote = the cursor position) */
  replaceStart: number;
}

/**
 * Key context detection: the cursor sits in the second argument (a fragment inside quotes/just past
 * the first comma) of `alias.setSpaceData(<sid>, "` / `getSpaceData(` / `delSpaceData(`. The sid must
 * resolve (an int literal/an int constant binding); a dynamic sid -> the context is still returned but
 * the signature is null and the caller offers no items (consistent with "dynamic never merges"). First
 * argument unclosed/call name mismatch -> null.
 */
export function spaceDataKeyCompletionContext(
  lineText: string,
  character: number,
  aliases: ReadonlySet<string>,
  intBindings?: ReadonlyMap<string, number | null>
): SpaceDataKeyCompletionContext | null {
  if (aliases.size === 0) {
    return null;
  }
  const before = lineText.slice(0, character);
  const pattern =
    /([A-Za-z_]\w*)\.(setSpaceData|getSpaceData|delSpaceData)[ \t]*\(/g;
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  let hit: { fn: KbeSpaceDataFn; openParen: number } | null = null;
  while ((match = pattern.exec(before)) !== null) {
    const [, alias, fnName] = match;
    if (!aliases.has(alias) || !SPACE_DATA_FNS.includes(fnName as KbeSpaceDataFn)) {
      continue;
    }
    if (match.index > 0 && before[match.index - 1] === '.') {
      continue;
    }
    hit = { fn: fnName as KbeSpaceDataFn, openParen: match.index + match[0].length - 1 };
  }
  if (!hit) {
    return null;
  }
  // The first argument: the top-level first comma between openParen and the cursor
  let depth = 0;
  let inString: string | null = null;
  let firstComma = -1;
  for (let index = hit.openParen + 1; index < before.length; index += 1) {
    const ch = before[index];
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
    if (isQuote(ch)) {
      inString = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      return null; // The call is already closed, not at the key position
    }
    if (depth === 0 && ch === ',') {
      firstComma = index;
      break;
    }
  }
  if (firstComma < 0) {
    return null; // The first argument is unfinished (the spaceID slot, not the key slot)
  }
  const spaceIdSpan = trimSpan(lineText, {
    raw: before.slice(hit.openParen + 1, firstComma),
    start: hit.openParen + 1,
    end: firstComma
  });
  const spaceIdSignature = resolveSpaceIdSignature(lineText, spaceIdSpan, intBindings);
  // After the cursor (past firstComma) to the line end: find the second argument's quoted fragment
  const afterComma = skipWhitespace(lineText, firstComma + 1);
  // No open quote (the cursor just past the comma): an empty fragment, the insert position = the cursor
  const rest = lineText.slice(afterComma, character);
  const trimmedRest = rest.trim();
  if (trimmedRest.length === 0 || !isQuote(trimmedRest[0])) {
    return { fn: hit.fn, spaceIdSignature, partial: '', replaceStart: character };
  }
  // Quote opened: fragment = from after the quote to the cursor (must contain no unescaped same quote — closed means not at the key position)
  const quote = trimmedRest[0];
  const quotePos = afterComma + (rest.length - rest.trimStart().length);
  const partialStart = quotePos + 1;
  const partial = lineText.slice(partialStart, character);
  if (partial.includes(quote)) {
    return null; // The key string is closed
  }
  return {
    fn: hit.fn,
    spaceIdSignature,
    partial,
    replaceStart: partialStart
  };
}

/** The inverted index (spaceID+key exact match groups a family; keys are case-sensitive — the engine stores/reads by exact string) */
export function spaceDataFamilyKey(spaceIdSignature: string, keySignature: string): string {
  return `${spaceIdSignature}\u001f${keySignature}`;
}

/**
 * Cursor key-position probing (the definition/references face): the landing point is inside the key
 * literal of a spaceData call on the same line (both quote columns included). A hit returns that
 * call (spaceIdSignature/keySignature may be null — dynamic/non-literal calls found no family, the
 * caller adjudicates); no hit -> null.
 */
export function findKbeSpaceDataCallAtPosition(
  text: string,
  line: number,
  character: number,
  aliases: ReadonlySet<string>,
  intBindings?: ReadonlyMap<string, number | null>
): KbeSpaceDataCall | null {
  const lines = text.split(/\r?\n/);
  if (line < 0 || line >= lines.length) {
    return null;
  }
  const lineText = lines[line];
  if (character < 0 || character > lineText.length) {
    return null;
  }
  for (const call of findKbeSpaceDataCalls(text, aliases, intBindings)) {
    if (call.line !== line) {
      continue;
    }
    // keyStart-1 = the opening quote column, keyEnd = the content's last column + 1 = the closing quote column
    if (character >= call.keyStart - 1 && character <= call.keyEnd + 1) {
      return call;
    }
  }
  return null;
}

/** Type re-export: callers (index/diagnostics assembly) need not redefine when citing the dict name face */
export type { KbeDataDictName };
