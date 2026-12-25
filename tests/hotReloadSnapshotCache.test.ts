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
});
