// IDXRECON-15: the data-dict / spaceData cold-index readiness waits are lexical-gated.
//
// The first-press def chain used to await both cold indexes before its caller's lexical check,
// so every jump on a cold host (and the boot probe series) paid the readiness budget even when
// the cursor was not on a dict or spaceData key. These cases pin:
//  - a code position without a dict / spaceData access returns null without starting the index
//    (fast, no ensureStarted, no pending count);
//  - a real key access still waits (pending counted per face) and only then reports the partial set;
//  - coldIndexPendingSummary is what the health snapshot's `partial=` face prints.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';

import { coldIndexPendingSummary, recordColdIndexReadiness } from '../src/coldIndexReadiness';
import { GlobalDataDictIndex } from '../src/globalDataIndex';
import { awaitDataDictIndexReady, resolveDataDictSitesAtPosition } from '../src/languageProviders/pythonDefinition';
import { PythonClassIndex } from '../src/backend/pythonClassIndex';

const PLAIN_TEXT = 'import KBEngine\nclass Avatar:\n    hp = 1\n';

/** Minimal TextDocument over a file path with in-memory text. */
const doc = (file: string, text: string): vscode.TextDocument => {
  const lines = text.split('\n');
  return {
    uri: vscode.Uri.file(file),
    fileName: file,
    languageId: 'python',
    version: 1,
    isClosed: false,
    isDirty: false,
    lineCount: lines.length,
    eol: 1,
    getText: () => text,
    lineAt: (line: number) => ({
      lineNumber: line,
      text: lines[line] ?? '',
      range: new vscode.Range(line, 0, line, (lines[line] ?? '').length)
    }),
    positionAt: (offset: number) => new vscode.Position(0, offset),
    offsetAt: (position: vscode.Position) => position.character
  } as unknown as vscode.TextDocument;
};

describe('IDXRECON-15 cold-index lexical gate', () => {
  let root = '';
  let originalFind: typeof vscode.workspace.findFiles | undefined;
  let originalRead: typeof vscode.workspace.fs.readFile | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-cold-gate-'));
    originalFind = vscode.workspace.findFiles;
    originalRead = vscode.workspace.fs.readFile;
    vscode.workspace.fs.readFile = async uri => fs.readFileSync(uri.fsPath);
  });

  afterEach(() => {
    if (originalFind) { vscode.workspace.findFiles = originalFind; }
    if (originalRead) { vscode.workspace.fs.readFile = originalRead; }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('a code position without a dict access never starts the cold index', async () => {
    // A scan that never settles: on the old code the resolver's readiness wait would burn the budget.
    vscode.workspace.findFiles = () => new Promise<vscode.Uri[]>(() => undefined);
    const file = path.join(root, 'plain.py');
    fs.writeFileSync(file, PLAIN_TEXT);
    const index = new GlobalDataDictIndex();
    try {
      const t0 = Date.now();
      const hit = await resolveDataDictSitesAtPosition(index, doc(file, PLAIN_TEXT), new vscode.Position(2, 4), {
        isCancellationRequested: false
      } as never);
      expect(hit).toBeNull();
      // Answers from the text alone, inside the budget (a gated wait would sit the full budget out).
      expect(Date.now() - t0).toBeLessThan(200);
      expect(index.isReady).toBe(false);
    } finally {
      index.dispose();
    }
  });

  it('a real key access still waits for readiness (the gate only skips non-accesses)', async () => {
    const writer = path.join(root, 'writer.py');
    const writerText = 'import KBEngine\nKBEngine.globalData["cfg"] = 1\n';
    fs.writeFileSync(writer, writerText);
    vscode.workspace.findFiles = async () => [vscode.Uri.file(writer)];
    const index = new GlobalDataDictIndex();
    try {
      const before = coldIndexPendingSummary();
      // Offline semantics (no token): the gate passes, readiness completes, the marked result is reported.
      const hit = await resolveDataDictSitesAtPosition(index, doc(writer, writerText), new vscode.Position(1, 20), undefined);
      expect(hit).not.toBeNull();
      expect(hit?.access.dict).toBe('globalData');
      expect(index.isReady).toBe(true);
      // A ready fast path never counts pending.
      expect(coldIndexPendingSummary()).toBe(before);
      await awaitDataDictIndexReady(index, undefined);
    } finally {
      index.dispose();
    }
  });

  it('pending answers are counted per face and printed by the health snapshot', () => {
    expect(recordColdIndexReadiness('ready')).toBe('ready');
    expect(recordColdIndexReadiness('pending', 'lex-gate-probe')).toBe('pending');
    expect(recordColdIndexReadiness('cancelled', 'lex-gate-probe')).toBe('cancelled');
    expect(coldIndexPendingSummary()).toContain('lex-gate-probe=1');
    expect(recordColdIndexReadiness('pending', 'aaa-probe'));
    const summary = coldIndexPendingSummary();
    // Sorted by face, zero faces omitted.
    expect(summary).toBe('aaa-probe=1 lex-gate-probe=1');
    expect(new PythonClassIndex().getHealthSnapshot()).toContain(`partial=${summary}`);
  });
});
