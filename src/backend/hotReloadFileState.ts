/**
 * Script hot-reload file state machine (IDE-HOT-100): on top of the existing delivery ledger (HOT-001 two-dimensional
 * isolation, HotReloadTargetStateStore = source of truth), it derives a CLEAN/DIRTY/SENT/APPLIED/FAILED lifecycle per
 * (rootId,targetId,file), plus the supplementary RESTART_REQUIRED state for structurally blocked defs (the HOT-005
 * gate; a conservative block, not a failure). State evidence = file content sha256 + the existing accepted/applied
 * receipt protocol (HOT-002/003/004), never file mtime — touch/permission changes without content changes never mark
 * dirty. The ledger is the source of truth, the state machine a derived view; both share the key shape
 * (rootId×targetId×file), with no second identity scheme.
 *
 * Baseline (hash) resolution: the content hash at the most recent APPLIED (the ledger applied record's sentDigest,
 * the IDE-AUD-006 frozen baseline), or the session baseline book's first-seen hash when equal; after applied the
 * baseline rolls forward to the sent hash; the session baseline book keeps the latest applied and the baseline
 * survives the ledger being overwritten by later sends (retry semantics).
 *
 * Semantics red line: accepted only annotates and never promotes to APPLIED early (HOT-003: applying still needs
 * verification); a receipt timeout keeps unconfirmed semantics and honestly marks FAILED (detail notes
 * unconfirmed/timeout), never pretending applied; after FAILED, re-editing the file = a new edit back to DIRTY, resendable.
 */

import { createHash } from 'crypto';

import { settleAppliedStatus, type AppliedSettleStatus } from './hotReloadAppliedCheck';
import { formatHotReloadErrorReason } from './hotReloadErrorReason';
import {
  buildHotReloadTargetKeyId,
  HOT_RELOAD_TARGET_KEY_SEPARATOR,
  type HotReloadDeliveryRecord,
  type HotReloadTargetKey,
  type HotReloadTargetStateStore
} from './hotReloadTargetState';

/** Six phases: unmodified / edited-but-unreloaded / dispatched-pending-ack / took-effect / reload-failed / restart-advised */
export type HotReloadFileLifecycleState =
  | 'CLEAN'
  | 'DIRTY'
  | 'SENT'
  | 'APPLIED'
  | 'FAILED'
  | 'RESTART_REQUIRED';

/**
 * HR-STATE-002: the four hashes each mind their own job, never mixed (each is an independent fact coming only from
 * its own source of truth; a missing one is honestly undefined, never substituted by another):
 * - lastRequestedHash: content sha256 of the most recent send request (ledger sentDigest, the IDE-AUD-006 frozen
 *   baseline at send time). It only says "what was sent", not whether the server took it — sent != accepted;
 * - lastAcceptedHash: content sha256 most recently receipted as accepted (an accepted receipt confirms the server
 *   took that content; applied implies accepted, so applied counts too). sent-unverified/failed/timeout = honestly
 *   undefined, never passing the request hash off as an accepted hash;
 * - lastVerifiedAppliedHash: content sha256 most recently verified as applied (assigned only after
 *   verifyAppliedReceipt passes with both proofs). **The session baseline book's first-seen hash (a clean start
 *   never applied) is not in this list**, never pretending "verified applied" — that is baseline semantics, not verification;
 * - currentDiskHash: sha256 of current disk content (read live). Unrelated to sending — disk can change again
 *   after a send; verifying receipts with it = mixing (the opposite of the IDE-AUD-006 red line; receipt verification
 *   uses only the frozen baseline).
 */
export interface HotReloadHashSet {
  readonly lastRequestedHash?: string;
  readonly lastAcceptedHash?: string;
  readonly lastVerifiedAppliedHash?: string;
  readonly currentDiskHash?: string;
}

/** State view for one (rootId,targetId,file): state + decision evidence + pass-through ledger details */
export interface HotReloadFileStateView {
  /** File the state belongs to (absolute path, for filtering / badge rendering) */
  file: string;
  state: HotReloadFileLifecycleState;
  /** Current content sha256 (when readable); undefined = unreadable / missing */
  currentDigest?: string;
  /** Baseline hash (hash sent at the most recent APPLIED, or the session baseline book's first-seen hash) */
  baselineDigest?: string;
  /** HR-STATE-002: four-hash distinguished projection (each minding its own job, never mixed; always derived with the view) */
  hashSet: HotReloadHashSet;
  /** Most recent delivery detail (pass-through from the ledger, unmodified) */
  detail?: string;
  /** Most recent delivery time (ledger recordedAt pass-through, injected clock, ms; rendered as a time by the presentation) */
  updatedAt?: number;
  /** Most recent delivery generation (IDE-AUD-005) */
  attempt?: number;
  /** FAILED reason (delivery-failure detail or an unconfirmed/timeout note); RESTART_REQUIRED carries the block reason */
  reason?: string;
  /** SENT annotation (accepted arrived but still awaiting applied, HOT-003 semantics) */
  annotation?: string;
}

/** Content sha256 (UTF-8 hex; the stock node:crypto primitive, same source as applied verification / def fingerprints) */
export const sha256Hex = (content: string): string =>
  createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');

/**
 * HR-STATE-002 four-hash distinguished projection (pure): values come only from each one's own source of truth — the
 * request hash takes the ledger sentDigest (frozen baseline); the accepted hash takes the same value but only when a receipt
 * promotes to accepted/applied; the verified hash only when settle=applied (both proofs pass); the disk hash takes the live read. The session
 * baseline book's first-seen hash never enters lastVerifiedAppliedHash (baseline semantics != verification semantics, never mixed).
 */
export function deriveHotReloadHashSet(input: {
  record: HotReloadDeliveryRecord | undefined;
  currentDigest: string | undefined;
  /** settleAppliedStatus=applied (two-proof verification passed) */
  verifiedApplied: boolean;
}): HotReloadHashSet {
  const sentDigest = input.record?.sentDigest;
  const set: { -readonly [K in keyof HotReloadHashSet]: HotReloadHashSet[K] } = {};
  if (sentDigest !== undefined) {
    set.lastRequestedHash = sentDigest;
  }
  if (
    sentDigest !== undefined &&
    (input.record?.outcome === 'accepted' || input.record?.outcome === 'applied')
  ) {
    set.lastAcceptedHash = sentDigest;
  }
  if (input.verifiedApplied && sentDigest !== undefined) {
    set.lastVerifiedAppliedHash = sentDigest;
  }
  if (input.currentDigest !== undefined) {
    set.currentDiskHash = input.currentDigest;
  }
  return set;
}

/**
 * Pure derived state table (class methods read the ledger, compute settle, and land results here): a structurally
 * blocked def comes first (conservative blocking outranks every delivery state); with no ledger record, judge by baseline
 * CLEAN/DIRTY; with a record, settle it — content diverging again after applied = new DIRTY; failed honestly stays FAILED
 * (re-editing = a new edit back to DIRTY); timeout-unconfirmed honestly stays FAILED and never pretends applied; pending
 * within the window is always SENT (accepted is only an annotation).
 *
 * HR-STATE-003 applied source discipline: applied is assigned from exactly two legitimate sources — (a) a trusted
 * applied receipt (settle=applied, digest two-proof); (b) an engine state query matching the frozen send-time hash
 * (engineAppliedDigest === record.sentDigest). The two are a source union (not a veto): with a trusted receipt, the
 * receipt rules (engine mismatch only annotates, never overturns); with no trusted receipt but engine authority
 * confirming that content was applied, assign applied from the engine side. No engine query = no basis to judge;
 * never assign applied from thin air (the same honesty discipline as timeout not pretending applied). Once either
 * source confirms applied, content diverging again = new DIRTY (old version applied and disk modified again).
 */
export function deriveHotReloadFileState(input: {
  record: HotReloadDeliveryRecord | undefined;
  file: string;
  currentDigest: string | undefined;
  baselineDigest: string | undefined;
  restartRequired: boolean;
  /** settleAppliedStatus settlement; not involved when record is empty (the no-record branch runs first) */
  settle: AppliedSettleStatus;
  /**
   * Engine state query result (HR-STATE-003 second source): the engine-side authoritative applied digest.
   * undefined = no engine state evidence (production today has receipt evidence only; the /status polling
   * surface still belongs to HR-AUDIT-010); given and equal to record.sentDigest = engine confirms applied.
   */
  engineAppliedDigest?: string;
}): HotReloadFileStateView {
  const { record, file, currentDigest, baselineDigest, restartRequired, settle, engineAppliedDigest } = input;
  // Engine state query matches the frozen send-time hash: the engine authoritatively confirms applied (second source).
  const engineConfirmsApplied =
    engineAppliedDigest !== undefined &&
    record?.sentDigest !== undefined &&
    engineAppliedDigest === record.sentDigest;
  const view: HotReloadFileStateView = {
    file,
    state: 'CLEAN',
    hashSet: deriveHotReloadHashSet({
      record,
      currentDigest,
      verifiedApplied: settle === 'applied' || engineConfirmsApplied
    })
  };
  if (currentDigest !== undefined) {
    view.currentDigest = currentDigest;
  }
  if (baselineDigest !== undefined) {
    view.baselineDigest = baselineDigest;
  }
  if (record !== undefined) {
    view.attempt = record.attempt;
    // recordedAt is the ledger record's mandatory timestamp (injected clock), always present: passed through for the presentation to render
    // as a time, same rule as detail (only an absent field means "this fact is unavailable"; time is not in that class)
    view.updatedAt = record.recordedAt;
    if (record.detail !== undefined) {
      view.detail = record.detail;
    }
  }
  // HR-STATE-005 unreadable file (deleted / moved / renamed) = ghost: nothing to judge, nothing pending to
  // send, never pretending a live state (APPLIED/SENT/FAILED/RESTART_REQUIRED all imply an existing
  // file) — honestly CLEAN + annotation, so the old UI no longer fakes success. Same rule as the unreadable no-record branch
  // ("no basis to judge, honestly CLEAN"). hashSet still projects from the source of truth (delivery
  // history is fact, not erased because the file vanished; HR-STATE-002 keeps each hash in its lane).
  if (currentDigest === undefined) {
    view.state = 'CLEAN';
    view.annotation = '文件不可读(已删除/移走/改名):热更状态不跟踪,无待办;交付史保留在台账';
    return view;
  }
  // A structural def change is blocked by the HOT-005 gate: normal reload does not send it; apply after restarting the process.
  // It is a conservative block, not a failure; colored separately, never mixed with FAILED.
  if (restartRequired) {
    view.state = 'RESTART_REQUIRED';
    // HR-STATE-010: restart-required reasons get an actionable label (the message already embeds the action; no extra advice stacked on)
    view.reason = formatHotReloadErrorReason('结构性 def 变更,普通 reload 被拦,需重启进程后再应用');
    return view;
  }
  if (record === undefined) {
    // Never sent: content matching the baseline = CLEAN, diverging = DIRTY. Unreadable content (file missing /
    // unreadable) with no ledger record = no basis to judge; honestly CLEAN (nothing pending, no guessing dirty).
    view.state =
      currentDigest === undefined || currentDigest === baselineDigest ? 'CLEAN' : 'DIRTY';
    return view;
  }
  if (settle === 'applied') {
    // Applied verified (trusted receipt): baseline = sent hash (IDE-AUD-006 frozen baseline); content diverging
    // again = a new divergence (old version applied and disk changed again = DIRTY). An engine query mismatch is an honest
    // annotation under the source union (the receipt remains the legitimate source, no overturning), so the presentation knows the engine side awaits verification.
    view.state = currentDigest !== undefined && currentDigest !== baselineDigest ? 'DIRTY' : 'APPLIED';
    if (
      engineAppliedDigest !== undefined &&
      record?.sentDigest !== undefined &&
      engineAppliedDigest !== record.sentDigest
    ) {
      view.annotation = `引擎状态查询显示已应用其他内容(引擎 ${engineAppliedDigest.slice(0, 12)}… ≠ 所发 ${record.sentDigest.slice(0, 12)}…):以回执 applied 为准,引擎侧待核`;
    }
    return view;
  }
  if (engineConfirmsApplied) {
    // HR-STATE-003 second source: no trusted applied receipt (receipt lost / accepted only), but the engine
    // state query matches the sent frozen hash = engine authority applied; assign applied from the engine side (never
    // passing it off as a receipt; the source is annotated honestly); disk changing again after the match = new DIRTY (old version applied and disk changed again).
    view.state =
      currentDigest !== undefined && currentDigest !== record?.sentDigest ? 'DIRTY' : 'APPLIED';
    view.annotation = '引擎状态查询与所发 hash 一致:已应用(无 applied 回执,凭引擎侧权威)';
    return view;
  }
  if (settle === 'failed') {
    // Delivery failed: content still equal to the failed sent content = honestly stays FAILED; content changed again = a new edit
    // back to DIRTY and resendable (FAILED──file changed──▶DIRTY)
    if (record.sentDigest !== undefined && currentDigest !== undefined && currentDigest !== record.sentDigest) {
      view.state = 'DIRTY';
      return view;
    }
    view.state = 'FAILED';
    // HR-STATE-010: failure reason mapped through the seven actionable categories (unknown passes through as-is; no guessing a category)
    view.reason = formatHotReloadErrorReason(record.detail ?? '投递失败');
    return view;
  }
  if (settle === 'unconfirmed-timeout') {
    // Receipt timeout: keeps unconfirmed semantics, honestly marked FAILED, never pretending applied; content changed again = new edit back to DIRTY
    if (record.sentDigest !== undefined && currentDigest !== undefined && currentDigest !== record.sentDigest) {
      view.state = 'DIRTY';
      return view;
    }
    view.state = 'FAILED';
    view.reason = `applied 核验超时:保持未确认,不确认已生效${record.detail !== undefined ? `(${record.detail})` : ''}`;
    return view;
  }
  // Pending within the window (sent-unverified/accepted): sent, awaiting receipt. accepted only
  // annotates and never promotes to APPLIED early (HOT-003 semantics); still waiting for applied or timeout.
  view.state = 'SENT';
  if (record.outcome === 'accepted') {
    view.annotation = record.detail ?? '回执 accepted:应用仍需核验,仍等 applied';
  }
  return view;
}

export interface HotReloadFileStateMachineDeps {
  /** Injected clock (same source for timeout settlement / logging) */
  now(): number;
  /** Applied verification timeout window ms (same value as HOT_RELOAD_APPLIED_SETTLE_MS) */
  timeoutWindowMs: number;
  /**
   * HR-STATE-003 second source: engine-side authoritative applied digest query (by target + file).
   * Not provided = no engine state evidence (production today has receipt evidence only; the /status
   * polling surface still belongs to HR-AUDIT-010); the state machine falls back to trusted-receipt sources only.
   */
  engineAppliedDigestFor?(key: HotReloadTargetKey, file: string): string | undefined;
}

/**
 * File hot-reload state machine: session baseline book + structural def block set + derived views. The ledger
 * (HotReloadTargetStateStore) is the source of truth; this class only derives lifecycle states on top of it,
 * same key shape (rootId×targetId×file), no separate identity.
 *
 * HR-STATE-004 partition = (workspaceId,rootId,targetId,uri), four dimensions: rootId is the workspace root dir path, file the
 * uri's fsPath absolute path (both in the key); workspaceId is covered by the pure in-memory ledger / baseline book's process
 * isolation (one extension host per window, no shared persistence layer across windows, so no key needed). The state machine is
 * thus naturally isolated — after a target switch the new target is an independent record; the old target's applied green is never reused (the baseline book is keyed, nothing crosses targets).
 *
 * HR-STATE-005 unreadable file (deleted / moved / renamed) = ghost rule: unreadable content = file gone (same criterion as
 * HR-WATCH-003/007 "unreadable = deleted"); the derived view never pretends a live state (APPLIED/SENT/FAILED/
 * RESTART_REQUIRED all imply an existing file); honestly CLEAN + annotation, no fake success in the old UI. Tombstone
 * cleanup = the structural gate block marker clears with the ghost (a regenerated file inherits no old gate); ledger records /
 * session baselines are kept (delivery history is the source of truth; comparing the regeneration against the old baseline
 * judges accurately). hashSet still projects from the source of truth, never erasing history because a
 * file vanished.
 */
export class HotReloadFileStateMachine {
  private readonly deps: HotReloadFileStateMachineDeps;
  /** Session baseline book: rootId::targetId::file -> hash sent at the most recent applied (or first-seen hash) */
  private readonly baselines = new Map<string, string>();
  /** Structural def block set: rootId::targetId::file -> block reason (written by the HOT-005 gate) */
  private readonly restartReasons = new Map<string, string[]>();

  constructor(deps: HotReloadFileStateMachineDeps) {
    this.deps = deps;
  }

  private keyOf(key: HotReloadTargetKey, file: string): string {
    return `${buildHotReloadTargetKeyId(key)}${HOT_RELOAD_TARGET_KEY_SEPARATOR}${file}`;
  }

  /** Split the rootId::targetId::file key back into (rootId,targetId); file paths may contain ::, so split from the head twice */
  private splitKeyId(keyId: string): HotReloadTargetKey | null {
    const sep = HOT_RELOAD_TARGET_KEY_SEPARATOR;
    const first = keyId.indexOf(sep);
    if (first < 0) {
      return null;
    }
    const second = keyId.indexOf(sep, first + sep.length);
    if (second < 0) {
      return null;
    }
    return { rootId: keyId.slice(0, first), targetId: keyId.slice(first + sep.length, second) };
  }

  /**
   * Baseline resolution: the sent hash of the most recent APPLIED wins (the ledger applied record's
   * sentDigest); otherwise the session baseline book (first-seen, or the old applied overwritten by later
   * sends); neither = undefined (no baseline).
   */
  resolveBaseline(
    ledger: HotReloadTargetStateStore,
    key: HotReloadTargetKey,
    file: string
  ): string | undefined {
    const record = ledger.get(key, file);
    if (record?.outcome === 'applied' && record.sentDigest !== undefined) {
      return record.sentDigest;
    }
    return this.baselines.get(this.keyOf(key, file));
  }

  /**
   * Derives one file's lifecycle state. currentContent = current file content (caller reads and passes it in;
   * unreadable = undefined); inside the state machine only content is hashed — mtime never participates in judging.
   * Side effects are limited to session-book upkeep: an applied record rolls the baseline to the sent hash; a
   * first-seen file with no record registers its current content hash as the session baseline (the file starts clean).
   */
  derive(
    ledger: HotReloadTargetStateStore,
    key: HotReloadTargetKey,
    file: string,
    currentContent: string | undefined
  ): HotReloadFileStateView {
    const record = ledger.get(key, file);
    const currentDigest = currentContent === undefined ? undefined : sha256Hex(currentContent);
    const keyId = this.keyOf(key, file);
    // HR-STATE-005 tombstone: unreadable file (deleted / moved / renamed) = ghost; the structural gate
    // block marker clears with it — a regenerated file inherits no old gate (otherwise a healthily regenerated file gets
    // wrongly blocked by a stale RESTART_REQUIRED, faking a restart requirement). Ledger records / session baselines are kept: delivery
    // history is the source of truth; comparing the regeneration against the old baseline judges accurately (same content back to CLEAN, different content to DIRTY),
    // Derived view is already CLEAN per the ghost criterion (pure-function branch); do not fake a success display.
    if (currentContent === undefined) {
      this.restartReasons.delete(keyId);
    }
    // HR-STATE-003: engine authority has applied the digest (second source); counts only if it matches the sent frozen hash
    const engineAppliedDigest = this.deps.engineAppliedDigestFor?.(key, file);
    const engineConfirmsApplied =
      engineAppliedDigest !== undefined &&
      record?.sentDigest !== undefined &&
      engineAppliedDigest === record.sentDigest;
    let baseline = this.resolveBaseline(ledger, key, file);
    if (record?.outcome === 'applied' && record.sentDigest !== undefined) {
      // Baseline roll-forward: applied means baseline = sent hash (design §3.2), recorded into the session ledger,
      // so later retries overwriting the ledger do not lose the baseline
      baseline = record.sentDigest;
      this.baselines.set(keyId, record.sentDigest);
    } else if (engineConfirmsApplied && record.sentDigest !== undefined) {
      // Engine query confirms applied: baseline rolls to the sent hash by the same criterion (trusted receipt and engine authority
      // agree on the baseline/verification criterion; no divergence by source)
      baseline = record.sentDigest;
      this.baselines.set(keyId, record.sentDigest);
    } else if (record === undefined && baseline === undefined && currentDigest !== undefined) {
      // First-seen registration: first appearance in the session baseline ledger; current content is the baseline (the file starts CLEAN)
      baseline = currentDigest;
      this.baselines.set(keyId, currentDigest);
    }
    const restartRequired = this.restartReasons.has(keyId);
    // Timeout settlement: deadline = send time (recordedAt keeps the send moment across generation write-backs) + window;
    // settle does not participate without a record (no-record branch runs first); placeholder values never enter the judgment
    const settle =
      record === undefined
        ? 'pending'
        : settleAppliedStatus(record, {
            deadlineMs: record.recordedAt + this.deps.timeoutWindowMs,
            now: this.deps.now
          });
    return deriveHotReloadFileState({
      record,
      file,
      currentDigest,
      baselineDigest: baseline,
      restartRequired,
      settle,
      // HR-STATE-003: engine authority has applied the digest (when present it joins the applied decision as a second source)
      engineAppliedDigest
    });
  }

  /** Structural def interception (written by the HOT-005 gate): this batch of files is marked RESTART_REQUIRED for presentation */
  markRestartRequired(key: HotReloadTargetKey, files: readonly string[], reasons: readonly string[]): void {
    for (const file of files) {
      this.restartReasons.set(this.keyOf(key, file), [...reasons]);
    }
  }

  /** Lift interception (after restart/manual confirmation): the file falls back to the lifecycle state matching its delivery facts */
  clearRestartRequired(key: HotReloadTargetKey, files: readonly string[]): void {
    for (const file of files) {
      this.restartReasons.delete(this.keyOf(key, file));
    }
  }

  /** Intercepted file list (under this target, in write order) */
  restartRequiredFiles(key: HotReloadTargetKey): string[] {
    const prefix = `${buildHotReloadTargetKeyId(key)}${HOT_RELOAD_TARGET_KEY_SEPARATOR}`;
    return [...this.restartReasons.entries()]
      .filter(([keyId]) => keyId.startsWith(prefix))
      .map(([keyId]) => keyId.slice(prefix.length));
  }

  /** Known key set (filter/badge candidates): ledger records ∪ session baseline ledger ∪ intercepted set; same-shaped keys get no separate identity */
  knownKeys(ledger: HotReloadTargetStateStore): HotReloadTargetKey[] {
    const keys = new Map<string, HotReloadTargetKey>();
    for (const key of ledger.targetsWithRecords()) {
      keys.set(buildHotReloadTargetKeyId(key), key);
    }
    for (const keyId of this.baselines.keys()) {
      const key = this.splitKeyId(keyId);
      if (key) {
        keys.set(buildHotReloadTargetKeyId(key), key);
      }
    }
    for (const keyId of this.restartReasons.keys()) {
      const key = this.splitKeyId(keyId);
      if (key) {
        keys.set(buildHotReloadTargetKeyId(key), key);
      }
    }
    return [...keys.values()].sort((a, b) =>
      `${a.rootId}::${a.targetId}`.localeCompare(`${b.rootId}::${b.targetId}`)
    );
  }

  /**
   * Filter by status (presents "which changed but not yet reloaded" = the DIRTY∪SENT filter view).
   * Candidates = ledger records under this target ∪ names in the session baseline ledger ∪ intercepted files — a three-way union;
   * missing one means leaks; derive each then filter by the status set. readContent unreadable = undefined
   * (derivation takes the unreadable branch).
   */
  async filesByState(
    ledger: HotReloadTargetStateStore,
    key: HotReloadTargetKey,
    states: readonly HotReloadFileLifecycleState[],
    readContent: (file: string) => string | undefined | Promise<string | undefined>
  ): Promise<HotReloadFileStateView[]> {
    const keyIdPrefix = `${buildHotReloadTargetKeyId(key)}${HOT_RELOAD_TARGET_KEY_SEPARATOR}`;
    const files = new Set<string>(ledger.files(key));
    for (const keyId of this.baselines.keys()) {
      if (keyId.startsWith(keyIdPrefix)) {
        files.add(keyId.slice(keyIdPrefix.length));
      }
    }
    for (const file of this.restartRequiredFiles(key)) {
      files.add(file);
    }
    const wanted = new Set<HotReloadFileLifecycleState>(states);
    const views: HotReloadFileStateView[] = [];
    for (const file of files) {
      const view = this.derive(ledger, key, file, await readContent(file));
      if (wanted.has(view.state)) {
        views.push(view);
      }
    }
    return views.sort((a, b) => a.file.localeCompare(b.file));
  }
}

/** Severity order (badge aggregation "worst wins"): CLEAN lightest, RESTART_REQUIRED heaviest */
export const HOT_RELOAD_STATE_SEVERITY: Record<HotReloadFileLifecycleState, number> = {
  CLEAN: 0,
  APPLIED: 1,
  SENT: 2,
  DIRTY: 3,
  FAILED: 4,
  RESTART_REQUIRED: 5
};

/** Cross-target aggregation: one file has a status per target; the file tree badge presents the heaviest */
export function worstHotReloadState(states: readonly HotReloadFileLifecycleState[]): HotReloadFileLifecycleState {
  let worst: HotReloadFileLifecycleState = 'CLEAN';
  for (const state of states) {
    if (HOT_RELOAD_STATE_SEVERITY[state] > HOT_RELOAD_STATE_SEVERITY[worst]) {
      worst = state;
    }
  }
  return worst;
}

/**
 * Attention set: "which changed but not yet reloaded" = the DIRTY ∪ SENT filter view (design §3.4).
 * FAILED/RESTART_REQUIRED each have dedicated command surfaces; they are not mixed into this filter.
 */
export const HOT_RELOAD_ATTENTION_STATES: readonly HotReloadFileLifecycleState[] = ['DIRTY', 'SENT'];

/** File tree badge face: CLEAN has no badge; the rest colored per design §3.4 (DIRTY orange/SENT blue/APPLIED green/FAILED red/RESTART purple) */
export const HOT_RELOAD_STATE_FACES: Record<
  HotReloadFileLifecycleState,
  { badge: string; color: string; tooltip: string } | undefined
> = {
  CLEAN: undefined,
  DIRTY: { badge: 'D', color: 'charts.orange', tooltip: '已修改未重载' },
  SENT: { badge: 'S', color: 'charts.blue', tooltip: '已发送待回执' },
  APPLIED: { badge: 'A', color: 'charts.green', tooltip: '已重载生效' },
  FAILED: { badge: 'F', color: 'charts.red', tooltip: '重载失败' },
  RESTART_REQUIRED: { badge: 'R', color: 'charts.purple', tooltip: '结构性 def 变更,需重启进程' }
};
