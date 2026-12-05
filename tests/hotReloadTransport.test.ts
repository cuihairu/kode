import { describe, expect, it } from 'vitest';
import * as net from 'net';
import {
  buildReloadHttpRequest,
  createDefaultHotReloadChannel,
  defaultReloadTelnetConnector,
  defaultReloadWaitForReady,
  generateReloadRequestId,
  HttpReloadTransport,
  KbengineOfficialTransport,
  normalizeReloadChannelConfig,
  parseReloadHttpReceipts,
  resolveReloadTransport,
  substituteReloadVariables,
  type ReloadHttpRunner,
  type ReloadReceipt,
  type ReloadSendSummary,
  type ReloadTarget,
  type ReloadTelnetConnection
} from '../src/backend/hotReloadTransport';
import type { HttpRequestEntry } from '../src/backend/httpRequests';

const target: ReloadTarget = { rootId: '/ws/scripts', targetId: 'baseapp' };
const files = ['/ws/scripts/base/Monster.py', '/ws/scripts/cell/Avatar.py'];

const entry = (overrides: Partial<HttpRequestEntry> = {}): HttpRequestEntry => ({
  name: 'reload',
  url: 'http://127.0.0.1:8000/api/hotfix?files=${files}',
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-files': '${fileList}' },
  body: '{"files":${files}}',
  enabled: true,
  keybinding: '',
  ...overrides
});

const runStub = (result: { status: number; body: string }): ReloadHttpRunner => async () => result;

const collect = (summary: ReloadSendSummary): ReloadReceipt[] => summary.receipts;

describe('substituteReloadVariables (IDE-HOT-101 占位)', () => {
  it('${files} 替换为 JSON 数组,${fileList} 替换为逗号分隔', () => {
    expect(substituteReloadVariables('files=${files}', files)).toBe(
      `files=${JSON.stringify(files)}`
    );
    expect(substituteReloadVariables('list=${fileList}', files)).toBe('list=' + files.join(','));
  });

  it('未知占位原样保留,已知变量经上下文解析', () => {
    expect(substituteReloadVariables('${module}/${filename}', files, { folders: [] })).toBe(
      '${module}/${filename}'
    );
    const substituted = substituteReloadVariables('${workspaceFolder}', files, {
      folders: [{ fsPath: '/ws', name: 'ws' }]
    });
    expect(substituted).toBe('/ws');
  });

  it('空文件集 → 空 JSON 数组 / 空串', () => {
    expect(substituteReloadVariables('${files}', [])).toBe('[]');
    expect(substituteReloadVariables('${fileList}', [])).toBe('');
  });
});

describe('parseReloadHttpReceipts (IDE-HOT-101 回执解析)', () => {
  it('单对象 accepted 回执 → accepted', () => {
    const receipts = parseReloadHttpReceipts(
      JSON.stringify({ status: 'accepted', file: files[0], digest: 'a'.repeat(64) }),
      files
    );
    expect(receipts).toEqual([
      { status: 'accepted', file: files[0], digest: 'a'.repeat(64) },
      { status: 'sent', file: files[1], detail: expect.stringContaining('无匹配') }
    ]);
  });

  it('数组 accepted/applied/failed 逐条识别', () => {
    const receipts = parseReloadHttpReceipts(
      JSON.stringify([
        { status: 'accepted', file: files[0], digest: 'a'.repeat(64) },
        { status: 'applied', file: files[1], digest: 'b'.repeat(64) }
      ]),
      files
    );
    expect(receipts).toEqual([
      { status: 'accepted', file: files[0], digest: 'a'.repeat(64) },
      { status: 'applied', file: files[1], digest: 'b'.repeat(64) }
    ]);
  });

  it('非 JSON → 全部 sent(不 claim applied)', () => {
    const receipts = parseReloadHttpReceipts('server said hi', files);
    expect(receipts).toHaveLength(2);
    expect(receipts.every(r => r.status === 'sent')).toBe(true);
  });

  it('file 不在所发集/未知状态 → 该文件落 sent', () => {
    const receipts = parseReloadHttpReceipts(
      JSON.stringify([
        { status: 'accepted', file: '/elsewhere/NotMine.py' },
        { status: 'queued', file: files[0] }
      ]),
      files
    );
    expect(receipts).toEqual([
      { status: 'sent', file: files[0], detail: expect.stringContaining('无匹配') },
      { status: 'sent', file: files[1], detail: expect.stringContaining('无匹配') }
    ]);
  });

  it('failed 带 reason 识别', () => {
    const receipts = parseReloadHttpReceipts(
      JSON.stringify({ status: 'failed', file: files[0], reason: 'boom' }),
      files
    );
    expect(receipts[0]).toEqual({ status: 'failed', file: files[0], reason: 'boom' });
  });
});

describe('HttpReloadTransport.send (IDE-HOT-101 验收 1/2)', () => {
  it('${files} 替换进 url/headers/body,回执逐条推送,返回汇总', async () => {
    const captured: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
    const transport = new HttpReloadTransport(entry(), {
      run: request => {
        captured.push(request);
        return Promise.resolve({
          status: 200,
          body: JSON.stringify({ status: 'applied', file: files[0], digest: 'd'.repeat(64) })
        });
      }
    });
    const pushed: ReloadReceipt[] = [];
    const summary = await transport.send(target, files, r => pushed.push(r));
    expect(captured[0].url).toContain('files=');
    expect(captured[0].url).toContain(JSON.stringify(files));
    expect(captured[0].headers['x-files']).toBe(files.join(','));
    expect(captured[0].body).toContain(JSON.stringify(files));
    expect(pushed).toHaveLength(2);
    expect(pushed[0].status).toBe('applied');
    expect(collect(summary)).toHaveLength(2);
    expect(summary.kind).toBe('http');
  });

  it('非 2xx → 全 failed', async () => {
    const transport = new HttpReloadTransport(entry(), { run: runStub({ status: 500, body: 'err' }) });
    const summary = await transport.send(target, files, () => undefined);
    expect(summary.receipts).toEqual([
      { status: 'failed', file: files[0], reason: expect.stringContaining('500'), requestId: expect.any(String) },
      { status: 'failed', file: files[1], reason: expect.stringContaining('500'), requestId: expect.any(String) }
    ]);
  });

  it('profile 的响应体上限传入执行器，截断回包只记送达', async () => {
    const config = normalizeReloadChannelConfig({
      channel: 'http',
      http: entry({ maxResponseBytes: 512 })
    });
    const transport = resolveReloadTransport(config, {
      http: {
        run: async request => {
          expect(request.maxResponseBytes).toBe(512);
          return {
            status: 200,
            body: JSON.stringify({ file: files[0], status: 'applied', digest: 'a'.repeat(64) }),
            bodyTruncated: true
          };
        }
      }
    })!;
    const summary = await transport.send(target, files, () => undefined);
    expect(summary.receipts).toEqual(files.map(file => ({
      file,
      status: 'sent',
      detail: expect.stringContaining('截断'),
      requestId: expect.any(String)
    })));
  });

  it('执行器抛错 → 全 failed(不吞异常;RUST-419 原因带分类前缀)', async () => {
    const transport = new HttpReloadTransport(entry(), {
      run: async () => {
        throw new Error('connection refused');
      }
    });
    const summary = await transport.send(target, files, () => undefined);
    expect(summary.receipts).toEqual([
      { status: 'failed', file: files[0], reason: '传输失败:见原始原因(原始:connection refused)', requestId: expect.any(String) },
      { status: 'failed', file: files[1], reason: '传输失败:见原始原因(原始:connection refused)', requestId: expect.any(String) }
    ]);
  });
});

// RUST-420(HR-QA-008)端点策略闸:profile 部署通道的 HTTP 目的地(配置声明
// 的 URL)发出前过端点策略——默认只放行 loopback;非 loopback 未授权一律
// 阻止(不发请求,逐文件 failed 回执携带阻止原因),已授权放行但逐次落
// 安全警告。与 httpRequestService 快捷请求闸同判据(安全默认收紧)。
describe('HttpReloadTransport 端点策略闸(RUST-420)', () => {
  const nonLoopbackEntry = (): HttpRequestEntry =>
    entry({ url: 'http://10.0.0.8:32000/reload' });

  it('loopback 目标:放行(零警告,请求照发)', async () => {
    const captured: string[] = [];
    const transport = new HttpReloadTransport(entry(), {
      run: async request => {
        captured.push(request.url);
        return { status: 200, body: '{}' };
      }
    });
    const summary = await transport.send(target, files, () => undefined);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain('127.0.0.1');
    // 无回执协议,只记送达;零安全警告(loopback 本意)
    expect(summary.receipts[0].status).toBe('sent');
    if (summary.receipts[0].status === 'sent') {
      expect(summary.receipts[0].detail).not.toContain('非 loopback');
    }
  });

  it('非 loopback 未授权(缺省不注入):一律阻止,零 runner 调用,全 failed 带原因', async () => {
    let calls = 0;
    const transport = new HttpReloadTransport(nonLoopbackEntry(), {
      run: async () => {
        calls += 1;
        return { status: 200, body: '{}' };
      }
    });
    const summary = await transport.send(target, files, () => undefined);
    expect(calls).toBe(0);
    expect(summary.receipts).toHaveLength(files.length);
    for (const receipt of summary.receipts) {
      expect(receipt.status).toBe('failed');
      if (receipt.status === 'failed') {
        expect(receipt.reason).toContain('非 loopback 端点已阻止');
        expect(receipt.reason).toContain('10.0.0.8');
      }
    }
  });

  it('非 loopback 显式授权:放行,逐次安全警告贴回执', async () => {
    const captured: string[] = [];
    const transport = new HttpReloadTransport(nonLoopbackEntry(), {
      allowNonLoopback: () => true,
      run: async request => {
        captured.push(request.url);
        return { status: 200, body: '{}' };
      }
    });
    const summary = await transport.send(target, files, () => undefined);
    expect(captured).toHaveLength(1);
    expect(summary.receipts[0].status).toBe('sent');
    if (summary.receipts[0].status === 'sent') {
      expect(summary.receipts[0].detail).toContain('非 loopback 端点');
      expect(summary.receipts[0].detail).toContain('已显式授权');
    }
  });

  it('授权执行时刻读:未授权阻止,同一调用点授权后恢复发送', async () => {
    let authorized = false;
    let calls = 0;
    const transport = new HttpReloadTransport(nonLoopbackEntry(), {
      allowNonLoopback: () => authorized,
      run: async () => {
        calls += 1;
        return { status: 200, body: '{}' };
      }
    });
    const blocked = await transport.send(target, files, () => undefined);
    expect(calls).toBe(0);
    expect(blocked.receipts[0].status).toBe('failed');
    authorized = true;
    const allowed = await transport.send(target, files, () => undefined);
    expect(calls).toBe(1);
    expect(allowed.receipts[0].status).not.toBe('failed');
  });

  it('probe 非 loopback 未授权:阻止,如实报不可达+原因,零 runner 调用', async () => {
    let calls = 0;
    const transport = new HttpReloadTransport(nonLoopbackEntry(), {
      run: async () => {
        calls += 1;
        return { status: 200, body: '' };
      }
    });
    const result = await transport.probe();
    expect(calls).toBe(0);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('非 loopback 端点已阻止');
    expect(result.detail).toContain('10.0.0.8');
  });

  it('probe 非 loopback 已授权:放行,安全警告附 detail', async () => {
    const transport = new HttpReloadTransport(nonLoopbackEntry(), {
      allowNonLoopback: () => true,
      run: async () => ({ status: 200, body: '' })
    });
    const result = await transport.probe();
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('端点可达');
    expect(result.detail).toContain('非 loopback 端点');
    expect(result.detail).toContain('已显式授权');
  });

  it('resolveReloadTransport 顶层 allowNonLoopback 透传给 HTTP 通道', async () => {
    const config = normalizeReloadChannelConfig({
      channel: 'http',
      http: nonLoopbackEntry()
    });
    const transport = resolveReloadTransport(config, {
      allowNonLoopback: () => true,
      http: {
        run: async () => ({ status: 200, body: '{}' })
      }
    })!;
    const summary = await transport.send(target, files, () => undefined);
    expect(summary.receipts[0].status).not.toBe('failed');
  });
});

// F4 回归(2026-11-05 审核):HTTP 通道忽略可选 targetId——回执带错误
// targetId 仍可 accepted/applied。修后:目标传入解析,显式不一致的
// targetId 回执一律拒绝;${targetId} 占位透传,请求侧也能区分目标。
describe('F4 回归:HTTP 通道透传并核验 targetId', () => {
  it('回执显式 targetId 与目标一致 → 接受并回显 targetId', () => {
    const receipts = parseReloadHttpReceipts(
      JSON.stringify({ status: 'applied', file: files[0], digest: 'd'.repeat(64), targetId: 'baseapp' }),
      files,
      'baseapp'
    );
    expect(receipts[0]).toEqual({
      status: 'applied',
      file: files[0],
      digest: 'd'.repeat(64),
      targetId: 'baseapp'
    });
  });

  it('回执显式 targetId 与目标不一致 → 拒绝该回执,该文件落 sent(不 claim applied)', () => {
    const receipts = parseReloadHttpReceipts(
      JSON.stringify([
        { status: 'applied', file: files[0], digest: 'd'.repeat(64), targetId: 'other-app' },
        { status: 'accepted', file: files[1], targetId: 'baseapp' }
      ]),
      files,
      'baseapp'
    );
    // 被拒回执的文件在回退段如实落 sent(带不一致原因);一致回执照常接受
    expect(receipts[0]).toEqual({ status: 'accepted', file: files[1], targetId: 'baseapp' });
    expect(receipts[1]).toMatchObject({ status: 'sent', file: files[0] });
    expect(JSON.stringify(receipts[1])).toContain('targetId');
  });

  it('${targetId} 占位替换为发送目标(url/headers/body 均可)', async () => {
    const captured: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    const transport = new HttpReloadTransport(
      entry({
        url: 'http://127.0.0.1:8000/${targetId}/reload?files=${files}',
        body: '{"target":"${targetId}","files":${files}}'
      }),
      {
        run: request => {
          captured.push(request);
          return Promise.resolve({ status: 200, body: 'ok' });
        }
      }
    );
    await transport.send(target, files, () => undefined);
    expect(captured[0].url).toContain('/baseapp/reload');
    expect(captured[0].body).toContain('"target":"baseapp"');
  });

  it('F4 二轮回归:显式非字符串 targetId(null/数字/对象)→ 拒绝该回执,不当「未提供」处理', () => {
    for (const bad of [null, 42, { id: 'baseapp' }]) {
      const receipts = parseReloadHttpReceipts(
        JSON.stringify({ status: 'applied', file: files[0], digest: 'd'.repeat(64), targetId: bad }),
        files,
        'baseapp'
      );
      // 非字符串 targetId 是畸形回执不是缺省:绝不按未提供处理而接受 applied
      expect(receipts.some(r => r.status === 'applied' || r.status === 'accepted')).toBe(false);
      expect(receipts[0]).toMatchObject({ status: 'sent', file: files[0] });
      expect(JSON.stringify(receipts[0])).toContain('targetId');
    }
  });

  it('F4 二轮回归:JSON 请求体自动附加 targetId 字段(不依赖 ${targetId} 模板占位符)', async () => {
    const captured: Array<{ body: string }> = [];
    const transport = new HttpReloadTransport(
      // 模板没有 ${targetId} 占位符:请求侧仍必须让接收端知道目标
      entry({ body: '{"files":${files}}' }),
      {
        run: async request => {
          captured.push(request);
          return { status: 200, body: 'ok' };
        }
      }
    );
    await transport.send(target, files, () => undefined);
    const parsed = JSON.parse(captured[0].body);
    expect(parsed.targetId).toBe('baseapp');
    expect(parsed.files).toEqual(files);
  });

  it('F4 二轮回归:请求体已有显式 targetId 字段 → 不覆盖', async () => {
    const captured: Array<{ body: string }> = [];
    const transport = new HttpReloadTransport(
      entry({ body: '{"targetId":"explicit-target","files":${files}}' }),
      {
        run: async request => {
          captured.push(request);
          return { status: 200, body: 'ok' };
        }
      }
    );
    await transport.send(target, files, () => undefined);
    const parsed = JSON.parse(captured[0].body);
    expect(parsed.targetId).toBe('explicit-target');
    expect(parsed.files).toEqual(files);
  });

  it('端到端:回包 applied 带不匹配 targetId → 通道不产生 applied 回执', async () => {
    const transport = new HttpReloadTransport(entry(), {
      run: async () => ({
        status: 200,
        body: JSON.stringify({
          status: 'applied',
          file: files[0],
          digest: 'd'.repeat(64),
          targetId: 'someone-else'
        })
      })
    });
    const pushed: ReloadReceipt[] = [];
    await transport.send(target, files, r => pushed.push(r));
    expect(pushed.some(r => r.status === 'applied')).toBe(false);
    expect(pushed[0]).toMatchObject({ status: 'sent', file: files[0] });
  });
});

// F5(关联 id,RUST-433):发送侧逐发送生成关联标识——请求体自动附加
// request_id、接收端逐字回显、回执 request_id 与本次发送不一致的整条拒绝。
// 修后:跨发送乱序/迟到回执不再靠 targetId+file 猜,按关联标识精确归账。
describe('F5 关联 id:HTTP 通道逐发送关联标识', () => {
  it('generateReloadRequestId:逐调用唯一,形如 req-<时钟>-<序列>-<随机尾>', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const id = generateReloadRequestId();
      expect(id).toMatch(/^req-[0-9a-z]+-[0-9a-z]+-[0-9a-z]{6}$/);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
  });

  it('回执显式 request_id 与本次发送一致 → 接受并回显 requestId', () => {
    const receipts = parseReloadHttpReceipts(
      JSON.stringify({ status: 'applied', file: files[0], digest: 'd'.repeat(64), request_id: 'req-1' }),
      files,
      'baseapp',
      'req-1'
    );
    expect(receipts[0]).toEqual({
      status: 'applied',
      file: files[0],
      digest: 'd'.repeat(64),
      requestId: 'req-1'
    });
  });

  it('回执显式 request_id 与本次发送不一致 → 整条拒绝,该文件落 sent(不归本次发送)', () => {
    const receipts = parseReloadHttpReceipts(
      JSON.stringify([
        // 迟到/乱序回执:属于上一次发送的关联标识
        { status: 'applied', file: files[0], digest: 'd'.repeat(64), request_id: 'req-older' },
        { status: 'accepted', file: files[1], request_id: 'req-now' }
      ]),
      files,
      'baseapp',
      'req-now'
    );
    expect(receipts[0]).toEqual({ status: 'accepted', file: files[1], requestId: 'req-now' });
    expect(receipts[1]).toMatchObject({ status: 'sent', file: files[0] });
    expect(JSON.stringify(receipts[1])).toContain('request_id');
  });

  it('回执未提供 request_id → 不影响接收(可选字段,缺失才是未提供)', () => {
    const receipts = parseReloadHttpReceipts(
      JSON.stringify({ status: 'accepted', file: files[0] }),
      files,
      'baseapp',
      'req-now'
    );
    expect(receipts[0]).toEqual({ status: 'accepted', file: files[0] });
  });

  it('显式非字符串 request_id(null/数字/对象)→ 整条拒绝,不当「未提供」处理', () => {
    for (const bad of [null, 42, { id: 'req-1' }]) {
      const receipts = parseReloadHttpReceipts(
        JSON.stringify({ status: 'applied', file: files[0], digest: 'd'.repeat(64), request_id: bad }),
        files,
        'baseapp',
        'req-1'
      );
      // 畸形回执绝不按未提供处理而接受 applied
      expect(receipts.some(r => r.status === 'applied' || r.status === 'accepted')).toBe(false);
      expect(receipts[0]).toMatchObject({ status: 'sent', file: files[0] });
      expect(JSON.stringify(receipts[0])).toContain('request_id');
    }
  });

  it('send 自动附加 request_id 进 JSON 请求体,且逐发送唯一', async () => {
    const captured: Array<{ body: string }> = [];
    const transport = new HttpReloadTransport(
      entry({ body: '{"files":${files}}' }),
      {
        run: async request => {
          captured.push(request);
          return { status: 200, body: 'ok' };
        }
      }
    );
    await transport.send(target, files, () => undefined);
    await transport.send(target, files, () => undefined);
    const first = JSON.parse(captured[0].body) as { request_id: string };
    const second = JSON.parse(captured[1].body) as { request_id: string };
    expect(typeof first.request_id).toBe('string');
    expect(first.request_id.length).toBeGreaterThan(0);
    // 逐发送唯一:两次发送的关联标识不同(乱序回执可区分归属)
    expect(second.request_id).not.toBe(first.request_id);
  });

  it('请求体已有显式 request_id 字段 → 不覆盖', async () => {
    const captured: Array<{ body: string }> = [];
    const transport = new HttpReloadTransport(
      entry({ body: '{"request_id":"template-req","files":${files}}' }),
      {
        run: async request => {
          captured.push(request);
          return { status: 200, body: 'ok' };
        }
      }
    );
    await transport.send(target, files, () => undefined);
    const parsed = JSON.parse(captured[0].body) as Record<string, unknown>;
    expect(parsed.request_id).toBe('template-req');
  });

  it('preview 不附加 request_id(零发送不伪造关联)', () => {
    const transport = new HttpReloadTransport(entry({ body: '{"files":${files}}' }), {
      run: async () => ({ status: 200, body: 'ok' })
    });
    const preview = transport.preview(target, files);
    const parsed = JSON.parse(preview.body) as Record<string, unknown>;
    expect('request_id' in parsed).toBe(false);
    // buildReloadHttpRequest 不给 requestId 同形(同一构造单一来源)
    const built = buildReloadHttpRequest(entry({ body: '{"files":${files}}' }), target, files);
    expect('request_id' in JSON.parse(built.body)).toBe(false);
  });

  it('本次发送的每条回执(sent/failed 含)都盖同一关联标识', async () => {
    // 回包非 JSON → 全 sent;每条 sent 也带本次关联标识(本地合成回执补盖)
    const transport = new HttpReloadTransport(entry(), {
      run: runStub({ status: 200, body: 'not a json' })
    });
    const summary = await transport.send(target, files, () => undefined);
    const ids = new Set<string>();
    for (const receipt of summary.receipts) {
      expect(receipt.status).toBe('sent');
      ids.add(receipt.requestId ?? '(missing)');
    }
    expect(ids.size).toBe(1);
    expect([...ids][0]).not.toBe('(missing)');
  });

  it('端到端:回包 applied 带不匹配 request_id → 通道不产生 applied 回执', async () => {
    const transport = new HttpReloadTransport(entry(), {
      run: async () => ({
        status: 200,
        body: JSON.stringify({
          status: 'applied',
          file: files[0],
          digest: 'd'.repeat(64),
          request_id: 'req-from-another-send'
        })
      })
    });
    const pushed: ReloadReceipt[] = [];
    await transport.send(target, files, r => pushed.push(r));
    expect(pushed.some(r => r.status === 'applied')).toBe(false);
    expect(pushed[0]).toMatchObject({ status: 'sent', file: files[0] });
  });

  it('端到端:回包 applied 带本次 request_id → applied 回执带 requestId(精确归账)', async () => {
    let seenBody = '';
    const transport = new HttpReloadTransport(entry(), {
      run: async request => {
        seenBody = request.body;
        const requestId = (JSON.parse(request.body) as { request_id: string }).request_id;
        return {
          status: 200,
          body: JSON.stringify({
            status: 'applied',
            file: files[0],
            digest: 'd'.repeat(64),
            targetId: 'baseapp',
            request_id: requestId
          })
        };
      }
    });
    const pushed: ReloadReceipt[] = [];
    await transport.send(target, files, r => pushed.push(r));
    const sent = JSON.parse(seenBody) as { request_id: string };
    expect(pushed[0].status).toBe('applied');
    expect(pushed[0].requestId).toBe(sent.request_id);
  });
});

describe('HttpReloadTransport.probe (IDE-HOT-101 验收 5)', () => {
  it('无副作用(KODE-AUD-009):探测与真实 fire 分离——GET 无体,不携带重载载荷', async () => {
    const captured: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
    const transport = new HttpReloadTransport(entry(), {
      run: request => {
        captured.push(request);
        return Promise.resolve({ status: 200, body: '' });
      }
    });
    await transport.probe();
    expect(captured).toHaveLength(1);
    // 与 fire(send)的 POST+body 载荷分离:安全方法 GET、空体、
    // headers/url 不做文件占位替换——端点不会因探测而实际重载。
    expect(captured[0].method).toBe('GET');
    expect(captured[0].body).toBe('');
    expect(captured[0].url).not.toContain('/ws/scripts');
    expect(captured[0].headers['x-files']).toBe('${fileList}');
  });
  it('2xx → ok', async () => {
    const transport = new HttpReloadTransport(entry(), { run: runStub({ status: 200, body: '' }) });
    expect(await transport.probe()).toEqual({ ok: true, detail: expect.stringContaining('可达') });
  });
  it('非 2xx → not ok', async () => {
    const transport = new HttpReloadTransport(entry(), { run: runStub({ status: 503, body: '' }) });
    expect((await transport.probe()).ok).toBe(false);
  });
  it('抛错 → not ok with 原因(RUST-419:ECONNREFUSED 归端点不可达族)', async () => {
    const transport = new HttpReloadTransport(entry(), {
      run: async () => {
        throw new Error('ECONNREFUSED');
      }
    });
    const result = await transport.probe();
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('端点不可达');
    expect(result.detail).toContain('ECONNREFUSED');
  });
});

describe('KbengineOfficialTransport (IDE-HOT-101 验收 1/2)', () => {
  const fakeConn = (overrides: Partial<ReloadTelnetConnection> = {}): ReloadTelnetConnection & {
    sent: string[];
    emitData: (text: string) => void;
  } => {
    let dataListener: ((text: string) => void) | undefined;
    const sent: string[] = [];
    return {
      sent,
      emitData: text => dataListener?.(text),
      connect: () => undefined,
      disconnect: () => undefined,
      isReady: () => true,
      sendCommand: command => {
        sent.push(command);
        return true;
      },
      onData: listener => {
        dataListener = listener;
      },
      onClose: () => undefined,
      ...overrides
    };
  };

  const readyDeps = (conn: ReloadTelnetConnection) => ({
    connect: () => conn,
    waitForReady: async () => true,
    awaitEchoMs: 0
  });

  it('ready → 发 KBEngine.reloadScript(True),回执全 sent 绝不 applied', async () => {
    const conn = fakeConn();
    const transport = new KbengineOfficialTransport({ host: 'h', port: 100 }, readyDeps(conn));
    const summary = await transport.send(target, files, () => undefined);
    expect(conn.sent[0]).toBe(':python');
    expect(conn.sent[1]).toContain('KBEngine.reloadScript(True)');
    expect(summary.receipts).toHaveLength(2);
    expect(summary.receipts.every(r => r.status === 'sent')).toBe(true);
    expect(summary.receipts.every(r => r.status !== 'applied')).toBe(true);
    expect(summary.kind).toBe('kbengine-official');
  });

  it('fullReload=false → KBEngine.reloadScript(False)', async () => {
    const conn = fakeConn();
    const transport = new KbengineOfficialTransport(
      { host: 'h', port: 100, fullReload: false },
      readyDeps(conn)
    );
    await transport.send(target, files, () => undefined);
    expect(conn.sent[0]).toBe(':python');
    expect(conn.sent[1]).toContain('KBEngine.reloadScript(False)');
  });

  it('自定义 command 优先', async () => {
    const conn = fakeConn();
    const transport = new KbengineOfficialTransport(
      { host: 'h', port: 100, command: 'reloadScript()' },
      readyDeps(conn)
    );
    await transport.send(target, files, () => undefined);
    expect(conn.sent).toEqual(['reloadScript()']);
  });

  it('官方通道先监听再发送，分片执行回执带指纹才可进入应用核验', async () => {
    let listener: (text: string) => void = () => undefined;
    const digest = 'd'.repeat(64);
    const conn = fakeConn({
      onData: callback => { listener = callback; },
      sendCommand: command => {
        if (command === ':python') { return true; }
        const marker = /KODE_RELOAD_[a-f0-9]+:/.exec(command)![0];
        listener('console echo\r\n');
        const body = JSON.stringify([{ status: 'applied', file: files[0], targetId: target.targetId, digest, revision: 2 }]);
        listener(marker + body.slice(0, 20));
        listener(body.slice(20));
        listener('\r\n');
        return true;
      }
    });
    const transport = new KbengineOfficialTransport({ host: 'h', port: 40000 }, {
      connect: () => conn, waitForReady: async () => true, awaitEchoMs: 100
    });
    const result = await transport.send(target, [files[0]], () => undefined, new Map([[files[0], digest]]));
    expect(result.receipts).toEqual([{ status: 'applied', file: files[0], targetId: target.targetId, digest, revision: 2 }]);
  });

  it('官方控制台 Python 异常不得伪装成已发送成功', async () => {
    const conn = fakeConn();
    const transport = new KbengineOfficialTransport({ host: 'h', port: 40000 }, {
      connect: () => conn, waitForReady: async () => true, awaitEchoMs: 10
    });
    const pending = transport.send(target, files, () => undefined);
    queueMicrotask(() => conn.emitData('Traceback (most recent call last):\r\nNameError: KBEngine\r\n'));
    expect((await pending).receipts.every(r => r.status === 'failed')).toBe(true);
  });

  it('未 ready → 全 failed', async () => {
    const conn = fakeConn();
    const transport = new KbengineOfficialTransport(
      { host: 'h', port: 100 },
      { connect: () => conn, waitForReady: async () => false }
    );
    const summary = await transport.send(target, files, () => undefined);
    expect(summary.receipts.every(r => r.status === 'failed')).toBe(true);
    expect(conn.sent).toEqual([]);
  });

  it('sendCommand 拒 → 全 failed', async () => {
    const conn = fakeConn({ sendCommand: () => false });
    const transport = new KbengineOfficialTransport({ host: 'h', port: 100 }, readyDeps(conn));
    const summary = await transport.send(target, files, () => undefined);
    expect(summary.receipts.every(r => r.status === 'failed')).toBe(true);
  });

  it('回显捕获进 detail(awaitEchoMs>0)', async () => {
    const conn = fakeConn();
    const transport = new KbengineOfficialTransport(
      { host: 'h', port: 100 },
      {
        connect: () => conn,
        waitForReady: async () => true,
        awaitEchoMs: 200
      }
    );
    const pushed: ReloadReceipt[] = [];
    const sendPromise = transport.send(target, files, r => pushed.push(r));
    // 模拟控制台回显到达
    queueMicrotask(() => conn.emitData('reload done'));
    const summary = await sendPromise;
    expect(summary.receipts[0].status).toBe('sent');
    if (summary.receipts[0].status === 'sent') {
      expect(summary.receipts[0].detail).toContain('回显');
    }
    expect(pushed).toHaveLength(2);
  });

  it('probe ready → ok / 未 ready → not ok', async () => {
    const okConn = fakeConn();
    const okTransport = new KbengineOfficialTransport(
      { host: 'h', port: 100 },
      { connect: () => okConn, waitForReady: async () => true }
    );
    expect((await okTransport.probe()).ok).toBe(true);

    const badConn = fakeConn();
    const badTransport = new KbengineOfficialTransport(
      { host: 'h', port: 100 },
      { connect: () => badConn, waitForReady: async () => false }
    );
    expect((await badTransport.probe()).ok).toBe(false);
  });
});

describe('resolveReloadTransport (IDE-HOT-101 验收 3/4)', () => {
  it('未配 → null(回落既有 actionName 通道)', () => {
    expect(resolveReloadTransport(undefined)).toBeNull();
  });

  it('http + 条目 → HTTP 通道', () => {
    const transport = resolveReloadTransport(
      { channel: 'http', http: entry() },
      { http: { run: runStub({ status: 200, body: '{}' }) } }
    );
    expect(transport).not.toBeNull();
    expect(transport?.kind).toBe('http');
  });

  it('official + 参数 → 官方通道', () => {
    const transport = resolveReloadTransport(
      { channel: 'kbengine-official', official: { host: 'h', port: 1 } },
      { official: { connect: () => fakeConn(), waitForReady: async () => true } }
    );
    expect(transport).not.toBeNull();
    expect(transport?.kind).toBe('kbengine-official');
  });

  it('channel 配了但字段缺失/未知 → null(保守回落)', () => {
    expect(resolveReloadTransport({ channel: 'http' })).toBeNull();
    expect(resolveReloadTransport({ channel: 'kbengine-official' })).toBeNull();
    expect(resolveReloadTransport({ channel: 'unknown' as never })).toBeNull();
  });
});

describe('normalizeReloadChannelConfig (IDE-HOT-102 profile 读回校验)', () => {
  it('非对象/空 → undefined(如实按未配)', () => {
    expect(normalizeReloadChannelConfig(undefined)).toBeUndefined();
    expect(normalizeReloadChannelConfig(null)).toBeUndefined();
    expect(normalizeReloadChannelConfig('http')).toBeUndefined();
    expect(normalizeReloadChannelConfig([])).toBeUndefined();
  });

  it('channel 未知 → undefined(不猜)', () => {
    expect(normalizeReloadChannelConfig({ channel: 'carrier-pigeon' })).toBeUndefined();
    expect(normalizeReloadChannelConfig({})).toBeUndefined();
  });

  it('http + url → 归一条目,未知字段忽略,缺省填类型默认', () => {
    const normalized = normalizeReloadChannelConfig({
      channel: 'http',
      http: { url: 'http://h:1/r', method: 'put', headers: { a: 'b', skip: 42 }, junk: 'ignored' }
    });
    // normalize 只校验/填默认,不改写既有字段(面板写入时已大写,读回原样)
    expect(normalized).toEqual({
      channel: 'http',
      http: {
        name: 'hot-reload',
        url: 'http://h:1/r',
        method: 'put',
        headers: { a: 'b' },
        body: '',
        enabled: true,
        keybinding: ''
      }
    });
  });

  it('http url 缺失/空/非对象段 → undefined', () => {
    expect(normalizeReloadChannelConfig({ channel: 'http', http: {} })).toBeUndefined();
    expect(normalizeReloadChannelConfig({ channel: 'http', http: { url: '' } })).toBeUndefined();
    expect(normalizeReloadChannelConfig({ channel: 'http' })).toBeUndefined();
  });

  it('official + host/port → 归一条目,password/fullReload/command 可选', () => {
    const normalized = normalizeReloadChannelConfig({
      channel: 'kbengine-official',
      official: { host: '127.0.0.1', port: 2560, password: 'pw', fullReload: false, junk: 'ignored' }
    });
    expect(normalized).toEqual({
      channel: 'kbengine-official',
      official: { host: '127.0.0.1', port: 2560, password: 'pw', fullReload: false, command: undefined }
    });
  });

  it('official host 空/port 越界或非整数 → undefined', () => {
    expect(normalizeReloadChannelConfig({ channel: 'kbengine-official', official: { host: '', port: 1 } })).toBeUndefined();
    expect(normalizeReloadChannelConfig({ channel: 'kbengine-official', official: { host: 'h', port: 0 } })).toBeUndefined();
    expect(normalizeReloadChannelConfig({ channel: 'kbengine-official', official: { host: 'h', port: 65536 } })).toBeUndefined();
    expect(normalizeReloadChannelConfig({ channel: 'kbengine-official', official: { host: 'h', port: 1.5 } })).toBeUndefined();
    expect(normalizeReloadChannelConfig({ channel: 'kbengine-official' })).toBeUndefined();
  });
});

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

describe('hotReloadTransport 缺口臂(畸形回执/非 JSON 装饰/真实连接器/就绪轮询/回显二次收尾)', () => {
  it('parseReloadHttpReceipts:数组内非对象条目如实跳过', () => {
    const receipts = parseReloadHttpReceipts(
      JSON.stringify(['str', 42, null, { status: 'accepted', file: files[0], digest: 'a'.repeat(64) }]),
      files
    );
    expect(receipts).toEqual([
      { status: 'accepted', file: files[0], digest: 'a'.repeat(64) },
      { status: 'sent', file: files[1], detail: expect.stringContaining('无匹配') }
    ]);
  });

  it('send 带 senderDigests 且请求体非 JSON:digest 装饰器按原样保留,不虚构结构', async () => {
    const captured: Array<{ body: string }> = [];
    const transport = new HttpReloadTransport(entry({ body: 'plain text body' }), {
      run: request => {
        captured.push(request);
        return Promise.resolve({ status: 200, body: '' });
      }
    });
    const digests = new Map<string, string>([[files[0], 'd'.repeat(64)]]);
    const summary = await transport.send(target, files, () => undefined, digests);
    // 非 JSON 请求体无处附加 sender_digests:原样发出,如实不装饰
    expect(captured[0].body).toBe('plain text body');
    expect(summary.receipts.every(r => r.status === 'sent')).toBe(true);
  });

  it('defaultReloadTelnetConnector:事件接线与 data/close 直通真实客户端', async () => {
    // 起一个连接即写数据的真 TCP 服务,验证 onData/onClose 直通
    const conns: net.Socket[] = [];
    const server = net.createServer(socket => {
      conns.push(socket);
      // disconnect() may tear down with an RST now: swallow the ECONNRESET.
      socket.on('error', () => undefined);
      socket.write('welcome\n');
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });
    const events: string[] = [];
    const conn = defaultReloadTelnetConnector({ host: '127.0.0.1', port });
    try {
      conn.onData(text => events.push(`data:${text.trim()}`));
      conn.onClose(hadError => events.push(`close:${String(hadError)}`));
      expect(conn.isReady()).toBe(false);
      expect(conn.sendCommand('x')).toBe(false); // 非 ready 态拒绝,不崩
      conn.connect();
      await sleep(120);
      expect(events.some(e => e.startsWith('data:welcome'))).toBe(true);
      // onClose passthrough is proven with an unexpected drop (engine death);
      // an explicit disconnect already finished up once and no longer
      // re-notifies through the late close (TELNETCLIENT-FINWAIT-001 contract)
      conns.forEach(socket => socket.destroy());
      await sleep(120);
    } finally {
      conn.disconnect();
      await sleep(30);
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    expect(events.some(e => e.startsWith('close:'))).toBe(true);
  });

  it('defaultReloadWaitForReady:就绪即真;超时如实假', async () => {
    const ready = await defaultReloadWaitForReady(
      { connect: () => undefined, disconnect: () => undefined, isReady: () => true, sendCommand: () => true, onData: () => undefined, onClose: () => undefined },
      1_000
    );
    expect(ready).toBe(true);
    const never = await defaultReloadWaitForReady(
      { connect: () => undefined, disconnect: () => undefined, isReady: () => false, sendCommand: () => false, onData: () => undefined, onClose: () => undefined },
      40
    );
    expect(never).toBe(false);
  });

  it('回显先到、关闭后到:finish 二次进入按 done 短路,不重复收尾', async () => {
    let dataListener: ((text: string) => void) | undefined;
    let closeListener: ((hadError: boolean) => void) | undefined;
    const conn: ReloadTelnetConnection = {
      connect: () => undefined,
      disconnect: () => undefined,
      isReady: () => true,
      sendCommand: () => true,
      onData: listener => {
        dataListener = listener;
      },
      onClose: listener => {
        closeListener = listener;
      }
    };
    const transport = new KbengineOfficialTransport(
      { host: 'h', port: 1 },
      { connect: () => conn, waitForReady: async () => true, awaitEchoMs: 30 }
    );
    const sendPromise = transport.send(target, files, () => undefined);
    queueMicrotask(() => {
      dataListener?.('echo-first');
      setTimeout(() => closeListener?.(false), 5);
    });
    const summary = await sendPromise;
    expect(summary.receipts.every(r => r.status === 'sent')).toBe(true);
    await sleep(20); // 关闭事件落在回显之后 → captureEcho 的 finish 二次进入走 done 短路
  });
});

describe('createDefaultHotReloadChannel(默认部署通道,用户令 2026-11-10)', () => {
  it('无 profile/无 hotReload 段时的默认通道:channel=http,url=内置模板,enabled=true', () => {
    const config = createDefaultHotReloadChannel();
    expect(config.channel).toBe('http');
    expect(config.http).toBeDefined();
    expect(config.http?.url).toBe('http://127.0.0.1:8090/hotfix');
    expect(config.http?.method).toBe('POST');
    expect(config.http?.body).toBe('{"files":${files}}');
    expect(config.http?.enabled).toBe(true);
    // 必须能经 resolveReloadTransport 解出真实通道(否则生产解出口拿不到)
    const transport = resolveReloadTransport(config);
    expect(transport).not.toBeNull();
    expect(transport?.kind).toBe('http');
  });

  it('默认请求携带文件、目标和冻结指纹，逐文件引擎回执可被识别', async () => {
    const requests: unknown[] = [];
    const digest = 'a'.repeat(64);
    const transport = resolveReloadTransport(createDefaultHotReloadChannel(), {
      http: { run: async request => {
        requests.push(request);
        return { status: 200, body: JSON.stringify([{ status: 'applied', file: files[0], targetId: 'default', digest, revision: 1 }]) };
      } }
    })!;
    const result = await transport.send({ rootId: '/ws', targetId: 'default' }, [files[0]], () => undefined, new Map([[files[0], digest]]));
    const request = requests[0] as { url: string; body: string; headers: Record<string, string> };
    expect(request.url).toBe('http://127.0.0.1:8090/hotfix');
    const parsedBody = JSON.parse(request.body) as Record<string, unknown>;
    expect(parsedBody.files).toEqual([files[0]]);
    expect(parsedBody.targetId).toBe('default');
    expect(parsedBody.sender_digests).toEqual({ [files[0]]: digest });
    // F5:默认部署通道的发送也带逐发送关联标识(请求侧自动附加)
    expect(typeof parsedBody.request_id).toBe('string');
    expect(result.receipts[0].status).toBe('applied');
  });
});
