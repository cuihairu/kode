/**
 * KODE-CFG-TYPEDDICT disk-write / wiring face: materialize the named TypedDicts
 * collected from config-directory dict literals (collectConfigTypedDicts +
 * renderConfigTypedDictPyi, src/backend/configTypedDict.ts) into a single
 * generated `.pyi` under the kode-managed stub directory, so Pylance / pyright /
 * pyrefly can resolve `GAME_ITEMS[1]["itemId"]` to `int` instead of `Any`.
 *
 * This is the lane that was blocked by the PYLANCE-CRASH-001 forensics gate.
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
 */
import * as vscode from 'vscode';
import { collectConfigTypedDicts, renderConfigTypedDictPyi, type ConfigTypedDict } from './backend/configTypedDict';
import type { ConfigSourceInput, ConfigDataSettings } from './configDataMutation';
import {
  fileSystemStubExportDeps,
  readManagedDirSetting,
  readStubDirSetting,
  resolveManagedDirName,
  resolveStubDir,
  type StubExportDeps
} from './pythonStubExport';

/** Generated artifact name under the stub dir (a single merged module, one per workspace). */
export const CONFIG_TYPEDICT_STUB_FILE_NAME = 'config_gen_types.pyi';

function joinPath(...segments: string[]): string {
  return segments.join('/').replace(/\\/g, '/');
}

/** Landing path under the resolved stub dir (kode-managed default: .kbengine/stubs). */
export function configTypedDictStubFilePath(
  resolvedDir: string
): string {
  return joinPath(resolvedDir, CONFIG_TYPEDICT_STUB_FILE_NAME);
}

export interface ConfigTypedDictStubPlan {
  /** Full module text ready to write; null when no TypedDict is emittable (no file). */
  content: string | null;
  typedDicts: ConfigTypedDict[];
}

/**
 * Build the `.pyi` module text for the config dict literals collected from the
 * given sources (pure: no IO). Returns null content when nothing is emittable.
 */
export function buildConfigTypedDictStubContent(
  sources: readonly ConfigSourceInput[],
  settings: ConfigDataSettings
): ConfigTypedDictStubPlan {
  const typedDicts = collectConfigTypedDicts(sources, settings);
  if (typedDicts.length === 0) {
    return { content: null, typedDicts: [] };
  }
  return { content: renderConfigTypedDictPyi(typedDicts), typedDicts };
}

/**
 * Per workspace, write the config-dict TypedDict module into the stub dir
 * (same discipline as exportPythonTypeStubs / exportKbeStubs): shares the
 * `kbengine.python.stubExport` master gate; a user-owned dir never overwrites an
 * existing same-name file; the managed default dir rewrites only on content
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
    const plan = buildConfigTypedDictStubContent(sources, settings);
    if (plan.content === null) {
      continue;
    }
    const resolved = resolveStubDir(folder.uri.fsPath, {
      setting: readStubDirSetting(),
      managedDir: resolveManagedDirName(readManagedDirSetting()).name,
      folders: [{ fsPath: folder.uri.fsPath, name: folder.name }],
      filePath: vscode.window.activeTextEditor?.document.fileName
    });
    const target = configTypedDictStubFilePath(resolved.dir);
    // user-owned dir: existing same-name file is a user asset, never touched
    if (resolved.userOwned && deps.exists(target)) {
      continue;
    }
    let unchanged = false;
    try {
      unchanged = deps.exists(target) && deps.readFile(target) === plan.content;
    } catch {
      unchanged = false;
    }
    if (unchanged) {
      continue;
    }
    try {
      deps.mkdir(resolved.dir);
      deps.writeFile(target, plan.content);
      written.push(folder.name);
    } catch {
      // unwritable dir: skip this folder, do not block the rest
    }
  }
  if (written.length > 0 && !options.silent) {
    await vscode.window.showInformationMessage(
      `已为 ${written.join('、')} 导出配置 TypedDict 桩 ${CONFIG_TYPEDICT_STUB_FILE_NAME}(供 Pylance/pyright 解析 GAME_* 配置字段类型)`
    );
  }
  return written;
}
