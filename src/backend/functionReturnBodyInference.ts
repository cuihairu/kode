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
 * Pure analysis layer (no vscode import). AST substrate (user order 2026-12-11:
 * "why is this regex-matching statements when we already have the AST"): the
 * function / return statements, comprehension / tuple / arithmetic shapes and
 * the parameter-dict usage evidence are all read from one @lezer/python parse
 * via typeExpressionAst — no per-line regex statement scanning. Expression
 * resolution reuses the TYP-DICTGET / TYP-DICTVIEW / TYP-ARRAY chain via the
 * same injected locator/annotate/resolveDictValue faces as
 * resolveSelfPropertyAnnotation.
 */
import {
  resolveExpressionAnnotation,
  type AnnotationResolver,
  type DefPropertyLocator,
  type DictValueResolver,
  type RuntimeValueTypeResolver
} from './selfPropertyTypeInference';
import { nodeText } from './pythonAst';
import {
  buildExprContext,
  findAllFunctions,
  functionName,
  childByName,
  childrenByName,
  expressionChildrenOf,
  splitMember,
  argParts,
  stringLiteralText,
  assignmentParts,
  findNearestWriteAst,
  lineOfNode,
  offsetOfLine,
  scopeChain,
  walkDescendants,
  unwrapParens,
  type ExprAstContext
} from './typeExpressionAst';
import type { SyntaxNode } from '@lezer/common';

/** One `return` site inside a function body (0-based line + expression text). */
export interface ReturnSite {
  line: number;
  /** the return expression text (empty string = bare `return`); source slice of the expression span */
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

/** A return statement node paired with its 0-based line (bare return → node null). */
interface ReturnNodeSite {
  line: number;
  node: SyntaxNode | null;
}

/** expression children of a return statement (the `return` keyword excluded). */
function returnExprChildren(node: SyntaxNode): SyntaxNode[] {
  return expressionChildrenOf(node);
}

/**
 * Collect `return` statements inside the named function's body. The function is
 * located as the first `FunctionDefinition` with that name (document order) and
 * its returns are walked from its Body — nested `def` / `class` bodies are not
 * descended into (scope honesty follows convertedObjMembers.collectReturnSites).
 */
function collectReturnNodes(ctx: ExprAstContext, methodName: string): ReturnNodeSite[] {
  const fn = findAllFunctions(ctx).find(node => functionName(ctx, node) === methodName) ?? null;
  if (!fn) {
    return [];
  }
  const body = childByName(fn, 'Body') ?? fn;
  const sites: ReturnNodeSite[] = [];
  const walk = (node: SyntaxNode): void => {
    if (node.name === 'FunctionDefinition' || node.name === 'ClassDefinition') {
      return; // nested scope: its returns belong to it, not to this function
    }
    if (node.name === 'ReturnStatement') {
      const children = returnExprChildren(node);
      sites.push({
        line: lineOfNode(ctx, node),
        node: children.length > 0 ? (children[0] as SyntaxNode) : null
      });
      if (children.length > 1) {
        // bare comma form (`return a, b`) has no wrapper node: stash every child
        // by re-marking the site through a synthetic tuple below
        (sites[sites.length - 1] as ReturnNodeSite & { extras?: SyntaxNode[] }).extras = children;
      }
      return;
    }
    let child = node.firstChild;
    while (child) {
      walk(child);
      child = child.nextSibling;
    }
  };
  walk(body);
  return sites;
}

/**
 * Collect `return` statements of the named function as line + expression text
 * (the public, test-facing face; resolution works on the nodes from the same
 * parse — see collectReturnNodes).
 */
export function collectReturnSites(
  lines: readonly string[],
  methodName: string
): ReturnSite[] {
  const ctx = buildExprContext(lines);
  return collectReturnNodes(ctx, methodName).map(site => {
    const extras = (site as ReturnNodeSite & { extras?: SyntaxNode[] }).extras;
    if (extras) {
      const first = extras[0] as SyntaxNode;
      const last = extras[extras.length - 1] as SyntaxNode;
      return { line: site.line, expr: ctx.source.slice(first.from, last.to) };
    }
    if (!site.node) {
      return { line: site.line, expr: '' };
    }
    return { line: site.line, expr: nodeText(ctx.source, site.node) };
  });
}

/**
 * Infer the function's return type from its body return expressions.
 *
 * Resolution per return site:
 * - empty (`bare return`) / `None` → `None`;
 * - list comprehension `[x for x in ITER ...]` → `list[elem(ITER)]`;
 * - tuple `(a, b, ...)` / bare `a, b` → `(type(a), type(b), ...)` (every element must resolve);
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
  const ctx = buildExprContext(lines);
  const sites = collectReturnNodes(ctx, methodName);
  if (sites.length === 0) {
    return null;
  }
  const annotations: string[] = [];
  const returnLines: number[] = [];
  for (const site of sites) {
    const resolved = await resolveReturnSite(
      ctx, site, locator, annotate, resolveDictValue, resolveRuntimeValueType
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

/** one return site → annotation string (null = honest miss) */
async function resolveReturnSite(
  ctx: ExprAstContext,
  site: ReturnNodeSite,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue: DictValueResolver | undefined,
  resolveRuntimeValueType: RuntimeValueTypeResolver | undefined
): Promise<string | null> {
  const extras = (site as ReturnNodeSite & { extras?: SyntaxNode[] }).extras;
  if (extras) {
    // bare comma form: `return a, b` → every element must resolve
    const parts: string[] = [];
    for (const part of extras) {
      const resolved = await resolveReturnExprNode(
        ctx, part, 1, locator, annotate, resolveDictValue, resolveRuntimeValueType
      );
      if (resolved === null) {
        return null;
      }
      parts.push(resolved);
    }
    return `(${parts.join(', ')})`;
  }
  if (!site.node) {
    return 'None'; // bare `return`
  }
  return resolveReturnExprNode(
    ctx, site.node, 0, locator, annotate, resolveDictValue, resolveRuntimeValueType
  );
}

/** one return expression node → annotation string (null = honest miss) */
async function resolveReturnExprNode(
  ctx: ExprAstContext,
  rawNode: SyntaxNode,
  depth: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue: DictValueResolver | undefined,
  resolveRuntimeValueType: RuntimeValueTypeResolver | undefined
): Promise<string | null> {
  const node = unwrapParens(rawNode) ?? rawNode;
  if (node.name === 'None') {
    return 'None';
  }
  if (depth > MAX_EXPR_DEPTH) {
    return null;
  }
  // list comprehension: `[x for x in ITER ...]` → `list[elem(ITER)]`
  if (node.name === 'ArrayComprehensionExpression') {
    const inToken = childByName(node, 'in');
    if (!inToken) {
      return null;
    }
    // a second `for` clause (flat nested comprehension) is not adopted
    let forCount = 0;
    let child = node.firstChild;
    while (child) {
      if (child.name === 'for') {
        forCount += 1;
      }
      child = child.nextSibling;
    }
    if (forCount !== 1) {
      return null;
    }
    const iterable = expressionChildrenOf(node).find(part => part.from > inToken.from) ?? null;
    if (!iterable) {
      return null;
    }
    const container = await resolveExpressionAnnotation(
      ctx, iterable, locator, annotate, resolveDictValue, resolveRuntimeValueType
    );
    if (!container) {
      return null;
    }
    const element = peelIterationElement(container.annotation);
    return element !== null ? `list[${element}]` : null;
  }
  // tuple: `(a, b, ...)` → `(type(a), type(b), ...)`
  if (node.name === 'TupleExpression') {
    const parts = expressionChildrenOf(node);
    if (parts.length === 1 && !hasTrailingComma(node)) {
      return null; // `(x)` is a parenthesized single expression, not a tuple
    }
    const resolved: string[] = [];
    for (const part of parts) {
      const element = await resolveReturnExprNode(
        ctx, part, depth + 1, locator, annotate, resolveDictValue, resolveRuntimeValueType
      );
      if (element === null) {
        return null;
      }
      resolved.push(element);
    }
    return `(${resolved.join(', ')})`;
  }
  // binary arithmetic on two resolvable numeric operands
  if (node.name === 'BinaryExpression' && childByName(node, 'ArithOp')) {
    const operands = expressionChildrenOf(node);
    if (operands.length !== 2) {
      return null;
    }
    const left = await resolveReturnExprNode(
      ctx, operands[0] as SyntaxNode, depth + 1, locator, annotate, resolveDictValue, resolveRuntimeValueType
    );
    const right = await resolveReturnExprNode(
      ctx, operands[1] as SyntaxNode, depth + 1, locator, annotate, resolveDictValue, resolveRuntimeValueType
    );
    if (left === null || right === null) {
      return null;
    }
    return promoteNumeric(left, right);
  }
  // `result = []` + `result.append(T)` accumulation (user case ④)
  if (node.name === 'VariableName') {
    const name = nodeText(ctx.source, node);
    const accumulated = await resolveListAccumulation(
      ctx, name, lineOfNode(ctx, node), locator, annotate, resolveDictValue, resolveRuntimeValueType
    );
    if (accumulated !== null) {
      return accumulated;
    }
  }
  // general expression chain (self.X / variables / .get / .values / subscripts)
  const chained = await resolveExpressionAnnotation(
    ctx, node, locator, annotate, resolveDictValue, resolveRuntimeValueType
  );
  if (chained !== null) {
    return chained.annotation;
  }
  // form ⑦: parameter dict-usage reverse inference (bare NAME with no local write)
  const access = matchDictAccessNode(ctx, node);
  if (access) {
    const shape = await inferParamDictShape(
      ctx, access.name, locator, annotate, resolveDictValue, resolveRuntimeValueType
    );
    if (shape) {
      return resolveParamDictAccess(access, shape);
    }
  }
  return null;
}

/** a TupleExpression with a comma after its last element (`(a,)`) → true */
function hasTrailingComma(node: SyntaxNode): boolean {
  let lastExprTo = -1;
  let child = node.firstChild;
  let trailingComma = false;
  while (child) {
    if (child.name === ',') {
      if (lastExprTo >= 0 && child.from > lastExprTo) {
        trailingComma = true;
      }
    } else if (!NON_TUPLE_TOKENS.has(child.name)) {
      lastExprTo = child.to;
      trailingComma = false;
    }
    child = child.nextSibling;
  }
  return trailingComma;
}

const NON_TUPLE_TOKENS = new Set(['(', ')', ',', 'Comment']);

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

/** a literal expression node → type annotation; non-literal → null */
function literalTypeOfNode(ctx: ExprAstContext, rawNode: SyntaxNode): string | null {
  const node = unwrapParens(rawNode) ?? rawNode;
  if (node.name === 'None') {
    return 'None';
  }
  if (node.name === 'Boolean') {
    return 'bool';
  }
  if (node.name === 'String') {
    return 'str';
  }
  if (node.name === 'Number') {
    const text = nodeText(ctx.source, node);
    if (/^\d+$/.test(text)) {
      return 'int';
    }
    if (/^(\d+\.\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) {
      return 'float';
    }
    return null;
  }
  if (node.name === 'UnaryExpression') {
    const op = childByName(node, 'ArithOp');
    const operand = expressionChildrenOf(node)[0] ?? null;
    if (op && operand && nodeText(ctx.source, op) === '-' && operand.name === 'Number') {
      return literalTypeOfNode(ctx, operand);
    }
  }
  return null;
}

interface DictAccess {
  name: string;
  kind: 'get' | 'subscript';
  keyLiteral: string | null;
  hasDefault: boolean;
}

/**
 * `NAME.get(...)` / `NAME[...]` where NAME is a bare identifier → the access
 * parts. A `self.x` root or a member/call tail is not adopted (the self-property
 * chain owns those).
 */
function matchDictAccessNode(ctx: ExprAstContext, rawNode: SyntaxNode): DictAccess | null {
  const node = unwrapParens(rawNode) ?? rawNode;
  if (node.name === 'MemberExpression') {
    if (childByName(node, 'PropertyName')) {
      return null; // a member tail is the sub-member face
    }
    const subs = childrenByName(node, 'Subscript');
    if (subs.length !== 1) {
      return null;
    }
    const base = expressionChildrenOf(node).find(child => child.name !== 'PropertyName') ?? null;
    if (!base || base.name !== 'VariableName') {
      return null;
    }
    const inner = expressionChildrenOf(subs[0] as SyntaxNode);
    if (inner.length === 0) {
      return null;
    }
    return {
      name: nodeText(ctx.source, base),
      kind: 'subscript',
      keyLiteral: inner.length === 1 ? stringLiteralText(ctx, inner[0] as SyntaxNode) : null,
      hasDefault: false
    };
  }
  if (node.name === 'CallExpression') {
    const callee = expressionChildrenOf(node).find(child => child.name !== 'ArgList') ?? null;
    if (!callee) {
      return null;
    }
    const split = splitMember(ctx, callee);
    if (split.prop !== 'get' || !split.base || split.base.name !== 'VariableName') {
      return null;
    }
    const argList = childByName(node, 'ArgList');
    if (!argList) {
      return null;
    }
    const args = argParts(argList);
    if (args.length > 2) {
      return null;
    }
    return {
      name: nodeText(ctx.source, split.base),
      kind: 'get',
      keyLiteral: args.length > 0 ? stringLiteralText(ctx, args[0] as SyntaxNode) : null,
      hasDefault: args.length === 2
    };
  }
  return null;
}

interface ParamDictShape {
  /** key literal → value type annotation (usage-backed only) */
  fields: Map<string, string>;
  /** union of all field value types (fallback for a non-literal / unknown key) */
  valueUnion: string | null;
}

/** one usage-backed evidence candidate (document order) */
interface DictEvidence {
  key: string;
  node: SyntaxNode;
  line: number;
}

/**
 * Reverse-infer a dict shape for `name` from body usages:
 * - `name.get("k", LITERAL)` → field k := typeof(LITERAL) (the default is usage evidence);
 * - `name["k"] = RHS` → field k := typeof(RHS) (literal or chain-resolvable);
 * - `name.get("k")` / bare reads confirm dict-ness but add no value type.
 * Empty map → no evidence (honest null at the caller).
 */
async function inferParamDictShape(
  ctx: ExprAstContext,
  name: string,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue: DictValueResolver | undefined,
  resolveRuntimeValueType: RuntimeValueTypeResolver | undefined
): Promise<ParamDictShape | null> {
  // pass 1 (sync): collect usage evidence nodes in document order
  const candidates: DictEvidence[] = [];
  walkDescendants(ctx.parsed.root, node => {
    if (node.name === 'CallExpression') {
      const callee = expressionChildrenOf(node).find(child => child.name !== 'ArgList') ?? null;
      if (!callee) {
        return;
      }
      const split = splitMember(ctx, callee);
      if (split.prop !== 'get' || !split.base || split.base.name !== 'VariableName') {
        return;
      }
      if (nodeText(ctx.source, split.base) !== name) {
        return;
      }
      const argList = childByName(node, 'ArgList');
      if (!argList) {
        return;
      }
      const args = argParts(argList);
      if (args.length !== 2) {
        return; // only a `.get(key, default)` default carries value-type evidence
      }
      const keyLiteral = stringLiteralText(ctx, args[0] as SyntaxNode);
      if (keyLiteral !== null) {
        candidates.push({ key: keyLiteral, node: args[1] as SyntaxNode, line: lineOfNode(ctx, node) });
      }
      return;
    }
    if (node.name === 'AssignStatement') {
      const parts = assignmentParts(ctx, node);
      if (!parts || parts.targets.length === 0) {
        return;
      }
      const target = parts.targets[0] as SyntaxNode;
      if (target.name !== 'MemberExpression' || childByName(target, 'PropertyName')) {
        return;
      }
      const base = expressionChildrenOf(target).find(child => child.name !== 'PropertyName') ?? null;
      if (!base || base.name !== 'VariableName' || nodeText(ctx.source, base) !== name) {
        return;
      }
      const subs = childrenByName(target, 'Subscript');
      if (subs.length !== 1) {
        return;
      }
      const inner = expressionChildrenOf(subs[0] as SyntaxNode);
      if (inner.length !== 1) {
        return;
      }
      const keyLiteral = stringLiteralText(ctx, inner[0] as SyntaxNode);
      if (keyLiteral !== null) {
        candidates.push({ key: keyLiteral, node: parts.rhs, line: lineOfNode(ctx, node) });
      }
    }
  });
  // pass 2 (async): resolve each candidate's value type (first evidence per key wins)
  const fields = new Map<string, string>();
  for (const candidate of candidates) {
    if (fields.has(candidate.key)) {
      continue;
    }
    const literal = literalTypeOfNode(ctx, candidate.node);
    const resolved = literal ?? await resolveReturnExprNode(
      ctx, candidate.node, 1, locator, annotate, resolveDictValue, resolveRuntimeValueType
    );
    if (resolved !== null) {
      fields.set(candidate.key, resolved);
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
 * The nearest `name = []` write at or above `beforeLine` (same scope) anchors the
 * scan; every `name.append(expr)` call strictly between the write and the return
 * must resolve (union of the element types). No append → `list[Any]` is NOT
 * fabricated (honest miss, null).
 */
async function resolveListAccumulation(
  ctx: ExprAstContext,
  name: string,
  beforeLine: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue: DictValueResolver | undefined,
  resolveRuntimeValueType: RuntimeValueTypeResolver | undefined
): Promise<string | null> {
  // nearest `name = []` (empty list literal) write at or above beforeLine, same scope
  const queryChain = scopeChain(ctx, offsetOfLine(ctx, beforeLine));
  let initLine = -1;
  walkDescendants(ctx.parsed.root, node => {
    if (node.name !== 'AssignStatement') {
      return;
    }
    const parts = assignmentParts(ctx, node);
    if (!parts || parts.targets.length !== 1) {
      return;
    }
    const target = parts.targets[0] as SyntaxNode;
    if (target.name !== 'VariableName' || nodeText(ctx.source, target) !== name) {
      return;
    }
    if (parts.rhs.name !== 'ArrayExpression' || expressionChildrenOf(parts.rhs).length > 0) {
      return;
    }
    const line = lineOfNode(ctx, node);
    if (line > beforeLine || line <= initLine) {
      return;
    }
    const writeChain = scopeChain(ctx, node.from);
    const visible = writeChain.length <= queryChain.length
      && writeChain.every((key, index) => queryChain[index] === key);
    if (visible) {
      initLine = line;
    }
  });
  if (initLine < 0) {
    return null;
  }
  // every `name.append(expr)` strictly between the init write and the return
  const appends: SyntaxNode[] = [];
  walkDescendants(ctx.parsed.root, node => {
    if (node.name !== 'CallExpression') {
      return;
    }
    const callee = expressionChildrenOf(node).find(child => child.name !== 'ArgList') ?? null;
    if (!callee) {
      return;
    }
    const split = splitMember(ctx, callee);
    if (split.prop !== 'append' || !split.base || split.base.name !== 'VariableName') {
      return;
    }
    if (nodeText(ctx.source, split.base) !== name) {
      return;
    }
    const line = lineOfNode(ctx, node);
    if (line > initLine && line < beforeLine) {
      appends.push(node);
    }
  });
  const elementAnnotations: string[] = [];
  for (const append of appends) {
    const argList = childByName(append, 'ArgList');
    if (!argList) {
      return null;
    }
    const args = argParts(argList);
    if (args.length !== 1) {
      return null; // append takes exactly one argument
    }
    const resolved = await resolveReturnExprNode(
      ctx, args[0] as SyntaxNode, 1, locator, annotate, resolveDictValue, resolveRuntimeValueType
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
    if (ch === '[' || ch === '(' || ch === '{') { depth += 1; continue; }
    if (ch === ']' || ch === ')' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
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
    if (ch === '[' || ch === '(' || ch === '{') { depth += 1; continue; }
    if (ch === ']' || ch === ')' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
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
