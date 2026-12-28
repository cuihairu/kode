/**
 * KODE-CFG-TYPEDDICT disk-write / wiring face: materialize the named TypedDicts
 * collected from config-directory dict literals (collectConfigTypedDicts +
 * the renderers, src/backend/configTypedDict.ts) as per-source **shadow stubs**
 * — landed in the managed pyright stub root mirrored by module path
 * (CFG-SHADOW-PYI-STUBPATH, 2026-12-25 user ruling) — so Pylance / pyright /
 * pyrefly resolve `from config.GameTables import GAME_ITEMS`
 * → `dict[int, Item]` → `GAME_ITEMS[1]["itemId"]` to `int` instead of `Any`.
 *
 * Why a stub-path shadow (and not the old sibling in the config dir):
 *  - user experience: sibling `.pyi` files polluted search, go-to-definition
 *    and the file tree inside the user's config directory;
 *  - the red line (docs/red-lines.md): the sibling shadow text kept the
 *    source's comments/functions/classes byte-identical — a copy of the user's
 *    code. The renderer is now a pure interface projection
 *    (renderConfigShadowPyi) and only signatures land in the managed dir.
 * Resolution path (pyright 1.1.414 verified): pyrightconfig global
 * `stubPath` (`<stubDir>/_shared`, maintained by the process-configuration
 * lane) resolves the mirrored module path — `from data.config.shop import
 * GAME_ITEMS` reads `_shared/data/config/shop.pyi` → `dict[str, Item]`;
 * priority stubPath → extraPaths → sibling (extraPaths `.pyi` are NOT stubs,
 * verified). A stub-root copy covers the settings-only (non-process) channel
 * whose `python.analysis.stubPath` is the stub root itself. The legacy
 * sibling landing is NOT swept (2026-12-25 user ruling): kode never deletes
 * anything inside the user's config directory — a signed sibling from an
 * older build is left exactly where it is; removing it is the user's call.
 *
 * Scope discipline: only config-directory sources (settings.configDirGlobs,
 * the same contract as collectConfigTypedDicts) receive shadow stubs — a
 * non-config source that happens to contain a dict literal is never shadowed,
 * its interface stays exactly what the `.py` says.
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
import { isGeneratedConfigShadow, signedShadow } from './backend/configShadowOwnership';
import { solveConfigFlow, type ConfigFlowSnapshot } from './backend/configFlow';
import { indexLog } from './backend/indexLog';
import { applyConfigShadowAnnotations } from './backend/configFunctionStubs';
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
import { confineAbsolutePath, isSafeRelativePath } from './backend/pathConfine';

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

function joinPath(...segments: string[]): string {
  return segments.join('/').replace(/\\/g, '/');
}

/**
 * Confined join (audit 2026-12-27, out-of-bounds write): `<root>/<segments...>` as an
 * absolute path, only when every segment is a safe relative path and the
 * result stays inside `root`. null = skip the disk operation.
 */
function joinPathConfined(root: string, ...segments: string[]): string | null {
  if (segments.some(segment => !isSafeRelativePath(segment))) {
    return null;
  }
  const joined = joinPath(root, ...segments);
  // Confine as a CHECK, but return the joined string: this module's established contract is
  // forward-slash normalized paths (joinPath), and confineAbsolutePath would re-resolve to the
  // platform separator (backslashes on Windows) and silently change every emitted path.
  return confineAbsolutePath(root, joined) === null ? null : joined;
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
 * their types from the managed per-module shadow stubs (see file header).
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

const flowStates = new Map<string, ConfigFlowSnapshot>();
const generation = new Map<string, symbol>();
const lastWarning = new Map<string, string>();

/** Export only managed projections and their merged summary after convergence. */
export async function exportConfigTypedDictStubs(
  deps: StubExportDeps = fileSystemStubExportDeps,
  options: {
    silent?: boolean;
    sources?: (workspaceRoot: string) => readonly ConfigSourceInput[];
    settings?: ConfigDataSettings;
    cancelled?: () => boolean;
    onFlow?: (snapshot: ConfigFlowSnapshot) => void;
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
  const activeRoots = new Set(folders.map(folder => folder.uri.fsPath));
  for (const root of generation.keys()) {
    if (!activeRoots.has(root)) {
      generation.delete(root);
      flowStates.delete(root);
      lastWarning.delete(root);
    }
  }
  const written: string[] = [];
  for (const folder of folders) {
    const root = folder.uri.fsPath;
    const version = Symbol();
    generation.set(root, version);
    const cancelled = () => version !== generation.get(root) || Boolean(options.cancelled?.());
    const sources = options.sources ? options.sources(folder.uri.fsPath) : [];
    if (sources.length === 0) {
      flowStates.delete(root);
      lastWarning.delete(root);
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
    // Audit 2026-12-27 (out-of-bounds write): an escaping stub root aborts this folder —
    // zero writes anywhere, and the folder is not reported as written.
    if (resolved.escapesWorkspace === true) {
      continue;
    }
    // The confine anchor is the resolved stub dir itself: a user-configured absolute directory is
    // legitimate (see resolveStubDir), so what must hold is "nothing lands outside that directory".
    // Anchor on the resolved stub dir verbatim (resolveStubDir already rejected `..`); re-resolving it
    // through path would rewrite this module's forward-slash contract into platform separators.
    const confinedDir = resolved.dir;
    if (confinedDir === '') {
      continue;
    }
    // CFG-SHADOW-PYI-STUBPATH (2026-12-25 user ruling): shadow stubs land in
    // the managed stub root mirrored by module path — `_shared/` copy (the
    // pyrightconfig global stubPath / process-mode settings.json stubPath the
    // process-configuration lane maintains) plus a stub-root copy for the
    // settings-only (non-process) channel. NEVER beside the source anymore:
    // the user's config dir stays clean, and the shadow text is a pure
    // interface projection (RED-LINE-NO-USER-CODE-MIRROR) — only signatures
    // travel into the managed dir.
    const sharedDir = joinPathConfined(confinedDir, '_shared');
    if (sharedDir === null) {
      continue;
    }
    const shadowTargets = buildConfigShadowStubTargets(sources, settings, plan.typedDicts);
    // CFG-SHADOW-PYI-STUBPATH two-phase annotation: derive from the SOURCE
    // text (write sites live in the bodies), apply to the pure projection.
    const sourceTextByModule = new Map(sources.map(source => [source.file, source.text]));
    const inputs = new Map<string, string>();
    for (const target of shadowTargets) {
      const file = target.stubFile.slice(0, -1);
      const source = sourceTextByModule.get(file);
      if (source !== undefined) { inputs.set(file, source); }
    }
    let snapshot: ConfigFlowSnapshot;
    try {
      snapshot = await solveConfigFlow(root, inputs, plan.typedDicts, flowStates.get(root), { cancelled });
    } catch (err) {
      if (cancelled()) { continue; }
      const reason = err instanceof Error && err.message.startsWith('config-flow ')
        ? err.message : 'config-flow failed';
      if (lastWarning.get(root) !== reason) { indexLog('discovery', 'Config inference incomplete ' + reason); }
      lastWarning.set(root, reason);
      throw err;
    }
    if (cancelled()) { continue; }
    flowStates.set(root, snapshot);
    options.onFlow?.(snapshot);
    const annotationsByModule = snapshot.annotations;
    const warning = snapshot.issues.slice(0, 12).join(', ');
    if (warning && lastWarning.get(root) !== warning) {
      indexLog('discovery', 'Config caches unresolved (' + snapshot.issues.length + ') ' + warning);
    }
    lastWarning.set(root, warning);
    let folderTouched = false;
    // a user-owned stub dir is the user's territory: no shadow lands there
    // (same ruling as the merged summary below)
    for (const target of resolved.userOwned ? [] : shadowTargets) {
      if (!/\.pyi$/.test(target.moduleRelative)
        || /(^[\\/]|:|(?:^|[\\/])\.\.(?:[\\/]|$))/.test(target.moduleRelative)) {
        continue;
      }
      const modulePath = target.stubFile.slice(0, -1);
      const annotations = annotationsByModule.get(modulePath)
        ?? { signatures: new Map(), bindings: [], classes: [], imports: [] };
      const body = applyConfigShadowAnnotations(target.content, annotations);
      const signed = signedShadow(body);
      // NO legacy sibling sweep here (2026-12-25 user ruling): the user's
      // config directory is user territory. A kode-signed sibling from an
      // older build stays on disk — detection can never be certain enough
      // to justify deleting a file the user may have written. kode only
      // ever writes into its own managed dirs.
      // Audit 2026-12-27: the shadow path is joined onto the stub root. The
      // regex above already rejects `..`/absolute/drive forms; the confined join
      // is the second gate (defense in depth — a rejected target is skipped,
      // never written).
      const sharedTarget = joinPathConfined(sharedDir, target.moduleRelative);
      if (sharedTarget !== null && writeIfChanged(deps, sharedTarget, signed, false)) {
        folderTouched = true;
      }
      const stubRootTarget = joinPathConfined(confinedDir, target.moduleRelative);
      if (stubRootTarget !== null && writeIfChanged(deps, stubRootTarget, signed, false)) {
        folderTouched = true;
      }
    }
    const mergedTarget = joinPathConfined(confinedDir, CONFIG_TYPEDICT_STUB_FILE_NAME);
    // user-owned dir: existing same-name file is a user asset, never touched
    if (plan.content && !resolved.userOwned && mergedTarget !== null && writeIfChanged(deps, mergedTarget, plan.content, false)) {
      folderTouched = true;
    }
    if (folderTouched) {
      written.push(folder.name);
    }
  }
  if (written.length > 0 && !options.silent) {
    await vscode.window.showInformationMessage(
      `已为 ${written.join('、')} 导出配置 TypedDict 影子桩(托管目录 .pyi,供 Pylance/pyright 解析 GAME_* 配置字段类型;汇总见 ${CONFIG_TYPEDICT_STUB_FILE_NAME})`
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
        if (!isGeneratedConfigShadow(previous)) {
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
