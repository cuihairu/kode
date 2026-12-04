/**
 * Project profile identity (IDE-PRJ-001): a profile = one assets-root +
 * engine-root combination plus a display name. One workspace can hold several
 * combinations, each with its own persistent stable ID — the ID is assigned
 * exactly once at creation (randomUUID); afterwards every read/rename/root
 * change keys on the ID. The display name is never the primary key (two
 * same-named profiles coexist; renaming never loses identity), and identity
 * does not drift when the combination's paths change. Persistence goes
 * through workspaceState (Memento, per-workspace disk), so IDs read back
 * intact after a restart; a minimal assembly context (no workspaceState)
 * degrades to in-session memory: the feature works, it just does not survive
 * a restart.
 */

import { randomUUID } from 'crypto';
import type * as vscode from 'vscode';
import { normalizeReloadChannelConfig, type ReloadChannelConfig } from './backend/hotReloadTransport';

/** One profile record: identity is the id; every other field is mutable */
export interface ProjectProfile {
  /** Stable ID: assigned once at creation, persisted, independent of display-name/path changes */
  readonly id: string;
  displayName: string;
  assetsRoot: string;
  engineRoot: string;
  /** Python interpreter path (IDE-PRJ-004); null = missing (recorded as-is, never fabricated) */
  interpreterPath: string | null;
  /** Interpreter provenance (setting/path/missing), recorded alongside the path */
  interpreterSource: string;
  /**
 * Deployment-grade hot-reload channel (IDE-HOT-102, design §5.1): the
 * hotReload section hanging off this profile (channel choice + params).
 * undefined = unconfigured; sending falls back to the existing
 * kbengine.hotReload.actionName quick-action channel (behavior identical to
 * the status quo). Persistence read-back is validated through
 * normalizeReloadChannelConfig; malformed shapes are faithfully treated as
 * unconfigured.
 */
  hotReload?: ReloadChannelConfig;
}

export type ProjectProfilePatch = Partial<Omit<ProjectProfile, 'id'>>;

/** Create input: interpreter fields may be omitted (omission is recorded as missing) */
export type ProjectProfileInput = Omit<ProjectProfile, 'id' | 'interpreterPath' | 'interpreterSource'> & {
  interpreterPath?: string | null;
  interpreterSource?: string;
};

/** workspaceState persistence key (v1: a new key on structural change; old shapes are not migrated) */
export const PROJECT_PROFILES_STATE_KEY = 'kbengine.projectProfiles.v1';

/**
 * Persistence payload validation + normalization: a record missing any of
 * the four base fields is corrupt and skipped whole; the interpreter fields
 * were added after IDE-PRJ-004, so old records without them normalize to
 * missing (null/'missing') instead of being dropped (identity predates the
 * fields; fields are backward compatible).
 */
function normalizeProfileEntry(value: unknown): ProjectProfile | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    record.id.length === 0 ||
    typeof record.displayName !== 'string' ||
    typeof record.assetsRoot !== 'string' ||
    typeof record.engineRoot !== 'string'
  ) {
    return null;
  }
  const interpreterPath =
    typeof record.interpreterPath === 'string' ? record.interpreterPath : null;
  const interpreterSource =
    typeof record.interpreterSource === 'string' ? record.interpreterSource : 'missing';
  // IDE-HOT-102: the hotReload section was added later; old records lack it (undefined = unconfigured, falls back
  // to the actionName channel); when present it is normalized through channel-config validation, and a malformed section is faithfully treated as unconfigured (no guessing).
  const hotReload = normalizeReloadChannelConfig(record.hotReload);
  return {
    id: record.id,
    displayName: record.displayName,
    assetsRoot: record.assetsRoot,
    engineRoot: record.engineRoot,
    interpreterPath,
    interpreterSource,
    ...(hotReload ? { hotReload } : {})
  };
}

/** Unified read face: read the persistence layer when a memento exists, otherwise in-session memory (minimal assembly context) */
function readProfiles(memento: vscode.Memento | undefined, session: ProjectProfile[]): ProjectProfile[] {
  if (!memento) {
    return session;
  }
  const raw = memento.get<unknown>(PROJECT_PROFILES_STATE_KEY);
  return Array.isArray(raw)
    ? raw.map(normalizeProfileEntry).filter((profile): profile is ProjectProfile => profile !== null)
    : [];
}

export class ProjectProfileStore {
  /** In-session memory when no memento exists (mutually exclusive with the memento; see readProfiles) */
  private readonly sessionProfiles: ProjectProfile[] = [];

  constructor(private readonly memento?: vscode.Memento) {}

  list(): ProjectProfile[] {
    return readProfiles(this.memento, this.sessionProfiles).map(profile => ({ ...profile }));
  }

  get(id: string): ProjectProfile | null {
    const found = readProfiles(this.memento, this.sessionProfiles).find(profile => profile.id === id);
    return found ? { ...found } : null;
  }

  /** Create a profile: assign the stable ID, then persist the whole table (re-roll the ID on an idempotency key clash) */
  async create(input: ProjectProfileInput): Promise<ProjectProfile> {
    const profiles = readProfiles(this.memento, this.sessionProfiles);
    let id = randomUUID();
    while (profiles.some(profile => profile.id === id)) {
      id = randomUUID();
    }
    const created: ProjectProfile = {
      id,
      displayName: input.displayName,
      assetsRoot: input.assetsRoot,
      engineRoot: input.engineRoot,
      interpreterPath: input.interpreterPath ?? null,
      interpreterSource: input.interpreterSource ?? 'missing',
      // KR-AUD-66: create input carries the hotReload section too (the literal used to miss the copy,
      // so a channel configured on the create path was silently lost; only the update/saveHotReload paths could land it)
      ...(input.hotReload ? { hotReload: input.hotReload } : {})
    };
    await this.persist([...profiles, created]);
    return { ...created };
  }

  /** Update mutable fields by ID: identity untouched; returns null for an unknown ID (never silently creates) */
  async update(id: string, patch: ProjectProfilePatch): Promise<ProjectProfile | null> {
    const profiles = readProfiles(this.memento, this.sessionProfiles);
    const index = profiles.findIndex(profile => profile.id === id);
    if (index < 0) {
      return null;
    }
    const updated: ProjectProfile = { ...profiles[index], ...patch, id };
    profiles[index] = updated;
    await this.persist(profiles);
    return { ...updated };
  }

  /**
 * Save roots and engine path per profile (IDE-PRJ-002): only the target
 * record's path fields move; identity and every other field stay put. The
 * whole table is persisted so other profile records stay byte-identical —
 * after a restart (a fresh store over the same memento) both profiles' root
 * paths still read back independently. Unknown ID returns null; never
 * silently creates.
 */
  async saveRoots(id: string, roots: { assetsRoot?: string; engineRoot?: string }): Promise<ProjectProfile | null> {
    return this.update(id, roots);
  }

  /**
 * Record the Python interpreter and provenance per profile (IDE-PRJ-004):
 * only the two interpreter fields move; identity and root paths stay put.
 * When no interpreter is found, missing is recorded (path=null/
 * source='missing') and no path is fabricated. Unknown ID returns null.
 */
  async saveInterpreter(
    id: string,
    resolution: { interpreterPath: string | null; interpreterSource: string }
  ): Promise<ProjectProfile | null> {
    return this.update(id, resolution);
  }

  /**
 * Save the hot-reload channel config per profile (IDE-HOT-102): only the
 * hotReload field moves; identity and every other field stay put.
 * undefined = clear the channel (falls back to the existing actionName
 * channel). Unknown ID returns null; never silently creates.
 */
  async saveHotReload(id: string, config: ReloadChannelConfig | undefined): Promise<ProjectProfile | null> {
    return this.update(id, config === undefined ? { hotReload: undefined } : { hotReload: config });
  }

  /** Delete by ID: returns whether a record was actually deleted */
  async remove(id: string): Promise<boolean> {
    const profiles = readProfiles(this.memento, this.sessionProfiles);
    const remaining = profiles.filter(profile => profile.id !== id);
    if (remaining.length === profiles.length) {
      return false;
    }
    await this.persist(remaining);
    return true;
  }

  private async persist(profiles: ProjectProfile[]): Promise<void> {
    if (this.memento) {
      await this.memento.update(PROJECT_PROFILES_STATE_KEY, profiles);
      return;
    }
    this.sessionProfiles.length = 0;
    this.sessionProfiles.push(...profiles);
  }
}
