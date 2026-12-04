// SRC-001 L9: the console layer (a KODE-ARCH-002 pure move). The region holds KB-GC-001
// guiconsole phase one's three faces: the machined discovery shared-chain hub, the live log tail (702 register ->
// a 65501 long connection streaming into Output), and the component status panel (load/alive, abnormal red); the two faces share
// one hub and never build two chains. The assembly order is kept by the composition root's call site; the registration face pushes straight into
// context.subscriptions (destroy ownership unchanged); the region depends only on context and module imports,
// consumes no shared handles and has no downstream consumers.

import * as vscode from 'vscode';
import { l10nText } from '../nlsRuntime';
import { resolveExceptionSource } from '../backend/exceptionSourceLocator';
import { ConsoleHub } from '../kbengineConsoleHub';
import { ConsoleLogTailController } from '../backend/consoleLogTail';
import { ComponentStatusTreeProvider, resolveThresholds } from '../componentStatusPanel';

export interface ConsoleDeps {
  context: vscode.ExtensionContext;
}

export function activateConsole(deps: ConsoleDeps): void {
  const { context } = deps;
  // KB-GC-001 guiconsole phase one: the machined discovery shared chain (hub) + the live log tail (702
  // register -> a 65501 long connection streaming into Output) + the component status panel (load/alive, abnormal red).
  // The two faces share one hub, never two chains (design docs/design/
  // kbengine-guiconsole-integration.md section 4; for the protocol decoding traps see the same doc, section 1.4).
  const consoleConfig = vscode.workspace.getConfiguration('kbengine');
  const consoleRefreshSeconds = Math.max(1, consoleConfig.get<number>('componentStatusPanel.refreshSeconds', 5));
  const consoleHub = new ConsoleHub({
    pollIntervalMs: consoleRefreshSeconds * 1000,
    // Defaults to 127.0.0.1 (the link is localhost-only, design doc section 5); cross-machine needs an explicit
    // kbengine.console.discoveryHost (see the config guide's security boundary)
    discovery: { host: consoleConfig.get<string>('console.discoveryHost', '127.0.0.1') }
  });
  consoleHub.start();
  context.subscriptions.push(consoleHub);

  const tailOutput = vscode.window.createOutputChannel(l10nText('KBEngine Console Logs'));
  // Priority 95: below server 100/telnet 99/hot reload 98/interpreter 97/hot-reload channel light 96
  // (HOT_RELOAD_CHANNEL_STATUS_PRIORITY); it shares a priority with no existing light.
  const tailStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 95);
  // 2026-11-10 user asked "how do I open the kbe logs — the status bar shows it but I can't open it":
  // the tail light used to show only connection-state text (no command binding), so clicking did nothing — the user saw the light but
  // had no way to open the logs. Bind the show command: clicking the light opens the KBEngine Console log output channel directly.
  tailStatusItem.command = 'kbengine.consoleLogTail.show';
  const tailController = new ConsoleLogTailController({
    hub: consoleHub,
    workspaceRoots: () => (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath),
    // IDE-LIV-007 same source: an error line's traceback -> a real file landing spot in the workspace
    resolveSource: (roots, location) => resolveExceptionSource(roots, location),
    output: tailOutput,
    statusItem: tailStatusItem,
    // The config accessor: re-read every time; the component filter/switch take effect "on the next reconnect" rather than an activation-time snapshot
    getConfig: () => ({
      // On by default: missing config still means on; only an explicit false turns it off (user order; the same criteria as hot reload/gating)
      enabled: consoleConfig.get<boolean>('consoleLogTail.enabled', true),
      components: consoleConfig.get<string[]>('consoleLogTail.components', [])
    }),
    // RUST-422 (HR-QA-010) trust gate: when the workspace is untrusted, the log long-connection target (the logger goes through machined
    // discovery; the discovery host console.discoveryHost comes from workspace config) is not built; the assembly injects
    // vscode.workspace.isTrusted, the same criteria as the HTTP quick-request/telnet trust gates.
    isWorkspaceTrusted: () => vscode.workspace.isTrusted
  });
  if (consoleConfig.get<boolean>('consoleLogTail.enabled', true)) {
    tailController.start();
  }
  context.subscriptions.push(tailController, tailOutput, tailStatusItem);
  context.subscriptions.push(vscode.commands.registerCommand('kbengine.consoleLogTail.show', () => tailOutput.show()));
  context.subscriptions.push(vscode.commands.registerCommand('kbengine.consoleLogTail.toggle', () => tailController.toggle()));
  // The switch takes effect immediately: explicit true -> start / false -> stop (the component filter takes effect immediately via frame rebuild;
  // simplified criteria: after changing the filter array, reconnect with toggle)
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (!event.affectsConfiguration('kbengine.consoleLogTail.enabled')) {
      return;
    }
    const enabled = consoleConfig.get<boolean>('consoleLogTail.enabled', true);
    if (enabled && tailController.getState() === 'disabled') {
      // Explicit user-intent enabling: force=true bypasses the activation-time snapshot (when going off->on, deps.config.enabled
      // still holds the stale activation-time value; start() would mistake the user's enable for the default-off and stay disabled)
      tailController.start(true);
    } else if (!enabled && tailController.getState() !== 'disabled') {
      tailController.stop();
    }
  }));

  const componentStatusProvider = new ComponentStatusTreeProvider(consoleHub, () => resolveThresholds(key => {
    if (key === 'cpu') {
      return consoleConfig.get<number>('componentStatusPanel.cpuThresholdPercent', 90);
    }
    return consoleConfig.get<number>('componentStatusPanel.memThresholdMb', 1024);
  }));
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('kbengine.componentStatus', componentStatusProvider)
  );
  const stopPanelAutoRefresh = componentStatusProvider.startAutoRefresh(
    (intervalMs, fire) => {
      const timer = setInterval(fire, intervalMs);
      return () => clearInterval(timer);
    },
    consoleRefreshSeconds * 1000
  );
  context.subscriptions.push({ dispose: stopPanelAutoRefresh });
  context.subscriptions.push(vscode.commands.registerCommand('kbengine.consoleComponentPanel.refresh', () => {
    void componentStatusProvider.refresh();
  }));
}
