/**
 * Batch 143 (user sheet 2026-10-16, kode-debug-json.md): a missing
 * `.kbengine/debug.json` is generated automatically, instead of leaving the
 * user facing "no such file" or a bare `{}`.
 *
 * Several features share this one mechanism (batch 142's `.pyi` directory also
 * plugs in here; no second copy is written):
 * - The working directory can be set by the `KBENGINE_WORKSPACE` environment
 *   variable, whose value goes through batch 141's official variable
 *   substitution; priority is env var > config-file `workspaceRoot` > first
 *   workspace root. Overridden values are explained item by item as-is, and
 *   the currently effective value plus its source land in both the skeleton
 *   comments and the OUTPUT stream;
 * - Without a config file, scripts found by this repo's existing scan logic
 *   (quickActionScanner's one-level `.bat`/`.ps1`; the word list only
 *   classifies, it never filters) fill `quickActions` — no separate
 *   recognition rule set;
 * - The skeleton is written as JSONC (commented, the same criteria as
 *   `tsconfig.json`), and comments are stripped uniformly before reading the
 *   config — otherwise "comments for easy editing" and "readable" would
 *   undercut each other.
 */

import * as fs from 'fs';
import { substituteVariables } from './variableSubstitution';
import {
  WORKSPACE_FOLDER_VAR,
  buildScannedActions,
  type QuickAction
} from './quickActionConfig';
import {
  FILE_SYSTEM_KIND_FILE,
  scanBatchScripts,
  scanBatchScriptsInRoots,
  type DirectoryEntry
} from './quickActionScanner';
import {
 MANAGED_DIR_DEFAULT,
 MANAGED_DIR_DEBUG_CONFIG_FILE,
 resolveManagedDirName
} from './managedDir';
import { confineAbsolutePath } from './pathConfine';
import { SOURCE_DEFAULT_COMPONENTS } from '../debugConfig';

/** The effective working directory and its trade-off explanations land on this OUTPUT channel */
export const DEBUG_CONFIG_CHANNEL_NAME = 'KBEngine 配置';
/** The working-directory env var name: consistent with this repo's existing KBENGINE_* naming style */
export const DEBUG_WORKSPACE_ENV_VAR = 'KBENGINE_WORKSPACE';
/**
 * The config file's fixed location relative to the working directory (the
 * .kbengine managed directory, sharing a home with stub export).
 * Task B (user order 2026-10-21): the fixed segments moved to unified
 * managed-directory resolution — the directory name is configurable
 * (kbengine.managedDir, still defaulting to .kbengine); this constant stays
 * as the registration of the default segment, and effective segments are
 * always taken via debugConfigRelativeSegments(managedDirName).
 */
export const DEBUG_CONFIG_RELATIVE_SEGMENTS = [
  MANAGED_DIR_DEFAULT,
  MANAGED_DIR_DEBUG_CONFIG_FILE
] as const;

/** The config file's relative segment (task B): `<managedDir>/debug.json`; a missing managedDirName uses the default */
export function debugConfigRelativeSegments(
  managedDirName: string = MANAGED_DIR_DEFAULT
): string[] {
  return [resolveManagedDirName(managedDirName).name, MANAGED_DIR_DEBUG_CONFIG_FILE];
}

export type WorkspaceRootSource = 'env' | 'config' | 'default';

export const WORKSPACE_ROOT_SOURCE_LABELS: Record<WorkspaceRootSource, string> = {
  env: `环境变量 ${DEBUG_WORKSPACE_ENV_VAR}`,
  config: '配置文件 workspaceRoot',
  default: '默认值(首个工作区根)'
};

export interface WorkspaceFolderLike {
  name: string;
  fsPath: string;
}

export interface ResolvedDebugWorkspace {
  root: string;
  source: WorkspaceRootSource;
  /** Values overridden by a higher-priority source; on conflict, each trade-off is explained */
  overridden: string[];
}

function joinPath(...segments: string[]): string {
  return segments.join('/').replace(/\/{2,}/g, '/').replace(/\\/g, '/');
}

export function debugConfigPath(
  workspaceRoot: string,
  managedDirName: string = MANAGED_DIR_DEFAULT
): string {
  return joinPath(workspaceRoot, ...debugConfigRelativeSegments(managedDirName));
}

/**
 * Confined debug.json path (audit 2026-12-27, out-of-bounds write): `<workspaceRoot>/<managedDir>/debug.json`
 * as an absolute path, but only when it stays inside the workspace root. Returns
 * null when the managed dir name escapes (`..`, absolute, drive letter, UNC) —
 * callers must then skip the read/write, never touch a path outside the
 * workspace. `resolveManagedDirName` already rejects such names; this is the
 * second, independent gate for callers that pass a raw name.
 */
export function debugConfigPathConfined(
  workspaceRoot: string,
  managedDirName: string = MANAGED_DIR_DEFAULT
): string | null {
  const resolvedName = resolveManagedDirName(managedDirName);
  if (resolvedName.rejected === true) {
    return null;
  }
  return confineAbsolutePath(workspaceRoot, debugConfigPath(workspaceRoot, resolvedName.name));
}

/** Confined `<workspaceRoot>/<managedDir>` directory (the mkdir target); null when it escapes. */
export function managedDirPathConfinedForDebug(
  workspaceRoot: string,
  managedDirName: string = MANAGED_DIR_DEFAULT
): string | null {
  const resolvedName = resolveManagedDirName(managedDirName);
  if (resolvedName.rejected === true) {
    return null;
  }
  const dir = joinPath(workspaceRoot, resolvedName.name);
  return confineAbsolutePath(workspaceRoot, dir);
}

/**
 * Strips JSONC comments (line comments plus block comments). `//` and block
 * openers inside string literals never take part in stripping, and escaped
 * quotes are skipped correctly; newlines inside block comments are kept, so
 * line numbers never shift.
 */
export function stripJsonComments(text: string): string {
  let out = '';
  let index = 0;
  let inString = false;
  while (index < text.length) {
    const char = text[index];
    if (inString) {
      out += char;
      if (char === '\\') {
        out += text[index + 1] ?? '';
        index += 2;
        continue;
      }
      if (char === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      index += 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') {
        index += 1;
      }
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
        if (text[index] === '\n') {
          out += '\n';
        }
        index += 1;
      }
      index += 2;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/** Reads the user config: strip comments first, then parse; bad JSON is treated as no config (never interrupting the user) */
export function parseDebugConfigText(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(stripJsonComments(text)) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export interface ResolveWorkspaceInput {
  env?: Record<string, string | undefined>;
  /** The config content that was read (pass null when unreadable / bad JSON) */
  fileConfig?: Record<string, unknown> | null;
  workspaceFolders?: readonly WorkspaceFolderLike[];
}

/**
 * Resolves the currently effective working directory: env var > config-file
 * workspaceRoot > first workspace root. Every value first goes through
 * batch 141's official variable substitution (path-class semantics use the
 * empty criteria: a failed substitution counts as unset and falls through to
 * the next tier — one missing variable never breaks the whole chain).
 */
export function resolveDebugWorkspaceRoot(
  input: ResolveWorkspaceInput
): ResolvedDebugWorkspace | null {
  const folders = input.workspaceFolders ?? [];
  const context = {
    folders: folders.map(folder => ({ fsPath: folder.fsPath, name: folder.name })),
    env: input.env ?? process.env
  };
  const fallbackNote = `默认值=${folders[0]?.fsPath ?? ''}`;

  const rawEnv = input.env?.[DEBUG_WORKSPACE_ENV_VAR];
  if (rawEnv !== undefined && rawEnv.trim() !== '') {
    const resolved = substituteVariables(rawEnv, context, 'empty').trim();
    if (resolved !== '') {
      const overridden = fileConfigNote(input.fileConfig);
      if (folders[0] !== undefined) {
        overridden.push(fallbackNote);
      }
      return { root: resolved, source: 'env', overridden };
    }
  }

  const rawFile = input.fileConfig?.workspaceRoot;
  if (typeof rawFile === 'string' && rawFile.trim() !== '') {
    const resolved = substituteVariables(rawFile, context, 'empty').trim();
    if (resolved !== '') {
      const overridden: string[] = [];
      if (folders[0] !== undefined) {
        overridden.push(fallbackNote);
      }
      return { root: resolved, source: 'config', overridden };
    }
  }

  if (folders[0] === undefined) {
    return null;
  }
  return { root: folders[0].fsPath, source: 'default', overridden: [] };
}

/**
 * The assembly face (RUST-065): resolves the currently effective working
 * directory along the existing chain (env var > file workspaceRoot > first
 * workspace root). DebugConfigManager's debug.json read/write/watch,
 * launch.json writes, pathMappings defaults, and the debugpy precheck all
 * take the root through here — replacing scattered "first workspace root"
 * hardcodes: with a multi-root workspace or when
 * KBENGINE_WORKSPACE/workspaceRoot points at another root, reads and writes
 * no longer land on the wrong root. Sync face: the fileConfig read uses the
 * real fs (the same set as ensureDebugConfig).
 */
export function resolveManagerWorkspaceRoot(
  folders: readonly WorkspaceFolderLike[],
  managedDirName?: string
): ResolvedDebugWorkspace | null {
  const dirName = resolveManagedDirName(managedDirName).name;
  return resolveDebugWorkspaceRoot({
    env: process.env,
    fileConfig: readWorkspaceConfig(fileSystemBootstrapDeps, folders[0]?.fsPath ?? '', dirName),
    workspaceFolders: folders
  });
}

function fileConfigNote(fileConfig: Record<string, unknown> | null | undefined): string[] {
  const raw = fileConfig?.workspaceRoot;
  return typeof raw === 'string' && raw.trim() !== ''
    ? [`配置文件 workspaceRoot=${raw}`]
    : [];
}

function componentExampleLines(): string[] {
  return SOURCE_DEFAULT_COMPONENTS.slice(0, 2).map(({ name, telnetPort }) =>
    `  //     "${name}": { "telnetHost": "127.0.0.1", "telnetPort": ${telnetPort}, "telnetPassword": "", "telnetDefaultLayer": "python", "telnetEnableCommands": [] },`
  );
}

export interface SkeletonInput {
  workspace: ResolvedDebugWorkspace;
  actions: readonly QuickAction[];
}

/**
 * Generates the commented JSONC skeleton. Every field's meaning is spelled
 * out; path examples always take the `${workspaceFolder}/...` form (batch 141
 * user order: editable the moment it opens); the currently effective working
 * directory, its source, and the overridden sources all land in the comments.
 */
export function buildDebugConfigSkeleton(input: SkeletonInput): string {
  const { workspace, actions } = input;
  // Array bodies take JSON.stringify's two-space indent and shift right two more, landing as the same shape as a hand-written config's
  // four-space indent; empty arrays are written [] on one line
  const jsonLines = JSON.stringify(actions, null, 2).split('\n');
  const actionJson = actions.length === 0
    ? '[]'
    : `[\n${jsonLines.slice(1, -1).map(line => `  ${line}`).join('\n')}\n  ]`;
  const overrideLines = workspace.overridden.length > 0
    ? workspace.overridden.map(note => `//   - 已丢弃:${note}`).join('\n')
    : '//   - 无冲突';

  return `// kode 调试与快速执行动作配置(文件缺失时自动生成)
// 本文件按 JSONC 解析,允许 // 与块注释(同 tsconfig.json 口径),
// kode 读配置前会剥注释,所以这里的注释不影响生效。
//
// 当前生效工作目录:${workspace.root}
// 来源:${WORKSPACE_ROOT_SOURCE_LABELS[workspace.source]}
${overrideLines}
//
// 工作目录优先级(高 → 低):
//   1. 环境变量 ${DEBUG_WORKSPACE_ENV_VAR}(支持 VS Code 官方变量替换,例如 \${workspaceFolder}/server)
//   2. 本文件顶层的 "workspaceRoot"
//   3. 默认取首个工作区根
// 想让本文件接管,取消下面一行注释并改成你的路径:
// "workspaceRoot": "${WORKSPACE_FOLDER_VAR}",

{
  // 配置版本号,当前固定 1.0
  "version": "1.0",

  // telnet 调试段:只影响「Start Debugging」的提示语与自动登录预填,不参与实际探测
  "debug": {
    // 默认 telnet 主机;留空按本机回环 127.0.0.1
    "defaultTelnetHost": "127.0.0.1",
    // 默认 telnet 端口;0 表示不预填,按元件各自的端口走
    "defaultTelnetPort": 0,
    // 逐元件覆盖默认;键是元件名,值可含 telnetHost / telnetPort / telnetPassword /
    // telnetDefaultLayer / telnetEnableCommands / pathMappings
    "components": {
${componentExampleLines().join('\n')}
    }
  },

  // 快速执行动作:实体浏览器 ▶ 与命令面板共用;三种后端任选其一
  //   script:跑本地脚本   { "name": "起服", "type": "script", "script": "\${workspaceFolder}/start_server.bat", "background": true }
  //   venv:需要 Python 环境时加 "venv": { "enabled": true },按 kbengine.python.venvDirectories 自动查找(默认 .venv/venv/.kbenv)
  //   command:跑引擎命令 { "name": "导出配置表", "type": "command", "command": "exportTables" }
  //   http:发 HTTP     { "name": "热更接口", "type": "http", "url": "http://127.0.0.1:8090/hotfix?module_name=\${module}", "method": "POST", "body": "module_name=\${module}" }
  "quickActions": ${actionJson}
}
`;
}

export interface DebugConfigBootstrapDeps {
  exists: (path: string) => boolean;
  readFile: (path: string) => string;
  writeFile: (path: string, content: string) => void;
  mkdir: (dir: string) => void;
  /** Reads one level of the working directory (used by the script scan); an unreadable dir is thrown by the injected implementation itself */
  listDir: (root: string) => DirectoryEntry[];
  log: (line: string) => void;
}

/** Directory-entry kind constant: 2 = Directory (the vscode.FileSystemKind value; fake-vscode does not export the enum) */
const DIRECTORY_ENTRY_KIND_DIRECTORY = 2;

export const fileSystemBootstrapDeps: DebugConfigBootstrapDeps = {
  exists: (candidate: string): boolean => fs.existsSync(candidate),
  readFile: (path: string): string => {
    try {
      return fs.readFileSync(path, 'utf8');
    } catch {
      return '';
    }
  },
  writeFile: (path: string, content: string): void => {
    fs.writeFileSync(path, content, 'utf8');
  },
  mkdir: (dir: string): void => {
    fs.mkdirSync(dir, { recursive: true });
  },
  listDir: (root: string): DirectoryEntry[] =>
    fs.readdirSync(root, { withFileTypes: true }).map(entry => ({
      name: entry.name,
      type: entry.isFile() ? FILE_SYSTEM_KIND_FILE : DIRECTORY_ENTRY_KIND_DIRECTORY
    })),
  log: () => {
    // No disk logging by default: activation-time callers hook up their own OUTPUT channel
  }
};

export interface EnsureDebugConfigOptions {
  env?: Record<string, string | undefined>;
  workspaceFolders?: readonly WorkspaceFolderLike[];
  /** Overrides deps.listDir (tests and virtual-filesystem scenarios) */
  listDir?: (root: string) => DirectoryEntry[];
  /** Extra scan roots (e.g. the KBEngine assetsRoot); the config still writes to the effective working directory */
  scanRoots?: readonly string[];
  /** The managed directory name (task B; the effective kbengine.managedDir value); the default .kbengine when unset */
  managedDirName?: string;
}

export type EnsureDebugConfigStatus =
  | 'created'
  | 'exists'
  | 'no-workspace'
  | 'write-failed';

export interface EnsureDebugConfigResult {
  status: EnsureDebugConfigStatus;
  workspaceRoot: string;
  workspaceSource: WorkspaceRootSource | null;
  /** The number of actions generated into the skeleton */
  scannedActions: number;
}

/**
 * Generate when missing: an existing file returns directly (user files are
 * never overwritten); an absent one creates the directory under the effective
 * working directory, writes the skeleton, and records the effective value and
 * its source into the OUTPUT stream. A failed write is only reported as-is
 * and never affects the extension's other capabilities.
 */
export function ensureDebugConfig(
  deps: DebugConfigBootstrapDeps = fileSystemBootstrapDeps,
  options: EnsureDebugConfigOptions = {}
): EnsureDebugConfigResult {
  const env = options.env ?? process.env;
  const folders = options.workspaceFolders ?? [];
  const listDir = options.listDir ?? deps.listDir;
  // Managed directory name (task B): debug.json and stub export share one default/config resolution set
  const managedDirName = resolveManagedDirName(options.managedDirName).name;

  const resolved = resolveDebugWorkspaceRoot({
    env,
    fileConfig: readWorkspaceConfig(deps, folders[0]?.fsPath ?? '', managedDirName),
    workspaceFolders: folders
  });
  if (resolved === null) {
    return { status: 'no-workspace', workspaceRoot: '', workspaceSource: null, scannedActions: 0 };
  }

  // Audit 2026-12-27 (out-of-bounds write, P1): `<workspace>/<managedDir>/debug.json` used
  // to be a raw string join, so `managedDir: ".."` wrote the file into the
  // workspace's PARENT directory. Both the file and its directory are now
  // confined to the effective workspace root; a null result means nothing is
  // read, created or written outside the workspace, and the outcome is
  // reported honestly.
  const target = debugConfigPathConfined(resolved.root, managedDirName);
  const targetDir = managedDirPathConfinedForDebug(resolved.root, managedDirName);
  if (target === null || targetDir === null) {
    deps.log(
      `managedDir 配置值越界,已回退默认 ${MANAGED_DIR_DEFAULT} 后仍无法落在工作区内,跳过 debug.json 生成(零写入):${String(options.managedDirName ?? '')}`
    );
    return {
      status: 'write-failed',
      workspaceRoot: resolved.root,
      workspaceSource: resolved.source,
      scannedActions: 0
    };
  }
  if (deps.exists(target)) {
    return {
      status: 'exists',
      workspaceRoot: resolved.root,
      workspaceSource: resolved.source,
      scannedActions: 0
    };
  }

  const candidates = scanCandidates(listDir, [resolved.root, ...(options.scanRoots ?? [])]);
  const actions = candidates.length > 0 ? buildScannedActions(candidates, resolved.root) : [];
  deps.log(`未找到 .kbengine/debug.json,已生成配置骨架:${target}`);
  deps.log(`  工作目录:${resolved.root}(来源:${WORKSPACE_ROOT_SOURCE_LABELS[resolved.source]})`);
  for (const note of resolved.overridden) {
    deps.log(`  取舍:已采用更高优先级来源,丢弃 ${note}`);
  }
  if (actions.length === 0) {
    deps.log('  未扫到 .bat/.ps1 脚本,quickActions 留空(照骨架注释手写即可)');
  } else {
    deps.log(`  按脚本扫描写入 ${actions.length} 条快速执行动作:${actions.map(action => action.name).join('、')}`);
  }
  try {
    deps.mkdir(targetDir);
    deps.writeFile(target, buildDebugConfigSkeleton({ workspace: resolved, actions }));
  } catch {
    deps.log(`  写入失败(${target}):目录不可写?已如实回报,其余能力不受影响`);
    return {
      status: 'write-failed',
      workspaceRoot: resolved.root,
      workspaceSource: resolved.source,
      scannedActions: actions.length
    };
  }
  return {
    status: 'created',
    workspaceRoot: resolved.root,
    workspaceSource: resolved.source,
    scannedActions: actions.length
  };
}

function readWorkspaceConfig(
  deps: DebugConfigBootstrapDeps,
  root: string,
  managedDirName: string = MANAGED_DIR_DEFAULT
): Record<string, unknown> | null {
  if (root === '') {
    return null;
  }
  // Audit 2026-12-27: never read a debug.json outside the workspace root.
  const target = debugConfigPathConfined(root, managedDirName);
  if (target === null || !deps.exists(target)) {
    return null;
  }
  let content: string;
  try {
    content = deps.readFile(target);
  } catch {
    return null;
  }
  return parseDebugConfigText(content);
}

function scanCandidates(
  listDir: (root: string) => DirectoryEntry[],
  roots: readonly string[]
): ReturnType<typeof scanBatchScripts> {
  try {
    return scanBatchScriptsInRoots(roots, root => listDir(root));
  } catch {
    // Directory unreadable (permissions / virtual filesystem): generate empty quickActions as if no scripts; activation is never interrupted
    return [];
  }
}
