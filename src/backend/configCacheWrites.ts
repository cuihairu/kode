import type { SyntaxNode } from '@lezer/common';
import { renderTypedDictClass, type ConfigTypedDict } from './configTypedDict';
import {
  argParts, assignmentParts, childByName, childrenByName, expressionChildrenOf,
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
  /** MODULE-DICT-TYPEDDICT seed: the binding carries a dict-literal record the
   * write sites now enrich (name/kind/keyType stay the literal's identity). */
  seed?: {
    name: string;
    kind: 'table' | 'scalar';
    keyType?: string;
    fields: Set<string>;
    optionalFields: Set<string>;
    nested?: ConfigTypedDict[];
  };
}

function union(types: Set<string>): string {
  if (!types.size || types.has('Any')) { return 'Any'; }
  return types.size === 1 ? [...types][0] : 'Union[' + [...types].sort().join(', ') + ']';
}

// Infer module-owned dictionaries: empty bindings filled by write sites, and —
// with `seedLiterals` (MODULE-DICT-TYPEDDICT-001 enrichment, 2026-12-26) —
// non-empty dict-literal bindings whose later write sites add fields. Keep the
// index key separate from the fixed field names of its values.
export function inferCacheWrites(
  ctx: ExprAstContext,
  file: string,
  tables: Map<string, Table>,
  options: {
    seedLiterals?: boolean;
    previous?: ReadonlyMap<string, Table>;
    foreign?: ReadonlySet<string>;
    incoming?: ReadonlyMap<string, Table[]>;
    parameters?: ReadonlyMap<number, string>;
    returns?: ReadonlyMap<string, string>;
  } = {}
) {
  const text = (n: SyntaxNode) => ctx.source.slice(n.from, n.to);
  const caches = new Map<string, Cache>();
  const edits: { from: number; to: number; value: string }[] = [];
  const classes: string[] = [];
  for (const stmt of childrenByName(ctx.parsed.root, 'AssignStatement')) {
    // `X = {}` and `X = dict()` both declare a module-owned empty dict —
    // MODULE-DICT-TYPEDDICT-001 unlocked this face beyond the config lane, so
    // the constructor form (common in non-config modules) must count too.
    const empty = /^(\w+)\s*=\s*(?:\{\s*\}|dict\(\s*\))$/.exec(text(stmt));
    if (empty) {
      if (tables.has(empty[1])) { continue; }
      caches.set(empty[1], { declaration: stmt, fields: new Map(), keys: new Set(),
        values: new Set(), rows: [], statements: [], unsafe: false });
      continue;
    }
    // non-empty literal: with seedLiterals the binding's literal record is
    // enriched by later write sites instead of being frozen as-is
    if (!options.seedLiterals) { continue; }
    const literal = /^(\w+)\s*=\s*\{/.exec(text(stmt));
    const seedRecord = literal ? tables.get(literal[1])?.record : undefined;
    if (!seedRecord || (seedRecord.kind !== 'table' && seedRecord.kind !== 'scalar')) { continue; }
    caches.set(literal![1], {
      declaration: stmt,
      // NotRequired belongs to the field's presence, not to its value type;
      // strip it before unioning write-site evidence and restore it below.
      fields: new Map(seedRecord.fields.map(f => [
        f.name, new Set([f.type.replace(/^NotRequired\[(.*)\]$/, '$1')])
      ])),
      keys: new Set(), values: new Set(), rows: [], statements: [], unsafe: false,
      seed: {
        name: seedRecord.name,
        kind: seedRecord.kind === 'table' ? 'table' : 'scalar',
        keyType: seedRecord.keyType,
        fields: new Set(seedRecord.fields.map(f => f.name)),
        optionalFields: new Set(seedRecord.fields.filter(f => /^NotRequired\[/.test(f.type)).map(f => f.name)),
        nested: seedRecord.nested
      }
    });
  }
  const outgoing = new Map<string, Table>();
  for (const name of options.foreign ?? []) {
    if (!caches.has(name)) {
      caches.set(name, { declaration: ctx.parsed.root, fields: new Map(), keys: new Set(),
        values: new Set(), rows: [], statements: [], unsafe: false });
    }
  }
  const unresolved: string[] = [];
  if (!caches.size) { return { edits, classes, unresolved, outgoing }; }
  const inputs = new Map([...(options.previous ?? []), ...tables]);

  const field = (cache: Cache, name: string, type: string) => {
    const types = cache.fields.get(name) ?? new Set<string>();
    types.add(type);
    cache.fields.set(name, types);
  };
  const rows = new Map<string, ConfigTypedDict>();
  for (const t of inputs.values()) {
    if (!rows.has(t.row) || t.record.fields.length) { rows.set(t.row, t.record); }
  }
  type Env = Map<string, string>;
  const containers = new Map<string, Table>();
  for (const table of inputs.values()) {
    if (table.record.kind === 'table') {
      containers.set('dict[' + (table.record.keyType ?? 'int') + ', ' + table.row + ']', table);
    }
  }
  function tableOf(name: string, env: Env) {
    if (name.includes('.') && env.has(name.split('.')[0])) { return; }
    return env.has(name) ? containers.get(env.get(name)!) : inputs.get(name);
  }
  const alternatives = new Map<string, string[]>();
  const literals = new Map<string, { node: SyntaxNode; env: Env }>();
  function fieldType(base: string, key: SyntaxNode, env: Env) {
    const record = tableOf(base, env)?.record ?? rows.get(env.get(base) ?? '');
    return record?.fields.find(f => f.name === stringLiteralText(ctx, key))?.type;
  }
  function infer(n: SyntaxNode, env: Env): string {
    const raw = text(n);
    if (n.name === 'CallExpression' && n.firstChild && !env.has(text(n.firstChild))) {
      const result = options.returns?.get(text(n.firstChild));
      if (result) { return result; }
    }
    const source = tableOf(raw, env);
    if (source?.record.kind === 'table') { return 'dict[' + (source.record.keyType ?? 'int') + ', ' + source.row + ']'; }
    if (n.name === 'VariableName') {
      const type = env.get(raw) ?? 'Any';
      return literals.has(type) || alternatives.has(type) ? 'Any' : type;
    }
    if (n.name === 'Number') { return /[.eE]/.test(raw) ? 'float' : 'int'; }
    if (n.name === 'Boolean') { return 'bool'; }
    if (n.name === 'String') { return 'str'; }
    if (n.name === 'None') { return 'None'; }
    if (n.name === 'CallExpression' && /^(int|str|bool|float)\(/.test(raw)) { return raw.split('(')[0]; }
    if (n.name === 'CallExpression' && n.firstChild) {
      const { base, prop } = splitMember(ctx, n.firstChild);
      const args = childByName(n, 'ArgList');
      const values = args ? argParts(args) : [];
      if (base && prop === 'get' && values.length) {
        const table = tableOf(text(base), env);
        const type = table?.record.kind === 'table' ? table.row : fieldType(text(base), values[0], env);
        if (!type) { return 'Any'; }
        const value = type.replace(/^NotRequired\[(.*)\]$/, '$1');
        if (table?.record.kind !== 'table' && type === value) { return value; }
        return values[1] ? union(new Set([value, infer(values[1], env)])) : 'Optional[' + value + ']';
      }
    }
    if (n.name === 'ArrayExpression') {
      return 'list[' + union(new Set(expressionChildrenOf(n).map(v => infer(v, env)))) + ']';
    }
    const sub = childByName(n, 'Subscript');
    if (sub && n.firstChild) {
      const base = text(n.firstChild);
      const table = tableOf(base, env);
      if (table?.record.kind === 'table') { return table.row; }
      const key = expressionChildrenOf(sub)[0];
      return key ? fieldType(base, key, env)?.replace(/^NotRequired\[(.*)\]$/, '$1') ?? 'Any' : 'Any';
    }
    return 'Any';
  }
  function write(cache: Cache, key: SyntaxNode, rhs: SyntaxNode, env: Env) {
    const literal = stringLiteralText(ctx, key);
    if (literal !== null) {
      if (cache.keys.size) { cache.unsafe = true; }
      // a quoted key on a seeded int-keyed table mixes index semantics with
      // field names — honest drop (a str-keyed table enriches fine)
      else if (cache.seed && cache.seed.kind === 'table' && cache.seed.keyType !== 'str') { cache.unsafe = true; }
      field(cache, literal, infer(rhs, env));
      return;
    }
    if (!cache.keys.size && cache.fields.size && cache.seed?.kind !== 'table') { cache.unsafe = true; }
    let keyType = infer(key, env);
    if (keyType === 'Any' && rhs.firstChild) {
      const source = tableOf(text(rhs.firstChild), env);
      const sub = childByName(rhs, 'Subscript');
      const args = sub && expressionChildrenOf(sub);
      if (source?.record.kind === 'table' && args?.length === 1 && text(args[0]) === text(key)) {
        keyType = source.record.keyType ?? 'int';
      }
    }
    // A forward reference to another cache has no evidence on the first
    // round. Do not turn that absence into an explicit Any in a seeded cycle.
    if (rhs.firstChild && childByName(rhs, 'Subscript') && caches.has(text(rhs.firstChild))
        && !inputs.has(text(rhs.firstChild)) && !env.has(text(rhs.firstChild))) { return; }
    cache.keys.add(keyType);
    const id = env.get(text(rhs)) ?? '';
    const variants = alternatives.get(id);
    if (variants) {
      for (const variant of variants) {
        write(cache, key, rhs, new Map(env).set(text(rhs), variant));
      }
      return;
    }
    const local = literals.get(id);
    if (local) { rhs = local.node; env = local.env; }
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
        if (!['(', ',', '*', '**'].includes(p.prevSibling?.name ?? '')) { continue; }
        env.set(text(p), annotation || options.parameters?.get(p.from) || 'Any');
      }
    }
    if (node.name === 'IfStatement') {
      const paths: Env[] = [];
      for (const body of childrenByName(node, 'Body')) {
        const branch = new Map(env);
        visit(body, branch);
        paths.push(branch);
      }
      if (!childByName(node, 'else')) { paths.push(new Map(env)); }
      for (const name of new Set(paths.flatMap(branch => [...branch.keys()]))) {
        const types = new Set(paths.map(branch => branch.get(name) ?? 'Any'));
        if (types.size > 1 && [...types].every(type => literals.has(type))) {
          const id = '#' + node.from + ':' + name;
          alternatives.set(id, [...types]);
          env.set(name, id);
        } else {
          env.set(name, union(new Set([...types].map(type => types.size > 1 && literals.has(type) ? 'Any' : type))));
        }
      }
      return;
    }
    if (node.name === 'ForStatement') {
      env = new Map(env);
      const source = childByName(node, 'in')?.nextSibling;
      const iter = source && /^([\w.]+)\.(items|values|keys)\(\)$/.exec(text(source));
      const table = source && tableOf(iter ? iter[1] : text(source), env);
      const vars = childrenByName(node, 'VariableName').filter(v => source && v.from < source.from);
      if (table && vars.length === (iter?.[2] === 'items' ? 2 : 1)) {
        env.set(text(vars[0]), table.record.keyType ?? 'int');
        if (iter && iter[2] !== 'keys') { env.set(text(vars[vars.length - 1]), table.row); }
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
        } else if (assignment.rhs.name === 'DictionaryExpression') {
          const id = '#' + assignment.rhs.from;
          literals.set(id, { node: assignment.rhs, env: new Map(env) });
          env.set(name, id);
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
            if (!nested.keys.size && nested.fields.size && nested.seed?.kind !== 'table') { nested.unsafe = true; }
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
      if (prop === 'append' && base?.name === 'CallExpression' && base.firstChild) {
        const inner = splitMember(ctx, base.firstChild);
        const owner = inner.base && text(inner.base);
        const group = owner && !env.has(owner) && caches.get(owner);
        const args = childByName(base, 'ArgList');
        const outer = childByName(node, 'ArgList');
        const parts = args ? argParts(args) : [];
        const value = outer && argParts(outer)[0];
        if (group && inner.prop === 'setdefault' && value && parts.length === 2 && /^\[\s*\]$/.test(text(parts[1]))) {
          group.keys.add(infer(parts[0], env));
          group.values.add('list[' + infer(value, env) + ']');
        }
      }
      const cache = base && !env.has(text(base)) && caches.get(text(base));
      if (cache && prop === 'update') {
        if (node.parent?.name === 'ExpressionStatement' && node.parent.parent?.name === 'Script') {
          cache.statements.push(node.parent);
        }
        const args = childByName(node, 'ArgList');
        const dict = args && expressionChildrenOf(args)[0];
        const source = dict && tableOf(text(dict), env);
        if (source?.record.kind === 'table') {
          cache.keys.add(source.record.keyType ?? 'int');
          cache.values.add(source.row);
          return;
        }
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
  for (const [name, writes] of options.incoming ?? []) {
    const cache = caches.get(name);
    if (!cache) { continue; }
    for (const { record, row } of writes) {
      if (record.kind === 'table') {
        cache.keys.add(record.keyType ?? 'Any');
        if (!record.fields.length) { cache.values.add(row); }
        else {
          cache.rows.push(new Set(record.fields.filter(f => !f.type.startsWith('NotRequired[')).map(f => f.name)));
        }
      }
      for (const f of record.fields) { field(cache, f.name, f.type.replace(/^NotRequired\[(.*)\]$/, '$1')); }
    }
  }
  visit(ctx.parsed.root, new Map());
  for (const [sourceVar, c] of caches) {
    if (c.unsafe || (c.fields.size && c.values.size)) {
      unresolved.push(sourceVar + '(conflict)');
      continue;
    }
    if (!c.fields.size && !c.values.size) {
      if (!options.foreign?.has(sourceVar)) { unresolved.push(sourceVar + '(no-write)'); }
      continue;
    }
    const row = c.seed ? c.seed.name : (c.values.size ? union(c.values) : '_KodeCache_' + sourceVar);
    const keyType = c.seed?.keyType ?? union(c.keys);
    const table = c.seed ? c.seed.kind === 'table' : c.keys.size > 0;
    if (table && keyType === 'Any') { unresolved.push(sourceVar + '(unknown-key)'); }
    if (/\bAny\b/.test(row) || [...c.fields.values()].some(types => types.has('Any'))) {
      unresolved.push(sourceVar + '(unknown-value)');
    }
    const record: ConfigTypedDict = {
      file, sourceVar, name: row, line: lineOfNode(ctx, c.declaration),
      kind: table ? 'table' : 'scalar', keyType,
      fields: [...c.fields].map(([name, types]) => {
        const type = union(types);
        if (c.seed) {
          // literal fields keep the literal's own optionality; a write-site
          // field is missing from at least the literal rows → NotRequired
          const bare = type.replace(/^NotRequired\[(.*)\]$/, '$1');
          const optional = !c.seed.fields.has(name) || c.seed.optionalFields.has(name);
          return { name, type: optional ? 'NotRequired[' + bare + ']' : bare };
        }
        return { name, type: !table || c.rows.some(r => !r.has(name)) ? 'NotRequired[' + type + ']' : type };
      }),
      ...(c.seed?.nested ? { nested: c.seed.nested } : {})
    };
    if (c.rows.length > 1) {
      record.fields.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
    }
    if (options.foreign?.has(sourceVar)) {
      outgoing.set(sourceVar, { record, row });
      continue;
    }
    if (!c.values.size || c.seed) { classes.push(...renderTypedDictClass(record), ''); }
    tables.set(sourceVar, { record, row });
    const type = table ? 'dict[' + keyType + ', ' + row + ']' : row;
    edits.push({ from: c.declaration.from, to: c.declaration.to, value: sourceVar + ': ' + type });
    for (const { from, to } of c.statements) { edits.push({ from, to, value: '' }); }
  }
  return { edits, classes, unresolved, outgoing };
}
