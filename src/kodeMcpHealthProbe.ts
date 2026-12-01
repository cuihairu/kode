// kode-mcp liveness probe (2026-11-24 MCP liveness lamp batch; on the MCP face "built" != "can be started
// and answer"): really spawn kode-mcp --probe, newline-delimited JSON-RPC handshake (initialize
// -> initialized -> tools/list), once the tools/list answer arrives liveness passes and the subprocess is taken down.
// The Rust --probe mode skips corpus loading (serves the handshake face on an empty database), answering in milliseconds (crates/
// kode-mcp/tests/probe_mode.rs pins the contract); the probe as a whole races the budget, the budget arm's reason
// defaults to pending (suspected hang), same convention as Core probeHealth. The probe only observes, never hosts:
// the lifecycle of the real service process of native VS Code MCP still belongs to the host; this probe spawns and reaps its own, leaving no process behind.
// pure node module (zero vscode dependency), imported directly by unit tests.

import { spawn } from 'child_process';

export const KODE_MCP_PROBE_BUDGET_MS = 3_000;

/** Probe result: reason = the raw error word of the fast-fail arm (spawn failure / early process exit); default =
 * budget arm pending (suspected hang). Same shape as CoreHealthProbeResult */
export interface KodeMcpProbeResult {
  ok: boolean;
  latencyMs: number;
  reason?: string;
}

/** Minimal subprocess face (structurally compatible with a real ChildProcess; tests inject a scripted fake process) */
export interface KodeMcpProbeProcess {
  stdin: { write(chunk: string): void; end(): void };
  stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): void };
  on(event: 'error', listener: (error: Error) => void): void;
  on(event: 'exit', listener: (code: number | null) => void): void;
  kill(): unknown;
}

export interface KodeMcpProbeDeps {
  spawn(command: string, args: readonly string[]): KodeMcpProbeProcess;
  /** Overall probe budget in ms (default 3s; tests inject small values) */
  readonly budgetMs?: number;
  /** Time source (tests inject fixed values) */
  readonly now?: () => number;
}

const initializeRequest = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'kode-mcp-health-probe', version: '0.0.0' }
  }
});
const initializedNotification = JSON.stringify({
  jsonrpc: '2.0',
  method: 'notifications/initialized'
});
const toolsListRequest = JSON.stringify({
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/list',
  params: {}
});

/** Real dependency: stderr discarded outright (stdio ignore, so server logs filling the pipe cannot bite back at the probe) */
export function realKodeMcpProbeDeps(): KodeMcpProbeDeps {
  return {
    spawn: (command, args) =>
      spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'] }) as unknown as KodeMcpProbeProcess
  };
}

/**
 * One liveness round. The whole round (spawn included) races the budget: budget first = pending arm (reason default);
 * handshake complete = pass; spawn failure / early process exit = fast-fail arm (with the raw error word).
 * Unconditionally kills the subprocess at the end (pass/fail/budget arms all leave no process behind).
 */
export async function probeKodeMcpHealth(
  deps: KodeMcpProbeDeps,
  binaryPath: string,
  assetsRoot: string
): Promise<KodeMcpProbeResult> {
  const now = deps.now ?? (() => Date.now());
  const budgetMs = deps.budgetMs ?? KODE_MCP_PROBE_BUDGET_MS;
  const started = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<KodeMcpProbeResult>(resolve => {
    timer = setTimeout(() => resolve({ ok: false, latencyMs: now() - started }), budgetMs);
  });

  // holder structure (a plain let across closures would be narrowed to never by TS -- property access is not tracked)
  const holder: { proc: KodeMcpProbeProcess | null } = { proc: null };
  const outcome = (async (): Promise<KodeMcpProbeResult> => {
    const proc = deps.spawn(binaryPath, ['--probe', assetsRoot]);
    holder.proc = proc;
    return await new Promise<KodeMcpProbeResult>((resolve, reject) => {
      let buffer = '';
      proc.stdout.on('data', chunk => {
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        for (;;) {
          const newlineAt = buffer.indexOf('\n');
          if (newlineAt < 0) {
            break;
          }
          const line = buffer.slice(0, newlineAt).trim();
          buffer = buffer.slice(newlineAt + 1);
          if (!line) {
            continue;
          }
          let message: { id?: number };
          try {
            message = JSON.parse(line) as { id?: number };
          } catch {
            continue;
          }
          if (message.id === 1) {
            // initialized + tools/list are sent only once the initialize answer arrives (MCP rule:
            // the initialized notification must come after the initialize answer)
            proc.stdin.write(`${initializedNotification}\n`);
            proc.stdin.write(`${toolsListRequest}\n`);
          } else if (message.id === 2) {
            resolve({ ok: true, latencyMs: now() - started });
          }
        }
      });
      proc.on('error', error => reject(new Error(`kode-mcp probe spawn failed: ${error.message}`)));
      proc.on('exit', code =>
        reject(new Error(`kode-mcp probe process exited before answering (code ${code ?? 'signal'})`))
      );
      proc.stdin.write(`${initializeRequest}\n`);
    });
  })();

  try {
    return await Promise.race([
      outcome.then(
        result => result,
        (error: unknown) => ({
          ok: false as const,
          latencyMs: now() - started,
          reason: String((error as Error | undefined)?.message ?? error).slice(0, 160)
        })
      ),
      budget
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    // unified teardown for the three arms: pass arm (reaped on answer) / fail arm / budget arm (the in-flight promise settles
    // on its own, the process is reaped here, never an orphan left).
    holder.proc?.kill();
    void outcome.catch(() => undefined);
  }
}
