import { buildInferenceSnapshot, checkpointData, readCheckpoint, checkpointPath, restoreCheckpoint, saveCheckpoint, type Snapshot } from './backend/inferenceSnapshot';
import { generatedIndex } from './backend/generatedStubIndex';
/**
 * The KODE-CFG-017 assembly layer: the vscode wiring of the pyrefly inference pipeline.
 * - The isolation face (managedDirExclusions): search.exclude / files.watcherExclude /
 *   gitignore; VCS-aware, manages only its own segment, never creates .gitignore;
 * - The inference face: Pyrefly reads the original scripts, artifacts go to the managed
 *   directory's stubs/generated/.
 *
 * Project stubs' output directory must live inside the workspace's managed directory.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import * as vscode from 'vscode';
import { InferredDirEntry, listSourceFiles } from './backend/pythonSourceScan';
import { pathApiFor } from './backend/workspacePath';
import { isManagedDirPath, managedDirRoots } from './backend/managedDirSelfWrites';
import { detectVcs, exclusionKeyFor, planExclusionKeys, planGitignoreAdd, shadowPyiExclusionKeys, type ManagedExclusionEntry } from './backend/managedDirExclusions';
import { CONFIG_DATA_SETTINGS_DEFAULT, type ConfigDataSettings } from './configDataMutation';
import { fileSystemScriptRootDeps, pythonScriptRootCandidateTries, pythonScriptRootCandidates, syncPythonExtraPaths } from './pythonExtraPaths';
import {
  SOURCE_WRITE_SCOPE_MANAGED,
  SpawnFn,
  assertWritable,
  autoInstallPyrefly,
  currentPlatformAssetKey,
  discoverPyrefly,
  isPyreflyPathOnUnsupportedPython,
  isPyreflyVersionSufficient,
  minPyreflyVersion,
  parsePyreflyVersion,
  probePyreflyStubgenCapabilities,
  resetPyreflyStubgenCapabilityCacheForTests,
  pythonVersionFromBinaryPath,
  pyreflyManualDownloadUrls
} from './backend/pyreflyInfer';
import { kbeStubDir, readManagedDirSetting, readStubDirSetting, resolveManagedDirName, resolveStubDir } from './pythonStubExport';
import { processStubRoot, pythonProcessFromPath } from './backend/pythonProcess';
import { enrichConfigShadow, generatedPartition, generatedStubPath, partitionGeneratedStubs } from './backend/inferredEnrichment';
import { confineAbsolutePath, isSafeRelativePath } from './backend/pathConfine';
import { isGeneratedConfigShadow } from './backend/configShadowOwnership';
import { inferenceCurrent, invalidatePyreflyTypeQueries, markPyreflyTypeRoleReady } from './backend/pyreflyTypeFacts';
import { pythonTypeFingerprints } from './backend/pythonTypeFingerprints';
import { enrichGeneratedWireSignatures } from './backend/runtimeWireSignature';
import { spawnProcess } from './backend/processManager';
import { PythonStubStateCodeLensProvider } from './pythonStubStateLens';
import { l10nText } from './nlsRuntime';

// ---------------------------------------------------------------------------
// The call-record channel (2026-11-27 user order, "pyrefly calls must show a call record"): every
// inference run's key decisions and batch results enter the OUTPUT account — on/off, binary location, fingerprint skip,
// per-batch stubgen file counts/output dir/exit code/duration, and the stderr tail on non-zero exits.
// Previously failures only went to console.warn (the host console, invisible to the user) and the activation/observer paths were
// silent throughout -> zero call records on the user side. Lazily created singleton (merged into the same-named channel of the real host); the
// test face resets via resetInferLogForTests.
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
    // Restricted hosts have no OUTPUT face: missing records never drag down inference itself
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
  pyreflyManualDownloadUrls(minPyreflyVersion(), currentPlatformAssetKey(process.platform, process.arch) ?? '');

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

/** Test face: clear the lazy singleton (with windowState.reset, so test cases never pick up a stale channel object) */
export function resetInferLogForTests(): void {
  inferLogChannel = null;
  pyreflyStderrNoticeShown = false;
  pyreflyAutoInstallAttempted = false;
  resetPyreflyStubgenCapabilityCacheForTests();
}

// ---------------------------------------------------------------------------
// Settings keys (synced with package.json contributes.configuration)
// ---------------------------------------------------------------------------

export const INFER_ENABLED_KEY = 'infer.enabled';
export const INFER_ENABLED_DEFAULT = true;
export const INFER_PYREFLY_PATH_KEY = 'infer.pyreflyPath';
export const INFER_PYTHON_VERSION_KEY = 'infer.pythonVersion';
export const INFER_PYTHON_VERSION_DEFAULT = '3.7';
export const INFER_SOURCE_WRITE_KEY = 'infer.sourceWrite';
export const INFER_EXCLUSIONS_SYNC_KEY = 'infer.exclusionsSync';
export const INFER_EXCLUSIONS_SYNC_DEFAULT = true;

/** workspaceState key: the search.exclude managed segment written last (one key per workspace) */
function searchExcludeManagedKey(workspaceRoot: string): string {
  return `infer.searchExclude.managed:${workspaceRoot}`;
}

/**
 * Config-dir shadow `.pyi` exclusion keys (CFG-SHADOW-PYI-EXCLUDE): older versions
 * left signed siblings next to sources. Keep the exclusion for those files. This derives glob keys for search.exclude /
 * files.watcherExclude from kbengine.configData.dirGlobs; same "own segment"
 * discipline as the managed-dir keys. When the user keeps the bundled default
 * globs, matching mirrors matchesConfigSource and is depth-independent (a
 * leading any-depth marker is prepended) so nested script trees are covered too.
 */
function configShadowPyiExclusionKeys(folder?: vscode.WorkspaceFolder): string[] {
  const raw = vscode.workspace.getConfiguration('kbengine', folder).get<Partial<ConfigDataSettings>>('configData');
  const settings = { ...CONFIG_DATA_SETTINGS_DEFAULT, ...(raw ?? {}) };
  const defaults = CONFIG_DATA_SETTINGS_DEFAULT.configDirGlobs;
  const bundled = settings.configDirGlobs.length === defaults.length
    && settings.configDirGlobs.every((glob, index) => glob === defaults[index]);
  const globs = bundled ? settings.configDirGlobs.map(glob => `**/${glob}`) : settings.configDirGlobs;
  return shadowPyiExclusionKeys(globs);
}

/** workspaceState key: the files.watcherExclude managed segment written last (one key per workspace) */
function watcherExcludeManagedKey(workspaceRoot: string): string {
  return `infer.watcherExclude.managed:${workspaceRoot}`;
}

/** workspaceState key: the write-once memory for .gitignore entries (one key per repo root x managed dir name).
 * Option A (2026-11-11 user order, "what if the user wants to keep it"): kode appends at most once — once the
 * memory exists, a missing entry = the user deliberately deleted it (wanting .kbengine committed) = respect it;
 * never restore during activation. The risk of committing a password-bearing debug.json stays backstopped by
 * the KBE-CFG-004 diagnostic. The key carries the managed dir: after the user renames the managed directory,
 * the new name starts its own key and may be appended once more. */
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

/** Assembly-layer default injection: real fs + real spawn */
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
    if (options.signal?.aborted) { return { code: -1, stdout: '', stderr: '' }; }
    return await new Promise((resolve) => {
      const child = spawnProcess(command, [...args], {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        killSignal: 'SIGTERM',
        ...(options.signal ? { signal: options.signal } : {}),
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const abort = () => {
        if (settled) { return; }
        settled = true;
        resolve({ code: -1, stdout, stderr });
      };
      options.signal?.addEventListener('abort', abort, { once: true });
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on('close', (code) => {
        options.signal?.removeEventListener('abort', abort);
        if (!settled) {
          settled = true;
          resolve({ code: code ?? -1, stdout, stderr });
        }
      });
      child.on('error', (err) => {
        options.signal?.removeEventListener('abort', abort);
        if (!settled) {
          settled = true;
          resolve({ code: -1, stdout, stderr: String(err) });
        }
      });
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
// The isolation face executor
// ---------------------------------------------------------------------------

export interface ExclusionsApplyResult {
  /** Workspace names whose search.exclude was written */
  searchWritten: string[];
  /** Workspace names whose files.watcherExclude was written */
  watcherWritten: string[];
  /** Repo roots (relative or absolute) appended to gitignore */
  gitignoreWritten: string[];
  /** gitignore skipped because the file does not exist (never created) */
  gitignoreSkippedMissing: string[];
  /** RUST-166: repo roots where the "add to .gitignore" suggestion was shown (not written, awaiting the user's verdict) */
  gitignoreSuggested: string[];
}

/**
 * Synchronizes `.kbengine` isolation: search.exclude + files.watcherExclude (managing only its
 * own segment) + gitignore (git repos only, and only **suggest** appending when the file exists,
 * never create; RUST-166 user order "suggest, do not edit on your own" — during activation, ask;
 * write only when the user clicks "Add"; a refusal/dismissal also records the **write-once memory**
 * as "decided", after which a missing entry = the user has spoken = respect it and never ask again;
 * running the command palette manually (`kbengine.managedDir.syncExclusions`, userRequested) is an
 * explicit request = the user has spoken: write directly and announce).
 */
export async function applyManagedDirExclusions(
  context: vscode.ExtensionContext,
  deps: InferPipelineDeps = fileSystemInferDeps,
  options: { silent?: boolean; userRequested?: boolean; roots?: ReadonlySet<string> } = {}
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
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => !options.roots || options.roots.has(f.uri.fsPath));
  for (const folder of folders) {
    const workspaceRoot = folder.uri.fsPath;
    const searchScoped = vscode.workspace.getConfiguration('search', folder);
    const searchManagedKey = searchExcludeManagedKey(workspaceRoot);
    const searchPrev = context.workspaceState?.get<readonly (string | ManagedExclusionEntry)[]>(searchManagedKey) ?? [];
    const managedKeys = [exclusionKeyFor(managedDir), ...configShadowPyiExclusionKeys(folder)];
    const searchPlan = planExclusionKeys(searchScoped.get<unknown>('exclude', {}), managedKeys, searchPrev, true);
    if (searchPlan.changed) {
      await searchScoped.update('exclude', searchPlan.next, vscode.ConfigurationTarget.WorkspaceFolder);
      await context.workspaceState?.update(searchManagedKey, searchPlan.managedKeys);
      result.searchWritten.push(folder.name);
    }
    const watcherScoped = vscode.workspace.getConfiguration('files', folder);
    const watcherManagedKey = watcherExcludeManagedKey(workspaceRoot);
    const watcherPrev = context.workspaceState?.get<readonly (string | ManagedExclusionEntry)[]>(watcherManagedKey) ?? [];
    const watcherPlan = planExclusionKeys(watcherScoped.get<unknown>('watcherExclude', {}), managedKeys, watcherPrev, true);
    if (watcherPlan.changed) {
      await watcherScoped.update('watcherExclude', watcherPlan.next, vscode.ConfigurationTarget.WorkspaceFolder);
      await context.workspaceState?.update(watcherManagedKey, watcherPlan.managedKeys);
      result.watcherWritten.push(folder.name);
    }
    const { kind, root } = detectVcs(deps, workspaceRoot);
    if (kind !== 'git' || !root) {
      // SVN / no VCS: write nothing git-specific (user order: the SVN-scenario behavior was bad)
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
      // The write-once memory is present: a missing entry is a user deletion (wanting it committed); respect it, do not restore.
      continue;
    }
    const plan = planGitignoreAdd(gitignoreContent, managedDir);
    if (plan.action === 'append') {
      // RUST-166: suggest, never edit on our own. The manual command (userRequested) = the user's explicit request,
      // already spoken: write directly; other paths ask first and write only when the user clicks "Add".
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
        // A refusal/dismissal is also a verdict: record "decided", never re-prompt during activation (a missing entry =
        // the user's intent); the syncExclusions command remains the explicit re-entry point.
        await context.workspaceState?.update(writeOnce, true);
      }
    } else {
      // The entry is already present (kode's segment or an equivalent hand-written entry): record "decided"; from then on, activation
      // never touch this entry again (deletion = the user's intent).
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
// The inference executor
// ---------------------------------------------------------------------------

export interface InferRunResult {
  status: 'ran' | 'not-found' | 'disabled' | 'cancelled';
  /** The exit code per scripts root (status=ran) */
  exitCodes: number[];
  /** The binary absolute path (status=ran) */
  pyreflyPath?: string;
  /** The hint when not-found */
  message?: string;
}

/** The inference pipeline master gate. */
export function generatedInferencesEnabled(): boolean {
  return vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>(INFER_ENABLED_KEY, INFER_ENABLED_DEFAULT);
}

const generatedStubsDidChange = new vscode.EventEmitter<void>();
export const onDidGenerateInferredStubs = generatedStubsDidChange.event;
const indexRefresh = new vscode.EventEmitter<void>();
export const onDidLoadGeneratedStub = indexRefresh.event;
let activeIndexes = 0;
export function readIndexedStub(source: string, file: string, version: number): string | null | undefined {
  return activeIndexes ? generatedIndex.read(source, file, version, () => indexRefresh.fire()) : undefined;
}

/** Statically reads the source code and the corresponding process's type stubs, emitting only .pyi. */
export async function runInfer(
  context: vscode.ExtensionContext,
  deps: InferPipelineDeps = fileSystemInferDeps,
  options: { silent?: boolean; reuse?: boolean; roots?: ReadonlySet<string>; signal?: AbortSignal } = {}
): Promise<InferRunResult> {
  const cancelled = () => options.signal?.aborted === true;
  const cancelledResult = (): InferRunResult => ({ status: 'cancelled', exitCodes: [] });
  if (cancelled()) { return cancelledResult(); }
  if (options.roots?.size === 0) { return { status: 'disabled', exitCodes: [] }; }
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
    if (!pyreflyAutoInstallAttempted && !cancelled()) {
      pyreflyAutoInstallAttempted = true;
      logInferLine(l10nText('pyrefly binary not found; attempting auto-install: pip install pyrefly'));
      if (await autoInstallPyrefly((command, args, spawnOptions) => deps.spawn(command, args, {
        ...spawnOptions,
        ...(options.signal ? { signal: options.signal } : {})
      })) && !cancelled()) {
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
  if (cancelled()) { return cancelledResult(); }
  logInferLine(l10nText('pyrefly binary: {path}', { path: pyreflyPath }));
  // PYREFLY-WIN37: a binary under a python < 3.8 install dir cannot have been
  // put there by pip (pyrefly requires-python >= 3.8); such a binary can exit
  // 0 while writing nothing, which reads as "six batches all green, no stubs".
  if (isPyreflyPathOnUnsupportedPython(pyreflyPath)) {
    const detected = pythonVersionFromBinaryPath(pyreflyPath)!;
    logInferLine(l10nText(
      'pyrefly binary sits under a python {major}.{minor} install; pyrefly requires python >= 3.8, so pip did not install it there — treat its exit codes as unproven; on Windows also require pyrefly >= 1.5.2 (1.5.1 stubgen exits 0 while writing no stubs); install pyrefly with python >= 3.8 and rerun',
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
  const probe = await deps.spawn(pyreflyPath, ['--version'], options.signal ? { signal: options.signal } : {});
  if (cancelled()) { return cancelledResult(); }
  const version = parsePyreflyVersion(probe.stdout, probe.stderr);
  const minVersion = minPyreflyVersion();
  if (!isPyreflyVersionSufficient(version, minVersion)) {
    // Unknown is not "below minimum": say what could not be determined and
    // let the user judge their own build from the echoed output. The floor is
    // platform-conditional (win32 requires 1.5.2 — the 1.5.1 Windows stubgen
    // false-green fix; see minPyreflyVersion).
    const text = version === null
      ? l10nText('could not determine pyrefly version from binary output; upgrade with pip install -U pyrefly')
      : l10nText(
        'pyrefly version {version} is below the minimum {min}; upgrade with pip install -U pyrefly',
        { version, min: minVersion }
      );
    const message = version === null
      ? 'pyrefly version could not be determined from binary output'
      : `pyrefly version ${version} below minimum ${minVersion}`;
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
  const capabilities = await probePyreflyStubgenCapabilities(pyreflyPath, version!, (command, args, spawnOptions) => deps.spawn(command, args, {
    ...spawnOptions,
    ...(options.signal ? { signal: options.signal } : {})
  }));
  if (cancelled()) { return cancelledResult(); }
  if (!capabilities.cached && (capabilities.unsupported.length > 0 || capabilities.probeError)) {
    const missing = capabilities.unsupported.map(flag => `--${flag}`).join(', ');
    const detail = capabilities.probeError
      ? `${capabilities.probeError}; ${missing || 'capabilities unknown'}`
      : `unsupported options: ${missing}`;
    logInferLine(`pyrefly capability downgrade (${version}): ${detail}`);
  }
  const managedDir = managedDirName();
  const pythonVersion = vscode.workspace
    .getConfiguration('kbengine')
    .get<string>(INFER_PYTHON_VERSION_KEY, INFER_PYTHON_VERSION_DEFAULT);
  // K-ASSETSROOT-INFER-001: scripts-root discovery must honor the explicit
  // assets root, same key and same read shape as scanRoots.ts — otherwise a
  // project laid out outside the four conventional candidates silently
  // generates nothing (the reported zero-output + zero-log failure).
  const exitCodes: number[] = [];
  let pyreflyFailed = false;
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => !options.roots || options.roots.has(f.uri.fsPath));
  for (const folder of folders) {
    const workspaceRoot = folder.uri.fsPath;
    const configuredAssetsRoot =
      (vscode.workspace.getConfiguration('kbengine', folder.uri).get<string>('assetsRoot', '') ?? '').trim();
    const folderExitStart = exitCodes.length;
    // Idempotent wire↔memory signature enrichment for generated user_type stubs.
    // Called both after a real stubgen round and on a cache-hit skip so an
    // upgraded extension backfills signatures into previously generated stubs.
    const enrichWireSignatures = (): void => {
      const enriched = enrichGeneratedWireSignatures(workspaceRoot, managedDir, deps);
      if (enriched.stubsWritten > 0) {
        logInferLine(l10nText('wire signatures injected into {count} stub(s): {detail}', {
          count: enriched.stubsWritten,
          detail: enriched.reasons.join('; ')
        }));
      }
    };
    const stubResolution = resolveStubDir(workspaceRoot, {
      managedDir, setting: readStubDirSetting(), folders: [{ fsPath: workspaceRoot, name: folder.name }]
    });
    const stubDir = stubResolution.dir;
    const paths = pathApiFor(workspaceRoot);
    const shadowEnabled = !stubResolution.userOwned && Boolean(stubDir)
      && vscode.workspace.getConfiguration('kbengine', folder.uri).get<boolean>('python.stubExport', true);
    const configShadow = (source: string): string | undefined => {
      if (!shadowEnabled || !/[\\/]config[\\/]/.test(source)) { return; }
      const relative = paths.relative(workspaceRoot, source) + 'i';
      if (!isSafeRelativePath(relative.replace(/\\/g, '/'))) { return; }
      for (const dir of [paths.join(stubDir, '_shared'), stubDir]) {
        const target = confineAbsolutePath(stubDir, paths.join(dir, relative));
        if (!target || !deps.exists(target)) { continue; }
        const body = deps.readText(target);
        if (body && isGeneratedConfigShadow(body)) { return body; }
      }
      return;
    };
    const cache = context.workspaceState;
    const canCache = cache && deps.listInferenceFiles;
    const generatedRoot = paths.join(kbeStubDir(workspaceRoot, managedDir), 'generated');
    const configSignatures = new Map<string, string>();
    const stubTree = canCache && deps.exists(stubDir)
      ? (await canCache(stubDir, /\.pyi$/, true)).filter(([file]) => {
        // Generated inference output is tracked per source module below. If it
        // also participates in this environment fingerprint, the first run
        // changes its own input fingerprint and every subsequent run repeats
        // stubgen forever. Keep the environment fingerprint to external/copy
        // stubs; generated signatures have their own module cache keys.
        const relative = paths.relative(generatedRoot, file);
        // A managed config signature is an input of its own source and
        // consumers. Putting its mtime in the environment invalidates every role.
        if (shadowEnabled && (relative === '..' || relative.startsWith('..' + paths.sep))) {
          const modulePath = paths.relative(stubDir, file).replace(/\\/g, '/').replace(/^_shared\//, '');
          const summary = modulePath === 'config_gen_types.pyi';
          if (summary || /(?:^|\/)config\/.*\.pyi$/.test(modulePath)) {
            const body = deps.readText(file);
            if (body && (summary ? body.startsWith('# Generated by kode from config dict literals.') : isGeneratedConfigShadow(body))) {
              configSignatures.set(modulePath, createHash('sha256').update(body).digest('hex'));
              return false;
            }
          }
        }
        return relative !== '.' && relative !== '' &&
          (relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative));
      })
      : [];
    const scriptRoots = pythonScriptRootCandidates(workspaceRoot, fileSystemScriptRootDeps, configuredAssetsRoot);
    partitionGeneratedStubs(workspaceRoot, scriptRoots);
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
    const generation = invalidatePyreflyTypeQueries(workspaceRoot);
    for (const scriptsRoot of scriptRoots) {
      // Discovery is visible: every root that enters the pipeline shows up
      // in the channel (a custom assetsRoot run must name its root, the
      // reported failure was invisible precisely because nothing logged it).
      logInferLine(l10nText('scripts root: {root}', { root: scriptsRoot }));
      const sourceTree: ReadonlyArray<readonly [string, number, number]> = deps.listInferenceFiles
        ? await deps.listInferenceFiles(scriptsRoot, /\.(?:py|pyi|def|xml|toml)$/)
        : listSourceFiles(scriptsRoot, deps).files.map(file => [paths.join(scriptsRoot, file), 0, 0] as const);
      if (cancelled()) { return cancelledResult(); }
      const sources = sourceTree.map(([file]) => file).filter(file => file.endsWith('.py'));
      if (sources.length === 0) {
        // Honest idle line: a scripts root with no python sources is skipped
        // visibly, not silently (every pyrefly decision must show up in the
        // KBEngine Infer channel).
        logInferLine(l10nText('no python sources under {root}; skipped', { root: scriptsRoot }));
        continue;
      }
      let fingerprint: string | undefined;
      let valueFingerprint: string | undefined;
      let pythonTypeInputs: Array<readonly [string, string, string, string]> | undefined;
      const snapshotKey = 'infer.inputs.v2:' + scriptsRoot;
      let nextSnapshot: Snapshot | undefined;
      const checkpoint = checkpointPath(paths.dirname(kbeStubDir(workspaceRoot, managedDir)), scriptsRoot);
      let persisted: Awaited<ReturnType<typeof restoreCheckpoint>>;
      const persist = async () => {
        const current = () => !cancelled() && inferenceCurrent(workspaceRoot, generation);
        if (!nextSnapshot || !pythonTypeInputs || !current()) { return; }
        const data = checkpointData(nextSnapshot, pythonTypeInputs);
        await cache?.update(snapshotKey, data);
        if (deps === fileSystemInferDeps && current() &&
            assertWritable(checkpoint, SOURCE_WRITE_SCOPE_MANAGED, workspaceRoot, managedDir, scriptsRoot).allowed) {
          try { await saveCheckpoint(checkpoint, data, current); }
          catch (error) { logInferLine('checkpoint unavailable: ' + String(error)); }
        }
      };
      const valueCacheKey = `infer.values.v1:${scriptsRoot}`;
      if (cache && deps.listInferenceFiles) {
        const nonPythonInputs = sourceTree.filter(([file]) => !file.endsWith('.py'));
        const scriptPrefix = paths.relative(workspaceRoot, scriptsRoot).replace(/\\/g, '/');
        const moduleHashes = new Map<string, string>();
        for (const [name, hash] of configSignatures) {
          if (name !== 'config_gen_types.pyi' && scriptPrefix && !name.startsWith(scriptPrefix + '/')) { continue; }
          const key = name.slice(name === 'config_gen_types.pyi' || !scriptPrefix ? 0 : scriptPrefix.length + 1)
            .replace(/\.pyi$/, '').replace(/\/__init__$/, '').replace(/\//g, '.');
          moduleHashes.set(key, hash);
          if (key.startsWith('data.')) { moduleHashes.set(key.slice(5), hash); }
        }
        const binary = await fs.promises.stat(pyreflyPath);
        const configs = await Promise.all(['pyrefly.toml', 'pyproject.toml'].map(async name => {
          const file = paths.join(workspaceRoot, name);
          const info = await fs.promises.stat(file).catch(() => undefined);
          return info && [file, info.mtimeMs, info.size];
        }));
        fingerprint = createHash('sha256').update(JSON.stringify([
          pyreflyPath, version, binary.mtimeMs, [...capabilities.supported].sort(),
          pythonVersion, managedDir, stubDir, configs, nonPythonInputs, stubTree
        ])).digest('hex');
        if (options.reuse) {
          persisted = readCheckpoint(cache.get(snapshotKey), scriptsRoot, fingerprint);
          if (!persisted && deps === fileSystemInferDeps) {
            persisted = await restoreCheckpoint(checkpoint, scriptsRoot, fingerprint);
          }
        }
        const analysis = await buildInferenceSnapshot(scriptsRoot, sources, fingerprint, moduleHashes, persisted?.snapshot);
        if (cancelled()) { return cancelledResult(); }
        pythonTypeInputs = analysis.inputs;
        nextSnapshot = analysis.snapshot;
        logInferLine('module inputs parsed=' + analysis.parsed + ' reused=' + (sources.length - analysis.parsed));
        valueFingerprint = createHash('sha256').update(JSON.stringify(pythonTypeInputs.map(([file, , , values]) => [file, values]))).digest('hex');
      }
      // KBEngine demo/business scripts commonly use `from config.X import ...`
      // for generated tables stored under scripts/data/config. Python's runtime
      // adds scripts/data to sys.path, so Pyrefly must receive the same import
      // root; scriptsRoot alone only resolves these modules as data.config.X.
      const managedScripts = paths.relative(workspaceRoot, scriptsRoot);
      const managedSearch = shadowEnabled && (!managedScripts || isSafeRelativePath(managedScripts.replace(/\\/g, '/')))
        ? [paths.join(stubDir, '_shared', managedScripts, 'data'), paths.join(stubDir, '_shared', managedScripts)]
        : [];
      const sharedPaths = [
        ...managedSearch,
        stubDir,
        paths.join(stubDir, 'shared'),
        paths.join(scriptsRoot, 'data'),
        scriptsRoot,
        paths.join(scriptsRoot, 'common')
      ];
      const byRole = new Map<string, string[]>();
      for (const source of sources) {
        const top = paths.relative(scriptsRoot, source).split(paths.sep)[0];
        const key = pythonProcessFromPath(source) ? top : '';
        const group = byRole.get(key);
        if (group) { group.push(source); }
        else { byRole.set(key, [source]); }
      }
      let targetsToRun = sources;
      if (options.reuse && cache && deps.listInferenceFiles && fingerprint) {
        const signatureByFile = new Map(pythonTypeInputs?.map(([file, signature, literals]) => [file, `${signature}:${literals}`]) ?? []);
        const outputRoot = paths.join(kbeStubDir(workspaceRoot, managedDir), 'generated');
        const output = deps.exists(outputRoot) ? await deps.listInferenceFiles(outputRoot, /\.pyi$/) : [];
        const outputFiles = new Map(output.map(([file, time]) => [paths.normalize(file), time]));
        const inputTimes = new Map(sourceTree.map(([file, time]) => [file, time]));
        targetsToRun = sources.filter(source => {
          const generated = generatedStubPath(workspaceRoot, managedDir, source);
          if (!persisted || persisted.modules.get(source) !== signatureByFile.get(source) ||
              !generated || !outputFiles.has(paths.normalize(generated))) { return true; }
          const shadow = configShadow(source);
          if (shadow) {
            const current = deps.readText(generated);
            if (current !== shadow && current !== enrichConfigShadow(shadow, deps.readText(source) ?? '', current ?? '')) { return true; }
          }
          const inputTime = inputTimes.get(source);
          const outputTime = outputFiles.get(paths.normalize(generated));
          if (inputTime !== undefined && outputTime !== undefined && inputTime > outputTime && inferenceCurrent(workspaceRoot, generation)) {
            generatedIndex.verifyReuse(generated, generation, inputTime, outputTime);
          }
          return false;
        });
        if (targetsToRun.length === 0) {
          logInferLine(l10nText('skipped (unchanged): {root}', { root: scriptsRoot }));
          for (const source of sources) { markPyreflyTypeRoleReady(workspaceRoot, pythonProcessFromPath(source) ?? 'base', generation); }
          if (nextSnapshot?.digest !== persisted?.snapshot.digest) { await persist(); }
          if (!inferenceCurrent(workspaceRoot, generation)) { continue; }
          if (valueFingerprint) { await cache.update(valueCacheKey, valueFingerprint); }
          enrichWireSignatures();
          continue;
        }
        logInferLine(l10nText('incremental stubgen: {count} of {total} modules changed', { count: targetsToRun.length, total: sources.length }));
      }
      const targetsSet = new Set(targetsToRun);
      for (const [directory, files] of byRole) { byRole.set(directory, files.filter(file => targetsSet.has(file))); }
      for (const [directory, files] of [...byRole]) { if (files.length === 0) { byRole.delete(directory); } }

      const runBatch = async (cwd: string, searchPaths: string[], targets: string[]): Promise<void> => {
        // Stubgen writes paths relative to the common parent of the files in this invocation.
        let commonParent = paths.dirname(targets[0]);
        for (const target of targets) {
          while (paths.relative(commonParent, target).startsWith(`..${paths.sep}`)) {
            commonParent = paths.dirname(commonParent);
          }
        }
        const output = paths.join(kbeStubDir(workspaceRoot, managedDir), 'generated', generatedPartition(workspaceRoot, scriptsRoot), paths.relative(scriptsRoot, commonParent));
        const scope = assertWritable(output, SOURCE_WRITE_SCOPE_MANAGED, workspaceRoot, managedDir, scriptsRoot);
        if (!scope.allowed) {
          exitCodes.push(-1);
          return;
        }
        // Preserve target order in the digest, but never read and parse the
        // entire generated tree in a single extension-host turn.
        const previousOutputs = new Map<string, ReturnType<typeof pythonTypeFingerprints>>();
        const empty = pythonTypeFingerprints('');
        const outputSignature = async (): Promise<string> => {
          const rows: string[][] = [];
          for (let offset = 0; offset < targets.length; offset += 8) {
            if (cancelled() || !inferenceCurrent(workspaceRoot, generation)) return '';
            const files = targets.slice(offset, offset + 8).map(target =>
              paths.join(output, paths.relative(commonParent, target).replace(/\.py$/i, '.pyi')));
            const texts = await Promise.all(files.map(file => fs.promises.readFile(file, 'utf8').catch(() => '')));
            for (let i = 0; i < files.length; i++) {
              const file = files[i];
              const text = texts[i];
              let fingerprint = previousOutputs.get(file);
              if (!text) fingerprint = empty;
              else if (!fingerprint || fingerprint.values !== createHash('sha256').update(text).digest('hex')) {
                try { fingerprint = pythonTypeFingerprints(text); }
                catch { fingerprint = empty; }
              }
              previousOutputs.set(file, fingerprint);
              rows.push([file, fingerprint.signature, fingerprint.literals]);
            }
            if (offset + 8 < targets.length) await new Promise<void>(resolve => setImmediate(resolve));
          }
          return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
        };
        let round = 0;
        let previousSignature = await outputSignature();
        const seenSignatures = new Set([previousSignature]);
        const startedOverall = Date.now();
        const maxRounds = 3;
        const maxDurationMs = 60_000;
        for (;;) {
          round += 1;
          if (Date.now() - startedOverall >= maxDurationMs) {
            logInferLine(`stubgen recompute stopped: timeout after ${round - 1} rounds (${targets.length} files)`);
            pyreflyFailed = true;
            exitCodes.push(-1);
            return;
          }
          if (cancelled() || !inferenceCurrent(workspaceRoot, generation)) { return; }
          // Isolate the child from the published tree until its entire batch validates.
          let stage: string | undefined;
          if (deps.listInferenceFiles) {
            const parent = paths.dirname(kbeStubDir(workspaceRoot, managedDir));
            await fs.promises.mkdir(parent, { recursive: true });
            stage = await fs.promises.mkdtemp(paths.join(parent, '.infer-'));
          }
          try {
            const args = ['stubgen', '--python-version', pythonVersion, '--include-private', '--output-dir', stage ?? output];
            if (capabilities.supported.has('check-unannotated-defs')) {
              args.push('--check-unannotated-defs=true');
            }
            if (capabilities.supported.has('infer-return-types')) {
              args.push('--infer-return-types', 'checked');
            }
            for (const searchPath of new Set(searchPaths)) {
              if (deps.exists(searchPath)) {
                args.push('--search-path', searchPath);
              }
            }
            const startedAt = Date.now();
            const remainingMs = Math.max(1, maxDurationMs - (Date.now() - startedOverall));
            if (cancelled()) { return; }
            const outcome = await deps.spawn(pyreflyPath!, [...args, ...targets], {
              cwd,
              timeoutMs: remainingMs,
              ...(options.signal ? { signal: options.signal } : {})
            });
            if (cancelled()) { return; }
            if (Date.now() - startedOverall >= maxDurationMs) {
              logInferLine(`stubgen recompute stopped: timeout during round ${round} (${targets.length} files)`);
              pyreflyFailed = true;
              exitCodes.push(-1);
              return;
            }
            let batchCode = outcome.code;
            if (outcome.code === 0) {
              // Compare source and output timestamps directly. Comparing with
              // the spawn clock rejects fresh stubs on coarse-mtime filesystems.
              const missingOrStale = targets.filter(target => {
                const relative = paths.relative(commonParent, target).replace(/\.py$/i, '.pyi');
                const generated = paths.join(stage ?? output, relative);
                try {
                  const sourceStat = fs.statSync(target);
                  const generatedStat = fs.statSync(generated);
                  return sourceStat.mtimeMs > generatedStat.mtimeMs;
                } catch {
                  return true;
                }
              });
              if (missingOrStale.length > 0) {
                batchCode = -1;
                pyreflyFailed = true;
                logInferLine(`stubgen output validation failed: ${missingOrStale.join(', ')}`);
              }
            }
            if (batchCode !== 0) {
              console.warn('[kbengine] pyrefly stubgen:', outcome.stderr || outcome.stdout);
              pyreflyFailed = true;
            }
            logInferLine(l10nText('stubgen {count} files -> {output} (exit {code}, {ms}ms)', {
              count: targets.length,
              output,
              code: batchCode,
              ms: Date.now() - startedAt
            }));
            if (outcome.code !== 0) {
              logInferLine(l10nText('pyrefly output: {tail}', {
                tail: (outcome.stderr || outcome.stdout).slice(-800)
              }));
            }
            exitCodes.push(batchCode);
            if (batchCode !== 0 || !inferenceCurrent(workspaceRoot, generation)) { return; }
            if (stage) {
              let slice = performance.now();
              for (const target of targets) {
                if (performance.now() - slice >= 6) {
                  await new Promise<void>(resolve => setImmediate(resolve));
                  if (cancelled() || !inferenceCurrent(workspaceRoot, generation)) return;
                  slice = performance.now();
                }
                const relative = paths.relative(commonParent, target) + 'i';
                const generated = confineAbsolutePath(output, paths.join(output, relative));
                if (!generated || !inferenceCurrent(workspaceRoot, generation)) { return; }
                fs.mkdirSync(paths.dirname(generated), { recursive: true });
                fs.renameSync(paths.join(stage, relative), generated);
                generatedIndex.invalidate(generated);
              }
            }
            // Match the exporter by workspace-relative module. Source siblings
            // can be stale or owned by the user and are never a mirror input.
            for (const target of targets) {
              const shadow = configShadow(target);
              if (!shadow) { continue; }
              const generated = confineAbsolutePath(output, paths.join(output, paths.relative(commonParent, target) + 'i'));
              if (!generated) { continue; }
              const current = deps.readText(generated);
              const merged = enrichConfigShadow(shadow, deps.readText(target) ?? '', current ?? '');
              if (current !== merged) { deps.writeText(generated, merged); }
            }
            const nextSignature = await outputSignature();
            if (cancelled() || !inferenceCurrent(workspaceRoot, generation)) return;
            if (nextSignature === previousSignature) {
              if (round > 1) { logInferLine(`stubgen recompute converged after ${round} rounds (${targets.length} files)`); }
              return;
            }
            if (seenSignatures.has(nextSignature)) {
              logInferLine(`stubgen recompute stopped: signature cycle after ${round} rounds (${targets.length} files)`);
              pyreflyFailed = true;
              exitCodes.push(-1);
              return;
            }
            seenSignatures.add(nextSignature);
            previousSignature = nextSignature;
            if (round >= maxRounds) {
              logInferLine(`stubgen recompute stopped: round limit ${maxRounds} reached (${targets.length} files)`);
              pyreflyFailed = true;
              exitCodes.push(-1);
              return;
            }
          } finally {
            if (stage) { await fs.promises.rm(stage, { recursive: true, force: true }); }
          }
        }
      };

      const exitStart = exitCodes.length;
      for (const [directory, files] of byRole) {
        const cwd = paths.join(scriptsRoot, directory);
        const role = directory ? pythonProcessFromPath(cwd) : null;
        const searchPaths = role ? [cwd, processStubRoot(stubDir, role), ...sharedPaths] : sharedPaths;
        const roleExitStart = exitCodes.length;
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
        if (exitCodes.slice(roleExitStart).every(code => code === 0)) {
          markPyreflyTypeRoleReady(workspaceRoot, role ?? 'base', generation);
        }
      }
      if (exitCodes.slice(exitStart).every(code => code === 0)) {
        for (const source of sources) { markPyreflyTypeRoleReady(workspaceRoot, pythonProcessFromPath(source) ?? 'base', generation); }
      }
      if (inferenceCurrent(workspaceRoot, generation) && fingerprint && exitCodes.slice(exitStart).every(code => code === 0)) {
        await persist();
        if (valueFingerprint) { await cache?.update(valueCacheKey, valueFingerprint); }
      }
    }
    // Wire↔memory signature enrichment: after stubgen produced generated .pyi,
    // rewrite implementedBy-backed user_type methods (asDict/createFromDict)
    // to carry the wire TypedDict. Idempotent and scoped to this workspace's
    // managed dir; a no-op when no proven binding or stub exists.
    if (inferenceCurrent(workspaceRoot, generation) && exitCodes.slice(folderExitStart).some(code => code === 0)) {
      enrichWireSignatures();
    }
  }
  if (cancelled()) { return cancelledResult(); }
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
// Activation entry
// ---------------------------------------------------------------------------

/**
 * The inference pipeline debounce scheduler (KR-AUD-56): watcher events arrive in high
 * bursts; without debounce one save would trigger multiple events x whole-tree stubgen reruns. Here
 * it converges:
 * - Debounce: a burst inside the window folds into one tail trigger;
 * - In-flight mutual exclusion: no second run while running; schedules arriving meanwhile only
 *   set dirty, and exactly one more round runs after the current round (the last change is never lost).
 * (After the 2026-12-02 red-line closure this scheduler serves stubgen; the old mirror-sync
 * lane is removed.)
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
 * Runs Pyrefly only after the base type stubs are ready.
 */
export function activateInferPipeline(context: vscode.ExtensionContext, prepareStubs?: (root?: string) => Promise<void>, allowed?: () => Set<string>): () => Promise<void> {
  let disposed = false;
  const lifecycle = new AbortController();
  activeIndexes++;
  const workspaceManagedDirRoots = (): string[] => {
    const roots = (vscode.workspace.workspaceFolders ?? []).flatMap(folder =>
      folder?.uri?.fsPath ? [folder.uri.fsPath] : []
    );
    return managedDirRoots(roots, readManagedDirSetting());
  };
  const isGeneratedManagedPath = (uri: vscode.Uri): boolean =>
    uri.scheme === 'file' && isManagedDirPath(uri.fsPath, workspaceManagedDirRoots());
  const generatedWatcherManagedRoots = workspaceManagedDirRoots();
  const stubWatcher = vscode.workspace.createFileSystemWatcher('**/generated/**/*.pyi');
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const evict = (uri: vscode.Uri) => {
    if (uri.scheme !== 'file') { return; }
    const generatedByExtension = isManagedDirPath(uri.fsPath, generatedWatcherManagedRoots);
    // Cache maintenance is still required for extension-owned output, but the
    // watcher notification itself is not a user edit and must not schedule work.
    generatedIndex.invalidate(uri.fsPath);
    if (generatedByExtension) { return; }
    // Type facts are generation-fenced by source edits and by inference runs.
    // A single generated-file notification has no module identity and must not
    // evict every otherwise valid type fact in the workspace.
    // A batch can emit hundreds of file notifications within a single frame.
    refreshTimer ??= setTimeout(() => {
      refreshTimer = undefined;
      indexRefresh.fire();
    }, 30);
  };
  context.subscriptions.push(stubWatcher, stubWatcher.onDidChange(evict), stubWatcher.onDidCreate(evict),
    stubWatcher.onDidDelete(evict), { dispose() {
      if (refreshTimer) { clearTimeout(refreshTimer); }
      if (--activeIndexes === 0) { generatedIndex.clear(); }
    } });
  let started = false;
  let pendingRefresh = false;
  type RunState = {
    phase: 'preparing' | 'inferring' | 'failed' | 'ready';
    requested: number;
    successful: number;
    manual: boolean;
    work?: Promise<void>;
  };
  const states = new Map<string, RunState>();
  const dirty = new Set<string>();
  context.subscriptions.push({ dispose() {
    if (disposed) { return; }
    disposed = true;
    lifecycle.abort();
    dirty.clear();
    for (const state of states.values()) { state.requested += 1; }
  } });
  const request = (root: string, manual: boolean) => {
    if (disposed) { return Promise.resolve(); }
    const state: RunState = states.get(root) ?? { phase: 'preparing', requested: 0, successful: 0, manual: false };
    states.set(root, state);
    state.manual ||= manual;
    state.requested++;
    state.work ??= Promise.resolve().then(async () => {
      for (;;) {
        const version = state.requested;
        const silent = !state.manual;
        state.manual = false;
        try {
          state.phase = 'preparing';
          const startedAt = Date.now();
          if (allowed) { logInferLine('infer preparing root=' + root + ' version=' + version); }
          if (silent || generatedInferencesEnabled()) { await prepareStubs?.(root || undefined); }
          if (disposed) { return; }
          if (version !== state.requested) { state.manual ||= !silent; continue; }
          if (silent && root && allowed && !allowed().has(root)) { return; }
          state.phase = 'inferring';
          if (allowed) { logInferLine('infer prepared root=' + root + ' elapsedMs=' + (Date.now() - startedAt)); }
          const result = await runInfer(context, undefined, {
            silent,
            reuse: silent,
            roots: root ? new Set([root]) : undefined,
            signal: lifecycle.signal
          });
          if (disposed) { return; }
          if (version !== state.requested) { continue; }
          if (result.status === 'not-found' || result.exitCodes.some(code => code !== 0)) {
            logInferLine(`infer failed root=${root} phase=inferring lastSuccess=${state.successful} status=${result.status} codes=${result.exitCodes}`);
            state.phase = 'failed';
          } else {
            state.successful = version;
            state.phase = 'ready';
          }
          return;
        } catch (error) {
          if (disposed) { return; }
          logInferLine(`infer failed root=${root} phase=${state.phase} lastSuccess=${state.successful} reason=${String(error)}`);
          state.phase = 'failed';
          if (version === state.requested) { throw error; }
        }
      }
    }).finally(() => { state.work = undefined; });
    return state.work;
  };
  const dispatch = async (manual: boolean, changed?: Set<string>) => {
    if (disposed) { return; }
    started = true;
    const roots = allowed?.() ?? new Set(['']);
    for (const [root, state] of states) {
      if (!roots.has(root) && !state.work) { states.delete(root); }
    }
    const failures: unknown[] = [];
    for (const root of roots) {
      if (changed?.size && root && !changed.has(root)) { continue; }
      try { await request(root, manual); } catch (error) { failures.push(error); }
    }
    if (failures.length) { throw failures[0]; }
  };
  const runCommand = vscode.commands.registerCommand('kbengine.infer.run', () => dispatch(true));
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
    onDidGenerateInferredStubs(() => { if (!disposed) { stubStateProvider.refresh(); indexRefresh.fire(); } }),
    // Generated .pyi files become a Pylance input after a successful stubgen
    // round. Pyrefly remains isolated: its source enumeration still visits only
    // user scripts roots and its type environment is passed explicitly.
    onDidGenerateInferredStubs(() => {
      if (!disposed) { void syncPythonExtraPaths(context, fileSystemScriptRootDeps, { silent: true, roots: allowed?.() }); }
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('kbengine.infer.enabled')) {
        stubStateProvider.refresh();
      }
    })
  );
  const syncExclusionsCommand = vscode.commands.registerCommand('kbengine.managedDir.syncExclusions', () =>
    // A manual command = an explicit user request: bypasses the write-once memory re-write (the
    // legitimate re-entry point after a managed-directory rename); the announce face is unchanged.
    applyManagedDirExclusions(context, fileSystemInferDeps, { userRequested: true })
  );
  context.subscriptions.push(syncExclusionsCommand);
  // One-shot idle notice: watcher events arriving before the project face is
  // ready used to be dropped without any trace (the old coupled activation
  // chain left projectReady=false forever when python stub export threw) —
  // say so once instead of idling silently.
  let readyNoticeLogged = false;
  const refresh = createCopySyncScheduler(async () => {
    if (disposed) { return; }
    if (!started) {
      pendingRefresh = true;
      if (!readyNoticeLogged) {
        readyNoticeLogged = true;
        logInferLine(l10nText('pyrefly pipeline idle: project stubs not ready yet; watcher events are held'));
      }
      return;
    }
    if (generatedInferencesEnabled() && allowed?.().size !== 0) {
      try {
        const changed = new Set(dirty);
        dirty.clear();
        await dispatch(false, changed);
      } catch (error) {
        logInferLine(l10nText('base type inputs were not ready; Pyrefly was not started: {reason}', {
          reason: String(error)
        }));
      }
    }
  }, 1200);
  const watcher = vscode.workspace.createFileSystemWatcher('**/scripts/**/*.py');
  const invalidateScriptPath = (uri: vscode.Uri): boolean | undefined => {
    if (uri.scheme !== 'file') { return false; }
    const file = uri.fsPath;
    const normalized = file.replace(/\\/g, '/');
    if (!normalized.includes('/scripts/') || !/\.py$/i.test(normalized)) { return; }
    // Generated files are never business source edits. Return before marking a
    // root dirty or invalidating the complete workspace's type-query cache.
    if (isGeneratedManagedPath(uri)) { return false; }
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder) {
      const root = folder.uri.fsPath;
      if (allowed && !allowed().has(root)) { return false; }
      dirty.add(root);
      invalidatePyreflyTypeQueries(root);
    }
    return true;
  };
  const onSourceFile = (uri: vscode.Uri): void => {
    if (!invalidateScriptPath(uri)) { return; }
    refresh.schedule();
  };
  context.subscriptions.push(watcher, watcher.onDidCreate(onSourceFile),
    watcher.onDidChange(onSourceFile), watcher.onDidDelete(onSourceFile),
    // Unsaved buffers are gated by document.isDirty at lookup. Never discard a saved snapshot on a keystroke.
    vscode.workspace.onDidSaveTextDocument(document => {
      if (invalidateScriptPath(document.uri) === true) { refresh.schedule(); }
    }), refresh,
    vscode.workspace.onDidChangeWorkspaceFolders(event => {
      for (const folder of event.removed) {
        const root = folder.uri.fsPath;
        invalidatePyreflyTypeQueries(root);
        partitionGeneratedStubs(root, []);
        dirty.delete(root);
        states.delete(root);
      }
      if (event.added.length) { refresh.schedule(); }
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('kbengine.infer.enabled')) { generatedStubsDidChange.fire(); }
      if (['kbengine.infer.enabled', 'kbengine.infer.pyreflyPath', 'kbengine.infer.pythonVersion']
        .some(key => event.affectsConfiguration(key))) { refresh.schedule(); }
    }));
  void (async () => {
    // RUST-009 fallback: an unexpected failure in the inference pipeline's silent initialization chain is
    // no longer an unhandled rejection; the warning is recorded as-is, and the provider face proceeds on the no-enrichment path as usual.
    try {
      await applyManagedDirExclusions(context, fileSystemInferDeps, { silent: true, roots: allowed?.() });
    } catch (error) {
      console.error('[kbengine] infer pipeline init failed:', error);
      void Promise.resolve(
        vscode.window.showWarningMessage(`KBEngine 推断管道初始化失败: ${(error as Error).message}`)
      ).catch(() => undefined);
    }
  })();
  return async () => {
    if (disposed) { return; }
    if (allowed?.().size === 0) { started = true; return; }
    try { await dispatch(false); }
    finally { if (pendingRefresh) { pendingRefresh = false; refresh.schedule(); } }
  };
}
