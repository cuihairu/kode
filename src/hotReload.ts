import { createHash } from 'crypto';
import { getSharedFileTextCache } from './backend/sharedFileTextCache';
import { HotReloadPrewarmScheduler } from './backend/hotReloadPrewarm';
import { normalizeDocumentKey } from './backend/documentStore';

import * as vscode from 'vscode';
import {
  formatHotReloadTime,
  HotReloadStatusController,
  type HotReloadGlobSource,
  type HotReloadWatchOffReason
} from './hotReloadStatus';
import {
  HotReloadDiagnosticsPanel,
  HOT_RELOAD_DIAGNOSTICS_CHANNEL_NAME,
  HOT_RELOAD_SHOW_DIAGNOSTICS_COMMAND
} from './backend/hotReloadDiagnostics';
import { createSharedFileEventMerger, type SharedFileEvent } from './backend/sharedFileEvents';
import {
  buildNonPythonChangeEvent,
  createFileChangeRouter,
  type FileChangeKind,
  type FileChangeRouter
} from './backend/fileChangeBypass';
import { resolveAssetsRootForWorkspace } from './scanRoots';
import {
  HotReloadTargetStateStore,
  type HotReloadDeliveryOutcome
} from './backend/hotReloadTargetState';
import { recordHttpDelivery } from './backend/hotReloadDelivery';
import { applyAcceptedReceipt } from './backend/hotReloadReceipt';
import { HOT_RELOAD_APPLIED_SETTLE_MS, settleAppliedStatus, verifyAppliedReceipt } from './backend/hotReloadAppliedCheck';
import { createDefStructuralGate, type DefStructuralGate } from './backend/hotReloadDefGate';
import { checkHotReloadConfigFiles, isHotReloadConfigFile } from './backend/hotReloadConfigGate';
import { analyzeTypesImpact, formatTypesImpactReport } from './backend/hotReloadTypesImpact';
import { FingerprintStats } from './backend/hotReloadFingerprintStats';
import {
  analyzeEntitiesImpact,
  formatEntitiesImpactReport
} from './backend/hotReloadEntitiesImpact';
import { sendFilesViaReloadChannel } from './backend/hotReloadChannelSend';
import { sendDefaultHotfix } from './backend/hotReloadDefaultHotfix';
import { showHotReloadFirstRunNotice, HOT_RELOAD_NOTICE_KEY } from './backend/hotReloadNotice';
import { writeHotReloadEnabled } from './hotReloadToggle';
import { formatFileChangeMeta, type FileChangeMetaResolver } from './backend/fileChangeMeta';
import { normalizeFileIdentity } from './backend/pathIdentity';
import type { ReloadTransport } from './backend/hotReloadTransport';
import type { HttpTransport } from './backend/httpRequestService';
import type { PackageDirProbe } from './backend/httpRequests';
import {
  HotReloadSavePipeline,
  isStaleResponse,
  type SavePipelineQueueSnapshot
} from './backend/hotReloadSavePipeline';
import type { FileSnapshot, SyntaxCheck } from './backend/hotReloadSavePipeline';
import {
  createHotReloadProviderHost,
  createHttpHotfixSendProvider,
  type HotReloadProviderHost
} from './backend/hotReloadProviderAssembly';
import {
  buildEngineProfile,
  type HotReloadProvider,
  type HotReloadResolvedLifecycle
} from './backend/hotReloadPluginApi';
import { createPythonSyntaxGate } from './backend/hotReloadSyntaxGate';
import { createPythonExecService } from './backend/pythonExecService';
import { createExecServiceCompile } from './backend/pythonExecSyntaxCompile';
import { resolveProfileInterpreter } from './profileInterpreter';
import {
  HotReloadDiskWatchController,
  type DiskWatchDiagnostic,
  type DiskWatcherFactory
} from './backend/hotReloadDiskWatch';
import { matchesHotReloadGlob } from './backend/hotReloadFileVersion';
import { canonicalizeScriptFilePath } from './backend/hotReloadModuleIdentity';

export { HOT_RELOAD_TOGGLE_COMMAND } from './hotReloadToggle';

// automatic hot reload (feature gap survey G5, docs/reference-feature-gap.md): file save/watch →
// trigger the specified quick action. User directive 2026-11-06: gating on by default (also on when config is missing,
// explicit false still turns it off); once enabled the watch scope is **derived from assetsRoot by default** (design §11.1:
// globs unwritten → `<assetsRoot>/**/*.py`; no valid assetsRoot means an explicit error, never fall back
// to a bare `**/*.py` full scan); explicit globs take effect as-is; events debounce to merge rapid saves, config/derived value
// changes rebuild the watcher in lockstep (§11.4). With no action name configured, a save immediately POSTs the default hot-reload request to
// http://127.0.0.1:8090/hotfix?module_name=<moduleName> (body also carries module_name=<moduleName>,
// carrying it in both places accommodates different server parameter-reading conventions; duplicating the same value is harmless), one-click off = status bar click /
// kbengine.hotReload.toggle (writes the config back).
// non-py changes go through the bypass channel (§11.2): events are still captured but not handled now (zero delivery, zero state transitions),
// rust parsing is notified on demand per the consumer registry (§11.3, `$/kode/fileChanged`; when rust is unavailable
// silent degradation).
// status bar feedback (HR-UI-001): assembly wires the built-in state machine controller; Watch Off/Ready/
// Ready (config error)/Sending/Sent (unconfirmed)/Failed shown on screen; an action completing without error is only recorded unconfirmed,
// business receipts are not verified.
// IDE-REV-021: injecting targetState turns on per-send bookkeeping in the 'rootId × targetId' two-dimensional ledger
// (the same file sent to different instances lands separately, switching targets does not reuse the previous target's state); action completion
// without a receipt still records sent-unverified—transport success ≠ applied success, no hot-reload success claimed.

export const HOT_RELOAD_DEFAULT_DEBOUNCE_MS = 500;

/**
 * RUST-398: in-batch types.xml decision (a KBEngine type table file name, any directory; same
 * path-shape rule as isHotReloadConfigFile, no guessing of project layout).
 */
const isTypesXmlBasename = (file: string): boolean => {
  const norm = file.replace(/\\/g, '/');
  return norm.slice(norm.lastIndexOf('/') + 1).toLowerCase() === 'types.xml';
};

/**
 * RUST-399: in-batch entities.xml decision (a KBEngine entity registration file, any directory; same
 * path-shape rule as isHotReloadConfigFile, no guessing of project layout).
 */
const isEntitiesXmlBasename = (file: string): boolean => {
  const norm = file.replace(/\\/g, '/');
  return norm.slice(norm.lastIndexOf('/') + 1).toLowerCase() === 'entities.xml';
};
/** Tail segment of the derived glob: hot reload only handles .py (non-py goes to the bypass, never delivered) */
export const HOT_RELOAD_DERIVED_GLOB_SUFFIX = '**/*.py';
/** Remedy pointer for a missing root (status bar tooltip and diagnostic log share one source, no silent full scan) */
export const HOT_RELOAD_ASSETS_ROOT_REMEDY =
  '未配 kbengine.assetsRoot,无法派生监视范围;补救:配置 kbengine.assetsRoot,或把工作区设为资产根目录的父目录';
/** IDE-REV-023 applied verification window: still unconfirmed at deadline only annotates a timeout, never impersonates any final state */
export { HOT_RELOAD_APPLIED_SETTLE_MS } from './backend/hotReloadAppliedCheck';

/** Source of the explicitly configured globs; `unset` = unwritten (or wrong type) → handed to assetsRoot derivation */
export type HotReloadGlobsSpec = 'explicit' | 'unset';

export interface HotReloadSettings {
  readonly enabled: boolean;
  readonly actionName: string;
  /** Explicit globs (unwritten = empty table; semantics distinguished by globsSpec, empty table is not the same as unwritten) */
  readonly globs: string[];
  readonly globsSpec: HotReloadGlobsSpec;
  /** RUST-337 path denial table (strict prefix + whole-segment boundary, denial precedes root permission); unwritten = empty table */
  readonly denylist: string[];
  /** RUST-337 path permission table (strict prefix + whole-segment boundary; non-empty = only entries in the table, empty = unrestricted);
   * denial precedes permission; unwritten = empty table */
  readonly pathAllowlist: string[];
  readonly debounceMs: number;
  /** HR-WATCH-001 trigger source mode: onSave (default, recommended; watcher write events)/
   *  onDiskChange (a separate per-root disk watch; external edits/generation/Git checkout enter the same chain) */
  readonly triggerMode: HotReloadTriggerMode;
  /** HR-WATCH-007 write stability window (send only when two consecutive snapshots match); 0 = no stability wait (default) */
  readonly stabilityWindowMs: number;
  /** HR-WATCH-012 syntax gate (full interpreter compile check); false = no check, pass through as-is */
  readonly syntaxGate: boolean;
  /** HR-WATCH-013 wave flush (finalized within the same window merge into one batch); 0 = finalize merges into the pool immediately (default) */
  readonly batchFlushMs: number;
  /** HR-WATCH-016 batch preview threshold (a wave batch exceeding this file count only holds in preview; the command releases it) */
  readonly batchPreviewThreshold: number;
  /** HR-PR-08 send provider slot: when true, a send with no action name first asks the registry
   *  (first responder wins); no responder falls back to the existing default hot-reload face; false = default, face not in chain */
  readonly sendViaProviders: boolean;
  /** HR-MOD-008 single-level root fallback: when true, Foo.py directly under a root resolves a bare short name;
   *  false = default deny (book §19.1), zero-config behavior unchanged */
  readonly allowRootLevelStem: boolean;
  /** HR-UI-013 notify mode: silent = no popups at all (none for success/failure/summary; information
   *  still lands in audit/status bar/history, nothing lost)/errors = failure popups + silent success (default, keeps
   *  the existing action-failure and def-intercept warning popups, one per batch on send failure)/summary = one
   *  batch result summary popup per completed batch (success pops too, with failure detail). Storm guard = one per batch,
   *  no per-file flooding. */
  readonly notify: HotReloadNotifyMode;
}

/** HR-UI-013 notify mode (kept in lockstep with the package.json kbengine.hotReload.notify enum) */
export type HotReloadNotifyMode = 'silent' | 'errors' | 'summary';

export const HOT_RELOAD_DEFAULT_NOTIFY: HotReloadNotifyMode = 'errors';

/** HR-WATCH-001 trigger source mode (kept in lockstep with the package.json kbengine.hotReload.triggerMode enum) */
export type HotReloadTriggerMode = 'onSave' | 'onDiskChange';

export const HOT_RELOAD_DEFAULT_TRIGGER_MODE: HotReloadTriggerMode = 'onSave';

/** HR-WATCH-016 batch preview threshold default (same value as the pipeline pure-core default) */
export const HOT_RELOAD_DEFAULT_BATCH_PREVIEW_THRESHOLD = 50;

/** Config read port: same shape as vscode.ConfigurationShape; tests drive it with an in-memory stand-in */
export interface ConfigReader {
  get: <T>(key: string, defaultValue: T) => T;
}

/**
 * globs read (§11.1): only an **array** counts as user-written (spec=explicit; an empty array is also an explicit
 * 'watch no pattern at all' → watch-off); unwritten/wrong type always spec=unset, handed to assetsRoot
 * derivation—never fall back to a bare whole-workspace scan (the wrong fallback named by design §11.1).
 */
const readGlobs = (raw: unknown): { globs: string[]; globsSpec: HotReloadGlobsSpec } => {
  if (!Array.isArray(raw)) {
    return { globs: [], globsSpec: 'unset' };
  }
  const kept = raw
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item.length > 0);
  return { globs: kept, globsSpec: 'explicit' };
};

/** Tolerant read: wrong type or negative debounce always falls back to defaults; broken config never drags down assembly.
 * enabled default/wrong type always falls back to 'on' (user directive 2026-11-06 default on); an explicit
 * hardcoded false reads out as-is and stays off—the user's explicit off must take effect. */
export function readHotReloadSettings(reader: ConfigReader): HotReloadSettings {
  const enabled = reader.get<boolean>('enabled', true);
  const actionName = reader.get<string>('actionName', '');
  const debounceMs = reader.get<number>('debounceMs', HOT_RELOAD_DEFAULT_DEBOUNCE_MS);
  const triggerMode = reader.get<string>('triggerMode', HOT_RELOAD_DEFAULT_TRIGGER_MODE);
  const stabilityWindowMs = reader.get<number>('stabilityWindowMs', 0);
  const syntaxGate = reader.get<boolean>('syntaxGate', false);
  const batchFlushMs = reader.get<number>('batchFlushMs', 0);
  const batchPreviewThreshold = reader.get<number>(
    'batchPreviewThreshold',
    HOT_RELOAD_DEFAULT_BATCH_PREVIEW_THRESHOLD
  );
  const sendViaProviders = reader.get<boolean>('sendViaProviders', false);
  const allowRootLevelStem = reader.get<boolean>('allowRootLevelStem', false);
  const notify = reader.get<string>('notify', HOT_RELOAD_DEFAULT_NOTIFY);
  const { globs, globsSpec } = readGlobs(reader.get<unknown>('globs', undefined));
  // RUST-337 tolerant read: non-array is always an empty table (zero-config behavior verbatim unchanged); within an array
  // non-string items are dropped, non-empty kept (same rule as readGlobs)
  const denylistRaw = reader.get<unknown>('denylist', undefined);
  const denylist = Array.isArray(denylistRaw)
    ? denylistRaw
        .filter((item): item is string => typeof item === 'string')
        .map(item => item.trim())
        .filter(item => item.length > 0)
    : [];
  // RUST-337 pathAllowlist uses the same tolerant rule as denylist (non-array/non-string items dropped)
  const pathAllowlistRaw = reader.get<unknown>('pathAllowlist', undefined);
  const pathAllowlist = Array.isArray(pathAllowlistRaw)
    ? pathAllowlistRaw
        .filter((item): item is string => typeof item === 'string')
        .map(item => item.trim())
        .filter(item => item.length > 0)
    : [];
  return {
    enabled: typeof enabled === 'boolean' ? enabled : true,
    actionName: typeof actionName === 'string' ? actionName : '',
    globs,
    globsSpec,
    denylist,
    pathAllowlist,
    debounceMs:
      typeof debounceMs === 'number' && debounceMs >= 0 ? debounceMs : HOT_RELOAD_DEFAULT_DEBOUNCE_MS,
    // Tolerant: out-of-enum spellings (including wrong types) always fall back to the default onSave, no half-states guessed
    triggerMode: triggerMode === 'onDiskChange' ? 'onDiskChange' : HOT_RELOAD_DEFAULT_TRIGGER_MODE,
    // Tolerant numeric face: wrong type/negative values always fall back to defaults; broken config does not drag down assembly
    stabilityWindowMs:
      typeof stabilityWindowMs === 'number' && stabilityWindowMs >= 0 ? stabilityWindowMs : 0,
    syntaxGate: typeof syntaxGate === 'boolean' ? syntaxGate : false,
    batchFlushMs: typeof batchFlushMs === 'number' && batchFlushMs >= 0 ? batchFlushMs : 0,
    batchPreviewThreshold:
      typeof batchPreviewThreshold === 'number' && batchPreviewThreshold >= 0
        ? batchPreviewThreshold
        : HOT_RELOAD_DEFAULT_BATCH_PREVIEW_THRESHOLD,
    sendViaProviders: typeof sendViaProviders === 'boolean' ? sendViaProviders : false,
    // HR-MOD-008 same boolean tolerance: non-boolean always falls back to false = default deny, zero-config unchanged
    allowRootLevelStem: typeof allowRootLevelStem === 'boolean' ? allowRootLevelStem : false,
    // HR-UI-013 tolerant: out-of-enum spellings (including wrong types) always fall back to the default errors
    // (failure toasts), no half-states guessed; silent/summary read out as-is
    notify: notify === 'silent' || notify === 'summary' ? notify : HOT_RELOAD_DEFAULT_NOTIFY
  };
}

/** HR-WATCH-007 stability window snapshot read (real implementation): workspace.fs reads full text + sha256; unreadable
 *  (deleted/unreadable) truthfully null, the core drops it as censored, no content guessed.
 *  2026-12-25: routed through the shared stat-validated text cache (mtimeMs+size
 *  fingerprint) — repeated reads of an unchanged file (stability double-reads,
 *  repeated saves/rebuilds) skip disk IO entirely; the vscode.workspace.fs read
 *  seam is preserved (remote/virtual workspaces keep their original semantics). */
const readScriptSnapshot = async (file: string): Promise<FileSnapshot | null> => {
  try {
    // Buffer fast path (2026-12-25 first-read optimization): an OPEN and SAVED
    // document is the text truth source at zero disk IO. A dirty buffer is NOT
    // used — the stability window compares on-disk state, so an unsaved buffer
    // would hash content that is not on disk (wrong stability verdict).
    const identity = normalizeFileIdentity(file);
    for (const document of vscode.workspace.textDocuments) {
      if (normalizeDocumentKey(document.uri) === identity && !document.isDirty) {
        const content = document.getText();
        return { hash: createHash('sha256').update(content).digest('hex'), content };
      }
    }
    const read = await getSharedFileTextCache().readThroughAsync(file, async path => {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(path));
      return Buffer.from(bytes).toString('utf8');
    });
    return { hash: createHash('sha256').update(read.text).digest('hex'), content: read.text };
  } catch {
    return null;
  }
};

/** Test seam: the cache-routed snapshot read (production face is unchanged). */
export const readScriptSnapshotForTests = readScriptSnapshot;

/** Normalize a path into a glob with forward slashes and strip the trailing slash (Windows backslashes normalized too) */
const normalizePathForGlob = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '');

/**
 * Derive the hot-reload watch pattern from assetsRoot (§11.1):
 * - assetsRoot inside the workspace → the `${workspaceFolder}/<relative path>` + suffix shape;
 * - outside the workspace → absolute path (forward slashes);
 * - assetsRoot empty → empty string (caller errors explicitly on the missing root, no fallback to full scan).
 * Always ends with HOT_RELOAD_DERIVED_GLOB_SUFFIX (`**\/*.py`): hot reload only handles .py.
 */
export function deriveHotReloadGlob(assetsRoot: string, workspaceRoot: string): string {
  const root = normalizePathForGlob((assetsRoot ?? '').trim());
  if (!root) {
    return '';
  }
  const workspace = normalizePathForGlob((workspaceRoot ?? '').trim());
  if (workspace && (root === workspace || root.startsWith(`${workspace}/`))) {
    const relative = root === workspace ? '' : `${root.slice(workspace.length + 1)}/`;
    return `\${workspaceFolder}/${relative}${HOT_RELOAD_DERIVED_GLOB_SUFFIX}`;
  }
  return `${root}/${HOT_RELOAD_DERIVED_GLOB_SUFFIX}`;
}

/**
 * Watch registration shape (§11.1 + IDE-ACC-011): the derived glob's `${workspaceFolder}` variable
 * is not expanded at the API layer (vscode GlobPattern has no variable substitution), so registration lands as a
 * RelativePattern—inside the workspace anchored at the workspace root (relative subpath), outside anchored at the
 * asset root itself; the watch range is verbatim-equivalent to the derived glob. suffix e.g. `**\/*.py` (hot-reload face)/`**\/*` (bypass face).
 */
export function deriveWatcherPattern(
  assetsRoot: string,
  workspaceRoot: string,
  suffix: string
): { base: string; pattern: string } {
  const root = normalizePathForGlob((assetsRoot ?? '').trim());
  const workspace = normalizePathForGlob((workspaceRoot ?? '').trim());
  if (workspace && (root === workspace || root.startsWith(`${workspace}/`))) {
    const relative = root === workspace ? '' : root.slice(workspace.length + 1);
    return { base: workspace, pattern: relative ? `${relative}/${suffix}` : suffix };
  }
  return { base: root, pattern: suffix };
}

/** §11.1 decision failure: no valid assetsRoot available (explicit error, never a silent full scan) */
export interface HotReloadWatchPlanError {
  readonly code: 'assets-root-missing';
  readonly message: string;
}

/** §11.1 watch plan: three states (explicit/derived/off) + error and off reason; assembly builds the watcher and state from it */
export interface HotReloadWatchPlan {
  readonly globs: readonly string[];
  readonly source: HotReloadGlobSource | 'none';
  readonly watchOff: HotReloadWatchOffReason | null;
  readonly error: HotReloadWatchPlanError | null;
}

export interface HotReloadWatchPlanInput {
  readonly enabled: boolean;
  /** Explicit globs (ignored when globsSpec=unset) */
  readonly globs: readonly string[];
  readonly globsSpec: HotReloadGlobsSpec;
  readonly assetsRoot: string;
  readonly workspaceRoot: string;
}

/**
 * §11.1 decision table (pure function, easy to test directly):
 * off → watch-off (disabled); on with globs written → explicit as-is (empty array = watch-off
 * empty-globs); on without globs → derive from assetsRoot; derivation impossible → explicit error.
 */
export function planHotReloadWatch(input: HotReloadWatchPlanInput): HotReloadWatchPlan {
  if (!input.enabled) {
    return { globs: [], source: 'none', watchOff: 'disabled', error: null };
  }
  if (input.globsSpec === 'explicit') {
    return input.globs.length > 0
      ? { globs: [...input.globs], source: 'explicit', watchOff: null, error: null }
      : { globs: [], source: 'none', watchOff: 'empty-globs', error: null };
  }
  const derived = deriveHotReloadGlob(input.assetsRoot, input.workspaceRoot);
  if (!derived) {
    return {
      globs: [],
      source: 'none',
      watchOff: null,
      error: { code: 'assets-root-missing', message: HOT_RELOAD_ASSETS_ROOT_REMEDY }
    };
  }
  return { globs: [derived], source: 'derived', watchOff: null, error: null };
}

/** Timer injection port: assembly defaults to real setTimeout; tests use a deterministic in-memory timer */
export interface HotReloadTimerDeps {
  set: (callback: () => void, delayMs: number) => unknown;
  clear: (handle: unknown) => void;
}

export const realHotReloadTimerDeps: HotReloadTimerDeps = {
  set: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

/** Debounce trigger: only the last event at a given moment is kept; consecutive saves merge into one trigger.
 *  After HR-PR-04 wiring it remains as the assembly-level merge window: pipeline per-file finalization flows into pendingOut,
 *  and this class composes one batch for the send orchestration (the def structure gate's 'hold the whole batch' contract depends on same-batch co-visibility;
 *  per-file direct sends would let py files in a mixed batch bypass the gate—hotReloadDefGateWiring pins this contract). */
export class HotReloadTrigger {
  private readonly fire: () => void;
  private readonly timers: HotReloadTimerDeps;
  private handle: unknown;

  constructor(fire: () => void, timers: HotReloadTimerDeps) {
    this.fire = fire;
    this.timers = timers;
  }

  schedule(debounceMs: number): void {
    if (this.handle !== undefined) {
      this.timers.clear(this.handle);
    }
    this.handle = this.timers.set(
      () => {
        this.handle = undefined;
        this.fire();
      },
      debounceMs
    );
  }

  cancel(): void {
    this.timers.clear(this.handle);
    this.handle = undefined;
  }

  /** Whether the merge window already has a timer in flight (HR-PR-04 two-level shape: feed-level finalize emit only re-schedules when no
   *  in-flight merge timer exists—a merge window already scheduled at offer still runs as-is, keeping fire timing at 'last event
   *  + window' without slipping later; only when the in-flight window has fired and finalization arrives late (stability window/cap delay) does emit re-schedule) */
  pending(): boolean {
    return this.handle !== undefined;
  }

  dispose(): void {
    this.cancel();
  }
}

/** Read the kbengine.hotReload section: the override table stores flat keys per section; nested objects inside a section are unpacked by this repo itself.
 *  HOT-VER: exported for the assembly face to reuse—the version badge's watch-range decision reads the same globs config,
 *  same source as the watcher build/teardown rule, not a second config-reading path. */
export const hotReloadSectionReader = (): ConfigReader => {
  const section = vscode.workspace
    .getConfiguration('kbengine')
    .get<Record<string, unknown> | undefined>('hotReload', undefined);
  return {
    get: <T>(key: string, defaultValue: T): T => {
      const value = section === undefined ? undefined : section[key];
      return (value === undefined ? defaultValue : value) as T;
    }
  };
};

export interface SetupHotReloadOptions {
  /** Injected timer (tests); default uses real setTimeout */
  readonly timers?: HotReloadTimerDeps;
  /** Report port for sync/async exceptions an action itself does not handle; default notifies the VS Code user */
  readonly onActionError?: (error: unknown) => void;
  /**
   * HR-HTTP-005 (RUST-347) workspace trust probe: read before each automatic hot-reload send;
   * untrusted (returns false) forbids any automatic HTTP/channel send and logs it truthfully (a block event
   * the user can review); default no injection = treated as trusted (zero-config no regression). Assembly injects
   * `() => vscode.workspace.isTrusted`; read at fire time, not assembly time—trust
   * state can change when the user 'trusts the workspace', so the send moment is authoritative.
   */
  readonly isWorkspaceTrusted?: () => boolean;
  /** State machine controller injection (tests); default builds a real status bar item + dedicated OUTPUT channel */
  readonly status?: HotReloadStatusController;
  /** IDE-REV-021 target state ledger wiring: when injected, each send is booked by rootId × targetId */
  readonly targetState?: HotReloadTargetStateWiring;
  /**
   * IDE-REV-027 engine digest evidence port: the real HTTP response body feeds the evidence book (the book itself
   * judges the protocol: only a non-empty digest + verbatim echo of that file enters the book, ownership not guessed). When injected, each
   * file is reported; without injection the evidence face has no runtime source.
   */
  readonly noteEngineDigest?: (
    key: { rootId: string; targetId: string },
    file: string,
    body: string | undefined
  ) => void;
  /**
   * IDE-HOT-100 structural def interception notice: called back when the def structure gate holds a batch (action name/
   * files/reason); the wiring side marks it into the file state machine's RESTART_REQUIRED presentation face.
   * Injection = callback; without injection the state machine has no way to know about the hold (the hold itself still happens as usual).
   */
  readonly onRestartRequired?: (actionName: string, files: string[], reasons: string[]) => void;
  /** Clock injection port (tests); default real Date.now, used to settle the applied verification window */
  readonly now?: () => number;
  /**
   * HR-PR-04 pipeline injection-face stand-ins (tests): the real implementations of the stability-window snapshot read
   * and syntax gate (workspace.fs read/interpreter compile) are replaced by stand-ins here; no injection = real implementation.
   * The corresponding config-key switches still work (window 0/gate off = no face injected, stand-ins excluded too).
   */
  readonly pipelineFaces?: {
    /** HR-WATCH-007 snapshot read stand-in (real implementation = workspace.fs read + sha256) */
    readonly readSnapshot?: (file: string) => Promise<FileSnapshot | null>;
    /** HR-WATCH-012 syntax gate stand-in (real implementation = interpreter compile gate, fail-open) */
    readonly syntaxCheck?: SyntaxCheck;
  };
  /**
   * HR-UI-004 live queue face: the assembly side (hot-reload history panel) reads introspection snapshots of the
   * pipeline's three queues (pending/previewHeld/wave) through this handle. setupHotReload sets it, when the
   * pipeline goes live, to a closure reading the current instance (closing over the `let pipeline` variable, still pointing
   * at the current instance across apply rebuilds, same rule as the HR-WATCH-016 preview release command); no injection = panel truthfully shows empty queues.
   */
  readonly pipelineQueue?: { current: (() => SavePipelineQueueSnapshot) | null };
  readonly onPipelineQueueChanged?: () => void;
  /**
   * HR-PR-08 fork-side send provider implementation (registration timing = assembly time; answer order = injection
   * order, first injected first to answer, injected implementations queued before the built-in one): registrations with
   * mismatched duplicate id/apiVersion are truthfully rejected and logged, never silently replaced. Default no injection = registry has only the built-in implementation.
   */
  readonly hotReloadProviders?: readonly HotReloadProvider[];
  /**
   * Default hot-reload request injection face (user directive 2026-11-06): with no actionName configured, a save
   * immediately sends `POST http://127.0.0.1:8090/hotfix?module_name=<moduleName>` (body also carries
   * module_name=<moduleName>; carrying it twice accommodates different server implementations).
   * All three are optional—transport defaults to real node http; the package probe/script roots are injected by assembly.
   */
  readonly defaultHotfix?: {
    /** Transport channel (tests inject scripted responses); default is httpRequestService's real transport */
    readonly transport?: HttpTransport;
    /** ${module} package boundary probe (directory containing __init__.py decision) */
    readonly isPackageDir?: PackageDirProbe;
    /** Script resource root for dual-name resolution (kbengine.hotReload.tempEdit.scriptRoot) */
    readonly resolveScriptRoot?: () => string;
    /** HR-MOD-006 ordered script root list (kbengine.hotReload.tempEdit.scriptRoots, smaller
     * index = higher priority): with multi-root hits > 1 only the unique minimal-rank candidate wins; unconfigured = empty table (single-root behavior unchanged). */
    readonly resolveScriptRoots?: () => readonly string[];
    /** HR-MOD-008 root-level single-level fallback switch (kbengine.hotReload.allowRootLevelStem; default off) */
    readonly resolveAllowRootLevelStem?: () => boolean;
  };

  /**
   * HOT-VER watch event outbound: each hot-reload-domain watcher event hands the file to the version book for
   * sampling (record creation/skip). This is the version book's default event source, not its prerequisite—the manual
   * trigger path does not pass through here, writing the same ledger with the same implementation. Injection = callback;
   * without injection the version book only samples via manual/receipt paths.
   */
  readonly onWatchedFileChange?: (file: string) => void;
  /**
   * IDE-HOT-102 deployment channel wiring: returns this profile's configured ReloadTransport and target
   * identity (resolved via resolveReloadTransport; null when unconfigured). Injected = that send goes through the
   * deployment channel (receipt stream feeds the ledger directly); without injection it falls back to the existing actionName channel.
   * targetId is the channel target's service identity (e.g. profile id / channel kind), used as the ledger key.
   * With configuredOnly true only the active profile is queried, preserving the provider fallback when no explicit target exists.
   */
  readonly resolveChannelTransport?: (configuredOnly?: boolean) => { transport: ReloadTransport; targetId: string } | null;
  /** IDE-HOT-102 audit 'trigger source' (who): default 'watcher-auto' automatic watching */
  readonly auditSource?: string;
  /**
   * File-change meta-info resolver (plan B, src/fileChangeMeta.ts): when injected, one meta-info line is appended
   * per file after the audit line (module/process/sha256/version, same format as the python index
   * log); without injection audit lines stay as-is (zero IO in unwired scenarios). Parsing is lazy-async,
   * does not block sending, fails silently (a missing audit line beats dragging down the send).
   */
  readonly fileChangeMeta?: FileChangeMetaResolver;
  /**
   * def structure gate injection (RT-3): shares the same gate instance and session baseline book with failed-target
   * retry; both paths judge verbatim identically. Without injection this assembly builds its own (baseline book private, retry side cannot get it).
   */
  readonly defGate?: DefStructuralGate;
  /**
   * §11.2 bypass channel injection: holding it lets the assembly side register consumers (routed by extension/
   * path prefix; default no consumers = record only) and subscribe to `onPublish` events. Without injection this
   * assembly builds its own private route with no consumers.
   */
  readonly fileChangeRouter?: FileChangeRouter;
  /**
   * HR-PR-05 disk-side wiring (HR-WATCH-003/005/015): the disk watch face is built only when a watcher factory is
   * injected—watchers built per declared root (HR-WATCH-004, each root derives a 'recursive all
   * .py under root' pattern, the filter layer then blocks excluded dirs/backup names), change/create normalized then entering the
   * same pipeline as 'disk-change' (overlap with save is merged in the pure core as disk-save-overlap,
   * not double-sent), armed right after build (HR-WATCH-015 baseline window, startup never treats existing files as changes),
   * rebuild/dispose bound to this assembly's lifecycle (§11.4 config/root change re-runs apply = rebuild,
   * release clears everything). Scope same rule as the hot-reload domain (explicit globs = relative-path hit; derived = assetsRoot
   * prefix), never wider than the existing watcher face. No injection = not built (existing assembly and test behavior unchanged).
   */
  readonly diskWatch?: {
    readonly createWatcher: DiskWatcherFactory;
    readonly onDiagnostic?: (diagnostic: DiskWatchDiagnostic) => void;
  };
  /**
   * RUST-329 increment (HR-WATCH-005 target lifecycle): subscription port for deployment target (active profile)
   * switch events. Target switches dispatch no config/folder events; injection adds the third trigger path
   * —rebuild evaluated by the §11.4 signature criteria (the signature includes assetsRoot, and assetsRoot resolves with the active
   * profile: the selected root wins in resolveAssetsRootForWorkspace), target root change =
   * signature change = tear down old and build new; target root unchanged (two profiles, same root) = signature unchanged, no rebuild. The returned
   * subscription is released by this assembly's composite dispose (caller does not attach it separately, avoiding double release). No injection = no
   * subscription (existing assembly behavior unchanged).
   */
  readonly onTargetChanged?: (handler: () => void) => { dispose(): void };
  /**
   * RUST-398 (HR-HASH-011): .def collection port for the types.xml change impact report. Injected =
   * when an in-batch types.xml change occurs, run reverse-dependency impact
   * analysis (analyzeTypesImpact) on the 'before/after change content'; the report merges into the restart-required reasons—affected .def files
   * need restart by the same criteria as RUST-397 and are not auto-sent as ordinary Python reloads; types.xml itself is config,
   * never auto-applied. The collector returns all .def files in the workspace (name + source text); no injection = skip the
   * analysis truthfully (the report names 'no .def collected, impact unknown').
   */
  readonly collectDefsForTypesImpact?: () => Promise<ReadonlyArray<{ name: string; text: string }>>;
  /**
   * RUST-403 fingerprint increment stats: the reverse-dependency closure hit count of a types.xml change
   * is booked into affectedDependencyNodes (dependency graph node face; no injection = no bookkeeping).
   */
  readonly fingerprintStats?: FingerprintStats;
}

/**
 * Two-dimensional bookkeeping injection face (IDE-REV-021): resolveTargetId resolves an action name into a service instance
 * identity (unresolvable = null, that send truthfully records no target state, no instance fabricated); resolveRootId
 * resolves a file into its owning scan root (unresolvable = null, that file is not booked). Both resolvers injected
 * before the ledger can possibly land records; record semantics (same-file cross-target isolation/re-send overwrite) belong to the ledger module.
 */
export interface HotReloadTargetStateWiring {
  readonly store: HotReloadTargetStateStore;
  resolveTargetId(actionName: string): string | null | Promise<string | null>;
  resolveRootId(file: string): string | null;
  /** IDE-REV-023 sent-content read port: digest comparison baseline for applied receipts; default no verification */
  readFileContent?(file: string): Promise<string | null>;
}

/**
 * IDE-REV-022 real HTTP response face: HTTP status + response body. The observer fires only when the response
 * truly arrives (transport already succeeded), so classification follows status; script/command actions have no
 * such face, onHttpResponse does not fire, falling back to the original bookkeeping.
 */
export interface HotReloadHttpResponse {
  readonly status: number;
  readonly body?: string;
}

/** Send options passed to runAction: onHttpResponse fires when the real HTTP response arrives */
export interface HotReloadSendOptions {
  readonly onHttpResponse?: (response: HotReloadHttpResponse) => void;
}

/**
 * Assemble automatic hot reload. context.subscriptions gets exactly one composite disposable:
 * the config-change listener, watcher teardown/build, the preview release command and the status bar item are released together with it. When default-off no
 * watcher is built (activation and existing assembly assertions unaffected); turning the config on builds one watcher per globs.
 * Status bar throttling uses real setTimeout (isolated from the injected test timers, not polluting the
 * debounce pending count); clicking the status bar item opens the 'KBEngine hot reload' log channel.
 */
export function setupHotReload(
  context: vscode.ExtensionContext,
  runAction: (actionName: string, sendOptions?: HotReloadSendOptions) => void | Promise<unknown>,
  options: SetupHotReloadOptions = {}
): void {
  const timers = options.timers ?? realHotReloadTimerDeps;
  const now = options.now ?? Date.now;
  const status =
    options.status ??
    new HotReloadStatusController({
      createStatusBarItem: (alignment, priority) =>
        vscode.window.createStatusBarItem(alignment, priority),
      createOutputChannel: name => vscode.window.createOutputChannel(name),
      registerCommand: (command, handler) =>
        vscode.commands.registerCommand(command, handler),
      timers: realHotReloadTimerDeps
    });
  // RUST-341: the user-reviewable presentation face for the eight diagnostic event types—the 'KBEngine hot reload diagnostics' channel
  // books everything in full (presentation is full, no aggregation, no filtering; held-back events are visible too),
  // the kbengine.hotReload.showDiagnostics command opens the channel. The panel is created once with setupHotReload;
  // pipeline rebuilds on config change still write the same panel (closure reference, not swapped by apply).
  const diagnosticsPanel = new HotReloadDiagnosticsPanel({
    channel: vscode.window.createOutputChannel(HOT_RELOAD_DIAGNOSTICS_CHANNEL_NAME),
    formatTime: formatHotReloadTime
  });
  // RUST-386 (HR-UI-013) notify mode: config is read at the moment a popup would happen (same way as noticeState,
  // not closed over into apply). silent = fully silent (no popups for success/failure/summary; information still
  // lands in audit/status bar/history, nothing lost); errors (default) = failure popup + silent success; summary =
  // one batch result summary per completed batch (success pops too, with failure detail). Storm guard = at the send
  // completion point each side reports once, never per-file flooding; the same completion never pops twice (the actionName failure face only goes
  // through reportActionError; all other paths only go through notifyBatchResult).
  const notifyMode = (): HotReloadNotifyMode =>
    readHotReloadSettings(hotReloadSectionReader()).notify;
  const notifyBatchResult = (text: string, failed: boolean): void => {
    const mode = notifyMode();
    if (mode === 'silent' || (mode === 'errors' && !failed)) {
      return;
    }
    try {
      void Promise.resolve(
        failed
          ? vscode.window.showErrorMessage(text)
          : vscode.window.showInformationMessage(text)
      ).catch(() => undefined);
    } catch {
      // During VS Code shutdown the notification API may be unavailable; do not create new unhandled exceptions.
    }
  };
  const reportActionError = (error: unknown): void => {
    if (options.onActionError) {
      try {
        options.onActionError(error);
      } catch {
        // The exception reporter also sits inside the watcher event boundary; it must not create new unhandled exceptions.
      }
      return;
    }
    if (notifyMode() === 'silent') {
      // HR-UI-013: silent = fully silent; failure facts still land in audit/status bar/history, nothing lost.
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    try {
      void Promise.resolve(vscode.window.showErrorMessage(`自动热重载动作失败: ${message}`))
        .catch(() => undefined);
    } catch {
      // During VS Code shutdown the notification API may be unavailable; watcher callbacks stay safe all the same.
    }
  };
  // HR-PR-08 assembly: send provider host (registration timing = assembly time; fork-side injected implementations
  // first, the built-in HTTP hotfix implementation last = answer order favors fork-specific providers; mismatched duplicate id/apiVersion
  // is truthfully rejected and logged, never silently absorbed; dispose clears the roster with the composite release)
  const providerHost: HotReloadProviderHost = createHotReloadProviderHost({
    providers: [
      ...(options.hotReloadProviders ?? []),
      ...(options.defaultHotfix
        ? [
            createHttpHotfixSendProvider({
              transport: options.defaultHotfix.transport,
              scriptRoot: options.defaultHotfix.resolveScriptRoot?.(),
              // HR-MOD-006: ordered multi-roots (smaller index = higher priority; the single-root convenience form joins last) share
              // one verdict with the resolution core; the denied state falls back to package boundary scanning
              scriptRoots: options.defaultHotfix.resolveScriptRoots?.(),
              rootPriority: options.defaultHotfix.resolveScriptRoots?.(),
              isPackageDir: options.defaultHotfix.isPackageDir,
              allowRootLevelStem: options.defaultHotfix.resolveAllowRootLevelStem?.()
            })
          ]
        : [])
    ],
    onRejection: rejection => {
      status.log(`热更 provider 注册被拒: ${rejection.providerId} (${rejection.reason})`);
    },
    onProviderError: providerError => {
      // RUST-426 crash isolation: extension crashes land truthfully in the audit (never silently swallowed); core/main thread is not interrupted
      const message =
        providerError.error instanceof Error ? providerError.error.message : String(providerError.error);
      status.log(`热更 provider 崩溃已隔离: ${providerError.providerId} (${message})`);
    }
  });
  // HR-PR-04 wiring: the send orchestration entry changes from 'global debounce fire' to 'save pipeline wave exit'
  // —the finalized file list comes in as a parameter; state/audit/gate/channel face orchestration preserved verbatim.
  let latestBatch = 0;
  const runFire = (triggers: string[]): void => {
    const settings = readHotReloadSettings(hotReloadSectionReader());
    // HR-HTTP-005 (RUST-347): automatic hot-reload sends are forbidden outright when the workspace is untrusted—hot reload
    // pushes scripts into engine memory (an engine-writing action); code in an untrusted workspace must not execute, so
    // every automatic send (channel delivery/default hot reload) must first pass the trust gate. Trust state read at fire
    // time (the user may have clicked 'trust workspace' within this window); false = block and write a user-
    // reviewable block log, status bar untouched (no 'sending' illusion); default not injected =
    // treated as trusted (zero-config no regression).
    if (options.isWorkspaceTrusted?.() === false) {
      status.log(
        `工作区未信任,自动热更发送已阻止(${triggers.length} 个文件: ${triggers.join(', ')})`
      );
      return;
    }
    const batch = ++latestBatch;
    status.setSending(triggers, settings.debounceMs);
    // HR-WATCH-011 response face: the version snapshot at send time—if the file has since finalized a
    // newer version (isStaleResponse true) the old response is annotated truthfully, never used as the new version's success basis.
    // 'The latest version is always requested' is guaranteed by the chain itself: re-finalizing necessarily re-enters the merge window and fires again
    // (tests/hotReloadRevisionGate pins it); here we only add 'an old response never impersonates a new version's success'.
    // Per-send-generation instance snapshot: response-face comparison anchors to the pipeline instance that initiated the send (after apply
    // rebuild the new instance's version book resets; an old response answers only for the old generation's version, not confused with the new generation)
    const pipelineAtFire = pipeline;
    const sentRevisions = new Map<string, number>(
      pipelineAtFire ? triggers.map(file => [file, pipelineAtFire.revisionOf(file)]) : []
    );
    const STALE_RESPONSE_NOTE = '响应过期(发送后该文件又有新版本定稿,本响应不作为新版本的成功依据)';
    const staleSinceFire = (file: string): boolean => {
      const sent = sentRevisions.get(file);
      return (
        sent !== undefined &&
        pipelineAtFire !== undefined &&
        isStaleResponse(sent, pipelineAtFire.revisionOf(file))
      );
    };
    const updateStatus = (update: () => void): void => {
      if (batch === latestBatch && pipeline === pipelineAtFire) {
        update();
      }
    };
    const annotateStaleResponses = (files: readonly string[]): void => {
      const stale = files.filter(staleSinceFire);
      if (stale.length === 0) {
        return;
      }
      status.log(
        `响应过期: ${stale.length} 个文件发送后又有新版本定稿,本响应不作为新版本的成功依据(${stale.join(', ')})`
      );
    };
    // HR-WATCH-008: a failed delivery withdraws the dedup fingerprint—the same content change still sends, not permanently skipped
    // because of one failure. The fingerprint is recorded at the moment the batch is handed to the send face (core face); withdrawal happens only in the
    // send generation that truthfully failed (successful generations do not withdraw; dedup stays valid)
    const forgetSentFailed = (file: string): void => {
      const revision = sentRevisions.get(file);
      if (revision !== undefined) {
        pipelineAtFire?.forgetSent(file, revision);
      }
    };
    // Default hot-reload request (user directive 2026-11-06): with no action name configured, a save immediately POSTs
    // http://127.0.0.1:8090/hotfix?module_name=<moduleName>, body also carrying
    // module_name=<moduleName> (carried twice); success/failure follows transport
    // facts—engine not up (ECONNREFUSED) truthfully failed; 2xx only reaches 'sent (unconfirmed)'.
    const runDefaultHotfix = (): void => {
      const injected = options.defaultHotfix ?? {};
      // IDE-UX-009: capture the endpoint the request actually went to; the
      // sent-unverified face then names the target instance so the user can
      // match this hotfix batch against the instance that got it.
      let targetEndpoint: string | undefined;
      void sendDefaultHotfix([...triggers], {
        transport: injected.transport,
        isPackageDir: injected.isPackageDir,
        scriptRoot: injected.resolveScriptRoot?.() ?? '',
        allowRootLevelStem: injected.resolveAllowRootLevelStem?.() ?? false,
        onRequest: request => {
          targetEndpoint = request.url;
          status.log(`默认热更: ${request.method} ${request.url} · body=${request.body}`);
        }
      }).then(
        result => {
          annotateStaleResponses(triggers);
          if (result.ok) {
            updateStatus(() => status.setSentUnverified(targetEndpoint));
            notifyBatchResult(`已发送${result.detail.length > 0 ? `——${result.detail}` : ''}`, false);
            return;
          }
          triggers.forEach(forgetSentFailed);
          updateStatus(() => status.setFailed(result.detail.length > 0 ? result.detail : '默认热更请求失败'));
          notifyBatchResult(`失败${result.detail.length > 0 ? `——${result.detail}` : ''}`, true);
        },
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          triggers.forEach(forgetSentFailed);
          updateStatus(() => status.setFailed(message));
          notifyBatchResult(`失败——${message}`, true);
        }
      );
    };
    // IDE-HOT-102: the 'who' of the audit's five elements (who/when/file/channel/result) and the log line—
    // trigger source defaults to watcher-auto (automatic watching); the channel face, the actionName fallback face and the def gate
    // hold face share one line format ('when' is carried by the OUTPUT channel line-prefix time).
    const channelAuditSource = options.auditSource ?? 'watcher-auto';
    const auditLine = (channelLabel: string, files: readonly string[], resultText: string): void => {
      status.log(`审计: 触发源=${channelAuditSource} | 文件=${files.length} 个 | 通道=${channelLabel} | 结果=${resultText}`);
      // File-change meta-info (plan B): after the audit line, one meta-info line per file (module/process/
      // sha256/version), same format as the python index log. Lazy-async parsing, does not block sending;
      // resolver not injected (tests/unwired) = zero IO; a parse failure just loses one audit line, never throws.
      const metaResolver = options.fileChangeMeta;
      if (!metaResolver) {
        return;
      }
      for (const file of files) {
        void metaResolver
          .metaFor({ fsPath: file, identity: normalizeFileIdentity(file), kind: 'change' })
          .then(meta => status.log(`文件元信息: ${formatFileChangeMeta(meta)}`), () => undefined);
      }
    };
    // HR-PR-08 provider slot send face (only in the chain when the key is on): first responder wins; results map truthfully
    // onto the existing state/audit/fingerprint-withdrawal faces; no responder (null = registry empty/all declined) falls back
    // to the existing default hot-reload face, no impersonation, no idle spinning.
    const runViaProvider = (lifecycle: HotReloadResolvedLifecycle): void => {
      // .then factory invocation: an implementation throwing synchronously still lands in the rejection branch (no bare throw at the event boundary).
      // Dual-name send face (HR-DOD-001/RUST-440): per file through the lifecycle slot
      // prepareRequest resolves requestModule (the actual sent name, book §19.1), through send's
      // moduleIdentities onto the wire — only the short name goes out; the UI display name (fullModule) never goes on the wire.
      // Unresolvable (no root/ambiguous/non-py/__init__): the file's moduleIdentities is set to an empty string = treated as
      // not given (HR-HTTP-002), falls back to the existing derivation; the file is not dropped due to the closure; when all are unresolvable the request shape is
      // verbatim identical to pre-increment (no moduleIdentities, zero config zero drift).
      void Promise.resolve()
        .then(() => {
          const scriptRoot = options.defaultHotfix?.resolveScriptRoot?.() ?? '';
          const scriptRoots = options.defaultHotfix?.resolveScriptRoots?.() ?? [];
          // HR-MOD-006: multiple roots = scriptRoots first + single-root convenience form last, same resolution core preserves order
          // dedup; order is priority (lower index = higher priority), rootPriority attached only when >1 — single-root path
          // verbatim unchanged (only passes a one-element scriptRoots).
          const ordered = [...scriptRoots, ...(scriptRoot.length > 0 ? [scriptRoot] : [])]
            .map(canonicalizeScriptFilePath)
            .filter(root => root.length > 0)
            .filter((root, index, self) => self.indexOf(root) === index);
          const allowRootLevelStem = options.defaultHotfix?.resolveAllowRootLevelStem?.() ?? false;
          const moduleIdentities: string[] = [];
          let anyDual = false;
          for (const file of triggers) {
            const resolution = lifecycle.slots.resolveModule({
              fileUri: file,
              ...(ordered.length > 0 ? { scriptRoots: ordered } : {}),
              ...(ordered.length > 1 ? { rootPriority: ordered } : {}),
              ...(options.defaultHotfix?.resolveAllowRootLevelStem !== undefined ? { allowRootLevelStem } : {})
            });
            if ('ok' in resolution && resolution.ok) {
              const request = lifecycle.slots.prepareRequest({ targetId: '', identity: resolution.identity });
              moduleIdentities.push(request.moduleIdentities?.[0] ?? resolution.identity.requestModule);
              anyDual = true;
            } else {
              moduleIdentities.push('');
            }
          }
          return lifecycle.provider.send({
            targetId: '',
            files: triggers,
            ...(anyDual ? { moduleIdentities } : {})
          });
        })
        .then(
          result => {
            annotateStaleResponses(triggers);
            if (result.ok) {
              updateStatus(() => status.setSentUnverified());
              auditLine(
                `provider:${lifecycle.provider.providerId}`,
                triggers,
                `已发送${result.detail ? `——${result.detail}` : ''}`
              );
              notifyBatchResult(`已发送${result.detail ? `——${result.detail}` : ''}`, false);
              return;
            }
            triggers.forEach(forgetSentFailed);
            updateStatus(() =>
              status.setFailed(
                result.detail && result.detail.length > 0
                  ? result.detail
                  : `provider ${lifecycle.provider.providerId} 发送失败`
              )
            );
            auditLine(
              `provider:${lifecycle.provider.providerId}`,
              triggers,
              `失败${result.detail ? `——${result.detail}` : ''}`
            );
            notifyBatchResult(`失败${result.detail ? `——${result.detail}` : ''}`, true);
            },
          (error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            triggers.forEach(forgetSentFailed);
            updateStatus(() => status.setFailed(message));
            auditLine(`provider:${lifecycle.provider.providerId}`, triggers, `失败——${message}`);
            notifyBatchResult(`失败——${message}`, true);
          }
        );
    };
    const proceed = (): void => {
      const fail = (error: unknown): void => {
        updateStatus(() => {
          status.setFailed(error instanceof Error ? error.message : String(error));
          reportActionError(error);
        });
      };
      // IDE-REV-021: this send records a two-dimensional ledger per file — targetId/rootId unresolvable
      // dimension recorded honestly when absent; the result still has only two states sent-unverified/failed (no receipt pipeline,
      // transport/execution success != apply success, never record a success state).
      // IDE-HOT-102: actionName fallback channel ledger records carry the trigger source and channel
      // (actionName:<name>), sharing the audit five-element semantics with the channel send face.
      const fallbackChannel = `actionName:${settings.actionName}`;
      const recordOutcomes = (targetId: string | null, outcome: HotReloadDeliveryOutcome, detail?: string): void => {
        // HR-WATCH-008: script/command actions share one batch outcome; on failure the whole batch's fingerprint is withdrawn (same content still sent)
        if (outcome === 'failed') {
          triggers.forEach(forgetSentFailed);
        }
        // RUST-386 (HR-UI-013): success result summary (notification face is independent of the ledger, no
        // targetState/no-target reported honestly too). The failure face is not raised here — actionName failure
        // only goes through reportActionError; the other send paths only go through notifyBatchResult,
        // one completion never double-notifies.
        if (outcome !== 'failed') {
          notifyBatchResult('已发送(未校验业务回执)', false);
        }
        const wiring = options.targetState;
        if (!wiring || targetId === null) {
          return;
        }
        for (const file of triggers) {
          if (pipeline !== pipelineAtFire || staleSinceFire(file)) {
            continue;
          }
          const rootId = wiring.resolveRootId(file);
          if (rootId === null) {
            continue;
          }
          wiring.store.record(
            { rootId, targetId },
            file,
            outcome,
            detail !== undefined
              ? { detail, source: channelAuditSource, channel: fallbackChannel }
              : { source: channelAuditSource, channel: fallbackChannel }
          );
        }
        auditLine(fallbackChannel, triggers, outcome === 'failed' ? '失败' : '已发送(未校验业务回执)');
      };
      // IDE-REV-023: applied verification wiring. The annotation port only gives still-unconfirmed (sent-unverified)
      // records the blocking/timeout reason — never touches accepted/applied/failed, recordedAt verbatim
      // preserved (annotations are not new sends); same-cause dedup prevents repeated annotation.
      const noteStillUnverified = (
        wiring: HotReloadTargetStateWiring,
        key: { rootId: string; targetId: string },
        file: string,
        reason: string,
        attempt: number
      ): void => {
        const current = wiring.store.get(key, file);
        if (!current || current.outcome !== 'sent-unverified' || (current.detail ?? '').includes(reason)) {
          return;
        }
        wiring.store.record(key, file, 'sent-unverified', {
          detail: [current.detail, reason].filter(Boolean).join(' | '),
          now: current.recordedAt,
          attempt
        });
      };
      // Verification window settlement on expiry: still-unconfirmed only annotates timeout (not impersonating failure nor applied);
      // IDE-AUD-005: settlement is bound to its send generation; if the record has been superseded (a newer send in flight) it does not touch
      const scheduleAppliedSettle = (
        wiring: HotReloadTargetStateWiring,
        key: { rootId: string; targetId: string },
        file: string,
        sentAt: number,
        attempt: number
      ): void => {
        const handle = timers.set(() => {
          settleHandles.delete(handle);
          const current = wiring.store.get(key, file);
          if (!current || current.attempt !== attempt) {
            return;
          }
          const verdict = settleAppliedStatus(current, {
            deadlineMs: sentAt + HOT_RELOAD_APPLIED_SETTLE_MS,
            now
          });
          if (verdict === 'unconfirmed-timeout') {
            noteStillUnverified(
              wiring,
              key,
              file,
              `applied 核验超时(${Math.round(HOT_RELOAD_APPLIED_SETTLE_MS / 1000)}s 窗口):保持未确认`,
              attempt
            );
          }
        }, HOT_RELOAD_APPLIED_SETTLE_MS);
        settleHandles.add(handle);
      };
      // IDE-HOT-102: deployment channel send — when a hotReload channel is configured the whole batch goes through the channel receipt flow
      // (transport.send per-item receipts feed the ledger directly), does not fall back to the actionName channel; no wiring
      // can resolve root: files are still sent (single-group '' key) but not recorded in the ledger. The send core (send generation
      // build/freeze baseline await/all-branch digest accounting/applied double-evidence verification/generation-bound settlement)
      // extracted to hotReloadChannelSend, sharing one implementation with failed-target retry (round-2 cross fix:
      // deployment-channel failed retry rejoins the same channel, no longer replicating the receipt flow separately).
      const sendViaChannel = (transport: ReloadTransport, channelTargetId: string): void => {
        const wiring = options.targetState;
        void sendFilesViaReloadChannel({
          transport,
          targetId: channelTargetId,
          files: triggers,
          resolveRootId: file => wiring?.resolveRootId(file) ?? null,
          store: wiring?.store,
          readFileContent: wiring?.readFileContent,
          timers,
          settleHandles,
          now,
          source: channelAuditSource
        }).then(({ sentCount, failedCount }) => {
          annotateStaleResponses(triggers);
          // HR-WATCH-008: per-file precise withdrawal — only files whose latest receipt is failed get their fingerprint withdrawn,
          // delivered files' dedup unaffected; RUST-419: also collect the first failed detail
          // (usable errors after classification) for the partial-failure summary presentation
          let firstFailedDetail = '';
          if (failedCount > 0 && wiring) {
            for (const file of triggers) {
              const rootId = wiring.resolveRootId(file);
              const record = rootId == null ? undefined : wiring.store.get({ rootId, targetId: channelTargetId }, file);
              if (record?.outcome === 'failed') {
                forgetSentFailed(file);
                if (firstFailedDetail === '' && record.detail) {
                  firstFailedDetail = record.detail.length > 160 ? `${record.detail.slice(0, 160)}…` : record.detail;
                }
              }
            }
          }
          const allApplied = triggers.length > 0 && triggers.every(file => {
            const rootId = wiring?.resolveRootId(file);
            return rootId != null &&
              wiring?.store.get({ rootId, targetId: channelTargetId }, file)?.outcome === 'applied';
          });
          const result =
            failedCount > 0 && sentCount === 0
              ? `失败(${failedCount})${firstFailedDetail ? `:${firstFailedDetail}` : ''}`
              : failedCount > 0
                ? `部分失败(${failedCount} 失败/${sentCount} 已发)${firstFailedDetail ? `:${firstFailedDetail}` : ''}`
                : allApplied ? `已应用(${sentCount})——引擎回执指纹已核验`
                  : `已发送(${sentCount})——未确认引擎应用`;
          // F4: channel audit rows carry a target identifier (state/audit faces distinguish targets; the channel name is still
          // transport.kind, channel = prefix assertion unaffected)
          auditLine(`${transport.kind} 目标=${channelTargetId}`, triggers, result);
          // RUST-386: channel success summary (the failure face below was already reported by reportActionError,
          // no double notification)
          if (failedCount === 0) {
            notifyBatchResult(result, false);
          }
          if (failedCount > 0 && sentCount === 0) {
            updateStatus(() => status.setFailed(`通道 ${transport.kind} 全部失败(${failedCount})${firstFailedDetail ? `:${firstFailedDetail}` : ''}`));
          } else if (allApplied) {
            updateStatus(() => status.setApplied(`目标=${channelTargetId}，${sentCount} 个文件，回执指纹一致`));
          } else if (failedCount > 0) {
            updateStatus(() => status.setFailed(`通道 ${transport.kind} 部分失败(${failedCount}/${triggers.length})${firstFailedDetail ? `:${firstFailedDetail}` : ''}`));
          } else {
            updateStatus(() => status.setSentUnverified());
          }
          // Intra-group errors were already recorded failed in the catch; here reported once per the summary (partial
          // failures also reported; same semantics as the actionName fallback face's fail(): a failure is reported).
          if (failedCount > 0) {
            updateStatus(() => reportActionError(new Error(`通道 ${transport.kind} 发送失败:${failedCount} 个文件未送达`)));
          }
        }, (error: unknown) => {
          // HR-WATCH-008: whole-batch exception cannot distinguish per-file results — no receipt (delivery unconfirmed)
          // or receipt-failed files all have fingerprints withdrawn, allowing resend of same content; the receipt query itself
          // when it throws, degrades to whole-batch withdrawal; never swallows the failure-report face due to withdrawal
          try {
            for (const file of triggers) {
              const rootId = wiring?.resolveRootId(file);
              const record = rootId == null ? undefined : wiring?.store.get({ rootId, targetId: channelTargetId }, file);
              if (record === undefined || record.outcome === 'failed') {
                forgetSentFailed(file);
              }
            }
          } catch {
            for (const file of triggers) {
              forgetSentFailed(file);
            }
          }
          updateStatus(() => {
            status.setFailed(error instanceof Error ? error.message : String(error));
            reportActionError(error);
          });
        });
      };
      const start = (targetId: string | null): void => {
        // RT-10: the applied verification window is uniformly anchored at "the send initiation point" — with the retry path
        // (resendHotReloadTarget's sentAt) same semantics; a late response does not shift the window later.
        const sentAt = now();
        const wiring = options.targetState;
        const attemptsAtSend = new Map<string, number | undefined>();
        if (wiring && targetId !== null) {
          for (const file of triggers) {
            const rootId = wiring.resolveRootId(file);
            if (rootId !== null) {
              attemptsAtSend.set(file, wiring.store.get({ rootId, targetId }, file)?.attempt);
            }
          }
        }
        // IDE-REV-022: the real HTTP response arriving is the receipt face — recordHttpDelivery per transport
        // facts recorded (2xx = delivery unconfirmed / non-2xx = failed); only 2xx with a response body attempts accepted
        // upgrade (applyAcceptedReceipt only accepts protocol field-by-field conformance; unknown responses stay unconfirmed);
        // script/command actions have no response face, falling back to recordOutcomes' sent-unverified/failed.
        // IDE-AUD-006: freeze the content verification baseline before sending — before runAction, read the sent content once and compute
        // sha256 (each start has its own baseline; later sends do not cross), after the response verify with it and carry into
        // the ledger sentDigest; never after the response re-read the file's current content to impersonate the sent version (post-response file
        // changes do not affect the verdict). Read failure = no baseline (honestly undefined, the verification face annotates blocking).
        const baselineReader = options.targetState?.readFileContent;
        const baselineReads = new Map<string, Promise<string | undefined>>();
        if (baselineReader) {
          for (const file of triggers) {
            baselineReads.set(
              file,
              Promise.resolve(baselineReader(file))
                .then(content =>
                  content === null
                    ? undefined
                    : createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex')
                )
                .catch(() => undefined)
            );
          }
        }
        let responseSeen = false;
        const handleResponse = (response: HotReloadHttpResponse): void => {
          responseSeen = true;
          if (!wiring || targetId === null || pipeline !== pipelineAtFire) {
            return;
          }
          for (const file of triggers) {
            const rootId = wiring.resolveRootId(file);
            if (rootId === null) {
              continue;
            }
            const key = { rootId, targetId };
            if (staleSinceFire(file) && wiring.store.get(key, file)?.attempt !== attemptsAtSend.get(file)) {
              continue;
            }
            // IDE-REV-027: response body feeds the engine digest evidence register (protocol and attribution judged within the register)
            options.noteEngineDigest?.(key, file, response.body);
            // the observer triggers only when the response arrives → transport succeeded, classification goes by status
            const record = recordHttpDelivery(wiring.store, key, file, { ok: true, status: response.status }, {});
            // HR-WATCH-008: non-2xx = delivery failure, withdraw the dedup fingerprint (same-content changes still sent,
            // not permanently skipped after one failure)
            if (record.outcome === 'failed') {
              forgetSentFailed(file);
            }
            // IDE-AUD-005: this send's generation — receipts/annotations/verification settlement all bind to it; the old generation
            // async results never modify the new-generation record (a late first verification does not flip the second failure)
            const attempt = record.attempt;
            if (record.outcome === 'sent-unverified' && typeof response.body === 'string' && response.body.length > 0) {
              applyAcceptedReceipt(wiring.store, key, file, response.body, { attempt });
              // IDE-REV-023: applied double-evidence verification (trusted digest + verified receipt) — anchored at send
              // -time frozen baseline comparison (IDE-AUD-006); only on match upgrade to applied; no read
              // channel/baseline unreadable/receipt non-conforming/digest mismatch: never upgrade, blocking reason honestly
              // annotated into the still-unconfirmed record
              if (!baselineReader) {
                noteStillUnverified(wiring, key, file, 'applied 核验阻塞:无内容读取通道,digest 无基准', attempt);
              } else {
                // when the receipt's file is not in this send batch (exception/spoofed receiver response) baselineReads
                // lacks that key — the old implementation did .then on undefined, throwing a TypeError that interrupted the receipt callback
                // the batch processing; falling back to "no baseline stays unconfirmed" rather than crashing.
                const sentDigestPromise = baselineReads.get(file);
                if (sentDigestPromise === undefined) {
                  noteStillUnverified(
                    wiring,
                    key,
                    file,
                    'applied 核验阻塞:发送批无该文件基准,保持未确认',
                    attempt
                  );
                } else {
                  void sentDigestPromise.then(sentDigest => {
                    if (sentDigest === undefined) {
                      noteStillUnverified(
                        wiring,
                        key,
                        file,
                        'applied 核验阻塞:发送时点内容基准不可读,digest 无基准',
                        attempt
                      );
                      return;
                    }
                    // IDE-AUD-006: the send-time frozen baseline is carried into the ledger (auditable); under the generation guard
                    // writes only to the current generation (reject on generation change; old-generation baseline does not pollute the new-generation record), and does not rewrite
                    // already-upgraded outcomes (accepted/applied preserved verbatim)
                    const currentAtWrite = wiring.store.get(key, file);
                    if (currentAtWrite) {
                      wiring.store.record(key, file, currentAtWrite.outcome, { sentDigest, attempt });
                    }
                    const verdict = verifyAppliedReceipt(wiring.store, key, file, response.body as string, {
                      sentDigest,
                      attempt
                    });
                    if (verdict.kind === 'not-applied') {
                      noteStillUnverified(wiring, key, file, `applied 核验阻塞:${verdict.reason}`, attempt);
                    }
                  });
                }
              }
              scheduleAppliedSettle(wiring, key, file, sentAt, attempt);
            }
            // HR-WATCH-011: the response is expired relative to this generation's send (the file finalized a new version) → the ledger
            // records annotate honestly, so readers will not misread the old response as success evidence for the new version; annotates only
            // sent-unverified (accepted/applied are facts about the sent content, anchored at the frozen
            // baseline, not impersonated), bound to this generation's attempt (the new-generation record does not carry the old response's annotation)
            if (staleSinceFire(file)) {
              noteStillUnverified(wiring, key, file, STALE_RESPONSE_NOTE, attempt);
            }
          }
          annotateStaleResponses(triggers);
        };
        const sendOptions: HotReloadSendOptions | undefined = options.targetState
          ? { onHttpResponse: handleResponse }
          : undefined;
        // Unattended channel: both sync exceptions and async rejections are closed at the event boundary, never becoming unhandled rejections.
        try {
          void Promise.resolve(runAction(settings.actionName, sendOptions)).then(
            // AUD-053: quick action channel treats false = not executed/failed (runByName not found
            // action/root directory missing) and resolve does not reject — the old implementation still
            // recorded sent-unverified; false must honestly be recorded failed. true/void and other
            // values with no business receipt to verify: only record unconfirmed, marking success forbidden (HR-STATE series tracked separately);
            // when there is a response face, handleResponse has already recorded per transport facts, no longer overwritten
            echoed => {
              if (echoed === false) {
                if (!responseSeen) {
                  recordOutcomes(targetId, 'failed', 'quick action 回执 false:未执行/失败');
                }
                fail(new Error('quick action 回执 false:未执行/失败'));
                return;
              }
              if (!responseSeen) {
                recordOutcomes(targetId, 'sent-unverified');
              }
              updateStatus(() => status.setSentUnverified());
            },
            error => {
              if (!responseSeen) {
                recordOutcomes(targetId, 'failed', error instanceof Error ? error.message : String(error));
              }
              fail(error);
            }
          );
        } catch (error) {
          if (!responseSeen) {
            recordOutcomes(targetId, 'failed', error instanceof Error ? error.message : String(error));
          }
          fail(error);
        }
      };
      const channelHandle = options.resolveChannelTransport?.(settings.actionName.length === 0);
      if (channelHandle) {
        void Promise.resolve().then(() => sendViaChannel(channelHandle.transport, channelHandle.targetId));
        return;
      }
      if (settings.actionName.length === 0) {
        // No action name configured: no longer spins idly (old behavior setSkippedNoAction): sends the default hot-reload request instead.
        // Reaching here means the def structure gate has passed this batch; structural def changes are still blocked and not sent.
        // HR-PR-08: when the key is on, first ask the send provider registry (responder wins); when no one responds
        // then fall to the default hot-reload face; key off = face not in the chain, behavior identical to before.
        if (settings.sendViaProviders) {
          // RUST-412: registry resolution (canSend is third-party sync code) and the default hot-reload fallback section
          // moved into a microtask, not occupying the fire callback sync segment — language services (hover/definition same
          // event loop) tail latency should not be eaten by dispatch decisions; key on = this segment deferred one tick, key-off branch
          // preserved verbatim (runDefaultHotfix below still in the sync segment).
          // Dual-name send face (HR-DOD-001/RUST-440): resolveLifecycle composes the lifecycle slot
          // (the implementation's own slot takes priority, missing slot falls back to the default composition core) — provider is just one channel, dual-name
          // resolution happens on the slot.
          void Promise.resolve().then(() => {
            const lifecycle = providerHost.registry.resolveLifecycle(buildEngineProfile({}));
            if (lifecycle) {
              runViaProvider(lifecycle);
              return;
            }
            runDefaultHotfix();
          });
          return;
        }
        runDefaultHotfix();
        return;
      }
      if (options.targetState) {
        // Target resolution itself fails/rejects: honestly send as no-target (no ledger), the action executes normally
        void Promise.resolve(options.targetState.resolveTargetId(settings.actionName)).then(start, () => start(null));
      } else {
        start(null);
      }
    };
    // IDE-REV-024: def structure gate — within-batch .def files first get structural fingerprint comparison: structural changes
    // (serialization/RPC parameter faces): the whole batch does not send a normal reload; state falls back to ready (not failure) and raises
    // a restart-needed flag; no baseline/unreadable content/no read channel cannot prove no structural change, so conservatively always do not
    // send; non-structural defs (comments/whitespace/order) and pure Python batches still send. Baseline rolls per batch.
    // RT-3: the verdict face is extracted to hotReloadDefGate; fail and failed-target retry share the same instance and
    // the same baseline register (injectable); retry reusing the verdict would let structural defs go out via the retry channel.
    const warnRestart = (text: string): void => {
      if (notifyMode() === 'silent') {
        // HR-UI-013: silent is fully silent; interception facts still land in the audit/status bar/history, not lost.
        return;
      }
      try {
        void Promise.resolve(vscode.window.showWarningMessage(text)).catch(() => undefined);
      } catch {
        // During VS Code shutdown the notification API may be unavailable; the gate decision is unaffected
      }
    };
    const gateDefChanges = (): void => {
      // Pure Python batches pass through synchronously (verbatim identical to pre-extraction behavior, no microtask latency);
      // config file batches (RUST-336) go through the same gate chain, only the verdict face swaps to config validation
      const hasDef = triggers.some(file => file.toLowerCase().endsWith('.def'));
      const configFiles = triggers.filter(isHotReloadConfigFile);
      if (!hasDef && configFiles.length === 0) {
        proceed();
        return;
      }
      const block = (reasons: readonly string[]): void => {
        updateStatus(() => status.setRestartRequired([...reasons], triggers));
        // IDE-HOT-100: the blocking notification state machine marks RESTART_REQUIRED presentation (same source as logs);
        // blocking itself is HOT-005's existing face; here there is just one extra presentation notification.
        options.onRestartRequired?.(settings.actionName, triggers, [...reasons]);
        const first = reasons[0] ?? 'def 结构待核';
        // IDE-HOT-102: def-gate-blocked reloads also enter the audit — the channel is recorded as "blocked: restart required",
        // result = block reason, sharing five-element semantics with channel send/actionName fallback (who/when/
        // file/channel/result); "when" is carried by the OUTPUT channel line's prefix timestamp.
        auditLine('拦截:需重启', triggers, `未发送——${first}${reasons.length > 1 ? ` 等 ${reasons.length} 项` : ''}`);
        warnRestart(`结构性 def 变更需要重启,本次不发普通 reload: ${first}${reasons.length > 1 ? ` 等 ${reasons.length} 项` : ''}`);
      };
      // RUST-336 config gate block: no normal reload is sent, but **not** called restart-needed — what is blocked is
      // the content itself being broken (it would not start before the fix either); the honest call is fix-then-send; the audit
      // channel records "blocked: config validation failure", sharing five-element semantics with the def gate. The state machine face
      // does not push (same semantics as the pipeline syntax gate blocked: no fire, no push).
      const blockConfig = (reasons: readonly string[]): void => {
        const first = reasons[0] ?? '配置校验失败';
        auditLine('拦截:配置校验失败', triggers, `未发送——${first}${reasons.length > 1 ? ` 等 ${reasons.length} 项` : ''}`);
        warnRestart(`配置文件校验失败,本次不发普通 reload(修复后再次保存即重发): ${first}${reasons.length > 1 ? ` 等 ${reasons.length} 项` : ''}`);
      };
      // RUST-336 config gate pass face: config changes that pass content validation also do not go through module hot-reload
      // (the engine reloads by python module; XML config has no sendable module_name), the effective
      // channel is inherently a restart — presented with the same restart-needed face as the def gate (state machine/audit/warning),
      // so a passed validation gives the restart decision a basis.
      const blockConfigRestart = (reasonText: string): void => {
        updateStatus(() => status.setRestartRequired([reasonText], triggers));
        options.onRestartRequired?.(settings.actionName, triggers, [reasonText]);
        auditLine('拦截:配置变更需重启', triggers, `未发送——${reasonText}`);
        warnRestart(`配置文件变更不走模块热更,需重启引擎生效: ${reasonText}`);
      };
      // RUST-398 (HR-HASH-011): types.xml change impact report — session baseline: this file
      // is filed on first sight in this session via the pipeline (impact face reported from the next change on); subsequent changes get
      // before/after reverse-dependency analysis. types.xml is config, never auto-
      // applied; affected .defs per RUST-397's same criterion need a restart, and the report merges into the restart reasons.
      const buildTypesImpact = async (): Promise<string | null> => {
        const typesXmlFiles = configFiles.filter(isTypesXmlBasename);
        if (typesXmlFiles.length === 0) {
          return null;
        }
        const readConfig = options.targetState?.readFileContent;
        if (!readConfig) {
          return 'types.xml 变更:无内容读取通道,影响报告未生成(如实跳过)';
        }
        const defs = (await options.collectDefsForTypesImpact?.()) ?? [];
        const lines: string[] = [];
        for (const file of typesXmlFiles) {
          const after = await readConfig(file);
          if (after === null || after === undefined) {
            lines.push(`${file}: 内容不可读,影响报告未生成(如实跳过)`);
            continue;
          }
          const before = typesXmlBaselines.get(file);
          typesXmlBaselines.set(file, after);
          if (before === undefined) {
            lines.push(`${file}: 本次会话首次见到,已建档为基线(变更面自下次起报告)`);
            continue;
          }
          const report = analyzeTypesImpact({ beforeTypesXml: before, afterTypesXml: after, defs });
          // RUST-403: dependency-graph closure hit accounting (affected .def count; impact analysis is the only
          // dependency-traversal face; the statistic is the actual number of nodes traversed)
          options.fingerprintStats?.recordDependencyTraversal(report.affectedDefCount);
          lines.push(
            defs.length === 0
              ? `${file}: ${formatTypesImpactReport(report)};未收集 .def,影响面未知`
              : `${file}: ${formatTypesImpactReport(report)}`
          );
        }
        return lines.join(';');
      };
      // RUST-399 (HR-HASH-012): entities.xml registration change impact report — session baseline:
      // this file is filed on first sight in this session via the pipeline (impact face reported from the next change on); subsequent changes get
      // before/after registration comparison. The registry is an engine load-time structural face: a registration change is the registry
      // version change; Python reload does not substitute (by default no Python hot-reload request substitutes for structural changes),
      // the report merges into the restart reasons. No need to collect .defs (affected entities are the change set itself).
      const buildEntitiesImpact = async (): Promise<string | null> => {
        const entitiesXmlFiles = configFiles.filter(isEntitiesXmlBasename);
        if (entitiesXmlFiles.length === 0) {
          return null;
        }
        const readConfig = options.targetState?.readFileContent;
        if (!readConfig) {
          return 'entities.xml 变更:无内容读取通道,影响报告未生成(如实跳过)';
        }
        const lines: string[] = [];
        for (const file of entitiesXmlFiles) {
          const after = await readConfig(file);
          if (after === null || after === undefined) {
            lines.push(`${file}: 内容不可读,影响报告未生成(如实跳过)`);
            continue;
          }
          const before = entitiesXmlBaselines.get(file);
          entitiesXmlBaselines.set(file, after);
          if (before === undefined) {
            lines.push(`${file}: 本次会话首次见到,已建档为基线(变更面自下次起报告)`);
            continue;
          }
          const report = analyzeEntitiesImpact({ beforeEntitiesXml: before, afterEntitiesXml: after });
          lines.push(`${file}: ${formatEntitiesImpactReport(report)}`);
        }
        return lines.join(';');
      };
      // In-batch config impact report (types.xml + entities.xml): merges into restart reasons/audit
      const buildConfigImpact = async (): Promise<string | null> => {
        const parts: string[] = [];
        const typesLine = await buildTypesImpact();
        if (typesLine) {
          parts.push(typesLine);
        }
        const entitiesLine = await buildEntitiesImpact();
        if (entitiesLine) {
          parts.push(entitiesLine);
        }
        return parts.length > 0 ? parts.join(';') : null;
      };
      // RUST-336: in-batch config file content validation (well-formedness + types.xml value ranges/consistency);
      // a fatal finding blocks and reports validation failure; zero findings go through the restart-needed face (config never uses the normal channel)
      const gateConfig = (then: () => void): void => {
        if (configFiles.length === 0) {
          then();
          return;
        }
        const readConfig = options.targetState?.readFileContent;
        if (!readConfig) {
          blockConfigRestart(`${configFiles[0]}: 无内容读取通道,内容未校验`);
          return;
        }
        void checkHotReloadConfigFiles(triggers, readConfig).then(verdict => {
          if (verdict.reasons.length > 0) {
            blockConfig(verdict.reasons);
            // The impact report is a fact face (impact reported honestly even when content is broken); it does not block the validation-failure face
            void buildConfigImpact().then(line => {
              if (line) {
                status.log(`配置影响报告: ${line}`);
              }
            });
            return;
          }
          // The impact report merges into restart reasons (affected .defs / entity registry share the same restart-needed criterion, not auto hot-reload)
          void buildConfigImpact().then(line => {
            blockConfigRestart(line ? `内容校验通过;${line}` : '内容校验通过');
          });
        });
      };
      if (!hasDef) {
        gateConfig(proceed);
        return;
      }
      void defGate.check(triggers).then(verdict => {
        if (verdict.reasons.length > 0) {
          block(verdict.reasons);
          return;
        }
        // F1: only batches that pass and are about to actually send roll the baseline forward (commit) — blocked batches
        // never roll, or the second send with the same content fingerprint would bypass the restart need. F1 four rounds:
        // commit claims the snapshot by its own batch token (blocked batches do not enter the claim queue; the same file-set's
        // concurrent batches each claim their own). A forward-roll failure does not block sending (the conservative face is in the verdict, not the roll; next time)
        // the verdict conservatively blocks per the old baseline).
        void Promise.resolve(defGate.commit?.(verdict.token)).catch(() => undefined);
        gateConfig(proceed);
      });
    };
    gateDefChanges();
  };

  // HR-PR-04 wiring (HR-WATCH pure core → live trigger chain), two-level form:
  // ① feed-level HotReloadSavePipeline — per-file tail-window debounce (same-file repeated sends merged),
  //   max-delay cap, dedup fingerprint/version register built in; stable window (HR-WATCH-007)/syntax gate
  //   (HR-WATCH-012)/wave flush (HR-WATCH-013)/preview threshold (HR-WATCH-016) follow the config
  //   key enabled (key off = honestly do nothing, do not guess; stand-ins via pipelineFaces only replace when the key is on).
  //   zero flush = finalization immediately merges into the merge pool (default timing unchanged).
  // ② merge-window HotReloadTrigger (existing global debounce, same feel as the old timing) — takes finalizations within the same window
  //   as one batch and hands it to the send orchestration. The def structure gate's "whole batch blocked" contract depends on shared visibility within the batch; per-file
  //   direct sends would let py in a mixed batch bypass the gate, so the merge window must catch the whole batch before fire; the wave window
  //   (>0) is grouped up front at the feed level, and the merge window still catches the whole batch (two-layer windows, latency honestly stacks).
  // Same-tick timing: offer schedules the pipeline debounce first, then the merge window; virtual/real timers both follow insertion order — finalize first then merge,
  // completing "finalize→merge→fire" within one tick (test tick).
  const pendingOut = new Set<string>();
  const trigger = new HotReloadTrigger(() => {
    const triggers = [...pendingOut];
    pendingOut.clear();
    if (triggers.length === 0) {
      return; // When all finalizations are blocked/deduped the merge window spins idly: honestly no fire, no push
    }
    options.onPipelineQueueChanged?.();
    runFire(triggers);
  }, timers);
  // HR-WATCH-007 companion (2026-12-26): watcher-driven prewarm — a save or
  // disk event is the earliest change signal; invalidate the shared-cache
  // entry (closing the same-mtime+same-size stat blind spot for observed
  // writes) and re-read in the background so the stability window's snapshot
  // reads hit the warm cache instead of the (potentially slow) first disk
  // read. Hint only: the stat gate + double-hash compare remain the truth —
  // a missed event degrades to the pre-existing slower path, never a stale one.
  const prewarmScheduler = new HotReloadPrewarmScheduler({
    read: async file => {
      getSharedFileTextCache().invalidate(file);
      await readScriptSnapshot(file);
    }
  });
  let pipeline: HotReloadSavePipeline | undefined;
  if (options.pipelineQueue) {
    // HR-UI-004 live queue face: latch the pipeline instance once (read `let pipeline`), and still operate the current
    // pipeline after apply rebuild; when no pipeline exists, honestly queue empty, do not guess.
    options.pipelineQueue.current = () => {
      const snapshot = pipeline?.queueSnapshot() ?? { pending: [], previewHeld: [], wave: [] };
      return { ...snapshot, wave: [...new Set([...snapshot.wave, ...pendingOut])] };
    };
  }
  // RUST-002 criterion ③: the hot-reload syntax gate is the highest-frequency Python script execution face (once per finalization),
  // originally spawned a new interpreter process per spawn. Switching to a resident execution service: one interpreter process runs
  // arbitrary many compile()s, rebuilt only after a fault/timeout. Failure semantics fork two ways (pure core
  // pythonExecSyntaxCompile): execution-service fault → reject → gate fails open and lets it through;
  // real syntax error → resolve ok:false → gate blocks.
  let execCompile: ReturnType<typeof createExecServiceCompile> | undefined;
  // HR-WATCH-012 real syntax gate: the interpreter parses once and is built with the face (venv deep scan does not enter the hot-reload path);
  // when the config face is rebuilt at apply, the gate is built with it and the execution service gets a new handle (interpreter path change refreshes naturally)
  const buildRealSyntaxGate = (): SyntaxCheck => {
    const previous = execCompile;
    // Capture a local handle: the outer execCompile gets reassigned by later rebuilds, and reading it in the closure
    // would not preserve this narrowed assignment there (TS does not infer "assigned by call time"); a local const is stable.
    const handle = createExecServiceCompile({
      resolveInterpreter: () => resolveProfileInterpreter().interpreterPath,
      createService: interpreter => createPythonExecService({ interpreter })
    });
    execCompile = handle;
    previous?.dispose();
    return createPythonSyntaxGate({
      resolveInterpreter: () => resolveProfileInterpreter().interpreterPath,
      // The gate contract is compile(interpreter, content) two args; the resident service already pins the interpreter at creation time by the same
      // parser, so the gate's interpreter parameter is explicitly ignored here.
      // **Never** call handle.compile directly with one arg (TS's missing-arg tolerance would let the interpreter
      // land in the content slot, compiling the interpreter path as source code, and all content is judged a syntax error).
      compile: (_interpreter, content) => handle.compile(content),
      onUnavailable: reason => {
        status.log(`热更语法闸不可用: ${reason}`);
      }
    });
  };
  const buildPipeline = (current: HotReloadSettings): HotReloadSavePipeline =>
    new HotReloadSavePipeline({
      debounceMs: current.debounceMs,
      stabilityWindowMs: current.stabilityWindowMs,
      batchFlushMs: current.batchFlushMs,
      batchPreviewThreshold: current.batchPreviewThreshold,
      // HR-WATCH-007/012 snapshot read: stable window >0 (two-tick compare) or syntax gate on (content face)
      // to inject — the gate with no content is a dead face, so honestly connect it; when window is 0, the core takes content in a single tick
      ...(current.stabilityWindowMs > 0 || current.syntaxGate
        ? { readSnapshot: options.pipelineFaces?.readSnapshot ?? readScriptSnapshot }
        : {}),
      // HR-WATCH-012 syntax gate: inject only when enabled (checker fault fails open, does not block hot-reload)
      ...(current.syntaxGate
        ? { checkSyntax: options.pipelineFaces?.syntaxCheck ?? buildRealSyntaxGate() }
        : {}),
      // HR-WATCH-016 retention visibility: preview retention must be logged, otherwise the release command has nowhere to be discovered;
      // RUST-341: all eight diagnostic shapes additionally land in the "KBEngine Hot Reload Diagnostics" channel (user can review
      // the timeline), the main log's existing visibility contract is not lost due to the new face
      onDiagnostic: diagnostic => {
        options.onPipelineQueueChanged?.();
        diagnosticsPanel.push(diagnostic);
        if (diagnostic.type === 'preview') {
          status.log(`热更批量预览滞留: ${diagnostic.detail}`);
        }
      },
      timers,
      now,
      onEmit: events => {
        for (const event of events) {
          pendingOut.add(event.uri);
        }
        // When offer has a merge window already scheduled it still runs as before (does not push fire timing later); only when an in-flight window has fired and
        // a late finalization arrives (stable window/cap-delay edge path) does it get rescheduled here, and late files
        // go with the next batch, not lost
        if (!trigger.pending()) {
          trigger.schedule(current.debounceMs);
        }
      }
    });

  // HR-WATCH-016 preview release command: latch the pipeline variable and still operate the current
  // instance after apply rebuild; when retention is empty, honestly report empty, do not fake a release. Retention is logged on the log face (see buildPipeline
  // 's onDiagnostic), the command is reachable from the command palette. The command is released together with the composite disposable
  // (subscriptions only hang one composite, see the function head note).
  const releasePreviewCommand = vscode.commands.registerCommand(
    'kbengine.hotReload.releasePreview',
    () => {
      const held = pipeline?.previewHeldFiles() ?? [];
      if (held.length === 0) {
        void vscode.window.showInformationMessage('没有滞留的热更预览批次');
        return;
      }
      pipeline?.releasePreview();
      void vscode.window.showInformationMessage(`已放行热更预览批次(${held.length} 文件)`);
    }
  );

  // HR-STATE-011 queue control: pause/resume/cancel (reachable from the command palette; latch the pipeline variable,
  // still operates the current instance after apply rebuild, same semantics as releasePreview).
  const pauseCommand = vscode.commands.registerCommand('kbengine.hotReload.pause', () => {
    if (!pipeline) {
      void vscode.window.showInformationMessage('热更流水线未启用');
      return;
    }
    pipeline.pause();
    void vscode.window.showInformationMessage('已暂停热更流水线(新事件仍累积,恢复时一次放出)');
  });

  const resumeCommand = vscode.commands.registerCommand('kbengine.hotReload.resume', () => {
    if (!pipeline) {
      void vscode.window.showInformationMessage('热更流水线未启用');
      return;
    }
    pipeline.resume();
    void vscode.window.showInformationMessage('已恢复热更流水线');
  });

  const cancelCommand = vscode.commands.registerCommand('kbengine.hotReload.cancel', () => {
    const file = vscode.window.activeTextEditor?.document.uri.fsPath;
    if (!file || !pipeline) {
      void vscode.window.showInformationMessage('活动编辑器无文件或热更流水线未启用');
      return;
    }
    const hit = pipeline.cancel(file);
    if (hit === 'none') {
      void vscode.window.showInformationMessage(`当前文件无待发热更:${file}`);
      return;
    }
    const where =
      hit === 'pending' ? '归并中' : hit === 'preview-held' ? '预览滞留' : hit === 'wave' ? '波次内' : '定稿在途';
    void vscode.window.showInformationMessage(`已取消待发热更(${where}):${file}`);
  });

  // RUST-341: diagnostic review entry — open the "KBEngine Hot Reload Diagnostics" channel (the eight-shape event
  // timeline, see buildPipeline's onDiagnostic for the full logging). The command is released together with the composite
  // disposable (same semantics as releasePreview).
  const showDiagnosticsCommand = vscode.commands.registerCommand(
    HOT_RELOAD_SHOW_DIAGNOSTICS_COMMAND,
    () => diagnosticsPanel.show()
  );

  // HR-PR-05 disk-side wiring face (HR-WATCH-003/005/015): built only when the watcher factory is injected.
  // Events and saves merge on the same chain (version ledger → pipeline → merge window), source='disk-change' and
  // save's overlapping dedup merges in the pipeline's pure core (one pending entry, never double-sent); the controller rebuilds with
  // apply (each new instance: filterOptions' roots takes the current target script root
  // (configured) otherwise the workspace root, never leaving a stale root; the arm window closes inside the sync block so a rebuild produces no slid-in
  // gap), the scope gate uses the same criteria as the existing watcher face (diskOfferInScope, see apply).
  let diskWatch: HotReloadDiskWatchController | undefined;
  let diskDebounceMs = 0;
  /** Disk-offer hot-reload domain scope-gate input (apply writes per the latest plan; off/error faces = null, not accepted) */
  let diskScope: {
    readonly mode: 'explicit' | 'derived';
    readonly globs: readonly string[];
    readonly assetsRoot: string;
    readonly roots: readonly string[];
  } | null = null;
  const diskOfferInScope = (file: string): boolean => {
    if (!diskScope) {
      return false;
    }
    if (diskScope.mode === 'derived') {
      // Derived: the assetsRoot prefix is the hot-reload domain (same bounds as the derived watcher's RelativePattern)
      const root = diskScope.assetsRoot;
      return root.length > 0 && (file === root || file.startsWith(`${root}/`));
    }
    // Explicit: any relative path under a workspace root hits the configured globs (same bounds as the explicit watcher,
    // reuses the same matching core as the version badge, no second glob semantics written)
    for (const root of diskScope.roots) {
      if (file === root || file.startsWith(`${root}/`)) {
        if (matchesHotReloadGlob(file.slice(root.length + 1), diskScope.globs)) {
          return true;
        }
      }
    }
    return false;
  };

  const watchers: vscode.FileSystemWatcher[] = [];
  // IDE-REV-023 applied verification window's settlement timer: cleared together with assembly release
  const settleHandles = new Set<unknown>();
  // IDE-REV-024 def structure baseline: the .def content the gate last saw (session memory, rolling per batch)
  const defBaselines = new Map<string, string>();
  // RUST-398: types.xml session baseline (name → original text last seen through the pipeline). Filed on first sight,
  // compared before/after only on the next change; session-level (same lifecycle as the def baseline ledger, not
  // reset between fires) — a per-fire baseline ledger would never produce before/after comparison because of "file on first sight".
  const typesXmlBaselines = new Map<string, string>();
  // RUST-399: entities.xml session baseline (name → original text last seen through the pipeline). Same discipline as the
  // types.xml baseline ledger: file on first sight, compare before/after only on the next change to produce the registration impact report.
  const entitiesXmlBaselines = new Map<string, string>();
  // RT-3: verdict face shared (hotReloadDefGate) — injected gate instance takes priority (same baseline ledger
  // as the retry side), otherwise this assembly builds its own (baseline ledger private, retry side cannot get it)
  const defGate =
    options.defGate ?? createDefStructuralGate(options.targetState?.readFileContent, defBaselines);
  // §11.2 bypass channel: event source reuses sharedFileEvents' 30ms merge + version token
  // (KR-AUD-30 same criteria, no reinventing); routing table is injectable (the assembler holds it to register consumers
  // and subscribe), without injection a self-built private route with no consumers = record only, do not process.
  const router: FileChangeRouter = options.fileChangeRouter ?? createFileChangeRouter();
  const bypassMerger = createSharedFileEventMerger();
  /** Accumulated no-consumer count (the N in the status log's "N pending routing") */
  let unroutedNonPython = 0;
  const publishBypassEvent = async (event: SharedFileEvent): Promise<void> => {
    // .py/directory/verification-failure are honestly blocked inside build (returns null), not entering the bypass
    const meta = await buildNonPythonChangeEvent({ fsPath: event.fsPath, kind: event.kind });
    if (!meta) {
      return;
    }
    const hits = router.publish(meta);
    if (hits.length === 0) {
      unroutedNonPython += 1;
      // Honest accounting: record only, do not deliver, do not send frames, do not touch the hot-reload status bar
      status.log(`非 py 变化待路由(无消费者,未投递): 累计 ${unroutedNonPython} 个 | ${meta.fileName}`);
    }
  };
  const unsubscribeBypass = bypassMerger.subscribe(event => void publishBypassEvent(event));
  const disposeWatchers = (): void => {
    for (const watcher of watchers) {
      watcher.dispose();
    }
    watchers.length = 0;
  };

  const firstWorkspaceRoot = (): string => {
    try {
      return vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath ?? '';
    } catch {
      return '';
    }
  };
  const resolveAssetsRootSafe = (workspaceRoot: string): string => {
    try {
      return resolveAssetsRootForWorkspace(workspaceRoot);
    } catch {
      return ''; // Resolution exception treated as missing root: explicit error, never fall back to a full scan
    }
  };
  /** §11.4 last effective rebuild criteria (initial empty string: first apply must land once) */
  let lastWatchSignature = '';
  /** Read inputs shared by this assembly/signature (explicit globs off does not depend on roots, saving the discovery scan) */
  const readWatchInputs = (): {
    settings: HotReloadSettings;
    workspaceRoot: string;
    assetsRoot: string;
  } => {
    const settings = readHotReloadSettings(hotReloadSectionReader());
    const workspaceRoot = firstWorkspaceRoot();
    // Off but globs not written also computes roots on the fly: the watch-off missing-root hint must be based on the
    // **actually resolved** roots (otherwise a well-configured assetsRoot would also be called "unconfigured"). When explicit globs are off
    // and no missing-root hint needs roots at all, the discovery scan is saved.
    const assetsRoot =
      settings.enabled || settings.globsSpec === 'unset'
        ? resolveAssetsRootSafe(workspaceRoot)
        : '';
    return { settings, workspaceRoot, assetsRoot };
  };
  /** §11.4 rebuild criteria: explicit input + derived input (not only looking at enabled/globs) */
  const watchSignatureOf = (inputs: ReturnType<typeof readWatchInputs>): string =>
    JSON.stringify([
      inputs.settings.enabled,
      inputs.settings.globs,
      inputs.settings.globsSpec,
      inputs.settings.denylist,
      inputs.settings.pathAllowlist,
      inputs.workspaceRoot,
      inputs.assetsRoot
    ]);

  /** Bypass registration shape: all extensions under assetsRoot (ACC-011 RelativePattern criteria) */
  const bypassPatternOf = (assetsRoot: string, workspaceRoot: string): vscode.RelativePattern => {
    const { base, pattern } = deriveWatcherPattern(assetsRoot, workspaceRoot, '**/*');
    return new vscode.RelativePattern(base, pattern);
  };
  /** Only non-py enters the bypass (.py goes to the hot-reload face; bypass events are always NonPython) */
  const emitToBypass = (uri: vscode.Uri, kind: FileChangeKind): void => {
    if (uri.fsPath.toLowerCase().endsWith('.py')) {
      return;
    }
    bypassMerger.emit(uri.fsPath, kind);
  };
  const pyOnly =
    (handler: (uri: vscode.Uri) => void) =>
    (uri: vscode.Uri): void => {
      if (uri.fsPath.toLowerCase().endsWith('.py')) {
        handler(uri);
      }
    };

  /**
  * Hot-reload domain (§11.1/§11.2): explicit globs also only route `.py` (hot-reload's core job) and `.def`
  * (structural gate IDE-HOT-005/REV-024, non-structural defs still pass through) into delivery — the engine reloads by
  * python module, the other extensions have no sendable module (the default hot-reload POST's module_name
  * is likewise only meaningful for python modules), so they only go through the bypass. Otherwise an explicit full-match pattern would send .xml
  * into both delivery (pushing the status bar, running actions) and the bypass, double-processing the same event.
  * RUST-336 exception: KBEngine config files (types.xml/kbengine*.xml/entity_defs
  * XML) enter delivery only to pass the config gate for checking — a validation failure blocks and reports an error, a validation pass goes through the
  * restart-needed face; config never goes through normal module delivery (see gateConfig).
  */
  const hotDomainOnly =
    (handler: (uri: vscode.Uri) => void) =>
    (uri: vscode.Uri): void => {
      const lower = uri.fsPath.toLowerCase();
      if (lower.endsWith('.py') || lower.endsWith('.def') || isHotReloadConfigFile(uri.fsPath)) {
        handler(uri);
      }
    };

  const attachWatcher = (
    pattern: vscode.GlobPattern,
    handlers: {
      readonly onHot?: (uri: vscode.Uri) => void;
      readonly onBypass?: (uri: vscode.Uri, kind: FileChangeKind) => void;
    }
  ): void => {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const wire =
      (kind: FileChangeKind) =>
      (uri: vscode.Uri): void => {
        handlers.onHot?.(uri);
        handlers.onBypass?.(uri, kind);
      };
    watcher.onDidChange(wire('change'));
    watcher.onDidCreate(wire('create'));
    watcher.onDidDelete(wire('delete'));
    watchers.push(watcher);
  };

  const apply = (): void => {
    disposeWatchers();
    // The disk face rebuilds with apply (HR-WATCH-005): the old controller and all its watchers are cleared,
    // the new face is built per the current plan/roots (off/error face = null, disk events then never enter)
    diskWatch?.dispose();
    diskWatch = undefined;
    diskScope = null;
    // Rebuild the pipeline: in-flight finalizations and in-flight merge batches are discarded with the old instance (same as old trigger.cancel +
    // clearing the accumulated-batch queue), the new instance is built with the latest debounceMs — the debounce window rebuilds with config linkage (§11.4)
    pipeline?.dispose();
    trigger.cancel();
    pendingOut.clear();
    const inputs = readWatchInputs();
    const { settings, workspaceRoot, assetsRoot } = inputs;
    pipeline = buildPipeline(settings);
    options.onPipelineQueueChanged?.();
    lastWatchSignature = watchSignatureOf(inputs);
    const plan = planHotReloadWatch({
      enabled: settings.enabled,
      globs: settings.globs,
      globsSpec: settings.globsSpec,
      assetsRoot,
      workspaceRoot
    });
    if (plan.error) {
      // §11.1 explicit error: status bar ready-with-error + diagnostics pointer (missing-root remedy),
      // never silently fall back to a `**/*.py` full scan
      status.setReadyError(plan.error.message);
      return;
    }
    if (plan.watchOff) {
      // §11.1 honestly distinguishes off reasons: when disabled and "globs not written and no derived root" add a missing-root
      // hint, never mixed with the two off modes of empty-globs (explicitly empty)
      const detail =
        plan.watchOff === 'disabled' && settings.globsSpec === 'unset' && !assetsRoot
          ? HOT_RELOAD_ASSETS_ROOT_REMEDY
          : undefined;
      status.setWatchOff(plan.watchOff, detail);
      return;
    }
    // Reaching here must be explicit or derived (error/off have already returned)
    const source: HotReloadGlobSource = plan.source === 'explicit' ? 'explicit' : 'derived';
    // RUST-337 path deny table: canonicalize once at assembly time, the save face (scheduler) and
    // the disk face (filterOptions.denyPaths, pure-core filtering) share the same gate — a file both in the permitted root
    // and in the deny table = denied (deny takes priority), on hit it never enters the pipeline (no version ledger, no merge-window scheduling).
    const denyRoots = settings.denylist
      .map(path => canonicalizeScriptFilePath(path))
      .filter(path => path.length > 0);
    const isDeniedPath = (fsPath: string): boolean => {
      if (denyRoots.length === 0) {
        return false;
      }
      const canonical = canonicalizeScriptFilePath(fsPath);
      return denyRoots.some(deny => canonical === deny || canonical.startsWith(`${deny}/`));
    };
    // RUST-337 path allow table (same denylist criteria: canonicalize once at assembly time, strict
    // prefix + whole-segment boundaries); non-empty = only accept within the table, empty table = unrestricted. Deny takes priority over allow.
    const allowRoots = settings.pathAllowlist
      .map(path => canonicalizeScriptFilePath(path))
      .filter(path => path.length > 0);
    const isAllowedPath = (fsPath: string): boolean => {
      if (allowRoots.length === 0) {
        return true;
      }
      const canonical = canonicalizeScriptFilePath(fsPath);
      return allowRoots.some(allow => canonical === allow || canonical.startsWith(`${allow}/`));
    };
    const scheduleHot = (uri: vscode.Uri): void => {
      // The hot-reload config file is the control plane (user rules/entity definitions), never blocked by path rules — otherwise
      // a single deny typo would lock the user's own rules (control-plane exemption). Only scripts go through the path gate.
      if (!isHotReloadConfigFile(uri.fsPath)) {
        if (isDeniedPath(uri.fsPath) || !isAllowedPath(uri.fsPath)) {
          return;
        }
      }
      // HOT-VER: watcher hot-reload domain events (.py/.def, including create/change/delete) → version ledger
      // sampling (file/build/skip-number); shares the same ledger as the manual trigger path. Files outside the domain do not enter the ledger.
      options.onWatchedFileChange?.(uri.fsPath);
      if (pipeline) {
        prewarmScheduler.notify(uri.fsPath);
      }
      pipeline?.offer(uri.fsPath, 'save');
      // The merge window reschedules together with the feed-level window (tail-window semantics same feel as the old global debounce): schedule the pipeline
      // debounce first, then the merge window; same-tick timers follow insertion order — finalize first then merge
      trigger.schedule(settings.debounceMs);
    };
    if (source === 'explicit') {
      // Explicit globs take effect verbatim (§11.1/zero regression): @types/vscode only accepts a single
      // GlobPattern, one watcher per pattern. The delivery face is confined to the hot-reload domain
      // (.py/.def, see hotDomainOnly): out-of-domain extensions only go through the bypass, never pushing the status bar or running actions
      for (const glob of plan.globs) {
        attachWatcher(glob, { onHot: hotDomainOnly(scheduleHot) });
      }
      // The bypass face and explicit globs each hang their own (the bypass is always all extensions under assetsRoot); when roots are missing
      // this session has no bypass face (explicit globs do not depend on roots)
      if (assetsRoot) {
        attachWatcher(bypassPatternOf(assetsRoot, workspaceRoot), { onBypass: emitToBypass });
      }
    } else {
      // The derived scenario uses one watcher for two jobs (§11.2 single event source): all extensions under assetsRoot,
      // .py goes through hot-reload, non-py through the bypass, never opening a second watcher
      attachWatcher(bypassPatternOf(assetsRoot, workspaceRoot), {
        onHot: pyOnly(scheduleHot),
        onBypass: emitToBypass
      });
    }
    status.setReady(plan.globs, source, settings.debounceMs);
    // HR-PR-05 disk face wiring (HR-WATCH-003/004/015): build watchers per the declared roots,
    // change/create after filter normalization enter the same pipeline as 'disk-change' (overlapping with save
    // pure-core merge); armed immediately after build — completed within the apply sync block, real events can only arrive
    // in a later macrotask; the HR-WATCH-015 baseline window guarantees existing files at startup are not treated as changes. The scope gate writes per the current plan
    // (explicit = globs match, derived = assetsRoot prefix), same bounds as the existing watcher face.
    // HR-WATCH-001 mode face: onDiskChange is built only on explicit selection (default onSave only goes through the existing
    // watcher face); the mode belongs to the kbengine section, a config change triggers an apply rebuild, and switching back tears it down.
    if (options.diskWatch && settings.triggerMode === 'onDiskChange') {
      const folderRoots = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
      // HR-WATCH-005 target-dimension root binding: when hot-reload script roots are configured (tempEdit.scriptRoots ordered
      // multi-root first + tempEdit.scriptRoot single-root convenience form last, HR-MOD-006 same domain, same resolution core
      // preserving dedup-order) = listen per the deployed target's script roots — the watch face and the filter gate narrow together to the
      // target root; unconfigured = empty, falling back to the workspace root (existing behavior verbatim unchanged).
      const configuredRoots = options.defaultHotfix
        ? [
            ...(options.defaultHotfix.resolveScriptRoots?.() ?? []),
            options.defaultHotfix.resolveScriptRoot?.() ?? ''
          ]
        : [];
      const scriptRoots = configuredRoots
        .map(canonicalizeScriptFilePath)
        .filter(root => root.length > 0)
        .filter((root, index, self) => self.indexOf(root) === index);
      const watchRoots = scriptRoots.length > 0 ? scriptRoots : folderRoots;
      diskDebounceMs = settings.debounceMs;
      diskScope = {
        mode: source === 'explicit' ? 'explicit' : 'derived',
        globs: [...plan.globs],
        assetsRoot: canonicalizeScriptFilePath(assetsRoot),
        // RUST-329 increment: the scope-gate base is always the workspace root, not narrowed with the watch face — explicit
        // globs are a workspace-relative contract (save face attachWatcher same semantics), matched by workspace-root-relative paths;
        // if the base became scriptRoots along with narrowing, globs with path segments like 'scripts/**/*.py' would
        // miss matches (files inside the root have no scripts/ prefix in their relative path), and the disk face and save face
        // would judge the same file differently. Narrowing happens only on the watch face (watcher mode + filter layer).
        roots: folderRoots.map(root => canonicalizeScriptFilePath(root))
      };
      diskWatch = new HotReloadDiskWatchController({
        offer: (file, diskSource) => {
          if (!diskOfferInScope(file)) {
            return; // Honestly does not enter outside the hot-reload domain (explicit narrowing globs are not amplified by the disk face)
          }
          options.onWatchedFileChange?.(file);
          if (pipeline) {
            prewarmScheduler.notify(file);
          }
          pipeline?.offer(file, diskSource);
          // The merge-window rescheduling keeps the same order as scheduleHot (feed first, merge second, same-tick finalize first then merge)
          trigger.schedule(diskDebounceMs);
        },
        createWatcher: options.diskWatch.createWatcher,
        ...(options.diskWatch.onDiagnostic
          ? { onDiagnostic: options.diskWatch.onDiagnostic }
          : {}),
        // HR-WATCH-004 deep defense: the watcher mode manages root bounds, and the filter layer again blocks excluded directories/backup names
        // RUST-337 path deny table/allow table (deny takes priority over allow) injected into the same filter layer
        filterOptions: {
          roots: watchRoots.map(root => canonicalizeScriptFilePath(root)),
          denyPaths: inputs.settings.denylist,
          allowPaths: inputs.settings.pathAllowlist
        }
      });
      diskWatch.watchRoots(watchRoots);
      diskWatch.arm();
    }
  };

  /** §11.4 signature criteria (config events and workspace root changes share): unchanged signature = no rebuild */
  const applyIfWatchSignatureChanged = (): void => {
    if (watchSignatureOf(readWatchInputs()) !== lastWatchSignature) {
      apply();
    }
  };

  const subscription = vscode.workspace.onDidChangeConfiguration(event => {
    // §11.4: the kbengine section (including kbengine.assetsRoot) always rebuilds; derived inputs (assetsRoot/
    // workspace root) changed but the event does not recognize the kbengine section, one more rebuild per the plan signature — the rebuild criteria
    // is not only looking at enabled/globs.
    if (event.affectsConfiguration('kbengine')) {
      apply();
    } else {
      applyIfWatchSignatureChanged();
    }
  });

  /** RUST-385 (HR-UI-012) workspace-root-change face: workspaceFolders add/remove does not dispatch
  * onDidChangeConfiguration; §11.4's signature fallback is only evaluated in config events; here a custom
  * folder change goes through the same criteria — a multi-root session adding/removing folders rebuilds the
  * watcher/pipeline immediately per the new roots. Whole-workspace switching is taken over by the host restart (deactivate's composite release clears everything,
  * activate re-runs apply, and history reloads per each workspace's own workspaceState). */
  const foldersSubscription = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    applyIfWatchSignatureChanged();
  });

  /** RUST-329 increment (HR-WATCH-005 target lifecycle): deployed-target (active profile)
  * switching does not dispatch config/folder events; the host-injected subscription port takes target changes — the same §11.4
  * signature criteria evaluate the rebuild. Microtask deferral by one tick: the same dispatch as the target switch also has index-input
  * subscriptions (generators' applyActiveProfileToIndexInput writes activeProfileScanRoot,
  * registration order is after this assembly in extension.ts: activateHotReload runs before activateGenerators),
  * and the sync subscription finishes before the microtask is scheduled — what is read is the new target root; the microtask precedes the next event, introducing no
  * cross-event slid window. disposed guard: a queued evaluation only invalidates, does not rebuild, after release. */
  let disposed = false;
  const targetSubscription = options.onTargetChanged?.(() => {
    queueMicrotask(() => {
      if (disposed) {
        return;
      }
      applyIfWatchSignatureChanged();
    });
  });
  context.subscriptions.push({
    dispose: (): void => {
      disposed = true;
      releasePreviewCommand.dispose();
      pauseCommand.dispose();
      resumeCommand.dispose();
      cancelCommand.dispose();
      showDiagnosticsCommand.dispose();
      diagnosticsPanel.dispose();
      subscription.dispose();
      foldersSubscription.dispose();
      targetSubscription?.dispose();
      unsubscribeBypass();
      bypassMerger.dispose();
      diskWatch?.dispose();
      diskWatch = undefined;
      diskScope = null;
      providerHost.dispose();
      prewarmScheduler.dispose();
      pipeline?.dispose();
      pipeline = undefined;
      // RUST-002: the resident interpreter is released with the assembly, no orphan process left
      // HR-WATCH-014 in-flight request policy = natural completion (no abort face): deactivation only clears the pending-submission queue
      // and stops accepting; already-sent transport requests are not interrupted — receipts still land in the ledger as usual (UI data face),
      // old-generation receipts are blocked by generation settlement (hotReloadChannelSend) from surfacing over the current.
      execCompile?.dispose();
      execCompile = undefined;
      trigger.dispose();
      pendingOut.clear();
      for (const handle of settleHandles) {
        timers.clear(handle);
      }
      settleHandles.clear();
      disposeWatchers();
      status.dispose();
    }
  });
  apply();
  // First-activation one-time non-modal hint (user order 2026-11-06): default on + requests auto-sent on save,
  // the user should know where it sends and how to turn it off in one step; on pop, record the flag (can be permanently turned off), does not block the editor.
  // The minimal assembly context (no workspaceState) does not pop — there is nowhere to record the flag, so it cannot nag on every activation.
  const noticeState: typeof context.workspaceState | undefined = context.workspaceState;
  if (noticeState !== undefined && readHotReloadSettings(hotReloadSectionReader()).enabled) {
    void showHotReloadFirstRunNotice({
      isShown: () => noticeState.get<boolean>(HOT_RELOAD_NOTICE_KEY) === true,
      markShown: () => noticeState.update(HOT_RELOAD_NOTICE_KEY, true),
      show: async (message, ...items) => {
        const choice = await vscode.window.showInformationMessage(message, ...items);
        if (choice === '打开日志') {
          status.showLogWithVersions();
        }
        return choice;
      },
      // A write-back failure of "turn off now" must be reported honestly (not silently swallowed): status bar log + error hint
      turnOff: () =>
        writeHotReloadEnabled(false).catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          status.log(`首激活提示「立即关闭」写回配置失败: ${detail}`);
          void Promise.resolve(vscode.window.showErrorMessage(`热更开关写回配置失败: ${detail}`)).catch(
            () => undefined
          );
        })
    }).catch(() => undefined);
  }
}
