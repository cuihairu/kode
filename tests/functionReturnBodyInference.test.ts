import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEMO_ASSETS_ROOT } from './helpers/demoAssets';
import { describe, expect, it } from 'vitest';
import {
  collectReturnSites,
  indexDefMethodBodies,
  inferDefReturnFromBody
} from '../src/backend/functionReturnBodyInference';

// DEF-RETURN-BODY (task #75, 2026-12-11): infer return type from function body
// `return` expressions when def has no `->` annotation. Acceptance, 7 shapes:
// ① return self.x.get(k) -> T | None (TYP-DICTGET chain)
// ② list comprehension -> list[element]
// ③ multi-return union (T | None)
// ④ result = [] + result.append(T) -> list[T]
// ⑤ return level, exp -> (int, int)
// ⑥ return int + int -> int
// ⑦ parameter mainData["x"] / mainData.get("index", 0) reverse-infers a dict shape

const DEF_PROPERTIES: Record<string, { typeName: string | null; line: number; defFile: string; runtimeTypeName?: string }> = {
  equipPlusList: { typeName: 'ITEM_INFO_LIST', line: 12, defFile: '/ws/scripts/entity_defs/Avatar.def', runtimeTypeName: 'TItemInfoList' },
  funnel_list: { typeName: 'FUNNEL_LIST', line: 19, defFile: '/ws/scripts/entity_defs/Hero.def' },
  single_attr: { typeName: 'int', line: 16, defFile: '/ws/scripts/entity_defs/Hero.def' }
};

const locator = async (fullPath: string) =>
  DEF_PROPERTIES[fullPath] ?? null;

it('indexes methods once without mixing duplicate names, bare returns or unrelated bodies', async () => {
  const infer = indexDefMethodBodies([
    'class A:', '    def same(self): return', '    def count(self): return 1',
    '    def stop(self): return', 'class B:', '    def same(self): return 2'
  ]);
  expect(await infer('same', locator, annotate)).toBeNull();
  expect(await infer('count', locator, annotate)).toMatchObject({ annotation: 'int', returnLines: [2] });
  expect(await infer('stop', locator, annotate)).toMatchObject({ annotation: 'None', returnLines: [3] });
});

it.each([
  ['skills', 'skill_damage', 'int'],
  ['skills', 'is_learned', 'bool'],
  ['achievements', 'unlocked', 'list[int]'],
  ['mail', 'attachments_of_rows', 'list[tuple[int, int]]']
])('infers demo %s.%s', async (file, name, expected) => {
  const lines = readFileSync(join(DEMO_ASSETS_ROOT, 'scripts/common', file + '.py'), 'utf8').split(/\r?\n/);
  expect((await inferDefReturnFromBody(lines, name, locator, annotate))?.annotation).toBe(expected);
});

const TYPES: Record<string, { annotation: string; reason: string | null }> = {
  ITEM_INFO_LIST: { annotation: 'ITEM_INFO_LIST', reason: null },
  FUNNEL_LIST: { annotation: 'FUNNEL_LIST', reason: null },
  int: { annotation: 'int', reason: null }
};

const annotate = (raw: string): { annotation: string; reason: string | null } =>
  TYPES[raw] ?? { annotation: 'Any', reason: `类型 ${raw} 未解析,回退 Any` };

const DICT_VALUES: Record<string, string> = {
  ITEM_INFO_LIST: 'TItemInfo',
  FUNNEL_LIST: 'FUNNEL'
};

const DICT_FIELDS: Record<string, Record<string, string>> = {
  ITEM_INFO_LIST: { uuid: 'TItemInfo' },
  FUNNEL_LIST: { funnelId: 'int' }
};

const dictValue = (annotation: string, keyLiteral?: string | null): string | null => {
  if (keyLiteral != null) {
    const fieldType = DICT_FIELDS[annotation]?.[keyLiteral];
    if (fieldType !== undefined) {
      return fieldType;
    }
  }
  return DICT_VALUES[annotation] ?? null;
};

const infer = (lines: string[], methodName: string) =>
  inferDefReturnFromBody(lines, methodName, locator, annotate, dictValue);

describe('collectReturnSites', () => {
  it('收集函数体 return(跳过嵌套 def)', () => {
    const sites = collectReturnSites([
      'def f(self):',
      '    if x:',
      '        return 1',
      '    def inner():',
      '        return 2',
      '    return 3'
    ], 'f');
    expect(sites.map(s => s.expr)).toEqual(['1', '3']);
  });

  it('裸 return / return None / 多行表达式', () => {
    const sites = collectReturnSites([
      'def f(self):',
      '    return',
      'def g(self):',
      '    return None',
      'def h(self):',
      '    return (',
      '        self.a,',
      '        self.b,',
      '    )'
    ], 'h');
    expect(sites).toHaveLength(1);
    expect(sites[0].expr).toContain('self.a');
  });
});

describe('DEF-RETURN-BODY 函数体返回类型推导', () => {
  it('① return self.equipPlusList.get(uuid) → TItemInfo | None', async () => {
    const result = await infer([
      'def getEquipePlusByUUID(self, uuid):',
      '    return self.equipPlusList.get(uuid)'
    ], 'getEquipePlusByUUID');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('TItemInfo | None');
  });

  it('② 列表推导式 return [x for x in self.equipPlusList.values()] → list[TItemInfo]', async () => {
    const result = await infer([
      'def getWearEquipPlusList(self):',
      '    return [equipInfo for equipInfo in self.equipPlusList.values() if equipInfo.isWear()]'
    ], 'getWearEquipPlusList');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('list[TItemInfo]');
  });

  it('③ 多 return 并集(for 目标接力 + return None)→ TItemInfo | None', async () => {
    const result = await infer([
      'def findEquip(self, uuid):',
      '    for equipInfo in self.equipPlusList.values():',
      '        if equipInfo.match(uuid):',
      '            return equipInfo',
      '    return None'
    ], 'findEquip');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('TItemInfo | None');
  });

  it('④ result = [] + result.append(T) + return result → list[T]', async () => {
    const result = await infer([
      'def collect(self):',
      '    result = []',
      '    for equipInfo in self.equipPlusList.values():',
      '        result.append(equipInfo)',
      '    return result'
    ], 'collect');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('list[TItemInfo]');
  });

  it('⑤ return level, exp(两个已知 int)→ (int, int)', async () => {
    const result = await infer([
      'def getLevelExp(self):',
      '    level = self.single_attr',
      '    exp = self.single_attr',
      '    return level, exp'
    ], 'getLevelExp');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('tuple[int, int]');
  });

  it('⑥ return int + int → int', async () => {
    const result = await infer([
      'def getSum(self):',
      '    level = self.single_attr',
      '    exp = self.single_attr',
      '    return level + exp'
    ], 'getSum');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('int');
  });

  it('⑦ return None 单臂 → None', async () => {
    const result = await infer([
      'def empty(self):',
      '    return None'
    ], 'empty');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('None');
  });

  it('一臂解析失败 → 整链诚实 null(不部分并集)', async () => {
    const result = await infer([
      'def mixed(self, flag):',
      '    if flag:',
      '        return self.single_attr',
      '    return unknown_expr_here'
    ], 'mixed');
    expect(result).toBeNull();
  });

  it('无 return → null', async () => {
    const result = await infer([
      'def noop(self):',
      '    pass'
    ], 'noop');
    expect(result).toBeNull();
  });

  it('float + int → float', async () => {
    const result = await infer([
      'def f(self):',
      '    a = self.single_attr',
      '    b = self.single_attr',
      '    return a * 1.0 + b'
    ], 'f');
    expect(result?.annotation).toBe('float');
  });

  it('⑦ return mainData.get("index", 0) → int (literal default reverse-infers dict shape)', async () => {
    const result = await infer([
      'def f(self, mainData):',
      '    return mainData.get("index", 0)'
    ], 'f');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('int');
  });

  it('⑦ return mainData["index"] with prior .get(k, default) evidence → int', async () => {
    const result = await infer([
      'def f(self, mainData):',
      '    idx = mainData.get("index", 0)',
      '    return mainData["index"]'
    ], 'f');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('int');
  });

  it('⑦ return mainData["name"] with write evidence mainData["name"] = "x" → str', async () => {
    const result = await infer([
      'def f(self, mainData):',
      '    mainData["name"] = "x"',
      '    return mainData["name"]'
    ], 'f');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('str');
  });

  it('⑦ .get without default with key evidence → int | None', async () => {
    const result = await infer([
      'def f(self, mainData):',
      '    mainData["index"] = 5',
      '    return mainData.get("index")'
    ], 'f');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('int | None');
  });

  it('⑦ .get with default after write evidence → field type (no None tail)', async () => {
    const result = await infer([
      'def f(self, mainData):',
      '    mainData["index"] = 5',
      '    return mainData.get("index", 0)'
    ], 'f');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('int');
  });

  it('⑦ unknown key falls back to value union (get with default)', async () => {
    const result = await infer([
      'def f(self, mainData):',
      '    mainData["index"] = 5',
      '    return mainData.get("other", 0)'
    ], 'f');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('int');
  });

  it('⑦ return mainData["xxx"] with no type evidence → honest null', async () => {
    const result = await infer([
      'def f(self, mainData):',
      '    return mainData["xxx"]'
    ], 'f');
    expect(result).toBeNull();
  });

  it('⑦ a local assignment wins over param reverse-inference (chain first)', async () => {
    const result = await infer([
      'def f(self, mainData):',
      '    mainData = self.funnel_list',
      '    return mainData.get(id)'
    ], 'f');
    // TYP-DICTGET contract: no runtimeTypeName on funnel_list → bare value union
    // (the "key may be missing" honesty lives in `reason`, matching the existing tests)
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('FUNNEL');
  });
});

describe('Python container return types', () => {
  it.each([
    ['[1, 2]', 'list[int]'],
    ['[]', 'list[Any]'],
    ['[1, "a"]', 'list[int | str]'],
    ['[[1], [2]]', 'list[list[int]]'],
    ['{"id": 1}', 'dict[str, int]'],
    ['{1, 2}', 'set[int]'],
    ['(1,)', 'tuple[int]'],
    ['1, "x"', 'tuple[int, str]'],
    ['[str(i) for i in range(3)]', 'list[str]'],
    ['[i.name for i in [1, 2]]', 'list[Any]'],
    ['{i: str(i) for i in [1, 2]}', 'dict[int, str]'],
    ['list(zip([1], ["a"]))', 'list[tuple[int, str]]'],
    ['sorted([3, 2])', 'list[int]'],
    ['list()', 'list[Any]'],
    ['1 / 2', 'float']
  ])('infers %s', async (expr, expected) => {
    expect((await infer(['def f():', '    return ' + expr], 'f'))?.annotation).toBe(expected);
  });

  it('combines list mutations and respects reassignment and nested scope', async () => {
    const result = await infer([
      'def f():', '    ids = ["old"]', '    ids = [1]', '    ids.extend([2])',
      '    def nested():', '        ids.append(False)', '    ids.insert(0, 3.5)', '    return ids'
    ], 'f');
    expect(result?.annotation).toBe('list[int | float]');
  });

  it('merges branch assignments, honors later overwrites, and keeps uninitialized paths unknown', async () => {
    expect((await infer([
      'def f(flag):', '    if flag:', '        value = 1', '    else:', '        value = "text"', '    return value'
    ], 'f'))?.annotation).toBe('int | str');
    expect((await infer([
      'def f(flag):', '    value = 1', '    if flag:', '        value = "text"', '    else:', '        value = False', '    value = 2', '    return value'
    ], 'f'))?.annotation).toBe('int');
    expect((await infer([
      'def f(flag):', '    items = []', '    if flag:', '        items.append(1)', '    return items'
    ], 'f'))?.annotation).toBe('list[int]');
    expect(await infer([
      'def f(flag):', '    if flag:', '        value = 1', '    return value'
    ], 'f')).toBeNull();
  });

  it('resolves a same-class call and an annotated parameter', async () => {
    const result = await infer([
      'class Other:', '    def source(self): return [False]',
      'class Demo:', '    def source(self): return [1]', '    def f(self): return self.source()'
    ], 'f');
    expect(result?.annotation).toBe('list[int]');
    expect((await infer(['def f(items: list[str]): return items'], 'f'))?.annotation).toBe('list[str]');
  });

  it('handles mutual recursion and reachable fallthrough', async () => {
    expect(await infer(['def f(): return g()', 'def g(): return f()'], 'f')).toBeNull();
    expect((await infer(['def f(x):', '    if x: return [1]'], 'f'))?.annotation).toBe('list[int] | None');
  });
});
