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

  it('Avatar.py:同一口径(notifyMove 的 onMove 调用 0-based 234 col 2 → 1-based 235 col 7)', () => {
    const path = 'tests/fixtures/kbengine-demo-assets/scripts/cell/Avatar.py';
    const text = readFixture('Avatar.py');
    const symbols = fileSymbols(path, [
      sym('INFO_MSG', 12, 1, 18, []),
      sym('__init__', 26, 1, 42, [['addTimer', 41, 2]]),
      sym('activityMultChanged', 43, 1, 52, []),
      sym('onTimer', 53, 1, 70, [['entitiesInRange', 60, 11], ['_attack', 69, 3]]),
      sym('_attack', 71, 1, 91, []),
      sym('reqAttack', 92, 1, 107, [['_attack', 106, 2]]),
      sym('respawn', 108, 1, 114, []),
      sym('onEnterSpace', 115, 1, 133, [['reqRadarPing', 129, 2], ['reqNpcScan', 132, 2]]),
      sym('reqRadarPing', 134, 1, 175, []),
      sym('reqNpcScan', 178, 1, 206, []),
      sym('_npcTarget', 207, 1, 213, []),
      sym('_npcInRange', 214, 1, 219, []),
      sym('reqTalkNpc', 220, 1, 239, [['_npcTarget', 228, 8], ['_npcInRange', 231, 9], ['reqWalkToNpc', 236, 3]]),
      sym('reqTakeNpcOffer', 240, 1, 254, [['_npcTarget', 247, 8], ['_npcInRange', 250, 9], ['reqWalkToNpc', 251, 3]]),
      sym('reqWalkToNpc', 255, 1, 274, [['_npcTarget', 262, 8], ['moveToPoint', 266, 2]]),
      sym('onNpcTalkReply', 275, 1, 285, []),
      sym('onNpcOfferReply', 286, 1, 296, []),
      sym('onQuestDeliver', 297, 1, 312, []),
      sym('useTalismanBlast', 313, 1, 331, [['entitiesInRange', 320, 11]]),
      sym('receiveDamage', 332, 1, 390, []),
      sym('onLeaveSpace', 391, 1, 397, []),
      sym('onMove', 398, 1, 407, []),
      sym('reqGoto', 408, 1, 428, [['moveToPoint', 424, 2]]),
      sym('onMoveOver', 429, 1, 435, []),
      sym('onMoveFailure', 436, 1, 442, []),
      sym('notifyMove', 443, 1, 446, [['onMove', 445, 2]]),
      sym('reqDaoProposal', 447, 1, 452, []),
      sym('reqSeizeBody', 453, 1, 458, []),
      sym('reqTradeInvite', 459, 1, 464, []),
      sym('mailGrantItems', 465, 1, 507, []),
      sym('mailTakeItems', 508, 1, 545, []),
      sym('containerTakeFromBag', 546, 1, 567, []),
      sym('containerGrantItems', 568, 1, 578, []),
      sym('containerSeedItems', 579, 1, 589, []),
      sym('equipSpendCost', 590, 1, 623, []),
      sym('equipGrantCost', 624, 1, 645, []),
      sym('equipSeedItems', 646, 1, 655, []),
      sym('mallBuy', 656, 1, 686, []),
      sym('mallSeedGold', 687, 1, 696, []),
      sym('castSkill', 697, 1, 772, [['_skillDeny', 705, 3], ['_skillDeny', 708, 3], ['_skillDeny', 714, 3], ['_skillDeny', 717, 3], ['entitiesInRange', 721, 25], ['_skillDeny', 724, 4], ['entitiesInRange', 729, 25], ['_skillDeny', 732, 4], ['_skillRelay', 743, 2], ['_skillRelay', 752, 3], ['_skillRelay', 763, 3], ['_skillRelay', 770, 3]]),
      sym('applyPassiveSkill', 773, 1, 784, []),
      sym('_skillDeny', 785, 1, 792, [['_skillRelay', 791, 2]]),
      sym('_skillRelay', 793, 1, 799, []),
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