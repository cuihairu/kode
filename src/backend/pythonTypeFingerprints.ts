import { createHash } from 'crypto';
import type { SyntaxNode } from '@lezer/common';
import { parsePythonAst, nodeText } from './pythonAst';

export interface PythonTypeFingerprints {
  signature: string;
  values: string;
  literals: string;
}

function children(node: SyntaxNode): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  let child = node.firstChild;
  while (child) { result.push(child); child = child.nextSibling; }
  return result;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonical(node: SyntaxNode, source: string, valueSensitive = false): string {
  const raw = nodeText(source, node);
  if (node.name === 'TypeDef' && /\b(?:typing\.)?Literal\s*\[/.test(raw)) {
    return `literal-annotation:${raw.replace(/\s+/g, '')}`;
  }
  if (node.name === 'Number') {
    if (valueSensitive) { return `number:${raw}`; }
    return /[.eE]/.test(raw) ? 'float' : 'int';
  }
  if (node.name === 'String') { return valueSensitive ? `string:${raw}` : 'str'; }
  if (node.name === 'VariableName' && (raw === 'True' || raw === 'False')) { return 'bool'; }
  if (node.name === 'VariableName' && raw === 'None') { return 'None'; }
  const childrenNodes = children(node);
  const childSensitive = valueSensitive || node.name === 'CallExpression' || node.name === 'Subscript';
  if (childrenNodes.length === 0) { return `${node.name}:${raw}`; }
  return `${node.name}(${childrenNodes.map(child => canonical(child, source, childSensitive)).join(',')})`;
}

function descendants(node: SyntaxNode, name: string): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  const visit = (current: SyntaxNode): void => {
    if (current.name === name) { result.push(current); return; }
    for (const child of children(current)) { visit(child); }
  };
  visit(node);
  return result;
}

/** Build distinct type-signature, ordinary-value, and explicit Literal fingerprints for one module. */
export interface ModuleSurface {
  shared: string;
  functions: [string, string][];
}

export function pythonTypeFingerprints(source: string, surface?: ModuleSurface): PythonTypeFingerprints {
  const ast = parsePythonAst(source);
  const signatureParts: string[] = [];
  const literalParts: string[] = [];
  const errors = descendants(ast.root, '⚠');
  if (errors.length) {
    // A malformed tree cannot safely prove a value-only edit; hash all source to fail closed.
    const unsafe = hash(source);
    return { signature: unsafe, values: unsafe, literals: unsafe };
  }

  const interesting = new Set(['FunctionDefinition', 'ClassDefinition', 'AssignStatement', 'ReturnStatement', 'ImportStatement', 'ImportFromStatement']);
  const walk = (node: SyntaxNode): void => {
    if (interesting.has(node.name)) {
      const pieces = children(node);
      if (node.name === 'AssignStatement') {
        const annotation = pieces.find(child => child.name === 'TypeDef');
        const valueIndex = pieces.findIndex(child => child.name === 'AssignOp');
        const value = valueIndex >= 0 ? pieces[valueIndex + 1] : undefined;
        const target = pieces.filter(child => child.name !== 'AssignOp' && child !== annotation && child !== value)
          .map(child => canonical(child, source)).join(',');
        signatureParts.push(annotation
          ? `assign:${target}:${canonical(annotation, source)}`
          : value ? `assign:${target}:${canonical(value, source)}` : `assign:${canonical(node, source)}`);
        if (annotation && /\b(?:typing\.)?Literal\s*\[/.test(nodeText(source, annotation))) {
          literalParts.push(nodeText(source, annotation).replace(/\s+/g, ''));
        }
      } else if (node.name === 'FunctionDefinition' || node.name === 'ClassDefinition') {
        const body = pieces.find(child => child.name === 'Body');
        const header = body ? pieces.filter(child => child !== body) : pieces;
        signatureParts.push(`${node.name}:${header.map(child => canonical(child, source)).join(',')}`);
        for (const annotation of descendants(node, 'TypeDef')) {
          const text = nodeText(source, annotation);
          if (/\b(?:typing\.)?Literal\s*\[/.test(text)) { literalParts.push(text.replace(/\s+/g, '')); }
        }
      } else if (node.name === 'ReturnStatement') {
        signatureParts.push(`return:${pieces.map(child => canonical(child, source)).join(',')}`);
      } else {
        signatureParts.push(`${node.name}:${canonical(node, source)}`);
      }
      // Outer statements own nested definitions; avoid duplicating their bodies here.
      if (node.name === 'FunctionDefinition' || node.name === 'ClassDefinition') {
        for (const child of pieces) { walk(child); }
        return;
      }
    }
    for (const child of children(node)) { walk(child); }
  };
  if (!surface) { walk(ast.root); }
  else {
    // A new top-level function cannot affect existing exports if its name
    // is not referenced elsewhere in this module. All ambiguous/rebound
    // declarations, decorators and classes remain in the shared surface.
    const uses = new Map<string, number>();
    for (const name of source.match(/[A-Za-z_]\w*/g) ?? []) { uses.set(name, (uses.get(name) ?? 0) + 1); }
    const shared: string[] = [];
    for (const node of children(ast.root)) {
      const start = signatureParts.length;
      const literalStart = literalParts.length;
      walk(node);
      const parts = [...signatureParts.slice(start), ...literalParts.slice(literalStart)];
      const name = node.name === 'FunctionDefinition'
        ? /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(nodeText(source, node))?.[1] : undefined;
      if (name && uses.get(name) === 1) { surface.functions.push([name, hash(JSON.stringify(parts))]); }
      else { shared.push(...parts); }
    }
    surface.shared = hash(JSON.stringify(shared));
  }
  const signatures = [...new Set(signatureParts)].sort().join('\n');
  const literals = [...new Set(literalParts)].sort().join('\n');
  return {
    signature: hash(`${signatures}\nLITERAL:${literals}`),
    values: hash(source),
    literals: hash(literals)
  };
}

export function comparePythonTypeFingerprints(
  previous: ReadonlyMap<string, PythonTypeFingerprints>,
  current: ReadonlyMap<string, PythonTypeFingerprints>
): { signatureChanged: string[]; valuesChanged: string[]; literalsChanged: string[] } {
  const files = new Set([...previous.keys(), ...current.keys()]);
  const signatureChanged: string[] = [];
  const valuesChanged: string[] = [];
  const literalsChanged: string[] = [];
  for (const file of files) {
    const before = previous.get(file);
    const after = current.get(file);
    if (before?.signature !== after?.signature) { signatureChanged.push(file); }
    if (before?.values !== after?.values) { valuesChanged.push(file); }
    if (before?.literals !== after?.literals) { literalsChanged.push(file); }
  }
  const sort = (items: string[]): string[] => items.sort((a, b) => a.localeCompare(b));
  return { signatureChanged: sort(signatureChanged), valuesChanged: sort(valuesChanged), literalsChanged: sort(literalsChanged) };
}
