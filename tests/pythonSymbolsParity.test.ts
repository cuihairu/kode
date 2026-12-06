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

  it('Avatar.py:同一口径(notifyMove 的 onMove 调用 0-based 445 col 2 → 1-based 446 col 7)', () => {
    const path = 'tests/fixtures/kbengine-demo-assets/scripts/cell/Avatar.py';
    const text = readFixture('Avatar.py');
    const symbols = fileSymbols(path, [
      sym('INFO_MSG', 12, 3, 18, []),
      sym('__init__', 26, 4, 42, [['addTimer', 41, 2]]),
      sym('activityMultChanged', 43, 4, 52, []),
      sym('onTimer', 53, 4, 70, [['entitiesInRange', 60, 11], ['_attack', 69, 3]]),
      sym('_attack', 71, 4, 91, []),
      sym('reqAttack', 92, 4, 107, [['_attack', 106, 2]]),
      sym('respawn', 108, 4, 114, []),
      sym('onEnterSpace', 115, 4, 133, [['reqRadarPing', 129, 2], ['reqNpcScan', 132, 2]]),
      sym('reqRadarPing', 134, 4, 175, []),
      sym('reqNpcScan', 178, 4, 206, []),
      sym('_npcTarget', 207, 4, 213, []),
      sym('_npcInRange', 214, 4, 219, []),
      sym('reqTalkNpc', 220, 4, 239, [['_npcTarget', 228, 8], ['_npcInRange', 231, 9], ['reqWalkToNpc', 236, 3]]),
      sym('reqTakeNpcOffer', 240, 4, 254, [['_npcTarget', 247, 8], ['_npcInRange', 250, 9], ['reqWalkToNpc', 251, 3]]),
      sym('reqWalkToNpc', 255, 4, 274, [['_npcTarget', 262, 8], ['moveToPoint', 266, 2]]),
      sym('onNpcTalkReply', 275, 4, 285, []),
      sym('onNpcOfferReply', 286, 4, 296, []),
      sym('onQuestDeliver', 297, 4, 312, []),
      sym('useTalismanBlast', 313, 4, 331, [['entitiesInRange', 320, 11]]),
      sym('receiveDamage', 332, 4, 390, []),
      sym('onLeaveSpace', 391, 4, 397, []),
      sym('onMove', 398, 4, 407, []),
      sym('reqGoto', 408, 4, 428, [['moveToPoint', 424, 2]]),
      sym('onMoveOver', 429, 4, 435, []),
      sym('onMoveFailure', 436, 4, 442, []),
      sym('notifyMove', 443, 4, 446, [['onMove', 445, 2]]),
      sym('reqDaoProposal', 447, 4, 452, []),
      sym('reqSeizeBody', 453, 4, 475, []),
      sym('reqSeizeBodyRelay', 476, 4, 509, [['entitiesInRange', 489, 12]]),
      sym('reqSeizeBodyIncoming', 510, 4, 533, [['_seizeVerdictTo', 524, 3], ['_seizeVerdictTo', 530, 3]]),
      sym('seizeVerdictRelay', 534, 4, 542, [['_seizeVerdictTo', 541, 2]]),
      sym('_seizeVerdictTo', 543, 4, 550, []),
      sym('reqTradeInvite', 551, 4, 556, []),
      sym('mailGrantItems', 557, 4, 599, []),
      sym('mailTakeItems', 600, 4, 637, []),
      sym('containerTakeFromBag', 638, 4, 659, []),
      sym('containerGrantItems', 660, 4, 670, []),
      sym('containerSeedItems', 671, 4, 681, []),
      sym('equipSpendCost', 682, 4, 715, []),
      sym('equipGrantCost', 716, 4, 737, []),
      sym('equipSeedItems', 738, 4, 747, []),
      sym('mallBuy', 748, 4, 778, []),
      sym('mallSeedGold', 779, 4, 788, []),
      sym('castSkill', 789, 4, 864, [['_skillDeny', 797, 3], ['_skillDeny', 800, 3], ['_skillDeny', 806, 3], ['_skillDeny', 809, 3], ['entitiesInRange', 813, 25], ['_skillDeny', 816, 4], ['entitiesInRange', 821, 25], ['_skillDeny', 824, 4], ['_skillRelay', 835, 2], ['_skillRelay', 844, 3], ['_skillRelay', 855, 3], ['_skillRelay', 862, 3]]),
      sym('applyPassiveSkill', 865, 4, 876, []),
      sym('_skillDeny', 877, 4, 884, [['_skillRelay', 883, 2]]),
      sym('_skillRelay', 885, 4, 891, []),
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