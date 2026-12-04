import * as path from 'path';
import * as vscode from 'vscode';
import { discoverNativeBinary } from './backend/nativeBinary';

import { KodeCoreGate, type KodeCoreGateConfig, ShadowDiffEntry } from './backend/kodeCoreGate';
import { cancelCorpusMirrorRuns, mirrorCorpusToRust } from './kodeCoreCorpusMirror';
import {
  KodeCoreHealthLightController,
  type CoreHealthGateSnapshot,
} from './kodeCoreHealthLight';
import { writeCoreBackendMode } from './kodeCoreBackendSwitch';
import { l10nText } from './nlsRuntime';
import { getIndexScanRoots, resetScanRootCache } from './scanRoots';
import { setKodeCoreShadowGate } from './backend/kodeCoreShadowFaces';

// kode2 PR-012: the extension assembly of the dual-track traffic gate (the setting defaults off, the assembly is zero-behavior-difference).
// Duty: reads the kbengine.core.* config -> syncs gate state; in shadow mode creates an output channel wired to the diff
// log; a kill switch (ts/illegal value) stops the Rust process and removes the channel; registers the diff-log viewer
// command. No mode ever changes the provider serving path — Rust results go to the log only.

export const CORE_SHADOW_CHANNEL_NAME = 'KBEngine Core Shadow';
export const SHOW_SHADOW_DIFF_LOG_COMMAND = 'kbengine.core.showShadowDiffLog';
/** KODE-COREDISCOVER-001: debounce for batched bin/ file events (installers drop
 * the binary set in quick bursts; one rediscovery per burst). */
export const CORE_BIN_REDISCOVER_DEBOUNCE_MS = 300;

/** Re-run the packaged-binary discovery and apply the resulting gate config.
 * The gate itself only caches what activation-time discovery produced, so after
 * the bin/ files land this must be called before health surfaces show the
 * current truth. */
const rediscoveryRefreshers = new Set<() => void>();

/** Register the existing health/status refresh surface to run after a
 * bin/ re-discovery. The registry keeps the wiring one-directional: the gate
 * assembly owns the event, the status assembly owns the refresh function. */
export function registerCoreRediscoveryRefresh(refresh: () => void): vscode.Disposable {
  rediscoveryRefreshers.add(refresh);
  return {
    dispose: () => {
      rediscoveryRefreshers.delete(refresh);
    }
  };
}

/** Test-only: drop refreshers registered by a prior activation. */
export function resetCoreRediscoveryRefreshersForTests(): void {
  rediscoveryRefreshers.clear();
}

export function rerediscoverCore(gate: KodeCoreGate, extensionRoot: string): void {
  const before = gate.state;
  gate.setConfig(readCoreGateConfig(extensionRoot));
  const after = gate.state;
  // A late-landing or replaced binary flips the serving track, or restarts the
  // client on an empty corpus (setConfig stops the old client on a path change).
  // Until the corpus is mirrored again the Rust face answers "no references"
  // with full authority, so re-mirror on exactly those transitions.
  if (before.serverPath !== after.serverPath) {
    cancelCorpusMirrorRuns();
  }
  if (before.servingMode !== after.servingMode || before.serverPath !== after.serverPath) {
    void mirrorCorpusToRust(gate);
  }
  for (const refresh of rediscoveryRefreshers) {
    refresh();
  }
}

function formatDiffEntry(entry: ShadowDiffEntry): string {
  const parts = [`#${entry.seq}`, entry.timestamp, entry.verdict, entry.method];
  if (entry.uri) {
    parts.push(entry.uri);
  }
  if (entry.detail) {
    parts.push(entry.detail);
  }
  return parts.join(' | ');
}

/**
 * Auto-discovers the kode-server binary (the 2026-11-08 user order: the plugin must not make users hand-type
 * a server path; when serverPath is not explicitly configured, first probe the bundled bin, then the source
 * build paths). A hit returns the absolute path; all misses return '' (the caller falls back to ts, no false kill).
 */
export function discoverKodeServerBinary(extensionRoot: string): string {
  return discoverNativeBinary(extensionRoot, 'kode-server');
}

/** Reads the current kbengine.core.* config (fresh every read, no cache invalidation); when serverPath is unset,
 * auto-discovery runs from extensionRoot (empty = auto-discovery also missed). */
export function readCoreGateConfig(extensionRoot?: string): KodeCoreGateConfig {
  const config = vscode.workspace.getConfiguration('kbengine');
  const configured = config.get<string>('core.serverPath', '');
  let serverPath = configured;
  if (!serverPath && extensionRoot) {
    serverPath = discoverKodeServerBinary(extensionRoot);
  }
  return {
    backend: config.get<string>('core.backend', 'rust'),
    serverPath,
    shadowTimeoutMs: config.get<number>('core.shadow.timeoutMs', 2000),
  };
}

/**
 * RUST-069-W: the scan-root set delta (last synced snapshot -> current) — folder add/remove and
 * assetsRoot switches all go through this face, registering added roots, removing gone ones.
 * A pure function (the unit-test face); paths are canonical fsPath, set semantics do no case folding.
 */
export function diffScanRoots(
  previous: ReadonlySet<string>,
  current: readonly string[]
): { added: string[]; removed: string[] } {
  const currentSet = new Set(current);
  const removed = [...previous].filter(root => !currentSet.has(root));
  const added = current.filter(root => !previous.has(root));
  return { added, removed };
}

/**
 * RUST-149 batch 2: root delta -> gate action sequence (testable pure logic) — removal fan-out cleanup
 * precedes registration, added roots get mirrors backfilled; returns the new snapshot as the next delta
 * baseline (setup rolls lastSyncedRoots forward with the return value after each event).
 */
export function syncRootDiffToGate(
  gate: Pick<KodeCoreGate, 'removeRoot' | 'registerRoot'>,
  lastSyncedRoots: ReadonlySet<string>,
  current: readonly string[],
  remirror: () => void
): Set<string> {
  const { added, removed } = diffScanRoots(lastSyncedRoots, current);
  for (const root of removed) {
    void gate.removeRoot(root);
  }
  for (const root of added) {
    void gate.registerRoot(root);
  }
  if (added.length > 0) {
    // After a new root is in place, mirror that root's corpus (the mirror entry registers the root before mirroring; already-mirrored
    // files skip by ledger, new-root files enter via didOpen).
    remirror();
  }
  return new Set(current);
}

/** The current scan-root full set (cache invalidated first to avoid a pre-switch stale value; errors return an empty array, never thrown out) */
function currentScanRootsSafe(): string[] {
  try {
    resetScanRootCache();
    return getIndexScanRoots();
  } catch {
    return [];
  }
}

/** The delete event payload: the real API carries files; the fake stub's delete arm historically shaped uris —
 * both shapes are read (processOwnership same criteria) keeping stub and real machine on one event chain. */
function deletedEventUris(
  event: { files?: ReadonlyArray<{ toString(): string }>; uris?: ReadonlyArray<{ toString(): string }> }
): Array<{ toString(): string }> {
  return [...(event.files ?? []), ...(event.uris ?? [])];
}

export function setupKodeCoreGate(context: vscode.ExtensionContext): KodeCoreGate {
  const gate = new KodeCoreGate();
  const extensionRoot = context.extensionUri.fsPath;
  gate.setConfig(readCoreGateConfig(extensionRoot));
  // KBUG-ROOT root ownership: the multi-workspace folders are registered to kode-server as LSP initialize.workspaceFolders
  // (each becomes a resource root), so same-name entities across roots no longer borrow the first-seen path.
  // Must be set before the first corpus mirror (ensureClient); the handshake carries it.
  gate.setInitializeParams({
    processId: process.pid,
    capabilities: {},
    workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map(folder => ({
      uri: folder.uri.toString(),
      name: folder.name,
    })),
  });
  // The 2026-11-08 user order "switch directly": when the serving track is active, the whole workspace corpus is mirrored to Rust
  // (types/entities/aliases/inheritance chains enter the store only from mirrored documents). fire-and-forget, never blocking
  // activation; the non-serving track costs zero. (The mirror entry registers scan roots before mirroring, see corpusMirror.)
  void mirrorCorpusToRust(gate);

  // KODE-COREDISCOVER-001: packaged binaries may land after activation (a slow
  // VSIX unpack, or a stale gate instance after an update). The gate caches the
  // activation-time serverPath, so watch bin/ and re-discover on file events.
  // Failure to create the watcher is logged and ignored: discovery must never
  // block activation. No polling is introduced; this is purely event-driven.
  let rediscoverTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleRerediscover = (): void => {
    if (rediscoverTimer !== undefined) {
      clearTimeout(rediscoverTimer);
    }
    rediscoverTimer = setTimeout(() => {
      rediscoverTimer = undefined;
      try {
        rerediscoverCore(gate, extensionRoot);
      } catch (error) {
        console.error('Kode Core binary re-discovery failed', error);
      }
    }, CORE_BIN_REDISCOVER_DEBOUNCE_MS);
  };
  const binDir = path.join(extensionRoot, 'bin');
  let binWatcher: vscode.FileSystemWatcher | undefined;
  try {
    binWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(binDir, '*')
    );
    binWatcher.onDidCreate(scheduleRerediscover);
    binWatcher.onDidChange(scheduleRerediscover);
    binWatcher.onDidDelete(scheduleRerediscover);
  } catch (error) {
    // Observable but non-fatal: the gate still works with the activation-time
    // path; Reload Window remains the documented manual fallback.
    binWatcher = undefined;
    console.error('Kode Core bin watcher unavailable', error);
  }
  if (binWatcher) {
    context.subscriptions.push({
      dispose: () => {
        if (rediscoverTimer !== undefined) {
          clearTimeout(rediscoverTimer);
          rediscoverTimer = undefined;
        }
        binWatcher?.dispose();
      }
    });
  }

  // RUST-069-W: the workspace root lifecycle wires into Rust's sole root registry — the root-set delta of folder
  // add/remove and assetsRoot switches (rootAdded/rootRemoved) syncs to Rust; removal
  // fans out shared-cache cleanup (mirror/symbol/resolution candidates). Snapshot reconciliation, no dependence on any site's reset
  // ordering; in-gate ledger dedup + server idempotence backstop.
  let lastSyncedRoots = new Set<string>(currentScanRootsSafe());
  const syncRootsToRust = (): void => {
    lastSyncedRoots = syncRootDiffToGate(gate, lastSyncedRoots, currentScanRootsSafe(), () => {
      void mirrorCorpusToRust(gate);
    });
  };
  const foldersWatcher = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    syncRootsToRust();
  });

  // RUST-131-W: production file events (rename/delete) pass straight to rust. VS Code only sends didOpen/didClose for open
  // buffers — when an unopened dependency is moved/deleted, the corpus side keeps a stale URI
  // (symbol/resolution caches/pending refreshes); this face backstops the undo; only a live client inside the gate
  // sends (unstarted = silently ignored). LSP shape: didRenameFiles {files:[{oldUri,newUri}]},
  // didDeleteFiles {files:[{uri}]}。
  const renamedFilesWatcher = vscode.workspace.onDidRenameFiles(event => {
    gate.notifyWorkspaceFileEvent(
      'workspace/didRenameFiles',
      {
        files: event.files.map(f => ({
          oldUri: f.oldUri.toString(),
          newUri: f.newUri.toString(),
        })),
      }
    );
  });
  const deletedFilesWatcher = vscode.workspace.onDidDeleteFiles(event => {
    gate.notifyWorkspaceFileEvent(
      'workspace/didDeleteFiles',
      { files: deletedEventUris(event).map(uri => ({ uri: uri.toString() })) }
    );
  });

  // The output channel exists only in shadow mode (under the default ts the user sees no new panel)
  let channel: vscode.OutputChannel | null = null;
  const syncChannel = (): void => {
    if (gate.servingMode === 'shadow') {
      if (!channel) {
        channel = vscode.window.createOutputChannel(CORE_SHADOW_CHANNEL_NAME);
        context.subscriptions.push(channel);
      }
      return;
    }
    channel?.dispose();
    channel = null;
  };
  syncChannel();

  const unsubscribe = gate.diffLog.subscribe(entry => {
    channel?.appendLine(formatDiffEntry(entry));
  });

  const showDiffLogCommand = vscode.commands.registerCommand(SHOW_SHADOW_DIFF_LOG_COMMAND, () => {
    if (channel) {
      channel.show(true);
      return;
    }
    const summary = gate.diffLog.summary();
    void vscode.window.showInformationMessage(
      summary.total > 0
        ? `KBEngine Core 差异日志:${summary.total} 条(一致 ${summary.match}/差异 ${summary.diff}/失败 ${summary.failure});当前 backend=${gate.mode},输出通道未开启`
        : `双轨影子比对未启用(kbengine.core.backend=${gate.mode});差异日志为空`
    );
  });

  // RUST-221 (old UI-004) Core restart: stop the current Rust process and clear cooldown/mirror ledger/snapshot,
  // the next semantic request rebuilds from the current config (the same path as the serverPath auto-restart); after restart
  // the corpus is re-mirrored (a new process starts with an empty store). When backend=ts, say honestly there is no Rust process to restart.
  const restartCoreCommand = vscode.commands.registerCommand('kbengine.core.restart', () => {
    if (gate.mode === 'ts') {
      void vscode.window.showInformationMessage(
        `当前 kbengine.core.backend=ts(纯 TS 轨道),没有 Rust Core 进程可重启;切到 rust/shadow 后本命令才有作用。`
      );
      return;
    }
    gate.restartCore();
    // KODE-RESP-006: after stopping the process, first cut the in-flight mirror rounds — an old round's mirrorDocument would
    // pull the killed client back up (zombie revival), and late-arriving old corpus must not enter the new process.
    cancelCorpusMirrorRuns();
    void mirrorCorpusToRust(gate);
    void vscode.window.showInformationMessage(
      `Kode Core 已重启:旧进程已停止,镜像账与快照已清;下次语义请求按当前配置重建(冷启动短暂变慢)。backend=${gate.mode}。`
    );
  });

  // The Core health light (the 2026-11-24 user order: "if the server dies, how do I even tell? Until this
  // is solved the plugin is simply unusable"): a status-bar kode-server liveness light,
  // a 10s probe (2s budget, the probe never hangs); clicking = diagnostic detail + optional restart. The light face
  // only observes, never drives fallback; the off state (backend=ts) hides the whole light, zero noise.
  const healthLight = new KodeCoreHealthLightController({
    createStatusBarItem: (alignment, priority) =>
      vscode.window.createStatusBarItem(alignment, priority),
    registerCommand: (command, handler) => vscode.commands.registerCommand(command, handler),
    timers: {
      set: (callback, delayMs) => setTimeout(callback, delayMs),
      clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    snapshot: (): CoreHealthGateSnapshot => ({
      backendMode: gate.mode,
      serverPathPresent: gate.state.serverPath !== '',
      clientAlive: gate.state.clientAlive,
      commandCircuit: gate.commandCircuitState(),
    }),
    probe: () => gate.probeHealth(),
    showMessage: text => {
      void vscode.window.showInformationMessage(text);
    },
    pickAction: async labels =>
      await vscode.window.showQuickPick([...labels], {
        placeHolder: l10nText('Core health light actions')
      }),
    restartCore: () => {
      void vscode.commands.executeCommand('kbengine.core.restart');
    },
    // Light-click track switching: writes the config face (not an in-memory switch) — the existing onDidChangeConfiguration ->
    // gate.setConfig reassembles the track immediately, no window reload; a post-write non-effect is reported honestly
    // (never lying about success when a scope override suppresses it)
    setBackend: mode => {
      void writeCoreBackendMode(mode).catch(error => {
        void vscode.window.showErrorMessage(
          l10nText('Failed to switch the Core track: {error}', {
            error: error instanceof Error ? error.message : String(error)
          })
        );
      });
    },
    // KODE-COREDISCOVER-001: opening the panel must show the live bin/ result.
    rerediscover: () => rerediscoverCore(gate, extensionRoot),
  });
  // Watcher re-discovery also re-renders the light with the new serverPath.
  const healthRediscoveryRefresh = registerCoreRediscoveryRefresh(() => healthLight.render());

  const configWatcher = vscode.workspace.onDidChangeConfiguration(event => {
    if (
      event.affectsConfiguration('kbengine.core.backend') ||
      event.affectsConfiguration('kbengine.core.serverPath') ||
      event.affectsConfiguration('kbengine.core.shadow')
    ) {
      gate.setConfig(readCoreGateConfig(extensionRoot));
      syncChannel();
      // A config change may switch into the serving track (or restart with an empty store on a new serverPath): re-mirror the corpus.
      void mirrorCorpusToRust(gate);
    }
    if (event.affectsConfiguration('kbengine.assetsRoot')) {
      // RUST-069-W: an assetsRoot switch = the root-set input changed, the delta syncs to Rust
      // (old external roots removed with fan-out cleanup, new external roots registered).
      syncRootsToRust();
    }
  });

  context.subscriptions.push(
    gate,
    configWatcher,
    restartCoreCommand,
    foldersWatcher,
    renamedFilesWatcher,
    deletedFilesWatcher,
    showDiffLogCommand,
    healthLight,
    healthRediscoveryRefresh,
    unsubscribe
  );
  // Phase2 first slice: hands the gate to the definition/diagnostic providers' shadow cross-check entries (under the
  // default ts every entry is zero-cost pass-through; gate dispose removes the references).
  setKodeCoreShadowGate(gate);
  const originalDispose = gate.dispose.bind(gate);
  gate.dispose = async () => {
    setKodeCoreShadowGate(null);
    await originalDispose();
  };
  return gate;
}
