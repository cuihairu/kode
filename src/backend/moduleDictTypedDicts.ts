/**
 * MODULE-DICT-TYPEDDICT-001: module-level dict TypedDict derivation for ANY
 * `.py` source — the write-site machinery (configCacheWrites.inferCacheWrites)
 * unlocked from its config-dir/`config/__init__.py` plan gate.
 *
 * User requirement (2026-12-25, repeated): derive a global dict's TypedDict from
 * how the code reads and writes it - above all the types written AT the write
 * sites. Two record sources merge:
 *  1. dict literals (`X = {...}`) — collectDictLiteralRecords, unchanged rules;
 *  2. module-owned empty dicts (`X = {}` / `X = dict()`) filled by subscript
 *     writes / `.update({...})` / `setdefault` — inferCacheWrites, seeded with
 *     the literal records so write-site RHS that subscripts a known table
 *     resolves to that table's row type instead of Any.
 *
 * `unsafe` caches (mixed literal/dynamic keys, script-level rebinding) are
 * dropped by inferCacheWrites itself — an absent record is an honest "cannot
 * derive", never a guessed shape. Pure: no IO, no settings, no glob gate.
 */
import { buildExprContext } from './typeExpressionAst';
import { inferCacheWrites, type Table } from './configCacheWrites';
import { collectDictLiteralRecords, type ConfigTypedDict } from './configTypedDict';

export function collectModuleDictRecords(text: string, file: string): ConfigTypedDict[] {
  const literals = collectDictLiteralRecords(text, file);
  const tables = new Map<string, Table>(literals.map(td => [td.sourceVar, { record: td, row: td.name }]));
  const ctx = buildExprContext(text.replace(/\r\n/g, '\n').split('\n'));
  inferCacheWrites(ctx, file, tables);
  // inferCacheWrites adds one Table per derivable empty-dict binding; literal
  // bindings keep their literal-derived record (write sites never shadow them:
  // the `tables.has` guard skips bindings that already carry a record).
  return [...tables.values()].map(table => table.record);
}

/** Hover annotation for a module dict record: `table` → `dict[key, Row]`, else the TypedDict row name. */
export function moduleDictAnnotation(record: ConfigTypedDict): string {
  return record.kind === 'table'
    ? 'dict[' + (record.keyType ?? 'int') + ', ' + record.name + ']'
    : record.name;
}
