/**
 * database row simulation (batch 122)
 * On top of the databaseSchema snapshot (table-creation semantics already aligned with the engine, see audit block 19),
 * simulates row data and insert/update/delete previews. The write-spec source = the engine MySQL backend
 * (kbe/src/lib/db_mysql):
 * - INSERT/UPDATE decision: EntityTableMysql::writeTable (entity_table_mysql.cpp:778-818,
 *   dbid>0 → UPDATE where id=dbid, otherwise INSERT then take LAST_INSERT_ID;
 *   sqlstatement.h:69-122/:128-145/:164-192)
 * - child-table rows: INSERT one row per element, parentID = parent id (write_entity_helper.h:75-89);
 *   row order = child-table id ascending; UPDATE overwrites position by position in ascending order and deletes surplus
 *   rows (:92-230); deletion recursively clears child tables (remove_entity_helper.h:38-46)
 * - sm_autoLoad is 0 on first write; -1 on an existing entity, never rewritten (entity_table_mysql.cpp:766-775,
 *   baseapp/entity.cpp:1144-1151)
 * - UNIQUE conflicts are judged only by the MySQL index; the engine has no pre-write validation (dbmgr.cpp:1044-1066;
 *   the 1062 branch is commented out in kbe_table_mysql.cpp:187/:352; failure only makes writeTable return 0) * The difference list versus the real engine is in SIMULATION_DIFFERENCES (also shown at the end of the exported doc).
 */

import * as vscode from 'vscode';
import {
  getDatabaseSchemaSnapshot,
  renderChildTableJoinSelectFor,
  type DatabaseSchemaSnapshot,
  type PropertyDatabaseStorageInfo
} from './databaseSchema';
import type { TableFieldDescriptor } from './backend/databaseSchemaCore';

export interface SimulatedRow {
  id: number;
  /** current values of parentID/sm_autoLoad/persistent property columns; id stored separately (auto-increment primary key) */
  values: Record<string, string | number>;
}

export type SimulatedRowStore = Map<string, SimulatedRow[]>;

export interface RowIssue {
  kind: 'unknown-table' | 'unknown-row' | 'missing-column' | 'duplicate-id' | 'unique' | 'type' | 'orphan-parent';
  table: string;
  column?: string;
  row?: number;
  message: string;
}

export type RowOperation =
  | { kind: 'insert'; table: string; values?: Record<string, string | number>; id?: number }
  | { kind: 'update'; table: string; id: number; values: Record<string, string | number> }
  | { kind: 'delete'; table: string; id: number };

export interface RowOperationResult {
  ok: boolean;
  issues: RowIssue[];
  /** row state after the operation (the input store is never rewritten; for before/after change preview) */
  store: SimulatedRowStore;
}

export interface RowSimulationOptions {
  /** engine AUTO_INCREMENT start (default 1; the real value reads dbInterface autoIncrementInit) */
  startId?: number;
  /** simulated element count for ARRAY child tables (default 2) */
  rowsPerChildTable?: number;
  /** sm_autoLoad initial value (the engine always writes 0 first) */
  autoLoad?: number;
}

export type ColumnValueKind = 'integer' | 'unsigned' | 'float' | 'string' | 'blob';

export interface ColumnValueType {
  kind: ColumnValueKind;
  length?: number;
}

// target ES2019 has no BigInt literal or global declaration (lib gated); the runtime Node ≥10.4 supports it natively,
// so only the type declaration is added and numeric semantics are unchanged. 64-bit bounds must be passed as strings:
// a number literal beyond 2^53 gets rounded before being converted to BigInt.
declare function BigInt(value: string | number): bigint;

// mysql range for signed integer types (by the typeLabel base name; bigint compared exactly with BigInt)
const SIGNED_RANGES: Record<string, [bigint, bigint]> = {
  tinyint: [BigInt(-128), BigInt(127)],
  smallint: [BigInt(-32768), BigInt(32767)],
  int: [BigInt(-2147483648), BigInt(2147483647)],
  bigint: [BigInt('-9223372036854775808'), BigInt('9223372036854775807')]
};

const UNSIGNED_MAX: Record<string, bigint> = {
  tinyint: BigInt(255),
  smallint: BigInt(65535),
  int: BigInt(4294967295),
  bigint: BigInt('18446744073709551615')
};

// column value types inferred from the snapshot typeLabel: the engine's VECTOR2/3/4 columns land as float not null DEFAULT 0
// (entity_table_mysql.cpp:741-749), varchar length defaults to 255 (:1829-1833),
// blob has no NOT NULL/DEFAULT (:699-715).
export function resolveColumnValueType(field: TableFieldDescriptor): ColumnValueType {
  const label = field.typeLabel.toLowerCase();
  if (label.startsWith('vector')) {
    return { kind: 'float' };
  }
  if (label === 'varchar' || label === 'char') {
    return { kind: 'string', length: field.databaseLength && field.databaseLength > 0 ? field.databaseLength : 255 };
  }
  if (label.includes('blob')) {
    return { kind: 'blob' };
  }
  if (label === 'float' || label === 'double') {
    return { kind: 'float' };
  }
  if (label.includes('unsigned')) {
    return { kind: 'unsigned' };
  }
  return { kind: 'integer' };
}

/** column default: parse the def <Default> text by type; unparsable falls to 0/empty string (same source as the engine DEFAULT clause) */
export function defaultRowValue(field: TableFieldDescriptor): string | number {
  const kind = resolveColumnValueType(field).kind;
  const text = field.defaultValue?.trim();
  if (kind === 'string' || kind === 'blob') {
    return field.defaultValue ?? '';
  }
  if (text !== undefined && text !== '') {
    const parsed = Number(text);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return 0;
}

/**
 * type validation of a row value against a column; returns an error message or null.
 * Covers: non-numeric/out-of-range (integers by the mysql range with exact BigInt comparison), non-finite floats,
 * over-long strings (varchar(N)), blob accepts strings only.
 */
export function validateRowValue(field: TableFieldDescriptor, value: string | number): string | null {
  const columnType = resolveColumnValueType(field);
  const base = field.typeLabel.toLowerCase().replace(' unsigned', '');
  if (columnType.kind === 'integer' || columnType.kind === 'unsigned') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      return `列 ${field.name} 需整数(${field.typeLabel}),收到 ${describeValue(value)}`;
    }
    const normalized = BigInt(value);
    if (columnType.kind === 'unsigned') {
      if (normalized < BigInt(0) || normalized > (UNSIGNED_MAX[base] ?? UNSIGNED_MAX.bigint)) {
        return `列 ${field.name} 超出 ${field.typeLabel} 区间 0..${UNSIGNED_MAX[base] ?? UNSIGNED_MAX.bigint}`;
      }
      return null;
    }
    const range = SIGNED_RANGES[base] ?? SIGNED_RANGES.bigint;
    if (normalized < range[0] || normalized > range[1]) {
      return `列 ${field.name} 超出 ${field.typeLabel} 区间 ${range[0]}..${range[1]}`;
    }
    return null;
  }
  if (columnType.kind === 'float') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return `列 ${field.name} 需有限数值(${field.typeLabel}),收到 ${describeValue(value)}`;
    }
    return null;
  }
  if (typeof value !== 'string') {
    return `列 ${field.name} 需字符串(${field.typeLabel}),收到 ${describeValue(value)}`;
  }
  if (columnType.kind === 'string' && columnType.length !== undefined && value.length > columnType.length) {
    return `列 ${field.name} 超长(varchar(${columnType.length}) 收到 ${value.length} 字符)`;
  }
  return null;
}

function describeValue(value: string | number): string {
  return typeof value === 'string' ? `'${value}'` : String(value);
}

/**
 * column value-constraint text (batch 131 hover): integers by the mysql range (exact BigInt),
 * varchar by its parsed length; float/blob have no range and return null.
 */
export function describeColumnValueConstraint(field: TableFieldDescriptor): string | null {
  const columnType = resolveColumnValueType(field);
  const base = field.typeLabel.toLowerCase().replace(' unsigned', '');
  if (columnType.kind === 'unsigned') {
    return `0..${UNSIGNED_MAX[base]}`;
  }
  if (columnType.kind === 'integer') {
    const range = SIGNED_RANGES[base];
    return `${range[0]}..${range[1]}`;
  }
  if (columnType.kind === 'string' && columnType.length !== undefined) {
    return `≤ ${columnType.length} 字符`;
  }
  return null;
}

/**
 * database capacity notes for persistent columns (IDE-DB-001): specifiable or not + the engine default when
 * unconfigured + the upper bound and who validates it. Engine facts (entity_table_mysql.cpp): STRING/UNICODE
 * without a configured DatabaseLength (or ≤0) is hard-coded to 255 (:416-418); the (N) of integers/floats is
 * display width only — when unconfigured the engine strips the whole suffix and creates the bare type
 * (:1643-1659); the blob family (PYTHON/PY_DICT/PY_TUPLE/PY_LIST/BLOB/ARRAY/FIXED_DICT/ENTITYCALL/component
 * slots) is always blob and DatabaseLength does not participate; VECTOR synthesized columns are always float.
 * The engine side has no upper-bound validation; over-length is reported by MySQL at table creation
 * (varchar's 65535-byte cap is shared by the whole row; utf8mb4 is up to 4 bytes per character).
 */
export function describeColumnCapacityNote(field: TableFieldDescriptor): string | null {
  const columnType = resolveColumnValueType(field);
  const specified =
    field.databaseLengthSpecified ??
    (field.databaseLength !== undefined && field.databaseLength > 0);

  if (columnType.kind === 'string') {
    // when databaseLengthSpecified is missing (hand-built descriptors / old snapshots), phrase it neutrally as "effective length"
    const head = field.databaseLengthSpecified === undefined
      ? `长度可配(有效长度 ${columnType.length})`
      : specified
        ? `长度可配——已配置 DatabaseLength=${field.databaseLength}`
        : `长度可配——未配置 DatabaseLength,引擎默认 255`;
    return `${head},上限 65535 字节/行(utf8mb4 每字符最多 4 字节),引擎不校验,建表时 MySQL 才报错`;
  }
  if (columnType.kind === 'blob') {
    return '不可配——引擎一律建 blob(≤65535 字节),DatabaseLength 不参与建列';
  }
  if (field.typeLabel.toLowerCase().startsWith('vector')) {
    return '不可配——VECTOR 合成列恒 float,无长度参数';
  }
  if (columnType.kind === 'float') {
    return specified
      ? `显示宽度可配——已配置 DatabaseLength=${field.databaseLength} 落 float(N),显示宽度不改精度,精度由类型本身决定`
      : '显示宽度可配——未配置 DatabaseLength,引擎剥掉 (N) 建裸 float,精度由类型本身决定';
  }
  return specified
    ? `显示宽度可配——已配置 DatabaseLength=${field.databaseLength} 落 ${field.typeLabel}(N),显示宽度不改取值范围,范围由类型本身决定`
    : `显示宽度可配——未配置 DatabaseLength,引擎剥掉 (N) 建裸 ${field.typeLabel},取值范围由类型本身决定`;
}

/**
 * capacity notes for built-in type names in types.xml (IDE-DB-001): classified by the resolved builtin type.
 * <DatabaseLength> on an alias has no effect — the engine's loadTypes reuses the target type instance for plain
 * aliases (datatypes.cpp:174-180); the length is read only at the def property or FIXED_DICT sub-key declaration
 * site; when unconfigured the engine default/upper bound is the same as describeColumnCapacityNote.
 */
export function describeBuiltinTypeCapacity(typeName: string): string | null {
  if (typeName === 'STRING' || typeName === 'UNICODE') {
    return '长度可配:<DatabaseLength> 配在使用处(def 属性或 FIXED_DICT 子键),types.xml 别名上不生效;未配置时引擎默认 255,上限 65535 字节/行(utf8mb4 每字符最多 4 字节),引擎不校验,建表时 MySQL 才报错';
  }
  if (typeName.startsWith('VECTOR')) {
    return '容量不可配:VECTOR 合成列恒 float(CLIENT_NO_FLOAT 下为 int),无长度参数';
  }
  if (['PYTHON', 'PY_DICT', 'PY_TUPLE', 'PY_LIST', 'BLOB', 'ENTITYCALL'].includes(typeName)) {
    return '容量不可配:一律落 blob,DatabaseLength 不参与';
  }
  if (/^(U?INT(8|16|32|64)|FLOAT|DOUBLE)$/.test(typeName)) {
    return '显示宽度可配:DatabaseLength 落成 (N) 显示宽度,不改取值范围/精度;未配置时引擎剥掉 (N) 建裸类型';
  }
  return null;
}

/**
 * simulate rows for every table from the snapshot: root table 1 row (the default-value row), ARRAY child tables
 * rowsPerChildTable rows, component child tables 1 row; parentID takes the parent table's first row id, row ids
 * increment globally (the engine AUTO_INCREMENT start; the real value reads dbInterface autoIncrementInit,
 * serverconfig.cpp:1043-1045). When the parent table has no rows (a nested array with 0 outer elements) the child * table yields no rows either — engine child-table rows always carry a parent id.
 */
export function simulateInitialRows(
  snapshot: DatabaseSchemaSnapshot,
  options: RowSimulationOptions = {}
): SimulatedRowStore {
  const startId = options.startId ?? 1;
  const rowsPerChildTable = options.rowsPerChildTable ?? 2;
  const autoLoad = options.autoLoad ?? 0;

  const store: SimulatedRowStore = new Map();
  let nextId = startId;

  for (const table of snapshot.tables) {
    const parentRows = table.parentTableName ? store.get(table.parentTableName) : undefined;
    const parentRowId = parentRows?.[0]?.id;
    const rowCount = table.kind === 'entity'
      ? 1
      : table.kind === 'component'
        ? 1
        : parentRowId === undefined
          ? 0
          : rowsPerChildTable;

    const rows: SimulatedRow[] = [];
    for (let index = 0; index < rowCount; index += 1) {
      const values: Record<string, string | number> = {};
      for (const field of table.fields) {
        if (field.name === 'id') {
          continue;
        }
        values[field.name] = field.name === 'parentID'
          ? parentRowId ?? 0
          : field.name === 'sm_autoLoad'
            ? autoLoad
            : defaultRowValue(field);
      }
      rows.push({ id: nextId, values });
      nextId += 1;
    }
    store.set(table.name, rows);
  }

  return store;
}

/** validate each field's operation.values override value for type / column existence, returns issues */
function validateOverrides(
  table: { name: string; fields: TableFieldDescriptor[] },
  values: Record<string, string | number>,
  issues: RowIssue[]
): Map<string, string | number> {
  const overrides = new Map<string, string | number>();
  for (const [column, value] of Object.entries(values)) {
    const field = table.fields.find(candidate => candidate.name === column);
    if (!field) {
      issues.push({
        kind: 'missing-column',
        table: table.name,
        column,
        message: `列 ${column} 不在表 ${table.name} 中(缺列)`
      });
      continue;
    }
    const typeError = validateRowValue(field, value);
    if (typeError) {
      issues.push({ kind: 'type', table: table.name, column, message: typeError });
      continue;
    }
    if (column === 'parentID') {
      issues.push({
        kind: 'orphan-parent',
        table: table.name,
        column,
        message: `parentID 由模拟分配(父表首行 id),INSERT/UPDATE 不直接写该列`
      });
      continue;
    }
    overrides.set(column, value);
  }
  return overrides;
}

/**
 * UNIQUE-conflict pre-check (the engine only learns from the MySQL index failing; see the file header note): compare
 * the same column across the table's other rows, values normalized by String. excludeId covers an UPDATE's own row.
 */
function checkUniqueConflicts(
  table: { name: string; fields: TableFieldDescriptor[] },
  rows: SimulatedRow[],
  candidate: SimulatedRow,
  issues: RowIssue[],
  excludeId?: number
): void {
  for (const field of table.fields) {
    if (field.indexType !== 'UNIQUE') {
      continue;
    }
    const value = candidate.values[field.name];
    const conflicted = rows.some(row => row.id !== excludeId && String(row.values[field.name]) === String(value));
    if (conflicted) {
      issues.push({
        kind: 'unique',
        table: table.name,
        column: field.name,
        row: candidate.id,
        message: `UNIQUE 索引 ${field.name} 值 ${describeValue(value)} 与已有行冲突`
      });
    }
  }
}

function cloneRowStore(store: SimulatedRowStore): SimulatedRowStore {
  const clone: SimulatedRowStore = new Map();
  for (const [tableName, rows] of store) {
    clone.set(tableName, rows.map(row => ({ id: row.id, values: { ...row.values } })));
  }
  return clone;
}

function nextAutoId(rows: SimulatedRow[]): number {
  return rows.reduce((max, row) => Math.max(max, row.id), 0) + 1;
}

/**
 * apply one row operation, producing the post-operation state and constraint-conflict messages. The input store is never
 * rewritten; ok = issues is empty. Deletion cascades per the engine's recursive child-table clearing (remove_entity_helper.h:38-46).
 */
export function applyRowOperation(
  snapshot: DatabaseSchemaSnapshot,
  store: SimulatedRowStore,
  operation: RowOperation
): RowOperationResult {
  const issues: RowIssue[] = [];
  const next = cloneRowStore(store);
  const table = snapshot.tableIndex.get(operation.table);
  if (!table) {
    issues.push({
      kind: 'unknown-table',
      table: operation.table,
      message: `表 ${operation.table} 不在实体 ${snapshot.entityName} 的建表结构中`
    });
    return { ok: false, issues, store: next };
  }

  if (operation.kind === 'delete') {
    const rows = next.get(table.name) ?? [];
    const index = rows.findIndex(row => row.id === operation.id);
    if (index === -1) {
      issues.push({
        kind: 'unknown-row',
        table: table.name,
        row: operation.id,
        message: `表 ${table.name} 无 id=${operation.id} 的行`
      });
      return { ok: false, issues, store: next };
    }
    rows.splice(index, 1);
    cascadeDeleteChildren(next, operation.id);
    return { ok: true, issues, store: next };
  }

  const rows = next.get(table.name) ?? [];
  next.set(table.name, rows);
  const values = operation.kind === 'insert' ? operation.values ?? {} : operation.values;

  if ('id' in values) {
    issues.push({
      kind: 'missing-column',
      table: table.name,
      column: 'id',
      message: 'id 由自增分配,INSERT/UPDATE 不写该列(引擎 INSERT 不含 id 列)'
    });
  }
  const overrides = validateOverrides(table, values, issues);

  if (operation.kind === 'update') {
    const row = rows.find(candidate => candidate.id === operation.id);
    if (!row) {
      issues.push({
        kind: 'unknown-row',
        table: table.name,
        row: operation.id,
        message: `表 ${table.name} 无 id=${operation.id} 的行`
      });
      return { ok: false, issues, store: next };
    }
    checkUniqueConflicts(
      table,
      rows,
      { id: row.id, values: { ...row.values, ...Object.fromEntries(overrides) } },
      issues,
      row.id
    );
    // strict engine semantics: any issue means the UPDATE never lands; the store keeps its pre-operation state
    if (issues.length === 0) {
      for (const [column, value] of overrides) {
        row.values[column] = value;
      }
    }
    return { ok: issues.length === 0, issues, store: next };
  }

  const explicitId = operation.id;
  if (explicitId !== undefined && rows.some(row => row.id === explicitId)) {
    issues.push({
      kind: 'duplicate-id',
      table: table.name,
      row: explicitId,
      message: `id=${explicitId} 已存在(主键重复,引擎由 PRIMARY KEY 拒绝)`
    });
  }
  // strict engine semantics: a statement MySQL would reject (missing column / type / direct parentID write /
  // duplicate primary key) likewise never lands a row in the simulation; the store is the pre-operation state
  if (issues.length > 0) {
    return { ok: false, issues, store: next };
  }

  const draft: SimulatedRow = { id: explicitId ?? nextAutoId(rows), values: {} };
  const parentRows = table.parentTableName ? next.get(table.parentTableName) : undefined;
  const parentRowId = parentRows?.[0]?.id;
  for (const field of table.fields) {
    if (field.name === 'id') {
      continue;
    }
    draft.values[field.name] = overrides.get(field.name)
      ?? (field.name === 'parentID' ? parentRowId ?? 0 : defaultRowValue(field));
  }
  checkUniqueConflicts(table, rows, draft, issues);

  if (issues.length === 0) {
    rows.push(draft);
  }
  return { ok: issues.length === 0, issues, store: next };
}

/** after deleting a row, cascade-clean every row whose parentID points at it in all tables (children of deleted children included):
 * the engine recursively clears child tables (remove_entity_helper.h:38-46); the simulation implements this as a closure of ids to delete */
function cascadeDeleteChildren(store: SimulatedRowStore, parentId: number): void {
  const pending = [parentId];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const rows of store.values()) {
      const kept = rows.filter(row => row.values.parentID !== current);
      if (kept.length !== rows.length) {
        for (const removed of rows) {
          if (kept.indexOf(removed) === -1 && pending.indexOf(removed.id) === -1) {
            pending.push(removed.id);
          }
        }
        rows.length = 0;
        rows.push(...kept);
      }
    }
  }
}

/** mysql text escaping (\ and '), matching the engine mysql_real_escape_string's core two characters */
function escapeSqlText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * single-column DDL type body (no column name; reused by the batch 131 hover): the shape aligns with the engine's
 * CREATE/ALTER column definitions (entity_table_mysql.cpp:379-395, :416-418, §4).
 */
export function renderColumnDdlBody(field: TableFieldDescriptor): string {
  if (field.name === 'parentID') {
    return 'bigint(20) unsigned NOT NULL';
  }
  if (field.name === 'sm_autoLoad') {
    return 'tinyint not null DEFAULT 0';
  }
  const columnType = resolveColumnValueType(field);
  if (columnType.kind === 'blob') {
    return 'blob';
  }
  if (columnType.kind === 'float') {
    // VECTOR synthesized columns are always float not null DEFAULT 0, no display width (:741-749);
    // FLOAT/DOUBLE property columns go through @DATALEN+ like numeric columns; DEFAULT takes the def default (:666/:684)
    if (field.typeLabel.toLowerCase().startsWith('vector')) {
      return 'float not null DEFAULT 0';
    }
    return digitColumnBody(field);
  }
  if (columnType.kind === 'string') {
    return `varchar(${columnType.length}) not null DEFAULT '${escapeSqlText(field.defaultValue ?? '')}'`;
  }
  return digitColumnBody(field);
}

/** single-column DDL fragment, shaped like the engine's CREATE/ALTER column definitions (as above) */
function renderColumnDdl(field: TableFieldDescriptor): string {
  return `${field.name} ${renderColumnDdlBody(field)}`;
}

/**
 * property database-storage hover text (batch 131 user order: complete db.table.column + the engine DDL fragment +
 * concrete size limits, ready to paste). Pure function: column targets grouped per table, columns with the same DDL
 * merged into one entry (the three vector columns); ARRAY/component-slot child tables get one column entry each, * with where it goes and the parentID link noted.
 */
export function buildPropertyDatabaseStorageHover(
  storage: PropertyDatabaseStorageInfo | null
): string | null {
  if (!storage || storage.targets.length === 0) {
    return null;
  }

  const qualifiedTable = (tableName: string): string =>
    storage.database
      ? `\`${storage.database.databaseName}\`.\`${tableName}\``
      : `\`${tableName}\``;

  const parts: string[] = [];
  const columnsByTable = new Map<string, TableFieldDescriptor[]>();
  const childTables: Array<NonNullable<PropertyDatabaseStorageInfo['targets'][number]['table']>> = [];

  for (const target of storage.targets) {
    if (target.field) {
      const columns = columnsByTable.get(target.tableName) ?? [];
      columns.push(target.field);
      columnsByTable.set(target.tableName, columns);
    } else if (target.table) {
      childTables.push(target.table);
    }
  }

  for (const [tableName, columns] of columnsByTable) {
    // columns with the same DDL merge into one entry (the three vector columns / same-typed FIXED_DICT keys); differently-typed keys expand per entry
    const columnsByBody = new Map<string, TableFieldDescriptor[]>();
    for (const column of columns) {
      const body = renderColumnDdlBody(column);
      const group = columnsByBody.get(body) ?? [];
      group.push(column);
      columnsByBody.set(body, group);
    }
    for (const [body, group] of columnsByBody) {
      const names = group.map(column => `\`${column.name}\``).join('、');
      const constraint = describeColumnValueConstraint(group[0]);
      // IDE-DB-001: value constraints and capacity notes (specifiable / engine default / upper bound) noted in the same group's parentheses
      const capacity = describeColumnCapacityNote(group[0]);
      const brackets = [
        ...(constraint ? [`取值 ${constraint}`] : []),
        ...(capacity ? [`容量: ${capacity}`] : [])
      ].join('; ');
      parts.push(
        `${qualifiedTable(tableName)}.${names} = ${body}${brackets ? `(${brackets})` : ''}`
      );
    }
  }

  for (const table of childTables) {
    const parentNote = table.parentTableName
      ? `,元素行经 \`parentID\` 关联 \`${table.parentTableName}\``
      : '';
    parts.push(`子表 ${qualifiedTable(table.name)}(ARRAY/组件元素逐行一条${parentNote})`);
    // batch B: child-table hovers give a paste-ready JOIN statement directly (the easiest place to get the property→field mapping wrong)
    const joinSelect = renderChildTableJoinSelectFor(storage.database, table);
    if (joinSelect) {
      parts.push(`子表 JOIN: ${joinSelect}`);
    }
  }

  return parts.length > 0 ? parts.join('; ') : null;
}

/** numeric/float column type body: display width is emitted only when the def declares DatabaseLength
 * (the engine strips the whole "(@DATALEN@)" when datalength_==0, :1643-1659);
 * the unsigned suffix follows the engine template, after the width (int(@DATALEN@) unsigned) */
function digitColumnBody(field: TableFieldDescriptor): string {
  const label = field.typeLabel;
  const unsignedSuffix = label.endsWith(' unsigned') ? ' unsigned' : '';
  const base = unsignedSuffix ? label.slice(0, -unsignedSuffix.length) : label;
  const lengthPart = field.databaseLength && field.databaseLength > 0 ? `(${field.databaseLength})` : '';
  return `${base}${lengthPart}${unsignedSuffix} not null DEFAULT ${defaultRowValue(field)}`;
}

/** index fragment: UNIQUE/INDEX property columns (the engine's syncIndexToDB ADD {type} {name}({len})) and structural indexes */
function renderIndexDdl(field: TableFieldDescriptor): string | null {
  if (field.indexType !== 'INDEX' && field.indexType !== 'UNIQUE') {
    return null;
  }
  const columnType = resolveColumnValueType(field);
  const lengthPart = (columnType.kind === 'string' || columnType.kind === 'blob') && field.databaseLength
    ? `(${field.databaseLength})`
    : '';
  return `${field.indexType} (${field.name}${lengthPart})`;
}

/**
 * full CREATE TABLE per table: the engine itself does CREATE (id/parentID) plus per-column ALTER
 * (entity_table_mysql.cpp:390-395, :51-57); here it is inlined into a single statement in snapshot column order,
 * with column types/defaults/indexes matching the engine item by item; no foreign keys (the engine DDL has no FOREIGN KEY).
 */
export function renderMysqlDdl(snapshot: DatabaseSchemaSnapshot): string {
  const sections: string[] = [];
  for (const table of snapshot.tables) {
    const lines: string[] = [];
    lines.push(`-- ${table.name} (${table.kind})`);
    lines.push(`CREATE TABLE IF NOT EXISTS ${table.name} (`);

    const columnLines: string[] = [];
    const indexLines: string[] = [];
    for (const field of table.fields) {
      if (field.name === 'id') {
        columnLines.push('id bigint(20) unsigned AUTO_INCREMENT');
        continue;
      }
      columnLines.push(renderColumnDdl(field));
      if (field.name === 'sm_autoLoad') {
        indexLines.push('INDEX (sm_autoLoad)');
        continue;
      }
      const indexLine = renderIndexDdl(field);
      if (indexLine) {
        indexLines.push(indexLine);
      }
    }

    lines.push(...columnLines.map(line => `  ${line},`));
    lines.push('  PRIMARY KEY idKey (id)');
    if (indexLines.length > 0) {
      lines.push(...indexLines.map(line => `, ${line}`));
    }
    lines.push(') ENGINE=InnoDB;');
    sections.push(lines.join('\n'));
  }
  return sections.join('\n\n');
}

/** row-data JSON: table name → row array (id + each column's value); table/row order follows the snapshot and simulation assignment */
export function renderRowsJson(snapshot: DatabaseSchemaSnapshot, store: SimulatedRowStore): string {
  const document: Record<string, unknown[]> = {};
  for (const table of snapshot.tables) {
    document[table.name] = (store.get(table.name) ?? []).map(row => ({ id: row.id, ...row.values }));
  }
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * INSERT shaped like the engine's sqlstatement.h:69-122 (insert into tbl_X (cols) values(..);,
 * the engine omits the id column, assigned by AUTO_INCREMENT). The engine's sm_autoLoad is a separate UPDATE
 * (entity_table_mysql.cpp:766-775); the exported statements fold it into the INSERT so one statement rebuilds the
 * whole row — the difference is listed in SIMULATION_DIFFERENCES.
 */
export function renderInsertStatements(snapshot: DatabaseSchemaSnapshot, store: SimulatedRowStore): string {
  const lines: string[] = [];
  for (const table of snapshot.tables) {
    for (const row of store.get(table.name) ?? []) {
      const columns: string[] = [];
      const values: string[] = [];
      for (const field of table.fields) {
        if (field.name === 'id') {
          continue;
        }
        columns.push(field.name);
        const value = row.values[field.name];
        values.push(typeof value === 'string' ? `'${escapeSqlText(value)}'` : String(value));
      }
      lines.push(`insert into ${table.name} (${columns.join(', ')}) values(${values.join(', ')});`);
    }
  }
  return lines.join('\n');
}

/**
 * known differences from the real engine (registered honestly, each with an engine source; the simulation does not
 * cover these faces): item-by-item notes in docs/guide/database-simulation.md.
 */
export const SIMULATION_DIFFERENCES: readonly string[] = [
  'redis 后端不模拟:引擎另有 kbe/src/lib/db_redis,快照与模拟按 mysql 单口径(审计块19 遗留①)',
  '列序按快照文档序;引擎 CREATE 只含 id/parentID,其余列经逐列 ALTER 追加,物理列序取决于 ALTER 时序(entity_table_mysql.cpp:390-395、:51-57)',
  '无外键:引擎 DDL 无 FOREIGN KEY/REFERENCES,子表仅靠 parentID 逻辑关联,导出 DDL 同形',
  'UNIQUE 冲突引擎不做写前校验,由 MySQL 索引失败令 writeTable 返回 0(dbmgr.cpp:1044-1066;kbe_table_mysql.cpp:187/:352 的 1062 分支已注释);模拟器改为预检并报 unique',
  'AUTO_INCREMENT 起点模拟取 1;引擎读 dbInterface <autoIncrementInit>(serverconfig.cpp:1043-1045 → db_interface_mysql.cpp:775-787)',
  'ARRAY 子表行序=子表行 id 升序,引擎 UPDATE 按升序逐位覆盖、多余行删除(write_entity_helper.h:92-230);模拟增改删按 id 寻址,不实现按位置覆盖',
  '引擎 INSERT 不含 id(AUTO_INCREMENT)且 sm_autoLoad 由 entityShouldAutoLoad 单独 UPDATE(entity_table_mysql.cpp:766-775);导出 INSERT 并入 sm_autoLoad 以便单语句重建整行',
  'varchar 长度取 DatabaseLength 缺省 255(entity_table_mysql.cpp:1829-1833);引擎在线比对另有 MBMAXLEN(=3) 折算(db_interface_mysql.h:16-18),模拟不折算',
  '数字列 DEFAULT 引擎按 def <Default> 原文插值,非数字默认会让 MySQL 建列报错;模拟按数值解析,解析不动落 0',
  '引擎子表行恒有父 id(parentID NOT NULL);模拟允许 parentID=0 表示无父行,仅出现在父表无模拟行的嵌套场景',
  'bigint 边界值经 JS number 有舍入,|值|>2^53 时型别校验按舍入后的值判定(引擎为 uint64 精确值)'
];

/** virtual document full text: DDL + row JSON + INSERT + difference notes */
export function renderSimulationDocument(
  snapshot: DatabaseSchemaSnapshot | null,
  store: SimulatedRowStore | null
): string {
  if (!snapshot || !store) {
    return '# KBEngine Database Simulation\n\nNo schema available.\n';
  }

  const lines: string[] = [
    `# KBEngine Database Simulation: ${snapshot.entityName}`,
    '',
    'Backend: MYSQL (simulated, engine InnoDB)'
  ];
  if (snapshot.defFilePath) {
    lines.push(`Source: ${snapshot.defFilePath}`);
  }
  lines.push(
    '',
    '## DDL',
    '',
    '```sql',
    renderMysqlDdl(snapshot),
    '```',
    '',
    '## 行数据 (JSON)',
    '',
    '```json',
    renderRowsJson(snapshot, store).trimEnd(),
    '```',
    '',
    '## INSERT 语句',
    '',
    '```sql',
    renderInsertStatements(snapshot, store),
    '```',
    '',
    '## 与真实引擎的差异',
    '',
    ...SIMULATION_DIFFERENCES.map(entry => `- ${entry}`),
    ''
  );
  return lines.join('\n');
}

export const KBENGINE_DATABASE_SIMULATION_SCHEME = 'kbengine-db-simulation';

export function createDatabaseSimulationUri(entityName: string): vscode.Uri {
  return vscode.Uri.parse(
    `${KBENGINE_DATABASE_SIMULATION_SCHEME}://${encodeURIComponent(entityName)}.dbsim`
  );
}

export function isDatabaseSimulationDocument(document: Pick<vscode.TextDocument, 'uri'>): boolean {
  return document.uri.scheme === KBENGINE_DATABASE_SIMULATION_SCHEME;
}

/** simulated virtual document uri → entity name (for export default file names etc.) */
export function getSimulationEntityName(uri: vscode.Uri): string {
  return decodeURIComponent(uri.path.replace(/^\/+/, '').replace(/\.dbsim$/, ''));
}

/** entity name → simulated document full text (a missing snapshot honestly yields an empty state, no fabricated table structure) */
export function buildDatabaseSimulationText(entityName: string): string {
  const snapshot = getDatabaseSchemaSnapshot(entityName);
  if (!snapshot) {
    return renderSimulationDocument(null, null);
  }
  return renderSimulationDocument(snapshot, simulateInitialRows(snapshot));
}

export class KBEngineDatabaseSimulationProvider implements vscode.TextDocumentContentProvider {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.onDidChangeEmitter.event;

  provideTextDocumentContent(uri: vscode.Uri): string {
    return buildDatabaseSimulationText(getSimulationEntityName(uri));
  }

  /** IDE-SCH-005: re-fetch all open .dbsim documents (a table-prefix switch swaps in the new table names immediately) */
  refresh(): void {
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme === KBENGINE_DATABASE_SIMULATION_SCHEME) {
        this.onDidChangeEmitter.fire(document.uri);
      }
    }
  }

  dispose(): void {
    this.onDidChangeEmitter.dispose();
  }
}
