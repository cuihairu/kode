import type { SyntaxNode } from '@lezer/common';
import { renderTypedDictClass, type ConfigTypedDict } from './configTypedDict';
import {
  assignmentParts, childByName, childrenByName, expressionChildrenOf,
  lineOfNode, splitMember, stringLiteralText, type ExprAstContext
} from './typeExpressionAst';

export interface Table {
  record: ConfigTypedDict;
  row: string;
}

interface Cache {
  declaration: SyntaxNode;
  fields: Map<string, Set<string>>;
  keys: Set<string>;
  values: Set<string>;
  rows: Set<string>[];
  statements: SyntaxNode[];
  unsafe: boolean;
}

function union(types: Set<string>): string {
  if (!types.size || types.has('Any')) { return 'Any'; }
  return types.size === 1 ? [...types][0] : 'Union[' + [...types].join(', ') + ']';
}

// Infer only module-owned empty dictionaries. Keep the index key separate
// from the fixed field names of its values.
export function inferCacheWrites(ctx: ExprAstContext, file: string, tables: Map<string, Table>) {
  const text = (n: SyntaxNode) => ctx.source.slice(n.from, n.to);
  const caches = new Map<string, Cache>();
  const edits: { from: number; to: number; value: string }[] = [];
  const classes: string[] = [];
  for (const stmt of childrenByName(ctx.parsed.root, 'AssignStatement')) {
    // `X = {}` and `X = dict()` both declare a module-owned empty dict —
    // MODULE-DICT-TYPEDDICT-001 unlocked this face beyond the config lane, so
    // the constructor form (common in non-config modules) must count too.
    const binding = /^(\w+)\s*=\s*(?:\{\s*\}|dict\(\s*\))$/.exec(text(stmt));
    if (!binding || tables.has(binding[1])) { continue; }
    caches.set(binding[1], { declaration: stmt, fields: new Map(), keys: new Set(),
      values: new Set(), rows: [], statements: [], unsafe: false });
  }
  if (!caches.size) { return { edits, classes }; }

  const field = (cache: Cache, name: string, type: string) => {
    const types = cache.fields.get(name) ?? new Set<string>();
    types.add(type);
    cache.fields.set(name, types);
  };
  const rows = new Map([...tables.values()].map(t => [t.row, t.record]));
  type Env = Map<string, string>;
  function infer(n: SyntaxNode, env: Env): string {
    const raw = text(n);
    if (n.name === 'VariableName') { return env.get(raw) ?? 'Any'; }
    if (n.name === 'Number') { return /[.eE]/.test(raw) ? 'float' : 'int'; }
    if (n.name === 'Boolean') { return 'bool'; }
    if (n.name === 'String') { return 'str'; }
    if (n.name === 'None') { return 'None'; }
    if (n.name === 'CallExpression' && /^(int|str|bool|float)\(/.test(raw)) { return raw.split('(')[0]; }
    if (n.name === 'ArrayExpression') {
      return 'list[' + union(new Set(expressionChildrenOf(n).map(v => infer(v, env)))) + ']';
    }
    const sub = childByName(n, 'Subscript');
    if (sub && n.firstChild) {
      const base = text(n.firstChild);
      const table = tables.get(base);
      if (table?.record.kind === 'table') { return table.row; }
      const key = expressionChildrenOf(sub)[0];
      const record = table?.record ?? rows.get(env.get(base) ?? '');
      return record?.fields.find(f => key && f.name === stringLiteralText(ctx, key))
        ?.type.replace(/^NotRequired\[(.*)\]$/, '$1') ?? 'Any';
    }
    return 'Any';
  }
  function write(cache: Cache, key: SyntaxNode, rhs: SyntaxNode, env: Env) {
    const literal = stringLiteralText(ctx, key);
    if (literal !== null) {
      if (cache.keys.size) { cache.unsafe = true; }
      field(cache, literal, infer(rhs, env));
      return;
    }
    if (!cache.keys.size && cache.fields.size) { cache.unsafe = true; }
    let keyType = infer(key, env);
    if (keyType === 'Any' && rhs.firstChild) {
      const source = tables.get(text(rhs.firstChild));
      const sub = childByName(rhs, 'Subscript');
      const args = sub && expressionChildrenOf(sub);
      if (source?.record.kind === 'table' && args?.length === 1 && text(args[0]) === text(key)) {
        keyType = source.record.keyType ?? 'int';
      }
    }
    cache.keys.add(keyType);
    if (rhs.name !== 'DictionaryExpression') {
      cache.values.add(infer(rhs, env));
      return;
    }
    const names = new Set<string>();
    const parts = expressionChildrenOf(rhs);
    for (let i = 0; i < parts.length; i += 2) {
      const name = stringLiteralText(ctx, parts[i]);
      if (name === null || !parts[i + 1]) { cache.unsafe = true; return; }
      field(cache, name, infer(parts[i + 1], env));
      names.add(name);
    }
    cache.rows.push(names);
  }
  function visit(node: SyntaxNode, env: Env) {
    if (['ClassDefinition', 'LambdaExpression'].includes(node.name)) { return; }
    if (node.name === 'FunctionDefinition') {
      if (node.parent?.name !== 'Script') { return; }
      env = new Map();
      const params = childByName(node, 'ParamList');
      for (const p of params ? childrenByName(params, 'VariableName') : []) {
        const annotation = p.nextSibling?.name === 'TypeDef' ? text(p.nextSibling).slice(1).trim() : '';
        env.set(text(p), /^(int|str|bool|float)$/.test(annotation) ? annotation : 'Any');
      }
    }
    if (node.name === 'ForStatement') {
      env = new Map(env);
      const source = childByName(node, 'in')?.nextSibling;
      const iter = source && /^([\w.]+)\.(items|values)\(\)$/.exec(text(source));
      const table = iter && tables.get(iter[1]);
      const vars = childrenByName(node, 'VariableName');
      if (table && vars.length === (iter[2] === 'items' ? 2 : 1)) {
        env.set(text(vars[0]), table.record.keyType ?? 'int');
        env.set(text(vars[vars.length - 1]), table.row);
      } else {
        for (const v of vars) { env.set(text(v), 'Any'); }
      }
    }
    const assignment = assignmentParts(ctx, node);
    if (assignment?.targets.length === 1) {
      const target = assignment.targets[0];
      const name = text(target);
      if (target.name === 'VariableName') {
        const cache = caches.get(name);
        if (cache && node.parent?.name === 'Script') {
          if (node.from !== cache.declaration.from) { cache.unsafe = true; }
        } else { env.set(name, infer(assignment.rhs, env)); }
      }
      const sub = childByName(target, 'Subscript');
      const base = target.firstChild && text(target.firstChild);
      const cache = base && !env.has(base) && caches.get(base);
      if (cache && sub) {
        if (node.parent?.name === 'Script') { cache.statements.push(node); }
        const keys = expressionChildrenOf(sub);
        if (keys.length === 1) { write(cache, keys[0], assignment.rhs, env); }
        else { cache.unsafe = true; }
      } else if (sub && target.firstChild) {
        // INDEX[id]["price"] = ... and INDEX.setdefault(id, {})["price"] = ...
        const inner = target.firstChild;
        const member = inner.name === 'CallExpression' ? inner.firstChild : inner;
        if (member?.name === 'MemberExpression') {
          const { base: root, prop } = splitMember(ctx, member);
          const nested = root && !env.has(text(root)) && caches.get(text(root));
          const args = prop === 'setdefault' ? childByName(inner, 'ArgList') : childByName(inner, 'Subscript');
          const key = args && expressionChildrenOf(args)[0];
          const nameNode = expressionChildrenOf(sub)[0];
          const name = nameNode && stringLiteralText(ctx, nameNode);
          if (nested && key && name != null) {
            if (!nested.keys.size && nested.fields.size) { nested.unsafe = true; }
            nested.keys.add(infer(key, env));
            if (!nested.rows.length) { nested.rows.push(new Set()); }
            field(nested, name, infer(assignment.rhs, env));
            if (node.parent?.name === 'Script') { nested.statements.push(node); }
          }
        }
      }
    }
    if (node.name === 'CallExpression' && node.firstChild?.name === 'MemberExpression') {
      const { base, prop } = splitMember(ctx, node.firstChild);
      const cache = base && !env.has(text(base)) && caches.get(text(base));
      if (cache && prop === 'update') {
        if (node.parent?.name === 'ExpressionStatement' && node.parent.parent?.name === 'Script') {
          cache.statements.push(node.parent);
        }
        const args = childByName(node, 'ArgList');
        const dict = args && expressionChildrenOf(args)[0];
        if (dict?.name !== 'DictionaryExpression') { cache.unsafe = true; return; }
        const parts = expressionChildrenOf(dict);
        for (let i = 0; i < parts.length; i += 2) {
          if (!parts[i + 1]) { cache.unsafe = true; break; }
          write(cache, parts[i], parts[i + 1], env);
        }
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling) { visit(child, env); }
  }
  visit(ctx.parsed.root, new Map());
  for (const [sourceVar, c] of caches) {
    if (c.unsafe || (!c.fields.size && !c.values.size) || (c.rows.length && c.values.size)) { continue; }
    const row = c.values.size ? union(c.values) : '_KodeCache_' + sourceVar;
    const keyType = union(c.keys);
    const record: ConfigTypedDict = {
      file, sourceVar, name: row, line: lineOfNode(ctx, c.declaration),
      kind: c.keys.size ? 'table' : 'scalar', keyType,
      fields: [...c.fields].map(([name, types]) => {
        const type = union(types);
        return { name, type: !c.keys.size || c.rows.some(r => !r.has(name)) ? 'NotRequired[' + type + ']' : type };
      })
    };
    if (!c.values.size) { classes.push(...renderTypedDictClass(record), ''); }
    tables.set(sourceVar, { record, row });
    const type = c.keys.size ? 'dict[' + keyType + ', ' + row + ']' : row;
    edits.push({ from: c.declaration.from, to: c.declaration.to, value: sourceVar + ': ' + type });
    for (const { from, to } of c.statements) { edits.push({ from, to, value: '' }); }
  }
  return { edits, classes };
}
