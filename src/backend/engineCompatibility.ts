import * as fs from 'fs';
import * as path from 'path';

import { hasEngineTreeMarker, readEngineVersionMarker } from './engineApiMetadata';

export interface EngineVersionCheck {
  readonly name: string;
  readonly status: 'ok' | 'warning' | 'error';
  readonly detail: string;
}

export interface EngineCompatibilityReport {
  readonly engineRoot: string | null;
  readonly checks: EngineVersionCheck[];
}

export interface ExtensionCompatibilityTarget {
  readonly displayName: string;
  /** Declared KBEngine engine support matrix (e.g. '^2.5.0'); when not declared the engine compatibility is marked unknown. */
  readonly engines?: string;
  /** VS Code engine requirement (engines.vscode), compared against the extension host version. */
  readonly vscodeEngine: string;
  readonly files: Array<{ relativePath: string; exported: boolean }>;
}

export function findEngineRoot(startDirectory: string, explicitRoot?: string): string | null {
  // Identity acceptance same as src/engineApiMetadata.ts: res/server/kbengine_defaults.xml under the install root
  // (2026-11-24 user order, structural features not directory names); walking up verifies the identity anchor level by
  // level, so a workspace deep inside the engine install root (e.g. <engine>/src/lib/common) hits the install root it belongs to.
  if (explicitRoot) {
    return hasEngineTreeMarker(explicitRoot, probe => fs.existsSync(probe)) ? explicitRoot : null;
  }
  const find = (current: string): string | null => {
    if (hasEngineTreeMarker(current, probe => fs.existsSync(probe))) return current;
    const parent = path.dirname(current);
    return parent === current ? null : find(parent);
  };
  return find(path.resolve(startDirectory));
}

/**
 * Default engine root detection (2026-11-23 user order, two places; 2026-11-24 semantics revision): identity
 * looks at the structural anchor res/server/kbengine_defaults.xml (directory names are not
 * trusted, a renamed kbe is still recognised), and the install location is still searched in only
 * two places --
 *   (1) the starting directory itself is the install root;
 *   (2) one of the starting directory's first-level children is an engine install root (typical: <repo>/assets opened, <repo>/kbe);
 *   (3) one of the parent directory's first-level children is an engine install root (typical: <repo> opened, <repo>/kbe).
 * Several engine install roots hit at the same place -> treated as ambiguous, nothing is written
 * (honestly missing, no guessing); none found -> null, and the caller goes down the "prompt the
 * user to configure" chain (explicit configuration keeps the existing names
 * kbengine.engineRoot / profile engineRoot, no new configuration item). No multi-level upward
 * recursion: recognising "the workspace itself is deep inside the engine tree" is the job of
 * findEngineRoot (engine repo subtree removal / compatibility checks); configuration auto-fill only
 * looks at the two install locations, the two detection faces do not mix.
 */
export function findEngineRootInDefaultPlaces(startDirectory: string): string | null {
  const resolved = path.resolve(startDirectory);
  const exists = (probe: string): boolean => fs.existsSync(probe);
  const engineChildren = (directory: string): string[] => {
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter(entry => entry.isDirectory())
      .map(entry => path.join(directory, entry.name))
      .filter(dir => hasEngineTreeMarker(dir, exists));
  };
  if (hasEngineTreeMarker(resolved, exists)) {
    return resolved;
  }
  const here = engineChildren(resolved);
  if (here.length === 1) {
    return here[0];
  }
  const parent = path.dirname(resolved);
  if (parent === resolved) {
    return null;
  }
  const there = engineChildren(parent);
  return there.length === 1 ? there[0] : null;
}

function readVersionMacro(engineRoot: string): string | null {
  // C-14: legacy single-macro file first, then the 2.5.10+ three-macro file
  // synthesized as major.minor.patch (unknown fallback inside).
  return readEngineVersionMarker(engineRoot, probe => fs.readFileSync(probe, 'utf8'));
}

function parseRange(version: string): [number, number, number] {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(part => Number.parseInt(part, 10) || 0);
  return [major, minor, patch];
}

function satisfies(version: string, range: string): boolean {
  const normalized = range.trim().replace(/^\^/, '').replace(/^>=?\s*/, '');
  const [target, current] = [parseRange(normalized), parseRange(version)];
  for (let index = 0; index < 3; index += 1) {
    if (current[index] !== target[index]) return current[index] > target[index];
  }
  return true;
}

export function checkExtensionCompatibility(
  manifestPath: string,
  engineRoot: string | null,
  target: ExtensionCompatibilityTarget,
  hostVersion?: string
): EngineCompatibilityReport {
  const checks: EngineVersionCheck[] = [];
  let manifest: { version?: string; engines?: string } = {};
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    checks.push({ name: 'manifest', status: 'error', detail: `Unreadable package manifest: ${String(error)}` });
  }

  // R2-F22: the engine version and the host (extension host) version are two different product version domains; never compare them.
  // The engine version is checked against the declared engine support matrix; the host version against the VS Code engine requirement.
  const engineVersion = engineRoot ? readVersionMacro(engineRoot) : null;
  if (!engineRoot || !engineVersion) {
    checks.push({ name: 'engine-version', status: 'warning', detail: 'Engine source not found; compatibility cannot be proven locally.' });
  } else if (!target.engines) {
    checks.push({ name: 'engine-version', status: 'warning', detail: `Engine ${engineVersion}; no engine support matrix declared, compatibility unproven.` });
  } else {
    checks.push({
      name: 'engine-version',
      status: satisfies(engineVersion, target.engines) ? 'ok' : 'warning',
      detail: `Engine ${engineVersion} vs engine support range ${target.engines}.`
    });
  }

  if (hostVersion === undefined) {
    checks.push({ name: 'host-version', status: 'warning', detail: 'Extension host version not provided.' });
  } else {
    checks.push({
      name: 'host-version',
      status: satisfies(hostVersion, target.vscodeEngine) ? 'ok' : 'warning',
      detail: `Extension host ${hostVersion} vs VS Code engine requirement ${target.vscodeEngine}.`
    });
  }

  const bundle = target.files.find(file => file.relativePath === 'out/extension.js');
  checks.push({
    name: 'bundle',
    status: bundle?.exported && fs.existsSync(path.join(path.dirname(manifestPath), 'out/extension.js')) ? 'ok' : 'error',
    detail: bundle?.exported ? 'out/extension.js is packaged.' : 'out/extension.js is missing from the package files.'
  });

  const declaredVersion = String(manifest.version ?? '');
  checks.push({
    name: 'package-version',
    status: /^\d+\.\d+\.\d+$/.test(declaredVersion) ? 'ok' : 'error',
    detail: `package.json version is ${declaredVersion || 'missing'}.`
  });

  return { engineRoot, checks };
}

/**
 * Body of the compatibility check command (R2-F21/IDE-AUD-046): the argument is the extension root
 * directory; internally the manifest file path (package.json) is passed to checkExtensionCompatibility --
 * the production wiring once passed the directory directly, the helper threw EISDIR on
 * fs.readFileSync(directory), and the bundle probe landed above dirname(directory), so even with
 * package.json + out/extension.js present it reported an error.
 */
export function runCompatibilityCheck(
  extensionDir: string,
  engineRoot: string | null,
  target: ExtensionCompatibilityTarget,
  hostVersion?: string
): EngineCompatibilityReport {
  const manifestPath = path.join(extensionDir, 'package.json');
  return checkExtensionCompatibility(manifestPath, engineRoot, target, hostVersion);
}

export function formatEngineCompatibilityReport(report: EngineCompatibilityReport): string {
  return [
    report.engineRoot ? `Engine source: ${report.engineRoot}` : 'Engine source: not found',
    ...report.checks.map(check => `${check.status.toUpperCase()} ${check.name}: ${check.detail}`)
  ].join('\n');
}
