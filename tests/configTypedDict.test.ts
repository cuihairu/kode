// KODE-CFG-TYPEDDICT pure-logic unit tests for TypedDict materialization: Excel-generated
// config dict literals (module-level GAME_* = {...} / {id: {...}} / [{...}]) -> named
// TypedDict declarations.
// prove-red anchors:
//   T1 scalar table (GAME_GLOBAL) -> fields + types read directly, no record layer;
//   T2 id->record table (GAME_ITEMS) -> cross-row field union into an Item TypedDict;
//   T3 list[record] table (GAME_MALL_GOODS) -> a MallGood TypedDict;
//   T4 names derive from the binding name (GAME_ITEMS->Item / GAME_MALL_GOODS->MallGood);
//   T5 switch off -> zero output / configDirGlobs miss -> zero output.

import { describe, expect, it } from 'vitest';
import {
  collectConfigTypedDicts,
  renderConfigTypedDictPyi,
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

  it('T5 开关关闭 → 零产出', () => {
    const out = collect(GAME_TABLES, { ...CONFIG_DATA_SETTINGS_DEFAULT, enabled: false });
    expect(out).toEqual([]);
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
});
