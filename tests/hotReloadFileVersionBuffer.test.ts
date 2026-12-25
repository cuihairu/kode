/**
 * HotReloadVersionTracker.read buffer fast path (2026-12-25): an open and
 * saved document answers from the buffer at zero disk IO; a dirty buffer is
 * never used for disk-digest comparison (falls back to the real disk read).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { HotReloadVersionTracker } from '../src/backend/hotReloadFileVersion';

function makeTracker(): HotReloadVersionTracker {
  return new HotReloadVersionTracker({
    store: {
      noteFileVersion: () => undefined,
      fileVersions: () => []
    } as never,
    now: () => 0
  });
}

describe('HotReloadVersionTracker.read buffer fast path', () => {
  it('open saved doc answers from the buffer; dirty buffer falls back to disk', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hrv-'));
    const originalDocs = vscode.workspace.textDocuments;
    const realRead = fs.promises.readFile;
    let reads = 0;
    (fs.promises as { readFile: typeof realRead }).readFile = async (...args: Parameters<typeof realRead>) => {
      reads += 1;
      return realRead(...args);
    };
    try {
      const file = path.join(dir, 'version.py');
      fs.writeFileSync(file, 'x=1\n');
      const doc = vscode.makeTextDocument('x=1\n', {
        fileName: file,
        languageId: 'python',
        version: 1,
        isDirty: false
      });
      (vscode.workspace as { textDocuments: unknown }).textDocuments = [doc];
      const tracker = makeTracker() as unknown as { read(file: string): Promise<string | undefined> };
      expect(await tracker.read(file)).toBe('x=1\n');
      expect(reads).toBe(0); // buffer hit: no disk read at all
      const dirty = vscode.makeTextDocument('x=99\n', {
        fileName: file,
        languageId: 'python',
        version: 2,
        isDirty: true
      });
      (vscode.workspace as { textDocuments: unknown }).textDocuments = [dirty];
      expect(await tracker.read(file)).toBe('x=1\n'); // disk truth, not the dirty buffer
      expect(reads).toBe(1); // dirty buffer forced the real disk read
    } finally {
      (fs.promises as { readFile: typeof realRead }).readFile = realRead;
      (vscode.workspace as { textDocuments: unknown }).textDocuments = originalDocs;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
