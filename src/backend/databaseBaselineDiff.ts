/**
 * Offline persisted-column baseline diff (IDE-CHANGE-003): the def-derived
 * tables of a BASELINE assets root against the CURRENT def-derived tables of
 * the same entity — no database connection on either side. Reuses the
 * databaseSchemaCore derivation upstream and the databaseSchemaImpact
 * three-state diff per table pair; this module adds only table matching and
 * the report rendering (each type change lands with its table.column and the
 * def declaration position from the current side).
 *
 * Honesty boundaries: synthetic engine columns stay out of the impact face
 * (previewEntitySchemaImpact already drops them); a table present on only one
 * side is reported as a whole-table face instead of a fabricated per-column
 * diff; unreadable sides are the caller's honest-miss problem (null tables
 * never reach here).
 */

import {
  previewEntitySchemaImpact,
  type EntitySchemaImpact,
  type SchemaImpactEntry
} from './databaseSchemaImpact';
import type { TableFieldDescriptor, TableSchemaDescriptor } from './databaseSchemaCore';

export type BaselineTableStatus = 'changed' | 'baseline-only' | 'current-only';

export interface BaselineTableDiff {
  name: string;
  kind: TableSchemaDescriptor['kind'];
  status: BaselineTableStatus;
  /** Present only for status 'changed' (previewEntitySchemaImpact output). */
  impact?: EntitySchemaImpact;
  baselineTable?: TableSchemaDescriptor;
  currentTable?: TableSchemaDescriptor;
}

/** Table matching by name over the union (sorted), per-pair impact diff. */
export function diffBaselineTables(
  baselineTables: readonly TableSchemaDescriptor[],
  currentTables: readonly TableSchemaDescriptor[]
): BaselineTableDiff[] {
  const baselineByName = new Map(baselineTables.map(table => [table.name, table]));
  const currentByName = new Map(currentTables.map(table => [table.name, table]));
  const names = [...new Set([...baselineByName.keys(), ...currentByName.keys()])]
    .sort((a, b) => a.localeCompare(b));
  const diffs: BaselineTableDiff[] = [];
  for (const name of names) {
    const baselineTable = baselineByName.get(name);
    const currentTable = currentByName.get(name);
    if (baselineTable && currentTable) {
      diffs.push({
        name,
        kind: currentTable.kind,
        status: 'changed',
        impact: previewEntitySchemaImpact(baselineTable, currentTable),
        baselineTable,
        currentTable
      });
    } else if (baselineTable) {
      diffs.push({ name, kind: baselineTable.kind, status: 'baseline-only', baselineTable });
    } else if (currentTable) {
      diffs.push({ name, kind: currentTable.kind, status: 'current-only', currentTable });
    }
  }
  return diffs;
}

/** Current-side field lookup for one table: column name -> declaration site. */
function currentFieldsByName(table: TableSchemaDescriptor): Map<string, TableFieldDescriptor> {
  return new Map(table.fields.map(field => [field.name, field]));
}

function declarationText(field: TableFieldDescriptor | undefined): string {
  if (!field) {
    return '';
  }
  return `  声明位置: ${field.source.filePath}:${field.source.line}`;
}

function renderEntry(entry: SchemaImpactEntry, currentField: TableFieldDescriptor | undefined): string[] {
  if (entry.change === 'added') {
    return [`  + ${entry.field} ${entry.after ?? ''}(当前 def 有,基线无)`];
  }
  if (entry.change === 'removed') {
    return [`  - ${entry.field} ${entry.before ?? ''}(基线有,当前 def 无)`];
  }
  return [
    `  ~ ${entry.field} ${entry.before ?? ''} → ${entry.after ?? ''}(类型变化)`,
    declarationText(currentField)
  ];
}

export interface DatabaseBaselineReportInput {
  entityName: string;
  baselineRootPath: string;
  currentRootPath: string;
  baselineTables: readonly TableSchemaDescriptor[];
  currentTables: readonly TableSchemaDescriptor[];
}

/**
 * Full output-channel report. Chinese copy, same style as the schema impact
 * family; the offline/no-connection face is stated in the header, and every
 * type change carries its column plus the current-side declaration position.
 */
export function renderDatabaseBaselineReport(input: DatabaseBaselineReportInput): string {
  const diffs = diffBaselineTables(input.baselineTables, input.currentTables);
  const lines: string[] = [];
  lines.push(`===== KBEngine 数据库基线对比 ${input.entityName}(离线,IDE-CHANGE-003) =====`);
  lines.push(`基线资产根: ${input.baselineRootPath}`);
  lines.push(`当前资产根: ${input.currentRootPath}`);
  lines.push('对照:基线 def 推导虚拟 schema ↔ 当前 def 推导虚拟 schema(两侧均不连数据库,只读推导):');

  const changed = diffs.filter(diff => diff.status === 'changed');
  const baselineOnly = diffs.filter(diff => diff.status === 'baseline-only');
  const currentOnly = diffs.filter(diff => diff.status === 'current-only');

  for (const diff of changed) {
    lines.push(`-- 表 ${diff.name} --`);
    const fieldsByName = diff.currentTable ? currentFieldsByName(diff.currentTable) : new Map<string, TableFieldDescriptor>();
    const entries = diff.impact?.entries ?? [];
    if (entries.length === 0) {
      lines.push('  (无结构差异——基线与当前推导列一致)');
      continue;
    }
    for (const entry of entries) {
      lines.push(...renderEntry(entry, fieldsByName.get(entry.field)));
    }
    lines.push(`  (共 ${entries.length} 项)`);
  }
  for (const diff of baselineOnly) {
    lines.push(`-- 表 ${diff.name} --`);
    lines.push('  (基线有此表,当前 def 已无——按当前 def 同步将整表移除)');
  }
  for (const diff of currentOnly) {
    lines.push(`-- 表 ${diff.name} --`);
    lines.push('  (当前 def 新增此表,基线无——按当前 def 同步将整表新建)');
  }
  if (diffs.length === 0) {
    lines.push('  (两侧都没有该实体的表——检查基线资产根里是否有该实体的 .def)');
  }

  const totalEntries = changed.reduce((sum, diff) => sum + (diff.impact?.entries.length ?? 0), 0);
  const dirtyTables = changed.filter(diff => (diff.impact?.entries.length ?? 0) > 0).length;
  lines.push(`(共 ${diffs.length} 表,其中 ${dirtyTables} 表有列差异 ${totalEntries} 项;只读推导预览,不执行任何 DDL/写库)`);
  return lines.join('\n');
}
