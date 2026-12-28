import { describe, expect, it } from 'vitest';
import { configKey, solveConfigFlow, type ConfigFlowSnapshot } from '../src/backend/configFlow';
import { collectConfigTypedDicts } from '../src/backend/configTypedDict';
import { CONFIG_DATA_SETTINGS_DEFAULT } from '../src/configDataMutation';

const dir = 'scripts/data/config/';
const file = dir + '__init__.py';
const root = '/ws';
const table = 'ITEMS = {1: {"price": 100, "name": "hat"}, 2: {"name": "book"}}';
const start = 'from .rows import ITEMS\n';
function run(text: string, extra: Record<string, string> = {}, previous?: ConfigFlowSnapshot) {
  const sources = new Map([[file, text], [dir + 'rows.py', table], ...Object.entries(extra)]);
  const records = collectConfigTypedDicts([...sources].map(([file, text]) => ({ file, text })), CONFIG_DATA_SETTINGS_DEFAULT);
  return solveConfigFlow(root, sources, records, previous);
}

describe('config flow', () => {
  it('propagates through helper arguments, helper returns and secondary indexes in either order', async () => {
    const blocks = [
      'def find(key): return SECOND[key]',
      'def relay(k, row): save(k, row)',
      'def save(k, row): FIRST[k] = row',
      'def fetch(k): return FIRST[k]',
      'def load():\n    for k, row in ITEMS.items():\n        relay(k, row)\n        SECOND[k] = fetch(k)'
    ];
    for (const list of [blocks, [...blocks].reverse()]) {
      const result = await run(start + 'FIRST = {}\nSECOND = {}\n' + list.join('\n'));
      const a = result.annotations.get(file)!;
      expect(a.bindings).toEqual(['FIRST: dict[int, _Kode_rows_Item]', 'SECOND: dict[int, _Kode_rows_Item]']);
      expect(a.signatures.get('find')).toEqual({ params: [['key', 'int']], ret: '_Kode_rows_Item' });
      expect(a.signatures.get('save')?.params).toEqual([['k', 'int'], ['row', '_Kode_rows_Item']]);
      const key = (name: string) => configKey(root, file, name);
      expect(result.graph.dependenciesOf(key('FIRST'))).toContainEqual(key('save'));
      expect(result.graph.dependentsOf(key('relay'))).toContainEqual(key('save'));
      expect(result.graph.dependenciesOf(key('find'))).toContainEqual(key('SECOND'));
      expect(result.graph.dependentsOf(key('FIRST'), true)).toContainEqual(key('find'));
      expect(result.rounds).toBeLessThan(12);
    }
  });

  it('keeps typed aliases, direct iteration, optional fields and defaults', async () => {
    const a = (await run(start + [
      'A = {}', 'B = {}', 'C = {}', 'D = {}', 'E = {}',
      'def load():',
      '    src = ITEMS',
      '    for k in src.keys():',
      '        row = src[k]',
      '        A[k] = row.get("price")',
      '        B[k] = row.get("price", 1)',
      '        C[k] = row.get("price", "absent")',
      '        D[k] = row.get("name", 0)',
      '    E.update(src)',
      '    E[42] = 0'
    ].join('\n'))).annotations.get(file)!;
    expect(a.bindings).toEqual(['A: dict[int, Optional[int]]', 'B: dict[int, int]',
      'C: dict[int, Union[int, str]]', 'D: dict[int, str]', 'E: dict[int, Union[_Kode_rows_Item, int]]']);
  });

  it('respects local shadowing, reassignment and explicit Any', async () => {
    const a = (await run(start + [
      'INDEX = {}', 'LOCAL = {}', 'OTHER = {}',
      'def save(k: Any, row: Any): INDEX[k] = row',
      'def load():',
      '    LOCAL = {}',
      '    for k, row in ITEMS.items():',
      '        save(k, row)',
      '        LOCAL[k] = row',
      '    src = ITEMS',
      '    src = unknown()',
      '    for k, row in src.items(): OTHER[k] = row'
    ].join('\n'))).annotations.get(file)!;
    expect(a.bindings).toEqual(['INDEX: dict[Any, Any]', 'OTHER: dict[Any, Any]']);
    expect(a.unresolved).toContain('LOCAL(no-write)');
    expect(a.unresolved).toContain('OTHER(unknown-key)');
    expect(a.unresolved).toContain('OTHER(unknown-value)');
  });

  it('merges alternate row writes independently of order', async () => {
    const first = '{"price": 5, "stock": 1}';
    const second = '{"price": "unknown"}';
    for (const [left, right] of [[first, second], [second, first]]) {
      const a = (await run('X = {}\ndef put(k: int):\n    if k:\n        X[k] = ' + left +
        '\n    else:\n        X[k] = ' + right)).annotations.get(file)!;
      expect(a.classes).toContain('    price: Union[int, str]');
      expect(a.classes).toContain('    stock: NotRequired[int]');
    }
  });

  it('invalidates type changes and removed edges, not value edits or unrelated modules', async () => {
    const unrelated = dir + 'other.py';
    const others = { [unrelated]: 'def ok(): return True' };
    const body = start + 'X = {}\ndef load():\n    for k, row in ITEMS.items(): X[k] = row["price"]\ndef get(k): return X[k]';
    const embedded = table + '\ndef get(k): return ITEMS[k]';
    const initial = await run(embedded);
    expect((await run(embedded.replace('100', '200'), {}, initial)).rounds).toBe(0);
    const cold = await run(body, others);
    const same = await run(body, { ...others, [dir+'rows.py']: table.replace('100', '200') }, cold);
    expect(same.rounds).toBe(0);
    const changed = await run(body, { ...others, [dir+'rows.py']: table.replace('100', '"200"') }, same);
    expect([...changed.recomputed]).toEqual([file]);
    expect(changed.annotations.get(file)?.signatures.get('get')?.ret).toBe('str');
    const removed = await run(body.replace('X[k] = row["price"]', 'pass'), others, changed);
    expect(removed.annotations.get(file)?.bindings).toEqual([]);
    expect(removed.graph.dependenciesOf(configKey(root,file,'X'))).not.toContainEqual(configKey(root,file,'load'));
  });

  it('converges seeded cycles, diagnoses missing evidence and enforces limits', async () => {
    const seeded = 'A = {}\nB = {}\ndef load():\n    A[1] = 5\n    A[2] = B[1]\n    B[1] = A[1]';
    const snapshot = await run(seeded);
    expect(snapshot.annotations.get(file)?.bindings).toEqual(['A: dict[int, int]', 'B: dict[int, int]']);
    const unknown = await run('def loop(): return loop()');
    expect(unknown.issues.join()).toContain('unseeded-cycle');
    const noSeed = await run('A = {}\nB = {}\ndef init():\n    A[1] = B[1]\n    B[1] = A[1]');
    expect(noSeed.issues.join()).toContain('A(unseeded-cycle)');
    const source = new Map([[file,seeded]]);
    await expect(solveConfigFlow(root,source,[],undefined,{maxRounds:1})).rejects.toThrow('round-limit');
    await expect(solveConfigFlow(root,source,[],undefined,{timeoutMs:0})).rejects.toThrow('timeout');
    await expect(solveConfigFlow(root,source,[],undefined,{cancelled:()=>true})).rejects.toThrow('cancelled');
  });

  it('resolves imported helpers and cache reads across a cycle without leaking to a sibling root', async () => {
    const other = dir + 'index.py';
    const foreign = 'other/' + other;
    const result = await run(start + [
      'from .index import save as store, lookup as find, CACHE as OTHER',
      'def load():',
      '    for k, row in ITEMS.items(): store(k, row)',
      'def get(k): return find(k)',
      'def direct(k): return OTHER[k]'
    ].join('\n'), {
      [other]: 'from . import rows\nCACHE = {}\ndef save(k,row): CACHE[k] = row\ndef lookup(k): return CACHE[k]',
      [foreign]: 'CACHE = {}\ndef save(): CACHE[1] = "other"'
    });
    expect(result.annotations.get(other)?.bindings).toEqual(['CACHE: dict[int, _Kode_rows_Item]']);
    expect(result.annotations.get(file)?.signatures.get('get')?.ret).toBe('_Kode_rows_Item');
    expect(result.annotations.get(file)?.signatures.get('direct')?.ret).toBe('_Kode_rows_Item');
    expect(result.annotations.get(foreign)?.bindings).toEqual(['CACHE: dict[int, str]']);
  });

  it('joins local rows across branches and keeps conflicting types stable', async () => {
    const a = (await run([
      'X = {}', 'def put(k: int):', '    if k:',
      '        row = {"price": 1, "name": "test"}',
      '    else:', '        row = {"price": "free"}', '    X[k] = row'
    ].join('\n'))).annotations.get(file)!;
    expect(a.classes).toContain('    name: NotRequired[str]');
    expect(a.classes).toContain('    price: Union[int, str]');
  });

  it('routes direct writes into the owner of an imported cache and drops stale evidence', async () => {
    const owner = dir + 'owner.py';
    const source = start + 'from .owner import INDEX as BY_ID\ndef load():\n    for k, row in ITEMS.items(): BY_ID[k] = row';
    const inputs = { [owner]: 'INDEX = {}\ndef lookup(k): return INDEX[k]' };
    const result = await run(source, inputs);
    expect(result.annotations.get(file)?.bindings).toEqual([]);
    expect(result.annotations.get(owner)?.bindings).toEqual(['INDEX: dict[int, _Kode_rows_Item]']);
    expect(result.annotations.get(owner)?.signatures.get('lookup')?.ret).toBe('_Kode_rows_Item');
    expect(result.annotations.get(owner)?.imports).toContain('from .rows import Item as _Kode_rows_Item');
    const removed = await run(source.replace('BY_ID[k] = row','pass'), inputs, result);
    expect(removed.annotations.get(owner)?.bindings).toEqual([]);
    const shadowed = await run(source.replace('def load():','def load(BY_ID):'), inputs, result);
    expect(shadowed.annotations.get(owner)?.bindings).toEqual([]);
  });

  it('keeps qualified row names resolvable across cyclic modules', async () => {
    const a = dir + 'a.py';
    const b = dir + 'b.py';
    const result = await run('from .a import value\ndef top(k): return value(k)', {
      [a]: 'from .b import fetch\ndef value(k): return fetch(k)',
      [b]: 'from .a import value\nimport config.rows as gt\ndef fetch(k): return gt.ITEMS[k]'
    });
    expect(result.annotations.get(a)?.imports).toContain('from config.rows import Item as _Kode_rows_Item');
    expect(result.annotations.get(file)?.signatures.get('top')).toEqual({
      params: [['k','int']], ret:'_Kode_rows_Item'
    });
  });
});
