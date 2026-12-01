/**
 * KFLOW replay instance-level flow panel (FLOW-028, the vscode controller,
 * a thin shell): import the trace session JSON -> correlation side
 * (buildTraceCorrelations) -> replay model (buildTraceReplayModel) -> a
 * zero-script static page (renderTraceReplayHtml) into a webview.
 *
 * Rules:
 *   - Entry = a file-open dialog picking the trace session .json (the
 *     RawMonitoringSession shape, same as the FLOW-024/025 capture output);
 *     cancel = no panel;
 *   - The data side lives entirely in the pure core (backend/traceImport/
 *     traceCorrelation/traceReplayModel/traceReplayHtml); this file only
 *     manages the vscode lifecycle;
 *   - Zero-script hard rule: enableScripts=false — the replay page has no
 *     jump bridge, what is shown is everything (candidate explanations and
 *     missing markers are static text, no interactive semantics to lose);
 *   - Honest failures: import/correlation/assembly throws -> showErrorMessage
 *     reports it verbatim, no empty panel is opened.
 */

import * as vscode from 'vscode';
import { TextDecoder } from 'node:util';
import { importMonitoringSession } from './backend/traceImport';
import { buildTraceCorrelations } from './backend/traceCorrelation';
import { buildTraceReplayModel } from './backend/traceReplayModel';
import { renderTraceReplayHtml } from './backend/traceReplayHtml';

export interface TraceReplayPanelDeps {
  /** Injection point: defaults to vscode.window.showOpenDialog */
  showOpenDialog?: typeof vscode.window.showOpenDialog;
  /** Injection point: defaults to vscode.workspace.fs.readFile */
  readFile?: (uri: vscode.Uri) => Thenable<Uint8Array>;
  /** Injection point: defaults to vscode.window.createWebviewPanel */
  createWebviewPanel?: typeof vscode.window.createWebviewPanel;
}

export const TRACE_REPLAY_VIEW_TYPE = 'kbengine.flow.traceReplay';

export class TraceReplayPanel {
  private readonly deps: TraceReplayPanelDeps;

  constructor(deps: TraceReplayPanelDeps = {}) {
    this.deps = deps;
  }

  async show(): Promise<void> {
    const openDialog = this.deps.showOpenDialog ?? vscode.window.showOpenDialog.bind(vscode.window);
    const picked = await openDialog({
      canSelectMany: false,
      openLabel: '打开 trace 会话',
      filters: { 'Trace session (json)': ['json'] }
    });
    if (!picked || picked.length === 0) return;

    const readFile = this.deps.readFile ?? ((uri: vscode.Uri) => vscode.workspace.fs.readFile(uri));
    let html: string;
    let sessionId: string;
    try {
      const bytes = await readFile(picked[0]);
      const raw = JSON.parse(new TextDecoder('utf-8').decode(bytes));
      const session = importMonitoringSession(raw, picked[0].fsPath);
      const correlation = buildTraceCorrelations(session);
      const model = buildTraceReplayModel(session, correlation);
      sessionId = session.sessionId;
      html = renderTraceReplayHtml(model, { title: `Trace replay: ${session.sessionId}` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await vscode.window.showErrorMessage(`Trace replay failed: ${message}`);
      return;
    }

    const createPanel =
      this.deps.createWebviewPanel ?? vscode.window.createWebviewPanel.bind(vscode.window);
    const panel = createPanel(TRACE_REPLAY_VIEW_TYPE, `Trace replay: ${sessionId}`, vscode.ViewColumn.One, {
      enableScripts: false,
      retainContextWhenHidden: false
    });
    panel.webview.html = html;
  }
}
