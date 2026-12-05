/**
 * MEMTRACE-001 ① shared short-lived telnet python-session core
 * (backend/telnetPythonSession): the connect-:python-send-disconnect
 * choreography extracted from autoDebugpy — real KBEngineTelnetClient
 * against a fake engine server (the same harness shape
 * tests/autoDebugpy.test.ts uses).
 */
import * as http from 'http';
import * as net from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { runTelnetPythonSession } from '../src/backend/telnetPythonSession';

const servers: net.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve())))
  );
});

const freePort = (): Promise<number> =>
  new Promise(resolve => {
    const server = http.createServer();
    servers.push(server);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });

interface FakeEngineOptions {
  password?: string;
  /** Reply text prepended before the receipt prompt for a python-layer line */
  replyFor?: (line: string, layer: string) => string;
}

const startFakeEngine = async (
  options: FakeEngineOptions = {}
): Promise<{ port: number; received: string[] }> => {
  const received: string[] = [];
  const server = net.createServer(socket => {
    // disconnect() tears down with an RST now: swallow the server-side
    // ECONNRESET so it does not surface as an uncaught exception.
    socket.on('error', () => undefined);
    let layer: 'password' | 'root' | 'python' = options.password ? 'password' : 'root';
    socket.write(options.password ? 'password: ' : '\r\nKBEngine console\r\n[cellapp@root ~]# ');
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim().length === 0) {
          continue;
        }
        received.push(line);
        if (layer === 'password') {
          layer = 'root';
          socket.write('\r\nKBEngine console\r\n[cellapp@root ~]# ');
        } else if (line.trim() === ':python') {
          layer = 'python';
          socket.write('[cellapp@python ~] >>> ');
        } else if (layer === 'python') {
          const reply = options.replyFor ? options.replyFor(line, layer) : '';
          socket.write(`${reply}>>> `);
        } else {
          socket.write('[cellapp@root ~]# ');
        }
      }
    });
  });
  servers.push(server);
  const port = await new Promise<number>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
  return { port, received };
};

describe('runTelnetPythonSession(短命会话核心)', () => {
  it('root 层起步:先 :python 再按序发各命令,逐条等回执', async () => {
    const { port, received } = await startFakeEngine();
    const result = await runTelnetPythonSession(
      { host: '127.0.0.1', port },
      [
        { command: 'cmd_one = 1', label: '第一条' },
        { command: 'cmd_two = 2', label: '第二条' }
      ],
      { stepTimeoutMs: 2000, schedule: ms => new Promise(resolve => setTimeout(resolve, ms)) }
    );
    expect(result.status).toBe('ran');
    expect(received).toEqual([':python', 'cmd_one = 1', 'cmd_two = 2']);
    expect(result.output).toContain('>>>');
  });

  it('默认已在 python 层(default_layer=python,连上就是 >>> ):不重复切层,直接发命令', async () => {
    // Engine kbengine_defaults default_layer=python: a component configured
    // so greets with the python prompt directly — no :python switch happens
    const received: string[] = [];
    const server = net.createServer(socket => {
      // disconnect() tears down with an RST now: swallow the ECONNRESET.
      socket.on('error', () => undefined);
      socket.write('\r\nKBEngine console\r\n[cellapp@python ~] >>> ');
      let buffer = '';
      socket.on('data', chunk => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim().length === 0) {
            continue;
          }
          received.push(line);
          socket.write('>>> ');
        }
      });
    });
    servers.push(server);
    const port = await new Promise<number>(resolve => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });
    const result = await runTelnetPythonSession({ host: '127.0.0.1', port }, [{ command: 'x = 1' }], {
      stepTimeoutMs: 2000,
      schedule: ms => new Promise(resolve => setTimeout(resolve, ms))
    });
    expect(result.status).toBe('ran');
    expect(received).toEqual(['x = 1']);
  });

  it('有密码组件:握手后照常进 python 层发命令', async () => {
    const { port, received } = await startFakeEngine({ password: 'sekret' });
    const result = await runTelnetPythonSession(
      { host: '127.0.0.1', port, password: 'sekret' },
      [{ command: 'len(entities)', label: '查询' }],
      { stepTimeoutMs: 2000, schedule: ms => new Promise(resolve => setTimeout(resolve, ms)) }
    );
    expect(result.status).toBe('ran');
    expect(received).toContain('len(entities)');
  });

  it('命令 Traceback:判失败带末三行,不抛', async () => {
    const { port } = await startFakeEngine({
      replyFor: line =>
        line.includes('boom') ? 'Traceback (most recent call last):\n  ValueError: boom\n' : ''
    });
    const result = await runTelnetPythonSession({ host: '127.0.0.1', port }, [{ command: 'boom()' }], {
      stepTimeoutMs: 2000,
      schedule: ms => new Promise(resolve => setTimeout(resolve, ms))
    });
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('python 层报错');
    expect(result.detail).toContain('ValueError: boom');
  });

  it('端口没人监听:等待提示符超时如实失败,不抛', async () => {
    const port = await freePort();
    const result = await runTelnetPythonSession({ host: '127.0.0.1', port }, [{ command: 'x = 1' }], {
      stepTimeoutMs: 300,
      schedule: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 30)))
    });
    expect(result.status).toBe('failed');
    expect(result.detail).toBe('等待telnet 提示符超时');
  });

  it('autoDebugpy 契约保持:listen 单命令跑通,回执后断开', async () => {
    const { port, received } = await startFakeEngine();
    const { injectDebugpyListen } = await import('../src/autoDebugpy');
    const result = await injectDebugpyListen({ host: '127.0.0.1', port, password: '' }, 5678, {
      stepTimeoutMs: 2000,
      schedule: ms => new Promise(resolve => setTimeout(resolve, ms))
    });
    expect(result.status).toBe('injected');
    expect(result.detail).toContain('debugpy.listen 127.0.0.1:5678');
    expect(received).toEqual([':python', 'import debugpy; debugpy.listen(("127.0.0.1", 5678))']);
  });
});
