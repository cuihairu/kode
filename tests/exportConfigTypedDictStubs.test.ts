// KODE-CFG-TYPEDDICT disk-write / wiring face tests. Verifies the TypedDict
// export writes two faces (CFG-SHADOW-PYI-STUBPATH): the per-source shadow
// stub under the managed stub root mirrored by module path (the _shared copy
// plus a stub-root copy) and the merged summary module under the stub dir.
// The user's config directory is NEVER written or deleted behind their back —
// a legacy sibling .pyi there survives untouched. Both faces follow the write
// discipline of exportPythonTypeStubs: stubExport gate, user-owned
// no-overwrite, drift-only rewrite (identical content -> zero write), no
// TypedDict -> no file.

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEMO_ASSETS_ROOT } from './helpers/demoAssets';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildConfigShadowStubTargets,
  buildConfigTypedDictStubContent,
  partitionConfigSources,
  exportConfigTypedDictStubs
} from '../src/exportConfigTypedDictStubs';
import { CONFIG_DATA_SETTINGS_DEFAULT, type ConfigSourceInput } from '../src/configDataMutation';
import { getIndexLogRecentLines, clearIndexLogRecentLines } from '../src/backend/indexLog';
import { signedShadow } from '../src/backend/configShadowOwnership';
import {
  configurationOverrides,
  messages,
  Uri,
  windowState,
  workspace as stubWorkspace,
  workspaceState
} from './helpers/vscodeStub';

const CONFIG_FILE = 'scripts/data/config/GameTables.py';
it.each(['', 'templates/assets/'])('exports demo GameTables from %sscripts with default settings', prefix => {
  const file = prefix + CONFIG_FILE;
  const text = readFileSync(join(DEMO_ASSETS_ROOT, CONFIG_FILE), 'utf8');
  const targets = buildConfigShadowStubTargets([{ file, text }], CONFIG_DATA_SETTINGS_DEFAULT);
  expect(targets[0]?.stubFile).toBe(file + 'i');
  expect(targets[0]?.content).toContain('GAME_ITEMS: dict[int, Item]');
  expect(targets[0]?.content).toContain('attackCooldown: float');
});
const GAME_TABLES = `# -*- coding: utf-8 -*-
GAME_GLOBAL = {
    'attackCooldown': 1.5,
    'attackRange': 3.5,
    'avatarDamage': 15,
}

GAME_ITEMS = {
    1: {'itemId': 1, 'name': 'herb', 'quality': 1, 'stackMax': 99, 'price': 5},
    2: {'itemId': 2, 'name': 'sword', 'quality': 3, 'stackMax': 1, 'price': 200},
}
`;

const sources = (): ConfigSourceInput[] => [{ file: CONFIG_FILE, text: GAME_TABLES }];

const folder = (fsPath: string) => ({ uri: Uri.file(fsPath), name: fsPath.replace(/^\//, ''), index: 0 });

// CFG-SHADOW-PYI-STUBPATH: the shadow lands in the managed stub root,
// mirrored by module path — the _shared copy (pyrightconfig global stubPath)
// plus a stub-root copy (settings-only channel)
const SHADOW_SHARED_PATH = '/ws/.kbengine/stubs/_shared/scripts/data/config/GameTables.pyi';
const SHADOW_ROOT_PATH = '/ws/.kbengine/stubs/scripts/data/config/GameTables.pyi';
const MERGED_PATH = '/ws/.kbengine/stubs/config_gen_types.pyi';

interface DepsScript {
  existing?: string[];
  initial?: Record<string, string>;
  readFails?: boolean;
  writeFails?: boolean;
}

const makeDeps = (script: DepsScript = {}): {
  deps: import('../src/pythonStubExport').StubExportDeps;
  writes: Array<{ path: string; content: string }>;
  mkdirs: string[];
} => {
  const writes: Array<{ path: string; content: string }> = [];
  const mkdirs: string[] = [];
  return {
    writes,
    mkdirs,
    deps: {
      exists: (candidate: string): boolean => (script.existing ?? []).includes(candidate),
      readFile: (path: string): string => {
        if (script.readFails) {
          throw new Error('EACCES');
        }
        return script.initial?.[path] ?? '';
      },
      writeFile: (path: string, content: string): void => {
        if (script.writeFails) {
          throw new Error('EROFS');
        }
        writes.push({ path, content });
      },
      mkdir: (dir: string): void => {
        if (script.writeFails) {
          throw new Error('EROFS');
        }
        mkdirs.push(dir);
      }
    }
  };
};

describe('buildConfigTypedDictStubContent(纯逻辑·汇总面)', () => {
  it('命中配置的 dict 字面量 → 产出可写 .pyi 文本', () => {
    const plan = buildConfigTypedDictStubContent(sources(), CONFIG_DATA_SETTINGS_DEFAULT);
    expect(plan.content).not.toBeNull();
    expect(plan.typedDicts.length).toBeGreaterThan(0);
    expect(plan.content).toContain('class Item(TypedDict)');
    expect(plan.content).toContain('GAME_ITEMS: dict[int, Item]');
  });

  it('reads explicit field types through the unified schema and preserves literal optionality', () => {
    const source: ConfigSourceInput = {
      file: CONFIG_FILE,
      text: "GAME_ITEMS = {1: {'itemId': 1, 'optionalName': 'one', 'nested': [{'value': 1}]}, 2: {'itemId': 2, 'nested': [{'value': 'two'}]}}\n"
    };
    const declarations = [{
      manager: 'GAME_ITEMS',
      keys: [{ key: 'itemId', type: 'str' }, { key: 'optionalName', type: 'bytes' }, { key: 'unmatched', type: 'int' }]
    }];
    const plan = buildConfigTypedDictStubContent([source], CONFIG_DATA_SETTINGS_DEFAULT, declarations);
    const item = plan.typedDicts[0];
    expect(item.fields.find(field => field.name === 'itemId')?.type).toBe('str');
    expect(item.fields.find(field => field.name === 'optionalName')?.type).toBe('NotRequired[bytes]');
    expect(item.fields.filter(field => field.name === 'itemId')).toHaveLength(1);
    expect(plan.content).toContain('NotRequired[bytes]');
    expect(plan.content).not.toContain('unmatched');
    expect(plan.content).toContain('list[');
  });

  it('produces the same schema for LF and CRLF config sources', () => {
    const lf = sources();
    const crlf = lf.map(source => ({ ...source, text: source.text.replace(/\n/g, '\r\n') }));
    expect(buildConfigTypedDictStubContent(crlf, CONFIG_DATA_SETTINGS_DEFAULT))
      .toEqual(buildConfigTypedDictStubContent(lf, CONFIG_DATA_SETTINGS_DEFAULT));
  });

  it('无 sources → content=null(不落盘)', () => {
    const plan = buildConfigTypedDictStubContent([], CONFIG_DATA_SETTINGS_DEFAULT);
    expect(plan.content).toBeNull();
    expect(plan.typedDicts).toEqual([]);
  });

  it('关闭配置诊断不关闭独立的 TypedDict 类型生成', () => {
    const plan = buildConfigTypedDictStubContent(sources(), { ...CONFIG_DATA_SETTINGS_DEFAULT, enabled: false });
    expect(plan.content).not.toBeNull();
    expect(plan.content).toContain('GAME_ITEMS: dict[int, Item]');
  });
});

describe('buildConfigShadowStubTargets(纯逻辑·影子面)', () => {
  it('配置目录源 → 同目录 .pyi 计划:声明类型替换 + 源码其余逐字保留 + 追加类段', () => {
    const targets = buildConfigShadowStubTargets(sources(), CONFIG_DATA_SETTINGS_DEFAULT);
    expect(targets).toHaveLength(1);
    expect(targets[0].stubFile).toBe('scripts/data/config/GameTables.pyi');
    const content = targets[0].content;
    // table / scalar binding literals are both replaced by declared types (the whole point of the consumable face)
    expect(content).toContain('GAME_ITEMS: dict[int, Item]');
    expect(content).not.toContain('GAME_ITEMS = {');
    expect(content).toContain('GAME_GLOBAL: Global');
    expect(content).not.toContain('GAME_GLOBAL = {');
    // the rest of the source stays verbatim (header comment)
    // pure projection: the coding cookie is a source comment, dropped
    expect(content).not.toContain('# -*- coding: utf-8 -*-');
    // appended section: TypedDict import + classes
    expect(content).toContain('from typing import TypedDict');
    expect(content).toContain('class Item(TypedDict):');
    expect(content).toContain('    itemId: int');
    expect(content).toContain('class Global(TypedDict):');
    // appended section comes after the source (line 1 future/coding cookie position stays intact)
    expect(content.indexOf('from typing import TypedDict')).toBeGreaterThan(content.indexOf('GAME_ITEMS: dict[int, Item]'));
  });

  it('无 TypedDict → 无计划(不落盘)', () => {
    expect(buildConfigShadowStubTargets([], CONFIG_DATA_SETTINGS_DEFAULT)).toEqual([]);
  });

  it('关闭配置诊断仍保留 TypedDict 生成计划', () => {
    expect(
      buildConfigShadowStubTargets(sources(), { ...CONFIG_DATA_SETTINGS_DEFAULT, enabled: false })
    ).toHaveLength(1);
  });

  it('配置目录外的源不产计划(影子桩只落配置目录)', () => {
    const out = buildConfigShadowStubTargets(
      [{ file: 'scripts/base/Avatar.py', text: GAME_TABLES }],
      CONFIG_DATA_SETTINGS_DEFAULT
    );
    expect(out).toEqual([]);
  });

  it('根 __main__.py 被跳过(没人能 from __main__ import)', () => {
    const out = buildConfigShadowStubTargets(
      [{ file: '__main__.py', text: GAME_TABLES }],
      { ...CONFIG_DATA_SETTINGS_DEFAULT, configDirGlobs: ['**/*.py'] }
    );
    expect(out).toEqual([]);
  });

  it('多源 → 每源一个影子桩', () => {
    const out = buildConfigShadowStubTargets(
      [
        { file: CONFIG_FILE, text: GAME_TABLES },
        { file: 'scripts/config/Other.py', text: "GAME_XP = {1: {'xp': 10}}\n" }
      ],
      CONFIG_DATA_SETTINGS_DEFAULT
    );
    expect(out.map(target => target.stubFile)).toEqual([
      'scripts/data/config/GameTables.pyi',
      'scripts/config/Other.pyi'
    ]);
  });
});

describe('exportConfigTypedDictStubs(装配层)', () => {
  const cacheSource = [
    'INDEX = {}', 'FLAGS = {}', 'BY_NAME = {}', 'LOCAL = {}',
    'EXTRA = {}', 'FLAGS["version"] = 1',
    'COPIES = {}',
    'def copy_one(item_id): COPIES[item_id] = GAME_ITEMS[item_id]',
    'def copied(key): return COPIES[key]',
    'def load():',
    '    LOCAL = {}',
    '    LOCAL["skip"] = 2',
    '    FLAGS["loaded"] = True',
    '    FLAGS.update({"count": 3})',
    '    for item_id, row in GAME_ITEMS.items():',
    '        INDEX[item_id] = {"price": row["price"], "title": row["name"]}',
    '        BY_NAME[row["name"]] = row',
    '        EXTRA.setdefault(item_id, {})["cost"] = row["price"]',
    'def price(key): return INDEX[key]["price"]',
    'def extras(): return EXTRA',
    'def cached(key): return INDEX[key]',
    'def named(name): return BY_NAME.get(name)',
    'def loaded(): return FLAGS.get("loaded")'
  ].join('\n');
  it('derives global caches from writes using demo table types', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps();
    const file = 'scripts/data/config/__init__.py';
    const text = 'from .GameTables import GAME_ITEMS\n' + cacheSource;
    await exportConfigTypedDictStubs(deps, { silent: true, sources: () => [
      { file, text }, { file: CONFIG_FILE, text: readFileSync(join(DEMO_ASSETS_ROOT, CONFIG_FILE), 'utf8') }
    ] });
    const stub = writes.find(w => w.path.endsWith('/config/__init__.pyi'))?.content;
    expect(stub).toContain('INDEX: dict[int, _KodeCache_INDEX]');
    expect(stub).toContain('class _KodeCache_INDEX(TypedDict):\n    price: int\n    title: str');
    expect(stub).toContain('def cached(key: int) -> _KodeCache_INDEX: ...');
    expect(stub).toContain('def named(name: str) -> Optional[_Kode_GameTables_Item]: ...');
    expect(stub).toContain('def loaded() -> Optional[bool]: ...');
    expect(stub).toContain('count: NotRequired[int]');
    expect(stub).toContain('cost: NotRequired[int]');
    expect(stub).toContain('COPIES: dict[int, _Kode_GameTables_Item]');
    expect(stub).toContain('def copied(key: int) -> _Kode_GameTables_Item: ...');
    expect(stub).toContain('version: NotRequired[int]');
    expect(stub).not.toContain('FLAGS["version"] = 1');
    expect(stub).toContain('def price(key: int) -> int: ...');
    expect(stub).toContain('def extras() -> dict[int, _KodeCache_EXTRA]: ...');
    // pure projection: function-local statements never travel (RED-LINE)
    expect(stub).not.toContain('LOCAL');
  });
  it('relays function locals that hold table/cache access results (LOCAL-VAR-RELAY)', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps();
    const file = 'scripts/data/config/__init__.py';
    const text = [
      'from .GameTables import GAME_ITEMS',
      'INDEX = {}',
      'def load():',
      '    for item_id, row in GAME_ITEMS.items():',
      '        INDEX[item_id] = row',
      'def price(key):',
      '    row = INDEX[key]',
      '    return row["price"]',
      'def title(key):',
      '    row = GAME_ITEMS.get(key)',
      '    return row["name"]',
      'def all_rows():',
      '    rows = GAME_ITEMS.values()',
      '    return rows',
      'def alias(key):',
      '    row = INDEX[key]',
      '    copy = row',
      '    return copy["name"]',
      'def for_row():',
      '    for _, row in GAME_ITEMS.items():',
      '        return row["quality"]',
      'def ok(): return "ok"',
      'def zero(): return 0',
      'def ratio(): return 1.5'
    ].join('\n');
    await exportConfigTypedDictStubs(deps, { silent: true, sources: () => [
      { file, text }, { file: CONFIG_FILE, text: readFileSync(join(DEMO_ASSETS_ROOT, CONFIG_FILE), 'utf8') }
    ] });
    const stub = writes.find(w => w.path.endsWith('/config/__init__.pyi'))?.content;
    expect(stub).toContain('INDEX: dict[int, _Kode_GameTables_Item]');
    // local subscript read → row field type
    expect(stub).toContain('def price(key: int) -> int: ...');
    // .get unwrap → Optional row, field read still lands
    expect(stub).toContain('def title(key: int) -> str: ...');
    // values() alias → ValuesView
    expect(stub).toContain('def all_rows() -> ValuesView[_Kode_GameTables_Item]: ...');
    // local-to-local aliasing
    expect(stub).toContain('def alias(key: int) -> str: ...');
    // for-target unpacking registers the loop row (loop may complete → None arm)
    expect(stub).toContain('def for_row() -> int | None: ...');
    // literal returns (DEF-RETURN face lock)
    expect(stub).toContain('def ok() -> str: ...');
    expect(stub).toContain('def zero() -> int: ...');
    expect(stub).toContain('def ratio() -> float: ...');
  });
  it('deepens param evidence: alias keys, dict shapes, call-site back-propagation', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps();
    const file = 'scripts/data/config/__init__.py';
    const text = [
      'from .GameTables import GAME_ITEMS',
      'INDEX = {}',
      'def load():',
      '    for item_id, row in GAME_ITEMS.items():',
      '        INDEX[item_id] = row',
      'def aliased(key):',
      '    tmp = key',
      '    return INDEX[tmp]',
      'def shaped(param):',
      '    param["port"] = 7000',
      '    param["name"] = "x"',
      '    return param["port"]',
      'def getshaped(param):',
      '    return param.get("count", 3)',
      'def caller():',
      '    return aliased(5)',
      'def caller2():',
      '    return INDEX[1]',
      'def consume(row):',
      '    row["name"] = "updated"',
      'def invoke():',
      '    consume(INDEX[1])',
      'def flexible(value):',
      '    return value',
      'def int_caller():',
      '    flexible(1)',
      'def str_caller():',
      '    flexible("x")'
    ].join('\n');
    await exportConfigTypedDictStubs(deps, { silent: true, sources: () => [
      { file, text }, { file: CONFIG_FILE, text: readFileSync(join(DEMO_ASSETS_ROOT, CONFIG_FILE), 'utf8') }
    ] });
    const stub = writes.find(w => w.path.endsWith('/config/__init__.pyi'))?.content;
    // param aliased through a local still carries key evidence
    expect(stub).toContain('def aliased(key: int) -> _Kode_GameTables_Item: ...');
    // `param['k'] = v` write evidence builds an inline param TypedDict
    expect(stub).toMatch(/def shaped\(param: _KodeParam_shaped_param\) -> int: \.\.\./);
    expect(stub).toContain('class _KodeParam_shaped_param(TypedDict):');
    expect(stub).toContain('port: int');
    expect(stub).toContain('name: str');
    // `.get(k, default)` default carries the same evidence
    expect(stub).toMatch(/def getshaped\(param: _KodeParam_getshaped_param\) -> int: \.\.\./);
    expect(stub).toContain('count: int');
    // a known row argument back-propagates into the callee's Any/shape param
    expect(stub).toContain('def consume(row: _Kode_GameTables_Item) -> None: ...');
    expect(stub).not.toContain('class _KodeParam_consume_row');
    // all call sites contribute: conflicting scalar args become a Union
    expect(stub).toMatch(/def flexible\(value: Union\[(int, str|str, int)\]\) -> Union\[\1\]: \.\.\./);
    // module-call return resolution still uses the derived callee signature
    expect(stub).toMatch(/def caller\(\) -> _Kode_GameTables_Item: \.\.\./);
  });
  const indirect = [
    'import data.config.GameTables as gt',
    'BY_ID = {}', 'BY_TITLE = {}', 'PRICE = {}', 'GROUPS = {}', 'COPIED = {}',
    'def save(key, item):',
    '    BY_ID[key] = item',
    'def rebuild():',
    '    source = gt.GAME_ITEMS',
    '    COPIED.update(source)',
    '    for k in source:',
    '        row = source[k]',
    '        save(k, row)',
    '        title = row.get("name", "")',
    '        entry = {"id": k, "price": row["price"]}',
    '        BY_TITLE[title] = entry',
    '        PRICE[k] = row.get("price", 0)',
    '        GROUPS.setdefault(row["quality"], []).append(row)',
    'def find(key): return BY_ID[key]',
    'def by_title(title): return BY_TITLE[title]',
    'def group(quality): return GROUPS[quality]'
  ].join('\n');
  it.each(['scripts/', '', 'server_assets/scripts/'])('tracks indirect demo index writes under %sdata/config', async prefix => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps();
    const dir = prefix + 'data/config/';
    await exportConfigTypedDictStubs(deps, { silent: true, sources: () => [
      { file: dir + '__init__.py', text: indirect },
      { file: dir + 'GameTables.py', text: readFileSync(join(DEMO_ASSETS_ROOT, CONFIG_FILE), 'utf8') }
    ] });
    const stub = writes.find(w => w.path.endsWith('/config/__init__.pyi'))?.content;
    expect(stub).toContain('BY_ID: dict[int, gt.Item]');
    expect(stub).toContain('COPIED: dict[int, gt.Item]');
    expect(stub).toContain('PRICE: dict[int, int]');
    expect(stub).toContain('GROUPS: dict[int, list[gt.Item]]');
    expect(stub).toContain('BY_TITLE: dict[str, _KodeCache_BY_TITLE]');
    expect(stub).toContain('class _KodeCache_BY_TITLE(TypedDict):\n    id: int\n    price: int');
    expect(stub).toContain('def save(key: int, item: gt.Item) -> None: ...');
    expect(stub).toContain('def group(quality: int) -> list[gt.Item]: ...');
    expect(stub).not.toContain('Any, Any');
  });
  it('keeps a dotted module import valid and uses its row for cache writes', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps();
    const text = 'import data.config.GameTables\nINDEX = {}\ndef load():\n' +
      '    for row in data.config.GameTables.GAME_ITEMS.values():\n        INDEX[row["name"]] = row\n';
    await exportConfigTypedDictStubs(deps, { silent: true, sources: () => [
      { file: 'scripts/data/config/__init__.py', text },
      { file: CONFIG_FILE, text: readFileSync(join(DEMO_ASSETS_ROOT, CONFIG_FILE), 'utf8') }
    ] });
    const stub = writes.find(w => w.path.endsWith('/config/__init__.pyi'))?.content;
    expect(stub).toContain('import data.config.GameTables\n');
    expect(stub).toContain('INDEX: dict[str, data.config.GameTables.Item]');
  });
  it('only publishes the latest save and reports unresolved identifiers without source data', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps();
    const file = 'scripts/data/config/__init__.py';
    const send = (text: string) => exportConfigTypedDictStubs(deps, { silent: true, sources: () => [{file,text}] });
    await Promise.all([send('INDEX = {}\nINDEX[1] = "stale"'),send('INDEX = {}\nINDEX[1] = 42')]);
    const packages = writes.filter(w => w.path.endsWith('/config/__init__.pyi'));
    expect(packages).toHaveLength(2);
    expect(packages.every(w => w.content.includes('INDEX: dict[int, int]'))).toBe(true);
    clearIndexLogRecentLines();
    const code = 'MISS = {}\nMIX = {}\nBAD = {}\ndef put(k,v):\n    MIX["sensitive"] = 1\n    MIX[1] = 1\n    BAD[k] = v';
    await send(code);
    await send(code);
    const logs = getIndexLogRecentLines().filter(line => line.includes('Config caches unresolved'));
    expect(logs).toHaveLength(1);
    for (const token of [file, 'MISS(no-write)', 'MIX(conflict)', 'BAD(unknown-key)', 'BAD(unknown-value)']) {
      expect(logs[0]).toContain(token);
    }
    expect(logs[0]).not.toMatch(/sensitive|def put/);
  });

  it.runIf(process.env.KODE_TEST_PYREFLY)('checks demo package lookups with Pyrefly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kode-package-'));
    try {
      const dir = join(root, 'scripts/data/config');
      mkdirSync(dir, { recursive: true });
      const file = 'scripts/data/config/__init__.py';
      const text = readFileSync(join(DEMO_ASSETS_ROOT, 'scripts/common/mall.py'), 'utf8') +
        '\nfrom .GameTables import GAME_ITEMS\ndef lookup(key): return GAME_ITEMS[key]\n' + cacheSource + '\n' + indirect.replace('import data.config.', 'import config.');
      writeFileSync(join(root, file), text);
      copyFileSync(join(DEMO_ASSETS_ROOT, CONFIG_FILE), join(root, CONFIG_FILE));
      stubWorkspace.workspaceFolders = [folder(root)];
      await exportConfigTypedDictStubs(undefined, { silent: true, sources: () => [
        { file, text }, { file: CONFIG_FILE, text: readFileSync(join(root, CONFIG_FILE), 'utf8') }
      ] });
      writeFileSync(join(root, 'use.py'), [
        'from config import lookup, catalog, get_goods',
        'price: int = lookup(1)["price"]',
        'stock: int = catalog()[0]["stock"]',
        'wrong: str = lookup(1)["price"]',
        'get_goods("bad")',
        'from config import cached, FLAGS',
        'valid: str = cached(1)["title"]',
        'bad: str = cached(1)["price"]',
        'cached("bad")',
        'bad_flag: str = FLAGS.get("loaded", False)',
        'from config import find, by_title, group, PRICE',
        'good_id: int = by_title("ore")["id"]',
        'good_name: str = group(1)[0]["name"]',
        'bad_name: int = find(1)["name"]',
        'bad_field = by_title("ore")["missing"]',
        'bad_key = PRICE["ore"]',
        'bad_group: str = group(1)[0]["price"]'
      ].join('\n'));
      const result = spawnSync(process.env.KODE_TEST_PYREFLY!, ['check', '--preset', 'default', '--python-version', '3.7',
        '--search-path', '.kbengine/stubs/_shared/scripts/data', 'use.py',
        '.kbengine/stubs/_shared/scripts/data/config/__init__.pyi', '.kbengine/stubs/_shared/scripts/data/config/GameTables.pyi'],
      { cwd: root, encoding: 'utf8', timeout: 20000 });
      const output = result.stdout + result.stderr;
      expect(output).toMatch(/use.py:4:/);
      expect(output).toMatch(/use.py:5:/);
      for (const line of [8, 9, 10, 14, 15, 16, 17]) { expect(output).toContain('use.py:' + line + ':'); }
      expect(output).not.toMatch(/(?:\.pyi:\d+:|use.py:(?:[12367]|11|12|13):)/);
    } finally {
      stubWorkspace.workspaceFolders = [];
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
  it('infers config package signatures from the demo mall and imported GameTables', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps();
    const file = 'scripts/data/config/__init__.py';
    const mall = readFileSync(join(DEMO_ASSETS_ROOT, 'scripts/common/mall.py'), 'utf8');
    const access = 'from .GameTables import GAME_ITEMS\ndef lookup(key, *, strict=False):\n    return GAME_ITEMS.get(key)\n';
    for (const text of [access, mall + '\n' + access]) {
      writes.length = 0;
      await exportConfigTypedDictStubs(deps, { silent: true, sources: () => [
        { file, text }, { file: CONFIG_FILE, text: readFileSync(join(DEMO_ASSETS_ROOT, CONFIG_FILE), 'utf8') }
      ] });
      const stub = writes.find(w => w.path.endsWith('/config/__init__.pyi'))?.content;
      expect(stub).toMatch(/def lookup\(key: int, \*, strict: bool ?= ?False\) -> Optional\[_Kode_GameTables_Item\]: \.\.\./);
      expect(stub).toContain('from .GameTables import Item as _Kode_GameTables_Item');
      if (text !== access) {
        expect(stub).toMatch(/def get_goods\(goodsId: int\) -> Optional\[\w+\]: \.\.\./);
        expect(stub).toMatch(/def catalog\(\) -> list\[(?!Any)\w+\]: \.\.\./);
      }
    }
  });
  it('writes the merged schema to the actual demo sibling consumed by Python', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kode-demo-config-'));
    const file = 'assets/' + CONFIG_FILE;
    const source = join(root, file);
    try {
      mkdirSync(join(root, 'assets/scripts/data/config'), { recursive: true });
      copyFileSync(join(DEMO_ASSETS_ROOT, CONFIG_FILE), source);
      stubWorkspace.workspaceFolders = [folder(root)];
      configurationOverrides.set('kbengine', { 'configData.schemas': {
        GAME_ITEMS: { keys: { itemId: 'str' } }
      } });
      const options = { silent: true, sources: () => [{ file, text: readFileSync(source, 'utf8') }] };
      // a kode-signed sibling from an older build sits next to the source:
      // the one artifact the old sweep would have deleted
      writeFileSync(source + 'i', signedShadow('# legacy shadow from a pre-migration build\nGAME_ITEMS = {1: {}}\n'));
      await exportConfigTypedDictStubs(undefined, options);
      expect(readFileSync(join(root, '.kbengine/stubs/config_gen_types.pyi'), 'utf8')).toContain('itemId: str');
      expect(readFileSync(join(root, '.kbengine/stubs/_shared/assets/scripts/data/config/GameTables.pyi'), 'utf8')).toContain('itemId: str');
      // NO sweep (2026-12-25 user ruling): the user's config dir is never
      // written behind their back — kode never deletes anything there, the
      // legacy sibling survives byte-for-byte
      expect(readFileSync(source + 'i', 'utf8')).toBe(signedShadow('# legacy shadow from a pre-migration build\nGAME_ITEMS = {1: {}}\n'));
    } finally {
      stubWorkspace.workspaceFolders = [];
      configurationOverrides.clear();
      rmSync(root, { recursive: true, force: true });
    }
  });
  beforeEach(() => {
    messages.info.length = 0;
    messages.warning.length = 0;
    messages.error.length = 0;
    windowState.reset();
    workspaceState.reset();
    configurationOverrides.clear();
    stubWorkspace.workspaceFolders = [];
  });

  it('开关关闭 → 不写任何文件;静默零提示', async () => {
    configurationOverrides.set('kbengine', { 'python.stubExport': false });
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps();

    await exportConfigTypedDictStubs(deps, { sources });

    expect(writes).toHaveLength(0);
    expect(messages.info[0]).toContain('kbengine.python.stubExport');
    await exportConfigTypedDictStubs(deps, { silent: true, sources });
    expect(messages.info).toHaveLength(1);
  });

  it('未打开工作区 → 不写', async () => {
    const { deps, writes } = makeDeps();
    await exportConfigTypedDictStubs(deps, { sources });
    expect(writes).toHaveLength(0);
  });

  it('无配置 TypedDict(sources 空) → 不写', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes, mkdirs } = makeDeps();
    await exportConfigTypedDictStubs(deps, { silent: true, sources: () => [] });
    expect(writes).toHaveLength(0);
    expect(mkdirs).toHaveLength(0);
  });

  it('首导出 → 写托管 stub 根影子桩(_shared + 根两份)+ 汇总模块,播报文件夹', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes, mkdirs } = makeDeps();

    const written = await exportConfigTypedDictStubs(deps, { sources });

    expect(written).toEqual(['ws']);
    expect(writes).toHaveLength(3);
    const paths = writes.map(write => write.path);
    expect(paths).toContain(SHADOW_SHARED_PATH);
    expect(paths).toContain(SHADOW_ROOT_PATH);
    expect(paths).toContain(MERGED_PATH);
    expect(mkdirs).toContain('/ws/.kbengine/stubs/_shared/scripts/data/config');
    expect(mkdirs).toContain('/ws/.kbengine/stubs');
    const shadow = writes.find(write => write.path === SHADOW_SHARED_PATH)!;
    expect(shadow.content).toContain('GAME_ITEMS: dict[int, Item]');
    expect(shadow.content).toContain('class Item(TypedDict):');
    const merged = writes.find(write => write.path === MERGED_PATH)!;
    expect(merged.content).toContain('class Item(TypedDict)');
    expect(messages.info[0]).toContain('ws');
    expect(messages.info[0]).toContain('影子桩');
  });

  it('内容一致 → 零写(自收敛,不触发 watch)', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const first = makeDeps();
    await exportConfigTypedDictStubs(first.deps, { silent: true, sources });
    const landed = Object.fromEntries(first.writes.map(write => [write.path, write.content]));
    const { deps, writes, mkdirs } = makeDeps({
      existing: first.writes.map(write => write.path),
      initial: landed
    });

    const written = await exportConfigTypedDictStubs(deps, { silent: true, sources });

    expect(written).toEqual([]);
    expect(writes).toHaveLength(0);
    expect(mkdirs).toHaveLength(0);
  });

  it('托管落点既有内容漂移 → 重写(managed 段 kode 全权管理)', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps({ existing: [SHADOW_SHARED_PATH, SHADOW_ROOT_PATH, MERGED_PATH], initial: { [SHADOW_SHARED_PATH]: 'STALE SHADOW' } });

    const written = await exportConfigTypedDictStubs(deps, { silent: true, sources });

    expect(written).toEqual(['ws']);
    expect(writes).toHaveLength(3);
    expect(writes.find(write => write.path === SHADOW_SHARED_PATH)!.content).toContain('GAME_ITEMS: dict[int, Item]');
    expect(writes.find(write => write.path === MERGED_PATH)!.content).toContain('class Item(TypedDict)');
  });

  it('汇总内容漂移 → 仅漂移时重写(影子桩已同步,零写)', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const first = makeDeps();
    await exportConfigTypedDictStubs(first.deps, { silent: true, sources });
    const landed = Object.fromEntries(first.writes.map(write => [write.path, write.content]));
    const { deps, writes } = makeDeps({
      existing: first.writes.map(write => write.path),
      initial: { ...landed, [MERGED_PATH]: 'STALE' }
    });

    const written = await exportConfigTypedDictStubs(deps, { silent: true, sources });

    expect(written).toEqual(['ws']);
    expect(writes).toHaveLength(1);
    expect(writes[0].path).toBe(MERGED_PATH);
    expect(writes[0].content).toContain('class Item(TypedDict)');
  });

  it('readFile 抛错 → 按漂移处理,全部重写', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps({ existing: [SHADOW_SHARED_PATH, SHADOW_ROOT_PATH, MERGED_PATH], readFails: true });

    await exportConfigTypedDictStubs(deps, { silent: true, sources });

    // managed segments rewrite on unreadable previous content (drift ruling)
    expect(writes).toHaveLength(3);
    expect(writes.map(write => write.path)).toContain(MERGED_PATH);
  });

  it('用户自有存根目录 → 什么都不写(用户地盘零落笔)', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    configurationOverrides.set('kbengine', { 'python.stubDir': '/user/stubs' });
    const { deps, writes } = makeDeps({ existing: ['/user/stubs/config_gen_types.pyi'] });

    const written = await exportConfigTypedDictStubs(deps, { silent: true, sources });

    expect(written).toEqual([]);
    expect(writes).toHaveLength(0);
  });

  it('rewrites drifted managed shadows on a second export', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const first = makeDeps();
    await exportConfigTypedDictStubs(first.deps, { silent: true, sources });
    const next = makeDeps();
    await exportConfigTypedDictStubs(next.deps, { silent: true, sources: () => [
      { file: CONFIG_FILE, text: "GAME_ITEMS = {1: {'newField': 2}}" }
    ] });
    const shadow = next.writes.find(write => write.path === SHADOW_SHARED_PATH);
    expect(shadow?.content).toContain('newField: int');
  });

  it('rebases sources into the closest workspace and skips external files', async () => {
    const roots = ['/ws', '/other', '/ws/nested'];
    stubWorkspace.workspaceFolders = roots.map(folder);
    const grouped = partitionConfigSources('/ws', [
      ...sources(),
      { file: '../other/' + CONFIG_FILE, text: "GAME_ITEMS = {1: {'other': 3}}" },
      { file: 'nested/' + CONFIG_FILE, text: "GAME_ITEMS = {1: {'nested': 4}}" },
      { file: '../external/' + CONFIG_FILE, text: GAME_TABLES }
    ], roots);
    const { deps, writes } = makeDeps();
    await exportConfigTypedDictStubs(deps, { silent: true, sources: grouped });
    expect(writes).toHaveLength(9);
    expect(writes.find(w => w.path === SHADOW_SHARED_PATH)?.content).not.toContain('other: int');
    expect(writes.find(w => w.path === '/other/.kbengine/stubs/_shared/scripts/data/config/GameTables.pyi')?.content).toContain('other: int');
    expect(grouped('/ws/nested')).toHaveLength(1);
    expect(grouped('/ws')).toHaveLength(1);
  });
});
