/**
 * KBEngine entity dependency WebView
 * Visualizes the entity dependency graph with Mermaid.js
 *
 * IDE-RUST-007: graph topology derivation goes through the Rust core (`$/kode/dependency/graph`,
 * starting from entities.xml registered entities -> entity def -> inheritance/interfaces/components/property
 * types -> types.xml object classes -> python implementation; every edge is reverse-indexable). If Rust is
 * unavailable, fall back to the TS EntityDependencyAnalyzer (degraded entity->entity graph, "TS fallback" badge).
 * Both source graphs are normalized into a RenderGraph before rendering: the TS fallback output is byte-identical
 * to pre-migration; the Rust source picks emoji/classDef by node kind and arrows by edge kind, with three critical paths and node-click jumps.
 *
 * C-20: one panel, two modes "dependency (entity deps) | callgraph (Python method-level
 * call graph)". Callgraph mode uses `$/kode/python/callgraph` (Rust ruff AST),
 * collecting the raw text of all workspace root *.py and passing it straight through; normalized into
 * CallGraphGraph before rendering (8 edge kinds get arrows/styles, unresolved callees get stub
 * nodes, never dropping call sites). Rust unavailable = panel badge "Rust unavailable" +
 * empty-graph note (no TS fallback, nothing invented).
 */

import * as vscode from 'vscode';
import { EntityDependencyAnalyzer } from './entityDependency';
import { buildDependencyGraphInRust } from './backend/dependencyGraphRust';
import { buildPythonCallGraphInRust } from './backend/pythonCallGraphRust';
import { randomNonce, webviewAssetUri } from './webviewSecurity';
import {
  renderEntityDependencyWebview,
  type DependencyPanelMode
} from './entityDependencyWebViewHtml';
import type { DependencyGraphSource } from './backend/warmupStages';
import type { PanelWarmupSource } from './backend/backgroundWarmup';

/**
 * Render-layer node kinds (six members; after normalization the TS fallback source yields only entity).
 */
import {
  normalizeDependencyGraph,
  normalizeGraphSource,
  normalizeRustGraph,
  renderLegacyMermaid,
  renderRustMermaid,
  type RenderGraph
} from './entityDependencyGraphView';
import {
  CALLGRAPH_EXCLUDE_GLOB,
  CALLGRAPH_MAX_FILES,
  CALLGRAPH_READ_CONCURRENCY,
  normalizeCallGraph,
  renderCallGraphMermaid,
  type CallGraphGraph,
  type CollectedPythonFiles
} from './entityCallGraphView';
import {
  createEntityRelationsViewModel,
  expandEntityRelations,
  relationFocusCandidates,
  relationsToRenderGraph,
  renderRelationsMermaid,
  resolveRelationsFocusId,
  type RelationsViewModel
} from './backend/entityRelationsBrowser';

export {
  normalizeDependencyGraph,
  normalizeGraphSource,
  normalizeRustGraph,
  renderLegacyMermaid,
  renderRustMermaid,
  type RenderGraph
} from './entityDependencyGraphView';
export {
  CALLGRAPH_EXCLUDE_GLOB,
  CALLGRAPH_MAX_FILES,
  CALLGRAPH_READ_CONCURRENCY,
  normalizeCallGraph,
  renderCallGraphMermaid,
  type CallGraphGraph,
  type CollectedPythonFiles
} from './entityCallGraphView';


/**
 * Entity dependency WebView panel
 */
export class EntityDependencyWebView {
  private panel: vscode.WebviewPanel | null = null;
  private analyzer: EntityDependencyAnalyzer;
  private currentRender: RenderGraph | null = null;
  private currentCallGraph: CallGraphGraph | null = null;
  // RUST-178: lazy-load view state for relations browse mode (host holds the full graph + a visible-subgraph model,
  // expanded layer by layer via expand messages; never consumed when mode!=='relations')
  private relationsGraph: RenderGraph | null = null;
  private relationsModel: RelationsViewModel | null = null;
  private pendingExport: { format: 'png' | 'svg'; uri: vscode.Uri } | null = null;
  private mode: DependencyPanelMode = 'dependency';
  // KODE-PERF-005: refresh generation guard — after concurrent refresh / panel close / mode switch, stale RPC results are not written.
  // Each refresh generation increments refreshGeneration and holds a CancellationTokenSource; when a new generation
  // starts or the panel closes, the old one is cancelled (collection loops terminate early) and its results are discarded by generation at the write site.
  private refreshGeneration = 0;
  private refreshCancellation: vscode.CancellationTokenSource | null = null;

  constructor(
    private context: vscode.ExtensionContext,
    private outputChannel: vscode.OutputChannel,
    // BG-WARM: background prewarm artifact source (panel read-only cache). When not injected (existing tests / assembly),
    // behavior is byte-identical to pre-migration — the compute-on-demand path is preserved as-is.
    private readonly warmup?: PanelWarmupSource
  ) {
    this.analyzer = new EntityDependencyAnalyzer(context);
  }

  /**
   * KODE-PERF-005: write-site guard — latest generation + panel alive + mode not switched; all three must hold to write.
   * A stale generation (superseded by a concurrent refresh / panel closed / mode switched) failing any check is discarded wholesale, never overwriting the new generation.
   */
  private canWriteRefresh(generation: number, expectedMode: DependencyPanelMode): boolean {
    return (
      generation === this.refreshGeneration &&
      this.panel !== null &&
      this.mode === expectedMode
    );
  }

  /** Panel title (three modes). */
  private panelTitle(): string {
    if (this.mode === 'callgraph') {
      return 'KBEngine Python 调用图';
    }
    return this.mode === 'relations' ? 'KBEngine 实体关系浏览器' : 'KBEngine 实体依赖关系';
  }

  /**
   * BG-WARM: in-progress prewarm page (partial-results slot). After the background pipeline finishes, refreshGraph reuses
   * the running artifact to render the real graph; the kbengine-warmup class name anchors tests and styles.
   */
  private getWarmupProgressHtml(): string {
    const snapshot = this.warmup?.snapshot();
    const detail = snapshot
      ? `${snapshot.completedStages}/${snapshot.totalStages}${snapshot.currentLabel ? ` · ${snapshot.currentLabel}` : ''}`
      : '';
    return `<!DOCTYPE html>
<html>
<body class="kbengine-warmup">
  <h1>KBEngine 索引预热中</h1>
  <p>${detail}</p>
  <p>后台索引完成后,本面板将自动展示依赖图。</p>
</body>
</html>`;
  }

  /**
   * BG-WARM: the dependency graph computation inside the prewarm stage (Rust first, TS fallback) — same exit
   * as refreshGraph's on-demand compute (same analyzer instance, same buildDependencyGraphInRust), just moved
   * to the activation background; artifacts are published via the warmup artifact surface for the panel to reuse read-only.
   */
  async buildWarmupGraphSource(): Promise<DependencyGraphSource> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (root) {
      try {
        const rust = await buildDependencyGraphInRust(root);
        if (rust) {
          return { kind: 'rust', graph: rust };
        }
      } catch (rustError) {
        // Same semantics as the on-demand path: Rust-side exceptions count as unavailable and fall back to TS
        this.outputChannel.appendLine(`Rust 依赖图推导失败,回落 TS: ${rustError}`);
      }
    }
    return { kind: 'ts', graph: await this.analyzer.analyze() };
  }

  /**
   * Show the dependency graph (mode:'dependency'|'callgraph'|'relations'; when the panel is already open,
   * only switches mode and refreshes).
   */
  async show(mode: DependencyPanelMode = 'dependency'): Promise<void> {
    const modeChanged = this.mode !== mode;
    this.mode = mode;
    if (this.panel) {
      this.panel.title = this.panelTitle();
      this.panel.reveal();
      if (modeChanged) {
        await this.refreshGraph();
      }
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'kbengine.entityDependency',
      this.panelTitle(),
      vscode.ViewColumn.Two,
      {
        enableScripts: true,
        retainContextWhenHidden: true
      }
    );

    // Handle panel close
    this.panel.onDidDispose(() => {
      // KODE-PERF-005: closing the panel cancels in-flight collection/RPC generations; stale results are discarded at the write site.
      this.refreshCancellation?.cancel();
      this.refreshCancellation?.dispose();
      this.refreshCancellation = null;
      this.panel = null;
    });

    // Handle messages from the WebView
    this.panel.webview.onDidReceiveMessage(
      async (message) => {
        switch (message.command) {
          case 'refresh':
            await this.refreshGraph();
            break;
          case 'openEntity':
            await this.openEntityFile(message.entityName);
            break;
          case 'openNode':
            await this.openNode(message.filePath);
            break;
          case 'export':
            await this.exportGraph(message.format);
            break;
          case 'exportData':
            await this.saveExportedGraph(message.format, message.data);
            break;
          case 'setMode':
            if (
              (message.mode === 'dependency' || message.mode === 'callgraph' || message.mode === 'relations') &&
              this.panel
            ) {
              this.mode = message.mode;
              this.panel.title = this.panelTitle();
              await this.refreshGraph();
            }
            break;
          case 'expand':
            // RUST-178: lazy-load expand — the pure core merges adjacency, then re-renders the subgraph
            this.expandRelations(message.nodeId);
            break;
        }
      },
      null,
      this.context.subscriptions
    );

    // Load graph data initially
    await this.refreshGraph();
  }

  /**
   * Refresh the dependency graph: dispatch by mode.
   * - dependency: Rust core first (entity->def->interfaces/components/types.xml/python full graph);
   *   if unavailable (no gate / call failure / shape mismatch), fall back to the TS analyzer (degraded entity graph).
   * - callgraph: collect the raw text of all workspace root *.py and pass it straight to Rust `$/kode/python/callgraph`;
   *   Rust unavailable -> panel badge "Rust unavailable" + empty-graph note (no TS fallback, nothing invented).
   */
  private async refreshGraph(): Promise<void> {
    if (!this.panel) {
      return;
    }
    // KODE-PERF-005: a new refresh generation starts — cancel the old generation's collection + bump the generation; stale results are
    // discarded at the write site (a stale generation from a concurrent same-mode refresh no longer overwrites the new one; panel close / mode switch share the same guard).
    const previous = this.refreshCancellation;
    const cancellation = new vscode.CancellationTokenSource();
    this.refreshCancellation = cancellation;
    previous?.cancel();
    previous?.dispose();
    const generation = ++this.refreshGeneration;

    try {
      if (this.mode === 'callgraph') {
        await this.refreshCallGraph(generation, cancellation.token);
        return;
      }
      if (this.mode === 'relations') {
        // RUST-178: relations browse mode — same graph collection surface; after focusing an entity, lazily load the subgraph
        await this.refreshRelations(generation, cancellation);
        return;
      }
      const render = await this.acquireDependencyRender(generation, cancellation, 'dependency');

      // In-flight RPC recheck (found in KODE review) + KODE-PERF-005 generation guard: if the panel closes mid-flight
      // (panel=null) or the generation has advanced (concurrent refresh / mode switch), stale results must not render into
      // the current view — this round's stale render is dropped wholesale (the new refresh generation writes the latest data itself).
      if (!this.canWriteRefresh(generation, 'dependency')) {
        return;
      }
      // KODE-PERF-005: a cancelled generation fails canWriteRefresh (already returned); render being
      // empty here leaves only the anomalous "generation not cancelled but derivation came up empty" case; treat it as an empty graph, do not write null.
      if (!render) {
        return;
      }

      this.currentRender = render;

      // Generate the Mermaid graph
      const mermaidGraph = this.generateMermaidGraph(render);

      // Get the Webview content
      this.panel.webview.html = this.getWebviewContent(mermaidGraph, render, null, false);
    } catch (error) {
      // KODE-PERF-005: when a stale generation is superseded/cancelled, its error no longer bubbles up as "refresh dependency graph failed".
      if (generation !== this.refreshGeneration) {
        return;
      }
      this.outputChannel.appendLine(`刷新依赖图失败: ${error}`);
      vscode.window.showErrorMessage(`刷新依赖图失败: ${error}`);
    }
  }

  /**
   * RUST-178: full dependency graph collection surface (shared by dependency/relations modes) — warmup
   * read-only cache (only this first open while the panel is still empty) -> Rust core -> TS fallback; the original
   * refreshGraph collection section is extracted as-is; the write site still belongs to each mode
   * (canWriteRefresh branches on expectedMode; dependency-mode behavior is byte-identical to pre-extraction).
   */
  private async acquireDependencyRender(
    generation: number,
    cancellation: vscode.CancellationTokenSource,
    expectedMode: DependencyPanelMode
  ): Promise<RenderGraph | null> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    let render: RenderGraph | null = null;
    // BG-WARM read-only cache: prewarm artifact done -> normalize and render directly, zero findFiles / zero analyze;
    // running -> show the progress page first and reuse the running task (same Promise, the stage computes once); when done,
    // render; missing/failed/cancelled -> fall back to the existing on-demand path (never treat failure as a result).
    // Invalidation rule: the cache serves only the first open while the panel is still empty — any refresh after a graph has shown (source file
    // changes, manual refresh, switching modes and back) always recomputes; otherwise the activation-time snapshot would permanently override the user's later
    // edits.
    const cached =
      this.currentRender === null
        ? this.warmup?.peekArtifact<DependencyGraphSource>('dependencyGraph')
        : undefined;
    let reuseInFlight: Promise<DependencyGraphSource | undefined> | null = null;
    if (cached && cached.state === 'done' && cached.value) {
      render = normalizeGraphSource(cached.value);
    } else if (cached && cached.state === 'running' && this.warmup) {
      if (this.panel) {
        this.panel.webview.html = this.getWarmupProgressHtml();
      }
      reuseInFlight = this.warmup.artifact<DependencyGraphSource>('dependencyGraph');
    }
    if (!render && reuseInFlight && !cancellation.token.isCancellationRequested) {
      const reused = await reuseInFlight;
      if (this.canWriteRefresh(generation, expectedMode) && reused) {
        render = normalizeGraphSource(reused);
      }
    }
    if (root && !render && !cancellation.token.isCancellationRequested) {
      try {
        const rust = await buildDependencyGraphInRust(root);
        if (rust) {
          render = normalizeRustGraph(rust);
        }
      } catch (rustError) {
        // Rust-side exceptions count as unavailable (same as returning null); fall back to TS
        this.outputChannel.appendLine(`Rust 依赖图推导失败,回落 TS: ${rustError}`);
      }
    }
    if (!render && !cancellation.token.isCancellationRequested) {
      render = normalizeDependencyGraph(await this.analyzer.analyze());
    }
    return render;
  }

  /**
   * RUST-178: relations browse mode refresh — same graph collection surface as dependency mode (warmup read-only
   * cache / Rust core / TS fallback); after focusing an entity (active editor .def/.py base name -> candidate QuickPick),
   * the pure core builds the lazy-load view model; the panel renders only the visible subgraph, and clicking an unexpanded
   * node expands it layer by layer via expand messages; canceled candidates or empty graph invent no focus, panel keeps a placeholder empty state.
   */
  private async refreshRelations(
    generation: number,
    cancellation: vscode.CancellationTokenSource
  ): Promise<void> {
    const render = await this.acquireDependencyRender(generation, cancellation, 'relations');
    if (!this.canWriteRefresh(generation, 'relations')) {
      return;
    }
    if (!render || render.nodes.length === 0) {
      // Empty graph / empty derivation: show the placeholder empty state (same shape as dependency mode's empty-graph note), never a silent blank
      if (this.panel) {
        this.panel.webview.html = this.getWebviewContent('', null, null, false);
      }
      return;
    }
    const focusId = await this.resolveRelationsFocus(render);
    // While awaiting the QuickPick, the panel may close / switch modes / advance generations — stale generations are always discarded
    if (!this.canWriteRefresh(generation, 'relations')) {
      return;
    }
    if (!focusId) {
      if (this.panel) {
        this.panel.webview.html = this.getWebviewContent('', null, null, false);
      }
      return;
    }
    const result = createEntityRelationsViewModel(render, focusId);
    if (!result.ok) {
      // Focus resolution failed (e.g. the graph advanced after a candidate was picked) — invent nothing
      return;
    }
    this.relationsGraph = render;
    this.relationsModel = result.model;
    if (this.panel) {
      this.panel.webview.html = this.getWebviewContent(
        renderRelationsMermaid(result.model, render),
        relationsToRenderGraph(result.model, render),
        null,
        false
      );
    }
  }

  /**
   * RUST-178: focus resolution — try the active editor .def/.py base name first (project convention: the entity
   * script shares the entity's name); if unresolved, show a candidate QuickPick (entities first); cancel returns
   * null (the panel keeps its empty state, no guessing).
   */
  private async resolveRelationsFocus(render: RenderGraph): Promise<string | null> {
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    if (activeUri) {
      const base = activeUri.fsPath.split(/[\\/]/).pop() ?? '';
      const stem = base.replace(/\.(def|py)$/i, '');
      const resolved = resolveRelationsFocusId(render, stem);
      if (resolved) {
        return resolved;
      }
    }
    const candidates = relationFocusCandidates(render);
    if (candidates.length === 0) {
      return null;
    }
    const picked = await vscode.window.showQuickPick(candidates, {
      title: 'KBEngine 实体关系浏览器',
      placeHolder: '选择聚焦节点(实体优先;也可选组件/接口/类型/python)'
    });
    return picked ? resolveRelationsFocusId(render, picked) : null;
  }

  /**
   * RUST-178: lazy expand — the pure core merges the target node's full-graph adjacency (both directions) into the
   * visible set, then re-renders the subgraph; idempotent replays (repeat clicks / already expanded / unknown nodes) add nothing and skip the re-render.
   */
  private expandRelations(nodeId: string): void {
    if (!this.panel || !this.relationsGraph || !this.relationsModel) {
      return;
    }
    if (this.mode !== 'relations') {
      return;
    }
    const expansion = expandEntityRelations(this.relationsModel, this.relationsGraph, nodeId);
    if (!expansion.expanded) {
      return;
    }
    this.relationsModel = expansion.model;
    this.panel.webview.html = this.getWebviewContent(
      renderRelationsMermaid(expansion.model, this.relationsGraph),
      relationsToRenderGraph(expansion.model, this.relationsGraph),
      null,
      false
    );
  }

  /**
   * KODE-PERF-004: collect all workspace root *.py files.
   * - Multi-root: walk every workspaceFolders entry (old code took only roots[0]) and dedupe by fsPath;
   * - Over 10,000 files, explicit policy: discover all -> sort by path -> take the first limit -> truncated
   *   flag (the panel shows a "truncated" warning bar and reports the true discovered total, never silently pretending complete);
   * - Host never blocked: bounded concurrent async reads (old code blocked file by file via sync readWorkspaceTextFile).
   */
  private async collectPythonFiles(
    token?: vscode.CancellationToken
  ): Promise<CollectedPythonFiles> {
    const merged = new Map<string, vscode.Uri>();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      // KODE-PERF-005: a cancelled generation starts no new root collection (stale results are discarded at the write site).
      if (token?.isCancellationRequested) {
        break;
      }
      const uris = await vscode.workspace.findFiles(
        new vscode.RelativePattern(folder.uri, '**/*.py'),
        CALLGRAPH_EXCLUDE_GLOB,
        undefined,
        token
      );
      for (const uri of uris) {
        merged.set(uri.fsPath, uri);
      }
    }
    // Deterministic order: truncation keeps a stable prefix and never drifts with findFiles ordering jitter.
    const all = [...merged.values()].sort((a, b) => a.fsPath.localeCompare(b.fsPath));
    const totalDiscovered = all.length;
    const selected =
      totalDiscovered > CALLGRAPH_MAX_FILES ? all.slice(0, CALLGRAPH_MAX_FILES) : all;
    return {
      files: await this.readPythonFilesAsync(selected, token),
      truncated: totalDiscovered > CALLGRAPH_MAX_FILES,
      totalDiscovered
    };
  }

  /** Bounded concurrent async reads (8 at a time by default); a single-file read failure falls back to an empty string (matching the old sync semantics). */
  private async readPythonFilesAsync(
    uris: vscode.Uri[],
    token?: vscode.CancellationToken
  ): Promise<Array<{ path: string; text: string }>> {
    const files: Array<{ path: string; text: string }> = [];
    let nextIndex = 0;
    const workers = Array.from(
      { length: Math.min(CALLGRAPH_READ_CONCURRENCY, uris.length) },
      async () => {
        while (nextIndex < uris.length) {
          // KODE-PERF-005: a cancelled generation stops pulling new files (stop early at the read site; do not burn IO for nothing).
          if (token?.isCancellationRequested) {
            break;
          }
          const index = nextIndex;
          nextIndex += 1;
          const uri = uris[index];
          let text = '';
          try {
            const bytes = await vscode.workspace.fs.readFile(uri);
            text = Buffer.from(bytes).toString('utf8');
          } catch {
            // Read failure (file gone / IO error): fall back to an empty string, matching the old readWorkspaceTextFile,
            // preserving the "selected file count = Rust input count" rule; never silently drop files.
          }
          files.push({ path: uri.fsPath, text });
        }
      }
    );
    await Promise.all(workers);
    return files;
  }

  /** callgraph mode refresh: collect all root *.py -> Rust RPC -> normalize -> render. */
  private async refreshCallGraph(
    generation: number,
    token: vscode.CancellationToken
  ): Promise<void> {
    if (!this.panel) {
      return;
    }
    let callGraph: CallGraphGraph | null = null;
    let rustUnavailable = false;
    try {
      // KODE-PERF-004: multi-root collection (old code used the single root[0]); process_topology.xml
      // is a project-level manifest, still taken from the main root (roots[0]); with no roots, an empty manifest.
      const collected = await this.collectPythonFiles(token);
      // KODE-PERF-005: if an in-flight collection is cancelled (panel close / mode switch / concurrent refresh) -> no more RPC,
      // no manifest read; the stale generation is dropped wholesale.
      if (token.isCancellationRequested) {
        return;
      }
      const primaryRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const manifestText = primaryRoot
        ? await this.readProcessTopologyText(primaryRoot)
        : null;
      const rust = await buildPythonCallGraphInRust({
        files: collected.files,
        ...(manifestText !== null ? { manifestXmlText: manifestText } : {})
      });
      if (rust) {
        const normalized = normalizeCallGraph(rust);
        // KODE-PERF-004: truncation info is merged into the rendered graph (the panel shows a warning bar, never silently pretending complete).
        callGraph = collected.truncated
          ? {
            ...normalized,
            stats: {
              ...normalized.stats,
              truncated: true,
              totalDiscovered: collected.totalDiscovered
            }
          }
          : normalized;
      } else {
        rustUnavailable = true;
      }
    } catch (rustError) {
      // KODE-PERF-005: a stale generation's (superseded/cancelled) error does not bubble up as "Rust callgraph failed".
      if (token.isCancellationRequested || generation !== this.refreshGeneration) {
        return;
      }
      rustUnavailable = true;
      this.outputChannel.appendLine(`Rust 调用图失败: ${rustError}`);
    }

    // KODE-PERF-005 generation guard (in-flight supersede recheck): if the panel closes while collect/RPC is in flight,
    // writes with (panel=null) would TypeError and bubble; if an in-flight setMode switches back to dependency, or
    // a concurrent same-mode refresh runs, the stale callgraph must not render — this round's stale results are dropped wholesale.
    if (!this.canWriteRefresh(generation, 'callgraph')) {
      return;
    }

    this.currentCallGraph = callGraph;
    const mermaidGraph = callGraph ? renderCallGraphMermaid(callGraph) : '';
    this.panel.webview.html = this.getWebviewContent(
      mermaidGraph,
      null,
      callGraph,
      rustUnavailable
    );
  }

  /** Raw text of `<root>/process_topology.xml` (null when absent -> empty manifest on the RPC side). */
  private async readProcessTopologyText(root: string): Promise<string | null> {
    const uri = vscode.Uri.joinPath(vscode.Uri.file(root), 'process_topology.xml');
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      return Buffer.from(bytes).toString('utf8');
    } catch {
      return null;
    }
  }

  /**
   * Generate the Mermaid graph (dispatch by graph source: Rust core / TS fallback)
   */
  private generateMermaidGraph(graph: RenderGraph): string {
    return graph.source === 'rust' ? renderRustMermaid(graph) : renderLegacyMermaid(graph);
  }


  /**
   * Get the Webview content (two modes: dependency renders a RenderGraph; callgraph renders a
   * CallGraphGraph, with an empty-graph note when Rust is unavailable)
   */
  private getWebviewContent(
    mermaidGraph: string,
    graph: RenderGraph | null,
    callGraph: CallGraphGraph | null,
    rustUnavailable: boolean
  ): string {
    // SRC-012: the HTML template half has moved to entityDependencyWebViewHtml.ts;
    // this side only adds the panel-state inputs (title/mode/mermaidUri/cspSource/nonce) and delegates,
    // producing byte-identical output to pre-migration (thin wrapper; tests call it via a private cast, unchanged).
    return renderEntityDependencyWebview({
      mode: this.mode,
      title: this.panelTitle(),
      mermaidGraph,
      graph,
      callGraph,
      rustUnavailable,
      mermaidUri: webviewAssetUri(
        this.panel?.webview,
        this.context.extensionUri,
        'media',
        'mermaid.tiny.js'
      ),
      cspSource: this.panel?.webview.cspSource ?? 'vscode-webview:',
      nonce: randomNonce()
    });
  }

  /**
   * Open the file matching the clicked graph node
   */
  private async openNode(filePath: string): Promise<void> {
    if (!filePath) {
      return;
    }

    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      await vscode.window.showTextDocument(document);
    } catch (error) {
      vscode.window.showErrorMessage(`打开文件失败: ${error}`);
    }
  }

  /**
   * Open the entity file
   */
  private async openEntityFile(entityName: string): Promise<void> {
    const node = this.analyzer.getEntityNode(entityName);
    if (!node) {
      vscode.window.showWarningMessage(`未找到实体节点: ${entityName}`);
      return;
    }

    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(node.defFile));
      await vscode.window.showTextDocument(document);
    } catch (error) {
      vscode.window.showErrorMessage(`打开实体定义失败: ${error}`);
    }
  }

  /**
   * Export the diagram
   */
  private async exportGraph(format: 'png' | 'svg'): Promise<void> {
    const hasGraph = this.mode === 'callgraph' ? !!this.currentCallGraph : !!this.currentRender;
    if (!hasGraph || !this.panel) {
      vscode.window.showWarningMessage('没有可导出的图表');
      return;
    }

    const filename =
      this.mode === 'callgraph' ? `python-call-graph.${format}` : `entity-dependency.${format}`;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(filename),
      filters: {
        'PNG Image': ['png'],
        'SVG Image': ['svg']
      }
    });

    if (!uri) {
      return;
    }

    this.pendingExport = { format, uri };
    await this.panel.webview.postMessage({
      command: 'beginExport',
      format
    });
  }

  private async saveExportedGraph(format: 'png' | 'svg', data: string | null): Promise<void> {
    if (!this.pendingExport) {
      return;
    }

    const pendingExport = this.pendingExport;
    this.pendingExport = null;

    if (!data || pendingExport.format !== format) {
      vscode.window.showErrorMessage(`导出 ${format.toUpperCase()} 失败`);
      return;
    }

    const content = format === 'svg'
      ? Buffer.from(data, 'utf8')
      : Buffer.from(data, 'base64');

    try {
      await vscode.workspace.fs.writeFile(pendingExport.uri, content);
      vscode.window.showInformationMessage(`依赖图已导出到 ${pendingExport.uri.fsPath}`);
    } catch (error) {
      vscode.window.showErrorMessage(`写入导出文件失败: ${error}`);
    }
  }

  /**
   * Dispose resources
   */
  dispose(): void {
    if (this.panel) {
      this.panel.dispose();
      this.panel = null;
    }
  }
}

