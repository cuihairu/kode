/**
 * Single-entity schema impact preview command (IDE-REV-019): the real database schema (SHOW FULL COLUMNS,
 * read-only) against the def-derived virtual schema, landing the databaseSchemaImpact diff as a read-only
 * report -- the list of additions/removals/type changes that would happen if the database were synced to the
 * current def. No DDL / database-write path anywhere: queries go through the whitelisted executor, the output is
 * only a list; entity selection = command argument / active .def / registered entity picker; connection and
 * queries go through the IDE-REV-017 guard, timeout/cancellation returned by reason; when the table is not yet
 * in the database, it honestly says "the whole table will be created", no fabricated comparison.
 * IDE-AUD-012: iterate all tables of the entity snapshot (root table + ARRAY/component sub-tables) and compare
 * each read-only -- sub-table changes go into the report; an unchanged root table does not mask sub-table changes.
 */

import {
  normalizeColumnType,
  readTableColumns,
  type QueryColumnInfo,
  type QueryResult
} from './backend/databaseDrift';
import { previewEntitySchemaImpact, type EntitySchemaImpact } from './backend/databaseSchemaImpact';
import type { TableSchemaDescriptor } from './backend/databaseSchemaCore';
import type { DatabaseInterfaceConfig } from './serverConfigMerge';

/**
 * Real database columns -> comparison descriptors: type normalisation (integer display width is not a difference,
 * same criteria as the drift check); engine structure columns are removed with the same criteria as the def-side
 * synthetic list (def changes do not affect engine structure columns, and the reverse comparison should not
 * report id/sm_autoLoad as "removed" either).
 */
export function buildDatabaseTableDescriptor(
  table: string,
  columns: readonly QueryColumnInfo[],
  engineStructuralNames: ReadonlySet<string>
): TableSchemaDescriptor {
  return {
    name: table,
    kind: 'entity',
    title: table,
    source: { filePath: `mysql:${table}`, line: 0, path: table, category: 'entity' },
    fields: columns.map(column => ({
      name: column.name,
      typeLabel: normalizeColumnType(column.type),
      sourcePath: `${table}.${column.name}`,
      source: { filePath: `mysql:${table}`, line: 0, path: column.name, category: 'entity' },
      identifier: false,
      ...(engineStructuralNames.has(column.name) ? { synthetic: true } : {})
    }))
  };
}

/** def-side synthetic field names -> engine structure column list (for same-criteria removal on the database side) */
export function engineStructuralNamesOf(table: TableSchemaDescriptor): Set<string> {
  return new Set(table.fields.filter(field => field.synthetic).map(field => field.name));
}

/** Single-table comparison result: diff, or the whole table will be created (table not in the database, honest, no fabricated comparison) */
export type SchemaTableImpactOutcome =
  | { kind: 'diff'; impact: EntitySchemaImpact }
  | { kind: 'whole-create' };

export interface SchemaImpactTableResult {
  table: TableSchemaDescriptor;
  outcome: SchemaTableImpactOutcome;
}

const tableSectionLabel = (table: TableSchemaDescriptor): string => {
  if (table.kind === 'entity') {
    return `根表 ${table.name}`;
  }
  if (table.kind === 'array') {
    return `子表 ${table.name}(ARRAY)`;
  }
  return `子表 ${table.name}(组件)`;
};

const renderDiffEntries = (impact: EntitySchemaImpact): string[] => {
  if (impact.entries.length === 0) {
    return ['  (无结构差异——def 推导列与真实库列一致)'];
  }
  const lines = impact.entries.map(entry => {
    if (entry.change === 'added') {
      return `  + ${entry.field} ${entry.after ?? ''}(新增:def 有,库无)`;
    }
    if (entry.change === 'removed') {
      return `  - ${entry.field} ${entry.before ?? ''}(移除:库有,def 无)`;
    }
    return `  ~ ${entry.field} ${entry.before ?? ''} → ${entry.after ?? ''}(类型变化)`;
  });
  lines.push(`  (共 ${impact.entries.length} 项)`);
  return lines;
};

const renderWholeCreateBlock = (table: TableSchemaDescriptor): string[] => [
  `表 ${table.name} 还不在库里——按当前 def 同步将整表新建`,
  `(只读预览,不执行任何 DDL/写库;def 推导列 ${table.fields.filter(field => !field.synthetic).length} 项)`
];

/**
 * Report rendering (IDE-AUD-012): per-table results (root table + ARRAY/component sub-tables) all go into the report;
 * a single table keeps the old format (title carries the table name), multiple tables are partitioned by table (an unchanged
 * root table does not mask sub-table changes); read-only declared throughout.
 */
export function formatSchemaImpactReport(
  entityName: string,
  results: SchemaImpactTableResult[]
): string {
  if (results.length === 1) {
    const { table, outcome } = results[0];
    if (outcome.kind === 'whole-create') {
      return [
        `===== KBEngine 结构影响预览 ${entityName}(${table.name}) =====`,
        ...renderWholeCreateBlock(table)
      ].join('\n');
    }
    return [
      `===== KBEngine 结构影响预览 ${entityName}(${table.name}) =====`,
      '对照:真实库结构(SHOW FULL COLUMNS,只读查询) ↔ def 推导虚拟 schema',
      '以下为按当前 def 同步库会发生的结构变更清单(只读预览,不执行任何 DDL/写库):',
      ...renderDiffEntries(outcome.impact)
    ].join('\n');
  }
  const lines = [
    `===== KBEngine 结构影响预览 ${entityName} =====`,
    `对照:真实库结构(SHOW FULL COLUMNS,只读查询) ↔ def 推导虚拟 schema(根表 + 子表 ${results.length - 1})`,
    '以下为按当前 def 同步库会发生的结构变更清单(只读预览,不执行任何 DDL/写库):'
  ];
  for (const { table, outcome } of results) {
    lines.push(`-- ${tableSectionLabel(table)} --`);
    if (outcome.kind === 'whole-create') {
      lines.push(...renderWholeCreateBlock(table));
    } else {
      lines.push(...renderDiffEntries(outcome.impact));
    }
  }
  return lines.join('\n');
}

export interface SchemaImpactConnection {
  runQuery(sql: string): Promise<QueryResult>;
  close(): Promise<void>;
}

/** UI/connection injection face (the vscode window face returns Thenable, uniformly received as unknown) */
export interface SchemaImpactCommandDeps {
  resolveEntityName(): string | undefined;
  /**
   * IDE-AUD-011/012: entity name -> all def-derived tables (root table + ARRAY/component sub-tables; unreadable
   * = null). The reverse lookup is scoped to the current connection's scope root (scopeRootPath = asset root),
   * not the first hit across the workspace (same-named entities in two projects: only the current connection's project counts).
   */
  resolveEntityTables(
    entityName: string,
    scopeRootPath: string | null
  ): TableSchemaDescriptor[] | null;
  /** Current connection resolution (IDE-AUD-011): assetsRoot = the active profile's asset root */
  resolveConnection(): {
    profileId: string;
    config: DatabaseInterfaceConfig;
    assetsRoot: string | null;
  } | null;
  createConnection(
    profileId: string,
    config: DatabaseInterfaceConfig
  ): Promise<SchemaImpactConnection>;
  listEntityNames(): string[];
  showQuickPick(items: string[], options: { placeHolder: string }): unknown;
  showInformationMessage(message: string): unknown;
  showWarningMessage(message: string): unknown;
  showErrorMessage(message: string): unknown;
  channel: { appendLine(line: string): void; show(preserveFocus?: boolean): void };
}

const UNKNOWN_TABLE_PATTERN = /doesn'?t exist|unknown table/i;

export async function runSchemaImpactCommand(deps: SchemaImpactCommandDeps): Promise<void> {
  let entityName = deps.resolveEntityName();
  if (!entityName) {
    const entities = deps.listEntityNames();
    if (entities.length === 0) {
      deps.showInformationMessage('结构影响预览未执行:工作区没有注册实体(也没有打开的 .def 文件)');
      return;
    }
    const picked = (await deps.showQuickPick(entities, {
      placeHolder: '选择要看结构影响预览的实体(只读对照,不执行任何 DDL)'
    })) as string | undefined;
    if (typeof picked !== 'string' || picked.length === 0) {
      deps.showInformationMessage('结构影响预览未执行:未选择实体');
      return;
    }
    entityName = picked;
  }
  // IDE-AUD-011/012: take the current connection first (to get the asset-root scope); the reverse lookup of all entity tables is
  // limited by the scope root -- same-named entities in two projects: only the current connection's project counts; a connection resolution failure degrades honestly first
  const resolved = deps.resolveConnection();
  if (!resolved) {
    deps.showInformationMessage(
      '结构影响预览未执行:读不到引擎数据库配置(检查活动 profile 的引擎根/资产根,或 kbengine.binPath / assetsRoot 设置)'
    );
    return;
  }
  const entityTables = deps.resolveEntityTables(entityName, resolved.assetsRoot);
  if (!entityTables || entityTables.length === 0) {
    deps.showWarningMessage(`读取实体定义失败: ${entityName}(未找到 .def 文件)`);
    return;
  }
  let connection: SchemaImpactConnection;
  try {
    connection = await deps.createConnection(resolved.profileId, resolved.config);
  } catch (error) {
    deps.showErrorMessage(`结构影响预览失败:连不上数据库(${error instanceof Error ? error.message : String(error)})`);
    return;
  }
  try {
    // IDE-AUD-012: iterate all tables of the entity (root table + ARRAY/component sub-tables), comparing each read-only
    // -- sub-table changes go into the report; an unchanged root table does not mask sub-tables; no DDL / database-write path throughout
    const results: SchemaImpactTableResult[] = [];
    for (const entityTable of entityTables) {
      let columns: QueryColumnInfo[];
      try {
        columns = await readTableColumns(
          { runQuery: sql => connection.runQuery(sql) },
          entityTable.name
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (UNKNOWN_TABLE_PATTERN.test(message)) {
          results.push({ table: entityTable, outcome: { kind: 'whole-create' } });
          continue;
        }
        deps.showErrorMessage(`结构影响预览失败:读取表结构失败(${message})`);
        return;
      }
      const databaseTable = buildDatabaseTableDescriptor(
        entityTable.name,
        columns,
        engineStructuralNamesOf(entityTable)
      );
      const impact = previewEntitySchemaImpact(databaseTable, entityTable);
      results.push({ table: entityTable, outcome: { kind: 'diff', impact } });
    }
    deps.channel.appendLine(formatSchemaImpactReport(entityName, results));
    deps.channel.show(true);
  } finally {
    await connection.close();
  }
}
