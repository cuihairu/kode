import * as vscode from 'vscode';
import * as net from 'net';
import {
  BUILTIN_QUICK_COMMANDS,
  isCommandAllowed,
  isPythonCommandAllowed,
  KBEngineTelnetClient,
  TelnetClientState
} from './backend/telnetClient';
import {
  DEFAULT_TELNET_CONSOLE_MODE,
  isTelnetConsoleMode,
  telnetConsoleModeReducer,
  type TelnetConsoleMode
} from './telnetConsoleMode';
import { expandWorkspacePlaceholders } from './backend/workspacePath';
import {
  ensureConfigResolved,
  getConfigResolved,
  type ConfigResolveOverrides
} from './serverConfigResolve';
export { deriveEngineDefaultsXmlPath } from './serverConfigResolve';

/**
 * telnet probe and linkage service (ticket: telnet probe + linkage):
 * - target resolution priority: kode settings (kbengine.telnet.host/port/password) → component
 *   kbengine.xml <telnet_service> section (no explicit xml path: probe the workspace root by convention) →
 *   engine kbengine_defaults.xml (batch 112 user order: derive <engine root>/kbe/res/server/kbengine_defaults.xml
 *   from kbengine.binPath, parse each component's <telnet_service> section for the real port/password,
 *   replacing the hard-coded default port table); batch 111 user order: no explicit port and no component xml
 *   section → empty target; the telnet status light / tree item / panel entry all disappear (engine defaults
 *   only fill values, never act as an on/off switch);
 * - one TCP connect round per probeInterval seconds (low frequency, no traffic flood);
 * - states: unconfigured (no target) / closed (port not open) / open (port open) / auth-required (port open
 *   but no password configured, no auto login) / auth-rejected (password refused) / connected (persistent
 *   session present). Status light priority: auth-rejected > not open > open;
 * - when open, the panel can establish a persistent session: automatic handshake login (password goes to the
 *   socket only, never into logs), whitelisted command input, built-in read-only quick commands, output echo;
 * - a mid-run disconnect returns to the probing state; the user reconnects from the panel; the panel must not crash.
 */

export interface TelnetSettingsInput {
  host: string;
  /** 0 = not explicitly specified; fall back to the engine default component port table */
  port: number;
  /** empty = no auto login (the status light stays at auth-required) */
  password: string;
  enableCommands: string[];
}

export interface TelnetTarget {
  key: string;
  label: string;
  component: string;
  host: string;
  port: number;
  password: string;
  enableCommands: string[];
}

/**
 * settings half of the target set (KODE-CFG-009 split contract): explicit kbengine.telnet.port > 0 →
 * a single "custom target"; otherwise an empty target. Config-derived values (component kbengine.xml section
 * and engine defaults port/password) are supplied solely by the core derivation half (telnetDeriveTargets via
 * `derive.telnet`); the local XML parsing on the old path is retired along with parseKbengineXmlTelnet /
 * parseKbengineDefaultsTelnet (core is the only parsing implementation); when derivation is unavailable the
 * fallback keeps only the settings half and no longer guesses config on its own.
 */
export function buildTelnetTargets(settings: TelnetSettingsInput): TelnetTarget[] {
  const host = settings.host.trim() || '127.0.0.1';
  const enableCommands = [...settings.enableCommands];
  if (settings.port > 0) {
    return [
      {
        key: `${host}:${settings.port}`,
        label: '自定义目标',
        component: '自定义目标',
        host,
        port: settings.port,
        password: settings.password,
        enableCommands
      }
    ];
  }
  // port not explicitly configured and core derivation unavailable: no guessing, no fallback (batch 111 contract)
  return [];
}

export type TelnetProbeState =
  | 'unconfigured'
  | 'closed'
  | 'open'
  | 'auth-required'
  | 'auth-rejected'
  | 'connected';

/** kode settings reader (kbengine.telnet.*): host/port/password/enableCommands (extracted for sharing from CFG-007) */
export function readTelnetSettings(): TelnetSettingsInput {
  const config = vscode.workspace.getConfiguration('kbengine');
  return {
    host: config.get<string>('telnet.host', '127.0.0.1'),
    port: config.get<number>('telnet.port', 0),
    password: config.get<string>('telnet.password', ''),
    enableCommands: config.get<string[]>('telnet.enableCommands', [])
  };
}

export function readTelnetTargetsFromSettings(): TelnetTarget[] {
  const settings = readTelnetSettings();
  const host = settings.host.trim() || '127.0.0.1';
  const enableCommands = [...settings.enableCommands];
  if (settings.port > 0) {
    return buildTelnetTargets(settings);
  }
  // KODE-CFG-009: the config-read half is supplied by core — with an explicit telnet.configXmlPath,
  // core resolves exactly that file (the derivation half trusts only the standard discovery chain; the audit fix
  // keeping the two halves unsplit is preserved); data not ready yet triggers a re-fetch (derivation-half precedent: first fetch empty, the next probe round uses it).
  const config = vscode.workspace.getConfiguration('kbengine');
  const rawPath = config.get<string>('telnet.configXmlPath', '').trim();
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const overrides: ConfigResolveOverrides =
    rawPath.length > 0
      ? { customXmlPath: expandWorkspacePlaceholders(rawPath, workspaceRoot) }
      : {};
  void ensureConfigResolved(overrides).catch(() => {});
  const state = getConfigResolved(overrides);
  if (!state || !state.ok) {
    // gate not wired / core unknowable: honestly report an empty target, no local config guessing
    return [];
  }
  const customTelnet = state.customTelnet;
  if (!customTelnet) {
    // component config missing or no telnet_service section: do not open (batch 111: the section never acts as an on-switch)
    return [];
  }
  // password chain (old contract): settings > component section > engine defaults glance, first non-empty wins
  const defaultsPassword =
    state.telnetSummary.find(entry => entry.password !== null)?.password ?? null;
  const password = settings.password || customTelnet.password || defaultsPassword || '';
  if (customTelnet.port !== null) {
    return [
      {
        key: `${host}:${customTelnet.port}`,
        label: 'kbengine.xml',
        component: 'kbengine.xml',
        host,
        port: customTelnet.port,
        password,
        enableCommands
      }
    ];
  }
  // section present but no port: per-component port = synthetic glance value ?? engine hard-coded table (core is the only
  // truth source; when defaults are absent the synthetic glance is empty and the hard-coded table covers all components)
  const summaryByComponent = new Map(
    state.telnetSummary.map(entry => [entry.component, entry])
  );
  return Object.entries(state.telnetDefaultPorts).map(([component, defaultPort]) => {
    const port = summaryByComponent.get(component)?.port ?? defaultPort;
    return {
      key: `${host}:${port}`,
      label: component,
      component,
      host,
      port,
      password,
      enableCommands
    };
  });
}

/**
 * TELNET-BAR-001: six-state summary pure function (design doc docs/design/telnet-statusbar-and-memtrace.md
 * §statusbar item). Summarize the worst critical state across all telnet targets:
 * auth-rejected > connected > open (n/m) > all closed > unconfigured (not rendered; hide covers that).
 * Returns null = unconfigured / no target (statusbar hidden).
 */
export interface TelnetStatusBarSummary {
  /** statusbar text (including the codicon prefix) */
  text: string;
  /** tooltip: one key=state line per target, for troubleshooting */
  tooltip: string;
}

export function summarizeTelnetStatusBar(
  targets: readonly { key: string }[],
  getState: (key: string) => TelnetProbeState
): TelnetStatusBarSummary | null {
  if (targets.length === 0) {
    return null;
  }
  const lines = targets.map(target => `${target.key}=${getState(target.key)}`);
  const tooltip = lines.join('\n');
  if (targets.some(target => getState(target.key) === 'auth-rejected')) {
    return { text: '$(error) Telnet: 密码被拒', tooltip };
  }
  const connected = targets.filter(target => getState(target.key) === 'connected').length;
  if (connected > 0) {
    return { text: `$(check) Telnet: 已连接 (${connected}/${targets.length})`, tooltip };
  }
  const openCount = targets.filter(target => {
    const state = getState(target.key);
    return state === 'open' || state === 'auth-required';
  }).length;
  if (openCount > 0) {
    return { text: `$(plug) Telnet: 端口开 (${openCount}/${targets.length})`, tooltip };
  }
  return { text: '$(plug) Telnet: 关', tooltip };
}

/**
 * telnet status light text (statusbar): priority auth-rejected > not open > open/connected (ticket contract).
 * Hidden when there is no target; clicking the light opens the telnet panel.
 */
export function updateTelnetStatusBar(
  service: TelnetService,
  item: vscode.StatusBarItem
): void {
  const targets = service.getTargets();
  const summary = summarizeTelnetStatusBar(targets, key => service.getState(key));
  if (!summary) {
    item.hide();
    return;
  }
  // TELNET-BAR-002: the click command is set to kbengine.telnet.quickPick by the assembly layer (the
  // feature-aggregation entry); this function only refreshes text/tooltip and no longer overwrites command.
  item.text = summary.text;
  item.tooltip = summary.tooltip;
  item.show();
}

export interface TelnetServiceDeps {
  getTargets(): TelnetTarget[];
  /** TCP probe: true when the port is connectable (default net.connect implementation, 1.5s timeout) */
  probeOne?(host: string, port: number): Promise<boolean>;
  /** probe polling interval in ms (default 5000, low frequency) */
  intervalMs?: number;
  /**
   * RUST-422 (HR-QA-010) workspace trust gate: telnet target hosts come from workspace config
   * (kbengine.telnet.host or component kbengine.xml); an untrusted workspace's config ships with the
   * repo (e.g. a cloned third-party project), so auto-probing would be config-driven outbound access.
   * Returning false = untrusted: skip TCP probing, refuse persistent sessions, the light honestly falls
   * back to closed; after the user "trusts the workspace" the next probe round recovers. A missing
   * injection = treated as trusted (zero-config does not regress), same contract as the HTTP trust gate.
   */
  isWorkspaceTrusted?: () => boolean;
  timers?: {
    setInterval(callback: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
  };
}

export interface TelnetOutputLine {
  key: string;
  text: string;
}

/**
 * Probe a single port: connectable within timeoutMs -> open; timeout/refused -> closed.
 * connect is injectable - the timeout arm is deterministically covered with a stalled socket, not dependent on runtime
 * routing behavior (a real network's "cannot connect" may be timeout or transient ENETUNREACH; the latter does not fire the timeout callback).
 */
export const makeProbeOne =
  (
    timeoutMs: number,
    connect: (options: { host: string; port: number }) => net.Socket = net.connect
  ) =>
  (host: string, port: number): Promise<boolean> =>
    new Promise(resolve => {
      const socket = connect({ host, port });
      const finish = (open: boolean): void => {
        socket.destroy();
        resolve(open);
      };
      socket.setTimeout(timeoutMs, () => finish(false));
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });

const defaultProbeOne = makeProbeOne(1500);

const defaultTimers = {
  setInterval: (callback: () => void, ms: number): unknown => setInterval(callback, ms),
  clearInterval: (handle: unknown): void => clearInterval(handle as NodeJS.Timeout)
};

const MAX_OUTPUT_LINES = 500;

export class TelnetService {
  private targets: TelnetTarget[] = [];
  private readonly states = new Map<string, TelnetProbeState>();
  private readonly clients = new Map<string, KBEngineTelnetClient>();
  private readonly outputs = new Map<string, string[]>();
  /** session console mode (TELNET-EZ-001): session property on the target key, kept across disconnects */
  private readonly consoleModes = new Map<string, TelnetConsoleMode>();
  private timer: unknown = null;
  private disposed = false;
  private probing = false;
  private readonly probeOne: (host: string, port: number) => Promise<boolean>;
  private readonly intervalMs: number;
  private readonly timers: NonNullable<TelnetServiceDeps['timers']>;
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;
  private readonly _onOutput = new vscode.EventEmitter<TelnetOutputLine>();
  readonly onOutput = this._onOutput.event;

  constructor(private readonly deps: TelnetServiceDeps) {
    this.probeOne = deps.probeOne ?? defaultProbeOne;
    this.intervalMs = deps.intervalMs ?? 5000;
    this.timers = deps.timers ?? defaultTimers;
  }

  getTargets(): TelnetTarget[] {
    return this.targets;
  }

  getState(key: string): TelnetProbeState {
    return this.states.get(key) ?? 'closed';
  }

  getSessionState(key: string): TelnetClientState | null {
    return this.clients.get(key)?.state ?? null;
  }

  /** session console mode (TELNET-EZ-001): default whitelist; kept across disconnect/reconnect */
  getConsoleMode(key: string): TelnetConsoleMode {
    return this.consoleModes.get(key) ?? DEFAULT_TELNET_CONSOLE_MODE;
  }

  /** toggle console mode (whitelist ↔ free Python); unknown values ignored, the ledger stays untouched */
  setConsoleMode(key: string, mode: TelnetConsoleMode): void {
    if (!isTelnetConsoleMode(mode)) {
      return;
    }
    const next = telnetConsoleModeReducer({ mode: this.getConsoleMode(key) }, {
      type: 'set-mode',
      mode
    });
    if (next.mode === this.getConsoleMode(key)) {
      return;
    }
    this.consoleModes.set(key, next.mode);
    this._onDidChange.fire();
  }

  getOutput(key: string): string[] {
    return this.outputs.get(key) ?? [];
  }

  start(): void {
    if (this.timer !== null) {
      return;
    }
    this.targets = this.deps.getTargets();
    for (const target of this.targets) {
      if (!this.states.has(target.key)) {
        this.states.set(target.key, 'closed');
      }
    }
    // KODE-CFG-009: the target-read half resolves through core (`$/kode/config/resolve`); the first fetch
    // may not be ready yet (cold core service / test double installed after activate) — the timer stays armed,
    // and the next probeOnce round re-reads the target set (readTelnetTargetsFromSettings contract: "first
    // fetch empty, the next probe round uses it"); target-less polling does a single cached read, zero cost.
    void this.probeOnce();
    this.timer = this.timers.setInterval(() => void this.probeOnce(), this.intervalMs);
  }

  /** one probe round: re-read the target set (settings may change), TCP connect per target */
  async probeOnce(): Promise<void> {
    if (this.disposed || this.probing) {
      return;
    }
    // RUST-422 (HR-QA-010) trust gate: an untrusted workspace sends no probe packets (the target host comes from
    // untrusted config, so probing is config-driven outbound network access); the light honestly falls back to
    // closed; persistent session keys are unaffected (an existing session already skips probing). Once the user trusts the workspace, the next round probes again.
    if (this.deps.isWorkspaceTrusted?.() === false) {
      let changed = false;
      for (const [key, state] of this.states) {
        if (state !== 'closed' && !this.clients.has(key)) {
          this.states.set(key, 'closed');
          changed = true;
        }
      }
      if (changed) {
        this._onDidChange.fire();
      }
      return;
    }
    this.probing = true;
    try {
      this.targets = this.deps.getTargets();
      let changed = false;
      for (const target of this.targets) {
        if (this.clients.has(target.key)) {
          // persistent session present: the session state is the light color, no TCP probe needed
          continue;
        }
        const open = await this.probeOne(target.host, target.port);
        const next: TelnetProbeState = open
          ? target.password
            ? 'open'
            : 'auth-required'
          : 'closed';
        if (this.states.get(target.key) !== next) {
          this.states.set(target.key, next);
          changed = true;
        }
      }
      if (this.targets.length === 0 && this.states.size > 0) {
        this.states.clear();
        changed = true;
      }
      if (changed) {
        this._onDidChange.fire();
      }
    } finally {
      this.probing = false;
    }
  }

  /** panel command whitelist = user enableCommands + built-in read-only quick commands; :quit is always refused */
  isAllowed(key: string, command: string): boolean {
    const target = this.targets.find(item => item.key === key);
    const whitelist = [
      ...(target?.enableCommands ?? []),
      ...BUILTIN_QUICK_COMMANDS.map(entry => entry.command)
    ];
    return isCommandAllowed(command, whitelist);
  }

  /** Establish a persistent session (automatic handshake login); if one exists, tear the old one down first. The session
   *  console mode carries over the old mode keyed by target — kept across disconnect/reconnect (TELNET-EZ-001 retention contract) */
  connectTarget(key: string): void {
    // RUST-422 (HR-QA-010) trust gate: an untrusted workspace cannot establish a persistent session — the target
    // host likewise comes from untrusted config, same gate as auto-probing (light closed; no handshake, no password sent).
    if (this.deps.isWorkspaceTrusted?.() === false) {
      return;
    }
    const target = this.targets.find(item => item.key === key);
    if (!target || this.disposed) {
      return;
    }
    this.disconnectTarget(key);
    const client = new KBEngineTelnetClient({
      host: target.host,
      port: target.port,
      password: target.password || undefined,
      events: {
        onStateChange: state => {
          const next: TelnetProbeState =
            state === 'ready'
              ? 'connected'
              : state === 'awaiting-password'
                ? target.password
                  ? 'open'
                  : 'auth-required'
                : state === 'auth-rejected'
                  ? 'auth-rejected'
                  : 'closed';
          if (this.states.get(key) !== next) {
            this.states.set(key, next);
            this._onDidChange.fire();
          }
        },
        onData: text => {
          const lines = this.outputs.get(key) ?? [];
          for (const line of text.split(/\r?\n/)) {
            if (line.trim().length > 0) {
              lines.push(line);
            }
          }
          while (lines.length > MAX_OUTPUT_LINES) {
            lines.shift();
          }
          this.outputs.set(key, lines);
          this._onOutput.fire({ key, text });
        },
        onClose: () => {
          // disconnect: session torn down; the state falls back and the next probe round refreshes it (a drop must not crash the panel).
          // tear down only ourselves: when reconnecting tears the old session down and builds a new one, the old socket's
          // close event may arrive late and must not delete the new session
          if (this.clients.get(key) === client) {
            this.clients.delete(key);
          }
        }
      }
    });
    this.clients.set(key, client);
    client.connect();
  }

  disconnectTarget(key: string): void {
    const client = this.clients.get(key);
    if (!client) {
      return;
    }
    this.clients.delete(key);
    client.disconnect();
  }

  /** Send a command: whitelist mode goes through the whitelist gate, free Python mode through the python gate
   *  (TELNET-EZ-001: both gates always refuse :quit); returns false when gated out or with no session */
  sendCommand(key: string, command: string): boolean {
    const allowed =
      this.getConsoleMode(key) === 'python'
        ? isPythonCommandAllowed(command)
        : this.isAllowed(key, command);
    if (!allowed) {
      return false;
    }
    const client = this.clients.get(key);
    if (!client) {
      return false;
    }
    return client.sendCommand(command);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) {
      this.timers.clearInterval(this.timer);
      this.timer = null;
    }
    for (const key of [...this.clients.keys()]) {
      this.disconnectTarget(key);
    }
    this._onDidChange.dispose();
    this._onOutput.dispose();
  }
}
