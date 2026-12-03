import * as vscode from 'vscode';

// KODE-PERF views first (KBEngine Explorer "There is no data provider registered
// that can provide view data" investigation): activate is a synchronous function, the
// registerTreeDataProvider/createTreeView calls are spread over the tail of a several-thousand-line assembly body -- if any segment
// of the synchronous assembly throws or hangs, the view stays in the "declared, no provider" state, the host reports the error above and
// the view is empty. Fix: at the very front of activate (before any heavy work) register an empty placeholder
// provider for every sidebar view id (getChildren always []), the host completes view assembly immediately; the real provider
// registers afterwards at the existing assembly site; same-id re-registration on the host side means "late arrival takes over"
// (extHostTreeViews._treeViews.set / mainThreadTreeViews._dataProviders.set
// (both are overwrites), the view switches to the real data source. Between placeholder and takeover the view shows an empty list rather than
// an error panel -- an empty view instead of an error view, recovering automatically once assembly completes.

/** Every view id declared by package.json contributes.views (kbengine-explorer container) */
export const KBENGINE_SIDEBAR_VIEW_IDS: readonly string[] = [
  // UX-REVIEW-002c sidebar "start" entry (project recognition status + actions available per status)
  'kbengine.start',
  'kbengine.quickActions',
  // HR-PR-06 hot-reload history view (HR-UI-002; ledger projection tree)
  'kbengine.hotReloadHistory',
  'kbengine.serverControl',
  // KB-GC-001 guiconsole phase one: component status panel (shares the ConsoleHub discovery chain with tail;
  // placed after service control so live load/liveness is visible on the sidebar's first screen)
  'kbengine.componentStatus',
  'kbengine.telnetStatus',
  'kbengine.playerData',
  'kbengine.remoteServers',
  'kbengine.entityExplorer',
  // RUST-167 type preview (API type tree / typing coverage / missing mappings / source jumps)
  'kbengine.typePreview',
  // REF-RW-003 persistent grouped reference tree (WRITE/READ/DELETE + site rows)
  'kbengine.rwReferences',
  'kbengine.debugTargets',
  'kbengine.config',
  'kbengine.gitHistory',
  'kbengine.gitRangeHistory',
  // KODE-DIAG-SIDEBAR: tree-backed diagnostics view container declared in
  // package.json; its real provider takes over in activate/monitoring.ts.
  'kbengine.diagnosticsTools'
];

export interface StartupViewPlaceholderDeps {
  /** Production passes vscode.window.RegisterTreeDataProvider; tests inject a recording stand-in */
  registerTreeDataProvider: (
    viewId: string,
    provider: vscode.TreeDataProvider<unknown>
  ) => vscode.Disposable;
}

/** Empty placeholder provider: getChildren always empty before takeover, stateless, no events, zero side effects */
export function createEmptyViewPlaceholderProvider(): vscode.TreeDataProvider<unknown> {
  return {
    getChildren: () => [],
    getTreeItem: () => ({ label: '' } as vscode.TreeItem)
  };
}

/**
 * Register an empty placeholder provider for every sidebar view id (called at the very front of activate).
 * Returns a combined disposable: tearing down context.subscriptions removes every placeholder registration.
 */
export function registerStartupViewPlaceholders(
  deps: StartupViewPlaceholderDeps
): vscode.Disposable {
  const registrations = KBENGINE_SIDEBAR_VIEW_IDS.map(viewId =>
    deps.registerTreeDataProvider(viewId, createEmptyViewPlaceholderProvider())
  );
  return {
    dispose: () => {
      for (const registration of registrations) {
        registration.dispose();
      }
    }
  };
}
