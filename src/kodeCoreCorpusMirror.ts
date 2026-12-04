import * as vscode from 'vscode';

import { interactiveActivityBeacon } from './backend/indexScheduler';
import { KodeCoreTransportError } from './backend/kodeCoreClient';
import type { KodeCoreGate } from './backend/kodeCoreGate';
import { findFilesAcrossRoots, getIndexScanRoots } from './scanRoots';

// kode2 service-track corpus mirror (2026-11-08 user directive "switch straight to rust").
// Rust's corpus environment (entity registrations/custom types/aliases/inheritance chains) only enters the store via didOpen
// of already-mirrored documents. If only the documents the user currently has open were mirrored, types.xml/entities.xml/
// alias.xml and unopened defs would be absent on the Rust side → incomplete completion types/entities/inheritance faces
// (value context could even return empty entries, worse than TS — fixed as soon as found). This module, when the service track
// is active, mirrors the workspace's full static corpus to Rust, giving it exactly the same input as TS. Best effort:
// any failure stays silent, never blocks the caller, never harms the service.
//
// KODE-RESP-007: on-disk corpus and the editor overlay have separate lifecycles. This module is a background
// snapshot, and every mirrorDocument call carries the corpus flag (fill-only on the gate side: skipped when
// the document is already registered; it never demotes an in-service document back to a disk snapshot); and before sending each file it re-checks
// the current open state — the open set captured after enumeration is only a snapshot; during readFile/yield a document may
// have been opened/modified/closed/reopened; if in service at that moment, send the editor's live content (unsaved revisions are not
// washed away by disk bytes); only a closed document sends the disk-read / snapshot-stale content.

/** Corpus discovery globs (all defs + the three corpus XML classes; same source as kode-server file_kind) */
export const CORPUS_MIRROR_GLOBS = [
  '**/*.def',
  '**/types.xml',
  '**/entities.xml',
  '**/alias.xml',
];

/**
 * KODE-RESP-006: mirror round credentials (generation + cancellation token). A new round's begin cancels the old
 * round's token; the old round checks isCurrent before register/read/send/complete, so late old results no longer
 * enter the store or the ledger (the new round has taken over the warm gate and the root table).
 */
export interface MirrorRun {
  generation: number;
  token: vscode.CancellationToken;
  /** This round is still the latest and has not been canceled. */
  isCurrent: () => boolean;
}

/** Mirror round coordinator (incrementing generation + a single in-flight cancellation source). */
export class MirrorRunCoordinator {
  private generation = 0;
  private cancelSource: vscode.CancellationTokenSource | null = null;

  /** Start a new round: cancel the old round's token, return this round's credentials. */
  begin(): MirrorRun {
    this.cancelSource?.cancel();
    this.cancelSource = new vscode.CancellationTokenSource();
    this.generation += 1;
    const generation = this.generation;
    const token = this.cancelSource.token;
    return {
      generation,
      token,
      isCurrent: () =>
        this.generation === generation && !token.isCancellationRequested,
    };
  }

  /** Cancel the current round (restart/process stop: an in-flight old round must not deliver to the new process). */
  cancel(): void {
    this.cancelSource?.cancel();
  }
}

/**
 * Global mirror round coordinator (KODE-RESP-006): shared by the four trigger sites — activation/root delta/restart/
 * config change; the restart path cancels first, then starts a new round.
 */
const corpusMirrorRuns = new MirrorRunCoordinator();

/** Cancel the in-flight mirror round (Core restart: after stopClient the old round must not deliver to the new process). */
export function cancelCorpusMirrorRuns(): void {
  corpusMirrorRuns.cancel();
}

/** Scan root provider (injectable double; defaults to the index's full scan root set) */
export type ScanRootsProvider = () => string[];

const defaultScanRoots: ScanRootsProvider = () => getIndexScanRoots();

/** languageId of corpus documents (Rust face classification: def → kbengine-def, corpus XML → xml) */
export function corpusMirrorLanguageId(fsPath: string): string {
  return fsPath.toLowerCase().endsWith('.def') ? 'kbengine-def' : 'xml';
}

/** Find dependency (injectable double; defaults to real workspace discovery) */
export type CorpusFileFinder = (
  glob: string,
  token?: vscode.CancellationToken
) => Promise<vscode.Uri[]>;

const defaultFinder: CorpusFileFinder = (glob, token) =>
  findFilesAcrossRoots(glob, null, token);

/**
 * Frame-yield step (RUST-TRACK-FREEZE-007 knife 1): after every N unique mirrored files, yield the extension
 * main thread one frame. The mirror flood of thousands of def/xml files used to be a continuous await chain, with the
 * main thread periodically preempt-yield-preempted; it felt stuck. Framing only inserts yield points; the mirror total and content are unchanged.
 */
export const MIRROR_YIELD_EVERY = 8;

/** Interactive cooldown window (same value as indexScheduler DEFAULT_INTERACTIVE_COOLDOWN_MS, single rule) */
const MIRROR_INTERACTIVE_COOLDOWN_MS = 50;

/** Yield one frame (injectable double; tests assert yield points). */
export type MirrorYieldFn = () => Promise<void>;

/**
 * Default yield: inside the scheduler's interactive cooldown window (the user just had an interactive task), wait out
 * the window first, then yield one frame of setImmediate — the mirror flood yields to interaction, reusing the
 * indexScheduler cooldown rule (the same interactiveActivityBeacon clock) instead of inventing a new test.
 */
const defaultMirrorYield: MirrorYieldFn = async () => {
  const since = performance.now() - interactiveActivityBeacon.lastAt;
  const wait = MIRROR_INTERACTIVE_COOLDOWN_MS - since;
  if (wait > 0) {
    await new Promise<void>(resolve => setTimeout(resolve, wait));
  }
  await new Promise<void>(resolve => setImmediate(resolve));
};

/**
 * Re-check the currently open document before sending (KODE-RESP-007): the open set captured after enumeration is
 * only a snapshot; the open state may have changed during readFile/yield. If in service at that moment, return the
 * live document (editor content and version as of send time); otherwise undefined (the caller falls back to the disk-read / snapshot-stale content).
 */
function findLiveDocument(fsPath: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === fsPath);
}

/**
 * Full corpus mirror for the service track: enumerate workspace corpus files and didOpen each to Rust. Open
 * documents prefer editor content (unsaved revisions must not be washed away by a disk snapshot); unopened ones
 * are read from disk. Sequential mirroring (1 lane) avoids the initialize handshake race of concurrent
 * client.start(); didOpen itself is a fire-and-forget notification with no server round trip. Zero overhead off the service
 * track / when the gate is not wired. Every send carries the corpus flag (RESP-007 fill-only; the background snapshot never demotes in-service versions).
 */
export async function mirrorCorpusToRust(
  gate: KodeCoreGate,
  findFiles: CorpusFileFinder = defaultFinder,
  scanRoots: ScanRootsProvider = defaultScanRoots,
  yieldFrame: MirrorYieldFn = defaultMirrorYield
): Promise<void> {
  if (!gate.serveFromRust()) {
    return;
  }
  // KODE-RESP-006: this round's credentials — begin cancels the old round; from then on register/read/send/
  // complete each verify isCurrent; an old round superseded by a new one stops silently (no scanCancel:
  // the warm gate ledger now belongs to the new round, and the old round's cancel would smash the new round's Warming).
  const run = corpusMirrorRuns.begin();
  const superseded = () => !run.isCurrent();
  // RUST-069-W: root lifecycle first — the root attribution of a corpus didOpen (server side
  // root_for longest prefix) depends on the root being registered; external assetsRoot roots are not part of the
  // initialize handshake; without registering first, external-root corpus lands UNROOTED (not isolated from workspace roots).
  let roots: string[] = [];
  try {
    roots = scanRoots();
  } catch {
    roots = [];
  }
  for (const root of roots) {
    if (superseded()) {
      return;
    }
    await gate.registerRoot(root).catch(() => undefined);
  }
  // Enumerate + dedupe (one file can be hit by several globs; paths are canonical fsPaths).
  // The find request carries this round's cancellation token (RESP-006: an old round's enumeration can be cut off by a new round).
  const corpusUris = new Map<string, vscode.Uri>();
  for (const glob of CORPUS_MIRROR_GLOBS) {
    try {
      const found = await findFiles(glob, run.token);
      for (const uri of found) {
        corpusUris.set(uri.fsPath, uri);
      }
    } catch {
      // A single glob's find failure continues with the set gathered so far; no wholesale abandonment.
    }
  }
  // Open documents take priority (unsaved revisions must not be washed away by a disk snapshot).
  const openByFsPath = new Map<string, vscode.TextDocument>();
  for (const doc of vscode.workspace.textDocuments) {
    openByFsPath.set(doc.uri.fsPath, doc);
  }
  // RUST-125: first-scan priority — open corpus documents mirror first (the "currently open files warm first"
  // mirror ordering face: interactive files become ready first; the rest keep discovery order). Non-corpus
  // open documents stay out of the mirror stream; open-set entries absent from discovery results are naturally missing.
  const mirrorOrder: string[] = [
    ...vscode.workspace.textDocuments
      .map(doc => doc.uri.fsPath)
      .filter(fsPath => corpusUris.has(fsPath)),
    ...corpusUris.keys()
  ];
  // RUST-074-W: warm gate wiring — this mirror run is the production first scan. begin enqueues (Warming),
  // completion pumps to Warm, interruption cancels (no fake pending left behind). Best effort: failures stay silent,
  // never blocking the mirror itself; real RPCs run as usual during Warming (server pool interactive priority).
  let mirrored = 0;
  let failed = 0;
  await gate.beginBackgroundScan(corpusUris.size).catch(() => undefined);
  const sendDocument = async (file: string, languageId: string, version: number, text: string): Promise<boolean> => {
    try {
      await gate.mirrorDocument(file, languageId, version, text, { corpus: true });
      mirrored += 1;
    } catch (error) {
      failed += 1;
      if (error instanceof KodeCoreTransportError) {
        if (!superseded()) { await gate.scanCancel().catch(() => undefined); }
        return false;
      }
    }
    return true;
  };
  // Sequential dedupe (open documents are in the keys set; already mirrored in the front, skipped in the tail).
  const seenFsPaths = new Set<string>();
  for (const fsPath of mirrorOrder) {
    if (seenFsPaths.has(fsPath)) {
      continue;
    }
    seenFsPaths.add(fsPath);
    const completed = mirrored + failed;
    if (completed > 0 && completed % MIRROR_YIELD_EVERY === 0) {
      // RUST-TRACK-FREEZE-007 knife 1: framed yielding — after every N completed files, yield the main thread one frame
      // (one extra beat of waiting inside the interactive cooldown window); the off-service-track check still runs after the yield.
      await yieldFrame();
    }
    if (!gate.serveFromRust()) {
      // If config leaves the service track during the mirror (process killed / back to ts): cancel the first scan (back to Idle,
      // no fake pending left behind), stop topping up the mirror, write no new ledger entries.
      await gate.scanCancel().catch(() => undefined);
      return;
    }
    if (superseded()) {
      // RESP-006: superseded by a new round (root change/restart/config change) — stop silently; no delivery,
      // no complete, no cancel (the warm gate ledger belongs to the new round).
      return;
    }
    const open = openByFsPath.get(fsPath);
    if (open) {
      // Re-check the open state before sending to make sure the current version is sent.
      const live = findLiveDocument(fsPath) ?? open;
      if (!await sendDocument(fsPath, live.languageId, live.version, live.getText())) { return; }
      continue;
    }
    let bytes: Uint8Array | null = null;
    try {
      bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(fsPath));
    } catch {
      bytes = null;
    }
    if (bytes === null) {
      failed += 1;
      continue;
    }
    if (superseded()) {
      // Superseded during the disk read: the stale content read is no longer sent.
      return;
    }
    // RESP-007: the document may have been opened during the disk read (the editor lane already mirrored the in-service version) — before sending,
    // re-check the open state; if open, send the editor's live content (unsaved revisions not washed away by disk bytes),
    // only when closed send the disk-read bytes; the corpus flag guarantees the gate side skips when present and never demotes.
    const live = findLiveDocument(fsPath);
    if (!await sendDocument(
      fsPath,
      live?.languageId ?? corpusMirrorLanguageId(fsPath),
      live?.version ?? 1,
      live?.getText() ?? Buffer.from(bytes).toString('utf8')
    )) { return; }
  }
  if (superseded()) {
    // Superseded before wrapping up: the old round must not record complete on the new round's ledger.
    return;
  }
  await gate.scanComplete(mirrored, failed).catch(() => undefined);
}
