import * as vscode from 'vscode';
import type { HotReloadTimerDeps } from './hotReload';
import { HOT_RELOAD_TOGGLE_COMMAND, toggleHotReloadEnabled } from './hotReloadToggle';

// Hot reload status bar feedback (KODE2 backlog HR-UI-001, docs/kode2/KODE_2_COMPLETE_TODO.md:572):
// The status bar distinguishes watching, sending, unconfirmed, verified-applied, and failed.
// A completed action with no error is only marked unconfirmed; setApplied is allowed only after the caller verifies the whole batch of engine receipts.
// Status text and logs share the same source.
// User order 2026-11-06: hot reload on by default -> clicking the status bar = one-click off/on (executes
// kbengine.hotReload.toggle, writes back the config); opening the log still goes through kbengine.hotReload.showLog
// command surface; on/off explanatory hints follow the toggle. Status changes are merged by throttling (same idea as HR-UI-007):
// the first status renders immediately; later changes within the throttle window merge into one trailing render.
//
// HOT-VER (file version numbers): the five states combine orthogonally with version numbers, adding no new state -- a single number = synced
// (`Hot reload: ready v3`); two numbers = pending sync (`Hot reload: ... v2->v3`, left = baseline/last sent version,
// right = current on-disk version). Version data comes from HotReloadVersionSource (the in-ledger version book, independent of
// the watcher switch); not injected = pure five-state text, existing assertions do not regress. Clicking the status bar refreshes the version first, then
// writes the version ledger into OUTPUT.

export const HOT_RELOAD_SHOW_LOG_COMMAND = 'kbengine.hotReload.showLog';
export const HOT_RELOAD_LOG_CHANNEL_NAME = 'KBEngine 热更新';
export const HOT_RELOAD_STATUS_THROTTLE_MS = 200;

export type HotReloadStatusKind =
  | 'watch-off'
  | 'ready'
  | 'ready-with-error'
  | 'sending'
  | 'sent-unverified'
  | 'applied'
  | 'failed';

/** Truthful reason for watch-off (§11.1: missing root and empty globs are never conflated) */
export type HotReloadWatchOffReason = 'disabled' | 'empty-globs';

/** Source of the current watch mode (§11.1: explicit config or derived from assetsRoot) */
export type HotReloadGlobSource = 'explicit' | 'derived';

/** Status bar face per state; text describes only verified facts, and unconfirmed is not called success */
const STATUS_FACES: Record<HotReloadStatusKind, { text: string; tooltip: string }> = {
  'watch-off': {
    text: '$(eye-closed) 热更: 关',
    tooltip: '热更新监视未开启。点击可一键开启,或运行 kbengine.hotReload.toggle'
  },
  ready: {
    text: '$(eye) 热更: 就绪',
    tooltip:
      '热更新监视就绪,保存 .py 将按去抖触发热更(未配动作名时发默认 hotfix 请求)。点击可一键关闭(kbengine.hotReload.toggle)'
  },
  'ready-with-error': {
    text: '$(warning) 热更: 就绪(未监视)',
    tooltip: '热更监视范围不可用(配置错误)'
  },
  sending: {
    text: '$(sync~spin) 热更: 发送中',
    tooltip: '热更动作已触发,等待执行完成'
  },
  'sent-unverified': {
    text: '$(cloud-upload) 热更: 已发送(未确认)',
    tooltip: '热更动作已执行且无错;未校验业务回执,不确认已生效'
  },
  applied: {
    text: '$(check) 热更: 已应用',
    tooltip: '引擎已确认执行热更新，所有文件的回执指纹与本次发送内容一致。详情见 kbengine.hotReload.showLog'
  },
  failed: {
    text: '$(error) 热更: 失败',
    tooltip: '最近一次热更动作失败'
  }
};

/**
 * Single-file version badge (HOT-VER): baseline = the synced version at baseline/last verification, current = the on-disk
 * current version. Equal = synced (single number); unequal = pending sync (dual numbers, baseline -> on-disk).
 */
export interface HotReloadVersionBadgeView {
  readonly file: string;
  readonly baseline: number;
  readonly current: number;
}

/**
 * Version data source (shared by the status bar and the OUTPUT report): badge/pending/report read the ledger's
 * version book synchronously; refresh asynchronously re-samples on-disk tokens, settles the applied baseline
 * catch-up, and returns whether anything changed. Independent of the watcher switch — the watcher is only one
 * of its default event sources; manual triggers (showFileState/retryFailed/right-click manual hot reload) write the same ledger through the same implementation.
 */
export interface HotReloadVersionSource {
  /** Version of the current active document; falls back to the most recently changed file when out of watch scope/untracked; none at all = undefined */
  badge(): HotReloadVersionBadgeView | undefined;
  /** All files pending sync (baseline != on-disk current), sorted by file path */
  pending(): HotReloadVersionBadgeView[];
  /** OUTPUT version ledger rows (current file/baseline/on-disk/each version transition and receipt); none = empty array */
  report(): string[];
  /** Re-sample the on-disk version + applied baseline catch-up; returns whether anything changed (for re-render convergence) */
  refresh(): Promise<boolean>;
}

/** Version number suffix: single number = synced, dual numbers = baseline -> on-disk (does not expose the raw mtime:size token) */
export const formatHotReloadVersionSuffix = (baseline: number, current: number): string =>
  baseline === current ? `v${current}` : `v${baseline}→v${current}`;

/** Status bar item minimal surface: structural subset of the real vscode.StatusBarItem; test fakes share the same shape */
export interface StatusBarItemLike {
  text: string;
  command: string | vscode.Command | undefined;
  tooltip?: string | vscode.MarkdownString | string;
  show(): void;
  hide(): void;
  dispose(): void;
}

/** Output channel minimal surface: appendLine/show/dispose; test fakes share the same shape */
export interface OutputChannelLike {
  appendLine(line: string): void;
  show(): void;
  dispose(): void;
}

export interface HotReloadStatusDeps {
  createStatusBarItem(alignment: vscode.StatusBarAlignment, priority: number): StatusBarItemLike;
  createOutputChannel(name: string): OutputChannelLike;
  registerCommand(command: string, handler: () => void): { dispose(): void };
  timers: HotReloadTimerDeps;
  /** Throttle window in milliseconds; 0 still opens a window (same-instant changes merge to the trailing edge) */
  readonly throttleMs?: number;
  /** Time source (log line prefix); tests inject a fixed value, default is the real clock */
  readonly now?: () => number;
  /** Version data source (optional): when injected, the status bar carries the file version badge; not injected = pure five-state text */
  readonly versions?: HotReloadVersionSource;
}

/** Local time HH:MM:SS; pure function for easy direct testing */
export const formatHotReloadTime = (epochMs: number): string => {
  const date = new Date(epochMs);
  const pad = (value: number): string => `${value < 10 ? '0' : ''}${value}`;
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

/**
 * State machine controller: status bar rendering (throttled merge) + OUTPUT log (immediate ledger writes).
 * The log is not subject to throttling — it is the audit surface; every trigger/result must land in the ledger;
 * throttling only merges the rendering frequency of the status bar text.
 */
export class HotReloadStatusController {
  private readonly deps: HotReloadStatusDeps;
  private readonly throttleMs: number;
  private readonly now: () => number;
  private readonly bar: StatusBarItemLike;
  private readonly channel: OutputChannelLike;
  private readonly commandRegistrations: Array<{ dispose(): void }>;
  private kind: HotReloadStatusKind = 'watch-off';
  /** Last logged change log line: same-state repeats with unchanged content are suppressed; changed content is still logged (§11.4) */
  private lastChangeLog: string | undefined;
  /** Status note (source/glob/missing-root remedy etc.): only layered onto the tooltip, never changes the status face */
  private tooltipNote: string | undefined;
  /** RUST-400: restart-required note (structural change not hot reloaded): only layered onto the tooltip, cleared after restart confirmation */
  private restartNote: string | undefined;
  private windowOpen = false;
  private pendingKind: HotReloadStatusKind | undefined;
  private windowHandle: unknown;
  /** Version re-sample in-flight flag: render-triggered re-renders converge to "re-render only when changed", no idle spinning */
  private refreshInFlight = false;
  private disposedFlag = false;

  constructor(deps: HotReloadStatusDeps) {
    this.deps = deps;
    this.throttleMs = deps.throttleMs ?? HOT_RELOAD_STATUS_THROTTLE_MS;
    this.now = deps.now ?? (() => Date.now());
    this.bar = deps.createStatusBarItem(vscode.StatusBarAlignment.Right, 98);
    // Clicking the status bar = one-click off/on (user order 2026-11-06); the open-log command is still registered separately
    this.bar.command = HOT_RELOAD_TOGGLE_COMMAND;
    this.channel = deps.createOutputChannel(HOT_RELOAD_LOG_CHANNEL_NAME);
    // Command surface union: both the toggle command (predating HOT-VER) and the open-log command are registered;
    // open-log goes through the entry carrying the version ledger (falls back to plain channel opening when no version data source, unchanged).
    this.commandRegistrations = [
      deps.registerCommand(HOT_RELOAD_SHOW_LOG_COMMAND, () => this.showLogWithVersions()),
      deps.registerCommand(HOT_RELOAD_TOGGLE_COMMAND, () => this.toggleEnabled())
    ];
    this.render('watch-off');
    this.bar.show();
  }

  /** Log a line immediately (with the time prefix); bypasses throttling */
  log(text: string): void {
    this.channel.appendLine(`[${formatHotReloadTime(this.now())}] ${text}`);
  }

  /**
   * watch-off reports the reason faithfully (§11.1): the `disabled` and `empty-globs` reasons
   * are never mixed; detail carries missing-root/remedy context, and tooltip and log share the same source.
 */
  setWatchOff(reason: HotReloadWatchOffReason = 'disabled', detail?: string): void {
    const base =
      reason === 'empty-globs'
        ? '未开启: kbengine.hotReload.globs 为空(用户显式清空,不派生、不回落全扫)'
        : '未开启: kbengine.hotReload.enabled=false';
    const note = detail ? `${base};${detail}` : base;
    this.setState('watch-off', note, note);
  }

  /**
   * Ready: the current watch mode + source are shown on screen together (§11.1 faithful reporting — the user must
   * be able to tell whether an explicit config or an assetsRoot derivation is being watched). The log keeps the
   * existing prefix (consumer includes semantics unchanged); source and mode are appended after it.
 */
  setReady(globs: readonly string[], source: HotReloadGlobSource, debounceMs: number): void {
    const modes = globs.join(', ');
    this.setState(
      'ready',
      `监视就绪: ${globs.length} 个模式, 去抖 ${debounceMs}ms | 来源=${source} | 模式=${modes}`,
      `监视模式: ${modes}(来源=${source})`
    );
  }

  /**
   * ready-with-error (§11.1): on, but the watch scope cannot be resolved (missing assetsRoot) —
   * an explicit error + remedy pointer, never a silent fall back to a bare whole-workspace scan.
 */
  setReadyError(detail: string): void {
    this.setState('ready-with-error', `监视范围不可用: ${detail}`, detail);
  }

  /** Trigger due, action initiated; triggers = files merged by the debounce, debounceMs = the actual debounce value */
  setSending(triggers: string[], debounceMs: number): void {
    this.setState('sending');
    const triggerText = triggers.length > 0 ? triggers.join(', ') : '(无文件路径)';
    this.log(`触发: ${triggerText} (去抖 ${debounceMs}ms 到点)`);
  }

  /**
   * Action completed without error; no business receipt, only recorded as unconfirmed; never call it success.
   * IDE-UX-009: target = the endpoint that actually received the request
   * (observed via onRequest); when present, an extra target-instance line is
   * logged so the UI can show which instance this hotfix batch landed on.
 */
  setSentUnverified(target?: string): void {
    this.setState('sent-unverified');
    this.log('结果: 已发送(未确认)——未校验业务回执');
    if (target) {
      this.log(`目标实例: ${target}`);
    }
  }

  setApplied(detail: string): void {
    this.setState('applied');
    this.log(`结果: 已应用: ${detail}`);
  }

  setFailed(detail: string): void {
    this.setState('failed');
    this.log(`结果: 失败: ${detail}`);
  }

  /** Trigger due but no action name configured: status falls back to ready, the skipped action is still logged */
  setSkippedNoAction(triggers: string[]): void {
    this.setState('ready');
    const triggerText = triggers.length > 0 ? triggers.join(', ') : '(无文件路径)';
    this.log(`触发到点但未配动作名(kbengine.hotReload.actionName), 跳过: ${triggerText}`);
  }

  /** IDE-REV-024 structural def change: the whole batch sends no plain reload, status falls back to ready (not a failure), the log records the restart-required reason */
  setRestartRequired(reasons: string[], triggers: string[]): void {
    // RUST-400: the restart-required reason is layered into the status bar tooltip (hover shows why it was blocked),
    // same source as the log; cleared by clearRestartNote after restart confirmation (confirmDefBaseline).
    this.restartNote = `需重启(结构变更未热更): ${reasons.join(';')}`;
    this.setState('ready');
    const triggerText = triggers.length > 0 ? triggers.join(', ') : '(无文件路径)';
    this.log(`结构性 def 变更需重启,不作为普通 reload 发送: ${reasons.join(';')} | 触发: ${triggerText}`);
  }

  /** Clears the restart-required tooltip note after restart confirmation (called by confirmDefBaseline; no note = no-op) */
  clearRestartNote(): void {
    if (this.restartNote === undefined) {
      return;
    }
    this.restartNote = undefined;
    this.render(this.kind);
  }

  /** Opens the log channel (shared by the existing command surfaces; only opens the channel, no processing) */
  showLog(): void {
    this.channel.show();
  }

  /**
   * One-click off/on: the status bar click and the kbengine.hotReload.toggle command take the same path —
   * write the config back (not an in-memory switch); config events drive watcher teardown/rebuild; the toggle
   * explanation uses a non-modal prompt; write-back failure goes faithfully into the log and error prompt without changing the state machine face.
 */
  private toggleEnabled(): void {
    void toggleHotReloadEnabled()
      .then(next => {
        this.log(
          next
            ? '一键开启: kbengine.hotReload.enabled=true(保存 .py 即发默认热更请求)'
            : '一键关闭: kbengine.hotReload.enabled=false(不再自动发送)'
        );
        // The status bar face must follow the config: a successful write-back switches to the matching state, otherwise bar.text
        // stays on the old face (it still shows "off" after the click). Off = watch-off (disabled reason),
        // on = ready; the ready version block is filled in by the kickRefresh re-sample.
        this.setState(
          next ? 'ready' : 'watch-off',
          next
            ? '状态:热更已开启(kbengine.hotReload.enabled=true)'
            : '状态:热更已关闭(kbengine.hotReload.enabled=false)',
          next ? undefined : 'disabled',
          true
        );
        const message = next
          ? '自动热更已开启:保存 .py 即向 http://127.0.0.1:8090/hotfix?module_name=<模块名> 发送(query 与 body 各带一份)'
          : '自动热更已关闭(kbengine.hotReload.enabled=false);点击状态栏「热更」项或再运行 kbengine.hotReload.toggle 可开启';
        // The prompt keeps the open-log entry: the status bar click has been given over to the one-click toggle, so the log surface goes from here;
        // open-log carries the HOT-VER version ledger (falls back to plain channel opening when no version data source)
        void Promise.resolve(
          vscode.window.showInformationMessage(message, '打开日志').then(choice => {
            if (choice === '打开日志') {
              this.showLogWithVersions();
            }
          })
        ).catch(() => undefined);
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.log(`一键开关写回配置失败: ${detail}`);
        void Promise.resolve(
          vscode.window.showErrorMessage(`热更开关写回配置失败: ${detail}`)
        ).catch(() => undefined);
      });
  }

  /**
   * Open-log command (HOT-VER): first re-sample the on-disk version, land the version ledger (current file/
   * baseline/on-disk/each version transition's time and send receipt) into OUTPUT, then open the channel;
   * no version data source = open the channel as before.
 */
  showLogWithVersions(): void {
    const source = this.deps.versions;
    if (!source) {
      this.channel.show();
      return;
    }
    void Promise.resolve()
      .then(() => source.refresh())
      .catch(() => undefined)
      .then(() => {
        if (this.disposedFlag) {
          return;
        }
        for (const line of source.report()) {
          this.channel.appendLine(line);
        }
        this.channel.show();
        this.versionsChanged();
      });
  }

  /** Version data change (sampling/receipt/active document switch) -> one re-render through the same throttle window */
  versionsChanged(): void {
    if (this.disposedFlag) {
      return;
    }
    this.render(this.kind);
  }

  dispose(): void {
    this.disposedFlag = true;
    if (this.windowHandle !== undefined) {
      this.deps.timers.clear(this.windowHandle);
      this.windowHandle = undefined;
    }
    this.pendingKind = undefined;
    this.windowOpen = false;
    for (const registration of this.commandRegistrations) {
      registration.dispose();
    }
    this.bar.dispose();
    this.channel.dispose();
  }

  /**
   * State transition + optional change log (§11.4: source/mode must "show up with the status bar and log").
   * Ledger policy: every state change is logged; same state but **changed content** (derived -> explicit, mode
   * add/remove, missing-root remedy appearing) is logged too — otherwise the ready -> ready source switch only
   * reaches the tooltip with a stale log; verbatim-identical repeats stay suppressed (prevents config jitter flooding).
 */
  private setState(
    kind: HotReloadStatusKind,
    changeLog?: string,
    tooltipNote?: string,
    force = false
  ): void {
    const changed = kind !== this.kind;
    const contentChanged = changeLog !== undefined && changeLog !== this.lastChangeLog;
    this.kind = kind;
    this.tooltipNote = tooltipNote;
    if (changeLog !== undefined) {
      this.lastChangeLog = changeLog;
    }
    if ((changed || contentChanged) && changeLog) {
      this.log(changeLog);
    }
    // force: a user's explicit action (status bar toggle click) must not be swallowed by the throttle window — with the window open it is only stored
    // as pending and would wait until the window closes to show up; the user sees "clicked but nothing happened". Clearing the window makes it visible immediately.
    if (force) {
      this.windowOpen = false;
      this.pendingKind = undefined;
      if (this.windowHandle !== undefined) {
        this.deps.timers.clear(this.windowHandle);
        this.windowHandle = undefined;
      }
    }
    this.render(kind);
  }

  /**
   * Throttled render: window closed -> render immediately and open the window; window open -> keep only the
   * latest, render once at the trailing edge. The window reopens after that render; with no further changes inside it, the timer fires once emptily and resets to zero.
 */
  private render(kind: HotReloadStatusKind): void {
    if (this.windowOpen) {
      this.pendingKind = kind;
      return;
    }
    this.apply(kind);
    this.windowOpen = true;
    this.windowHandle = this.deps.timers.set(() => {
      this.windowHandle = undefined;
      this.windowOpen = false;
      if (this.pendingKind !== undefined) {
        const next = this.pendingKind;
        this.pendingKind = undefined;
        this.render(next);
      }
    }, this.throttleMs);
  }

  private apply(kind: HotReloadStatusKind): void {
    const face = STATUS_FACES[kind];
    const source = this.deps.versions;
    const badge = source?.badge();
    const pending = source?.pending() ?? [];
    this.bar.text =
      badge === undefined ? face.text : `${face.text} ${formatHotReloadVersionSuffix(badge.baseline, badge.current)}`;
    // The status tooltip's source/mode note (§11.4) is layered together with the version block; both readings are kept;
    // RUST-400: the restart-required note is layered too (same layer as the source note, without stealing the face)
    const base = this.tooltipNote ? `${face.tooltip};${this.tooltipNote}` : face.tooltip;
    const withRestart = this.restartNote ? `${base};${this.restartNote}` : base;
    this.bar.tooltip = this.buildTooltip(withRestart, badge, pending);
    this.kickRefresh();
  }

  /** Status tooltip + version block: the current file version pair + version pairs for all files pending sync */
  private buildTooltip(
    base: string,
    badge: HotReloadVersionBadgeView | undefined,
    pending: readonly HotReloadVersionBadgeView[]
  ): string {
    if (badge === undefined && pending.length === 0) {
      return base;
    }
    const lines = [base];
    if (badge !== undefined) {
      const sync = formatHotReloadVersionSuffix(badge.baseline, badge.current);
      lines.push(`当前文件 ${badge.file}: ${badge.baseline === badge.current ? `${sync}(已同步)` : `${sync}(待同步)`}`);
    }
    if (pending.length > 0) {
      lines.push(`待同步 ${pending.length} 个:`);
      for (const item of pending) {
        lines.push(`  ${item.file} ${formatHotReloadVersionSuffix(item.baseline, item.current)}`);
      }
    }
    return lines.join('\n');
  }

  /**
   * After rendering, asynchronously re-sample the on-disk version: every path (watcher events/receipts/manual
   * triggers/active document switches) converges through this one gate — a re-render follows only when a change is sampled; with no change it stops right there, no idle spinning.
 */
  private kickRefresh(): void {
    const source = this.deps.versions;
    if (!source || this.refreshInFlight || this.disposedFlag) {
      return;
    }
    this.refreshInFlight = true;
    void Promise.resolve()
      .then(() => source.refresh())
      .then(
        changed => {
          this.refreshInFlight = false;
          if (changed) {
            this.versionsChanged();
          }
        },
        () => {
          this.refreshInFlight = false;
        }
      );
  }
}
