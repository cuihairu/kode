/**
 * KODE-CFG-017 装配层：pyrefly 推断管道的 vscode 接线。
 * - 隔离面（managedDirExclusions）：search.exclude / files.watcherExclude /
 *   gitignore，VCS 感知、只管理自己那一段、.gitignore 绝不创建；
 * - 推断层：Pyrefly 读取原始 scripts，产物写入托管目录的 stubs/generated/。
 *
 * 项目桩的输出目录必须位于工作区托管目录中。
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import * as vscode from 'vscode';
import { InferredDirEntry, listSourceFiles } from './backend/pythonSourceScan';
import { pathApiFor } from './backend/workspacePath';
import { detectVcs, planExclusion, planGitignoreAdd, type ManagedExclusionEntry } from './backend/managedDirExclusions';
import { fileSystemScriptRootDeps, pythonScriptRootCandidateTries, pythonScriptRootCandidates } from './pythonExtraPaths';
import {
  MIN_PYREFLY_VERSION,
  SOURCE_WRITE_SCOPE_MANAGED,
  SpawnFn,
  assertWritable,
  autoInstallPyrefly,
  currentPlatformAssetKey,
  discoverPyrefly,
  isPyreflyPathOnUnsupportedPython,
  isPyreflyVersionSufficient,
  parsePyreflyVersion,
  pythonVersionFromBinaryPath,
  pyreflyManualDownloadUrls
} from './backend/pyreflyInfer';
import { kbeStubDir, readManagedDirSetting, readStubDirSetting, resolveManagedDirName, resolveStubDir } from './pythonStubExport';
import { processStubRoot, pythonProcessFromPath } from './backend/pythonProcess';
import { generatedStubPath } from './backend/inferredEnrichment';
import { spawnProcess } from './backend/processManager';
import { PythonStubStateCodeLensProvider } from './pythonStubStateLens';
import { l10nText } from './nlsRuntime';

// ---------------------------------------------------------------------------
// 调用记录通道(2026-11-27 用户令「调用 pyrefly 要能看到调用记录」):每次
// 推断运行的关键决策与批次结果都入账 OUTPUT——开/关、二进制定位、指纹跳过、
// 每批 stubgen 的文件数/输出目录/退出码/耗时、非零退出时的 stderr 尾随。
// 此前失败只进 console.warn(宿主控制台,用户不可见),激活/观察器路径全程
// 静默 → 用户侧零调用记录。懒建单例(真实宿主同名通道合一);测试面经
// resetInferLogForTests 复位。
// ---------------------------------------------------------------------------

let inferLogChannel: vscode.OutputChannel | null = null;

// INFER-VERSION-GATE-001 (user order 2026-12-02): the stderr passthrough
// popup fires once per session (the channel tail lines are unlimited);
// auto-install is attempted once per session so watcher ignites never re-run
// pip on every event. Both reset via resetInferLogForTests.
let pyreflyStderrNoticeShown = false;
let pyreflyAutoInstallAttempted = false;

function inferLog(): vscode.OutputChannel {
  inferLogChannel ??= vscode.window.createOutputChannel(l10nText('KBEngine Infer'));
  return inferLogChannel;
}

function logInferLine(line: string): void {
  try {
    inferLog().appendLine(line);
  } catch {
    // 受限宿主无 OUTPUT 面:记录缺失不拖垮推断本身
  }
}

/** Popup button action: run the install/upgrade command in an integrated
 * terminal (sendText's default trailing newline executes it). */
async function runInstallCommandInTerminal(command: string): Promise<void> {
  try {
    const terminal = vscode.window.createTerminal({
      name: 'pyrefly',
      cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
    });
    terminal.sendText(command);
    terminal.show();
  } catch {
    // Restricted hosts may not offer terminals; the popup text already
    // carries the manual command, so never let this break the caller.
  }
}

/**
 * Manual offline install face (INFER-VERSION-GATE-001 follow-up, user order
 * 2026-12-02): intranet machines may have no working pip at all, so every
 * failure text carries the official binary download URL. The version pinned
 * into the URL is the gate floor MIN_PYREFLY_VERSION — offline we cannot know
 * the newest tag, and the floor's artifacts are known to pass the gate; the
 * always-current releases page is listed separately for online users.
 */
const pyreflyManualUrls = (): ReturnType<typeof pyreflyManualDownloadUrls> =>
  pyreflyManualDownloadUrls(MIN_PYREFLY_VERSION, currentPlatformAssetKey(process.platform, process.arch) ?? '');

function logManualInstallHint(): void {
  const urls = pyreflyManualUrls();
  if (!urls) {
    return;
  }
  logInferLine(l10nText('pyrefly auto-install failed; manual install: ① command: pip install -U pyrefly ② offline: download {assetUrl} (sha256: {sha256Url}), unpack and put the pyrefly binary on PATH or set kbengine.infer.pyreflyPath to its absolute path', { assetUrl: urls.assetUrl, sha256Url: urls.sha256Url }));
  logInferLine(l10nText('pypi wheel fallback: {url} (latest releases: {page})', {
    url: urls.pypiUrl,
    page: urls.releasesPage
  }));
}

/** "Copy download URL" popup button action: platform asset URL to clipboard. */
async function copyDownloadUrlToClipboard(): Promise<void> {
  const urls = pyreflyManualUrls();
  if (!urls) {
    return;
  }
  try {
    await vscode.env.clipboard.writeText(urls.assetUrl);
  } catch {
    // Restricted host without a clipboard face: the channel text already
    // carries the full URL, so never let this break the caller.
  }
}

/** 测试面:清懒建单例(配合 windowState.reset,避免跨用例拿到旧通道对象) */
export function resetInferLogForTests(): void {
  inferLogChannel = null;
  pyreflyStderrNoticeShown = false;
  pyreflyAutoInstallAttempted = false;
}

// ---------------------------------------------------------------------------
// 设置键（package.json contributes.configuration 同步）
// ---------------------------------------------------------------------------

export const INFER_ENABLED_KEY = 'infer.enabled';
export const INFER_ENABLED_DEFAULT = true;
export const INFER_PYREFLY_PATH_KEY = 'infer.pyreflyPath';
export const INFER_PYTHON_VERSION_KEY = 'infer.pythonVersion';
export const INFER_PYTHON_VERSION_DEFAULT = '3.7';
export const INFER_SOURCE_WRITE_KEY = 'infer.sourceWrite';
export const INFER_EXCLUSIONS_SYNC_KEY = 'infer.exclusionsSync';
export const INFER_EXCLUSIONS_SYNC_DEFAULT = true;

/** workspaceState 键：上次写入的 search.exclude 管理段（每工作区一键） */
function searchExcludeManagedKey(workspaceRoot: string): string {
  return `infer.searchExclude.managed:${workspaceRoot}`;
}

/** workspaceState 键：上次写入的 files.watcherExclude 管理段（每工作区一键） */
function watcherExcludeManagedKey(workspaceRoot: string): string {
  return `infer.watcherExclude.managed:${workspaceRoot}`;
}

/** workspaceState 键：.gitignore 条目写一次记忆（每 仓根×托管目录名 一键）。
 * A 案（2026-11-11 用户令「万一用户想保存呢」）：kode 至多补写一次——记忆
 * 在场后条目再缺失 = 用户故意删除（想把 .kbengine 入库）= 尊重，激活期永不
 * 补回；误提交含密码 debug.json 的风险由 KBE-CFG-004 诊断继续兜底。键带
 * managedDir：用户改托管目录名后新名另起一键，新名仍可补写一次。 */
function gitignoreWriteOnceKey(repoRoot: string, managedDir: string): string {
  return `infer.gitignore.writeOnce:${repoRoot}:${managedDir}`;
}

export interface InferPipelineDeps {
  exists: (absPath: string) => boolean;
  readText: (absPath: string) => string | null;
  writeText: (absPath: string, content: string) => void;
  mkdir: (absPath: string) => void;
  deleteFile: (absPath: string) => void;
  listDir: (absPath: string) => readonly InferredDirEntry[];
  findGitRoot: (startDir: string) => string | null;
  findSvnRoot: (startDir: string) => string | null;
  spawn: SpawnFn;
  listInferenceFiles?: typeof scanInferenceTree;
}

async function scanInferenceTree(root: string, pattern: RegExp, skipGenerated = false): Promise<Array<[string, number, number]>> {
  const files: Array<[string, number, number]> = [];
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = (await fs.promises.readdir(dir, { withFileTypes: true })) as fs.Dirent[];
    } catch (error) {
      // The tree can vanish mid-walk (workspace folder closed/deleted while
      // the fire-and-forget activation chain is still scanning): treat as
      // transient -- one honest channel line, keep what was already seen --
      // instead of throwing into the chain's warning popup (CI-FLAKE-TEARDOWN-001:
      // this exact ENOENT used to surface as a stub-export-step warning during
      // test tmpdir teardown races).
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        logInferLine(l10nText('scripts tree vanished during scan; the rest is treated as transient'));
        break;
      }
      throw error;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== '__pycache__' && !entry.name.startsWith('.') &&
          !(skipGenerated && dir === root && entry.name === 'generated')) {
        pending.push(file);
      } else if (entry.isFile() && pattern.test(entry.name)) {
        // A file listed by readdir can be gone by the time we stat it; skip
        // it -- same transient face as the vanished directory above.
        const stat = await fs.promises.stat(file).catch(() => undefined);
        if (!stat) {
          continue;
        }
        files.push([file, stat.mtimeMs, stat.size]);
      }
    }
  }
  return files.sort(([left], [right]) => left.localeCompare(right));
}

function walkUpFor(startDir: string, name: string): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, name))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

/** 装配层默认注入：真 fs + 真 spawn */
export const fileSystemInferDeps: InferPipelineDeps = {
  listInferenceFiles: scanInferenceTree,
  exists: (p) => fs.existsSync(p),
  readText: (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : null),
  writeText: (p, content) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf-8');
  },
  mkdir: (p) => fs.mkdirSync(p, { recursive: true }),
  deleteFile: (p) => {
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
    }
  },
  listDir: (p) => {
    try {
      return fs
        .readdirSync(p, { withFileTypes: true })
        .map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }));
    } catch {
      return [];
    }
  },
  findGitRoot: (startDir) => walkUpFor(startDir, '.git'),
  findSvnRoot: (startDir) => walkUpFor(startDir, '.svn'),
  spawn: async (command, args, options) => {
    return await new Promise((resolve) => {
      const child = spawnProcess(command, [...args], { cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
      child.on('error', (err) => resolve({ code: -1, stdout, stderr: String(err) }));
    });
  }
};

function managedDirName(): string {
  return resolveManagedDirName(readManagedDirSetting()).name;
}

function exclusionsSyncEnabled(): boolean {
  return vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>(INFER_EXCLUSIONS_SYNC_KEY, INFER_EXCLUSIONS_SYNC_DEFAULT);
}

// ---------------------------------------------------------------------------
// 隔离面执行器
// ---------------------------------------------------------------------------

export interface ExclusionsApplyResult {
  /** 已写 search.exclude 的工作区名 */
  searchWritten: string[];
  /** 已写 files.watcherExclude 的工作区名 */
  watcherWritten: string[];
  /** gitignore 追加过的仓根（相对或绝对） */
  gitignoreWritten: string[];
  /** gitignore 因文件不存在而跳过（绝不创建） */
  gitignoreSkippedMissing: string[];
  /** RUST-166:弹过「加入 .gitignore」建议的仓根（未写盘，等用户表态） */
  gitignoreSuggested: string[];
}

/**
 * 同步 `.kbengine` 隔离：search.exclude + files.watcherExclude（只管理自己
 * 那一段）+ gitignore（git 仓 + 已存在才**建议**追加，绝不创建；RUST-166
 * 用户令「建议而非擅自编辑」——激活期弹询问，用户点击「加入」才写；拒答/
 * 关闭同样记**写一次记忆**「已定局」，此后缺失 = 用户表态过 = 尊重不再弹，
 * 命令面板手动跑（`kbengine.managedDir.syncExclusions`，userRequested）是
 * 显式请求=已表态，直接补写并播报）。
 */
export async function applyManagedDirExclusions(
  context: vscode.ExtensionContext,
  deps: InferPipelineDeps = fileSystemInferDeps,
  options: { silent?: boolean; userRequested?: boolean } = {}
): Promise<ExclusionsApplyResult> {
  const result: ExclusionsApplyResult = {
    searchWritten: [],
    watcherWritten: [],
    gitignoreWritten: [],
    gitignoreSkippedMissing: [],
    gitignoreSuggested: []
  };
  if (!exclusionsSyncEnabled()) {
    return result;
  }
  const managedDir = managedDirName();
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const folder of folders) {
    const workspaceRoot = folder.uri.fsPath;
    const searchScoped = vscode.workspace.getConfiguration('search', folder);
    const searchManagedKey = searchExcludeManagedKey(workspaceRoot);
    const searchPrev = context.workspaceState?.get<readonly (string | ManagedExclusionEntry)[]>(searchManagedKey) ?? [];
    const searchPlan = planExclusion(searchScoped.get<unknown>('exclude', {}), managedDir, searchPrev, true);
    if (searchPlan.changed) {
      await searchScoped.update('exclude', searchPlan.next, vscode.ConfigurationTarget.WorkspaceFolder);
      await context.workspaceState?.update(searchManagedKey, searchPlan.managedKeys);
      result.searchWritten.push(folder.name);
    }
    const watcherScoped = vscode.workspace.getConfiguration('files', folder);
    const watcherManagedKey = watcherExcludeManagedKey(workspaceRoot);
    const watcherPrev = context.workspaceState?.get<readonly (string | ManagedExclusionEntry)[]>(watcherManagedKey) ?? [];
    const watcherPlan = planExclusion(watcherScoped.get<unknown>('watcherExclude', {}), managedDir, watcherPrev, true);
    if (watcherPlan.changed) {
      await watcherScoped.update('watcherExclude', watcherPlan.next, vscode.ConfigurationTarget.WorkspaceFolder);
      await context.workspaceState?.update(watcherManagedKey, watcherPlan.managedKeys);
      result.watcherWritten.push(folder.name);
    }
    const { kind, root } = detectVcs(deps, workspaceRoot);
    if (kind !== 'git' || !root) {
      // SVN / 无 VCS：不写任何 git 专属物（用户令：SVN 场景行为很不好）
      continue;
    }
    const gitignorePath = path.join(root, '.gitignore');
    const gitignoreContent = deps.readText(gitignorePath);
    if (gitignoreContent === null) {
      result.gitignoreSkippedMissing.push(root);
      continue;
    }
    const writeOnce = gitignoreWriteOnceKey(root, managedDir);
    if (!options.userRequested && context.workspaceState?.get<boolean>(writeOnce)) {
      // 写一次记忆在场：条目缺失是用户删除（想入库），尊重不补回。
      continue;
    }
    const plan = planGitignoreAdd(gitignoreContent, managedDir);
    if (plan.action === 'append') {
      // RUST-166:建议而非擅自编辑。手动命令（userRequested）=用户显式请求
      // 已表态，直接写；其余路径先弹询问，用户点击「加入」才写。
      let confirmed = options.userRequested === true;
      if (!confirmed) {
        const choice = await vscode.window.showInformationMessage(
          `建议将 ${managedDir}/ 加入 .gitignore（KBEngine 生成产物不建议入库；确认前 .gitignore 不会被修改）`,
          '加入 .gitignore', '暂不'
        );
        result.gitignoreSuggested.push(root);
        confirmed = choice === '加入 .gitignore';
      }
      if (confirmed) {
        deps.writeText(gitignorePath, plan.nextContent);
        await context.workspaceState?.update(writeOnce, true);
        result.gitignoreWritten.push(root);
      } else {
        // 拒答/关闭也是表态：记「已定局」，激活期不再重复弹窗（条目缺失 =
        // 用户意图）；syncExclusions 命令始终是显式再入口。
        await context.workspaceState?.update(writeOnce, true);
      }
    } else {
      // 条目已在场（kode 段或用户手写等价条目）：记「已定局」，从此激活期
      // 不再碰这条目（删除=用户意图）。
      await context.workspaceState?.update(writeOnce, true);
    }
  }
  if (!options.silent) {
    const parts: string[] = [];
    if (result.searchWritten.length > 0) {
      parts.push(`search.exclude: ${result.searchWritten.join('、')}`);
    }
    if (result.watcherWritten.length > 0) {
      parts.push(`watcherExclude: ${result.watcherWritten.join('、')}`);
    }
    if (result.gitignoreWritten.length > 0) {
      parts.push(`.gitignore 追加 ${managedDir}/: ${result.gitignoreWritten.join('、')}`);
    }
    if (parts.length > 0) {
      await vscode.window.showInformationMessage(`.kbengine 隔离已接线：${parts.join('；')}`);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// 推断执行器
// ---------------------------------------------------------------------------

export interface InferRunResult {
  status: 'ran' | 'not-found' | 'disabled';
  /** 每个 scripts 根的退出码（status=ran） */
  exitCodes: number[];
  /** 二进制绝对路径（status=ran） */
  pyreflyPath?: string;
  /** not-found 时的提示 */
  message?: string;
}

/** 推断管道总闸。 */
export function generatedInferencesEnabled(): boolean {
  return vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>(INFER_ENABLED_KEY, INFER_ENABLED_DEFAULT);
}

const generatedStubsDidChange = new vscode.EventEmitter<void>();
export const onDidGenerateInferredStubs = generatedStubsDidChange.event;

/** 静态读取源码和对应进程的类型桩，只输出 .pyi。 */
export async function runInfer(
  context: vscode.ExtensionContext,
  deps: InferPipelineDeps = fileSystemInferDeps,
  options: { silent?: boolean; reuse?: boolean } = {}
): Promise<InferRunResult> {
  const enabled = generatedInferencesEnabled();
  if (!enabled) {
    logInferLine(l10nText('pyrefly infer disabled (kbengine.infer.enabled=false)'));
    if (!options.silent) {
      await vscode.window.showInformationMessage('pyrefly 推断已关闭（kbengine.infer.enabled）');
    }
    return { status: 'disabled', exitCodes: [] };
  }
  const discover = (): string | null => discoverPyrefly(
    vscode.workspace.getConfiguration('kbengine').get<string>(INFER_PYREFLY_PATH_KEY),
    {
      exists: deps.exists,
      envPath: process.env.PATH,
      homeDir: process.env.HOME,
      userProfileDir: process.env.USERPROFILE
    }
  );
  let pyreflyPath = discover();
  if (pyreflyPath === null) {
    // Auto-install contract (user ruling 2026-12-02: install first, warn only
    // when it fails). One attempt per session keeps watcher ignites from
    // re-running pip on every event; a successful install re-runs discovery.
    if (!pyreflyAutoInstallAttempted) {
      pyreflyAutoInstallAttempted = true;
      logInferLine(l10nText('pyrefly binary not found; attempting auto-install: pip install pyrefly'));
      if (await autoInstallPyrefly(deps.spawn)) {
        pyreflyPath = discover();
        if (pyreflyPath !== null) {
          logInferLine(l10nText('pyrefly auto-installed: {path}', { path: pyreflyPath }));
        }
      }
    }
    if (pyreflyPath === null) {
      logInferLine(l10nText('pyrefly binary not found: run pipx install pyrefly or set kbengine.infer.pyreflyPath'));
      logManualInstallHint();
      if (!options.silent) {
        const clicked = await vscode.window.showWarningMessage(
          l10nText('pyrefly is not available: run pip install pyrefly or set kbengine.infer.pyreflyPath'),
          'pip install pyrefly',
          l10nText('copy download URL')
        );
        if (clicked === 'pip install pyrefly') {
          await runInstallCommandInTerminal('pip install pyrefly');
        } else if (clicked === l10nText('copy download URL')) {
          await copyDownloadUrlToClipboard();
        }
      }
      return { status: 'not-found', exitCodes: [], message: 'pyrefly binary not found' };
    }
  }
  logInferLine(l10nText('pyrefly binary: {path}', { path: pyreflyPath }));
  // PYREFLY-WIN37: a binary under a python < 3.8 install dir cannot have been
  // put there by pip (pyrefly requires-python >= 3.8); such a binary can exit
  // 0 while writing nothing, which reads as "six batches all green, no stubs".
  if (isPyreflyPathOnUnsupportedPython(pyreflyPath)) {
    const detected = pythonVersionFromBinaryPath(pyreflyPath)!;
    logInferLine(l10nText(
      'pyrefly binary sits under a python {major}.{minor} install; pyrefly requires python >= 3.8, so this binary was copied or force-installed and can exit 0 while writing no stubs; install pyrefly with python >= 3.8 and rerun',
      { major: detected.major, minor: detected.minor }
    ));
  }
  // Version gate: probed on every run (every manual Run Infer re-checks — no
  // persistent suppression); unparsable output is treated as unknown and takes
  // the same hint path. Old builds (e.g. 0.14.0) lack the stubgen subcommand
  // and would exit non-zero silently, so stop here with the upgrade command.
  // K-INFER-VERSION-GATE-002: the probe parses stdout AND stderr (wrappers and
  // self-installed binaries often banner on stderr), and every rejection
  // echoes the binary's own words into the channel, whatever the exit code.
  const probe = await deps.spawn(pyreflyPath, ['--version'], {});
  const version = parsePyreflyVersion(probe.stdout, probe.stderr);
  if (!isPyreflyVersionSufficient(version)) {
    // Unknown is not "below minimum": say what could not be determined and
    // let the user judge their own build from the echoed output.
    const text = version === null
      ? l10nText('could not determine pyrefly version from binary output; upgrade with pip install -U pyrefly')
      : l10nText(
        'pyrefly version {version} is below the minimum {min}; upgrade with pip install -U pyrefly',
        { version, min: MIN_PYREFLY_VERSION }
      );
    const message = version === null
      ? 'pyrefly version could not be determined from binary output'
      : `pyrefly version ${version} below minimum ${MIN_PYREFLY_VERSION}`;
    logInferLine(text);
    // K-INFER-VERSION-GATE-002: every rejection echoes the binary's own
    // words (tail 800 chars), whatever the exit code.
    const probeOutput = `${probe.stdout}\n${probe.stderr}`.trim();
    if (probeOutput) {
      logInferLine(l10nText('pyrefly output: {tail}', { tail: probeOutput.slice(-800) }));
    }
    logManualInstallHint();
    if (!options.silent) {
      const clicked = await vscode.window.showWarningMessage(text, 'pip install -U pyrefly', l10nText('copy download URL'));
      if (clicked === 'pip install -U pyrefly') {
        await runInstallCommandInTerminal('pip install -U pyrefly');
      } else if (clicked === l10nText('copy download URL')) {
        await copyDownloadUrlToClipboard();
      }
    }
    return { status: 'not-found', exitCodes: [], message };
  }
  const managedDir = managedDirName();
  const pythonVersion = vscode.workspace
    .getConfiguration('kbengine')
    .get<string>(INFER_PYTHON_VERSION_KEY, INFER_PYTHON_VERSION_DEFAULT);
  // K-ASSETSROOT-INFER-001: scripts-root discovery must honor the explicit
  // assets root, same key and same read shape as scanRoots.ts — otherwise a
  // project laid out outside the four conventional candidates silently
  // generates nothing (the reported zero-output + zero-log failure).
  const configuredAssetsRoot =
    (vscode.workspace.getConfiguration('kbengine').get<string>('assetsRoot', '') ?? '').trim();
  const exitCodes: number[] = [];
  let pyreflyFailed = false;
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const folder of folders) {
    const workspaceRoot = folder.uri.fsPath;
    const stubDir = resolveStubDir(workspaceRoot, {
      managedDir, setting: readStubDirSetting(), folders: [{ fsPath: workspaceRoot, name: folder.name }]
    }).dir;
    const cache = context.workspaceState;
    const canCache = cache && deps.listInferenceFiles;
    const stubTree = canCache && deps.exists(stubDir) ? await canCache(stubDir, /\.pyi$/, true) : [];
    const scriptRoots = pythonScriptRootCandidates(workspaceRoot, fileSystemScriptRootDeps, configuredAssetsRoot);
    if (scriptRoots.length === 0) {
      // Honest idle line: zero candidates is a diagnosis the user must see,
      // not a silent skip — list every tried location and point at the
      // setting that names a custom assets root.
      const tried = pythonScriptRootCandidateTries(workspaceRoot, fileSystemScriptRootDeps, configuredAssetsRoot);
      logInferLine(l10nText('no scripts root found under {root}; tried: {list}; if scripts live under a custom assets root, set kbengine.assetsRoot', {
        root: workspaceRoot,
        list: tried.length > 0 ? tried.join(', ') : '(none)'
      }));
      continue;
    }
    for (const scriptsRoot of scriptRoots) {
      // Discovery is visible: every root that enters the pipeline shows up
      // in the channel (a custom assetsRoot run must name its root, the
      // reported failure was invisible precisely because nothing logged it).
      logInferLine(l10nText('scripts root: {root}', { root: scriptsRoot }));
      const paths = pathApiFor(workspaceRoot);
      const sourceTree: ReadonlyArray<readonly [string, number, number]> = deps.listInferenceFiles
        ? await deps.listInferenceFiles(scriptsRoot, /\.(?:py|pyi|def|xml|toml)$/)
        : listSourceFiles(scriptsRoot, deps).files.map(file => [paths.join(scriptsRoot, file), 0, 0] as const);
      const sources = sourceTree.map(([file]) => file).filter(file => file.endsWith('.py'));
      if (sources.length === 0) {
        // Honest idle line: a scripts root with no python sources is skipped
        // visibly, not silently (every pyrefly decision must show up in the
        // KBEngine Infer channel).
        logInferLine(l10nText('no python sources under {root}; skipped', { root: scriptsRoot }));
        continue;
      }
      const cacheKey = `infer.generated.v1:${scriptsRoot}`;
      let fingerprint: string | undefined;
      if (cache && deps.listInferenceFiles) {
        const binary = await fs.promises.stat(pyreflyPath);
        const configs = await Promise.all(['pyrefly.toml', 'pyproject.toml'].map(async name => {
          const file = paths.join(workspaceRoot, name);
          const info = await fs.promises.stat(file).catch(() => undefined);
          return info && [file, info.mtimeMs, info.size];
        }));
        fingerprint = createHash('sha256').update(JSON.stringify([
          pyreflyPath, binary.mtimeMs, pythonVersion, managedDir, stubDir, configs, sourceTree, stubTree
        ])).digest('hex');
        if (options.reuse && cache.get(cacheKey) === fingerprint) {
          const outputRoot = paths.join(kbeStubDir(workspaceRoot, managedDir), 'generated');
          const output = deps.exists(outputRoot) ? await deps.listInferenceFiles(outputRoot, /\.pyi$/) : [];
          const outputTimes = new Map(output.map(([file, mtime]) => [paths.normalize(file), mtime]));
          if (sourceTree.every(([source, mtime]) => {
            if (!source.endsWith('.py')) { return true; }
            const stub = generatedStubPath(workspaceRoot, managedDir, source);
            return stub && (outputTimes.get(paths.normalize(stub)) ?? -1) >= mtime;
          })) {
            logInferLine(l10nText('skipped (unchanged): {root}', { root: scriptsRoot }));
            continue;
          }
        }
      }
      const sharedPaths = [stubDir, paths.join(stubDir, 'shared'), scriptsRoot, paths.join(scriptsRoot, 'common')];
      const byRole = new Map<string, string[]>();
      for (const source of sources) {
        const top = paths.relative(scriptsRoot, source).split(paths.sep)[0];
        const key = pythonProcessFromPath(source) ? top : '';
        const group = byRole.get(key);
        if (group) { group.push(source); }
        else { byRole.set(key, [source]); }
      }

      const runBatch = async (cwd: string, searchPaths: string[], targets: string[]): Promise<void> => {
        // Stubgen writes paths relative to the common parent of the files in this invocation.
        let commonParent = paths.dirname(targets[0]);
        for (const target of targets) {
          while (paths.relative(commonParent, target).startsWith(`..${paths.sep}`)) {
            commonParent = paths.dirname(commonParent);
          }
        }
        const output = paths.join(kbeStubDir(workspaceRoot, managedDir), 'generated', paths.relative(workspaceRoot, commonParent));
        const scope = assertWritable(output, SOURCE_WRITE_SCOPE_MANAGED, workspaceRoot, managedDir, scriptsRoot);
        if (!scope.allowed) {
          exitCodes.push(-1);
          return;
        }
        const args = ['stubgen', '--python-version', pythonVersion, '--include-private', '--output-dir', output];
        for (const searchPath of new Set(searchPaths)) {
          if (deps.exists(searchPath)) {
            args.push('--search-path', searchPath);
          }
        }
        const startedAt = Date.now();
        const outcome = await deps.spawn(pyreflyPath!, [...args, ...targets], { cwd });
        if (outcome.code !== 0) {
          console.warn('[kbengine] pyrefly stubgen:', outcome.stderr || outcome.stdout);
          pyreflyFailed = true;
        }
        logInferLine(l10nText('stubgen {count} files -> {output} (exit {code}, {ms}ms)', {
          count: targets.length,
          output,
          code: outcome.code,
          ms: Date.now() - startedAt
        }));
        if (outcome.code !== 0) {
          logInferLine(l10nText('pyrefly output: {tail}', {
            tail: (outcome.stderr || outcome.stdout).slice(-800)
          }));
        }
        exitCodes.push(outcome.code);
      };

      const exitStart = exitCodes.length;
      for (const [directory, files] of byRole) {
        const cwd = paths.join(scriptsRoot, directory);
        const role = directory ? pythonProcessFromPath(cwd) : null;
        const searchPaths = role ? [cwd, processStubRoot(stubDir, role), ...sharedPaths] : sharedPaths;
        let targets: string[] = [];
        let length = 0;
        for (const source of files) {
          if (length + source.length > (process.platform === 'win32' ? 16_000 : 96_000) && targets.length) {
            await runBatch(cwd, searchPaths, targets);
            targets = [];
            length = 0;
          }
          targets.push(source);
          length += source.length + 3;
        }
        await runBatch(cwd, searchPaths, targets);
      }
      if (fingerprint && exitCodes.slice(exitStart).every(code => code === 0)) {
        await cache?.update(cacheKey, fingerprint);
      }
    }
  }
  if (exitCodes.some(code => code === 0)) { generatedStubsDidChange.fire(); }
  // stderr passthrough (user order 2026-12-02): a non-zero stubgen exit has
  // its stderr in the channel (tail lines above); the popup fires once per
  // session, silent and manual runs alike — never swallow it.
  if (pyreflyFailed && !pyreflyStderrNoticeShown) {
    pyreflyStderrNoticeShown = true;
    await vscode.window.showWarningMessage(
      l10nText('pyrefly stubgen exited non-zero; stderr is in the KBEngine Infer output')
    );
  }
  if (exitCodes.length === 0) {
    logInferLine(l10nText('pyrefly stubgen found no python scripts'));
  } else {
    logInferLine(l10nText('pyrefly stubgen done: {batches} batches, exit codes: {codes}', {
      batches: exitCodes.length,
      codes: exitCodes.join(', ')
    }));
  }
  if (!options.silent) {
    const ok = exitCodes.length > 0 && exitCodes.every((code) => code === 0);
    await vscode.window.showInformationMessage(
      ok
        ? `pyrefly 类型桩生成完成（${exitCodes.length} 批）`
        : exitCodes.length === 0
          ? '未发现可生成类型桩的 Python 脚本'
          : `pyrefly 类型桩生成有退出码非 0：${exitCodes.join('、')}`
    );
  }
  return { status: 'ran', exitCodes, pyreflyPath };
}

// ---------------------------------------------------------------------------
// 激活入口
// ---------------------------------------------------------------------------

/**
 * 推断管道防抖调度器(KR-AUD-56):watcher 事件高频到达,无防抖会一次保存
 * 多事件×整树 stubgen 重跑。这里收口:
 * - 防抖:窗口内连发折叠为一次尾触发;
 * - 在途互斥:运行中不开第二轮,期间到达的 schedule 只置 dirty,
 *   本轮结束后补恰一轮(不丢最后一次变更)。
 * (2026-12-02 红线收口后本调度器服务 stubgen;原镜像同步道已删。)
 */
export interface CopySyncScheduler {
  schedule(): void;
  dispose(): void;
}

export function createCopySyncScheduler(
  run: () => Promise<unknown>,
  debounceMs = 200
): CopySyncScheduler {
  let timer: NodeJS.Timeout | null = null;
  let inFlight = false;
  let dirty = false;
  let disposed = false;

  const startRound = (): void => {
    inFlight = true;
    void Promise.resolve()
      .then(run)
      .catch(() => undefined)
      .finally(() => {
        inFlight = false;
        if (dirty && !disposed) {
          dirty = false;
          startRound();
        }
      });
  };

  return {
    schedule(): void {
      if (disposed) { return; }
      if (inFlight) {
        dirty = true;
        return;
      }
      if (timer) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        startRound();
      }, debounceMs);
    },
    dispose(): void {
      disposed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  };
}

/**
 * 仅在基础类型桩准备好后运行 Pyrefly。
 */
export function activateInferPipeline(context: vscode.ExtensionContext, prepareStubs?: () => Promise<void>): () => Promise<void> {
  let running: Promise<InferRunResult> | undefined;
  let projectReady = false;
  const generate = (silent: boolean): Promise<InferRunResult> => {
    running ??= runInfer(context, undefined, { silent, reuse: silent })
      .finally(() => { running = undefined; });
    return running;
  };
  const runCommand = vscode.commands.registerCommand('kbengine.infer.run', async () => {
    if (generatedInferencesEnabled()) {
      await prepareStubs?.();
    }
    await generate(false);
  });
  context.subscriptions.push(runCommand);
  // IDE-UX-014: the current-file stub consumption lens (available / missing /
  // stale) rides the pipeline's own lifecycle — refresh on every completed
  // generate (onDidGenerateInferredStubs) and on the infer config flips.
  const stubStateProvider = new PythonStubStateCodeLensProvider({
    enabled: generatedInferencesEnabled,
    resolveWorkspaceRoot: file => {
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
      return folder?.uri.fsPath ?? null;
    },
    managedDir: managedDirName,
    exists: file => fs.existsSync(file),
    stat: async file => await fs.promises.stat(file)
  });
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider({ pattern: '**/*.py' }, stubStateProvider),
    stubStateProvider,
    onDidGenerateInferredStubs(() => stubStateProvider.refresh()),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('kbengine.infer.enabled')) {
        stubStateProvider.refresh();
      }
    })
  );
  const syncExclusionsCommand = vscode.commands.registerCommand('kbengine.managedDir.syncExclusions', () =>
    // 手动命令=用户显式请求:绕过写一次记忆补写(改托管目录名后的正规再入
    // 口),播报面照旧。
    applyManagedDirExclusions(context, fileSystemInferDeps, { userRequested: true })
  );
  context.subscriptions.push(syncExclusionsCommand);
  // One-shot idle notice: watcher events arriving before the project face is
  // ready used to be dropped without any trace (the old coupled activation
  // chain left projectReady=false forever when python stub export threw) —
  // say so once instead of idling silently.
  let readyNoticeLogged = false;
  const refresh = createCopySyncScheduler(async () => {
    if (!projectReady) {
      if (!readyNoticeLogged) {
        readyNoticeLogged = true;
        logInferLine(l10nText('pyrefly pipeline idle: project stubs not ready yet; watcher events are held'));
      }
      return;
    }
    if (generatedInferencesEnabled()) {
      await generate(true);
    }
  }, 1200);
  const watcher = vscode.workspace.createFileSystemWatcher('**/scripts/**/*.py');
  const onSourceFile = (uri: vscode.Uri): void => {
    if (!uri.fsPath.replace(/\\/g, '/').includes(`/${managedDirName()}/`)) { refresh.schedule(); }
  };
  context.subscriptions.push(watcher, watcher.onDidCreate(onSourceFile),
    watcher.onDidChange(onSourceFile), watcher.onDidDelete(onSourceFile), refresh,
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('kbengine.infer.enabled')) { generatedStubsDidChange.fire(); }
      if (['kbengine.infer.enabled', 'kbengine.infer.pyreflyPath', 'kbengine.infer.pythonVersion']
        .some(key => event.affectsConfiguration(key))) { refresh.schedule(); }
    }));
  void (async () => {
    // RUST-009 兜底:推断管道静默初始化链的未预期失败不再成为未处理
    // rejection;warning 存照,provider 面照常走无富化路径。
    try {
      await applyManagedDirExclusions(context, fileSystemInferDeps, { silent: true });
    } catch (error) {
      console.error('[kbengine] infer pipeline init failed:', error);
      void Promise.resolve(
        vscode.window.showWarningMessage(`KBEngine 推断管道初始化失败: ${(error as Error).message}`)
      ).catch(() => undefined);
    }
  })();
  return async () => {
    projectReady = true;
    await generate(true);
  };
}
