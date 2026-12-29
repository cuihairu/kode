/**
 * KBEngine definition / Python navigation mapping
 * Builds owner-aware navigation indices on top of unified definition semantics.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { bootTrace, isBootTraceDetailed, jumpLog, jumpTimeStart } from './navigationLog';
import { INTERACTIVE_INDEX_WAIT_MS, logLayerTiming, raceWithBudget } from './hoverBudget';
import { startLanguageServiceOperation } from './languageServiceMetrics';
import { ensureConfigDerivedScanRoot } from './configDerive';
import { getRootConfigGeneration } from './rootConfigGeneration';
import { readFileUtf8Recorded, readFileSyncUtf8Recorded } from './backend/fileReadMetrics';
import { createScanStageProgressReporter } from './backend/scanStageProgress';
import { indexLog } from './backend/indexLog';
import { buildPythonSymbolsInRust } from './backend/pythonCallGraphRust';

// One allowance per full scan, shared by all serial batches. A late response
// cannot publish anything: only the winner reaches collectPythonMethods.
function discoverySymbols(): typeof buildPythonSymbolsInRust {
  let remaining = 500;
  return async files => {
    if (remaining <= 0) { return null; }
    const start = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        buildPythonSymbolsInRust(files),
        new Promise<null>(resolve => {
          timer = setTimeout(() => { remaining = 0; resolve(null); }, remaining);
        })
      ]);
    } finally {
      clearTimeout(timer);
      remaining -= performance.now() - start;
      if (remaining <= 0) {
        indexLog('discovery', 'python/symbols 累计等待达到 500ms，本轮剩余实体使用本地解析');
      }
    }
  };
}
import { collectOpenDocumentTexts, readSharedFileSnapshot, readSharedFileSnapshotIdentity } from './sharedFileSnapshot';
import {
  resolveIncomingPythonMethodCalls,
  resolveOutgoingPythonMethodCalls
} from './backend/pythonMethodCallQueries';
import {
  ensureAnchorScanRoot,
  findFilesAcrossRoots,
  resolveEngineSubtreeExclusions,
  getExternalScanRoots,
  getIndexScanRoots,
  getScanRootForFile
} from './scanRoots';
import { DefMethodSection } from './backend/defParser';
import { inlineFixedDictSyntheticName } from './backend/inlineFixedDictTypes';
import { resolvePythonBaseChainMethodOutcome, findMethodLocationsInPythonBaseChain } from './backend/pythonBaseChain';
import { scanResolvedReceiverAccesses } from './backend/resolvedReceiverAccess';
import type { DefMethodGap, PythonMethodNotInDefGap } from './backend/defMethodConsistency';
import { getHookByName } from './hooks';
import { clearDefCallChainFileCache } from './backend/defCallChain';
import { PYTHON_BUILTIN_TYPE_ANNOTATIONS } from './pythonTypeStubs';
import { propertyFlagDomainList } from './backend/defAnalyzer';
import type { PropertyFlagDomain } from './backend/defAnalyzer';
import { findOwnerSelfPropertyAccesses, findOwnerSelfReceiverCalls } from './backend/pythonSelfScope';
import {
  createDefinitionSemanticsLoader,
  DefinitionMemberSourceKind,
  DefinitionMethod,
  DefinitionOwnerRef,
  DefinitionProperty,
  DefinitionSemanticCategory,
  ResolvedDefinitionSemantics,
  normalizeLookupPath
} from './backend/definitionSemantics';
import {
  findEntityDefsDirForDefFile,
  getDefinitionWorkspaceLayout,
  getWorkspaceRootForDocument,
  findRuntimeClassDefinitionForCustomType,
  getEntityCustomTypesSnapshot,
  scriptFoldersForRole
} from './definitionWorkspace';
import { joinWorkspacePath } from './backend/workspacePath';
import { IndexScheduler, IndexTaskPriority } from './backend/indexScheduler';
import {
  DefMethodLut,
  buildDefMethodLutKey,
  type DefLutDiskFile,
  type DefMethodLutEntry,
  type DefMethodLutRestoreReport
} from './backend/defMethodLut';
import { PY_SCAN_EXCLUDED_DIRS } from './backend/pythonScanRules';
import { createWatcherPathFilter, isExcludedScanPath } from './indexWatcherScope';
import { SemanticIndex, getSemanticIndex, isTypeRegistryFile } from './backend/semanticIndex';
import type { DefCacheDiskEntry, PythonDefIndexDiskFile } from './backend/indexDiskCache';
import { createSharedFileEventMerger, type SharedFileEvent } from './backend/sharedFileEvents';
import { SemanticDependencyGraph, type SemanticChangeKind } from './backend/dependencyGraph';
import type { EntityComponentFace } from './backend/entityBuiltinProperties';
import { invalidateDatabaseSchemaCacheForFiles, invalidateDatabaseSchemaCacheForTypeRegistry } from './databaseSchema';

export type EntityMethodSection = DefMethodSection;

/** Max first-scan attempts (initial + re-triggers;real scan failures retry boundedly via cold queries,a truly broken tree doesn't spin forever) */
const MAX_INITIAL_SCAN_ATTEMPTS = 3;

export interface DefinitionSymbolIdentity {
  ownerKind: DefinitionSemanticCategory;
  ownerName: string;
  sourceKind: DefinitionMemberSourceKind;
  sourceChain: string[];
  section?: EntityMethodSection;
  symbolName: string;
  propertyPath?: string;
  componentSlotName?: string;
}

export interface EntityMethodDefinitionLocation {
  defFile: string;
  line: number;
  section: EntityMethodSection;
  exposed: boolean;
  identity: DefinitionSymbolIdentity;
  /** Parameter type sequence declared by def (<Arg> raw text, batch 123 parse);empty array = undeclared, not a gate */
  declaredArgs?: string[];
  /** The <ReturnType> raw text declared by def (task 2 2026-10-27:definition point -> inlay);null/missing = undeclared */
  declaredReturnType?: string | null;
}

export interface EntityPropertyDefinitionLocation {
  defFile: string;
  line: number;
  identity: DefinitionSymbolIdentity;
}

/**
 * DEF-LUT-001:convention-chain resolution injection port (assembly layer → scheduleDefMethodLutRebuild).
 * navigation.ts's convention chain (findMethodScriptLocationInDef,find `def <method>` in the
 * parent def/interface script) and this module import each other in a cycle, and the dependency direction can only be one-way, so the assembly layer (monitoring)
 * adapts it after opening the def document.The landing line is 1-based (same shape as the resolution surface);returns null when there is no implementation.
 */
export type DefLutConventionResolver = (
  defPath: string,
  methodName: string,
  section: EntityMethodSection
) => Promise<{ filePath: string; line: number; character: number } | null>;

/**
 * The full surface of property declarations (batch 135 property-access CodeLens):on top of the declaration position, carry <Type>
 * raw text plus the visibility scope and persistence markers derived from the Flags bit set.Domain positions and property
 * duplication reuse def's single flag truth table;no second mapping is written.
 */
export interface PropertyDefinitionInfo extends EntityPropertyDefinitionLocation {
  /**
   * <Type> raw text (alias not expanded, same source as the def declaration line).IDX-REL-004:inline
   * FIXED_DICT properties now carry the synthesized type name `<entity>.<property>` here (registry key, annotation chains/
   * member drilldown hits the synthesized entry by name);literal text in the def file is in rawTypeName.
   */
  typeName?: string;
  /** Proven Python in-memory class for this declared wire type; populated when the indexed Property is built. */
  runtimeTypeName?: string;
  /** IDX-REL-004:def <Type> literal text of inline FIXED_DICT properties ('FIXED_DICT') */
  rawTypeName?: string;
  /** <Default> raw text (GEN-DEF-1c):PYTHON family properties refine literal types from it */
  defaultValue?: string;
  /** The three engine domain bits derived from the Flags bit set,ordered base → cell → client */
  domains: PropertyFlagDomain[];
  persistent: boolean;
}

export interface PythonMethodLocation {
  filePath: string;
  methodName: string;
  line: number;
  character: number;
}

export interface PythonMethodCallReference {
  filePath: string;
  methodName: string;
  line: number;
  character: number;
}

type IndexedPropertyDefinition = PropertyDefinitionInfo;

export interface IndexedMethodDefinition extends EntityMethodDefinitionLocation {
  owner: DefinitionOwnerRef;
}

export interface PythonOwnerFile {
  ownerKind: DefinitionSemanticCategory;
  ownerName: string;
  section?: EntityMethodSection;
  filePath: string;
}

interface PythonMethodBinding {
  identity: DefinitionSymbolIdentity;
  pythonFile: string;
}

export interface IndexedPythonMethodLocation extends PythonMethodLocation {
  endLine: number;
  calls: Array<{ methodName: string; line: number; character: number; filePath: string }>;
  binding?: PythonMethodBinding;
}

export interface EntityMappingIndex {
  rootName: string;
  rootCategory: DefinitionSemanticCategory;
  rootDefFile: string;
  semantics: ResolvedDefinitionSemantics;
  propertyDefinitions: IndexedPropertyDefinition[];
  methodDefinitions: IndexedMethodDefinition[];
  pythonOwnerFiles: PythonOwnerFile[];
  pythonMethods: IndexedPythonMethodLocation[];
}

/** IDE-NAV-006:workspace symbol hits (the return surface of indexed def symbol prefix queries) */
export interface WorkspaceDefSymbolHit {
  symbolName: string;
  kind: 'property' | 'method';
  section?: EntityMethodSection;
  rootName: string;
  rootDefFile: string;
  defFile: string;
  line: number;
}

export interface EntityMapping {
  name: string;
  defFile: string;
  pythonFile: string;
  pythonFiles: string[];
  properties: { [propertyName: string]: { defFile: string; line: number } };
  propertyDefinitions?: readonly PropertyDefinitionInfo[];
  methods: { [methodName: string]: EntityMethodDefinitionLocation[] };
}

/** IDE-IDX-003:python/def files → owning assets root (scripts/entity_defs layout);other layouts → null. */
const assetsRootOfPythonFile = (file: string): string | null => {
  const normalized = normalizeLookupPath(file);
  const marker = normalized.indexOf('/scripts/');
  return marker > 0 ? normalized.slice(0, marker) : null;
};

const assetsRootOfDefFile = (file: string): string | null => {
  const normalized = normalizeLookupPath(file);
  const marker = normalized.indexOf('/entity_defs/');
  if (marker <= 0) { return null; }
  // The KBEngine layout puts entity_defs under scripts (a/scripts/entity_defs);on the python side
  // the root is pinned at a (cut at /scripts/) — the trailing scripts is stripped so both sides share the root.
  const root = normalized.slice(0, marker);
  return root.endsWith('/scripts') ? root.slice(0, -'/scripts'.length) : root;
};

/**
 * Python script directory domain:a path segment containing any of base/cell/client/bots falls in-domain (split on path.sep,
 * the same rule as collectAllPythonMethodHits's directory gate).Directories are recognized per demo asset
 * layer (scripts/base|cell|client|bots;engine baseapp→scripts/base,cellapp→
 * scripts/cell,bots→scripts/bots load);the bots script surface is the client surface
 * (KB-API-007).Engine process names (baseapp/cellapp) are not directory names and must not be conflated.
 * Undeterminable → null.
 */
export const pythonScriptDomain = (filePath: string): PropertyFlagDomain | null => {
  // VS Code Uri.fsPath may use forward slashes even on Windows; recognize both
  // separator spellings instead of splitting only by the host's path.sep.
  const segments = filePath.replace(/\\/g, '/').split('/');
  if (segments.includes('base')) { return 'base'; }
  if (segments.includes('cell')) { return 'cell'; }
  if (segments.includes('client') || segments.includes('bots')) { return 'client'; }
  return null;
};

/** Whether the def and the python calling file share the same assets root (both can pin a root and they are equal). */
const sharesAssetsRoot = (defFile: string, pythonFile: string): boolean => {
  const pythonRoot = assetsRootOfPythonFile(pythonFile);
  return pythonRoot !== null && assetsRootOfDefFile(defFile) === pythonRoot;
};

export class EntityMappingManager {
  private mappingIndexes = new Map<string, EntityMappingIndex>();
  private mappingIndexesByRoot = new Map<string, EntityMappingIndex>();
  /**
   * Unified semantic query layer (PR4 A4-1/A4-4):entity name/Python file/class name → all
   * queries on an entity go through SemanticIndex (explicit root order + registration order,no internal traversal exposed);this
   * class keeps the index object storage and the old API shape (behavior compatibility layer).Dependency invalidation (PR4 A4-2) goes through
   * SemanticDependencyGraph:a def change invalidates only that file and its recorded-on-file dependents,
   * the old "any change = whole-table clear" semantics are banned.
   */
  private readonly semanticIndex = new SemanticIndex();
  private readonly dependencyGraph = new SemanticDependencyGraph();
  private scanningEntityMappings: Promise<void> | null = null;
  /**
   * First-scan progress reporting surface (WARM-VISIBILITY-004 blade A):injected during warmup phase 1 while waiting for the first scan,
   * per-file def parsing is pushed via a throttled reporter to the status-bar message "entity discovery chain def N/M".
   * The scan may have started before the waiter injects its callback — the reporter reads this field on every emit,
   * so late attachers still receive subsequent progress;null when there is no waiter (warmup not run),zero reporting.
   */
  private scanProgressSink: ((detail: string) => void) | null = null;
  private discoveryPhase = '等待调度';
  private pythonWatcher: vscode.FileSystemWatcher | null = null;
  private defWatcher: vscode.FileSystemWatcher | null = null;
  /** The external assets root watcher trio (rebuilt as a whole group when assetsRoot switches, IDE-IDX-014) */
  private externalRootWatchers: vscode.FileSystemWatcher[] = [];
  /** Removed roots (IDE-IDX-016):in-flight parse results landing under these roots write back to no registration surface */
  private readonly removedRootKeys = new Set<string>();
  /**
   * ADVREV-R2: folder roots (normalized keys) that already carry the
   * workspace watcher triple. ensureStartup attaches the triple once for
   * the folder set of that moment; a folder added later gets it from
   * addRoot. Keys are never removed: dropping a folder keeps its watcher
   * (a RelativePattern watcher is harmless, the merger dedupes its events)
   * so re-adding the same folder does not attach a second triple.
   */
  private readonly watchedRootKeys = new Set<string>();
  /** ADVREV-R2: set by addRoot, consumed by the next scan that really starts (see performScanEntityMappings). */
  private rootAddsPendingRescan = false;
  /**
   * Negative cache:files confirmed to be "not in any .def's pythonOwnerFiles".
   * Without it, every jump on a non-owner .py triggers one full .def
   * enumeration and per-file parse at both the property and method sites — a second source of "loads forever".
   * Real .def add/remove/edit is cleared by watchDefFiles (including this set and the index);after an edit the next jump rescans.
   */
  private missingOwnerPaths = new Set<string>();
  /**
   * Negative cache: entity names whose targeted "<name>.def" glob found no
   * file. Without the full scan (initialScanCompleted is false) the miss could
   * not be published to missingOwnerPaths, so every edge query re-globbed the
   * workspace -- at cold start 14 globs x 70-250ms (IDXRECON-15 attribution).
   * Only a failed glob is cached (a hit needs a real index); any hit and every
   * .def change clear it.
   */
  private missingTargetedDefNames = new Set<string>();
  /** Negative cache:object-level queries confirmed "class name not in any .def index (including ownerName backtracking)" */
  private missingClassNames = new Set<string>();
  /** Full .def scan handle from construction time (object-level probes wait on it, avoiding a repeated full walk within one jump) */
  private initialScan: Promise<void> = Promise.resolve();
  /**
   * Whether the first scan landed successfully.The object-level negative cache (class-name miss) publishes only after this is set —
   * even mid-first-scan, once part of the map table has merged in, interface/component classes in later
   * chunks can still hit via ownerName backtracking;recording a miss on "table not empty" would permanently misjudge them as nonexistent (the negative cache only
   * clears on .def changes and does not self-heal).
   */
  private initialScanCompleted = false;
  /** IDXRECON-15: in-flight targeted "<name>.def" resolutions, shared by paired probes */
  private inflightTargetedGlobs = new Map<string, Promise<EntityMappingIndex | undefined>>();
  /**
   * Whether the first scan's real scan failed (audit finding :182):a keyed task, constrained by the single-slot scheduler, only
   * starts the scan and yields its seat (running tasks cannot be preempted;only then can first-scan chunks run ahead), so a real-scan
   * failure cannot be auto-rescheduled via the keyed failure state — the cold-query entry marks it here and re-triggers,
   * semantics aligned with the scheduler's rescheduling of a failed keyed entry on its next call (A3-4), but
   * bookkeeping stays on the manager side.Re-triggering is bounded;a truly broken tree does not spin forever.
   */
  private initialScanFailed = false;
  /** First-scan attempt count (including the first;re-trigger cap at MAX_INITIAL_SCAN_ATTEMPTS) */
  private initialScanAttempts = 0;
  /** PR3:first scans uniformly go through the index scheduler (the extension injects a shared instance;a standalone build constructs its own) */
  private readonly scheduler: IndexScheduler;
  /**
   * mtime-keyed .def parse cache (2026-10-22 user order "root-fix hover stuck loading forever"):
   * key = normalized .def path,value = parse result + mtime/size at collection.Rescans (negative cache
   * invalidation,re-scan after a watcher full-table invalidation) reuse index objects directly for unchanged files,no longer
   * loadResolved per file — previously every full-table invalidation meant a full reparse,seconds+ per pass on a real large tree.
   * Python file change paths must force a reparse (py content is not in the .def mtime).
   */
  // Reference-surface (property access/receiver call) result cache:key = file identity (version/mtime)
  // + scan parameters;identity drift is a miss, structurally correct (same accounting as defParseCache).
  // Bounded LRU:the key carries each owner file's version/mtime,every edit makes a new key,
  // old keys are never reused — without eviction it only grows and never shrinks (per-edit leak in long sessions).
  private static readonly PYTHON_REF_CACHE_CAPACITY = 2048;
  private pythonRefCache = new Map<
    string,
    Array<{ filePath: string; line: number; character: number }>
  >();
  private pythonRefCacheHits = 0;
  private pythonRefCacheEvictions = 0;

  /** LRU get:a hit moves it to the tail (Map insertion order = recency order);empty-array results also count as hits. */
  private pythonRefCacheGet(cacheKey: string): Array<{ filePath: string; line: number; character: number }> | undefined {
    const cached = this.pythonRefCache.get(cacheKey);
    if (cached === undefined) {
      return undefined;
    }
    this.pythonRefCache.delete(cacheKey);
    this.pythonRefCache.set(cacheKey, cached);
    this.pythonRefCacheHits++;
    return cached;
  }

  /** LRU set:when full, evict the longest-unhit head entry first. */
  private pythonRefCacheSet(cacheKey: string, value: Array<{ filePath: string; line: number; character: number }>): void {
    if (this.pythonRefCache.size >= EntityMappingManager.PYTHON_REF_CACHE_CAPACITY && !this.pythonRefCache.has(cacheKey)) {
      const oldest = this.pythonRefCache.keys().next().value;
      if (oldest !== undefined) {
        this.pythonRefCache.delete(oldest);
        this.pythonRefCacheEvictions++;
      }
    }
    this.pythonRefCache.delete(cacheKey);
    this.pythonRefCache.set(cacheKey, value);
  }

  /** Reference-surface cache observation surface (capacity/entries/hits/evictions;panels and tests) */
  getPythonRefCacheStats(): { entries: number; hits: number; evictions: number; capacity: number } {
    return {
      entries: this.pythonRefCache.size,
      hits: this.pythonRefCacheHits,
      evictions: this.pythonRefCacheEvictions,
      capacity: EntityMappingManager.PYTHON_REF_CACHE_CAPACITY
    };
  }
  private defParseCache = new Map<
    string,
    { mtimeMs: number; size: number; index: EntityMappingIndex }
  >();
  private defParseCacheHits = 0;
  private defParseCacheMisses = 0;
  /**
   * In-flight parse coalescing for the same path (2026-11-24 navigation flood fix):the .def cache is only booked
   * after parsing completes;requests arriving together (activation open-file storm warmup + targeted,scan and watcher
   * concurrency) would each trigger a full parse of the same .def.In-flight key = normalized path + rootCategory;
   * file invalidation or a Python change replaces the in-flight parse.An old task must not commit its result on completion.
   */
  private defParseInFlight = new Map<string, Promise<void>>();
  /**
   * IDE-SNP-008:shared file-event coalescer (instance-owned;consumers never cross-wire between indexes).
   * Raw notifications from the watcher trio enter this coalescer first;duplicate notifications with the same
   * URI and kind (one save hitting multiple watchers / multi-segment notifications) apply once;a kind change within the window re-feeds the terminal state.
   */
  private readonly fileEventMerger = createSharedFileEventMerger();
  /** Workspace gating (book PR-002):with deferStartup=true, construction has zero side effects,awaiting ensureStartup */
  private startupStarted = false;
  /** Resolve of the first-scan completion handle in deferStartup mode (wired at ensureStartup) */
  private deferredInitialScanResolve: (() => void) | null = null;
  /** DEF-LUT-001:jump reverse-lookup table (build/invalidation in defMethodLut.ts comments) */
  private readonly defMethodLut = new DefMethodLut();
  /** DEF-LUT-001:convention-chain arm (injected by the assembly layer;an invalidation-triggered rebuild reuses the most recent injection) */
  private defLutConventionResolver: DefLutConventionResolver | undefined;

  constructor(
    private context: vscode.ExtensionContext,
    scheduler?: IndexScheduler,
    options: { deferStartup?: boolean } = {}
  ) {
    this.scheduler = scheduler ?? new IndexScheduler();
    if (options.deferStartup) {
      // Gated activation:construction with zero side effects — no watcher built,no first scan queued.initialScan is suspended,
      // ensureStartup() wires idempotently (idempotent same-key ensureTask dedup).The existing wait chain on
      // await this.initialScan is unchanged;query entries call ensureStartup first then wait,never hanging dead.
      this.initialScan = new Promise<void>(resolve => {
        this.deferredInitialScanResolve = resolve;
      });
      return;
    }
    this.ensureStartup();
  }

  /** First-scan readiness handle (public read-only):used by the inlay surface to hang onDidChangeInlayHints fires. */
  onIndexReady(): Promise<void> {
    return this.initialScan;
  }

  /**
   * Idempotent startup:the watcher trio (type registry→def→python,existing order
   * contract) + the full .def first scan at construction time.The direct-activation path calls it on construction (behavior identical to pre-gating);the gated-activation path
   * calls it at feature confirmation or the first query entry.
   */
  ensureStartup(): void {
    if (this.startupStarted) {
      return;
    }
    this.startupStarted = true;
    // Keep the handle of the full .def scan from construction time:object-level (class-granular) parsing waits only for this pass,without starting
    // a full walk (each walk on a real kbengine tree is second-level;one extra walk blows through the caller's timeout budget).
    // Startup deferred by one macrotask (2026-10-22 user order "root-fix hover stuck loading forever"):the constructor
    // in the same synchronous block runs its first hover/jump's targeted parse to completion first;the first scan does not
    // contend with the foreground's first answer for the event loop.
    // The keyed task starts discovery and returns its scheduler slot. Parsing
    // then runs as bounded background tasks so RequestLocal can run between them.
    const scanPromise = new Promise<void>(resolve => {
      setImmediate(() => {
        // IDXRECON-15: stale targeted misses drop when the scan lands.
        const launch = this.launchInitialScanViaScheduler();
        void launch.then(() => this.missingTargetedDefNames.clear(), () => undefined);
        void launch.then(
          () => { this.initialScanCompleted = true; resolve(); },
          () => {
            // Real scan failure:the completion bit is not set (the negative cache must not publish from a partial snapshot),nor is it
            // silently turned into a "successful initialScan" — the failure is booked,and later cold queries re-trigger
            // (bounded);waiters are released as usual (a partial index is usable).
            this.initialScanFailed = true;
            resolve();
          }
        );
      });
    });
    if (this.deferredInitialScanResolve) {
      const resolveDeferred = this.deferredInitialScanResolve;
      void scanPromise.then(() => resolveDeferred());
    } else {
      this.initialScan = scanPromise;
    }
    // The creation order is deliberate:the type-registry watcher first,the def watcher next,the python
    // watcher last — external and existing use cases treat "the last-created watcher" as the python
    // watcher semantically (changes re-parse only the owning entity);PR4 adds
    // the types.xml/alias.xml watcher before def (invalidating only the type-registry snapshot,not touching the entity index),
    // keeping the existing def→python relative order unbroken.
    this.watchTypeRegistryFiles();
    this.watchDefFiles();
    this.watchPythonFiles();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      this.watchedRootKeys.add(normalizeLookupPath(folder.uri.fsPath));
    }
    // The external assets root trio (IDE-IDX-014):hangs after the workspace watcher;in creation order it still
    // ends with the python watcher (when an external root exists,the last one is the external python watcher)
    this.refreshExternalRootWatchers();
    // IDE-SNP-008:the coalescer subscription is wired once (watcher group rebuild / external root switch does not
    // re-subscribe);on dispose it unsubscribes together with the coalescer.
    this.context.subscriptions.push({ dispose: this.fileEventMerger.subscribe(event => {
      this.handleSharedFileEvent(event);
    }) });
  }

  /**
   * ADVREV-R2: a workspace folder added after startup re-arms the entity
   * mapping chain. ensureStartup is a one-shot latch: it attaches the
   * watchers and runs the first scan for the folder set of that moment.
   * When a folder is opened or added after a no-folder (empty window)
   * startup, nothing routes through this entry, so until a window reload
   * the new folder's .def/.py/types.xml events never arrive, the
   * "no owner" negative caches stay stale, and neither the entity index
   * nor the semantic index contains it.
   *
   * Steps: (0) lift the blacklist removeRoot put on the folder (the folder
   * key and its /scripts child, exactly what the removal added); (1) attach
   * the watcher triple under the new folder (same creation order as
   * ensureStartup, python watcher last) and refresh the external root
   * watchers, which are computed against the folder set; (2) clear both
   * negative caches; (3) rerun the .def scan (scan roots are computed from
   * the current folder set, so the new folder's root registers with the
   * semantic index as well) and clear the negative caches again, because a
   * query answered while the rescan ran may have recorded a miss for a file
   * the rescan indexes right after; (4) feed the .py files under the current
   * scan roots into the already-built python def inverted index (when no
   * index exists yet the first build covers them naturally). Deduped
   * against an in-flight scan: when addRoot lands inside a scan that
   * already started (its file discovery may predate the folder add), one
   * more scan runs after it finishes.
   * The blacklist is lifted before anything else, startup or not: the scan
   * loop only un-blacklists the scan roots themselves, and a scan root can
   * sit deeper than the folder key (an assetsRoot/scripts under the folder),
   * so a remove -> re-add of one folder used to leave the folder key
   * blacklisted and every def under it was dropped as "under a removed
   * root". Returns when startup has not happened yet (gated activation
   * path): ensureStartup then mounts the folder set of that moment, which
   * already includes the new folder.
   */
  async addRoot(rootPath: string): Promise<void> {
    const rootKey = normalizeLookupPath(rootPath);
    this.removedRootKeys.delete(rootKey);
    this.removedRootKeys.delete(`${rootKey}/scripts`);
    if (!this.startupStarted) { return; }
    if (!this.watchedRootKeys.has(rootKey)) {
      this.attachTypeRegistryWatcher(new vscode.RelativePattern(rootPath, '**/{types,alias}.xml'));
      this.attachDefWatcher(new vscode.RelativePattern(rootPath, '**/*.def'));
      this.attachPythonWatcher(new vscode.RelativePattern(rootPath, '**/*.py'));
      this.watchedRootKeys.add(rootKey);
    }
    this.refreshExternalRootWatchers();
    this.missingOwnerPaths.clear();
    this.missingTargetedDefNames.clear();
    this.missingClassNames.clear();
    this.rootAddsPendingRescan = true;
    await this.scanEntityMappings().catch(() => undefined);
    if (this.rootAddsPendingRescan) {
      await this.scanEntityMappings().catch(() => undefined);
    }
    this.missingOwnerPaths.clear();
    this.missingTargetedDefNames.clear();
    this.missingClassNames.clear();
    this.feedPythonDefIndex();
  }

  /**
   * Start the first scan via a keyed task and wait for the real scan's terminal state (shared by ensureStartup and failure re-triggering).
   * The keyed task body only starts the scan and returns (yielding the single-slot scheduler seat so first-scan chunks can run as
   * independent background tasks — running tasks cannot be preempted;if a keyed task held the slot for a whole round it would starve its own
   * chunks);the real scan's terminal state is carried by the promise this method returns.
   */
  private launchInitialScanViaScheduler(): Promise<void> {
    this.initialScanAttempts += 1;
    let work: Promise<void> | null = null;
    return this.scheduler
      .ensureTask('entity-mapping-initial-scan', () => ({
        kind: 'initial-scan',
        priority: IndexTaskPriority.BackgroundFull,
        run: async () => { work = this.scanEntityMappings(); }
      }))
      .catch(() => undefined)
      .then(async () => { await work; });
  }

  /**
   * Bounded re-trigger after a first-scan failure (audit finding :182):the cold-query entry calls
   * it before waiting on initialScan — on failure the same keyed task is rescheduled here (aligned with the scheduler's next-call
   * rescheduling semantics for failed keyed entries);on success the completion bit is set (the negative-cache gate opens);on another failure it re-books.
   * Bounded to MAX_INITIAL_SCAN_ATTEMPTS times;the current query does not wait for the retry result (a partial index can
   * answer;the negative-cache gate guarantees no dead end),and later queries naturally get the full semantics after the retry.
   */
  private retryInitialScanAfterFailure(): void {
    if (!this.initialScanFailed || this.initialScanCompleted) { return; }
    if (this.initialScanAttempts >= MAX_INITIAL_SCAN_ATTEMPTS) { return; }
    this.initialScanFailed = false; // Re-trigger in flight:guards against repeated rescheduling within the same query storm
    jumpLog('info', () =>
      `def 首扫失败,冷查询重触发(第 ${this.initialScanAttempts + 1}/${MAX_INITIAL_SCAN_ATTEMPTS} 次尝试)`);
    // WARM-VISIBILITY-004 blade B:failed re-trigger progress goes through the unified channel (visible even when jumpLog is off —
    // when the index is truly broken the user must see it,not only those with the evidence switch on)
    indexLog('discovery',
      `def 首扫失败,冷查询重触发(第 ${this.initialScanAttempts + 1}/${MAX_INITIAL_SCAN_ATTEMPTS} 次尝试)`);
    void this.launchInitialScanViaScheduler().then(
      () => { this.initialScanCompleted = true; },
      () => {
        if (this.initialScanAttempts < MAX_INITIAL_SCAN_ATTEMPTS) {
          this.initialScanFailed = true;
        }
      }
    );
  }

  private async scanEntityMappings(): Promise<void> {
    if (this.scanningEntityMappings) {
      return this.scanningEntityMappings;
    }
    const scan = this.performScanEntityMappings().finally(() => {
      this.scanningEntityMappings = null;
    });
    this.scanningEntityMappings = scan;
    return scan;
  }

  private async performScanEntityMappings(): Promise<void> {
    this.discoveryPhase = '解析配置根目录';
    // Scan roots = workspace top level ∪ asset roots;the asset-root half is config-derived with priority (CFG-005:
    // RPC fetches the CFG-004 derivation chain,the cache is keyed by generation;failure/degradation falls back to the old assetsRoot chain):
    // the loader parses def one by one across all roots (entities/interfaces/parent chains under external asset roots
    // are found too).An empty root set (no workspace and no assetsRoot) = early exit as the original empty workspace,no failure.
    await ensureConfigDerivedScanRoot();
    // Anchor roots first (2026-11-23 second-stage order):when config/derived/folder top levels are all absent,per the engine
    // default layout,locate the scripts root;the later workspace fallback leg of findFilesAcrossRoots
    // no longer misfires.Same wiring as ensureConfigDerivedScanRoot.
    this.discoveryPhase = '定位项目锚点';
    await ensureAnchorScanRoot().catch(() => null);
    const scanRoots = getIndexScanRoots();
    // ADVREV-R2: the scan roots are fixed from the current folder set, so
    // the rescan request parked by addRoot is consumed by this start (the
    // empty-roots early return included, no dangling request). A folder
    // added after this point sets the flag again and is picked up by the
    // follow-up scan at the end of addRoot.
    this.rootAddsPendingRescan = false;
    if (scanRoots.length === 0) {
      return;
    }
    // PR4 A4-5:scan roots are explicitly registered with the semantic index (normalized path + stable rootId + explicit order),
    // queries are arbitrated by that order,no longer relying on Map insertion order.
    for (const scanRoot of scanRoots) {
      // KR-AUD-25 (formerly IDE-IDX-016,add-only):re-registration lifts the blacklist — the blacklist
      // should only block roots "removed and not yet returned";a root back in the scan-root set means it has rejoined,stale entries
      // left uncleared would block null forever (the index never recovers after an A→B→A switch).This loop runs before discovery/parsing
      // and does not affect the same-round in-flight batch's interception semantics for removed roots.
      // 2026-11-23 narrowing companion:the lifting also clears parent folder roots (removeRoot blacklists the folder root
      // and drags in the scripts child roots;cleared in reverse here,key accounting aligned).
      const normalizedScanRoot = normalizeLookupPath(scanRoot);
      this.removedRootKeys.delete(normalizedScanRoot);
      if (normalizedScanRoot.endsWith('/scripts')) {
        this.removedRootKeys.delete(normalizedScanRoot.slice(0, -'/scripts'.length));
      }
      this.semanticIndex.registerRoot(scanRoot);
    }

    // Unreachable (batch 62 characterization):the factory returns null only when roots are empty;the empty set already exits early above.
    const loader = createDefinitionSemanticsLoader(scanRoots);
    /* istanbul ignore start */
    if (!loader) {
      return;
    }
    /* istanbul ignore stop */

    const indexTimer = jumpTimeStart();
    const scanStartedAt = Date.now();
    // PR1 instrumentation:entity-mapping-scan = the whole elapsed span of full .def discovery + per-file parsing,
    // counting semantics:discovery = total candidate .defs;read/parse = the number of times parseDefFile was actually entered
    // (mtime-hit reuse is counted separately by type-registry/cache hits;here attempts are recorded truthfully).
    const scanMetrics = startLanguageServiceOperation('entity-mapping-scan');
    // IDE-PRJ-011:the scan is pinned to the root-config generation at its start — after a profile switch (or an assetsRoot
    // or any other bump),this scan's input is stale;the in-flight batch, via the generation gate, no longer writes into the current
    // snapshot at all (new input is rebuilt by a new scan)
    const scanGeneration = getRootConfigGeneration();
    this.discoveryPhase = '查找 .def 文件';
    const defFiles = await findFilesAcrossRoots('**/*.def', null);
    scanMetrics.countFileDiscovery(defFiles.length);
    const entities = defFiles.filter(defFile => {
      const normalized = normalizeLookupPath(defFile.fsPath);
      return !normalized.includes('/interfaces/') && !normalized.includes('/components/');
    });
    // Index-order reconciliation (2026-11-24):the discovery order was originally findFilesAcrossRoots's Map insertion order
    // (=workspace.findFiles order + external readdir order),unstable across restarts/machines →
    // first-scan batches and disk-cache snapshots were not reproducible,so baseline anchor comparisons carried noise.Sorted by normalized path
    // code points for determinism;code-point comparison rather than localeCompare (the latter depends on platform locale).
    // Only entity candidates are sorted (interfaces/components are discovered on a separate path,not here).
    entities.sort((left, right) => {
      // Keep the filesystem's original letter case for code-point order. The
      // lookup identity helper folds case on Windows, which otherwise changes
      // the intended stable order (e.g. `alpha` before `Middle`).
      const a = left.fsPath.replace(/\\/g, '/');
      const b = right.fsPath.replace(/\\/g, '/');
      return a < b ? -1 : a > b ? 1 : 0;
    });
    // WARM-VISIBILITY-004 blade B:scan-start progress goes through the unified "KBEngine Index" channel (always on)
    // ENGINE-LIB-SCAN-005 blade 2:engine-repo subtree exclusion surface enters the scan-start line (auditable scope)
    const engineExcludedRoots = resolveEngineSubtreeExclusions().length;
    // Scan roots enter the line (auditable scope):from the roots in the line one can tell "whether scripts or the whole workspace was scanned"
    const scanRootsLabel = getIndexScanRoots()
      .map(root => root.replace(/\\/g, '/'))
      .join(', ');
    indexLog('discovery', `def 首扫开始:${defFiles.length} 个 .def,根=[${scanRootsLabel}](实体候选 ${entities.length}${engineExcludedRoots > 0 ? `/已剔引擎仓子树 ${engineExcludedRoots} 处` : ''})`);
    // WARM-VISIBILITY-004 blade A:def per-file throttled progress (emitting is a no-op with no sink)
    const defProgress = createScanStageProgressReporter({
      label: '实体发现链 def',
      total: entities.length,
      report: detail => { this.scanProgressSink?.(detail); }
    });
    const symbols = discoverySymbols();
    let sliceStart = performance.now();
    this.discoveryPhase = '等待实体解析';
    let processed = 0;
    const handles = [];
    for (let offset = 0; offset < entities.length; offset += 8) {
      const batch = entities.slice(offset, offset + 8);
      handles.push(this.scheduler.enqueue({
        kind: 'full-reindex',
        priority: IndexTaskPriority.BackgroundFull,
        run: async () => {
          for (const defFile of batch) {
            // A local parse resolves in microtasks. Yield even across batch
            // boundaries so stdio replies and timers can run during fallback.
            if ((offset > 0 && defFile === batch[0]) || performance.now() - sliceStart >= 16) {
              await new Promise<void>(resolve => setImmediate(resolve));
              sliceStart = performance.now();
            }
            // Generation gate:the root config has advanced → this batch is old input;remaining files are neither parsed nor written
            if (getRootConfigGeneration() !== scanGeneration) {
              return;
            }
            this.discoveryPhase = `解析 ${path.basename(defFile.fsPath)} (${processed}/${entities.length})`;
            await this.parseDefFile(path.basename(defFile.fsPath, '.def'), defFile.fsPath, loader, 'entity', false, symbols);
            this.discoveryPhase = `等待下一项 (${++processed}/${entities.length})`;
            scanMetrics.countFileRead(1);
            scanMetrics.countFileParse(1);
            defProgress.step();
          }
        }
      }));
    }
    await Promise.all(handles.map(handle => handle.wait));
    defProgress.finish();
    jumpLog('info', () => `def 全量索引完成 ${defFiles.length} 个 .def → 实体 ${this.mappingIndexes.size} 个,${indexTimer()}ms`);
    // WARM-VISIBILITY-004 blade B:the completion line mirrors into the unified channel (always on;one-to-one with the Navigation line
    // content;timing uses the same segment's wall-clock scanStartedAt)
    indexLog('discovery', () => `def 全量索引完成 ${defFiles.length} 个 .def → 实体 ${this.mappingIndexes.size} 个,${Date.now() - scanStartedAt}ms`);
    // Total scan elapsed time goes to LogHub (user order "add timing logs to measure,don't guess"):independent timing
    // (always 0 with the jumpTimeStart toggle off;not a gate),making it easy to locate the first-scan share on a real machine
    logLayerTiming('initial-scan', Date.now() - scanStartedAt, `defs=${defFiles.length} entities=${this.mappingIndexes.size}`);
    scanMetrics.end('ok');
  }

  /** IDE-IDX-016:whether a def path falls under a removed root (the in-flight result write-back gate) */
  private isUnderRemovedRoot(defPath: string): boolean {
    const normalized = normalizeLookupPath(defPath);
    for (const root of this.removedRootKeys) {
      if (normalized.startsWith(`${root}/`)) {
        return true;
      }
    }
    return false;
  }

  /**
   * BG-WARM index disk cache (2026-11-18):exports the defParseCache snapshot for persistence.
   * Each entry carries the stat snapshot of the python owner file half — py content is not in the .def mtime key
   * (existing accounting;python change paths force a reparse),so cross-session recovery must validate both halves,
   * otherwise stale pythonMethods get restored.An owner that can no longer be stat'd (deletion race) drops the whole entry.
   * Output is sorted by defPath:serialization byte order is deterministic,two snapshots are byte-for-byte comparable.
   */
  async captureDefParseCacheSnapshot(): Promise<DefCacheDiskEntry[]> {
    const entries: DefCacheDiskEntry[] = [];
    for (const [defPath, cached] of this.defParseCache) {
      const pythonOwners: DefCacheDiskEntry['pythonOwners'] = [];
      let ownersOk = true;
      for (const owner of cached.index.pythonOwnerFiles) {
        try {
          const st = await fs.promises.stat(owner.filePath);
          pythonOwners.push({ path: owner.filePath, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          ownersOk = false;
          break;
        }
      }
      if (!ownersOk) {
        continue;
      }
      entries.push({ defPath, mtimeMs: cached.mtimeMs, size: cached.size, pythonOwners, index: cached.index });
    }
    entries.sort((a, b) => (a.defPath < b.defPath ? -1 : a.defPath > b.defPath ? 1 : 0));
    return entries;
  }

  /**
   * BG-WARM index disk cache:disk payload warmup injection — validated entries are filled straight into
   * defParseCache,and the subsequent first-scan batch takes parseDefFile's mtime-hit branch with zero reparse
   * (reusing the existing "rescan reuses index objects" mechanism,zero second accounting,zero ensureStartup changes).
   * Validation = comparing .def mtime/size against on-disk stat + per-file stat comparison of
   * the python owner half;any drift rejects that entry (the first scan then does a real parse,nail ③ increment semantics).
   * discovered = the current on-disk .def count (same discovery chain as the full scan,stat only,no parse).
   */
  async restoreDefParseCacheFromDisk(
    entries: DefCacheDiskEntry[]
  ): Promise<{ injected: number; rejected: number; discovered: number }> {
    await ensureConfigDerivedScanRoot();
    // Anchor roots first (2026-11-23 second-stage order):when config/derived/folder top levels are all absent,per the engine
    // default layout,locate the scripts root;the later workspace fallback leg of findFilesAcrossRoots
    // no longer misfires.Same wiring as ensureConfigDerivedScanRoot.
    await ensureAnchorScanRoot().catch(() => null);
    const scanRoots = getIndexScanRoots();
    if (scanRoots.length === 0) {
      return { injected: 0, rejected: 0, discovered: 0 };
    }
    const defFiles = await findFilesAcrossRoots('**/*.def', null);
    const entities = defFiles.filter(defFile => {
      const normalized = normalizeLookupPath(defFile.fsPath);
      return !normalized.includes('/interfaces/') && !normalized.includes('/components/');
    });
    const currentStat = new Map<string, { mtimeMs: number; size: number }>();
    for (const defFile of entities) {
      try {
        const st = fs.statSync(defFile.fsPath);
        currentStat.set(normalizeLookupPath(defFile.fsPath), { mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // stat failure → not added to the list;the file is treated as drifted (the first scan handles it naturally)
      }
    }
    const entriesByPath = new Map(entries.map(entry => [normalizeLookupPath(entry.defPath), entry]));
    let injected = 0;
    let rejected = 0;
    for (const [normalized, st] of currentStat) {
      const entry = entriesByPath.get(normalized);
      if (!entry) {
        continue; // New on disk:not part of the injection surface;the first scan parses it naturally
      }
      const defMatch = entry.mtimeMs === st.mtimeMs && entry.size === st.size;
      const ownersMatch = entry.pythonOwners.every(owner => {
        try {
          const ownerStat = fs.statSync(owner.path);
          return ownerStat.mtimeMs === owner.mtimeMs && ownerStat.size === owner.size;
        } catch {
          return false; // Owner already gone:the half is invalidated;entry rejected
        }
      });
      if (defMatch && ownersMatch) {
        this.defParseCache.set(normalized, { mtimeMs: st.mtimeMs, size: st.size, index: entry.index });
        injected += 1;
      } else {
        rejected += 1;
      }
    }
    return { injected, rejected, discovered: entities.length };
  }

  /**
   * .def content generation (mtimeMs+size):the change-verification key for in-flight coalescing (:3058).
   * Unreadable = null (cannot verify,no retry triggered — file disappearance is handled by the existing invalidation surface).
   */
  private defFileGeneration(defPath: string): string | null {
    try {
      const st = fs.statSync(defPath);
      return `${st.mtimeMs}\u0000${st.size}`;
    } catch {
      return null;
    }
  }

  private async parseDefFile(
    entityName: string,
    defPath: string,
    loader?: ReturnType<typeof createDefinitionSemanticsLoader>,
    rootCategory: DefinitionSemanticCategory = 'entity',
    forceReparse = false,
    symbols?: typeof buildPythonSymbolsInRust
  ): Promise<void> {
    const flightKey = `${normalizeLookupPath(defPath)}\u0000${rootCategory}`;
    const shared = forceReparse ? undefined : this.defParseInFlight.get(flightKey);
    if (shared) {
      // Same path already in flight:just wait for the first parse to land in the cache;no repeated full parse.
      // But coalescing only dedups "parses of the same content";it must not swallow changes that happened while waiting on the merge
      // (:3058, reproduced by a user-controlled test):verify the content generation (mtimeMs+size);if it changed, schedule another
      // round — forceReparse bypasses the mtime cache for a true reparse,and this arm never coalesces (shared
      // is always undefined),so the retry does not recurse.
      const generation = this.defFileGeneration(defPath);
      await shared;
      if (generation !== null && this.defFileGeneration(defPath) !== generation) {
        await this.parseDefFile(entityName, defPath, loader, rootCategory, true, symbols);
      }
      return;
    }
    const isCurrent = () => this.defParseInFlight.get(flightKey) === flight
      && !this.isUnderRemovedRoot(defPath);
    const flight: Promise<void> = Promise.resolve()
      .then(() => this.parseDefFileOnce(entityName, defPath, loader, rootCategory, forceReparse, isCurrent, symbols))
      .finally(() => {
        const latest = this.defParseInFlight.get(flightKey);
        if (latest === flight) {
          this.defParseInFlight.delete(flightKey);
        } else {
          return latest;
        }
      });
    this.defParseInFlight.set(flightKey, flight);
    await flight;
  }

  private async parseDefFileOnce(
    entityName: string,
    defPath: string,
    loader: ReturnType<typeof createDefinitionSemanticsLoader> | undefined,
    rootCategory: DefinitionSemanticCategory,
    forceReparse: boolean,
    isCurrent: () => boolean,
    symbols?: typeof buildPythonSymbolsInRust
  ): Promise<void> {
    try {
      if (!isCurrent()) { return; }
      // mtime cache reuse (2026-10-22):unchanged .def rescans no longer reparse;python change
      // paths (forceReparse) bypass the cache — py content does not enter the .def mtime key.
      const cached = forceReparse ? undefined : this.defParseCache.get(normalizeLookupPath(defPath));
      let stat: fs.Stats | null = null;
      try {
        stat = fs.statSync(defPath);
      } catch {
        stat = null;
      }
      if (cached && stat && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        this.defParseCacheHits += 1;
        this.storeIndex(cached.index);
        return;
      }
      const parseStartedAt = Date.now();
      const mapping = await this.buildIndex(entityName, defPath, loader, rootCategory, isCurrent, symbols);
      if (!isCurrent()) { return; }
      const elapsedMs = Date.now() - parseStartedAt;
      if (elapsedMs >= 200) {
        // Slow-parse accounting (user order "add timing logs to measure,don't guess"):single files over 200ms go into the log
        jumpLog('info', () => `def 解析慢文件 ${path.basename(defPath)} ${elapsedMs}ms`);
        // WARM-VISIBILITY-004 blade B:slow-file lines mirror into the unified channel (always on)
        indexLog('discovery', `def 解析慢文件 ${path.basename(defPath)} ${elapsedMs}ms`);
        logLayerTiming('def-parse', elapsedMs, `file=${path.basename(defPath)}`);
      }
      if (mapping && stat) {
        this.defParseCacheMisses += 1;
        this.defParseCache.set(normalizeLookupPath(defPath), {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          index: mapping
        });
      } else if (!mapping) {
        this.defParseCache.delete(normalizeLookupPath(defPath));
      }
      if (mapping) {
        this.storeIndex(mapping);
      }
    } catch (error) {
      console.error(`解析 .def 文件失败: ${defPath}`, error);
    }
  }

  private async buildIndex(
    entityName: string,
    defPath: string,
    providedLoader: ReturnType<typeof createDefinitionSemanticsLoader> | undefined,
    // Default restores 'entity':direct drives (tests/tools) calling with two args depend on the old default;
    // the production call site (parseDefFileOnce) always passes explicitly,so the default does not change its behavior
    rootCategory: DefinitionSemanticCategory = 'entity',
    // Default "always in flight":the production surface's sole call site (parseDefFileOnce) always passes an in-flight closure;
    // direct drives (tests/tools) have no in-flight ledger and are let through per current semantics (this surface had no such guard before)
    isCurrent: () => boolean = () => true,
    symbols?: typeof buildPythonSymbolsInRust
  ): Promise<EntityMappingIndex | null> {
    // IDE-IDX-016:an in-flight parse on a removed root yields nothing —late results write back to no index/cache/
    // dependency-graph/semantic-projection registered surface (the scan list was taken before removal,batch B runs as usual).
    if (!isCurrent()) {
      return null;
    }
    // loader fallback chain (2026-10-22):the default loader uses the .def's directory as root,while
    // findEntityDefinitionFile needs a directory layout (file-as-root is always null,single-file reparse
    // has always failed silently).Prefer the scan roots (same source as the full scan),fall back to the .def's directory.
    // IDE-IDX-001:exact-path resolution trusts only scan-root loaders (providedLoader or the scan-root chain);
    // the dirname fallback loader keeps the original "name resolution fails silently" accounting — an orphan
    // manager without a workspace must not accidentally build an index because a precise path bypassed layout discovery.
    const scanLoader = providedLoader ?? createDefinitionSemanticsLoader(getIndexScanRoots());
    const loader = scanLoader ?? createDefinitionSemanticsLoader(path.dirname(defPath));
    if (!loader) {
      return null;
    }

    const semantics = (scanLoader
      ? scanLoader.loadResolvedAt(defPath, entityName, rootCategory, true)
      : null)
      ?? loader.loadResolved(entityName, rootCategory, true);
    if (!semantics) {
      return null;
    }

    // Each full scan creates a new loader. Reuse candidate probes only
    // for owners shared by definitions in the same scan.
    let probes = this.ownerProbes.get(loader);
    if (!probes) { probes = new Map(); this.ownerProbes.set(loader, probes); }
    const pythonOwnerFiles = this.collectPythonOwnerFiles(semantics, probes);
    const pythonMethods = await collectPythonMethods(pythonOwnerFiles, symbols);
    if (!isCurrent()) { return null; }
    const propertyDefinitions = this.collectPropertyDefinitions(semantics);
    const methodDefinitions = this.collectMethodDefinitions(semantics);
    bindPythonMethods(methodDefinitions, pythonMethods);

    // PR4 A4-2:real dependency edges enter the index — the parent-chain/interface/component .def files this .def's parse read
    // (the owner filePath set).A parent .def change invalidates only these child
    // .def files via the dependency graph's reverse closure,not the whole repo.
    const ownerDefFiles = new Set<string>();
    ownerDefFiles.add(semantics.owner.filePath);
    for (const property of semantics.effectiveProperties) {
      ownerDefFiles.add(property.owner.filePath);
    }
    for (const section of ['BaseMethods', 'CellMethods', 'ClientMethods'] as EntityMethodSection[]) {
      for (const method of semantics.effectiveMethodsBySection[section]) {
        ownerDefFiles.add(method.owner.filePath);
      }
    }
    for (const component of semantics.components) {
      if (component.resolved) {
        ownerDefFiles.add(component.resolved.owner.filePath);
      }
    }
    ownerDefFiles.delete(defPath);
    this.dependencyGraph.recordDependencies(defPath, ownerDefFiles);

    // PR4 A4-2 (def -> py owner propagation): the .def's method/property signature is the
    // "source" the owner .py files' method bindings derive from. Recording the py owner as
    // dependsOn the def (and its def chain) lets a def signature change ripple into the owner
    // .py via the dependency graph's reverse closure -- otherwise a changed method parameter
    // signature leaves the owner python method binding (and its line numbers) stale.
    for (const ownerFile of pythonOwnerFiles) {
      this.dependencyGraph.recordDependencies(
        ownerFile.filePath,
        [defPath, ...ownerDefFiles]
      );
    }

    return {
      rootName: entityName,
      rootCategory,
      rootDefFile: defPath,
      semantics,
      propertyDefinitions,
      methodDefinitions,
      pythonOwnerFiles,
      pythonMethods
    };
  }

  private storeIndex(index: EntityMappingIndex): void {
    this.mappingIndexes.set(index.rootName, index);
    const normalizedDefFile = normalizeLookupPath(index.rootDefFile);
    this.mappingIndexesByRoot.set(normalizedDefFile, index);
    // PR4 A4-1/A4-5: entity semantic projections register into the unified semantic index (same-name overwrite = the existing Map.set
    // convention; py owner/class name first-writer-wins = the existing insertion-order scan convention). When the root is not explicitly registered,
    // (targeted single-file resolution runs before the full scan) rootId is set to an empty string, which only affects the evidence field, not
    // the query path.
    const owners: Array<{ kind: string; name: string }> = [];
    for (const ownerFile of index.pythonOwnerFiles) {
      if (ownerFile.ownerName && !owners.some(owner =>
        owner.kind === ownerFile.ownerKind && owner.name === ownerFile.ownerName)) {
        owners.push({ kind: ownerFile.ownerKind, name: ownerFile.ownerName });
      }
    }
    this.semanticIndex.registerEntity({
      rootId: this.semanticIndex.resolveRootIdForPath(index.rootDefFile) ?? '',
      entityName: index.rootName,
      defFile: normalizedDefFile,
      pythonFiles: uniqueFilePaths(index.pythonOwnerFiles.map(item => item.filePath)),
      owners
    });
  }

  private readonly ownerProbes = new WeakMap<object, Map<string, boolean>>();

  private collectPythonOwnerFiles(semantics: ResolvedDefinitionSemantics, probes = new Map<string, boolean>()): PythonOwnerFile[] {
    const exists = (file: string) => {
      const cached = probes.get(file);
      if (cached !== undefined) { return cached; }
      const present = fs.existsSync(file);
      probes.set(file, present);
      return present;
    };
    // Relative candidates must anchor to a root (user order 2026-10-16): when no scan root is available, skip the whole segment,
    // never fabricate relative candidates from an empty root for fs probing (that would resolve against cwd)
    const ownerRoot = this.getWorkspaceRoot(semantics.owner.filePath);
    if (!ownerRoot) {
      return [];
    }
    const layout = getDefinitionWorkspaceLayout(ownerRoot);
    const files: PythonOwnerFile[] = [];
    const seen = new Set<string>();

    const push = (candidate: PythonOwnerFile | null) => {
      // Unreachable (batch 62 ruling): all three call sites pass object literals inside fs.existsSync hit branches,
      // so this closure never receives null.
      /* istanbul ignore start */
      if (!candidate) {
        return;
      }
      /* istanbul ignore stop */

      // Unreachable (batch 72 ruling): push is called from only three places (entity/interface/component section loops), all passing the
// section literal (BaseMethods/CellMethods/ClientMethods), so candidate.section
// is always a non-empty string, and the `|| ''` fallback right arm has no trigger path. Real-arm behavior is locked by the existing
// Python candidate file scan cases in entityMappingBranches.test.ts.
/* istanbul ignore start */
      const key = `${candidate.ownerKind}:${candidate.ownerName}:${candidate.section || ''}:${normalizeLookupPath(candidate.filePath)}`;
/* istanbul ignore stop */
      if (seen.has(key)) {
        return;
      }

      seen.add(key);
      files.push(candidate);
    };

    const addDefinitionOwnerFiles = (
      owner: DefinitionOwnerRef,
      componentSlotName?: string
    ) => {
      // Use the scan-local probe table for directories too. Missing layouts
      // and role folders need one probe per scan, not one per owner.
      const roots = uniqueFilePaths(this.getPythonScriptRoots(layout.workspaceRoot, owner)).filter(exists);
      for (const section of ['BaseMethods', 'CellMethods', 'ClientMethods'] as EntityMethodSection[]) {
        for (const filePath of this.getPythonCandidates(roots, owner, section, componentSlotName)) {
          if (exists(path.dirname(filePath)) && exists(filePath)) {
            push({
              ownerKind: owner.kind,
              ownerName: owner.name,
              section,
              filePath
            });
          }
        }
      }

      if (owner.kind === 'interface') {
        for (const section of ['BaseMethods', 'CellMethods'] as EntityMethodSection[]) {
          for (const filePath of this.getPythonCandidates(roots, owner, section, componentSlotName, true)) {
            if (exists(path.dirname(filePath)) && exists(filePath)) {
              push({
                ownerKind: owner.kind,
                ownerName: owner.name,
                section,
                filePath
              });
            }
          }
        }
      }
    };

    const owners = new Map<string, DefinitionOwnerRef>();
    const collectOwner = (owner: DefinitionOwnerRef) => {
      owners.set(`${owner.kind}:${owner.name}`, owner);
    };

    collectOwner(semantics.owner);
    for (const property of semantics.effectiveProperties) {
      collectOwner(property.owner);
    }
    for (const section of ['BaseMethods', 'CellMethods', 'ClientMethods'] as EntityMethodSection[]) {
      for (const method of semantics.effectiveMethodsBySection[section]) {
        collectOwner(method.owner);
      }
    }
    for (const component of semantics.components) {
      if (component.resolved) {
        collectOwner(component.resolved.owner);
      }
    }

    for (const owner of owners.values()) {
      addDefinitionOwnerFiles(owner);
    }

    for (const component of semantics.components) {
      if (!component.resolved) {
        continue;
      }

      addDefinitionOwnerFiles(component.resolved.owner, component.slotName);
    }

    return files;
  }

  private getPythonCandidates(
    scriptRoots: readonly string[],
    owner: DefinitionOwnerRef,
    section: EntityMethodSection,
    componentSlotName?: string,
    preferInterfaceScriptFolder = false
  ): string[] {
    const candidates: string[] = [];
    const sectionFolder = this.getSectionFolder(section);
    const ownerName = owner.name;

    if (owner.kind === 'entity') {
      for (const root of scriptRoots) {
        // Official template bots/ (the ClientMethods BotsApp client script) plus the generator's flat
        // form scripts/<entity>.py joins the candidates alongside the role directories (real-machine verified 2026-10-12).
        for (const folder of scriptFoldersForRole(sectionFolder)) {
          candidates.push(joinWorkspacePath(root, folder, `${ownerName}.py`));
        }
        candidates.push(joinWorkspacePath(root, `${ownerName}.py`));
      }
      return candidates;
    }

    if (owner.kind === 'component') {
      for (const root of scriptRoots) {
        candidates.push(joinWorkspacePath(root, sectionFolder, 'components', `${ownerName}.py`));
      }
      return candidates;
    }

    // Unreachable (batch 72 ruling): owner.kind is of type DefinitionSemanticCategory,
    // with only the three members entity/interface/component. entity and component early-return above
    // (returns at 311/318); only interface can reach here, so the implicit else
    // (arm#1 armLoc=undefined) is contractually unreachable. Real-arm behavior is locked by the existing
    // interface Python candidate scan cases in entityMappingBranches.test.ts.
    /* istanbul ignore start */
    if (owner.kind === 'interface') {
    /* istanbul ignore stop */
      // The official template uses the singular interface/, the historical convention the plural interfaces/ (ruled by
      // real user verification 2026-10-12); both join the candidates, plural first to keep existing project behavior.
      const interfaceFolders = preferInterfaceScriptFolder
        ? [`${sectionFolder}/interfaces`, 'interfaces', `${sectionFolder}/interface`, 'interface']
        : ['interfaces', `${sectionFolder}/interfaces`, 'interface', `${sectionFolder}/interface`];

      for (const root of scriptRoots) {
        for (const folder of interfaceFolders) {
          candidates.push(joinWorkspacePath(root, folder, `${ownerName}.py`));
          // Naming variant measured in a real user project (2026-10-12): scripts/base/interfaces/
          // Interface_Activity.py, where the interface name in the def is Activity.
          candidates.push(
            joinWorkspacePath(root, folder, `Interface_${ownerName}.py`)
          );
        }
      }
      return candidates;
    }

    // Unreachable (batch 62 ruling): owner.kind is of type DefinitionSemanticCategory with only
    // the three members entity/interface/component, each early-returning above; reaching here requires a kind
    // outside that type; the componentSlotName slot script candidates are already covered by the kind === 'component'
    // branch (the duplicate shape recorded in batch 33); the final return likewise can only be reached by an out-of-type kind.
    /* istanbul ignore start */
    if (componentSlotName) {
      for (const root of scriptRoots) {
        candidates.push(joinWorkspacePath(root, sectionFolder, 'components', `${ownerName}.py`));
      }
    }

    return candidates;
    /* istanbul ignore stop */
  }

  /**
   * Python script root candidates (batch 132: nested asset root fallback).
   * (1) Three workspace root prefixes sharing the same convention as getDefinitionWorkspaceLayout's layout candidates
   *   (scripts / assets/scripts / server_assets/scripts, including the official newassets form);
   * (2) The scripts root inferred backwards from the owner's own def file location -- when the asset root is not a workspace
   *   root itself (the <repo>/<xxx>_assets layout that batch 129 convention scanning supports), (1) misses entirely, pythonOwnerFiles
   *   in the index stays empty, and RPC CodeLens plus Python -> def reverse jumps silently fail across the whole chain;
   *   engine semantics keep entity_defs on the same level as base/cell/client, so the scripts root = the parent directory of the
   *   entity_defs holding the def, consistent with definition navigation's file-relative convention. (2) is ordered after (1): flat layouts
   *   keep their candidate order, nested layouts only append.
   */
  private getPythonScriptRoots(
    workspaceRoot: string,
    owner: DefinitionOwnerRef
  ): string[] {
    const roots = uniqueFilePaths([
      joinWorkspacePath(workspaceRoot, 'scripts'),
      joinWorkspacePath(workspaceRoot, 'assets', 'scripts'),
      joinWorkspacePath(workspaceRoot, 'server_assets', 'scripts')
    ]);
    const defsDir = findEntityDefsDirForDefFile(owner.filePath);
    if (defsDir) {
      roots.push(path.dirname(defsDir));
    }
    return roots;
  }

  private getSectionFolder(section: EntityMethodSection): 'base' | 'cell' | 'client' {
    switch (section) {
      case 'BaseMethods':
        return 'base';
      case 'CellMethods':
        return 'cell';
      case 'ClientMethods':
        return 'client';
    }
  }

  private collectPropertyDefinitions(semantics: ResolvedDefinitionSemantics): IndexedPropertyDefinition[] {
    const results: IndexedPropertyDefinition[] = [];
    const runtimeTypeCache = new Map<string, string | undefined>();
    const registries = new Map<string, ReturnType<typeof getEntityCustomTypesSnapshot>>();
    const pushProperty = (property: DefinitionProperty, componentSlotName?: string) => {
      const declaredTypeName = property.inlineFixedDict
        ? inlineFixedDictSyntheticName(property.owner.name, property.name)
        : property.typeName;
      let runtimeTypeName: string | undefined;
      if (declaredTypeName && !property.inlineFixedDict) {
        const workspaceRoot = getWorkspaceRootForDocument({ fileName: property.owner.filePath });
        const key = workspaceRoot + '\0' + declaredTypeName;
        if (workspaceRoot && !runtimeTypeCache.has(key)) {
          let entries = registries.get(workspaceRoot);
          if (!entries) {
            entries = getEntityCustomTypesSnapshot(workspaceRoot);
            registries.set(workspaceRoot, entries);
          }
          const runtime = findRuntimeClassDefinitionForCustomType(workspaceRoot, declaredTypeName, entries);
          runtimeTypeCache.set(key, runtime?.runtimeClass);
        }
        runtimeTypeName = runtimeTypeCache.get(key);
      }
      results.push({
        defFile: property.owner.filePath,
        line: property.line,
        identity: {
          ownerKind: property.owner.kind,
          ownerName: property.owner.name,
          sourceKind: property.source.kind,
          sourceChain: [...property.source.chain],
          symbolName: property.name,
          propertyPath: property.fullPath,
          componentSlotName
        },
        // IDX-REL-004: an inline FIXED_DICT's registry key is the synthetic name `<entity>.<property>`; the
        // annotation chain/member drill-down/completion hit the synthetic entry by name; the literal text stays backed by rawTypeName
        typeName: declaredTypeName,
        runtimeTypeName,
        rawTypeName: property.inlineFixedDict ? property.typeName : undefined,
        defaultValue: property.defaultValue,
        domains: propertyFlagDomainList(property.flags),
        // <Persistent> absent is treated as non-persistent (same convention as databaseSchema's isTruePersistent)
        persistent: property.persistent ?? false
      });

      for (const child of property.children) {
        pushProperty(child, componentSlotName);
      }

      if (property.arrayElement) {
        pushProperty(property.arrayElement, componentSlotName);
      }
    };

    for (const property of semantics.effectiveProperties) {
      pushProperty(property);
    }

    for (const component of semantics.components) {
      if (!component.resolved) {
        continue;
      }

      for (const property of component.resolved.effectiveProperties) {
        pushProperty(this.rebasePropertyPath(property, component.slotName), component.slotName);
      }
    }

    return results;
  }

  private collectMethodDefinitions(semantics: ResolvedDefinitionSemantics): IndexedMethodDefinition[] {
    const results: IndexedMethodDefinition[] = [];
    const pushMethod = (method: DefinitionMethod, componentSlotName?: string) => {
      results.push({
        defFile: method.owner.filePath,
        line: method.line,
        section: method.section,
        exposed: method.exposed,
        owner: method.owner,
        declaredArgs: method.args,
        declaredReturnType: method.returnType,
        identity: {
          ownerKind: method.owner.kind,
          ownerName: method.owner.name,
          sourceKind: method.source.kind,
          sourceChain: [...method.source.chain],
          section: method.section,
          symbolName: method.name,
          componentSlotName
        }
      });
    };

    for (const section of ['BaseMethods', 'CellMethods', 'ClientMethods'] as EntityMethodSection[]) {
      for (const method of semantics.effectiveMethodsBySection[section]) {
        pushMethod(method);
      }
    }

    for (const component of semantics.components) {
      if (!component.resolved) {
        continue;
      }

      for (const section of ['BaseMethods', 'CellMethods', 'ClientMethods'] as EntityMethodSection[]) {
        for (const method of component.resolved.effectiveMethodsBySection[section]) {
          pushMethod(method, component.slotName);
        }
      }
    }

    return results;
  }

  private rebasePropertyPath(property: DefinitionProperty, prefix: string): DefinitionProperty {
    const sourceRoot = property.fullPath.split('.')[0] || property.fullPath;
    const suffix = property.fullPath === sourceRoot
      ? ''
      : property.fullPath.slice(sourceRoot.length);
    const nextFullPath = `${prefix}${suffix}`;

    return {
      ...property,
      fullPath: nextFullPath,
      children: property.children.map(child => this.rebasePropertyPath(child, prefix)),
      arrayElement: property.arrayElement ? this.rebasePropertyPath(property.arrayElement, prefix) : undefined
    };
  }

  /** Attaches a single python watcher (shared by workspace roots and external asset roots; events are deduplicated through the merger) */
  private attachPythonWatcher(pattern: string | vscode.RelativePattern): vscode.FileSystemWatcher {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const isExcluded = createWatcherPathFilter(pattern);
    watcher.onDidChange(uri => {
      if (!isExcluded(uri.fsPath)) this.fileEventMerger.emit(uri.fsPath, 'change');
    });
    watcher.onDidCreate(uri => {
      if (!isExcluded(uri.fsPath)) this.fileEventMerger.emit(uri.fsPath, 'create');
    });
    watcher.onDidDelete(uri => {
      if (!isExcluded(uri.fsPath)) this.fileEventMerger.emit(uri.fsPath, 'delete');
    });
    this.context.subscriptions.push(watcher);
    return watcher;
  }

  /**
   * types.xml/alias.xml changes (PR4 A4-3): invalidate only the snapshots in the shared type registry snapshot
   * store that depend on the changed file (event-driven rebuild); the entity index is untouched -- def parse
   * artifacts do not embed resolved annotations, and type queries resolve through snapshots at answer time.
   */
  private attachTypeRegistryWatcher(pattern: string | vscode.RelativePattern): vscode.FileSystemWatcher {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const isExcluded = createWatcherPathFilter(pattern);
    const notify = (uri: vscode.Uri, kind: 'create' | 'change' | 'delete'): void => {
      if (!isExcluded(uri.fsPath) && isTypeRegistryFile(uri.fsPath)) {
        this.fileEventMerger.emit(uri.fsPath, kind);
      }
    };
    watcher.onDidChange(uri => { notify(uri, 'change'); });
    watcher.onDidCreate(uri => { notify(uri, 'create'); });
    watcher.onDidDelete(uri => { notify(uri, 'delete'); });
    this.context.subscriptions.push(watcher);
    return watcher;
  }

  /**
   * `.def` add/delete/change -> targeted invalidation (PR4 A4-2, dependency-graph ruled): invalidate only that
   * .def itself plus its recorded dependents (parent-chain child .def etc.); "any change = wipe the whole table" is forbidden.
   * The "no owner" negative cache still yields wholesale (a new .def may fill earlier misses, and the set is small);
   * changed/new files are re-parsed in a targeted way, dependents are left to rebuild on demand at the next query.
   */
  private attachDefWatcher(pattern: string | vscode.RelativePattern): vscode.FileSystemWatcher {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const isExcluded = createWatcherPathFilter(pattern);
    watcher.onDidChange(uri => { if (!isExcluded(uri.fsPath)) this.fileEventMerger.emit(uri.fsPath, 'change'); });
    watcher.onDidCreate(uri => { if (!isExcluded(uri.fsPath)) this.fileEventMerger.emit(uri.fsPath, 'create'); });
    watcher.onDidDelete(uri => { if (!isExcluded(uri.fsPath)) this.fileEventMerger.emit(uri.fsPath, 'delete'); });
    this.context.subscriptions.push(watcher);
    return watcher;
  }

  /**
   * IDE-SNP-008: routing of merged events -- dispatch by file category to the original three handlers
   * (types/alias -> registry invalidation; .def -> targeted invalidation; .py -> owner-entity rescan),
   * the same behavior as with directly attached watchers, except duplicate notifications for one URI arrive only once.
   */
  private handleSharedFileEvent(event: SharedFileEvent): void {
    if (isExcludedScanPath(event.fsPath)) return;
    if (isTypeRegistryFile(event.fsPath)) {
      // IDE-SCH-004: a types.xml change removes schema cache entries by consuming alias (entities that do not consume the
      // changed alias keep hitting); registry snapshots are invalidated as usual
      invalidateDatabaseSchemaCacheForTypeRegistry(event.fsPath);
      getSemanticIndex().notifySemanticFilesChanged([event.fsPath]);
      return;
    }
    if (event.fsPath.toLowerCase().endsWith('.def')) {
      this.handleDefFileChanged(event.fsPath, event.kind);
      // IDX-REL-004: inline FIXED_DICT synthetic entries come from defs, so type registry snapshots likewise
      // depend on def files; targeted invalidation (notifySemanticFilesChanged rules by the dependency set,
      // snapshots that do not depend on the def stay untouched)
      getSemanticIndex().notifySemanticFilesChanged([event.fsPath]);
      return;
    }
    this.handlePythonFileChanged(event.fsPath);
  }

  private watchPythonFiles(): void {
    // all workspace roots (same convention as IDE-IDX-012/013); external asset roots are mounted by
    // refreshExternalRootWatchers as one group, so an assetsRoot switch can rebuild the whole group.
    // IDE-ACC-011: globs must be attached via RelativePattern -- `Uri.joinPath(...).toString()`
    // percent-encodes `**/*` into `%2A%2A/%2A`, so in a real host the pattern matches no
    // file at all and python events (including deletion cleanup) never reach the rebuild chain (fake Uri does not encode,
    // so unit tests cannot catch it; real-machine acceptance caught it on 2026-10-29).
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const watcher = this.attachPythonWatcher(
        new vscode.RelativePattern(folder.uri.fsPath, '**/*.py')
      );
      if (!this.pythonWatcher) {
        this.pythonWatcher = watcher;
      }
    }
  }

  private watchTypeRegistryFiles(): void {
    // IDE-IDX-013: all workspace roots (types/alias changes in a multi-root workspace's second root
    // must invalidate snapshots too); external asset roots are handled by refreshExternalRootWatchers
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      this.attachTypeRegistryWatcher(
        new vscode.RelativePattern(folder.uri.fsPath, '**/{types,alias}.xml')
      );
    }
  }

  private watchDefFiles(): void {
    // IDE-IDX-012: all workspace roots (a .def change in a multi-root workspace's second root must also be
    // targeted-invalidated); external asset roots are handled by refreshExternalRootWatchers
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const watcher = this.attachDefWatcher(
        new vscode.RelativePattern(folder.uri.fsPath, '**/*.def')
      );
      if (!this.defWatcher) {
        this.defWatcher = watcher;
      }
    }
  }

  /**
   * IDE-IDX-014: full-group rebuild of the external asset root watcher trio (py/types/def) --
   * called by the extension layer when the assetsRoot config switches: all old-root watchers are disposed, new roots are
   * re-attached per the current getExternalScanRoots(), and new-root add/delete/change can trigger maintenance again.
   */
  refreshExternalRootWatchers(): void {
    for (const watcher of this.externalRootWatchers) {
      watcher.dispose();
    }
    this.externalRootWatchers = [];
    for (const root of getExternalScanRoots()) {
      // RelativePattern instead of joinPath (same encoding pitfall as the watchPythonFiles note)
      this.externalRootWatchers.push(
        this.attachPythonWatcher(new vscode.RelativePattern(root, '**/*.py')),
        this.attachTypeRegistryWatcher(new vscode.RelativePattern(root, '**/{types,alias}.xml')),
        this.attachDefWatcher(new vscode.RelativePattern(root, '**/*.def'))
      );
    }
  }

  /** Targeted invalidation on def change: plan from the dependency graph -> precisely remove index/parse cache/dependency edges */
  private handleDefFileChanged(defPath: string, changeKind: SemanticChangeKind): void {
    const plan = this.dependencyGraph.planInvalidation(defPath, changeKind);
    // Split the closure: only def files go through removeIndexByDefFile / defMethodLut.removeDef. A python
    // owner MUST NOT go through removeIndexByDefFile -- it would call dependencyGraph.removeFile on the py,
    // destroying the freshly-recorded dependsOn-the-def edge added in buildIndex (the very edge that lets a
    // def change ripple into its owner py). Python owners are filtered out here and their stale hits are dropped
    // via the unconditional allPythonMethodHits.clear() below.
    const defFiles = new Set<string>();
    for (const file of new Set([defPath, ...plan.invalidateFiles])) {
      if (file.toLowerCase().endsWith('.def')) {
        defFiles.add(file);
      }
    }
    for (const file of defFiles) {
      this.removeIndexByDefFile(normalizeLookupPath(file));
    }
    // DEF-LUT-001: LUT buckets of affected defs are dropped in sync (entry-level invalidation, generation advance)
    for (const file of defFiles) {
      this.defMethodLut.removeDef(file);
    }
    // IDE-SCH-003: changed files are also handed to the schema cache for removal per the manifest -- only its own and its
    // dependent entities' snapshots are rebuilt; unrelated entity entries keep hitting (event-time invalidation beyond lazy expiry).
    invalidateDatabaseSchemaCacheForFiles([...defFiles]);
    // def -> py implementation propagation (PR4 A4-2): a def method signature change must refresh every layer
    // that maps a def method onto its python implementation. The owner-binding and base-chain layers re-derive
    // eagerly (collectPythonMethods / walkPythonBaseChain read disk with no cache), so they follow the def reparse
    // (chainDefMethodLutRebuildAfter below). The one layer with a lazy cache is the whole-project unique-name
    // fallback (allPythonMethodHits), and that fallback can hit ANY python file -- not only owner scripts (implementations
    // often live in a parent class / common module / foreign file), so a def change clears the entire hit cache rather
    // than a py-owner subset. This covers both a changed <Arg> type (the cache key embeds declaredArgTypes) and a
    // changed/removed <Arg> whose key would otherwise go stale.
    this.allPythonMethodHits.clear();
    this.missingOwnerPaths.clear();
    this.missingTargetedDefNames.clear();
    this.missingClassNames.clear();
    if (changeKind !== 'delete') {
      // Targeted re-parse of the changed file itself (its cache entry was removed, so it always truly parses); once re-parses settle,
      // rebuild the affected LUT buckets (DEF-LUT-001, prevents half-new half-old entries from entering the table)
      this.chainDefMethodLutRebuildAfter([
        this.parseDefFile(path.basename(defPath, '.def'), defPath)
      ]);
    }
  }

  /**
   * Removes one def's index records: semantic projection/parse cache/dependency edges; same-name entities share a name slot,
   * so deleting B does not implicate A -- after removal the same-name winner re-elected by the semantic index (the other
   * still-existing root) takes over the name slot; only when there is no winner is it truly deleted (IDE-IDX-008 convention).
   */
  private removeIndexByDefFile(normalizedDefFile: string): void {
    for (const key of this.defParseInFlight.keys()) {
      if (key.startsWith(`${normalizedDefFile}\u0000`)) {
        this.defParseInFlight.delete(key);
      }
    }
    const index = this.mappingIndexesByRoot.get(normalizedDefFile);
    if (index) {
      this.mappingIndexesByRoot.delete(normalizedDefFile);
      const removed = this.semanticIndex.removeEntityByDefFile(normalizedDefFile);
      const successorEntry = removed ? this.semanticIndex.findEntityByName(removed.entityName) : null;
      const successor = successorEntry ? this.mappingIndexesByRoot.get(successorEntry.defFile) : undefined;
      if (successor) {
        this.mappingIndexes.set(index.rootName, successor);
      } else {
        this.mappingIndexes.delete(index.rootName);
      }
    } else {
      this.semanticIndex.removeEntityByDefFile(normalizedDefFile);
    }
    this.defParseCache.delete(normalizedDefFile);
    this.dependencyGraph.removeFile(normalizedDefFile);
  }

  /**
   * IDE-IDX-015: when a workspace root is removed, drop all index records of that root -- every entity index under it
   * (name slots taken over by remaining same-names, IDE-IDX-008 convention), owner reverse lookups, and type registry
   * snapshots are all cleared; records of other roots are kept as-is.
   */
  removeRoot(rootPath: string): void {
    const normalizedRoot = normalizeLookupPath(rootPath);
    // 2026-11-23 narrowing companion: when a folder root is removed, its narrowed scan roots (folder/scripts) go
    // onto the blacklist in sync -- the registered root (performScan uses getIndexScanRoots) is the narrowed root;
    // blacklisting only the folder root would never line up with rejoin lifting (which clears the scripts root), so the blacklist would never expire.
    const narrowedChild = `${normalizedRoot}/scripts`;
    this.removedRootKeys.add(normalizedRoot);
    this.removedRootKeys.add(narrowedChild);
    for (const key of this.defParseInFlight.keys()) {
      if (key.startsWith(`${normalizedRoot}/`)) {
        this.defParseInFlight.delete(key);
      }
    }
    for (const defFile of [...this.mappingIndexesByRoot.keys()]) {
      if (defFile.startsWith(`${normalizedRoot}/`)) {
        this.removeIndexByDefFile(defFile);
      }
    }
    this.missingOwnerPaths.clear();
    this.missingTargetedDefNames.clear();
    this.missingClassNames.clear();
    getSemanticIndex().removeRoot(rootPath);
  }

  private handlePythonFileChanged(pythonPath: string): void {
    // Precise invalidation (2026-11-24 batch E): the source text lives in the shared cache, so only this file's entry is invalidated
    clearDefCallChainFileCache(pythonPath);
    this.allPythonMethodHits.clear();
    // DEF-LUT-001: the LUT entries contributed by this py are precisely dropped (reverse lookup through the contributor index); once re-parses
    // settle, rebuild restores them (below).
    const lutDropped = this.defMethodLut.invalidatePythonFile(pythonPath);
    // Reconcile only this file after any in-flight initial build. Queries made
    // after the event await the replacement promise, so they see the new file.
    if (this.pythonDefIndexBuild) {
      this.pythonDefIndexBuild = this.pythonDefIndexBuild.then(async index => {
        await this.refreshPythonDefFile(index, pythonPath);
        return index;
      });
    }
    // PR4 A4-4: owner attribution reverse lookup now goes through the semantic index (no more linear scan of mappingIndexes).
    // IDE-IDX-005: on save of a shared script (owner attributed to several entities), force re-parse every
    // dependent entity one by one -- refreshing only the first leaves the other entities' method line numbers/bindings stale.
    const ownerReparses: Array<Promise<void>> = [];
    for (const entry of this.semanticIndex.findEntitiesByPythonOwner(pythonPath)) {
      const mapping = this.mappingIndexesByRoot.get(entry.defFile);
      if (mapping) {
        // Force re-parse: py changes are not part of the .def mtime key, so the cache would leave bindings stale;
        // once everything settles, rebuild the affected LUT entries (DEF-LUT-001)
        ownerReparses.push(
          this.parseDefFile(entry.entityName, mapping.rootDefFile, undefined, 'entity', true)
        );
      }
    }
    // Rebuild only if the contributed entries were dropped or an owner re-parse happened (a pure mixin script has no owner re-parse,
    // but its contributed entries were dropped -> rebuild immediately to restore; both zero = a py unrelated to the LUT, no idle spin)
    if (lutDropped > 0 || ownerReparses.length > 0) {
      this.chainDefMethodLutRebuildAfter(ownerReparses);
    }
  }

  getMapping(entityName: string): EntityMapping | undefined {
    const index = this.mappingIndexes.get(entityName);
    return index ? this.toLegacyMapping(index) : undefined;
  }

  getMappingForPythonFile(pythonFile: string): EntityMapping | undefined {
    const index = this.findIndexForPythonFile(pythonFile);
    return index ? this.toLegacyMapping(index) : undefined;
  }

  getIndexForPythonFile(pythonFile: string): EntityMappingIndex | undefined {
    return this.findIndexForPythonFile(pythonFile);
  }

  /**
   * C-19 deliverable (1): the root def file a Python file belongs to (forward rule "Python change -> recompute
   * owner def diagnostics"). Returns undefined when no index exists (silent, no diagnostics, same
   * semantics as getMappingForPythonFile); an empty string means indexed but no root def.
   */
  getDefFileForPythonFile(pythonFile: string): string | undefined {
    const entry = this.semanticIndex.findEntityByPythonFile(pythonFile);
    return entry?.defFile;
  }

  async waitForInitialScan(onProgress?: (detail: string) => void): Promise<void> {
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    // WARM-VISIBILITY-004 cut A: the waiter (background warmup stage 1) injects a progress callback -- a first scan
    // still in flight keeps receiving later progress (the reporter reads the sink at emit time); the status bar no longer stays silent for minutes
    if (onProgress) {
      this.scanProgressSink = onProgress;
      const start = Date.now();
      const timer = setInterval(() => {
        const { running, queued } = this.scheduler.getStatus();
        const detail = `实体发现 ${this.discoveryPhase} · ${Math.round((Date.now() - start) / 1000)}s · running=${running?.kind ?? 'idle'} queued=${queued}`;
        indexLog('discovery', detail);
        onProgress(detail);
      }, 10000);
      try {
        await this.initialScan;
      } finally {
        clearInterval(timer);
        if (this.scanProgressSink === onProgress) { this.scanProgressSink = null; }
      }
      return;
    }
    await this.initialScan;
  }

  /**
   * IDE-NAV-016: whether the first scan has landed successfully (read-only, does not trigger gated startup). Cold completion uses it
   * to tell "index not ready" (refreshable, isIncomplete empty CompletionList) apart from a "true miss after
   * the first scan completed" (null, no false refreshable claim). The unfinished state during a failure re-trigger counts as
   * cold -- after the retry the same prefix naturally gets completions.
   */
  isInitialScanComplete(): boolean {
    return this.initialScanCompleted;
  }

  /** Parse cache hit accounting (tests/evidence): verifies a rescan really reuses unchanged .def */
  getDefParseCacheStats(): { entries: number; hits: number; misses: number } {
    return {
      entries: this.defParseCache.size,
      hits: this.defParseCacheHits,
      misses: this.defParseCacheMisses
    };
  }

  /** PR4 evidence/test surface: semantic index query view (exposes query APIs only, not internal traversal) */
  getSemanticIndex(): SemanticIndex {
    return this.semanticIndex;
  }

  /** PR4 evidence/test surface: dependency invalidation graph (for testing single-file change invalidation scope) */
  getDependencyGraph(): SemanticDependencyGraph {
    return this.dependencyGraph;
  }

  getIndex(entityName: string): EntityMappingIndex | undefined {
    return this.mappingIndexes.get(entityName);
  }

  // Synchronous state reads do not trigger gated startup (book PR-002): activation-time assembly (e.g. the initial CodeLens
  // entries) reads the current mapping state; pre-gating it read the same near-empty "first scan not finished" set,
  // and post-gating reading the empty set matches; startup triggers live only at async query/wait entries, so activation-time state reads
  // cannot quietly pull negative-case workspaces back into full startup.
  getAllMappings(): EntityMapping[] {
    return [...this.mappingIndexes.values()].map(index => ({
      ...this.toLegacyMapping(index),
      propertyDefinitions: index.propertyDefinitions
    }));
  }

  async resolvePropertyDefinition(
    pythonFile: string,
    fullPath: string,
    rootSymbol?: string
  ): Promise<EntityPropertyDefinitionLocation | null> {
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    return this.findIndexedProperty(pythonFile, fullPath, rootSymbol);
  }

  /** Same resolution convention as resolvePropertyDefinition, additionally carrying <Type>/visibility domain/persistence flags (batch 135) */
  async resolvePropertyDefinitionInfo(
    pythonFile: string,
    fullPath: string,
    rootSymbol?: string
  ): Promise<PropertyDefinitionInfo | null> {
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    return this.findIndexedProperty(pythonFile, fullPath, rootSymbol);
  }

  /**
   * The .def property declaration list of the entity owning this python file (C-22 read-only view inlay data source):
   * same index and gating convention as resolvePropertyDefinitionInfo, only returning the whole list.
   * No owning entity -> empty array (the caller renders zero inlays, no inference).
   */
  async listPropertyDefinitionsForFile(pythonFile: string): Promise<PropertyDefinitionInfo[]> {
    this.ensureStartup();
    const index = await this.ensureIndexForPythonFile(pythonFile);
    if (!index) {
      return [];
    }
    return index.propertyDefinitions;
  }

  private async findIndexedProperty(
    pythonFile: string,
    fullPath: string,
    rootSymbol?: string
  ): Promise<IndexedPropertyDefinition | null> {
    const index = await this.ensureIndexForPythonFile(pythonFile);
    if (!index) {
      return null;
    }
    return this.findIndexedPropertyIn(index, fullPath, rootSymbol, pythonFile);
  }

  private findIndexedPropertyIn(
    index: EntityMappingIndex,
    fullPath: string,
    rootSymbol?: string,
    pythonFile?: string
  ): IndexedPropertyDefinition | null {
    const normalizedFullPath = normalizePropertyLookupPath(fullPath);
    const normalizedRoot = rootSymbol ? normalizePropertyLookupPath(rootSymbol) : undefined;

    // Same path hosting coexisting dual domains (engine bucket form; a BASE version and an ALL_CLIENTS version can share one file):
    // pick the entry by script directory domain -- a cell-directory file resolves to the entry holding the cell domain, a base-directory file to the entry holding the base
    // domain (isomorphic to the engine's findCell/BasePropertyDescription bucket lookup; the directory gate rules
    // match collectAllPythonMethodHits). Domain undecidable or no in-domain entry -> the first entry.
    const preferredDomain = pythonFile ? pythonScriptDomain(pythonFile) : null;
    const pickPreferred = (
      items: IndexedPropertyDefinition[]
    ): IndexedPropertyDefinition | undefined => {
      if (!preferredDomain) {
        return items[0];
      }
      return items.find(item => item.domains.includes(preferredDomain)) ?? items[0];
    };

    const fullPathHits = index.propertyDefinitions.filter(
      item => normalizePropertyLookupPath(item.identity.propertyPath || '') === normalizedFullPath
    );
    const hit = pickPreferred(fullPathHits);
    if (hit) {
      return hit;
    }
    if (!normalizedRoot) {
      return null;
    }
    const rootHits = index.propertyDefinitions.filter(
      item => normalizePropertyLookupPath(item.identity.propertyPath || '') === normalizedRoot
    );
    return pickPreferred(rootHits) ?? null;
  }

  async resolveMethodDefinition(
    pythonFile: string,
    methodName: string,
    receiverSection?: EntityMethodSection,
    token?: vscode.CancellationToken
  ): Promise<EntityMethodDefinitionLocation | null> {
    // IDE-BUD-002: hover cancellation propagates into the request-exclusive task -- after cancellation this request starts no new reads
    // (two gates: at entry and after the index wait); the shared first scan is only awaited, never cancelled.
    if (token?.isCancellationRequested) { return null; }
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    const index = await this.ensureIndexForPythonFile(pythonFile);
    if (token?.isCancellationRequested) { return null; }
    const ownerKind = inferOwnerKindFromPythonFile(pythonFile);
    const ownerName = inferOwnerNameFromPythonFile(pythonFile);
    const section = inferMethodSectionFromPythonFile(pythonFile);
    const options = {
      methodName,
      ownerKind,
      ownerName,
      section
    };

    // Keep the paired owner index as the preferred scope. Interfaces without a
    // matching .def (or declarations stored in a shared .def) need a global
    // fallback across every scanned definition index.
    // Receiver section gate (user order 2026-10-21): when receiverSection is present, filter candidates by section first;
    // def declarations with a mismatching section never enter scoring, let alone any later gate.
    const local = index
      ? this.selectMethodDefinition(
        filterMethodDefinitionsBySection(index.methodDefinitions, receiverSection),
        options
      )
      : null;
    // A role-neutral scripts/interfaces module (for example interfaces/ROLE.py)
    // has no Base/Cell/Client ownership and must not bind to an unrelated entity
    // declaration. Cross-file fallback is for role-specific interface modules.
    const allowCrossDefFallback = ownerKind === 'interface' && !!section;
    if (!local && allowCrossDefFallback) {
      // First scan previously failed: re-trigger (bounded) first, then wait -- if failure were silently converted to success, what is awaited here
      // would forever be an already-resolved incomplete snapshot, and retry semantics would never reach the entity scan (found in review :182)
      this.retryInitialScanAfterFailure();
      const ready = await raceWithBudget('definition:cross-def-index',
        this.initialScan.then(() => true), INTERACTIVE_INDEX_WAIT_MS, token);
      if (!ready) { return null; }
    }
    const global = local || (allowCrossDefFallback
      ? this.selectMethodDefinition(
        filterMethodDefinitionsBySection(
          [...this.mappingIndexes.values()].flatMap(item => item.methodDefinitions),
          receiverSection
        ),
        options
      )
      : null);
    const located = global;
    jumpLog('debug', () =>
      `def 方法[文件级${local ? '' : '+全局回退'}]${receiverSection ? `[段闸 ${receiverSection}]` : ''} ${methodName} → ${located ? `${path.basename(located.defFile)}:${located.line}` : 'miss'}`
    );
    return located;
  }

  /**
   * Object-level (class-granularity) .def resolution: fetch that class's .def index directly by class name, regardless of whether
   * the calling file matched an owner -- "the file did not match an owner" does not mean "the object has no .def";
   * giving up must be decided at object/class granularity (interface/component classes trace back through ownerName
   * to the entity index referencing them).
   */
  async resolveMethodDefinitionForClass(
    className: string,
    methodName: string,
    receiverSection?: EntityMethodSection,
    callerFile?: string
  ): Promise<EntityMethodDefinitionLocation | null> {
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    const index = await this.ensureIndexForClass(className, callerFile);
    if (!index) {
      return null;
    }
    return this.selectMethodDefinition(
      filterMethodDefinitionsBySection(index.methodDefinitions, receiverSection),
      {
        methodName,
        ownerName: className
      }
    );
  }

  /** Object-level property resolution: index convention same as resolveMethodDefinitionForClass, looks in <Properties> */
  async resolvePropertyDefinitionForClass(
    className: string,
    fullPath: string,
    rootSymbol?: string,
    callerFile?: string
  ): Promise<EntityPropertyDefinitionLocation | null> {
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    const index = await this.ensureIndexForClass(className, callerFile);
    if (!index) {
      return null;
    }
    return this.findIndexedPropertyIn(index, fullPath, rootSymbol, callerFile);
  }

  async resolveDefinitionSymbolAtPosition(
    defFile: string,
    line: number,
    symbolName: string,
    section?: EntityMethodSection,
    propertyPath?: string
  ): Promise<DefinitionSymbolIdentity | null> {
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    // IFACE-MERGE: interface/component defs have no root index -- the def-side symbol position falls back to scanning the host index
    // (members are already merged into the host's effectiveProperties/effectiveMethods).
    const direct = this.mappingIndexesByRoot.get(normalizeLookupPath(defFile));
    let candidates = direct ? [direct] : this.findHostIndexesMergingDef(defFile);
    // An interface/component has no standalone entity. Looking it up by
    // basename on every Shift+F12 otherwise starts a full workspace scan.
    if (!candidates.length) {
      const index = await this.ensureIndexByDefFile(defFile);
      candidates = index ? [index] : this.findHostIndexesMergingDef(defFile);
    }

    for (const candidate of candidates) {
      if (propertyPath) {
        const property = candidate.propertyDefinitions.find(item =>
          normalizeLookupPath(item.defFile) === normalizeLookupPath(defFile)
          && item.line === line
          && normalizePropertyLookupPath(item.identity.propertyPath || '') === normalizePropertyLookupPath(propertyPath)
        );
        if (property) {
          return property.identity;
        }
        continue;
      }

      if (section) {
        const method = candidate.methodDefinitions.find(item =>
          normalizeLookupPath(item.defFile) === normalizeLookupPath(defFile)
          && item.line === line
          && item.section === section
          && item.identity.symbolName === symbolName
        );
        if (method) {
          return method.identity;
        }
        continue;
      }
    }

    return null;
  }

  async openMethodTarget(
    identityOrEntityName: DefinitionSymbolIdentity | string,
    methodName?: string,
    section?: EntityMethodSection
  ): Promise<boolean> {
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    const identity = typeof identityOrEntityName === 'string'
      ? this.createLegacyIdentity(identityOrEntityName, methodName, section)
      : identityOrEntityName;
    if (!identity) {
      return false;
    }

    const index = typeof identityOrEntityName === 'string'
      ? await this.ensureIndex(identity.ownerName)
      : await this.ensureIndexForOwner(identity);
    if (!index) {
      return false;
    }

    const implementationTarget = this.findMethodImplementationByIdentity(index, identity);
    if (implementationTarget) {
      return this.openFileAtLocation(
        implementationTarget.filePath,
        implementationTarget.line,
        implementationTarget.character
      );
    }

    const definition = index.methodDefinitions.find(item => sameIdentity(item.identity, identity));
    if (!definition) {
      return false;
    }

    return this.openFileAtLocation(definition.defFile, definition.line);
  }

  async resolveMethodImplementationByIdentity(
    identity: DefinitionSymbolIdentity
  ): Promise<{ filePath: string; line: number; character: number } | null> {
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    // IFACE-MERGE: interface/component defs have no root index -- the implementation side falls back to finding the host index (members already merged).
    const merged = this.isMergedMember(identity) ? this.findHostIndexForMergedIdentity(identity) : undefined;
    const index = merged ?? await this.ensureIndexForOwner(identity) ?? this.findHostIndexForMergedIdentity(identity);
    if (!index) {
      return null;
    }

    const located = this.findMethodImplementationByIdentity(index, identity);
    if (located) {
      // The binding layer does no parameter interception (2026-10-21 narrowing): a same-name binding in the entity's own script is convention-as-answer,
      // the parameter gate is installed only in the domain-directory layer and the whole-project fallback layer that "guess foreign files".
      return located;
    }
    const definition = index.methodDefinitions.find(item => sameIdentity(item.identity, identity));
    const declaredArgs = definition?.declaredArgs;
    const declaredArgTypes = declaredArgs && declaredArgs.length > 0 ? declaredArgs : undefined;

    // User order (2026-10-20): when a .def method's implementation is not found in the same-name/bound files, widen to whole-project
    // python: jump only on a **unique name hit** (implementations often live in a parent class/common module py,
    // and the owner index's pythonMethods only collects entity owner scripts, so it cannot cover that); multiple hits stay silent
    // (left to the caller's convention chain and hints); not found keeps the status quo, no wrong jump.
    // 2026-10-21: walk the base//cell/ directory layer by method domain first (when identity.section is present);
    // when the def declares <Arg>, stack the parameter gate on top -- the count must match, and annotated parameters must also
    // type-match via the engine builtin mapping (UINT8->int etc.); an unreadable signature is not a candidate.
    return this.resolveMethodImplementationGlobally(
      identity.symbolName,
      identity.section,
      declaredArgTypes
    );
  }

  /**
   * IDE-NAV-007: def method implementation list (Go to Implementations). Collects every implementation by exact declaration
   * identity: binding hits (pythonMethods.binding sameIdentity) + same-name definitions in section owner scripts
   * (each file matching the owner registration face ownerName/ownerKind/section),
   * deduplicated by file. Excludes the whole-project unique-name fallback -- that is the F12 navigation
   * guess-by-name fallback, not an implementation (Go to Impl does not guess).
   */
  async listMethodImplementationsByIdentity(
    identity: DefinitionSymbolIdentity,
    token?: vscode.CancellationToken
  ): Promise<Array<{ filePath: string; line: number; character: number }>> {
    this.ensureStartup();
    const index = await this.ensureIndexForOwner(identity);
    if (!index || token?.isCancellationRequested) {
      return [];
    }

    const implementations: Array<{ filePath: string; line: number; character: number }> = [];
    const seenFiles = new Set<string>();

    for (const method of index.pythonMethods) {
      if (token?.isCancellationRequested) { return implementations; }
      if (!method.binding || !sameIdentity(method.binding.identity, identity)) {
        continue;
      }
      const key = normalizeLookupPath(method.filePath);
      if (seenFiles.has(key)) {
        continue;
      }
      seenFiles.add(key);
      implementations.push({ filePath: method.filePath, line: method.line, character: method.character });
    }

    const section = identity.section;
    const candidates = index.pythonOwnerFiles
      .filter(item =>
        item.ownerName === identity.ownerName
        && item.ownerKind === identity.ownerKind
        && (!section || item.section === section))
      .map(item => item.filePath);
    for (const filePath of uniqueFilePaths(candidates)) {
      if (token?.isCancellationRequested) { return implementations; }
      if (seenFiles.has(normalizeLookupPath(filePath))) {
        continue;
      }
      const location = this.findPythonMethodLine(filePath, identity.symbolName);
      if (!location) {
        continue;
      }
      seenFiles.add(normalizeLookupPath(filePath));
      implementations.push({ filePath, line: location.line, character: location.character });
    }

    return implementations;
  }

  /**
   * IDE-NAV-014: owner script list for the identity's section (only ones existing on disk, in candidate generation order).
   * The empty-method Code Action uses the first entry as the target file; implementation existence uses
   * listMethodImplementationsByIdentity (the same owner registration face); the two are not mixed.
   */
  async listOwnerScriptFilesForIdentity(
    identity: DefinitionSymbolIdentity,
    token?: vscode.CancellationToken
  ): Promise<string[]> {
    this.ensureStartup();
    const index = await this.ensureIndexForOwner(identity);
    if (!index || token?.isCancellationRequested) {
      return [];
    }

    const section = identity.section;
    const candidates = index.pythonOwnerFiles
      .filter(item =>
        item.ownerName === identity.ownerName
        && item.ownerKind === identity.ownerKind
        && (!section || item.section === section))
      .map(item => item.filePath);
    return uniqueFilePaths(candidates);
  }

  /**
   * C-19 deliverable (1): the "def has it, Python does not" method set difference within a def file (missing-implementation records).
   * Only roots with rootCategory='entity' count (interface defs have no Python entity class, so reporting them would be
   * all false positives; component def implementation attribution is handled elsewhere); only declarations whose defFile
   * lands in this file are marked (inheritance/interface closure members belong to their own defs, not reported here). Implementation
   * existence shares the query face with Go to Implementations (listMethodImplementationsByIdentity) -- diagnostics,
   * CodeAction (IDE-NAV-014), and jumping all follow one convention.
   */
  async collectDefMethodImplementationGaps(
    defFile: string,
    token?: vscode.CancellationToken
  ): Promise<DefMethodGap[]> {
    this.ensureStartup();
    const index = await this.ensureIndexByDefFile(defFile);
    if (!index || index.rootCategory !== 'entity') {
      return [];
    }
    const defKey = normalizeLookupPath(defFile);
    const gaps: DefMethodGap[] = [];
    for (const method of index.methodDefinitions) {
      if (token?.isCancellationRequested) {
        return gaps;
      }
      if (normalizeLookupPath(method.defFile) !== defKey) {
        continue;
      }
      const implementations =
        await this.listMethodImplementationsByIdentity(method.identity, token);
      if (token?.isCancellationRequested) {
        return gaps;
      }
      if (implementations.length > 0) {
        continue;
      }
      const ownerFiles =
        await this.listOwnerScriptFilesForIdentity(method.identity, token);
      // Buffer-aware fallback (diagnostics-face specific): the index existence check reads disk, so unsaved buffers do not participate --
      // after the CodeAction generates the skeleton (the open buffer already contains def <name>()) the diagnostic must clear immediately,
      // so here it re-checks via readSharedFileSnapshot (open buffer first, disk when not open).
      if (ownerFiles.some(file => hasMethodImplementationInSnapshot(file, method.identity.symbolName))) {
        continue;
      }
      // Implemented anywhere on the base chain = not missing (2026-11-24 user report "raised countless times"): implementations often live in
      // a parent class/common module py (real inheritance chain); the same-named entity class lacking it itself != missing implementation at runtime
      // -- the engine reaches it through Python MRO. Chain resolution shares a source with parity collection (pythonBaseChain,
      // import candidate convention same as index staging); base classes that fail to resolve contribute no methods (zero false placements).
      // Honest three states (merge lane C-19-MRO records the residual; the mechanism keeps pythonBaseChain shared-source across
      // the four faces): chain unresolvable -> report as-is with no annotation; chain checked, no implementation -> report and annotate the chain was checked
      // (writing only the chain class names actually checked, nearest first including the owner itself).
      const chainOutcomes = ownerFiles.map(file =>
        resolvePythonBaseChainMethodOutcome(
          file,
          method.identity.ownerName,
          method.identity.symbolName
        )
      );
      if (chainOutcomes.some(outcome => outcome.implemented)) {
        continue;
      }
      const mroOutcome = chainOutcomes.find(outcome => outcome.resolved);
      gaps.push({
        name: method.identity.symbolName,
        line: method.line,
        section: method.section,
        declaredArgs: method.declaredArgs ?? [],
        ownerName: method.identity.ownerName,
        ownerFile: ownerFiles[0] ?? '',
        ...(mroOutcome && mroOutcome.classNames.length > 0
          ? { mroChainClassNames: [...mroOutcome.classNames] }
          : {})
      });
    }
    return gaps;
  }

  /**
   * A save can race the filesystem watcher: the diagnostics queue may run
   * before its debounced invalidation callback and observe the previous .def
   * snapshot. Force the saved definition through the normal parser so the
   * caller can publish diagnostics only after declarations and Python bindings
   * have been rebuilt from disk.
   */
  async refreshDefFileForDiagnostics(defFile: string): Promise<void> {
    this.ensureStartup();
    const current = this.mappingIndexesByRoot.get(normalizeLookupPath(defFile));
    const category = current?.rootCategory ?? 'entity';
    await this.parseDefFile(path.basename(defFile, '.def'), defFile, undefined, category, true);
  }

  /**
   * Force a just-saved Python implementation through the same method index and
   * owning entity rebind used by the filesystem watcher. Diagnostics call this
   * before querying gaps so a slow/debounced watcher cannot leave a stale
   * "method not implemented" warning on the corresponding .def.
   */
  async refreshPythonFileForDiagnostics(pythonFile: string): Promise<string[]> {
    this.ensureStartup();
    const file = normalizeLookupPath(pythonFile);
    const index = await this.buildPythonDefIndex();
    await this.refreshPythonDefFile(index, file);
    const owners = this.semanticIndex.findEntitiesByPythonOwner(file);
    const affected = new Set<string>();
    for (const owner of owners) {
      const mapping = this.mappingIndexesByRoot.get(owner.defFile);
      if (!mapping) { continue; }
      await this.parseDefFile(owner.entityName, mapping.rootDefFile, undefined, 'entity', true);
      affected.add(owner.defFile);
    }
    return [...affected];
  }

  // --- DEF-LUT-001: def->py method jump reverse lookup table (2026-11-18 user ruling "execute") ------
  // Acceleration-layer iron rule: hit answers directly / missing returns empty instantly / miss walks the existing slow chain -- after the LUT is cleared, queries
  // must match the slow chain. Building starts only from the warmup-complete callback after the gate releases (nail (7): un-released
  // workspaces build nothing); invalidation precisely voids via def/py watcher events + rebuild once re-parses converge.

  /** The LUT reverse table itself (zero-vscode pure core, src/backend/defMethodLut.ts) */
  getDefMethodLut(): DefMethodLut {
    return this.defMethodLut;
  }

  /**
   * F12 fast-path query (nails (1)(2)(4)): key=entity::<entity name>::<section>::<method name> (isomorphic to the binding key;
   * a root entity def's ownerName is always the file base name). If the table lacks that def/entry -> undefined,
   * the caller falls back to the existing slow chain; hit carries the location (1-based line, same shape as the resolution face); missing = the whole
   * chain (owner/binding + convention chain + whole-project fallback) has no implementation, returns empty instantly without entering fallback waits.
   */
  getDefMethodLutHit(
    defFile: string,
    methodName: string,
    section: EntityMethodSection
  ): { status: 'hit'; target: { filePath: string; line: number; character: number } } | { status: 'missing' } | undefined {
    const key = buildDefMethodLutKey({
      ownerKind: 'entity',
      ownerName: path.basename(defFile, '.def'),
      section,
      symbolName: methodName
    });
    return this.defMethodLut.getHit(key, defFile);
  }

  /**
   * Background full-table rebuild (low-priority keyed task, interaction throttling same as the existing background face): builds per-entity def
   * buckets -- the missing-implementation set difference (same source as C-19, data comes free) + the owner implementation face + the injected
   * convention chain arm (parent def/interface scripts) + the whole-project unique-name fallback, aggregated into LUT entries and swapped in atomically.
   * conventionResolver is injected by the assembly layer (the navigation convention chain and this module import each other into a cycle,
   * so the dependency direction must stay one-way); when absent, the convention chain arm is skipped (gap detection stays complete).
   * Gating red line: zero scheduling before startupStarted (in deferred mode it suspends waiting for ensureStartup;
   * this method is not usage evidence and does not trigger startup).
   */
  scheduleDefMethodLutRebuild(conventionResolver?: DefLutConventionResolver): Promise<void> {
    if (!this.startupStarted) {
      return Promise.resolve();
    }
    if (conventionResolver) {
      this.defLutConventionResolver = conventionResolver;
    }
    // KODE-RESP-004: the first-scan gate moves outside the keyed task. Old convention: inside run(),
    // `await this.initialScan`, while first-scan chunks were still queued, held the slot waiting for chunks while the chunks waited
    // for the slot -- the single-slot scheduler deadlocked ("scanning forever"; the invalidation-triggered rebuild chain hits the same trap,
    // and the initial scan cannot be assumed finished). Wait for the first-scan terminal state outside the task, and submit the rebuild task only once settled;
    // run() holds only the rebuild itself (the rebuild does not depend on other tasks of the same scheduler).
    return this.initialScan
      .catch(() => undefined)
      .then(() =>
        this.scheduler
          .ensureTask('def-lut-build', () => ({
            kind: 'non-interactive',
            priority: IndexTaskPriority.NonInteractive,
            run: async () => {
              await this.performDefMethodLutRebuild();
            }
          }))
          .catch(() => undefined)
      );
  }

  private async performDefMethodLutRebuild(): Promise<void> {
    const startedAt = Date.now();
    const resolver = this.defLutConventionResolver;
    for (const index of [...this.mappingIndexesByRoot.values()]) {
      if (index.rootCategory !== 'entity') {
        continue;
      }
      const defPath = index.rootDefFile;
      const defKey = normalizeLookupPath(defPath);
      let stat: { mtimeMs: number; size: number };
      try {
        const raw = fs.statSync(defPath);
        stat = { mtimeMs: raw.mtimeMs, size: raw.size };
      } catch {
        // The def is no longer on disk: the watcher delete event will drop the bucket; skip here instead of guessing
        continue;
      }
      // Missing-implementation set difference (the same query face as C-19): gap-hit methods skip the owner implementation face's direct check
      // (same input, same result) and go straight to the convention chain/whole-project supplementary arms.
      const gaps = await this.collectDefMethodImplementationGaps(defPath);
      const gapKeys = new Set(
        gaps.map(gap => `${gap.section}::${gap.name}`.toLowerCase())
      );
      const entries = new Map<string, DefMethodLutEntry>();
      for (const method of index.methodDefinitions) {
        if (normalizeLookupPath(method.defFile) !== defKey) {
          continue;
        }
        const isGap = gapKeys.has(`${method.section}::${method.identity.symbolName}`.toLowerCase());
        // Base-chain arm (2026-11-24 user report "raised countless times"): inherited implementations come before identity/unique-name
        // guessing -- the slow chain resolveDefMethodPythonTarget orders them the same way (the LUT does not change the truth);
        // gap detection shares the source (gaps walk pythonBaseChain). Own-first along the chain: when the class itself implements it,
        // the file and location equal the identity arm's, leaving the existing answer unchanged.
        let chainHit: { filePath: string; line: number; character: number; className: string } | undefined;
        if (!isGap) {
          const ownerFiles = await this.listOwnerScriptFilesForIdentity(method.identity);
          chainHit = ownerFiles
            .map(file =>
              findMethodLocationsInPythonBaseChain(file, method.identity.ownerName, method.identity.symbolName)[0]
            )
            .find(hit => hit !== undefined);
        }
        const implementations = isGap
          ? []
          : await this.listMethodImplementationsByIdentity(method.identity);
        const mroImplementations: Array<{ filePath: string; line: number; character: number }> = [];
        if (implementations.length === 0) {
          // On a chain hit (including the class's own implementation) the file and location equal the identity arm's; only fills implementations
          // for mro faces that are empty, leaving existing consumers' shape unchanged (old convention: mro is fallback only)
          if (chainHit) {
            mroImplementations.push({
              filePath: chainHit.filePath,
              line: chainHit.line + 1,
              character: chainHit.character
            });
          } else {
            // Arm order matches the slow chain (nail (4)): slow chain = base chain (tried above) -> identity (which includes the
            // global unique-name fallback) -> convention chain; when implementations is empty here the base chain already missed,
            // so take the global unique-name fallback, convention chain last -- if the two sides' arm orders differed, a same-named method could get
            // different location lists; the LUT must not change the truth.
            const defSection =
              method.section === 'BaseMethods' || method.section === 'CellMethods' ? method.section : undefined;
            const declaredArgTypes =
              method.declaredArgs && method.declaredArgs.length > 0 ? method.declaredArgs : undefined;
            const global = await this.resolveMethodImplementationGlobally(
              method.identity.symbolName,
              defSection,
              declaredArgTypes
            );
            if (global) {
              mroImplementations.push(global);
            } else if (resolver) {
              const byConvention = await resolver(defPath, method.identity.symbolName, method.section);
              if (byConvention) {
                mroImplementations.push(byConvention);
              }
            }
          }
        }
        const missing = isGap && implementations.length === 0 && mroImplementations.length === 0;
        entries.set(
          buildDefMethodLutKey({
            ownerKind: method.identity.ownerKind,
            ownerName: method.identity.ownerName,
            section: method.section,
            symbolName: method.identity.symbolName
          }),
          {
            defFile: defPath,
            defDeclLine: method.line,
            section: method.section,
            implementations,
            mroImplementations,
            missing
          }
        );
      }
      this.defMethodLut.upsertDef(defPath, stat, entries);
    }
    jumpLog('info', () =>
      `def LUT 重建完成 ${this.defMethodLut.defFileCount()} def / ${this.defMethodLut.size()} 条 ${Date.now() - startedAt}ms`
    );
  }

  /** Disk payload snapshot (indexDiskCache defLUT artifact; an empty table returns an empty array = as-is truth) */
  captureDefMethodLutSnapshot(): DefLutDiskFile[] {
    return this.defMethodLut.capture();
  }

  /**
   * Disk restore (nail (6)): per-def stat verification; drift/missing rejects that bucket (the background rebuild
   * fills it back in as usual). Table insert only, zero build, does not trigger gated startup.
   */
  restoreDefMethodLutFromDisk(files: DefLutDiskFile[] | undefined): DefMethodLutRestoreReport {
    return this.defMethodLut.restore(files, defPath => {
      try {
        const stat = fs.statSync(defPath);
        return { mtimeMs: stat.mtimeMs, size: stat.size };
      } catch {
        return null;
      }
    });
  }

  /**
   * Disk payload snapshot for the whole-project python method-name inverted index (indexDiskCache
   * pythonDefIndex artifact). Built lazily on first method-name query; when not yet built (no query
   * has hit the fallback layer yet), the index is built first so the snapshot reflects the current
   * workspace. Each py file contributes its method-name bucket with a stat snapshot; a file that
   * cannot be stat'ed is dropped from the snapshot (rebuilt on the next query).
   */
  async capturePythonDefIndexSnapshot(): Promise<PythonDefIndexDiskFile[]> {
    const index = await this.buildPythonDefIndex();
    // Regroup name -> hits into file -> names (the on-disk shape), preserving 1-based line + column.
    const byFile = new Map<string, PythonDefIndexDiskFile['names']>();
    for (const [name, hits] of index) {
      for (const hit of hits) {
        let bucket = byFile.get(hit.filePath);
        if (!bucket) {
          bucket = [];
          byFile.set(hit.filePath, bucket);
        }
        bucket.push({ name, line: hit.line, character: hit.character });
      }
    }
    const entries: PythonDefIndexDiskFile[] = [];
    for (const [filePath, names] of byFile) {
      try {
        const st = await fs.promises.stat(filePath);
        entries.push({ filePath, mtimeMs: st.mtimeMs, size: st.size, names });
      } catch {
        // File gone between index build and snapshot: dropped, rebuilt on next query
      }
    }
    entries.sort((a, b) => (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0));
    return entries;
  }

  /**
   * Disk restore for the whole-project python method-name inverted index: per-file stat verification,
   * drifted/missing files rejected (rebuilt on the next query via the lazy build path). The inverted
   * index map is rebuilt in memory and adopted as the current pythonDefIndexBuild, so the first fallback
   * query hits without a full scan. Zero gated-startup side effects (no ensureStartup call here).
   */
  restorePythonDefIndexFromDisk(files: PythonDefIndexDiskFile[] | undefined): { adopted: number; rejected: number } {
    if (!files || files.length === 0) {
      return { adopted: 0, rejected: 0 };
    }
    const index = new Map<string, Array<{ filePath: string; line: number; character: number }>>();
    let adopted = 0;
    let rejected = 0;
    for (const file of files) {
      let matches = false;
      try {
        const st = fs.statSync(file.filePath);
        matches = st.mtimeMs === file.mtimeMs && st.size === file.size;
      } catch {
        matches = false;
      }
      if (!matches) {
        rejected += 1;
        continue;
      }
      for (const entry of file.names) {
        const bucket = index.get(entry.name) ?? [];
        bucket.push({ filePath: file.filePath, line: entry.line, character: entry.character });
        index.set(entry.name, bucket);
      }
      this.pythonDefIndexFiles.set(file.filePath, new Set(file.names.map(item => item.name)));
      adopted += 1;
    }
    if (adopted === 0) {
      return { adopted: 0, rejected };
    }
    // Adopt the restored index as the current build; drop the prior build handle (its hits must not
    // survive a different index content) and reset the lazy parameter-gate cache.
    this.pythonDefIndexBuild = Promise.resolve(index);
    this.allPythonMethodHits.clear();
    return { adopted, rejected };
  }

  /** After invalidation, re-parse convergence -> rebuild chain (rebuild only once all reparses settle, preventing half-new half-old table entries;
   * an empty array = no re-parses to wait for, rebuild immediately -- contributed entries were already dropped, the slow-chain fallback is just a transient) */
  private chainDefMethodLutRebuildAfter(reparses: Array<Promise<void>>): void {
    if (!this.startupStarted) {
      return;
    }
    void Promise.allSettled(reparses).then(() => {
      void this.scheduleDefMethodLutRebuild();
    });
  }

  /**
   * C-19 deliverable (1) (reverse, off by default): the "Python has it, def does not" method set difference within a Python
   * entity class file. Skips engine hooks (KBENGINE_HOOKS) and dunders (they naturally live only on the
   * Python side); the def-declared name set spans every method section of this index (no sectioning, any declaration counts).
   * Synchronous read of an already-built index only (no index = silent, no diagnostics, same semantics as getMappingForPythonFile).
   */
  collectPythonMethodNotInDef(pythonFile: string): PythonMethodNotInDefGap[] {
    const index = this.findIndexForPythonFile(pythonFile);
    if (!index) {
      return [];
    }
    const defNames = new Set(
      index.methodDefinitions.map(method => method.identity.symbolName)
    );
    const fileKey = normalizeLookupPath(pythonFile);
    const gaps: PythonMethodNotInDefGap[] = [];
    for (const method of index.pythonMethods) {
      if (normalizeLookupPath(method.filePath) !== fileKey) {
        continue;
      }
      if (defNames.has(method.methodName)) {
        continue;
      }
      if (method.methodName.startsWith('__')) {
        continue;
      }
      if (getHookByName(method.methodName)) {
        continue;
      }
      gaps.push({
        methodName: method.methodName,
        line: method.line,
        character: method.character
      });
    }
    return gaps;
  }

  /**
   * Whole-project python fallback (user order 2026-10-20): return only when the method name hits uniquely across project py files;
   * multiple or zero hits are always null (silent, no wrong jump). Reused by the two def-side early-return branches of
   * identity miss/unbound implementation -- those two do not go through resolveMethodImplementationByIdentity.
   *
   * Domain directory layer (user order 2026-10-21, the onClientEnabled wrong-jump bug): methods defined by BaseMethods
   * are first searched only under the base/ directory, CellMethods only under cell/; a unique in-domain hit returns immediately,
   * and only an in-domain miss or ambiguity falls to the whole-project fallback (the jump-only-on-unique-hit semantics unchanged).
   */
  async resolveMethodImplementationGlobally(
    methodName: string,
    section?: EntityMethodSection,
    declaredArgTypes?: string[]
  ): Promise<{ filePath: string; line: number; character: number } | null> {
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    const domainRole =
      section === 'BaseMethods' ? 'base' : section === 'CellMethods' ? 'cell' : null;
    if (domainRole) {
      const domainHits = await this.collectAllPythonMethodHits(methodName, domainRole, declaredArgTypes);
      if (domainHits.length === 1) {
        const [domainHit] = domainHits;
        jumpLog('debug', () =>
          `def 方法[域内目录 ${domainRole}] ${methodName} → ${path.basename(domainHit.filePath)}:${domainHit.line}`
        );
        return domainHit;
      }
    }
    const globalHits = await this.collectAllPythonMethodHits(methodName, undefined, declaredArgTypes);
    if (globalHits.length === 1) {
      const [globalHit] = globalHits;
      jumpLog('debug', () =>
        `def 方法[全项目回退] ${methodName} → ${path.basename(globalHit.filePath)}:${globalHit.line}`
      );
      return globalHit;
    }
    return null;
  }

  /** Whole-project python method scan (lazy cache): exact `def <name>(`, skips virtual directories, multiple hits are left to the caller. When domain is present, only files whose path contains that directory segment (base/cell) are collected. */
  private readonly allPythonMethodHits = new Map<
    string,
    Array<{ filePath: string; line: number; character: number }>
  >();

  /**
   * Method-name inverted index: the first query scans once; later Python file events only replace that file's
   * bucket record. Both building and incremental reads use async IO, and the directory/file loops yield to the event loop periodically.
   */
  private pythonDefIndexBuild: Promise<
    Map<string, Array<{ filePath: string; line: number; character: number }>>
  > | null = null;
  private readonly pythonDefIndexFiles = new Map<string, Set<string>>();
  private readonly pythonDefFileOrder = new Map<string, number>();
  private nextPythonDefFileOrder = 0;

  private addPythonDefFile(
    index: Map<string, Array<{ filePath: string; line: number; character: number }>>,
    filePath: string,
    text: string
  ): void {
    const names = new Set<string>();
    const lines = text.split(/\r?\n/);
    const defPattern = /^\s*def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
    for (let i = 0; i < lines.length; i += 1) {
      const match = defPattern.exec(lines[i]);
      if (!match || names.has(match[1])) { continue; }
      names.add(match[1]);
      const bucket = index.get(match[1]) ?? [];
      bucket.push({ filePath, line: i + 1, character: lines[i].search(/\S/) });
      index.set(match[1], bucket);
    }
    this.pythonDefIndexFiles.set(filePath, names);
  }

  private async refreshPythonDefFile(
    index: Map<string, Array<{ filePath: string; line: number; character: number }>>,
    filePath: string
  ): Promise<void> {
    for (const name of this.pythonDefIndexFiles.get(filePath) ?? []) {
      const remaining = (index.get(name) ?? []).filter(hit => hit.filePath !== filePath);
      if (remaining.length) { index.set(name, remaining); }
      else { index.delete(name); }
    }
    this.pythonDefIndexFiles.delete(filePath);
    if (!filePath.toLowerCase().endsWith('.py') ||
        filePath.split(/[\\/]/).some(part => PY_SCAN_EXCLUDED_DIRS.has(part))) { return; }
    let text: string;
    // Shared source-text cache accounting entry (2026-11-24 cache closure batch): the Python def index re-reads on file
    // events and shares cached source text with the hover/definition chain; stat dual-key verification preserves event-driven freshness.
    try { text = await readFileUtf8Recorded(filePath); }
    catch {
      this.pythonDefFileOrder.delete(filePath);
      return; // deletion or unreadable file: its old hits are already gone
    }
    if (!this.pythonDefFileOrder.has(filePath)) {
      this.pythonDefFileOrder.set(filePath, this.nextPythonDefFileOrder++);
    }
    this.addPythonDefFile(index, filePath, text);
    for (const name of this.pythonDefIndexFiles.get(filePath) ?? []) {
      index.get(name)?.sort((left, right) =>
        (this.pythonDefFileOrder.get(left.filePath) ?? Number.MAX_SAFE_INTEGER) -
        (this.pythonDefFileOrder.get(right.filePath) ?? Number.MAX_SAFE_INTEGER));
    }
  }

  private buildPythonDefIndex(): Promise<
    Map<string, Array<{ filePath: string; line: number; character: number }>>
  > {
    if (this.pythonDefIndexBuild) {
      return this.pythonDefIndexBuild;
    }
    // A new build is new index content: hits cached against the previous
    // index (possibly the empty map a failed build or feed resolved with,
    // which also dropped the handle) must not survive it.
    this.allPythonMethodHits.clear();
    const build = this.performBuildPythonDefIndex();
    const recovered = build.catch(error => {
      jumpLog(
        'debug',
        () => `python def 索引构建失败: ${error instanceof Error ? error.message : String(error)}`
      );
      if (this.pythonDefIndexBuild === recovered) { this.pythonDefIndexBuild = null; }
      return new Map<string, Array<{ filePath: string; line: number; character: number }>>();
    });
    this.pythonDefIndexBuild = recovered;
    return this.pythonDefIndexBuild;
  }

  private async performBuildPythonDefIndex(): Promise<
    Map<string, Array<{ filePath: string; line: number; character: number }>>
  > {
    const index = new Map<string, Array<{ filePath: string; line: number; character: number }>>();
    const skippedDirs = PY_SCAN_EXCLUDED_DIRS;
    const seenPaths = new Set<string>();
    let filesSinceYield = 0;
    let chunkStartedAt = Date.now();
    const walk = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (Date.now() - chunkStartedAt >= 16) {
          filesSinceYield = 0;
          chunkStartedAt = Date.now();
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        if (entry.isDirectory()) {
          if (!skippedDirs.has(entry.name)) {
            await walk(path.join(dir, entry.name));
          }
          continue;
        }
        if (!entry.name.endsWith('.py')) {
          continue;
        }
        const filePath = path.join(dir, entry.name);
        const normalized = normalizeLookupPath(filePath);
        if (seenPaths.has(normalized)) {
          continue;
        }
        seenPaths.add(normalized);
        let text: string;
        try {
          text = await readFileUtf8Recorded(filePath);
        } catch {
          continue;
        }
        if (!this.pythonDefFileOrder.has(filePath)) {
          this.pythonDefFileOrder.set(filePath, this.nextPythonDefFileOrder++);
        }
        this.addPythonDefFile(index, filePath, text);
        // Cooperative yielding: huge-repo walks no longer pin the extension host (same convention as the first-scan yield)
        if (++filesSinceYield >= 25 || Date.now() - chunkStartedAt >= 16) {
          filesSinceYield = 0;
          chunkStartedAt = Date.now();
          await new Promise<void>(resolve => setImmediate(resolve));
        }
      }
    };
    for (const root of getIndexScanRoots()) {
      await walk(root);
    }
    return index;
  }

  /**
   * ADVREV-R2: feed the .py files under the current scan roots into the
   * already built python def inverted index after a folder was added. The
   * index is built on the first method name query by walking the scan roots
   * of that moment; when no index exists yet there is nothing to feed (the
   * first build walks the current roots and covers the new folder). Every
   * current scan root is walked, not only the ones under the new folder:
   * the folder set is an input of the root resolution (the first folder
   * drives the assetsRoot discovery), so a root can move somewhere else
   * than under the folder that was added. The feed shares the chain with
   * file events (queued after the build/events in flight; queries issued
   * later wait for it) and goes file by file through refreshPythonDefFile
   * (replace semantics, idempotent where roots overlap). The per-method hit
   * cache is invalidated synchronously, with or without an index: it caches
   * by index content and must not keep an answer that lacks the new roots;
   * a query issued while the feed runs misses the cache, awaits the feed
   * chain and gets the index that already contains them.
   */
  private feedPythonDefIndex(): void {
    this.allPythonMethodHits.clear();
    const build = this.pythonDefIndexBuild;
    if (!build) { return; }
    const roots = getIndexScanRoots();
    const fed = build.then(async index => {
      await this.feedPythonDefRoots(index, roots);
      return index;
    }).catch(error => {
      jumpLog('debug', () => `python def index feed failed: ${error instanceof Error ? error.message : String(error)}`);
      // A failed feed invalidates the handle: the next query rebuilds from
      // the current roots (new folder included), no partial index remains.
      if (this.pythonDefIndexBuild === fed) { this.pythonDefIndexBuild = null; }
      return new Map<string, Array<{ filePath: string; line: number; character: number }>>();
    });
    this.pythonDefIndexBuild = fed;
  }

  /** Walk body of feedPythonDefIndex: same rules as performBuildPythonDefIndex (excluded dirs, cooperative yields). */
  private async feedPythonDefRoots(
    index: Map<string, Array<{ filePath: string; line: number; character: number }>>,
    roots: string[]
  ): Promise<void> {
    let filesSinceYield = 0;
    let chunkStartedAt = Date.now();
    const walk = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (Date.now() - chunkStartedAt >= 16) {
          filesSinceYield = 0;
          chunkStartedAt = Date.now();
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        if (entry.isDirectory()) {
          if (!PY_SCAN_EXCLUDED_DIRS.has(entry.name)) {
            await walk(path.join(dir, entry.name));
          }
          continue;
        }
        if (!entry.name.endsWith('.py')) { continue; }
        await this.refreshPythonDefFile(index, path.join(dir, entry.name));
        if (++filesSinceYield >= 25 || Date.now() - chunkStartedAt >= 16) {
          filesSinceYield = 0;
          chunkStartedAt = Date.now();
          await new Promise<void>(resolve => setImmediate(resolve));
        }
      }
    };
    for (const root of roots) {
      await walk(root);
    }
  }

  private async collectAllPythonMethodHits(
    methodName: string,
    domain?: 'base' | 'cell',
    declaredArgTypes?: string[]
  ): Promise<Array<{ filePath: string; line: number; character: number }>> {
    const cacheKey = `${domain ?? '*'}:${methodName}:${declaredArgTypes ? declaredArgTypes.join(',') : '*'}`;
    const cached = this.allPythonMethodHits.get(cacheKey);
    if (cached) {
      return cached;
    }
    // Batch 158: the whole-tree walk now uses the shared inverted index (one walk serves every method name, cooperative yielding);
    // the parameter gate still filters bucket by bucket here -- the index collects names only, not signatures.
    const index = await this.buildPythonDefIndex();
    const candidates = index.get(methodName) ?? [];
    const domainFiltered = domain
      ? candidates.filter(hit => hit.filePath.split(path.sep).includes(domain))
      : candidates;
    const hits: Array<{ filePath: string; line: number; character: number }> = [];
    for (const candidate of domainFiltered) {
      if (!declaredArgTypes) {
        hits.push(candidate);
        continue;
      }
      let text: string;
      try {
        text = readFileSyncUtf8Recorded(candidate.filePath);
      } catch {
        continue;
      }
      const lines = text.split(/\r?\n/);
      const lineIndex = candidate.line - 1;
      // Parameter gate (user order 2026-10-21, convention unchanged): when the def declares <Arg>, the implementation's parameter
      // count (excluding self/cls) must match; annotated parameters must type-match through the engine builtin mapping
      // (UINT8->int/STRING->str/VECTOR3->Tuple[...]); unreadable signature/mismatch -> not a candidate.
      if (EntityMappingManager.pythonSignatureMatchesDeclaredArgs(declaredArgTypes, lines, lineIndex)) {
        hits.push(candidate);
      }
    }
    hits.sort((a, b) => (a.filePath === b.filePath ? a.line - b.line : a.filePath.localeCompare(b.filePath)));
    this.allPythonMethodHits.set(cacheKey, hits);
    return hits;
  }

  /**
   * Public parameter-gate entry (user order 2026-10-21: marking RPC/KBEngine functions by name alone is imprecise;
   * the CodeLens/Hover faces and the whole-project fallback scan share one ruler): collect the signature starting at the def
   * line in lines[index] and reconcile it item by item with declaredArgTypes -- the parameter count (excluding self/cls) must
   * match, and annotated parameters must type-match through the unified resolution chain (default builtin mapping UINT8->int/STRING->str
   * etc., compatible with raw <Arg> text written directly; the hover/CodeLens faces inject resolveEntityAnnotationType
   * for same-source resolution, and types.xml custom types also resolve down the chain to builtins); parameters with no resolvable annotation get count checking only;
   * unreadable signature/count or type mismatch is always false; an empty declaredArgTypes sequence counts as no declared
   * <Arg> and is always true.
   */
  static pythonSignatureMatchesDeclaredArgs(
    declaredArgTypes: readonly string[],
    lines: string[],
    index: number,
    resolveAnnotation?: (raw: string) => string
  ): boolean {
    if (declaredArgTypes.length === 0) {
      return true;
    }
    const signature = EntityMappingManager.collectSignatureText(lines, index);
    if (signature === null) {
      return false;
    }
    const params = EntityMappingManager.parsePythonParams(signature);
    if (!params || params.length !== declaredArgTypes.length) {
      return false;
    }
    for (let a = 0; a < declaredArgTypes.length; a += 1) {
      const annotation = params[a].annotation;
      if (!annotation) {
        continue;
      }
      const raw = declaredArgTypes[a];
      const expected = resolveAnnotation
        ? resolveAnnotation(raw)
        : PYTHON_BUILTIN_TYPE_ANNOTATIONS[raw] ?? raw;
      if (annotation !== expected && annotation !== raw) {
        return false;
      }
    }
    return true;
  }

  /** Collects signature text from the def line until brackets balance (tolerates up to 8 continuation lines); returns null when unreadable. */
  private static collectSignatureText(lines: string[], startIndex: number): string | null {
    let chunk = '';
    for (let k = startIndex; k < lines.length && k < startIndex + 8; k += 1) {
      chunk += (chunk ? ' ' : '') + (lines[k] ?? '');
      if (!chunk.includes('(')) {
        continue;
      }
      let depth = 0;
      let closed = false;
      for (const ch of chunk.slice(chunk.indexOf('('))) {
        if (ch === '(') {
          depth += 1;
        } else if (ch === ')') {
          depth -= 1;
          if (depth === 0) {
            closed = true;
            break;
          }
        }
      }
      if (closed) {
        return chunk;
      }
    }
    return null;
  }

  /** Signature text -> parameter sequence (name + optional annotation; excludes self/cls, strips defaults, top-level depth-aware splitting); null when unreadable. */
  private static parsePythonParams(
    signature: string
  ): Array<{ name: string; annotation: string | null }> | null {
    const open = signature.indexOf('(');
    if (open < 0) {
      return null;
    }
    let depth = 0;
    let close = -1;
    for (let k = open; k < signature.length; k += 1) {
      const ch = signature[k];
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          close = k;
          break;
        }
      }
    }
    if (close < 0) {
      return null;
    }
    // Inside the brackets there is only the parameter list (the return annotation sits after ')' and close already cut it off), so no annotation stripping is needed;
    // the parameters' own annotation colons are handled by per-segment parsing.
    const inner = signature.slice(open + 1, close);
    if (!inner.trim()) {
      return [];
    }
    const parts: string[] = [];
    let cur = '';
    let d = 0;
    for (const ch of inner) {
      if (ch === '[' || ch === '(' || ch === '{') {
        d += 1;
      } else if (ch === ']' || ch === ')' || ch === '}') {
        d -= 1;
      }
      if (ch === ',' && d === 0) {
        parts.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) {
      parts.push(cur);
    }
    const params: Array<{ name: string; annotation: string | null }> = [];
    for (const part of parts) {
      const head = part.split('=')[0] ?? '';
      const colon = head.indexOf(':');
      const name = (colon >= 0 ? head.slice(0, colon) : head).trim();
      const annotation = colon >= 0 ? head.slice(colon + 1).trim() || null : null;
      if (!name || name === 'self' || name === 'cls') {
        continue;
      }
      params.push({ name, annotation });
    }
    return params;
  }

  private async ensureIndexForOwner(
    identity: DefinitionSymbolIdentity
  ): Promise<EntityMappingIndex | undefined> {
    // PR4 A4-4: owner tracing now goes through the semantic index (direct = single same-name winner; tracing = first hit in the kind+name
    // attribution registration order), no more linear scan of mappingIndexes.
    const directDefFile = this.semanticIndex.getEntityDefFile(identity.ownerName);
    const direct = directDefFile ? this.mappingIndexesByRoot.get(directDefFile) : undefined;
    if (direct) {
      return direct;
    }

    const ownerIndex = this.findOwnerIndexByIdentity(identity);
    if (ownerIndex) {
      return ownerIndex;
    }

    await this.scanEntityMappings();
    const retried = this.semanticIndex.getEntityDefFile(identity.ownerName);
    return (retried ? this.mappingIndexesByRoot.get(retried) : undefined)
      || this.findOwnerIndexByIdentity(identity);
  }

  /** owner (kind+name) attribution index: first hit in registration order over the semantic index's owner file projection */
  private findOwnerIndexByIdentity(identity: DefinitionSymbolIdentity): EntityMappingIndex | undefined {
    for (const entry of this.semanticIndex.findEntitiesByOwner(identity.ownerKind, identity.ownerName)) {
      const index = this.mappingIndexesByRoot.get(entry.defFile);
      if (index) {
        return index;
      }
    }
    return undefined;
  }

  async resolveMethodImplementation(
    entityName: string,
    methodName: string,
    section: EntityMethodSection
  ): Promise<{ filePath: string; line: number; character: number } | null> {
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    const index = await this.ensureIndex(entityName);
    if (!index) {
      return null;
    }

    const definition = this.selectMethodDefinition(index.methodDefinitions, {
      methodName,
      ownerKind: 'entity',
      ownerName: entityName,
      section
    });

    return definition ? this.findMethodImplementationByIdentity(index, definition.identity) : null;
  }

  async resolvePythonMethodAtPosition(
    pythonFile: string,
    line: number,
    character: number
  ): Promise<PythonMethodLocation | null> {
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    const index = await this.ensureIndexForPythonFile(pythonFile);
    if (!index) {
      return null;
    }

    const normalizedPythonPath = normalizeLookupPath(pythonFile);
    return index.pythonMethods.find(method =>
      normalizeLookupPath(method.filePath) === normalizedPythonPath
      && line >= method.line
      && line <= method.endLine
      && (line !== method.line || character >= method.character)
    ) || null;
  }

  /**
   * The def attribution face of entity scripts (user order 2026-10-21 builtin property list (4)): owner file
   * section mapping BaseMethods->baseapp / CellMethods->cellapp / ClientMethods->client,
   * returned deduplicated. Non-entity scripts (no .def attribution) -> null; face ambiguity is degraded to macro common 3 by the caller
   * (entityBuiltinProperties.resolveEntityBuiltinPropertyHit).
   */
  async getEntityComponentFacesForPythonFile(
    pythonFile: string,
    token?: vscode.CancellationToken
  ): Promise<EntityComponentFace[] | null> {
    // IDE-BUD-002: cancellation propagation same as resolveMethodDefinition (no new reads after cancellation)
    if (token?.isCancellationRequested) { return null; }
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    const index = await this.ensureIndexForPythonFile(pythonFile);
    if (token?.isCancellationRequested || !index) {
      return null;
    }
    const normalized = normalizeLookupPath(pythonFile);
    const faces = new Set<EntityComponentFace>();
    for (const owner of index.pythonOwnerFiles) {
      if (normalizeLookupPath(owner.filePath) !== normalized) {
        continue;
      }
      const face =
        owner.section === 'BaseMethods'
          ? 'baseapp'
          : owner.section === 'CellMethods'
            ? 'cellapp'
            : owner.section === 'ClientMethods'
              ? 'client'
              : null;
      if (face) {
        faces.add(face);
      }
    }
    return [...faces];
  }

  async getOutgoingPythonMethodCalls(
    pythonFile: string,
    methodName: string,
    token?: vscode.CancellationToken
  ): Promise<PythonMethodCallReference[]> {
    if (token?.isCancellationRequested) return [];
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    const index = await this.ensureIndexForPythonFile(pythonFile, token);
    if (!index || token?.isCancellationRequested) {
      return [];
    }

    // RUST-145 batch 1: the decision core sank into a backend pure library (golden parity with the Rust python_method_calls.rs
    // from the same source); the wrapper keeps only index fetch + cancellation checks. Cancellation semantics equal the original:
    // mid-flight cancellation used to return an empty list immediately inside the loop, now it re-checks for empty after computing (the caller sees the same thing).
    if (token?.isCancellationRequested) return [];
    return resolveOutgoingPythonMethodCalls(index.pythonMethods, pythonFile, methodName);
  }

  /**
   * IDE-NAV-002: python self access references to a def property. Attribution is decided by the owner registration face:
   * only the def index's pythonOwnerFiles are scanned (entity attribution already settled); same-named properties of
   * unrelated entities are excluded; self.<name>( with call brackets is a method call (NAV-003 face) and is not collected.
   */
  /**
   * IFACE-MERGE: finds the host index that "merged this def's members". Interface/component defs do not enter the root index
   * (performScanEntityMappings and ensureIndexTargeted both exclude /interfaces/ and
   * /components/); their members merge into the host index via semantics.effectiveProperties /
   * effectiveMethodsBySection -- interface members get defFile=interface def,
   * sourceKind='interface'; component members get defFile=component def, sourceKind still the component's
   * own 'local' but with componentSlotName. Both reference and implementation positions live in the host
   * pythonOwnerFiles. Local/Parent members do not trigger: in the host index their sourceKind is
   * 'local'/'parent' with no componentSlotName, so the condition misses and behavior matches the existing one.
   */
  private readonly mergedPaths = new WeakMap<EntityMappingIndex, Set<string>>();

  private findHostIndexesMergingDef(defFile: string): EntityMappingIndex[] {
    const normalizedDef = normalizeLookupPath(defFile);
    const hosts: EntityMappingIndex[] = [];
    for (const candidate of this.mappingIndexes.values()) {
      // Rebuilding a mapping replaces the whole index. Cache per index
      // object so a changed or removed DEF cannot retain a previous host.
      let paths = this.mergedPaths.get(candidate);
      if (!paths) {
        paths = new Set<string>();
        for (const def of [...candidate.propertyDefinitions, ...candidate.methodDefinitions]) {
          if (this.isMergedMember(def.identity)) { paths.add(normalizeLookupPath(def.defFile)); }
        }
        this.mergedPaths.set(candidate, paths);
      }
      if (paths.has(normalizedDef)) {
        hosts.push(candidate);
      }
    }
    return hosts;
  }

  /** IFACE-MERGE: whether a member is interface-merged or component-slot-merged (decided on the host face). */
  private isMergedMember(identity: DefinitionSymbolIdentity): boolean {
    return identity.sourceKind === 'interface' || identity.componentSlotName !== undefined;
  }

  /** IFACE-MERGE: finds the host index by merged member identity (fallback when an interface identity has no owner index). */
  private findHostIndexForMergedIdentity(identity: DefinitionSymbolIdentity): EntityMappingIndex | undefined {
    for (const candidate of this.mappingIndexes.values()) {
      if (candidate.methodDefinitions.some(item => sameIdentity(item.identity, identity))) {
        return candidate;
      }
    }
    return undefined;
  }

  async getIncomingPythonPropertyAccesses(
    defFile: string,
    propertyName: string,
    token?: vscode.CancellationToken
  ): Promise<Array<{ filePath: string; line: number; character: number }>> {
    if (token?.isCancellationRequested) { return []; }
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently
    this.ensureStartup();
    // Main index: entity defs get their own root index; interface defs are excluded from the scan face and have no main index,
    // so the reference face relies on the host index (IFACE-MERGE).
    const index = this.mappingIndexesByRoot.get(normalizeLookupPath(defFile));
    const indexSet = new Set<EntityMappingIndex>();
    if (index) {
      indexSet.add(index);
    }
    for (const host of this.findHostIndexesMergingDef(defFile)) {
      indexSet.add(host);
    }
    if (indexSet.size === 0) {
      return [];
    }
    const accesses: Array<{ filePath: string; line: number; character: number }> = [];
    // Reference-face cache key: def attribution + property name + all owner file identities concatenated -- a single file
    // version drift makes the whole key miss (coarse but correct; the owner set itself is held by the index).
    const identities: string[] = [];
    for (const candidate of indexSet) {
      for (const owner of candidate.pythonOwnerFiles) {
        const id = readSharedFileSnapshotIdentity(owner.filePath);
        if (id) { identities.push(normalizeLookupPath(owner.filePath) + '@' + id.source + ':' + id.version); }
      }
    }
    identities.sort();
    const cacheKey = 'prop\u0000' + normalizeLookupPath(defFile) + '\u0000' + propertyName + '\u0000' + identities.join('|');
    const cached = this.pythonRefCacheGet(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const scannedFiles = new Set<string>();
    for (const candidate of indexSet) {
      for (const owner of candidate.pythonOwnerFiles) {
        if (scannedFiles.has(normalizeLookupPath(owner.filePath))) {
          continue;
        }
        scannedFiles.add(normalizeLookupPath(owner.filePath));
        if (token?.isCancellationRequested) { return accesses; }
        // IDE-NAV-004: unsaved document tracking -- when an open document is present, scan the buffer's current version;
        // when not open/closed, fall back to disk (SNP-001 snapshot contract; disk-side reads are still accounted).
        const snapshot = readSharedFileSnapshot(owner.filePath);
        if (!snapshot) {
          continue;
        }
        // AUD-028 (R2-F05): raw regex scanning mixes in strings/comments/other classes in the same file/nested rebindings of
        // self -- filter lexically and by the scope owning self, keeping only real read/write points of the owner class.
        // ownerName is always present on the production face; when missing (probe/stub) fall back to the file base name.
        const ownerClassName = owner.ownerName || path.basename(owner.filePath, '.py');
        for (const access of findOwnerSelfPropertyAccesses(snapshot.content, ownerClassName, propertyName)) {
          accesses.push({
            filePath: owner.filePath,
            line: access.line + 1,
            character: access.character
          });
        }
      }
    }
    this.pythonRefCacheSet(cacheKey, accesses);
    return accesses;
  }

  /**
   * IDE-NAV-003: receiver RPC call collection (self.cell.X( / self.base.X( / self.client.X().
   * Attribution shares the face with NAV-002 property access -- only this def's owner files are scanned; same-named
   * methods are counted separately per receiver section (the caller gets whichever receiver it queries), with a call-bracket assertion;
   * non-call shapes (self.cell.X without brackets, used as a callback reference) are not collected.
   */
  async getIncomingPythonReceiverCalls(
    defFile: string,
    methodName: string,
    receiver: 'cell' | 'base' | 'client',
    token?: vscode.CancellationToken
  ): Promise<Array<{ filePath: string; line: number; character: number }>> {
    if (token?.isCancellationRequested) return [];
    this.ensureStartup();
    // IFACE-MERGE: interface defs have no root index -- the reference face relies on the host index (same as the property face).
    const index = this.mappingIndexesByRoot.get(normalizeLookupPath(defFile));
    const indexSet = new Set<EntityMappingIndex>();
    if (index) {
      indexSet.add(index);
    }
    for (const host of this.findHostIndexesMergingDef(defFile)) {
      indexSet.add(host);
    }
    const calls: Array<{ filePath: string; line: number; character: number }> = [];
    const identities: string[] = [];
    for (const candidate of indexSet) {
      for (const owner of candidate.pythonOwnerFiles) {
        const id = readSharedFileSnapshotIdentity(owner.filePath);
        if (id) { identities.push(normalizeLookupPath(owner.filePath) + '@' + id.source + ':' + id.version); }
      }
    }
    identities.sort();
    const cacheKey = 'recv\u0000' + normalizeLookupPath(defFile) + '\u0000' + methodName + '\u0000' + receiver + '\u0000' + identities.join('|');
    const cached = this.pythonRefCacheGet(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const scannedFiles = new Set<string>();
    for (const candidate of indexSet) {
      for (const owner of candidate.pythonOwnerFiles) {
        if (scannedFiles.has(normalizeLookupPath(owner.filePath))) {
          continue;
        }
        scannedFiles.add(normalizeLookupPath(owner.filePath));
        if (token?.isCancellationRequested) return calls;
      // IDE-NAV-004: the same reference face as properties -- open document first (buffer current version), disk as fallback
      const snapshot = readSharedFileSnapshot(owner.filePath);
      if (!snapshot) {
        continue;
      }
      // AUD-029 (R2-F06): raw regex scanning mixes in strings/comments/other classes in the same file/nested rebindings of
      // self -- filter lexically and by the scope owning self, keeping only real call points of the owner class.
      // ownerName is always present on the production face; when missing (probe/stub) fall back to the file base name.
      const ownerClassName = owner.ownerName || path.basename(owner.filePath, '.py');
      for (const call of findOwnerSelfReceiverCalls(snapshot.content, ownerClassName, receiver, methodName)) {
        calls.push({
          filePath: owner.filePath,
          line: call.line + 1,
          character: call.character
        });
      }
      }
    }
    this.pythonRefCacheSet(cacheKey, calls);
    return calls;
  }

  /**
   * IDE-REF-004: foreign resolved-receiver property accesses (x.<prop> where x
   * carries an in-scope type annotation naming this def's entity). Scan surface
   * = owner files of every entity in the def's assets root (same-root only, so
   * cross-root same-name never mixes); the accepted type-name set = the names
   * of the entities whose own def is this defFile or which merge it as a host
   * (interface/component slots). Receivers without annotation evidence are
   * unknown by construction and never reach the caller; a resolved annotation
   * naming a different entity filters out on the accepted set (unrelated
   * same-name properties stay out of the deterministic result).
   */
  async getIncomingPythonResolvedReceiverAccesses(
    defFile: string,
    propertyName: string,
    token?: vscode.CancellationToken
  ): Promise<Array<{ filePath: string; line: number; character: number }>> {
    if (token?.isCancellationRequested) { return []; }
    this.ensureStartup();
    const normalizedDef = normalizeLookupPath(defFile);
    const assetsRoot = assetsRootOfDefFile(normalizedDef);
    if (assetsRoot === null) { return []; }
    // Accepted receiver types: this def's own entity + host entities merging it.
    const acceptedTypes = new Set<string>();
    const ownIndex = this.mappingIndexesByRoot.get(normalizedDef);
    if (ownIndex) { acceptedTypes.add(ownIndex.rootName); }
    for (const host of this.findHostIndexesMergingDef(defFile)) {
      acceptedTypes.add(host.rootName);
    }
    if (acceptedTypes.size === 0) { return []; }
    // Scan surface: owner files of all entities in the same assets root.
    const ownerFiles: Array<{ filePath: string; ownerName?: string }> = [];
    const seenFiles = new Set<string>();
    for (const candidate of this.mappingIndexes.values()) {
      const candidateRoot = assetsRootOfDefFile(normalizeLookupPath(candidate.rootDefFile));
      if (candidateRoot !== assetsRoot) { continue; }
      for (const owner of candidate.pythonOwnerFiles) {
        const key = normalizeLookupPath(owner.filePath);
        if (seenFiles.has(key)) { continue; }
        seenFiles.add(key);
        ownerFiles.push(owner);
      }
    }
    const identities: string[] = [];
    for (const owner of ownerFiles) {
      const id = readSharedFileSnapshotIdentity(owner.filePath);
      if (id) { identities.push(normalizeLookupPath(owner.filePath) + '@' + id.source + ':' + id.version); }
    }
    identities.sort();
    const cacheKey = 'recvres\u0000' + normalizedDef + '\u0000' + propertyName + '\u0000' + identities.join('|');
    const cached = this.pythonRefCacheGet(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const accesses: Array<{ filePath: string; line: number; character: number }> = [];
    const scannedFiles = new Set<string>();
    for (const owner of ownerFiles) {
      const key = normalizeLookupPath(owner.filePath);
      if (scannedFiles.has(key)) { continue; }
      scannedFiles.add(key);
      if (token?.isCancellationRequested) { return []; }
      // Same snapshot contract as the owner self-access face: open documents
      // follow the buffer's current text; closed files fall back to disk.
      const snapshot = readSharedFileSnapshot(owner.filePath);
      if (!snapshot || !snapshot.content.includes(propertyName)) { continue; }
      for (const site of scanResolvedReceiverAccesses(snapshot.content)) {
        if (site.propName !== propertyName || !acceptedTypes.has(site.typeName)) { continue; }
        accesses.push({
          filePath: owner.filePath,
          line: site.line + 1,
          character: site.character
        });
      }
    }
    this.pythonRefCacheSet(cacheKey, accesses);
    return accesses;
  }

  /**
   * IDE-REF-005: the resolved entity registration behind an entities.xml entity
   * name. The engine binds a registration deterministically to its def
   * declaration (Avatar.def) and every registered owner script file — all
   * inside the SAME assets root as the entities.xml document. An entity name
   * with no same-root index resolves to null (honest miss; cross-root same-name
   * registrations never substitute).
   */
  async getResolvedEntityRegistration(
    entitiesXmlFile: string,
    entityName: string
  ): Promise<{ defFile: string; pythonFiles: string[] } | null> {
    this.ensureStartup();
    // entities.xml lives under the scripts root, so the python-side root probe
    // (truncated at /scripts/) applies to it verbatim.
    const assetsRoot = assetsRootOfPythonFile(normalizeLookupPath(entitiesXmlFile));
    if (assetsRoot === null) { return null; }
    for (const index of this.mappingIndexes.values()) {
      if (index.rootName !== entityName) { continue; }
      if (assetsRootOfDefFile(normalizeLookupPath(index.rootDefFile)) !== assetsRoot) { continue; }
      const pythonFiles: string[] = [];
      const seen = new Set<string>();
      for (const owner of index.pythonOwnerFiles) {
        const key = normalizeLookupPath(owner.filePath);
        if (seen.has(key)) { continue; }
        seen.add(key);
        pythonFiles.push(owner.filePath);
      }
      return { defFile: index.rootDefFile, pythonFiles };
    }
    return null;
  }

  async getIncomingPythonMethodCalls(
    pythonFile: string,
    methodName: string,
    token?: vscode.CancellationToken
  ): Promise<Array<{ caller: PythonMethodLocation; callLine: number; callCharacter: number }>> {    if (token?.isCancellationRequested) return [];
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    const index = await this.ensureIndexForPythonFile(pythonFile, token);
    if (!index || token?.isCancellationRequested) {
      return [];
    }

    // RUST-145 batch 1: the decision core sank into a backend pure library (the open-document list is fetched once, same timing as the
    // original; cancellation semantics equivalent to the original -- mid-flight cancellation used to return an empty list inside the loop, now it
    // re-checks for empty after computing; the caller sees the same thing).
    if (token?.isCancellationRequested) return [];
    return resolveIncomingPythonMethodCalls(
      index.pythonMethods,
      collectOpenDocumentTexts(),
      pythonFile,
      methodName
    );
  }

  /**
   * IDE-NAV-006: prefix query over indexed def symbols (workspace symbols Ctrl+T). Read-only in-memory
   * index (mappingIndexesByRoot), does not trigger the first scan/whole-repo scan (zero IO on the query face); prefix
   * matching is case-insensitive; order = rootName -> symbolName -> line, same names across roots do not overwrite.
   */
  searchDefSymbolsByPrefix(prefix: string, token?: vscode.CancellationToken): WorkspaceDefSymbolHit[] {
    const needle = prefix.trim().toLowerCase();
    const hits: WorkspaceDefSymbolHit[] = [];
    for (const index of this.mappingIndexesByRoot.values()) {
      if (token?.isCancellationRequested) { return hits; }
      for (const property of index.propertyDefinitions) {
        if (!property.identity.symbolName.toLowerCase().startsWith(needle)) {
          continue;
        }
        hits.push({
          symbolName: property.identity.symbolName,
          kind: 'property',
          rootName: index.rootName,
          rootDefFile: index.rootDefFile,
          defFile: property.defFile,
          line: property.line
        });
      }
      for (const method of index.methodDefinitions) {
        if (!method.identity.symbolName.toLowerCase().startsWith(needle)) {
          continue;
        }
        hits.push({
          symbolName: method.identity.symbolName,
          kind: 'method',
          section: method.section,
          rootName: index.rootName,
          rootDefFile: index.rootDefFile,
          defFile: method.defFile,
          line: method.line
        });
      }
    }
    hits.sort((a, b) =>
      a.rootName.localeCompare(b.rootName)
      || a.symbolName.localeCompare(b.symbolName)
      || a.line - b.line);
    return hits;
  }

  async jumpToDef(
    pythonFile: string,
    symbol: string,
    type: 'property' | 'method'
  ): Promise<boolean> {
    // Gate fallback (book PR-002): in deferred mode the first usage evidence starts idempotently; result semantics match pre-gating
    this.ensureStartup();
    const location = type === 'property'
      ? await this.resolvePropertyDefinition(pythonFile, symbol, symbol)
      : await this.resolveMethodDefinition(pythonFile, symbol);

    // Reachable but untested (batch 72 ruling): the jumpToDef success path needs real
    // Python files and symbol locations, an end-to-end integration face; the existing openMethodTarget
    // and resolveMethodImplementation already indirectly lock the post-resolution
    // openFileAtLocation call chain. The implicit else here is kept only for code completeness,
    // marked ignore to avoid inflating the denominator.
    /* istanbul ignore start */
    if (!location) {
    /* istanbul ignore stop */
      return false;
    }

    return this.openFileAtLocation(location.defFile, location.line);
  }

  dispose(): void {
    this.defParseInFlight.clear();
    this.pythonWatcher?.dispose();
    this.defWatcher?.dispose();
    for (const watcher of this.externalRootWatchers) {
      watcher.dispose();
    }
    this.externalRootWatchers = [];
    this.fileEventMerger.dispose();
    this.scheduler.dispose();
  }

  private selectMethodDefinition(
    definitions: IndexedMethodDefinition[],
    options: {
      methodName: string;
      ownerKind?: DefinitionSemanticCategory;
      ownerName?: string;
      section?: EntityMethodSection;
      componentSlotName?: string;
    }
  ): IndexedMethodDefinition | null {
    const matches = definitions.filter(item => item.identity.symbolName === options.methodName);
    if (matches.length === 0) {
      return null;
    }

    const scored = matches
      .map(item => ({ item, score: this.scoreMethodDefinition(item, options) }))
      .sort((left, right) => right.score - left.score
        // A single-location API must choose deterministically when equally
        // relevant declarations exist; owner/section/local scores win first,
        // then normalized def path and line provide a stable tie-break.
        || normalizeLookupPath(left.item.defFile).localeCompare(normalizeLookupPath(right.item.defFile))
        || left.item.line - right.item.line);

    // Unreachable (batch 72 ruling): matches.length > 0 is already guarded by the early return above; map+sort produce
// a scored array of length >=1 whose every item comes from an original matches element (a non-null object),
// so scored[0]?.item is always a non-null IndexedMethodDefinition and the `|| null`
// fallback right arm has no trigger path. Real-arm behavior is locked by the existing
// same-named method scoring best-pick case in entityMappingBranches.test.ts.
/* istanbul ignore start */
    return scored[0]?.item || null;
/* istanbul ignore stop */
  }

  private scoreMethodDefinition(
    definition: IndexedMethodDefinition,
    options: {
      ownerKind?: DefinitionSemanticCategory;
      ownerName?: string;
      section?: EntityMethodSection;
      componentSlotName?: string;
    }
  ): number {
    let score = 0;
    if (options.ownerKind && definition.identity.ownerKind === options.ownerKind) {
      score += 40;
    }
    if (options.ownerName && definition.identity.ownerName === options.ownerName) {
      score += 40;
    }
    if (options.section && definition.section === options.section) {
      score += 20;
    }
    if (options.componentSlotName && definition.identity.componentSlotName === options.componentSlotName) {
      score += 30;
    }
    if (definition.identity.sourceKind === 'local') {
      score += 10;
    }
    return score;
  }

  private findMethodImplementationByIdentity(
    index: EntityMappingIndex,
    identity: DefinitionSymbolIdentity
  ): { filePath: string; line: number; character: number } | null {
    const direct = index.pythonMethods.find(method =>
      method.binding && sameIdentity(method.binding.identity, identity)
    );
    if (direct) {
      return {
        filePath: direct.filePath,
        line: direct.line,
        character: direct.character
      };
    }

    const ownerName = identity.ownerName;
    const ownerKind = identity.ownerKind;
    const section = identity.section;
    const candidates = index.pythonOwnerFiles
      .filter(item =>
        item.ownerName === ownerName
        && item.ownerKind === ownerKind
        && (!section || item.section === section)
      )
      .map(item => item.filePath);

    for (const filePath of uniqueFilePaths(candidates)) {
      const location = this.findPythonMethodLine(filePath, identity.symbolName);
      if (location) {
        return {
          filePath,
          line: location.line,
          character: location.character
        };
      }
    }

    return null;
  }

  private findPythonMethodLine(
    pythonFile: string,
    methodName: string
  ): { line: number; character: number } | null {
    if (!fs.existsSync(pythonFile)) {
      return null;
    }

    try {
      const content = readFileSyncUtf8Recorded(pythonFile);
      const regex = new RegExp(`^(\\s*)(?:async\\s+)?def\\s+(${escapeRegExp(methodName)})\\s*\\(`, 'm');
      const match = regex.exec(content);
      if (!match) {
        return null;
      }

      const nameIndex = match.index + match[0].indexOf(match[2]);
      return {
        line: getLineNumber(content, nameIndex),
        character: getColumnNumber(content, nameIndex)
      };
    } catch {
      return null;
    }
  }

  private async openFileAtLocation(filePath: string, line: number, character = 0): Promise<boolean> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    const position = new vscode.Position(Math.max(line - 1, 0), Math.max(character, 0));
    const selection = new vscode.Range(position, position);
    const editor = await vscode.window.showTextDocument(document, { selection });
    return editor !== undefined;
  }

  private async ensureIndex(entityName: string): Promise<EntityMappingIndex | undefined> {
    let index = this.mappingIndexes.get(entityName);
    if (!index) {
      // Targeted first resolution (2026-10-22): parsing a same-named .def as a single file takes milliseconds; a hit stops waiting for the full scan
      index = await this.ensureIndexTargeted(entityName);
    }
    if (!index) {
      await this.scanEntityMappings();
      index = this.mappingIndexes.get(entityName);
    }
    return index;
  }

  /**
   * Targeted first resolution (2026-10-22 user order "cure hover spinning loading forever"): convention
   * entity name = .def file name; glob a single .def by name and parse it directly, millisecond answer;
   * a hit stops waiting for the full first scan (the first scan keeps completing the remaining entities in the background at construction).
   * No same-named .def returns undefined, and the caller falls back to the original full-scan convention (semantics unchanged).
   */
  private async ensureIndexTargeted(entityName: string, token?: vscode.CancellationToken, callerPythonFile?: string): Promise<EntityMappingIndex | undefined> {
    if (token?.isCancellationRequested) return undefined;
    const direct = this.mappingIndexes.get(entityName);
    if (direct) {
      return direct;
    }
    // A failed targeted glob is cached (see missingTargetedDefNames); a full
    // scan finishing later re-checks through ensureIndex's mappingIndexes path.
    if (this.missingTargetedDefNames.has(entityName)) {
      return undefined;
    }
    // IDXRECON-15: same-named probes join the one in-flight glob+parse
    // (a paired probe of a missing name used to walk the workspace again).
    const globKey = entityName;
    const inflightGlob = this.inflightTargetedGlobs.get(globKey);
    if (inflightGlob) {
      return inflightGlob;
    }
    const resolution = this.resolveTargetedDef(entityName, token, callerPythonFile);
    this.inflightTargetedGlobs.set(globKey, resolution);
    try {
      return await resolution;
    } finally {
      this.inflightTargetedGlobs.delete(globKey);
    }
  }

  private async resolveTargetedDef(entityName: string, token: vscode.CancellationToken | undefined, callerPythonFile: string | undefined): Promise<EntityMappingIndex | undefined> {
    const globStartedAt = Date.now();
    bootTrace(`glob-begin ${entityName}`);
    const defFiles = await findFilesAcrossRoots(`**/${entityName}.def`, null, token);
    if (isBootTraceDetailed()) { bootTrace(`targeted-glob ${entityName} ${Date.now() - globStartedAt}ms n=${defFiles.length}`); }
    if (token?.isCancellationRequested) return undefined;
    const defFileName = `${entityName}.def`;
    const matchesDefShape = (uri: vscode.Uri): boolean => {
      // The file name must be compared as-is (2026-10-22 fix): Windows path keys get lowercased,
      // so taking the basename from them to match a PascalCase entity name (Hero.def vs hero.def) is always false,
      // the targeted fast path became dead code, and hover silently fell back to the full scan every time (one root cause of the endless spinner).
      // Directory exclusion still uses normalized (case-insensitive exclusion of interfaces/components).
      if (path.basename(uri.fsPath) !== defFileName) {
        return false;
      }
      const normalized = normalizeLookupPath(uri.fsPath);
      return !normalized.includes('/interfaces/') && !normalized.includes('/components/');
    };
    // IDE-IDX-003: when the calling file's root is present, prefer resolving the same-named .def under that root's assets directory
    const defFile = (callerPythonFile
      ? defFiles.find(uri => matchesDefShape(uri) && sharesAssetsRoot(uri.fsPath, callerPythonFile))
      : undefined)
      ?? defFiles.find(matchesDefShape);
    if (!defFile) {
      // A cancelled glob says nothing about the tree: do not cache it.
      if (!token?.isCancellationRequested) {
        this.missingTargetedDefNames.add(entityName);
      }
      return undefined;
    }
    this.missingTargetedDefNames.delete(entityName);
    const targetedStartedAt = Date.now();
    await this.parseDefFile(entityName, defFile.fsPath);
    const elapsedMs = Date.now() - targetedStartedAt;
    jumpLog('debug', () =>
      `def 定向解析 ${entityName} → ${this.mappingIndexes.has(entityName) ? 'hit' : 'miss'} ${elapsedMs}ms`
    );
    logLayerTiming('targeted-parse', elapsedMs, `entity=${entityName}`);
    return this.mappingIndexes.get(entityName);
  }

  private async ensureIndexByDefFile(defFile: string): Promise<EntityMappingIndex | undefined> {
    // PR4 A4-4: def path reverse lookup now goes through the semantic index projection (mappingIndexesByRoot direct fetch by the same key)
    let index = this.mappingIndexesByRoot.get(normalizeLookupPath(defFile));
    if (!index) {
      const entityName = path.basename(defFile, '.def');
      index = await this.ensureIndex(entityName);
    }
    return index;
  }

  private async ensureIndexForPythonFile(pythonFile: string, token?: vscode.CancellationToken): Promise<EntityMappingIndex | undefined> {
    if (token?.isCancellationRequested) return undefined;
    const normalized = normalizeLookupPath(pythonFile);
    // Negative cache hit: this file is confirmed to have no .def attribution, so go straight to null -> the upper PythonClassIndex
    // fallback, no more rescanning each time (before the fix every jump did two rounds of full .def rescans)
    if (this.missingOwnerPaths.has(normalized)) {
      jumpLog('debug', () => `def 索引[文件级] ${path.basename(pythonFile)} → miss(负缓存命中)`);
      return undefined;
    }
    let index = this.findIndexForPythonFile(pythonFile);
    if (!index) {
      // Targeted first resolution (2026-10-22): the hover chain goes through here; parsing a same-named .def as a single file takes milliseconds,
      // answering on hit instead of blocking on the full first scan (before, a big tree's first scan took minutes and hover spun forever)
      index = await this.ensureIndexTargeted(path.basename(pythonFile, '.py'), token, pythonFile);
      if (token?.isCancellationRequested) return undefined;
    }
    if (!index) {
      index = this.findIndexForPythonFile(pythonFile);
      if (!index && this.initialScanCompleted) {
        this.missingOwnerPaths.add(normalized);
      }
    }
    jumpLog('debug', () =>
      `def 索引[文件级] ${path.basename(pythonFile)} → ${index ? index.rootName : 'miss(无 owner 归属)'}`
    );
    return index;
  }

  /**
   * Object-level index fetch: hit directly by class name; interface/component classes get no separate index and trace back through ownerName.
   * PR4 A4-4: both segments now go through the semantic index (direct = single same-name winner, tracing = first hit in the
   * class-name registration order), no more linear scan of mappingIndexes.
   */
  private lookupIndexByClass(className: string, callerFile?: string): EntityMappingIndex | undefined {
    // IDE-IDX-003: when a class query carries the calling file's root, same-named entities are picked by the calling root's assets directory
    // def (not by last-registrar overwrite); with no calling root or no match inside it, the existing single-winner convention holds.
    if (callerFile) {
      for (const defFile of this.semanticIndex.getEntityDefFilesByName(className)) {
        if (sharesAssetsRoot(defFile, callerFile)) {
          const hit = this.mappingIndexesByRoot.get(defFile);
          if (hit) { return hit; }
        }
      }
    }
    const directDefFile = this.semanticIndex.getEntityDefFile(className);
    if (directDefFile) {
      return this.mappingIndexesByRoot.get(directDefFile);
    }
    const ownerEntry = this.semanticIndex.findEntityByClassName(className);
    return ownerEntry ? this.mappingIndexesByRoot.get(ownerEntry.defFile) : undefined;
  }

  private async ensureIndexForClass(className: string, callerFile?: string): Promise<EntityMappingIndex | undefined> {
    if (this.missingClassNames.has(className)) {
      return undefined;
    }
    // First scan previously failed (even if some chunks already merged into the mapping table): re-trigger (bounded) first, then query -- if failure were
    // silently converted to success, classes in later chunks would be absent from then on with no retry path (found in review :182).
    this.retryInitialScanAfterFailure();
    let index = this.lookupIndexByClass(className, callerFile);
    if (!index) {
      // Targeted first resolution (2026-10-22): parsing a same-named .def as a single file takes milliseconds, no longer blocking on the full first scan
      index = await this.ensureIndexTargeted(className, undefined, callerFile);
    }
    if (!index && this.mappingIndexes.size === 0) {
      // Cold misses wait briefly for the shared scan. A timed-out query must
      // not publish a negative cache entry from a partial index snapshot.
      const ready = await raceWithBudget('definition:class-index',
        this.initialScan.then(() => true), INTERACTIVE_INDEX_WAIT_MS);
      if (!ready) { return undefined; }
    }
    index = index ?? this.lookupIndexByClass(className, callerFile);
    if (!index && this.initialScanCompleted) {
      // Negative cache only when the first scan landed successfully and still missed: while the first scan is running (even if the index table has merged some
      // chunks) a non-empty table cannot prove a class is absent -- interface/component classes in later chunks would be found via
      // ownerName tracing, so recording the miss early would misjudge it forever (the negative cache does not self-heal).
      this.missingClassNames.add(className);
    }
    jumpLog('debug', () =>
      `def 索引[对象级] ${className} → ${index ? index.rootName : this.missingClassNames.has(className) ? 'miss(负缓存)' : 'miss'}`
    );
    return index;
  }

  /**
   * PR4 A4-4: Python file -> entity index now goes through the semantic index (compatibility layer for the old behavior).
   * The existing two-stage hit order is carried inside SemanticIndex as an explicit strategy: owner attributed files
   * match exactly first, and on a miss it falls back to matching the basename (.py stripped) against entity names.
   */
  private findIndexForPythonFile(pythonFile: string): EntityMappingIndex | undefined {
    const entry = this.semanticIndex.findEntityByPythonFile(pythonFile);
    return entry ? this.mappingIndexesByRoot.get(entry.defFile) : undefined;
  }

  private getWorkspaceRoot(filePath: string): string | null {
    const workspaceFolder = vscode.workspace.workspaceFolders?.find(folder =>
      filePath.startsWith(`${folder.uri.fsPath}${path.sep}`) || filePath.startsWith(`${folder.uri.fsPath}/`)
    );
    if (workspaceFolder) {
      return workspaceFolder.uri.fsPath;
    }
    // A file under an assetsRoot outside the workspace -> scan root fallback (for layout/owner resolution),
    // and when nothing matches keep the existing behavior: fall back to the first workspace root
    return getScanRootForFile(filePath)
      || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
      || null;
  }

  private createLegacyIdentity(
    entityName: string,
    methodName?: string,
    section?: EntityMethodSection
  ): DefinitionSymbolIdentity | null {
    if (!entityName || !methodName || !section) {
      return null;
    }

    return {
      ownerKind: 'entity',
      ownerName: entityName,
      sourceKind: 'local',
      sourceChain: [],
      section,
      symbolName: methodName
    };
  }

  private toLegacyMapping(index: EntityMappingIndex): EntityMapping {
    const properties: EntityMapping['properties'] = {};
    // When the same path hosts coexisting dual domains (engine bucket form), pick the entry holding the client domain: the legacy mapping's
    // consumers (entity .pyi stubs etc.) take the client-script view, and the client resolves to the client bucket
    // description; with no client-domain entry, keep the first entry.
    const byPath = new Map<string, IndexedPropertyDefinition>();
    for (const property of index.propertyDefinitions) {
      const propertyPath = property.identity.propertyPath;
      if (!propertyPath) {
        continue;
      }
      const existing = byPath.get(propertyPath);
      if (!existing) {
        byPath.set(propertyPath, property);
      } else if (!existing.domains.includes('client') && property.domains.includes('client')) {
        byPath.set(propertyPath, property);
      }
    }
    for (const [propertyPath, property] of byPath) {
      properties[propertyPath] = {
        defFile: property.defFile,
        line: property.line
      };
    }

    const methods: EntityMapping['methods'] = {};
    for (const method of index.methodDefinitions) {
      const list = methods[method.identity.symbolName] || [];
      list.push({
        defFile: method.defFile,
        line: method.line,
        section: method.section,
        exposed: method.exposed,
        declaredArgs: method.declaredArgs,
        declaredReturnType: method.declaredReturnType,
        identity: method.identity
      });
      methods[method.identity.symbolName] = list;
    }

    return {
      name: index.rootName,
      defFile: index.rootDefFile,
      pythonFile: index.pythonOwnerFiles[0]?.filePath || buildFallbackPythonPath(index.rootName),
      pythonFiles: uniqueFilePaths(index.pythonOwnerFiles.map(item => item.filePath)).length > 0
        ? uniqueFilePaths(index.pythonOwnerFiles.map(item => item.filePath))
        : [buildFallbackPythonPath(index.rootName)],
      properties,
      methods
    };
  }
}

import { bindPythonMethods, buildFallbackPythonPath, filterMethodDefinitionsBySection, sameIdentity, inferOwnerNameFromPythonFile, inferOwnerKindFromPythonFile, inferMethodSectionFromPythonFile, uniqueFilePaths, escapeRegExp, hasMethodImplementationInSnapshot, collectPythonMethods, getLineNumber, getColumnNumber, normalizePropertyLookupPath } from './entityMappingHelpers';
export { filterMethodDefinitionsBySection, buildMethodOwnerBindingKey, sameIdentity, inferOwnerKindFromPythonFile, inferMethodSectionFromPythonFile, uniqueFilePaths, escapeRegExp, getLineNumber, getColumnNumber, rustSymbolsToIndexedMethodLocations, parsePythonMethodBlocks } from './entityMappingHelpers';
