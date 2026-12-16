import {
  queryPythonConfigValue,
  type PythonConfigPrimaryKey,
  type PythonConfigValueSnapshot
} from './pythonConfigValueIndex';
import { validateLanguageTableBinding, type LanguageTableBindingConfig } from './languageTableBinding';

const bindingCache = new WeakMap<PythonConfigValueSnapshot, Map<string, ReturnType<typeof validateLanguageTableBinding>>>();

function cachedBinding(snapshot: PythonConfigValueSnapshot, config: LanguageTableBindingConfig) {
  let byConfig = bindingCache.get(snapshot);
  if (!byConfig) { byConfig = new Map(); bindingCache.set(snapshot, byConfig); }
  const key = JSON.stringify(config);
  let result = byConfig.get(key);
  if (!result) {
    result = validateLanguageTableBinding(snapshot, config);
    byConfig.set(key, result);
  }
  return result;
}

export type LocalizedValueResult =
  | {
      status: 'resolved'; text: string; languageId: PythonConfigPrimaryKey;
      usedFallback: boolean; uri: string; range: { line: number; character: number; endLine: number; endCharacter: number };
    }
  | { status: 'missing' }
  | { status: 'duplicate'; reason: string }
  | { status: 'unbound'; reason: string }
  | { status: 'language-unconfigured'; languageId: PythonConfigPrimaryKey }
  | { status: 'dynamic'; languageId: PythonConfigPrimaryKey };

function idKey(value: PythonConfigPrimaryKey): string {
  return JSON.stringify(value);
}

/**
 * Resolve one translation with an explicit ordered fallback list. Empty strings are present text;
 * missing cells continue to the next configured ID, while dynamic cells stay unknown and stop.
 */
export function queryLocalizedValue(
  snapshot: PythonConfigValueSnapshot,
  bindingConfig: LanguageTableBindingConfig,
  recordId: PythonConfigPrimaryKey,
  selectedLanguageId: PythonConfigPrimaryKey,
  fallbackLanguageIds: readonly PythonConfigPrimaryKey[] = []
): LocalizedValueResult {
  const binding = cachedBinding(snapshot, bindingConfig);
  if (binding.status !== 'active') {
    if (binding.reason === 'duplicate-id') return { status: 'duplicate', reason: binding.detail };
    return { status: 'unbound', reason: `${binding.reason}: ${binding.detail}` };
  }
  const ordered = [selectedLanguageId, ...fallbackLanguageIds.filter(id => idKey(id) !== idKey(selectedLanguageId))];
  for (let index = 0; index < ordered.length; index += 1) {
    const languageId = ordered[index];
    const language = binding.languages.find(candidate => idKey(candidate.languageId) === idKey(languageId));
    if (!language) return { status: 'language-unconfigured', languageId };
    const record = binding.records.get(idKey(recordId));
    if (!record) return { status: 'missing' };
    const fact = queryPythonConfigValue(snapshot, binding.table, record.tableKey, [
      { kind: 'field', value: language.column }
    ]);
    if (!fact) continue;
    if (fact.value === null || fact.value.kind !== 'str') return { status: 'dynamic', languageId };
    return {
      status: 'resolved', text: fact.value.value, languageId, usedFallback: index > 0,
      uri: fact.uri, range: fact.valueRange
    };
  }
  return { status: 'missing' };
}
