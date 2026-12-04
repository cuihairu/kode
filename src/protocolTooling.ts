//! PA-007 (todo.md Phase 5) first increment: protocol toolchain detection and status reporting.
//!
//! Duties: probe the Wireshark/TShark host, the KBEngine Wireshark plugin (PA-006's
//! delivery face) and the kode-kbengine CLI (PA-004's delivery face) for install/version status, and render
//! a plain-text report. The collection layer (run) and CLI discovery (findCli) are fully injected, so this module
//! unit-tests without vscode; the parsing rules live in protocolToolingDetect.ts.
//! The detection face would rather report not-detected than guess or throw (a spawn failure = not detected).

import { execFile } from 'child_process';
import * as vscode from 'vscode';
import { discoverNativeBinary } from './backend/nativeBinary';
import { readSchemaState, type SchemaState } from './protocolSchemaSync';

import {
  findKbengineDissector,
  parseCliVersion,
  parseTsharkFolders,
  parseTsharkPlugins,
  parseTsharkVersion,
  parseWiresharkVersion,
  pluginFolderMatchesHost,
  type TsharkPluginEntry,
} from './backend/protocolToolingDetect';

export const PROTOCOL_CHANNEL_NAME = 'KBEngine Protocol Tooling';
export const SHOW_PROTOCOL_STATUS_COMMAND = 'kbengine.protocol.showStatus';

/** The result of one binary invocation; every failure (ENOENT/timeout/non-zero exit) converges to a renderable value. */
export interface RunOutcome {
  code: number;
  stdout: string;
  /** The stderr raw text (for error-face attribution; older consumers never read it, optional). */
  stderr?: string;
}

export type RunBinary = (file: string, args: string[]) => Promise<RunOutcome>;

/**
 * The default spawn: a 5s timeout (detection never wedges the UI); errors
 * (not installed/timeout) converge to empty output, while a non-zero exit
 * still takes stdout (tshark's exit codes differ per subcommand; the parsing
 * face owns that). Convergence codes: process exit code (number) >
 * ENOENT=-1 (not installed) > everything else (timeout etc.) = 1.
 */
export const defaultRunBinary: RunBinary = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 5000 }, (error, stdout, stderr) => {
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

/**
 * Auto-discovers the kode-kbengine CLI (the same shape as
 * kodeCoreGateWiring.discoverKodeServerBinary: the packaged bin first, with
 * source target/debug and target/release as the fallback).
 */
export function discoverKodeCliBinary(
  extensionRoot: string,
  binaryName: string
): string {
  return discoverNativeBinary(extensionRoot, binaryName);
}

/** The collection input for PA-007's first increment (run injected -> tests fully drive it). */
export interface ProtocolToolingDeps {
  run: RunBinary;
  /** The tshark executable name/path (setting kbengine.protocol.tsharkPath, default 'tshark'). */
  tsharkPath: string;
  /** The wireshark GUI name/path (setting kbengine.protocol.wiresharkPath, default 'wireshark'). */
  wiresharkPath: string;
  /** The kode-kbengine CLI path ('' = auto-discover under extensionRoot). */
  cliPath: string;
  extensionRoot: string;
}

export interface ProtocolToolingStatus {
  tsharkPath: string;
  tsharkVersion: string | null;
  wiresharkPath: string;
  /** null = the GUI was not detected (as-is, never guessed). */
  wiresharkVersion: string | null;
  personalPlugins: string | null;
  globalPlugins: string | null;
  /** The KBEngine dissector plugin (null when not installed). */
  plugin: TsharkPluginEntry | null;
  /** The plugin's on-disk version line vs the host's version line; three states true/false/null (unknown). */
  pluginHostMatch: boolean | null;
  /** '' = the CLI was not found (auto-discovery came up empty and nothing is configured). */
  cliPath: string;
  cliVersion: string | null;
}

/** Probes all three sides and assembles the status; one side failing never affects the others (each probe converges independently). */
export async function collectProtocolToolingStatus(
  deps: ProtocolToolingDeps
): Promise<ProtocolToolingStatus> {
  const tshark = await deps.run(deps.tsharkPath, ['-v']);
  const tsharkVersion = parseTsharkVersion(tshark.stdout.split('\n')[0] ?? '');

  const [foldersOut, pluginsOut, gui, cli] = await Promise.all([
    deps.run(deps.tsharkPath, ['-G', 'folders']),
    deps.run(deps.tsharkPath, ['-G', 'plugins']),
    deps.run(deps.wiresharkPath, ['-v']),
    resolveCliPath(deps),
  ]);

  const folders = parseTsharkFolders(foldersOut.stdout);
  const plugin = findKbengineDissector(parseTsharkPlugins(pluginsOut.stdout));
  const cliVersion = cli.path !== '' ? parseCliVersion(cli.outcome.stdout) : null;

  return {
    tsharkPath: deps.tsharkPath,
    tsharkVersion,
    wiresharkPath: deps.wiresharkPath,
    wiresharkVersion: parseWiresharkVersion(gui.stdout.split('\n')[0] ?? ''),
    personalPlugins: folders.personalPlugins,
    globalPlugins: folders.globalPlugins,
    plugin,
    pluginHostMatch:
      plugin !== null && tsharkVersion !== null
        ? pluginFolderMatchesHost(plugin.path, tsharkVersion)
        : null,
    cliPath: cli.path,
    cliVersion,
  };
}

/** CLI path resolution (the setting wins; empty walks target/{debug,release}
 * auto-discovery) + a `--version` probe; reused by PA-007's schema
 * graph-building face. */
export async function resolveCliPath(
  deps: ProtocolToolingDeps
): Promise<{ path: string; outcome: RunOutcome }> {
  const configured = deps.cliPath;
  if (configured !== '') {
    return { path: configured, outcome: await deps.run(configured, ['--version']) };
  }
  const discovered = discoverKodeCliBinary(deps.extensionRoot, 'kode-kbengine');
  if (discovered === '') {
    return { path: '', outcome: { code: -1, stdout: '' } };
  }
  return { path: discovered, outcome: await deps.run(discovered, ['--version']) };
}

/** The plain-text report (zh, same style as the repo's command copy; each
 * line unit-assertable). The schema section is optional (PA-007's fourth
 * increment: the globalStorage kbengine-schema.json status — a version hint
 * + error diagnostics; when not passed the section is not rendered and old
 * call faces are unaffected). */
export function renderProtocolToolingStatus(
  status: ProtocolToolingStatus,
  schema?: SchemaState
): string {
  const lines: string[] = [];
  lines.push('KBEngine 协议工具链检测(PA-007)');
  lines.push(
    `tshark: ${status.tsharkVersion ?? '未检出'} — ${status.tsharkPath}`
  );
  lines.push(
    status.wiresharkVersion === null
      ? `Wireshark GUI: 未检出(${status.wiresharkPath})`
      : `Wireshark GUI: ${status.wiresharkVersion} — ${status.wiresharkPath}`
  );
  lines.push(
    `插件目录(个人): ${status.personalPlugins ?? '未检出'}`,
    `插件目录(全局): ${status.globalPlugins ?? '未检出'}`
  );
  if (status.plugin === null) {
    lines.push('KBEngine Wireshark 插件: 未安装');
  } else {
    lines.push(
      `KBEngine Wireshark 插件: ${status.plugin.name} ${status.plugin.version} — ${status.plugin.path}`
    );
    if (status.tsharkVersion === null) {
      lines.push('宿主版本线核对: 跳过(tshark 版本未检出)');
    } else {
      lines.push(`宿主版本线核对: ${describeHostMatch(status.pluginHostMatch)}`);
    }
  }
  lines.push(
    status.cliPath === ''
      ? 'kode-kbengine CLI: 未发现(target/{debug,release} 自动发现落空且未配置 kbengine.protocol.cliPath)'
      : `kode-kbengine CLI: ${status.cliVersion ?? '版本未知'} — ${status.cliPath}`
  );
  lines.push(
    '兜底:插件未装/版本不匹配时,`kode-kbengine capture analyze` 可直接分析 pcap(零 ABI 耦合,PA-004)。'
  );
  if (schema !== undefined) {
    lines.push('');
    lines.push('KBEngine 协议 Schema(PA-007):');
    if (schema.kind === 'absent') {
      lines.push('状态: 未生成 — 命令 `kbengine.protocol.buildSchema` 可生成,协议文件变更可自动重建(默认开)');
    } else if (schema.kind === 'unreadable') {
      lines.push(`状态: 读取失败 — ${schema.reason}`);
    } else {
      lines.push(`状态: 已生成(globalStorage/kbengine-schema.json)`);
      lines.push(
        `版本: IR v${schema.schemaVersion} · 基线 ${schema.engineBaseline === '' ? '未知' : schema.engineBaseline}`
      );
      lines.push(`规模: 消息 ${schema.messages} · 实体 ${schema.entities}`);
      if (schema.missingEntities.length > 0) {
        lines.push(`缺失实体(entities.xml 注册但 .def 缺失): ${schema.missingEntities.join(', ')}`);
      }
      if (schema.diagnostics.length > 0) {
        lines.push(`构建诊断(${schema.diagnostics.length} 条,SYNTAX-005 同规:坏输入保留为诊断不失败):`);
        for (const diagnostic of schema.diagnostics) {
          lines.push(`  - ${diagnostic}`);
        }
      }
    }
  }
  return lines.join('\n');
}

function describeHostMatch(match: boolean | null): string {
  if (match === true) {
    return '匹配(插件落盘目录版本线 = 宿主版本线)';
  }
  if (match === false) {
    return '不匹配(插件与宿主 Wireshark 版本线不同,宿主不会加载)';
  }
  return '未知(插件路径无 plugins/<maj.min> 形态,无法核对)';
}

/** Reads the current kbengine.protocol.* config (read live every time, the same criteria as the core gate). */
export function readProtocolToolingConfig(extensionRoot: string): ProtocolToolingDeps {
  const config = vscode.workspace.getConfiguration('kbengine');
  return {
    run: defaultRunBinary,
    tsharkPath: config.get<string>('protocol.tsharkPath', 'tshark'),
    wiresharkPath: config.get<string>('protocol.wiresharkPath', 'wireshark'),
    cliPath: config.get<string>('protocol.cliPath', ''),
    extensionRoot,
  };
}

const protocolChannels = new WeakMap<vscode.ExtensionContext, vscode.OutputChannel>();

/** The protocol face's shared output channel (showStatus and PA-007's schema
 * graph-building face share one channel; keyed by context, built once per
 * extension instance; the channel builds lazily — zero activation cost). */
export function ensureProtocolChannel(context: vscode.ExtensionContext): vscode.OutputChannel {
  let channel = protocolChannels.get(context);
  if (!channel) {
    channel = vscode.window.createOutputChannel(PROTOCOL_CHANNEL_NAME);
    context.subscriptions.push(channel);
    protocolChannels.set(context, channel);
  }
  return channel;
}

/**
 * Command wiring: kbengine.protocol.showStatus -> collect -> present in the
 * output channel. The channel builds lazily (a command-triggered face; zero
 * activation cost); every handle goes into context.subscriptions.
 */
export function setupProtocolTooling(context: vscode.ExtensionContext): void {
  const ensureChannel = (): vscode.OutputChannel => ensureProtocolChannel(context);
  const command = vscode.commands.registerCommand(
    SHOW_PROTOCOL_STATUS_COMMAND,
    () => {
      // Returns a promise: the caller (vscode/fake) can await until rendering completes.
      return collectProtocolToolingStatus(
        readProtocolToolingConfig(context.extensionUri.fsPath)
      ).then(async (status) => {
        // PA-007's fourth increment: the Schema status section (a version hint + error diagnostics); a read-file failure
        // converges to absent/unreadable and never affects the binary-probe section's rendering.
        const schema = await readSchemaState(context.globalStorageUri?.fsPath ?? '');
        const output = ensureChannel();
        output.clear();
        output.appendLine(renderProtocolToolingStatus(status, schema));
        output.show(true);
      });
    }
  );
  context.subscriptions.push(command);
}
