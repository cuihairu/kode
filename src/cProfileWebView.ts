import * as vscode from 'vscode';
import { discoverLocalComponents, startProfileQuery, type CProfileRow, type KBEngineComponentInfo, type ProfileQueryResult } from './backend/kbengineProtocol';
import { builtInProfileSeries, mergeCProfileRows, pushCProfileSample, rankCProfileRows, type CProfileSample } from './cProfileModel';
import { randomNonce } from './webviewSecurity';
import { WEBVIEW_THEME_CSS } from './webviewTheme';
import { htmlLang, resolvePanelLocale, strings } from './webviewStrings';

export interface CProfileProtocol {
  discoverComponents(timeoutMs?: number): Promise<KBEngineComponentInfo[]>;
  startProfileQuery(
    component: KBEngineComponentInfo,
    options: { profileName: string; kind: 'cprofile'; timingLengthSeconds: number },
    timeoutMs?: number
  ): Promise<ProfileQueryResult[]>;
}

const defaultProtocol: CProfileProtocol = { discoverComponents: timeoutMs => discoverLocalComponents({ timeoutMs }), startProfileQuery };
interface CProfileMessage { command: 'refresh' | 'start' | 'stop'; componentKey?: unknown; timingLengthSeconds?: unknown }

export interface CProfileState {
  command: 'state';
  components: Array<{ key: string; name: string; address: string }>;
  selectedKey: string;
  sampling: boolean;
  timingLengthSeconds: number;
  rounds: number;
  ranked: ReturnType<typeof rankCProfileRows>;
  builtInSeries: ReturnType<typeof builtInProfileSeries>;
  error: string | null;
}

export class CProfileWebView {
  private panel: vscode.WebviewPanel | null = null;
  private components: KBEngineComponentInfo[] = [];
  private selectedKey = '';
  private sampling = false;
  private timingLengthSeconds = 10;
  private samples: CProfileSample[] = [];
  private error: string | null = null;

  constructor(private readonly context: vscode.ExtensionContext, private readonly protocol: CProfileProtocol = defaultProtocol) {}

  show(): void {
    if (this.panel) { this.panel.reveal(); return; }
    this.panel = vscode.window.createWebviewPanel('kbengine.cProfile', 'KBEngine C Profile', vscode.ViewColumn.Two, { enableScripts: true, retainContextWhenHidden: true });
    this.panel.webview.html = this.render();
    this.panel.webview.onDidReceiveMessage(message => void this.handleMessage(message as CProfileMessage), undefined, this.context.subscriptions);
    this.panel.onDidDispose(() => { this.sampling = false; this.panel = null; }, undefined, this.context.subscriptions);
    void this.refresh();
  }

  dispose(): void { this.sampling = false; this.panel?.dispose(); this.panel = null; }

  private async handleMessage(message: CProfileMessage): Promise<void> {
    if (message.command === 'refresh') { await this.refresh(); return; }
    if (message.command === 'stop') { this.sampling = false; this.postState(); return; }
    const key = typeof message.componentKey === 'string' ? message.componentKey : '';
    const component = this.components.find(item => this.key(item) === key);
    if (!component) { this.error = strings(resolvePanelLocale()).cProfile.noComponents; this.postState(); return; }
    if (this.sampling) return;
    this.selectedKey = key;
    this.timingLengthSeconds = clampWindow(message.timingLengthSeconds);
    this.samples = [];
    this.error = null;
    this.sampling = true;
    this.postState();
    await this.runRounds(component);
  }

  private async runRounds(component: KBEngineComponentInfo): Promise<void> {
    try {
      while (this.sampling && this.panel) {
        const results = await this.protocol.startProfileQuery(component, {
          profileName: 'kode-cprofile', kind: 'cprofile', timingLengthSeconds: this.timingLengthSeconds
        }, this.timingLengthSeconds * 1000 + 3000);
        if (!this.sampling || !this.panel) break;
        const profileRows: CProfileRow[] = [];
        for (const result of results) {
          if (result.kind !== 'cprofile') continue;
          for (const row of result.rows ?? []) {
            if ('totalTime' in row) profileRows.push(row);
          }
        }
        const rows = mergeCProfileRows(profileRows);
        if (rows.length === 0) {
          this.error = strings(resolvePanelLocale()).cProfile.noResponse;
          break;
        }
        this.samples = pushCProfileSample(this.samples, { receivedAtMs: Date.now(), timingLengthSeconds: this.timingLengthSeconds, rows });
        this.postState();
      }
    } catch (error) {
      this.error = strings(resolvePanelLocale()).cProfile.failed(error instanceof Error ? error.message : String(error));
    } finally {
      this.sampling = false;
      this.postState();
    }
  }

  private async refresh(): Promise<void> {
    this.error = null;
    try {
      this.components = await this.protocol.discoverComponents(1200);
      if (!this.components.some(item => this.key(item) === this.selectedKey)) this.selectedKey = this.components[0] ? this.key(this.components[0]) : '';
      if (this.components.length === 0) this.error = strings(resolvePanelLocale()).cProfile.noComponents;
    } catch (error) {
      this.components = [];
      this.error = error instanceof Error ? error.message : String(error);
    }
    this.postState();
  }

  private key(component: KBEngineComponentInfo): string { return `${component.componentType}:${component.componentID.toString()}`; }

  private postState(): void {
    if (!this.panel) return;
    const latest = this.samples.at(-1);
    const state: CProfileState = {
      command: 'state',
      components: this.components.map(item => ({ key: this.key(item), name: item.fullName, address: `${item.intaddr}:${item.intport}` })),
      selectedKey: this.selectedKey,
      sampling: this.sampling,
      timingLengthSeconds: this.timingLengthSeconds,
      rounds: this.samples.length,
      ranked: rankCProfileRows(latest?.rows ?? []),
      builtInSeries: builtInProfileSeries(this.samples),
      error: this.error
    };
    void this.panel.webview.postMessage(state);
  }

  private render(): string {
    const nonce = randomNonce();
    const locale = resolvePanelLocale();
    const t = strings(locale).cProfile;
    return `<!doctype html><html lang="${htmlLang(locale)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';"><style>
${WEBVIEW_THEME_CSS}
body{padding:0}.cp-body{display:flex;flex-direction:column;gap:10px;padding:12px 16px}.cp-toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.cp-toolbar input{width:64px}.cp-chart{display:flex;flex-direction:column;gap:4px}.cp-row{display:grid;grid-template-columns:minmax(140px,1fr) 3fr 8em;gap:8px;align-items:center;font:12px var(--kode-mono)}.cp-track{height:14px;background:var(--kode-bg-2)}.cp-fill{height:100%;background:var(--kode-accent)}.cp-line{width:100%;height:220px}.cp-message{color:var(--kode-err);min-height:1.2em}.cp-caption{color:var(--kode-fg-3);font-size:var(--kode-t-meta)}
</style></head><body><header class="kode-head"><h1>${t.title}</h1><button id="refresh" class="kode-btn">${t.refresh}</button></header><main class="cp-body"><div class="cp-toolbar"><label for="component">${t.component}</label><select id="component" class="sel" style="min-width:240px"></select><label for="timing">${t.window}</label><input id="timing" type="number" min="5" max="60" value="10"><button id="start" class="kode-btn primary">${t.start}</button><button id="stop" class="kode-btn" disabled>${t.stop}</button><span id="rounds"></span></div><output id="message" class="cp-message" aria-live="polite"></output><section><h2>${t.topTitle}</h2><p class="cp-caption">${t.topNote}</p><div id="top" class="cp-chart"></div></section><section><h2>${t.builtInTitle}</h2><svg id="built-in" class="cp-line" role="img" aria-label="${t.builtInTitle}" viewBox="0 0 900 220"></svg><div id="legend"></div></section></main><script nonce="${nonce}">
const vscode=acquireVsCodeApi(),component=document.getElementById('component'),timing=document.getElementById('timing'),start=document.getElementById('start'),stop=document.getElementById('stop');
const colors=['#3794ff','#cca700','#89d185','#f14c4c','#c586c0'];
function topRows(rows){const root=document.getElementById('top');root.replaceChildren();const max=Math.max(1,...rows.map(row=>row.totalTime));for(const row of rows){const line=document.createElement('div');line.className='cp-row';const label=document.createElement('span');label.textContent=row.name;const track=document.createElement('div');track.className='cp-track';const fill=document.createElement('div');fill.className='cp-fill';fill.style.width=Math.max(1,row.totalTime/max*100)+'%';track.appendChild(fill);const value=document.createElement('span');value.textContent=row.totalTime.toFixed(4)+' s · '+(row.share*100).toFixed(1)+'%';line.append(label,track,value);root.appendChild(line)}}
function curve(series){const svg=document.getElementById('built-in');svg.replaceChildren();const names=Object.keys(series),values=names.flatMap(name=>series[name].filter(value=>value!==null)),max=Math.max(0.001,...values),length=Math.max(1,...names.map(name=>series[name].length));for(let n=0;n<names.length;n++){const name=names[n],points=series[name].map((value,i)=>value===null?null:[30+i*(840/Math.max(1,length-1)),190-(value/max)*165]).filter(Boolean);if(points.length<1)continue;const poly=document.createElementNS('http://www.w3.org/2000/svg','polyline');poly.setAttribute('fill','none');poly.setAttribute('stroke',colors[n]);poly.setAttribute('stroke-width','2');poly.setAttribute('points',points.map(point=>point.join(',')).join(' '));svg.appendChild(poly)}const legend=document.getElementById('legend');legend.replaceChildren();for(let n=0;n<names.length;n++){const item=document.createElement('span');item.textContent=names[n];item.style.color=colors[n];item.style.marginRight='12px';legend.appendChild(item)}}
function render(state){component.replaceChildren();for(const item of state.components){const option=document.createElement('option');option.value=item.key;option.textContent=item.name+' · '+item.address;option.selected=item.key===state.selectedKey;component.appendChild(option)}topRows(state.ranked);curve(state.builtInSeries);document.getElementById('message').textContent=state.error||'';document.getElementById('rounds').textContent=String(state.rounds);start.disabled=state.sampling;stop.disabled=!state.sampling}
document.getElementById('refresh').addEventListener('click',()=>vscode.postMessage({command:'refresh'}));start.addEventListener('click',()=>vscode.postMessage({command:'start',componentKey:component.value,timingLengthSeconds:Number(timing.value)}));stop.addEventListener('click',()=>vscode.postMessage({command:'stop'}));window.addEventListener('message',event=>{if(event.data?.command==='state')render(event.data)});
</script></body></html>`;
  }
}

function clampWindow(raw: unknown): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : 10;
  return Math.min(60, Math.max(5, Math.round(value)));
}
