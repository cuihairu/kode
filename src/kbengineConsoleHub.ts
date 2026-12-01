/**
 * KB-GC-001 guiconsole phase one · shared connection face: machined UDP
 * discovery polling + component ledger.
 *
 * Log tail (65501 long connection) and the component status panel share this one
 * hub — there is only one discovery/connection ledger, no two chains (design
 * doc docs/design/kbengine-guiconsole-integration.md §4: the load snapshot
 * already travels in the discovery reply Args25, machine.cpp:219-228).
 *
 * An unreachable machined is recorded honestly (state=unreachable + error text),
 * no hard retrying: machined is the only responder of discovery broadcast
 * (design doc §2); when it is absent UDP polling only times out, and any
 * "data as usual" presentation would be fabricated.
 *
 * Live rule: production discoverLocalComponents defaults to 127.0.0.1:20086
 * (keeping the chain localhost-only, design doc §5 security boundary);
 * cross-machine verification injects KODE_LIV_DISCOVERY_HOST explicitly
 * (same as IDE-LIV-003).
 */

import * as vscode from 'vscode';
import {
  discoverLocalComponents,
  MachineDiscoveryOptions,
  type KBEngineComponentInfo
} from './backend/kbengineProtocol';

export type MachinedState = 'idle' | 'reachable' | 'unreachable';

export interface ConsoleHubOptions {
  discovery?: MachineDiscoveryOptions;
  pollIntervalMs?: number;
  /** Test injection; production = discoverLocalComponents */
  discoverFn?: (options: MachineDiscoveryOptions) => Promise<KBEngineComponentInfo[]>;
}

export interface ConsoleHubDepsLike {
  getComponents(): KBEngineComponentInfo[];
  getMachinedState(): MachinedState;
  getLogger(): KBEngineComponentInfo | undefined;
  onDidChange(listener: () => void): vscode.Disposable;
}

export class ConsoleHub implements ConsoleHubDepsLike {
  private readonly pollIntervalMs: number;
  private readonly discoverFn: (options: MachineDiscoveryOptions) => Promise<KBEngineComponentInfo[]>;
  private readonly discoveryOptions: MachineDiscoveryOptions;
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;

  private components: KBEngineComponentInfo[] = [];
  private machinedState: MachinedState = 'idle';
  private lastError: string | null = null;
  private lastAttemptAtMs = 0;
  private lastSucceededAtMs = 0;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private disposed = false;

  constructor(options: ConsoleHubOptions = {}) {
    this.discoveryOptions = options.discovery ?? {};
    this.pollIntervalMs = options.pollIntervalMs ?? 5000;
    this.discoverFn = options.discoverFn ?? discoverLocalComponents;
  }

  start(): void {
    if (this.disposed || this.timer) {
      return;
    }
    void this.pollOnce();
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    this.stop();
    this.disposed = true;
    this._onDidChange.dispose();
  }

  /** One discovery round (public for tests and manual refresh; a re-entrant call joins the round in progress) */
  async pollOnce(): Promise<void> {
    if (this.disposed || this.polling) {
      return;
    }
    this.polling = true;
    this.lastAttemptAtMs = Date.now();
    try {
      const found = await this.discoverFn(this.discoveryOptions);
      if (found.length === 0) {
        this.machinedState = 'unreachable';
        this.lastError = 'machined 未发现任何 KBEngine 组件:请确认 machine 进程与引擎已启动(发现广播 UDP 20086 无应答)。';
      } else {
        this.components = found;
        this.machinedState = 'reachable';
        this.lastError = null;
        this.lastSucceededAtMs = Date.now();
      }
    } catch (error) {
      this.machinedState = 'unreachable';
      this.lastError = `machined 不可达:${error instanceof Error ? error.message : String(error)}。发现广播 UDP 20086 无应答,轮询保持但不硬试其他通道。`;
    } finally {
      this.polling = false;
      this._onDidChange.fire();
    }
  }

  getComponents(): KBEngineComponentInfo[] {
    return [...this.components];
  }

  getComponent(componentType: number, componentID: bigint): KBEngineComponentInfo | undefined {
    return this.components.find(
      component => component.componentType === componentType && component.componentID === componentID
    );
  }

  getLogger(): KBEngineComponentInfo | undefined {
    return this.components.find(component => component.componentType === 10);
  }

  getMachinedState(): MachinedState {
    return this.machinedState;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  getLastAttemptAtMs(): number {
    return this.lastAttemptAtMs;
  }

  getLastSucceededAtMs(): number {
    return this.lastSucceededAtMs;
  }
}
