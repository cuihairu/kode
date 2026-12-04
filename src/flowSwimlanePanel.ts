/**
 * KFLOW call-graph swimlane panel (FLOW-015, the vscode panel controller of the G2 swimlane view).
 *
 * Acceptance: Client/Base/Cell and already-involved other processes get swimlanes by role; static roles never
 * impersonate running instances, running instances carry a component ID.
 *
 * Criteria:
 *   - Entry = the active Python editor: a function under the cursor (the def declaration line's syntax anchor)
 *     opens directly, skipping quick pick; cursor outside a function / target not in the graph face (leaf functions
 *     have no calls and never enter the graph) falls back to the function-list quick pick (FLOW-018);
 *   - Data = assembleFlowCallGraph (FLOW-015's data assembly core): bounded collection of all .py under the
 *     workspace scripts directories (deterministic-order truncation, the cap shares its source with KODE-PERF-004's
 *     10000), defs/implementations resolved through entityMappingManager (entity x segment x method);
 *   - Swimlanes are columns by role (one each for involved roles); swimlane heads are labeled "static role (not a
 *     running instance)" — static analysis has no running instances and never impersonates them; running instances
 *     belong to the G3/TRACE swimlane and will carry component IDs then;
 *   - Rendering = flowReviewSample's self-contained HTML (CSP default-src 'none'; the artifact itself has zero
 *     scripts, the panel injects only a nonce jump bridge: clicking a call site/declaration note jumps the editor to
 *     the corresponding line, FLOW-016; the R1/R3 vocabulary red lines are locked by the generation core);
 *   - Selection lookup = clicking a candidate frame node (FLOW-018): the flowNodeInspect pure core looks up
 *     upstream/downstream across the whole workspace; unknown (reason code) and ambiguous (cross-process same-named
 *     entities pending evidence) are viewable;
 *   - Navigation history = in the lookup view "open graph" jumps to the caller/callee scene, the old entry is pushed,
 *     "back to previous view" pops and reopens; panel close clears it;
 *   - Bounded initial build = FLOW-019: the first assembly walks within the FLOW_DEFAULT_DEPTH depth bound,
 *     over-bound frames are labeled "truncation boundary" with a "continue expanding" entry (opens a new scene);
 *     progress is cancellable (the token goes into the assembly core, expansion pauses between stages, cancellation
 *     and failure are reported separately);
 *     the panel injects a toolbar = search/filter (Enter locates)/zoom/reset — toolbar and scripts live only at
 *     the panel layer, the artifact itself stays zero-script;
 *   - The panel only manages the vscode lifecycle and assembly scheduling; data/HTML live entirely in the pure
 *     cores (flowCallGraphData.ts + backend/flowReviewSample.ts + backend/flowNodeInspect.ts).
 */

import * as vscode from 'vscode';
import { resolveFlowCallSites } from './backend/flowCallResolver';
import {
  assembleFlowCallGraph,
  type FlowCallGraphSource
} from './flowCallGraphData';
import { buildFlowNodeInspect } from './backend/flowNodeInspect';
import { buildFlowTextPath } from './backend/flowTextPath';
import type { FlowReviewFrame, FlowReviewSample } from './backend/flowReviewSample';
import { randomNonce } from './webviewSecurity';
import { resolvePanelLocale, strings } from './webviewStrings';
import type { EntityMappingManager } from './entityMapping';

/** Bounded collection cap (shares its source with KODE-PERF-004's callgraph collection; truncation reported honestly in the details) */
const FLOW_FILE_LIMIT = 10_000;

/**
 * FLOW-019 initial depth bound: the first build assembles only a bounded scene subgraph; over-bound truncation is
 * labeled on the frame as "truncation boundary / continue expanding", never laying out the whole large graph at once
 * (the on-demand expansion entry lives on the frame).
 */
const FLOW_DEFAULT_DEPTH = 6;

export interface FlowSwimlaneDeps {
  entityMappingManager: EntityMappingManager;
  /** Test injection: replaces the workspace data source factory (default = makeWorkspaceFlowSource) */
  sourceFactory?: (rootKey: string) => FlowCallGraphSource;
}

/** Entity script file verdict: the path contains a scripts/<face>/ directory (face=base/cell/client/bots/interfaces/machine/logger/dbmgr) */
const isEntityScriptFile = (fsPath: string): boolean =>
  /[/\\]scripts[/\\](base|cell|client|bots|interfaces|machine|logger|dbmgr)[/\\][^/\\]+\.py$/.test(fsPath);

/** Workspace data source: bounded multi-root collection (deterministic-order truncation) + entity attribution/def/implementation resolution (through the manager) */
export function makeWorkspaceFlowSource(
  deps: FlowSwimlaneDeps,
  rootKey: string,
  onTruncated?: (kept: number, total: number) => void
): FlowCallGraphSource {
  const manager = deps.entityMappingManager;
  return {
    rootKey,
    async listScriptFiles() {
      const found = await vscode.workspace.findFiles('**/scripts/**/*.py', undefined, FLOW_FILE_LIMIT);
      const sorted = found
        .map(uri => uri.fsPath)
        .filter(isEntityScriptFile)
        .sort((left, right) => left.localeCompare(right));
      if (sorted.length >= FLOW_FILE_LIMIT && onTruncated) {
        onTruncated(sorted.length, sorted.length);
      }
      return sorted;
    },
    async readFile(filePath) {
      try {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
        return document.getText();
      } catch {
        return null;
      }
    },
    async entityForFile(filePath) {
      const mapping = manager.getMappingForPythonFile(filePath);
      return mapping?.name ?? null;
    },
    async resolveDefMethod(entity, section, methodName) {
      const def = await manager.resolveMethodDefinitionForClass(entity, methodName, section);
      return def
        ? {
            defFile: def.defFile,
            line: def.line,
            declaredArgs: def.declaredArgs ?? [],
            declaredReturnType: def.declaredReturnType ?? null
          }
        : null;
    },
    async resolveImplementation(entity, section, methodName) {
      const def = await manager.resolveMethodDefinitionForClass(entity, methodName, section);
      if (!def) {
        return null;
      }
      const impl = await manager.resolveMethodImplementationByIdentity(def.identity);
      if (!impl) {
        return null;
      }
      // signature matches the resolver's shape: the implementation def line whole-line trimmed (0-based line; missing line = empty signature)
      let signature = '';
      try {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(impl.filePath));
        const lineText = document.lineAt(impl.line).text;
        signature = lineText.trim();
      } catch {
        signature = '';
      }
      return {
        filePath: impl.filePath,
        line: impl.line,
        signature,
        className: entity,
        inheritedFrom: null
      };
    }
  };
}

/**
 * Panel jump script (FLOW-016 call-site/declaration jumps + FLOW-018 node lookup/open graph/back):
 * the review artifact HTML itself has zero scripts; the interaction face activates only as a nonce-inlined
 * script inside the panel. Priority: jump > open graph > back > node lookup (frame nodes).
 */
const FLOW_JUMP_SCRIPT = `
(function() {
  var vscode = acquireVsCodeApi();
  // 键盘操作面(FLOW-020):交互元素可聚焦,Enter/Space 同点击
  var interactive = document.querySelectorAll(
    '[data-flow-jump],[data-flow-open-file],[data-flow-back],[data-flow-view],[data-node]'
  );
  for (var i = 0; i < interactive.length; i++) {
    interactive[i].setAttribute('tabindex', '0');
  }
  document.addEventListener('keydown', function(event) {
    if (event.key !== 'Enter' && event.key !== ' ') { return; }
    var t = event.target;
    if (!t || !t.getAttribute) { return; }
    var hit = t.getAttribute('data-flow-jump') !== null ||
      t.getAttribute('data-flow-open-file') !== null ||
      t.hasAttribute('data-flow-back') ||
      t.getAttribute('data-flow-view') !== null ||
      t.getAttribute('data-node') !== null;
    if (hit) {
      event.preventDefault();
      t.click();
    }
  });
  document.addEventListener('click', function(event) {
    var target = event.target;
    while (target && target !== document.body) {
      if (target.getAttribute && target.getAttribute('data-flow-jump')) {
        vscode.postMessage({
          command: 'flowJump',
          target: target.getAttribute('data-flow-jump')
        });
        return;
      }
      if (target.getAttribute && target.getAttribute('data-flow-open-file')) {
        vscode.postMessage({
          command: 'flowOpen',
          file: target.getAttribute('data-flow-open-file'),
          functionName: target.getAttribute('data-flow-open-fn')
        });
        return;
      }
      if (target.hasAttribute && target.hasAttribute('data-flow-back')) {
        vscode.postMessage({ command: 'flowBack' });
        return;
      }
      if (target.getAttribute && target.getAttribute('data-flow-view')) {
        vscode.postMessage({
          command: 'flowView',
          mode: target.getAttribute('data-flow-view')
        });
        return;
      }
      if (target.getAttribute && target.getAttribute('data-node')) {
        vscode.postMessage({
          command: 'flowInspect',
          nodeId: target.getAttribute('data-node')
        });
        return;
      }
      target = target.parentNode;
    }
  });
})();
`;

/**
 * FLOW-019 toolbar script (panel-injected only, the artifact itself stays zero-script): search/filter line
 * (Enter locates the first match) + zoom (body zoom, clamped 0.5-2) + reset.
 */
const FLOW_TOOLBAR_SCRIPT = `
(function() {
  var body = document.body;
  var level = 1;
  var applyZoom = function() { body.style.zoom = String(level); };
  var search = document.querySelector('.flow-search');
  var rows = function() {
    return Array.prototype.slice.call(document.querySelectorAll('li, tr'));
  };
  var filter = function() {
    var query = search && search.value ? search.value.toLowerCase() : '';
    var visible = [];
    rows().forEach(function(row) {
      var hit = !query || (row.textContent || '').toLowerCase().indexOf(query) >= 0;
      row.style.display = hit ? '' : 'none';
      if (hit) { visible.push(row); }
    });
    return visible;
  };
  if (search) {
    search.addEventListener('input', filter);
    search.addEventListener('keydown', function(event) {
      if (event.key === 'Enter') {
        var visible = filter();
        if (visible.length > 0) { visible[0].scrollIntoView({ block: 'center' }); }
      }
    });
  }
  var bindZoom = function(selector, delta) {
    var button = document.querySelector(selector);
    if (button) {
      button.addEventListener('click', function() {
        level = Math.min(2, Math.max(0.5, level + delta));
        applyZoom();
      });
    }
  };
  bindZoom('.flow-zoom-in', 0.1);
  bindZoom('.flow-zoom-out', -0.1);
  var reset = document.querySelector('.flow-zoom-reset');
  if (reset) {
    reset.addEventListener('click', function() { level = 1; applyZoom(); });
  }
})();
`;

/** Parses a data-flow-jump value (file:0-based line; a file containing colons splits at the last colon) */
const parseJumpTarget = (target: unknown): { file: string; line0: number } | null => {
  if (typeof target !== 'string') {
    return null;
  }
  const lastColon = target.lastIndexOf(':');
  if (lastColon <= 0) {
    return null;
  }
  const line0 = Number.parseInt(target.slice(lastColon + 1), 10);
  if (!Number.isInteger(line0) || line0 < 0) {
    return null;
  }
  return { file: target.slice(0, lastColon), line0 };
};

/** Assembly cancellation (FLOW-019): the sentinel error thrown between the pure core's stages, reported separately from assembly failure */
const isCancelError = (error: unknown): boolean =>
  error instanceof Error && error.message === 'flow assembly cancelled';

/** Active editor function list (parse core; parse failure/no functions = empty) */
export function listEntryFunctions(text: string, filePath: string, rootKey: string): string[] {
  try {
    const result = resolveFlowCallSites({ text, filePath, rootKey });
    const names = new Set<string>();
    for (const node of result.nodes) {
      if (node.kind === 'function' && node.fn) {
        names.add(node.fn.name);
      }
    }
    return [...names].sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

/**
 * Function under the cursor (FLOW-018): the def declaration line's syntax anchor — the nearest `def name(`
 * line at or before the cursor line. The syntax anchor is the fact; the "contains" judgment at the boundaries
 * between leaf functions and class gaps is heuristic, so the host opens directly only when the result also appears
 * in the graph face's function list, otherwise it falls back to quick pick.
 */
export function resolveCursorFunction(text: string, line0: number): string | null {
  const lines = text.split('\n');
  let best: { name: string; line: number } | null = null;
  const defPattern = /^\s*def\s+([A-Za-z_]\w*)\s*\(/;
  for (let i = 0; i <= line0 && i < lines.length; i++) {
    const match = lines[i].match(defPattern);
    if (match) {
      best = { name: match[1], line: i };
    }
  }
  return best?.name ?? null;
}

/** Frame node id -> lookup target (fn segments = `file#functionName`; pending-def declaration nodes are not looked up) */
const inspectTargetOfNodeId = (
  nodeId: string
): { filePath: string; functionName: string } | null => {
  const fnPart = nodeId.split('\u001f')[4];
  if (!fnPart) {
    return null;
  }
  const hash = fnPart.lastIndexOf('#');
  if (hash <= 0) {
    return null;
  }
  const filePath = fnPart.slice(0, hash);
  const functionName = fnPart.slice(hash + 1);
  if (!functionName || filePath.startsWith('pending-def:')) {
    return null;
  }
  return { filePath, functionName };
};

export class FlowSwimlanePanel {
  private panel: vscode.WebviewPanel | null = null;
  /** The currently rendered scene's entry (the baseline of lookup/navigation history; updated only after a successful assembly) */
  private currentEntry: { filePath: string; functionName: string } | null = null;
  private currentRootKey: string | null = null;
  private currentSource: FlowCallGraphSource | null = null;
  /** All frame nodes of the current scene (for candidate frame selection lookup) */
  private frameNodes: FlowReviewFrame[] = [];
  /** The most recent successfully assembled sample (graph/text faces consume the same model; a failed assembly keeps the old value) */
  private lastSample: FlowReviewSample | null = null;
  /** Navigation history: the lookup view's "open graph" pushes, "back to previous view" pops */
  private history: Array<{ filePath: string; functionName: string }> = [];
  /** Current view shape: walk=swimlane walkthrough; inspect=node lookup; text=text path; back returns to walk without touching history */
  private viewMode: 'walk' | 'inspect' | 'text' = 'walk';
  /** The current scene's most recent swimlane HTML (reused when the lookup view returns, no re-assembly) */
  private lastWalkHtml: string | null = null;

  constructor(private readonly deps: FlowSwimlaneDeps) {}

  async show(): Promise<void> {
    const t = strings(resolvePanelLocale()).flowSwimlane;
    const editor = vscode.window.activeTextEditor;
    if (!editor || !editor.document.fileName.endsWith('.py')) {
      void vscode.window.showInformationMessage(t.errorNoFile);
      return;
    }
    const filePath = editor.document.uri.fsPath;
    const rootKey =
      vscode.workspace.getWorkspaceFolder(editor.document.uri)?.uri.fsPath ??
      editor.document.uri.fsPath;
    const functions = listEntryFunctions(editor.document.getText(), filePath, rootKey);
    if (functions.length === 0) {
      void vscode.window.showInformationMessage(t.errorNoFunctions);
      return;
    }
    // FLOW-018: the cursor's function (syntax anchor) and in the graph face -> open directly without quick pick; otherwise fall back to quick pick
    const cursorLine = (editor.selection?.active as { line?: number } | undefined)?.line;
    const cursorFn =
      typeof cursorLine === 'number'
        ? resolveCursorFunction(editor.document.getText(), cursorLine)
        : null;
    const picked =
      cursorFn !== null && functions.includes(cursorFn)
        ? cursorFn
        : functions.length === 1
          ? functions[0]
          : await vscode.window.showQuickPick(functions, { placeHolder: t.pickEntry });
    if (!picked) {
      return;
    }
    try {
      await this.open(rootKey, { filePath, functionName: picked });
    } catch (error) {
      // Assembly failure is reported honestly and can be retried; the old view state is kept (state changes only after a successful assembly)
      await this.reportAssembleFailure(error, () =>
        this.open(rootKey, { filePath, functionName: picked })
      );
    }
  }

  async open(
    rootKey: string,
    entry: { filePath: string; functionName: string }
  ): Promise<void> {
    const t = strings(resolvePanelLocale()).flowSwimlane;
    const title = `${t.title} · ${entry.functionName}`;
    if (this.panel) {
      this.panel.reveal();
      // The title updates after a successful assembly (on failure the view stays, the title never pretends it switched)
    } else {
      this.panel = vscode.window.createWebviewPanel(
        'kbengine.flowSwimlane',
        title,
        vscode.ViewColumn.Two,
        { enableScripts: true, retainContextWhenHidden: true }
      );
      // FLOW-016/018: jump to editor / node lookup / open graph / back to previous view
      this.panel.webview.onDidReceiveMessage(message => {
        const cmd = (message as { command?: string } | null)?.command;
        if (cmd === 'flowJump') {
          const jump = parseJumpTarget((message as { target?: unknown }).target);
          if (jump) {
            void this.revealLocation(jump.file, jump.line0);
          }
          return;
        }
        if (cmd === 'flowInspect') {
          const nodeId = (message as { nodeId?: unknown }).nodeId;
          if (typeof nodeId === 'string') {
            void this.inspectByNodeId(nodeId);
          }
          return;
        }
        if (cmd === 'flowOpen') {
          const file = (message as { file?: unknown }).file;
          const functionName = (message as { functionName?: unknown }).functionName;
          if (typeof file === 'string' && typeof functionName === 'string') {
            void this.navigate(rootKey, { filePath: file, functionName });
          }
          return;
        }
        if (cmd === 'flowBack') {
          void this.goBack();
          return;
        }
        if (cmd === 'flowView') {
          const mode = (message as { mode?: unknown }).mode;
          if (mode === 'text') {
            this.renderTextFace();
          } else if (mode === 'graph') {
            this.renderGraphFace();
          }
        }
      });
      this.panel.onDidDispose(() => {
        this.panel = null;
        this.currentEntry = null;
        this.currentRootKey = null;
        this.currentSource = null;
        this.frameNodes = [];
        this.lastSample = null;
        this.history = [];
        this.viewMode = 'walk';
        this.lastWalkHtml = null;
      });
    }
    const panel = this.panel;
    const source = this.deps.sourceFactory
      ? this.deps.sourceFactory(rootKey)
      : makeWorkspaceFlowSource(this.deps, rootKey);
    // FLOW-019: bounded initial depth; progress cancellable, expansion pauses between assembly stages after cancellation
    const sample: FlowReviewSample = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: t.progress,
        cancellable: true
      },
      (_progress, token) =>
        assembleFlowCallGraph(source, entry, {
          maxDepth: FLOW_DEFAULT_DEPTH,
          cancellationToken: token
        })
    );
    if (!this.panel || this.panel !== panel) {
      return; // Panel closed/superseded during assembly: drop the write
    }
    this.currentEntry = entry;
    this.currentRootKey = rootKey;
    this.currentSource = source;
    this.frameNodes = sample.swimlanes.flatMap(lane => lane.frames);
    this.lastSample = sample;
    this.viewMode = 'walk';
    this.lastWalkHtml = sample.html;
    this.panel.title = title;
    this.renderWebview(sample.html);
  }

  /** Node lookup (FLOW-018): upstream/downstream across the whole workspace; unknown and ambiguous are viewable */
  private async inspectByNodeId(nodeId: string): Promise<void> {
    const target = inspectTargetOfNodeId(nodeId);
    const source = this.currentSource;
    const rootKey = this.currentRootKey;
    if (!target || !source || !rootKey) {
      return; // Non-function frames (declarations/unresolved) are not looked up: honestly left alone
    }
    try {
      const files = new Map<string, string>();
      for (const filePath of await source.listScriptFiles()) {
        const text = await source.readFile(filePath);
        if (text !== null) {
          files.set(filePath, text);
        }
      }
      const entities = new Map<string, string | null>();
      for (const filePath of files.keys()) {
        entities.set(filePath, await source.entityForFile(filePath));
      }
      const inspect = buildFlowNodeInspect({
        rootKey,
        target,
        files,
        entityForFile: filePath => entities.get(filePath) ?? null,
        canGoBack: this.lastWalkHtml !== null
      });
      if (!this.panel) {
        return; // Panel closed during lookup: drop the write
      }
      this.viewMode = 'inspect';
      this.renderWebview(inspect.html);
    } catch (error) {
      void vscode.window.showWarningMessage(
        `反查失败:${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /** "Open graph" navigation: the old entry is pushed (only on successful assembly), the new scene reopens */
  private async navigate(
    rootKey: string,
    entry: { filePath: string; functionName: string }
  ): Promise<void> {
    const previous = this.currentEntry;
    try {
      await this.open(rootKey, entry);
    } catch (error) {
      await this.reportAssembleFailure(error, () => this.open(rootKey, entry));
      return;
    }
    if (previous && this.currentEntry === entry) {
      this.history.push(previous);
    }
  }

  /**
   * Assembly failure/cancellation reported honestly (FLOW-020 error recovery): cancellation = info; failure = an error message
   * with a "retry" action, selecting it reopens the same entry. The existing view and sample state are unaffected
   * (open changes state only after a successful assembly); a retry that fails again reports honestly again without recursively re-prompting.
   */
  private async reportAssembleFailure(
    error: unknown,
    retry: () => Promise<void>
  ): Promise<void> {
    const t = strings(resolvePanelLocale()).flowSwimlane;
    if (isCancelError(error)) {
      void vscode.window.showInformationMessage(t.errorCancelled);
      return;
    }
    const picked = await vscode.window.showErrorMessage(t.errorAssemble, t.retry);
    if (picked !== t.retry) {
      return;
    }
    try {
      await retry();
    } catch (retryError) {
      if (!isCancelError(retryError)) {
        void vscode.window.showErrorMessage(t.errorAssemble);
      }
    }
  }

  /** Text path face (FLOW-020): consumes the same sample as the HTML face; the render-failure path remains */
  private renderTextFace(): void {
    const t = strings(resolvePanelLocale()).flowSwimlane;
    if (!this.panel || !this.lastSample) {
      void vscode.window.showInformationMessage(t.noSample);
      return;
    }
    this.viewMode = 'text';
    this.renderWebview(buildFlowTextPath(this.lastSample).html);
  }

  /** Graph face (swimlane walkthrough): switching back from the text face reuses the cache, no re-assembly */
  private renderGraphFace(): void {
    if (!this.panel || this.lastWalkHtml === null) {
      return; // No swimlane behind (rare): honestly leave it alone
    }
    this.viewMode = 'walk';
    this.renderWebview(this.lastWalkHtml);
  }

  /** "Back to previous view": the lookup/text views return to the swimlane (cache reuse); the swimlane view pops and reopens */
  private async goBack(): Promise<void> {
    if (this.viewMode === 'text') {
      this.renderGraphFace();
      return;
    }
    if (this.viewMode === 'inspect') {
      if (this.lastWalkHtml === null) {
        return; // No swimlane behind (rare): honestly leave it alone
      }
      this.viewMode = 'walk';
      this.renderWebview(this.lastWalkHtml);
      return;
    }
    const previous = this.history.pop();
    const rootKey = this.currentRootKey;
    if (!previous || !rootKey) {
      void vscode.window.showInformationMessage('没有上一视图');
      return;
    }
    try {
      await this.open(rootKey, previous);
    } catch (error) {
      await this.reportAssembleFailure(error, () => this.open(rootKey, previous));
    }
  }

  /** Render (CSP injection + nonce interaction bridge + FLOW-019 toolbar; zero external faces) */
  private renderWebview(html: string): void {
    if (!this.panel) {
      return;
    }
    const t = strings(resolvePanelLocale()).flowSwimlane;
    const nonce = randomNonce();
    const toolbar =
      `<div class="flow-toolbar">` +
      `<input class="flow-search" placeholder="${t.searchPlaceholder}" />` +
      `<button class="flow-view-graph" data-flow-view="graph">${t.viewGraph}</button>` +
      `<button class="flow-view-text" data-flow-view="text">${t.viewText}</button>` +
      `<button class="flow-zoom-in">${t.zoomIn}</button>` +
      `<button class="flow-zoom-out">${t.zoomOut}</button>` +
      `<button class="flow-zoom-reset">${t.zoomReset}</button>` +
      `</div>`;
    this.panel.webview.html = html
      .replace('<body>', `<body>${toolbar}`)
      .replace(
        '<head>',
        `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';"><style>[data-flow-jump],[data-flow-open-file],[data-flow-back]{cursor:pointer;text-decoration:underline dotted;}.flow-toolbar{position:sticky;top:0;display:flex;gap:6px;padding:6px 12px;background:#f6f6f6;border-bottom:1px solid #ddd;z-index:9;}.flow-toolbar input{flex:1;}</style><script nonce="${nonce}">${FLOW_JUMP_SCRIPT}</script><script nonce="${nonce}">${FLOW_TOOLBAR_SCRIPT}</script>`
      );
  }

  /** Jump to editor (file:0-based line; out-of-range clamps to the last line, opened honestly, never fabricated) */
  private async revealLocation(file: string, line0: number): Promise<void> {
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const line = Math.max(0, Math.min(line0, document.lineCount - 1));
      const editor = await vscode.window.showTextDocument(document, { preview: false });
      const position = new vscode.Position(line, 0);
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
      editor.selection = new vscode.Selection(position, position);
    } catch {
      void vscode.window.showWarningMessage(`无法打开 ${file}`);
    }
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = null;
  }
}
