import { describe, expect, it } from 'vitest';
import { collectModuleDictRecords, moduleDictAnnotation } from '../src/backend/moduleDictTypedDicts';
import { legacyInferredMirrorPaths } from '../src/backend/managedDir';

// MODULE-DICT-TYPEDDICT-001 (user requirement, repeated 2026-12-25): a
// module-level dict binding derives its TypedDict from the literal AND the
// write sites — `X['k'] = v` / `.update({...})` / `setdefault` — for ANY .py
// source, not just config-dir files. Empty dicts (`= {}` / `= dict()`) filled
// by writes must materialize instead of staying dict[Any, Any].

const FILE = 'scripts/base/Avatar.py';

describe('collectModuleDictRecords 写入点推导', () => {
  it('空 dict + 下标写入 → 产出字段与类型(不限 config 目录)', () => {
    const text = [
      'GAME_GLOBAL = {}',
      '',
      'def init():',
      "    GAME_GLOBAL['attackCooldown'] = 1.5",
      "    GAME_GLOBAL['name'] = 'hero'",
      '    return GAME_GLOBAL'
    ].join('\n');
    const records = collectModuleDictRecords(text, FILE);
    const record = records.find(entry => entry.sourceVar === 'GAME_GLOBAL');
    expect(record).toBeDefined();
    expect(record!.kind).toBe('scalar');
    // scalar caches wrap every field NotRequired (shape not yet indexed anywhere)
    expect(record!.fields.find(field => field.name === 'attackCooldown')?.type).toBe('NotRequired[float]');
    expect(record!.fields.find(field => field.name === 'name')?.type).toBe('NotRequired[str]');
    expect(moduleDictAnnotation(record!)).toBe(record!.name);
  });

  it('= dict() 形态同样识别', () => {
    const text = [
      'FLAGS = dict()',
      '',
      'def init():',
      '    FLAGS["version"] = 1'
    ].join('\n');
    const record = collectModuleDictRecords(text, FILE).find(entry => entry.sourceVar === 'FLAGS');
    expect(record).toBeDefined();
    expect(record!.fields.find(field => field.name === 'version')?.type).toBe('NotRequired[int]');
  });

  it('update 字面量合入字段;动态键 → 索引表', () => {
    const text = [
      'FLAGS = {}',
      'INDEX = {}',
      '',
      'def init():',
      '    FLAGS.update({"count": 3})',
      '    for i in range(3):',
      '        INDEX[i] = {"price": 5}'
    ].join('\n');
    const records = collectModuleDictRecords(text, FILE);
    const flags = records.find(entry => entry.sourceVar === 'FLAGS');
    expect(flags?.fields.find(field => field.name === 'count')?.type).toBe('NotRequired[int]');
    const index = records.find(entry => entry.sourceVar === 'INDEX');
    expect(index?.kind).toBe('table');
    // `for i in range(3)` loop vars are outside the for-env inference (only
    // known-table .items()/.values() iteration feeds the key type) — honest Any.
    expect(moduleDictAnnotation(index!)).toBe('dict[Any, _KodeCache_INDEX]');
  });

  it('字面量绑定保留字面量推导;unsafe(脚本级重绑定)不产记录', () => {
    const literalOnly = collectModuleDictRecords(
      "GAME_ITEMS = {1: {'itemId': 1}}\n",
      FILE
    );
    expect(literalOnly.find(entry => entry.sourceVar === 'GAME_ITEMS')).toBeDefined();

    const rebound = collectModuleDictRecords(
      'CACHE = {}\nCACHE = load()\n',
      FILE
    );
    expect(rebound.find(entry => entry.sourceVar === 'CACHE')).toBeUndefined();
  });

  it('不安全(混入动态键) → 不产记录(诚实拒绝,不猜形状)', () => {
    const text = [
      'CACHE = {}',
      '',
      'def init(key):',
      '    CACHE["fixed"] = 1',
      '    CACHE[key] = 2'
    ].join('\n');
    const record = collectModuleDictRecords(text, FILE).find(entry => entry.sourceVar === 'CACHE');
    expect(record).toBeUndefined();
  });

  it('非空字面量 + 增量写入 → 字面量字段必选,写入点字段 NotRequired(seedLiterals)', () => {
    const text = [
      "CONFIG = {'PORT': 7000, 'NAME': 'test'}",
      '',
      'def init():',
      '    CONFIG["TIMEOUT"] = 30',
      '    CONFIG.update({"debug": True})'
    ].join('\n');
    const record = collectModuleDictRecords(text, FILE).find(entry => entry.sourceVar === 'CONFIG');
    expect(record).toBeDefined();
    expect(record!.kind).toBe('scalar');
    // literal identity preserved (name from the literal face, not _KodeCache_)
    expect(record!.name).not.toContain('_KodeCache_');
    expect(record!.fields.find(field => field.name === 'PORT')?.type).toBe('int');
    expect(record!.fields.find(field => field.name === 'NAME')?.type).toBe('str');
    expect(record!.fields.find(field => field.name === 'TIMEOUT')?.type).toBe('NotRequired[int]');
    expect(record!.fields.find(field => field.name === 'debug')?.type).toBe('NotRequired[bool]');
  });

  it('表形态字面量 + 下标行写入 → 字段并入行,keyType 保留', () => {
    const text = [
      "ITEMS = {1: {'name': 'herb', 'price': 5}, 2: {'name': 'sword', 'price': 200}}",
      '',
      'def init():',
      '    ITEMS[3] = {"name": "shield", "price": 80, "weight": 3}'
    ].join('\n');
    const record = collectModuleDictRecords(text, FILE).find(entry => entry.sourceVar === 'ITEMS');
    expect(record).toBeDefined();
    expect(record!.kind).toBe('table');
    expect(record!.keyType).toBe('int');
    expect(record!.fields.find(field => field.name === 'name')?.type).toBe('str');
    expect(record!.fields.find(field => field.name === 'price')?.type).toBe('int');
    expect(record!.fields.find(field => field.name === 'weight')?.type).toBe('NotRequired[int]');
  });

  it('字面量可选字段 + 同字段写入 → NotRequired 不进入 Union', () => {
    const text = [
      "ITEMS = {1: {'name': 'herb'}, 2: {'name': 'sword', 'price': 200}}",
      '',
      'def init():',
      '    ITEMS[3] = {"name": "shield", "price": 80}'
    ].join('\n');
    const record = collectModuleDictRecords(text, FILE).find(entry => entry.sourceVar === 'ITEMS');
    expect(record).toBeDefined();
    expect(record!.fields.find(field => field.name === 'price')?.type).toBe('NotRequired[int]');
    for (const field of record!.fields) {
      expect(field.type).not.toContain('Union[NotRequired[');
    }
  });

  it('seeded 标量混入动态键 → 增量丢弃,回退字面量记录(不猜形状)', () => {
    const text = [
      "CONFIG = {'PORT': 7000}",
      '',
      'def init(key):',
      '    CONFIG[key] = 1'
    ].join('\n');
    const record = collectModuleDictRecords(text, FILE).find(entry => entry.sourceVar === 'CONFIG');
    // the literal face still owns the record; enrichment is dropped honestly
    expect(record?.fields).toHaveLength(1);
    expect(record?.fields.find(field => field.name === 'PORT')?.type).toBe('int');
  });
});

describe('legacyInferredMirrorPaths 残留镜像清扫面 (RED-LINE-NO-USER-CODE-MIRROR)', () => {
  it('仅报告已存在的 <managedDir>/inferred 树', () => {
    const paths = legacyInferredMirrorPaths(
      ['/ws', '/other'],
      '.kbengine',
      candidate => candidate === '/ws/.kbengine/inferred'
    );
    expect(paths).toEqual(['/ws/.kbengine/inferred']);
  });

  it('不存在 → 空列表(只报告,不创建)', () => {
    expect(legacyInferredMirrorPaths(['/ws'], '.kbengine', () => false)).toEqual([]);
  });
});
