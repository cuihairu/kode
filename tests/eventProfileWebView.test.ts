import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventProfileWebView, clampEventProfileWindow, type EventProfileState } from '../src/eventProfileWebView';
import { estimateEventSizeHistogram, eventProfileTotals, flattenEventProfile, rankEventTraffic } from '../src/eventProfileModel';
import type { EventProfileGroup, KBEngineComponentInfo, ProfileQueryResult } from '../src/backend/kbengineProtocol';
import { Uri, type ExtensionContext } from './fake-vscode/core';
import { panelRegistry } from './fake-vscode/panelRegistry';

const component: KBEngineComponentInfo = {
  uid: 1, username: 'tester', componentType: 5, componentID: 9001n, componentIDEx: 0n,
  globalOrderID: 0, groupOrderID: 1, genuuidSections: 0, intaddr: '127.0.0.1', intport: 42006,
  extaddr: '127.0.0.1', extport: 0, extaddrEx: '', pid: 5001, cpu: 0, mem: 0, usedmem: 0,
  state: 1, machineID: 1, extradata: 0n, extradata1: 0n, extradata2: 0n, extradata3: 0n,
  backaddr: 0, backport: 0, componentName: 'cellapp', fullName: 'cellapp1'
};

const groups: EventProfileGroup[] = [
  { typeName: 'Avatar', events: [
    { name: 'onUpdateHP', count: 100, size: 32000 },
    { name: 'onLogin', count: 4, size: 4096 }
  ] },
  { typeName: 'Monster', events: [{ name: 'onHurt', count: 50, size: 6400 }] }
];

const context: ExtensionContext = { subscriptions: [], extensionUri: Uri.file('/tmp') };
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)); };
const state = () => panelRegistry.panels[0].webview.postedMessages.at(-1)?.message as EventProfileState;

beforeEach(() => panelRegistry.reset());
afterEach(() => vi.useRealTimers());

describe('eventProfileModel', () => {
  it('flattens event groups, ranks traffic and totals activity', () => {
    const rows = flattenEventProfile(groups);
    expect(rows.find(row => row.name === 'onUpdateHP')?.averageSize).toBe(320);
    expect(rankEventTraffic(rows, 'count').map(row => row.name)).toEqual(['onUpdateHP', 'onHurt', 'onLogin']);
    expect(rankEventTraffic(rows, 'size')[0].name).toBe('onUpdateHP');
    expect(eventProfileTotals(rows)).toEqual({ count: 154, size: 42496, activeEvents: 3 });
  });

  it('labels the size histogram as an aggregate mean estimate and weights bins by count', () => {
    const histogram = estimateEventSizeHistogram(flattenEventProfile(groups));
    expect(histogram.find(bucket => bucket.label === '>256–512 B')).toMatchObject({ events: 100, bytes: 32000 });
    expect(histogram.find(bucket => bucket.label === '>64–128 B')).toMatchObject({ events: 50, bytes: 6400 });
    expect(histogram.find(bucket => bucket.label === '>512 B–1 KiB')).toMatchObject({ events: 4, bytes: 4096 });
  });

  it('clamps sampling windows to 5–60 seconds', () => {
    expect(clampEventProfileWindow(1)).toBe(5);
    expect(clampEventProfileWindow(120)).toBe(60);
    expect(clampEventProfileWindow(undefined)).toBe(10);
  });
});

describe('EventProfileWebView', () => {
  it('renders rankings and the honest aggregate-size estimate from one eventprofile sample', async () => {
    const optionsSeen: Array<Record<string, unknown>> = [];
    const protocol = {
      discoverComponents: async (): Promise<KBEngineComponentInfo[]> => [component],
      startProfileQuery: async (_component: KBEngineComponentInfo, options: { profileName: string; kind: 'eventprofile'; timingLengthSeconds: number }): Promise<ProfileQueryResult[]> => {
        optionsSeen.push({ ...options });
        return [{ componentType: 5, componentID: 9001n, kind: 'eventprofile', timingLength: 10, events: groups }];
      }
    };
    const panel = new EventProfileWebView(context, protocol);
    panel.show();
    await flush();
    const view = panelRegistry.panels[0];
    expect(view.viewType).toBe('kbengine.eventProfile');
    expect(view.webview.html).toContain('按每种事件的总字节/次数估算平均包大小');
    expect(view.webview.html).toContain('count-chart');
    panelRegistry.fireMessage(view, { command: 'sample', componentKey: '5:9001', timingLengthSeconds: 12 });
    await flush();
    expect(optionsSeen).toEqual([{ profileName: 'kode-eventprofile', kind: 'eventprofile', timingLengthSeconds: 12 }]);
    expect(state().timingLength).toBe(10);
    expect(state().totals).toEqual({ count: 154, size: 42496, activeEvents: 3 });
    expect(state().countRanking[0]).toMatchObject({ typeName: 'Avatar', name: 'onUpdateHP', count: 100 });
    expect(state().sizeHistogram.find(bucket => bucket.label === '>256–512 B')?.events).toBe(100);
    panel.dispose();
  });

  it('reports a silent eventprofile response instead of drawing fabricated zero traffic', async () => {
    const protocol = {
      discoverComponents: async (): Promise<KBEngineComponentInfo[]> => [component],
      startProfileQuery: async (): Promise<ProfileQueryResult[]> => []
    };
    const panel = new EventProfileWebView(context, protocol);
    panel.show();
    await flush();
    const view = panelRegistry.panels[0];
    panelRegistry.fireMessage(view, { command: 'sample', componentKey: '5:9001' });
    await flush();
    expect(state().error).toContain('未收到 eventprofile 数据');
    expect(state().rows).toEqual([]);
    panel.dispose();
  });
});
