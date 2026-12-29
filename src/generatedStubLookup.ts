import { isGeneratedConfigShadow } from './backend/configShadowOwnership';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getWorkspaceRootForDocument } from './definitionWorkspace';
import { readManagedDirSetting, resolveManagedDirName } from './pythonStubExport';
import { readIndexedStub, generatedInferencesEnabled } from './inferPipeline';
import { generatedStubPath, generatedStubSymbol } from './backend/inferredEnrichment';
import { pythonProcessFromPath } from './backend/pythonProcess';
import type { TypeExpression, TypeFact } from './backend/typeFact';
import type { TypeQueryKey } from './backend/typeQueryKey';
import { pyreflyTypeQueries, pyreflyTypeQueryVersion } from './backend/pyreflyTypeFacts';

interface Candidate {
  key: TypeQueryKey;
  version: number;
  fact: TypeFact;
  params: Array<{ name: string; type: string }>;
  isReturnType: boolean;
}

function topLevelParts(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === '[' || value[index] === '(') { depth += 1; }
    else if (value[index] === ']' || value[index] === ')') { depth -= 1; }
    else if (value[index] === delimiter && depth === 0) {
      parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts.filter(Boolean);
}

function parsePyreflyType(type: string): TypeExpression {
  const value = type.trim().replace(/^['"]|['"]$/g, '');
  if (value === 'None' || value === 'NoneType') { return { kind: 'none' }; }
  if (/^(?:Any|Incomplete|Unknown)$/.test(value)) { return { kind: 'unknown', reason: value }; }
  const union = topLevelParts(value, '|');
  if (union.length > 1) { return { kind: 'union', options: union.map(parsePyreflyType) }; }
  const open = value.indexOf('[');
  if (open > 0 && value.endsWith(']')) {
    const name = value.slice(0, open).trim();
    const args = topLevelParts(value.slice(open + 1, -1), ',').filter(arg => arg !== '...').map(parsePyreflyType);
    if (name === 'Optional' || name === 'typing.Optional') {
      return { kind: 'union', options: [...args, { kind: 'none' }] };
    }
    if (name === 'Union' || name === 'typing.Union') { return { kind: 'union', options: args }; }
    return { kind: 'named', name, ...(args.length ? { args } : {}) };
  }
  return { kind: 'named', name: value };
}

function formatType(type: TypeExpression): string {
  switch (type.kind) {
    case 'named': return type.args?.length ? `${type.name}[${type.args.map(formatType).join(', ')}]` : type.name;
    case 'union': return type.options.map(formatType).join(' | ');
    case 'literal': return type.value === null ? 'None' : JSON.stringify(type.value);
    case 'none': return 'None';
    case 'any': return 'Any';
    case 'conflict': return type.candidates.map(formatType).join(' | ');
    case 'unknown': return 'Unknown';
  }
}

function sourceModule(source: string): { moduleName: string; assetsRoot: string } | null {
  const parts = path.resolve(source).split(/[\\/]/);
  const scriptsIndex = parts.map(part => part.toLowerCase()).lastIndexOf('scripts');
  if (scriptsIndex < 0) { return null; }
  const relative = parts.slice(scriptsIndex + 1).join('.').replace(/\.pyi?$/i, '').replace(/\\/g, '.').replace(/\//g, '.');
  const assetsRoot = parts.slice(0, scriptsIndex).join(path.sep) || path.parse(source).root;
  return { moduleName: relative, assetsRoot };
}

interface StubView { source: string; stub: string; config: boolean }
function candidateFor(document: vscode.TextDocument, word: string, line?: number, view?: StubView): Candidate | null {
  if (document.isDirty || !generatedInferencesEnabled() || !/^[A-Za-z_]\w*$/.test(word)) { return null; }
  const root = getWorkspaceRootForDocument(document);
  if (!root) { return null; }
  const source = document.fileName;
  const process = pythonProcessFromPath(source) ?? 'base';
  const version = pyreflyTypeQueryVersion(root, process);
  if (version === null) { return null; }
  const location = sourceModule(source);
  if (!location) { return null; }
  try {
    const stub = view?.stub ?? readGeneratedStub(document);
    if (stub === null) { return null; }
    const symbol = generatedStubSymbol(view?.source ?? document.getText(), stub, word, line);
    if (!symbol) { return null; }
    const typeText = symbol.returnType ?? symbol.variableType;
    if (!typeText && symbol.params.length === 0) { return null; }
    const fact: TypeFact = {
      type: typeText ? parsePyreflyType(typeText) : { kind: 'unknown', reason: 'Pyrefly did not infer a value type' },
      evidence: [{ source: (view?.config ?? isGeneratedConfigShadow(stub)) ? 'config' : 'pyrefly', uri: document.uri.toString(), line, version, detail: 'generated stub candidate' }]
    };
    return {
      key: {
        workspaceRoot: root,
        assetsRoot: location.assetsRoot,
        process,
        moduleName: location.moduleName,
        qualifiedSymbol: symbol.qualifiedSymbol
      },
      version,
      fact,
      params: symbol.params,
      isReturnType: symbol.returnType !== undefined
    };
  } catch {
    return null;
  }
}

/** Read a current generated stub for the saved document and an active inference generation. */
export function readGeneratedStub(document: vscode.TextDocument): string | null {
  if (document.isDirty || !generatedInferencesEnabled()) { return null; }
  const root = getWorkspaceRootForDocument(document);
  if (!root) { return null; }
  const process = pythonProcessFromPath(document.fileName) ?? 'base';
  const version = pyreflyTypeQueryVersion(root, process);
  if (version === null) { return null; }
  const managedDir = resolveManagedDirName(readManagedDirSetting()).name;
  const stub = generatedStubPath(root, managedDir, document.fileName);
  if (!stub) { return null; }
  const indexed = readIndexedStub(document.fileName, stub, version);
  if (indexed !== undefined) { return indexed; }
  // Standalone callers without an activated workspace have no refresh event.
  try {
    if (fs.statSync(stub).mtimeMs < fs.statSync(document.fileName).mtimeMs) { return null; }
    return fs.readFileSync(stub, 'utf8');
  } catch {
    return null;
  }
}

function publishCandidate(candidate: Candidate): TypeFact | null {
  pyreflyTypeQueries.write(candidate.key, candidate.version, candidate.fact);
  return pyreflyTypeQueries.read(candidate.key, candidate.version);
}

/** Reuse the exact source and signed stub for the entire synchronous viewport query. */
export function queryStubView(document: vscode.TextDocument, source: string, stub: string) {
  const view = { source, stub, config: isGeneratedConfigShadow(stub) };
  return (word: string, line: number) => {
    const candidate = candidateFor(document, word, line, view);
    return candidate ? publishCandidate(candidate) : null;
  };
}

export function queryPyreflyTypeFact(document: vscode.TextDocument, word: string, line?: number): TypeFact | null {
  const candidate = candidateFor(document, word, line);
  return candidate ? publishCandidate(candidate) : null;
}

export function createGeneratedStubHover(
  document: vscode.TextDocument,
  word: string,
  line?: number
): vscode.Hover | null {
  const candidate = candidateFor(document, word, line);
  const fact = candidate ? publishCandidate(candidate) : null;
  if (!candidate || !fact) { return null; }
  const markdown = new vscode.MarkdownString();
  markdown.appendMarkdown(`**${word}**\n\n`);
  if (fact.type.kind !== 'unknown') {
    markdown.appendMarkdown(`**推断类型**: \`${candidate.isReturnType ? '-> ' : ''}${formatType(fact.type)}\`\n\n`);
  }
  if (candidate.params.length) {
    const parameters = candidate.params.map(param => `\`${param.name}: ${param.type}\``).join(', ');
    markdown.appendMarkdown(`**参数**: ${parameters}\n\n`);
  }
  markdown.appendMarkdown('_来自 Pyrefly 生成的类型桩_');
  return new vscode.Hover(markdown);
}
