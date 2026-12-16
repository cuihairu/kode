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
      trace: readonly { tableName: string; rowKey: PythonConfigPrimaryKey; field: string }[] }
  | { status: 'missing' | 'dynamic' | 'duplicate' | 'unbound' | 'cycle'; detail?: string };

function typed(value: PythonConfigPrimaryKey): string { return JSON.stringify(value); }
function isPrimaryKey(value: PythonConfigValueFact['value']): value is PythonConfigPrimaryKey {
  return value !== null && (value.kind === 'int' || value.kind === 'float' || value.kind === 'str' || value.kind === 'bool');
}

function tablesNamed(snapshot: PythonConfigValueSnapshot, name: string): string[] {
  return [...new Set(snapshot.facts.filter(fact => fact.tableName === name).map(fact => fact.table))];
}

function rowFacts(snapshot: PythonConfigValueSnapshot, table: string): PythonConfigValueFact[] {
  return snapshot.facts.filter(fact => fact.table === table && fact.fieldPath.length === 0);
}

function fields(snapshot: PythonConfigValueSnapshot, table: string, rowKey: PythonConfigPrimaryKey,
  field: string): PythonConfigValueFact[] {
  return snapshot.facts.filter(fact => fact.table === table && typed(fact.primaryKey) === typed(rowKey)
    && fact.fieldPath.length === 1 && fact.fieldPath[0].kind === 'field' && fact.fieldPath[0].value === field);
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
  const trace: Array<{ tableName: string; rowKey: PythonConfigPrimaryKey; field: string }> = [];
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
    trace.push({ tableName: currentTableName, rowKey: currentRowKey, field: edge.sourceField });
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
      const languageRecords = rowFacts(snapshot, targetTable).filter(row => {
        const idFields = fields(snapshot, targetTable, row.primaryKey, edge.targetIdColumn);
        return idFields.length === 1 && typedValue(idFields[0].value) === typed(sourceId);
      });
      if (languageRecords.length !== 1) return { status: languageRecords.length ? 'duplicate' : 'missing', detail: `target ID '${String(sourceId.value)}' does not resolve uniquely` };
      const idFacts = fields(snapshot, targetTable, languageRecords[0].primaryKey, edge.targetIdColumn);
      const target = idFacts[0];
      if (!target) return { status: 'missing', detail: `target ID column '${edge.targetIdColumn}' is missing` };
      return {
        status: 'resolved', id: sourceId, text: localized.text, languageId: localized.languageId,
        usedFallback: localized.usedFallback, source, target, trace
      };
    }
    const targetRows = rowFacts(snapshot, targetTable).flatMap(row => fields(snapshot, targetTable, row.primaryKey, edge.targetIdColumn)
      .filter(fact => typedValue(fact.value) === typed(sourceId)).map(fact => ({ row, fact })));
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
