/**
 * KSEM-STRUCT-04: FIXED_DICT construction site diagnostics (missing keys/extra keys/field value structure mismatch).
 *
 * Engine ground truth (fixeddict.h: pyscript::Map, anchored by the STRUCT-01/02 inventory): an FD is a closed
 * dict — the field set is closed in types.xml <Properties> declaration order; the script side builds a dict
 * literal and assigns it to an FD-typed target. A definite structural consumer = the assignment target resolves to an FD container:
 * - `self.<prop> = {…}` (the def property <Type> is an FD alias);
 * - `self.<prop>["<key>"]… = {…}` (chain resolution lands on an FD field, reusing STRUCT-02's
 *   resolveFixedDictSubscriptKey single resolution chain).
 *
 * Pure logic layer, no vscode import. Rulings (conservative face, false positives = 0 first):
 * - only whole-line `self.<prop>[keys…] = {` shapes are taken; bare-name targets/chained RHS/augmented
 *   assignment/`==`/call targets are never taken over — plain dicts carry no closed-set constraint (acceptance wording);
 * - the RHS literal is brace-matched across lines (bounded window, quote/line-comment aware; the triple-quote state
 *   continues across lines); unclosed → the whole point is not guessed;
 * - all keys literal with no `** spread`/dynamic keys → missing keys are decidable (declared set − literal keys);
 *   with a spread or dynamic keys (f-string/variable/bytes keys) → the key universe is open, missing keys are not
 *   reported, extra keys still are (a spread cannot bring back a literal multi-key);
 * - the field value structure face reuses CELL-08's same engine scalar ground truth (cellDataScalarFamilyLabel
 *   /judgeCellDataValueStructure): only builtin scalar fields are ruled by literal value class; the range face is
 *   left to KSEM-STRUCT-05, not duplicated here; non-scalar fields (FD/ARRAY/PYTHON family/custom
 *   aliases) are not ruled; a value that is not a whole literal (name/call/fragment) → unknown, not guessed;
 * - deep fields inside nested literals (a value that is itself a dict) are not descended in this batch — the top-level
 *   key set and top-level scalar value face land first; the deep face belongs to a later batch (honest boundary, see the record §5).
 */

import { l10nText } from '../nlsRuntime';
import type { CustomTypeInfo } from '../definitionWorkspace';
import { FIXED_DICT_TYPE_NAME } from './kbengineMetadata';
import { resolveAnnotationTypeWithReason } from '../pythonTypeStubs';
import {
  classifyCellDataWriteValue,
  cellDataScalarFamilyLabel,
  judgeCellDataValueStructure,
  type CellDataValueLiteral
} from './cellDataWriteCheck';
import {
  resolveFixedDictSubscriptKey,
  type FixedDictChainSegment
} from './fixedDictSubscript';
import { findLineCommentIndex } from './globalDataIndexCore';

export const FIXED_DICT_CONSTRUCT_DIAGNOSTIC_CODE = 'kbengine.fixedDictConstruct';
export const FIXED_DICT_CONSTRUCT_DIAGNOSTICS_ENABLED_DEFAULT = true;

/** Upper bound (lines) of the brace-matching window for a cross-line literal; unclosed means the whole point is not guessed. */
const FIXED_DICT_CONSTRUCT_MAX_SPAN_LINES = 100;

/** One construction site mismatch. */
export interface FixedDictConstructFinding {
  line: number;
  /** 0-based character column. */
  character: number;
  length: number;
  /** Mismatch face: missing = a declared field is absent; extra = a literal key not in the declared set; type = field value structure mismatch. */
  kind: 'missing' | 'extra' | 'type';
  /** FD container type name (POSITION etc.). */
  container: string;
  /** missing: absent field names (declaration-order comma string); extra/type: the keys involved. */
  key: string;
  /** type face: expected engine scalar wording. */
  expected: string;
  /** type face: actual value class wording. */
  actual: string;
  /** Declaration source segment (`types.xml:12`; only the container name when unresolvable). */
  source: string;
  /** Target expression (`self.pos` / `self.info["pos"]`). */
  target: string;
  message: string;
}

/** Diagnostic item (pure data; the extension side converts to vscode.Diagnostic, tests stay vscode-free). */
export interface FixedDictConstructDiagnosticItem {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  message: string;
  severity: 'Warning' | 'Information';
  source: 'kbengine';
  code: string;
}

/** def property → def <Type> text (same contract as the STRUCT-02/03 receiver typing locator). */
export type FixedDictConstructResolve = (propertyName: string) => Promise<string | null>;

/** Single source of the message template (missing key face). */
export function renderFixedDictConstructMissingMessage(
  target: string,
  container: string,
  fields: string,
  source: string
): string {
  return l10nText(
    '{target} constructs {container} but is missing field(s) {fields} declared in {source}',
    { target, container, fields, source }
  );
}

/** Single source of the message template (extra key face). */
export function renderFixedDictConstructExtraMessage(
  key: string,
  container: string,
  source: string
): string {
  return l10nText(
    '"{key}" is not a field of {container} (declared in {source}); a FIXED_DICT construction accepts only declared fields',
    { key, container, source }
  );
}

/** Single source of the message template (field value structure face). */
export function renderFixedDictConstructTypeMessage(
  target: string,
  key: string,
  expected: string,
  source: string,
  actual: string
): string {
  return l10nText(
    '{target} field "{key}" expects {expected} as declared in {source}; got {actual}',
    { target, key, expected, source, actual }
  );
}

/** Declaration source segment (types.xml base name: line). */
export function containerSource(container: CustomTypeInfo): string {
  const base = container.filePath.split(/[\\/]/).pop() ?? container.name;
  return container.line > 0 ? `${base}:${container.line}` : base;
}

/** Annotation/type name → FD container (name directly matches aliasType; alias chains are digested by the upstream resolution chain).
 * KSEM-STRUCT-07: implementedBy types are exempt — the in-memory form is redefined by the implementing class
 * (createObjFromDict in any shape), and the keys a dict literal lines up with are defined by the implementing
 * class, not FIXED_DICT Properties (which only describes the transport/storage form); validating the in-memory
 * construction site against the declared key set would treat the implementing object as a TypedDict, so it is not taken over. */
function fdContainerOfAnnotation(
  annotation: string | null | undefined,
  customTypes: readonly CustomTypeInfo[]
): CustomTypeInfo | null {
  const trimmed = annotation?.trim();
  if (!trimmed) {
    return null;
  }
  return customTypes.find(
    info =>
      info.name === trimmed &&
      info.aliasType === FIXED_DICT_TYPE_NAME &&
      !info.implementedBy
  ) ?? null;
}

/** Cross-line brace matching result: the content string + each line's start index within it (for offset mapping). */
export interface MatchedBraces {
  joined: string;
  /** Start index in joined of line i within the matching window (absolute line number startLine+i). */
  lineStarts: number[];
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

/** Triple-quote state: decide whether pos holds 3 consecutive identical quote characters. */
function isTripleQuote(text: string, pos: number, quote: string): boolean {
  return text.slice(pos, pos + 3) === quote.repeat(3);
}

/**
 * Brace-match across lines starting from the `{` at (startLine, startColumn) (quote/escape/line-comment
 * aware; comments are blanked in place with spaces to keep the offset mapping aligned; the triple-quote
 * state continues across lines). Window out of bounds or unclosed → null (the whole point is not guessed).
 */
export function matchDictBraces(
  lines: readonly string[],
  startLine: number,
  startColumn: number
): MatchedBraces | null {
  const collected: string[] = [];
  const lineStarts: number[] = [];
  let depth = 0;
  let stringQuote: string | null = null;
  let stringTriple = false;
  for (let line = startLine; line < Math.min(lines.length, startLine + FIXED_DICT_CONSTRUCT_MAX_SPAN_LINES); line += 1) {
    lineStarts.push(collected.length);
    const text = lines[line];
    let column = line === startLine ? startColumn : 0;
    while (column < text.length) {
      const ch = text[column];
      if (stringQuote !== null) {
        if (ch === '\\') {
          collected.push(ch);
          if (column + 1 < text.length) {
            collected.push(text[column + 1]);
          }
          column += 2;
          continue;
        }
        collected.push(ch);
        if (stringTriple) {
          if (isTripleQuote(text, column, stringQuote)) {
            collected.push(text[column + 1]);
            collected.push(text[column + 2]);
            column += 3;
            stringQuote = null;
            stringTriple = false;
          } else {
            column += 1;
          }
          continue;
        }
        if (ch === stringQuote) {
          stringQuote = null; // Only the closing quote character exits string state (exiting early would mistake the closing quote for a new string start)
        }
        column += 1;
        continue;
      }
      if (ch === '#' ) {
        // Line comment: blanked to spaces in place (offset mapping stays aligned); the line ends here
        while (column < text.length) {
          collected.push(' ');
          column += 1;
        }
        break;
      }
      if (ch === '\'' || ch === '"') {
        if (isTripleQuote(text, column, ch)) {
          stringQuote = ch;
          stringTriple = true;
          collected.push(text.slice(column, column + 3));
          column += 3;
          continue;
        }
        stringQuote = ch;
        collected.push(ch);
        column += 1;
        continue;
      }
      if (ch === '{') {
        depth += 1;
        collected.push(ch);
        column += 1;
        continue;
      }
      if (ch === '}') {
        depth -= 1;
        collected.push(ch);
        column += 1;
        if (depth === 0) {
          return {
            joined: collected.join(''),
            lineStarts,
            startLine,
            startColumn,
            endLine: line,
            endColumn: column
          };
        }
        continue;
      }
      collected.push(ch);
      column += 1;
    }
  }
  return null; // Unclosed within the window
}

/** joined index → (line, column). The first matched line's content starts at `{`, so the column adds the open brace's absolute column;
 * later lines start at column 0, unchanged. */
function indexToPos(matched: MatchedBraces, index: number): { line: number; character: number } {
  let row = 0;
  for (let i = 1; i < matched.lineStarts.length; i += 1) {
    if (matched.lineStarts[i] <= index) {
      row = i;
    } else {
      break;
    }
  }
  const column = index - matched.lineStarts[row];
  return {
    line: matched.startLine + row,
    character: row === 0 ? matched.startColumn + column : column
  };
}

/** Key-value pair (offsets already converted to absolute line/column). */
export interface DictPair {
  /** Literal key name; dynamic keys (f-string/variable/bytes/fragment) → null (universe open). */
  key: string | null;
  keyStart: { line: number; character: number };
  keyLength: number;
  /** `** spread` marker (universe open). */
  spread: boolean;
  valueStart: { line: number; character: number };
  valueText: string;
}

/**
 * Top-level comma split pairs (quote/depth aware; key/value delimited by the first top-level colon). Nested
 * `{…}`/`[…]` inside a value raises depth and is not mis-split; a lambda's top-level colon would mis-split —
 * the value classification lands on unknown, an honest degradation, no false positive. Bare segments without
 * a colon (`**spread`/fragment) set openUniverse — the key universe is open, missing keys are undecidable.
 */
export function parseDictPairs(matched: MatchedBraces): { pairs: DictPair[]; openUniverse: boolean } {
  const body = matched.joined;
  const openBrace = body.indexOf('{');
  const closeBrace = body.lastIndexOf('}');
  const inner = body.slice(openBrace + 1, closeBrace);
  const innerBase = openBrace + 1;
  const pairs: DictPair[] = [];
  let openUniverse = false;

  // Top-level comma split (returns original inner indices)
  const commas: number[] = [];
  let depth = 0;
  let quote: string | null = null;
  let triple = false;
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (quote !== null) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (triple) {
        if (isTripleQuote(inner, i, quote)) {
          i += 3;
          quote = null;
          triple = false;
        } else {
          i += 1;
        }
        continue;
      }
      if (ch === quote) {
        quote = null; // Only the closing quote character exits string state
      }
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      if (isTripleQuote(inner, i, ch)) {
        quote = ch;
        triple = true;
        i += 3;
        continue;
      }
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '[' || ch === '(' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === ')' || ch === '}') {
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      commas.push(i);
    }
    i += 1;
  }

  const segments: Array<{ start: number; end: number }> = [];
  let segStart = 0;
  for (const at of commas) {
    segments.push({ start: segStart, end: at });
    segStart = at + 1;
  }
  segments.push({ start: segStart, end: inner.length });

  for (const segment of segments) {
    const raw = inner.slice(segment.start, segment.end);
    if (!raw.trim()) {
      continue; // Empty segment from a trailing comma
    }
    // First top-level colon (quote/depth aware)
    let colonAt = -1;
    depth = 0;
    quote = null;
    triple = false;
    i = 0;
    while (i < raw.length) {
      const ch = raw[i];
      if (quote !== null) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (triple) {
          if (isTripleQuote(raw, i, quote)) {
            i += 3;
            quote = null;
            triple = false;
          } else {
            i += 1;
          }
          continue;
        }
        if (ch === quote) {
          quote = null; // Only the closing quote character exits string state
        }
        i += 1;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        if (isTripleQuote(raw, i, ch)) {
          quote = ch;
          triple = true;
          i += 3;
          continue;
        }
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '[' || ch === '(' || ch === '{') {
        depth += 1;
      } else if (ch === ']' || ch === ')' || ch === '}') {
        depth -= 1;
      } else if (ch === ':' && depth === 0) {
        colonAt = i;
        break;
      }
      i += 1;
    }
    if (colonAt < 0) {
      // No key-value shape: bare `**x` spread (or a fragment segment) — the key universe is open
      openUniverse = true;
      continue;
    }

    const keyPart = raw.slice(0, colonAt);
    const valuePart = raw.slice(colonAt + 1);
    const keyTrim = keyPart.trim();
    const valueTrim = valuePart.trim();

    // Absolute positions: keyPart/valuePart absolute indices in inner → joined indices (the 0-based offset
    // is innerBase); indexOf(keyTrim) already includes leading key whitespace, and valueLead likewise counts once each
    const keyAbs = indexToPos(matched, innerBase + segment.start + keyPart.indexOf(keyTrim));
    const valueLead = valuePart.length - valuePart.trimStart().length;
    const valueAbs = indexToPos(matched, innerBase + segment.start + colonAt + 1 + valueLead);

    const spread = /^\*\*/.test(keyTrim);
    let key: string | null = null;
    if (!spread) {
      const literal = /^([rRuUbBfF]{0,2})(['"])([\s\S]*)\2$/.exec(keyTrim);
      if (literal) {
        const [, prefix, _quoteCh, content] = literal;
        // Quotes close at segment end (guaranteed by the regex above); escaped/bytes/f-string keys are not literal keys
        if (!/f/i.test(prefix) && !/b/i.test(prefix) && !content.includes('\\')) {
          key = content;
        }
      }
    }
    pairs.push({
      key,
      keyStart: { line: keyAbs.line, character: keyAbs.character },
      keyLength: keyTrim.length,
      spread,
      valueStart: valueAbs,
      valueText: valueTrim
    });
  }
  return { pairs, openUniverse };
}

/** Strip comments from a line. */
function stripLineComment(lineText: string): string {
  const at = findLineCommentIndex(lineText);
  return at === -1 ? lineText : lineText.slice(0, at);
}

/** LHS target: `self.<prop>` plus a bracket list of all-string-literal keys. */
interface ConstructTarget {
  prop: string;
  /** Bracket keys (in order of appearance; holds only when all are literals). */
  keys: string[];
  /** (line, column) of the RHS `{`. */
  braceLine: number;
  braceColumn: number;
}

const TARGET_LHS = /^(\s*)self\.([A-Za-z_]\w*)([^=]*?)\s*=(?!=)(.*)$/;

/** Scan a line for the target shape; not `self.<prop>[keys…] = {` (bare name/augmented assignment/call/non-literal keys) → null. */
function matchConstructTarget(
  lineText: string,
  line: number
): ConstructTarget | null {
  const match = TARGET_LHS.exec(lineText);
  if (!match) {
    return null;
  }
  // The middle must be all `["<name>"]`-shaped brackets (zero = root shape); integer/slice/expression subscripts
  // or dot chains → not taken over
  const keys: string[] = [];
  let tail = match[3];
  while (tail.length > 0) {
    const bracket = /^\s*\[\s*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)")\s*\]/.exec(tail);
    if (!bracket) {
      return null;
    }
    keys.push(bracket[1] ?? bracket[2]);
    tail = tail.slice(bracket[0].length);
  }
  const braceOffset = firstBraceOffset(match[4]);
  if (braceOffset < 0) {
    return null;
  }
  // The middle [^=] excludes '=', so the first '=' after prop is the assignment sign (the column arithmetic
  // does not go through match[3] — the lazy group leaks trailing whitespace before '=' out of the group)
  const eqAt = lineText.indexOf('=', match[1].length + 'self.'.length + match[2].length);
  if (eqAt < 0) {
    return null;
  }
  return {
    prop: match[2],
    keys,
    braceLine: line,
    braceColumn: eqAt + 1 + braceOffset
  };
}

/** Returns the offset when the first non-whitespace character of the RHS is `{`; otherwise -1. */
function firstBraceOffset(rhs: string): number {
  let index = 0;
  while (index < rhs.length && /\s/.test(rhs[index])) {
    index += 1;
  }
  return rhs[index] === '{' ? index : -1;
}

/**
 * Construction site scan (pure function). resolveSelfPropertyType supplies the def property <Type> text
 * (same contract as the locator); customTypes is a snapshot of the types.xml registry. Target not landing
 * on an FD container / unresolvable key chain / fragmentary literal → empty set (plain dicts carry no closed-set constraint).
 */
export async function analyzeFixedDictConstructWrites(
  text: string,
  resolveSelfPropertyType: FixedDictConstructResolve,
  customTypes: readonly CustomTypeInfo[]
): Promise<FixedDictConstructFinding[]> {
  const lines = text.split(/\r?\n/);
  const findings: FixedDictConstructFinding[] = [];
  const resolveCache = new Map<string, string | null>();
  let line = 0;
  while (line < lines.length) {
    const stripped = stripLineComment(lines[line]);
    const target = matchConstructTarget(stripped, line);
    if (!target) {
      line += 1;
      continue;
    }
    const matched = matchDictBraces(lines, target.braceLine, target.braceColumn);
    if (!matched) {
      // Unclosed: skip this line and keep scanning (later lines may be other independent statements)
      line += 1;
      continue;
    }
    line = matched.endLine + 1; // The literal lines are consumed whole

    // Target container resolution
    let typeName = resolveCache.get(target.prop) ?? null;
    if (!resolveCache.has(target.prop)) {
      typeName = await resolveSelfPropertyType(target.prop);
      resolveCache.set(target.prop, typeName);
    }
    if (!typeName) {
      continue; // def property unresolvable: the target is untyped, not taken over
    }
    let container: CustomTypeInfo | null = null;
    if (target.keys.length === 0) {
      const resolved = resolveAnnotationTypeWithReason(typeName, customTypes);
      container = fdContainerOfAnnotation(resolved.annotation, customTypes) ??
        fdContainerOfAnnotation(typeName, customTypes);
    } else {
      // Leading keys go through the STRUCT-02 single resolution chain; the last key lands on a field → that field annotation's FD container
      const prefix: FixedDictChainSegment[] = target.keys.slice(0, -1).map(key => ({
        kind: 'key',
        key,
        keyStart: 0,
        keyEnd: 0,
        form: 'subscript' as const
      }));
      const resolution = resolveFixedDictSubscriptKey(typeName, prefix, target.keys[target.keys.length - 1], customTypes);
      if (resolution?.annotation) {
        container = fdContainerOfAnnotation(resolution.annotation, customTypes);
      }
    }
    if (!container) {
      continue; // Scalar/array/PYTHON family targets: the construction face is not taken over
    }

    const { pairs, openUniverse } = parseDictPairs(matched);
    const literalKeys = new Map<string, DictPair>();
    let universeOpen = openUniverse;
    for (const pair of pairs) {
      if (pair.spread || pair.key === null) {
        universeOpen = true;
        continue;
      }
      literalKeys.set(pair.key, pair);
    }

    const source = containerSource(container);
    const targetLabel = target.keys.length === 0
      ? `self.${target.prop}`
      : `self.${target.prop}${target.keys.map(key => `["${key}"]`).join('')}`;

    // Missing keys: decidable only when the key universe is closed (declared set − literal keys)
    if (!universeOpen) {
      const missing = container.properties.filter(property => !literalKeys.has(property.name));
      if (missing.length > 0) {
        const fields = missing.map(property => property.name).join(', ');
        findings.push({
          line: matched.startLine,
          character: matched.startColumn,
          length: 1,
          kind: 'missing',
          container: container.name,
          key: fields,
          expected: '',
          actual: '',
          source,
          target: targetLabel,
          message: renderFixedDictConstructMissingMessage(targetLabel, container.name, fields, source)
        });
      }
    }

    for (const [key, pair] of literalKeys) {
      const field = container.properties.find(property => property.name === key);
      if (!field) {
        // Extra keys: reported even when the universe is open (a spread cannot bring back a literal multi-key)
        findings.push({
          line: pair.keyStart.line,
          character: pair.keyStart.character,
          length: pair.keyLength,
          kind: 'extra',
          container: container.name,
          key,
          expected: '',
          actual: '',
          source,
          target: targetLabel,
          message: renderFixedDictConstructExtraMessage(key, container.name, source)
        });
        continue;
      }
      // Field value structure face: builtin scalars ruled by the literal; other types/non-literal values are not guessed
      const familyLabel = field.typeName ? cellDataScalarFamilyLabel(field.typeName) : null;
      if (!familyLabel) {
        continue;
      }
      const literal: CellDataValueLiteral = classifyCellDataWriteValue(pair.valueText);
      const verdict = judgeCellDataValueStructure(literal, field.typeName ?? '');
      if (verdict && !verdict.ok) {
        findings.push({
          line: pair.valueStart.line,
          character: pair.valueStart.character,
          length: Math.max(1, pair.valueText.length),
          kind: 'type',
          container: container.name,
          key,
          expected: familyLabel,
          actual: verdict.actual,
          source,
          target: targetLabel,
          message: renderFixedDictConstructTypeMessage(
            targetLabel, key, familyLabel, source, verdict.actual
          )
        });
      }
    }
  }
  return findings;
}

/** finding → diagnostic item (pure data; the extension side converts to vscode.Diagnostic). */
export function fixedDictConstructFindingToItem(
  finding: FixedDictConstructFinding
): FixedDictConstructDiagnosticItem {
  return {
    range: {
      start: { line: finding.line, character: finding.character },
      end: { line: finding.line, character: finding.character + finding.length }
    },
    message: finding.message,
    severity: 'Warning',
    source: 'kbengine',
    code: FIXED_DICT_CONSTRUCT_DIAGNOSTIC_CODE
  };
}
