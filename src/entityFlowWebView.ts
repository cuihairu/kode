/**
 * The entity architecture flow-graph WebView (batch 124).
 *
 * The graph data model, the mermaid text and the Markdown export all live in
 * the entityFlowGraph pure-function layer; this class only assembles: locate
 * the active entity -> build the graph -> the embedded mermaid graph +
 * per-edge engine provenance -> export. Edge members carry their declaration
 * line, and clicking jumps back to the def declaration; the flag-position
 * semantics and engine provenance all come from the graph-building layer —
 * the panel side never sets up its own criteria.
 */

import * as path from 'path';
import * as vscode from 'vscode';
import { randomNonce, webviewAssetUri, webviewScriptCsp } from './webviewSecurity';
import { createDefinitionSemanticsLoader } from './backend/definitionSemantics';
import { resolveEntityHasCell } from './backend/databaseSchemaCore';
import { buildSchemaSourcePorts } from './backend/databaseSchemaSource';
import { getDefinitionWorkspaceLayout } from './definitionWorkspace';
import {
  buildEntityFlowGraph,
  renderEntityFlowMarkdown,
  renderEntityFlowMermaid,
} from './backend/entityFlowGraph';
import type { EntityFlowGraph, FlowEdge, FlowActor } from './backend/entityFlowGraph';
import { WEBVIEW_THEME_CSS } from './webviewTheme';
import { htmlLang, resolvePanelLocale, strings } from './webviewStrings';

/** UI-06: actor labels go through the string table (zh/en), keys one-to-one with FlowActor */
function actorLabel(actor: FlowActor, t: ReturnType<typeof strings>['entityFlow']): string {
  const map: Record<FlowActor, string> = {
    client: t.actorClient,
    base: t.actorBase,
    cell: t.actorCell,
    aoi: t.actorAoi,
    db: t.actorDb
  };
  return map[actor];
}

type FlowExportFormat = 'markdown' | 'svg' | 'png';

export class EntityFlowWebView {
  private panel: vscode.WebviewPanel | null = null;
  private currentEntityName: string | null = null;
  private currentGraph: EntityFlowGraph | null = null;
  private pendingExport: { format: FlowExportFormat; uri: vscode.Uri } | null = null;
  // BG-WARM request generation: incremented on every show (panel close included); if the generation has moved on after an await, discard —
  // switching entities/closing the panel while waiting means the old request no longer overwrites the new view nor reopens the panel.
  private showGeneration = 0;
  // Entity keys that already produced a graph: these keys no longer consume the warm-up cache (switching away and back, or reopening after edits, always compute fresh),
  // the activation-time snapshot serves only each entity's first opening.
  private readonly servedEntities = new Set<string>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    // BG-WARM: the source of background warm-up artifacts (the panel reads the cache only). Without injection, behavior matches pre-migration.
    private readonly warmup?: import('./backend/backgroundWarmup').PanelWarmupSource
  ) {}

  /** Shows the flow graph: an explicit entity name wins, otherwise the active .def editor's file name. */
  async show(entityName?: string): Promise<void> {
    const resolved = entityName ?? this.activeDefEntityName();
    if (!resolved) {
      vscode.window.showInformationMessage('请先打开一个实体 .def 文件');
      return;
    }

    // BG-WARM read-only cache: a done warm-up artifact -> render directly, skipping buildGraph (instant);
    // running -> open the panel on a progress page first, reusing the in-flight task (the same Promise never recomputes);
    // missing/failed -> fall back to the existing compute-now path.
    // Invalidation criteria: once this entity has produced a graph in this session (a repeated show / switching away and back / reopening after edits)
    // the cache is no longer consumed and a fresh computation takes the latest — the activation-time snapshot serves only each entity's first opening.
    const generation = ++this.showGeneration;
    const artifactKey = `flowGraph:${resolved}`;
    const cached = this.servedEntities.has(resolved)
      ? undefined
      : this.warmup?.peekArtifact<EntityFlowGraph>(artifactKey);
    if (cached && cached.state === 'done' && cached.value) {
      this.applyGraph(resolved, cached.value);
      return;
    }
    if (cached && cached.state === 'running' && this.warmup) {
      this.ensurePanel();
      this.panel!.title = `KBEngine 实体架构流程 · ${resolved}`;
      this.panel!.webview.html = this.getWarmupProgressHtml(resolved);
      this.panel!.reveal();
      const reused = await this.warmup.artifact<EntityFlowGraph>(artifactKey);
      // Superseded by a later show while waiting, or the panel already closed: the old request is voided wholesale — it neither overwrites the new view
      // nor rebuilds an empty shell for the closed panel.
      if (generation !== this.showGeneration || !this.panel) {
        return;
      }
      const graph = reused ?? this.buildGraph(resolved);
      if (!graph) {
        vscode.window.showWarningMessage(`打开架构流程图失败: ${resolved} (未找到实体定义)`);
        return;
      }
      this.applyGraph(resolved, graph);
      return;
    }

    // Build the graph before opening the panel: no shell panel is left behind when the entity is unregistered
    const graph = this.buildGraph(resolved);
    if (!graph) {
      vscode.window.showWarningMessage(`打开架构流程图失败: ${resolved} (未找到实体定义)`);
      return;
    }

    this.ensurePanel();
    this.applyGraph(resolved, graph);
  }

  /** BG-WARM: the in-progress warm-up page (a partial-result slot); applyGraph replaces it once the real graph completes. */
  private getWarmupProgressHtml(entityName: string): string {
    const snapshot = this.warmup?.snapshot();
    const detail = snapshot
      ? `${snapshot.completedStages}/${snapshot.totalStages}${snapshot.currentLabel ? ` · ${snapshot.currentLabel}` : ''}`
      : '';
    return `<!DOCTYPE html>
<html>
<body class="kbengine-warmup">
  <h1>KBEngine 索引预热中</h1>
  <p>实体 ${entityName} 的架构流程图正在后台分析(${detail})。</p>
  <p>完成后本面板自动展示流程图。</p>
</body>
</html>`;
  }

  /** The panel is built lazily (idempotent); message wiring follows the existing criteria. */
  private ensurePanel(): vscode.WebviewPanel {
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(
        'kbengine.entityFlow',
        'KBEngine 实体架构流程',
        vscode.ViewColumn.Two,
        {
          enableScripts: true,
          retainContextWhenHidden: true
        }
      );

      this.panel.onDidDispose(() => {
        this.panel = null;
        this.showGeneration += 1; // Closing the panel voids every in-flight show request
      });

      this.panel.webview.onDidReceiveMessage(
        async message => {
          switch (message.command) {
            case 'refresh':
              if (this.currentEntityName) {
                await this.show(this.currentEntityName);
              }
              break;
            case 'openMember':
              await this.openMember(message.filePath, message.line);
              break;
            case 'export':
              await this.exportGraph(message.format);
              break;
            case 'exportData':
              await this.saveExportedGraph(message.format, message.data);
              break;
          }
        },
        null,
        this.context.subscriptions
      );
    }
    return this.panel;
  }

  /** Renders the current entity's graph: bookkeeping + title + HTML + reveal (cache hits and fresh computes share one exit). */
  private applyGraph(entityName: string, graph: EntityFlowGraph): void {
    this.currentEntityName = entityName;
    this.currentGraph = graph;
    this.servedEntities.add(entityName); // Already produced a graph: this key stops consuming the warm-up cache from here on
    if (!this.panel) {
      this.ensurePanel();
    }
    this.panel!.title = `KBEngine 实体架构流程 · ${entityName}`;
    this.panel!.webview.html = this.getWebviewContent(graph);
    this.panel!.reveal();
  }

  private activeDefEntityName(): string | undefined {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'kbengine-def') {
      return undefined;
    }
    return path.basename(editor.document.uri.fsPath, '.def');
  }

  /**
 * Builds the graph: returns null when there is no workspace or the entity is
 * unregistered, and the caller gives an honest notice.
 * BG-WARM: exposed to the warm-up pipeline (the stage body and the panel's
 * fresh compute share the same graph-building exit; the criteria never forks).
 */
  buildGraph(entityName: string): EntityFlowGraph | null {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const loader = workspaceRoot ? createDefinitionSemanticsLoader(workspaceRoot) : null;
    const semantics = loader?.loadResolved(entityName, 'entity', true);
    if (!workspaceRoot || !semantics) {
      return null;
    }

    const layout = getDefinitionWorkspaceLayout(workspaceRoot);
    return buildEntityFlowGraph({
      semantics,
      hasCell: resolveEntityHasCell(entityName, workspaceRoot, layout, buildSchemaSourcePorts())
    });
  }

  /** Per-edge details: semantics + flags + engine provenance + members (with declaration lines, clickable to jump back). */
  private renderEdgeDetails(edges: FlowEdge[]): string {
    const t = strings(resolvePanelLocale()).entityFlow;
    return edges
      .map(edge => {
        const flags = edge.flags.length > 0
          ? `<div class="flags">${edge.flags
            .map(flag => `<span class="flag-chip">${this.escapeHtml(flag)}</span>`)
            .join('')}</div>`
          : '';
        const citations = edge.citations
          .map(
            citation =>
              `<li><code>${this.escapeHtml(citation.file)}:${citation.line}</code> — ${this.escapeHtml(citation.note)}</li>`
          )
          .join('');
        const members = edge.members
          .map(member => {
            const detail = member.kind === 'method'
              ? member.exposed
                ? 'Exposed'
                : t.notExposed
              : `${member.flags}${member.persistent ? ' · Persistent' : ''}`;
            return `<tr class="member" data-file="${this.escapeHtml(member.filePath)}" data-line="${member.line}">
              <td><code>${this.escapeHtml(member.name)}</code></td>
              <td>${this.escapeHtml(detail)}</td>
              <td>${this.escapeHtml(member.source)}</td>
              <td><code>${this.escapeHtml(member.filePath)}:${member.line}</code></td>
            </tr>`;
          })
          .join('');

        return `<section class="edge">
          <h3>${this.escapeHtml(actorLabel(edge.from, t))} → ${this.escapeHtml(actorLabel(edge.to, t))}</h3>
          <p class="semantic">${this.escapeHtml(edge.semantic)}</p>
          ${flags}
          <p class="citation-title">${t.engineCitation}</p>
          <ul>${citations}</ul>
          <table>
            <thead><tr><th>${t.colMember}</th><th>${t.colDescription}</th><th>${t.colSource}</th><th>${t.colLocation}</th></tr></thead>
            <tbody>${members}</tbody>
          </table>
        </section>`;
      })
      .join('\n');
  }

  private renderBlocked(graph: EntityFlowGraph): string {
    const t = strings(resolvePanelLocale()).entityFlow;
    if (graph.blocked.length === 0) {
      return '';
    }
    const items = graph.blocked
      .map(
        entry =>
          `<li><code>${this.escapeHtml(entry.method)}</code>（${this.escapeHtml(entry.section)}）— ${this.escapeHtml(entry.reason)}（<code>${this.escapeHtml(entry.citation.file)}:${entry.citation.line}</code>）</li>`
      )
      .join('');
    return `<section class="edge edge--blocked"><h3>${t.blockedHeading}</h3><ul>${items}</ul></section>`;
  }

  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  private getWebviewContent(graph: EntityFlowGraph): string {
    const t = strings(resolvePanelLocale()).entityFlow;
    const stats = graph.stats;
    // KR-AUD-53: the label face is escaped too (label injection)
    const statCards = [
      [t.statProperties, stats.properties],
      [t.statMethods, stats.methods],
      [t.statExposed, stats.exposedCalls],
      [t.statCallbacks, stats.clientCallbacks],
      [t.statPersistent, stats.persistentProperties],
      [t.statBlocked, stats.blockedCalls]
    ]
      .map(
        ([label, value]) =>
          `<div class="stat-card"><div class="stat-label">${this.escapeHtml(String(label))}</div><div class="stat-value">${this.escapeHtml(String(value))}</div></div>`
      )
      .join('');

    // KR-AUD-50/53: a whole-page nonce CSP + mermaid bundled offline (same source as cspSource);
    // image sources open holes only for the export-side data:/blob:.
    const nonce = randomNonce();
    const cspSource = this.panel?.webview.cspSource ?? 'vscode-webview:';
    const mermaidUri = webviewAssetUri(
      this.panel?.webview,
      this.context.extensionUri,
      'media',
      'mermaid.tiny.js'
    );

    return `<!DOCTYPE html>
<html lang="${htmlLang(resolvePanelLocale())}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <!-- 最小 CSP(KR-AUD-50/53):default-src 'none' 断掉一切外联/外帧/连接,
       脚本只认本次渲染 nonce + 扩展自带 media/mermaid.tiny.js(离线打包)。 -->
  <meta http-equiv="Content-Security-Policy" content="${webviewScriptCsp(nonce, [cspSource], ['data:', 'blob:', cspSource])}">
  <title>${t.title}</title>
  <style>
    ${WEBVIEW_THEME_CSS}
    body {
      margin: 0;
      padding: 20px;
    }
    /* UI-06:blocked 方法红边警示卡,独立于普通边卡视觉权重 */
    .edge.edge--blocked {
      border-color: rgba(241, 76, 76, 0.3);
      background: rgba(241, 76, 76, 0.05);
    }
    .edge.edge--blocked h3 {
      color: var(--kode-err);
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 20px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    .title { font-size: 22px; font-weight: bold; }
    .toolbar { display: flex; gap: 10px; }
    button {
      background-color: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      padding: 6px 14px;
      cursor: pointer;
      border-radius: 2px;
    }
    button:hover { background-color: var(--vscode-button-hoverBackground); }
    .stats {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .stat-card {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 4px;
      padding: 12px;
    }
    .stat-label { font-size: 12px; color: var(--vscode-descriptionForeground); }
    .stat-value { font-size: 22px; font-weight: bold; }
    #graph-container {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 4px;
      padding: 16px;
      margin-bottom: 20px;
    }
    .edge {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 4px;
      padding: 12px 16px;
      margin-bottom: 14px;
    }
    .edge h3 { margin: 0 0 8px; font-size: 15px; }
    .semantic { margin: 0 0 8px; color: var(--vscode-descriptionForeground); }
    .flags { margin-bottom: 8px; display: flex; gap: 6px; flex-wrap: wrap; }
    .flag-chip {
      background-color: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      border-radius: 3px;
      padding: 1px 8px;
      font-size: 12px;
    }
    .citation-title { font-size: 12px; color: var(--vscode-descriptionForeground); margin: 8px 0 4px; }
    table { border-collapse: collapse; width: 100%; }
    th, td { border: 1px solid var(--vscode-panel-border); padding: 4px 10px; text-align: left; font-size: 13px; }
    tr.member { cursor: pointer; }
    tr.member:hover { background-color: var(--vscode-list-hoverBackground); }
  </style>
  <script src="${mermaidUri}"></script>
</head>
<body>
  <div class="header">
    <div class="title">KBEngine 实体架构流程 · ${this.escapeHtml(graph.entityName)}</div>
    <div class="toolbar">
      <button id="refresh-flow-btn">${t.refresh}</button>
      <button id="export-markdown-btn">${t.exportMarkdown}</button>
      <button id="export-svg-btn">${t.exportSvg}</button>
      <button id="export-png-btn">${t.exportPng}</button>
    </div>
  </div>

  <div class="stats">${statCards}</div>

  <div id="graph-container">
    <div class="mermaid">
${renderEntityFlowMermaid(graph)}
    </div>
  </div>

  ${this.renderEdgeDetails(graph.edges)}
  ${this.renderBlocked(graph)}

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    // KR-AUD-53:securityLevel=strict(标签经 DOMPurify 清洗)
    mermaid.initialize({
      startOnLoad: true,
      theme: 'dark',
      securityLevel: 'strict',
      flowchart: { useMaxWidth: true, htmlLabels: true, curve: 'basis' }
    });

    function refreshFlow() {
      vscode.postMessage({ command: 'refresh' });
    }
    function exportFlow(format) {
      vscode.postMessage({ command: 'export', format: format });
    }

    // 工具栏:nonce CSP 下内联事件处理器不执行,一律脚本绑定
    document.getElementById('refresh-flow-btn')?.addEventListener('click', refreshFlow);
    document.getElementById('export-markdown-btn')?.addEventListener('click', () => exportFlow('markdown'));
    document.getElementById('export-svg-btn')?.addEventListener('click', () => exportFlow('svg'));
    document.getElementById('export-png-btn')?.addEventListener('click', () => exportFlow('png'));

    Array.from(document.querySelectorAll('tr.member')).forEach(row => {
      row.addEventListener('click', () => {
        vscode.postMessage({
          command: 'openMember',
          filePath: row.getAttribute('data-file'),
          line: Number(row.getAttribute('data-line'))
        });
      });
    });

    async function buildExportData(format) {
      const svg = document.querySelector('#graph-container svg');
      if (!svg) {
        vscode.postMessage({ command: 'exportData', format: format, data: null });
        return;
      }

      if (format === 'svg') {
        const serialized = new XMLSerializer().serializeToString(svg);
        vscode.postMessage({ command: 'exportData', format: format, data: serialized });
        return;
      }

      const svgRect = svg.getBoundingClientRect();
      const width = Math.ceil(svgRect.width || Number(svg.getAttribute('width')) || 1200);
      const height = Math.ceil(svgRect.height || Number(svg.getAttribute('height')) || 800);
      const serialized = new XMLSerializer().serializeToString(svg);
      const svgBlob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
      const blobUrl = URL.createObjectURL(svgBlob);
      const image = new Image();

      image.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;

        const context = canvas.getContext('2d');
        if (!context) {
          vscode.postMessage({ command: 'exportData', format: format, data: null });
          URL.revokeObjectURL(blobUrl);
          return;
        }

        context.fillStyle = getComputedStyle(document.body).backgroundColor || '#1e1e1e';
        context.fillRect(0, 0, width, height);
        context.drawImage(image, 0, 0, width, height);

        const dataUrl = canvas.toDataURL('image/png');
        const base64 = dataUrl.replace(/^data:image\\/png;base64,/, '');
        vscode.postMessage({ command: 'exportData', format: format, data: base64 });
        URL.revokeObjectURL(blobUrl);
      };

      image.onerror = () => {
        vscode.postMessage({ command: 'exportData', format: format, data: null });
        URL.revokeObjectURL(blobUrl);
      };

      image.src = blobUrl;
    }

    window.addEventListener('message', event => {
      const message = event.data;
      if (message.command === 'beginExport') {
        buildExportData(message.format);
      }
    });
  </script>
</body>
</html>`;
  }

  private async openMember(filePath: string, line: number): Promise<void> {
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      const position = new vscode.Position(Math.max(line - 1, 0), 0);
      await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position) });
    } catch (error) {
      vscode.window.showWarningMessage(`打开声明失败: ${filePath}:${line} (${error})`);
    }
  }

  private async exportGraph(format: FlowExportFormat): Promise<void> {
    if (!this.currentGraph) {
      vscode.window.showWarningMessage('没有可导出的流程图');
      return;
    }

    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(`${this.currentGraph.entityName}-flow.${format}`),
      filters:
        format === 'markdown'
          ? { Markdown: ['md'] }
          : format === 'svg'
            ? { 'SVG Image': ['svg'] }
            : { 'PNG Image': ['png'] }
    });
    if (!uri) {
      return;
    }

    if (format === 'markdown') {
      // All Markdown content comes from the graph layer's data, never through the webview DOM, written straight to disk
      await this.writeExport(uri, format, Buffer.from(renderEntityFlowMarkdown(this.currentGraph), 'utf8'));
      return;
    }

    this.pendingExport = { format, uri };
    await this.panel?.webview.postMessage({ command: 'beginExport', format });
  }

  private async saveExportedGraph(format: FlowExportFormat, data: string | null): Promise<void> {
    if (!this.pendingExport) {
      return;
    }

    const pending = this.pendingExport;
    this.pendingExport = null;

    if (!data || pending.format !== format) {
      vscode.window.showErrorMessage(`导出 ${format.toUpperCase()} 失败`);
      return;
    }

    const content = format === 'svg'
      ? Buffer.from(data, 'utf8')
      : Buffer.from(data, 'base64');
    await this.writeExport(pending.uri, format, content);
  }

  private async writeExport(uri: vscode.Uri, format: FlowExportFormat, content: Buffer): Promise<void> {
    try {
      await vscode.workspace.fs.writeFile(uri, content);
      vscode.window.showInformationMessage(`架构流程图已导出到 ${uri.fsPath}`);
    } catch (error) {
      vscode.window.showErrorMessage(`写入导出文件失败: ${error}`);
    }
  }

  dispose(): void {
    if (this.panel) {
      this.panel.dispose();
      this.panel = null;
    }
  }
}
