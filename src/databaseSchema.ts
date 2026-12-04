import * as path from 'path';
import * as vscode from 'vscode';
import { tryParseDefDocument } from './backend/defParser';
import { DefParserBudgetError, parseDefDocumentResponsive } from './backend/defParserWorkerHost';
import {
  findEntityDefinitionFile,
  getDefinitionWorkspaceLayout,
  getWorkspaceRootForDocument
} from './definitionWorkspace';
import { resolveDatabaseInterfaceConfig, type DatabaseInterfaceConfig } from './serverConfigMerge';
import { getRootConfigGeneration } from './rootConfigGeneration';
import { readSharedFileSnapshot } from './sharedFileSnapshot';
import type { SharedFileVersionRef } from './sharedFileSnapshot';
import { buildDatabaseTablesInRust } from './backend/databaseSchemaRust';
import { buildSchemaSourcePorts } from './backend/databaseSchemaSource';
import {
  DB_TABLE_PREFIX,
  aliasDigestInMap,
  collectPersistentPropertiesForDefinition,
  dedupeSchemaTargets,
  deriveDatabaseTables,
  normalizePath,
  parseTypeAliasesFromContent,
  parseTypeAliasesFromDocument,
  readTypeAliasesContent,
  resolveEntityHasCell,
  type BuildContext,
  type DatabaseBackend,
  type DatabaseSchemaDerivationInput,
  type DatabaseSchemaDerivationResult,
  type DefSourceRef,
  type ParseDefPhase,
  type SchemaBuildProgress,
  type RuntimeScope,
  type SchemaVersionRef,
  type TypeAliasEntry,
  type PersistentPropertyDescriptor,
  type TableFieldDescriptor,
  type TableSchemaDescriptor
} from './backend/databaseSchemaCore';

export interface DatabaseSchemaSnapshot {
  backend: DatabaseBackend;
  entityName: string;
  entitySource?: DefSourceRef;
  defFilePath?: string;
  tables: TableSchemaDescriptor[];
  tableIndex: Map<string, TableSchemaDescriptor>;
  /** Connection elements read from engine config <dbmgr><databaseInterfaces><default> (undefined if not read) */
  database?: DatabaseInterfaceConfig;
  /**
   * IDE-SNP-006: shared snapshot input list consumed at build time (fsPath -> source domain + version).
   * IDE-REV-011: invalidation goes through the event surface (watcher targeted removal + edit/close event wiring),
   * query hot hits no longer re-read and compare per entry; the list still serves event-surface matching and the reconciliation surface
   * (isDatabaseSchemaSnapshotInputStale). Missing is treated as not stale (old-result defense).
   */
  inputVersions?: Readonly<Record<string, SharedFileVersionRef>>;
  /**
   * IDE-SNP-010: root config generation at build time (codename of the scan root set / runtime domain config).
   * generation advances after assetsRoot or the runtime domain config changes, so an old snapshot is judged stale
   * even if files are untouched; missing is treated as not stale (identity surface addition, old-result defense, same measure as inputVersions).
   */
  rootConfigGeneration?: number;
  /**
   * IDE-SCH-002: table prefix at build time (runtime domain config surface). When judging cache staleness it is
   * compared with the current config value -- config changes invalidate immediately without relying on the extension-layer watcher generation bump;
   * missing is treated as not stale (defense surface).
   */
  tablePrefix?: string;
  /**
   * IDE-SCH-004: type registry file consumed at build time (types.xml). Its version drift in the
   * inputVersions list does not directly judge staleness -- fall back to consumedTypeAliases
   * summary comparison: entities that consumed no changed alias stay hits; missing is treated as not stale (defense surface).
   */
  typeRegistryPath?: string;
  /** IDE-SCH-004: consumed alias -> build-time resolution summary (b: builtin / d: dict / a: array / u: unresolved) */
  consumedTypeAliases?: Readonly<Record<string, string>>;
}


// IDE-SCH-002: schema snapshot cache (key = normalized root + entity name, LRU bounded)
const DATABASE_SCHEMA_CACHE_LIMIT = 32;
const databaseSchemaCache = new Map<string, DatabaseSchemaSnapshot>();
let databaseSchemaCacheHits = 0;
let databaseSchemaCacheMisses = 0;

/** Test surface: clear cache and counts */
export function clearDatabaseSchemaCacheForTests(): void {
  databaseSchemaCache.clear();
  databaseSchemaCacheHits = 0;
  databaseSchemaCacheMisses = 0;
}

/** RUST-221 production maintenance surface: consumed by kbengine.diagnostics.clearCaches (same body as test surface,
 * formal alias for command wiring, test surface name does not enter production call sites) */
export function clearDatabaseSchemaCache(): void {
  databaseSchemaCache.clear();
}

/** Test/observation surface: cache hits/misses/registered entry count/capacity */
export function getDatabaseSchemaCacheStatsForTests(): {
  hits: number;
  misses: number;
  size: number;
  capacity: number;
} {
  return {
    hits: databaseSchemaCacheHits,
    misses: databaseSchemaCacheMisses,
    size: databaseSchemaCache.size,
    capacity: DATABASE_SCHEMA_CACHE_LIMIT
  };
}

/** IDE-REV-031: on-site report capacity surface -- registered entry count and LRU upper bound. Cumulative hit/miss
 * counts are not here: hits are historical counts, not capacity; capacity = the number of entries actually held now. */
export function getDatabaseSchemaCacheGauge(): { entries: number; capacity: number } {
  return { entries: databaseSchemaCache.size, capacity: DATABASE_SCHEMA_CACHE_LIMIT };
}

/** IDE-SCH-003: invalidate by def dependency -- when a file change event arrives, only remove cache entries that consumed
 * that file in the input list (it and its dependent entities rebuild on the next query), entries of unrelated entities are kept
 * as-is and continue hitting (same object), without clearing the whole cache. Returns the number of removed entries. Lazy expiry (per-entry
 * comparison of list versions) remains a safety net; this surface moves invalidation from query time up to event time. */
export function invalidateDatabaseSchemaCacheForFiles(filePaths: readonly string[]): number {
  if (filePaths.length === 0 || databaseSchemaCache.size === 0) { return 0; }
  const targets = new Set(filePaths.map(filePath => normalizePath(filePath)));
  let dropped = 0;
  for (const [key, snapshot] of [...databaseSchemaCache.entries()]) {
    const manifestPaths = Object.keys(snapshot.inputVersions ?? {});
    if (manifestPaths.some(manifestPath => targets.has(normalizePath(manifestPath)))) {
      databaseSchemaCache.delete(key);
      dropped += 1;
    }
  }
  return dropped;
}

/** IDE-SCH-004: invalidate by types.xml dependency -- when a registry file change event arrives, parse the alias table once
 * from current content, and only remove entries that consumed a changed alias (related columns rebuild on next query),
 * entries of entities that consumed no such alias are kept as-is and continue hitting. When the registry cannot be read (deleted),
 * all entries with consumption records under that registry are removed entirely. Returns the number of removed entries. */
export function invalidateDatabaseSchemaCacheForTypeRegistry(typesXmlPath: string): number {
  if (databaseSchemaCache.size === 0) { return 0; }
  const targetIdentity = normalizePath(typesXmlPath);
  const freshSnapshot = readSharedFileSnapshot(typesXmlPath);
  const freshAliases = freshSnapshot
    ? parseTypeAliasesFromContent(freshSnapshot.content, typesXmlPath)
    : null;
  let dropped = 0;
  for (const [key, snapshot] of [...databaseSchemaCache.entries()]) {
    if (!snapshot.typeRegistryPath
        || normalizePath(snapshot.typeRegistryPath) !== targetIdentity
        || !snapshot.consumedTypeAliases) {
      continue;
    }
    const consumed = Object.entries(snapshot.consumedTypeAliases);
    const changed = freshAliases === null
      ? consumed.some(([, digest]) => digest !== 'u') // registry gone: those that consumed resolved aliases become stale
      : consumed.some(([aliasName, digest]) => aliasDigestInMap(aliasName, freshAliases) !== digest);
    if (changed) {
      databaseSchemaCache.delete(key);
      dropped += 1;
    }
  }
  return dropped;
}

/**
 * IDE-REV-011: hot-hit validation (zero file reads) -- only compares the runtime domain config axes recorded at build time
 * (rootConfigGeneration/tablePrefix, both in-memory values, comparison does not touch the filesystem).
 * Input file content drift is not lazily re-read on the query path (the former per-entry re-read comparison is downgraded to safety net
 * isDatabaseSchemaSnapshotInputStale, only called by the reconciliation/test surface); invalidation responsibility lies in
 * the event surface: disk domain changes go through the entityMapping watcher (IDE-SCH-003/004 targeted removal),
 * editor dirty document edit/close go through extension.ts event wiring (IDE-REV-011).
 */
function isDatabaseSchemaSnapshotConfigStale(snapshot: DatabaseSchemaSnapshot): boolean {
  if (snapshot.rootConfigGeneration !== undefined &&
      snapshot.rootConfigGeneration !== getRootConfigGeneration()) {
    return true;
  }
  // IDE-SCH-002: table prefix is a runtime domain config input; stale when build value differs from current value (cache surface
  // does not depend on the extension-layer watcher generation bump, unit-test/offline measure also holds)
  if (snapshot.tablePrefix !== undefined && snapshot.tablePrefix !== resolveSchemaTablePrefix()) {
    return true;
  }
  return false;
}

/** IDE-REV-011: full invalidation (event-surface fallback when no uri) -- when the event carries no path it cannot be matched
 * against the list, yielding entirely is safest (rebuild cost acceptable, correctness first). Returns the number of removed entries. */
export function invalidateDatabaseSchemaCacheForAll(): number {
  const dropped = databaseSchemaCache.size;
  databaseSchemaCache.clear();
  return dropped;
}

/** Return entry on fresh cache hit (LRU touch + hit count); delete stale entry; undefined on miss */
function peekFreshSchemaCache(
  cacheKey: string
): DatabaseSchemaSnapshot | null | undefined {
  const cached = databaseSchemaCache.get(cacheKey);
  if (cached && !isDatabaseSchemaSnapshotConfigStale(cached)) {
    // LRU touch: reinsert at queue tail
    databaseSchemaCache.delete(cacheKey);
    databaseSchemaCache.set(cacheKey, cached);
    databaseSchemaCacheHits += 1;
    return cached;
  }
  if (cached) {
    databaseSchemaCache.delete(cacheKey);
  }
  return undefined;
}

// IDE-RUST-008: backfill slot for the derivation gate -- the generator hands pure derivation input to the driver (async driver
// awaits the Rust core, falls back to TS when unavailable; sync driver passes straight through to TS), the driver writes the result back to the slot then via
// next() resumes the generator, which reads the result from the slot. The slot travels out with the phase object via yield, a single build
// has exactly one derivation gate, so the slot need not be shared across builds.
interface DerivePhase {
  derive: DatabaseSchemaDerivationInput;
  result: { value: DatabaseSchemaDerivationResult | null };
}
type SchemaBuildPhase = 'phase-gate' | DerivePhase | ParseDefPhase;

const isDerivePhase = (phase: SchemaBuildPhase): phase is DerivePhase =>
  typeof phase === 'object' && phase !== null && 'derive' in phase;

const isParseDefPhase = (phase: SchemaBuildPhase): phase is ParseDefPhase =>
  typeof phase === 'object' && phase !== null && 'parseDef' in phase;

/**
 * 2026-10-28 audit remediation (SCH-006): build pipeline phase generator -- the yield between phases is
 * the async driver's gate (yield host + check cancellation); the sync query surface passes straight through the driver (no pause, behavior
 * identical to the original whole function). Cancellation stop = generator no longer advances, cache publishes no partial result.
 */
function* schemaBuildPhases(
  entityName: string,
  target: string | Pick<vscode.TextDocument, 'fileName'> | undefined,
  workspaceRoot: string,
  cacheKey: string,
  progress?: SchemaBuildProgress
): Generator<SchemaBuildPhase, DatabaseSchemaSnapshot | null, void> {
  const layout = getDefinitionWorkspaceLayout(workspaceRoot);
  // Unreachable (batch 62 qualifier): getDefinitionWorkspaceLayout's entityDefsRoot =
  // existing candidate || candidate[0], the candidate list always contains a non-empty relative path, so the value can only be a string.
  /* istanbul ignore start */
  if (!layout.entityDefsRoot) {
    return null;
  }
  /* istanbul ignore stop */
  yield 'phase-gate'; // Gate 1: after layout discovery


  const defFilePath = findEntityDefinitionFile(entityName, target);
  if (!defFilePath) {
    return null;
  }
  yield 'phase-gate'; // Gate 2: after def location

  // IDE-SNP-003: def text goes through shared snapshot -- open dirty buffer first, unopened loaded from disk
  // IDE-SNP-006: source domain + version read at the entry go into the list (subsequent traversal read points recorded by context)
  const entityInput = readSharedFileSnapshot(defFilePath);
  if (!entityInput) {
    return null;
  }
  const entityContent = entityInput.content;
  yield 'phase-gate'; // Gate 3: after def read

  // IDE-REV-039: def parsing moved out of the host (async driver via worker, sync driver straight through) -- the parse segment
  // is the non-yielding CPU block between gates 3->4 (vendor fast-xml-parser is opaque as a whole, cannot yield inside
  // yield); the driver writes the document back to the slot then resumes this generator via next().
  const entityDocumentSlot: ParseDefPhase['parseDef']['result'] = { value: null };
  yield { parseDef: { text: entityContent, label: 'entity', result: entityDocumentSlot } };
  const entityDocument = entityDocumentSlot.value;
  if (!entityDocument?.root) {
    return null;
  }

  const schemaPorts = buildSchemaSourcePorts();
  const buildContext: BuildContext = {
    workspaceRoot,
    entityDefsRoot: layout.entityDefsRoot,
    entityScriptsRoot: layout.entityScriptsRoot,
    visitedDefinitions: new Set<string>(),
    componentCache: new Map<string, PersistentPropertyDescriptor[]>(),
    componentScopesCache: new Map<string, RuntimeScope[]>(),
    typeAliases: new Map<string, TypeAliasEntry>(),
    entityHasCell: resolveEntityHasCell(entityName, workspaceRoot, layout, schemaPorts),
    inputVersions: new Map<string, SchemaVersionRef>([
      [defFilePath, { source: entityInput.source, version: entityInput.version }]
    ]),
    typeRegistryPath: layout.typesXmlPath,
    typeRegistryConsumed: new Map<string, string>(),
    ports: schemaPorts
  };
  // IDE-REV-039: types.xml parsing also goes through ParseDefPhase (usually a small file, below threshold the driver
  // parses synchronously; mechanism unified, a large types.xml is likewise moved out of the host).
  const typeAliasesSnapshot = readTypeAliasesContent(
    layout.typesXmlPath,
    buildContext.inputVersions,
    schemaPorts.readInputFile
  );
  if (typeAliasesSnapshot) {
    const typeAliasesSlot: ParseDefPhase['parseDef']['result'] = { value: null };
    yield { parseDef: { text: typeAliasesSnapshot.content, label: 'types', result: typeAliasesSlot } };
    buildContext.typeAliases = typeAliasesSlot.value
      ? parseTypeAliasesFromDocument(typeAliasesSlot.value, typeAliasesSnapshot.filePath)
      : buildContext.typeAliases;
  }
  yield 'phase-gate'; // Gate 4: after type registry parsing
  const entitySource: DefSourceRef = {
    filePath: defFilePath,
    line: 1,
    path: entityName,
    category: 'entity'
  };
  // IDE-AUD-013(F13): property collection yields within a single entity by budget -- yield* forwards the property loop/
  // component/parent-chain recursion yield surface to the driver (sync surface has no progress and never yields).
  const properties = yield* collectPersistentPropertiesForDefinition(
    entityName,
    defFilePath,
    'entity',
    buildContext,
    progress
  );
  yield 'phase-gate'; // Gate 5: after property collection (including component/parent-chain recursion)
  // IDE-SCH-001: table/column derivation runs on a pure-function surface -- input collection (files/config/layout) stays on this snapshot
  // surface, derivation itself reads no config and no files (cacheable/offline-capable, prerequisite for SCH-002's cache).
  // IDE-RUST-008: derivation gate -- here the driver gets pure derivation input and backfills the result (async driver
  // awaits the Rust core, falls back to TS when unavailable; sync driver straight through to TS), this generator only honors the slot value.
  const effectiveTablePrefix = resolveSchemaTablePrefix();
  const deriveSlot: DerivePhase['result'] = { value: null };
  yield {
    derive: {
      entityName,
      defFilePath,
      properties,
      hasCellContent: buildContext.entityHasCell,
      tablePrefix: effectiveTablePrefix
    },
    result: deriveSlot
  } satisfies DerivePhase;
  const derived = deriveSlot.value ?? deriveDatabaseTables({
    entityName,
    defFilePath,
    properties,
    hasCellContent: buildContext.entityHasCell,
    tablePrefix: effectiveTablePrefix
  });
  // batch 131 user order: connection info reads KBEngine's own config directly, SQL and hover carry real database/table names
  const database = resolveDatabaseInterfaceConfig() ?? undefined;

  const snapshot: DatabaseSchemaSnapshot = {
    backend: 'mysql',
    entityName,
    entitySource,
    defFilePath,
    tables: derived.tables,
    tableIndex: derived.tableIndex,
    database,
    // IDE-SNP-010: root config generation is recorded into the snapshot identity (assetsRoot/runtime domain config
    // old results are judged stale after a change, in parallel with the file version list on two axes)
    rootConfigGeneration: getRootConfigGeneration(),
    // IDE-SCH-002: table prefix recorded into identity (config-surface input, cache staleness compared directly)
    tablePrefix: effectiveTablePrefix,
    // IDE-SCH-004: type registry identity -- consumed aliases and resolution summary; registry file version
    // drift is compared by summary, entities that consumed nothing are not dragged in by other alias changes
    ...(buildContext.typeRegistryPath
      ? {
          typeRegistryPath: buildContext.typeRegistryPath,
          consumedTypeAliases: Object.fromEntries(buildContext.typeRegistryConsumed)
        }
      : {}),
    ...(buildContext.inputVersions.size > 0
      ? { inputVersions: Object.fromEntries(buildContext.inputVersions) }
      : {})
  };
  // IDE-SCH-002: entering the cache requires an input list (otherwise the staleness test is always false and feeds stale tables)
  if (cacheKey && snapshot.inputVersions) {
    databaseSchemaCache.set(cacheKey, snapshot);
    if (databaseSchemaCache.size > DATABASE_SCHEMA_CACHE_LIMIT) {
      const oldest = databaseSchemaCache.keys().next().value;
      if (oldest !== undefined) {
        databaseSchemaCache.delete(oldest);
      }
    }
  }
  return snapshot;
}

export function getDatabaseSchemaSnapshot(
  entityName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): DatabaseSchemaSnapshot | null {
  const workspaceRoot = typeof target === 'string'
    ? target
    : getWorkspaceRootForDocument(target);

  // IDE-SCH-002: schema cache carries entity and root identity -- key = normalized root + entity name, same-named entities of roots A/B each
  // get their own copy, not a shared singleton; entries judge staleness on the SNP-006/010 two axes
  // (inputVersions/rootConfigGeneration), rebuild when files or root config change, do not feed stale tables.
  // null results do not enter the cache (missing def is mutable state, immediately visible as watcher/disk evolves).
  const cacheKey = workspaceRoot ? `${normalizePath(workspaceRoot)}\u0000${entityName}` : '';
  if (cacheKey) {
    const cached = peekFreshSchemaCache(cacheKey);
    if (cached) { return cached; }
  }
  databaseSchemaCacheMisses += 1;

  if (!workspaceRoot) {
    return null;
  }
  // sync straight-through driver: phase yield is only a gate for the async surface, the sync surface finishes in one go (behavior unchanged).
  // IDE-RUST-008: the sync surface cannot await Rust, Rust gates go straight through to TS derivation (only the async warmup surface uses
  // the Rust core; warmup pays the cache first, sync queries hit the cache, so the production main path is still the Rust result).
  const iterator = schemaBuildPhases(entityName, target, workspaceRoot, cacheKey);
  let step = iterator.next();
  while (!step.done) {
    if (isDerivePhase(step.value)) {
      // Rust gates go straight through to TS derivation (sync surface cannot await).
      step.value.result.value = deriveDatabaseTables(step.value.derive);
    } else if (isParseDefPhase(step.value)) {
      // IDE-REV-039: def parsing straight through (sync surface cannot await; shared cache, behavior identical to the original direct call).
      step.value.parseDef.result.value = tryParseDefDocument(step.value.parseDef.text);
    }
    step = iterator.next();
  }
  return step.value;
}

/** Async build gate: callback between phases -- returning false means cancel and stop (publish no cache) */
export interface SchemaBuildGateOptions {
  gate?: () => boolean | Promise<boolean>;
  /** IDE-AUD-013(F13): contiguous execution budget (ms) for yielding by budget within a single entity; default no gate
   * budget (only phase gates yield, behavior identical to the old async surface) */
  budgetMs?: number;
  /** IDE-AUD-013(F13): shared yield gauge -- passed in by the caller (staged cold build) to count yields inside a single entity
   * into the same gauge */
  progress?: SchemaBuildProgress;
  /**
   * KODE-FULL-015: bounded retry total window (ms) after the def parse worker rejects on budget (overload / single item too large);
   * within the window each round passes the gate, yields the host and sleeps for backoff, cancellation stops without publishing. When the window is exhausted
   * this definition contributes an empty property surface this round (slot null, same semantics as unreadable file, event surface rebuilds and retries).
   * Never falls back to host synchronous parsing of large input (old ailment: UI freeze).
   */
  defParseBudgetRetryMs?: number;
}

/** KODE-FULL-015: default total window for def parse budget retry */
export const DEF_PARSE_BUDGET_RETRY_MS = 10_000;
/** KODE-FULL-015: backoff between budget retry rounds */
const DEF_PARSE_BUDGET_RETRY_STEP_MS = 25;

// IDE-REV-012: in-flight background build registry (key = root + entity, same as getDatabaseSchemaSnapshot)
interface SchemaBuildFlight {
  promise: Promise<DatabaseSchemaSnapshot | null>;
  cancel(): void;
}
const schemaBuildFlights = new Map<string, SchemaBuildFlight>();

const schemaCacheKeyFor = (
  entityName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): string => {
  const workspaceRoot = typeof target === 'string'
    ? target
    : getWorkspaceRootForDocument(target);
  return workspaceRoot ? `${normalizePath(workspaceRoot)}\u0000${entityName}` : '';
};

/**
 * IDE-REV-012: published snapshot read-only surface -- only queries the cache, never triggers a build (hit does an LRU touch
 * and hit count; miss returns null and does not record a miss). If a property hover cold query gets nothing here it schedules
 * a background build (scheduleDatabaseSchemaSnapshotBuild); after publication the next query hits.
 */
export function peekPublishedDatabaseSchemaSnapshot(
  entityName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): DatabaseSchemaSnapshot | null {
  const cacheKey = schemaCacheKeyFor(entityName, target);
  if (!cacheKey) {
    return null;
  }
  return peekFreshSchemaCache(cacheKey) ?? null;
}

/**
 * IDE-REV-012: schedule a background build of the published snapshot (dedup + cancellable) -- in-flight builds of the same entity
 * reuse the same Promise; cancellation only stops before publication and does not affect already published results. The caller can
 * fire-and-forget, cache publication is done by the build surface (schemaBuildPhases wrap-up).
 */
export function scheduleDatabaseSchemaSnapshotBuild(
  entityName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>,
  options: SchemaBuildGateOptions = {}
): Promise<DatabaseSchemaSnapshot | null> {
  const cacheKey = schemaCacheKeyFor(entityName, target);
  const flight = cacheKey ? schemaBuildFlights.get(cacheKey) : undefined;
  if (flight) {
    return flight.promise;
  }
  let cancelled = false;
  const externalGate = options.gate;
  const gate = async (): Promise<boolean> => {
    if (externalGate) {
      if (!(await externalGate())) {
        return false;
      }
    } else {
      await new Promise<void>(resolve => { setImmediate(resolve); });
    }
    return !cancelled;
  };
  const promise = buildDatabaseSchemaSnapshotAsync(entityName, target, { gate });
  if (cacheKey) {
    schemaBuildFlights.set(cacheKey, { promise, cancel: () => { cancelled = true; } });
    void promise.then(() => { schemaBuildFlights.delete(cacheKey); }, () => { schemaBuildFlights.delete(cacheKey); });
  }
  return promise;
}

/** IDE-REV-012: cancel an entity's in-flight background build (stop before publication); returns false if no in-flight build */
export function cancelDatabaseSchemaSnapshotBuild(
  entityName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): boolean {
  const cacheKey = schemaCacheKeyFor(entityName, target);
  const flight = cacheKey ? schemaBuildFlights.get(cacheKey) : undefined;
  if (!flight) {
    return false;
  }
  flight.cancel();
  return true;
}

/**
 * 2026-10-28 audit remediation (SCH-006): async build surface -- same schemaBuildPhases pipeline,
 * passing gates between phases (yield host + cancellation check). Background warmup goes through this surface: a cold build no longer occupies
 * the host as a whole, cancellation stops immediately mid-build; cache-hit measure is the same as the sync surface.
 */
export async function buildDatabaseSchemaSnapshotAsync(
  entityName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>,
  options: SchemaBuildGateOptions = {}
): Promise<DatabaseSchemaSnapshot | null> {
  const workspaceRoot = typeof target === 'string'
    ? target
    : getWorkspaceRootForDocument(target);
  const cacheKey = workspaceRoot ? `${normalizePath(workspaceRoot)}\u0000${entityName}` : '';
  if (cacheKey) {
    const cached = peekFreshSchemaCache(cacheKey);
    if (cached) { return cached; }
  }
  databaseSchemaCacheMisses += 1;
  if (!workspaceRoot) {
    return null;
  }
  // Default gate: yield host (setImmediate) without cancelling -- the async surface by default does not block as a whole
  const gate = options.gate ?? (async () => {
    await new Promise<void>(resolve => { setImmediate(resolve); });
    return true;
  });
  // IDE-AUD-013(F13): shared yield gauge -- budget defaults to no gate (Infinity), only explicitly passed
  // budgetMs yields inside the single-entity property loop/recursion; the gauge passed by the caller after each yield
  // is reset by this driver for sliceStart and accounted (phase gate and property gate share the same measure).
  const progress = options.progress ?? {
    sliceStart: Date.now(),
    budgetMs: options.budgetMs ?? Number.POSITIVE_INFINITY,
    yields: 0,
    maxSliceMs: 0
  };
  const iterator = schemaBuildPhases(entityName, target, workspaceRoot, cacheKey, progress);
  for (;;) {
    const step = iterator.next();
    if (step.done) {
      return step.value;
    }
    const now = Date.now();
    progress.maxSliceMs = Math.max(progress.maxSliceMs, now - progress.sliceStart);
    progress.yields += 1;
    const proceed = await gate();
    if (!proceed) {
      return null; // Mid-build cancellation: generator no longer advances, cache not published
    }
    progress.sliceStart = Date.now();
    // IDE-RUST-008: derivation gate -- Rust core first, unavailable (no gate / call failed / shape
    // non-conforming / exception) falls back to TS derivation; result written back to slot, next next() resumes the generator.
    // Defense: buildDatabaseTablesInRust by design does not throw (swallows exceptions internally and returns null), but the derivation gate
    // wraps try/catch again -- any unexpected exception from the Rust core never blows up the build, always falls back to TS derivation.
    if (isDerivePhase(step.value)) {
      try {
        step.value.result.value =
          (await buildDatabaseTablesInRust(step.value.derive)) ?? deriveDatabaseTables(step.value.derive);
      } catch {
        step.value.result.value = deriveDatabaseTables(step.value.derive);
      }
    } else if (isParseDefPhase(step.value)) {
      // IDE-REV-039: def parsing moved off the host thread. The parse segment is the host's real yield point (yields to
      // the worker); after parsing sliceStart is reset: the worker round-trip does not count into the next contiguous slice.
      // KODE-FULL-015: worker budget rejection (overload / oversized) no longer falls back indiscriminately to host synchronous
      // parsing -- that would pull the largest input back into the Extension Host and freeze the UI. Budget-class errors go through
      // bounded retry (each round passes gate + yields + cancellation check + sleep backoff); when the window is exhausted the slot is set to null, that
      // definition contributes an empty property surface this round (same semantics as unreadable file, event surface rebuilds and retries), the build
      // does not blow up and does not fake success. Real errors such as worker crash still get one synchronous fallback (rare path,
      // the original IDE-REV-039 semantics).
      const retryDeadline = Date.now() + (options.defParseBudgetRetryMs ?? DEF_PARSE_BUDGET_RETRY_MS);
      let parseResolved = false;
      while (!parseResolved) {
        try {
          step.value.parseDef.result.value =
            await parseDefDocumentResponsive(step.value.parseDef.text, step.value.parseDef.label);
          parseResolved = true;
        } catch (error) {
          if (!(error instanceof DefParserBudgetError)) {
            step.value.parseDef.result.value = tryParseDefDocument(step.value.parseDef.text);
            parseResolved = true;
          } else if (Date.now() >= retryDeadline) {
            step.value.parseDef.result.value = null; // Budget exhausted: honestly skip this definition this round
            parseResolved = true;
          } else {
            const proceed = await gate();
            if (!proceed) {
              return null; // Cancel: do not publish a partial build
            }
            await new Promise<void>(resolve => {
              setTimeout(resolve, DEF_PARSE_BUDGET_RETRY_STEP_MS);
            });
          }
        }
      }
      progress.sliceStart = Date.now();
    }
  }
}


/**
 * IDE-SNP-006: judge whether a schema snapshot is stale by the list -- drift on the runtime domain config axis means stale
 * (IDE-SNP-010 rootConfigGeneration / IDE-SCH-002 tablePrefix), and if any recorded
 * entry disappears after re-read or its source domain/version drifts, it is also stale; an old snapshot without a list is treated as
 * not stale on the file axis (defense surface).
 * IDE-REV-011: this function is the full validation (including re-reading input files) and is no longer called on the query hot path
 * -- hot hits use the zero-read isDatabaseSchemaSnapshotConfigStale, file drift is invalidated by the event
 * surface; this surface is kept as a reconciliation/test safety net.
 */
export function isDatabaseSchemaSnapshotStale(snapshot: DatabaseSchemaSnapshot): boolean {
  if (isDatabaseSchemaSnapshotConfigStale(snapshot)) {
    return true;
  }
  return isDatabaseSchemaSnapshotInputStale(snapshot);
}

/**
 * IDE-REV-011: input list re-read validation (safety net / reconciliation surface) -- re-read the file for each list entry and
 * compare source domain and version, any drift means stale. Has file-read side effects, forbidden on the query
 * hot path (hot hits use isDatabaseSchemaSnapshotConfigStale + event-surface invalidation).
 */
export function isDatabaseSchemaSnapshotInputStale(snapshot: DatabaseSchemaSnapshot): boolean {
  if (!snapshot.inputVersions) {
    return false;
  }
  const registryIdentity = snapshot.typeRegistryPath ? normalizePath(snapshot.typeRegistryPath) : null;
  for (const [filePath, recorded] of Object.entries(snapshot.inputVersions)) {
    const current = readSharedFileSnapshot(filePath);
    if (!current || current.source !== recorded.source || current.version !== recorded.version) {
      // IDE-SCH-004: type registry file drift does not judge stale as a whole -- fall back to consumed alias summary comparison,
      // entities that consumed no changed alias stay fresh (changing SCORE does not drag in one that only uses ITEM_ID)
      if (registryIdentity !== null && normalizePath(filePath) === registryIdentity
          && snapshot.consumedTypeAliases) {
        if (!current) {
          // registry gone entirely: only entities that consumed a resolved alias (non-'u') become stale
          const consumedResolved = Object.values(snapshot.consumedTypeAliases)
            .some(digest => digest !== 'u');
          if (!consumedResolved) {
            continue;
          }
        } else {
          const freshAliases = parseTypeAliasesFromContent(current.content, filePath);
          const stillConsumesSame = Object.entries(snapshot.consumedTypeAliases)
            .every(([aliasName, digest]) => aliasDigestInMap(aliasName, freshAliases) === digest);
          if (stillConsumesSame) {
            continue;
          }
        }
      }
      return true;
    }
  }
  return false;
}

// Render layout anchors (TABLE row / field row) share the same source as renderDatabaseSchema: jump-to-location and
// hover both take from here, no more hand-written mirrored line counts everywhere (batch 133 user order: when layout changes, location
// becomes invalid with it). Field rows allow leading whitespace (column rows are indented in the friendly layout), but after the first token there must be
// whitespace -- the SQL row's `SQL:` colon and the Chinese group titles will not falsely match.
const DATABASE_SCHEMA_TABLE_ANCHOR = /^\s*TABLE\s+([A-Za-z0-9_]+)/;
const DATABASE_SCHEMA_FIELD_LINE = /^\s*([A-Za-z0-9_]+)\s+/;

export function databaseSchemaFieldLineName(lineText: string): string | null {
  if (DATABASE_SCHEMA_TABLE_ANCHOR.test(lineText)) {
    return null;
  }
  const match = DATABASE_SCHEMA_FIELD_LINE.exec(lineText);
  return match ? match[1] : null;
}

export function findDatabaseSchemaFieldAtPosition(
  document: vscode.TextDocument,
  position: vscode.Position
): { table: string; field?: string } | null {
  const lineText = document.lineAt(position.line).text;
  const tableMatch = DATABASE_SCHEMA_TABLE_ANCHOR.exec(lineText);
  if (tableMatch) {
    return { table: tableMatch[1] };
  }

  const field = databaseSchemaFieldLineName(lineText);
  if (!field) {
    return null;
  }

  for (let currentLine = position.line - 1; currentLine >= 0; currentLine -= 1) {
    const currentTableMatch = DATABASE_SCHEMA_TABLE_ANCHOR.exec(document.lineAt(currentLine).text);
    if (currentTableMatch) {
      return {
        table: currentTableMatch[1],
        field
      };
    }
  }

  return null;
}

export function findDatabaseSchemaSourceLocation(
  snapshot: DatabaseSchemaSnapshot,
  tableName: string,
  fieldName?: string
): DefSourceRef | null {
  const table = snapshot.tableIndex.get(tableName);
  if (!table) {
    return null;
  }

  if (!fieldName) {
    return table.source;
  }

  return table.fields.find(field => field.name === fieldName)?.source || null;
}

export function findDatabaseSchemaTargetsForSource(
  snapshot: DatabaseSchemaSnapshot,
  filePath: string,
  sourcePath: string
): Array<{ tableName: string; fieldName?: string }> {
  const targets: Array<{ tableName: string; fieldName?: string }> = [];
  const normalizedFilePath = normalizePath(filePath);

  for (const table of snapshot.tables) {
    if (
      normalizePath(table.source.filePath) === normalizedFilePath
      && (
        table.source.path === sourcePath
        || table.source.path.startsWith(`${sourcePath}.`)
      )
    ) {
      targets.push({ tableName: table.name });
    }

    for (const field of table.fields) {
      if (
        normalizePath(field.source.filePath) === normalizedFilePath
        && (
          field.sourcePath === sourcePath
          || field.sourcePath.startsWith(`${sourcePath}.`)
        )
      ) {
        targets.push({ tableName: table.name, fieldName: field.name });
      }
    }
  }

  return dedupeSchemaTargets(targets);
}

export interface PropertyDatabaseStorageTarget {
  tableName: string;
  fieldName?: string;
  /** Full description of the hit column (type/length/default value), used to compose the DDL summary on hover */
  field?: TableFieldDescriptor;
  /** Full description of the hit child table (ARRAY/component slot), used to explain destination and parentID link on hover */
  table?: TableSchemaDescriptor;
}

export interface PropertyDatabaseStorageInfo {
  entityName: string;
  /** Connection elements read from engine config; undefined if not read, hover only gives the table-level full name */
  database?: DatabaseInterfaceConfig;
  targets: PropertyDatabaseStorageTarget[];
}

/**
 * Database storage landing point of a def property (2026-10-13 user order: Persistent fields show on hover the
 * name in the database). Look up the snapshot target by property path: scalar/vector/FIXED_DICT key chain gives
 * column names (sm_ prefix), ARRAY/component slot gives child table; types.xml aliases are already expanded along the
 * alias chain at snapshot build time. Aggregation is by property path only, not filtered by source file -- child columns of
 * alias/component structures have source.filePath of types.xml/component def (structure definition file), only schema reverse
 * jump needs strict file measure. Non-persistent properties build no table and have no target, returns null.
 * batch 131: the target carries full column/table description and connection elements, hover composes the db.table.column full name.
 */
export function describePropertyDatabaseStorage(
  entityName: string,
  propertyName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): PropertyDatabaseStorageInfo | null {
  const snapshot = getDatabaseSchemaSnapshot(entityName, target);
  return describeTargetsFromPublishedSnapshot(snapshot, propertyName);
}

/**
 * IDE-REV-012: property hover cold query surface -- reads only the published snapshot, never builds synchronously.
 * Cold/stale miss schedules a background build (cancellable, yields host between phases) then returns null (hover
 * shows no storage row); after publication the next query hits and shows the full field description.
 */
export function describePropertyDatabaseStoragePublished(
  entityName: string,
  propertyName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): PropertyDatabaseStorageInfo | null {
  const snapshot = peekPublishedDatabaseSchemaSnapshot(entityName, target);
  if (!snapshot) {
    scheduleDatabaseSchemaSnapshotBuild(entityName, target);
    return null;
  }
  return describeTargetsFromPublishedSnapshot(snapshot, propertyName);
}

/** Extract the property storage target from the published snapshot (shared body with describePropertyDatabaseStorage) */
function describeTargetsFromPublishedSnapshot(
  snapshot: DatabaseSchemaSnapshot | null,
  propertyName: string
): PropertyDatabaseStorageInfo | null {
  if (!snapshot) {
    return null;
  }

  const targets: PropertyDatabaseStorageTarget[] = [];
  for (const table of snapshot.tables) {
    if (
      table.source.path === propertyName
      || table.source.path.startsWith(`${propertyName}.`)
    ) {
      targets.push({ tableName: table.name, table });
    }

    for (const field of table.fields) {
      if (
        field.sourcePath === propertyName
        || field.sourcePath.startsWith(`${propertyName}.`)
      ) {
        targets.push({ tableName: table.name, fieldName: field.name, field });
      }
    }
  }

  if (targets.length === 0) {
    return null;
  }

  return {
    entityName: snapshot.entityName,
    database: snapshot.database,
    targets: dedupeSchemaTargets(targets)
  };
}

// Table name is backtick-quoted (pasting into an external MySQL client does not collide with reserved words); include database prefix when the database name is readable
export function quoteSchemaTableName(snapshot: DatabaseSchemaSnapshot, tableName: string): string {
  return quoteTableName(snapshot.database, tableName);
}

function quoteTableName(database: DatabaseInterfaceConfig | undefined, tableName: string): string {
  return database ? `\`${database.databaseName}\`.\`${tableName}\`` : `\`${tableName}\``;
}

/** Property columns other than engine structural columns (id/sm_autoLoad/parentID/position orientation) */
function propertyColumnsOf(table: TableSchemaDescriptor): TableFieldDescriptor[] {
  return table.fields.filter(field => !field.synthetic);
}

/**
 * Property column set SELECT (batch B): lists only columns formed by def properties, excludes engine structural columns --
 * "which fields I defined myself" is directly queryable, no need to eyeball-pick in `SELECT *`.
 */
export function renderPropertyColumnSelect(
  snapshot: DatabaseSchemaSnapshot,
  table: TableSchemaDescriptor
): string | null {
  return renderPropertyColumnSelectFor(snapshot.database, table);
}

/** Same as renderPropertyColumnSelect, consumes only connection elements (used when the hover side has no snapshot on hand) */
export function renderPropertyColumnSelectFor(
  database: DatabaseInterfaceConfig | undefined,
  table: TableSchemaDescriptor
): string | null {
  const columns = propertyColumnsOf(table);
  if (columns.length === 0) {
    return null;
  }

  const names = columns.map(field => `\`${field.name}\``).join(', ');
  return `SELECT ${names} FROM ${quoteTableName(database, table.name)} LIMIT 100;`;
}

/**
 * Child table JOIN (batch B): element rows link to the parent table via `parentID` (engine EntityTableItemMysql
 * gives every child table a fixed parentID column), LEFT JOIN preserves property rows with no elements.
 */
export function renderChildTableJoinSelect(
  snapshot: DatabaseSchemaSnapshot,
  table: TableSchemaDescriptor
): string | null {
  return renderChildTableJoinSelectFor(snapshot.database, table);
}

/** Same as renderChildTableJoinSelect, consumes only connection elements (used when the hover side has no snapshot on hand) */
export function renderChildTableJoinSelectFor(
  database: DatabaseInterfaceConfig | undefined,
  table: TableSchemaDescriptor
): string | null {
  if (!table.parentTableName) {
    return null;
  }

  const columns = table.fields.map(field => `c.\`${field.name}\``);
  if (columns.length === 0) {
    return null;
  }

  return [
    `SELECT p.\`id\` AS parentID, ${columns.join(', ')}`,
    `FROM ${quoteTableName(database, table.parentTableName)} AS p`,
    `LEFT JOIN ${quoteTableName(database, table.name)} AS c ON c.\`parentID\` = p.\`id\``,
    'LIMIT 100;'
  ].join(' ');
}

/**
 * Per-table trailing SQL line: minimal SELECT (all columns) + property column set + child table JOIN (child tables only).
 * Rendering and line-number location share this output, the two do not drift apart.
 */
export function renderTableSqlLines(
  snapshot: DatabaseSchemaSnapshot,
  table: TableSchemaDescriptor
): string[] {
  const result: string[] = [`SQL: SELECT * FROM ${quoteSchemaTableName(snapshot, table.name)} LIMIT 100;`];
  const propertySelect = renderPropertyColumnSelect(snapshot, table);
  if (propertySelect) {
    result.push(`SQL(属性列): ${propertySelect}`);
  }
  const joinSelect = renderChildTableJoinSelect(snapshot, table);
  if (joinSelect) {
    result.push(`SQL(子表 JOIN): ${joinSelect}`);
  }
  return result;
}

/** Root table (entity table) name: prefer the entity table in the snapshot; fall back to the config prefix when the snapshot has no table */
export function resolveEntityTableName(
  entityName: string,
  snapshot: DatabaseSchemaSnapshot | null
): string {
  const rootTable = snapshot?.tables.find(table => table.kind === 'entity');
  return rootTable?.name ?? `${resolveSchemaTablePrefix()}${entityName}`;
}

export function locateDatabaseSchemaLine(
  snapshot: DatabaseSchemaSnapshot,
  tableName: string,
  fieldName?: string
): number {
  // Location finds anchors from rendered text, no more hand-written mirrored layout line counts (batch 133 user order: after the friendly layout change
  // all mirror counts from the old `line = 6` / `+= 5` / `+= 2` are now invalid)
  return locateDatabaseSchemaLineInLines(renderDatabaseSchema(snapshot).split('\n'), tableName, fieldName);
}

/** IDE-SCH-010: the plain-text surface of location -- find anchors directly on the rendered
 * lines of "that published generation"; display and jump share one source, no new snapshot re-render */
export function locateDatabaseSchemaLineInLines(
  lines: string[],
  tableName: string,
  fieldName?: string
): number {
  const tableStart = lines.findIndex(line => {
    const match = DATABASE_SCHEMA_TABLE_ANCHOR.exec(line);
    return match !== null && match[1] === tableName;
  });
  if (tableStart === -1) {
    return 1;
  }
  if (!fieldName) {
    return tableStart + 1;
  }

  let blockEnd = lines.length;
  for (let index = tableStart + 1; index < lines.length; index += 1) {
    if (DATABASE_SCHEMA_TABLE_ANCHOR.test(lines[index])) {
      blockEnd = index;
      break;
    }
  }
  for (let index = tableStart + 1; index < blockEnd; index += 1) {
    if (databaseSchemaFieldLineName(lines[index]) === fieldName) {
      return index + 1;
    }
  }
  // table exists but field does not (renamed or never materialized): fall back to the first line, same as the old implementation; do not highlight the wrong line
  return 1;
}

// the fixed columns auto-created by the engine have fixed semantics (table creation and the EntityTableItemMysql implementation are both hardcoded
// ), so annotate them directly; other engine columns only report index and source key
const SYNTHETIC_COLUMN_NOTES: Record<string, string> = {
  id: '主键（自增）',
  autoLoad: '带索引；标记是否已读入内存',
  parentID: '带索引；指回父表主键',
  'position.x': '位置 x（引擎为 hasCell 实体预留 6 列）',
  'position.y': '位置 y',
  'position.z': '位置 z',
  'direction.roll': '方向 roll',
  'direction.pitch': '方向 pitch',
  'direction.yaw': '方向 yaw'
};

const TABLE_KIND_LABELS: Record<TableSchemaDescriptor['kind'], string> = {
  entity: '实体表',
  component: '组件表',
  array: '数组子表'
};

// inside the workspace give a relative path, outside give the absolute path (never invent a relative relation); undefined
// defFilePath is already resolved on the caller side (622); here only a string is accepted
function displaySourcePath(filePath: string): string {
  for (const folder of vscode.workspace.workspaceFolders || []) {
    const relative = path.relative(folder.uri.fsPath, filePath);
    if (relative && !relative.startsWith('..')) {
      return relative;
    }
  }
  return filePath;
}

export function renderDatabaseSchema(snapshot: DatabaseSchemaSnapshot | null): string {
  if (!snapshot) {
    return '# KBEngine Database Schema\n\nNo schema available.\n';
  }

  const lines: string[] = [];
  lines.push(`# 数据库表结构: ${snapshot.entityName}`);
  lines.push('');
  if (snapshot.database) {
    lines.push(
      `数据库: ${snapshot.database.databaseName}@${snapshot.database.host}:${snapshot.database.port}`
    );
  }
  lines.push(`存储引擎: MySQL`);
  lines.push(`定义文件: ${snapshot.defFilePath ? displaySourcePath(snapshot.defFilePath) : `${snapshot.entityName}.def`}`);
  const propertyColumns = snapshot.tables.reduce(
    (sum, table) => sum + table.fields.filter(field => !field.synthetic).length,
    0
  );
  const totalColumns = snapshot.tables.reduce((sum, table) => sum + table.fields.length, 0);
  lines.push(`表: ${snapshot.tables.length} 张 · 列: ${totalColumns}（其中 .def 声明 ${propertyColumns}）`);
  lines.push('');
  lines.push('读图方式');
  lines.push('  - tbl_ 表前缀与 sm_ 列前缀由引擎加（表前缀可用 kbengine.db.tablePrefix 改）');
  lines.push('  - 引擎列由引擎自动建（id / autoLoad / parentID / 位置朝向 6 列），.def 里不用声明；属性列才是你在 .def 里写的');
  lines.push('  - 组件表与数组子表用 parentID 指回父表；数组子表一行一个元素');
  lines.push('  - flags= 是 .def 声明的可见域（BASE / CELL / CLIENT 及其组合），BASE_AND_CLIENT 表示 base 脚本与客户端都能读写');
  lines.push('  - 表尾 SQL 可直接粘进 MySQL 客户端（默认查 100 行）');
  lines.push('');

  for (const table of snapshot.tables) {
    // keep the TABLE anchor line and the three SQL lines as-is: jump location and docs explanation parse by them
    lines.push(`TABLE ${table.name}`);
    lines.push(`表类型: ${TABLE_KIND_LABELS[table.kind]}`);
    if (table.parentTableName) {
      lines.push(`父表: ${table.parentTableName}`);
    }
    lines.push(`定义来源: ${displaySourcePath(table.source.filePath)}:${table.source.line}`);
    lines.push('');

    const syntheticFields = table.fields.filter(field => field.synthetic);
    const propertyFields = table.fields.filter(field => !field.synthetic);
    const columnWidth = Math.max(8, ...table.fields.map(field => field.name.length));

    if (syntheticFields.length > 0) {
      lines.push('引擎列（引擎自动建，.def 无需声明）');
      for (const field of syntheticFields) {
        lines.push(renderFieldLine(field, columnWidth, syntheticColumnNote(field)));
      }
    }

    if (propertyFields.length > 0) {
      lines.push('属性列（.def 里声明的）');
      for (const field of propertyFields) {
        lines.push(renderFieldLine(field, columnWidth, ''));
      }
    } else if (syntheticFields.length > 0) {
      // report empty tables honestly so readers do not think they overlooked something
      lines.push('属性列: 无（本表只有引擎列，没有 .def 声明的数据列）');
    }

    // three pasteable SQL lines per table (with db table prefix and backtick escaping, ready for an external client)
    for (const sqlLine of renderTableSqlLines(snapshot, table)) {
      lines.push(sqlLine);
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function renderFieldLine(
  field: TableFieldDescriptor,
  columnWidth: number,
  note: string
): string {
  const details: string[] = [field.typeLabel];
  if (field.databaseLength !== undefined) {
    details.push(`长度 ${field.databaseLength}`);
  }
  if (field.indexType) {
    details.push(`索引 ${field.indexType}`);
  }
  if (field.identifier) {
    details.push('唯一标识');
  }
  if (field.flags) {
    details.push(`flags=${field.flags}`);
  }
  if (field.defaultValue !== undefined) {
    details.push(`默认值 ${field.defaultValue}`);
  }
  if (note) {
    details.push(note);
  }
  // the end of the property column marks the def target; hover and jump use it to return to def
  const suffix = field.synthetic || !field.source.path
    ? ''
    : `    ← ${path.basename(field.source.filePath)}:${field.source.line} <${field.source.path}>`;
  return `  ${field.name.padEnd(columnWidth)}  ${details.join('  ')}${suffix}`;
}

function syntheticColumnNote(field: TableFieldDescriptor): string {
  const note = SYNTHETIC_COLUMN_NOTES[field.sourcePath];
  if (note) {
    return note;
  }
  if (field.indexType) {
    return `带 ${field.indexType} 索引`;
  }
  return field.sourcePath ? `引擎列（${field.sourcePath}）` : '引擎列';
}


/**
 * DB table prefix (setting `kbengine.db.tablePrefix`; empty default = engine default `tbl_`,
 * from TABLE_PREFIX in entity_table_mysql.cpp). When set, table names, the schema view
 * and the SQL templates are replaced from one source, targeting projects with a non-default prefix.
 */
export function resolveSchemaTablePrefix(): string {
  const configured = vscode.workspace.getConfiguration('kbengine').get<string>('db.tablePrefix', '');
  const trimmed = configured.trim();
  return trimmed.length > 0 ? trimmed : DB_TABLE_PREFIX;
}


// SRC-012: types.xml storage form and usage reverse-scan index moved out (see databaseSchemaTypeStorage.ts)
export {
  buildTypeStorageUsageIndex,
  buildTypeStorageUsageIndexPhased,
  cancelTypeStorageUsageColdBuild,
  findTypeStorageUsages,
  findTypeStorageUsagesReadOnly,
  flushTypeStorageUsageColdBuildForTests,
  getPendingTypeStorageColdBuildCount,
  getTypeStorageColdBuildGaugeForTests,
  getTypeStorageShape,
  getTypeStorageUsageIndexReadOnly,
  indexTypeStorageUsageEntries,
  indexTypeStorageUsagesBySourceLine,
  invalidateTypeStorageUsageIndex,
  onTypeStorageUsageIndexPublished,
  replaceTypeStorageUsageForEntity,
  setTypeStorageUsageBackgroundDispatcher
} from './backend/databaseSchemaTypeStorage';
export type {
  BackgroundSchemaTaskDispatcher,
  TypeStorageShape,
  TypeStorageUsage,
  TypeStorageUsageColdBuildOptions,
  TypeStorageUsageColdBuildOutcome
} from './backend/databaseSchemaTypeStorage';
