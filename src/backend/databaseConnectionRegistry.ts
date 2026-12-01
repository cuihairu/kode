/**
 * Read-only database connection selection per profile (IDE-DB-001): connection configuration and query result
 * caches are both isolated with profileId as the primary key -- after switching projects the new profile reads its own
 * configuration and never reuses another profile's connection configuration (never selected = honestly null, no fallback to a
 * neighbour); the result cache stores each profile's results for the same SQL separately, and expiry/cache clearing
 * only affect the target profile. Connection configuration persists through injected load/save (workspaceState face, read back
 * per profile after restart); the result cache is session-level (not on disk, stale results never pass as new
 * queries). The actual connection and the read-only whitelist go through the existing databaseDrift face; this module only
 * owns the isolation of "which profile uses which configuration/cache".
 */

export interface DatabaseConnectionRegistryDeps {
  now(): number;
  /** Persistence read (workspaceState-like); without it, pure session */
  load?(): unknown;
  save?(data: unknown): void;
}

export interface DatabaseConnectionConfigSnapshot {
  host: string;
  port: number;
  user?: string;
  database?: string;
  /**
   * Backend kind (KODE-REDIS-UI-001): default follows the existing mysql criteria; for redis the database
   * field means the SELECT index (engine <databaseName>, default "0") and auth is the AUTH password.
   */
  backend?: 'mysql' | 'redis';
  /** redis AUTH password (engine <auth.password>; connection element only, never echoed). */
  auth?: string;
  /** redis database index (engine <databaseName> parsed as a number; default 0). */
  dbIndex?: number;
}

interface RegistryPayload {
  connections: Record<string, DatabaseConnectionConfigSnapshot>;
}

const isConfigSnapshot = (value: unknown): value is DatabaseConnectionConfigSnapshot => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate.host === 'string' && typeof candidate.port === 'number';
};

/** Connection configuration ledger: profileId -> that profile's own configuration snapshot */
export class DatabaseConnectionRegistry {
  private readonly now: () => number;
  private readonly load?: () => unknown;
  private readonly save?: (data: unknown) => void;
  private readonly connections = new Map<string, DatabaseConnectionConfigSnapshot>();

  constructor(deps: DatabaseConnectionRegistryDeps) {
    this.now = deps.now;
    this.load = deps.load;
    this.save = deps.save;
    const payload = this.load?.();
    if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
      const connections = (payload as RegistryPayload).connections;
      if (typeof connections === 'object' && connections !== null) {
        for (const [profileId, config] of Object.entries(connections)) {
          if (isConfigSnapshot(config)) {
            this.connections.set(profileId, config);
          }
        }
      }
    }
  }

  /**
   * Select the connection configuration for a profileId: the resolveConfig result becomes that profile's
   * current configuration (re-selecting = overwrite, engine configuration changes take effect); a resolution failure is honestly null and
   * records that the profile has no configuration (no fallback to a neighbour).
   */
  select(
    profileId: string,
    resolveConfig: () => DatabaseConnectionConfigSnapshot | null
  ): DatabaseConnectionConfigSnapshot | null {
    const config = resolveConfig();
    if (config === null) {
      this.connections.delete(profileId);
    } else {
      this.connections.set(profileId, config);
    }
    this.save?.({ connections: Object.fromEntries(this.connections) });
    return this.getActive(profileId);
  }

  /** That profile's configuration; never selected / resolution failed before = null (never a neighbour's) */
  getActive(profileId: string): DatabaseConnectionConfigSnapshot | null {
    return this.connections.get(profileId) ?? null;
  }
}

export interface CachedQueryResult {
  /**
   * Column info: the interpretation fields (nullable/defaultValue/key) are optionally kept -- since IDE-REV-015
   * the cache travels with real query round trips; dropping these fields would make the second interpretation inconsistent with the first query, so they are carried.
   */
  columns: Array<{
    name: string;
    type: string;
    nullable?: boolean;
    defaultValue?: unknown;
    key?: string;
  }>;
  rows: Array<Record<string, unknown>>;
}

interface CacheEntry {
  result: CachedQueryResult;
  expiresAt: number;
}

/** Default TTL of query results (ms): expired results no longer hit; stale results never pass as new queries */
export const DEFAULT_QUERY_RESULT_TTL_MS = 30_000;

/**
 * Result cache: profileId -> connection identity -> SQL -> result, session-level (expired TTL no longer hits).
 *
 * IDE-AUD-008 two-dimensional hardening (F10):
 * - the key contains the connection identity (host/port/user/database) -- after the effective identity of the same profile's configuration changes,
 *   the same SQL no longer hits the old connection's cache (old results do not pass as the new connection);
 * - generation guard -- the invalidation face (clearProfile/invalidateProfile) advances that profile's generation and clears the buckets;
 *   a query captures the generation at start, and a mismatched generation at write-back time (an old connection arriving late after invalidation) is rejected,
 *   not re-polluting the new generation.
 */
export class DatabaseQueryResultCache {
  private readonly now: () => number;
  private readonly byProfile = new Map<string, Map<string, Map<string, CacheEntry>>>();
  private readonly generations = new Map<string, number>();

  constructor(deps: Pick<DatabaseConnectionRegistryDeps, 'now'>) {
    this.now = deps.now;
  }

  get(profileId: string, sql: string, identity: string): CachedQueryResult | undefined {
    const entry = this.byProfile.get(profileId)?.get(identity)?.get(sql);
    if (!entry) {
      return undefined;
    }
    if (this.now() > entry.expiresAt) {
      this.byProfile.get(profileId)?.get(identity)?.delete(sql);
      return undefined;
    }
    return entry.result;
  }

  /**
   * Write; returning false = rejected (generation carried and does not match the current one -- an old connection arriving late).
   * Writes without a generation (callers not wired to generations) land in the bucket as usual.
   */
  set(
    profileId: string,
    sql: string,
    result: CachedQueryResult,
    options: { identity: string; ttlMs?: number; generation?: number }
  ): boolean {
    if (options.generation !== undefined && options.generation !== (this.generations.get(profileId) ?? 0)) {
      return false;
    }
    let byIdentity = this.byProfile.get(profileId);
    if (!byIdentity) {
      byIdentity = new Map();
      this.byProfile.set(profileId, byIdentity);
    }
    let bySql = byIdentity.get(options.identity);
    if (!bySql) {
      bySql = new Map();
      byIdentity.set(options.identity, bySql);
    }
    bySql.set(sql, { result, expiresAt: this.now() + (options.ttlMs ?? DEFAULT_QUERY_RESULT_TTL_MS) });
    return true;
  }

  /** A profile's current generation (captured at query start, compared at write-back; advanced by the invalidation face) */
  generationOf(profileId: string): number {
    return this.generations.get(profileId) ?? 0;
  }

  /**
   * Invalidate a profile's cache: advance the generation + clear all of that profile's identity buckets. A late old-generation
   * write-back (set carrying an old generation) is rejected, not re-polluting the new generation. Neighbour profiles untouched.
   */
  invalidateProfile(profileId: string): void {
    this.generations.set(profileId, (this.generations.get(profileId) ?? 0) + 1);
    this.byProfile.delete(profileId);
  }

  /** Clear only the target profile's cache, neighbours untouched (invalidation face, advances the generation) */
  clearProfile(profileId: string): void {
    this.invalidateProfile(profileId);
  }
}
