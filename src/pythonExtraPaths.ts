/**
 * Python ecosystem extraPaths wiring (feature gap inventory G1, docs/reference-feature-gap.md,
 * modeled on KBEngine Nex X's approach but implemented in-house):
 * VS Code's Python extension (Pylance) resolves `import KBEngine` / `import common.*` via
 * `python.analysis.extraPaths`; this repo can already discover scripts roots by the same rule
 * (the three prefixes of entityMapping.getPythonScriptRoots, plus the first-level `*_assets`
 * directories agreed in batch 129); only writing the existing roots into workspace config remains.
 * The inventory G2 stub directory (`.kbengine/stubs`, exported by pythonStubExport) is in the managed segment too:
 * joined only when the setting is on and KBEngine.pyi is on disk, sorted after the discovered roots.
 *
 * Writes go through the resource-scoped `getConfiguration('python', folder).update(...)` (this repo's
 * @types/vscode has no updateWorkspaceConfiguration yet); only its own segment is managed —
 * the set written last time is remembered in workspaceState and removed first on the next sync, so
 * user hand-filled paths are never disturbed.
 *
 * CFG-02: generated entries always use the `${workspaceFolder}/...` variable form (survives machine/drive changes);
 * existing absolute paths prefixed by the workspace migrate automatically on the next sync, and unmigratable
 * absolute paths are reported by the configuration contract diagnostic extraPathsAbsolute; CFG-03: the same sync writes
 * `python.analysis.stubPath` explicitly (resolution order measured on a real machine: stubPath → extraPaths → same-directory
 * .pyi; the importer directory does not participate in absolute imports, RUST-170); a user-set stubPath is
 * never overwritten; CFG-04: the same sync merges at key level
 * `python.analysis.diagnosticSeverityOverrides` adding reportMissingModuleSource
 * =none — KBEngine is a C++ embedded registered module (PyImport_AddModule) with no matching .py source
 * ever on disk, so once the .pyi lands Pylance's "declaration found, source not resolvable" is normal embedded-module noise; user-set overrides are never overwritten and other keys stay as-is.
 * The same KBEngine sync writes `python.analysis.diagnosticMode = openFilesOnly` when no explicit
 * user, workspace, workspace-folder, or language-specific choice exists. Inspecting the setting layers
 * keeps Pylance's own default from masquerading as a user choice and preserves an explicit `workspace` mode.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  PYTHON_STUB_EXPORT_ENABLED_DEFAULT,
  kbeStubFilePath,
  kbeStubPackageInitPath,
  readManagedDirSetting,
  resolveManagedDirName,
  readStubDirSetting,
  resolveStubDir
} from './pythonStubExport';
import { processStubRoot } from './backend/pythonProcess';
import {
  resolvePyrightPythonVersion,
  syncProcessPythonConfiguration,
  processConfigFs,
  type ProcessConfigDeps
} from './pythonProcessConfig';
import { workspacePythonTargetDeps } from './backend/pythonTarget';
import { detectKbEngineWorkspace } from './workspaceGate';
import { typeStubArtifactExists } from './pythonTypeStubs';
import { resolveAssetsRootForWorkspace } from './scanRoots';
import {
  enforceRoleIsolation,
  findCrossRoleModuleCollisions,
  resolveRoleAnalysisRoots
} from './backend/pythonRoleRoots';

export const PYTHON_EXTRA_PATHS_SETTING = 'python.analysis.extraPaths';
export const PYTHON_EXTRA_PATHS_MANAGED_KEY = 'kbengine.python.extraPaths.managed';
/** Sync switch (kbengine.python.extraPathsSync, default on) */
export const PYTHON_EXTRA_PATHS_SYNC_ENABLED_DEFAULT = true;
/** CFG-03: the explicit stubPath key and the "written by this extension" memory key (user-set values are never overwritten) */
export const PYTHON_STUB_PATH_SETTING = 'python.analysis.stubPath';
export const PYTHON_STUB_PATH_MANAGED_KEY = 'kbengine.python.stubPath.managed';
/** CFG-04: the merge key holding the embedded-module normal noise (reportMissingModuleSource) */
export const PYTHON_DIAG_SEVERITY_OVERRIDES_SETTING =
  'python.analysis.diagnosticSeverityOverrides';
export const PYTHON_DIAGNOSTIC_MODE_SETTING = 'python.analysis.diagnosticMode';
export const PYTHON_DIAGNOSTIC_MODE_DEFAULT = 'openFilesOnly';
/** VS Code workspace variable prefix (CFG-02: generated output is always the variable form, workspace-portable) */
export const WORKSPACE_FOLDER_VAR = '${workspaceFolder}';

export interface PythonDiagnosticModeInspection {
  defaultValue?: unknown;
  globalValue?: unknown;
  workspaceValue?: unknown;
  workspaceFolderValue?: unknown;
  defaultLanguageValue?: unknown;
  globalLanguageValue?: unknown;
  workspaceLanguageValue?: unknown;
  workspaceFolderLanguageValue?: unknown;
}

/**
 * Only explicit setting layers count as a choice. VS Code also reports Pylance's
 * package default (including language-specific defaults) through inspect(); those
 * are deliberately excluded so an untouched KBEngine workspace gets the explicit
 * openFilesOnly workspace-folder default requested by this extension.
 */
export function hasExplicitPythonDiagnosticMode(
  inspection: PythonDiagnosticModeInspection | undefined
): boolean {
  if (!inspection) {
    return false;
  }
  return [
    inspection.globalValue,
    inspection.workspaceValue,
    inspection.workspaceFolderValue,
    inspection.globalLanguageValue,
    inspection.workspaceLanguageValue,
    inspection.workspaceFolderLanguageValue
  ].some(value => value !== undefined);
}

/** Combine ordinary resource and [python] language-scoped inspections. */
function inspectPythonDiagnosticMode(
  scoped: vscode.WorkspaceConfiguration,
  folder: vscode.WorkspaceFolder
): PythonDiagnosticModeInspection {
  const section = 'analysis.diagnosticMode';
  const resource = scoped.inspect<unknown>(section);
  const language = vscode.workspace
    .getConfiguration('python', { uri: folder.uri, languageId: 'python' })
    .inspect<unknown>(section);
  const explicitKeys = [
    'globalValue',
    'workspaceValue',
    'workspaceFolderValue',
    'globalLanguageValue',
    'workspaceLanguageValue',
    'workspaceFolderLanguageValue'
  ] as const;
  const combined: PythonDiagnosticModeInspection = {
    defaultValue: resource?.defaultValue,
    defaultLanguageValue: language?.defaultLanguageValue ?? resource?.defaultLanguageValue
  };
  for (const key of explicitKeys) {
    combined[key] = language?.[key] ?? resource?.[key];
  }
  return combined;
}

/**
 * Existing absolute path → `${workspaceFolder}` variable form (CFG-02). Only prefixes equal to the workspace root
 * are replaceable (Windows drive-letter roots are case-insensitive and `\` equals `/` as separators); otherwise the
 * value passes through verbatim — unmigratable absolute paths are left to the configuration contract diagnostic extraPathsAbsolute.
 */
export function toWorkspaceFolderVar(candidate: string, workspaceRoot: string): string {
  if (candidate === '' || workspaceRoot === '') {
    return candidate;
  }
  const normalized = candidate.replace(/\\/g, '/');
  const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (root === '') {
    return candidate;
  }
  const caseInsensitive = /^[A-Za-z]:/.test(root);
  const left = caseInsensitive ? normalized.toLowerCase() : normalized;
  const right = caseInsensitive ? root.toLowerCase() : root;
  if (left === right) {
    return WORKSPACE_FOLDER_VAR;
  }
  if (left.startsWith(`${right}/`)) {
    return `${WORKSPACE_FOLDER_VAR}/${normalized.slice(root.length + 1)}`;
  }
  return candidate;
}

export interface PythonScriptRootDeps {
  /** Path existence test (test-injected; the assembly layer uses fs.existsSync) */
  exists: (path: string) => boolean;
  /** List first-level subdirectory names (test-injected; the assembly layer wraps fs.readdirSync) */
  listSubdirs: (dir: string) => string[];
  /** List .py file names in the directory (for the IDE-PRJ-006 cross-role same-name announcement; absent = no announcement) */
  listPyFiles?: (dir: string) => string[];
  /** Returns absolute file paths recursively under a directory. */
  listFiles?: (dir: string) => string[];
}

export interface PythonExtraPathsPlanInput {
  workspaceRoot: string;
  currentPaths: readonly string[];
  previouslyManaged: readonly string[];
  deps: PythonScriptRootDeps;
  /** Extra managed segment whose on-disk existence the caller checks first (G2 stub directory), placed after the discovered roots */
  extraManaged?: readonly string[];
  /** Current kbengine.assetsRoot value (trimmed): keeps discovery and infer on the same footing (K-ASSETSROOT-INFER-001) */
  assetsRoot?: string;
}

export interface PythonExtraPathsPlan {
  /** The full array to write back (user segment first) */
  nextPaths: string[];
  /** The segment managed by this extension this time (feeds the next delta) */
  managedPaths: string[];
  /** A write is needed only when it differs from the current value (normalized rule) */
  changed: boolean;
  /** Entries stripped from the managed segment by the role isolation gate (IDE-PRJ-006; normally empty, guarding future segment growth) */
  isolatedRoleRoots: string[];
  /** KR-AUD-37: current-value entries judged to be the user segment (diagnostic/test evidence delta judgment face) */
  userPaths: string[];
}

/** extraPaths entry normalization: an empty string is the drop marker; only trailing separators are stripped, drive roots strip to `C:` */
export function normalizeExtraPath(value: string): string {
  if (value === '') {
    return '';
  }
  // Consecutive trailing separators stripped in one pass; `C:\` becomes `C:` (Pylance treats both forms as equal)
  return value.replace(/[\\/]+$/, '');
}

function joinPath(...segments: string[]): string {
  return segments.join('/').replace(/\\/g, '/');
}

function uniquePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of paths) {
    if (candidate === '' || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    unique.push(candidate);
  }
  return unique;
}

/**
 * Scripts-root candidate list for this workspace, unfiltered by existence:
 * three workspace prefixes (same footing as entityMapping.getPythonScriptRoots)
 * plus first-level `*_assets` dirs (batch-129 asset-root convention,
 * `<repo>/<xxx>_assets/scripts` layout) plus `<assetsRoot>/scripts` from the
 * explicit `kbengine.assetsRoot` setting (K-ASSETSROOT-INFER-001: when all
 * four convention candidates miss on a custom asset-root layout, the setting
 * is the only source of truth; callers that must report "what was tried" use
 * this function, discovery always goes through pythonScriptRootCandidates).
 */
export function pythonScriptRootCandidateTries(
  workspaceRoot: string,
  deps: PythonScriptRootDeps,
  assetsRoot?: string
): string[] {
  const prefixes = [
    joinPath(workspaceRoot, 'scripts'),
    joinPath(workspaceRoot, 'assets', 'scripts'),
    joinPath(workspaceRoot, 'server_assets', 'scripts')
  ];
  const assetsRoots = deps
    .listSubdirs(workspaceRoot)
    .filter(name => name.endsWith('_assets'))
    .map(name => joinPath(workspaceRoot, name, 'scripts'));
  const configured = assetsRoot && assetsRoot.trim() !== ''
    ? [joinPath(assetsRoot.trim(), 'scripts')]
    : [];
  return uniquePaths([...prefixes, ...assetsRoots, ...configured]);
}

/**
 * Scripts-root candidates for this workspace: list see
 * pythonScriptRootCandidateTries. Only keeps roots that really exist on disk;
 * writing nonexistent paths just makes Pylance report "directory does not
 * exist".
 */
export function pythonScriptRootCandidates(
  workspaceRoot: string,
  deps: PythonScriptRootDeps,
  assetsRoot?: string
): string[] {
  return pythonScriptRootCandidateTries(workspaceRoot, deps, assetsRoot)
    .filter(root => deps.exists(root));
}

export function planPythonExtraPaths(input: PythonExtraPathsPlanInput): PythonExtraPathsPlan {
  const toVar = (candidate: string): string => toWorkspaceFolderVar(candidate, input.workspaceRoot);
  // The current value's original form stays as the changed baseline: migrating an existing absolute path → variable form itself counts as a change
  const rawCurrent = uniquePaths(input.currentPaths.map(normalizeExtraPath));
  const current = uniquePaths(rawCurrent.map(toVar));
  const managedBefore = uniquePaths((input.previouslyManaged ?? []).map(candidate => toVar(normalizeExtraPath(candidate))));
  // KR-AUD-37 (audit round P2 closure): case equivalence is judged "path shape by shape, pairwise", with no
  // global context switch — a drive-letter literal path vs a drive-letter literal path is case-insensitive (Windows, same drive, same
  // directory); var form vs var form is insensitive only when the workspace root is a drive-letter path (Windows workspace, var
  // expands to a drive-letter path); all other combinations (POSIX absolute paths, drive×POSIX mixes)
  // are case-sensitive, so POSIX's `Scripts`/`scripts` — two genuinely different directories — are not swallowed by mistake.
  const workspaceIsDrive = /^[a-z]:/i.test(input.workspaceRoot.replace(/\\/g, '/'));
  const isDriveLiteral = (p: string): boolean => /^[a-z]:\//i.test(p);
  const isVarForm = (p: string): boolean => p.startsWith(WORKSPACE_FOLDER_VAR);
  const sameCandidate = (left: string, right: string): boolean => {
    if (left === right) {
      return true;
    }
    const caseInsensitive =
      (isDriveLiteral(left) && isDriveLiteral(right)) ||
      (isVarForm(left) && isVarForm(right) && workspaceIsDrive);
    return caseInsensitive ? left.toLowerCase() === right.toLowerCase() : false;
  };
  const workspaceRoot = input.workspaceRoot.replace(/\\/g, '/');
  const pathKey = (entry: string): string => {
    const normalized = entry.replace(/\\/g, '/');
    if (isDriveLiteral(normalized)) { return path.win32.normalize(normalized).toLowerCase(); }
    const expanded = normalized === WORKSPACE_FOLDER_VAR || normalized.startsWith(`${WORKSPACE_FOLDER_VAR}/`)
      ? workspaceRoot + normalized.slice(WORKSPACE_FOLDER_VAR.length)
      : normalized;
    if (expanded.includes('${')) { return expanded; }
    if (expanded.startsWith('/')) { return path.posix.normalize(expanded); }
    return workspaceIsDrive
      ? path.win32.resolve(workspaceRoot, expanded).toLowerCase()
      : path.posix.normalize(path.posix.join(workspaceRoot, expanded));
  };
  const seen = new Set<string>();
  const addUnique = (candidate: string): boolean => {
    const key = pathKey(candidate);
    if (seen.has(key)) { return false; }
    seen.add(key);
    return true;
  };
  const userPaths = current.filter(candidate =>
    !managedBefore.some(managed => sameCandidate(candidate, managed)) && addUnique(candidate));
  // IDE-PRJ-006 role isolation gate: the managed segment passes through the gate once per discovered scripts root; role
  // directories (base/cell) are stripped out of the merged list — same-named modules in scripts/base and scripts/cell
  // are not mis-resolved across roles by extraPaths ordering; the user hand-filled segment skips the gate (it manages only its own segment).
  // The isolation gate compares on absolute path shapes (role roots resolved to disk paths); forms are unified to variables before write-back.
  let managedPaths = uniquePaths([
    ...pythonScriptRootCandidates(input.workspaceRoot, input.deps, input.assetsRoot),
    ...(input.extraManaged ?? [])
  ]);
  const isolatedRoleRoots: string[] = [];
  for (const scriptsRoot of pythonScriptRootCandidates(input.workspaceRoot, input.deps, input.assetsRoot)) {
    const { kept, removedRoleRoots } = enforceRoleIsolation(managedPaths, resolveRoleAnalysisRoots(scriptsRoot, input.deps));
    managedPaths = kept;
    isolatedRoleRoots.push(...removedRoleRoots);
  }
  const managedVar = managedPaths.map(toVar).filter(addUnique);
  const nextPaths = [...userPaths, ...managedVar];
  const sameLength = nextPaths.length === rawCurrent.length;
  const changed = !sameLength || nextPaths.some((candidate, index) => candidate !== rawCurrent[index]);
  return { nextPaths, managedPaths: managedVar, changed, isolatedRoleRoots, userPaths };
}

/** Assembly-layer default injection: real fs existence tests and first-level subdirectory listing */
export const fileSystemScriptRootDeps: PythonScriptRootDeps = {
  exists: (candidate: string): boolean => fs.existsSync(candidate),
  listSubdirs: (dir: string): string[] => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name);
    } catch {
      // Workspace root unreadable (permissions / virtual filesystem): treat as no nested asset roots
      return [];
    }
  },
  listPyFiles: (dir: string): string[] => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.py'))
        .map(entry => entry.name);
    } catch {
      return [];
    }
  },
  listFiles: (dir: string): string[] => {
    const files: string[] = [];
    const visit = (current: string): void => {
      try {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const file = path.join(current, entry.name);
          if (entry.isDirectory()) { visit(file); }
          else if (entry.isFile()) { files.push(file); }
        }
      } catch {
        // A partially removed generated tree is simply not ready yet.
      }
    };
    visit(dir);
    return files;
  }
};

export interface PythonExtraPathsSyncOptions {
  roots?: ReadonlySet<string>;
  /** Pass true for activation-time auto sync: zero prompts throughout, no disturbance while opening windows; manual command palette re-runs
   *  keep the default full announcements. */
  silent?: boolean;
  processConfigDeps?: ProcessConfigDeps;
  /** Test/caller injection for the engine Python version, scoped to this folder.
   * Production discovers the actual engine and falls back to a valid project
   * target setting, then 3.7.3, only while pythonVersion is extension-owned. */
  resolvePythonVersion?: (folder: vscode.WorkspaceFolder) => string | null;
}

/**
 * Sync entry: discover scripts roots per workspace and write python.analysis.extraPaths.
 * With `kbengine.python.extraPathsSync` off it only explains why nothing is done; with no discoverable
 * roots it skips silently (no disturbance); writes only when the value changed.
 */
export async function syncPythonExtraPaths(
  context: vscode.ExtensionContext,
  deps: PythonScriptRootDeps = fileSystemScriptRootDeps,
  options: PythonExtraPathsSyncOptions = {}
): Promise<void> {
  const enabled = vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('python.extraPathsSync', PYTHON_EXTRA_PATHS_SYNC_ENABLED_DEFAULT);
  if (!enabled) {
    if (!options.silent) {
      await vscode.window.showInformationMessage(
        'Python extraPaths 接线已关闭(kbengine.python.extraPathsSync)'
      );
    }
    return;
  }
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => !options.roots || options.roots.has(f.uri.fsPath));
  if (folders.length === 0) {
    if (!options.silent) {
      await vscode.window.showInformationMessage('未打开工作区,跳过 Python extraPaths 接线');
    }
    return;
  }
  // KBEngine workspace confirmation (2026-11-26 user directive: blindly creating .kbengine/
  // or pyrightconfig.json in any directory = reckless). Activation-time auto sync (silent) only lands in workspaces with a KBEngine
  // signal (def/entities/types/alias xml); manual commands run explicitly,
  // the user's intent is clear, so they proceed as before.
  if (options.silent) {
    const roots = folders.map(folder => folder.uri.fsPath);
    const isKbe = await detectKbEngineWorkspace({
      workspaceRoots: roots,
      findFiles: (include, maxResults) =>
        vscode.workspace.findFiles(include, null, maxResults)
    });
    if (!isKbe) {
      return;
    }
  }
  const written: string[] = [];
  const diagnosticModeWritten: string[] = [];
  // IDE-PRJ-006: cross-role same-name module announcement (non-silent mode); the isolation gate lives in the plan,
  // this part only tells the user the "same-name set" honestly — the merged list has no role directories,
  // so ordering never decides whether Avatar resolves to base or cell
  const collisionModules = new Set<string>();
  // The G2 stub directory joins the managed segment only when "export on + KBEngine.pyi actually on disk"
  // (the activate-then-export-then-sync order guarantees a manual sync also picks up existing stubs);
  // the kbe_types.pyi part mirror from def-pyi-stubs §6 (including the old single-file kbe_types.py
  // residue, kept online during migration) joins the same directory when on disk; directory dedupe is left to the plan
  const stubExportEnabled = vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('python.stubExport', PYTHON_STUB_EXPORT_ENABLED_DEFAULT);
  // Managed directory name (task B): the managed segment directory resolves via kbengine.managedDir, same source as the export chain
  const managedDirName = resolveManagedDirName(readManagedDirSetting()).name;
  for (const folder of folders) {
    const workspaceRoot = folder.uri.fsPath;
    const configuredAssetsRoot = (vscode.workspace.getConfiguration('kbengine', folder.uri)
      .get<string>('assetsRoot', '') ?? '').trim();
    const stubRoot = resolveStubDir(workspaceRoot, {
      setting: readStubDirSetting(), managedDir: managedDirName,
      folders: [{ fsPath: workspaceRoot, name: folder.name }]
    }).dir;
    const configDeps = options.processConfigDeps ?? processConfigFs;
    const processMode = configDeps.exists(
      `${processStubRoot(stubRoot, 'base')}/KBEngine/__init__.pyi`
    );
    const managedKey = `${PYTHON_EXTRA_PATHS_MANAGED_KEY}:${workspaceRoot}`;
    const scoped = vscode.workspace.getConfiguration('python', folder);
    const updatePythonSetting = async (key: string, value: unknown): Promise<boolean> => {
      try {
        await scoped.update(key, value, vscode.ConfigurationTarget.WorkspaceFolder);
        return true;
      } catch (error) {
        if (String(error).includes(`python.${key} is not a registered configuration`)) return false;
        throw error;
      }
    };
    // The config value's shape is not controlled by this extension: a non-array is treated as no current value, no crash
    const raw = scoped.get<unknown>('analysis.extraPaths', []);
    const currentPaths = Array.isArray(raw) ? raw : [];
    // On-disk stub test: from batch 3 the stub face is the KBEngine/ stub package (copy-if-absent copy);
    // the old single-file KBEngine.pyi is a migration-period residue; either one on disk wires up (the old test only accepted
    // the single file, so stub-package-only workspaces were missed)
    // The generated tree is published only after stubgen has produced a .pyi;
    // an empty directory must not become a Pylance search root.
    const generatedStubRoot = joinPath(stubRoot, 'generated');
    const generatedReady = deps.listFiles
      ? deps.listFiles(generatedStubRoot).some(file => file.endsWith('.pyi'))
      : false;
    const mathStubReady = stubExportEnabled && configDeps.exists(joinPath(stubRoot, 'Math.pyi'));
    const baseStubsReady = stubExportEnabled &&
      (processMode || mathStubReady || deps.exists(kbeStubFilePath(workspaceRoot)) ||
        deps.exists(kbeStubPackageInitPath(workspaceRoot, managedDirName)) ||
        typeStubArtifactExists(deps, workspaceRoot, managedDirName));
    const sharedStubRoot = joinPath(stubRoot, 'shared');
    const sharedTypesReady = stubExportEnabled && (
      (processMode && deps.exists(joinPath(sharedStubRoot, '_kbengine_shared', '__init__.pyi'))) ||
      (mathStubReady && configDeps.exists(joinPath(sharedStubRoot, '_kbengine_shared', '__init__.pyi')))
    );
    // The process-neutral KBEngine package must not enter the global stubPath,
    // but its shared classes must remain importable from both Math.pyi and the
    // selected process package. Add only the existing shared directory.
    const sharedTypePaths = sharedTypesReady ? [sharedStubRoot] : [];
    // Pyrefly output is independently useful to Pylance. Do not couple its
    // publication to the engine-stub switch: infer can be enabled while the
    // copied KBEngine package is disabled.
    const extraManaged = [
      ...(baseStubsReady ? [stubRoot] : []),
      ...sharedTypePaths,
      // Generated output is published to Pylance only after at least one .pyi
      // exists. Role projects wire it through execution environments.
      ...(generatedReady && !processMode ? [generatedStubRoot] : [])
    ];
    const plan = planPythonExtraPaths({
      workspaceRoot,
      currentPaths: currentPaths.map(String),
      previouslyManaged: context.workspaceState?.get<string[]>(managedKey) ?? [],
      deps,
      extraManaged,
      assetsRoot: configuredAssetsRoot
    });
    if (deps.listPyFiles) {
      for (const scriptsRoot of pythonScriptRootCandidates(workspaceRoot, deps, configuredAssetsRoot)) {
        for (const moduleName of findCrossRoleModuleCollisions(
          resolveRoleAnalysisRoots(scriptsRoot, deps),
          { listPyFiles: deps.listPyFiles }
        )) {
          collisionModules.add(moduleName);
        }
      }
    }
    if (plan.managedPaths.length === 0 && extraManaged.length === 0 &&
        pythonScriptRootCandidates(workspaceRoot, deps, configuredAssetsRoot).length === 0) {
      continue;
    }
    if (plan.changed && await updatePythonSetting('analysis.extraPaths', plan.nextPaths)) {
      // Minimal assembly contexts have no workspaceState: the write still happens, just not remembered (the next run is treated as the first)
      await context.workspaceState?.update(managedKey, plan.managedPaths);
      written.push(folder.name);
    }
    // CFG-03: explicitly write python.analysis.stubPath (default convention ${workspaceFolder}/.kbengine/stubs,
    // migrating with kbengine.managedDir) — resolution order measured on a real machine (stubPath → extraPaths →
    // same-directory .pyi, RUST-170) puts stubPath first, hence settled. Only its own segment is managed: user-set values are never overwritten; with stub export off
    // kode's stub face shuts entirely and nothing is written. Decoupled from the extraPaths delta: an already-aligned current value means zero writes.
    let userStubPath: string | undefined;
    if (stubExportEnabled) {
      const stubPathValue = toWorkspaceFolderVar(processMode ? `${stubRoot}/_shared` : stubRoot, workspaceRoot);
      const stubPathKey = `${PYTHON_STUB_PATH_MANAGED_KEY}:${workspaceRoot}`;
      const currentStubPath = scoped.get<string>('analysis.stubPath', '') ?? '';
      const storedStubPath = context.workspaceState?.get<string>(stubPathKey) ?? '';
      const owned =
        currentStubPath === '' ||
        currentStubPath === storedStubPath ||
        currentStubPath === stubPathValue;
      if (owned) {
        const applied = currentStubPath === stubPathValue || await updatePythonSetting('analysis.stubPath', stubPathValue);
        if (applied && storedStubPath !== stubPathValue) {
          await context.workspaceState?.update(stubPathKey, stubPathValue);
        }
      } else {
        userStubPath = currentStubPath;
      }
      // CFG-04: suppress reportMissingModuleSource — KBEngine is a C++ embedded registered module
      // (py_entitydef.cpp PyImport_AddModule("KBEngine")), so there is never a matching
      // .py source on disk; after KBEngine.pyi lands in stubPath, Pylance's "declaration found, cannot
      // resolve from source" is the embedded-module norm, not a fault. Key-level merge: only this one key is added,
      // keys the user already has (including a previously set reportMissingModuleSource) are never touched; the value is
      // always 'none'; an already-aligned current value means zero writes and no managed memory key is needed. With stub export off this face shuts
      // too (no .pyi means no such noise; same rule as CFG-03).
      const rawOverrides = scoped.get<unknown>('analysis.diagnosticSeverityOverrides', undefined);
      const overrides =
        rawOverrides !== null && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)
          ? (rawOverrides as Record<string, unknown>)
          : {};
      if (overrides['reportMissingModuleSource'] === undefined) {
        await updatePythonSetting('analysis.diagnosticSeverityOverrides', { ...overrides, reportMissingModuleSource: 'none' });
      }
    }
    // Keep Pylance's problem list scoped to open files by default. This is
    // deliberately independent of stub export and extraPaths deltas: users can
    // disable generated stubs without losing the diagnostic workload guard.
    const diagnosticModeInspection = inspectPythonDiagnosticMode(scoped, folder);
    if (!hasExplicitPythonDiagnosticMode(diagnosticModeInspection) &&
        await updatePythonSetting('analysis.diagnosticMode', PYTHON_DIAGNOSTIC_MODE_DEFAULT)) {
      diagnosticModeWritten.push(folder.name);
    }
    if (processMode) {
      // K-PYRIGHTCONFIG-002: thread the manual face through — the activation
      // auto chain (silent) may only create or align extension-owned configs,
      // while the command-panel rerun is the takeover entry for an existing
      // pyrightconfig.json (confirm-gated inside).
      const assetsRoot = resolveAssetsRootForWorkspace(workspaceRoot);
      await syncProcessPythonConfiguration(context, workspaceRoot,
        pythonScriptRootCandidates(workspaceRoot, deps, configuredAssetsRoot), stubRoot, plan.userPaths, configDeps, userStubPath,
        assetsRoot, {
          manual: !options.silent,
          resolvePythonVersion: () => options.resolvePythonVersion
            ? options.resolvePythonVersion(folder)
            : resolvePyrightPythonVersion(workspacePythonTargetDeps(context.workspaceState, folder, assetsRoot)).version
        });
    }
  }
  if (written.length > 0 && !options.silent) {
    await vscode.window.showInformationMessage(
      `已为 ${written.join('、')} 写入 python.analysis.extraPaths(scripts 根接线,Python 扩展可解析 import KBEngine)`
    );
  }
  if (diagnosticModeWritten.length > 0 && !options.silent) {
    await vscode.window.showInformationMessage(
      `已为 ${diagnosticModeWritten.join('、')} 写入 python.analysis.diagnosticMode=openFilesOnly(只诊断打开的文件,已有用户设置保持不变)`
    );
  }
  if (collisionModules.size > 0 && !options.silent) {
    const names = [...collisionModules].sort().join('、');
    await vscode.window.showInformationMessage(
      `base/cell 存在同名模块: ${names}——分析根已按角色隔离(extraPaths 不含角色目录,不会因顺序跨角色误解析)`
    );
  }
}
