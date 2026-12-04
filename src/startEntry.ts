import * as vscode from 'vscode';
import { l10nText } from './nlsRuntime';
import {
  resolveDiscoveredEntitiesXmlPath,
  resolveDiscoveredEntityDefsRoot,
  resolveDiscoveredTypesXmlPath
} from './workspaceDiscovery';
import * as fs from 'fs';
import * as path from 'path';

// UX-REVIEW-002b/002c sidebar "Start" entry: an observable state of project identification + real executable
// actions per state. Review verdict (2026-11-08): the first open lacked one executable main path,
// the four states identifying/no project/identify failed/ready were indistinguishable, and an empty entity list was easily read as "ready".
// This module does two things only: the state machine (002b, with a staleness guard — after a root switch the old state must not pose as the new root's)
// and the tree view (002c, every entry points at an existing real command; no non-executable buttons added).
// The existing sidebar view and commands are all kept (the review's boundary).

/** The observable state of project identification (002b) */
export type StartEntryStateKind = 'no-workspace' | 'scanning' | 'not-found' | 'failed' | 'ready';

export interface StartEntryState {
  kind: StartEntryStateKind;
  /** The workspace root the state belongs to; null = no workspace open (the staleness guard's comparison key) */
  workspaceRoot: string | null;
  /** failed = the raw error message (diagnostic value kept); not-found = the anchor list not found */
  detail: string;
}

// ---- observable state (002b) ----

let current: StartEntryState = { kind: 'no-workspace', workspaceRoot: null, detail: '' };
const stateEmitter = new vscode.EventEmitter<StartEntryState>();

export const onStartEntryStateChanged = stateEmitter.event;

export function getStartEntryState(): StartEntryState {
  return { ...current };
}

export function setStartEntryState(state: StartEntryState): void {
  current = state;
  stateEmitter.fire(getStartEntryState());
}

export function resetStartEntryStateForTests(): void {
  current = { kind: 'no-workspace', workspaceRoot: null, detail: '' };
}

// ---- UX-REVIEW-011②:engineReady context key ----

/** The componentStatus view's `when` gating key (the user chose option A: show only when ready) */
export const ENGINE_READY_CONTEXT_KEY = 'kbengine.engineReady';

/** Lands the current state into a context key (the initial value + one call per state change) */
export function syncEngineReadyContextKey(): void {
  void vscode.commands.executeCommand(
    'setContext',
    ENGINE_READY_CONTEXT_KEY,
    getStartEntryState().kind === 'ready'
  );
}

/**
 * Derives the identification verdict synchronously: the entity_defs root is the core anchor (the whole entity-browse
 * chain's input); a unique hit that really exists is the only thing that counts as identified — an empty list never
 * poses as ready (002b's acceptance line). A root-level read failure (permissions/deleted) honestly lands failed,
 * never conflated with "no match" — the deep scan silently skips unreadable directories (the existing prefer-absence-over-guess
 * criteria), so on the verdict face the two "nothing there"s are separated: unreadable vs really absent. The other
 * anchors' absences go into detail; the full diagnostic picture lives in the discovery and location report.
 */
export function deriveStartEntryOutcome(
  root: string
): { kind: 'ready' | 'not-found' | 'failed'; detail: string } {
  try {
    fs.accessSync(root, fs.constants.R_OK);
  } catch (err) {
    return { kind: 'failed', detail: err instanceof Error ? err.message : String(err) };
  }
  const entityDefsRoot = resolveDiscoveredEntityDefsRoot(root);
  if (entityDefsRoot && fs.existsSync(entityDefsRoot)) {
    return { kind: 'ready', detail: '' };
  }
  const missing: string[] = [];
  if (!entityDefsRoot || !fs.existsSync(entityDefsRoot)) {
    missing.push('entity_defs');
  }
  const entitiesXml = resolveDiscoveredEntitiesXmlPath(root);
  if (!entitiesXml || !fs.existsSync(entitiesXml)) {
    missing.push('entities.xml');
  }
  const typesXml = resolveDiscoveredTypesXmlPath(root);
  if (!typesXml || !fs.existsSync(typesXml)) {
    missing.push('types.xml');
  }
  return { kind: 'not-found', detail: missing.join(', ') };
}

// ---- Run readiness face (IDE-UX-001/002) ----

/**
 * Run readiness (IDE-UX-001): edit readiness (entity_defs browsable) and run
 * readiness (engine binary/config able to start a dev server) are two
 * separate gates. The start page's ready state must show the run entry with
 * the first missing startup condition, never pass edit readiness off as run
 * readiness. firstMissing is already localized and render-ready; fixSetting
 * identifies the type of directory that needs to be selected.
 */
export interface RunReadiness {
  ready: boolean;
  firstMissing?: string;
  fixSetting?: string;
}

/**
 * Pure derivation: engine binary, then engine config — the first missing
 * condition named honestly. Dependency faces (database reachability etc.) are
 * deliberately not statically predicted here: the start chain already reports
 * them honestly at start time, and this face does not rehearse or fabricate.
 */
export function deriveRunReadiness(binPath: string | null, configPath: string | null): RunReadiness {
  if (!binPath || !fs.existsSync(path.join(binPath, process.platform === 'win32' ? 'machine.exe' : 'machine'))) {
    return {
      ready: false,
      firstMissing: l10nText('KBEngine engine binaries'),
      fixSetting: 'kbengine.engineRoot'
    };
  }
  if (!configPath || !fs.existsSync(path.join(configPath, 'res', 'server', 'kbengine.xml'))) {
    return {
      ready: false,
      firstMissing: l10nText('KBEngine configuration (res/server/kbengine.xml)'),
      fixSetting: 'kbengine.assetsRoot'
    };
  }
  return { ready: true };
}

// ---- tree view entries (002c) ----

export interface StartEntryTask {
  label: string;
  description?: string;
  tooltip?: string;
  /** The existing command id executed on click; omitted = a pure status-explanation entry (not executable, no button fitted) */
  commandId?: string;
  commandArgs?: unknown[];
  contextValue: string;
}

export class StartEntryTreeItem extends vscode.TreeItem {
  constructor(task: StartEntryTask) {
    super(task.label, vscode.TreeItemCollapsibleState.None);
    if (task.description) {
      this.description = task.description;
    }
    if (task.tooltip) {
      this.tooltip = task.tooltip;
    }
    this.contextValue = task.contextValue;
    if (task.commandId) {
      this.command = { command: task.commandId, title: task.label, arguments: task.commandArgs };
    }
  }
}

/** Each state's task list: every entry points at an existing real command (UX-REVIEW-006c discipline).
 * runReadiness (IDE-UX-001) is the run-readiness face, probed live by the
 * wiring layer. When absent (not wired) no run face renders — no probe, no
 * claimed readiness, and the legacy four-row face stays as-is. */
export function buildStartEntryTasks(
  state: StartEntryState,
  currentRoot: string | null,
  runReadiness?: RunReadiness
): StartEntryTask[] {
  // The staleness guard: the state's root ≠ the current root = a switch in flight; the old verdict must not render (002d's acceptance line's
  // display half). During the transition, show identifying honestly; never substitute the previous workspace's verdict.
  const stale = state.workspaceRoot !== currentRoot;
  switch (stale ? 'scanning' : state.kind) {
    case 'no-workspace':
      return [
        {
          label: l10nText('No workspace open'),
          tooltip: l10nText('Open a KBEngine project folder to begin'),
          contextValue: 'startSummaryNoWorkspace'
        },
        {
          label: l10nText('Open Folder…'),
          description: l10nText('Open a KBEngine project to begin'),
          commandId: 'workbench.action.files.openFolder',
          contextValue: 'startOpenFolder'
        }
      ];
    case 'scanning':
      return [
        {
          label: l10nText('Identifying KBEngine project…'),
          tooltip: l10nText('Workspace anchors are being scanned; results appear here when done'),
          contextValue: 'startSummaryScanning'
        }
      ];
    case 'not-found':
      return [
        {
          label: l10nText('No KBEngine project found'),
          description: state.detail,
          tooltip: l10nText('Missing anchors: {anchors}', { anchors: state.detail }),
          contextValue: 'startSummaryNotFound'
        },
        {
          label: l10nText('Check discovery report'),
          description: l10nText('See how each anchor was resolved'),
          commandId: 'kbengine.discovery.report',
          contextValue: 'startCheckReport'
        },
        {
          label: l10nText('Rescan project'),
          description: l10nText('Run identification again after fixing the layout'),
          commandId: 'kbengine.start.retryDiscovery',
          contextValue: 'startRetry'
        }
      ];
    case 'failed':
      return [
        {
          label: l10nText('Project identification failed'),
          description: state.detail,
          tooltip: state.detail,
          contextValue: 'startSummaryFailed'
        },
        {
          label: l10nText('Check discovery report'),
          description: l10nText('See how each anchor was resolved'),
          commandId: 'kbengine.discovery.report',
          contextValue: 'startCheckReport'
        },
        {
          label: l10nText('Rescan project'),
          description: l10nText('Run identification again after fixing the layout'),
          commandId: 'kbengine.start.retryDiscovery',
          contextValue: 'startRetry'
        }
      ];
    case 'ready': {
      const tasks: StartEntryTask[] = [
        {
          label: l10nText('Project ready'),
          tooltip: l10nText('entity_defs resolved; entity browsing and diagnostics are available'),
          contextValue: 'startSummaryReady'
        },
        {
          label: l10nText('View entities'),
          description: l10nText('Pick an entity definition and open it'),
          commandId: 'kbengine.entity.open',
          contextValue: 'startViewEntities'
        },
        {
          label: l10nText('Check discovery report'),
          description: l10nText('See how each anchor was resolved'),
          commandId: 'kbengine.discovery.report',
          contextValue: 'startCheckReport'
        }
      ];
      // Run readiness face (IDE-UX-001/002): presented separately from edit
      // readiness. Ready = start entry; not ready = first missing condition
      // named, plus a fix entry opening the setting (the controller refreshes
      // the tree on setting changes, re-checking at the same entry).
      if (runReadiness) {
        if (runReadiness.ready) {
          tasks.push({
            label: l10nText('Start development server'),
            description: l10nText('Check dependencies and start the local server'),
            commandId: 'kbengine.server.start',
            commandArgs: [{ development: true }],
            contextValue: 'startRunReady'
          });
        } else {
          tasks.push({
            label: l10nText('Run: not ready'),
            description: l10nText('Missing: {item}', { item: runReadiness.firstMissing ?? '' }),
            tooltip: l10nText('Entity browsing is available, but the development server cannot start yet'),
            contextValue: 'startRunNotReady'
          });
          if (runReadiness.fixSetting) {
            tasks.push({
              label: l10nText('Select directory…'),
              description: l10nText('Validate and apply the selected directory'),
              commandId: 'kbengine.start.fixRunPath',
              commandArgs: [runReadiness.fixSetting],
              contextValue: 'startFixRunBlocker'
            });
          }
        }
      }
      tasks.push({
        label: l10nText('Start debugging'),
        description: l10nText('Attach to a component process or a debugpy port'),
        commandId: 'kbengine.debug.start',
        contextValue: 'startDebug'
      });
      return tasks;
    }
  }
}

export class StartEntryProvider implements vscode.TreeDataProvider<StartEntryTreeItem> {
  private readonly emitter = new vscode.EventEmitter<StartEntryTreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly stateSubscription: { dispose(): void };

  constructor(
    private readonly deps: {
      getWorkspaceRoot(): string | null;
      /** Run readiness probed live (IDE-UX-001/002): checked at render, refresh = re-check */
      getRunReadiness?(): RunReadiness;
    }
  ) {
    // State landed -> view refresh: without the subscription the tree view stays on its old render, forever blank after identification completes
    this.stateSubscription = onStartEntryStateChanged(() => {
      this.refresh();
    });
  }

  dispose(): void {
    this.stateSubscription.dispose();
    this.emitter.dispose();
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(element: StartEntryTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): StartEntryTreeItem[] {
    return buildStartEntryTasks(
      getStartEntryState(),
      this.deps.getWorkspaceRoot(),
      this.deps.getRunReadiness?.()
    ).map(task => new StartEntryTreeItem(task));
  }
}

// ---- the controller: identification lifecycle -> the state machine ----

export interface StartEntryControllerDeps {
  getWorkspaceRoot(): string | null;
  /** The full identification flow (the activation-time same shape: replay the remembered choice -> warm up -> ask on multiple candidates) */
  runDiscovery(root: string): Promise<void>;
  /** The verdict-landed callback (the assembly layer lands the discovery report here; failure/stale never call back) */
  onDiscoverySettled?(root: string, kind: 'ready' | 'not-found' | 'failed', detail: string): void;
  /** Workspace switch -> re-evaluation (the new root runs full identification; the old root's in-flight result is discarded as stale) */
  onDidChangeWorkspaceFolders?: vscode.Event<unknown>;
  /** Run readiness probed live (IDE-UX-001/002): checked at render, refresh = re-check; absent = no run face */
  getRunReadiness?(): RunReadiness;
  /** Run-related setting changes (IDE-UX-002: a binPath/configPath fix re-checks at the same entry)
   * — a hit refreshes the tree; readiness is probed at render time, no re-discovery needed */
  onDidChangeRunConfiguration?: vscode.Event<{ affectsConfiguration(section: string): boolean }>;
  registerTreeDataProvider?(
    provider: vscode.TreeDataProvider<StartEntryTreeItem>
  ): { dispose(): void };
  subscriptions?: { push(disposable: { dispose(): void }): unknown };
}

export class StartEntryController {
  private readonly refreshRun: () => void;
  private generation = 0;

  constructor(private readonly deps: StartEntryControllerDeps) {
    this.deps.onDidChangeWorkspaceFolders?.(() => {
      this.begin();
    });
    // UX-REVIEW-011 (2): the engineReady context key follows the state machine (initial value + every change)
    const engineReadySync = onStartEntryStateChanged(() => syncEngineReadyContextKey());
    this.deps.subscriptions?.push(engineReadySync);
    syncEngineReadyContextKey();
    const provider = new StartEntryProvider(deps);
    this.refreshRun = () => provider.refresh();
    const registration = this.deps.registerTreeDataProvider?.(provider);
    // IDE-UX-002: binPath/configPath fix -> tree refresh, run entry re-checks in place
    if (this.deps.onDidChangeRunConfiguration) {
      const runConfigSync = this.deps.onDidChangeRunConfiguration(event => {
        if (
          event.affectsConfiguration('kbengine.binPath') ||
          event.affectsConfiguration('kbengine.engineRoot') ||
          event.affectsConfiguration('kbengine.configPath')
        ) {
          provider.refresh();
        }
      });
      this.deps.subscriptions?.push(runConfigSync);
    }
    if (registration && this.deps.subscriptions) {
      // Registering disposables merges with the provider lifecycle (the state subscription + event sources) into one teardown list
      this.deps.subscriptions.push({
        dispose: () => {
          registration.dispose();
          provider.dispose();
        }
      });
    }
  }

  /** The activation-time entry: no root lands no-workspace; with a root, full identification runs */
  refreshRunReadiness(): void {
    this.refreshRun();
  }

  begin(): void {
    void this.evaluate();
  }

  /** The sidebar "re-identify" command entry (the retry path after a failure/missing anchors) */
  async retry(): Promise<void> {
    await this.evaluate();
  }

  private async evaluate(): Promise<void> {
    const root = this.deps.getWorkspaceRoot();
    if (!root) {
      this.generation += 1;
      setStartEntryState({ kind: 'no-workspace', workspaceRoot: null, detail: '' });
      return;
    }
    const existing = getStartEntryState();
    if (existing.kind === 'scanning' && existing.workspaceRoot === root) {
      return; // A same-root identification already in flight: a re-entry is ignored outright (retry double-clicks never stack scans)
    }
    const generation = ++this.generation;
    setStartEntryState({ kind: 'scanning', workspaceRoot: root, detail: '' });
    try {
      await this.deps.runDiscovery(root);
    } catch (err) {
      if (generation !== this.generation || this.deps.getWorkspaceRoot() !== root) {
        return; // Already superseded by a newer-root identification: the old verdict is always discarded, never overwriting the new state
      }
      const detail = err instanceof Error ? err.message : String(err);
      setStartEntryState({ kind: 'failed', workspaceRoot: root, detail });
      this.deps.onDiscoverySettled?.(root, 'failed', detail);
      return;
    }
    if (generation !== this.generation || this.deps.getWorkspaceRoot() !== root) {
      return; // Stale discard (002d's display-face precondition: a background old scan must not overwrite the new workspace's state)
    }
    const outcome = deriveStartEntryOutcome(root);
    setStartEntryState({ ...outcome, workspaceRoot: root });
    this.deps.onDiscoverySettled?.(root, outcome.kind, outcome.detail);
  }
}
