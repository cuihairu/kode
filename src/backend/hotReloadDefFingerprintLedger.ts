/**
 * The def fingerprint ledger wiring core (the HR-HASH-007/008 wiring batch):
 * - Ledger: each .def file keeps a "last local fingerprint snapshot"
 *   (fileHash + semantic fingerprint + provenance + timing); the
 *   modification-trigger face runs the three-way verdict against the current
 *   snapshot from it;
 * - Provenance labels (HR-HASH-002 VFS byte reuse): document = open buffer
 *   bytes (already reused; the disk is not re-read), disk = a disk backfill —
 *   reads go through readSharedFileSnapshot (buffer first); UI display and
 *   modification triggering share the same read face, and the file is never
 *   re-read just for display;
 * - Three-way verdict input assembly: like-for-like last/current pairs (a
 *   fileHash pair + a semantic-fingerprint pair) map faithfully into
 *   compareFingerprints; the applied dimension (defs have no per-file runtime
 *   receipt) is supplied by the caller — when not supplied, that leg is
 *   honestly unknown with the reason named; a client-side sha256 never poses
 *   as an engine digest;
 * - Pure logic, zero vscode; snapshot production (read face/timing) and the
 *   presentation face belong to the assembly (defFingerprintInspector).
 */

import { DEF_FINGERPRINT_SPEC_VERSION } from './hotReloadDefStructure';
import {
  compareFingerprints,
  type FingerprintTriCompareInput,
  type FingerprintTriVerdict
} from './hotReloadFingerprintCompare';

/** The RUST-401 persistence ledger key (a workspaceState Memento namespace) */
export const DEF_FINGERPRINT_LEDGER_STORAGE_KEY = 'kbengine.defFingerprintLedger';

/**
 * The RUST-401 persistence face: a structural subset of workspaceState
 * Memento (get/update). update may return a Thenable (a real Memento is one);
 * callers never block waiting for the write (persistence is a best-effort
 * audit/recovery face that fails silently — the fingerprint verdict main path
 * is never blocked).
 */
export interface DefFingerprintLedgerStorage {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<unknown> | unknown;
}

/** A persistence table entry: the file key (absolute fsPath, the ledger's contract) + a metadata snapshot */
interface PersistedDefFingerprintEntry {
  readonly file: string;
  readonly snapshot: DefFingerprintSnapshot;
}

/** The persistence payload: the spec version key + the entry array (a mismatch discards the whole thing) */
interface PersistedDefFingerprintLedger {
  readonly specVersion: string;
  readonly entries: PersistedDefFingerprintEntry[];
}

/** One snapshot: the read-face provenance + the three value classes + timing (the HR-HASH-007 Inspector display fields) */
export interface DefFingerprintSnapshot {
  /** hashDefContent's sha256 hex product (64 lowercase hex chars) */
  readonly fileHash: string;
  /** The digest input's byte count (echo/reconciliation; takes no part in the verdict) */
  readonly byteLength: number;
  /** structuralFingerprintHash's product; null = the current parse failed (honestly unknown) */
  readonly semanticHash: string | null;
  /** Read-face provenance: document = open buffer bytes (VFS byte reuse, no re-read) / disk = a disk backfill */
  readonly source: 'document' | 'disk';
  /** Computed at (epoch ms; the assembly's now face is injected) */
  readonly at: number;
  /** Fingerprint computation time in ms (read-face time excluded) */
  readonly durationMs: number;
}

/** The applied-dimension input (optional; when defs lack a per-file runtime receipt the caller omits it = unknown) */
export interface DefAppliedDigestInput {
  readonly localRecomputedMd5?: string;
  readonly serverAppliedDigest?: string;
  readonly engineMd5?: string;
}

/**
 * The def fingerprint ledger: keeps each file's last snapshot (held by the
 * wiring batch's assembly; lifetime follows the host).
 *
 * Key-shape contract (RUST-003 closure, pinned by the "key shape contract"
 * block in tests/hotReloadDefFingerprintLedger.test.ts): keys must be
 * root-unambiguous — in a multi-root workspace the same relative path
 * (rootA/scripts/x.def vs rootB/scripts/x.def) is two different files, and a
 * relative-path key would cross-contaminate the register. The assembly side
 * always passes absolute fsPaths (or an equivalent key carrying the root
 * prefix); the ledger is a pure core doing no path resolution, so key
 * distinctness is the assembly's responsibility (the wiring batch is bound by
 * this contract at assembly time).
 * Semantics: re-recording the same key is a temporal overwrite (last vs
 * current decides change, not version identity).
 */
export class DefFingerprintLedger {
  private readonly byFile = new Map<string, DefFingerprintSnapshot>();

  constructor(
    /** RUST-401: the persistence face (a Memento subset; default = session memory, nothing on disk); writes store only the metadata snapshot */
    private readonly storage?: DefFingerprintLedgerStorage,
    /** The fingerprint spec version key (breaking-change grading): mismatched old ledger entries are dropped and recomputed */
    private readonly specVersion: string = DEF_FINGERPRINT_SPEC_VERSION
  ) {
    this.hydrate();
  }

  /** The last snapshot; first sight = null (honestly absent; a baseline is never invented) */
  last(file: string): DefFingerprintSnapshot | null {
    return this.byFile.get(file) ?? null;
  }

  record(file: string, snapshot: DefFingerprintSnapshot): void {
    this.byFile.set(file, snapshot);
    this.persist();
  }

  /** Lifecycle: clears the ledger (host dispose; re-recording rebuilds it) */
  clear(): void {
    this.byFile.clear();
    this.persist();
  }

  /**
 * RUST-401: startup recovery — reads the persisted ledger, loading only
 * entries matching the current fingerprint spec version; a version mismatch
 * = the old fingerprint algorithm/spec changed and is not comparable across
 * versions (the HR-HASH-003 criteria); dropping them lets the next record
 * recompute (the version key grades only breaking changes).
 */
  private hydrate(): void {
    if (!this.storage) {
      return;
    }
    const raw = this.storage.get(DEF_FINGERPRINT_LEDGER_STORAGE_KEY);
    if (raw === null || raw === undefined || typeof raw !== 'object') {
      return;
    }
    const persisted = raw as Partial<PersistedDefFingerprintLedger>;
    if (persisted.specVersion !== this.specVersion || !Array.isArray(persisted.entries)) {
      return;
    }
    for (const entry of persisted.entries) {
      if (entry && typeof entry === 'object' && typeof entry.file === 'string') {
        const snapshot = entry.snapshot;
        if (snapshot && typeof snapshot === 'object' && typeof snapshot.fileHash === 'string') {
          this.byFile.set(entry.file, snapshot as DefFingerprintSnapshot);
        }
      }
    }
  }

  /** RUST-401: persistence — writes only the necessary metadata (fileHash/byteLength/semantics/provenance/timing),
 * never a cached copy of source content (the snapshot has no content field anyway, so serialization naturally holds metadata only).
 * Persistence is a best-effort audit/recovery face: sync throws and async rejections both fail silently, never blocking the verdict main path. */
  private persist(): void {
    if (!this.storage) {
      return;
    }
    const entries: PersistedDefFingerprintEntry[] = [...this.byFile].map(([file, snapshot]) => ({
      file,
      snapshot
    }));
    const payload: PersistedDefFingerprintLedger = {
      specVersion: this.specVersion,
      entries
    };
    try {
      const result = this.storage.update(DEF_FINGERPRINT_LEDGER_STORAGE_KEY, payload);
      void Promise.resolve(result).catch(() => undefined);
    } catch {
      // Sync throws are swallowed too: a persistence failure never blocks the fingerprint verdict
    }
  }
}

/** The three-way verdict reason when no last snapshot exists (first sight only records the ledger and decides no change; the reason is named as-is) */
export const DEF_FINGERPRINT_NO_BASELINE_REASON = '无上次快照(首见只存底,不判变更)';

/**
 * Three-way verdict input assembly: like-for-like last/current pairs map
 * faithfully; the applied dimension comes from the caller (defs have no
 * per-file receipt = omit it -> compareFingerprints names the unknown
 * reason).
 */
export function buildTriCompareInput(
  last: DefFingerprintSnapshot | null,
  current: DefFingerprintSnapshot,
  applied?: DefAppliedDigestInput
): FingerprintTriCompareInput {
  return {
    ...(last ? { lastLocalFileHash: last.fileHash } : {}),
    currentFileHash: current.fileHash,
    ...(last ? { lastSemanticHash: last.semanticHash } : {}),
    currentSemanticHash: current.semanticHash,
    ...(applied?.localRecomputedMd5 !== undefined ? { localRecomputedMd5: applied.localRecomputedMd5 } : {}),
    ...(applied?.serverAppliedDigest !== undefined ? { serverAppliedDigest: applied.serverAppliedDigest } : {}),
    ...(applied?.engineMd5 !== undefined ? { engineMd5: applied.engineMd5 } : {})
  };
}

/** The three-way verdict (assembly + verdict in one step; first sight = null -> two legs unknown + the first-sight reason) */
export function evaluateDefFingerprint(
  last: DefFingerprintSnapshot | null,
  current: DefFingerprintSnapshot,
  applied?: DefAppliedDigestInput
): FingerprintTriVerdict {
  if (last === null) {
    const verdict = compareFingerprints(buildTriCompareInput(null, current, applied));
    return {
      ...verdict,
      reasons: [...verdict.reasons, DEF_FINGERPRINT_NO_BASELINE_REASON]
    };
  }
  return compareFingerprints(buildTriCompareInput(last, current, applied));
}
