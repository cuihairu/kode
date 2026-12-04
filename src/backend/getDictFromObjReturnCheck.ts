/**
 * KSEM-SER-03: binds getDictFromObj output to the FIXED_DICT schema.
 *
 * Engine true source (datatype.cpp FixedDictType::addToStreamEx; the
 * contract's true source is docs/review/2026-11-13-ksem-ser-02-contract-
 * model.md section 2): the serialization exit first runs hasImpl() ->
 * impl_getDictFromObj(pyValue), loading the returned dict field by field in
 * keyTypes_ declaration order; **a missing key or an isSameType failure ->
 * a silent parseDefaultStr("") default substitutes, no error, no abort** —
 * a converter's structural errors manifest engine-side as "silently writing
 * default values onto wire/db", so the static face must catch them early.
 *
 * The verdict face (conservative; zero false positives come first; the
 * binding face reuses STRUCT-06's implementedByBinding ruling — this module
 * consumes only already-given container+symbol; unestablished bindings stay
 * out):
 * - binding derivation (the caller): CustomTypeInfo.implementedBy points at
 *   this document + the symbol's last segment;
 * - a `return {...}` literal in the method body -> validated against the
 *   schema directly (anchored on return);
 * - a local name `d = {...}` followed by a bare `return d` -> validation
 *   lands on the construction write point (the acceptance sentence
 *   "locate the return or the construction write point"); a name rebound to
 *   a non-literal -> voided, never guessed;
 * - an open key universe (`**` expansion/dynamic keys) -> missing keys go
 *   unreported, extra keys still reported (the same criteria as STRUCT-04's
 *   construction points, the same pairing/splitting core
 *   matchDictBraces+parseDictPairs);
 * - the field-value structural face reuses CELL-08's engine scalar true
 *   source; only builtin scalar fields are ruled;
 * - other return shapes (calls/chains/tuples) and missing methods/unresolvable
 *   classes -> zero output, never guessed.
 *
 * A pure logic layer; it never imports vscode.
 */

import { l10nText } from '../nlsRuntime';
import type { CustomTypeInfo } from '../definitionWorkspace';
import {
  matchDictBraces,
  parseDictPairs,
  containerSource,
  type FixedDictConstructDiagnosticItem,
  type MatchedBraces
} from './fixedDictConstructCheck';
import {
  classifyCellDataWriteValue,
  cellDataScalarFamilyLabel,
  judgeCellDataValueStructure,
  type CellDataValueLiteral
} from './cellDataWriteCheck';
import { parsePythonFile, pythonCodeLines } from './pythonParser';

export const FIXED_DICT_RETURN_SCHEMA_DIAGNOSTIC_CODE = 'kbengine.fixedDictReturnSchema';

/** One binding face: the FD container + the bound symbol name (implementedBy's last segment, split by the caller). */
export interface FixedDictImplBinding {
  container: CustomTypeInfo;
  symbol: string;
}

/** One serialization-exit mismatch. */
export interface FixedDictReturnFinding {
  line: number;
  /** The 0-based character column. */
  character: number;
  length: number;
  /** missing = a declared field absent; extra = a literal key outside the declared set; type = a field-value structural mismatch. */
  kind: 'missing' | 'extra' | 'type';
  /** The FD container type name. */
  container: string;
  /** missing: the absent field names (a comma string in declaration order); extra/type: the involved key. */
  key: string;
  expected: string;
  actual: string;
  /** The types.xml declaration location (file:line). */
  source: string;
  /** return = a literal returned directly; construct = a bare-name return anchored on the construction write point. */
  anchor: 'return' | 'construct';
  message: string;
}

/** The message template's single source (the missing-key face). */
export function renderFixedDictReturnMissingMessage(
  container: string,
  fields: string,
  source: string
): string {
  return l10nText(
    '{container}.getDictFromObj returns a dict missing field(s) {fields} declared in {source}; the engine silently substitutes default values for missing keys',
    { container, fields, source }
  );
}

/** The message template's single source (the extra-key face). */
export function renderFixedDictReturnExtraMessage(
  container: string,
  key: string,
  source: string
): string {
  return l10nText(
    '"{key}" is not a field of {container} (declared in {source}); getDictFromObj must return only declared fields',
    { container, key, source }
  );
}

/** The message template's single source (the field-value structural face). */
export function renderFixedDictReturnTypeMessage(
  container: string,
  key: string,
  expected: string,
  source: string,
  actual: string
): string {
  return l10nText(
    '{container}.getDictFromObj field "{key}" expects {expected} (declared in {source}) but this value reads as {actual}; a wrong-typed field is silently replaced by the default value on wire',
    { container, key, expected, source, actual }
  );
}

/** Line masking: comments and strings blanked in place (pythonCodeLines, zero offset shift) — false
 * `return {` positives inside docstrings/comments are excluded this way; column offsets unchanged,
 * brace location on the same face as matchDictBraces. */
function validateLiteralAgainstSchema(
  matched: MatchedBraces,
  binding: FixedDictImplBinding,
  anchor: 'return' | 'construct'
): FixedDictReturnFinding[] {
  const container = binding.container;
  const source = containerSource(container);
  const { pairs, openUniverse } = parseDictPairs(matched);
  const literalKeys = new Map<string, { keyStart: { line: number; character: number }; valueStart: { line: number; character: number }; valueText: string }>();
  for (const pair of pairs) {
    if (pair.spread || pair.key === null) {
      continue; // open-universe entries stay out of the literal key set
    }
    literalKeys.set(pair.key, pair);
  }

  const findings: FixedDictReturnFinding[] = [];

  // missing keys: judgeable only when the key universe is closed (declared set − literal keys); the engine silently writes defaults for missing keys
  if (!openUniverse) {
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
        anchor,
        message: renderFixedDictReturnMissingMessage(container.name, fields, source)
      });
    }
  }

  for (const [key, pair] of literalKeys) {
    const field = container.properties.find(property => property.name === key);
    if (!field) {
      // extra keys: reported even when the universe is open (an expansion never returns one literal with extra keys)
      findings.push({
        line: pair.keyStart.line,
        character: pair.keyStart.character,
        length: key.length,
        kind: 'extra',
        container: container.name,
        key,
        expected: '',
        actual: '',
        source,
        anchor,
        message: renderFixedDictReturnExtraMessage(container.name, key, source)
      });
      continue;
    }
    // the field-value structural face: builtin scalars ruled from literals; other types/non-literal values never guessed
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
        anchor,
        message: renderFixedDictReturnTypeMessage(
          container.name, key, familyLabel, source, verdict.actual
        )
      });
    }
  }
  return findings;
}

/**
 * The serialization-exit schema validation entry. bindings = derived by the
 * caller from the CustomTypeInfo registry (binding faces whose implementedBy
 * points at this document); no binding/unresolvable class/missing method ->
 * zero output.
 */
export function computeGetDictFromObjReturnFindings(
  text: string,
  bindings: readonly FixedDictImplBinding[]
): FixedDictReturnFinding[] {
  const findings: FixedDictReturnFinding[] = [];
  if (bindings.length === 0) {
    return findings;
  }
  const parsed = parsePythonFile(text, 'getDictFromObjReturnCheck');
  const lines = pythonCodeLines(text);
  const realLines = text.split(/\r?\n/);

  for (const binding of bindings) {
    if (!binding.symbol) {
      continue;
    }
    // multiple same-named classes: ambiguous, never guessed (a dynamic return never poses as proven; SER-07's same criteria)
    const classes = parsed.classes.filter(cls => cls.name === binding.symbol);
    if (classes.length !== 1) {
      continue;
    }
    const cls = classes[0];
    const def = cls.methods.get('getDictFromObj');
    if (!def) {
      continue; // a missing method belongs to the userTypeContract lane; zero output here
    }

    // the method body's domain: bounded by the def line's indent, ending at the first non-blank line with indent <= the def's (a masked line's indent = the real indent)
    const defLine = realLines[def.line] ?? '';
    const defIndent = defLine.length - defLine.trimStart().length;
    let line = def.line + 1;
    /** Local name -> its paired literal (rebound to a non-literal -> null, voided). */
    const dictLocals = new Map<string, MatchedBraces | null>();
    while (line < lines.length) {
      const masked = lines[line] ?? '';
      if (masked.trim().length > 0) {
        const indent = masked.length - masked.trimStart().length;
        if (indent <= defIndent) {
          break; // the method body's end
        }
        // nested def: an inner return does not return from this method; skip the whole block (an honest domain)
        if (/^\s*def\s/.test(masked)) {
          const nestedIndent = indent;
          line += 1;
          while (line < lines.length) {
            const inner = lines[line] ?? '';
            if (inner.trim().length > 0 && (inner.length - inner.trimStart().length) <= nestedIndent) {
              break;
            }
            line += 1;
          }
          continue;
        }
      }

      // local name = a non-literal (void the name's existing literal; == and augmented assignments excluded)
      const nonLiteralAssign = masked.match(/^\s*([A-Za-z_]\w*)\s*=(?![=])\s*(?!\{)\S/);
      if (nonLiteralAssign) {
        dictLocals.set(nonLiteralAssign[1], null);
        line += 1;
        continue;
      }

      // local name = a literal (record the construction write point; the column takes the masked line's `{` spot = the real column, pairing walks the original line)
      const literalAssign = masked.match(/^(\s*)([A-Za-z_]\w*)\s*=\s*\{/);
      if (literalAssign) {
        const braceColumn = masked.indexOf('{');
        const matched = matchDictBraces(realLines, line, braceColumn);
        dictLocals.set(literalAssign[2], matched);
        line = matched ? matched.endLine + 1 : line + 1;
        continue;
      }

      // a return literal (anchored on return; pairing walks the original line, key-string content intact)
      if (/^\s*return\s*\{/.test(masked)) {
        const braceColumn = masked.indexOf('{');
        const matched = matchDictBraces(realLines, line, braceColumn);
        if (matched) {
          findings.push(...validateLiteralAgainstSchema(matched, binding, 'return'));
          line = matched.endLine + 1;
          continue;
        }
        line += 1;
        continue;
      }

      // a bare-name return (anchored on the construction write point; the masked line's trailing whitespace is the comment spot, $ still holds)
      const returnBare = masked.match(/^\s*return\s+([A-Za-z_]\w*)\s*$/);
      if (returnBare) {
        const local = dictLocals.get(returnBare[1]);
        if (local) {
          findings.push(...validateLiteralAgainstSchema(local, binding, 'construct'));
        }
        line += 1;
        continue;
      }

      line += 1;
    }
  }
  return findings;
}

/** finding -> a diagnostic item (pure data; the extension side converts to vscode.Diagnostic, the same shape as construction points). */
export function fixedDictReturnFindingToItem(
  finding: FixedDictReturnFinding
): FixedDictConstructDiagnosticItem {
  return {
    range: {
      start: { line: finding.line, character: finding.character },
      end: { line: finding.line, character: finding.character + finding.length }
    },
    message: finding.message,
    severity: 'Warning',
    source: 'kbengine',
    code: FIXED_DICT_RETURN_SCHEMA_DIAGNOSTIC_CODE
  };
}
