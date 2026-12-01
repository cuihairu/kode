/**
 * File-change metadata · index-side consumer (python index event leg).
 *
 * The hot-reload audit leg lives in src/hotReload.ts (auditLine then one
 * metadata line per file); this module is the python index event leg: events
 * delivered by the merger → lazily parse the metadata → write to the existing
 * jumpLog channel (prefix [kode-jump], where index maintenance logs already go
 * today, e.g. "py parse failed").
 *
 * Rules:
 * - Reuses the existing kbengine.jumpLog switch (default off) — **zero IO when
 *   off** (not even a parse is started), no new setting, no new output channel;
 * - Parsing is lazily asynchronous: the rule that old subscribers receive
 *   synchronously is untouched, failures are silent (no unhandled rejections);
 * - The line format shares formatFileChangeMeta with the hot-reload audit (one
 *   line shows module/process/sha256/version).
 * This module imports navigationLog (which pulls vscode), hence it is kept
 * apart from the pure fileChangeMeta logic.
 */

import { formatFileChangeMeta, type FileChangeMetaResolver } from './fileChangeMeta';
import { isJumpLogEnabled, jumpLog } from '../navigationLog';
import type { SharedFileEvent } from './sharedFileEvents';

/**
 * Log one index-side file-change metadata line. Returns at once when jumpLog is
 * off (zero IO); parse failures are silent — a missing log line beats dragging
 * an unhandled rejection through the watcher callback chain.
 */
export function logIndexFileChangeMeta(
  resolver: FileChangeMetaResolver,
  event: SharedFileEvent
): void {
  if (!isJumpLogEnabled()) {
    return;
  }
  void resolver.metaFor(event).then(
    meta => jumpLog('info', () => `py 变更 ${formatFileChangeMeta(meta)}`),
    () => undefined
  );
}
