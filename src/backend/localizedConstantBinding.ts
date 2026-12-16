import {
  resolvePythonModuleConstant,
  type PythonConstantSourceAccess
} from './pythonConstantResolver';
import type { PythonLiteralValue } from './pythonGlobalLiterals';
import type { ConfigValuePosition, PythonConfigPrimaryKey, PythonConfigValueSnapshot } from './pythonConfigValueIndex';
import { validateLanguageTableBinding, type LanguageTableBindingConfig } from './languageTableBinding';
import { queryLocalizedValue } from './localizedValueQuery';

export interface LocalizedConstantBindingConfig {
  languageTable: LanguageTableBindingConfig;
  /** Exact source URIs allowed to define language-ID constants; no default module is inferred. */
  allowedConstantModules: readonly string[];
  selectedLanguageId: PythonConfigPrimaryKey;
  fallbackLanguageIds: readonly PythonConfigPrimaryKey[];
}

export type LocalizedConstantBindingResult =
  | {
      status: 'resolved'; value: string; languageId: PythonConfigPrimaryKey; usedFallback: boolean;
      constant: { uri: string; name: string; line: number; character: number };
      definition: { uri: string; name: string; line: number; character: number };
      record: { uri: string; line: number; character: number; endLine: number; endCharacter: number };
      textRange: ConfigValuePosition;
    }
  | { status: 'not-constant' | 'unrelated-module' | 'not-language-id' | 'record-missing' | 'missing' }
  | { status: 'unresolved'; reason: string }
  | { status: 'duplicate'; reason: string }
  | { status: 'unbound'; reason: string }
  | { status: 'language-unconfigured'; languageId: PythonConfigPrimaryKey }
  | { status: 'dynamic'; languageId: PythonConfigPrimaryKey };

function primaryKey(value: PythonLiteralValue): PythonConfigPrimaryKey | null {
  if (value.kind === 'int' || value.kind === 'float' || value.kind === 'str' || value.kind === 'bool') return value;
  return null;
}

function normalizeUri(uri: string): string {
  const normalized = uri.replace(/\\/g, '/').replace(/\/$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Bind a constant symbol to an explicit localization table and return both declaration ranges. */
export function resolveLocalizedConstantReference(
  snapshot: PythonConfigValueSnapshot,
  constantUri: string,
  constantName: string,
  sourceAccess: PythonConstantSourceAccess,
  config: LocalizedConstantBindingConfig
): LocalizedConstantBindingResult {
  if (!/^[A-Za-z_]\w*$/.test(constantName)) return { status: 'not-constant' };
  const resolved = resolvePythonModuleConstant(constantUri, constantName, sourceAccess);
  if (resolved.status !== 'known') return { status: 'unresolved', reason: resolved.reason };
  const allowed = new Set(config.allowedConstantModules.map(normalizeUri));
  if (!allowed.has(normalizeUri(resolved.definition.uri ?? ''))) return { status: 'unrelated-module' };
  const id = primaryKey(resolved.value);
  if (!id) return { status: 'not-language-id' };
  const tableBinding = validateLanguageTableBinding(snapshot, config.languageTable);
  if (tableBinding.status !== 'active') {
    if (tableBinding.reason === 'duplicate-id') return { status: 'duplicate', reason: tableBinding.detail };
    return { status: 'unbound', reason: `${tableBinding.reason}: ${tableBinding.detail}` };
  }
  const record = tableBinding.records.get(JSON.stringify(id));
  if (!record) return { status: 'record-missing' };
  const localized = queryLocalizedValue(snapshot, config.languageTable, id,
    config.selectedLanguageId, config.fallbackLanguageIds);
  if (localized.status === 'dynamic' || localized.status === 'duplicate' || localized.status === 'unbound'
    || localized.status === 'language-unconfigured' || localized.status === 'missing') return localized;
  return {
    status: 'resolved', value: localized.text, languageId: localized.languageId,
    usedFallback: localized.usedFallback, constant: resolved.binding,
    definition: { uri: resolved.definition.uri ?? constantUri, name: resolved.definition.name,
      line: resolved.definition.line, character: resolved.definition.character },
    record: { uri: localized.uri, ...record.idRange }, textRange: localized.range
  };
}
