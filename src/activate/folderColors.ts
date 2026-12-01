/**
 * Workspace directory colouring wiring (FOLDER-COLOR-001): FileDecorationProvider registration +
 * dual-condition gate (switch on + Kode theme family) + live shutdown on configuration/theme changes.
 *
 * Gate criteria (user order 2026-11-18 final version): `kbengine.folderColors.enabled`=true
 * and `workbench.colorTheme` hits the Kode theme family (the "KBEngine" prefix label family in package.json contributes.themes
 * -- family membership is decided by prefix, no package reconciliation needed); if either is not
 * satisfied there is zero decoration output, no different from not being installed. Switching away from a Kode theme stops immediately (onDidChangeConfiguration
 * triggers provider.refresh + the onGateChanged callback so the own tree views swap/remove icons in sync).
 * The source-of-truth rule set reads `kbengine.folderColors.rules` (first entry in array order wins), unconfigured =
 * built-in default; dirty configuration entries are filtered out, honestly, no guessing.
 */

import * as vscode from 'vscode';

import { resolveActiveProfile } from '../activeProfile';
import {
  DEFAULT_FOLDER_COLOR_RULES,
  folderColorsActive,
  resolveFolderColor,
  type FolderColorRule,
  type FolderColorSemantic
} from '../backend/folderColorRules';
import { FolderColorDecorationProvider } from '../folderColorDecorations';
import type { TreeIconPathOverride } from '../explorerProvidersModel';

/** Legal semantic name vocabulary (for rules configuration validation, one-to-one with the pure core types) */
const KNOWN_SEMANTICS: ReadonlySet<string> = new Set<string>([
  'assets',
  'venv',
  'docs',
  'configs',
  'logs',
  'process'
]);

/** Kode theme family = label prefix (source of truth package.json contributes.themes; the whole family shares the prefix) */
export const KODE_THEME_LABEL_PREFIX = 'KBEngine';

/** Four grouping categories of the entity tree (same value domain as definitionWorkspace's DefinitionCategory) */
export type FolderColorGroupCategory = 'type' | 'entity' | 'interface' | 'component';

/**
 * Coloured SVG icons for the entity tree groups (FOLDER-COLOR-001 face (2): own view, TreeItem.iconPath
 * official API; assets under resources/icons/folder-colors/, one-to-one with the semantic rules).
 * Gate off (either condition missing) = undefined -> ExplorerGroupItem falls back to the default ThemeIcon.
 */
export function folderColorGroupIconPath(
  extensionUri: vscode.Uri,
  category: FolderColorGroupCategory,
  active: boolean
): TreeIconPathOverride | undefined {
  if (!active) {
    return undefined;
  }
  return vscode.Uri.joinPath(extensionUri, 'resources', 'icons', 'folder-colors', `group-${category}.svg`);
}

export interface FolderColorActivationDeps {
  readonly context: vscode.ExtensionContext;
  /** Callback fired when the gate flips (own tree views swap/remove group icons) */
  readonly onGateChanged: () => void;
}

/** Read the master switch (default true; 2026-11-27 user order: enabled means on, no theme linkage) */
export function folderColorsEnabledFromConfig(config: { get<T>(section: string, defaultValue: T): T }): boolean {
  return config.get<boolean>('folderColors.enabled', true);
}

/** rules configuration read + validation: non-array / all dirty = built-in default; dirty entry fields filtered out (glob non-empty string +
 * semantic in the vocabulary; enabled defaults to true). Array order is the hit priority order, kept as is */
export function folderColorRulesFromConfig(raw: unknown): readonly FolderColorRule[] {
  if (!Array.isArray(raw)) {
    return DEFAULT_FOLDER_COLOR_RULES;
  }
  const rules: FolderColorRule[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const candidate = entry as { glob?: unknown; semantic?: unknown; enabled?: unknown };
    if (typeof candidate.glob !== 'string' || candidate.glob.length === 0) {
      continue;
    }
    if (typeof candidate.semantic !== 'string' || !KNOWN_SEMANTICS.has(candidate.semantic)) {
      continue;
    }
    rules.push({
      glob: candidate.glob,
      semantic: candidate.semantic as FolderColorSemantic,
      enabled: typeof candidate.enabled === 'boolean' ? candidate.enabled : true
    });
  }
  return rules;
}

/** Multi-root workspace: whichever root contains the target file is the relative anchor (none contains = not resolved) */
function workspaceRootFor(fsPath: string): string | null {
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const folder of folders) {
    const root = folder.uri.fsPath.replace(/\\/g, '/');
    const target = fsPath.replace(/\\/g, '/');
    if (target === root || target.startsWith(`${root}/`)) {
      return folder.uri.fsPath;
    }
  }
  return null;
}

/** Current value of the enable gate (2026-11-27 user order: only enabled counts; the theme no longer takes part; evaluated live each time) */
export function folderColorsGateNow(enabled: boolean, themeLabel: string): boolean {
  return folderColorsActive(enabled, themeLabel, []);
}

/** Wiring: register the provider + configuration/theme change listeners (gate/rule changes re-render immediately) */
export function activateFolderColorDecorations(deps: FolderColorActivationDeps): FolderColorDecorationProvider {
  const { context } = deps;
  const readEnabled = () =>
    folderColorsEnabledFromConfig(vscode.workspace.getConfiguration('kbengine'));
  const readThemeLabel = () => vscode.workspace.getConfiguration('workbench').get<string>('colorTheme', '');
  const readRules = () => folderColorRulesFromConfig(vscode.workspace.getConfiguration('kbengine').get('folderColors.rules'));

  const provider = new FolderColorDecorationProvider({
    isActive: () => folderColorsGateNow(readEnabled(), readThemeLabel()),
    resolveFace: (fsPath, isDirectory) => {
      const workspaceRoot = workspaceRootFor(fsPath);
      if (workspaceRoot === null) {
        return null;
      }
      const profile = resolveActiveProfile(context.workspaceState);
      return resolveFolderColor(fsPath, {
        workspaceRoot,
        assetsRoot: profile?.assetsRoot || undefined,
        rules: readRules(),
        isDirectory
      });
    },
    isDirectory: async fsPath => {
      try {
        const stat = await vscode.workspace.fs.stat(vscode.Uri.file(fsPath));
        // FileType truth value tested bitwise for directory (File=1/Directory=2; same test as logErrorScan,
        // numeric literals for compatibility with fake-vscode which has no FileType enum face)
        return (stat.type & 2) !== 0;
      } catch {
        return false;
      }
    }
  });

  context.subscriptions.push(vscode.window.registerFileDecorationProvider(provider));
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(event => {
      if (
        event.affectsConfiguration('kbengine.folderColors') ||
        event.affectsConfiguration('workbench.colorTheme')
      ) {
        provider.refresh();
        deps.onGateChanged();
      }
    })
  );
  context.subscriptions.push(provider);
  return provider;
}
