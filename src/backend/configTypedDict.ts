/**
 * KODE-CFG-TYPEDDICT: TypedDict materialization for Excel-generated config dict
 * literals (pure logic, zero vscode / zero IO). A companion to configDataMutation
 * (KODE-CFG-016) which already detects config directories (configDirGlobs) and
 * reads out a schema; this module adds the one face it lacks — a *named* record
 * type for each rarely-mutated config dict, so a static checker (pyrefly / pyright
 * / pylance) can resolve `GAME_ITEMS[1]["itemId"]` to `int` instead of `Any`.
 *
 * Why a dedicated module: configDataMutation.inferLiteralType flattens a dict
 * literal into an anonymous `dict[K, V]` / `list[...]` (`dict[int, dict[str,
 * int | str]]`), discarding field NAMES. A TypedDict needs `itemId: int` — the
 * field name is the whole point. So this module re-walks the literal keeping the
 * key strings, merges record fields across rows, and renders a TypedDict.
 *
 * Handles the three module-level config literal shapes the game industry emits:
 *   ① scalar table   GAME_GLOBAL = {'attackCooldown': 1.5, ...}   → TypedDict
 *   ② id→record      GAME_ITEMS = {1: {'itemId': 1, 'name': ...}} → dict[int, X] + X TypedDict
 *   ③ record list    GAME_MALL_GOODS = [{'goodsId': 1, ...}]      → list[X] + X TypedDict
 *
 * Naming: derived from the binding name (GAME_ITEMS → Item) with a title-case +
 * singularize step; irregular plurals fall back to a best-effort rule, never
 * guessed beyond that (documented below).
 *
 * Honest boundaries:
 * - Row-field merge is union-only across rows; a key present in some rows and
 *   absent in others keeps its per-row type (absent rows are treated as
 *   Optional-like by the checker, we do NOT fabricate `| None`).
 * - Nesting is one record level deep; a dict value inside a record field stays
 *   an anonymous `dict[...]` / `list[...]` annotation (recursive TypedDict
 *   naming is a later batch).
 * - Only module-level `NAME = <literal>` (zero indent, optional annotation) is
 *   collected; the same-name shadowing / cross-file import face is out of scope.
 *
 * DISK NOTE (PYLANCE-CRASH-001): this module is generation-only. The disk-write /
 * stubPath wiring stays blocked by the Pylance crash forensics gate — nothing is
 * written to disk here; the caller decides when (and whether) to emit the pyi.
 */
import { maskPythonNonCode, type ConfigDataSettings, type ConfigSourceInput } from '../configDataMutation';

/** One TypedDict field (record key → Python annotation text). */
export interface ConfigTypedDictField {
  name: string;
  /** Python annotation (int / str / float / bool / list[int] / dict[str, int] / nested record name). */
  type: string;
}

/** Container shape of the source literal (drives the outer type + whether a record type is emitted). */
export type ConfigTypedDictKind = 'scalar' | 'table' | 'record-list';

/** One materialized record (a TypedDict or a scalar-table shape). */
export interface ConfigTypedDict {
  /** TypedDict class name (title-case, singularized from the binding name). */
  name: string;
  /** Source binding name (GAME_ITEMS), for provenance. */
  sourceVar: string;
  /** Source file (workspace-relative posix path). */
  file: string;
  /** 0-based line of the binding. */
  line: number;
  kind: ConfigTypedDictKind;
  /** Record fields (scalar table: the dict's own keys; table/list: the merged row fields). */
  fields: ConfigTypedDictField[];
}

/** A value parsed from the literal: either a leaf annotation or a nested dict literal. */
interface ParsedValue {
  /** Leaf annotation text, when this value is not an object literal. */
  annotation: string | null;
  /** Nested dict literal span (absolute start + close offsets), when the value is `{...}`. */
  dictSpan: { open: number; close: number } | null;
  /** Nested list literal span, when the value is `[...]`. */
  listSpan: { open: number; close: number } | null;
}

const IDENT = /^[A-Za-z_]\w*$/;

// ---------------------------------------------------------------------------
// Value type inference (leaf-only): builtins and collections recurse; a dict
// value whose fields we are NOT merging (nested inside a record) reuses the
// anonymous flattening so the annotation stays `dict[...]`.
// ---------------------------------------------------------------------------

/** Best-effort singular of a PascalCase word (irregular plurals are a documented boundary). */
const IRREGULAR_SINGULAR: Record<string, string> = {
  people: 'person',
  men: 'man',
  women: 'woman',
  children: 'child',
  goods: 'good',
  items: 'item',
  monsters: 'monster',
  mercenaries: 'mercenary',
  titles: 'title',
  slots: 'slot',
  stats: 'stat',
  lists: 'list',
  indices: 'index'
};

/** `GAME_ITEMS` / `item_rows` → `Item`; `GAME_MALL_GOODS` → `MallGood`. */
export function bindingToTypeName(binding: string): string {
  // strip a leading UPPER_ (GAME_ / CFG_ / CONFIG_ ...) prefix group, then tokenize
  const body = binding.replace(/^[A-Z][A-Z0-9]+_/, '');
  const words = body
    .split(/[_\-\s]+/)
    .filter(word => word.length > 0)
    .map(word => word.toLowerCase());
  if (words.length === 0) {
    return 'ConfigRecord';
  }
  // singularize the last token only (the head noun)
  const last = words[words.length - 1];
  const singularHead = IRREGULAR_SINGULAR[last] ?? (/ies$/.test(last) ? last.slice(0, -3) + 'y' : /s$/.test(last) ? last.slice(0, -1) : last);
  words[words.length - 1] = singularHead;
  const title = words.map(word => word.charAt(0).toUpperCase() + word.slice(1)).join('');
  return IDENT.test(title) && /^[A-Z]/.test(title) ? title : 'ConfigRecord';
}

/** A leaf builtin/collection value → annotation text (no dict field names preserved). */
function leafAnnotation(src: string, start: number): string | null {
  const t = src.slice(start).trimStart();
  const first = t[0];
  if (first === undefined) {
    return null;
  }
  // string literal (single/double/triple, f-prefixed)
  const m = /^([rubfRUBF]{0,2})(['"])([\s\S]*?)\2/.exec(t);
  if (m) {
    return 'str';
  }
  if (/^(True|False)\b/.test(t)) {
    return 'bool';
  }
  if (/^None\b/.test(t)) {
    return 'None';
  }
  if (/^[+-]?\d/.test(t)) {
    const num = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(t);
    if (num) {
      return /[.eE]/.test(num[0]) ? 'float' : 'int';
    }
  }
  if (first === '[') {
    return 'list[Any]';
  }
  if (first === '(') {
    return 'tuple';
  }
  if (first === '{') {
    return 'dict[str, Any]';
  }
  const name = /^([A-Za-z_]\w*)/.exec(t);
  if (name) {
    const fn = name[1];
    if ((fn === 'str' || fn === 'int' || fn === 'float' || fn === 'bool' || fn === 'list' || fn === 'dict' || fn === 'tuple' || fn === 'set') && /[ \t]*\(/.test(t.slice(name[0].length))) {
      return fn;
    }
    if (/^[A-Z]/.test(fn)) {
      return fn;
    }
  }
  return 'Any';
}

/**
 * Parse `key: value` of one dict literal entry, preserving the key string and
 * deciding whether the value is a nested dict/list literal (to merge as records)
 * or a leaf (annotation). Operates on the masked source so strings/comments are
 * spaces; keys are extracted from the RAW source slice for their literal text.
 */
function parseDictEntry(
  raw: string,
  masked: string,
  keyStart: number,
  colon: number,
  valueStart: number,
  valueEnd: number
): { key: string | null; value: ParsedValue } {
  const rawKey = raw.slice(keyStart, colon).trim();
  let key: string | null = null;
  const sk = /^['"]([\s\S]*)['"]$/.exec(rawKey);
  if (sk) {
    key = sk[1];
  } else if (/^[A-Za-z_]\w*$/.test(rawKey)) {
    key = rawKey;
  }
  // inspect the raw value head for a brace/bracket literal (masked spaces don't hide the raw char)
  const rawValue = raw.slice(valueStart, valueEnd);
  const trimmed = rawValue.trimStart();
  const first = trimmed[0];
  if (first === '{') {
    const close = findMatching(raw, valueStart + (trimmed.length - trimmed.trimStart().length), '{', '}');
    return { key, value: { annotation: null, dictSpan: close >= 0 ? { open: valueStart + (rawValue.length - rawValue.trimStart().length), close } : null, listSpan: null } };
  }
  if (first === '[') {
    const close = findMatching(raw, valueStart + (rawValue.length - rawValue.trimStart().length), '[', ']');
    return { key, value: { annotation: null, dictSpan: null, listSpan: close >= 0 ? { open: valueStart + (rawValue.length - rawValue.trimStart().length), close } : null } };
  }
  return { key, value: { annotation: leafAnnotation(raw, valueStart), dictSpan: null, listSpan: null } };
}

/** Match a `{`/`[` opener to its closer (bracket-aware, no string awareness — masked strings are spaces). */
function findMatching(src: string, openAt: number, openCh: string, closeCh: string): number {
  let depth = 0;
  for (let i = openAt; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** Split the top-level entries of a dict literal `{...}` (on `,` at depth 0, inside the literal's own braces). */
interface DictEntrySpan {
  keyStart: number;
  colon: number;
  valueStart: number;
  valueEnd: number;
}

function splitDictEntries(masked: string, open: number, close: number): DictEntrySpan[] {
  const entries: DictEntrySpan[] = [];
  let depth = 0;
  let entryStart = open + 1;
  let colon = -1;
  for (let i = open + 1; i <= close; i += 1) {
    const ch = masked[i];
    if (ch === '{' || ch === '[' || ch === '(') {
      depth += 1;
    } else if (ch === '}' || ch === ']' || ch === ')') {
      if (ch === '}' && depth === 0) {
        // closing the current dict — finalize the tail entry
        entries.push({ keyStart: entryStart, colon, valueStart: colon >= 0 ? colon + 1 : entryStart, valueEnd: i });
        return entries;
      }
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      entries.push({ keyStart: entryStart, colon, valueStart: colon >= 0 ? colon + 1 : entryStart, valueEnd: i });
      entryStart = i + 1;
      colon = -1;
    } else if (ch === ':' && depth === 0 && colon < 0) {
      colon = i;
    }
  }
  return entries;
}

/** Walk a dict literal and merge `key → type` facts into `fields` (order-preserving, first-seen type wins on conflict). */
function recordFields(
  raw: string,
  masked: string,
  open: number,
  close: number,
  types: Map<string, string>
): void {
  for (const entry of splitDictEntries(masked, open, close)) {
    if (entry.colon < 0) {
      continue; // set-like entry (no colon): not a record field
    }
    const { key, value } = parseDictEntry(raw, masked, entry.keyStart, entry.colon, entry.valueStart, entry.valueEnd);
    if (key === null) {
      continue; // computed key: not a named field
    }
    if (value.annotation !== null) {
      if (!types.has(key)) {
        types.set(key, value.annotation);
      }
    } else if (value.dictSpan) {
      if (!types.has(key)) {
        types.set(key, 'dict[str, Any]');
      }
    } else if (value.listSpan) {
      if (!types.has(key)) {
        types.set(key, 'list[Any]');
      }
    }
  }
}

/** Whether a value span (from `valueStart..valueEnd`) is a dict literal, and where its braces are. */
function valueDictSpan(raw: string, valueStart: number, valueEnd: number): { open: number; close: number } | null {
  const slice = raw.slice(valueStart, valueEnd);
  const trimmed = slice.trimStart();
  if (trimmed[0] !== '{') {
    return null;
  }
  const open = valueStart + (slice.length - trimmed.length);
  const close = findMatching(raw, open, '{', '}');
  return close >= 0 && close <= valueEnd ? { open, close } : null;
}

// ---------------------------------------------------------------------------
// Main entry: collect TypedDicts from config-dir sources.
// ---------------------------------------------------------------------------

/**
 * Scan module-level dict/list literal bindings in config-directory files and
 * materialize a named TypedDict per record shape. Disabled when settings.enabled
 * is false (returns []); files must match configDirGlobs (same contract as
 * configDataMutation.collectConfigSchema).
 */
export function collectConfigTypedDicts(
  sources: readonly ConfigSourceInput[],
  settings: ConfigDataSettings
): ConfigTypedDict[] {
  if (!settings.enabled) {
    return [];
  }
  const out: ConfigTypedDict[] = [];
  for (const source of sources) {
    if (!matchesAnyGlob(settings.configDirGlobs, source.file)) {
      continue;
    }
    const raw = source.text;
    const masked = maskPythonNonCode(raw);
    const lines = raw.split(/\r?\n/);
    let lineOffset = 0;
    for (let line = 0; line < lines.length; line += 1) {
      const lineText = lines[line];
      if (lineText.trim() === '' || /^\s/.test(lineText)) {
        lineOffset += lineText.length + 1;
        continue;
      }
      const bind = /^([A-Za-z_]\w*)\s*(?::[^=#]+)?=\s*(?!=)/.exec(lineText.trim());
      if (!bind) {
        lineOffset += lineText.length + 1;
        continue;
      }
      const binding = bind[1];
      const eqInLine = lineText.indexOf('=');
      const rhsStartGlobal = lineOffset + eqInLine + 1;
      const rhs = raw.slice(rhsStartGlobal);
      // skip annotation whitespace already handled by the regex; find RHS head
      const rhsHead = rhs.trimStart();
      const headChar = rhsHead[0];
      if (headChar === '{') {
        const open = rhsStartGlobal + (rhs.length - rhsHead.length);
        const close = findMatching(raw, open, '{', '}');
        if (close < 0) {
          lineOffset += lineText.length + 1;
          continue;
        }
        const td = materializeDictLiteral(raw, masked, binding, source.file, line, open, close);
        if (td) {
          out.push(td);
        }
      } else if (headChar === '[') {
        const open = rhsStartGlobal + (rhs.length - rhsHead.length);
        const close = findMatching(raw, open, '[', ']');
        if (close < 0) {
          lineOffset += lineText.length + 1;
          continue;
        }
        const td = materializeListLiteral(raw, masked, binding, source.file, line, open, close);
        if (td) {
          out.push(td);
        }
      }
      lineOffset += lineText.length + 1;
    }
  }
  return out;
}

/** A `{...}` binding → scalar-table TypedDict or a `dict[K, X]` table with a record TypeDict. */
function materializeDictLiteral(
  raw: string,
  masked: string,
  binding: string,
  file: string,
  line: number,
  open: number,
  close: number
): ConfigTypedDict | null {
  const entries = splitDictEntries(masked, open, close);
  if (entries.length === 0) {
    return null;
  }
  // classify: all values are dict literals (id→record table) vs mixed/scalar
  let valueDictCount = 0;
  let hasColonValue = false;
  for (const entry of entries) {
    if (entry.colon < 0) {
      continue;
    }
    hasColonValue = true;
    if (valueDictSpan(raw, entry.valueStart, entry.valueEnd)) {
      valueDictCount += 1;
    }
  }
  if (!hasColonValue) {
    return null; // set literal, not a config table
  }
  // scalar table: every entry's value is NOT a dict → TypedDict of the dict's own keys
  if (valueDictCount === 0) {
    const fields = new Map<string, string>();
    recordFields(raw, masked, open, close, fields);
    if (fields.size === 0) {
      return null;
    }
    return {
      name: bindingToTypeName(binding),
      sourceVar: binding,
      file,
      line,
      kind: 'scalar',
      fields: [...fields].map(([name, type]) => ({ name, type }))
    };
  }
  // table: merge fields across the record dicts; build a record TypedDict
  const fields = new Map<string, string>();
  for (const entry of entries) {
    if (entry.colon < 0) {
      continue;
    }
    const span = valueDictSpan(raw, entry.valueStart, entry.valueEnd);
    if (!span) {
      continue;
    }
    recordFields(raw, masked, span.open, span.close, fields);
  }
  if (fields.size === 0) {
    return null;
  }
  return {
    name: bindingToTypeName(binding),
    sourceVar: binding,
    file,
    line,
    kind: 'table',
    fields: [...fields].map(([name, type]) => ({ name, type }))
  };
}

/** A `[...]` binding of dict literals → `list[X]` record list. */
function materializeListLiteral(
  raw: string,
  masked: string,
  binding: string,
  file: string,
  line: number,
  open: number,
  close: number
): ConfigTypedDict | null {
  // Walk the list literal once, capturing each element's dict span at top level.
  const elements: Array<{ open: number; close: number }> = [];
  let d = 0;
  let start = open + 1;
  for (let i = open + 1; i <= close; i += 1) {
    const ch = masked[i];
    if (ch === '[' || ch === '{' || ch === '(') {
      d += 1;
    } else if (ch === ']' || ch === '}' || ch === ')') {
      if (ch === ']' && d === 0) {
        break;
      }
      d -= 1;
    } else if (ch === ',' && d === 0) {
      // element spans [start, i)
      const slice = raw.slice(start, i);
      const trimmed = slice.trimStart();
      if (trimmed[0] === '{') {
        const elemOpen = start + (slice.length - trimmed.length);
        const elemClose = findMatching(raw, elemOpen, '{', '}');
        if (elemClose >= 0 && elemClose <= i) {
          elements.push({ open: elemOpen, close: elemClose });
        }
      }
      start = i + 1;
    }
  }
  // trailing element (last before close)
  {
    const slice = raw.slice(start, close);
    const trimmed = slice.trimStart();
    if (trimmed[0] === '{') {
      const elemOpen = start + (slice.length - trimmed.length);
      const elemClose = findMatching(raw, elemOpen, '{', '}');
      if (elemClose >= 0 && elemClose <= close) {
        elements.push({ open: elemOpen, close: elemClose });
      }
    }
  }
  if (elements.length === 0) {
    return null;
  }
  const fields = new Map<string, string>();
  for (const elem of elements) {
    recordFields(raw, masked, elem.open, elem.close, fields);
  }
  if (fields.size === 0) {
    return null;
  }
  return {
    name: bindingToTypeName(binding),
    sourceVar: binding,
    file,
    line,
    kind: 'record-list',
    fields: [...fields].map(([name, type]) => ({ name, type }))
  };
}

/** Minimal glob match (same semantics family as configDataMutation.anyGlobMatch; `**` recursive). */
function matchesAnyGlob(globs: readonly string[], file: string): boolean {
  const normalized = file.replace(/\\/g, '/');
  for (const glob of globs) {
    const g = glob.replace(/\\/g, '/');
    const re = new RegExp(
      '^' +
        g
          .split('/')
          .map(seg => (seg === '**' ? '(?:[^/]+(?:/[^/]+)*)?' : seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')))
          .join('/') +
        '$'
    );
    if (re.test(normalized)) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Render: TypedDict declarations -> .pyi text.
// ---------------------------------------------------------------------------

/** Render the collected TypedDicts (and their table bindings) into one .pyi text. */
export function renderConfigTypedDictPyi(typedDicts: readonly ConfigTypedDict[]): string {
  const header = ['# Generated by kode from config dict literals. Do not edit.'];
  const body: string[] = [];
  const emitted = new Map<string, ConfigTypedDict>();
  for (const td of typedDicts) {
    if (emitted.has(td.name)) {
      continue; // same-name records (e.g. two tables singularizing alike): first wins
    }
    emitted.set(td.name, td);
    body.push(`class ${td.name}(TypedDict):`);
    for (const field of td.fields) {
      body.push(`    ${field.name}: ${field.type}`);
    }
    body.push('');
    // table/list binding: emit a module-level alias so consumers resolve
    if (td.kind === 'table') {
      body.push(`${td.sourceVar}: dict[int, ${td.name}]`);
    } else if (td.kind === 'record-list') {
      body.push(`${td.sourceVar}: list[${td.name}]`);
    }
    body.push('');
  }
  const imports = ['from typing import TypedDict'];
  return [...header, '', ...imports, '', body.join('\n').trimEnd() + '\n'].join('\n');
}
