/**
 * Quick action assembly layer (design 1.9/1.10):
 * - Action list quick pick (label/type/target three columns) and dispatch to three backends (command/script/http);
 * - The default executor is the real implementation (integrated terminal / node http); injection points exist only for tests and future implementation swaps;
 * - Destructive actions show a modal confirmation by default; foreground scripts run in a hidden reusable terminal (no focus steal, one-shot popup on failure),
 * - First install scans one level of .bat/.ps1 (the word list only sets categories, no filtering), writing back to .kbengine/debug.json only after user checks and confirms.
 *
 * Security boundary (user addendum 2026-10-15): script/http execute only the targets explicitly declared in config,
 * and never concatenate any runtime parameters at execution time -- the whitelist comes from the config itself, not runtime string judgment.
 * Variable substitution applies only to config literal strings; an unknown variable aborts with an error (1.5 rejects silent empty strings).
 */

import { defaultTransport } from './backend/httpRequestService';
import * as path from 'path';
import * as fs from 'fs';
import * as vscode from 'vscode';
import { l10nText } from './nlsRuntime';
import {
  baseNameOf,
  buildScannedActions,
  parseQuickActionConfigs,
  parseHttpRequestConfigs,
  resolveActionVariables,
  DEFAULT_VENV_DIRECTORY_NAMES,
  normalizeVenvDirectoryNames
} from './backend/quickActionConfig';
import type {
  QuickAction,
  HttpRequestConfig,
  QuickActionCategory,
  WorkspaceFolderRef
} from './backend/quickActionConfig';
import type { HttpRequestEntry } from './backend/httpRequests';
import { scanBatchScriptsInRoots } from './backend/quickActionScanner';
import { LogHubLike } from './backend/logHub';
import { ProcessManager, type ManagedProcess } from './backend/processManager';
import { parseDebugConfigText } from './backend/debugConfigBootstrap';
import type { BatchScriptCandidate, DirectoryEntry } from './backend/quickActionScanner';

export const QUICK_ACTION_SCAN_DISMISS_KEY = 'kbengine.quickActions.scanDismissed';
/** Default target of the Explorer ▶ main button: name of the last actually executed action (remembered on selection) */
export const QUICK_ACTION_LAST_RUN_KEY = 'kbengine.quickActions.lastRun';
/** Confirmation button text (UX-REVIEW-010c: word resolved at call time, English UI 'Run'/Chinese UI 'Execute';
 *  the selected value and the compared value use the same translation, self-consistent across both states -- same convention as 010a) */
export const quickActionConfirmLabel = (): string => l10nText('Run');
/** Local hot reload should not take longer (design 1.6); same magnitude as a quick HTTP request */
export const QUICK_ACTION_TIMEOUT_MS = 10000;
/** Truncation length (characters) of the HTTP response body, excess discarded -- hot reload replies are small anyway,
 *  and a runaway local server must not let the extension host accumulate unbounded memory */
export const RESPONSE_PREVIEW_LIMIT = 4000;

/** Action category labels in the scan list: English source strings; Chinese output via vscode.l10n (zh-cn bundle) */
const CATEGORY_LABELS: Record<QuickActionCategory, string> = {
  server: 'Start/Stop Servers',
  export: 'Export Config Tables'
};

/** Category label resolved by current language (evaluated at call time: language switch takes effect immediately, default English); exported for bilingual assertions */
export const quickActionCategoryLabel = (category: QuickActionCategory): string =>
  vscode.l10n.t(CATEGORY_LABELS[category]);

/** Scan confirmation list item: label = bat name, value = candidate (same source as buildScannedActions) */
interface ScanPickItem extends vscode.QuickPickItem {
  value: BatchScriptCandidate;
}

export interface ScriptRunOptions {
  name?: string;
  script: string;
  background: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ScriptRunResult {
  /** true when submitted to an interactive terminal; terminal exit status is unavailable */
  submitted?: boolean;
  /** null when launched in background or killed by signal (no exit code available) */
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface HttpRunOptions {
  url: string;
  method: string;
  body?: string;
}

export interface HttpRunResult {
  status: number;
  body: string;
  bodyTruncated?: true;
}

export type ScriptRunner = (options: ScriptRunOptions) => Promise<ScriptRunResult>;
export type HttpRunner = (options: HttpRunOptions) => Promise<HttpRunResult>;
export type CommandRunner = (command: string, args: string[]) => Promise<unknown> | Thenable<unknown>;

export interface QuickActionManagerDeps {
  runScript?: ScriptRunner;
  runHttp?: HttpRunner;
  executeCommand?: CommandRunner;
  /** Shared HTTP service entry point used by both views and command picks. */
  runHttpEntry?: (
    entry: HttpRequestEntry,
    execute?: () => Promise<void>,
    onHttpResponse?: (response: HttpActionResponse) => void
  ) => Promise<boolean>;
  getSettingHttpEntries?: () => HttpRequestEntry[];
}

/** Response surface of real HTTP actions (IDE-REV-022): HTTP status + response body handed to the observer */
export interface HttpActionResponse {
  status: number;
  body: string;
}

/** Execution options for unattended channels (auto hot reload etc.) */
export interface QuickActionRunOptions {
  /** Skip the execution confirmation dialog (unattended channels such as auto hot reload pass true) */
  readonly suppressConfirm?: boolean;
  /** Do not record into the "last execution" memory (records by default; Explorer ▶ follows the most recent execution) */
  readonly skipLastRun?: boolean;
  /** Callback as soon as the HTTP response arrives (receipt parsing surface); script/command actions have no such callback */
  readonly onHttpResponse?: (response: HttpActionResponse) => void;
}

/** Workspace root list; returns an empty array when there is no workspace (single file only), variable resolution errors handled by the caller */
function workspaceFolders(): readonly WorkspaceFolderRef[] {
  return vscode.workspace.workspaceFolders?.map(folder => ({
    fsPath: folder.uri.fsPath,
    name: folder.name
  })) ?? [];
}

/** Hidden interactive terminal channel. A terminal is created only when needed and never auto-shown. */
const actionTerminals = new Map<string, vscode.Terminal>();

let defaultProcessManager = new ProcessManager(undefined, undefined);
let defaultLogHub: LogHubLike | undefined;

export function setDefaultScriptRuntime(processManager: ProcessManager, logHub?: LogHubLike): void {
  defaultProcessManager = processManager;
  defaultLogHub = logHub;
}

const shellFor = (script: string, platform: NodeJS.Platform = process.platform): string =>
  platform === 'win32' ? 'cmd.exe' : '/bin/sh';

const shellArgsFor = (script: string, platform: NodeJS.Platform = process.platform): string[] =>
  platform === 'win32' ? ['/d', '/s', '/c', script] : ['-c', script];

/** Non-interactive scripts run in ProcessManager; foreground scripts remain in reusable hidden terminals. */
export const terminalScript: ScriptRunner = options => {
  const cwd = options.cwd ?? workspaceFolders()[0]?.fsPath;
  if (options.background) {
    let managed: ManagedProcess;
    try {
      managed = defaultProcessManager.start({
        id: `quick-action:${options.name ?? options.script}`,
        command: shellFor(options.script),
        args: shellArgsFor(options.script),
        cwd,
        env: options.env,
        component: options.name ?? 'quick-action'
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      defaultLogHub?.error({ source: 'process', component: options.name ?? 'quick-action', text: message });
      return Promise.resolve({ code: null, stdout: '', stderr: message, submitted: false });
    }
    void managed;
    return Promise.resolve({ code: null, stdout: '', stderr: '', submitted: true });
  }

  const scriptToken = options.script.trim().match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const scriptName = baseNameOf(scriptToken?.[1] ?? scriptToken?.[2] ?? scriptToken?.[3] ?? options.script);
  const name = `Kode: ${options.name ?? l10nText('Quick action')} · ${scriptName}`;
  // Reuse semantics (fixed by KR-AUD-52): a terminal for a same-named action reuses only "still alive" instances --
  // terminal.exitStatus !== undefined means already exited; never reuse a dead terminal shell (to a dead terminal
  // sendText is silently dropped); rebuild a new instance by name. The name contains action name + script name, so different actions never cross.
  let terminal = actionTerminals.get(name);
  if (!terminal || terminal.exitStatus !== undefined) {
    // dispose the dead shell before replacing: an exited terminal left without dispose stays in the terminal panel forever,
    // repeatedly running a same-named action keeps piling up dead entries
    terminal?.dispose();
    terminal = vscode.window.createTerminal({
      name,
      hideFromUser: true,
      ...(cwd ? { cwd } : {}),
      ...(options.env ? { env: options.env } : {})
    });
    actionTerminals.set(name, terminal);
  }
  const announcement = l10nText('About to run: {script}', { script: options.script });
  // KR-AUD-52: cmd.exe parses % in pairs (variable expansion); a bare % in the announcement gets eaten;
  // Windows branch escapes % -> %%; &|<>^ keep the caret prefix
  const printCommand = process.platform === 'win32'
    ? `echo ${announcement.replace(/[&|<>^]/g, '^$&').replace(/%/g, '%%')}`
    : `printf '%s\\n' '${announcement.replace(/\\/g, '\\\\').replace(/'/g, "'\\''")}'`;
  terminal.sendText(printCommand, true);
  terminal.sendText(options.script, true);
  return Promise.resolve({ code: null, stdout: '', stderr: '', submitted: true });
};

/** Sends the curl command into the integrated terminal; on Windows uses the system curl.exe to avoid the PowerShell curl alias. */
export function buildCurlCommand(request: HttpRequestConfig, platform: NodeJS.Platform = process.platform): string {
  const quote = platform === 'win32'
    ? (value: string) => `'${value.replace(/'/g, "''")}'`
    : (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const args = ['--silent', '--show-error', '--write-out', quote('\\nHTTP_STATUS:%{http_code}\\n'), '--request', quote(request.method)];
  for (const [name, value] of Object.entries(request.headers ?? {})) args.push('--header', quote(`${name}: ${value}`));
  if (request.body !== undefined) args.push('--data-binary', quote(request.body));
  args.push(quote(request.url));
  return `${platform === 'win32' ? 'curl.exe' : 'curl'} ${args.join(' ')}`;
}

export const terminalHttp: (request: HttpRequestConfig) => Promise<void> = request =>
  fetchHttp({
    url: request.url,
    method: request.method,
    ...(request.body !== undefined ? { body: request.body } : {})
  }).then(result => {
    const level = result.status >= 200 && result.status < 300 ? 'info' : 'error';
    void defaultLogHub?.[level]({
      source: 'process',
      component: `http:${request.name ?? request.url}`,
      text: `${request.method} ${request.url} → ${result.status}\n${result.body}${result.bodyTruncated ? ' (响应体已截断)' : ''}`
    });
  });

/**
 * Default http executor: non-2xx returns the status code as-is; the pipeline layer judges success/failure (does not throw).
 * timeoutMs is a seam left for tests -- local hot reload defaults to 10 seconds, tests should not actually wait 10 seconds.
 */
export const fetchHttp = async (
  options: HttpRunOptions,
  timeoutMs: number = QUICK_ACTION_TIMEOUT_MS
): Promise<HttpRunResult> => {
  let parsed: URL;
  try {
    parsed = new URL(options.url);
  } catch {
    throw new Error(l10nText('Cannot parse URL: {url}', { url: options.url }));
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(l10nText('Unsupported protocol: {protocol}', { protocol: parsed.protocol }));
  }
  const result = await defaultTransport({
    url: options.url,
    method: options.method,
    headers: {},
    body: options.body ?? '',
    timeoutMs,
    maxResponseBytes: RESPONSE_PREVIEW_LIMIT
  });
  if (!result.ok) {
    if (result.error?.startsWith('请求超时(')) {
      throw new Error(l10nText('Request timed out ({timeoutMs}ms)', { timeoutMs }));
    }
    throw new Error(result.error);
  }
  return {
    status: result.status,
    body: result.body,
    ...(result.bodyTruncated ? { bodyTruncated: result.bodyTruncated } : {})
  };
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Target description for the quick pick and confirmation dialog: commands with parameters, original target for scripts/requests */
function describeActionTarget(action: QuickAction): string {
  if (action.type === 'command') {
    return action.args.length > 0 ? `${action.command} ${action.args.join(' ')}` : action.command;
  }
  if (action.type === 'script') {
    return action.script;
  }
  return action.url;
}

/** Execution-time variable substitution (1.5): touches only config literal strings, throws when unresolvable, never silently empty */
function resolveAction(action: QuickAction, folders: readonly WorkspaceFolderRef[]): QuickAction {
  if (action.type === 'command') {
    return { ...action, args: action.args.map(arg => resolveActionVariables(arg, folders)) };
  }
  if (action.type === 'script') {
    return {
      ...action,
      script: resolveActionVariables(action.script, folders),
      cwd: action.cwd === undefined ? undefined : resolveActionVariables(action.cwd, folders),
      ...(action.venv ? {
        venv: {
          ...action.venv,
          path: action.venv.path === undefined ? undefined : resolveActionVariables(action.venv.path, folders)
        }
      } : {})
    };
  }
  return {
    ...action,
    url: resolveActionVariables(action.url, folders),
    body: action.body === undefined ? undefined : resolveActionVariables(action.body, folders)
  };
}

/**
 * List grouped by backend (user order 2026-10-15 "like debugger... dropdown"): consecutive same-type runs
 * share one separator line (label = backend name), without reordering the user's config; each group starts with one,
 * including the first group -- the separator line is itself the group name.
 */
const QUICK_ACTION_TARGET_PREVIEW_LIMIT = 120;

/** Elide the target in the middle, ensuring the script file name stays in the visible tail. */
function previewActionTarget(action: QuickAction, target: string): string {
  if (target.length <= QUICK_ACTION_TARGET_PREVIEW_LIMIT) return target;
  const scriptName = action.type === 'script' ? baseNameOf(target) : '';
  const suffix = scriptName.length > 0 ? scriptName : target.slice(-36);
  const prefixLength = Math.max(12, QUICK_ACTION_TARGET_PREVIEW_LIMIT - suffix.length - 5);
  return `${target.slice(0, prefixLength)}...${target.slice(-suffix.length)}`;
}

function resolvedActionTarget(action: QuickAction, folders: readonly WorkspaceFolderRef[]): string {
  try {
    return describeActionTarget(resolveAction(action, folders));
  } catch {
    // Invalid variables are reported by the normal execution path after selection.
    return describeActionTarget(action);
  }
}

function buildQuickPickItems(
  actions: readonly QuickAction[],
  folders: readonly WorkspaceFolderRef[]
): vscode.QuickPickItem[] {
  return actions.flatMap((action, index) => {
    const previous = actions[index - 1];
    const target = resolvedActionTarget(action, folders);
    const item: vscode.QuickPickItem = {
      label: action.name,
      description: action.type,
      detail: previewActionTarget(action, target)
    };
    if (previous !== undefined && previous.type === action.type) {
      return [item];
    }
    const separator: vscode.QuickPickItem = {
      label: action.type,
      kind: vscode.QuickPickItemKind.Separator
    };
    return [separator, item];
  });
}

export class QuickActionManager {
  private readonly runScript: ScriptRunner;
  private readonly runHttp: HttpRunner;
  private readonly executeCommand: CommandRunner;
  private readonly runHttpEntry?: (
    entry: HttpRequestEntry,
    execute?: () => Promise<void>,
    onHttpResponse?: (response: HttpActionResponse) => void
  ) => Promise<boolean>;
  private readonly getSettingHttpEntries: () => HttpRequestEntry[];
  private configurationRoot: string | null = null;
  private additionalScanRoots: string[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    deps: QuickActionManagerDeps = {}
  ) {
    this.runScript = deps.runScript ?? terminalScript;
    this.runHttp = deps.runHttp ?? fetchHttp;
    this.executeCommand =
      deps.executeCommand ?? ((command, args) => vscode.commands.executeCommand(command, ...args));
    this.runHttpEntry = deps.runHttpEntry;
    this.getSettingHttpEntries = deps.getSettingHttpEntries ?? (() => []);
  }

  /** Config, scan, and script variable resolution are all anchored to the working directory chosen by the startup wizard. */
  setConfigurationRoots(configurationRoot: string, scanRoots: readonly string[] = []): void {
    this.configurationRoot = configurationRoot || null;
    this.additionalScanRoots = [...scanRoots];
  }

  /** Explicitly rescans scripts and refreshes scan-generated actions, preserving manual actions and debug config. */
  async scanScriptsAndRefresh(): Promise<void> {
    const root = this.getConfigurationRoot();
    if (!root) {
      await vscode.window.showInformationMessage(l10nText('Cannot scan quick actions: open a workspace first'));
      return;
    }
    const { candidates, failedRoots } = await this.scanCandidates();
    const current = await this.readConfigFile();
    const existing = parseQuickActionConfigs(current?.quickActions).actions;
    const manual = existing.filter(action => action.source !== 'scan');
    if (failedRoots.length > 0) {
      // UX-REVIEW-003b: when the scan did not fully succeed, leave existing actions untouched -- never treat a read failure
      // as "no scripts" to clear stale scanned actions; warn with the failure root, follow-up = fix access and rescan.
      await vscode.window.showWarningMessage(
        l10nText('Script scan could not read: {roots}. Existing actions were left unchanged; fix access to these directories and rescan', { roots: failedRoots.join(', ') })
      );
      return;
    }
    if (candidates.length === 0) {
      const staleCount = existing.length - manual.length;
      if (staleCount > 0) await this.writeQuickActions(root, manual);
      await vscode.window.showInformationMessage(
        staleCount > 0
          ? l10nText('No scripts found; removed {staleCount} outdated scanned actions and kept {manualCount} manual actions', { staleCount, manualCount: manual.length })
          : l10nText('No .bat or .ps1 scripts found to register')
      );
      return;
    }
    const picked = await vscode.window.showQuickPick<ScanPickItem>(
      candidates.map(candidate => ({
        label: baseNameOf(candidate.path),
        description: candidate.category === null ? '' : quickActionCategoryLabel(candidate.category),
        detail: candidate.path,
        value: candidate
      })),
      { canPickMany: true, placeHolder: l10nText('Select .bat or .ps1 scripts to register; existing manual actions will be kept') }
    );
    if (!picked) return;
    const scanned = buildScannedActions(picked.map(item => item.value), root);
    await this.writeQuickActions(root, [...manual, ...scanned]);
    await vscode.window.showInformationMessage(
      l10nText('Script scan complete: registered {scannedCount} actions and kept {manualCount} manual actions', { scannedCount: scanned.length, manualCount: manual.length })
    );
  }

  /** Action list: read config -> point out when no actions -> check -> execute */
  async show(): Promise<void> {
    const { actions, invalidCount, warnings } = await this.loadActions();
    if (invalidCount > 0) {
      await vscode.window.showInformationMessage(l10nText('Skipped {count} invalid quick action configurations', { count: invalidCount }));
    }
    // Issues such as non-boolean background (2026-10-27 item 1): keep the entry running in foreground, but
    // announce warnings one by one -- a silent fallback makes "wrote true but still popped a terminal" unverifiable
    if (warnings.length > 0) {
      await vscode.window.showWarningMessage(warnings.join('；'));
    }
    if (actions.length === 0) {
      await vscode.window.showInformationMessage(
        l10nText('No quick actions configured. Add them to the quickActions array in .kbengine/debug.json')
      );
      return;
    }
    const picked = await vscode.window.showQuickPick(buildQuickPickItems(actions, this.actionWorkspaceFolders()), {
      placeHolder: l10nText('Select a quick action to run')
    });
    if (!picked) {
      return;
    }
    // real UI separators are not selectable; what a test double can return is treated as cancel per defensive policy (never execute by guessing)
    // look up the config item by label; list and config share the same source, a lookup miss also counts as cancel
    const action =
      picked.kind === vscode.QuickPickItemKind.Separator
        ? undefined
        : actions.find(item => item.name === picked.label);
    if (!action) {
      return;
    }
    await this.run(action);
  }

  /**
   * Explorer ▶ main button (user order 2026-10-15 "like debugger... one click to execute"):
   * runs the last actually executed action; if never recorded, the first in the list; when there is none, points to the config file.
   */
  async runDefault(): Promise<void> {
    const { actions } = await this.loadActions();
    if (actions.length === 0) {
      await vscode.window.showInformationMessage(
        l10nText('No runnable actions found. Add them to the quickActions array in .kbengine/debug.json')
      );
      return;
    }
    const lastRun = this.context.workspaceState?.get<string>(QUICK_ACTION_LAST_RUN_KEY);
    const action = actions.find(item => item.name === lastRun) ?? actions[0];
    const folders = this.actionWorkspaceFolders();
    const picked = await vscode.window.showQuickPick(
      buildQuickPickItems([action], folders),
      { placeHolder: l10nText('Last command: {target}', { target: previewActionTarget(action, resolvedActionTarget(action, folders)) }) }
    );
    if (picked?.label === action.name) await this.run(action);
  }

  /**
   * Execute an action by name (unattended channels such as auto hot reload): on hit, go through the run chain.
   * An empty name returns immediately; not found only logs to the OUTPUT stream, no popup, no disturbance.
   * suppressConfirm/skipLastRun are passed through to run.
   */
  async runByName(name: string, options: QuickActionRunOptions = {}): Promise<boolean> {
    if (name.length === 0) {
      return false;
    }
    if (name.startsWith('@http:')) {
      // AUD-054: options (including onHttpResponse) must be passed through along the @http: direct entry,
      // and must not be dropped at the runHttpRequestFrom springboard (R2-F27)
      const match = /^@http:(debug|settings):(\d+)$/.exec(name);
      return match
        ? this.runHttpRequestFrom(match[1] as 'debug' | 'settings', Number(match[2]), options)
        : this.runHttpRequest(Number(name.slice('@http:'.length)), options);
    }
    if (name.startsWith('@script:')) return this.runScannedScript(name.slice('@script:'.length));
    const { actions } = await this.loadActions();
    const action = actions.find(item => item.name === name);
    if (!action) {
      return false;
    }
    return this.run(action, options);
  }

  /** Tree view rows use the same resolved target and script basename as the picker. */
  async getTreeActions(): Promise<Array<{ name: string; type: QuickAction['type']; target: string }>> {
    const { actions } = await this.loadActions();
    const folders = this.actionWorkspaceFolders();
    return actions.map(action => ({
      name: action.name,
      type: action.type,
      target: resolvedActionTarget(action, folders)
    }));
  }

  /** Unregistered scripts go straight through the existing resolveAction/run chain; the registration prompt appears asynchronously after execution starts. */
  async runScannedScript(scriptPath: string): Promise<boolean> {
    const root = this.getConfigurationRoot();
    if (!root) return false;
    const candidate: BatchScriptCandidate = { path: scriptPath, category: null };
    const [action] = buildScannedActions([candidate], root);
    // unreachable (classified in batch 65): buildScannedActions generates one action per candidate, a single candidate always yields
    // a length-1 QuickActionScript array; destructuring the first item is always non-empty and always 'script'; the empty/non-script
    // guard has no triggering input.
    /* istanbul ignore start */
    if (!action || action.type !== 'script') return false;
    /* istanbul ignore stop */
    const direct: QuickAction = { ...action, confirm: false };
    // the register button and the selected value use the same translation (same convention as 010a: judgment self-consistent with language state)
    const registerLabel = l10nText('Register');
    void vscode.window.showInformationMessage(
      l10nText('Register "{script}" as a quick action?', { script: baseNameOf(scriptPath) }),
      registerLabel
    ).then(async choice => {
      if (choice !== registerLabel) return;
      const current = await this.readConfigFile();
      const existing = parseQuickActionConfigs(current?.quickActions).actions;
      const name = direct.name;
      if (existing.some(item => item.name === name)) return;
      await this.writeQuickActions(root, [...existing, action]);
      await vscode.window.showInformationMessage(l10nText('Registered "{script}"', { script: baseNameOf(scriptPath) }));
    }, () => undefined);
    return this.run(direct);
  }

  async getTreeData(): Promise<{ registered: Array<{ name: string; type: QuickAction['type']; target: string }>; scripts: Array<{ name: string; type: 'script'; target: string; runDirect: true }>; httpRequests: Array<{ name: string; type: 'http'; target: string; method: string; runDirect: true; requestSource: 'debug' | 'settings'; requestIndex: number }> }> {
    const registered = await this.getTreeActions();
    const registeredPaths = new Set(registered.filter(action => action.type === 'script').map(action => path.resolve(action.target).toLowerCase()));
    const scripts = (await this.scanCandidates()).candidates.filter(candidate => !registeredPaths.has(path.resolve(candidate.path).toLowerCase())).map(candidate => ({
      name: baseNameOf(candidate.path), type: 'script' as const, target: candidate.path, runDirect: true as const
    }));
    const config = await this.readConfigFile();
    const debugRequests = parseHttpRequestConfigs(config?.httpRequests).requests;
    const settingRequests = this.getSettingHttpEntries();
    // Conflict policy: settings win for duplicate names, matching the command-panel configuration.
    const requests = [
      ...debugRequests.map((request, index) => ({ request, source: 'debug' as const, index }))
        .filter(item => !settingRequests.some(setting => setting.name === (item.request.name ?? `${item.request.method} ${item.request.url}`))),
      ...settingRequests.map((request, index) => ({ request, source: 'settings' as const, index }))
    ];
    const folders = this.actionWorkspaceFolders();
    const httpRequests = requests.filter(item => !('enabled' in item.request) || item.request.enabled !== false).map(({ request, source, index }) => {
      let target = request.url;
      try { target = resolveActionVariables(request.url, folders); } catch { /* execution reports the invalid variable */ }
      return {
        name: request.name ?? `${request.method} ${request.url}`,
        type: 'http' as const,
        method: request.method,
        source,
        target,
        runDirect: true as const,
        // Index is stable against the same parsed request ordering at click time.
        requestIndex: index,
        requestSource: source
      };
    });
    return { registered, scripts, httpRequests };
  }

  private async runHttpRequest(index: number, options: QuickActionRunOptions = {}): Promise<boolean> {
    // Legacy numeric selectors refer to debug.json entries.
    return this.runHttpRequestFrom('debug', index, options);
  }

  async runHttpRequestFrom(
    source: 'debug' | 'settings',
    index: number,
    options: QuickActionRunOptions = {}
  ): Promise<boolean> {
    if (source === 'settings' && this.runHttpEntry) {
      const entry = this.getSettingHttpEntries()[index];
      return entry ? this.runHttpEntry(entry, undefined, options.onHttpResponse) : false;
    }
    const config = await this.readConfigFile();
    const request = source === 'debug'
      ? parseHttpRequestConfigs(config?.httpRequests).requests[index]
      : undefined;
    if (!request) return false;
    try {
      const folders = this.actionWorkspaceFolders();
      const resolved: HttpRequestConfig = {
        ...request,
        url: resolveActionVariables(request.url, folders),
        ...(request.body === undefined ? {} : { body: resolveActionVariables(request.body, folders) }),
        ...(request.headers ? { headers: Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, resolveActionVariables(value, folders)])) } : {})
      };
      if (this.runHttpEntry) {
        // AUD-054: with an observer, no longer go through the execute=terminalHttp closure (returns void, cannot get
        // status/body); instead the hook (real wiring = httpRequestService.runEntry) itself
        // transports and reports status/body -- only then can the observer record by real HTTP facts; without an
        // observer, keep the terminalHttp closure's original behavior (existing tests and terminal path undisturbed).
        return await this.runHttpEntry({
          name: resolved.name ?? `${resolved.method} ${resolved.url}`, url: resolved.url, method: resolved.method,
          headers: resolved.headers ?? {}, body: resolved.body ?? '', enabled: true, keybinding: ''
        }, options.onHttpResponse ? undefined : () => terminalHttp(resolved), options.onHttpResponse);
      }
      await terminalHttp(resolved);
      return true;
    } catch (error) {
      await vscode.window.showErrorMessage(errorMessage(error));
      return false;
    }
  }

  /** Activation-time first-install scan: write config only after checks complete; after cancel, this workspace never auto-pops again */
  async offerScanOnActivate(): Promise<void> {
    const root = this.getConfigurationRoot();
    if (!root) {
      return;
    }
    // missing workspaceState (minimal wiring context) is treated as "first run": the first-install scan is only a prompt,
    // the activation chain must not be interrupted just because memento is unavailable
    if (this.context.workspaceState?.get<boolean>(QUICK_ACTION_SCAN_DISMISS_KEY) === true) {
      return;
    }
    const { actions } = await this.loadActions();
    if (actions.length > 0) {
      return;
    }
    let scan: { candidates: BatchScriptCandidate[]; failedRoots: string[] };
    try {
      scan = await this.scanCandidates();
    } catch {
      // root directory unreadable (permissions/virtual file system): return silently, do not disturb the user
      return;
    }
    if (scan.candidates.length === 0) {
      return;
    }
    const picked = await vscode.window.showQuickPick<ScanPickItem>(
      scan.candidates.map(candidate => ({
        label: baseNameOf(candidate.path),
        description: candidate.category === null ? '' : quickActionCategoryLabel(candidate.category),
        detail: candidate.path,
        value: candidate
      })),
      { canPickMany: true, placeHolder: l10nText('Select scripts to register as quick actions') }
    );
    const chosen = (picked ?? []).map(item => item.value);
    if (chosen.length === 0) {
      await this.context.workspaceState?.update(QUICK_ACTION_SCAN_DISMISS_KEY, true);
      return;
    }
    const scanned = buildScannedActions(chosen, root);
    await this.writeQuickActions(root, scanned);
    await vscode.window.showInformationMessage(l10nText('Saved {count} quick actions to .kbengine/debug.json', { count: scanned.length }));
  }

  /** Single action execution chain: variable substitution -> confirm -> dispatch -> stream (one-shot popup on failure) */
  private async run(action: QuickAction, options: QuickActionRunOptions = {}): Promise<boolean> {
    // remembered on selection: the Explorer ▶ main button's default target follows the most recent execution;
    // when the minimal wiring context has no workspaceState, execute as usual, just without remembering;
    // unattended channels (skipLastRun) do not pollute the "last execution" memory
    if (!options.skipLastRun) {
      await this.context.workspaceState?.update(QUICK_ACTION_LAST_RUN_KEY, action.name);
    }
    let resolved: QuickAction;
    try {
      resolved = resolveAction(action, this.actionWorkspaceFolders());
    } catch (error) {
      const message = errorMessage(error);
      await vscode.window.showErrorMessage(message);
      return false;
    }
    if (!options.suppressConfirm && resolved.confirm) {
      const confirmLabel = quickActionConfirmLabel();
      const confirmed = await vscode.window.showInformationMessage(
        l10nText('Run {name}: {target}?', { name: resolved.name, target: describeActionTarget(resolved) }),
        { modal: true },
        confirmLabel
      );
      if (confirmed !== confirmLabel) {
        return false;
      }
    }
    try {
      if (resolved.type === 'command') {
        await this.executeCommand(resolved.command, resolved.args);
        return true;
      }
      if (resolved.type === 'script') {
        return await this.runScriptAction(resolved);
      }
      return await this.runHttpAction(resolved, options);
    } catch (error) {
      // executor errors (spawn failure/request timeout/command not registered) funnel through one place
      const message = errorMessage(error);
      await vscode.window.showErrorMessage(message);
      return false;
    }
  }

  private async runScriptAction(action: Extract<QuickAction, { type: 'script' }>): Promise<boolean> {
    const env = action.venv?.enabled ? this.resolveVenvEnvironment(action) : undefined;
    const result = await this.runScript({
      name: action.name,
      script: action.script,
      background: action.background,
      cwd: action.cwd,
      ...(env ? { env } : {})
    });
    if (action.background) {
      return true;
    }
    if (result.submitted) return true;
    if (result.code === 0) {
      return true;
    }
    // when killed by signal no exit code is available; write "unknown" truthfully instead of inventing a code
    const exit = result.code === null ? l10nText('unknown') : String(result.code);
    await vscode.window.showErrorMessage(
      l10nText('Quick action failed: {name} (exit {code})', { name: action.name, code: exit })
    );
    return false;
  }

  private async runHttpAction(
    action: Extract<QuickAction, { type: 'http' }>,
    options: QuickActionRunOptions = {}
  ): Promise<boolean> {
    const result = await this.runHttp({ url: action.url, method: action.method, body: action.body });
    const ok = result.status >= 200 && result.status < 300;
    // IDE-REV-022: report to the observer as soon as the response arrives (receipt parsing surface); script/command actions have no such callback
    options.onHttpResponse?.({ status: result.status, body: result.bodyTruncated ? '' : result.body });
    if (!ok) {
      await vscode.window.showErrorMessage(
        l10nText('Quick action failed: {name} (HTTP {status})', { name: action.name, status: result.status })
      );
      return false;
    }
    return true;
  }

  private configUri(fsPath: string): vscode.Uri {
    return vscode.Uri.joinPath(vscode.Uri.file(fsPath), '.kbengine', 'debug.json');
  }

  /** Read action config; missing file/bad JSON always treated as no actions (do not interrupt the user) */
  private async loadActions(): Promise<{
    actions: QuickAction[];
    invalidCount: number;
    warnings: string[];
  }> {
    const config = await this.readConfigFile();
    if (config === null) {
      return { actions: [], invalidCount: 0, warnings: [] };
    }
    return parseQuickActionConfigs(config.quickActions);
  }

  private async readConfigFile(): Promise<Record<string, unknown> | null> {
    const root = this.getConfigurationRoot();
    if (!root) {
      return null;
    }
    try {
      const data = await vscode.workspace.fs.readFile(this.configUri(root));
      // batch 143: the skeleton is written as JSONC (with comments); config reads strip comments before parsing, bad JSON treated as none
      // action handling -- comments the user writes in the file must not make the whole config unreadable
      return parseDebugConfigText(Buffer.from(data).toString('utf8'));
    } catch {
      return null;
    }
  }

  /** Write back the action list: preserve the existing version/debug sections, only land the top-level quickActions key */
  private async writeQuickActions(fsPath: string, actions: QuickAction[]): Promise<void> {
    const existing = (await this.readConfigFile()) ?? {};
    const content = Buffer.from(JSON.stringify({ ...existing, quickActions: actions }, null, 2), 'utf8');
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(vscode.Uri.file(fsPath), '.kbengine'));
    await vscode.workspace.fs.writeFile(this.configUri(fsPath), content);
  }

  private getConfigurationRoot(): string | null {
    return this.configurationRoot ?? workspaceFolders()[0]?.fsPath ?? null;
  }

  private actionWorkspaceFolders(): WorkspaceFolderRef[] {
    const folders = workspaceFolders();
    const root = this.getConfigurationRoot();
    if (!root) return [...folders];
    const samePath = (left: string, right: string): boolean =>
      path.resolve(left).replace(/\\/g, '/').toLowerCase() === path.resolve(right).replace(/\\/g, '/').toLowerCase();
    const primary = folders.find(folder => samePath(folder.fsPath, root));
    const rootRef = { fsPath: root, name: primary?.name ?? folders[0]?.name ?? path.basename(root) };
    return [rootRef, ...folders.filter(folder => !samePath(folder.fsPath, root))];
  }

  private async scanCandidates(): Promise<{ candidates: BatchScriptCandidate[]; failedRoots: string[] }> {
    const root = this.getConfigurationRoot();
    if (!root) return { candidates: [], failedRoots: [] };
    const roots = [...new Set([root, ...this.additionalScanRoots].filter(Boolean))];
    const entriesByRoot = new Map<string, DirectoryEntry[]>();
    const failedRoots: string[] = [];
    for (const scanRoot of roots) {
      try {
        const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(scanRoot));
        entriesByRoot.set(scanRoot, entries.map(([name, type]) => ({ name, type })));
      } catch {
        // UX-REVIEW-003b: read failure no longer poses as "no scripts" -- the failure root is named and propagated with the result,
        // so scanScriptsAndRefresh leaves existing actions untouched and the display honestly lists fewer.
        failedRoots.push(scanRoot);
        entriesByRoot.set(scanRoot, []);
      }
    }
    return { candidates: scanBatchScriptsInRoots(roots, scanRoot => entriesByRoot.get(scanRoot) ?? []), failedRoots };
  }

  /** venv auto-search directory names: setting kbengine.python.venvDirectories (default
   * .venv/venv/.kbenv, env directories not hardcoded); read errors fall back to the default list. */
  private venvDirectoryNames(): string[] {
    try {
      return normalizeVenvDirectoryNames(
        vscode.workspace.getConfiguration('kbengine').get('python.venvDirectories')
      );
    } catch {
      return [...DEFAULT_VENV_DIRECTORY_NAMES];
    }
  }

  private resolveVenvEnvironment(action: Extract<QuickAction, { type: 'script' }>): NodeJS.ProcessEnv {
    const root = this.getConfigurationRoot() ?? process.cwd();
    const actionDirectory = action.cwd ?? path.dirname(action.script);
    const candidates = action.venv?.path
      ? [path.isAbsolute(action.venv.path) ? action.venv.path : path.resolve(root, action.venv.path)]
      : this.venvDirectoryNames().flatMap(name => [
          path.resolve(actionDirectory, name), path.resolve(root, name)
        ]);
    const venvPath = candidates.find(candidate => {
      try { return fs.statSync(candidate).isDirectory(); } catch { return false; }
    });
    if (!venvPath) {
      throw new Error(l10nText(
        'Action "{name}" enables venv, but no virtual environment directory was found; set venv.path or create one under kbengine.python.venvDirectories (default .venv/venv/.kbenv)',
        { name: action.name }
      ));
    }
    const scriptsDirectory = process.platform === 'win32' ? 'Scripts' : 'bin';
    const binPath = path.join(venvPath, scriptsDirectory);
    const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
    return {
      ...process.env,
      VIRTUAL_ENV: venvPath,
      [pathKey]: `${binPath}${path.delimiter}${process.env[pathKey] ?? ''}`
    };
  }

}
