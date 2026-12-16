import {
  type PythonConfigPrimaryKey,
  type PythonConfigValueFact,
  type PythonConfigValueSnapshot
} from './pythonConfigValueIndex';
import type { LanguageTableBindingConfig } from './languageTableBinding';
import {
  resolveLocalizedValueReference,
  type LocalizedValueReferenceEdgeConfig
} from './localizedValueReferences';

export interface LocalizedReferenceDiagnostic {
  code: 'missing-localized-reference';
  message: string;
  uri: string;
  range: PythonConfigValueFact['valueRange'];
  sourceTableName: string;
  sourceField: string;
  value: PythonConfigPrimaryKey;
}

function typed(value: PythonConfigPrimaryKey): string { return JSON.stringify(value); }
function isId(value: PythonConfigValueFact['value']): value is PythonConfigPrimaryKey {
  return value !== null && (value.kind === 'int' || value.kind === 'float' || value.kind === 'str' || value.kind === 'bool');
}

/** Report only loaded, static, unambiguously bound references that have no target translation. */
export function diagnoseMissingLocalizedReferences(
  snapshot: PythonConfigValueSnapshot,
  edges: readonly LocalizedValueReferenceEdgeConfig[],
  languageTable: LanguageTableBindingConfig,
  selectedLanguageId: PythonConfigPrimaryKey,
  fallbackLanguageIds: readonly PythonConfigPrimaryKey[] = [],
  indexReady = false
): LocalizedReferenceDiagnostic[] {
  if (!indexReady) return [];
  const diagnostics: LocalizedReferenceDiagnostic[] = [];
  const emitted = new Set<string>();
  for (const edge of edges) {
    const tables = [...new Set(snapshot.facts.filter(fact => fact.tableName === edge.sourceTableName).map(fact => fact.table))];
    if (tables.length !== 1) continue;
    const sourceTable = tables[0];
    const rows = snapshot.facts.filter(fact => fact.table === sourceTable && fact.fieldPath.length === 0);
    for (const row of rows) {
      const sourceFields = snapshot.facts.filter(fact => fact.table === sourceTable
        && typed(fact.primaryKey) === typed(row.primaryKey)
        && fact.fieldPath.length === 1 && fact.fieldPath[0].kind === 'field'
        && fact.fieldPath[0].value === edge.sourceField);
      if (sourceFields.length !== 1 || !isId(sourceFields[0].value)) continue;
      const source = sourceFields[0];
      const sourceId = source.value as PythonConfigPrimaryKey;
      const result = resolveLocalizedValueReference(snapshot, edges, edge.sourceTableName, row.primaryKey,
        languageTable, selectedLanguageId, fallbackLanguageIds);
      if (result.status !== 'missing') continue;
      const diagnosticKey = `${source.uri}:${source.valueRange?.line}:${source.valueRange?.character}`;
      if (emitted.has(diagnosticKey)) continue;
      emitted.add(diagnosticKey);
      diagnostics.push({
        code: 'missing-localized-reference',
        message: `No localized record resolves for ${edge.sourceField}=${JSON.stringify(sourceId)}`,
        uri: source.uri, range: source.valueRange, sourceTableName: edge.sourceTableName,
        sourceField: edge.sourceField, value: sourceId
      });
    }
  }
  return diagnostics;
}
