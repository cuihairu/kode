/**
 * KODE-CFG-017 inference face: pyrefly infer external binary discovery +
 * argument construction + write-permission gate.
 * The pure logic layer does not import vscode; the wiring layer entry is the
 * sync entry at the end of the file (same pattern as pythonExtraPaths: pure
 * functions re-tested, thin executor).
 *
 * Verification conclusion (todo KODE-CFG-017): the correct subcommand is
 * `infer` (aggressive inference over local literals + reference chains), not
 * `stubgen` (1.4.0 falls back to Incomplete for everything unannotated); def
 * ground truth is fed in via `--search-path` (.kbengine/stubs) so inference
 * follows the truth chain.
 */

import * as path from 'path';
import { pathApiFor } from './workspacePath';

// ---------------------------------------------------------------------------
// Write-permission gate (user order 2026-11-03): writes outside the scope are
// always denied, never silently. Until the Rust core migration lands, this
// function is the mandatory checkpoint for every disk-write path; semantics
// match the Rust side: Managed (default, .kbengine/** only) | UserSource
// (additionally scripts/**, must be explicitly enabled).
// ---------------------------------------------------------------------------

export type SourceWriteScope = 'managed' | 'user';

export const SOURCE_WRITE_SCOPE_MANAGED: SourceWriteScope = 'managed';
export const SOURCE_WRITE_SCOPE_USER: SourceWriteScope = 'user';

export interface WriteScopeDecision {
  allowed: boolean;
  /** Denial reason (always present when allowed=false; surfaced for diagnostics, never silent) */
  reason?: string;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Gate decision (pure function): whether target falls inside the write domain
 * allowed by the scope.
 * - managed: writable only inside <workspaceRoot>/<managedDir>/**;
 * - user: managed domain ∪ <scriptsRoot>/** (requires the user to explicitly
 *   enable `kbengine.infer.sourceWrite=user`; default is managed).
 */
export function assertWritable(
  target: string,
  scope: SourceWriteScope,
  workspaceRoot: string,
  managedDir: string,
  scriptsRoot: string
): WriteScopeDecision {
  const managedRoot = path.join(workspaceRoot, managedDir);
  if (isInside(managedRoot, target)) {
    return { allowed: true };
  }
  if (scope === SOURCE_WRITE_SCOPE_USER && isInside(scriptsRoot, target)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason:
      scope === SOURCE_WRITE_SCOPE_MANAGED
        ? `write denied outside managed dir (${managedDir}/): ${target}`
        : `write denied outside managed dir (${managedDir}/) and scripts root: ${target}`
  };
}

// ---------------------------------------------------------------------------
// Binary discovery: setting > PATH > pipx default location.
// ---------------------------------------------------------------------------

export interface PyreflyDiscoveryDeps {
  exists: (absPath: string) => boolean;
  /** PATH environment variable string (wiring layer passes process.env.PATH; tests inject) */
  envPath?: string;
  /** User home directory (pipx default location ~/.local/bin) */
  homeDir?: string;
  /**
   * Windows user profile (process.env.USERPROFILE). HOME is usually unset on
   * Windows, and pipx's default bin dir hangs off USERPROFILE there — without
   * this fallback the pipx-installed pyrefly is never discovered on Windows
   * and the whole infer pipeline reports not-found (2026-12-02 user report:
   * pyrefly never seemed to run on the Windows machine).
   */
  userProfileDir?: string;
}

const PYREFLY_BINARY = 'pyrefly';
const PYREFLY_WINDOWS_BINARY = 'pyrefly.exe';

/** Discover the absolute path of the pyrefly executable; returns null when not found (feature degrades without an error) */
export function discoverPyrefly(settingPath: unknown, deps: PyreflyDiscoveryDeps): string | null {
  if (typeof settingPath === 'string' && settingPath.trim() !== '') {
    const candidate = settingPath.trim();
    return deps.exists(candidate) ? candidate : null;
  }
  const pathEnv = deps.envPath ?? '';
  const names = pathEnv.includes(';') ? [PYREFLY_WINDOWS_BINARY, PYREFLY_BINARY] : [PYREFLY_BINARY];
  for (const dir of pathEnv.split(path.delimiter).filter(segment => segment !== '')) {
    for (const name of names) {
      // WIN-3: join per directory style -- POSIX dirs (leading /) keep /,
      // win drive letters take the platform path; otherwise win32 joins
      // /usr/local/bin into \usr\local\bin, mismatching the probe.
      const candidate = pathApiFor(dir).join(dir, name);
      if (deps.exists(candidate)) {
        return candidate;
      }
    }
  }
  // pipx default location under each home directory: HOME covers POSIX,
  // USERPROFILE covers Windows (where HOME is typically unset). Binary names
  // follow the same ';'-delimiter heuristic as the PATH scan above, so the
  // Windows form also tries pyrefly.exe.
  const homeNames = pathEnv.includes(';')
    ? [PYREFLY_WINDOWS_BINARY, PYREFLY_BINARY]
    : [PYREFLY_BINARY];
  const homeDirs = [deps.homeDir, deps.userProfileDir].filter(
    (dir, index, all): dir is string =>
      typeof dir === 'string' && dir !== '' && all.indexOf(dir) === index
  );
  for (const dir of homeDirs) {
    for (const name of homeNames) {
      const candidate = pathApiFor(dir).join(dir, '.local', 'bin', name);
      if (deps.exists(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Version gate (INFER-VERSION-GATE-001, user order 2026-12-02): old builds
// (e.g. 0.14.0 on the user's intranet machine) predate the stubgen subcommand,
// so stubgen exits non-zero with its stderr swallowed and the user sees a
// silent failure. Discovery now probes `pyrefly --version`; a version below
// the minimum (or unparseable output, treated as unknown) stops the pipeline
// with an explicit upgrade hint instead of a doomed run.
// ---------------------------------------------------------------------------

/** stubgen first shipped in 1.2.0; anything older cannot run the pipeline. */
export const MIN_PYREFLY_VERSION = '1.2.0';

/**
 * Windows-only floor (PYREFLY-WIN37 root-cause revision, user order
 * 2026-12-04): pyrefly 1.5.1's Windows stubgen builds the output directory
 * tree, exits 0 from every batch, and writes no `.pyi` — a false green that
 * `--version` probing cannot see, because that binary answers `--version`
 * fine. Fixed upstream in 1.5.2, verified by the user on a real Windows
 * workspace (d:/jizhan/jizhan-server, an assets path containing spaces,
 * `--python-version 3.7`). Other platforms keep the 1.2.0 floor: the bug is
 * Windows-specific.
 */
export const MIN_PYREFLY_VERSION_WINDOWS = '1.5.2';

/** The stubgen floor for a platform: 1.5.2 on win32 (the 1.5.1 false-green
 * fix), 1.2.0 everywhere else. */
export function minPyreflyVersion(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? MIN_PYREFLY_VERSION_WINDOWS : MIN_PYREFLY_VERSION;
}

/** First `x.y.z` in `pyrefly --version` output; null when neither stream has
 * a semver. K-INFER-VERSION-GATE-002: wrapper scripts and self-installed
 * binaries often banner on stderr, so stdout wins and stderr is the fallback. */
export function parsePyreflyVersion(stdout: string, stderr = ''): string | null {
  const semver = /\b\d+\.\d+\.\d+\b/;
  const match = semver.exec(stdout) ?? semver.exec(stderr);
  return match ? match[0] : null;
}

export type PyreflyStubgenCapabilityName = 'check-unannotated-defs' | 'infer-return-types';

export interface PyreflyStubgenCapabilities {
  binaryPath: string;
  version: string;
  supported: ReadonlySet<PyreflyStubgenCapabilityName>;
  unsupported: readonly PyreflyStubgenCapabilityName[];
  probeError?: string;
  cached: boolean;
}

const STUBGEN_CAPABILITY_FLAGS: readonly PyreflyStubgenCapabilityName[] = [
  'check-unannotated-defs',
  'infer-return-types'
];
const stubgenCapabilityCache = new Map<string, Omit<PyreflyStubgenCapabilities, 'cached'>>();

function stubgenCapabilityCacheKey(binaryPath: string, version: string): string {
  const normalizedPath = process.platform === 'win32' ? path.resolve(binaryPath).toLowerCase() : path.resolve(binaryPath);
  return `${normalizedPath}\0${version}`;
}

/** Parse only actual option declarations; mentions in explanatory help text do not imply support. */
export function parsePyreflyStubgenCapabilities(helpText: string): Set<PyreflyStubgenCapabilityName> {
  const supported = new Set<PyreflyStubgenCapabilityName>();
  for (const flag of STUBGEN_CAPABILITY_FLAGS) {
    const declaration = new RegExp(`^\\s*--${flag}(?:[\\s=\\[<]|$)`, 'm');
    if (declaration.test(helpText)) { supported.add(flag); }
  }
  return supported;
}

/**
 * Probe and memoize the two inference flags by canonical binary path and exact
 * version. The help command is deliberately separate from stubgen so callers
 * can report a one-time downgrade before deciding which arguments to pass.
 */
export async function probePyreflyStubgenCapabilities(
  binaryPath: string,
  version: string,
  spawn: SpawnFn
): Promise<PyreflyStubgenCapabilities> {
  const key = stubgenCapabilityCacheKey(binaryPath, version);
  const cached = stubgenCapabilityCache.get(key);
  if (cached) { return { ...cached, cached: true }; }

  let supported = new Set<PyreflyStubgenCapabilityName>();
  let probeError: string | undefined;
  try {
    const result = await spawn(binaryPath, ['stubgen', '--help'], {});
    supported = parsePyreflyStubgenCapabilities(`${result.stdout}\n${result.stderr}`);
    if (result.code !== 0) { probeError = `stubgen --help exited with code ${result.code}`; }
  } catch (error) {
    probeError = `stubgen --help probe failed: ${String(error)}`;
  }
  const unsupported = STUBGEN_CAPABILITY_FLAGS.filter(flag => !supported.has(flag));
  const value = { binaryPath, version, supported, unsupported, ...(probeError ? { probeError } : {}) };
  stubgenCapabilityCache.set(key, value);
  return { ...value, cached: false };
}

export function resetPyreflyStubgenCapabilityCacheForTests(): void {
  stubgenCapabilityCache.clear();
}

/**
 * Three-component numeric compare. null (unknown version) is treated as
 * insufficient — an unparsable binary gets the same upgrade hint, never a
 * silent attempt at stubgen.
 */
export function isPyreflyVersionSufficient(version: string | null, min: string = MIN_PYREFLY_VERSION): boolean {
  if (version === null) {
    return false;
  }
  const actual = version.split('.').map(part => Number.parseInt(part, 10));
  const floor = min.split('.').map(part => Number.parseInt(part, 10));
  if (actual.length !== 3 || floor.length !== 3 || actual.some(part => Number.isNaN(part))) {
    return false;
  }
  for (let index = 0; index < 3; index++) {
    if (actual[index] !== floor[index]) {
      return actual[index]! > floor[index]!;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Interpreter-provenance warning (PYREFLY-WIN37, user report 2026-12-04): the
// stubgen pipeline ran six batches, every batch exited 0, and no .pyi file
// appeared — the binary lived at ...\Python\Python37\Scripts\pyrefly.exe.
// pyrefly requires python >= 3.8 on PyPI, so pip cannot have installed it
// under that interpreter: the path is still an unproven-provenance signal,
// kept as a warning. The empty output itself was root-caused later and is NOT
// a broken binary — pyrefly 1.5.1's Windows stubgen writes no .pyi while
// exiting 0 from every batch (fixed in 1.5.2, see MIN_PYREFLY_VERSION_WINDOWS
// above). Either way the lesson stands: exit 0 is not output proof, so the
// pipeline warns on the path instead of silently trusting the exit code.
// ---------------------------------------------------------------------------

/** pyrefly's PyPI floor: `requires-python >= 3.8`. */
export const MIN_PYREFLY_INTERPRETER_MAJOR = 3;
export const MIN_PYREFLY_INTERPRETER_MINOR = 8;

/**
 * The pythonXY version directory embedded in the binary path, e.g.
 * `...\Python37\Scripts\pyrefly.exe` -> {major: 3, minor: 7}. Only matches a
 * path segment of the exact `python<digit><digits>` form followed by a
 * separator, so `python3`, `python.exe`, `python3.14` (site-packages layouts)
 * and names like `pypy37` never match.
 */
export function pythonVersionFromBinaryPath(binaryPath: string): { major: number; minor: number } | null {
  const match = /(?:^|[\\/])python(\d)(\d+)(?=[\\/])/i.exec(binaryPath);
  if (!match) {
    return null;
  }
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  if (Number.isNaN(major) || Number.isNaN(minor)) {
    return null;
  }
  return { major, minor };
}

/** True when the path names a python install older than the pyrefly floor. */
export function isPyreflyPathOnUnsupportedPython(binaryPath: string): boolean {
  const version = pythonVersionFromBinaryPath(binaryPath);
  if (!version) {
    return false;
  }
  return version.major < MIN_PYREFLY_INTERPRETER_MAJOR
    || (version.major === MIN_PYREFLY_INTERPRETER_MAJOR && version.minor < MIN_PYREFLY_INTERPRETER_MINOR);
}

/**
 * Best-effort auto-install when the binary is missing entirely (user ruling
 * 2026-12-02: install first, warn only when installation fails). Windows
 * falls back to `python -m pip` because a bare `pip` is often missing from
 * PATH there. Returns true only when a spawn reports exit code 0.
 */
export async function autoInstallPyrefly(
  spawn: SpawnFn,
  isWindows: boolean = process.platform === 'win32'
): Promise<boolean> {
  const direct = await spawn('pip', ['install', 'pyrefly'], {});
  if (direct.code === 0) {
    return true;
  }
  if (!isWindows) {
    return false;
  }
  const fallback = await spawn('python', ['-m', 'pip', 'install', 'pyrefly'], {});
  return fallback.code === 0;
}

// ---------------------------------------------------------------------------
// Manual offline install hints (INFER-VERSION-GATE-001 follow-up, user order
// 2026-12-02): intranet machines may have no working pip at all, so failure
// texts carry the official binary URL for the running platform. Asset names
// are the real facebook/pyrefly release assets (gh api, tag 1.5.1,
// 2026-12-02); the version pinned into the URL is the gate floor
// (MIN_PYREFLY_VERSION) — the newest tag is unknowable offline, and the
// floor's artifacts are known to pass the gate.
// ---------------------------------------------------------------------------

/** Real asset names per platform key (facebook/pyrefly release assets). */
export const PLATFORM_ASSETS: Readonly<Record<string, string>> = {
  'windows-x86_64': 'pyrefly-windows-x86_64.zip',
  'windows-arm64': 'pyrefly-windows-arm64.zip',
  'linux-x86_64': 'pyrefly-linux-x86_64.tar.gz',
  'linux-arm64': 'pyrefly-linux-arm64.tar.gz',
  'macos-arm64': 'pyrefly-macos-arm64.tar.gz',
  'darwin-x86_64': 'pyrefly-macos-x86_64.tar.gz'
};

/** Always-current landing page listing every release asset. */
export const PYREFLY_RELEASES_PAGE = 'https://github.com/facebook/pyrefly/releases/latest';

/** Map process.platform/arch onto a PLATFORM_ASSETS key; null when unsupported. */
export function currentPlatformAssetKey(platform: string, arch: string): string | null {
  if (platform === 'win32') {
    return arch === 'arm64' ? 'windows-arm64' : 'windows-x86_64';
  }
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'macos-arm64' : 'darwin-x86_64';
  }
  if (platform === 'linux') {
    return arch === 'arm64' ? 'linux-arm64' : 'linux-x86_64';
  }
  return null;
}

export interface PyreflyManualDownloadUrls {
  /** Platform binary asset (tarball/zip) of the given release tag. */
  assetUrl: string;
  /** Checksum sidecar sitting next to the asset in the same release. */
  sha256Url: string;
  /** PyPI wheel page as the offline alternative. */
  pypiUrl: string;
  /** Release list page (always points at the newest tag). */
  releasesPage: string;
}

/** Build the offline-install URL set for one platform at one release tag. */
export function pyreflyManualDownloadUrls(version: string, platformKey: string): PyreflyManualDownloadUrls | null {
  const asset = PLATFORM_ASSETS[platformKey];
  if (!asset) {
    return null;
  }
  const base = `https://github.com/facebook/pyrefly/releases/download/${version}`;
  return {
    assetUrl: `${base}/${asset}`,
    sha256Url: `${base}/${asset}.sha256`,
    pypiUrl: `https://pypi.org/project/pyrefly/${version}/#files`,
    releasesPage: PYREFLY_RELEASES_PAGE
  };
}

// ---------------------------------------------------------------------------
// Argument construction.
// ---------------------------------------------------------------------------

/**
 * `pyrefly infer --python-version <v> --search-path <stubs>... <targetDir>`
 * (target Python 3.7 is the KBEngine embedded interpreter version;
 * search-path feeds def ground truth).
 */
// ---------------------------------------------------------------------------
// Execution (wiring layer injects spawn; tests do not depend on a real pyrefly).
// ---------------------------------------------------------------------------

export interface SpawnResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number; signal?: AbortSignal }
) => Promise<SpawnResult>;

export type PyreflyRunStatus = 'ran' | 'ran-with-errors' | 'not-found';

export interface PyreflyRunOutcome {
  status: PyreflyRunStatus;
  /** Process exit code (absent for not-found) */
  code?: number;
  /** stderr summary when the exit code is non-zero (for diagnostics) */
  stderr?: string;
}
