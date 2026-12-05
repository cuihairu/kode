/**
 * MEMTRACE-001 memory tracing MVP: command templates (python3 ast + real
 * tracemalloc runtime when an interpreter is present), reply parsers, the
 * one-tracing-at-a-time runner, and the vscode-free panel bridge.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MEMTRACE_DUMP_SENTINEL,
  MEMTRACE_STATE_SENTINEL,
  MEMTRACE_TOP_N,
  MemTraceRunner,
  buildMemTraceCancelCommand,
  buildMemTraceDumpBody,
  buildMemTraceDumpCommand,
  buildMemTraceStartCommand,
  buildMemTraceStatusCommand,
  parseMemTraceDump,
  parseMemTraceState,
  type MemTraceEvent
} from '../src/backend/memTraceInject';
import { MemTracePanelBridge } from '../src/memTracePanelBridge';

const tempFiles: string[] = [];

afterEach(() => {
  while (tempFiles.length > 0) {
    fs.rmSync(tempFiles.pop() as string, { force: true });
  }
});

function hasPython3(): boolean {
  try {
    execFileSync('python3', ['-c', 'pass'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Write a JSON payload for a python3 harness (argv quoting is too fragile) */
function writeHarnessPayload(payload: unknown): string {
  const file = path.join(os.tmpdir(), `memtrace-harness-${Date.now()}-${Math.random()}.json`);
  fs.writeFileSync(file, JSON.stringify(payload));
  tempFiles.push(file);
  return file;
}

describe('注入命令模板(形面)', () => {
  it('start/status 是单行(无裸换行),含基线全局与 is_tracing 探针', () => {
    const start = buildMemTraceStartCommand();
    const status = buildMemTraceStatusCommand();
    expect(start).not.toMatch(/\n/);
    expect(status).not.toMatch(/\n/);
    expect(start).toContain('tracemalloc.start(1)');
    expect(start).toContain('__kode_mt_base = tracemalloc.take_snapshot()');
    expect(status).toContain('is_tracing()');
    expect(status).toContain(MEMTRACE_STATE_SENTINEL);
  });

  it('dump/cancel 是单行 exec 包装:含对比/自毁/JSON 哨兵', () => {
    const dump = buildMemTraceDumpCommand();
    const cancel = buildMemTraceCancelCommand();
    expect(dump).not.toMatch(/\n/);
    expect(cancel).not.toMatch(/\n/);
    expect(dump).toMatch(/^exec\("/);
    expect(dump).toContain("compare_to(__kode_mt_base, 'lineno')[:50]");
    expect(dump).toContain('tracemalloc.stop()');
    expect(dump).toContain('del __kode_mt_base');
    expect(dump).toContain(MEMTRACE_DUMP_SENTINEL);
    expect(cancel).toContain('tracemalloc.stop()');
    expect(cancel).toContain(MEMTRACE_STATE_SENTINEL);
  });

  it('exec 内嵌源码 = dump body 逐字(仅换行转义)', () => {
    const dump = buildMemTraceDumpCommand();
    const body = buildMemTraceDumpBody();
    const unescaped = dump.slice('exec("'.length, -'")'.length).replace(/\\n/g, '\n');
    expect(unescaped).toBe(body);
  });
});

describe('注入命令模板(python3 真解释器面)', () => {
  const guard = hasPython3();

  it('全部命令与 exec 内嵌源 ast.parse 通过', { skip: !guard ? 'no python3' : undefined }, () => {
    const payload = writeHarnessPayload({
      commands: {
        start: buildMemTraceStartCommand(),
        dump: buildMemTraceDumpCommand(),
        cancel: buildMemTraceCancelCommand(),
        status: buildMemTraceStatusCommand()
      }
    });
    // ast.parse each command; for exec("...") calls, parse the inner source too
    const harness = [
      'import ast, json, sys',
      'data = json.load(open(sys.argv[1]))',
      'for name, src in data["commands"].items():',
      '    tree = ast.parse(src)',
      '    for node in ast.walk(tree):',
      "        if isinstance(node, ast.Call) and getattr(node.func, 'id', '') == 'exec':",
      '        # the single string argument is the probe body — it must parse too',
      "            inner = node.args[0]",
      "            assert isinstance(inner, ast.Constant), name",
      '            ast.parse(inner.value)',
      'print("OK")'
    ].join('\n');
    const out = execFileSync('python3', ['-c', harness, payload], { encoding: 'utf8' });
    expect(out.trim()).toBe('OK');
  });

  it('dump body 在真 tracemalloc 上跑通:JSON 行/行数≤50/探针自毁', { skip: !guard ? 'no python3' : undefined }, () => {
    const payload = writeHarnessPayload({ dump_body: buildMemTraceDumpBody() });
    const harness = [
      'import contextlib, io, json, sys, tracemalloc',
      'body = json.load(open(sys.argv[1]))["dump_body"]',
      'tracemalloc.start(1)',
      "globals()['__kode_mt_base'] = tracemalloc.take_snapshot()",
      'ballast = [bytearray(4096) for _ in range(20)]',
      'assert len(ballast) == 20',
      'out = io.StringIO()',
      'with contextlib.redirect_stdout(out):',
      '    exec(body)',
      'text = out.getvalue()',
      "lines = [l for l in text.splitlines() if l.startswith('KODE_MT_JSON:')]",
      'assert len(lines) == 1, lines',
      "payload = json.loads(lines[0][len('KODE_MT_JSON:'):])",
      "assert isinstance(payload['top'], list) and payload['top'], 'rows expected'",
      "assert len(payload['top']) <= 50",
      "assert all(set(r) == {'where', 'size', 'count'} for r in payload['top'])",
      "assert tracemalloc.is_tracing() is False, 'probe must self-destruct'",
      "assert '__kode_mt_base' not in globals(), 'baseline global must be gone'",
      "print(json.dumps({'rows': len(payload['top'])}))"
    ].join('\n');
    const out = execFileSync('python3', ['-c', harness, payload], { encoding: 'utf8' });
    const result = JSON.parse(out.trim()) as { rows: number };
    expect(result.rows).toBeGreaterThan(0);
    expect(result.rows).toBeLessThanOrEqual(50);
  });
});

describe('parseMemTraceDump/State(回执解析)', () => {
  it('哨兵混在噪声流里也能定位并解析', () => {
    const rows = [
      { where: '/assets/scripts/entity.py:42', size: 4096, count: 1 },
      { where: 'KBEngine.py:107', size: -128, count: -2 }
    ];
    const text = `[cellapp@python ~] >>> ${MEMTRACE_DUMP_SENTINEL}${JSON.stringify({ top: rows })}\n>>> `;
    const report = parseMemTraceDump(text);
    expect(report).not.toBeNull();
    expect(report?.rows).toEqual(rows);
    expect(report?.sampledAt).toBeGreaterThan(0);
  });

  it('超过上限的行被截到 top 50(按 |size| 降序)', () => {
    const rows = Array.from({ length: MEMTRACE_TOP_N + 10 }, (_, i) => ({
      where: `f${i}.py:1`,
      size: i * 10,
      count: 1
    }));
    const report = parseMemTraceDump(`${MEMTRACE_DUMP_SENTINEL}${JSON.stringify({ top: rows })}`);
    expect(report?.rows.length).toBe(MEMTRACE_TOP_N);
    // largest |size| first
    expect(report?.rows[0]?.where).toBe(`f${MEMTRACE_TOP_N + 9}.py:1`);
  });

  it('坏行跳过,好行保留(防御性形状校验)', () => {
    const rows = [
      { where: 'a.py:1', size: 10, count: 1 },
      { where: 'bad.py', size: 10 },
      { size: 5, count: 1 },
      { where: 'b.py:2', size: 'oops', count: 1 }
    ];
    const report = parseMemTraceDump(`${MEMTRACE_DUMP_SENTINEL}${JSON.stringify({ top: rows })}`);
    expect(report?.rows).toEqual([{ where: 'a.py:1', size: 10, count: 1 }]);
  });

  it('无哨兵/空载荷/坏 JSON/top 非数组 → null', () => {
    expect(parseMemTraceDump('no marker here')).toBeNull();
    expect(parseMemTraceDump(MEMTRACE_DUMP_SENTINEL)).toBeNull();
    expect(parseMemTraceDump(`${MEMTRACE_DUMP_SENTINEL}{broken`)).toBeNull();
    expect(parseMemTraceDump(`${MEMTRACE_DUMP_SENTINEL}{"top": "nope"}`)).toBeNull();
  });

  it('state 哨兵取值;缺失为 null', () => {
    expect(parseMemTraceState(`noise ${MEMTRACE_STATE_SENTINEL}True\r\n>>> `)).toBe('True');
    expect(parseMemTraceState(`noise ${MEMTRACE_STATE_SENTINEL}started\n`)).toBe('started');
    expect(parseMemTraceState('nothing here')).toBeNull();
    expect(parseMemTraceState(MEMTRACE_STATE_SENTINEL)).toBeNull();
  });

  it('回显命令含哨兵字面量时跳过回显、吃真回执(2026-12-05 真机形态)', () => {
    // Real telnet echoes the whole typed command and the command text itself
    // carries the sentinel literal — the first hit is echo tail, not the
    // payload; the parser must scan for the first line that validates
    const echo = `[baseapp@python ~] >>> exec("import tracemalloc, json\\nsnap = tracemalloc.take_snapshot()\\n...\\nprint('${MEMTRACE_DUMP_SENTINEL}' + json.dumps({'top': rows}))")`;
    const rows = [{ where: 'KBEngine.py:107', size: 4096, count: 3 }];
    const contaminated = `${echo}\n${MEMTRACE_DUMP_SENTINEL}${JSON.stringify({ top: rows })}\n>>> `;
    const report = parseMemTraceDump(contaminated);
    expect(report?.rows).toEqual(rows);

    const stateEcho = `[baseapp@python ~] >>> print('${MEMTRACE_STATE_SENTINEL}' + str(__import__('tracemalloc').is_tracing()))`;
    expect(parseMemTraceState(`${stateEcho}\n${MEMTRACE_STATE_SENTINEL}False\n>>> `)).toBe('False');
    expect(parseMemTraceState(`${stateEcho}\n${MEMTRACE_STATE_SENTINEL}True\n>>> `)).toBe('True');
    // echo only, no genuine receipt -> null
    expect(parseMemTraceState(`${stateEcho}\n>>> `)).toBeNull();
    expect(parseMemTraceDump(`${echo}\n>>> `)).toBeNull();
  });
});

/** Stub session runner with a scripted reply per step */
function makeStubRunner(intervalSeconds = 3600) {
  const events: MemTraceEvent[] = [];
  const sessionCalls: Array<{ target: unknown; steps: unknown[] }> = [];
  const rows = [{ where: '/assets/scripts/entity.py:42', size: 4096, count: 1 }];
  const runner = new MemTraceRunner({
    intervalSeconds: () => intervalSeconds,
    onEvent: event => events.push(event),
    runSession: async (_target, steps) => {
      sessionCalls.push({ target: _target, steps });
      const command = steps[0]?.command ?? '';
      if (command.includes('KODE_MT_JSON')) {
        return { status: 'ran', detail: 'ran', output: `${MEMTRACE_DUMP_SENTINEL}${JSON.stringify({ top: rows })}` };
      }
      return { status: 'ran', detail: 'ran', output: 'receipt' };
    }
  });
  return { runner, events, sessionCalls, rows };
}

const ENDPOINT = { host: '127.0.0.1', port: 31001, password: '' };

describe('MemTraceRunner(单会话状态机)', () => {
  it('start 成功:starting→tracing,命令带 start 模板;到点自动 dump 并回报告+idle', async () => {
    const { runner, events, sessionCalls } = makeStubRunner(0.05);
    const ok = await runner.start('cellapp:31001', ENDPOINT);
    expect(ok).toBe(true);
    expect(runner.getPhase()).toBe('tracing');
    expect(runner.getTargetKey()).toBe('cellapp:31001');
    expect(sessionCalls[0]?.steps[0]).toEqual({ command: buildMemTraceStartCommand(), label: '启动探针' });
    const phases = events.map(event => event.phase);
    expect(phases).toContain('starting');
    expect(phases).toContain('tracing');
    // auto-dump after 50ms
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(runner.getPhase()).toBe('idle');
    expect(sessionCalls.length).toBe(2);
    expect(String(sessionCalls[1]?.steps[0]?.command)).toContain('exec(');
    const done = events.find(event => event.report !== undefined);
    expect(done?.report?.rows).toEqual([{ where: '/assets/scripts/entity.py:42', size: 4096, count: 1 }]);
  });

  it('tracing 中再 start 第二个目标:拒绝并带在追目标', async () => {
    const { runner, events } = makeStubRunner(3600);
    await runner.start('cellapp:31001', ENDPOINT);
    const ok = await runner.start('baseapp:31002', { host: '127.0.0.1', port: 31002 });
    expect(ok).toBe(false);
    const refusal = events[events.length - 1];
    expect(refusal.detail).toContain('已有追踪在进行');
    expect(refusal.detail).toContain('cellapp:31001');
    expect(runner.getTargetKey()).toBe('cellapp:31001');
    runner.dispose();
  });

  it('start 会话失败:回 idle 带失败详情', async () => {
    const events: MemTraceEvent[] = [];
    const runner = new MemTraceRunner({
      intervalSeconds: () => 30,
      onEvent: event => events.push(event),
      runSession: async () => ({ status: 'failed', detail: '等待telnet 提示符超时', output: '' })
    });
    const ok = await runner.start('cellapp:31001', ENDPOINT);
    expect(ok).toBe(false);
    expect(runner.getPhase()).toBe('idle');
    expect(events.some(event => event.detail.includes('启动失败') && event.detail.includes('超时'))).toBe(true);
  });

  it('手动 dump:立即采集并清掉未到的自动 dump', async () => {
    const { runner, sessionCalls } = makeStubRunner(3600);
    await runner.start('cellapp:31001', ENDPOINT);
    const report = await runner.dump(ENDPOINT);
    expect(report?.rows.length).toBe(1);
    expect(runner.getPhase()).toBe('idle');
    expect(sessionCalls.length).toBe(2);
    // armed auto-dump must not fire later (interval 3600s anyway; the real
    // guarantee is dump() clearing the timer)
    runner.dispose();
  });

  it('dump 无哨兵回执:判失败回 idle 返回 null', async () => {
    const events: MemTraceEvent[] = [];
    const runner = new MemTraceRunner({
      intervalSeconds: () => 3600,
      onEvent: event => events.push(event),
      runSession: async () => ({ status: 'ran', detail: 'ran', output: 'Traceback: no base' })
    });
    await runner.start('cellapp:31001', ENDPOINT);
    const report = await runner.dump(ENDPOINT);
    expect(report).toBeNull();
    expect(runner.getPhase()).toBe('idle');
    expect(events.some(event => event.detail.includes('采集失败'))).toBe(true);
  });

  it('cancel:发自毁命令回 idle;idle 下 cancel 拒绝', async () => {
    const { runner, sessionCalls } = makeStubRunner(3600);
    expect(await runner.cancel(ENDPOINT)).toBe(false);
    await runner.start('cellapp:31001', ENDPOINT);
    expect(await runner.cancel(ENDPOINT)).toBe(true);
    expect(runner.getPhase()).toBe('idle');
    expect(String(sessionCalls[1]?.steps[0]?.command)).toContain('tracemalloc.stop()');
  });

  it('probeState:state 哨兵值如实返回;会话失败回 null', async () => {
    const { runner } = makeStubRunner(3600);
    // stub replies 'receipt' — no state sentinel → null
    expect(await runner.probeState(ENDPOINT)).toBeNull();
    const events: MemTraceEvent[] = [];
    const tracer = new MemTraceRunner({
      intervalSeconds: () => 3600,
      onEvent: event => events.push(event),
      runSession: async () => ({
        status: 'ran',
        detail: 'ran',
        output: `${MEMTRACE_STATE_SENTINEL}False`
      })
    });
    expect(await tracer.probeState(ENDPOINT)).toBe('False');
  });

  it('dispose:清掉未到的自动 dump,不再发采集', async () => {
    const { runner, sessionCalls } = makeStubRunner(0.05);
    await runner.start('cellapp:31001', ENDPOINT);
    runner.dispose();
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(sessionCalls.length).toBe(1);
    expect(runner.getPhase()).toBe('tracing');
  });
});

describe('MemTracePanelBridge(可用性投影与接线)', () => {
  const makeBridge = (overrides?: {
    targets?: Array<{ key: string; label: string; host: string; port: number; password: string }>;
    states?: Record<string, string>;
  }) => {
    const posted: Array<Record<string, unknown>> = [];
    const targets =
      overrides?.targets ?? [
        { key: 'cellapp:31001', label: 'cellapp', host: '127.0.0.1', port: 31001, password: '' },
        { key: 'baseapp:31002', label: 'baseapp', host: '127.0.0.1', port: 31002, password: 'p' }
      ];
    const states = overrides?.states ?? { 'cellapp:31001': 'open', 'baseapp:31002': 'auth-required' };
    const stub = makeStubRunner(3600);
    const bridge = new MemTracePanelBridge({
      getTargets: () => targets,
      getState: key => states[key] ?? 'closed',
      intervalSeconds: () => 30,
      post: message => posted.push(message as Record<string, unknown>),
      runSession: async (target, steps) => {
        stub.sessionCalls.push({ target, steps });
        return { status: 'ran', detail: 'ran', output: `${MEMTRACE_DUMP_SENTINEL}${JSON.stringify({ top: stub.rows })}` };
      }
    });
    return { bridge, posted, stub, targets, states };
  };

  it('availabilityOf 矩阵:open/connected 可注入,其余各带原因', () => {
    expect(MemTracePanelBridge.availabilityOf('open').available).toBe(true);
    expect(MemTracePanelBridge.availabilityOf('connected').available).toBe(true);
    expect(MemTracePanelBridge.availabilityOf('auth-required')).toEqual({
      available: false,
      reason: expect.stringContaining('未配密码')
    });
    expect(MemTracePanelBridge.availabilityOf('auth-rejected').available).toBe(false);
    expect(MemTracePanelBridge.availabilityOf('closed').available).toBe(false);
    expect(MemTracePanelBridge.availabilityOf('unconfigured').available).toBe(false);
  });

  it('postTargets:投影行带 state/可用性/原因', () => {
    const { bridge, posted } = makeBridge();
    bridge.postTargets();
    const message = posted.find(entry => entry.command === 'traceTargets');
    expect(message).toBeDefined();
    const view = message?.targets as Array<{ key: string; available: boolean; reason: string; hostPort: string }>;
    expect(view.find(row => row.key === 'cellapp:31001')?.available).toBe(true);
    const base = view.find(row => row.key === 'baseapp:31002');
    expect(base?.available).toBe(false);
    expect(base?.reason).toContain('未配密码');
    expect(base?.hostPort).toBe('127.0.0.1:31002');
  });

  it('start:未知目标与不可用目标都拒绝并带原因;可用目标走 runner', async () => {
    const { bridge, posted } = makeBridge();
    expect(await bridge.start('nope:1')).toBe(false);
    expect(String(posted.at(-1)?.detail)).toContain('未知目标');
    expect(await bridge.start('baseapp:31002')).toBe(false);
    expect(String(posted.at(-1)?.detail)).toContain('不可注入');
    const ok = await bridge.start('cellapp:31001');
    expect(ok).toBe(true);
    expect(posted.some(entry => entry.command === 'tracePhase' && entry.phase === 'tracing')).toBe(true);
    bridge.dispose();
  });

  it('cancel 走当前在追目标的端点;idle 下 capture/cancel 返回空', async () => {
    const { bridge, stub } = makeBridge();
    expect(await bridge.capture()).toBeNull();
    expect(await bridge.cancel()).toBe(false);
    await bridge.start('cellapp:31001');
    expect(await bridge.cancel()).toBe(true);
    expect(stub.sessionCalls.length).toBeGreaterThanOrEqual(2);
    bridge.dispose();
  });

  it('capture 在追目标上立即采集并回报告', async () => {
    const { bridge } = makeBridge();
    await bridge.start('cellapp:31001');
    const report = await bridge.capture();
    expect(report?.rows.length).toBe(1);
    bridge.dispose();
  });

  it('probeState 带 key/idle 兜底均可用,postPhaseNote 折进状态线', async () => {
    const posted: Array<Record<string, unknown>> = [];
    const bridge = new MemTracePanelBridge({
      getTargets: () => [{ key: 'k', label: 'cellapp', host: '127.0.0.1', port: 31001, password: '' }],
      getState: () => 'connected',
      intervalSeconds: () => 30,
      post: message => posted.push(message as Record<string, unknown>),
      runSession: async () => ({ status: 'ran', detail: 'ran', output: `${MEMTRACE_STATE_SENTINEL}False` })
    });
    // idle + no key: falls back to the first available target
    expect(await bridge.probeState()).toBe('False');
    expect(await bridge.probeState('k')).toBe('False');
    expect(await bridge.probeState('missing')).toBeNull();
    bridge.postPhaseNote(`引擎侧 tracemalloc.is_tracing() = False`);
    const note = posted.at(-1);
    expect(note?.command).toBe('tracePhase');
    expect(String(note?.detail)).toContain('is_tracing()');
    bridge.dispose();
  });
});
