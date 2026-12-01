/**
 * Hot-reload delivery results aggregated per target (IDE-HOT-006): merge batch status across targets --
 * one target succeeded and one failed shows partial, each target's reason is inspectable. Target-level
 * merge = any failed file record under the target makes the target failed, otherwise any
 * sent-unverified makes it sent-unverified, otherwise any accepted makes it accepted, and only all
 * applied makes it applied (worst face wins; green files of the same target never cover up red
 * files). Batch = all failed -> all-failed / some failed some succeeded -> partial / none failed ->
 * all-succeeded / no records -> no-targets. Success follows the send-side criteria (HOT-002);
 * sent-unverified never passes as applied -- the per-file details are honest.
 */

import {
  buildHotReloadTargetKeyId,
  type HotReloadDeliveryOutcome,
  type HotReloadTargetKey,
  type HotReloadTargetStateStore
} from './hotReloadTargetState';

export type HotReloadBatchStatus = 'no-targets' | 'all-succeeded' | 'partial' | 'all-failed';

export interface HotReloadTargetFileView {
  /** Absolute path */
  file: string;
  outcome: HotReloadDeliveryOutcome;
  detail?: string;
}

export interface HotReloadTargetSummary {
  key: HotReloadTargetKey;
  /** Stable string form (rootId::targetId, used directly for display) */
  keyId: string;
  /** Target-level merge (worst face under it) */
  outcome: HotReloadDeliveryOutcome;
  /** Per-file `file -> outcome(detail)` lines joined with newlines, each reason inspectable */
  reason: string;
  files: HotReloadTargetFileView[];
}

export interface HotReloadBatchSummary {
  status: HotReloadBatchStatus;
  /** Stable by rootId then targetId lexicographic order */
  targets: HotReloadTargetSummary[];
}

/** Worst face wins: failed > sent-unverified > accepted > applied */
const OUTCOME_RANK: Record<HotReloadDeliveryOutcome, number> = {
  failed: 3,
  'sent-unverified': 2,
  accepted: 1,
  applied: 0
};

const fileLine = (view: HotReloadTargetFileView): string =>
  `${view.file} → ${view.outcome}${view.detail !== undefined ? `(${view.detail})` : ''}`;

/**
 * Aggregate ledger records: keys default = all targets in the ledger; a named target without records
 * (e.g. after clearTarget) is not aggregated.
 */
export function summarizeHotReloadBatch(
  store: HotReloadTargetStateStore,
  options: { keys?: HotReloadTargetKey[] } = {}
): HotReloadBatchSummary {
  const keys = options.keys ?? store.targetsWithRecords();
  const targets: HotReloadTargetSummary[] = [];
  for (const key of keys) {
    const files: HotReloadTargetFileView[] = [];
    for (const file of store.files(key)) {
      const record = store.get(key, file);
      if (!record) {
        continue;
      }
      const view: HotReloadTargetFileView = { file, outcome: record.outcome };
      if (record.detail !== undefined) {
        view.detail = record.detail;
      }
      files.push(view);
    }
    if (files.length === 0) {
      continue;
    }
    const outcome = files.reduce(
      (worst, view) => (OUTCOME_RANK[view.outcome] > OUTCOME_RANK[worst] ? view.outcome : worst),
      'applied' as HotReloadDeliveryOutcome
    );
    targets.push({
      key,
      keyId: buildHotReloadTargetKeyId(key),
      outcome,
      reason: files.map(fileLine).join('\n'),
      files
    });
  }
  targets.sort((a, b) => a.keyId.localeCompare(b.keyId));
  let status: HotReloadBatchStatus;
  if (targets.length === 0) {
    status = 'no-targets';
  } else if (targets.every(target => target.outcome === 'failed')) {
    status = 'all-failed';
  } else if (targets.some(target => target.outcome === 'failed')) {
    status = 'partial';
  } else {
    status = 'all-succeeded';
  }
  return { status, targets };
}

/** Batch annotation copy: partial names the failed targets and reasons; all-succeeded points to the details (never passes as applied) */
export function batchHotReloadDetail(summary: HotReloadBatchSummary): string {
  if (summary.status === 'no-targets') {
    return '无投递记录';
  }
  const failedTargets = summary.targets.filter(target => target.outcome === 'failed');
  if (summary.status === 'all-failed') {
    return `全部失败(${summary.targets.length} 个目标):\n${failedTargets.map(t => `${t.keyId}\n${t.reason}`).join('\n')}`;
  }
  if (summary.status === 'partial') {
    return [
      `部分成功:${failedTargets.length}/${summary.targets.length} 个目标失败`,
      ...failedTargets.map(target => `${target.keyId}\n${target.reason}`),
      '(成功目标见各自明细,应用确认态以逐目标台账为准)'
    ].join('\n');
  }
  return `全部目标发出面成功(${summary.targets.length} 个);应用确认态(applied/accepted/未证实)见各目标明细,不以批次文案冒充`;
}
