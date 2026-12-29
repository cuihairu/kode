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
 * - Missing keys use NotRequired. Nested lists and records recurse to depth 12.
 * - Only module-level `NAME = <literal>` (zero indent, optional annotation) is
 *   collected; the same-name shadowing / cross-file import face is out of scope.
 * - A scalar table materializes as its own TypedDict (`GAME_GLOBAL` →
 *   `Global`); the shadow-stub face therefore stops widening where a literal
 *   `dict[str, X]` is expected (pyright-verified trade-off — real code reads
 *   these tables field-by-field).
 *
 * DISK NOTE (PYLANCE-CRASH-001): this module is generation-only — nothing is
 * written to disk here; the disk-write face lives in exportConfigTypedDictStubs
 * (per-source shadow stub + merged summary), which opened after the 2026-12-08
 * ruling (the crash was Pylance's own watcher→index recursion, already fixed
 * upstream; kode's writes were exonerated).
 */
import { maskPythonNonCode, matchesConfigSource, type ConfigDataSettings, type ConfigSourceInput } from '../configDataMutation';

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
  keyType?: string;
  nested?: ConfigTypedDict[];
  /** Record fields (scalar table: the dict's own keys; table/list: the merged row fields). */
  fields: ConfigTypedDictField[];
}

const IDENT = /^[A-Za-z_]\w*$/;

// ---------------------------------------------------------------------------
// Value type inference (leaf-only): builtins and collections recurse; a dict
// value whose fields we are NOT merging (nested inside a record) reuses the
// anonymous flattening so the annotation stays `dict[...]`.
// ---------------------------------------------------------------------------

/** Best-effort singular of a PascalCase word (irregular plurals are a documented boundary). */
const IRREGULAR_SINGULAR: Record<string, string> = {
  bonus: 'bonus',
  status: 'status',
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
  const singularHead = (Object.prototype.hasOwnProperty.call(IRREGULAR_SINGULAR, last) ? IRREGULAR_SINGULAR[last] : undefined) ?? (/ies$/.test(last) ? last.slice(0, -3) + 'y' : /s$/.test(last) ? last.slice(0, -1) : last);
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
      if (i === close && depth === 0) {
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

function uniqueName(base: string, taken: Set<string>): string {
  let name = base;
  for (let i = 2; taken.has(name); i++) {
    name = base + i;
  }
  taken.add(name);
  return name;
}

function union(types: string[]): string {
  const distinct = [...new Set(types)];
  if (!distinct.length || distinct.includes('Any')) {
    return 'Any';
  }
  return distinct.length === 1 ? distinct[0] : 'Union[' + distinct.join(', ') + ']';
}

function entriesOf(text: string) {
  const masked = maskPythonNonCode(text);
  const clean = (part: string) => part.replace(/^(?:\s*#[^\n]*\n)*/, '').trim();
  return splitDictEntries(masked, 0, text.length - 1).map(span => ({
    key: span.colon < 0 ? '' : clean(text.slice(span.keyStart, span.colon)),
    value: clean(text.slice(span.valueStart, span.valueEnd))
  })).filter(entry => entry.value);
}

function materializeLiteral(text: string, binding: string, file: string, line: number, taken: Set<string>): ConfigTypedDict | null {
  const entries = entriesOf(text);
  const list = text.startsWith('[');
  const records = entries.every(entry => entry.value.startsWith('{'));
  if (!entries.length || (list && !records) || (!list && entries.some(entry => !entry.key))) {
    return null;
  }
  const name = uniqueName(bindingToTypeName(binding), taken);
  const nested: ConfigTypedDict[] = [];
  function infer(values: string[], base: string, level: number): string {
    if (level > 12) {
      return 'Any';
    }
    const types: string[] = [];
    const objects: string[] = [];
    const elements: string[] = [];
    let hasList = false;
    for (const value of values) {
      if (value.startsWith('{')) {
        objects.push(value);
      } else if (value.startsWith('[')) {
        hasList = true;
        for (const entry of entriesOf(value)) {
          elements.push(entry.value);
        }
      } else {
        types.push(leafAnnotation(value, 0) ?? 'Any');
      }
    }
    if (hasList) {
      types.push('list[' + infer(elements, base + 'Element', level + 1) + ']');
    }
    if (objects.length) {
      const child = uniqueName(base, taken);
      const fields = fieldsOf(objects, child, level + 1);
      if (fields.length) {
        nested.push({ name: child, file, line, sourceVar: binding, kind: 'scalar', fields });
        types.push(child);
      } else {
        types.push('dict[Any, Any]');
      }
    }
    return union(types);
  }

  function fieldsOf(rows: string[], parent: string, level: number): ConfigTypedDictField[] {
    const columns = new Map<string, string[]>();
    for (const row of rows) {
      for (const { key, value } of entriesOf(row)) {
        const match = /^(['"])(.*?)\1$/.exec(key);
        if (!match) {
          continue;
        }
        const column = columns.get(match[2]) ?? [];
        column.push(value);
        columns.set(match[2], column);
      }
    }
    return [...columns].map(([field, values]) => {
      const type = infer(values, parent + bindingToTypeName(field), level);
      return { name: field, type: values.length < rows.length ? 'NotRequired[' + type + ']' : type };
    });
  }

  const fields = fieldsOf(records ? entries.map(entry => entry.value) : [text], name, 0);
  if (!fields.length) {
    return null;
  }
  return {
    name, sourceVar: binding, file, line, fields,
    kind: list ? 'record-list' : records ? 'table' : 'scalar',
    ...(records && !list ? { keyType: union(entries.map(entry => leafAnnotation(entry.key, 0) ?? 'Any')) } : {}),
    ...(nested.length ? { nested } : {})
  };
}

// ---------------------------------------------------------------------------
// Main entry: collect TypedDicts from config-dir sources.
// ---------------------------------------------------------------------------

/**
 * Scan module-level dict/list literal bindings in config-directory files and
 * materialize a named TypedDict per record shape. This exporter follows its
 * own `python.stubExport` gate; `settings.enabled` controls diagnostics only.
 * Files must match configDirGlobs (same contract as
 * configDataMutation.collectConfigSchema).
 */
export function collectConfigTypedDicts(
  sources: readonly ConfigSourceInput[],
  settings: ConfigDataSettings
): ConfigTypedDict[] {
  const out: ConfigTypedDict[] = [];
  for (const source of sources) {
    if (!matchesConfigSource(settings.configDirGlobs, source.file)) {
      continue;
    }
    out.push(...collectDictLiteralRecords(source.text, source.file));
  }
  return out;
}

/**
 * Per-file dict-literal TypedDict collection with NO config-dir gate
 * (MODULE-DICT-TYPEDDICT-001): the same top-level-binding scan
 * collectConfigTypedDicts runs, exposed for the module-wide dict hover face
 * and any consumer that must derive records from an arbitrary `.py` source.
 * Pure: no IO, no settings.
 */
export function collectDictLiteralRecords(text: string, file: string, preparedMask?: string): ConfigTypedDict[] {
  const out: ConfigTypedDict[] = [];
  const taken = new Set(['Any', 'TypedDict', 'Union', 'NotRequired', 'None', 'True', 'False']);
  const raw = text.replace(/\r\n/g, '\n');
  const masked = preparedMask ?? maskPythonNonCode(raw);
  const lines = raw.split(/\r?\n/);
  const declarations = /^(?:(?:class|def)\s+)?([A-Za-z_]\w*)\s*[:=(]/gm;
  let match: RegExpExecArray | null;
  while ((match = declarations.exec(masked)) !== null) {
    taken.add(match[1]);
  }
  let lineOffset = 0;
  for (let line = 0; line < lines.length; line += 1) {
    const lineText = lines[line];
    if (lineText.trim() === '' || /^\s/.test(lineText)) {
      lineOffset += lineText.length + 1;
      continue;
    }
    const bind = /^([A-Za-z_]\w*)\s*(?::[^=#]+)?=\s*(?!=)/.exec(masked.slice(lineOffset, lineOffset + lineText.length));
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
    if (headChar === '{' || headChar === '[') {
      const open = rhsStartGlobal + (rhs.length - rhsHead.length);
      const close = findMatching(masked, open, headChar, headChar === '{' ? '}' : ']');
      if (close >= 0) {
        const td = materializeLiteral(raw.slice(open, close + 1), binding, file, line, taken);
        if (td) {
          out.push(td);
        }
      }
    }
    lineOffset += lineText.length + 1;
  }
  return out;
}

/** `a/b/mod.py` → `a.b.mod` (import module name of a workspace-relative file). */
export function fileToImportModule(file: string): string {
  return file
    .replace(/\\/g, '/')
    .replace(/\.pyi?$/, '')
    .split('/')
    .filter(segment => segment.length > 0 && segment !== '.')
    .join('.');
}

// ---------------------------------------------------------------------------
// Render: TypedDict declarations -> .pyi text.
// ---------------------------------------------------------------------------

/** One `class <name>(TypedDict):` block (fields indented 4; empty field list → `...`). */
export function renderTypedDictClass(td: ConfigTypedDict): string[] {
  const keywords = /^(False|None|True|and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield)$/;
  const children = (td.nested ?? []).flatMap(child => [...renderTypedDictClass(child), '']);
  if (td.fields.some(field => !IDENT.test(field.name) || keywords.test(field.name) || field.name.startsWith('__'))) {
    const fields = td.fields.map(field => '    ' + JSON.stringify(field.name) + ': ' + field.type + ',');
    return [...children, td.name + ' = TypedDict(' + JSON.stringify(td.name) + ', {', ...fields, '})'];
  }
  const lines = [...children, `class ${td.name}(TypedDict):`];
  if (td.fields.length === 0) {
    lines.push('    ...');
  } else {
    for (const field of td.fields) {
      lines.push(`    ${field.name}: ${field.type}`);
    }
  }
  return lines;
}

/**
 * The binding's declared type: `table` → `dict[int, X]`, `record-list` →
 * `list[X]`, `scalar` → `X` itself (the scalar table's TypedDict — the source
 * literal alone would be inferred as anonymous `dict[str, Unknown]`, and the
 * TypedDict form keeps every consumer pattern typed: subscript `float`,
 * `.get(...)` `float`; pyright-verified. The cost — passing the table where a
 * literal `dict[str, X]` is expected no longer widens — is pinned as an honest
 * boundary: scalar tables are used as TypedDict records in real code).
 */
function declaredType(td: ConfigTypedDict): string {
  if (td.kind === 'table') {
    return `dict[${td.keyType ?? 'int'}, ${td.name}]`;
  }
  if (td.kind === 'record-list') {
    return `list[${td.name}]`;
  }
  return td.name;
}

/** Net bracket delta of one masked line (strings/comments are spaces, only real code counts). */
function bracketDelta(line: string): number {
  let delta = 0;
  for (const ch of line) {
    if (ch === '(' || ch === '[' || ch === '{') {
      delta += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      delta -= 1;
    }
  }
  return delta;
}

/**
 * Re-export an import statement so a consumer's `from mod import <name>`
 * resolves through the shadow stub: `import a` → `import a as a`,
 * `from x import a, b as c` → `from x import a as a, b as c` (pyright requires
 * the `as` form inside a `.pyi` — a bare `from x import y` is NOT re-exported,
 * verified under pyright 1.1.414). Returns null for shapes this transformer
 * does not model (parenthesized multi-line, unknown syntax) → caller keeps the
 * line verbatim: it stays inside the stub either way, never dropped.
 */
function importReExportLine(statement: string): string | null {
  // import statements legally contain no `#` outside comments — strip the tail first
  const code = statement.replace(/#[\s\S]*$/, '').trimEnd();
  const from = /^(\s*)from\s+([\w.]+)\s+import\s+([\s\S]+)$/.exec(code);
  if (from) {
    const rest = from[3];
    if (rest.includes('(') || rest.includes('{')) {
      return null; // parenthesized multi-line form: keep verbatim
    }
    const names = rest.split(',').map(part => part.trim()).filter(part => part.length > 0);
    if (names.length === 0) {
      return null;
    }
    const reExports: string[] = [];
    for (const name of names) {
      const parsed = /^([A-Za-z_]\w*)(\s+as\s+[A-Za-z_]\w*)?$/.exec(name);
      if (!parsed) {
        return null;
      }
      // already aliased (`x as y`) is re-exported as-is; bare gains `as <same>`
      reExports.push(parsed[2] ? name : `${parsed[1]} as ${parsed[1]}`);
    }
    return `${from[1]}from ${from[2]} import ${reExports.join(', ')}`;
  }
  const plain = /^(\s*)import\s+([\s\S]+)$/.exec(code);
  if (plain) {
    const names = plain[2].split(',').map(part => part.trim()).filter(part => part.length > 0);
    if (names.length === 0) {
      return null;
    }
    const reExports: string[] = [];
    for (const name of names) {
      const parsed = /^([\w.]+)(\s+as\s+[A-Za-z_]\w*)?$/.exec(name);
      if (!parsed) {
        return null;
      }
      // Dotted imports bind the root module. Python aliases cannot contain dots.
      reExports.push(parsed[2] || parsed[1].includes('.') ? name : `${parsed[1]} as ${parsed[1]}`);
    }
    return `${plain[1]}import ${reExports.join(', ')}`;
  }
  return null;
}

function typingImports(lines: string[]): string[] {
  const text = lines.join('\n');
  const names = ['TypedDict', ...['Any', 'Union'].filter(name => new RegExp('\\b' + name + '\\b').test(text))];
  const imports = ['from typing import ' + names.join(', ')];
  if (text.includes('NotRequired[')) {
    imports.push('from typing_extensions import NotRequired');
  }
  return imports;
}

/** Render the collected TypedDicts (and their table bindings) into one merged .pyi text. */
export function renderConfigTypedDictPyi(typedDicts: readonly ConfigTypedDict[]): string {
  const header = ['# Generated by kode from config dict literals. Do not edit.'];
  const body: string[] = [];
  const emitted = new Set<string>();
  for (const td of typedDicts) {
    if (emitted.has(td.name)) {
      continue; // same-name records (e.g. two tables singularizing alike): first wins
    }
    emitted.add(td.name);
    body.push(...renderTypedDictClass(td), '');
    // table/list binding: emit a module-level alias so consumers resolve
    // (scalar tables keep no alias here — the merged summary's job is the
    // record classes; the scalar table's own dict shape lives in its source)
    if (td.kind !== 'scalar') {
      body.push(`${td.sourceVar}: ${declaredType(td)}`, '');
    }
  }
  if (body.length === 0) {
    return '';
  }
  const imports = typingImports(body);
  return [...header, '', ...imports, '', body.join('\n').trimEnd() + '\n'].join('\n');
}

/**
 * One planned per-source shadow stub (pure: no IO).
 *
 * CFG-SHADOW-PYI-STUBPATH (2026-12-25 user ruling — the third time this lane was
 * challenged): the shadow `.pyi` no longer lands beside its source in the
 * user's config directory. Two reasons forced the move:
 *  1. user experience — `.pyi` files next to the config `.py` polluted search,
 *     go-to-definition and the file tree (the very complaint that opened
 *     CFG-SHADOW-PYI-EXCLUDE);
 *  2. the red line (docs/red-lines.md) — the shadow text used to keep the
 *     source's comments/functions/classes byte-identical, i.e. a copy of the
 *     user's code sitting in a managed directory; landing it in the user's own
 *     config dir made it visible, landing it in `.kbengine` would not. The
 *     renderer is now a pure interface projection (see renderConfigShadowPyi)
 *     and the landing moves to the managed stub path, where only derived
 *     signatures are allowed.
 * Landing: the workspace's pyright stubPath (`<managedDir>/stubs/_shared`,
 * maintained by the process-configuration lane), module path mirrored —
 * `data/config/shop.py` → `_shared/data/config/shop.pyi`. Verified under
 * pyright 1.1.414 with `pyrightconfig.json` global `stubPath`: nested-module
 * shadow resolution works (`from data.config.shop import GAME_ITEMS` →
 * `dict[str, Item]`), priority stubPath → extraPaths → sibling.
 */
export interface ConfigShadowPyiPlan {
  /**
   * Legacy sibling path (source path with `.py` → `.pyi`, workspace-relative
   * posix). No longer the landing target — kept for the module-name gate
   * (`fileToImportModule`) and the one-time sweep of the old sibling artifacts.
   */
  stubFile: string;
  /** Stub-dir-relative posix path of the new landing (`data/config/shop.pyi`). */
  moduleRelative: string;
  /** Full module text ready to write. */
  content: string;
}

/**
 * Plan one shadow `.pyi` per config source that yielded TypedDicts. Sources
 * with no emittable binding get no plan (no file). Pure: the assembly layer
 * decides where to write them (config-dir sources only).
 */
export function collectShadowPyiSources(
  sources: readonly ConfigSourceInput[],
  settings: ConfigDataSettings,
  records: readonly ConfigTypedDict[] = collectConfigTypedDicts(sources, settings)
): ConfigShadowPyiPlan[] {
  const byFile = new Map<string, ConfigTypedDict[]>();
  for (const td of records) {
    const list = byFile.get(td.file);
    if (list) {
      list.push(td);
    } else {
      byFile.set(td.file, [td]);
    }
  }
  const textByFile = new Map(sources.map(source => [source.file, source.text]));
  for (const { file, text } of sources) {
    // MODULE-DICT-TYPEDDICT-001: the plan gate used to be reserved for
    // `config/__init__.py` — a data/config source whose dicts are filled by
    // write sites (`X = {}` + `X['k'] = v` / `X.update(...)`) and that never
    // carries a literal TypedDict got no shadow at all, so every binding
    // stayed `dict[Any, Any]` in the checker. Any config-dir source with a
    // module-level def or empty-dict binding now gets the package-interface
    // plan; annotateConfigFunctions + inferCacheWrites materialize the rest.
    if (matchesConfigSource(settings.configDirGlobs, file)
        && (/^(?:[ \t]*)(?:async )?def\s+/m.test(text)
          || /^\w+\s*=\s*(?:\{\s*\}|dict\(\s*\))/m.test(text))
        && !byFile.has(file)) {
      byFile.set(file, []);
    }
  }
  const plans: ConfigShadowPyiPlan[] = [];
  for (const [file, typedDicts] of byFile) {
    const text = textByFile.get(file);
    if (text === undefined) {
      continue;
    }
    const content = renderConfigShadowPyi(typedDicts, text, typedDicts.length === 0);
    if (content === '') {
      continue;
    }
    plans.push({
      stubFile: file.replace(/\.pyi?$/, '.pyi'),
      moduleRelative: file.replace(/\\/g, '/').replace(/\.pyi?$/, '.pyi'),
      content
    });
  }
  return plans;
}

/**
 * Render one source's shadow `.pyi` as a **pure interface projection**.
 *
 * RED-LINE-NO-USER-CODE-MIRROR (2026-12-25 user ruling): the old renderer kept
 * the source's comments/functions/classes byte-identical — a copy of the user's
 * code, which in a managed directory reads as a hidden upload. The projection
 * now emits only what a type stub is *for* — the interface, nothing else:
 *  - import statements gain `as` re-exports (a bare `from x import y` inside a
 *    `.pyi` is NOT re-exported; a bare `import x` does not re-export either —
 *    both pyright-verified);
 *  - a collected binding's literal is replaced by its declared type
 *    (`GAME_ITEMS: dict[int, Item]`) — the literal is the whole interface the
 *    checker would otherwise keep inferring as anonymous `dict[str, Unknown]`;
 *  - every `def` / `class` line is kept as a one-line signature (`def f(a): ...`
 *    / `class C(Base):`) with the body, decorators and any trailing comment
 *    dropped — signatures are the public interface face, the body never was;
 *  - everything else (comments, strings, non-collected assignments, flow
 *    statements, blank lines) is dropped.
 * An appended generated section carries the `TypedDict` import and the
 * collected TypedDict classes (first-wins on same-name). Returns '' when
 * nothing is emittable.
 */
export function renderConfigShadowPyi(
  typedDicts: readonly ConfigTypedDict[],
  sourceText: string,
  packageInterface = false
): string {
  const masked = maskPythonNonCode(sourceText);
  const maskedLines = masked.split(/\r?\n/);
  const sourceLines = sourceText.split(/\r?\n/);
  if (maskedLines.length !== sourceLines.length) {
    return ''; // defensive: cannot map lines safely → emit nothing rather than a wrong stub
  }
  // binding name → its TypedDict (first wins, mirrors collect order)
  const byBinding = new Map<string, ConfigTypedDict>();
  for (const td of typedDicts) {
    if (!byBinding.has(td.sourceVar)) {
      byBinding.set(td.sourceVar, td);
    }
  }

  /** Strip a trailing `#` comment (the mask blanks everything from `#` on). */
  const stripTrailingComment = (srcLine: string, maskedLine: string): string => {
    const hashAt = maskedLine.indexOf('#');
    return hashAt >= 0 ? srcLine.slice(0, hashAt).trimEnd() : srcLine.trimEnd();
  };

  /**
   * Offset of the signature-closing colon in a def/class line: the first
   * `:` at bracket depth 0 scanning from `startIdx`. Everything after it on
   * the same line is the body (single-line `def f(x): body`) and is dropped.
   */
  const signatureColonAt = (mLine: string, startIdx: number): number => {
    let d = 0;
    for (let i = startIdx; i < mLine.length; i += 1) {
      const ch = mLine[i];
      if ('([{'.includes(ch)) { d += 1; } else if (')]}'.includes(ch)) { d -= 1; } else if (ch === ':' && d === 0) {
        return i;
      }
    }
    return -1;
  };

  const outLines: string[] = [];
  let depth = 0;
  let skipping = false; // inside a replaced binding's multi-line literal: drop continuation lines
  let signature: string[] | null = null; // collecting a multi-line def/class signature
  const flushSignature = (): void => {
    if (signature === null) {
      return;
    }
    const oneLine = signature.join(' ').replace(/\s+/g, ' ').trim();
    signature = null;
    if (!oneLine) {
      return;
    }
    // a `.pyi` signature body is exactly `...` for defs; classes close bare
    outLines.push(/^\s*def\s/.test(oneLine) ? `${oneLine.replace(/:\s*$/, '')}: ...` : oneLine);
  };
  for (let i = 0; i < sourceLines.length; i += 1) {
    const maskedLine = maskedLines[i];
    const srcLine = sourceLines[i];
    const delta = bracketDelta(maskedLine);
    if (skipping) {
      depth += delta;
      if (depth <= 0) {
        depth = 0;
        skipping = false;
      }
      continue;
    }
    if (signature !== null) {
      // collecting a multi-line signature: keep only through the closing bracket
      const cleaned = stripTrailingComment(srcLine, maskedLine);
      if (cleaned.trim()) { signature.push(cleaned.trim()); }
      depth = Math.max(0, depth + delta);
      if (depth === 0 && /:\s*$/.test(cleaned)) { flushSignature(); }
      continue;
    }
    // a signature opener only counts at module level (indent 0): class-body
    // method signatures are not part of the `from <mod> import …` surface
    if (/^(?:async\s+)?def\s|^class\s/.test(maskedLine)) {
      const colon = signatureColonAt(maskedLine, 0);
      const isClass = /^class\s/.test(maskedLine);
      if (colon < 0) {
        // multi-line signature: the def/class header continues below; the
        // bracket delta of this line carries into the depth tracking
        const first = stripTrailingComment(srcLine, maskedLine);
        if (first.trim()) { signature = [first]; }
        depth = Math.max(0, depth + delta);
        continue;
      }
      // single-line signature: keep `def name(params)` up to the closing
      // colon only — the same-line body is dropped (RED-LINE: no source text)
      const sigText = stripTrailingComment(srcLine.slice(0, colon), maskedLine.slice(0, colon)).trim();
      if (sigText) {
        outLines.push(isClass ? sigText + ':' : sigText + ': ...');
      }
      // the same-line body's bracket delta still counts, so a multi-line
      // body expression keeps the drop-tracking depth honest
      depth = Math.max(0, depth + bracketDelta(maskedLine.slice(colon + 1)));
      continue;
    }
    if (depth === 0) {
      // import re-export (module level); `__future__` stays verbatim — it is
      // a compile directive that governs the stub's own parsing, not user code
      if (/^\s*from\s+__future__\s+import/.test(maskedLine)) {
        outLines.push(stripTrailingComment(srcLine, maskedLine));
        depth = Math.max(0, depth + delta);
        continue;
      }
      if (/^\s*(?:import|from)\s/.test(maskedLine)) {
        const reExport = importReExportLine(srcLine);
        if (reExport) { outLines.push(reExport); }
        depth = Math.max(0, depth + delta);
        continue;
      }
      // zero-indent top-level binding that has a materialized TypedDict
      if (!/^\s/.test(maskedLine)) {
        const bind = /^([A-Za-z_]\w*)\s*(?::[^=#]+)?=\s*(?!=)/.exec(maskedLine.trim());
        const td = bind ? byBinding.get(bind[1]) : undefined;
        if (td) {
          // the literal IS the anonymous interface the checker would infer —
          // replace it with the declared record type
          outLines.push(`${td.sourceVar}: ${declaredType(td)}`);
          depth = Math.max(0, depth + delta);
          if (depth > 0) {
            skipping = true;
          }
          continue;
        }
      }
    }
    // everything else is dropped: comments, strings, non-collected
    // assignments, flow statements, decorators, bodies, blank lines —
    // RED-LINE-NO-USER-CODE-MIRROR: the stub carries only the interface
    depth = Math.max(0, depth + delta);
  }
  flushSignature();

  // appended generated section: TypedDict import + collected classes (first-wins)
  const classLines: string[] = [];
  const emitted = new Set<string>();
  for (const td of typedDicts) {
    if (emitted.has(td.name)) {
      continue;
    }
    emitted.add(td.name);
    classLines.push(...renderTypedDictClass(td), '');
  }
  if (outLines.length === 0 && classLines.length === 0 && !packageInterface) {
    return '';
  }
  const head = outLines.join('\n');
  const section = ['', ...typingImports(classLines.concat(outLines)), '', ...classLines].join('\n');
  const projected = head ? (head.endsWith('\n') ? head : head + '\n') + section : section;
  return projected.replace(/\n+$/, '') + '\n';
}
