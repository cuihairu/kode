import * as fs from 'fs';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_TARGET_ID,
  KBEngineServerManager,
  SERVER_COMPONENTS,
  ServerStatus,
  type ServerComponent
} from '../src/serverManager';
import { spawnProcess } from '../src/backend/processManager';
import {
  listProcesses,
  matchComponentProcesses,
  parsePosixPsRows,
  parseWin32ProcessRows,
  type ProcessScanRow
} from '../src/backend/processScan';
import type * as vscode from 'vscode';
import { window as stubWindow, workspace as stubWorkspace } from './helpers/vscodeStub';
import { FakeComponentBin } from './sim/fakeComponentBin';

// IDE-UX-011 adoption: engine components started outside the IDE (project
// start scripts) are discovered by a process-table scan (executable name +
// engine --gus/--cid argument signature), registered as Running instances,
// and the start entry then refuses to relaunch them. Adopted entries carry
// no child process handle; stopping kills the discovered process tree by
// pid. Process-scan parsing is pinned for both platform arms; the manager
// legs run against REAL spawned processes (FakeComponentBin) so liveness
// checks and the stop kill are observed, not simulated.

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

const makeManager = (): KBEngineServerManager => {
  const manager = new KBEngineServerManager({} as unknown as vscode.ExtensionContext);
  currentManager = manager;
  return manager;
};

const machineComponent = (): ServerComponent =>
  SERVER_COMPONENTS.find(component => component.name === 'machine') as ServerComponent;
const loggerComponent = (): ServerComponent =>
  SERVER_COMPONENTS.find(component => component.name === 'logger') as ServerComponent;

let bin: FakeComponentBin;

const writeScript = (name: string, behavior: Parameters<FakeComponentBin['write']>[1]): string =>
  bin.write(name, behavior);

/**
 * Spawn a component script OUTSIDE the manager (the "user ran start.sh" arm)
 * and return its scan row: executable path as the reported name plus the
 * engine's --cid/--gus argument signature on the command line.
 */
const spawnExternal = (scriptPath: string, extraArgs: string[] = []): ChildProcess => {
  const args = ['--cid=2129652375332859700', '--gus=1', ...extraArgs];
  const child = spawnProcess(scriptPath, args, { cwd: path.join(root, 'ws', 'cfg') });
  return child;
};

const scanRowFor = (child: ChildProcess, executable: string): ProcessScanRow => {
  if (child.pid === undefined) {
    throw new Error('external spawn produced no pid');
  }
  return {
    pid: child.pid,
    name: executable,
    args: `${executable} --cid=2129652375332859700 --gus=1`
  };
};

const spawned: ChildProcess[] = [];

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

afterAll(async () => {
  for (const child of spawned) {
    if (child.pid !== undefined) {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  for (const key of patchedKeys) {
    delete windowish[key];
  }
  delete (stubWorkspace as unknown as Record<string, unknown>).getConfiguration;
});

beforeEach(async () => {
  bin = await FakeComponentBin.create();
  root = bin.root;
  fs.mkdirSync(path.join(root, 'ws', 'cfg'), { recursive: true });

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
    for (const [, server] of running) {
      if (server.process === null && server.pid > 0) {
        try {
          process.kill(server.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }
    await currentManager.stopAll().catch(() => undefined);
  }
  currentManager = undefined;
}, 20000);

describe('process-scan parsing (both platform arms)', () => {
  it('parses posix ps rows; skips kernel threads and malformed lines', () => {
    const output = [
      '  4321 /opt/kbe/bin/server/machine machine --cid=1 --gus=1',
      '  99 [kworker/0:1]',
      'not-a-pid-line',
      '',
      ' 77 bash'
    ].join('\n');
    expect(parsePosixPsRows(output)).toEqual([
      { pid: 4321, name: '/opt/kbe/bin/server/machine', args: 'machine --cid=1 --gus=1' },
      { pid: 77, name: 'bash', args: '' }
    ]);
  });

  it('parses win32 CIM JSON: array shape, single-object shape, BOM, garbage', () => {
    const array = JSON.stringify([
      { ProcessId: 500, Name: 'machine.exe', CommandLine: 'C:\\kbe\\machine.exe --gus=1' },
      { ProcessId: '601', Name: 'logger.exe', CommandLine: null }
    ]);
    expect(parseWin32ProcessRows(array)).toEqual([
      { pid: 500, name: 'machine.exe', args: 'C:\\kbe\\machine.exe --gus=1' },
      { pid: 601, name: 'logger.exe', args: '' }
    ]);
    const single = JSON.stringify({ ProcessId: 500, Name: 'machine.exe', CommandLine: '--gus=1' });
    expect(parseWin32ProcessRows(single)).toEqual([
      { pid: 500, name: 'machine.exe', args: '--gus=1' }
    ]);
    expect(parseWin32ProcessRows(`\uFEFF${array}`)).toHaveLength(2);
    expect(parseWin32ProcessRows('not json at all')).toEqual([]);
    expect(parseWin32ProcessRows('')).toEqual([]);
  });

  it('matchComponentProcesses: name match plus engine signature or bin path', () => {
    const rows: ProcessScanRow[] = [
      { pid: 1, name: '/opt/kbe/bin/server/machine', args: 'machine --cid=1 --gus=1' },
      { pid: 2, name: 'machine.exe', args: 'C:\\kbe\\bin\\server\\machine.exe' },
      { pid: 3, name: 'machine', args: 'machine --my-own-thing' },
      { pid: 4, name: 'logger', args: 'logger --gus=1' },
      { pid: 5, name: '/usr/bin/logger', args: 'logger -- kernel message' }
    ];
    const matches = matchComponentProcesses(rows, 'machine', { binPath: 'C:\\kbe\\bin\\server' });
    expect(matches.map(row => row.pid)).toEqual([1, 2]);
    // name match alone (pid 3) is rejected; other components do not answer
    // for 'machine' (pid 4); the common `logger` utility (pid 5) never matches
    expect(matchComponentProcesses(rows, 'logger', { binPath: '/opt/kbe/bin/server' }).map(row => row.pid)).toEqual([4]);
    expect(matchComponentProcesses(rows, 'cellapp', {})).toEqual([]);
  });

  it('listProcesses dispatches per platform through the injected exec', async () => {
    const posix = await listProcesses({
      platform: 'linux',
      exec: async () => ' 9 /bin/machine machine --gus=1\n'
    });
    expect(posix).toEqual([{ pid: 9, name: '/bin/machine', args: 'machine --gus=1' }]);
    const win32 = await listProcesses({
      platform: 'win32',
      exec: async () => JSON.stringify([{ ProcessId: 8, Name: 'machine.exe', CommandLine: '--gus=1' }])
    });
    expect(win32).toEqual([{ pid: 8, name: 'machine.exe', args: '--gus=1' }]);
  });
});

describe('adoptExternalServers (real external processes)', () => {
  it('adopts live matching processes as Running instances with identity facts', async () => {
    const machineScript = writeScript('machine', { kind: 'run' });
    const external = spawnExternal(machineScript);
    spawned.push(external);
    await until(() => external.pid !== undefined);
    const manager = makeManager();

    const result = await manager.adoptExternalServers({ scan: [scanRowFor(external, 'machine')] });

    expect(result.adopted).toHaveLength(1);
    const entry = manager.getComponentInstances('machine')[0];
    expect(entry.targetId).toBe(DEFAULT_TARGET_ID);
    expect(entry.pid).toBe(external.pid as number);
    expect(entry.status).toBe(ServerStatus.Running);
    expect(entry.process).toBeNull();
    expect(entry.adopted).toBe(true);
    expect(entry.commandLine).toContain('--gus=1');
    expect(manager.getServerStatus('machine')).toBe(ServerStatus.Running);
    expect(manager.getInstanceScopeId()).toBe(entry.scopeId);
  }, 10000);

  it('the start entry refuses to relaunch an adopted component (duplicate prevention)', async () => {
    const machineScript = writeScript('machine', { kind: 'run' });
    const external = spawnExternal(machineScript);
    spawned.push(external);
    await until(() => external.pid !== undefined);
    const manager = makeManager();
    await manager.adoptExternalServers({ scan: [scanRowFor(external, 'machine')] });

    expect(await manager.startComponent(machineComponent())).toBe(false);
    expect(messages.warning.some(line => line.includes('已在运行中'))).toBe(true);
    // the adopted entry keeps the REAL pid — nothing was relaunched
    expect(manager.getComponentInstances('machine')[0].pid).toBe(external.pid as number);
  }, 10000);

  it('group start reports already-running for adopted targets (no infection)', async () => {
    const machineScript = writeScript('machine', { kind: 'run' });
    const external = spawnExternal(machineScript);
    spawned.push(external);
    await until(() => external.pid !== undefined);
    const manager = makeManager();
    await manager.adoptExternalServers({ scan: [scanRowFor(external, 'machine')] });

    const report = await manager.startTargetGroup([{ component: 'machine' }]);
    expect(report.outcomes).toHaveLength(1);
    expect(report.outcomes[0].outcome).toBe('already-running');
    expect(manager.getComponentInstances('machine')).toHaveLength(1);
  }, 10000);

  it('stopping an adopted instance kills the real process tree by pid', async () => {
    const machineScript = writeScript('machine', { kind: 'run' });
    const external = spawnExternal(machineScript);
    spawned.push(external);
    await until(() => external.pid !== undefined);
    const pid = external.pid as number;
    const manager = makeManager();
    await manager.adoptExternalServers({ scan: [scanRowFor(external, 'machine')] });

    expect(await manager.stopComponent('machine')).toBe(true);
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    expect(manager.getComponentInstances('machine')).toHaveLength(0);
  }, 10000);

  it('skips components the IDE already owns, dead pids, and non-matching rows', async () => {
    writeScript('logger', { kind: 'run' });
    const manager = makeManager();
    expect(await manager.startComponent(loggerComponent())).toBe(true);

    // two dead pids: spawn scripts that exit immediately (an arbitrary
    // hand-picked pid may collide with a live unrelated process)
    const dyingA = spawnProcess(writeScript('machine', { kind: 'exit', code: 0 }), []);
    const dyingB = spawnProcess(writeScript('cellapp', { kind: 'exit', code: 0 }), []);
    await until(() => dyingA.pid !== undefined && dyingB.pid !== undefined);
    const [deadA, deadB] = [dyingA.pid as number, dyingB.pid as number];
    await until(() => [deadA, deadB].every(pid => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }));

    const result = await manager.adoptExternalServers({
      scan: [
        scanRowFor({ pid: deadA } as ChildProcess, 'machine'),
        scanRowFor({ pid: deadB } as ChildProcess, 'cellapp')
      ]
    });
    expect(result.adopted).toHaveLength(0);
    // the IDE-owned logger instance is untouched
    expect(manager.getComponentInstances('logger')).toHaveLength(1);
  }, 10000);

  it('extra same-component matches become named ext<pid> instances', async () => {
    const machineScript = writeScript('machine', { kind: 'run' });
    const first = spawnExternal(machineScript);
    const second = spawnExternal(machineScript, ['--shard=2']);
    spawned.push(first, second);
    await until(() => first.pid !== undefined && second.pid !== undefined);
    const manager = makeManager();

    const result = await manager.adoptExternalServers({
      scan: [scanRowFor(first, 'machine'), scanRowFor(second, 'machine')]
    });
    expect(result.adopted).toHaveLength(2);
    const instances = manager.getComponentInstances('machine');
    expect(instances.map(entry => entry.targetId).sort()).toEqual([DEFAULT_TARGET_ID, `ext${second.pid}`]);
    // the default key is occupied: the start entry cannot relaunch
    expect(await manager.startComponent(machineComponent())).toBe(false);
  }, 10000);
});

describe('tree face for adopted instances', () => {
  it('marks adopted rows in description and tooltip', async () => {
    const machineScript = writeScript('machine', { kind: 'run' });
    const external = spawnExternal(machineScript);
    spawned.push(external);
    await until(() => external.pid !== undefined);
    const manager = makeManager();
    await manager.adoptExternalServers({ scan: [scanRowFor(external, 'machine')] });

    const { ServerControlProvider } = await import('../src/explorerProviders');
    const provider = new ServerControlProvider(manager);
    const rows = await provider.getChildren();
    const machineRow = rows.find(row => String(row.label) === 'Machine');
    expect(machineRow, 'machine row exists').toBeTruthy();
    expect(String(machineRow?.description)).toContain('Adopted');
    expect(String(machineRow?.description)).toContain(`PID: ${external.pid}`);
    expect(String(machineRow?.tooltip)).toContain('Adopted external process');
  }, 10000);
});
