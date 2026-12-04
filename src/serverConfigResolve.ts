// KODE-CFG-009: config consumption channel (`$/kode/config/resolve`).
//
// TS only does "locate + read disk + deliver": locating and reading defaults/component kbengine.xml
// stays in TS (design §6.2: location/cache/watching are not migrated); parsing/merging/telnet summary/
// database connection essentials come out of the Rust core in one shot via `$/kode/config/resolve`.
// AUDIT-007 (2026-11-11 user order) adds a TS fallback arm: when the gate is wired but there is no serverPath (the norm for pure-TS
// generic packages) or the RPC fails, the same raw text goes to src/serverConfigFallbackCore.ts
// to produce the full output (semantics mirror Rust item by item, pinned by real-binary parity), with ok=true +
// resolver:'ts' annotated honestly — the four consumer surfaces of pure-TS packages (Player Data DSN/telnet auto
// config/clone connection derivation/configDerive) no longer degrade.
//
// Cache criterion identical to configDerive (IDE-SNP-010 generation keying + single in-flight):
// same generation and both files' stat fingerprints unchanged → return the cache directly; a generation bump or file change
// → re-resolve. Fallback-state caching has two tiers: no serverPath (a synchronous zero-cost probe) is a
// soft cache that retries Rust on every ensure and is replaced by the Rust state once wired; other RPC failures are a
// hard cache (like the old failure state: retry only when generation/fingerprint advance, no hammering a broken server). An unwired gate
// (before activation/after deactivation) stays transient and uncached.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { getKodeCoreShadowGate } from './backend/kodeCoreShadowFaces';
import { resolveConfigProductsInTs } from './serverConfigFallbackCore';
import { getRootConfigGeneration } from './rootConfigGeneration';
import { expandWorkspacePlaceholders } from './backend/workspacePath';
import { resolveDiscoveredConfigRoot, resolveKbeSourceRoot } from './workspaceDiscovery';
import type { ConfigXmlNode } from './serverConfigMerge';

/** core `telnetSummary` entry (invalid port number/empty password → null, decided by core) */
export interface CoreTelnetSummaryEntry {
  component: string;
  port: number | null;
  password: string | null;
}

/** core `customTelnet` output (value read from the component config's telnet_service section; None → null) */
export interface CoreCustomTelnet {
  port: number | null;
  password: string | null;
}

/** core `dbInterface` output (mirrors serverConfigMerge.DatabaseInterfaceConfig) */
export interface CoreDatabaseInterfaceConfig {
  host: string;
  port: number;
  username: string;
  databaseName: string;
  /** true = password is RSA-encrypted by the engine; kode does not read or interpret it */
  encrypt: boolean;
  characterSet: string;
  /** Plaintext password (extracted by core only when encrypt=false) */
  plainPassword?: string;
}

/** `$/kode/config/resolve` consumption state (location facts + core resolution output) */
export interface ConfigResolvedState {
  /** false only when the gate is unwired (transient): output all empty, location facts remain. RPC failure/no
   * serverPath goes through the TS fallback arm producing ok=true (AUDIT-007), no longer fully-empty degradation */
  ok: boolean;
  generation: number;
  customTree: ConfigXmlNode | null;
  defaultsTree: ConfigXmlNode | null;
  customPath: string | null;
  defaultsPath: string | null;
  merged: ConfigXmlNode | null;
  telnetSummary: CoreTelnetSummaryEntry[];
  /** Engine hard-coded port table (Rust is the single source of truth; the TS fallback core uses the same table) */
  telnetDefaultPorts: Record<string, number>;
  /** Value read from the component config's telnet_service section (no section → null) */
  customTelnet: CoreCustomTelnet | null;
  dbInterface: CoreDatabaseInterfaceConfig | null;
  /** Output resolver: 'rust' = core RPC; 'ts' = fallback core (mirrored semantics, pinned by parity) */
  resolver?: 'rust' | 'ts';
  /** Degradation/fallback reason (failure reason when ok=false; fallback reason when resolver='ts', observability surface) */
  reason?: string;
}

/**
 * Builds the config tree pair from the **already obtained** resolution state (no second cache read).
 *
 * Why it is needed: `cacheSlots` has only 8 slots keyed by overridesKey, and multiple consumers
 * (telnet probing `{customXmlPath}`, per-profile command surfaces `{binPath,configRoot}`)
 * writing concurrently FIFO-evict the earliest-written `''` slot. The old "first `await ensureConfigResolved()`,
 * then `getConfigResolved()`" double read could be evicted between the two steps, yielding null
 * → an all-null tree → derived surface `database.available=false` (player data panel "config was
 * never read"). Consumers must use this function to turn their in-hand state into a tree pair directly; re-querying the cache by the same key
 * a second time is forbidden.
 */
export function configTreePairFromState(state: ConfigResolvedState | null): {
  customTree: ConfigXmlNode | null;
  defaultsTree: ConfigXmlNode | null;
  customPath: string | null;
  defaultsPath: string | null;
} {
  if (!state) {
    return { customTree: null, defaultsTree: null, customPath: null, defaultsPath: null };
  }
  return {
    customTree: state.customTree,
    defaultsTree: state.defaultsTree,
    customPath: state.customPath,
    defaultsPath: state.defaultsPath
  };
}


/**
 * Component kbengine.xml location (the original serverConfigMerge implementation moved here wholesale; core never touches disk):
 * kbengine.xml under kbengine.assetsRoot wins, then conventional paths under the workspace root are probed.
 * The first existing file is taken. When a profile assets root is given, search only under it — never mix in the workspace/settings chain.
 */
export function resolveCustomConfigXmlPath(
  workspaceRoot: string | undefined,
  overrideRoot?: string
): string | null {
  const readOk = (candidate: string): boolean => {
    try {
      fs.readFileSync(candidate, 'utf8');
      return true;
    } catch {
      return false;
    }
  };
  if (overrideRoot !== undefined) {
    // The profile-side component config only trusts the profile's own assets root: not found = this profile
    // has no component config (pure defaults), no fallback elsewhere — falling back would read another project's config
    const candidates = [
      path.join(overrideRoot, 'kbengine.xml'),
      path.join(overrideRoot, 'res', 'server', 'kbengine.xml')
    ];
    for (const candidate of candidates) {
      if (readOk(candidate)) {
        return candidate;
      }
    }
    return null;
  }
  const config = vscode.workspace.getConfiguration('kbengine');
  const settingPath = expandWorkspacePlaceholders(
    config.get<string>('assetsRoot', ''),
    workspaceRoot
  );
  // After the settings' own candidates (direct file and load-criterion locations), discovered assets roots join the probe,
  // and the workspace-root convention comes last. The direct file under settings stays first priority (batch 112 contract)
  const discovered = workspaceRoot ? resolveDiscoveredConfigRoot(workspaceRoot) : null;
  const candidates: string[] = [];
  if (settingPath.length > 0) {
    candidates.push(
      path.join(settingPath, 'kbengine.xml'),
      path.join(settingPath, 'res', 'server', 'kbengine.xml')
    );
  }
  if (discovered && discovered !== settingPath) {
    candidates.push(
      path.join(discovered, 'kbengine.xml'),
      path.join(discovered, 'res', 'server', 'kbengine.xml')
    );
  }
  if (workspaceRoot) {
    candidates.push(
      ...['kbengine.xml', 'res/server/kbengine.xml', 'assets/res/server/kbengine.xml'].map(
        relative => path.join(workspaceRoot, relative)
      )
    );
  }
  for (const candidate of candidates) {
    if (readOk(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Load-axis overrides (IDE-REV-015, same as serverConfigMerge.MergedConfigTreeOverrides) */
export interface ConfigResolveOverrides {
  binPath?: string;
  configRoot?: string;
  /** Explicit component config path (telnet.configXmlPath; when given it replaces the standard discovery chain) */
  customXmlPath?: string;
}

/** Locate defaults + component kbengine.xml and read their raw text from disk (TS's sole responsibility) */
function locateAndRead(
  overrides: ConfigResolveOverrides
): { defaultsXml: string | null; customXml: string | null; defaultsPath: string | null; customPath: string | null } {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const overridesBinPath = overrides.binPath !== undefined && overrides.binPath.length > 0
    ? overrides.binPath
    : undefined;
  const binPath = overridesBinPath
    ?? expandWorkspacePlaceholders(
      vscode.workspace.getConfiguration('kbengine').get<string>('binPath', ''),
      workspaceRoot
    );
  // When binPath is unset/underivable, fall back in order: the kbengine.engineRoot explicit setting (structure anchor
  // acceptance) → the in-workspace engine source root anchor → the sibling-repo install convention; the profile override axis skips the
  // discovery chain (a profile root that cannot read defaults = honestly no defaults)
  let defaultsPath = deriveEngineDefaultsXmlPath(binPath);
  if (!defaultsPath && !overridesBinPath) {
    const engineRootSetting = expandWorkspacePlaceholders(
      vscode.workspace.getConfiguration('kbengine').get<string>('engineRoot', ''),
      workspaceRoot
    ).trim();
    if (engineRootSetting.length > 0) {
      const candidate = path.join(engineRootSetting, 'res', 'server', 'kbengine_defaults.xml');
      defaultsPath = fs.existsSync(candidate) ? candidate : null;
    }
    if (!defaultsPath && workspaceRoot) {
      const kbeSourceRoot = resolveKbeSourceRoot(workspaceRoot);
      if (kbeSourceRoot) {
        defaultsPath = deriveEngineDefaultsXmlPath(path.join(kbeSourceRoot, 'bin', 'server'));
      }
    }
    if (!defaultsPath && workspaceRoot) {
      defaultsPath = locateSiblingEngineDefaultsXml(workspaceRoot);
    }
  }
  let defaultsXml: string | null = null;
  if (defaultsPath) {
    try {
      defaultsXml = fs.readFileSync(defaultsPath, 'utf8');
    } catch {
      defaultsXml = null;
    }
  }
  const overridesConfigRoot = overrides.configRoot !== undefined && overrides.configRoot.length > 0
    ? overrides.configRoot
    : undefined;
  // Explicit configXmlPath (KODE-CFG-009: the old path-first-reads-this-file semantics is kept — core
  // parses this file while the derivation half only trusts the standard discovery chain; conflating the two halves would misreport standard-file ports)
  const explicitCustomXmlPath = overrides.customXmlPath;
  const customPath = explicitCustomXmlPath !== undefined
    ? explicitCustomXmlPath
    : overridesConfigRoot !== undefined
      ? resolveCustomConfigXmlPath(workspaceRoot, overridesConfigRoot)
      : resolveCustomConfigXmlPath(workspaceRoot);
  let customXml: string | null = null;
  if (customPath) {
    // Unreachable (batch 112 ruling): customPath just passed a probe read via resolveCustomConfigXmlPath with the same
    // parameters; a second disk read within the same tick cannot flip from readable to unreadable; the catch is a
    // defensive arm; ignore it.
    /* istanbul ignore start */
    try {
      customXml = fs.readFileSync(customPath, 'utf8');
    } catch {
      customXml = null;
    }
    /* istanbul ignore stop */
  }
  return { defaultsXml, customXml, defaultsPath, customPath };
}

/** File stat fingerprint (same-generation content changes also re-trigger resolve; empty string when stat is unavailable) */
function fingerprint(p: string | null): string {
  if (!p) {
    return '';
  }
  try {
    const stat = fs.statSync(p);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return '';
  }
}

interface CacheSlot extends ConfigResolvedState {
  overridesKey: string;
  fingerprint: string;
  /** true = TS fallback soft cache (no serverPath): retry Rust on every ensure; once wired
   * it is replaced by the Rust state; other RPC failures fall back to a hard cache, retried only when generation/fingerprint advance */
  softRetry?: boolean;
}

/**
 * The consumer cache is slotted by overridesKey (a single slot thrashes when multiple consumer
 * keys coexist: activation prefetch '', telnet probe {customXmlPath}, and the command-side
 * profile root combination; later writers evict earlier ones, the synchronous probe face misses each
 * round and the telnet light blinks away on any command). Slots are bounded (FIFO eviction); profile root combinations sit far below the cap.
 */
const RESOLVE_CACHE_SLOTS = 8;
const cacheSlots = new Map<string, CacheSlot>();
const inflights = new Map<string, Promise<ConfigResolvedState>>();
/** Invalidation version boundary: incremented on every invalidate; the slot guard uses it to reject stale in-flight replies
 * (covers "the resolution result itself changing" — the race where customPath=null when the old request starts and the component config
 * is created afterwards: the old reply's fingerprint for a null path is always empty, fingerprint/generation alone cannot stop it) */
let invalidationEpoch = 0;

const overridesKeyOf = (overrides: ConfigResolveOverrides): string =>
  `${overrides.binPath ?? ''}\n${overrides.configRoot ?? ''}\n${overrides.customXmlPath ?? ''}`;

/** Test face: clear the cache and in-flight entries */
export function resetConfigResolveForTests(): void {
  cacheSlots.clear();
  inflights.clear();
  invalidationEpoch += 1;
}

/** Invalidate consumer state (called at config-save/settings-change points): the next ensure force-refetches core.
 * Also clears in-flight: invalidation is a version boundary, and in-flight replies issued before the boundary are
 * destined to be rejected by the slot guard — if not cleared, a follow-up ensure with the same key and fingerprint
 * reuses the old promise and gets a reply destined not to land, leaving the cache empty (audit-seat third-review residual P1) */
export function invalidateConfigResolved(): void {
  cacheSlots.clear();
  inflights.clear();
  invalidationEpoch += 1;
}

/** Synchronous cache read (null when not ready; consumers degrade honestly as "core unknown") */
export function getConfigResolved(
  overrides: ConfigResolveOverrides = {}
): ConfigResolvedState | null {
  return cacheSlots.get(overridesKeyOf(overrides)) ?? null;
}

/**
 * Refresh the core resolution state (idempotent: same generation + same file fingerprint returns the cache
 * directly; concurrent callers share one in-flight per overridesKey). Awaited by async consumer entry points
 * before reading the cache; the synchronous consumer face reads getConfigResolved.
 */
export async function ensureConfigResolved(
  overrides: ConfigResolveOverrides = {}
): Promise<ConfigResolvedState> {
  const generation = getRootConfigGeneration();
  const overridesKey = overridesKeyOf(overrides);
  const located = locateAndRead(overrides);
  const mark = `${fingerprint(located.defaultsPath)}|${fingerprint(located.customPath)}`;
  const hit = cacheSlots.get(overridesKey);
  if (hit && hit.generation === generation && hit.fingerprint === mark) {
    if (!hit.softRetry) {
      return hit;
    }
    // Soft cache (AUDIT-007): the TS fallback state does not block Rust retries — the no serverPath probe
    // costs nothing synchronously; once wired, the next ensure replaces it with the Rust state; if still unavailable, redo the
    // fallback (artifacts are memoized, zero re-resolution). Concurrent soft retries share one in-flight via the inflight key below (same generation +
    // same fingerprint + same epoch boundary + same key), no re-entry.
  }
  // In-flight requests are isolated by "generation + file fingerprint + key": after a config save or settings change (invalidate or
  // fingerprint advance), a new same-key call must not reuse the old config's in-flight request — otherwise an immediate refetch after the change
  // would still await the old RPC and synthesize documents with stale content (audit seat P1: 2026-11-07 CFG-009 review).
  const inflightKey = `${generation}\n${mark}\n${invalidationEpoch}\n${overridesKey}`;
  const existing = inflights.get(inflightKey);
  if (existing) {
    return existing;
  }
  const inflight = refresh(generation, overridesKey, mark, invalidationEpoch, located).finally(() => {
    inflights.delete(inflightKey);
  });
  inflights.set(inflightKey, inflight);
  return inflight;
}

/** Land in a slot (FIFO evicts the oldest slot; slot count is bounded) */
function storeSlot(overridesKey: string, slot: CacheSlot): void {
  cacheSlots.delete(overridesKey); // re-inserting counts as latest
  cacheSlots.set(overridesKey, slot);
  while (cacheSlots.size > RESOLVE_CACHE_SLOTS) {
    const oldest = cacheSlots.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cacheSlots.delete(oldest);
  }
}

async function refresh(
  generation: number,
  overridesKey: string,
  mark: string,
  epoch: number,
  located: ReturnType<typeof locateAndRead>
): Promise<ConfigResolvedState> {
  const base: ConfigResolvedState = {
    ok: false,
    generation,
    customTree: null,
    defaultsTree: null,
    customPath: located.customPath,
    defaultsPath: located.defaultsPath,
    merged: null,
    telnetSummary: [],
    telnetDefaultPorts: {},
    customTelnet: null,
    dbInterface: null
  };
  // Recheck before a reply lands in a slot: if generation advanced, the invalidation boundary (epoch) advanced, or
  // either file fingerprint changed → this artifact was computed from the config as of initiation; return it only to the initiator, do not land it
  // (the next ensure with the new fingerprint refetches on its own; letting a stale reply cover the new slot would cache outdated config as
  // "current". epoch covers "the resolution result itself changing": customPath=null when the old request starts,
  // and the component config is created afterwards — the old reply's fingerprint for a null path is always empty, fingerprint alone cannot stop it).
  const stale = (): boolean =>
    getRootConfigGeneration() !== generation ||
    invalidationEpoch !== epoch ||
    `${fingerprint(located.defaultsPath)}|${fingerprint(located.customPath)}` !== mark;
  const gate = getKodeCoreShadowGate();
  if (!gate) {
    // Gate not wired (before activation/after deactivation): transient, do not cache — the next ensure retries
    return { ...base, reason: 'gate unavailable' };
  }
  const outcome = await gate.runInRust<Record<string, unknown>>('$/kode/config/resolve', {
    defaultsXml: located.defaultsXml,
    customXml: located.customXml
  });
  if (!outcome.ok) {
    // AUDIT-007 TS fallback (2026-11-11 user order): the same source text is handed to the fallback core to produce the full artifact set
    // (mirroring Rust semantics, pinned by comparison against the real binary), ok=true + resolver:'ts' labeled
    // honestly, with reason holding the fallback cause. Two cache tiers: no serverPath (synchronous free probe)
    // is a soft cache, retrying Rust on every ensure; other RPC failures are hard-cached (like the old failure state: retried only when generation/
    // fingerprint advance; do not keep hammering a broken server).
    const products = resolveConfigProductsInTs(located.defaultsXml, located.customXml);
    const fallback: ConfigResolvedState = {
      ok: true,
      generation,
      ...products,
      customPath: located.customPath,
      defaultsPath: located.defaultsPath,
      resolver: 'ts',
      reason: outcome.reason
    };
    const slot: CacheSlot = {
      ...fallback,
      overridesKey,
      fingerprint: mark,
      softRetry: outcome.reason === 'no serverPath'
    };
    if (stale()) {
      return fallback;
    }
    storeSlot(overridesKey, slot);
    return slot;
  }
  const result = outcome.result;
  const state: ConfigResolvedState = {
    ok: true,
    generation,
    customTree: (result['customTree'] as ConfigXmlNode | null) ?? null,
    defaultsTree: (result['defaultsTree'] as ConfigXmlNode | null) ?? null,
    customPath: located.customPath,
    defaultsPath: located.defaultsPath,
    merged: (result['merged'] as ConfigXmlNode | null) ?? null,
    telnetSummary: (result['telnetSummary'] as CoreTelnetSummaryEntry[]) ?? [],
    telnetDefaultPorts:
      (result['telnetDefaultPorts'] as Record<string, number> | undefined) ?? {},
    customTelnet: (result['customTelnet'] as CoreCustomTelnet | null) ?? null,
    dbInterface: (result['dbInterface'] as CoreDatabaseInterfaceConfig | null) ?? null,
    resolver: 'rust'
  };
  if (stale()) {
    return state;
  }
  const slot: CacheSlot = { ...state, overridesKey, fingerprint: mark };
  storeSlot(overridesKey, slot);
  return slot;
}

/**
 * Sibling-repo install-location defaults probe (2026-11-27 user report "the final config keeps failing"): the real
 * layout is an assets workspace plus a sibling engine repo (workspace at `<repo>/assets`, engine at
 * `<repo>/kbengine/kbe`); when neither binPath nor engineRoot is configured, both the existing binPath derivation
 * and the source-root anchor cannot reach the sibling repo. The conventional candidates share the sibling-repo chain of
 * serverManager.detectBinPath (1-2 levels relative to the workspace + KBENGINE_HOME), but acceptance only accepts "the file
 * really exists" — return on a hit of `<candidate>/res/server/kbengine_defaults.xml`,
 * otherwise honestly null (no falling back to other project configs, same discipline as the profile root).
 */
function locateSiblingEngineDefaultsXml(workspaceRoot: string): string | null {
  const relative = ['../kbe', '../../kbe', '../kbengine/kbe', '../../kbengine/kbe'];
  const candidates: string[] = relative.map(relativePath =>
    path.join(path.resolve(workspaceRoot), relativePath, 'res', 'server', 'kbengine_defaults.xml')
  );
  const kbeHome = process.env.KBENGINE_HOME;
  if (kbeHome) {
    candidates.push(
      path.join(kbeHome, 'kbe', 'res', 'server', 'kbengine_defaults.xml'),
      path.join(kbeHome, 'res', 'server', 'kbengine_defaults.xml')
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Derive the engine defaults file path from kbengine.binPath (moved in from telnetService:
 * since KODE-CFG-009 telnetService consumes this module, the implementation lives here to avoid a cycle; telnetService
 * keeps its original public name).
 *
 * 2026-11-27 hardening (user real-machine report "cannot locate kbengine_defaults.xml (check whether
 * kbengine.binPath points at kbe/bin/server)" — when binPath points at a single binary
 * file (e.g. .../bin/server/kbengine.exe), endsWith('bin/server') is always false and
 * it always errors. Semantic fix: strip the filename first when binPath is a file; when the directory tail does not match, stop erroring hard
 * and instead probe upward level by level for res/server/kbengine_defaults.xml (at most 6 levels),
 * null only when nothing is found — defaults location treats "the file exists" as fact, not the directory-name
 * convention (a renamed kbe is still recognized, same policy as engineCompatibility.ts:43). */
export function deriveEngineDefaultsXmlPath(binPath: string): string | null {
  if (!binPath) {
    return null;
  }
  const normalized = path.normalize(binPath);
  if (!path.isAbsolute(normalized)) {
    return null;
  }
  // binPath pointing at a file (has an extension/really exists) → strip to its directory, then derive the root.
  const isFileLike = path.extname(normalized).length > 0;
  const startDir = isFileLike ? path.dirname(normalized) : normalized;
  const suffix = path.normalize(path.join('bin', 'server'));
  let root: string;
  if (startDir.endsWith(suffix)) {
    // Standard layout: bin/server directory tail → stripping it yields the engine root (original semantics, fast path).
    root = startDir.slice(0, -(suffix.length + 1));
  } else {
    // Non-standard binPath: from binPath (or its directory) probe upward level by level for res/server/kbengine_defaults.xml,
    // at most 6 levels (engine roots are rarely deeper); a hit requires the file to be readable.
    let probe = startDir;
    for (let depth = 0; depth < 6 && probe.length > 1; depth++) {
      const candidate = path.join(probe, 'res', 'server', 'kbengine_defaults.xml');
      if (fs.existsSync(candidate)) {
        return candidate;
      }
      probe = path.dirname(probe);
    }
    return null;
  }
  if (root.length === 0) {
    return null;
  }
  return path.join(root, 'res', 'server', 'kbengine_defaults.xml');
}
