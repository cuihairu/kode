/**
 * Repo-declared shareable dev profile (IDE-CHANGE-005 / IDE-CHANGE-006):
 * the declaration file `.kode/dev-profiles.json` lives inside the repo and
 * carries RELATIVE paths, so two checkouts of the same repo resolve the same
 * declaration to their own absolute roots; the machine-local engine root
 * (existing kbengine.engineRoot setting / personal profile) overrides the
 * declaration's engine-root hint per checkout.
 *
 * Credential isolation (IDE-CHANGE-006) lives in toShareableDeclaration: the
 * shareable face is a strict whitelist (displayName / assetsRoot /
 * engineRoot / interpreterPath), the function never even receives the
 * hot-reload channel config — only a boolean saying one exists, which turns
 * into a "dropped" note. Runtime credentials keep coming from the personal
 * (workspaceState) profile, which sharing never touches.
 *
 * Pure module: no vscode import; the command layer owns file IO and UI.
 */

import * as path from 'path';

export const SHARED_DEV_PROFILES_RELATIVE_PATH = '.kode/dev-profiles.json';

/** One shareable declaration entry: repo-relative paths, no credentials. */
export interface SharedDevProfileDeclaration {
  displayName: string;
  /** Repo-relative ('.' = checkout root). */
  assetsRoot: string;
  /** Repo-relative hint; '' = unset (each machine overrides locally). */
  engineRoot: string;
  /** Repo-relative hint; '' = unset. */
  interpreterPath: string;
}

export interface ParsedSharedDevProfiles {
  profiles: SharedDevProfileDeclaration[];
  /** Entries dropped with their honest reasons (name as declared, or '(unnamed)'). */
  skipped: Array<{ displayName: string; reason: string }>;
}

/** Field whitelist — anything else in the JSON is ignored on read, never copied on write. */
function parseDeclarationEntry(value: unknown): { declaration: SharedDevProfileDeclaration } | { reason: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { reason: 'entry is not an object' };
  }
  const record = value as Record<string, unknown>;
  if (typeof record.displayName !== 'string' || record.displayName.length === 0) {
    return { reason: 'displayName missing or empty' };
  }
  if (typeof record.assetsRoot !== 'string' || record.assetsRoot.length === 0) {
    return { reason: 'assetsRoot missing or empty' };
  }
  return {
    declaration: {
      displayName: record.displayName,
      assetsRoot: record.assetsRoot,
      engineRoot: typeof record.engineRoot === 'string' ? record.engineRoot : '',
      interpreterPath: typeof record.interpreterPath === 'string' ? record.interpreterPath : ''
    }
  };
}

export function parseSharedDevProfiles(content: string): { kind: 'ok'; parsed: ParsedSharedDevProfiles } | { kind: 'unparsable'; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    return { kind: 'unparsable', reason: error instanceof Error ? error.message : String(error) };
  }
  const profilesRaw =
    parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>).profiles
      : undefined;
  if (!Array.isArray(profilesRaw)) {
    return { kind: 'unparsable', reason: 'no "profiles" array' };
  }
  const profiles: SharedDevProfileDeclaration[] = [];
  const skipped: ParsedSharedDevProfiles['skipped'] = [];
  for (const entry of profilesRaw) {
    const outcome = parseDeclarationEntry(entry);
    if ('declaration' in outcome) {
      profiles.push(outcome.declaration);
    } else {
      const name =
        entry !== null && typeof entry === 'object' && typeof (entry as Record<string, unknown>).displayName === 'string'
          ? ((entry as Record<string, unknown>).displayName as string)
          : '(unnamed)';
      skipped.push({ displayName: name, reason: outcome.reason });
    }
  }
  return { kind: 'ok', parsed: { profiles, skipped } };
}

export interface ResolvedSharedDevProfile {
  assetsRoot: string;
  /** Local override wins over the declaration hint; '' = neither set. */
  engineRoot: string;
  interpreterPath: string | null;
}

/** Resolve one declaration's relative paths against THIS checkout root. */
export function resolveSharedDevProfileAt(
  declaration: SharedDevProfileDeclaration,
  checkoutRoot: string
): ResolvedSharedDevProfile {
  const resolve = (value: string): string =>
    value.length === 0 ? '' : (path.isAbsolute(value) ? value : path.resolve(checkoutRoot, value));
  return {
    assetsRoot: resolve(declaration.assetsRoot),
    engineRoot: resolve(declaration.engineRoot),
    interpreterPath: resolve(declaration.interpreterPath) || null
  };
}

/** Machine-local engine root (trimmed setting value) overrides the declaration hint. */
export function applyLocalEngineOverride(resolvedEngineRoot: string, localSettingEngineRoot: string): string {
  const local = localSettingEngineRoot.trim();
  return local.length > 0 ? local : resolvedEngineRoot;
}

/**
 * Relative path of p inside checkoutRoot, or '' when p is empty or lives
 * outside the checkout (unshareable as a relative path; absolute machine
 * paths never enter the shared file).
 */
function relativizeInsideCheckout(p: string, checkoutRoot: string): { value: string; shareable: boolean } {
  if (p.length === 0) {
    return { value: '', shareable: true };
  }
  const relative = path.relative(checkoutRoot, p);
  // '' = the checkout root itself (inside, shareable as '.'); '..' or an
  // absolute result means outside the checkout (unshareable as relative).
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return { value: '', shareable: false };
  }
  return { value: relative, shareable: true };
}

export type ShareableOutcome =
  | { kind: 'ok'; declaration: SharedDevProfileDeclaration; dropped: string[] }
  | { kind: 'unshareable'; reason: string };

/** Minimal input face: the sharer never sees credential-bearing fields at all. */
export interface ShareableProfileInput {
  displayName: string;
  assetsRoot: string;
  engineRoot: string;
  interpreterPath: string | null;
  /** True when the personal profile carries a hot-reload channel config. */
  hasHotReloadConfig: boolean;
}

/**
 * IDE-CHANGE-006: build the shareable declaration from a personal profile.
 * Whitelist only — the hot-reload channel config (deploy targets/credentials)
 * and anything else never enters the output; fields that cannot be expressed
 * relative to the checkout are dropped with honest notes.
 */
export function toShareableDeclaration(input: ShareableProfileInput, checkoutRoot: string): ShareableOutcome {
  const assets = relativizeInsideCheckout(input.assetsRoot, checkoutRoot);
  if (!assets.shareable) {
    return {
      kind: 'unshareable',
      reason: `assetsRoot lives outside this checkout (${input.assetsRoot}) — nothing shareable to write`
    };
  }
  const dropped: string[] = [];
  if (input.hasHotReloadConfig) {
    dropped.push('hot-reload channel config not copied (it stays in your personal profile)');
  }
  const engine = relativizeInsideCheckout(input.engineRoot, checkoutRoot);
  if (!engine.shareable) {
    dropped.push('engineRoot left out of the shared file (outside this checkout; override it locally per machine)');
  }
  let interpreter = { value: '', shareable: true };
  if (input.interpreterPath) {
    interpreter = relativizeInsideCheckout(input.interpreterPath, checkoutRoot);
    if (!interpreter.shareable) {
      dropped.push('interpreterPath left out of the shared file (outside this checkout)');
    }
  }
  return {
    kind: 'ok',
    declaration: {
      displayName: input.displayName,
      assetsRoot: assets.value.length === 0 ? '.' : assets.value,
      engineRoot: engine.value,
      interpreterPath: interpreter.value
    },
    dropped
  };
}

/** Stable serialization for the shared file. */
export function renderSharedDevProfilesJson(profiles: readonly SharedDevProfileDeclaration[]): string {
  return `${JSON.stringify({ version: 1, profiles: [...profiles] }, null, 2)}\n`;
}

/**
 * Merge one entry into existing file content: same displayName replaces its
 * entry, every other entry is preserved byte-for-byte semantics (re-emitted
 * as parsed). existingContent null = fresh file.
 */
export function mergeSharedDevProfileEntry(
  existingContent: string | null,
  entry: SharedDevProfileDeclaration
): { kind: 'ok'; json: string; replaced: boolean } | { kind: 'unparsable'; reason: string } {
  if (existingContent === null) {
    return { kind: 'ok', json: renderSharedDevProfilesJson([entry]), replaced: false };
  }
  const parsed = parseSharedDevProfiles(existingContent);
  if (parsed.kind === 'unparsable') {
    return parsed;
  }
  const others = parsed.parsed.profiles.filter(profile => profile.displayName !== entry.displayName);
  return {
    kind: 'ok',
    json: renderSharedDevProfilesJson([...others, entry]),
    replaced: others.length !== parsed.parsed.profiles.length
  };
}
