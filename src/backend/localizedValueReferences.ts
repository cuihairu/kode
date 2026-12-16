import {
  type PythonConfigPrimaryKey,
  type PythonConfigValueFact,
  type PythonConfigValueSnapshot
} from './pythonConfigValueIndex';
import type { LanguageTableBindingConfig } from './languageTableBinding';
import { queryLocalizedValue } from './localizedValueQuery';

export interface LocalizedValueReferenceEdgeConfig {
  sourceTableName: string;
  sourceField: string;
  targetTableName: string;
  targetIdColumn: string;
}

export type LocalizedValueReferenceResult =
  | { status: 'resolved'; id: PythonConfigPrimaryKey; text: string; languageId: PythonConfigPrimaryKey;
      usedFallback: boolean; source: PythonConfigValueFact; target: PythonConfigValueFact;
      trace: readonly { table: string; tableName: string; rowKey: PythonConfigPrimaryKey; field: string }[] }
  | { status: 'missing' | 'dynamic' | 'duplicate' | 'unbound' | 'cycle'; detail?: string };

function typed(value: PythonConfigPrimaryKey): string { return JSON.stringify(value); }
interface SnapshotLookup {
  tablesByName: Map<string, string[]>;
  rowsByTable: Map<string, PythonConfigValueFact[]>;
  rowsByKey: Map<string, PythonConfigValueFact[]>;
  fieldsByRowAndName: Map<string, PythonConfigValueFact[]>;
  rowsByFieldValue: Map<string, Array<{ row: PythonConfigValueFact; fact: PythonConfigValueFact }>>;
}
const snapshotLookups = new WeakMap<PythonConfigValueSnapshot, SnapshotLookup>();
let snapshotLookupBuilds = 0;

function tableRowKey(table: string, key: PythonConfigPrimaryKey): string { return `${table}\0${typed(key)}`; }
function lookupFor(snapshot: PythonConfigValueSnapshot): SnapshotLookup {
  const cached = snapshotLookups.get(snapshot);
  if (cached) return cached;
  const lookup: SnapshotLookup = {
    tablesByName: new Map(), rowsByTable: new Map(), rowsByKey: new Map(),
    fieldsByRowAndName: new Map(), rowsByFieldValue: new Map()
  };
  for (const fact of snapshot.facts) {
    const tables = lookup.tablesByName.get(fact.tableName) ?? [];
    if (!tables.includes(fact.table)) { tables.push(fact.table); lookup.tablesByName.set(fact.tableName, tables); }
    if (fact.fieldPath.length === 0) {
      const rows = lookup.rowsByTable.get(fact.table) ?? [];
      rows.push(fact);
      lookup.rowsByTable.set(fact.table, rows);
      const rowKey = tableRowKey(fact.table, fact.primaryKey);
      const keyed = lookup.rowsByKey.get(rowKey) ?? [];
      keyed.push(fact);
      lookup.rowsByKey.set(rowKey, keyed);
    }
    if (fact.fieldPath.length === 1 && fact.fieldPath[0].kind === 'field') {
      const fieldName = String(fact.fieldPath[0].value);
      const fieldKey = `${tableRowKey(fact.table, fact.primaryKey)}\0${fieldName}`;
      const rowFields = lookup.fieldsByRowAndName.get(fieldKey) ?? [];
      rowFields.push(fact);
      lookup.fieldsByRowAndName.set(fieldKey, rowFields);
      const id = typedValue(fact.value);
      if (id !== null) {
        const valueKey = `${fact.table}\0${fieldName}\0${id}`;
        const matches = lookup.rowsByFieldValue.get(valueKey) ?? [];
        const rows = lookup.rowsByKey.get(tableRowKey(fact.table, fact.primaryKey)) ?? [];
        for (const row of rows) matches.push({ row, fact });
        lookup.rowsByFieldValue.set(valueKey, matches);
      }
    }
  }
  snapshotLookups.set(snapshot, lookup);
  snapshotLookupBuilds += 1;
  return lookup;
}

export function localizedReferenceLookupStats(snapshot: PythonConfigValueSnapshot): { factCount: number; tableCount: number; lookupBuilds: number } {
  const lookup = lookupFor(snapshot);
  return { factCount: snapshot.facts.length, tableCount: lookup.rowsByTable.size, lookupBuilds: snapshotLookupBuilds };
}
function isPrimaryKey(value: PythonConfigValueFact['value']): value is PythonConfigPrimaryKey {
  return value !== null && (value.kind === 'int' || value.kind === 'float' || value.kind === 'str' || value.kind === 'bool');
}

function tablesNamed(snapshot: PythonConfigValueSnapshot, name: string): string[] {
  return lookupFor(snapshot).tablesByName.get(name) ?? [];
}

function rowFacts(snapshot: PythonConfigValueSnapshot, table: string): PythonConfigValueFact[] {
  return lookupFor(snapshot).rowsByTable.get(table) ?? [];
}

function fields(snapshot: PythonConfigValueSnapshot, table: string, rowKey: PythonConfigPrimaryKey,
  field: string): PythonConfigValueFact[] {
  return lookupFor(snapshot).fieldsByRowAndName.get(`${tableRowKey(table, rowKey)}\0${field}`) ?? [];
}

function rowsForValue(snapshot: PythonConfigValueSnapshot, table: string, field: string, value: PythonConfigPrimaryKey) {
  return lookupFor(snapshot).rowsByFieldValue.get(`${table}\0${field}\0${typed(value)}`) ?? [];
}

/** Follow configured static foreign-key fields to the localization table. Never selects a duplicate row. */
export function resolveLocalizedValueReference(
  snapshot: PythonConfigValueSnapshot,
  edges: readonly LocalizedValueReferenceEdgeConfig[],
  startTableName: string,
  startRowKey: PythonConfigPrimaryKey,
  languageTable: LanguageTableBindingConfig,
  selectedLanguageId: PythonConfigPrimaryKey,
  fallbackLanguageIds: readonly PythonConfigPrimaryKey[] = []
): LocalizedValueReferenceResult {
  const sourceTables = tablesNamed(snapshot, startTableName);
  if (sourceTables.length !== 1) return { status: 'unbound', detail: `source table '${startTableName}' is missing or ambiguous` };
  let currentTableName = startTableName;
  let currentTable = sourceTables[0];
  let currentRowKey = startRowKey;
  const visited = new Set<string>();
  const trace: Array<{ table: string; tableName: string; rowKey: PythonConfigPrimaryKey; field: string }> = [];
  for (let step = 0; step <= edges.length; step += 1) {
    const identity = `${currentTable}\0${typed(currentRowKey)}`;
    if (visited.has(identity)) return { status: 'cycle', detail: `reference cycle at '${currentTableName}'` };
    visited.add(identity);
    const applicable = edges.filter(edge => edge.sourceTableName === currentTableName);
    if (applicable.length !== 1) return { status: 'unbound', detail: applicable.length ? `multiple reference fields configured for '${currentTableName}'` : `no reference edge from '${currentTableName}'` };
    const edge = applicable[0];
    const sourceValues = fields(snapshot, currentTable, currentRowKey, edge.sourceField);
    if (sourceValues.length === 0) return { status: 'missing', detail: `field '${edge.sourceField}' is missing` };
    if (sourceValues.length !== 1) return { status: 'duplicate', detail: `field '${edge.sourceField}' is ambiguous` };
    const source = sourceValues[0];
    trace.push({ table: currentTable, tableName: currentTableName, rowKey: currentRowKey, field: edge.sourceField });
    if (!isPrimaryKey(source.value)) return source.value === null ? { status: 'dynamic', detail: `field '${edge.sourceField}' is dynamic` } : { status: 'dynamic', detail: `field '${edge.sourceField}' is not a scalar ID` };
    const sourceId = source.value;
    const targetTables = tablesNamed(snapshot, edge.targetTableName);
    if (targetTables.length !== 1) return { status: 'unbound', detail: `target table '${edge.targetTableName}' is missing or ambiguous` };
    const targetTable = targetTables[0];
    if (edge.targetTableName === languageTable.tableName) {
      const localized = queryLocalizedValue(snapshot, languageTable, sourceId, selectedLanguageId, fallbackLanguageIds);
      if (localized.status !== 'resolved') {
        if (localized.status === 'language-unconfigured' || localized.status === 'unbound') return { status: 'unbound', detail: 'reason' in localized ? localized.reason : 'language is not configured' };
        if (localized.status === 'duplicate') return { status: 'duplicate', detail: localized.reason };
        if (localized.status === 'dynamic') return { status: 'dynamic', detail: `language ${JSON.stringify(localized.languageId)} is dynamic` };
        return { status: 'missing' };
      }
      const languageRecords = rowsForValue(snapshot, targetTable, edge.targetIdColumn, sourceId)
        .map(match => match.row).filter((row, index, all) => all.findIndex(other => typed(other.primaryKey) === typed(row.primaryKey)) === index);
      if (languageRecords.length !== 1) return { status: languageRecords.length ? 'duplicate' : 'missing', detail: `target ID '${String(sourceId.value)}' does not resolve uniquely` };
      const idFacts = fields(snapshot, targetTable, languageRecords[0].primaryKey, edge.targetIdColumn);
      const target = idFacts[0];
      if (!target) return { status: 'missing', detail: `target ID column '${edge.targetIdColumn}' is missing` };
      trace.push({ table: targetTable, tableName: edge.targetTableName,
        rowKey: languageRecords[0].primaryKey, field: edge.targetIdColumn });
      return {
        status: 'resolved', id: sourceId, text: localized.text, languageId: localized.languageId,
        usedFallback: localized.usedFallback, source, target, trace
      };
    }
    const targetRows = rowsForValue(snapshot, targetTable, edge.targetIdColumn, sourceId);
    if (targetRows.length === 0) return { status: 'missing', detail: `target ID column '${edge.targetIdColumn}' has no match` };
    if (targetRows.length !== 1) return { status: 'duplicate', detail: `target ID column '${edge.targetIdColumn}' has duplicate matches` };
    currentTableName = edge.targetTableName;
    currentTable = targetTable;
    currentRowKey = targetRows[0].row.primaryKey;
  }
  return { status: 'cycle', detail: 'reference traversal exceeded configured edge count' };
}

function typedValue(value: PythonConfigValueFact['value']): string | null {
  return value !== null && (value.kind === 'int' || value.kind === 'float' || value.kind === 'str' || value.kind === 'bool')
    ? typed(value) : null;
}

function rowSignature(facts: readonly PythonConfigValueFact[]): string {
  return JSON.stringify(facts.map(fact => ({ path: fact.fieldPath, value: fact.value, range: fact.valueRange }))
    .sort((left, right) => JSON.stringify(left.path).localeCompare(JSON.stringify(right.path))));
}

/** Cached reference queries with row-level invalidation; failed lookups are intentionally not cached. */
export class LocalizedValueReferenceIndex {
  private snapshot: PythonConfigValueSnapshot;
  private readonly cache = new Map<string, Extract<LocalizedValueReferenceResult, { status: 'resolved' }>>();
  computations = 0;

  constructor(snapshot: PythonConfigValueSnapshot, private readonly edges: readonly LocalizedValueReferenceEdgeConfig[],
    private readonly languageTable: LanguageTableBindingConfig,
    private readonly selectedLanguageId: PythonConfigPrimaryKey,
    private readonly fallbackLanguageIds: readonly PythonConfigPrimaryKey[] = []) {
    this.snapshot = snapshot;
  }

  resolve(startTableName: string, startRowKey: PythonConfigPrimaryKey): LocalizedValueReferenceResult {
    const cacheKey = `${startTableName}\0${typed(startRowKey)}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    this.computations += 1;
    const result = resolveLocalizedValueReference(this.snapshot, this.edges, startTableName, startRowKey,
      this.languageTable, this.selectedLanguageId, this.fallbackLanguageIds);
    if (result.status === 'resolved') this.cache.set(cacheKey, result);
    return result;
  }

  /** Replace the snapshot and evict only cached paths that touched changed rows. */
  updateSnapshot(next: PythonConfigValueSnapshot, changedUris: readonly string[]): void {
    const changed = new Set<string>();
    const uris = new Set(changedUris.map(uri => uri.replace(/\\/g, '/').toLowerCase()));
    const collect = (snapshot: PythonConfigValueSnapshot): Map<string, string> => {
      const groups = new Map<string, PythonConfigValueFact[]>();
      for (const fact of snapshot.facts) {
        if (!uris.has(fact.uri.replace(/\\/g, '/').toLowerCase())) continue;
        const key = `${fact.table}\0${typed(fact.primaryKey)}`;
        const group = groups.get(key) ?? [];
        group.push(fact);
        groups.set(key, group);
      }
      return new Map([...groups].map(([key, facts]) => [key, rowSignature(facts)]));
    };
    const before = collect(this.snapshot);
    const after = collect(next);
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(key) !== after.get(key)) changed.add(key);
    }
    this.snapshot = next;
    if (changed.size === 0) return;
    for (const [key, result] of this.cache) {
      if (result.trace.some(path => changed.has(`${path.table}\0${typed(path.rowKey)}`))) this.cache.delete(key);
    }
  }
}
