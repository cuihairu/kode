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
      // DEMO-GAME-068 migrated the fixture (tab indent, GameTables payouts);
      // ledger regenerated from the migrated file (0-based def starts / self columns).
      sym('__init__', 18, 5, 30, [['addTimer', 28, 2]]),
      sym('onAggro', 30, 5, 37, []),
      sym('onDamaged', 37, 5, 46, []),
      sym('onMove', 46, 5, 56, []),
      sym('onMoveOver', 56, 5, 62, []),
      sym('onMoveFailure', 62, 5, 69, []),
      sym('_lootReceiver', 69, 5, 83, []),
      sym('receiveDamage', 83, 5, 135, [['onDamaged', 89, 2], ['_lootReceiver', 111, 15], ['destroy', 133, 3]]),
      sym('think', 135, 5, 139, [['respawn', 137, 2]]),
      sym('_pickTarget', 139, 5, 166, [['entitiesInRange', 153, 11]]),
      sym('_bindScale', 166, 5, 180, [['entitiesInRange', 171, 11]]),
      sym('_setState', 180, 5, 192, []),
      sym('_moveToPoint', 192, 5, 196, [['moveToPoint', 194, 2]]),
      sym('onTimer', 196, 5, 261, [['_bindScale', 204, 10], ['_pickTarget', 209, 11], ['_setState', 224, 2], ['_moveToPoint', 228, 4], ['moveToEntity', 235, 4], ['_moveToPoint', 258, 4]]),
    ]);
    const rust = rustSymbolsToIndexedMethodLocations([{ path, text }], symbols);
    expect(normalized(rust)).toEqual(normalized(parsePythonMethodBlocks(text, path)));
  });

  it('Avatar.py:同一口径(notifyMove 的 onMove 调用 0-based 452 col 2 → 1-based 453 col 7)', () => {
    const path = 'tests/fixtures/kbengine-demo-assets/scripts/cell/Avatar.py';
    const text = readFixture('Avatar.py');
    const symbols = fileSymbols(path, [
      sym('INFO_MSG', 12, 3, 18, []),
      sym('__init__', 26, 4, 49, [['addTimer', 48, 2]]),
      sym('activityMultChanged', 50, 4, 59, []),
      sym('onTimer', 60, 4, 77, [['entitiesInRange', 67, 11], ['_attack', 76, 3]]),
      sym('_attack', 78, 4, 98, []),
      sym('reqAttack', 99, 4, 114, [['_attack', 113, 2]]),
      sym('respawn', 115, 4, 121, []),
      sym('onEnterSpace', 122, 4, 140, [['reqRadarPing', 136, 2], ['reqNpcScan', 139, 2]]),
      sym('reqRadarPing', 141, 4, 182, []),
      sym('reqNpcScan', 185, 4, 213, []),
      sym('_npcTarget', 214, 4, 220, []),
      sym('_npcInRange', 221, 4, 226, []),
      sym('reqTalkNpc', 227, 4, 246, [['_npcTarget', 235, 8], ['_npcInRange', 238, 9], ['reqWalkToNpc', 243, 3]]),
      sym('reqTakeNpcOffer', 247, 4, 261, [['_npcTarget', 254, 8], ['_npcInRange', 257, 9], ['reqWalkToNpc', 258, 3]]),
      sym('reqWalkToNpc', 262, 4, 281, [['_npcTarget', 269, 8], ['moveToPoint', 273, 2]]),
      sym('onNpcTalkReply', 282, 4, 292, []),
      sym('onNpcOfferReply', 293, 4, 303, []),
      sym('onQuestDeliver', 304, 4, 319, []),
      sym('useTalismanBlast', 320, 4, 338, [['entitiesInRange', 327, 11]]),
      sym('receiveDamage', 339, 4, 397, []),
      sym('onLeaveSpace', 398, 4, 404, []),
      sym('onMove', 405, 4, 414, []),
      sym('reqGoto', 415, 4, 435, [['moveToPoint', 431, 2]]),
      sym('onMoveOver', 436, 4, 442, []),
      sym('onMoveFailure', 443, 4, 449, []),
      sym('notifyMove', 450, 4, 453, [['onMove', 452, 2]]),
      sym('reqDaoProposal', 454, 4, 459, []),
      sym('reqSeizeBody', 460, 4, 482, []),
      sym('reqSeizeBodyRelay', 483, 4, 536, [['entitiesInRange', 498, 12], ['moveToPoint', 528, 4]]),
      sym('reqSeizeBodyIncoming', 537, 4, 560, [['_seizeVerdictTo', 551, 3], ['_seizeVerdictTo', 557, 3]]),
      sym('seizeVerdictRelay', 561, 4, 569, [['_seizeVerdictTo', 568, 2]]),
      sym('_seizeVerdictTo', 570, 4, 577, []),
      sym('reqTradeInvite', 578, 4, 583, []),
      sym('mailGrantItems', 584, 4, 626, []),
      sym('mailTakeItems', 627, 4, 664, []),
      sym('containerTakeFromBag', 665, 4, 686, []),
      sym('containerGrantItems', 687, 4, 697, []),
      sym('containerSeedItems', 698, 4, 708, []),
      sym('equipSpendCost', 709, 4, 742, []),
      sym('equipGrantCost', 743, 4, 764, []),
      sym('equipSeedItems', 765, 4, 774, []),
      sym('mallBuy', 775, 4, 805, []),
      sym('mallSeedGold', 806, 4, 815, []),
      sym('castSkill', 816, 4, 891, [['_skillDeny', 824, 3], ['_skillDeny', 827, 3], ['_skillDeny', 833, 3], ['_skillDeny', 836, 3], ['entitiesInRange', 840, 25], ['_skillDeny', 843, 4], ['entitiesInRange', 848, 25], ['_skillDeny', 851, 4], ['_skillRelay', 862, 2], ['_skillRelay', 871, 3], ['_skillRelay', 882, 3], ['_skillRelay', 889, 3]]),
      sym('applyPassiveSkill', 892, 4, 903, []),
      sym('_skillDeny', 904, 4, 911, [['_skillRelay', 910, 2]]),
      sym('_skillRelay', 912, 4, 918, []),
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