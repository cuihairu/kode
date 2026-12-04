/**
 * Deployment channel batch-send core (fire path and failed-target retry share one implementation): the
 * send generation is established at the send moment (an initiation record is landed per (rootId,targetId,file)
 * before transport.send), the frozen baseline read is awaited to completion before the send starts (frozen
 * digest = actually sent content); all receipt/whole-group exception branches land the frozen digest into the ledger,
 * an applied receipt must pass digest dual-evidence verification to be promoted, and unconfirmed records settle
 * in the verification window (bound to that send's own generation, window anchored at send initiation); presentation faces (status bar/audit rows/error reporting) belong to the caller.
 *
 * Extraction motive (2026-11-05 second-round review cross fix): a failed deployment-channel retry must rejoin
 * the same send channel — when the retry target equals the current deployment channel target, the resend must run
 * the receipt flow verbatim identical to the fire path, not merely look up the quick action (action not found or wrong channel taken).
 */

import { createHash } from 'crypto';

import { HOT_RELOAD_APPLIED_SETTLE_MS, settleAppliedStatus } from './hotReloadAppliedCheck';
import { formatReloadTransportThrownError } from './hotReloadTransportErrors';
import type { ReloadTransport } from './hotReloadTransport';
import type {
  HotReloadDeliveryOutcome,
  HotReloadTargetKey,
  HotReloadTargetStateStore
} from './hotReloadTargetState';
import type { HotReloadTimerDeps } from '../hotReload';

export interface ReloadChannelSendDeps {
  readonly transport: ReloadTransport;
  /** Channel target identifier (e.g. profile id); ledger key and receipt targetId verification basis */
  readonly targetId: string;
  readonly files: readonly string[];
  /** File-to-scan-root resolution (unresolvable = null: still sent, grouped under '', not landed in the ledger) */
  resolveRootId(file: string): string | null;
  /** Two-dimensional ledger (optional; without injection, sends happen but nothing is recorded) */
  readonly store?: HotReloadTargetStateStore;
  /** Frozen baseline read port (optional; without injection, applied receipts are not verified and stay unconfirmed) */
  readFileContent?(file: string): Promise<string | null>;
  readonly timers: HotReloadTimerDeps;
  /** Settlement handle set (cleared together with assembly/command disposal) */
  readonly settleHandles: Set<unknown>;
  readonly now: () => number;
  /** The audit five-element "who" (trigger source): watcher-auto / retry / ... */
  readonly source?: string;
}

export interface ReloadChannelSendResult {
  readonly sentCount: number;
  readonly failedCount: number;
}

/** Annotations only append block/timeout reasons to still-unconfirmed records, never touching accepted/applied/failed (same style as the fire path) */
const noteStillUnverified = (
  store: HotReloadTargetStateStore,
  key: HotReloadTargetKey,
  file: string,
  reason: string,
  attempt: number
): void => {
  const current = store.get(key, file);
  if (!current || current.outcome !== 'sent-unverified' || (current.detail ?? '').includes(reason)) {
    return;
  }
  store.record(key, file, 'sent-unverified', {
    detail: [current.detail, reason].filter(Boolean).join(' | '),
    now: current.recordedAt,
    attempt
  });
};

export async function sendFilesViaReloadChannel(deps: ReloadChannelSendDeps): Promise<ReloadChannelSendResult> {
  const { transport, targetId, files, timers, settleHandles, now } = deps;
  const store = deps.store;
  const channelKind = transport.kind;
  const sentAt = now();
  const keyFor = (rootId: string): HotReloadTargetKey => ({ rootId, targetId });
  // The send generation is established at the send moment — before transport.send, per (rootId,targetId,file), one
  // send-initiation record is landed (no attempt = a new send, advancing the generation); afterwards all receipts/annotations/
  // verification settlements bind to that generation for write-back (already-advanced generations get rejected by the ledger).
  const attempts = new Map<string, number>();
  if (store) {
    for (const file of files) {
      const rootId = deps.resolveRootId(file);
      if (rootId === null) {
        continue;
      }
      const initiated = store.record(keyFor(rootId), file, 'sent-unverified', {
        now: sentAt,
        ...(deps.source !== undefined ? { source: deps.source } : {}),
        channel: channelKind
      });
      if (initiated) {
        attempts.set(`${rootId}\n${file}`, initiated.attempt);
      }
    }
  }
  const attemptFor = (rootId: string, file: string): number | undefined => attempts.get(`${rootId}\n${file}`);
  // The frozen baseline read is awaited to completion — the read completes before the send starts, frozen digest = actually sent
  // content (later file changes do not affect this baseline); read failure = no baseline (honestly undefined).
  // KR-AUD-47: the verification window anchors at "the send initiation moment" = when the frozen baseline is done and transport.send is
  // about to start (same semantics as start()'s sentAt on the fire fallback path) — the frozen read's duration must not
  // eat the verification window; the ledger initiation record's recordedAt stays at the accounting moment (before the freeze); the two
  // semantics differ and must not be mixed. The anchor is taken per group inside the group loop, hugging the send (second round).
  const reader = deps.readFileContent;
  const sentDigests = new Map<string, string | undefined>();
  if (reader) {
    await Promise.all(
      files.map(async file => {
        const digest = await Promise.resolve(reader(file))
          .then(content =>
            content === null || content === undefined
              ? undefined
              : createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex')
          )
          .catch(() => undefined);
        sentDigests.set(file, digest);
      })
    );
  }
  const groups = new Map<string, string[]>();
  for (const file of files) {
    const rootId = store ? (deps.resolveRootId(file) ?? '') : '';
    const list = groups.get(rootId) ?? [];
    list.push(file);
    groups.set(rootId, list);
  }
  // HR-STATE-007 send duration anchor: each group's transport.send initiation moment (same anchor as KR-AUD-47);
  // ledger record time minus anchor = that send's duration. null before sending (the baseline-freeze path has no duration).
  let sendAnchor: number | null = null;
  const recordOutcome = (
    rootId: string,
    file: string,
    outcome: HotReloadDeliveryOutcome,
    detail?: string,
    extra?: { sentDigest?: string }
  ): void => {
    if (!store || rootId === '') {
      return;
    }
    const attempt = attemptFor(rootId, file);
    store.record(keyFor(rootId), file, outcome, {
      ...(detail !== undefined ? { detail } : {}),
      // Receipts bind to the send moment's generation for write-back (already-advanced generations get rejected by the ledger); only when there is no generation (no initiation
      // record landed, honestly) is it a bare write
      ...(attempt !== undefined ? { attempt } : {}),
      ...(extra?.sentDigest !== undefined ? { sentDigest: extra.sentDigest } : {}),
      ...(deps.source !== undefined ? { source: deps.source } : {}),
      // HR-STATE-007 send duration: a duration exists only once the send anchor is up (transport.send initiated);
      // the pre-send baseline-freeze ledger record (sendAnchor still null) honestly carries none and does not fake 0
      ...(sendAnchor !== null ? { durationMs: Math.max(0, now() - sendAnchor) } : {}),
      channel: channelKind
    });
  };
  // The frozen digest is carried into the ledger (bound to the generation, not overwriting a promoted outcome or existing detail) —
  // sent/failed/error branches record to the ledger just like accepted/applied; no send-digest blind spot in the ledger
  const noteSentDigest = (rootId: string, file: string): void => {
    if (!store || rootId === '') {
      return;
    }
    const sentDigest = sentDigests.get(file);
    if (sentDigest === undefined) {
      return;
    }
    const current = store.get(keyFor(rootId), file);
    if (current) {
      recordOutcome(rootId, file, current.outcome, undefined, { sentDigest });
    }
  };
  // the baseline freeze records to the ledger immediately (bound to that send generation); whether the receipt arrives does not affect
  // "the sha256 of the content actually sent" entering the ledger; the receipt branches then update outcome each on their own
  for (const [rootId, groupFiles] of groups) {
    if (rootId !== '') {
      for (const file of groupFiles) {
        noteSentDigest(rootId, file);
      }
    }
  }
  // when the verification window expires it settles: still-unconfirmed only annotates the timeout (fakes neither failure nor applied);
  // settlement binds to the owning send generation; if the record has moved generations (a newer send in flight) it stays put; the window anchors to the send
  // initiation point (KR-AUD-47: sendStartedAt taken after the freeze completes; a late response does not push it back)
  const scheduleAppliedSettle = (rootId: string, file: string, anchor: number, attempt: number): void => {
    if (!store || rootId === '') {
      return;
    }
    const handle = timers.set(() => {
      settleHandles.delete(handle);
      const current = store.get(keyFor(rootId), file);
      if (!current || current.attempt !== attempt) {
        return;
      }
      const verdict = settleAppliedStatus(current, {
        deadlineMs: anchor + HOT_RELOAD_APPLIED_SETTLE_MS,
        now
      });
      if (verdict === 'unconfirmed-timeout') {
        noteStillUnverified(
          store,
          keyFor(rootId),
          file,
          `applied 核验超时(${Math.round(HOT_RELOAD_APPLIED_SETTLE_MS / 1000)}s 窗口):保持未确认`,
          attempt
        );
      }
    }, HOT_RELOAD_APPLIED_SETTLE_MS);
    settleHandles.add(handle);
  };
  let sentCount = 0;
  let failedCount = 0;
  await Promise.all(
    [...groups.entries()].map(async ([rootId, groupFiles]) => {
      // KR-AUD-47 round 2: the window anchor sits right at the start of this group's transport.send -- after the freeze, the
      // group splitting / root resolution / frozen-digest ledger write (synchronous but with real cost) do not consume the verification window; in a multi-root
      // batch each group takes its own anchor
      const groupSendStartedAt = now();
      sendAnchor = groupSendStartedAt;
      try {
        await transport.send(
          { rootId, targetId },
          groupFiles,
          receipt => {
          const receiptFiles = receipt.file !== undefined ? [receipt.file] : groupFiles;
          for (const file of receiptFiles) {
            const scheduleUnconfirmedSettle = (): void => {
              const attempt = attemptFor(rootId, file);
              if (attempt !== undefined) {
                scheduleAppliedSettle(rootId, file, groupSendStartedAt, attempt);
              }
            };
            switch (receipt.status) {
              case 'applied': {
                sentCount += 1;
                // a receipt whose explicit targetId does not match the channel target → the whole entry is rejected and honestly left unconfirmed
                if (
                  'targetId' in receipt &&
                  receipt.targetId !== undefined &&
                  receipt.targetId !== targetId
                ) {
                  recordOutcome(
                    rootId,
                    file,
                    'sent-unverified',
                    `回执 targetId(${receipt.targetId})与通道目标(${targetId})不一致:整条拒绝该回执`
                  );
                  scheduleUnconfirmedSettle();
                  break;
                }
                // a self-claimed applied must pass the two-evidence digest check -- it upgrades only when it matches the frozen-at-send
                // sha256 of the sent content; missing digest / mismatch / no baseline stays unconfirmed with an annotation
                if (!reader) {
                  recordOutcome(
                    rootId,
                    file,
                    'sent-unverified',
                    'applied 回执不可信(无内容读取通道,digest 无基准):保持未确认'
                  );
                  scheduleUnconfirmedSettle();
                  break;
                }
                const sentDigest = sentDigests.get(file);
                if (sentDigest === undefined) {
                  recordOutcome(
                    rootId,
                    file,
                    'sent-unverified',
                    'applied 回执不可信(发送时点内容基准不可读):保持未确认'
                  );
                  scheduleUnconfirmedSettle();
                  break;
                }
                noteSentDigest(rootId, file);
                if (receipt.digest !== undefined && receipt.digest === sentDigest) {
                  // RUST-420: the security warning for an authorized non-loopback target is appended via receipt.detail
                  // (no warning = absent by default; the detail string matches the existing one verbatim, zero regression)
                  recordOutcome(
                    rootId,
                    file,
                    'applied',
                    `applied 回执 digest 核验一致(指纹前 12 位 ${sentDigest.slice(0, 12)})` +
                      (receipt.detail !== undefined ? ` | ${receipt.detail}` : '')
                  );
                  break;
                }
                recordOutcome(
                  rootId,
                  file,
                  'sent-unverified',
                  'applied 回执不可信(digest 缺失或与所发内容不符):保持未确认'
                );
                scheduleUnconfirmedSettle();
                break;
              }
              case 'accepted':
                sentCount += 1;
                // KR-AUD-46: accepted semantics aligned with the fire fallback path -- the ledger likewise carries the
                // HOT-003 annotation ("apply still needs verification, still waiting for applied"), not faking a final
                // success; the annotation settlement entry point (noteStillUnverified) is identical on both paths and only accepts
                // sent-unverified; accepted is not scheduled for annotation settlement (the derived state machine uses
                // recordedAt + window to settle an expired accepted as FAILED; both paths share the same semantics)
                // RUST-420: the security warning for an authorized non-loopback target is appended via receipt.detail
                // (no warning = absent by default; the annotation string matches the existing one verbatim, zero regression)
                recordOutcome(
                  rootId,
                  file,
                  'accepted',
                  (receipt.note ?? '回执 accepted:应用仍需核验,仍等 applied(HOT-003)') +
                    (receipt.detail !== undefined ? ` | ${receipt.detail}` : '')
                );
                noteSentDigest(rootId, file);
                break;
              case 'failed':
                failedCount += 1;
                recordOutcome(rootId, file, 'failed', receipt.reason);
                noteSentDigest(rootId, file);
                break;
              case 'sent':
              default:
                sentCount += 1;
                recordOutcome(rootId, file, 'sent-unverified', receipt.detail);
                noteSentDigest(rootId, file);
                scheduleUnconfirmedSettle();
                break;
            }
          }
          },
          // F3 round 3: the digest frozen at send time is sent down with the message (sender_digests); the receiver
          // replies applied only after verifying the applied artifacts; files with an unreadable baseline are left out of the sent field
          new Map(
            [...sentDigests.entries()].filter(
              (entry): entry is [string, string] => entry[1] !== undefined
            )
          )
        );
      } catch (error: unknown) {
        // single-group failure: the whole group is recorded as failed (not faked as unconfirmed), written back bound to the send-time generation.
        // RUST-419: group-level errors are classified into usable error output (endpoint unreachable / certificate / proxy / target
        // restart); the original cause stays in parentheses.
        const reason = formatReloadTransportThrownError(error);
        failedCount += groupFiles.length;
        for (const file of groupFiles) {
          recordOutcome(rootId, file, 'failed', reason);
          noteSentDigest(rootId, file);
        }
      }
    })
  );
  return { sentCount, failedCount };
}
