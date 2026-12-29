/**
 * Real Python AST layer backed by @lezer/python (Lezer grammar tree), replacing
 * the regex/char-counting pseudo-parser in pythonParser.ts for the type-index
 * work (FDREAL-02/03/04).
 *
 * Why Lezer, not hand-written regex:
 * - `pythonParser.ts` parses classes/methods/fields by masking strings with a
 *   hand-rolled state machine and counting `([{` depth. It cannot survive a
 *   decorator, a `(` inside a multi-line string, a nested class, or a
 *   `def`/`class` keyword inside a triple-quoted docstring.
 * - @lezer/python gives a real incremental parse tree with named nodes
 *   (ClassDefinition, FunctionDefinition, ReturnStatement, CallExpression,
 *   AssignStatement, MemberExpression, ...), correct nesting, and error
 *   tolerance: syntax errors do not throw, they produce a partial tree plus an
 *   error nodes surface (same philosophy as the Rust kode-python ParsedAst).
 *
 * This module is pure logic: no vscode imports, no I/O, bounded immutable tree reuse. It is the
 * AST substrate that real-face extraction (realFaceExtraction.ts) sits on.
 */

import { parser } from '@lezer/python';
import type { SyntaxNode, Tree } from '@lezer/common';

/** A parsed module: the tolerant Lezer tree (never throws on syntax errors). */
export interface ParsedPythonAst {
  source: string;
  tree: Tree;
  /** Shorthand for the root node. */
  root: SyntaxNode;
}

/** Source slice for a node (verbatim text). */
export function nodeText(source: string, node: SyntaxNode): string {
  return source.slice(node.from, node.to);
}

/**
 * Parse Python source into a Lezer tree. Tolerant: syntax errors do not throw;
 * they leave error nodes that consumers may ignore (best-effort symbols, same
 * as the Rust parse_unchecked_source stance).
 */
export function parsePythonAst(source: string): ParsedPythonAst {
  const tree = treeForSource(source);
  return { source, tree, root: tree.topNode };
}

// Only syntax is shared. Paths, bindings and positions remain per document.
// Bound both entry count and total input length, bypassing tiny snippets.
const recentTrees = new Map<string, Tree>();
const maxCachedChars = 512 * 1024;
let cachedChars = 0;

function treeForSource(source: string): Tree {
  if (source.length < 512 || source.length > maxCachedChars) {
    return parser.parse(source);
  }
  const hit = recentTrees.get(source);
  if (hit) {
    recentTrees.delete(source);
    recentTrees.set(source, hit);
    return hit;
  }
  const tree = parser.parse(source);
  while (recentTrees.size >= 8 || cachedChars + source.length > maxCachedChars) {
    const oldest = recentTrees.keys().next().value!;
    recentTrees.delete(oldest);
    cachedChars -= oldest.length;
  }
  recentTrees.set(source, tree);
  cachedChars += source.length;
  return tree;
}

/** Iterate over all descendant nodes of a given name, depth-first. */
export function descendantsNamed(node: SyntaxNode, name: string): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  const walk = (n: SyntaxNode): void => {
    if (n.name === name) {
      out.push(n);
      return; // do not descend into a matched node's internals (avoids self-nesting surprises)
    }
    let child = n.firstChild;
    while (child) {
      walk(child);
      child = child.nextSibling;
    }
  };
  walk(node);
  return out;
}

/** Direct children of a node filtered by name. */
export function childrenNamed(node: SyntaxNode, name: string): SyntaxNode[] {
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

/** First direct child of a node with the given name, or null. */
export function childNamed(node: SyntaxNode, name: string): SyntaxNode | null {
  return childrenNamed(node, name)[0] ?? null;
}

/** A class definition: name + body node + file span. */
export interface AstClass {
  name: string;
  node: SyntaxNode;
  body: SyntaxNode;
  /** 0-based start line (from the source line index). */
  startLine: number;
}

/** A function/method definition: name + body node. */
export interface AstFunction {
  name: string;
  node: SyntaxNode;
  body: SyntaxNode;
  /** 0-based start line. */
  startLine: number;
}

function lineOf(source: string, offset: number): number {
  let line = 0;
  for (let i = 0; i < offset; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

/** 0-based line start offsets (index i = offset of line i) for offset→line conversion. */
export function lineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/** Binary-search the 0-based line containing `offset`. */
export function lineAtOffset(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if ((starts[mid] as number) <= offset) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

/** All top-level (and nested) class definitions in the module. */
export function collectClasses(ast: ParsedPythonAst): AstClass[] {
  const out: AstClass[] = [];
  for (const clsNode of descendantsNamed(ast.root, 'ClassDefinition')) {
    const nameNode = childNamed(clsNode, 'VariableName');
    const body = childNamed(clsNode, 'Body');
    if (!nameNode || !body) {
      continue;
    }
    out.push({
      name: nodeText(ast.source, nameNode),
      node: clsNode,
      body,
      startLine: lineOf(ast.source, clsNode.from)
    });
  }
  return out;
}

/** All method definitions directly inside a class body. */
export function collectMethods(ast: ParsedPythonAst, cls: AstClass): AstFunction[] {
  const out: AstFunction[] = [];
  for (const fnNode of childrenNamed(cls.body, 'FunctionDefinition')) {
    const nameNode = childNamed(fnNode, 'VariableName');
    const body = childNamed(fnNode, 'Body');
    if (!nameNode || !body) {
      continue;
    }
    out.push({
      name: nodeText(ast.source, nameNode),
      node: fnNode,
      body,
      startLine: lineOf(ast.source, fnNode.from)
    });
  }
  return out;
}

/**
 * All `def` names in a file: methods owned by any class (including nested classes) AND
 * module-level functions. This is the AST-backed equivalent of the old
 * `^[ \t]*def[ \t]+NAME[ \t]*\(` contract-method probe, but it only matches a real
 * `FunctionDefinition`, never a def-looking line inside a string/docstring.
 */
export function collectMethodsFromSource(source: string): string[] {
  const ast = parsePythonAst(source);
  const names = new Set<string>();
  for (const fn of descendantsNamed(ast.root, 'FunctionDefinition')) {
    const nameNode = childNamed(fn, 'VariableName');
    if (nameNode) {
      names.add(nodeText(ast.source, nameNode));
    }
  }
  return [...names];
}
