import { hasKbEngineProjectEvidence } from './backend/kbEngineProjectEvidence';
/**
 * Index scan root (user 2026-10-16: "not just the top level, there's also assetsRoot";
 * 2026-11-23: "only start scanning from assetsRoot, if not found don't scan, do not fall back to workspace").
 *
 * The bare glob of `workspace.findFiles` matches by workspace; the explicitly configured
 * assetsRoot outside the workspace is not scanned. Here the scan root is set to **assetsRoot** (config-derived scripts root →
 * `assetsRoot` setting → auto-discovery), and manual traversal is provided to fill in
 * roots outside the workspace. assetsRoot unconfigured/nonexistent/read error → **empty array**: no fallback to the workspace top level,
 * because that would sweep the engine repo, dependency trees, and build artifacts into the index — that is waste, not a fallback —
 * an empty root is a clear signal of "wrong configuration", reported honestly by the upper layer. It does not throw.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getConfigDerivedScanRoot } from './configDerive';
import { startLanguageServiceOperation } from './languageServiceMetrics';
import { resetDiscoveryMemo, resolveDiscoveredConfigRoot } from './workspaceDiscovery';
import { resolveManagedDirName } from './backend/managedDir';
import { filterManagedDirCopies } from './backend/pythonScanRules';
import { findEngineRoot } from './backend/engineCompatibility';
import { hasEngineTreeMarker } from './backend/engineApiMetadata';
import minimatch from 'minimatch';

/** normalization for comparison: absolute, forward slashes; lower-case Windows drive letters for stable dedup */
function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, '/');
  return /^[A-Za-z]:/.test(resolved) ? resolved.toLowerCase() : resolved;
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isContained(parentKey: string, childKey: string): boolean {
  if (parentKey === childKey) {
    return true;
  }
  return childKey.startsWith(parentKey.endsWith('/') ? parentKey : `${parentKey}/`);
}

/**
 * auto-discovered asset roots are remembered per workspace root: the discovery chain includes a bounded-deep scan after
 * convention probing; rerunning the scan-root computation on every call would degrade jumps into a full-tree walk; the config
 * original value is not remembered (computed fresh each time; reading config is a pure in-memory operation), so config changes take effect immediately.
 */
const discoveryMemo = new Map<string, string | null>();

/**
 * the active profile's chosen asset root (IDE-PRJ-011): explicit session state, written by the profile
 * switch wiring — when the chosen root exists it takes priority inside resolveAssetsRootForWorkspace over the
 * assetsRoot setting and auto-discovery (explicit choice wins); when absent it falls back honestly to the original chain.
 * It is not discovery memory; resetScanRootCache does not clear it (the choice's lifecycle follows the profile,
 * unrelated to cache invalidation); tests reset with setActiveProfileScanRoot(null).
 */
let activeProfileScanRoot: string | null = null;

export function setActiveProfileScanRoot(root: string | null): void {
  activeProfileScanRoot = root && root.trim() ? root : null;
}

export function getActiveProfileScanRoot(): string | null {
  return activeProfileScanRoot;
}

/** test-only: clear discovery memory (so it does not linger when a case switches workspace roots) */
export function resetScanRootCache(): void {
  discoveryMemo.clear();
  // book PR-002 ③: workspaceDiscovery interactive path Top3 memo same-level invalidation
  resetDiscoveryMemo();
  // anchor-root memory same-level invalidation (land per the new probe after default layout build/move)
  anchorScanRootMemo = null;
}

export function resolveAssetsRootForWorkspace(workspaceRoot: string): string {
  // chosen root takes priority (IDE-PRJ-011): adopted only when it exists; when absent, fall back honestly to the config/discovery chain
  if (activeProfileScanRoot && isDirectory(activeProfileScanRoot)) {
    return activeProfileScanRoot;
  }
  let configured = '';
  try {
    configured = (vscode.workspace.getConfiguration('kbengine', workspaceRoot ? vscode.Uri.file(workspaceRoot) : undefined).get<string>('assetsRoot', '') ?? '').trim();
  } catch {
    configured = '';
  }
  const rawPath = configured.replace(/\$\{workspaceFolder\}/g, workspaceRoot);
  // normalization: strip `..` segments after `${workspaceFolder}`; relative paths resolve per the workspace root (consistent with the
  // discovery report). The config original value is used as-is when present — the scan root looks at directory existence, not the engine
  // load probe (the probe only handles the startup chain).
  // a relative value must have a repo root to anchor it (path.resolve's '.' would land on cwd, disallowed); no root → empty string
  const expanded = rawPath
    ? path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : workspaceRoot
        ? path.resolve(workspaceRoot, rawPath)
        : ''
    : '';
  if (expanded && isDirectory(expanded)) {
    return expanded;
  }
  if (!workspaceRoot) {
    return '';
  }
  if (!discoveryMemo.has(workspaceRoot)) {
    let discovered: string | null = null;
    try {
      discovered = resolveDiscoveredConfigRoot(workspaceRoot);
    } catch {
      discovered = null;
    }
    discoveryMemo.set(workspaceRoot, discovered);
  }
  const discovered = discoveryMemo.get(workspaceRoot);
  return discovered && isDirectory(discovered) ? discovered : '';
}

/**
 * Index scan root: **only assetsRoot/scripts** (2026-11-23 user order).
 *
 * Scan root = `{assets}/scripts` (the script source); if the scripts directory is not found, return an **empty array**,
 * never falling back to the assetsRoot body or workspace top level — that is the source of a full-disk scan. Callers
 * handle a "not found", report the wrong configuration, and do not throw.
 *
 * The old semantics (workspace top level ∪ assetsRoot) let engine repos/dependency trees outside assets be
 * swept into the index (a full-disk 2398 files), narrowed to scripts per the user's repeated requests.
 */
export function getIndexScanRoots(): string[] {
  // In mixed workspaces, a plain scripts/ folder is not an engine project.
  // Keep the legacy generic search fallback only when no KBEngine root exists.
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length > 1) {
    const recognized = new Set<string>();
    for (const folder of folders) {
      try {
        const root = folder.uri.fsPath;
        const scripts = path.join(resolveAssetsRootForWorkspace(root) || root, 'scripts');
        if (hasKbEngineProjectEvidence({
          entitiesXmlPath: path.join(scripts, 'entities.xml'), entityDefsRoot: path.join(scripts, 'entity_defs')
        })) { recognized.add(scripts); }
      } catch { /* A failed probe must not prevent the other roots from indexing. */ }
    }
    if (recognized.size) { return [...recognized]; }
  }
  // 2026-11-23 user order: **index only starts scanning from assetsRoot/scripts, no fallback**.
  // scripts is KBEngine's script source; when assetsRoot resolves but the scripts directory is missing → empty array
  // (callers handle "not found" and report the wrong configuration), **never fall back to the assetsRoot body or
  // workspace top level** — an empty-root fallback would sweep the engine repo/dependency tree/build artifacts in (2398 files)
  // the full-disk scan comes from this), which is waste, not insurance. The workspace root is only used to resolve assetsRoot's
  // relative path and auto-discovery; it never enters KBEngine's scan root itself.
  //
  // three-way branch (aligned with the pre-HEAD historical behavior of "fall back to workspace when assetsRoot misses"):
  // ① assetsRoot resolves (config valid or auto-discovery hits) → {assets}/scripts; scripts
  //     missing → empty array (user order: no scripts means no scan).
  // ② config read failure or config explicitly given but unresolvable (wrong config) → empty array (no fallback to
  //     full workspace scan; report the wrong config honestly, do not mask it with a workspace fallback).
  // ③ no config, no discovery, no config error (a genuine non-KBEngine repo) → keep the old workspace
  //     leg: folders with scripts narrow to scripts, folders without narrow to the whole folder per the old semantics. This is
  //     the pre-HEAD fallback behavior, effective only when assetsRoot is not involved.
  const workspaceRoot = (() => {
    try {
      return (vscode.workspace.workspaceFolders ?? [])[0]?.uri?.fsPath ?? '';
    } catch {
      return '';
    }
  })();

  // read the config original value first: explicit config but unresolvable (e.g. pointing to a nonexistent directory) = "wrong config", must be
  // distinguished from "completely unconfigured" — only the latter goes to the ③ workspace leg (historical fallback).
  let configuredRaw = '';
  let configReadFailed = false;
  try {
    configuredRaw = (vscode.workspace.getConfiguration('kbengine').get<string>('assetsRoot', '') ?? '').trim();
  } catch {
    configReadFailed = true; // a config-system exception = untrustworthy, treat as wrong config (do not scan)
  }

  const assetsRoot = (() => {
    try {
      return resolveAssetsRootForWorkspace(workspaceRoot);
    } catch {
      return ''; // a resolution exception = wrong config, keep the scan root empty, the upper layer reports honestly
    }
  })();

  // ① index scope = **the scripts directory under assetsRoot** (smaller than the whole assetsRoot).
  // scripts is KBEngine's script source (scripts/base|cell|client); assetsRoot's remaining res/
  // entity_defs/ etc. are useless to the class index. Build the path explicitly rather than depending on the derived root: the derived root needs
  // the config-derived chain to resolve first, while assetsRoot/scripts is existence directly decidable. When assetsRoot is empty
  // do not join a relative path (it would land on cwd, disallowed).
  if (assetsRoot) {
    const scriptsRoot = path.join(assetsRoot, 'scripts');
    if (isDirectory(scriptsRoot)) {
      return [scriptsRoot];
    }
    // ② user order verbatim: **assetsRoot found but the scripts directory absent → no scanning** (never
    // fall back to the assetsRoot body or workspace top level). An empty root is a clear signal of "wrong configuration",
    // reported honestly by the upper layer — this branch no longer consults the derived root/workspace legs, avoiding "assets present but
    // scripts missing" being quietly masked by some other fallback into a full-disk scan.
    // anchor-release leg (2026-11-23 second order): the only release allowed when the default landing spot is absent = the scripts root located by
    // the engine default layout (entities.xml/entity_defs) — what is sought is the default
    // layout, not a workspace fallback; if it cannot be located, keep the empty root honestly.
    return anchorLegRoots();
  }

  // ② config read failure or config explicitly given but unresolvable: wrong config, do not scan. Explicit config exists
  // (even pointing to a nonexistent directory), which shows clear user intent; missing is an error, not "no KBEngine",
  // and falling back to the workspace here would mask the error (the pre-HEAD ghost-config fallback to workspace was exactly
  // one of the "full-disk scan" sources the user rejected).
  // anchor-release leg (2026-11-23 second order): same as above — when the config is wrong, locate by the engine default layout;
  // if it cannot be located, keep the empty root honestly, do not mask it with a workspace bare glob.
  if (configReadFailed || configuredRaw) {
    return anchorLegRoots();
  }

  // ③ assetsRoot completely unresolvable and no config (a genuine non-KBEngine repo): narrow per the default layout —
  // a folder root containing scripts/ narrows to that scripts; those without **contribute no scan root**
  // (2026-11-23 user order: the engine source pins the derived chain, resmgr.cpp:489 getPyUserScriptsPath
  // + entitydef.cpp:159/176-181 — entities.xml/entity_defs/types.xml exist only
  // under {assets}/scripts and its entity_defs; the engine has no "other directories"; if the default location
  // lacks them, do not scan — a whole-folder fallback would sweep the engine repo/dependency tree/build artifacts in, and the full-disk 694 comes from this).
  // The config-derived root (derived from the engine root config, equivalent to KBE_RES_PATH pointing the way) stays: that is
  // the engine's only supported "non-default landing spot", a legitimate release; the anchor leg (default layout location) backs it
  // up. Multiple folders each keep their own scripts (multi-project workspaces do not drag each other in).
  const derivedRoot = getConfigDerivedScanRoot();
  if (derivedRoot) {
    return [derivedRoot];
  }
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const folderPath = (() => {
      try {
        return folder?.uri?.fsPath ?? '';
      } catch {
        return '';
      }
    })();
    if (!folderPath) {
      continue;
    }
    const key = normalizeForCompare(folderPath);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const workspaceScripts = path.join(folderPath, 'scripts');
    // no scripts at the default landing spot → that folder contributes no scan root (no whole-folder fallback, see ③ note)
    if (isDirectory(workspaceScripts)) {
      roots.push(workspaceScripts);
    }
  }
  // anchor-release leg (2026-11-23 second order): when both the folder top level and the derived root are absent, merge in the already-probed
  // engine default-layout anchor root (not located = empty root honestly). The async face awaits
  // ensureAnchorScanRoot() first before entering; the sync face only accepts already-remembered results.
  return anchorLegRoots(roots);
}

/** scan roots outside the workspace folders (the part needing manual traversal to fill in) */
export function getExternalScanRoots(): string[] {
  const folderKeys = (vscode.workspace.workspaceFolders ?? []).map(folder =>
    normalizeForCompare(folder.uri.fsPath)
  );
  return getIndexScanRoots().filter(root => {
    const key = normalizeForCompare(root);
    return !folderKeys.some(folder => isContained(folder, key));
  });
}

/**
 * assetsRoot explicit-config intent (same test as getIndexScanRoots branch ②): a non-empty
 * config original value means true; a config-system read exception is treated as explicit config (untrusted, no fallback). P1-2: an explicit
 * config missing = wrong config, and the caller must not fall back to the workspace bare glob to mask the error —
 * "invalid config" and "an unconfigured ordinary Python workspace" must be distinguished; only the latter keeps the old leg.
 */
export function hasExplicitAssetsRootConfig(): boolean {
  try {
    const raw = vscode.workspace.getConfiguration('kbengine').get<string>('assetsRoot', '') ?? '';
    return raw.trim() !== '';
  } catch {
    return true;
  }
}

/**
 * "whether an empty scan root may fall back to the workspace bare glob" (the P1-2 gate shared): assetsRoot
 * already resolved (assets present but scripts missing = wrong layout) or explicit config exists (pointing to a nonexistent directory =
 * wrong config) → false, zero files reported honestly, no workspace fallback masking; a genuine non-KBEngine workspace
 * (unconfigured and unresolvable) → true, keeping the old bare-glob leg. The findFilesAcrossRoots top gate and
 * the KBEngine-surface unified discovery entry (findFilesForKbengineSurfaces) share the same test, not two copies.
 */
export function bareGlobFallbackAllowedForWorkspace(): boolean {
  const workspaceRoot = (() => {
    try {
      return (vscode.workspace.workspaceFolders ?? [])[0]?.uri?.fsPath ?? '';
    } catch {
      return '';
    }
  })();
  let assetsRootResolved = false;
  try {
    assetsRootResolved = resolveAssetsRootForWorkspace(workspaceRoot) !== '';
  } catch {
    assetsRootResolved = false;
  }
  return !(assetsRootResolved || hasExplicitAssetsRootConfig());
}

/** the scan root a file belongs to (longest match): workspace folders first, external assetsRoot as fallback */
export function getScanRootForFile(filePath: string): string | null {
  const key = normalizeForCompare(filePath);
  const matches = getIndexScanRoots()
    .filter(root => isContained(normalizeForCompare(root), key));
  // the sort comparator is unreachable (batch 63 verdict): getIndexScanRoots (115-159) dedups by containment,
  // so any file falls into at most one scan root — two roots both containing one file must include one another, the shorter already removed,
  // hence the match set is always ≤1 and the length-descending comparator is never invoked; keeping sort is only a "longest match"
  // defensive semantic, the comparator body is unreachable.
  /* istanbul ignore start */
  const byLongestPath = (left: string, right: string): number =>
    normalizeForCompare(right).length - normalizeForCompare(left).length;
  /* istanbul ignore stop */
  return matches.sort(byLongestPath)[0] ?? null;
}

/**
 * Anchor scan root (2026-11-23 user order, second part: "only widen the scope to scan when the default directory yields no discovery";
 * verified against engine source, resmgr.cpp:489 getPyUserScriptsPath + entitydef.cpp:159/176-181):
 * the engine only recognizes {scripts}/entities.xml and {scripts}/entity_defs in one place; no other
 * candidate directories exist. When neither the folder top-level scripts/ nor the config-derived root is present, the only allowed release leg =
 * locating the scripts root by the **engine default layout** — wherever in the workspace entities.xml or
 * entity_defs/*.def lives (whichever path is shallowest), that place is the scripts root. If it cannot be located, keep the empty root:
 * what is released is "finding the default layout", never a workspace bare-glob fallback.
 *
 * Probing goes through async findFiles (single flight + remembered per workspace root); the sync read face only accepts remembered results
 * — the same assembly as the config-derived root (ensureConfigDerivedScanRoot): the async scan entry
 * awaits this function first, then calls getIndexScanRoots.
 */
let anchorScanRootMemo: { workspaceKey: string; root: string | null } | null = null;
let anchorScanRootInflight: Promise<string | null> | null = null;

function firstWorkspaceFolderPath(): string {
  try {
    return (vscode.workspace.workspaceFolders ?? [])[0]?.uri?.fsPath ?? '';
  } catch {
    return '';
  }
}

/** the set of managed mirror roots (consistent with findFilesAcrossRoots' KODE-RESP-008 rule) */
function managedRootKeysForProbe(): string[] {
  const managedDir = (() => {
    try {
      return resolveManagedDirName(
        vscode.workspace.getConfiguration('kbengine').get<string>('managedDir')
      ).name;
    } catch {
      return '.kbengine';
    }
  })();
  const roots: string[] = [];
  const seen = new Set<string>();
  const push = (rootFsPath: string): void => {
    const abs = normalizeForCompare(path.join(rootFsPath, managedDir));
    if (abs && !seen.has(abs)) {
      seen.add(abs);
      roots.push(abs);
    }
  };
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder?.uri?.fsPath) {
      push(folder.uri.fsPath);
    }
  }
  for (const root of getExternalScanRoots()) {
    push(root);
  }
  return roots;
}

/** the dive depth cap and budget of anchor probing (bounded-deep scan, same rule as workspaceDiscovery) */
const ANCHOR_PROBE_MAX_DEPTH = 6;
const ANCHOR_PROBE_MAX_DIRS = 4000;
/** dependency trees/build artifacts/managed mirrors/venv do not enter anchor location */
const ANCHOR_PROBE_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'out', 'dist', 'build', 'venv', '.venv', '__pycache__', '.vscode'
]);

/**
 * Anchor probing: a bounded dive from each workspace folder (and the configured assetsRoot) to find the engine's
 * default-layout landing spots — `<scripts>/entities.xml` (entitydef.cpp:176) or
 * `<scripts>/entity_defs/` (entitydef.cpp:177). Whichever is found, its parent directory is the
 * scripts root; among multiple candidates take the shallowest (closest to the default landing-spot shape).
 *
 * It walks the **real filesystem** rather than `workspace.findFiles`: first, glob semantics depend on the caller
 * honoring them (shape guards must be self-managed); second, the discovery face's callers keep a strict call-count
 * rule on findFiles (execution-bit separation/rotation discipline), and anchor probing through it would book into the discovery chain.
 */
function probeAnchorScanRootSync(): string | null {
  const starts: string[] = [];
  const seenStarts = new Set<string>();
  const pushStart = (dir: string): void => {
    const key = normalizeForCompare(dir);
    if (dir && isDirectory(dir) && !seenStarts.has(key)) {
      seenStarts.add(key);
      starts.push(dir);
    }
  };
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    try {
      pushStart(folder?.uri?.fsPath ?? '');
    } catch {
      // workspace root unreadable = no path there to probe
    }
  }
  try {
    pushStart(resolveAssetsRootForWorkspace(firstWorkspaceFolderPath()));
  } catch {
    // config chain untrustworthy = not a probing start point
  }
  const engineExclusions = resolveEngineSubtreeExclusions();
  const managedRootKeys = managedRootKeysForProbe();
  const managedName = managedDirName();
  const candidates: string[] = [];
  const visited = new Set<string>();
  const walk = (dir: string, depth: number, budget: { left: number }): void => {
    if (budget.left <= 0 || depth > ANCHOR_PROBE_MAX_DEPTH) {
      return;
    }
    budget.left -= 1;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (ANCHOR_PROBE_SKIP_DIRS.has(entry.name) || entry.name === managedName) {
        continue;
      }
      const full = path.join(dir, entry.name);
      const key = normalizeForCompare(full);
      if (visited.has(key)) {
        continue;
      }
      visited.add(key);
      if (
        engineExclusions.some(exclusionKey => isContained(exclusionKey, key)) ||
        managedRootKeys.some(rootKey => isContained(rootKey, key))
      ) {
        continue;
      }
      // entity_defs is the def landing spot under scripts (entitydef.cpp:177): a hit fixes the root
      if (entry.name === 'entity_defs') {
        candidates.push(dir);
        continue;
      }
      walk(full, depth + 1, budget);
    }
  };
  for (const start of starts) {
    const budget = { left: ANCHOR_PROBE_MAX_DIRS };
    // start itself is validated in the scripts landing-spot shape: containing entities.xml is a hit
    if (containsEntitiesXml(start)) {
      candidates.push(start);
    }
    walk(start, 1, budget);
  }
  if (candidates.length === 0) {
    return null;
  }
  const depth = (p: string): number => normalizeForCompare(p).split('/').length;
  candidates.sort((left, right) =>
    depth(left) - depth(right) || normalizeForCompare(left).localeCompare(normalizeForCompare(right))
  );
  return candidates[0];
}

function managedDirName(): string {
  try {
    return resolveManagedDirName(
      vscode.workspace.getConfiguration('kbengine').get<string>('managedDir')
    ).name;
  } catch {
    return '.kbengine';
  }
}

function containsEntitiesXml(dir: string): boolean {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some(entry =>
      entry.name === 'entities.xml'
    );
  } catch {
    return false;
  }
}

/**
 * Anchor probing (async face): results are remembered per workspace root; the sync read face (getIndexScanRoots)
 * only accepts remembered values. Single-flight only guards the duplicate disk reads of "a probe in flight"; it does not change the memory rule.
 */
export async function ensureAnchorScanRoot(): Promise<string | null> {
  const workspaceKey = normalizeForCompare(firstWorkspaceFolderPath());
  if (anchorScanRootMemo && anchorScanRootMemo.workspaceKey === workspaceKey) {
    return anchorScanRootMemo.root;
  }
  let root: string | null = null;
  if (!anchorScanRootInflight) {
    anchorScanRootInflight = (async () => {
      const found = probeAnchorScanRootSync();
      // the bounded-deep scan is moved out of the caller's microtask boundary: the activation chain is not held by disk reads
      await Promise.resolve();
      return found;
    })().finally(() => {
      anchorScanRootInflight = null;
    });
  }
  try {
    root = await anchorScanRootInflight;
  } catch {
    root = null; // a probe exception = no release (keep the empty root, the upper layer reports honestly)
  }
  anchorScanRootMemo = { workspaceKey, root };
  return root;
}

/**
 * Anchor release leg: beyond the roots the main legs (config/derived/folder top level) already gave, merge in the remembered anchor
 * root (without re-containing an existing root). All main legs empty and the anchor not located = empty root honestly.
 */
function anchorLegRoots(roots: string[] = []): string[] {
  const memo = anchorScanRootMemo;
  // memory is held per workspace key: an expired key (workspace root changed/cleared) = the sync read face
  // rejects the old anchor, waiting for the async entry to re-probe under the new key
  if (
    !memo ||
    memo.workspaceKey !== normalizeForCompare(firstWorkspaceFolderPath()) ||
    !memo.root ||
    !isDirectory(memo.root)
  ) {
    return roots;
  }
  const anchorRoot = memo.root;
  const anchorKey = normalizeForCompare(anchorRoot);
  if (!roots.some(root => isContained(normalizeForCompare(root), anchorKey))) {
    roots.push(anchorRoot);
  }
  return roots;
}

/**
 * directories skipped when probing inside engine repos (probe noise reduction; not part of the exclusion semantics)
 */
const ENGINE_PROBE_SKIP_DIRS = new Set(['.git', 'node_modules']);

/**
 * engine-subtree exclusion cache (ENGINE-LIB-SCAN-005 blade 2): key = explicit setting value + scan-root set,
 * TTL 5s — findFilesAcrossRoots is also called by hover-level entity-name-targeted def lookups;
 * probing the disk on every call (readdir × scan roots + existsSync × candidates) would put probe IO into the interaction path;
 * within the TTL the same key is reused directly; scan-root/setting changes naturally switch the key and re-probe.
 */
let engineExclusionCache: { key: string; expiresAt: number; roots: string[] } | null = null;

/** test reset: clear the engine-subtree exclusion cache (including the key, so the next call re-probes the disk) */
export function resetEngineSubtreeExclusionCache(): void {
  engineExclusionCache = null;
  embeddedEngineProbeMemo.clear();
}

/**
 * scan roots embedding an engine repo as a child (ENGINE-LIB-SCAN-005 blade 2): the user layout = opening an upper directory containing
 * the engine repo + assets; the engine repo is a workspace **child**, so findEngineRoot searching upward finds nothing;
 * probe the first/second-level subdirectories of each scan root with hasEngineTreeMarker (disk probing only once per cache-refresh round).
 *
 * Listing memo (IDXRECON-15): drops repeat readdirSync of the first/second
 * level between TTL refreshes (re-probes measured 0-1ms, kept out of the
 * targeted-glob path). Directory set changes are picked up at the next
 * refresh (5s TTL or key switch), so an engine repo appearing in a new tree
 * level is seen then, not instantly; the marker check stays one stat per
 * listed directory. Cleared on key switch and test reset.
 */
const embeddedEngineProbeMemo = new Map<string, string[]>();

function probeEmbeddedEngineRoots(root: string): string[] {
  const found: string[] = [];
  const subdirs = (dir: string): string[] => {
    const cached = embeddedEngineProbeMemo.get(dir);
    if (cached) { return cached; }
    const names: string[] = [];
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && !ENGINE_PROBE_SKIP_DIRS.has(entry.name)) {
          names.push(entry.name);
        }
      }
    } catch {
      // unreadable = nothing to probe beneath it; not memoised so a later
      // readable probe is not poisoned
      return [];
    }
    embeddedEngineProbeMemo.set(dir, names);
    return names;
  };
  try {
    for (const level1 of subdirs(root)) {
      const dir1 = path.join(root, level1);
      if (hasEngineTreeMarker(dir1, probe => fs.existsSync(probe))) {
        found.push(dir1);
        continue;
      }
      for (const level2 of subdirs(dir1)) {
        const dir2 = path.join(dir1, level2);
        if (hasEngineTreeMarker(dir2, probe => fs.existsSync(probe))) {
          found.push(dir2);
        }
      }
    }
  } catch {
    // root unreadable = no embedded engine repo to probe
  }
  return found;
}

/**
 * exclusion roots carving engine-subtrees out of business scanning (ENGINE-LIB-SCAN-005 blade 2): the business index
 * (workspace∪assetsRoot) does not take the engine repo; engine corpus goes through a dedicated channel. Candidates:
 *   ① the kbengine.engineRoot explicit setting (accepted only after marker validation, guarding against a misconfigured whole tree being wrongly excluded);
 *   ② a scan root itself/ancestor is an engine repo (findEngineRoot upward) — the workspace = the engine repo or
 *      deep inside it, so the whole root is an engine subtree;
 *   ③ a scan root embedding an engine repo as a child (first/second-level probing, see probeEmbeddedEngineRoots).
 * Absolute-path prefix testing (same rule as isContained), no global exclusion by directory name; an empty array =
 * no engine-repo faces, and every caller's behavior matches pre-blade-2.
 */
export function resolveEngineSubtreeExclusions(): string[] {
  const configRoot =
    vscode.workspace.getConfiguration('kbengine').get<string>('engineRoot', '').trim();
  let workspaceRoot = '';
  try {
    workspaceRoot = (vscode.workspace.workspaceFolders ?? [])[0]?.uri?.fsPath ?? '';
  } catch {
    workspaceRoot = '';
  }
  const explicitAssetsSetting =
    vscode.workspace.getConfiguration('kbengine').get<string>('assetsRoot', '').trim();
  const explicitAssetsRoot = explicitAssetsSetting
    ? resolveAssetsRootForWorkspace(workspaceRoot)
    : '';
  const scanRoots = getIndexScanRoots();
  const key = JSON.stringify([configRoot, ...scanRoots.map(normalizeForCompare).sort()]);
  const now = Date.now();
  if (engineExclusionCache && engineExclusionCache.key === key && now < engineExclusionCache.expiresAt) {
    return engineExclusionCache.roots;
  }
  const exclusions: string[] = [];
  const push = (dir: string | null): void => {
    const norm = dir ? normalizeForCompare(dir) : '';
    if (norm && !exclusions.includes(norm)) {
      exclusions.push(norm);
    }
  };
  if (configRoot && hasEngineTreeMarker(configRoot, probe => fs.existsSync(probe))) {
    // An explicitly selected game assetsRoot can live inside the engine checkout (for example
    // res/sdk_templates/.../python_assets). Keep that project source indexable even when the
    // configured engineRoot is its ancestor; the engine API index has its own discovery path.
    const assetsNestedInConfiguredEngine = explicitAssetsRoot &&
      isContained(normalizeForCompare(configRoot), normalizeForCompare(explicitAssetsRoot)) &&
      !hasEngineTreeMarker(explicitAssetsRoot, probe => fs.existsSync(probe));
    if (!assetsNestedInConfiguredEngine) {
      push(configRoot);
    }
  }
  for (const root of scanRoots) {
    const containingEngineRoot = findEngineRoot(root);
    // findEngineRoot walks upward, so an assetsRoot selected below an engine checkout would
    // otherwise inherit the engine-wide exclusion. Explicit game assets are a business scan
    // root even when physically stored under res/ in the same checkout.
    const rootIsNestedExplicitAssets = Boolean(
      explicitAssetsRoot &&
      containingEngineRoot &&
      isContained(normalizeForCompare(containingEngineRoot), normalizeForCompare(explicitAssetsRoot)) &&
      !hasEngineTreeMarker(explicitAssetsRoot, probe => fs.existsSync(probe))
    );
    if (!rootIsNestedExplicitAssets) {
      push(containingEngineRoot);
    }
    for (const embedded of probeEmbeddedEngineRoots(root)) {
      push(embedded);
    }
  }
  // a key switch (roots / setting change) means the probed trees may differ:
  // drop the listing memo so the new root set is probed on disk
  if (engineExclusionCache && engineExclusionCache.key !== key) {
    embeddedEngineProbeMemo.clear();
  }
  engineExclusionCache = { key, expiresAt: now + 5000, roots: exclusions };
  return exclusions;
}

/**
 * user exclusion glob compile cache (ENGINE-LIB-SCAN-005 blade 3): key = globs JSON; a config
 * change naturally switches the key and recompiles (the compiled result is unrelated to scan roots, so it need not enter engineExclusionCache).
 */
let userExcludeCache: { key: string; matchers: RegExp[] } | null = null;

/** test reset: clear the user exclusion glob compile cache */
export function resetUserScanExcludeCache(): void {
  userExcludeCache = null;
}

/**
 * kbengine.index.scanExcludeGlobs user exclusion fallback (ENGINE-LIB-SCAN-005 blade 3):
 * each glob is compiled to a regex via minimatch.makeRe (dot on) and matched against normalized absolute
 * paths; matching files/directories do not enter the business index (the same integration face as blade 2's engine subtree). A bare directory
 * name shorthand (e.g. kbe) is interpreted as the double-star glob shape "any prefix/kbe/any suffix" —
 * the user's mental model = "exclude this directory". Bad patterns (e.g. an unclosed bracket) are skipped without raising: a config
 * fallback face must not blow up the whole scan over one typo. Empty by default = zero exclusions.
 */
export function getUserScanExcludeMatchers(): RegExp[] {
  const globs = vscode.workspace.getConfiguration('kbengine.index').get<string[]>('scanExcludeGlobs', []);
  const entries = Array.isArray(globs)
    ? globs.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    : [];
  const key = JSON.stringify(entries);
  if (userExcludeCache && userExcludeCache.key === key) {
    return userExcludeCache.matchers;
  }
  const matchers: RegExp[] = [];
  for (const raw of entries) {
    const glob = raw.trim();
    const pattern = glob.includes('*') ? glob : `**/${glob}/**`;
    try {
      matchers.push(minimatch.makeRe(pattern, { dot: true }));
    } catch {
      // bad patterns skipped (the scan is not blown up)
    }
  }
  userExcludeCache = { key, matchers };
  return matchers;
}

/** supported glob shapes → file-name predicates; unrecognized shapes are not walked by hand (only workspace results are returned) */
function matcherForGlob(glob: string): ((name: string) => boolean) | null {
  const extension = /^\*\*\/\*\.([A-Za-z0-9_]+)$/.exec(glob);
  if (extension) {
    return (name: string): boolean => name.endsWith(`.${extension[1]}`);
  }
  const named = /^\*\*\/([^*?[\]{}]+)$/.exec(glob);
  if (named) {
    return (name: string): boolean => name === named[1];
  }
  return null;
}

/** exclude glob → directory-name blacklist (only string shapes are parsed: brace lists or directory-segment forms) */
function excludeDirNames(exclude: vscode.GlobPattern | null | undefined): Set<string> {
  const names = new Set<string>();
  if (typeof exclude !== 'string') {
    return names;
  }
  const braces = /\{([^}]+)\}/.exec(exclude);
  const tokens = braces
    ? braces[1].split(',')
    : [...exclude.matchAll(/\*\*\/([^/]+)\/\*\*/g)].map(match => match[1]);
  for (const token of tokens) {
    const name = token.trim();
    if (name && !name.includes('*')) {
      names.add(name);
    }
  }
  return names;
}

async function walkExternalRoot(
  root: string,
  match: (name: string) => boolean,
  skipDirs: Set<string>,
  merged: Map<string, vscode.Uri>,
  token?: vscode.CancellationToken,
  pathFilter?: (fsPath: string) => boolean,
  /** pruning roots (managed mirror roots ∪ engine subtrees; a prefix hit skips the whole tree) */
  pruneRoots: readonly string[] = []
): Promise<void> {
  if (token?.isCancellationRequested) { return; }
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  let visited = 0;
  for (const entry of entries) {
    if (++visited % 256 === 0) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    if (token?.isCancellationRequested) { return; }
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.git' || skipDirs.has(entry.name)) {
        continue;
      }
      // KODE-RESP-008: managed mirror tree pruning — the external root's own .kbengine/inferred copy
      // skips the whole tree (same shape as engine-subtree pruning, one set since ENGINE-LIB-SCAN-005 blade 2:
      // even the readdir IO is saved, not just post-filtering results; the old traversal would re-enter results,
      // causing the own copy to be indexed twice)
      if (pruneRoots.length > 0) {
        const key = normalizeForCompare(full);
        if (
          pruneRoots.some(
            rootKey => key === rootKey || key.startsWith(rootKey.endsWith('/') ? rootKey : `${rootKey}/`)
          )
        ) {
          continue;
        }
      }
      // path-shape pruning: a directory matching the filter skips the whole tree (engine Lib's thousands of files save
      // even the readdir IO, not just post-filtering results)
      if (pathFilter && !pathFilter(full)) {
        continue;
      }
      await walkExternalRoot(full, match, skipDirs, merged, token, pathFilter, pruneRoots);
      continue;
    }
    if (entry.isFile() && match(entry.name) && !(pathFilter && !pathFilter(full))) {
      merged.set(normalizeForCompare(full), vscode.Uri.file(full));
    }
  }
}

/**
 * KBEngine-surface unified discovery entry (P2 closure): event F12 / ruff lint / config-data diagnostics
 * originally each wrote a local ternary "scan roots exist ? findFilesAcrossRoots : workspace bare glob" —
 * on misconfiguration (explicit assetsRoot unresolvable / assets present but scripts missing) the scan roots
 * were empty, each local ternary fell back to the bare-glob full-disk scan (tools/, dependency trees all came in and masked the config error),
 * bypassing findFilesAcrossRoots' zero-file early exit. Unified into:
 * ① anchor root first (ensureAnchorScanRoot, matching the three faces' original call order: when config/derived/folder
 *    top level are all absent, locate the scripts root by the engine default layout);
 * ② scan roots exist → findFilesAcrossRoots (the narrowed leg, filtering identical to the index face);
 * ③ scan roots empty and misconfigured → [] (zero files honestly, the same gate as the shared entry);
 * ④ a genuine non-KBEngine workspace → workspace bare glob (the old leg; legacyMaxResults only applies to
 *    this leg; truncation on the narrowed leg is sliced by the caller per its business cap, consistent with existing semantics).
 */
export async function findFilesForKbengineSurfaces(
  glob: string,
  exclude?: vscode.GlobPattern | null,
  options?: { legacyMaxResults?: number; token?: vscode.CancellationToken }
): Promise<vscode.Uri[]> {
  await ensureAnchorScanRoot().catch(() => null);
  if (getIndexScanRoots().length > 0) {
    return findFilesAcrossRoots(glob, exclude, options?.token);
  }
  if (!bareGlobFallbackAllowedForWorkspace()) {
    return [];
  }
  return vscode.workspace.findFiles(glob, exclude ?? undefined, options?.legacyMaxResults, options?.token);
}

function managedScanRoots(externalRoots: readonly string[]): string[] {
  const managedDir = resolveManagedDirName(
    vscode.workspace.getConfiguration('kbengine').get<string>('managedDir')
  ).name;
  const folders = (vscode.workspace.workspaceFolders ?? []).flatMap(folder =>
    folder?.uri?.fsPath ? [folder.uri.fsPath] : []
  );
  return [...new Set([...folders, ...externalRoots].map(root => normalizeForCompare(path.join(root, managedDir))))];
}

/** Match watcher events against the roots and exclusions used by KBEngine file discovery. */
export function getKbengineScanScope(excludedDirectories: ReadonlySet<string>): {
  roots: readonly string[];
  includes(file: string): boolean;
} {
  const scanRoots = getIndexScanRoots();
  const roots = scanRoots.length > 0
    ? scanRoots
    : bareGlobFallbackAllowedForWorkspace()
      ? (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath)
      : [];
  const rootKeys = roots.map(normalizeForCompare);
  const exclusions = scanRoots.length > 0
    ? [...resolveEngineSubtreeExclusions(), ...managedScanRoots(getExternalScanRoots())]
    : [];
  const patterns = scanRoots.length > 0 ? getUserScanExcludeMatchers() : [];
  return {
    roots,
    includes(file) {
      const key = normalizeForCompare(file);
      return !exclusions.some(root => isContained(root, key))
        && !patterns.some(pattern => pattern.test(key))
        && rootKeys.some(root => isContained(root, key)
          && !path.posix.relative(root, key).split('/').slice(0, -1).some(dir => excludedDirectories.has(dir)));
    }
  };
}

/**
 * find files across scan roots: the workspace part keeps the original bare-glob call (existing behavior and test rule unchanged),
 * then manual traversal fills in assetsRoots outside the workspace, finally deduplicating by file path.
 */
export async function findFilesAcrossRoots(
  glob: string,
  exclude?: vscode.GlobPattern | null,
  token?: vscode.CancellationToken,
  /**
   * ENGINE-LIB-SCAN-005: the caller's path-shape filter (true = keep). workspace glob
   * results are post-filtered by it, and external root traversal is pruned by it (a matching directory skips the whole tree) — multi-segment
   * path shapes (e.g. kbe/scripts/common/Lib) cannot fit into PY_SCAN_EXCLUDE's single-segment brace
   * glob, so the caller supplies them at the business-semantic layer. Absent means no filtering (generic behavior unchanged).
   */
  pathFilter?: (fsPath: string) => boolean
): Promise<vscode.Uri[]> {
  // PR1 performance telemetry: discovery time split into the workspace glob and external root traversal segments, recording only counts/elapsed,
  // without changing the discovery rule or dedup behavior.
  const discovery = startLanguageServiceOperation('file-discovery');
  // ENGINE-LIB-SCAN-005 blade 2: engine subtrees carved out of business scanning — the three faces share the same managed roots via
  // (workspace glob post-filter + external traversal pruning + final fallback); memo in
  // resolveEngineSubtreeExclusions (hover-level calls do not re-probe the disk).
  const engineExclusions = resolveEngineSubtreeExclusions();
  // blade 3: user exclusion globs (minimatch) merge into the same predicate — workspace glob post-filter and
  // external traversal pruning share it; a matching directory skips the whole tree
  const userExcludeMatchers = getUserScanExcludeMatchers();
  // 2026-11-23 user order (repeated dozens of times): the index scans only assetsRoot/scripts —
  // the bare glob of workspace findFiles matches across all workspace directories; when its coverage ⊋ the scan root,
  // files outside the scan root still enter the results (the main cause of full-disk scans). The narrowing is not a global prefix exclusion here:
  // findFilesAcrossRoots also serves non-index faces (whole-repo spelling gate, types xml references, etc.),
  // and a prefix exclusion would silently shrink those faces' coverage. The narrowing lands in two places:
  // ① getIndexScanRoots only yields scripts (② derived roots ③ absent means not given), so external traversal
  //    and engine-subtree exclusion only cover scripts;
  // ② below, "when a scan root is inside a workspace folder, hang the glob on that subpath" — the workspace
  //    leg matches on the scripts subpath and no longer walks the whole workspace.
  /** the conjunction of blade 2 engine subtrees (prefix) + blade 3 user globs (minimatch) + the caller's shape filter */
  const keepPath = (fsPath: string): boolean => {
    const key = normalizeForCompare(fsPath);
    if (engineExclusions.some(rootKey => isContained(rootKey, key))) {
      return false;
    }
    if (userExcludeMatchers.length > 0 && userExcludeMatchers.some(matcher => matcher.test(key))) {
      return false;
    }
    return pathFilter ? pathFilter(fsPath) : true;
  };
  const merged = new Map<string, vscode.Uri>();
  const scanRootKeys = getIndexScanRoots().map(normalizeForCompare);
  // user order (2026-11-23, repeated dozens of times): **assetsRoot found but the scripts directory absent →
  // no scanning** — never fall back to the assetsRoot body or workspace top level (res/, dependency trees, build
  // artifacts all swept in is waste, not insurance). Applies only when "assetsRoot already resolved": for a KBEngine project,
  // assets present but scripts missing = wrong layout, an empty result reported honestly; when assetsRoot is completely
  // unresolvable (a non-KBEngine repo) it does not count as "scripts not found", and the workspace leg keeps the old bare-glob
  // behavior, so generic python/def faces do not lose their index to the narrowing.
  if (scanRootKeys.length === 0) {
    // P1-2: assetsRoot present but scripts missing = wrong layout, zero files; explicit config exists but resolves
    // nowhere (pointing to a nonexistent directory) = wrong config, also zero files — neither may fall back to a bare
    // workspace glob full-disk scan (sweeping in tools/ and dependency trees to mask the error). Only "a completely
    // unconfigured genuine ordinary Python workspace" keeps the old bare-glob leg (test in
    // bareGlobFallbackAllowedForWorkspace)。
    if (!bareGlobFallbackAllowedForWorkspace()) {
      discovery.end('ok');
      return [];
    }
  }
  const stopWorkspaceGlob = discovery.startSubPhase('workspace-glob');
  // the 2026-11-23 user order (scan only assetsRoot/scripts) performance face: when a scan root sits inside some
  // workspace folder (typically assets/scripts in the kbe repo), hang the glob directly on that subpath
  // — `{folder}/{rel}/**/*.py`, rather than walking the whole workspace with a bare `**/*.py` only for the
  // results to be dropped by keepPath. The bare glob sweeping the workspace top level is exactly the IO source of the 2398-file disk scan.
  // when the scan root is outside the workspace (an external assetsRoot), keep the bare glob + external traversal fill-in;
  // when the scan root is empty and assetsRoot is completely unresolvable (a non-KBEngine repo), likewise keep the bare
  // glob — generic python/def faces do not lose their index to the narrowing (the "assets present but scripts missing"
  // zero-file early exit is already handled by the gate above).
  let base: vscode.Uri[] = [];
  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  const hasRootInsideWorkspace = workspaceFolders.some(folder =>
    scanRootKeys.some(rootKey => isContained(normalizeForCompare(folder.uri.fsPath), rootKey))
  );
  if (hasRootInsideWorkspace) {
    // 2026-11-23 fix: in a multi-folder workspace, every folder containing a scan root narrows on its own
    // (folderForRoot used to take only the first, silently dropping the other folders' scan-root files).
    for (const folder of workspaceFolders) {
      const folderKey = normalizeForCompare(folder.uri.fsPath);
      const rootKey = scanRootKeys.find(rootKey => isContained(folderKey, rootKey));
      if (!rootKey) {
        continue;
      }
      const rel = path.relative(folder.uri.fsPath, rootKey).split(path.sep).join('/');
      const scopedGlob = rel ? `${rel}/${glob}` : glob;
      // P1-3: the glob must use a RelativePattern pinned to **this folder** — a string-form
      // narrowed glob gets matched once per workspace folder by real vscode, and files at the same relative path in other
      // project roots leak into the results as this root (cross-project leakage).
      for (const uri of await vscode.workspace.findFiles(
        new vscode.RelativePattern(folder.uri, scopedGlob),
        exclude,
        undefined,
        token
      )) {
        // the narrowed path also goes through the keepPath post-filter (engine libs/managed mirrors/user exclusions), the same
        // rule as the else branch's bare-glob results — the narrowed glob only saves IO, it does not loosen filtering.
        if (!keepPath(uri.fsPath)) {
          continue;
        }
        merged.set(normalizeForCompare(uri.fsPath), uri);
      }
    }
  } else if (scanRootKeys.length === 0) {
    // scan roots empty and assetsRoot unresolved (a genuine non-KBEngine repo): the workspace leg keeps
    // the bare glob (generic python/def faces do not lose their index to the narrowing). The "assetsRoot present but scripts
    // missing" zero-file early exit is already handled by the gate above and never reaches here.
    //
    // 2026-11-23 user re-check (measured: still a full-disk scan): when the scan roots are non-empty but all outside the workspace
    // (an external assetsRoot), **never** go through the bare workspace glob again — the bare glob matches across all
    // workspace directories, so files outside the scan root still enter the results (the main cause of full-disk scans; the last fix, 2644cb1c,
    // only plugged the "scan root inside the workspace" branch, missing the external roots). External roots are filled in below by
    // walkExternalRoot (getExternalScanRoots); the workspace body is not scanned.
    base = await vscode.workspace.findFiles(glob, exclude, undefined, token);
  }
  // else: scan roots non-empty and all outside the workspace = an external assetsRoot; the workspace leg yields
  // nothing (the scan roots are covered by external traversal), no longer degrading into a full-disk scan.
  stopWorkspaceGlob();
  for (const uri of base) {
    if (!keepPath(uri.fsPath)) {
      continue;
    }
    merged.set(normalizeForCompare(uri.fsPath), uri);
  }
  // KODE-CFG-017: managed-directory (.kbengine/inferred mirror tree) copies are carved out of the merged results,
  // preventing kode's own scan from double-counting mirrors; the directory name follows the kbengine.managedDir setting (which may be a
  // multi-segment relative path like tools/.kbengine); managed roots = each scan root + the relative value, by absolute path
  // Prefix-based decision, not a global purge by identically named segment.
  // KODE-RESP-008: managed roots = **all workspace folders ∪ each external scan root** (the old
  // version only registered the first workspace root — the second workspace and the external roots' own
  // mirrored copies escaped the filter, and external traversal ran after the old pre-filter, adding those copies back into the results).
  // Prune once, uniformly, at the end; external traversal also prunes by this set (zero readdir in managed subtrees).
  const externalRoots = getExternalScanRoots();
  const managedRoots = managedScanRoots(externalRoots);
  // Prune root set = managed mirror roots ∪ engine repo subtrees (cut 2): walkExternalRoot skips whole
  // subtrees by prefix, and the final filterManagedDirCopies does a fallback pass over all sources.
  const pruneRoots: string[] = [...managedRoots];
  for (const engineRootKey of engineExclusions) {
    if (!pruneRoots.includes(engineRootKey)) {
      pruneRoots.push(engineRootKey);
    }
  }
  try {
    const match = matcherForGlob(glob);
    if (match) {
      const skipDirs = excludeDirNames(exclude);
      const stopExternalWalk = discovery.startSubPhase('external-walk');
      for (const root of externalRoots) {
        if (token?.isCancellationRequested) { break; }
        await walkExternalRoot(root, match, skipDirs, merged, token, keepPath, pruneRoots);
      }
      stopExternalWalk();
    }
  } catch {
    // External-root traversal failure does not drag down workspace results (the scan degrades to whatever range is available)
  }
  // Unified final filter (RESP-008): workspace glob results and external traversal results are pruned by the same
  // root set (managed roots ∪ engine repo subtrees, cut 2) in one pass (the old final pass filtered only by the first workspace
  // managed root prefix, so external root / second workspace copies re-entered the results); beyond traversal pruning,
  // managed/engine copies from any source get this final fallback
  if (pruneRoots.length > 0) {
    const kept = new Set(filterManagedDirCopies([...merged.keys()], pruneRoots));
    for (const key of merged.keys()) {
      if (!kept.has(key)) {
        merged.delete(key);
      }
    }
  }
  discovery.countFileDiscovery(merged.size);
  discovery.end('ok');
  return [...merged.values()];
}
