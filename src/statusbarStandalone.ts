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

/** Aggregate QuickPick commands (the new click targets of the core/MCP lights). */
export const CORE_STATUS_QUICK_PICK_COMMAND = 'kbengine.core.statusQuickPick';
export const MCP_STATUS_QUICK_PICK_COMMAND = 'kbengine.mcp.statusQuickPick';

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
 * MCP light aggregate items (STATUS-STANDALONE-001 ②): enable toggle (the
 * previous hard-bound kbengine.mcp.toggle, kept as a child item), copy the
 * external client config (claude mcp add kode-mcp -- <bin>), run kode-mcp in
 * a standalone terminal. Same honesty rules as the core face.
 */
export function buildMcpStatusQuickPickItems(
  deps: McpStatusQuickPickDeps
): KodeStatusQuickPickItem[] {
  const built = deps.mcpBinary !== '';
  const copyLabel = l10nText('$(clippy) Copy external client config (claude mcp add kode-mcp)');
  const items: KodeStatusQuickPickItem[] = [
    { label: l10nText('Kode MCP (built-in)'), kind: 'action' },
    {
      label: deps.enabled
        ? l10nText('$(check) Kode MCP: enabled, click to disable')
        : l10nText('$(circle-outline) Kode MCP: disabled, click to enable'),
      // Same id as kodeMcpHost's KODE_MCP_TOGGLE_COMMAND (literal, see above).
      command: 'kbengine.mcp.toggle',
      kind: 'action'
    }
  ];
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
  items.push({
    label: l10nText('$(terminal) Run kode-mcp in a standalone terminal'),
    command: MCP_STANDALONE_TERMINAL_COMMAND,
    ...(built ? {} : { description: kodeMcpNotBuiltNotice() }),
    kind: 'action'
  });
  return items;
}
