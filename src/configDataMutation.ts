/**
 * KODE-CFG-016: strongly typed stubs for Excel config classes and unexpected-write detection (pure logic layer).
 *
 * The game industry commonly generates Python config from Excel (dict tables / *Config classes); this data
 * may only be modified through the hot-reload interfaces; "casually editing config" in business code is a hidden source of production incidents.
 * This module exposes two pure-function surfaces (no vscode import; all source text is injected):
 *
 * 1) computeConfigDataMutationFindings -- unexpected-write detection: enumerate every write site of a config-bound
 *    name (attribute `x.f=v` / subscript `x[k]=v` / `del` / augmented assignment `x+=v` / mutator methods
 *    append/pop/update/clear/sort/... ); a write site outside "hot-reload interfaces (reload* /
 *    hotUpdate*) union the mutationExclude allowlist" → finding
 *    `kbengine.configDataMutation`. Detection is config-driven, not heuristic: module-level bindings inside the
 *    config directories (configDirGlobs) plus config classes matching configClassPatterns;
 *    consumers are matched by from-import name binding (the same name across modules may cross-talk; an honest boundary).
 * 2) collectConfigSchema -- strongly typed stub direct read: the literal schema of a config binding/class
 *    (key→value types already determined) is read out directly as type text for hover/completion enrichment, not inference.
 *
 * Honest boundaries (documented):
 * - Line-level scan: write statements spanning lines (`ITEMS[\n1]=2`) are not recognized (MVP);
 * - Consumers match by name only, no module path resolution (config names are usually globally unique);
 * - Bare-name shadowing: after a consumer file rebinds `ITEMS = {}` at module level, later write sites of that name
 *   in that file count as new local bindings and are no longer reported (shadowing semantics).
 */

/** Mutator method set (common list/dict/set mutators; prefer over-reporting and let mutationExclude resolve it) */
const MUTATOR_METHODS = new Set([
  'append', 'extend', 'insert', 'pop', 'remove', 'clear', 'sort', 'reverse',
  'update', 'setdefault', 'popitem', 'discard', 'add'
]);

export const CONFIG_DATA_MUTATION_CODE = 'kbengine.configDataMutation';
export const CONFIG_DATA_SETTINGS_DEFAULT = {
  enabled: true,
  configDirGlobs: ['scripts/config/**', 'scripts/data/config/**', 'scripts/data/**'],
  configClassPatterns: ['*Config', '*Data'],
  reloadFunctionPatterns: ['reload*', 'hotUpdate*'],
  mutationExclude: [] as string[]
};

export interface ConfigDataSettings {
  enabled: boolean;
  configDirGlobs: string[];
  configClassPatterns: string[];
  reloadFunctionPatterns: string[];
  mutationExclude: string[];
}

export interface ConfigSourceInput {
  /** Workspace-relative posix path (same convention as configDirGlobs/mutationExclude) */
  file: string;
  text: string;
}

export interface ConfigDataFinding {
  code: string;
  severity: 'Warning';
  file: string;
  /** zero-based line */
  line: number;
  /** zero-based column (first character of the write site base name) */
  character: number;
  /** config name of the write site base */
  baseName: string;
  form: 'attribute' | 'subscript' | 'delete' | 'augmented' | 'mutator';
  /** Bilingual (Chinese/English) message + remediation hint */
  message: string;
}

export interface ConfigSchemaEntry {
  name: string;
  kind: 'class' | 'binding';
  /** Type text: binding = literal type read directly; class = `field: type` joined by commas */
  typeText: string;
  file: string;
  /** zero-based line (definition site) */
  line: number;
}

// ---------------------------------------------------------------------------
// masking: comment and string content become spaces (line breaks and line width kept); write-site scanning runs on top of the mask,
// so `ITEMS[1]=2` shapes inside strings/comments no longer misreport.
// ---------------------------------------------------------------------------

/** Replaces comment tails and string literals (including triple-quoted and f-prefixed ones) wholesale with spaces, preserving line breaks */
export function maskPythonNonCode(source: string): string {
  const out = source.split('');
  let i = 0;
  const n = source.length;
  const blank = (idx: number) => {
    if (out[idx] !== '\n' && out[idx] !== '\r') {
      out[idx] = ' ';
    }
  };
  while (i < n) {
    const ch = source[i];
    if (ch === '#') {
      while (i < n && source[i] !== '\n') {
        blank(i);
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      // triple-quote detection
      const triple = source.slice(i, i + 3) === ch.repeat(3);
      const quoteLen = triple ? 3 : 1;
      const closer = ch.repeat(quoteLen);
      for (let k = 0; k < quoteLen; k += 1) {
        blank(i + k);
      }
      i += quoteLen;
      while (i < n) {
        if (source[i] === '\\') {
          blank(i);
          if (i + 1 < n) {
            blank(i + 1);
          }
          i += 2;
          continue;
        }
        if (source.slice(i, i + quoteLen) === closer) {
          for (let k = 0; k < quoteLen; k += 1) {
            blank(i + k);
          }
          i += quoteLen;
          break;
        }
        blank(i);
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return out.join('');
}

// ---------------------------------------------------------------------------
// minimal glob (supports **, *, ?; posix relative path convention)
// ---------------------------------------------------------------------------

function globToRegExp(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        // `**` spans segments; `**/` allows zero segments
        if (pattern[i + 2] === '/') {
          re += '(?:[^/]+/)*';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

function anyGlobMatch(globs: readonly string[], value: string): boolean {
  return globs.some(g => globToRegExp(g).test(value));
}

/** The bundled scripts layout can sit under a project or assets folder.
 * Explicit custom globs remain relative to the workspace. */
export function matchesConfigSource(globs: readonly string[], file: string): boolean {
  const normalized = file.replace(/\\/g, '/');
  const defaults = CONFIG_DATA_SETTINGS_DEFAULT.configDirGlobs;
  const bundled = globs.length === defaults.length && globs.every((g, i) => g === defaults[i]);
  if (bundled && normalized.startsWith('data/config/')) { return true; }
  return globs.some(glob => globToRegExp((bundled ? '**/' : '') + glob.replace(/\\/g, '/')).test(normalized));
}

/** fnmatch semantics (pattern matches the name; `*` may span any characters within a segment) */
export function nameMatchesPattern(name: string, patterns: readonly string[]): boolean {
  return patterns.some(p => globToRegExp(p).test(name));
}

// ---------------------------------------------------------------------------
// 1) unexpected-write detection
// ---------------------------------------------------------------------------

interface FileConfigNames {
  /** Config binding/class names defined in this file (config directory files) */
  defined: Set<string>;
  /** Config names from-imported into this file → alias set */
  imports: Array<{ origin: string; alias: string }>;
  /** Definition statement lines inside config files (definitions themselves are not reported): name → line set */
  definitionLines: Map<string, Set<number>>;
}

function indentWidth(line: string): number {
  let w = 0;
  for (const ch of line) {
    if (ch === ' ') {
      w += 1;
    } else if (ch === '\t') {
      w = (Math.floor(w / 8) + 1) * 8;
    } else {
      break;
    }
  }
  return w;
}

/** Collects the config-name surface of one file: definitions (config directory files) + from-import aliases */
function collectFileConfigNames(
  maskedLines: readonly string[],
  isConfigFile: boolean,
  classPatterns: readonly string[]
): FileConfigNames {
  const defined = new Set<string>();
  const imports: FileConfigNames['imports'] = [];
  const definitionLines = new Map<string, Set<number>>();
  const addDefinition = (name: string, lineNo: number) => {
    defined.add(name);
    let set = definitionLines.get(name);
    if (!set) {
      set = new Set();
      definitionLines.set(name, set);
    }
    set.add(lineNo);
  };
  if (isConfigFile) {
    maskedLines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }
      // module-level (indent 0) definition surface only; class-body defaults do not constitute bindings
      if (indentWidth(line) !== 0) {
        return;
      }
      let m = /^class\s+([A-Za-z_]\w*)/.exec(trimmed);
      if (m) {
        if (nameMatchesPattern(m[1], classPatterns)) {
          addDefinition(m[1], idx);
        }
        return;
      }
      m = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/.exec(trimmed);
      if (m) {
        addDefinition(m[1], idx);
      }
    });
  }
  // from-import aliases: `from x.y import A as B, C` / `from x import (A, B)`
  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    const trimmed = maskedLines[idx].trim();
    const m = /^from\s+[\w.]+\s+import\s+(.+)$/.exec(trimmed);
    if (!m) {
      continue;
    }
    const body = m[1].replace(/^\(/, '').replace(/\)$/, '');
    for (const piece of body.split(',')) {
      const names = piece.trim().split(/\s+as\s+/);
      const origin = names[0]?.trim();
      const alias = names[1]?.trim() || origin;
      if (!origin || !/^[A-Za-z_]\w*$/.test(origin)) {
        continue;
      }
      imports.push({ origin, alias });
    }
  }
  return { defined, imports, definitionLines };
}

/** Finds the nearest def name above lineNo with smaller indentation (to host the reload exemption check) */
function enclosingFunctionName(
  defLines: ReadonlyArray<{ line: number; indent: number; name: string }>,
  lineNo: number,
  indent: number
): string | null {
  let best: { line: number; indent: number; name: string } | null = null;
  for (const d of defLines) {
    if (d.line < lineNo && d.indent < indent) {
      best = d;
    }
  }
  return best?.name ?? null;
}

function writeFormFor(
  line: string,
  base: string
): { form: ConfigDataFinding['form']; baseIndex: number } | null {
  const esc = base.replace(/\\/g, '\\\\').replace(/\$/g, '\\$');
  // per-occurrence adjudication (review round 2 P1: a first occurrence that is a read (print(CFG)) must not swallow later write sites
  // (CFG.x = 1)): any occurrence constituting a write is reported. Matching runs on the **raw line**: the occurrence index
  // is a UTF-16 character offset (VS Code column convention; Tab counts as 1 column) -- review round 3 P2:
  // the column offset must not use the visual indent width (indentWidth expands a Tab to 8 columns, which would over-report columns).
  const startRe = new RegExp(`(?:^|[^\\w.])(${esc})\\b`, 'g');
  startRe.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = startRe.exec(line)) !== null) {
    const baseIndex = m.index + m[0].length - base.length;
    const rest = line.slice(baseIndex + base.length);
    // `del BASE` / `del BASE.attr` / `del BASE[k]`
    if (line.slice(0, baseIndex).trimEnd().endsWith('del')
      && /^\s*(?:\.[\w]+|\[[^\]]*\])*\s*(?:,|$)/.test(rest)) {
      return { form: 'delete', baseIndex };
    }
    // mutator method: `BASE.<chain>.<mut>(` or `BASE[k].<mut>(`
    const mutNames = [...MUTATOR_METHODS].join('|');
    const mutRe = new RegExp(`^(?:\\.[A-Za-z_]\\w*|\\[[^\\]]*\\])*\\s*\\.\\s*(${mutNames})\\s*\\(`);
    if (mutRe.test(rest)) {
      return { form: 'mutator', baseIndex };
    }
    // augmented assignment (checked before plain assignment)
    const augRe = new RegExp(`^(?:\\.[A-Za-z_]\\w*|\\[[^\\]]*\\])*\\s*(?:\\+=|-=|\\*=|/=|//=|%=|\\|=|&=|\\^=|>>>=|>>=|<<=)`);
    if (augRe.test(rest)) {
      return { form: 'augmented', baseIndex };
    }
    // plain assignment (attribute chain / subscript chain; the lookahead behind `=` rejects `=`)
    const assignRe = new RegExp(`^(?:\\.[A-Za-z_]\\w*|\\[[^\\]]*\\])+\\s*=(?!=)`);
    if (assignRe.test(rest)) {
      const chain = rest.match(/^(?:\.[A-Za-z_]\w*|\[[^\]]*\])+/)![0];
      return { form: chain.includes('[') ? 'subscript' : 'attribute', baseIndex };
    }
    // guard against zero-width infinite loops: the regex consumes up to the end of the occurrence
    startRe.lastIndex = baseIndex + base.length;
  }
  return null;
}

interface PreparedConfigSource {
  source: ConfigSourceInput;
  lines: string[];
  isConfigFile: boolean;
  names: FileConfigNames;
}

function prepareConfigSource(source: ConfigSourceInput, settings: ConfigDataSettings): PreparedConfigSource {
  const lines = maskPythonNonCode(source.text).split(/\r?\n/);
  const isConfigFile = matchesConfigSource(settings.configDirGlobs, source.file);
  const names = collectFileConfigNames(lines, isConfigFile, settings.configClassPatterns);
  return { source, lines, isConfigFile, names };
}

function collectDefinedNames(sources: Iterable<PreparedConfigSource>): Set<string> {
  const defined = new Set<string>();
  for (const source of sources) {
    for (const name of source.names.defined) {
      defined.add(name);
    }
  }
  return defined;
}

export function computeConfigDataMutationFindings(
  sources: readonly ConfigSourceInput[],
  settings: ConfigDataSettings
): ConfigDataFinding[] {
  if (!settings.enabled) {
    return [];
  }
  const prepared = sources.map(source => prepareConfigSource(source, settings));
  const defined = collectDefinedNames(prepared);
  return prepared.flatMap(source => computeConfigFileFindings(source, defined, settings));
}

function computeConfigFileFindings(
  { source, lines, isConfigFile, names }: PreparedConfigSource,
  defined: ReadonlySet<string>,
  settings: ConfigDataSettings
): ConfigDataFinding[] {
  if (anyGlobMatch(settings.mutationExclude, source.file)) {
    return [];
  }
  const imported = new Set(names.imports.filter(entry => defined.has(entry.origin)).map(entry => entry.alias));
  const scanNames = [...imported, ...names.defined];
  if (scanNames.length === 0) {
    return [];
  }
  const findings: ConfigDataFinding[] = [];
  // def name list (reload exemption check; defs at any indent count -- the exemption looks at "the nearest
  // outer def with smaller indent", independent of definition nesting)
  const defLines: Array<{ line: number; indent: number; name: string }> = [];
  lines.forEach((line, idx) => {
    const m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(line.trim());
    if (m) {
      defLines.push({ line: idx, indent: indentWidth(line), name: m[1] });
    }
  });
  // module-level shadowing in this file: once a config name is rebound at module level, that name counts as a local binding
  const shadowAt = new Map<string, number>();
  for (const [name, defSet] of names.definitionLines) {
    // the config file's own definition lines do not participate in shadowing (a definition is the binding origin)
    if (!isConfigFile) {
      for (const lineNo of defSet) {
        if (!shadowAt.has(name) || lineNo < shadowAt.get(name)!) {
          shadowAt.set(name, lineNo);
        }
      }
    }
  }

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    const indent = indentWidth(line);
    for (const base of scanNames) {
      const hit = writeFormFor(line, base);
      if (!hit) {
        continue;
      }
      // the definition statement itself (definition lines inside config files) is not reported
      const defSet = names.definitionLines.get(base);
      if (defSet?.has(idx)) {
        continue;
      }
      // module-level write sites from the rebinding line onward after module-level shadowing = local binding
      const shadowLine = shadowAt.get(base);
      if (shadowLine !== undefined && idx > shadowLine && indent === 0) {
        continue;
      }
      // function bodies defined after the shadowing binding: write sites inside them are also local bindings
      if (shadowLine !== undefined) {
        const enclosing = enclosingFunctionName(defLines, idx, indent);
        const enclosingLine = enclosing
          ? defLines.find(d => d.name === enclosing && d.line < idx && d.indent < indent)
          : undefined;
        if (enclosingLine && enclosingLine.line > shadowLine) {
          continue;
        }
      }
      // hot-reload interface exemption
      const enclosing = enclosingFunctionName(defLines, idx, indent);
      if (enclosing && nameMatchesPattern(enclosing, settings.reloadFunctionPatterns)) {
        continue;
      }
      findings.push({
        code: CONFIG_DATA_MUTATION_CODE,
        severity: 'Warning',
        file: source.file,
        line: idx,
        // column = character offset of the base name in the raw line (Tab counts as 1 column, review round 3 P2)
        character: hit.baseIndex,
        baseName: base,
        form: hit.form,
        message:
          `配置数据写点「${base}」不在热更新接口/白名单内,配置应由 reload 接口或 mutationExclude 白名单修改。` +
          ` Config data write to "${base}" outside reload functions/exclusion list.`
      });
    }
  });
  return findings;
}

/** One entry per scanned file. Changes to a definition name only affect its importers. */
export class ConfigDataIndex {
  private readonly sources = new Map<string, PreparedConfigSource>();
  private readonly schemas = new Map<string, ConfigSchemaEntry[]>();
  private defined = new Set<string>();

  constructor(private readonly settings: ConfigDataSettings) {}

  get schema(): ConfigSchemaEntry[] {
    return [...this.schemas.values()].flat();
  }

  update(changed: readonly ConfigSourceInput[], removed: readonly string[] = [],
    onConfig?: (source: ConfigSourceInput, masked: string) => void): Map<string, ConfigDataFinding[]> {
    const findings = new Map<string, ConfigDataFinding[]>();
    if (!this.settings.enabled) {
      return findings;
    }
    const affected = new Set<string>();
    for (const file of removed) {
      if (this.sources.delete(file)) {
        this.schemas.delete(file);
        findings.set(file, []);
      }
    }
    for (const source of changed) {
      if (this.sources.get(source.file)?.source.text === source.text) {
        continue;
      }
      const prepared = prepareConfigSource(source, this.settings);
      this.sources.set(source.file, prepared);
      if (prepared.isConfigFile) {
        onConfig?.(source, prepared.lines.join('\n'));
        this.schemas.set(source.file, collectConfigSchema([source], this.settings, prepared.lines));
      }
      affected.add(source.file);
    }
    const defined = collectDefinedNames(this.sources.values());
    if (defined.size !== this.defined.size || [...defined].some(name => !this.defined.has(name))) {
      for (const [file, source] of this.sources) {
        if (source.names.imports.some(({ origin }) => this.defined.has(origin) !== defined.has(origin))) {
          affected.add(file);
        }
      }
    }
    this.defined = defined;
    for (const file of affected) {
      findings.set(file, computeConfigFileFindings(this.sources.get(file)!, defined, this.settings));
    }
    return findings;
  }
}

// ---------------------------------------------------------------------------
// 2) schema direct read (literal types)
// ---------------------------------------------------------------------------

/** Reads one literal expression type from src[startIdx..]; returns the type text and the end index */
function inferLiteralType(src: string, startIdx: number, depth: number): { typeText: string; end: number } {
  let i = startIdx;
  const n = src.length;
  const skipWs = () => {
    while (i < n) {
      if (src[i] === ' ' || src[i] === '\t' || src[i] === '\n' || src[i] === '\r') {
        i += 1;
      } else if (src[i] === '#') {
        while (i < n && src[i] !== '\n') {
          i += 1;
        }
      } else {
        break;
      }
    }
  };
  skipWs();
  if (depth > 6 || i >= n) {
    return { typeText: 'Any', end: i };
  }
  const ch = src[i];
  // string
  if (ch === '"' || ch === '\'' || /[fFrRbBuU]/.test(ch) && (src[i + 1] === '"' || src[i + 1] === '\'')) {
    let j = /[fFrRbBuU]/.test(ch) && (src[i + 1] === '"' || src[i + 1] === '\'') ? i + 1 : i;
    const q = src[j];
    const triple = src.slice(j, j + 3) === q.repeat(3);
    const qlen = triple ? 3 : 1;
    j += qlen;
    while (j < n) {
      if (src[j] === '\\') {
        j += 2;
        continue;
      }
      if (src.slice(j, j + qlen) === q.repeat(qlen)) {
        j += qlen;
        break;
      }
      j += 1;
    }
    return { typeText: 'str', end: j };
  }
  if (src.startsWith('True', i) || src.startsWith('False', i)) {
    return { typeText: 'bool', end: i + (src.startsWith('True', i) ? 4 : 5) };
  }
  if (src.startsWith('None', i)) {
    return { typeText: 'None', end: i + 4 };
  }
  if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(src[i + 1] ?? ''))) {
    let j = ch === '-' ? i + 1 : i;
    while (j < n && /[0-9_.eExXbBoOaAcCdDfF]/.test(src[j])) {
      j += 1;
    }
    const text = src.slice(i, j);
    return { typeText: /[.eE]/.test(text.replace(/^0[xXbBoO]/, '')) ? 'float' : 'int', end: j };
  }
  if (ch === '[') {
    // list
    let j = i + 1;
    const elemTypes: string[] = [];
    while (j < n) {
      j = skipWsFrom(src, j);
      if (src[j] === ']') {
        j += 1;
        break;
      }
      const elem = inferLiteralType(src, j, depth + 1);
      if (!elemTypes.includes(elem.typeText)) {
        elemTypes.push(elem.typeText);
      }
      j = elem.end;
      // comma or end of input
      while (j < n && src[j] !== ',' && src[j] !== ']') {
        j += 1;
      }
      if (src[j] === ',') {
        j += 1;
      }
    }
    const elemUnion = elemTypes.length ? elemTypes.join(' | ') : 'Any';
    return { typeText: `list[${elemUnion}]`, end: j };
  }
  if (ch === '{') {
    // dict or set: check whether a `:` follows the first element; an empty `{}` counts as dict
    let j = i + 1;
    const keyTypes: string[] = [];
    const valueTypes: string[] = [];
    const isSet = (() => {
      const probe = inferLiteralType(src, skipWsFrom(src, i + 1), depth + 1);
      let k = probe.end;
      while (k < n && (src[k] === ' ' || src[k] === '\t' || src[k] === '\n' || src[k] === '\r')) {
        k += 1;
      }
      return src[k] !== ':' && src[k] !== '}' && src[k] !== ',';
    })();
    while (j < n) {
      j = skipWsFrom(src, j);
      if (src[j] === '}') {
        j += 1;
        break;
      }
      const key = inferLiteralType(src, j, depth + 1);
      j = key.end;
      if (!isSet) {
        while (j < n && src[j] !== ':' && src[j] !== '}') {
          j += 1;
        }
        if (src[j] === ':') {
          const value = inferLiteralType(src, j + 1, depth + 1);
          if (!valueTypes.includes(value.typeText)) {
            valueTypes.push(value.typeText);
          }
          j = value.end;
        }
      }
      if (!keyTypes.includes(key.typeText)) {
        keyTypes.push(key.typeText);
      }
      while (j < n && src[j] !== ',' && src[j] !== '}') {
        j += 1;
      }
      if (src[j] === ',') {
        j += 1;
      }
    }
    if (isSet) {
      const elemUnion = keyTypes.length ? keyTypes.join(' | ') : 'Any';
      return { typeText: `set[${elemUnion}]`, end: j };
    }
    const keyUnion = keyTypes.length ? keyTypes.join(' | ') : 'Any';
    const valueUnion = valueTypes.length ? valueTypes.join(' | ') : 'Any';
    return { typeText: `dict[${keyUnion}, ${valueUnion}]`, end: j };
  }
  // non-literal (call/name): falls back to Any and skips to end of line
  let j = i;
  while (j < n && src[j] !== '\n' && src[j] !== '#' && src[j] !== ',' && src[j] !== '}' && src[j] !== ']') {
    j += 1;
  }
  return { typeText: 'Any', end: j };
}

function skipWsFrom(src: string, idx: number): number {
  let j = idx;
  while (j < src.length) {
    const c = src[j];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      j += 1;
    } else if (c === '#') {
      while (j < src.length && src[j] !== '\n') {
        j += 1;
      }
    } else {
      break;
    }
  }
  return j;
}

export function collectConfigSchema(
  sources: readonly ConfigSourceInput[],
  settings: ConfigDataSettings,
  preparedLines?: string[]
): ConfigSchemaEntry[] {
  if (!settings.enabled) {
    return [];
  }
  const out: ConfigSchemaEntry[] = [];
  for (const source of sources) {
    if (!matchesConfigSource(settings.configDirGlobs, source.file)) {
      continue;
    }
    const maskedLines = (sources.length === 1 && preparedLines) || maskPythonNonCode(source.text).split(/\r?\n/);
    maskedLines.forEach((line, idx) => {
      if (indentWidth(line) !== 0) {
        return;
      }
      const trimmed = line.trim();
      // class: annotated field summary
      const cls = /^class\s+([A-Za-z_]\w*)/.exec(trimmed);
      if (cls && nameMatchesPattern(cls[1], settings.configClassPatterns)) {
        const fields: string[] = [];
        for (let j = idx + 1; j < maskedLines.length; j += 1) {
          const bodyLine = maskedLines[j];
          if (bodyLine.trim() && indentWidth(bodyLine) === 0) {
            break;
          }
          const fm = /^\s+([A-Za-z_]\w*)\s*:\s*([A-Za-z_][\w.\], |]*)\s*(?:=.*)?$/.exec(bodyLine);
          if (fm) {
            fields.push(`${fm[1]}: ${fm[2].trim()}`);
          }
        }
        out.push({
          name: cls[1],
          kind: 'class',
          typeText: fields.join(', '),
          file: source.file,
          line: idx
        });
        return;
      }
      // binding: module-level NAME = <literal>
      const bind = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(.+)$/.exec(trimmed);
      if (bind) {
        const eqOffset = line.indexOf('=');
        const rhsStart = skipWsFrom(source.text, /* approximate global offset */ globalOffsetOf(source.text, idx, eqOffset + 1));
        const inferred = inferLiteralType(source.text, rhsStart, 0);
        if (inferred.typeText !== 'Any' || /=\s*[{[]/.test(trimmed)) {
          out.push({
            name: bind[1],
            kind: 'binding',
            typeText: inferred.typeText,
            file: source.file,
            line: idx
          });
        }
      }
    });
  }
  return out;
}

/** line/column → global character offset */
function globalOffsetOf(text: string, line: number, character: number): number {
  const lines = text.split(/\r?\n/);
  let off = 0;
  for (let i = 0; i < line; i += 1) {
    off += lines[i].length + 1;
  }
  return off + character;
}
