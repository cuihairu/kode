// C-23 delivery 2's first rule (KBE-PY-015): the FIXED_DICT property sub-key assignment lint.
// The data source = the KB-001 behavior knowledge structured entries (src/knowledge/trapsKnowledge.ts,
// detection='fixed-dict-nested-mutation'). Engine semantics: property sync is keyed to "a property's
// top-level whole assignment"; a FIXED_DICT sub-key (dotted/string-subscript) assignment only mutates the dict
// object's internals and fires no sync event — the whole property must be reassigned.
//
// A pure logic layer; it never imports vscode. The verdict (a conservative face; zero false positives come first):
//   - single-line statements (semicolon/backslash continuations/multi-line assignment targets are not analyzed — an honest boundary);
//   - the target must be a `self.<property>` single-segment prefix (the property name must be inside the
//     FIXED_DICT property table passed in by the caller; `other.profile`/`self.cell.position` do not participate);
//   - two sub-key shapes: `self.<prop>.<key> ...=` (augmented assignment included) and
//     `self.<prop>['<key>'] ...=`; deeper nesting (`self.<prop>.<key>.<k2> =`)
//     also fires no sync and is also reported (the key takes the first segment; no quick fix is generated);
//   - a top-level whole-property assignment (`self.<prop> = ...`) is not reported — that is exactly the correct form;
//   - same-shaped text inside comment lines/string literals is not reported.
//
// The FIXED_DICT verdict (property type -> the types.xml type graph) happens in the caller (the wiring
// layer); this module only consumes the property-name set.

import { l10nText } from '../nlsRuntime';

export const FIXED_DICT_MUTATION_DIAGNOSTIC_CODE = 'kbengine.fixedDictNestedMutation';

/** One sub-key assignment site */
export interface FixedDictMutationFinding {
  line: number;
  /** The target expression's start (`self`'s 0-based column) */
  character: number;
  /** The target expression's length (up to before the assignment operator) */
  length: number;
  property: string;
  key: string;
  kind: 'attr' | 'subscript';
  /** The whole statement's text (the quick fix uses it to take the right-hand side) */
  statement: string;
  message: string;
}

const ATTR_TARGET = /^(\s*)\bself\.(\w+)((?:\.\w+)+)\s*(?:=[^=]|[+\-*/%|&^]=)/;
const SUBSCRIPT_TARGET = /^(\s*)\bself\.(\w+)\[((?:'[^']*'|"[^"]*"))\]\s*(?:=[^=]|[+\-*/%|&^]=)/;

/**
 * Analyzes FIXED_DICT property sub-key assignments. fixedDictProperties:
 * property name -> the top-level key set (evidence-only; the verdict uses
 * only key existence in the key-name set, no hard validation).
 */
export function analyzeFixedDictMutations(
  text: string,
  fixedDictProperties: ReadonlyMap<string, readonly string[]>
): FixedDictMutationFinding[] {
  const findings: FixedDictMutationFinding[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const property = matchFixedDictTarget(raw, fixedDictProperties);
    if (!property) {
      continue;
    }
    findings.push(buildFinding(index, raw, property));
  }
  return findings;
}

/** Single-line target match: returns the hit property name; comments/non-FIXED_DICT properties never hit */
function matchFixedDictTarget(
  lineText: string,
  fixedDictProperties: ReadonlyMap<string, readonly string[]>
): { name: string; kind: 'attr' | 'subscript' } | null {
  // Same-shaped text inside string literals is not reported: a statement starting with a quote (a string continuation/a pure literal) is skipped
  const stripped = lineText.trim();
  if (stripped.startsWith('"') || stripped.startsWith("'")) {
    return null;
  }
  const attr = ATTR_TARGET.exec(lineText);
  if (attr && fixedDictProperties.has(attr[2])) {
    return { name: attr[2], kind: 'attr' };
  }
  const subscript = SUBSCRIPT_TARGET.exec(lineText);
  if (subscript && fixedDictProperties.has(subscript[2])) {
    return { name: subscript[2], kind: 'subscript' };
  }
  return null;
}

/** The diagnostic message (the l10n template's single source; the Rust structural face renders through the wiring layer via this function) */
export function renderFixedDictMutationMessage(property: string): string {
  return l10nText(
    'FIXED_DICT property sub-key assignment does not trigger the property sync event; reassign {property} as a whole',
    { property: `self.${property}` }
  );
}

function buildFinding(
  line: number,
  lineText: string,
  property: { name: string; kind: 'attr' | 'subscript' }
): FixedDictMutationFinding {
  const indent = lineText.length - lineText.trimStart().length;
  // The target expression: the `self.<prop>...` shape between the statement's start and the assignment operator (=/augmented)
  const targetMatch = /^\s*(self\.\w+(?:\.\w+)*(?:\[[^\]]+\])*)\s*(?:=[^=]|[+\-*/%|&^]=)/.exec(lineText);
  const target = targetMatch ? targetMatch[1] : lineText.slice(indent);
  const key = property.kind === 'attr'
    ? target.slice(`self.${property.name}.`.length)
    : (/\[['"]([^'"]+)['"]\]/.exec(target)?.[1] ?? '');
  return {
    line,
    character: indent,
    length: target.length,
    property: property.name,
    key,
    kind: property.kind,
    statement: lineText.trim(),
    message: renderFixedDictMutationMessage(property.name)
  };
}

/**
 * The quick fix text: the whole-reassignment idiom `{**old, key: rhs}`.
 * Generated only for a direct (non-augmented) assignment of a single-segment
 * key — recomputing an augmented assignment's right-hand side is unreliable,
 * so return null (never pose).
 */
export function buildFixedDictWholeReassignText(
  statement: string,
  property: string,
  key: string
): string | null {
  // Augmented assignments (+= etc.) generate nothing (the right-hand side recomputation is unreliable)
  if (/[+\-*/%|&^]=\s/.test(statement) || /\s[+\-*/%|&^]=/.test(statement)) {
    return null;
  }
  const eq = statement.indexOf('=', statement.indexOf(property));
  if (eq < 0) {
    return null;
  }
  const rhs = statement.slice(eq + 1).trim();
  if (!rhs) {
    return null;
  }
  const keyExpr = key.startsWith("'") || key.startsWith('"') ? key : `'${key}'`;
  return `self.${property} = {**self.${property}, ${keyExpr}: ${rhs}}`;
}
