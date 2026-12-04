/**
 * The workspace folder-coloring pure core (FOLDER-COLOR-001 chartered 2026-11-18): "give workspace directories
 * colored icons/badges by path semantics, with a switch" — assetsRoot->assets, venv->virtual env,
 * docs->docs, configs->configs, logs->logs, scripts/<role>/->process colors (sharing the breadcrumb batch
 * PROC-BREADCRUMB-001's ProcessOwnershipSpec semantics).
 *
 * Zero vscode, zero IO: the rule set and enabled state are injected by the caller; this core only does glob matching and
 * the semantics->face mapping. The capability boundary is honest: the native Explorer has no folder-background API, so
 * this feature only decorates "files" (FileDecorationProvider) + its own tree views; directories themselves are not decorated.
 */

import { resolveScriptRole, type ProcessName } from './processOwnershipLens';

/** The semantic name (the stable vocabulary mapping rules to icon assets one to one) */
export type FolderColorSemantic = 'assets' | 'venv' | 'docs' | 'configs' | 'logs' | 'process';

/** The semantics' face keys: five directory semantics + four processes (process colors reuse the breadcrumb batch's ProcessName vocabulary) */
export type FolderColorFaceKey = FolderColorSemantic | ProcessName;

/** Semantics -> single-letter badge + theme color id (a badge of <=1 character is the FileDecoration API's hard limit) */
export interface FolderColorFace {
  readonly badge: string;
  readonly colorId: string;
  /** The semantic full name for the badge tooltip (the caller does l10n/assembly) */
  readonly semantic: FolderColorSemantic;
  /** The process the process semantics resolved; for non-process semantics = null */
  readonly process: ProcessName | null;
}

/** The palette: the charts.* family, the same family as hotReloadFileDecorations (theme built-in color table, light/dark adaptive);
 * venv uses descriptionForeground's muted gray (the default muted criteria); process colors follow the breadcrumb batch's process vocabulary */
const SEMANTIC_FACES: Readonly<Record<FolderColorFaceKey, { badge: string; colorId: string }>> = {
  assets: { badge: 'A', colorId: 'charts.orange' },
  venv: { badge: 'V', colorId: 'descriptionForeground' },
  docs: { badge: 'D', colorId: 'charts.blue' },
  configs: { badge: 'C', colorId: 'charts.purple' },
  logs: { badge: 'L', colorId: 'charts.red' },
  // process is the "family key": the runtime's real face takes the resolved process (baseapp/cellapp/
  // client/bots each carry their own entry); this entry exists only to complete the Record and is never hit directly
  process: { badge: 'P', colorId: 'charts.green' },
  baseapp: { badge: 'B', colorId: 'charts.blue' },
  cellapp: { badge: 'C', colorId: 'charts.green' },
  client: { badge: 'U', colorId: 'charts.yellow' },
  bots: { badge: 'T', colorId: 'charts.purple' }
};

/** User-configurable rules (glob + semantic name + switch); hit exclusivity = the first winner in array order */
export interface FolderColorRule {
  readonly glob: string;
  readonly semantic: FolderColorSemantic;
  readonly enabled: boolean;
}

/**
 * The built-in default rules (order = priority order): the assetsRoot subtree first (the asset root is a profile-derived
 * path, expanded at parse time via the `{assetsRoot}` placeholder); venv/docs/configs/logs match by directory name
 * across the whole tree (a same-named directory at any depth hits); the scripts subtree by process color. That is the
 * default; the user may override by narrowing/reordering the custom rules array.
 */
export const DEFAULT_FOLDER_COLOR_RULES: readonly FolderColorRule[] = [
  { glob: '{assetsRoot}/**', semantic: 'assets', enabled: true },
  { glob: '**/{venv,.venv}/**', semantic: 'venv', enabled: true },
  { glob: '**/docs/**', semantic: 'docs', enabled: true },
  { glob: '**/configs/**', semantic: 'configs', enabled: true },
  { glob: '**/logs/**', semantic: 'logs', enabled: true },
  { glob: '**/scripts/**', semantic: 'process', enabled: true }
];

/** The resolution context (all injected by the caller; this core does zero IO) */
export interface FolderColorResolveContext {
  /** The workspace root (the anchor for relative globs; path separators unified to /) */
  readonly workspaceRoot: string;
  /** The active profile's asset root (no profile or unrecorded = undefined; `{assetsRoot}` rules are skipped) */
  readonly assetsRoot?: string;
  /** The user's rule set (omitted = the built-in defaults) */
  readonly rules?: readonly FolderColorRule[];
  /** Whether the target path is a directory (a directory must also be able to hit a trailing-double-star rule — a sentinel segment is appended before matching) */
  readonly isDirectory?: boolean;
}

/** Path normalization: \ -> / (measured: both platforms deliver either), repeated separators collapsed */
function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+/g, '/');
}

/** glob -> RegExp (a zero-dependency micro-implementation): a whole-segment double star = any across segments
 * (a mid-segment double star = zero or more directory layers; a segment-trailing double star = everything
 * remaining), single star = anything within a segment, question mark = one character, braces = alternatives
 * (non-nested); everything else escaped literally. Dot-prefixed directory names match literally. Never write a
 * literal glob containing star-slash inside a comment — it would close this block comment early (tripped on for real) */
export function globToRegExp(glob: string): RegExp {
  const normalized = normalizePath(glob);
  let source = '^';
  let i = 0;
  while (i < normalized.length) {
    const char = normalized[i];
    if (char === '*') {
      if (normalized[i + 1] === '*') {
        const prev = i > 0 ? normalized[i - 1] : '';
        const next = normalized[i + 2] ?? '';
        if ((prev === '' || prev === '/') && (next === '' || next === '/')) {
          // A whole-segment `**`: mid-segment (`**/`) = zero or more directory layers (it carries its own trailing separator, so the
          // following `/` is absorbed too); segment-trailing = everything remaining (separators included)
          if (next === '/') {
            source += '(?:.*/)?';
            i += 3;
          } else {
            source += '.*';
            i += 2;
          }
        } else {
          source += '.*'; // A `**` embedded mid-segment is treated as a cross-segment wildcard (a rare form, read broadly)
          i += 2;
        }
      } else {
        source += '[^/]*';
        i += 1;
      }
    } else if (char === '?') {
      source += '[^/]';
      i += 1;
    } else if (char === '{') {
      const end = normalized.indexOf('}', i);
      if (end < 0) {
        source += '\\{';
        i += 1;
      } else {
        const body = normalized
          .slice(i + 1, end)
          .split(',')
          .map(alternative => alternative.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('|');
        source += `(?:${body})`;
        i = end + 1;
      }
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(`${source}$`);
}

/** The `{assetsRoot}` placeholder expansion (expansion precedes glob compilation; no conflict with the `{a,b}` alternative syntax) */
function expandRuleGlob(glob: string, ctx: FolderColorResolveContext): string | null {
  if (!glob.includes('{assetsRoot}')) {
    return glob;
  }
  const root = ctx.assetsRoot?.trim();
  if (!root) {
    return null; // no asset root = the rule has nothing to expand into, honestly no hit
  }
  return glob.split('{assetsRoot}').join(normalizePath(root));
}

/**
 * Semantic resolution: scan the rule array in order, skip enabled=false, the first hit wins (exclusive; the user's
 * reordering is the override). The process semantic hands to resolveScriptRole for the process (the same
 * resolution chain as the breadcrumb batch; unresolved = the rule stays out, keep scanning later rules — honest
 * criteria, no guessing). Both directories and files come in (the verdict is purely path-based); "files only" is
 * filtered at the provider face.
 */
export function resolveFolderColor(fsPath: string, ctx: FolderColorResolveContext): FolderColorFace | null {
  const rules = ctx.rules ?? DEFAULT_FOLDER_COLOR_RULES;
  const workspaceRoot = normalizePath(ctx.workspaceRoot);
  const absolute = normalizePath(fsPath);
  let relative: string | null = null;
  if (absolute.startsWith(`${workspaceRoot}/`)) {
    relative = absolute.slice(workspaceRoot.length + 1);
  }
  for (const rule of rules) {
    if (!rule.enabled) {
      continue;
    }
    const pattern = expandRuleGlob(rule.glob, ctx);
    if (pattern === null) {
      continue;
    }
    const matcher = globToRegExp(pattern);
    // An absolute-form glob (the expanded `{assetsRoot}` etc.): starts with / or a drive letter; everything else
    // matches relative to the workspace root
    const absolutePattern = pattern.startsWith('/') || /^[A-Za-z]:/.test(pattern);
    // A directory hitting itself: rule globs are mostly trailing-double-star forms (requiring a subpath),
    // so the directory itself (e.g. docs) matches nothing. Append a sentinel subsegment and re-test so a directory eats its own rule.
    const probe = ctx.isDirectory
      ? (absolutePattern ? `${absolute}/__kode_dir__` : (relative !== null ? `${relative}/__kode_dir__` : null))
      : null;
    const hit =
      (absolutePattern ? matcher.test(absolute) : relative !== null && matcher.test(relative)) ||
      (probe !== null && matcher.test(probe));
    if (!hit) {
      continue;
    }
    if (rule.semantic === 'process') {
      const process = resolveScriptRole(fsPath);
      if (!process) {
        continue; // A file directly under scripts/ cannot resolve a process: the rule stays out, no guessing
      }
      const entry = SEMANTIC_FACES[process];
      return { badge: entry.badge, colorId: entry.colorId, semantic: 'process', process };
    }
    const entry = SEMANTIC_FACES[rule.semantic];
    return { badge: entry.badge, colorId: entry.colorId, semantic: rule.semantic, process: null };
  }
  return null;
}

/** The Kode theme family verdict: the label hits contributes.themes' "KBEngine" prefix family
 * (truth source = package.json; the loader face reads the package and injects; this core does no IO) */
export function isKodeThemeFamily(themeLabel: string, kodeThemeLabels: readonly string[]): boolean {
  if (themeLabel.startsWith('KBEngine')) {
    return true; // The prefix fallback (a theme label tweak still belongs to the family)
  }
  return kodeThemeLabels.includes(themeLabel);
}

/**
 * The enable gate (the 2026-11-27 user-ordered revision): only `kbengine.folderColors.enabled` is read —
 * on = enabled, regardless of the current theme (the old "double-condition gate: must be the Kode theme family"
 * is abolished; the themeLabel/kodeThemeLabels parameters are kept to keep the caller's signature unchanged and no longer participate).
 */
export function folderColorsActive(enabled: boolean, _themeLabel: string, _kodeThemeLabels: readonly string[]): boolean {
  return enabled;
}
