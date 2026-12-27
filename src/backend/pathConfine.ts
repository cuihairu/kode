/**
 * Path confinement (audit 2026-12-27, user order "fix these"): the single
 * answer to "does this candidate land inside that root?". Every kode-generated
 * read/write/delete target that is assembled from a configurable or
 * user-supplied segment must pass through here before touching disk.
 *
 * The repo previously carried six private `joinPath` helpers that were plain
 * string concatenation (`segments.join('/')`) — they never folded `..` and
 * never rejected an absolute segment, so `managedDir = ".."`,
 * `stubDir = "${workspaceFolder}/../x"` and friends resolved outside the
 * workspace and were then handed straight to `fs.writeFileSync` /
 * `fs.rmSync({recursive:true})`.
 *
 * Contract (fail-closed):
 * - a candidate is confined only when `path.resolve(root, candidate)` stays
 *   inside `path.resolve(root)` after normalization;
 * - `''`, `.`, `..`, absolute paths, drive-letter paths, UNC paths and any
 *   value that escapes after normalization are NOT confined;
 * - a candidate equal to the root itself IS confined (it is the root, and
 *   callers decide whether that is acceptable for their operation) —
 *   `isStrictlyInsidePath` is available when the caller must exclude the root.
 *
 * Pure logic layer: no fs, no vscode, host-path style is preserved by
 * resolving with the path implementation that matches the root's style, so a
 * win32 root behaves the same on every platform (same reasoning as
 * workspacePath.selectPathApiForPlatform).
 */
import * as path from 'path';

function pathApiFor(sample: string): path.PlatformPath {
  // win32 roots: drive letter (`C:\`, `C:/`) or any backslash. Everything else
  // is posix — including `/`-rooted paths on Windows, which Node resolves
  // against the current drive, the behavior callers already had.
  return /^[A-Za-z]:[\\/]/.test(sample) || sample.includes('\\') ? path.win32 : path.posix;
}

/** Trailing separators stripped, except a bare drive root (`C:\` keeps its separator so `C:` never becomes relative). */
function trimTrailingSeparators(value: string): string {
  const stripped = value.replace(/[\\/]+$/, '');
  return /^[A-Za-z]:$/.test(stripped) ? `${stripped}\\` : stripped;
}

/**
 * Resolve `candidate` against `root` and return the absolute path only when it
 * stays inside `root`; returns null when the candidate escapes or is unusable.
 * A null result means "do not touch disk" — callers skip and report, they do
 * not fall back to an unconfined path.
 */
export function confinePath(root: string, candidate: string): string | null {
  if (typeof root !== 'string' || root.length === 0) {
    return null;
  }
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    return null;
  }
  const api = pathApiFor(root);
  const rootAbs = api.resolve(root);
  // A candidate that spells an absolute path in the *other* platform's
  // vocabulary (drive letter, UNC, or a rootless win absolute) must not be
  // re-anchored as a relative segment — reject it up front (contract above).
  if (isAbsolutePathLike(candidate) && !api.isAbsolute(candidate)) {
    return null;
  }
  const candidateAbs = api.isAbsolute(candidate)
    ? api.resolve(candidate)
    : api.resolve(rootAbs, candidate);
  return isInsideResolved(rootAbs, candidateAbs, api) ? candidateAbs : null;
}

/**
 * Same check as confinePath but for an already-absolute candidate that must not
 * be re-anchored (e.g. a path that came back from workspaceState or a
 * generated-file ledger). Returns the normalized absolute path, or null.
 */
export function confineAbsolutePath(root: string, absoluteCandidate: string): string | null {
  if (typeof root !== 'string' || root.length === 0) {
    return null;
  }
  if (typeof absoluteCandidate !== 'string' || absoluteCandidate.trim().length === 0) {
    return null;
  }
  const api = pathApiFor(root);
  const rootAbs = api.resolve(root);
  const candidateAbs = api.resolve(absoluteCandidate);
  return isInsideResolved(rootAbs, candidateAbs, api) ? candidateAbs : null;
}

/** True when `candidate` normalizes to `root` itself or something under it. */
export function isConfinedPath(root: string, candidate: string): boolean {
  return confinePath(root, candidate) !== null;
}

/** True when `candidate` normalizes to something strictly below `root` (root itself rejected). */
export function isStrictlyInsidePath(root: string, candidate: string): boolean {
  const confined = confinePath(root, candidate);
  if (confined === null) {
    return false;
  }
  const api = pathApiFor(root);
  return api.relative(api.resolve(root), confined) !== '';
}

function isInsideResolved(rootAbs: string, candidateAbs: string, api: path.PlatformPath): boolean {
  const relative = api.relative(rootAbs, candidateAbs);
  if (relative === '') {
    return true;
  }
  if (api.isAbsolute(relative)) {
    // Different drive letter / UNC share: relative() cannot express containment.
    return false;
  }
  return !relative.startsWith('..');
}

/**
 * A single relative *name* segment (managed dir name, file stem, entity name):
 * must not be empty, must not be `.`/`..`, must not contain a separator, a
 * drive letter or a NUL. Rejects before any join happens, so a hostile value
 * never reaches a path function at all.
 */
export function isSafeNameSegment(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === '.' || trimmed === '..') {
    return false;
  }
  if (/[\\/]/.test(trimmed) || trimmed.includes('\0')) {
    return false;
  }
  if (/^[A-Za-z]:/.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * A relative path that may carry multiple segments (`nested/dir`,
 * `KBEngine/__init__.pyi`) but must stay relative and inside whatever root it
 * is later joined onto: no absolute form, no drive letter, no UNC prefix, no
 * NUL, and no `..` segment anywhere. `path.resolve` would fold `a/../b` into
 * `a/sibling` silently — a hostile caller must be rejected, not normalized.
 */
export function isSafeRelativePath(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    return false;
  }
  if (path.posix.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed)) {
    return false;
  }
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return false;
  }
  const segments = trimmed.split(/[\\/]+/);
  return segments.every(segment => segment.length > 0 && segment !== '.' && segment !== '..');
}

/**
 * Join `root` with relative `segments`, confined: returns the absolute path
 * only when the result stays inside `root`. Any unsafe segment (absolute,
 * `..`, drive-qualified, empty) fails the whole join — a caller that wanted a
 * traversal gets null, not a silently-clamped path.
 */
export function joinConfinedPath(root: string, ...segments: readonly string[]): string | null {
  if (typeof root !== 'string' || root.length === 0) {
    return null;
  }
  for (const segment of segments) {
    if (!isSafeRelativePath(segment)) {
      return null;
    }
  }
  const api = pathApiFor(root);
  const rootAbs = api.resolve(root);
  const joined = api.join(rootAbs, ...segments.map(segment => segment.replace(/[\\/]+/g, api.sep)));
  return isInsideResolved(rootAbs, api.resolve(joined), api) ? api.resolve(joined) : null;
}

/**
 * True when any path segment is `..`. Unlike confinePath this does not resolve anything — it is the
 * check for a *user-configured* path that is allowed to point anywhere (an explicit absolute
 * directory is documented intent) but must still not spell a traversal. Use it where "you may point
 * elsewhere, but not by walking up" is the right contract.
 */
export function containsParentTraversal(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) {
    return false;
  }
  return value.split(/[\\/]+/).some(segment => segment === '..');
}

/** Exposed for the rare caller that needs the same style judgment (kept tiny on purpose). */
export function isAbsolutePathLike(value: string): boolean {
  return path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || /^[A-Za-z]:/.test(value);
}

/** Normalized root used for comparisons elsewhere (same trailing-separator rule). */
export function normalizedRoot(root: string): string {
  const api = pathApiFor(root);
  return trimTrailingSeparators(api.resolve(root));
}
