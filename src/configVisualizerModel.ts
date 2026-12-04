/**
 * The config-merge visualization projection (docs/design/config-visualization.md §4/§6, KODE-CFG-VIZ-001):
 * the defaults/custom/merged three trees produced by core `$/kode/config/resolve` -> each key's
 * three-state DTO of "default-only / overridden / override-file-only additions" + key-detail assembly. A pure
 * projection, zero parsing: this module never reads the disk, never re-parses, all data comes from the
 * resolve tree; the synthetic-alignment semantics mirror config-first.md §2.1 (the same criteria as the Rust
 * core resolve_config, tests/helpers/configCoreContract.mergeConfigXml):
 * - child nodes align by name; both sides single and both containers -> recurse;
 * - the other hit shapes (single-leaf replacement/shape replacement) -> the override side replaces the whole name;
 * - same-name children (a same-name `<item>` table) -> the whole table replaced (§4.2-2, every table
 *   entry marked override).
 * Duplicate-name siblings use `name[k]` (1-based) to qualify the path, guaranteeing unique addressing of the same path.
 */

import {
  renderConfigXml,
  type ConfigXmlNode
} from './serverConfigMerge';
import {
  configItemDocBody,
  findServerConfigItemDoc
} from './backend/serverConfigCatalog';

/** The key's three-state axis (explicitly restated without extending the axis, the restated note, §4.1) */
export type ConfigKeyState = 'defaults-only' | 'overridden' | 'custom-only';

/** The key-list long-value truncation threshold (§6.1: the list keeps scannability, the detail keeps the truth) */
export const CONFIG_VIZ_LIST_VALUE_LIMIT = 120;

/** The projection input: ConfigResolvedState's three trees + the two paths (§2 data facts) */
export interface ConfigVizTreeInput {
  defaultsTree: ConfigXmlNode | null;
  customTree: ConfigXmlNode | null;
  merged: ConfigXmlNode | null;
  defaultsPath: string | null;
  customPath: string | null;
}

/** The key-list entry (a lightweight DTO; details/snippets lazy-fetched) */
export interface ConfigVizKeyEntry {
  /** The segment-relative dotted path; duplicate-name siblings carry a `name[k]` qualifier (e.g. `disables.item[2]`) */
  path: string;
  name: string;
  state: ConfigKeyState;
  /** The override value === the default value (explicitly restated) */
  restated: boolean;
  /** The merged leaf value; over CONFIG_VIZ_LIST_VALUE_LIMIT it truncates + a trailing note (truncateNote) */
  finalValue: string;
}

/** The segment roster (all keys ship with the package, supporting local search/filter, §5.1) */
export interface ConfigVizSectionSummary {
  id: string;
  keyCount: number;
  /** The override count (including explicitly restated) */
  overrideCount: number;
  customOnlyCount: number;
  keys: ConfigVizKeyEntry[];
}

/** The resolveState reply data (§6; 2026-11-11 correction: no source field, the data always comes from core) */
export interface ConfigVizSummary {
  /** customTree === null (the honest warning bar, §5.3) */
  defaultsOnly: boolean;
  defaultsPath: string | null;
  customPath: string | null;
  groups: Array<{
    id: 'process' | 'global';
    sections: ConfigVizSectionSummary[];
  }>;
}

/** The selectKey reply data: the three-value comparison + provenance + snippet (§6) */
export interface ConfigVizKeyDetail {
  sectionId: string;
  path: string;
  state: ConfigKeyState;
  restated: boolean;
  /** Override-file-only additions -> null */
  defaultValue: string | null;
  /** Default-only -> null */
  overrideValue: string | null;
  finalValue: string;
  /** This node's sourceComments original text (carried by the resolve tree, captured at parse time) */
  sourceComments: string[];
  /** The phrasebook meaning (by display language); not collected -> null (as-is) */
  catalogDoc: string | null;
  /** The phrasebook provenance file:line (a kbengine_defaults.xml:618 shape) */
  catalogSource: string | null;
  /** The renderConfigXml subtree fragment (for copying) */
  fragmentXml: string;
  /** The same-name `<item>` whole-table-replacement note (§4.2-2) */
  mergedByTableReplace?: boolean;
}

/** The engine's 10 process segments (kbengine_defaults.xml segment names = process names; the grouping axis sees
 * serverConfigCatalog SERVER_CONFIG_GROUPS' process entries). Top-level segments are presented as two groups
 * by this: "process segments/global segments" (design §3.1). */
const PROCESS_SECTION_NAMES: ReadonlySet<string> = new Set([
  'baseapp',
  'baseappmgr',
  'bots',
  'cellapp',
  'cellappmgr',
  'dbmgr',
  'interfaces',
  'logger',
  'loginapp',
  'machine'
]);

/** The internal leaf record (carrying the merged node reference, taken directly by detail assembly/snippet rendering) */
interface ConfigVizLeaf {
  path: string;
  name: string;
  state: ConfigKeyState;
  restated: boolean;
  defaultValue: string | null;
  overrideValue: string | null;
  finalValue: string;
  sourceComments: string[];
  mergedByTableReplace: boolean;
  node: ConfigXmlNode;
}

/**
 * Segment-layer localization (mirroring the Rust find_among_layers criteria: the fake root's one level
 * hanging component segments directly and a two-level `<root>` wrapper are both recognized). The real
 * kbengine_defaults.xml/kbengine.xml top level is `<root>`-wrapped; under the resolve fake root (name='')
 * the single root is named root -> the wrapper node is returned; a test hand-built tree naming it root
 * directly -> treated as the wrapper itself; the flat shape returns as-is.
 */
function sectionLayer(tree: ConfigXmlNode): ConfigXmlNode {
  if (tree.name === 'root') {
    return tree;
  }
  const [only] = tree.children;
  return tree.children.length === 1 && only.name === 'root' ? only : tree;
}

/** The path-segment qualifier: when same-name siblings are >1, give `name[k]` (1-based, the occurrence position) */
function qualifySegment(name: string, sameNameCount: number, occurrence: number): string {
  return sameNameCount > 1 ? `${name}[${occurrence + 1}]` : name;
}

/** The parse path segment: `name[2]` -> (name, 2); a bare name -> (name, 1) */
function parseSegment(segment: string): { name: string; occurrence: number } {
  const match = /^(.*?)(?:\[(\d+)\])?$/.exec(segment);
  if (!match || (match[1].length === 0 && match[2] === undefined)) {
    return { name: segment, occurrence: 1 };
  }
  return {
    name: match[1],
    occurrence: match[2] !== undefined ? Number(match[2]) : 1
  };
}

/** The path segment restored to a bare name for phrasebook queries (strips the `[k]` qualifier) */
function unqualifySegment(segment: string): string {
  return parseSegment(segment).name;
}

/** Addresses within the tree by the (qualified) path-segment sequence: same-name segments take the k-th by occurrence position */
function navigate(root: ConfigXmlNode, segments: readonly string[]): ConfigXmlNode | null {
  let current: ConfigXmlNode | null = root;
  for (const segment of segments) {
    if (!current) {
      return null;
    }
    const { name, occurrence } = parseSegment(segment);
    current = current.children.filter(child => child.name === name)[occurrence - 1] ?? null;
  }
  return current;
}

/**
 * The three-tree alignment projection (mirroring mergeConfigXml's four branches, see the file head),
 * recursively collecting every leaf record of the merged tree:
 * - defaults/custom align by name and position (same-name tables align one-to-one by position);
 * - both sides single and both containers -> normal recursion (in-table leaves count restated by value equality);
 * - same-name multi-hit (either side) -> whole-table replacement: the merged subtree = the override side,
 *   every table entry marked override (§4.2-2) + mergedByTableReplace; in-table restated is still
 *   computed honestly against the position-aligned defaults leaves (a restated is never disguised
 *   as a valid change, §4.1);
 * - one-side subtree/shape replacement: the leaf face takes the defaults/custom present-or-absent three
 *   states — under a container whole-name replacement, names already on the defaults side = override;
 *   new names inside the override container = additions (§4.2-1).
 */
function collectLeaves(
  defaults: ConfigXmlNode | null,
  custom: ConfigXmlNode | null,
  merged: ConfigXmlNode,
  tableReplace: boolean,
  prefix: string,
  out: ConfigVizLeaf[]
): void {
  if (merged.children.length === 0) {
    const defaultsIsLeaf = defaults !== null && defaults.children.length === 0;
    const customIsLeaf = custom !== null && custom.children.length === 0;
    const bothLeaves = defaultsIsLeaf && customIsLeaf;
    let state: ConfigKeyState;
    if (tableReplace) {
      // §4.2-2: every entry in a whole-table-replaced table is marked override (whether a same-position leaf exists on the default side does not affect the axis)
      state = 'overridden';
    } else if (custom === null) {
      state = 'defaults-only';
    } else if (defaults === null) {
      state = 'custom-only';
    } else {
      // Both sides have it: an override hit (merged = the override side's product); a shape replacement (container swapped for
      // leaf/leaf swapped for container) also counts as override — the key once existed in defaults, never posing as "purely new" (§4.2-1)
      state = 'overridden';
    }
    out.push({
      path: prefix,
      name: merged.name,
      state,
      restated: bothLeaves && defaults!.text === custom!.text,
      defaultValue: defaultsIsLeaf ? defaults!.text : null,
      overrideValue: customIsLeaf ? custom!.text : null,
      finalValue: merged.text,
      sourceComments: merged.sourceComments ?? [],
      mergedByTableReplace: tableReplace,
      node: merged
    });
    return;
  }
  // The merged children group by name (first-appearance order kept; same-name = a table, positions aligned with both sides' same positions)
  const mergedNames: string[] = [];
  for (const child of merged.children) {
    if (!mergedNames.includes(child.name)) {
      mergedNames.push(child.name);
    }
  }
  for (const name of mergedNames) {
    const mergedOnes = merged.children.filter(child => child.name === name);
    const defaultsOnes = defaults ? defaults.children.filter(child => child.name === name) : [];
    const customOnes = custom ? custom.children.filter(child => child.name === name) : [];
    const sameNameCount = mergedOnes.length;
    for (let k = 0; k < mergedOnes.length; k += 1) {
      const mergedChild = mergedOnes[k];
      const defaultsChild = defaultsOnes[k] ?? null;
      const customChild = customOnes[k] ?? null;
      const childPath =
        (prefix.length > 0 ? `${prefix}.` : '') + qualifySegment(name, sameNameCount, k);
      const recurseBothContainers =
        defaultsChild !== null &&
        customChild !== null &&
        defaultsOnes.length === 1 &&
        customOnes.length === 1 &&
        defaultsChild.children.length > 0 &&
        customChild.children.length > 0;
      if (defaultsOnes.length > 1 || customOnes.length > 1) {
        // Whole-table replacement: the merged subtree = the override side, every table entry marked override (§4.2-2);
        // the defaults same-position leaf still rides along downstream for the restated honest comparison
        collectLeaves(defaultsChild, customChild, mergedChild, true, childPath, out);
      } else if (recurseBothContainers) {
        // The normal recursion: both sides' same-name containers align name by name and descend (§4.1 merge semantics)
        collectLeaves(defaultsChild, customChild, mergedChild, tableReplace, childPath, out);
      } else {
        // A one-side subtree (pure defaults/custom recursion) or a single-hit shape replacement:
        // the leaf face takes the defaults/custom present-or-absent three states
        collectLeaves(defaultsChild, customChild, mergedChild, tableReplace, childPath, out);
      }
    }
  }
}

/** The single-segment projection: the merged segment + both sides' same-name segments -> the leaf record set */
function collectSectionLeaves(
  defaultsTree: ConfigXmlNode | null,
  customTree: ConfigXmlNode | null,
  mergedSection: ConfigXmlNode
): ConfigVizLeaf[] {
  const defaultsSection =
    defaultsTree
      ? sectionLayer(defaultsTree).children.find(child => child.name === mergedSection.name) ?? null
      : null;
  const customSection =
    customTree
      ? sectionLayer(customTree).children.find(child => child.name === mergedSection.name) ?? null
      : null;
  const leaves: ConfigVizLeaf[] = [];
  collectLeaves(defaultsSection, customSection, mergedSection, false, '', leaves);
  return leaves;
}

/** Leaf record -> key-list entry (long-value truncation + trailing note; the detail pane's full value is unaffected, §6.1) */
function toKeyEntry(
  leaf: ConfigVizLeaf,
  truncateNote?: (chars: number) => string
): ConfigVizKeyEntry {
  let finalValue = leaf.finalValue;
  if (finalValue.length > CONFIG_VIZ_LIST_VALUE_LIMIT) {
    const note = truncateNote ? truncateNote(finalValue.length) : '';
    finalValue = finalValue.slice(0, CONFIG_VIZ_LIST_VALUE_LIMIT) + note;
  }
  return {
    path: leaf.path,
    name: leaf.name,
    state: leaf.state,
    restated: leaf.restated,
    finalValue
  };
}

/**
 * The full projection: the resolve three trees -> the segment roster (§6 ConfigVizSummary).
 * Missing defaultsTree/merged returns null (§8-4 the no-config-file empty state, never faking the
 * three states); customTree === null -> defaultsOnly (§5.3 the honest warning bar). Top-level segments
 * split into "process segments/global segments" by the engine's 10 process segments (§3.1).
 */
export function buildConfigVizSummary(
  input: ConfigVizTreeInput,
  options?: { truncateNote?: (chars: number) => string }
): ConfigVizSummary | null {
  const { defaultsTree, customTree, merged, defaultsPath, customPath } = input;
  if (!defaultsTree || !merged) {
    return null;
  }
  const process: ConfigVizSectionSummary[] = [];
  const global: ConfigVizSectionSummary[] = [];
  for (const section of sectionLayer(merged).children) {
    const entries = collectSectionLeaves(defaultsTree, customTree, section).map(leaf =>
      toKeyEntry(leaf, options?.truncateNote)
    );
    const summary: ConfigVizSectionSummary = {
      id: section.name,
      keyCount: entries.length,
      overrideCount: entries.filter(entry => entry.state === 'overridden').length,
      customOnlyCount: entries.filter(entry => entry.state === 'custom-only').length,
      keys: entries
    };
    if (PROCESS_SECTION_NAMES.has(section.name)) {
      process.push(summary);
    } else {
      global.push(summary);
    }
  }
  return {
    defaultsOnly: customTree === null,
    defaultsPath,
    customPath,
    groups: [
      { id: 'process', sections: process },
      { id: 'global', sections: global }
    ]
  };
}

/**
 * Key-detail assembly (§4.3/§6 ConfigVizKeyDetail): the three-value comparison + the sourceComments
 * original text + the phrasebook meaning (findServerConfigItemDoc's three-level fallback, uncollected
 * is an honest null) + the renderConfigXml subtree fragment for copying. A key not in the merged tree
 * returns null (the front end keeps its existing detail).
 */
export function buildConfigVizKeyDetail(
  input: ConfigVizTreeInput,
  sectionId: string,
  path: string,
  language?: string
): ConfigVizKeyDetail | null {
  const { defaultsTree, customTree, merged } = input;
  if (!defaultsTree || !merged) {
    return null;
  }
  const section = sectionLayer(merged).children.find(child => child.name === sectionId);
  if (!section) {
    return null;
  }
  const segments = path.length > 0 ? path.split('.') : [];
  const node = navigate(section, segments);
  if (!node) {
    return null;
  }
  // The leaf-face three states/restated/whole-table notes prefer the projection record (same source as the
  // list verdict); container paths (not in the leaf roster) fall back to the node's present-and-aligned state, never inventing values.
  const leaf =
    collectSectionLeaves(defaultsTree, customTree, section).find(
      entry => entry.path === path
    ) ?? null;
  const defaultsSection =
    sectionLayer(defaultsTree).children.find(child => child.name === sectionId) ?? null;
  const customSection = customTree
    ? sectionLayer(customTree).children.find(child => child.name === sectionId) ?? null
    : null;
  const defaultsNode = defaultsSection ? navigate(defaultsSection, segments) : null;
  const customNode = customSection ? navigate(customSection, segments) : null;
  const defaultsIsLeaf = defaultsNode !== null && defaultsNode.children.length === 0;
  const customIsLeaf = customNode !== null && customNode.children.length === 0;
  const state: ConfigKeyState = leaf
    ? leaf.state
    : customNode === null
      ? 'defaults-only'
      : defaultsNode === null
        ? 'custom-only'
        : 'overridden';
  const doc = findServerConfigItemDoc([sectionId, ...segments.map(unqualifySegment)]);
  return {
    sectionId,
    path,
    state,
    restated: leaf
      ? leaf.restated
      : defaultsIsLeaf && customIsLeaf && defaultsNode!.text === customNode!.text,
    defaultValue: leaf ? leaf.defaultValue : defaultsIsLeaf ? defaultsNode!.text : null,
    overrideValue: leaf ? leaf.overrideValue : customIsLeaf ? customNode!.text : null,
    finalValue: node.text,
    sourceComments: node.sourceComments ?? [],
    catalogDoc: doc ? configItemDocBody(doc, language) : null,
    catalogSource: doc ? doc.source : null,
    fragmentXml: renderConfigXml(node, 0),
    mergedByTableReplace: leaf?.mergedByTableReplace
  };
}
