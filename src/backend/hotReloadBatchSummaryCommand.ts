/**
 * Display entry of the multi-target hot-reload batch aggregate (IDE-REV-025,
 * formerly IDE-HOT-006): the whole ledger is merged by target into a batch
 * text — one success and one failure = partial, naming the failed targets and
 * reasons, every target's per-file detail is rendered, the whole batch is never
 * overwritten by the last result (the merge walks every target in the ledger,
 * regardless of who received the latest delivery); no records honestly reads
 * "no delivery records"; success only goes as far as the sent face, sent-
 * unverified never poses as applied.
 */

import {
  batchHotReloadDetail,
  summarizeHotReloadBatch
} from './hotReloadBatchSummary';
import type { HotReloadTargetStateStore } from './hotReloadTargetState';

/** Batch text rendering: the merged verdict first, then every target's (success or not) per-file detail */
export function renderHotReloadBatchSummary(store: HotReloadTargetStateStore): string {
  const summary = summarizeHotReloadBatch(store);
  const blocks = [batchHotReloadDetail(summary)];
  for (const target of summary.targets) {
    blocks.push(`${target.keyId}(${target.outcome}):`);
    blocks.push(target.reason);
  }
  return blocks.join('\n');
}

/** Display-side injection: log block + open channel; tests use a fake of the same shape */
export interface HotReloadBatchSummaryView {
  logBlock(text: string): void;
  show(): void;
}

/** Command body: render and display; an empty ledger also opens honestly (no delivery records) */
export function runHotReloadBatchSummaryCommand(
  store: HotReloadTargetStateStore,
  view: HotReloadBatchSummaryView
): void {
  view.logBlock(renderHotReloadBatchSummary(store));
  view.show();
}
