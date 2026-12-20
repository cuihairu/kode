import { normalizeRootPath } from './rootPathNormalize';
import { parsePythonAst, nodeText, lineStarts, lineAtOffset } from './pythonAst';
import { parsePythonLiteralValue, type PythonLiteralValue } from './pythonGlobalLiterals';
import type { ConfigSourceInput } from '../configDataMutation';
import type { SyntaxNode } from '@lezer/common';

export type PythonConfigPrimaryKey =
  | { kind: 'int'; value: number }
  | { kind: 'float'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'bool'; value: boolean };

export type PythonConfigPathSegment =
  | { kind: 'field'; value: string | number }
  | { kind: 'index'; value: number };

export interface ConfigValuePosition {
  line: number;
  character: number;
  endLine: number;
  endCharacter: number;
}

export interface PythonConfigValueFact {
  workspaceRoot: string;
  table: string;
  tableName: string;
  primaryKey: PythonConfigPrimaryKey;
  fieldPath: PythonConfigPathSegment[];
  /** null means the value is computed/dynamic and cannot be shown as a static fact. */
  value: PythonLiteralValue | null;
  uri: string;
  /** Location of the field key; null for the whole row at fieldPath=[]. */
  fieldRange: ConfigValuePosition | null;
  /** Location of the row/value expression. */
  valueRange: ConfigValuePosition;
}

export interface PythonConfigValueSnapshot {
  workspaceRoot: string;
  /** `<workspace-relative-file>#<top-level-table-name>` -> typed key -> all field facts. */
  tables: ReadonlyMap<string, ReadonlyMap<string, readonly PythonConfigValueFact[]>>;
  facts: readonly PythonConfigValueFact[];
}

function normalizeRoot(root: string): string {
  // Shared platform-independent normalization: drive-letter roots must fold
  // identically on win32 and POSIX (path.resolve on POSIX resolves them
  // against the cwd), or facts recorded under 'D:/game' could never be
  // matched back by a Windows-shaped root key.
  return normalizeRootPath(root);
}

function children(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function position(source: string, starts: readonly number[], node: SyntaxNode): ConfigValuePosition {
  const line = lineAtOffset(starts, node.from);
  const endLine = lineAtOffset(starts, node.to);
  return {
    line,
    character: node.from - (starts[line] ?? 0),
    endLine,
    endCharacter: node.to - (starts[endLine] ?? 0)
  };
}

function scalarKey(value: PythonLiteralValue | null): PythonConfigPrimaryKey | null {
  if (!value || (value.kind !== 'int' && value.kind !== 'float' && value.kind !== 'str' && value.kind !== 'bool')) {
    return null;
  }
  return value;
}

function typedKeyId(value: PythonLiteralValue): string {
  return JSON.stringify(value);
}

function pathId(pathSegments: readonly PythonConfigPathSegment[]): string {
  return JSON.stringify(pathSegments);
}

function dictionaryPairs(node: SyntaxNode): Array<{ key: SyntaxNode; value: SyntaxNode }> | null {
  const nodes = children(node).filter(child => !['{', '}', ','].includes(child.name));
  const pairs: Array<{ key: SyntaxNode; value: SyntaxNode }> = [];
  for (let i = 0; i < nodes.length;) {
    const key = nodes[i++];
    if (!key || nodes[i]?.name !== ':') return null;
    i += 1;
    const value = nodes[i++];
    if (!value) return null;
    pairs.push({ key, value });
  }
  return pairs;
}

/**
 * Index values from direct module-level Python dictionary tables. The outer mapping key is the
 * typed primary key; nested dict keys/list indexes form the field path. Every value and key keeps
 * UTF-16 source ranges for editor navigation. Files from another root are never merged into this
 * snapshot. The function reads syntax only and does not execute source modules.
 */
export function buildPythonConfigValueSnapshot(
  workspaceRoot: string,
  sources: readonly ConfigSourceInput[]
): PythonConfigValueSnapshot {
  const root = normalizeRoot(workspaceRoot);
  const tables = new Map<string, Map<string, PythonConfigValueFact[]>>();
  const facts: PythonConfigValueFact[] = [];
  const add = (table: string, tableName: string, uri: string, source: string, starts: readonly number[],
    primaryKey: PythonConfigPrimaryKey, fieldPath: PythonConfigPathSegment[], valueNode: SyntaxNode,
    fieldNode: SyntaxNode | null): void => {
    const fact: PythonConfigValueFact = {
      workspaceRoot: root, table, tableName, primaryKey, fieldPath,
      value: parsePythonLiteralValue(source, valueNode), uri,
      fieldRange: fieldNode ? position(source, starts, fieldNode) : null,
      valueRange: position(source, starts, valueNode)
    };
    facts.push(fact);
    const tableFacts = tables.get(table) ?? new Map<string, PythonConfigValueFact[]>();
    const valueKey = `${typedKeyId(primaryKey)}\0${pathId(fieldPath)}`;
    const sameKeyFacts = tableFacts.get(valueKey) ?? [];
    sameKeyFacts.push(fact);
    tableFacts.set(valueKey, sameKeyFacts);
    tables.set(table, tableFacts);
  };
  const walkValue = (table: string, tableName: string, uri: string, source: string, starts: readonly number[],
    primaryKey: PythonConfigPrimaryKey, node: SyntaxNode, fieldPath: PythonConfigPathSegment[],
    fieldNode: SyntaxNode | null): void => {
    add(table, tableName, uri, source, starts, primaryKey, fieldPath, node, fieldNode);
    if (node.name === 'DictionaryExpression') {
      const pairs = dictionaryPairs(node);
      if (!pairs) return;
      for (const pair of pairs) {
        const keyValue = parsePythonLiteralValue(source, pair.key);
        if (!keyValue || (keyValue.kind !== 'str' && keyValue.kind !== 'int' && keyValue.kind !== 'float')) continue;
        const segment: PythonConfigPathSegment = {
          kind: 'field', value: keyValue.kind === 'str' ? keyValue.value : keyValue.value
        };
        walkValue(table, tableName, uri, source, starts, primaryKey, pair.value,
          [...fieldPath, segment], pair.key);
      }
    } else if (node.name === 'ArrayExpression' || node.name === 'TupleExpression') {
      let index = 0;
      for (const child of children(node)) {
        if (['[', ']', '(', ')', ','].includes(child.name)) continue;
        walkValue(table, tableName, uri, source, starts, primaryKey, child,
          [...fieldPath, { kind: 'index', value: index }], null);
        index += 1;
      }
    }
  };

  for (const sourceInput of sources) {
    const source = sourceInput.text;
    const ast = parsePythonAst(source);
    const starts = lineStarts(source);
    const uri = sourceInput.file.replace(/\\/g, '/');
    for (const statement of children(ast.root).filter(child => child.name === 'AssignStatement')) {
      const statementChildren = children(statement);
      const assignment = statementChildren.findIndex(child => child.name === 'AssignOp' && nodeText(source, child) === '=');
      if (assignment < 0) continue;
      const target = statementChildren.slice(0, assignment).find(child => child.name === 'VariableName');
      const rhs = statementChildren[assignment + 1];
      if (!target || !rhs || rhs.name !== 'DictionaryExpression') continue;
      const tableName = nodeText(source, target);
      const table = `${uri}#${tableName}`;
      const pairs = dictionaryPairs(rhs);
      if (!pairs) continue;
      for (const pair of pairs) {
        const key = scalarKey(parsePythonLiteralValue(source, pair.key));
        if (!key) continue;
        walkValue(table, tableName, uri, source, starts, key, pair.value, [], pair.key);
      }
    }
  }
  return { workspaceRoot: root, tables, facts };
}

/** Exact table + typed primary key + field path query; no coercion between numeric/string IDs. */
export function queryPythonConfigValue(
  snapshot: PythonConfigValueSnapshot,
  table: string,
  primaryKey: PythonConfigPrimaryKey,
  fieldPath: readonly PythonConfigPathSegment[]
): PythonConfigValueFact | null {
  const candidates = snapshot.tables.get(table)?.get(`${typedKeyId(primaryKey)}\0${pathId(fieldPath)}`) ?? [];
  return candidates.length === 1 ? candidates[0] : null;
}
