import * as vscode from 'vscode';
import { randomNonce } from './webviewSecurity';
import { WEBVIEW_THEME_CSS } from './webviewTheme';
import { htmlLang, resolvePanelLocale, strings } from './webviewStrings';
import {
  discoverLocalComponents,
  startProfileQuery,
  type KBEngineComponentInfo,
  type NetworkProfileRow,
  type ProfileQueryResult
} from './backend/kbengineProtocol';
import {
  buildAvgScatter,
  fattestRow,
  pushSample,
  rankByBytes,
  sendRateSeries,
  type AvgScatterPoint,
  type NetworkProfileSample,
  type RankedNetworkRow
} from './networkProfileModel';

export interface NetworkProfileProtocol {
  discoverComponents(timeoutMs?: number): Promise<KBEngineComponentInfo[]>;
  startProfileQuery(
    component: KBEngineComponentInfo,
    options: { profileName: string; kind: 'networkprofile'; timingLengthSeconds: number },
    timeoutMs?: number
  ): Promise<ProfileQueryResult[]>;
}

export const defaultNetworkProfileProtocol: NetworkProfileProtocol = {
  discoverComponents: (timeoutMs?: number) => discoverLocalComponents({ timeoutMs }),
  startProfileQuery
};

/**
 * The todo pins the sampling window at 10s; the input is clamped so a typo
 * cannot start a one-second or one-hour profile round.
 */
export function clampTimingLengthSeconds(raw: number | undefined): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : 10;
  return Math.min(60, Math.max(5, Math.round(value)));
}

interface NetworkProfileMessage {
  command: 'refresh' | 'start' | 'stop';
  componentKey?: unknown;
  timingLengthSeconds?: unknown;
}

export interface NetworkProfileError {
  kind: 'discovery' | 'profile';
  message: string;
}

export interface NetworkProfileStateMessage {
  command: 'state';
  components: Array<{ key: string; name: string; address: string }>;
  sampling: boolean;
  timingLengthSeconds: number;
  rounds: number;
  /** Locale-rendered "N rounds" label; '' when no round has landed yet */
  roundsText: string;
  ranking: { send: RankedNetworkRow[]; recv: RankedNetworkRow[] };
  scatter: AvgScatterPoint[];
  rateSeries: Record<string, Array<number | null>>;
  fattest: { name: string; sendSize: number; recvSize: number; sendAverageSize: number } | null;
  tableRows: NetworkProfileRow[];
  error: NetworkProfileError | null;
  labels: Record<string, string>;
}

/** Rate curves ride the top send names of the latest sample (three lines max). */
const RATE_CURVE_NAMES = 3;

export class NetworkProfileWebView {
  private panel: vscode.WebviewPanel | null = null;
  private components: KBEngineComponentInfo[] = [];
  private error: NetworkProfileError | null = null;
  private samples: NetworkProfileSample[] = [];
  private sampling = false;
  private timingLengthSeconds = 10;

  constructor(
    private context: vscode.ExtensionContext,
    private protocol: NetworkProfileProtocol = defaultNetworkProfileProtocol
  ) {}

  show(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'kbengine.networkProfile',
      'KBEngine Network Profile',
      vscode.ViewColumn.Two,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    this.panel.webview.html = this.render();
    this.panel.webview.onDidReceiveMessage(
      message => void this.handleMessage(message as NetworkProfileMessage),
      undefined,
      this.context.subscriptions
    );
    this.panel.onDidDispose(
      () => {
        this.sampling = false;
        this.panel = null;
      },
      undefined,
      this.context.subscriptions
    );
    void this.refresh();
  }

  /** Composition-root dispose: stop the sampling loop and close an open panel. */
  dispose(): void {
    this.sampling = false;
    if (this.panel) {
      this.panel.dispose();
      this.panel = null;
    }
  }

  private async handleMessage(message: NetworkProfileMessage): Promise<void> {
    if (message.command === 'refresh') {
      await this.refresh();
      return;
    }

    if (message.command === 'stop') {
      this.sampling = false;
      this.postState();
      return;
    }

    // start: manual button = the deliberate switch (no config gate; the same
    // face as kbengine.profile.start, with presentation instead of a JSON dump)
    const componentKey = typeof message.componentKey === 'string' ? message.componentKey : '';
    const component = this.findComponent(componentKey);
    if (!component) {
      this.error = { kind: 'profile', message: strings(resolvePanelLocale()).networkProfile.noComponents };
      this.postState();
      return;
    }
    if (this.sampling) {
      return;
    }
    this.timingLengthSeconds = clampTimingLengthSeconds(
      typeof message.timingLengthSeconds === 'number' ? message.timingLengthSeconds : undefined
    );
    this.sampling = true;
    this.error = null;
    this.postState();
    await this.runRounds(component);
  }

  /**
   * Continuous sampling rounds, back to back so consecutive windows tile the
   * timeline (each round's send_size is bytes accumulated from that round's
   * handler start, rate = window bytes / timing length). A silent round stops
   * the loop with the honest error face -- no fabricated curve points.
   */
  private async runRounds(component: KBEngineComponentInfo): Promise<void> {
    try {
      while (this.sampling && this.panel) {
        const results = await this.protocol.startProfileQuery(
          component,
          {
            profileName: 'kode-netprofile',
            kind: 'networkprofile',
            timingLengthSeconds: this.timingLengthSeconds
          },
          this.timingLengthSeconds * 1000 + 3000
        );
        if (!this.sampling) {
          break;
        }
        const rows: NetworkProfileRow[] = [];
        for (const result of results) {
          if (result.kind !== 'networkprofile' || !result.rows) continue;
          for (const row of result.rows) {
            if ('sendSize' in row) rows.push(row);
          }
        }
        if (rows.length === 0) {
          this.error = {
            kind: 'profile',
            message: strings(resolvePanelLocale()).networkProfile.errNoResponse
          };
          break;
        }
        this.samples = pushSample(this.samples, {
          receivedAtMs: Date.now(),
          timingLengthSeconds: this.timingLengthSeconds,
          rows
        });
        this.postState();
      }
    } catch (error) {
      this.error = {
        kind: 'profile',
        message: strings(resolvePanelLocale()).networkProfile.errStartFailed(errorMessage(error))
      };
    } finally {
      this.sampling = false;
      this.postState();
    }
  }

  private async refresh(): Promise<void> {
    this.error = null;
    try {
      this.components = await this.protocol.discoverComponents(1200);
    } catch (error) {
      this.components = [];
      this.error = { kind: 'discovery', message: errorMessage(error) };
    }
    this.postState();
  }

  private findComponent(componentKey: string): KBEngineComponentInfo | undefined {
    return this.components.find(
      component =>
        `${component.componentType}:${component.componentID.toString()}` === componentKey ||
        component.fullName === componentKey ||
        component.componentName === componentKey
    );
  }

  private componentKey(component: KBEngineComponentInfo): string {
    return `${component.componentType}:${component.componentID.toString()}`;
  }

  private postState(): void {
    if (!this.panel) return;
    const locale = strings(resolvePanelLocale()).networkProfile;
    const latest = this.samples.at(-1) ?? null;
    const rows = latest ? latest.rows : [];
    // rate curves ride the latest sample's top send names
    const topSend = rankByBytes(rows, 'send', latest?.timingLengthSeconds ?? this.timingLengthSeconds, RATE_CURVE_NAMES);
    const rateSeries: Record<string, Array<number | null>> = {};
    for (const ranked of topSend) {
      rateSeries[ranked.name] = sendRateSeries(this.samples, ranked.name);
    }
    const fat = fattestRow(rows);
    void this.panel.webview.postMessage({
      command: 'state',
      components: this.components.map(component => ({
        key: this.componentKey(component),
        name: component.fullName,
        address: `${component.intaddr}:${component.intport}`
      })),
      sampling: this.sampling,
      timingLengthSeconds: this.timingLengthSeconds,
      rounds: this.samples.length,
      roundsText: this.samples.length > 0 ? locale.rounds(this.samples.length) : '',
      ranking: {
        send: rankByBytes(rows, 'send', this.timingLengthSeconds),
        recv: rankByBytes(rows, 'recv', this.timingLengthSeconds)
      },
      scatter: buildAvgScatter(rows),
      rateSeries,
      fattest: fat
        ? { name: fat.name, sendSize: fat.sendSize, recvSize: fat.recvSize, sendAverageSize: fat.sendAverageSize }
        : null,
      tableRows: [...rows].sort((left, right) => right.sendSize - left.sendSize),
      error: this.error,
      labels: {}
    } satisfies NetworkProfileStateMessage);
  }

  private render(): string {
    const nonce = randomNonce();
    const locale = resolvePanelLocale();
    const t = strings(locale).networkProfile;
    return `<!doctype html>
<html lang="${htmlLang(locale)}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
${WEBVIEW_THEME_CSS}
body { padding: 0; }
.np-body { display: flex; flex-direction: column; gap: 10px; padding: 12px 16px; }
.np-toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.np-toolbar input { width: 64px; }
#fattest { font-family: var(--kode-mono); font-size: 12px; color: var(--kode-accent); min-height: 1.2em; }
.np-chart { width: 100%; height: 180px; }
#message { color: var(--kode-err); font-size: var(--kode-t-meta); min-height: 1.2em; }
#table { border-collapse: collapse; font-family: var(--kode-mono); font-size: 11px; }
#table th, #table td { border: 1px solid var(--kode-border-soft); padding: 2px 6px; text-align: right; }
#table th { color: var(--kode-fg-3); }
#table td:first-child, #table th:first-child { text-align: left; }
.np-section { color: var(--kode-fg-2); font-size: var(--kode-t-meta); }
</style>
</head>
<body>
  <header class="kode-head">
    <h1>${t.title}</h1>
    <button id="refresh" class="kode-btn primary" type="button">${t.refreshComponents}</button>
  </header>
  <div class="np-body">
    <div class="np-toolbar">
      <label for="component">${t.component}</label>
      <select id="component" class="sel" style="min-width:260px;"></select>
      <label for="timing">${t.timingLabel}</label>
      <input id="timing" type="number" min="5" max="60" step="1" value="10">
      <button id="start" class="kode-btn primary" type="button">${t.start}</button>
      <button id="stop" class="kode-btn" type="button" disabled>${t.stop}</button>
      <span id="rounds"></span>
    </div>
    <output id="message" aria-live="polite"></output>
    <div id="fattest"></div>
    <div class="np-section">${t.sendBarsTitle}</div>
    <canvas id="send-bars" class="np-chart"></canvas>
    <div class="np-section">${t.recvBarsTitle}</div>
    <canvas id="recv-bars" class="np-chart"></canvas>
    <div class="np-section">${t.scatterTitle}</div>
    <canvas id="scatter" class="np-chart"></canvas>
    <div class="np-section">${t.rateTitle}</div>
    <canvas id="rate" class="np-chart"></canvas>
    <div class="np-section">${t.tableTitle}</div>
    <table id="table"></table>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const component = document.getElementById('component');
    const timing = document.getElementById('timing');
    const startBtn = document.getElementById('start');
    const stopBtn = document.getElementById('stop');
    const roundsEl = document.getElementById('rounds');
    const message = document.getElementById('message');
    const fattestEl = document.getElementById('fattest');
    const table = document.getElementById('table');
    const drawBars = (canvas, rows) => {
      const width = canvas.width, height = canvas.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, width, height);
      if (rows.length === 0) return;
      const style = getComputedStyle(document.body);
      ctx.fillStyle = style.getPropertyValue('--kode-accent') || '#4fc1ff';
      const max = rows[0].size || 1;
      const barH = Math.max(4, Math.min(14, (height - 20) / rows.length - 6));
      ctx.font = '11px monospace';
      rows.forEach((row, i) => {
        const y = 8 + i * (barH + 8);
        const w = Math.max(1, (row.size / max) * (width - 260));
        ctx.fillRect(150, y, w, barH);
        ctx.fillStyle = style.getPropertyValue('--kode-fg') || '#cccccc';
        ctx.textAlign = 'left';
        ctx.fillText(row.name, 4, y + barH);
        ctx.fillText(String(row.size), 156 + w + 6, y + barH);
        ctx.fillStyle = style.getPropertyValue('--kode-accent') || '#4fc1ff';
      });
    };
    const drawScatter = (canvas, points) => {
      const width = canvas.width, height = canvas.height;
      const ctx = canvas.getContext('2d');
      if (!ctx || points.length === 0) return;
      ctx.clearRect(0, 0, width, height);
      const maxX = Math.max.apply(null, points.map(p => p.sendAverageSize)) || 1;
      const maxY = Math.max.apply(null, points.map(p => p.recvAverageSize)) || 1;
      const style = getComputedStyle(document.body);
      ctx.fillStyle = style.getPropertyValue('--kode-accent') || '#4fc1ff';
      ctx.font = '11px monospace';
      ctx.textAlign = 'left';
      points.forEach(p => {
        const x = 20 + (p.sendAverageSize / maxX) * (width - 40);
        const y = height - 20 - (p.recvAverageSize / maxY) * (height - 40);
        ctx.fillRect(x, y, 4, 4);
        ctx.fillText(p.name, x + 6, y + 4);
      });
    };
    const rateColors = ['#4fc1ff', '#23d18b', '#f14c4c'];
    const drawRate = (canvas, series) => {
      const width = canvas.width, height = canvas.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, width, height);
      const names = Object.keys(series);
      if (names.length === 0) return;
      let max = 0;
      names.forEach(name => {
        series[name].forEach(v => { if (v !== null && v > max) max = v; });
      });
      if (max === 0) return;
      const len = Math.max.apply(null, names.map(name => series[name].length));
      const style = getComputedStyle(document.body);
      ctx.font = '11px monospace';
      names.forEach((name, k) => {
        const samples = series[name];
        ctx.strokeStyle = rateColors[k % rateColors.length];
        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath();
        let started = false;
        samples.forEach((v, i) => {
          if (v === null) { started = false; return; }
          const x = (i / Math.max(1, len - 1)) * (width - 160) + 10;
          const y = height - 20 - (v / max) * (height - 40);
          if (!started) { ctx.moveTo(x, y); started = true; } else { ctx.lineTo(x, y); }
        });
        ctx.stroke();
        ctx.fillText(name, width - 150, 16 + k * 14);
      });
    };
    const renderTable = (rows) => {
      if (rows.length === 0) { table.replaceChildren(); return; }
      const head = document.createElement('tr');
      [${JSON.stringify([t.colName, t.colSendCount, t.colSendSize, t.colSendAvg, t.colSendTotalSize, t.colSendTotalCount, t.colRecvCount, t.colRecvSize, t.colRecvAvg, t.colRecvTotalSize, t.colRecvTotalCount])}].forEach(text => {
        const th = document.createElement('th');
        th.textContent = text;
        head.append(th);
      });
      const body = rows.map(row => {
        const tr = document.createElement('tr');
        [row.name, row.sendCount, row.sendSize, row.sendAverageSize, row.totalSendSize, row.totalSendCount,
         row.recvCount, row.recvSize, row.recvAverageSize, row.totalRecvSize, row.totalRecvCount].forEach(value => {
          const td = document.createElement('td');
          td.textContent = String(value);
          tr.append(td);
        });
        return tr;
      });
      table.replaceChildren(...[head, ...body]);
    };
    const render = (state) => {
      component.replaceChildren(...state.components.map(item => {
        const option = document.createElement('option');
        option.value = item.key;
        option.textContent = item.name + ' — ' + item.address;
        return option;
      }));
      if (document.activeElement !== timing && String(state.timingLengthSeconds) !== timing.value && !state.sampling) {
        timing.value = String(state.timingLengthSeconds);
      }
      startBtn.disabled = state.sampling;
      stopBtn.disabled = !state.sampling;
      roundsEl.textContent = state.roundsText || '';
      message.textContent = state.error ? state.error.message : '';
      const fat = state.fattest;
      fattestEl.textContent = fat
        ? ${JSON.stringify(t.fattest)} + ': ' + fat.name + '  (send ' + fat.sendSize + ' / avg ' + fat.sendAverageSize + ')'
        : '';
      const sendCanvas = document.getElementById('send-bars');
      const recvCanvas = document.getElementById('recv-bars');
      const scatterCanvas = document.getElementById('scatter');
      const rateCanvas = document.getElementById('rate');
      sendCanvas.width = sendCanvas.clientWidth;
      sendCanvas.height = 180;
      recvCanvas.width = recvCanvas.clientWidth;
      recvCanvas.height = 180;
      scatterCanvas.width = scatterCanvas.clientWidth;
      scatterCanvas.height = 180;
      rateCanvas.width = rateCanvas.clientWidth;
      rateCanvas.height = 180;
      drawBars(sendCanvas, state.ranking.send);
      drawBars(recvCanvas, state.ranking.recv);
      drawScatter(scatterCanvas, state.scatter);
      drawRate(rateCanvas, state.rateSeries || {});
      renderTable(state.tableRows || []);
    };
    document.getElementById('refresh').addEventListener('click', () => vscode.postMessage({ command: 'refresh' }));
    startBtn.addEventListener('click', () => vscode.postMessage({
      command: 'start',
      componentKey: component.value,
      timingLengthSeconds: Number(timing.value)
    }));
    stopBtn.addEventListener('click', () => vscode.postMessage({ command: 'stop' }));
    window.addEventListener('message', event => {
      const state = event.data;
      if (state.command !== 'state') return;
      render(state);
    });
    vscode.postMessage({ command: 'refresh' });
  </script>
</body>
</html>`;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
