/**
 * Configuration merge visualiser panel controller (SRC-012, docs/design/config-visualization.md
 * section 10): only owns the vscode lifecycle, message dispatch and `$/kode/config/resolve` delivery.
 * The three-tree projection lives in configVisualizerModel.ts (pure functions), the shell HTML in
 * configVisualizerPanelHtml.ts (pure strings) -- this file assembles no HTML and touches no tree shape.
 *
 * ok/degraded split (criteria after AUDIT-007): a resolve failure comes out through the TS fallback arm as ok=true
 * (configVisualizerModel projects the fallback product as usual); the error state is only the transient while the gate is
 * not wired; only the two empty states "no workspace / no defaults file" are decided by the controller (errorKind);
 * data-face truth values always come from the core reply or the fallback core.
 */

import * as vscode from 'vscode';
import {
  ensureConfigResolved,
  invalidateConfigResolved,
  type ConfigResolvedState
} from './serverConfigResolve';
import {
  buildConfigVizKeyDetail,
  buildConfigVizSummary,
  type ConfigVizKeyDetail,
  type ConfigVizSummary,
  type ConfigVizTreeInput
} from './configVisualizerModel';
import { renderConfigVisualizerWebview } from './configVisualizerPanelHtml';
import { randomNonce } from './webviewSecurity';
import { resolvePanelLocale, strings } from './webviewStrings';
import { l10nText } from './nlsRuntime';

/** Section 6 reply envelope; errorKind default = resolution failure (not an empty state, goes to section 8 error) */
type ConfigVizResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; errorKind?: 'no-workspace' | 'no-config' };

/** webview -> controller messages (section 6 inbound: ready/refresh/selectKey/copyFragment/openSource) */
interface ConfigVizWebviewMessage {
  command: string;
  sectionId?: string;
  path?: string;
  file?: string;
}

export class ConfigVisualizerPanel {
  private panel: vscode.WebviewPanel | null = null;
  /** Final configuration resolution log: prints the two configuration file paths found on resolve success (observability, user order) */
  private readonly logChannel = vscode.window.createOutputChannel(
    l10nText('KBEngine Final Config')
  );
  /** Draw generation (section 5.5): incremented per resolve request; a stale generation after await discards the write */
  private refreshSeq = 0;
  /** The most recently delivered resolve state (data source for keyDetail/copy/openSource) */
  private lastState: ConfigResolvedState | null = null;
  private lastSummary: ConfigVizSummary | null = null;

  /**
   * openTextView: callback of the panel's "text view" button (the final configuration text composite view; the wiring side
   * passes openFinalConfig(false)); default = the button is a silent no-op (standalone use face).
   */
  constructor(private readonly openTextView?: () => void) {}

  async show(preserveFocus = false): Promise<void> {
    if (this.panel) {
      this.panel.reveal(undefined, preserveFocus);
      await this.resolveAndSend(false);
      return;
    }
    const t = strings(resolvePanelLocale()).configVisualizer;
    this.panel = vscode.window.createWebviewPanel(
      'kbengine.configVisualizer',
      t.title,
      preserveFocus ? { viewColumn: vscode.ViewColumn.Two, preserveFocus: true } : vscode.ViewColumn.Two,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    this.panel.onDidDispose(() => {
      this.panel = null;
    });
    this.panel.webview.onDidReceiveMessage((message: ConfigVizWebviewMessage) => {
      void this.onMessage(message);
    });
    this.panel.webview.html = renderConfigVisualizerWebview({
      title: t.title,
      nonce: randomNonce()
    });
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = null;
    this.logChannel.dispose();
  }

  private async onMessage(message: ConfigVizWebviewMessage): Promise<void> {
    switch (message.command) {
      case 'ready':
        await this.resolveAndSend(false);
        break;
      case 'refresh':
        await this.resolveAndSend(true);
        break;
      case 'selectKey':
        if (typeof message.sectionId === 'string' && typeof message.path === 'string') {
          this.sendKeyDetail(message.sectionId, message.path);
        }
        break;
      case 'copyFragment':
        await this.copyFragment(message.sectionId, message.path);
        break;
      case 'openSource':
        await this.openSource(message.file);
        break;
      case 'openTextView':
        this.openTextView?.();
        break;
    }
  }

  /** Draw-generation guard (section 5.5): panel still there + generation not changed; a stale-generation reply is silently discarded; the client has another generation >= monotonic gate as double insurance (section 6.1-2) */
  private canWrite(seq: number): boolean {
    return this.panel !== null && seq === this.refreshSeq;
  }

  private post(message: unknown): void {
    void this.panel?.webview.postMessage(message);
  }

  private treeInput(state: ConfigResolvedState): ConfigVizTreeInput {
    return {
      defaultsTree: state.defaultsTree,
      customTree: state.customTree,
      merged: state.merged,
      defaultsPath: state.defaultsPath,
      customPath: state.customPath
    };
  }

  /**
   * resolve -> six-state split (section 8) -> resolveState delivery. force=true (refresh button)
   * invalidates the cache before re-fetching; otherwise with the same generation and fingerprint ensureConfigResolved falls back to the cache directly,
   * making refresh a no-op.
   */
  private async resolveAndSend(force: boolean): Promise<void> {
    const seq = ++this.refreshSeq;
    const t = strings(resolvePanelLocale()).configVisualizer;
    const result = await this.resolveResult(t, force);
    if (!this.canWrite(seq)) {
      return;
    }
    this.post({ command: 'resolveState', generation: seq, result });
  }

  private async resolveResult(
    t: ReturnType<typeof strings>['configVisualizer'],
    force: boolean
  ): Promise<ConfigVizResult<ConfigVizSummary>> {
    if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
      this.lastState = null;
      this.lastSummary = null;
      return { ok: false, error: t.emptyNoWorkspace, errorKind: 'no-workspace' };
    }
    if (force) {
      invalidateConfigResolved();
    }
    let state: ConfigResolvedState;
    try {
      state = await ensureConfigResolved();
    } catch (error) {
      this.lastState = null;
      this.lastSummary = null;
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    this.lastState = state;
    // print the two found configuration files + their key counts to OUTPUT, to make verifying the final configuration source easy
    this.logChannel.appendLine(l10nText('Final config resolved: defaults={defaults}, custom={custom}', {
      defaults: state.defaultsPath ?? l10nText('(not found)'),
      custom: state.customPath ?? l10nText('(not found)')
    }));
    if (!state.ok) {
      // after AUDIT-007 this branch only holds the transient while the gate is not wired (RPC failure already comes out ok=true via the fallback arm)
      this.lastSummary = null;
      return { ok: false, error: state.reason ?? t.errorState };
    }
    const summary = buildConfigVizSummary(this.treeInput(state), {
      truncateNote: chars => t.valueTruncated(chars)
    });
    if (!summary) {
      // core ok but the tree is missing (theoretically unreachable; defensively an honest empty state, no fabricated three states)
      this.lastSummary = null;
      return { ok: false, errorKind: 'no-config', error: t.emptyNoConfig };
    }
    this.lastSummary = summary;
    return { ok: true, data: summary };
  }

  /** Key detail lazy fetch (section 6): no generation change; the client discards stale results via the exact-match generation gate */
  private sendKeyDetail(sectionId: string, path: string): void {
    const seq = this.refreshSeq;
    const t = strings(resolvePanelLocale()).configVisualizer;
    const detail = this.lastState?.ok
      ? buildConfigVizKeyDetail(this.treeInput(this.lastState), sectionId, path, vscode.env.language)
      : null;
    const result: ConfigVizResult<ConfigVizKeyDetail> = detail
      ? { ok: true, data: detail }
      : { ok: false, error: t.errorState };
    this.post({ command: 'keyDetail', generation: seq, result });
  }

  private async copyFragment(sectionId?: string, path?: string): Promise<void> {
    const t = strings(resolvePanelLocale()).configVisualizer;
    try {
      if (sectionId === undefined || path === undefined || !this.lastState || !this.lastState.ok) {
        throw new Error(t.errorState);
      }
      const detail = buildConfigVizKeyDetail(
        this.treeInput(this.lastState),
        sectionId,
        path,
        vscode.env.language
      );
      if (!detail) {
        throw new Error(t.errorState);
      }
      await vscode.env.clipboard.writeText(detail.fragmentXml);
      this.post({ command: 'copyDone', result: { ok: true } });
    } catch (error) {
      this.post({
        command: 'copyDone',
        result: { ok: false, error: error instanceof Error ? error.message : String(error) }
      });
    }
  }

  private async openSource(file?: string): Promise<void> {
    if (!this.lastState || (file !== 'defaults' && file !== 'custom')) {
      return;
    }
    const fsPath = file === 'defaults' ? this.lastState.defaultsPath : this.lastState.customPath;
    if (!fsPath) {
      return;
    }
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(fsPath));
    await vscode.window.showTextDocument(document, { preview: true });
  }
}
