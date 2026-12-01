/**
 * Record an HTTP send success as unverified (IDE-HOT-002): the delivery
 * classifier only trusts transport facts — 2xx = delivered (sent-unverified,
 * green but explicitly stating the application layer is unconfirmed), non-2xx/
 * transport failure = failed naming the reason; the reply body is never taken
 * as application evidence (a self-declared applied/ok is not promoted either —
 * receipt interpretation is HOT-003+ business, not guessed at this level).
 * The classification result lands directly in the two-dimensional isolation
 * ledger of HOT-001.
 */

import type { HotReloadDeliveryRecord, HotReloadTargetKey, HotReloadTargetStateStore } from './hotReloadTargetState';

/** Classifier input: same shape as the transport face of httpRequestService.HttpExecutionResult */
export interface HttpDeliveryLike {
  ok: boolean;
  status: number;
  error?: string;
}

export interface HttpDeliveryVerdict {
  outcome: 'sent-unverified' | 'failed';
  detail: string;
}

/** Only transport facts count: 2xx → unverified delivery; everything else is failed, the body is not read */
export function classifyHttpDelivery(result: HttpDeliveryLike): HttpDeliveryVerdict {
  if (!result.ok) {
    return { outcome: 'failed', detail: `HTTP 发送失败:${result.error ?? '未知错误'}` };
  }
  if (result.status >= 200 && result.status <= 299) {
    return {
      outcome: 'sent-unverified',
      detail: `HTTP ${result.status}:已送达,应用层未证实(回执不在此级解读)`
    };
  }
  return { outcome: 'failed', detail: `HTTP 状态 ${result.status}:非 2xx 不算送达` };
}

/** Classify and record: the result, with detail (the sentDigest frozen at send time, IDE-AUD-006), lands on the (rootId,targetId,file) key. Every new send is recorded (the attempt-carrying write-rejection branch is not on this path) */
export function recordHttpDelivery(
  store: HotReloadTargetStateStore,
  key: HotReloadTargetKey,
  file: string,
  result: HttpDeliveryLike,
  options: { now?: number; sentDigest?: string } = {}
): HotReloadDeliveryRecord {
  const { outcome, detail } = classifyHttpDelivery(result);
  const record = store.record(key, file, outcome, {
    detail,
    now: options.now,
    sentDigest: options.sentDigest
  });
  return record as HotReloadDeliveryRecord;
}
