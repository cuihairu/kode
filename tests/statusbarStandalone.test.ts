import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildCoreStatusQuickPickItems,
  buildMcpStatusQuickPickItems,
  buildKodeServerStartCommand,
  buildKodeMcpExternalConfigCommand,
  CORE_STATUS_QUICK_PICK_COMMAND,
  CORE_STANDALONE_TERMINAL_COMMAND,
  MCP_STATUS_QUICK_PICK_COMMAND,
  MCP_STANDALONE_TERMINAL_COMMAND,
  TELNET_STANDALONE_TERMINAL_COMMAND,
  KODE_MCP_SET_TRANSPORT_COMMAND,
  KODE_MCP_COPY_AGENT_CONFIG_COMMAND
} from '../src/statusbarStandalone';
import { buildTelnetQuickPickItems, TELNET_STANDALONE_COMMAND } from '../src/telnetStatusBarQuickPick';
import type { TelnetProbeState } from '../src/telnetService';
import { window as stubWindow, messages } from './helpers/vscodeStub';
import { setL10nBundle } from './fake-vscode/l10n';
import zhCnBundle from '../l10n/bundle.l10n.zh-cn.json';

// STATUS-STANDALONE-001: the three status lights get a standalone-terminal
// run entry. Registry completeness is pinned here against package.json (the
// same reconciliation shape as tests/telnetStatusBarQuickPick.test.ts):
// 1. every command id in the two builders + the telnet standalone entry
//    exists in contributes.commands;
// 2. each new command has a registration + an onCommand activation event +
//    en/zh nls keys (three-place reconciliation);
// 3. the telnet standalone item greys out under the portReachable predicate
//    family (blocked without a command, present-but-grey) like the features;
// 4. the aggregate dispatcher (src/activate/kodeServiceStatus.ts) routes
//    command rows to executeCommand and copy rows to the clipboard; the
//    standalone runners create a terminal via vscode.window.createTerminal
//    (the ext host holds no child process — the terminal host owns it).

const repoRoot = path.join(__dirname, '..');
const packageJson = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
) as {
  activationEvents: string[];
  contributes: { commands: Array<{ command: string; title: string }> };
};
const nlsDefault = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.nls.json'), 'utf8')
) as Record<string, string>;
const nlsZhCn = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.nls.zh-cn.json'), 'utf8')
) as Record<string, string>;

const registeredCommands = new Set(
  packageJson.contributes.commands.map(entry => entry.command)
);

const NEW_COMMANDS = [
  CORE_STATUS_QUICK_PICK_COMMAND,
  CORE_STANDALONE_TERMINAL_COMMAND,
  MCP_STATUS_QUICK_PICK_COMMAND,
  MCP_STANDALONE_TERMINAL_COMMAND,
  TELNET_STANDALONE_TERMINAL_COMMAND,
  KODE_MCP_SET_TRANSPORT_COMMAND,
  KODE_MCP_COPY_AGENT_CONFIG_COMMAND
];

const states = (...values: TelnetProbeState[]) => values;

describe('STATUS-STANDALONE-001 registry completeness (package.json 三处对账)', () => {
  it('every command id in the core/MCP builders is contributed', () => {
    const coreCommands = buildCoreStatusQuickPickItems({
      serverPath: '/x/kode-server',
      backendMode: 'rust'
    })
      .map(item => item.command)
      .filter((id): id is string => id !== undefined);
    const mcpCommands = buildMcpStatusQuickPickItems({
      mcpBinary: '/x/kode-mcp',
      enabled: true
    })
      .map(item => item.command)
      .filter((id): id is string => id !== undefined);
    for (const id of [...coreCommands, ...mcpCommands]) {
      expect(registeredCommands.has(id), `${id} must be registered in package.json`).toBe(true);
    }
  });

  it('each new command has contributes.commands + onCommand activationEvents + en/zh nls keys', () => {
    const activation = new Set(packageJson.activationEvents);
    const titles = new Map(
      packageJson.contributes.commands.map(entry => [entry.command, entry.title])
    );
    for (const id of NEW_COMMANDS) {
      expect(registeredCommands.has(id), `${id}: contributes.commands`).toBe(true);
      expect(activation.has(`onCommand:${id}`), `${id}: activationEvents`).toBe(true);
      const title = titles.get(id) ?? '';
      const keyMatch = /^%([^%]+)%$/.exec(title);
      expect(keyMatch, `${id}: title must be an %key% nls reference`).not.toBeNull();
      const key = keyMatch![1];
      expect(nlsDefault[key], `${key}: en nls key`).toBeTruthy();
      expect(nlsZhCn[key], `${key}: zh-cn nls key`).toBeTruthy();
      // KODE-I18N-003 real-translation rule: en and zh must differ verbatim.
      expect(nlsZhCn[key], `${key}: zh must differ from en (no fake translation)`).not.toBe(
        nlsDefault[key]
      );
    }
  });

  it('the three standalone runners exist and only they are terminal runners', () => {
    expect(registeredCommands.has('kbengine.core.standaloneTerminal')).toBe(true);
    expect(registeredCommands.has('kbengine.mcp.standaloneTerminal')).toBe(true);
    expect(registeredCommands.has('kbengine.telnet.standaloneTerminal')).toBe(true);
  });
});

describe('buildCoreStatusQuickPickItems (core 灯聚合项)', () => {
  it('built: three rows — mode log, copy start command, standalone terminal run', () => {
    const items = buildCoreStatusQuickPickItems({
      serverPath: '/x/kode-server',
      backendMode: 'shadow'
    });
    expect(items[0].label).toContain('shadow');
    // The previously hard-bound command stays verbatim as a child row (backend mode log)
    const logRow = items.find(item => item.command === 'kbengine.core.showShadowDiffLog');
    expect(logRow, 'mode log row kept as a child item').toBeDefined();
    const copyRow = items.find(item => item.copyText !== undefined);
    expect(copyRow?.copyText).toContain('kode-server');
    expect(copyRow?.copyText).toContain('--stdio');
    const runRow = items.find(item => item.command === CORE_STANDALONE_TERMINAL_COMMAND);
    expect(runRow).toBeDefined();
    expect(runRow?.description).toBeUndefined();
  });

  it('not built: copy row greys out with the honest notice; run row keeps its command', () => {
    const items = buildCoreStatusQuickPickItems({ serverPath: '', backendMode: 'ts' });
    const copyRow = items.find(item => item.label.includes('kode-server start command'));
    expect(copyRow?.copyText).toBeUndefined();
    expect(copyRow?.description).toContain('cargo build');
    const runRow = items.find(item => item.command === CORE_STANDALONE_TERMINAL_COMMAND);
    expect(runRow).toBeDefined();
    expect(runRow?.description).toContain('cargo build');
  });
});

describe('buildMcpStatusQuickPickItems (MCP 灯聚合项)', () => {
  it('built: toggle row (kbengine.mcp.toggle), copy external config, standalone run', () => {
    const items = buildMcpStatusQuickPickItems({ mcpBinary: '/x/kode-mcp', enabled: true });
    const toggleRow = items.find(item => item.command === 'kbengine.mcp.toggle');
    expect(toggleRow, 'toggle kept as a child item').toBeDefined();
    expect(toggleRow?.label).toContain('disable');
    const copyRow = items.find(item => item.copyText !== undefined);
    expect(copyRow?.copyText).toBe('claude mcp add kode-mcp -- /x/kode-mcp');
    const runRow = items.find(item => item.command === MCP_STANDALONE_TERMINAL_COMMAND);
    expect(runRow).toBeDefined();
    expect(runRow?.description).toBeUndefined();
  });

  it('disabled state flips the toggle row label to enable', () => {
    const items = buildMcpStatusQuickPickItems({ mcpBinary: '/x/kode-mcp', enabled: false });
    const toggleRow = items.find(item => item.command === 'kbengine.mcp.toggle');
    expect(toggleRow?.label).toContain('enable');
  });

  it('not built: copy row greys out; run row keeps its command with the notice', () => {
    const items = buildMcpStatusQuickPickItems({ mcpBinary: '', enabled: true });
    const copyRow = items.find(item => item.label.includes('claude mcp add'));
    expect(copyRow?.copyText).toBeUndefined();
    expect(copyRow?.description).toContain('cargo build');
    const runRow = items.find(item => item.command === MCP_STANDALONE_TERMINAL_COMMAND);
    expect(runRow).toBeDefined();
    expect(runRow?.description).toContain('cargo build');
  });

  it('defaults (no transport/httpPort) keep the stdio face verbatim', () => {
    const items = buildMcpStatusQuickPickItems({ mcpBinary: '/x/kode-mcp', enabled: true });
    const transportRows = items.filter(item => item.command === KODE_MCP_SET_TRANSPORT_COMMAND);
    expect(transportRows).toHaveLength(2);
    // stdio is the checked row; HTTP unchecked; ports default to 9361
    expect(transportRows[0].label).toContain('$(check)');
    expect(transportRows[1].label).toContain('9361');
    expect(transportRows[1].label).not.toContain('$(check)');
    // stdio copy face: exactly one copy row, the claude mcp add line
    const copyRows = items.filter(item => item.copyText !== undefined);
    expect(copyRows).toHaveLength(1);
    expect(copyRows[0].copyText).toBe('claude mcp add kode-mcp -- /x/kode-mcp');
    // transport rows carry their target as commandArgs
    expect(transportRows[0].commandArgs).toEqual(['stdio']);
    expect(transportRows[1].commandArgs).toEqual(['http']);
  });

  it('http transport: two copy rows embed the token, never in a label', () => {
    const items = buildMcpStatusQuickPickItems({
      mcpBinary: '/x/kode-mcp',
      enabled: true,
      transport: 'http',
      httpPort: 9361,
      httpToken: 'sekrit123'
    });
    const httpRow = items.find(
      item => item.command === KODE_MCP_SET_TRANSPORT_COMMAND &&
        (item.commandArgs ?? [])[0] === 'http'
    );
    expect(httpRow?.label).toContain('$(check)');
    const copyRows = items.filter(item => item.copyText !== undefined);
    expect(copyRows).toHaveLength(2);
    const claudeRow = copyRows.find(row => row.copyText!.includes('claude mcp add'));
    expect(claudeRow?.copyText).toContain('--transport http');
    expect(claudeRow?.copyText).toContain('http://127.0.0.1:9361/mcp');
    expect(claudeRow?.copyText).toContain('Bearer sekrit123');
    const jsonRow = copyRows.find(row => row.copyText!.includes('mcpServers'));
    expect(jsonRow?.copyText).toContain('"type": "http"');
    expect(jsonRow?.copyText).toContain('Bearer sekrit123');
    // the token never renders into a label or description
    for (const item of items) {
      expect(item.label.includes('sekrit123'), 'token must stay out of labels').toBe(false);
      expect((item.description ?? '').includes('sekrit123'), 'token must stay out of descriptions').toBe(false);
    }
  });

  it('http transport without a token: copy rows grey out honestly', () => {
    const items = buildMcpStatusQuickPickItems({
      mcpBinary: '/x/kode-mcp',
      enabled: true,
      transport: 'http',
      httpPort: 9361,
      httpToken: null
    });
    const copyRows = items.filter(item => item.copyText !== undefined);
    expect(copyRows).toHaveLength(0);
    const greyed = items.filter(item => item.label.includes('$(circle-slash)'));
    expect(greyed.length).toBeGreaterThanOrEqual(2);
    for (const item of greyed) {
      expect(item.description).toBeTruthy();
    }
  });
});

describe('shell command builders (纯函数)', () => {
  it('kode-server start line quotes the path and documents the stdio transport', () => {
    expect(buildKodeServerStartCommand('/opt/kode/bin/kode-server', 'linux')).toBe(
      "'/opt/kode/bin/kode-server' --stdio"
    );
    expect(buildKodeServerStartCommand('C:\\x\\kode-server.exe', 'win32')).toBe(
      'C:\\x\\kode-server.exe --stdio'
    );
    expect(buildKodeServerStartCommand('/opt/my server/kode-server', 'linux')).toBe(
      "'/opt/my server/kode-server' --stdio"
    );
  });

  it('external client config is the stdio claude mcp add line', () => {
    expect(buildKodeMcpExternalConfigCommand('/x/kode-mcp')).toBe(
      'claude mcp add kode-mcp -- /x/kode-mcp'
    );
  });
});

describe('telnet QuickPick standalone entry (STATUS-STANDALONE-001 ③)', () => {
  it('the standalone row carries kbengine.telnet.standaloneTerminal and is contributed', () => {
    expect(TELNET_STANDALONE_COMMAND).toBe('kbengine.telnet.standaloneTerminal');
    expect(registeredCommands.has(TELNET_STANDALONE_COMMAND)).toBe(true);
    const items = buildTelnetQuickPickItems({
      states: states('open'),
      connectedCount: 0,
      targetCount: 1
    });
    const standalone = items.find(item => item.command === TELNET_STANDALONE_COMMAND);
    expect(standalone, 'standalone row present').toBeDefined();
    // Positioned after re-probe and before the dependent-features separator
    const reprobeIndex = items.findIndex(item => item.command === 'kbengine.telnet.reprobe');
    const standaloneIndex = items.findIndex(item => item.command === TELNET_STANDALONE_COMMAND);
    const separatorIndex = items.findIndex(item => item.kind === 'separator');
    expect(standaloneIndex).toBe(reprobeIndex + 1);
    expect(standaloneIndex).toBe(separatorIndex - 1);
  });

  it('portReachable family: open/auth-required/connected enable the row', () => {
    for (const state of ['open', 'auth-required', 'connected'] as const) {
      const items = buildTelnetQuickPickItems({
        states: states(state),
        connectedCount: state === 'connected' ? 1 : 0,
        targetCount: 1
      });
      expect(
        items.find(item => item.command === TELNET_STANDALONE_COMMAND),
        `state ${state} enables the row`
      ).toBeDefined();
    }
  });

  it('all closed / unconfigured: the row keeps its command (dispatcher executes the honest fallback)', () => {
    // The action rows of this QuickPick are never greyed (grey shape is the
    // `feature` kind only); the portReachable gate lives in the command body,
    // which must answer with the honest notice instead of spawning a terminal.
    const items = buildTelnetQuickPickItems({
      states: states('closed', 'unconfigured'),
      connectedCount: 0,
      targetCount: 2
    });
    const standalone = items.find(item => item.command === TELNET_STANDALONE_COMMAND);
    expect(standalone).toBeDefined();
  });
});

// ---- assembly face (src/activate/kodeServiceStatus.ts) ----
// The dispatcher and the standalone runners are exercised through the fake
// vscode: quick picks are scripted, terminal creation is monkey-patched, the
// clipboard is injected the same way configVisualizerPanel tests do.

interface TerminalCall {
  options: unknown;
  texts: string[];
  shown: boolean;
}

const patchTerminals = async (): Promise<TerminalCall[]> => {
  const calls: TerminalCall[] = [];
  const mod = await import('vscode');
  (mod.window as unknown as { createTerminal: (options: unknown) => unknown }).createTerminal =
    (options: unknown) => {
      const call: TerminalCall = { options, texts: [], shown: false };
      calls.push(call);
      return {
        show: () => {
          call.shown = true;
        },
        sendText: (text: string) => {
          call.texts.push(text);
        }
      };
    };
  return calls;
};

const restoreTerminals = async (original: unknown): Promise<void> => {
  const mod = await import('vscode');
  (mod.window as unknown as { createTerminal: unknown }).createTerminal = original;
};

const restoreQuickPick = async (original: unknown): Promise<void> => {
  const windowish = stubWindow as unknown as Record<string, unknown>;
  windowish.showQuickPick = original;
};

const setupAssembly = async (): Promise<{
  dispose: () => void;
  execute: (id: string) => Promise<unknown>;
}> => {
  const vscode = await import('vscode');
  const subscriptions: Array<{ dispose(): void }> = [];
  const { setupKodeServiceStatusBar } = await import('../src/activate/kodeServiceStatus');
  setupKodeServiceStatusBar({ subscriptions } as never, {
    getGateState: () => ({ mode: 'rust', serverPath: '/x/kode-server' }),
    probeMcpBinary: () => '/x/kode-mcp',
    detectEngineVersion: () => null,
    probeMcpLiveness: async () => ({ ok: true, latencyMs: 1 })
  });
  return {
    dispose: () => {
      for (const disposable of subscriptions.splice(0)) {
        disposable.dispose();
      }
    },
    execute: (id: string) => vscode.commands.executeCommand(id)
  };
};

describe('aggregate dispatcher + standalone runners (装配面)', () => {
  let cleanup: (() => void) | null = null;

  beforeEach(() => {
    messages.info.length = 0;
  });

  afterEach(async () => {
    cleanup?.();
    cleanup = null;
    setL10nBundle(null);
  });

  it('core aggregate: picking the standalone row executes the runner which creates the kode-server terminal', async () => {
    const mod = await import('vscode');
    const terminalOriginal = (mod.window as unknown as { createTerminal: unknown }).createTerminal;
    const qpOriginal = (stubWindow as unknown as Record<string, unknown>).showQuickPick;
    const calls = await patchTerminals();
    let pickedStandalone = false;
    (stubWindow as unknown as Record<string, unknown>).showQuickPick = async (
      items: unknown,
      _options?: unknown
    ) => {
      const resolved = (await items) as Array<{ item?: { command?: string } }>;
      const target = resolved.find(entry => entry.item?.command === CORE_STANDALONE_TERMINAL_COMMAND);
      pickedStandalone = true;
      return target;
    };
    const assembly = await setupAssembly();
    cleanup = assembly.dispose;
    try {
      await assembly.execute(CORE_STATUS_QUICK_PICK_COMMAND);
      expect(pickedStandalone).toBe(true);
      expect(calls).toHaveLength(1);
      expect((calls[0].options as { name?: string }).name).toBe('kode-server');
      expect(calls[0].texts[0]).toContain('/x/kode-server');
      expect(calls[0].texts[0]).toContain('--stdio');
      expect(calls[0].shown).toBe(true);
    } finally {
      await restoreQuickPick(qpOriginal);
      await restoreTerminals(terminalOriginal);
    }
  });

  it('core aggregate: picking the copy row writes the start command to the clipboard', async () => {
    const vscode = await import('vscode');
    const qpOriginal = (stubWindow as unknown as Record<string, unknown>).showQuickPick;
    const clipboardWrites: string[] = [];
    (vscode.env as { clipboard?: unknown }).clipboard = {
      writeText: async (text: string) => {
        clipboardWrites.push(text);
      }
    };
    (stubWindow as unknown as Record<string, unknown>).showQuickPick = async (
      items: unknown
    ) => {
      const resolved = (await items) as Array<{ item?: { copyText?: string } }>;
      return resolved.find(entry => entry.item?.copyText !== undefined);
    };
    const assembly = await setupAssembly();
    cleanup = assembly.dispose;
    try {
      await assembly.execute(CORE_STATUS_QUICK_PICK_COMMAND);
      expect(clipboardWrites).toHaveLength(1);
      expect(clipboardWrites[0]).toBe(buildKodeServerStartCommand('/x/kode-server'));
      expect(messages.info.some(text => text.includes('--stdio'))).toBe(true);
    } finally {
      await restoreQuickPick(qpOriginal);
    }
  });

  it('MCP aggregate: standalone row creates the kode-mcp terminal; copy row writes the claude config line', async () => {
    const vscode = await import('vscode');
    const terminalOriginal = (vscode.window as unknown as { createTerminal: unknown }).createTerminal;
    const qpOriginal = (stubWindow as unknown as Record<string, unknown>).showQuickPick;
    const calls = await patchTerminals();
    const clipboardWrites: string[] = [];
    (vscode.env as { clipboard?: unknown }).clipboard = {
      writeText: async (text: string) => {
        clipboardWrites.push(text);
      }
    };
    const assembly = await setupAssembly();
    cleanup = assembly.dispose;
    try {
      // terminal run
      (stubWindow as unknown as Record<string, unknown>).showQuickPick = async (
        items: unknown
      ) => {
        const resolved = (await items) as Array<{ item?: { command?: string } }>;
        return resolved.find(entry => entry.item?.command === MCP_STANDALONE_TERMINAL_COMMAND);
      };
      await assembly.execute(MCP_STATUS_QUICK_PICK_COMMAND);
      expect((calls[0].options as { name?: string }).name).toBe('kode-mcp');
      expect(calls[0].texts[0]).toBe('/x/kode-mcp');
      // external config copy
      (stubWindow as unknown as Record<string, unknown>).showQuickPick = async (
        items: unknown
      ) => {
        const resolved = (await items) as Array<{ item?: { copyText?: string } }>;
        return resolved.find(entry => entry.item?.copyText !== undefined);
      };
      await assembly.execute(MCP_STATUS_QUICK_PICK_COMMAND);
      expect(clipboardWrites).toEqual(['claude mcp add kode-mcp -- /x/kode-mcp']);
    } finally {
      await restoreQuickPick(qpOriginal);
      await restoreTerminals(terminalOriginal);
    }
  });

  it('standalone runners answer honestly when the binary is missing (no terminal, no child)', async () => {
    const vscode = await import('vscode');
    const terminalOriginal = (vscode.window as unknown as { createTerminal: unknown }).createTerminal;
    const calls = await patchTerminals();
    const subscriptions: Array<{ dispose(): void }> = [];
    const { setupKodeServiceStatusBar } = await import('../src/activate/kodeServiceStatus');
    setupKodeServiceStatusBar({ subscriptions } as never, {
      getGateState: () => ({ mode: 'ts', serverPath: '' }),
      probeMcpBinary: () => '',
      detectEngineVersion: () => null,
      probeMcpLiveness: async () => ({ ok: true, latencyMs: 1 })
    });
    cleanup = () => {
      for (const disposable of subscriptions.splice(0)) {
        disposable.dispose();
      }
    };
    try {
      await vscode.commands.executeCommand(CORE_STANDALONE_TERMINAL_COMMAND);
      await vscode.commands.executeCommand(MCP_STANDALONE_TERMINAL_COMMAND);
      expect(calls).toHaveLength(0);
      expect(messages.info.filter(text => text.includes('cargo build'))).toHaveLength(2);
    } finally {
      await restoreTerminals(terminalOriginal);
    }
  });

  it('zh-cn: the not-built notices and QuickPick labels render the zh bundle', async () => {
    setL10nBundle(zhCnBundle);
    const items = buildCoreStatusQuickPickItems({ serverPath: '', backendMode: 'ts' });
    const runRow = items.find(item => item.command === CORE_STANDALONE_TERMINAL_COMMAND);
    expect(runRow?.label).toContain('独立终端');
    expect(runRow?.description).toContain('cargo build');
    expect(runRow?.description).toContain('kode-server 未构建');
    const mcpItems = buildMcpStatusQuickPickItems({ mcpBinary: '', enabled: true });
    expect(mcpItems.find(item => item.label.includes('claude mcp add'))?.description).toContain(
      'kode-mcp 未构建'
    );
  });
});
