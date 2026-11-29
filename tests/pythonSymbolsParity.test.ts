import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import type { PythonSymbolCall, PythonSymbolMethod, PythonSymbolsRustResult } from '../src/backend/pythonCallGraphRust';
import { parsePythonMethodBlocks, rustSymbolsToIndexedMethodLocations } from '../src/entityMapping';

// C-20 交付⑤:Rust 符号表 → C-19 方法定位的列号口径漂移回归。
//
// 事实:rustSymbolsToIndexedMethodLocations 从 Rust AST 方法枚举 + 自身调用
// 点(0-based)派生 C-19 消费的 line/character/endLine。Rust 的 line/character
// 是 def 语句起点(装饰器行/def 关键字列),与 TS parsePythonMethodBlocks 的
// 「def 行 1-based + 方法名列」不同口径——若不做对齐,C-19 诊断/跳转会漂移。
// 本测试用与 probe 一致的 canned Rust 符号(0-based 真实值)喂映射,断言与
// TS 正则自建逐字段一致(含装饰器形态与调用点 self. 前缀列偏移)。

const readFixture = (name: string): string =>
  readFileSync(`tests/fixtures/kbengine-demo-assets/scripts/cell/${name}`, 'utf8');

const sym = (
  name: string,
  line: number,
  character: number,
  endLine: number,
  calls: Array<[string, number, number]> = []
): PythonSymbolMethod => ({
  name,
  line,
  character,
  isAsync: false,
  decorators: [],
  params: [],
  endLine,
  calls: calls.map(([methodName, callLine, callCharacter]): PythonSymbolCall => ({
    methodName,
    line: callLine,
    character: callCharacter
  }))
});

const fileSymbols = (filePath: string, methods: PythonSymbolMethod[]): PythonSymbolsRustResult => [
  {
    filePath,
    lineCount: 1,
    classes: [
      {
        name: 'Demo',
        qualifiedName: 'Demo',
        bases: [],
        startLine: 0,
        endLine: methods.length ? methods[methods.length - 1].endLine : 0,
        decorators: [],
        methods,
        attributes: []
      }
    ],
    functions: [],
    imports: [],
    errors: []
  }
];

const normalized = (methods: ReturnType<typeof parsePythonMethodBlocks>) =>
  methods
    .map(method => ({
      methodName: method.methodName,
      line: method.line,
      character: method.character,
      endLine: method.endLine,
      calls: [...method.calls]
        .map(call => ({ methodName: call.methodName, line: call.line, character: call.character }))
        .sort((a, b) => a.line - b.line || a.character - b.character || a.methodName.localeCompare(b.methodName))
    }))
    .sort((a, b) => a.line - b.line || a.methodName.localeCompare(b.methodName));

describe('rustSymbolsToIndexedMethodLocations', () => {
  it('Monster.py:Rust 0-based 符号与 TS 正则自建逐字段一致(含调用点 self. 列偏移)', () => {
    const path = 'tests/fixtures/kbengine-demo-assets/scripts/cell/Monster.py';
    const text = readFixture('Monster.py');
    const symbols = fileSymbols(path, [
      // 2026-11-07:DEMO-GAME-002 AI 状态机落地(决策/执行分离),方法面全量锁定
      // 2026-11-29 re-anchor: demo formation batch added _bindScale and the
      // formation probe inside onTimer, shifting every later def (dumped fresh
      // from parsePythonMethodBlocks; canned calls keep the Rust shape:
      // 0-based line + self-column character).
      // 2026-11-29 re-anchor 3: DEMO-GAME-034 inserted the kill-hook call in
      // receiveDamage (+3); every def after it shifts, dumped fresh again.
      // 2026-11-29 re-anchor 4: DEMO-GAME-036 added the arena kill hook in
      // receiveDamage (+3); every later def shifts, dumped fresh again.
      sym('__init__', 18, 1, 29, [['addTimer', 28, 2]]),
      sym('onAggro', 30, 1, 36),
      sym('onDamaged', 37, 1, 45),
      sym('onMove', 46, 1, 55),
      sym('onMoveOver', 56, 1, 61),
      sym('onMoveFailure', 62, 1, 68),
      sym('receiveDamage', 69, 1, 97, [['onDamaged', 75, 2], ['destroy', 96, 3]]),
      sym('think', 98, 1, 101, [['respawn', 100, 2]]),
      sym('_pickTarget', 102, 1, 128, [['entitiesInRange', 116, 11]]),
      sym('_bindScale', 129, 1, 142, [['entitiesInRange', 134, 11]]),
      sym('_setState', 143, 1, 154),
      sym('_moveToPoint', 155, 1, 158, [['moveToPoint', 157, 2]]),
      sym('onTimer', 159, 1, 223, [['_bindScale', 167, 10], ['_pickTarget', 172, 11], ['_setState', 187, 2], ['_moveToPoint', 191, 4], ['moveToEntity', 198, 4], ['_moveToPoint', 221, 4]]),
    ]);
    const rust = rustSymbolsToIndexedMethodLocations([{ path, text }], symbols);
    expect(normalized(rust)).toEqual(normalized(parsePythonMethodBlocks(text, path)));
  });

  it('Avatar.py:同一口径(notifyMove 的 onMove 调用 0-based 234 col 2 → 1-based 235 col 7)', () => {
    const path = 'tests/fixtures/kbengine-demo-assets/scripts/cell/Avatar.py';
    const text = readFixture('Avatar.py');
    const symbols = fileSymbols(path, [
      // 2026-11-07:DEMO-GAME-002 receiveDamage 插入(cell/Avatar.py onEnterSpace 后),
      // onLeaveSpace 之后锚点 +18(锚点证据块见 docs/acceptance-evidence/DEMO-GAME-002.md);
      // 2026-11-07:DEMO-GAME-004 入场雷达 reqRadarPing + 受击基座中继 + reqGoto/
      // onMoveOver/onMoveFailure 走位组,后续锚点随插入位移。
      // 2026-11-29 re-anchor: talisman blast + dao/trade demo batches inserted
      // useTalismanBlast (after reqRadarPing) and the reqDaoProposal/
      // reqSeizeBody/reqTradeInvite trio at file tail; anchors re-dumped from
      // parsePythonMethodBlocks (canned calls: 0-based line + self column).
      // 2026-11-29 re-anchor 2: DEMO-GAME-029 spawn guard inserted 4 lines in
      // onEnterSpace and 6 in receiveDamage; call anchors after each insertion
      // shift by +4/+10 (method bounds re-derived from the fixture text).
      // 2026-11-29 re-anchor 3: DEMO-GAME-034 inserted onQuestDeliver before
      // useTalismanBlast (+16); every def after it shifts, dumped fresh again.
      // 2026-11-29 re-anchor 4: DEMO-GAME-035 added the NpcTalker cell face
      // (reqNpcScan/_npcTarget/_npcInRange/reqTalkNpc/reqTakeNpcOffer/
      // reqWalkToNpc/onNpcTalkReply/onNpcOfferReply before onQuestDeliver,
      // +3 lines in onEnterSpace, +1 import); dumped fresh again.
      // 2026-11-29 re-anchor 5: reqNpcScan now relays the catalog KIND
      // (world/hall, not the raw npcKind id) +5 lines; every def after
      // the import and reqNpcScan shifts, dumped fresh again.
      sym('__init__', 13, 1, 19, [['addTimer', 18, 2]]),
      sym('onTimer', 20, 1, 37, [['entitiesInRange', 27, 11], ['_attack', 36, 3]]),
      sym('_attack', 38, 1, 58),
      sym('reqAttack', 59, 1, 74, [['_attack', 73, 2]]),
      sym('respawn', 75, 1, 81),
      sym('onEnterSpace', 82, 1, 100, [['reqRadarPing', 96, 2], ['reqNpcScan', 99, 2]]),
      sym('reqRadarPing', 101, 1, 142),
      sym('reqNpcScan', 145, 1, 173),
      sym('_npcTarget', 174, 1, 180),
      sym('_npcInRange', 181, 1, 186),
      sym('reqTalkNpc', 187, 1, 206, [['_npcTarget', 195, 8], ['_npcInRange', 198, 9], ['reqWalkToNpc', 203, 3]]),
      sym('reqTakeNpcOffer', 207, 1, 221, [['_npcTarget', 214, 8], ['_npcInRange', 217, 9], ['reqWalkToNpc', 218, 3]]),
      sym('reqWalkToNpc', 222, 1, 241, [['_npcTarget', 229, 8], ['moveToPoint', 233, 2]]),
      sym('onNpcTalkReply', 242, 1, 252),
      sym('onNpcOfferReply', 253, 1, 263),
      sym('onQuestDeliver', 264, 1, 279),
      sym('useTalismanBlast', 280, 1, 298, [['entitiesInRange', 287, 11]]),
      sym('receiveDamage', 299, 1, 349),
      sym('onLeaveSpace', 350, 1, 356),
      sym('onMove', 357, 1, 366),
      sym('reqGoto', 367, 1, 387, [['moveToPoint', 383, 2]]),
      sym('onMoveOver', 388, 1, 394),
      sym('onMoveFailure', 395, 1, 401),
      sym('notifyMove', 402, 1, 405, [['onMove', 404, 2]]),
      sym('reqDaoProposal', 406, 1, 411),
      sym('reqSeizeBody', 412, 1, 417),
      sym('reqTradeInvite', 418, 1, 423),
      // 2026-11-30 re-anchor 6: DEMO-GAME-037 appended the mailGrantItems
      // cell face at file tail (no other def moved; dumped fresh again).
      sym('mailGrantItems', 424, 1, 435),
      // 2026-11-30 re-anchor 7: DEMO-GAME-038 appended the container cell
      // faces at file tail (take/grant/seed; all calls ride self.bag /
      // self.base receivers, so no self-calls; dumped fresh again).
      sym('containerTakeFromBag', 436, 1, 457),
      sym('containerGrantItems', 458, 1, 468),
      sym('containerSeedItems', 469, 1, 479)
    ]);
    const rust = rustSymbolsToIndexedMethodLocations([{ path, text }], symbols);
    expect(normalized(rust)).toEqual(normalized(parsePythonMethodBlocks(text, path)));
  });

  it('装饰器方法:Rust 行是装饰器行,映射回扫到 def 行(行/列/endLine 对齐)', () => {
    const text = [
      'class Demo:',
      '\t@staticmethod',
      '\tdef helper(a):',
      '\t\treturn a',
      '',
      '\t@classmethod',
      '\tdef build(cls):',
      '\t\treturn cls()'
    ].join('\n');
    const path = '/scripts/cell/Demo.py';
    // Rust 报装饰器行(0-based 1 / 5);TS 口径是 def 行(1-based 3 / 7)。
    const symbols = fileSymbols(path, [sym('helper', 1, 1, 3), sym('build', 5, 1, 7)]);
    const rust = rustSymbolsToIndexedMethodLocations([{ path, text }], symbols);
    expect(normalized(rust)).toEqual(normalized(parsePythonMethodBlocks(text, path)));
  });

  it('self(...) 无方法名链不产出调用(TS 正则本就不记,过滤对齐)', () => {
    const path = '/scripts/cell/Weird.py';
    const text = ['class Weird:', '\tdef go(self):', '\t\tself()'].join('\n');
    const symbols = fileSymbols(path, [sym('go', 1, 1, 2, [['self', 2, 2]])]);
    const rust = rustSymbolsToIndexedMethodLocations([{ path, text }], symbols);
    expect(normalized(rust)).toEqual(normalized(parsePythonMethodBlocks(text, path)));
  });

  it('无对应符号文件的输入不产出(防御:files 与 symbols 不同步)', () => {
    const rust = rustSymbolsToIndexedMethodLocations(
      [{ path: '/a.py', text: 'class A:\n\tdef x(self):\n\t\tpass' }],
      []
    );
    expect(rust).toEqual([]);
  });
});
