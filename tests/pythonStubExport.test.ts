import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import * as os from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import {
  KBENGINE_STUB_TEMPLATE_RELATIVE_ROOT,
  KBE_STUB_FILE_NAME,
  KBE_STUB_GENERATED_MARKER,
  PYTHON_STUB_COPY_ENABLED_DEFAULT,
  PYTHON_STUB_COPY_SETTING,
  PYTHON_STUB_DIR_ENV,
  PYTHON_STUB_EXPORT_ENABLED_DEFAULT,
  collectKbengineStubTemplateFiles,
  exportKbeStubs,
  fileSystemStubExportDeps,
  isPathInsideRoot,
  kbeStubDir,
  kbeStubFilePath,
  kbeStubPackageInitPath,
  resetKbeStubs,
  resolveKbengineStubTemplateRoot,
  type StubExportDeps
} from '../src/pythonStubExport';
import {
  configurationOverrides,
  globalConfigurationOverrides,
  messages,
  Uri,
  windowState,
  workspace as stubWorkspace,
  workspaceState
} from './helpers/vscodeStub';

// Batch 3 (user order 2026-11-11, static templates finalized): the built-in templates (top-level
// typings/, derived from the fork typings) are copied copy-if-absent into the stub directory. Iron
// rule = zero overwrite: an existing target is not touched by a byte; overwriting only goes through
// the explicit reset and needs user confirmation. The template side uses a real tmpdir (collect
// walks the real fs), the project side is fully in-memory and never touches disk.

// -- template fixture (real tmpdir; shape is a minimal subset of the built-in typings/) --
const makeTemplateRoot = (): string => {
  const root = mkdtempSync(join(os.tmpdir(), 'kode-stub-template-'));
  mkdirSync(join(root, 'KBEngine'), { recursive: true });
  writeFileSync(join(root, 'KBEngine', '__init__.pyi'), '# init\nfrom .Entity import Entity\n');
  writeFileSync(join(root, 'KBEngine', 'Entity.pyi'), '# entity template\nclass Entity:\n    id: int\n');
  writeFileSync(join(root, 'KBEngine', 'Proxy.pyi'), '# proxy template\nclass Proxy(Entity):\n    __ACCOUNT_NAME__: str\n');
  writeFileSync(join(root, 'README.md'), '# author metadata, never copied\n');
  return root;
};

const templateRealDeps = (templateRoot: string): Pick<StubExportDeps, 'exists' | 'readFile' | 'listDir'> => ({
  exists: (candidate: string): boolean => candidate.startsWith(templateRoot) || memory.has(candidate),
  readFile: (candidate: string): string => {
    if (candidate.startsWith(templateRoot)) {
      return readFileSync(candidate, 'utf8');
    }
    const content = memory.get(candidate);
    if (content === undefined) {
      throw new Error(`ENOENT: ${candidate}`);
    }
    return content;
  },
  listDir: (dir: string): string[] => readdirSync(dir)
});

// -- in-memory fs for the project side --
const memory = new Map<string, string>();
let writes: Array<{ path: string; content: string }> = [];
let mkdirs: string[] = [];
let deleted: string[] = [];
let writeFailFor = new Set<string>();
let readFailFor = new Set<string>();

const makeDeps = (templateRoot?: string): StubExportDeps => {
  const real = templateRoot ? templateRealDeps(templateRoot) : undefined;
  return {
    exists: (candidate: string): boolean => real?.exists(candidate) ?? memory.has(candidate),
    readFile: (candidate: string): string => {
      if (readFailFor.has(candidate)) {
        throw new Error('EACCES');
      }
      if (real && candidate.startsWith(templateRoot!)) {
        return real.readFile(candidate);
      }
      const content = memory.get(candidate);
      if (content === undefined) {
        throw new Error(`ENOENT: ${candidate}`);
      }
      return content;
    },
    writeFile: (candidate: string, content: string): void => {
      if (writeFailFor.has(candidate)) {
        throw new Error('EROFS');
      }
      writes.push({ path: candidate, content });
      memory.set(candidate, content);
    },
    mkdir: (dir: string): void => {
      mkdirs.push(dir);
    },
    deleteFile: (candidate: string): void => {
      deleted.push(candidate);
      memory.delete(candidate);
    },
    // Only the template root is a real tmpdir (a real readdir is needed to collect template
    // files); the project side is a pure in-memory double and always enumerates empty. Otherwise
    // collectKbengineStubTemplateFiles would run a real readdirSync against a stub directory that
    // exists only in memory (e.g. /opt/typings), throw an ENOENT that gets swallowed, and the whole
    // lane would bail out early with "template unreadable" - leaving the assertions seeing nothing.
    listDir: (dir: string): string[] => (real && dir.startsWith(templateRoot!) ? real.listDir(dir) : [])
  };
};

const folder = (fsPath: string): vscode.WorkspaceFolder =>
  ({ uri: Uri.file(fsPath), name: fsPath.split('/').pop() ?? fsPath, index: 0 }) as vscode.WorkspaceFolder;

beforeEach(() => {
  memory.clear();
  writes = [];
  mkdirs = [];
  deleted = [];
  writeFailFor = new Set();
  readFailFor = new Set();
  messages.info.length = 0;
  messages.warning.length = 0;
  messages.error.length = 0;
  windowState.reset();
  workspaceState.reset();
  configurationOverrides.clear();
  stubWorkspace.workspaceFolders = [];
});

describe('存根路径面(kbeStubDir/kbeStubFilePath/kbeStubPackageInitPath)', () => {
  it('落在托管目录 stubs 约定下,桩包入口 KBEngine/__init__.pyi', () => {
    expect(kbeStubDir('/ws')).toBe('/ws/.kbengine/stubs');
    expect(kbeStubFilePath('/ws')).toBe('/ws/.kbengine/stubs/KBEngine.pyi');
    expect(kbeStubPackageInitPath('/ws')).toBe('/ws/.kbengine/stubs/KBEngine/__init__.pyi');
    expect(kbeStubPackageInitPath('/ws', 'mykb')).toBe('/ws/mykb/stubs/KBEngine/__init__.pyi');
  });

  it('迁移判定标记与模板相对根常量', () => {
    expect(KBE_STUB_FILE_NAME).toBe('KBEngine.pyi');
    expect(KBE_STUB_GENERATED_MARKER).toBe('# KBEngine.pyi — kode generated');
    expect(KBENGINE_STUB_TEMPLATE_RELATIVE_ROOT).toBe('typings');
    // Native fs path (path.join): backslash on Windows, forward slash on POSIX.
    // Build the expectation with join so it matches the platform separator.
    expect(resolveKbengineStubTemplateRoot('/ext')).toBe(join('/ext', KBENGINE_STUB_TEMPLATE_RELATIVE_ROOT));
  });
});

describe('collectKbengineStubTemplateFiles(内置模板清单)', () => {
  it('递归收集 .pyi,相对路径正斜杠排序,README.md 不进项目', () => {
    const root = makeTemplateRoot();
    try {
      const files = collectKbengineStubTemplateFiles(root, templateRealDeps(root) as StubExportDeps);
      expect(files).not.toBeNull();
      expect(files!.map(file => file.relativePath)).toEqual([
        'KBEngine/Entity.pyi',
        'KBEngine/Proxy.pyi',
        'KBEngine/__init__.pyi'
      ]);
      expect(files!.find(file => file.relativePath === 'KBEngine/Entity.pyi')?.content).toContain('# entity template');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('模板根缺失或无 .pyi 时返回 null(调用方如实告警)', () => {
    expect(collectKbengineStubTemplateFiles('/definitely/missing', templateRealDeps('/definitely/missing') as StubExportDeps)).toBeNull();
    const root = makeTemplateRoot();
    try {
      rmSync(join(root, 'KBEngine'), { recursive: true, force: true });
      expect(collectKbengineStubTemplateFiles(root, templateRealDeps(root) as StubExportDeps)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('RUST-009:单模板文件不可读跳过,其余照收,不炸收集链', () => {
    const root = makeTemplateRoot();
    try {
      const real = templateRealDeps(root);
      const poison = join(root, 'KBEngine', 'Entity.pyi');
      const files = collectKbengineStubTemplateFiles(root, {
        ...real,
        readFile: (candidate: string): string => {
          if (candidate === poison) {
            throw new Error('EACCES: poisoned template');
          }
          return real.readFile(candidate);
        }
      } as StubExportDeps);
      expect(files).not.toBeNull();
      expect(files!.map(file => file.relativePath)).toEqual(['KBEngine/Proxy.pyi', 'KBEngine/__init__.pyi']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('exportKbeStubs(copy-if-absent 复制)', () => {
  // The narrow stubCopy gate (default on) is forced on here via a global override: this group
  // pins the copy behavior itself; the gate's own default-on / explicit-off / manual-bypass cases
  // are pinned in their own describe below.
  beforeEach(() => {
    globalConfigurationOverrides.set('kbengine', { 'python.stubCopy': true });
  });

  it('默认设置为开', () => {
    expect(PYTHON_STUB_EXPORT_ENABLED_DEFAULT).toBe(true);
  });

  it('设置关闭时说明返回,不写任何文件;静默模式零提示', async () => {
    configurationOverrides.set('kbengine', { 'python.stubExport': false });
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = makeTemplateRoot();
    try {
      const deps = makeDeps(root);
      await exportKbeStubs(deps, { templateRoot: root });
      // master gate first: reports stubExport (the narrow gate reports stubCopy, so they differ)
      expect(messages.info[0]).toContain('stubExport');
      expect(writes).toHaveLength(0);

      await exportKbeStubs(deps, { templateRoot: root, silent: true });
      expect(messages.info).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('未打开工作区时如实说明', async () => {
    const root = makeTemplateRoot();
    try {
      await exportKbeStubs(makeDeps(root), { templateRoot: root });
      expect(messages.info[0]).toContain('未打开工作区');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('模板根缺失时告警跳过,不写任何文件', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    await exportKbeStubs(makeDeps(), { templateRoot: '/definitely/missing' });
    expect(messages.warning[0]).toContain('模板读不到');
    expect(writes).toHaveLength(0);
  });

  it('首次复制:模板全部 .pyi 落桩包目录,README 不复制,播报文件夹', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = makeTemplateRoot();
    try {
      await exportKbeStubs(makeDeps(root), { templateRoot: root });

      const writtenPaths = writes.map(write => write.path);
      expect(writtenPaths).toEqual([
        '/ws/.kbengine/stubs/KBEngine/Entity.pyi',
        '/ws/.kbengine/stubs/KBEngine/Proxy.pyi',
        '/ws/.kbengine/stubs/KBEngine/__init__.pyi'
      ]);
      expect(mkdirs).toContain('/ws/.kbengine/stubs/KBEngine');
      expect(messages.info[0]).toContain('ws');
      expect(messages.info[0]).toContain('copy-if-absent');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('copy-if-absent 铁律:目标已存在零字节动(用户魔改保留),缺的补上', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = makeTemplateRoot();
    memory.set('/ws/.kbengine/stubs/KBEngine/Entity.pyi', '# 用户魔改版 Entity\n');
    try {
      await exportKbeStubs(makeDeps(root), { templateRoot: root });

      expect(writes.map(write => write.path)).toEqual([
        '/ws/.kbengine/stubs/KBEngine/Proxy.pyi',
        '/ws/.kbengine/stubs/KBEngine/__init__.pyi'
      ]);
      expect(memory.get('/ws/.kbengine/stubs/KBEngine/Entity.pyi')).toBe('# 用户魔改版 Entity\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('托管目录旧产物迁移:带 kode 生成标记的 KBEngine.pyi 移除', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = makeTemplateRoot();
    memory.set(
      '/ws/.kbengine/stubs/KBEngine.pyi',
      `${KBE_STUB_GENERATED_MARKER}\n# 旧动态生成内容\n`
    );
    try {
      await exportKbeStubs(makeDeps(root), { templateRoot: root });

      expect(deleted).toEqual(['/ws/.kbengine/stubs/KBEngine.pyi']);
      expect(messages.info.some(line => line.includes('旧生成物'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('无标记的同名 KBEngine.pyi 是用户资产,一字节不动', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = makeTemplateRoot();
    memory.set('/ws/.kbengine/stubs/KBEngine.pyi', '# 用户手写,无 kode 标记\n');
    try {
      await exportKbeStubs(makeDeps(root), { templateRoot: root });

      expect(deleted).toHaveLength(0);
      expect(memory.get('/ws/.kbengine/stubs/KBEngine.pyi')).toBe('# 用户手写,无 kode 标记\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('用户目录(python.stubDir)不迁移:同名文件即使带标记也不碰', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    configurationOverrides.set('kbengine', { 'python.stubDir': '/user-stubs' });
    const root = makeTemplateRoot();
    memory.set('/user-stubs/KBEngine.pyi', `${KBE_STUB_GENERATED_MARKER}\n# 用户目录里的旧文件\n`);
    try {
      await exportKbeStubs(makeDeps(root), { templateRoot: root });

      expect(deleted).toHaveLength(0);
      expect(memory.get('/user-stubs/KBEngine.pyi')).toContain('用户目录里的旧文件');
      expect(writes.every(write => write.path.startsWith('/user-stubs/'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('目录不可写时告警并继续,不影响其他文件夹', async () => {
    stubWorkspace.workspaceFolders = [folder('/ro'), folder('/ok')];
    const root = makeTemplateRoot();
    writeFailFor = new Set(['/ro/.kbengine/stubs/KBEngine/Entity.pyi']);
    try {
      await exportKbeStubs(makeDeps(root), { templateRoot: root });

      expect(messages.warning[0]).toContain('ro');
      expect(messages.info[0]).toContain('ok');
      expect(memory.has('/ok/.kbengine/stubs/KBEngine/Entity.pyi')).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exports the built-in Math.pyi without overwriting a project copy', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = join(__dirname, '..', 'typings');
    const mathPath = '/ws/.kbengine/stubs/Math.pyi';
    const deps = makeDeps(root);

    await exportKbeStubs(deps, { templateRoot: root, silent: true });
    const mathWrite = writes.find(write => write.path === mathPath);
    expect(writes.map(write => write.path)).toContain(mathPath);
    expect(mathWrite?.content).toContain('from _kbengine_shared._vectors import Vector2 as Vector2, Vector3 as Vector3, Vector4 as Vector4');
    expect(mathWrite?.content).toContain("__all__ = ['Vector2', 'Vector3', 'Vector4']");

    writes = [];
    memory.set(mathPath, '# user-owned Math declarations\n');
    await exportKbeStubs(deps, { templateRoot: root, silent: true });
    expect(writes.some(write => write.path === mathPath)).toBe(false);
    expect(memory.get(mathPath)).toBe('# user-owned Math declarations\n');
  });

  it('静默模式:全程零提示,复制照做', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = makeTemplateRoot();
    try {
      await exportKbeStubs(makeDeps(root), { templateRoot: root, silent: true });

      expect(writes).toHaveLength(3);
      expect(messages.info).toHaveLength(0);
      expect(messages.warning).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('stubCopy 窄闸', () => {
  it('默认自动复制', () => {
    expect(PYTHON_STUB_COPY_SETTING).toBe('python.stubCopy');
    expect(PYTHON_STUB_COPY_ENABLED_DEFAULT).toBe(true);
    expect(PYTHON_STUB_EXPORT_ENABLED_DEFAULT).toBe(true);
  });

  it('显式关闭后，静默路径零写零提示，非静默路径说明原因', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = makeTemplateRoot();
    try {
      configurationOverrides.set('kbengine', { 'python.stubCopy': false });
      await exportKbeStubs(makeDeps(root), { templateRoot: root, silent: true });
      expect(writes).toHaveLength(0);
      expect(mkdirs).toHaveLength(0);
      expect(messages.info).toHaveLength(0);

      await exportKbeStubs(makeDeps(root), { templateRoot: root });
      expect(writes).toHaveLength(0);
      expect(messages.info[0]).toContain('stubCopy');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('零配置时自动复制', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = makeTemplateRoot();
    try {
      const copied = await exportKbeStubs(makeDeps(root), { templateRoot: root, silent: true });
      expect(copied).toEqual(['ws']);
      expect(writes).toHaveLength(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('关闭自动复制后仍可手动导出', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = makeTemplateRoot();
    try {
      configurationOverrides.set('kbengine', { 'python.stubCopy': false });
      const copied = await exportKbeStubs(makeDeps(root), { templateRoot: root, manual: true });
      expect(copied).toEqual(['ws']);
      expect(writes).toHaveLength(3);
      expect(messages.info.some(line => line.includes('复制 KBEngine 桩包'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('resetKbeStubs(显式重置,唯一覆盖通道)', () => {
  it('确认弹窗取消=零动作', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = makeTemplateRoot();
    memory.set('/ws/.kbengine/stubs/KBEngine/Entity.pyi', '# 用户魔改版\n');
    const original = vscode.window.showWarningMessage;
    vscode.window.showWarningMessage = (async (): Promise<undefined> => undefined) as typeof original;
    try {
      await resetKbeStubs(makeDeps(root), { templateRoot: root });

      expect(deleted).toHaveLength(0);
      expect(writes).toHaveLength(0);
      expect(memory.get('/ws/.kbengine/stubs/KBEngine/Entity.pyi')).toBe('# 用户魔改版\n');
    } finally {
      vscode.window.showWarningMessage = original;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('确认重置:模板集同名文件删后按模板重复制,模板外文件与用户资产不动', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = makeTemplateRoot();
    memory.set('/ws/.kbengine/stubs/KBEngine/Entity.pyi', '# 用户魔改版\n');
    memory.set('/ws/.kbengine/stubs/KBEngine/unknown_extra.pyi', '# 模板集之外\n');
    memory.set('/ws/.kbengine/stubs/KBEngine.pyi', `${KBE_STUB_GENERATED_MARKER}\n# 旧生成物\n`);
    const original = vscode.window.showWarningMessage;
    vscode.window.showWarningMessage = (async (): Promise<string> => '重置') as typeof original;
    try {
      await resetKbeStubs(makeDeps(root), { templateRoot: root });

      // template-same-named file: deleted and rebuilt
      expect(deleted).toContain('/ws/.kbengine/stubs/KBEngine/Entity.pyi');
      expect(memory.get('/ws/.kbengine/stubs/KBEngine/Entity.pyi')).toContain('# entity template');
      // outside the template set: untouched
      expect(deleted).not.toContain('/ws/.kbengine/stubs/KBEngine/unknown_extra.pyi');
      expect(memory.get('/ws/.kbengine/stubs/KBEngine/unknown_extra.pyi')).toBe('# 模板集之外\n');
      // legacy artifact: reclaimed and not rebuilt
      expect(deleted).toContain('/ws/.kbengine/stubs/KBEngine.pyi');
      expect(memory.has('/ws/.kbengine/stubs/KBEngine.pyi')).toBe(false);
      expect(messages.info[0]).toContain('重置');
    } finally {
      vscode.window.showWarningMessage = original;
      rmSync(root, { recursive: true, force: true });
    }
  });

  // -- tightened 2026-12-28 (out-of-bounds delete): reset only deletes inside the workspace --
  // The command is called "Reset" and is the only lane that deletes files, so it is also the only
  // lane that must be locked inside the workspace. When python.stubDir points outside the
  // workspace, that directory tree may be shared by other projects or hand-written by the user -
  // reset performs zero deletions and zero writes there. An external directory keeps being
  // maintained by "Export KBEngine Stubs" (copy-if-absent, never overwrites), a lane that cannot
  // lose data.

  const confirmReset = (): (() => void) => {
    const original = vscode.window.showWarningMessage;
    // fake-vscode's showWarningMessage records into messages.warning from inside the function body
    // (rather than via an external wrapper), so the double has to record too or the "honest warning"
    // assertions see nothing. Note the first entry is the confirmation dialog itself (resetKbeStubs
    // uses showWarningMessage for it) and the real skip warning comes after - assert on the shape
    // instead of treating the dialog text as the warning.
    vscode.window.showWarningMessage = (async (message: string): Promise<string> => {
      messages.warning.push(message);
      return '重置';
    }) as typeof original;
    return () => {
      vscode.window.showWarningMessage = original;
    };
  };

  /** Warnings left after dropping the confirmation dialog text (i.e. what resetKbeStubs itself reports) */
  const resetWarnings = (): string[] => messages.warning.filter(line => line.includes('跳过'));

  it('stubDir 指向工作区外(绝对路径):零删零写,工作区外同名文件原封不动,如实告警', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    configurationOverrides.set('kbengine', { 'python.stubDir': '/opt/typings' });
    const root = makeTemplateRoot();
    // a template-same-named file outside the workspace - before tightening, reset deleted it
    memory.set('/opt/typings/KBEngine/Entity.pyi', '# 外部目录里的用户文件\n');
    const restore = confirmReset();
    try {
      const reset = await resetKbeStubs(makeDeps(root), { templateRoot: root });

      expect(deleted).toEqual([]);
      expect(writes).toEqual([]);
      expect(memory.get('/opt/typings/KBEngine/Entity.pyi')).toBe('# 外部目录里的用户文件\n');
      expect(reset).toEqual([]);
      expect(resetWarnings()).toHaveLength(1);
      expect(resetWarnings()[0]).toContain('工作区之外');
      expect(resetWarnings()[0]).toContain('/opt/typings');
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stubDir 指向工作区外(环境变量 KBENGINE_STUB_DIR):同样零删零写', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const root = makeTemplateRoot();
    memory.set('/srv/shared-typings/KBEngine/Entity.pyi', '# 共享目录\n');
    const previousEnv = process.env[PYTHON_STUB_DIR_ENV];
    process.env[PYTHON_STUB_DIR_ENV] = '/srv/shared-typings';
    const restore = confirmReset();
    try {
      await resetKbeStubs(makeDeps(root), { templateRoot: root });

      expect(deleted).toEqual([]);
      expect(writes).toEqual([]);
      expect(memory.get('/srv/shared-typings/KBEngine/Entity.pyi')).toBe('# 共享目录\n');
      expect(resetWarnings()).toHaveLength(1);
      expect(resetWarnings()[0]).toContain('工作区之外');
      expect(resetWarnings()[0]).toContain('/srv/shared-typings');
    } finally {
      restore();
      if (previousEnv === undefined) {
        delete process.env[PYTHON_STUB_DIR_ENV];
      } else {
        process.env[PYTHON_STUB_DIR_ENV] = previousEnv;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stubDir 在工作区内(相对配置):重置照旧删除并重建(不回归)', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    configurationOverrides.set('kbengine', { 'python.stubDir': 'typings' });
    const root = makeTemplateRoot();
    memory.set('/ws/typings/KBEngine/Entity.pyi', '# 用户魔改版\n');
    const restore = confirmReset();
    try {
      const reset = await resetKbeStubs(makeDeps(root), { templateRoot: root });

      expect(deleted).toEqual(['/ws/typings/KBEngine/Entity.pyi']);
      expect(memory.get('/ws/typings/KBEngine/Entity.pyi')).toContain('# entity template');
      expect(reset).toEqual(['ws']);
      // a normal in-workspace reset emits no warning besides the confirmation dialog
      expect(resetWarnings()).toHaveLength(0);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stubDir 在工作区内但写成绝对路径:同样照旧重置(不回归)', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    configurationOverrides.set('kbengine', { 'python.stubDir': '/ws/shared-typings' });
    const root = makeTemplateRoot();
    memory.set('/ws/shared-typings/KBEngine/Entity.pyi', '# 用户魔改版\n');
    const restore = confirmReset();
    try {
      await resetKbeStubs(makeDeps(root), { templateRoot: root });

      expect(deleted).toEqual(['/ws/shared-typings/KBEngine/Entity.pyi']);
      expect(memory.get('/ws/shared-typings/KBEngine/Entity.pyi')).toContain('# entity template');
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('指向工作区外的重置被拒后,copy-if-absent 的导出通道仍照常服务该目录(不回归)', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    configurationOverrides.set('kbengine', { 'python.stubDir': '/opt/typings' });
    const root = makeTemplateRoot();
    const restore = confirmReset();
    try {
      await resetKbeStubs(makeDeps(root), { templateRoot: root, silent: true });
      expect(deleted).toEqual([]);

      const copied = await exportKbeStubs(makeDeps(root), { templateRoot: root, silent: true, manual: true });
      expect(copied).toEqual(['ws']);
      expect(writes.map(write => write.path).every(path => path.startsWith('/opt/typings/'))).toBe(true);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('isPathInsideRoot(重置的工作区边界判定)', () => {
  it('同一目录与其子路径判定为在工作区内', () => {
    expect(isPathInsideRoot('/ws', '/ws')).toBe(true);
    expect(isPathInsideRoot('/ws', '/ws/.kbengine/stubs')).toBe(true);
    expect(isPathInsideRoot('/ws/', '/ws/a/b/c')).toBe(true);
  });

  it('工作区外、前缀相似但不同名的目录一律判否', () => {
    expect(isPathInsideRoot('/ws', '/opt/typings')).toBe(false);
    // `/ws-other` is not a subdirectory of `/ws`: compare on the directory boundary, not a string prefix
    expect(isPathInsideRoot('/ws', '/ws-other/stubs')).toBe(false);
    expect(isPathInsideRoot('/ws', '/w')).toBe(false);
    expect(isPathInsideRoot('', '/ws/stubs')).toBe(false);
    expect(isPathInsideRoot('/ws', '')).toBe(false);
  });

  it('分隔符与盘符大小写归一后比较(windows 形态)', () => {
    expect(isPathInsideRoot('C:\\work', 'C:\\work\\typings')).toBe(true);
    expect(isPathInsideRoot('C:/work', 'c:\\work\\typings\\')).toBe(true);
    expect(isPathInsideRoot('C:/work', 'C:/work-other/x')).toBe(false);
    expect(isPathInsideRoot('\\\\srv\\share', '\\\\srv\\share\\typings')).toBe(true);
  });
});

describe('fileSystemStubExportDeps.writeFile(RUST-163 存根输出原子写)', () => {
  let dir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(os.tmpdir(), 'kode-atomic-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('成功写:内容落盘且目录零临时件残留', () => {
    const target = join(dir, 'entity_types.pyi');
    fileSystemStubExportDeps.writeFile(target, '# stub\n');
    expect(readFileSync(target, 'utf8')).toBe('# stub\n');
    expect(readdirSync(dir).filter(name => name.includes('.kode-tmp'))).toEqual([]);
  });

  it('覆盖写:rename 换名替换既有目标', () => {
    const target = join(dir, 'kbe_types.pyi');
    writeFileSync(target, '# old\n', 'utf8');
    fileSystemStubExportDeps.writeFile(target, '# new\n');
    expect(readFileSync(target, 'utf8')).toBe('# new\n');
    expect(readdirSync(dir).filter(name => name.includes('.kode-tmp'))).toEqual([]);
  });

  it('rename 故障注入:目标位被目录占住→rename 必败,抛错+零临时件残留(原子路径已接线:错误面是 rename 而非 write)', () => {
    const target = join(dir, 'KBEngine.pyi');
    mkdirSync(target);
    // the atomic write lands `<target>.kode-tmp` and then renames - the rename hits the directory
    // and reports EISDIR (the error mentions "rename"); a direct write would already fail during the
    // write phase, so this assertion pins both "writes go through a temp file plus rename" and
    // "failure cleanup leaves nothing behind".
    expect(() => fileSystemStubExportDeps.writeFile(target, '# x\n')).toThrow(/rename/);
    expect(readdirSync(dir).filter(name => name.includes('.kode-tmp'))).toEqual([]);
  });
});
