/**
 * Explorer badges for the active profile's two roots (2026-11-24 user request): the recognised
 * engineRoot / assetsRoot directories get a FileDecoration in the file tree (badge + theme colour
 * + tooltip), giving a permanent visible anchor for "where these two directories are". Complements
 * FOLDER-COLOR-001: that face only decorates "files" (directories get zero output); this face only
 * decorates the two root directories themselves and has no switch -- the two roots are facts
 * recorded in the profile, not a decoration preference. Source = active profile fields first, an
 * empty axis falls back to the same-named kbengine.* setting; a root not on disk = not marked (a
 * ghost path is honestly not decorated). Reads/decisions go through injected faces; tests use fakes
 * of the same shape (aligned with the folderColorDecorations precedent).
 */

import * as fs from 'fs';
import * as vscode from 'vscode';

import { resolveActiveProfile } from './activeProfile';
import { l10nText } from './nlsRuntime';

export interface ExplorerRootDecorationDeps {
  /** Current engineRoot value (profile first, empty axis falls back to settings; '' = not recognised) */
  engineRoot(): string;
  /** Current assetsRoot value (same as above) */
  assetsRoot(): string;
  /** Whether the directory is on disk (a missing root is not marked; exception = not on disk) */
  exists(fsPath: string): boolean;
}

export interface ExplorerRootFace {
  badge: string;
  colorId: string;
  tooltip: string;
}

/**
 * Path identity check: whole-string comparison after normalising separators and trailing separators; on win32 the whole
 * path is also lower-cased (differences such as drive letter case do not mis-split); empty strings are never equal
 * (unrecognised axes are not marked).
 */
export function sameExplorerRootPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const normalize = (value: string): string => {
    const unified = value.replace(/\\/g, '/').replace(/\/+$/, '');
    return platform === 'win32' ? unified.toLowerCase() : unified;
  };
  const a = normalize(left);
  return a.length > 0 && a === normalize(right);
}

/** Axis label (for tooltips; goes through l10n call-time evaluation, so a language switch takes effect immediately) */
function explorerRootLabelOf(axis: 'engine' | 'assets'): string {
  return axis === 'engine'
    ? l10nText('KBEngine engine root')
    : l10nText('KBEngine assets root');
}

/**
 * Two-root face resolution (pure core): engine = K/blue, assets = A/orange, same directory = KA/blue;
 * both axes unrecognised / root not on disk / path not hit = undefined (zero decoration output).
 */
export function resolveExplorerRootFace(
  fsPath: string,
  deps: ExplorerRootDecorationDeps
): ExplorerRootFace | undefined {
  const engineRoot = deps.engineRoot();
  const assetsRoot = deps.assetsRoot();
  const engineMarked =
    engineRoot !== '' && deps.exists(engineRoot) && sameExplorerRootPath(fsPath, engineRoot);
  const assetsMarked =
    assetsRoot !== '' && deps.exists(assetsRoot) && sameExplorerRootPath(fsPath, assetsRoot);
  if (!engineMarked && !assetsMarked) {
    return undefined;
  }
  if (engineMarked && assetsMarked) {
    return {
      badge: 'KA',
      colorId: 'charts.blue',
      tooltip: `${explorerRootLabelOf('engine')} + ${explorerRootLabelOf('assets')}`
    };
  }
  return engineMarked
    ? { badge: 'K', colorId: 'charts.blue', tooltip: explorerRootLabelOf('engine') }
    : { badge: 'A', colorId: 'charts.orange', tooltip: explorerRootLabelOf('assets') };
}

/** File tree badge provider: only decorates the two root directories themselves, zero output for other paths */
export class ExplorerRootDecorationProvider implements vscode.FileDecorationProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;

  constructor(private readonly deps: ExplorerRootDecorationDeps) {}

  provideFileDecoration(
    uri: vscode.Uri,
    _token: vscode.CancellationToken
  ): vscode.FileDecoration | undefined {
    const face = resolveExplorerRootFace(uri.fsPath, this.deps);
    if (!face) {
      return undefined;
    }
    return new vscode.FileDecoration(face.badge, face.tooltip, new vscode.ThemeColor(face.colorId));
  }

  /** Profile switch / root setting change notification (VS Code re-renders the badges) */
  refresh(): void {
    this.emitter.fire(undefined);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** Production wiring face: profile fields first, empty axis falls back to the same-named kbengine.* setting */
export function explorerRootDecorationDeps(
  context: vscode.ExtensionContext
): ExplorerRootDecorationDeps {
  const readSettingRoot = (section: string): string =>
    vscode.workspace.getConfiguration('kbengine').get<string>(section, '') ?? '';
  return {
    engineRoot: () => resolveActiveProfile(context.workspaceState)?.engineRoot || readSettingRoot('engineRoot'),
    assetsRoot: () => resolveActiveProfile(context.workspaceState)?.assetsRoot || readSettingRoot('assetsRoot'),
    exists: fsPath => {
      try {
        return fs.statSync(fsPath).isDirectory();
      } catch {
        return false;
      }
    }
  };
}
