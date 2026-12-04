// KODE-CFG-005: the def scan root derived from configuration (the consumer of the CFG-004 derivation chain).
//
// Fetches via the **command-level** `gate.runInRust('$/kode/config/derive')` the Rust-derived
// derived capabilities (def scan root/entry script/telnet/debug readiness). Orthogonal to the serving-face switch:
// leaves `serveFromRust` alone (always false), does not depend on `kbengine.core.backend`; params
// are passed straight through by this module (config path/workspace root/entry script facts, already resolved from disk).
//
// The single truth source is the Rust core (TS never copies derivation logic); RPC failure/degradation -> this module
// records the state honestly and falls back to the old workspace-union-assetsRoot chain (the consumer getIndexScanRoots
// naturally takes the old chain when derivation is unavailable, never throws). The cache is keyed by rootConfigGeneration: after a root
// config change bumps it, the next ensure re-fetches; synchronous consumers read the cache only (never blocking the host).
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { findEngineEntryScript } from './debugpyWaitAtStartup';
import { getKodeCoreShadowGate } from './backend/kodeCoreShadowFaces';
import { getRootConfigGeneration } from './rootConfigGeneration';
import { configTreePairFromState, ensureConfigResolved } from './serverConfigResolve';
import { expandWorkspacePlaceholders } from './backend/workspacePath';

/** The `$/kode/config/derive` `{ derive, diagnostics }` result (mirrors the Rust serialization) */
export interface ConfigDeriveResult {
  derive: {
    defScanRoots: {
      roots: string[];
      fallback: string | null;
      degraded: boolean;
    };
    telnet: {
      enabled: boolean;
      endpoints: Array<{
        component: string;
        host: string;
        port: number;
        passwordSet: boolean;
      }>;
    };
    /** The CLONE-P5 skeleton: Rust-derived database connection profile (plaintext passwords never returned) */
    database: {
      available: boolean;
      dbType: string;
      host: string;
      port: number;
      username: string;
      databaseName: string;
      characterSet: string;
      encrypt: boolean;
      passwordAvailable: boolean;
    };
    entryScripts: Array<{
      process: string;
      module: string;
      path: string | null;
      exists: boolean;
    }>;
    debug: {
      ready: boolean;
      reasons: string[];
    };
  };
  diagnostics: Array<{ scope: string; severity: string; message: string }>;
}

/** The derivation cache state (read by consumers + asserted by tests) */
export interface ConfigDerivedScanRootState {
  generation: number;
  roots: string[];
  fallback: string | null;
  degraded: boolean;
  diagnostics: Array<{ scope: string; severity: string; message: string }>;
  /** The derived entry-script fact (read by the CFG-006 breakpoint prefill face; = facts passed through, truth in Rust) */
  entryScripts: Array<{
    process: string;
    module: string;
    path: string | null;
    exists: boolean;
  }>;
  /** Derived debug readiness (CFG-006 reads reasons to produce the missing-entry-script diagnostic) */
  debug: { ready: boolean; reasons: string[] };
  /**
   * Derived telnet capability (read by the CFG-007 target list): the section switch + per-component
   * derived ports, truth in Rust derive_telnet (core never touches disk; the two config trees are read
   * from disk by refresh and delivered parsed). When derivation is unavailable/fails: enabled:false with
   * empty endpoints (honest degradation; the consumer telnetDeriveTargets falls back to the old path).
   */
  telnet: {
    enabled: boolean;
    endpoints: Array<{
      component: string;
      host: string;
      port: number;
      passwordSet: boolean;
    }>;
  };
  /**
   * Derived database connection profile (the CLONE-P5 skeleton, read by the read-only "player data"
   * panel): connection essentials' truth is in Rust derive_database (the engine config's two trees);
   * the password never returns a value — passwordAvailable only marks that encrypt=false plaintext is
   * connectable, and the plaintext is read at connection time from the same engine config
   * (serverConfigMerge); when derivation is unavailable, available:false.
   */
  database: {
    available: boolean;
    dbType: string;
    host: string;
    port: number;
    username: string;
    databaseName: string;
    characterSet: string;
    encrypt: boolean;
    passwordAvailable: boolean;
  };
  /** Whether the RPC call succeeded (failure = one attempt per generation, fall back to the old chain, never hammering Rust) */
  ok: boolean;
  reason: string | null;
}

let cached: ConfigDerivedScanRootState | null = null;
let inflight: Promise<ConfigDerivedScanRootState> | null = null;

/** The database profile placeholder when derivation is unavailable (available:false, leaves empty, honest degradation) */
const DATABASE_PROFILE_UNAVAILABLE: ConfigDerivedScanRootState['database'] = {
  available: false,
  dbType: '',
  host: '',
  port: 0,
  username: '',
  databaseName: '',
  characterSet: '',
  encrypt: true,
  passwordAvailable: false
};

/** Synchronously reads the derived scan root (only the first valid, non-degraded, existing directory); unavailable -> null (the old chain backstops) */
export function getConfigDerivedScanRoot(): string | null {
  const state = currentState();
  if (!state || state.degraded || !state.ok) {
    return null;
  }
  for (const root of state.roots) {
    if (root && isDirectory(root)) {
      return root;
    }
  }
  return null;
}

/** The current generation's cache state; generation mismatch (root config changed, not refreshed)/never fetched -> null */
export function getConfigDerivedScanRootState(): ConfigDerivedScanRootState | null {
  return currentState();
}

/**
 * The derived database connection profile (the CLONE-P5 skeleton, read-only): given only when derivation
 * succeeded (available), for the "player data" panel and read-only query commands to consume; unavailable
 * -> null (the caller degrades honestly, never inventing a connection). The plaintext password is not on
 * this face — it is read in place via serverConfigMerge at connection time.
 */
export function getDerivedDatabaseProfile(): ConfigDerivedScanRootState['database'] | null {
  const state = currentState();
  if (!state || !state.ok || !state.database.available) {
    return null;
  }
  return state.database;
}

function currentState(): ConfigDerivedScanRootState | null {
  if (!cached || cached.generation !== getRootConfigGeneration()) {
    return null;
  }
  return cached;
}

/**
 * Refreshes the derived scan root (idempotent: same generation already ready returns directly;
 * concurrent callers share the single in-flight attempt). Scan entry points (the async face) await
 * this before getIndexScanRoots so that scan uses the derivation result; synchronous consumers
 * (e.g. getScanRootForFile) fall back to the old chain when it has not been refreshed.
 */
export async function ensureConfigDerivedScanRoot(): Promise<ConfigDerivedScanRootState> {
  const generation = getRootConfigGeneration();
  const current = currentState();
  if (current) {
    return current;
  }
  if (inflight) {
    return inflight;
  }
  inflight = refresh(generation).finally(() => {
    inflight = null;
  });
  return inflight;
}

async function refresh(generation: number): Promise<ConfigDerivedScanRootState> {
  const workspaceRoot = firstWorkspaceRoot();
  // The config tree pair (KODE-CFG-009): the custom/defaults trees are parsed by core
  // (`$/kode/config/resolve`; TS only reads disk and delivers the raw text); customPath doubles as
  // the facts' config path, so one probe never reads separately.
  //
  // Race fix (user order 2026-11-09, "player data read no config"): this used to
  // `await ensureConfigResolved(); pair = buildConfigTreePair();` ——
  // await and then call buildConfigTreePair, whose internal `getConfigResolved()` is a **second
  // cache lookup by the `''` key**; between the two steps another consumer (the telnet probe {customXmlPath},
  // the profile command-face root combination) writing cacheSlots triggered the 8-slot FIFO eviction,
  // squeezing out the `''` slot -> getConfigResolved() returned null -> all-null trees -> the derivation face's
  // database.available=false (the player data panel "read no config at all"). Fixed to take the
  // state in hand and convert to the tree pair directly, never re-querying the same key.
  let pair: ReturnType<typeof configTreePairFromState>;
  try {
    const state = await ensureConfigResolved();
    pair = configTreePairFromState(state);
  } catch {
    pair = { customTree: null, defaultsTree: null, customPath: null, defaultsPath: null };
  }
  const entryScripts = resolveEntryScriptFacts(workspaceRoot);

  const gate = getKodeCoreShadowGate();
  if (!gate) {
    // Gate not wired (before activation/after deactivation): transient, not cached — the next ensure retries; consumers
    // take the old chain backstop meanwhile. In production the gate wires at activation and scans always run after; this arm is defense only.
    return {
      generation,
      roots: [],
      fallback: null,
      degraded: true,
      diagnostics: [],
      entryScripts,
      debug: { ready: false, reasons: ['gate unavailable'] },
      telnet: { enabled: false, endpoints: [] },
      database: DATABASE_PROFILE_UNAVAILABLE,
      ok: false,
      reason: 'gate unavailable'
    };
  }
  const outcome = await gate.runInRust<ConfigDeriveResult>('$/kode/config/derive', {
    tree: pair.customTree,
    defaultsTree: pair.defaultsTree,
    facts: {
      workspaceRoot: workspaceRoot || null,
      customConfigPath: pair.customPath,
      entryScripts
    }
  });

  if (!outcome.ok) {
    // RPC failure: one attempt per generation (never hammering a downed server); the degraded state is recorded honestly for
    // the diagnostics face to read, and consumers fall back to the old chain.
    cached = {
      generation,
      roots: [],
      fallback: null,
      degraded: true,
      diagnostics: [
        { scope: 'rpc', severity: 'warning', message: outcome.reason }
      ],
      entryScripts,
      debug: { ready: false, reasons: [outcome.reason] },
      telnet: { enabled: false, endpoints: [] },
      database: DATABASE_PROFILE_UNAVAILABLE,
      ok: false,
      reason: outcome.reason
    };
    return cached;
  }

  const derive = outcome.result.derive;
  cached = {
    generation,
    roots: derive.defScanRoots.roots,
    fallback: derive.defScanRoots.fallback,
    degraded: derive.defScanRoots.degraded,
    diagnostics: outcome.result.diagnostics,
    entryScripts: derive.entryScripts,
    debug: derive.debug,
    telnet: derive.telnet,
    database: derive.database,
    ok: true,
    reason: null
  };
  return cached;
}

/**
 * Resolves the entryScriptFile fact (CFG-006): the same convention as the launch face — take the config
 * assetsRoot (with `${workspaceFolder}`/relative expansion), resolve the shared entry script kbengine.py
 * via findEngineEntryScript. Profile/discovery branches are advanced shapes; this walks the standard
 * config path; unresolved -> exists:false reported honestly (derivation emits the "entry script missing"
 * diagnostic; the consumer neither prefills nor crashes). Single source of truth (baseapp/kbengine): the
 * entry script is shared by all components; seven duplicate copies would only produce duplicate diagnostic noise.
 */
function resolveEntryScriptFacts(workspaceRoot: string): ConfigDeriveResult['derive']['entryScripts'] {
  let assetsRoot = '';
  try {
    const raw = (vscode.workspace.getConfiguration('kbengine').get<string>('assetsRoot', '') ?? '').trim();
    // Review finding: previously only ${workspaceFolder} was expanded by hand; when assetsRoot used ${env:...}
    // it resolved to the wrong path -> a false "entry script missing" and broken breakpoint prefill. Switched to
    // expandWorkspacePlaceholders (the same criteria as serverManager.getBinPath, supporting
    // ${workspaceFolder}/${env:}; the existing convention of unresolved -> empty string is unchanged).
    const expanded = expandWorkspacePlaceholders(raw, workspaceRoot || undefined);
    assetsRoot = expanded
      ? path.isAbsolute(expanded)
        ? path.resolve(expanded)
        : workspaceRoot
          ? path.resolve(workspaceRoot, expanded)
          : ''
      : '';
  } catch {
    assetsRoot = '';
  }
  const entryPath = assetsRoot ? findEngineEntryScript(assetsRoot) : null;
  return [
    {
      process: 'baseapp',
      module: 'kbengine',
      path: entryPath,
      exists: !!entryPath
    }
  ];
}

function firstWorkspaceRoot(): string {
  try {
    return vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath ?? '';
  } catch {
    return '';
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Test face: clear the cache (the next ensure re-fetches; does not bump generation, tests control that) */
export function resetConfigDerivedScanRootForTests(): void {
  cached = null;
  inflight = null;
}
