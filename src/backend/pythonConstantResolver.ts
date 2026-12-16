import { parsePythonAst, nodeText, lineStarts, lineAtOffset } from './pythonAst';
import { collectPythonGlobalLiteralFacts, type PythonGlobalLiteralFact, type PythonLiteralValue } from './pythonGlobalLiterals';
import type { SyntaxNode } from '@lezer/common';

export interface PythonImportBinding {
  local: string;
  module: string;
  /** A symbol imported from `module`; absent for `import module`. */
  symbol?: string;
  line: number;
  character: number;
}

export type PythonConstantResolution =
  | {
      status: 'known'; value: PythonLiteralValue; definition: PythonGlobalLiteralFact;
      /** Local binding visible to the caller (literal, assignment alias or import alias). */
      binding: { uri: string; name: string; line: number; character: number };
    }
  | { status: 'unknown'; reason: 'dynamic' | 'cycle' | 'ambiguous' | 'unavailable' };

export interface PythonConstantSourceAccess {
  read(uri: string): string | null;
  /** Resolve Python's dotted import path relative to the importing module. */
  resolveImport(fromUri: string, module: string): string | null;
}

interface BindingEvent {
  local: string;
  offset: number;
  fact?: PythonGlobalLiteralFact;
  import?: PythonImportBinding;
}

function children(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function parseImportBindings(source: string): PythonImportBinding[] {
  const root = parsePythonAst(source).root;
  const starts = lineStarts(source);
  const bindings: PythonImportBinding[] = [];
  for (const statement of children(root).filter(child => child.name === 'ImportStatement')) {
    const tokens = children(statement).flatMap(child => {
      if (child.name === 'VariableName') return [{ kind: 'name', text: nodeText(source, child), node: child }];
      if (child.name === '.') return [{ kind: 'dot', text: '.', node: child }];
      if (child.name === 'from' || child.name === 'import' || child.name === 'as') {
        return [{ kind: child.name, text: nodeText(source, child), node: child }];
      }
      if (child.name === ',') return [{ kind: 'comma', text: ',', node: child }];
      return [];
    });
    const importAt = tokens.findIndex(token => token.kind === 'import');
    if (importAt < 0) continue;
    const isFrom = tokens.some(token => token.kind === 'from');
    const module = tokens.slice(0, importAt).filter(token => token.kind !== 'from').map(token => token.text).join('');
    const parts: typeof tokens[] = [];
    let part: typeof tokens = [];
    for (const token of tokens.slice(importAt + 1)) {
      if (token.kind === 'comma') { if (part.length) parts.push(part); part = []; }
      else part.push(token);
    }
    if (part.length) parts.push(part);
    for (const item of parts) {
      const asAt = item.findIndex(token => token.kind === 'as');
      const nameTokens = asAt < 0 ? item : item.slice(0, asAt);
      const aliasToken = asAt < 0 ? undefined : item.slice(asAt + 1).find(token => token.kind === 'name');
      const importedPath = nameTokens.map(token => token.text).join('');
      const sourceName = importedPath.split('.').at(-1) ?? importedPath;
      const local = aliasToken?.text ?? (isFrom ? sourceName : importedPath.split('.')[0]);
      const location = aliasToken?.node ?? nameTokens.filter(token => token.kind === 'name').at(-1)?.node;
      if (!local || !location) continue;
      const line = lineAtOffset(starts, location.from);
      bindings.push({
        local,
        module: isFrom ? module : (aliasToken ? importedPath : local),
        ...(isFrom ? { symbol: importedPath } : {}),
        line,
        character: location.from - (starts[line] ?? 0)
      });
    }
  }
  return bindings;
}

function expressionSegments(expression: string | undefined): string[] | null {
  if (!expression || !/^[A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*$/.test(expression.trim())) return null;
  return expression.trim().split(/\s*\.\s*/);
}

/**
 * Resolve a module constant through literal assignments, simple identifier aliases and imports.
 * Binding events are applied in source order: an alias reads the binding visible when its RHS is
 * evaluated, while a later reassignment shadows it. Cycles and dynamic final bindings stay unknown.
 */
export function resolvePythonModuleConstant(
  moduleUri: string,
  name: string,
  access: PythonConstantSourceAccess
): PythonConstantResolution {
  const parsed = new Map<string, BindingEvent[]>();
  const parseModule = (uri: string): BindingEvent[] | null => {
    if (parsed.has(uri)) return parsed.get(uri)!;
    const source = access.read(uri);
    if (source === null) return null;
    const facts = collectPythonGlobalLiteralFacts(source, uri);
    const starts = lineStarts(source);
    const events: BindingEvent[] = facts.map(fact => ({
      local: fact.name,
      offset: (starts[fact.line] ?? 0) + fact.character,
      fact
    }));
    for (const binding of parseImportBindings(source)) {
      events.push({
        local: binding.local,
        offset: (starts[binding.line] ?? 0) + binding.character,
        import: binding
      });
    }
    events.sort((a, b) => a.offset - b.offset);
    parsed.set(uri, events);
    return events;
  };

  const resolve = (
    uri: string,
    symbol: string,
    beforeOffset: number,
    stack: Set<string>
  ): PythonConstantResolution => {
    const cycleKey = `${uri}\0${symbol}\0${beforeOffset}`;
    if (stack.has(cycleKey)) return { status: 'unknown', reason: 'cycle' };
    const events = parseModule(uri);
    if (!events) return { status: 'unknown', reason: 'unavailable' };
    const candidates = events.filter(event => event.local === symbol && event.offset < beforeOffset);
    if (!candidates.length) {
      const laterAlias = events.find(event => event.local === symbol && event.fact?.expression);
      const laterTarget = laterAlias && expressionSegments(laterAlias.fact?.expression)?.[0];
      if (laterTarget && [...stack].some(key => key.startsWith(`${uri}\0${laterTarget}\0`))) {
        return { status: 'unknown', reason: 'cycle' };
      }
      return { status: 'unknown', reason: 'unavailable' };
    }
    const lastOffset = candidates[candidates.length - 1].offset;
    const latest = candidates.filter(event => event.offset === lastOffset);
    if (latest.length !== 1) return { status: 'unknown', reason: 'ambiguous' };
    const event = latest[0];
    if (event.import) {
      const targetUri = access.resolveImport(uri, event.import.module);
      if (!targetUri) return { status: 'unknown', reason: 'unavailable' };
      if (event.import.symbol) {
        const imported = resolve(targetUri, event.import.symbol, Number.POSITIVE_INFINITY, new Set([...stack, cycleKey]));
        return imported.status === 'known'
          ? { ...imported, binding: { uri, name: event.import.local, line: event.import.line, character: event.import.character } }
          : imported;
      }
      return { status: 'unknown', reason: 'dynamic' };
    }
    const fact = event.fact!;
    if (fact.value) return {
      status: 'known', value: fact.value, definition: fact,
      binding: { uri, name: fact.name, line: fact.line, character: fact.character }
    };
    const segments = expressionSegments(fact.expression);
    if (!segments) return { status: 'unknown', reason: 'dynamic' };
    const nextStack = new Set([...stack, cycleKey]);
    if (segments.length === 1) {
      const alias = resolve(uri, segments[0], event.offset, nextStack);
      return alias.status === 'known'
        ? { ...alias, binding: { uri, name: fact.name, line: fact.line, character: fact.character } }
        : alias;
    }
    const firstEvent = [...events].filter(candidate => candidate.local === segments[0] && candidate.offset < event.offset).at(-1);
    if (!firstEvent?.import) return { status: 'unknown', reason: 'unavailable' };
    const imported = firstEvent.import;
    const baseUri = access.resolveImport(uri, imported.module);
    if (!baseUri) return { status: 'unknown', reason: 'unavailable' };
    if (imported.symbol) {
      const nestedPath = [imported.symbol, ...segments.slice(1, -1)].join('.');
      const nestedModule = access.resolveImport(baseUri, nestedPath);
      if (nestedModule) {
        const alias = resolve(nestedModule, segments[segments.length - 1], Number.POSITIVE_INFINITY, nextStack);
        return alias.status === 'known'
          ? { ...alias, binding: { uri, name: fact.name, line: fact.line, character: fact.character } }
          : alias;
      }
      return { status: 'unknown', reason: 'unavailable' };
    }
    const submodule = segments.length > 2
      ? access.resolveImport(baseUri, segments.slice(1, -1).join('.'))
      : baseUri;
    if (!submodule) return { status: 'unknown', reason: 'unavailable' };
    const alias = resolve(submodule, segments[segments.length - 1], Number.POSITIVE_INFINITY, nextStack);
    return alias.status === 'known'
      ? { ...alias, binding: { uri, name: fact.name, line: fact.line, character: fact.character } }
      : alias;
  };

  return resolve(moduleUri, name, Number.POSITIVE_INFINITY, new Set());
}
