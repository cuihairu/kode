import {
  type PythonConfigPrimaryKey,
  type PythonConfigValueFact,
  type PythonConfigValueSnapshot
} from './pythonConfigValueIndex';
import type { LanguageTableBindingConfig } from './languageTableBinding';

export interface DuplicateLocalizedId {
  id: PythonConfigPrimaryKey;
  definitions: readonly { uri: string; range: PythonConfigValueFact['valueRange'] }[];
}

export type DuplicateLocalizedIdReport =
  | { status: 'checked'; duplicates: readonly DuplicateLocalizedId[] }
  | { status: 'unbound'; reason: 'table-missing' | 'table-ambiguous' | 'id-column-missing' | 'id-column-ambiguous' };

function typed(value: PythonConfigPrimaryKey): string { return JSON.stringify(value); }
function isId(value: PythonConfigValueFact['value']): value is PythonConfigPrimaryKey {
  return value !== null && (value.kind === 'int' || value.kind === 'float' || value.kind === 'str' || value.kind === 'bool');
}

/** Return all locations for duplicate language IDs without choosing a winning record. */
export function findDuplicateLocalizedIds(
  snapshot: PythonConfigValueSnapshot,
  config: LanguageTableBindingConfig
): DuplicateLocalizedIdReport {
  const tables = [...new Set(snapshot.facts.filter(fact => fact.tableName === config.tableName).map(fact => fact.table))];
  if (tables.length === 0) return { status: 'unbound', reason: 'table-missing' };
  if (tables.length !== 1) return { status: 'unbound', reason: 'table-ambiguous' };
  const table = tables[0];
  const rows = snapshot.facts.filter(fact => fact.table === table && fact.fieldPath.length === 0);
  const values = new Map<string, { id: PythonConfigPrimaryKey; definitions: Array<{ uri: string; range: PythonConfigValueFact['valueRange'] }> }>();
  for (const row of rows) {
    const idFacts = snapshot.facts.filter(fact => fact.table === table
      && JSON.stringify(fact.primaryKey) === JSON.stringify(row.primaryKey)
      && fact.fieldPath.length === 1 && fact.fieldPath[0].kind === 'field'
      && fact.fieldPath[0].value === config.idColumn);
    if (idFacts.length === 0) return { status: 'unbound', reason: 'id-column-missing' };
    if (idFacts.length !== 1) return { status: 'unbound', reason: 'id-column-ambiguous' };
    const idFact = idFacts[0];
    if (!isId(idFact.value)) continue;
    const key = typed(idFact.value);
    const entry = values.get(key) ?? { id: idFact.value, definitions: [] };
    entry.definitions.push({ uri: idFact.uri, range: idFact.valueRange });
    values.set(key, entry);
  }
  return { status: 'checked', duplicates: [...values.values()].filter(entry => entry.definitions.length > 1) };
}
