import * as vscode from 'vscode';
import * as path from 'path';
import type { SyntaxNode } from '@lezer/common';
import { nodeText, parsePythonAst } from '../backend/pythonAst';
import { PYLANCE_EXTENSION_ID } from '../pythonLanguageServiceStatus';

export const pylanceActive = () => !!vscode.extensions.getExtension(PYLANCE_EXTENSION_ID)?.isActive;

interface Binding {
  name: string;
  declaration: vscode.Location;
  kind: 'method' | 'module';
  references: vscode.Location[];
}

function location(doc: vscode.TextDocument, n: SyntaxNode): vscode.Location {
  return new vscode.Location(doc.uri, new vscode.Range(doc.positionAt(n.from), doc.positionAt(n.to)));
}

function identifier(doc: vscode.TextDocument, pos: vscode.Position) {
  if (doc.lineCount > 12000) return;
  const source = doc.getText();
  if (source.length > 256 * 1024) return;
  const offset = doc.offsetAt(pos);
  const { root } = parsePythonAst(source);
  for (const side of [1, -1] as const) {
    const n = root.resolveInner(offset, side);
    if (n.name === 'VariableName' || n.name === 'PropertyName') return { n, source, root };
  }
}

// Only direct self members of the same class. Inherited, composed and
// receiver-qualified calls remain the responsibility of the engine resolver.
export function localMethod(doc: vscode.TextDocument, pos: vscode.Position, collect: boolean): Binding | undefined {
  const line = doc.lineAt(pos.line).text;
  if (!/\b(?:self\s*\.|def\s+)/.test(line)) return;
  const id = identifier(doc, pos);
  if (!id) return;
  const { n, source } = id;
  const name = nodeText(source, n);
  const isSelf = (node: SyntaxNode) => node.name === 'PropertyName'
    && node.parent?.name === 'MemberExpression'
    && node.parent.firstChild?.name === 'VariableName'
    && nodeText(source, node.parent.firstChild) === 'self';
  if (!isSelf(n) && n.parent?.name !== 'FunctionDefinition') return;
  let fn = n.parent;
  while (fn && fn.name !== 'FunctionDefinition') fn = fn.parent;
  const body = fn?.parent;
  if (isSelf(n) && !/^\(\s*self\b/.test(nodeText(source, fn?.getChild('ParamList') ?? n))) return;
  if (body?.name !== 'Body' || body.parent?.name !== 'ClassDefinition') return;
  const methods = body.getChildren('FunctionDefinition');
  const matches = methods.map(m => m.getChild('VariableName')).filter((x): x is SyntaxNode =>
    !!x && nodeText(source, x) === name);
  if (matches.length !== 1) return;
  const references: vscode.Location[] = [];
  if (collect) for (const method of methods) {
    const block = method.getChild('Body');
    const params = method.getChild('ParamList');
    if (!block || !params || !/^\(\s*self\b/.test(nodeText(source, params))) continue;
    block.cursor().iterate(cursor => {
      if (['FunctionDefinition', 'ClassDefinition', 'LambdaExpression'].includes(cursor.name)) return false;
      if (cursor.name === 'PropertyName' && source.slice(cursor.from, cursor.to) === name && isSelf(cursor.node)) {
        references.push(location(doc, cursor.node));
      }
    });
  }
  return { name, kind: 'method', declaration: location(doc, matches[0]), references };
}

// Deliberately narrow fallback for Python-only symbols. Resolve an unambiguous
// module binding or an explicit sibling import, never workspace-wide word hits.
function moduleSites(doc: vscode.TextDocument, name: string) {
  const source = doc.getText();
  const declarations: SyntaxNode[] = [];
  const imports: { module: string; node: SyntaxNode }[] = [];
  const uses: SyntaxNode[] = [];
  parsePythonAst(source).root.cursor().iterate(c => {
    if (c.name === 'FunctionDefinition' || c.name === 'ClassDefinition') {
      const n = c.node.getChild('VariableName');
      if (c.node.parent?.name === 'Script' && n && nodeText(source, n) === name) declarations.push(n);
      return false;
    }
    if (c.name === 'ImportStatement') {
      const match = /^from\s+(\w+)\s+import\s+(\w+)\s*$/.exec(source.slice(c.from, c.to));
      if (match && match[2] === name && c.node.lastChild) imports.push({ module: match[1], node: c.node.lastChild });
      return false;
    }
    if (c.name === 'VariableName' && source.slice(c.from, c.to) === name) {
      const n = c.node;
      if (n.parent?.name === 'AssignStatement' && n.parent.firstChild?.from === n.from) declarations.push(n);
      else if (n.nextSibling?.name !== 'AssignOp') uses.push(n);
    }
    if (/Comprehension|LambdaExpression/.test(c.name)) return false;
  });
  return { declarations, imports, uses };
}

export function moduleBinding(doc: vscode.TextDocument, pos: vscode.Position,
  token: vscode.CancellationToken): Binding | undefined {
  if (token.isCancellationRequested) return;
  const id = identifier(doc, pos);
  if (!id || id.n.name !== 'VariableName') return;
  const name = nodeText(id.source, id.n);
  const sites = moduleSites(doc, name);
  if (token.isCancellationRequested || sites.declarations.length + sites.imports.length !== 1 ||
    ![...sites.declarations, ...sites.uses, ...sites.imports.map(i => i.node)].some(n => n.from === id.n.from)) return;
  const dir = path.dirname(doc.fileName);
  const siblings = vscode.workspace.textDocuments.filter(d => d !== doc && d.languageId === 'python'
    && d.uri.scheme === 'file' && path.dirname(d.fileName) === dir);
  const owner = sites.imports.length
    ? siblings.find(d => path.basename(d.fileName) === sites.imports[0].module + '.py') : doc;
  if (!owner || owner.getText().length > 256 * 1024) return;
  const origin = owner === doc ? sites : moduleSites(owner, name);
  if (origin.declarations.length !== 1 || origin.imports.length) return;
  const references = origin.uses.map(n => location(owner, n));
  const moduleName = path.basename(owner.fileName, '.py');
  let remaining = 256 * 1024;
  for (const other of [doc, ...siblings.slice(0, 64)]) {
    if (token.isCancellationRequested) return;
    if (other === owner || other.lineCount > 12000) continue;
    const text = other.getText();
    if (text.length > remaining) continue;
    remaining -= text.length;
    if (!text.includes(moduleName)) continue;
    const found = other === doc ? sites : moduleSites(other, name);
    if (found.declarations.length || found.imports.length !== 1 || found.imports[0].module !== moduleName) continue;
    references.push(location(other, found.imports[0].node), ...found.uses.map(n => location(other, n)));
  }
  return { name, kind: 'module', declaration: location(owner, origin.declarations[0]), references };
}
