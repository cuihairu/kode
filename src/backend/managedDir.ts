/**
 * kode managed directory (user order 2026-10-21, task B): one `.kbengine` directory collects
 * every managed asset kode generates -- debug.json, stubs/KBEngine.pyi, the kbe_types.pyi
 * split pieces, and entity_types.pyi all live together. The directory name is configurable
 * (new key `kbengine.managedDir`, whose default value is `.kbengine`); existing scattered
 * settings are not retired (old-key compatibility):
 * - `kbengine.python.stubDir` / the environment variable `KBENGINE_STUB_DIR` still follow the
 *   existing three-level resolution (setting > environment variable > default convention) and
 *   take precedence over "managed directory/stubs" -- once specified they are scanned and the
 *   user's assets are not overwritten, semantics unchanged;
 * - `kbengine.managedDir` only decides where kode's self-managed directory lands, and under
 *   the default convention every generated artifact (including debug.json) moves along with it;
 *   the new key collects this at a single point.
 * Pure logic layer, no vscode imports; the wiring layer's read port is
 * pythonStubExport(readManagedDirSetting).
 * Automatic rebuild is the default: after the directory is deleted the window does not need
 * reloading, and the next relevant event (managed-dir watcher / types.xml watcher / activation)
 * rebuilds the whole chain -- each export chain already compares content and writes nothing on
 * a match, so repeat triggering is side-effect free (wired in the managed-dir watcher in
 * extension.ts).
 */

import { isSafeNameSegment, isSafeRelativePath } from './pathConfine';

/** Setting key (the section name under getConfiguration('kbengine'); the full key is kbengine.managedDir) */
export const MANAGED_DIR_SETTING_KEY = 'managedDir';
/** Full setting key (for display) */
export const MANAGED_DIR_SETTING_FULL = `kbengine.${MANAGED_DIR_SETTING_KEY}`;
/** The default value is `.kbengine` (user order: the default convention) */
export const MANAGED_DIR_DEFAULT = '.kbengine';
/** Debug config file name inside the managed directory */
export const MANAGED_DIR_DEBUG_CONFIG_FILE = 'debug.json';

export interface ResolvedManagedDirName {
  /** Effective directory name (relative to the workspace root; relative form) */
  name: string;
  /** true = not configured, falls back to the default .kbengine */
  fromDefault: boolean;
  /**
   * true = a value was configured but rejected because it would escape the
   * workspace (`..`, absolute path, drive letter, UNC); the default is used
   * instead. Callers surface this in the log — the extension never silently
   * follows a traversing setting (audit 2026-12-27).
   */
  rejected?: boolean;
  /** The raw configured value that was rejected (for the honest log line). */
  rejectedRaw?: string;
}

/**
 * Directory-name resolution: empty/non-string -> the default `.kbengine`; a configured value
 * has leading/trailing whitespace and trailing slashes stripped (relative form, the same
 * accounting as the relative value of the stub directory's three-level resolution; absolute
 * paths are not within this key's semantics).
 *
 * Audit 2026-12-27 (out-of-bounds delete/write): the name is joined straight onto the
 * workspace root by every caller and then handed to `fs.mkdirSync` /
 * `fs.writeFileSync` / `fs.rmSync({recursive:true})`. The old version returned
 * the configured value verbatim, so `managedDir: ".."` made `<workspace>/../inferred`
 * the target of a recursive delete. A name is now accepted only when it is a
 * single safe segment or a safe relative path with no `..`, no drive letter and
 * no UNC prefix — anything else falls back to the default and reports
 * `rejected: true`.
 */
export function resolveManagedDirName(setting?: unknown): ResolvedManagedDirName {
  const raw = typeof setting === 'string' ? setting.trim().replace(/\/+$/, '') : '';
  if (raw.length === 0) {
    return { name: MANAGED_DIR_DEFAULT, fromDefault: true };
  }
  if (isSafeNameSegment(raw) || isSafeRelativePath(raw)) {
    return { name: raw, fromDefault: false };
  }
  return { name: MANAGED_DIR_DEFAULT, fromDefault: true, rejected: true, rejectedRaw: raw };
}

/**
 * RED-LINE-NO-USER-CODE-MIRROR (docs/red-lines.md): the deleted `inferred/`
 * mirror feature used to copy user source trees under the managed dir. The
 * writer is long gone, but workspaces touched by old builds may still carry
 * the copied trees on disk — those copies are red-line residue and must be
 * swept. This face only REPORTS existing legacy trees (the caller decides the
 * deletion IO); it never creates anything.
 */
export const LEGACY_INFERRED_MIRROR_SEGMENT = 'inferred';

export function legacyInferredMirrorPaths(
  workspaceRoots: readonly string[],
  managedDirName: string,
  exists: (path: string) => boolean
): string[] {
  // Audit 2026-12-27 (out-of-bounds delete): this list feeds `fs.rmSync(..., {recursive:true})`
  // in activate/generators.ts. The old string join let a traversing managedDirName
  // (`..`, `../x`) escape the workspace and delete a directory the user never
  // nominated. Every candidate is now confined to its own workspace root and the
  // final segment must literally be `inferred` — a candidate that fails either
  // test is dropped (fail-closed: the caller deletes nothing rather than
  // deleting somewhere unexpected).
  return workspaceRoots
    .map(root => confinedLegacyMirrorPath(root, managedDirName))
    .filter((candidate): candidate is string => candidate !== null && exists(candidate));
}

/**
 * Pure confinement face for the legacy-mirror delete list (exported for tests):
 * `<workspace root>/<managedDir>/inferred` resolved, and only when the result
 * still sits inside the workspace root and ends in the legacy segment. Returns
 * null when the managed dir name is unsafe or the join escapes.
 */
export function confinedLegacyMirrorPath(
  workspaceRoot: string,
  managedDirName: string
): string | null {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) {
    return null;
  }
  const name = typeof managedDirName === 'string' ? managedDirName.trim() : '';
  if (name.length === 0 || name === '.' || name === '..') {
    return null;
  }
  if (!isSafeNameSegment(name) && !isSafeRelativePath(name)) {
    return null;
  }
  const root = workspaceRoot.replace(/[\\/]+$/, '');
  if (root.length === 0) {
    return null;
  }
  const candidate = `${root}/${name}/${LEGACY_INFERRED_MIRROR_SEGMENT}`;
  // Confinement is judged with the same helper the rest of the fix uses, but
  // the helper lives in pathConfine and this module must stay import-light for
  // the pure-logic tests; the local check below is the identical rule.
  return isConfinedTo(root, candidate) ? candidate : null;
}

/** `<root>` + `/`-prefix containment test on the raw string, used only as the legacy-mirror guard. */
function isConfinedTo(root: string, candidate: string): boolean {
  const normalizedRoot = root.replace(/\\/g, '/');
  const normalizedCandidate = candidate.replace(/\\/g, '/');
  if (!normalizedCandidate.startsWith(`${normalizedRoot}/`)) {
    return false;
  }
  return !normalizedCandidate
    .slice(normalizedRoot.length + 1)
    .split('/')
    .some(segment => segment === '..' || segment === '');
}
