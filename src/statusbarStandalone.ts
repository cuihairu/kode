// STATUS-STANDALONE-001: standalone-run entries for the three status lights
// (user ask 2026-12-02: "kode mcp lsp — clicking the statusbar offers no
// standalone way to run"). Before this module each light was hard-bound to a
// single command (core light -> kbengine.core.showShadowDiffLog, MCP light ->
// kbengine.mcp.toggle, telnet light -> the dependency QuickPick with no
// standalone entry); now each light opens an aggregate QuickPick whose items
// dispatch the surviving child commands and offer a "run in a standalone
// terminal" entry.
//
// Pure face + injected vscode surface, same shape as telnetStatusBarQuickPick:
// no direct vscode.* usage here. The only import is l10nText (the same
// indirection the backend/kodeServiceStatus pure face uses; vitest resolves
// 'vscode' to tests/fake-vscode via the alias). The terminal execution itself
// (vscode.window.createTerminal + sendText) lives in the assembly layers
// (src/activate/kodeServiceStatus.ts, src/activate/serverControls.ts): the
// spawned process belongs to the terminal host, never to the extension host,
// so the ext host holds no child handle and closing the window cannot crash it.
//
// Registry completeness (every command id below exists in package.json
// contributes.commands + activationEvents + package.nls*.json) is pinned by
// tests/statusbarStandalone.test.ts.

import { l10nText } from './nlsRuntime';
import { buildKodeMcpHttpAgentConfig } from './backend/kodeMcpHttp';

/** Aggregate QuickPick commands (the new click targets of the core/MCP lights). */
export const CORE_STATUS_QUICK_PICK_COMMAND = 'kbengine.core.statusQuickPick';
export const MCP_STATUS_QUICK_PICK_COMMAND = 'kbengine.mcp.statusQuickPick';

/** Transport switch command (MCP-HTTP-003): executed with ['stdio' | 'http']. */
export const KODE_MCP_SET_TRANSPORT_COMMAND = 'kbengine.mcp.setTransport';

/** External-agent config copy command (MCP-HTTP-003): QuickPick over both forms. */
export const KODE_MCP_COPY_AGENT_CONFIG_COMMAND = 'kbengine.mcp.copyAgentConfig';

/** Standalone-terminal runner commands (one per light). */
export const CORE_STANDALONE_TERMINAL_COMMAND = 'kbengine.core.standaloneTerminal';
export const MCP_STANDALONE_TERMINAL_COMMAND = 'kbengine.mcp.standaloneTerminal';
export const TELNET_STANDALONE_TERMINAL_COMMAND = 'kbengine.telnet.standaloneTerminal';

/**
 * A QuickPick item of the core/MCP aggregate menus. `command` is dispatched via
 * executeCommand (must be a registered command id); `copyText` is an inline
 * clipboard write handled by the aggregate command body itself (no dedicated
 * command id on purpose — the design mandates exactly three new commands).
 */
export interface KodeStatusQuickPickItem {
  label: string;
  description?: string;
  detail?: string;
  command?: string;
  /** Arguments passed to executeCommand when dispatching `command` (MCP-HTTP-003: the transport rows). */
  commandArgs?: unknown[];
  copyText?: string;
  /** Toast shown after the clipboard write; defaults to the generic copied notice. */
  copyToast?: string;
  kind?: 'separator' | 'action';
}

export interface CoreStatusQuickPickDeps {
  /** kode-server binary path; '' = not built / discovery missed */
  serverPath: string;
  /** backend mode (ts | rust | shadow), shown in the header line */
  backendMode: string;
}

export interface McpStatusQuickPickDeps {
  /** kode-mcp binary path; '' = not built / not found */
  mcpBinary: string;
  /** kbengine.mcp.enabled current value (drives the toggle item label) */
  enabled: boolean;
  /** kbengine.mcp.transport current value (drives the transport rows + copy form; MCP-HTTP-003); defaults to stdio */
  transport?: 'stdio' | 'http';
  /** kbengine.mcp.httpPort current value (drives the HTTP row label + copy texts); defaults to 9361 */
  httpPort?: number;
  /**
   * Effective HTTP bearer token (setting or persisted generated one); null
   * keeps the HTTP rows honest without embedding a secret. The token never
   * renders into a label or detail -- it only rides inside copyText, which
   * goes straight to the clipboard.
   */
  httpToken?: string | null;
}

/**
 * Single-argument shell quoting, same convention as buildCurlCommand:
 * POSIX single quotes (with '\'' escaping), win32 double quotes only when the
 * value contains whitespace. Paths and hosts come from local config/discovery,
 * never from remote input; quoting keeps spaces and metacharacters intact.
 */
export function shellQuoteArg(
  value: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    return /\s/.test(value) ? `"${value}"` : value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * The standalone-terminal command line for kode-server: the stdio LSP pump
 * (crates/kode-server). The binary takes no --stdio flag today; unknown args
 * are ignored and it always serves stdio, so the explicit flag documents the
 * transport for the user reading the terminal.
 */
export function buildKodeServerStartCommand(
  serverPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  return `${shellQuoteArg(serverPath, platform)} --stdio`;
}

/**
 * The external-agent onboarding line for kode-mcp (stdio form). Claude Code
 * (and compatible CLIs) register an external MCP server with `claude mcp add
 * <name> -- <command>`; the HTTP form lands together with MCP-HTTP-001.
 */
export function buildKodeMcpExternalConfigCommand(mcpBinary: string): string {
  return `claude mcp add kode-mcp -- ${mcpBinary}`;
}

/** Honest not-built notices (shared by QuickPick descriptions and command fallbacks). */
export function kodeServerNotBuiltNotice(): string {
  return l10nText('kode-server is not built; run cargo build -p kode-server --release first');
}

export function kodeMcpNotBuiltNotice(): string {
  return l10nText('kode-mcp is not built; run cargo build -p kode-mcp --release first');
}

/** Generic copied toast. */
export function copiedNotice(command: string): string {
  return l10nText('Copied: {command}', { command });
}

/** Toast for the external client config copy (names the onboarding command). */
export function copiedExternalConfigNotice(command: string): string {
  return l10nText('Copied the external client config: {command}', { command });
}

/** QuickPick placeholders (kept here so all copy stays in the pure face). */
export function coreStatusQuickPickPlaceholder(): string {
  return l10nText('Kode Core (LSP) actions');
}

export function mcpStatusQuickPickPlaceholder(): string {
  return l10nText('Kode MCP actions');
}

/** Honest no-reachable-target notice for the telnet standalone runner. */
export function telnetStandaloneBlockedNotice(): string {
  return l10nText('No reachable telnet target: all component ports are closed');
}

/**
 * Core light aggregate items (STATUS-STANDALONE-001 ①): backend mode log
 * (the previous hard-bound command, kept verbatim as a child item), copy the
 * kode-server start command, run kode-server in a standalone terminal.
 * With no binary the copy row greys out and the run row keeps its command so
 * the command body can deliver the honest not-built notice.
 */
export function buildCoreStatusQuickPickItems(
  deps: CoreStatusQuickPickDeps
): KodeStatusQuickPickItem[] {
  const built = deps.serverPath !== '';
  const copyLabel = l10nText('$(clippy) Copy kode-server start command');
  const items: KodeStatusQuickPickItem[] = [
    {
      label: l10nText('Kode Core (LSP) · backend mode: {mode}', { mode: deps.backendMode }),
      kind: 'action'
    },
    {
      label: l10nText('$(output) Backend mode log (shadow diff log)'),
      // Same id as kodeCoreGateWiring's SHOW_SHADOW_DIFF_LOG_COMMAND (kept a
      // literal here: importing the wiring module would pull the whole gate).
      command: 'kbengine.core.showShadowDiffLog',
      kind: 'action'
    }
  ];
  items.push(
    built
      ? {
          label: copyLabel,
          copyText: buildKodeServerStartCommand(deps.serverPath),
          copyToast: copiedNotice(buildKodeServerStartCommand(deps.serverPath)),
          kind: 'action'
        }
      : {
          label: `$(circle-slash) ${copyLabel}`,
          description: kodeServerNotBuiltNotice(),
          kind: 'action'
        }
  );
  items.push({
    label: l10nText('$(terminal) Run kode-server in a standalone terminal'),
    command: CORE_STANDALONE_TERMINAL_COMMAND,
    ...(built ? {} : { description: kodeServerNotBuiltNotice() }),
    kind: 'action'
  });
  return items;
}

/**
 * MCP light aggregate items (STATUS-STANDALONE-001 ② + MCP-HTTP-003): enable
 * toggle (the previous hard-bound kbengine.mcp.toggle, kept as a child item),
 * the transport rows (stdio / HTTP, check on the current one, each writing
 * kbengine.mcp.transport), the external-agent config copy rows (stdio form
 * for stdio; claude command + .mcp.json snippet for HTTP), and the standalone
 * terminal runner. Same honesty rules as the core face. The token never
 * renders into a label or detail -- it only rides inside copyText.
 */
export function buildMcpStatusQuickPickItems(
  deps: McpStatusQuickPickDeps
): KodeStatusQuickPickItem[] {
  const built = deps.mcpBinary !== '';
  const transport = deps.transport ?? 'stdio';
  const httpPort = deps.httpPort ?? 9361;
  const items: KodeStatusQuickPickItem[] = [
    { label: l10nText('Kode MCP (built-in)'), kind: 'action' },
    {
      label: deps.enabled
        ? l10nText('$(check) Kode MCP: enabled, click to disable')
        : l10nText('$(circle-outline) Kode MCP: disabled, click to enable'),
      // Same id as kodeMcpHost's KODE_MCP_TOGGLE_COMMAND (literal, see above).
      command: 'kbengine.mcp.toggle',
      kind: 'action'
    },
    {
      label: transport === 'stdio'
        ? l10nText('$(check) Transport: stdio (one server per workspace folder)')
        : l10nText('$(circle-outline) Transport: stdio (one server per workspace folder)'),
      command: KODE_MCP_SET_TRANSPORT_COMMAND,
      commandArgs: ['stdio'],
      kind: 'action'
    },
    {
      label: transport === 'http'
        ? l10nText('$(check) Transport: HTTP (127.0.0.1:{port}, one converged endpoint)', {
            port: String(httpPort)
          })
        : l10nText('$(circle-outline) Transport: HTTP (127.0.0.1:{port}, one converged endpoint)', {
            port: String(httpPort)
          }),
      command: KODE_MCP_SET_TRANSPORT_COMMAND,
      commandArgs: ['http'],
      kind: 'action'
    }
  ];
  if (transport === 'http') {
    const tokenReady = typeof deps.httpToken === 'string' && deps.httpToken !== '';
    const addr = `127.0.0.1:${httpPort}`;
    const claudeCopyLabel = l10nText(
      '$(clippy) Copy external agent config (claude mcp add, HTTP)'
    );
    const jsonCopyLabel = l10nText('$(clippy) Copy external agent config (.mcp.json, HTTP)');
    if (built && tokenReady) {
      const config = buildKodeMcpHttpAgentConfig(addr, deps.httpToken as string);
      items.push(
        {
          label: claudeCopyLabel,
          copyText: config.claudeCommand,
          copyToast: copiedExternalConfigNotice(config.claudeCommand),
          kind: 'action'
        },
        {
          label: jsonCopyLabel,
          copyText: config.mcpJsonSnippet,
          copyToast: copiedExternalConfigNotice('.mcp.json snippet'),
          kind: 'action'
        }
      );
    } else {
      const why = built
        ? l10nText('HTTP token not generated yet; flip to HTTP once and it is created')
        : kodeMcpNotBuiltNotice();
      items.push(
        {
          label: `$(circle-slash) ${claudeCopyLabel}`,
          description: why,
          kind: 'action'
        },
        {
          label: `$(circle-slash) ${jsonCopyLabel}`,
          description: why,
          kind: 'action'
        }
      );
    }
  } else {
    const copyLabel = l10nText('$(clippy) Copy external client config (claude mcp add kode-mcp)');
    items.push(
      built
        ? {
            label: copyLabel,
            copyText: buildKodeMcpExternalConfigCommand(deps.mcpBinary),
            copyToast: copiedExternalConfigNotice(buildKodeMcpExternalConfigCommand(deps.mcpBinary)),
            kind: 'action'
          }
        : {
            label: `$(circle-slash) ${copyLabel}`,
            description: kodeMcpNotBuiltNotice(),
            kind: 'action'
          }
    );
  }
  items.push({
    label: l10nText('$(terminal) Run kode-mcp in a standalone terminal'),
    command: MCP_STANDALONE_TERMINAL_COMMAND,
    ...(built ? {} : { description: kodeMcpNotBuiltNotice() }),
    kind: 'action'
  });
  return items;
}
