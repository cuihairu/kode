// KODE-MCP-HOST: built-in MCP server definition assembly (vscode face; 2026-11-13 user order
// "built-in mcp, click to enable, enabled by default").
//
// - registers the definition provider through VS Code's native MCP extension API: the MCP server list
//   appears built into the extension, on by default (kbengine.mcp.enabled default true);
// - runtime feature-detect (vscode.lm.registerMcpServerDefinitionProvider /
//   vscode.McpStdioServerDefinition, introduced in VS Code >= 1.101; the engine baseline 1.82
//   @types lacks the API -> local minimal type face + probing, old hosts silently do not register and fall back to the status quo);
// - status bar MCP item click = the aggregate QuickPick (kbengine.mcp.statusQuickPick);
//   configuration changes notify the host to refresh the list via onDidChangeMcpServerDefinitions.
// - MCP-HTTP-003: kbengine.mcp.transport=http swaps the per-folder stdio
//   servers for one converged HTTP endpoint (docs/design/mcp-http-transport.md):
//   the extension spawns `kode-mcp <roots...> --http 127.0.0.1:<port> --token <t>`,
//   waits for the READY line, and registers an McpHttpServerDefinition with the
//   bearer header. A refused start (taken fixed port / no binary) registers
//   nothing and says so once -- no drift, no fabrication.

import * as vscode from 'vscode';
import { buildKodeMcpServerSpecs } from './backend/kodeMcpDefinitions';
import {
  buildKodeMcpHttpSpawnArgs,
  readOrCreateKodeMcpHttpToken,
  KODE_MCP_HTTP_TOKEN_STORAGE_KEY
} from './backend/kodeMcpHttp';
import {
  createKodeMcpHttpManager,
  KodeMcpHttpManager,
  KodeMcpHttpStartError
} from './mcpHttpProcess';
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

/** Same-shape minimal face for the HTTP definition (uri + headers). */
interface McpHttpCtor {
  new (
    label: string,
    uri: vscode.Uri,
    headers?: Record<string, string>,
    version?: string
  ): unknown;
}

export const KODE_MCP_PROVIDER_ID = 'kodeMcpServers';
export const KODE_MCP_TOGGLE_COMMAND = 'kbengine.mcp.toggle';
export const KODE_MCP_ENABLED_SETTING = 'kbengine.mcp.enabled';
export const KODE_MCP_TRANSPORT_SETTING = 'kbengine.mcp.transport';
export const KODE_MCP_HTTP_PORT_SETTING = 'kbengine.mcp.httpPort';
export const KODE_MCP_HTTP_TOKEN_SETTING = 'kbengine.mcp.httpToken';

export type KodeMcpTransport = 'stdio' | 'http';

export interface KodeMcpHostDeps {
  /** kode-mcp binary path; '' = not built / not found */
  probeMcpBinary: () => string;
  /** HTTP child-process manager; injectable for tests (defaults to the real one). */
  httpManager?: KodeMcpHttpManager;
}

/** Whether the native MCP API is available (feature-detect; hosts on the engine baseline 1.82 have no lm face). */
export function nativeMcpApiAvailable(): boolean {
  const lm = (vscode as unknown as { lm?: McpLmApi }).lm;
  const ctor = (vscode as unknown as { McpStdioServerDefinition?: McpStdioCtor })
    .McpStdioServerDefinition;
  return typeof lm?.registerMcpServerDefinitionProvider === 'function' && typeof ctor === 'function';
}

/** Read the transport setting ('stdio' default keeps every existing face). */
export function readKodeMcpTransport(): KodeMcpTransport {
  const value = vscode.workspace
    .getConfiguration('kbengine')
    .get<string>(KODE_MCP_TRANSPORT_SETTING, 'stdio');
  return value === 'http' ? 'http' : 'stdio';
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
  const httpCtor = (vscode as unknown as { McpHttpServerDefinition?: McpHttpCtor })
    .McpHttpServerDefinition;

  const didChange = new vscode.EventEmitter<void>();
  const manager = deps.httpManager ?? createKodeMcpHttpManager();
  context.subscriptions.push({ dispose: () => manager.dispose() });

  // The effective bearer token: the explicit setting wins; otherwise one
  // generated token is persisted into workspace storage (design: secret
  // stability mirrors the fixed port -- drift voids external configs).
  const resolveToken = async (): Promise<string> => {
    const configured = vscode.workspace
      .getConfiguration('kbengine')
      .get<string>(KODE_MCP_HTTP_TOKEN_SETTING, '');
    if (configured !== '') {
      return configured;
    }
    return await readOrCreateKodeMcpHttpToken(context.workspaceState);
  };

  const buildRoots = (): string[] => {
    const folders = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [];
    return folders
      .map(folder => resolveAssetsRootForWorkspace(folder))
      .filter(root => root !== '');
  };

  // One error toast per distinct cause: the provider runs on every native
  // list refresh, and a taken port must say why exactly once, not per poll.
  let lastReportedFailure: string | null = null;
  const reportFailure = (message: string): void => {
    if (lastReportedFailure === message) {
      return;
    }
    lastReportedFailure = message;
    void vscode.window.showErrorMessage(message);
  };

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
    provideMcpServerDefinitions: async () => {
      const enabled = vscode.workspace
        .getConfiguration('kbengine')
        .get<boolean>('mcp.enabled', true);
      const binaryPath = deps.probeMcpBinary();
      if (!enabled || binaryPath === '') {
        return [];
      }
      if (readKodeMcpTransport() === 'stdio') {
        return buildSpecs().map(spec => new stdioCtor(spec.label, spec.command, spec.args));
      }
      // HTTP transport: one converged endpoint for the whole window. An old
      // host without the HTTP definition shape registers nothing (the API
      // shipped both ctors together; the guard keeps it honest anyway).
      if (!httpCtor) {
        reportFailure(
          'Kode MCP HTTP transport needs vscode.McpHttpServerDefinition (VS Code >= 1.101); staying unregistered'
        );
        return [];
      }
      const roots = buildRoots();
      if (roots.length === 0) {
        return [];
      }
      const httpPort = vscode.workspace
        .getConfiguration('kbengine')
        .get<number>(KODE_MCP_HTTP_PORT_SETTING, 9361);
      const token = await resolveToken();
      try {
        const handle = await manager.ensure({
          binaryPath,
          args: buildKodeMcpHttpSpawnArgs(roots, httpPort, token)
        });
        lastReportedFailure = null;
        return [new httpCtor('Kode MCP', vscode.Uri.parse(handle.url), {
          Authorization: `Bearer ${token}`
        })];
      } catch (error) {
        const message =
          error instanceof KodeMcpHttpStartError
            ? error.message
            : `Kode MCP HTTP endpoint failed to start: ${String(error)}`;
        reportFailure(message);
        return [];
      }
    }
  });

  // enabled/transport/port/token flips -> the host refreshes the server list
  // (a transport/argv change restarts the child on the next provide call).
  const configListener = vscode.workspace.onDidChangeConfiguration(event => {
    if (
      event.affectsConfiguration(KODE_MCP_ENABLED_SETTING) ||
      event.affectsConfiguration(KODE_MCP_TRANSPORT_SETTING) ||
      event.affectsConfiguration(KODE_MCP_HTTP_PORT_SETTING) ||
      event.affectsConfiguration(KODE_MCP_HTTP_TOKEN_SETTING)
    ) {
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

export { KODE_MCP_HTTP_TOKEN_STORAGE_KEY };
