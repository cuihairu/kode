import * as vscode from 'vscode';
import { discoverLocalComponents, startProfileQuery, type KBEngineComponentInfo, type ProfileQueryResult } from './backend/kbengineProtocol';
import { randomNonce } from './webviewSecurity';
import { WEBVIEW_THEME_CSS } from './webviewTheme';
import { htmlLang, resolvePanelLocale, strings } from './webviewStrings';
import { estimateEventSizeHistogram, eventProfileTotals, flattenEventProfile, rankEventTraffic, type EventTrafficRow } from './eventProfileModel';

export interface EventProfileProtocol {
  discoverComponents(timeoutMs?: number): Promise<KBEngineComponentInfo[]>;
  startProfileQuery(
    component: KBEngineComponentInfo,
    options: { profileName: string; kind: 'eventprofile'; timingLengthSeconds: number },
    timeoutMs?: number
  ): Promise<ProfileQueryResult[]>;
}

const defaultProtocol: EventProfileProtocol = { discoverComponents: timeoutMs => discoverLocalComponents({ timeoutMs }), startProfileQuery };

interface EventProfileMessage { command: 'refresh' | 'sample'; componentKey?: unknown; timingLengthSeconds?: unknown }

export interface EventProfileState {
  command: 'state';
  components: Array<{ key: string; name: string; address: string }>;
  selectedKey: string;
  sampling: boolean;
  timingLengthSeconds: number;
  timingLength: number;
  totals: { count: number; size: number; activeEvents: number };
  countRanking: EventTrafficRow[];
  sizeRanking: EventTrafficRow[];
  sizeHistogram: ReturnType<typeof estimateEventSizeHistogram>;
  rows: EventTrafficRow[];
  error: string | null;
}

export class EventProfileWebView {
  private panel: vscode.WebviewPanel | null = null;
  private components: KBEngineComponentInfo[] = [];
  private selectedKey = '';
  private sampling = false;
  private timingLengthSeconds = 10;
  private timingLength = 0;
  private rows: EventTrafficRow[] = [];
  private error: string | null = null;

  constructor(private readonly context: vscode.ExtensionContext, private readonly protocol: EventProfileProtocol = defaultProtocol) {}

  show(): void {
    if (this.panel) { this.panel.reveal(); return; }
    this.panel = vscode.window.createWebviewPanel('kbengine.eventProfile', 'KBEngine Event Profile', vscode.ViewColumn.Two, { enableScripts: true, retainContextWhenHidden: true });
    this.panel.webview.html = this.render();
    this.panel.webview.onDidReceiveMessage(message => void this.handleMessage(message as EventProfileMessage), undefined, this.context.subscriptions);
    this.panel.onDidDispose(() => { this.sampling = false; this.panel = null; }, undefined, this.context.subscriptions);
    void this.refresh();
  }

  dispose(): void {
    this.sampling = false;
    this.panel?.dispose();
    this.panel = null;
  }

  private async handleMessage(message: EventProfileMessage): Promise<void> {
    if (message.command === 'refresh') { await this.refresh(); return; }
    const key = typeof message.componentKey === 'string' ? message.componentKey : '';
    const component = this.components.find(item => this.key(item) === key);
    if (!component) {
      this.error = strings(resolvePanelLocale()).eventProfile.noComponents;
      this.postState();
      return;
    }
    if (this.sampling) return;
    this.selectedKey = key;
    this.timingLengthSeconds = clampTimingLength(typeof message.timingLengthSeconds === 'number' ? message.timingLengthSeconds : undefined);
    this.sampling = true;
    this.error = null;
    this.rows = [];
    this.timingLength = 0;
    this.postState();
    try {
      const results = await this.protocol.startProfileQuery(component, {
        profileName: 'kode-eventprofile', kind: 'eventprofile', timingLengthSeconds: this.timingLengthSeconds
      }, this.timingLengthSeconds * 1000 + 3000);
      if (!this.sampling || !this.panel) return;
      const matching = results.filter(result => result.kind === 'eventprofile' && Array.isArray(result.events));
      const groups = matching.flatMap(result => result.events ?? []);
      if (groups.length === 0) {
        this.error = strings(resolvePanelLocale()).eventProfile.noResponse;
      } else {
        this.rows = flattenEventProfile(groups);
        this.timingLength = Math.max(...matching.map(result => result.timingLength));
      }
    } catch (error) {
      this.error = strings(resolvePanelLocale()).eventProfile.failed(error instanceof Error ? error.message : String(error));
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
      if (this.components.length === 0) this.error = strings(resolvePanelLocale()).eventProfile.noComponents;
    } catch (error) {
      this.components = [];
      this.error = error instanceof Error ? error.message : String(error);
    }
    this.postState();
  }

  private key(component: KBEngineComponentInfo): string { return `${component.componentType}:${component.componentID.toString()}`; }

  private postState(): void {
    if (!this.panel) return;
    const state: EventProfileState = {
      command: 'state',
      components: this.components.map(item => ({ key: this.key(item), name: item.fullName, address: `${item.intaddr}:${item.intport}` })),
      selectedKey: this.selectedKey,
      sampling: this.sampling,
      timingLengthSeconds: this.timingLengthSeconds,
      timingLength: this.timingLength,
      totals: eventProfileTotals(this.rows),
      countRanking: rankEventTraffic(this.rows, 'count'),
      sizeRanking: rankEventTraffic(this.rows, 'size'),
      sizeHistogram: estimateEventSizeHistogram(this.rows),
      rows: [...this.rows].sort((left, right) => right.size - left.size),
      error: this.error
    };
    void this.panel.webview.postMessage(state);
  }

  private render(): string {
    const nonce = randomNonce();
    const locale = resolvePanelLocale();
    const t = strings(locale).eventProfile;
    return `<!doctype html><html lang="${htmlLang(locale)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';"><style>
${WEBVIEW_THEME_CSS}
body{padding:0}.ep-body{display:flex;flex-direction:column;gap:10px;padding:12px 16px}.ep-toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.ep-toolbar input{width:64px}.ep-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}.ep-card{border:1px solid var(--kode-border-soft);padding:8px}.ep-card strong{display:block;font-size:18px}.ep-chart{display:flex;flex-direction:column;gap:4px}.ep-bar{display:grid;grid-template-columns:minmax(130px,1fr) 3fr 5em;gap:8px;align-items:center;font:12px var(--kode-mono)}.ep-track{height:14px;background:var(--kode-bg-2)}.ep-fill{height:100%;background:var(--kode-accent)}.ep-hist{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px;align-items:end;height:150px}.ep-bin{display:flex;flex-direction:column;justify-content:end;align-items:center;height:100%;font-size:11px;text-align:center}.ep-bin-fill{width:70%;min-height:1px;background:var(--kode-warn)}.ep-table{border-collapse:collapse;font:11px var(--kode-mono);width:100%}.ep-table th,.ep-table td{border:1px solid var(--kode-border-soft);padding:3px 6px;text-align:right}.ep-table th:first-child,.ep-table td:first-child{text-align:left}.ep-message{color:var(--kode-err);min-height:1.2em}.ep-caption{color:var(--kode-fg-3);font-size:var(--kode-t-meta)}
</style></head><body><header class="kode-head"><h1>${t.title}</h1><button id="refresh" class="kode-btn primary">${t.refresh}</button></header><main class="ep-body"><div class="ep-toolbar"><label for="component">${t.component}</label><select id="component" class="sel" style="min-width:240px"></select><label for="timing">${t.window}</label><input id="timing" type="number" min="5" max="60" value="10"><button id="sample" class="kode-btn primary">${t.sample}</button><span id="sampled"></span></div><div class="ep-grid"><div class="ep-card">${t.totalCount}<strong id="total-count">0</strong></div><div class="ep-card">${t.totalBytes}<strong id="total-size">0</strong></div><div class="ep-card">${t.activeEvents}<strong id="active-events">0</strong></div></div><output id="message" class="ep-message" aria-live="polite"></output><section><h2>${t.countRanking}</h2><div id="count-chart" class="ep-chart"></div></section><section><h2>${t.sizeRanking}</h2><div id="size-chart" class="ep-chart"></div></section><section><h2>${t.histogram}</h2><p class="ep-caption">${t.histogramNote}</p><div id="histogram" class="ep-hist"></div></section><section><h2>${t.details}</h2><table id="details" class="ep-table"></table></section></main><script nonce="${nonce}">
const vscode=acquireVsCodeApi(),component=document.getElementById('component'),timing=document.getElementById('timing'),sample=document.getElementById('sample');
const safe=(value)=>String(value??'');
function bars(id,rows,key){const root=document.getElementById(id);root.replaceChildren();const max=Math.max(1,...rows.map(r=>r[key]));for(const row of rows){const line=document.createElement('div');line.className='ep-bar';const label=document.createElement('span');label.textContent=row.typeName+'.'+row.name;const track=document.createElement('div');track.className='ep-track';const fill=document.createElement('div');fill.className='ep-fill';fill.style.width=Math.max(1,row[key]/max*100)+'%';track.appendChild(fill);const value=document.createElement('span');value.textContent=Number(row[key]).toLocaleString();line.append(label,track,value);root.appendChild(line)}}
function histogram(buckets){const root=document.getElementById('histogram');root.replaceChildren();const max=Math.max(1,...buckets.map(b=>b.events));for(const bucket of buckets){const bin=document.createElement('div');bin.className='ep-bin';const n=document.createElement('span');n.textContent=Number(bucket.events).toLocaleString();const fill=document.createElement('div');fill.className='ep-bin-fill';fill.style.height=Math.max(1,bucket.events/max*105)+'px';const label=document.createElement('span');label.textContent=bucket.label;bin.append(n,fill,label);root.appendChild(bin)}}
function table(rows){const root=document.getElementById('details');root.replaceChildren();const headers=${JSON.stringify([t.type,t.name,t.count,t.bytes,t.averageBytes])};const head=document.createElement('tr');for(const text of headers){const th=document.createElement('th');th.textContent=text;head.appendChild(th)}const thead=document.createElement('thead');thead.appendChild(head);root.appendChild(thead);const body=document.createElement('tbody');for(const row of rows){const tr=document.createElement('tr');for(const value of [row.typeName,row.name,row.count,row.size,Math.round(row.averageSize)]){const td=document.createElement('td');td.textContent=safe(value);tr.appendChild(td)}body.appendChild(tr)}root.appendChild(body)}
function render(state){const selected=state.selectedKey;component.replaceChildren();for(const item of state.components){const option=document.createElement('option');option.value=item.key;option.textContent=item.name+' · '+item.address;option.selected=item.key===selected;component.appendChild(option)}document.getElementById('total-count').textContent=Number(state.totals.count).toLocaleString();document.getElementById('total-size').textContent=Number(state.totals.size).toLocaleString()+' B';document.getElementById('active-events').textContent=String(state.totals.activeEvents);document.getElementById('sampled').textContent=state.timingLength?${JSON.stringify(t.duration)}.replace('{0}',String(state.timingLength)) : '';document.getElementById('message').textContent=state.error||'';sample.disabled=state.sampling;bars('count-chart',state.countRanking,'count');bars('size-chart',state.sizeRanking,'size');histogram(state.sizeHistogram);table(state.rows)}
document.getElementById('refresh').addEventListener('click',()=>vscode.postMessage({command:'refresh'}));sample.addEventListener('click',()=>vscode.postMessage({command:'sample',componentKey:component.value,timingLengthSeconds:Number(timing.value)}));window.addEventListener('message',event=>{if(event.data?.command==='state')render(event.data)});
</script></body></html>`;
  }
}

export function clampEventProfileWindow(raw: number | undefined): number {
  return clampTimingLength(raw);
}

function clampTimingLength(raw: number | undefined): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : 10;
  return Math.min(60, Math.max(5, Math.round(value)));
}
