// The shared file snapshot read interface (IDE-SNP-001, truth source docs/kode2 design ledger IDX-07):
// the unified file-read face for the semantic loader / database schema / type registry and other derived inputs —
// "open documents first; unopened files are backfilled from disk; never demands other documents be opened".
//
// The contract (later SNP-002..010 migrate on top of this):
// - an open document (one present in vscode.workspace.textDocuments) is the text truth source:
//   content = the buffer's full text, version = the edit serial; a read never touches disk (stale disk content has no
//   path over an in-edit buffer — the same constructive guarantee as documentStore);
// - an unopened file reads disk (utf8), version = stat's mtimeMs — the disk version's identity and the
//   document version's identity are two domains distinguished by the source field, never compared cross-domain;
// - the interface offers no ability to open other documents (no openTextDocument dependency face); the read's
//   side effects are only listOpenDocuments and at most one disk read; on the default deps that read carries its
//   own fingerprint (stat-cache batch B: one stat per disk backfill), injected deps may fall back to
//   readDiskFile + statDiskFile;
// - rootId is injected by the root resolver (production = SemanticIndex.resolveRootIdForPath,
//   explicit registration order); null under an unregistered root, and the caller decides whether to accept it.
//
// Synchronous reads: the same shape as definitionWorkspace/databaseSchema's existing sync disk-read call chains,
// so consumer migrations need not change async signatures.

import * as fs from 'fs';
import * as vscode from 'vscode';
import {
  readFileUtf8SnapshotRecordedAsync,
  readFileSyncUtf8Recorded,
  readFileSyncUtf8SnapshotRecorded
} from './backend/fileReadMetrics';
import { normalizeDocumentKey } from './backend/documentStore';
import { normalizeFileIdentity } from './backend/pathIdentity';
import { getSemanticIndex } from './backend/semanticIndex';

/** The open-document input face: the common subset of vscode.TextDocument and the test stand-ins (same as documentStore) */
export interface SharedFileSnapshotDocument {
  uri: { toString(): string; fsPath: string };
  /** The edit serial; a stand-in may lack it -> undefined */
  version?: number;
  getText(): string;
}

export interface SharedFileSnapshotDeps {
  /** The open-document list (production = vscode.workspace.textDocuments) */
  listOpenDocuments(): readonly SharedFileSnapshotDocument[];
  /** The disk text read; returns null when nonexistent/unreadable */
  readDiskFile(fsPath: string): string | null;
  /**
   * Single-stat disk read (stat-cache batch B): text plus the read's own
   * freshness fingerprint, null when unreadable. When present, the disk leg
   * uses only this — the version identity comes from the read itself and
   * statDiskFile is not called (one stat per disk backfill instead of two).
   * Injected deps without it keep the readDiskFile + statDiskFile fallback.
   */
  readDiskSnapshot?(fsPath: string): { text: string; mtimeMs?: number } | null;
  /** The disk fingerprint (mtimeMs); returns null when unstatable */
  statDiskFile(fsPath: string): { mtimeMs: number } | null;
  /** The file's owning root (rootId); returns null when unregistered */
  resolveRootId(fsPath: string): string | null;
}

export interface SharedFileSnapshot {
  /** The owning root ID (a normalized root path); null under an unregistered root */
  readonly rootId: string | null;
  /** The normalized identity key (the same normalization criteria as documentStore) */
  readonly uri: string;
  /** The platform path (the document's own spelling when the document is present) */
  readonly fsPath: string;
  /** document = the edit serial (undefined for a stand-in); disk = mtimeMs */
  readonly version: number | undefined;
  readonly content: string;
  /** document = the editor buffer; disk = a disk backfill */
  readonly source: 'document' | 'disk';
}

/**
 * IDE-SNP-006: the snapshot input's version reference (a source-domain + version pair) — a derived result records the
 * consumed file's {source, version}; the consumer re-reads the same file and compares, and any drift proves staleness.
 */
export interface SharedFileVersionRef {
  readonly source: 'document' | 'disk';
  readonly version: number | undefined;
}

const defaultDeps: SharedFileSnapshotDeps = {
  listOpenDocuments: () => vscode.workspace.textDocuments,
  // IDE-MET-004: the shared snapshot layer is the unified disk-backfill mouth for semantic inputs
  // (types.xml/alias.xml/loader/schema); disk reads are accounted here; a failure (null) is not accounted.
  readDiskFile: fsPath => {
    try {
      return readFileSyncUtf8Recorded(fsPath);
    } catch {
      return null;
    }
  },
  // stat-cache batch B: the default disk leg takes text + fingerprint from one
  // shared-cache read (the same accounting criteria), so a disk backfill costs a
  // single stat; readDiskFile/statDiskFile below stay as the injected-deps fallback.
  readDiskSnapshot: fsPath => readFileSyncUtf8SnapshotRecorded(fsPath),
  statDiskFile: fsPath => {
    try {
      return fs.statSync(fsPath);
    } catch {
      return null;
    }
  },
  resolveRootId: fsPath => getSemanticIndex().resolveRootIdForPath(fsPath)
};

/**
 * IDE-NAV-004: the open documents' text list (buffer full text only, no disk backfill) — batch scan faces
 * (reference collection traversing the whole index's file set) take it once, so per-file snapshots never amplify
 * disk backfills into a full disk read. The read's only side effect is listOpenDocuments.
 */
export interface OpenDocumentText {
  fsPath: string;
  content: string;
}

export function collectOpenDocumentTexts(
  deps: SharedFileSnapshotDeps = defaultDeps
): OpenDocumentText[] {
  return deps.listOpenDocuments().map(document => ({
    fsPath: document.uri.fsPath,
    content: document.getText()
  }));
}

/**
 * RUST-003: the lightweight identity probe — takes only the {source,version} identity pair, never file content.
 * An open document = document:version (the buffer's edit serial, zero IO); unopened = disk:mtimeMs
 * (one stat); neither side present (unopened and stat failed) returns null. The identity criteria shares its
 * full source with readSharedFileSnapshot (the same deps/normalization key) — the semantic loader cache
 * uses it as in-key identity: an identity drift means re-parse, so structurally it never eats stale values
 * even without any invalidation call.
 */
export function readSharedFileSnapshotIdentity(
  fsPath: string,
  deps: SharedFileSnapshotDeps = defaultDeps
): SharedFileVersionRef | null {
  const identity = normalizeFileIdentity(fsPath);
  for (const document of deps.listOpenDocuments()) {
    if (normalizeDocumentKey(document.uri) !== identity) {
      continue;
    }
    return {
      source: 'document',
      version: typeof document.version === 'number' && Number.isFinite(document.version)
        ? document.version
        : undefined
    };
  }
  const stat = deps.statDiskFile(fsPath);
  if (stat === null) {
    return null;
  }
  return { source: 'disk', version: stat.mtimeMs };
}

/**
 * The disk leg under either dep shape (stat-cache batch B): the single-stat
 * read when readDiskSnapshot is present, else the readDiskFile + statDiskFile
 * fallback with the same two-call contract as before.
 */
function readDiskSnap(
  fsPath: string,
  deps: SharedFileSnapshotDeps
): { text: string; mtimeMs?: number } | null {
  if (deps.readDiskSnapshot) {
    return deps.readDiskSnapshot(fsPath);
  }
  const text = deps.readDiskFile(fsPath);
  if (text === null) {
    return null;
  }
  return { text, mtimeMs: deps.statDiskFile(fsPath)?.mtimeMs };
}

/**
 * Reads the shared file snapshot: open documents first (buffer full text + edit serial); unopened files are
 * backfilled from disk (utf8 text + mtimeMs); neither side present returns null. Reading never opens any document.
 */
export function readSharedFileSnapshot(
  fsPath: string,
  deps: SharedFileSnapshotDeps = defaultDeps
): SharedFileSnapshot | null {
  const identity = normalizeFileIdentity(fsPath);
  for (const document of deps.listOpenDocuments()) {
    if (normalizeDocumentKey(document.uri) !== identity) {
      continue;
    }
    return {
      rootId: deps.resolveRootId(document.uri.fsPath),
      uri: identity,
      fsPath: document.uri.fsPath,
      version: typeof document.version === 'number' && Number.isFinite(document.version)
        ? document.version
        : undefined,
      content: document.getText(),
      source: 'document'
    };
  }
  const diskSnap = readDiskSnap(fsPath, deps);
  if (diskSnap === null) {
    return null;
  }
  return {
    rootId: deps.resolveRootId(fsPath),
    uri: identity,
    fsPath,
    version: diskSnap.mtimeMs,
    content: diskSnap.text,
    source: 'disk'
  };
}

/**
 * RUST-001: the async snapshot read (the same contract as readSharedFileSnapshot; the disk backfill switched to
 * fs.promises). For **corpus-level** command faces — def md5 collection backfills every file under entity_defs
 * in full, and the sync version compresses that loop's whole-repo def loads into one blocking segment; the async
 * version lets the loop yield the host event loop between files. The buffer-first semantics are unchanged (an open
 * document stays zero-IO); the disk-version text goes through readFileUtf8Recorded (the same accounting criteria as
 * the sync entry). Single-file interaction chains (hover/schema/loader) keep the sync version; this variant serves
 * only the command-time corpus face and never changes the existing sync consumers.
 */
export async function readSharedFileSnapshotAsync(
  fsPath: string
): Promise<SharedFileSnapshot | null> {
  const identity = normalizeFileIdentity(fsPath);
  for (const document of defaultDeps.listOpenDocuments()) {
    if (normalizeDocumentKey(document.uri) !== identity) {
      continue;
    }
    return {
      rootId: defaultDeps.resolveRootId(document.uri.fsPath),
      uri: identity,
      fsPath: document.uri.fsPath,
      version: typeof document.version === 'number' && Number.isFinite(document.version)
        ? document.version
        : undefined,
      content: document.getText(),
      source: 'document'
    };
  }
  // stat-cache batch B: the fingerprint rides the recorded read (one stat);
  // the event-loop-yielding async entry is kept, only the second stat is gone.
  const diskSnap = await readFileUtf8SnapshotRecordedAsync(fsPath);
  if (diskSnap === null) {
    return null;
  }
  return {
    rootId: defaultDeps.resolveRootId(fsPath),
    uri: identity,
    fsPath,
    version: diskSnap.mtimeMs,
    content: diskSnap.text,
    source: 'disk'
  };
}
