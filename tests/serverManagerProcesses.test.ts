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
import type * as vscode from 'vscode';
import { window as stubWindow, workspace as stubWorkspace } from './helpers/vscodeStub';
import { FakeComponentBin } from './sim/fakeComponentBin';
import { killProcessTree } from '../src/backend/processManager';

// KBEngineServerManager 的进程编排层:startComponent 检查链(已运行/可执行
// 文件缺失/配置目录三态)、真实 spawn 的 stdout/stderr/error/exit 事件流、
// stopComponent 的 SIGTERM→SIGKILL 阶梯、startAutoComponents/stopAll/
// restartComponent/dispose。进程全部为真实回环子进程(bin 目录下 chmod 的
// shell 脚本),零 mock;vscodeStub 仅兜住配置读取与输出通道,由本文件
// monkey-patch 成可记录的脚本化版本。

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

const makeComponent = (executable: string, name = executable): ServerComponent => ({
  name,
  displayName: name.charAt(0).toUpperCase() + name.slice(1),
  executable,
  defaultArgs: ['--flag'],
  order: 1,
  required: false,
  description: '测试用组件'
});

const makeManager = (): KBEngineServerManager => {
  const manager = new KBEngineServerManager({} as unknown as vscode.ExtensionContext);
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

// WIN-3:win32 假组件 .cmd→node 链路与树杀收尾慢,hook 平台化超时
beforeEach(async () => {
  bin = await FakeComponentBin.create();
  root = bin.root;
  fs.mkdirSync(path.join(root, 'ws', 'cfg'), { recursive: true });

  configTable.binPath = bin.binPath;
  configTable.assetsRoot = path.join(root, 'ws', 'cfg');
  configTable.autoStart = ['logger'];

  channels.length = 0;
  messages.info.length = 0;
  messages.warning.length = 0;
  messages.error.length = 0;

  stubWorkspace.workspaceFolders = [
    { uri: { fsPath: path.join(root, 'ws') } as vscode.Uri, name: 'ws', index: 0 }
  ];
// WIN-3:win32 .cmd→node 预热/建目录慢,hook 平台化超时
}, 20000);

afterEach(async () => {
  const running = currentManager?.getRunningServers();
  if (running) {
    for (const server of running.values()) {
      try {
        // WIN-2:win32 假组件是 cmd 转发层(见 spawnProcess),直接 kill 只杀
        // cmd 不杀 node 子——树杀防孤儿占盘(rmSync EPERM)。
        await killProcessTree(server.process.pid ?? 0, 'SIGKILL', server.process);
      } catch {
        // 进程已退出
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
// WIN-3:win32 树杀与 rm EPERM 重试收尾慢,hook 平台化超时
}, 20000);

describe('KBEngineServerManager startComponent preflight', () => {
  it('warns and refuses when the component is already running', async () => {
    writeScript('dup', { kind: 'run' });
    const manager = makeManager();
    const component = makeComponent('dup');

    expect(await manager.startComponent(component)).toBe(true);
    expect(await manager.startComponent(component)).toBe(false);

    expect(messages.warning).toEqual(['Dup 已在运行中']);
    expect(manager.getRunningServers().size).toBe(1);
  });

  it('reports a missing executable through the error channel', async () => {
    const manager = makeManager();

    expect(await manager.startComponent(makeComponent('ghost'))).toBe(false);

    expect(messages.error).toHaveLength(1);
    // WIN-2:getExecutablePath 在 win32 按存在性探测 .exe→.cmd,ghost 两者皆
    // 缺回退 .exe(报错口径);POSIX 无后缀。
    const expectedExe =
      process.platform === 'win32'
        ? path.join(bin.binPath, 'ghost.exe')
        : path.join(bin.binPath, 'ghost');
    expect(messages.error[0]).toBe(`找不到 ghost 可执行文件：${expectedExe}`);
  });

  it('rejects an empty configured config path', async () => {
    writeScript('svc', { kind: 'run' });
    configTable.assetsRoot = '';
    const manager = makeManager();

    expect(await manager.startComponent(makeComponent('svc'))).toBe(false);

    // 批127:报错带期望形态(资产根 + res/server/kbengine.xml),可按提示自查
    expect(messages.error).toEqual([
      'KBEngine 配置目录为空，请检查 kbengine.assetsRoot（应指向资产根，其下应有 res/server/kbengine.xml 与 scripts/）'
    ]);
  });

  it('rejects a config path that does not exist', async () => {
    writeScript('svc', { kind: 'run' });
    configTable.assetsRoot = path.join(root, 'ws', 'missing');
    const manager = makeManager();

    expect(await manager.startComponent(makeComponent('svc'))).toBe(false);

    expect(messages.error).toEqual([
      `找不到 KBEngine 配置目录：${path.join(root, 'ws', 'missing')}（应指向资产根，其下应有 res/server/kbengine.xml 与 scripts/）`
    ]);
  });

  it('warns in the channel when res/server/kbengine.xml is absent under the config root', async () => {
    // 批127:期望的引擎配置文件缺席不拦截启动,但输出通道留可见警告
    writeScript('svc', { kind: 'run' });
    fs.mkdirSync(path.join(root, 'ws', 'cfg-empty'), { recursive: true });
    configTable.assetsRoot = path.join(root, 'ws', 'cfg-empty');
    const manager = makeManager();

    expect(await manager.startComponent(makeComponent('svc'))).toBe(true);

    expect(channelText('Svc')).toContain('[WARN] 期望的引擎配置文件不存在');
    expect(channelText('Svc')).toContain(path.join('cfg-empty', 'res', 'server', 'kbengine.xml'));
  });

  it('stays silent in the channel when res/server/kbengine.xml is in place', async () => {
    // 探针文件在:不警告,启动流水正常写
    writeScript('svc', { kind: 'run' });
    fs.mkdirSync(path.join(root, 'ws', 'cfg-full', 'res', 'server'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'ws', 'cfg-full', 'res', 'server', 'kbengine.xml'),
      '<xml/>',
      'utf8'
    );
    configTable.assetsRoot = path.join(root, 'ws', 'cfg-full');
    const manager = makeManager();

    expect(await manager.startComponent(makeComponent('svc'))).toBe(true);

    expect(channelText('Svc')).not.toContain('[WARN]');
    expect(channelText('Svc')).toContain('[INFO] 正在启动');
  });

  it('rejects a config path that is a plain file', async () => {
    writeScript('svc', { kind: 'run' });
    const filePath = path.join(root, 'ws', 'cfg-file');
    fs.writeFileSync(filePath, 'x', 'utf8');
    configTable.assetsRoot = filePath;
    const manager = makeManager();

    expect(await manager.startComponent(makeComponent('svc'))).toBe(false);

    expect(messages.error).toEqual([`KBEngine 配置路径不是目录：${filePath}`]);
  });
});

describe('KBEngineServerManager real process lifecycle', () => {
  it('starts a real process and promotes it to running after the grace period', async () => { // timeout below
    writeScript('long', { kind: 'run', stdoutMarker: 'ready', printCwd: true, echoEnv: ['KBE_BIN_PATH'] });
    const manager = makeManager();
    let statusFires = 0;
    manager.onDidChangeStatus(() => {
      statusFires += 1;
    });

    expect(await manager.startComponent(makeComponent('long'))).toBe(true);

    const running = manager.getRunningServers();
    expect(running.get('long')?.status).toBe(ServerStatus.Starting);
    expect(manager.getServerStatus('long')).toBe(ServerStatus.Starting);
    expect(statusFires).toBeGreaterThan(0);

    await until(() => manager.getServerStatus('long') === ServerStatus.Running);
    // 假组件经 shebang 启动 node,并行负载下 stdout 三段输出(标记/cwd/
    // 环境回显)可能晚于 1 秒 Running 宽限期、且分属多个 data 事件到达
    // (与 stderr 用例同型,轮询等待而非假设已在)
    await until(() => {
      const joined = (running.get('long')?.logs ?? []).join('');
      return joined.includes('ready')
        && joined.includes(path.join(root, 'ws', 'cfg'))
        && joined.includes(`KBE_BIN_PATH=${bin.binPath}${path.sep}`);
    });

    const server = running.get('long');
    expect(server?.pid).toBeGreaterThan(0);
    // stdout 日志、cwd 与注入的环境变量全部来自真实子进程
    const logs = (server?.logs ?? []).join('');
    expect(logs).toContain('ready');
    expect(logs).toContain(path.join(root, 'ws', 'cfg'));
    expect(logs).toContain(`KBE_BIN_PATH=${bin.binPath}${path.sep}`);

    expect(messages.info).toHaveLength(1);
    expect(messages.info[0]).toBe(`Long 启动成功 (PID: ${server?.pid})`);
    expect(channelText('Long')).toContain('[INFO] 正在启动 Long...');
    expect(channelText('Long')).toContain('[INFO] 可执行文件:');
    expect(channelText('Long')).toContain(`[INFO] 启动参数: --flag`);
    await manager.stopComponent('long');
  // WIN-3:win32 .cmd→node 真子进程链路慢,平台化超时
  }, 20000);

  it('routes child stderr into the [ERROR] output channel', async () => {
    writeScript('noisy', { kind: 'run', stderr: 'boom' });
    const manager = makeManager();

    expect(await manager.startComponent(makeComponent('noisy'))).toBe(true);
    await until(() => (manager.getRunningServers().get('noisy')?.logs ?? []).join('').includes('boom'));

    expect(channelText('Noisy')).toContain('[ERROR] boom');
    await manager.stopComponent('noisy');
  }, 20000);

  it('removes an exiting child and logs its exit code', async () => {
    writeScript('flash', { kind: 'exit', code: 3 });
    const manager = makeManager();

    expect(await manager.startComponent(makeComponent('flash'))).toBe(true);
    await until(() => manager.getRunningServers().size === 0);

    expect(manager.getServerStatus('flash')).toBe(ServerStatus.Stopped);
    expect(channelText('Flash')).toContain('[INFO] 进程退出: code=3, signal=null');
    // 提前退出的进程不会等到 1 秒宽限期的“启动成功”提示
    expect(messages.info).toEqual([]);
  }, 20000);

  // WIN-5:chmod 000 在 Windows 无执行权限语义(文件照常可执行)——剥权限产
  // EACCES 的口径仅 POSIX;win32 由真实 .exe/.cmd 存在性与 spawn 错误面覆盖。
  it.skipIf(process.platform === 'win32')('surfaces spawn errors for an unexecutable binary and drops the entry', async () => {
    writeScript('locked', { kind: 'unexecutable' });
    const manager = makeManager();

    // existsSync 通过但 exec 权限被剥,spawn 发出 EACCES error 事件
    expect(await manager.startComponent(makeComponent('locked'))).toBe(true);
    await until(() => manager.getRunningServers().size === 0);

    expect(channelText('Locked')).toContain('[ERROR] 进程错误:');
    expect(manager.getServerStatus('locked')).toBe(ServerStatus.Stopped);
  });

  it('stops a live process via SIGTERM and resolves true', async () => {
    writeScript('term', { kind: 'run' });
    const manager = makeManager();
    const component = makeComponent('term');

    await manager.startComponent(component);
    const pid = manager.getRunningServers().get('term')?.pid;
    expect(pid).toBeGreaterThan(0);

    expect(await manager.stopComponent('term')).toBe(true);
    expect(manager.getRunningServers().has('term')).toBe(false);
    expect(channelText('Term')).toContain('[INFO] 正在停止 Term...');
    expect(channelText('Term')).toContain('[INFO] Term 已停止');
    // 进程真的死了:向已退出 pid 发信号应抛错
    await until(() => {
      try {
        process.kill(pid as number, 0);
        return false;
      } catch {
        return true;
      }
    });
  }, 8000);

  // WIN-5:Windows 无 SIGTERM 可忽略语义——停止即 taskkill /F(force kill),
  // 退出报告 code=1/signal=null,不存在「忽略 SIGTERM 后升级 SIGKILL」阶梯;
  // 阶梯行为由 Linux CI 覆盖,win32 的强制树杀口径由 stopComponent 其余用例锁定。
  it.skipIf(process.platform === 'win32')('escalates to SIGKILL when the child ignores SIGTERM', async () => {
    writeScript('stubborn', { kind: 'ignore-sigterm', marker: 'trapped' });
    const manager = makeManager();

    await manager.startComponent(makeComponent('stubborn'));
    const server = manager.getRunningServers().get('stubborn');
    const pid = server?.pid;
    expect(server?.pid).toBeGreaterThan(0);
    // 高负载下 SIGTERM 可能抢在 bash 执行 trap 行之前送达并被默认动作
    // 杀死;等到脚本输出 trap 之后的标记,确认忽略已生效再停止
    await until(() => (server?.logs ?? []).join('').includes('trapped'));

    expect(await manager.stopComponent('stubborn')).toBe(true);
    expect(channelText('Stubborn')).toContain('[INFO] Stubborn 已停止');
    expect(channelText('Stubborn')).toContain('[INFO] 进程退出: code=null, signal=SIGKILL');
    await until(() => {
      try {
        process.kill(pid as number, 0);
        return false;
      } catch {
        return true;
      }
    });
  }, 10000);

  it('returns false when stopping a component that never ran', async () => {
    expect(await makeManager().stopComponent('absent')).toBe(false);
  });
});

describe('KBEngineServerManager batch orchestration', () => {
  it('starts configured auto-start components in dependency order', async () => {
    // machine 是 logger 的依赖:组启动面按依赖定序 machine→logger,
    // 不再按声明序盲目启动
    configTable.autoStart = ['machine', 'logger'];
    writeScript('machine', { kind: 'run' });
    writeScript('logger', { kind: 'run', stdoutMarker: 'up' });
    const manager = makeManager();

    await manager.startAutoComponents();

    // IDE-UX-007: keys carry the instance scope (single scope here, key = base::scope)
    const scope = manager.getInstanceScopeId();
    expect(Array.from(manager.getRunningServers().keys())).toEqual([`machine::${scope}`, `logger::${scope}`]);
    await until(() => manager.getServerStatus('machine') === ServerStatus.Running);
    await until(() => manager.getServerStatus('logger') === ServerStatus.Running);
  }, 8000);

  it('auto-start does not launch dependents when a prerequisite fails (R2-F13)', async () => {
    // 只有 logger 有可执行文件,machine 缺失:组启动面 machine 启动失败
    // (spawn-failed),依赖它的 logger 不得继续启动——旧序会跳过失败继续
    configTable.autoStart = ['machine', 'logger'];
    writeScript('logger', { kind: 'run', stdoutMarker: 'up' });
    const manager = makeManager();

    await manager.startAutoComponents();

    expect(manager.getRunningServers().size).toBe(0);
    // logger 从未被启动:无输出通道或通道里没有启动标记
    const loggerChannel = channels.find(item => item.name.includes('Logger'));
    expect(loggerChannel?.lines.join('') ?? '').not.toContain('up');
  }, 8000);

  it('stops every running component in reverse launch order', async () => {
    writeScript('alpha', { kind: 'run' });
    writeScript('beta', { kind: 'run' });
    const manager = makeManager();

    await manager.startComponent(makeComponent('alpha'));
    await manager.startComponent(makeComponent('beta'));
    expect(manager.getRunningServers().size).toBe(2);

    await manager.stopAll();

    expect(manager.getRunningServers().size).toBe(0);
    expect(manager.getServerStatus('alpha')).toBe(ServerStatus.Stopped);
    expect(manager.getServerStatus('beta')).toBe(ServerStatus.Stopped);
  }, process.platform === 'win32' ? 20000 : 8000);

  it('restarts an unknown component as a plain failure', async () => {
    expect(await makeManager().restartComponent('nope')).toBe(false);
    expect(messages.error).toEqual([]);
  }, 8000);

  // restartComponent 只认 SERVER_COMPONENTS 里的真名,这里用 logger
  it('restarts an idle component by starting it fresh', async () => {
    writeScript('logger', { kind: 'run' });
    const manager = makeManager();

    expect(await manager.restartComponent('logger')).toBe(true);
    expect(manager.getRunningServers().has('logger')).toBe(true);
  }, 8000);

  it('replaces a live process with a fresh one on restart', async () => {
    writeScript('logger', { kind: 'run' });
    const manager = makeManager();

    await manager.startComponent(makeComponent('logger'));
    const firstPid = manager.getRunningServers().get('logger')?.pid;
    expect(firstPid).toBeGreaterThan(0);

    expect(await manager.restartComponent('logger')).toBe(true);

    const restarted = manager.getRunningServers().get('logger');
    expect(restarted?.pid).toBeGreaterThan(0);
    expect(restarted?.pid).not.toBe(firstPid);
    expect(channelText('Logger')).toContain('[INFO] Logger 已停止');
  }, 10000);

  it('disposes channels and kills leftover processes', async () => {
    writeScript('doomed', { kind: 'run' });
    const manager = makeManager();

    await manager.startComponent(makeComponent('doomed'));
    const pid = manager.getRunningServers().get('doomed')?.pid;
    expect(pid).toBeGreaterThan(0);

    await expect(manager.dispose()).resolves.toBeUndefined();
    expect(manager.getRunningServers().size).toBe(0);
    expect(channels.every(channel => channel.disposed)).toBe(true);
    expect(manager.getServerStatus('doomed')).toBe(ServerStatus.Stopped);
    await until(() => {
      try {
        process.kill(pid as number, 0);
        return false;
      } catch {
        return true;
      }
    });
  }, 8000);
});

// IDE-UX-004/005: timeout-state instance — tree face (visible timeout state +
// launch-log entry point) and retry outcome (re-probe; probe-ready vs
// probe-still-starting; RUN-008 no-restart contract unchanged for healthy
// registered instances). Real processes via FakeComponentBin; the probe is
// injected so the readiness outcome is deterministic. retryTarget resolves
// components by name from SERVER_COMPONENTS, so these tests drive the real
// 'machine' entry (dependsOn: [] keeps the single-target group trivial).
describe('readiness timeout tree face and re-probe retry (IDE-UX-004/005)', () => {
  const machineComponent = (): ServerComponent =>
    SERVER_COMPONENTS.find(component => component.name === 'machine') as ServerComponent;

  const startTimedOut = async (
    manager: KBEngineServerManager,
    probe: () => Promise<boolean>
  ): Promise<void> => {
    writeScript('machine', { kind: 'run' });
    expect(await manager.startComponent(machineComponent(), {
      readinessProbe: probe,
      readinessTimeoutMs: 30
    })).toBe(true);
    await until(() => manager.getRunningServers().get('machine')?.readinessGivenUp === 'timeout');
  };

  it('re-probes a registered timed-out instance and flips it to Running on pass', async () => {
    const manager = makeManager();
    await startTimedOut(manager, () => Promise.resolve(false));
    expect(manager.getRunningServers().get('machine')?.status).toBe(ServerStatus.Starting);

    const outcome = await manager.retryTarget({
      component: 'machine',
      readinessProbe: () => Promise.resolve(true)
    });

    expect(outcome.outcome).toBe('probe-ready');
    const entry = manager.getRunningServers().get('machine');
    expect(entry?.status).toBe(ServerStatus.Running);
    expect(entry?.readinessGivenUp).toBeUndefined();
    expect(manager.getFailedTargetsForRetry().map(item => item.outcome))
      .not.toContain('probe-ready');
  }, 8000);

  it('reports probe-still-starting and keeps the instance registered when the probe still fails', async () => {
    const manager = makeManager();
    await startTimedOut(manager, () => Promise.resolve(false));

    const outcome = await manager.retryTarget({
      component: 'machine',
      readinessProbe: () => Promise.resolve(false)
    });

    expect(outcome.outcome).toBe('probe-still-starting');
    const entry = manager.getRunningServers().get('machine');
    expect(entry?.status).toBe(ServerStatus.Starting);
    expect(entry?.readinessGivenUp).toBe('timeout');
    expect(manager.getFailedTargetsForRetry().map(item => item.outcome))
      .toContain('probe-still-starting');
  }, 8000);

  it('falls back to probe-still-starting when no probe is available on retry', async () => {
    const manager = makeManager();
    await startTimedOut(manager, () => Promise.resolve(false));

    const outcome = await manager.retryTarget({ component: 'machine' });

    expect(outcome.outcome).toBe('probe-still-starting');
    expect(manager.getRunningServers().get('machine')?.status).toBe(ServerStatus.Starting);
    expect(channelText('Machine')).toContain('重新探测无可用探针');
  }, 8000);

  it('keeps the RUN-008 no-restart refusal for healthy registered instances', async () => {
    writeScript('machine', { kind: 'run' });
    const manager = makeManager();
    expect(await manager.startComponent(machineComponent(), {
      readinessProbe: () => Promise.resolve(true)
    })).toBe(true);

    const outcome = await manager.retryTarget({
      component: 'machine',
      readinessProbe: () => Promise.resolve(true)
    });

    expect(outcome.outcome).toBe('already-running');
    expect(manager.getRunningServers().get('machine')?.status).toBe(ServerStatus.Running);
  }, 8000);

  it('shows the timed-out state in the server tree with the launch-log entry point', async () => {
    const manager = makeManager();
    await startTimedOut(manager, () => Promise.resolve(false));

    const { ServerControlProvider } = await import('../src/explorerProviders');
    const provider = new ServerControlProvider(manager);
    const children = await provider.getChildren();
    const item = children.find(child => child.label === 'Machine');
    expect(item, 'timed-out tree item exists').toBeTruthy();
    expect(item?.description).toBe('Ready check timed out');
    const icon = item?.iconPath as { id: string; color?: { id: string } };
    expect(icon.id).toBe('clock');
    expect(icon.color?.id).toBe('editorWarning.foreground');
    expect(item?.command?.command).toBe('kbengine.server.showLogs');
    expect(item?.command?.arguments?.[0]?.name).toBe('machine');
    expect(String(item?.tooltip)).toContain("Click to open the logs of this launch");
  }, 8000);
});

// IDE-UX-013: an unexpected exit (non-stop-initiated 'error' state) keeps a
// failed-launch record; the tree renders a failed-state row under the
// component whose click opens that launch's logs in one jump. A same-key
// relaunch clears the record.
describe('failed launch records and the one-jump log row (IDE-UX-013)', () => {
  const machineComponent = (): ServerComponent =>
    SERVER_COMPONENTS.find(component => component.name === 'machine') as ServerComponent;

  it('keeps a failure record with identity and exit facts after an unexpected exit', async () => {
    writeScript('machine', { kind: 'exit', code: 3 });
    const manager = makeManager();

    expect(await manager.startComponent(machineComponent())).toBe(true);
    await until(() => manager.getRunningServers().size === 0);

    const failures = manager.getFailedLaunches();
    expect(failures).toHaveLength(1);
    expect(failures[0].component.name).toBe('machine');
    expect(failures[0].targetId).toBe(DEFAULT_TARGET_ID);
    expect(failures[0].pid).toBeGreaterThan(0);
    expect(failures[0].exitCode).toBe(3);
    expect(failures[0].scopeId).toBe(manager.getInstanceScopeId());
    expect(manager.getServerStatus('machine')).toBe(ServerStatus.Stopped);
  }, 8000);

  it('renders a failed-state tree row that jumps to the launch logs', async () => {
    writeScript('machine', { kind: 'exit', code: 3 });
    const manager = makeManager();
    await manager.startComponent(machineComponent());
    await until(() => manager.getRunningServers().size === 0);

    const { ServerControlProvider } = await import('../src/explorerProviders');
    const provider = new ServerControlProvider(manager);
    const children = await provider.getChildren();
    const failedRow = children.find(child => String(child.label).startsWith('Machine (exit code 3)'));
    expect(failedRow, 'failed-state row exists').toBeTruthy();
    const icon = failedRow?.iconPath as { id: string };
    expect(icon.id).toBe('error');
    expect(String(failedRow?.description)).toContain('PID:');
    expect(String(failedRow?.tooltip)).toContain('Process exited unexpectedly');
    expect(failedRow?.command?.command).toBe('kbengine.server.showLogs');
    expect(failedRow?.command?.arguments?.[0]?.name).toBe('machine');
  }, 8000);

  it('clears the failure record when the same key relaunches successfully', async () => {
    writeScript('machine', { kind: 'exit', code: 3 });
    const manager = makeManager();
    await manager.startComponent(machineComponent());
    await until(() => manager.getFailedLaunches().length === 1);

    writeScript('machine', { kind: 'run' });
    expect(await manager.startComponent(machineComponent())).toBe(true);
    expect(manager.getFailedLaunches()).toHaveLength(0);
    expect(manager.getComponentInstances('machine')).toHaveLength(1);
    await manager.stopComponent('machine');
  }, 8000);
});
