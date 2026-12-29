import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import * as os from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import {
  isExtensionGeneratedStubPath,
  managedDirDeletionRequiresRegeneration
} from '../src/backend/managedDirSelfWrites';
import { exportKbeStubs, fileSystemStubExportDeps } from '../src/pythonStubExport';
import { Uri, workspace } from './helpers/vscodeStub';

const templateRoot = join(__dirname, '..', 'typings');

describe('built-in Math module template', () => {
  it('exports the engine vector classes from the shared declarations', () => {
    const source = readFileSync(join(templateRoot, 'Math.pyi'), 'utf8');
    expect(source).toContain('"""This module is created by KBEngine!"""');
    expect(source).toContain(
      'from _kbengine_shared._vectors import Vector2 as Vector2, Vector3 as Vector3, Vector4 as Vector4'
    );
    expect(source).toContain("__all__ = ['Vector2', 'Vector3', 'Vector4']");
    expect(source).not.toMatch(/^class Vector[234]:/m);
  });

  it('keeps Math generation in the author-time template pipeline', () => {
    const source = readFileSync(join(__dirname, '..', 'scripts', 'lib', 'process-stubs.py'), 'utf8');
    expect(source).toContain("write(ROOT / 'Math.pyi'");
    expect(source).toContain('from _kbengine_shared._vectors import Vector2 as Vector2, Vector3 as Vector3, Vector4 as Vector4');
  });

  it('exports Math.pyi and its shared declarations through the real filesystem lane', async () => {
    const root = mkdtempSync(join(os.tmpdir(), 'kode-math-export-'));
    const previousFolders = workspace.workspaceFolders;
    workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'workspace', index: 0 }];
    try {
      await exportKbeStubs(fileSystemStubExportDeps, { templateRoot, silent: true });
      const stubRoot = join(root, '.kbengine', 'stubs');
      expect(existsSync(join(stubRoot, 'Math.pyi'))).toBe(true);
      expect(existsSync(join(stubRoot, 'shared', '_kbengine_shared', '_vectors.pyi'))).toBe(true);
      expect(readFileSync(join(stubRoot, 'Math.pyi'), 'utf8')).toContain(
        'from _kbengine_shared._vectors import Vector2 as Vector2, Vector3 as Vector3, Vector4 as Vector4'
      );
    } finally {
      workspace.workspaceFolders = previousFolders;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Math module managed-artifact handling', () => {
  it('recognizes Math and process-package stubs in a custom stub directory', () => {
    const stubRoots = ['/workspace/custom-stubs'];
    expect(isExtensionGeneratedStubPath('/workspace/custom-stubs/Math.pyi', stubRoots)).toBe(true);
    expect(isExtensionGeneratedStubPath('/workspace/custom-stubs/base/KBEngine/__init__.pyi', stubRoots)).toBe(true);
    expect(isExtensionGeneratedStubPath('/workspace/custom-stubs/shared/_kbengine_shared/_vectors.pyi', stubRoots)).toBe(true);
    expect(isExtensionGeneratedStubPath('/workspace/custom-stubs/user_code.py', stubRoots)).toBe(false);
  });

  it('registers the shared engine stub content provider only once', () => {
    const source = readFileSync(join(__dirname, '..', 'src', 'activate', 'infrastructure.ts'), 'utf8');
    const registrations = source.match(/registerTextDocumentContentProvider\(KBE_SCHEME/g) ?? [];
    expect(registrations).toHaveLength(1);
    expect(source).toContain('isMathStubPath(uri.path)');
  });

  it('restores a deleted managed Math.pyi only when it is still absent', () => {
    const managedRoot = '/workspace/.kbengine';
    const deletedPath = '/workspace/.kbengine/stubs/Math.pyi';
    expect(managedDirDeletionRequiresRegeneration(deletedPath, managedRoot, () => false)).toBe(true);
    expect(managedDirDeletionRequiresRegeneration(deletedPath, managedRoot, () => true)).toBe(false);
    expect(managedDirDeletionRequiresRegeneration(
      '/workspace/.kbengine/stubs/Math.pyi.kode-tmp', managedRoot, () => false
    )).toBe(false);
  });
});
