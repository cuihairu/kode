/**
 * Debug Targets tree view (IDE-DBG-008): the workbench side of the status
 * board (debugStatusBoard) — one row per target, the four states are each
 * distinguishable in the description and the icon; a click carries serverKey
 * into the kbengine.debug.focusTarget locate command (attached = open the Run
 * and Debug view and reveal the session; listening/failed/not injected =
 * honest notice). Row data is injected by the wiring layer (getRows pulls
 * fresh every time); injection reports, session start/stop and process
 * changes all kick refresh.
 */

import * as vscode from 'vscode';
import { l10nText } from '../nlsRuntime';
import type { DebugStatusRow, TargetDebugPhase } from './debugStatusBoard';

/** English source strings of the four state labels (words fetched via l10nText at call time; shared by the tree description and the locate command) */
const DEBUG_PHASE_KEYS: Readonly<Record<TargetDebugPhase, string>> = {
  'not-injected': 'Not injected',
  listening: 'Listening',
  attached: 'Attached',
  failed: 'Failed'
};

/**
 * Four state labels (shared by the tree description / locate command / notification side): words are fetched at call time — the default English locale
 * yields the English source strings, the zh-cn bundle yields Chinese, a
 * missing key falls back to the English source string.
 */
export function debugPhaseLabel(phase: TargetDebugPhase): string {
  return l10nText(DEBUG_PHASE_KEYS[phase]);
}

/** Four state icons (ThemeIcon built-in ids) */
const PHASE_ICONS: Readonly<Record<TargetDebugPhase, string>> = {
  'not-injected': 'circle-outline',
  listening: 'plug',
  attached: 'debug-alt',
  failed: 'error'
};

export class DebugTargetTreeItem extends vscode.TreeItem {
  constructor(public readonly row: DebugStatusRow) {
    super(row.serverKey, vscode.TreeItemCollapsibleState.None);
    const parts = [debugPhaseLabel(row.phase)];
    if (row.port !== undefined) {
      parts.push(`debugpy ${row.port}`);
    }
    if (row.attachedSessions > 0) {
      parts.push(l10nText('{count} session(s)', { count: row.attachedSessions }));
    }
    parts.push(l10nText('Process {status}', { status: row.processStatus }));
    this.description = parts.join(' · ');
    this.iconPath = new vscode.ThemeIcon(PHASE_ICONS[row.phase]);
    this.contextValue = `debugTarget_${row.phase}`;
    this.tooltip = [
      row.serverKey,
      `${l10nText('Status: {state}', { state: debugPhaseLabel(row.phase) })}${row.port !== undefined ? ` (debugpy ${row.port})` : ''}`,
      `${l10nText('Process {status}', { status: row.processStatus })}`,
      row.detail ? l10nText('Details: {detail}', { detail: row.detail }) : undefined,
      l10nText('Click to focus the debug session')
    ]
      .filter((line): line is string => line !== undefined)
      .join('\n');
    this.command = {
      command: 'kbengine.debug.focusTarget',
      title: l10nText('Focus debug target'),
      arguments: [row.serverKey]
    };
  }
}

export interface DebugTargetTreeDeps {
  /** Status board pulled fresh every time (wiring layer: process x injection x session merged board) */
  getRows(): DebugStatusRow[];
}

export class DebugTargetTreeProvider implements vscode.TreeDataProvider<DebugTargetTreeItem> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<DebugTargetTreeItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private readonly deps: DebugTargetTreeDeps) {}

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element: DebugTargetTreeItem): DebugTargetTreeItem {
    return element;
  }

  async getChildren(): Promise<DebugTargetTreeItem[]> {
    return this.deps.getRows().map(row => new DebugTargetTreeItem(row));
  }
}
