// RW-REFS-001: read/write/delete classification for reference sites (pure
// core; zero vscode, zero IO). Both command faces feed this module:
//   - key families: GlobalDataDictIndex / spaceData sites already carry a
//     write/read/delete kind (spaceData encodes it in `fn`), cellData sites
//     carry only an access shape, so they default to read;
//   - general symbols: DocumentHighlightKind.Read/Write/Text ranges are
//     aligned to reference locations by the caller and classified here.
//
// Assignment shapes are classified as both read and write (⇄): augmented
// assignment (`a += 1`) and subscript assignment (`a[i] = v` / `D["k"] = v`).
// Plain rebinding (`a = v`) is write only.
//
// Case sensitivity is a hard rule: file and symbol comparisons use exact
// `===` / `<` only. No toLowerCase/toUpperCase/localeCompare in this file
// (pinned by tests/rwReferences.test.ts).
//
// prove-red anchors (tests/rwReferences.test.ts):
//   R1: drop kind-based grouping → key-family grouping case fails.
//   R2: drop dual assignment classification → augmented case fails.
//   R3: drop range/symbol alignment → general-symbol case fails.

/** Access kind shared by both command faces. */
export type RwKind = 'write' | 'read' | 'delete' | 'other';

/** A classified reference site, ready for QuickPick rendering. */
export interface RwSite {
  /** Absolute file path (or the URI path supplied by the vscode API). */
  file: string;
  /** 0-based line. */
  line: number;
  /** 0-based character column of the reference. */
  character: number;
  /** Trimmed, bounded code excerpt for the QuickPick row. */
  code: string;
  /** One or more kinds; read+write together means a ⇄ dual site. */
  kinds: RwKind[];
  /** Whether the row must be listed in both READ and WRITE. */
  dual: boolean;
  /**
   * True when the occurrence was found (or only confirmed) by the lexical
   * whole-workspace scan rather than the language provider — grouping is
   * best-effort, never silently presented as provider truth (REF-RW-002).
   */
  approximate?: boolean;
}

/** Raw site shape accepted by the classifier (before code excerpt bounding). */
export interface RwSourceSite {
  file: string;
  line: number;
  character: number;
  code?: string;
  /** Explicit kind from the owning index; absent means read-until-proven. */
  kind?: RwKind;
  /** Exact symbol text at the site; used for case-sensitive alignment. */
  symbol?: string;
}

export interface RwGroups {
  write: RwSite[];
  read: RwSite[];
  delete: RwSite[];
  other: RwSite[];
}

export interface RwGroupCounts {
  write: number;
  read: number;
  delete: number;
  other: number;
  total: number;
}

export interface RwCancellationTokenLike {
  readonly isCancellationRequested: boolean;
}

export interface RwRangeLike {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface RwReferenceLike {
  file: string;
  range: RwRangeLike;
}

export interface RwHighlightLike {
  file: string;
  range: RwRangeLike;
  kind: number;
}

/** Minimal DocumentHighlightKind values (the public vscode enum contract). */
export const RW_HIGHLIGHT_TEXT = 0;
export const RW_HIGHLIGHT_READ = 1;
export const RW_HIGHLIGHT_WRITE = 2;

/** Bounded detail length from the ticket (≤80 chars after trim). */
export const RW_CODE_LIMIT = 80;

/** Longest operator first so `**=` is not read as `*=`. */
const AUGMENTED_OPS = ['**=', '//=', '<<=', '>>=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '@='];
const ASSIGNMENT_PREFIXES = ['+', '-', '*', '/', '%', '&', '|', '^', '@'];
const IDENTIFIER_AT = /[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/gu;

export function isCancelled(token?: RwCancellationTokenLike | null): boolean {
  return token?.isCancellationRequested === true;
}

/**
 * >50 files: process sequentially and yield to the host every 10 files so a
 * large reference query cannot freeze the UI. The caller performs the actual
 * `setImmediate` (kept out of the pure core).
 */
export function shouldYieldBetweenFiles(index: number, totalFiles: number): boolean {
  return totalFiles > 50 && index > 0 && index % 10 === 0;
}

/** Trim and bound a code line excerpt without normalizing its characters. */
export function boundRwCode(text: string | undefined): string {
  const trimmed = (text ?? '').trim();
  return trimmed.length <= RW_CODE_LIMIT ? trimmed : `${trimmed.slice(0, RW_CODE_LIMIT - 1)}…`;
}

/**
 * IDE-REF-011/012: one logical Python statement, continuation lines joined
 * into a single line of text. Tuple-unpack targets (`a, b = pair()`), targets
 * on a continuation line (`a,\n    b = pair()`) and cross-line del targets
 * (`del a,\n    b`) are only visible as assignment/delete shapes in the joined
 * view; single-line analysis misclassifies them as reads.
 */
export interface RwStatementSpan {
  /** 0-based first line of the statement (inclusive). */
  startLine: number;
  /** 0-based line after the statement (exclusive). */
  endLine: number;
  /** Joined text: first line verbatim, continuations trimmed and space-joined. */
  text: string;
  /** Column of each source line's start within the joined text. */
  lineColumns: number[];
}

/** Quote-aware net bracket depth delta of one (masked) line. */
function bracketDepthDelta(line: string): number {
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      if (escaped) { escaped = false; }
      else if (ch === '\\') { escaped = true; }
      else if (ch === quote) { quote = null; }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { if (depth > 0) { depth -= 1; } }
  }
  return depth;
}

/**
 * Group masked code lines into logical statement spans. A statement continues
 * while its last line ends with a backslash or brackets remain open. Joining
 * drops the trailing backslash and trims continuation lines (single-space
 * join) so target/operator shapes read as on one line.
 */
export function buildRwStatementSpans(codeLines: readonly string[]): RwStatementSpan[] {
  const spans: RwStatementSpan[] = [];
  let depth = 0;
  let open = false;
  let startLine = 0;
  let text = '';
  let lineColumns: number[] = [];
  for (let i = 0; i < codeLines.length; i += 1) {
    const raw = codeLines[i];
    if (!open) {
      startLine = i;
      text = '';
      lineColumns = [];
    }
    // The recorded column must account for the join space so raw-line
    // character columns map onto the joined text 1:1 (continuation lines keep
    // their indentation; only the trailing backslash is dropped, on any line).
    lineColumns.push(text.length + (text.length > 0 ? 1 : 0));
    const joinsNext = /\\\s*$/.test(raw);
    const joinable = raw.replace(/\\\s*$/, '');
    text += (text.length > 0 ? ' ' : '') + joinable;
    depth += bracketDepthDelta(raw);
    if (!joinsNext && depth <= 0) {
      depth = 0;
      spans.push({ startLine, endLine: i + 1, text, lineColumns });
      open = false;
    } else {
      open = true;
    }
  }
  if (open) {
    spans.push({ startLine, endLine: codeLines.length, text, lineColumns });
  }
  return spans;
}

/** The statement span containing `line`, or null for top-level positions. */
export function rwStatementSpanAt(
  spans: readonly RwStatementSpan[],
  line: number
): RwStatementSpan | null {
  return spans.find(span => line >= span.startLine && line < span.endLine) ?? null;
}


interface AssignmentShape {
  write: boolean;
  /** Augmented assignment or subscript assignment: the site is also a read. */
  dual: boolean;
  /** Whether a `]` closing a subscript precedes the operator. */
  subscript: boolean;
}

/**
 * Find an assignment operator at top-level after `from`, skipping quoted
 * strings and bracketed key expressions. `==` / `!=` / `<=` / `>=` / `->`
 * and `:=` are not assignments; augmented operators are.
 */
function findAssignmentOperator(lineText: string, from: number): { index: number; augmented: boolean } | null {
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = Math.max(0, from); i < lineText.length; i += 1) {
    const ch = lineText[i];
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && depth === 0 && i > 0 && /\s/.test(lineText[i - 1])) {
      return null; // trailing comment cannot assign the access
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) {
        depth -= 1;
      }
      continue;
    }
    if (ch !== '=') {
      continue;
    }
    const prev = lineText[i - 1] ?? '';
    const next = lineText[i + 1] ?? '';
    if (next === '=' || prev === '=' || prev === '!' || prev === '<' || prev === '>' || prev === ':') {
      continue;
    }
    if (depth !== 0) {
      continue;
    }
    if (ASSIGNMENT_PREFIXES.includes(prev)) {
      const before = lineText.slice(Math.max(0, i - 2), i + 1);
      if (AUGMENTED_OPS.includes(before)) {
        return { index: i - 2, augmented: true };
      }
      if (AUGMENTED_OPS.includes(prev + '=')) {
        return { index: i - 1, augmented: true };
      }
      return null; // arithmetic value context, not an assignment
    }
    return { index: i, augmented: false };
  }
  return null;
}

/**
 * Column where the operator scan may start. Key-family sites point at the
 * first key character, just after the opening quote (cellData keyStart is
 * `span.lo + 1`); scanning from inside the literal would read the closing
 * quote as an opener and swallow the whole assignment. Step back onto the
 * quote so literal delimiters pair up correctly.
 */
function assignmentScanColumn(lineText: string, character: number): number {
  const start = Math.max(0, character);
  const before = lineText[start - 1];
  if (before === '"' || before === "'") {
    return start - 1;
  }
  return start;
}

/**
 * Keyword-argument default context: the symbol sits inside a CALL paren
 * (`f(x, sym=1)`), where `sym=` binds a parameter, never a store target.
 * A comma- or paren-ended prefix alone is not enough — a tuple target list
 * (`a, b = pair()` / `(a, b) = pair()`) ends the same way at top level and
 * must stay writable. The enclosing bracket must be a call: the most recent
 * unclosed `(` is preceded by an identifier/closing bracket.
 */
function insideCallArgument(prefix: string): boolean {
  const stack: Array<{ ch: string; index: number }> = [];
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < prefix.length; i += 1) {
    const ch = prefix[i];
    if (quote !== null) {
      if (escaped) { escaped = false; }
      else if (ch === '\\') { escaped = true; }
      else if (ch === quote) { quote = null; }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { stack.push({ ch, index: i }); continue; }
    if (ch === ')' || ch === ']' || ch === '}') { stack.pop(); }
  }
  const top = stack[stack.length - 1];
  if (!top || top.ch !== '(') {
    return false;
  }
  const before = prefix.slice(0, top.index).trimEnd();
  const last = before.slice(-1);
  return /[A-Za-z0-9_$)\]]$/.test(last);
}

/** Assignment shape of the access starting at `character` on its line. */
export function detectRwAssignmentShape(lineText: string, character: number): AssignmentShape {
  const operator = findAssignmentOperator(lineText, assignmentScanColumn(lineText, character));
  if (operator === null) {
    return { write: false, dual: false, subscript: false };
  }
  const before = lineText.slice(Math.max(0, character), operator.index);
  const subscript = before.includes(']');
  return { write: true, dual: operator.augmented || subscript, subscript };
}

function pushKind(kinds: RwKind[], kind: RwKind): void {
  if (!kinds.includes(kind)) {
    kinds.push(kind);
  }
}

/**
 * Classify a key-family site. Explicit index kinds are authoritative; cellData
 * sites (no write/read kind) start as reads. Assignment shapes add the missing
 * side and mark the site ⇄.
 */
export function classifyRwKeySite(site: RwSourceSite, lineText: string): RwSite {
  const kinds: RwKind[] = [];
  pushKind(kinds, site.kind ?? 'read');
  const shape = detectRwAssignmentShape(lineText, site.character);
  // Explicit index kinds are authoritative; only infer from text when there
  // is no kind (cellData) or when the assignment is dual (⇄ both sides).
  if (site.kind === undefined && shape.write) {
    pushKind(kinds, 'write');
  }
  if (shape.dual) {
    pushKind(kinds, 'read');
    pushKind(kinds, 'write');
  }
  return {
    file: site.file,
    line: site.line,
    character: site.character,
    code: boundRwCode(site.code ?? lineText),
    kinds,
    dual: kinds.includes('read') && kinds.includes('write')
  };
}

/**
 * Classify one aligned general-symbol site from its DocumentHighlightKind.
 * Text highlights (and missing highlights) fall back to the text heuristic.
 */
export function classifyRwTextSite(
  site: RwSourceSite,
  lineText: string,
  highlightKind: number | undefined
): RwSite {
  const shape = detectRwAssignmentShape(lineText, site.character);
  const kinds: RwKind[] = [];
  if (highlightKind === RW_HIGHLIGHT_WRITE || highlightKind === RW_HIGHLIGHT_READ) {
    pushKind(kinds, highlightKind === RW_HIGHLIGHT_WRITE ? 'write' : 'read');
  } else if (shape.write) {
    pushKind(kinds, 'write');
  } else {
    pushKind(kinds, 'read');
  }
  if (shape.dual) {
    pushKind(kinds, 'read');
    pushKind(kinds, 'write');
  }
  return {
    file: site.file,
    line: site.line,
    character: site.character,
    code: boundRwCode(site.code ?? lineText),
    kinds,
    dual: kinds.includes('read') && kinds.includes('write')
  };
}

/** Classify an exact Python reference without treating later assignments as its writes. */
export function classifyRwPythonSite(
  site: RwSourceSite,
  lineText: string,
  highlightKind: number | undefined,
  statement?: RwStatementSpan
): RwSite {
  const symbolLength = site.symbol?.length ?? 0;
  let prefix: string;
  let suffix: string;
  let operator: { index: number; augmented: boolean } | null;
  if (statement && site.line >= statement.startLine && site.line < statement.endLine) {
    // Joined-statement view (IDE-REF-011/012): the operator search and the
    // target-side shapes run on the continuation-joined text, so unpack
    // targets and del targets on other lines classify correctly.
    const base = statement.lineColumns[site.line - statement.startLine] ?? 0;
    prefix = statement.text.slice(0, base + site.character);
    suffix = statement.text.slice(base + site.character + symbolLength);
    operator = findAssignmentOperator(suffix, 0);
  } else {
    prefix = lineText.slice(0, site.character);
    suffix = lineText.slice(site.character + symbolLength);
    operator = findAssignmentOperator(suffix, 0);
  }
  const targetSuffix = operator ? suffix.slice(0, operator.index).trim() : '';
  const subscriptShape = /^\[.*\]$/.test(targetSuffix);
  const annotation = /^:\s*[^:=;]+$/.test(targetSuffix)
    && /^\s*(?:[\p{ID_Start}_]\w*\s*\.\s*)*$/u.test(prefix);
  const typeUse = /^\s*[\w.]+\s*:\s*$/.test(prefix)
    && !/^\s*(?:else|try|finally)\s*:/.test(prefix);
  const keywordArgument = insideCallArgument(prefix);
  // Target-list shape: only names, commas and target brackets between the
  // symbol and the operator — a tuple/unpack target list (IDE-REF-011).
  const unpackTargets = /^[\s,()[\]\w.]*$/.test(targetSuffix);
  // Attribute base in a store path (`self.hp = 1`): the target path
  // continuing past the symbol means the symbol is evaluated (read) — the
  // stored name is the attribute, never the base (RUST-RW-REFS-001 parity).
  const attrBase = operator !== null && /^\s*\./.test(targetSuffix);
  // Iteration target (`for hp in waves`, comprehension/generator `for hp`):
  // the loop binds the name on every step — a store, not a read.
  const forTarget = /(?:^|[^\w.])(?:async\s+)?for\s+(?:[\w.]+\s*(?:\[[^\][]*\])?\s*,\s*)*$/.test(prefix)
    && /^\s*in\b/.test(suffix);
  const store = operator !== null && !typeUse && !keywordArgument && !attrBase
    && (!targetSuffix || subscriptShape || annotation || unpackTargets);
  const dual = store && operator !== null && (operator.augmented || subscriptShape);
  // Deletion target (IDE-REF-012): the del chain may carry completed
  // subscript pairs between targets, and the site itself may be a container
  // directly followed by its subscript (`del obj[key]` -> obj deletes).
  const deletion = /(?:^|[:;])\s*del\s+(?:[\w.]+\s*(?:\[[^\][]*\])?\s*,\s*)*(?:[\w.]*\.)?$/.test(prefix)
    && /^\s*(?:[,;#]|\[[^\][]*\]\s*(?:[,;#]|$)|$)/.test(suffix);
  // The key inside a del subscript is evaluated, not deleted (`del obj[key]`
  // -> key reads).
  const delKeyRead = /(?:^|[:;])\s*del\s+/.test(prefix) && /\[[^\][]*$/.test(prefix);

  let kinds: RwKind[];
  if (deletion) {
    kinds = ['delete'];
  } else if (delKeyRead && !store) {
    kinds = ['read'];
  } else if (dual) {
    kinds = ['read', 'write'];
  } else if (highlightKind === RW_HIGHLIGHT_WRITE
    || (highlightKind !== RW_HIGHLIGHT_READ && (store || forTarget))) {
    kinds = ['write'];
  } else if (highlightKind !== RW_HIGHLIGHT_READ && /^\s*(?:async\s+)?(?:class|def)\s+$/.test(prefix)) {
    kinds = ['other'];
  } else {
    kinds = ['read'];
  }
  return { ...site, code: boundRwCode(site.code ?? lineText), kinds, dual };
}

/**
 * Exact (case-sensitive) word at a character column; null outside words.
 *
 * RWREFS-BOUNDARY-001: a double-click leaves the caret at the word's *end* column
 * (an exclusive boundary), so plain containment would miss it and the Rust net
 * gate `isPython && generalHit && lexicalSymbol` went false, silently dropping the
 * lexical fallback and leaving the tree heading at the literal 'References'. The
 * end column is therefore accepted as a fallback -- but only when no other
 * identifier begins there, because neighbouring words share a boundary and the
 * later word owns the caret. A caret strictly inside a multi-column whitespace gap
 * is neither a word's start nor its end and still resolves to no word, so the
 * "no trigger between words" contract is preserved.
 */
export function rwSymbolAt(lineText: string, character: number): string | null {
  IDENTIFIER_AT.lastIndex = 0;
  let match: RegExpExecArray | null;
  let endsAtCaret: string | null = null;
  while ((match = IDENTIFIER_AT.exec(lineText)) !== null) {
    const end = match.index + match[0].length;
    if (character === end) {
      endsAtCaret = match[0];
      continue;
    }
    if (character >= match.index && character < end) {
      return match[0];
    }
  }
  return endsAtCaret;
}

/** File:line ordering, with exact string comparison (no locale folding). */
export function compareRwSites(left: RwSite, right: RwSite): number {
  if (left.file < right.file) { return -1; }
  if (left.file > right.file) { return 1; }
  if (left.line !== right.line) { return left.line - right.line; }
  if (left.character !== right.character) { return left.character - right.character; }
  return 0;
}

function rangeContains(range: RwRangeLike, line: number, character: number): boolean {
  if (line < range.start.line || line > range.end.line) {
    return false;
  }
  if (line === range.start.line && character < range.start.character) {
    return false;
  }
  if (line === range.end.line && character > range.end.character) {
    return false;
  }
  return true;
}

function sameRange(left: RwRangeLike, right: RwRangeLike): boolean {
  return left.start.line === right.start.line
    && left.start.character === right.start.character
    && left.end.line === right.end.line
    && left.end.character === right.end.character;
}

/**
 * Align reference-provider locations with per-file document highlights by
 * line/character ranges, then classify with the highlight kind plus the text
 * heuristic. Symbol comparison is exact: `Hero` and `hero` never share a
 * face when an expected spelling is supplied. Otherwise keep all native
 * locations, including differently spelled aliases and non-identifier spans.
 */
export function alignRwReferences(
  references: readonly RwReferenceLike[],
  highlights: readonly RwHighlightLike[],
  texts: ReadonlyMap<string, string>,
  expectedSymbol?: string
): RwSite[] {
  const sites: RwSite[] = [];
  const linesByFile = new Map<string, string[]>();
  for (const reference of references) {
    const line = reference.range.start.line;
    const character = reference.range.start.character;
    let lines = linesByFile.get(reference.file);
    if (!lines) {
      lines = (texts.get(reference.file) ?? '').split(/\r?\n/);
      linesByFile.set(reference.file, lines);
    }
    const lineText = lines[line] ?? '';
    const word = rwSymbolAt(lineText, character);
    if (expectedSymbol !== undefined && word !== expectedSymbol) {
      continue; // case-sensitive alignment: never fold to a shared symbol
    }
    const candidates = highlights.filter(highlight =>
      highlight.file === reference.file && rangeContains(highlight.range, line, character)
    );
    const highlight = candidates.find(candidate => sameRange(candidate.range, reference.range))
      ?? candidates[0];
    const site: RwSourceSite = {
      file: reference.file,
      line,
      character,
      code: lineText,
      symbol: word ?? undefined
    };
    if (expectedSymbol !== undefined) {
      sites.push(classifyRwTextSite(site, lineText, highlight?.kind));
    } else if (/\.pyi?$/i.test(reference.file) && word !== null && lineText.startsWith(word, character)) {
      sites.push(classifyRwPythonSite(site, lineText, highlight?.kind));
    } else {
      const kind = highlight?.kind === RW_HIGHLIGHT_WRITE ? 'write'
        : highlight?.kind === RW_HIGHLIGHT_READ ? 'read' : 'other';
      sites.push({ ...site, code: boundRwCode(lineText), kinds: [kind], dual: false });
    }
  }
  return sites;
}

function siteKey(site: RwSite): string {
  return `${site.file}\u0000${site.line}\u0000${site.character}\u0000${site.kinds.join(',')}`;
}

/** Group sites by access kind, with unclassified references last. */
export function groupRwSites(sites: readonly RwSite[]): RwGroups {
  const groups: RwGroups = { write: [], read: [], delete: [], other: [] };
  const seen = { write: new Set<string>(), read: new Set<string>(), delete: new Set<string>(), other: new Set<string>() };
  for (const site of sites) {
    for (const kind of site.kinds) {
      addUnique(groups[kind], site, seen[kind]);
    }
  }
  for (const group of Object.values(groups)) {
    group.sort(compareRwSites);
  }
  return groups;
}

function addUnique(target: RwSite[], site: RwSite, seen: Set<string>): void {
  const key = siteKey(site);
  if (seen.has(key)) {
    return;
  }
  seen.add(key);
  target.push(site);
}

export function countRwGroups(groups: RwGroups): RwGroupCounts {
  const write = groups.write.length;
  const read = groups.read.length;
  const deleteCount = groups.delete.length;
  const other = groups.other.length;
  return { write, read, delete: deleteCount, other, total: write + read + deleteCount + other };
}

/** Deduplicate sites by file:line:character (first occurrence wins). */
export function dedupeRwSites(sites: readonly RwSite[]): RwSite[] {
  const seen = new Set<string>();
  const result: RwSite[] = [];
  for (const site of sites) {
    const key = `${site.file}:${site.line}:${site.character}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(site);
  }
  return result;
}

/**
 * Merge provider-classified sites with lexical-scan sites (REF-RW-002).
 * Keyed by file:line:character; provider positions win (they carry language
 * analysis, never approximate), lexical-only positions stay approximate.
 * A final dedupe pass removes residual same-position duplicates from within
 * a single source list.
 */
export function mergeRwSites(provider: readonly RwSite[], lexical: readonly RwSite[]): RwSite[] {
  const byPosition = new Map<string, RwSite>();
  const key = (site: RwSite): string => `${site.file}:${site.line}:${site.character}`;
  for (const site of provider) {
    const existing = byPosition.get(key(site));
    if (existing === undefined) {
      byPosition.set(key(site), { ...site, approximate: false });
      continue;
    }
    // Same position inside the provider set: the non-approximate variant wins.
    if (existing.approximate && !site.approximate) {
      byPosition.set(key(site), { ...site, approximate: false });
    }
  }
  for (const site of lexical) {
    if (!byPosition.has(key(site))) {
      byPosition.set(key(site), { ...site, approximate: true });
    }
  }
  return dedupeRwSites([...byPosition.values()]);
}
