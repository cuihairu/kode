// KODE-CFG-TYPEDDICT pure-logic unit tests for TypedDict materialization: Excel-generated
// config dict literals (module-level GAME_* = {...} / {id: {...}} / [{...}]) -> named
// TypedDict declarations.
// prove-red anchors:
//   T1 scalar table (GAME_GLOBAL) -> fields + types read directly, no record layer;
//   T2 id->record table (GAME_ITEMS) -> cross-row field union into an Item TypedDict;
//   T3 list[record] table (GAME_MALL_GOODS) -> a MallGood TypedDict;
//   T4 names derive from the binding name (GAME_ITEMS->Item / GAME_MALL_GOODS->MallGood);
//   T5 diagnostics switch off does not disable independent stub collection / configDirGlobs miss -> zero output.

import { describe, expect, it } from 'vitest';
import {
  collectConfigTypedDicts,
  renderConfigTypedDictPyi,
  renderConfigShadowPyi,
  fileToImportModule,
  bindingToTypeName
} from '../src/backend/configTypedDict';
import { CONFIG_DATA_SETTINGS_DEFAULT } from '../src/configDataMutation';

const GAME_TABLES = `# -*- coding: utf-8 -*-
GAME_GLOBAL = {
    'attackCooldown': 1.5,
    'attackRange': 3.5,
    'avatarDamage': 15,
    'dropItemCount': 1,
    'levelUpStep': 50,
    'respawnDelay': 5,
}

GAME_ITEMS = {
    1: {'itemId': 1, 'name': 'monsterMaterial', 'quality': 1, 'stackMax': 99, 'price': 5},
    2: {'itemId': 2, 'name': 'herb', 'quality': 1, 'stackMax': 99, 'price': 8},
    100: {'itemId': 100, 'name': 'sword', 'quality': 3, 'stackMax': 1, 'price': 200},
}

GAME_MONSTERS = {
    1001: {'monsterId': 1001, 'name': 'wildBoar', 'level': 1, 'hp': 60, 'attack': 6, 'defense': 2, 'goldReward': 10, 'xpReward': 30},
    1002: {'monsterId': 1002, 'name': 'grayWolf', 'level': 2, 'hp': 90, 'attack': 9, 'defense': 3, 'goldReward': 14, 'xpReward': 42},
}

GAME_MALL_GOODS = [
    {'goodsId': 1, 'itemId': 10, 'price': 10, 'currency': 'gold', 'sort': 1},
    {'goodsId': 2, 'itemId': 11, 'price': 10, 'currency': 'gold', 'sort': 2},
]
`;

const CONFIG_FILE = 'scripts/data/config/GameTables.py';

describe('bindingToTypeName (T4)', () => {
  it('GAME_ITEMS → Item (去前缀 + 单数化)', () => {
    expect(bindingToTypeName('GAME_ITEMS')).toBe('Item');
  });
  it('GAME_MALL_GOODS → MallGood', () => {
    expect(bindingToTypeName('GAME_MALL_GOODS')).toBe('MallGood');
  });
  it('GAME_MONSTERS → Monster', () => {
    expect(bindingToTypeName('GAME_MONSTERS')).toBe('Monster');
  });
  it('GAME_GLOBAL → Global (末尾 s 无,不误伤)', () => {
    expect(bindingToTypeName('GAME_GLOBAL')).toBe('Global');
  });
});

describe('collectConfigTypedDicts', () => {
  function collect(text: string, settings = CONFIG_DATA_SETTINGS_DEFAULT) {
    return collectConfigTypedDicts([{ file: CONFIG_FILE, text }], settings);
  }

  it('T1 纯标量表 GAME_GLOBAL → scalar TypedDict,字段类型直读', () => {
    const tds = collect(GAME_TABLES);
    const global = tds.find(td => td.sourceVar === 'GAME_GLOBAL');
    expect(global).toBeDefined();
    expect(global!.kind).toBe('scalar');
    expect(global!.name).toBe('Global');
    const byName = Object.fromEntries(global!.fields.map(f => [f.name, f.type]));
    expect(byName['attackCooldown']).toBe('float');
    expect(byName['avatarDamage']).toBe('int');
    expect(byName['levelUpStep']).toBe('int');
  });

  it('T2 id→record 表 GAME_ITEMS → table TypedDict,跨行字段并集', () => {
    const tds = collect(GAME_TABLES);
    const items = tds.find(td => td.sourceVar === 'GAME_ITEMS');
    expect(items).toBeDefined();
    expect(items!.kind).toBe('table');
    expect(items!.name).toBe('Item');
    const names = items!.fields.map(f => f.name);
    expect(names).toEqual(['itemId', 'name', 'quality', 'stackMax', 'price']);
    const byName = Object.fromEntries(items!.fields.map(f => [f.name, f.type]));
    expect(byName['itemId']).toBe('int');
    expect(byName['name']).toBe('str');
  });

  it('T3 list[record] 表 GAME_MALL_GOODS → record-list TypedDict', () => {
    const tds = collect(GAME_TABLES);
    const mall = tds.find(td => td.sourceVar === 'GAME_MALL_GOODS');
    expect(mall).toBeDefined();
    expect(mall!.kind).toBe('record-list');
    expect(mall!.name).toBe('MallGood');
    const names = mall!.fields.map(f => f.name);
    expect(names).toEqual(['goodsId', 'itemId', 'price', 'currency', 'sort']);
    const byName = Object.fromEntries(mall!.fields.map(f => [f.name, f.type]));
    expect(byName['goodsId']).toBe('int');
    expect(byName['currency']).toBe('str');
  });

  it('T4 monsters 表跨行字段并集出 monsterId/name/.../xpReward', () => {
    const tds = collect(GAME_TABLES);
    const monsters = tds.find(td => td.sourceVar === 'GAME_MONSTERS');
    expect(monsters).toBeDefined();
    const names = monsters!.fields.map(f => f.name);
    expect(names).toContain('monsterId');
    expect(names).toContain('xpReward');
  });

  it('T5 配置诊断开关关闭不阻止独立的桩收集', () => {
    const out = collect(GAME_TABLES, { ...CONFIG_DATA_SETTINGS_DEFAULT, enabled: false });
    expect(out.map(item => item.sourceVar)).toEqual([
      'GAME_GLOBAL',
      'GAME_ITEMS',
      'GAME_MONSTERS',
      'GAME_MALL_GOODS'
    ]);
  });

  it('T5b configDirGlobs 不命中 → 零产出', () => {
    const out = collectConfigTypedDicts(
      [{ file: 'scripts/base/Avatar.py', text: GAME_TABLES }],
      CONFIG_DATA_SETTINGS_DEFAULT
    );
    expect(out).toEqual([]);
  });

  it('非 dict/list 绑定量(NAME = 5)→ 零产出', () => {
    const out = collect('LEVEL = 5\nOTHER = some_func()\n');
    expect(out).toEqual([]);
  });
});

describe('renderConfigTypedDictPyi', () => {
  it('渲染出 TypedDict 声明 + 表绑定别名', () => {
    const tds = collectConfigTypedDicts([{ file: CONFIG_FILE, text: GAME_TABLES }], CONFIG_DATA_SETTINGS_DEFAULT);
    const pyi = renderConfigTypedDictPyi(tds);
    expect(pyi).toContain('from typing import TypedDict');
    expect(pyi).toContain('class Global(TypedDict):');
    expect(pyi).toContain('    attackCooldown: float');
    expect(pyi).toContain('class Item(TypedDict):');
    expect(pyi).toContain('    itemId: int');
    expect(pyi).toContain('GAME_ITEMS: dict[int, Item]');
    expect(pyi).toContain('class MallGood(TypedDict):');
    expect(pyi).toContain('GAME_MALL_GOODS: list[MallGood]');
  });

  it('空集合 → 空串(无可落盘物)', () => {
    expect(renderConfigTypedDictPyi([])).toBe('');
  });
});

describe('fileToImportModule', () => {
  it('工作区相对路径 → 点分模块名', () => {
    expect(fileToImportModule('scripts/data/config/GameTables.py')).toBe('scripts.data.config.GameTables');
  });
  it('已无 .py 后缀的路径原样点分', () => {
    expect(fileToImportModule('scripts/config/GameTables')).toBe('scripts.config.GameTables');
  });
});

describe('renderConfigShadowPyi(同目录影子桩)', () => {
  const shadow = (text: string, file = CONFIG_FILE): string =>
    renderConfigShadowPyi(collectConfigTypedDicts([{ file, text }], CONFIG_DATA_SETTINGS_DEFAULT), text);

  it('table / record-list 绑定的字面量被声明类型替换(消费面的全部意义)', () => {
    const pyi = shadow(GAME_TABLES);
    expect(pyi).toContain('GAME_ITEMS: dict[int, Item]');
    expect(pyi).not.toContain('GAME_ITEMS = {');
    expect(pyi).toContain('GAME_MONSTERS: dict[int, Monster]');
    expect(pyi).toContain('GAME_MALL_GOODS: list[MallGood]');
    expect(pyi).not.toContain('GAME_MALL_GOODS = [');
  });

  it('scalar 表也替换为声明类型(裸字面量会被推成 dict[str, Unknown])', () => {
    const pyi = shadow(GAME_TABLES);
    expect(pyi).toContain('GAME_GLOBAL: Global');
    expect(pyi).not.toContain('GAME_GLOBAL = {');
    expect(pyi).toContain('class Global(TypedDict):');
    expect(pyi).toContain('    attackCooldown: float');
  });

  it('import 改写为 as 再导出;__future__ 保持原样', () => {
    const text = 'from __future__ import annotations\nimport math\nfrom math import pi\nGAME_XP = {1: {\'xp\' : 10}}\n';
    const pyi = shadow(text, 'scripts/config/X.py');
    expect(pyi).toContain('from __future__ import annotations');
    expect(pyi).toContain('import math as math');
    expect(pyi).toContain('from math import pi as pi');
    expect(pyi).toContain('GAME_XP: dict[int, Xp]');
  });

  it('追加段置于源码之后,绑定声明在前(future/编码 cookie 位不破坏)', () => {
    const pyi = shadow(GAME_TABLES);
    // CFG-SHADOW-PYI-STUBPATH: the shadow is a pure interface projection —
    // the source's comments (coding cookie) are dropped, bindings lead
    expect(pyi.split('\n')[0]).not.toBe('');
    expect(pyi.indexOf('from typing import TypedDict')).toBeGreaterThan(pyi.indexOf('GAME_ITEMS: dict[int, Item]'));
    expect(pyi).toContain('class Item(TypedDict):');
    expect(pyi).toContain('    itemId: int');
    expect(pyi).toContain('class Global(TypedDict):');
  });

  it('纯接口投影:签名保留,体/注释/其他语句丢弃(RED-LINE-NO-USER-CODE-MIRROR)', () => {
    const text = 'GAME_ITEMS = {1: {\'itemId\' : 1}}\nMAX = 99\n\ndef reload() -> int:\n    return 1\n\nclass Cfg:\n    pass\n';
    const pyi = shadow(text, 'scripts/config/X.py');
    expect(pyi).not.toContain('MAX = 99');
    expect(pyi).toContain('def reload() -> int: ...');
    expect(pyi).not.toContain('return 1');
    expect(pyi).toContain('class Cfg:');
    expect(pyi).not.toContain('pass');
  });

  it('无 TypedDict → 空串(不落盘)', () => {
    expect(shadow('MAX = 1\n')).toBe('');
  });
});

describe('config literal inference regressions', () => {
  const render = (text: string) => renderConfigShadowPyi(
    collectConfigTypedDicts([{ file: 'scripts/data/config/Test.py', text }], CONFIG_DATA_SETTINGS_DEFAULT), text
  );

  it('keeps Windows offsets and ignores braces inside strings', () => {
    const text = "# header\n".repeat(20) + "GAME_ITEMS = {1: {'label': '}', 'count': 2}}\n";
    expect(render(text.replace(/\n/g, '\r\n'))).toEqual(render(text));
    expect(render(text)).toContain('count: int');
  });

  it('merges row types, key types and missing fields', () => {
    const stub = render("GAME_ITEMS = {'a': {'price': 1, 'tags': [1]}, 'b': {'price': 'free'}}");
    expect(stub).toContain('GAME_ITEMS: dict[str, Item]');
    expect(stub).toContain('price: Union[int, str]');
    expect(stub).toContain('tags: NotRequired[list[int]]');
    expect(stub).toContain('import NotRequired');
  });

  it('retains outer fields and nested record lists', () => {
    const stub = render("GAME_GLOBAL = {'level': 1, 'bonus': {'xp': 5}, 'rewards': [{'count': 1}]}");
    for (const part of ['GAME_GLOBAL: Global', 'level: int', 'bonus: GlobalBonus', 'xp: int',
      'rewards: list[GlobalRewardElement]', 'count: int']) {
      expect(stub).toContain(part);
    }
  });

  it('escapes keyword fields, imports Any and disambiguates names', () => {
    const stub = render("GAME_ITEMS = {1: {'class': 3, 'tags': []}}\nGAME_ITEM = {'name': 'a'}");
    expect(stub).toContain('"class": int');
    expect(stub).toContain('from typing import TypedDict, Any');
    expect(stub).toContain('GAME_ITEM: Item2');
    expect(stub).toContain('class Item2(TypedDict):');
  });
});
