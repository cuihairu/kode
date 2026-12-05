import * as vscode from 'vscode';
import { randomNonce } from './webviewSecurity';
import { WEBVIEW_THEME_CSS } from './webviewTheme';
import { htmlLang, resolvePanelLocale, strings } from './webviewStrings';
import {
  discoverLocalComponents,
  queryWatcherPath,
  type KBEngineComponentInfo,
  type WatcherQueryResult
} from './backend/kbengineProtocol';
import {
  buildWatcherChildren,
  expandWatcherResult,
  isSparklineLeaf,
  pushSparkSample,
  sparkSampleFromValue,
  type WatcherTreeNode
} from './watcherTreeModel';

export interface WatcherTreeProtocol {
  discoverComponents(timeoutMs?: number): Promise<KBEngineComponentInfo[]>;
  queryWatcherPath(
    component: KBEngineComponentInfo,
    path: string,
    timeoutMs?: number
  ): Promise<WatcherQueryResult[]>;
}

export const defaultWatcherTreeProtocol: WatcherTreeProtocol = {
  discoverComponents: (timeoutMs?: number) => discoverLocalComponents({ timeoutMs }),
  queryWatcherPath
};

/**
 * Operation-face switches. The auto sparkline sampling reuses the runtime-query
 * operation gate (`kbengine.runtimeQuery.enabled`, default off) -- auto polling
 * against a live server stays behind the same deliberate switch as the runtime
 * panel stream. Manual expansion/selection always works.
 */
export interface WatcherTreeOptions {
  enabled?: () => boolean;
  pollIntervalMs?: () => number;
}

export const defaultWatcherTreeOptions: WatcherTreeOptions = {
  enabled: () =>
    vscode.workspace.getConfiguration('kbengine').get<boolean>(
      'runtimeQuery.enabled',
      false
    ),
  pollIntervalMs: () =>
    vscode.workspace.getConfiguration('kbengine').get<number>(
      'runtimeQuery.pollIntervalMs',
      2000
    )
};

/** The todo pins the sampling cadence to 1-2s; the shared config is clamped into that window. */
export function clampPollIntervalMs(raw: number | undefined): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : 2000;
  return Math.min(2000, Math.max(1000, Math.round(value)));
}

interface WatcherTreeMessage {
  command: 'refresh' | 'expand' | 'collapse' | 'select' | 'copy';
  componentKey?: unknown;
  path?: unknown;
  text?: unknown;
}

export interface WatcherTreeError {
  kind: 'discovery' | 'expand' | 'poll';
  path?: string;
  message: string;
}

interface TreeStateMessage {
  command: 'state';
  components: Array<{ key: string; name: string; address: string }>;
  tree: WatcherTreeNode[];
  sparkRings: Record<string, number[]>;
  selected: { path: string; value: string; samplesText: string } | null;
  polling: boolean;
  pollHint: string;
  labels: Record<string, string>;
  error: WatcherTreeError | null;
}

export class WatcherTreeWebView {
  private panel: vscode.WebviewPanel | null = null;
  private components: KBEngineComponentInfo[] = [];
  private error: WatcherTreeError | null = null;
  private roots: WatcherTreeNode[] = [];
  private selectedPath = '';
  private sparkRings = new Map<string, number[]>();
  private pollTimer: NodeJS.Timeout | null = null;
  private pollComponent: KBEngineComponentInfo | null = null;

  constructor(
    private context: vscode.ExtensionContext,
    private protocol: WatcherTreeProtocol = defaultWatcherTreeProtocol,
    private options: WatcherTreeOptions = defaultWatcherTreeOptions
  ) {}

  show(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'kbengine.watcherTree',
      'KBEngine Watcher Tree',
      vscode.ViewColumn.Two,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    this.panel.webview.html = this.render();
    this.panel.webview.onDidReceiveMessage(
      message => void this.handleMessage(message as WatcherTreeMessage),
      undefined,
      this.context.subscriptions
    );
    this.panel.onDidDispose(
      () => {
        this.stopPolling();
        this.panel = null;
      },
      undefined,
      this.context.subscriptions
    );
    void this.refresh();
  }

  /** Composition-root dispose: stop the sampling timer and close an open panel. */
  dispose(): void {
    this.stopPolling();
    if (this.panel) {
      this.panel.dispose();
      this.panel = null;
    }
  }

  private async handleMessage(message: WatcherTreeMessage): Promise<void> {
    if (message.command === 'refresh') {
      await this.refresh();
      return;
    }

    if (message.command === 'copy') {
      const text = typeof message.text === 'string' ? message.text : '';
      if (text) {
        try {
          await vscode.env.clipboard.writeText(text);
        } catch {
          // clipboard can be unavailable in restricted hosts; the panel still
          // shows path and value, so a failed copy is not a hard error
        }
      }
      return;
    }

    const path = typeof message.path === 'string' ? message.path.trim() : '';

    if (message.command === 'select') {
      this.selectedPath = path;
      this.postState();
      return;
    }

    if (message.command === 'collapse') {
      if (path === '') {
        // collapse-all: drop every fetched subtree and stop the sampling timer
        const visit = (nodes: WatcherTreeNode[]): void => {
          for (const node of nodes) {
            if (node.kind === 'dir') {
              node.expanded = false;
              node.children = undefined;
            }
            if (node.children) {
              visit(node.children);
            }
          }
        };
        visit(this.roots);
        this.stopPolling();
      } else {
        const node = this.findNode(path);
        if (node && node.kind === 'dir') {
          node.expanded = false;
          node.children = undefined;
        }
      }
      this.postState();
      return;
    }

    // expand
    const componentKey = typeof message.componentKey === 'string' ? message.componentKey : '';
    const component = this.findComponent(componentKey);
    if (!component) {
      this.error = { kind: 'expand', path, message: strings(resolvePanelLocale()).watcherTree.errSelectComponent };
      this.postState();
      return;
    }
    if (!path) {
      this.postState();
      return;
    }

    try {
      const watchers = await this.protocol.queryWatcherPath(component, path, 1200);
      const expansion = expandWatcherResult(path, watchers);
      this.mergeExpansion(path, expansion);
      this.error = null;
      this.ensurePolling(component);
      this.postState();
    } catch (error) {
      this.error = {
        kind: 'expand',
        path,
        message: strings(resolvePanelLocale()).watcherTree.errExpandFailed(path, errorMessage(error))
      };
      this.postState();
    }
  }

  /** Merge one expansion receipt into the tree; re-expansion refreshes children in place. */
  private mergeExpansion(path: string, expansion: ReturnType<typeof expandWatcherResult>): void {
    const children = buildWatcherChildren(path, expansion);
    if (path === 'root' || this.roots.length === 0) {
      const existing = this.roots.find(node => node.path === path);
      if (existing) {
        existing.expanded = true;
        existing.children = children;
      } else {
        this.roots = [
          {
            path,
            name: path,
            kind: 'dir',
            value: '',
            expanded: true,
            children
          }
        ];
      }
      return;
    }
    const node = this.findNode(path);
    if (node && node.kind === 'dir') {
      node.expanded = true;
      node.children = children;
    }
  }

  private findNode(path: string): WatcherTreeNode | undefined {
    const visit = (nodes: WatcherTreeNode[]): WatcherTreeNode | undefined => {
      for (const node of nodes) {
        if (node.path === path) {
          return node;
        }
        if (node.children) {
          const hit = visit(node.children);
          if (hit) {
            return hit;
          }
        }
      }
      return undefined;
    };
    return visit(this.roots);
  }

  /** Expanded directories that carry at least one spark-eligible leaf (one connection each per round). */
  private pollableDirs(): WatcherTreeNode[] {
    const dirs: WatcherTreeNode[] = [];
    const visit = (nodes: WatcherTreeNode[]): void => {
      for (const node of nodes) {
        if (node.kind === 'dir' && node.expanded && node.children?.some(child => child.kind === 'leaf' && isSparklineLeaf(child.name))) {
          dirs.push(node);
        }
        if (node.children) {
          visit(node.children);
        }
      }
    };
    visit(this.roots);
    return dirs;
  }

  private ensurePolling(component: KBEngineComponentInfo): void {
    if (!this.options.enabled?.()) {
      return;
    }
    this.pollComponent = component;
    if (this.pollTimer !== null) {
      return;
    }
    const intervalMs = clampPollIntervalMs(this.options.pollIntervalMs?.());
    this.pollTimer = setInterval(() => void this.runPollRound(), intervalMs);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.pollComponent = null;
  }

  private async runPollRound(): Promise<void> {
    const component = this.pollComponent;
    if (!component || !this.panel) {
      return;
    }
    const dirs = this.pollableDirs();
    if (dirs.length === 0) {
      return;
    }
    // one connection per expanded spark-bearing directory; receipts refresh the
    // leaf values already in the tree (unknown names are not invented as nodes)
    const receipts = await Promise.all(
      dirs.map(async dir => ({
        dir,
        watchers: await this.protocol
          .queryWatcherPath(component, dir.path, 1200)
          .catch((): WatcherQueryResult[] => [])
      }))
    );
    for (const { dir, watchers } of receipts) {
      if (watchers.length === 0) {
        continue; // failed round: keep last values, curve pauses (no invention)
      }
      const expansion = expandWatcherResult(dir.path, watchers);
      for (const leaf of expansion.leaves) {
        if (!isSparklineLeaf(leaf.name)) {
          continue;
        }
        const node = dir.children?.find(child => child.kind === 'leaf' && child.name === leaf.name);
        if (!node) {
          continue;
        }
        node.value = leaf.value;
        const sample = sparkSampleFromValue(leaf.value);
        if (sample !== null) {
          this.sparkRings.set(node.path, pushSparkSample(this.sparkRings.get(node.path) ?? [], sample));
        }
      }
    }
    this.postState();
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
    const locale = strings(resolvePanelLocale()).watcherTree;
    let selected: TreeStateMessage['selected'] = null;
    if (this.selectedPath) {
      const node = this.findNode(this.selectedPath);
      if (node && node.kind === 'leaf') {
        const samples = this.sparkRings.get(node.path)?.length ?? 0;
        selected = {
          path: node.path,
          value: node.value,
          samplesText: samples > 0 ? locale.samples(samples) : ''
        };
      } else {
        selected = { path: this.selectedPath, value: '', samplesText: '' };
      }
    }
    void this.panel.webview.postMessage({
      command: 'state',
      components: this.components.map(component => ({
        key: this.componentKey(component),
        name: component.fullName,
        address: `${component.intaddr}:${component.intport}`
      })),
      tree: this.roots,
      sparkRings: Object.fromEntries(this.sparkRings),
      selected,
      polling: this.pollTimer !== null,
      pollHint: this.options.enabled?.() ? locale.sparkHint : locale.pollDisabledHint,
      // locale labels ride along so the script never re-derives copy
      labels: {
        dir: locale.dirLabel,
        leaf: locale.leafLabel
      },
      error: this.error
    } satisfies TreeStateMessage);
  }

  private render(): string {
    const nonce = randomNonce();
    const locale = resolvePanelLocale();
    const t = strings(locale).watcherTree;
    return `<!doctype html>
<html lang="${htmlLang(locale)}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
${WEBVIEW_THEME_CSS}
body { padding: 0; }
.wt-body { display: flex; flex-direction: column; gap: 10px; padding: 12px 16px; }
.wt-toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.wt-toolbar .sel { min-width: 260px; }
.wt-hint { font-size: var(--kode-t-tag); color: var(--kode-fg-4); line-height: 1.5; }
#tree { list-style: none; margin: 0; padding: 0; font-family: var(--kode-mono); font-size: 12px; }
#tree ul { list-style: none; margin: 0; padding-left: 18px; border-left: 1px solid var(--kode-border-soft); }
.wt-row { display: flex; align-items: center; gap: 6px; padding: 3px 4px; border-radius: 3px; }
.wt-row:hover { background: var(--kode-surface-2, rgba(127,127,127,0.12)); }
.wt-row.selected { background: var(--kode-surface-2, rgba(127,127,127,0.18)); }
.wt-arrow { border: none; background: none; color: var(--kode-fg-3); cursor: pointer; width: 16px; padding: 0; font-size: 10px; }
.wt-name { color: var(--kode-fg); cursor: pointer; }
.wt-kind { font-size: 10px; color: var(--kode-fg-4); }
.wt-value { margin-left: auto; color: var(--kode-accent); font-family: var(--kode-mono); }
.wt-spark { width: 90px; height: 18px; flex: none; }
#selected-pane { border-top: 1px solid var(--kode-border); padding-top: 10px; font-family: var(--kode-mono); font-size: 12px; }
#selected-pane .path { color: var(--kode-fg-2); word-break: break-all; }
#selected-pane .val { color: var(--kode-accent); }
#message { color: var(--kode-err); font-size: var(--kode-t-meta); min-height: 1.2em; }
.wt-empty { padding: 24px 0; text-align: center; color: var(--kode-fg-4); font-size: var(--kode-t-meta); }
</style>
</head>
<body>
  <header class="kode-head">
    <h1>${t.title}</h1>
    <button id="refresh" class="kode-btn primary" type="button">${t.refreshComponents}</button>
  </header>
  <div class="wt-body">
    <div class="wt-toolbar">
      <label for="component">${t.component}</label>
      <select id="component" class="sel"></select>
      <button id="expand-root" class="kode-btn primary" type="button">${t.expandRoot}</button>
      <button id="collapse-all" class="kode-btn" type="button">${t.collapseAll}</button>
    </div>
    <output id="message" aria-live="polite"></output>
    <div class="wt-hint" id="spark-hint"></div>
    <ul id="tree"></ul>
    <p id="empty" class="wt-empty" hidden>${t.emptyTree}</p>
    <section id="selected-pane">
      <div>${t.selectedTitle}</div>
      <div id="selected-body">${t.noSelection}</div>
    </section>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const copyLabel = ${JSON.stringify(t.copy)};
    const copiedLabel = ${JSON.stringify(t.copied)};
    const component = document.getElementById('component');
    const message = document.getElementById('message');
    const tree = document.getElementById('tree');
    const empty = document.getElementById('empty');
    const sparkHint = document.getElementById('spark-hint');
    const selectedBody = document.getElementById('selected-body');
    let lastState = null;
    const drawSpark = (canvas, samples) => {
      if (samples.length < 2) return;
      const width = canvas.width, height = canvas.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const min = Math.min.apply(null, samples);
      const max = Math.max.apply(null, samples);
      const span = max - min || 1;
      const style = getComputedStyle(document.body);
      ctx.clearRect(0, 0, width, height);
      ctx.strokeStyle = style.getPropertyValue('--kode-accent') || '#4fc1ff';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i < samples.length; i++) {
        const x = (i / (samples.length - 1)) * (width - 2) + 1;
        const y = height - 2 - ((samples[i] - min) / span) * (height - 4);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    };
    const buildNode = (node, rings, labels) => {
      const li = document.createElement('li');
      const row = document.createElement('div');
      row.className = 'wt-row';
      row.dataset.path = node.path;
      row.dataset.kind = node.kind;
      if (node.kind === 'dir') {
        const arrow = document.createElement('button');
        arrow.type = 'button';
        arrow.className = 'wt-arrow';
        arrow.textContent = node.expanded ? '\\u25be' : '\\u25b8';
        arrow.addEventListener('click', () => {
          vscode.postMessage({ command: node.expanded ? 'collapse' : 'expand', componentKey: component.value, path: node.path });
        });
        const name = document.createElement('span');
        name.className = 'wt-name';
        name.textContent = node.name;
        name.addEventListener('click', () => {
          vscode.postMessage({ command: node.expanded ? 'collapse' : 'expand', componentKey: component.value, path: node.path });
        });
        const kind = document.createElement('span');
        kind.className = 'wt-kind';
        kind.textContent = labels.dir;
        row.append(arrow, name, kind);
        li.append(row);
        if (node.expanded && node.children) {
          const ul = document.createElement('ul');
          for (const child of node.children) ul.append(buildNode(child, rings, labels));
          li.append(ul);
        }
        return li;
      }
      const name = document.createElement('span');
      name.className = 'wt-name';
      name.textContent = node.name;
      name.addEventListener('click', () => vscode.postMessage({ command: 'select', path: node.path }));
      const kind = document.createElement('span');
      kind.className = 'wt-kind';
      kind.textContent = labels.leaf;
      const value = document.createElement('span');
      value.className = 'wt-value';
      value.textContent = node.value;
      row.append(name, kind, value);
      const ring = rings[node.path] || [];
      const sparkEligible = /(?:time|count|size|load)$/i.test(node.name);
      if (sparkEligible && ring.length > 0) {
        const canvas = document.createElement('canvas');
        canvas.className = 'wt-spark';
        canvas.dataset.path = node.path;
        canvas.width = 90;
        canvas.height = 18;
        row.append(canvas);
      }
      li.append(row);
      return li;
    };
    const render = (state) => {
      component.replaceChildren(...state.components.map(item => {
        const option = document.createElement('option');
        option.value = item.key;
        option.textContent = item.name + ' — ' + item.address;
        return option;
      }));
      const rings = state.sparkRings || {};
      tree.replaceChildren(...state.tree.map(node => buildNode(node, rings, state.labels)));
      tree.querySelectorAll('canvas.wt-spark').forEach(canvas => {
        drawSpark(canvas, rings[canvas.dataset.path] || []);
      });
      empty.hidden = state.tree.length !== 0;
      message.textContent = state.error ? state.error.message : '';
      sparkHint.textContent = state.pollHint || '';
      const selected = state.selected;
      if (!selected || !selected.path) {
        selectedBody.textContent = ${JSON.stringify(t.noSelection)};
        return;
      }
      selectedBody.replaceChildren();
      const pathLine = document.createElement('div');
      pathLine.className = 'path';
      pathLine.textContent = selected.path;
      const valueLine = document.createElement('div');
      valueLine.className = 'val';
      valueLine.textContent = selected.value;
      const meta = document.createElement('div');
      meta.textContent = selected.samplesText || '';
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'kode-btn';
      copy.textContent = copyLabel;
      copy.addEventListener('click', () => {
        vscode.postMessage({ command: 'copy', text: selected.path + ' = ' + selected.value });
        copy.textContent = copiedLabel;
        setTimeout(() => { copy.textContent = copyLabel; }, 1200);
      });
      selectedBody.append(pathLine, valueLine, meta, copy);
    };
    document.getElementById('refresh').addEventListener('click', () => vscode.postMessage({ command: 'refresh' }));
    document.getElementById('expand-root').addEventListener('click', () => vscode.postMessage({ command: 'expand', componentKey: component.value, path: 'root' }));
    document.getElementById('collapse-all').addEventListener('click', () => vscode.postMessage({ command: 'collapse', path: '' }));
    window.addEventListener('message', event => {
      const state = event.data;
      if (state.command !== 'state') return;
      lastState = state;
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
