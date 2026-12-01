/**
 * KB-GC-001 guiconsole phase one: component status panel, a new view in the kbengine-explorer container.
 *
 * Data source = the ConsoleHub component ledger (the machine discovery reply already carries uid/type/id/pid/cpu/
 * mem/usedmem/state load snapshots, machine.cpp:219-228; the guiconsole StatusWindow
 * consumes the same broadcast directly, design doc section 1.1) -- the panel starts no query chain of its own.
 * Abnormal states (process vanished / state != RUN / CPU or memory over threshold) are marked red;
 * the refresh interval is configurable; manual refresh goes through the same polling round.
 */

import * as vscode from 'vscode';
import { l10nText } from './nlsRuntime';
import type { KBEngineComponentInfo } from './backend/kbengineProtocol';
import type { ConsoleHub } from './kbengineConsoleHub';

export interface PanelThresholds {
  cpuPercent: number;
  memMb: number;
}

/** COMPONENT_STATE (common.h:53-70): 0=INIT and 1=RUN are normal running values (measured live:
 *  machine/bots are always INIT); 2/3/4 = shutting down / being shut down / stopped are the abnormal states */
const COMPONENT_STATES_NORMAL = new Set([0, 1]);
const DEFAULT_CPU_THRESHOLD = 90;
const DEFAULT_MEM_THRESHOLD_MB = 1024;

export function resolveThresholds(
  get: (key: 'cpu' | 'mem') => number | undefined
): PanelThresholds {
  const cpuRaw = get('cpu');
  const memRaw = get('mem');
  return {
    cpuPercent: typeof cpuRaw === 'number' && Number.isFinite(cpuRaw) && cpuRaw > 0 ? cpuRaw : DEFAULT_CPU_THRESHOLD,
    memMb: typeof memRaw === 'number' && Number.isFinite(memRaw) && memRaw > 0 ? memRaw : DEFAULT_MEM_THRESHOLD_MB
  };
}

export interface ComponentRow {
  component: KBEngineComponentInfo;
  label: string;
  description: string;
  abnormal: boolean;
  reasons: string[];
  /** Tombstone row for a vanished process: visible last round, absent this round */
  vanished: boolean;
}

/** The usedmem broadcast field is in MB (shown with the same criteria as the engine webconsole/StatusWindow) */
export function describeComponentRow(
  component: KBEngineComponentInfo,
  thresholds: PanelThresholds
): ComponentRow {
  const reasons: string[] = [];
  if (!COMPONENT_STATES_NORMAL.has(component.state)) {
    reasons.push(l10nText('state={state} (not COMPONENT_STATE_RUN)', { state: component.state }));
  }
  if (component.cpu > thresholds.cpuPercent) {
    reasons.push(l10nText('CPU {value}% over threshold {threshold}%', {
      value: component.cpu.toFixed(1),
      threshold: thresholds.cpuPercent
    }));
  }
  // the usedmem broadcast field is actually a byte count (measured live machine~14.5MB/dbmgr~32.8MB, KB-GC-001)
  const usedmemMb = component.usedmem / 1024 / 1024;
  if (usedmemMb > thresholds.memMb) {
    reasons.push(l10nText('memory {value}MB over threshold {threshold}MB', {
      value: usedmemMb.toFixed(1),
      threshold: thresholds.memMb
    }));
  }
  const instance = component.fullName || component.componentName;
  const description = l10nText(
    'pid={pid} cpu={cpu}% mem={mem}MB {address}',
    {
      pid: component.pid,
      cpu: component.cpu.toFixed(1),
      mem: usedmemMb.toFixed(1),
      address: `${component.intaddr}:${component.intport}`
    }
  );
  return {
    component,
    label: instance,
    description,
    abnormal: reasons.length > 0,
    reasons,
    vanished: false
  };
}

export type AutoRefreshRegistrar = (intervalMs: number, fire: () => void) => () => void;

export class ComponentStatusTreeProvider implements vscode.TreeDataProvider<ComponentRow> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<ComponentRow | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private lastSeen = new Map<string, KBEngineComponentInfo>();
  private vanished = new Map<string, KBEngineComponentInfo>();

  constructor(
    private readonly hub: Pick<ConsoleHub, 'getComponents' | 'getMachinedState' | 'pollOnce' | 'onDidChange'>,
    private readonly getThresholds: () => PanelThresholds
  ) {
    hub.onDidChange(() => {
      this.reconcileVanished();
      this._onDidChangeTreeData.fire(undefined);
    });
  }

  /**
   * A process visible last round and absent this round -> a tombstone row (red "process vanished"), kept until it
   * reappears or is still absent in the next round -- absent from the machine discovery reply = machined can no longer see the process.
   */
  private reconcileVanished(): void {
    const current = this.hub.getComponents();
    const currentKeys = new Set(
      current.map(c => `${c.componentType}:${c.componentID.toString()}:${c.pid}`)
    );
    const nextVanished = new Map<string, KBEngineComponentInfo>();
    for (const [key, component] of this.lastSeen) {
      if (!currentKeys.has(key)) {
        nextVanished.set(key, component);
      }
    }
    this.vanished = nextVanished;
    this.lastSeen = new Map(
      current.map(c => [`${c.componentType}:${c.componentID.toString()}:${c.pid}`, c])
    );
  }

  async getChildren(): Promise<ComponentRow[]> {
    const thresholds = this.getThresholds();
    const current = this.hub.getComponents();
    const unreachable = this.hub.getMachinedState() === 'unreachable';
    // book this round's snapshot: reconcile absences on the next hub change (consume-only tree reads are booked too)
    this.lastSeen = new Map(
      current.map(c => [`${c.componentType}:${c.componentID.toString()}:${c.pid}`, c])
    );
    const rows = current.map(component => describeComponentRow(component, thresholds));
    // machined unreachable: no reply to discovery, the ledger keeps the previous round's snapshot -- honestly marked
    // "stale snapshot" rather than passing as live (an unreachable note line is inserted at the top of the panel; each line gets a stale marker)
    if (unreachable) {
      // the note line does not pass as a real component: type/id/pid all -1 as a sentinel; a type assertion rather than constructing a full
      // reply (this row never takes part in ledger reconciliation; the vanished key is unique to the sentinel itself)
      rows.unshift({
        component: {
          uid: 0,
          username: '',
          componentType: -1,
          componentID: BigInt(-1),
          componentIDEx: BigInt(0),
          globalOrderID: 0,
          groupOrderID: 0,
          genuuidSections: 0,
          intaddr: '',
          intport: 0,
          extaddr: '',
          extport: 0,
          extaddrEx: '',
          pid: -1,
          cpu: 0,
          mem: 0,
          usedmem: 0,
          state: 0,
          machineID: 0,
          extradata: BigInt(0),
          extradata1: BigInt(0),
          extradata2: BigInt(0),
          extradata3: BigInt(0),
          backaddr: 0,
          backport: 0,
          componentName: '',
          fullName: '',
          gus: 0
        } as KBEngineComponentInfo,
        label: l10nText('machined unreachable — showing the previous snapshot'),
        description: l10nText(
          'machined unreachable: discovery UDP 20086 has no answer; polling continues, data is a stale snapshot'
        ),
        abnormal: true,
        reasons: [l10nText('machined unreachable: discovery UDP 20086 has no answer; polling continues, data is a stale snapshot')],
        vanished: false
      });
    }
    for (const [, component] of this.vanished) {
      rows.push({
        component,
        label: component.fullName || component.componentName,
        description: l10nText('process vanished from machined discovery'),
        abnormal: true,
        reasons: [l10nText('process vanished from machined discovery')],
        vanished: true
      });
    }
    return rows;
  }

  getTreeItem(row: ComponentRow): vscode.TreeItem {
    const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.None);
    item.description = row.abnormal
      ? `${row.description} ⚠ ${row.reasons.join('; ')}`
      : row.description;
    item.contextValue = row.abnormal ? 'abnormal' : 'normal';
    if (row.abnormal) {
      item.iconPath = new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('errorForeground'));
      item.tooltip = row.reasons.join('\n');
    }
    return item;
  }

  /** Manual refresh: same round as automatic polling (no separate chain); the hub notifies the tree via onDidChange once polling completes */
  async refresh(): Promise<void> {
    await this.hub.pollOnce();
  }

  /** Automatic refresh: injected timer face (production = setInterval, tests record the interval); the production interval is the configured value */
  startAutoRefresh(registrar: AutoRefreshRegistrar, intervalMs = 2000): () => void {
    return registrar(intervalMs, () => {
      void this.refresh();
    });
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
  }
}
