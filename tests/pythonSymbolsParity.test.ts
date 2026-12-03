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
      sym('__init__', 14, 1, 31, [['addTimer', 29, 2]]),
      sym('activityMultChanged', 31, 1, 41, []),
      sym('onTimer', 41, 1, 59, [['entitiesInRange', 48, 11], ['_attack', 57, 3]]),
      sym('_attack', 59, 1, 80, []),
      sym('reqAttack', 80, 1, 96, [['_attack', 94, 2]]),
      sym('respawn', 96, 1, 103, []),
      sym('onEnterSpace', 103, 1, 122, [['reqRadarPing', 117, 2], ['reqNpcScan', 120, 2]]),
      sym('reqRadarPing', 122, 1, 164, []),
      sym('reqNpcScan', 166, 1, 195, []),
      sym('_npcTarget', 195, 1, 202, []),
      sym('_npcInRange', 202, 1, 208, []),
      sym('reqTalkNpc', 208, 1, 228, [['_npcTarget', 216, 8], ['_npcInRange', 219, 9], ['reqWalkToNpc', 224, 3]]),
      sym('reqTakeNpcOffer', 228, 1, 243, [['_npcTarget', 235, 8], ['_npcInRange', 238, 9], ['reqWalkToNpc', 239, 3]]),
      sym('reqWalkToNpc', 243, 1, 263, [['_npcTarget', 250, 8], ['moveToPoint', 254, 2]]),
      sym('onNpcTalkReply', 263, 1, 274, []),
      sym('onNpcOfferReply', 274, 1, 285, []),
      sym('onQuestDeliver', 285, 1, 301, []),
      sym('useTalismanBlast', 301, 1, 320, [['entitiesInRange', 308, 11]]),
      sym('receiveDamage', 320, 1, 379, []),
      sym('onLeaveSpace', 379, 1, 386, []),
      sym('onMove', 386, 1, 396, []),
      sym('reqGoto', 396, 1, 417, [['moveToPoint', 412, 2]]),
      sym('onMoveOver', 417, 1, 424, []),
      sym('onMoveFailure', 424, 1, 431, []),
      sym('notifyMove', 431, 1, 435, [['onMove', 433, 2]]),
      sym('reqDaoProposal', 435, 1, 441, []),
      sym('reqSeizeBody', 441, 1, 447, []),
      sym('reqTradeInvite', 447, 1, 453, []),
      sym('mailGrantItems', 453, 1, 496, []),
      sym('mailTakeItems', 496, 1, 534, []),
      sym('containerTakeFromBag', 534, 1, 556, []),
      sym('containerGrantItems', 556, 1, 567, []),
      sym('containerSeedItems', 567, 1, 578, []),
      sym('castSkill', 578, 1, 654, [['_skillDeny', 586, 3], ['_skillDeny', 589, 3], ['_skillDeny', 595, 3], ['_skillDeny', 598, 3], ['entitiesInRange', 602, 25], ['_skillDeny', 605, 4], ['entitiesInRange', 610, 25], ['_skillDeny', 613, 4], ['_skillRelay', 624, 2], ['_skillRelay', 633, 3], ['_skillRelay', 644, 3], ['_skillRelay', 651, 3]]),
      sym('applyPassiveSkill', 654, 1, 666, []),
      sym('_skillDeny', 666, 1, 674, [['_skillRelay', 672, 2]]),
      sym('_skillRelay', 674, 1, 681, []),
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