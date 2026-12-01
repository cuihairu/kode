/**
 * Verify the applied state of a single target (IDE-HOT-004): the applied receipt of the recorded protocol =
 * JSON {"status":"applied","file":"<echo verbatim identical to the sent file>",
 * "digest":"<sha256 hex of the sent content>"} -- the digest is recomputed over the sent content with
 * the existing primitive (node:crypto sha256, same source as hotReloadDefHash) and compared; only a
 * match is marked applied (trustworthy digest + verified receipt, two proofs); a missing/mismatched digest
 * or a non-compliant receipt (non-JSON / status not applied / inconsistent echo) is never promoted, the
 * ledger is kept as is. Timeout settlement (settleAppliedStatus): still-unconfirmed stays unconfirmed
 * (unconfirmed-timeout), neither passing as failed nor as applied; the revision evidence
 * label semantics belong to the HOT-008 face, this level only trusts the digest.
 */

import { createHash } from 'crypto';

import type { HotReloadDeliveryRecord, HotReloadTargetKey, HotReloadTargetStateStore } from './hotReloadTargetState';

/**
 * applied verification window (IDE-REV-023): when the deadline passes still unconfirmed, only annotate the timeout;
 * never pass as any terminal state. The constant lives in this module (the home of the settlement semantics);
 * hotReload / channel send / retry paths share the same value.
 */
export const HOT_RELOAD_APPLIED_SETTLE_MS = 10_000;

export type AppliedReceiptVerdict =
  | { kind: 'applied'; digest: string }
  | { kind: 'not-applied'; reason: string }
  | { kind: 'stale' };

export interface AppliedVerifyOptions {
  /** Raw content of the sent file (digest comparison baseline) -- recomputed from it when sentDigest is not given */
  sentContent?: string;
  /** Content sha256 frozen at send time (IDE-AUD-006): preferred; never re-read the file's current content to pass as what was sent */
  sentDigest?: string;
  now?: number;
  /**
   * Owning send generation (IDE-AUD-005): binds which send this receipt belongs to. A mismatch with the current
   * record generation = an old-generation asynchronous receipt, never written back (returns stale); when not given
   * (pure unit test / no generation face) the old behaviour applies and it is written back directly.
   */
  attempt?: number;
}

/** Field-by-field verification: applied only when the protocol is compliant and the digest matches the sent content */
export function verifyAppliedReceipt(
  store: HotReloadTargetStateStore,
  key: HotReloadTargetKey,
  file: string,
  body: string,
  options: AppliedVerifyOptions
): AppliedReceiptVerdict {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { kind: 'not-applied', reason: '回执非 JSON:未知结构不升格' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { kind: 'not-applied', reason: '回执不是 JSON 对象:未知结构不升格' };
  }
  const receipt = parsed as Record<string, unknown>;
  if (receipt.status !== 'applied') {
    return { kind: 'not-applied', reason: `回执状态非 applied(得到 ${JSON.stringify(receipt.status) ?? 'undefined'}):不升格` };
  }
  if (typeof receipt.file !== 'string' || receipt.file !== file) {
    return { kind: 'not-applied', reason: '回执 file 回显缺失或与所发文件不一致:不升格' };
  }
  if (receipt.targetId !== undefined && receipt.targetId !== key.targetId) {
    return { kind: 'not-applied', reason: '回执 targetId 与目标不一致:不升格' };
  }
  if (typeof receipt.digest !== 'string' || receipt.digest.length === 0) {
    return { kind: 'not-applied', reason: '回执无 digest:无可信 revision/digest 证据,不升格' };
  }
  // Recompute and compare with the existing primitive: UTF-8 sha256 of the sent content (same source as hotReloadDefHash, nothing self-invented).
  // IDE-AUD-006: prefer the baseline frozen at send time (sentDigest passed in); no longer take the file's current
  // content after the response to pass as the sent version; neither given = no baseline (honestly not promoted, annotated as blocked).
  const expected =
    options.sentDigest ??
    (options.sentContent !== undefined
      ? createHash('sha256').update(Buffer.from(options.sentContent, 'utf8')).digest('hex')
      : undefined);
  if (expected === undefined) {
    return { kind: 'not-applied', reason: '发送时点内容基准缺失,digest 无基准' };
  }
  if (receipt.digest !== expected) {
    return { kind: 'not-applied', reason: '回执 digest 与所发内容不符:可疑回执不升格' };
  }
  const updated = store.record(key, file, 'applied', {
    detail: `回执 applied 且 digest 一致(${expected.slice(0, 12)}…):已应用`,
    now: options.now,
    attempt: options.attempt
  });
  // IDE-AUD-005: bound-generation write-back rejected = a newer send has taken over the record, the old-generation receipt is void
  if (!updated) {
    return { kind: 'stale' };
  }
  return { kind: 'applied', digest: expected };
}

export type AppliedSettleStatus = 'applied' | 'unconfirmed-timeout' | 'pending' | 'failed';

/**
 * Timeout settlement: applied -> applied; failed honestly failed; the rest stay pending before the deadline,
 * and once past the deadline still unconfirmed -> unconfirmed-timeout (keeps the unconfirmed semantics, neither
 * passing as failed nor as applied).
 */
export function settleAppliedStatus(
  record: HotReloadDeliveryRecord | undefined,
  options: { deadlineMs: number; now(): number }
): AppliedSettleStatus {
  if (!record) {
    return 'unconfirmed-timeout';
  }
  if (record.outcome === 'applied') {
    return 'applied';
  }
  if (record.outcome === 'failed') {
    return 'failed';
  }
  return options.now() > options.deadlineMs ? 'unconfirmed-timeout' : 'pending';
}
