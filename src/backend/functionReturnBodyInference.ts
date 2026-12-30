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
 * ⑤ `return level, exp` (two known int locals) → `tuple[int, int]`;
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
  functionQualifiedName,
  childByName,
  childrenByName,
  expressionChildrenOf,
  splitMember,
  argParts,
  stringLiteralText,
  assignmentParts,
  lineOfNode,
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

export type ImportedCallTypeResolver = (callee: string) => Promise<string | null>;

/** max nesting depth for list-comprehension / tuple element resolution */
const MAX_EXPR_DEPTH = 12;
const activeCalls = new WeakMap<ExprAstContext, Set<number>>();
type ExpressionHint = (node: SyntaxNode) => string | undefined;
const expressionHints = new WeakMap<ExprAstContext, ExpressionHint>();

function alwaysExits(body: SyntaxNode): boolean {
  for (let child = body.firstChild; child; child = child.nextSibling) {
    if (child.name === 'ReturnStatement' || child.name === 'RaiseStatement') {
      return true;
    }
    if (child.name === 'IfStatement' && childByName(child, 'else') && childrenByName(child, 'Body').every(alwaysExits)) {
      return true;
    }
  }
  return false;
}

/** A return statement node paired with its 0-based line (bare return → node null). */
interface ReturnNodeSite {
  line: number;
  node: SyntaxNode | null;
}

/** expression children of a return statement (the `return` keyword excluded). */
function returnExprChildren(node: SyntaxNode): SyntaxNode[] {
  return expressionChildrenOf(node).filter(child => child.name !== 'Comment');
}

/**
 * Collect `return` statements inside the named function's body. The function is
 * located as the first `FunctionDefinition` with that name (document order) and
 * its returns are walked from its Body — nested `def` / `class` bodies are not
 * descended into (scope honesty follows convertedObjMembers.collectReturnSites).
 */
function collectReturnNodes(ctx: ExprAstContext, methodName: string, target?: SyntaxNode): ReturnNodeSite[] {
  const fn = target ?? findAllFunctions(ctx).find(node => functionName(ctx, node) === methodName) ?? null;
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
      if (children.length > 1 || childByName(node, ',')) {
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
 * - tuple `(a, b, ...)` / bare `a, b` → `tuple[type(a), type(b), ...]` (every element must resolve);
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
  resolveRuntimeValueType?: RuntimeValueTypeResolver,
  qualifiedSymbol?: string,
  resolveImportedCall?: ImportedCallTypeResolver
): Promise<DefReturnInferred | null> {
  const ctx = buildExprContext(lines);
  const candidates = findAllFunctions(ctx).filter(node => functionName(ctx, node) === methodName);
  const fn = qualifiedSymbol
    ? candidates.find(node => functionQualifiedName(ctx, node) === qualifiedSymbol)
    : candidates.length === 1 ? candidates[0] : undefined;
  if (!fn) {
    return null;
  }
  return inferParsedReturn(ctx, fn, locator, annotate, resolveDictValue, resolveRuntimeValueType, resolveImportedCall);
}

/** Share a single parsed module while keeping each function's evidence isolated. */
export function inferConfigReturn(
  context: ExprAstContext,
  fn: SyntaxNode,
  hint: ExpressionHint,
  resolveImportedCall?: ImportedCallTypeResolver
) {
  const ctx = { ...context };
  expressionHints.set(ctx, hint);
  return inferParsedReturn(ctx, fn, async () => null, raw => ({ annotation: raw, reason: null }),
    undefined, undefined, resolveImportedCall);
}

/** Index one implementation module for a batch of DEF methods. Never share call evidence. */
export function indexDefMethodBodies(lines: readonly string[]) {
  const module = buildExprContext(lines);
  const methods = new Map<string, SyntaxNode | null>();
  for (const fn of findAllFunctions(module)) {
    const name = functionName(module, fn);
    if (name) { methods.set(name, methods.has(name) ? null : fn); }
  }
  return async (
    name: string, locator: DefPropertyLocator, annotate: AnnotationResolver, dictValue?: DictValueResolver
  ): Promise<DefReturnInferred | null> => {
    const fn = methods.get(name);
    if (!fn) { return null; }
    const ctx = { ...module };
    const sites = collectReturnNodes(ctx, name, fn);
    if (sites.length && sites.every(site => !site.node)) {
      return { annotation: 'None', returnLines: sites.map(site => site.line) };
    }
    return inferParsedReturn(ctx, fn, locator, annotate, dictValue, undefined, undefined, sites);
  };
}

async function inferParsedReturn(
  ctx: ExprAstContext, fn: SyntaxNode, locator: DefPropertyLocator, annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver, resolveRuntimeValueType?: RuntimeValueTypeResolver,
  resolveImportedCall?: ImportedCallTypeResolver,
  sites = collectReturnNodes(ctx, functionName(ctx, fn) ?? '', fn)
): Promise<DefReturnInferred | null> {
  activeCalls.set(ctx, new Set([fn.from]));
  if (sites.length === 0) {
    return null;
  }
  const annotations: string[] = [];
  const returnLines: number[] = [];
  for (const site of sites) {
    const resolved = await resolveReturnSite(
      ctx, site, locator, annotate, resolveDictValue, resolveRuntimeValueType, 0, resolveImportedCall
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
  const body = childByName(fn, 'Body');
  if (body && !alwaysExits(body) && !annotations.includes('None')) {
    annotations.push('None');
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
  resolveRuntimeValueType: RuntimeValueTypeResolver | undefined,
  depth = 0,
  resolveImportedCall?: ImportedCallTypeResolver
): Promise<string | null> {
  const extras = (site as ReturnNodeSite & { extras?: SyntaxNode[] }).extras;
  if (extras) {
    // bare comma form: `return a, b` → every element must resolve
    const parts: string[] = [];
    for (const part of extras) {
      const resolved = await resolveReturnExprNode(
        ctx, part, depth + 1, locator, annotate, resolveDictValue, resolveRuntimeValueType, new Map(), resolveImportedCall
      );
      if (resolved === null) {
        return null;
      }
      parts.push(resolved);
    }
    return 'tuple[' + parts.join(', ') + ']';
  }
  if (!site.node) {
    return 'None'; // bare `return`
  }
  return resolveReturnExprNode(
    ctx, site.node, depth, locator, annotate, resolveDictValue, resolveRuntimeValueType, new Map(), resolveImportedCall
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
  resolveRuntimeValueType: RuntimeValueTypeResolver | undefined,
  bindings: ReadonlyMap<string, string> = new Map(),
  resolveImportedCall?: ImportedCallTypeResolver
): Promise<string | null> {
  const node = unwrapParens(rawNode) ?? rawNode;
  if (node.name === 'None') {
    return 'None';
  }
  if (depth > MAX_EXPR_DEPTH) {
    return null;
  }
  const hint = expressionHints.get(ctx)?.(node);
  if (hint) { return hint; }
  const literal = literalTypeOfNode(ctx, node);
  if (literal) {
    return literal;
  }
  const resolve = (part: SyntaxNode, env = bindings) => resolveReturnExprNode(
    ctx, part, depth + 1, locator, annotate, resolveDictValue, resolveRuntimeValueType, env, resolveImportedCall
  );
  const parts = expressionChildrenOf(node).filter(part => part.name !== 'Comment');
  if (node.name === 'VariableName') {
    const name = nodeText(ctx.source, node);
    if (bindings.has(name)) {
      return bindings.get(name)!;
    }
    const local = await resolveLocalValue(ctx, node, name, resolve);
    if (local) {
      return local;
    }
  }
  if (node.name === 'ConditionalExpression' && parts.length === 3) {
    const yes = await resolve(parts[0]);
    const no = await resolve(parts[2]);
    return yes && no ? unionOf([yes, no]) : null;
  }
  if (['ArrayExpression', 'SetExpression', 'TupleExpression', 'DictionaryExpression'].includes(node.name)) {
    if (childByName(node, '*') || childByName(node, '**')) {
      return null;
    }
    const types: string[] = [];
    for (const part of parts) {
      types.push(await resolve(part) ?? 'Any');
    }
    if (node.name === 'DictionaryExpression') {
      const keys = types.filter((_, i) => i % 2 === 0);
      const values = types.filter((_, i) => i % 2 === 1);
      return 'dict[' + unionOf(keys) + ', ' + unionOf(values) + ']';
    }
    if (node.name === 'TupleExpression') {
      return 'tuple[' + (types.join(', ') || '()') + ']';
    }
    return (node.name === 'SetExpression' ? 'set[' : 'list[') + unionOf(types) + ']';
  }
  if (['ArrayComprehensionExpression', 'SetComprehensionExpression', 'DictionaryComprehensionExpression'].includes(node.name)) {
    const loop = childByName(node, 'for');
    const input = childByName(node, 'in');
    if (!loop || !input || childrenByName(node, 'for').length !== 1) {
      return null;
    }
    const targets = parts.filter(part => part.from > loop.from && part.to <= input.from);
    const iterable = parts.find(part => part.from > input.from);
    if (!iterable || !targets.length || targets.some(target => target.name !== 'VariableName')) {
      return null;
    }
    const env = new Map(bindings);
    const element = peelIterationElement(await resolve(iterable) ?? '') ?? 'Any';
    const tuple = /^(?:tuple|Tuple)\[(.+)\]$/.exec(element);
    const fields = targets.length === 1 ? [element] : tuple ? splitTopLevelCommaList(tuple[1]) : [];
    if (fields.length !== targets.length || fields.includes('...')) { return null; }
    targets.forEach((target, i) => env.set(nodeText(ctx.source, target), fields[i].trim()));
    const output = await resolve(parts[0], env) ?? 'Any';
    if (node.name === 'DictionaryComprehensionExpression') {
      return 'dict[' + output + ', ' + (await resolve(parts[1], env) ?? 'Any') + ']';
    }
    return (node.name === 'SetComprehensionExpression' ? 'set[' : 'list[') + output + ']';
  }
  if (node.name === 'CallExpression' && parts[0]) {
    const callee = nodeText(ctx.source, parts[0]);
    const args = childByName(node, 'ArgList');
    const values = args ? argParts(args) : [];
    const selfCall = /^self\.\w+$/.test(callee);
    if (selfCall || /^\w+$/.test(callee)) {
      const name = selfCall ? callee.slice(5) : callee;
      const owner = enclosing(node, 'ClassDefinition');
      const matches = findAllFunctions(ctx).filter(fn => functionName(ctx, fn) === name
        && !enclosing(fn, 'FunctionDefinition')
        && (selfCall ? owner && enclosing(fn, 'ClassDefinition')?.from === owner.from : !enclosing(fn, 'ClassDefinition')));
      if (matches.length === 1) {
        const fn = matches[0];
        if (childByName(fn, 'async') || fn.from === enclosing(node, 'FunctionDefinition')?.from) {
          return null;
        }
        const declared = childByName(fn, 'TypeDef');
        if (declared) {
          return nodeText(ctx.source, declared).replace(/^->\s*/, '');
        }
        const visiting = activeCalls.get(ctx);
        if (!visiting || visiting.has(fn.from)) {
          return null;
        }
        visiting.add(fn.from);
        try {
          const results: string[] = [];
          let recursionMissed = false;
          for (const site of collectReturnNodes(ctx, name, fn)) {
            const result = await resolveReturnSite(ctx, site, locator, annotate, resolveDictValue, resolveRuntimeValueType, depth + 1, resolveImportedCall);
            if (!result) {
              // body-level recursion missed (no return sites / unresolvable
              // site) — fall through to the injected call resolver, which may
              // still answer from the callee's derived signature
              recursionMissed = true;
              break;
            }
            results.push(result);
          }
          if (!recursionMissed && results.length) {
            const body = childByName(fn, 'Body');
            if (body && !alwaysExits(body)) {
              results.push('None');
            }
            return unionOf(results);
          }
        } finally {
          visiting.delete(fn.from);
        }
      }
      if (matches.length > 1) {
        return null;
      }
    }
    if (['int', 'float', 'str', 'bool', 'bytes'].includes(callee)) {
      return callee;
    }
    if ((callee === 'min' || callee === 'max') && values.length && args &&
        !childByName(args, 'AssignOp') && !childByName(args, '*') && !childByName(args, '**')) {
      const types: string[] = [];
      for (const value of values) {
        const type = await resolve(value);
        if (!type) { return null; }
        types.push(type);
      }
      return types.length === 1 ? peelIterationElement(types[0]) : unionOf(types);
    }
    if (parts[0].name === 'MemberExpression' && !values.length) {
      const { base, prop } = splitMember(ctx, parts[0]);
      if (base && prop && ['items', 'keys', 'values'].includes(prop)) {
        const mapping = /^(?:dict|Dict)\[(.+)\]$/.exec(await resolve(base) ?? '');
        if (mapping) {
          const fields = splitTopLevelCommaList(mapping[1]);
          if (fields.length === 2) {
            if (prop === 'items') { return 'ItemsView[' + mapping[1] + ']'; }
            return prop === 'keys' ? 'KeysView[' + fields[0].trim() + ']' : 'ValuesView[' + fields[1].trim() + ']';
          }
        }
      }
    }
    if (callee === 'len') {
      return 'int';
    }
    if (callee === 'range') {
      return 'range';
    }
    if (callee === 'zip') {
      const elements: string[] = [];
      for (const value of values) {
        elements.push(peelIterationElement(await resolve(value) ?? '') ?? 'Any');
      }
      return 'Iterator[tuple[' + (elements.join(', ') || '()') + ']]';
    }
    if (['list', 'set', 'tuple', 'sorted', 'dict'].includes(callee)) {
      const source = values.length ? await resolve(values[0]) : null;
      if (callee === 'dict') {
        return source?.startsWith('dict[') ? source : 'dict[Any, Any]';
      }
      const element = peelIterationElement(source ?? '') ?? 'Any';
      return (callee === 'sorted' ? 'list' : callee) + '[' + element + (callee === 'tuple' ? ', ...]' : ']');
    }
    if (resolveImportedCall) {
      const imported = await resolveImportedCall(callee);
      if (imported !== null) { return imported; }
    }
  }
  // Membership and identity always produce a bool, even for unknown operands.
  if (node.name === 'BinaryExpression' && (childByName(node, 'in') || childByName(node, 'is'))) {
    return 'bool';
  }
  // binary arithmetic on two resolvable numeric operands
  if (node.name === 'BinaryExpression' && childByName(node, 'ArithOp')) {
    const operands = expressionChildrenOf(node);
    if (operands.length !== 2) {
      return null;
    }
    const left = await resolve(operands[0]);
    const right = await resolve(operands[1]);
    if (left === null || right === null) {
      return null;
    }
    const promoted = promoteNumeric(left, right);
    return promoted && nodeText(ctx.source, childByName(node, 'ArithOp')!) === '/' ? 'float' : promoted;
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

function unionOf(types: string[]): string {
  const atoms = [...new Set(types.flatMap(splitTopLevelPipe))];
  return !atoms.length || atoms.includes('Any') ? 'Any' : atoms.join(' | ');
}

function enclosing(node: SyntaxNode, kind: string): SyntaxNode | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === kind) {
      return parent;
    }
  }
  return null;
}

function nodeByStart(root: SyntaxNode, from: number): SyntaxNode | null {
  let match: SyntaxNode | null = null;
  const visit = (node: SyntaxNode): void => {
    if (node.from === from) { match = node; return; }
    for (let child = node.firstChild; child && !match; child = child.nextSibling) { visit(child); }
  };
  visit(root);
  return match;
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
  if (container === 'range') {
    return 'int';
  }
  if (container === 'str') {
    return 'str';
  }
  const mapping = /^(?:dict|Dict)\[(.+)\]$/.exec(container);
  if (mapping) {
    return splitTopLevelCommaList(mapping[1])[0].trim();
  }
  const tuple = /^(?:tuple|Tuple)\[(.+)\]$/.exec(container);
  if (tuple) {
    return unionOf(splitTopLevelCommaList(tuple[1]).map(t => t.trim()).filter(t => t !== '...' && t !== '()'));
  }
  const arrayMatch = /^(?:FixedArray|list|List|set|Set|Iterator|Iterable|Sequence)\[(.+)\]$/.exec(container);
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
    const text = nodeText(ctx.source, node).replace(/_/g, '');
    if (/^(?:\d+|0x[\da-f]+|0o[0-7]+|0b[01]+)$/i.test(text)) {
      return 'int';
    }
    if (/^(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$/.test(text)) {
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

// Only use writes in this function. Reassignments invalidate earlier mutations.
async function resolveLocalValue(
  ctx: ExprAstContext, use: SyntaxNode, name: string,
  resolve: (part: SyntaxNode) => Promise<string | null>
): Promise<string | null> {
  const fn = enclosing(use, 'FunctionDefinition');
  if (!fn) {
    return null;
  }
  const writes: Array<{ node: SyntaxNode; rhs: SyntaxNode }> = [];
  const mutations: SyntaxNode[] = [];
  walkDescendants(fn, node => {
    if (node.to > use.from || (node.name !== 'AssignStatement' && node.name !== 'CallExpression')
        || enclosing(node, 'FunctionDefinition')?.from !== fn.from || enclosing(node, 'ClassDefinition')?.from !== enclosing(use, 'ClassDefinition')?.from) {
      return;
    }
    if (node.name === 'AssignStatement') {
      const assignment = assignmentParts(ctx, node);
      if (assignment?.targets.some(target => target.name === 'VariableName' && nodeText(ctx.source, target) === name)) {
        writes.push({ node, rhs: assignment.rhs });
        if (!enclosing(node, 'IfStatement')) { mutations.length = 0; }
      }
    } else {
      const callee = node.firstChild;
      if (callee?.name === 'MemberExpression') {
        const member = splitMember(ctx, callee);
        if (member.base && nodeText(ctx.source, member.base) === name) {
          mutations.push(node);
        }
      }
    }
  });
  if (writes.length === 0) {
    const params = childByName(fn, 'ParamList');
    for (const param of params ? childrenByName(params, 'VariableName') : []) {
      if (nodeText(ctx.source, param) === name) {
        return param.nextSibling?.name === 'TypeDef'
          ? nodeText(ctx.source, param.nextSibling).replace(/^:\s*/, '') : null;
      }
    }
    // Module constants can supply the element type of a comprehension.
    // Only consider a single literal assignment, never another function's locals.
    if (/^[A-Z][A-Z0-9_]*$/.test(name)) {
      let literal: SyntaxNode | undefined;
      for (const statement of childrenByName(ctx.parsed.root, 'AssignStatement')) {
        const assignment = assignmentParts(ctx, statement);
        if (!assignment?.targets.some(target => nodeText(ctx.source, target) === name)) { continue; }
        if (literal || assignment.targets.length !== 1 || statement.to > use.from) { return null; }
        literal = assignment.rhs;
      }
      if (literal && (literalTypeOfNode(ctx, literal) ||
          ['DictionaryExpression', 'ArrayExpression', 'TupleExpression', 'SetExpression'].includes(literal.name))) {
        return resolve(literal);
      }
    }
    return null;
  }
  const baseIndex = writes.map((write, index) => ({ write, index }))
    .filter(({ write }) => !enclosing(write.node, 'IfStatement'))
    .slice(-1)[0]?.index ?? -1;
  const baseWrite = baseIndex >= 0 ? writes[baseIndex] : undefined;
  const branchWrites = writes.filter((write, index) => index > baseIndex && enclosing(write.node, 'IfStatement'));
  if (branchWrites.length > 0) {
    const branchTypes: string[] = [];
    if (baseWrite) {
      const baseType = await resolve(baseWrite.rhs);
      if (!baseType) { return null; }
      branchTypes.push(baseType);
    } else {
      // Without a prior value, every branch of the same if/else chain must
      // initialize the local. Otherwise a path reads an unbound variable.
      const groups = new Map<number, Set<number>>();
      for (const write of branchWrites) {
        const branch = enclosing(write.node, 'IfStatement');
        if (!branch) { continue; }
        const bodies = childrenByName(branch, 'Body');
        const bodyIndex = bodies.findIndex(body => write.node.from >= body.from && write.node.to <= body.to);
        if (bodyIndex >= 0) {
          const assignedBodies = groups.get(branch.from) ?? new Set<number>();
          assignedBodies.add(bodyIndex);
          groups.set(branch.from, assignedBodies);
        }
      }
      const complete = [...groups].some(([ifFrom, assigned]) => {
        const branch = nodeByStart(fn, ifFrom);
        const bodies = branch ? childrenByName(branch, 'Body') : [];
        return bodies.length > 1 && assigned.size === bodies.length;
      });
      if (!complete) { return null; }
    }
    for (const write of branchWrites) {
      const branchType = await resolve(write.rhs);
      if (!branchType) { return null; }
      branchTypes.push(branchType);
    }
    return unionOf(branchTypes);
  }
  const rhs = baseWrite?.rhs ?? writes[writes.length - 1].rhs;
  const initial = await resolve(rhs);
  if (!initial || !mutations.length) {
    return initial;
  }
  const list = initial.startsWith('list[');
  const set = initial.startsWith('set[');
  const dict = initial.startsWith('dict[');
  if (!list && !set && !dict) {
    return initial;
  }
  const empty = /^(?:\[\s*\]|\{\s*\}|(?:list|dict|set)\(\s*\))$/.test(nodeText(ctx.source, rhs));
  const elements = empty ? [] : [peelIterationElement(initial) ?? 'Any'];
  const values = empty || !dict ? [] : [splitTopLevelCommaList(initial.slice(5, -1))[1]?.trim() ?? 'Any'];
  for (const mutation of mutations) {
    const method = splitMember(ctx, mutation.firstChild!).prop;
    const args = childByName(mutation, 'ArgList');
    const parts = args ? argParts(args) : [];
    if (!parts.length) {
      continue;
    }
    if ((list && (method === 'append' || method === 'insert')) || (set && method === 'add')) {
      elements.push(await resolve(parts[parts.length - 1]) ?? 'Any');
    } else if ((list && method === 'extend') || ((set || dict) && method === 'update')) {
      for (const part of parts) {
        const other = await resolve(part) ?? '';
        elements.push(peelIterationElement(other) ?? 'Any');
        if (dict) {
          values.push(other.startsWith('dict[') ? splitTopLevelCommaList(other.slice(5, -1))[1]?.trim() ?? 'Any' : 'Any');
        }
      }
    }
  }
  if (dict) {
    return 'dict[' + unionOf(elements) + ', ' + unionOf(values) + ']';
  }
  return (list ? 'list[' : 'set[') + unionOf(elements) + ']';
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
