import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import { PythonClassIndex, pythonImportModuleCandidates } from '../backend/pythonClassIndex';
import { normalizeFileIdentity } from '../backend/pathIdentity';
import { workspaceImportIndex } from '../workspaceImportList';
import { jumpLog } from '../navigationLog';
import type { SyntaxNode } from '@lezer/common';
import { nodeText, parsePythonAst, lineStarts, lineAtOffset } from '../backend/pythonAst';
import { PYLANCE_EXTENSION_ID } from '../pythonLanguageServiceStatus';

export const pylanceActive = () => !!vscode.extensions.getExtension(PYLANCE_EXTENSION_ID)?.isActive;

interface Binding {
  name: string;
  declaration: vscode.Location;
  kind: 'method' | 'module' | 'function';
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
    if (!block || !source.slice(block.from, block.to).includes(name) || !params || !/^\(\s*self\b/.test(nodeText(source, params))) continue;
    block.cursor().iterate(cursor => {
      if (['FunctionDefinition', 'ClassDefinition', 'LambdaExpression'].includes(cursor.name)) return false;
      if (cursor.name === 'PropertyName' && source.slice(cursor.from, cursor.to) === name && isSelf(cursor.node)) {
        references.push(location(doc, cursor.node));
      }
    });
  }
  return { name, kind: 'method', declaration: location(doc, matches[0]), references };
}

interface ImportSite {
  module: string;
  symbol: string;
  alias: string;
  node: SyntaxNode;
  local: SyntaxNode;
}

// Only explicit top-level "from" bindings. Never infer ownership from the
// spelling of a variable alone, or from an arbitrary dotted attribute.
function imports(source: string): ImportSite[] {
  const result: ImportSite[] = [];
  for (const statement of parsePythonAst(source).root.getChildren('ImportStatement')) {
    const marker = statement.getChild('import');
    if (!marker || !statement.getChild('from')) continue;
    const module = source.slice(statement.from + 4, marker.from).replace(/\s/g, '');
    if (!/^\.*\w+(?:\.\w+)*$/.test(module)) continue;
    for (let n = marker.nextSibling; n; n = n.nextSibling) {
      if (n.name !== 'VariableName') continue;
      const local = n.nextSibling?.name === 'as' ? n.nextSibling.nextSibling : n;
      if (!local) break;
      result.push({ module, symbol: nodeText(source, n), alias: nodeText(source, local), node: n, local });
      n = local;
    }
  }
  return result;
}

function moduleSites(source: string, name: string) {
  const declarations: SyntaxNode[] = [];
  const uses: SyntaxNode[] = [];
  const { root } = parsePythonAst(source);
  // A function assignment shadows a module name throughout the function,
  // even before the assignment. Skip ambiguous scopes rather than guess.
  const readFunction = (fn: SyntaxNode) => {
    if (!source.slice(fn.from, fn.to).includes(name)) return;
    const local: SyntaxNode[] = [];
    let shadow = false;
    const params = fn.getChild('ParamList');
    if (params?.getChildren('VariableName').some(p => nodeText(source, p) === name)) return;
    fn.getChild('Body')?.cursor().iterate(c => {
      if (shadow) return false;
      if (/Comprehension|LambdaExpression/.test(c.name)) return false;
      if (c.name === 'FunctionDefinition' || c.name === 'ClassDefinition' || c.name === 'ImportStatement') {
        if (source.slice(c.from, c.to).includes(name)) shadow = true;
        return false;
      }
      if (c.name !== 'VariableName' || source.slice(c.from, c.to) !== name) return;
      const n = c.node;
      if (n.nextSibling?.name === 'AssignOp' && n.parent?.name === 'ArgList') return;
      if (n.nextSibling?.name === 'AssignOp' || n.nextSibling?.name === 'UpdateOp' ||
        n.nextSibling?.name === 'in' || n.prevSibling?.name === 'as') shadow = true;
      else local.push(n);
    });
    if (!shadow) uses.push(...local);
  };
  root.cursor().iterate(c => {
    if (c.name === 'FunctionDefinition' || c.name === 'ClassDefinition') {
      const n = c.node.getChild('VariableName');
      if (c.node.parent?.name === 'Script' && n && nodeText(source, n) === name) declarations.push(n);
      if (c.name === 'FunctionDefinition') readFunction(c.node);
      else for (const method of c.node.getChild('Body')?.getChildren('FunctionDefinition') ?? []) readFunction(method);
      return false;
    }
    if (c.name === 'ImportStatement' || /Comprehension|LambdaExpression/.test(c.name)) return false;
    if (c.name !== 'VariableName' || source.slice(c.from, c.to) !== name) return;
    const n = c.node;
    if (n.parent?.name === 'AssignStatement' && n.parent.firstChild?.from === n.from) declarations.push(n);
    else if (n.nextSibling?.name !== 'AssignOp') uses.push(n);
  });
  return { declarations, uses };
}

function positions(file: string, source: string) {
  const starts = lineStarts(source);
  const pos = (offset: number) => {
    const line = lineAtOffset(starts, offset);
    return new vscode.Position(line, offset - starts[line]);
  };
  const uri = vscode.Uri.file(file);
  return (n: SyntaxNode) => new vscode.Location(uri, new vscode.Range(pos(n.from), pos(n.to)));
}

// Function parameters and plain local assignments. A nested scope is a
// separate binding, including when it spells its parameter the same way.
function functionBinding(doc: vscode.TextDocument, n: SyntaxNode, source: string): Binding | undefined {
  let fn: SyntaxNode | null = n.parent;
  while (fn && fn.name !== 'FunctionDefinition') fn = fn.parent;
  if (!fn || n.parent?.name === 'FunctionDefinition') return;
  const name = nodeText(source, n);
  const params = fn.getChild('ParamList');
  let declaration = params?.getChildren('VariableName').find(p =>
    nodeText(source, p) === name && ['(', ',', '*', '**'].includes(p.prevSibling?.name ?? ''));
  const references: vscode.Location[] = [];
  let matched = declaration?.from === n.from;
  let uncertain = false;
  fn.getChild('Body')?.cursor().iterate(c => {
    if (uncertain || /Comprehension|LambdaExpression/.test(c.name)) return false;
    if (['FunctionDefinition', 'ClassDefinition', 'ImportStatement', 'ScopeStatement'].includes(c.name)) {
      if (c.name === 'ScopeStatement' || c.name === 'ImportStatement') {
        if (source.slice(c.from, c.to).includes(name)) uncertain = true;
      }
      return false;
    }
    if (c.name !== 'VariableName' || source.slice(c.from, c.to) !== name) return;
    const item = c.node;
    if (item.parent?.name === 'ArgList' && item.nextSibling?.name === 'AssignOp') return;
    if (item.from === n.from) matched = true;
    if (!declaration && item.parent?.name === 'AssignStatement' && item.parent.firstChild?.from === item.from) {
      declaration = item;
    } else references.push(location(doc, item));
  });
  if (!matched || !declaration || uncertain) return;
  return { name, kind: 'function', declaration: location(doc, declaration), references };
}

export async function moduleBinding(doc: vscode.TextDocument, pos: vscode.Position,
  token: vscode.CancellationToken, index?: PythonClassIndex, collect = true): Promise<Binding | undefined> {
  if (token.isCancellationRequested) return;
  const id = identifier(doc, pos);
  if (!id || id.n.name !== 'VariableName') return;
  const local = functionBinding(doc, id.n, id.source);
  if (local) return local;
  const word = nodeText(id.source, id.n);
  const links = imports(id.source).filter(i => i.alias === word || i.node.from === id.n.from);
  const link = links[0];
  const sites = moduleSites(id.source, link?.alias ?? word);
  if (links.length + sites.declarations.length !== 1 ||
    ![...sites.declarations, ...sites.uses, ...links.flatMap(i => [i.local, i.node])].some(n => n.from === id.n.from)) return;
  const name = link?.symbol ?? word;
  const key = normalizeFileIdentity;
  const opened = new Map<string, vscode.TextDocument>();
  for (const d of vscode.workspace.textDocuments) {
    if (d.languageId === 'python' && d.uri.scheme === 'file') opened.set(key(d.fileName), d);
  }
  opened.set(key(doc.fileName), doc);
  const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
  const root = folder && key(folder.uri.fsPath).replace(/\/$/, '') + '/';
  const scope = (file: string) => !root || key(file).startsWith(root);
  const shared = root && index ? workspaceImportIndex() : undefined;
  const lookup = (candidate: string) => opened.get(key(candidate))?.fileName
    ?? index?.importIndex.file(candidate) ?? shared?.file(candidate);
  let owner = doc.fileName;
  if (link) {
    // During incremental discovery a lower-priority module may already be
    // indexed while a closer module is missing. Probe in import order.
    let target: string | undefined;
    for (const candidate of pythonImportModuleCandidates(doc.fileName, link.module)) {
      if (!scope(candidate)) continue;
      target = lookup(candidate);
      if (target) break;
      if (token.isCancellationRequested) return;
      if (root && index && index.scanCompletedGeneration !== index.scanGeneration && !pylanceActive()) {
        try {
          if ((await fs.stat(candidate)).isFile() && scope(await fs.realpath(candidate))) {
            target = candidate;
            break;
          }
        } catch { /* A missing module is normal during import resolution. */ }
      }
    }
    if (!target) return;
    owner = target;
  }
  const resolve = (file: string, module: string) => {
    if (file === doc.fileName && link?.module === module) return owner;
    for (const candidate of pythonImportModuleCandidates(file, module)) {
      if (!scope(candidate)) continue;
      const hit = lookup(candidate);
      if (hit) return hit;
    }
    return undefined;
  };
  let remaining = 1024 * 1024;
  const read = async (file: string) => {
    if (token.isCancellationRequested) return;
    const live = opened.get(key(file));
    if (live) return live.getText();
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > Math.min(remaining, 256 * 1024) || token.isCancellationRequested) return;
      remaining -= stat.size;
      return await fs.readFile(file, 'utf8');
    } catch { return; } // Deleted between watcher delivery and navigation.
  };
  const source = link ? await read(owner) : id.source;
  if (!source || token.isCancellationRequested) return;
  const origin = link ? moduleSites(source, name) : sites;
  if (origin.declarations.length !== 1) return;
  const locate = positions(owner, source);
  const references = collect ? origin.uses.map(locate) : [];
  const binding: Binding = { name, kind: 'module', declaration: locate(origin.declarations[0]), references };
  if (!collect) return binding;
  const visited = new Set([key(owner)]);
  const candidates = function* () {
    yield doc.fileName;
    yield* index?.importIndex.importers(name) ?? [];
    yield* shared?.importers(name) ?? [];
    for (const d of opened.values()) yield d.fileName;
  };
  let bytes = 1024 * 1024;
  for (const file of candidates()) {
    if (token.isCancellationRequested) return;
    if (!scope(file) || visited.has(key(file))) continue;
    visited.add(key(file));
    if (visited.size > 128 || bytes <= 0) {
      jumpLog('info', () => 'references partial: candidate limit reached');
      break;
    }
    if (!opened.has(key(file))) {
      const parsed = index?.fileCache.get(file)?.parsed;
      if (parsed && ![...parsed.imports?.values() ?? []].some(i => i.symbol === name &&
        key(resolve(file, i.module) ?? '') === key(owner))) continue;
    }
    const text = await read(file);
    if (!text || text.length > 256 * 1024 || !text.includes(name)) continue;
    bytes -= text.length;
    const here = positions(file, text);
    for (const i of imports(text)) {
      if (i.symbol !== name || key(resolve(file, i.module) ?? '') !== key(owner)) continue;
      const found = moduleSites(text, i.alias);
      if (found.declarations.length) continue;
      references.push(here(i.node), ...found.uses.map(here));
    }
    if (visited.size % 8 === 0) await new Promise<void>(r => setImmediate(r));
  }
  return token.isCancellationRequested ? undefined : binding;
}
