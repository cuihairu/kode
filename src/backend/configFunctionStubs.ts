import type { SyntaxNode } from '@lezer/common';
import type { ConfigTypedDict } from './configTypedDict';
import { renderTypedDictClass } from './configTypedDict';
import { inferCacheWrites, type Table } from './configCacheWrites';
import { inferConfigReturn } from './functionReturnBodyInference';
import { nodeText } from './pythonAst';
import {
  argParts, assignmentParts, buildExprContext, childByName, childrenByName, expressionChildrenOf,
  findAllFunctions, functionName, splitMember, stringLiteralText
} from './typeExpressionAst';

const scalarDefaults: Record<string, string> = { String: 'str', Boolean: 'bool', Number: 'int' };

/**
 * CFG-SHADOW-PYI-STUBPATH two-phase annotation (2026-12-25 red-line rework):
 * the derived annotations (cache-write classes, param/return types inferred
 * from the write sites) are computed against the *source* text — the phase
 * needs function bodies to see the `INDEX[k] = {...}` write sites — but they
 * are *applied* to the pure interface projection (renderConfigShadowPyi) by
 * function name. No source text travels into the landing artifact
 * (RED-LINE-NO-USER-CODE-MIRROR): the annotated full-text intermediate never
 * leaves this module.
 */
export interface ConfigFnSignature {
  /** Param name → inferred annotation (in declaration order). */
  params: Array<[string, string]>;
  /** Inferred return type, or null when not derivable. */
  ret: string | null;
}

export interface ConfigShadowAnnotations {
  /** Module-level function name → signature (first wins on same name). */
  signatures: Map<string, ConfigFnSignature>;
  derived?: Map<string, Table>;
  unresolved?: string[];
  calls?: Map<string, string[][]>;
  outgoing?: Map<string, Table>;
  /** Module-level binding declarations (`INDEX: dict[int, _KodeCache_INDEX]`). */
  bindings: string[];
  /** Derived cache-write TypedDict class lines (appended to the shadow). */
  classes: string[];
  /** Extra typing imports the applied text needs. */
  imports: string[];
}

/**
 * Phase 1 — derive everything from the SOURCE text: parse it, run the
 * cache-write inference (the same face MODULE-DICT-TYPEDDICT-001 unlocked),
 * walk module-level functions, and collect per-function param/return
 * annotations. Identical logic to the old coordinate-edit annotator; the
 * difference is only where the result lands (structured, not inline).
 */
export async function inferConfigShadowAnnotations(
  file: string,
  sourceText: string,
  records: readonly ConfigTypedDict[],
  flow: {
    previous?: ConfigShadowAnnotations;
    imported?: ReadonlyMap<string, Table>;
    incoming?: ReadonlyMap<string, Table[]>;
    foreign?: ReadonlySet<string>;
    returns?: ReadonlyMap<string, string>;
    imports?: string[];
    ctx?: ReturnType<typeof buildExprContext>;
    active?: Set<string>;
    externalArgs?: ReadonlyMap<string, string[][]>;
    expectedArgs?: ReadonlyMap<string, string[]>;
  } = {}
): Promise<ConfigShadowAnnotations> {
  const signatures = new Map<string, ConfigFnSignature>();
  const bindings: string[] = [];
  const classes: string[] = [];
  const imports = new Set<string>(flow.imports);
  if (!/^\s*(?:async\s+)?def\s+/m.test(sourceText) && !/^\w+\s*=\s*(?:\{\s*\}|dict\(\s*\))/m.test(sourceText)) {
    return { signatures, bindings, classes, imports: [...imports] };
  }
  const ctx = flow.ctx ?? buildExprContext(sourceText.split('\n'));
  const text = (node: SyntaxNode) => nodeText(sourceText, node);
  const tables = new Map<string, Table>(flow.imported);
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
      const direct = /^import\s+((?:data\.)?config\.(\w+))(?:\s+as\s+(\w+))?$/.exec(statement);
      if (direct && direct[2] === module) {
        const local = direct[3] ?? direct[1];
        tables.set(local + '.' + record.sourceVar, { record, row: local + '.' + record.name });
      }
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

  const parameters = new Map<number, string>();
  const returns = new Map(flow.returns);
  const functions = findAllFunctions(ctx);
  for (const fn of functions) {
    if (fn.parent?.name !== 'Script') { continue; }
    const name = functionName(ctx, fn);
    if (!name) { continue; }
    const prior = flow.previous?.signatures.get(name);
    const params = childByName(fn, 'ParamList');
    const declared = childByName(fn, 'TypeDef');
    if (declared) { returns.set(name, text(declared).replace(/^->\s*/, '')); }
    else if (prior?.ret) { returns.set(name, prior.ret); }
    for (const p of params ? childrenByName(params, 'VariableName') : []) {
      const type = prior?.params.find(([key]) => key === text(p))?.[1];
      if (type && type !== 'Any') { parameters.set(p.from, type); }
    }
  }
  const known = new Set(tables.keys());
  const { edits, classes: derivedClasses, unresolved, outgoing } = inferCacheWrites(ctx, file, tables, {
    parameters, returns, previous: flow.previous?.derived, incoming: flow.incoming, foreign: flow.foreign
  });
  const derived = new Map([...tables].filter(([key]) => !known.has(key)));
  classes.push(...derivedClasses);
  // the non-empty edits ARE the binding declarations the old coordinate
  // annotator spliced into the full-text shadow (`INDEX = {}` ->
  // `INDEX: dict[int, _KodeCache_INDEX]`); the empty ones delete write-site
  // statements, which the projection drops anyway
  for (const edit of edits) {
    if (edit.value !== '') { bindings.push(edit.value); }
  }
  // row class name → record (tables now includes the derived cache entries,
  // so both imported tables and `X = {}` caches resolve their fields here).
  // A values-derived cache reuses the table's row name with empty fields —
  // keep the fieldful record under that name (same preference the table face
  // applies when it falls back across tables).
  const rowRecords = new Map<string, ConfigTypedDict>();
  for (const t of tables.values()) {
    const existing = rowRecords.get(t.row);
    if (!existing || (!existing.fields.length && t.record.fields.length)) {
      rowRecords.set(t.row, t.record);
    }
  }
  // per-caller call sites + callee param order for the Any-param
  // back-propagation pass (filled during the walk, applied after it)
  const callerSites: Array<{
    resolve: (node: SyntaxNode) => string | undefined;
    calls: Array<{ callee: string; argv: SyntaxNode[] }>;
  }> = [];
  const paramOrder = new Map<string, string[]>();
  // shape-derived classes are rendered only if the final signature still
  // references them (call-site evidence may replace the provisional shape)
  const paramShapeClasses = new Map<string, ConfigTypedDict>();

  // Two derivation passes (PARAM-USES-DEEP, 2026-12-26): pass 1 fills the
  // signature table; pass 2 recomputes with module-call resolution enabled —
  // every pass-1 signature (including forward definitions) is visible, so
  // `return helper()` resolves to the callee's return type. Depth-2 call
  // chains spanning more calls are revisited by the outer dependency solver.
  const deriveAll = async (resolveCalls: boolean): Promise<void> => {
    callerSites.length = 0;
    paramOrder.clear();
    const passSeen = new Set<string>();
  for (const fn of functions) {
    const params = childByName(fn, 'ParamList');
    const body = childByName(fn, 'Body');
    const name = functionName(ctx, fn);
    if (!params || !body || !name || !text(body).startsWith(':')) { continue; }
    let outer = fn.parent;
    while (outer && outer.name !== 'FunctionDefinition') { outer = outer.parent; }
    if (outer) { continue; }
    const prior = flow.previous?.signatures.get(name);
    if (prior && flow.active && !flow.active.has(name)) {
      signatures.set(name, prior);
      continue;
    }
    const keys = new Map<string, Set<string>>();
    const hints = new Map<string, string>();
    const span = (node: SyntaxNode) => node.from + ':' + node.to;
    // LOCAL-VAR-RELAY (2026-12-26 user order): a function-local holding a
    // table/cache access result (`row = INDEX[key]`, `.get`, `.values()`, a
    // for-target) is typed once and every later use — subscript field read,
    // .get, .values, aliasing through another local — resolves through it.
    // Forward single pass in document order; re-assignment overwrites.
    const locals = new Map<string, string>();
    const argumentsByName = new Map<string, SyntaxNode>();
    for (const param of childrenByName(params, 'VariableName')) {
      if (['(', ',', '*', '**'].includes(param.prevSibling?.name ?? '')) {
        argumentsByName.set(text(param), param);
      }
    }
    const unwrapAnn = (ann: string): string | undefined => {
      const dict = /^dict\[[^,]+, (.+)\]$/.exec(ann);
      if (dict) { return dict[1]; }
      const opt = /^Optional\[(.+)\]$/.exec(ann);
      if (opt) { return opt[1]; }
      return /^[\w.]+$/.test(ann) ? ann : undefined;
    };
    const fieldOf = (row: string, key: string, call: boolean): string | undefined => {
      const record = rowRecords.get(row);
      if (!record) { return; }
      const field = record.fields.find(f => JSON.stringify(f.name) === key || "'" + f.name + "'" === key);
      return field?.type.replace(/^NotRequired\[(.*)\]$/, call ? 'Optional[$1]' : '$1');
    };
    // local base expression → its annotation; `keyed` marks that one subscript
    // level has already been peeled (`row[1]["f"]`: base `row[1]`, ann = row)
    const localRoot = (node: SyntaxNode): { ann: string; keyed: boolean } | undefined => {
      if (node.name === 'VariableName') {
        const ann = locals.get(text(node));
        return ann ? { ann, keyed: false } : undefined;
      }
      if (node.name === 'MemberExpression' && childByName(node, 'Subscript') && node.firstChild) {
        const root = localRoot(node.firstChild);
        if (!root) { return; }
        const inner = unwrapAnn(root.ann);
        return inner ? { ann: inner, keyed: true } : undefined;
      }
      return;
    };
    const hint = (node: SyntaxNode): string | undefined => {
      if (node.name === 'VariableName' && argumentsByName.has(text(node))) {
        const param = argumentsByName.get(text(node))!;
        if (param.nextSibling?.name === 'TypeDef') { return text(param.nextSibling).slice(1).trim(); }
        return parameters.get(param.from);
      }
      if (node.name === 'CallExpression' && node.firstChild && !locals.has(text(node.firstChild))
          && !argumentsByName.has(text(node.firstChild))) {
        const ret = returns.get(text(node.firstChild));
        if (ret && ret !== 'Any') { return ret; }
      }
      if (node.name === 'VariableName' || node.name === 'MemberExpression') {
        const local = locals.get(text(node));
        if (local) { return local.startsWith('@param:') ? undefined : local; }
        const head = text(node).split('.')[0];
        if (argumentsByName.has(head) || locals.has(head)) { return; }
        const table = tables.get(text(node));
        if (table?.record.kind === 'scalar') { return table.row; }
        if (table?.record.kind === 'table') { return 'dict[' + (table.record.keyType ?? 'int') + ', ' + table.row + ']'; }
      }
      const call = node.name === 'CallExpression';
      const member = call ? node.firstChild : node;
      if (member?.name !== 'MemberExpression') { return; }
      const { base, prop } = splitMember(ctx, member);
      if (!base) { return; }
      if (argumentsByName.has(text(base))) {
        const param = argumentsByName.get(text(base))!;
        const sub = childByName(member, 'Subscript');
        const key = sub && expressionChildrenOf(sub)[0];
        return key ? fieldOf(parameters.get(param.from) ?? '', text(key), false) : undefined;
      }
      // local face: the base resolves through the function-local environment
      const root = localRoot(base);
      if (root) {
        const args = childByName(node, 'ArgList');
        const sub = childByName(member, 'Subscript');
        const values = args ? argParts(args) : sub ? expressionChildrenOf(sub) : [];
        if (call && prop === 'values' && !values.length) {
          if (root.keyed || !/^dict\[/.test(root.ann)) { return; }
          const inner = unwrapAnn(root.ann);
          return inner ? 'ValuesView[' + inner + ']' : undefined;
        }
        if (values.length !== 1 || (call ? prop !== 'get' : !sub)) { return; }
        const key = text(values[0]);
        if (!root.keyed && /^dict\[/.test(root.ann)) {
          const inner = unwrapAnn(root.ann);
          return inner ? (call ? 'Optional[' + inner + ']' : inner) : undefined;
        }
        const row = root.keyed ? root.ann : (unwrapAnn(root.ann) ?? '');
        return fieldOf(row, key, call);
      }
      const baseHead = text(base).split('.')[0];
      if (text(base).includes('.') && (argumentsByName.has(baseHead) || locals.has(baseHead))) { return; }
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
      } else {
        // param aliased through a local (`tmp = key; TABLE[tmp]`) still counts
        // as key evidence for that param
        const alias = locals.get(key);
        if (alias?.startsWith('@param:')) {
          const param = alias.slice('@param:'.length);
          const types = keys.get(param) ?? new Set<string>();
          types.add(record.keyType ?? 'int');
          keys.set(param, types);
        }
      }
      return call ? 'Optional[' + row + ']' : row;
    };
    // assignment RHS → annotation: an already-typed local aliases its type,
    // a parameter alias keeps the param linkage for key evidence, everything
    // else goes through the same hint face
    const valueAnnotation = (node: SyntaxNode): string | undefined => {
      if (node.name === 'VariableName') {
        const local = locals.get(text(node));
        if (local) { return local; }
      }
      return hint(node);
    };
    let generator = false;
    let hasReturn = false;
    const calls: Array<{ callee: string; argv: SyntaxNode[] }> = [];
    const visit = (node: SyntaxNode): void => {
      if (['FunctionDefinition', 'ClassDefinition', 'LambdaExpression'].includes(node.name)) { return; }
      if (node.name.startsWith('Yield')) { generator = true; }
      if (node.name === 'ReturnStatement') { hasReturn = true; }
      if (node.name === 'AssignStatement') {
        const parts = assignmentParts(ctx, node);
        if (parts && parts.targets.length === 1) {
          const target = parts.targets[0];
          if (target.name === 'VariableName' && !argumentsByName.has(text(target))) {
            const rhs = parts.rhs;
            const ann = rhs.name === 'VariableName' && argumentsByName.has(text(rhs)) && !parameters.has(argumentsByName.get(text(rhs))!.from)
              ? '@param:' + text(rhs)
              : (literalType(ctx, rhs) ?? valueAnnotation(rhs));
            locals.set(text(target), ann ?? 'Any');
          }
        }
      }
      if (node.name === 'ForStatement') {
        const inToken = childByName(node, 'in');
        const source = inToken?.nextSibling;
        const iter = source ? /^([\w.]+)\.(items|values|keys)\(\)$/.exec(text(source)) : null;
        const owner = iter ? iter[1] : source ? text(source) : '';
        const vars = inToken ? childrenByName(node, 'VariableName').filter(v => v.from < inToken.from) : [];
        const entry = !locals.has(owner) && !argumentsByName.has(owner) ? tables.get(owner) : undefined;
        const dictAnn = entry
          ? (entry.record.kind === 'table' ? 'dict[' + (entry.record.keyType ?? 'int') + ', ' + entry.row + ']' : undefined)
          : locals.get(owner);
        if (dictAnn && /^dict\[/.test(dictAnn)) {
          const inner = unwrapAnn(dictAnn);
          const keyAnn = /^dict\[([^,]+), /.exec(dictAnn)?.[1];
          if (inner && keyAnn && iter?.[2] === 'items' && vars.length === 2) {
            locals.set(text(vars[0]), keyAnn);
            locals.set(text(vars[1]), inner);
          } else if (inner && iter?.[2] === 'values' && vars.length === 1) {
            locals.set(text(vars[0]), inner);
          } else if (keyAnn && vars.length === 1 && (!iter || iter[2] === 'keys')) {
            locals.set(text(vars[0]), keyAnn);
          }
        }
      }
      if (node.name === 'CallExpression') {
        // module-level call sites feed the Any-param back-propagation pass
        const callee = expressionChildrenOf(node).find(c => c.name !== 'ArgList') ?? null;
        const argList = callee && !argumentsByName.has(text(callee)) && !locals.has(text(callee))
          && (callee.name === 'VariableName' || (callee.name === 'MemberExpression' && flow.returns?.has(text(callee))))
          ? childByName(node, 'ArgList') : null;
        if (argList) {
          const called = text(callee!);
          const argv = argParts(argList);
          calls.push({ callee: called, argv });
          const expected = flow.expectedArgs?.get(called)
            ?? flow.previous?.signatures.get(called)?.params.map(([, type]) => type);
          if (expected && expected.length === argv.length && !childByName(argList, 'AssignOp')) {
            argv.forEach((arg, i) => {
              const key = text(arg);
              const type = expected[i];
              if (!argumentsByName.has(key) || !type || type === 'Any' || type.startsWith('_KodeParam_')) { return; }
              const types = keys.get(key) ?? new Set<string>();
              types.add(type);
              keys.set(key, types);
            });
          }
        }
      }
      const type = hint(node);
      if (type) { hints.set(span(node), type); }
      for (let c = node.firstChild; c; c = c.nextSibling) { visit(c); }
    };
    visit(body);
    callerSites.push({ resolve: valueAnnotation, calls });
    if (generator) { continue; }
    // param dict-shape reverse inference: `param['k'] = v` / `param.get('k', v)`
    // / `param.update({...})` write evidence builds an inline TypedDict class
    const paramShapes = new Map<string, Array<[string, string]>>();
    for (const [key, param] of argumentsByName) {
      if (param.nextSibling?.name === 'TypeDef' || key === 'self' || key === 'cls') { continue; }
      const fields = new Map<string, Set<string>>();
      const evidence = (fieldKey: SyntaxNode, rhs: SyntaxNode) => {
        const name = stringLiteralText(ctx, fieldKey);
        const type = name === null ? undefined : (literalType(ctx, rhs) ?? valueAnnotation(rhs));
        if (name === null || !type || type === 'Any') { return; }
        const set = fields.get(name) ?? new Set<string>();
        set.add(type);
        fields.set(name, set);
      };
      const walk = (node: SyntaxNode): void => {
        if (['FunctionDefinition', 'ClassDefinition', 'LambdaExpression'].includes(node.name)) { return; }
        if (node.name === 'AssignStatement') {
          const parts = assignmentParts(ctx, node);
          if (parts && parts.targets.length === 1) {
            const target = parts.targets[0];
            const base = target.name === 'MemberExpression' && !childByName(target, 'PropertyName')
              ? expressionChildrenOf(target)[0] : undefined;
            if (base?.name === 'VariableName' && text(base) === key) {
              const sub = childByName(target, 'Subscript');
              const inner = sub ? expressionChildrenOf(sub) : [];
              if (inner.length === 1) { evidence(inner[0], parts.rhs); }
            }
          }
        }
        if (node.name === 'CallExpression') {
          const callee = expressionChildrenOf(node).find(c => c.name !== 'ArgList') ?? null;
          const split = callee ? splitMember(ctx, callee) : null;
          if (split?.base?.name === 'VariableName' && text(split.base) === key) {
            const argList = childByName(node, 'ArgList');
            const args = argList ? argParts(argList) : [];
            if (split.prop === 'get' && args.length === 2) { evidence(args[0], args[1]); }
            if (split.prop === 'update' && args[0]?.name === 'DictionaryExpression') {
              const parts = expressionChildrenOf(args[0]);
              for (let i = 0; i + 1 < parts.length; i += 2) { evidence(parts[i], parts[i + 1]); }
            }
          }
        }
        for (let c = node.firstChild; c; c = c.nextSibling) { walk(c); }
      };
      walk(body);
      if (fields.size) {
        paramShapes.set(key, [...fields].map(([fname, types]) => [fname, unionOf(types)]));
      }
    }
    const paramTypes: Array<[string, string]> = [];
    for (const [key, param] of argumentsByName) {
      if (param.nextSibling?.name === 'TypeDef' || key === 'self' || key === 'cls') { continue; }
      const defaultNode = param.nextSibling?.name === 'AssignOp' ? param.nextSibling.nextSibling : null;
      const found = keys.get(key);
      let type = found?.size === 1 && !found.has('Any') ? [...found][0] : undefined;
      if (!type && defaultNode) {
        type = defaultNode.name === 'Number' && /[.eE]/.test(text(defaultNode)) ? 'float' : scalarDefaults[defaultNode.name];
      }
      if (!type) {
        const shape = paramShapes.get(key);
        if (shape?.length) {
          const className = '_KodeParam_' + name + '_' + key;
          paramShapeClasses.set(className, {
            name: className, file, sourceVar: key, line: 0, kind: 'scalar',
            fields: shape.map(([fname, ftype]) => ({ name: fname, type: ftype }))
          } as ConfigTypedDict);
          type = className;
        }
      }
      if (type && defaultNode?.name === 'None') { type = 'Optional[' + type + ']'; }
      paramTypes.push([key, type ?? 'Any']);
    }
    const declared = childByName(fn, 'TypeDef');
    const inferred = declared ? null : await inferConfigReturn(ctx, fn, node => hints.get(span(node)),
      resolveCalls ? async callee => signatures.get(callee)?.ret ?? null : undefined);
    const ret = declared ? null : (inferred?.annotation ?? (hasReturn ? 'Any' : 'None'));
    if (!passSeen.has(name)) {
      passSeen.add(name);
      signatures.set(name, { params: paramTypes, ret });
      paramOrder.set(name, paramTypes.map(([p]) => p));
    }
  }
  };
  await deriveAll(false);
  await deriveAll(true);
  // call-site back-propagation (PARAM-USES-DEEP, 2026-12-26): a callee param
  // left 'Any' (or carrying only a provisional dict shape) takes the argument
  // types module-level callers pass — positional, arity-matched, one honest
  // hop. All call sites contribute; conflicting evidence becomes a Union
  // instead of letting traversal order pick a winner.
  const externalCalls = new Map<string, string[][]>();
  const callEvidence = new Map<string, { entry: [string, string]; types: Set<string> }>();
  for (const caller of callerSites) {
    for (const call of caller.calls) {
      const sig = signatures.get(call.callee);
      const order = paramOrder.get(call.callee);
      if (!sig) {
        const args = externalCalls.get(call.callee) ?? [];
        args.push(call.argv.map(node => literalType(ctx, node) ?? caller.resolve(node) ?? 'Any'));
        externalCalls.set(call.callee, args);
      }
      if (!sig || !order || call.argv.length !== order.length) { continue; }
      call.argv.forEach((argNode, i) => {
        const paramName = order[i];
        const entry = sig.params.find(([p]) => p === paramName);
        if (!entry || (entry[1] !== 'Any' && !entry[1].startsWith('_KodeParam_'))) { return; }
        const resolved = literalType(ctx, argNode) ?? caller.resolve(argNode);
        if (!resolved || resolved === 'Any' || resolved.startsWith('@param:')) { return; }
        const key = call.callee + '\0' + paramName;
        const evidence = callEvidence.get(key) ?? { entry, types: new Set<string>() };
        evidence.types.add(resolved);
        callEvidence.set(key, evidence);
      });
    }
  }
  for (const [callee, sites] of flow.externalArgs ?? []) {
    const sig = signatures.get(callee);
    if (!sig || !paramOrder.has(callee)) { continue; }
    for (const args of sites) {
      if (sig.params.length !== args.length) { continue; }
      sig.params.forEach((entry, i) => {
        if (entry[1] !== 'Any' || !args[i] || args[i] === 'Any' || args[i].startsWith('@')) { return; }
        const key = callee + '\0' + entry[0];
        const evidence = callEvidence.get(key) ?? { entry, types: new Set<string>() };
        evidence.types.add(args[i]);
        callEvidence.set(key, evidence);
      });
    }
  }
  for (const { entry, types } of callEvidence.values()) {
    entry[1] = unionOf(types);
  }
  const usedTypes = [...signatures.values()]
    .flatMap(sig => [...sig.params.map(([, type]) => type), sig.ret ?? ''])
    .join('\n');
  for (const [className, record] of paramShapeClasses) {
    if (usedTypes.includes(className)) {
      classes.push(...renderTypedDictClass(record), '');
    }
  }
  const emitted = [...bindings, ...classes, usedTypes].join('\n');
  const needed = ['Any', 'Optional', 'Union', 'ValuesView', 'Iterator', 'TypedDict']
    .filter(type => new RegExp('\\b' + type + '\\b').test(emitted));
  if (needed.length) { imports.add('from typing import ' + needed.join(', ')); }
  if (emitted.includes('NotRequired[')) { imports.add('from typing_extensions import NotRequired'); }
  return { signatures, bindings, classes, imports: [...imports], derived, unresolved, outgoing, calls: externalCalls };
}

/** literal node → its annotation (numbers/strings/bools/None only). */
function literalType(ctx: { source: string }, node: SyntaxNode): string | undefined {
  if (node.name === 'Number') { return /[.eE]/.test(nodeText(ctx.source, node)) ? 'float' : 'int'; }
  if (node.name === 'Boolean') { return 'bool'; }
  if (node.name === 'String') { return 'str'; }
  if (node.name === 'None') { return 'None'; }
  return undefined;
}

/** union of a small type set (Any poisons; single stays bare). */
function unionOf(types: Iterable<string>): string {
  const list = [...new Set(types)];
  if (!list.length || list.includes('Any')) { return 'Any'; }
  return list.length === 1 ? list[0] : 'Union[' + list.sort().join(', ') + ']';
}

/** Split one parameter list at top-level commas (nested brackets are kept). */
function splitTopLevelParams(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of list) {
    if ('([{'.includes(ch)) { depth += 1; }
    if (')]}'.includes(ch)) { depth -= 1; }
    if (ch === ',' && depth === 0) {
      out.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) { out.push(current.trim()); }
  return out;
}

/** Parameter name of one rendered parameter (leading `*`/`**` stripped). */
function paramNameOf(param: string): string | null {
  const match = /^\*{0,2}([A-Za-z_]\w*)/.exec(param.trim());
  return match ? match[1] : null;
}

/**
 * Phase 2 — apply the derived signatures to the pure interface projection:
 * module-level `def name(args): ...` lines in the shadow text gain the
 * inferred param annotations and return type by *function name + param name*
 * matching. Params the shadow already annotates stay as-is (the source's own
 * declaration wins, same ruling as the old coordinate annotator); derived
 * cache classes and the extra imports are appended.
 */
export function applyConfigShadowAnnotations(
  shadowText: string,
  annotations: ConfigShadowAnnotations
): string {
  if (annotations.signatures.size === 0 && annotations.classes.length === 0
    && annotations.imports.length === 0 && annotations.bindings.length === 0) {
    return shadowText;
  }
  const lines = shadowText.split('\n');
  const out: string[] = [];
  let bindingsPlaced = annotations.bindings.length === 0;
  for (const line of lines) {
    // binding declarations land before the first signature line (after the
    // import re-export block, mirroring the source's declaration order)
    if (!bindingsPlaced && /^def\s/.test(line)) {
      out.push(...annotations.bindings);
      bindingsPlaced = true;
    }
    const match = /^(\s*)def\s+(\w+)\s*\((.*)\)\s*:\s*\.\.\.\s*$/.exec(line);
    const sig = match ? annotations.signatures.get(match[2]) : undefined;
    if (!match || !sig) {
      out.push(line);
      continue;
    }
    const indent = match[1];
    const params = splitTopLevelParams(match[3]);
    const annotatedParams = params.map(param => {
      const name = paramNameOf(param);
      if (!name) { return param; }
      const found = sig.params.find(([pName]) => pName === name);
      if (!found) { return param; }
      // already annotated (source declaration): keep it
      if (/^[A-Za-z_]\w*\s*:/.test(param.trim()) || /^\*/.test(param.trim())) { return param; }
      const defaultAt = param.indexOf('=');
      if (defaultAt < 0) {
        return `${param.trim()}: ${found[1]}`;
      }
      const bare = param.slice(0, defaultAt).trim();
      const defaultSuffix = ' ' + param.slice(defaultAt).trim();
      return `${bare}: ${found[1]}${defaultSuffix}`;
    });
    const base = `${indent}def ${match[2]}(${annotatedParams.join(', ')})`;
    const ret = sig.ret && !/->/.test(line) ? ` -> ${sig.ret}` : '';
    out.push(`${base}${ret}: ...`);
  }
  if (!bindingsPlaced) {
    out.push(...annotations.bindings);
  }
  let result = out.join('\n');
  if (annotations.classes.length > 0) {
    result = result.trimEnd() + '\n\n' + annotations.classes.join('\n').trimEnd() + '\n';
  }
  if (annotations.imports.length > 0) {
    result = result.trimEnd() + '\n' + annotations.imports.join('\n') + '\n';
  }
  return result;
}
