import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WatcherTreeWebView,
  clampPollIntervalMs
} from '../src/watcherTreeWebView';
import {
  buildWatcherChildren,
  expandWatcherResult,
  isSparklineLeaf,
  pushSparkSample,
  sparkSampleFromValue,
  SPARK_SAMPLE_CAP
} from '../src/watcherTreeModel';
import type {
  KBEngineComponentInfo,
  WatcherQueryResult
} from '../src/backend/kbengineProtocol';
import { Uri, type ExtensionContext } from './fake-vscode/core';
import { panelRegistry } from './fake-vscode/panelRegistry';

// KB-VIS-004 watcher tree browser faces: the pure model (double-Bundle
// projection, sparkline name family, sample ring) and the panel (lazy expand =
// one connection per directory, collapse arms, gate-clamped auto sampling,
// honest degradation). No full-tree dump anywhere: children only exist for
// expanded nodes.

const component: KBEngineComponentInfo = {
  uid: 1000,
  username: 'tester',
  componentType: 1,
  componentID: 7001n,
  componentIDEx: 0n,
  globalOrderID: 0,
  groupOrderID: 0,
  genuuidSections: 0,
  intaddr: '127.0.0.1',
  intport: 41006,
  extaddr: '127.0.0.1',
  extport: 0,
  extaddrEx: '',
  pid: 4310,
  cpu: 0,
  mem: 0,
  usedmem: 0,
  state: 1,
  machineID: 1,
  extradata: 0n,
  extradata1: 0n,
  extradata2: 0n,
  extradata3: 0n,
  backaddr: 0,
  backport: 0,
  componentName: 'dbmgr',
  fullName: 'dbmgr'
};

// Engine double-Bundle receipt for one directory query (serverapp.cpp:181-212,
// readChildPaths): type 0 = direct leaf children values, type 1 = RELATIVE
// single-segment sub-directory names joined onto the queried path
const rootReceipt: WatcherQueryResult[] = [
  { type: 0, path: 'root', values: { load: 0.25, numWrittenEntity: 11 }, keys: [] },
  { type: 1, path: 'root', values: {}, keys: ['DBThreadPool', 'stats'] }
];

const poolReceipt: WatcherQueryResult[] = [
  {
    type: 0,
    path: 'root/DBThreadPool/default',
    values: { bufferedTaskSize: 4, currentFreeThreadCount: 5, extraNewAddThreadCount: 5 },
    keys: []
  },
  { type: 1, path: 'root/DBThreadPool/default', values: {}, keys: [] }
];

const context: ExtensionContext = { subscriptions: [], extensionUri: Uri.file('/tmp') };

const postState = (panelIndex = 0) => {
  const messages = panelRegistry.panels[panelIndex].webview.postedMessages;
  const message = messages.at(-1)?.message as Record<string, unknown>;
  expect(message.command).toBe('state');
  return message;
};

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const makeProtocol = (receipts: Record<string, WatcherQueryResult[]>) => {
  const queried: string[] = [];
  return {
    queried,
    discoverComponents: async (): Promise<KBEngineComponentInfo[]> => [component],
    queryWatcherPath: async (
      _component: KBEngineComponentInfo,
      path: string
    ): Promise<WatcherQueryResult[]> => {
      queried.push(path);
      const receipt = receipts[path];
      if (!receipt) {
        throw new Error(`no watcher at ${path}`);
      }
      return receipt;
    }
  };
};

beforeEach(() => {
  panelRegistry.reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('watcherTreeModel', () => {
  it('projects one double-Bundle receipt into sorted dirs and leaves', () => {
    const expansion = expandWatcherResult('root', rootReceipt);
    // relative engine child names are joined onto the queried path
    expect(expansion.dirs).toEqual(['root/DBThreadPool', 'root/stats']);
    expect(expansion.leaves).toEqual([
      { name: 'load', value: '0.25' },
      { name: 'numWrittenEntity', value: '11' }
    ]);
    // blank directory keys are dropped, not turned into empty nodes
    const blank = expandWatcherResult('root', [
      { type: 1, path: 'root', values: {}, keys: ['', 'x'] }
    ]);
    expect(blank.dirs).toEqual(['root/x']);
    expect(expandWatcherResult('root', []).dirs).toEqual([]);
  });

  it('builds dir-first children with leaf paths joined onto the parent', () => {
    const children = buildWatcherChildren('root', expandWatcherResult('root', rootReceipt));
    expect(children.map(child => child.path)).toEqual([
      'root/DBThreadPool',
      'root/stats',
      'root/load',
      'root/numWrittenEntity'
    ]);
    expect(children[0].kind).toBe('dir');
    expect(children[0].expanded).toBe(false);
    expect(children[0].children).toBeUndefined();
    expect(children[2].kind).toBe('leaf');
    expect(children[2].value).toBe('0.25');
  });

  it('matches the sparkline leaf name family time/count/size/load', () => {
    expect(isSparklineLeaf('runningTime')).toBe(true);
    expect(isSparklineLeaf('extraNewAddThreadCount')).toBe(true);
    expect(isSparklineLeaf('bufferedTaskSize')).toBe(true);
    expect(isSparklineLeaf('dbid_tasksSize')).toBe(true);
    expect(isSparklineLeaf('load')).toBe(true);
    expect(isSparklineLeaf('numWrittenEntity')).toBe(false);
    expect(isSparklineLeaf('stampsPerSecond')).toBe(false);
    expect(isSparklineLeaf('')).toBe(false);
  });

  it('keeps the sample ring at the cap and never pushes absent readings', () => {
    let ring: number[] = [];
    for (let i = 0; i < SPARK_SAMPLE_CAP + 5; i++) {
      ring = pushSparkSample(ring, i);
    }
    expect(ring).toHaveLength(SPARK_SAMPLE_CAP);
    expect(ring[0]).toBe(5);
    expect(ring.at(-1)).toBe(SPARK_SAMPLE_CAP + 4);
    // failed round: the curve pauses, no fabricated point
    expect(pushSparkSample([1, 2], null)).toEqual([1, 2]);
    expect(pushSparkSample([1, 2], Number.NaN)).toEqual([1, 2]);
    expect(sparkSampleFromValue('4')).toBe(4);
    expect(sparkSampleFromValue('0.25')).toBe(0.25);
    expect(sparkSampleFromValue('')).toBeNull();
    expect(sparkSampleFromValue('0x7f00:(print)')).toBeNull();
  });

  it('clamps the shared poll interval into the todo 1-2s window', () => {
    expect(clampPollIntervalMs(50)).toBe(1000);
    expect(clampPollIntervalMs(5000)).toBe(2000);
    expect(clampPollIntervalMs(1500)).toBe(1500);
    expect(clampPollIntervalMs(undefined)).toBe(2000);
    expect(clampPollIntervalMs(Number.NaN)).toBe(2000);
  });
});

describe('WatcherTreeWebView', () => {
  it('renders the panel and lists discovered components', async () => {
    const protocol = makeProtocol({ root: rootReceipt });
    const webview = new WatcherTreeWebView(context, protocol, { enabled: () => false });
    webview.show();
    await flush();

    const panel = panelRegistry.panels[0];
    expect(panel.viewType).toBe('kbengine.watcherTree');
    expect(panel.webview.html).toContain('<ul id="tree"></ul>');
    expect(panel.webview.html).toContain('canvas.className = \'wt-spark\'');
    expect(panel.webview.html).toContain("vscode.postMessage({ command: 'expand', componentKey: component.value, path: 'root' })");
    const state = postState();
    expect(state.components).toEqual([
      { key: '1:7001', name: 'dbmgr', address: '127.0.0.1:41006' }
    ]);
    expect(state.tree).toEqual([]);
    expect(state.polling).toBe(false);
    // sampling off: the hint names the gate instead of promising curves
    expect(String(state.pollHint)).toContain('kbengine.runtimeQuery.enabled');
  });

  it('expands a directory with exactly one connection and merges children', async () => {
    const protocol = makeProtocol({ root: rootReceipt, 'root/DBThreadPool': poolReceipt });
    const webview = new WatcherTreeWebView(context, protocol, { enabled: () => false });
    webview.show();
    await flush();

    panelRegistry.fireMessage(panelRegistry.panels[0], {
      command: 'expand',
      componentKey: '1:7001',
      path: 'root'
    });
    await flush();

    let state = postState();
    expect(protocol.queried).toEqual(['root']);
    const rootNode = (state.tree as Array<Record<string, unknown>>)[0];
    expect(rootNode.path).toBe('root');
    expect(rootNode.expanded).toBe(true);
    const children = rootNode.children as Array<Record<string, unknown>>;
    expect(children.map(child => child.path)).toEqual([
      'root/DBThreadPool',
      'root/stats',
      'root/load',
      'root/numWrittenEntity'
    ]);

    // second level: lazy again, one more connection, no sibling dump
    panelRegistry.fireMessage(panelRegistry.panels[0], {
      command: 'expand',
      componentKey: '1:7001',
      path: 'root/DBThreadPool/default'
    });
    await flush();
    state = postState();
    expect(protocol.queried).toEqual(['root', 'root/DBThreadPool/default']);
  });

  it('collapse drops the fetched subtree; collapse-all empties the tree and stops polling', async () => {
    const protocol = makeProtocol({ root: rootReceipt, 'root/DBThreadPool': poolReceipt });
    const webview = new WatcherTreeWebView(context, protocol, { enabled: () => false });
    webview.show();
    await flush();
    panelRegistry.fireMessage(panelRegistry.panels[0], {
      command: 'expand',
      componentKey: '1:7001',
      path: 'root'
    });
    await flush();

    panelRegistry.fireMessage(panelRegistry.panels[0], { command: 'collapse', path: 'root' });
    await flush();
    const rootNode = (postState().tree as Array<Record<string, unknown>>)[0];
    expect(rootNode.expanded).toBe(false);
    expect(rootNode.children).toBeUndefined();

    panelRegistry.fireMessage(panelRegistry.panels[0], { command: 'expand', componentKey: '1:7001', path: 'root' });
    await flush();
    panelRegistry.fireMessage(panelRegistry.panels[0], { command: 'collapse', path: '' });
    await flush();
    // collapse-all keeps the skeleton rows but drops every fetched subtree
    const afterAll = postState().tree as Array<Record<string, unknown>>;
    expect(afterAll.map(node => node.path)).toEqual(['root']);
    expect(afterAll[0].expanded).toBe(false);
    expect(afterAll[0].children).toBeUndefined();
    expect(postState().polling).toBe(false);
  });

  it('selects a leaf and reports path, value and sample count', async () => {
    const protocol = makeProtocol({ root: rootReceipt });
    const webview = new WatcherTreeWebView(context, protocol, { enabled: () => false });
    webview.show();
    await flush();
    panelRegistry.fireMessage(panelRegistry.panels[0], {
      command: 'expand',
      componentKey: '1:7001',
      path: 'root'
    });
    await flush();
    panelRegistry.fireMessage(panelRegistry.panels[0], { command: 'select', path: 'root/load' });
    await flush();

    const state = postState();
    expect(state.selected).toEqual({ path: 'root/load', value: '0.25', samplesText: '' });
  });

  it('auto sampling stays off without the runtime-query gate and runs one connection per dir when on', async () => {
    vi.useFakeTimers();
    const protocol = makeProtocol({ root: rootReceipt, 'root/DBThreadPool': poolReceipt });

    // gate off: expansion never starts the timer
    const gated = new WatcherTreeWebView(context, protocol, { enabled: () => false });
    gated.show();
    await flush();
    panelRegistry.fireMessage(panelRegistry.panels[0], { command: 'expand', componentKey: '1:7001', path: 'root' });
    await flush();
    const queriedAfterExpand = protocol.queried.length;
    vi.advanceTimersByTime(6000);
    await flush();
    expect(protocol.queried).toHaveLength(queriedAfterExpand);
    expect(postState().polling).toBe(false);

    // gate on: one connection per expanded spark-bearing directory per round
    panelRegistry.reset();
    const counting = makeProtocol({ root: rootReceipt, 'root/DBThreadPool': poolReceipt });
    const live = new WatcherTreeWebView(context, counting, { enabled: () => true, pollIntervalMs: () => 2000 });
    live.show();
    await flush();
    panelRegistry.fireMessage(panelRegistry.panels[0], { command: 'expand', componentKey: '1:7001', path: 'root' });
    await flush();
    panelRegistry.fireMessage(panelRegistry.panels[0], { command: 'expand', componentKey: '1:7001', path: 'root/DBThreadPool' });
    await flush();
    const base = counting.queried.length;
    expect(postState().polling).toBe(true);

    vi.advanceTimersByTime(2000);
    await flush();
    // root has spark leaves (load/numWrittenEntity) and the pool dir has
    // bufferedTaskSize -> exactly two connections for the round
    expect(counting.queried.length).toBe(base + 2);
    expect(counting.queried.slice(base)).toEqual(['root', 'root/DBThreadPool']);
    const state = postState();
    const rings = state.sparkRings as Record<string, number[]>;
    // receipt values are the leaves OF the queried directory, so the ring key
    // sits at root/DBThreadPool/<leaf> (the queried path is their parent)
    expect(rings['root/DBThreadPool/bufferedTaskSize']).toEqual([4]);
    expect(rings['root/DBThreadPool/extraNewAddThreadCount']).toEqual([5]);
  });

  it('a failed poll round keeps the last values and pauses the curve (no invention)', async () => {
    vi.useFakeTimers();
    const protocol = makeProtocol({ root: rootReceipt });
    let failNext = false;
    const flaky = {
      ...protocol,
      queryWatcherPath: async (
        component: KBEngineComponentInfo,
        path: string
      ): Promise<WatcherQueryResult[]> => {
        if (failNext) {
          throw new Error('socket gone');
        }
        return protocol.queryWatcherPath(component, path);
      }
    };
    const webview = new WatcherTreeWebView(context, flaky, { enabled: () => true, pollIntervalMs: () => 2000 });
    webview.show();
    await flush();
    panelRegistry.fireMessage(panelRegistry.panels[0], { command: 'expand', componentKey: '1:7001', path: 'root' });
    await flush();

    failNext = true;
    vi.advanceTimersByTime(2000);
    await flush();
    const state = postState();
    // tree values survive the failed round unchanged
    const rootNode = (state.tree as Array<Record<string, unknown>>)[0];
    const leaves = rootNode.children as Array<Record<string, unknown>>;
    expect(leaves.find(leaf => leaf.path === 'root/load')?.value).toBe('0.25');
    expect(state.sparkRings).toEqual({});
  });

  it('expansion failures report the kind without touching the tree', async () => {
    const protocol = makeProtocol({});
    const webview = new WatcherTreeWebView(context, protocol, { enabled: () => false });
    webview.show();
    await flush();
    panelRegistry.fireMessage(panelRegistry.panels[0], {
      command: 'expand',
      componentKey: '1:7001',
      path: 'root/missing'
    });
    await flush();
    const state = postState();
    expect(state.tree).toEqual([]);
    const error = state.error as Record<string, unknown>;
    expect(error.kind).toBe('expand');
    expect(String(error.message)).toContain('root/missing');

    panelRegistry.fireMessage(panelRegistry.panels[0], { command: 'expand', componentKey: 'missing', path: 'root' });
    await flush();
    expect((postState().error as Record<string, unknown>).message).toBeDefined();
  });
});
