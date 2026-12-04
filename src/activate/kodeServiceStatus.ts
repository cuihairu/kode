// SRC-001 abstraction layer: assembling the Kode core (LSP kode-server) and Kode MCP status-bar items
// (2026-11-10 user asked "how do I show whether lsp and mcp are enabled" — chose "two status-bar
// items"; 2026-11-13 user ordered "built-in mcp, click to enable, on by default" — the MCP item upgraded to
// a hosted managed state + click start/stop; the registration face is ../kodeMcpHost.ts; the 2026-11-24 MCP liveness-light batch
// added a liveness probe to the MCP item: built != can be launched and answer; kode-mcp --probe does a millisecond handshake
// to judge liveness, see ../kodeMcpHealthProbe.ts).
// Two status-bar items (right side; core 94 / MCP 93, never grabbing the existing 100/99/98/97/96/95 slots:
// 100 server/99 telnet/98 hot-reload status/97 interpreter/96 hot-reload channel/95 log tail).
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
// Refresh: once at activation + re-read on kbengine.core.backend/serverPath and kbengine.mcp.enabled
// config changes (gate status moves only with config; the kode-server process's start/stop does not change the "enabled"
// semantics, so no polling). The engine version line (RUST-136 increment 5) additionally re-probes on kbengine.engineRoot
// changes; every other refresh reuses the cache.
// The MCP liveness probe rhythm: one round after activation + one re-probe on kbengine.mcp.enabled and similar config changes;
// no periodic polling (the result = "the most recent round", shown as-is and noted in the tooltip). The probe launches and reaps itself
// (the kode-mcp --probe child is killed as soon as it answers, no orphans) and never touches the real MCP service process.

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
  /** The current core gate status (mode/serverPath); returns null before initialization */
  getGateState: () => KodeCoreStateLite | null;
  /** The kode-mcp binary path; '' = not built/not found */
  probeMcpBinary: () => string;
  /**
   * The user-readable reason for when the bin/ face finds a same-named file
   * whose image format mismatches the current platform (the :2999 magic
   * gate); not injecting = zero change (backward compatible with existing
   * call sites).
   */
  probeMcpBinaryReason?: () => string | null;
  /**
   * Engine version marker probing (the engineVersionDetect chain). null = not
   * detected/probe failed; the status bar says "not detected" explicitly and
   * never fabricates a version value.
   */
  detectEngineVersion: () => string | null;
  /**
   * One MCP liveness probe round (a kode-mcp --probe handshake; the wiring
   * layer resolves the binary and asset roots, and the probe races a budget
   * internally so it never hangs). Called only when the binary is present and
   * mcp is enabled.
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

  // RUST-136 increment 5: the engine version line's data = the detect chain's probe result, cached per probe, re-probed only when the engine-root config
  // changes (the FS read never repeats on every refresh).
  let engineVersion: string | null = null;
  let engineVersionProbed = false;

  // The MCP liveness probe ledger (the most recent round; single-flight: in-flight rounds never stack).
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
    // Wrong-platform package shown directly (:2999): when the bin/ face holds a same-named file whose magic mismatches, the discovery chain already treated it as missing,
    // so the status bar can no longer show "not built" as the cause — append the real reason after the hint.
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

  /** One liveness round: probes only "built + enabled"; in-flight rounds never stack; the ledger lands, then re-renders. */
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
        // A probe never blows up the assembly face: a thrown exception books a failed round (no reason = an honest default)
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
      // When mcp.enabled flips on (or alongside a config-face change), re-probe one round; the off/not-built states are
      // refused by runMcpProbeOnce's own gate.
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
