import { parsePythonAst, nodeText, lineStarts, lineAtOffset } from './pythonAst';
import type { SyntaxNode } from '@lezer/common';

/** JSON-safe Python literal value; dict entries retain key types instead of stringifying IDs. */
export type PythonLiteralValue =
  | { kind: 'int'; value: number }
  | { kind: 'float'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'bool'; value: boolean }
  | { kind: 'none' }
  | { kind: 'list' | 'tuple'; items: PythonLiteralValue[] }
  | { kind: 'dict'; entries: Array<{ key: PythonLiteralValue; value: PythonLiteralValue }> };

export interface PythonGlobalLiteralFact {
  name: string;
  value: PythonLiteralValue | null;
  /** RHS source for later static alias resolution; never evaluated. */
  expression?: string;
  /** 0-based definition position of the assigned name. */
  line: number;
  character: number;
  uri?: string;
  reason?: 'dynamic-expression' | 'unsupported-literal' | 'ambiguous-target';
}

function directChildren(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function parseStringLiteral(text: string): string | null {
  const open = /^([rRuU]*)(?:'''|"""|'|")/.exec(text);
  if (!open) return null;
  const prefix = open[1].toLowerCase();
  if (prefix.includes('b') || prefix.includes('f')) return null;
  const quote = open[0].slice(prefix.length);
  const body = text.slice(open[0].length, -quote.length);
  if (text.slice(-quote.length) !== quote) return null;
  if (prefix.includes('r')) return body;
  let result = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== '\\') { result += ch; continue; }
    const next = body[++i];
    if (next === undefined) return null;
    const simple: Record<string, string> = {
      '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\x0b'
    };
    if (Object.prototype.hasOwnProperty.call(simple, next)) { result += simple[next]; continue; }
    if (next === '\n') continue;
    if (next === '\r' && body[i + 1] === '\n') { i += 1; continue; }
    const width = next === 'x' ? 2 : next === 'u' ? 4 : next === 'U' ? 8 : 0;
    if (width > 0) {
      const digits = body.slice(i + 1, i + 1 + width);
      if (digits.length !== width || !/^[\da-f]+$/i.test(digits)) return null;
      const codePoint = Number.parseInt(digits, 16);
      if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
      result += String.fromCodePoint(codePoint);
      i += width;
      continue;
    }
    if (/[0-7]/.test(next)) {
      let digits = next;
      while (digits.length < 3 && /[0-7]/.test(body[i + 1] ?? '')) digits += body[++i];
      result += String.fromCodePoint(Number.parseInt(digits, 8));
      continue;
    }
    // Python preserves the slash for an unrecognized escape.
    result += `\\${next}`;
  }
  return result;
}

function parseNumber(text: string): PythonLiteralValue | null {
  const normalized = text.replace(/_/g, '');
  if (/^[+-]?\d+$/.test(normalized) || /^0[xX][\da-fA-F]+$/.test(normalized)
    || /^0[oO][0-7]+$/.test(normalized) || /^0[bB][01]+$/.test(normalized)) {
    const value = Number(normalized);
    return Number.isSafeInteger(value) ? { kind: 'int', value } : null;
  }
  if (/^(?:(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?|\d+[eE][+-]?\d+)$/.test(normalized)) {
    const value = Number(normalized);
    return Number.isFinite(value) ? { kind: 'float', value } : null;
  }
  return null;
}

export function parsePythonLiteralValue(source: string, node: SyntaxNode): PythonLiteralValue | null {
  const text = nodeText(source, node);
  if (node.name === 'Number') return parseNumber(text);
  if (node.name === 'String') {
    const value = parseStringLiteral(text);
    return value === null ? null : { kind: 'str', value };
  }
  if (node.name === 'Boolean') return { kind: 'bool', value: text === 'True' };
  if (node.name === 'None') return { kind: 'none' };
  if (node.name === 'UnaryExpression') {
    const children = directChildren(node);
    const operator = children.find(child => child.name === 'ArithOp');
    const operand = children.find(child => child.name !== 'ArithOp');
    if (!operator || !operand || !['-', '+'].includes(nodeText(source, operator))) return null;
    const value = parsePythonLiteralValue(source, operand);
    if (!value || (value.kind !== 'int' && value.kind !== 'float')) return null;
    return { kind: value.kind, value: nodeText(source, operator) === '-' ? -value.value : value.value };
  }
  if (node.name === 'ArrayExpression' || node.name === 'TupleExpression') {
    const items: PythonLiteralValue[] = [];
    for (const child of directChildren(node)) {
      if (['[', ']', '(', ')', ','].includes(child.name)) continue;
      const value = parsePythonLiteralValue(source, child);
      if (!value) return null;
      items.push(value);
    }
    return { kind: node.name === 'ArrayExpression' ? 'list' : 'tuple', items };
  }
  if (node.name === 'DictionaryExpression') {
    const children = directChildren(node).filter(child => !['{', '}', ','].includes(child.name));
    const entries: Array<{ key: PythonLiteralValue; value: PythonLiteralValue }> = [];
    for (let i = 0; i < children.length;) {
      const keyNode = children[i++];
      if (!keyNode || children[i]?.name !== ':') return null;
      i += 1;
      const valueNode = children[i++];
      if (!valueNode) return null;
      const key = parsePythonLiteralValue(source, keyNode);
      const value = parsePythonLiteralValue(source, valueNode);
      if (!key || !value) return null;
      entries.push({ key, value });
    }
    return { kind: 'dict', entries };
  }
  return null;
}

/**
 * Collect direct module-level assignments only. Unsupported/dynamic RHS values are returned as
 * explicit unknown facts; function/class bodies and assignments nested in control flow are not
 * traversed. This is a syntax-only evaluator and never imports or executes the source module.
 */
export function collectPythonGlobalLiteralFacts(source: string, uri?: string): PythonGlobalLiteralFact[] {
  const ast = parsePythonAst(source);
  const starts = lineStarts(source);
  const facts: PythonGlobalLiteralFact[] = [];
  for (const statement of directChildren(ast.root).filter(child =>
    child.name === 'AssignStatement' || child.name === 'UpdateStatement')) {
    const children = directChildren(statement);
    if (statement.name === 'UpdateStatement') {
      const names = children.filter(child => child.name === 'VariableName');
      for (const name of names) {
        const line = lineAtOffset(starts, name.from);
        facts.push({ name: nodeText(source, name), value: null, line,
          character: name.from - (starts[line] ?? 0), uri, reason: 'dynamic-expression' });
      }
      continue;
    }
    const assign = children.find(child => child.name === 'AssignOp');
    if (!assign) continue;
    const assignIndex = children.indexOf(assign);
    const before = children.slice(0, assignIndex);
    const names = before.filter(child => child.name === 'VariableName');
    if (names.length !== 1 || before.some(child => child !== names[0] && child.name !== 'TypeDef')) {
      for (const name of names) {
        const line = lineAtOffset(starts, name.from);
        facts.push({ name: nodeText(source, name), value: null, line,
          character: name.from - (starts[line] ?? 0), uri, reason: 'ambiguous-target' });
      }
      continue;
    }
    const name = names[0];
    const rhs = children[assignIndex + 1];
    const value = nodeText(source, assign) === '=' && rhs ? parsePythonLiteralValue(source, rhs) : null;
    const line = lineAtOffset(starts, name.from);
    facts.push({
      name: nodeText(source, name), value, line, character: name.from - (starts[line] ?? 0), uri,
      ...(rhs ? { expression: nodeText(source, rhs) } : {}),
      ...(value ? {} : { reason: rhs ? 'dynamic-expression' as const : 'unsupported-literal' as const })
    });
  }
  return facts;
}
