/**
 * AST expression substrate for the type-inference chain (user order 2026-12-11:
 * stop regex-matching statements now that @lezer/python is in the tree).
 *
 * Sits on pythonAst.ts (parse + line utilities) and provides the node-level
 * primitives the inference chain needs: expression children, dotted paths,
 * assignment/for-target extraction, scope-aware nearest-write lookup, call
 * argument groups, and the single-expression parse used by word-shaped entries.
 *
 * Pure logic: no vscode, no IO. Honesty contract: a shape this module does not
 * recognize yields null / an empty result — the caller falls back, never guesses.
 */
import {
  parsePythonAst,
  nodeText,
  lineStarts,
  lineAtOffset,
  type ParsedPythonAst
} from './pythonAst';
import type { SyntaxNode } from '@lezer/common';

/** One shared parse for a chain (document or fragment). */
export interface ExprAstContext {
  source: string;
  parsed: ParsedPythonAst;
  starts: readonly number[];
}

/** keyword / punctuation token names that are never expression children */
const NON_EXPR_TOKENS = new Set<string>([
  'return', 'in', 'if', 'else', 'elif', 'for', 'while', 'and', 'or', 'not', 'is',
  'lambda', 'await', 'async', 'yield', 'from', 'import', 'def', 'class', 'with',
  'as', 'global', 'nonlocal', 'del', 'assert', 'raise', 'pass', 'break', 'continue',
  'try', 'except', 'finally', 'Body',
  '(', ')', '[', ']', '{', '}', ',', ':', '=', '.', ';', '@',
  'ArithOp', 'CompareOp', 'AssignOp', 'UpdateOp'
]);

/** Build a shared parse context over document/fragment lines. */
export function buildExprContext(lines: readonly string[]): ExprAstContext {
  const source = lines.join('\n');
  return { source, parsed: parsePythonAst(source), starts: lineStarts(source) };
}

/**
 * Parse a bare expression fragment (used for word-shaped hover entries).
 * Single top-level statement whose content is one expression; anything else
 * (multiple statements / no expression) → null (honest).
 */
export function parseSingleExpr(text: string): { ctx: ExprAstContext; node: SyntaxNode } | null {
  const ctx = buildExprContext([text]);
  const root = ctx.parsed.root;
  if (root.name !== 'Script') {
    return null;
  }
  let first: SyntaxNode | null = null;
  let count = 0;
  let child = root.firstChild;
  while (child) {
    count += 1;
    if (first === null) {
      first = child;
    }
    child = child.nextSibling;
  }
  if (count !== 1 || first === null) {
    return null;
  }
  const expr = unwrapParens(first);
  if (!expr) {
    return null;
  }
  return { ctx, node: expr };
}

/** Strip whole-expression parens: `(a)` → `a`; `(a, b)` (tuple) stays. */
export function unwrapParens(node: SyntaxNode): SyntaxNode | null {
  let current: SyntaxNode | null = node;
  while (current && current.name === 'ParenthesizedExpression') {
    const inner: SyntaxNode | null = expressionChildrenOf(current)[0] ?? null;
    if (!inner) {
      return current;
    }
    current = inner;
  }
  return current;
}

/** Direct expression children (keywords / punctuation / operators excluded). */
export function expressionChildrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  let child = node.firstChild;
  while (child) {
    if (!NON_EXPR_TOKENS.has(child.name)) {
      out.push(child);
    }
    child = child.nextSibling;
  }
  return out;
}

/** First direct child with the given node name. */
export function childByName(node: SyntaxNode, name: string): SyntaxNode | null {
  let child = node.firstChild;
  while (child) {
    if (child.name === name) {
      return child;
    }
    child = child.nextSibling;
  }
  return null;
}

/** All direct children with the given name. */
export function childrenByName(node: SyntaxNode, name: string): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  let child = node.firstChild;
  while (child) {
    if (child.name === name) {
      out.push(child);
    }
    child = child.nextSibling;
  }
  return out;
}

/** 0-based line of a node's start offset. */
export function lineOfNode(ctx: ExprAstContext, node: SyntaxNode): number {
  return lineAtOffset(ctx.starts, node.from);
}

/** Offset of a 0-based line start (clamped). */
export function offsetOfLine(ctx: ExprAstContext, line: number): number {
  if (line < 0) {
    return 0;
  }
  if (line >= ctx.starts.length) {
    return ctx.source.length;
  }
  return ctx.starts[line] as number;
}

/**
 * Dotted path of a pure name chain: `KBEngine.entities.get` → the path;
 * anything with a subscript / call / non-name leaf → null (the path is then
 * unknowable — never guessed).
 */
export function dottedPath(ctx: ExprAstContext, node: SyntaxNode): string | null {
  if (node.name === 'VariableName') {
    return nodeText(ctx.source, node);
  }
  if (node.name !== 'MemberExpression') {
    return null;
  }
  const prop = childByName(node, 'PropertyName');
  if (!prop) {
    return null; // `a[0]`-shaped member: the subscript breaks the pure path
  }
  const base = expressionChildrenOf(node).find(child => child.name !== 'PropertyName') ?? null;
  if (!base) {
    return null;
  }
  const basePath = dottedPath(ctx, base);
  if (basePath === null) {
    return null;
  }
  return `${basePath}.${nodeText(ctx.source, prop)}`;
}

/** Member split: base expression node + property name (null prop = no `.name` segment). */
export function splitMember(
  ctx: ExprAstContext,
  node: SyntaxNode
): { base: SyntaxNode | null; prop: string | null; hasSubscript: boolean } {
  void ctx;
  if (node.name !== 'MemberExpression') {
    return { base: null, prop: null, hasSubscript: false };
  }
  const prop = childByName(node, 'PropertyName');
  const subs = childrenByName(node, 'Subscript');
  const base = expressionChildrenOf(node).find(child => child.name !== 'PropertyName') ?? null;
  return {
    base,
    prop: prop ? nodeText(ctx.source, prop) : null,
    hasSubscript: subs.length > 0
  };
}

/**
 * Call argument values: each top-level argument of an ArgList reduced to its
 * value node — a positional argument is itself; a keyword argument
 * (`entityType="M"`) yields the node after its `=`; splat markers (`*`/`**`)
 * are skipped (they carry no value of their own). A mis-parse yields whatever
 * the first node is — a later literal check still decides honestly.
 */
const ARG_SKIP_TOKENS = new Set(['(', ')', ',', '*', '**']);

export function argParts(argList: SyntaxNode): SyntaxNode[] {
  const groups: SyntaxNode[][] = [];
  let current: SyntaxNode[] = [];
  let child = argList.firstChild;
  while (child) {
    if (child.name === ',') {
      if (current.length > 0) {
        groups.push(current);
        current = [];
      }
    } else if (!ARG_SKIP_TOKENS.has(child.name)) {
      current.push(child);
    }
    child = child.nextSibling;
  }
  if (current.length > 0) {
    groups.push(current);
  }
  return groups.map(group => {
    const assignIndex = group.findIndex(node => node.name === 'AssignOp');
    if (assignIndex >= 0 && assignIndex + 1 < group.length) {
      return group[assignIndex + 1] as SyntaxNode;
    }
    return group[0] as SyntaxNode;
  });
}

/** A bare single-quoted / double-quoted string literal node → its content, else null. */
export function stringLiteralText(ctx: ExprAstContext, node: SyntaxNode): string | null {
  if (node.name !== 'String') {
    return null;
  }
  const match = /^'([^']*)'$|^"([^"]*)"$/.exec(nodeText(ctx.source, node));
  if (!match) {
    return null;
  }
  return match[1] ?? match[2] ?? '';
}

/** Assignment statement → targets + rhs (plain `=` only; aug-assign / annotated forms handled). */
export function assignmentParts(
  ctx: ExprAstContext,
  node: SyntaxNode
): { targets: SyntaxNode[]; rhs: SyntaxNode } | null {
  if (node.name !== 'AssignStatement') {
    return null;
  }
  const assignOp = childByName(node, 'AssignOp');
  if (!assignOp) {
    return null;
  }
  const targets: SyntaxNode[] = [];
  const rhss: SyntaxNode[] = [];
  let child = node.firstChild;
  let seenOp = false;
  while (child) {
    // Lezer builds a fresh wrapper per iteration: compare tree positions, not references
    if (child.from === assignOp.from && child.to === assignOp.to) {
      seenOp = true;
    } else if (!NON_EXPR_TOKENS.has(child.name)) {
      if (seenOp) {
        rhss.push(child);
      } else {
        targets.push(child);
      }
    }
    child = child.nextSibling;
  }
  if (!seenOp || targets.length === 0 || rhss.length !== 1) {
    return null;
  }
  return { targets, rhs: rhss[0] as SyntaxNode };
}

/**
 * Scope chain for an offset, outermost first (`ClassDefinition@from` /
 * `FunctionDefinition@from`); module scope = `[]`. A write qualifies for a
 * query when its innermost scope is the query's scope OR one of its enclosing
 * scopes (Python's LEGB read order — the old indent-limit scan adopted exactly
 * these writes: same block, or any block above it).
 */
export function scopeChain(ctx: ExprAstContext, offset: number): string[] {
  const chain: string[] = [];
  const walk = (node: SyntaxNode): boolean => {
    if (offset < node.from || offset >= node.to) {
      return false;
    }
    if (node.name === 'FunctionDefinition' || node.name === 'ClassDefinition') {
      chain.push(`${node.name}@${node.from}`);
    }
    let child = node.firstChild;
    while (child) {
      if (walk(child)) {
        return true;
      }
      child = child.nextSibling;
    }
    return true;
  };
  walk(ctx.parsed.root);
  return chain;
}

/** A nearest write hit (assignment rhs or for-iterable node). */
export type NearestWriteAst =
  | { kind: 'assignment'; line: number; rhs: SyntaxNode }
  | { kind: 'for'; line: number; iterable: SyntaxNode };

/**
 * Nearest write to `name` at or above `fromLine` whose scope is the query
 * line's scope or an enclosing one. `matchSelf` selects the target shape: bare
 * `name = ...` vs `self.name = ...` (a bare query never adopts a self write and
 * vice versa). Single-target `for name in ...` counts as a write unless
 * `allowFor` is false (entity-provenance lookups chase assignments only).
 *
 * `classScope` (only meaningful with `matchSelf`) widens the visibility rule
 * from LEGB block containment to same-class containment: `self.<name>` lives
 * on the instance, so a write inside ANY earlier method of the same class is
 * visible to a later method's read (batch 160 user order:
 * `self.leftSwin = createEntity(...).id` in setup() must type
 * `KBEngine.entities.get(self.leftSwin)` in use()). Writes in a different
 * class or at module level stay invisible; a bare-name query never adopts it.
 */
export function findNearestWriteAst(
  ctx: ExprAstContext,
  fromLine: number,
  name: string,
  matchSelf: boolean,
  allowFor = true,
  classScope = false
): NearestWriteAst | null {
  const queryOffset = offsetOfLine(ctx, fromLine);
  const queryChain = scopeChain(ctx, queryOffset);
  // The query's class frame (any FunctionDefinition above it belongs to this
  // class); undefined when the query sits outside a class (honest LEGB only).
  const classKey = classScope && matchSelf
    ? queryChain.find(key => key.startsWith('ClassDefinition@'))
    : undefined;
  let best: NearestWriteAst | null = null;
  const targetPath = matchSelf ? `self.${name}` : name;
  const targetMatches = (target: SyntaxNode): boolean => {
    if (matchSelf) {
      return target.name === 'MemberExpression' && dottedPath(ctx, target) === targetPath;
    }
    return target.name === 'VariableName' && nodeText(ctx.source, target) === name;
  };
  // Python read visibility: the write's scope chain must be a prefix of the
  // query's (same scope or an enclosing one — LEGB read order). With classScope
  // the prefix rule relaxes to same-class containment (self attributes outlive
  // the method that wrote them).
  const visibleFrom = (node: SyntaxNode): boolean => {
    const nodeChain = scopeChain(ctx, node.from);
    if (classKey !== undefined) {
      return nodeChain.includes(classKey) && nodeChain.length <= queryChain.length;
    }
    return nodeChain.length <= queryChain.length
      && nodeChain.every((key, index) => queryChain[index] === key);
  };
  const walk = (node: SyntaxNode): void => {
    const line = lineOfNode(ctx, node);
    if (line <= fromLine && visibleFrom(node)) {
      if (node.name === 'AssignStatement') {
        const parts = assignmentParts(ctx, node);
        if (parts && parts.targets.some(targetMatches)) {
          if (!best || line > best.line) {
            best = { kind: 'assignment', line, rhs: parts.rhs };
          }
        }
      } else if (node.name === 'ForStatement' && allowFor) {
        const inToken = childByName(node, 'in');
        if (inToken) {
          const targets = expressionChildrenOf(node).filter(child => child.from < inToken.from);
          if (targets.length === 1 && targetMatches(targets[0] as SyntaxNode)) {
            const iterable = expressionChildrenOf(node).find(child => child.from > inToken.from && child.name !== 'Body');
            if (iterable && (!best || line > best.line)) {
              best = { kind: 'for', line, iterable };
            }
          }
        }
      }
    }
    let child = node.firstChild;
    while (child) {
      walk(child);
      child = child.nextSibling;
    }
  };
  walk(ctx.parsed.root);
  return best;
}

/** All FunctionDefinition nodes in document order (nested defs included). */
export function findAllFunctions(ctx: ExprAstContext): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  const walk = (node: SyntaxNode): void => {
    if (node.name === 'FunctionDefinition') {
      out.push(node);
    }
    let child = node.firstChild;
    while (child) {
      walk(child);
      child = child.nextSibling;
    }
  };
  walk(ctx.parsed.root);
  return out;
}

/** The function's name (first VariableName child). */
export function functionName(ctx: ExprAstContext, fn: SyntaxNode): string | null {
  const nameNode = childByName(fn, 'VariableName');
  return nameNode ? nodeText(ctx.source, nameNode) : null;
}

/** Class/function scope path for exact body selection (e.g. `Avatar.base`). */
export function functionQualifiedName(ctx: ExprAstContext, fn: SyntaxNode): string | null {
  const names: string[] = [];
  let parent = fn.parent;
  while (parent) {
    if (parent.name === 'ClassDefinition' || parent.name === 'FunctionDefinition') {
      const nameNode = childByName(parent, 'VariableName');
      if (nameNode) { names.push(nodeText(ctx.source, nameNode)); }
    }
    parent = parent.parent;
  }
  const name = functionName(ctx, fn);
  if (!name) { return null; }
  names.reverse();
  names.push(name);
  return names.join('.');
}

/** Depth-first descendants of `root` (descends into matches too). */
export function walkDescendants(root: SyntaxNode, visit: (node: SyntaxNode) => void): void {
  const walk = (node: SyntaxNode): void => {
    visit(node);
    let child = node.firstChild;
    while (child) {
      walk(child);
      child = child.nextSibling;
    }
  };
  let child = root.firstChild;
  while (child) {
    walk(child);
    child = child.nextSibling;
  }
}
