/**
 * webview security building blocks, shared (XSS/CSP single entry point, KR-AUD-38/43/49/50/53):
 * - randomNonce: one script nonce per full-page render, paired with CSP
 *   `script-src 'nonce-...'` so inline <script> is honoured only for this
 *   render; every other injected script on the page never runs;
 * - toJsonForScript: the only legal way to inline JSON into a <script> — it
 *   must swallow `<`, otherwise a `</script>` inside the data ends the script
 *   context early and the rest of the data is parsed as HTML (the monitoring
 *   panel's metrics/history series come from the engine watcher, untrusted);
 * - webviewScriptCsp: minimal CSP — `default-src 'none'` cuts every external
 *   link/frame/connection channel, inline styles are allowed (the panels use
 *   style attributes and <style> blocks heavily), scripts accept only the
 *   nonce + the extension's own local resource origin (the offline-bundled
 *   mermaid/chart.js go through cspSource, no CDN any more); image sources
 *   are off by default and opened explicitly via extraImgSources when needed
 *   (data:/blob: export images);
 * - webviewAssetUri: webview URI of the offline-bundled resources under the
 *   extension's media/, same origin as the CSP cspSource; without webview/
 *   extensionUri (pure-logic tests) it falls back to a relative path, same
 *   rule as scriptUri in defCallChainProvider.
 */
import * as vscode from 'vscode';

export function randomNonce(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function toJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

export function webviewScriptCsp(
  nonce: string,
  extraScriptSources: string[] = [],
  extraImgSources: string[] = []
): string {
  const sources = [`'nonce-${nonce}'`, ...extraScriptSources].join(' ');
  const img = extraImgSources.length > 0 ? `img-src ${extraImgSources.join(' ')}; ` : '';
  return `default-src 'none'; ${img}style-src 'unsafe-inline'; script-src ${sources};`;
}

/** webview URI of the extension's own media resources (offline bundle) */
export function webviewAssetUri(
  webview: Pick<vscode.Webview, 'asWebviewUri'> | undefined,
  extensionUri: vscode.Uri | undefined,
  ...segments: string[]
): string {
  if (webview && typeof webview.asWebviewUri === 'function' && extensionUri) {
    return String(webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, ...segments)));
  }
  return segments.join('/');
}
