import * as vscode from 'vscode';
import { l10nText } from './nlsRuntime';
import { baseNameOf } from './backend/quickActionConfig';

export interface QuickActionTreeEntry {
  name: string;
  type: 'command' | 'script' | 'http';
  target: string;
  runDirect?: boolean;
  method?: string;
  requestIndex?: number;
  requestSource?: 'debug' | 'settings';
}

export interface QuickActionTreeData {
  registered: QuickActionTreeEntry[];
  scripts: QuickActionTreeEntry[];
  httpRequests: QuickActionTreeEntry[];
}

export interface QuickActionTreeDeps {
  getActions(): Promise<QuickActionTreeData>;
}

export class QuickActionTreeItem extends vscode.TreeItem {
  constructor(entry?: QuickActionTreeEntry | { group: 'registered' | 'scripts' | 'httpRequests'; count: number } | { empty: 'http' }) {
    if (entry && 'empty' in entry) {
      super(l10nText('Configure HTTP requests'), vscode.TreeItemCollapsibleState.None);
      this.description = l10nText('Open HTTP request settings');
      this.command = { command: 'workbench.action.openSettings', title: l10nText('Configure HTTP requests'), arguments: ['kbengine.httpRequests'] };
      this.contextValue = 'quickActionEmptyHttp';
      return;
    }
    if (entry && 'group' in entry) {
      // Category group titles go through vscode.l10n: evaluated at call time, English source strings by default, Chinese from the zh-cn bundle
      const groupName = entry.group === 'registered'
        ? vscode.l10n.t('Registered')
        : entry.group === 'scripts'
          ? vscode.l10n.t('All Scripts')
          : vscode.l10n.t('HTTP Requests');
      super(`${groupName} ${entry.count}`, vscode.TreeItemCollapsibleState.Expanded);
      this.contextValue = entry.group === 'registered' ? 'quickActionGroupRegistered' : entry.group === 'scripts' ? 'quickActionGroupScripts' : 'quickActionGroupHttp';
      return;
    }
    if (!entry) {
      super(l10nText('Scan workspace scripts'), vscode.TreeItemCollapsibleState.None);
      this.description = l10nText('Choose scripts to add as quick actions');
      // UX-REVIEW-003c: the tooltip must match the actual behaviour — this entry also appears
      // when the workspace is open but has no scripts, so it must not claim "open a workspace first"; clicking runs the scan, and without a workspace
      // scanScriptsAndRefresh gives the opening guidance.
      this.tooltip = l10nText('Runs the script scan; you will be guided to open a workspace when none is open');
      this.command = { command: 'kbengine.quickActions.scanScripts', title: l10nText('Rescan scripts') };
      this.contextValue = 'quickActionEmpty';
      return;
    }
    const scriptName = entry.type === 'script' ? baseNameOf(entry.target) : '';
    const httpLabel = entry.type === 'http' ? `${entry.method}  ${shortUrl(entry.target)}` : '';
    const label = httpLabel || scriptName || entry.name;
    super(label, vscode.TreeItemCollapsibleState.None);
    const scriptTarget = entry.type === 'script' && entry.target.length > 120
      ? `${entry.target.slice(0, Math.max(12, 120 - baseNameOf(entry.target).length - 5))}...${baseNameOf(entry.target)}`
      : entry.target;
    this.description = scriptTarget;
    // UX-REVIEW-003c: config source row — registered actions (not the runDirect direct side)
    // come from .kbengine/debug.json, named with the same key and rule as the HTTP row; the source of a direct-scan script
    // is its own path (already shown in description/tooltip), not labelled again.
    const source = entry.type === 'http'
      ? (entry.requestSource === 'settings' ? 'kbengine.httpRequests' : '.kbengine/debug.json')
      : entry.runDirect
        ? undefined
        : '.kbengine/debug.json';
    const sourceLine = source ? `\n${l10nText('Source: {source}', { source })}` : '';
    this.tooltip = `${entry.name}${sourceLine}\n${entry.target}\n${l10nText('Click to run')}`;
    this.contextValue = 'quickAction';
    this.command = { command: 'kbengine.quickActions.runByName', title: l10nText('Run quick action'), arguments: [entry.requestIndex !== undefined ? `@http:${entry.requestSource ?? 'debug'}:${entry.requestIndex}` : entry.runDirect ? `@script:${entry.target}` : entry.name] };
  }
}

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.host}${pathname}`;
  } catch { return url; }
}

export class QuickActionTreeProvider implements vscode.TreeDataProvider<QuickActionTreeItem> {
  private readonly emitter = new vscode.EventEmitter<QuickActionTreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly deps: QuickActionTreeDeps) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(element: QuickActionTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: QuickActionTreeItem): Promise<QuickActionTreeItem[]> {
    const data = await this.deps.getActions();
    if (element?.contextValue === 'quickActionGroupRegistered') return data.registered.map(action => new QuickActionTreeItem(action));
    if (element?.contextValue === 'quickActionGroupScripts') return data.scripts.map(action => new QuickActionTreeItem(action));
    if (element?.contextValue === 'quickActionGroupHttp') return data.httpRequests.map(action => new QuickActionTreeItem(action));
    if (data.registered.length === 0 && data.scripts.length === 0 && data.httpRequests.length === 0) return [new QuickActionTreeItem(), new QuickActionTreeItem({ empty: 'http' })];
    return [new QuickActionTreeItem({ group: 'registered', count: data.registered.length }), new QuickActionTreeItem({ group: 'scripts', count: data.scripts.length }), new QuickActionTreeItem({ group: 'httpRequests', count: data.httpRequests.length })];
  }
}
