/**
 * cellData read type inference (KSEM-CELL-06/07): the read types of `self.cellData["key"]` subscript reads and
 * `self.cellData.get(key[, default])`, write/del flow-sensitive existence, plus
 * CELL-07 dict alias propagation: after `data = self.cellData`, same-shape accesses through the alias are inferred
 * against the same key universe; constant keys are determinable (`k = "hp"` then `self.cellData[k]`); rebinding/
 * dynamic escape lowers certainty.
 *
 * Division of labor with cellDataKeyAccess (CELL-05 read probe): this module infers **read types**
 * (key universe typeLabel -> Python annotation; get computes nullable/union from provable existence/default;
 * a deleted key no longer carries over), consumed by typeInlayHints local variable/expression hints.
 *
 * Honest boundaries (only surface what can be inferred, never fabricate):
 * - key not in the universe (no typeLabel) -> null (unknown type, no hint);
 * - field type resolution lands on Any (unknown) -> null;
 * - get has a default but the default type cannot be inferred -> null (no precise union, no guessing);
 * - provable existence: def fields/built-in keys are initially must-have; must-have from a write point; must-not-have from a del (unless written again).
 *   get narrows by existence: must-have -> field type (non-null); not must-have -> field | None or
 *   field | default (union dedup);
 * - alias: only `NAME = self.cellData` counts (most recent assignment; rebinding/for/with-as/augmented
 *   assignment/walrus breaks it); after the alias escapes (argument/return/attribute store/non-get method call) existence
 *   is no longer provable (get degrades to nullable, subscript type unchanged); alias of an alias (`b = a`) does not propagate;
 * - constant keys: only `NAME = 'literal'` counts (most recent assignment, likewise broken by rebinding); concatenation/
 *   f-string/numeric subscript -> cannot be inferred, no hint;
 * - writes/dels through an invalid alias (already rebound) do not count as cellData existence evidence.
 */
import { buildPythonCodeMask, findLineCommentIndex } from './globalDataIndexCore';
import { decodeStringLiteral, parseCellDataKeyAccess, type ParsedKeyAccess } from './cellDataKeyAccess';

/** One cellData key operation (read/write/del; get is always a read). */
export interface CellDataKeyOperation {
  /** The dereferenced key (literal, or the value resolved from a constant name); unresolvable -> the operation is not queued. */
  key: string;
  /** Line number (0-based). */
  line: number;
  /** read=value fetch (get/bare subscript); write=`[key] =` assignment; del=`del [key]`. */
  kind: 'read' | 'write' | 'del';
  /** Access shape: subscript `[..]` or `.get(..)`. */
  accessKind: 'subscript' | 'get';
  /** Receiver source text (`self.cellData` or an alias name, CELL-07). */
  receiver: string;
  /** Start of the whole read expression (0-based character column). */
  exprStart: number;
  /** Column just past the end of the whole read expression (after the closing `]`/`)`). */
  exprEnd: number;
  /** Start of the key content (quotes excluded; when the key is a constant, this is the identifier's range). */
  keyStart: number;
  /** Column just past the end of the key content. */
  keyEnd: number;
  /** Text of the second argument (default) in the get form; absent/empty -> null. */
  defaultExpr: string | null;
}

/** Document anatomy: line array + lexical mask + line start offsets (shared by alias/constant flow analysis). */
interface DocFaces {
  lines: string[];
  mask: Uint8Array;
  lineStarts: number[];
}

function docFacesOf(text: string): DocFaces {
  const lineStarts: number[] = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      lineStarts.push(index + 1);
    }
  }
  return { lines: text.split(/\r?\n/), mask: buildPythonCodeMask(text), lineStarts };
}

/** Whether the whole `[start,start+length)` range is code (lexical mask all zero). */
function spanIsCode(mask: Uint8Array, start: number, length: number): boolean {
  for (let index = start; index < start + length; index += 1) {
    if (mask[index] !== 0) {
      return false;
    }
  }
  return true;
}

/** Line indent column count (pure whitespace prefix). */
function indentOf(lineText: string): number {
  return lineText.length - lineText.trimStart().length;
}

/** Strip a trailing line comment (`#` outside quotes; none -> the original text). */
function stripLineComment(lineText: string): string {
  const at = findLineCommentIndex(lineText);
  return at === -1 ? lineText : lineText.slice(0, at);
}

/** Escape regex metacharacters (receiver name `self.cellData` contains a dot). */
function escapeRegExp(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Word-prefix match: the character before the name must not be `.` or a word character (rules out `self.data`/`my_data`). */
function receiverRegex(name: string): RegExp {
  return new RegExp(`(?<![.\\w])${escapeRegExp(name)}\\b`, 'g');
}

/**
 * Classify one parsed key access: get is always a read; a subscript looks at context - a `del ` prefix -> del,
 * an `=` suffix (not `==`) -> write, otherwise read.
 */
function classifyKind(
  lineText: string,
  receiverStart: number,
  parsed: ParsedKeyAccess
): 'read' | 'write' | 'del' {
  if (parsed.kind === 'get') {
    return 'read';
  }
  if (/^\s*del[ \t]+$/.test(lineText.slice(0, receiverStart))) {
    return 'del';
  }
  if (/^[ \t]*=(?!=)/.test(lineText.slice(parsed.accessEnd))) {
    return 'write';
  }
  return 'read';
}

/**
 * Scan the full text for cellData key operations (read/write/del). With receiverNames omitted only
 * `self.cellData` is scanned; pass alias candidate names (see cellDataAliasNames) and same-shape accesses
 * through aliases are queued as well (alias validity is adjudicated per line by the consumer). Non-constant keys: literals resolve directly; identifiers
 * go through constant resolution (most recent literal assignment), unresolvable -> that operation is not queued (no guessing). The lexical mask
 * strips fake accesses inside comments/strings (same metric as CELL-05); only accesses closed on the current line are collected.
 */
export function scanCellDataKeyOperations(text: string, receiverNames?: string[]): CellDataKeyOperation[] {
  const receivers = receiverNames && receiverNames.length > 0 ? receiverNames : ['self.cellData'];
  const doc = docFacesOf(text);
  const ops: CellDataKeyOperation[] = [];
  for (const receiver of receivers) {
    const regex = receiverRegex(receiver);
    for (let line = 0; line < doc.lines.length; line += 1) {
      const raw = doc.lines[line];
      const lineStart = doc.lineStarts[line] ?? 0;
      regex.lastIndex = 0;
      let match = regex.exec(raw);
      while (match) {
        const receiverStart = match.index;
        const receiverEnd = receiverStart + match[0].length;
        if (!spanIsCode(doc.mask, lineStart + receiverStart, match[0].length)) {
          match = regex.exec(raw);
          continue;
        }
        const parsed = parseCellDataKeyAccess(raw, receiverEnd);
        if (!parsed) {
          match = regex.exec(raw);
          continue;
        }
        const key = parsed.keyLiteral
          ? parsed.key
          : resolveConstantKeyInDoc(doc, parsed.rawKey, line);
        if (key !== null) {
          ops.push({
            key,
            line,
            kind: classifyKind(raw, receiverStart, parsed),
            accessKind: parsed.kind,
            receiver,
            exprStart: receiverStart,
            exprEnd: parsed.accessEnd,
            keyStart: parsed.keyStart,
            keyEnd: parsed.keyEnd,
            defaultExpr: parsed.defaultExpr
          });
        }
        match = regex.exec(raw);
      }
    }
  }
  // After merging multiple receivers, restore document order by position (read-point existence/hint placement depend on order)
  ops.sort((a, b) => (a.line - b.line) || (a.exprStart - b.exprStart));
  return ops;
}

// ---------------------------------------------------------------------------
// CELL-07: constant keys + dict aliases
// ---------------------------------------------------------------------------

/** Line position and RHS of the most recent assignment to the name (or of a deterministic rebinding form). */
interface NameAssignmentHit {
  line: number;
  /** Assignment RHS (comment stripped, trimmed); rebinding forms (for/augmented/walrus) -> empty string. */
  rhs: string;
  /** true=plain `NAME = rhs`; false=for target/with-as/augmented assignment/walrus (value unknown). */
  plain: boolean;
}

/** Whether the candidate line's assignment prefix (LHS + `=`) is in the code zone (rules out fake assignments in docstrings/strings). */
function assignmentPrefixIsCode(doc: DocFaces, line: number, prefixLength: number): boolean {
  const start = doc.lineStarts[line] ?? 0;
  return spanIsCode(doc.mask, start, Math.max(prefixLength, 1));
}

/**
 * Search upward from fromLine (scope-limited, same metric as findNearestKeyMutation) for name's
 * most recent assignment. Recognizes rebinding forms: `for NAME in`/`with ... as NAME`/augmented assignment/walrus
 * -> plain=false; plain `NAME = rhs` -> plain=true. Scope tightens across def/class headers
 * (sibling method bodies are not crossed); not found -> null.
 */
function findNearestNameAssignment(doc: DocFaces, name: string, fromLine: number): NameAssignmentHit | null {
  const assign = new RegExp(`^[ \\t]*${escapeRegExp(name)}[ \\t]*=[ \\t]*`);
  const forTarget = new RegExp(`^[ \\t]*for[ \\t]+${escapeRegExp(name)}[ \\t]+in\\b`);
  const withAs = new RegExp(`\\bas[ \\t]+${escapeRegExp(name)}\\b`);
  const augmented = new RegExp(`^[ \\t]*${escapeRegExp(name)}[ \\t]*(?:[+\\-*/%&|^]|<<|>>|\\*\\*|//)=`);
  const walrus = new RegExp(`\\([ \\t]*${escapeRegExp(name)}[ \\t]*:=`);
  let scopeIndentLimit = Number.POSITIVE_INFINITY;
  for (let line = fromLine - 1; line >= 0; line -= 1) {
    const raw = doc.lines[line] ?? '';
    if (!raw.trim()) {
      continue;
    }
    const indent = indentOf(raw);
    if (indent < scopeIndentLimit) {
      const stripped = stripLineComment(raw);
      const simple = assign.exec(stripped);
      const prefixLength = simple ? simple[0].length : Math.max(indent, 1);
      if (assignmentPrefixIsCode(doc, line, prefixLength)) {
        if (simple) {
          return { line, rhs: stripped.slice(simple[0].length).trim(), plain: true };
        }
        if (forTarget.test(stripped) || augmented.test(stripped) || walrus.test(stripped) || withAs.test(stripped)) {
          return { line, rhs: '', plain: false };
        }
      }
    }
    if (/^\s*(?:async\s+def|def|class)\s/.test(raw)) {
      scopeIndentLimit = Math.min(scopeIndentLimit, indent + 1);
    }
  }
  return null;
}

/**
 * Constant key resolution (KSEM-CELL-07): rawKey itself a string literal -> resolve directly; identifier ->
 * most recent assignment's RHS a string literal -> dereference; rebinding (value unknown)/non-literal RHS/
 * no assignment found/non-identifier (concatenation/f-string/number) -> null (cannot infer, no guessing).
 */
export function resolveCellDataConstantKey(text: string, rawKey: string, line: number): string | null {
  return resolveConstantKeyInDoc(docFacesOf(text), rawKey, line);
}

function resolveConstantKeyInDoc(doc: DocFaces, rawKey: string, line: number): string | null {
  const direct = decodeStringLiteral(rawKey);
  if (direct !== null) {
    return direct;
  }
  if (!/^[A-Za-z_]\w*$/.test(rawKey)) {
    return null;
  }
  const hit = findNearestNameAssignment(doc, rawKey, line);
  if (!hit || !hit.plain) {
    return null;
  }
  return decodeStringLiteral(hit.rhs);
}

/**
 * cellData alias candidate names (KSEM-CELL-07): the NAME set of `NAME = self.cellData` occurrences in the full text
 * (trailing line comment stripped; the assignment prefix must sit in the lexical code zone, fake assignments inside docstrings do not count),
 * in order of appearance. `self` itself is not an alias.
 */
export function cellDataAliasNames(text: string): string[] {
  const doc = docFacesOf(text);
  const names: string[] = [];
  for (let line = 0; line < doc.lines.length; line += 1) {
    const stripped = stripLineComment(doc.lines[line] ?? '');
    const prefix = /^[ \t]*([A-Za-z_]\w*)[ \t]*=[ \t]*/.exec(stripped);
    if (!prefix || prefix[1] === 'self') {
      continue;
    }
    if (!assignmentPrefixIsCode(doc, line, prefix[0].length)) {
      continue;
    }
    if (stripped.slice(prefix[0].length).trim() === 'self.cellData' && !names.includes(prefix[1])) {
      names.push(prefix[1]);
    }
  }
  return names;
}

/** The alias's state at the target line. */
export interface CellDataAliasState {
  /** Most recent assignment is `NAME = self.cellData` and it has not been rebound. */
  valid: boolean;
  /** Alias still valid but a dynamic escape has occurred (existence no longer provable). */
  escaped: boolean;
  /** Most recent escape line (0-based); no escape -> null. */
  escapedLine: number | null;
  /** Alias assignment line (0-based); invalid -> -1. */
  aliasLine: number;
}

/**
 * Whether the name is (still) an alias of `self.cellData` at targetLine, and whether a dynamic escape
 * occurred within the alias segment. Rules:
 * - most recent assignment (scope-limited) is not `= self.cellData` (or a for/with-as/augmented/walrus rebinding)
 *   -> invalid;
 * - within the alias segment (assignment line+1 .. target line-1), the name appearing in a **non-cellData-operation** position -> escape:
 *   argument/return/attribute store/non-get method call/container literal; `NAME[...]`/`NAME.get(...)`
 *   and bare local references (`b = NAME` whole RHS) do not count; occurrences inside nested def/class bodies do not count
 *   (uncalled means not escaped, symmetric with the write-point scope metric).
 */
export function cellDataAliasState(text: string, name: string, targetLine: number): CellDataAliasState {
  const doc = docFacesOf(text);
  const hit = findNearestNameAssignment(doc, name, targetLine);
  if (!hit || !hit.plain || hit.rhs !== 'self.cellData') {
    return { valid: false, escaped: false, escapedLine: null, aliasLine: -1 };
  }
  const aliasLine = hit.line;
  const regex = receiverRegex(name);
  let escaped = false;
  let escapedLine: number | null = null;
  let nestedBodyIndent: number | null = null;
  for (let line = aliasLine + 1; line < targetLine; line += 1) {
    const raw = doc.lines[line] ?? '';
    if (!raw.trim()) {
      continue;
    }
    const indent = indentOf(raw);
    if (nestedBodyIndent !== null) {
      if (indent > nestedBodyIndent) {
        continue;
      }
      nestedBodyIndent = null;
    }
    if (/^\s*(?:async\s+def|def|class)\s/.test(raw)) {
      // Occurrences inside a def/class body do not count as escape (uncalled means it did not happen; symmetric with the write-point scope metric
      // - from the header line on, the body is skipped, exiting once indentation falls back); the def/class line itself (method name/params)
      // does not constitute an escape position
      nestedBodyIndent = indent;
      continue;
    }
    const stripped = stripLineComment(raw);
    const lineStart = doc.lineStarts[line] ?? 0;
    regex.lastIndex = 0;
    let match = regex.exec(stripped);
    while (match) {
      if (spanIsCode(doc.mask, lineStart + match.index, name.length)) {
        if (occurrenceEscapesCellData(stripped, match.index, name)) {
          escaped = true;
          escapedLine = line;
        }
      }
      match = regex.exec(stripped);
    }
  }
  return { valid: true, escaped, escapedLine, aliasLine };
}

/** Whether a single name occurrence constitutes a cellData escape (not subscript/get, not a bare whole local reference). */
function occurrenceEscapesCellData(stripped: string, at: number, name: string): boolean {
  const rest = stripped.slice(at + name.length).replace(/^[ \t]+/, '');
  if (rest.startsWith('[')) {
    return false; // cellData subscript operations (read/write/del are all tracked by the operation table)
  }
  if (/^\.get[ \t]*\(/.test(rest)) {
    return false; // cellData get read
  }
  // A bare whole local reference (`b = NAME`) is not an escape: the reference stays within the local scope
  const wholeRhs = new RegExp(`^[ \\t]*[A-Za-z_]\\w*[ \\t]*=[ \\t]*${escapeRegExp(name)}[ \\t]*$`);
  if (wholeRhs.test(stripped)) {
    return false;
  }
  return true;
}

/**
 * Whether the key is provably present at the target read point. Rules:
 * - the most recent **valid** write/del of the same key (walking up from the target, scope-limited) decides the state: write -> must-have,
 *   del -> must-not-have; writes/dels through an invalid alias (already rebound) do not count as evidence, keep searching earlier;
 * - an alias escape ({@link escape} with line) later than the most recent write/del (or with no write/del) -> existence is
 *   no longer provable (the outside may add/delete keys);
 * - no write/del and no escape -> initial state: key in the universe (def field/built-in/component slot) -> must-have,
 *   otherwise must-not-have.
 */
export function cellDataKeyProvablyPresent(
  ops: readonly CellDataKeyOperation[],
  target: CellDataKeyOperation,
  text: string,
  keyInUniverse: boolean,
  escape?: { line: number } | null
): boolean {
  const mutation = findNearestKeyMutation(ops, target, text);
  if (mutation && (!escape || mutation.line > escape.line)) {
    return mutation.kind === 'write';
  }
  if (escape) {
    return false;
  }
  return keyInUniverse;
}

/**
 * Walk up from the target to find the most recent valid write/del of the same key (scope-limited); writes/dels through an invalid alias are skipped
 * (after rebinding they operate on a different dict, not evidence of cellData existence). None -> null.
 * CELL-09 key tracking consumption (fake dels are queued in the same shape as real dels).
 */
export function findNearestKeyMutation(
  ops: readonly CellDataKeyOperation[],
  target: CellDataKeyOperation,
  text: string
): CellDataKeyOperation | null {
  const doc = docFacesOf(text);
  const opsByLine = new Map<number, CellDataKeyOperation[]>();
  for (const op of ops) {
    const list = opsByLine.get(op.line);
    if (list) {
      list.push(op);
    } else {
      opsByLine.set(op.line, [op]);
    }
  }
  const counts = (op: CellDataKeyOperation): boolean =>
    op.receiver === 'self.cellData' || cellDataAliasState(text, op.receiver, op.line).valid;
  // Same line: writes/dels before the target (smaller column order first)
  for (const op of opsByLine.get(target.line) ?? []) {
    if (
      op.key === target.key &&
      (op.kind === 'write' || op.kind === 'del') &&
      op.exprStart < target.exprStart &&
      counts(op)
    ) {
      return op;
    }
  }
  // Earlier lines: scope-limited (same metric as findNearestWrite) - stop at a def/class header
  let scopeIndentLimit = Number.POSITIVE_INFINITY;
  for (let line = target.line - 1; line >= 0; line -= 1) {
    const raw = doc.lines[line] ?? '';
    const indent = indentOf(raw);
    if (indent < scopeIndentLimit) {
      for (const op of opsByLine.get(line) ?? []) {
        if (op.key === target.key && (op.kind === 'write' || op.kind === 'del') && counts(op)) {
          return op;
        }
      }
    }
    if (/^\s*(?:async\s+def|def|class)\s/.test(raw)) {
      scopeIndentLimit = Math.min(scopeIndentLimit, indent + 1);
    }
  }
  return null;
}

/** String union dedup: `int | None`, `int | str`, `int | int` -> `int`. */
function unionTypes(types: string[]): string {
  const seen: string[] = [];
  for (const type of types) {
    if (!seen.includes(type)) {
      seen.push(type);
    }
  }
  return seen.join(' | ');
}

/** Input surface for read type inference. */
export interface CellDataReadTypeInput {
  accessKind: 'subscript' | 'get';
  /** Field type annotation (after resolving the def field typeLabel); null=unknown, no hint. */
  fieldAnnotation: string | null;
  /** Whether get carries a default argument. */
  hasDefault: boolean;
  /** Default argument type annotation; null=cannot be inferred (unknown). */
  defaultAnnotation: string | null;
  /** Whether the key is provably present right now. */
  provablyPresent: boolean;
}

/**
 * cellData read type:
 * - subscript -> field type (a missing subscript throws KeyError, always non-null);
 * - get and must-have -> field type (default unreachable);
 * - get and not must-have, no default -> field | None;
 * - get and not must-have, with default (type known) -> field | default (dedup);
 * - get and not must-have, with default (type unknown) -> null (no precise union, no guessing);
 * - field type unknown -> null (only surface what can be inferred).
 */
export function resolveCellDataReadType(input: CellDataReadTypeInput): string | null {
  const field = input.fieldAnnotation;
  if (!field) {
    return null;
  }
  if (input.accessKind === 'subscript') {
    return field;
  }
  if (input.provablyPresent) {
    return field;
  }
  if (input.hasDefault) {
    if (input.defaultAnnotation === null) {
      return null;
    }
    return unionTypes([field, input.defaultAnnotation]);
  }
  return unionTypes([field, 'None']);
}

/** cellData read hint placement (pure computation): pure assignment RHS -> after the target variable; otherwise past the end of the expression. */
export function cellDataHintPosition(
  lineText: string,
  op: CellDataKeyOperation
): { line: number; character: number } {
  const assign = /^(\s*)([A-Za-z_]\w*)\s*=\s*(?!=)(.+)$/.exec(lineText);
  if (assign) {
    const rhsStart = assign[1].length + assign[2].length + 3; // indent + name + ` = `
    const rhsText = assign[3].trim();
    const exprText = lineText.slice(op.exprStart, op.exprEnd).trim();
    // Pure assignment RHS (the read expression is exactly the whole RHS) -> the hint lands after the target variable
    if (op.exprStart === rhsStart && exprText === rhsText) {
      return { line: op.line, character: assign[1].length + assign[2].length };
    }
  }
  return { line: op.line, character: op.exprEnd };
}
