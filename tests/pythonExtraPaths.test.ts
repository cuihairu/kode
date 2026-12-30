import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  hasExplicitPythonDiagnosticMode,
  PYTHON_DIAG_SEVERITY_OVERRIDES_SETTING,
  PYTHON_DIAGNOSTIC_MODE_DEFAULT,
  PYTHON_DIAGNOSTIC_MODE_SETTING,
  PYTHON_EXTRA_PATHS_MANAGED_KEY,
  PYTHON_EXTRA_PATHS_SETTING,
  PYTHON_STUB_PATH_MANAGED_KEY,
  PYTHON_STUB_PATH_SETTING,
  normalizeExtraPath,
  planPythonExtraPaths,
  pythonScriptRootCandidates,
  pythonScriptRootCandidateTries,
  syncPythonExtraPaths,
  toWorkspaceFolderVar,
  WORKSPACE_FOLDER_VAR
} from '../src/pythonExtraPaths';
import {
  configurationOverrides,
  defaultConfigurationOverrides,
  defaultLanguageConfigurationOverrides,
  folderConfigurationOverrides,
  globalConfigurationOverrides,
  languageConfigurationOverrides,
  messages,
  Uri,
  window,
  windowState,
  workspace as stubWorkspace,
  workspaceConfigurationOverrides,
  workspaceState
} from './helpers/vscodeStub';

// 功能差距盘点 G1(docs/reference-feature-gap.md):把 scripts 根写进
// python.analysis.extraPaths,让 Python 扩展(Pylance)解析 import KBEngine。
// 纯计划段(normalize/candidates/plan)注入 exists/listSubdirs 不碰真 fs;
// 同步段走替身 workspace.updateWorkspaceConfiguration 记账。
//
// CFG-02:生成的条目一律 ${workspaceFolder} 变量形态(工作区可移植),
// 存量绝对路径带工作区前缀的自动迁移;CFG-03:显式写
// python.analysis.stubPath=${workspaceFolder}/.kbengine/stubs;CFG-04:键级合并
// python.analysis.diagnosticSeverityOverrides 压 reportMissingModuleSource=none
// (C++ 内嵌模块磁盘上无 .py 源,提示是嵌入模块常态噪声)。

const memento = new Map<string, unknown>();

const makeContext = (): vscode.ExtensionContext =>
  ({
    subscriptions: [],
    workspaceState: {
      get: <T>(key: string): T | undefined => memento.get(key) as T | undefined,
      update: async (key: string, value: unknown): Promise<void> => {
        memento.set(key, value);
      }
    }
  }) as unknown as vscode.ExtensionContext;

describe('normalizeExtraPath(extraPaths 条目规范化)', () => {
  it('只剥尾部分隔符并丢弃空串', () => {
    expect(normalizeExtraPath('/ws/scripts/')).toBe('/ws/scripts');
    expect(normalizeExtraPath('/ws/assets\\scripts\\')).toBe('/ws/assets\\scripts');
    expect(normalizeExtraPath('')).toBe('');
  });

  it('Windows 盘符根的尾分隔符保留一层', () => {
    expect(normalizeExtraPath('C:\\')).toBe('C:');
    expect(normalizeExtraPath('C:\\scripts\\\\')).toBe('C:\\scripts');
  });
});

describe('pythonScriptRootCandidates(scripts 根发现)', () => {
  const exists = (paths: string[]) => (candidate: string): boolean => paths.includes(candidate);

  it('与 entityMapping 同口径的三条工作区前缀,只在存在时入选', () => {
    const roots = pythonScriptRootCandidates('/ws', {
      exists: exists(['/ws/scripts']),
      listSubdirs: () => []
    });

    expect(roots).toEqual(['/ws/scripts']);
  });

  it('一级 *_assets 目录(批129 约定)的 scripts 也入选', () => {
    const roots = pythonScriptRootCandidates('/repo', {
      exists: exists(['/repo/server_assets/scripts', '/repo/flyff_assets/scripts']),
      listSubdirs: () => ['flyff_assets', 'node_modules', 'src']
    });

    expect(roots).toEqual(['/repo/server_assets/scripts', '/repo/flyff_assets/scripts']);
  });

  it('kbengine.assetsRoot 显式配置的自定义根(非约定布局)入选,落空即弃(K-ASSETSROOT-INFER-001)', () => {
    const assetsRoot = '/opt/mygame/assetpack';
    const roots = pythonScriptRootCandidates('/ws', {
      exists: exists(['/opt/mygame/assetpack/scripts']),
      listSubdirs: () => []
    }, assetsRoot);

    expect(roots).toEqual(['/opt/mygame/assetpack/scripts']);
    // The same layout with nothing on disk stays out (no phantom entries).
    const absent = pythonScriptRootCandidates('/ws', {
      exists: () => false,
      listSubdirs: () => []
    }, assetsRoot);

    expect(absent).toEqual([]);
  });

  it('配置根与约定候选同路径时去重,tries 清单保留全部尝试位(诚实日志面)', () => {
    const tries = pythonScriptRootCandidateTries('/ws', {
      exists: exists(['/ws/scripts']),
      listSubdirs: () => ['game_assets']
    }, '/ws/game_assets');

    expect(tries).toEqual([
      '/ws/scripts',
      '/ws/assets/scripts',
      '/ws/server_assets/scripts',
      '/ws/game_assets/scripts'
    ]);
    expect(pythonScriptRootCandidates('/ws', {
      exists: exists(['/ws/scripts']),
      listSubdirs: () => ['game_assets']
    }, '/ws/game_assets')).toEqual(['/ws/scripts']);
  });

  it('未配置 assetsRoot 时 tries 清单与旧四约定口径一致(回归护栏)', () => {
    expect(pythonScriptRootCandidateTries('/ws', { exists: () => false, listSubdirs: () => [] }))
      .toEqual(['/ws/scripts', '/ws/assets/scripts', '/ws/server_assets/scripts']);
    expect(pythonScriptRootCandidateTries('/ws', { exists: () => false, listSubdirs: () => [] }, '  '))
      .toEqual(['/ws/scripts', '/ws/assets/scripts', '/ws/server_assets/scripts']);
  });
});

describe('planPythonExtraPaths(只管理自己那一段)', () => {
  const deps = { exists: (): boolean => true, listSubdirs: (): string[] => [] };

  it('assetsRoot 配置根与 infer 同口径:同样入选管理段,落空即弃(K-ASSETSROOT-INFER-001)', () => {
    const onlyConfiguredRoot = {
      exists: (candidate: string): boolean => candidate === '/opt/mygame/assetpack/scripts',
      listSubdirs: (): string[] => []
    };
    const withRoot = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths: [],
      previouslyManaged: [],
      deps: onlyConfiguredRoot,
      assetsRoot: '/opt/mygame/assetpack'
    });

    expect(withRoot.managedPaths).toEqual(['/opt/mygame/assetpack/scripts']);
    const withoutRoot = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths: [],
      previouslyManaged: [],
      deps
    });

    expect(withoutRoot.managedPaths).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts'
    ]);
  });

  it('首次同步:发现的根全部追加在用户手填段之后,条目为 ${workspaceFolder} 变量形态(CFG-02)', () => {
    const plan = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths: ['/user/lib'],
      previouslyManaged: [],
      deps
    });

    expect(plan.managedPaths).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts'
    ]);
    expect(plan.nextPaths).toEqual([
      '/user/lib',
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts'
    ]);
    expect(plan.changed).toBe(true);
  });

  it('再同步:发现结果不变时不重复写(changed=false)', () => {
    const first = planPythonExtraPaths({ workspaceRoot: '/ws', currentPaths: [], previouslyManaged: [], deps });
    const second = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths: first.nextPaths,
      previouslyManaged: first.managedPaths,
      deps
    });

    expect(second.changed).toBe(false);
    expect(second.nextPaths).toEqual(first.nextPaths);
  });

  it('用户手填的路径永不被动,上次管理的失效根被替换', () => {
    const plan = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths: ['/user/lib', '/old/gone/scripts'],
      previouslyManaged: ['/old/gone/scripts'],
      deps
    });

    expect(plan.nextPaths).toContain('/user/lib');
    expect(plan.nextPaths).not.toContain('/old/gone/scripts');
    expect(plan.managedPaths).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts'
    ]);
  });

  it('尾分隔符差异不影响相等判断,空串条目被丢弃', () => {
    const plan = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths: [
        '${workspaceFolder}/scripts/',
        '${workspaceFolder}/assets/scripts/',
        '${workspaceFolder}/server_assets/scripts/',
        ''
      ],
      previouslyManaged: [
        '${workspaceFolder}/scripts',
        '${workspaceFolder}/assets/scripts',
        '${workspaceFolder}/server_assets/scripts'
      ],
      deps: { exists: (): boolean => true, listSubdirs: (): string[] => [] }
    });

    expect(plan.changed).toBe(false);
    expect(plan.nextPaths).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts'
    ]);
  });

  it('根全不存在时管理段为空,只剩用户段', () => {
    const plan = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths: ['/user/lib'],
      previouslyManaged: [],
      deps: { exists: (): boolean => false, listSubdirs: () => ['not_assets'] }
    });

    expect(plan.managedPaths).toEqual([]);
    expect(plan.nextPaths).toEqual(['/user/lib']);
    expect(plan.changed).toBe(false);
  });

  it('extraManaged(G2 存根目录)追加在发现根之后,用户段仍最前', () => {
    const plan = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths: ['/user/lib'],
      previouslyManaged: [],
      extraManaged: ['/ws/.kbengine/stubs'],
      deps
    });

    expect(plan.managedPaths).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts',
      '${workspaceFolder}/.kbengine/stubs'
    ]);
    expect(plan.nextPaths).toEqual([
      '/user/lib',
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts',
      '${workspaceFolder}/.kbengine/stubs'
    ]);
    expect(plan.changed).toBe(true);
  });

  it('极简装配输入:previouslyManaged 缺省按空管理段处理', () => {
    const plan = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths: [],
      previouslyManaged: undefined as unknown as readonly string[],
      deps
    });

    expect(plan.managedPaths).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts'
    ]);
    expect(plan.changed).toBe(true);
  });

  it('用户手填与发现重复的路径只保留一份', () => {
    const plan = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths: ['/ws/scripts'],
      previouslyManaged: [],
      deps
    });

    expect(plan.nextPaths).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts'
    ]);
  });

  it.each([
    [['.kbengine/stubs'], [], '.kbengine/stubs'],
    [['${workspaceFolder}/.kbengine/stubs'], [], '${workspaceFolder}/.kbengine/stubs'],
    [['${workspaceFolder}/.kbengine/stubs', '.kbengine/stubs'], ['${workspaceFolder}/.kbengine/stubs'], '.kbengine/stubs']
  ])('保留等价存根路径的现有写法', (currentPaths, previouslyManaged, expected) => {
    const plan = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths,
      previouslyManaged,
      extraManaged: ['/ws/.kbengine/stubs'],
      deps: { exists: () => false, listSubdirs: () => [] }
    });
    expect(plan.nextPaths).toEqual([expected]);
    expect(plan.managedPaths).toEqual([]);
    expect(plan.changed).toBe(currentPaths.length > 1);
  });
});

describe('planPythonExtraPaths(存量绝对路径迁移,CFG-02)', () => {
  it('带工作区前缀的存量绝对路径(含上次管理段)自动迁移为 ${workspaceFolder} 形态并触发重写', () => {
    const plan = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths: ['/ws/scripts/', '/ws/flyff_assets/scripts'],
      previouslyManaged: ['/ws/scripts'],
      deps: { exists: (): boolean => true, listSubdirs: (): string[] => ['flyff_assets'] }
    });

    expect(plan.nextPaths).toEqual([
      '${workspaceFolder}/flyff_assets/scripts',
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts'
    ]);
    // 现值仍是绝对形态:与变量形态的 next 不同,必须写一次完成迁移
    expect(plan.changed).toBe(true);
  });

  it('无工作区前缀的绝对路径不可替换,原样保留(交配置契约诊断报)', () => {
    const plan = planPythonExtraPaths({
      workspaceRoot: '/ws',
      currentPaths: ['/opt/kbe/typings', 'C:\\kbengine\\libs'],
      previouslyManaged: [],
      deps: { exists: (): boolean => false, listSubdirs: (): string[] => [] }
    });

    expect(plan.nextPaths).toEqual(['/opt/kbe/typings', 'C:\\kbengine\\libs']);
    expect(plan.managedPaths).toEqual([]);
    expect(plan.changed).toBe(false);
  });

  it('toWorkspaceFolderVar:POSIX/Windows 前缀替换与不匹配原样透传', () => {
    expect(toWorkspaceFolderVar('/home/u/proj/scripts', '/home/u/proj')).toBe('${workspaceFolder}/scripts');
    expect(toWorkspaceFolderVar('D:\\kbengine\\scripts', 'd:\\kbengine')).toBe('${workspaceFolder}/scripts');
    expect(toWorkspaceFolderVar('/home/u/proj', '/home/u/proj')).toBe('${workspaceFolder}');
    // 前缀不匹配(同前缀不同目录)不替换
    expect(toWorkspaceFolderVar('/home/u/proj2/scripts', '/home/u/proj')).toBe('/home/u/proj2/scripts');
    // 已是变量形态/相对路径不动
    expect(toWorkspaceFolderVar('${workspaceFolder}/scripts', '/ws')).toBe('${workspaceFolder}/scripts');
    expect(toWorkspaceFolderVar('../kbe/typings', '/ws')).toBe('../kbe/typings');
  });
});

describe('syncPythonExtraPaths(装配层)', () => {
  beforeEach(() => {
    messages.info.length = 0;
    messages.warning.length = 0;
    messages.error.length = 0;
    windowState.reset();
    workspaceState.reset();
    memento.clear();
  });

  it('设置关闭时说明并返回,不写任何配置', async () => {
    configurationOverrides.set('kbengine', { 'python.extraPathsSync': false });
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    });

    expect(messages.info[0]).toContain('已关闭');
    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(0);
    stubWorkspace.workspaceFolders = [];
  });

  it('assetsRoot 目录随装配链落进 pyrightconfig.json extraPaths(PYRIGHT-ASSETS-001)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-extra-assets-'));
    try {
      fs.mkdirSync(path.join(root, 'scripts/base'), { recursive: true });
      fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
      // Process-mode gate: the pyrightconfig.json is only written when the
      // base-role stub package exists on disk.
      fs.mkdirSync(path.join(root, '.kbengine/stubs/base/KBEngine'), { recursive: true });
      fs.writeFileSync(path.join(root, '.kbengine/stubs/base/KBEngine/__init__.pyi'), '# role stub');
      stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
      configurationOverrides.set('kbengine', { assetsRoot: path.join(root, 'assets') });

      await syncPythonExtraPaths(makeContext());

      const config = JSON.parse(
        fs.readFileSync(path.join(root, 'pyrightconfig.json'), 'utf8')
      ) as { extraPaths?: string[] };
      expect(config.extraPaths).toContain('assets');
      expect(config.extraPaths).toContain('scripts');
    } finally {
      configurationOverrides.delete('kbengine');
      stubWorkspace.workspaceFolders = [];
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('未打开工作区时如实说明', async () => {
    stubWorkspace.workspaceFolders = [];

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    });

    expect(messages.info[0]).toContain('未打开工作区');
  });

  it('同名跨角色模块如实播报且合并列表不含角色目录(IDE-PRJ-006)', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    await syncPythonExtraPaths(makeContext(), {
      exists: (candidate: string): boolean =>
        ['/ws/scripts', '/ws/scripts/base', '/ws/scripts/cell'].includes(candidate),
      listSubdirs: (): string[] => [],
      listPyFiles: (dir: string): string[] =>
        dir === '/ws/scripts/base' ? ['Avatar.py'] : dir === '/ws/scripts/cell' ? ['Avatar.py', 'Monster.py'] : []
    });

    // 写入的合并列表只有 scripts 根,base/cell 角色目录不在其中(CFG-02 变量形态)
    const written = workspaceState.workspaceConfigurationUpdates.find(
      entry => entry.key === PYTHON_EXTRA_PATHS_SETTING
    );
    expect(written?.value).toEqual(['${workspaceFolder}/scripts']);
    // 播报点名同名模块与隔离口径
    const collisionMessage = messages.info.find(message => message.includes('同名模块'));
    expect(collisionMessage).toContain('Avatar');
    expect(collisionMessage).toContain('不会因顺序跨角色误解析');
  });

  it('写 WorkspaceFolder 级配置并记忆管理段,第二次同步零写入(CFG-02 变量形态 + CFG-03 stubPath + CFG-04 噪声压制)', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    const deps = { exists: (): boolean => true, listSubdirs: (): string[] => [] };
    const context = makeContext();

    await syncPythonExtraPaths(context, deps);

    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(4);
    expect(workspaceState.workspaceConfigurationUpdates[0]).toEqual({
      key: PYTHON_EXTRA_PATHS_SETTING,
      value: [
        '${workspaceFolder}/scripts',
        '${workspaceFolder}/assets/scripts',
        '${workspaceFolder}/server_assets/scripts',
        '${workspaceFolder}/.kbengine/stubs'
      ],
      scope: vscode.ConfigurationTarget.WorkspaceFolder,
      folder: stubWorkspace.workspaceFolders[0]
    });
    // CFG-03:同一轮同步显式写 python.analysis.stubPath(默认约定目录)
    expect(workspaceState.workspaceConfigurationUpdates[1]).toEqual({
      key: PYTHON_STUB_PATH_SETTING,
      value: '${workspaceFolder}/.kbengine/stubs',
      scope: vscode.ConfigurationTarget.WorkspaceFolder,
      folder: stubWorkspace.workspaceFolders[0]
    });
    // CFG-04:同一轮同步键级合并压 reportMissingModuleSource=none
    expect(workspaceState.workspaceConfigurationUpdates[2]).toEqual({
      key: PYTHON_DIAG_SEVERITY_OVERRIDES_SETTING,
      value: { reportMissingModuleSource: 'none' },
      scope: vscode.ConfigurationTarget.WorkspaceFolder,
      folder: stubWorkspace.workspaceFolders[0]
    });
    expect(workspaceState.workspaceConfigurationUpdates[3]).toEqual({
      key: PYTHON_DIAGNOSTIC_MODE_SETTING,
      value: PYTHON_DIAGNOSTIC_MODE_DEFAULT,
      scope: vscode.ConfigurationTarget.WorkspaceFolder,
      folder: stubWorkspace.workspaceFolders[0]
    });
    const managedKey = `${PYTHON_EXTRA_PATHS_MANAGED_KEY}:/ws`;
    expect(memento.get(managedKey)).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts',
      '${workspaceFolder}/.kbengine/stubs'
    ]);
    expect(memento.get(`${PYTHON_STUB_PATH_MANAGED_KEY}:/ws`)).toBe('${workspaceFolder}/.kbengine/stubs');
    expect(messages.info[0]).toContain('ws');

    workspaceState.workspaceConfigurationUpdates.length = 0;
    await syncPythonExtraPaths(context, deps);
    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(0);
    stubWorkspace.workspaceFolders = [];
  });

  it('extraPaths 配置值不是数组时按空处理,不炸', async () => {
    configurationOverrides.set('python', { 'analysis.extraPaths': 'oops' });
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    });

    expect(workspaceState.workspaceConfigurationUpdates[0].value).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts',
      '${workspaceFolder}/.kbengine/stubs'
    ]);
    stubWorkspace.workspaceFolders = [];
  });

  it('极简装配上下文(无 workspaceState)照常写配置,只是不记忆', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];

    await syncPythonExtraPaths({ subscriptions: [] } as unknown as vscode.ExtensionContext, {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    });

    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(4);
    expect(memento.size).toBe(0);
    stubWorkspace.workspaceFolders = [];
  });

  it('静默模式:激活期自动同步,关闭/未开工作区零提示', async () => {
    configurationOverrides.set('kbengine', { 'python.extraPathsSync': false });
    stubWorkspace.workspaceFolders = [];

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    }, { silent: true });
    expect(messages.info).toHaveLength(0);

    configurationOverrides.delete('kbengine');
    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    }, { silent: true });
    expect(messages.info).toHaveLength(0);
  });

  it('静默模式全程零提示,成功写入也不弹(激活期约定)', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    // 2026-11-27(KBE-GATE):激活期静默同步先过 KBEngine workspace 门
    // (无 def/entities/types/alias 信号的工作区零写入)。fake workspace 无
    // findFiles,注入一个返回信号文件的 fake,模拟 KBEngine 项目。
    (stubWorkspace as unknown as { findFiles: unknown }).findFiles = async () => [
      Uri.file('/ws/entities/entities.xml')
    ];

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    }, { silent: true });

    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(4);
    expect(messages.info).toHaveLength(0);
    delete (stubWorkspace as { findFiles?: unknown }).findFiles;
    stubWorkspace.workspaceFolders = [];
  });

  it('装配层默认依赖:工作区根读不到时按无嵌套资产根处理,不炸不写', async () => {
    stubWorkspace.workspaceFolders = [
      { uri: Uri.file('/nonexistent-kbengine-probe-root'), name: 'probe', index: 0 }
    ];

    // 不注入 deps,走 fileSystemScriptRootDeps 真实 fs:目录不存在,
    // readdirSync 抛错进 catch,existsSync 亦假 → 无可发现根
    await syncPythonExtraPaths(makeContext());

    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(0);
    expect(messages.info).toHaveLength(0);
    stubWorkspace.workspaceFolders = [];
  });

  it('G2 存根文件在盘且设置开时,存根目录并入 managed 段写入', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    const stubFile = '/ws/.kbengine/stubs/KBEngine.pyi';
    const deps = {
      exists: (candidate: string): boolean =>
        ['/ws/scripts', '/ws/assets/scripts', '/ws/server_assets/scripts', stubFile].includes(candidate),
      listSubdirs: (): string[] => []
    };

    await syncPythonExtraPaths(makeContext(), deps);

    const update = workspaceState.workspaceConfigurationUpdates[0];
    expect(update.value).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts',
      '${workspaceFolder}/.kbengine/stubs'
    ]);
    stubWorkspace.workspaceFolders = [];
  });

  it('kbe_types.py 单独在盘(类型桩 §6)也并入同一个存根目录,不重复', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    const typeStubFile = '/ws/.kbengine/stubs/kbe_types.py';
    const deps = {
      exists: (candidate: string): boolean =>
        ['/ws/scripts', '/ws/assets/scripts', '/ws/server_assets/scripts', typeStubFile].includes(candidate),
      listSubdirs: (): string[] => []
    };

    await syncPythonExtraPaths(makeContext(), deps);

    const update = workspaceState.workspaceConfigurationUpdates[0];
    expect(update.value).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts',
      '${workspaceFolder}/.kbengine/stubs'
    ]);
    stubWorkspace.workspaceFolders = [];
  });

  it('G2 存根导出关闭时,存根文件在盘也不并入,stubPath 也不写', async () => {
    configurationOverrides.set('kbengine', { 'python.stubExport': false });
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    const stubFile = '/ws/.kbengine/stubs/KBEngine.pyi';
    const deps = {
      exists: (candidate: string): boolean =>
        ['/ws/scripts', '/ws/assets/scripts', '/ws/server_assets/scripts', stubFile].includes(candidate),
      listSubdirs: (): string[] => []
    };

    await syncPythonExtraPaths(makeContext(), deps);

    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(2);
    const update = workspaceState.workspaceConfigurationUpdates[0];
    expect(update.key).toBe(PYTHON_EXTRA_PATHS_SETTING);
    expect(update.value).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts'
    ]);
    // CFG-04 与 stubPath 同口径:存根导出关时不写噪声压制
    expect(
      workspaceState.workspaceConfigurationUpdates.filter(
        entry => entry.key === PYTHON_DIAG_SEVERITY_OVERRIDES_SETTING
      )
    ).toHaveLength(0);
    stubWorkspace.workspaceFolders = [];
  });

  it('G2 存根文件不在盘时(尚未导出),extraPaths 不写不存在的目录,stubPath 仍显式写', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    const deps = {
      exists: (candidate: string): boolean =>
        ['/ws/scripts', '/ws/assets/scripts', '/ws/server_assets/scripts'].includes(candidate),
      listSubdirs: (): string[] => []
    };

    await syncPythonExtraPaths(makeContext(), deps);

    const update = workspaceState.workspaceConfigurationUpdates[0];
    expect(update.value).toEqual([
      '${workspaceFolder}/scripts',
      '${workspaceFolder}/assets/scripts',
      '${workspaceFolder}/server_assets/scripts'
    ]);
    expect(workspaceState.workspaceConfigurationUpdates[1]).toMatchObject({
      key: PYTHON_STUB_PATH_SETTING,
      value: '${workspaceFolder}/.kbengine/stubs'
    });
    stubWorkspace.workspaceFolders = [];
  });

  it('用户已自设 python.analysis.stubPath 时永不覆盖(只管自己那段,CFG-03)', async () => {
    configurationOverrides.set('python', { 'analysis.stubPath': '/my/custom/stubs' });
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    });

    const stubPathWrites = workspaceState.workspaceConfigurationUpdates.filter(
      entry => entry.key === PYTHON_STUB_PATH_SETTING
    );
    expect(stubPathWrites).toHaveLength(0);
    // extraPaths 照常接线,互不影响
    expect(workspaceState.workspaceConfigurationUpdates[0].key).toBe(PYTHON_EXTRA_PATHS_SETTING);
    configurationOverrides.delete('python');
    stubWorkspace.workspaceFolders = [];
  });

  it('stubPath 随 kbengine.managedDir 托管目录同迁(不写死 .kbengine)', async () => {
    configurationOverrides.set('kbengine', { managedDir: 'kbe-managed' });
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    });

    const stubPathWrite = workspaceState.workspaceConfigurationUpdates.find(
      entry => entry.key === PYTHON_STUB_PATH_SETTING
    );
    expect(stubPathWrite?.value).toBe('${workspaceFolder}/kbe-managed/stubs');
    configurationOverrides.delete('kbengine');
    stubWorkspace.workspaceFolders = [];
  });

  it('无任何可发现根时不写配置也不打扰用户', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => false,
      listSubdirs: (): string[] => []
    });

    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(0);
    expect(messages.info).toHaveLength(0);
    stubWorkspace.workspaceFolders = [];
  });

  it('CFG-04:同步键级合并压 reportMissingModuleSource=none(内嵌模块常态噪声)', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    });

    const write = workspaceState.workspaceConfigurationUpdates.find(
      entry => entry.key === PYTHON_DIAG_SEVERITY_OVERRIDES_SETTING
    );
    expect(write?.value).toEqual({ reportMissingModuleSource: 'none' });
    expect(write?.scope).toBe(vscode.ConfigurationTarget.WorkspaceFolder);
    stubWorkspace.workspaceFolders = [];
  });

  it('CFG-04:用户已设的 reportMissingModuleSource 永不覆盖,只管自己那段', async () => {
    configurationOverrides.set('python', {
      'analysis.diagnosticSeverityOverrides': {
        reportUnusedImport: 'warning',
        reportMissingModuleSource: 'warning'
      }
    });
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    });

    expect(
      workspaceState.workspaceConfigurationUpdates.filter(
        entry => entry.key === PYTHON_DIAG_SEVERITY_OVERRIDES_SETTING
      )
    ).toHaveLength(0);
    configurationOverrides.delete('python');
    stubWorkspace.workspaceFolders = [];
  });

  it('CFG-04:用户已有其他 override 键时键级合并不吞并', async () => {
    configurationOverrides.set('python', {
      'analysis.diagnosticSeverityOverrides': { reportUnusedImport: 'warning' }
    });
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    });

    const write = workspaceState.workspaceConfigurationUpdates.find(
      entry => entry.key === PYTHON_DIAG_SEVERITY_OVERRIDES_SETTING
    );
    expect(write?.value).toEqual({
      reportUnusedImport: 'warning',
      reportMissingModuleSource: 'none'
    });
    configurationOverrides.delete('python');
    stubWorkspace.workspaceFolders = [];
  });

  it('CFG-04:overrides 值形态异常(非对象)按空处理照常写', async () => {
    configurationOverrides.set('python', { 'analysis.diagnosticSeverityOverrides': 'oops' });
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    });

    const write = workspaceState.workspaceConfigurationUpdates.find(
      entry => entry.key === PYTHON_DIAG_SEVERITY_OVERRIDES_SETTING
    );
    expect(write?.value).toEqual({ reportMissingModuleSource: 'none' });
    configurationOverrides.delete('python');
    stubWorkspace.workspaceFolders = [];
  });
});

describe('syncPythonExtraPaths × pyrightconfig.json(进程档自动配置,KODE-PYRIGHT-001)', () => {
  /**
   * pyrightconfig 面的内存 fs(ProcessConfigDeps 注入):dir 存在性用「目录路径
   * 本身作为键」的标记法——buildProcessEnvironments 对角色根目录调 exists,
   * 只有目录路径精确命中才算存在。
   */
  const makeMemoryDeps = (seed: Record<string, string> = {}): {
    files: Map<string, string>;
    writes: number;
    reads: number;
    exists: (file: string) => boolean;
    readFile: (file: string) => string;
    writeFile: (file: string, text: string) => void;
    mkdir: (dir: string) => void;
  } => {
    const files = new Map(Object.entries(seed));
    // Match the POSIX-style fixture keys regardless of the host path separator.
    const key = (file: string): string => file.replace(/\\/g, '/');
    const state = { writes: 0, reads: 0 };
    return {
      files,
      get writes(): number {
        return state.writes;
      },
      get reads(): number {
        return state.reads;
      },
      exists: (file: string): boolean => files.has(key(file)),
      readFile: (file: string): string => {
        state.reads += 1;
        const content = files.get(key(file));
        if (content === undefined) {
          throw new Error(`missing ${file}`);
        }
        return content;
      },
      writeFile: (file: string, text: string): void => {
        state.writes += 1;
        files.set(key(file), text);
      },
      mkdir: (): void => {}
    };
  };

  beforeEach(() => {
    messages.info.length = 0;
    messages.warning.length = 0;
    messages.error.length = 0;
    windowState.reset();
    workspaceState.reset();
    memento.clear();
  });

  // The silent (activation-time auto chain) path also passes the KBEngine
  // workspace gate: inject a fake findFiles returning signal files to
  // simulate a KBEngine project (same approach as the silent zero-toast test).
  const stubKbeSignals = (): void => {
    (stubWorkspace as unknown as { findFiles: unknown }).findFiles = async () => [
      Uri.file('/ws/entities/entities.xml')
    ];
  };
  const clearKbeSignals = (): void => {
    delete (stubWorkspace as { findFiles?: unknown }).findFiles;
  };

  it('进程档(base 进程桩在盘)自动写出 pyrightconfig.json:角色环境/全局 stubPath/噪声压制基线', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    stubKbeSignals();
    // 进程档判定面 = <存根目录>/base/KBEngine/__init__.pyi;角色根目录用标记键
    const mem = makeMemoryDeps({
      '/ws/.kbengine/stubs/base': '',
      '/ws/.kbengine/stubs/cell': '',
      '/ws/.kbengine/stubs/base/KBEngine/__init__.pyi': '',
      '/ws/.kbengine/stubs/cell/KBEngine/__init__.pyi': '',
      '/ws/scripts/base': '',
      '/ws/scripts/cell': ''
    });

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    }, { processConfigDeps: mem, silent: true });

    const written = mem.files.get('/ws/pyrightconfig.json');
    expect(written).toBeTruthy();
    const config = JSON.parse(written!) as {
      stubPath: string;
      extraPaths: string[];
      reportMissingModuleSource: boolean;
      executionEnvironments: Array<{ root: string; extraPaths: string[] }>;
    };
    // 全局 stubPath = 进程共享桩目录(设计 python-process-typings §stubs/_shared)
    expect(config.stubPath).toBe('.kbengine/stubs/_shared');
    // C++ 内嵌模块磁盘无 .py 源,嵌套模块噪声在 pyrightconfig 里一并压制
    expect(config.reportMissingModuleSource).toBe(false);
    // 每个 scripts 根 × 进程角色一个环境,对应进程桩包排 extraPaths 首位
    const baseEnv = config.executionEnvironments.find(env => env.root === 'scripts/base');
    expect(baseEnv?.extraPaths[0]).toBe('.kbengine/stubs/base');
    const cellEnv = config.executionEnvironments.find(env => env.root === 'scripts/cell');
    expect(cellEnv?.extraPaths[0]).toBe('.kbengine/stubs/cell');
    // 桩进程目录本体也各得一个分析环境(生成 entity_types.pyi 的消费语境)
    expect(config.executionEnvironments.some(env => env.root === '.kbengine/stubs/base')).toBe(true);
    // 全局 extraPaths:共享桩目录在前,scripts 根与存根根随后
    expect(config.extraPaths[0]).toBe('.kbengine/stubs/shared');
    expect(config.extraPaths).toContain('scripts');
    expect(config.extraPaths).toContain('.kbengine/stubs');
    clearKbeSignals();
    stubWorkspace.workspaceFolders = [];
  });

  it('publishes the existing shared type directory for Math.pyi and process packages', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    stubKbeSignals();
    const mem = makeMemoryDeps({
      '/ws/.kbengine/stubs/base/KBEngine/__init__.pyi': '# role stub',
      '/ws/.kbengine/stubs/shared/_kbengine_shared/__init__.pyi': '# shared types',
      '/ws/.kbengine/stubs/Math.pyi': '# built-in Math module',
      '/ws/scripts/base': ''
    });

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    }, { processConfigDeps: mem, silent: true });

    const update = workspaceState.workspaceConfigurationUpdates.find(
      entry => entry.key === PYTHON_EXTRA_PATHS_SETTING
    );
    expect(update?.value).toContain('${workspaceFolder}/.kbengine/stubs');
    expect(update?.value).toContain('${workspaceFolder}/.kbengine/stubs/shared');
    expect((update?.value as string[]).filter(entry => entry.endsWith('/stubs/shared'))).toHaveLength(1);
    clearKbeSignals();
    stubWorkspace.workspaceFolders = [];
  });

  it('wires root Math.pyi and shared declarations in a non-process project', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    const mem = makeMemoryDeps({
      '/ws/.kbengine/stubs/Math.pyi': '# built-in Math module',
      '/ws/.kbengine/stubs/shared/_kbengine_shared/__init__.pyi': '# shared declarations'
    });

    await syncPythonExtraPaths(makeContext(), {
      exists: (candidate: string): boolean => candidate === '/ws/scripts',
      listSubdirs: (): string[] => []
    }, { processConfigDeps: mem, silent: true });

    const extraPaths = workspaceState.workspaceConfigurationUpdates.find(
      entry => entry.key === PYTHON_EXTRA_PATHS_SETTING
    )?.value as string[];
    expect(extraPaths).toContain('${workspaceFolder}/.kbengine/stubs');
    expect(extraPaths).toContain('${workspaceFolder}/.kbengine/stubs/shared');
    expect(workspaceState.workspaceConfigurationUpdates.find(
      entry => entry.key === PYTHON_STUB_PATH_SETTING
    )?.value).toBe('${workspaceFolder}/.kbengine/stubs');
    expect(mem.files.has('/ws/pyrightconfig.json')).toBe(false);
    clearKbeSignals();
    stubWorkspace.workspaceFolders = [];
  });

  it('已存在的用户 pyrightconfig.json:自动链零读零写一字不动(K-PYRIGHTCONFIG-002)', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    stubKbeSignals();
    const original = JSON.stringify({
      typeCheckingMode: 'basic',
      stubPath: 'my-stubs',
      extraPaths: ['/opt/libs'],
      executionEnvironments: [{ root: 'scripts/common', extraPaths: ['my-stuff'] }]
    });
    let resolutions = 0;
    const mem = makeMemoryDeps({
      '/ws/.kbengine/stubs/base/KBEngine/__init__.pyi': '',
      '/ws/scripts/base': '',
      '/ws/pyrightconfig.json': original
    });

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    }, {
      processConfigDeps: mem,
      silent: true,
      resolvePythonVersion: () => { resolutions += 1; return '3.8.17'; }
    });

    // Existence means user ownership: the auto chain does not even read it,
    // not a single byte touched.
    expect(mem.reads).toBe(0);
    expect(mem.writes).toBe(0);
    expect(mem.files.get('/ws/pyrightconfig.json')).toBe(original);
    expect(resolutions).toBe(0);
    // The settings face (extraPaths/stubPath/noise suppression) is not
    // affected by this gate and stays wired as usual.
    expect(workspaceState.workspaceConfigurationUpdates.length).toBeGreaterThanOrEqual(3);
    clearKbeSignals();
    stubWorkspace.workspaceFolders = [];
  });

  it('本扩展创建过的 pyrightconfig.json:自动链继续对齐且用户键原样保留', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    stubKbeSignals();
    const mem = makeMemoryDeps({
      '/ws/.kbengine/stubs/base': '',
      '/ws/.kbengine/stubs/base/KBEngine/__init__.pyi': '',
      '/ws/scripts/base': ''
    });
    const context = makeContext();
    const sync = (): Promise<void> => syncPythonExtraPaths(context, {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    }, { processConfigDeps: mem, silent: true });
    await sync(); // 首次创建并把该目录标记为托管

    // The user then hand-edits the managed file: their own keys (keys outside
    // executionEnvironments, their own environments and extraPaths entries)
    // are preserved verbatim in later alignment rounds.
    const created = JSON.parse(mem.files.get('/ws/pyrightconfig.json')!) as Record<string, unknown>;
    mem.files.set('/ws/pyrightconfig.json', JSON.stringify({
      ...created,
      typeCheckingMode: 'basic',
      stubPath: 'my-stubs',
      extraPaths: ['/opt/libs'],
      executionEnvironments: [{ root: 'scripts/common', extraPaths: ['my-stuff'] }]
    }));
    await sync();

    const config = JSON.parse(mem.files.get('/ws/pyrightconfig.json')!) as {
      typeCheckingMode: string;
      stubPath: string;
      extraPaths: string[];
      executionEnvironments: Array<{ root: string; extraPaths: string[] }>;
    };
    expect(config.typeCheckingMode).toBe('basic');
    expect(config.stubPath).toBe('my-stubs');
    // User entries stay verbatim at the front; the managed segment appends
    // after without overwriting (PYRIGHT-ASSETS-001). The assets root is not
    // resolvable in this fixture's assembly face (/ws is not a real
    // directory), so the resolution chain honestly yields nothing instead of
    // fabricating an entry.
    expect(config.extraPaths[0]).toBe('/opt/libs');
    expect(config.extraPaths).toContain('.kbengine/stubs/shared');
    expect(config.extraPaths).toContain('scripts');
    expect(config.extraPaths).toContain('.kbengine/stubs');
    expect(config.extraPaths).not.toContain('assets');
    expect(config.executionEnvironments.find(env => env.root === 'scripts/common'))
      .toEqual({ root: 'scripts/common', extraPaths: ['my-stuff'] });
    // 管理段照常并入:进程桩环境与用户环境共存
    expect(config.executionEnvironments.find(env => env.root === 'scripts/base')?.extraPaths[0])
      .toBe('.kbengine/stubs/base');
    clearKbeSignals();
    stubWorkspace.workspaceFolders = [];
  });

  it('手动命令面板接管:已存在文件先确认,取消则一字不动(K-PYRIGHTCONFIG-002)', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    const original = '{"typeCheckingMode": "strict"}\n';
    const mem = makeMemoryDeps({
      '/ws/.kbengine/stubs/base/KBEngine/__init__.pyi': '',
      '/ws/scripts/base': '',
      '/ws/pyrightconfig.json': original
    });
    // Non-silent = manual command palette rerun; the stub window cancels the
    // confirm dialog by default, so the user file stays untouched.
    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    }, { processConfigDeps: mem });

    expect(mem.writes).toBe(0);
    expect(mem.files.get('/ws/pyrightconfig.json')).toBe(original);
    expect(messages.warning.some(m => m.includes('pyrightconfig.json'))).toBe(true);
    stubWorkspace.workspaceFolders = [];
  });

  it('手动接管确认后:写入且出声变更键,用户键保留(K-PYRIGHTCONFIG-002)', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    const mem = makeMemoryDeps({
      '/ws/.kbengine/stubs/base/KBEngine/__init__.pyi': '',
      '/ws/scripts/base': '',
      '/ws/pyrightconfig.json': '{"typeCheckingMode": "strict"}\n'
    });
    const originalWarning = window.showWarningMessage;
    window.showWarningMessage = (async () => '重写') as typeof originalWarning;
    try {
      await syncPythonExtraPaths(makeContext(), {
        exists: (): boolean => true,
        listSubdirs: (): string[] => []
      }, { processConfigDeps: mem });
    } finally {
      window.showWarningMessage = originalWarning;
    }

    const config = JSON.parse(mem.files.get('/ws/pyrightconfig.json')!) as {
      typeCheckingMode: string;
      executionEnvironments: Array<{ root: string }>;
    };
    expect(config.typeCheckingMode).toBe('strict');
    expect(config.executionEnvironments.some(env => env.root === 'scripts/base')).toBe(true);
    // Audible after the write: report which keys changed.
    expect(messages.info.some(m => m.includes('变更键'))).toBe(true);
    stubWorkspace.workspaceFolders = [];
  });

  it('非进程档(无进程桩)不写 pyrightconfig.json,settings 面照常接线', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    const mem = makeMemoryDeps();

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    }, { processConfigDeps: mem });

    expect(mem.files.has('/ws/pyrightconfig.json')).toBe(false);
    // settings 面不受影响:extraPaths/stubPath/噪声压制照常
    expect(workspaceState.workspaceConfigurationUpdates.length).toBeGreaterThanOrEqual(3);
    stubWorkspace.workspaceFolders = [];
  });

  it('幂等:内容一致的第二轮同步零文件写(只在值有变化时落盘)', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    stubKbeSignals();
    const mem = makeMemoryDeps({
      '/ws/.kbengine/stubs/base/KBEngine/__init__.pyi': '',
      '/ws/scripts/base': ''
    });
    const context = makeContext();

    await syncPythonExtraPaths(context, {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    }, { processConfigDeps: mem, silent: true });
    expect(mem.files.has('/ws/pyrightconfig.json')).toBe(true);
    expect(mem.writes).toBe(1);

    await syncPythonExtraPaths(context, {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    }, { processConfigDeps: mem, silent: true });
    expect(mem.writes).toBe(1);
    clearKbeSignals();
    stubWorkspace.workspaceFolders = [];
  });

  it('writes the 3.7.3 default when the process workspace has no resolvable engine target', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
    stubKbeSignals();
    const mem = makeMemoryDeps({
      '/ws/.kbengine/stubs/base/KBEngine/__init__.pyi': '',
      '/ws/.kbengine/stubs/cell/KBEngine/__init__.pyi': '',
      '/ws/.kbengine/stubs/client/KBEngine/__init__.pyi': '',
      '/ws/scripts/base': '',
      '/ws/scripts/cell': '',
      '/ws/scripts/client': ''
    });
    try {
      await syncPythonExtraPaths(makeContext(), {
        exists: (): boolean => true,
        listSubdirs: (): string[] => []
      }, { processConfigDeps: mem, silent: true, resolvePythonVersion: () => null });

      const config = JSON.parse(mem.files.get('/ws/pyrightconfig.json')!);
      expect(config.pythonVersion).toBe('3.7.3');
      expect(config.executionEnvironments.map((env: { root: string }) => env.root))
        .toEqual(expect.arrayContaining(['scripts/base', 'scripts/cell', 'scripts/client']));
    } finally {
      clearKbeSignals();
      stubWorkspace.workspaceFolders = [];
    }
  });

  it('lazily resolves the actual engine version for the selected workspace folder', async () => {
    const folder: vscode.WorkspaceFolder = { uri: Uri.file('/ws'), name: 'ws', index: 0 };
    stubWorkspace.workspaceFolders = [folder];
    stubKbeSignals();
    const mem = makeMemoryDeps({
      '/ws/.kbengine/stubs/base/KBEngine/__init__.pyi': '',
      '/ws/scripts/base': ''
    });
    const resolvedFolders: vscode.WorkspaceFolder[] = [];
    const context = makeContext();
    const sync = () => syncPythonExtraPaths(context, {
      exists: (): boolean => true,
      listSubdirs: (): string[] => []
    }, {
      processConfigDeps: mem,
      silent: true,
      resolvePythonVersion: selected => { resolvedFolders.push(selected); return '3.8.17'; }
    });
    try {
      await sync();
      expect(JSON.parse(mem.files.get('/ws/pyrightconfig.json')!).pythonVersion).toBe('3.8.17');
      expect(resolvedFolders).toEqual([folder]);
      const writes = mem.writes;
      await sync();
      expect(mem.writes).toBe(writes);
    } finally {
      clearKbeSignals();
      stubWorkspace.workspaceFolders = [];
    }
  });

  it('keeps engine versions and resolver inputs isolated between workspace folders', async () => {
    const first: vscode.WorkspaceFolder = { uri: Uri.file('/one'), name: 'one', index: 0 };
    const second: vscode.WorkspaceFolder = { uri: Uri.file('/two'), name: 'two', index: 1 };
    stubWorkspace.workspaceFolders = [first, second];
    stubKbeSignals();
    const mem = makeMemoryDeps({
      '/one/.kbengine/stubs/base/KBEngine/__init__.pyi': '',
      '/one/scripts/base': '',
      '/two/.kbengine/stubs/base/KBEngine/__init__.pyi': '',
      '/two/scripts/base': ''
    });
    const resolvedFolders: vscode.WorkspaceFolder[] = [];
    try {
      await syncPythonExtraPaths(makeContext(), {
        exists: (): boolean => true,
        listSubdirs: (): string[] => []
      }, {
        processConfigDeps: mem,
        silent: true,
        roots: new Set(['/one', '/two']),
        resolvePythonVersion: folder => {
          resolvedFolders.push(folder);
          return folder === first ? '3.8.17' : '3.10.12';
        }
      });

      expect(JSON.parse(mem.files.get('/one/pyrightconfig.json')!).pythonVersion).toBe('3.8.17');
      expect(JSON.parse(mem.files.get('/two/pyrightconfig.json')!).pythonVersion).toBe('3.10.12');
      expect(resolvedFolders).toEqual([first, second]);
    } finally {
      clearKbeSignals();
      stubWorkspace.workspaceFolders = [];
    }
  });
});

// RUST-168:typings 开关(kbengine.python.stubExport 总闸)开启/关闭时的行为矩阵。
// 关=下次同步(激活期静默链或手动命令)把存根目录撤出 extraPaths 管理段、
// stubPath/噪声压制不再写;开=复线一并恢复;盘上文件两态都保留(导出开关
// 不是删除开关)。记忆键是撤线/复线的唯一驱动,盘上文件只作「在盘」判据。
describe('RUST-168 typings 开关切换:接线撤复/记忆/诊断面', () => {
  const STUB_VAR = '${workspaceFolder}/.kbengine/stubs';
  const LEGACY_STUB_FILE = '/ws/.kbengine/stubs/KBEngine.pyi';
  const roots = ['/ws/scripts', '/ws/assets/scripts', '/ws/server_assets/scripts'];
  const rootVars = roots.map(root => `${WORKSPACE_FOLDER_VAR}${root.slice(3)}`);
  const managedKey = `${PYTHON_EXTRA_PATHS_MANAGED_KEY}:/ws`;

  beforeEach(() => {
    messages.info.length = 0;
    messages.warning.length = 0;
    messages.error.length = 0;
    windowState.reset();
    workspaceState.reset();
    memento.clear();
  });

  const openWs = (): void => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
  };
  const depsWith = (extra: string[] = []): Parameters<typeof syncPythonExtraPaths>[1] => ({
    exists: (candidate: string): boolean => [...roots, ...extra].includes(candidate),
    listSubdirs: (): string[] => []
  });

  it('stubExport 关:上次管理的存根段在下次同步时撤出 extraPaths,记忆同步收敛,stubPath/噪声压制不再写', async () => {
    configurationOverrides.set('kbengine', { 'python.stubExport': false });
    configurationOverrides.set('python', { 'analysis.extraPaths': [STUB_VAR] });
    memento.set(managedKey, [STUB_VAR]);
    openWs();

    await syncPythonExtraPaths(makeContext(), depsWith([LEGACY_STUB_FILE]));

    const updates = workspaceState.workspaceConfigurationUpdates;
    expect(updates).toHaveLength(2);
    expect(updates[0].key).toBe(PYTHON_EXTRA_PATHS_SETTING);
    expect(updates[0].value).toEqual(rootVars);
    // 记忆键收敛成撤线后的管理段:下次再同步零写
    expect(memento.get(managedKey)).toEqual(rootVars);
    expect(updates.some(update => update.key === PYTHON_STUB_PATH_SETTING)).toBe(false);
    expect(updates.some(update => update.key === PYTHON_DIAG_SEVERITY_OVERRIDES_SETTING)).toBe(false);
    configurationOverrides.delete('kbengine');
    configurationOverrides.delete('python');
    stubWorkspace.workspaceFolders = [];
  });

  it('stubExport 关且无任何可发现根:撤线不发生(不写配置不打扰是既定契约,陈旧记忆保留到下次有段可写)', async () => {
    configurationOverrides.set('kbengine', { 'python.stubExport': false });
    configurationOverrides.set('python', { 'analysis.extraPaths': [STUB_VAR] });
    memento.set(managedKey, [STUB_VAR]);
    openWs();

    await syncPythonExtraPaths(makeContext(), {
      exists: (): boolean => false,
      listSubdirs: (): string[] => []
    });

    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(0);
    expect(memento.get(managedKey)).toEqual([STUB_VAR]);
    configurationOverrides.delete('kbengine');
    configurationOverrides.delete('python');
    stubWorkspace.workspaceFolders = [];
  });

  it('stubExport 重新开启:下次同步复线——存根目录回到管理段+stubPath+噪声压制一并恢复,记忆收敛', async () => {
    // 关闭期间的记忆形态:撤线后只剩发现根(由上一钉的收敛面留下)
    configurationOverrides.set('python', { 'analysis.extraPaths': rootVars });
    memento.set(managedKey, rootVars);
    openWs();

    await syncPythonExtraPaths(makeContext(), depsWith([LEGACY_STUB_FILE]));

    const updates = workspaceState.workspaceConfigurationUpdates;
    const extra = updates.find(update => update.key === PYTHON_EXTRA_PATHS_SETTING);
    expect(extra?.value).toEqual([...rootVars, STUB_VAR]);
    expect(memento.get(managedKey)).toEqual(extra?.value);
    expect(updates.find(update => update.key === PYTHON_STUB_PATH_SETTING)?.value).toBe(STUB_VAR);
    expect(
      updates.find(update => update.key === PYTHON_DIAG_SEVERITY_OVERRIDES_SETTING)?.value
    ).toEqual({ reportMissingModuleSource: 'none' });
    stubWorkspace.workspaceFolders = [];
  });
});

describe('Python diagnosticMode default and explicit setting protection', () => {
  const folder: vscode.WorkspaceFolder = { uri: Uri.file('/ws'), name: 'ws', index: 0 };
  const deps = { exists: (candidate: string) => candidate === '/ws/scripts', listSubdirs: (): string[] => [] };
  const diagnosticWrites = () => workspaceState.workspaceConfigurationUpdates.filter(
    update => update.key === PYTHON_DIAGNOSTIC_MODE_SETTING
  );

  beforeEach(() => {
    messages.info.length = 0;
    messages.warning.length = 0;
    messages.error.length = 0;
    windowState.reset();
    workspaceState.reset();
    memento.clear();
    stubWorkspace.workspaceFolders = [folder];
  });

  afterEach(() => {
    workspaceState.reset();
    memento.clear();
    stubWorkspace.workspaceFolders = [];
  });

  it('treats extension defaults and language defaults as unset', () => {
    expect(hasExplicitPythonDiagnosticMode(undefined)).toBe(false);
    expect(hasExplicitPythonDiagnosticMode({
      defaultValue: 'openFilesOnly',
      defaultLanguageValue: 'openFilesOnly'
    })).toBe(false);
  });

  it.each([
    'globalValue',
    'workspaceValue',
    'workspaceFolderValue',
    'globalLanguageValue',
    'workspaceLanguageValue',
    'workspaceFolderLanguageValue'
  ] as const)('recognizes an explicit %s, including null, as user ownership', key => {
    expect(hasExplicitPythonDiagnosticMode({ [key]: 'workspace' })).toBe(true);
    expect(hasExplicitPythonDiagnosticMode({ [key]: null })).toBe(true);
  });

  it('writes openFilesOnly once even when Pylance already reports that as its package default', async () => {
    defaultConfigurationOverrides.set('python', { 'analysis.diagnosticMode': 'openFilesOnly' });
    const context = makeContext();

    await syncPythonExtraPaths(context, deps);

    expect(diagnosticWrites()).toEqual([{
      key: PYTHON_DIAGNOSTIC_MODE_SETTING,
      value: 'openFilesOnly',
      scope: vscode.ConfigurationTarget.WorkspaceFolder,
      folder
    }]);
    expect(stubWorkspace.getConfiguration('python', folder).inspect('analysis.diagnosticMode'))
      .toMatchObject({ defaultValue: 'openFilesOnly', workspaceFolderValue: 'openFilesOnly' });
    expect(messages.info.some(message => message.includes('diagnosticMode=openFilesOnly'))).toBe(true);
    expect(messages.info.some(message => message.includes('extraPaths'))).toBe(true);

    workspaceState.workspaceConfigurationUpdates.length = 0;
    messages.info.length = 0;
    await syncPythonExtraPaths(context, deps);
    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(0);
    expect(messages.info).toHaveLength(0);
  });

  it.each(['global', 'workspace', 'workspaceFolder'] as const)(
    'preserves an explicit %s workspace mode without writing the default', async layer => {
      const explicit = { 'analysis.diagnosticMode': 'workspace' };
      if (layer === 'global') {
        globalConfigurationOverrides.set('python', explicit);
      } else if (layer === 'workspace') {
        workspaceConfigurationOverrides.set('python', explicit);
      } else {
        folderConfigurationOverrides.set('python||/ws', explicit);
      }

      await syncPythonExtraPaths(makeContext(), deps);

      expect(diagnosticWrites()).toHaveLength(0);
      expect(stubWorkspace.getConfiguration('python', folder).get('analysis.diagnosticMode'))
        .toBe('workspace');
    }
  );

  it.each(['global', 'workspace', 'folder'] as const)(
    'preserves an explicit [python] setting at the %s layer', async layer => {
      const explicit = { 'analysis.diagnosticMode': 'workspace' };
      const key = layer === 'folder' ? 'python|python|/ws' : 'python|python|';
      languageConfigurationOverrides[layer].set(key, explicit);
      const languageScope = { uri: folder.uri, languageId: 'python' };

      await syncPythonExtraPaths(makeContext(), deps);

      expect(diagnosticWrites()).toHaveLength(0);
      expect(stubWorkspace.getConfiguration('python', languageScope).get('analysis.diagnosticMode'))
        .toBe('workspace');
    }
  );

  it('writes a workspace-folder value when only the [python] package default exists', async () => {
    defaultLanguageConfigurationOverrides.set('python|python|', { 'analysis.diagnosticMode': 'openFilesOnly' });

    await syncPythonExtraPaths(makeContext(), deps);

    expect(diagnosticWrites()).toHaveLength(1);
    expect(diagnosticWrites()[0].scope).toBe(vscode.ConfigurationTarget.WorkspaceFolder);
  });

  it('preserves an explicitly null user value instead of treating it as missing', async () => {
    globalConfigurationOverrides.set('python', { 'analysis.diagnosticMode': null });

    await syncPythonExtraPaths(makeContext(), deps);

    expect(diagnosticWrites()).toHaveLength(0);
    expect(stubWorkspace.getConfiguration('python', folder).get('analysis.diagnosticMode')).toBeNull();
  });

  it('does not alter an ordinary Python workspace during silent activation', async () => {
    const previousFindFiles = stubWorkspace.findFiles;
    stubWorkspace.findFiles = async () => [];
    try {
      await syncPythonExtraPaths(makeContext(), deps, { silent: true });

      expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(0);
      expect(messages.info).toHaveLength(0);
    } finally {
      stubWorkspace.findFiles = previousFindFiles;
    }
  });

  it('does not write diagnosticMode when no usable Python root exists', async () => {
    defaultConfigurationOverrides.set('python', { 'analysis.diagnosticMode': 'openFilesOnly' });

    await syncPythonExtraPaths(makeContext(), { exists: () => false, listSubdirs: () => [] });

    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(0);
    expect(messages.info).toHaveLength(0);
  });

  it('keeps diagnosticMode independent of the stub export switch', async () => {
    configurationOverrides.set('kbengine', { 'python.stubExport': false });

    await syncPythonExtraPaths(makeContext(), deps);

    expect(diagnosticWrites()).toHaveLength(1);
    expect(diagnosticWrites()[0].value).toBe(PYTHON_DIAGNOSTIC_MODE_DEFAULT);
    expect(workspaceState.workspaceConfigurationUpdates.some(
      update => update.key === PYTHON_STUB_PATH_SETTING
    )).toBe(false);
  });

  it('isolates explicit choices and writes between workspace folders', async () => {
    const first: vscode.WorkspaceFolder = { uri: Uri.file('/one'), name: 'one', index: 0 };
    const second: vscode.WorkspaceFolder = { uri: Uri.file('/two'), name: 'two', index: 1 };
    stubWorkspace.workspaceFolders = [first, second];
    folderConfigurationOverrides.set('python||/one', { 'analysis.diagnosticMode': 'workspace' });
    defaultConfigurationOverrides.set('python', { 'analysis.diagnosticMode': 'openFilesOnly' });

    await syncPythonExtraPaths(makeContext(), {
      exists: candidate => candidate.endsWith('/scripts'),
      listSubdirs: () => []
    }, { roots: new Set(['/one', '/two']) });

    expect(diagnosticWrites()).toHaveLength(1);
    expect(diagnosticWrites()[0].folder).toBe(second);
    expect(stubWorkspace.getConfiguration('python', first).get('analysis.diagnosticMode')).toBe('workspace');
    expect(stubWorkspace.getConfiguration('python', second).get('analysis.diagnosticMode')).toBe('openFilesOnly');
  });
});
