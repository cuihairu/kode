import { createHash } from 'node:crypto';
import type { SyntaxNode } from '@lezer/common';
import { TypeDependencyGraph } from './typeDependencyGraph';
import type { TypeQueryKey } from './typeQueryKey';
import type { ConfigTypedDict } from './configTypedDict';
import type { Table } from './configCacheWrites';
import { inferConfigShadowAnnotations, type ConfigShadowAnnotations } from './configFunctionStubs';
import { assignmentParts, buildExprContext, childrenByName, functionName, type ExprAstContext } from './typeExpressionAst';

type Link = { file: string; module: string; local: string; remote: string };
type Unit = {
  file: string;
  sourceHash: string;
  schemaHash: string;
  shape: string;
  references: Map<string, Set<string>>;
  ctx: ExprAstContext;
  links: Link[];
  symbols: Set<string>;
  caches: Set<string>;
  imports: Set<string>;
};
export interface ConfigFlowOptions {
  cancelled?: () => boolean;
  timeoutMs?: number;
  maxRounds?: number;
}
export interface ConfigFlowSnapshot {
  annotations: Map<string, ConfigShadowAnnotations>;
  graph: TypeDependencyGraph;
  units: Map<string, Unit>;
  rounds: number;
  recomputed: Set<string>;
  issues: string[];
}
export function configKey(root: string, file: string, name: string): TypeQueryKey {
  return { workspaceRoot: root, assetsRoot: file.slice(0, file.lastIndexOf('/') + 1),
    process: 'base', moduleName: file, qualifiedSymbol: name };
}

function inspect(file: string, source: string, sourceHash: string): Unit {
  const ctx = buildExprContext(source.split('\n'));
  const text = (n: SyntaxNode) => source.slice(n.from, n.to);
  const folder = file.slice(0, file.lastIndexOf('/') + 1);
  const symbols = new Set<string>();
  const caches = new Set<string>();
  // Preserve field names, literal annotations and selectors. Numeric data
  // values in dicts can change without changing any cache or signature.
  const shape = createHash('sha256');
  let offset = 0;
  const references = new Map<string, Set<string>>();
  const links: Link[] = [];
  const imports = new Set<string>();
  function link(module: string, local: string, remote = '') {
    const name = module.split('.').pop()!;
    const target = folder + name + '.py';
    links.push({ file: target, module, local, remote });
    imports.add(target);
  }
  for (const stmt of childrenByName(ctx.parsed.root, 'ImportStatement')) {
    const code = text(stmt);
    const direct = /^import\s+((?:data\.)?config\.\w+)(?:\s+as\s+(\w+))?$/.exec(code);
    if (direct) { link(direct[1], direct[2] ?? direct[1]); continue; }
    const from = /^from\s+(\.|(?:data\.)?config\.?)(\w*)\s+import\s+(.+)$/s.exec(code);
    if (!from || (from[2] && !from[1].endsWith('.'))) { continue; }
    for (const part of from[3].replace(/[()]/g, '').split(',')) {
      const [name, alias] = part.trim().split(/\s+as\s+/);
      if (!name) { continue; }
      if (from[2]) { link(from[1] + from[2], alias ?? name, name); }
      else { link((from[1] === '.' ? '.' : from[1] + '.') + name, alias ?? name); }
    }
  }
  for (const stmt of childrenByName(ctx.parsed.root, 'AssignStatement')) {
    const target = assignmentParts(ctx, stmt)?.targets[0];
    if (target?.name === 'VariableName') {
      symbols.add(text(target));
      if (/^\w+\s*=\s*(?:\{\s*\}|dict\(\s*\))$/.test(text(stmt))) { caches.add(text(target)); }
    }
  }
  for (const fn of childrenByName(ctx.parsed.root, 'FunctionDefinition')) {
    const name = functionName(ctx, fn);
    if (name) { symbols.add(name); }
  }
  function collect(node: SyntaxNode, owner?: string) {
    if (node.name === 'Number' && node.parent?.name === 'DictionaryExpression' && node.prevSibling?.name === ':') {
      shape.update(source.slice(offset, node.from)).update(/[.eE]/.test(text(node)) ? '<float>' : '<int>');
      offset = node.to;
    }
    if (node.name === 'FunctionDefinition') { owner = functionName(ctx, node) ?? undefined; }
    const assignment = assignmentParts(ctx, node);
    if (assignment?.targets[0]?.name === 'MemberExpression') {
      const name = text(assignment.targets[0]).split('[')[0];
      if (caches.has(name)) { owner = name; }
    }
    if (owner && node.firstChild && (node.name === 'CallExpression' ||
        node.name === 'MemberExpression')) {
      const dep = text(node.firstChild);
      if (symbols.has(dep)) {
        const deps = references.get(owner) ?? new Set<string>();
        deps.add(dep);
        references.set(owner, deps);
      }
    }
    if (assignment) {
      collect(assignment.rhs, owner);
      return;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) { collect(child, owner); }
  }
  collect(ctx.parsed.root);
  shape.update(source.slice(offset));
  return { file, ctx, sourceHash, schemaHash: '', shape: shape.digest('hex'), references, links, imports, symbols, caches };
}

// Rebuild edges from the current AST so removed writes and imports have no
// residual reverse edges. Symbol keys include the exact module and root.
function connect(root: string, unit: Unit, graph: TypeDependencyGraph) {
  const { ctx, file, symbols, links } = unit;
  const key = (name: string) => configKey(root, file, name);
  const text = (n: SyntaxNode) => ctx.source.slice(n.from, n.to);
  function resolve(name: string) {
    if (symbols.has(name)) { return key(name); }
    for (const link of links) {
      if (link.remote && link.local === name) { return configKey(root, link.file, link.remote); }
      if (!link.remote && name.startsWith(link.local + '.')) {
        return configKey(root, link.file, name.slice(link.local.length + 1).split('.')[0]);
      }
    }
    return undefined;
  }
  function walk(n: SyntaxNode, owner: TypeQueryKey) {
    if (n.name === 'ClassDefinition' || n.name === 'LambdaExpression') { return; }
    if (n.name === 'FunctionDefinition') {
      if (n.parent?.name !== 'Script') { return; }
      owner = key(functionName(ctx, n) ?? '<module>');
    }
    if (n.name === 'VariableName' || n.name === 'MemberExpression') {
      const dep = resolve(text(n));
      if (dep && (owner.qualifiedSymbol !== dep.qualifiedSymbol || owner.moduleName !== dep.moduleName)) {
        graph.record(owner, dep);
      }
    }
    const target = assignmentParts(ctx, n)?.targets[0];
    if (target?.name === 'MemberExpression') {
      const cache = resolve(text(target).split('[')[0].split('.setdefault')[0]);
      if (cache) { graph.record(cache, owner); }
    }
    if (n.name === 'CallExpression' && n.firstChild) {
      const name = text(n.firstChild).replace(/\.(update|setdefault)$/, '');
      const callee = resolve(name);
      if (callee) { graph.record(callee, owner); graph.record(owner, callee); }
    }
    for (let child = n.firstChild; child; child = child.nextSibling) { walk(child, owner); }
  }
  walk(ctx.parsed.root, key('<module>'));
}

function symbolTypes(result?: ConfigShadowAnnotations) {
  const types = new Map<string, string>();
  for (const [name, sig] of result?.signatures ?? []) { types.set(name, JSON.stringify(sig)); }
  for (const [name, table] of result?.derived ?? []) { types.set(name, JSON.stringify(table)); }
  for (const [name, args] of result?.calls ?? []) { types.set('@' + name, JSON.stringify(args)); }
  for (const [name, table] of result?.outgoing ?? []) { types.set('@write:' + name, JSON.stringify(table)); }
  return types;
}

function importedEvidence(unit: Unit, units: Map<string, Unit>, state: Map<string, ConfigShadowAnnotations>) {
  const foreign = new Set<string>();
  const incoming = new Map<string, Table[]>();
  const imported = new Map<string, Table>();
  const returns = new Map<string, string>();
  const expectedArgs = new Map<string, string[]>();
  const imports = new Set<string>();
  const externalArgs = new Map<string, string[][]>();
  // Qualified row references must be valid in the consumer's namespace.
  // Rebind a module alias to a private row import instead of copying a
  // possibly conflicting namespace from the producer.
  function qualify(type: string, producer?: Unit): string {
    return type.replace(/\b([\w.]+)\.(\w+)\b/g, (raw, base, row) => {
      const mod = producer?.links.find(link => !link.remote && link.local === base)?.module;
      if (!mod) { return raw; }
      const alias = '_Kode_' + mod.split('.').pop() + '_' + row;
      imports.add('from ' + mod + ' import ' + row + ' as ' + alias);
      return alias;
    });
  }
  for (const link of unit.links) {
    const remote = state.get(link.file);
    const local = (name: string) => link.remote ? (link.remote === name ? link.local : '') : link.local + '.' + name;
    for (const name of units.get(link.file)?.caches ?? []) {
      const alias = local(name);
      if (alias && !unit.symbols.has(alias) && !unit.symbols.has(link.local)) { foreign.add(alias); }
    }
    const translate = (type: string) => qualify(type.replace(/\b_Kode\w+\b/g, name => {
      const source = remote?.imports.find(line => line.endsWith(' as ' + name));
      if (source) { imports.add(source); }
      else { imports.add('from ' + link.module + ' import ' + name + ' as ' + name); }
      return name;
    }), units.get(link.file));
    for (const [name, table] of remote?.derived ?? []) {
      const alias = local(name);
      if (alias && !unit.symbols.has(alias)) { imported.set(alias, { ...table, row: translate(table.row) }); }
    }
    for (const [name, sig] of remote?.signatures ?? []) {
      const alias = local(name);
      if (alias && !unit.symbols.has(alias)) {
        returns.set(alias, translate(sig.ret ?? 'Any'));
        expectedArgs.set(alias, sig.params.map(([, type]) => translate(type)));
      }
    }
  }
  for (const caller of units.values()) {
    for (const link of caller.links) {
      if (link.file !== unit.file) { continue; }
      const result = state.get(caller.file);
      for (const [name, write] of result?.outgoing ?? []) {
        const target = link.remote ? (link.local === name ? link.remote : '')
          : name.startsWith(link.local + '.') ? name.slice(link.local.length + 1) : '';
        if (!unit.caches.has(target)) { continue; }
        const writes = incoming.get(target) ?? [];
        writes.push({ row: qualify(write.row, caller), record: { ...write.record,
          fields: write.record.fields.map(field => ({ ...field, type: qualify(field.type, caller) }))
        } });
        incoming.set(target, writes);
        for (const imp of result?.imports ?? []) {
          const alias = imp.split(' as ')[1];
          if (alias && (write.row.includes(alias) || write.record.fields.some(field => field.type.includes(alias)))) {
            imports.add(imp);
          }
        }
      }
      for (const [name, sites] of result?.calls ?? []) {
        const target = link.remote ? (link.local === name ? link.remote : '')
          : name.startsWith(link.local + '.') ? name.slice(link.local.length + 1) : '';
        if (!target || !unit.symbols.has(target)) { continue; }
        const args = externalArgs.get(target) ?? [];
        for (const site of sites) {
          args.push(site.map(type => {
            const translated = qualify(type, caller);
            if (translated !== type) { return translated; }
            const source = result?.imports.find(line => line.endsWith(' as ' + type));
            if (source) { imports.add(source); }
            return source || /^(?:int|bool|float|str|None)$/.test(type) ? type : 'Any';
          }));
        }
        externalArgs.set(target, args);
      }
    }
  }
  return { imported, foreign, incoming, returns, expectedArgs, imports: [...imports], externalArgs };
}

/** Compute into a private snapshot. Only a converged generation may be published. */
export async function solveConfigFlow(root: string, sources: ReadonlyMap<string, string>,
  records: readonly ConfigTypedDict[], previous?: ConfigFlowSnapshot, options: ConfigFlowOptions = {}
): Promise<ConfigFlowSnapshot> {
  const start = performance.now();
  const graph = new TypeDependencyGraph();
  const units = new Map<string, Unit>();
  const annotations = new Map<string, ConfigShadowAnnotations>();
  const recomputed = new Set<string>();
  const issues: string[] = [];
  const check = () => {
    if (options.cancelled?.()) { throw new Error('config-flow cancelled'); }
    if (performance.now() - start >= (options.timeoutMs ?? 10000)) { throw new Error('config-flow timeout'); }
  };
  const dirty = new Set<string>();
  const schemas = new Map<string, string[]>();
  for (const { file, name, sourceVar, fields, kind, keyType, nested } of records) {
    const items = schemas.get(file) ?? [];
    items.push(JSON.stringify([name, sourceVar, fields, kind, keyType, nested]));
    schemas.set(file, items);
  }
  for (const [file, source] of sources) {
    check();
    if (!/^(?:[ \t]*(?:async\s+)?def\s+|\w+\s*=\s*(?:\{\s*\}|dict\(\s*\)))/m.test(source)) { continue; }
    const hash = createHash('sha256').update(source).digest('hex');
    const prior = previous?.units.get(file);
    const unit = prior?.sourceHash === hash ? prior : inspect(file, source, hash);
    const schema = [...unit.imports, file].map(path => schemas.get(path) ?? []);
    const schemaHash = createHash('sha256').update(JSON.stringify(schema)).digest('hex');
    units.set(file, { ...unit, schemaHash });
    if (unit.shape !== prior?.shape || schemaHash !== prior?.schemaHash) {
      dirty.add(file);
    }
  }
  for (const file of previous?.units.keys() ?? []) {
    if (!units.has(file)) { dirty.add(file); }
  }
  if (!dirty.size && previous) {
    check();
    return { ...previous, units, recomputed, rounds: 0 };
  }
  for (const unit of units.values()) { connect(root, unit, graph); }
  // Include the old reverse closure on deletion and the new one on addition.
  for (const file of dirty) {
    for (const snapshot of [previous, { graph, units }]) {
      const unit = snapshot?.units.get(file);
      if (!unit || !snapshot) { continue; }
      for (const symbol of unit.symbols) {
        for (const dep of snapshot.graph.dependentsOf(configKey(root, file, symbol), true)) {
          dirty.add(dep.moduleName);
        }
      }
    }
  }
  let pending = new Map<string, Set<string> | undefined>();
  for (const file of units.keys()) {
    const prior = previous?.annotations.get(file);
    if (dirty.has(file) || !prior) { pending.set(file, undefined); }
    else { annotations.set(file, prior); }
  }
  let rounds = 0;
  let yielded = start;
  while (pending.size) {
    check();
    if (++rounds > (options.maxRounds ?? 24)) {
      throw new Error('config-flow round-limit ' + [...pending.keys()].slice(0, 8).join(', '));
    }
    const next = new Map<string, Set<string> | undefined>();
    const before = new Map(annotations);
    for (const [file, active] of pending) {
      if (performance.now() - yielded >= 16) {
        await new Promise<void>(resolve => setImmediate(resolve));
        yielded = performance.now();
      }
      check();
      const unit = units.get(file)!;
      const prior = before.get(file);
      const result = await inferConfigShadowAnnotations(file, unit.ctx.source, records, {
        ctx: unit.ctx, previous: prior, ...importedEvidence(unit, units, before),
        active: prior?.calls?.size || prior?.classes.some(line => line.includes('_KodeParam_')) ? undefined : active
      });
      annotations.set(file, result);
      recomputed.add(file);
      const oldFacts = symbolTypes(prior);
      const facts = symbolTypes(result);
      for (const name of new Set([...facts.keys(), ...oldFacts.keys()])) {
        if (oldFacts.get(name) === facts.get(name)) { continue; }
        const key = configKey(root, file, name);
        const affected = [key, ...graph.dependentsOf(key, true)];
        if (name.startsWith('@')) {
          for (const link of unit.links) {
            if (units.has(link.file)) { next.set(link.file, undefined); }
          }
        }
        for (const dep of affected) {
          if (!units.has(dep.moduleName)) { continue; }
          if (next.has(dep.moduleName) && !next.get(dep.moduleName)) { continue; }
          const names = next.get(dep.moduleName) ?? new Set<string>();
          names.add(dep.qualifiedSymbol);
          next.set(dep.moduleName, names);
        }
      }
    }
    pending = next;
  }
  check();
  for (const [file, result] of annotations) {
    for (const reason of result.unresolved ?? []) { issues.push(file + ' ' + reason); }
    const unit = units.get(file)!;
    for (const [name, refs] of unit.references) {
      if (result.derived?.has(name) || (result.signatures.has(name) && result.signatures.get(name)?.ret !== 'Any')) { continue; }
      const queue = new Set(refs);
      for (const next of queue) {
        if (next === name) { issues.push(file + ' ' + name + '(unseeded-cycle)'); break; }
        for (const ref of unit.references.get(next) ?? []) { queue.add(ref); }
      }
    }
  }
  return { units, annotations, graph, recomputed, rounds, issues };
}
