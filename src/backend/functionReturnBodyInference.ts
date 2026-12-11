/**
 * DEF-RETURN-BODY (task #75, 2026-12-11 user order): infer a function's return
 * type from its body when the signature has no `->` annotation.
 *
 * Background (user reports):
 * ① `def getEquipePlusByUUID(self, uuid): return self.equipPlusList.get(uuid)`
 *    — the RHS already infers `TItemInfo | None` via TYP-DICTGET, yet the
 *    function's own return type stays unknown;
 * ② `return [equipInfo for equipInfo in self.list.values() if ...]` → `list[T]`;
 * ③ `for equipInfo in self.list.values(): return equipInfo` + `return None`
 *    → `TItemInfo | None` (multi-return union);
 * ④ `result = []; result.append(T); return result` → `list[T]`;
 * ⑤ `return level, exp` (two known int locals) → `(int, int)`;
 * ⑥ `return int + int` → `int`;
 * ⑦ parameter `mainData["x"]` / `mainData.get(...)` reverse-infers a dict shape.
 *
 * Honesty contract (same as selfPropertyTypeInference): only what can be
 * resolved is shown. A return expression that cannot be resolved makes the
 * whole inference miss (never a partial union, never a fabricated type); a
 * bare `return` / `return None` contributes `None` (the honest "may be empty"
 * arm of the union).
 *
 * Pure analysis layer (no vscode import). Expression resolution reuses the
 * TYP-DICTGET / TYP-DICTVIEW / TYP-ARRAY chain via the same injected
 * locator/annotate/resolveDictValue faces as resolveSelfPropertyAnnotation.
 */
import {
  resolveSelfPropertyAnnotation,
  extractGetKeyLiteral,
  type AnnotationResolver,
  type DefPropertyLocator,
  type DictValueResolver,
  type RuntimeValueTypeResolver
} from './selfPropertyTypeInference';
import type { PythonSelfAccess } from './pythonLanguageUtils';

/** One `return` site inside a function body (0-based line + expression text). */
export interface ReturnSite {
  line: number;
  /** the return expression text (empty string = bare `return`); already trimmed */
  expr: string;
}

/** Inferred function return type. */
export interface DefReturnInferred {
  annotation: string;
  /** which return site(s) produced the union (0-based lines; source annotation) */
  returnLines: number[];
}

/** max nesting depth for list-comprehension / tuple element resolution */
const MAX_EXPR_DEPTH = 3;

/**
 * Collect `return` statements inside the named function's body (nested `def`
 * scopes skipped; scope honesty follows convertedObjMembers.collectReturnSites).
 * The body starts after the signature colon and ends when a non-empty line's
 * indent drops to the def's indent or below. Multi-line return expressions are
 * joined (the expression continues while bracket depth stays > 0).
 */
export function collectReturnSites(
  lines: readonly string[],
  methodName: string
): ReturnSite[] {
  const defHead = new RegExp(`^(\\s*)(?:async\\s+)?def\\s+${methodName}\\s*\\(`);
  let defLine = -1;
  let defIndent = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const match = defHead.exec(lines[i] ?? '');
    if (match) {
      defLine = i;
      defIndent = match[1].length;
      break;
    }
  }
  if (defLine < 0) {
    return [];
  }
  // find the signature close: the body starts after the line that closes the
  // parens and carries the trailing `:` (signatures may span lines)
  let bodyStart = defLine;
  let depth = 0;
  let sawParens = false;
  for (let i = defLine; i < Math.min(lines.length, defLine + 64); i += 1) {
    const text = lines[i] ?? '';
    for (const ch of text) {
      if (ch === '(') { depth += 1; sawParens = true; }
      else if (ch === ')') { depth = Math.max(0, depth - 1); }
      else if (ch === ':' && sawParens && depth === 0) {
        bodyStart = i;
        i = lines.length;
        break;
      }
    }
  }
  const sites: ReturnSite[] = [];
  let line = bodyStart + 1;
  while (line < lines.length) {
    const text = lines[line] ?? '';
    if (text.trim().length === 0) {
      line += 1;
      continue;
    }
    const indent = text.length - text.trimStart().length;
    if (indent <= defIndent) {
      break;
    }
    // skip nested def/class bodies
    if (/^\s*(?:async\s+)?(?:def|class)\s/.test(text)) {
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
    const returnMatch = /^\s*return\b/.exec(text);
    if (returnMatch) {
      const startLine = line;
      let expr = stripTrailingComment(text.slice(returnMatch[0].length).trim());
      let bracket = bracketDepth(expr);
      while (bracket > 0 && line + 1 < lines.length) {
        line += 1;
        const next = stripTrailingComment((lines[line] ?? '').trim());
        expr = `${expr} ${next}`.trim();
        bracket = bracketDepth(expr);
      }
      sites.push({ line: startLine, expr });
    }
    line += 1;
  }
  return sites;
}

/** strip a trailing `#` comment that sits outside brackets/quotes */
function stripTrailingComment(text: string): string {
  let quote = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) { quote = ''; }
      continue;
    }
    if (ch === '\'' || ch === '"') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (ch === '#' && depth === 0) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text;
}

/** bracket depth of an expression (string-aware); > 0 means the expression continues */
function bracketDepth(text: string): number {
  let quote = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) { quote = ''; }
      continue;
    }
    if (ch === '\'' || ch === '"') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
  }
  return depth;
}

/**
 * Infer the function's return type from its body return expressions.
 *
 * Resolution per return site:
 * - empty (`bare return`) / `None` → `None`;
 * - list comprehension `[x for x in ITER ...]` → `list[elem(ITER)]`;
 * - tuple `(a, b, ...)` → `(type(a), type(b), ...)` (every element must resolve);
 * - binary arithmetic (`+ - * / // %` with no call/subscript tail) → the
 *   numeric promotion of the two operand types (`int`+`int`→`int`,
 *   anything with `float`→`float`; non-numeric → honest miss);
 * - everything else → the TYP-DICTGET/TYP-DICTVIEW/TYP-ARRAY expression chain.
 *
 * Multi-return: all sites must resolve; the annotations are unioned (atoms
 * deduped first-seen order, joined ` | `). One unresolvable site → null
 * (honest, never a partial union).
 */
export async function inferDefReturnFromBody(
  lines: readonly string[],
  methodName: string,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver,
  resolveRuntimeValueType?: RuntimeValueTypeResolver
): Promise<DefReturnInferred | null> {
  const sites = collectReturnSites(lines, methodName);
  if (sites.length === 0) {
    return null;
  }
  const annotations: string[] = [];
  const returnLines: number[] = [];
  for (const site of sites) {
    const resolved = await resolveReturnExpr(
      site.expr, lines, site.line, locator, annotate, resolveDictValue, resolveRuntimeValueType, 0
    );
    if (resolved === null) {
      return null;
    }
    returnLines.push(site.line);
    for (const atom of splitTopLevelPipe(resolved)) {
      if (!annotations.includes(atom)) {
        annotations.push(atom);
      }
    }
  }
  return {
    annotation: annotations.join(' | '),
    returnLines
  };
}

/** one return expression → annotation string (null = honest miss) */
async function resolveReturnExpr(
  expr: string,
  lines: readonly string[],
  searchLine: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue: DictValueResolver | undefined,
  resolveRuntimeValueType: RuntimeValueTypeResolver | undefined,
  depth: number
): Promise<string | null> {
  const trimmed = expr.trim();
  if (trimmed.length === 0 || trimmed === 'None') {
    return 'None';
  }
  if (depth > MAX_EXPR_DEPTH) {
    return null;
  }
  // list comprehension: `[x for x in ITER ...]` → `list[elem(ITER)]`
  const listComp = matchListComprehension(trimmed);
  if (listComp) {
    const container = await resolveExprViaChain(
      listComp.iterable, lines, searchLine, locator, annotate, resolveDictValue, resolveRuntimeValueType
    );
    if (!container) {
      return null;
    }
    const element = peelIterationElement(container);
    return element !== null ? `list[${element}]` : null;
  }
  // tuple: `(a, b, ...)` → `(type(a), type(b), ...)`
  const tuple = matchTuple(trimmed);
  if (tuple) {
    const parts: string[] = [];
    for (const part of tuple) {
      const resolved = await resolveReturnExpr(
        part, lines, searchLine, locator, annotate, resolveDictValue, resolveRuntimeValueType, depth + 1
      );
      if (resolved === null) {
        return null;
      }
      parts.push(resolved);
    }
    return `(${parts.join(', ')})`;
  }
  // binary arithmetic on two resolvable numeric operands
  const arith = matchArithmetic(trimmed);
  if (arith) {
    const left = await resolveReturnExpr(
      arith.left, lines, searchLine, locator, annotate, resolveDictValue, resolveRuntimeValueType, depth + 1
    );
    const right = await resolveReturnExpr(
      arith.right, lines, searchLine, locator, annotate, resolveDictValue, resolveRuntimeValueType, depth + 1
    );
    if (left === null || right === null) {
      return null;
    }
    return promoteNumeric(left, right);
  }
  // `result = []` + `result.append(T)` accumulation (user case ④)
  if (/^[A-Za-z_]\w*$/.test(trimmed)) {
    const accumulated = await resolveListAccumulation(
      trimmed, lines, searchLine, locator, annotate, resolveDictValue, resolveRuntimeValueType
    );
    if (accumulated !== null) {
      return accumulated;
    }
  }
  // general expression chain (self.X / variables / .get / .values / subscripts)
  const chained = await resolveExprViaChain(
    trimmed, lines, searchLine, locator, annotate, resolveDictValue, resolveRuntimeValueType
  );
  if (chained !== null) {
    return chained;
  }
  // form ⑦: parameter dict-usage reverse inference (bare NAME with no local write)
  const access = matchDictAccess(trimmed);
  if (access) {
    const shape = await inferParamDictShape(
      access.name, lines, locator, annotate, resolveDictValue, resolveRuntimeValueType
    );
    if (shape) {
      return resolveParamDictAccess(access, shape);
    }
  }
  return null;
}

/** run the shared TYP chain and return just the annotation (null = miss) */
async function resolveExprViaChain(
  expr: string,
  lines: readonly string[],
  searchLine: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue: DictValueResolver | undefined,
  resolveRuntimeValueType: RuntimeValueTypeResolver | undefined
): Promise<string | null> {
  // resolveSelfPropertyAnnotation expects a *variable* word + optional self access;
  // for an arbitrary expression we only use the variable/for/assignment path when
  // the expression is a bare name, otherwise we go through a synthetic assignment
  // line so the existing resolveExpr chain (subscripts / .get / .values / or) runs.
  const trimmed = expr.trim();
  const selfMatch = /^self\.(\w+(?:\.\w+)*)$/.exec(trimmed);
  if (selfMatch) {
    const access: PythonSelfAccess = {
      rootSymbol: selfMatch[1].split('.')[0],
      currentSymbol: selfMatch[1],
      fullPath: selfMatch[1]
    };
    const resolved = await resolveSelfPropertyAnnotation(
      lines, searchLine, access.rootSymbol, access, locator, annotate, resolveDictValue, resolveRuntimeValueType
    );
    return resolved ? resolved.annotation : null;
  }
  if (/^[A-Za-z_]\w*$/.test(trimmed)) {
    const resolved = await resolveSelfPropertyAnnotation(
      lines, searchLine, trimmed, null, locator, annotate, resolveDictValue, resolveRuntimeValueType
    );
    return resolved ? resolved.annotation : null;
  }
  // composite expression: synthesize a one-line assignment above the search line
  // so resolveExpr's subscript/.get/.values/or peels run against the same line list
  const synth = [...lines];
  const synthLine = Math.min(searchLine, synth.length);
  synth.splice(synthLine, 0, `__ret__ = ${trimmed}`);
  const resolved = await resolveSelfPropertyAnnotation(
    synth, synthLine, '__ret__', null, locator, annotate, resolveDictValue, resolveRuntimeValueType
  );
  return resolved ? resolved.annotation : null;
}

/**
 * `[elem for target in ITERABLE ...]` → the iterable expression (the `if`
 * clause and nested `for`s are ignored). Only a single-target, single-`for`
 * shape is recognized; anything richer → null.
 */
function matchListComprehension(expr: string): { iterable: string } | null {
  const match = /^\[(.+)\]$/.exec(expr.trim());
  if (!match) {
    return null;
  }
  const inner = match[1];
  const forMatch = /^(.+?)\s+for\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+in\s+(.+)$/.exec(inner);
  if (!forMatch) {
    return null;
  }
  // the iterable runs up to a top-level `if` / second `for`; strip those clauses
  let iterable = forMatch[3];
  const ifIdx = findTopLevelKeyword(iterable, 'if');
  if (ifIdx >= 0) {
    iterable = iterable.slice(0, ifIdx);
  }
  const forIdx = findTopLevelKeyword(iterable, 'for');
  if (forIdx >= 0) {
    return null; // nested comprehension not adopted
  }
  iterable = iterable.trim();
  return iterable.length > 0 ? { iterable } : null;
}

/** index of a top-level keyword word boundary, or -1 */
function findTopLevelKeyword(text: string, keyword: string): number {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) { quote = ''; }
      continue;
    }
    if (ch === '\'' || ch === '"') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) { continue; }
    if (text.startsWith(keyword, i)) {
      const before = i === 0 ? ' ' : text[i - 1];
      const after = i + keyword.length < text.length ? text[i + keyword.length] : ' ';
      if (!/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after)) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Tuple return shapes:
 * - `(a, b, ...)` parenthesized (a bare `(x)` single value is not a tuple);
 * - `a, b` bare comma form (`return level, exp` — the user's case ⑤).
 */
function matchTuple(expr: string): string[] | null {
  const trimmed = expr.trim();
  if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) {
      return []; // empty tuple `()`
    }
    const parts = splitTopLevelCommaList(inner);
    if (parts.length === 1 && !inner.trimEnd().endsWith(',')) {
      return null; // parenthesized single expression
    }
    return parts.map(part => part.trim()).filter(part => part.length > 0);
  }
  // bare comma form: `a, b` at top level (no wrapping parens)
  if (trimmed.includes(',')) {
    const parts = splitTopLevelCommaList(trimmed);
    if (parts.length >= 2) {
      const cleaned = parts.map(part => part.trim());
      if (cleaned.every(part => part.length > 0)) {
        return cleaned;
      }
    }
  }
  return null;
}

/**
 * `A + B` / `A - B` / `A * B` / `A / B` / `A // B` / `A % B` (top level only,
 * no call/subscript/comparison tail) → the two operand expressions. A unary
 * prefix (`-x`) is not adopted (honest miss).
 */
function matchArithmetic(expr: string): { left: string; right: string } | null {
  const trimmed = expr.trim();
  // reject shapes that are not a plain binary numeric op
  if (/[<>=!]=|<=|>=/.test(trimmed)) {
    return null;
  }
  let depth = 0;
  let quote = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) { quote = ''; }
      continue;
    }
    if (ch === '\'' || ch === '"') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) {
      continue;
    }
    // `//` is floor-div (one operator); a single `/` is true-div
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%') {
      // skip unary prefix at start / after another operator
      const before = i === 0 ? ' ' : trimmed[i - 1];
      if ((ch === '+' || ch === '-') && (i === 0 || /[+\-*/%(\[]/.test(before))) {
        continue;
      }
      if (ch === '/' && trimmed[i + 1] === '/') {
        // `//` — treat as one operator at the second slash
        if (i + 1 === trimmed.length - 1) {
          return null;
        }
        const left = trimmed.slice(0, i).trim();
        const right = trimmed.slice(i + 2).trim();
        return left.length > 0 && right.length > 0 ? { left, right } : null;
      }
      const left = trimmed.slice(0, i).trim();
      const right = trimmed.slice(i + 1).trim();
      return left.length > 0 && right.length > 0 ? { left, right } : null;
    }
  }
  return null;
}

/** numeric promotion: int⊕int→int; any float→float; non-numeric → null */
function promoteNumeric(left: string, right: string): string | null {
  const l = left.trim();
  const r = right.trim();
  if (l !== 'int' && l !== 'float') {
    return null;
  }
  if (r !== 'int' && r !== 'float') {
    return null;
  }
  return l === 'float' || r === 'float' ? 'float' : 'int';
}

/** container annotation → iteration element (same rules as takeElement's view/array face) */
function peelIterationElement(container: string): string | null {
  const arrayMatch = /^(?:FixedArray|list)\[(.+)\]$/.exec(container);
  if (arrayMatch) {
    const element = arrayMatch[1].trim();
    return element.length > 0 ? element : null;
  }
  const simpleView = /^(?:ValuesView|KeysView)\[(.+)\]$/.exec(container);
  if (simpleView) {
    const element = simpleView[1].trim();
    return element.length > 0 ? element : null;
  }
  const itemsView = /^ItemsView\[(.+)\]$/.exec(container);
  if (itemsView) {
    const parts = splitTopLevelCommaList(itemsView[1]);
    if (parts.length !== 2) {
      return null;
    }
    return `tuple[${parts[0].trim()}, ${parts[1].trim()}]`;
  }
  return null;
}

// Form ⑦ (parameter dict-usage reverse inference): a bare parameter name with no
// local write — `mainData["x"]` / `mainData.get("index", 0)` — reverse-infers a dict
// shape from body usages (`.get(k, literalDefault)` defaults and `name[k] = rhs`
// writes). Only usage-backed value types are taken; a subscript read with no other
// evidence is an honest miss (never a fabricated value type).
const LITERAL_TYPE = /^\s*(-?\d+\.\d*|-\.\d+|\.\d+)(?:[eE][+-]?\d+)?\s*$/; // float
const LITERAL_INT = /^\s*-?\d+\s*$/;
const LITERAL_STR = /^\s*(?:'[^']*'|"[^"]*")\s*$/;
const LITERAL_BOOL = /^\s*(?:True|False)\s*$/;

/** Python literal text → type annotation; non-literal → null */
function literalTypeName(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed === 'None') {
    return 'None';
  }
  if (LITERAL_BOOL.test(trimmed)) {
    return 'bool';
  }
  if (LITERAL_INT.test(trimmed)) {
    return 'int';
  }
  if (LITERAL_TYPE.test(trimmed)) {
    return 'float';
  }
  if (LITERAL_STR.test(trimmed)) {
    return 'str';
  }
  return null;
}

interface DictAccess {
  name: string;
  kind: 'get' | 'subscript';
  keyLiteral: string | null;
  /** the `.get` default argument text (null = absent or subscript shape) */
  defaultExpr: string | null;
  hasDefault: boolean;
}

/**
 * `NAME.get(...)` / `NAME[...]` where NAME is a bare identifier → the access
 * parts. A `self.x` root or a member/call tail is not adopted (the self-property
 * chain owns those).
 */
function matchDictAccess(expr: string): DictAccess | null {
  const trimmed = expr.trim();
  const sub = /^([A-Za-z_]\w*)\[(.+)\]$/.exec(trimmed);
  if (sub) {
    const keyRaw = sub[2].trim();
    const keyLiteral = extractGetKeyLiteral(keyRaw);
    return {
      name: sub[1],
      kind: 'subscript',
      keyLiteral,
      defaultExpr: null,
      hasDefault: false
    };
  }
  if (!trimmed.endsWith(')')) {
    return null;
  }
  let depth = 0;
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    const ch = trimmed[i];
    if (ch === ')') {
      depth += 1;
    } else if (ch === '(') {
      depth -= 1;
      if (depth !== 0) {
        continue;
      }
      const head = trimmed.slice(0, i);
      if (!/\.get$/.test(head)) {
        return null;
      }
      const name = head.slice(0, -'.get'.length).trimEnd();
      if (!/^[A-Za-z_]\w*$/.test(name)) {
        return null;
      }
      const args = trimmed.slice(i + 1, -1).trim();
      const parts = splitTopLevelCommaList(args);
      if (parts.length === 0 || parts.length > 2) {
        return null;
      }
      const keyLiteral = extractGetKeyLiteral(parts[0] ?? '');
      const hasDefault = parts.length === 2;
      const defaultExpr = hasDefault ? (parts[1] ?? '').trim() : null;
      return {
        name,
        kind: 'get',
        keyLiteral,
        defaultExpr,
        hasDefault
      };
    }
  }
  return null;
}

interface ParamDictShape {
  /** key literal → value type annotation (usage-backed only) */
  fields: Map<string, string>;
  /** union of all field value types (fallback for a non-literal / unknown key) */
  valueUnion: string | null;
}

/**
 * Reverse-infer a dict shape for `name` from body usages:
 * - `name.get("k", LITERAL)` → field k := typeof(LITERAL) (the default is usage evidence);
 * - `name["k"] = RHS` → field k := typeof(RHS) (literal or chain-resolvable);
 * - `name.get("k")` / bare reads confirm dict-ness but add no value type.
 * Empty map → no evidence (honest null at the caller).
 */
async function inferParamDictShape(
  name: string,
  lines: readonly string[],
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue: DictValueResolver | undefined,
  resolveRuntimeValueType: RuntimeValueTypeResolver | undefined
): Promise<ParamDictShape | null> {
  const fields = new Map<string, string>();
  const getCall = new RegExp(`\\b${name}\\.get\\s*\\(`);
  const writePattern = new RegExp(
    `^\\s*${name}\\[([^\\]]+)\\]\\s*=\\s*(?!=)(.+)$`
  );
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i] ?? '';
    const getMatch = getCall.exec(text);
    if (getMatch) {
      const open = text.indexOf('(', getMatch.index + getMatch[0].length - 1);
      let depth = 0;
      let close = -1;
      for (let j = open; j < text.length; j += 1) {
        if (text[j] === '(') {
          depth += 1;
        } else if (text[j] === ')') {
          depth -= 1;
          if (depth === 0) {
            close = j;
            break;
          }
        }
      }
      if (open >= 0 && close > open) {
        const parts = splitTopLevelCommaList(text.slice(open + 1, close));
        if (parts.length === 2) {
          const keyLiteral = extractGetKeyLiteral(parts[0] ?? '');
          const defaultExpr = (parts[1] ?? '').trim();
          if (keyLiteral !== null && defaultExpr.length > 0 && !fields.has(keyLiteral)) {
            const lit = literalTypeName(defaultExpr);
            const resolved = lit ?? await resolveReturnExpr(
              defaultExpr, lines, i, locator, annotate, resolveDictValue, resolveRuntimeValueType, 1
            );
            if (resolved !== null) {
              fields.set(keyLiteral, resolved);
            }
          }
        }
      }
      continue;
    }
    const writeMatch = writePattern.exec(text);
    if (writeMatch) {
      const keyLiteral = extractGetKeyLiteral(writeMatch[1] ?? '');
      const rhs = (writeMatch[2] ?? '').trim();
      if (keyLiteral !== null && rhs.length > 0 && !fields.has(keyLiteral)) {
        const lit = literalTypeName(rhs);
        const resolved = lit ?? await resolveReturnExpr(
          rhs, lines, i, locator, annotate, resolveDictValue, resolveRuntimeValueType, 1
        );
        if (resolved !== null) {
          fields.set(keyLiteral, resolved);
        }
      }
    }
  }
  if (fields.size === 0) {
    return null;
  }
  const uniques: string[] = [];
  for (const value of fields.values()) {
    if (!uniques.includes(value)) {
      uniques.push(value);
    }
  }
  return { fields, valueUnion: uniques.join(' | ') };
}

/**
 * Resolve one dict access against a reverse-inferred parameter shape.
 * - `NAME.get(k)` / `NAME[k]` with a known key → the field type (`.get` without a
 *   default honestly keeps an `| None` tail: the key may be absent);
 * - `NAME.get(k, default)` with a known key → the field type;
 * - unknown / non-literal key → the value union (`.get` without default adds `| None`);
 * - no default and no key evidence → honest miss.
 */
function resolveParamDictAccess(
  access: DictAccess,
  shape: ParamDictShape
): string | null {
  const byKey = access.keyLiteral !== null ? shape.fields.get(access.keyLiteral) ?? null : null;
  const fallback = shape.valueUnion;
  if (access.kind === 'get' && access.hasDefault) {
    // a default is present: the call never yields None; the key field type is the
    // tightest evidence and the default itself is already folded into the shape
    return byKey ?? fallback;
  }
  const base = byKey ?? fallback;
  if (!base) {
    return null;
  }
  if (access.kind === 'get') {
    // .get without a default: the key may be absent → None arm is honest
    return /(^|[|\s])None\b/.test(base) ? base : `${base} | None`;
  }
  // subscript read: the key must be present at runtime; no None tail
  return base;
}

/**
 * `name = []` + `name.append(T)` accumulation → `list[T]` (user case ④).
 * Scans the function body upward from `beforeLine` for the nearest `name = []`
 * write and any `name.append(expr)` calls after it; every appended expression
 * must resolve (union of the element types). No append → `list[Any]` is NOT
 * fabricated (honest miss, null).
 */
async function resolveListAccumulation(
  name: string,
  lines: readonly string[],
  beforeLine: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue: DictValueResolver | undefined,
  resolveRuntimeValueType: RuntimeValueTypeResolver | undefined
): Promise<string | null> {
  const assignPattern = new RegExp(`^\\s*${name}\\s*=\\s*\\[\\s*\\]\\s*$`);
  const appendPattern = new RegExp(`^\\s*${name}\\s*\\.append\\s*\\(`);
  let initLine = -1;
  for (let i = beforeLine; i >= 0; i -= 1) {
    if (assignPattern.test(lines[i] ?? '')) {
      initLine = i;
      break;
    }
  }
  if (initLine < 0) {
    return null;
  }
  const elementAnnotations: string[] = [];
  for (let i = initLine + 1; i < beforeLine; i += 1) {
    const text = lines[i] ?? '';
    if (!appendPattern.test(text)) {
      continue;
    }
    // extract the first argument of `.append(...)`
    const open = text.indexOf('(', text.indexOf('.append'));
    if (open < 0) {
      return null;
    }
    let depth = 0;
    let close = -1;
    for (let j = open; j < text.length; j += 1) {
      if (text[j] === '(') { depth += 1; }
      else if (text[j] === ')') {
        depth -= 1;
        if (depth === 0) { close = j; break; }
      }
    }
    if (close < 0) {
      return null;
    }
    const arg = text.slice(open + 1, close).trim();
    if (arg.length === 0 || arg.includes(',')) {
      return null; // append takes exactly one argument
    }
    const resolved = await resolveReturnExpr(
      arg, lines, i, locator, annotate, resolveDictValue, resolveRuntimeValueType, 1
    );
    if (resolved === null) {
      return null;
    }
    if (!elementAnnotations.includes(resolved)) {
      elementAnnotations.push(resolved);
    }
  }
  if (elementAnnotations.length === 0) {
    return null; // `result = []` with no append: the element type is unknowable
  }
  return `list[${elementAnnotations.join(' | ')}]`;
}

/** top-level comma split (paren/bracket/brace aware; no string awareness — mis-split only under-infers) */
function splitTopLevelCommaList(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** top-level ` | ` split (paren/bracket aware) */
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
