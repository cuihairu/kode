import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NetworkProfileWebView,
  clampTimingLengthSeconds
} from '../src/networkProfileWebView';
import {
  buildAvgScatter,
  fattestRow,
  pushSample,
  rankByBytes,
  sendRateSeries,
  RATE_SAMPLE_CAP,
  type NetworkProfileSample
} from '../src/networkProfileModel';
import type {
  KBEngineComponentInfo,
  NetworkProfileRow,
  ProfileQueryResult
} from '../src/backend/kbengineProtocol';
import { Uri, type ExtensionContext } from './fake-vscode/core';
import { panelRegistry } from './fake-vscode/panelRegistry';

// KB-VIS-006 network bandwidth/packet-size ranking faces: the pure model
// (window ranking, lifetime-avg scatter, honest fattest row, rate series) and
// the panel (manual start = the deliberate switch, back-to-back sampling
// rounds, a silent round stops with the explicit no-response face).

const component: KBEngineComponentInfo = {
  uid: 1000,
  username: 'tester',
  componentType: 5,
  componentID: 9001n,
  componentIDEx: 0n,
  globalOrderID: 0,
  groupOrderID: 1,
  genuuidSections: 0,
  intaddr: '127.0.0.1',
  intport: 42006,
  extaddr: '127.0.0.1',
  extport: 0,
  extaddrEx: '',
  pid: 5001,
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
  componentName: 'cellapp',
  fullName: 'cellapp1'
};

const rowsA: NetworkProfileRow[] = [
  {
    name: 'onUpdateVital',
    sendCount: 50,
    sendSize: 5000,
    sendAverageSize: 100,
    totalSendSize: 5000,
    totalSendCount: 50,
    recvCount: 8,
    recvSize: 800,
    recvAverageSize: 100,
    totalRecvSize: 800,
    totalRecvCount: 8
  },
  {
    name: 'Loginapp::login',
    sendCount: 9,
    sendSize: 900,
    sendAverageSize: 100,
    totalSendSize: 900,
    totalSendCount: 9,
    recvCount: 24,
    recvSize: 2400,
    recvAverageSize: 100,
    totalRecvSize: 2400,
    totalRecvCount: 24
  },
  {
    name: 'silentMessage',
    sendCount: 0,
    sendSize: 0,
    sendAverageSize: 0,
    totalSendSize: 0,
    totalSendCount: 0,
    recvCount: 0,
    recvSize: 0,
    recvAverageSize: 0,
    totalRecvSize: 0,
    totalRecvCount: 0
  }
];

const makeResult = (rows: NetworkProfileRow[], timingLength = 10): ProfileQueryResult => ({
  componentType: component.componentType,
  componentID: component.componentID,
  kind: 'networkprofile',
  timingLength,
  rows
});

const context: ExtensionContext = { subscriptions: [], extensionUri: Uri.file('/tmp') };

const lastState = (panelIndex = 0) => {
  const messages = panelRegistry.panels[panelIndex].webview.postedMessages;
  const message = messages.at(-1)?.message as Record<string, unknown>;
  expect(message.command).toBe('state');
  return message;
};

const flush = async () => {
  // a macrotask lets the whole microtask chain (sampling loop iterations)
  // drain before assertions
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
};

beforeEach(() => {
  panelRegistry.reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('networkProfileModel', () => {
  it('ranks by window bytes, drops silent rows and derives the per-window rate', () => {
    const send = rankByBytes(rowsA, 'send', 10);
    expect(send.map(row => row.name)).toEqual(['onUpdateVital', 'Loginapp::login']);
    expect(send[0].size).toBe(5000);
    expect(send[0].bytesPerSecond).toBe(500);
    expect(send.map(row => row.name)).not.toContain('silentMessage');

    const recv = rankByBytes(rowsA, 'recv', 10);
    expect(recv.map(row => row.name)).toEqual(['Loginapp::login', 'onUpdateVital']);
    expect(recv[0].bytesPerSecond).toBe(240);
    // a zero timing length divides by 1 rather than producing Infinity
    expect(rankByBytes(rowsA, 'send', 0)[0].bytesPerSecond).toBe(5000);
  });

  it('caps the ranking at the requested limit', () => {
    const many: NetworkProfileRow[] = Array.from({ length: 15 }, (_, i) => ({
      name: `msg${i}`,
      sendCount: 1,
      sendSize: 100 - i,
      sendAverageSize: 100 - i,
      totalSendSize: 100 - i,
      totalSendCount: 1,
      recvCount: 0,
      recvSize: 0,
      recvAverageSize: 0,
      totalRecvSize: 0,
      totalRecvCount: 0
    }));
    const ranked = rankByBytes(many, 'send', 10, 10);
    expect(ranked).toHaveLength(10);
    expect(ranked[0].name).toBe('msg0');
  });

  it('builds the average size scatter from the combined traffic top', () => {
    const scatter = buildAvgScatter(rowsA);
    // combined traffic order: 5800 > 3300 > 0
    expect(scatter.map(point => point.name)).toEqual(['onUpdateVital', 'Loginapp::login', 'silentMessage']);
    expect(scatter[0]).toEqual({ name: 'onUpdateVital', sendAverageSize: 100, recvAverageSize: 100 });
  });

  it('fattest prefers combined traffic and yields null for an all-quiet sample', () => {
    // onUpdateVital has the larger send (5000) but Loginapp::login the larger
    // combined traffic is still smaller (900+2400=3300 vs 5000+800=5800)
    expect(fattestRow(rowsA)?.name).toBe('onUpdateVital');
    expect(fattestRow([rowsA[2]])).toBeNull();
  });

  it('derives the rate series and pauses on absent names', () => {
    const samples: NetworkProfileSample[] = [
      { receivedAtMs: 0, timingLengthSeconds: 10, rows: rowsA },
      { receivedAtMs: 10_000, timingLengthSeconds: 5, rows: [rowsA[1]] }
    ];
    const series = sendRateSeries(samples, 'onUpdateVital');
    expect(series).toEqual([500, null]);
    expect(sendRateSeries(samples, 'Loginapp::login')).toEqual([90, 180]);
  });

  it('keeps the sample ring at the cap', () => {
    let samples: NetworkProfileSample[] = [];
    for (let i = 0; i < RATE_SAMPLE_CAP + 4; i++) {
      samples = pushSample(samples, { receivedAtMs: i, timingLengthSeconds: 10, rows: rowsA });
    }
    expect(samples).toHaveLength(RATE_SAMPLE_CAP);
    expect(samples[0].receivedAtMs).toBe(4);
  });

  it('clamps the sampling window into 5-60s with default 10', () => {
    expect(clampTimingLengthSeconds(1)).toBe(5);
    expect(clampTimingLengthSeconds(120)).toBe(60);
    expect(clampTimingLengthSeconds(15)).toBe(15);
    expect(clampTimingLengthSeconds(undefined)).toBe(10);
    expect(clampTimingLengthSeconds(Number.NaN)).toBe(10);
  });
});

describe('NetworkProfileWebView', () => {
  it('renders the panel and lists discovered components', async () => {
    const protocol = {
      discoverComponents: async (): Promise<KBEngineComponentInfo[]> => [component],
      startProfileQuery: async (): Promise<ProfileQueryResult[]> => []
    };
    const webview = new NetworkProfileWebView(context, protocol);
    webview.show();
    await flush();

    const panel = panelRegistry.panels[0];
    expect(panel.viewType).toBe('kbengine.networkProfile');
    expect(panel.webview.html).toContain('<canvas id="send-bars"');
    expect(panel.webview.html).toContain("<canvas id=\"scatter\" class=\"np-chart\">");
    expect(panel.webview.html).toContain("vscode.postMessage({\n      command: 'start',");
    const state = lastState();
    expect(state.components).toEqual([
      { key: '5:9001', name: 'cellapp1', address: '127.0.0.1:42006' }
    ]);
    expect(state.sampling).toBe(false);
    expect(state.rounds).toBe(0);
    expect(state.fattest).toBeNull();
    expect(state.error).toBeNull();
  });

  it('samples back-to-back rounds and posts ranking, scatter, rate series and table', async () => {
    let calls = 0;
    const optionsSeen: Array<Record<string, unknown>> = [];
    const protocol = {
      discoverComponents: async (): Promise<KBEngineComponentInfo[]> => [component],
      startProfileQuery: async (
        _component: KBEngineComponentInfo,
        options: { profileName: string; kind: 'networkprofile'; timingLengthSeconds: number }
      ): Promise<ProfileQueryResult[]> => {
        calls += 1;
        optionsSeen.push({ ...options });
        // two honest rounds, then a silent round stops the loop
        return calls <= 2 ? [makeResult(rowsA, 10)] : [];
      }
    };
    const webview = new NetworkProfileWebView(context, protocol);
    webview.show();
    await flush();

    panelRegistry.fireMessage(panelRegistry.panels[0], {
      command: 'start',
      componentKey: '5:9001',
      timingLengthSeconds: 10
    });
    await flush();

    expect(calls).toBe(3);
    expect(optionsSeen.every(option => option.kind === 'networkprofile')).toBe(true);
    expect(optionsSeen.every(option => option.profileName === 'kode-netprofile')).toBe(true);
    const state = lastState();
    // the silent third round stopped sampling with the explicit face
    expect(state.sampling).toBe(false);
    expect(state.rounds).toBe(2);
    expect(String(state.error?.message).length).toBeGreaterThan(0);
    const ranking = state.ranking as { send: Array<{ name: string; bytesPerSecond: number }> };
    expect(ranking.send.map(row => row.name)).toEqual(['onUpdateVital', 'Loginapp::login']);
    expect(ranking.send[0].bytesPerSecond).toBe(500);
    expect((state.fattest as Record<string, unknown>).name).toBe('onUpdateVital');
    const rateSeries = state.rateSeries as Record<string, Array<number | null>>;
    expect(rateSeries['onUpdateVital']).toEqual([500, 500]);
    const tableRows = state.tableRows as Array<{ name: string; sendSize: number }>;
    expect(tableRows[0].name).toBe('onUpdateVital');
  });

  it('clamps a mistyped sampling window and reports it in state', async () => {
    const protocol = {
      discoverComponents: async (): Promise<KBEngineComponentInfo[]> => [component],
      startProfileQuery: async (): Promise<ProfileQueryResult[]> => []
    };
    const webview = new NetworkProfileWebView(context, protocol);
    webview.show();
    await flush();
    panelRegistry.fireMessage(panelRegistry.panels[0], {
      command: 'start',
      componentKey: '5:9001',
      timingLengthSeconds: 1
    });
    await flush();
    const state = lastState();
    expect(state.timingLengthSeconds).toBe(5);
  });

  it('start with an unknown component reports the error face without sampling', async () => {
    const protocol = {
      discoverComponents: async (): Promise<KBEngineComponentInfo[]> => [component],
      startProfileQuery: async (): Promise<ProfileQueryResult[]> => []
    };
    const webview = new NetworkProfileWebView(context, protocol);
    webview.show();
    await flush();
    panelRegistry.fireMessage(panelRegistry.panels[0], {
      command: 'start',
      componentKey: 'missing',
      timingLengthSeconds: 10
    });
    await flush();
    const state = lastState();
    expect(state.sampling).toBe(false);
    expect(String((state.error as Record<string, unknown>).message).length).toBeGreaterThan(0);
  });
});
