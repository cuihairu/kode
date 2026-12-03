/**
 * IDE-CHANGE-003 offline database baseline compare: pure-core gate
 * (diffBaselineTables table matching + renderDatabaseBaselineReport line
 * faces) and the command-orchestration face with stub deps (honest guards,
 * zero side effects on cancel, happy-path channel report). Descriptors are
 * hand-built in the same shape the real derivation emits (same fixtures as
 * databaseSchemaImpactCommand.test.ts).
 */
import { describe, expect, it } from 'vitest';
import {
  diffBaselineTables,
  renderDatabaseBaselineReport
} from '../src/backend/databaseBaselineDiff';
import {
  runDatabaseBaselineCompareCommand,
  type DatabaseBaselineCompareDeps
} from '../src/databaseBaselineCompareCommand';
import type { TableFieldDescriptor, TableSchemaDescriptor } from '../src/backend/databaseSchemaCore';

const DEF_PATH = '/ws/scripts/entity_defs/Hero.def';

const field = (name: string, typeLabel: string, line: number, synthetic = false): TableFieldDescriptor => ({
  name,
  typeLabel,
  sourcePath: `Hero.${name}`,
  source: { filePath: DEF_PATH, line, path: name, category: 'entity' },
  identifier: false,
  ...(synthetic ? { synthetic: true } : {})
});

const table = (name: string, kind: TableSchemaDescriptor['kind'], fields: TableFieldDescriptor[]): TableSchemaDescriptor => ({
  name,
  kind,
  title: 'Hero',
  source: { filePath: DEF_PATH, line: 1, path: 'Hero', category: 'entity' },
  fields
});

const BASELINE_TABLE = table('tbl_Hero', 'entity', [
  field('id', 'bigint unsigned', 1, true),
  field('sm_hp', 'int unsigned', 3),
  field('sm_old', 'varchar(64)', 5)
]);
const CURRENT_TABLE = table('tbl_Hero', 'entity', [
  field('id', 'bigint unsigned', 1, true),
  field('sm_hp', 'bigint unsigned', 3),
  field('sm_level', 'smallint unsigned', 8)
]);

const REPORT_INPUT = {
  entityName: 'Hero',
  baselineRootPath: '/baseline/assets',
  currentRootPath: '/ws',
  baselineTables: [BASELINE_TABLE],
  currentTables: [CURRENT_TABLE]
};

describe('diffBaselineTables(表匹配纯面)', () => {
  it('同名表成对 diff,单侧表按整表状态报告', () => {
    const subBaseline = table('tbl_Hero_ITEMS', 'array', [field('sm_item', 'varchar(32)', 12)]);
    const subCurrent = table('tbl_Hero_ITEMS', 'array', [field('sm_item', 'varchar(64)', 12)]);
    const diffs = diffBaselineTables(
      [BASELINE_TABLE, subBaseline],
      [CURRENT_TABLE, subCurrent]
    );
    expect(diffs.map(diff => diff.name)).toEqual(['tbl_Hero', 'tbl_Hero_ITEMS']);
    expect(diffs.every(diff => diff.status === 'changed')).toBe(true);
    // Sub-table type change lands even though the root table also has changes.
    expect(diffs[1].impact?.entries).toEqual([
      { field: 'sm_item', change: 'type-changed', before: 'varchar(32)', after: 'varchar(64)' }
    ]);

    const oneSided = diffBaselineTables([BASELINE_TABLE], []);
    expect(oneSided).toHaveLength(1);
    expect(oneSided[0]).toMatchObject({ name: 'tbl_Hero', status: 'baseline-only' });
    expect(oneSided[0].impact).toBeUndefined();

    const onlyCurrent = diffBaselineTables([], [CURRENT_TABLE]);
    expect(onlyCurrent[0]).toMatchObject({ name: 'tbl_Hero', status: 'current-only' });
  });
});

describe('renderDatabaseBaselineReport(逐行报告)', () => {
  it('类型变化落点直达表列 + 当前侧声明位置;合成列不进影响面', () => {
    const report = renderDatabaseBaselineReport(REPORT_INPUT);
    expect(report).toContain('===== KBEngine 数据库基线对比 Hero(离线,IDE-CHANGE-003) =====');
    expect(report).toContain('基线资产根: /baseline/assets');
    expect(report).toContain('当前资产根: /ws');
    expect(report).toContain('两侧均不连数据库,只读推导');
    expect(report).toContain('~ sm_hp int unsigned → bigint unsigned(类型变化)');
    expect(report).toContain(`声明位置: ${DEF_PATH}:3`);
    expect(report).toContain('+ sm_level smallint unsigned(当前 def 有,基线无)');
    expect(report).toContain('- sm_old varchar(64)(基线有,当前 def 无)');
    expect(report).toContain('(共 3 项)');
    // Synthetic engine column excluded even on the diffed table.
    expect(report).not.toContain('id');
    expect(report).toContain('(共 1 表,其中 1 表有列差异 3 项;只读推导预览,不执行任何 DDL/写库)');
  });

  it('无差异如实说无;单侧整表面孔各就位', () => {
    const same = table('tbl_Hero', 'entity', [field('sm_hp', 'int unsigned', 3)]);
    const clean = renderDatabaseBaselineReport({
      ...REPORT_INPUT,
      baselineTables: [same],
      currentTables: [same]
    });
    expect(clean).toContain('(无结构差异——基线与当前推导列一致)');
    expect(clean).toContain('(共 1 表,其中 0 表有列差异 0 项');

    const baselineOnly = renderDatabaseBaselineReport({
      ...REPORT_INPUT,
      baselineTables: [BASELINE_TABLE],
      currentTables: []
    });
    expect(baselineOnly).toContain('(基线有此表,当前 def 已无——按当前 def 同步将整表移除)');

    const currentOnly = renderDatabaseBaselineReport({
      ...REPORT_INPUT,
      baselineTables: [],
      currentTables: [CURRENT_TABLE]
    });
    expect(currentOnly).toContain('(当前 def 新增此表,基线无——按当前 def 同步将整表新建)');
  });

  it('两侧都无表时如实指引查基线资产根', () => {
    const empty = renderDatabaseBaselineReport({
      ...REPORT_INPUT,
      baselineTables: [],
      currentTables: []
    });
    expect(empty).toContain('(两侧都没有该实体的表——检查基线资产根里是否有该实体的 .def)');
  });
});

type DepsOverrides = Partial<DatabaseBaselineCompareDeps>;

const makeDeps = (overrides: DepsOverrides = {}): DatabaseBaselineCompareDeps & {
  channelLines: string[];
  pickedRootCalled: () => boolean;
} => {
  const channelLines: string[] = [];
  let pickedRootCalled = false;
  const deps: DatabaseBaselineCompareDeps = {
    resolveEntityName: () => 'Hero',
    resolveCurrentRoot: () => '/ws',
    resolveEntityTables: (entityName, rootPath) =>
      rootPath === '/baseline/assets' ? [BASELINE_TABLE] :
      rootPath === '/ws' ? [CURRENT_TABLE] :
      null,
    pickBaselineRoot: async () => {
      pickedRootCalled = true;
      return '/baseline/assets';
    },
    showInformationMessage: () => undefined,
    showWarningMessage: () => undefined,
    showErrorMessage: () => undefined,
    channel: {
      appendLine: line => channelLines.push(line),
      show: () => undefined
    },
    ...overrides
  };
  return { ...deps, channelLines, pickedRootCalled: () => pickedRootCalled };
};

describe('runDatabaseBaselineCompareCommand(编排面,stub deps)', () => {
  it('无活动 .def 如实提示,零副作用', async () => {
    const deps = makeDeps({ resolveEntityName: () => undefined });
    await runDatabaseBaselineCompareCommand(deps);
    expect(deps.channelLines).toEqual([]);
    expect(deps.pickedRootCalled()).toBe(false);
  });

  it('当前侧无根/取消对话框/单侧不可读:各口如实,零报告', async () => {
    const noRoot = makeDeps({ resolveCurrentRoot: () => null });
    await runDatabaseBaselineCompareCommand(noRoot);
    expect(noRoot.channelLines).toEqual([]);

    const cancelled = makeDeps({ pickBaselineRoot: async () => undefined });
    await runDatabaseBaselineCompareCommand(cancelled);
    expect(cancelled.channelLines).toEqual([]);

    const unreadable = makeDeps({
      resolveEntityTables: (_entityName, rootPath) => (rootPath === '/ws' ? [CURRENT_TABLE] : null)
    });
    await runDatabaseBaselineCompareCommand(unreadable);
    expect(unreadable.channelLines).toEqual([]);
  });

  it('双方可读:报告落通道 + 差异摘要消息', async () => {
    const deps = makeDeps();
    await runDatabaseBaselineCompareCommand(deps);
    expect(deps.channelLines.join('\n')).toContain('KBEngine 数据库基线对比 Hero(离线,IDE-CHANGE-003)');
    expect(deps.channelLines.join('\n')).toContain('~ sm_hp int unsigned → bigint unsigned(类型变化)');
  });
});
