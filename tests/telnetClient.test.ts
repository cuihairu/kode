import * as net from 'net';
import { EventEmitter } from 'events';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_QUICK_COMMANDS,
  isPythonCommandAllowed,
  consumeTelnetFrame,
  isCommandAllowed,
  KBEngineTelnetClient,
  looksLikePrompt,
  parseBanner,
  stripAnsiEscapes,
  stripTelnetControl,
  TELNET_PENDING_CAP,
  TelnetClientState
} from '../src/backend/telnetClient';

// KBEngineTelnetClient 与引擎 telnet_server.cpp/telnet_handler.cpp 的对齐
// 验证:真 TCP localhost 仿真服务端按引擎剧本发字节(欢迎横幅/password:
// 提示/IAC 协商噪声/密码拒重提示/提示符),断言三态握手、密码只写 socket、
// :quit 恒拒、断线翻转。

const servers: net.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve())))
  );
});

const listen = (handler: (socket: net.Socket) => void): Promise<number> =>
  new Promise(resolve => {
    // disconnect() tears down with an RST now: the server-side socket gets
    // ECONNRESET and would surface as an uncaught exception without a handler.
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

const untilState = async (
  client: KBEngineTelnetClient,
  state: TelnetClientState,
  timeoutMs = 2000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (client.state !== state) {
    if (Date.now() > deadline) {
      throw new Error(`state not reached: ${state} (current: ${client.state})`);
    }
    await new Promise(resolve => setTimeout(resolve, 15));
  }
};

const collect = (client: KBEngineTelnetClient): { chunks: string[]; closes: boolean[] } => {
  const collected = { chunks: [] as string[], closes: [] as boolean[] };
  client.options.events.onData = text => collected.chunks.push(text);
  client.options.events.onClose = hadError => collected.closes.push(hadError);
  return collected;
};

const makeClient = (port: number, password?: string): KBEngineTelnetClient =>
  new KBEngineTelnetClient({
    host: '127.0.0.1',
    port,
    password,
    events: {}
  });

/** 记录型假 socket:仿真服务端分块吐字节(write/end/destroy 记面)。 */
class FakeTelnetSocket extends EventEmitter {
  written: Buffer[] = [];
  ended = 0;
  destroyed = 0;
  write(data: Buffer | string): boolean {
    this.written.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
    return true;
  }
  end(): void {
    this.ended += 1;
  }
  destroy(): void {
    this.destroyed += 1;
  }
  unref(): void {}
}

describe('consumeTelnetFrame(跨块半包拼装)', () => {
  it('尾部落 IAC 半包保留,下一块拼齐成完整帧,剥控后正文出', () => {
    const r1 = consumeTelnetFrame(Buffer.from([65, 66, 255]));
    expect([...r1.frame]).toEqual([65, 66]);
    expect([...r1.rest]).toEqual([255]);
    // 分帧只切半包;完整序列仍在 frame,剥控在 stripTelnetControl 面
    const r2 = consumeTelnetFrame(Buffer.concat([r1.rest, Buffer.from([253, 1, 67])]));
    expect([...r2.frame]).toEqual([255, 253, 1, 67]);
    expect(r2.rest.length).toBe(0);
    // 帧只含第二块字节;剥控后余尾段 67
    expect([...stripTelnetControl(r2.frame)]).toEqual([67]);
  });

  it('IAC DO 缺参数半包保留,参数到位后整段成帧', () => {
    const r1 = consumeTelnetFrame(Buffer.from([255, 253]));
    expect(r1.frame.length).toBe(0);
    expect([...r1.rest]).toEqual([255, 253]);
    const r2 = consumeTelnetFrame(Buffer.concat([r1.rest, Buffer.from([1])]));
    expect([...r2.frame]).toEqual([255, 253, 1]);
    expect(r2.rest.length).toBe(0);
    expect([...stripTelnetControl(r2.frame)]).toEqual([]);
  });

  it('IAC SB 未到 SE 整段保留,SE 后正文成帧', () => {
    const r1 = consumeTelnetFrame(Buffer.from([255, 250, 31, 7]));
    expect(r1.frame.length).toBe(0);
    expect([...r1.rest]).toEqual([255, 250, 31, 7]);
    const r2 = consumeTelnetFrame(Buffer.concat([r1.rest, Buffer.from([255, 240, 65])]));
    expect([...r2.frame]).toEqual([255, 250, 31, 7, 255, 240, 65]);
    expect(r2.rest.length).toBe(0);
    expect([...stripTelnetControl(r2.frame)]).toEqual([65]);
  });

  it('完整块原样出;IAC IAC 跨块拼为字面 IAC', () => {
    const whole = consumeTelnetFrame(Buffer.from('hello'));
    expect(whole.frame.toString()).toBe('hello');
    expect(whole.rest.length).toBe(0);
    const r1 = consumeTelnetFrame(Buffer.from([65, 255]));
    expect([...r1.frame]).toEqual([65]);
    expect([...r1.rest]).toEqual([255]);
    const r2 = consumeTelnetFrame(Buffer.concat([r1.rest, Buffer.from([255, 66])]));
    expect([...r2.frame]).toEqual([255, 255, 66]);
    expect(r2.rest.length).toBe(0);
    // 帧只含第二块字节;IAC IAC → 字面 IAC,余 255,66
    expect([...stripTelnetControl(r2.frame)]).toEqual([255, 66]);
  });

  it('跨块多字节 UTF-8:半包拼齐再解码,无替换字符', () => {
    const bytes = Buffer.from('你好', 'utf8');
    const r1 = consumeTelnetFrame(bytes.subarray(0, 2));
    expect(r1.frame.length).toBe(0);
    expect(r1.rest.length).toBeGreaterThan(0);
    const r2 = consumeTelnetFrame(Buffer.concat([r1.rest, bytes.subarray(2)]));
    expect(r2.frame.toString('utf8')).toBe('你好');
    expect(r2.rest.length).toBe(0);
  });
});

describe('KBEngineTelnetClient 跨块帧(客户端接线)', () => {
  const fakeClient = (): { socket: FakeTelnetSocket; client: KBEngineTelnetClient; texts: string[] } => {
    const socket = new FakeTelnetSocket();
    const texts: string[] = [];
    const client = new KBEngineTelnetClient({
      host: '127.0.0.1',
      port: 1,
      events: { onData: t => texts.push(t) },
      socketFactory: () => socket as unknown as net.Socket
    });
    return { socket, client, texts };
  };

  it('跨块 IAC 协商:半包拼装后剥净,控制字节不漏进正文', async () => {
    const { socket, client, texts } = fakeClient();
    client.connect();
    // 第一块:IAC 半包;第二块:DO ECHO 参数 + 正文
    socket.emit('data', Buffer.from([255]));
    socket.emit('data', Buffer.concat([Buffer.from([253, 1]), Buffer.from('hello')]));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(texts.join('')).toBe('hello');
    expect(texts.join('')).not.toContain('ý'); // 无漏出控制字节
    client.disconnect();
  });

  it('半包超上限:强制成帧,不无限缓冲(内存有界)', async () => {
    const { socket, client, texts } = fakeClient();
    client.connect();
    socket.emit('data', Buffer.concat([Buffer.from([255, 250]), Buffer.alloc(TELNET_PENDING_CAP + 1, 7)]));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(texts.join('')).toBe(''); // 全部为控制半包,强制成帧后剥净
    expect((client as unknown as { pending: Buffer }).pending.length).toBe(0);
    client.disconnect();
  });
});

describe('telnet 文本清洗纯函数', () => {
  it('stripTelnetControl:协商两字节/子协商整段吞掉,IAC IAC 转义为字面 IAC', () => {
    const plain = Buffer.from('hello');
    expect(stripTelnetControl(plain).toString()).toBe('hello');

    // IAC DO ECHO(255 253 1) + IAC WILL SUPPRESS_GO_AHEAD(255 251 3)
    const negotiate = Buffer.from([104, 255, 253, 1, 255, 251, 3, 105]);
    expect(stripTelnetControl(negotiate).toString()).toBe('hi');

    // IAC SB 31 <payload> IAC SE 整段吞
    const sub = Buffer.from([255, 250, 31, 7, 7, 255, 240, 65]);
    expect(stripTelnetControl(sub).toString()).toBe('A');

    // IAC IAC → 字面 IAC
    const escaped = Buffer.from([65, 255, 255, 66]);
    expect([...stripTelnetControl(escaped)]).toEqual([65, 255, 66]);

    // IAC + 非协商字节(未知两字节命令):命令字节吞掉、正文保留
    const unknown = Buffer.from([65, 255, 200, 66]);
    expect([...stripTelnetControl(unknown)]).toEqual([65, 66]);
  });

  it('stripAnsiEscapes:CSI 与单字符 ESC 序列剥除,正文保留', () => {
    expect(stripAnsiEscapes('\x1b[32mok\x1b[0m')).toBe('ok');
    // ESC + 单字符(0x40-0x7E)序列整段剥除
    expect(stripAnsiEscapes('a\x1bb')).toBe('a');
    expect(stripAnsiEscapes('plain')).toBe('plain');
  });

  it('parseBanner:password: 提示/密码拒提示符/普通横幅三判', () => {
    expect(parseBanner('password:')).toEqual({
      requiresPassword: true,
      passwordRejected: false,
      text: 'password:'
    });
    expect(parseBanner('[dbmgr@password ~]# \r\n')).toMatchObject({
      requiresPassword: false,
      passwordRejected: true
    });
    const banner = parseBanner('KBEngine Welcome\r\n');
    expect(banner.requiresPassword).toBe(false);
    expect(banner.passwordRejected).toBe(false);
    expect(banner.text).toBe('KBEngine Welcome');
  });

  it('looksLikePrompt:引擎 root 层 # 与 python 层 >>> 识别', () => {
    expect(looksLikePrompt('[cellapp@python ~]# ')).toBe(true);
    expect(looksLikePrompt('[cellapp@root ~]# ')).toBe(true);
    expect(looksLikePrompt('[cellapp@python ~] >>> ')).toBe(true);
    expect(looksLikePrompt('some command output')).toBe(false);
    expect(looksLikePrompt('')).toBe(false);
  });

  it('isCommandAllowed:精确/带参前缀(空格与 python 括号两种形态)/空命令/:quit 恒拒/空白白名单项', () => {
    const whitelist = ['getCtrlEntities', 'set', '  '];
    expect(isCommandAllowed('getCtrlEntities', whitelist)).toBe(true);
    expect(isCommandAllowed('  getCtrlEntities  ', whitelist)).toBe(true);
    expect(isCommandAllowed('set foo bar', whitelist)).toBe(true);
    // python 调用形态:项 + ( 前缀放行(IDE-BOT-001,如 KBEngine.addBots(5))
    expect(isCommandAllowed('set(1, 2)', whitelist)).toBe(true);
    expect(isCommandAllowed('KBEngine.addBots(1000, 5, 10)', ['KBEngine.addBots'])).toBe(true);
    expect(isCommandAllowed('setfoo', whitelist)).toBe(false);
    expect(isCommandAllowed('len(entities)', whitelist)).toBe(false);
    expect(isCommandAllowed('', whitelist)).toBe(false);
    expect(isCommandAllowed('   ', whitelist)).toBe(false);
    // :quit 会关闭服务端进程,配进白名单也恒拒
    expect(isCommandAllowed(':quit', [':quit'])).toBe(false);
    expect(isCommandAllowed(':QUIT', whitelist)).toBe(false);
  });

  it('内置快捷命令均为只读表达式(TELNET-EZ-001 扩充 entities/globalData/KBEngine.debug 面)', () => {
    expect(BUILTIN_QUICK_COMMANDS.map(entry => entry.command)).toEqual([
      'len(entities)',
      'sorted(entities.keys())[:50]',
      'sorted({type(e).__name__ for e in entities.values()})',
      'list(KBEngine.globalData.keys())',
      'KBEngine.globalData',
      'KBEngine.debug',
      ':help'
    ]);
  });

  it('自由 Python 模式闸(TELNET-EZ-001):任意表达式放行,空命令与 :quit 恒拒', () => {
    expect(isPythonCommandAllowed('print("hello world")')).toBe(true);
    expect(isPythonCommandAllowed('KBEngine.entityTypes')).toBe(true);
    expect(isPythonCommandAllowed('  len(entities)  ')).toBe(true);
    expect(isPythonCommandAllowed('')).toBe(false);
    expect(isPythonCommandAllowed('   ')).toBe(false);
    // :quit 会关闭服务端进程,自由模式也恒拒(大小写不敏感)
    expect(isPythonCommandAllowed(':quit')).toBe(false);
    expect(isPythonCommandAllowed(':QUIT')).toBe(false);
  });
});

describe('KBEngineTelnetClient 边界分支', () => {
  it('服务端只发协商字节(清洗后空文本):不触发 onData 也不翻转状态', async () => {
    const port = await listen(socket => {
      socket.write(Buffer.from([255, 251, 3]));
    });
    const client = makeClient(port);
    const collected = collect(client);
    client.connect();

    await new Promise(resolve => setTimeout(resolve, 60));
    expect(collected.chunks).toEqual([]);
    expect(client.state).toBe('connecting');
    client.disconnect();
  });

  it('非提示符下行文本(横幅片段):入 onData 但不翻转 ready', async () => {
    const port = await listen(socket => {
      socket.write('KBEngine 正在启动,请稍候\r\n');
    });
    const client = makeClient(port);
    const collected = collect(client);
    client.connect();

    await new Promise(resolve => setTimeout(resolve, 60));
    expect(collected.chunks.join('')).toContain('KBEngine 正在启动');
    expect(client.state).toBe('connecting'); // 无提示符不得就绪
    client.disconnect();
  });

  it('会话未就绪(connecting 态)sendCommand 拒绝', async () => {
    // 连接一个永不应答的端口:状态停在 connecting
    const port = await listen(() => undefined);
    const client = makeClient(port);
    client.connect();

    expect(client.state).toBe('connecting');
    expect(client.sendCommand('len(entities)')).toBe(false);
    client.disconnect();
  });
});

describe('KBEngineTelnetClient 握手三态(真 TCP localhost 仿真)', () => {
  it('无密码组件:连接后直接欢迎横幅 + 提示符 → ready,清洗后文本入 onData', async () => {
    const port = await listen(socket => {
      // 引擎协商噪声 + 欢迎横幅 + python 层提示符
      socket.write(Buffer.from([255, 251, 3]));
      socket.write('KBEngine cellapp Welcome\r\n[cellapp@python ~]# ');
    });
    const client = makeClient(port);
    const collected = collect(client);
    client.connect();

    await untilState(client, 'ready');
    expect(collected.chunks.join('')).toContain('KBEngine cellapp Welcome');
    expect(collected.chunks.join('')).toContain('[cellapp@python ~]#');
    client.disconnect();
  });

  it('有密码组件:先 password: 提示,密码经 socket 提交后进 ready(密码不出现在 onData)', async () => {
    let received = '';
    const port = await listen(socket => {
      socket.write('password:');
      socket.on('data', chunk => {
        received = chunk.toString();
        socket.write('Welcome dbmgr\r\n[dbmgr@python ~]# ');
      });
    });
    const client = makeClient(port, 'pwd123456');
    const collected = collect(client);
    client.connect();

    await untilState(client, 'ready');
    expect(received.trim()).toBe('pwd123456');
    expect(collected.chunks.join('')).not.toContain('pwd123456');
    client.disconnect();
  });

  it('密码被拒:引擎停在 PASSWD 态重发 @password 提示符 → auth-rejected;随后断线 detail 区分', async () => {
    let serverSocket: net.Socket | null = null;
    const port = await listen(socket => {
      socket.on('error', () => undefined);
      socket.on('end', () => socket.end());
      serverSocket = socket;
      socket.write('password:');
      socket.on('data', () => {
        socket.write('[dbmgr@password ~]# ');
      });
    });
    const client = makeClient(port, 'wrong-password');
    const collected = collect(client);
    client.connect();

    await untilState(client, 'auth-rejected');
    serverSocket!.destroy(new Error('ECONNRESET'));
    await untilState(client, 'closed');
    // auth-rejected 后的 close:detail 走「认证被拒后连接关闭」分支
    expect(collected.closes).toEqual([false]);
  });

  it('不装 onClose/onData 回调也能完整走完 close 清理', async () => {
    const port = await listen(socket => {
      socket.on('error', () => undefined);
      socket.write('[cellapp@python ~]# ');
    });
    const client = new KBEngineTelnetClient({
      host: '127.0.0.1',
      port,
      events: { onStateChange: state => void state }
    });
    client.connect();
    await untilState(client, 'ready');
    client.disconnect();
    expect(client.state).toBe('closed');
  });

  it('未配密码:端口通但停在 awaiting-password,不自动登录', async () => {
    const port = await listen(socket => {
      socket.write('password:');
    });
    const client = makeClient(port);
    client.connect();

    await untilState(client, 'awaiting-password');
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(client.state).toBe('awaiting-password');
    client.disconnect();
  });

  it('ready 后 sendCommand 经服务层语义直接发送,:quit 恒拒', async () => {
    let received = '';
    const port = await listen(socket => {
      socket.write('[cellapp@python ~]# ');
      socket.on('data', chunk => {
        received = chunk.toString();
      });
    });
    const client = makeClient(port);
    client.connect();
    await untilState(client, 'ready');

    expect(client.sendCommand('len(entities)')).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(received).toBe('len(entities)\r\n');

    expect(client.sendCommand(':quit')).toBe(false);
    client.disconnect();
  });

  it('服务端断线:onClose 通知且状态翻转 closed;重连可再握手', async () => {
    let acceptCount = 0;
    const port = await listen(socket => {
      socket.on('error', () => undefined); // 服务端 RST 侧:吞掉自身 error 事件
      acceptCount += 1;
      if (acceptCount === 1) {
        // 首连即 RST 断线,模拟运行中断(引擎进程死)
        setTimeout(() => socket.destroy(new Error('ECONNRESET')), 20);
      } else {
        socket.write('[cellapp@python ~]# ');
      }
    });
    const client = makeClient(port);
    const collected = collect(client);
    client.connect();

    await untilState(client, 'closed');
    // 服务端 RST 到客户端走 EOF 路径,hadError 如实为 false;断线以 close 通知为准
    expect(collected.closes).toEqual([false]);

    client.connect();
    await untilState(client, 'ready');
    client.disconnect();
  });

  it('connect 失败(端口未开):error + close → closed 并通知 onClose', async () => {
    // 占住一个端口然后立刻关掉,拿到一个确定无人监听的端口号
    const port = await new Promise<number>(resolve => {
      const probe = net.createServer();
      probe.listen(0, '127.0.0.1', () => {
        const address = (probe.address() as net.AddressInfo).port;
        probe.close(() => resolve(address));
      });
    });
    const client = makeClient(port);
    const collected = collect(client);
    client.connect();

    await untilState(client, 'closed');
    expect(collected.closes).toEqual([true]);
  });

  it('disconnect 主动断开:状态 closed,重复 connect 在会话存活期内被忽略', async () => {
    const port = await listen(socket => {
      socket.write('[cellapp@python ~]# ');
    });
    const client = makeClient(port);
    client.connect();
    await untilState(client, 'ready');

    client.connect();
    client.disconnect();
    expect(client.state).toBe('closed');
    client.disconnect();
    expect(client.state).toBe('closed');
  });

  it('disconnect 全闭 fd:客户端 socket 即刻 close(非 FIN-WAIT-2 悬挂),onClose 不重复通知', async () => {
    // allowHalfOpen: the engine (C++ telnet_server) never closes its own
    // direction after receiving the client FIN; a Node server defaults to
    // allowHalfOpen=false and would auto-FIN back, which cannot reproduce the
    // hang. The hang face is on our side: end() alone keeps the fd open, the
    // socket lingers in FIN-WAIT-2 and 'close' never fires; destroy() really
    // closes the fd ('close' fires promptly) — the TELNETCLIENT-FINWAIT-001
    // incident face.
    let clientSocketClosed = false;
    let serverConn: net.Socket | null = null;
    const port = await new Promise<number>(resolve => {
      const server = net.createServer({ allowHalfOpen: true }, socket => {
        serverConn = socket;
        socket.write('[cellapp@python ~]# ');
        socket.on('error', () => undefined);
      });
      servers.push(server);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });
    const client = new KBEngineTelnetClient({
      host: '127.0.0.1',
      port,
      events: {},
      socketFactory: options => {
        const socket = net.connect(options);
        socket.on('close', () => {
          clientSocketClosed = true;
        });
        return socket;
      }
    });
    const collected = collect(client);
    client.connect();
    await untilState(client, 'ready');

    client.disconnect();
    expect(client.state).toBe('closed');
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(clientSocketClosed).toBe(true);
    // The disconnect path already finished up once (state emitted); the late
    // close event must not re-notify onClose
    expect(collected.closes).toEqual([]);
    // Tear down the half-open server-side connection so afterEach's
    // server.close() does not wait out its full timeout
    serverConn?.destroy();
  });

  it('disconnect 后可重连:新会话照常就绪(disconnected 闸复位)', async () => {
    const port = await listen(socket => {
      socket.write('[cellapp@python ~]# ');
    });
    const client = makeClient(port);
    client.connect();
    await untilState(client, 'ready');
    client.disconnect();
    expect(client.state).toBe('closed');

    client.connect();
    await untilState(client, 'ready');
    client.disconnect();
    expect(client.state).toBe('closed');
  });

  it('disconnect 优先 RST 拆链(引擎侧 CLOSE-WAIT 不堆积);老运行时回退 end+destroy', () => {
    // RST face: the live probe showed a graceful FIN leaves the engine session
    // dead in CLOSE-WAIT while an RST clears it, so the reset call must win
    // when the runtime offers it.
    class FakeRstSocket extends FakeTelnetSocket {
      resets = 0;
      resetAndDestroy(): void {
        this.resets += 1;
      }
    }
    const rstSocket = new FakeRstSocket();
    const rstClient = new KBEngineTelnetClient({
      host: '127.0.0.1',
      port: 1,
      events: {},
      socketFactory: () => rstSocket as unknown as net.Socket
    });
    rstClient.connect();
    rstClient.disconnect();
    expect(rstSocket.resets).toBe(1);
    expect(rstSocket.ended).toBe(0);
    expect(rstSocket.destroyed).toBe(0);
    // Fallback face (old runtimes without resetAndDestroy): end+destroy still
    // releases the client fd.
    const plainSocket = new FakeTelnetSocket();
    const plainClient = new KBEngineTelnetClient({
      host: '127.0.0.1',
      port: 1,
      events: {},
      socketFactory: () => plainSocket as unknown as net.Socket
    });
    plainClient.connect();
    plainClient.disconnect();
    expect(plainSocket.ended).toBe(1);
    expect(plainSocket.destroyed).toBe(1);
  });
});

describe('KBEngineTelnetClient 引擎真实字节流(逐段取自 telnet_handler.cpp)', () => {
  /**
   * 引擎密码通过后的真实下行流,此前用例从未复现的两处真实形态:
   * - 欢迎横幅、提示符、光标归位、IAC 协商**同段到达**;
   * - L884-900 五条协商命令的数组末尾各带一个字面 '\0' 终止字节——
   *   不属于 IAC 序列,会缀在提示符之后。
   */
  /** getWelcome() + sendEnter/sendNewLine:横幅、提示符、光标归位 */
  const engineWelcome = (component: string, layer: 'root' | 'python'): Buffer => {
    const prompt =
      layer === 'python' ? `[${component}@python ~] >>> ` : `[${component}@root ~]# `;
    return Buffer.concat([
      Buffer.from(
        `\x1b[1;32mwelcome to ${component} \r\n` +
          'Version: 2.5.10. \r\n' +
          '---------------------------------------------\r\n' +
          'Command List:\r\n' +
          '---------------------------------------------\x1b[0m\r\n'
      ),
      Buffer.from(`${prompt}\r\n${prompt}\x1b[9999999999D\x1b[${prompt.length}C`)
    ]);
  };

  /**
   * 密码通过后的完整流:L561-565 的五条 IAC 协商命令同段追在提示符之后。
   * 引擎无密码路径(telnet_server.cpp L184-191)只发 getWelcome(),不协商。
   */
  const engineHandshake = (component: string, layer: 'root' | 'python'): Buffer => {
    return Buffer.concat([
      engineWelcome(component, layer),
      Buffer.from([
        255, 250, 24, 0, 118, 116, 49, 48, 48, 255, 240, 0,
        255, 251, 3, 0,
        255, 251, 1, 0,
        255, 253, 24, 0,
        255, 250, 24, 1, 255, 240, 0
      ])
    ]);
  };

  const makeCommandServer = (
    component: string,
    layer: 'root' | 'python',
    password?: string,
    response = '3'
  ): { portPromise: Promise<number>; received: () => string } => {
    const receivedParts: string[] = [];
    const portPromise = listen(socket => {
      let handshaken = false;
      if (password) {
        socket.write('password:');
      } else {
        handshaken = true;
        socket.write(engineWelcome(component, layer));
      }
      socket.on('data', chunk => {
        receivedParts.push(chunk.toString());
        if (!handshaken) {
          handshaken = true;
          socket.write(engineHandshake(component, layer));
          return;
        }
        // 命令响应:python 表达式结果 + 新提示符(命令本身由引擎逐字回显)
        const prompt =
          layer === 'python' ? `[${component}@python ~] >>> ` : `[${component}@root ~]# `;
        socket.write(`\r\n${response}\r\n${prompt}`);
      });
    });
    return { portPromise, received: () => receivedParts.join('') };
  };

  it('python 层(引擎默认 default_layer):密码通过后真实流进 ready,命令可发且回显可达', async () => {
    const server = makeCommandServer('interfaces', 'python', 'pwd123456');
    const port = await server.portPromise;
    const client = makeClient(port, 'pwd123456');
    const collected = collect(client);
    client.connect();

    await untilState(client, 'ready');
    expect(server.received()).toContain('pwd123456');
    expect(collected.chunks.join('')).toContain('welcome to interfaces');
    expect(collected.chunks.join('')).toContain('[interfaces@python ~] >>>');

    expect(client.sendCommand('len(entities)')).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(collected.chunks.join('')).toContain('\r\n3\r\n');
    client.disconnect();
  });

  it('root 层:真实流同样进 ready(协商 NUL 终止字节不再挡提示符检测)', async () => {
    const server = makeCommandServer('baseapp', 'root', 'pwd123456');
    const port = await server.portPromise;
    const client = makeClient(port, 'pwd123456');
    client.connect();

    await untilState(client, 'ready');
    expect(client.sendCommand(':help')).toBe(true);
    client.disconnect();
  });

  it('无密码组件:横幅+光标归位同段到达也进 ready,sendCommand 后收到响应', async () => {
    const server = makeCommandServer('cellapp', 'python');
    const port = await server.portPromise;
    const client = makeClient(port);
    const collected = collect(client);
    client.connect();

    await untilState(client, 'ready');
    expect(client.sendCommand('len(entities)')).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(collected.chunks.join('')).toContain('\r\n3\r\n');
    client.disconnect();
  });
});

/* ---------------- KR-AUD-51: connect 超时 ---------------- */

/** 永不连上的假 socket:不发任何事件,记录 write/destroy */
class FakeNeverSocket extends EventEmitter {
  wrote: string[] = [];
  destroyed = false;
  override write(data: string): boolean {
    this.wrote.push(data);
    return true;
  }
  override destroy(): void {
    this.destroyed = true;
    this.emit('close', true);
  }
}

describe('KR-AUD-51: connect 无响应超时销毁 socket', () => {
  it('超时后 socket.destroy + 状态落 closed + onClose 一次', async () => {
    const socket = new FakeNeverSocket();
    const events: Array<{ state: TelnetClientState; detail: string }> = [];
    const closes: boolean[] = [];
    const client = new KBEngineTelnetClient({
      host: '127.0.0.1',
      port: 1,
      connectTimeoutMs: 40,
      events: {
        onStateChange: (state, detail) => events.push({ state, detail }),
        onClose: hadError => closes.push(hadError)
      },
      socketFactory: () => socket as unknown as net.Socket
    });
    client.connect();
    expect(client.state).toBe('connecting');
    await untilState(client, 'closed', 1000);
    expect(socket.destroyed).toBe(true);
    expect(closes).toEqual([true]);
    expect(events.at(-1)?.detail).toContain('超时');
  });

  it('正常握手在超时窗内完成:不误杀,连接保持 ready', async () => {
    const port = await listen(socket => {
      socket.write('[cellapp@python ~]# ');
    });
    const closes: boolean[] = [];
    const client = new KBEngineTelnetClient({
      host: '127.0.0.1',
      port,
      connectTimeoutMs: 400,
      events: {
        onClose: hadError => closes.push(hadError)
      }
    });
    client.connect();
    await untilState(client, 'ready');
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(client.state).toBe('ready');
    expect(closes).toEqual([]);
    client.disconnect();
  });

  /**
   * 注册期即到达的 socket:首包在 connect() 装配 socket 事件期间同步到达
   * (data 处理器注册时即触发)。此时 connect() 尚未排上 connect 超时
   * 定时器,handleData 的 clearConnectTimer 扑空;定时器随后照常排上,
   * 到点时会话已不在 connecting 态——KR-AUD-51 的守卫必须把这次到点
   * 挡回,不得把已就绪会话误杀成超时 closed。
   */
  class SyncDataSocket extends EventEmitter {
    destroyed = false;
    override on(event: string, listener: (...args: unknown[]) => void): this {
      super.on(event, listener);
      if (event === 'data') {
        listener(Buffer.from('[dbmgr@python ~]# '));
      }
      return this;
    }
    override write(): boolean {
      return true;
    }
    override destroy(): void {
      this.destroyed = true;
    }
    override end(): void {}
  }

  it('定时器到点时会话已就绪:守卫挡回,不误杀已就绪会话', async () => {
    const socket = new SyncDataSocket();
    const closes: boolean[] = [];
    const client = new KBEngineTelnetClient({
      host: '127.0.0.1',
      port: 1,
      connectTimeoutMs: 20,
      events: {
        onClose: hadError => closes.push(hadError)
      },
      socketFactory: () => socket as unknown as net.Socket
    });
    client.connect();
    // 注册期首包已把会话推到 ready;超时窗走完也不得翻转状态/销毁 socket
    expect(client.state).toBe('ready');
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(client.state).toBe('ready');
    expect(socket.destroyed).toBe(false);
    expect(closes).toEqual([]);
  });
});

/* ---------------- consumeTelnetFrame 半包切帧的其余引擎形态 ---------------- */

describe('consumeTelnetFrame 半包切帧的其余引擎形态', () => {
  it('子协商内 IAC IAC 转义按字面量跳过:整段序列成帧,不误切半包', () => {
    // IAC SB 24 <IAC IAC 转义字面量> 118 IAC SE 正文——转义对的第二个
    // IAC 不得被当成新序列起点把帧腰斩
    const buf = Buffer.from([255, 250, 24, 255, 255, 118, 255, 240, 65, 66]);
    const r = consumeTelnetFrame(buf);
    expect(r.rest.length).toBe(0);
    expect([...r.frame]).toEqual([...buf]);
  });

  it('非协商两字节命令(IAC 后接普通命令字节)整体吞掉成帧', () => {
    // IAC GA(249)不在 DO/DONT/WILL/WONT/SB 之列:命令字节在位即整体吞掉,
    // 不按半包保留
    const buf = Buffer.from([65, 255, 249, 66]);
    const r = consumeTelnetFrame(buf);
    expect(r.rest.length).toBe(0);
    expect([...r.frame]).toEqual([65, 255, 249, 66]);
    expect([...stripTelnetControl(r.frame)]).toEqual([65, 66]);
  });

  it('两字节/四字节完整 UTF-8 字符结尾:整帧出无半包', () => {
    const two = consumeTelnetFrame(Buffer.from('é', 'utf8'));
    expect(two.rest.length).toBe(0);
    expect(two.frame.toString('utf8')).toBe('é');
    const four = consumeTelnetFrame(Buffer.from('😀', 'utf8'));
    expect(four.rest.length).toBe(0);
    expect(four.frame.toString('utf8')).toBe('😀');
  });

  it('整块续字节/孤立续字节与非法头:不猜测按原样出帧', () => {
    // 全块都是续字节(无任何首字节可锚):截断检测如实放弃,原样出帧
    const allContinuation = consumeTelnetFrame(Buffer.from([0x80, 0x80]));
    expect([...allContinuation.frame]).toEqual([0x80, 0x80]);
    expect(allContinuation.rest.length).toBe(0);
    // 非法头字节(0xf8 不属任何 UTF-8 首字节形态)后跟续字节:不猜,原样出帧
    const illegalLead = consumeTelnetFrame(Buffer.from([0xf8, 0x80]));
    expect([...illegalLead.frame]).toEqual([0xf8, 0x80]);
    expect(illegalLead.rest.length).toBe(0);
  });
});
