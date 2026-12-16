import {
  queryPythonConfigValue,
  type PythonConfigPrimaryKey,
  type PythonConfigValueFact,
  type PythonConfigValueSnapshot
} from './pythonConfigValueIndex';
import { validateLanguageTableBinding, type LanguageTableBindingConfig } from './languageTableBinding';

export type LocalizedTranslationDiagnostic =
  | { code: 'language-unconfigured'; languageId: PythonConfigPrimaryKey; message: string }
  | { code: 'translation-missing'; languageId: PythonConfigPrimaryKey; recordId: PythonConfigPrimaryKey;
      message: string; uri: string; range: PythonConfigValueFact['valueRange'] };

function typed(value: PythonConfigPrimaryKey): string { return JSON.stringify(value); }

/** Check a project-defined required language set; dynamic cells are not missing translations. */
export function diagnoseRequiredTranslations(
  snapshot: PythonConfigValueSnapshot,
  config: LanguageTableBindingConfig,
  requiredLanguageIds: readonly PythonConfigPrimaryKey[],
  indexReady = false
): LocalizedTranslationDiagnostic[] {
  if (!indexReady) return [];
  const binding = validateLanguageTableBinding(snapshot, config);
  if (binding.status !== 'active') return [];
  const diagnostics: LocalizedTranslationDiagnostic[] = [];
  const configured = new Set(binding.languages.map(language => typed(language.languageId)));
  const unconfigured = new Set<string>();
  for (const languageId of requiredLanguageIds) {
    const key = typed(languageId);
    if (!configured.has(key) && !unconfigured.has(key)) {
      unconfigured.add(key);
      diagnostics.push({ code: 'language-unconfigured', languageId,
        message: `Required language ${JSON.stringify(languageId)} has no configured table column` });
      continue;
    }
    const language = binding.languages.find(item => typed(item.languageId) === key);
    if (!language) continue;
    for (const [recordKey, record] of binding.records) {
      const text = queryPythonConfigValue(snapshot, binding.table, record.tableKey, [{ kind: 'field', value: language.column }]);
      if (text) continue;
      const row = snapshot.facts.find(fact => fact.table === binding.table
        && typed(fact.primaryKey) === typed(record.tableKey) && fact.fieldPath.length === 0);
      if (!row) continue;
      const recordId = record.languageId;
      diagnostics.push({ code: 'translation-missing', languageId, recordId,
        message: `Missing ${JSON.stringify(languageId)} translation for ID ${recordKey}`,
        uri: row.uri, range: row.valueRange });
    }
  }
  return diagnostics;
}
