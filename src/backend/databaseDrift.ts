/**
 * Database drift validation (batch C, design 2.2 "reverse-validate the virtual table structure against
 * the real table structure")
 *
 * The validation loop: def properties ──derive──> the virtual table structure (the databaseSchema
 * snapshot) ──compare──> the real table structure (MySQL). Only a pass against the real table structure
 * exposes a wrong property->column mapping (which properties enter the table, type mapping, containers
 * split into child tables, column-name conversion).
 *
 * The safety boundary (the user's 2026-10-15 hard constraint, "provide query commands only; the other
 * commands are too dangerous"):
 * - a statement whitelist: only SELECT / SHOW / DESCRIBE (DESC) / EXPLAIN pass;
 *   INSERT/UPDATE/DELETE/DDL/GRANT/TRUNCATE/multi-statement are refused with the reason named;
 * - the connection opens read-only (SET SESSION TRANSACTION READ RIGHT after connecting) — a second
 *   safeguard beside the string check; even if templates someday generate something else, nothing can
 *   be written;
 * - connection info keeps reading KBEngine's engine config (serverConfigMerge), no new config items;
 *   the password is read only when the engine config stores it in plaintext (<encrypt>false</encrypt>);
 *   ciphertext is never decrypted;
 * - any failure to connect (engine not running/ciphertext password/account without SELECT/network down)
 *   degrades to "not validated" instead of erroring: validation is an enhancement and must not take the
 *   whole command down.
 */

import type { DatabaseSchemaSnapshot } from '../databaseSchema';
import type { TableFieldDescriptor, TableSchemaDescriptor } from './databaseSchemaCore';
import type { DatabaseInterfaceConfig } from '../serverConfigMerge';
import { l10nText } from '../nlsRuntime';

/** The OUTPUT channel name (the report can be copied back as one block) — via l10n, an English VS Code shows English, a Chinese one shows the translation */
export function databaseDriftChannelName(): string {
  return l10nText('KBEngine Database Drift');
}

/** The engine MySQL default port (when the dbmgr port is 0, serverConfigMerge already lands 3306) */
export const MYSQL_DEFAULT_PORT = 3306;

export interface QueryColumnInfo {
  name: string;
  /** The column type MySQL reports back (e.g. int unsigned / varchar(64) / bigint(20)) */
  type: string;
  nullable?: boolean;
  defaultValue?: unknown;
  key?: string;
}

export interface QueryResult {
  columns: QueryColumnInfo[];
  rows: Array<Record<string, unknown>>;
}

/** The read-only query executor: the implementor must backstop read-only itself; this layer only runs the statement whitelist */
export interface DriftQueryExecutor {
  runQuery(sql: string): Promise<QueryResult>;
  close(): Promise<void>;
  /** Forced destroy (IDE-REV-017): the fallback when close et al. hang instead of finishing; defaults to close */
  destroy?(): Promise<void>;
}

/**
 * IDE-AUD-010: the in-flight kill registration face for connect/initialize. When the connection is up
 * but initialization (SET READ ONLY) has not finished, the outer guard (guardConnectionFactoryWithQueryLifecycle)
 * tears down the in-flight connection through this registered kill face — when SET READ ONLY hangs, the
 * guard can destroy the connection after its timeout, no leak.
 */
export interface ConnectionAbortHooks {
  registerInFlight(destroy: () => Promise<void>): void;
}

export type DriftConnectionFactory = (
  database: DatabaseInterfaceConfig,
  hooks?: ConnectionAbortHooks
) => Promise<DriftQueryExecutor>;

/** The whitelist's leading keyword (case-insensitive, leading parens/whitespace allowed) */
const READ_ONLY_LEADING_KEYWORDS = ['SELECT', 'SHOW', 'DESCRIBE', 'EXPLAIN'];

/** Explicitly dangerous write-statement keywords — a hit refuses outright, even hiding in a query's modifier slot */
const FORBIDDEN_KEYWORDS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'CREATE',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'RENAME',
  'GRANT',
  'REVOKE',
  'CALL',
  'LOAD',
  'INTO',
  'SET',
  'LOCK',
  'UNLOCK',
  'HANDLER',
  'PREPARE',
  'EXECUTE'
];

export class ReadOnlyViolationError extends Error {}

/** The bare statement after comments and string/identifier literals are stripped (keyword verdicts read only this) */
function stripLiterals(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/#[^\n]*/g, ' ')
    .replace(/'(?:[^'\\]|\\.|'')*'/g, "''")
    .replace(/"(?:[^"\\]|\\.|"")*"/g, '""')
    .replace(/`(?:[^`\\]|``)*`/g, '``');
}

/**
 * Statement whitelist validation (the first safeguard): non-query statements are refused with the reason
 * named. Multi-statements (semicolon-separated, unquoted included) are refused too — one typo could turn
 * into a batch write.
 */
export function assertReadOnlyStatement(sql: string): string {
  const statement = sql.trim();
  const bare = stripLiterals(statement);
  if (bare.length === 0) {
    throw new ReadOnlyViolationError('空语句不是查询');
  }

  // Multi-statement: a semicolon still present after stripping the trailing one means batch execution
  const withoutTrailingSemicolon = bare.replace(/;\s*$/, '');
  if (withoutTrailingSemicolon.includes(';')) {
    throw new ReadOnlyViolationError(`只允许单条查询,拒绝多语句: ${statement}`);
  }

  const leading = /^[\s(]*([A-Za-z_]+)/.exec(bare);
  const keyword = (leading?.[1] ?? '').toUpperCase();
  if (!READ_ONLY_LEADING_KEYWORDS.includes(keyword)) {
    const known = FORBIDDEN_KEYWORDS.includes(keyword);
    throw new ReadOnlyViolationError(
      known
        ? `只允许只读查询(SELECT/SHOW/DESCRIBE/EXPLAIN),拒绝 ${keyword}: ${statement}`
        : `无法识别的语句,只允许只读查询(SELECT/SHOW/DESCRIBE/EXPLAIN): ${statement}`
    );
  }

  const offending = FORBIDDEN_KEYWORDS.find(word => new RegExp(`\\b${word}\\b`).test(bare));
  if (offending) {
    throw new ReadOnlyViolationError(
      `只读查询中出现写操作关键字 ${offending},已拒绝: ${statement}`
    );
  }

  return statement;
}

/** Connection essentials -> mysql2 connect params */
export interface MysqlConnectionOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  charset: string;
}

export function buildMysqlConnectionOptions(database: DatabaseInterfaceConfig): MysqlConnectionOptions {
  return {
    host: database.host,
    port: database.port > 0 ? database.port : MYSQL_DEFAULT_PORT,
    user: database.username,
    // When the engine config's password is RSA ciphertext (encrypt=true) no plaintext can be read; leave it empty:
    // the failed connection takes the "not validated" degradation — never guess a password, never make the user hand-fill a new config item
    password: database.plainPassword ?? '',
    database: database.databaseName,
    charset: database.characterSet || 'utf8mb4'
  };
}

/** The mysql2 promise subset (injected dynamically: assembling a real connection under test need not really connect) */
export interface MysqlModuleLike {
  createConnection(options: MysqlConnectionOptions): Promise<MysqlConnectionLike>;
}

export interface MysqlConnectionLike {
  query(sql: string): Promise<[unknown, unknown]>;
  end(): Promise<void>;
  /** mysql2/promise's destroy returns void; a double returning a Promise is accepted too */
  destroy?(): void | Promise<void>;
}

/** Result-set fields -> column info (degrades to an empty column set when the field table is missing) */
function toColumns(fields: unknown): QueryColumnInfo[] {
  if (!Array.isArray(fields)) {
    return [];
  }
  return fields.map(field => {
    const record = field as { name?: unknown; type?: unknown };
    const name = typeof record.name === 'string' ? record.name : '';
    const type = typeof record.type === 'string' ? record.type : '';
    return { name, type };
  });
}

/** Row arrays -> object arrays (an empty table when the result set is not an array) */
function toRows(rows: unknown): Array<Record<string, unknown>> {
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

/**
 * The mysql2 connection factory: the session is set read-only at connect, and every query passes the
 * statement whitelist again. The mysql module is injected as a parameter (production uses a dynamic
 * import) — drift validation is an on-demand enhancement and must not slow extension activation, nor
 * keep the extension from starting on machines without MySQL.
 */
export function createMysqlDriftExecutorWith(
  loadMysql: () => Promise<MysqlModuleLike>
): DriftConnectionFactory {
  return async (database, hooks) => {
    const mysql = await loadMysql();
    const connection = await mysql.createConnection(buildMysqlConnectionOptions(database));
    // IDE-AUD-010: the in-flight kill face is registered the moment the connection succeeds — when SET READ ONLY hangs, the outer guard
    // destroys the connection through it after its timeout (destroy tears the socket when a destroy face exists, else falls back to end); no leak
    hooks?.registerInFlight(async () => {
      if (connection.destroy) {
        await connection.destroy();
        return;
      }
      await connection.end();
    });
    // The second safeguard: the connection sets read-only transaction defaults right away (even if the statement whitelist were bypassed, nothing can be written)
    // IDE-AUD-010: initialization failure finalizes the connection before rethrowing the original reason — no leak left on the face of the executor
    // returned by the protection-only factory (SET READ ONLY throwing closes/destroys exactly once)
    try {
      await connection.query('SET SESSION TRANSACTION READ ONLY');
    } catch (error) {
      try {
        if (connection.destroy) {
          await connection.destroy();
        } else {
          await connection.end();
        }
      } catch {
        // A finalize failure never swallows the original reason: the initialization error is rethrown as-is
      }
      throw error;
    }

    return {
      runQuery: async (sql: string): Promise<QueryResult> => {
        const statement = assertReadOnlyStatement(sql);
        const [rows, fields] = await connection.query(statement);
        return { columns: toColumns(fields), rows: toRows(rows) };
      },
      close: async (): Promise<void> => {
        await connection.end();
      },
      // When a hung query cannot even finish end (IDE-REV-017), tear the socket directly; a double connection
      // without a destroy face simply does not expose one, and the guard layer naturally falls back to close
      ...(connection.destroy
        ? {
            destroy: async (): Promise<void> => {
              await connection.destroy!();
            }
          }
        : {})
    };
  };
}

/** Production default: mysql2 loaded dynamically */
export const createMysqlDriftExecutor: DriftConnectionFactory = createMysqlDriftExecutorWith(
  () => import('mysql2/promise')
);

/** Column-type normalization: integer display width does not affect storage; varchar/decimal etc. parameters are real structure */
export function normalizeColumnType(type: string): string {
  const lowered = type.toLowerCase().trim();
  const match = /^([a-z]+)(\([^)]*\))?(?:\s+(unsigned))?/.exec(lowered);
  if (!match) return lowered.replace(/\s+/g, ' ');
  const [, base, parameters = '', unsigned] = match;
  const integerTypes = new Set(['tinyint', 'smallint', 'mediumint', 'int', 'integer', 'bigint']);
  return `${base}${integerTypes.has(base) ? '' : parameters}${unsigned ? ' unsigned' : ''}`;
}

/** Whether the expected type (the def-derived typeLabel) and the real type are compatible (only integer display-width differences are ignored) */
export function isColumnTypeCompatible(expectedTypeLabel: string, actualType: string): boolean {
  return normalizeColumnType(expectedTypeLabel) === normalizeColumnType(actualType);
}

export type DriftFindingKind =
  | 'missing-table'
  | 'missing-column'
  | 'extra-column'
  | 'type-mismatch'
  | 'residual-table'
  | 'nullability-mismatch'
  | 'default-mismatch'
  | 'index-mismatch';

export interface DriftFinding {
  kind: DriftFindingKind;
  tableName: string;
  columnName?: string;
  message: string;
}

export interface DriftReport {
  entityName: string;
  databaseName: string;
  /** When the connection fails, only the degradation note is given and findings stay empty */
  checked: boolean;
  findings: DriftFinding[];
  /** The not-validated reason (non-empty when checked=false) */
  reason?: string;
}

/** Fetches the database's table roster (SHOW TABLES, inside the read-only whitelist) */
async function readTableNames(executor: DriftQueryExecutor): Promise<string[]> {
  const result = await executor.runQuery('SHOW TABLES');
  const firstColumn = result.columns[0]?.name ?? 'Tables_in_db';
  const names: string[] = [];
  for (const row of result.rows) {
    const value = row[firstColumn];
    if (typeof value === 'string') {
      names.push(value);
    }
  }
  return names;
}

/** Fetches one table's column roster (SHOW FULL COLUMNS, with real types); only the runQuery face is used */
export async function readTableColumns(
  executor: Pick<DriftQueryExecutor, 'runQuery'>,
  tableName: string
): Promise<QueryColumnInfo[]> {
  const result = await executor.runQuery(`SHOW FULL COLUMNS FROM \`${tableName}\``);
  const names = result.columns.map(column => column.name);
  const nameKey = names.find(name => name.toLowerCase() === 'field');
  const typeKey = names.find(name => name.toLowerCase() === 'type');
  if (!nameKey || !typeKey) {
    return result.columns;
  }

  const columns: QueryColumnInfo[] = [];
  for (const row of result.rows) {
    const name = row[nameKey];
    if (typeof name !== 'string') {
      continue;
    }
    const type = row[typeKey];
    const get = (key: string): unknown => {
      const actualKey = names.find(candidate => candidate.toLowerCase() === key.toLowerCase());
      return actualKey ? row[actualKey] : undefined;
    };
    const nullValue = get('Null');
    const keyValue = get('Key');
    columns.push({
      name,
      type: typeof type === 'string' ? type : '',
      nullable: typeof nullValue === 'string' ? nullValue.toUpperCase() === 'YES' : undefined,
      defaultValue: get('Default'),
      key: typeof keyValue === 'string' ? keyValue.toUpperCase() : undefined
    });
  }
  return columns;
}

/** Per-table comparison: missing columns / extra columns / type mismatch */
export function compareTableColumns(
  table: TableSchemaDescriptor,
  actualColumns: readonly QueryColumnInfo[]
): DriftFinding[] {
  const findings: DriftFinding[] = [];
  const actualByName = new Map(actualColumns.map(column => [column.name, column]));

  for (const field of table.fields) {
    const actual = actualByName.get(field.name);
    if (!actual) {
      findings.push({
        kind: 'missing-column',
        tableName: table.name,
        columnName: field.name,
        message: `缺列 ${field.name}(def 推导 ${field.typeLabel})`
      });
      continue;
    }
    if (!isColumnTypeCompatible(field.typeLabel, actual.type)) {
      findings.push({
        kind: 'type-mismatch',
        tableName: table.name,
        columnName: field.name,
        message: `型别不符 ${field.name}:def 推导 ${field.typeLabel},真实 ${actual.type}`
      });
    }
    const expected = expectedColumnMetadata(field);
    if (actual.nullable !== undefined && actual.nullable !== expected.nullable) {
      findings.push({
        kind: 'nullability-mismatch', tableName: table.name, columnName: field.name,
        message: `可空性不符 ${field.name}:def 推导 ${expected.nullable ? 'NULL' : 'NOT NULL'},真实 ${actual.nullable ? 'NULL' : 'NOT NULL'}`
      });
    }
    if (actual.defaultValue !== undefined && !sameDefault(actual.defaultValue, expected.defaultValue)) {
      findings.push({
        kind: 'default-mismatch', tableName: table.name, columnName: field.name,
        message: `默认值不符 ${field.name}:def 推导 ${formatDefault(expected.defaultValue)},真实 ${formatDefault(actual.defaultValue)}`
      });
    }
    const expectedKey = expectedColumnKey(field);
    if (actual.key !== undefined && actual.key !== expectedKey) {
      findings.push({
        kind: 'index-mismatch', tableName: table.name, columnName: field.name,
        message: `索引不符 ${field.name}:def 推导 ${expectedKey || '无索引'},真实 ${actual.key || '无索引'}`
      });
    }
  }

  const expectedNames = new Set(table.fields.map((field: TableFieldDescriptor) => field.name));
  for (const column of actualColumns) {
    if (!expectedNames.has(column.name)) {
      findings.push({
        kind: 'extra-column',
        tableName: table.name,
        columnName: column.name,
        message: `多余列 ${column.name}(真实 ${column.type},def 无此属性)`
      });
    }
  }

  return findings;
}

interface ExpectedColumnMetadata { nullable: boolean; defaultValue: unknown }
function expectedColumnMetadata(field: TableFieldDescriptor): ExpectedColumnMetadata {
  if (field.name === 'id' || field.name === 'parentID') return { nullable: false, defaultValue: null };
  if (field.name === 'sm_autoLoad') return { nullable: false, defaultValue: '0' };
  const label = field.typeLabel.toLowerCase();
  if (label.includes('blob')) return { nullable: true, defaultValue: null };
  if (label.startsWith('vector')) return { nullable: false, defaultValue: '0' };
  if (label === 'varchar' || label === 'char') return { nullable: false, defaultValue: field.defaultValue ?? '' };
  const raw = field.defaultValue?.trim();
  const parsed = raw === undefined || raw === '' ? 0 : Number(raw);
  return { nullable: false, defaultValue: String(Number.isFinite(parsed) ? parsed : 0) };
}
function expectedColumnKey(field: TableFieldDescriptor): string {
  if (field.name === 'id') return 'PRI';
  if (field.indexType === 'UNIQUE') return 'UNI';
  if (field.indexType === 'INDEX' || field.name === 'sm_autoLoad' || field.name === 'parentID') return 'MUL';
  return '';
}
function formatDefault(value: unknown): string { return value === null ? 'NULL' : String(value); }
function sameDefault(actual: unknown, expected: unknown): boolean {
  if (actual === null || expected === null) return actual === expected;
  return String(actual) === String(expected);
}

/**
 * Full comparison: table-by-table plus leftover-table scanning.
 * - a virtual table absent from the database = that entity has never been through table creation;
 * - a prefixed table in the database absent from the virtual set = a leftover table from deleted properties.
 */
export async function buildDriftReport(
  snapshot: DatabaseSchemaSnapshot,
  executor: DriftQueryExecutor,
  tablePrefix: string
): Promise<DriftFinding[]> {
  return buildDriftReportForSnapshots([snapshot], executor, tablePrefix, `${tablePrefix}${snapshot.entityName}`);
}

/** One database table-roster read, then batch-checks several entities; leftover tables are judged by the union of all entities' tables. */
export async function buildDriftReportForSnapshots(
  snapshots: readonly DatabaseSchemaSnapshot[],
  executor: DriftQueryExecutor,
  tablePrefix: string,
  residualTablePrefix = tablePrefix
): Promise<DriftFinding[]> {
  const findings: DriftFinding[] = [];
  const actualTables = await readTableNames(executor);
  const actualSet = new Set(actualTables);
  const expectedTables = new Map<string, TableSchemaDescriptor>();

  for (const snapshot of snapshots) for (const table of snapshot.tables) {
    expectedTables.set(table.name, table);
  }
  for (const table of expectedTables.values()) {
    if (!actualSet.has(table.name)) {
      findings.push({
        kind: 'missing-table',
        tableName: table.name,
        message: `表中不存在 ${table.name}(该实体或属性尚未建表)`
      });
      continue;
    }
    findings.push(...compareTableColumns(table, await readTableColumns(executor, table.name)));
  }

  for (const tableName of actualTables) {
    if (tableName.startsWith(residualTablePrefix) && !expectedTables.has(tableName)) {
      findings.push({
        kind: 'residual-table',
        tableName,
        message: `残留表 ${tableName}(库里存在,def 已无对应属性)`
      });
    }
  }

  return findings;
}

const FINDING_TITLES: Record<DriftFindingKind, string> = {
  'missing-table': '缺表',
  'missing-column': '缺列',
  'extra-column': '多列',
  'type-mismatch': '型别不符',
  'residual-table': '残留表',
  'nullability-mismatch': '可空性不符',
  'default-mismatch': '默认值不符',
  'index-mismatch': '索引不符'
};

/** The report text (copyable back as one block; the OUTPUT channel has no coloring API, prefixes carry the marking) */
export function renderDriftReport(report: DriftReport): string {
  const lines: string[] = [l10nText('# KBEngine Database Drift: {entity}', { entity: report.entityName }), ''];
  if (!report.checked) {
    lines.push(l10nText('Not checked:{reason}', {
      reason: report.reason ?? l10nText('unknown reason')
    }));
    return `${lines.join('\n')}\n`;
  }

  lines.push(`Database: ${report.databaseName}`, '');
  if (report.findings.length === 0) {
    lines.push(l10nText('0 issues: the real table schema matches the def-derived virtual table schema'));
    return `${lines.join('\n')}\n`;
  }

  for (const finding of report.findings) {
    lines.push(`[${FINDING_TITLES[finding.kind]}] ${finding.message}`);
  }
  lines.push('');
  lines.push(l10nText('{count} issues', { count: report.findings.length }));
  return `${lines.join('\n')}\n`;
}

/** The hint phrases: not validated / no drift / drift found */
export function describeDriftSummary(report: DriftReport): string {
  if (!report.checked) {
    return l10nText('Database drift not checked: {entity} ({reason})', {
      entity: report.entityName, reason: report.reason ?? l10nText('unknown reason')
    });
  }
  if (report.findings.length === 0) {
    return l10nText('Database drift check passed: {entity} (real table schema matches def)', {
      entity: report.entityName
    });
  }
  return l10nText('Database drift found {count} items: {entity}; see the "{channel}" output panel', {
    count: report.findings.length, entity: report.entityName, channel: databaseDriftChannelName()
  });
}

/** The OUTPUT channel subset (the assembly layer uses only these three actions) */
export interface DriftChannelLike {
  clear(): void;
  appendLine(line: string): void;
  show(preserveFocus?: boolean): void;
}

/** The hint subset: drift found takes warning, not-validated/no-drift take info (same shape as vscode.window) */
export interface DriftNotifierLike {
  showInformationMessage(message: string): unknown;
  showWarningMessage(message: string): unknown;
}

/**
 * The report outlet: writes the whole block into the OUTPUT channel and picks the hint tier by the verdict.
 * Extracted as a pure assembly function — the command layer only fetches data; "where to write/what to pop"
 * is decided in exactly one place.
 */
export function publishDriftReport(
  channel: DriftChannelLike,
  notifier: DriftNotifierLike,
  report: DriftReport
): void {
  channel.clear();
  channel.appendLine(renderDriftReport(report));
  channel.show(true);
  if (report.checked && report.findings.length > 0) {
    notifier.showWarningMessage(describeDriftSummary(report));
    return;
  }
  notifier.showInformationMessage(describeDriftSummary(report));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The validation entry: read the database table structure -> compare. Both connection failure and table-read
 * failure degrade to "not validated", never thrown at the caller (the command layer hints honestly based on
 * that, instead of a red error).
 */
export async function checkDatabaseDrift(
  snapshot: DatabaseSchemaSnapshot,
  database: DatabaseInterfaceConfig,
  tablePrefix: string,
  createExecutor: DriftConnectionFactory
): Promise<DriftReport> {
  const base: DriftReport = {
    entityName: snapshot.entityName,
    databaseName: database.databaseName,
    checked: true,
    findings: []
  };

  let executor: DriftQueryExecutor;
  try {
    executor = await createExecutor(database);
  } catch (error) {
    return { ...base, checked: false, reason: `连不上数据库(${describeError(error)})` };
  }

  try {
    return { ...base, findings: await buildDriftReport(snapshot, executor, tablePrefix) };
  } catch (error) {
    return { ...base, checked: false, reason: `读取表结构失败(${describeError(error)})` };
  } finally {
    await executor.close();
  }
}

export async function checkDatabaseDriftForSnapshots(
  snapshots: readonly DatabaseSchemaSnapshot[],
  database: DatabaseInterfaceConfig,
  tablePrefix: string,
  createExecutor: DriftConnectionFactory
): Promise<DriftReport> {
  const entities = snapshots.map(snapshot => snapshot.entityName);
  const base: DriftReport = {
    entityName: `全部实体 (${entities.length})`, databaseName: database.databaseName,
    checked: true, findings: []
  };
  if (snapshots.length === 0) {
    return { ...base, checked: false, reason: '工作区没有可检查的实体定义' };
  }
  let executor: DriftQueryExecutor;
  try {
    executor = await createExecutor(database);
  } catch (error) {
    return { ...base, checked: false, reason: `连不上数据库(${describeError(error)})` };
  }
  try {
    return { ...base, findings: await buildDriftReportForSnapshots(snapshots, executor, tablePrefix) };
  } catch (error) {
    return { ...base, checked: false, reason: `读取表结构失败(${describeError(error)})` };
  } finally {
    await executor.close();
  }
}
