// The process-ownership vscode face (PROC-TAG-001 chartered 2026-11-13; PROC-BREADCRUMB-001's
// face revision 2026-11-18): the verdict chain and cross-link derivation live in the pure core src/backend/processOwnershipLens;
// this file keeps the openCell/openBase switch commands (the breadcrumb child detail's switch backend)
// and hosts the python breadcrumb synthetic-root provider. The file-top process CodeLens rendering face was removed
// by user order (the breadcrumb is permanently visible; a header mirror is duplicate display; the kbengine.codeLens.
// processOwnership setting was deleted together with its declaration, no dead switch left).
import * as vscode from 'vscode';
import * as fs from 'fs';
import {
  buildPythonProcessBreadcrumb,
  switchTargetProcess,
  type ProcessBreadcrumbSpec,
  type ProcessName
} from '../backend/processOwnershipLens';

/**
 * The python breadcrumb synthetic root (the second cut): a node returns only when the scripts/<role>/ directory layout
 * hits (unresolvable = null, zero interference with Pylance); the node's range = the whole document, so when Outline
 * merges multiple providers' results it naturally sorts first by range. It coexists with Pylance symbols (VS Code merges
 * every DocumentSymbolProvider's output). The current process (directory verdict) carries ▸ and ranks first;
 * children = the cross-link peer segment (Event, detail = the peer path + shortcut hint; no anchor in this file, so
 * selectionRange lands at the file head).
 */
export class ProcessBreadcrumbPythonSymbolProvider implements vscode.DocumentSymbolProvider {
  private readonly fileExists: (path: string) => boolean;

  constructor(deps: { fileExists?: (path: string) => boolean } = {}) {
    this.fileExists = deps.fileExists ?? ((path: string) => fs.existsSync(path));
  }

  provideDocumentSymbols(
    document: vscode.TextDocument,
    _token?: vscode.CancellationToken
  ): vscode.DocumentSymbol[] | null {
    const spec = buildPythonProcessBreadcrumb(document.fileName, this.fileExists);
    if (!spec) {
      return null;
    }
    const fileHead = new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 0));
    // The whole-document range goes through positionAt (the real API and the test stand-in share one face; the lineCount stand-in is absent)
    const fullDocument = new vscode.Range(
      new vscode.Position(0, 0),
      document.positionAt(document.getText().length)
    );
    const root = new vscode.DocumentSymbol(
      spec.name,
      `当前进程:${spec.processes[0]}(scripts/<role> 目录判定);其余=同名对端文件,行首「跳 base/cell →」/右上角箭头按钮或 ctrl+alt+shift+b/c 切换。`,
      vscode.SymbolKind.Namespace,
      fullDocument,
      fileHead
    );
    root.children = spec.children.map(child => new vscode.DocumentSymbol(
      child.process,
      `对端同名文件:${child.siblingPath ?? ''};行首「跳 base/cell →」/右上角箭头按钮或 ctrl+alt+shift+b/c 切换`,
      vscode.SymbolKind.Event,
      fullDocument,
      fileHead
    ));
    return [root];
  }
}

/**
 * The breadcrumb peer jump button (PROC-BREADCRUMB-002, the 2026-11-25 user report "clicking cannot jump to the
 * corresponding same-named file"): DocumentSymbol has no command face (the cross-file jump API is missing), so a
 * CodeLens button on the file's first line executes the registered openCell/openBase command. The button appears only
 * when the current file's ownership resolves and the peer exists (unresolvable/no peer = zero buttons, no guessing).
 * It shares a line with the hot-reload status mirror: the button ranks after the hot-reload mirror (VS Code lays
 * in-line lenses out flat).
 */
export class ProcessOwnershipSwitchCodeLensProvider implements vscode.CodeLensProvider {
  private readonly fileExists: (path: string) => boolean;

  constructor(deps: { fileExists?: (path: string) => boolean } = {}) {
    this.fileExists = deps.fileExists ?? ((path: string) => fs.existsSync(path));
  }

  provideCodeLenses(
    document: vscode.TextDocument,
    _token?: vscode.CancellationToken
  ): vscode.CodeLens[] {
    const spec = buildPythonProcessBreadcrumb(document.fileName, this.fileExists);
    if (!spec) {
      return [];
    }
    const lineZero = new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 0));
    return spec.children
      .filter(child => child.siblingPath)
      .map(child => new vscode.CodeLens(lineZero, {
        title: `跳 ${child.process === 'baseapp' ? 'base' : child.process === 'cellapp' ? 'cell' : child.process} →`,
        command: child.process === 'baseapp'
          ? KBENGINE_PROCESS_OWNERSHIP_OPEN_BASE_COMMAND
          : child.process === 'cellapp'
            ? KBENGINE_PROCESS_OWNERSHIP_OPEN_CELL_COMMAND
            : '',
        tooltip: `打开对端同名文件:${child.siblingPath ?? ''}`
      }));
  }
}

/** The shortcut switch commands (the FILE-TIME-001 batch, the 2026-11-17 user request "ideally bind a shortcut,
 * so from cell one can quickly switch to base"): base<->cell same-named files jump both ways;
 * client/bots have no key, the breadcrumb child's detail carries the peer path. Directory verdicts and cross-links reuse
 * the pure core's buildProcessOwnershipSpec (the same chain as the verdicts; never a second set);
 * a missing target prompts honestly, never silently. */
export const KBENGINE_PROCESS_OWNERSHIP_OPEN_CELL_COMMAND = 'kbengine.processOwnership.openCell';
export const KBENGINE_PROCESS_OWNERSHIP_OPEN_BASE_COMMAND = 'kbengine.processOwnership.openBase';

export function registerProcessOwnershipSwitchCommands(context: vscode.ExtensionContext): void {
  // SWITCH-DEGRADE-001 (the user report "the first press works, fails after a few switches"): the old implementation
  // queried activeTextEditor live on every press, while showTextDocument is async — during rapid presses it still read
  // the pre-switch old editor, so the direction verdict drifted and failed after a few alternating presses. The three parts:
  // (1) in-flight exclusivity + rapid presses honor only the latest one (a new press during flight is only recorded; the jump continues at the chain's tail);
  // (2) the continued jump takes "the just-opened file" as its source, never asking the editor (a pure state alternation, timing-proof);
  // (3) parking-side bookkeeping (source/target): if the next press after settling finds the editor still on the previous round's
  //    source file (= a stale value), the parked side is the source; if the editor points elsewhere (the user manually jumped away)
  //    then the editor rules honestly, and the state machine never overrides real navigation.
  let switchInFlight = false;
  let latestQueued: 'cellapp' | 'baseapp' | null = null;
  let lastSwitchSource: string | null = null;
  let lastSwitchTarget: string | null = null;

  // (4) a real editor change immediately voids the old parking ledger (SWITCH-DEGRADE-001's sixth-round recheck BLOCKER):
  // after switching, if the user manually returns to the source file in the editor and we still treat the old ledger as a "stale editor" fallback,
  // the next press misreads the source as the target and reports "same-named file not found" without jumping. The ledger is kept only when the
  // landing equals the previous round's target (a self-induced showTextDocument, or the user simply stayed on the target);
  // every other navigation voids it -> the current editor rules. Skipped when the host stub lacks the event (the reveal.ts convention).
  if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
    const subscription = vscode.window.onDidChangeActiveTextEditor(editor => {
      const file = editor?.document?.fileName;
      if (file === undefined || file !== lastSwitchTarget) {
        lastSwitchSource = null;
        lastSwitchTarget = null;
      }
    });
    context.subscriptions.push(subscription);
  }

  const runSwitch = async (
    process: 'cellapp' | 'baseapp',
    sourceFile?: string
  ): Promise<void> => {
    const editorFile = vscode.window.activeTextEditor?.document.fileName;
    const source =
      sourceFile ??
      (editorFile !== undefined && lastSwitchTarget !== null && editorFile === lastSwitchSource
        ? lastSwitchTarget
        : editorFile);
    if (!source) {
      return;
    }
    const spec = buildPythonProcessBreadcrumb(source, candidate => fs.existsSync(candidate));
    if (!spec) {
      void vscode.window.showInformationMessage(
        '当前文件判不出进程归属(需 scripts/<role> 目录),无法切换'
      );
      return;
    }
    // (5) a same-side key flips to the other side (the 2026-11-27 user order "already on that side, pressing the same-side key again should switch over"):
    // when the key's side = the current side, the base/cell pair flips (toggle); client/bots' current side
    // and cross-side presses keep the original request. A missing peer still prompts honestly for the flipped side.
    const wanted = switchTargetProcess(spec.processes[0], process);
    const target = spec.children.find(child => child.process === wanted);
    if (!target || !target.siblingPath) {
      void vscode.window.showInformationMessage(`未找到同名 ${wanted} 对应文件`);
      return;
    }
    const openedPath = target.siblingPath;
    await vscode.window.showTextDocument(vscode.Uri.file(openedPath), { preview: false });
    // Parking-side bookkeeping: source = the file the previous hop opened on an explicit continued-jump chain, = the resolved source on a first hop
    // (including the parked side after a stale fallback); both keys share one ledger (the direction state shared across commands).
    lastSwitchSource = source;
    lastSwitchTarget = openedPath;
    if (latestQueued) {
      const next = latestQueued;
      latestQueued = null;
      await runSwitch(next, openedPath);
    }
  };

  const openSibling =
    (process: 'cellapp' | 'baseapp') =>
    async (): Promise<void> => {
      if (switchInFlight) {
        // Rapid presses/races: honor only the latest; the current chain finishes, then the jump continues
        latestQueued = process;
        return;
      }
      switchInFlight = true;
      try {
        await runSwitch(process);
      } finally {
        switchInFlight = false;
        latestQueued = null;
      }
    };
  context.subscriptions.push(
    vscode.commands.registerCommand(KBENGINE_PROCESS_OWNERSHIP_OPEN_CELL_COMMAND, openSibling('cellapp')),
    vscode.commands.registerCommand(KBENGINE_PROCESS_OWNERSHIP_OPEN_BASE_COMMAND, openSibling('baseapp'))
  );
}

/**
 * The title-bar peer jump button's context keys (PROC-BREADCRUMB-002's title-bar carrier; the 2026-11-25 user ruling
 * carrier = an editor title-bar button; it coexists with the line-start jump mirror, keep/cut decided after a real
 * walkthrough): on an active-editor change, the pure core judges "the peer same-named file exists and the direction is
 * jumpable", setting the two context keys canOpenCell/canOpenBase (consumed by package.json's editor/title menu
 * when, group=navigation for icons). Unresolvable ownership/no peer = both keys false; the button stays dark, no
 * guessing. The event face uses a typeof guard (the test host stub lacks
 * onDidChangeActiveTextEditor, the same convention as reveal.ts).
 */
export const KBENGINE_PROCESS_OWNERSHIP_CONTEXT_CAN_OPEN_CELL = 'kbengine.processOwnership.canOpenCell';
export const KBENGINE_PROCESS_OWNERSHIP_CONTEXT_CAN_OPEN_BASE = 'kbengine.processOwnership.canOpenBase';

/** The two keys' pure decision (tested directly; spec unresolvable = null -> both false) */
export function titleContextKeys(
  spec: ProcessBreadcrumbSpec | null
): { canOpenCell: boolean; canOpenBase: boolean } {
  const canOpen = (process: ProcessName): boolean =>
    spec?.children.some(child => child.process === process && child.siblingPath !== null) ?? false;
  return { canOpenCell: canOpen('cellapp'), canOpenBase: canOpen('baseapp') };
}

export class ProcessOwnershipTitleContext {
  private readonly fileExists: (path: string) => boolean;
  private readonly setContext: (key: string, value: boolean) => void;
  private readonly unsubscribe: () => void;

  constructor(deps: {
    fileExists?: (path: string) => boolean;
    setContext?: (key: string, value: boolean) => void;
  } = {}) {
    this.fileExists = deps.fileExists ?? ((path: string) => fs.existsSync(path));
    this.setContext =
      deps.setContext ??
      ((key, value) => {
        void vscode.commands.executeCommand('setContext', key, value);
      });
    if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
      const subscription = vscode.window.onDidChangeActiveTextEditor(() => this.update());
      this.unsubscribe = () => subscription.dispose();
    } else {
      this.unsubscribe = () => {};
    }
  }

  /** Recomputes and sets both keys (the active-editor change and the registration's first probe share one path) */
  update(): void {
    const editor = vscode.window.activeTextEditor;
    const spec = editor
      ? buildPythonProcessBreadcrumb(editor.document.fileName, this.fileExists)
      : null;
    const keys = titleContextKeys(spec);
    this.setContext(KBENGINE_PROCESS_OWNERSHIP_CONTEXT_CAN_OPEN_CELL, keys.canOpenCell);
    this.setContext(KBENGINE_PROCESS_OWNERSHIP_CONTEXT_CAN_OPEN_BASE, keys.canOpenBase);
  }

  dispose(): void {
    this.unsubscribe();
  }
}

/** The title-bar carrier assembly (registered in the same batch as the switch commands; subscriptions handed to context together) */
export function registerProcessOwnershipTitleContext(context: vscode.ExtensionContext): void {
  const titleContext = new ProcessOwnershipTitleContext();
  titleContext.update();
  context.subscriptions.push(titleContext);
}
