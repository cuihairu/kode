/**
 * Workspace auto-discovery (batch 125; design constraint: keep config items minimal)
 *
 * Resolution layers: conventional paths (engine/official asset layout, zero-config first choice) → bounded deep scan
 * (fallback when conventions miss; depth- and visit-limited, results cached per workspace) → on multiple candidates the activation phase
 * asks once and remembers (workspaceState); later synchronous reads stay silent.
 * The synchronous read path only accepts a "unique hit": the remembered choice wins; with no memory and multiple candidates, prefer missing over guessing,
 * never silently rewriting the def root. Explicit config always beats discovery; submodule paths inferable from
 * existing files (def root → interfaces/components/user_type subdirs) stay out of config.
 */

import * as fs from 'fs';
import * as path from 'path';
// single source of truth for path template rendering (same origin as the manual input chain definitionWorkspace.resolveWorkspacePath)
import { renderPathTemplate } from './backend/workspacePath';
import { getKodeCoreShadowGate } from './backend/kodeCoreShadowFaces';

/** conventional paths (same candidates as getDefinitionWorkspaceLayout; the deep scan is only a fallback) */
export const DISCOVERY_CONVENTIONS = {
  entityDefs: [
    'entity_defs',
    'scripts/entity_defs',
    'assets/scripts/entity_defs',
    'server_assets/scripts/entity_defs'
  ],
  entitiesXml: [
    'entities.xml',
    'scripts/entities.xml',
    'assets/scripts/entities.xml',
    'server_assets/scripts/entities.xml'
  ],
  typesXml: [
    'types.xml',
    'entity_defs/types.xml',
    'scripts/entity_defs/types.xml',
    'assets/scripts/entity_defs/types.xml',
    'server_assets/scripts/entity_defs/types.xml',
    'scripts/types.xml',
    'assets/scripts/types.xml'
  ],
  // engine source root anchor: this repo's fork is kbe/src/lib, upstream is kbe/src/common
  kbeSourceAnchors: [
    'kbe/src/lib/entitydef/entitydef.cpp',
    'kbe/src/lib/db_mysql/entity_table_mysql.cpp',
    'kbe/src/common/entitydef/entitydef.cpp'
  ],
  // server asset root (kbengine.assetsRoot) convention: '' means the workspace root itself. Hit validation
  // is not directory existence but the engine load probe <candidate>/res/server/kbengine.xml being present
  configRoots: ['', 'assets', 'server_assets']
} as const;

/**
 * Asset root acceptance predicate: the engine starts with that directory as cwd and reads
 * component config from <root>/res/server/kbengine.xml; a missing probe file = it cannot start. Discovery, reporting and serverManager share this convention.
 * Book PR-002 (3) (interactive path Top3 probe chain): existsSync results are memoized per directory --
 * the interactive path (scan-root discovery/layout parsing) re-probes the convention chain on every call; per-call stat on huge repos
 * is pure duplication; invalidation sits at the same level as scanCache (resetDiscoveryState/resetDiscoveryMemo).
 */
const engineProbeMemo = new Map<string, CacheEntry<boolean>>();

export function hasEngineConfigProbe(configPath: string): boolean {
  const cached = engineProbeMemo.get(configPath);
  if (cached && isFresh(cached)) {
    return cached.value;
  }
  const result = fs.existsSync(path.join(configPath, 'res', 'server', 'kbengine.xml'));
  engineProbeMemo.set(configPath, { value: result, at: Date.now() });
  return result;
}

/**
 * Asset root convention candidates (batch 129 adds a dynamic segment): beyond the static list ('', assets, server_assets),
 * any top-level workspace directory named *_assets (e.g. flyff_assets) also enters the convention chain -- such naming is
 * an industry habit for asset directories and should not lean only on the deep-scan fallback. Hits are still validated by the res/server/kbengine.xml
 * probe: the directory name is only admission, not the verdict (engine comments kbemain.h:133-137 also show
 * defaults live in the engine res tree and the user copy in the asset tree, one in each tree).
 * The dynamic segment reads one level only (a single readdir); deeper and irregular layouts still go to the deep scan.
 */
export function conventionalConfigRoots(workspaceRoot: string): string[] {
  // Book PR-002 (3) (interactive path Top3 convention readdir): top-level directory enumeration is memoized per root,
  // invalidated at the same level as scanCache; hit validation is still the probe predicate, the directory name is only admission.
  const cached = conventionalRootsMemo.get(workspaceRoot);
  if (cached && isFresh(cached)) {
    return cached.value;
  }
  const statics = DISCOVERY_CONVENTIONS.configRoots.map(relative =>
    path.join(workspaceRoot, relative)
  );
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(workspaceRoot, { withFileTypes: true });
  } catch {
    return statics;
  }
  const dynamics = entries
    .filter(entry => entry.isDirectory() && entry.name.endsWith('_assets'))
    .map(entry => path.join(workspaceRoot, entry.name));
  const merged = [...new Set([...statics, ...dynamics])];
  conventionalRootsMemo.set(workspaceRoot, { value: merged, at: Date.now() });
  return merged;
}

const SKIP_DIRECTORY_NAMES = new Set(['node_modules', '.git', '.vscode', 'out', 'dist']);

/** default caps of the bounded deep scan (shown as-is in the diagnostic report; hitting a cap is flagged as truncated) */
export const DEFAULT_SCAN_DEPTH = 7;
export const DEFAULT_SCAN_MAX_VISITED = 20000;

export interface DiscoveredCandidateSet {
  entityDefs: string[];
  entitiesXml: string[];
  typesXml: string[];
  kbeSourceRoots: string[];
  /** two engine message table file names (user copy messages_fixed.xml / default messages_fixed_defaults.xml) */
  messagesXml: string[];
  /** asset roots hit by the deep scan (the directory family holding the res/server/kbengine.xml probe) */
  configRoots: string[];
  /** entries actually visited by this scan (capped by maxVisited) */
  scanVisited: number;
  /** true = truncated at the maxVisited/maxDepth cap; the hit set may be incomplete */
  scanTruncated: boolean;
}

export interface ScanOptions {
  /** directory depth cap (default 7) */
  maxDepth?: number;
  /** total cap on visited entries to keep huge repos from being scanned through (default 20000) */
  maxVisited?: number;
}

/** one bounded walk collects all anchors at once; node_modules/.git and the like are pruned outright */
export function scanWorkspaceAnchors(
  workspaceRoot: string,
  options: ScanOptions = {}
): DiscoveredCandidateSet {
  const maxDepth = options.maxDepth ?? DEFAULT_SCAN_DEPTH;
  const maxVisited = options.maxVisited ?? DEFAULT_SCAN_MAX_VISITED;
  const found: DiscoveredCandidateSet = {
    entityDefs: [],
    entitiesXml: [],
    typesXml: [],
    kbeSourceRoots: [],
    messagesXml: [],
    configRoots: [],
    scanVisited: 0,
    scanTruncated: false
  };
  let visited = 0;
  let truncated = false;

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth || visited >= maxVisited) {
      // truncated at a cap: the hit set may be incomplete; the report flags it as-is and does not treat it as zero hits
      truncated = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= maxVisited) {
        truncated = true;
        return;
      }
      visited += 1;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORY_NAMES.has(entry.name) && !entry.name.startsWith('.')) {
          if (entry.name === 'entity_defs') {
            found.entityDefs.push(fullPath);
          }
          walk(fullPath, depth + 1);
        }
        continue;
      }
      if (entry.isFile()) {
        if (entry.name === 'entities.xml') {
          found.entitiesXml.push(fullPath);
        } else if (entry.name === 'types.xml') {
          found.typesXml.push(fullPath);
        } else if (entry.name === 'messages_fixed.xml' || entry.name === 'messages_fixed_defaults.xml') {
          found.messagesXml.push(fullPath);
        } else if (entry.name === 'entitydef.cpp' || entry.name === 'entity_table_mysql.cpp') {
          const kbeRoot = findKbeRootAnchor(fullPath);
          if (kbeRoot && found.kbeSourceRoots.indexOf(kbeRoot) === -1) {
            found.kbeSourceRoots.push(kbeRoot);
          }
        } else if (
          // asset root probe shape: kbengine.xml sits exactly under <root>/res/server/; the asset root
          // is the directory two levels up (deeply nested layouts outside the convention chain fall back here, e.g. demo/res/server)
          entry.name === 'kbengine.xml'
          && path.basename(dir) === 'server'
          && path.basename(path.dirname(dir)) === 'res'
        ) {
          // each root has only one kbengine.xml under its res/server; the same root is never pushed twice
          found.configRoots.push(path.dirname(path.dirname(dir)));
        }
      }
    }
  };

  walk(workspaceRoot, 0);
  found.scanVisited = visited;
  found.scanTruncated = truncated;
  return found;
}

/** walk up from the anchor file to find an ancestor directory named kbe (engine source root) */
function findKbeRootAnchor(filePath: string): string | null {
  let dir = path.dirname(filePath);
  for (;;) {
    if (path.basename(dir) === 'kbe') {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

// ---- in-session cache and multi-candidate memory ----

// KR-AUD-34: cache entries carry a freshness window -- when a first scan runs before entity_defs is created (or the convention probe
// fails transiently), empty/failed results used to be cached forever, leaving new directories undiscoverable and transient failures
// un-retryable. After expiry (default 30s) a rescan runs; repeated queries inside the window still hit the cache (the interactive path keeps
// its no-repeated-readdir/stat convention). Tests can inject a short window.
const DISCOVERY_CACHE_TTL_MS = 30_000;
let discoveryCacheTtlMs = DISCOVERY_CACHE_TTL_MS;

/** test-injected cache freshness window (ms) */
export function setDiscoveryCacheTtlForTests(ms: number): void {
  discoveryCacheTtlMs = ms;
}

interface CacheEntry<T> {
  value: T;
  at: number;
}

const isFresh = (entry: CacheEntry<unknown>): boolean =>
  Date.now() - entry.at < discoveryCacheTtlMs;

const scanCache = new Map<string, CacheEntry<DiscoveredCandidateSet>>();
let discoveryGeneration = 0;
// Book PR-002 (3) (interactive path Top3 memo): per-directory caching of the convention root enumeration and the engine probe,
// invalidated at the same level as scanCache -- repeated readdir/stat per query on the interactive path is pure duplication.
const conventionalRootsMemo = new Map<string, CacheEntry<string[]>>();

export type DiscoveryKey = 'entityDefs' | 'entitiesXml' | 'typesXml' | 'configRoot';

const rememberedChoices = new Map<string, Partial<Record<DiscoveryKey, string>>>();

/** at activation, pour the choices persisted in workspaceState into session memory (whole-group overwrite) */
export function applyDiscoveryChoices(
  workspaceRoot: string,
  choices: Partial<Record<DiscoveryKey, string>> | undefined
): void {
  if (choices) {
    discoveryGeneration += 1;
    rememberedChoices.set(workspaceRoot, choices);
    scanCache.delete(workspaceRoot);
  }
}

export function setDiscoveryChoice(workspaceRoot: string, key: DiscoveryKey, value: string): void {
  discoveryGeneration += 1;
  const current = rememberedChoices.get(workspaceRoot) ?? {};
  rememberedChoices.set(workspaceRoot, { ...current, [key]: value });
  scanCache.delete(workspaceRoot);
}

export function getDiscoveryChoice(workspaceRoot: string, key: DiscoveryKey): string | null {
  const choices = rememberedChoices.get(workspaceRoot);
  const value = choices?.[key];
  return value && fs.existsSync(value) ? value : null;
}

export function resetDiscoveryState(): void {
  discoveryGeneration += 1;
  scanCache.clear();
  resetDiscoveryMemo();
  rememberedChoices.clear();
}

/** Book PR-002 (3): Top3 memo (convention root enumeration + engine probe) invalidated at the same level as scanCache */
export function resetDiscoveryMemo(): void {
  conventionalRootsMemo.clear();
  engineProbeMemo.clear();
}

/**
 * Book PR-002 (3) (interactive path Top3 cold walk): activation (gated KBEngine
 * workspaces) pre-warms the deep scan cache -- the first interactive query (hover/definition layout parsing) no longer pays the
 * 20000-entry bounded walk on the request path (measured 40.5ms/run on a huge repo); the result is fully
 * same-origin with the cold trigger (scanCache); only the timing moves, not the semantics.
 */
export function preheatDiscoveryScan(workspaceRoot: string): void {
  cachedScan(workspaceRoot);
}

/**
 * RUST-001: pre-warm entry on the activation chain (async). The bounded Rust scanner takes priority; when Rust is unavailable
 * the full-repo walk is **not done in the activation synchronous segment** -- setImmediate yields one macrotask first, then the
 * existing same-origin scanCache fallback runs; the activation synchronous segment pays no 20000-entry bounded walk (measured
 * 40.5ms/run on a huge repo).
 *
 * Honest boundary: that fallback is itself still a bounded synchronous walk (depth ≤7 × entries ≤20000, the same
 * convention as the interactive cold trigger); this entry only guarantees it does not execute in the activation synchronous segment; a truly
 * async per-directory fs.promises.readdir walk belongs to a later batch; this batch does not claim that fallback segment is non-blocking.
 */
export async function preheatDiscoveryScanActivation(workspaceRoot: string): Promise<void> {
  const cached = scanCache.get(workspaceRoot);
  if (cached && isFresh(cached)) {
    return;
  }
  await preheatDiscoveryScanInRust(workspaceRoot);
  if (isFresh(scanCache.get(workspaceRoot) ?? { value: undefined, at: 0 })) {
    return;
  }
  const generation = discoveryGeneration;
  await new Promise<void>(resolve => setImmediate(resolve));
  if (generation !== discoveryGeneration) {
    return;
  }
  const warmed = scanCache.get(workspaceRoot);
  if (warmed && isFresh(warmed)) {
    return;
  }
  cachedScan(workspaceRoot);
}

function cachedScan(workspaceRoot: string, options?: ScanOptions): DiscoveredCandidateSet {
  const cached = scanCache.get(workspaceRoot);
  if (cached && isFresh(cached)) {
    return cached.value;
  }
  const result = scanWorkspaceAnchors(workspaceRoot, options);
  scanCache.set(workspaceRoot, { value: result, at: Date.now() });
  return result;
}

/** Prefer the bounded Rust scanner for the async discovery command. A newer
 * cache/reset wins over a late RPC result; errors retain the existing TS path. */
export async function preheatDiscoveryScanInRust(workspaceRoot: string): Promise<void> {
  const cached = scanCache.get(workspaceRoot);
  if (cached && isFresh(cached)) { return; }
  const gate = getKodeCoreShadowGate();
  if (!gate) { return; }
  const generation = discoveryGeneration;
  try {
    const result = await gate.runInRust<unknown>('$/kode/workspace/scanAnchors', { root: workspaceRoot }, { timeoutMs: 5000 });
    if (!result.ok || generation !== discoveryGeneration || !isCandidateSet(result.result)) { return; }
    const current = scanCache.get(workspaceRoot);
    if (!current || !isFresh(current)) {
      scanCache.set(workspaceRoot, { value: result.result, at: Date.now() });
    }
  } catch {
    // Rust unavailable: collectDiscoveryCandidates uses the established TS scanner.
  }
}

function isCandidateSet(value: unknown): value is DiscoveredCandidateSet {
  if (typeof value !== 'object' || value === null) { return false; }
  const record = value as Record<string, unknown>;
  return ['entityDefs', 'entitiesXml', 'typesXml', 'kbeSourceRoots', 'messagesXml', 'configRoots']
    .every(key => Array.isArray(record[key]) && (record[key] as unknown[]).every(item => typeof item === 'string')) &&
    Number.isSafeInteger(record.scanVisited) && (record.scanVisited as number) >= 0 &&
    (record.scanVisited as number) <= DEFAULT_SCAN_MAX_VISITED && typeof record.scanTruncated === 'boolean';
}

function firstExisting(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Only a unique hit counts: several candidates mean no guessing. A guess would rewrite the whole def root, and the accompanying
 * interfacesRoot/componentsRoot/userTypeRoots would all switch roots with it, breaking the existing degradation chain;
 * multiple candidates go to the one-time activation quick pick whose choice is remembered and replayed via getDiscoveryChoice.
 */
function firstSingle(candidates: string[]): string | null {
  return candidates.length === 1 ? candidates[0] : null;
}

/** entity defs directory for the deep-scan fallback: the remembered choice wins, otherwise only a unique hit */
export function resolveDiscoveredEntityDefsRoot(workspaceRoot: string): string | null {
  const remembered = getDiscoveryChoice(workspaceRoot, 'entityDefs');
  if (remembered) {
    return remembered;
  }
  return firstSingle(cachedScan(workspaceRoot).entityDefs);
}

/** entities.xml for the deep-scan fallback: the remembered choice wins, otherwise only a unique hit */
export function resolveDiscoveredEntitiesXmlPath(workspaceRoot: string): string | null {
  const remembered = getDiscoveryChoice(workspaceRoot, 'entitiesXml');
  if (remembered) {
    return remembered;
  }
  return firstSingle(cachedScan(workspaceRoot).entitiesXml);
}

/** types.xml for the deep-scan fallback: the remembered choice wins, otherwise only a unique hit */
export function resolveDiscoveredTypesXmlPath(workspaceRoot: string): string | null {
  const remembered = getDiscoveryChoice(workspaceRoot, 'typesXml');
  if (remembered) {
    return remembered;
  }
  return firstSingle(cachedScan(workspaceRoot).typesXml);
}

/**
 * Server asset root discovery (fallback when kbengine.assetsRoot fails the probe): the convention chain takes
 * the first probe hit in order (workspace root/assets/server_assets); when conventions all miss and the deep scan
 * yields multiple candidates, the remembered choice (obtained from the activation prompt) is used; a unique deep-scan hit is adopted directly -- the same convention as
 * the def root family: conventions first, prefer missing over guessing.
 */
export function resolveDiscoveredConfigRoot(workspaceRoot: string): string | null {
  const conventional = firstExisting(
    conventionalConfigRoots(workspaceRoot).filter(hasEngineConfigProbe)
  );
  if (conventional) {
    return conventional;
  }
  const remembered = getDiscoveryChoice(workspaceRoot, 'configRoot');
  if (remembered && hasEngineConfigProbe(remembered)) {
    return remembered;
  }
  return firstSingle(cachedScan(workspaceRoot).configRoots);
}

/**
 * Engine source root: direct convention anchor lookup → remembered choice → deep scan. Shared by the binPath fallback
 * (serverManager/serverConfigMerge) and messages_fixed.xml locating.
 */
export function resolveKbeSourceRoot(workspaceRoot: string): string | null {
  const conventional = firstExisting(
    DISCOVERY_CONVENTIONS.kbeSourceAnchors.map(anchor => path.join(workspaceRoot, anchor))
  );
  if (conventional) {
    return findKbeRootAnchor(conventional);
  }
  const scan = cachedScan(workspaceRoot);
  return scan.kbeSourceRoots[0] ?? null;
}

/**
 * Engine message table locating (batch 129: two names, four levels, aligned with the engine load order kbemain.h:71-74:
 * defaults load first to lay the base, the user copy loads later and overrides, so the user copy is the effective table):
 * (1) workspace user copy messages_fixed.xml (2) engine source root user copy
 * (3) workspace messages_fixed_defaults.xml (4) engine source root defaults.
 * The user copy and defaults each live in their own tree; the four levels are taken independently, same-directory not required.
 * A workspace hit takes the first in deep-scan order -- multiple message tables are pathological; the report's scanHits show everything,
 * this field is pure diagnostics and never flows downstream; the def root's prefer-missing-over-guessing does not apply. All miss → null (the norm for pure asset
 * workspaces; the report downgrades it to informational, not a problem).
 * resolveEngineMessagesXmlFrom is split out (scan results injected): levels (2)(4) are reachable only when scan truncation/
 * extra depth misses the engine res (the engine source root is always inside the workspace and visible to the scan); tests reproduce it via
 * injection; the report side is same-origin with buildDiscoveryReport's scanOverride.
 */
export function resolveEngineMessagesXmlFrom(
  scan: DiscoveredCandidateSet,
  kbeRoot: string | null
): string | null {
  const scanHit = (fileName: string): string | null =>
    scan.messagesXml.find(found => path.basename(found) === fileName) ?? null;
  const userCopy = scanHit('messages_fixed.xml');
  if (userCopy) {
    return userCopy;
  }

  const sourceUserCopy = kbeRoot ? path.join(kbeRoot, 'res', 'server', 'messages_fixed.xml') : null;
  if (sourceUserCopy && fs.existsSync(sourceUserCopy)) {
    return sourceUserCopy;
  }

  const defaultsCopy = scanHit('messages_fixed_defaults.xml');
  if (defaultsCopy) {
    return defaultsCopy;
  }
  const sourceDefaults = kbeRoot
    ? path.join(kbeRoot, 'res', 'server', 'messages_fixed_defaults.xml')
    : null;
  if (sourceDefaults && fs.existsSync(sourceDefaults)) {
    return sourceDefaults;
  }
  return null;
}

export function resolveEngineMessagesXmlPath(workspaceRoot: string): string | null {
  return resolveEngineMessagesXmlFrom(cachedScan(workspaceRoot), resolveKbeSourceRoot(workspaceRoot));
}

export interface DiscoveryCandidateReport {
  /** full candidate set per anchor kind (convention hits + deep-scan hits, deduped) */
  candidates: Record<DiscoveryKey, string[]>;
  /** anchors with more than one candidate (activation prompts once based on this) */
  ambiguous: DiscoveryKey[];
}

/** activation inventory: the data source for the multi-candidate prompt. Convention hits and scan hits merged and deduped */
export function collectDiscoveryCandidates(workspaceRoot: string): DiscoveryCandidateReport {
  const scan = cachedScan(workspaceRoot);
  const exists = (relativePath: string): boolean => fs.existsSync(path.join(workspaceRoot, relativePath));

  const candidates: Record<DiscoveryKey, string[]> = {
    entityDefs: [
      ...DISCOVERY_CONVENTIONS.entityDefs.filter(exists).map(p => path.join(workspaceRoot, p)),
      ...scan.entityDefs
    ],
    entitiesXml: [
      ...DISCOVERY_CONVENTIONS.entitiesXml.filter(exists).map(p => path.join(workspaceRoot, p)),
      ...scan.entitiesXml
    ],
    typesXml: [
      ...DISCOVERY_CONVENTIONS.typesXml.filter(exists).map(p => path.join(workspaceRoot, p)),
      ...scan.typesXml
    ],
    // asset root candidates: probe-validated (not directory existence); convention hits and deep-scan hits merged
    configRoot: [
      ...conventionalConfigRoots(workspaceRoot).filter(hasEngineConfigProbe),
      ...scan.configRoots
    ]
  };
  const deduped = (key: DiscoveryKey): string[] => [...new Set(candidates[key])];

  const entityDefs = deduped('entityDefs');
  const entitiesXml = deduped('entitiesXml');
  const typesXml = deduped('typesXml');
  const configRoot = deduped('configRoot');
  const ambiguous: DiscoveryKey[] = [];
  if (entityDefs.length > 1) {
    ambiguous.push('entityDefs');
  }
  if (entitiesXml.length > 1) {
    ambiguous.push('entitiesXml');
  }
  if (typesXml.length > 1) {
    ambiguous.push('typesXml');
  }
  if (configRoot.length > 1) {
    ambiguous.push('configRoot');
  }
  return {
    candidates: { entityDefs, entitiesXml, typesXml, configRoot },
    ambiguous
  };
}

/** activation prompt dependencies (injected for tests; extension.ts wires them with vscode.window/workspaceState) */
export interface DiscoveryPromptDeps {
  // PromiseLike rather than Promise: vscode.window.showQuickPick returns Thenable
  showQuickPick(items: string[], title: string): PromiseLike<string | undefined>;
  recall(workspaceRoot: string): Partial<Record<DiscoveryKey, string>> | undefined;
  remember(workspaceRoot: string, choices: Partial<Record<DiscoveryKey, string>>): void;
}

const KEY_LABELS: Record<DiscoveryKey, string> = {
  entityDefs: '实体定义目录(entity_defs)',
  entitiesXml: 'entities.xml',
  typesXml: 'types.xml',
  configRoot: '服务器资产根(kbengine.assetsRoot)'
};

/**
 * Activation discovery flow: with multiple candidates and no remembered choice, each anchor kind pops one quick pick;
 * the choice is remembered (later sessions replay it via workspaceState, never asked again); no ambiguity, no disturbance.
 */
export async function runWorkspaceDiscovery(deps: DiscoveryPromptDeps, workspaceRoot: string): Promise<void> {
  applyDiscoveryChoices(workspaceRoot, deps.recall(workspaceRoot));
  await preheatDiscoveryScanInRust(workspaceRoot);
  const report = collectDiscoveryCandidates(workspaceRoot);

  for (const key of report.ambiguous) {
    const choices = rememberedChoices.get(workspaceRoot) ?? {};
    // element access on a union key does not narrow; land it in a const before judging
    const remembered = choices[key];
    if (remembered && fs.existsSync(remembered)) {
      continue;
    }
    const picked = await deps.showQuickPick(
      report.candidates[key],
      `检测到多个${KEY_LABELS[key]},选择本工作区使用的一项(仅询问一次)`
    );
    if (picked) {
      deps.remember(workspaceRoot, { ...choices, [key]: picked });
      applyDiscoveryChoices(workspaceRoot, { ...choices, [key]: picked });
    }
  }
}

// ---- discovery and locating diagnostics (batch 127: failures no longer silent) ----
//
// Background: when the synchronous read path "prefers missing over guessing", layout falls the def root back to the first candidate -- a possibly
// nonexistent path -- and downstream interfaces/components/types/entities all fail with it,
// with no visible signal anywhere. This layer lays out each locating's inputs and conclusions as they are, for output channels
// and commands to present on demand; the report can be copied whole back to maintainers without pasting the workspace file tree.

/** informational = unresolved but normal for the workspace shape (e.g. a pure asset repo has no engine message table); not counted as a problem */
export type DiscoveryFieldStatus = 'ok' | 'ambiguous' | 'missing' | 'informational';

export type DiscoveryValueSource =
  | 'explicit-config'
  | 'remembered-choice'
  | 'convention'
  | 'deep-scan'
  | 'derived'
  | 'fallback'
  | 'none';

/** fixed labels for report fields (a literal union lets remediationFor switch exhaustively; a new label left unhandled is a compile error) */
export type DiscoveryFieldLabel =
  | '实体定义目录 entity_defs'
  | 'entities.xml'
  | 'types.xml'
  | '接口目录 interfaces'
  | '组件目录 components'
  | '引擎消息表 messages_fixed.xml'
  | '引擎安装根 kbengine.engineRoot'
  | '资产根 kbengine.assetsRoot'
  | '引擎二进制 kbengine.binPath';

export interface DiscoveryFieldReport {
  label: DiscoveryFieldLabel;
  status: DiscoveryFieldStatus;
  /** the value finally used (null = not resolved) */
  resolved: string | null;
  /** where the final value came from (none when unresolved) */
  source: DiscoveryValueSource;
  /** explicit config raw value (null = not set) */
  explicitConfig: string | null;
  /** whether the explicit config points to a file/directory that really exists */
  explicitConfigExists: boolean | null;
  /** full convention chain (workspace-relative joined into absolute paths) */
  conventions: string[];
  /** the entries of the convention chain that actually exist */
  conventionHits: string[];
  /** full set of deep-scan hits */
  scanHits: string[];
  /** in-session/persisted multi-candidate choice */
  remembered: string | null;
}

export interface DiscoveryIssue {
  label: string;
  message: string;
  remediation: string;
}

export interface DiscoveryReport {
  workspaceRoot: string;
  generatedAt: string;
  scanVisited: number;
  scanTruncated: boolean;
  scanMaxDepth: number;
  scanMaxVisited: number;
  fields: DiscoveryFieldReport[];
  issues: DiscoveryIssue[];
}

/** resolution results needed by diagnostics (assembly layer takes them from layout and settings; the pure logic layer never touches vscode) */
export interface DiscoveryLayoutFacts {
  /** layout.entityDefsRoot: always a non-empty string, but may point to a nonexistent path */
  entityDefsRoot: string;
  entityScriptsRoot: string | null;
  interfacesRoot: string | null;
  componentsRoot: string | null;
  entitiesXmlPath: string | null;
  typesXmlPath: string | null;
  /** kbengine.assetsRoot raw value (asset root, may be an empty string; only ${workspaceFolder} expansion) */
  configPath: string;
  /** engine install root raw value (kbengine.engineRoot, the kbe directory itself; may be an empty string) */
  engineRootSetting: string;
  /** effective engine install root (explicit setting or the kbe source root auto-detect fallback) */
  engineRoot: string;
  /** effective asset root (assembly layer via the manager convention: raw value probe hit first, otherwise discovery fallback) */
  configPathEffective: string;
  /** kbengine.binPath raw value (may contain ${env:...} placeholders, may be an empty string) */
  binPathSetting: string;
  /** effective binPath (resolved by the assembly layer via the manager, including the kbe source root auto-detect fallback) */
  binPath: string;
  // the entityDefsPath/entitiesXmlPath explicit config rows were deleted (2026-11-23 user order: the directory is fixed
  // with no separate config item, layout computed from assetsRoot); types.xml never had a config item.
  // the three faces' explicit slots always pass an empty string (the report no longer has an "explicit config" column for these rows).
}

const SOURCE_LABELS: Record<DiscoveryValueSource, string> = {
  'explicit-config': '显式配置',
  'remembered-choice': '记忆选择',
  convention: '约定链',
  'deep-scan': '深扫描',
  derived: '推导(interfaces/components 由 def 根,binPath/messages 由引擎源码根)',
  fallback: '回落候选首项(不存在)',
  none: '未解析'
};

/** note for informational fields (the report explains why they are not counted as problems, batch 129) */
const INFORMATIONAL_NOTES: Partial<Record<DiscoveryFieldLabel, string>> = {
  '引擎消息表 messages_fixed.xml':
    '纯资产工作区常态:引擎运行自带的 messages_fixed_defaults.xml,消息表不是必选项'
};

function existsValue(value: string | null | undefined): boolean {
  return value !== null && value !== undefined && fs.existsSync(value);
}

/** whether explicit config takes effect: only when non-empty and not equal to any convention chain entry can it be the configured value itself */
function labelAnchorSource(
  resolved: string,
  explicit: string | null,
  conventions: string[],
  remembered: string | null,
  scanHits: string[]
): DiscoveryValueSource {
  if (explicit && resolved === explicit) {
    return 'explicit-config';
  }
  if (remembered && resolved === remembered) {
    return 'remembered-choice';
  }
  if (conventions.indexOf(resolved) !== -1) {
    return 'convention';
  }
  if (scanHits.indexOf(resolved) !== -1) {
    return 'deep-scan';
  }
  return existsValue(resolved) ? 'derived' : 'fallback';
}

function anchorField(
  label: DiscoveryFieldLabel,
  key: DiscoveryKey,
  workspaceRoot: string,
  conventions: readonly string[],
  scanHits: string[],
  explicit: string,
  resolved: string | null
): DiscoveryFieldReport {
  const rememberable = rememberedChoices.get(workspaceRoot)?.[key] ?? null;
  const remembered = rememberable && fs.existsSync(rememberable) ? rememberable : null;
  const absoluteConventions = conventions.map(relative => path.join(workspaceRoot, relative));
  const conventionHits = absoluteConventions.filter(p => fs.existsSync(p));
  // the ambiguity convention counts only candidates that really exist (the full convention chain is display-only; zero hits ≠ multiple candidates)
  const existingCandidates = uniqueList(conventionHits.concat(scanHits));
  // ok = resolved and really exists; ambiguous = unresolved but more than one existing candidate; missing = everything else
  // (including falling back to a nonexistent path -- the batch 127 point: this case used to be completely silent)
  const status: DiscoveryFieldStatus =
    existsValue(resolved)
      ? 'ok'
      : resolved === null && existingCandidates.length > 1
        ? 'ambiguous'
        : 'missing';
  // config may be a relative path or a ${workspaceFolder} placeholder; rebase it before comparing with the finally used value
  const explicitResolved = explicit ? resolveAgainstWorkspace(workspaceRoot, explicit) : null;

  return {
    label,
    status,
    resolved,
    source: resolved
      ? labelAnchorSource(resolved, explicitResolved, absoluteConventions, remembered, scanHits)
      : 'none',
    explicitConfig: explicit || null,
    explicitConfigExists: explicitResolved ? fs.existsSync(explicitResolved) : null,
    conventions: absoluteConventions,
    conventionHits,
    scanHits,
    remembered
  };
}

function uniqueList(values: string[]): string[] {
  return [...new Set(values)];
}

/** assemble one full diagnostic: three def root family anchors + derived directories + asset root/engine-side paths */
export function buildDiscoveryReport(
  workspaceRoot: string,
  facts: DiscoveryLayoutFacts,
  scanOverride?: DiscoveredCandidateSet,
  generatedAt: string = new Date().toISOString()
): DiscoveryReport {
  // scanOverride: the assembly layer does not pass it (the real cached deep scan runs); tests use it to inject truncation and other
  // scan shapes that a normal workspace cannot reproduce
  const scan = scanOverride ?? cachedScan(workspaceRoot);
  const fields: DiscoveryFieldReport[] = [];

  fields.push(
    anchorField(
      '实体定义目录 entity_defs',
      'entityDefs',
      workspaceRoot,
      DISCOVERY_CONVENTIONS.entityDefs,
      scan.entityDefs,
      '',
      facts.entityDefsRoot || null
    )
  );
  fields.push(
    anchorField(
      'entities.xml',
      'entitiesXml',
      workspaceRoot,
      DISCOVERY_CONVENTIONS.entitiesXml,
      scan.entitiesXml,
      '',
      facts.entitiesXmlPath
    )
  );
  fields.push(
    anchorField(
      'types.xml',
      'typesXml',
      workspaceRoot,
      DISCOVERY_CONVENTIONS.typesXml,
      scan.typesXml,
      '',
      facts.typesXmlPath
    )
  );

  const derivedField = (label: DiscoveryFieldLabel, resolved: string | null): DiscoveryFieldReport => ({
    label,
    status: existsValue(resolved) ? 'ok' : 'missing',
    resolved,
    source: existsValue(resolved) ? 'derived' : 'none',
    explicitConfig: null,
    explicitConfigExists: null,
    conventions: [],
    conventionHits: [],
    scanHits: [],
    remembered: null
  });

  fields.push(derivedField('接口目录 interfaces', facts.interfacesRoot));
  fields.push(derivedField('组件目录 components', facts.componentsRoot));

  const kbeSourceRoot = resolveKbeSourceRoot(workspaceRoot);

  // Engine install root: explicit config (kbengine.engineRoot) first, otherwise the kbe source root detection fallback.
  // This value is the engine root proper in kbengine.xml (the same-origin basis of COMPONENT_*_ROOT).
  const engineRootExplicit = facts.engineRootSetting
    ? resolveAgainstWorkspace(workspaceRoot, facts.engineRootSetting)
    : '';
  const engineRootEffective = facts.engineRoot || engineRootExplicit || kbeSourceRoot || '';
  fields.push({
    label: '引擎安装根 kbengine.engineRoot',
    status: existsValue(engineRootEffective) ? 'ok' : 'missing',
    resolved: engineRootEffective || null,
    source: !engineRootEffective
      ? 'none'
      : engineRootExplicit && engineRootEffective === engineRootExplicit
        ? 'explicit-config'
        : 'derived',
    explicitConfig: facts.engineRootSetting || null,
    explicitConfigExists: engineRootExplicit ? fs.existsSync(engineRootExplicit) : null,
    conventions: [],
    conventionHits: [],
    scanHits: scan.kbeSourceRoots,
    remembered: null
  });

  const engineMessages = resolveEngineMessagesXmlFrom(scan, kbeSourceRoot);
  const messagesOk = existsValue(engineMessages);
  // Status convention (batch 129): resolved ok; no source root and no message table in the workspace = the pure-asset norm,
  // informational not counted as a problem; source root found but both message tables absent = incomplete engine repo, missing
  fields.push({
    label: '引擎消息表 messages_fixed.xml',
    status: messagesOk ? 'ok' : kbeSourceRoot ? 'missing' : 'informational',
    resolved: engineMessages,
    source: messagesOk ? (kbeSourceRoot ? 'derived' : 'deep-scan') : 'none',
    explicitConfig: null,
    explicitConfigExists: null,
    conventions: [],
    conventionHits: [],
    scanHits: scan.messagesXml,
    remembered: null
  });

  // Asset root: the effective value (raw value probe hit first, otherwise discovery fallback) validated by the engine load convention
  // -- the directory exists and res/server/kbengine.xml is present (the server starts with that directory as cwd,
  // without this file the engine cannot start). The source is labeled by which chain the effective value lands on (batch 128 adds the discovery chain)
  const configPathEffective = facts.configPathEffective
    ? resolveAgainstWorkspace(workspaceRoot, facts.configPathEffective)
    : '';
  const configProbe = configPathEffective
    ? path.join(configPathEffective, 'res', 'server', 'kbengine.xml')
    : null;
  const configProbeOk = existsValue(configProbe);
  const configConventionRoots = conventionalConfigRoots(workspaceRoot);
  const configConventionProbes = configConventionRoots.map(root =>
    path.join(root, 'res', 'server', 'kbengine.xml')
  );
  const configConventionHitProbes = configConventionProbes.filter(probe => fs.existsSync(probe));
  const rememberableConfigRoot = rememberedChoices.get(workspaceRoot)?.['configRoot'] ?? null;
  const configRemembered = rememberableConfigRoot && fs.existsSync(rememberableConfigRoot)
    ? rememberableConfigRoot
    : null;
  const configExplicitResolved = facts.configPath
    ? resolveAgainstWorkspace(workspaceRoot, facts.configPath)
    : null;
  const configSource: DiscoveryValueSource = !configPathEffective
    ? 'none'
    : configExplicitResolved && configPathEffective === configExplicitResolved
      ? 'explicit-config'
      : configRemembered && configPathEffective === configRemembered
        ? 'remembered-choice'
        : configConventionRoots.indexOf(configPathEffective) !== -1
          ? 'convention'
          : scan.configRoots.indexOf(configPathEffective) !== -1
            ? 'deep-scan'
            : 'fallback';
  fields.push({
    label: '资产根 kbengine.assetsRoot',
    status: configProbeOk ? 'ok' : 'missing',
    resolved: configPathEffective || null,
    source: configSource,
    explicitConfig: facts.configPath || null,
    // existence is only speakable with a setting (configExplicitResolved shares the setting's truth value)
    explicitConfigExists: configExplicitResolved ? fs.existsSync(configExplicitResolved) : null,
    conventions: configConventionProbes,
    conventionHits: configConventionHitProbes,
    scanHits: scan.configRoots,
    remembered: configRemembered
  });

  // binPath source: a non-empty setting is explicit config (possibly with ${env:...} expansion); empty setting but a non-empty
  // effective value = derived by kbe source root/sibling directory auto-detection
  const binPathSettingResolved = facts.binPathSetting
    ? resolveAgainstWorkspace(workspaceRoot, facts.binPathSetting)
    : '';
  fields.push({
    label: '引擎二进制 kbengine.binPath',
    status: existsValue(facts.binPath) ? 'ok' : 'missing',
    resolved: facts.binPath || null,
    source: !facts.binPath
      ? 'none'
      : facts.binPathSetting
        ? 'explicit-config'
        : 'derived',
    explicitConfig: facts.binPathSetting || null,
    explicitConfigExists: facts.binPathSetting ? fs.existsSync(binPathSettingResolved) : null,
    conventions: [],
    conventionHits: [],
    scanHits: kbeSourceRoot ? [kbeSourceRoot] : [],
    remembered: null
  });

  return {
    workspaceRoot,
    generatedAt,
    scanVisited: scan.scanVisited,
    scanTruncated: scan.scanTruncated,
    scanMaxDepth: DEFAULT_SCAN_DEPTH,
    scanMaxVisited: DEFAULT_SCAN_MAX_VISITED,
    fields,
    issues: collectDiscoveryIssues(fields, scan.scanTruncated)
  };
}

/**
 * Resolve the config raw value: first render `${workspaceFolder}` and other placeholders
 * via renderPathTemplate (single source of truth), then anchor it by the existing convention (relative → workspace root).
 *
 * Exported only for the two-chain equivalence assertions in tests/pathTemplateEquivalence.test.ts: this discovery chain and
 * the manual input chain definitionWorkspace.resolveWorkspacePath must produce identical output for identical input.
 */
export function resolveAgainstWorkspace(workspaceRoot: string, value: string): string {
  const withWorkspace = renderPathTemplate(value, workspaceRoot);
  return path.isAbsolute(withWorkspace) ? withWorkspace : path.join(workspaceRoot, withWorkspace);
}

function collectDiscoveryIssues(
  fields: DiscoveryFieldReport[],
  scanTruncated: boolean
): DiscoveryIssue[] {
  const issues: DiscoveryIssue[] = [];

  for (const field of fields) {
    if (field.status === 'ok' || field.status === 'informational') {
      continue;
    }
    issues.push({
      label: field.label,
      message:
        field.status === 'ambiguous'
          ? `${field.label}找到 ${uniqueList(field.conventionHits.concat(field.scanHits)).length} 个候选但未选定:多候选需要激活期选一次并记忆,若当时取消则不再询问,本会话静默失效`
          : `${field.label}未解析出可用路径${field.resolved ? `(当前回落值不存在: ${field.resolved})` : ''}`,
      remediation: remediationFor(field)
    });
  }

  if (scanTruncated) {
    issues.push({
      label: '深扫描',
      message: '有界深扫描触顶截断,命中集可能不全——零命中不能等同于"工作区里真的没有"',
      remediation: '把工作区收窄到 KBEngine 工程本身,或显式配置对应路径项'
    });
  }

  return issues;
}

function remediationFor(field: DiscoveryFieldReport): string {
  switch (field.label) {
    case '实体定义目录 entity_defs':
      // the entityDefsPath standalone config item was deleted (2026-11-23 user order: the directory is fixed, computed from
      // assetsRoot); the remediation face lands on the asset root and the convention chain
      return `设置 kbengine.assetsRoot 指向资产根(def 固定在其 scripts/entity_defs);或让目录名为 entity_defs 且位于约定链内(${field.conventions.join(' / ')}),多候选时下次激活会只询问一次`;
    case 'entities.xml':
      return 'entities.xml 无独立配置项:放在实体定义目录的同级/上级(资产根 scripts/ 下);缺失时先检查 assetsRoot 与实体定义目录是否解析正确';
    case 'types.xml':
      return 'types.xml 无独立配置项:放在实体定义目录之下即可被找到(约定链兜底);缺失时先检查 entity_defs 根是否解析正确';
    case '接口目录 interfaces':
    case '组件目录 components':
      return '该目录由实体定义目录推导,先修好实体定义目录';
    case '引擎安装根 kbengine.engineRoot':
      return '设置 kbengine.engineRoot 指向 kbe 引擎安装根(kbe 目录本身);或确认工作区含 kbe 源码根(kbe/src/lib 或 kbe/src/common),会自动检测推导';
    case '资产根 kbengine.assetsRoot':
      return '设置 kbengine.assetsRoot 指向 KBEngine 资产根(其下应有 res/server/kbengine.xml 与 scripts/),或把资产根放在约定位置(工作区根、assets/、server_assets/,探针均为 res/server/kbengine.xml)';
    case '引擎二进制 kbengine.binPath':
      return '设置 kbengine.binPath 指向 kbe/bin/server(引擎源码根会被自动推导)';
    case '引擎消息表 messages_fixed.xml':
      return '该字段只在找到引擎源码根(kbe/src 下 entitydef.cpp 锚点)但其 res/server 缺两份消息表时报问题;把 messages_fixed.xml 或 messages_fixed_defaults.xml 放进工作区即可被深扫描识别';
  }
}

const EMPTY_VALUES = '(无)';

/** render into diagnostic text that can be copied directly */
export function renderDiscoveryReport(report: DiscoveryReport): string {
  const lines: string[] = [];
  lines.push('Kode 发现与定位诊断');
  lines.push(`工作区: ${report.workspaceRoot}`);
  lines.push(`生成时间: ${report.generatedAt}`);
  lines.push(
    `深扫描: 访问 ${report.scanVisited} 条目, ` +
      `${report.scanTruncated ? '已截断(命中集可能不全)' : '未截断'} ` +
      `(上限 深度 ${report.scanMaxDepth} / ${report.scanMaxVisited} 条目)`
  );
  lines.push('');

  for (const field of report.fields) {
    lines.push(`[${field.status}] ${field.label}`);
    lines.push(
      `  最终: ${field.resolved ?? EMPTY_VALUES} (来源: ${SOURCE_LABELS[field.source]})`
    );
    lines.push(
      `  显式配置: ${field.explicitConfig ?? EMPTY_VALUES}` +
        (field.explicitConfigExists === null
          ? ''
          : ` ${field.explicitConfigExists ? '(存在)' : '(不存在)'}`)
    );
    lines.push(
      `  约定链命中: ${field.conventionHits.length ? field.conventionHits.join(', ') : EMPTY_VALUES}`
    );
    if (field.conventions.length > field.conventionHits.length) {
      lines.push(
        `  约定链未命中: ${field.conventions
          .filter(p => field.conventionHits.indexOf(p) === -1)
          .join(', ')}`
      );
    }
    lines.push(`  深扫描命中: ${field.scanHits.length ? field.scanHits.join(', ') : EMPTY_VALUES}`);
    lines.push(`  记忆选择: ${field.remembered ?? EMPTY_VALUES}`);
    const informationalNote = INFORMATIONAL_NOTES[field.label];
    if (field.status === 'informational' && informationalNote) {
      lines.push(`  备注: ${informationalNote}`);
    }
    lines.push('');
  }

  lines.push(`问题 ${report.issues.length} 项`);
  report.issues.forEach((issue, index) => {
    lines.push(`${index + 1}. ${issue.label}`);
    lines.push(`   ${issue.message}`);
    lines.push(`   补救: ${issue.remediation}`);
  });
  return lines.join('\n');
}
