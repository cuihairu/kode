/**
 * The .def Hash/Digest three-path face (book docs/kode2/KODE_2_COMPLETE_TODO.md section 19, the delegation
 * sheet HR-PR-03's criteria): the transport ok / accepted / applied three acceptance verdicts + the client .def
 * content hash + engine Digest negotiation staked out, reusing HR-PR-02's (tempEdit) receipt chain for echo.
 *
 * Iron laws (book section 19.1 HTTP success classification / section 19.4 security constraints):
 * - transport_success ≠ accepted ≠ applied; all three layers evidence independently and never impersonate each other;
 * - applied trusts only the engine's explicit receipt (evidence === 'confirmed'); unknown and
 *   denied are always false — unknown means false, no guessing, no escalating, no green display;
 * - the client hash uses only the ready-made primitive (node:crypto sha256); no homemade hashing;
 * - the engine Digest algorithm has zero evidence in this repo (HR-AUDIT-008; the only sha256 is in
 *   logHub.ts's log dedup): the negotiation interface always returns algorithm='unknown' / negotiated=false;
 *   an unknown algorithm is forbidden from comparing against the client hash; the engine's algorithm is never guessed;
 * - .def / types.xml / entities.xml must not auto-apply by default (book section 19.4's security constraint);
 *   this module only does fingerprinting and verdicts, never providing any ".def hot-reloaded" conclusion face.
 * Pure logic, zero vscode; unit cases drive it directly; execution orchestration stays with hotReloadTempEdit.ts.
 */

import { createHash } from 'crypto';

import type { TempEditReloadOutcome } from './hotReloadTempEdit';

/** The client .def content hash: sha256 hex (a ready-made primitive; homemade forbidden) */
export interface DefContentHash {
  /** Always 'sha256': the repo's existing primitive (logHub.ts's same node:crypto source) */
  readonly algorithm: 'sha256';
  /** The raw content's UTF-8 byte digest, 64-char lowercase hex */
  readonly digest: string;
  /** The digest's input byte count (for echo/log reconciliation; never part of the verdict) */
  readonly byteLength: number;
}

/**
 * The client .def content hash (pure function): UTF-8 sha256 over the given raw text.
 * Boundary statement: this is the **client's raw-content fingerprint** — BOM/line-ending normalization and the
 * engine-side canonical form are all unknown (HR-AUDIT-008), so this hash serves local reconciliation only (change
 * detection/lastRequestedHash and the like) and must not compare against any engine digest before Digest negotiation succeeds.
 */
export function hashDefContent(content: string): DefContentHash {
  const bytes = Buffer.from(content, 'utf8');
  const digest = createHash('sha256').update(bytes).digest('hex');
  return { algorithm: 'sha256', digest, byteLength: bytes.byteLength };
}

/** One evidence item's state: confirmed = an explicit receipt; denied = an explicit denial; unknown = no evidence (the default) */
export type ReceiptEvidence = 'confirmed' | 'denied' | 'unknown';

/** The three-path verdict's input: the transport receipt + optional accepted/applied evidence (omitted = unknown) */
export interface ThreePathInput {
  /** The transport layer's receipt is available (HTTP 2xx / the quick-action channel confirming execution) */
  readonly transportOk: boolean;
  /** The server's "accepted" evidence; no receipt field means unknown, never guessed */
  readonly accepted?: ReceiptEvidence;
  /** The engine's "applied" evidence; only the engine's explicit receipt may be confirmed */
  readonly applied?: ReceiptEvidence;
}

/** The three-path verdict result (book section 19.1: transport_success ≠ accepted ≠ applied) */
export interface ThreePathVerdict {
  /** The transport layer: a receipt available (or upper-layer evidence proving transport succeeded) */
  readonly transportOk: boolean;
  /** The accepted verdict: true only when confirmed */
  readonly accepted: boolean;
  /** The applied verdict: true only when confirmed; unknown/denied always false */
  readonly applied: boolean;
  /** The accepted/applied raw evidence states (echo/log same-source; the unknown information is never lost) */
  readonly acceptedState: ReceiptEvidence;
  readonly appliedState: ReceiptEvidence;
  /** The highest path reached: applied > accepted-unverified > sent-unverified > transport-failed */
  readonly path: 'applied' | 'accepted-unverified' | 'sent-unverified' | 'transport-failed';
  /** The result in one sentence (echo/details same-source) */
  readonly detail: string;
}

const normalizeEvidence = (value: ReceiptEvidence | undefined): ReceiptEvidence =>
  value === 'confirmed' || value === 'denied' ? value : 'unknown';

/**
 * The three-path acceptance verdict (pure function):
 * - accepted=true only when the accepted evidence is confirmed;
 * - applied=true only when the applied evidence is confirmed — unknown means false; this is the runtime gate of
 *   the iron law "unknown never lies about applied";
 * - accepted/applied's confirmed receipts themselves prove transport succeeded (transportOk rises to true):
 *   if the server/engine can return a receipt, transport necessarily succeeded;
 * - when applied=true but accepted=unknown, accepted still honestly reports false (missing evidence is never
 *   backfilled by higher-layer evidence; each path evidences independently).
 */
export function classifyThreePath(input: ThreePathInput): ThreePathVerdict {
  const acceptedState = normalizeEvidence(input.accepted);
  const appliedState = normalizeEvidence(input.applied);
  const accepted = acceptedState === 'confirmed';
  const applied = appliedState === 'confirmed';
  const transportOk = input.transportOk || accepted || applied;

  if (!transportOk) {
    return {
      transportOk,
      accepted,
      applied,
      acceptedState,
      appliedState,
      path: 'transport-failed',
      detail: '传输失败:请求未送达或通道未确认,不进入 accepted/applied 判定'
    };
  }
  if (applied) {
    return {
      transportOk,
      accepted,
      applied,
      acceptedState,
      appliedState,
      path: 'applied',
      detail: '引擎明确回执已应用(applied=confirmed),接受判定以此为准'
    };
  }
  if (accepted) {
    return {
      transportOk,
      accepted,
      applied,
      acceptedState,
      appliedState,
      path: 'accepted-unverified',
      detail: '服务端已接受(accepted=confirmed),引擎是否 applied 未知,不显示「已热更新」'
    };
  }
  return {
    transportOk,
    accepted,
    applied,
    acceptedState,
    appliedState,
    path: 'sent-unverified',
    detail: '已发送(未确认):传输回执可用,accepted/applied 均无证据,不显示「已热更新」'
  };
}

/**
 * The engine Digest negotiation (delegation item 3: unknown is labeled unknown, never guessed).
 * C-18's evidence landing: the engine EntityDef::md5() algorithm is now canonically derived (kbengine 732b389,
 * entitydef.cpp/scriptdef_module.cpp/datatype.cpp/property.cpp/method.cpp mirrored byte by byte); the engine
 * Digest algorithm is **md5** (uppercase 32-hex output, md5.cpp:65-72).
 * The only entry for computing the engine-format MD5 on the client side is the Rust authoritative implementation
 * (computeDefMd5InRust); negotiation completes by passing that result in. When Rust is unavailable (no gate/failure),
 * negotiation degrades to unknown — unknown never participates in comparison, no guessing, never guessing the
 * engine's algorithm on its behalf.
 *
 * HR-AUDIT-008's old conclusion (zero in-repo evidence for the engine Digest algorithm) has been overturned by
 * C-18: the md5 algorithm now has in-repo evidence (canonical derivation + RFC1321 vectors + platform md5 parity +
 * hand-derived anchors). The unknown constant stays as the degradation sentinel and is not deleted (historical echo/tests same-source).
 */
export const ENGINE_DIGEST_ALGORITHM = 'unknown' as const;
/** C-18: the engine EntityDef::md5()'s actual algorithm */
export const ENGINE_DIGEST_ALGORITHM_MD5 = 'md5' as const;

export interface DefDigestHandshake {
  /** 'md5' (C-18 proved the engine algorithm) or 'unknown' (Rust unavailable, degraded) */
  readonly algorithm: typeof ENGINE_DIGEST_ALGORITHM | typeof ENGINE_DIGEST_ALGORITHM_MD5;
  /** true = negotiated a known algorithm (md5); false = not negotiated (unknown) */
  readonly negotiated: boolean;
  /** When md5 negotiation succeeds, carries the engine-format composite digest (recomputed on the client via Rust) */
  readonly digest?: string;
  /** The boundary statement (echo/log same-source) */
  readonly reason: string;
}

/**
 * The Digest negotiation entry: passing the engine-format MD5 the client recomputed via Rust (computeDefMd5InRust's
 * md5 field) negotiates md5/negotiated; omitted (not passed or Rust unavailable) falls back to
 * unknown/not-negotiated — no speculative matching of any kind.
 */
export function negotiateEngineDigest(engineMd5?: string): DefDigestHandshake {
  if (engineMd5 && engineMd5.length === 32) {
    return {
      algorithm: ENGINE_DIGEST_ALGORITHM_MD5,
      negotiated: true,
      digest: engineMd5,
      reason: '引擎 Digest 算法 md5(C-18:EntityDef::md5() 规范推导);客户端经 Rust 重算'
    };
  }
  return {
    algorithm: ENGINE_DIGEST_ALGORITHM,
    negotiated: false,
    reason:
      '引擎 Digest 算法 unknown(HR-AUDIT-008 原审计无证据;C-18 已规范推导 md5,但 Rust 重算不可用);Digest 协商未执行,客户端 hash 不与引擎摘要比对'
  };
}

/** The engine digest comparison request: comparable is always false before the algorithm is negotiated */
export interface DigestComparison {
  /** Always false: the client's raw-text sha256 and the engine's composite MD5 are different inputs/different algorithms; cross-category comparisons never happen */
  readonly comparable: false;
  readonly reason: string;
}

/**
 * The engine digest comparison gate: an unknown algorithm is always refused comparison; even with md5 negotiated, the
 * client's hashDefContent is the **raw text's sha256**, while the engine's composite MD5 is a different algorithm/different
 * input (a structured byte stream) — cross-category comparisons never happen, preventing the client's sha256 from posing as
 * the engine Digest and producing the false verdict "content matches/applied". Engine<->engine md5 parity lives outside the
 * compare face (runtime receipt vs local recompute, see hotReloadRevisionEvidence's evidence book).
 */
export function compareEngineDigest(
  handshake: DefDigestHandshake,
  _clientHash: DefContentHash
): DigestComparison {
  if (handshake.algorithm === 'unknown' || !handshake.negotiated) {
    return {
      comparable: false,
      reason: `Digest 算法 ${handshake.algorithm} 未协商,拒绝比对客户端 hash(不猜引擎算法)`
    };
  }
  return {
    comparable: false,
    reason: `Digest 算法 ${handshake.algorithm} 已协商,但客户端原文 hash(sha256)与引擎复合摘要(${handshake.algorithm})不同算法/不同输入,拒绝比对`
  };
}

/**
 * The HR-PR-02 receipt chain hookup (delegation item 4): maps tempEdit's outcome (already echoed via the
 * output + problems channels) into the three-path verdict. The mapping criteria:
 * - phase='sent-unverified': transport ok, accepted/applied taken from external evidence (omitted =
 *   unknown) — exactly HR-PR-02's "sent (unconfirmed)" semantics made three-path;
 * - the other phases (read/write/restore/channel failure): transportOk=false;
 * - applied still trusts only the engine's explicit receipt; this mapping itself never produces confirmed.
 */
export function verdictFromTempEditOutcome(
  outcome: TempEditReloadOutcome,
  receipt?: { readonly accepted?: ReceiptEvidence; readonly applied?: ReceiptEvidence }
): ThreePathVerdict {
  return classifyThreePath({
    transportOk: outcome.phase === 'sent-unverified' && outcome.transportOk,
    accepted: receipt?.accepted,
    applied: receipt?.applied
  });
}

/** The three-path echo lines (reusing HR-PR-02's symbol criteria: ✓/✗/●, the "sent (unconfirmed)" copy) */
export function formatThreePathEcho(
  label: string,
  hash: DefContentHash,
  verdict: ThreePathVerdict
): string {
  const shortDigest = `${hash.digest.slice(0, 12)}…(${hash.byteLength}B)`;
  if (verdict.path === 'transport-failed') {
    return `✗ .def 判定[${label}] sha256=${shortDigest} 三路径:传输失败 · accepted=${verdict.acceptedState} · applied=${verdict.appliedState}`;
  }
  const head =
    verdict.path === 'applied'
      ? '引擎明确回执已应用'
      : verdict.path === 'accepted-unverified'
        ? '已接受(未确认应用)'
        : '已发送(未确认)';
  return `● .def 判定[${label}] sha256=${shortDigest} 三路径:传输✓ ${head} · accepted=${verdict.acceptedState} · applied=${verdict.appliedState}`;
}
