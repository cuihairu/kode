import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { KBEngineLogCollector } from '../src/logCollector';
import { LogHub } from '../src/backend/logHub';
import { LogViewerWebView } from '../src/logWebView';
import { LogEntry, LogLevel, LogParser, LogType } from '../src/backend/logParser';
import type * as vscode from 'vscode';
import {
  messages,
  memoryFileSystem,
  panelRegistry,
  Uri,
  ViewColumn,
  window as stubWindow,
  windowState,
  workspace as stubWorkspace
} from './helpers/vscodeStub';
import type { FakeWebviewPanel } from './helpers/vscodeStub';

// LogViewerWebView 的面板生命周期:show 的面板创建/复用/重建、经
// panelRegistry 捕获的 onDidReceiveMessage handler 驱动 handleMessage
// 六类消息、exportLogs 的保存对话框与内容落盘。collector 用可控假例
// (记录 connect/disconnect/clearLogs 调用、保留订阅回调可手动触发)。
// 面板由 fake-vscode 的 panelRegistry 默认工厂创建(阶段 4:不再
// monkey-patch 面板工厂),消息三通道直接读 windowState 入账。

const saveDialogUris: Array<vscode.Uri | undefined> = [];

const windowish = stubWindow as unknown as Record<string, unknown>;
const originalShowSaveDialog = windowish.showSaveDialog;

const originalWriteFile = stubWorkspace.fs.writeFile;

const entry = (over: Partial<LogEntry> = {}): LogEntry => ({
  id: 1,
  timestamp: new Date(Date.UTC(2026, 8, 24, 12, 0, 0)),
  component: 'cellapp',
  level: LogLevel.INFO,
  type: LogType.LOG_TYPE_NORMAL,
  message: 'entity created',
  raw: 'raw line',
  ...over
});

interface FakeCollector {
  collector: KBEngineLogCollector;
  emit(entry: LogEntry): void;
  stats(): { cleared: number; disconnected: number; connected: number };
  failConnect(message: string): void;
  setEntries(entries: LogEntry[]): void;
}

const makeFakeCollector = (): FakeCollector => {
  const listeners: Array<(entry: LogEntry) => void> = [];
  const state = {
    cleared: 0,
    disconnected: 0,
    connected: 0,
    connectError: null as string | null,
    entries: [] as LogEntry[]
  };
  const collector = {
    onLogEntry: (listener: (entry: LogEntry) => void) => {
      listeners.push(listener);
      return { dispose: () => undefined };
    },
    getLogEntries: () => [...state.entries],
    clearLogs: () => {
      state.cleared += 1;
      state.entries = [];
    },
    getStatusSummary: () => 'FAKE STATUS',
    connect: async () => {
      if (state.connectError !== null) {
        throw new Error(state.connectError);
      }
      state.connected += 1;
    },
    disconnect: () => {
      state.disconnected += 1;
    }
  } as unknown as KBEngineLogCollector;
  return {
    collector,
    emit: (logEntry: LogEntry) => {
      for (const listener of [...listeners]) {
        listener(logEntry);
      }
    },
    stats: () => ({ cleared: state.cleared, disconnected: state.disconnected, connected: state.connected }),
    failConnect: (message: string) => {
      state.connectError = message;
    },
    setEntries: (entries: LogEntry[]) => {
      state.entries = entries;
    }
  };
};

let fake: FakeCollector;

const makeWebView = () =>
  new LogViewerWebView({ extensionUri: Uri.file('/ext/root') } as unknown as vscode.ExtensionContext, fake.collector);

const currentPanel = (): FakeWebviewPanel =>
  panelRegistry.panels[panelRegistry.panels.length - 1];

const show = (): FakeWebviewPanel => {
  makeWebView().show();
  return currentPanel();
};

const send = (message: unknown): void => {
  panelRegistry.fireMessage(currentPanel(), message);
};

const until = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met before deadline');
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

beforeAll(() => {
  windowish.showSaveDialog = async () => saveDialogUris.shift();
});

afterAll(() => {
  windowish.showSaveDialog = originalShowSaveDialog;
  stubWorkspace.fs.writeFile = originalWriteFile;
  memoryFileSystem.reset();
});

beforeEach(() => {
  panelRegistry.reset();
  windowState.reset();
  saveDialogUris.length = 0;
  memoryFileSystem.reset();
  stubWorkspace.workspaceFolders = [];
  fake = makeFakeCollector();
});

afterEach(() => {
  stubWorkspace.fs.writeFile = originalWriteFile;
});

describe('LogViewerWebView.show', () => {
  it('renders hub history accumulated before the first open', () => {
    const webview = makeWebView();
    const hub = new LogHub({ flushIntervalMs: 0 });
    webview.subscribeLogHub(hub);
    hub.info({ source: 'process', component: 'baseapp', text: 'hub history' });
    hub.flush();

    webview.show();

    expect(webview['currentLogs' as keyof LogViewerWebView]).toHaveLength(1);
    expect(currentPanel().webview.html).toContain('hub history');
    hub.dispose();
  });

  it('creates the panel once with initial collector entries rendered', () => {
    fake.setEntries([entry({ id: 7, message: 'boot sequence' })]);
    const panel = show();

    expect(panelRegistry.panels).toHaveLength(1);
    expect(panel.viewType).toBe('kbengine.logViewer');
    expect(panel.title).toBe('KBEngine Logs');
    expect(panel.showOptions).toBe(ViewColumn.Two);
    expect((panel.options as { enableScripts: boolean }).enableScripts).toBe(true);
    expect(panel.messageListeners).toHaveLength(1);
    expect(panel.disposeListeners).toHaveLength(1);
    expect(panel.webview.html).toContain('<!DOCTYPE html>');
    expect(panel.webview.html).toContain('FAKE STATUS');
    expect(panel.webview.html).toContain('boot sequence');
  });

  it('renders the empty state when no logs exist', () => {
    const panel = show();

    expect(panel.webview.html).toContain('暂无日志');
  });

  it('reveals the existing panel instead of creating a second one', () => {
    const webview = makeWebView();
    webview.show();
    const panel = currentPanel();

    // panel 是实例私有状态:同一实例二次 show 走 reveal 分支
    webview.show();

    expect(panelRegistry.panels).toHaveLength(1);
    expect(panel.revealed).toBe(true);
  });

  it('builds a fresh panel after the previous one is disposed', () => {
    const webview = makeWebView();
    webview.show();
    const first = currentPanel();
    expect(first.disposeListeners).toHaveLength(1);

    panelRegistry.fireDispose(first);
    webview.show();
    const second = currentPanel();

    expect(panelRegistry.panels).toHaveLength(2);
    expect(second).not.toBe(first);
    expect(second.webview.html).toContain('<!DOCTYPE html>');
  });

  it('pushes collector entries into the live panel via appendLogs (KR-AUD-44)', async () => {
    const panel = show();
    const htmlBefore = panel.webview.html;
    fake.emit(entry({ id: 9, component: 'baseapp', message: 'live tail' }));

    // 热路径不再整页重渲:窗口内 html 不动,窗口末一次性增量追加
    expect(panel.webview.html).toBe(htmlBefore);
    await new Promise(resolve => setTimeout(resolve, 400));

    const appends = panel.webview.postedMessages
      .map(item => item.message as { command: string; events: Array<{ text: string; component: string }> })
      .filter(message => message.command === 'appendLogs');
    expect(appends).toHaveLength(1);
    expect(appends[0].events).toHaveLength(1);
    expect(appends[0].events[0].text).toBe('live tail');
    expect(appends[0].events[0].component).toBe('baseapp');
  });
});

describe('LogViewerWebView message handling', () => {
  it('replaces the whole filter and re-renders', () => {
    fake.setEntries([
      entry({ id: 1, level: LogLevel.INFO, message: 'keep calm' }),
      entry({ id: 2, level: LogLevel.ERROR, message: 'explode' })
    ]);
    const panel = show();

    send({
      command: 'filter',
      filter: { levels: [LogLevel.ERROR], components: [], keyword: '', useRegex: false }
    });

    expect(panel.webview.html).toContain('explode');
    expect(panel.webview.html).not.toContain('keep calm');
  });

  it('applies search keyword and regex flag on top of the current filter', () => {
    fake.setEntries([
      entry({ id: 1, message: 'hero spawned' }),
      entry({ id: 2, message: 'bot spawned' }),
      entry({ id: 3, message: 'world saved' })
    ]);
    const panel = show();

    send({ command: 'search', keyword: 'spawned', useRegex: false });
    expect(panel.webview.html).toContain('hero spawned');
    expect(panel.webview.html).not.toContain('world saved');

    send({ command: 'search', keyword: 'hero|world', useRegex: true });
    expect(panel.webview.html).toContain('hero spawned');
    expect(panel.webview.html).toContain('world saved');
    expect(panel.webview.html).not.toContain('bot spawned');
  });

  it('clears logs, notifies the collector and re-renders the empty state', () => {
    fake.setEntries([entry({ id: 1 })]);
    const panel = show();

    send({ command: 'clear' });

    expect(fake.stats().cleared).toBe(1);
    expect(panel.webview.html).toContain('暂无日志');
  });

  it('forwards disconnect to the collector', () => {
    show();
    send({ command: 'disconnect' });

    expect(fake.stats().disconnected).toBe(1);
  });

  it('connects through the collector without errors', async () => {
    show();
    send({ command: 'connect' });

    await until(() => fake.stats().connected === 1);
    expect(messages.error).toEqual([]);
  });

  it('surfaces collector connect failures through the error channel', async () => {
    fake.failConnect('port closed');
    show();
    send({ command: 'connect' });

    await until(() => messages.error.length === 1);
    expect(messages.error[0]).toBe('日志连接不可用: port closed');
  });

  it('stringifies non-Error connect rejections through the error channel', async () => {
    // connectCollector 的 catch 兜底臂:collector.connect 以裸字符串拒绝
    // (非 Error 实例)→ `error instanceof Error` 假 → String(error) 归一
    const oddCollector = {
      onLogEntry: () => ({ dispose: () => undefined }),
      getLogEntries: () => [],
      clearLogs: () => undefined,
      getStatusSummary: () => 'FAKE STATUS',
      connect: async () => {
        throw 'port closed';
      },
      disconnect: () => undefined
    } as unknown as KBEngineLogCollector;
    const webview = new LogViewerWebView(
      { extensionUri: Uri.file('/ext/root') } as unknown as vscode.ExtensionContext,
      oddCollector
    );
    webview.show();
    panelRegistry.fireMessage(currentPanel(), { command: 'connect' });

    await until(() => messages.error.length === 1);
    expect(messages.error[0]).toBe('日志连接不可用: port closed');
    webview.dispose();
  });
});

describe('LogViewerWebView exportLogs', () => {
  const logsPath = '/tmp/kode-export/logs.txt';
  const jsonPath = '/tmp/kode-export/logs.json';

  it('writes the formatted text export and reports success', async () => {
    fake.setEntries([
      entry({ id: 1, message: 'first line' }),
      entry({ id: 2, message: 'second line' })
    ]);
    show();
    saveDialogUris.push(Uri.file(logsPath));

    send({ command: 'export' });
    await until(() => messages.info.length === 1);

    const written = memoryFileSystem.files.get(logsPath) as Buffer;
    expect(written.toString('utf8')).toBe(
      [
        LogParser.formatLogEntry(entry({ id: 1, message: 'first line' })),
        LogParser.formatLogEntry(entry({ id: 2, message: 'second line' }))
      ].join('\n')
    );
    expect(messages.info[0]).toBe(`日志已导出到 ${logsPath}`);
  });

  it('writes pretty-printed json when the target ends with .json', async () => {
    const entries = [entry({ id: 3, message: 'json bound' })];
    fake.setEntries(entries);
    show();
    saveDialogUris.push(Uri.file(jsonPath));

    send({ command: 'export' });
    await until(() => messages.info.length === 1);

    const written = memoryFileSystem.files.get(jsonPath) as Buffer;
    expect(JSON.parse(written.toString('utf8'))).toEqual(
      entries.map(item => ({ ...item, timestamp: item.timestamp.toISOString() }))
    );
  });

  it('exports only the filtered subset', async () => {
    fake.setEntries([
      entry({ id: 1, component: 'cellapp', message: 'cell line' }),
      entry({ id: 2, component: 'baseapp', message: 'base line' })
    ]);
    const panel = show();
    send({
      command: 'filter',
      filter: {
        levels: [],
        components: ['baseapp'],
        keyword: '',
        useRegex: false
      }
    });
    saveDialogUris.push(Uri.file(logsPath));

    send({ command: 'export' });
    await until(() => messages.info.length === 1);

    const written = memoryFileSystem.files.get(logsPath) as Buffer;
    expect(written.toString('utf8')).toContain('base line');
    expect(written.toString('utf8')).not.toContain('cell line');
    expect(panel.webview.html).toContain('base line');
  });

  it('does nothing when the save dialog is cancelled', async () => {
    fake.setEntries([entry({ id: 1 })]);
    show();
    saveDialogUris.push(undefined);

    send({ command: 'export' });
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(memoryFileSystem.files.size).toBe(0);
    expect(messages.info).toEqual([]);
    expect(messages.error).toEqual([]);
  });

  it('reports write failures through the error channel', async () => {
    fake.setEntries([entry({ id: 1 })]);
    show();
    saveDialogUris.push(Uri.file(logsPath));
    stubWorkspace.fs.writeFile = async () => {
      throw new Error('disk full');
    };

    send({ command: 'export' });
    await until(() => messages.error.length === 1);

    expect(messages.error[0]).toBe('导出日志失败: Error: disk full');
    expect(messages.info).toEqual([]);
  });
});

describe('LogViewerWebView webview console messages', () => {
  it('ingests leveled page messages through LogHub and streams them to the panel', () => {
    const hub = new LogHub({ flushIntervalMs: 0 });
    const webview = new LogViewerWebView(
      { extensionUri: Uri.file('/ext/root') } as unknown as vscode.ExtensionContext,
      fake.collector,
      hub
    );
    webview.subscribeLogHub(hub);
    webview.show();
    const livePanel = currentPanel();

    panelRegistry.fireMessage(livePanel, { command: 'webviewLog', level: 'debug', timestamp: 1, origin: 'page-a', text: 'page debug' });
    panelRegistry.fireMessage(livePanel, { command: 'webviewLog', level: 'error', timestamp: 2, origin: 'page-a', text: 'page error' });
    hub.flush();

    expect(hub.getRetained().map(event => [event.source, event.component, event.level, event.origin])).toEqual([
      ['webview', 'webview', 0, 'page-a'],
      ['webview', 'webview', 3, 'page-a']
    ]);
    const appendedMessages = panelRegistry.panels.map(panel => panel.webview.postedMessages)
      .flat()
      .map(record => record.message)
      .filter(message => (message as { command?: string }).command === 'appendLogs') as
      Array<{ events: Array<{ text: string }> }>;
    expect(appendedMessages.flatMap(message => message.events.map(event => event.text)))
      .toEqual(['page debug', 'page error']);
    hub.dispose();
    webview.dispose();
    panelRegistry.fireDispose(livePanel);
    const switchedPanel = show();
    expect(switchedPanel.webview.html).not.toContain('page error');
  });
});

describe('LogViewerWebView 发送积压上限(IDE-RES-006)', () => {
  it('页面暂停消费时发送队列有界:在途只留一批,合并丢弃量可观测,消费恢复后补发最新', async () => {
    const hub = new LogHub({ flushIntervalMs: 0 });
    const webview = makeWebView();
    webview.subscribeLogHub(hub);
    webview.show();
    const panel = currentPanel();

    // 页面暂停消费:第一条 postMessage 挂起不 settle(后续若发出立即 settle)
    let releaseFirst!: (value: boolean) => void;
    const posted: Array<{ message: { command?: string; events?: Array<{ text: string }>; webviewDropped?: number } }> = [];
    panel.webview.postMessage = (message: unknown) => {
      posted.push({ message: message as typeof posted[number]['message'] });
      return new Promise<boolean>(resolve => {
        if (posted.length === 1) {
          releaseFirst = resolve;
        } else {
          resolve(true);
        }
      });
    };

    hub.info({ source: 'process', component: 'baseapp', text: 'batch-1' });
    hub.flush();
    hub.info({ source: 'process', component: 'baseapp', text: 'batch-2' });
    hub.flush();
    hub.info({ source: 'process', component: 'baseapp', text: 'batch-3' });
    hub.flush();

    // 在途未 settle:宿主不再逐批堆发——只有第一条真发出(发送积压有界)
    expect(posted).toHaveLength(1);
    expect(posted[0].message.events?.map(event => event.text)).toEqual(['batch-1']);
    // 暂停期间宿主保持响应:onBatch 同步路径轻量,事件仍全量进宿主侧缓冲
    expect(webview['currentLogs' as keyof LogViewerWebView]).toHaveLength(3);

    // 消费恢复:第一条 settle 后,待发槽里的最新批(batch-3)补发,
    // 被顶替的 batch-2 丢弃量随批可观测(webviewDropped=1)
    releaseFirst(true);
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    expect(posted).toHaveLength(2);
    expect(posted[1].message.events?.map(event => event.text)).toEqual(['batch-3']);
    expect(posted[1].message.webviewDropped).toBe(1);

    hub.dispose();
    webview.dispose();
  });

  it('消费正常时逐批直发不合并:无在途挂起即走旧节拍', async () => {
    const hub = new LogHub({ flushIntervalMs: 0 });
    const webview = makeWebView();
    webview.subscribeLogHub(hub);
    webview.show();
    const panel = currentPanel();

    hub.info({ source: 'process', component: 'baseapp', text: 'solo-1' });
    hub.flush();
    // 上一批 settle(async 立即)后再来下一批:直发不进槽
    await new Promise(resolve => setImmediate(resolve));
    hub.info({ source: 'process', component: 'baseapp', text: 'solo-2' });
    hub.flush();
    await new Promise(resolve => setImmediate(resolve));

    const appended = panel.webview.postedMessages
      .map(record => record.message as { command?: string; events?: Array<{ text: string }>; webviewDropped?: number })
      .filter(message => message.command === 'appendLogs');
    expect(appended.map(message => message.events?.map(event => event.text))).toEqual([['solo-1'], ['solo-2']]);
    expect(appended.every(message => (message.webviewDropped ?? 0) === 0)).toBe(true);
    hub.dispose();
    webview.dispose();
  });

  it('opens a failed launch at its first error, excluding another launch of the same component', () => {
    const hub = new LogHub();
    const viewer = makeWebView();
    viewer.subscribeLogHub(hub);
    hub.stdout({ source: 'stdout', component: 'dbmgr', origin: 'old-launch', text: 'old failure' });
    hub.stdout({ source: 'stdout', component: 'dbmgr', origin: 'current-launch', text: 'dbmgr-1: [ERROR]: database unavailable' });
    hub.flush();
    viewer.show('dbmgr', 'current-launch');
    const html = currentPanel().webview.html;
    expect(html).toContain('id="first-launch-error" class="log-entry level-error"');
    expect(html).toContain('database unavailable');
    expect(html).not.toContain('old failure');
    hub.dispose();
  });
});
