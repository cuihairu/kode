//! PA-007 third increment: one-click open PCAP (Wireshark GUI) and run TShark (kode-kbengine
//! capture analyze, tshark zero ABI face) (todo PA-007).
//!
//! Division of labour with the detection face (protocolTooling defaultRunBinary 5s timeout): GUI opening cannot
//! wear the 5s timeout (the timeout would kill the just-started GUI), and 5s is not enough for capture analysis on a large pcap --
//! this module brings its own runner factory (no timeout on the open face, long timeout on the analyze face); detection-face semantics untouched.
//!
//! Honest boundary:
//! - dialog cancelled = nothing happens (no process started, no notification);
//! - Wireshark GUI not detected / start failure honestly warned (a visible GUI is itself the success feedback, success
//!   sends no notification); the start record lands on the "KBEngine Protocol Tooling" channel;
//! - CLI not detected / probe failure / analysis failure honestly warned and attributed (stderr -> stdout -> exit code),
//!   the report's raw text lands on the channel -- no summary, no beautification; whatever the CLI reports is what the user sees.

import { execFile } from 'child_process';
import * as vscode from 'vscode';
import {
  ensureProtocolChannel,
  readProtocolToolingConfig,
  resolveCliPath,
  type ProtocolToolingDeps,
  type RunBinary
} from './protocolTooling';

export const OPEN_PCAP_COMMAND = 'kbengine.protocol.openPcap';
export const ANALYZE_PCAP_COMMAND = 'kbengine.protocol.analyzePcap';
/** Capture file dialog filter (pcap/pcapng/cap; all three readable by Wireshark). */
const PCAP_FILE_FILTER = { 'Packet capture': ['pcap', 'pcapng', 'cap'] };
/** Long timeout of the analysis face in ms (explicitly user-initiated, large pcap + tshark two hops; the detection face's 5s does not apply). */
const ANALYZE_TIMEOUT_MS = 120_000;

/**
 * runner factory: same convergence semantics as defaultRunBinary (exit code > ENOENT = -1 > others = 1),
 * timeout adjustable; timeoutMs default = no timeout passed (GUI opening must not be killed by a timeout).
 */
export function createPcapRunBinary(timeoutMs?: number): RunBinary {
  return (file, args) =>
    new Promise((resolve) => {
      const options = timeoutMs === undefined ? {} : { timeout: timeoutMs };
      execFile(file, args, options, (error, stdout, stderr) => {
        if (error) {
          const err = error as NodeJS.ErrnoException;
          const code =
            typeof err.code === 'number' ? err.code : err.code === 'ENOENT' ? -1 : 1;
          resolve({
            code,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : ''
          });
          return;
        }
        resolve({
          code: 0,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : ''
        });
      });
    });
}

/** File selection (injection point; default opens the dialog, single capture file). */
export type PickPcap = () => Thenable<readonly vscode.Uri[] | undefined>;

const defaultPickPcap: PickPcap = () =>
  vscode.window.showOpenDialog({
    title: '选择抓包文件(PCAP)',
    canSelectMany: false,
    filters: PCAP_FILE_FILTER
  });

/** One-click open PCAP: dialog -> Wireshark GUI started (no timeout). Start failure (not detected /
 * non-zero) honestly warned; a GUI opening normally sends no notification (visible = feedback), the start record lands on the channel. */
export async function runOpenPcap(
  deps: ProtocolToolingDeps,
  pickFiles: PickPcap,
  run: RunBinary,
  log: (line: string) => void
): Promise<void> {
  const picked = await pickFiles();
  const file = picked?.[0]?.fsPath;
  if (!file) {
    return; // cancelled: zero action, no process started, no notification
  }
  log(`[pcap] launching ${deps.wiresharkPath} ${file}`);
  void run(deps.wiresharkPath, [file]).then((outcome) => {
    if (outcome.code !== 0) {
      const reason =
        outcome.code === -1
          ? `Wireshark 未检出(${deps.wiresharkPath};可用 kbengine.protocol.wiresharkPath 指向 GUI 可执行)`
          : `Wireshark 启动失败(code ${outcome.code}):${firstLine(outcome.stderr || outcome.stdout)}`;
      log(`[pcap] open failed: ${reason}`);
      void vscode.window.showWarningMessage(`KBEngine 协议 PCAP 未打开:${reason}`);
    }
  });
}

/** Run TShark (same CLI source): dialog -> kode-kbengine capture analyze (--tshark
 * uses the configured path) -> the report's raw text lands on the channel. CLI not detected / failure honestly warned and attributed. */
export async function runAnalyzePcap(
  deps: ProtocolToolingDeps,
  pickFiles: PickPcap,
  run: RunBinary,
  log: (line: string) => void
): Promise<void> {
  const picked = await pickFiles();
  const file = picked?.[0]?.fsPath;
  if (!file) {
    return; // cancelled: zero action, no process started, no notification
  }
  const cli = await resolveCliPath(deps);
  if (cli.path === '') {
    const reason = 'kode-kbengine CLI 未检出(未配置且 target/{debug,release} 自动发现落空)';
    log(`[pcap] analyze unavailable: ${reason}`);
    void vscode.window.showWarningMessage(`KBEngine 协议分析未执行:${reason}`);
    return;
  }
  if (cli.outcome.code !== 0) {
    const reason = `kode-kbengine CLI 探测失败(code ${cli.outcome.code}):${firstLine(cli.outcome.stderr ?? cli.outcome.stdout)}`;
    log(`[pcap] analyze unavailable: ${reason}`);
    void vscode.window.showWarningMessage(`KBEngine 协议分析未执行:${reason}`);
    return;
  }
  log(`[pcap] analyzing ${file} via ${cli.path} (tshark: ${deps.tsharkPath})`);
  const outcome = await run(cli.path, [
    'capture',
    'analyze',
    '--pcap',
    file,
    '--tshark',
    deps.tsharkPath
  ]);
  if (outcome.stdout.trim() !== '') {
    log(outcome.stdout.trimEnd());
  }
  if (outcome.code === 0) {
    log(`[pcap] analyze ok: ${file}`);
    return;
  }
  const reason =
    outcome.code === -1
      ? `kode-kbengine CLI 未检出(${cli.path} 不可执行)`
      : `分析失败(code ${outcome.code}):${firstLine(outcome.stderr || outcome.stdout) || '无输出'}`;
  log(`[pcap] analyze failed: ${reason}`);
  void vscode.window.showErrorMessage(`KBEngine 协议分析失败:${reason}`);
}

/** Assembly entry: both commands into context.subscriptions; the channel fetched lazily (built only on the command trigger face,
 * the same zero-cost activation face as showStatus). The run binary comes from the factory (no timeout for open / long timeout for
 * analyze), tests inject pickFiles to drive the dialog face. */
export function setupProtocolPcapActions(
  context: vscode.ExtensionContext,
  opts: { pickFiles?: PickPcap; analyzeTimeoutMs?: number } = {}
): void {
  const channel = (): vscode.OutputChannel => ensureProtocolChannel(context);
  const deps = (): ProtocolToolingDeps => readProtocolToolingConfig(context.extensionUri.fsPath);
  const pickFiles = opts.pickFiles ?? defaultPickPcap;
  const log = (line: string): void => channel().appendLine(line);

  const open = vscode.commands.registerCommand(OPEN_PCAP_COMMAND, async () => {
    await runOpenPcap(deps(), pickFiles, createPcapRunBinary(), log);
  });
  const analyze = vscode.commands.registerCommand(ANALYZE_PCAP_COMMAND, async () => {
    await runAnalyzePcap(
      deps(),
      pickFiles,
      createPcapRunBinary(opts.analyzeTimeoutMs ?? ANALYZE_TIMEOUT_MS),
      log
    );
  });
  context.subscriptions.push(open, analyze);
}

// ---------------------------------------------------------------- text utils

function firstLine(text: string): string {
  return text.split('\n')[0] ?? '';
}
