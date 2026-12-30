// KODE-DICTTYPE-002 / KODE-CALLARG-001 shared workspace import discovery.
//
// Both stores need the same reverse import knowledge (which file imports
// which module). Before this module existed, each store ran its OWN scan of
// every workspace .py file — and the loop body was fully synchronous (sync
// disk read + lezer parse per file), so one scan could block the extension
// host event loop for minutes (observed 2026-12-24: kodeCoreClient timers
// delayed by ~125s, RPC circuit breakers opening). This module fixes both
// problems at the source:
//   - ONE scan per session, shared by every consumer (the parsed import
//     tables are cached; each store only does its own cheap registration);
//   - the scan yields to the event loop every SLICE_FILES files, so hover,
//     RPC handling and timers keep running during a large scan;
//   - files over MAX_SCAN_FILE_BYTES are skipped (pathological assets), and
//     files without the substring 'import' skip the lezer parse entirely.
// Staleness is the documented boundary: the list is computed once per
// session (same as the stores' previous per-store scans); tests use
// resetWorkspaceImportListForTests() to force a fresh scan per fixture.
import * as vscode from 'vscode';
import { PythonImportIndex } from './backend/pythonImportIndex';
import { Worker } from 'worker_threads';
import * as path from 'path';
import { background } from './backend/hostResponsiveness';
import { parsePythonImports } from './backend/pythonParser';
import { readSharedFileSnapshotAsync } from './sharedFileSnapshot';

export interface WorkspaceImportEntry {
  /** Slash-normalized file path. */
  fileKey: string;
  imports: Map<string, { module: string; symbol?: string }>;
}

/** Hard cap on scanned files (config projects stay far below this). */
export const WORKSPACE_IMPORT_SCAN_MAX_FILES = 4000;
/** Skip pathological files (generated/minified assets are not import sources). */
const MAX_SCAN_FILE_BYTES = 1024 * 1024;
/** Files per event-loop slice: small enough that one slice stays sub-frame. */
const SCAN_SLICE_FILES = 8;

const fileKeyOf = (fsPath: string): string => fsPath.replace(/\\/g, '/');

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => {
    setImmediate(resolve);
  });
}

// Process one batch at a time, on a separate instance of the packaged
// parser worker. A large import scan must not queue in front of active edits.
class ImportParser {
  private worker?: Worker;
  private disabled = false;

  async parse(sources: string[]): Promise<WorkspaceImportEntry['imports'][]> {
    if (!sources.length) return [];
    if (!this.disabled) {
      try {
        if (!this.worker) {
          this.worker = new Worker(path.join(__dirname, 'pythonParserWorker.js'), {
            workerData: { role: 'imports' }
          });
          this.worker.unref();
        }
        const worker = this.worker;
        return await new Promise<WorkspaceImportEntry['imports'][]>((resolve, reject) => {
          const timer = setTimeout(() => fail(new Error('import worker timeout')), 10000);
          const cleanup = () => {
            clearTimeout(timer);
            worker.off('message', done);
            worker.off('error', fail);
            worker.off('exit', exit);
          };
          const done = (result: WorkspaceImportEntry['imports'][]) => {
            cleanup();
            if (Array.isArray(result) && result.length === sources.length && result.every(r => r instanceof Map)) resolve(result);
            else reject(new Error('invalid import worker reply'));
          };
          const fail = (e: Error) => { cleanup(); reject(e); };
          const exit = () => fail(new Error('import worker exited'));
          worker.once('message', done);
          worker.once('error', fail);
          worker.once('exit', exit);
          try { worker.postMessage(sources); } catch (e) { fail(e as Error); }
        });
      } catch {
        this.disabled = true;
        this.dispose();
      }
    }
    // Source-only hosts and failed workers retain the same binding semantics.
    const results = [];
    for (const source of sources) {
      await yieldToEventLoop();
      results.push(parsePythonImports(source));
    }
    return results;
  }

  dispose(): void {
    void this.worker?.terminate();
    this.worker = undefined;
  }
}

async function runWorkspaceImportScan(reverse: PythonImportIndex): Promise<WorkspaceImportEntry[]> {
  const entries: WorkspaceImportEntry[] = [];
  const uris = await vscode.workspace.findFiles(
    '**/*.py',
    '**/{node_modules,dist,out,vendor,.git,target,.kbengine,__pycache__,.venv}/**',
    WORKSPACE_IMPORT_SCAN_MAX_FILES
  );
  const parser = new ImportParser();
  try {
    const files = uris.slice(0, WORKSPACE_IMPORT_SCAN_MAX_FILES);
    for (let offset = 0; offset < files.length; offset += SCAN_SLICE_FILES) {
      if (offset) await yieldToEventLoop();
      const batch = files.slice(offset, offset + SCAN_SLICE_FILES);
      const snapshots = await Promise.all(batch.map(uri =>
        background.run(() => readSharedFileSnapshotAsync(uri.fsPath))));
      const inputs: { file: string; source: string }[] = [];
      for (const snapshot of snapshots) {
        if (!snapshot || snapshot.content.length > MAX_SCAN_FILE_BYTES) continue;
        if (!snapshot.content.includes('import')) reverse.add(snapshot.fsPath, {});
        else inputs.push({ file: snapshot.fsPath, source: snapshot.content });
      }
      const tables = await parser.parse(inputs.map(input => input.source));
      inputs.forEach(({ file }, i) => {
        const imports = tables[i];
        reverse.add(file, { imports });
        entries.push({ fileKey: fileKeyOf(file), imports });
      });
    }
  } finally {
    parser.dispose();
  }
  return entries;
}

let reverse = new PythonImportIndex();

/** Non-blocking view; never start or await discovery from a navigation request. */
export function workspaceImportIndex(): PythonImportIndex { return reverse; }

let importListPromise: Promise<WorkspaceImportEntry[]> | null = null;

/** The shared, event-loop-friendly scan. Every caller gets the same promise;
 * the heavy discovery/parse work happens exactly once per session. */
export function getWorkspaceImportList(): Promise<WorkspaceImportEntry[]> {
  if (!importListPromise) {
    importListPromise = runWorkspaceImportScan(reverse);
  }
  return importListPromise;
}

/** Test-only: drop the shared scan so the next consumer re-scans its own
 * fixture (store.reset() calls this; production never resets). */
export function resetWorkspaceImportListForTests(): void {
  importListPromise = null;
  reverse = new PythonImportIndex();
}
