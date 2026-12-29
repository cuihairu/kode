//! PA-007's second increment: KBEngine protocol schema auto-generation and protocol file watching (todo PA-007).
//!
//! The duties: feed the workspace's KBEngine asset root (scripts/entities.xml + entity_defs/**/*.def
//! + types.xml/alias.xml — the CLI schema build's input contract) through the kode-kbengine CLI's
//! `schema build` to produce the Schema JSON, landing in extension globalStorage; protocol definition file changes
//! auto-rebuild after the shared debouncer. Python business files are outside the watch globs — "only protocol
//! definition files trigger a rebuild" is guaranteed structurally by the assembly face, never by a runtime post-check.
//!
//! The honest boundaries:
//! - activation never starts a subprocess (the initial build = a manual command or the first protocol file event);
//! - an automatic-face failure lands only in the output channel, never a notification (a failing loop must not flood); only the manual command face notifies;
//! - the project root reuses the kbengine.assetsRoot config and the existing discovery chain (resolveAssetsRootFor-
//!   Workspace); a multi-root workspace takes the first root (multi-project asset roots on the ledger); protocol files
//!   outside the project root never trigger (repo fixtures must not false-trigger);
//! - a build in flight never re-enters; one trailing change is caught up after completion (rapid edits outside the merger window are never lost).

import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  ensureProtocolChannel,
  readProtocolToolingConfig,
  resolveCliPath,
  type ProtocolToolingDeps,
  type RunBinary
} from './protocolTooling';
import { resolveAssetsRootForWorkspace } from './scanRoots';
import { createSharedFileEventMerger, type SharedFileEventKind } from './backend/sharedFileEvents';
import { isManagedDirPath, managedDirRoots } from './backend/managedDirSelfWrites';

export const BUILD_SCHEMA_COMMAND = 'kbengine.protocol.buildSchema';
/** The Schema JSON's landing file name (under globalStorage; the CLI schema inspect/diff's input). */
export const SCHEMA_OUT_FILENAME = 'kbengine-schema.json';
/** The kbengine.* auto-rebuild switch key (protocol.schemaAutoBuild). */
export const SCHEMA_AUTO_BUILD_CONFIG = 'protocol.schemaAutoBuild';
/** The protocol definition file watch globs (the same set as typeStorageIndexWatchers, plus alias.xml
 * — the CLI schema's layout-extraction alias-line input). */
const PROTOCOL_FILE_GLOBS = ['**/*.def', '**/types.xml', '**/entities.xml', '**/alias.xml'];

export interface SchemaBuildPlan {
  kind: 'ready';
  cli: string;
  project: string;
  out: string;
}

export interface SchemaBuildUnavailable {
  kind: 'unavailable';
  /** The honest empty reason (the CLI undetected/probe failed/asset root undetected), never guessed. */
  reason: string;
}

export type SchemaBuildPlanResult = SchemaBuildPlan | SchemaBuildUnavailable;

/**
 * The build plan resolution: the CLI (config first/auto discovery + a `--version` probe) + the project root
 * (the resolveProject injection point; default = the assetsRoot config -> the discovery chain) + the output landing
 * (globalStorage/kbengine-schema.json). Any ring empty -> unavailable.
 */
export async function resolveSchemaBuildPlan(
  deps: ProtocolToolingDeps,
  globalStoragePath: string,
  resolveProject: (workspaceRoot: string) => string = resolveAssetsRootForWorkspace
): Promise<SchemaBuildPlanResult> {
  const cli = await resolveCliPath(deps);
  if (cli.path === '') {
    return {
      kind: 'unavailable',
      reason: 'kode-kbengine CLI 未检出(未配置且 target/{debug,release} 自动发现落空)'
    };
  }
  if (cli.outcome.code !== 0) {
    return {
      kind: 'unavailable',
      reason: `kode-kbengine CLI 探测失败(code ${cli.outcome.code}):${firstLine(cli.outcome.stderr ?? cli.outcome.stdout)}`
    };
  }
  // An empty workspace's semantics belong to resolveProject (the default implementation itself returns '' for an empty
  // root); never short-circuit again here — the injected resolver decides the empty semantics.
  const project = resolveProject(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '');
  if (project === '') {
    return {
      kind: 'unavailable',
      reason: '未检出 KBEngine 资产根(kbengine.assetsRoot 未配置且自动发现落空)'
    };
  }
  return {
    kind: 'ready',
    cli: cli.path,
    project,
    out: path.join(globalStoragePath, SCHEMA_OUT_FILENAME)
  };
}

export interface SchemaBuildOutcome {
  ok: boolean;
  code: number;
  /** The attribution text: failure prefers stderr (an empty stderr falls back to stdout); success = an output summary. */
  message: string;
}

/** The build execution: `<cli> schema build --project <root> --out <file>`. A non-zero exit =
 * failure (the process's exit carries the result, never the exception channel — the CLI expresses results in exit codes). */
export async function runProtocolSchemaBuild(
  run: RunBinary,
  plan: SchemaBuildPlan
): Promise<SchemaBuildOutcome> {
  const outcome = await run(plan.cli, [
    'schema',
    'build',
    '--project',
    plan.project,
    '--out',
    plan.out
  ]);
  const message = clampText(
    outcome.code === 0
      ? outcome.stdout.trim() || `schema written: ${plan.out}`
      : firstLine(outcome.stderr ?? '') || firstLine(outcome.stdout) || `exit code ${outcome.code}`
  );
  return { ok: outcome.code === 0, code: outcome.code, message };
}

/** The build serializer: no re-entry while in flight; a new request during flight only records the latest one, caught up once after
 * completion (rapid edits merge into one trailing rebuild, never a queue amplification). */
export function createSchemaBuildScheduler(
  run: (plan: SchemaBuildPlan) => Promise<SchemaBuildOutcome>,
  log: (line: string) => void
): { request: (plan: SchemaBuildPlan) => void } {
  let inFlight = false;
  let pending: SchemaBuildPlan | null = null;
  const pump = (plan: SchemaBuildPlan): void => {
    inFlight = true;
    void run(plan).then((outcome) => {
      inFlight = false;
      log(
        outcome.ok
          ? `schema build ok → ${plan.out}`
          : `schema build failed (code ${outcome.code}): ${outcome.message}`
      );
      const next = pending;
      pending = null;
      if (next) {
        pump(next);
      }
    });
  };
  return {
    request(plan: SchemaBuildPlan): void {
      if (inFlight) {
        pending = plan;
        return;
      }
      pump(plan);
    }
  };
}

/** The current workspace's asset root (an empty workspace/undetected -> ''). Events inside the merger window share the memo,
 * costing no repeated scans. */
function currentProjectRoot(): string {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
  return workspaceRoot === '' ? '' : resolveAssetsRootForWorkspace(workspaceRoot);
}

/** The auto-rebuild assembly: the protocol definition file watcher x the project-root filter x the merger debouncer x the serializer.
 * Returns teardown (unwatch + unsubscribe the merger); whether the handle enters subscriptions is the caller's call
 * (a config switch must be able to tear down cleanly and re-mount, never depending on subscriptions living forever). */
export function wireProtocolSchemaAutoBuild(
  context: vscode.ExtensionContext,
  opts: {
    deps: () => ProtocolToolingDeps;
    globalStoragePath: () => string;
    /** The merger window ms (default 30ms; tests inject). */
    mergerWindowMs?: number;
  }
): vscode.Disposable {
  // The channel is fetched lazily (built on the first event/first log line; the same zero-cost-at-activation face as showStatus).
  const channel = (): vscode.OutputChannel => ensureProtocolChannel(context);
  const merger = createSharedFileEventMerger(opts.mergerWindowMs);
  const scheduler = createSchemaBuildScheduler(
    (plan) => runProtocolSchemaBuild(opts.deps().run, plan),
    (line) => channel().appendLine(`[schema-sync] ${line}`)
  );
  const unsubscribe = merger.subscribe(() => {
    if (currentProjectRoot() === '') {
      return; // No asset root: the event face honestly builds nothing (the manual command face gives the attribution)
    }
    void resolveSchemaBuildPlan(opts.deps(), opts.globalStoragePath()).then((plan) => {
      if (plan.kind === 'ready') {
        scheduler.request(plan);
      } else {
        channel().appendLine(`[schema-sync] skip: ${plan.reason}`);
      }
    });
  });

  const isInsideProject = (fsPath: string): boolean => {
    const project = currentProjectRoot();
    return (
      project !== '' &&
      (fsPath === project ||
        fsPath.startsWith(`${project}/`) ||
        fsPath.startsWith(`${project}${path.sep}`))
    );
  };
  const isManagedGeneratedPath = (fsPath: string): boolean => {
    const roots = (vscode.workspace.workspaceFolders ?? []).flatMap(folder =>
      folder?.uri?.fsPath ? [folder.uri.fsPath] : []
    );
    let setting: unknown;
    try {
      setting = vscode.workspace.getConfiguration('kbengine').get('managedDir');
    } catch {
      setting = undefined;
    }
    return isManagedDirPath(fsPath, managedDirRoots(roots, setting));
  };
  const emit = (fsPath: string, kind: SharedFileEventKind): void => {
    if (!isManagedGeneratedPath(fsPath) && isInsideProject(fsPath)) {
      merger.emit(fsPath, kind);
    }
  };
  const watchers: vscode.FileSystemWatcher[] = [];
  for (const pattern of PROTOCOL_FILE_GLOBS) {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    watcher.onDidChange((uri) => emit(uri.fsPath, 'change'));
    watcher.onDidCreate((uri) => emit(uri.fsPath, 'create'));
    watcher.onDidDelete((uri) => emit(uri.fsPath, 'delete'));
    watchers.push(watcher);
  }
  return {
    dispose(): void {
      unsubscribe();
      for (const watcher of watchers) {
        watcher.dispose();
      }
      watchers.length = 0;
    }
  };
}

/** The assembly entry: the manual command kbengine.protocol.buildSchema + the automatic face (when schemaAutoBuild
 * is on, watchers mount; a config switch tears them down/remounts). Every handle enters context.subscriptions. */
export function setupProtocolSchemaSync(
  context: vscode.ExtensionContext,
  deps: () => ProtocolToolingDeps = () => readProtocolToolingConfig(context.extensionUri.fsPath)
): void {
  // the channel is fetched lazily (built only when the command-triggered face runs; the same zero-cost-at-activation face as showStatus).
  const channel = (): vscode.OutputChannel => ensureProtocolChannel(context);
  const globalStoragePath = (): string => context.globalStorageUri.fsPath;
  const readAutoBuild = (): boolean =>
    vscode.workspace.getConfiguration('kbengine').get<boolean>(SCHEMA_AUTO_BUILD_CONFIG, true);

  const command = vscode.commands.registerCommand(BUILD_SCHEMA_COMMAND, async () => {
    const plan = await resolveSchemaBuildPlan(deps(), globalStoragePath());
    if (plan.kind !== 'ready') {
      channel().appendLine(`[schema-sync] build unavailable: ${plan.reason}`);
      void vscode.window.showWarningMessage(`KBEngine 协议 Schema 未生成:${plan.reason}`);
      return;
    }
    const outcome = await runProtocolSchemaBuild(deps().run, plan);
    channel().appendLine(
      outcome.ok
        ? `[schema-sync] manual build ok → ${plan.out}`
        : `[schema-sync] manual build failed (code ${outcome.code}): ${outcome.message}`
    );
    if (outcome.ok) {
      void vscode.window.showInformationMessage(`KBEngine 协议 Schema 已生成:${plan.out}`);
    } else {
      void vscode.window.showErrorMessage(`KBEngine 协议 Schema 生成失败:${outcome.message}`);
    }
  });

  let auto: vscode.Disposable | null = null;
  const rewire = (): void => {
    auto?.dispose();
    auto = null;
    if (readAutoBuild()) {
      auto = wireProtocolSchemaAutoBuild(context, { deps, globalStoragePath });
    }
  };
  const configListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration(`kbengine.${SCHEMA_AUTO_BUILD_CONFIG}`)) {
      rewire();
    }
  });

  context.subscriptions.push(command, configListener, { dispose: () => auto?.dispose() });
  rewire();
}

// ---------------------------------------------------------------- schema state

/** The Schema file's status (PA-007's fourth increment: the read face for the version hint + error diagnostics). present is
 * given only when the JSON parses; fields are defensively extracted one by one (the CLI's canonical order, no timestamp field). */
export type SchemaState =
  | {
      kind: 'present';
      schemaVersion: number;
      engineBaseline: string;
      messages: number;
      entities: number;
      missingEntities: string[];
      diagnostics: string[];
    }
  | { kind: 'absent' }
  | { kind: 'unreadable'; reason: string };

async function defaultReadSchemaFile(filePath: string): Promise<string> {
  return fs.readFile(filePath, 'utf8');
}

/**
 * Reads globalStorage/kbengine-schema.json: a missing file = absent (honestly "not generated"),
 * a read failure/bad JSON = unreadable (with attribution, no guessing); the present face extracts the IR version, the engine
 * baseline, message/entity sizes, the missing-entity list, and the build diagnostics (SYNTAX-005's same rule: the CLI keeps
 * bad inputs as diagnostics instead of failing — the error-diagnostic face is exactly presenting them to the user as-is).
 */
export async function readSchemaState(
  globalStoragePath: string,
  readFile: (path: string) => Promise<string> = defaultReadSchemaFile
): Promise<SchemaState> {
  if (globalStoragePath === '') {
    return { kind: 'absent' }; // no globalStorage face: honestly handled as not generated
  }
  let raw: string;
  try {
    raw = await readFile(path.join(globalStoragePath, SCHEMA_OUT_FILENAME));
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return { kind: 'absent' };
    }
    return { kind: 'unreadable', reason: `${err.code ?? 'Error'}: ${err.message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { kind: 'unreadable', reason: `JSON parse: ${(error as Error).message}` };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { kind: 'unreadable', reason: 'schema JSON 根不是对象' };
  }
  const root = parsed as Record<string, unknown>;
  const messagesTable =
    typeof root['messages'] === 'object' && root['messages'] !== null
      ? (root['messages'] as Record<string, unknown>)
      : {};
  const stringList = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  const entities = root['entities'];
  return {
    kind: 'present',
    schemaVersion: typeof root['schema_version'] === 'number' ? root['schema_version'] : 0,
    engineBaseline: typeof root['engine_baseline'] === 'string' ? root['engine_baseline'] : '',
    messages: Array.isArray(messagesTable['entries']) ? messagesTable['entries'].length : 0,
    entities:
      entities !== null && typeof entities === 'object' && !Array.isArray(entities)
        ? Object.keys(entities).length
        : 0,
    missingEntities: stringList(root['missing_entities']),
    diagnostics: stringList(root['diagnostics'])
  };
}

// ---------------------------------------------------------------- text utils

function firstLine(text: string): string {
  return text.split('\n')[0] ?? '';
}

function clampText(text: string, max = 2000): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
