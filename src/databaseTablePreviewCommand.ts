/**
 * Single-table read-only preview command orchestration (IDE-REV-016): take the real connection via the IDE-REV-015 profile
 * connection ledger -> SHOW TABLES list to pick a table (fall back to manual input when the list is unavailable, same identifier criteria) ->
 * databaseTablePreview whitelisted statement executes the limited preview -> render in the output channel. Cancelling the table
 * selection sends no preview query; connection failure/query failure reports honestly, no fabricated results.
 *
 * IDE-REV-017: timeout and cancellation of query/connection are command-level terminal states (the connection is already being released),
 * reported honestly by reason and returned, not falling back to the manual input face.
 */

import type { QueryResult } from './backend/databaseDrift';
import { previewTableData, type TablePreviewResult } from './backend/databaseTablePreview';
import type { DatabaseInterfaceConfig } from './serverConfigMerge';
import {
  renderColumnSourceSection,
  type ColumnSourceTableResolver
} from './backend/databasePreviewColumnSource';

export interface TablePreviewConnection {
  runQuery(sql: string): Promise<QueryResult>;
  close(): Promise<void>;
}

/** UI/connection injection face (the vscode window face returns Thenable, uniformly received as unknown) */
export interface TablePreviewCommandDeps {
  /**
   * Current connection resolution (IDE-AUD-011): assetsRoot = the active profile's asset root; the column-source
   * reverse lookup is scoped by it (same-named tables in two projects: only the current connection's project counts; honestly unknown without a root).
   */
  resolveConnection(): {
    profileId: string;
    config: DatabaseInterfaceConfig;
    assetsRoot: string | null;
  } | null;
  createConnection(profileId: string, config: DatabaseInterfaceConfig): Promise<TablePreviewConnection>;
  showQuickPick(items: string[], options: { placeHolder: string }): unknown;
  showInputBox(options: {
    prompt: string;
    validateInput?(value: string): string | null;
  }): unknown;
  showInformationMessage(message: string): unknown;
  showErrorMessage(message: string): unknown;
  channel: { appendLine(line: string): void; show(preserveFocus?: boolean): void };
  /** IDE-REV-018: previewed table name -> virtual schema descriptor (column-source reverse lookup face) */
  resolveColumnSourceTable: ColumnSourceTableResolver;
}

/** Table list: SHOW TABLES (a whitelisted read-only statement); the first column is the table name */
export async function listPreviewTables(
  runQuery: (sql: string) => Promise<QueryResult>
): Promise<{ ok: true; tables: string[] } | { ok: false; reason: string }> {
  try {
    const result = await runQuery('SHOW TABLES');
    const key = result.columns[0]?.name;
    const tables = key
      ? result.rows.map(row => String(row[key] ?? '')).filter(name => name.length > 0)
      : [];
    return { ok: true, tables };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

const CELL_WIDTH_CAP = 24;

const renderCell = (value: unknown): string => {
  if (value === null) {
    return 'NULL';
  }
  if (value === undefined) {
    return '';
  }
  const text =
    value instanceof Date
      ? value.toISOString()
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value);
  return text.length > CELL_WIDTH_CAP ? `${text.slice(0, CELL_WIDTH_CAP - 1)}…` : text;
};

/** Preview rendering: aligned table headers + row data + footer (row count/cap/truncated or not/actual executed statement) */
export function formatTablePreview(preview: Extract<TablePreviewResult, { kind: 'preview' }>, table: string): string {
  const widths = preview.columns.map(column =>
    Math.min(
      CELL_WIDTH_CAP,
      Math.max(column.name.length, ...preview.rows.map(row => renderCell(row[column.name]).length), 1)
    )
  );
  const renderLine = (cells: string[]): string =>
    cells.map((cell, index) => cell.padEnd(widths[index])).join(' | ');
  const lines = [
    `===== 表预览 ${table}(${preview.limit} 行上限) =====`,
    `SQL: SELECT * FROM \`${table}\` LIMIT ${preview.limit}`,
    renderLine(preview.columns.map(column => column.name)),
    widths.map(width => '-'.repeat(width)).join('-+-'),
    ...preview.rows.map(row => renderLine(preview.columns.map(column => renderCell(row[column.name])))),
    `(${preview.returnedRows} 行${preview.truncated ? `,已截断(实际返回超上限)` : ''};只读预览,修改请走运维通道)`
  ];
  return lines.join('\n');
}

export async function runTablePreviewCommand(deps: TablePreviewCommandDeps): Promise<void> {
  const resolved = deps.resolveConnection();
  if (!resolved) {
    deps.showInformationMessage(
      '数据库预览未执行:读不到引擎数据库配置(检查活动 profile 的引擎根/资产根,或 kbengine.binPath / assetsRoot 设置)'
    );
    return;
  }
  let connection: TablePreviewConnection;
  try {
    connection = await deps.createConnection(resolved.profileId, resolved.config);
  } catch (error) {
    deps.showErrorMessage(`数据库预览失败:连不上数据库(${error instanceof Error ? error.message : String(error)})`);
    return;
  }
  try {
    // IDE-REV-017: timeout/cancellation is a command-level terminal state (the connection is already being released), not taking the
    // "list unavailable, fall back to manual input" path -- manual input cannot retry on a connection being released either; recognised
    // structurally, no concrete error class imported
    let lifecycleTerminal: string | undefined;
    const listing = await listPreviewTables(async sql => {
      try {
        return await connection.runQuery(sql);
      } catch (error) {
        const record =
          typeof error === 'object' && error !== null
            ? (error as { lifecycleTerminal?: unknown; message?: unknown })
            : undefined;
        if (record?.lifecycleTerminal === true && typeof record.message === 'string') {
          lifecycleTerminal = record.message;
        }
        throw error;
      }
    });
    if (lifecycleTerminal !== undefined) {
      deps.showErrorMessage(`数据库预览失败:${lifecycleTerminal}`);
      return;
    }
    let table: string | undefined;
    if (listing.ok && listing.tables.length > 0) {
      // table list available: picker (cancel = undefined, no preview query sent)
      const picked = (await deps.showQuickPick(listing.tables, {
        placeHolder: '选择要预览的表(只读 SELECT *,限量 100 行)'
      })) as string | undefined;
      table = typeof picked === 'string' && picked.length > 0 ? picked : undefined;
    } else {
      // list unavailable (permissions/protocol/empty database): manual table name input, identifiers validated with the same criteria as the preview statement
      const typed = (await deps.showInputBox({
        prompt: listing.ok
          ? '数据库里没有表,输入要预览的表名(只读 SELECT *,限量 100 行)'
          : `表清单拿不到(${listing.reason}),输入要预览的表名(只读 SELECT *,限量 100 行)`,
        validateInput: value =>
          /^[A-Za-z0-9_$]+$/.test(value.trim()) ? null : '表名只允许字母/数字/下划线/美元符'
      })) as string | undefined;
      table = typeof typed === 'string' && typed.trim().length > 0 ? typed.trim() : undefined;
    }
    if (table === undefined) {
      return; // selection cancelled: no preview query sent
    }
    const preview = await previewTableData(table, { runQuery: connection.runQuery });
    if (preview.kind === 'error') {
      deps.showErrorMessage(`数据库预览失败:${preview.message}`);
      return;
    }
    deps.channel.appendLine(formatTablePreview(preview, table));
    // IDE-REV-018: append a column-source section at the table footer -- derived rows carry the declaration location filePath:line
    // (clickable in the output panel to navigate); synthetic/unknown columns honestly stated without a jump face
    // IDE-AUD-011: the reverse lookup is scoped to the current connection's asset root, not the first hit across the workspace
    for (const line of renderColumnSourceSection(
      preview.columns,
      table,
      deps.resolveColumnSourceTable(table, resolved.assetsRoot)
    )) {
      deps.channel.appendLine(line);
    }
    deps.channel.show(true);
  } finally {
    await connection.close();
  }
}
