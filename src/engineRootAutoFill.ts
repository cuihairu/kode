/**
 * Engine root auto-fill for the active profile (2026-11-18 P0 reported by the user in person:
 * "after kode scans it says engine missing, engine root not recorded").
 *
 * Root cause: when the profile's recorded engineRoot is an empty string, profileHealth always reports
 * engine-missing "engine root not recorded (engine face not recognised)", while the detection capability
 * (engine root detection, dual marker) and the persistence interface (saveRoots) already existed --
 * nobody had wired them together.
 *
 * Discipline (inspection sheet fault A):
 * - done once at startup only, low-frequency and idempotent, no file watchers (the engine tree does not
 *   change frequently in the workspace);
 * - a non-empty recorded value -> no re-detection (user-entered values are not overwritten);
 * - the explicit configuration kbengine.engineRoot takes precedence over auto-detection;
 * - detection miss -> **do not write** (honestly stays missing, no fabricated path), engine-missing is still
 *   reported as usual.
 *
 * Semantics migration (2026-11-24 user order): the engineRoot semantics changed from "the repository root
 * of kbe" to "the kbe directory itself (engine install root)"; identity anchor = <root>/res/server/kbengine_defaults.xml.
 * Repository roots recorded under the old semantics necessarily fail the new anchor -- only this one
 * case is allowed to migrate: the recorded value fails the identity anchor and exactly one of its
 * **unique** first-level children passes -> step down and write; zero hits / multiple hits (ambiguity)
 * write nothing, keep the original value and let the health/version faces degrade honestly. This is not
 * re-detection (legitimate recorded values are untouched); it is a one-time step-down that preserves the
 * user's intent under a field semantics change.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ProjectProfileStore } from './projectProfiles';
import { resolveActiveProfile } from './activeProfile';
import { findEngineRootInDefaultPlaces } from './backend/engineCompatibility';
import { hasEngineTreeMarker } from './backend/engineApiMetadata';

export interface EngineRootAutoFillResult {
  /** Whether the active profile still lacks an engine root (false = filled successfully this time or already recorded) */
  readonly stillMissing: boolean;
  /** The engine root written this time; not written -> null */
  readonly recorded: string | null;
}

/** Explicit > auto-detection: an already recorded engine root is left as is (idempotent, user-entered values not overwritten) */
function keepExisting(root: string): string | null {
  return root.trim() ? root : null;
}

/**
 * Migration of old-semantics recorded values (2026-11-24 semantics revision, see the file header): when the recorded value fails
 * the identity anchor, step down only if exactly one first-level structural child passes; returns null when already
 * compliant (no migration needed), and null on zero/multiple hits (missing is honest, ambiguity is not guessed).
 */
export function migrateLegacyEngineRoot(root: string): string | null {
  const trimmed = root.trim();
  if (!trimmed) {
    return null;
  }
  const exists = (probe: string): boolean => fs.existsSync(probe);
  if (hasEngineTreeMarker(trimmed, exists)) {
    return null;
  }
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = fs.readdirSync(trimmed, { withFileTypes: true });
  } catch {
    return null;
  }
  const hits = entries
    .filter(entry => entry.isDirectory())
    .map(entry => path.join(trimmed, entry.name))
    .filter(dir => hasEngineTreeMarker(dir, exists));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Sibling directory name scanning has been abolished (2026-11-23 user order: the engine root is looked for by default in only two
 * places -- a kbe engine tree under the current directory or under the parent directory; if neither, prompt the user to
 * configure). Detection uniformly goes through findEngineRootInDefaultPlaces (the same two-place criteria as the
 * wizard/configuration chain), with no more multi-level upward recursion and no more guessing siblings by directory name;
 * a miss honestly stays missing and engine-missing is still reported.
 */
function probeEngineRoot(
  assetsRoot: string,
  explicitRoot?: string
): string | null {
  if (explicitRoot) {
    return hasEngineTreeMarker(explicitRoot, probe => fs.existsSync(probe))
      ? explicitRoot
      : null;
  }
  return findEngineRootInDefaultPlaces(assetsRoot);
}

/**
 * Active profile engine root empty -> detect the default two places (a kbe engine tree under the current directory / the parent
 * directory, 2026-11-23 user order); on a hit, persist through saveRoots and refresh the snapshot that resolveActiveProfile
 * reads; on a miss, write nothing. No active profile / no assetsRoot -> honestly returns stillMissing.
 */
export async function ensureActiveProfileEngineRoot(
  memento: vscode.Memento | undefined,
  deps: {
    readonly probeEngineRootFn?: (assetsRoot: string, explicitRoot?: string) => string | null;
    /** Explicitly configured engine root (kbengine.engineRoot); unreadable -> '' */
    readonly explicitEngineRoot?: () => string;
  } = {}
): Promise<EngineRootAutoFillResult> {
  const probe = deps.probeEngineRootFn ?? probeEngineRoot;
  const explicitOf = deps.explicitEngineRoot ?? (() =>
    vscode.workspace.getConfiguration('kbengine').get<string>('engineRoot', '')
  );

  const profile = resolveActiveProfile(memento);
  if (!profile) {
    return { stillMissing: true, recorded: null };
  }
  const kept = keepExisting(profile.engineRoot);
  if (kept) {
    // semantics migration: an old-semantics recorded value fails the new identity anchor and the unique structural child exists -> step down and write
    const migrated = migrateLegacyEngineRoot(kept);
    if (!migrated) {
      return { stillMissing: false, recorded: null };
    }
    const moved = await new ProjectProfileStore(memento).saveRoots(profile.id, { engineRoot: migrated });
    return moved ? { stillMissing: false, recorded: migrated } : { stillMissing: true, recorded: null };
  }
  if (!profile.assetsRoot) {
    // joining onto an empty base yields a relative path and would misprobe with the process cwd (same criteria as ensureDefaultProfile)
    return { stillMissing: true, recorded: null };
  }
  const explicit = explicitOf().trim();
  const found = explicit ? probe(profile.assetsRoot, explicit) : probe(profile.assetsRoot);
  if (!found) {
    return { stillMissing: true, recorded: null };
  }
  const saved = await new ProjectProfileStore(memento).saveRoots(profile.id, { engineRoot: found });
  return saved ? { stillMissing: false, recorded: found } : { stillMissing: true, recorded: null };
}