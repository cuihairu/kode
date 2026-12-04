/**
 * KSEM-CFG-02 config authority contract extraction (pure core, zero vscode
 * dependencies).
 *
 * Acceptance criteria (todo.md SEM-032, formerly KSEM-CFG-02): extract the
 * config authority contract — tie together the engine's read sites, the
 * defaults XML, and the existing schema; record types, enums, units, ranges,
 * repeatable nodes, dynamic keys and version, and never guess the full
 * constraint set from default values.
 *
 * Evidence grades (every contract record must carry one; locked by tests):
 *  - 'engine-read-site'         a catalog anchor pointing at an engine read
 *                               site (serverconfig.cpp etc.);
 *  - 'defaults-type-annotation' an inline `Type: X` declaration in a defaults
 *                               XML comment (48 sites);
 *  - 'defaults-enum-comment'    an enum block in a defaults XML comment
 *                               (`N: meaning` lines, >= 2);
 *  - 'defaults-comment'         other comment evidence (repeatable nodes,
 *                               units, etc.);
 *  - 'defaults-value-only'      only a default-value shape — a candidate,
 *                               not a constraint (the acceptance honesty
 *                               clause: a single-value shape proves neither
 *                               the type's full picture nor any range).
 *
 * Faces that are never guessed (each record's unproven states them; no false
 * claims ever):
 *  - Range: no evidence source proves numeric bounds (the `(1400)` in a
 *    comment is a default-value hint, not an upper bound); unproven always
 *    includes 'range';
 *  - Dynamic keys: there is no local evidence for the engine's iteration
 *    behavior over unknown child nodes; always false and listed in unproven;
 *  - Per-key version: no since-version evidence; the version dimension is
 *    pinned by the engine defaults snapshot (extraction.baseline) and never
 *    invented per key.
 *
 * Pure logic module: inputs are the defaults XML text + the parsed tree (the
 * parseConfigXml product; the KODE-CFG-002 Rust core / TS fallback core is
 * the single source of truth) + the catalog evidence table
 * (SERVER_CONFIG_ITEM_DOCS' path->source); output is contract records. It
 * reads no files, reads no settings, imports no vscode.
 */
import type { ConfigXmlNode } from '../serverConfigMerge';

export type ContractEvidenceKind =
  | 'engine-read-site'
  | 'defaults-type-annotation'
  | 'defaults-enum-comment'
  | 'defaults-comment'
  | 'defaults-value-only';

export type ContractValueKind =
  | 'integer'
  | 'integer8'
  | 'float'
  | 'boolean'
  | 'string'
  | 'enum'
  | 'list'
  | 'unknown';

export interface ContractEnumValue {
  value: string;
  meaning: string;
}

export interface ConfigContractRecord {
  /** Dotted path (the <root> wrapper removed; same criteria as the serverConfigCatalog keys) */
  path: string;
  valueKind: ContractValueKind;
  evidence: ContractEvidenceKind;
  /** Non-empty only when an enum comment block matched */
  enumValues: readonly ContractEnumValue[];
  /** The unit named by the comment text (seconds/milliseconds/bit/...); null without evidence */
  unit: string | null;
  /** The `<item>` child repetition pattern (trace_packet.disables etc.) */
  repeatable: boolean;
  /** The dynamic-key face (no engine iteration evidence at registration time; always false and listed in unproven) */
  dynamicKeys: boolean;
  /** The evidence anchor (a comment-text excerpt / a catalog serverconfig.cpp anchor) */
  source: string;
  /** The constraint dimensions this record has not proven — the honesty face; proven is never falsely claimed */
  unproven: readonly string[];
  /** true = a default-value-shape candidate only (not a constraint; the full constraint set is never guessed from defaults) */
  valueOnlyCandidate: boolean;
}

export interface ConfigContractBaseline {
  /** The engine defaults config snapshot (where the version dimension is pinned) */
  file: string;
  /** Raw-text line count; null = the runtime holds only the parsed tree and never read the raw text (snapshot line count unknown, honestly annotated) */
  lineCount: number | null;
  note: string;
}

export interface ConfigContractStats {
  total: number;
  typed: number;
  enumCommented: number;
  repeatableNodes: number;
  unitsNamed: number;
  valueOnly: number;
  engineReadSite: number;
}

export interface ConfigContractExtraction {
  records: readonly ConfigContractRecord[];
  baseline: ConfigContractBaseline;
  stats: ConfigContractStats;
}

/** Unit words provable from comments (range values like `(1400)` stay out of the table — that is a default hint, not a unit) */
const UNIT_WORDS = ['秒', '毫秒', '字节', 'bit', 'seconds', 'milliseconds', 'bytes'] as const;

const TYPE_ANNOTATION_MAP: Readonly<Record<string, ContractValueKind>> = {
  Integer: 'integer',
  Integer8: 'integer8',
  Float: 'float',
  Boolean: 'boolean',
  String: 'string',
};

function isLeaf(node: ConfigXmlNode): boolean {
  return node.children.length === 0;
}

function commentsText(node: ConfigXmlNode): string {
  return (node.sourceComments ?? []).join('\n');
}

/** An inline `<!-- Type: X -->` comment declaration (a value annotation, e.g. `<!-- Type: Integer -->`) */
function typeAnnotation(comments: string): { kind: ContractValueKind; raw: string } | null {
  const match = comments.match(/Type:\s*(Integer8|Integer|Float|Boolean|String)/);
  if (!match) {
    return null;
  }
  return { kind: TYPE_ANNOTATION_MAP[match[1]], raw: match[0] };
}

/**
 * Comment enum groups; both shapes are collected (trace_packet.debug_type,
 * publish.state):
 *  - Anonymous groups: numeric lines without a header (like publish.state's
 *    `0 : debug` right after `Type: Integer8`), hung on the element holding
 *    the comment itself;
 *  - Named groups: numeric lines after a `debug_type:` header line — common
 *    in parent-section comment blocks; the header propagates to a child only
 *    when it shares the direct child's name (the debug_type group in the
 *    trace_packet comments).
 * A single value line is not an enum (`false: disable congestion control` is
 * a single-value hint, not an enum contract); a header group with fewer than
 * 2 value lines is dropped.
 */
export interface ContractEnumGroup {
  /** '' = an anonymous group (the element itself); named = a `name:` header in the parent section's comments */
  header: string;
  values: readonly ContractEnumValue[];
}

export function enumGroupsFromComments(comments: string): readonly ContractEnumGroup[] {
  const lines = comments.split('\n');
  const groups: ContractEnumGroup[] = [];
  let current: { header: string; values: ContractEnumValue[] } | null = null;
  const flush = () => {
    if (current !== null && current.values.length >= 2) {
      groups.push({ header: current.header, values: current.values });
    }
    current = null;
  };
  for (const line of lines) {
    const valueLine = line.match(/^\s*(\d+)\s*[:：]\s*(.+?)\s*$/);
    if (valueLine) {
      if (current === null) {
        current = { header: '', values: [] };
      }
      current.values.push({ value: valueLine[1], meaning: valueLine[2] });
      continue;
    }
    const headerLine = line.match(/^\s*([A-Za-z_]\w*)\s*:\s*$/);
    if (headerLine) {
      flush();
      current = { header: headerLine[1], values: [] };
      continue;
    }
    flush();
  }
  flush();
  return groups;
}

/** The element's own comment's anonymous enum group (>= 2 value lines). */
function ownEnumValues(comments: string): readonly ContractEnumValue[] {
  const anonymous = enumGroupsFromComments(comments).find((g) => g.header === '');
  return anonymous ? anonymous.values : [];
}

/** The unit named by the comment text; pure digits in parentheses (like `(1400)`) are a default hint and not adopted */
function namedUnit(comments: string): string | null {
  for (const word of UNIT_WORDS) {
    const pattern = new RegExp(`[（(]([^）)]*${word}[^）)]*)[)）]`, 'i');
    const match = comments.match(pattern);
    if (match) {
      return match[0].replace(/^[（(]|[)）]$/g, '');
    }
  }
  return null;
}

/** The default-value-shape candidate (honest: a candidate is not a constraint; no range assertion is backfilled) */
function valueShapeCandidate(text: string): ContractValueKind {
  const trimmed = text.trim();
  if (trimmed === 'true' || trimmed === 'false') {
    return 'boolean';
  }
  if (/^-?\d+$/.test(trimmed)) {
    return 'integer';
  }
  if (/^-?\d+\.\d+$/.test(trimmed)) {
    return 'float';
  }
  return 'string';
}

interface WalkState {
  records: ConfigContractRecord[];
  catalogSources: Readonly<Record<string, string>>;
  engineReadSiteKeys: ReadonlySet<string>;
}

function recordForNode(
  path: string,
  node: ConfigXmlNode,
  state: WalkState,
  parentEnumValues?: readonly ContractEnumValue[],
): ConfigContractRecord {
  const comments = commentsText(node);
  const enumValues = parentEnumValues ?? ownEnumValues(comments);
  const typeAnn = typeAnnotation(comments);
  const unit = namedUnit(comments);
  const catalogSource = state.catalogSources[path];
  const engineReadSite = catalogSource !== undefined && state.engineReadSiteKeys.has(path);

  let valueKind: ContractValueKind;
  let evidence: ContractEvidenceKind;
  let valueOnlyCandidate = false;
  let source: string;

  if (enumValues.length > 0) {
    valueKind = 'enum';
    evidence = 'defaults-enum-comment';
    source = parentEnumValues !== undefined
      ? `父段注释枚举块:${enumValues.map((v) => `${v.value}:${v.meaning}`).join(' / ')}`
      : `注释枚举块:${enumValues.map((v) => `${v.value}:${v.meaning}`).join(' / ')}`;
  } else if (typeAnn !== null) {
    valueKind = typeAnn.kind;
    evidence = 'defaults-type-annotation';
    source = `注释类型声明:${typeAnn.raw}`;
  } else {
    valueKind = valueShapeCandidate(node.text);
    evidence = 'defaults-value-only';
    valueOnlyCandidate = true;
    source = '默认值形态候选(单值,非约束)';
  }

  if (engineReadSite) {
    // A catalog anchor pointing at an engine read site: the evidence upgrades a grade; the comment-side evidence text is kept (combined, not overwritten)
    evidence = 'engine-read-site';
    source = `目录取证:${catalogSource};注释侧:${source}`;
  }

  const unproven: string[] = ['range'];
  if (valueKind === 'unknown' || valueOnlyCandidate) {
    unproven.push('type-full-picture');
  }
  unproven.push('dynamicKeys');
  unproven.push('version-per-key');

  return {
    path,
    valueKind,
    evidence,
    enumValues,
    unit,
    repeatable: false,
    dynamicKeys: false,
    source,
    unproven,
    valueOnlyCandidate,
  };
}

function walk(node: ConfigXmlNode, prefix: string[], state: WalkState): void {
  const here = node.name === 'root' ? [] : [...prefix, node.name];
  for (const child of node.children) {
    const childPath = [...here, child.name].join('.');
    const allItems = child.children.length > 0 && child.children.every((c) => c.name === 'item');
    if (allItems) {
      // Repeatable nodes: the `<item>` child list (trace_packet.disables etc.)
      const comments = commentsText(child);
      const unit = namedUnit(comments);
      state.records.push({
        path: childPath,
        valueKind: 'list',
        evidence: 'defaults-comment',
        enumValues: [],
        unit,
        repeatable: true,
        dynamicKeys: false,
        source: '子节点 <item> 重复模式(默认 XML 结构证据)',
        unproven: ['item-type', 'range', 'dynamicKeys', 'version-per-key'],
        valueOnlyCandidate: false,
      });
      continue;
    }
    if (isLeaf(child)) {
      // A named enum group in the parent section's comments (the header shares the child leaf's name) propagates to that child leaf
      const parentEnum = enumGroupsFromComments(commentsText(node)).find(
        (group) => group.header === child.name,
      );
      state.records.push(recordForNode(childPath, child, state, parentEnum?.values));
      continue;
    }
    walk(child, here, state);
  }
}

/**
 * Extracts the contract (the tree entry; a runtime provider holds only the
 * parsed tree and never reads the raw text — pass null for the baseline line
 * count as-is, never invent it). file/note are self-described by the caller
 * per its snapshot source.
 */
export function extractConfigContractsFromTree(
  tree: ConfigXmlNode,
  catalogSources: Readonly<Record<string, string>>,
  baseline: ConfigContractBaseline,
): ConfigContractExtraction {
  const engineReadSiteKeys = new Set(
    Object.entries(catalogSources)
      .filter(([, source]) => source.includes('serverconfig.cpp'))
      .map(([path]) => path),
  );
  const state: WalkState = { records: [], catalogSources, engineReadSiteKeys };
  walk(tree, [], state);

  const stats: ConfigContractStats = {
    total: state.records.length,
    typed: 0,
    enumCommented: 0,
    repeatableNodes: 0,
    unitsNamed: 0,
    valueOnly: 0,
    engineReadSite: 0,
  };
  for (const record of state.records) {
    if (record.valueKind !== 'unknown' && record.evidence === 'defaults-type-annotation') {
      stats.typed += 1;
    }
    if (record.evidence === 'defaults-enum-comment') {
      stats.enumCommented += 1;
    }
    if (record.repeatable) {
      stats.repeatableNodes += 1;
    }
    if (record.unit !== null) {
      stats.unitsNamed += 1;
    }
    if (record.valueOnlyCandidate) {
      stats.valueOnly += 1;
    }
    if (record.evidence === 'engine-read-site') {
      stats.engineReadSite += 1;
    }
  }

  return { records: state.records, baseline, stats };
}

/**
 * Extracts the contract. defaultsXmlText provides the version-baseline line
 * count; tree is the parseConfigXml product (the KODE-CFG-002 Rust core or TS
 * fallback core, the single source of truth); catalogSources takes
 * SERVER_CONFIG_ITEM_DOCS' path->source (catalog evidence; a
 * serverconfig.cpp anchor upgrades to engine-read-site).
 */
export function extractConfigContracts(
  defaultsXmlText: string,
  tree: ConfigXmlNode,
  catalogSources: Readonly<Record<string, string>> = {},
): ConfigContractExtraction {
  const rawLines = defaultsXmlText.split('\n');
  const lineCount = rawLines.length > 0 && rawLines[rawLines.length - 1] === ''
    ? rawLines.length - 1
    : rawLines.length;
  return extractConfigContractsFromTree(tree, catalogSources, {
    file: 'tests/fixtures/config/kbengine_defaults.xml',
    lineCount,
    note: '契约版本=引擎默认配置快照钉死(仓库字节镜像);逐键 since-version 无证据不记(见 unproven.version-per-key)',
  });
}

/** Fetches the contract record by dotted path (the entry for completion/validation/hover consumer faces). */
export function contractRecordByPath(
  extraction: ConfigContractExtraction,
  path: string,
): ConfigContractRecord | undefined {
  return extraction.records.find((record) => record.path === path);
}
