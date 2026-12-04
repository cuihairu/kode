// Unified document snapshots and parse caching (PR2, review docs/review/2026-10-22 §3.1):
// VS Code's in-memory buffer is the only text source of truth — snapshot text comes only from document.getText(),
// the whole module never touches fs, and no path can let disk content overwrite an in-edit buffer.
//
// Responsibilities:
// - URI normalization: different spellings of the same file (file:///a/b.def, file://c%3A/... case/separator
//   differences) merge into one snapshot key;
// - version + text + line index: within one version, the line array split once by \r?\n is reused, eliminating
//   per-call getText().split whole-text line splitting (high-frequency paths like hover/inlay/signature gates);
// - parse state + last successfully parsed version: one version parses once; duplicate requests while parsing
//   merge into the same in-flight Promise; if new edits arrive during parsing, the old version's parse result never overwrites the new version.
//
// Version-agnostic documents (e.g. test doubles without version) are handled as "may change every time": the line
// index rebuilds each time and parsing is not cached — behavior identical to before snapshots existed, zero staleness introduced.
//
// Telemetry: document-parse events go through the PR1 instrumentation (hit/miss/duration/version), never recording user text.

import { recordLanguageServiceOperation } from '../languageServiceMetrics';
import { releaseParsedDocuments } from './defParser';
import { normalizeFileIdentity } from './pathIdentity';

/** The snapshot input face: the common subset of vscode.TextDocument and test doubles (does not import vscode) */
export interface DocumentStoreDocument {
  uri: { toString(): string; fsPath: string };
  /** The edit sequence number; doubles may lack it -> undefined (treated as uncacheable) */
  version?: number;
  getText(): string;
}

export type DocumentParseState = 'idle' | 'parsing' | 'parsed';

export interface DocumentSnapshot {
  /** The normalized snapshot key (not the raw URI spelling) */
  key: string;
  fsPath: string;
  /** The document version at snapshot construction (undefined for doubles) */
  version: number | undefined;
  /** The in-memory buffer's full text (not disk content) */
  text: string;
  /** The line-start offset table (line 0 included); lines[i] matches getText().split(/\r?\n/)[i] */
  lineStarts: number[];
  parseState: DocumentParseState;
  /** The version of the last successful parse; undefined when no parse has succeeded */
  lastGoodParseVersion: number | undefined;
}

interface StoreEntry {
  snapshot: DocumentSnapshot;
  lines: readonly string[] | null;
  /** In-flight parses (key: namespace + version; undefined versions never enter the map) */
  pending: Map<string, Promise<unknown>>;
  /** Synchronous parse cache (key: namespace + version; undefined versions are not cached) */
  syncParse: Map<string, unknown>;
}

/** URI -> snapshot key: under the file scheme normalized via fsPath (separators/drive-letter case), otherwise verbatim */
export function normalizeDocumentKey(uri: { toString(): string; fsPath: string }): string {
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(uri.toString());
  const scheme = schemeMatch?.[1]?.toLowerCase() ?? '';
  if (scheme === 'file' || scheme === '') {
    return normalizeFileIdentity(uri.fsPath);
  }
  return uri.toString();
}

const entries = new Map<string, StoreEntry>();

function entryFor(key: string): StoreEntry {
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      snapshot: {
        key,
        fsPath: '',
        version: undefined,
        text: '',
        lineStarts: [0],
        parseState: 'idle',
        lastGoodParseVersion: undefined
      },
      lines: null,
      pending: new Map(),
      syncParse: new Map()
    };
    entries.set(key, entry);
  }
  return entry;
}

function versionOf(document: DocumentStoreDocument): number | undefined {
  return typeof document.version === 'number' && Number.isFinite(document.version)
    ? document.version
    : undefined;
}

function keyOf(document: DocumentStoreDocument): string {
  return normalizeDocumentKey(document.uri);
}

function buildLines(text: string): { lineStarts: number[]; lines: string[] } {
  const lineStarts = [0];
  for (let offset = 0; offset < text.length; offset += 1) {
    const ch = text[offset];
    if (ch === '\n') {
      lineStarts.push(offset + 1);
    } else if (ch === '\r' && text[offset + 1] === '\n') {
      lineStarts.push(offset + 2);
      offset += 1;
    }
  }
  const lines: string[] = [];
  for (let index = 0; index < lineStarts.length; index += 1) {
    const start = lineStarts[index];
    const end = index + 1 < lineStarts.length ? lineStarts[index + 1] : text.length;
    // Line-end newlines are not line content (the same criteria as getText().split(/\r?\n/))
    lines.push(text.slice(start, end).replace(/\r?\n$/, ''));
  }
  return { lineStarts, lines };
}

/**
 * Memory-first update: refreshes the snapshot text and version from document.getText() (VS Code's
 * buffer). Never reads disk — "disk must not overwrite in-edit content" is guaranteed by construction,
 * not by convention; repeat calls on the same version cost nothing (reference comparison only, lines are not re-split).
 */
export function updateDocumentSnapshot(document: DocumentStoreDocument): DocumentSnapshot {
  const key = keyOf(document);
  const entry = entryFor(key);
  const version = versionOf(document);
  const text = document.getText();
  const snapshot = entry.snapshot;
  const unchanged =
    snapshot.version === version &&
    snapshot.text === text &&
    entry.lines !== null;
  if (!unchanged) {
    const built = buildLines(text);
    snapshot.version = version;
    snapshot.text = text;
    snapshot.lineStarts = built.lineStarts;
    entry.lines = built.lines;
    // Text/version changed: all old parse results are invalidated (accounted per version; cleared directly here)
    entry.syncParse.clear();
    entry.pending.clear();
    snapshot.parseState = 'idle';
    snapshot.fsPath = document.uri.fsPath;
  }
  return snapshot;
}

/**
 * The current version's line array: the same version reuses the snapshot line index; version-less doubles
 * rebuild each time (old-equivalent); a document never registered via updateDocumentSnapshot auto-creates its record on first call.
 */
export function getDocumentLines(document: DocumentStoreDocument): readonly string[] {
  const key = keyOf(document);
  const entry = entries.get(key);
  const version = versionOf(document);
  if (!entry) {
    return buildLines(document.getText()).lines;
  }
  const snapshot = entry.snapshot;
  if (snapshot.version !== version || entry.lines === null) {
    updateDocumentSnapshot(document);
    return entry.lines ?? [];
  }
  return entry.lines;
}

/** Read-only snapshot face (never triggers a text refresh; null when no record exists) */
export function peekDocumentSnapshot(document: DocumentStoreDocument): DocumentSnapshot | null {
  return entries.get(keyOf(document))?.snapshot ?? null;
}

/** Parse cache slot keys: different parse functions (def AST / future python light structures) never collide */
const parseSlot = (namespace: string, version: number): string => `${namespace}\u0000${version}`;

/**
 * Asynchronous parse cache: one version parses once; calls during parsing merge into the same
 * Promise; if the document has advanced to a new version when the parse finishes, the old result
 * is not written (the return value still goes to this caller, but the snapshot's
 * lastGoodParseVersion/parseState stays consistent with the new version).
 */
export async function getOrParseDocument<T>(
  document: DocumentStoreDocument,
  parse: (text: string) => T | Promise<T>,
  namespace = ''
): Promise<T> {
  const key = keyOf(document);
  const entry = entryFor(key);
  const snapshot = updateDocumentSnapshot(document);
  const version = snapshot.version;
  const startedAt = performance.now();
  if (version === undefined) {
    // Version-less double: the parse still runs, not cached (no document-parse record; same cost as the old behavior)
    return await parse(snapshot.text);
  }
  const slot = parseSlot(namespace, version);
  if (snapshot.lastGoodParseVersion === version && entry.syncParse.has(slot)) {
    recordLanguageServiceOperation('document-parse', performance.now() - startedAt, {
      status: 'ok',
      cacheHits: 1,
      fileKind: fileKindOf(snapshot.fsPath),
      documentVersion: version
    });
    return entry.syncParse.get(slot) as T;
  }
  const pending = entry.pending.get(slot);
  if (pending) {
    recordLanguageServiceOperation('document-parse', performance.now() - startedAt, {
      status: 'ok',
      cacheHits: 1,
      fileKind: fileKindOf(snapshot.fsPath),
      documentVersion: version
    });
    return await pending as Promise<T>;
  }
  const task = (async (): Promise<T> => {
    const parseStartedAt = performance.now();
    const result = await parse(snapshot.text);
    // Version token check: the document advanced during parsing -> the old result does not overwrite the new version's state
    const stale = snapshot.version !== version;
    if (!stale) {
      entry.syncParse.set(slot, result);
      snapshot.parseState = 'parsed';
      snapshot.lastGoodParseVersion = version;
    }
    recordLanguageServiceOperation('document-parse', performance.now() - parseStartedAt, {
      status: 'ok',
      cacheMisses: 1,
      fileKind: fileKindOf(snapshot.fsPath),
      documentVersion: version
    });
    return result;
  })();
  entry.pending.set(slot, task);
  snapshot.parseState = 'parsing';
  try {
    return await task;
  } catch (error) {
    // Failures are not cached: the snapshot returns to idle, the next call re-parses (recoverable, never stuck forever)
    if (snapshot.version === version) {
      snapshot.parseState = 'idle';
    }
    entry.pending.delete(slot);
    recordLanguageServiceOperation('document-parse', performance.now() - startedAt, {
      status: 'error',
      fileKind: fileKindOf(snapshot.fsPath),
      documentVersion: version
    });
    throw error;
  } finally {
    const current = entry.pending.get(slot);
    if (current === task) {
      entry.pending.delete(slot);
    }
  }
}

/**
 * Synchronous parse cache (the diagnostics/def AST face): a same-version hit returns directly, a miss
 * parses now and records. Version-less doubles parse fresh each time (same cost as the old behavior).
 * Returns the result + whether it was a cache hit.
 */
export function getOrParseDocumentSync<T>(
  document: DocumentStoreDocument,
  parse: (text: string) => T,
  namespace = ''
): { result: T; cacheHit: boolean } {
  const key = keyOf(document);
  const version = versionOf(document);
  if (version === undefined) {
    const result = parse(document.getText());
    recordLanguageServiceOperation('document-parse', 0, {
      status: 'ok',
      cacheMisses: 1,
      fileKind: fileKindOf(document.uri.fsPath),
      documentVersion: version
    });
    return { result, cacheHit: false };
  }
  const entry = entryFor(key);
  const snapshot = updateDocumentSnapshot(document);
  const startedAt = performance.now();
  const slot = parseSlot(namespace, version);
  if (entry.syncParse.has(slot)) {
    recordLanguageServiceOperation('document-parse', performance.now() - startedAt, {
      status: 'ok',
      cacheHits: 1,
      fileKind: fileKindOf(snapshot.fsPath),
      documentVersion: version
    });
    return { result: entry.syncParse.get(slot) as T, cacheHit: true };
  }
  const result = parse(snapshot.text);
  entry.syncParse.set(slot, result);
  snapshot.parseState = 'parsed';
  snapshot.lastGoodParseVersion = version;
  recordLanguageServiceOperation('document-parse', performance.now() - startedAt, {
    status: 'ok',
    cacheMisses: 1,
    fileKind: fileKindOf(snapshot.fsPath),
    documentVersion: version
  });
  return { result, cacheHit: false };
}

/** Document close releases: the snapshot/line index/parse caches are deleted wholesale (no memory leak) */
export function releaseDocument(document: DocumentStoreDocument | { uri: { toString(): string; fsPath: string } }): void {
  entries.delete(keyOf(document as DocumentStoreDocument));
}

/** Root removal release (IDE-RES-008): all snapshots and parse caches under that root (source text/line index/
 *  entities/def parse results) are deleted wholesale — on root removal its documents may still be open and must
 *  not stay held by long sessions; other roots are kept as-is. Same shape as releaseDocument: the next access
 *  rebuilds from an empty snapshot and re-parses. Returns the number of released snapshots. */
export function releaseDocumentsUnderRoot(rootPath: string): number {
  const normalized = normalizeFileIdentity(rootPath);
  const underRoot = (key: string): boolean =>
    key === normalized || key.startsWith(`${normalized}/`);
  let released = 0;
  const removedTexts: string[] = [];
  for (const key of [...entries.keys()]) {
    if (underRoot(key)) {
      const text = entries.get(key)?.snapshot.text;
      if (text) {
        removedTexts.push(text);
      }
      entries.delete(key);
      released += 1;
    }
  }
  // IDE-AUD-048/R2-F12: the defParser global parse cache is content-keyed; on root removal the released documents'
  // source text is evicted with them — the 8-entry/8MiB LRU budget is not treated as a release (the budget mitigates, it does not equal releasing).
  if (removedTexts.length > 0) {
    releaseParsedDocuments(removedTexts);
  }
  return released;
}

/** For tests and deactivation: clear all snapshots */
export function releaseAllDocumentSnapshots(): void {
  entries.clear();
}

/** For tests: the number of currently alive snapshots (the leak-assertion face) */
export function getStoredSnapshotCount(): number {
  return entries.size;
}

function fileKindOf(fsPath: string): string {
  const lower = fsPath.toLowerCase();
  if (lower.endsWith('.py')) { return 'python'; }
  if (lower.endsWith('.def')) { return 'def'; }
  if (lower.endsWith('entities.xml')) { return 'entities'; }
  if (lower.endsWith('types.xml')) { return 'types'; }
  if (lower.endsWith('.xml')) { return 'xml'; }
  return 'other';
}

