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
  records: readonly ConfigTypedDict[]
): Promise<ConfigShadowAnnotations> {
  const signatures = new Map<string, ConfigFnSignature>();
  const bindings: string[] = [];
  const classes: string[] = [];
  const imports = new Set<string>();
  if (!/^\s*(?:async\s+)?def\s+/m.test(sourceText) && !/^\w+\s*=\s*\{\s*\}/m.test(sourceText)) {
    return { signatures, bindings, classes, imports: [...imports] };
  }
  const lines = sourceText.split('\n');
  const ctx = buildExprContext(lines);
  const text = (node: SyntaxNode) => nodeText(sourceText, node);
  const tables = new Map<string, Table>();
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

  const { edits, classes: derivedClasses } = inferCacheWrites(ctx, file, tables);
  classes.push(...derivedClasses);
  // the non-empty edits ARE the binding declarations the old coordinate
  // annotator spliced into the full-text shadow (`INDEX = {}` ->
  // `INDEX: dict[int, _KodeCache_INDEX]`); the empty ones delete write-site
  // statements, which the projection drops anyway
  for (const edit of edits) {
    if (edit.value !== '') { bindings.push(edit.value); }
  }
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
    const paramTypes: Array<[string, string]> = [];
    for (const [key, param] of argumentsByName) {
      if (param.nextSibling?.name === 'TypeDef' || key === 'self' || key === 'cls') { continue; }
      const defaultNode = param.nextSibling?.name === 'AssignOp' ? param.nextSibling.nextSibling : null;
      const found = keys.get(key);
      let type = found?.size === 1 ? [...found][0] : undefined;
      if (!type && defaultNode) {
        type = defaultNode.name === 'Number' && /[.eE]/.test(text(defaultNode)) ? 'float' : scalarDefaults[defaultNode.name];
      }
      if (type && defaultNode?.name === 'None') { type = 'Optional[' + type + ']'; }
      paramTypes.push([key, type ?? 'Any']);
    }
    const declared = childByName(fn, 'TypeDef');
    const inferred = declared ? null : await inferConfigReturn(ctx, fn, node => hints.get(span(node)));
    const ret = declared ? null : (inferred?.annotation ?? (hasReturn ? 'Any' : 'None'));
    if (!signatures.has(name)) {
      signatures.set(name, { params: paramTypes, ret });
    }
  }
  return { signatures, bindings, classes, imports: [...imports] };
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
