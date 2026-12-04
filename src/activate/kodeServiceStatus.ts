// SRC-001 抽象层:Kode 核心(LSP kode-server)与 Kode MCP 状态栏项装配
// (2026-11-10 用户令「如何提示 lsp 和 mcp 的状态是否开启呢」,选「状态栏
// 两项」;2026-11-13 用户令「内置 mcp,点击开启,默认开启」——MCP 项升级为
// 内建托管态+点击启停,注册面见 ../kodeMcpHost.ts;2026-11-24 MCP 活性灯批
// ——MCP 项加活性探针:已构建≠能拉起能应答,kode-mcp --probe 毫秒级握手
// 判活,见 ../kodeMcpHealthProbe.ts)。
// 状态栏两项(右侧,核心 94 / MCP 93,不抢 100/99/98/97/96/95 既有位:
// 100 server/99 telnet/98 热更状态/97 解释器/96 热更通道/95 日志 tail)。
// - core: shows the kode-server service track (Rust / Rust-fallback TS / TS /
//   Shadow parity); click opens the kbengine.core.statusQuickPick aggregate
//   menu (STATUS-STANDALONE-001: backend-mode logs / copy kode-server launch
//   command / run kode-server in a standalone terminal);
// - Kode MCP: builtin MCP three visible states (built / not built / disabled,
//   kbengine.mcp.enabled defaults to true) + liveness two states
//   (ok = probe answered / no reply = probe failed); click opens the
//   kbengine.mcp.statusQuickPick aggregate menu (STATUS-STANDALONE-001:
//   toggle on/off / copy external attach config / run kode-mcp in a
//   standalone terminal; the toggle is the same command as the existing
//   kbengine.mcp.toggle, and the native MCP server list refreshes via
//   kodeMcpHost's onDidChange).
// Standalone-terminal shape (STATUS-STANDALONE-001 acceptance): the three
// standalone commands spawn the process via vscode.window.createTerminal;
// the ext host holds no child-process handle — the terminal belongs to the
// terminal host, closing the window does not crash it and the process
// outlives the window; the aggregate menu's pure core and registry live in
// ../statusbarStandalone.ts.
// 刷新:激活时一次 + kbengine.core.backend/serverPath 与 kbengine.mcp.enabled
// 配置变化重读(门状态只随配置变;kode-server 进程启停不改变「是否开启」
// 语义,不做轮询)。引擎版本行(RUST-136 增量⑤)另随 kbengine.engineRoot
// 变化重探一次,其余刷新复用缓存。
// MCP 活性探针节奏:激活后一轮 + kbengine.mcp.enabled 等配置变化重探一轮;
// 不做周期轮询(结果=「最近一轮」如实展示,tooltip 注明)。探针自拉自收
// (kode-mcp --probe 子进程应答即杀,不留孤儿),与真实 MCP 服务进程互不相干。

import * as vscode from 'vscode';
import { l10nText } from '../nlsRuntime';
import {
  coreStatusBarText,
  coreStatusBarTooltip,
  mcpStatusBarText,
  mcpStatusBarTooltip,
  type KodeCoreStateLite,
  type KodeMcpProbeFace
} from '../backend/kodeServiceStatus';
import type { KodeMcpProbeResult } from '../kodeMcpHealthProbe';
import {
  KODE_MCP_ENABLED_SETTING,
  KODE_MCP_HTTP_PORT_SETTING,
  KODE_MCP_HTTP_TOKEN_SETTING,
  readKodeMcpTransport
} from '../kodeMcpHost';
import {
  buildKodeMcpHttpAgentConfig,
  readOrCreateKodeMcpHttpToken
} from '../backend/kodeMcpHttp';
import { registerCoreRediscoveryRefresh } from '../kodeCoreGateWiring';
import {
  buildCoreStatusQuickPickItems,
  buildMcpStatusQuickPickItems,
  buildKodeServerStartCommand,
  CORE_STATUS_QUICK_PICK_COMMAND,
  CORE_STANDALONE_TERMINAL_COMMAND,
  MCP_STATUS_QUICK_PICK_COMMAND,
  MCP_STANDALONE_TERMINAL_COMMAND,
  kodeServerNotBuiltNotice,
  kodeMcpNotBuiltNotice,
  coreStatusQuickPickPlaceholder,
  mcpStatusQuickPickPlaceholder,
  KODE_MCP_SET_TRANSPORT_COMMAND,
  KODE_MCP_COPY_AGENT_CONFIG_COMMAND,
  type KodeStatusQuickPickItem
} from '../statusbarStandalone';

export const KODE_CORE_STATUS_PRIORITY = 94;
export const KODE_MCP_STATUS_PRIORITY = 93;

export interface KodeServiceStatusDeps {
  /** 当前核心门状态(mode/serverPath);未初始化返回 null */
  getGateState: () => KodeCoreStateLite | null;
  /** kode-mcp 二进制路径;'' = 未构建/未发现 */
  probeMcpBinary: () => string;
  /**
   * bin/ 面找到了同名文件但镜像格式与当前平台不符时的用户可读原因
   * (:2999 魔数守门);不注入 = 零变化(向后兼容既有调用点)。
   */
  probeMcpBinaryReason?: () => string | null;
  /**
   * 引擎版本标记探测(engineVersionDetect 链)。null=未检出/探测失败,
   * 状态栏显式「未检测到」,绝不编造版本值。
   */
  detectEngineVersion: () => string | null;
  /**
   * MCP 活性探针一轮(kode-mcp --probe 握手;接线层解析二进制与资产根,
   * 内部自带预算竞速永不悬挂)。只在二进制在位+开启时被调。
   */
  probeMcpLiveness: () => Promise<KodeMcpProbeResult>;
}

export function setupKodeServiceStatusBar(
  context: vscode.ExtensionContext,
  deps: KodeServiceStatusDeps
): void {
  const coreItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    KODE_CORE_STATUS_PRIORITY
  );
  const mcpItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    KODE_MCP_STATUS_PRIORITY
  );
  coreItem.command = CORE_STATUS_QUICK_PICK_COMMAND;
  mcpItem.command = MCP_STATUS_QUICK_PICK_COMMAND;
  context.subscriptions.push(coreItem, mcpItem);

  // STATUS-STANDALONE-001: the standalone-terminal runners (vscode terminal
  // form — the ext host never owns the child process; the terminal host does,
  // so closing the window cannot crash anything and the process outlives it).
  const kodeServerPath = (): string => deps.getGateState()?.serverPath ?? '';
  const runCoreStandalone = vscode.commands.registerCommand(
    CORE_STANDALONE_TERMINAL_COMMAND,
    () => {
      const serverPath = kodeServerPath();
      if (serverPath === '') {
        void vscode.window.showInformationMessage(kodeServerNotBuiltNotice());
        return;
      }
      const terminal = vscode.window.createTerminal({ name: 'kode-server' });
      terminal.show();
      terminal.sendText(buildKodeServerStartCommand(serverPath), true);
    }
  );
  const runMcpStandalone = vscode.commands.registerCommand(
    MCP_STANDALONE_TERMINAL_COMMAND,
    () => {
      const mcpBinary = deps.probeMcpBinary();
      if (mcpBinary === '') {
        void vscode.window.showInformationMessage(kodeMcpNotBuiltNotice());
        return;
      }
      const terminal = vscode.window.createTerminal({ name: 'kode-mcp' });
      terminal.show();
      terminal.sendText(mcpBinary, true);
    }
  );

  // Shared dispatcher for the two aggregate QuickPicks: separators pass the
  // vscode `kind` face through, everything else carries the picked item; the
  // command id goes to executeCommand, a copyText row goes to the clipboard.
  const dispatchStatusQuickPick = async (
    items: KodeStatusQuickPickItem[],
    placeHolder: string
  ): Promise<void> => {
    const picked = await vscode.window.showQuickPick(
      items.map(item =>
        item.kind === 'separator'
          ? { label: item.label, kind: item.kind }
          : { ...item, item }
      ) as (vscode.QuickPickItem & { item?: KodeStatusQuickPickItem })[],
      { placeHolder }
    );
    const chosen = picked?.item;
    if (!chosen) {
      return;
    }
    if (chosen.command) {
      await vscode.commands.executeCommand(chosen.command, ...(chosen.commandArgs ?? []));
      return;
    }
    if (chosen.copyText !== undefined) {
      await vscode.env.clipboard.writeText(chosen.copyText);
      void vscode.window.showInformationMessage(chosen.copyToast ?? chosen.copyText);
    }
  };

  const coreStatusQuickPick = vscode.commands.registerCommand(
    CORE_STATUS_QUICK_PICK_COMMAND,
    async () => {
      const state = deps.getGateState();
      await dispatchStatusQuickPick(
        buildCoreStatusQuickPickItems({
          serverPath: state?.serverPath ?? '',
          backendMode: state?.mode ?? 'ts'
        }),
        coreStatusQuickPickPlaceholder()
      );
    }
  );
  const mcpStatusQuickPick = vscode.commands.registerCommand(
    MCP_STATUS_QUICK_PICK_COMMAND,
    async () => {
      await dispatchStatusQuickPick(
        buildMcpStatusQuickPickItems({
          mcpBinary: deps.probeMcpBinary(),
          enabled: readMcpEnabled(),
          transport: readMcpTransport(),
          httpPort: readMcpHttpPort(),
          httpToken: await resolveMcpHttpTokenForFaces()
        }),
        mcpStatusQuickPickPlaceholder()
      );
    }
  );

  // MCP-HTTP-003: transport switch (the QuickPick transport rows land here
  // with ['stdio' | 'http']). Writing the section-relative key mirrors the
  // toggle face (a fully qualified name would write kbengine.kbengine.mcp.*).
  const setMcpTransport = vscode.commands.registerCommand(
    KODE_MCP_SET_TRANSPORT_COMMAND,
    async (transport?: string) => {
      const next = transport === 'http' ? 'http' : 'stdio';
      const config = vscode.workspace.getConfiguration('kbengine');
      await config.update(
        'mcp.transport',
        next,
        vscode.ConfigurationTarget.Global
      );
    }
  );

  // MCP-HTTP-003: the external-agent config copy face (palette-reachable
  // version of the QuickPick copy rows). Both forms embed the token, so the
  // token goes straight to the clipboard and is never rendered or logged.
  const copyAgentConfig = vscode.commands.registerCommand(
    KODE_MCP_COPY_AGENT_CONFIG_COMMAND,
    async () => {
      const token = await resolveMcpHttpTokenForFaces();
      if (!token) {
        void vscode.window.showInformationMessage(
          l10nText(
            'No HTTP token yet: flip the MCP transport to HTTP once and it is generated'
          )
        );
        return;
      }
      const addr = `127.0.0.1:${readMcpHttpPort()}`;
      const config = buildKodeMcpHttpAgentConfig(addr, token);
      const picked = await vscode.window.showQuickPick(
        [
          {
            label: l10nText('$(clippy) claude mcp add command (HTTP)'),
            detail: l10nText('Paste into a terminal to register the endpoint with Claude Code'),
            form: config.claudeCommand as string | undefined
          },
          {
            label: l10nText('$(clippy) .mcp.json snippet (HTTP)'),
            detail: l10nText('Paste into a .mcp.json for HTTP-capable MCP hosts'),
            form: config.mcpJsonSnippet as string | undefined
          }
        ],
        { placeHolder: l10nText('Copy the external agent config for the HTTP endpoint') }
      );
      if (!picked || picked.form === undefined) {
        return;
      }
      await vscode.env.clipboard.writeText(picked.form);
      void vscode.window.showInformationMessage(l10nText('Copied to the clipboard'));
    }
  );
  context.subscriptions.push(
    runCoreStandalone,
    runMcpStandalone,
    coreStatusQuickPick,
    mcpStatusQuickPick,
    setMcpTransport,
    copyAgentConfig
  );

  // RUST-136 增量⑤:引擎版本行数据=检测链探测结果,一次探测缓存,引擎根配置
  // 变化才重探(FS 读不随每次 refresh 反复执行)。
  let engineVersion: string | null = null;
  let engineVersionProbed = false;

  // MCP 活性探针账(最近一轮;单飞:在途不叠加)。
  let mcpProbe: KodeMcpProbeFace = { probing: false, last: null };
  let mcpProbeInFlight = false;

  const readMcpEnabled = (): boolean =>
    vscode.workspace.getConfiguration('kbengine').get<boolean>('mcp.enabled', true);

  const readMcpTransport = readKodeMcpTransport;

  const readMcpHttpPort = (): number =>
    vscode.workspace.getConfiguration().get<number>(KODE_MCP_HTTP_PORT_SETTING, 9361);

  // Effective HTTP token for the QuickPick/copy faces: the explicit setting
  // wins; otherwise the persisted generated one. Generation is lazy -- a
  // stdio-only user never mints a token. A null here renders the HTTP copy
  // rows greyed out honestly.
  const resolveMcpHttpTokenForFaces = async (): Promise<string | null> => {
    const configured = vscode.workspace
      .getConfiguration()
      .get<string>(KODE_MCP_HTTP_TOKEN_SETTING, '');
    if (configured !== '') {
      return configured;
    }
    if (readMcpTransport() !== 'http') {
      return null;
    }
    return await readOrCreateKodeMcpHttpToken(context.workspaceState);
  };

  const renderMcp = (): void => {
    const mcpFound = deps.probeMcpBinary() !== '';
    const mcpEnabled = readMcpEnabled();
    mcpItem.text = mcpStatusBarText(mcpFound, mcpEnabled, mcpProbe);
    // 错平台包直显(:2999):bin/ 面有同名文件但魔数不符时,发现链已按缺失
    // 处理,状态栏不能再呈现「未构建」的错因,把真实原因接在提示后面。
    const mismatchReason = !mcpFound ? deps.probeMcpBinaryReason?.() ?? null : null;
    const baseTooltip = mcpStatusBarTooltip(mcpFound, mcpEnabled, mcpProbe);
    mcpItem.tooltip = mismatchReason ? `${baseTooltip}\n${mismatchReason}` : baseTooltip;
    mcpItem.show();
  };

  const refresh = (): void => {
    const state = deps.getGateState();
    if (!engineVersionProbed) {
      engineVersion = deps.detectEngineVersion();
      engineVersionProbed = true;
    }
    coreItem.text = coreStatusBarText(state);
    coreItem.tooltip = coreStatusBarTooltip(state, engineVersion);
    coreItem.show();
    renderMcp();
  };

  /** 单轮探活:只对「已构建+已开启」探;在途不叠加;账到手回渲染。 */
  const runMcpProbeOnce = (): void => {
    if (mcpProbeInFlight || deps.probeMcpBinary() === '' || !readMcpEnabled()) {
      return;
    }
    mcpProbeInFlight = true;
    mcpProbe = { probing: true, last: mcpProbe.last };
    renderMcp();
    void deps
      .probeMcpLiveness()
      .then(result => {
        mcpProbe = { probing: false, last: result };
      })
      .catch(() => {
        // 探针永不炸装配面:抛异常按失败一轮记账(无 reason=如实缺省)
        mcpProbe = { probing: false, last: { ok: false, latencyMs: -1 } };
      })
      .finally(() => {
        mcpProbeInFlight = false;
        renderMcp();
      });
  };

  const configListener = vscode.workspace.onDidChangeConfiguration(event => {
    if (
      event.affectsConfiguration('kbengine.core.backend') ||
      event.affectsConfiguration('kbengine.core.serverPath') ||
      event.affectsConfiguration(KODE_MCP_ENABLED_SETTING)
    ) {
      refresh();
      // mcp.enabled 翻开(或伴随配置面变化)时重探一轮;关态/未构建由
      // runMcpProbeOnce 自守门拒绝。
      runMcpProbeOnce();
    }
    if (event.affectsConfiguration('kbengine.engineRoot')) {
      engineVersionProbed = false;
      refresh();
    }
  });
  context.subscriptions.push(configListener);

  // KODE-COREDISCOVER-001: when a bin/ file lands after activation the watcher
  // re-discovers and re-arms this status surface with the live serverPath.
  context.subscriptions.push(registerCoreRediscoveryRefresh(refresh));
  refresh();
  runMcpProbeOnce();
}
