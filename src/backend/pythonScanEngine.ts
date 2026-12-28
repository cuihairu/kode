import { background } from './hostResponsiveness';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  ensureAnchorScanRoot,
  findFilesAcrossRoots,
  getIndexScanRoots,
  resolveEngineSubtreeExclusions
} from '../scanRoots';
import { PY_SCAN_EXCLUDE, isEnginePythonLibPath } from './pythonScanRules';
import { IndexTaskPriority, interactiveActivityBeacon } from './indexScheduler';
import { restoreSerializedParsedPythonFile, type ScanChunkCommit } from './scanProgress';
import { raceWithBudget } from '../hoverBudget';
import { jumpLog, jumpTimeStart } from '../navigationLog';
import { getSharedFileTextCache } from './sharedFileTextCache';
import { indexLog } from './indexLog';
import { createScanStageProgressReporter } from './scanStageProgress';
import { startLanguageServiceOperation } from '../languageServiceMetrics';
import type { PythonClassIndex } from './pythonClassIndex';

/**
 * Scan-engine face of the python class index (extracted from
 * pythonClassIndex.ts, 2026-12-25): background full-scan scheduling (single
 * flight per generation), checkpoint resume, targeted pending-retry fill-ups,
 * discovery, and the on-demand request staging ladder. Functions take the
 * index instance explicitly: shared state stays on `PythonClassIndex` (tests
 * reach the fields through the instance), only the logic moved out. The facade
 * keeps one-line delegates; modules never import each other -- cross-module
 * calls route through the index's delegates (commitParsedFile / resetRoots /
 * updateFileResponsive ...), so there is no module-cycle surface.
 */

/**
 * Full-scan chunk size (ENGINE-LIB-SCAN-005 blade 4: 16 -> 4). One chunk = N
 * files of contiguous main-thread occupation (files under 256KB all go through
 * parsePythonFile, purely synchronous); the larger the chunk, the longer each
 * occupation -- lib-scale files inflated the 16-file chunk into periodic
 * foreground jank. A 4-file chunk plus yielding to an interactive cooldown
 * before each chunk compresses the background occupation's granularity to
 * something interactive work can preempt. The benefit of concurrent reads at
 * this chunk shape is compensated by pipelining between chunks (the chunk
 * itself runs as a scheduler background task).
 */
export const SCAN_CHUNK_SIZE = 4;
/**
 * Interactive cooldown window before a chunk (ENGINE-LIB-SCAN-005 blade 4; the
 * same value as indexScheduler's DEFAULT_INTERACTIVE_COOLDOWN_MS, one single
 * criterion -- the same decision shape as kodeCoreCorpusMirror's
 * defaultMirrorYield).
 */
export const SCAN_INTERACTIVE_COOLDOWN_MS = 50;
/**
 * Yielding wait duration before a chunk (a pure function; the clock read sits on
 * the caller): when the interactive beacon was just refreshed (inside the
 * cooldown window) wait until it leaves the window before parsing this chunk;
 * a stale beacon or a clock anomaly (negative difference) both return 0,
 * yielding nothing.
 */
export function scanChunkYieldDelayMs(now: number, beaconAt: number): number {
  const since = now - beaconAt;
  return since >= 0 && since < SCAN_INTERACTIVE_COOLDOWN_MS
    ? SCAN_INTERACTIVE_COOLDOWN_MS - since
    : 0;
}

const MAX_SCAN_RETRY_ATTEMPTS = 3;
/**
 * NAV-BURST-001: base backoff after a retry round that left files uncommitted.
 * Without it every query (each F12 of a rapid round-trip burst) re-booked the
 * retry immediately, so retry work kept landing in the gaps between presses.
 */
export const SCAN_RETRY_BACKOFF_MS = 2000;

/**
 * Query-side cap for waiting on a booked disk reload after a document closes.
 * A slow/re-queued reload must never stall an interactive F12: the query
 * continues against the already-indexed files, and the reload converges in
 * the background (the next query naturally sees the fresh content).
 */
const CLOSE_RELOAD_QUERY_BUDGET_MS = 200;

/**
 * F12 (Alt+<- round trip) must never sit silently in front of the on-demand
 * staging queue. Every staging phase (target file, import candidates, sibling
 * files) is bounded by this budget: on timeout the query proceeds with the
 * cache it already has; the enqueued loads keep running in the scheduler and
 * the next query sees them. Without this, one slow background chunk puts the
 * second jump behind up to 64 file loads with no log line at all.
 */
const REQUEST_STAGE_BUDGET_MS = 250;

/**
 * The whole-store knowledge entry point (APIs that must use a whole-repo
 * criterion -- class-name enumeration / MRO / descendants -- wait here).
 * Since PR5 the scan body advances in the scheduler's background: discovery =
 * a keyed initial-scan task, parsing = chunked full-reindex background tasks
 * (subject to interactive throttling); a failure does not cache a "scanned"
 * illusion -- once scanPromise is cleared, the next call re-coordinates (the
 * same semantics as before the fix).
 * Single-flight guard: only one runScheduledScan instance is allowed per
 * generation -- concurrent calls share the same scanPromise, and the
 * terminal state (success records the completed generation / failure clears
 * it) is written back by that single instance, never overwriting each other.
 */
export async function ensureScanned(index: PythonClassIndex): Promise<void> {
  // KR-AUD-28: give a booked disk reload a *bounded* head start, then carry on.
  // The old unconditional `Promise.all(reloads).then(() => ensureScanned())`
  // made every query wait for every close reload and re-entered itself while
  // the reload was still pending -- an Alt+<- round trip could park F12 for
  // seconds until the reload drained, with the queued requests then bursting
  // at once. The reload keeps converging in the background; a later query
  // sees its result.
  // IDXRECON-13: close-reload bookkeeping = the scheduler's keyed reload:*
  // singletons (in-flight only). The bounded wait is unchanged: the reload
  // converges in the background and a later query sees its result.
  {
    const reloads = index.scheduler.inflightKeys('reload:');
    if (reloads.length > 0) {
      await raceWithBudget('close-reload:query',
        Promise.all(reloads).then(() => true),
        CLOSE_RELOAD_QUERY_BUDGET_MS);
    }
  }
  if (index.scanCompletedGeneration === index.scanGeneration) {
    // The scan generation is complete, but files left behind by a failed chunk may still be pending: retry them in a targeted way (no whole-repo rescan)
    schedulePendingScanRetry(index);
    return Promise.resolve();
  }
  if (!index.scanPromise) {
    const generation = index.scanGeneration;
    index.scanPromise = runScheduledScan(index, generation)
      .then(() => {
        if (generation === index.scanGeneration) {
          index.scanCompletedGeneration = generation;
          index.notifyReadinessIfFlipped();
        }
      }, () => undefined)
      .finally(() => {
        if (generation === index.scanGeneration) {
          index.scanPromise = null;
        }
      });
  }
  return index.scanPromise;
}

/**
 * Targeted fill-up parse for files left behind by a chunk cancellation /
 * failure and for files whose parse failed (old index kept): one small
 * background chunk that re-runs loadFile per file, advancing a bounded retry
 * (MAX_SCAN_RETRY_ATTEMPTS times) on its real commit result
 * (false = nothing committed this round), so a permanently unreadable file is
 * not retried forever; if the whole chunk is cancelled again the registration
 * is kept and the next query tries again.
 */
export function schedulePendingScanRetry(index: PythonClassIndex): void {
  if (index.pendingScanRetries.size === 0) { return; }
  // NAV-BURST-001: honour the backoff booked by a previous failing round
  if (Date.now() < index.scanRetryNotBefore) { return; }
  // IDXRECON-13: retry/load de-duplication is the scheduler's keyed singleton
  // table -- `retry:<file>` / `load:<file>` keys replace the old in-flight
  // boolean guard and the staged-requests Map. Re-entrant scheduling merges
  // into the in-flight singleton (and an enqueue-level same-file same-version
  // load merges too); a merged/cancelled task does not run its body, so its
  // round is neutral -- the registration is kept and a later query retries
  // (no failure counted for work that never ran).
  //
  // NAV-BURST-001: one single-file task per file instead of one monolithic
  // full-reindex chunk -- the scheduler is single-concurrency and never
  // preempts a running task, so a monolithic chunk blocked every F12 of a
  // rapid round-trip burst until all pending files were reloaded.
  //
  // Commit result per file: the registry holds both chunk-left-behind files
  // and files whose parse failed while the old index survived -- the latter
  // always has a fileCache value, so "present in the table" is not success;
  // only this retry really committing content counts.
  // NAV-BURST-001: the backoff base is the class static (tests override it).
  const backoffMs =
    (index.constructor as { SCAN_RETRY_BACKOFF_MS?: number }).SCAN_RETRY_BACKOFF_MS
    ?? SCAN_RETRY_BACKOFF_MS;
  for (const file of [...index.pendingScanRetries.keys()]) {
    void index.scheduler
      .ensureTask(`retry:${file}`, () => ({
        kind: 'single-file-update',
        priority: IndexTaskPriority.BackgroundFull,
        filePath: file,
        version: index.revisions.get(file) ?? 0,
        run: async () => {
          const committed = await index.loadFile(file, -1);
          if (committed) {
            index.pendingScanRetries.delete(file);
            return;
          }
          const attempts = (index.pendingScanRetries.get(file) ?? 1) + 1;
          if (attempts >= MAX_SCAN_RETRY_ATTEMPTS) {
            index.pendingScanRetries.delete(file);
            jumpLog('info', () =>
              `py 待补解析重试 ${MAX_SCAN_RETRY_ATTEMPTS} 次仍未成功,放弃: ${file}`);
          } else {
            index.pendingScanRetries.set(file, attempts);
            index.scanRetryNotBefore = Date.now() + backoffMs * attempts;
          }
        }
      }), { transient: true })
      .catch(() => undefined); // cancelled / stale-dropped: keep the registration, a later query retries
  }
}

export async function runScheduledScan(index: PythonClassIndex, scanGeneration: number): Promise<void> {
  const scanMetrics = startLanguageServiceOperation('python-index-scan', {
    indexGeneration: index.generation
  });
  const scanTimer = jumpTimeStart();
  try {
    const files = await index.ensureDiscovered(scanGeneration);
    // Read / parse counts follow the "number of files attempted to be
    // processed" criterion: loadFile internally reuses an open buffer and
    // falls back on a read failure, and the precise read / parse split is
    // carried separately by the document-parse event.
    scanMetrics.countFileDiscovery(files.length);
    // ③ The cross-file ordering baseline for reverse candidates: the
    // discovery order is marked here (a first sight is not re-sorted). Chunked
    // loading is Promise.all concurrency, so completion order flips with IO
    // timing, and on-demand preloading is readdir order -- only the discovery
    // order is the stable criterion for candidate order (the root cause of the
    // CI 40470720225 red case).
    for (const uri of files) { noteFileOrder(index, uri.fsPath); }
    // SCAN-RESUME-001: checkpoint resume -- read the checkpoint into an
    // adoption plan and clear the field (the plan lives in memory).
    // Files with a matching fingerprint (mtimeMs+size) are adopted directly
    // (the direct-take path, isomorphic with disk-cache restore); drift / new
    // files / a missing checkpoint are scanned as usual. Adoption and actual
    // scanning both go through the same chunk-commit face, and the query face's
    // loading/partial criterion is unchanged (a half-finished index does not
    // serve outside prematurely).
    const filePaths = files.map(uri => uri.fsPath);
    // SCAN-RESUME-002: the async resume path -- the checkpoint read (one readFileSync +
    // JSON.parse per chunk) and the per-file fingerprint stat loop both yield to the host
    // between iterations. The sync face of the same work (loadResumePlan) blocked the event
    // loop for the whole checkpoint+stat duration on slow-disk machines (user incident
    // 2026-12-25: ~90s watchdog delay -> live lint / codeAction watchdogs past budget ->
    // Core degraded circuit tripped on parsing the repo itself).
    const resume = index.scanProgress ? await index.scanProgress.loadResumePlanAsync(filePaths) : null;
    const adoptedEntries = resume ? [...resume.adopt.values()] : [];
    const scanFiles = resume ? resume.scan : filePaths;
    index.lastScanResumeStats = { adopted: adoptedEntries.length, scanned: scanFiles.length };
    scanMetrics.countFileRead(scanFiles.length);
    scanMetrics.countFileParse(scanFiles.length);
    // WARM-VISIBILITY-004 blade B: a python full-scan start line + chunk-level
    // throttled progress, going into the unified "KBEngine Index" channel
    // (always on; progress lines reuse scanStageProgress's dual-gate
    // throttling); ENGINE-LIB-SCAN-005 blade 2: the exclusion face appears in
    // the line (the task brief's "scope changes are auditable")
    const engineExcludedRoots = resolveEngineSubtreeExclusions().length;
    // The scan roots appear in the line (the 2026-11-23 two-stage order,
    // auditable scope): from the roots in the line the user can tell "whether
    // scripts or the whole workspace tree was scanned", instead of
    // back-inferring from symptoms.
    const scanRootsLabel = getIndexScanRoots()
      .map(root => root.replace(/\\/g, '/'))
      .join(', ');
    indexLog('python-index',
      `python 类索引全扫开始:${files.length} 个文件,根=[${scanRootsLabel}](断点采纳 ${adoptedEntries.length}/实扫 ${scanFiles.length}${engineExcludedRoots > 0 ? `/已剔引擎仓子树 ${engineExcludedRoots} 处` : ''})`);
    const pyProgress = createScanStageProgressReporter({
      label: 'python 类索引',
      total: files.length,
      report: detail => {
        indexLog('python-index', detail);
        // A warm-up waiter is attached: mirror the same detail to the status bar message (the class index enters the status bar)
        index.scanDetailSink?.(detail);
      }
    });
    // Chunked enqueue: one background task per chunk, and between chunks the
    // scheduler may preempt with interactive tasks (RequestLocal single-file
    // parses / current-file updates), so the full scan no longer monopolizes
    // the main thread.
    const batches: string[][] = [];
    const handles = [];
    if (adoptedEntries.length > 0) {
      // Adoption pseudo-chunk: checkpoint entries restored to Maps go through
      // commitParsedFile (no re-read, no re-parse).
      // It is also booked as a chunk: if the task is cancelled / fails, this
      // batch of files follows the same failedFiles -> pending-retry criterion.
      const adoptedPaths = adoptedEntries.map(entry => entry.path);
      batches.push(adoptedPaths);
      handles.push(index.scheduler.enqueue({
        kind: 'full-reindex',
        priority: IndexTaskPriority.BackgroundFull,
        run: async () => {
          // Invalidated generation change: a stale chunk is dropped outright (an old generation's results must not overwrite the new generation's state)
          if (scanGeneration !== index.scanGeneration) { return; }
          for (let i = 0; i < adoptedEntries.length; i += 1) {
            const entry = adoptedEntries[i];
            index.commitParsedFile(
              entry.path, restoreSerializedParsedPythonFile(entry.parsed), entry.version, 0);
            if ((i + 1) % 32 === 0) {
              // yield to the host between commit batches: the restore is a
              // synchronous Map rebuild per file, hundreds of them back to
              // back would hold the event loop again (SCAN-RESUME-002)
              await new Promise<void>(resolve => setImmediate(resolve));
            }
          }
          pyProgress.step(adoptedEntries.length);
          jumpLog('info', () =>
            `py 全扫断点恢复:采纳 ${adoptedEntries.length} 个文件(直取,不重读不重解析)`);
          indexLog('python-index',
            `py 全扫断点恢复:采纳 ${adoptedEntries.length} 个文件(直取,不重读不重解析)`);
        }
      }));
    }
    for (let offset = 0; offset < scanFiles.length; offset += SCAN_CHUNK_SIZE) {
      const batch = scanFiles.slice(offset, offset + SCAN_CHUNK_SIZE);
      const chunkIndex = batches.length;
      batches.push(batch);
      handles.push(index.scheduler.enqueue({
        kind: 'full-reindex',
        priority: IndexTaskPriority.BackgroundFull,
        run: async () => {
          // Invalidated generation change: a stale chunk is dropped outright (an old generation's results must not overwrite the new generation's state)
          if (scanGeneration !== index.scanGeneration) { return; }
          // ENGINE-LIB-SCAN-005 blade 4: yield to the interactive cooldown
          // window -- when the beacon was just refreshed (an interactive task
          // in flight or just finished), first wait out the window before
          // parsing this chunk (the same beacon source as FREEZE blade 1b, the
          // same decision shape as defaultMirrorYield), so the background
          // occupation yields to interactive work.
          const yieldMs = scanChunkYieldDelayMs(performance.now(), interactiveActivityBeacon.lastAt);
          if (yieldMs > 0) {
            await new Promise<void>(resolve => setTimeout(resolve, yieldMs));
          }
          const unmarkReading = index.scheduler.markReading(batch);
          const results = await Promise.all(batch.map(file =>
            background.run(async () => scanGeneration === index.scanGeneration && await index.loadFile(file, -1)).then(committed => (committed ? file : null), () => null)))
            .finally(unmarkReading);
          pyProgress.step(results.filter(file => file !== null).length);
          // SCAN-RESUME-001: this chunk's committed files land in the
          // checkpoint (the fingerprint is stat-ed against the disk; a write
          // failure is silent, the checkpoint is only an accelerator); nothing
          // lands after a generation change (old-generation entries must not
          // mix into a new round's checkpoint)
          if (index.scanProgress && scanGeneration === index.scanGeneration) {
            const commits: ScanChunkCommit[] = [];
            for (const file of results) {
              if (file === null) { continue; }
              const cached = index.fileCache.get(file);
              if (cached) {
                commits.push({ path: file, version: cached.version, parsed: cached.parsed });
              }
            }
            // SCAN-RESUME-003: async persistence (fs.promises stat/write) --
            // the sync face froze the host per chunk on slow disks
            void index.scanProgress.recordChunkAsync(chunkIndex, commits);
          }
        }
      }));
    }
    // Collect per-chunk terminal states: a cancelled / failed chunk no longer
    // has its rejection swallowed one by one while the generation is still
    // marked complete -- that would leave this batch of files (at most
    // SCAN_CHUNK_SIZE per chunk) permanently absent without ever being
    // parsed and with no later retry.
    const outcomes = await Promise.all(
      handles.map(handle => handle.wait.then(() => 'completed', () => 'failed' as const))
    );
    if (scanGeneration !== index.scanGeneration) {
      scanMetrics.end('cancelled');
      return;
    }
    const failedFiles = batches.flatMap((batch, index_) =>
      outcomes[index_] === 'completed' ? [] : batch);
    if (failedFiles.length > 0) {
      for (const file of failedFiles) {
        if (!index.fileCache.has(file)) { index.pendingScanRetries.set(file, 1); }
      }
      jumpLog('info', () =>
        `py 全扫有 ${failedFiles.length} 个文件未随分块解析,已登记待补(后续查询定向重试)`);
      indexLog('python-index',
        `py 全扫有 ${failedFiles.length} 个文件未随分块解析,已登记待补(后续查询定向重试)`);
    } else {
      // No failed chunks this round: clear the table of pending files that
      // this round's full pass covered. With RESP-002, discovery no longer
      // occupies a scheduler execution slot, so on-demand fill-up and the full
      // scan's wrap-up can run concurrently -- entries registered but not in
      // this round's discovery set were registered on demand during the scan
      // and are not covered by this round, so they must not be deleted by
      // mistake.
      const covered = new Set(filePaths);
      for (const file of [...index.pendingScanRetries.keys()]) {
        if (covered.has(file)) { index.pendingScanRetries.delete(file); }
      }
      // SCAN-RESUME-001/003: a zero-failure full wrap-up -- the checkpoint's
      // mission is done, clear the field (a partial failure / cancellation does
      // not complete: the recorded chunks stay on disk and the next round
      // resumes from the checkpoint). Async face: ~183 unlinkSync froze the
      // host on slow disks.
      void index.scanProgress?.completeAsync();
    }
    jumpLog('info', () =>
      `py 全仓索引完成 ${files.length} 个文件(断点采纳 ${adoptedEntries.length}/实扫 ${scanFiles.length})`
      + ` → 类 ${index.byName.size} 个,${scanTimer()}ms(调度器分块后台执行)`);
    pyProgress.finish();
    // WARM-VISIBILITY-004 blade B: the completion line is mirrored into the unified channel (the timing reads the same segment's wall clock)
    indexLog('python-index', () =>
      `py 全仓索引完成 ${files.length} 个文件(断点采纳 ${adoptedEntries.length}/实扫 ${scanFiles.length})`
      + ` → 类 ${index.byName.size} 个`);
    scanMetrics.end('ok');
  } catch (error) {
    scanMetrics.end('error');
    // A scan failure does not block jumping, but ensureScanned's single-flight
    // guard must sense it: after the rethrow the completed generation is not
    // booked and scanPromise is cleared, so the next call re-coordinates (the
    // same pre-fix semantics of "a failure does not cache a scanned
    // illusion").
    if (scanGeneration === index.scanGeneration) { throw error; }
  }
}

/**
 * File discovery (an in-class, generation-keyed single flight) serves only the
 * background full scan; known files a request needs are filled in on demand,
 * targeted by path. A same-generation cache is reused directly; a generation
 * change or a failure allows re-discovery.
 *
 * RESP-002: discovery does not go through the scheduler -- when the single
 * concurrency execution slot is held by the await of a repo-wide findFiles,
 * RequestLocal known-path fill-ups are also forced to queue (asynchronous
 * disk scanning yields the JS event loop but not the scheduler execution
 * slot; during a slow external directory / unfinished findFiles,
 * high-priority tasks stay queued). Once the discovery wait is separated
 * from interactive execution, chunked parsing still goes through the
 * scheduler and interactive tasks may preempt between chunks.
 */
export async function ensureDiscovered(index: PythonClassIndex, scanGeneration: number): Promise<vscode.Uri[]> {
  if (index.discoveredFiles && index.discoveredGeneration === scanGeneration) {
    return index.discoveredFiles;
  }
  if (!index.discoveredInFlight || index.discoveredInFlight.generation !== scanGeneration) {
    index.discoveredInFlight = {
      generation: scanGeneration,
      promise: (async () => {
        // ENGINE-LIB-SCAN-005 blade 1: the engine repo's Python standard
        // library mirror (kbe/scripts/common/Lib) is pruned out of business
        // scanning by path shape -- post-filtering the workspace glob results
        // + pruning the external-root traversal.
        // The anchor root goes first (the 2026-11-23 two-stage order): when
        // configuration / derivation / folder top level are all absent, the
        // scripts root is located by the engine's default layout, and the bare
        // workspace glob fallback is no longer triggered.
        await ensureAnchorScanRoot().catch(() => null);
        const files = await findFilesAcrossRoots(
          '**/*.py',
          PY_SCAN_EXCLUDE,
          undefined,
          fsPath => !isEnginePythonLibPath(fsPath)
        );
        // Generation-change guard: a late old-generation discovery does not
        // land in the cache (scanGeneration has advanced; the result is
        // irrelevant; the next call re-discovers per the new generation).
        if (scanGeneration === index.scanGeneration) {
          index.discoveredFiles = files;
          index.discoveredGeneration = scanGeneration;
        }
      })()
    };
  }
  const flight = index.discoveredInFlight;
  try {
    await flight.promise;
  } catch (error) {
    // A failure does not cache a "discovered" illusion (the same criterion as
    // a first-scan failure): a same-generation error is rethrown for the
    // first scan to book; a generation-change error is silent (the result is
    // already irrelevant, the new generation's single flight has taken over).
    if (scanGeneration === index.scanGeneration) { throw error; }
  } finally {
    if (index.discoveredInFlight === flight) { index.discoveredInFlight = null; }
  }
  return index.discoveredFiles ?? [];
}

/**
 * IDXRECON-14: the target file of an interactive request is parsed in place
 * instead of queueing behind the scan backlog. The scheduler is
 * single-concurrency and never preempts a running task, so on-demand loads
 * only run between background chunks; under a 2k-file re-scan every F12
 * spent its whole stage budget (250ms, recorded as a stage:target-file
 * timeout) waiting for a slot. The read+parse is pure CPU on a tiny file
 * (no IO wait), so running it directly neither starves nor reorders the
 * scan: the one cost is that it delays the running chunk's pump by the parse
 * time. The scheduler's load:<file> singleton is drained before the direct
 * path, so no stale queued load later re-commits the file.
 */
export async function loadFileNow(index: PythonClassIndex, filePath: string): Promise<void> {
  if (index.fileCache.has(filePath)) { return; }
  // A running chunk is reading this file right now: queue behind it instead.
  if (index.scheduler.isReading(filePath)) { return index.loadFileOnDemand(filePath); }
  index.scheduler.cancelKeyed(`load:${filePath}`, 'direct-load');
  await index.loadFile(filePath, -1).catch(() => undefined);
}

/**
 * On-demand single-file parse of the files a request needs (②): enqueued at
 * RequestLocal priority, ahead of the background full chunks; concurrent
 * requests for the same file merge into one queue entry (the scheduler merges
 * the same version + local de-duplication).
 */
export function loadFileOnDemand(index: PythonClassIndex, filePath: string): Promise<void> {
  if (index.fileCache.has(filePath)) {
    return Promise.resolve();
  }
  // IDXRECON-13: in-flight de-duplication lives in the scheduler's keyed
  // table (one job per key), not an ad-hoc Map<path, Promise>. The key starts
  // with 'load:' so removeRoot/invalidate bulk cleanup can cancel queued
  // loads under a root through cancelKeyed('load:').
  return index.scheduler
    .ensureTask(`load:${filePath}`, () => ({
      kind: 'single-file-update',
      priority: IndexTaskPriority.RequestLocal,
      filePath,
      version: index.revisions.get(filePath) ?? 0,
      run: async () => { await index.loadFile(filePath, -1); }
    }), { transient: true })
    .catch(() => undefined);
}

/**
 * INDEX-READY-FASTPATH 的完备性核对:目标已入缓存且扫描已收敛时,列出
 * 「扫描快照里应该有、但现在没入缓存」的候选(import 候选 + 同目录邻接,
 * 与 stageRequestFiles 正常路径同一清单)。空 = 确无可补,才可整体跳过;
 * 非空 = 扫描发现之后外部新建/被 invalidate 摘掉的文件,须走补齐路径。
 * 读目录失败(目录被删)返回 null = 无法判定,视为可跳过(维持旧 fastpath
 * 语义,不因目录问题强行走全程)。
 */
async function stageMissingCandidates(index: PythonClassIndex, filePath: string): Promise<string[] | null> {
  const missing: string[] = [];
  try {
    const cached = index.fileCache.get(filePath);
    const seenTargets = new Set<string>();
    for (const binding of cached?.parsed.imports?.values() ?? []) {
      for (const target of index.importModuleCandidates(filePath, binding.module)) {
        if (seenTargets.has(target)) { continue; }
        seenTargets.add(target);
        if (!index.fileCache.has(target)) { missing.push(target); }
      }
    }
    const dir = path.dirname(filePath);
    const siblings = (await fs.promises.readdir(dir))
      .filter(name => name.toLowerCase().endsWith('.py')).sort();
    for (const sibling of siblings.slice(0, 64)) {
      const target = path.join(dir, sibling);
      if (!index.fileCache.has(target) && !seenTargets.has(target)) { missing.push(target); }
    }
  } catch {
    return null;
  }
  return missing;
}

/**
 * Definition request pre-staging (②): fill the index with the files this
 * request may need -- ① the query file itself; ② the module candidate paths
 * of its imports (the same criterion as resolveSymbol); ③ same-directory
 * sibling .py files (implicit nearby references; the cap prevents reading a
 * large directory in full).
 * Candidates are filled in import search order, then in same-directory
 * filename order; the whole path only needs known paths.
 * Everything goes through RequestLocal single-file tasks, with no wait for
 * the whole-repo discovery.
 */
export async function stageRequestFiles(index: PythonClassIndex, filePath: string,
  token?: vscode.CancellationToken): Promise<void> {
  if (token?.isCancellationRequested) { return; }
  const stageStartedAt = Date.now();
  const base = path.basename(filePath);
  // INDEX-READY-FASTPATH: when the scan has converged and the target file is
  // already indexed, imports/siblings were filled by that very scan -- there
  // is nothing to stage. Re-walking them on every F12 (and re-logging "进入")
  // was pure churn that queued redundant work in front of the next query.
  // 2026-12-10 修正:「扫描已填充」只覆盖扫描发现快照里的文件——扫描之后
  // 外部新建的邻接 .py(未入 fileCache)不在其中,而 invalidate 对未入索引
  // .py 是显式 no-op(create/change 通知不得重启扫描),fastpath 直接跳过
  // 就永远看不见它(红例:pythonMixinNavigation「新文件入索引」臂)。跳过前
  // 先核对 import 候选/同目录邻接确实都已入缓存,缺一个就照常补齐。
  if (index.scanCompletedGeneration === index.scanGeneration &&
      index.fileCache.has(filePath)) {
    const missing = await stageMissingCandidates(index, filePath);
    if (missing === null || missing.length === 0) {
      jumpLog('debug', () => `按需解析跳过(索引已收敛且目标已缓存) ${base}`);
      return;
    }
    jumpLog('debug', () =>
      `按需解析进入 ${base} (索引已收敛但有未入索引邻接 ${missing.length} 个: ${missing.slice(0, 4).map(item => path.basename(item)).join(', ')})`);
  }
  jumpLog('debug', () => `按需解析进入 ${base} (F12 分段预算 ${REQUEST_STAGE_BUDGET_MS}ms)`);
  // Alt+<- may close a document while a follow-up F12 is already in flight.
  // A dirty close books a disk reload that first strips this file from the
  // class index; loading it on demand in parallel would race that reload and
  // can leave the runtime class missing for the second jump. Wait for the
  // booked reload before deciding the file is cacheable.
  const closeReloads = index.scheduler.inflightExact(`reload:${filePath}`);
  if (closeReloads.length > 0) {
    jumpLog('debug', () => `按需解析等待关闭重载(有上限): ${base}`);
    await raceWithBudget('stage:close-reload',
      Promise.all(closeReloads).then(() => true),
      CLOSE_RELOAD_QUERY_BUDGET_MS, token);
    if (token?.isCancellationRequested) { return; }
  }
  // Phase 1: the target file. On budget expiry continue with whatever is cached;
  // the queued load is not cancelled and converges in the background.
  if (!index.fileCache.has(filePath)) {
    // IDXRECON-14: the target is what this press is waiting on; parsing it
    // directly avoids the scan queue (see loadFileNow).
    await raceWithBudget('stage:target-file',
      index.loadFileNow(filePath).then(() => true),
      REQUEST_STAGE_BUDGET_MS, token);
  }
  if (token?.isCancellationRequested) { return; }
  jumpLog('debug', () => `按需解析目标文件 ${base} ${Date.now() - stageStartedAt}ms cached=${index.fileCache.has(filePath)}`);
  const cached = index.fileCache.get(filePath);
  if (!cached) {
    jumpLog('debug', () => `按需解析目标文件不可读, 降级为 miss: ${base}`);
    return; // the file is unreadable: later resolution degrades to a miss
  }
  // Audit finding (:183): import-derived candidates are real dependencies and
  // must not be cut at 64 in order -- the cut would silently skip the real
  // dependencies later in a file with many imports, and the first jump query
  // would miss. Import candidates are filled in full; the sibling-directory
  // candidates keep their cap (preventing a full read of a large directory, an
  // explicit criterion rather than a silent dependency drop).
  const importTargets: string[] = [];
  const seenTargets = new Set<string>();
  for (const binding of cached.parsed.imports?.values() ?? []) {
    // Staging every theoretical root candidate made each import fan out to
    // dozens of failed reads (especially in shallow temp/demo workspaces),
    // exhausting the interactive budget before late real imports were read.
    // Keep every cached/on-disk candidate in resolver order: KBEngine script
    // roots may intentionally expose the same module name in more than one
    // context, while nonexistent probes are not useful staging work.
    for (const target of index.importModuleCandidates(filePath, binding.module)) {
      if (seenTargets.has(target) ||
          (!index.fileCache.has(target) && !fs.existsSync(target))) { continue; }
      seenTargets.add(target);
      importTargets.push(target);
    }
  }
  // Phase 2: import dependencies, bounded overall (not per batch -- a file
  // with hundreds of imports must not hold F12 for hundreds of budgets).
  const missingImports = importTargets.filter(target => !index.fileCache.has(target));
  if (missingImports.length > 0) {
    // IDXRECON-14: the imports this file names are as important as the file
    // itself, so the interactive request parses them in place too (siblings
    // below stay queued: they are a heuristic pre-fill, not a dependency).
    // Unknown candidates (staging probes that do not exist) cost a stat and
    // are skipped, so a batch that only skips never waits for the scan slot.
    const loadImports = async (): Promise<void> => {
      // The candidate list is uncapped for correctness, but loading it in
      // groups of eight made a moderate 80-import file exceed the interactive
      // staging budget on Windows. Keep concurrency bounded while avoiding
      // excessive sequential waves.
      const batchSize = 128;
      for (let offset = 0; offset < missingImports.length; offset += batchSize) {
        const batch: Promise<void>[] = [];
        const batchEnd = Math.min(offset + batchSize, missingImports.length);
        for (let index_ = offset; index_ < batchEnd; index_ += 1) {
          if (token?.isCancellationRequested) { return; }
          batch.push(index.loadFileNow(missingImports[index_]));
        }
        await Promise.all(batch);
      }
    };
    await raceWithBudget('stage:imports',
      loadImports().then(() => true),
      REQUEST_STAGE_BUDGET_MS, token);
  }
  if (token?.isCancellationRequested) { return; }
  jumpLog('debug', () => `按需解析 import ${base} ${Date.now() - stageStartedAt}ms targets=${importTargets.length}`);
  // Phase 3: sibling files, bounded overall; the queued loads still converge.
  try {
    const dir = path.dirname(filePath);
    const siblings = (await fs.promises.readdir(dir))
      .filter(name => name.toLowerCase().endsWith('.py')).sort();
    const missingSiblings = siblings.slice(0, 64)
      .map(sibling => path.join(dir, sibling))
      .filter(target => !index.fileCache.has(target) && !seenTargets.has(target));
    if (missingSiblings.length > 0) {
      const loadSiblings = async (): Promise<void> => {
        for (let offset = 0; offset < missingSiblings.length; offset += 8) {
          if (token?.isCancellationRequested) { return; }
          await Promise.all(missingSiblings.slice(offset, offset + 8).map(target => index.loadFileOnDemand(target)));
        }
      };
      await raceWithBudget('stage:siblings',
        loadSiblings().then(() => true),
        REQUEST_STAGE_BUDGET_MS, token);
    }
  } catch {
    // The directory cannot be listed (deleted / no permission): degrade to a miss
  }
  jumpLog('debug', () => `按需解析结束 ${base} ${Date.now() - stageStartedAt}ms`);
}

/**
 * Fill in files by name at a fixed point (②'s backstop): under the
 * conventional one-class-per-file layout, when a resolution misses, a
 * same-name-as-class glob (star star slash &lt;ClassName&gt;.py) fills in the
 * candidate files and retries once -- the cost is one targeted discovery, not
 * a whole-repo scan.
 */
export async function stageClassNameFiles(index: PythonClassIndex, names: string[],
  token?: vscode.CancellationToken): Promise<void> {
  if (token?.isCancellationRequested) { return; }
  const unique = [...new Set(names.filter(name => /^[A-Za-z_]\w*$/.test(name)))].slice(0, 8);
  const discovered = await Promise.all(unique.map(async name => {
    try {
      return await findFilesAcrossRoots(
        `**/${name}.py`,
        PY_SCAN_EXCLUDE,
        token,
        fsPath => !isEnginePythonLibPath(fsPath)
      );
    } catch {
      return [];
    }
  }));
  if (token?.isCancellationRequested) { return; }
  const missing = discovered.flat().map(uri => uri.fsPath)
    .filter(target => !index.fileCache.has(target)).slice(0, 16);
  for (let offset = 0; offset < missing.length; offset += 8) {
    if (token?.isCancellationRequested) { return; }
    await Promise.all(missing.slice(offset, offset + 8).map(target => index.loadFileOnDemand(target)));
  }
}

/** File discovery order mark: called synchronously only when the full scan's
 * discovery list lands (preserving the first-sight order with no
 * re-sorting) -- the load entry point must not record it: on-demand
 * pre-staging (stageRequestFiles) uses readdir order, which would pollute
 * the discovery order. */
function noteFileOrder(index: PythonClassIndex, filePath: string): void {
  if (!index.fileOrder.has(filePath)) {
    index.fileOrder.set(filePath, index.nextFileOrder++);
  }
}

export async function loadFile(index: PythonClassIndex, filePath: string, version: number): Promise<boolean> {
  const revision = index.revisions.get(filePath) ?? 0;
  index.revisions.set(filePath, revision);
  // Read failures and parse failures are routed apart (audit finding: the two
  // originally shared one catch, so a parse-thread crash would also delete
  // the old class index of a file that still exists). Read failure = the file
  // was deleted / is unreadable, so withdrawing the index is correct; parse
  // failure = the content was read and the file is still on disk, so the old
  // index must be kept and a pending retry registered.
  // Return value: false = this attempt committed no content (pending retry,
  // bounded); true = committed or a harmless early exit.
  let open: Pick<vscode.TextDocument, 'fileName' | 'version' | 'getText'> | undefined;
  let content: string;
  try {
    open = vscode.workspace.textDocuments?.find(doc => doc.fileName === filePath) ?? index.documents.get(filePath);
    // 2026-11-24: the disk leg goes through the shared raw-text cache; a failure is thrown as-is, and the read-failure / parse-failure split is unchanged.
    content = open
      ? open.getText()
      : (await getSharedFileTextCache().readThroughAsync(filePath, p => fs.promises.readFile(p, 'utf8'))).text;
  } catch {
    // A removed/unreadable file must not leave navigable stale classes.
    // PR5: a file that never entered the index (a staging probe's candidate path
    // does not exist etc.) only records its version and leaves the class set /
    // MRO / composition roots alone -- otherwise the probing read would
    // repeatedly wash away the derived state.
    if ((index.revisions.get(filePath) ?? 0) === revision) {
      const wasIndexed = index.fileCache.has(filePath);
      if (wasIndexed) {
        index.unindexFile(filePath, { invalidateNames: true });
        index.fileCache.delete(filePath);
        index.fileOrder.delete(filePath);
        index.bumpMroFileEpoch(filePath);
        index.generation += 1;
        index.indexVersions.classes += 1;
        index.indexVersions.mro += 1;
        index.resetRoots('other', 'hard');
      }
    }
    return false;
  }
  try {
    if ((index.revisions.get(filePath) ?? 0) !== revision) { return true; }
    await index.updateFileResponsive(filePath, content, open?.version ?? version, revision);
    return true;
  } catch {
    // Parse failure (the parse thread crashed / was disabled / a postMessage
    // exception): the file is still on disk, so the old class index is kept --
    // deleting it would leave hover / jumping blank in whole sections until the
    // worker recovers, and the file would be absent out of thin air until the
    // next successful parse. A pending retry is registered (the same channel as a
    // chunk failure, bounded at MAX_SCAN_RETRY_ATTEMPTS, with an existing
    // count left unreset so repeated crashes cannot bypass the cap), and later
    // queries fill it in through schedulePendingScanRetry.
    if (!index.pendingScanRetries.has(filePath)) {
      index.pendingScanRetries.set(filePath, 1);
    }
    jumpLog('info', () => `py 解析失败(保留旧索引,已登记待补重试): ${filePath}`);
    return false;
  }
}
