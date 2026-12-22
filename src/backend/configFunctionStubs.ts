import type { SyntaxNode } from '@lezer/common';
import type { ConfigTypedDict } from './configTypedDict';
import { inferCacheWrites, type Table } from './configCacheWrites';
import { inferConfigReturn } from './functionReturnBodyInference';
import { nodeText } from './pythonAst';
import {
  argParts, buildExprContext, childByName, childrenByName, expressionChildrenOf,
  findAllFunctions, functionName, splitMember
} from './typeExpressionAst';

const scalarDefaults: Record<string, string> = { String: 'str', Boolean: 'bool', Number: 'int' };

/** Work on the compact shadow (large table literals have already been replaced).
 * Keep the original parameter layout, including /, *, decorators and annotations. */
export async function annotateConfigFunctions(
  file: string, content: string, records: readonly ConfigTypedDict[]
): Promise<string> {
  if (!/^\s*(?:async\s+)?def\s+/m.test(content) && !/^\w+\s*=\s*\{\s*\}/m.test(content)) { return content; }
  const lines = content.split('\n');
  const ctx = buildExprContext(lines);
  const text = (node: SyntaxNode) => nodeText(content, node);
  const tables = new Map<string, Table>();
  const imports = new Set<string>();
  const folder = file.slice(0, file.lastIndexOf('/') + 1);
  const statements = childrenByName(ctx.parsed.root, 'ImportStatement').map(text);
  for (const record of records) {
    if (record.file === file) {
      tables.set(record.sourceVar, { record, row: record.name });
      continue;
    }
    if (!record.file.startsWith(folder)) { continue; }
    const module = record.file.slice(folder.length).replace(/\.py$/, '');
    if (!/^\w+$/.test(module)) { continue; }
    for (const statement of statements) {
      const namespace = /^from\s+(\.|config|data\.config)\s+import\s+(\w+)(?:\s+as\s+(\w+))?$/.exec(statement);
      if (namespace && namespace[2] === module) {
        const local = namespace[3] ?? module;
        tables.set(local + '.' + record.sourceVar, { record, row: local + '.' + record.name });
      }
      const match = /^from\s+(\.|config\.|data\.config\.)(\w+)\s+import\s+(.+)$/s.exec(statement);
      if (!match || match[2] !== module) { continue; }
      for (const part of match[3].replace(/[()]/g, '').split(',')) {
        const [name, alias] = part.trim().split(/\s+as\s+/);
        if (name !== record.sourceVar && name !== '*') { continue; }
        const row = '_Kode_' + module + '_' + record.name;
        imports.add('from ' + match[1] + module + ' import ' + record.name + ' as ' + row);
        tables.set(alias || record.sourceVar, { record, row });
      }
    }
  }

  const { edits, classes } = inferCacheWrites(ctx, file, tables);
  for (const fn of findAllFunctions(ctx)) {
    const params = childByName(fn, 'ParamList');
    const body = childByName(fn, 'Body');
    const name = functionName(ctx, fn);
    if (!params || !body || !name || !text(body).startsWith(':')) { continue; }
    let outer = fn.parent;
    while (outer && outer.name !== 'FunctionDefinition') { outer = outer.parent; }
    if (outer) { continue; }
    const keys = new Map<string, Set<string>>();
    const hints = new Map<string, string>();
    const span = (node: SyntaxNode) => node.from + ':' + node.to;
    const argumentsByName = new Map<string, SyntaxNode>();
    for (const param of childrenByName(params, 'VariableName')) {
      if (['(', ',', '*', '**'].includes(param.prevSibling?.name ?? '')) {
        argumentsByName.set(text(param), param);
      }
    }
    const hint = (node: SyntaxNode): string | undefined => {
      if (node.name === 'VariableName' && !argumentsByName.has(text(node))) {
        const table = tables.get(text(node));
        if (table?.record.kind === 'scalar') { return table.row; }
        if (table?.record.kind === 'table') { return 'dict[' + (table.record.keyType ?? 'int') + ', ' + table.row + ']'; }
      }
      const call = node.name === 'CallExpression';
      const member = call ? node.firstChild : node;
      if (member?.name !== 'MemberExpression') { return; }
      const { base, prop } = splitMember(ctx, member);
      if (!base || argumentsByName.has(text(base))) { return; }
      let table = tables.get(text(base));
      let indexed = false;
      if (!table && base.name === 'MemberExpression' && childByName(base, 'Subscript') && base.firstChild) {
        const root = text(base.firstChild);
        if (argumentsByName.has(root)) { return; }
        table = tables.get(root);
        indexed = true;
      }
      if (!table) { return; }
      const { record, row } = table;
      const args = childByName(node, 'ArgList');
      const sub = childByName(member, 'Subscript');
      const values = args ? argParts(args) : sub ? expressionChildrenOf(sub) : [];
      if (call && prop === 'values' && record.kind === 'table' && !values.length) {
        return 'ValuesView[' + row + ']';
      }
      if (values.length !== 1 || (call ? prop !== 'get' : !sub)) { return; }
      const key = text(values[0]);
      if (record.kind === 'scalar' || indexed) {
        const fields = record.fields.length ? record.fields :
          [...tables.values()].find(t => t.row === row && t.record.fields.length)?.record.fields;
        const field = fields?.find(f => JSON.stringify(f.name) === key || "'" + f.name + "'" === key);
        return field?.type.replace(/^NotRequired\[(.*)\]$/, call ? 'Optional[$1]' : '$1');
      }
      if (argumentsByName.has(key)) {
        const types = keys.get(key) ?? new Set<string>();
        types.add(record.keyType ?? 'int');
        keys.set(key, types);
      }
      return call ? 'Optional[' + row + ']' : row;
    };
    let generator = false;
    let hasReturn = false;
    const visit = (node: SyntaxNode): void => {
      if (['FunctionDefinition', 'ClassDefinition', 'LambdaExpression'].includes(node.name)) { return; }
      if (node.name.startsWith('Yield')) { generator = true; }
      if (node.name === 'ReturnStatement') { hasReturn = true; }
      const type = hint(node);
      if (type) { hints.set(span(node), type); }
      for (let c = node.firstChild; c; c = c.nextSibling) { visit(c); }
    };
    visit(body);
    if (generator) { continue; }
    for (const [key, param] of argumentsByName) {
      if (param.nextSibling?.name === 'TypeDef' || key === 'self' || key === 'cls') { continue; }
      const defaultNode = param.nextSibling?.name === 'AssignOp' ? param.nextSibling.nextSibling : null;
      const found = keys.get(key);
      let type = found?.size === 1 ? [...found][0] : undefined;
      if (!type && defaultNode) {
        type = defaultNode.name === 'Number' && /[.eE]/.test(text(defaultNode)) ? 'float' : scalarDefaults[defaultNode.name];
      }
      if (type && defaultNode?.name === 'None') { type = 'Optional[' + type + ']'; }
      edits.push({ from: param.to, to: param.to, value: ': ' + (type ?? 'Any') });
    }
    const declared = childByName(fn, 'TypeDef');
    const inferred = declared ? null : await inferConfigReturn(ctx, fn, node => hints.get(span(node)));
    const annotation = declared ? '' : ' -> ' + (inferred?.annotation ?? (hasReturn ? 'Any' : 'None'));
    edits.push({ from: body.from, to: body.from + text(body).trimEnd().length, value: annotation + ': ...' });
  }
  for (const edit of edits.sort((a, b) => b.from - a.from)) {
    content = content.slice(0, edit.from) + edit.value + content.slice(edit.to);
  }
  if (classes.length) {
    content += '\n' + classes.join('\n');
    if (classes.some(line => line.includes('NotRequired['))) { imports.add('from typing_extensions import NotRequired'); }
  }
  const names = ['Any', 'Optional', 'ValuesView', 'Iterator', 'TypedDict', 'Union'].filter(name => new RegExp('\\b' + name + '\\b').test(content));
  if (names.length) { imports.add('from typing import ' + names.join(', ')); }
  return content.trimEnd() + '\n' + [...imports].join('\n') + '\n';
}
