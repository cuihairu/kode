import * as fs from 'fs';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_TARGET_ID,
  formatInstanceScopeLabel,
  instanceScopeId,
  KBEngineServerManager,
  parseServerKey,
  SERVER_COMPONENTS,
  ServerStatus,
  type ServerComponent
} from '../src/serverManager';
import type * as vscode from 'vscode';
import { window as stubWindow, workspace as stubWorkspace } from './helpers/vscodeStub';
import { FakeComponentBin } from './sim/fakeComponentBin';
import { killProcessTree } from '../src/backend/processManager';

// IDE-UX-007/008 instance identity: registry keys carry the instance scope
// (profile + config root) so A/B projects using the same-named component stay
// distinguishable; stop/re-probe/tree/attach faces all resolve the concrete
// instance. Real processes via FakeComponentBin, zero mocks for the process
// layer; vscodeStub patched only for config reads and output channels.

interface ConfigTable {
  [key: string]: unknown;
}

const configTable: ConfigTable = {};
const channels: Array<{ name: string; lines: string[]; disposed: boolean }> = [];
const messages = { info: [] as string[], warning: [] as string[], error: [] as string[] };

const windowish = stubWindow as unknown as Record<string, unknown>;
const patchedKeys = [
  'createOutputChannel',
  'showInformationMessage',
  'showWarningMessage',
  'showErrorMessage'
];

let root = '';
let currentManager: KBEngineServerManager | undefined;

const until = async (predicate: () => boolean, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met before deadline');
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
};

const machineComponent = (): ServerComponent =>
  SERVER_COMPONENTS.find(component => component.name === 'machine') as ServerComponent;

// Minimal Map-backed memento: the profile store reads the profiles table and
// the active id; update() lands writes so a test can switch profiles mid-flight.
const makeMemento = (table: Record<string, unknown> = {}): vscode.Memento => ({
  get: <T>(key: string): T | undefined => (key in table ? (table[key] as T) : undefined),
  update: async (key: string, value: unknown) => {
    table[key] = value;
  },
  keys: () => Object.keys(table)
} as unknown as vscode.Memento);

const makeManager = (memento?: vscode.Memento): KBEngineServerManager => {
  const manager = new KBEngineServerManager(
    { workspaceState: memento } as unknown as vscode.ExtensionContext
  );
  currentManager = manager;
  return manager;
};

const channelText = (fragment: string): string => {
  const channel = channels.find(item => item.name.includes(fragment));
  expect(channel, `channel ${fragment} exists`).toBeTruthy();
  return (channel as { lines: string[] }).lines.join('');
};

let bin: FakeComponentBin;

const writeScript = (name: string, behavior: Parameters<FakeComponentBin['write']>[1]): string =>
  bin.write(name, behavior);

beforeAll(() => {
  windowish.createOutputChannel = (name: string) => {
    const channel = { name, lines: [] as string[], disposed: false };
    channels.push(channel);
    return {
      append: (value: string) => {
        channel.lines.push(value);
      },
      appendLine: (value: string) => {
        channel.lines.push(`${value}\n`);
      },
      show: () => undefined,
      dispose: () => {
        channel.disposed = true;
      }
    };
  };
  const record = (bucket: string[]) => async (message: string) => {
    bucket.push(message);
    return undefined;
  };
  windowish.showInformationMessage = record(messages.info);
  windowish.showWarningMessage = record(messages.warning);
  windowish.showErrorMessage = record(messages.error);

  (stubWorkspace as unknown as Record<string, unknown>).getConfiguration = () => ({
    get: (key: string, defaultValue: unknown) =>
      key in configTable ? configTable[key] : defaultValue
  });
});

afterAll(() => {
  for (const key of patchedKeys) {
    delete windowish[key];
  }
  delete (stubWorkspace as unknown as Record<string, unknown>).getConfiguration;
});

beforeEach(async () => {
  bin = await FakeComponentBin.create();
  root = bin.root;
  fs.mkdirSync(path.join(root, 'ws', 'cfg'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ws', 'cfgB'), { recursive: true });

  configTable.binPath = bin.binPath;
  configTable.assetsRoot = path.join(root, 'ws', 'cfg');

  channels.length = 0;
  messages.info.length = 0;
  messages.warning.length = 0;
  messages.error.length = 0;

  stubWorkspace.workspaceFolders = [
    { uri: { fsPath: path.join(root, 'ws') } as vscode.Uri, name: 'ws', index: 0 }
  ];
}, 20000);

afterEach(async () => {
  const running = currentManager?.getRunningServers();
  if (running) {
    for (const server of running.values()) {
      try {
        await killProcessTree(server.process.pid ?? 0, 'SIGKILL', server.process);
      } catch {
        // process already gone
      }
    }
    await until(
      () => (currentManager as KBEngineServerManager).getRunningServers().size === 0,
      2000
    ).catch(() => undefined);
  }
  currentManager = undefined;
  stubWorkspace.workspaceFolders = [];
  fs.rmSync(root, { recursive: true, force: true });
}, 20000);

describe('instance scope helpers (IDE-UX-007)', () => {
  it('builds the scope id from profile id and config root', () => {
    expect(instanceScopeId('prof-a', '/projA')).toBe('prof-a@/projA');
    expect(instanceScopeId(null, '/projA')).toBe('-@/projA');
    expect(instanceScopeId('prof-a', null)).toBe('prof-a@-');
    expect(instanceScopeId(null, null)).toBe('-@-');
  });

  it('labels a scope for the tree face', () => {
    expect(formatInstanceScopeLabel('prof-a@/projA')).toBe('prof-a');
    expect(formatInstanceScopeLabel('-@/home/user/assets')).toBe('assets');
    expect(formatInstanceScopeLabel('-@-')).toBe('-');
  });

  it('parses scoped keys back into component, target, and scope', () => {
    expect(parseServerKey(`machine::prof-a@/projA`)).toEqual({
      componentName: 'machine',
      targetId: DEFAULT_TARGET_ID,
      scopeId: `prof-a@/projA`
    });
    expect(parseServerKey(`machine#t1::prof-b@/projB`)).toEqual({
      componentName: 'machine',
      targetId: 't1',
      scopeId: `prof-b@/projB`
    });
    // legacy forms unchanged
    expect(parseServerKey('machine')).toEqual({ componentName: 'machine', targetId: DEFAULT_TARGET_ID });
    expect(parseServerKey('machine#t2')).toEqual({ componentName: 'machine', targetId: 't2' });
  });
});

describe('scoped instance registry (IDE-UX-007)', () => {
  it('keeps two same-named instances from different config roots separate', async () => {
    writeScript('machine', { kind: 'run' });
    const manager = makeManager();

    expect(await manager.startComponent(machineComponent())).toBe(true);
    const scopeA = manager.getInstanceScopeId();
    expect(scopeA).toBe(`-@${path.join(root, 'ws', 'cfg')}`);

    // switch the config root: the same component now belongs to project B
    configTable.assetsRoot = path.join(root, 'ws', 'cfgB');
    expect(await manager.startComponent(machineComponent())).toBe(true);

    const running = manager.getRunningServers();
    expect(running.size).toBe(2);
    const instances = manager.getComponentInstances('machine');
    expect(instances).toHaveLength(2);
    expect(new Set(instances.map(server => server.scopeId))).toEqual(
      new Set([scopeA, `-@${path.join(root, 'ws', 'cfgB')}`])
    );
    // bare base lookup is honest when ambiguous, and the group view says Stopped
    expect(running.get('machine')).toBeUndefined();
    expect(manager.getServerStatus('machine')).toBe(ServerStatus.Stopped);
  }, 15000);

  it('still refuses a same-project duplicate start', async () => {
    writeScript('machine', { kind: 'run' });
    const manager = makeManager();

    expect(await manager.startComponent(machineComponent())).toBe(true);
    expect(await manager.startComponent(machineComponent())).toBe(false);
    expect(manager.getRunningServers().size).toBe(1);
    expect(messages.warning).toEqual(['Machine 已在运行中']);
  }, 15000);

  it('resolves the bare base when exactly one instance is registered', async () => {
    writeScript('machine', { kind: 'run' });
    const manager = makeManager();

    expect(await manager.startComponent(machineComponent())).toBe(true);
    const entry = manager.getRunningServers().get('machine');
    expect(entry?.key).toBe(`machine::${manager.getInstanceScopeId()}`);
    expect(manager.getServerStatus('machine')).toBe(ServerStatus.Starting);
  }, 15000);

  it('stops the active-scope instance first and leaves the other project alone', async () => {
    writeScript('machine', { kind: 'run' });
    const manager = makeManager();

    expect(await manager.startComponent(machineComponent())).toBe(true);
    const pidA = manager.getComponentInstances('machine')[0]?.pid;
    expect(pidA).toBeGreaterThan(0);

    configTable.assetsRoot = path.join(root, 'ws', 'cfgB');
    expect(await manager.startComponent(machineComponent())).toBe(true);
    const pidB = manager.getComponentInstances('machine')
      .find(server => server.scopeId === `-@${path.join(root, 'ws', 'cfgB')}`)?.pid;
    expect(pidB).toBeGreaterThan(0);
    expect(pidB).not.toBe(pidA);

    // stop from project B's scope: B dies, A keeps running
    expect(await manager.stopComponent('machine')).toBe(true);
    expect(manager.getComponentInstances('machine')).toHaveLength(1);
    expect(manager.getComponentInstances('machine')[0]?.scopeId).toBe(`-@${path.join(root, 'ws', 'cfg')}`);
    await until(() => {
      try {
        process.kill(pidB as number, 0);
        return false;
      } catch {
        return true;
      }
    });
    try {
      process.kill(pidA as number, 0);
    } catch {
      throw new Error('project A instance was stopped by the project B stop');
    }

    // stop from project A's scope clears the rest
    expect(await manager.stopComponent('machine')).toBe(true);
    expect(manager.getComponentInstances('machine')).toHaveLength(0);
    expect(channelText('Machine')).toContain('[INFO] Machine 已停止');
  }, 20000);

  it('keeps the tree honest: primary row follows the active scope, other scopes get labelled rows', async () => {
    writeScript('machine', { kind: 'run' });
    const manager = makeManager();

    expect(await manager.startComponent(machineComponent())).toBe(true);
    configTable.assetsRoot = path.join(root, 'ws', 'cfgB');
    expect(await manager.startComponent(machineComponent())).toBe(true);
    await until(() => manager.getComponentInstances('machine')
      .every(server => server.status === ServerStatus.Running));

    const { ServerControlProvider } = await import('../src/explorerProviders');
    const provider = new ServerControlProvider(manager);
    const children = await provider.getChildren();
    const machineRows = children.filter(child => String(child.label).startsWith('Machine'));
    expect(machineRows).toHaveLength(2);
    // the active scope (cfgB) claims the primary row; the cfgA instance of
    // project A gets its own labelled extra row
    const scopeA = formatInstanceScopeLabel(`-@${path.join(root, 'ws', 'cfg')}`);
    const extra = machineRows.find(child => String(child.label) === `Machine @ ${scopeA}`);
    expect(extra, 'labelled extra row exists').toBeTruthy();
    expect(extra?.description).toBe(`PID: ${(extra as unknown as { pid: number }).pid} · ${scopeA}`);
    // the primary row (no instance label) shows the active-scope instance's PID
    const primary = machineRows.find(child => String(child.label) === 'Machine');
    expect(primary, 'primary row exists').toBeTruthy();
    const activePid = manager.getComponentInstances('machine')
      .find(server => server.scopeId === manager.getInstanceScopeId())?.pid;
    expect(String(primary?.description)).toBe(`PID: ${activePid}`);
  }, 20000);

  it('fixes the instance identity into the registry key with a profile', async () => {
    const profiles = [
      { id: 'prof-a', displayName: 'Proj A', assetsRoot: path.join(root, 'ws', 'cfg'), engineRoot: '' },
      { id: 'prof-b', displayName: 'Proj B', assetsRoot: path.join(root, 'ws', 'cfgB'), engineRoot: '' }
    ];
    const table: Record<string, unknown> = {
      'kbengine.projectProfiles.v1': profiles,
      'kbengine.activeProfileId.v1': 'prof-a'
    };
    writeScript('machine', { kind: 'run' });
    const manager = makeManager(makeMemento(table));

    expect(await manager.startComponent(machineComponent())).toBe(true);
    expect(manager.getRunningServers().get('machine')?.scopeId).toBe(`prof-a@${path.join(root, 'ws', 'cfg')}`);

    // switch the active profile and start the same component again: a
    // different project, so no false duplicate refusal
    table['kbengine.activeProfileId.v1'] = 'prof-b';
    expect(await manager.startComponent(machineComponent())).toBe(true);

    const instances = manager.getComponentInstances('machine');
    expect(instances).toHaveLength(2);
    expect(new Set(instances.map(server => server.scopeId))).toEqual(
      new Set([`prof-a@${path.join(root, 'ws', 'cfg')}`, `prof-b@${path.join(root, 'ws', 'cfgB')}`])
    );
  }, 20000);
});
