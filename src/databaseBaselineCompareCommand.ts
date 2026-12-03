/**
 * Offline database baseline compare command (IDE-CHANGE-003): the def-derived
 * tables of a user-picked BASELINE assets root against the def-derived tables
 * of the CURRENT workspace for the active entity — no database connection on
 * either side (the reuse contract: existing schema derivation
 * getDatabaseSchemaSnapshot + impact preview previewEntitySchemaImpact).
 * Orchestrates honest guards (active .def, baseline root picked, both sides
 * readable) and lands the report in the output channel; entity selection =
 * active .def editor only (same face as the schema impact command's default),
 * the baseline root comes from a folder picker — this command never
 * fabricates a baseline.
 */

import {
  diffBaselineTables,
  renderDatabaseBaselineReport,
  type BaselineTableDiff
} from './backend/databaseBaselineDiff';
import type { TableSchemaDescriptor } from './backend/databaseSchemaCore';

/** UI/injection face (mirrors SchemaImpactCommandDeps; zero vscode import). */
export interface DatabaseBaselineCompareDeps {
  resolveEntityName(): string | undefined;
  /** Current-side root (workspace folder of the active .def). */
  resolveCurrentRoot(): string | null;
  /** def-derived tables for an entity under an assets root (null = unreadable). */
  resolveEntityTables(entityName: string, rootPath: string): TableSchemaDescriptor[] | null;
  /** Folder picker for the baseline assets root (undefined = cancelled). */
  pickBaselineRoot(): Promise<string | undefined>;
  showInformationMessage(message: string): unknown;
  showWarningMessage(message: string): unknown;
  showErrorMessage(message: string): unknown;
  channel: { appendLine(line: string): void; show(preserveFocus?: boolean): void };
}

const summarize = (diffs: readonly BaselineTableDiff[]): string => {
  const changed = diffs.filter(diff => diff.status === 'changed');
  const dirty = changed.filter(diff => (diff.impact?.entries.length ?? 0) > 0);
  if (dirty.length === 0) {
    return '数据库基线对比完成:当前 def 与基线推导结构一致';
  }
  return `数据库基线对比完成:${dirty.length} 表存在列差异,报告已写入输出通道`;
};

export async function runDatabaseBaselineCompareCommand(deps: DatabaseBaselineCompareDeps): Promise<void> {
  const entityName = deps.resolveEntityName();
  if (!entityName) {
    deps.showInformationMessage('数据库基线对比未执行:请先把光标放在实体 .def 编辑器里(离线对比,不连数据库)');
    return;
  }
  const currentRoot = deps.resolveCurrentRoot();
  if (!currentRoot) {
    deps.showWarningMessage(`数据库基线对比未执行:定位不到 ${entityName} 所在的资产根(打开工作区里的 .def 再试)`);
    return;
  }
  const baselineRoot = await deps.pickBaselineRoot();
  if (!baselineRoot) {
    deps.showInformationMessage('已取消:未选基线资产根,未做任何对比');
    return;
  }
  // Both sides derive offline from defs; null = no readable def for the
  // entity under that root (honest miss, no fabricated comparison).
  const currentTables = deps.resolveEntityTables(entityName, currentRoot);
  if (!currentTables || currentTables.length === 0) {
    deps.showWarningMessage(`数据库基线对比未执行:当前侧读不到 ${entityName} 的表推导(${currentRoot})`);
    return;
  }
  const baselineTables = deps.resolveEntityTables(entityName, baselineRoot);
  if (!baselineTables || baselineTables.length === 0) {
    deps.showWarningMessage(`数据库基线对比未执行:基线资产根里读不到 ${entityName} 的表推导(${baselineRoot})`);
    return;
  }
  const diffs = diffBaselineTables(baselineTables, currentTables);
  deps.channel.appendLine(
    renderDatabaseBaselineReport({
      entityName,
      baselineRootPath: baselineRoot,
      currentRootPath: currentRoot,
      baselineTables,
      currentTables
    })
  );
  deps.channel.appendLine('');
  deps.channel.show(true);
  deps.showInformationMessage(summarize(diffs));
}
