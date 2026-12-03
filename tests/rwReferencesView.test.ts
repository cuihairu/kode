// REF-RW-003: persistent sidebar reference tree. The adapter is exercised
// through its injected deps (no Electron host); the core acceptance is that
// clicking site rows never rescans -- three row clicks after one command run
// keep the resolve() counter at 1.
import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import {
  RW_REFERENCES_JUMP_COMMAND,
  RW_REFERENCES_QUICKPICK_COMMAND,
  RW_REFERENCES_REFRESH_COMMAND,
  RW_REFERENCES_VIEW_ID,
  buildRwReferenceNodes,
  registerRwReferencesView,
  type RwReferenceNode,
  type RwReferenceTree,
  type RwReferencesViewDeps,
  type RwSiteTarget,
  type RwTreeProvider
} from '../src/rwReferencesView';
import type { RwSite } from '../src/backend/rwReferencesCore';

function site(overrides: Partial<RwSite> = {}): RwSite {
  return {
    file: '/ws/scripts/base/Avatar.py',
    line: 11,
    character: 4,
    code: 'self.hp = 100',
    kinds: ['write'],
    dual: false,
    ...overrides
  };
}

function makeTree(): RwReferenceTree {
  return {
    symbol: 'hp',
    total: 4,
    groups: [
      { kind: 'write', site: site({ kinds: ['write', 'read'], dual: true }) },
      { kind: 'read', site: site({ file: '/ws/scripts/base/Player.py', line: 2, kinds: ['read'] }) },
      {
        kind: 'read',
        site: site({ file: '/ws/scripts/base/Monster.py', line: 7, kinds: ['read'], approximate: true })
      },
      { kind: 'other', site: site({ file: '/ws/scripts/cell/Space.py', line: 30, kinds: ['other'] }) }
    ]
  };
}

function makeView(overrides: Partial<RwReferencesViewDeps> = {}) {
  const registered: Array<{ viewId: string; provider: RwTreeProvider }> = [];
  const commands = new Map<string, (...args: never[]) => unknown>();
  const resolve = vi.fn(async () => makeTree() as RwReferenceTree | undefined);
  const openSite = vi.fn(async (_target: RwSiteTarget) => undefined);
  const quickPickBody = vi.fn(async () => undefined);
  const cacheKey = vi.fn(() => 'doc\u0000v1\u00000\u00003');
  const deps: RwReferencesViewDeps = {
    registerTreeDataProvider: (viewId, provider) => {
      registered.push({ viewId, provider });
      return { dispose: (): void => undefined };
    },
    registerCommand: (id, callback) => {
      commands.set(id, callback);
      return { dispose: (): void => undefined };
    },
    cacheKey,
    resolve,
    openSite,
    quickPickBody,
    collapsibleState: { none: 0, expanded: 2 },
    createEmitter: () => new vscode.EventEmitter<void>(),
    ...overrides
  };
  const handle = registerRwReferencesView(deps);
  return {
    handle,
    deps,
    registered,
    commands,
    resolve,
    openSite,
    quickPickBody,
    cacheKey,
    provider: (): RwTreeProvider => registered[0].provider
  };
}

describe('REF-RW-003 tree shape', () => {
  it('root shows symbol + total; groups keep the heading count rule; OTHER only when present', () => {
    const root = buildRwReferenceNodes(makeTree());
    expect(root.kind).toBe('root');
    expect(root.label).toBe('hp — 4 References');
    const groups = (root as { children: RwReferenceNode[] }).children;
    expect(groups.map(group => group.label)).toEqual([
      'WRITE (1)',
      'READ (2)',
      'OTHER REFERENCES (1)'
    ]);

    const noOther = buildRwReferenceNodes({ ...makeTree(), groups: makeTree().groups.slice(0, 3) });
    const labels = (noOther as { children: RwReferenceNode[] }).children.map(group => group.label);
    expect(labels).toEqual(['WRITE (1)', 'READ (2)']);
  });

  it('site rows keep the ⇄/~ prefixes; description carries file:line; tooltip carries the code', () => {
    const root = buildRwReferenceNodes(makeTree()) as { children: RwReferenceNode[] };
    const write = root.children[0] as { children: RwReferenceNode[] };
    const read = root.children[1] as { children: RwReferenceNode[] };
    const dual = write.children[0] as { label: string; description: string; tooltip: string };
    expect(dual.label).toBe('⇄ Avatar.py:12');
    expect(dual.description).toBe('/ws/scripts/base/Avatar.py:12');
    expect(dual.tooltip).toBe('self.hp = 100');

    const approximate = read.children[1] as { label: string };
    expect(approximate.label).toBe('~ Monster.py:8');
  });
});

describe('REF-RW-003 adapter', () => {
  it('registers the view id and the jump/refresh/quickPick commands (restricted host fallback)', () => {
    const view = makeView();
    expect(view.registered.map(entry => entry.viewId)).toEqual([RW_REFERENCES_VIEW_ID]);
    expect([...view.commands.keys()].sort()).toEqual([
      RW_REFERENCES_JUMP_COMMAND,
      RW_REFERENCES_QUICKPICK_COMMAND,
      RW_REFERENCES_REFRESH_COMMAND
    ].sort());
  });

  it('uses createTreeView when the host provides it', () => {
    const createTreeView = vi.fn((viewId: string, provider: RwTreeProvider) => ({ viewId, provider, dispose: (): void => undefined }));
    const view = makeView({ createTreeView });
    expect(createTreeView).toHaveBeenCalledTimes(1);
    expect(createTreeView.mock.calls[0][0]).toBe(RW_REFERENCES_VIEW_ID);
    expect(view.registered).toHaveLength(0);
  });

  it('tree items: root/groups expanded, site rows carry the jump command and detail fields', async () => {
    const view = makeView();
    await view.handle.run();
    const [root] = view.provider().getChildren();
    const rootItem = view.provider().getTreeItem(root);
    expect(rootItem.collapsibleState).toBe(2);
    expect(rootItem.command).toBeUndefined();

    const [group] = view.provider().getChildren(root);
    expect(view.provider().getTreeItem(group).collapsibleState).toBe(2);

    const [siteNode] = view.provider().getChildren(group);
    const item = view.provider().getTreeItem(siteNode);
    expect(item.collapsibleState).toBe(0);
    expect(item.description).toBe('/ws/scripts/base/Avatar.py:12');
    expect(item.command?.command).toBe(RW_REFERENCES_JUMP_COMMAND);
    expect(item.command?.arguments[0]).toBe(siteNode);
    expect(view.provider().getChildren(siteNode)).toEqual([]);
  });
});

describe('REF-RW-003 scan cache + navigation', () => {
  it('core acceptance: one command run + three row clicks -> exactly one scan, three jumps', async () => {
    const view = makeView();
    await view.handle.run();
    expect(view.resolve).toHaveBeenCalledTimes(1);

    const jump = view.commands.get(RW_REFERENCES_JUMP_COMMAND)!;
    const [root] = view.provider().getChildren();
    const groups = view.provider().getChildren(root);
    const targets = groups.flatMap(group => view.provider().getChildren(group)).slice(0, 3);
    expect(targets).toHaveLength(3);
    for (const target of targets) {
      jump(target as never);
    }

    expect(view.openSite).toHaveBeenCalledTimes(3);
    expect(view.openSite.mock.calls.map(call => call[0].file)).toEqual([
      '/ws/scripts/base/Avatar.py',
      '/ws/scripts/base/Player.py',
      '/ws/scripts/base/Monster.py'
    ]);
    // The central acceptance: clicking rows never rescans.
    expect(view.resolve).toHaveBeenCalledTimes(1);
  });

  it('re-running with an unchanged activation key reuses the cache', async () => {
    const view = makeView();
    await view.handle.run();
    await view.handle.run();
    await view.handle.run();
    expect(view.resolve).toHaveBeenCalledTimes(1);
  });

  it('a changed activation key rescans', async () => {
    const view = makeView();
    await view.handle.run();
    view.cacheKey.mockReturnValue('doc\u0000v1\u00009\u00001');
    await view.handle.run();
    expect(view.resolve).toHaveBeenCalledTimes(2);
  });

  it('no editor (undefined key) still reuses the cached scan', async () => {
    const view = makeView({ cacheKey: () => undefined });
    await view.handle.run();
    await view.handle.run();
    expect(view.resolve).toHaveBeenCalledTimes(1);
  });

  it('no-face scan clears the stale tree instead of presenting the previous symbol', async () => {
    const view = makeView();
    await view.handle.run();
    expect(view.provider().getChildren()).toHaveLength(1);
    view.resolve.mockResolvedValueOnce(undefined);
    view.cacheKey.mockReturnValue('doc\u0000v1\u00009\u00001');
    await view.handle.run();
    expect(view.provider().getChildren()).toEqual([]);
  });

  it('the explicit QuickPick fallback runs the legacy body without scanning the tree', async () => {
    const view = makeView();
    await view.handle.run({ quickPick: true });
    expect(view.quickPickBody).toHaveBeenCalledTimes(1);
    expect(view.resolve).not.toHaveBeenCalled();

    // And the registered alias command delegates to the same fallback.
    await view.commands.get(RW_REFERENCES_QUICKPICK_COMMAND)!();
    expect(view.quickPickBody).toHaveBeenCalledTimes(2);
    expect(view.resolve).not.toHaveBeenCalled();
  });

  it('refresh re-renders the cached tree without rescanning', async () => {
    const view = makeView();
    await view.handle.run();
    const events: unknown[] = [];
    (view.provider().onDidChangeTreeData as ((listener: () => void) => unknown) | undefined)?.(() => events.push(1));
    view.commands.get(RW_REFERENCES_REFRESH_COMMAND)!();
    expect(events).toHaveLength(1);
    expect(view.resolve).toHaveBeenCalledTimes(1);
  });
});
