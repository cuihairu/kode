import { invalidatePyreflyTypeQueries, pyreflyTypeQueryVersion } from '../src/backend/pyreflyTypeFacts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import * as vscode from 'vscode';
import {
  applyManagedDirExclusions,
  createCopySyncScheduler,
  fileSystemInferDeps,
  resetInferLogForTests,
  runInfer,
  activateInferPipeline,
  onDidGenerateInferredStubs,
  type InferPipelineDeps
} from '../src/inferPipeline';
import {
  allFileSystemWatchers,
  clipboardWrites,
  commandRegistry,
  commands,
  configurationOverrides,
  messages,
  terminals,
  Uri,
  window,
  windowState,
  workspace as stubWorkspace,
  workspaceState
} from './helpers/vscodeStub';
import type { InferredDirEntry } from '../src/backend/pythonSourceScan';
import {
  PLATFORM_ASSETS,
  currentPlatformAssetKey,
  minPyreflyVersion
} from '../src/backend/pyreflyInfer';
import { removeDirBestEffort } from './extensionTestShared';
import { signedShadow } from '../src/backend/configShadowOwnership';

// KODE-CFG-017 装配层执行器测试:三个执行器(隔离面/副本/推断)在假 vscode
// 注入 deps 下走全链。scripts 根发现用真 fs(临时工作区),读/写/列举/探测
// 全注入内存 map,不碰用户真码。
// 纪律:测试只经工作区根下 .kbengine 写,任何写用户源的路径必须被写闸挡下。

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

/** 内存文件系统:listDir 从文件键推导目录形态(与 listSourceFiles 同构)。
 * WIN-3:键由平台 path.join 生成(win32 为 \),src 的 walk 用 `/` 拼子路径
 * ——两侧统一归一为 / 再比,否则 win32 下前缀永失配、枚举恒空、镜像零写。 */
function makeMemoryFs(files: Map<string, string>) {
  const norm = (p: string): string => p.replace(/\\/g, '/');
  const listDir = (absDir: string): readonly InferredDirEntry[] => {
    const base = norm(absDir);
    const prefix = base.endsWith('/') ? base : `${base}/`;
    const seen = new Map<string, boolean>();
    for (const key of files.keys()) {
      const nk = norm(key);
      if (!nk.startsWith(prefix)) {
        continue;
      }
      const rest = nk.slice(prefix.length);
      const slash = rest.indexOf('/');
      const name = slash === -1 ? rest : rest.slice(0, slash);
      seen.set(name, slash !== -1);
    }
    return [...seen].map(([name, isDir]) => ({ name, isDir }));
  };
  return {
    listDir,
    readText: (p: string): string | null => files.get(p) ?? null,
    writeText: (p: string, content: string): void => {
      files.set(p, content);
    },
    deleteFile: (p: string): void => {
      files.delete(p);
    }
  };
}

interface MakeDepsInput {
  files: Map<string, string>;
  findGitRoot?: (startDir: string) => string | null;
  findSvnRoot?: (startDir: string) => string | null;
  spawn?: InferPipelineDeps['spawn'];
  /** 覆盖存在性判定(仅 discoverPyrefly 用到;scripts 根发现走真 fs) */
  exists?: (p: string) => boolean;
  /** 覆盖目录列举(默认从 files 推导;注入抛错可测「读失败≠空目录」) */
  listDir?: (absDir: string) => readonly InferredDirEntry[];
}

function makeDeps(input: MakeDepsInput): InferPipelineDeps {
  const mem = makeMemoryFs(input.files);
  const baseExists = (p: string): boolean =>
    p === '/opt/pyrefly' || input.files.has(p) || fs.existsSync(p);
  return {
    exists: input.exists ?? baseExists,
    ...mem,
    listDir: input.listDir ?? mem.listDir,
    mkdir: (): void => undefined,
    findGitRoot: input.findGitRoot ?? ((): string | null => null),
    findSvnRoot: input.findSvnRoot ?? ((): string | null => null),
    // INFER-VERSION-GATE-001: the version gate probes --version on every run;
    // the default stub answers it, everything else (incl. auto-install pip)
    // stays a per-case override.
    spawn:
      input.spawn ??
      (async (_command: string, args: readonly string[]) => {
        if (args[0] === 'stubgen' && args[1] !== '--help') { writeFakeStubgenOutputs(args); }
        return args[0] === '--version'
          ? { code: 0, stdout: 'pyrefly 1.5.2', stderr: '' }
          : args[0] === 'stubgen' && args[1] === '--help'
            ? { code: 0, stdout: '--check-unannotated-defs[=<BOOL>]\n--infer-return-types <MODE>', stderr: '' }
            : { code: 0, stdout: '', stderr: '' };
      })
  };
}

let executableFixtureSequence = 0;

function writeExecutableFixture(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${executableFixtureSequence++}.tmp`);
  try {
    fs.writeFileSync(temporary, content, { mode: 0o755, flag: 'wx' });
    fs.chmodSync(temporary, 0o755);
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/** Publish a complete executable atomically, so Linux never executes a file that still has a writer open. */
function writeFakePyreflyFixture(binary: string, version: string, marker?: string, exitCode = 0): void {
  const program = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('pyrefly ' + ${JSON.stringify(version)}); process.exit(0); }
const marker = ${JSON.stringify(marker ?? '')};
if (marker) { fs.appendFileSync(marker, 'stubgen\\n'); }
if (${exitCode} !== 0) { process.exit(${exitCode}); }
const outputIndex = args.indexOf('--output-dir');
const targets = args.filter(arg => arg.endsWith('.py'));
if (args[0] === 'stubgen' && outputIndex >= 0 && targets.length > 0) {
  const output = args[outputIndex + 1];
  let commonParent = path.dirname(targets[0]);
  for (const target of targets) {
    while (path.relative(commonParent, target).startsWith('..' + path.sep)) { commonParent = path.dirname(commonParent); }
  }
  for (const target of targets) {
    const relative = path.relative(commonParent, target).replace(/\\.py$/i, '.pyi');
    const destination = path.join(output, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, '# generated\\n');
  }
}
`;
  if (process.platform === 'win32') {
    const script = `${binary}.js`;
    writeExecutableFixture(script, program);
    writeExecutableFixture(binary, `@echo off\r\n"${process.execPath}" "${script}" %*\r\nexit /b %errorlevel%\r\n`);
  } else {
    writeExecutableFixture(binary, program);
  }
}

function writeFakeStubgenOutputs(args: readonly string[]): void {
  const outputIndex = args.indexOf('--output-dir');
  if (outputIndex < 0) { return; }
  const output = args[outputIndex + 1];
  const targets = args.filter(arg => arg.endsWith('.py') && fs.existsSync(arg));
  if (!output || targets.length === 0) { return; }
  let commonParent = path.dirname(targets[0]);
  for (const target of targets) {
    while (path.relative(commonParent, target).startsWith(`..${path.sep}`)) { commonParent = path.dirname(commonParent); }
  }
  for (const target of targets) {
    const relative = path.relative(commonParent, target).replace(/\.py$/i, '.pyi');
    const stub = path.join(output, relative);
    fs.mkdirSync(path.dirname(stub), { recursive: true });
    fs.writeFileSync(stub, '# generated\n');
  }
}
/** Version-gate stub wrapper: answers the --version probe, delegates the rest. */
const withVersionProbe = (spawn: InferPipelineDeps['spawn']): InferPipelineDeps['spawn'] =>
  async (command, args, options) =>
    args[0] === '--version'
      ? { code: 0, stdout: 'pyrefly 1.5.2', stderr: '' }
      : args[0] === 'stubgen' && args[1] === '--help'
        ? { code: 0, stdout: '--check-unannotated-defs[=<BOOL>]\n--infer-return-types <MODE>', stderr: '' }
      : spawn(command, args, options);

// ---- 临时工作区:真 scripts 根供 candidates 发现,内容走内存 ----

let tmpRoots: string[] = [];

// RUST-166:.gitignore 建议弹窗脚本化应答——fake-vscode 默认桩恒 undefined
// (=「暂不」拒答);断言「点击加入」路径的用例先换桩。afterEach 统一还原。
const defaultShowInformationMessage = window.showInformationMessage;

function scriptGitignoreChoice(choice: string): void {
  window.showInformationMessage = (async (message: string) => {
    messages.info.push(message);
    return choice;
  }) as typeof window.showInformationMessage;
}

function makeTmpWorkspace(): { root: string; scriptsRoot: string; files: Map<string, string> } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-infer-'));
  tmpRoots.push(root);
  const scriptsRoot = path.join(root, 'scripts');
  fs.mkdirSync(path.join(scriptsRoot, 'base'), { recursive: true });
  // 真盘写一份(watcher 联动测试走 fileSystemInferDeps 真依赖),内存再留一份
  // (注入 deps 的测试以内存 map 为准,不读真盘内容)。
  fs.writeFileSync(path.join(scriptsRoot, 'base', 'Avatar.py'), 'class Avatar:\n    pass\n');
  fs.writeFileSync(path.join(scriptsRoot, 'main.py'), 'import KBEngine\n');
  const files = new Map<string, string>();
  files.set(path.join(scriptsRoot, 'base', 'Avatar.py'), 'class Avatar:\n    pass\n');
  files.set(path.join(scriptsRoot, 'main.py'), 'import KBEngine\n');
  return { root, scriptsRoot, files };
}

afterEach(async () => {
  window.showInformationMessage = defaultShowInformationMessage;
  messages.info.length = 0;
  messages.warning.length = 0;
  messages.error.length = 0;
  workspaceState.reset();
  memento.clear();
  stubWorkspace.workspaceFolders = [];
  for (const root of tmpRoots) {
    await removeDirBestEffort(root);
  }
  tmpRoots = [];
});

beforeEach(() => {
  stubWorkspace.workspaceFolders = [];
  resetInferLogForTests();
});

describe('applyManagedDirExclusions(隔离面执行器)', () => {
  it('开关关闭时返回空,不写任何配置', async () => {
    configurationOverrides.set('kbengine', { 'infer.exclusionsSync': false });
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const deps = makeDeps({ files: new Map(), findGitRoot: () => root });
    const result = await applyManagedDirExclusions(makeContext(), deps, { silent: true });
    expect(result).toEqual({
      searchWritten: [],
      watcherWritten: [],
      gitignoreWritten: [],
      gitignoreSkippedMissing: [],
      gitignoreSuggested: []
    });
    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(0);
  });

  it('git 仓且 .gitignore 存在:先建议不擅写;拒答记定局,激活期不再重复问', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const files = new Map<string, string>([[path.join(root, '.gitignore'), 'node_modules/\n']]);
    const deps = makeDeps({ files, findGitRoot: () => root });
    const context = makeContext();
    const result = await applyManagedDirExclusions(context, deps, { silent: true });
    // search/watcher 隔离不受建议流影响,照常写
    expect(result.searchWritten).toEqual(['ws']);
    expect(result.watcherWritten).toEqual(['ws']);
    // RUST-166:建议而非擅自编辑——默认应答(暂不/关闭)不写 .gitignore
    expect(result.gitignoreWritten).toEqual([]);
    expect(result.gitignoreSuggested).toEqual([root]);
    expect(result.gitignoreSkippedMissing).toEqual([]);
    expect(files.get(path.join(root, '.gitignore'))).toBe('node_modules/\n');
    const search = workspaceState.workspaceConfigurationUpdates.find((u) => u.key === 'search.exclude');
    // managed dir key + config-dir shadow pyi keys (CFG-SHADOW-PYI-EXCLUDE)
    expect(search?.value).toEqual({ '.kbengine/**': true, '**/scripts/config/**/*.pyi': true, '**/scripts/data/**/*.pyi': true });
    const watcher = workspaceState.workspaceConfigurationUpdates.find((u) => u.key === 'files.watcherExclude');
    expect(watcher?.value).toEqual({ '.kbengine/**': true, '**/scripts/config/**/*.pyi': true, '**/scripts/data/**/*.pyi': true });
    // 拒答也是表态:记「已定局」,此后条目缺失=用户意图,不再弹不再写
    expect(memento.get(`infer.gitignore.writeOnce:${root}:.kbengine`)).toBe(true);
    files.set(path.join(root, '.gitignore'), 'node_modules/\n');
    const second = await applyManagedDirExclusions(context, deps, { silent: true });
    expect(second.gitignoreSuggested).toEqual([]);
    expect(second.gitignoreWritten).toEqual([]);
    expect(files.get(path.join(root, '.gitignore'))).toBe('node_modules/\n');
  });

  it('建议点击「加入 .gitignore」后才写盘(建议而非擅自编辑)', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const files = new Map<string, string>([[path.join(root, '.gitignore'), 'node_modules/\n']]);
    const deps = makeDeps({ files, findGitRoot: () => root });
    scriptGitignoreChoice('加入 .gitignore');
    const result = await applyManagedDirExclusions(makeContext(), deps, { silent: true });
    expect(result.gitignoreSuggested).toEqual([root]);
    expect(result.gitignoreWritten).toEqual([root]);
    expect(files.get(path.join(root, '.gitignore'))).toContain('# kode managed dir (auto-generated)');
    expect(files.get(path.join(root, '.gitignore'))).toContain('.kbengine/');
  });

  it('git 仓缺 .gitignore:绝不创建,只记为跳过', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const files = new Map<string, string>();
    const deps = makeDeps({ files, findGitRoot: () => root });
    const result = await applyManagedDirExclusions(makeContext(), deps, { silent: true });
    expect(result.gitignoreWritten).toEqual([]);
    expect(result.gitignoreSkippedMissing).toEqual([root]);
    expect(files.size).toBe(0);
  });

  it('写一次记忆:补写后用户删条目,激活期尊重不再补回(A 案)', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const gitignorePath = path.join(root, '.gitignore');
    const files = new Map<string, string>([[gitignorePath, 'node_modules/\n']]);
    const deps = makeDeps({ files, findGitRoot: () => root });
    const context = makeContext();
    scriptGitignoreChoice('加入 .gitignore');
    await applyManagedDirExclusions(context, deps, { silent: true });
    expect(files.get(gitignorePath)).toContain('.kbengine/');
    expect(memento.get(`infer.gitignore.writeOnce:${root}:.kbengine`)).toBe(true);
    // 用户删掉 kode 段(想把 .kbengine 入库)
    files.set(gitignorePath, 'node_modules/\n');
    const result = await applyManagedDirExclusions(context, deps, { silent: true });
    expect(result.gitignoreWritten).toEqual([]);
    expect(files.get(gitignorePath)).toBe('node_modules/\n');
  });

  it('写一次记忆:用户手写条目在场也记已定局,删除后同样不补回', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const gitignorePath = path.join(root, '.gitignore');
    const files = new Map<string, string>([[gitignorePath, 'node_modules/\n.kbengine\n']]);
    const deps = makeDeps({ files, findGitRoot: () => root });
    const context = makeContext();
    const first = await applyManagedDirExclusions(context, deps, { silent: true });
    expect(first.gitignoreWritten).toEqual([]);
    files.set(gitignorePath, 'node_modules/\n');
    const second = await applyManagedDirExclusions(context, deps, { silent: true });
    expect(second.gitignoreWritten).toEqual([]);
    expect(files.get(gitignorePath)).toBe('node_modules/\n');
  });

  it('手动 syncExclusions(userRequested)绕过写一次记忆补写', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const gitignorePath = path.join(root, '.gitignore');
    const files = new Map<string, string>([[gitignorePath, 'node_modules/\n']]);
    const deps = makeDeps({ files, findGitRoot: () => root });
    const context = makeContext();
    await applyManagedDirExclusions(context, deps, { silent: true });
    files.set(gitignorePath, 'node_modules/\n');
    await applyManagedDirExclusions(context, deps, { silent: true });
    expect(files.get(gitignorePath)).toBe('node_modules/\n');
    const result = await applyManagedDirExclusions(context, deps, { userRequested: true });
    expect(result.gitignoreWritten).toEqual([root]);
    expect(files.get(gitignorePath)).toContain('.kbengine/');
  });

  it('换托管目录名:新目录名另起一键,新名仍补写一次', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const gitignorePath = path.join(root, '.gitignore');
    const files = new Map<string, string>([[gitignorePath, 'node_modules/\n']]);
    const deps = makeDeps({ files, findGitRoot: () => root });
    const context = makeContext();
    await applyManagedDirExclusions(context, deps, { silent: true });
    configurationOverrides.set('kbengine', { 'managedDir': '.kbe2' });
    scriptGitignoreChoice('加入 .gitignore');
    const result = await applyManagedDirExclusions(context, deps, { silent: true });
    expect(result.gitignoreWritten).toEqual([root]);
    expect(files.get(gitignorePath)).toContain('.kbe2/');
  });

  it('svn 仓:不写任何 git 专属物,但 search/watcher 照常', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const files = new Map<string, string>([[path.join(root, '.gitignore'), 'node_modules/\n']]);
    const deps = makeDeps({ files, findSvnRoot: () => root });
    const result = await applyManagedDirExclusions(makeContext(), deps, { silent: true });
    expect(result.searchWritten).toEqual(['ws']);
    expect(result.gitignoreWritten).toEqual([]);
    expect(files.get(path.join(root, '.gitignore'))).toBe('node_modules/\n');
  });

  it('用户手填 search.exclude 条目不动,只并 kode 段(只管理自己那一段)', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('search', { exclude: { '**/dist/**': true } });
    const deps = makeDeps({ files: new Map(), findGitRoot: () => root });
    await applyManagedDirExclusions(makeContext(), deps, { silent: true });
    const search = workspaceState.workspaceConfigurationUpdates.find((u) => u.key === 'search.exclude');
    expect(search?.value).toEqual({ '**/dist/**': true, '.kbengine/**': true, '**/scripts/config/**/*.pyi': true, '**/scripts/data/**/*.pyi': true });
  });

  it('幂等:二次运行无变化则不写', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const files = new Map<string, string>([[path.join(root, '.gitignore'), 'node_modules/\n']]);
    const deps = makeDeps({ files, findGitRoot: () => root });
    const context = makeContext();
    scriptGitignoreChoice('加入 .gitignore');
    await applyManagedDirExclusions(context, deps, { silent: true });
    // 模拟真环境里 update 已生效(fake 的 update 只记账不回落 get),再跑一次
    configurationOverrides.set('search', { exclude: { '.kbengine/**': true } });
    configurationOverrides.set('files', { watcherExclude: { '.kbengine/**': true } });
    workspaceState.workspaceConfigurationUpdates.length = 0;
    await applyManagedDirExclusions(context, deps, { silent: true });
    expect(workspaceState.workspaceConfigurationUpdates).toHaveLength(0);
    expect(files.get(path.join(root, '.gitignore'))).toBe('node_modules/\n# kode managed dir (auto-generated)\n.kbengine/\n');
  });

  it('非静默时播报写成的面', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const files = new Map<string, string>([[path.join(root, '.gitignore'), 'node_modules/\n']]);
    const deps = makeDeps({ files, findGitRoot: () => root });
    scriptGitignoreChoice('加入 .gitignore');
    await applyManagedDirExclusions(makeContext(), deps);
    // 首条是建议弹窗本体,其后是汇总播报
    expect(messages.info[0]).toContain('建议将');
    const broadcast = messages.info.find((message) => message.includes('.kbengine 隔离已接线'));
    expect(broadcast).toContain('search.exclude');
    expect(broadcast).toContain('.gitignore');
  });

  it('拒答路径不写 .gitignore,汇总播报不含 gitignore 面', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const files = new Map<string, string>([[path.join(root, '.gitignore'), 'node_modules/\n']]);
    const deps = makeDeps({ files, findGitRoot: () => root });
    await applyManagedDirExclusions(makeContext(), deps);
    expect(messages.info[0]).toContain('建议将');
    expect(messages.info.some((message) => message.includes('.kbengine 隔离已接线'))).toBe(true);
    const broadcast = messages.info.find((message) => message.includes('.kbengine 隔离已接线'));
    expect(broadcast).not.toContain('.gitignore');
    expect(files.get(path.join(root, '.gitignore'))).toBe('node_modules/\n');
  });
});

describe('runInfer(推断执行器)', () => {
  // 机制用例显式 opt-in(总闸默认关;开关关闭例自带 false 覆写,Map.set
  // 整段替换后设者胜)。
  beforeEach(() => {
    configurationOverrides.set('kbengine', { 'infer.enabled': true });
  });

  it('开关关闭:status=disabled,不 spawn', async () => {
    configurationOverrides.set('kbengine', { 'infer.enabled': false });
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const spawned: Array<{ cmd: string; args: string[] }> = [];
    const deps = makeDeps({
      files,
      spawn: async (cmd, args) => {
        spawned.push({ cmd, args: [...args] });
        return { code: 0, stdout: '', stderr: '' };
      }
    });
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.status).toBe('disabled');
    expect(spawned).toHaveLength(0);
  });

  it('pyrefly 未找到:status=not-found', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const deps = makeDeps({ files, exists: () => false });
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.status).toBe('not-found');
    expect(result.message).toBeDefined();
  });

  it('runs stubgen with supported inference options by process', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': '/opt/pyrefly' });
    const dataImportRoot = path.join(root, 'scripts', 'data');
    fs.mkdirSync(dataImportRoot, { recursive: true });
    fs.mkdirSync(path.join(root, '.kbengine', 'stubs', 'base'), { recursive: true });
    const spawned: Array<{ cmd: string; args: string[] }> = [];
    const deps = makeDeps({
      files,
      spawn: async (cmd, args) => {
        spawned.push({ cmd, args: [...args] });
        if (args[0] === '--version') { return { code: 0, stdout: 'pyrefly 1.5.2', stderr: '' }; }
        if (args[0] === 'stubgen' && args[1] === '--help') {
          return { code: 0, stdout: '--check-unannotated-defs[=<BOOL>]\n--infer-return-types <MODE>', stderr: '' };
        }
        const output = args[args.indexOf('--output-dir') + 1];
        for (const target of args.filter(arg => arg.endsWith('.py'))) {
          fs.mkdirSync(output, { recursive: true });
          fs.writeFileSync(path.join(output, path.basename(target).replace(/\.py$/i, '.pyi')), '# generated\n');
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.status).toBe('ran');
    expect(result.pyreflyPath).toBe('/opt/pyrefly');
    expect(result.exitCodes).toEqual([0, 0]);
    // Version gate, capability help probe, then two stubgen batches.
    expect(spawned).toHaveLength(4);
    expect(spawned[0].args).toEqual(['--version']);
    expect(spawned[1].args).toEqual(['stubgen', '--help']);
    expect(spawned[2].cmd).toBe('/opt/pyrefly');
    expect(spawned[2].args[0]).toBe('stubgen');
    expect(spawned[2].args).toContain('--python-version');
    expect(spawned[2].args).toContain('--check-unannotated-defs=true');
    expect(spawned[2].args).toContain('--infer-return-types');
    expect(spawned[2].args).toContain('checked');
    expect(spawned[2].args).toContain(path.join(root, '.kbengine', 'stubs').replace(/\\/g, '/'));
    expect(spawned[2].args).toContain(path.join(root, '.kbengine', 'stubs', 'base').replace(/\\/g, '/'));
    expect(spawned[2].args).toContain(dataImportRoot);
    expect(spawned[2].args).not.toContain(path.join(root, 'scripts', 'common'));
    expect(spawned[2].args).toContain(path.join(root, '.kbengine', 'stubs', 'generated', 'base'));
    expect(spawned[2].args.at(-1)).toBe(path.join(root, 'scripts', 'base', 'Avatar.py'));
    expect(spawned[2].args.filter(arg => arg.endsWith('.py'))).toEqual([path.join(root, 'scripts', 'base', 'Avatar.py')]);
    expect(spawned[2].args).not.toContain(path.join(root, '.kbengine', 'stubs', 'generated'));
    expect(spawned[3].args.at(-1)).toBe(path.join(root, 'scripts', 'main.py'));
    expect([...files.keys()].some(file => file.endsWith('.py') && file.includes('.kbengine'))).toBe(false);
    // 红线锁(2026-12-02 用户令): `pyrefly infer`(就地改写用户码/镜像副本)
    // 子命令绝不出现 — 管道只产 stubgen 的 .pyi 桩。
    for (const call of spawned) {
      expect(call.args).not.toContain('infer');
    }
  });

  it('单个深层文件的输出仍保留源码的完整相对目录', async () => {
    const { root, scriptsRoot } = makeTmpWorkspace();
    const source = path.join(scriptsRoot, 'cell', 'nested', 'Avatar.py');
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': '/opt/pyrefly' });
    const files = new Map([[source, 'class Avatar: pass']]);
    const outputDir = path.join(root, '.kbengine', 'stubs', 'generated', 'cell', 'nested');
    const calls: string[][] = [];
    const deps = makeDeps({
      files,
      spawn: async (_cmd, args) => {
        calls.push([...args]);
        if (args[0] === '--version') { return { code: 0, stdout: 'pyrefly 1.5.2', stderr: '' }; }
        if (args[0] === 'stubgen' && args[1] === '--help') {
          return { code: 0, stdout: '--check-unannotated-defs[=<BOOL>]\n--infer-return-types <MODE>', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });
    await runInfer(makeContext(), deps, { silent: true });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual(['--version']);
    expect(calls[1]).toEqual(['stubgen', '--help']);
    expect(calls[2]).toContain(outputDir);
    expect(calls[2].at(-1)).toBe(source);
  });

  it('后台运行复用未变结果，源码保存后重新生成', async () => {
    const { root, scriptsRoot, files } = makeTmpWorkspace();
    const binary = path.join(root, 'pyrefly');
    fs.writeFileSync(binary, '');
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': binary });
    let runs = 0;
    const deps = {
      ...makeDeps({
        files,
        spawn: withVersionProbe(async (_cmd, args) => {
          runs += 1;
          const output = args[args.indexOf('--output-dir') + 1];
          fs.mkdirSync(output, { recursive: true });
          fs.writeFileSync(path.join(output, path.basename(args.at(-1)!) + 'i'), '# Generated');
          return { code: 0, stdout: '', stderr: '' };
        })
      }),
      listInferenceFiles: fileSystemInferDeps.listInferenceFiles
    };
    const context = makeContext();
    const options = { silent: true, reuse: true };
    await runInfer(context, deps, options);
    const firstRun = runs;
    expect(firstRun).toBeGreaterThan(0);
    await runInfer(context, deps, options);
    expect(runs).toBe(firstRun);
    fs.appendFileSync(path.join(scriptsRoot, 'main.py'), 'PRICE = \'changed\'\n');
    await runInfer(context, deps, options);
    expect(runs).toBeGreaterThan(firstRun);
  });

  it('mirrors managed config interfaces on fresh and reused runs without touching siblings', async () => {
    const { root, scriptsRoot, files } = makeTmpWorkspace();
    const dir = path.join(scriptsRoot, 'data', 'config');
    const stubs = path.join(root, '.kbengine', 'stubs');
    const shared = path.join(stubs, '_shared', path.relative(root, dir));
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(shared, { recursive: true });
    const signature = signedShadow('def get_goods(goodsId: int) -> int: ...\n');
    const legacy = signedShadow('def get_goods(goodsId: Any) -> Any: ...\n');
    for (const name of ['__init__', 'manual', 'fresh']) {
      fs.writeFileSync(path.join(dir, name + '.py'), 'def get_goods(goodsId): return goodsId\n');
      if (name !== 'fresh') { fs.writeFileSync(path.join(dir, name + '.pyi'), name === 'manual' ? '# manual\n' : legacy); }
      if (name !== 'manual') { fs.writeFileSync(path.join(shared, name + '.pyi'), signature); }
    }
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': process.execPath });
    const context = makeContext();
    const deps = { ...fileSystemInferDeps, spawn: makeDeps({ files }).spawn };
    const output = path.join(stubs, 'generated/data/config');
    for (const reuse of [false, true]) {
      if (reuse) { fs.writeFileSync(path.join(output, '__init__.pyi'), legacy); }
      await runInfer(context, deps, { silent: true, reuse });
      expect(fs.readFileSync(path.join(output, '__init__.pyi'), 'utf8')).toBe(signature);
      expect(fs.readFileSync(path.join(output, 'fresh.pyi'), 'utf8')).toBe(signature);
      expect(fs.readFileSync(path.join(output, 'manual.pyi'), 'utf8')).toBe('# generated\n');
      expect(fs.readFileSync(path.join(dir, '__init__.pyi'), 'utf8')).toBe(legacy);
      expect(fs.readFileSync(path.join(dir, 'manual.pyi'), 'utf8')).toBe('# manual\n');
      expect(fs.existsSync(path.join(dir, 'fresh.pyi'))).toBe(false);
    }
  });

  it('same-type data value edits skip Pyrefly while type and Literal changes rerun', async () => {
    const { root, scriptsRoot, files } = makeTmpWorkspace();
    const main = path.join(scriptsRoot, 'main.py');
    fs.writeFileSync(main, 'import KBEngine\nPRICE = 100\n');
    files.set(main, 'import KBEngine\nPRICE = 100\n');
    const binary = path.join(root, 'pyrefly-value-fingerprint');
    fs.writeFileSync(binary, 'fake');
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': binary });
    let stubgenRuns = 0;
    const deps = {
      ...makeDeps({
        files,
        exists: candidate => candidate === binary || files.has(candidate) || fs.existsSync(candidate),
        spawn: withVersionProbe(async (_cmd, args) => {
          if (args[0] === 'stubgen') { stubgenRuns += 1; writeFakeStubgenOutputs(args); }
          return { code: 0, stdout: '', stderr: '' };
        })
      }),
      listInferenceFiles: fileSystemInferDeps.listInferenceFiles
    };
    const context = makeContext();
    const options = { silent: true, reuse: true };
    await runInfer(context, deps, options);
    const firstRuns = stubgenRuns;
    const unrelatedStub = path.join(root, '.kbengine', 'stubs', 'generated', 'base', 'Avatar.pyi');
    const unrelatedMtime = fs.statSync(unrelatedStub).mtimeMs;
    fs.writeFileSync(main, 'import KBEngine\nPRICE = 200\n');
    await runInfer(context, deps, options);
    expect(stubgenRuns).toBe(firstRuns);
    fs.writeFileSync(main, "import KBEngine\nPRICE = '200'\n");
    await runInfer(context, deps, options);
    expect(stubgenRuns).toBe(firstRuns + 1);
    fs.writeFileSync(main, 'import KBEngine\nPRICE: Literal[300] = 300\n');
    await runInfer(context, deps, options);
    expect(stubgenRuns).toBe(firstRuns + 2);
    expect(fs.statSync(unrelatedStub).mtimeMs).toBe(unrelatedMtime);
  });

  it('stubgen detects a repeated signature cycle and exits within the round cap', async () => {
    const { root, scriptsRoot, files } = makeTmpWorkspace();
    const avatar = path.join(scriptsRoot, 'base', 'Avatar.py');
    fs.rmSync(avatar, { force: true });
    files.delete(avatar);
    const main = path.join(scriptsRoot, 'main.py');
    fs.writeFileSync(main, 'def inferred():\n    return 1\n');
    files.set(main, 'def inferred():\n    return 1\n');
    const binary = path.join(root, 'pyrefly-signature-cycle');
    fs.writeFileSync(binary, 'fake');
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': binary });
    let round = 0;
    const deps = {
      ...makeDeps({
        files,
        exists: candidate => candidate === binary || files.has(candidate) || fs.existsSync(candidate),
        spawn: withVersionProbe(async (_cmd, args) => {
          if (args[0] === 'stubgen') {
            round += 1;
            const output = args[args.indexOf('--output-dir') + 1]!;
            const type = round % 2 === 1 ? 'int' : 'str';
            fs.mkdirSync(output, { recursive: true });
            fs.writeFileSync(path.join(output, 'main.pyi'), `def inferred() -> ${type}: ...\n`);
          }
          return { code: 0, stdout: '', stderr: '' };
        })
      }),
      listInferenceFiles: fileSystemInferDeps.listInferenceFiles
    };
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(round).toBe(3);
    expect(result.exitCodes).toContain(-1);
  });

  it('reuse fingerprint includes inference capabilities and reruns when they change', async () => {
    const { root, scriptsRoot, files } = makeTmpWorkspace();
    const binary = path.join(root, 'pyrefly-capability-cache');
    fs.writeFileSync(binary, 'fake executable');
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': binary });
    let helpText = '--check-unannotated-defs[=<BOOL>]\n--infer-return-types <MODE>';
    let stubgenRuns = 0;
    const deps = {
      ...makeDeps({
        files,
        exists: candidate => candidate === binary || files.has(candidate) || fs.existsSync(candidate),
        spawn: async (_command: string, args: readonly string[], options: { cwd?: string }) => {
          if (args[0] === '--version') { return { code: 0, stdout: 'pyrefly 1.5.2', stderr: '' }; }
          if (args[0] === 'stubgen' && args[1] === '--help') { return { code: 0, stdout: helpText, stderr: '' }; }
          stubgenRuns += 1;
          const output = args[args.indexOf('--output-dir') + 1]!;
          for (const target of args.filter(arg => arg.endsWith('.py'))) {
            const relative = path.relative(options.cwd!, target).replace(/\.py$/i, '.pyi');
            const stub = path.join(output, relative);
            fs.mkdirSync(path.dirname(stub), { recursive: true });
            fs.writeFileSync(stub, '# generated\n');
          }
          return { code: 0, stdout: '', stderr: '' };
        }
      }),
      listInferenceFiles: fileSystemInferDeps.listInferenceFiles
    };
    const context = makeContext();
    const options = { silent: true, reuse: true };
    await runInfer(context, deps, options);
    const firstRun = stubgenRuns;
    await runInfer(context, deps, options);
    expect(stubgenRuns).toBe(firstRun);

    helpText = '--check-unannotated-defs[=<BOOL>]';
    resetInferLogForTests();
    await runInfer(context, deps, options);
    expect(stubgenRuns).toBe(firstRun + 2);
    expect(fs.existsSync(path.join(scriptsRoot, 'base', 'Avatar.py'))).toBe(true);
  });

  it('keeps the last published file when a newer save invalidates a staged batch', async () => {
    const { root, scriptsRoot, files } = makeTmpWorkspace();
    const binary = path.join(root, 'pyrefly-late');
    fs.writeFileSync(binary, 'fake');
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': binary });
    const published = path.join(root, '.kbengine', 'stubs', 'generated', 'base', 'Avatar.pyi');
    fs.mkdirSync(path.dirname(published), { recursive: true });
    fs.writeFileSync(published, 'class Avatar: ...\n');
    const spawn = async (_cmd: string, args: readonly string[]) => {
      if (args[0] === '--version') { return { code: 0, stdout: 'pyrefly 1.5.2', stderr: '' }; }
      if (args[1] === '--help') { return { code: 0, stdout: '--infer-return-types <MODE>', stderr: '' }; }
      const output = args[args.indexOf('--output-dir') + 1]!;
      const target = args.at(-1)!;
      fs.writeFileSync(path.join(output, path.basename(target) + 'i'), 'class Stale: ...\n');
      if (target === path.join(scriptsRoot, 'base', 'Avatar.py')) { invalidatePyreflyTypeQueries(root); }
      return { code: 0, stdout: '', stderr: '' };
    };
    const deps = { ...makeDeps({ files, exists: candidate => files.has(candidate) || fs.existsSync(candidate), spawn }),
      listInferenceFiles: fileSystemInferDeps.listInferenceFiles };
    await runInfer(makeContext(), deps, { silent: true });
    expect(fs.readFileSync(published, 'utf8')).toBe('class Avatar: ...\n');
    expect(pyreflyTypeQueryVersion(root, 'base')).toBeNull();
    expect(fs.readdirSync(path.join(root, '.kbengine')).some(name => name.startsWith('.infer-'))).toBe(false);
  });

  it('a failed role batch does not block a valid sibling role result', async () => {
    const { root, scriptsRoot, files } = makeTmpWorkspace();
    const main = path.join(scriptsRoot, 'main.py');
    fs.rmSync(main, { force: true });
    files.delete(main);
    const cell = path.join(scriptsRoot, 'cell', 'Avatar.py');
    fs.mkdirSync(path.dirname(cell), { recursive: true });
    fs.writeFileSync(cell, 'class Avatar: pass\n');
    files.set(cell, 'class Avatar: pass\n');
    const binary = path.join(root, 'pyrefly-role-isolation');
    fs.writeFileSync(binary, 'fake');
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': binary });
    const spawn = async (_cmd: string, args: readonly string[]) => {
      if (args[0] === '--version') { return { code: 0, stdout: 'pyrefly 1.5.2', stderr: '' }; }
      if (args[0] === 'stubgen' && args[1] === '--help') { return { code: 0, stdout: '--infer-return-types <MODE>', stderr: '' }; }
      const target = args.at(-1)!;
      if (target.includes(`${path.sep}base${path.sep}`)) { return { code: 2, stdout: '', stderr: 'base failed' }; }
      const output = args[args.indexOf('--output-dir') + 1]!;
      fs.mkdirSync(output, { recursive: true });
      fs.writeFileSync(path.join(output, path.basename(target).replace(/\.py$/i, '.pyi')), 'class Avatar: ...\n');
      return { code: 0, stdout: '', stderr: '' };
    };
    const result = await runInfer(makeContext(), makeDeps({ files, exists: candidate => candidate === binary || files.has(candidate) || fs.existsSync(candidate), spawn }), { silent: true });
    expect(result.exitCodes).toEqual([2, 0, 0]);
    expect(fs.existsSync(path.join(root, '.kbengine', 'stubs', 'generated', 'cell', 'Avatar.pyi'))).toBe(true);
    expect(fs.existsSync(path.join(root, '.kbengine', 'stubs', 'generated', 'base', 'Avatar.pyi'))).toBe(false);
  });
  it('zero exit with no matching stub outputs is rejected', async () => {
    const { root, files } = makeTmpWorkspace();
    const binary = path.join(root, 'pyrefly');
    fs.writeFileSync(binary, 'fake');
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': binary });
    const deps = { ...makeDeps({ files, exists: candidate => candidate === binary || files.has(candidate) || fs.existsSync(candidate), spawn: withVersionProbe(async () => ({ code: 0, stdout: '', stderr: '' })) }), listInferenceFiles: fileSystemInferDeps.listInferenceFiles };
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.exitCodes).toEqual([-1, -1]);

  });
  it('zero exit with outputs written to the wrong role is rejected', async () => {
    const { root, files } = makeTmpWorkspace();
    const binary = path.join(root, 'pyrefly-wrong-role');
    fs.writeFileSync(binary, 'fake');
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': binary });
    const spawn = withVersionProbe(async (_cmd, args) => {
      const output = args[args.indexOf('--output-dir') + 1]!;
      const targets = args.filter(arg => arg.endsWith('.py'));
      const wrongRole = path.resolve(output, '..');
      fs.mkdirSync(wrongRole, { recursive: true });
      for (const target of targets) {
        fs.writeFileSync(path.join(wrongRole, path.basename(target).replace(/\.py$/i, '.pyi')), '# wrong role\n');
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const deps = {
      ...makeDeps({ files, exists: candidate => candidate === binary || files.has(candidate) || fs.existsSync(candidate), spawn }),
      listInferenceFiles: fileSystemInferDeps.listInferenceFiles
    };
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.exitCodes).toEqual([-1, -1]);
  });
  it('zero exit with pre-existing outputs from an older run is rejected', async () => {
    const { root, files } = makeTmpWorkspace();
    const binary = path.join(root, 'pyrefly-stale-output');
    fs.writeFileSync(binary, 'fake');
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': binary });
    const spawn = withVersionProbe(async (_cmd, args) => {
      const output = args[args.indexOf('--output-dir') + 1]!;
      for (const target of args.filter(arg => arg.endsWith('.py'))) {
        fs.mkdirSync(output, { recursive: true });
        const stub = path.join(output, path.basename(target).replace(/\.py$/i, '.pyi'));
        fs.writeFileSync(stub, '# stale output\n');
        fs.utimesSync(stub, new Date(1), new Date(1));
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const deps = {
      ...makeDeps({ files, exists: candidate => candidate === binary || files.has(candidate) || fs.existsSync(candidate), spawn }),
      listInferenceFiles: fileSystemInferDeps.listInferenceFiles
    };
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.exitCodes).toEqual([-1, -1]);
  });
  it('非零退出码如实入账', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': '/opt/pyrefly' });
    const deps = makeDeps({
      files,
      spawn: withVersionProbe(async () => ({ code: 1, stdout: '', stderr: 'boom' }))
    });
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.status).toBe('ran');
    expect(result.exitCodes).toEqual([1, 1]);
  });

  it('memoizes legacy-option downgrade by binary version', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const binary = path.join(root, 'pyrefly-legacy-options');
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': binary });
    let helpProbes = 0;
    const stubgenArgs: string[][] = [];
    const spawn = async (_cmd: string, args: readonly string[]) => {
      if (args[0] === '--version') { return { code: 0, stdout: 'pyrefly 1.5.2', stderr: '' }; }
      if (args[0] === 'stubgen' && args[1] === '--help') { helpProbes += 1; return { code: 0, stdout: '--include-private', stderr: '' }; }
      stubgenArgs.push([...args]);
      return { code: 0, stdout: '', stderr: '' };
    };
    const deps = makeDeps({ files, exists: candidate => candidate === binary || files.has(candidate), spawn });
    windowState.reset();
    await runInfer(makeContext(), deps, { silent: true });
    await runInfer(makeContext(), deps, { silent: true });
    const lines = windowState.channels.find(entry => entry.name === 'KBEngine Infer')?.lines.join('') ?? '';
    expect(helpProbes).toBe(1);
    expect(lines.match(/pyrefly capability downgrade/g)).toHaveLength(1);
    expect(lines).toContain('--check-unannotated-defs');
    expect(lines).toContain('--infer-return-types');
    expect(stubgenArgs.every(args => !args.includes('--check-unannotated-defs=true') && !args.includes('--infer-return-types'))).toBe(true);
  });

  it('pyrefly under a python < 3.8 install dir warns in the channel; a normal path stays quiet (PYREFLY-WIN37)', async () => {
    // The reported real-machine shape: six stubgen batches all exited 0 yet no
    // .pyi appeared, and the binary lived at ...\Python\Python37\Scripts\.
    // pyrefly requires-python >= 3.8, so pip cannot have put it there — the
    // pipeline names the provenance instead of trusting the exit code.
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const win37 = 'C:\\Users\\Administrator\\AppData\\Local\\Programs\\Python\\Python37\\Scripts\\pyrefly.exe';
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': win37 });
    resetInferLogForTests();
    windowState.reset();
    const suspicious = makeDeps({
      files,
      exists: candidate => candidate === win37,
      spawn: withVersionProbe(async () => ({ code: 0, stdout: '', stderr: '' }))
    });
    const result = await runInfer(makeContext(), suspicious, { silent: true });
    expect(result.status).toBe('ran');
    const channel = windowState.channels.find(entry => entry.name === 'KBEngine Infer');
    const text = channel?.lines.join('') ?? '';
    expect(text).toContain('python 3.7');
    expect(text).toContain('requires python >= 3.8');
    // A binary outside any pythonXY directory must not carry the warning.
    resetInferLogForTests();
    windowState.reset();
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': '/opt/pyrefly' });
    const normal = makeDeps({
      files,
      spawn: withVersionProbe(async () => ({ code: 0, stdout: '', stderr: '' }))
    });
    await runInfer(makeContext(), normal, { silent: true });
    const quiet = windowState.channels.find(entry => entry.name === 'KBEngine Infer');
    expect(quiet?.lines.join('') ?? '').not.toContain('requires python >= 3.8');
  });
});

describe('activateInferPipeline(激活接线)', () => {
  it('dispose during base preparation never launches Pyrefly afterwards', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const binary = path.join(root, 'unused-pyrefly');
    fs.writeFileSync(binary, 'fixture');
    configurationOverrides.set('kbengine', {
      'infer.enabled': true, 'infer.pyreflyPath': binary, 'infer.exclusionsSync': false
    });
    const spawn = vi.spyOn(fileSystemInferDeps, 'spawn').mockResolvedValue({ code: 0, stdout: 'pyrefly 1.5.2', stderr: '' });
    const context = makeContext();
    let releasePreparation!: () => void;
    let preparationStarted!: () => void;
    const gate = new Promise<void>(resolve => { releasePreparation = resolve; });
    const started = new Promise<void>(resolve => { preparationStarted = resolve; });
    try {
      const ignite = activateInferPipeline(context, async () => {
        preparationStarted();
        await gate;
      });
      const startup = ignite();
      await started;
      for (const disposable of context.subscriptions) { disposable.dispose(); }
      releasePreparation();
      await startup;
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      releasePreparation?.();
      for (const disposable of context.subscriptions) { disposable.dispose?.(); }
      spawn.mockRestore();
    }
  });

  it.each(['watcher', 'manual'])('recovers a failed initial preparation via %s', async mode => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.exclusionsSync': false });
    const context = makeContext();
    let calls = 0;
    const ignite = activateInferPipeline(context, async () => {
      if (++calls === 1) { throw new Error('initial preparation'); }
    });
    try {
      await expect(ignite()).rejects.toThrow('initial preparation');
      if (mode === 'manual') { await commands.executeCommand('kbengine.infer.run'); }
      else {
        const watcher = allFileSystemWatchers.at(-1)!;
        for (let i = 0; i < 3; i++) { watcher.fireChange(Uri.file(path.join(root, 'scripts', 'base', 'Avatar.py'))); }
        await vi.waitFor(() => expect(calls).toBe(2), { timeout: 4000 });
      }
      expect(calls).toBe(2);
    } finally { for (const disposable of context.subscriptions) { disposable.dispose?.(); } }
  });

  it('注册两条命令，激活时不创建源码镜像', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true });
    activateInferPipeline(makeContext());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(commandRegistry.registeredCommandIds()).toContain('kbengine.infer.run');
    expect(commandRegistry.registeredCommandIds()).toContain('kbengine.managedDir.syncExclusions');
    expect(fs.existsSync(path.join(root, '.kbengine', 'inferred', 'scripts', 'main.py'))).toBe(false);
  });

  it('启动点火等待基础输入发布后才执行 Pyrefly', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const marker = path.join(root, 'stubgen-ran.txt');
    const binary = path.join(root, process.platform === 'win32' ? 'fake-pyrefly.cmd' : 'fake-pyrefly');
    const version = minPyreflyVersion();
    writeFakePyreflyFixture(binary, version, marker);
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': binary, 'infer.exclusionsSync': false });
    const context = makeContext();
    let releaseInputs!: () => void;
    let signalInputsStarted!: () => void;
    const delayedInputs = new Promise<void>(resolve => { releaseInputs = resolve; });
    const inputsStarted = new Promise<void>(resolve => { signalInputsStarted = resolve; });
    const ignite = activateInferPipeline(context, async () => {
      signalInputsStarted();
      await delayedInputs;
    });

    const startup = ignite();
    await inputsStarted;
    expect(fs.existsSync(marker)).toBe(false);
    releaseInputs();
    await startup;
    expect(fs.readFileSync(marker, 'utf8')).toContain('stubgen');
    for (const disposable of context.subscriptions) { disposable.dispose?.(); }
  });

  it('手动 Pyrefly 命令等待基础桩准备完成', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const marker = path.join(root, 'manual-stubgen-ran.txt');
    const binary = path.join(root, process.platform === 'win32' ? 'fake-manual-pyrefly.cmd' : 'fake-manual-pyrefly');
    const version = minPyreflyVersion();
    writeFakePyreflyFixture(binary, version, marker);
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': binary, 'infer.exclusionsSync': false });
    const context = makeContext();
    let releaseInputs!: () => void;
    let signalInputsStarted!: () => void;
    const delayedInputs = new Promise<void>(resolve => { releaseInputs = resolve; });
    const inputsStarted = new Promise<void>(resolve => { signalInputsStarted = resolve; });
    activateInferPipeline(context, async () => {
      signalInputsStarted();
      await delayedInputs;
    });

    const manualRun = commands.executeCommand('kbengine.infer.run');
    await inputsStarted;
    expect(fs.existsSync(marker)).toBe(false);
    releaseInputs();
    await manualRun;
    expect(fs.readFileSync(marker, 'utf8')).toContain('stubgen');
    for (const disposable of context.subscriptions) { disposable.dispose?.(); }
  });

  it('源码 watcher 等待更新后的基础桩再重跑 Pyrefly', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const marker = path.join(root, 'watcher-stubgen-ran.txt');
    const binary = path.join(root, process.platform === 'win32' ? 'fake-watcher-pyrefly.cmd' : 'fake-watcher-pyrefly');
    const version = minPyreflyVersion();
    writeFakePyreflyFixture(binary, version, marker);
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': binary, 'infer.exclusionsSync': false });
    const context = makeContext();
    let prepareCalls = 0;
    let releaseRefresh!: () => void;
    let signalRefreshStarted!: () => void;
    let signalSecondGeneration!: () => void;
    let generatedRounds = 0;
    const delayedRefresh = new Promise<void>(resolve => { releaseRefresh = resolve; });
    const refreshStarted = new Promise<void>(resolve => { signalRefreshStarted = resolve; });
    const secondGeneration = new Promise<void>(resolve => { signalSecondGeneration = resolve; });
    const generationSubscription = onDidGenerateInferredStubs(() => {
      generatedRounds += 1;
      if (generatedRounds === 2) { signalSecondGeneration(); }
    });
    const baseStub = path.join(root, '.kbengine', 'stubs', 'base', 'KBE.pyi');
    const ignite = activateInferPipeline(context, async () => {
      prepareCalls += 1;
      fs.mkdirSync(path.dirname(baseStub), { recursive: true });
      fs.writeFileSync(baseStub, prepareCalls === 1 ? '# initial base\n' : '# updated base\n');
      if (prepareCalls === 2) {
        signalRefreshStarted();
        await delayedRefresh;
      }
    });
    try {
      await ignite();
      const initialRuns = fs.readFileSync(marker, 'utf8').trim().split(/\r?\n/).length;
      const watcher = allFileSystemWatchers.at(-1)!;
      watcher.fireChange(Uri.file(path.join(root, 'scripts', 'base', 'Avatar.py')));
      await refreshStarted;
      expect(fs.readFileSync(marker, 'utf8').trim().split(/\r?\n/)).toHaveLength(initialRuns);
      expect(fs.readFileSync(baseStub, 'utf8')).toBe('# updated base\n');
      releaseRefresh();
      await secondGeneration;
      expect(fs.readFileSync(marker, 'utf8').trim().split(/\r?\n/).length).toBeGreaterThan(initialRuns);
      expect(generatedRounds).toBe(2);
    } finally {
      releaseRefresh?.();
      generationSubscription.dispose();
      for (const disposable of context.subscriptions) { disposable.dispose?.(); }
    }
  });
});

/* ---------------- KR-AUD-56: watcher 防抖 + 在途互斥 ---------------- */

describe('KR-AUD-56: 副本同步调度器(防抖 + 在途互斥,dirty 补一轮)', () => {
  it('连发多次 schedule 折叠为一轮(防抖窗内不执行)', async () => {
    const { createCopySyncScheduler } = await import('../src/inferPipeline');
    let runs = 0;
    const scheduler = createCopySyncScheduler(async () => { runs += 1; }, 60);
    try {
      scheduler.schedule();
      scheduler.schedule();
      scheduler.schedule();
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(runs, '防抖窗内不得执行').toBe(0);
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(runs, '防抖窗过后恰好执行一轮').toBe(1);
    } finally {
      scheduler.dispose();
    }
  });

  it('在途时 schedule 不并发:运行结束后 dirty 补恰一轮', async () => {
    const { createCopySyncScheduler } = await import('../src/inferPipeline');
    let runs = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const scheduler = createCopySyncScheduler(async () => {
      runs += 1;
      if (runs === 1) {
        await firstGate;
      }
    }, 10);
    try {
      scheduler.schedule();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(runs).toBe(1);
      // 在途期间连发多次:不并发开第二轮,只置 dirty
      scheduler.schedule();
      scheduler.schedule();
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(runs, '在途期间不得并发第二轮').toBe(1);
      releaseFirst();
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(runs, '结束后 dirty 补恰一轮(多次置位折叠)').toBe(2);
    } finally {
      scheduler.dispose();
    }
  });

  it('run 抛错被吞不产生未处理拒绝;dispose 清挂起防抖不再执行', async () => {
    let runs = 0;
    const boom = createCopySyncScheduler(async () => {
      runs += 1;
      throw new Error('boom');
    }, 20);
    boom.schedule();
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(runs).toBe(1);
    boom.dispose();
    // dispose 清掉 10s 挂起防抖:此后不再执行
    const pending = createCopySyncScheduler(async () => { runs += 10; }, 10_000);
    pending.schedule();
    pending.dispose();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(runs).toBe(1);
  });
});

describe('fileSystemInferDeps 真依赖装配层(覆盖补测)', () => {
  it('fs 面:exists/mkdir/deleteFile(缺文件不抛)/listDir(缺目录空表)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-infer-deps-'));
    try {
      const file = path.join(dir, 'a.txt');
      expect(fileSystemInferDeps.exists(file)).toBe(false);
      fileSystemInferDeps.mkdir(path.join(dir, 'nested', 'deep'));
      expect(fs.existsSync(path.join(dir, 'nested', 'deep'))).toBe(true);
      fileSystemInferDeps.writeText(file, 'hello');
      expect(fileSystemInferDeps.exists(file)).toBe(true);
      // 缺文件删除不抛;存在文件删除生效
      fileSystemInferDeps.deleteFile(path.join(dir, 'missing.txt'));
      fileSystemInferDeps.deleteFile(file);
      expect(fs.existsSync(file)).toBe(false);
      fs.writeFileSync(path.join(dir, 'sub.py'), 'x = 1');
      const entries = fileSystemInferDeps.listDir(dir);
      expect(entries.some(entry => entry.name === 'sub.py' && !entry.isDir)).toBe(true);
      expect(fileSystemInferDeps.listDir(path.join(dir, 'no-such'))).toEqual([]);
      // 根上溯:命中与未命中(走到底返回 null)
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'inner'), { recursive: true });
      expect(fileSystemInferDeps.findGitRoot(path.join(dir, 'inner'))).toBe(dir);
      expect(fileSystemInferDeps.findSvnRoot(dir)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spawn 面:真进程 stdout/stderr 收集 + 命令不存在 error 臂', async () => {
    const ok = await fileSystemInferDeps.spawn('echo', ['hi'], { cwd: os.tmpdir() });
    expect(ok.code).toBe(0);
    expect(ok.stdout.trim()).toBe('hi');
    const loud = await fileSystemInferDeps.spawn('sh', ['-c', 'echo err >&2'], { cwd: os.tmpdir() });
    expect(loud.code).toBe(0);
    expect(loud.stderr.trim()).toBe('err');
    const bad = await fileSystemInferDeps.spawn('kode-no-such-binary-xyz', [], { cwd: os.tmpdir() });
    expect(bad.code).toBe(-1);
  });

  it('listInferenceFiles missing root does not throw: ENOENT is transient, one channel line (CI-FLAKE-TEARDOWN-001)', async () => {
    // The root is gone before the scan starts (the real shape of the race
    // between test tmpdir teardown and the activation fire-and-forget chain):
    // scanInferenceTree used to rethrow the readdir ENOENT, the chain's
    // onError popped a warning popup, and the drift-command test's empty
    // messages.warning assertion went red. After the fix: one transient
    // channel line + whatever was already seen, no throw.
    resetInferLogForTests();
    windowState.reset(); // drop channel lines accumulated by earlier tests in this file
    const vanished = path.join(os.tmpdir(), `kode-infer-vanished-${process.pid}-${Date.now()}`);
    const files = await fileSystemInferDeps.listInferenceFiles?.(vanished, /\.py$/);
    expect(files).toEqual([]);
    const channel = windowState.channels.find(entry => entry.name === 'KBEngine Infer');
    expect(channel?.lines.join('')).toContain('scripts tree vanished during scan');
  });
});

describe('runInfer 非静默播报面(覆盖补测)', () => {
  // 同 runInfer 组:机制 opt-in,开关关闭例自带 false 覆写。
  beforeEach(() => {
    configurationOverrides.set('kbengine', { 'infer.enabled': true });
  });

  it('开关关闭非静默:提示已关闭即止', async () => {
    configurationOverrides.set('kbengine', { 'infer.enabled': false });
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const result = await runInfer(makeContext(), makeDeps({ files }));
    expect(result.status).toBe('disabled');
    expect(messages.info.some(text => text.includes('pyrefly 推断已关闭'))).toBe(true);
  });

  it('未找到 pyrefly 非静默:警告弹窗带安装途径(INFER-VERSION-GATE-001 信息→警告)', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const result = await runInfer(makeContext(), makeDeps({ files, exists: () => false }));
    expect(result.status).toBe('not-found');
    expect(messages.warning.some(text => text.includes('pip install pyrefly'))).toBe(true);
  });

  it('ran 非静默:全零退出码报完成;非零报明细', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': '/opt/pyrefly' });
    await runInfer(makeContext(), makeDeps({ files }));
    expect(messages.info.some(text => text.includes('pyrefly 类型桩生成完成'))).toBe(true);
    messages.info.length = 0;
    await runInfer(makeContext(), makeDeps({
      files,
      spawn: withVersionProbe(async () => ({ code: 2, stdout: '', stderr: '' }))
    }));
    expect(messages.info.some(text => text.includes('退出码非 0') && text.includes('2'))).toBe(true);
  });
});

describe('infer 激活命令处理器(覆盖补测)', () => {
  it('kbengine.infer.run:关闭时提示即止,零动作', async () => {
    stubWorkspace.workspaceFolders = [];
    const context = makeContext();
    activateInferPipeline(context);
    configurationOverrides.set('kbengine', { 'infer.enabled': false });
    await commands.executeCommand('kbengine.infer.run');
    expect(messages.info.some(text => text.includes('pyrefly 推断已关闭'))).toBe(true);
  });

  it('kbengine.infer.run:先准备基础桩，二进制执行失败时保留源码原样', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    // With the version gate (INFER-VERSION-GATE-001), the stub binary must
    // answer --version to reach stubgen; the stubgen arm exits 1 to replay
    // the original "binary fails" scenario.
    const bin = path.join(root, process.platform === 'win32' ? 'fake-pyrefly.cmd' : 'fake-pyrefly');
    const version = minPyreflyVersion();
    writeFakePyreflyFixture(bin, version, undefined, 1);
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': bin, 'infer.exclusionsSync': false });
    const context = makeContext();
    let prepared = false;
    activateInferPipeline(context, async () => { prepared = true; });
    await commands.executeCommand('kbengine.infer.run');
    expect(prepared).toBe(true);
    expect(messages.info.some(text => text.includes('退出码非 0'))).toBe(true);
    expect(fs.existsSync(path.join(root, '.kbengine', 'inferred', 'scripts', 'main.py'))).toBe(false);
    const source = path.join(root, 'scripts', 'main.py');
    expect(fs.readFileSync(source, 'utf8')).toBe(files.get(source));
  });

  it('kbengine.managedDir.syncExclusions:空工作区空转不抛', async () => {
    stubWorkspace.workspaceFolders = [];
    const context = makeContext();
    activateInferPipeline(context);
    await commands.executeCommand('kbengine.managedDir.syncExclusions');
    expect(messages.error).toHaveLength(0);
  });
});

describe('pyrefly 调用记录(OUTPUT 通道,2026-11-27 用户令)', () => {
  const inferLines = (): string => {
    const channel = windowState.channels.find(entry => entry.name === 'KBEngine Infer');
    return (channel?.lines ?? []).join('');
  };

  beforeEach(() => {
    resetInferLogForTests();
    windowState.reset();
    configurationOverrides.set('kbengine', { 'infer.enabled': true });
  });

  it('开关关闭:disabled 行入账,不 spawn', async () => {
    configurationOverrides.set('kbengine', { 'infer.enabled': false });
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    let spawned = 0;
    const deps = makeDeps({ files, spawn: async () => { spawned += 1; return { code: 0, stdout: '', stderr: '' }; } });
    await runInfer(makeContext(), deps, { silent: true });
    expect(inferLines()).toContain('disabled');
    expect(spawned).toBe(0);
  });

  it('pyrefly 未找到:not-found 行入账', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    const deps = makeDeps({ files, exists: () => false });
    await runInfer(makeContext(), deps, { silent: true });
    expect(inferLines()).toContain('pipx install pyrefly');
  });

  it('成功批次:二进制定位 + stubgen 行带 exit 0 与输出目录 + done 汇总', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': '/opt/pyrefly' });
    const deps = makeDeps({ files });
    await runInfer(makeContext(), deps, { silent: true });
    const text = inferLines();
    expect(text).toContain('pyrefly binary: /opt/pyrefly');
    expect(text).toMatch(/stubgen 1 files -> .*generated.*\(exit 0/);
    expect(text).toContain('done: 2 batches');
  });

  it('K-ASSETSROOT-INFER-001:kbengine.assetsRoot 指向自定义布局(四约定候选全落空)→ stub 照常生成,日志出现该根', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-infer-ar-'));
    tmpRoots.push(root);
    // Deliberately NOT one of the conventional layouts: no scripts/, no
    // assets/, no server_assets/, and a subdir name that evades `*_assets`.
    const assetsRoot = path.join(root, 'mygame_src');
    const scriptsRoot = path.join(assetsRoot, 'scripts');
    fs.mkdirSync(path.join(scriptsRoot, 'base'), { recursive: true });
    const avatar = path.join(scriptsRoot, 'base', 'Avatar.py');
    fs.writeFileSync(avatar, 'class Avatar:\n    pass\n');
    const files = new Map<string, string>([[avatar, 'class Avatar:\n    pass\n']]);
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': '/opt/pyrefly', 'assetsRoot': assetsRoot });
    const deps = makeDeps({ files });
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.status).toBe('ran');
    expect(result.exitCodes).toEqual([0]);
    const text = inferLines();
    expect(text.replace(/\\/g, '/')).toContain(scriptsRoot.replace(/\\/g, '/'));
    expect(text).toMatch(/stubgen 1 files -> .*generated.*\(exit 0/);
  });

  it('K-ASSETSROOT-INFER-001:候选全空 → 诚实零迭代行(已尝试清单 + assetsRoot 提示),不再静默', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-infer-empty-'));
    tmpRoots.push(root);
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': '/opt/pyrefly' });
    const deps = makeDeps({ files: new Map() });
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.status).toBe('ran');
    const text = inferLines();
    expect(text).toContain('no scripts root found under');
    expect(text).toContain('tried:');
    expect(text).toContain('kbengine.assetsRoot');
    const triedLine = text.split('\n').find(line => line.includes('no scripts root found under')) ?? '';
    expect(triedLine.replace(/\\/g, '/')).toContain(path.join(root, 'scripts').replace(/\\/g, '/'));
  });

  it('非零退出:stderr 尾随入账(失败原因用户可见)', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': '/opt/pyrefly' });
    const deps = makeDeps({ files, spawn: withVersionProbe(async () => ({ code: 1, stdout: '', stderr: 'boom: bad config' })) });
    await runInfer(makeContext(), deps, { silent: true });
    const text = inferLines();
    expect(text).toMatch(/exit 1/);
    expect(text).toContain('boom: bad config');
  });

  it('reuse 指纹命中:skipped 行入账(调用记录含「为何没调」)', async () => {
    const { root, files } = makeTmpWorkspace();
    const binary = path.join(root, 'pyrefly');
    fs.writeFileSync(binary, '');
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': binary });
    const deps = {
      ...makeDeps({
        files,
        spawn: withVersionProbe(async (_cmd, args) => {
          const output = args[args.indexOf('--output-dir') + 1];
          fs.mkdirSync(output, { recursive: true });
          fs.writeFileSync(path.join(output, path.basename(args.at(-1)!) + 'i'), '# Generated');
          return { code: 0, stdout: '', stderr: '' };
        })
      }),
      listInferenceFiles: fileSystemInferDeps.listInferenceFiles
    };
    const context = makeContext();
    const options = { silent: true, reuse: true };
    await runInfer(context, deps, options);
    await runInfer(context, deps, options);
    expect(inferLines()).toContain('skipped (unchanged)');
  });
});

describe('pyrefly 空转/无源调用记录(2026-12-02 用户令)', () => {
  const inferLines = (): string => {
    const channel = windowState.channels.find(entry => entry.name === 'KBEngine Infer');
    return (channel?.lines ?? []).join('');
  };

  beforeEach(() => {
    resetInferLogForTests();
    windowState.reset();
    configurationOverrides.set('kbengine', { 'infer.enabled': true });
  });

  it('无源 scripts 根:skip 行逐根入账,聚合「found no python scripts」收尾', async () => {
    const { root } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': '/opt/pyrefly' });
    const deps = makeDeps({ files: new Map() });
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.status).toBe('ran');
    expect(result.exitCodes).toEqual([]);
    const text = inferLines();
    expect(text).toContain('no python sources under');
    expect(text).toContain('found no python scripts');
  });

  it('空转:点火前 watcher 事件只记一次 idle 行(为何没跑用户可见)', async () => {
    const context = makeContext();
    activateInferPipeline(context);
    const watcher = allFileSystemWatchers.at(-1)!;
    watcher.fireChange(Uri.file('/ws/scripts/base/A.py'));
    await new Promise(resolve => setTimeout(resolve, 1400));
    watcher.fireChange(Uri.file('/ws/scripts/base/B.py'));
    await new Promise(resolve => setTimeout(resolve, 1400));
    const idleLines = inferLines().match(/pyrefly pipeline idle/g) ?? [];
    expect(idleLines).toHaveLength(1);
    expect(inferLines()).toContain('watcher events are held');
  });
});

describe('INFER-VERSION-GATE-001 版本闸/自动安装/stderr 透传/离线下载面', () => {
  const inferLines = (): string => {
    const channel = windowState.channels.find(entry => entry.name === 'KBEngine Infer');
    return (channel?.lines ?? []).join('');
  };
  // The gate floor is platform-conditional (win32 >= 1.5.2): the manual
  // download URL is pinned to the same floor by pyreflyManualUrls().
  const assetUrlForCurrentPlatform = (): string =>
    `https://github.com/facebook/pyrefly/releases/download/${minPyreflyVersion()}/${PLATFORM_ASSETS[currentPlatformAssetKey(process.platform, process.arch)!]}`;

  beforeEach(() => {
    resetInferLogForTests();
    windowState.reset();
    configurationOverrides.set('kbengine', { 'infer.enabled': true });
  });

  it('0.14.0 低于最低要求:不起 stubgen,警告带升级命令,通道带三要素(命令/URL/放置说明)', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': '/opt/pyrefly' });
    const spawned: string[][] = [];
    const deps = makeDeps({
      files,
      spawn: async (_cmd, args) => {
        spawned.push([...args]);
        return args[0] === '--version'
          ? { code: 0, stdout: 'pyrefly 0.14.0', stderr: '' }
          : { code: 0, stdout: '', stderr: '' };
      }
    });
    const result = await runInfer(makeContext(), deps);
    expect(result.status).toBe('not-found');
    expect(result.message).toContain('0.14.0');
    // stubgen must never start: the only spawn was the version probe
    expect(spawned).toEqual([['--version']]);
    expect(messages.warning.some(text => text.includes('pip install -U pyrefly'))).toBe(true);
    const text = inferLines();
    expect(text).toContain(`pyrefly version 0.14.0 is below the minimum ${minPyreflyVersion()}`);
    // Three elements: command / offline download URL (platform asset + sha256) / placement hint
    expect(text).toContain('pip install -U pyrefly');
    expect(text).toContain(assetUrlForCurrentPlatform());
    expect(text).toContain('.sha256');
    expect(text).toContain('kbengine.infer.pyreflyPath');
  });

  it('版本解析失败按未知处理:同样提示不静默', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': '/opt/pyrefly' });
    const spawned: string[][] = [];
    const deps = makeDeps({
      files,
      spawn: async (_cmd, args) => {
        spawned.push([...args]);
        return args[0] === '--version'
          ? { code: 0, stdout: 'pyrefly beta snapshot', stderr: '' }
          : { code: 0, stdout: '', stderr: '' };
      }
    });
    const result = await runInfer(makeContext(), deps);
    expect(result.status).toBe('not-found');
    // K-INFER-VERSION-GATE-002: unknown is not "below minimum" — the copy
    // says what could not be determined and echoes the binary's own words.
    expect(result.message).toContain('could not be determined');
    expect(spawned).toEqual([['--version']]);
    const text = inferLines();
    expect(text).toContain('could not determine pyrefly version from binary output');
    expect(text).toContain('pyrefly beta snapshot');
    expect(text).not.toContain('below the minimum');
    expect(messages.warning.some(text => text.includes('pip install -U pyrefly'))).toBe(true);
  });

  it('弹窗按钮:升级命令开终端执行;复制下载地址进剪贴板;手动触发每次重弹(无持久抑制)', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': '/opt/pyrefly' });
    const deps = makeDeps({
      files,
      spawn: async (_cmd, args) =>
        args[0] === '--version'
          ? { code: 0, stdout: 'pyrefly 0.14.0', stderr: '' }
          : { code: 0, stdout: '', stderr: '' }
    });
    const defaultShowWarningMessage = window.showWarningMessage;
    let pick: string | undefined;
    const popups: string[] = [];
    window.showWarningMessage = (async (message: string, ..._items: string[]) => {
      popups.push(message);
      return pick;
    }) as typeof window.showWarningMessage;
    try {
      pick = 'pip install -U pyrefly';
      await runInfer(makeContext(), deps);
      expect(terminals).toHaveLength(1);
      expect(terminals[0].sentText).toEqual(['pip install -U pyrefly']);
      expect(terminals[0].shown).toBe(true);

      pick = 'copy download URL';
      await runInfer(makeContext(), deps);
      expect(clipboardWrites).toEqual([assetUrlForCurrentPlatform()]);
      // No persistent suppression: two manual triggers, two popups
      expect(popups).toHaveLength(2);
    } finally {
      window.showWarningMessage = defaultShowWarningMessage;
    }
  });

  it('自动安装成功:重跑发现链,stubgen 起跑', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': '/opt/pyrefly-auto' });
    let pipSeen = false;
    const spawned: string[][] = [];
    const deps = makeDeps({
      files,
      exists: (p: string) => (p === '/opt/pyrefly-auto' ? pipSeen : files.has(p) || fs.existsSync(p)),
      spawn: async (_cmd, args) => {
        spawned.push([...args]);
        if (args[0] === 'install') {
          pipSeen = true;
          return { code: 0, stdout: '', stderr: '' };
        }
        return args[0] === '--version'
          ? { code: 0, stdout: 'pyrefly 1.5.2', stderr: '' }
          : { code: 0, stdout: '', stderr: '' };
      }
    });
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.status).toBe('ran');
    expect(result.pyreflyPath).toBe('/opt/pyrefly-auto');
    // pip install -> version probe -> capability help -> two stubgen batches
    expect(spawned).toHaveLength(5);
    expect(spawned[0]).toEqual(['install', 'pyrefly']);
    expect(spawned[1]).toEqual(['--version']);
    expect(spawned[2]).toEqual(['stubgen', '--help']);
    expect(spawned[3][0]).toBe('stubgen');
    const text = inferLines();
    expect(text).toContain('attempting auto-install');
    expect(text).toContain('pyrefly auto-installed: /opt/pyrefly-auto');
  });

  it('自动安装失败:警告带手动命令;每会话只试一次', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    let pipRuns = 0;
    const deps = makeDeps({
      files,
      exists: () => false,
      spawn: async (_cmd, args) => {
        if (args[0] === 'install') {
          pipRuns += 1;
          return { code: 1, stdout: '', stderr: 'pip: offline' };
        }
        return { code: 0, stdout: 'pyrefly 1.5.1', stderr: '' };
      }
    });
    const result = await runInfer(makeContext(), deps);
    expect(result.status).toBe('not-found');
    expect(pipRuns).toBe(1);
    expect(messages.warning.some(text => text.includes('pip install pyrefly'))).toBe(true);
    const text = inferLines();
    expect(text).toContain('attempting auto-install');
    expect(text).toContain('pipx install pyrefly');
    await runInfer(makeContext(), deps);
    // Second run never re-runs pip (once per session); still honestly not-found
    expect(pipRuns).toBe(1);
  });

  it('stubgen 非零退出:stderr 进通道,首见弹窗一次(静默/手动一视同仁)', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': '/opt/pyrefly' });
    const deps = makeDeps({
      files,
      spawn: withVersionProbe(async () => ({ code: 1, stdout: '', stderr: 'boom: bad config' }))
    });
    await runInfer(makeContext(), deps, { silent: true });
    expect(inferLines()).toContain('boom: bad config');
    expect(messages.warning.some(text => text.includes('stderr is in the KBEngine Infer output'))).toBe(true);
    await runInfer(makeContext(), deps, { silent: true });
    expect(messages.warning.filter(text => text.includes('stderr is in the KBEngine Infer output'))).toHaveLength(1);
  });
});

describe('INFER-VERSION-GATE-002 stderr 版本面/拒绝回显/unknown 文案', () => {
  const inferLines = (): string => {
    const channel = windowState.channels.find(entry => entry.name === 'KBEngine Infer');
    return (channel?.lines ?? []).join('');
  };

  beforeEach(() => {
    resetInferLogForTests();
    windowState.reset();
    configurationOverrides.set('kbengine', { 'infer.enabled': true });
  });

  it('版本横幅在 stderr 的自装二进制照样过闸:显式 pyreflyPath 正常 stubgen', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': '/opt/pyrefly' });
    const spawned: string[][] = [];
    const deps = makeDeps({
      files,
      spawn: async (_cmd, args) => {
        spawned.push([...args]);
        if (args[0] === 'stubgen' && args[1] !== '--help') { writeFakeStubgenOutputs(args); }
        // Banner comes from stderr only; the version must clear the platform
        // floor (win32 is 1.5.2, not 1.2.0) to prove the gate parses stderr.
        return args[0] === '--version'
          ? { code: 0, stdout: '', stderr: `pyrefly ${minPyreflyVersion()}` }
          : { code: 0, stdout: '', stderr: '' };
      }
    });
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.status).toBe('ran');
    expect(result.exitCodes).toEqual([0, 0]); // two stubgen batches, both fine
    // The probe ran first, then stubgen actually started (gate passed).
    expect(spawned[0]).toEqual(['--version']);
    expect(spawned.length).toBeGreaterThan(1);
    expect(inferLines()).not.toContain('below the minimum');
  });

  it('below-minimum 拒绝:无论退出码都回显二进制原话(stdout 有 semver + stderr 噪声)', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': '/opt/pyrefly' });
    const deps = makeDeps({
      files,
      spawn: async (_cmd, args) =>
        args[0] === '--version'
          ? { code: 0, stdout: 'pyrefly 0.14.0', stderr: 'wrapper: using bundled python 3.11' }
          : { code: 0, stdout: '', stderr: '' }
    });
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.status).toBe('not-found');
    const text = inferLines();
    expect(text).toContain(`pyrefly version 0.14.0 is below the minimum ${minPyreflyVersion()}`);
    // Exit code 0 must still echo: the user reads what their binary said.
    expect(text).toContain('pyrefly output:');
    expect(text).toContain('wrapper: using bundled python 3.11');
  });

  it('unknown:文案 cannot determine + 回显原话,不再谎报 below-minimum', async () => {
    const { root, files } = makeTmpWorkspace();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.enabled': true, 'infer.pyreflyPath': '/opt/pyrefly' });
    const deps = makeDeps({
      files,
      spawn: async (_cmd, args) =>
        args[0] === '--version'
          ? { code: 0, stdout: '', stderr: 'unrelated banner' }
          : { code: 0, stdout: '', stderr: '' }
    });
    const result = await runInfer(makeContext(), deps, { silent: true });
    expect(result.status).toBe('not-found');
    expect(result.message).toContain('could not be determined');
    const text = inferLines();
    expect(text).toContain('could not determine pyrefly version from binary output');
    expect(text).toContain('unrelated banner');
    expect(text).not.toContain('below the minimum');
  });
});
