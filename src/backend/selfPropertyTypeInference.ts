/**
 * TYP-ARRAY: type inference for `self.<def property>` on the python side plus array element types.
 *
 * Background (2026-10-30 user report): the def declares `equip_track_list` as EQUIP_TRACK_LIST, yet `self.equip_track_list`
 * is still Any in python; EQUIP_TRACK_LIST is an array — reading an element should infer the element type, not Any.
 * Status quo: the stub face / builtin face can already expand ARRAY→FixedArray[element] (pythonTypeStubs.resolveStructureElement),
 * but hover/variable inference for `self.<def property>` inside python scripts never consumed that expansion — hover shows only
 * the builtin property face; `for x in self.a` / `x = self.a[i]` cannot get the `<of>` element type.
 *
 * This module is a pure analysis layer (no vscode import): input document lines + hover position + self-access context,
 * output "the def property annotation (container) or array element annotation for that expression"; the type registry
 * (def property type name → Python annotation) and the def property locator (entityMappingManager) are injected by the caller.
 *
 * Honesty face (④): empty `<of>` / alias-chain cycle / missing type → annotation Any + reason, never fabricated.
 * Depth bound: one level of variable indirection (assignment/iteration target → chase its source expression one more level),
 * with cycle and long-chain guards.
 *
 * Boundaries (honest, no overstatement):
 * - only `self.<property>` read shapes and `for x in ...` / `x = ...[i]` variable continuation are recognized;
 *   `self.<FIXED_DICT>.<field>` sub-members (member access after a subscript) belong to the FIXED_DICT sub-member face
 *   (inlay resolveFixedDictMember), not adopted here (honest null).
 * - when the element type is itself a FIXED_DICT the annotation lands on its TypedDict class name (e.g. EQUIP_INFO), with
 *   no member-face expansion — element member access is another inference chain, out of this task's acceptance scope.
 *
 * TYP-DICTGET (2026-11-24 user order): peel the call layer off an `EXPR.get(...)` shape on an assignment RHS to get the
 * dict value type — `funnel = self.funnel_list.get(id)` → funnel infers FUNNEL (the FIXED_DICT TypedDict value union,
 * `| None` peeled via the injection face; `Dict[K, V]` text shape takes V). The get key may be absent (value may be None):
 * variable inference marks the value type and the reason notes the honesty face. A container annotation yielding no value
 * type (builtin `dict` / PY_DICT declares no key/value) → null, no guessing.
 *
 * OR-UNION (2026-12-10 user report: `init_funnedl_id = self.funnel_skin or self.funnel_id` — both operands are int
 * yet nothing inferred; "even for different types it should be `A | B`"): a top-level `or` in an expression is split
 * into operands (subscript binds tighter — the split happens before the subscript peel so `self.a or self.b[0]`
 * stays `self.a or (self.b[0])`), each operand resolves through the same chain, and the annotations union
 * (atoms deduped, joined ` | `). All operands must resolve — any miss is an honest null (never a partial union);
 * one operand honestly Any degrades the whole union to Any. The union is the operands' type upper bound
 * (Python's falsy-branch narrowing of `or` is not modeled).
 */
import { PYTHON_TYPE_STUB_FALLBACK } from '../pythonTypeStubs';
import type { PythonSelfAccess } from './pythonLanguageUtils';

/** used by the hoverMarkdown formatting-only layer to judge Any (hoverMarkdown must not import the vscode chain) */
export { PYTHON_TYPE_STUB_FALLBACK };

/** def property location result (.def declaration face) */
export interface DefPropertyLocation {
  /** registry key name (inline FIXED_DICT gets a synthetic name, IDX-REL-004) */
  typeName?: string | null;
  /** def <Type> literal text (inline FIXED_DICT is 'FIXED_DICT'; used for shape detection) */
  rawTypeName?: string | null;
  /** Proven Python in-memory class for this Property's wire type. */
  runtimeTypeName?: string | null;
  line: number;
  defFile: string;
}

/** def property locator (caller-injected): (full path, root segment) → .def declaration position */
export type DefPropertyLocator = (
  fullPath: string,
  rootSymbol: string
) => Promise<DefPropertyLocation | null>;

/** type name → Python annotation + honest Any reason (caller injects the workspace registry snapshot) */
export type AnnotationResolver = (raw: string) => { annotation: string; reason: string | null };

/**
 * container annotation → dict value-type annotation (TYP-DICTGET `.get(...)` value face). The optional
 * `keyLiteral` is the `.get("key")` bare string-literal key when present; the caller uses it to resolve the
 * exact FIXED_DICT field type (via resolveEntityFixedDictMember's field face) instead of the whole value union.
 * When `keyLiteral` is null (variable/non-literal key) the caller falls back to the value union (the `| None`
 * tail peeled via the resolveEntityFixedDictMember 'get' face `${union} | None`); non-FIXED_DICT / builtin dict →
 * null (honest, no guessing). The `Dict[K, V]` text shape takes V directly in this module, without the injection.
 */
export type DictValueResolver = (containerAnnotation: string, keyLiteral?: string | null) => string | null;
/** Wire value type -> proven Python runtime class, when implementedBy establishes a conversion. */
export type RuntimeValueTypeResolver = (wireTypeName: string) => string | null;

/** resolution result (container or element) */
export interface SelfPropertyResolved {
  /** final Python annotation (container or element) */
  annotation: string;
  /** honest Any reason (④); or the "key may be absent" note for the dict.get value face; otherwise always null when not Any */
  reason: string | null;
  /** def-property = the container annotation; element = the <of> element annotation */
  kind: 'def-property' | 'element';
  /** Named record stored in a proven runtime dictionary. */
  valueTypeName?: string;
  /** property name (.def declaration) */
  propertyName: string;
  /** .def file and declaration line (source annotation) */
  defFile: string;
  defLine: number;
  /** target expression text (hover target; source annotation) */
  expr: string;
  /** def <Type> literal text (def-property face only; for the C-23 hover behavior note; inline FD is a synthetic name) */
  typeName?: string | null;
  /** def <Type> literal text (inline FIXED_DICT is 'FIXED_DICT'; preferred for shape detection) */
  rawTypeName?: string | null;
  /** Proven Python in-memory class for this Property's wire type. */
  runtimeTypeName?: string | null;
}

/**
 * Split an expression on top-level `or` alternatives (OR-UNION, 2026-12-10): `a or b[0]` →
 * [`a`, `b[0]`] (the subscript binds tighter — the split happens before the subscript peel);
 * `or` inside strings / brackets / parens never splits (mis-split only under-infers, same
 * honest contract as splitSubscripts). Returns null when there is no top-level `or` (the
 * caller keeps the single-expression path) and also for empty alternatives (malformed,
 * honest miss). Chained `a or b or c` yields all three.
 */
export function splitOrAlternatives(expr: string): string[] | null {
  // Mask strings (length-preserving) so a quoted `or` never splits the expression
  let masked = '';
  let quote = '';
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote) {
      masked += ' ';
      if (ch === '\\') { i += 1; masked += ' '; } else if (ch === quote) { quote = ''; }
      continue;
    }
    if (ch === '\'' || ch === '"') { quote = ch; masked += ' '; continue; }
    masked += ch;
  }
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  // token scan at depth zero: `or` as a whole word
  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) { continue; }
    if (masked.startsWith('or', i)) {
      const before = i === 0 ? ' ' : masked[i - 1];
      const after = i + 2 < masked.length ? masked[i + 2] : ' ';
      if (!/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after)) {
        parts.push(expr.slice(start, i).trim());
        start = i + 2;
        i += 1;
      }
    }
  }
  if (parts.length === 0) {
    return null;
  }
  parts.push(expr.slice(start).trim());
  if (parts.some(part => part.length === 0)) {
    return null;
  }
  return parts;
}

/** OR-UNION atom merge: annotations split on top-level ` | ` (bracket-aware — `Dict[str, A | B]`
 * keeps its inner `|`), atoms deduped first-seen order, re-joined ` | `
 * (`int` ∪ `int` = `int`; `A | B` ∪ `int` = `A | B | int`). */
function unionAnnotations(annotations: readonly string[]): string {
  const atoms: string[] = [];
  for (const annotation of annotations) {
    for (const atom of splitTopLevelPipe(annotation)) {
      if (!atoms.includes(atom)) {
        atoms.push(atom);
      }
    }
  }
  return atoms.join(' | ');
}

/** split on top-level ` | ` only (paren/bracket/brace depth zero) */
function splitTopLevelPipe(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && ch === '|') {
      const part = text.slice(start, i).trim();
      if (part.length > 0) { parts.push(part); }
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0) { parts.push(tail); }
  return parts;
}

/** OR-UNION merge of per-alternative resolutions (all-alternatives-must-resolve honesty) */
function mergeOrResolved(
  arms: readonly SelfPropertyResolved[],
  word: string
): SelfPropertyResolved | null {
  if (arms.length === 0) {
    return null;
  }
  // one operand honestly Any degrades the whole union to Any (the value could be anything)
  const anyArm = arms.find(arm => arm.annotation === PYTHON_TYPE_STUB_FALLBACK);
  if (anyArm) {
    return {
      ...anyArm,
      reason: anyArm.reason ?? 'or 表达式一侧类型未解析,并集整链回退 Any',
      expr: word
    };
  }
  const distinct = <T>(values: readonly (T | null | undefined)[]): T[] =>
    values.filter((value): value is T => value != null).filter((value, index, all) => all.indexOf(value) === index);
  const kinds = distinct(arms.map(arm => arm.kind));
  const reasons = distinct(arms.map(arm => arm.reason));
  const typeNames = distinct(arms.map(arm => arm.typeName ?? null));
  const runtimeNames = distinct(arms.map(arm => arm.runtimeTypeName ?? null));
  const valueNames = distinct(arms.map(arm => arm.valueTypeName ?? null));
  return {
    annotation: unionAnnotations(arms.map(arm => arm.annotation)),
    reason: reasons.length > 0 ? reasons.join('；') : null,
    kind: kinds.length === 1 ? kinds[0] : 'def-property',
    ...(valueNames.length === 1 ? { valueTypeName: valueNames[0] } : {}),
    propertyName: arms[0].propertyName,
    defFile: arms[0].defFile,
    defLine: arms[0].defLine,
    expr: word,
    ...(typeNames.length === 1 ? { typeName: typeNames[0] } : {}),
    ...(runtimeNames.length === 1 ? { runtimeTypeName: runtimeNames[0] } : {})
  };
}

/** Whole-expression outer parens: `(a or b)` → `a or b` (only when the closing paren wraps the
 * entire string); `f(a or b)` / `(a or b)[0]` stay as-is (the paren is part of a larger primary). */
function stripOuterParens(expr: string): string {
  let trimmed = expr.trim();
  while (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === '(') { depth += 1; }
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0 && i < trimmed.length - 1) { wrapsAll = false; break; }
      }
    }
    if (!wrapsAll || depth !== 0) {
      break;
    }
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** max variable-indirection depth (assignment/iteration target → chase its source one more level; cycle/long-chain guard) */
const MAX_VAR_INDIRECTION = 2;

/**
 * hover position → def property/element annotation (①-④). Hovered word is a `self.<property>` segment → container
 * annotation (①); a plain variable → scan up for the nearest write (for-target takes the element / assignment takes
 * the RHS annotation), the element type peeled via a subscript suffix or a for-iterable (②); assignment locals
 * continue the inference (one level of variable indirection); empty <of>/cycle/missing → Any + reason (④). Shape
 * mismatch (not a def property/element position) or unresolvable → null (the caller falls back to the plain hover chain).
 */
export async function resolveSelfPropertyAnnotation(
  lines: readonly string[],
  hoverLine: number,
  word: string,
  selfAccess: PythonSelfAccess | null,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver,
  resolveRuntimeValueType?: RuntimeValueTypeResolver
): Promise<SelfPropertyResolved | null> {
  // the hovered word is a self.<property> segment → container annotation (①; a subscript suffix belongs to the outer
  // expression — hovering the base name always yields the container type; the element type comes from the variable continuation face; the ambiguity is not guessed, the base name's own type is given).
  if (selfAccess) {
    return resolveSelfAccess(selfAccess, locator, annotate);
  }
  if (!/^[A-Za-z_]\w*$/.test(word)) {
    return null;
  }
  // the hovered word is a plain variable → scan up for the nearest write (for-target / assignment)
  const write = findNearestWrite(lines, hoverLine, word);
  if (!write) {
    return null;
  }
  if (write.kind === 'for') {
    // `for word in ITER:` → take the <of> element after the ITER container annotation
    const container = await resolveExpr(
      write.iterable, 0, lines, write.line, locator, annotate, resolveDictValue
    );
    if (!container) {
      return null;
    }
    return takeElement(container, word);
  }
  // `word = RHS` → RHS's own annotation (subscript suffix / .get call layer resolved inside the RHS); the source
  // annotation expression uses the hovered target word itself (not the RHS text), matching what the user hovered.
  const resolved = await resolveExpr(write.rhs, 0, lines, write.line, locator, annotate, resolveDictValue);
  if (!resolved) {
    return null;
  }
  const runtimeValue = resolved.valueTypeName && resolveRuntimeValueType?.(resolved.valueTypeName);
  return {
    ...resolved,
    annotation: runtimeValue ? `${runtimeValue} | None` : resolved.annotation,
    expr: word
  };
}

/** self.<path> access → def property container annotation */
async function resolveSelfAccess(
  selfAccess: PythonSelfAccess,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver
): Promise<SelfPropertyResolved | null> {
  const fullPath = selfAccess.fullPath;
  const root = fullPath.split('.')[0];
  const location = await locator(fullPath, root);
  if (!location) {
    return null;
  }
  if (!location.typeName) {
    // def property with no declared <Type>: honest Any, never fabricated
    return {
      annotation: PYTHON_TYPE_STUB_FALLBACK,
      reason: 'def 属性未声明 <Type> 类型,回退 Any',
      kind: 'def-property',
      propertyName: fullPath.split('.').pop()!,
      defFile: location.defFile,
      defLine: location.line,
      expr: `self.${fullPath}`
    };
  }
  const resolved = annotate(location.typeName);
  return {
    annotation: location.runtimeTypeName ?? resolved.annotation,
    reason: location.runtimeTypeName ? null : resolved.reason,
    kind: 'def-property',
    propertyName: fullPath.split('.').pop()!,
    defFile: location.defFile,
    defLine: location.line,
    expr: `self.${fullPath}`,
    // C-23 hover behavior note: the <Type> literal text (the caller checks the FIXED_DICT shape with it;
    // an inline FD's literal text lives in rawTypeName, the synthetic name in typeName)
    typeName: location.typeName,
    rawTypeName: location.rawTypeName,
    runtimeTypeName: location.runtimeTypeName
  };
}

/** expression → annotation (base resolution + subscript suffix peeling the element per level) */
async function resolveExpr(
  expr: string,
  depth: number,
  lines: readonly string[],
  searchLine: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver
): Promise<SelfPropertyResolved | null> {
  if (depth > MAX_VAR_INDIRECTION) {
    return null;
  }
  // OR-UNION (2026-12-10): `a or b[0]` splits before the subscript peel (subscript binds
  // tighter) and each alternative resolves through the same chain; all must resolve —
  // any miss is an honest null (never a partial union). Whole-expression outer parens are
  // stripped first so `(a or b)` splits too (and `(a)` alone resolves as `a` below).
  const stripped = stripOuterParens(expr);
  const alternatives = splitOrAlternatives(stripped);
  if (alternatives !== null) {
    const arms: SelfPropertyResolved[] = [];
    for (const alternative of alternatives) {
      // alternatives run at the parent depth (they are parallel operands, not an
      // extra variable indirection; real hops still consume depth in resolveBase)
      const arm = await resolveExpr(alternative, depth, lines, searchLine, locator, annotate, resolveDictValue);
      if (!arm) {
        return null;
      }
      arms.push(arm);
    }
    return mergeOrResolved(arms, arms[0].expr);
  }
  const { base, subscripts } = splitSubscripts(stripped);
  if (!base) {
    return null;
  }
  // TYP-DICTGET: an `EXPR.get(...)` call shape first peels the call layer to resolve the container, then takes the
  // dict value type; the combined shape `self.a.get(x)[i]` peels subscripts via splitSubscripts and the get here,
  // composed in order with the existing subscript loop. A non-get call tail goes through resolveBase as usual.
  // TYP-DICTVIEW: `EXPR.values()/keys()/items()` peels the same way and lands on the typing view annotation
  // (ValuesView[X]/KeysView[X]/ItemsView[K,V]); a subsequent for-target / subscript then peels the element via takeElement.
  const getContainer = peelGetCall(base);
  const viewCall = getContainer === null ? peelDictViewCall(base) : null;
  let baseResolved: SelfPropertyResolved | null;
  if (getContainer !== null) {
    baseResolved = await resolveDictGet(getContainer.container, getContainer.keyLiteral, depth, lines, searchLine, locator, annotate, resolveDictValue);
  } else if (viewCall !== null) {
    baseResolved = await resolveDictView(viewCall.container, viewCall.method, depth, lines, searchLine, locator, annotate, resolveDictValue);
  } else {
    baseResolved = await resolveBase(base, depth, lines, searchLine, locator, annotate, resolveDictValue);
  }
  if (!baseResolved) {
    return null;
  }
  let current = baseResolved;
  for (let i = 0; i < subscripts; i += 1) {
    const element = takeElement(current, current.expr);
    if (!element) {
      // for non-array subscripts: not adopted (honest, no fabricated element type)
      return null;
    }
    current = element;
  }
  return current;
}

/** base expression → annotation: `self.<path>` resolves directly; `<var>` chases up to the nearest write (depth-capped) */
async function resolveBase(
  base: string,
  depth: number,
  lines: readonly string[],
  searchLine: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver
): Promise<SelfPropertyResolved | null> {
  const selfMatch = /^self\.(\w+(?:\.\w+)*)$/.exec(base);
  if (selfMatch) {
    return resolveSelfAccess(
      { rootSymbol: selfMatch[1].split('.')[0], currentSymbol: selfMatch[1], fullPath: selfMatch[1] },
      locator,
      annotate
    );
  }
  if (!/^[A-Za-z_]\w*$/.test(base)) {
    return null;
  }
  const write = findNearestWrite(lines, searchLine, base);
  if (!write) {
    return null;
  }
  if (write.kind === 'for') {
    const container = await resolveExpr(write.iterable, depth + 1, lines, write.line, locator, annotate, resolveDictValue);
    if (!container) {
      return null;
    }
    return takeElement(container, base);
  }
  return resolveExpr(write.rhs, depth + 1, lines, write.line, locator, annotate, resolveDictValue);
}

/**
 * `EXPR.get(...)` call shape → the container expression EXPR (TYP-DICTGET call-layer peel). Only a trailing
 * `.get(` with a matched parenthesis counts; a parenthesis mismatch (brackets inside strings etc.) or a caller
 * that is not a `.get` method segment → null (honest; same no-string-awareness contract as splitSubscripts —
 * a mis-match only under-infers, never mis-infers). Hovering the `.get` method name itself / a bare `d.get`
 * without a call is not peeled (the method face belongs to the FIXED_DICT_DICT_METHODS chain).
 *
 * The literal key is extracted alongside the container: `.get("key")` → keyLiteral="key" (the bare string literal,
 * quotes stripped); a non-literal key (variable / expression / f-string / missing) → keyLiteral=null. The literal key
 * lets the caller resolve the exact FIXED_DICT field type instead of the whole value union; a non-literal key honestly
 * falls back to the union (never guesses).
 */
function peelGetCall(expr: string): { container: string; keyLiteral: string | null } | null {
  if (!expr.endsWith(')')) {
    return null;
  }
  let depth = 0;
  for (let i = expr.length - 1; i >= 0; i -= 1) {
    const ch = expr[i];
    if (ch === ')') {
      depth += 1;
    } else if (ch === '(') {
      depth -= 1;
      if (depth === 0) {
        const head = expr.slice(0, i);
        if (!/\.get$/.test(head)) {
          return null;
        }
        const container = head.slice(0, -'.get'.length).trimEnd();
        if (container.length === 0) {
          return null;
        }
        // Extract the first argument text (the key); only a bare string literal yields a literal key.
        const args = expr.slice(i + 1, -1).trim();
        const keyLiteral = extractGetKeyLiteral(args);
        return { container, keyLiteral };
      }
    }
  }
  return null;
}

/**
 * First `.get(...)` argument → a bare string literal key, or null. Only a single-quoted/double-quoted literal with
 * nothing else (no comma / no leading+trailing noise) counts; a variable, expression, f-string or empty key → null
 * (honest fallback to the value union, never guesses a key). No string-awareness inside the literal (no escaped quotes
 * unescaped) — a malformed literal simply under-infers to null.
 */
export function extractGetKeyLiteral(args: string): string | null {
  const trimmed = args.trim();
  if (trimmed.length === 0 || trimmed.includes(',')) {
    return null;
  }
  const single = /^'([^']*)'$/.exec(trimmed);
  if (single) {
    return single[1];
  }
  const double = /^"([^"]*)"$/.exec(trimmed);
  if (double) {
    return double[1];
  }
  return null;
}

/**
 * `EXPR.values()/keys()/items()` call shape → the container expression EXPR + the view method name
 * (TYP-DICTVIEW call-layer peel, same honesty contract as peelGetCall). Only a trailing `()` call of
 * one of the three dict view methods counts; a bare attribute (`d.values` without call) is not peeled
 * (the method face belongs to the FIXED_DICT_DICT_METHODS chain).
 */
function peelDictViewCall(expr: string): { container: string; method: 'values' | 'keys' | 'items' } | null {
  if (!expr.endsWith(')')) {
    return null;
  }
  let depth = 0;
  for (let i = expr.length - 1; i >= 0; i -= 1) {
    const ch = expr[i];
    if (ch === ')') {
      depth += 1;
    } else if (ch === '(') {
      depth -= 1;
      if (depth === 0) {
        // the call must take no arguments: the matched parens are empty
        if (expr.slice(i + 1, -1).trim().length > 0) {
          return null;
        }
        const head = expr.slice(0, i);
        const methodMatch = /\.(values|keys|items)$/.exec(head);
        if (!methodMatch) {
          return null;
        }
        const method = methodMatch[1] as 'values' | 'keys' | 'items';
        const container = head.slice(0, -`.${method}`.length).trimEnd();
        if (container.length === 0) {
          return null;
        }
        return { container, method };
      }
    }
  }
  return null;
}

/**
 * dict view call value face (TYP-DICTVIEW): `self.a.values()` → `ValuesView[V]`, `.keys()` → `KeysView[K]`,
 * `.items()` → `ItemsView[K, V]`. The container resolves first via the existing chain; the view annotation is
 * then derived from the container annotation (`Dict[K, V]` text takes K/V directly; a FIXED_DICT TypedDict
 * name / runtime dict goes through the same injection face as TYP-DICTGET). Unrecognized container → null
 * (honest, never fabricates a view type).
 */
async function resolveDictView(
  containerExpr: string,
  method: 'values' | 'keys' | 'items',
  depth: number,
  lines: readonly string[],
  searchLine: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver
): Promise<SelfPropertyResolved | null> {
  const container = await resolveExpr(
    containerExpr, depth, lines, searchLine, locator, annotate, resolveDictValue
  );
  if (!container) {
    return null;
  }
  const operationAnnotation = container.runtimeTypeName && container.typeName
    ? annotate(container.typeName).annotation
    : container.annotation;
  const view = dictViewAnnotation(operationAnnotation, method, resolveDictValue);
  if (!view) {
    return null;
  }
  return {
    annotation: view,
    reason: container.reason ?? null,
    kind: 'element',
    propertyName: container.propertyName,
    defFile: container.defFile,
    defLine: container.defLine,
    expr: container.expr
  };
}

/** container annotation + view method → the typing view annotation; unrecognized → null (honest) */
function dictViewAnnotation(
  containerAnnotation: string,
  method: 'values' | 'keys' | 'items',
  resolveDictValue?: DictValueResolver
): string | null {
  const dictGeneric = /^Dict\[(.+)\]$/.exec(containerAnnotation.trim());
  if (dictGeneric) {
    const parts = splitTopLevelComma(dictGeneric[1]);
    if (parts.length !== 2) {
      return null;
    }
    const key = parts[0].trim();
    const value = parts[1].trim();
    if (method === 'keys') {
      return key.length > 0 ? `KeysView[${key}]` : null;
    }
    if (method === 'values') {
      return value.length > 0 ? `ValuesView[${value}]` : null;
    }
    return key.length > 0 && value.length > 0 ? `ItemsView[${key}, ${value}]` : null;
  }
  if (!resolveDictValue) {
    return null;
  }
  // FIXED_DICT / runtime dict: reuse the TYP-DICTGET value face for the value union; the key face is the
  // dict-literal key type (str — the engine's FIXED_DICT dict methods type keys as str, same as
  // FIXED_DICT_DICT_METHODS). A miss stays null (honest).
  const value = resolveDictValue(containerAnnotation.trim(), null);
  if (!value) {
    return null;
  }
  if (method === 'keys') {
    return 'KeysView[str]';
  }
  if (method === 'values') {
    return `ValuesView[${value}]`;
  }
  return `ItemsView[str, ${value}]`;
}

/**
 * .get(...) call value face (TYP-DICTGET; `funnel = self.funnel_list.get(id)` → funnel infers FUNNEL): the container
 * expression first resolves its annotation via the existing chain, and the container annotation yields the dict value
 * type (Dict[K, V] text takes V / a FIXED_DICT TypedDict name takes the value union via the injection face) → the
 * value-type annotation (kind stays 'element', the same-level value face; no third state just for display). When
 * `keyLiteral` is present (`.get("key")`) it is passed through to the injection face so the exact field type resolves
 * instead of the whole union. The get key may be absent (the value may be None): variable inference marks the value
 * type and the reason notes the honesty face. Container unresolvable / value type unrecognized (builtin `dict` /
 * PY_DICT declares no key/value) → null (show only what can be inferred, never guess).
 */
async function resolveDictGet(
  containerExpr: string,
  keyLiteral: string | null,
  depth: number,
  lines: readonly string[],
  searchLine: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver
): Promise<SelfPropertyResolved | null> {
  if (!resolveDictValue) {
    // value-type injection missing → not adopted (honest; same contract as a missing locator injection)
    return null;
  }
  const container = await resolveExpr(
    containerExpr, depth, lines, searchLine, locator, annotate, resolveDictValue
  );
  if (!container) {
    return null;
  }
  // The class name is the display type. Resolve operations from the property's declared type.
  const operationAnnotation = container.runtimeTypeName && container.typeName
    ? annotate(container.typeName).annotation
    : container.annotation;
  // A proven runtime class (implementedBy) means the Python side sees a real dict
  // subclass: `.get()` may miss → `| None` tail (the same honesty face as the
  // Dict[K,V] structural approximation). The value itself is resolved through the
  // injection face either way (TypedDict name → value union / runtime dict member).
  const hasRuntime = Boolean(container.runtimeTypeName);
  const runtimeDict = Boolean(container.runtimeTypeName && /^Dict\[/.test(operationAnnotation));
  const value = dictValueAnnotation(operationAnnotation, keyLiteral, resolveDictValue);
  if (!value) {
    return null;
  }
  return {
    annotation: hasRuntime ? `${value} | None` : value,
    reason: value === PYTHON_TYPE_STUB_FALLBACK
      ? 'dict 值型解析为 Any,回退 Any(dict.get 键可能不存在,亦可能 None)'
      : 'dict.get 键可能不存在，返回值可能为 None',
    kind: 'element',
    ...(runtimeDict && /^[A-Za-z_]\w*$/.test(value) ? { valueTypeName: value } : {}),
    propertyName: container.propertyName,
    defFile: container.defFile,
    defLine: container.defLine,
    expr: container.expr
  };
}

/** container annotation → dict value type: `Dict[K, V]` text takes V (top-level comma split, nested parentheses
 *  not mis-split); other shapes go to the injection face (a TypedDict name → the value union, or the exact field
 *  type when `keyLiteral` is present). Unrecognized → null (honest). */
function dictValueAnnotation(
  containerAnnotation: string,
  keyLiteral: string | null,
  resolveDictValue: DictValueResolver
): string | null {
  const dictGeneric = /^Dict\[(.+)\]$/.exec(containerAnnotation.trim());
  if (dictGeneric) {
    const parts = splitTopLevelComma(dictGeneric[1]);
    if (parts.length !== 2) {
      return null;
    }
    const value = parts[1].trim();
    return value.length > 0 ? value : null;
  }
  return resolveDictValue(containerAnnotation.trim(), keyLiteral);
}

/** top-level comma split (split only where parenthesis depth is zero; no string awareness — a mis-split only under-infers) */
function splitTopLevelComma(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '[' || ch === '(' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === ')' || ch === '}') {
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** the nearest write to target (for-target or assignment), scanning up from fromLine, stopping at a scope boundary */
type NearestWrite =
  | { kind: 'assignment'; line: number; rhs: string }
  | { kind: 'for'; line: number; iterable: string };

function findNearestWrite(
  lines: readonly string[],
  fromLine: number,
  target: string
): NearestWrite | null {
  let scopeIndentLimit = Number.POSITIVE_INFINITY;
  const lastIndex = Math.min(fromLine, lines.length - 1);
  for (let line = lastIndex; line >= 0; line -= 1) {
    const text = lines[line] ?? '';
    const indent = text.length - text.trimStart().length;
    if (indent < scopeIndentLimit) {
      const forMatch = /^\s*for\s+([A-Za-z_]\w*)\s+in\s+(.+?)\s*:\s*(?:#.*)?$/.exec(text);
      if (forMatch && forMatch[1] === target) {
        return { kind: 'for', line, iterable: forMatch[2].trim() };
      }
      const assign = /^\s*([A-Za-z_]\w*)\s*=\s*(?!=)(.+)$/.exec(text);
      if (assign && assign[1] === target) {
        return { kind: 'assignment', line, rhs: assign[2].trim() };
      }
    }
    const scopeHeader = /^\s*(?:async\s+def|def|class)\s/.exec(text);
    if (scopeHeader) {
      scopeIndentLimit = Math.min(scopeIndentLimit, indent + 1);
    }
  }
  return null;
}

/**
 * peel subscript suffixes: `self.a[i][j]` → base `self.a` + 2 subscripts; `x[0]` → base `x` + 1.
 * A member after a subscript (`a[0].b`) is not adopted (the sub-member face handles it): an empty base is returned.
 * Only trailing `[]` is peeled; no base or an impure shape → empty base (the caller falls back, no hard guessing).
 */
function splitSubscripts(expr: string): { base: string; subscripts: number } {
  let trimmed = expr;
  let count = 0;
  for (;;) {
    const end = trimmed.length - 1;
    if (end < 0 || trimmed[end] !== ']') {
      break;
    }
    let depth = 0;
    let open = -1;
    for (let i = end; i >= 0; i -= 1) {
      if (trimmed[i] === ']') {
        depth += 1;
      } else if (trimmed[i] === '[') {
        depth -= 1;
        if (depth === 0) {
          open = i;
          break;
        }
      }
    }
    if (open <= 0) {
      // no base (e.g. starting with `[0]`) or a subscript wrapping the whole expression → not adopted
      return { base: '', subscripts: count };
    }
    trimmed = trimmed.slice(0, open).trimEnd();
    count += 1;
  }
  if (count === 0 && /\]/.test(trimmed)) {
    // shaped like `a[0].b`: a member follows a subscript → not adopted (the sub-member face handles it)
    return { base: '', subscripts: 0 };
  }
  return { base: trimmed, subscripts: count };
}

/**
 * container annotation → iteration element annotation. Containers:
 * - `FixedArray[X]` / `list[X]` → X (ARRAY <of> face)
 * - `ValuesView[X]` / `KeysView[X]` → X (dict view face; `for v in d.values()` / `for k in d.keys()`)
 * - `ItemsView[K, V]` → `tuple[K, V]` (the `for k, v in d.items()` pair; a single target takes the pair whole)
 * Non-container → null (not adopted, honest).
 */
function takeElement(
  container: SelfPropertyResolved,
  target: string
): SelfPropertyResolved | null {
  const arrayMatch = /^(?:FixedArray|list)\[(.+)\]$/.exec(container.annotation);
  if (arrayMatch) {
    const element = arrayMatch[1].trim();
    const emptyOf = element === PYTHON_TYPE_STUB_FALLBACK;
    return {
      annotation: emptyOf ? PYTHON_TYPE_STUB_FALLBACK : element,
      reason: emptyOf
        ? 'ARRAY 缺 <of> 元素声明,元素型回退 Any'
        : (container.reason ?? null),
      kind: 'element',
      propertyName: container.propertyName,
      defFile: container.defFile,
      defLine: container.defLine,
      expr: target
    };
  }
  // dict view face (TYP-DICTGET family): ValuesView[X]/KeysView[X] iterate to X; ItemsView[K,V] iterates to tuple[K,V]
  const simpleView = /^(?:ValuesView|KeysView)\[(.+)\]$/.exec(container.annotation);
  if (simpleView) {
    const element = simpleView[1].trim();
    return {
      annotation: element.length > 0 ? element : PYTHON_TYPE_STUB_FALLBACK,
      reason: container.reason ?? null,
      kind: 'element',
      propertyName: container.propertyName,
      defFile: container.defFile,
      defLine: container.defLine,
      expr: target
    };
  }
  const itemsView = /^ItemsView\[(.+)\]$/.exec(container.annotation);
  if (itemsView) {
    const parts = splitTopLevelComma(itemsView[1]);
    if (parts.length !== 2) {
      return null;
    }
    const key = parts[0].trim();
    const value = parts[1].trim();
    return {
      annotation: `tuple[${key}, ${value}]`,
      reason: container.reason ?? null,
      kind: 'element',
      propertyName: container.propertyName,
      defFile: container.defFile,
      defLine: container.defLine,
      expr: target
    };
  }
  return null;
}
