import { describe, expect, it, vi } from 'vitest';

// MEMTRACE-PANEL-002: when a command lands straight on the Memory Tracing
// tab, the webview script posts its traceTab target request during script
// load — before the ready handshake — and the panel's started gate dropped
// it, so the target select rendered empty until the user toggled tabs. The
// fix posts the target projection once on ready. The vscode surface the
// docked attach path touches is narrow (workspace.getConfiguration +
// env.language), stubbed at the module boundary; the panel drives real
// production deps, so the test disposes it to stop the sampling timer.

type MessageListener = (message: unknown) => void;

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({
      get: (_key: string, fallback: unknown) => fallback
    })
  },
  env: { language: 'en' },
  ViewColumn: { Beside: 2 },
  window: {
    createWebviewPanel: vi.fn(),
    showWarningMessage: vi.fn()
  }
}));

const { MemoryMonitorPanel } = await import('../src/memoryMonitorPanel');

const makeView = (): {
  view: {
    webview: {
      options: Record<string, unknown>;
      html: string;
      postMessage: ReturnType<typeof vi.fn>;
      onDidReceiveMessage: (listener: MessageListener) => { dispose(): void };
    };
    onDidDispose: (listener: () => void) => { dispose(): void };
  };
  listeners: MessageListener[];
  posted: Array<Record<string, unknown>>;
} => {
  const listeners: MessageListener[] = [];
  const posted: Array<Record<string, unknown>> = [];
  const view = {
    webview: {
      options: {} as Record<string, unknown>,
      html: '',
      postMessage: vi.fn((message: unknown) => {
        posted.push(message as Record<string, unknown>);
        return Promise.resolve(true);
      }),
      onDidReceiveMessage: (listener: MessageListener) => {
        listeners.push(listener);
        return { dispose: () => undefined };
      }
    },
    onDidDispose: () => ({ dispose: () => undefined })
  };
  return { view, listeners, posted };
};

const traceDeps = {
  getTargets: () => [
    {
      key: 'cellapp:33301',
      label: 'kbengine.xml (127.0.0.1:33301)',
      host: '127.0.0.1',
      port: 33301,
      password: ''
    }
  ],
  getState: () => 'open',
  intervalSeconds: () => 6
};

describe('MemoryMonitorPanel trace tab targets init (MEMTRACE-PANEL-002)', () => {
  it('command landing straight on the tracing tab: targets posted on ready without a tab toggle', () => {
    const panel = new MemoryMonitorPanel(traceDeps);
    try {
      // Command entry arms the tab for the next attach (render renders the
      // trace tab active straight away).
      panel.markTraceTabActive();
      const { view, listeners, posted } = makeView();
      panel.resolveWebviewView(view as never);
      expect(view.webview.html).toContain('traceInitialTab');

      // The webview script fires traceTab during script load — before the
      // ready handshake — and the started gate drops it (the bug face).
      for (const listener of listeners) {
        listener({ command: 'traceTab', value: true });
      }
      expect(posted.some(m => m.command === 'traceTargets')).toBe(false);

      // Ready handshake: the projection must arrive without any tab toggle.
      for (const listener of listeners) {
        listener({ command: 'ready' });
      }
      const targets = posted.find(m => m.command === 'traceTargets');
      expect(targets).toBeDefined();
      const rows = targets?.targets as Array<{ key: string; available: boolean }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ key: 'cellapp:33301', available: true });
    } finally {
      panel.dispose();
    }
  });

  it('panel built without trace deps: ready posts no traceTargets (honest not-wired face)', () => {
    const panel = new MemoryMonitorPanel();
    try {
      const { view, listeners, posted } = makeView();
      panel.resolveWebviewView(view as never);
      for (const listener of listeners) {
        listener({ command: 'ready' });
      }
      expect(posted.some(m => m.command === 'traceTargets')).toBe(false);
      expect(view.webview.html).toContain('traceWired');
    } finally {
      panel.dispose();
    }
  });
});
