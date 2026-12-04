// SRC-001 L6 abstraction layer (KODE-ARCH pure move, zero behavior change): hot-reload activator.
// Responsibilities (analysis doc docs/design/src-001-extension-abstraction-layers.md L6):
// file save/watch → trigger quick action by name (G5); IDE-REV-021 two-dimensional ledger recording; IDE-
// HOT-100 file hot-update state machine (derived atop the ledger: CLEAN/DIRTY/SENT/APPLIED/FAILED/
// RESTART_REQUIRED) + file-tree badge + CodeLens status dot + status filter + status dot click;
// HOT-VER file version book (status bar version number); hot-update channel quick switch; resend/batch summary/revision
// evidence commands; temp-edit hot-reload quick action (HR-PR-02, the accepted≠applied iron rule).
// Shape: cross-domain consumer surfaces injected via deps -- quickActionManager (handle returned by views L5) and
// hotReloadStateViewRefresh/hotReloadVersionRefresh forward-reference holder (composition root
// declaration, passed back via deps, `.refresh =` writes onto the shared object; the region's original text changes zero).

import { onDidChangeActiveProfile, resolveActiveProfile, setActiveProfile } from '../activeProfile';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ProjectProfileStore } from '../projectProfiles';
import {
  HOT_RELOAD_APPLIED_SETTLE_MS,
  hotReloadSectionReader,
  realHotReloadTimerDeps,
  readHotReloadSettings,
  setupHotReload,
  type HotReloadSendOptions,
  type HotReloadTargetStateWiring,
} from '../hotReload';
import { FingerprintStats } from '../backend/hotReloadFingerprintStats';
import { HotReloadStatusController } from '../hotReloadStatus';
import { createFileChangeRouter } from '../backend/fileChangeBypass';
import { HOT_RELOAD_CHANNEL_STATUS_PRIORITY, HotReloadChannelQuickSwitch, defaultPreviewRequest, runHotReloadChannelConfigCommand } from '../backend/hotReloadChannelConfig';
import { HotReloadVersionTracker, matchesHotReloadGlob } from '../backend/hotReloadFileVersion';
import { resolveReloadTransport, createDefaultHotReloadChannel, type ReloadTransport, type ReloadTransportKind } from '../backend/hotReloadTransport';
import { ensureDefaultDeploymentProfile } from '../ensureDefaultProfile';
import { runHotReloadBatchSummaryCommand } from '../backend/hotReloadBatchSummaryCommand';
import { runHotReloadRetryCommand } from '../backend/hotReloadRetryCommand';
import { createDefStructuralGate } from '../backend/hotReloadDefGate';
import { findFilesAcrossRoots } from '../scanRoots';
import { runHotReloadRevisionEvidenceCommand } from '../backend/hotReloadRevisionEvidenceCommand';
import { HotReloadEngineDigestRegister } from '../backend/hotReloadRevisionEvidence';
import { HotReloadTargetStateStore } from '../backend/hotReloadTargetState';
import { HotReloadFileStateMachine } from '../backend/hotReloadFileState';
import { HotReloadFileDecorationProvider } from '../hotReloadFileDecorations';
import { HotReloadFileStateCodeLensProvider } from '../hotReloadFileStateLens';
import { materializeHotReloadGlobs, HOT_RELOAD_MATERIALIZE_GLOBS_COMMAND } from '../backend/hotReloadGlobsMaterialize';
import { resolveAssetsRootForWorkspace } from '../scanRoots';
import { runHotReloadFileStateFilterCommand, runShowHotReloadFileStateCommand } from '../backend/hotReloadFileStateFilter';
import { readTempEditReloadSettings, runTempEditReload, tempEditSectionReader } from '../backend/hotReloadTempEdit';
import { resolveModuleDualName } from '../backend/hotReloadTempEdit';
import { setupHotReloadHistoryView, HOT_RELOAD_HISTORY_STATE_KEY, HOT_RELOAD_HISTORY_MAX_AGE_MS } from '../hotReloadHistoryView';
import { setupHotReloadSettingsPanel, type HotReloadSettingsFormKey } from '../hotReloadSettingsPanel';
import type { SavePipelineQueueSnapshot } from '../backend/hotReloadSavePipeline';
import { HotReloadHistoryCore, type HotReloadHistoryEntry } from '../backend/hotReloadHistoryCore';
import type { HotReloadDeliveryRecord } from '../backend/hotReloadTargetState';
import type { DiskWatcherFactory } from '../backend/hotReloadDiskWatch';
import type { FileChangeMetaResolver } from '../backend/fileChangeMeta';
import type { FileChangeRouter } from '../backend/fileChangeBypass';
import type { QuickActionManager } from '../quickActions';

export interface HotReloadDeps {
  context: vscode.ExtensionContext;
  quickActionManager: QuickActionManager;
  hotReloadStateViewRefresh: { refresh?: () => void };
  hotReloadVersionRefresh: { refresh?: (forceRender?: boolean) => void };
  httpRequestChannel: vscode.OutputChannel;
  fileChangeMetaResolver: FileChangeMetaResolver;
  /** RUST-403 shared fingerprint stats: types.xml dependency-traversal hits are also recorded in the same ledger (not passed = not recorded) */
  fingerprintStats?: FingerprintStats;
}

/** L6 shared handle: rust file-change consumer wiring consumes through this (fileChangeRouter returns the original text) */
export interface HotReloadShared {
  fileChangeRouter: FileChangeRouter;
  /** RUST-416 burst preview surface (same source as the HR-UI-004 panel): at render time read the current pipeline snapshot,
   * not yet online = empty queue. Tests use this to deterministically verify "the burst has entered preview" (previewHeld≥threshold),
   * not by polling/timing. */
  pipelineQueue: () => SavePipelineQueueSnapshot;
}

/**
 * HR-MOD-006 ordered script roots (kbengine.hotReload.tempEdit.scriptRoots) lenient read:
 * the array takes trimmed non-empty strings (order preserved = priority; smaller index = higher priority); missing/bad type yields an empty list
 * -- single-root behavior unchanged; a corrupted config does not break assembly.
 */
const readScriptRootsConfig = (raw: unknown): readonly string[] =>
  Array.isArray(raw)
    ? raw
        .filter((item): item is string => typeof item === 'string')
        .map(item => item.trim())
        .filter(item => item.length > 0)
    : [];

/**
 * RUST-358 (HR-HTTP-016): representative file for preview -- the currently active Python file (absolute
 * path, same path wording as the send surface); with no active Python file it returns an empty set, and preview honestly shows
 * no file payload (it does not fake a file path as a sample).
 */
function activeHotReloadPreviewFiles(): string[] {
  const uri = vscode.window.activeTextEditor?.document.uri;
  if (!uri || !uri.path.endsWith('.py')) {
    return [];
  }
  return [path.resolve(uri.path)];
}

export function activateHotReload(deps: HotReloadDeps): HotReloadShared {
  const { context, quickActionManager, hotReloadStateViewRefresh, hotReloadVersionRefresh, httpRequestChannel, fileChangeMetaResolver, fingerprintStats } = deps;

  // HR-PR-06 wiring batch: hot-update history view (tree + panel + search). The ledger is the source of truth -- the store
  // 's onRecord projects each entry into the history store (tree title fullModule, tooltip dual names; requestId
  // stably keyed by target key/file#generation, and same-execution receipt upgrades idempotently replace in place); the persist surface
  // adapts with context.workspaceState (HR-MOD-014 session persistence); the feed is independent of the panel
  // lifecycle (HR-UI-012: closing the panel does not stop the service). The store is built first; the feed handle is bound later.
  const hotReloadHistoryFeedRef: { current: { handle(record: HotReloadDeliveryRecord): void } | null } = {
    current: null
  };
  // HR-MOD-014 dual names stored together: the delivery ledger/version event log and the history tree use the same resolution surface (script root
  // resolvable → full name/request name; unresolvable → undefined and honestly not written, no stem fallback pretending package structure).
  // kept separate from the history feed's stem-fallback display wording (display may degrade, the ledger may not be forged).
  const resolveHotReloadModuleNames = (file: string): { fullModule: string; requestModule: string } | undefined => {
    const scriptRoot = readTempEditReloadSettings(
      tempEditSectionReader(vscode.workspace.getConfiguration('kbengine').get<unknown>('hotReload', undefined))
    ).scriptRoot;
    if (scriptRoot.length === 0) {
      return undefined;
    }
    const dualName = resolveModuleDualName(file, scriptRoot);
    if ('unsupported' in dualName) {
      return undefined;
    }
    return { fullModule: dualName.fullModule, requestModule: dualName.requestModule };
  };
  // HR-UI-004 real-time queue surface: the history panel and the pipeline live at two assembly points; through this shared handle
  // they are connected -- setupHotReload installs a closure that reads the current instance when the pipeline comes online, and the panel
  // reads the snapshot at render time (not online = honestly empty queue).
  const hotReloadPipelineQueueRef: { current: (() => SavePipelineQueueSnapshot) | null } = {
    current: null
  };
  const readPipelineQueue = (): SavePipelineQueueSnapshot =>
    hotReloadPipelineQueueRef.current?.() ?? { pending: [], previewHeld: [], wave: [] };
  const hotReloadTargetStateStore = new HotReloadTargetStateStore({
    now: () => Date.now(),
    onRecorded: () => {
      hotReloadStateViewRefresh.refresh?.();
      // applied receipt recorded → re-sample the on-disk version and settle the baseline to catch up (single/double number follows the receipt)
      hotReloadVersionRefresh.refresh?.();
    },
    onRecord: record => hotReloadHistoryFeedRef.current?.handle(record),
    resolveModuleNames: resolveHotReloadModuleNames
  });
  const hotReloadHistoryFeed = setupHotReloadHistoryView(context, {
    // RUST-368 retention time limit policy (7 days): core and view share the same value -- evict before reload/record
    // over-age rows, so history does not grow unbounded (a time-domain cap beyond capacity ring eviction).
    core: new HotReloadHistoryCore({ maxAgeMs: HOT_RELOAD_HISTORY_MAX_AGE_MS }),
    maxAgeMs: HOT_RELOAD_HISTORY_MAX_AGE_MS,
    resolveNames: file =>
      resolveHotReloadModuleNames(file) ?? (() => {
        // Display degradation: when the history tree title lacks the script root, fall back to the file stem (the ledger side honestly does not write, no forgery)
        const stem = path.basename(file).replace(/\.py$/, '');
        return { fullModule: stem, requestModule: stem };
      })(),
    feedStatus: () => ({
      watchMode: readHotReloadSettings(hotReloadSectionReader()).triggerMode,
      target: ''
    }),
    pipelineQueue: readPipelineQueue,
    persist: {
      // when the host has no workspaceState (test-double context), honestly degrade to no persistence, without breaking activation
      load: () => context.workspaceState?.get(HOT_RELOAD_HISTORY_STATE_KEY),
      save: (entries: readonly HotReloadHistoryEntry[]) => {
        void context.workspaceState?.update(HOT_RELOAD_HISTORY_STATE_KEY, entries);
      }
    }
  });
  hotReloadHistoryFeedRef.current = hotReloadHistoryFeed;
  // RUST-378 config UI batch: settings form panel (webview form). The channel surface (root/target/
  // network timeout) is covered by the existing configureChannel, not duplicated; "sensitive operation warning" has no corresponding setting
  // key; the workspace trust gate (HR-HTTP-005/RUST-422) is the existing safety door, so no new key is invented.
  // Writes use dotted-string keys with single-key update (does not overwrite sibling keys in the same section); target follows materializeGlobs's
  // path logic (folder present = workspace, folder absent = global).
  setupHotReloadSettingsPanel(context, {
    readSettings: () => readHotReloadSettings(hotReloadSectionReader()),
    save: (key: HotReloadSettingsFormKey, value: unknown) =>
      vscode.workspace
        .getConfiguration('kbengine')
        .update(
          `hotReload.${key}`,
          value,
          (vscode.workspace.workspaceFolders ?? []).length > 0
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global
        )
  });
  // HOT-VER: file version book (status bar version number). The ledger is independent of the watcher -- the watch scope only looks at
  // globs (orthogonal to the enabled switch); the sample port defaults to fs.stat's mtimeMs:size; watcher
  // events, receipt recording, and manual triggers (showFileState/retryFailed/manual action run) all write the same
  // ledger via the same implementation, not producing two sets of counts; the watcher is just its default event source, not a prerequisite.
  const hotReloadGlobsNow = (): string[] => readHotReloadSettings(hotReloadSectionReader()).globs;
  const hotReloadRelativePath = (file: string): string | null => {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const root = folder.uri.fsPath;
      if (file === root) {
        return '';
      }
      if (file.startsWith(`${root}/`) || file.startsWith(`${root}${path.sep}`)) {
        return file.slice(root.length + 1);
      }
    }
    return null;
  };
  const hotReloadVersions = new HotReloadVersionTracker({
    store: hotReloadTargetStateStore,
    activeFile: () => vscode.window.activeTextEditor?.document.uri.fsPath,
    isWatched: file => {
      const relative = hotReloadRelativePath(file);
      return relative !== null && matchesHotReloadGlob(relative, hotReloadGlobsNow());
    },
    now: () => Date.now()
  });
  // IDE-REV-027 engine digest evidence book: the response bodies of the fire path and failed-target resend are both fed
  // in (the book judges the protocol: only a non-empty digest + verbatim echo of that file is entered), and the evidence display command reads
  const hotReloadEngineDigestRegister = new HotReloadEngineDigestRegister({ now: () => Date.now() });
  // IDE-REV-025: the state controller is explicitly assembled; the batch aggregation command shares the same channel as the status bar/log
  const hotReloadStatus = new HotReloadStatusController({
    createStatusBarItem: (alignment, priority) => vscode.window.createStatusBarItem(alignment, priority),
    createOutputChannel: name => vscode.window.createOutputChannel(name),
    registerCommand: (command, handler) => vscode.commands.registerCommand(command, handler),
    timers: realHotReloadTimerDeps,
    versions: hotReloadVersions
  });
  // Quick switch in this batch: hot-update channel status bar light -- shows the current channel (e.g. `Hot reload: in-house HTTP`), click pops
  // a three-choice QuickPick and switch; on selection, probe liveness: green (default background + $(plug)) = reachable and write profile, red
  // ($(error)+errorBackground) = unreachable, no disk write, and offer "one-click fix = open advanced config". The send-state light
  // (hotReloadStatus, priority 98) still renders only send state; the channel light uses 96, not stealing position or color;
  // both the profile switch event and the config panel's post-write refresh follow the current channel.
  // Zero-profile fallback (user directive 2026-11-10 "create a default one"): the switch/config surfaces share
  // the same default-profile creation closure -- with zero profiles, auto-create + activate (seed = discovery chain/layout decision/
  // interpreter resolution; fields that cannot be determined land as empty string and are honestly recorded); on successful creation, report once; if a profile already exists
  // it does not act on the user's behalf (ensure returns null, and the entry point uses the existing prompt).
  const ensureDefaultProfileDep = async () => {
    const created = await ensureDefaultDeploymentProfile({
      store: new ProjectProfileStore(context.workspaceState),
      activateProfile: id => setActiveProfile(context.workspaceState, id),
      workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null
    });
    if (created) {
      void vscode.window.showInformationMessage(
        `已创建并激活默认部署 profile:default(${created.id.slice(0, 8)})`
      );
    }
    return created;
  };
  // RUST-420 (HR-QA-008) explicit authorization for non-loopback endpoints (read at execution; default false = unauthorized):
  // deployment-channel send/probe and HTTP quick requests share the same setting (kbengine.http.allowNonLoopback).
  const readHttpAllowNonLoopback = () =>
    vscode.workspace.getConfiguration('kbengine').get<boolean>('http.allowNonLoopback', false);
  const hotReloadChannelSwitch = new HotReloadChannelQuickSwitch({
    allowNonLoopback: readHttpAllowNonLoopback,
    getActiveProfile: () => {
      const activeProfile = resolveActiveProfile(context.workspaceState);
      return activeProfile ? { profile: activeProfile } : null;
    },
    ensureDefaultProfile: ensureDefaultProfileDep,
    saveHotReload: (id, config) => new ProjectProfileStore(context.workspaceState).saveHotReload(id, config),
    createStatusBarItem: () => vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, HOT_RELOAD_CHANNEL_STATUS_PRIORITY),
    registerCommand: (command, handler) => vscode.commands.registerCommand(command, handler),
    // red = probe unreachable: status bar error color (real ThemeColor, theme-swappable; green = default background)
    dangerBackgroundColor: new vscode.ThemeColor('statusBarItem.errorBackground'),
    // One-click fix: with a profile id, jump straight to that profile's advanced config (multi-step flow), skipping the profile/
    // preset first screen; on successful disk write, refresh the status bar
    runAdvancedConfig: async profileId =>
      (await vscode.commands.executeCommand('kbengine.hotReload.configureChannel', {
        entry: 'advanced',
        profileId
      })) === true,
    ui: {
      showQuickPick: (items, options) => Promise.resolve(vscode.window.showQuickPick(items, { title: options.title })),
      showInformationMessage: message => Promise.resolve(vscode.window.showInformationMessage(message)),
      showErrorMessage: (message, actions) =>
        Promise.resolve(
          actions === undefined || actions.length === 0
            ? vscode.window.showErrorMessage(message)
            : vscode.window.showErrorMessage(message, ...actions)
        )
    }
  });
  context.subscriptions.push(hotReloadChannelSwitch);
  context.subscriptions.push(onDidChangeActiveProfile(() => hotReloadChannelSwitch.refresh()));

  // Re-sample → render only if changed; forceRender=true is for the "switched active document but version did not change" scenario
  // (the badge must also repaint when the file itself changes). Rendering itself also kicks a re-sample; both ends converge without spinning idle.
  hotReloadVersionRefresh.refresh = (forceRender = false): void => {
    void hotReloadVersions
      .refresh()
      .then(changed => {
        if (changed || forceRender) {
          hotReloadStatus.versionsChanged();
        }
      })
      .catch(() => undefined);
  };
  // Active document switch → the badge follows the current document (show its version only if in watch scope and already tracked)
  if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(() => hotReloadVersionRefresh.refresh?.(true))
    );
  }
  // IDE-HOT-100 file hot-update state machine: derived atop the ledger, CLEAN/DIRTY/SENT/APPLIED/FAILED/
  // RESTART_REQUIRED lifecycle states (basis = content sha256 + existing receipt protocol, not mtime);
  // the ledger is the source of truth, the state machine is a derived view, keys are same-shaped without a separate identity. Batches stopped by the def structure gate are
  // marked into the RESTART_REQUIRED presentation surface via setupHotReload.onRestartRequired.
  const hotReloadFileStateMachine = new HotReloadFileStateMachine({
    now: () => Date.now(),
    timeoutWindowMs: HOT_RELOAD_APPLIED_SETTLE_MS
  });
  // Unattended action entry: the fire path and failed-target resend (IDE-REV-026) share the same execution surface
  const runQuickActionForHotReload = (actionName: string, sendOptions?: HotReloadSendOptions) =>
    quickActionManager.runByName(actionName, {
      suppressConfirm: true,
      ...(sendOptions?.onHttpResponse
        ? { onHttpResponse: response => sendOptions.onHttpResponse!(response) }
        : {})
    });
  // Ledger wiring (IDE-REV-021/023): the fire path and failed-target resend share the same injection surface
  const hotReloadTargetStateWiring: HotReloadTargetStateWiring = {
    store: hotReloadTargetStateStore,
    resolveTargetId: async actionName => {
      if (actionName.startsWith('@script:')) {
        return actionName.slice('@script:'.length);
      }
      const tree = await quickActionManager.getTreeData();
      if (actionName.startsWith('@http:')) {
        const match = /^@http:(debug|settings):(\d+)$/.exec(actionName);
        if (!match) {
          return null;
        }
        return (
          tree.httpRequests.find(
            entry => entry.requestSource === match[1] && String(entry.requestIndex) === match[2]
          )?.target ?? null
        );
      }
      return (
        tree.registered.find(entry => entry.name === actionName)?.target ??
        tree.scripts.find(entry => entry.name === actionName)?.target ??
        null
      );
    },
    resolveRootId: file => {
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const rootPath = folder.uri.fsPath;
        if (file === rootPath || file.startsWith(`${rootPath}${path.sep}`)) {
          return rootPath;
        }
      }
      return null;
    },
    // IDE-REV-023: applied receipt digest baseline -- read from the sent file's current content; unreadable = null
    readFileContent: async file => {
      try {
        const data = await vscode.workspace.fs.readFile(vscode.Uri.file(file));
        return Buffer.from(data).toString('utf8');
      } catch {
        return null;
      }
    }
  };
  // RT-3 (IDE-HOT-005): the def structure gate decision surface is shared by fire and failed-target retry as the same instance and
  // same session baseline book (on pass, rolls forward at real send; see F1) -- retry does not reuse the gate decision,
  // so structural def changes are delivered through the "retry" channel as a normal reload.
  const hotReloadDefBaselines = new Map<string, string>();
  const hotReloadDefGate = createDefStructuralGate(
    hotReloadTargetStateWiring.readFileContent,
    hotReloadDefBaselines
  );
  // F1 (2026-11-05 audit): a stopped batch does not roll the baseline forward; the baseline advances only with a real send or explicit restart
  // confirmation -- this command is the restart-confirmation entry: the user confirms the engine has restarted and loaded the current def content,
  // then invokes it; the baseline is rebuilt to the current content, and only non-structural def changes on top may go through normal hot update.
  context.subscriptions.push(
    vscode.commands.registerCommand('kbengine.hotReload.confirmDefBaseline', async () => {
      const confirmed = (await hotReloadDefGate.confirmLoaded?.()) ?? 0;
      // Restart confirmation = the engine has loaded the current def content; the RESTART_REQUIRED stop is then lifted:
      // clear the stopped files per target key and refresh the presentation surface. Previously this command only rebuilt the baseline without clearing markers,
      // so the purple R on the badge/status dot stayed after restart -- this is the answer to the user's "how to clear status after restart".
      let cleared = 0;
      for (const key of hotReloadFileStateMachine.knownKeys(hotReloadTargetStateStore)) {
        const files = hotReloadFileStateMachine.restartRequiredFiles(key);
        if (files.length === 0) {
          continue;
        }
        hotReloadFileStateMachine.clearRestartRequired(key, files);
        cleared += files.length;
      }
      hotReloadStateViewRefresh.refresh?.();
      hotReloadStatus.log(
        `def 结构基线重建(重启确认):${confirmed} 个文件基线已对齐当前内容,${cleared} 个被拦文件解除需重启标记(结构性变更仍会在下次发送前拦下)`
      );
      // RUST-400: restart confirmation = structural changes have been loaded by the engine; the status bar's "restart required" tooltip
      // note is cleared accordingly (zero action when there is no note).
      if (cleared > 0) {
        hotReloadStatus.clearRestartNote();
      }
      void Promise.resolve(
        vscode.window.showInformationMessage(
          `def 结构基线已对齐当前内容(${confirmed} 个文件);${cleared} 个文件的「需重启」标记已清除`
        )
      ).catch(() => undefined);
    })
  );
  // User directive 2026-11-12: **write into config** the watch scope actually in effect under the derived logic
  // (kbengine.hotReload.globs), giving the user a visible, editable target -- no need to configure
  // assetsRoot first and rely on the plugin to silently derive. Generate only when unwritten; if written (including an explicit empty array) leave it;
  // generate in absolute-path form (see module comment: explicit globs go through createFileSystemWatcher,
  // which does not expand ${workspaceFolder}; variable form written back silently fails). After writing back, the config change event
  // drives the watcher to rebuild by signature, with no extra wiring.
  context.subscriptions.push(
    vscode.commands.registerCommand(HOT_RELOAD_MATERIALIZE_GLOBS_COMMAND, async () => {
      let glob = '';
      try {
        const result = await materializeHotReloadGlobs({
          config: {
            // The read path follows production wording (hotReloadSectionReader: first take the hotReload section, then take
            // globs). Cannot read the dotted-string key -- the "explicitly written" criterion must match what the watcher actually reads,
            // otherwise treating empty as unwritten would overwrite the user's configured scope.
            readRaw: () =>
              vscode.workspace
                .getConfiguration('kbengine')
                .get<Record<string, unknown> | undefined>('hotReload', undefined)?.globs,
            update: patterns =>
              vscode.workspace
                .getConfiguration('kbengine')
                .update(
                  // Writes use the dotted-string key: real VS Code splits the dotted string by level to write nested settings (single-key update,
                  // not overwriting sibling keys enabled/actionName/tempEdit etc. in the same section).
                  'hotReload.globs',
                  patterns,
                  (vscode.workspace.workspaceFolders ?? []).length > 0
                    ? vscode.ConfigurationTarget.Workspace
                    : vscode.ConfigurationTarget.Global
                )
          },
          resolveAssetsRoot: () => {
            try {
              return resolveAssetsRootForWorkspace(
                vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath ?? ''
              );
            } catch {
              return ''; // A parse exception is treated as a missing root: report the error explicitly, do not write an empty value
            }
          }
        });
        glob = result.written ?? '';
        const note = result.skipped;
        const message = glob
          ? `已生成热更监视默认值: ${glob}(已写入 kbengine.hotReload.globs,可直接改)`
          : note === 'explicit'
            ? 'kbengine.hotReload.globs 已有显式配置,未改动(要换默认值请先清空该项)'
            : '未配 kbengine.assetsRoot,无法生成监视默认值;补救:配置 kbengine.assetsRoot,或把工作区设为资产根目录的父目录';
        hotReloadStatus.log(glob ? `globs 默认值生成: ${glob}` : `globs 默认值生成跳过: ${note}`);
        void Promise.resolve(
          vscode.window.showInformationMessage(message)
        ).catch(() => undefined);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        hotReloadStatus.log(`globs 默认值生成失败: ${detail}`);
        void Promise.resolve(vscode.window.showErrorMessage(`热更监视默认值生成失败: ${detail}`)).catch(() => undefined);
      }
    })
  );
  // IDE-HOT-102: deployment-channel send entry (the fire path and failed-target retry share the same resolution entry).
  // User directive 2026-11-10: "default is the http way; provide default config for everything" -- with no active profile
  // or no hotReload section, **no longer fall back to actionName**, instead use the **default http channel**:
  // url/method/headers/body come from BUILTIN_HTTP_REQUEST_EXAMPLE (same-source template as zero-config auto hot update;
  // the endpoint is locked in sync with the package.json default-value test). targetId uses the stable
  // 'default' (ledger key + receipt verification baseline; with no profile identity it could drift, so a fixed string is safest).
  // An explicitly configured profile channel still wins when configured (explicit config > default).
  const DEFAULT_CHANNEL_TARGET_ID = 'default';
  const resolveHotReloadChannelTransport = (configuredOnly = false): { transport: ReloadTransport; targetId: string } | null => {
    const activeProfile = resolveActiveProfile(context.workspaceState);
    // RUST-357 (HR-HTTP-015): send-side endpoint health observation port — each transport-layer disconnect/reconnect on a send
    // fact directly updates the channel status-bar light's note (same ownership model as the probe note).
    const healthObserver = {
      noteEndpointHealth: (kind: ReloadTransportKind, ok: boolean, detail: string) =>
        hotReloadChannelSwitch.noteEndpointHealth(kind, ok, detail)
    };
    if (activeProfile?.hotReload) {
      const transport = resolveReloadTransport(activeProfile.hotReload, {
        healthObserver,
        allowNonLoopback: readHttpAllowNonLoopback
      });
      if (transport) {
        return { transport, targetId: activeProfile.id };
      }
    }
    if (configuredOnly) {
      return null;
    }
    // Default http channel (user order 2026-11-10): no profile / no hotReload section does not fall back
    // to actionName; uses the built-in template from createDefaultHotReloadChannel (same endpoint as the
    // zero-config auto hot-reload, with enabled explicitly true). targetId uses the stable 'default'.
    const transport = resolveReloadTransport(createDefaultHotReloadChannel(), {
      healthObserver,
      allowNonLoopback: readHttpAllowNonLoopback
    });
    return transport ? { transport, targetId: DEFAULT_CHANNEL_TARGET_ID } : null;
  };
  // §11.2 common extension port for non-py bypass channels: it holds the routing table here and hands it to the assembly — by default
  // no consumer is registered (= record only, no processing); the registration port = the registerFileChangeConsumer returned by activate (below),
  // the rust consumer's delivery port is fixed to
  // KodeCoreGate.notifyFileChanged (the existing LSP stdio `$/kode/fileChanged`
  // notification frame; process not up / write failure → false for silent degradation).
  const fileChangeRouter = createFileChangeRouter();
  // HR-PR-05 disk-side true adapter (HR-WATCH-003): a thin adapter over vscode.createFileSystemWatcher (DiskWatcherHandle surface),
  // the event uri is converted to fsPath and handed to the pure core to filter/normalize. The watcher's
  // dispose only follows the controller (setupHotReload lifecycle fully cleaned up, no separate subscriptions
  // to avoid double dispose).
  const hotReloadDiskWatcherFactory: DiskWatcherFactory = pattern => {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    return {
      pattern,
      onDidChange: cb => watcher.onDidChange(uri => cb(uri.fsPath)),
      onDidCreate: cb => watcher.onDidCreate(uri => cb(uri.fsPath)),
      onDidDelete: cb => watcher.onDidDelete(uri => cb(uri.fsPath)),
      dispose: () => watcher.dispose()
    };
  };
  setupHotReload(context, runQuickActionForHotReload, {
    fileChangeRouter,
    // HR-HTTP-005 (RUST-347): automatic hot-reload sends pass the workspace trust gate first — an untrusted workspace
    // forbids any automatic send (the assembly injects the real vscode.workspace.isTrusted; read at fire time)
    isWorkspaceTrusted: () => vscode.workspace.isTrusted,
    // HR-UI-004 live-queue face: history panels read the pipeline's three-queue introspection snapshot via this handle.
    pipelineQueue: hotReloadPipelineQueueRef,
    onPipelineQueueChanged: hotReloadHistoryFeed.queueChanged,
    status: hotReloadStatus,
    targetState: hotReloadTargetStateWiring,
    defGate: hotReloadDefGate,
    // RUST-403: shared fingerprint stats (types.xml dependency-closure hit counts are booked in the ledger; the composition root uses the same ledger)
    fingerprintStats,
    // RUST-398 (HR-HASH-011): types.xml change impact report — workspace-wide .def names +
    // raw text for reverse-dependency analysis (types.xml changes are rare, so the full-collection cost is
    // acceptable); unreadable files are skipped truthfully (the impact report reflects only what was read, no fabrication).
    collectDefsForTypesImpact: async () => {
      const readContent = hotReloadTargetStateWiring.readFileContent;
      if (!readContent) {
        return [];
      }
      const defUris = await findFilesAcrossRoots('**/*.def');
      const defs: Array<{ name: string; text: string }> = [];
      for (const defUri of defUris) {
        const text = await readContent(defUri.fsPath);
        if (text !== null && text !== undefined) {
          defs.push({ name: path.basename(defUri.fsPath), text });
        }
      }
      return defs;
    },
    // Default hot-reload request (user order 2026-11-06): with no actionName configured, saving POSTs
    // http://127.0.0.1:8090/hotfix?module_name=<module name>, body also carrying
    // module_name=<module name> (query and body both, to accommodate different server sides). The package probe and
    // the HTTP shortcut request use the same rule (only __init__.py counts as a package segment); the script root reads the dual-name config,
    // falling back to the ${module} package-boundary scan (inside hotReloadDefaultHotfix) when unconfigured.
    defaultHotfix: {
      isPackageDir: dirPath => fs.existsSync(path.join(dirPath, '__init__.py')),
      resolveScriptRoot: () =>
        vscode.workspace.getConfiguration('kbengine').get<string>('hotReload.tempEdit.scriptRoot', '') ?? '',
      // HR-MOD-006 ordered multi-root (tempEdit.scriptRoots, dotted reads in the same domain as the single-root convenience form
      // ): unconfigured = empty table, single-root behavior unchanged; configured = ordered, i.e. priority
      resolveScriptRoots: () =>
        readScriptRootsConfig(
          vscode.workspace.getConfiguration('kbengine').get<unknown>('hotReload.tempEdit.scriptRoots', undefined)
        ),
      // HR-MOD-008 single-tier fallback under the root (kbengine.hotReload.allowRootLevelStem, default
      // deny): reads with the same tolerant rule (readHotReloadSettings); a broken config falls back to off
      resolveAllowRootLevelStem: () => readHotReloadSettings(hotReloadSectionReader()).allowRootLevelStem
    },
    // File-change metadata (plan B): after the audit line, a metadata line per file (module/process/
    // sha256/version), in the same format as the python index log; lazy async, non-blocking to the send.
    fileChangeMeta: fileChangeMetaResolver,
    // HR-PR-05 disk-side wiring (HR-WATCH-003): the real factory feeds in; change/create enter the same pipeline as
    // 'disk-change' (overlaps with save are merged by the pure core, no double send). Diagnostics route only lifecycle-
    // type events (watch-created/dropped-before-arm/disposed) to the channel log; filtered/
    // delete-ignored are not flushed per entry — a Git batch burst would flood the output, and the semantics are pinned by the pure-core tests.
    diskWatch: {
      createWatcher: hotReloadDiskWatcherFactory,
      onDiagnostic: diagnostic => {
        if (
          diagnostic.type === 'watch-created' ||
          diagnostic.type === 'dropped-before-arm' ||
          diagnostic.type === 'disposed'
        ) {
          hotReloadStatus.log(`磁盘监视[${diagnostic.type}]: ${diagnostic.detail}`);
        }
      }
    },
    // RUST-329 increment (HR-WATCH-005 target lifecycle): the active profile (= deploy target)
    // switch is evaluated for rebuild by the §11.4 signature criteria — targetId=profile.id; after a profile switches roots
    // (applyActiveProfileToIndexInput writes activeProfileScanRoot) the derived face's
    // assetsRoot resolves against the new target; a signature change = tear down the old, build the new. onDidChangeActiveProfile is already
    // wired in this file for channel switching (line 281); here the same event source subscribes the target face via activeProfileScanRoot.
    onTargetChanged: handler => onDidChangeActiveProfile(() => handler()),
    noteEngineDigest: (key, file, body) => hotReloadEngineDigestRegister.note(key, file, body),
    // HOT-VER: watcher event → version-ledger sampling filing / gap numbering (the version ledger's default event source;
    // manual trigger paths don't go through here; they write the same ledger with the same implementation, and the same token only +1)
    onWatchedFileChange: file => {
      void hotReloadVersions
        .noteFile(file)
        .then(changed => {
          if (changed) {
            hotReloadStatus.versionsChanged();
          }
        })
        .catch(() => undefined);
    },
    // IDE-HOT-100: def structure gate blocks → the state machine marks RESTART_REQUIRED for presentation (same source as the log;
    // the block itself is the existing HOT-005 face). targetId is reverse-resolved via the action name; when
    // it cannot be resolved that occurrence is honestly left unmarked (no target identity, no fabrication); rootId is resolved per file, skipped when unresolvable.
    onRestartRequired: (actionName, files, reasons) => {
      void Promise.resolve(hotReloadTargetStateWiring.resolveTargetId(actionName)).then(targetId => {
        if (targetId === null) {
          return;
        }
        for (const file of files) {
          const rootId = hotReloadTargetStateWiring.resolveRootId(file);
          if (rootId === null) {
            continue;
          }
          hotReloadFileStateMachine.markRestartRequired({ rootId, targetId }, [file], reasons);
        }
      });
    },
    // IDE-HOT-102: deployment-channel wiring — the channel is resolved only when the current active profile has a hotReload section
    // (validated via resolveReloadTransport); unconfigured returns null, the send falls back to the existing
    // actionName channel. targetId=profile.id (stable identity, used as the ledger key, no drift on rename).
    // Cross-fix (round two): the same resolution exit offers retry for failed targets — after a deployment-channel target (profile
    // ID) fails, retry rejoins the same send channel, no longer only reverse-resolving the quick action action.
    resolveChannelTransport: resolveHotReloadChannelTransport
  });
  // IDE-HOT-102: deployment-level hot-reload channel config panel (official/HTTP + connectivity test) — reads/writes
  // the hotReload section per profile; unconfigured falls back to the existing actionName channel. Probing only goes through
  // transport.probe() (a real channel built via resolveReloadTransport), never writes the profile.
  context.subscriptions.push(
    vscode.commands.registerCommand('kbengine.hotReload.configureChannel', async (options?: { entry?: 'preset' | 'advanced'; profileId?: string }) => {
      const profileStore = new ProjectProfileStore(context.workspaceState);
      const saved = await runHotReloadChannelConfigCommand({
        listProfiles: () => profileStore.list(),
        saveHotReload: (id, config) => profileStore.saveHotReload(id, config),
        ensureDefaultProfile: ensureDefaultProfileDep,
        allowNonLoopback: readHttpAllowNonLoopback,
        // RUST-358 (HR-HTTP-016): the preview carries the current active Python file (a more specific, precise
        // request); with no active Python file it uses the empty set (the preview honestly shows no file payload, no fabrication).
        previewRequest: (config, target) =>
          defaultPreviewRequest(config, target, activeHotReloadPreviewFiles()),
        ui: {
          showQuickPick: (items, options) => Promise.resolve(vscode.window.showQuickPick(items, { title: options.title })),
          showInputBox: options =>
            Promise.resolve(vscode.window.showInputBox({ title: options.title, value: options.value, prompt: options.prompt })),
          showInformationMessage: message => Promise.resolve(vscode.window.showInformationMessage(message)),
          showErrorMessage: message => Promise.resolve(vscode.window.showErrorMessage(message))
        }
      }, options ?? {});
      // both write-to-disk and cancel re-read once: the status-bar channel light follows the panel result (no stale green/red)
      hotReloadChannelSwitch.refresh();
      return saved;
    })
  );
  // IDE-REV-025: display entry for multi-target batch aggregation — full ledger merge, partial names the failed targets
  context.subscriptions.push(
    vscode.commands.registerCommand('kbengine.hotReload.showBatchSummary', () => {
      runHotReloadBatchSummaryCommand(hotReloadTargetStateStore, {
        logBlock: text => hotReloadStatus.log(text),
        show: () => hotReloadStatus.showLog()
      });
    })
  );
  // IDE-REV-026: operation entry for retrying failed targets — only failed targets in the ledger go through the real action entry
  // to resend (the confirmed-success side isn't re-delivered, the send count doesn't increase); cancel goes through the withProgress progress
  // notification token; after cancel, targets not yet initiated are no longer sent; resend booking follows the same path as fire:
  // the existing HOT-002..004 faces (including accepted/applied promotion and verification-window settlement). Action reverse lookup
  // prefers named registered actions and scan scripts; @http: is most prone to drift by index alignment, so it goes last. Settlement handles
  // are cleared together with command disposal.
  const hotReloadRetrySettleHandles = new Set<unknown>();
  const resolveHotReloadActionNameForTarget = async (targetId: string): Promise<string | null> => {
    const tree = await quickActionManager.getTreeData();
    const registered = tree.registered.find(entry => entry.target === targetId);
    if (registered) {
      return registered.name;
    }
    const script = tree.scripts.find(entry => entry.target === targetId);
    if (script) {
      return script.name;
    }
    const http = tree.httpRequests.find(entry => entry.target === targetId);
    return http ? `@http:${http.requestSource}:${http.requestIndex}` : null;
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('kbengine.hotReload.retryFailed', () =>
      vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'KBEngine 热更失败目标重试', cancellable: true },
        (_progress, token) =>
          runHotReloadRetryCommand(
            hotReloadTargetStateStore,
            {
              runAction: runQuickActionForHotReload,
              resolveActionNameForTarget: resolveHotReloadActionNameForTarget,
              targetState: hotReloadTargetStateWiring,
              // Cross-fix (round two): retry after a deployment-channel target (profile ID) failure rejoins
              // the same send channel (same resolution exit as the fire path)
              resolveChannelTransport: resolveHotReloadChannelTransport,
              noteEngineDigest: (key, file, body) => hotReloadEngineDigestRegister.note(key, file, body),
              timers: realHotReloadTimerDeps,
              settleHandles: hotReloadRetrySettleHandles,
              // RT-3 (IDE-HOT-005): before resending, pass the same def structure gate as the fire path (same
              // baseline book); blocked ones mark RESTART_REQUIRED for presentation (targetId is the ledger-key target).
              defGate: hotReloadDefGate,
              onRestartRequired: (targetId, files, reasons) => {
                for (const file of files) {
                  const rootId = hotReloadTargetStateWiring.resolveRootId(file);
                  if (rootId === null) {
                    continue;
                  }
                  hotReloadFileStateMachine.markRestartRequired({ rootId, targetId }, [file], reasons);
                }
              },
              isCancelled: () => token.isCancellationRequested
            },
            {
              logBlock: text => hotReloadStatus.log(text),
              show: () => hotReloadStatus.showLog()
            }
          )
      )
    ),
    {
      dispose: (): void => {
        for (const handle of hotReloadRetrySettleHandles) {
          realHotReloadTimerDeps.clear(handle);
        }
        hotReloadRetrySettleHandles.clear();
      }
    }
  );
  // IDE-REV-027: revision evidence display — the ledger renders three evidence types per target per file, each
  // naming its source: fileHash = local sha256 recompute of current content; semanticHash = .def structural
  // semantic fingerprint (comments/whitespace don't affect it); engineDigest = runtime receipt report (the evidence book
  // attributes it by echo source). Types aren't compared across or impersonated across; a missing kind is honestly absent, no filler filling.
  context.subscriptions.push(
    vscode.commands.registerCommand('kbengine.hotReload.showRevisionEvidence', () => {
      void runHotReloadRevisionEvidenceCommand(
        hotReloadTargetStateStore,
        {
          readFileContent: file => hotReloadTargetStateWiring.readFileContent!(file),
          digests: hotReloadEngineDigestRegister
        },
        {
          logBlock: text => hotReloadStatus.log(text),
          show: () => hotReloadStatus.showLog()
        }
      );
    })
  );

  // IDE-HOT-100 presentation: file-tree badge + file-top CodeLens status dot + filtering by status
  // (("which changed but not yet reloaded" = DIRTY∪SENT). The state machine is a derived view; presentation only maps the view
  // into badges/lenses/reports; reads and the target set go through injected faces. def structure block (RESTART_
  // REQUIRED) and FAILED each have their own color, never mixed.
  const hotReloadStateReadFile = async (file: string): Promise<string | undefined> =>
    (await hotReloadTargetStateWiring.readFileContent!(file)) ?? undefined;
  // Target set: targets recorded in the ledger (the fact source) + targets the quick action tree already knows (covering not-yet-sent
  // files; the first badge query registers the session baseline). The tree is read once and cached; config changes refresh it.
  const hotReloadTargetCache = new Set<string>();
  const refreshHotReloadTargetCache = async (): Promise<void> => {
    hotReloadTargetCache.clear();
    try {
      const tree = await quickActionManager.getTreeData();
      for (const entry of [...tree.registered, ...tree.scripts, ...tree.httpRequests]) {
        if (entry.target) {
          hotReloadTargetCache.add(entry.target);
        }
      }
    } catch {
      // Tree temporarily unreadable: honestly an empty set, badges only recognize ledger-fact targets
    }
  };
  void refreshHotReloadTargetCache();
  const hotReloadTargetsForRoot = (rootId: string): string[] => {
    const targets = new Set<string>(hotReloadTargetCache);
    for (const key of hotReloadTargetStateStore.targetsWithRecords()) {
      if (key.rootId === rootId) {
        targets.add(key.targetId);
      }
    }
    return [...targets];
  };
  const hotReloadFileDecorationProvider = new HotReloadFileDecorationProvider({
    stateMachine: hotReloadFileStateMachine,
    ledger: hotReloadTargetStateStore,
    resolveRootId: file => hotReloadTargetStateWiring.resolveRootId(file),
    targetsForRoot: hotReloadTargetsForRoot,
    readFileContent: hotReloadStateReadFile
  });
  context.subscriptions.push(
    vscode.window.registerFileDecorationProvider(hotReloadFileDecorationProvider),
    hotReloadFileDecorationProvider
  );
  const hotReloadFileStateLensProvider = new HotReloadFileStateCodeLensProvider({
    stateMachine: hotReloadFileStateMachine,
    ledger: hotReloadTargetStateStore,
    resolveRootId: file => hotReloadTargetStateWiring.resolveRootId(file),
    targetsForRoot: hotReloadTargetsForRoot,
    // Modified-time span (FILE-TIME-001 merged in; the first line is one complete hot-reload info line): on-disk mtime
    stat: async (file: string) => {
      const stat = await vscode.workspace.fs.stat(vscode.Uri.file(file));
      return { mtimeMs: stat.mtime };
    }
  });
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider({ pattern: '**/*.{py,def}' }, hotReloadFileStateLensProvider),
    hotReloadFileStateLensProvider
  );
  // A ledger booking refreshes the presentation face immediately (the forward reference is connected once the provider is built; receipt landing / annotation
  // write-back / resend generation all pass through store.record → onRecorded up to here, and badges and status dots follow).
  hotReloadStateViewRefresh.refresh = () => {
    hotReloadFileDecorationProvider.refresh();
    hotReloadFileStateLensProvider.refresh();
  };
  // Refresh badges/status dots after save (file content changes reflected immediately); config changes refresh the target cache
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(() => {
      hotReloadFileDecorationProvider.refresh();
      hotReloadFileStateLensProvider.refresh();
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      // Same rule as the global configWatcher: refresh only on kbengine-section changes; unrelated config is untouched
      if (!event.affectsConfiguration('kbengine')) {
        return;
      }
      void refreshHotReloadTargetCache();
      hotReloadFileDecorationProvider.refresh();
      hotReloadFileStateLensProvider.refresh();
    })
  );
  // Status filtering (attention set = DIRTY∪SENT) and status-dot click (single-file cross-target details) both land on
  // the "KBEngine Hot Update" channel, same source as the existing hot-reload log.
  context.subscriptions.push(
    vscode.commands.registerCommand('kbengine.hotReload.filterByState', () =>
      runHotReloadFileStateFilterCommand(
        {
          stateMachine: hotReloadFileStateMachine,
          ledger: hotReloadTargetStateStore,
          readFileContent: hotReloadStateReadFile
        },
        {
          logBlock: text => hotReloadStatus.log(text),
          show: () => hotReloadStatus.showLog()
        }
      )
    ),
    vscode.commands.registerCommand('kbengine.hotReload.showFileState', (file?: string) => {
      if (typeof file !== 'string' || file.length === 0) {
        hotReloadStatus.log('无活动文件:状态点点击需带文件参数');
        return;
      }
      // HOT-VER: manual trigger paths first file a sampling record (same with the watch toggle off), then write the status detail,
      // version line and status-bar badge share one source — the same ledger and same implementation as the watcher path.
      void hotReloadVersions
        .noteFile(file)
        .catch(() => undefined)
        .then(() => {
          hotReloadStatus.versionsChanged();
          const versionLine = hotReloadVersions.describeVersion(file);
          return runShowHotReloadFileStateCommand(
            {
              stateMachine: hotReloadFileStateMachine,
              ledger: hotReloadTargetStateStore,
              readFileContent: hotReloadStateReadFile,
              resolveRootId: filePath => hotReloadTargetStateWiring.resolveRootId(filePath),
              targetsForRoot: hotReloadTargetsForRoot
            },
            {
              logBlock: text => {
                if (versionLine !== undefined) {
                  hotReloadStatus.log(versionLine);
                }
                hotReloadStatus.log(text);
              },
              show: () => hotReloadStatus.showLog()
            },
            file
          );
        });
    })
  );

  // Temp-edit hot-reload quick action (book §19 HR-PR-02): temp-edit first → optional auto
  // restore → reloadScript → result echo. The toggle is off by default (same as kbengine.hotReload.enabled
  // rule); reloadScript doesn't start a second HTTP stack, it reuses the existing quick action channel
  // (both the HTTP and terminal legs go through quickActionManager.runByName); echo goes through
  // the "KBEngine HTTP Shortcut Request" OUTPUT channel + a separate problems channel (diagnostic set, cleared on success).
  // Hard rule: accepted≠applied — however good the channel receipt, it only reports "sent (unconfirmed)",
  // never displays "hot-updated".
  const tempEditDiagnostics = vscode.languages.createDiagnosticCollection(
    'KBEngine 临时编辑热更新'
  );
  context.subscriptions.push(tempEditDiagnostics);
  const runTempEditReloadCommand = vscode.commands.registerCommand(
    'kbengine.hotReload.tempEdit.run',
    async () => {
      const settings = readTempEditReloadSettings(
        tempEditSectionReader(
          vscode.workspace.getConfiguration('kbengine').get<unknown>('hotReload', undefined)
        )
      );
      if (!settings.enabled) {
        void vscode.window.showWarningMessage(
          '临时编辑热更新已停用(默认关);确认风险后在设置 kbengine.hotReload.tempEdit.enabled 开启'
        );
        return;
      }
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('临时编辑热更新需要活动编辑器中的文件');
        return;
      }
      const targetDoc = { fsPath: editor.document.uri.fsPath, label: path.basename(editor.document.uri.fsPath) };
      const decoder = new TextDecoder();
      const result = await runTempEditReload(targetDoc, settings, {
        readFile: async doc =>
          decoder.decode(await vscode.workspace.fs.readFile(vscode.Uri.file(doc.fsPath))),
        writeFile: async (doc, content) => {
          await vscode.workspace.fs.writeFile(
            vscode.Uri.file(doc.fsPath),
            new TextEncoder().encode(content)
          );
        },
        // Unattended rule: skip the confirmation dialog, and don't pollute the "last executed" memory either
        runReloadAction: name =>
          quickActionManager.runByName(name, { suppressConfirm: true, skipLastRun: true }),
        log: line => httpRequestChannel.appendLine(`[临时编辑热更新] ${line}`),
        reportProblem: (doc, message) => {
          if (message === null) {
            tempEditDiagnostics.delete(editor.document.uri);
            return;
          }
          tempEditDiagnostics.set(editor.document.uri, [
            new vscode.Diagnostic(
              new vscode.Range(0, 0, 0, 1),
              `临时编辑热更新: ${message}`,
              vscode.DiagnosticSeverity.Error
            )
          ]);
        }
      });
      if (result.phase === 'sent-unverified') {
        void vscode.window.showInformationMessage(
          `临时编辑热更新:已发送(未确认)。引擎是否 applied 未知,详见输出通道「KBEngine HTTP 快捷请求」。`
        );
      } else if (result.phase !== 'missing-action') {
        void vscode.window.showErrorMessage(`临时编辑热更新失败: ${result.detail}`);
      }
    }
  );
  context.subscriptions.push(runTempEditReloadCommand);

  return {
    fileChangeRouter,
    pipelineQueue: readPipelineQueue
  };
}
