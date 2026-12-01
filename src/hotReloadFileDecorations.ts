/**
 * File tree badge rendering (IDE-HOT-100 §3.4): badge/colour the file name by
 * state — DIRTY orange / SENT blue / APPLIED green / FAILED red /
 * RESTART_REQUIRED purple, CLEAN no badge. A file may belong to several
 * targets (the same file across targets keeps its own state); the badge shows
 * the heaviest one (worst wins), no mixed naming, never mixed with FAILED.
 * The state machine is a derived view; this side only maps it into a
 * FileDecoration; reads/target sets go through the injection side, tests use
 * a fake of the same shape.
 */

import * as vscode from 'vscode';

import type { HotReloadTargetStateStore } from './backend/hotReloadTargetState';
import {
  HOT_RELOAD_STATE_FACES,
  worstHotReloadState,
  type HotReloadFileStateMachine,
  type HotReloadFileStateView
} from './backend/hotReloadFileState';

export interface HotReloadFileDecorationDeps {
  readonly stateMachine: HotReloadFileStateMachine;
  readonly ledger: HotReloadTargetStateStore;
  /** File -> owning scan root (unresolved = null, the file is not rendered) */
  resolveRootId(file: string): string | null;
  /** Target set under a rootId (known to deployment; includes targets without records so the baseline is registered on first sight) */
  targetsForRoot(rootId: string): string[] | Promise<string[]>;
  /** Read the current content of a file (unreadable = undefined; derivation takes the unreadable branch) */
  readFileContent(file: string): string | undefined | Promise<string | undefined>;
}

/**
 * File tree badge provider: VS Code calls provideFileDecoration per visible
 * URI; this side resolves rootId -> target set -> per-target derivation ->
 * worst wins -> badge/colour/tooltip. No target or no state (all CLEAN) = no
 * badge (undefined).
 */
export class HotReloadFileDecorationProvider implements vscode.FileDecorationProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;

  constructor(private readonly deps: HotReloadFileDecorationDeps) {}

  async provideFileDecoration(
    uri: vscode.Uri,
    _token: vscode.CancellationToken
  ): Promise<vscode.FileDecoration | undefined> {
    const file = uri.fsPath;
    const rootId = this.deps.resolveRootId(file);
    if (rootId === null) {
      return undefined;
    }
    const targets = await this.deps.targetsForRoot(rootId);
    if (targets.length === 0) {
      return undefined;
    }
    const content = await this.deps.readFileContent(file);
    const views: HotReloadFileStateView[] = [];
    for (const targetId of targets) {
      views.push(this.deps.stateMachine.derive(this.deps.ledger, { rootId, targetId }, file, content));
    }
    return this.toDecoration(views);
  }

  /** Badge mapping: worst wins; all CLEAN = no badge; structural blocks and FAILED each have their own colour and are never mixed */
  private toDecoration(views: HotReloadFileStateView[]): vscode.FileDecoration | undefined {
    if (views.length === 0) {
      return undefined;
    }
    const worst = worstHotReloadState(views.map(view => view.state));
    const face = HOT_RELOAD_STATE_FACES[worst];
    if (face === undefined) {
      return undefined;
    }
    return new vscode.FileDecoration(face.badge, face.tooltip, new vscode.ThemeColor(face.color));
  }

  /** State change notification (called after file save/send/receipt; VS Code re-renders the badges) */
  refresh(): void {
    this.emitter.fire(undefined);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
