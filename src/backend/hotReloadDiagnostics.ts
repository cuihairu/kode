// RUST-341: hot-reload save pipeline diagnostics presentation face (the user-reviewable exit of HR-WATCH-017).
// Eight diagnostic event types (trigger/filtered/debounced/deduped/blocked/scheduled/
// preview/flushed) are honestly injected by the pure core; here only formatting and channel bookkeeping -- zero IO,
// zero vscode imports; the channel and the clock are injected by the wiring (same boundary as hotReloadSavePipeline).
// The "KBEngine hot-reload diagnostics" channel gets one line per event, no aggregation, no filtering: what is shown is everything; the user
// reviews the complete decision chain of every save on the timeline (trigger -> debounce/filter -> gate -> scheduling -> send);
// the kbengine.hotReload.showDiagnostics command opens the channel and is the only interaction face.

import type { SavePipelineDiagnostic, SavePipelineDiagnosticType } from './hotReloadSavePipeline';

export const HOT_RELOAD_DIAGNOSTICS_CHANNEL_NAME = 'KBEngine 热更诊断';
export const HOT_RELOAD_SHOW_DIAGNOSTICS_COMMAND = 'kbengine.hotReload.showDiagnostics';

/** User-facing labels for the eight diagnostic types (one-to-one with SavePipelineDiagnosticType) */
export const SAVE_PIPELINE_DIAGNOSTIC_LABELS: Record<SavePipelineDiagnosticType, string> = {
  trigger: '触发',
  filtered: '滤除',
  debounced: '去抖合并',
  deduped: '去重跳过',
  blocked: '闸门拦下',
  scheduled: '排窗',
  preview: '批量预览滞留',
  flushed: '成批发出'
};

/** Minimal channel face (structural subset of vscode.OutputChannel, test stand-ins of the same shape) */
export interface HotReloadDiagnosticsChannelFace {
  appendLine(line: string): void;
  show(): void;
  dispose?(): void;
}

/**
 * One diagnostic -> one reviewable text line: `[time] label file: detail`.
 * A missing file/detail is honestly omitted, no guessing or padding; the label comes from the full label table, and any new
 * diagnostic type lacking a label is caught by TS when constructing the Record (exhaustiveness is guaranteed by the types).
 */
export function formatHotReloadDiagnosticLine(
  diagnostic: SavePipelineDiagnostic,
  formatTime: (ms: number) => string
): string {
  const label = SAVE_PIPELINE_DIAGNOSTIC_LABELS[diagnostic.type];
  const uri = diagnostic.uri ? ` ${diagnostic.uri}` : '';
  const detail = diagnostic.detail ? `: ${diagnostic.detail}` : '';
  return `[${formatTime(diagnostic.time)}] ${label}${uri}${detail}`;
}

/** Diagnostics panel: push records everything to the channel; show opens the channel (command entry); dispose releases with the wiring */
export class HotReloadDiagnosticsPanel {
  private readonly channel: HotReloadDiagnosticsChannelFace;
  private readonly formatTime: (ms: number) => string;
  private disposedFlag = false;

  constructor(deps: { channel: HotReloadDiagnosticsChannelFace; formatTime: (ms: number) => string }) {
    this.channel = deps.channel;
    this.formatTime = deps.formatTime;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  /** Full bookkeeping: no filtering, no aggregation -- events blocked by the gate must be visible in the panel too */
  push(diagnostic: SavePipelineDiagnostic): void {
    if (this.disposedFlag) {
      return;
    }
    this.channel.appendLine(formatHotReloadDiagnosticLine(diagnostic, this.formatTime));
  }

  /** Open the channel (kbengine.hotReload.showDiagnostics command body) */
  show(): void {
    this.channel.show();
  }

  dispose(): void {
    if (this.disposedFlag) {
      return;
    }
    this.disposedFlag = true;
    this.channel.dispose?.();
  }
}
