/**
 * Deployment-level hot reload channel config (IDE-HOT-102, design §5.1) + quick enable/quick switch (this batch):
 * - Preset one-click enable: the first screen has three presets (in-house receiver [recommended] / KBEngine official / unconfigured) +
 *   an "Advanced config" entry; picking a preset runs a one-click probe with the default params (local port/path),
 *   and only a pass writes the profile (at most 2 steps total, zero input boxes); the multi-step flow (pick channel -> collect params item by item -> save/probe) stays in advanced config.
 *   The probe only runs transport.probe() and saves nothing; only a confirmed save writes the profile.
 * - Status bar quick switch (HotReloadChannelQuickSwitch): the status bar item shows the current channel; clicking
 *   pops a three-choice QuickPick to switch, and the choice triggers a probe — green = reachable (profile written),
 *   red = unreachable (nothing written + one-click fix = open advanced config). The existing send-state light
 *   (hotReloadStatus, priority 98) is untouched. The channel's UI/docs label is uniformly "in-house receiver" (the code value
 *   'http' stays unchanged to avoid breakage); the official channel is marked "depends on engine reloadScript".
 */

import type { ProjectProfile } from '../projectProfiles';
import {
  HttpReloadTransport,
  resolveReloadTransport,
  type ReloadChannelConfig,
  type ReloadHttpRequest,
  type ReloadTarget,
  type ReloadTransportDeps,
  type ReloadTransportKind
} from './hotReloadTransport';

/** UI surface (real assembly = the matching vscode.window APIs; tests inject stand-ins) */
export interface HotReloadChannelConfigUi {
  showQuickPick<T extends { label: string }>(items: T[], options: { title: string }): Promise<T | undefined>;
  showInputBox(options: { title: string; value?: string; prompt: string }): Promise<string | undefined>;
  showInformationMessage(message: string): Promise<unknown>;
  showErrorMessage(message: string): Promise<unknown>;
}

/** Panel dependencies: profile read/write + UI + an injectable connectivity probe (test stand-in) */
export interface HotReloadChannelConfigDeps {
  listProfiles(): ProjectProfile[];
  saveHotReload(id: string, config: ReloadChannelConfig | undefined): Promise<ProjectProfile | null>;
  ui: HotReloadChannelConfigUi;
  /**
   * Connectivity test: returns the probe result for a given config. By default it builds a real channel via
   * resolveReloadTransport and calls probe(); unconfigured/missing fields return ok:false with a faithful
   * explanation. Tests inject a probe-backed transport.probe and never touch the profile (probing saves nothing).
   * RUST-420: the second argument = endpoint policy (default unauthorized; non-loopback probes are blocked).
 */
  probe?(
    config: ReloadChannelConfig,
    policy?: Pick<ReloadTransportDeps, 'allowNonLoopback'>
  ): Promise<{ ok: boolean; detail: string }>;
  /**
   * RUST-420 (HR-QA-008) explicit authorization for non-loopback endpoints (read at execution time): passed
   * through to the channel when probing/sending over the HTTP channel. Not injected by default = unauthorized (all non-loopback blocked).
 */
  allowNonLoopback?: () => boolean;
  /**
   * RUST-358 (HR-HTTP-016): preview the exact request that would be sent (no send, zero side effects).
   * Default goes through defaultPreviewRequest (built via buildReloadHttpRequest); unconfigured/non-HTTP
   * channel returns ok:false with a faithful explanation. files is a representative file set — empty by
   * default; the injector (activation layer) may pass the current active file to make the preview more concrete. The preview never writes the profile.
 */
  previewRequest?(config: ReloadChannelConfig, target: ReloadTarget, files?: readonly string[]): ChannelRequestPreview;
  /**
   * Zero-profile fallback (user order 2026-11-10 "create the default"): when the list is empty, auto-create and
   * activate a default profile and return the new one; returns null when a profile already exists or it does not apply.
   * Default (not injected) keeps the existing "no deployment profile" prompt unchanged (test stand-in backward compatible).
 */
  ensureDefaultProfile?(): Promise<ProjectProfile | null>;
}

/**
 * Channel display label (UI/docs reading; code values 'http' / 'kbengine-official' unchanged to avoid breakage).
 * The in-house HTTP receiver (this repo's scripts/hot-reload-receiver) no longer calls itself "third-party".
 */
export const CHANNEL_LABEL: Record<ReloadTransportKind, string> = {
  'kbengine-official': 'KBEngine 官方(依赖引擎 reloadScript,经控制台)',
  http: '自研接收器(HTTP,accepted/applied 回执契约)'
};

/** Status bar short label (space is limited; only the channel identity is kept) */
export const CHANNEL_SHORT_LABEL: Record<ReloadTransportKind, string> = {
  'kbengine-official': 'KBEngine官方',
  http: '自研HTTP'
};

/** Short label: an unconfigured channel faithfully shows the default (http) — since user order 2026-11-10 the default deployment channel
 * is http (createDefaultHotReloadChannel); even with no profile/no hotReload section the default http request is sent,
 * so the status bar no longer shows the ambiguous "unconfigured" (which would make users think it is not in effect). */
export const shortChannelLabel = (channel: ReloadTransportKind | undefined): string =>
  channel === undefined ? '默认(http)' : CHANNEL_SHORT_LABEL[channel];

/** In-house receiver preset defaults: local port/path (the /reload endpoint of the receiver's referenceReceiver.mjs; the receiver must be started with --port 8000) */
export const DEFAULT_HTTP_RECEIVER_URL = 'http://127.0.0.1:8090/hotfix';
/**
 * Preset default request body: a JSON **object** — only object bodies get the transport's automatic
 * `targetId` and `sender_digests` attachments (hotReloadTransport autoAttach*); the receiving side only
 * replies applied after checking the digest; a bare `${files}` array body cannot carry these two fields and never reaches applied.
 */
export const DEFAULT_HTTP_RECEIVER_BODY = '{"files":${files}}';
/** Official channel preset defaults: local console (wrong host/port can be checked item by item in advanced config) */
export const DEFAULT_OFFICIAL_HOST = '127.0.0.1';
export const DEFAULT_OFFICIAL_PORT = 40000;
/** Engine kbengine_defaults.xml baseapp/telnet_service; custom deployments override it. */
export const DEFAULT_OFFICIAL_PASSWORD = 'pwd123456';

/**
 * Default connectivity probe: via the real transport.probe(); unconfigured/malformed returns ok:false faithfully.
 * RUST-420: the second argument = endpoint policy (passed through to the channel; default unauthorized, non-loopback probes are blocked).
 */
export const defaultProbe = async (
  config: ReloadChannelConfig,
  policy?: Pick<ReloadTransportDeps, 'allowNonLoopback'>
): Promise<{ ok: boolean; detail: string }> => {
  const transport = resolveReloadTransport(config, policy);
  if (!transport) {
    return { ok: false, detail: '通道配置不完整,无法探测' };
  }
  try {
    return await transport.probe();
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
};

/**
 * RUST-358 (HR-HTTP-016): preview result. ok:false = no HTTP request to preview (unconfigured/non-HTTP
 * channel); with ok:true, request is the exact payload that would be sent (same shape as send),
 * and detail is a readable rendering (method/URL/headers/body).
 */
export interface ChannelRequestPreview {
  readonly ok: boolean;
  readonly detail: string;
  readonly request?: ReloadHttpRequest;
}

/** Readable rendering of the request (each item visible on confirmation: method/URL/headers/body) */
export function formatChannelRequestPreview(request: ReloadHttpRequest): string {
  const headerLines = Object.entries(request.headers)
    .map(([key, value]) => `    ${key}: ${value}`)
    .join('\n');
  const lines = [`${request.method} ${request.url}`];
  if (headerLines !== '') {
    lines.push(headerLines);
  }
  lines.push(request.body);
  return lines.join('\n');
}

/**
 * Default preview: builds, via the real channel's resolveReloadTransport + transport.preview, a request byte-for-byte the same shape as send
 * (zero side effects — no execution, no profile write). Only the in-house receiver (HTTP) channel is supported — the official
 * channel goes through the engine console and has no HTTP request to preview. files defaults to an empty set (the preview
 * faithfully shows no file payload, no invented paths); when senderDigests is absent, detail notes that
 * digests are frozen per file and auto-attached at send time.
 */
export const defaultPreviewRequest = (
  config: ReloadChannelConfig,
  target: ReloadTarget,
  files: readonly string[] = []
): ChannelRequestPreview => {
  const transport = resolveReloadTransport(config);
  if (!(transport instanceof HttpReloadTransport)) {
    return {
      ok: false,
      detail: '预览只支持自研接收器(HTTP)通道(官方通道经引擎控制台,无 HTTP 请求可预览)'
    };
  }
  const request = transport.preview(target, files);
  const detail =
    `${files.length > 0 ? `代表性文件: ${files.join(', ')}\n` : ''}` +
    `${formatChannelRequestPreview(request)}\n` +
    '(本次预览不含 sender_digests:发送时按文件冻结 digest 自动附加)';
  return { ok: true, detail, request };
};

/**
 * In-house receiver preset config: default params are pre-filled (local port/path); an already-configured
 * same-channel params take precedence (custom URLs are not reset to defaults).
 */
export function buildHttpPresetConfig(existing: ReloadChannelConfig | undefined): ReloadChannelConfig {
  const prior = existing?.channel === 'http' ? existing.http : undefined;
  return {
    channel: 'http',
    http: {
      name: 'hot-reload',
      url: prior?.url ?? DEFAULT_HTTP_RECEIVER_URL,
      method: prior?.method ?? 'POST',
      headers: prior?.headers ?? {},
      body: prior?.body ?? DEFAULT_HTTP_RECEIVER_BODY,
      enabled: prior?.enabled ?? true,
      keybinding: prior?.keybinding ?? ''
    }
  };
}

/** Official channel preset config: local console by default; already-configured params take precedence */
export function buildOfficialPresetConfig(existing: ReloadChannelConfig | undefined): ReloadChannelConfig {
  const prior = existing?.channel === 'kbengine-official' ? existing.official : undefined;
  return {
    channel: 'kbengine-official',
    official: {
      host: prior?.host ?? DEFAULT_OFFICIAL_HOST,
      port: prior?.port ?? DEFAULT_OFFICIAL_PORT,
      password: prior?.password ?? DEFAULT_OFFICIAL_PASSWORD,
      fullReload: prior?.fullReload ?? true
    }
  };
}

/** Preset selection entries (first screen); value doubles as the test script's selection key */
interface PresetChoice {
  readonly label: string;
  readonly preset: 'http-receiver' | 'kbengine-official' | 'unset' | 'advanced';
}

const buildPresetOptions = (existing: ReloadChannelConfig | undefined): PresetChoice[] => {
  const current = existing?.channel;
  const mark = (match: boolean): string => (match ? ' (当前)' : '');
  return [
    {
      label: `$(zap) 自研接收器(HTTP,推荐)一键启用${mark(current === 'http')}`,
      preset: 'http-receiver'
    },
    {
      label: `KBEngine 官方(依赖引擎 reloadScript)一键启用${mark(current === 'kbengine-official')}`,
      preset: 'kbengine-official'
    },
    { label: `未配置(回落既有 actionName 通道)${mark(current === undefined)}`, preset: 'unset' },
    { label: '高级配置(逐项填参数 / 手动探测)', preset: 'advanced' }
  ];
};

/** Channel choice inside advanced config (unconfigured/official/HTTP) */
interface ChannelChoice {
  readonly label: string;
  readonly value: ReloadTransportKind | 'unset';
}

const CHANNEL_OPTIONS: ChannelChoice[] = [
  { label: '未配(回落既有 kbengine.hotReload.actionName 通道)', value: 'unset' },
  { label: CHANNEL_LABEL['kbengine-official'], value: 'kbengine-official' },
  { label: CHANNEL_LABEL.http, value: 'http' }
];

async function collectOfficialConfig(
  ui: HotReloadChannelConfigUi,
  existing: ReloadChannelConfig | undefined
): Promise<ReloadChannelConfig | undefined> {
  const prior = existing?.channel === 'kbengine-official' ? existing.official : undefined;
  const host = await ui.showInputBox({
    title: '官方通道:控制台主机',
    value: prior?.host,
    prompt: 'KBEngine 控制台(telnet)主机,如 127.0.0.1'
  });
  if (host === undefined || host.length === 0) {
    return undefined;
  }
  const portRaw = await ui.showInputBox({
    title: '官方通道:控制台端口',
    value: prior?.port !== undefined ? String(prior.port) : undefined,
    prompt: '控制台端口(1..65535)'
  });
  if (portRaw === undefined) {
    return undefined;
  }
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    await ui.showErrorMessage(`官方通道端口无效: ${portRaw}(需 1..65535 整数)`);
    return undefined;
  }
  const password = await ui.showInputBox({
    title: '官方通道:控制台密码(可空)',
    value: prior?.password,
    prompt: '控制台密码;留空表示无密码'
  });
  if (password === undefined) {
    return undefined;
  }
  return {
    channel: 'kbengine-official',
    official: {
      host,
      port,
      ...(password.length > 0 ? { password } : {}),
      fullReload: prior?.fullReload ?? true
    }
  };
}

async function collectHttpConfig(
  ui: HotReloadChannelConfigUi,
  existing: ReloadChannelConfig | undefined
): Promise<ReloadChannelConfig | undefined> {
  const prior = existing?.channel === 'http' ? existing.http : undefined;
  const url = await ui.showInputBox({
    title: '自研接收器:URL 模板',
    value: prior?.url,
    prompt: '热更端点 URL,可含 ${files}/${fileList} 占位'
  });
  if (url === undefined || url.length === 0) {
    return undefined;
  }
  const method = await ui.showInputBox({
    title: '自研接收器:方法',
    value: prior?.method ?? 'POST',
    prompt: 'HTTP 方法(默认 POST)'
  });
  if (method === undefined || method.length === 0) {
    return undefined;
  }
  const body = await ui.showInputBox({
    title: '自研接收器:请求体模板(可空)',
    value: prior?.body ?? DEFAULT_HTTP_RECEIVER_BODY,
    prompt: '请求体模板,可含 ${files}/${fileList} 占位;默认 JSON 对象体(能带 targetId/sender_digests);留空表示无体'
  });
  if (body === undefined) {
    return undefined;
  }
  return {
    channel: 'http',
    http: {
      name: 'hot-reload',
      url,
      method: method.toUpperCase(),
      headers: prior?.headers ?? {},
      body,
      enabled: true,
      keybinding: ''
    }
  };
}

/** Save/probe/preview/cancel quick-pick (since RUST-358 preview comes first: auto hot reload is enabled only after confirming the exact request) */
interface FinalChoice {
  readonly label: string;
  readonly action: 'save' | 'probe' | 'preview' | 'cancel';
}

const FINAL_OPTIONS: FinalChoice[] = [
  { label: '预览请求(不发送)', action: 'preview' },
  { label: '测试连通性(不保存)', action: 'probe' },
  { label: '保存通道配置(确认并启用自动热更)', action: 'save' },
  { label: '取消(不保存)', action: 'cancel' }
];

/** Save + success receipt (shared by preset one-click enable and advanced config) */
async function persistChannelConfig(
  deps: HotReloadChannelConfigDeps,
  profile: ProjectProfile,
  config: ReloadChannelConfig | undefined
): Promise<boolean> {
  const saved = await deps.saveHotReload(profile.id, config);
  if (!saved) {
    await deps.ui.showErrorMessage('保存失败:profile 不存在');
    return false;
  }
  await deps.ui.showInformationMessage(
    config === undefined
      ? `[${profile.displayName}] 热更通道已清除(回落 actionName 通道)`
      : `[${profile.displayName}] 热更通道已保存: ${CHANNEL_LABEL[config.channel]}`
  );
  return true;
}

/** Advanced config multi-step flow: pick channel -> collect params item by item -> save/probe/cancel */
async function runAdvancedChannelFlow(
  deps: HotReloadChannelConfigDeps,
  profile: ProjectProfile,
  existing: ReloadChannelConfig | undefined
): Promise<boolean> {
  const channelPick = await deps.ui.showQuickPick(
    CHANNEL_OPTIONS.map(option => ({
      label: existing?.channel === option.value ? `${option.label} (当前)` : option.label,
      value: option.value
    })),
    { title: `[${profile.displayName}] 高级配置:选择热更通道` }
  );
  if (!channelPick) {
    return false;
  }
  let config: ReloadChannelConfig | undefined;
  if (channelPick.value === 'unset') {
    config = undefined;
  } else if (channelPick.value === 'kbengine-official') {
    config = await collectOfficialConfig(deps.ui, existing);
    if (config === undefined) {
      return false;
    }
  } else {
    config = await collectHttpConfig(deps.ui, existing);
    if (config === undefined) {
      return false;
    }
  }
  // RUST-358 (HR-HTTP-016): preview -> confirm loop. The preview gives the exact request that would be sent
  // (URL/method/params, nothing sent) and returns to the same "next step" sheet: after the user confirms, saving
  // enables auto hot reload; previewing/probing again are both allowed, and cancel writes no profile.
  for (;;) {
    const finalPick = await deps.ui.showQuickPick(FINAL_OPTIONS, { title: '热更通道:下一步' });
    if (!finalPick || finalPick.action === 'cancel') {
      return false;
    }
    if (finalPick.action === 'preview') {
      if (!config) {
        await deps.ui.showInformationMessage('未配通道:无请求可预览(将回落 actionName 通道)');
        continue;
      }
      const target: ReloadTarget = { rootId: profile.assetsRoot, targetId: profile.id };
      const preview = (deps.previewRequest ?? defaultPreviewRequest)(config, target);
      if (preview.ok) {
        await deps.ui.showInformationMessage(`将发送的请求(确认后保存即启用自动热更):\n${preview.detail}`);
      } else {
        await deps.ui.showErrorMessage(preview.detail);
      }
      continue;
    }
    if (finalPick.action === 'probe') {
      if (!config) {
        await deps.ui.showInformationMessage('未配通道:无通道可探测(将回落 actionName 通道)');
        return false;
      }
      const result = await (deps.probe ?? defaultProbe)(config, {
        allowNonLoopback: deps.allowNonLoopback
      });
      if (result.ok) {
        await deps.ui.showInformationMessage(`连通性测试通过: ${result.detail}`);
      } else {
        await deps.ui.showErrorMessage(`连通性测试失败: ${result.detail}`);
      }
      return false;
    }
    return persistChannelConfig(deps, profile, config);
  }
}

/** Command entry options (the status bar "one-click fix" and the keybinding share one command) */
export interface HotReloadChannelConfigCommandOptions {
  /** 'advanced' = go straight into the advanced config multi-step flow (skip the preset first screen); default = the preset one-click enable first screen */
  readonly entry?: 'preset' | 'advanced';
  /** Specific profile id (the one-click fix carries the profile that failed); a miss errors faithfully — no guessing, no creating */
  readonly profileId?: string;
}

/**
 * Config panel main flow. Returns whether the write to disk succeeded (cancel/no profile/no UI result = false).
 * The first screen is preset one-click enable: a single profile goes straight to the preset list, multiple profiles
 * pick a profile first — two steps to the finish (<= 2 steps): pick preset -> auto probe -> enable on pass;
 * "Advanced config" enters the multi-step flow (options.entry='advanced' is the direct entry for the status bar one-click fix).
 * Every step can be cancelled throughout, and cancel writes no profile (the probe saves nothing either).
 */
export async function runHotReloadChannelConfigCommand(
  deps: HotReloadChannelConfigDeps,
  options: HotReloadChannelConfigCommandOptions = {}
): Promise<boolean> {
  let profiles = deps.listProfiles();
  if (profiles.length === 0) {
    // With zero profiles, fall back to the default one first (create + activate); if the fallback cannot produce it (not injected/a profile already exists/emptiness judged)
    // the existing prompt is kept — the blocker semantics never degrade silently
    const created = (await deps.ensureDefaultProfile?.()) ?? null;
    if (!created) {
      await deps.ui.showInformationMessage('无部署 profile:先创建 profile 再配置热更通道');
      return false;
    }
    profiles = deps.listProfiles();
  }
  let profile: ProjectProfile;
  if (options.profileId !== undefined) {
    const found = profiles.find(candidate => candidate.id === options.profileId);
    if (!found) {
      await deps.ui.showErrorMessage(`配置目标 profile 不存在: ${options.profileId}(不猜、不新建)`);
      return false;
    }
    profile = found;
  } else if (profiles.length === 1) {
    // With a single profile, use it directly: saves one selection, the preset list is the first screen
    profile = profiles[0];
  } else {
    const profilePick = await deps.ui.showQuickPick(
      profiles.map(candidate => ({
        label: `${candidate.displayName} (${candidate.id.slice(0, 8)})`,
        profile: candidate
      })),
      { title: '选择要配置热更通道的部署 profile' }
    );
    if (!profilePick) {
      return false;
    }
    profile = profilePick.profile;
  }
  const existing = profile.hotReload;
  if (options.entry === 'advanced') {
    return runAdvancedChannelFlow(deps, profile, existing);
  }
  const presetPick = await deps.ui.showQuickPick(buildPresetOptions(existing), {
    title: `[${profile.displayName}] 热更通道预设:一键启用`
  });
  if (!presetPick) {
    return false;
  }
  if (presetPick.preset === 'advanced') {
    return runAdvancedChannelFlow(deps, profile, existing);
  }
  if (presetPick.preset === 'unset') {
    return persistChannelConfig(deps, profile, undefined);
  }
  const config =
    presetPick.preset === 'http-receiver'
      ? buildHttpPresetConfig(existing)
      : buildOfficialPresetConfig(existing);
  const result = await (deps.probe ?? defaultProbe)(config, {
    allowNonLoopback: deps.allowNonLoopback
  });
  if (!result.ok) {
    await deps.ui.showErrorMessage(
      `[${profile.displayName}] 预设探活不通,未启用: ${CHANNEL_LABEL[config.channel]} — ${result.detail}` +
        '(端口/路径对不上走「高级配置」逐项核对)'
    );
    return false;
  }
  const saved = await deps.saveHotReload(profile.id, config);
  if (!saved) {
    await deps.ui.showErrorMessage('保存失败:profile 不存在');
    return false;
  }
  await deps.ui.showInformationMessage(
    `[${profile.displayName}] 热更通道已启用: ${CHANNEL_LABEL[config.channel]} · 探活通过: ${result.detail}`
  );
  return true;
}

/* ------------------------------------------------------------------ */
/* Status bar quick switch (three-choice instant switch + probe feedback)                                  */
/* ------------------------------------------------------------------ */

/** Status bar switch command (clicking the channel light triggers it) */
export const HOT_RELOAD_SWITCH_CHANNEL_COMMAND = 'kbengine.hotReload.switchChannel';
/** Channel light priority: avoid the existing send-state light (98)/telnet (99)/server (100)/interpreter (97) */
export const HOT_RELOAD_CHANNEL_STATUS_PRIORITY = 96;

/** Status bar item minimal surface: structural subset of the real vscode.StatusBarItem; test fakes share the same shape */
export interface ChannelStatusItemLike {
  text: string;
  command?: string | { command: string } | undefined;
  tooltip?: unknown;
  /** Red background (probe unreachable); real assembly passes vscode.ThemeColor, tests pass an { id } stand-in */
  backgroundColor?: unknown;
  show(): void;
  hide(): void;
  dispose(): void;
}

/** UI surface of the switch command: three choices + info + error prompt with button (one-click fix) */
export interface HotReloadChannelSwitchUi {
  showQuickPick<T extends { label: string }>(items: T[], options: { title: string }): Promise<T | undefined>;
  showInformationMessage(message: string): Promise<unknown>;
  /** actions = error prompt buttons (one-click fix); returns the clicked button or undefined */
  showErrorMessage(message: string, actions?: readonly string[]): Promise<string | undefined>;
}

export interface HotReloadChannelSwitchDeps {
  /** currently active profile (including its hotReload section); null when no active profile */
  getActiveProfile(): { profile: ProjectProfile } | null;
  saveHotReload(id: string, config: ReloadChannelConfig | undefined): Promise<ProjectProfile | null>;
  createStatusBarItem(): ChannelStatusItemLike;
  registerCommand(command: string, handler: () => unknown): { dispose(): void };
  ui: HotReloadChannelSwitchUi;
  /** connectivity probe; defaults to defaultProbe (real channel). RUST-420: second arg = endpoint policy */
  probe?(
    config: ReloadChannelConfig,
    policy?: Pick<ReloadTransportDeps, 'allowNonLoopback'>
  ): Promise<{ ok: boolean; detail: string }>;
  /**
   * RUST-420(HR-QA-008) explicit authorization for non-loopback endpoints (read at execution): probe/send over
   * the HTTP channel passes it through to the channel. Default no injection = unauthorized (all non-loopback blocked).
   */
  allowNonLoopback?: () => boolean;
  /** one-click fix: jump directly to that profile's advanced config flow with the profile id; returns whether the write succeeded */
  runAdvancedConfig?(profileId: string): Promise<boolean>;
  /**
   * Status bar red background when the probe fails: real wiring passes new vscode.ThemeColor(
   * 'statusBarItem.errorBackground'); default { id: 'statusBarItem.errorBackground' }
   * (test double uses the same shape).
   */
  dangerBackgroundColor?: unknown;
  /**
   * Zero-profile fallback (user order 2026-11-10 "create a default one"): when no active profile exists,
   * first auto-create and activate the default profile, returning the new entry; return null if one exists or not applicable.
   * Default (not injected) keeps the existing "no active deployment profile" error unchanged (test double stays backward compatible).
   */
  ensureDefaultProfile?(): Promise<ProjectProfile | null>;
}

const FIX_ACTION = '打开高级配置修参数';

/**
 * Probe record: stateKey = "active profile + that profile's channel config identity" at record time --
 * profile switch, channel parameter change, or panel write all change the key, voiding the old red/green verdict
 * (never persists across profiles/parameters). channel = the channel tried this time (used only for tooltip text).
 */
interface ChannelProbeNote {
  readonly channel: ReloadTransportKind;
  readonly ok: boolean;
  readonly detail: string;
  readonly stateKey: string;
  /**
   * RUST-357(HR-HTTP-015) source: 'probe' = connectivity test (existing red/green probe);
   * 'send' = automatic observation of actual send disconnect/reconnect (endpoint health updated with send facts).
   * Default 'probe' (existing note semantics unchanged).
   */
  readonly source?: 'probe' | 'send';
}

/**
 * Status bar channel lamp: shows the current channel; clicking pops the three-choice QuickPick to switch (selection triggers probe).
 * Green (default background + $(plug)) = reachable or unverified; red ($(error) + errorBackground) = last
 * probe failed and the channel was not switched. The existing send-state lamp (hotReloadStatus) renders separately, no contention.
 */
export class HotReloadChannelQuickSwitch {
  private readonly deps: HotReloadChannelSwitchDeps;
  private readonly bar: ChannelStatusItemLike;
  private readonly dangerBackgroundColor: unknown;
  private readonly registration: { dispose(): void };
  private currentChannel: ReloadTransportKind | undefined;
  private note: ChannelProbeNote | undefined;

  constructor(deps: HotReloadChannelSwitchDeps) {
    this.deps = deps;
    this.dangerBackgroundColor = deps.dangerBackgroundColor ?? {
      id: 'statusBarItem.errorBackground'
    };
    this.bar = deps.createStatusBarItem();
    this.bar.command = HOT_RELOAD_SWITCH_CHANNEL_COMMAND;
    this.registration = deps.registerCommand(HOT_RELOAD_SWITCH_CHANNEL_COMMAND, () => this.run());
    this.refresh();
    this.bar.show();
  }

  /** re-read the active profile's channel (called after config panel write / profile switch) */
  refresh(): void {
    const active = this.deps.getActiveProfile();
    this.currentChannel = active?.profile.hotReload?.channel;
    if (this.note !== undefined && this.note.stateKey !== this.stateKey()) {
      // profile or channel config identity changed: the old probe verdict no longer applies
      this.note = undefined;
    }
    this.render();
  }

  /**
   * RUST-357(HR-HTTP-015): send-side endpoint health observation (disconnect/reconnect auto-updates the channel lamp).
   * Ownership follows the same model as the probe note: stateKey takes the current "active profile + channel config identity";
   * profile switch/config change voids it on refresh; health success only means the endpoint is reachable,
   * it does not claim any module updated successfully (the lamp is only red/green; delivery results live in the ledger/send-state lamp).
   */
  noteEndpointHealth(channel: ReloadTransportKind, ok: boolean, detail: string): void {
    this.note = { channel, ok, detail, stateKey: this.stateKey(), source: 'send' };
    this.render();
  }

  /** identity string of "active profile id + its channel config" (ownership key for the probe verdict) */
  private stateKey(): string {
    const active = this.deps.getActiveProfile();
    if (!active) {
      return '';
    }
    const config = active.profile.hotReload;
    return `${active.profile.id}|${config === undefined ? '' : JSON.stringify(config)}`;
  }

  /** three-choice switch; returns whether the write succeeded (cancel/probe failure/no profile = false) */
  async run(): Promise<boolean> {
    let active = this.deps.getActiveProfile();
    if (!active) {
      // zero active profile: fall back to the default entry first (create+activate); if fallback fails (not injected/profile exists/
      // active side still unavailable) keep the existing error -- the blocking semantics do not silently degrade
      const created = (await this.deps.ensureDefaultProfile?.()) ?? null;
      if (created) {
        active = this.deps.getActiveProfile();
      }
      if (!active) {
        await this.deps.ui.showErrorMessage('无激活部署 profile:先创建并激活 profile 再切换热更通道');
        return false;
      }
    }
    // freeze "active profile + that profile's channel config" identity before opening the three-choice: while the selector waits
    // or during the probe if profile/config is changed, this switch is entirely voided and not written (never attribute old-state verdict to new state)
    const stateKeyAtOpen = this.stateKey();
    const existing = active.profile.hotReload;
    const current = existing?.channel;
    const mark = (match: boolean): string => (match ? ' (当前)' : '');
    const choice = await this.deps.ui.showQuickPick(
      [
        {
          label: `自研接收器(HTTP,推荐)一键启用${mark(current === 'http')}`,
          value: 'http'
        },
        {
          label: `KBEngine 官方(依赖引擎 reloadScript)一键启用${mark(current === 'kbengine-official')}`,
          value: 'kbengine-official'
        },
        {
          label: `未配置(回落既有 actionName 通道)${mark(current === undefined)}`,
          value: 'unset'
        }
      ],
      { title: `热更通道三选:一键切换(选中即探活 · ${active.profile.displayName})` }
    );
    if (!choice) {
      return false;
    }
    if (stateKeyAtOpen !== this.stateKey()) {
      await this.deps.ui.showInformationMessage(
        '选择期间 profile/通道配置已变化,本次切换作废(不写盘)'
      );
      this.refresh();
      return false;
    }
    const config =
      choice.value === 'unset'
        ? undefined
        : choice.value === 'http'
          ? buildHttpPresetConfig(existing)
          : buildOfficialPresetConfig(existing);
    let probeDetail = '';
    if (config) {
      // if profile/channel changes during the probe it is deemed stale (same identity key frozen before selection), voided and not recorded
      const result = await (this.deps.probe ?? defaultProbe)(config, {
        allowNonLoopback: this.deps.allowNonLoopback
      });
      probeDetail = result.detail;
      if (stateKeyAtOpen !== this.stateKey()) {
        await this.deps.ui.showInformationMessage(
          `探活期间 profile/通道配置已变化,本次结果作废(不写盘): ${result.detail}`
        );
        this.refresh();
        return false;
      }
      this.note = {
        channel: config.channel,
        ok: result.ok,
        detail: result.detail,
        stateKey: stateKeyAtOpen
      };
      if (!result.ok) {
        this.render();
        const action = await this.deps.ui.showErrorMessage(
          `[${active.profile.displayName}] ${CHANNEL_LABEL[config.channel]} 探活不通,通道未切换: ${result.detail}`,
          [FIX_ACTION]
        );
        if (action === FIX_ACTION && this.deps.runAdvancedConfig !== undefined) {
          // one-click fix jumps directly to that profile's advanced config (no longer re-traverses the profile/preset first screen)
          const fixed = await this.deps.runAdvancedConfig(active.profile.id);
          if (fixed) {
            this.note = undefined;
          }
          this.refresh();
        }
        return false;
      }
    }
    const saved = await this.deps.saveHotReload(active.profile.id, config);
    if (!saved) {
      this.note = undefined;
      this.refresh();
      await this.deps.ui.showErrorMessage('保存失败:profile 不存在');
      return false;
    }
    this.refresh();
    if (config) {
      // the green mark is set only when "the profile+config just returned by the write" still equals the current state: during the write await
      // if switched to another profile (especially the same channel) or config changed, that verdict's ownership fails -> no green mark,
      // keep the current state read by refresh() (the write itself succeeded; be truthful, do not claim it was not written).
      const savedKey = `${saved.id}|${saved.hotReload === undefined ? '' : JSON.stringify(saved.hotReload)}`;
      if (savedKey === this.stateKey()) {
        this.note = {
          channel: config.channel,
          ok: true,
          detail: probeDetail,
          stateKey: savedKey
        };
        this.render();
      }
    }
    await this.deps.ui.showInformationMessage(
      config === undefined
        ? `[${active.profile.displayName}] 热更通道已清除(回落 actionName 通道)`
        : `[${active.profile.displayName}] 热更通道已切换: ${CHANNEL_LABEL[config.channel]} · 探活通过: ${probeDetail}`
    );
    return true;
  }

  dispose(): void {
    this.registration.dispose();
    this.bar.dispose();
  }

  private render(): void {
    // the status bar text shows only the **currently configured** channel (on probe failure the config did not move, so it stays the original channel);
    // only the red mark + tooltip indicate the last tried channel is unreachable -- a channel not written to disk never poses as the current state.
    // RUST-357: red/green note has two sources -- 'probe' = probe verdict (existing text), 'send' = send
    // disconnect/reconnect auto observation (endpoint health updated with send facts; text names disconnect/reachable).
    const failed = this.note !== undefined && !this.note.ok;
    this.bar.text = `${failed ? '$(error)' : '$(plug)'} 热更:${shortChannelLabel(this.currentChannel)}`;
    if (failed && this.note) {
      this.bar.tooltip =
        this.note.source === 'send'
          ? `热更通道断连: ${CHANNEL_LABEL[this.note.channel]} — ${this.note.detail}(点击三选切换,或高级配置核对参数)`
          : `热更通道探活不通: 试的 ${CHANNEL_LABEL[this.note.channel]} — ${this.note.detail}(点击三选切换,或高级配置核对参数)`;
    } else if (this.note?.ok && this.note.channel === this.currentChannel) {
      this.bar.tooltip =
        this.note.source === 'send'
          ? `热更通道可达: ${this.note.detail}`
          : `热更通道探活通过: ${this.note.detail}(点击三选切换通道)`;
    } else {
      this.bar.tooltip = '点击切换热更通道(三选一键,选中即探活)';
    }
    this.bar.backgroundColor = failed ? this.dangerBackgroundColor : undefined;
  }
}
