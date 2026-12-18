/**
 * DEMO-GAME-042 server-merge planner (scripts/lib/merge-server-db.py): the
 * plan derivation and generated SQL contract run on two-group fixtures with no
 * MySQL (the wrapper's live dump/apply/verification still requires real DBs).
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-merge-plan-'));
const plannerPath = path.join(TEMP, 'merge-server-db.py');
fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'merge-server-db.py'), plannerPath);
const wrapperPath = path.join(__dirname, '..', 'scripts', 'merge-server-db.py');
const python = process.platform === 'win32' ? 'python' : 'python3';
const ID_STRIDE = 100_000_000;

const create = (table: string, columns: string[]): string =>
  `CREATE TABLE \`${table}\` (${columns.map(column => `\`${column}\` varint(10)`).join(', ')})`;

const TABLES: [string, string[]][] = [
  ['kbe_serverlog', ['id', 'serverGroupID']],
  ['kbe_accountinfos', ['accountName', 'password', 'email', 'entityDBID']],
  ['tbl_Account', ['id', 'accountName']],
  ['tbl_Avatar', ['id', 'sm_autoLoad', 'sm_ownerDbid', 'name']],
  ['tbl_Item_pets', ['id', 'parentID', 'sm_ownerDbid']]
];
const SCHEMA: Record<string, { columns: string[]; create: string }> = Object.fromEntries(
  TABLES.map(([table, columns]) => [table, { columns, create: create(table, columns) }])
);

/** Strings arrive as their X'..' hex form (the mysql --batch dump shape). */
const hex = (text: string): string => `X'${Buffer.from(text, 'utf8').toString('hex')}'`;

function group(serverGroupId: number, avatarId: number, name: string, account: string) {
  return {
    kbe_serverlog: [{ id: '1', serverGroupID: String(serverGroupId) }],
    kbe_accountinfos: [{ accountName: hex(account), password: hex('pw'), email: hex(`${account}@demo`), entityDBID: '1' }],
    tbl_Account: [{ id: '1', accountName: hex(account) }],
    tbl_Avatar: [{ id: String(avatarId), sm_autoLoad: '1', sm_ownerDbid: String(avatarId), name: hex(name) }],
    tbl_Item_pets: [{ id: String(avatarId), parentID: String(avatarId), sm_ownerDbid: String(avatarId) }]
  };
}

interface Plan {
  warnings: string[];
  checks: [string, string][];
  serverlog: Record<string, unknown>;
  statements: { table: string; tag: string; args: unknown[] }[];
}

const runner = (mode: 'plan' | 'full' = 'plan'): string => [
  'import importlib.util, json, sys',
  `mode = ${JSON.stringify(mode)}`,
  `spec = importlib.util.spec_from_file_location("p", ${JSON.stringify(plannerPath)})`,
  'p = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(p)',
  'data = json.loads(sys.argv[1])',
  'try:',
  '    plan = p.plan_merge(data["schema"], data["rows"], data["tags"][0], [p.source(t) for t in data["tags"]])',
  'except p.MergeError as error:',
  '    print("REFUSED:" + str(error))',
  '    raise SystemExit(0)',
  'if mode == "full":',
  '    p.check_fresh_ids(plan, plan["roles"])',
  'checks = [list(check) for check in plan["checks"]]',
  'json.dump({k: plan[k] for k in ("warnings", "serverlog", "statements")} | {"checks": checks}, sys.stdout)'
].join('\n');

/** Run plan_merge(rows, destination, source(tag)...); a MergeError comes back as its text. */
function runPlan(groups: Record<string, unknown>, tags: string[], mode: 'plan' | 'full' = 'plan'): Plan | string {
  const res = spawnSync(python, ['-c', runner(mode), JSON.stringify({ schema: SCHEMA, rows: groups, tags })],
    { encoding: 'utf8', timeout: 60000 });
  expect(res.error, String(res.error)).toBeUndefined();
  const out = res.stdout.trim();
  return out.startsWith('REFUSED:') ? out.slice('REFUSED:'.length) : JSON.parse(out) as Plan;
}

describe('merge-server-db planner (DEMO-GAME-042)', () => {
  it('renders AUTO_INCREMENT changes before the atomic DML transaction', () => {
    const script = [
      'import json, runpy, sys',
      `module = runpy.run_path(${JSON.stringify(wrapperPath)})`,
      'data = json.loads(sys.stdin.read())',
      'print(module["render"](data["plan"], data["schemas"], data["dest"]))'
    ].join('\n');
    const input = {
      dest: 'merged',
      plan: {
        statements: [{ table: 'tbl_Avatar', args: [100000007, 0, 'Hero'] }],
        autoIncrement: { tbl_Avatar: 100000008 },
        clear: ['kbe_serverlog'],
        serverlog: { id: 1, serverGroupID: 4, isShareDB: 0, heartbeatTime: 123 }
      },
      schemas: {
        tbl_Avatar: { columns: ['id', 'sm_autoLoad', 'name'] },
        kbe_serverlog: { columns: ['id', 'serverGroupID', 'isShareDB', 'heartbeatTime'] }
      }
    };
    const result = spawnSync(python, ['-c', script], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      timeout: 60000
    });
    expect(result.error, String(result.error)).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const sql = result.stdout;
    const counter = sql.indexOf('ALTER TABLE `merged`.`tbl_Avatar` AUTO_INCREMENT = 100000008;');
    const begin = sql.indexOf('START TRANSACTION;');
    const clear = sql.indexOf('DELETE FROM `merged`.`tbl_Avatar`;');
    const insert = sql.indexOf('INSERT INTO `merged`.`tbl_Avatar`');
    const commit = sql.lastIndexOf('COMMIT;');
    expect(counter).toBeGreaterThanOrEqual(0);
    expect(counter).toBeLessThan(begin);
    expect(begin).toBeLessThan(clear);
    expect(clear).toBeLessThan(insert);
    expect(insert).toBeLessThan(commit);
    expect(commit).toBe(sql.trimEnd().length - 'COMMIT;'.length);
  });

  it('bands the second group ids, merges a duplicate account name, keeps one serverlog row', () => {
    const plan = runPlan({
      kode_demo: group(101, 7, 'HeroA', 'alice'),
      kode_demo_join: group(202, 7, 'HeroB', 'alice')
    }, ['kode_demo', 'kode_demo_join']);
    expect(typeof plan, String(plan)).toBe('object');
    const merged = plan as Plan;
    // group 2's avatar id 7 lands in its own band: no id clash with group 1
    const avatarIds = merged.statements.filter(statement => statement.table === 'tbl_Avatar')
      .map(statement => [statement.tag, ...statement.args]);
    expect(avatarIds).toEqual([
      ['kode_demo', String((ID_STRIDE * 1) + 7), '0', String(ID_STRIDE + 7), 'HeroA'],
      ['kode_demo_join', String(2 * (ID_STRIDE * 1) + 7), '0', String(2 * ID_STRIDE + 7), 'HeroB']
    ]);
    // identical account names are one login: the destination's row wins
    expect(merged.checks.some(([kind]) => kind === 'account_duplicate')).toBe(true);
    expect(merged.statements.filter(statement => statement.table === 'kbe_accountinfos'))
      .toHaveLength(1);
    const account = merged.statements.find(statement => statement.table === 'kbe_accountinfos');
    expect(account?.tag).toBe('kode_demo');
    expect(account?.args.slice(0, 3)).toEqual(['alice', 'pw', 'alice@demo']);
    expect(merged.serverlog).toBeTruthy();
  });

  it('remaps an owner-scoped row into the owner group band', () => {
    const result = runPlan({ a: { ...group(1, 1, 'A', 'a'), tbl_Item_pets: [{ id: '5', parentID: '1', sm_ownerDbid: '1' }] } }, ['a']);
    expect(typeof result, String(result)).toBe('object');
    const pets = (result as Plan).statements.filter(statement => statement.table === 'tbl_Item_pets');
    expect(pets.map(statement => statement.args)).toEqual([[String(ID_STRIDE + 5), 1, String(ID_STRIDE + 1)]]);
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
