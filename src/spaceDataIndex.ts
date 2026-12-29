/**
 * KSEM-DATA-06 (SEM-047) space-data read/write index — a workspace-level
 * singleton.
 *
 * Ruling to keep it separate from the three-dictionary index
 * (GlobalDataDictIndex): the latter is a multi-audit byte territory
 * (commitFile/replaceFileSites/root identity keys/the AUD-070 read-back
 * protocol), and the risk of threading a parallel table through it outweighs
 * the benefit. The spaceData key family is an engine-level identity (stored
 * per space, no process-root semantics); one workspace-wide inverted table
 * serves completion/jump/references all three faces.
 *
 * Lifecycle: the first query runs idempotent startup via ensureStarted —
 * attaching open/change/close listeners (closed documents read the on-disk
 * version back, so a closed file's contribution is never lost) + a first
 * sweep of every .py file (8-way bounded concurrent reads; a star-slash glob
 * written as a literal would close a block comment early, so no literal glob
 * is written here — the same STRUCT-05 family pitfall)
 * . v1 has no filesystem watcher (honest boundary): external processes
 * changing the disk are not tracked automatically — open documents go
 * incremental via the change event; before a query the current document is
 * self-archived and self-healed through syncDocument.
 * Switch kbengine.python.enableSpaceDataIndex (default on; when off, faces do
 * not consult the index; the diagnostics face has its own switch).
 */
import * as vscode from 'vscode';
import { findFilesAcrossRoots } from './scanRoots';
import { PY_SCAN_EXCLUDE } from './backend/pythonScanRules';
import { getKbeAliases } from './kbeModuleIndex';
import { isManagedDirSourceDocument } from './indexWatcherScope';
import {
  extractModuleIntConstantBindings,
  findKbeSpaceDataCalls,
  spaceDataFamilyKey,
  type KbeSpaceDataFn
} from './backend/spaceDataIndexCore';

/** Switch (kbengine.python.enableSpaceDataIndex, default on; wired the same way as enableDataDictIndex) */
export let spaceDataIndexEnabled = true;

export function setSpaceDataIndexEnabled(enabled: boolean): void {
  spaceDataIndexEnabled = enabled;
}

export function isSpaceDataIndexEnabled(): boolean {
  return spaceDataIndexEnabled;
}

/** Sites within a family: set = write point / get = read point / del = delete point (the fn is the kind; the engine's three functions are mutually exclusive) */
export interface SpaceDataFamilySite {
  file: string;
  /** Zero-based line */
  line: number;
  fn: KbeSpaceDataFn;
  /** Key-content column range (zero-based, quotes excluded; aligned with the call sites) */
  keyStart: number;
  keyEnd: number;
}

export interface SpaceDataFamily {
  spaceIdSignature: string;
  keySignature: string;
  sites: SpaceDataFamilySite[];
}

interface FileSpaceDataState {
  text: string;
  calls: ReturnType<typeof findKbeSpaceDataCalls>;
  intBindings: Map<string, number | null>;
}

const INITIAL_SCAN_CONCURRENCY = 8;

export class SpaceDataIndex {
  private readonly files = new Map<string, FileSpaceDataState>();
  private readonly families = new Map<string, SpaceDataFamilySite[]>();
  private started = false;
  private starting?: Promise<void>;
  private disposed = false;
  private listeners: vscode.Disposable[] = [];

  constructor(private readonly pyGlob = '**/*.py') {}

  /** On first use, sweep everything and attach listeners (idempotent; tests reset via reset). */
  async ensureStarted(): Promise<void> {
    if (this.started || this.disposed) {
      return;
    }
    const starting = this.starting ??= this.startIndex();
    try {
      await starting;
    } catch (error) {
      if (this.starting === starting) {
        this.starting = undefined;
      }
      throw error;
    }
  }

  /** Cold-index wait is cancellable (same criteria as awaitDataDictIndexReady; cancel=false stops querying). */
  async awaitReady(token?: vscode.CancellationToken): Promise<boolean> {
    if (token?.isCancellationRequested) {
      return false;
    }
    const starting = this.ensureStarted();
    if (!token || typeof token.onCancellationRequested !== 'function') {
      await starting;
      return !token?.isCancellationRequested;
    }
    let onDone: (() => void) | undefined;
    const cancelWins = new Promise<null>(resolve => {
      const d = token.onCancellationRequested(() => resolve(null));
      onDone = () => d.dispose();
    });
    try {
      const winner = await Promise.race([starting.then(() => 'ready' as const), cancelWins]);
      if (winner === null) {
        return false;
      }
      return !token.isCancellationRequested;
    } finally {
      onDone?.();
    }
  }

  private async startIndex(): Promise<void> {
    this.listeners.push(
      vscode.workspace.onDidOpenTextDocument(document => {
        if (this.isIndexable(document)) {
          this.updateFile(document.uri.fsPath, document.getText());
        }
      }),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (this.isIndexable(event.document)) {
          this.updateFile(event.document.uri.fsPath, event.document.getText());
        }
      }),
      vscode.workspace.onDidCloseTextDocument(document => {
        if (this.disposed || !this.isIndexable(document)) {
          return;
        }
        // Closed documents read the on-disk version back (same semantics as discard-on-close): the editor buffer is gone, the index lands the disk bytes
        void this.readAndIndexFile(document.uri);
      })
    );
    // Listeners attach before the sweep (the first-sweep window drops no events); open (including dirty) documents defer to the editor text
    for (const document of vscode.workspace.textDocuments) {
      if (this.isIndexable(document)) {
        this.updateFile(document.uri.fsPath, document.getText());
      }
    }
    const files = await findFilesAcrossRoots(this.pyGlob, PY_SCAN_EXCLUDE);
    if (this.disposed) {
      return;
    }
    let next = 0;
    const workers = Array.from(
      { length: Math.min(INITIAL_SCAN_CONCURRENCY, files.length) || 1 },
      async () => {
        while (next < files.length && !this.disposed) {
          await this.readAndIndexFile(files[next++]);
          // The cold sweep yields to the host: one macrotask beat per file (same as the dictionary index)
          await new Promise<void>(resolve => setImmediate(resolve));
        }
      }
    );
    await Promise.all(workers);
    if (!this.disposed) {
      this.started = true;
    }
  }

  private isIndexable(document: vscode.TextDocument): boolean {
    return !this.disposed
      && !isManagedDirSourceDocument(document)
      && document.languageId === 'python'
      && document.uri.fsPath.endsWith('.py');
  }

  private async readAndIndexFile(uri: vscode.Uri): Promise<void> {
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (this.disposed) {
        return;
      }
      this.updateFile(uri.fsPath, Buffer.from(bytes).toString('utf8'));
    } catch {
      // Read failure (deleted / unreadable): retract the contribution; never pretend the old state is still there
      this.removeFile(uri.fsPath);
    }
  }

  private removeFromFamilies(fsPath: string): void {
    for (const [key, sites] of this.families) {
      const filtered = sites.filter(site => site.file !== fsPath);
      if (filtered.length === 0) {
        this.families.delete(key);
      } else if (filtered.length !== sites.length) {
        this.families.set(key, filtered);
      }
    }
  }

  /** Incremental commit (whole-file replacement; call sites rescan everything, the family table retracts old keys and adds new ones key by key). */
  updateFile(fsPath: string, text: string): void {
    if (this.disposed) {
      return;
    }
    this.removeFromFamilies(fsPath);
    const intBindings = extractModuleIntConstantBindings(text);
    const calls = findKbeSpaceDataCalls(text, getKbeAliases(text), intBindings);
    this.files.set(fsPath, { text, calls, intBindings });
    for (const call of calls) {
      if (call.spaceIdSignature === null || call.keySignature === null) {
        continue; // Dynamic spaces / non-literal keys: no family is built (dynamic spaces are never merged into one definite object)
      }
      const key = spaceDataFamilyKey(call.spaceIdSignature, call.keySignature);
      const sites = this.families.get(key) ?? [];
      sites.push({ file: fsPath, line: call.line, fn: call.fn, keyStart: call.keyStart, keyEnd: call.keyEnd });
      this.families.set(key, sites);
    }
  }

  removeFile(fsPath: string): void {
    this.files.delete(fsPath);
    this.removeFromFamilies(fsPath);
  }

  /** Syncs the current document before a query (the editor text overrides the index; self-archived, self-healed, zero staleness). */
  syncDocument(document: vscode.TextDocument): void {
    if (this.isIndexable(document)) {
      this.updateFile(document.uri.fsPath, document.getText());
    }
  }

  /** The key family of one space (completion-face input; sorted by key signature, stable output). */
  queryFamiliesForSpace(spaceIdSignature: string): SpaceDataFamily[] {
    const out: SpaceDataFamily[] = [];
    for (const [familyKey, sites] of this.families) {
      const separator = familyKey.indexOf('\u001f');
      const sid = familyKey.slice(0, separator);
      if (sid !== spaceIdSignature) {
        continue;
      }
      out.push({ spaceIdSignature: sid, keySignature: familyKey.slice(separator + 1), sites: [...sites] });
    }
    out.sort((a, b) => (a.keySignature < b.keySignature ? -1 : a.keySignature > b.keySignature ? 1 : 0));
    return out;
  }

  /** All sites of one (spaceID, key) family (jump/references-face input). */
  queryFamilySites(spaceIdSignature: string, keySignature: string): SpaceDataFamilySite[] {
    return [...(this.families.get(spaceDataFamilyKey(spaceIdSignature, keySignature)) ?? [])];
  }

  /** Readiness annotation: an event-driven incremental index has no strict boundary of "not initially swept = not built"; the annotation face lets callers tell "not built" from "empty result". */
  get isReady(): boolean {
    return this.started && !this.disposed;
  }

  /** Annotated face: the key family of one space; content always flows out for real (partially indexed, partial-real),
   * ready is annotation only (same as the RUST-004-W2 audit: forcing an empty family would drop the real keys the
   * event-driven face has already banked; four states = not ready ready:false + partial / empty-ready ready:true + empty /
   * sweep finished ready:true + full / discarded ready:false + empty). */
  queryFamiliesForSpaceMarked(spaceIdSignature: string): { families: SpaceDataFamily[]; ready: boolean } {
    return { families: this.queryFamiliesForSpace(spaceIdSignature), ready: this.isReady };
  }

  /** Annotated face: the sites of one (spaceID, key) family; content always flows out for real, ready is annotation only. */
  queryFamilySitesMarked(spaceIdSignature: string, keySignature: string): { sites: SpaceDataFamilySite[]; ready: boolean } {
    return { sites: this.queryFamilySites(spaceIdSignature, keySignature), ready: this.isReady };
  }

  /** Test face: number of registered files. */
  fileCountForTests(): number {
    return this.files.size;
  }

  /** Test face: number of families. */
  familyCountForTests(): number {
    return this.families.size;
  }

  dispose(): void {
    this.disposed = true;
    for (const listener of this.listeners.splice(0)) {
      listener.dispose();
    }
    this.files.clear();
    this.families.clear();
    this.started = false;
    this.starting = undefined;
  }
}

let singleton: SpaceDataIndex | undefined;

export function getSpaceDataIndex(): SpaceDataIndex {
  singleton ??= new SpaceDataIndex();
  return singleton;
}

export function resetSpaceDataIndexForTests(): void {
  singleton?.dispose();
  singleton = undefined;
}
