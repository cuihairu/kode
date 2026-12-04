// MCP-HTTP-003: the extension-host-owned kode-mcp HTTP child process
// (docs/design/mcp-http-transport.md). One converged endpoint per window
// (multi-workspace roots all ride the same argv), spawned on demand when the
// definition provider needs it, restarted when the spawn key changes, killed
// on dispose (window close / transport flip).
//
// The process face is injectable (spawn) so tests drive it with fake
// children; the READY wait reads the binary's stderr line by line and
// resolves on the KODE_MCP_HTTP_READY line (the only channel reporting the
// actual port for the port-0 case). A fixed port that is already taken makes
// the binary exit non-zero -- surfaced here as an honest rejection, no drift.

import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  buildKodeMcpHttpUrl,
  parseKodeMcpHttpReadyLine
} from './backend/kodeMcpHttp';

/** Default READY wait: full-mode startup parses the whole corpus before the listener binds (vsix smoke budget lesson: give it 60s, not 20s). */
export const KODE_MCP_HTTP_READY_TIMEOUT_MS = 60_000;

/** A running kode-mcp HTTP endpoint owned by this extension host. */
export interface KodeMcpHttpHandle {
  /** The bound `<ip>:<port>` from the READY line (post-bind truth, also for port 0). */
  addr: string;
  /** The endpoint URL (path pinned to /mcp). */
  url: string;
  /** Kill the child; safe to call more than once. */
  dispose(): void;
}

/** Minimal spawn face (node child_process.spawn shape) for injection. */
export type KodeMcpSpawn = typeof nodeSpawn;

export interface EnsureKodeMcpHttpInput {
  binaryPath: string;
  /** Full argv (roots + --http/--token flags); see buildKodeMcpHttpSpawnArgs. */
  args: string[];
  timeoutMs?: number;
}

/** Rejections carry the honest cause; the host surfaces them once. */
export class KodeMcpHttpStartError extends Error {
  constructor(
    message: string,
    readonly startFace: { exitCode?: number | null; signal?: string | null } = {}
  ) {
    super(message);
    this.name = 'KodeMcpHttpStartError';
  }
}

export interface KodeMcpHttpManager {
  ensure(input: EnsureKodeMcpHttpInput): Promise<KodeMcpHttpHandle>;
  /** Kill whatever is running; safe when nothing was started. */
  dispose(): void;
}

/** The settle face of one spawn attempt: first settle wins, timer closed. */
type Settle = (produce: () => KodeMcpHttpStartError | null) => void;

/**
 * One spawn + READY wait. Everything settles exactly once. `register` is
 * handed the immediate-kill face synchronously (inside the executor), so the
 * owner can dispose a child that is still starting -- the promise itself has
 * no handle to kill until READY resolves.
 */
function startOnce(
  spawnFn: KodeMcpSpawn,
  input: EnsureKodeMcpHttpInput,
  register?: (killNow: () => void) => void
): Promise<KodeMcpHttpHandle> {
  return new Promise<KodeMcpHttpHandle>((resolve, reject) => {
    const child: ChildProcess = spawnFn(input.binaryPath, input.args, {
      stdio: ['ignore', 'ignore', 'pipe']
    });
    if (!child.stderr) {
      child.kill();
      reject(
        new KodeMcpHttpStartError(
          'kode-mcp stderr is not piped; cannot await the READY line'
        )
      );
      return;
    }
    // Kill only while the process is actually alive; safe to call at any time.
    const killNow = (): void => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
    };
    register?.(killNow);
    let settled = false;
    let addr: string | null = null;
    let childExited = false;
    let exitCode: number | null = null;
    let exitSignal: string | null = null;
    const lines = createInterface({ input: child.stderr });
    const timeoutMs = input.timeoutMs ?? KODE_MCP_HTTP_READY_TIMEOUT_MS;
    const settle: Settle = produce => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      lines.close();
      const error = produce();
      if (error) {
        reject(error);
        return;
      }
      const bound = addr ?? '';
      resolve({
        addr: bound,
        url: buildKodeMcpHttpUrl(bound),
        dispose: killNow
      });
    };
    const timer = setTimeout(() => {
      settle(() => {
        if (childExited) {
          return new KodeMcpHttpStartError(
            `kode-mcp exited before the READY line (exit code ${exitCode ?? 'null'}, signal ${exitSignal ?? 'null'}); a taken fixed port or a refused bind refuses to start by design`,
            { exitCode, signal: exitSignal }
          );
        }
        killNow();
        return new KodeMcpHttpStartError(
          `kode-mcp did not report KODE_MCP_HTTP_READY within ${Math.round(timeoutMs / 1000)}s; full-corpus startup may just be slow -- check the binary and the corpus size`
        );
      });
    }, timeoutMs);
    lines.on('line', line => {
      const parsed = parseKodeMcpHttpReadyLine(line);
      if (parsed !== null) {
        addr = parsed;
        settle(() => null);
      }
    });
    child.on('error', error => {
      settle(
        () =>
          new KodeMcpHttpStartError(
            `kode-mcp could not be spawned: ${error.message}`
          )
      );
    });
    child.on('exit', (code, signal) => {
      childExited = true;
      exitCode = code;
      exitSignal = signal;
      settle(() => {
        // Any exit before READY is the designed refusal face (a taken fixed
        // port or a refused bind exits non-zero) or a broken startup (exit 0
        // without a listener is just as unusable). Reject; no drift, no
        // retry loop here.
        return new KodeMcpHttpStartError(
          `kode-mcp exited before the READY line (exit code ${code ?? 'null'}, signal ${signal ?? 'null'}); a taken fixed port or a refused bind refuses to start by design`,
          { exitCode: code, signal }
        );
      });
    });
  });
}

/**
 * One manager per extension host. `ensure` converges on the last spawn key:
 * a call with a different argv disposes the previous child and starts a new
 * one; concurrent calls with the same key share the in-flight promise (the
 * definition provider fires concurrently with the QuickPick face). A failed
 * start is never cached -- the next ensure call retries.
 */
export function createKodeMcpHttpManager(
  spawnFn: KodeMcpSpawn = nodeSpawn
): KodeMcpHttpManager {
  let current: {
    key: string;
    promise: Promise<KodeMcpHttpHandle>;
    /** Immediate-kill face of the live child (null before startOnce registers it); covers the still-pending window. */
    killNow: (() => void) | null;
  } | null = null;

  return {
    ensure: async (input: EnsureKodeMcpHttpInput): Promise<KodeMcpHttpHandle> => {
      const key = JSON.stringify([input.binaryPath, input.args]);
      if (current && current.key === key) {
        return current.promise;
      }
      if (current) {
        const previous = current;
        current = null;
        previous.killNow?.();
        void previous.promise
          .then(handle => handle.dispose())
          .catch(() => undefined);
      }
      let killNow: (() => void) | null = null;
      const promise = startOnce(spawnFn, input, kill => {
        killNow = kill;
      });
      current = { key, promise, killNow };
      promise.catch(() => {
        if (current && current.promise === promise) {
          current = null;
        }
      });
      return promise;
    },
    dispose: (): void => {
      if (!current) {
        return;
      }
      const pending = current;
      current = null;
      pending.killNow?.();
      void pending.promise
        .then(handle => handle.dispose())
        .catch(() => undefined);
    }
  };
}
