/**
 * File-top status dot rendering (IDE-HOT-100 section 3.4): mount a CodeLens status dot + the first 12
 * characters of the current baseline hash + the latest delivery detail at the top of the file
 * (above the first entity definition, simplified to the first line). Across targets the worst state
 * is shown (worst wins), same criteria as the file tree badge. The click command opens the
 * "KBEngine hot reload" channel with the full status report (through an injected view; tests use a fake).
 */

import * as vscode from 'vscode';

import type { HotReloadTargetStateStore } from './backend/hotReloadTargetState';
import {
  worstHotReloadState,
  type HotReloadFileStateMachine,
  type HotReloadFileStateView
} from './backend/hotReloadFileState';
import { formatHotReloadTime } from './hotReloadStatus';
import { formatModifiedTimeLens, type StatMtimeMs } from './backend/fileModifiedLens';

export const HOT_RELOAD_SHOW_FILE_STATE_COMMAND = 'kbengine.hotReload.showFileState';

export interface HotReloadFileStateLensDeps {
  readonly stateMachine: HotReloadFileStateMachine;
  readonly ledger: HotReloadTargetStateStore;
  resolveRootId(file: string): string | null;
  targetsForRoot(rootId: string): string[] | Promise<string[]>;
  /** On-disk mtime injection (the provider passes the real fs.stat, tests inject a fake; default = no modification segment) */
  stat?: StatMtimeMs;
  /** Clock injection (tests pin the clock; default = Date.now) */
  now?: () => number;
}

/**
 * Status dot text (state + first 12 characters of the baseline hash + latest delivery time + latest detail);
 * pure function for direct testing. Time comes before detail: first locate "which one, when", then look
 * at the details -- same order as the ledger OUTPUT report line.
 */
export function formatHotReloadStateLens(view: HotReloadFileStateView): string {
  const parts: string[] = [`$(circle-filled) 热更: ${view.state}`];
  if (view.baselineDigest !== undefined) {
    parts.push(`基线 ${view.baselineDigest.slice(0, 12)}…`);
  }
  if (view.updatedAt !== undefined) {
    parts.push(`上次 ${formatHotReloadTime(view.updatedAt)}`);
  }
  const tail = view.reason ?? view.annotation ?? view.detail;
  if (tail !== undefined) {
    parts.push(tail);
  }
  return parts.join(' | ');
}

/**
 * CodeLens provider: mounts the worst-state status dot at the top of the document; the command click lands the
 * full report. No targets / no document content (empty document) = no lens. Derived from the document's
 * current content, so it reflects edits as they happen.
 */
export class HotReloadFileStateCodeLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;

  constructor(private readonly deps: HotReloadFileStateLensDeps) {}

  async provideCodeLenses(
    document: vscode.TextDocument,
    _token: vscode.CancellationToken
  ): Promise<vscode.CodeLens[]> {
    const file = document.uri.fsPath;
    const rootId = this.deps.resolveRootId(file);
    if (rootId === null) {
      return [];
    }
    const targets = await this.deps.targetsForRoot(rootId);
    if (targets.length === 0) {
      return [];
    }
    const content = document.getText();
    const views: HotReloadFileStateView[] = [];
    for (const targetId of targets) {
      views.push(this.deps.stateMachine.derive(this.deps.ledger, { rootId, targetId }, file, content));
    }
    const worst = worstHotReloadState(views.map(view => view.state));
    const primary = views.find(view => view.state === worst);
    if (primary === undefined) {
      return [];
    }
    const lenses: vscode.CodeLens[] = [
      new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
        title: formatHotReloadStateLens(primary),
        command: HOT_RELOAD_SHOW_FILE_STATE_COMMAND,
        arguments: [file]
      })
    ];
    // IDE-UX-010: a structural DEF change is blocked from hot reload — the
    // reason already rides the status line; here the dev-server entry rides
    // next to it so the required restart is one click away from the file.
    if (primary.state === 'RESTART_REQUIRED') {
      lenses.push(new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
        title: '$(server) 需重启: 启动开发服',
        command: 'kbengine.server.start'
      }));
    }
    // modification time segment (FILE-TIME-001 merged in; 2026-11-25 user ruling: the first line keeps only one complete
    // hot-reload info line): one stat of the on-disk mtime; on failure only the hot-reload segment is emitted, no time is
    // fabricated. After a save the mtime change shows through onDidSaveTextDocument -> refresh re-querying.
    if (this.deps.stat) {
      try {
        const { mtimeMs } = await this.deps.stat(file);
        const modified = formatModifiedTimeLens(mtimeMs, document.isDirty, (this.deps.now ?? Date.now)());
        if (modified !== null) {
          lenses[0] = new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
            title: `${formatHotReloadStateLens(primary)} · ${modified}`,
            command: HOT_RELOAD_SHOW_FILE_STATE_COMMAND,
            arguments: [file]
          });
        }
      } catch {
        // stat failed (deleted / unreachable) = the hot-reload segment still shows, the modification segment does not
      }
    }
    return lenses;
  }

  refresh(): void {
    this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
