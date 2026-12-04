/**
 * KB-GC-001 guiconsole phase one, live log tail: after Logger::registerLogWatcher (702)
 * registers, logger streams over the same TCP long connection with CONSOLE_LOG_MSGID 65501
 * (logwatcher.cpp:104-112); closing the connection cuts the stream — this is a long-lived client, not kode's
 * existing one-shot short-connection query (the queryWatcherPath pattern).
 *
 * Engineering face (design doc section 5, "channel shape"): the connection lifecycle is the main cost —
 * with machined/logger absent, an honest prompt, never hard-trying (waiting-machined, auto-ready as the hub poll
 * comes around); on disconnect, exponential backoff reconnect (starting at 1s, x2, capped 30s, zeroed once connected);
 * while connected, keepalive via 701 onAppActiveTick (the guiconsole timer3 shape, 20s; here
 * 10s). Error-grade lines hook IDE-LIV-007's exceptionSourceLocator for jump landing points.
 */

import * as net from 'net';
import { l10nText } from '../nlsRuntime';
import {
  CONSOLE_LOG_MSG_ID,
  KBELOG_TYPES_MASK,
  LOGGER_APP_ACTIVE_TICK_MSG_ID,
  LOGGER_DEREGISTER_LOG_WATCHER_MSG_ID,
  LOGGER_REGISTER_LOG_WATCHER_MSG_ID,
  SERVER_COMPONENT_TYPES,
  buildAppActiveTickBody,
  buildFixedFrame,
  buildFrame,
  buildLogWatcherRequestBody,
  parseConsoleLogBody,
  parseLogStream,
  type ParsedLogStream
} from './kbengineProtocol';
import { parseExceptionSourceLocation, type ExceptionSourceLocation } from './exceptionSourceLocator';
import type { ConsoleHubDepsLike } from '../kbengineConsoleHub';

export type TailState = 'disabled' | 'waiting-machined' | 'connecting' | 'connected' | 'backoff';

export interface TailOutputLike {
  appendLine(line: string): void;
  show(): void;
}

export interface TailStatusItemLike {
  /** A real vscode.StatusBarItem's writable text property (not a method) */
  text: string;
  show(): void;
  hide(): void;
}

export interface ConsoleLogTailDeps {
  hub: Pick<ConsoleHubDepsLike, 'getLogger' | 'getMachinedState' | 'onDidChange'>;
  /** The workspace root (for resolving jump landing points) */
  workspaceRoots: () => string[];
  /** Source landing-point resolution (production = resolveExceptionSource; tests inject) */
  resolveSource: (
    workspaceRoots: string[],
    location: ExceptionSourceLocation
  ) => { absolutePath: string } | null;
  output: TailOutputLike;
  statusItem: TailStatusItemLike;
  /** The config accessor: re-read on every call, so "takes effect on the next reconnect" never takes an activation-time snapshot (production = consoleConfig.get) */
  getConfig: () => {
    enabled: boolean;
    /** kbengine.consoleLogTail.components: the component type-name filter (e.g. cellapp/baseapp) */
    components: string[];
  };
  /** Test injection; production = net.connect */
  createConnection?: (options: { host: string; port: number }) => net.Socket;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  tickIntervalMs?: number;
  /**
   * RUST-422 (HR-QA-010) workspace trust gate: the log long-connection target = the logger component (discovered via
   * machined; the discovery host kbengine.console.discoveryHost comes from workspace config); connecting inside an
   * untrusted workspace is config-driven network egress (register frame 702 + keepalive 701 downstream); when untrusted,
   * no long connection is built and the light face hides honestly; after the user trusts the workspace, the next hub
   * change restores the connection. No injection by default = treated as trusted (zero-config, no regression), the same
   * criteria as the HTTP shortcut request/telnet trust gates.
   */
  isWorkspaceTrusted?: () => boolean;
}

export interface TailJumpTarget {
  raw: string;
  parsed: ParsedLogStream;
  location: ExceptionSourceLocation;
}

const ERROR_LEVELS = new Set(['ERROR', 'S_ERR', 'CRITICAL']);
const JUMP_TARGET_LIMIT = 50;

/** The output-line format: engine timestamp + normalized level + component instance (the engine always carries a two-digit serial, logger.cpp:268-269) + message body */
export function formatTailLine(raw: string): string {
  const parsed = parseLogStream(raw);
  if (!parsed) {
    return raw;
  }
  const instance = `${parsed.component}${String(parsed.groupOrder).padStart(2, '0')}`;
  return `${parsed.timestamp} [${parsed.level}] ${instance}: ${parsed.message}`;
}

export interface TailJumpAction {
  title: string;
  file: string;
  line: number;
}

/**
 * Error lines (code action semantics): a jump landing point is given only when the line is ERROR/S_ERR/CRITICAL, the raw
 * line parses out file:line, and the source really exists in the workspace — if it cannot be parsed, honestly none is
 * given, never guessing a neighboring file (exceptionSourceLocator's same criteria).
 */
export function buildTailCodeActions(
  raw: string,
  resolve: (workspaceRoots: string[], location: ExceptionSourceLocation) => { absolutePath: string } | null,
  workspaceRoots: string[] = []
): TailJumpAction[] {
  const parsed = parseLogStream(raw);
  if (!parsed || !ERROR_LEVELS.has(parsed.level)) {
    return [];
  }
  const location = parseExceptionSourceLocation(parsed.message);
  if (!location) {
    return [];
  }
  const resolved = resolve(workspaceRoots, location);
  if (!resolved) {
    return [];
  }
  return [
    {
      title: l10nText('KBEngine: jump to exception source {file}:{line}', {
        file: resolved.absolutePath,
        line: location.line
      }),
      file: resolved.absolutePath,
      line: location.line
    }
  ];
}

export class ConsoleLogTailController {
  private state: TailState = 'disabled';
  private started = false;
  private socket: net.Socket | null = null;
  private receiveBuffer = Buffer.alloc(0);
  private backoffAttempt = 0;
  private connectedAtMs = 0;
  /** The previous connection's duration (connect->disconnect), for stable-window judgment */
  private lastConnectedDurationMs = 0;
  /** The connection stability window: only a connection alive longer than this zeroes the backoff; a flash-crash sequence keeps growing exponentially */
  private static readonly STABILITY_WINDOW_MS = 60000;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly tickIntervalMs: number;
  private readonly createConnection: (options: { host: string; port: number }) => net.Socket;
  private readonly jumpTargets: TailJumpTarget[] = [];
  private hubSubscription: { dispose(): void } | null = null;
  private lastNotice = '';

  constructor(private readonly deps: ConsoleLogTailDeps) {
    this.backoffBaseMs = deps.backoffBaseMs ?? 1000;
    this.backoffMaxMs = deps.backoffMaxMs ?? 30000;
    this.tickIntervalMs = deps.tickIntervalMs ?? 10000;
    this.createConnection = deps.createConnection ?? ((options) => net.connect(options.port, options.host));
  }

  start(force = false): void {
    if (this.started) {
      return;
    }
    // The config switch gates "auto start at activation"; toggle is explicit user intent and crosses the default-off
    this.started = true;
    if (!this.deps.getConfig().enabled && !force) {
      this.setState('disabled');
      return;
    }
    this.hubSubscription = this.deps.hub.onDidChange(() => {
      // Once machined/logger are ready, resume immediately from waiting-machined, never idling with hard tries
      if (this.started && (this.state === 'waiting-machined' || this.state === 'disabled')) {
        void this.attemptConnect();
      }
    });
    void this.attemptConnect();
  }

  stop(): void {
    if (!this.started) {
      return;
    }
    this.started = false;
    if (this.hubSubscription) {
      this.hubSubscription.dispose();
      this.hubSubscription = null;
    }
    this.teardownSocket(true);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.backoffAttempt = 0;
    this.setState('disabled');
  }

  toggle(): void {
    if (this.started) {
      this.stop();
    } else {
      this.start(true);
    }
  }

  dispose(): void {
    this.stop();
  }

  getState(): TailState {
    return this.state;
  }

  getJumpTargets(): TailJumpTarget[] {
    return [...this.jumpTargets];
  }

  /** The workspace landing-point resolution (the panel code action's production assembly entry) */
  resolveJumpTarget(target: TailJumpTarget): string | null {
    const resolved = this.deps.resolveSource(this.deps.workspaceRoots(), target.location);
    return resolved?.absolutePath ?? null;
  }

  private setState(state: TailState): void {
    this.state = state;
    this.updateStatusItem();
  }

  private updateStatusItem(): void {
    const item = this.deps.statusItem;
    if (!this.started || this.state === 'disabled') {
      item.hide();
      return;
    }
    switch (this.state) {
      case 'connected':
        item.text = '$(radio-tower) KBE 日志';
        break;
      case 'connecting':
        item.text = '$(sync~spin) KBE 日志:连接中';
        break;
      case 'waiting-machined':
        item.text = '$(circle-slash) KBE 日志:待 machined';
        break;
      default:
        // backoff: the reconnect serial starts from 1 (the first reconnect after the first failure), never showing "reconnect 0"
        item.text = `$(sync~spin) KBE 日志:重连 ${this.backoffAttempt}`;
        break;
    }
    item.show();
  }

  private notice(line: string): void {
    if (this.lastNotice === line) {
      return;
    }
    this.lastNotice = line;
    this.deps.output.appendLine(line);
  }

  private async attemptConnect(): Promise<void> {
    if (!this.started || this.state === 'connected' || this.state === 'connecting') {
      return;
    }
    // RUST-422 (HR-QA-010) trust gate: an untrusted workspace builds no log long connection (the target logger is
    // discovered via machined; the discovery host kbengine.console.discoveryHost comes from workspace config)
    // — no register frame sent, no stream received, the light face hides honestly; after trust, the next hub change restores it.
    if (this.deps.isWorkspaceTrusted?.() === false) {
      return;
    }
    if (this.deps.hub.getMachinedState() === 'unreachable') {
      this.setState('waiting-machined');
      this.notice(l10nText(
        'KBEngine console log tail: machined is not reachable (no answer on discovery UDP 20086); will attach when it comes back.'
      ));
      return;
    }
    const logger = this.deps.hub.getLogger();
    if (!logger) {
      this.setState('waiting-machined');
      this.notice(l10nText(
        'KBEngine console log tail: no logger component in machined discovery yet; waiting for it to start.'
      ));
      return;
    }
    this.setState('connecting');
    const socket = this.createConnection({ host: logger.intaddr, port: logger.intport });
    this.socket = socket;
    this.receiveBuffer = Buffer.alloc(0);
    socket.once('connect', () => {
      if (this.socket !== socket) {
        socket.destroy();
        return;
      }
      // The stability window judges by "how long the previous connection actually stayed alive", excluding disconnect waiting (a long offline gap is not stability,
      // so a flash-crash sequence never falsely zeroes its backoff even with a long gap in between)
      this.backoffAttempt = this.lastConnectedDurationMs >= ConsoleLogTailController.STABILITY_WINDOW_MS
        ? 0
        : this.backoffAttempt;
      this.connectedAtMs = Date.now();
      this.lastConnectedDurationMs = 0;
      this.lastNotice = '';
      // The register frame: uid takes the uid the logger component broadcast about itself (components start under the same user, so uids match;
      // LogWatcher::onMessage compares uid per entry, logwatcher.cpp:88-90)
      const request = buildLogWatcherRequestBody({
        uid: logger.uid,
        logtypes: KBELOG_TYPES_MASK,
        globalOrder: 0,
        groupOrder: 0,
        date: '',
        keyStr: '',
        componentTypes: SERVER_COMPONENT_TYPES,
        isfind: false,
        first: true
      });
      socket.write(buildFrame(LOGGER_REGISTER_LOG_WATCHER_MSG_ID, request));
      this.setState('connected');
      this.startTick(socket, logger.componentID);
      this.deps.output.appendLine(l10nText(
        'KBEngine console log tail: registered on logger {host}:{port} (702 → 65501 push stream).',
        { host: logger.intaddr, port: logger.intport }
      ));
    });
    socket.on('data', data => {
      if (this.socket !== socket) {
        return;
      }
      this.handleData(Buffer.from(data));
    });
    socket.on('error', () => {
      this.handleDisconnect(socket);
    });
    socket.on('close', () => {
      this.handleDisconnect(socket);
    });
  }

  private startTick(socket: net.Socket, componentID: bigint): void {
    this.stopTick();
    // 701 onAppActiveTick: CONSOLE_TYPE (9) + the self-reported componentID (0); the long connection's keepalive,
    // the same protocol as guiconsole timer3 (messages_fixed_defaults.xml Logger::onAppActiveTick:701)
    this.tickTimer = setInterval(() => {
      if (this.socket === socket) {
        // 701 is a NETWORK_FIXED_MESSAGE: a fixed-length frame with no length field, so buildFixedFrame is required
        // (buildFrame would add 2 extra length bytes and misalign the engine's args, see kbengineProtocol.ts's buildFixedFrame note)
        socket.write(buildFixedFrame(LOGGER_APP_ACTIVE_TICK_MSG_ID, buildAppActiveTickBody(9, componentID)));
      }
    }, this.tickIntervalMs);
  }

  private stopTick(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private teardownSocket(sendDeregister: boolean): void {
    this.stopTick();
    const socket = this.socket;
    this.socket = null;
    if (!socket) {
      return;
    }
    socket.removeAllListeners('data');
    socket.removeAllListeners('error');
    socket.removeAllListeners('close');
    socket.removeAllListeners('connect');
    if (sendDeregister && !socket.destroyed) {
      // 703 unregister, best effort: if the connection is already on the cut-stream path and the write fails, let it go
      try {
        socket.write(buildFrame(LOGGER_DEREGISTER_LOG_WATCHER_MSG_ID, Buffer.alloc(0)));
      } catch {
        // An unregister failure on the cut-stream path never masks the original error
      }
    }
    socket.destroy();
  }

  private handleDisconnect(socket: net.Socket): void {
    if (this.socket !== socket) {
      return;
    }
    // Record how long this connection actually stayed alive (connect->disconnect) for the next connect's stability window
    if (this.connectedAtMs > 0) {
      this.lastConnectedDurationMs = Date.now() - this.connectedAtMs;
    }
    this.teardownSocket(false);
    if (!this.started) {
      return;
    }
    const delay = Math.min(this.backoffBaseMs * 2 ** this.backoffAttempt, this.backoffMaxMs);
    this.backoffAttempt += 1;
    this.setState('backoff');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.attemptConnect();
    }, delay);
  }

  private handleData(chunk: Buffer): void {
    this.receiveBuffer = Buffer.concat([this.receiveBuffer, chunk]);
    while (this.receiveBuffer.length >= 4) {
      const messageId = this.receiveBuffer.readUInt16LE(0);
      const frameLength = this.receiveBuffer.readUInt16LE(2);
      const totalLength = 4 + frameLength;
      if (this.receiveBuffer.length < totalLength) {
        break;
      }
      const body = this.receiveBuffer.subarray(4, totalLength);
      this.receiveBuffer = this.receiveBuffer.subarray(totalLength);
      if (messageId !== CONSOLE_LOG_MSG_ID) {
        continue;
      }
      const texts = parseConsoleLogBody(body);
      if (!texts) {
        continue;
      }
      for (const text of texts) {
        this.emitLogLine(text);
      }
    }
  }

  private emitLogLine(raw: string): void {
    const parsed = parseLogStream(raw);
    // The component filter re-reads config every time (effective on the next reconnect, not an activation-time snapshot)
    const components = this.deps.getConfig().components;
    if (parsed && components.length > 0) {
      const wanted = new Set(components);
      if (!wanted.has(parsed.component)) {
        return;
      }
    }
    this.deps.output.appendLine(formatTailLine(raw));
    if (parsed && ERROR_LEVELS.has(parsed.level)) {
      const location = parseExceptionSourceLocation(parsed.message);
      if (location) {
        this.jumpTargets.push({ raw, parsed, location });
        if (this.jumpTargets.length > JUMP_TARGET_LIMIT) {
          this.jumpTargets.splice(0, this.jumpTargets.length - JUMP_TARGET_LIMIT);
        }
      }
    }
  }
}
