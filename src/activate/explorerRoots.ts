/**
 * Dual-root badge wiring: register the provider + listen (profile switch /
 * root setting changes re-render at once).
 * No toggle gate (decided 2026-11-24 with the user: the dual root is a factual
 * marker, not a decorative preference, so it is always on; the "toggle + Kode
 * theme family" double gate of FOLDER-COLOR-001 does not apply here).
 */

import * as vscode from 'vscode';

import { onDidChangeActiveProfile } from '../activeProfile';
import {
  ExplorerRootDecorationProvider,
  explorerRootDecorationDeps
} from '../explorerRootDecorations';

export function activateExplorerRootDecorations(
  context: vscode.ExtensionContext
): ExplorerRootDecorationProvider {
  const provider = new ExplorerRootDecorationProvider(explorerRootDecorationDeps(context));
  context.subscriptions.push(vscode.window.registerFileDecorationProvider(provider));
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(event => {
      if (
        event.affectsConfiguration('kbengine.assetsRoot') ||
        event.affectsConfiguration('kbengine.engineRoot')
      ) {
        provider.refresh();
      }
    })
  );
  context.subscriptions.push(onDidChangeActiveProfile(() => provider.refresh()));
  context.subscriptions.push(provider);
  return provider;
}
