/**
 * MCP-HTTP-003 pure core: the HTTP transport face of the built-in kode-mcp
 * server (design frozen in docs/design/mcp-http-transport.md, MCP-HTTP-001).
 *
 * Everything here is a deterministic string/args face:
 * - the child-process argument vector (roots first, then --http/--token);
 * - the READY-line parse (`KODE_MCP_HTTP_READY addr=<ip>:<port>` on stderr,
 *   the only channel that reports the actual port for the port-0 case);
 * - the external-agent config texts (claude mcp add line + generic
 *   .mcp.json snippet) -- both embed the token, so they are built on demand
 *   and only ever handed to the clipboard, never logged or toasts in full;
 * - the persisted token generator (32 random bytes hex, injected for tests).
 *
 * The vscode faces (spawn/wait/kill, configuration reads, workspaceState
 * persistence) live in src/mcpHttpProcess.ts and src/kodeMcpHost.ts.
 */

import { randomBytes } from 'node:crypto';

/** The stderr readiness line prefix the binary emits once the listener is bound (kode-mcp src/http.rs). */
export const KODE_MCP_HTTP_READY_PREFIX = 'KODE_MCP_HTTP_READY addr=';

/**
 * Extract the bound address (`<ip>:<port>`) from a READY line; null for any
 * other line (the caller scans stderr line by line).
 */
export function parseKodeMcpHttpReadyLine(line: string): string | null {
  if (!line.startsWith(KODE_MCP_HTTP_READY_PREFIX)) {
    return null;
  }
  const addr = line.slice(KODE_MCP_HTTP_READY_PREFIX.length).trim();
  return addr === '' ? null : addr;
}

/**
 * The kode-mcp argv for HTTP mode: every assets root first (CLI contract:
 * first positional = root, remaining positionals = extra knowledge paths,
 * the multi-workspace converge from the design doc), then the transport
 * flags. Loopback is hard-coded -- the binary refuses non-loopback binds.
 */
export function buildKodeMcpHttpSpawnArgs(
  roots: string[],
  httpPort: number,
  token: string
): string[] {
  return [...roots, '--http', `127.0.0.1:${httpPort}`, '--token', token];
}

/** The MCP endpoint URL for a bound address (the path is pinned to /mcp). */
export function buildKodeMcpHttpUrl(addr: string): string {
  return `http://${addr}/mcp`;
}

/** Both external-agent onboarding texts for one endpoint (design doc form). */
export interface KodeMcpHttpAgentConfig {
  /** `claude mcp add --transport http kode-mcp <url> -H "Authorization: Bearer <token>"` */
  claudeCommand: string;
  /** Generic `.mcp.json` servers entry (Cline/Cursor/other HTTP-capable hosts). */
  mcpJsonSnippet: string;
}

/**
 * Build the external-agent config texts. The token is embedded verbatim:
 * callers pass it straight to the clipboard and never log or render it.
 */
export function buildKodeMcpHttpAgentConfig(
  addr: string,
  token: string
): KodeMcpHttpAgentConfig {
  const url = buildKodeMcpHttpUrl(addr);
  const claudeCommand = `claude mcp add --transport http kode-mcp ${url} -H "Authorization: Bearer ${token}"`;
  const mcpJsonSnippet = JSON.stringify(
    {
      mcpServers: {
        'kode-mcp': {
          type: 'http',
          url,
          headers: { Authorization: `Bearer ${token}` }
        }
      }
    },
    null,
    2
  );
  return { claudeCommand, mcpJsonSnippet };
}

/**
 * One 32-byte random token, hex encoded (design: generated once when the
 * setting is empty, then persisted -- secret stability mirrors the fixed
 * port; drift voids external configs). `randomHex` is injectable so tests
 * pin the shape without touching the CSPRNG.
 */
export function generateKodeMcpHttpToken(randomHex: () => string = () => randomBytes(32).toString('hex')): string {
  return randomHex();
}

/** workspaceState key holding the auto-generated token (design: workspace storage). */
export const KODE_MCP_HTTP_TOKEN_STORAGE_KEY = 'kodeMcp.httpToken';

/**
 * Minimal face of vscode Memento (context.workspaceState) so tests can pass
 * a plain map-backed stub.
 */
export interface KodeMcpTokenStorage {
  get(key: string): unknown;
  update(key: string, value: unknown): Thenable<void>;
}

/**
 * Read the persisted auto-token, generating and persisting one when absent.
 * The configured `kbengine.mcp.httpToken` setting takes precedence and is
 * handled by the callers; this face only owns the generated fallback.
 */
export async function readOrCreateKodeMcpHttpToken(
  storage: KodeMcpTokenStorage,
  randomHex: () => string = () => randomBytes(32).toString('hex')
): Promise<string> {
  const existing = storage.get(KODE_MCP_HTTP_TOKEN_STORAGE_KEY);
  if (typeof existing === 'string' && existing !== '') {
    return existing;
  }
  const generated = randomHex();
  await storage.update(KODE_MCP_HTTP_TOKEN_STORAGE_KEY, generated);
  return generated;
}
