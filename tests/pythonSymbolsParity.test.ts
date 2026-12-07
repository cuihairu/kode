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

  it('Avatar.py:同一口径(notifyMove 的 onMove 调用 0-based 453 col 2 → 1-based 454 col 7)', () => {
    const path = 'tests/fixtures/kbengine-demo-assets/scripts/cell/Avatar.py';
    const text = readFixture('Avatar.py');
    const symbols = fileSymbols(path, [
      sym('INFO_MSG', 13, 0, 19, []),
      sym('__init__', 27, 1, 50, [['addTimer', 49, 2]]),
      sym('activityMultChanged', 51, 1, 60, []),
      sym('onTimer', 61, 1, 78, [['entitiesInRange', 68, 11], ['_attack', 77, 3]]),
      sym('_attack', 79, 1, 99, []),
      sym('reqAttack', 100, 1, 115, [['_attack', 114, 2]]),
      sym('respawn', 116, 1, 122, []),
      sym('onEnterSpace', 123, 1, 141, [['reqRadarPing', 137, 2], ['reqNpcScan', 140, 2]]),
      sym('reqRadarPing', 142, 1, 183, []),
      sym('reqNpcScan', 186, 1, 214, []),
      sym('_npcTarget', 215, 1, 221, []),
      sym('_npcInRange', 222, 1, 227, []),
      sym('reqTalkNpc', 228, 1, 247, [['_npcTarget', 236, 8], ['_npcInRange', 239, 9], ['reqWalkToNpc', 244, 3]]),
      sym('reqTakeNpcOffer', 248, 1, 262, [['_npcTarget', 255, 8], ['_npcInRange', 258, 9], ['reqWalkToNpc', 259, 3]]),
      sym('reqWalkToNpc', 263, 1, 282, [['_npcTarget', 270, 8], ['moveToPoint', 274, 2]]),
      sym('onNpcTalkReply', 283, 1, 293, []),
      sym('onNpcOfferReply', 294, 1, 304, []),
      sym('onQuestDeliver', 305, 1, 320, []),
      sym('useTalismanBlast', 321, 1, 339, [['entitiesInRange', 328, 11]]),
      sym('receiveDamage', 340, 1, 398, []),
      sym('onLeaveSpace', 399, 1, 405, []),
      sym('onMove', 406, 1, 415, []),
      sym('reqGoto', 416, 1, 436, [['moveToPoint', 432, 2]]),
      sym('onMoveOver', 437, 1, 443, []),
      sym('onMoveFailure', 444, 1, 450, []),
      sym('notifyMove', 451, 1, 454, [['onMove', 453, 2]]),
      sym('reqDaoProposal', 455, 1, 460, []),
      sym('reqDaoProposalGate', 461, 1, 481, []),
      sym('reqDaoProposalRelay', 482, 1, 550, [['entitiesInRange', 498, 12], ['entitiesInRange', 516, 12], ['moveToPoint', 539, 4]]),
      sym('reqDaoProposalIncoming', 551, 1, 572, []),
      sym('reqSeizeBody', 573, 1, 595, []),
      sym('reqSeizeBodyRelay', 596, 1, 649, [['entitiesInRange', 611, 12], ['moveToPoint', 641, 4]]),
      sym('reqSeizeBodyIncoming', 650, 1, 673, [['_seizeVerdictTo', 664, 3], ['_seizeVerdictTo', 670, 3]]),
      sym('seizeVerdictRelay', 674, 1, 682, [['_seizeVerdictTo', 681, 2]]),
      sym('_seizeVerdictTo', 683, 1, 690, []),
      sym('reqTradeInvite', 691, 1, 696, []),
      sym('mailGrantItems', 697, 1, 739, []),
      sym('mailTakeItems', 740, 1, 777, []),
      sym('containerTakeFromBag', 778, 1, 799, []),
      sym('containerGrantItems', 800, 1, 810, []),
      sym('containerSeedItems', 811, 1, 821, []),
      sym('equipSpendCost', 822, 1, 855, []),
      sym('equipGrantCost', 856, 1, 877, []),
      sym('equipSeedItems', 878, 1, 887, []),
      sym('mallBuy', 888, 1, 918, []),
      sym('mallSeedGold', 919, 1, 928, []),
      sym('castSkill', 929, 1, 1004, [['_skillDeny', 937, 3], ['_skillDeny', 940, 3], ['_skillDeny', 946, 3], ['_skillDeny', 949, 3], ['entitiesInRange', 953, 25], ['_skillDeny', 956, 4], ['entitiesInRange', 961, 25], ['_skillDeny', 964, 4], ['_skillRelay', 975, 2], ['_skillRelay', 984, 3], ['_skillRelay', 995, 3], ['_skillRelay', 1002, 3]]),
      sym('applyPassiveSkill', 1005, 1, 1016, []),
      sym('_skillDeny', 1017, 1, 1024, [['_skillRelay', 1023, 2]]),
      sym('_skillRelay', 1025, 1, 1031, []),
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