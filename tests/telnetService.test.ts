import { EventEmitter } from 'events';
import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildTelnetTargets,
  deriveEngineDefaultsXmlPath,
  makeProbeOne,
  TelnetService,
  TelnetTarget
} from '../src/telnetService';

// TelnetService 探测状态机与联动:目标解析(settings 半,显式端口 → 自定义
// 目标;KODE-CFG-009 起配置读值半由 core 派生单供给,本地 XML 解析实现
// 已下线,真值由 Rust derive/rpc 测试钉死)、注入型探测/定时器的状态迁移、
// 真 TCP 会话的自动登录/白名单闸/输出回显/断线拆除、dispose 清理。
// 密码只写 socket,不进输出面。

const servers: net.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve())))
  );
});

const listen = (handler: (socket: net.Socket) => void): Promise<number> =>
  new Promise(resolve => {
    // disconnect() tears down with an RST now: swallow the server-side
    // ECONNRESET so it does not surface as an uncaught exception.
    const wrapped = (socket: net.Socket): void => {
      socket.on('error', () => undefined);
      handler(socket);
    };
    const server = net.createServer(wrapped);
    servers.push(server);
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });

const until = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met before deadline');
    }
    await new Promise(resolve => setTimeout(resolve, 15));
  }
};

const makeTimers = () => {
  const jobs: Array<{ callback: () => void }> = [];
  return {
    jobs,
    tick(): void {
      for (const job of [...jobs]) {
        job.callback();
      }
    },
    timers: {
      setInterval(callback: () => void): unknown {
        const job = { callback };
        jobs.push(job);
        return job;
      },
      clearInterval(handle: unknown): void {
        const index = jobs.indexOf(handle as { callback: () => void });
        if (index >= 0) {
          jobs.splice(index, 1);
        }
      }
    }
  };
};

const settings = (over: Partial<Parameters<typeof buildTelnetTargets>[0]> = {}) => ({
  host: '127.0.0.1',
  port: 0,
  password: '',
  enableCommands: [] as string[],
  ...over
});

describe('buildTelnetTargets(settings 半)', () => {
  it('设置显式 port > 0:单目标「自定义目标」,密码取设置', () => {
    const targets = buildTelnetTargets(settings({ port: 31000, password: 'set-pwd' }));
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      key: '127.0.0.1:31000',
      label: '自定义目标',
      port: 31000,
      password: 'set-pwd'
    });
  });

  it('设置未显式端口:空目标(配置读值半由 core 派生单供给,KODE-CFG-009)', () => {
    // 批111 用户令:配置未开启就不展示;派生不可用时的兜底不再本地猜配置
    expect(buildTelnetTargets(settings())).toEqual([]);
  });

  it('设置显式端口且无密码:password 落空串', () => {
    const targets = buildTelnetTargets(settings({ port: 31000 }));
    expect(targets[0].password).toBe('');
  });

  it('host 空白回落 127.0.0.1', () => {
    const targets = buildTelnetTargets(settings({ host: '   ', port: 31000 }));
    expect(targets[0].host).toBe('127.0.0.1');
    expect(targets).toHaveLength(1);
  });
});

describe('deriveEngineDefaultsXmlPath(批112:binPath 推导引擎 defaults)', () => {
  it('bin/server 后缀 → <引擎安装根>/res/server/kbengine_defaults.xml', () => {
    // WIN-3:推导用平台 path,输入与期望都用 path.join 生成平台原生形态,
    // 断言推导逻辑(bin→res 换根)而非分隔符风格
    const input = path.join('/opt/kbengine', 'bin', 'server');
    const expected = path.join('/opt/kbengine', 'res', 'server', 'kbengine_defaults.xml');
    expect(deriveEngineDefaultsXmlPath(input)).toBe(expected);
  });

  it('后缀不在/剥完为空/相对路径/空串 → null(与 serverManager.detectKbeRoot 同口径)', () => {
    expect(deriveEngineDefaultsXmlPath('kbe/bin/server')).toBeNull();
    expect(deriveEngineDefaultsXmlPath('')).toBeNull();
  });

  it('binPath 指向文件(…/bin/server/kbengine.exe)→ 剥文件名按标准布局推(2026-11-27 真机报障)', () => {
    const input = path.join('/opt/kbengine', 'bin', 'server', 'kbengine.exe');
    const expected = path.join('/opt/kbengine', 'res', 'server', 'kbengine_defaults.xml');
    expect(deriveEngineDefaultsXmlPath(input)).toBe(expected);
  });

  it('非标准布局(无 bin/server 尾)→ 向上逐级探测 res/server/kbengine_defaults.xml', () => {
    // 造临时引擎根:root/res/server/kbengine_defaults.xml,binPath 给 root/bin
    const os = require('os');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-defaults-probe-'));
    try {
      const resServer = path.join(root, 'res', 'server');
      fs.mkdirSync(resServer, { recursive: true });
      fs.writeFileSync(path.join(resServer, 'kbengine_defaults.xml'), '<kbems>');
      const binDir = path.join(root, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const expected = path.join(resServer, 'kbengine_defaults.xml');
      expect(deriveEngineDefaultsXmlPath(binDir)).toBe(expected);
      // binPath 指向 bin 下一个二进制文件也能探到
      const exe = path.join(binDir, 'machine.exe');
      fs.writeFileSync(exe, 'MZ');
      expect(deriveEngineDefaultsXmlPath(exe)).toBe(expected);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  it('向上探测 6 级仍无 defaults → null(不伪造)', () => {
    const os = require('os');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-defaults-miss-'));
    try {
      const deep = path.join(root, 'a', 'b', 'c');
      fs.mkdirSync(deep, { recursive: true });
      expect(deriveEngineDefaultsXmlPath(deep)).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('TelnetService 探测状态机(注入探测/定时器)', () => {
  const makeService = (
    targets: TelnetTarget[],
    probePorts: Set<number>,
    intervalMs = 5000
  ): {
    service: TelnetService;
    timers: ReturnType<typeof makeTimers>;
    changes: { count: number };
  } => {
    const kit = makeTimers();
    // 计数器走对象:数字返回值是快照,闭包后续递增不可见
    const changes = { count: 0 };
    const service = new TelnetService({
      getTargets: () => targets,
      probeOne: async (host, port) => probePorts.has(port),
      intervalMs,
      timers: kit.timers
    });
    service.onDidChange(() => {
      changes.count += 1;
    });
    return { service, timers: kit, changes };
  };

  const target = (port: number, over: Partial<TelnetTarget> = {}): TelnetTarget => ({
    key: `127.0.0.1:${port}`,
    label: `comp-${port}`,
    component: `comp-${port}`,
    host: '127.0.0.1',
    port,
    password: '',
    enableCommands: [],
    ...over
  });

  it('端口开且有密码 → open;开但无密码 → auth-required;未开 → closed', async () => {
    const targets = [target(31000, { password: 'p' }), target(32000), target(33000)];
    const kit = makeService(targets, new Set([31000, 32000]));
    const { service } = kit;
    service.start();

    // 等最后一个真实迁移(auth-required);33000 的 closed 是预设默认值,无信号意义
    await until(() => service.getState('127.0.0.1:32000') === 'auth-required');
    expect(service.getState('127.0.0.1:31000')).toBe('open');
    expect(service.getState('127.0.0.1:33000')).toBe('closed');
    expect(kit.changes.count).toBeGreaterThan(0);
    service.dispose();
  });

  it('状态不变不重复发事件;探测重入被吞;dispose 后 probeOnce 为空转', async () => {
    const targets = [target(31000, { password: 'p' })];
    const kit = makeService(targets, new Set([31000]));
    const { service } = kit;
    service.start();
    await until(() => service.getState('127.0.0.1:31000') === 'open');
    const changesAfterFirst = kit.changes.count;

    // 状态不变的第二轮:不发事件
    kit.timers.tick();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(kit.changes.count).toBe(changesAfterFirst);
    service.dispose();

    // dispose 后 probeOnce 空转(不炸、不发事件)
    await service.probeOnce();
    expect(kit.changes.count).toBe(changesAfterFirst);
    expect(kit.timers.jobs).toHaveLength(0);
  });

  it('目标集变化随每轮重读:清空时状态表清空', async () => {
    const mutable: TelnetTarget[] = [target(31000, { password: 'p' })];
    const kit = makeService(mutable, new Set([31000]));
    const { service } = kit;
    service.start();
    await until(() => service.getState('127.0.0.1:31000') === 'open');

    mutable.length = 0;
    kit.timers.tick();
    await until(() => service.getTargets().length === 0);
    expect(kit.changes.count).toBeGreaterThan(1);
    service.dispose();
  });

  it('无目标时 start 照挂定时器:core 读值未就绪,下一轮探测即用(KODE-CFG-009)', () => {
    const kit = makeService([], new Set());
    kit.service.start();
    // 旧口径「无目标不挂定时器」已随 core 消费通道翻转:首取空是未就绪,
    // 不是未配置——定时器照挂,probeOnce 逐轮重读目标集
    expect(kit.timers.jobs).toHaveLength(1);
    // 未知 key 的回落臂:状态 closed、输出空
    expect(kit.service.getState('nope')).toBe('closed');
    expect(kit.service.getOutput('nope')).toEqual([]);
    kit.service.dispose();
    kit.service.dispose(); // 二次 dispose 幂等
  });

  it('start 时状态表已有同 key:不重复预设 closed', async () => {
    const kit = makeService([target(31000, { password: 'p' })], new Set([31000]));
    // 模拟上轮遗留状态:probeOnce 先行落 key,再 start 走 has(key) 假臂
    await kit.service.probeOnce();
    expect(kit.service.getState('127.0.0.1:31000')).toBe('open');
    kit.service.start();
    expect(kit.service.getState('127.0.0.1:31000')).toBe('open'); // 预设不覆盖
    kit.service.dispose();
  });

  it('start 重复调用不重复挂定时器', () => {
    const kit = makeService([target(31000)], new Set());
    kit.service.start();
    kit.service.start();
    expect(kit.timers.jobs).toHaveLength(1);
    kit.service.dispose();
  });
});

describe('TelnetService 联动会话(真 TCP localhost 仿真)', () => {
  const makeRealService = (getTargets: () => TelnetTarget[]): TelnetService =>
    // 不注入 probeOne/timers:走默认实现与默认定时器(interval 拉大避免测试期轮询)
    new TelnetService({ getTargets, intervalMs: 3600000 });

  const engineTarget = (port: number, over: Partial<TelnetTarget> = {}): TelnetTarget => ({
    key: `127.0.0.1:${port}`,
    label: 'dbmgr',
    component: 'dbmgr',
    host: '127.0.0.1',
    port,
    password: 'pwd123456',
    enableCommands: ['getStatus'],
    ...over
  });

  const engineServer = (): Promise<number> =>
    listen(socket => {
      // 探测型连接(defaultProbeOne)探完即 destroy,吞掉服务端侧 ECONNRESET;
      // client 半关(end)时回应 FIN,否则 server 侧 socket 悬挂、close() 永不完成
      socket.on('error', () => undefined);
      socket.on('end', () => socket.end());
      socket.write('password:');
      let authed = false;
      // WIN-3:真 TCP 分包不可假设一 chunk=一行(Windows 下 password 与命令
      // 常被合并/拆散)——按行缓冲切分,每行独立走密码/命令语义
      let lineBuffer = '';
      socket.on('data', chunk => {
        lineBuffer += chunk.toString();
        let newlineIndex: number;
        while ((newlineIndex = lineBuffer.indexOf('\n')) >= 0) {
          const command = lineBuffer.slice(0, newlineIndex).replace(/\r$/, '').trim();
          lineBuffer = lineBuffer.slice(newlineIndex + 1);
          if (!command) {
            continue;
          }
          if (!authed) {
            // 首条下行即密码:回欢迎横幅 + 提示符(引擎握手语义)
            authed = true;
            socket.write('Welcome dbmgr\r\n[dbmgr@python ~]# ');
            continue;
          }
          if (command === 'getStatus') {
            socket.write('status: ok\r\n[dbmgr@python ~]# ');
          } else {
            socket.write(`echo: ${command}\r\n[dbmgr@python ~]# `);
          }
        }
      });
    });

  it('默认 probeOne 真 TCP 探测:端口通 → open,未开 → closed', async () => {
    const port = await engineServer();
    const service = makeRealService(() => [
      engineTarget(port),
      engineTarget(port + 1, { key: `127.0.0.1:${port + 1}`, label: 'ghost' })
    ]);
    service.start();

    await until(() => service.getState(`127.0.0.1:${port}`) === 'open');
    await until(() => service.getState(`127.0.0.1:${port + 1}`) === 'closed');
    service.dispose();
  });

  it('自动登录:connectTarget 后 ready → connected;输出回显入账', async () => {
    const port = await engineServer();
    const service = makeRealService(() => [engineTarget(port)]);
    service.start();

    const outputs: string[] = [];
    service.onOutput(line => outputs.push(line.text));
    service.connectTarget(`127.0.0.1:${port}`);

    await until(() => service.getState(`127.0.0.1:${port}`) === 'connected');
    expect(service.getSessionState(`127.0.0.1:${port}`)).toBe('ready');
    expect(outputs.join('')).toContain('Welcome');
    service.dispose();
  });

  it('白名单闸:enableCommands + 内置快捷命令放行,白名单外与 :quit 拒;拒绝时无会话返回 false', async () => {
    const port = await engineServer();
    const service = makeRealService(() => [engineTarget(port)]);
    const key = `127.0.0.1:${port}`;

    service.start();
    // targets 已就位:会话未建立时过闸命令也返回 false(白名单闸过、无客户端)
    expect(service.sendCommand(key, 'getStatus')).toBe(false);
    // 内置快捷命令豁免(enableCommands 不含)
    expect(service.isAllowed(key, 'len(entities)')).toBe(true);
    expect(service.isAllowed('key-not-exists', 'len(entities)')).toBe(true);

    service.connectTarget(key);
    await until(() => service.getState(key) === 'connected');

    expect(service.sendCommand(key, 'getStatus')).toBe(true);
    expect(service.sendCommand(key, 'getStatus extra-arg')).toBe(true);
    expect(service.sendCommand(key, 'rm -rf /')).toBe(false);
    expect(service.sendCommand(key, ':quit')).toBe(false);
    await until(() => service.getOutput(key).some(line => line.includes('status: ok')));
    service.dispose();
  });

  it('输出超限裁剪到 500 行;断线拆除会话,状态回落由下一轮探测刷新', async () => {
    let clientSocket: net.Socket | null = null;
    const port = await listen(socket => {
      socket.on('error', () => undefined); // 探测型连接探完即 destroy
      socket.on('end', () => socket.end());
      clientSocket = socket;
      socket.write('password:');
      socket.on('data', () => {
        const lines: string[] = [];
        for (let index = 0; index < 505; index += 1) {
          lines.push(`line-${index}`);
        }
        socket.write(`${lines.join('\r\n')}\r\n[dbmgr@python ~]# `);
      });
    });
    const service = makeRealService(() => [engineTarget(port)]);
    const key = `127.0.0.1:${port}`;
    service.start();
    service.connectTarget(key);

    await until(() => service.getState(key) === 'connected');
    await until(() => service.getOutput(key).length > 0);
    await until(() => clientSocket !== null);
    clientSocket!.end();
    await until(() => service.getSessionState(key) === null);

    // 505 行数据 + 1 行提示符 = 506 行,裁到 500:丢最老 6 行(line-0..line-5)
    const output = service.getOutput(key);
    expect(output.length).toBeLessThanOrEqual(500);
    expect(output[0]).toContain('line-6');
    expect(output[output.length - 1]).toContain('[dbmgr@python ~]#');
    service.dispose();
  });

  it('未配密码 target 建会话:停在 awaiting-password → 灯 auth-required;错密码 → auth-rejected', async () => {
    let serverSocket: net.Socket | null = null;
    const port = await listen(socket => {
      socket.on('error', () => undefined);
      socket.on('end', () => socket.end());
      serverSocket = socket;
      socket.write('password:');
      socket.on('data', chunk => {
        const command = chunk.toString().trim();
        if (command === 'pwd123456') {
          socket.write('Welcome\r\n[dbmgr@python ~]# ');
        } else {
          socket.write('[dbmgr@password ~]# ');
        }
      });
    });
    // 无密码:不自动登录,灯停在 auth-required
    const noPwd = new TelnetService({
      getTargets: () => [engineTarget(port, { password: '' })],
      intervalMs: 3600000
    });
    noPwd.start();
    noPwd.connectTarget(`127.0.0.1:${port}`);
    await until(() => noPwd.getState(`127.0.0.1:${port}`) === 'auth-required');
    noPwd.dispose();

    // 错密码:引擎停 PASSWD 态,灯 auth-rejected
    serverSocket!.destroy();
    const wrongPwd = new TelnetService({
      getTargets: () => [engineTarget(port, { password: 'wrong' })],
      intervalMs: 3600000
    });
    wrongPwd.start();
    wrongPwd.connectTarget(`127.0.0.1:${port}`);
    await until(() => wrongPwd.getState(`127.0.0.1:${port}`) === 'auth-rejected');
    wrongPwd.dispose();
  });

  it('探测超时臂:停摆 socket 到点未连上判未开(注入 connect,不依赖环境路由)', async () => {
    // 真实网络里「连不上」可能是超时也可能是瞬时 ENETUNREACH(后者走 error 臂),
    // 故超时回调用停摆 socket 确定性驱动
    const stalled = (): net.Socket => {
      const socket = new EventEmitter() as unknown as net.Socket & {
        setTimeout: (ms: number, cb: () => void) => void;
        destroy: () => void;
      };
      socket.setTimeout = (ms, cb) => void setTimeout(cb, ms);
      socket.destroy = () => undefined;
      return socket;
    };
    const probe = makeProbeOne(30, stalled);
    await expect(probe('127.0.0.1', 1)).resolves.toBe(false);
  });

  it('持久会话在位时 probeOnce 跳过该目标(会话态即灯色)', async () => {
    const port = await engineServer();
    let probeCalls = 0;
    const service = new TelnetService({
      getTargets: () => [engineTarget(port)],
      probeOne: async (host, probePort) => {
        probeCalls += 1;
        return probePort === port;
      },
      intervalMs: 3600000
    });
    const key = `127.0.0.1:${port}`;
    service.start();
    await until(() => service.getState(key) === 'open');
    const callsBeforeSession = probeCalls;

    service.connectTarget(key);
    await until(() => service.getState(key) === 'connected');

    await service.probeOnce();
    expect(probeCalls).toBe(callsBeforeSession); // 会话在,未再探测
    expect(service.getState(key)).toBe('connected');
    service.dispose();
  });

  it('输出回显跳过空行', async () => {
    const port = await listen(socket => {
      socket.on('error', () => undefined);
      socket.on('end', () => socket.end());
      socket.write('password:');
      let authed = false;
      socket.on('data', () => {
        if (!authed) {
          authed = true;
          socket.write('first\r\n\r\n\r\nsecond\r\n[dbmgr@python ~]# ');
          return;
        }
        socket.write('[dbmgr@python ~]# ');
      });
    });
    const service = makeRealService(() => [engineTarget(port)]);
    const key = `127.0.0.1:${port}`;
    service.start();
    service.connectTarget(key);
    await until(() => service.getState(key) === 'connected');
    const texts = service.getOutput(key).filter(line => line.includes('first') || line.includes('second'));
    expect(texts).toHaveLength(2); // 两个空行未入账
    service.dispose();
  });

  it('过闸命令在会话未就绪时返回 false', async () => {
    const port = await engineServer();
    const service = makeRealService(() => [engineTarget(port)]);
    const key = `127.0.0.1:${port}`;
    service.start();
    service.connectTarget(key); // 握手进行中(connecting/awaiting-password)
    expect(service.sendCommand(key, 'getStatus')).toBe(false);
    await until(() => service.getState(key) === 'connected');
    expect(service.sendCommand(key, 'getStatus')).toBe(true);
    service.dispose();
  });

  it('connectTarget 对未知目标为空转;已存在会话先断旧再建新', async () => {
    const port = await engineServer();
    const service = makeRealService(() => [engineTarget(port)]);
    const key = `127.0.0.1:${port}`;
    service.start();

    service.connectTarget('nope:1');
    expect(service.getSessionState('nope:1')).toBeNull();

    service.connectTarget(key);
    await until(() => service.getSessionState(key) === 'ready');
    service.connectTarget(key);
    await until(() => service.getSessionState(key) === 'ready');
    service.dispose();
    expect(service.getSessionState(key)).toBeNull();
  });
});

describe('TELNET-EZ-001 会话控制台模式:白名单 ↔ 自由 Python(服务层闸+断线保留)', () => {
  const makeRealService = (getTargets: () => TelnetTarget[]): TelnetService =>
    new TelnetService({ getTargets, intervalMs: 3600000 });

  const engineTarget = (port: number, over: Partial<TelnetTarget> = {}): TelnetTarget => ({
    key: `127.0.0.1:${port}`,
    label: 'dbmgr',
    component: 'dbmgr',
    host: '127.0.0.1',
    port,
    password: 'pwd123456',
    enableCommands: ['getStatus'],
    ...over
  });

  const engineServer = (): Promise<number> =>
    listen(socket => {
      socket.on('error', () => undefined);
      socket.on('end', () => socket.end());
      socket.write('password:');
      let authed = false;
      let lineBuffer = '';
      socket.on('data', chunk => {
        lineBuffer += chunk.toString();
        let newlineIndex: number;
        while ((newlineIndex = lineBuffer.indexOf('\n')) >= 0) {
          const command = lineBuffer.slice(0, newlineIndex).replace(/\r$/, '').trim();
          lineBuffer = lineBuffer.slice(newlineIndex + 1);
          if (!command) {
            continue;
          }
          if (!authed) {
            authed = true;
            socket.write('Welcome dbmgr\r\n[dbmgr@python ~] >>> ');
            continue;
          }
          socket.write(`echo: ${command}\r\n[dbmgr@python ~] >>> `);
        }
      });
    });

  it('默认白名单闸:任意 Python 表达式拒;切自由 Python 后放行,:quit/空仍恒拒;切回白名单恢复闸', async () => {
    const port = await engineServer();
    const service = makeRealService(() => [engineTarget(port)]);
    const key = `127.0.0.1:${port}`;
    service.start();
    service.connectTarget(key);
    await until(() => service.getState(key) === 'connected');

    // 白名单默认:getStatus 过闸,任意 Python 拒
    expect(service.getConsoleMode(key)).toBe('whitelist');
    expect(service.sendCommand(key, 'getStatus')).toBe(true);
    expect(service.sendCommand(key, 'print("hello world")')).toBe(false);

    // 自由 Python:任意表达式放行(直接执行引擎侧 Python)
    service.setConsoleMode(key, 'python');
    expect(service.getConsoleMode(key)).toBe('python');
    expect(service.sendCommand(key, 'print("hello world")')).toBe(true);
    expect(service.sendCommand(key, 'KBEngine.entityTypes')).toBe(true);
    // :quit 关服务端进程,任何模式恒拒;空命令拒
    expect(service.sendCommand(key, ':quit')).toBe(false);
    expect(service.sendCommand(key, '   ')).toBe(false);

    // 互切回白名单:闸恢复
    service.setConsoleMode(key, 'whitelist');
    expect(service.sendCommand(key, 'print("hello world")')).toBe(false);
    expect(service.sendCommand(key, 'getStatus')).toBe(true);
    await until(() => service.getOutput(key).some(line => line.includes('echo: print')));
    service.dispose();
  });

  it('断线保留模式:disconnectTarget → 模式仍在;重连同目标沿用旧模式', async () => {
    const port = await engineServer();
    const service = makeRealService(() => [engineTarget(port)]);
    const key = `127.0.0.1:${port}`;
    service.start();
    service.connectTarget(key);
    await until(() => service.getState(key) === 'connected');

    service.setConsoleMode(key, 'python');
    expect(service.getConsoleMode(key)).toBe('python');

    // 断线(主动):会话拆,模式保留
    service.disconnectTarget(key);
    expect(service.getSessionState(key)).toBeNull();
    expect(service.getConsoleMode(key)).toBe('python');

    // 重连:沿用旧模式,自由 Python 表达式直接放行
    service.connectTarget(key);
    await until(() => service.getState(key) === 'connected');
    expect(service.getConsoleMode(key)).toBe('python');
    expect(service.sendCommand(key, 'len(KBEngine.globalData)')).toBe(true);
    service.dispose();
  });

  it('setConsoleMode:非法值忽略不动账;同值重复设置不刷 onDidChange', async () => {
    const port = await engineServer();
    const service = makeRealService(() => [engineTarget(port)]);
    const key = `127.0.0.1:${port}`;
    let changes = 0;
    service.onDidChange(() => {
      changes += 1;
    });

    service.setConsoleMode(key, 'python');
    expect(changes).toBe(1);
    expect(service.getConsoleMode(key)).toBe('python');
    // 同值:无迁移无事件
    service.setConsoleMode(key, 'python');
    expect(changes).toBe(1);
    // 非法值:忽略(类型守卫在服务层,面板传来的字符串不可信)
    service.setConsoleMode(key, 'free' as never);
    expect(service.getConsoleMode(key)).toBe('python');
    expect(changes).toBe(1);
    // 切回白名单:有事件(驱动面板重渲会话区)
    service.setConsoleMode(key, 'whitelist');
    expect(changes).toBe(2);
    service.dispose();
  });

  it('未知目标键:模式读写不炸,默认白名单', () => {
    const service = makeRealService(() => []);
    expect(service.getConsoleMode('nope:1')).toBe('whitelist');
    service.setConsoleMode('nope:1', 'python');
    expect(service.getConsoleMode('nope:1')).toBe('python');
    service.dispose();
  });
});

// RUST-422(HR-QA-010)telnet 配置驱动面工作区信任闸:目标主机来自工作区配置
// (kbengine.telnet.host / kbengine.xml),不受信工作区里自动探测与建会话
// 都是配置驱动网络出站(SSRF 面)——未信任不发任何探测包、不握手不发密码,
// 灯面如实回落 closed;缺省未注入=视为可信(零配置不回归),与 HTTP 快捷
// 请求信任闸同口径。
describe('RUST-422(HR-QA-010)未信任工作区:telnet 探测/会话双闸', () => {
  const target = (port: number): TelnetTarget => ({
    key: `127.0.0.1:${port}`,
    label: 'dbmgr',
    component: 'dbmgr',
    host: '127.0.0.1',
    port,
    password: 'pwd123456',
    enableCommands: []
  });

  it('未信任不发探测包:probeOne 零调用,灯面 closed,不反复发事件', async () => {
    let probeCalls = 0;
    let trusted = false;
    const service = new TelnetService({
      getTargets: () => [target(31000)],
      probeOne: async () => {
        probeCalls += 1;
        return true;
      },
      intervalMs: 3600000,
      isWorkspaceTrusted: () => trusted
    });
    const events: number[] = [];
    let count = 0;
    service.onDidChange(() => {
      count += 1;
      events.push(count);
    });
    service.start();
    await service.probeOnce();
    await service.probeOnce();
    expect(probeCalls).toBe(0);
    expect(service.getState('127.0.0.1:31000')).toBe('closed');
    expect(service.getTargets()).toEqual([target(31000)]);
    expect(events).toHaveLength(0);
    service.dispose();
  });

  it('缺省未注入=视为可信(零配置不回归):探测照常', async () => {
    let probeCalls = 0;
    const service = new TelnetService({
      getTargets: () => [target(32000)],
      probeOne: async () => {
        probeCalls += 1;
        return true;
      },
      intervalMs: 3600000
    });
    service.start();
    await until(() => service.getState('127.0.0.1:32000') === 'open');
    expect(probeCalls).toBeGreaterThan(0);
    service.dispose();
  });

  it('执行时刻读:已开灯在未信任轮回落 closed,「信任工作区」后下一轮恢复 open', async () => {
    let trusted = true;
    let open = true;
    const service = new TelnetService({
      getTargets: () => [target(33000)],
      probeOne: async () => open,
      intervalMs: 3600000,
      isWorkspaceTrusted: () => trusted
    });
    // 不用 start():每轮 awaited probeOnce,避免 start 的隐式首探与后续互吞
    await service.probeOnce();
    await until(() => service.getState('127.0.0.1:33000') === 'open');

    trusted = false;
    await service.probeOnce();
    expect(service.getState('127.0.0.1:33000')).toBe('closed');

    trusted = true;
    await service.probeOnce();
    await until(() => service.getState('127.0.0.1:33000') === 'open');
    service.dispose();
  });

  it('未信任拒绝建持久会话:真端口零握手零数据(不发密码)', async () => {
    let connections = 0;
    let received = '';
    const port = await listen(socket => {
      connections += 1;
      socket.on('error', () => undefined);
      socket.on('data', chunk => {
        received += chunk.toString();
      });
      socket.write('password:');
    });
    let trusted = false;
    const service = new TelnetService({
      getTargets: () => [target(port)],
      probeOne: async () => false,
      intervalMs: 3600000,
      isWorkspaceTrusted: () => trusted
    });
    service.start();
    service.connectTarget(`127.0.0.1:${port}`);
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(connections).toBe(0);
    expect(received).toBe('');
    expect(service.getState(`127.0.0.1:${port}`)).toBe('closed');
    service.dispose();
  });

  it('已信任照常建会话;持久会话键不受未信任探测轮回落', async () => {
    const port = await listen(socket => {
      socket.on('error', () => undefined);
      socket.on('end', () => socket.end());
      socket.write('password:');
      socket.on('data', chunk => {
        if (chunk.toString().trim() === 'pwd123456') {
          socket.write('Welcome dbmgr\r\n[dbmgr@python ~]# ');
        }
      });
    });
    let trusted = true;
    let probeCalls = 0;
    const service = new TelnetService({
      getTargets: () => [target(port)],
      probeOne: async () => {
        probeCalls += 1;
        return true;
      },
      intervalMs: 3600000,
      isWorkspaceTrusted: () => trusted
    });
    const key = `127.0.0.1:${port}`;
    service.start();
    await service.probeOnce();
    await until(() => service.getState(key) === 'open');
    service.connectTarget(key);
    await until(() => service.getState(key) === 'connected');
    const callsBefore = probeCalls;

    trusted = false;
    await service.probeOnce();
    expect(service.getState(key)).toBe('connected');
    expect(probeCalls).toBe(callsBefore);
    service.dispose();
  });
});
