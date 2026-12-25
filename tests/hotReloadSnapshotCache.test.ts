/**
 * Hot-reload snapshot read through the shared stat-validated text cache
 * (2026-12-25): repeated reads of an unchanged file skip disk IO, and a
 * content change (size/mtime fingerprint) invalidates honestly.
 *
 * prove-red perturbation (restore after each run):
 *   R1: remove readThroughAsync from readScriptSnapshot (back to raw reads) →
 *       case 1 fails (the second snapshot performs a second disk read).
 */
import { describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { readScriptSnapshotForTests } from '../src/hotReload';
import { getSharedFileTextCache } from '../src/backend/sharedFileTextCache';

const FILE = '/demo/hot/a.py';

describe('hot reload snapshot cache', () => {
  it('1. unchanged file: second snapshot is a cache hit (no second disk read)', async () => {
    const originalRead = vscode.workspace.fs.readFile;
    let reads = 0;
    vscode.workspace.fs.readFile = async uri => {
      reads += 1;
      return originalRead(uri);
    };
    try {
      await vscode.workspace.fs.writeFile(vscode.Uri.file(FILE), new TextEncoder().encode('x=1\n'));
      getSharedFileTextCache().clear();
      const first = await readScriptSnapshotForTests(FILE);
      expect(first?.content).toBe('x=1\n');
      expect(reads).toBe(1);
      const second = await readScriptSnapshotForTests(FILE);
      expect(second?.content).toBe('x=1\n');
      expect(second?.hash).toBe(first?.hash);
      expect(reads).toBe(1); // stat-validated hit: no new disk read
      // content change flips the size fingerprint (fake stat has no mtime, so
      // use a different length to force a fresh read)
      await vscode.workspace.fs.writeFile(vscode.Uri.file(FILE), new TextEncoder().encode('x=22\n'));
      const third = await readScriptSnapshotForTests(FILE);
      expect(third?.content).toBe('x=22\n');
      expect(third?.hash).not.toBe(first?.hash);
      expect(reads).toBe(2);
    } finally {
      vscode.workspace.fs.readFile = originalRead;
      getSharedFileTextCache().clear();
    }
  });
  it('2. open saved document reads from the buffer (zero disk IO); dirty falls back to disk', async () => {
    const originalRead = vscode.workspace.fs.readFile;
    const originalDocs = vscode.workspace.textDocuments;
    let reads = 0;
    vscode.workspace.fs.readFile = async uri => {
      reads += 1;
      return originalRead(uri);
    };
    try {
      const file = '/demo/hot/buffer.py';
      await vscode.workspace.fs.writeFile(vscode.Uri.file(file), new TextEncoder().encode('x=42\n'));
      const doc = vscode.makeTextDocument('x=42\n', {
        fileName: file,
        languageId: 'python',
        version: 3,
        isDirty: false
      });
      (vscode.workspace as { textDocuments: unknown }).textDocuments = [doc];
      getSharedFileTextCache().clear();
      const snap = await readScriptSnapshotForTests(file);
      expect(snap?.content).toBe('x=42\n');
      expect(reads).toBe(0); // buffer hit: no disk read at all
      // a dirty buffer is NOT the on-disk truth: the saved disk content wins
      const dirty = vscode.makeTextDocument('x=99\n', {
        fileName: file,
        languageId: 'python',
        version: 4,
        isDirty: true
      });
      (vscode.workspace as { textDocuments: unknown }).textDocuments = [dirty];
      const dirtySnap = await readScriptSnapshotForTests(file);
      expect(dirtySnap?.content).toBe('x=42\n'); // disk content, not the dirty buffer
      // the buffer fast path bypasses the cache, so this is the FIRST disk read
      expect(reads).toBe(1);
      // different-length on-disk content flips the fingerprint -> fresh disk read
      await vscode.workspace.fs.writeFile(vscode.Uri.file(file), new TextEncoder().encode('x=42-longer\n'));
      const fresh = await readScriptSnapshotForTests(file);
      expect(fresh?.content).toBe('x=42-longer\n');
      expect(reads).toBe(2);
    } finally {
      vscode.workspace.fs.readFile = originalRead;
      (vscode.workspace as { textDocuments: unknown }).textDocuments = originalDocs;
      getSharedFileTextCache().clear();
    }
  });
});
