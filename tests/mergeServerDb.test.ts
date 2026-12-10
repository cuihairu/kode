/**
 * DEMO-GAME-042 server-merge planner (scripts/lib/merge-server-db.py): the
 * pure plan derivation runs here on two-group fixtures with no MySQL (the
 * live wrapper scripts/merge-server-db.py only dumps, plans and applies it).
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';

const TEMP = fs.mkdtempSync(path.join(__dirname, '..', '.tmp-merge-plan-'));
const plannerPath = path.join(TEMP, 'merge-server-db.py');
fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'merge-server-db.py'), plannerPath);
// the children follow the group that owns their parent row, so the adapter
// derives them (merge_children); the source block is read out of it here.
const adapterSource = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'merge-server-db.py'), 'utf8');
const childrenSource = adapterSource.slice(adapterSource.indexOf('def plane(table):'),
  adapterSource.indexOf('def verify(mysql, dest, plan):'));
const childrenPath = path.join(TEMP, 'children.py');
// the field-table rule (a list follows its field row, not the entity) is
// read the same way
const readChildrenSource = adapterSource.slice(adapterSource.indexOf('def plane(table):'),
  adapterSource.indexOf('def merge_children('));
// the fixture copies go with the run (a failed run must not leave them)
afterAll(() => fs.rmSync(TEMP, { recursive: true, force: true }));
fs.writeFileSync(childrenPath, childrenSource);
const python = process.platform === 'win32' ? 'python' : 'python3';
const ID_STRIDE = 100_000_000;

const create = (table: string, columns: string[]): string =>
  `CREATE TABLE \`${table}\` (${columns.map(column => `\`${column}\` varint(10)`).join(', ')})`;

const TABLES: [string, string[]][] = [
  ['kbe_serverlog', ['id', 'serverGroupID']],
  ['kbe_accountinfos', ['accountName', 'password', 'email', 'entityDBID']],
  ['tbl_Account', ['id', 'accountName']],
  ['tbl_Avatar', ['id', 'sm_autoLoad', 'sm_ownerDbid', 'name']],
  ['tbl_Item_pets', ['id', 'parentID', 'sm_ownerDbid']],
  ['tbl_Item_children', ['id', 'parentID', 'sm_ownerDbid']],
  ['tbl_Avatar_bag', ['id', 'parentID', 'sm_gold']],
  ['tbl_Item', ['id', 'sm_ownerDbid']],
  ['tbl_Sect', ['id', 'sm_leaderDbid']],
  ['tbl_Storage', ['id', 'sm_ownerDbid', 'capacity']],
  ['tbl_StorageBag', ['id', 'sm_ownerDbid']],
  ['tbl_Avatar_tasks', ['id', 'sm_ownerDbid']],
  ['tbl_StorageBag_contents', ['id', 'parentID', 'sm_itemId']]
];
// the dump's own types: ids are int columns (a varint holds its id as
// bytes, so a one-byte id 7 is X'07')
const types = (columns: string[]): Record<string, string> =>
  Object.fromEntries(columns.map(column => [column, (column === 'id' || column.endsWith('Dbid')
    || column === 'parentID' || column === 'entityDBID') ? 'varint(10)' : '']));
const SCHEMA: Record<string, { columns: string[]; create: string; types: Record<string, string> }> = JSON.parse(JSON.stringify(Object.fromEntries(
  TABLES.map(([table, columns]) => [table, { columns, create: create(table, columns), types: types(columns) }])
)));

/** Strings arrive as their X'..' hex form (the mysql --batch dump shape). */
const hex = (text: string): string => `X'${Buffer.from(text, 'utf8').toString('hex')}'`;

function group(serverGroupId: number, avatarId: number, name: string, account: string) {
  return {
    kbe_serverlog: [{ id: '1', serverGroupID: String(serverGroupId) }],
    kbe_accountinfos: [{ accountName: hex(account), password: hex('pw'), email: hex(`${account}@demo`), entityDBID: '1' }],
    tbl_Account: [{ id: '1', accountName: hex(account) }],
    tbl_Avatar: [{ id: String(avatarId), sm_autoLoad: '1', sm_ownerDbid: '1', name: hex(name) }]
  };
}

interface Plan {
  warnings: string[];
  checks: [string, string][];
  serverlog: Record<string, unknown>;
  statements: { table: string; tag: string; args: unknown[] }[];
}

// NOTE: fixtures spell the dump's own values hex(): an id keeps the field
// type, a bytes column (a text field) is a hex literal of the bytes.
const runner = (mode: 'plan' | 'full' = 'plan'): string => [
  'import importlib.util, json, sys',
  `mode = ${JSON.stringify(mode)}`,
  `spec = importlib.util.spec_from_file_location("p", ${JSON.stringify(plannerPath)})`,
  'p = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(p)',
  `CHILDREN_SRC = ${JSON.stringify(childrenPath)}`,
  `READ_CHILDREN_SRC = ${JSON.stringify(readChildrenSource)}`,
  // the adapter's helpers below are no import of the planner's: bound here
  'def _plane(table):',
  '    parts = table.split("_")',
  '    return f"{parts[0]}_{parts[1]}" if table.startswith("tbl_") and len(parts) > 2 else table',
  'ns_rc = {"planner": p, "os": __import__("os")}',
  'exec(compile(READ_CHILDREN_SRC, "read_children.py", "exec"), ns_rc)',
  'def _read_children(schema, roles, rows):',
  '    ns_rc["read_children"](schema, {"roles": roles, "rows": rows})',
  '    return roles',
  'data = json.load(sys.stdin)',
  'try:',
  '    tags = data["tags"]',
  '    roles = {}',
  '    if data.get("extra"):',
  '        data["schema"].update(data["extra"])',
  '        roles = _read_children(data["schema"], p.classify(data["schema"], ["tbl_Activity"]), data["rows"])',
  '    ns = {"__name__": "child_merger", "importlib": importlib, "os": __import__("os"), "sys": sys}',
  // the children block's plane() is the adapter's (read from its source)
  '    ns["plane"] = _plane',
  '    exec(compile(open(CHILDREN_SRC).read(), "children.py", "exec"), ns)',
  '    plan = p.plan_merge(data["schema"], data["rows"], tags[0], [p.source(t) for t in tags],',
  '                         roles=roles or None)',
  '    p.GroupBand = plan["groupBand"]',
  '    data["rows"] = plan["rows"]',
  '    children, orphans = ns["merge_children"](p, data["schema"], data["rows"], tags[0], tags, plan)',
  '    plan["statements"] = plan["statements"] + children',
  '    plan["warnings"] = orphans + plan["warnings"]',
  'except p.MergeError as error:',
  '    print("REFUSED:" + str(error))',
  '    raise SystemExit(0)',
  'if mode == "full":',
  '    p.check_fresh_ids(plan, plan["roles"])',
  'checks = [list(check) for check in plan["checks"]]',
  'json.dump({k: plan[k] for k in ("warnings", "serverlog", "statements")} | {"checks": checks}, sys.stdout)',
].join('\n');

/** An extra table's columns (its rows, the dump's hex ids, are a group's). */
type FieldList = string[];
/**
 * Run plan_merge(rows, destination, source(tag)...) with extra tables (the
 * adapter's read_children classifies them first, as the live merge does); a
 * MergeError comes back as its text.
 */
function runPlan(groups: Record<string, unknown>, tags: string[], mode: 'plan' | 'full' = 'plan',
  extra: Record<string, FieldList> = {}): Plan | string {
  // the extra tables are the schema's too (read_children classifies them)
  const schema = { ...SCHEMA };
  const extraSchema = Object.fromEntries(Object.entries(extra).map(([table, columns]) => [table, {
    columns, create: create(table, columns), types: types(columns) }]));
  Object.assign(schema, extraSchema);
  // the payload goes in on stdin: an id keeps its value as typed (the dump
  // spells one X'..', a command line would read the quote away)
  const payload = JSON.stringify({ schema, rows: groups, tags, extra: extraSchema });
  const res = spawnSync(python, ['-c', runner(mode)], { encoding: 'utf8', timeout: 60000, input: payload });
  expect(res.error, String(res.error)).toBeUndefined();
  const out = res.stdout.trim();
  if (!out.startsWith('REFUSED:') && !out.startsWith('{')) return `${out}\n${res.stderr}`;

  return out.startsWith('REFUSED:') ? out.slice('REFUSED:'.length) : JSON.parse(out) as Plan;
}

describe('merge-server-db planner (DEMO-GAME-042)', () => {
  it('bands the second group ids, merges a duplicate account name, keeps one serverlog row', () => {
    const plan = runPlan({
      a: group(101, 7, 'HeroA', 'alice'),
      kode_demo_join: group(202, 7, 'HeroB', 'alice')
    }, ['a', 'kode_demo_join']);
    expect(typeof plan, String(plan)).toBe('object');
    const merged = plan as Plan;
    // the destination's rows keep their ids (its players' data still names
    // them); group 2's avatar id 7 lands in its own band: no id clash
    // The second group's avatar 9 -> world id 200000009; its pets keep
    // parentID 9, the avatar's own storage value, and get their own ids.
    const avatarIds = merged.statements.filter(statement => statement.table === 'tbl_Avatar')
      .map(statement => [statement.tag, ...statement.args]);
    expect(avatarIds).toEqual([
      ['a', '7', '0', 1, 'HeroA'],
      ['kode_demo_join', String(ID_STRIDE + 7), '0', 1, 'HeroB']
    ]);
    // identical account names are one login: the destination's row wins
    expect(merged.checks.some(([kind]) => kind === 'account_duplicate')).toBe(true);
    expect(merged.statements.filter(statement => statement.table === 'kbe_accountinfos'))
      .toHaveLength(1);
    const account = merged.statements.find(statement => statement.table === 'kbe_accountinfos');
    expect(account?.tag).toBe('a');
    expect(account?.args.slice(0, 3)).toEqual(['alice', 'pw', 'alice@demo']);
    expect(merged.serverlog).toBeTruthy();
  });

  it('remaps an owner-scoped row into the owner group band', () => {
    const result = runPlan({ a: { ...group(1, 1, 'A', 'a') }, b: { ...group(2, 2, 'B', 'b'), tbl_Item: [{ id: '5', sm_ownerDbid: '2' }] } },
      ['a', 'b']);
    expect(typeof result, String(result)).toBe('object');
    const items = (result as Plan).statements.filter(statement => statement.table === 'tbl_Item');
    expect(items.map(statement => [statement.tag, ...statement.args])).toEqual([['b', String(ID_STRIDE + 5), 2]]);
  });

  it('bands a join beside a kept row onto a number of its own', () => {
    // A group merged once has rows in its band: its 100000009 stays the
    // world id 100000009 (a child names it there). Its later join's 200000001
    // is a whole band past its own: this merge's band already holds 1 under
    // its avatar 2, so it goes a number on
    const plan = runPlan({
      a: { ...group(101, 7, 'HeroA', 'alice') },
      b: { ...group(202, 2, 'HeroB', 'bob'), tbl_Avatar: [
        { id: String(ID_STRIDE + 9), sm_autoLoad: '1', sm_ownerDbid: '1', name: hex('Kept') },
        { id: String(2 * ID_STRIDE + 1), sm_autoLoad: '1', sm_ownerDbid: '1', name: hex('Far') }] }
    }, ['a', 'b']);
    expect(typeof plan, String(plan)).toBe('object');
    const avatars = (plan as Plan).statements.filter(statement => statement.table === 'tbl_Avatar')
      .map(statement => [statement.tag, ...statement.args]);
    expect(avatars).toEqual([
      ['a', '7', '0', 1, 'HeroA'],
      ['b', String(ID_STRIDE + 9), '0', 1, 'Kept'],
      ['b', String(ID_STRIDE + 1), '0', 1, 'Far']
    ]);
  });

  it('keeps the numbers of a group already banded', () => {
    // a group a merge ran into names its rows by band 1 (its account
    // 100000001, its avatar 100000001): merged again, they keep them
    const plan = runPlan({
      a: group(101, 7, 'HeroA', 'alice'),
      b: { ...group(ID_STRIDE + 202, ID_STRIDE + 7, 'HeroB', 'bob'),
        tbl_Item: [{ id: String(ID_STRIDE + 9), sm_ownerDbid: '2' }] }
    }, ['a', 'b']);
    expect(typeof plan, String(plan)).toBe('object');
    const merged = plan as Plan;
    const ids = merged.statements.filter((s) => s.tag === 'b' && (s.table === 'tbl_Account' || s.table === 'tbl_Avatar'))
      .map((s) => s.args[0]);
    expect(ids).toEqual(expect.arrayContaining(['100000001', '100000001']));
  });

  it('keeps the accounts of a group merged twice in its own band', () => {
    // a merge into a group run again first merges that group alone: its
    // untouched 100000001.. stay band 1 and its later join's rows are band-2
    // world ids (02). The merge on reads both: the join's rows go this
    // merge's band 1 (200000005 -> 100000005, 200000006 -> 100000006), an
    // account row beside a kept row of its number moving with it
    const plan = runPlan({
      a: group(101, 7, 'HeroA', 'alice'),
      b: { ...group(202, 200, 'HeroB', 'bob'), kbe_accountinfos: [],
        // its band-2 avatars (a join folded in earlier) are 200000005 and
        // 200000006, its band-2 account 200000005 beside the kept 100000005
        tbl_Account: [{ id: String(ID_STRIDE + 200), accountName: hex('bob') },
          { id: String(ID_STRIDE + 5), accountName: hex('bob2') },
          { id: String(2 * ID_STRIDE + 5), accountName: hex('bob3') }],
        tbl_Avatar: [{ id: String(ID_STRIDE + 200), sm_autoLoad: '1', sm_ownerDbid: '1', name: hex('HeroB') },
          { id: String(2 * ID_STRIDE + 5), sm_autoLoad: '0', sm_ownerDbid: '1', name: hex('B5') },
          { id: String(2 * ID_STRIDE + 6), sm_autoLoad: '0', sm_ownerDbid: '1', name: hex('B6') }] }
    }, ['a', 'b']);
    expect(typeof plan, String(plan)).toBe('object');
    const ids = (table: string) => (plan as Plan).statements.filter(s => s.tag === 'b' && s.table === table)
      .map(s => s.args[0]);
    expect(ids('tbl_Account')).toEqual([String(ID_STRIDE + 200), String(ID_STRIDE + 5), String(ID_STRIDE + 5)]);
    expect(ids('tbl_Avatar')).toEqual([String(ID_STRIDE + 200), String(ID_STRIDE + 5), String(ID_STRIDE + 6)]);
  });

  it('refuses a group whose rows of one plane share an id', () => {
    // A number must be one row's in a group (its avatar 7 beside its item
    // 9s): an item 9 kept at 9 and an item 100000009 (a row a merge placed
    // in band 1's item 9) name the same number of the group's items --
    // refused, not silently renumbered.
    const plan = runPlan({
      a: group(101, 7, 'HeroA', 'alice'),
      b: { ...group(202, 7, 'HeroB', 'bob'), tbl_Item: [
        { id: '9', sm_ownerDbid: '2' }, { id: String(ID_STRIDE + 9), sm_ownerDbid: '2' }] }
    }, ['a', 'b']);
    expect(typeof plan, 'refused').toBe('string');
    expect(plan).toContain('tbl_Item id');
    expect(plan).toContain('share one id space');
  });

  it('keeps a destination row an earlier merge placed in its band', () => {
    // The destination is a realm merged before: avatar 100000002 (a row a
    // group merged in before) stays; a group-local id the destination did
    // not mark would give way to the source's own (the tool refuses the
    // clash rather than overwrite): here no group-local 2 collides.
    const plan = runPlan({
      a: { ...group(101, 7, 'HeroA', 'alice'), tbl_Avatar: [
        { id: '7', sm_autoLoad: '1', sm_ownerDbid: '1', name: hex('HeroA') },
        { id: String(ID_STRIDE + 2), sm_autoLoad: '1', sm_ownerDbid: '1', name: hex('Kept') }] },
      kode_demo_join: { ...group(202, 9, 'HeroB', 'bob') }
    }, ['a', 'kode_demo_join']);
    expect(typeof plan, String(plan)).toBe('object');
    const avatars = (plan as Plan).statements.filter(statement => statement.table === 'tbl_Avatar')
      .map(statement => [statement.tag, ...statement.args]);
    expect(avatars).toEqual([
      ['a', '7', '0', 1, 'HeroA'],
      ['a', String(ID_STRIDE + 2), '0', 1, 'Kept'],
      ['kode_demo_join', String(ID_STRIDE + 9), '0', 1, 'HeroB']
    ]);
  });

  it('points a child at the row its parent became', () => {
    // The children hang under the second group's item 9 (an owner-scoped
    // row): they follow it into its band, and parentID names the item row
    // their parent became (every group has an item 9 of its own: the storage
    // value alone would name the wrong one).
    const plan = runPlan({
      a: { ...group(101, 7, 'HeroA', 'alice'), tbl_Item: [{ id: '4', sm_ownerDbid: '1' }] },
      kode_demo_join: { ...group(202, 9, 'HeroB', 'bob'), tbl_Item_pets: [{ id: '4', parentID: '9', sm_ownerDbid: '1' }],
        tbl_Item_children: [{ id: '5', parentID: '9', sm_ownerDbid: '1' }], tbl_Item: [{ id: '9', sm_ownerDbid: '1' }] }
    }, ['a', 'kode_demo_join']);
    expect(typeof plan, String(plan)).toBe('object');
    expect((plan as Plan).warnings.filter(warning => warning.includes('another group'))).toEqual([]);
    // tbl_Item_pets (the player's pets) hangs under tbl_Item, its name
    // minus the child part (the engine writes no table of its own for
    // pets): its row names its item's new id
    const petStatements = (plan as Plan).statements.filter(statement => statement.table === 'tbl_Item_pets');
    expect(petStatements.map(statement => [statement.tag, ...statement.args])).toEqual([
      ['kode_demo_join', '4', String(ID_STRIDE + 9), '2']
    ]);
    const pets = (plan as Plan).statements.filter(statement => statement.table === 'tbl_Item_children');
    expect(pets.map(statement => [statement.tag, ...statement.args])).toEqual([
      ['kode_demo_join', '5', String(ID_STRIDE + 9), '2']
    ]);
  });

  it('rewrites the destination own avatar reference to the avatar storage id', () => {
    // The destination's sect names its avatar 7: that id stays 7 (a banded
    // 100000007 names no avatar row of the merge).
    const plan = runPlan({
      a: { ...group(101, 7, 'HeroA', 'alice'), tbl_Sect: [{ id: '5', sm_leaderDbid: '7' }] },
      kode_demo_join: { ...group(202, 9, 'HeroB', 'bob'), tbl_Sect: [{ id: '5', sm_leaderDbid: '9' }] }
    }, ['a', 'kode_demo_join']);
    expect(typeof plan, String(plan)).toBe('object');
    const sects = (plan as Plan).statements.filter(statement => statement.table === 'tbl_Sect');
    expect(sects.map(statement => [statement.tag, ...statement.args])).toEqual([
      ['a', '5', '7'],
      ['kode_demo_join', String(ID_STRIDE + 5), String(ID_STRIDE + 9)]
    ]);
  });

  it('keeps the destination own linked rows verbatim', () => {
    const plan = runPlan({
      a: { ...group(101, 7, 'HeroA', 'alice'), tbl_Item: [{ id: '11', sm_ownerDbid: '7' }] },
      kode_demo_join: { ...group(202, 9, 'HeroB', 'bob'), tbl_Item: [{ id: '11', sm_ownerDbid: '9' }] }
    }, ['a', 'kode_demo_join']);
    expect(typeof plan, String(plan)).toBe('object');
    const items = (plan as Plan).statements.filter(statement => statement.table === 'tbl_Item');
    expect(items.map(statement => [statement.tag, ...statement.args])).toEqual([
      ['a', '11', 7],
      ['kode_demo_join', String(ID_STRIDE + 11), 9]
    ]);
  });

  it('moves the contents of an owner group bag into its band', () => {
    // tbl_StorageBag is under tbl_Storage (another item) but has no parentID:
    // it is no child, so it is owner-scoped and moves into its band.
    // tbl_StorageBag_contents is its child by name (storage is not
    // reconstructed as a manager child table): its rows name the bag row
    // they follow (a scoped table's id is its own, beside its owner's).
    const plan = runPlan({
      a: { ...group(1, 1, 'A', 'a'), tbl_StorageBag: [{ id: '9', sm_ownerDbid: '1' }], tbl_Storage: [{ id: '9', sm_ownerDbid: '1' }] },
      b: { ...group(2, 2, 'B', 'b'), tbl_StorageBag: [{ id: '1', sm_ownerDbid: '2' }], tbl_Storage: [{ id: '1', sm_ownerDbid: '2' }],
        tbl_StorageBag_contents: [{ id: '2', parentID: '1', sm_itemId: '1' }] }
    }, ['a', 'b']);
    expect(typeof plan, String(plan)).toBe('object');
    const rows = (plan as Plan).statements.filter(statement => statement.table === 'tbl_StorageBag_contents');
    expect(rows.map(statement => [statement.tag, ...statement.args])).toEqual([
      ['b', '2', String(ID_STRIDE + 1), '1']
    ]);
  });

  it('reads a small child of the source group whose id is one hex byte', () => {
    // The live dump spells a small child id and its parent number as X'1' /
    // X'9': a one-byte literal reads its byte, so the source group's item 9
    // is found and the child follows it into its band (a destination child
    // stays with its own item and is not re-emitted: the table is cleared
    // and re-inserted).
    const plan = runPlan({
      a: { ...group(101, 7, 'HeroA', 'alice'), tbl_Item: [{ id: '7', sm_ownerDbid: '1' }] },
      kode_demo_join: { ...group(202, 9, 'HeroB', 'bob'), tbl_Item_pets: [{ id: "X'1'", parentID: "X'9'" }],
        tbl_Item: [{ id: "X'9'", sm_ownerDbid: '1' }], tbl_Avatar_bag: [{ id: "X'1'", parentID: "X'9'", sm_gold: '1' }] }
    }, ['a', 'kode_demo_join']);
    expect(typeof plan, String(plan)).toBe('object');
    const bags = (plan as Plan).statements.filter(statement => statement.table === 'tbl_Avatar_bag');
    expect(bags.map(statement => [statement.tag, ...statement.args])).toEqual([
      ['kode_demo_join', '1', String(ID_STRIDE + 9), '1']
    ]);
    const pets = (plan as Plan).statements.filter(statement => statement.table === 'tbl_Item_pets');
    expect(pets.map(statement => [statement.tag, ...statement.args])).toEqual([
      ['kode_demo_join', '1', String(ID_STRIDE + 9), null]
    ]);
  });

  it('carries a singleton world row children in the band of its parent', () => {
    // tbl_Activity is declared a singleton (its world rows are copied once);
    // its participants are numbered by their parent: the destination's
    // activity 1 keeps 1 and the source's activity 2 is dropped, so only
    // the destination's participants are kept, under it (band 0).
    const schema = {
      ...SCHEMA,
      tbl_Activity: { columns: ['id', 'sm_activityId', 'sm_autoLoad'], types: types(['id', 'sm_activityId', 'sm_autoLoad']),
        create: create('tbl_Activity', ['id', 'sm_activityId', 'sm_autoLoad']) },
      tbl_Activity_participants: { columns: ['id', 'parentID', 'sm_name'], types: types(['id', 'parentID', 'sm_name']),
        create: create('tbl_Activity_participants', ['id', 'parentID', 'sm_name']) }
    };
    const rows = {
      a: { tbl_Activity: [{ id: '1', sm_activityId: '1' }],
        tbl_Activity_participants: [{ id: '1', parentID: '1', sm_name: hex('x') }] },
      b: { tbl_Activity: [{ id: '2', sm_activityId: '2' }],
        tbl_Activity_participants: [{ id: '1', parentID: '2', sm_name: hex('y') },
          { id: '2', parentID: '9', sm_name: hex('z') }] }
    };
    const res = spawnSync(python, ['-c', [
      'import importlib.util, json, sys',
      `spec = importlib.util.spec_from_file_location("p", ${JSON.stringify(plannerPath)})`,
      'p = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(p)',
      'data = json.loads(sys.argv[1])',
      'schema = json.loads(sys.argv[2])',
      'ns = {}',
      `exec(compile(open(${JSON.stringify(childrenPath)}).read(), "children.py", "exec"), ns)`,
      'singleton = ["tbl_Activity"]',
      'sources = [p.source(t, singleton_tables=singleton) for t in ("a", "b")]',
      'plan = p.plan_merge(schema, data, "a", sources)',
      'children, orphans = ns["merge_children"](p, schema, plan["rows"], "a", ["a", "b"], plan)',
      'statements = plan["statements"] + children',
      'print(json.dumps({"activity": [s["args"] for s in statements if s["table"] == "tbl_Activity"],',
      '  "participants": [s["args"] for s in statements',
      '                   if s["table"] == "tbl_Activity_participants"], "orphans": orphans}))'
    ].join('\n'), JSON.stringify(rows), JSON.stringify(schema)], { encoding: 'utf8', timeout: 60000 });
    expect(res.stderr).toBe('');
    const out = JSON.parse(res.stdout) as { activity: unknown[]; participants: unknown[]; orphans: string[] };
    expect(out.activity).toEqual([[1, '1', null]]);
    expect(out.participants).toEqual([['1', '1', 'x']]);
    // the source's own rows are not the destination's (no orphan keeps them)
    expect(out.orphans).toEqual([]);
  });
  it('hangs a field list under its field row, under the entity', () => {
    // tbl_Avatar_skillSlots holds one row per avatar (ids of its own, not the
    // avatar's); its slot_list names those ids. Read as avatar children, the
    // 14th slot row would be another avatar (no avatar 14); read under the
    // field table's root, each list row follows the group of its field row
    const plan = runPlan({
      a: group(101, 1, 'HeroA', 'alice'),
      b: { ...group(202, 14, 'HeroB', 'bob'),
        tbl_Avatar_skillSlots: [{ id: '14', parentID: '14', sm_autoLoad: '0', sm_count: '1' }],
        tbl_Avatar_skillSlots_slot_list: [{ id: '14', parentID: '14', sm_autoLoad: '0', sm_value: '1' }] }
    }, ['a', 'b'], 'plan', {
      tbl_Avatar_skillSlots: ['id', 'parentID', 'sm_autoLoad', 'sm_count'],
      tbl_Avatar_skillSlots_slot_list: ['id', 'parentID', 'sm_autoLoad', 'sm_value']
    });
    expect(typeof plan, String(plan)).toBe('object');
    expect((plan as Plan).warnings.filter(warning => warning.includes('no tbl_Avatar row'))).toEqual([]);
    const slots = (plan as Plan).statements.filter(statement => statement.table === 'tbl_Avatar_skillSlots');
    expect(slots.map(statement => [statement.tag, ...statement.args])).toEqual([
      ['b', 14, 14, '0', '1']]);
    const lists = (plan as Plan).statements.filter(statement => statement.table === 'tbl_Avatar_skillSlots_slot_list');
    // the list row names the field row by its b-table id (field rows keep
    // theirs, in the plane's set beside the avatar's own), its own id its
    // own serial (the engine's bigint id column: carried as the dump spells
    // it, not live bigint metadata)
    expect(lists.map(statement => [statement.tag, ...statement.args.map(String)])).toEqual([
      ['b', '14', '14', '0', '1']]);
  });
  it('refuses a third group: the id bands cover two groups', () => {
    const result = runPlan({
      a: group(1, 1, 'A', 'a'),
      b: group(2, 1, 'B', 'b'),
      c: group(3, 1, 'C', 'c')
    }, ['a', 'b', 'c']);
    expect(result).toMatch(/at most 2 groups/);
  });

});
