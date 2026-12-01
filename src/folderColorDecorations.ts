/**
 * Workspace directory colouring, file tree badge rendering (FOLDER-COLOR-001): maps the path
 * semantic face resolved by the pure core into FileDecoration (badge single letter + ThemeColor +
 * tooltip). Capability boundary stated honestly: VS Code has no native Explorer folder
 * background colour API, so this face only decorates "files" -- directories themselves get zero
 * output (pin: directories are never misreported); with the dual-condition gate (switch + Kode
 * theme family) off there is zero decoration output. Reads/decisions go through injected faces;
 * tests use fakes of the same shape (aligned with the hotReloadFileDecorations precedent).
 */

import * as vscode from 'vscode';

import type { FolderColorFace, FolderColorSemantic } from './backend/folderColorRules';
import { l10nText } from './nlsRuntime';

export interface FolderColorDecorationDeps {
  /** Dual-condition gate (switch on + Kode theme family, user order final wording); evaluated on every render */
  isActive(): boolean;
  /** Path semantic resolution (pure core injection; null = no rule hit, no decoration). Directories may be passed too (a directory's own colouring) */
  resolveFace(fsPath: string, isDirectory: boolean): FolderColorFace | null;
  /** Directory check (only files are decorated, directories themselves get zero output -- no folder background colour API, honestly not faked) */
  isDirectory(fsPath: string): boolean | Promise<boolean>;
}

/** Semantic -> display name (for tooltips; goes through l10n call-time evaluation, so a language switch takes effect immediately) */
function semanticLabelOf(semantic: FolderColorSemantic): string {
  switch (semantic) {
    case 'assets':
      return l10nText('Assets');
    case 'venv':
      return l10nText('Virtual environment');
    case 'docs':
      return l10nText('Docs');
    case 'configs':
      return l10nText('Configs');
    case 'logs':
      return l10nText('Logs');
    case 'process':
      return l10nText('Process scripts');
  }
}

/** tooltip: semantic name (+ process face with the process name attached) */
export function folderColorTooltipOf(face: FolderColorFace): string {
  const label = semanticLabelOf(face.semantic);
  return face.process ? `${label} · ${face.process}` : label;
}

/** File tree badge provider: gate off / directory / no hit = undefined; hit = badge + colour + tooltip */
export class FolderColorDecorationProvider implements vscode.FileDecorationProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;

  constructor(private readonly deps: FolderColorDecorationDeps) {}

  async provideFileDecoration(
    uri: vscode.Uri,
    _token: vscode.CancellationToken
  ): Promise<vscode.FileDecoration | undefined> {
    if (!this.deps.isActive()) {
      return undefined;
    }
    const isDir = await this.deps.isDirectory(uri.fsPath);
    const face = this.deps.resolveFace(uri.fsPath, isDir);
    if (face === null) {
      return undefined;
    }
    return new vscode.FileDecoration(face.badge, folderColorTooltipOf(face), new vscode.ThemeColor(face.colorId));
  }

  /** Gate/rule/theme change notification (VS Code re-renders the badges) */
  refresh(): void {
    this.emitter.fire(undefined);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
