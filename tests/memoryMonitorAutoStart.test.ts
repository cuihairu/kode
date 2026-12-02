import { describe, expect, it, vi } from 'vitest';

// MEMMON-AUTO-001 (kbengine.memoryMonitor.autoStart = off/panel/background):
// pure-face tests for the auto-start wiring. The vscode module is stubbed at
// the boundary (workspace configuration read + workspace.onDidChangeConfigur-
// ation registration); the telnet service is a fake exposing only the two
// members the wiring reads (getTargets/getState/onDidChange). The panel-side
// controller rebind/resend behavior lives in memoryMonitorPanel.test.ts —
// here we prove the mode matrix and the edge trigger.

type ProbeState = 'unconfigured' | 'closed' | 'open' | 'auth-required' | 'auth-rejected' | 'connected';

interface FakeTarget {
  key: string;
  component: string;
}

class FakeTelnet {
  private readonly changeListeners: Array<() => void> = [];
  targets: FakeTarget[] = [{ key: 'cellapp:20010', component: 'cellapp' }];
  states = new Map<string, ProbeState>([['cellapp:20010', 'closed']]);

  getTargets(): FakeTarget[] {
    return this.targets;
  }

  getState(key: string): ProbeState {
    return this.states.get(key) ?? 'closed';
  }

  get onDidChange(): { event: (listener: () => void) => { dispose(): void } } {
    return {
      event: (listener: () => void) => {
        this.changeListeners.push(listener);
        return {
          dispose: (): void => {
            const index = this.changeListeners.indexOf(listener);
            if (index >= 0) {
              this.changeListeners.splice(index, 1);
            }
          }
        };
      }
    };
  }

  setState(key: string, state: ProbeState): void {
    this.states.set(key, state);
    for (const listener of [...this.changeListeners]) {
      listener();
    }
  }
}

const configValues = new Map<string, unknown>();

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: (_section: string) => ({
      get: (key: string, fallback: unknown) => {
        const full = `kbengine.${key}`;
        return configValues.has(full) ? configValues.get(full) : fallback;
      }
    }),
    onDidChangeConfiguration: vi.fn(() => ({ dispose: () => {} }))
  },
  ExtensionContext: class {}
}));

const { readAutoStartMode, hasLiveTelnetTarget, wireMemoryMonitorAutoStart } = await import(
  '../src/memoryMonitorAutoStart'
);

interface PanelFake {
  ensureBackgroundController: ReturnType<typeof vi.fn>;
  hasBackgroundController: ReturnType<typeof vi.fn>;
  openPanel: ReturnType<typeof vi.fn>;
}

const makePanelFake = (withController = false): PanelFake => ({
  ensureBackgroundController: vi.fn(),
  hasBackgroundController: vi.fn(() => withController),
  openPanel: vi.fn()
});

const wire = (service: FakeTelnet, panel: PanelFake) => {
  const disposables: Array<{ dispose(): void }> = [];
  const disposable = wireMemoryMonitorAutoStart(
    { subscriptions: disposables } as never,
    {
      service: {
        getTargets: () => service.getTargets(),
        getState: (key: string) => service.getState(key),
        onDidChange: service.onDidChange.event
      } as never,
      panel: {
        ensureBackgroundController: panel.ensureBackgroundController,
        hasBackgroundController: panel.hasBackgroundController,
        openPanel: panel.openPanel,
        flag: { suppressed: false }
      }
    }
  );
  return { disposable, disposables };
};

describe('memoryMonitorAutoStart', () => {
  it('readAutoStartMode defaults to off and passes through valid modes only', () => {
    configValues.delete('kbengine.memoryMonitor.autoStart');
    expect(readAutoStartMode()).toBe('off');
    configValues.set('kbengine.memoryMonitor.autoStart', 'background');
    expect(readAutoStartMode()).toBe('background');
    configValues.set('kbengine.memoryMonitor.autoStart', 'bogus');
    expect(readAutoStartMode()).toBe('off');
    configValues.delete('kbengine.memoryMonitor.autoStart');
  });

  it('hasLiveTelnetTarget is true for open/auth-required/connected only', () => {
    const service = new FakeTelnet();
    expect(hasLiveTelnetTarget(service as never)).toBe(false);
    service.setState('cellapp:20010', 'open');
    expect(hasLiveTelnetTarget(service as never)).toBe(true);
    service.setState('cellapp:20010', 'auth-rejected');
    expect(hasLiveTelnetTarget(service as never)).toBe(false);
    service.setState('cellapp:20010', 'connected');
    expect(hasLiveTelnetTarget(service as never)).toBe(true);
  });

  it('off mode: nothing fires even on the closed→live edge', () => {
    const service = new FakeTelnet();
    const panel = makePanelFake();
    const { disposable } = wire(service, panel);
    service.setState('cellapp:20010', 'open');
    expect(panel.openPanel).not.toHaveBeenCalled();
    expect(panel.ensureBackgroundController).not.toHaveBeenCalled();
    disposable.dispose();
  });

  it('panel mode: auto-opens on the live edge', () => {
    configValues.set('kbengine.memoryMonitor.autoStart', 'panel');
    const service = new FakeTelnet();
    const panel = makePanelFake();
    const { disposable } = wire(service, panel);
    service.setState('cellapp:20010', 'open');
    expect(panel.openPanel).toHaveBeenCalledTimes(1);
    disposable.dispose();
    configValues.delete('kbengine.memoryMonitor.autoStart');
  });

  it('background mode: builds the silent controller on the live edge', () => {
    configValues.set('kbengine.memoryMonitor.autoStart', 'background');
    const service = new FakeTelnet();
    const panel = makePanelFake();
    const { disposable } = wire(service, panel);
    service.setState('cellapp:20010', 'open');
    expect(panel.ensureBackgroundController).toHaveBeenCalledTimes(1);
    disposable.dispose();
    configValues.delete('kbengine.memoryMonitor.autoStart');
  });

  it('panel mode is edge-triggered: a stable live state never re-opens', () => {
    configValues.set('kbengine.memoryMonitor.autoStart', 'panel');
    const service = new FakeTelnet();
    const panel = makePanelFake();
    const { disposable } = wire(service, panel);
    service.setState('cellapp:20010', 'open');
    service.setState('cellapp:20010', 'connected'); // still live, not a new edge
    expect(panel.openPanel).toHaveBeenCalledTimes(1);
    disposable.dispose();
    configValues.delete('kbengine.memoryMonitor.autoStart');
  });

  it('background mode starts when the config flips to background while already live', async () => {
    configValues.set('kbengine.memoryMonitor.autoStart', 'off');
    const service = new FakeTelnet();
    const panel = makePanelFake();
    const { disposable } = wire(service, panel);
    service.setState('cellapp:20010', 'open'); // live while off → nothing
    expect(panel.ensureBackgroundController).not.toHaveBeenCalled();
    configValues.set('kbengine.memoryMonitor.autoStart', 'background');
    // Fire the registered config watcher directly: the mocked
    // onDidChangeConfiguration captures the listener.
    const vscodeMock: { workspace: { onDidChangeConfiguration: unknown } } = await vi.importMock(
      'vscode'
    );
    const configWatch = (vscodeMock.workspace.onDidChangeConfiguration as ReturnType<typeof vi.fn>)
      .mock.calls.at(-1)?.[0] as (event: { affectsConfiguration(s: string): boolean }) => void;
    configWatch({ affectsConfiguration: (s: string) => s === 'kbengine.memoryMonitor.autoStart' });
    expect(panel.ensureBackgroundController).toHaveBeenCalledTimes(1);
    disposable.dispose();
    configValues.delete('kbengine.memoryMonitor.autoStart');
  });
});
