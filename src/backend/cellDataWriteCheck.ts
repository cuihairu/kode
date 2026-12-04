/**
 * KSEM-CELL-08: write-type validation diagnostics for known cellData fields.
 * Data source = the CELL-04 key universe (fetchCellDataKeys: kind/typeLabel/
 * sourceFile/sourceLine); write sites / aliases / constant keys reuse
 * CELL-06/07 (scanCellDataKeyOperations + cellDataAliasState /
 * resolveCellDataConstantKey). Engine facts (the datatypes.cpp
 * `DataTypes::initialize` registry, same source as kbengineMetadata): integer
 * scalar bit width and sign fix the range; FLOAT/DOUBLE numeric;
 * STRING/UNICODE string; BLOB byte stream; VECTOR2/3/4 fixed-length numeric
 * vector; PYTHON and PY_DICT/PY_TUPLE/PY_LIST/ENTITYCALL take the Python
 * object surface and are not checked; ARRAY/FIXED_DICT/types.xml custom alias
 * structures are unknown -> not checked (honest boundary).
 *
 * Pure logic layer, does not import vscode. Judgement (conservative surface,
 * false positive = 0 first):
 * - only `write` is checked (index `= ` direct assignment; augmented
 *   assignment / `.get` count as reads and do not participate);
 * - the receiver must be valid: a direct write to self.cellData, or the most
 *   recent assignment of a CELL-07 alias is still `= self.cellData` (after a
 *   rebinding, the write targets a different dict, so no check); alias escape
 *   does not affect the write type (escaping only lowers read-site
 *   existence, the dict shape stays the same);
 * - the key is in the universe and has a typeLabel; unknown key / no type /
 *   type not in the scalar table -> no check (unknown keys belong to
 *   CELL-09/10);
 * - the RHS must be a **whole single-line literal** (trailing content /
 *   broken multi-line / name / call -> no guessing);
 * - structure surface: string -> numeric/vector, None/dict/set ->
 *   numeric/string/byte stream/vector, list -> numeric/string scalar,
 *   bytes -> string/numeric = mismatch; bool is an int subclass, not
 *   reported; float literal -> integer scalar is reported (does not match
 *   the declared structure);
 * - range surface: an integer literal outside the engine scalar range
 *   (negative into unsigned / out of bounds) is reported;
 * - VECTOR2/3/4: the arity of a sequence literal is countable from syntax --
 *   an arity mismatch is reported; when the arity matches, all-numeric
 *   literal elements are not reported, other literals (string/None/dict) are
 *   reported, and elements containing an unknown expression are not guessed.
 */

import { l10nText } from '../nlsRuntime';
import {
  cellDataAliasNames,
  cellDataAliasState,
  scanCellDataKeyOperations,
  type CellDataKeyOperation
} from './cellDataReadType';
import type { CellDataKeyEntry, CellDataRelatedLocation } from './cellDataCompletion';
import { findLineCommentIndex } from './globalDataIndexCore';
// The engine scalar family's truth source (pulled out 2026-11-14 as src/backend/scalarFamilies.ts by SER-10, for the
// serialization schema lane's shared table, zero vscode; CELL-08 zero behavior change)
import { SCALAR_FAMILIES, type ScalarFamily } from './scalarFamilies';

export const CELL_DATA_WRITE_TYPE_DIAGNOSTIC_CODE = 'kbengine.cellDataWriteType';
export const CELL_DATA_WRITE_DIAGNOSTICS_ENABLED_DEFAULT = true;

/** The message template's single source (the structure face). */
export function renderCellDataWriteStructureMessage(
  key: string,
  expected: string,
  source: string,
  actual: string
): string {
  return l10nText(
    'cellData["{key}"] expects {expected} as declared in {source}; got {actual}',
    { key, expected, source, actual }
  );
}

/** The message template's single source (the range face). */
export function renderCellDataWriteRangeMessage(
  key: string,
  value: string,
  expected: string,
  source: string
): string {
  return l10nText(
    'cellData["{key}"] value {value} is out of range for {expected} as declared in {source}',
    { key, value, expected, source }
  );
}

/** One known-field write-type mismatch. */
export interface CellDataWriteFinding {
  line: number;
  /** The RHS literal's start column (0-based character column). */
  character: number;
  length: number;
  key: string;
  typeLabel: string;
  /** The actual value class (str/int/None/…). */
  actual: string;
  /** The mismatch face: structure = a structural mismatch; range = an integer outside the engine's scalar range. */
  reason: 'structure' | 'range';
  /** The key's declaring file name (`{from}.def` / the builtin evidence path; used by KSEM-CELL-14's related jump). */
  declaredFile: string | null;
  /** The key's declaring line (the Rust sourceLine, a 1-based human line number; builtin/absent -> null). */
  declaredLine: number | null;
  message: string;
}

/** A diagnostic item (pure data; the extension side converts to vscode.Diagnostic, tests need no vscode).
 * related = the declaration anchor (KSEM-CELL-14's related jump; the assembly face passes it in after resolveCellDataDeclAnchor resolves). */
export interface CellDataWriteDiagnosticItem {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  message: string;
  severity: 'Warning';
  source: 'kbengine';
  code: string;
  related?: CellDataRelatedLocation;
}

/** The literal value class (present only when the RHS is exactly one literal; otherwise unknown, no guessing). */
type ValueLiteral =
  | { class: 'none' }
  | { class: 'bool' }
  | { class: 'int'; value: bigint }
  | { class: 'float' }
  | { class: 'str' }
  | { class: 'bytes' }
  | { class: 'sequence'; sequenceClass: 'list' | 'tuple'; arity: number; elements: ValueLiteral[] | null }
  | { class: 'dict' }
  | { class: 'set' }
  | { class: 'unknown' };

const DEC_INT = /^[-+]?\d[\d_]*$/;
const RADIX_INT = /^[-+]?(?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+)$/;
const FLOAT_LITERAL =
  /^[-+]?(?:\d[\d_]*\.(?:\d[\d_]*)?(?:[eE][-+]?\d+)?|\.\d[\d_]*(?:[eE][-+]?\d+)?|\d[\d_]*[eE][-+]?\d+)$/;

/** Classify the whole RHS literal (a class is given only when the whole segment is exactly one literal; broken/trailing expression -> unknown). */
export function classifyCellDataWriteValue(text: string): ValueLiteral {
  const s = text.trim();
  if (!s) {
    return { class: 'unknown' };
  }
  if (s === 'None') {
    return { class: 'none' };
  }
  if (s === 'True' || s === 'False') {
    return { class: 'bool' };
  }
  if (DEC_INT.test(s) || RADIX_INT.test(s)) {
    // Parse exactly via BigInt (decimal/0x/0o/0b are isomorphic; 64-bit boundaries do not fall into double rounding)
    return { class: 'int', value: BigInt(s.replace(/_/g, '')) };
  }
  if (FLOAT_LITERAL.test(s)) {
    return { class: 'float' };
  }
  const stringLiteral = /^([rRuUbBfF]{0,2})(['"])/.exec(s);
  if (stringLiteral) {
    // No guessing on trailing content (concatenation/attribute access): the string must end right after the closing quote
    const quote = stringLiteral[2];
    const body = s.slice(stringLiteral[0].length);
    const close = scanQuotedEnd(body, quote);
    if (close === null || body.slice(close).trim() !== '') {
      return { class: 'unknown' };
    }
    return /[bB]/.test(stringLiteral[1]) ? { class: 'bytes' } : { class: 'str' };
  }
  if (s[0] === '[' || s[0] === '(') {
    const sequenceClass = s[0] === '[' ? 'list' : 'tuple';
    const inner = scanBracketBody(s);
    if (inner === null) {
      return { class: 'unknown' }; // multi-line/unclosed: class is decidable but arity is not countable, no guessing
    }
    const rawElements = splitTopLevelCommas(inner);
    const isTupleSingleton = sequenceClass === 'tuple' && rawElements.length === 1 && !inner.includes(',');
    if (isTupleSingleton) {
      // `(5)` is a parenthesized expression, not a tuple; `, ` (trailing comma) is what makes a single-element tuple
      const innerLiteral = classifyCellDataWriteValue(rawElements[0]);
      return innerLiteral.class === 'unknown' ? { class: 'unknown' } : innerLiteral;
    }
    if (sequenceClass === 'tuple' && rawElements.length === 1 && rawElements[0].trim() === '') {
      return { class: 'sequence', sequenceClass, arity: 0, elements: [] };
    }
    const elements = rawElements.map(element => classifyCellDataWriteValue(element));
    // Elements containing unknown (names/calls/broken) -> keep the arity only, do not guess the element surface
    const allKnown = elements.every(element => element.class !== 'unknown');
    return {
      class: 'sequence',
      sequenceClass,
      arity: rawElements.length,
      elements: allKnown ? elements : null
    };
  }
  if (s[0] === '{') {
    const inner = scanBracketBody(s);
    if (inner === null) {
      return { class: 'unknown' }; // multi-line/broken/trailing expression: no guessing
    }
    if (inner.trim() === '') {
      return { class: 'dict' }; // an empty `{}` is a dict, not a set
    }
    return hasTopLevelColon(inner) ? { class: 'dict' } : { class: 'set' };
  }
  return { class: 'unknown' };
}

/** Scan inside a quoted body: return the index right after the closing quote (unclosed -> null). Handles `\` escapes. */
function scanQuotedEnd(body: string, quote: string): number | null {
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] === '\\') {
      index += 1;
      continue;
    }
    if (body[index] === quote) {
      // Triple quote: it only closes when the same character appears three times in a row
      if (body.slice(index, index + 3) === quote.repeat(3)) {
        return index + 3;
      }
      return index + 1;
    }
  }
  return null;
}

/** First bracket body: return the inner text of the first bracket pair (must be closed and terminal; otherwise null). */
function scanBracketBody(s: string): string | null {
  const open = s[0];
  const close = open === '[' ? ']' : open === '(' ? ')' : '}';
  let depth = 0;
  let index = 0;
  while (index < s.length) {
    const ch = s[index];
    if (ch === '\'' || ch === '"') {
      const after = scanQuotedEnd(s.slice(index + 1), ch);
      if (after === null) {
        return null;
      }
      index += 1 + after;
      continue;
    }
    if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        // The bracket body must be terminal after closing (a trailing expression means this is part of a larger expression, so do not guess the whole segment)
        if (s.slice(index + 1).trim() !== '') {
          return null;
        }
        return s.slice(1, index);
      }
    }
    index += 1;
  }
  return null;
}

/** Split on top-level commas (depth/quote aware; empty segments dropped). */
function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let index = 0;
  while (index < body.length) {
    const ch = body[index];
    if (ch === '\'' || ch === '"') {
      const after = scanQuotedEnd(body.slice(index + 1), ch);
      if (after === null) {
        return [body];
      }
      index += 1 + after;
      continue;
    }
    if (ch === '[' || ch === '(' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === ')' || ch === '}') {
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, index));
      start = index + 1;
    }
    index += 1;
  }
  parts.push(body.slice(start));
  return parts.filter(part => part.trim() !== '');
}

/** Top-level colon test (depth/quote aware; the boundary between dict literals and set literals). */
function hasTopLevelColon(body: string): boolean {
  let depth = 0;
  let index = 0;
  while (index < body.length) {
    const ch = body[index];
    if (ch === '\'' || ch === '"') {
      const after = scanQuotedEnd(body.slice(index + 1), ch);
      if (after === null) {
        return false;
      }
      index += 1 + after;
      continue;
    }
    if (ch === '[' || ch === '(' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === ')' || ch === '}') {
      depth -= 1;
    } else if (ch === ':' && depth === 0) {
      return true;
    }
    index += 1;
  }
  return false;
}

/** actual text. */
function actualLabel(literal: ValueLiteral): string {
  switch (literal.class) {
    case 'none':
      return 'None';
    case 'bool':
      return 'bool';
    case 'int':
      return 'int';
    case 'float':
      return 'float';
    case 'str':
      return 'str';
    case 'bytes':
      return 'bytes';
    case 'sequence':
      return literal.sequenceClass;
    case 'dict':
      return 'dict';
    case 'set':
      return 'set';
    default:
      return 'unknown';
  }
}

/** One write's mismatch verdict (no mismatch -> null). */
function checkWriteAgainstFamily(
  literal: ValueLiteral,
  family: ScalarFamily
): { reason: 'structure' | 'range'; actual: string; valueText?: string } | null {
  // The whole segment unresolvable (a name/call/cross-line/trailing expression) = unknown = no guessing; never report a mismatch from it
  if (literal.class === 'unknown') {
    return null;
  }
  switch (family.kind) {
    case 'integer': {
      if (literal.class === 'int' || literal.class === 'bool') {
        if (literal.class === 'int' &&
          ((family.min !== undefined && literal.value < family.min) ||
            (family.max !== undefined && literal.value > family.max))) {
          return { reason: 'range', actual: 'int', valueText: literal.value.toString() };
        }
        return null;
      }
      return { reason: 'structure', actual: actualLabel(literal) };
    }
    case 'float': {
      if (literal.class === 'int' || literal.class === 'bool' || literal.class === 'float') {
        return null;
      }
      return { reason: 'structure', actual: actualLabel(literal) };
    }
    case 'str': {
      if (literal.class === 'str') {
        return null;
      }
      return { reason: 'structure', actual: actualLabel(literal) };
    }
    case 'bytes': {
      if (literal.class === 'bytes') {
        return null;
      }
      return { reason: 'structure', actual: actualLabel(literal) };
    }
    case 'vector': {
      if (literal.class !== 'sequence') {
        return { reason: 'structure', actual: actualLabel(literal) };
      }
      if (literal.arity !== family.arity) {
        return {
          reason: 'structure',
          actual: `${literal.sequenceClass} of ${literal.arity}`
        };
      }
      // arity matches: all-numeric-literal elements do not report; elements containing other literals (strings/None/dicts)
      // report; elements containing unknown expressions are never guessed (elements=null)
      if (literal.elements) {
        const nonNumber = literal.elements.find(
          element => element.class !== 'int' && element.class !== 'bool' && element.class !== 'float'
        );
        if (nonNumber) {
          return { reason: 'structure', actual: `${literal.sequenceClass} with ${actualLabel(nonNumber)} component` };
        }
      }
      return null;
    }
  }
}

/** The declaration source segment (`Avatar.def:5` for a def field; builtin/no line number gives only the file segment). */
function sourceSegment(entry: CellDataKeyEntry): string {
  if (entry.sourceLine != null && entry.sourceFile) {
    return `${entry.sourceFile}:${entry.sourceLine}`;
  }
  return entry.sourceFile ?? entry.key;
}

/**
 * The known-field write-type validation (a pure function). text is the full text; entries is CELL-04's key universe.
 * Write-point scanning/alias pinning/constant keys all reuse CELL-06/07's same face; no valid write points, all keys
 * unknown, or a type outside the scalar table -> an empty set.
 */
export function analyzeCellDataFieldWrites(
  text: string,
  entries: readonly CellDataKeyEntry[]
): CellDataWriteFinding[] {
  const receiverNames = ['self.cellData', ...cellDataAliasNames(text)];
  const ops = scanCellDataKeyOperations(text, receiverNames);
  if (ops.length === 0 || entries.length === 0) {
    return [];
  }
  const entryByLiteral = new Map<string, CellDataKeyEntry>();
  for (const entry of entries) {
    entryByLiteral.set(entry.key, entry);
  }
  const lines = text.split(/\r?\n/);
  const findings: CellDataWriteFinding[] = [];
  for (const op of ops) {
    if (op.kind !== 'write') {
      continue;
    }
    if (op.receiver !== 'self.cellData' && !cellDataAliasState(text, op.receiver, op.line).valid) {
      continue; // the rebound alias writes a different dict, not the cellData field
    }
    const entry = entryByLiteral.get(op.key);
    if (!entry || !entry.typeLabel) {
      continue; // unknown keys (the CELL-09/10 faces) or untyped: not checked
    }
    const family = SCALAR_FAMILIES.get(entry.typeLabel);
    if (!family) {
      continue; // the PYTHON family/ARRAY/FIXED_DICT/custom aliases: structure unknown, no guessing
    }
    const rhs = writeRhsLiteral(lines[op.line] ?? '', op);
    if (!rhs) {
      continue;
    }
    const literal = classifyCellDataWriteValue(rhs.text);
    const verdict = checkWriteAgainstFamily(literal, family);
    if (!verdict) {
      continue;
    }
    const source = sourceSegment(entry);
    const message = verdict.reason === 'range'
      ? renderCellDataWriteRangeMessage(op.key, verdict.valueText ?? '', family.label, source)
      : renderCellDataWriteStructureMessage(op.key, family.label, source, verdict.actual);
    findings.push({
      line: op.line,
      character: rhs.start,
      length: rhs.length,
      key: op.key,
      typeLabel: entry.typeLabel,
      actual: verdict.actual,
      reason: verdict.reason,
      declaredFile: entry.sourceFile ?? null,
      declaredLine: entry.sourceLine ?? null,
      message
    });
  }
  return findings;
}

/**
 * The write point's RHS literal segment (the first segment after `=` with the trailing comment stripped; the `=`
 * position is anchored by op.exprEnd, the same criteria as classifyKind). No `=`/an empty segment -> null.
 */
function writeRhsLiteral(
  lineText: string,
  op: CellDataKeyOperation
): { text: string; start: number; length: number } | null {
  const commentAt = findLineCommentIndex(lineText);
  const stripped = commentAt === -1 ? lineText : lineText.slice(0, commentAt);
  const eq = stripped.indexOf('=', op.exprEnd);
  if (eq < 0) {
    return null;
  }
  let start = eq + 1;
  while (start < stripped.length && /\s/.test(stripped[start])) {
    start += 1;
  }
  const text = stripped.slice(start).trim();
  if (!text) {
    return null;
  }
  return { text, start, length: stripped.slice(start).trimEnd().length };
}

/** finding -> a diagnostic item (pure data; the extension side converts to vscode.Diagnostic). */
export function cellDataWriteFindingToItem(
  finding: CellDataWriteFinding,
  related?: CellDataRelatedLocation
): CellDataWriteDiagnosticItem {
  return {
    range: {
      start: { line: finding.line, character: finding.character },
      end: { line: finding.line, character: finding.character + finding.length }
    },
    message: finding.message,
    severity: 'Warning',
    source: 'kbengine',
    code: CELL_DATA_WRITE_TYPE_DIAGNOSTIC_CODE,
    ...(related ? { related } : {})
  };
}

// ---- the KSEM-STRUCT-04 reuse face (the same engine scalar truth source; the table is never copied) ----

/** The literal value class (STRUCT-04's FD construction validation reuses this to classify by value segment). */
export type CellDataValueLiteral = ValueLiteral;

/** The engine scalar expectation copy; a non-scalar type (the PYTHON family/ARRAY/FIXED_DICT/custom aliases) -> null. */
export function cellDataScalarFamilyLabel(typeLabel: string): string | null {
  return SCALAR_FAMILIES.get(typeLabel)?.label ?? null;
}

/**
 * The structure-face verdict (STRUCT-04's FD construction field values reuse this): a non-scalar type or an
 * unresolvable segment -> null (no verdict); the range face out of bounds -> ok (STRUCT-05's lane; this face does not
 * report); a structural mismatch -> ok:false + the actual copy.
 */
export function judgeCellDataValueStructure(
  literal: CellDataValueLiteral,
  typeLabel: string
): { ok: true } | { ok: false; actual: string } | null {
  const family = SCALAR_FAMILIES.get(typeLabel);
  if (!family) {
    return null;
  }
  const verdict = checkWriteAgainstFamily(literal, family);
  if (!verdict) {
    return { ok: true };
  }
  if (verdict.reason === 'range') {
    return { ok: true }; // the range face belongs to STRUCT-05; the construction face never double-reports
  }
  return { ok: false, actual: verdict.actual };
}

// ---- the KSEM-STRUCT-05 reuse face (the same engine scalar truth source; the table is never copied) ----

/** STRUCT-05's scalar assignment verdict result: the range face is not exempted here. */
export interface CellDataValueVerdict {
  reason: 'structure' | 'range';
  /** The actual value class copy. */
  actual: string;
  /** The range face: the implicated integer literal's text. */
  valueText?: string;
}

/**
 * The full verdict (STRUCT-05's def property/FD field/array element scalar assignments reuse this): a non-scalar type
 * or an unresolvable segment -> null (no verdict); a structural or range mismatch -> the mismatch face. Shares
 * SCALAR_FAMILIES with judgeCellDataValueStructure; only the range face is not exempted.
 */
export function judgeCellDataValueWithRange(
  literal: CellDataValueLiteral,
  typeLabel: string
): CellDataValueVerdict | null {
  const family = SCALAR_FAMILIES.get(typeLabel);
  if (!family) {
    return null;
  }
  return checkWriteAgainstFamily(literal, family);
}
