/**
 * KODE-CFG-TYPEDDICT disk-write / wiring face: materialize the named TypedDicts
 * collected from config-directory dict literals (collectConfigTypedDicts +
 * the renderers, src/backend/configTypedDict.ts) as per-source **shadow stubs**
 * — a sibling `<name>.pyi` next to each config-directory source `.py` — so
 * Pylance / pyright / pyrefly resolve `from config.GameTables import GAME_ITEMS`
 * → `dict[int, Item]` → `GAME_ITEMS[1]["itemId"]` to `int` instead of `Any`.
 *
 * Why a sibling shadow stub (and not the old single merged module): a sibling
 * `.pyi` replaces the module's *interface*, which is the identity the import
 * resolves; a standalone module under the stub dir (`config_gen_types.pyi`) is
 * a different module that no `from … import …` of the source ever reads —
 * verified under pyright 1.1.414: merged-module shape → `dict[str, Unknown]`,
 * sibling shape → `dict[int, Item]`.
 *
 * Scope discipline: only config-directory sources (settings.configDirGlobs,
 * the same contract as collectConfigTypedDicts) receive shadow stubs — a
 * non-config source that happens to contain a dict literal is never shadowed,
 * its interface stays exactly what the `.py` says. The stub replaces the whole
 * source interface, so it is the source text with exactly two in-place
 * transforms (both pyright-verified): import statements gain `as` re-exports
 * (a bare `from x import y` inside a `.pyi` is NOT re-exported, and a bare
 * `import x` does not re-export either), and a collected binding's literal is
 * replaced by its declared type (`GAME_ITEMS: dict[int, Item]`,
 * `GAME_GLOBAL: Global`) — plus an appended section carrying the `TypedDict`
 * import and the collected classes. Functions, classes, comments and every
 * other statement stay byte-identical (maskPythonNonCode keeps the raw slice
 * aligned), so no runtime-facing interface is lost.
 *
 * This lane was previously blocked by the PYLANCE-CRASH-001 forensics gate.
 * Ruling (2026-12-08): the crash root cause was on the Pylance side (its own
 * file-watcher → index-cache invalidation recursion overflowing), already fixed
 * by Pylance — kode's disk writes are exonerated, so this write surface opens.
 *
 * Write discipline (identical to exportPythonTypeStubs):
 * - user-owned stub dirs never overwrite an existing file (user assets);
 * - kode-managed dirs rewrite only on content drift (identical content → zero
 *   write, so the write never re-triggers a watcher that would re-invalidate);
 * - the generated `.pyi` is NOT watched by the config-data file watcher
 *   (only `.py` sources are watched), so writing our own artifact cannot
 *   self-sustain a write / watch / invalidate / rewrite loop.
 * - a `.py` deleted from disk is not deleted from disk here (this lane never
 *   deletes its own artifacts, same as the other stub lanes) — the orphan
 *   shadow `.pyi` is inert: nothing imports a module that no longer exists.
 */
import { createHash } from 'crypto';
import { annotateConfigFunctions } from './backend/configFunctionStubs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  collectShadowPyiSources,
  collectConfigTypedDicts,
  renderConfigTypedDictPyi,
  fileToImportModule,
  type ConfigShadowPyiPlan,
  type ConfigTypedDict
} from './backend/configTypedDict';
import type { ConfigSourceInput, ConfigDataSettings } from './configDataMutation';
import { readConfigGetChainSchemas } from './exportConfigGetChainStubs';
import { parseConfigGetChainDeclarations } from './backend/configGetChainStubs';
import {
  applyMergedConfigSchemas,
  configTypedDictSchema,
  declaredConfigSchema,
  mergeConfigSchemas
} from './backend/configSchema';
import {
  fileSystemStubExportDeps,
  readManagedDirSetting,
  readStubDirSetting,
  resolveManagedDirName,
  resolveStubDir,
  type StubExportDeps
} from './pythonStubExport';

/** Merged-module artifact name under the stub dir (summary face, one per workspace). */
export const CONFIG_TYPEDICT_STUB_FILE_NAME = 'config_gen_types.pyi';

// Scan paths are relative to the first workspace. Rebase each source only
// into its closest containing workspace (including nested workspace folders).
export function partitionConfigSources(root: string, sources: readonly ConfigSourceInput[], folders: string[]) {
  const groups = new Map<string, ConfigSourceInput[]>();
  const ordered = [...folders].sort((a, b) => path.resolve(b).length - path.resolve(a).length);
  for (const source of sources) {
    const absolute = path.resolve(root, source.file);
    for (const folder of ordered) {
      const file = path.relative(folder, absolute).replace(/\\/g, '/');
      if (!file || file === '..' || file.startsWith('../') || path.isAbsolute(file)) {
        continue;
      }
      const group = groups.get(folder) ?? [];
      group.push({ ...source, file });
      groups.set(folder, group);
      break;
    }
  }
  return (folder: string) => groups.get(folder) ?? [];
}

function signedShadow(body: string): string {
  const hash = createHash('sha256').update(body).digest('hex');
  return body + '# kode-config-sha256: ' + hash + '\n';
}

function joinPath(...segments: string[]): string {
  return segments.join('/').replace(/\\/g, '/');
}

/** Landing path under the resolved stub dir (kode-managed default: .kbengine/stubs). */
export function configTypedDictStubFilePath(resolvedDir: string): string {
  return joinPath(resolvedDir, CONFIG_TYPEDICT_STUB_FILE_NAME);
}

/**
 * One planned shadow stub for a config-directory source: target path on disk
 * plus the `.pyi` text. Pure: no IO; the assembly layer decides landing +
 * write discipline.
 */
export type ConfigShadowStubTarget = ConfigShadowPyiPlan;

/**
 * Build the per-source shadow-stub plans for the given sources (pure: no IO).
 * One plan per config-directory source that yielded TypedDicts; sources with no
 * emittable binding get no plan (no file). A root `__main__.py` source is
 * skipped — nothing can `from __main__ import …` from another file, so a
 * re-export line there could only name a module that does not exist.
 */
export function buildConfigShadowStubTargets(
  sources: readonly ConfigSourceInput[],
  settings: ConfigDataSettings,
  records?: readonly ConfigTypedDict[]
): ConfigShadowStubTarget[] {
  return collectShadowPyiSources(sources, settings, records).filter(
    target => fileToImportModule(target.stubFile) !== '__main__'
  );
}

export interface ConfigTypedDictStubPlan {
  /** Merged summary module text under the stub dir; null when nothing is emittable. */
  content: string | null;
  typedDicts: ConfigTypedDict[];
}

/**
 * Build the merged summary `.pyi` module text for the config dict literals
 * collected from the given sources (pure: no IO). Returns null content when
 * nothing is emittable. The merged face is a summary only — consumers get
 * their types from the per-source sibling shadow stubs (see file header).
 */
export function buildConfigTypedDictStubContent(
  sources: readonly ConfigSourceInput[],
  settings: ConfigDataSettings,
  declarations: Parameters<typeof declaredConfigSchema>[0] = []
): ConfigTypedDictStubPlan {
  const literalTypedDicts = collectConfigTypedDicts(sources, settings);
  const schemas = mergeConfigSchemas(configTypedDictSchema(literalTypedDicts), declaredConfigSchema(declarations));
  const typedDicts = applyMergedConfigSchemas(literalTypedDicts, schemas);
  if (typedDicts.length === 0) {
    return { content: null, typedDicts: [] };
  }
  return { content: renderConfigTypedDictPyi(typedDicts), typedDicts };
}

/**
 * Per workspace, write the config-dict TypedDict face to disk:
 * - one shadow `<name>.pyi` next to each config-directory source with
 *   emittable bindings (the consumable face — same directory as the source,
 *   preferred by Pylance/pyright over the `.py`);
 * - one merged summary `config_gen_types.pyi` under the resolved stub dir.
 * Same discipline as exportPythonTypeStubs / exportKbeStubs: shares the
 * `kbengine.python.stubExport` master gate; a user-owned dir never overwrites
 * an existing same-name file; kode-managed paths rewrite only on content
 * drift (zero write on identical content). No TypedDict → no file written.
 * Returns the folder names that actually received a write.
 */
export async function exportConfigTypedDictStubs(
  deps: StubExportDeps = fileSystemStubExportDeps,
  options: {
    silent?: boolean;
    sources?: (workspaceRoot: string) => readonly ConfigSourceInput[];
    settings?: ConfigDataSettings;
  } = {}
): Promise<string[]> {
  const enabled = vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('python.stubExport', true);
  if (!enabled) {
    if (!options.silent) {
      await vscode.window.showInformationMessage(
        'KBEngine 配置 TypedDict 桩导出已关闭(kbengine.python.stubExport)'
      );
    }
    return [];
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    return [];
  }
  const written: string[] = [];
  for (const folder of folders) {
    const sources = options.sources ? options.sources(folder.uri.fsPath) : [];
    if (sources.length === 0) {
      continue;
    }
    // Settings default mirrors CONFIG_DATA_SETTINGS_DEFAULT; callers that have a
    // live settings object (the diagnostics wiring) pass it in so toggles/paths
    // stay consistent with the mutation/scan face.
    const settings = options.settings ?? {
      enabled: true,
      configDirGlobs: ['scripts/config/**', 'scripts/data/config/**', 'scripts/data/**'],
      configClassPatterns: ['*Config', '*Data'],
      reloadFunctionPatterns: ['reload*', 'hotUpdate*'],
      mutationExclude: []
    };
    const declarations = parseConfigGetChainDeclarations(readConfigGetChainSchemas());
    const plan = buildConfigTypedDictStubContent(sources, settings, declarations);
    const resolved = resolveStubDir(folder.uri.fsPath, {
      setting: readStubDirSetting(),
      managedDir: resolveManagedDirName(readManagedDirSetting()).name,
      folders: [{ fsPath: folder.uri.fsPath, name: folder.name }],
      filePath: vscode.window.activeTextEditor?.document.fileName
    });
    // Shadow stubs land beside their sources (config dir), NOT in the stub dir:
    // the stub dir is kode/user-owned, the config dir is the user's project —
    // its ownership decides each source-file target's overwrite rules.
    // A sibling .pyi is the import surface. Use the same schema overrides
    // as the summary and avoid parsing every table a second time.
    const shadowTargets = buildConfigShadowStubTargets(sources, settings, plan.typedDicts);
    let folderTouched = false;
    for (const target of shadowTargets) {
      const targetPath = joinPath(folder.uri.fsPath, target.stubFile);
      if (!/\.pyi$/.test(target.stubFile) || /(^[\\/]|:|(?:^|[\\/])\.\.(?:[\\/]|$))/.test(target.stubFile)) {
        continue;
      }
      const body = await annotateConfigFunctions(target.stubFile.slice(0, -1), target.content, plan.typedDicts);
      if (writeIfChanged(deps, targetPath, signedShadow(body), true)) {
        folderTouched = true;
      }
    }
    const mergedTarget = configTypedDictStubFilePath(resolved.dir);
    // user-owned dir: existing same-name file is a user asset, never touched
    if (plan.content && !resolved.userOwned && writeIfChanged(deps, mergedTarget, plan.content, false)) {
      folderTouched = true;
    }
    if (folderTouched) {
      written.push(folder.name);
    }
  }
  if (written.length > 0 && !options.silent) {
    await vscode.window.showInformationMessage(
      `已为 ${written.join('、')} 导出配置 TypedDict 影子桩(同目录 .pyi,供 Pylance/pyright 解析 GAME_* 配置字段类型;汇总见 ${CONFIG_TYPEDICT_STUB_FILE_NAME})`
    );
  }
  return written;
}

// Only refresh an existing sibling when its entire generated body still
// matches the saved checksum. Unmarked, edited and unreadable siblings stay put.
function writeIfChanged(
  deps: StubExportDeps,
  targetPath: string,
  content: string,
  userOwned: boolean
): boolean {
  try {
    if (deps.exists(targetPath)) {
      const previous = deps.readFile(targetPath);
      if (previous === content) {
        return false;
      }
      if (userOwned) {
        const marker = previous.lastIndexOf('\n# kode-config-sha256: ');
        if (marker < 0 || signedShadow(previous.slice(0, marker + 1)) !== previous) {
          return false;
        }
      }
    }
  } catch {
    if (userOwned) {
      return false;
    }
  }
  try {
    deps.mkdir(targetPath.slice(0, targetPath.lastIndexOf('/')));
    deps.writeFile(targetPath, content);
    return true;
  } catch {
    // unwritable path: skip this artifact, do not block the rest
    return false;
  }
}
