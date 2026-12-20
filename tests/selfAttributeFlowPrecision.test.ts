/**
 * 流引擎 AST 真域精度断言(精确性主车道批 A):Rust 类跨度换 ruff AST 后,
 * 旧引擎(含 TS 兜底)的已知误导输出在策展样本上逐一断言**新正确值**——
 * - 嵌套类方法体:旧引擎跨类误绑(先含类者胜+下一方法起点−1,内层类行被
 *   外层类吞),真域后归内层类方法(leaf 有流、x 不跨类硬套);
 * - 类尾行/方法尾注释行:旧引擎吞进最后方法域(流残留),真域后落类基线
 *   (类级知识真实可推导;与类体内其他非代码位语义一致,见
 *   docs/review/2026-11-11-precision-campaign.md 审计);
 * - 平铺写点/窄化面回归:真域不改变方法体内查询(与 TS 引擎同值,深等网在
 *   selfAttributeFlowRustParity.test.ts)。
 * 断言只对 Rust 主路径(生产装配 inferSelfAttributeFlowFromRust);TS 引擎
 * 冻结为杀开关兜底,其旧值不再作为基准。二进制缺失整套 skip(纯 TS 门禁
 * 不破坏);首例直连断言防旧二进制静默假绿。
 */
import { existsSync, readFileSync } from 'fs';
import { DEMO_ASSETS_ROOT } from './helpers/demoAssets';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { KodeCoreClient } from '../src/backend/kodeCoreClient';
import type { KodeCoreGate } from '../src/backend/kodeCoreGate';
import { setKodeCoreShadowGate } from '../src/backend/kodeCoreShadowFaces';
import { inferSelfAttributeFlowFromRust } from '../src/backend/selfAttributeFlowRust';
import { inferSelfAttributeFlow } from '../src/backend/selfAttributeFlowTypes';

const repoRoot = join(__dirname, '..');
const binaryPath = join(repoRoot, 'target', 'debug', 'kode-server');
const binaryReady = existsSync(binaryPath);
const suite = binaryReady ? describe : describe.skip;

const CLASS_LEVEL_AND_NESTED = [
  'class Outer:',
  '    counter = None',
  '    label: str = "d"',
  '    tags: list',
  '',
  '    class Inner:',
  '        def deep(self):',
  '            self.leaf = None',
  '            self.leaf = 1',
  '',
  '    def __init__(self):',
  '        self.counter = 0',
  '',
  '    def m(self):',
  '        self.counter.to_bytes(2)'
].join('\n');

async function withRustGate(run: () => Promise<void>): Promise<void> {
  const client = new KodeCoreClient({
    binaryPath,
    initializeParams: { processId: process.pid, rootUri: 'file:///workspace/demo', capabilities: {} },
    onStderr: () => undefined
  });
  await client.start();
  setKodeCoreShadowGate({
    runInRust: async (method: string, params: unknown) => {
      const result = await client.request('$/kode/rpc', { method, params });
      return { ok: true as const, result };
    }
  } as unknown as KodeCoreGate);
  try {
    await run();
  } finally {
    setKodeCoreShadowGate(null);
    await client.dispose().catch(() => undefined);
  }
}

suite('selfAttributeFlow AST 真域精度(精确性主车道批 A)', () => {
  it('直连断言:Rust 在场且嵌套样本内层类流可见(旧二进制/旧行为显式红)', async () => {
    await withRustGate(async () => {
      const lines = CLASS_LEVEL_AND_NESTED.split('\n');
      const face = await inferSelfAttributeFlowFromRust(lines, 8, 'leaf', 'precision:probe');
      expect(face, '内层类写点应给出真实流(旧引擎跨类误绑会空)').not.toBeNull();
      expect(face?.types).toEqual(['int']);
    });
  });

  it('嵌套类方法体:流归内层类,不跨类误绑(旧引擎 leaf 全空/x 被外层流污染)', async () => {
    await withRustGate(async () => {
      const lines = CLASS_LEVEL_AND_NESTED.split('\n');
      const key = 'precision:nested';
      // Inner.deep 体内逐写点/读点:leaf 流 = None → int(旧引擎跨类误绑=全空)
      expect((await inferSelfAttributeFlowFromRust(lines, 7, 'leaf', key))?.types).toEqual(['None']);
      expect((await inferSelfAttributeFlowFromRust(lines, 8, 'leaf', key))?.types).toEqual(['int']);
      expect((await inferSelfAttributeFlowFromRust(lines, 8, 'leaf', key))?.annotation).toBe('int');
      // Inner 域内查 Outer 的属性:不跨类硬套(诚实空)
      expect((await inferSelfAttributeFlowFromRust(lines, 8, 'counter', key))?.types).toEqual([]);
      // Outer 自己的方法面不变:__init__ 写点 = int,读点走基线 = int
      expect((await inferSelfAttributeFlowFromRust(lines, 11, 'counter', key))?.types).toEqual(['int']);
      expect((await inferSelfAttributeFlowFromRust(lines, 14, 'counter', key))?.types).toEqual(['int']);
    });
  });

  it('类体内非语句位落类基线;类跨度外(类末语句之后)诚实空', async () => {
    await withRustGate(async () => {
      const text = [
        'class A:',
        '    def __init__(self):',
        '        self.s = None',
        '        self.x = 1',
        '',
        '    def m(self):',
        '        self.x = 2',
        '',
        '    # self.x mid comment / self.s mid comment',
        '    y = 2',
        '',
        '    def n(self):',
        '        pass',
        '# self.x outside class'
      ].join('\n');
      const lines = text.split('\n');
      const key = 'precision:tail';
      // 方法体内写点照常
      expect((await inferSelfAttributeFlowFromRust(lines, 6, 'x', key))?.types).toEqual(['int']);
      // 类体尾注释行(类跨度内,后有成员)→ 类基线:x = {int}(真实可推导)
      expect((await inferSelfAttributeFlowFromRust(lines, 8, 'x', key))?.types).toEqual(['int']);
      // 同位 s = {None}(只 __init__ 有流)
      expect((await inferSelfAttributeFlowFromRust(lines, 8, 's', key))?.types).toEqual(['None']);
      // 类级赋值行 → 类基线
      expect((await inferSelfAttributeFlowFromRust(lines, 9, 'x', key))?.types).toEqual(['int']);
      // 类跨度外(类末语句之后的模块层注释)→ 诚实空(旧引擎会把注释当语句
      // 吞进类域再落方法流,新口径类跨度=末语句,范围外不硬套)
      expect((await inferSelfAttributeFlowFromRust(lines, 13, 'x', key))?.types).toEqual([]);
    });
  });

  it('批 B:lone-CR 行赋值证据如实(字面量推导 AST 化;孤立 CR=行终止符语义)', async () => {
    await withRustGate(async () => {
      // ruff(与 CPython 同)把行中孤立 \r 当行终止符:注释里的 \r 使「回车」
      // 成为模块级语句,类体断裂,容错解析丢弃再缩进的 def(该文件对 CPython
      // 本身即 SyntaxError)。赋值行证据仍如实给出;断裂后方法体诚实空,不硬造流。
      // TS 文本引擎则相反:JS 正则 `.` 不吃 \r,同位连赋值证据都解不出(types=[])。
      const text = 'class Foo:\n    def __init__(self):\n        self.x = None  # 孤立\r回车\n    def m(self):\n        self.x.get(0)\n';
      const lines = text.split('\n');
      const key = 'precision:lone-cr';
      // 赋值行(使用位停查)→ None 证据如实
      const atAssign = await inferSelfAttributeFlowFromRust(lines, 2, 'x', key);
      expect(atAssign?.types).toEqual(['None']);
      expect(atAssign?.hasNone).toBe(true);
      expect(atAssign?.annotation).toBe('None');
      // 类体断裂后的 m 体(容错解析已丢 def)→ 诚实空
      expect((await inferSelfAttributeFlowFromRust(lines, 4, 'x', key))?.types).toEqual([]);
    });
  });

  it('批 C:self 属性读 RHS → 类属性基线(None 证据不再丢)', async () => {
    await withRustGate(async () => {
      // TS 文本引擎对 self.j 形态 RHS 无回调即空集(生产);AST 后
      // self.k = self.j → j 的类基线 {None}(None 证据如实传播)
      const text = [
        'class Foo:',
        '    def __init__(self):',
        '        self.j = None',
        '        self.k = self.j',
        '        return self.k',
      ].join('\n');
      const lines = text.split('\n');
      const key = 'precision:self-attr-read';
      const atWrite = await inferSelfAttributeFlowFromRust(lines, 3, 'k', key);
      expect(atWrite?.types).toEqual(['None']);
      expect(atWrite?.hasNone).toBe(true);
    });
  });

  it('批 C:同文件 def -> T 注解与类限定调用(补可推导真值)', async () => {
    await withRustGate(async () => {
      const text = [
        'class Repo:',
        '    def load(self) -> Row:',
        '        return None',
        '',
        'def make_repo() -> Repo:',
        '    return None',
        '',
        'class A:',
        '    def __init__(self):',
        '        self.r = make_repo().load()',
        '        return self.r',
      ].join('\n');
      const lines = text.split('\n');
      const key = 'precision:in-file-call';
      expect((await inferSelfAttributeFlowFromRust(lines, 9, 'r', key))?.types).toEqual(['Row']);
    });
  });

  it('批 D:类实例化写点升流原子(接收者定型证据,借名误绑的反面)', async () => {
    await withRustGate(async () => {
      const text = [
        'class Repo:',
        '    def load(self) -> Row:',
        '        return None',
        '',
        'class Avatar:',
        '    def __init__(self):',
        '        self.r = Repo()',
        '',
        '    def tick(self):',
        '        self.r.load()',
      ].join('\n');
      const lines = text.split('\n');
      const key = 'precision:instantiation-atom';
      // self.r = Repo() → r 的流型 = {Repo}(类名原子;旧引擎 call 无回调=空集)
      expect((await inferSelfAttributeFlowFromRust(lines, 6, 'r', key))?.types).toEqual(['Repo']);
      // 读点走基线:原子仍在(接收者定型证据可被下游消费)
      expect((await inferSelfAttributeFlowFromRust(lines, 9, 'r', key))?.types).toEqual(['Repo']);
    });
  });
});

// 2026-11-12:demo 资产 KodeHotReload.py 的批 C 精度位移使用位(对拍深等面
// 豁免见 selfAttributeFlowRustParity.test.ts PRECISION_MOVED_FIXTURE_USAGES)。
// 真实语料逐位钉死:行号随已提交夹具锁步,夹具位移即红(重探后改行)。
// suite(非裸 describe):Rust 真型面,无 kode-server 二进制(纯 TS 门禁/CI
// vitest 段未构建 Rust)整套 skip,与对拍套件同闸。
suite('demo-asset:KodeHotReload.py in-file 调用注解与裸名写链(真实夹具)', () => {
  it('self.http → 嵌套类调用注解 HTTPServer;self.last 裸名写链 → list', async () => {
    const text = readFileSync(
      join(DEMO_ASSETS_ROOT, 'scripts', 'common', 'KodeHotReload.py'),
      'utf8'
    );
    const lines = text.split('\n');
    await withRustGate(async () => {
      // self.http = HTTPServer(...)(嵌套类,行 32)→ in-file 类调用注解,
      // 读点/写点后基线恒 {HTTPServer};TS 冻结引擎该面为空集
      for (const line of [95, 99, 103, 106, 109, 110]) {
        const face = await inferSelfAttributeFlowFromRust(lines, line, 'http', 'precision:demo-http');
        expect(face, `http@${line}`).not.toBeNull();
        expect(face?.types).toEqual(['HTTPServer']);
        expect(face?.annotation).toBe('HTTPServer');
      }
      // self.last = receipts(receipts = [] 裸名写链)→ list;写点前一行
      // (with self.lock)仍是初始基线 []
      expect((await inferSelfAttributeFlowFromRust(lines, 199, 'last', 'precision:demo-last'))?.types).toEqual(['list']);
    });
  });
});

// 2026-11-29:demo 资产 Space.py 的裸名写链精度位移(对拍深等面豁免走
// selfAttributeFlowRustParity.test.ts 的 listDivergence 容差——单边空集且
// 类型恰为 list 才放行,其余四面仍硬对等)。真实语料钉死 Rust 批 C 面:
// `spawned = []` + `spawned.append(...)` 写链,TS 冻结引擎维持空集。
suite('demo-asset:Space.py 裸名 list 写链(真实夹具)', () => {
  it('self.monsterIds = spawned → list;写点与后续读点基线一致', async () => {
    const text = readFileSync(
      join(DEMO_ASSETS_ROOT, 'scripts', 'cell', 'Space.py'),
      'utf8'
    );
    const lines = text.split('\n');
    await withRustGate(async () => {
      // 写点(0 基行 56,`self.monsterIds = spawned`)→ 裸名写链给真型 list
      const writeFace = await inferSelfAttributeFlowFromRust(lines, 56, 'monsterIds', 'precision:demo-monsterids');
      expect(writeFace, 'monsterIds@56').not.toBeNull();
      expect(writeFace?.types).toEqual(['list']);
      expect(writeFace?.annotation).toBe('list');
      // 读点(0 基行 65,`mid = self.monsterIds[idx] ...`)→ 基线仍 list
      const readFace = await inferSelfAttributeFlowFromRust(lines, 65, 'monsterIds', 'precision:demo-monsterids');
      expect(readFace?.types).toEqual(['list']);
    });
  });
});

// 2026-11-29:DEMO-GAME-036 跨服演武 custodian 计时器信箱(Account.py)。
// `self._arenaTimer` 初始化 None,delTimer 前经 `if self._arenaTimer is
// not None:` 读。两侧在条件使用位都给出未收窄 None 基线;分支体内 TS 收窄
// 成空集而 Rust 保持基线(Rust 的 not_none_guard 未命中,见 self_flow.rs
// COV-1,修复属独立批)——对拍深等面仍豁免(见
// selfAttributeFlowRustParity.test.ts PRECISION_MOVED_FIXTURE_USAGES),
// 两侧真面在此逐位钉死,夹具位移即红(重探后改行)。
suite('demo-asset:Account.py 演武 custodian 计时器 None 收窄位(真实夹具)', () => {
  it('条件使用位两侧同为 None 基线;分支内 TS 收窄空集 vs Rust 基线', async () => {
    const text = readFileSync(
      join(DEMO_ASSETS_ROOT, 'scripts', 'base', 'Account.py'),
      'utf8'
    );
    const lines = text.split('\n');
    await withRustGate(async () => {
      // 2026-12-01:夹具顶部新增 `import functools`(邮件收件人回调骑 partial),
      // 全部行号 +1;两侧真面重探同形(收窄空集 / 未收窄基线)。
      // 2026-12-02:onLogonAttempt 停记 password(安全批),其下全部行号 +2。
      // 2026-12-11:DEMO-GAME-069 竞速演练(82392aae6)在 raceDrill 段增行,
      // 再 +305(探针解除武装分支 187→492,reload 分支 203→508)。
      // Rust 条件使用位(0 基行 492,`if self._arenaTimer is not None:`,
      // probe 解除武装分支;reload 分支 0 基行 508 同形)
      // → 未收窄基线:None 型 + None 注解(__init__ 初始化)。
      // 2026-12-11:both engines report the un-narrowed baseline at the guard
      // line (the TS positive-non-None guard narrows only the block body).
      const condFace = await inferSelfAttributeFlowFromRust(lines, 492, '_arenaTimer', 'precision:demo-arenatimer');
      expect(condFace, 'rust cond@492').not.toBeNull();
      expect(condFace?.types).toEqual(['None']);
      expect(condFace?.annotation).toBe('None');
      expect(condFace?.narrowed).toBe(false);
      const tsCond = inferSelfAttributeFlow(lines, 492, '_arenaTimer', undefined, 'precision:demo-arenatimer');
      expect(tsCond?.types).toEqual(['None']);
      expect(tsCond?.annotation).toBe('None');
      expect(tsCond?.narrowed).toBe(false);
      // Block body (0-based line 493, `self.delTimer(self._arenaTimer)`): TS
      // drops None inside the `is not None` block (narrowed empty set); Rust
      // keeps the un-narrowed baseline there (known divergence, pytest pin).
      const rustIn = await inferSelfAttributeFlowFromRust(lines, 493, '_arenaTimer', 'precision:demo-arenatimer');
      const tsIn = inferSelfAttributeFlow(lines, 493, '_arenaTimer', undefined, 'precision:demo-arenatimer');
      expect(rustIn?.types).toEqual(['None']);
      expect(rustIn?.annotation).toBe('None');
      expect(rustIn?.narrowed).toBe(false);
      expect(rustIn?.hasNone).toBe(true);
      expect(tsIn?.types).toEqual([]);
      expect(tsIn?.annotation).toBeNull();
      expect(tsIn?.narrowed).toBe(true);
    });
  });
});

// 2026-12-03: DEMO-GAME-049 dungeon loot rule mailbox (Space.py). The write
// `self.dungeonLoot = {` spans multiple lines (dict literal opened on the
// write line, closed five lines below). Rust (ruff AST) sees the whole Assign
// node and traces dict. The TS engine originally kept an empty narrowed face
// here (line-based, could not reassemble the literal); since the batch A
// engine upgrade (assignmentRhsJoined: bracket-open RHS continuation lines
// are joined, string-aware, 40-line bound) both engines derive dict and the
// faces agree. Same family as the monsterIds bare-name write chain: the
// usage site is exempt from the parity deep-equal walk
// (PRECISION_MOVED_FIXTURE_USAGES in selfAttributeFlowRustParity.test.ts)
// and both true faces are pinned here.
// The only reader goes through `getattr(self, "dungeonLoot", None)` (string
// form, not a `self.<attr>` usage line), so the write point is the single
// production query face for this attribute.
suite('demo-asset:Space.py multi-line dict literal write (real fixture)', () => {
  it('self.dungeonLoot = {multi-line dict} -> both engines dict face', async () => {
    const text = readFileSync(
      join(DEMO_ASSETS_ROOT, 'scripts', 'cell', 'Space.py'),
      'utf8'
    );
    const lines = text.split('\n');
    // The write-point line number drifts as upstream Space.py evolves
    // (3f36b3e8 challenge/world-boss and 9c781732 maze both added/removed
    // lines above it), so locate by content instead of pinning line 78.
    const writeLine = lines.findIndex(line => line.includes('self.dungeonLoot = {'));
    expect(writeLine, 'dungeonLoot 多行字面量写点应仍在 Space.py').toBeGreaterThan(-1);
    await withRustGate(async () => {
      const writeFace = await inferSelfAttributeFlowFromRust(lines, writeLine, 'dungeonLoot', 'precision:demo-dungeonloot');
      expect(writeFace, `dungeonLoot@${writeLine}`).not.toBeNull();
      expect(writeFace?.types).toEqual(['dict']);
      expect(writeFace?.annotation).toBe('dict');
      expect(writeFace?.narrowed).toBe(true);
      // TS same site: joined multi-line literal now derives dict too
      const tsWrite = inferSelfAttributeFlow(lines, writeLine, 'dungeonLoot', undefined, 'precision:demo-dungeonloot');
      expect(tsWrite?.types).toEqual(['dict']);
      expect(tsWrite?.annotation).toBe('dict');
      expect(tsWrite?.narrowed).toBe(true);
    });
  });
});

// 2026-12-05: DEMO-GAME-041 redis client corpus (redis_client.py). Two
// frozen-TS-engine faces surfaced by the parity walk, both from the
// documented Rust-alone trace families:
// - `_buf` write via a bare local (`snapshot = self._buf` captured at the
//   top of _parse_one, restored on partial nested replies). Rust tracks the
//   bare-name write chain to bytes; the TS line-based engine stays empty.
//   Same family as Space.py monsterIds.
// - `_parser` re-created on reconnect (`self._parser = ReplyParser()`).
//   Rust resolves the in-file class call annotation to ReplyParser; the TS
//   engine keeps the empty face. Same family as KodeHotReload.py http.
// Both usage sites are exempt from the parity deep-equal walk
// (PRECISION_MOVED_FIXTURE_USAGES in selfAttributeFlowRustParity.test.ts)
// and the Rust true faces are pinned here; line numbers follow the
// committed fixture (fixture drift turns these red - re-probe then move).
suite('demo-asset:redis_client.py bare-name rollback + class call write (real fixture)', () => {
  it('snapshot rollback write -> bytes; ReplyParser reconnect write -> ReplyParser', async () => {
    const text = readFileSync(
      join(DEMO_ASSETS_ROOT, 'scripts', 'common', 'redis_client.py'),
      'utf8'
    );
    const lines = text.split('\n');
    await withRustGate(async () => {
      // Write point (0-based line 106, `self._buf = snapshot`) -> bare-name
      // write chain gives bytes (snapshot was taken from self._buf, itself
      // initialized to b"")
      const bufFace = await inferSelfAttributeFlowFromRust(lines, 106, '_buf', 'precision:demo-redis-buf');
      expect(bufFace, '_buf@106').not.toBeNull();
      expect(bufFace?.types).toEqual(['bytes']);
      expect(bufFace?.annotation).toBe('bytes');
      // Reconnect write point (0-based line 155, `self._parser =
      // ReplyParser()`) -> in-file class call annotation
      const parserFace = await inferSelfAttributeFlowFromRust(lines, 155, '_parser', 'precision:demo-redis-parser');
      expect(parserFace, '_parser@155').not.toBeNull();
      expect(parserFace?.types).toEqual(['ReplyParser']);
      expect(parserFace?.annotation).toBe('ReplyParser');
    });
  });
});
