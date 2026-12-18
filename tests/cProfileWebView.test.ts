import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CProfileWebView, type CProfileState } from '../src/cProfileWebView';
import { builtInProfileSeries, mergeCProfileRows, pushCProfileSample, rankCProfileRows, type CProfileSample } from '../src/cProfileModel';
import type { CProfileRow, KBEngineComponentInfo, ProfileQueryResult } from '../src/backend/kbengineProtocol';
import { Uri, type ExtensionContext } from './fake-vscode/core';
import { panelRegistry } from './fake-vscode/panelRegistry';

const component: KBEngineComponentInfo = {
  uid: 1, username: 'tester', componentType: 5, componentID: 9001n, componentIDEx: 0n,
  globalOrderID: 0, groupOrderID: 1, genuuidSections: 0, intaddr: '127.0.0.1', intport: 42006,
  extaddr: '127.0.0.1', extport: 0, extaddrEx: '', pid: 5001, cpu: 0, mem: 0, usedmem: 0,
  state: 1, machineID: 1, extradata: 0n, extradata1: 0n, extradata2: 0n, extradata3: 0n,
  backaddr: 0, backport: 0, componentName: 'cellapp', fullName: 'cellapp1'
};

const row = (name: string, totalTime: number, count = 10): CProfileRow => ({
  name, count, lastTime: count > 0 ? totalTime / count : 0, totalTime,
  lastInclusiveTime: count > 0 ? totalTime / count : 0, totalInclusiveTime: totalTime
});
const rows = [
  row('slowHandler', 2), row('scriptCall', 1), row('onMove', 0.8), row('onNavigate', 0.6),
  row('clientUpdate', 0.4), row('onTimer', 0.2)
];
const context: ExtensionContext = { subscriptions: [], extensionUri: Uri.file('/tmp') };
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)); };
const lastState = () => panelRegistry.panels[0].webview.postedMessages.at(-1)?.message as CProfileState;

beforeEach(() => panelRegistry.reset());
afterEach(() => vi.useRealTimers());

describe('cProfileModel', () => {
  it('ranks sample-window inclusive cost and merges duplicate names', () => {
    const merged = mergeCProfileRows([row('x', 1, 2), row('x', 2, 3), row('idle', 0, 0)]);
    expect(merged).toHaveLength(2);
    expect(merged.find(item => item.name === 'x')).toMatchObject({ count: 5, totalTime: 3 });
    expect(rankCProfileRows(merged)[0]).toMatchObject({ name: 'x', share: 1 });
  });

  it('keeps missing built-in names as gaps and caps curve history', () => {
    let samples: CProfileSample[] = [];
    samples = pushCProfileSample(samples, { receivedAtMs: 0, timingLengthSeconds: 10, rows: [row('scriptCall', 1)] });
    expect(builtInProfileSeries(samples).scriptCall).toEqual([1]);
    expect(builtInProfileSeries(samples).onMove).toEqual([null]);
    for (let index = 0; index < 30; index++) {
      samples = pushCProfileSample(samples, { receivedAtMs: index + 1, timingLengthSeconds: 10, rows: [] });
    }
    expect(samples).toHaveLength(24);
    expect(samples[0].receivedAtMs).toBe(7);
  });
});

describe('CProfileWebView', () => {
  it('samples cprofile windows and publishes function TopN plus the five built-in curves', async () => {
    let calls = 0;
    const protocol = {
      discoverComponents: async (): Promise<KBEngineComponentInfo[]> => [component],
      startProfileQuery: async (_component: KBEngineComponentInfo, options: { profileName: string; kind: 'cprofile'; timingLengthSeconds: number }): Promise<ProfileQueryResult[]> => {
        expect(options.kind).toBe('cprofile');
        expect(options.profileName).toBe('kode-cprofile');
        calls += 1;
        return calls === 1
          ? [{ componentType: 5, componentID: 9001n, kind: 'cprofile', timingLength: 10, rows }]
          : [];
      }
    };
    const view = new CProfileWebView(context, protocol);
    view.show();
    await flush();
    const panel = panelRegistry.panels[0];
    expect(panel.viewType).toBe('kbengine.cProfile');
    expect(panel.webview.html).toMatch(/Top ?N/);
    panelRegistry.fireMessage(panel, { command: 'start', componentKey: '5:9001', timingLengthSeconds: 10 });
    await flush();
    expect(calls).toBe(2);
    expect(lastState().rounds).toBe(1);
    expect(lastState().ranked[0]).toMatchObject({ name: 'slowHandler', totalTime: 2 });
    expect(lastState().builtInSeries.scriptCall).toEqual([1]);
    expect(lastState().builtInSeries.onTimer).toEqual([0.2]);
    view.dispose();
  });
});
