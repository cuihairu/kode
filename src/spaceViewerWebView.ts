/**
 * KB-VIS-007: the SpaceViewer focus view — a live panel fed by the engine's
 * 100ms SpaceViewer pushes (msg 50004 mgr-level cells, 50005 cellapp-level
 * entity deltas). One panel at a time; both feeds subscribe over kept-open TCP
 * channels because the engine keys viewers by client address and erases the
 * viewer when the channel dies (cellappmgr/space_viewer.cpp handleTimeout).
 */

import * as vscode from 'vscode';
import {
  discoverLocalComponents,
  querySpaces,
  SpaceViewerCellappFrame,
  SpaceViewerFeed,
  SpaceViewerManagerFrame
} from './backend/kbengineProtocol';
import { randomNonce, webviewScriptCsp } from './webviewSecurity';
import { htmlLang, resolvePanelLocale, strings } from './webviewStrings';

interface SpaceViewerEntityRow {
  entityID: number;
  utype: number;
  x: number;
  y: number;
  z: number;
}

interface SpaceViewerState {
  spaceID: number;
  cells: number[];
  entities: SpaceViewerEntityRow[];
  moduleNames: Record<number, string>;
  managerFrames: number;
  cellappFrames: number;
  lastFrameAt: number | null;
  managerConnected: boolean;
  cellappConnected: boolean;
  note: string;
}

export class SpaceViewerPanel {
  private static currentPanel: SpaceViewerPanel | null = null;

  private panel: vscode.WebviewPanel | null = null;
  private managerFeed: SpaceViewerFeed | null = null;
  private cellappFeed: SpaceViewerFeed | null = null;
  private cellappFeedTarget: bigint | null = null;
  private managerFrames = 0;
  private cellappFrames = 0;
  private lastFrameAt: number | null = null;
  private readonly entities = new Map<number, SpaceViewerEntityRow>();
  private readonly moduleTable = new Map<number, string>();
  private cells: number[] = [];
  private closed = false;

  private constructor(
    private readonly context: vscode.ExtensionContext,
    private spaceID: number
  ) {}

  /**
   * Opens (or refocuses) the singleton panel for one space. Without a spaceID
   * the first space of the querySpaces receipt is picked — honest, single-click
   * default; the monitoring panel always passes the clicked node's id.
   */
  static async show(context: vscode.ExtensionContext, spaceID?: number): Promise<void> {
    let target: number | null = spaceID ?? null;
    if (target === null) {
      target = await SpaceViewerPanel.pickFirstSpace();
      if (target === null) {
        return;
      }
    }
    if (SpaceViewerPanel.currentPanel) {
      SpaceViewerPanel.currentPanel.reveal(target);
      return;
    }
    SpaceViewerPanel.currentPanel = new SpaceViewerPanel(context, target);
    await SpaceViewerPanel.currentPanel.open();
  }

  private static async pickFirstSpace(): Promise<number | null> {
    const components = await discoverLocalComponents();
    const manager = components.find(component => component.componentType === 4);
    if (!manager) {
      vscode.window.showWarningMessage('未发现 cellappmgr，无法打开 Space 聚焦视图');
      return null;
    }
    try {
      const receipt = await querySpaces(manager);
      if (receipt.spaces.length === 0) {
        vscode.window.showWarningMessage('querySpaces 未返回任何 Space');
        return null;
      }
      return receipt.spaces[0].spaceID;
    } catch {
      vscode.window.showWarningMessage('querySpaces 无响应');
      return null;
    }
  }

  private reveal(spaceID: number): void {
    if (spaceID !== this.spaceID) {
      void this.resubscribe(spaceID);
    }
    this.panel?.reveal();
  }

  private async open(): Promise<void> {
    this.panel = vscode.window.createWebviewPanel(
      'kbengineSpaceViewer',
      `Space #${this.spaceID}`,
      vscode.ViewColumn.Beside,
      { enableScripts: true }
    );
    this.panel.webview.html = this.renderHtml();
    this.panel.onDidDispose(
      () => {
        this.closed = true;
        void this.managerFeed?.close();
        void this.cellappFeed?.close();
        this.managerFeed = null;
        this.cellappFeed = null;
        if (SpaceViewerPanel.currentPanel === this) {
          SpaceViewerPanel.currentPanel = null;
        }
      },
      undefined,
      this.context.subscriptions
    );
    await this.resubscribe(this.spaceID);
  }

  /** (Re)subscribes both feeds; used on open and on a space switch. */
  private async resubscribe(spaceID: number): Promise<void> {
    this.spaceID = spaceID;
    this.closed = false;
    this.managerFrames = 0;
    this.cellappFrames = 0;
    this.lastFrameAt = null;
    this.entities.clear();
    this.moduleTable.clear();
    this.cells = [];
    this.cellappFeedTarget = null;
    if (this.panel) {
      this.panel.title = `Space #${spaceID}`;
    }
    void this.managerFeed?.close();
    void this.cellappFeed?.close();

    const components = await discoverLocalComponents();
    if (this.closed) {
      return;
    }
    const manager = components.find(component => component.componentType === 4);
    const cellapp = components.find(component => component.componentType === 5);
    if (!manager || !cellapp) {
      this.postNote('未发现 cellappmgr/cellapp，两个推送订阅都无法建立。');
      return;
    }
    this.cellappFeedTarget = cellapp.componentID;
    this.managerFeed = SpaceViewerFeed.openManager(manager, spaceID, {
      onFrame: frame => {
        if ('entries' in frame) {
          this.onManagerFrame(frame);
        }
      },
      onError: () => this.postNote('cellappmgr 推送通道出错，订阅已断开。')
    });
    this.cellappFeed = SpaceViewerFeed.openCellapp(cellapp, spaceID, {
      onFrame: frame => {
        if ('type' in frame) {
          this.onCellappFrame(frame);
        }
      },
      onError: () => this.postNote('cellapp 推送通道出错，订阅已断开。')
    });
    this.postState();
  }

  /**
   * The entity feed rides the first discovered cellapp; the mgr frame names the
   * true owner (entry.cellappID). When they disagree, one follow-up discovery
   * resolves the owner component and the feed is re-opened there — a mismatch
   * never silently shows the wrong cellapp's entities.
   */
  private onManagerFrame(frame: SpaceViewerManagerFrame): void {
    this.managerFrames += 1;
    this.lastFrameAt = Date.now();
    const entry = frame.entries.find(candidate => candidate.spaceID === this.spaceID);
    this.cells = entry ? entry.cells : [];
    this.postState();
    const firstCellapp = this.cellappFeedTarget;
    if (entry && firstCellapp !== null && entry.cellappID !== firstCellapp) {
      void this.redirectEntityFeed(entry.cellappID);
    }
  }

  private redirecting = false;

  private async redirectEntityFeed(ownerCellappID: bigint): Promise<void> {
    if (this.redirecting || this.closed) {
      return;
    }
    this.redirecting = true;
    try {
      const components = await discoverLocalComponents();
      const owner = components.find(component =>
        component.componentType === 5 && component.componentID === ownerCellappID);
      if (!owner || this.closed || owner.componentID === this.cellappFeedTarget) {
        return;
      }
      this.cellappFeedTarget = owner.componentID;
      void this.cellappFeed?.close();
      this.cellappFeed = SpaceViewerFeed.openCellapp(owner, this.spaceID, {
        onFrame: frame => {
          if ('type' in frame) {
            this.onCellappFrame(frame);
          }
        },
        onError: () => this.postNote('cellapp 推送通道出错，订阅已断开。')
      });
      this.postNote(`实体订阅已跟随 space 归属切到 cellapp ${owner.componentID}。`);
    } finally {
      this.redirecting = false;
    }
  }

  private onCellappFrame(frame: SpaceViewerCellappFrame): void {
    this.cellappFrames += 1;
    this.lastFrameAt = Date.now();
    if (frame.type === 0 && frame.modules) {
      for (const module of frame.modules) {
        this.moduleTable.set(module.utype, module.name);
      }
    }
    if (frame.deltas) {
      for (const delta of frame.deltas) {
        if (delta.alive && delta.position) {
          this.entities.set(delta.entityID, {
            entityID: delta.entityID,
            utype: delta.utype ?? 0,
            x: delta.position[0],
            y: delta.position[1],
            z: delta.position[2]
          });
        } else if (!delta.alive) {
          this.entities.delete(delta.entityID);
        }
      }
    }
    this.postState();
  }

  private postNote(note: string): void {
    this.postState({ note });
  }

  private postState(patch: Partial<SpaceViewerState> = {}): void {
    if (!this.panel || this.closed) {
      return;
    }
    const moduleNames: Record<number, string> = {};
    for (const [utype, name] of this.moduleTable) {
      moduleNames[utype] = name;
    }
    const state: SpaceViewerState = {
      spaceID: this.spaceID,
      cells: [...this.cells],
      entities: [...this.entities.values()],
      moduleNames,
      managerFrames: this.managerFrames,
      cellappFrames: this.cellappFrames,
      lastFrameAt: this.lastFrameAt,
      managerConnected: this.managerFeed?.active ?? false,
      cellappConnected: this.cellappFeed?.active ?? false,
      note: '',
      ...patch
    };
    void this.panel.webview.postMessage({ command: 'state', state });
  }

  private renderHtml(): string {
    const nonce = randomNonce();
    const t = strings(resolvePanelLocale()).monitoring;
    return `<!DOCTYPE html>
<html lang="${htmlLang(resolvePanelLocale())}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Space Viewer</title>
  <meta http-equiv="Content-Security-Policy" content="${webviewScriptCsp(nonce, [this.panel?.webview.cspSource ?? 'vscode-webview:'])}">
  <style>
    body { padding: 12px; font-family: var(--vscode-editor-font-family); }
    .sv-head { display: flex; gap: 16px; align-items: baseline; margin-bottom: 10px; }
    .sv-title { font-weight: 600; }
    .sv-badge { font-size: 11px; padding: 1px 8px; border-radius: 8px; border: 1px solid var(--vscode-panel-border); }
    .sv-badge.live { color: #89d185; border-color: #89d185; }
    .sv-badge.dead { color: var(--vscode-errorForeground); border-color: var(--vscode-errorForeground); }
    .sv-note { color: var(--vscode-errorForeground); font-size: 12px; margin-bottom: 8px; white-space: pre-wrap; }
    .sv-section { font-size: 11px; color: var(--vscode-descriptionForeground); margin: 10px 0 4px; }
    .sv-cells { display: flex; gap: 8px; flex-wrap: wrap; }
    .sv-cell { border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 2px 10px; font-size: 12px; }
    table.sv-entities { border-collapse: collapse; width: 100%; font-size: 12px; }
    table.sv-entities th, table.sv-entities td { border: 1px solid var(--vscode-panel-border); padding: 2px 8px; text-align: left; }
    table.sv-entities th { color: var(--vscode-descriptionForeground); font-weight: 500; }
    .sv-empty { color: var(--vscode-descriptionForeground); font-size: 12px; padding: 8px 0; }
    .sv-cadence { font-size: 11px; color: var(--vscode-descriptionForeground); margin-top: 10px; }
  </style>
</head>
<body>
  <div class="sv-head">
    <span class="sv-title" id="sv-title"></span>
    <span class="sv-badge" id="sv-mgr"></span>
    <span class="sv-badge" id="sv-cellapp"></span>
  </div>
  <div class="sv-note" id="sv-note"></div>
  <div class="sv-section">${t.spacesCells}</div>
  <div class="sv-cells" id="sv-cells"></div>
  <div class="sv-section">Entities</div>
  <div id="sv-entity-wrap"></div>
  <div class="sv-cadence" id="sv-cadence"></div>
  <script nonce="${nonce}">
    const moduleNames = {};
    window.addEventListener('message', event => {
      const message = event.data;
      if (!message || message.command !== 'state') { return; }
      render(message.state);
    });
    function render(state) {
      for (const key of Object.keys(moduleNames)) { delete moduleNames[key]; }
      Object.assign(moduleNames, state.moduleNames);
      document.getElementById('sv-title').textContent = 'Space #' + state.spaceID;
      const mgr = document.getElementById('sv-mgr');
      mgr.textContent = (state.managerConnected ? 'mgr 50004' : 'mgr off') + ' · ' + state.managerFrames;
      mgr.className = 'sv-badge ' + (state.managerConnected ? 'live' : 'dead');
      const cellapp = document.getElementById('sv-cellapp');
      cellapp.textContent = (state.cellappConnected ? 'cellapp 50005' : 'cellapp off') + ' · ' + state.cellappFrames;
      cellapp.className = 'sv-badge ' + (state.cellappConnected ? 'live' : 'dead');
      document.getElementById('sv-note').textContent = state.note || '';
      document.getElementById('sv-cells').innerHTML = state.cells.length
        ? state.cells.map(id => '<span class="sv-cell">cell ' + id + '</span>').join('')
        : '<span class="sv-empty">-</span>';
      const rows = state.entities.slice().sort((a, b) => a.entityID - b.entityID);
      document.getElementById('sv-entity-wrap').innerHTML = rows.length
        ? '<table class="sv-entities"><thead><tr><th>id</th><th>type</th><th>x</th><th>y</th><th>z</th></tr></thead><tbody>'
          + rows.map(row => '<tr><td>' + row.entityID + '</td><td>'
            + (moduleNames[row.utype] || ('utype ' + row.utype)) + '</td><td>'
            + row.x.toFixed(2) + '</td><td>' + row.y.toFixed(2) + '</td><td>'
            + row.z.toFixed(2) + '</td></tr>').join('')
          + '</tbody></table>'
        : '<span class="sv-empty">-</span>';
      const age = state.lastFrameAt === null ? '-' : (Date.now() - state.lastFrameAt) + 'ms';
      document.getElementById('sv-cadence').textContent = 'frames ' + (state.managerFrames + state.cellappFrames) + ' · last ' + age;
    }
  </script>
</body>
</html>`;
  }
}
