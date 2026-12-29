import * as fs from 'fs';
import * as path from 'path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import * as vscode from 'vscode';
import { PYTHON_PROCESSES, processStubRoot } from './backend/pythonProcess';
import {
  detectEnginePythonTarget,
  normalizeVersionText,
  PYTHON_TARGET_SETTING,
  type PythonTargetDeps
} from './backend/pythonTarget';

export const DEFAULT_PYRIGHT_PYTHON_VERSION = '3.7.3';

export interface PyrightPythonVersion {
  version: string;
  source: 'engine-binary' | 'project-setting' | 'default';
  detail: string;
}

/** Pyright generation has an explicit default, unlike the fail-closed debugpy
 * compatibility policy. A real engine version wins over a project setting; the
 * development machine's selected interpreter is never used as a substitute. */
export function resolvePyrightPythonVersion(deps: PythonTargetDeps): PyrightPythonVersion {
  const detected = detectEnginePythonTarget(deps);
  if (detected.version !== null) {
    return { version: detected.version, source: 'engine-binary', detail: detected.detail };
  }
  const setting = deps.configValue()?.trim();
  const configured = setting ? normalizeVersionText(setting) : null;
  if (configured !== null) {
    return {
      version: configured,
      source: 'project-setting',
      detail: `引擎 Python 版本未探测到,采用 ${PYTHON_TARGET_SETTING}=${configured}`
    };
  }
  return {
    version: DEFAULT_PYRIGHT_PYTHON_VERSION,
    source: 'default',
    detail: `引擎 Python 版本未探测到且无有效项目设置,使用默认 ${DEFAULT_PYRIGHT_PYTHON_VERSION}`
  };
}

export interface ProcessConfigDeps {
  exists: (file: string) => boolean;
  readFile: (file: string) => string;
  writeFile: (file: string, text: string) => void;
  mkdir: (dir: string) => void;
  /** Enumerate child names of a directory; optional — when absent the shared
   * set falls back to the hardcoded `scripts/common` only. */
  listDir?: (dir: string) => string[];
}

export const processConfigFs: ProcessConfigDeps = {
  exists: fs.existsSync,
  readFile: file => fs.readFileSync(file, 'utf8'),
  writeFile: (file, text) => fs.writeFileSync(file, text, 'utf8'),
  mkdir: dir => { fs.mkdirSync(dir, { recursive: true }); },
  listDir: dir => fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
};

export interface ProcessEnvironment {
  root: string;
  extraPaths: string[];
}

const portable = (root: string, file: string): string => path.relative(root, file).replace(/\\/g, '/') || '.';

/** The engine puts the shared script directories on sys.path next to the role
 * directory, so shared modules are imported by bare name (and their
 * sub-packages by package name). Which directories qualify is the user's
 * project layout, not ours: every direct child of the scripts root carrying
 * an `__init__.py` is a shared package dir (common, utils, …). Role
 * directories are excluded — they never share a search path across roles.
 * Without a listDir capability the discovery is skipped and the set falls
 * back to the hardcoded `common` (the demo layout). */
export function discoverSharedScriptPackages(
  scriptsRoot: string,
  exists: (file: string) => boolean,
  listDir?: (dir: string) => string[]
): string[] {
  if (!listDir) { return []; }
  const roleDirs = new Set([...PYTHON_PROCESSES, 'baseapp', 'cellapp']);
  let children: string[];
  try {
    children = listDir(scriptsRoot);
  } catch {
    return [];
  }
  return children
    .filter(name => !roleDirs.has(name))
    .filter(name => exists(path.join(scriptsRoot, name, '__init__.py')))
    .sort();
}

/** A common script must use its own analysis context. Only the role directory
 * and the shared script packages enter a role environment; sibling roles never
 * do, and the shared script tree stays out too (each role environment would
 * otherwise re-analyze the whole tree; loose scripts keep it via the top-level
 * extraPaths). The shared set is `scripts/common` plus every discovered
 * `__init__.py`-bearing sibling (2026-12-25 user ruling: utils & co. must
 * resolve inside role files, not just common). */
export function buildProcessEnvironments(
  workspaceRoot: string,
  scriptsRoots: readonly string[],
  stubRoot: string,
  exists: (file: string) => boolean,
  userExtraPaths: readonly string[] = [],
  assetsRoot?: string,
  listDir?: (dir: string) => string[]
): ProcessEnvironment[] {
  // K-PYRIGHTCONFIG-002 (user order): assets-first — every analysis context
  // puts the assets root at the head of its extraPaths so asset-side modules
  // resolve ahead of everything else.
  const lead = assetsRoot ? [portable(workspaceRoot, assetsRoot)] : [];
  const environments = scriptsRoots.flatMap(scriptsRoot => {
    const sharedDirs = [path.join(scriptsRoot, 'common'),
      ...discoverSharedScriptPackages(scriptsRoot, exists, listDir)
        .map(name => path.join(scriptsRoot, name))];
    return PYTHON_PROCESSES.flatMap(role => {
      const roots = [path.join(scriptsRoot, role)];
      if (role === 'base' || role === 'cell') { roots.push(path.join(scriptsRoot, `${role}app`)); }
      return roots.filter(exists).map(root => ({
        root: portable(workspaceRoot, root),
        extraPaths: [...new Set([
          ...lead,
          processStubRoot(stubRoot, role), path.join(stubRoot, 'shared'), root,
          ...sharedDirs,
          stubRoot,
          ...userExtraPaths.map(p => p.replace('${workspaceFolder}', workspaceRoot))
        ].map(p => path.isAbsolute(p) ? portable(workspaceRoot, p) : p))]
      }));
    });
  });
  // Generated entity_types.pyi imports KBEngine too. It must be analyzed in
  // the same context as its consuming scripts, not the common fallback.
  for (const role of PYTHON_PROCESSES) {
    const root = processStubRoot(stubRoot, role);
    if (exists(`${root}/KBEngine/__init__.pyi`)) {
      environments.push({ root: portable(workspaceRoot, root), extraPaths: [...lead, portable(workspaceRoot, root), portable(workspaceRoot, path.join(stubRoot, 'shared')), portable(workspaceRoot, stubRoot)] });
    }
  }
  const shared = path.join(stubRoot, 'shared');
  if (exists(path.join(shared, 'KBEngine', '__init__.pyi'))) {
    environments.push({ root: portable(workspaceRoot, shared), extraPaths: [...lead, portable(workspaceRoot, shared), portable(workspaceRoot, stubRoot)] });
  }
  return environments;
}

interface ManagedProcessConfig {
  environments: ProcessEnvironment[];
  stubPath: string;
  extraPaths?: unknown;
  pythonVersion?: string;
}

export interface ProcessConfigSyncOptions {
  /** Manual command-panel rerun (kbengine.python.syncExtraPaths): the only
   * takeover path for an existing pyrightconfig.json; must confirm first. */
  manual?: boolean;
  /** A three-segment engine Python version obtained by the caller. Invalid or
   * absent values use the resolver below, then DEFAULT_PYRIGHT_PYTHON_VERSION. */
  pythonVersion?: string;
  /** Lazily resolve the engine version only when the generated pythonVersion
   * is missing or still extension-owned. User-owned versions do no binary IO. */
  resolvePythonVersion?: () => string | null;
}

/** Preserve JSONC comments and user keys. Only update entries equal to the last
 * generated version; edited entries remain user-owned. Never replace TOML
 * project settings with a higher-precedence JSON file implicitly.
 *
 * K-PYRIGHTCONFIG-002: an existing pyrightconfig.json belongs to the user.
 * The activation auto chain (manual=false) skips any file this extension has
 * no managed memory for — zero reads, zero writes. The manual command rerun is
 * the only takeover entry for an existing file and must confirm first; when it
 * writes, it announces which top-level keys changed. Files this extension
 * created (managed memory present) keep the idempotent content-alignment flow,
 * which preserves user-edited keys. */
export async function syncProcessPythonConfiguration(
  context: vscode.ExtensionContext,
  workspaceRoot: string,
  scriptsRoots: readonly string[],
  stubRoot: string,
  userExtraPaths: readonly string[],
  deps: ProcessConfigDeps = processConfigFs,
  configuredStubPath?: string,
  assetsRoot?: string,
  options: ProcessConfigSyncOptions = {}
): Promise<void> {
  const target = path.join(workspaceRoot, 'pyrightconfig.json');
  const key = `kbengine.python.processConfig:${workspaceRoot}`;
  const previous = context.workspaceState?.get<ManagedProcessConfig>(key);
  const manual = options.manual === true;
  const warn = async (message: string): Promise<void> => {
    await vscode.window.showWarningMessage(`KBEngine 进程类型配置: ${message}`);
  };
  try {
    // Existence is user takeover: without managed memory the auto chain must
    // not even read the file. A manual rerun is the only overwrite entry and
    // pops one modal confirmation (reset-stubs style); declining is a no-op.
    if (deps.exists(target)) {
      if (!manual) {
        if (previous === undefined) { return; }
      } else {
        const choice = await vscode.window.showWarningMessage(
          '检测到已存在的 pyrightconfig.json。要按 KBEngine 进程配置重写吗?自定义键会原样保留,executionEnvironments/stubPath/extraPaths 将并入托管段;缺少或由 Kode 管理的 pythonVersion 按引擎版本写入,用户已有 pythonVersion 保留。',
          { modal: true }, '重写');
        if (choice !== '重写') { return; }
      }
    }
    const toml = path.join(workspaceRoot, 'pyproject.toml');
    if (!deps.exists(target) && deps.exists(toml) && /^\s*\[tool\.pyright(?:\]|\.)/m.test(deps.readFile(toml))) {
      await warn('检测到 pyproject.toml 的 tool.pyright，请在其 executionEnvironments 中接入 stubs/<进程> 和 stubs/shared，避免覆盖已有配置。');
      return;
    }
    let source = deps.exists(target) ? deps.readFile(target) : '{}\n';
    const errors: ParseError[] = [];
    const config = parse(source, errors, { allowTrailingComma: true }) as Record<string, unknown> | null;
    if (errors.length || !config || Array.isArray(config) || typeof config !== 'object') {
      await warn('pyrightconfig.json 无法解析，已保留原文件。');
      return;
    }
    // An inherited config may supply a higher-priority global stubPath; require
    // explicit integration rather than claiming isolation we cannot establish.
    if (config.extends !== undefined && previous === undefined) {
      await warn('pyrightconfig.json 使用 extends，请显式合并进程 executionEnvironments 和公共 stubPath；现有继承配置已保留。');
      return;
    }
    const sharedPath = portable(workspaceRoot, path.join(stubRoot, '_shared'));
    const userConfigPath = typeof config.stubPath === 'string' && config.stubPath !== sharedPath && config.stubPath !== previous?.stubPath
      ? config.stubPath : undefined;
    const customPath = userConfigPath ?? configuredStubPath;
    const expandedCustomPath = customPath?.replace('${workspaceFolder}', workspaceRoot);
    const customAbsolute = expandedCustomPath ? path.resolve(workspaceRoot, expandedCustomPath) : undefined;
    if (customAbsolute && (deps.exists(path.join(customAbsolute, 'KBEngine.pyi')) ||
        deps.exists(path.join(customAbsolute, 'KBEngine', '__init__.pyi')))) {
      await warn('用户全局 stubPath 中存在 KBEngine 桩，会覆盖进程选择；已保留配置，请将该桩移出全局 stubPath 后重新同步。');
      return;
    }
    const stubPath = customAbsolute ? portable(workspaceRoot, customAbsolute) : sharedPath;
    const old = Array.isArray(config.executionEnvironments) ? config.executionEnvironments : [];
    if (config.executionEnvironments !== undefined && !Array.isArray(config.executionEnvironments)) {
      await warn('executionEnvironments 不是数组，已保留原文件。');
      return;
    }
    const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
    const user = old.filter(env => !previous?.environments.some(managed => same(env, managed)));
    // Managed global extraPaths: the assets root leads (K-PYRIGHTCONFIG-002
    // user order: assets-first), then the shared stub root, the discovered
    // script roots, the stub root and the user's settings paths — entity
    // scripts import asset-side modules, so the asset tree must resolve
    // globally too. A root equal to the workspace itself normalizes to '.'
    // and is dropped.
    const normalize = (values: readonly unknown[]): string[] => values
      .filter((p): p is string => typeof p === 'string')
      .map(p => p.replace('${workspaceFolder}', workspaceRoot))
      .map(p => path.isAbsolute(p) ? portable(workspaceRoot, p) : p)
      .filter(p => p !== '.');
    // Discovered shared script packages (2026-12-25 user ruling) enter the
    // GLOBAL managed extraPaths too: the engine puts these directories on
    // sys.path, so bare-name imports from common/utils-style dirs are legal
    // runtime imports from any script, loose or role-owned. The scripts root
    // alone only resolves package-qualified imports (`import utils.x`), never
    // the engine's bare style.
    const discoveredSharedDirs = scriptsRoots.flatMap(scriptsRoot =>
      discoverSharedScriptPackages(scriptsRoot, deps.exists, deps.listDir)
        .map(name => path.join(scriptsRoot, name)));
    const rawManaged = normalize([
      path.join(stubRoot, 'shared'), ...scriptsRoots, ...discoveredSharedDirs, stubRoot,
      ...userExtraPaths,
      ...(assetsRoot ? [assetsRoot] : [])
    ]);
    // Promote only entries that are actually in the managed set (the assets
    // root and its scripts tree); an undiscovered <assetsRoot>/scripts root
    // is never fabricated here.
    const assetsLead = assetsRoot
      ? new Set(normalize([assetsRoot, path.join(assetsRoot, 'scripts')]))
      : new Set<string>();
    const managedExtraPaths = [...new Set([
      ...rawManaged.filter(p => assetsLead.has(p)),
      ...rawManaged.filter(p => !assetsLead.has(p))
    ])];
    const managedKeys = new Set(managedExtraPaths);
    // Only entries the user added on top of the managed set flow into the
    // per-role environments (per-environment extraPaths replace the global
    // list, so user-owned entries must stay visible inside each role);
    // roots we manage ourselves would break role isolation if replicated.
    const userOwnedExtraPaths = Array.isArray(config.extraPaths) && !same(config.extraPaths, previous?.extraPaths);
    const rawExtraPaths = Array.isArray(config.extraPaths) ? config.extraPaths : [];
    const configPaths = userOwnedExtraPaths
      ? rawExtraPaths.filter((p): p is string =>
        typeof p === 'string' && !managedKeys.has(normalize([p])[0]))
      : [];
    const desired = buildProcessEnvironments(workspaceRoot, scriptsRoots, stubRoot, deps.exists,
      [...configPaths, ...userExtraPaths], assetsRoot, deps.listDir);
    const conflict = desired.find(env => user.some(item => {
      if (!item || typeof item !== 'object' || typeof item.root !== 'string') { return false; }
      return path.resolve(workspaceRoot, item.root) === path.resolve(workspaceRoot, env.root);
    }));
    if (conflict) {
      await warn(`${conflict.root} 已有用户执行环境，已保留；请将对应进程桩路径放入该环境的 extraPaths 首位。`);
      return;
    }
    // Specific managed roles precede user catch-all environments. Common code
    // keeps the user's global extraPaths (config overrides VS Code settings).
    const environments = [...desired, ...user].sort((a, b) => {
      const depth = (item: unknown): number => item && typeof item === 'object' && 'root' in item && typeof item.root === 'string'
        ? path.resolve(workspaceRoot, item.root).replace(/\\/g, '/').split('/').length : 0;
      return depth(b) - depth(a);
    });
    // Do not reserialize user-owned arrays merely because a sync ran. In
    // particular compact JSONC stays byte-identical when its values are already
    // aligned; otherwise an unchanged config can keep triggering file events.
    const edits: Array<[string, unknown]> = [];
    if (!same(config.executionEnvironments, environments)) {
      edits.push(['executionEnvironments', environments]);
    }
    if (userConfigPath === undefined && config.stubPath !== stubPath) { edits.push(['stubPath', stubPath]); }
    // Missing pythonVersion is initialized from the real engine, with 3.7.3 as
    // the last-resort default. An edited value (including null) stays user-owned;
    // a value exactly equal to our last managed baseline may follow the engine.
    const configuredPythonVersion = config.pythonVersion;
    const managedPythonVersion = typeof previous?.pythonVersion === 'string'
      ? previous.pythonVersion : undefined;
    const pythonVersionIsManaged = configuredPythonVersion === undefined ||
      (managedPythonVersion !== undefined && configuredPythonVersion === managedPythonVersion);
    let desiredPythonVersion: string | undefined;
    if (pythonVersionIsManaged) {
      let resolvedVersion: string | null | undefined;
      const suppliedVersion = normalizeVersionText(options.pythonVersion ?? '');
      if (suppliedVersion === null) {
        try {
          resolvedVersion = options.resolvePythonVersion?.();
        } catch {
          // Acquisition failure must not prevent a complete, usable config with
          // the documented default. The production resolver itself also carries
          // provenance when a caller wants to display it.
          resolvedVersion = null;
        }
      }
      desiredPythonVersion = suppliedVersion ?? normalizeVersionText(resolvedVersion ?? '') ?? DEFAULT_PYRIGHT_PYTHON_VERSION;
      edits.push(['pythonVersion', desiredPythonVersion]);
    }
    // User settings entries may repeat managed roots in ${workspaceFolder}
    // form; dedupe the same way the per-environment lists do so regen never
    // appends a second copy of scripts/stubs entries. A user-edited list is
    // appended to, never replaced: its entries stay verbatim and only gain
    // managed roots it does not have yet.
    const existingExtraPaths = Array.isArray(config.extraPaths)
      ? config.extraPaths.filter((p): p is string => typeof p === 'string') : [];
    const existingKeys = new Set(normalize(existingExtraPaths));
    const extraPaths = userOwnedExtraPaths
      ? [...existingExtraPaths, ...managedExtraPaths.filter(p => !existingKeys.has(p))]
      : managedExtraPaths;
    if (!same(config.extraPaths, extraPaths)) { edits.push(['extraPaths', extraPaths]); }
    if (config.reportMissingModuleSource === undefined) { edits.push(['reportMissingModuleSource', false]); }
    for (const [name, value] of edits) {
      source = applyEdits(source, modify(source, [name], value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
    }
    deps.mkdir(path.join(stubRoot, '_shared'));
    const current = deps.exists(target) ? deps.readFile(target) : null;
    if (current !== source) {
      deps.writeFile(target, source);
      if (manual) {
        // The takeover path is loud: name the top-level keys that changed.
        const before = (current ? parse(current, [], { allowTrailingComma: true }) : {}) as Record<string, unknown> | null;
        const after = parse(source, [], { allowTrailingComma: true }) as Record<string, unknown> | null;
        const beforeKeys = before ?? {};
        const afterKeys = after ?? {};
        const names = [...new Set([...Object.keys(beforeKeys), ...Object.keys(afterKeys)])];
        const changed = names.filter(name => !same(beforeKeys[name], afterKeys[name]));
        await vscode.window.showInformationMessage(
          `pyrightconfig.json 已按 KBEngine 进程配置重写;变更键: ${changed.length > 0 ? changed.join(', ') : '(无)'};已有 pythonVersion 保留,缺失值按引擎版本生成(默认 ${DEFAULT_PYRIGHT_PYTHON_VERSION})`
        );
      }
    }
    const nextManagedConfig: ManagedProcessConfig = { environments: desired,
      stubPath: userConfigPath === undefined ? stubPath : previous?.stubPath ?? '',
      // A user-owned list keeps the ownership memory behind so the user-edited
      // detection above keeps seeing their entries on every resync.
      extraPaths: userOwnedExtraPaths ? previous?.extraPaths : extraPaths,
      // Keep the last generated baseline, not an edited user value. This lets
      // future engine changes update extension-owned versions while protecting
      // explicit versions (including null) on every subsequent sync.
      pythonVersion: desiredPythonVersion ?? previous?.pythonVersion };
    if (!same(previous, nextManagedConfig)) {
      await context.workspaceState?.update(key, nextManagedConfig);
    }
  } catch (error) {
    await warn(`写入失败: ${String(error)}`);
  }
}
