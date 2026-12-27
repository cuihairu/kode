/**
 * Path confinement regression suite (audit 2026-12-27, user order "fix the findings above").
 *
 * Every case here locks one of the traversal findings from the audit:
 *   P0-1  managedDir ".."      -> recursive delete outside the workspace
 *   P0-2  stubDir "../x"       -> stub writes + reset deletes outside the workspace
 *   P1-3  debug.json write     -> <workspace>/../debug.json
 *   P1-4  generator outputPath -> mkdir + write outside the workspace
 *   P1-5  entity name "../../" -> file name traversal
 *   P1-6  clone audit name     -> file name traversal
 *
 * The invariant under test is always the same: a value that SPELLS a traversal (`..`) is
 * rejected (fail-closed) and nothing lands outside the directory the operation legitimately targets.
 *
 * Deliberately NOT under test as a vulnerability: an explicitly configured ABSOLUTE directory
 * (`kbengine.python.stubDir = /opt/typings`, an absolute clientSdk `outputDir`, a
 * `KBENGINE_WORKSPACE` effective root outside the open folders). Those are documented user intent —
 * package.nls + pythonStubDir.test.ts / debugConfigMultiRoot.test.ts / clientSdkGenerator.test.ts all
 * lock them — and an extension setting is not untrusted input. Over-tightening them was tried and
 * reverted; the "contract boundary" block below now pins that boundary so it stays put.
 */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { afterAll, describe, expect, it } from 'vitest';
import {
  confineAbsolutePath,
  confinePath,
  containsParentTraversal,
  isConfinedPath,
  isSafeNameSegment,
  isSafeRelativePath,
  joinConfinedPath
} from '../src/backend/pathConfine';
import {
  MANAGED_DIR_DEFAULT,
  confinedLegacyMirrorPath,
  legacyInferredMirrorPaths,
  resolveManagedDirName
} from '../src/backend/managedDir';
import {
  kbeStubDirConfined,
  managedDirPathConfined,
  resolveStubDir
} from '../src/pythonStubExport';
import {
  debugConfigPathConfined,
  ensureDebugConfig,
  managedDirPathConfinedForDebug
} from '../src/backend/debugConfigBootstrap';

// databaseWiring / activate.diagnostics are heavy modules (hundreds of transitive deps). Import
// them dynamically once and cache, and give these two describes their own generous timeout: the
// default 5s misfires as a failure when the whole suite runs concurrently under CPU contention.
let clientSdkModule: typeof import('../src/sdk-gen/clientSdkGenerator') | undefined;
const loadClientSdkGenerator = async () => (clientSdkModule ??= await import('../src/sdk-gen/clientSdkGenerator'));
let databaseWiringModule: typeof import('../src/databaseWiring') | undefined;
const loadDatabaseWiring = async () => (databaseWiringModule ??= await import('../src/databaseWiring'));
let diagnosticsModule: typeof import('../src/activate/diagnostics') | undefined;
const loadDiagnostics = async () => (diagnosticsModule ??= await import('../src/activate/diagnostics'));
const HEAVY_IMPORT_TIMEOUT = 60_000;

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-confine-test-'));
const workspace = path.join(tempRoot, 'ws', 'proj');
fs.mkdirSync(path.join(workspace, 'scripts'), { recursive: true });
fs.mkdirSync(path.join(tempRoot, 'ws', 'inferred'), { recursive: true });
fs.writeFileSync(path.join(tempRoot, 'ws', 'inferred', 'precious.py'), 'USER-DATA');

afterAll(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function listOutsideWorkspace(): string[] {
  return fs.readdirSync(path.join(tempRoot, 'ws'));
}

describe('pathConfine 基础语义', () => {
  it('拒绝 .. / 绝对路径 / 盘符 / UNC', () => {
    expect(confinePath(workspace, '..')).toBeNull();
    expect(confinePath(workspace, '../outside')).toBeNull();
    expect(confinePath(workspace, 'sub/../../outside')).toBeNull();
    expect(confinePath(workspace, '/abs/evil')).toBeNull();
    expect(confinePath(workspace, 'C:/abs/evil')).toBeNull();
    expect(confinePath(workspace, '\\\\server\\share')).toBeNull();
    expect(confinePath(workspace, '')).toBeNull();
    expect(confinePath('', 'x')).toBeNull();
  });

  it('接受工作区内的相对路径', () => {
    const confined = confinePath(workspace, 'scripts/entity_defs');
    expect(confined).not.toBeNull();
    expect(isConfinedPath(workspace, 'scripts/entity_defs')).toBe(true);
    expect(isConfinedPath(workspace, '.kbengine')).toBe(true);
    // the root itself is confined (callers decide whether that is acceptable)
    expect(confinePath(workspace, '.')).toBe(path.resolve(workspace));
  });

  it('confineAbsolutePath 只认已解析的绝对路径', () => {
    expect(confineAbsolutePath(workspace, path.join(workspace, 'a', 'b'))).not.toBeNull();
    expect(confineAbsolutePath(workspace, path.join(tempRoot, 'ws', 'inferred'))).toBeNull();
    expect(confineAbsolutePath(workspace, path.join(tempRoot, 'evil'))).toBeNull();
  });

  it('isSafeNameSegment 拒绝分隔符与穿越段', () => {
    expect(isSafeNameSegment('.kbengine')).toBe(true);
    expect(isSafeNameSegment('Avatar')).toBe(true);
    expect(isSafeNameSegment('..')).toBe(false);
    expect(isSafeNameSegment('a/b')).toBe(false);
    expect(isSafeNameSegment('a\\b')).toBe(false);
    expect(isSafeNameSegment('C:evil')).toBe(false);
    expect(isSafeNameSegment('')).toBe(false);
    expect(isSafeNameSegment('.')).toBe(false);
  });

  it('isSafeRelativePath 允许多段但拒绝 ..', () => {
    expect(isSafeRelativePath('nested/dir')).toBe(true);
    expect(isSafeRelativePath('KBEngine/__init__.pyi')).toBe(true);
    expect(isSafeRelativePath('a/../b')).toBe(false);
    expect(isSafeRelativePath('/abs')).toBe(false);
    expect(isSafeRelativePath('C:/abs')).toBe(false);
    expect(isSafeRelativePath('\\\\srv\\share')).toBe(false);
    expect(isSafeRelativePath('')).toBe(false);
  });

  it('joinConfinedPath 逐段拒绝并再次 confine', () => {
    expect(joinConfinedPath(workspace, 'a', 'b')).not.toBeNull();
    expect(joinConfinedPath(workspace, '..', 'evil')).toBeNull();
    expect(joinConfinedPath(workspace, 'a', '../../evil')).toBeNull();
    expect(joinConfinedPath(workspace, '/abs')).toBeNull();
  });
});

describe('P0-1 managedDir 穿越被拒绝', () => {
  it('resolveManagedDirName 拒绝 .. 并回退默认', () => {
    for (const hostile of ['..', '../outside', 'sub/../../outside', '/abs/evil', 'C:/abs/evil', '\\\\srv\\share']) {
      const resolved = resolveManagedDirName(hostile);
      expect(resolved.name).toBe(MANAGED_DIR_DEFAULT);
      expect(resolved.rejected).toBe(true);
      expect(resolved.rejectedRaw).toBe(hostile);
    }
  });

  it('合法值仍然原样生效（不回归）', () => {
    expect(resolveManagedDirName('.kbengine').name).toBe('.kbengine');
    expect(resolveManagedDirName('nested/dir').name).toBe('nested/dir');
    expect(resolveManagedDirName('nested/dir').rejected).toBeUndefined();
    expect(resolveManagedDirName(undefined).name).toBe(MANAGED_DIR_DEFAULT);
    expect(resolveManagedDirName('   ').name).toBe(MANAGED_DIR_DEFAULT);
  });

  it('legacy 镜像删除目标永远落在工作区内', () => {
    const before = listOutsideWorkspace();
    for (const hostile of ['..', '../inferred', 'sub/../../inferred', '/abs']) {
      expect(confinedLegacyMirrorPath(workspace, hostile)).toBeNull();
      const hits = legacyInferredMirrorPaths([workspace], hostile, candidate => fs.existsSync(candidate));
      expect(hits).toEqual([]);
    }
    // the directory outside the workspace is untouched
    expect(fs.existsSync(path.join(tempRoot, 'ws', 'inferred', 'precious.py'))).toBe(true);
    expect(listOutsideWorkspace()).toEqual(before);
  });

  it('合法的 managedDir 仍能命中真正的 legacy 目录（不回归）', () => {
    const legacyDir = path.join(workspace, '.kbengine', 'inferred');
    fs.mkdirSync(legacyDir, { recursive: true });
    const hits = legacyInferredMirrorPaths([workspace], '.kbengine', candidate => fs.existsSync(candidate));
    expect(hits).toHaveLength(1);
    expect(hits[0].replace(/\\/g, '/')).toBe(`${workspace.replace(/\\/g, '/')}/.kbengine/inferred`);
  });

  it('managedDirPathConfined / kbeStubDirConfined 拒绝穿越值', () => {
    for (const hostile of ['..', '../outside', 'C:/evil']) {
      expect(managedDirPathConfined(workspace, hostile)).toBeNull();
      expect(kbeStubDirConfined(workspace, hostile)).toBeNull();
    }
    expect(managedDirPathConfined(workspace, '.kbengine')).not.toBeNull();
    expect(kbeStubDirConfined(workspace, '.kbengine')).not.toBeNull();
  });
});

describe('P0-2 stubDir 穿越被拒绝', () => {
  it('含 .. 的配置值标记 escapesWorkspace(拒绝落盘)', () => {
    for (const hostile of ['../outside-stubs', 'a/../../outside', '${workspaceFolder}/../out']) {
      const resolved = resolveStubDir(workspace, {
        setting: hostile,
        folders: [{ fsPath: workspace, name: 'proj' }],
        env: {}
      });
      expect(resolved.escapesWorkspace).toBe(true);
      expect(containsParentTraversal(resolved.dir)).toBe(true);
    }
  });

  it('显式绝对目录是既有契约,原样采用不算穿越（不回归）', () => {
    // pythonStubDir.test.ts locks this: the `.pyi` stub root may be configured outside the workspace
    for (const legitimate of ['/opt/typings', 'C:/work/typings', '/abs/evil']) {
      const resolved = resolveStubDir(workspace, {
        setting: legitimate,
        folders: [{ fsPath: workspace, name: 'proj' }],
        env: {}
      });
      expect(resolved.escapesWorkspace).toBeUndefined();
      expect(resolved.dir.replace(/\\/g, '/')).toBe(legitimate);
      expect(resolved.userOwned).toBe(true);
    }
  });

  it('合法配置值仍然可用（不回归）', () => {
    const resolved = resolveStubDir(workspace, {
      setting: 'stubs',
      folders: [{ fsPath: workspace, name: 'proj' }],
      env: {}
    });
    expect(resolved.escapesWorkspace).toBeUndefined();
    expect(confineAbsolutePath(workspace, resolved.dir)).not.toBeNull();
  });

  it('默认约定（.kbengine/stubs）仍落在工作区内', () => {
    const resolved = resolveStubDir(workspace, { folders: [{ fsPath: workspace, name: 'proj' }], env: {} });
    expect(resolved.userOwned).toBe(false);
    expect(resolved.escapesWorkspace).toBeUndefined();
    expect(confineAbsolutePath(workspace, resolved.dir)).not.toBeNull();
  });

  it('managedDir 越界时默认桩目录被标记 escapesWorkspace（fail-closed）', () => {
    const resolved = resolveStubDir(workspace, {
      managedDir: '..',
      folders: [{ fsPath: workspace, name: 'proj' }],
      env: {}
    });
    expect(resolved.escapesWorkspace).toBe(true);
  });

  it('managedDir 合法时默认桩目录落在工作区内（不回归）', () => {
    const resolved = resolveStubDir(workspace, {
      managedDir: 'custom/kbengine',
      folders: [{ fsPath: workspace, name: 'proj' }],
      env: {}
    });
    expect(resolved.escapesWorkspace).toBeUndefined();
    expect(confineAbsolutePath(workspace, resolved.dir)).not.toBeNull();
  });
});

describe('P1-3 debug.json 写入面', () => {
  it('debugConfigPathConfined 拒绝越界 managedDir', () => {
    for (const hostile of ['..', '../out', 'C:/evil', 'sub/../../out']) {
      expect(debugConfigPathConfined(workspace, hostile)).toBeNull();
      expect(managedDirPathConfinedForDebug(workspace, hostile)).toBeNull();
    }
    expect(debugConfigPathConfined(workspace, '.kbengine')).not.toBeNull();
  });

  it('ensureDebugConfig 在 managedDir=".." 时零写入工作区外', () => {
    const root = path.join(tempRoot, 'w2', 'proj');
    fs.mkdirSync(root, { recursive: true });
    const parentDir = path.join(tempRoot, 'w2');
    const listingBefore = fs.readdirSync(parentDir);
    const result = ensureDebugConfig({
      exists: candidate => fs.existsSync(candidate),
      readFile: candidate => {
        try {
          return fs.readFileSync(candidate, 'utf8');
        } catch {
          return '';
        }
      },
      writeFile: (candidate, content) => fs.writeFileSync(candidate, content, 'utf8'),
      mkdir: dir => fs.mkdirSync(dir, { recursive: true }),
      listDir: () => [],
      log: () => undefined
    }, { workspaceFolders: [{ name: 'proj', fsPath: root }], scanRoots: [], managedDirName: '..' });
    // resolveManagedDirName falls back to the default `.kbengine`, so landing inside the workspace is correct
    expect(result.status === 'created' || result.status === 'write-failed').toBe(true);
    expect(fs.readdirSync(parentDir)).toEqual(listingBefore);
    expect(fs.existsSync(path.join(parentDir, 'debug.json'))).toBe(false);
  });

  it('ensureDebugConfig 正常路径仍然生成（不回归）', () => {
    const root = path.join(tempRoot, 'w3', 'proj');
    fs.mkdirSync(root, { recursive: true });
    const result = ensureDebugConfig({
      exists: candidate => fs.existsSync(candidate),
      readFile: candidate => {
        try {
          return fs.readFileSync(candidate, 'utf8');
        } catch {
          return '';
        }
      },
      writeFile: (candidate, content) => fs.writeFileSync(candidate, content, 'utf8'),
      mkdir: dir => fs.mkdirSync(dir, { recursive: true }),
      listDir: () => [],
      log: () => undefined
    }, { workspaceFolders: [{ name: 'proj', fsPath: root }], scanRoots: [], managedDirName: '.kbengine' });
    expect(result.status).toBe('created');
    expect(fs.existsSync(path.join(root, '.kbengine', 'debug.json'))).toBe(true);
  });
});

describe('契约边界:显式绝对目录放行,.. 穿越拒绝', () => {
  it('containsParentTraversal 只认 .. 段', () => {
    expect(containsParentTraversal('a/b/c')).toBe(false);
    expect(containsParentTraversal('/abs/path')).toBe(false);
    expect(containsParentTraversal('C:/abs/path')).toBe(false);
    expect(containsParentTraversal('..')).toBe(true);
    expect(containsParentTraversal('../x')).toBe(true);
    expect(containsParentTraversal('a/../../x')).toBe(true);
    expect(containsParentTraversal('C:/abs/../x')).toBe(true);
    expect(containsParentTraversal('')).toBe(false);
  });

  it('clientSdk outputDir 含 .. 时拒绝生成;显式绝对目录照常写入', async () => {
    const { generateClientSdkEntities } = await loadClientSdkGenerator();
    const root = path.join(tempRoot, 'sdkcase', 'proj');
    const defsDir = path.join(root, 'scripts', 'entity_defs');
    fs.mkdirSync(defsDir, { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts', 'entities.xml'), '<root>\n  <Avatar hasBase="true"/>\n</root>\n', 'utf8');
    fs.writeFileSync(path.join(defsDir, 'Avatar.def'), '<root></root>\n', 'utf8');

    const escaping = await generateClientSdkEntities(
      { languages: ['typescript'], outputDir: '../outside-sdk', overwrite: true },
      root
    );
    expect(escaping.files).toEqual([]);
    expect(fs.existsSync(path.join(tempRoot, 'sdkcase', 'outside-sdk'))).toBe(false);

    // an explicit absolute directory is caller intent and is allowed (clientSdkGenerator.test.ts locks this too)
    const absoluteOut = path.join(tempRoot, 'sdkcase', 'abs-out');
    fs.mkdirSync(absoluteOut, { recursive: true });
    await generateClientSdkEntities(
      { languages: ['typescript'], outputDir: absoluteOut, overwrite: true },
      root
    );
    expect(fs.existsSync(path.join(absoluteOut, 'Avatar.ts'))).toBe(true);
  }, HEAVY_IMPORT_TIMEOUT);
});

describe('P1-6 审计文件名穿越被拒绝', () => {
  it('resolveAuditFilePath 拒绝 .. / 分隔符 / 绝对路径 / 盘符', async () => {
    const { resolveAuditFilePath } = await loadDatabaseWiring();
    const auditDir = path.join(workspace, '.kode', 'clone-runs');
    fs.mkdirSync(auditDir, { recursive: true });
    for (const hostile of [
      '..',
      '../evil.json',
      '../../evil.json',
      'sub/evil.json',
      'sub\\evil.json',
      '/abs/evil.json',
      'C:/abs/evil.json',
      '\\\\srv\\share\\evil.json',
      ''
    ]) {
      expect(resolveAuditFilePath(auditDir, hostile)).toBeNull();
    }
    expect(resolveAuditFilePath(auditDir, undefined)).toBeNull();
    expect(resolveAuditFilePath(auditDir, null)).toBeNull();
  }, HEAVY_IMPORT_TIMEOUT);

  it('合法审计文件名仍然落在审计目录内（不回归）', async () => {
    const { resolveAuditFilePath } = await loadDatabaseWiring();
    const auditDir = path.join(workspace, '.kode', 'clone-runs');
    const resolved = resolveAuditFilePath(auditDir, 'Avatar_20261227.json');
    expect(resolved).not.toBeNull();
    expect(confineAbsolutePath(auditDir, resolved as string)).not.toBeNull();
    expect(path.dirname(resolved as string)).toBe(path.resolve(auditDir));
  }, HEAVY_IMPORT_TIMEOUT);
});

describe('P1-7 config-contract 诊断锚点越界被拒绝', () => {
  it('穿越的 finding 文件名不产生锚点（返回 null）', async () => {
    const { configContractDiagnosticRelPath } = await loadDiagnostics();
    for (const hostile of ['../evil.json', '../../evil.json', '/abs/evil.json', 'C:/abs/evil.json', 'a/../../evil.json']) {
      expect(configContractDiagnosticRelPath(hostile)).toBeNull();
    }
  }, HEAVY_IMPORT_TIMEOUT);

  it('约定名与普通相对名仍按相对路径返回（不回归,保持 Uri 身份不变）', async () => {
    const { configContractDiagnosticRelPath } = await loadDiagnostics();
    // must stay a relative path: the caller builds the URI with vscode.Uri.joinPath, and turning this
    // into an absolute path changes the separator and therefore the URI identity of published
    // diagnostics (covDiagnosticsFindings.test.ts locks exactly this)
    expect(configContractDiagnosticRelPath('debug.json')).toBe('.kbengine/debug.json');
    expect(configContractDiagnosticRelPath('settings.json')).toBe('.vscode/settings.json');
    expect(configContractDiagnosticRelPath('README.md')).toBe('README.md');
    expect(configContractDiagnosticRelPath('.vscode/settings.json')).toBe('.vscode/settings.json');
  }, HEAVY_IMPORT_TIMEOUT);
});

describe('P0-2 resetKbeStubs 越界零删除（端到端）', () => {
  it('stubDir 越界时不删除工作区外的同名文件', async () => {
    const { resetKbeStubs } = await import('../src/pythonStubExport');
    const root = path.join(tempRoot, 'resetcase', 'proj');
    fs.mkdirSync(root, { recursive: true });
    // a template-same-named file outside the workspace — before the fix, reset deleted it
    const outsideDir = path.join(tempRoot, 'resetcase', 'outside-stubs');
    fs.mkdirSync(outsideDir, { recursive: true });
    const victim = path.join(outsideDir, 'Entity.pyi');
    fs.writeFileSync(victim, 'USER-OUTSIDE-DATA');

    const deleted: string[] = [];
    const written: string[] = [];
    const deps = {
      exists: (candidate: string) => fs.existsSync(candidate),
      readFile: (candidate: string) => fs.readFileSync(candidate, 'utf8'),
      writeFile: (candidate: string, content: string) => {
        written.push(candidate);
        fs.writeFileSync(candidate, content, 'utf8');
      },
      mkdir: (dir: string) => fs.mkdirSync(dir, { recursive: true }),
      deleteFile: (candidate: string) => {
        deleted.push(candidate);
        fs.rmSync(candidate, { force: true });
      },
      listDir: (dir: string) => fs.readdirSync(dir)
    };
    const templateRoot = path.join(tempRoot, 'resetcase', 'templates');
    fs.mkdirSync(templateRoot, { recursive: true });
    fs.writeFileSync(path.join(templateRoot, 'Entity.pyi'), '# template');

    // Configuration face: point python.stubDir at an absolute directory outside the workspace and
    // then really run a reset. An absolute path is used here on purpose rather than
    // `../outside-stubs`: the latter is already marked escapesWorkspace by resolveStubDir, while an
    // absolute path is the "user intent" class — and it must likewise never be deleted by reset.
    const vscodeStub = await import('./helpers/vscodeStub');
    vscodeStub.configurationOverrides.set('kbengine', { 'python.stubDir': outsideDir.replace(/\\/g, '/') });
    vscodeStub.workspace.workspaceFolders = [
      { uri: vscodeStub.Uri.file(root.replace(/\\/g, '/')), name: 'proj', index: 0 }
    ] as never;
    const originalWarning = vscodeStub.window.showWarningMessage;
    const warnings: string[] = [];
    vscodeStub.window.showWarningMessage = (async (message: string): Promise<string> => {
      warnings.push(message);
      return '重置';
    }) as typeof originalWarning;
    try {
      const reset = await resetKbeStubs(deps, { templateRoot });

      // truly end to end: zero deletions, zero writes, not counted as reset
      expect(deleted).toEqual([]);
      expect(written).toEqual([]);
      expect(reset).toEqual([]);
      expect(fs.existsSync(victim)).toBe(true);
      expect(fs.readFileSync(victim, 'utf8')).toBe('USER-OUTSIDE-DATA');
      expect(warnings.some(line => line.includes('工作区之外'))).toBe(true);
    } finally {
      vscodeStub.window.showWarningMessage = originalWarning;
      vscodeStub.configurationOverrides.clear();
      vscodeStub.workspace.workspaceFolders = [];
    }
  });
});
