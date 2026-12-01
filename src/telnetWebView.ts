/**
 * KBEngine telnet control panel WebView (ticket: telnet probing + linkage):
 * - target list status lamp: not configured / not enabled / enabled / port open, no password / password rejected / connected;
 * - an enabled target can establish a persistent session (automatic handshake login), panel activation: whitelist command input,
 *   built-in read-only quick command buttons, output stream echo;
 * - a not-enabled target gets an honest hint + the kbengine.xml <telnet_service> enabling config snippet,
 *   no idle spinning;
 * - disconnect while running: status flip hint, the panel stays and can reconnect, no crash;
 * - output and status lamp go through postMessage in-place incremental updates, no whole-page re-render -- a whole-page re-render
 *   rebuilds the input box with everything else, so once connected the first downstream output loses the command being typed and the
 *   focus (ticket: UI-side root cause of "cannot type after telnet connects");
 * - Ctrl+] / Ctrl+D disconnects the session (standard telnet escapes), effective anywhere inside the panel.
 */

import * as vscode from 'vscode';
import { BUILTIN_QUICK_COMMANDS } from './backend/telnetClient';
import { TelnetProbeState, TelnetService, TelnetTarget } from './telnetService';
import { randomNonce, webviewScriptCsp } from './webviewSecurity';
import { KODE_STATUS_COLORS, WEBVIEW_THEME_CSS, type KodeStatusLevel } from './webviewTheme';
import { htmlLang, resolvePanelLocale, strings, telnetStateLabels, type WebviewLocale } from './webviewStrings';

/** Six states -> unified status palette (diagnostics section 4: telnet closed/auth-rejected reassigned to err,
 *  reported with the redesign approval; Bootstrap 5cb85c/d9534f/f0ad4e retired) */
const STATE_STATUS_LEVEL: Record<TelnetProbeState, KodeStatusLevel> = {
  unconfigured: 'neutral',
  closed: 'err',
  open: 'ok',
  'auth-required': 'warn',
  'auth-rejected': 'err',
  connected: 'ok'
};

const stateColors: Record<TelnetProbeState, string> = Object.fromEntries(
  (Object.keys(STATE_STATUS_LEVEL) as TelnetProbeState[]).map(state => [
    state,
    KODE_STATUS_COLORS[STATE_STATUS_LEVEL[state]]
  ])
) as Record<TelnetProbeState, string>;

const KBENGINE_XML_SNIPPET = [
  '<telnet_service>',
  '    <port> 31000 </port>',
  '    <password> pwd123456 </password>',
  '    <default_layer> python </default_layer>',
  '</telnet_service>'
].join('\n');

interface TelnetPanelMessage {
  command: 'select' | 'connect' | 'disconnect' | 'send' | 'set-mode';
  key?: string;
  text?: string;
  mode?: 'whitelist' | 'python';
}

export class TelnetWebView {
  private panel: vscode.WebviewPanel | null = null;
  private selectedKey: string | null = null;
  /** Target key order and selected target state/console mode at the last whole-page render: service-driven
 *  state changes are worth a whole-page re-render only when these really change, everything else goes through the light status-lamp patch */
  private renderedTargetKeys = '';
  private renderedSelectedState: TelnetProbeState | null = null;
  private renderedSelectedMode: 'whitelist' | 'python' | null = null;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly service: TelnetService
  ) {
    service.onDidChange(() => this.refreshWebView());
    service.onOutput(line => {
      if (line.key === this.selectedKey) {
        this.appendOutput(line.text);
      }
    });
  }

  show(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'kbengine.telnetPanel',
      'KBEngine Telnet',
      vscode.ViewColumn.Two,
      {
        enableScripts: true,
        retainContextWhenHidden: true
      }
    );

    this.panel.webview.onDidReceiveMessage(
      message => {
        void this.handleMessage(message as TelnetPanelMessage);
      },
      undefined,
      this.context.subscriptions
    );

    this.panel.onDidDispose(
      () => {
        this.panel = null;
      },
      undefined,
      this.context.subscriptions
    );

    this.updateWebView();
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = null;
  }

  private async handleMessage(message: TelnetPanelMessage): Promise<void> {
    const key = message.key ?? this.selectedKey;
    if (message.command === 'select' && key) {
      this.selectedKey = key;
      this.updateWebView();
      return;
    }
    if (!key) {
      return;
    }
    if (message.command === 'connect') {
      this.service.connectTarget(key);
      this.selectedKey = key;
      this.updateWebView();
      return;
    }
    if (message.command === 'disconnect') {
      this.service.disconnectTarget(key);
      this.updateWebView();
      return;
    }
    if (message.command === 'set-mode') {
      // mode switch (TELNET-EZ-001): illegal values ignored by the service layer; mode changes drive
      // refreshWebView via onDidChange to re-render the session area
      if (message.mode) {
        this.service.setConsoleMode?.(key, message.mode);
      }
      return;
    }
    if (message.command === 'send') {
      const command = (message.text ?? '').trim();
      if (command.length === 0) {
        return;
      }
      if (!this.service.sendCommand(key, command)) {
        // not whitelisted or no session: the panel output area says so honestly, no silent swallow
        this.panel?.webview.postMessage({
          command: 'rejected',
          key,
          text: command
        });
        return;
      }
      // command echo and responses are appended via onOutput, no re-render here: a re-render rebuilds the input box,
      // the command just sent went out but the focus is lost, a second command needs another click on the input box.
      // the echo is not patched locally: the engine's onRecvInput default branch echoes verbatim
      // (telnet_handler.cpp L396-411), another local line would duplicate the server echo
    }
  }

  /** Python console light entry (TELNET-EZ-001 (2)): select the given target and open the panel;
   *  port already open -> session established, already connected reused, auth-required only opens the panel and lets the password
   *  guide take over (no forced connect). */
  openPythonConsoleTarget(key: string): void {
    const targets = this.service.getTargets();
    if (!targets.some(target => target.key === key)) {
      return;
    }
    this.selectedKey = key;
    this.show();
    const state = this.service.getState(key);
    if (state === 'open') {
      this.service.connectTarget(key);
    }
    this.updateWebView();
  }

  /** Disconnect the current session: the panel's selected target first, otherwise the first connected target; honest hint when there is none.
   *  Shared by the top entries (command palette / telnet tree title bar button) and this command */
  disconnectActive(): void {
    const connected = this.service
      .getTargets()
      .filter(target => this.service.getState(target.key) === 'connected');
    const key = connected.some(target => target.key === this.selectedKey)
      ? this.selectedKey
      : connected[0]?.key ?? null;
    if (!key) {
      void vscode.window.showInformationMessage('没有已连接的 telnet 会话');
      return;
    }
    this.service.disconnectTarget(key);
    this.updateWebView();
  }

  /** The target the panel currently shows: explicit selection first, otherwise the first target (same criteria as getHtml,
   *  otherwise a status change of the shown target without explicit selection would not re-render and the panel stays on stale guidance) */
  private effectiveSelectedKey(): string | null {
    const targets = this.service.getTargets();
    return targets.some(target => target.key === this.selectedKey)
      ? this.selectedKey
      : targets[0]?.key ?? null;
  }

  /** Service-driven refresh: whole-page re-render only when the target list or the shown target's state changed, otherwise only a status-lamp
   *  patch to the panel -- another target's status flip must not interrupt the session being typed */
  private refreshWebView(): void {
    if (!this.panel) {
      this.renderedTargetKeys = '';
      this.renderedSelectedState = null;
      return;
    }
    const targets = this.service.getTargets();
    const keys = JSON.stringify(targets.map(target => target.key));
    const effective = this.effectiveSelectedKey();
    const selectedState = effective ? this.service.getState(effective) : null;
    const selectedMode = effective
      ? this.service.getConsoleMode?.(effective) ?? 'whitelist'
      : null;
    if (
      keys !== this.renderedTargetKeys ||
      selectedState !== this.renderedSelectedState ||
      selectedMode !== this.renderedSelectedMode
    ) {
      this.updateWebView();
      return;
    }
    this.panel.webview.postMessage({
      command: 'states',
      states: targets.map(target => ({
        key: target.key,
        state: this.service.getState(target.key)
      }))
    });
  }

  /** Output appended via postMessage, the panel script inserts rows in place; a whole-page re-render rebuilds the input box,
   *  the first downstream output flowing by loses the command being typed and the focus */
  private appendOutput(text: string): void {
    const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
    if (lines.length === 0 || !this.panel) {
      return;
    }
    void this.panel.webview.postMessage({ command: 'append', lines });
  }

  private updateWebView(): void {
    if (!this.panel) {
      return;
    }
    this.renderedTargetKeys = JSON.stringify(
      this.service.getTargets().map(target => target.key)
    );
    const effective = this.effectiveSelectedKey();
    this.renderedSelectedState = effective ? this.service.getState(effective) : null;
    this.renderedSelectedMode = effective
      ? this.service.getConsoleMode?.(effective) ?? 'whitelist'
      : null;
    this.panel.webview.html = this.getHtml();
  }

  private renderTargets(locale: WebviewLocale): string {
    const targets = this.service.getTargets();
    if (targets.length === 0) {
      const t = strings(locale).telnet;
      return `<p class="muted">${escapeHtml(t.notConfigured)}</p>`;
    }
    const labels = telnetStateLabels(locale);
    return targets
      .map(target => {
        const state = this.service.getState(target.key);
        const selected = target.key === this.selectedKey ? ' selected' : '';
        return [
          `<div class="target${selected}" data-key="${escapeHtml(target.key)}">`,
          `  <span class="light" style="background:${stateColors[state]}"></span>`,
          `  <span class="label">${escapeHtml(target.label)}</span>`,
          `  <span class="addr">${escapeHtml(target.host)}:${target.port}</span>`,
          `  <span class="state">${labels[state]}</span>`,
          '</div>'
        ].join('\n');
      })
      .join('\n');
  }

  private renderSession(target: TelnetTarget, locale: WebviewLocale): string {
    const t = strings(locale).telnet;
    const state = this.service.getState(target.key);
    if (state === 'closed') {
      return [
        '<div class="hint">',
        `  <p><strong>${escapeHtml(t.closedTitle(target.label, `${target.host}:${target.port}`))}</strong></p>`,
        `  <p>${escapeHtml(t.closedGuide)}</p>`,
        `  <pre>${escapeHtml(KBENGINE_XML_SNIPPET)}</pre>`,
        '</div>'
      ].join('\n');
    }
    const connectButton =
      state === 'connected'
        ? `<button class="connect" data-key="${escapeHtml(target.key)}" data-action="disconnect">${t.disconnectSession}</button>`
        : `<button class="connect" data-key="${escapeHtml(target.key)}" data-action="connect">${t.connectSession}</button>`;
    if (state === 'auth-required') {
      return [
        '<div class="hint">',
        `  <p><strong>${escapeHtml(t.authTitle(target.label))}</strong></p>`,
        `  <p>${escapeHtml(t.authGuide)}</p>`,
        `  ${connectButton}`,
        '</div>'
      ].join('\n');
    }
    const sessionState = this.service.getSessionState(target.key);
    // session console mode (TELNET-EZ-001): whitelist <-> free Python coexist and are switchable
    const consoleMode = this.service.getConsoleMode?.(target.key) ?? 'whitelist';
    const pythonMode = consoleMode === 'python';
    const modeButton = pythonMode
      ? `<button class="quick mode" data-key="${escapeHtml(target.key)}" data-mode="whitelist">${t.pythonExit}</button>`
      : `<button class="quick mode" data-key="${escapeHtml(target.key)}" data-mode="python">${t.pythonEnter}</button>`;
    const modeBadge = pythonMode
      ? `<span class="modebadge">${escapeHtml(t.pythonBadge)}</span>`
      : '';
    const output = this.service
      .getOutput(target.key)
      .map(line => `<div class="line">${escapeHtml(line)}</div>`)
      .join('\n');
    const quickButtons = BUILTIN_QUICK_COMMANDS.map(
      entry =>
        `<button class="quick" data-key="${escapeHtml(target.key)}" data-command="${escapeHtml(entry.command)}">${entry.label}</button>`
    ).join('\n');
    const prompt = pythonMode
      ? `<span class="prompt" title="${escapeHtml(t.pythonContinuation)}">${escapeHtml(t.pythonPrompt)}</span>`
      : '';
    const inputPlaceholder = pythonMode
      ? t.pythonInputReady
      : sessionState === 'ready'
        ? t.inputReady
        : t.inputWaiting;
    const keyshint = pythonMode ? `${t.keyshint} · ${t.pythonContinuation}` : t.keyshint;
    return [
      `<div class="session" data-session-state="${escapeHtml(sessionState ?? '')}" data-console-mode="${escapeHtml(consoleMode)}">`,
      `  <div class="quickrow">${connectButton}${modeButton}${modeBadge}</div>`,
      output.length > 0 ? `<div class="output">${output}</div>` : `<div class="output muted">${t.noOutput}</div>`,
      `<div class="quickrow">${quickButtons}</div>`,
      `  <div class="cmdrow">${prompt}<input class="cmd" data-key="${escapeHtml(target.key)}" placeholder="${inputPlaceholder}" /></div>`,
      `  <div class="keyshint">${keyshint}</div>`,
      '</div>'
    ].join('\n');
  }

  private getHtml(): string {
    const nonce = randomNonce();
    const locale = resolvePanelLocale();
    const t = strings(locale).telnet;
    const labels = telnetStateLabels(locale);
    const targets = this.service.getTargets();
    // without explicit selection the first target is shown by default: the panel shows status and guidance immediately on open, never empty
    const selected =
      targets.find(target => target.key === this.selectedKey) ?? targets[0] ?? null;
    const sessionHtml = selected ? this.renderSession(selected, locale) : '';
    return `<!DOCTYPE html>
<html lang="${htmlLang(locale)}">
<head>
<meta charset="UTF-8" />
<!-- 最小 CSP:内联脚本只认本次渲染的 nonce,断掉一切外联/外帧/连接 -->
<meta http-equiv="Content-Security-Policy" content="${webviewScriptCsp(nonce)}" />
<style>
  ${WEBVIEW_THEME_CSS}
  body { padding: 8px; }
  /* UI-03:左目标列表 + 右会话区双栏(原型 #tel .body) */
  .tel-body { display: flex; gap: 12px; align-items: flex-start; }
  #targets { width: 260px; flex: none; }
  #session { flex: 1; min-width: 0; }
  .muted { color: var(--kode-fg-3); }
  .target { display: flex; gap: 8px; align-items: center; padding: 6px 8px; cursor: pointer; border-radius: var(--kode-r); border-bottom: 1px solid var(--kode-border-soft); }
  .target:hover { background: rgba(255,255,255,.04); }
  .target.selected { background: var(--kode-info-dim); box-shadow: inset 2px 0 0 var(--kode-accent); }
  .light { width: 10px; height: 10px; border-radius: 50%; display: inline-block; flex: none; }
  .label { font-weight: 600; font-family: var(--kode-mono); }
  .addr, .state { color: var(--kode-fg-3); font-size: var(--kode-t-tag); }
  .state { margin-left: auto; }
  h3 { font-size: var(--kode-t-h1); color: #fff; margin-bottom: 8px; }
  .hint { margin-top: 12px; line-height: 1.6; background: var(--kode-surface); border: 1px solid var(--kode-border); border-radius: var(--kode-r); padding: 10px 12px; }
  .hint pre { background: var(--kode-surface-2); border: 1px solid var(--kode-border); padding: 8px; border-radius: var(--kode-r); color: var(--kode-fg-2); font-size: 11px; }
  .output { margin-top: 12px; max-height: 320px; overflow-y: auto; font-family: var(--kode-mono); font-size: 12.5px;
            background: var(--kode-surface-2); padding: 8px; border-radius: var(--kode-r); border: 1px solid var(--kode-border); }
  .line { white-space: pre-wrap; word-break: break-all; }
  .quickrow { margin-top: 8px; display: flex; gap: 6px; flex-wrap: wrap; }
  button.quick, button.connect { cursor: pointer; font-family: var(--kode-mono); font-size: var(--kode-t-meta); background: var(--kode-surface-2); border: 1px solid var(--kode-border); color: var(--kode-fg-2); border-radius: 3px; padding: 3px 10px; }
  button.quick:hover, button.connect:hover { border-color: var(--kode-accent); color: var(--kode-fg); }
  input.cmd { width: 100%; background: var(--kode-surface-2); color: var(--kode-fg); border: 1px solid var(--kode-border); border-radius: 3px; padding: 4px 8px; font-family: var(--kode-mono); }
  .cmdrow { display: flex; gap: 6px; align-items: center; margin-top: 8px; }
  .cmdrow .prompt { flex: none; font-family: var(--kode-mono); font-weight: 700; color: var(--kode-warn); }
  .keyshint { font-size: var(--kode-t-tag); color: var(--kode-fg-4); margin-top: 4px; }
  .rejected { color: var(--kode-err); }
  /* TELNET-EZ-001:自由 Python 模式警示面(直接执行引擎侧 Python) */
  .modebadge { font-size: var(--kode-t-tag); color: var(--kode-warn); border: 1px solid var(--kode-warn); border-radius: 3px; padding: 2px 8px; font-family: var(--kode-mono); }
  .session[data-console-mode="python"] input.cmd { border-color: var(--kode-warn); }
  button.quick.mode { border-color: var(--kode-accent); color: var(--kode-fg); }
</style>
</head>
<body>
<h3>${t.title}</h3>
<div class="tel-body">
<div id="targets">
${this.renderTargets(locale)}
</div>
<div id="session">
${sessionHtml}
</div>
</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const stateLabels = ${JSON.stringify(labels)};
  const stateColors = ${JSON.stringify(stateColors)};
  const rejectedPrefix = ${JSON.stringify(t.rejected(''))};
  const pythonRejectedPrefix = ${JSON.stringify(t.pythonRejected(''))};
  document.getElementById('targets').addEventListener('click', event => {
    const item = event.target.closest('.target');
    if (item) {
      vscode.postMessage({ command: 'select', key: item.dataset.key });
    }
  });
  document.getElementById('session').addEventListener('click', event => {
    const mode = event.target.closest('button.quick.mode');
    if (mode) {
      vscode.postMessage({ command: 'set-mode', key: mode.dataset.key, mode: mode.dataset.mode });
      return;
    }
    const quick = event.target.closest('button.quick');
    if (quick) {
      vscode.postMessage({ command: 'send', key: quick.dataset.key, text: quick.dataset.command });
      return;
    }
    const connect = event.target.closest('button.connect');
    if (connect) {
      vscode.postMessage({ command: connect.dataset.action === 'disconnect' ? 'disconnect' : 'connect', key: connect.dataset.key });
    }
  });
  document.getElementById('session').addEventListener('keydown', event => {
    const input = event.target.closest('input.cmd');
    if (input && event.key === 'Enter') {
      vscode.postMessage({ command: 'send', key: input.dataset.key, text: input.value });
      input.value = '';
    }
  });
  // telnet 标准转义 Ctrl+] 与 Ctrl+D 断开会话:面板内任意处生效
  document.addEventListener('keydown', event => {
    const isExit = event.ctrlKey && (event.key === ']' || event.key === 'd' || event.key === 'D');
    if (!isExit) {
      return;
    }
    event.preventDefault();
    const input = document.querySelector('input.cmd');
    vscode.postMessage({ command: 'disconnect', key: input ? input.dataset.key : undefined });
  });
  const appendLines = (lines, variant) => {
    const output = document.querySelector('.output');
    if (!output) {
      return;
    }
    if (output.classList.contains('muted')) {
      output.classList.remove('muted');
      output.textContent = '';
    }
    for (const text of lines) {
      const line = document.createElement('div');
      line.className = variant ? 'line ' + variant : 'line';
      line.textContent = text;
      output.appendChild(line);
    }
    while (output.childElementCount > 500) {
      output.removeChild(output.firstElementChild);
    }
    output.scrollTop = output.scrollHeight;
  };
  window.addEventListener('message', event => {
    const message = event.data;
    if (message.command === 'append') {
      appendLines(message.lines, '');
      return;
    }
    if (message.command === 'rejected') {
      const session = document.querySelector('.session');
      const python = session && session.dataset.consoleMode === 'python';
      appendLines([(python ? pythonRejectedPrefix : rejectedPrefix) + message.text], 'rejected');
      return;
    }
    if (message.command === 'states') {
      for (const entry of message.states) {
        // data-key 可能带选择器元字符(host:port 的冒号、配置里的引号):
        // querySelector 拼接前必须 CSS.escape,否则选择器非法或错配
        const item = document.querySelector('.target[data-key="' + CSS.escape(entry.key) + '"]');
        if (!item) {
          continue;
        }
        const light = item.querySelector('.light');
        const label = item.querySelector('.state');
        if (light) {
          light.style.background = stateColors[entry.state];
        }
        if (label) {
          label.textContent = stateLabels[entry.state];
        }
      }
    }
  });
</script>
</body>
</html>`;
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
