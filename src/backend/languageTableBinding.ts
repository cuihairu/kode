import {
  type PythonConfigPrimaryKey,
  type PythonConfigValueFact,
  type PythonConfigValueSnapshot
} from './pythonConfigValueIndex';
import type { PythonLiteralValue } from './pythonGlobalLiterals';

export interface LanguageColumnBinding {
  /** Language ID from project configuration; type is retained (1 differs from "1"). */
  languageId: PythonConfigPrimaryKey;
  column: string;
}

export interface LanguageTableBindingConfig {
  /** Exact generated table binding name; no guessed default is supplied. */
  tableName: string;
  idColumn: string;
  languages: readonly LanguageColumnBinding[];
}

export interface LanguageRecordLookup {
  languageId: PythonConfigPrimaryKey;
  tableKey: PythonConfigPrimaryKey;
  idRange: PythonConfigValueFact['valueRange'];
}

export type LanguageTableBindingResult =
  | {
      status: 'active'; table: string; tableName: string; idColumn: string;
      idKind: PythonConfigPrimaryKey['kind']; languages: readonly LanguageColumnBinding[];
      records: ReadonlyMap<string, LanguageRecordLookup>;
    }
  | {
      status: 'inactive'; reason:
        | 'table-missing' | 'table-ambiguous' | 'id-column-missing' | 'id-column-ambiguous' | 'id-value-unknown'
        | 'id-type-mismatch' | 'duplicate-id' | 'language-columns-empty'
        | 'language-column-missing' | 'language-column-ambiguous' | 'language-id-ambiguous';
      detail: string;
    };

function scalarId(value: PythonLiteralValue | null): PythonConfigPrimaryKey | null {
  if (!value || (value.kind !== 'int' && value.kind !== 'float' && value.kind !== 'str' && value.kind !== 'bool')) return null;
  return value;
}

function typedId(value: PythonConfigPrimaryKey): string {
  return JSON.stringify(value);
}

/** Validate an explicitly configured localization table against the current workspace snapshot. */
export function validateLanguageTableBinding(
  snapshot: PythonConfigValueSnapshot,
  config: LanguageTableBindingConfig
): LanguageTableBindingResult {
  const candidates = [...new Set(snapshot.facts.filter(fact => fact.tableName === config.tableName).map(fact => fact.table))];
  if (candidates.length === 0) return { status: 'inactive', reason: 'table-missing', detail: `table '${config.tableName}' was not found` };
  if (candidates.length > 1) return { status: 'inactive', reason: 'table-ambiguous', detail: `table '${config.tableName}' resolves to ${candidates.length} files` };
  if (config.languages.length === 0) return { status: 'inactive', reason: 'language-columns-empty', detail: 'no language columns are configured' };
  const table = candidates[0];
  const rows = snapshot.facts.filter(fact => fact.table === table && fact.fieldPath.length === 0);
  const byRowAndField = new Map<string, PythonConfigValueFact[]>();
  const columnNames = new Set<string>();
  for (const fact of snapshot.facts) {
    if (fact.table !== table || fact.fieldPath.length !== 1 || fact.fieldPath[0].kind !== 'field') continue;
    const field = String(fact.fieldPath[0].value);
    columnNames.add(field);
    const key = `${typedId(fact.primaryKey)}\0${field}`;
    const values = byRowAndField.get(key) ?? [];
    values.push(fact);
    byRowAndField.set(key, values);
  }
  const fieldValue = (tableKey: PythonConfigPrimaryKey, field: string): PythonConfigValueFact[] =>
    byRowAndField.get(`${typedId(tableKey)}\0${field}`) ?? [];
  const rowKeys = new Map<string, PythonConfigPrimaryKey>();
  for (const row of rows) {
    const id = typedId(row.primaryKey);
    if (rowKeys.has(id)) return { status: 'inactive', reason: 'duplicate-id', detail: `duplicate table key in '${table}'` };
    rowKeys.set(id, row.primaryKey);
  }
  const records = new Map<string, LanguageRecordLookup>();
  let idKind: PythonConfigPrimaryKey['kind'] | undefined;
  for (const tableKey of rowKeys.values()) {
    const idFacts = fieldValue(tableKey, config.idColumn);
    if (idFacts.length === 0) return { status: 'inactive', reason: 'id-column-missing', detail: `row omits ID column '${config.idColumn}'` };
    if (idFacts.length !== 1) return { status: 'inactive', reason: 'id-column-ambiguous', detail: `ID column '${config.idColumn}' is ambiguous` };
    const fact = idFacts[0];
    const id = scalarId(fact.value);
    if (!id) return { status: 'inactive', reason: 'id-value-unknown', detail: `ID column '${config.idColumn}' is not a static scalar` };
    if (idKind && idKind !== id.kind) return { status: 'inactive', reason: 'id-type-mismatch', detail: `ID column '${config.idColumn}' mixes ${idKind} and ${id.kind}` };
    idKind = id.kind;
    const key = typedId(id);
    if (records.has(key)) return { status: 'inactive', reason: 'duplicate-id', detail: `duplicate value in ID column '${config.idColumn}'` };
    records.set(key, { languageId: id, tableKey, idRange: fact.valueRange });
  }
  if (!idKind) return { status: 'inactive', reason: 'id-value-unknown', detail: 'table has no statically indexed records' };
  const languageIds = new Set<string>();
  for (const language of config.languages) {
    const id = typedId(language.languageId);
    if (languageIds.has(id)) return { status: 'inactive', reason: 'language-id-ambiguous', detail: 'a language ID is configured more than once' };
    languageIds.add(id);
    if ([...rowKeys.values()].some(tableKey => fieldValue(tableKey, language.column).length > 1)) {
      return { status: 'inactive', reason: 'language-column-ambiguous', detail: `language column '${language.column}' is duplicated` };
    }
    const hasColumn = columnNames.has(language.column);
    if (!hasColumn) return { status: 'inactive', reason: 'language-column-missing', detail: `language column '${language.column}' was not found` };
  }
  return { status: 'active', table, tableName: config.tableName, idColumn: config.idColumn,
    idKind, languages: [...config.languages], records };
}
