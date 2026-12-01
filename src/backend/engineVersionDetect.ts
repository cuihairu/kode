/**
 * KB-VER-004 version auto-detect: read the version marker from the engine install directory
 * (version.h single macro legacy | kbeversion.h three macros 2.5.10+) and suggest a
 * kbengine.engineVersion value to the user.
 *
 * Suggest only, never modify user settings automatically (written only when the user clicks
 * "Settings"). The detection face shares its source with the engineCompatibility/extension
 * drift check (findEngineRoot + readEngineVersionMarker); measured on the fork tree,
 * kbeversion.h reports 2.5.10 and the repo has no res/version file, so the version macros are
 * the authoritative marker face. Any missing/malformed marker -> null; a version value is
 * never invented.
 */
import { normalizeEngineVersion } from '../engineVersion';

/** Detection dependency injection face (pure function; fs is injected by the wiring layer for unit tests). */
export interface EngineVersionDetectorDeps {
  /** Walk up from the starting directory to find the engine root (same criteria as engineCompatibility.findEngineRoot). */
  findRoot(startDirectory: string, explicitRoot?: string): string | null;
  /** Read the version macros of the engine root (same criteria as readEngineVersionMarker); null = unknown. */
  readMarker(engineRoot: string): string | null;
}

/** One successful detection: version marker + matched engine root (the root serves later diagnostics/navigation). */
export interface EngineVersionDetection {
  version: string;
  engineRoot: string;
}

/**
 * Detect the engine version marker over the workspace root sequence. explicitRoot wins first
 * (settings/profile explicit root); with multiple roots the first hit returns; all miss -> null.
 */
export function detectEngineVersionMarker(
  workspaceRoots: string[],
  explicitEngineRoot: string | undefined,
  deps: EngineVersionDetectorDeps
): EngineVersionDetection | null {
  for (const root of workspaceRoots) {
    const engineRoot = deps.findRoot(root, explicitEngineRoot);
    if (!engineRoot) continue;
    const version = deps.readMarker(engineRoot);
    if (version) return { version, engineRoot };
  }
  return null;
}

/** Suggestion decision: whether a prompt is worthwhile (and what value to show). */
export type EngineVersionSuggestion =
  | { kind: 'none'; reason: 'no-marker' | 'matches' | 'dismissed' }
  | { kind: 'suggest'; version: string };

/**
 * Suggest only when "a marker was detected AND marker != current setting AND this marker value
 * has not been ignored". The current setting is normalized (fault tolerant: non-string / empty
 * after trim falls back to the default) and compared against the ignored value as the same
 * version -- the ignore is recorded per "detected version value", so a changed version can be
 * suggested again.
 */
export function engineVersionSuggestion(
  currentSetting: string,
  detected: EngineVersionDetection | null,
  dismissedVersion: string | undefined
): EngineVersionSuggestion {
  if (!detected) return { kind: 'none', reason: 'no-marker' };
  if (detected.version === normalizeEngineVersion(currentSetting)) {
    return { kind: 'none', reason: 'matches' };
  }
  if (dismissedVersion === detected.version) return { kind: 'none', reason: 'dismissed' };
  return { kind: 'suggest', version: detected.version };
}
