// KODE-MCP-HOST: built-in MCP server definition assembly (vscode face; 2026-11-13 user order
// "built-in mcp, click to enable, enabled by default").
//
// - registers the definition provider through VS Code's native MCP extension API: the MCP server list
//   appears built into the extension, on by default (kbengine.mcp.enabled default true);
// - runtime feature-detect (vscode.lm.registerMcpServerDefinitionProvider /
//   vscode.McpStdioServerDefinition, introduced in VS Code >= 1.101; the engine baseline 1.82
//   @types lacks the API -> local minimal type face + probing, old hosts silently do not register and fall back to the status quo);
// - status bar MCP item click = kbengine.mcp.toggle (flips enabled); configuration changes
//   notify the host to refresh the list via onDidChangeMcpServerDefinitions.

import * as vscode from 'vscode';
import { buildKodeMcpServerSpecs } from './backend/kodeMcpDefinitions';
import { resolveAssetsRootForWorkspace } from './scanRoots';

/** Minimal type face of the native MCP API (not yet in @types/vscode 1.82; shape pinned after the official sample). */
interface McpLmApi {
  registerMcpServerDefinitionProvider?: (
    id: string,
    provider: {
      onDidChangeMcpServerDefinitions: vscode.Event<void>;
      provideMcpServerDefinitions: () => Promise<unknown[]>;
    }
  ) => vscode.Disposable;
}

interface McpStdioCtor {
  new (label: string, command: string, args?: string[], env?: Record<string, string>): unknown;
}

export const KODE_MCP_PROVIDER_ID = 'kodeMcpServers';
export const KODE_MCP_TOGGLE_COMMAND = 'kbengine.mcp.toggle';
export const KODE_MCP_ENABLED_SETTING = 'kbengine.mcp.enabled';

export interface KodeMcpHostDeps {
  /** kode-mcp binary path; '' = not built / not found */
  probeMcpBinary: () => string;
}

/** Whether the native MCP API is available (feature-detect; hosts on the engine baseline 1.82 have no lm face). */
export function nativeMcpApiAvailable(): boolean {
  const lm = (vscode as unknown as { lm?: McpLmApi }).lm;
  const ctor = (vscode as unknown as { McpStdioServerDefinition?: McpStdioCtor })
    .McpStdioServerDefinition;
  return typeof lm?.registerMcpServerDefinitionProvider === 'function' && typeof ctor === 'function';
}

export function setupKodeMcpHost(
  context: vscode.ExtensionContext,
  deps: KodeMcpHostDeps
): void {
  if (!nativeMcpApiAvailable()) {
    // old hosts: no native MCP API, no registration (the status bar falls back to the binary-in-place probing criteria).
    return;
  }
  const lm = (vscode as unknown as { lm: McpLmApi }).lm;
  const stdioCtor = (vscode as unknown as { McpStdioServerDefinition: McpStdioCtor })
    .McpStdioServerDefinition;

  const didChange = new vscode.EventEmitter<void>();

  const buildSpecs = (): ReturnType<typeof buildKodeMcpServerSpecs> =>
    buildKodeMcpServerSpecs({
      workspaceFolders: vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [],
      binaryPath: deps.probeMcpBinary(),
      enabled: vscode.workspace
        .getConfiguration('kbengine')
        .get<boolean>('mcp.enabled', true),
      resolveAssetsRoot: resolveAssetsRootForWorkspace
    });

  const registration = lm.registerMcpServerDefinitionProvider!(KODE_MCP_PROVIDER_ID, {
    onDidChangeMcpServerDefinitions: didChange.event,
    provideMcpServerDefinitions: async () =>
      buildSpecs().map(spec => new stdioCtor(spec.label, spec.command, spec.args))
  });

  // enabled flipped (status bar click / settings page) -> the host refreshes the server list.
  const configListener = vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration(KODE_MCP_ENABLED_SETTING)) {
      didChange.fire();
    }
  });
  context.subscriptions.push(registration, didChange, configListener);
}

/** Flip kbengine.mcp.enabled (global; on by default, click to off / click again to on). */
export async function toggleKodeMcpEnabled(): Promise<void> {
  const config = vscode.workspace.getConfiguration('kbengine');
  const current = config.get<boolean>('mcp.enabled', true);
  // update keys are relative to the section: passing the fully qualified name would write kbengine.kbengine.mcp.enabled
  // (an unregistered configuration, VS Code refuses the write); the fully qualified name is used for affectsConfiguration only.
  await config.update('mcp.enabled', !current, vscode.ConfigurationTarget.Global);
}
