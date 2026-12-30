import { pythonCodeLines, isPythonCodePosition, parsePythonImports, parsePythonFile } from '../src/backend/pythonParser';
import { buildPythonCodeMask } from '../src/backend/globalDataIndexCore';
/**
 * Workspace import scan (KODE-DICTTYPE-002 / KODE-CALLARG-001 shared face).
 *
 * Regression anchors for the 2026-12-24 event-loop starvation report
 * (kodeCoreClient timers delayed ~125s, RPC circuit breakers open):
 *   R1: remove the yieldToEventLoop slicing from runWorkspaceImportScan →
 *       case 1 fails (the 0ms timer can only fire after the whole scan).
 *   R2: drop the shared importListPromise cache → case 2 fails (findFiles
 *       runs once per store instead of once per session).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { DictValueTypeStore } from '../src/dictValueTypes';
import { CallArgTypeStore } from '../src/callArgTypes';
import {
  getWorkspaceImportList,
  workspaceImportIndex,
  resetWorkspaceImportListForTests
} from '../src/workspaceImportList';

const originalFindFiles = vscode.workspace.findFiles;
const originalDocuments = vscode.workspace.textDocuments;
const stores: Array<{ reset(): void }> = [];

function makePyFiles(root: string, count: number): string[] {
  const dir = path.join(root, 'cell');
  fs.mkdirSync(dir, { recursive: true });
  const paths: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const filePath = path.join(dir, `mod${index}.py`);
    fs.writeFileSync(filePath, `from shared import CONFIG\nCONFIG["K${index}"] = ${index}\n`);
    paths.push(filePath);
  }
  return paths;
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.reset();
  }
  resetWorkspaceImportListForTests();
  vscode.workspace.findFiles = originalFindFiles;
  (vscode.workspace as { textDocuments: unknown }).textDocuments = originalDocuments;
});

describe('workspace import scan: event-loop safety + sharing', () => {
  it('1. a large scan yields to the event loop (0ms timer fires mid-scan)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsi-'));
    try {
      const paths = makePyFiles(root, 40); // 5 slices of 8 files
      vscode.workspace.findFiles = async () => paths.map(filePath => vscode.Uri.file(filePath));
      let ticked = false;
      const timer = setTimeout(() => {
        ticked = true;
      }, 0);
      try {
        const entries = await getWorkspaceImportList();
        expect(entries.length).toBe(40);
        const reverse = workspaceImportIndex();
        expect([...reverse.importers('CONFIG')]).toEqual(paths);
        reverse.remove(paths[0]);
        expect(reverse.file(paths[0])).toBeUndefined();
        expect([...reverse.importers('CONFIG')]).toHaveLength(39);
        // without the slicing yield the scan finishes in one macro-task and
        // this assertion would run BEFORE the timer ever fired
        expect(ticked).toBe(true);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('2. dict + callArg stores share ONE workspace scan (findFiles called once)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsi-'));
    try {
      const paths = makePyFiles(root, 3);
      let findFilesCalls = 0;
      vscode.workspace.findFiles = async () => {
        findFilesCalls += 1;
        return paths.map(filePath => vscode.Uri.file(filePath));
      };
      const dictStore = new DictValueTypeStore();
      const callStore = new CallArgTypeStore();
      stores.push(dictStore, callStore);
      await dictStore.ensureStarted();
      await callStore.ensureStarted();
      expect(findFilesCalls).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

it('keeps cached code masks private and only records module-level imports', () => {
  const text = 'from .other import x as y\ndef f():\n    import hidden\n    return y # y';
  const first = pythonCodeLines(text);
  first[3] = '';
  expect(isPythonCodePosition(text, 3, 11)).toBe(true);
  expect(isPythonCodePosition(text, 3, 15)).toBe(false);
  const mask = buildPythonCodeMask(text);
  mask.fill(1);
  expect(buildPythonCodeMask(text)[0]).toBe(0);
  expect(parsePythonImports(text)).toEqual(parsePythonFile(text, 'f.py').imports);
  expect([...parsePythonImports(text).keys()]).toEqual(['y']);
});
