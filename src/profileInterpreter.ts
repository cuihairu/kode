/**
 * Python interpreter provenance for a project profile (IDE-PRJ-004): the
 * profile records explicitly which interpreter is used and where it came
 * from. Resolution chain: the explicit kbengine.python.interpreterPath
 * setting (adopted only when it exists, ${workspaceFolder} supported) ->
 * deep workspace environment scan (when interpreterPath is empty,
 * venvDiscovery verifies evidence from pyvenv.cfg/conda-meta plus the
 * interpreter binary itself, with a depth-capped prune; the directory-name
 * list acts as a same-depth priority hint, PY-ENV; closer to the project's
 * intent than a bare PATH python) -> python3/python on PATH -> when nothing
 * is found the missing state is recorded (no fabricated paths). Four
 * provenance values: setting/venv/path/missing; they land in the profile
 * record together with the path, and the display face
 * describeInterpreterState states the missing case plainly.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { l10nText } from './nlsRuntime';
import {
  DEFAULT_VENV_DIRECTORY_NAMES,
  normalizeVenvDirectoryNames
} from './backend/quickActionConfig';
import { discoverVenvsCached, scanVenvs } from './backend/venvDiscovery';

export type InterpreterSource = 'setting' | 'venv' | 'path' | 'missing';

export interface InterpreterResolution {
  /** Absolute path of the found interpreter; null = missing (recorded as-is, never fabricated) */
  interpreterPath: string | null;
  interpreterSource: InterpreterSource;
}

/**
 * Provenance label for display copy (function form: strings are taken at
 * call time, same convention as 010a — freezing them at module-load time
 * would grab the English source strings before the bundle is ready and
 * break the two-state NLS lock)
 */
export function interpreterSourceLabels(): Record<InterpreterSource, string> {
  return {
    setting: l10nText('settings'),
    venv: l10nText('workspace venv'),
    path: 'PATH',
    missing: l10nText('missing')
  };
}

/** Candidate names for the PATH lookup (windows probes the .exe suffix in a second pass) */
const PATH_CANDIDATES = ['python3', 'python'];

/**
 * Finds an interpreter in the given PATH string: probes candidate names
 * directory by directory (existence probe only, nothing is executed); on
 * windows the .exe suffix is probed as well. Returns null when nothing is
 * found; never guesses.
 */
export function locateInterpreterOnPath(
  pathEnv: string | undefined,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!pathEnv) {
    return null;
  }
  const delimiter = platform === 'win32' ? ';' : path.delimiter;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) {
      continue;
    }
    for (const name of PATH_CANDIDATES) {
      const candidates =
        // WIN-3: .cmd shims (the pipx / some-distribution PATH shape) sit alongside .exe — the found
        // absolute path is handed to spawnProcess which runs it via cmd /c.
        platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, name] : [name];
      for (const candidate of candidates) {
        const fullPath = path.join(dir, candidate);
        if (fs.existsSync(fullPath)) {
          return fullPath;
        }
      }
    }
  }
  return null;
}

/** Resolution-chain input (injection face: tests provide PATH/platform/raw setting value/venv directory-name list) */
export interface InterpreterResolutionInputs {
  /** Raw kbengine.python.interpreterPath setting value */
  interpreterSetting?: string;
  /** ${workspaceFolder} expansion base + venv probe root */
  workspaceRoot?: string;
  /** venv directory-name list (default .venv/venv/.kbenv); omit to use the default */
  venvDirectoryNames?: string[];
  pathEnv?: string;
  platform?: NodeJS.Platform;
}

/**
 * Workspace venv interpreter probe (PY-ENV): looks under workspaceRoot for
 * <name>/<bin|Scripts>/python[3][.exe] per directory name in the list
 * (existence probe only, nothing is executed); returns null when nothing is
 * found, never guesses. win32 uses Scripts/python.exe; unix tries bin/python
 * then bin/python3.
 */
export function locateVenvInterpreter(
  workspaceRoot: string,
  venvDirectoryNames: string[],
  platform: NodeJS.Platform = process.platform
): string | null {
  const scriptsDir = platform === 'win32' ? 'Scripts' : 'bin';
  const candidates =
    platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python', 'python3'];
  for (const name of venvDirectoryNames) {
    const binDir = path.join(workspaceRoot, name, scriptsDir);
    for (const candidate of candidates) {
      const fullPath = path.join(binDir, candidate);
      if (fs.existsSync(fullPath)) {
        return fullPath;
      }
    }
  }
  return null;
}

export function resolveInterpreterWith(inputs: InterpreterResolutionInputs): InterpreterResolution {
  const configured = (inputs.interpreterSetting ?? '').trim();
  if (configured) {
    const expanded = configured.replace(/\$\{workspaceFolder\}/g, inputs.workspaceRoot ?? '');
    if (fs.existsSync(expanded)) {
      return { interpreterPath: expanded, interpreterSource: 'setting' };
    }
  }
  // PY-ENV phase two: when the setting is empty (or invalid), deep-scan the environments under workspaceRoot
  // (evidence from pyvenv.cfg/conda-meta + interpreter-binary verification, depth-capped prune; the venv
  // directory-name list acts as a same-depth priority hint); this runs before PATH — a workspace venv is closer to
  // the project's intent than a bare PATH python. Provenance is faithfully recorded as venv; paths are never fabricated.
  if (inputs.workspaceRoot) {
    const scanned = scanVenvs(inputs.workspaceRoot, {
      platform: inputs.platform,
      preferredNames: inputs.venvDirectoryNames ?? [...DEFAULT_VENV_DIRECTORY_NAMES]
    });
    if (scanned.length > 0) {
      return { interpreterPath: scanned[0].interpreterPath, interpreterSource: 'venv' };
    }
  }
  const onPath = locateInterpreterOnPath(inputs.pathEnv, inputs.platform);
  if (onPath) {
    return { interpreterPath: onPath, interpreterSource: 'path' };
  }
  return { interpreterPath: null, interpreterSource: 'missing' };
}

/**
 * Async variant of the resolution chain (KODE-RESP-010): the venv branch uses
 * cached async discovery (discoverVenvsCached — budget-capped / yielding /
 * in-flight shared), so wide directories and slow filesystems never stall the
 * extension host main thread; resolution priority is identical to the sync
 * chain (setting -> venv -> PATH), and both setting and PATH are single-point
 * existence probes that can stay synchronous. Other callers that need to
 * leave the main thread migrate to this entry batch by batch.
 */
export async function resolveInterpreterWithAsync(
  inputs: InterpreterResolutionInputs
): Promise<InterpreterResolution> {
  const configured = (inputs.interpreterSetting ?? '').trim();
  if (configured) {
    const expanded = configured.replace(/\$\{workspaceFolder\}/g, inputs.workspaceRoot ?? '');
    if (fs.existsSync(expanded)) {
      return { interpreterPath: expanded, interpreterSource: 'setting' };
    }
  }
  if (inputs.workspaceRoot) {
    const scanned = await discoverVenvsCached(inputs.workspaceRoot, {
      platform: inputs.platform,
      preferredNames: inputs.venvDirectoryNames ?? [...DEFAULT_VENV_DIRECTORY_NAMES]
    });
    if (scanned.length > 0) {
      return { interpreterPath: scanned[0].interpreterPath, interpreterSource: 'venv' };
    }
  }
  const onPath = locateInterpreterOnPath(inputs.pathEnv, inputs.platform);
  if (onPath) {
    return { interpreterPath: onPath, interpreterSource: 'path' };
  }
  return { interpreterPath: null, interpreterSource: 'missing' };
}

/** Gathers the real configuration and PATH (shared by the sync/async product entries): reads the raw interpreterPath value and the
 * venvDirectories list; a failed read faithfully returns the defaults */
const interpreterInputs = (workspaceRoot?: string): InterpreterResolutionInputs => {
  let configured = '';
  let venvNames: string[] = [...DEFAULT_VENV_DIRECTORY_NAMES];
  try {
    configured =
      vscode.workspace.getConfiguration('kbengine').get<string>('python.interpreterPath', '') ?? '';
    venvNames = normalizeVenvDirectoryNames(
      vscode.workspace.getConfiguration('kbengine').get('python.venvDirectories')
    );
  } catch {
    configured = '';
  }
  const root = workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return {
    interpreterSetting: configured,
    workspaceRoot: root,
    venvDirectoryNames: venvNames,
    pathEnv: process.env.PATH,
    platform: process.platform
  };
};

/** Product entry: reads the real configuration and PATH; workspaceRoot defaults to the first workspace folder */
export function resolveProfileInterpreter(workspaceRoot?: string): InterpreterResolution {
  return resolveInterpreterWith(interpreterInputs(workspaceRoot));
}

/** Async product entry (KODE-RESP-010): main-thread faces such as UI/status bar/pickers go through this — the venv
 * branch shares the same in-flight discovery and hot cache values return instantly */
export async function resolveProfileInterpreterAsync(
  workspaceRoot?: string
): Promise<InterpreterResolution> {
  return resolveInterpreterWithAsync(interpreterInputs(workspaceRoot));
}

/**
 * Display face: a one-line interpreter status for the profile — path plus
 * provenance, or a plain statement of the missing case with its remedy entry
 * (the setting key name); reused by the workbench health summary and the
 * import confirmation.
 */
export function describeInterpreterState(profile: {
  interpreterPath: string | null;
  interpreterSource: string;
}): string {
  if (profile.interpreterPath) {
    const labels = interpreterSourceLabels();
    const source = (Object.keys(labels) as InterpreterSource[]).find(
      key => key === profile.interpreterSource
    );
    return l10nText('Python interpreter: {path} (source: {source})', {
      path: profile.interpreterPath,
      source: source ? labels[source] : profile.interpreterSource
    });
  }
  return l10nText(
    'Python interpreter: missing (no python3/python found; set kbengine.python.interpreterPath, or create a venv in the workspace via kbengine.python.venvDirectories, defaults .venv/venv/.kbenv)'
  );
}
