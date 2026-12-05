/**
 * Shared short-lived telnet python-session core (MEMTRACE-001): the
 * connect-:python-send-disconnect choreography autoDebugpy pioneered,
 * extracted so the memory-tracing injector reuses the exact same session
 * shape instead of copy-pasting it. One run builds a short-lived client
 * (never touching the panel's persistent telnet session), waits for the
 * prompt, switches to the :python layer (engine telnet_handler.cpp :python),
 * sends each command and waits for the python prompt to come back (the
 * engine runs each line via Script::run_simpleString -> PyRun_String with
 * Py_single_input in the __main__ dict, so state persists across commands
 * AND across sessions — a stored global outlives the connection), then
 * disconnects. A Traceback in the output fails the run; any step timing out
 * or being rejected honestly returns failed, never throws.
 */

import type { TelnetClientEvents } from './telnetClient';

/** Short-lived client face (default KBEngineTelnetClient; tests may swap in a recording one) */
export interface PythonSessionClient {
  sendCommand(command: string): boolean;
  disconnect(): void;
}

export type PythonSessionClientFactory = (options: {
  host: string;
  port: number;
  password?: string;
  events: TelnetClientEvents;
}) => PythonSessionClient;

/** One command to run in the python layer, with the wait label used in its timeout failure text */
export interface TelnetPythonStep {
  command: string;
  /**
   * The wait label woven into this step's timeout failure text (the receipt
   * reads `wait <label> timed out`); defaults to the plain command-receipt
   * label. The wire strings themselves stay zh (user-facing).
   */
  label?: string;
}

export interface TelnetPythonSessionDeps {
  createClient?: PythonSessionClientFactory;
  /** Per-step wait cap in ms (default 8000; tests may shrink it to milliseconds) */
  stepTimeoutMs?: number;
  /** setTimeout/clearTimeout injection (default real timers) */
  schedule?: (ms: number) => Promise<void>;
}

export type TelnetPythonSessionStatus = 'ran' | 'failed';

export interface TelnetPythonSessionResult {
  status: TelnetPythonSessionStatus;
  detail: string;
  /** All sanitized server text seen during the run (banner, receipts, prompt tokens) */
  output: string;
}

/** Count python-prompt tokens in accumulated text (each receipt ends with one) */
function countPythonPrompts(text: string): number {
  return (text.match(/>\s*>\s*>/g) ?? []).length;
}

/** Last three lines of a chunk (the Traceback tail the failure detail carries) */
function tailLines(text: string): string {
  return text.trim().split(/\r?\n/).slice(-3).join(' ');
}

/**
 * Run the given steps in one short-lived python-layer telnet session.
 * Readiness verdict: the client state advances via onData (prompt detection
 * lives inside telnetClient); here "the root prompt has appeared" is the
 * readiness face, then `:python` switches layers idempotently (the engine's
 * default_layer is python already; switching from the root layer works too —
 * when already in the python layer the engine resets layer state once).
 */
export async function runTelnetPythonSession(
  target: { host: string; port: number; password?: string },
  steps: readonly TelnetPythonStep[],
  deps: TelnetPythonSessionDeps = {}
): Promise<TelnetPythonSessionResult> {
  const stepTimeoutMs = deps.stepTimeoutMs ?? 8000;
  const schedule = deps.schedule ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const createClient = deps.createClient;
  let settled = false;
  let accumulated = '';
  let sawRootPrompt = false;
  let promptCount = 0;
  let failure: string | null = null;
  let client: PythonSessionClient | null = null;
  const events = {
    onStateChange: (state: string) => {
      if (state === 'auth-rejected') {
        failure = 'telnet 密码被拒';
      }
    },
    onData: (text: string) => {
      accumulated += text;
      if (!sawRootPrompt && /\[[^\]]+@[^\]]+ ~\]/.test(accumulated)) {
        sawRootPrompt = true;
      }
      promptCount = countPythonPrompts(accumulated);
      if (promptCount > 0 && /Traceback/.test(text)) {
        failure = `python 层报错: ${tailLines(text)}`;
      }
    }
  };
  const waitUntil = async (predicate: () => boolean, what: string): Promise<boolean> => {
    const deadline = Date.now() + stepTimeoutMs;
    while (!predicate()) {
      if (failure !== null) {
        return false;
      }
      if (Date.now() >= deadline) {
        failure = `等待${what}超时`;
        return false;
      }
      await schedule(50);
    }
    return true;
  };
  try {
    if (createClient) {
      client = createClient({ host: target.host, port: target.port, password: target.password || undefined, events });
    } else {
      // Default factory: build the real client here so this module keeps no
      // runtime import of the socket face (tests inject recording clients)
      const { KBEngineTelnetClient } = await import('./telnetClient');
      client = new KBEngineTelnetClient({
        host: target.host,
        port: target.port,
        password: target.password || undefined,
        events
      }) as unknown as PythonSessionClient;
    }
    // KBEngineTelnetClient has no start call other than connect(); the factory face stays conservatively compatible
    (client as { connect?: () => void }).connect?.();
    if (!(await waitUntil(() => sawRootPrompt || promptCount > 0, 'telnet 提示符'))) {
      return { status: 'failed', detail: failure ?? '连接未就绪', output: accumulated };
    }
    // The default layer already is python (kbengine_defaults default_layer), but the root layer must
    // also work: :python switches layers idempotently
    if (promptCount === 0) {
      client.sendCommand(':python');
      if (!(await waitUntil(() => promptCount > 0, ':python 层提示符'))) {
        return { status: 'failed', detail: failure ?? ':python 切层未就绪', output: accumulated };
      }
    }
    for (const step of steps) {
      const before = promptCount;
      client.sendCommand(step.command);
      if (!(await waitUntil(() => promptCount > before, `${step.label ?? '命令'}回执提示符`))) {
        return {
          status: 'failed',
          detail: failure ?? `${step.label ?? '命令'}无回执`,
          output: accumulated
        };
      }
    }
    if (failure !== null) {
      return { status: 'failed', detail: failure, output: accumulated };
    }
    settled = true;
    return { status: 'ran', detail: `${steps.length} command(s) ran`, output: accumulated };
  } finally {
    void settled;
    client?.disconnect();
  }
}
