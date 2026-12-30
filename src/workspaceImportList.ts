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
import { parsePythonFile } from './backend/pythonParser';
import { readSharedFileSnapshot } from './sharedFileSnapshot';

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

async function runWorkspaceImportScan(reverse: PythonImportIndex): Promise<WorkspaceImportEntry[]> {
  const entries: WorkspaceImportEntry[] = [];
  const uris = await vscode.workspace.findFiles(
    '**/*.py',
    '**/{node_modules,dist,out,vendor,.git,target}/**'
  );
  let sinceYield = 0;
  for (const uri of uris.slice(0, WORKSPACE_IMPORT_SCAN_MAX_FILES)) {
    if (sinceYield >= SCAN_SLICE_FILES) {
      await yieldToEventLoop(); // never starve the host during a large scan
      sinceYield = 0;
    }
    sinceYield += 1;
    const snapshot = readSharedFileSnapshot(uri.fsPath);
    if (!snapshot || snapshot.content.length > MAX_SCAN_FILE_BYTES) {
      continue;
    }
    if (!snapshot.content.includes('import')) {
      // Even modules without imports can be targets of other files.
      reverse.add(uri.fsPath, {});
      continue;
    }
    const parsed = parsePythonFile(snapshot.content, uri.fsPath);
    reverse.add(uri.fsPath, parsed);
    entries.push({
      fileKey: fileKeyOf(uri.fsPath),
      imports: parsed.imports ?? new Map()
    });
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
