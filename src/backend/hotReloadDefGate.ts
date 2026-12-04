/**
 * def structure gate verdict face (IDE-HOT-005 / RT-3 reuse): extracts the verdict "compare each
 * .def in the batch file-by-file against the structure fingerprint of the engine's already-loaded
 * version; structural / no-baseline / unreadable / no-read-channel batches are all blocked" into a
 * standalone module, shared by the fire path (setupHotReload) and the failed-target retry
 * (hotReloadRetryCommand) through one instance and one baseline ledger — letting retry skip the
 * gate verdict would push structural def changes through the "retry" channel as plain reloads (RT-3).
 *
 * F1 (2026-11-05 review): the baseline is the target engine's currently loaded structure version,
 * rolled forward / established only at two moments —
 *  1. commit: when the batch passed the gate verdict and is about to actually send, the caller
 *     explicitly rolls forward to this send's content (the version the target is about to load);
 *  2. confirmLoaded: rebuilds the baseline after the user explicitly confirms a restart
 *     (the engine has loaded the current content).
 * Blocked batches (structural / no-baseline / unreadable) never roll the baseline forward: otherwise
 * the first block rolls the baseline onto unloaded content, and a second send of the same content
 * (or a non-structural variant of it) has an identical fingerprint and passes, bypassing the
 * restart requirement (F1 counterexample); no-baseline files keep being conservatively blocked
 * until confirmation. Block reasons name each item; pure Python batches / batches without .def
 * files pass as usual (empty reasons array).
 */

import { classifyDefChange } from './hotReloadDefStructure';

/** Read port for sent file content (same shape as HotReloadTargetStateWiring.readFileContent) */
export type DefContentReader = (file: string) => Promise<string | null> | string | null;

/**
 * F1 round 4 (2026-11-06 re-review): check's verdict result — the block-reason list + a batch token.
 * The caller calls commit with **this batch's own token** only when it passed (reasons empty) and is
 * about to actually send: the token binds the verdict to the roll-forward batch by batch, and commit
 * never guesses which batch to roll from the file set (concurrent/sequential batches over the same
 * file set each keep their own; a blocked batch's snapshot has no path whatsoever to enter the
 * ledger by borrowing another batch's commit).
 */
export interface DefGateCheckVerdict {
  /** Block reason list (empty array = pass) */
  readonly reasons: readonly string[];
  /** Batch token: commit(token) claims only the verdict snapshot of the batch matching this token */
  readonly token: number;
}

export interface DefStructuralGate {
  /**
   * Runs the def structure verdict for a batch of files to send, returning the block reason list and a batch token.
   * Pure verdict face: this method never mutates the baseline ledger (F1 — blocked batches must not roll the
   * baseline); a passing batch's caller rolls the baseline forward by calling commit with the token before the real send.
   */
  check(files: readonly string[]): Promise<DefGateCheckVerdict>;
  /**
   * F1: baseline roll-forward port — called by the caller with this batch's token only when the batch passed the
   * verdict and is about to actually send. F1 round 2: the roll-forward lands only the content snapshot kept at
   * verdict time, never re-reads the file — if the file changes after the verdict passed, re-reading would write
   * never-verdicted content into the baseline, and once that content is blocked / not applied by the target and then
   * sent again, the identical fingerprint lets it through (async-timing bypass).
   * F1 round 4: claim this batch by its token (blocked batches never enter the claim queue; a token mismatch rolls nothing).
   */
  commit?(token: number): Promise<void>;
  /**
   * F1: explicit restart confirmation port — called after the user confirms the engine restarted and loaded the
   * current content, (re)establishing the baseline from the current content. Without files, rebuilds for every def
   * file the gate saw in this session. Returns the number of files whose baseline was established/updated
   * (unreadable ones are skipped, never fabricated).
   */
  confirmLoaded?(files?: readonly string[]): Promise<number>;
}

export function createDefStructuralGate(
  reader: DefContentReader | undefined,
  baselines: Map<string, string>
): DefStructuralGate {
  // def files the gate's verdict saw in this session (blocked ones included) — confirmLoaded's default rebuild face
  const seenDefFiles = new Set<string>();
  // F1 round 4: batch token generator — one issued per check, binding verdict and roll-forward batch by batch
  let nextToken = 1;
  // F1 round 2: the content snapshot kept at check verdict time — commit's roll-forward lands only the content read at verdict,
  // never re-reading (if the file changes after check passed, re-reading = writing never-verdicted content into the baseline, a timing bypass);
  // confirmLoaded is unaffected (the user explicitly confirmed the restart).
  // F1 round 4 (2026-11-06 re-review): round 3's "match the earliest unconsumed batch by file set" is still a mis-claim
  // path — blocked batches also enter the snapshot queue; when batch A is blocked and same-file-set batch B passes, B's commit
  // matches the earliest A batch by file set and rolls never-verdicted blocked content into the ledger. After the fix:
  // (1) blocked batches never enter the snapshot claim queue (only the blocked-record ledger, whose snapshots are discarded); (2) check returns
  // a batch token, and commit(token) claims only the batch matching that token — concurrent/sequential
  // batches over the same file set each keep their own; a blocked batch's snapshot has no path whatsoever to enter the ledger by borrowing another batch's commit.
  interface CheckedBatchSnapshots {
    readonly token: number;
    readonly defFiles: readonly string[];
    readonly snapshots: Map<string, string>;
  }
  const checkedBatches: CheckedBatchSnapshots[] = [];
  // F1 round 4: blocked-record ledger — blocked batches keep only the verdict trace (token+files+reasons); snapshots are
  // not kept (never enter the claim queue); confirmLoaded's rebuild face is carried by seenDefFiles
  const blockedBatches: Array<{ token: number; defFiles: readonly string[] }> = [];
  // Leak cap: the two ledgers grow without eviction (blocked batches never commit; a passing batch dropped before commit is re-judged
  // conservatively against the old baseline, losing no correctness); when over the cap, drop the oldest
  const MAX_CHECKED_BATCHES = 64;
  const MAX_BLOCKED_BATCHES = 64;
  const readContent = async (file: string): Promise<string | null> => {
    if (!reader) {
      return null;
    }
    try {
      const content = await Promise.resolve(reader(file));
      return content === null || content === undefined ? null : content;
    } catch {
      return null;
    }
  };
  const readAll = async (files: readonly string[]): Promise<(string | null)[]> =>
    Promise.all(files.map(file => readContent(file)));
  const isDef = (file: string): boolean => file.toLowerCase().endsWith('.def');

  return {
    async check(files): Promise<DefGateCheckVerdict> {
      const token = nextToken;
      nextToken += 1;
      const defFiles = files.filter(isDef);
      if (defFiles.length === 0 || !reader) {
        // Pure Python batches pass (token still issued; commit claims no def snapshot = no-op);
        // no read channel blocks the whole batch (no snapshot to keep; reasons name it honestly)
        if (defFiles.length > 0) {
          blockedBatches.push({ token, defFiles });
          if (blockedBatches.length > MAX_BLOCKED_BATCHES) {
            blockedBatches.shift();
          }
          return {
            reasons: ['def 无内容读取通道,证明不了无结构变化(保守不发)'],
            token
          };
        }
        return { reasons: [], token };
      }
      for (const file of defFiles) {
        seenDefFiles.add(file);
      }
      const contents = await readAll(defFiles);
      const reasons: string[] = [];
      // This batch's own verdict snapshot (readable files only; unreadable files block this batch and have no content to roll anyway)
      const batchSnapshots = new Map<string, string>();
      defFiles.forEach((file, index) => {
        const after = contents[index];
        if (after === null) {
          reasons.push(`${file}: 内容不可读(保守按结构性,不发)`);
          return;
        }
        // F1 round 2: keep a snapshot of the content the verdict face read — the only legitimate source for commit's roll-forward
        batchSnapshots.set(file, after);
        const baseline = baselines.get(file);
        if (baseline === undefined) {
          reasons.push(`${file}: 无基线(本次会话首次见到,证明不了无结构变化;重启后请确认基线)`);
        } else {
          const verdict = classifyDefChange(baseline, after);
          if (verdict.structural) {
            reasons.push(`${file}: ${verdict.reasons.join(';')}`);
          }
        }
        // F1: the verdict face no longer rolls the baseline forward — a blocked batch rolling the baseline would let a second send bypass
        // the restart requirement; passing batches roll forward by commit-with-token from the caller (see gateDefChanges/retry).
      });
      // F1 round 4: passing batches' snapshots enter the claim queue with their token; blocked batches only enter the blocked-record ledger (snapshots discarded)
      if (reasons.length === 0) {
        checkedBatches.push({ token, defFiles, snapshots: batchSnapshots });
        if (checkedBatches.length > MAX_CHECKED_BATCHES) {
          checkedBatches.shift();
        }
      } else {
        blockedBatches.push({ token, defFiles });
        if (blockedBatches.length > MAX_BLOCKED_BATCHES) {
          blockedBatches.shift();
        }
      }
      return { reasons, token };
    },
    async commit(token): Promise<void> {
      if (!reader) {
        return;
      }
      // F1 round 4: claim only the batch matching this token — a blocked batch is not in the ledger; a token mismatch (never verdicted /
      // consumed / blocked / expired-dropped) never rolls
      const batchIndex = checkedBatches.findIndex(batch => batch.token === token);
      if (batchIndex < 0) {
        return;
      }
      const [batch] = checkedBatches.splice(batchIndex, 1);
      // F1 round 2: land only the snapshot kept at check verdict time, never re-read the file — if the content
      // changes after the verdict passed, re-reading would roll never-verdicted content into the baseline (timing-bypass counterexample: baseline A,
      // check reads A and passes, file becomes B, commit re-reads B into the baseline; B is blocked / not applied by the target,
      // then B is sent again and the identical fingerprint lets it through).
      for (const file of batch.defFiles) {
        const snapshot = batch.snapshots.get(file);
        if (snapshot !== undefined) {
          baselines.set(file, snapshot);
        }
      }
    },
    async confirmLoaded(files): Promise<number> {
      if (!reader) {
        return 0;
      }
      const targets = (files ? [...files] : [...seenDefFiles]).filter(isDef);
      const contents = await readAll(targets);
      let confirmed = 0;
      targets.forEach((file, index) => {
        const content = contents[index];
        if (content !== null) {
          baselines.set(file, content);
          confirmed += 1;
        }
      });
      return confirmed;
    }
  };
}
