import * as vscode from 'vscode';
import * as fsp from 'node:fs/promises';
import type { EntityMappingManager } from './entityMapping';
import type { EventCall, EventCallIndex, EventCallsMarkedQuery } from './backend/eventIndexTypes';
import { KBENGINE_SOURCE_REVEAL_COMMAND } from './sourceRevealCommand';
import { findFilesForKbengineSurfaces } from './scanRoots';
import { isManagedDirSourceDocument } from './indexWatcherScope';

// Only three argument shapes are recognized: identifiers/dotted names (self.EV_X, on_ready) and string literals; expressions stay silent.
const ARG_TOKEN = /(?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*|'[^'\n]*'|"[^"\n]*"/;
type ParsedArg = { value: string; offset: number; end: number; dotted: boolean };

// Parses one argument: a dotted name takes its last segment (self.EV_X -> EV_X, the offset on the last segment, so the jump lands on the constant name).
function parseArg(text: string, from: number): ParsedArg | null {
  const ws = /^[ \t]*/.exec(text.slice(from))![0];
  const start = from + ws.length;
  const m = ARG_TOKEN.exec(text.slice(start));
  if (!m || m.index !== 0) return null;
  const token = m[0];
  if (token.startsWith("'") || token.startsWith('"')) {
    return { value: token.slice(1, -1), offset: start + 1, end: start + token.length, dotted: false, quoted: true } as ParsedArg & { quoted: boolean };
  }
  const lastDot = token.lastIndexOf('.');
  return { value: token.slice(lastDot + 1), offset: start + lastDot + 1, end: start + token.length, dotted: lastDot >= 0 };
}

// The argument must be followed by a comma or a closing paren to count as inside the real call (guards against matching a neighboring expression).
function atCallBoundary(text: string, end: number): boolean {
  const next = text[end];
  return next === ',' || next === ')';
}

/**
 * KR-AUD-61: a line cache for event-definition candidate files — keyed by
 * stat(mtime), a hit reuses it without re-reading; capped to stay bounded.
 * openTextDocument registering a text document per file was the main cause of
 * F12 multi-second stalls on large repos; disk-reachable candidates always go
 * through here, falling back only when unreadable (virtual faces/permissions).
 */
interface CachedEventFileLines { mtimeMs: number; lines: string[]; }
const eventDefFileCache = new Map<string, CachedEventFileLines>();
const EVENT_DEF_FILE_CACHE_LIMIT = 500;

async function readFileLinesCached(uri: vscode.Uri): Promise<string[] | null> {
  const fsPath = uri.fsPath;
  try {
    const stat = await fsp.stat(fsPath);
    const cached = eventDefFileCache.get(fsPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached.lines;
    }
    const text = await fsp.readFile(fsPath, 'utf8');
    const lines = text.split(/\r?\n/);
    if (eventDefFileCache.size >= EVENT_DEF_FILE_CACHE_LIMIT) {
      eventDefFileCache.clear();
    }
    eventDefFileCache.set(fsPath, { mtimeMs: stat.mtimeMs, lines });
    return lines;
  } catch {
    return null;
  }
}

// Parse only literal/identifier event names and literal or attribute callbacks.
// Expressions and variables stay silent.
export function findEventCalls(text: string): EventCall[] {
  const result: EventCall[] = [];
  const re = /\b(addEvent|registerEvent|emitEvent|removeEvent|deregisterEvent)\s*\(/g;
  for (const m of text.matchAll(re)) {
    const api = m[1] as EventCall['api'];
    const after = (m.index || 0) + m[0].length;
    const event = parseArg(text, after);
    if (!event?.value || !atCallBoundary(text, event.end)) continue;
    let callback: ParsedArg | null = null;
    if ((api === 'addEvent' || api === 'registerEvent') && text[event.end] === ',') {
      const candidate = parseArg(text, event.end + 1);
      // Callbacks recognize only dotted names (self.onFoo) or string literals; bare variables stay silent by discipline.
      if (candidate?.value && atCallBoundary(text, candidate.end) && (candidate.dotted || (candidate as ParsedArg & { quoted?: boolean }).quoted)) callback = candidate;
    }
    result.push({ api, event: event.value, eventOffset: event.offset, ...(callback ? { callback: callback.value, callbackOffset: callback.offset } : {}) });
  }
  return result;
}

/**
 * KR-AUD-65 (UI-16): the event-call scan is memoized per document version
 * key (a bounded LRU). The hover hot path used to regex-scan the full text on
 * every hover; multiple queries of the same document at the same version
 * (hover/definition) share one result, a version advance or a document change
 * naturally changes the key, and old keys are reclaimed by bounded eviction.
 * When versionKey is absent (pure functions/tests without versions) the cache
 * is neither read nor written, byte-identical in behavior to findEventCalls.
 */
const EVENT_CALL_CACHE_LIMIT = 8;
const eventCallCache = new Map<string, EventCall[]>();
let eventCallScans = 0;

/** Clears the cache and zeroes the scan count (a test-injection entry; unused in production) */
export function resetEventCallCacheForTests(): void {
  eventCallCache.clear();
  eventCallScans = 0;
}

/** The real full-text scan count (cache hits excluded; used to assert "repeated hovers at the same version scan only once") */
export function eventCallScanCountForTests(): number {
  return eventCallScans;
}

/** Fetches/builds the event-call table by version key; no key = a fresh scan every time (the pure-function fallback) */
export function findEventCallsCached(text: string, versionKey?: string): EventCall[] {
  if (versionKey === undefined) {
    return findEventCalls(text);
  }
  const cached = eventCallCache.get(versionKey);
  if (cached) {
    // LRU touch: move to the tail (most recently used)
    eventCallCache.delete(versionKey);
    eventCallCache.set(versionKey, cached);
    return cached;
  }
  const calls = findEventCalls(text);
  eventCallScans += 1;
  eventCallCache.set(versionKey, calls);
  if (eventCallCache.size > EVENT_CALL_CACHE_LIMIT) {
    const oldest = eventCallCache.keys().next().value;
    if (oldest !== undefined) {
      eventCallCache.delete(oldest);
    }
  }
  return calls;
}

/** Document identity + version -> the cache key (unknown version = no caching, keeping different texts from cross-tainting under one key) */
export function documentEventCacheKey(document: { uri: { toString(): string }; version: number }): string | undefined {
  const version: number | undefined = document.version;
  return version === undefined ? undefined : `${document.uri.toString()}|${version}`;
}

export async function eventDefinitionAt(document: vscode.TextDocument, position: vscode.Position, manager?: EntityMappingManager): Promise<vscode.Location | null> {
  if (isManagedDirSourceDocument(document)) return null;
  const text = document.getText();
  const calls = findEventCallsCached(text, documentEventCacheKey(document));
  const offset = document.offsetAt(position);
  const callback = calls.find(c => c.callback && c.callbackOffset !== undefined && offset >= c.callbackOffset && offset <= c.callbackOffset + (c.callback?.length || 0));
  if (callback?.callback) {
    const resolved = manager ? await manager.resolveMethodDefinition(document.fileName, callback.callback) : null;
    if (resolved) return new vscode.Location(vscode.Uri.file(resolved.defFile), new vscode.Position(resolved.line, 0));
    const method = new RegExp(`^\\s*(?:async\\s+)?def\\s+${callback.callback}\\s*\\(`, 'm').exec(text);
    if (method) return new vscode.Location(document.uri, document.positionAt(method.index || 0));
  }
  const selected = calls.find(c => offset >= c.eventOffset && offset <= c.eventOffset + c.event.length);
  if (!selected) return null;
  // 2026-11-23 narrowing order generalized: when a KBEngine scan root exists, event definitions are found only inside scripts
  // (the F12 candidate set no longer spans the whole workspace); without a root the full workspace sweep stays (behavior unchanged).
  // P2 closure (2026-11-24): unified through findFilesForKbengineSurfaces — anchor roots first,
  // and the zero-files-on-misconfig gate absorbed into the shared entry; the local ternary, under a misconfig (an explicit assetsRoot
  // that fails to resolve), would fall back to a workspace bare-glob full-disk sweep, masking the config error.
  const candidates = await findFilesForKbengineSurfaces('**/*.{py,def}', '**/{.git,node_modules}/**');
  const definitions: Array<{ location: vscode.Location; scope?: string }> = [];
  const sourcePrefix = text.slice(0, selected.eventOffset);
  const sourceClasses = [...sourcePrefix.matchAll(/^\s*class\s+(\w+)\b/gm)];
  const sourceScope = sourceClasses.length ? sourceClasses[sourceClasses.length - 1][1] : undefined;
  for (const uri of candidates) {
    // KR-AUD-61: disk candidates take the stat(mtime)+readFile cache path, never one
    // openTextDocument per file (the main cause of F12 multi-second stalls on large repos; openTextDocument also registers every
    // candidate as a text document). Virtual/unreachable faces (test doubles) fall back to openTextDocument.
    let lines: string[];
    const cachedLines = await readFileLinesCached(uri);
    if (cachedLines) {
      lines = cachedLines;
    } else {
      const doc = await vscode.workspace.openTextDocument(uri);
      lines = doc.getText().split(/\r?\n/);
    }
    const escaped = selected.event.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    lines.forEach((value, line) => {
      let match: RegExpMatchArray | null = null;
      if (uri.fsPath.endsWith('.py')) {
        // Module/class constants and self constants in __init__; only string literals qualify.
        match = new RegExp(`^\\s*(?:(?:self\\.)?${escaped})\\s*(?::\\s*str)?\\s*=\\s*(['"])([^'"\\n]*)\\1\\s*(?:#.*)?$`).exec(value);
      } else if (uri.fsPath.endsWith('.def')) {
        // KBEngine def files declare entity methods as XML-like nodes, e.g. <CellMethods><onFire>.
        match = new RegExp(`^\\s*<${escaped}>\\s*$`).exec(value);
      }
      if (match) {
        const priorClasses = uri.fsPath.endsWith('.py') ? [...lines.slice(0, line + 1).join('\n').matchAll(/^\s*class\s+(\w+)\b/gm)] : [];
        const scope = priorClasses.length ? priorClasses[priorClasses.length - 1][1] : undefined;
        definitions.push({ location: new vscode.Location(uri, new vscode.Position(line, Math.max(0, value.indexOf(selected.event)))), scope });
      }
    });
  }
  // A same-file duplicate or cross-file duplicate is ambiguous; do not guess.
  const scoped = sourceScope ? definitions.filter(definition => definition.scope === sourceScope) : [];
  if (scoped.length === 1) return scoped[0].location;
  return definitions.length === 1 ? definitions[0].location : null;
}

export class EventCodeLensProvider implements vscode.CodeLensProvider {
  private disposed = false;
  private readonly readySubscription: { dispose(): void };

  /** IDE-EVT-012: the index is held once by the extension host and injected (a shared cache); providers
   * no longer keep their own instance — the repo-wide scan entry is the single shared index. The index
   * lifecycle belongs to the injector.
   * IDE-ARC-002: the injected face narrowed to the small EventCallIndex interface,
   * no longer depending on the WorkspaceIndex implementation.
   * RUST-004-W3: ready/cancel semantics wired — after the cold index's first scan
   * finishes (or is discarded) it re-renders
   * (pending faces first show the real calls already gathered, then refresh
   * automatically once done). */
  constructor(private readonly sharedIndex: EventCallIndex) {
    this.readySubscription = sharedIndex.onReady(() => {
      if (!this.disposed) {
        this.onDidChangeCodeLensesEmitter.fire();
      }
    });
  }

  private readonly onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;

  // batch 154: the event-callback lens chain split into its own registration with its own switch
  // (kbengine.codeLens.eventCallbacks); it no longer rides on the RPC lens chain's return value
  fireConfigurationChanged(): void {
    this.onDidChangeCodeLensesEmitter.fire();
  }

  dispose(): void {
    this.disposed = true;
    this.readySubscription.dispose();
    this.onDidChangeCodeLensesEmitter.dispose();
  }

  async provideCodeLenses(document: vscode.TextDocument, token?: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
    if (this.disposed || !vscode.workspace.getConfiguration('kbengine').get<boolean>('codeLens.eventCallbacks', true)) {
      return [];
    }
    const text = document.getText();
    const calls = findEventCalls(text);
    if (calls.length === 0) return [];
    const methods = [...text.matchAll(/^[ \t]*(?:async[ \t]+)?def[ \t]+(\w+)[ \t]*\(/gm)];
    const lenses: vscode.CodeLens[] = [];
    const eventsByCallback = new Map<string, string[]>();
    for (const call of calls) {
      if ((call.api !== 'addEvent' && call.api !== 'registerEvent') || !call.callback) continue;
      const events = eventsByCallback.get(call.callback) ?? [];
      if (!events.includes(call.event)) events.push(call.event);
      eventsByCallback.set(call.callback, events);
    }
    // The local callback lens comes first (a pure document face, index-independent); the listener face waits for the annotation query
    for (const method of methods) {
      const name = method[1];
      const events = eventsByCallback.get(name);
      if (!events) continue;
      const line = document.positionAt(method.index || 0).line;
      const target = document.positionAt(method.index || 0);
      const title = events.length > 3
        ? `事件回调 · ${events[0]} 等 ${events.length} 个`
        : `事件回调 · ${events.join('、')}`;
      const lineStart = new vscode.Position(line, 0);
      lenses.push(new vscode.CodeLens(new vscode.Range(lineStart, lineStart), { title, command: KBENGINE_SOURCE_REVEAL_COMMAND, arguments: [document.uri, { selection: new vscode.Range(target, target) }] }));
    }
    // RUST-004-W3: the listener face goes through the annotation query — cancel -> null only drops the listener lens (the local lens stays);
    // a failed first scan also drops the listener lens (the provider never goes wholly missing because of a cold-index failure); while not ready, partial
    // real listeners still flow (partial-real; forcing empty would drop real content), completed automatically after the ready notice.
    let marked: EventCallsMarkedQuery | null = null;
    try {
      marked = await this.sharedIndex.allEventCallsMarked(token);
    } catch {
      marked = null;
    }
    if (this.disposed) return [];
    if (marked) {
      const all = marked.calls;
      for (const call of calls.filter(c => c.api === 'emitEvent')) {
        const listeners = all.filter(item => (item.call.api === 'addEvent' || item.call.api === 'registerEvent') && item.call.event === call.event);
        if (!listeners.length) continue;
        const line = document.positionAt(call.eventOffset).line;
        const first = listeners[0];
        const target = new vscode.Position(first.line, 0);
        const lineStart = new vscode.Position(line, 0);
        lenses.push(new vscode.CodeLens(new vscode.Range(lineStart, lineStart), { title: `${listeners.length} 处监听`, command: KBENGINE_SOURCE_REVEAL_COMMAND, arguments: [vscode.Uri.file(first.file), { selection: new vscode.Range(target, target) }] }));
      }
    }
    return lenses;
  }
}
