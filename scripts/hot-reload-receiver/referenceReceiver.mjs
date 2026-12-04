#!/usr/bin/env node
/**
 * Reference receiver (IDE-AUD-007): the Kode hot-reload accepted/applied receipt contract's
 * reference implementation -- zero-dependency node:http, truly listens on a loopback port,
 * truly reads the sent files, stages copies, recomputes sha256, returns real replies per the recorded contract. Purpose:
 *  1. Engine native reload has no HTTP receipt (KBEngine.reloadScript is a Python call; see
 *     docs/review/2026-10-30-completion-and-lint-audit.md AUD-007 field survey);
 *     the accepted/applied JSON contract applies to the @http: quick action response body the user configures;
 *     this script is the "server that speaks that contract" reference implementation, giving requests/responses/digests real
 *     samples to draw on, instead of only feeding mock JSON strings to the parser.
 *  2. tests/hotReloadReceiverRoundtrip.test.ts uses it for a real loopback integration.
 *
 * Recorded contract (docs/design/hot-reload-design.md §4 + src/hotReloadReceipt.ts):
 *   accepted: {"status":"accepted","file":"<echo the sent file's absolute path verbatim>"}
 *   applied:  {"status":"applied","file":"<echo verbatim>","digest":"<content sha256 hex>",
 *              "revision":<global incrementing revision number for this application>}
 *   (optional targetId: echo verbatim if the request body provides it; batch = per-entry JSON array)
 *
 * F3 (2026-11-05 audit): applied must be protocol evidence of "after real application", not a status one can
 * claim by reading + copying --
 *  - F3 round 9 (2026-11-06 ninth review): stage namespace isolated from the source file tree + stage path
 *    symlink protection + cleanup dev/ino comparison -- the round-8 single staging subdirectory still had two remnants:
 *    1) The '.staged' prefix was still inside the allowed source file tree: when a batch also contained an existing
 *      <root>/.staged/X.py source file, the staged copy of <root>/X.py was overwritten by copyFileSync directly onto that **source file** (read-back pollution,
 *      digest mismatch); after the fix, a source path whose first segment is '.staged' belongs to the receiver's staging namespace,
 *      the whole batch is rejected (same defense line as path sanitizing), and the source namespace and staging namespace are, by mapping rule,
 *      disjoint;
 *    2) Stage path writes had no symlink check: when .staged (or a deeper directory) was swapped for a symlink pointing outside the staging root,
 *      copyFileSync followed the link and wrote the staged copy outside the staging root; after the fix, before a stage write,
 *      the same dual verification as the rename target is done (containment: the parent directory chain's realpath must be inside the staging root's
 *      real; consistency: the resolved result must match the original path verbatim) + lstat on the final component rejects symlink,
 *      and any failure rejects staging this file (the residual window from realpath→copy is recorded honestly);
 *    3) Cleanup, on top of "confirmed self-created", also pins a **dev/ino comparison**: at creation time fstatSync(fd)
 *      captures the temp file's dev/ino; before cleanup unlink, lstat compares the path's current dev/ino with the captured value
 *      and deletes only if they match; if the path has been replaced by a race (mismatch), it skips and reports rollback_skipped honestly --
 *      round 8 judged only by the "creation success point flag"; after the path is replaced, unlinking by path still deletes
 *      a file not created this time (the replacement file has no relation to the self-creation decision; the flag cannot prevent it).
 *    4) Review follow-up: lexical '.staged' exclusion cannot block a symlink alias pointing to the staging tree (when root/alias
 *      → root/.staged, the same batch's staged copy can still overwrite the source file the alias points to) -- after the fix, each
 *      source file is realpath-resolved; if the result falls inside the staging tree (<root>/.staged realpath)
 *      → reject the whole batch;
 *    5) Review follow-up: if dev/ino capture at the creation point is missing (fstatSync failure), identity cannot be confirmed,
 *      so cleanup prefers leaving residue over blind unlinking by path (report rollback_skipped honestly); the residual race window between lstat comparison→unlink
 *      is on the same level as realpath→rename, recorded honestly as a known limitation, not claiming
 *      "never deletes wrongly".
 *  - F3 round 8 (2026-11-08 eighth review): directory-race containment verification + cleanup flag +
 *    single staging subdirectory --
 *    1) rename target parent directory **dual verification** (verifiedRealParentForRename): before rename,
 *      realpathSync(parent directory) and verify immediately -- containment (the resolved result must be inside the engine directory
 *      realpath) + consistency (the resolved result must match the original path verbatim, otherwise the path contains
 *      a symlink component); any failure rejects this file without writing; on pass, rename with the resolved real parent directory.
 *      Round 7's realpath only took without verifying: when an intermediate directory was swapped by a race for an external symlink,
 *      rename landed outside the engine directory; when swapped for an internal link, rename also reached
 *      elsewhere along the symlink component. **Residual window recorded honestly**: JS has no O_NOFOLLOW; in the instant between realpath→rename
 *      the parent directory chain can still be swapped by a race (window = the interval between adjacent syscalls, cannot be zeroed),
 *      and a swap within the window is likewise stopped by containment + consistency verification; cross-window races are honestly a known limitation;
 *    2) Cleanup is premised on "confirmed self-created": a successful 'wx' exclusive openSync return is an independent
 *      creation success point (temp file validation order: create→write→lstat/realpath verify→read-back check
 *      →rename); if creation itself fails (EEXIST etc.), the same-name existing file was not created this time,
 *      so cleanup never touches it (round 7's failure branch unconditionally unlinked, which could delete a file not created this time;
 *      that path is sealed off); only failures after successful creation (half-written EFBIG/read-back failure/hash mismatch/rename
 *      failure) may cleanup-unlink the self-created temp file;
 *    3) staged copies get an **independent unique subdirectory**: no longer dropped at the staging root top by basename (in the same batch,
 *      <root>/sub/X.py and <root>/X.py had the same top-level staging path, so the former's staging action
 *      directly overwrote the latter's source file); instead each is expanded by the sanitized collision-proof message relative path to
 *      <root>/.staged/<relative path> (same collision- and escape-prevention rules as artifact mapping); in the same batch
 *      they do not overwrite each other and cannot touch any source file or application ledger.
 *  - F3 round 7 (2026-11-07 seventh review): eliminate in/out-of-root namespace collisions + dangling symlink
 *    penetration/check-write race elimination --
 *    1) The artifact namespace **recognizes only paths inside the staging root (--root)**: an absolute path outside the root rejects the whole batch
 *    (error, no disk write, no ledger) -- round 6's "out-of-root fallback expanded by absolute path full structure" shared the same namespace
 *    with in-root relative paths (/stage/tmp/X.py and /tmp/X.py both landed at tmp/X.py,
 *    batched sends overwrote each other); after the fix the collision cannot exist by mapping rule; the send side likewise sends only paths inside the staging root
 *    (roundtripProbe verifies before sending);
 *    2) Dangling symlink penetration sealed: before write, **lstat the final component** -- if it is a symlink (dangling or not)
 *    it is rejected (lstat does not follow links; even dangling yields a symlink status, which round 6's realpath
 *    ENOENT fallback to "deepest existing ancestor" misjudgment could not get through);
 *    3) **temp+rename atomic write**: the artifact is first written as a 'wx' exclusive self-created temp file inside the engine directory
 *    (process-unique name, never collides; O_EXCL never writes along any existing path -- including symlinks --
 *    ), content and digest verification are all done on the temp file, and finally fs.rename atomically replaces
 *    the artifact slot (rename does not follow the target symlink; the check-write TOCTOU is eliminated
 *    from the write mechanism; the rename target's directory component is built with a realpath-resolved real parent directory, no symlink intermediate layer); the temp file
 *    is likewise lstat/realpath-checked before writing;
 *    4) Failure cleanup only cleans self-created temp files (best-effort; failures reported honestly as rollback_failed) --
 *    existing artifacts in the engine directory are never touched from start to finish; the round-5/6 "restore original content" rollback path is retired
 *    (round 8 item 2 narrows further: only "confirmed self-created" temp files are in scope for cleanup).
 *  - F3 round 6 (2026-11-06 review): deterministic mapping + escape protection + narrowed read semantics --
 *    1) Artifact paths **deterministic mapping**: no longer stripped by the batch's common ancestor (which drifts with batch composition, so across batches
 *    same-name files overwrite each other); always expand by the full relative path in the message; the base is fixed by the staging root alone,
 *    independent of batch composition; files outside the staging root fall back to absolute-path full-structure expansion (likewise deterministic;
 *    -- that fallback was abolished by round 7 item 1: out-of-root paths reject the whole batch; retained here only as history);
 *    2) **Symlink escape protection**: before write/unlink, realpath-resolve the target (if the target does not exist,
 *    take the deepest existing ancestor); only act if it is still inside artifact-dir (realpath), otherwise reject;
 *    3) Before write, reading the old artifact **treats only ENOENT as nonexistent**; other read errors (EACCES/EIO) honestly
 *    fail, reject the write, and do not delete (no more mistakenly deleting a pre-existing artifact); old content is saved as a Buffer and
 *    restored (non-UTF-8 files restored by original bytes); the post-write hash verification is computed on the original bytes.
 *  - F3 round 5 (2026-11-06 review hardening) [retired, superseded by round 7 item 3 / round 8 item 2]: the rollback contract
 *    is narrowed to best-effort and honest -- a failed rollback **restores the original content** rather than deleting (never mistakenly deletes
 *    an already-applied old artifact in the engine directory), and rollback touches only the one failed file; on cleanup failure
 *    the receipt honestly adds a rollback_failed field = residual file path, never falsely claiming "rolled back with no
 *    residue". Current mechanism: under temp+rename existing artifacts are never touched (round 7 item 3); cleanup only clears
 *    "confirmed self-created" temp files (round 8 item 2); the rollback_failed field semantics are retained.
 *  - F3 round 4 (2026-11-06 review, design-level redo): round 3's "external apply command + artifact
 *    hash verification" still had a protocol-level remnant -- the apply was delegated to an external command, and the receiver could not prove the artifact in the engine directory
 *    was written by **this command** (the command can be any code; artifact verification can only prove "something with matching content exists in the directory",
 *    not the apply path). After the fix, the applied path changed to
 *    **the receiver writing the artifact itself**: after reading the content per the message files, the receiver's own code directly writes
 *    that content to disk in the engine directory (--artifact-dir); after writing, recompute the artifact's sha256 and compare with the message's
 *    sender_digests[file]; only on match return applied; a disk-write failure or hash mismatch is honestly
 *    failed, and **rolled back the written artifact** (unlink; no half-set residue left in the engine directory).
 *  - External command mode downgraded: the command configured via --apply-command still executes (real side effects, e.g.
 *    triggering the engine reloadScript wrapper), but its side effects **cannot be proven** (the receiver cannot prove the artifact
 *    was written by this command), so even exit 0 is at most accepted (with a downgrade-reason annotation), never claiming
 *    applied, and no application ledger; command execution failure is still honestly failed (side-effect failure is a real failure).
 *    The no-op scenario cannot produce a fake applied by design: if the receiver wrote no artifact, there is no artifact hash to verify.
 *  - F3 round 3 (2026-11-06 review): the protocol message carries a sender_digests field: {"files":[...],
 *    "sender_digests":{"<file>":"<sender-frozen sha256 hex>"}} (the sender-frozen
 *    digest is delivered with the message) -- now the verification baseline for the receiver's self-written artifact. The old "source file before/after
 *    hash" comparison is abolished: it cannot prove the engine loaded the sender-frozen content.
 *  - When apply mode has no --artifact-dir configured, the receiver cannot write the artifact; it honestly returns accepted
 *    (staged only, not applied) + the not-configured reason, and writes no application ledger -- no engine disk write means no
 *    applied evidence.
 *  - A staging copy failure is honestly returned as failed (no longer silently ignored while still claiming accepted/applied).
 *
 * Usage:
 *   node referenceReceiver.mjs --port 0 --root <staging dir> --mode stage|apply
 *        [--apply-command <shell command>] [--artifact-dir <engine artifact dir>]
 *        --scenario accepted|applied|digest-mismatch|echo|error500
 * After ready, prints one line to stdout: KODE_RECEIVER_PORT=<port>.
 *
 * - POST /reload: body like {"files":[...],"targetId":"...","sender_digests":
 *   {"<file>":"<sender-frozen sha256 hex>"}} (channel ${files}/${targetId} placeholder
 *   substitution + sender-frozen digest auto-attached as artifact) or a bare JSON array; per-file disk read,
 *   sha256, staged copy into --root, reply by mode:
 *   - stage:   one accepted per file (staged = the receiver has taken it in, pending reload)
 *   - apply:   the receiver writes the artifact itself into --artifact-dir; return applied only when the artifact sha256 matches
 *              sender_digests[file] (revision increments);
 *              if --apply-command is configured, run the command but downgrade to accepted (side effects unprovable)
 *   - digest-mismatch: same shape as applied but the digest is deliberately wrong (suspicious receipt sample)
 *   - echo:    plain text, not JSON (unknown-structure sample)
 * - GET /probe (any other path): 200 "ok" (connectivity probe surface).
 * - --scenario error500: the reload endpoint returns 500.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const argValue = name => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : undefined;
};

const port = Number(argValue('--port') ?? 0);
const root = argValue('--root') ?? process.cwd();
const mode = argValue('--mode') ?? 'stage';
const applyCommand = argValue('--apply-command');
// F3 round 4: engine artifact directory (the receiver writes the applied artifact here itself); the applied verification target
const artifactDir = argValue('--artifact-dir');
const scenario = argValue('--scenario') ?? (mode === 'apply' ? 'applied' : 'accepted');

mkdirSync(root, { recursive: true });

const sha256Hex = content => createHash('sha256').update(Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')).digest('hex');
// F3 round 8 (2026-11-08 eighth review): failure cleanup = only clean **confirmed self-created** scratch files
// -- the create action ('wx' exclusive openSync) is itself an independent success point: only a successful return counts as "self-created",
// and only later failures (half-written EFBIG/read-back failure/hash mismatch/rename failure) may cleanup-unlink;
// if creation fails outright (EEXIST etc.), the same-name file on that path was **not created this time** and is never touched
// (round 7's unconditional unlink could delete a file not created this time; sealed off). temp+rename atomic write
// means that on the failure path, existing artifacts in the engine directory are never touched (the original artifact is naturally preserved as-is,
// round 5/6's "restore original content" rollback path retires); a cleanup failure honestly returns the residual path, which the receipt
// reports via the rollback_failed field, never falsely claiming no residue
// F3 round 9 (2026-11-06 ninth review): on top of "confirmed self-created", pin a **dev/ino comparison** --
// round 8's flag only answers "is the file on this path the one I created", and cannot prevent "after creation,
// before cleanup the path is race-replaced with another file": the replacement file has no relation to the creation decision, and unlinking by path
// still deletes a file not created this time. After the fix, at the creation success point fstatSync(fd) captures dev/ino,
// and before cleanup unlink, lstat compares the path's current dev/ino with the captured value; delete only on match; mismatch or missing capture
// (identity unconfirmed) → skip, return {skipped:true, path} reported by the receipt's rollback_skipped
// field honestly, without touching it. **Residual window recorded honestly**: in the instant between lstat comparison→unlink
// the path may still be race-replaced (window = interval between adjacent syscalls, cannot be zeroed), same level as realpath→rename
// window, honestly a known limitation, not claiming "never deletes wrongly"
const cleanupTempArtifact = (tempArtifact, created, createdStat) => {
  // non-self-created (creation failed outright): cleanup goal = touch no existing file, achieved naturally
  if (!created) {
    return undefined;
  }
  if (createdStat === undefined) {
    // identity unconfirmed (creation-point capture missing): prefer residue over blind unlinking by path
    return { skipped: true, path: tempArtifact };
  }
  let currentState;
  try {
    currentState = lstatSync(tempArtifact);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      // already gone: cleanup goal already achieved
      return undefined;
    }
    return tempArtifact;
  }
  if (currentState.dev !== createdStat.dev || currentState.ino !== createdStat.ino) {
    // path replaced with another file: not the one created this time, skip without touching
    return { skipped: true, path: tempArtifact };
  }
  try {
    unlinkSync(tempArtifact);
    return undefined;
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      // already gone: cleanup goal already achieved
      return undefined;
    }
    return tempArtifact;
  }
};
const tempCleanupReceipt = (file, tempArtifact, reasonBase, created, createdStat) => {
  const residual = cleanupTempArtifact(tempArtifact, created, createdStat);
  let outcome;
  let skippedPath;
  if (residual === undefined) {
    outcome = '(临时文件已清理,引擎目录原产物未动无残留)';
  } else if (residual !== null && typeof residual === 'object') {
    skippedPath = residual.path;
    outcome = `(回滚跳过:临时文件身份无法确认(创建点 dev/ino 捕获缺失或路径已被竞态替换),不触碰,残留:${skippedPath})`;
  } else {
    outcome = `(回滚失败,残留:${residual})`;
  }
  const receipt = { status: 'failed', file, reason: `${reasonBase}${outcome}:不自称 applied` };
  if (skippedPath !== undefined) {
    receipt.rollback_skipped = skippedPath;
  } else if (residual !== undefined) {
    receipt.rollback_failed = residual;
  }
  return receipt;
};
const APPLIED_LEDGER = path.join(root, 'applied-revisions.jsonl');
let appliedRevision = 0;

// F3 round 6 (2026-11-06 review FAIL-2): symlink escape protection -- string sanitizing cannot stop an artifact
// directory's symlink pointing outside the directory (writing/unlinking along it acts on the real target outside the engine directory)
// target). Before write/unlink, realpath-resolve the target (if not yet created, walk up to the deepest existing
// ancestor); verify the resolved result is still inside artifact-dir (realpath), otherwise return undefined and let
// the caller reject (error, no write, no delete). artifactDir itself is also aligned by realpath (so the directory itself
// being a legitimate symlink is not misjudged).
const realPathWithinBase = (target, baseReal) => {
  let probe = target;
  for (;;) {
    try {
      probe = realpathSync(probe);
      break;
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') {
        const parent = path.dirname(probe);
        if (parent === probe) {
          break;
        }
        probe = parent;
        continue;
      }
      return undefined;
    }
  }
  // probe is the target or its deepest existing ancestor: equal to baseReal (a direct child file) or inside it
  // both count as safe; only resolving outside baseReal ('..' prefix/absolute path) is an escape
  const rel = path.relative(baseReal, probe);
  return !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel) ? probe : undefined;
};
const realPathWithinArtifactDir = target => {
  try {
    return realPathWithinBase(target, realpathSync(artifactDir));
  } catch {
    return undefined;
  }
};
// F3 round 7 (2026-11-07 seventh review): dangling symlink penetration sealed + temp+rename atomic
// write -- round 6's realpath escape protection had two remnants:
//  1) when the final component is a dangling symlink "pointing to a nonexistent file outside the directory", realpath throws ENOENT
//    and falls back to the deepest existing ancestor (the engine directory itself) → misjudged safe → writeFileSync follows the dangling
//    link and writes the artifact outside the engine directory;
//  2) between the realpath check and writeFileSync there is a check-write (TOCTOU) window, and a race can
//    after the check passes swap the artifact slot for a symlink, and the write escapes along the new link just the same.
// Round 7 combined fix:
//  1) Before write, lstat the final component -- if it is a symlink (dangling or not) always reject; lstat does not follow
//    links (a dangling link also yields a symlink status), so round 6's "deepest existing ancestor" fallback cannot get through;
//  2) Artifacts switch to **temp+rename atomic write**: first create a self-created temp file inside the engine directory with 'wx' exclusive
//    (O_EXCL: the name is process-unique and never collides, and never writes along any existing path -- including
//    symlink -- ), content and digest verification are all done on the temp file, and finally fs.rename
//    atomically replaces it into the artifact slot -- rename does not follow the target symlink (even if a race swaps the artifact
//    slot for a symlink after the check, it is replaced as a whole rather than escaped along a write); check-write TOCTOU is
//    eliminated from the write mechanism; the rename target's directory component uses the real parent directory resolved by realpath
//    (no symlink component remains in the path); the temp file is likewise lstat/realpath-checked before writing;
//  3) Failure cleanup only cleans self-created temp files (best-effort; failures honestly reported as rollback_failed) --
//    existing artifacts in the engine directory are never touched from start to finish; the "restore original content" rollback path retires.
const safeArtifactTarget = artifact => {
  // Parent directory chain: the realpath resolution (if the target does not exist, take the deepest existing ancestor) must be inside the engine directory
  const parentCheck = realPathWithinArtifactDir(path.dirname(artifact));
  if (parentCheck === undefined) {
    return undefined;
  }
  try {
    const finalState = lstatSync(artifact);
    // if the final component exists: reject if it is a symlink (dangling or not); otherwise it must be confirmed by realpath
    // to still be inside the engine directory (prevent filesystem-level escapes beyond '..')
    if (finalState.isSymbolicLink()) {
      return undefined;
    }
    return realPathWithinArtifactDir(artifact);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      // the final component truly does not exist (lstat returns success for a dangling link, handled by the rejection above; here we only accept
      // truly nonexistent): the parent directory chain has been verified, safe
      return parentCheck;
    }
    return undefined;
  }
};
// F3 round 8 (2026-11-08 eighth review): dual verification of the rename target parent directory -- round 7 renamed
// after realpath-ing the parent directory but **did not verify containment, nor consistency**: when an intermediate directory was race-swapped for an external
// symlink, the realpath result is outside the engine directory and rename lands outside; when swapped for an internal link,
// rename also lands via the real parent directory (the path actually reaches elsewhere through the symlink component). After the fix, before
// rename immediately realpathSync(parent directory) and verify: 1) containment -- the resolved result must be inside the engine directory
// (realpath); 2) consistency -- the resolved result must match the original path verbatim (otherwise the path contains
// a symlink component); any failure rejects this file without writing; 3) on pass, use the resolved real parent directory to
// rename (JS has no O_NOFOLLOW; the residual window in the instant between realpath→rename is recorded honestly; see design
// §4.3; a race within the window is likewise stopped by containment + consistency verification)
const verifiedRealParentForRename = (dir, artifactDirReal) => {
  try {
    const real = realpathSync(dir);
    const resolved = path.resolve(dir);
    const rel = path.relative(artifactDirReal, real);
    if (rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
      // containment: resolved outside the engine directory (an intermediate directory swapped for an external symlink)
      return undefined;
    }
    if (real !== resolved) {
      // consistency: a symlink component exists in the path (resolved result ≠ original path)
      return undefined;
    }
    return real;
  } catch {
    return undefined;
  }
};
// F3 round 9 (2026-11-06 ninth review): dual verification before staging-path write -- staged copies previously had no
// symlink check: when .staged (or a deeper directory) is swapped for a symlink pointing outside/inside the staging root,
// copyFileSync follows the link and writes the staged copy elsewhere (outside = escape; inside = overwrite other files in the staging root).
// After the fix, take the **deepest existing ancestor** of the staging parent directory chain for judgment: 1) containment --
// the existing chain's realpath must be inside the staging root's real; 2) consistency -- relative comparison (the resolved path relative to the staging root's
// real, compared verbatim with the original path relative to the staging root's literal value): a
// symlink component inside the tree means inequality and rejection, while the staging root's own legitimate symlink ancestor (e.g. macOS
// /tmp → /private/tmp) is not misjudged; 3) realpath fails but the component exists (dangling symlink chain)
// → reject directly; 4) lstat the final component -- if it is a symlink (dangling or not) always reject; any
// failure returns undefined and the caller rejects staging this file (the residual window in the instant between check→mkdir→copy
// is on the same level as rename, recorded honestly)
const verifiedRealAncestorWithin = (dir, baseReal, baseLiteral) => {
  let probe = dir;
  for (;;) {
    let real;
    try {
      real = realpathSync(probe);
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') {
        // realpath fails but the component exists → dangling symlink chain: reject (do not fall back upward --
        // the inference "a nonexistent component cannot be a symlink" holds only for truly nonexistent; a dangling chain is also a symlink)
        try {
          lstatSync(probe);
          return undefined;
        } catch {
          const parent = path.dirname(probe);
          if (parent === probe) {
            return undefined;
          }
          probe = parent;
          continue;
        }
      }
      return undefined;
    }
    const relReal = path.relative(baseReal, real);
    if (relReal.startsWith(`..${path.sep}`) || relReal === '..' || path.isAbsolute(relReal)) {
      // containment: the existing chain resolves outside the staging root
      return undefined;
    }
    // consistency: by relative comparison (a symlink component inside the tree → the two relative paths differ); the staging root's own
    // legitimate symlink ancestor does not affect it (baseReal/baseLiteral are each their own baseline)
    if (path.relative(baseLiteral, probe) !== relReal) {
      return undefined;
    }
    return real;
  }
};
// Source path ancestor-chain symlink probing (round 9 review FAIL-A): when the source file's realpath resolution fails
// (e.g. a dangling alias), it cannot be proven not inside the staging tree -- an earlier file in the batch staging may
// happen to materialize its target; the read phase then "revives" it through the alias. If any level of the ancestor chain (up to the staging root) is
// a symlink → suspected alias, the caller rejects the whole batch; all-real-directory ancestors = the path truly does not exist,
// handed to the read phase to honestly answer "the receiver cannot read the sent file". The staging root itself being a legitimate symlink
// (FAIL-4 compatible) is not suspicious, so probe upward from dirname, not including the baseline itself.
const hasSymlinkAncestor = (file, base) => {
  let probe = path.dirname(file);
  for (;;) {
    // Stop condition first: the baseline (staging root) itself being a legitimate symlink (FAIL-4 compatible) is not suspicious,
    // and never probe upward beyond its literal path
    const rel = path.relative(base, probe);
    if (rel === '' || rel.startsWith(`..${path.sep}`) || rel === '..') {
      return false;
    }
    try {
      if (lstatSync(probe).isSymbolicLink()) {
        return true;
      }
    } catch {
      // component does not exist: keep probing upward
    }
    probe = path.dirname(probe);
  }
};
const safeStagingTarget = (staged, rootReal, rootLiteral) => {
  const realAncestor = verifiedRealAncestorWithin(path.dirname(staged), rootReal, rootLiteral);
  if (realAncestor === undefined) {
    return undefined;
  }
  try {
    const finalState = lstatSync(staged);
    // final component exists: reject if it is a symlink (dangling or not)
    if (finalState.isSymbolicLink()) {
      return undefined;
    }
    return realPathWithinBase(staged, rootReal);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      // final component truly does not exist: the existing chain has been verified (containment + consistency), safe
      return realAncestor;
    }
    return undefined;
  }
};

// F3 round 8: internal helpers exported as ES modules (unit tests directly pin cleanup flags and rename parent-directory
// verification semantics; round 9 adds staging-path verification); running the script directly with node keeps behavior unchanged (main
// guard is at the end of the file).
export { cleanupTempArtifact, tempCleanupReceipt, verifiedRealParentForRename, safeStagingTarget };

const recordApplied = entry => {
  appendFileSync(APPLIED_LEDGER, `${JSON.stringify(entry)}\n`, 'utf8');
};

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
  if (request.method === 'GET') {
    // Connectivity probe surface (transport probe uses a bodyless GET request)
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ok');
    return;
  }
  if (url.pathname !== '/reload') {
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
    return;
  }
  if (scenario === 'error500') {
    response.writeHead(500, { 'content-type': 'text/plain' });
    response.end('internal receiver error (scenario)');
    return;
  }

  let raw = '';
  request.on('data', chunk => {
    raw += chunk.toString('utf8');
  });
  request.on('end', () => {
    if (scenario === 'echo') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('receiver said ok, move along');
      return;
    }
    let files;
    let targetId;
    let senderDigests;
    let requestId;
    try {
      const parsed = JSON.parse(raw);
      files = Array.isArray(parsed) ? parsed : parsed.files;
      if (!Array.isArray(parsed) && parsed && typeof parsed === 'object' && typeof parsed.targetId === 'string') {
        targetId = parsed.targetId;
      }
      // F5 (correlation id): the sender generates one per send; the receiver echoes it verbatim on every receipt per the contract,
      // so the send side attributes receipts precisely to their send (out-of-order/late receipts no longer guessed via targetId+file).
      if (!Array.isArray(parsed) && parsed && typeof parsed === 'object' && typeof parsed.request_id === 'string') {
        requestId = parsed.request_id;
      }
      // F3 round 3: the sender-frozen digest is delivered with the message (file → sha256 hex string)
      if (
        !Array.isArray(parsed) &&
        parsed &&
        typeof parsed === 'object' &&
        parsed.sender_digests &&
        typeof parsed.sender_digests === 'object' &&
        !Array.isArray(parsed.sender_digests)
      ) {
        senderDigests = parsed.sender_digests;
      }
    } catch {
      files = undefined;
    }
    if (!Array.isArray(files) || files.length === 0) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'failed', reason: 'body 无 files 数组' }));
      return;
    }
    // F4/F5 echo: if targetId is given, echo targetId verbatim; if request_id is given, echo it verbatim
    // request_id (both echoes are verbatim, consistent with the receiver contract's "verbatim echo" wording).
    const withMeta = receipt => {
      let r = targetId !== undefined ? { ...receipt, targetId } : receipt;
      if (requestId !== undefined) r = { ...r, request_id: requestId };
      return r;
    };
    const receipts = [];
    // F3 round 5 (2026-11-06 review hardening): artifact paths no longer use only basename -- map by the in-message
    // relative path into a --artifact-dir substructure, so same-name files in different directories each get their own subpath,
    // no longer trampling each other; if after in-batch sanitizing they still map to the same artifact location (same-name collision) → reject the whole batch:
    // no disk writes, no ledger entries.
    // F3 round 6 (2026-11-06 review FAIL-1): artifact paths **deterministic mapping** -- no longer stripped by the in-batch
    // common ancestor (the common ancestor drifts with batch composition: subA/X.py, subB/X.py in the same batch → each maps to its own
    // subdirectory; sent as two single-file sends → both land at basename, the latter overwrites the former). Instead, always expand by the full
    // in-message relative path; the base is fixed only by the receiver staging root (--root), independent of batch composition:
    // the same file, sent singly or in a batch, lands uniquely; anything outside the staging root falls back to full absolute-path
    // structure expansion (likewise deterministic). If path safety sanitizing fails (any '..'/'.'/empty segment = escape),
    // or it maps to the same artifact location (same path repeated in the batch) → reject the whole batch: no disk writes, no
    // ledger entries.
    const stringFiles = files.filter(file => typeof file === 'string');
    const artifactSegmentsByFile = new Map();
    let batchRejectReason;
    if (stringFiles.length > 0) {
      const byKey = new Map();
      // F3 round 9 review follow-up: staging tree realpath (when it exists) -- the source path alias-check baseline
      let stagedTreeReal;
      try {
        stagedTreeReal = realpathSync(path.join(root, '.staged'));
      } catch {
        stagedTreeReal = undefined;
      }
      for (const file of stringFiles) {
        // F3 round 7 (2026-11-07 seventh review FAIL-1): eliminate in/out-of-root namespace collisions --
        // round 6 fell back to "absolute-path full-structure expansion" for files outside the staging root, but that fallback shared the same namespace with in-root
        // relative paths: /stage/tmp/X.py (in-root) mapped to tmp/X.py,
        // and /tmp/X.py (out-of-root) fallback also expanded to tmp/X.py -- batched sends overwrote each other. After the fix, **paths outside the root
        // directly reject the whole batch** (error; an absolute path outside the staging root is not allowed as an artifact target;
        // the send side likewise sends only paths inside the staging root): the artifact namespace has only one attribution, in-root relative paths,
        // so collision cannot exist by mapping rule. Path safety sanitizing and same-location collision rejection of the whole batch remain unchanged.
        const relative = path.relative(root, file);
        if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
          batchRejectReason = `产物路径在暂存根之外(--root)(${file}):拒绝整批,不写盘`;
          break;
        }
        const segments = relative.split(path.sep);
        if (relative === '' || segments.some(segment => segment === '..' || segment === '.' || segment === '')) {
          batchRejectReason = `产物相对路径清洗后不安全(${relative}):拒绝整批,不写盘`;
          break;
        }
        // F3 round 9: the '.staged' prefix belongs to the receiver staging namespace -- round 8's unique staging subdirectory expanded
        // staged copies to <root>/.staged/<relative path>; if the source path does not exclude that prefix, in the same batch
        // containing an existing <root>/.staged/X.py, the staged copy of <root>/X.py would directly overwrite that source
        // file. After the fix the source namespace and staging namespace are disjoint by mapping rule (reject the whole batch, same as
        // the path-sanitizing defense line)
        if (segments[0] === '.staged') {
          batchRejectReason = `所发文件进入接收端暂存命名空间(.staged)(${file}):拒绝整批,不写盘`;
          break;
        }
        // F3 round 9 review follow-up: lexical exclusion cannot block a symlink alias pointing to the staging tree -- root/alias
        // → root/.staged, and the same batch's staged copy of <root>/X.py overwrites exactly alias/X.py's
        // actually-pointed source file. After the fix, realpath-resolve the source file; if the result falls inside the staging tree's
        // realpath → reject the whole batch; if realpath fails but the ancestor chain contains a symlink component (dangling
        // alias) = cannot prove it is outside the staging tree -- an earlier file in the batch staging may materialize its
        // target; the read phase then "revives" it through the alias -- also reject; all-real-directory ancestors = the path truly
        // does not exist, handed to the read phase to honestly answer "the receiver cannot read the sent file"
        let sourceReal;
        try {
          sourceReal = realpathSync(file);
        } catch {
          sourceReal = undefined;
        }
        if (sourceReal === undefined) {
          // the file itself is a symlink (dangling or not -- only dangling reaches here) or the ancestor chain contains a symlink
          // component → cannot prove it is outside the staging tree; reject the whole batch before writing
          let finalIsSymlink = false;
          try {
            finalIsSymlink = lstatSync(file).isSymbolicLink();
          } catch {
            finalIsSymlink = false;
          }
          if (finalIsSymlink || hasSymlinkAncestor(file, root)) {
            batchRejectReason = `所发文件无法解析真实路径(疑似悬空符号链接别名)(${file}):拒绝整批,不写盘`;
            break;
          }
        } else if (stagedTreeReal !== undefined && realPathWithinBase(sourceReal, stagedTreeReal) !== undefined) {
          batchRejectReason = `所发文件经符号链接解析后落入接收端暂存命名空间(.staged)(${file}):拒绝整批,不写盘`;
          break;
        }
        const key = segments.join('/');
        if (byKey.has(key)) {
          batchRejectReason = `批内不同文件映射到同一产物位置(${key}):同名碰撞拒绝整批,不写盘`;
          break;
        }
        byKey.set(key, file);
        artifactSegmentsByFile.set(file, segments);
      }
    }
    if (batchRejectReason !== undefined) {
      for (const file of stringFiles) {
        receipts.push(withMeta({ status: 'failed', file, reason: batchRejectReason }));
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(receipts.length === 1 ? receipts[0] : receipts));
      return;
    }
    for (const file of files) {
      if (typeof file !== 'string') {
        continue;
      }
      // Receiver perspective: read the sent file, keep a staged copy, recompute the digest over the received content
      let content = '';
      try {
        content = readFileSync(file, 'utf8');
      } catch {
        receipts.push(withMeta({ status: 'failed', file, reason: '接收端读不到所发文件' }));
        continue;
      }
      const digest = sha256Hex(content);
      // F3 round 8 (2026-11-08 eighth review): staged copies no longer drop at the staging root by basename
      // top level -- in the same batch, <root>/sub/X.py and <root>/X.py had the same top-level staging path, and the former's
      // staging action directly overwrote the latter's **source file**. After the fix, each file, by the message relative path that has passed sanitizing/
      // collision-prevention checks, expands independently to <root>/.staged/<relative path> (same as artifact
      // mapping rules), in the same batch they do not overwrite each other and touch no source file or ledger
      const stagedSegments = artifactSegmentsByFile.get(file);
      const staged =
        stagedSegments !== undefined ? path.join(root, '.staged', ...stagedSegments) : undefined;
      try {
        if (staged !== undefined && staged !== file) {
          // F3 round 9: dual verification before staging write (containment + relative consistency) + lstat rejects symlink --
          // if any level of the .staged chain is swapped for a symlink, copyFileSync escapes/miswrites along the link,
          // after the fix any failure rejects staging this file (the residual realpath→copy instant window is recorded honestly)
          if (safeStagingTarget(staged, realpathSync(root), root) === undefined) {
            receipts.push(
              withMeta({
                status: 'failed',
                file,
                reason: `接收端暂存路径经符号链接解析后逃逸暂存根或含符号链接组件(${staged}):拒绝暂存`
              })
            );
            continue;
          }
          mkdirSync(path.dirname(staged), { recursive: true });
          copyFileSync(file, staged);
        }
      } catch (error) {
        // F3: a staging failure honestly returns failed, no longer silently ignored while still claiming it was taken in
        receipts.push(
          withMeta({
            status: 'failed',
            file,
            reason: `接收端暂存副本失败:${error instanceof Error ? error.message : String(error)}`
          })
        );
        continue;
      }
      if (mode !== 'apply') {
        receipts.push(withMeta({ status: 'accepted', file }));
        continue;
      }
      // F3 round 4: external command channel downgraded -- the command still executes (real side effects), but the receiver cannot
      // prove the artifact in the engine directory was written by this command; even exit 0 is at most accepted (unprovable
      // side effects), never claiming applied, no application ledger; command failure honestly failed.
      if (applyCommand) {
        const result = spawnSync(applyCommand, {
          shell: true,
          encoding: 'utf8',
          timeout: 30_000,
          env: {
            ...process.env,
            KODE_RELOAD_FILE: file,
            KODE_RELOAD_DIGEST: digest,
            ...(artifactDir !== undefined
              ? { KODE_RELOAD_ARTIFACT: path.join(artifactDir, path.basename(file)) }
              : {}),
            ...(senderDigests !== undefined && typeof senderDigests[file] === 'string'
              ? { KODE_RELOAD_SENDER_DIGEST: senderDigests[file] }
              : {}),
            ...(targetId !== undefined ? { KODE_RELOAD_TARGET_ID: targetId } : {})
          }
        });
        if (result.error) {
          receipts.push(
            withMeta({
              status: 'failed',
              file,
              reason: `应用命令执行失败:${result.error.message}`
            })
          );
          continue;
        }
        if (result.status !== 0) {
          const stderrTail = (result.stderr ?? '').trim().split('\n').slice(-1)[0] ?? '';
          receipts.push(
            withMeta({
              status: 'failed',
              file,
              reason: `应用命令失败(exit ${result.status})${stderrTail ? `:${stderrTail}` : ''}`
            })
          );
          continue;
        }
        receipts.push(
          withMeta({
            status: 'accepted',
            file,
            note: '外部应用命令的副作用不可证实(产物非接收端所写,证明不了是本次命令写的):降级 accepted,不自称 applied'
          })
        );
        continue;
      }
      // F3 round 4: applied path = the receiver writes the artifact itself -- if no engine artifact directory is configured it cannot write
      // the artifact and honestly returns accepted (staged only, not applied), never claiming applied
      if (artifactDir === undefined) {
        receipts.push(
          withMeta({
            status: 'accepted',
            file,
            note: '接收端未配置引擎产物目录(--artifact-dir),只暂存未应用,不自称 applied'
          })
        );
        continue;
      }
      const senderDigest =
        senderDigests !== undefined && typeof senderDigests[file] === 'string' ? senderDigests[file] : undefined;
      if (senderDigest === undefined) {
        receipts.push(
          withMeta({
            status: 'failed',
            file,
            reason: '报文缺 sender_digest(发送方冻结 digest),接收端自写产物无比对基准:不写盘不自称 applied'
          })
        );
        continue;
      }
      // The receiver writes the artifact itself: it writes the content read per the message directly to disk in the engine directory (the artifact is created by this process
      // with 'wx' exclusive self-creation + writeSync writes, so the apply path is provable)
      // F3 round 5: artifact path = a substructure mapped from the in-message relative path (no longer a bare basename)
      const artifact = path.join(artifactDir, ...artifactSegmentsByFile.get(file));
      // F3 round 6 → round 7 upgrade: symlink escape check before write -- 1) if any level of the parent directory chain is an out-of-directory
      // symlink, reject; 2) if the final component is a symlink (dangling or not, round 7 lstat) always
      // reject. On error, no write, no delete, never let the artifact land outside the engine directory through a link
      if (safeArtifactTarget(artifact) === undefined) {
        receipts.push(
          withMeta({
            status: 'failed',
            file,
            reason: `产物路径经符号链接解析后逃逸引擎目录或最终组件为符号链接(${artifact}):拒绝写入不落盘`
          })
        );
        continue;
      }
      // F3 round 5 (hardening 4) → round 7 narrowing: pre-write reading of the old artifact still serves as a "pre-existing artifact" fact check
      // -- only ENOENT counts as "nonexistent"; other read errors (EACCES/EISDIR/EIO etc.) are honestly
      // rejected without write and without touching (under round 7 temp+rename, failure cleanup no longer touches the artifact; this check
      // retains its "do not overwrite an unverifiable pre-existing artifact" semantics).
      let preReadFailure;
      try {
        readFileSync(artifact);
      } catch (error) {
        if (error && typeof error === 'object' && error.code === 'ENOENT') {
          // nonexistent: normal creation path
        } else {
          preReadFailure = error;
        }
      }
      if (preReadFailure !== undefined) {
        const preReadCode =
          preReadFailure && typeof preReadFailure === 'object' && typeof preReadFailure.code === 'string'
            ? preReadFailure.code
            : 'unknown';
        receipts.push(
          withMeta({
            status: 'failed',
            file,
            reason: `读旧产物失败(${preReadCode}):非 ENOENT,按预存在产物对待,拒绝写入且不删除`
          })
        );
        continue;
      }
      // F3 round 7: temp+rename atomic write -- the temp file is self-created exclusively ('wx'), content/digest
      // verification is all done on the temp file, and finally rename atomically replaces the artifact slot; any failure cleanup only
      // cleans the temp file; existing artifacts in the engine directory are never touched
      const tempArtifact = path.join(
        artifactDir,
        `.kode-artifact-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${path.basename(artifact)}`
      );
      let tempWriteError;
      // F3 round 8: creation success point -- only a successful 'wx' exclusive openSync return counts as "self-created"; after that
      // failures may cleanup-unlink; openSync failing outright (EEXIST etc.) → created=false,
      // and cleanup never touches the existing file on that path
      let tempCreated = false;
      // F3 round 9: at the creation success point, also fstatSync(fd) to capture dev/ino; before cleanup unlink
      // compare with the path's current state; mismatch or missing capture both skip and report rollback_skipped
      let tempCreatedStat;
      let tempFd;
      try {
        mkdirSync(path.dirname(artifact), { recursive: true });
        // 'wx' exclusive create: if anything already exists at the slot (including a symlink) → EEXIST fails directly,
        // never writing along an existing path
        tempFd = openSync(tempArtifact, 'wx');
        tempCreated = true;
        // Creation-point identity capture: fstatSync fails → createdStat missing; cleanup treats it as "identity
        // unconfirmed" and skips without blind delete (the exception is reported honestly as an apply failure via the outer catch)
        const createdState = fstatSync(tempFd);
        tempCreatedStat = { dev: createdState.dev, ino: createdState.ino };
        const payload = Buffer.from(content, 'utf8');
        const written = writeSync(tempFd, payload);
        if (written !== payload.length) {
          throw new Error(`临时文件写入不完整(${written}/${payload.length} 字节)`);
        }
        // The temp file is likewise lstat/realpath-checked before writing: it must be the regular file just created by itself,
        // and its realpath must be inside the engine directory
        const tempState = lstatSync(tempArtifact);
        if (tempState.isSymbolicLink() || realPathWithinArtifactDir(tempArtifact) === undefined) {
          tempWriteError = new Error('临时文件自身校验失败');
        }
      } catch (error) {
        tempWriteError = error;
      } finally {
        // fd is closed on every path, never leaked (likewise on fstatSync failure/write failure)
        if (tempFd !== undefined) {
          try {
            closeSync(tempFd);
          } catch {
            // a close failure does not affect error reporting
          }
        }
      }
      if (tempWriteError !== undefined) {
        const reasonBase = `应用产物落盘失败:${tempWriteError instanceof Error ? tempWriteError.message : String(tempWriteError)}`;
        receipts.push(withMeta(tempCleanupReceipt(file, tempArtifact, reasonBase, tempCreated, tempCreatedStat)));
        continue;
      }
      // After writing, recompute the artifact's sha256 (over original bytes, compared on the temp file with the sender-frozen baseline,
      // and only on match atomically replace into place)
      let artifactDigest;
      try {
        artifactDigest = sha256Hex(readFileSync(tempArtifact));
      } catch {
        receipts.push(
          withMeta(
            tempCleanupReceipt(
              file,
              tempArtifact,
              `应用后读不到应用产物(临时文件 ${tempArtifact}),无法核验应用内容`,
              true,
              tempCreatedStat
            )
          )
        );
        continue;
      }
      if (artifactDigest !== senderDigest) {
        // hash mismatch: just clear the scratch copy -- existing artifacts were never touched (no restore needed)
        receipts.push(
          withMeta(
            tempCleanupReceipt(file, tempArtifact, '应用产物 sha256 与 sender_digest 不一致', true, tempCreatedStat)
          )
        );
        continue;
      }
      // Atomic replace: before rename, realpath the parent directory and do containment + consistency dual verification (round 8
      // verifiedRealParentForRename); on pass, build the target with the resolved real parent directory --
      // no symlink component in the path; rename itself does not follow the target symlink -- a race-swapped
      // symlink is also replaced as a whole rather than escaped along a write
      let renameError;
      try {
        const realParent = verifiedRealParentForRename(path.dirname(artifact), realpathSync(artifactDir));
        if (realParent === undefined) {
          renameError = new Error('rename 目标父目录含符号链接组件或解析到引擎目录外');
        } else {
          renameSync(tempArtifact, path.join(realParent, path.basename(artifact)));
        }
      } catch (error) {
        renameError = error;
      }
      if (renameError !== undefined) {
        const reasonBase = `应用产物原子替换失败:${renameError instanceof Error ? renameError.message : String(renameError)}`;
        receipts.push(withMeta(tempCleanupReceipt(file, tempArtifact, reasonBase, true, tempCreatedStat)));
        continue;
      }
      appliedRevision += 1;
      const entry = {
        revision: appliedRevision,
        file,
        digest: artifactDigest,
        appliedBy: 'receiver-self-write',
        appliedAt: new Date().toISOString()
      };
      try {
        recordApplied(entry);
      } catch {
        // a ledger disk-write failure does not affect the receipt protocol evidence itself (revision has already incremented)
      }
      receipts.push(
        withMeta({
          status: 'applied',
          file,
          digest: scenario === 'digest-mismatch' ? artifactDigest.replace(/^./, d => (d === '0' ? '1' : '0')) : artifactDigest,
          revision: appliedRevision
        })
      );
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    // single file = single-object receipt (@http: quick action per-file wording, hotReloadReceipt
    // single-target protocol); multiple files = per-entry array (parseReloadHttpReceipts batch wording).
    response.end(JSON.stringify(receipts.length === 1 ? receipts[0] : receipts));
  });
});

// F3 round 8: main guard -- when imported (unit tests) do not start the service; direct-run behavior unchanged
const invokedAsMain = (() => {
  try {
    return import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
  } catch {
    return false;
  }
})();

if (invokedAsMain) {
  server.listen(port, '127.0.0.1', () => {
    const actual = server.address();
    process.stdout.write(`KODE_RECEIVER_PORT=${actual.port}\n`);
  });
}
