import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getRootConfigGeneration } from './rootConfigGeneration';
import {
  getDiscoveryChoice,
  resolveDiscoveredEntitiesXmlPath,
  resolveDiscoveredEntityDefsRoot,
  resolveDiscoveredTypesXmlPath
} from './workspaceDiscovery';
import {
  DefDocument,
  DefElementNode,
  getDirectChildElement,
  getDirectChildElements,
  getLineNumberAt,
  getDirectTextNodes,
  getScalarChildValue
} from './backend/defParser';

import {
  attachStructureSourceLines,
  extractCustomTypeAliasType,
  extractCustomTypeRawValue,
  getInnerXml,
  isTrueAttributeValue,
  normalizeXmlText,
  parseCustomTypeProperties,
  parseXmlDocument,
  parseCustomTypeStructure
} from './backend/definitionWorkspaceXml';
import { extractInlineFixedDictTypes } from './backend/inlineFixedDictTypes';
// The unified annotation-resolution base (pure-logic half) lives in pythonTypeStubs; here only the registry is passed; all calls
// happen inside function bodies; the module cycle (pythonTypeStubs→definitionWorkspace) is a lazy reference.
import {
  PYTHON_TYPE_STUB_FALLBACK,
  resolveAnnotationTypeWithReason,
  resolveArgTypeAnnotation,
  resolveCustomTypePropertyAnnotation,
  resolveFixedDictMember,
  type ResolvedAnnotationWithReason
} from './pythonTypeStubs';
import {
  extractRuntimeClassBinding,
  extractRuntimeDictValueBinding,
  type DictSubclassValueBinding,
  type RuntimeClassBinding
} from './backend/realFaceExtraction';
import { startLanguageServiceOperation } from './languageServiceMetrics';
import { readFileSyncUtf8Recorded } from './backend/fileReadMetrics';
import { getSemanticIndex } from './backend/semanticIndex';
import { normalizeFileIdentity } from './backend/pathIdentity';
import { readSharedFileSnapshot } from './sharedFileSnapshot';
import { resolveAssetsRootForWorkspace } from './scanRoots';
import {
  ENTITIES_XML_SECTION_CLIENT_SERVER,
  ENTITIES_XML_SECTION_SERVER_ONLY
} from './backend/entitiesXmlAnalysis';
// Single source of truth for path-template rendering (same source as the discovery chain workspaceDiscovery.resolveAgainstWorkspace)
import { renderPathTemplate } from './backend/workspacePath';

export type DefinitionCategory = 'type' | 'entity' | 'interface' | 'component';

export interface CustomTypePropertyInfo {
  name: string;
  typeName?: string;
  /**
   * Inline structure tree for property <Type> (same parser output as the type entry's structure):
   * inline ARRAY<of>X</of> element type is resolvable from it (2026-10-29 user reported pyi landing List[Any]);
   * a scalar property is a single node; undefined when there is no <Type>
   */
  typeStructure?: CustomTypeStructureNode;
  /** Raw text of <Default> (GEN-DEF-1c): PYTHON-family fields use it to refine literal types */
  defaultValue?: string;
  /** The row of the property label (1-based); T-05 original-definition navigation must not infer generated row numbers */
  line: number;
  /** The row of the <Type> label; inline types jump back independently from here */
  typeLine?: number;
}

export interface CustomTypeStructureChild {
  tag: string;
  value: CustomTypeStructureNode;
}

export interface CustomTypeStructureNode {
  name: string;
  rawValue: string;
  children: CustomTypeStructureChild[];
  /** The node's row in the original XML (1-based); synthesized nodes are null */
  line: number | null;
}

export interface CustomTypeInfo {
  name: string;
  filePath: string;
  line: number;
  /** The row of the implementedBy subtag; falls back to the type node row when there is no implementedBy */
  implementedByLine: number;
  startOffset: number;
  endOffset: number;
  aliasType: string;
  rawValue: string;
  structure: CustomTypeStructureNode;
  implementedBy?: string;
  properties: CustomTypePropertyInfo[];
  pythonFilePath?: string;
  /**
   * def inline FIXED_DICT synthesized entry marker (IDX-REL-004): the name is the flattened
   * identifier `<entity>_<property>` (the registry name is the annotation text, same-named as the TypedDict
   * class emitted by kbe_types.pyi), sourced from .def not types.xml; entries whose declaration name collides
   * yield the whole entry to the registry merge face, while the stub face still emits the class (TypedDict needs no implementation class).
   */
  synthetic?: boolean;
  /** def-side serialization metadata (IDX-REL-004): only synthesized entries carry it; the outer <Property> metadata flows through */
  flags?: string;
  /** Engine loadDefPropertys semantics: persistent only when the text is exactly "true" (not persistent by default) */
  persistent?: boolean;
  /** The engine only accepts the text "true" (case-insensitive); self-closing/empty/other values never count */
  identifier?: boolean;
}

export interface CustomTypeDeclarationInfo {
  name: string;
  filePath: string;
  line: number;
  implementedBy?: string;
}

export interface RegisteredEntityInfo {
  name: string;
  hasBaseDeclared: boolean;
  hasCellDeclared: boolean;
  hasClientDeclared: boolean;
  hasBase: boolean;
  hasCell: boolean;
  hasClient: boolean;
}

export interface DefinitionEntry {
  name: string;
  filePath: string;
  category: DefinitionCategory;
  exists: boolean;
  registered: boolean;
  line?: number;
  hasBaseDeclared?: boolean;
  hasCellDeclared?: boolean;
  hasClientDeclared?: boolean;
  hasBase?: boolean;
  hasCell?: boolean;
  hasClient?: boolean;
  aliasType?: string;
  rawValue?: string;
  typeStructure?: CustomTypeStructureNode;
  implementedBy?: string;
  pythonFilePath?: string;
  typeProperties?: CustomTypePropertyInfo[];
}

export interface DefinitionWorkspaceLayout {
  workspaceRoot: string;
  entityDefsRoot: string | null;
  entityScriptsRoot: string | null;
  interfacesRoot: string | null;
  componentsRoot: string | null;
  entitiesXmlPath: string | null;
  typesXmlPath: string | null;
  userTypeRoots: string[];
}

export interface EntityRuntimeFacet {
  enabled: boolean;
  declared: boolean;
  scriptExists: boolean;
  scriptPath: string | null;
  source: 'declared' | 'inferred' | 'disabled';
}

export interface EntityRuntimeProfile {
  base: EntityRuntimeFacet;
  cell: EntityRuntimeFacet;
  client: EntityRuntimeFacet;
  runtimeRoles: string[];
  runtimeLabel: string;
  visibilityLabel: string;
  registrationSummary: string;
  visibilitySummary: string;
}

export function getWorkspaceRootForDocument(
  document?: Pick<vscode.TextDocument, 'fileName'>
): string | null {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const contains = (root: string, file: string): boolean => {
    const relative = path.relative(root, file);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };
  if (document) {
    const folder = folders.find(item => contains(item.uri.fsPath, document.fileName));
    if (folder) {
      return folder.uri.fsPath;
    }
    // An explicitly configured assetsRoot may live outside its workspace
    // folder. Keep the owning workspace as the configuration/cache root.
    const assetOwner = folders.find(item => {
      const assetsRoot = resolveAssetsRootForWorkspace(item.uri.fsPath);
      return assetsRoot !== '' && assetsRoot !== item.uri.fsPath && contains(assetsRoot, document.fileName);
    });
    if (assetOwner) {
      return assetOwner.uri.fsPath;
    }
  }
  return folders[0]?.uri.fsPath ?? null;
}

// Parent/interface walks are synchronous. Recheck the filesystem on the next
// independent request, including after a failed walk. Never cache file contents here.
let activeLayouts: Map<string, DefinitionWorkspaceLayout> | undefined;
export function withDefinitionLayouts<T>(read: () => T): T {
  if (activeLayouts) { return read(); }
  activeLayouts = new Map();
  try { return read(); } finally { activeLayouts = undefined; }
}

export function getDefinitionWorkspaceLayout(workspaceRoot: string): DefinitionWorkspaceLayout {
  const current = activeLayouts?.get(workspaceRoot);
  if (current) { return current; }
  const layout = resolveDefinitionWorkspaceLayout(workspaceRoot);
  activeLayouts?.set(workspaceRoot, layout);
  return layout;
}

function resolveDefinitionWorkspaceLayout(workspaceRoot: string): DefinitionWorkspaceLayout {
  // KR-AUD-36 (IDX-12): layout resolution is cached keyed by rootConfigGeneration + layout
  // input-keyed cache — recomputing on the hover hot path (languageProviders etc.) every call requires existsSync over a whole string of candidates +
  // discovery fallback scans. The layout input (assetsBase) joins the key: an assetsRoot change isn't fed the old layout even without a
  // bump; resolution is an in-memory read that doesn't touch disk, so key-computation cost is negligible. bump (assetsRoot/
  // root-set/profile change points) overrides the discovery fallback memory and the on-disk directory face.
  // Layout no longer reads the entityDefsPath/entitiesXmlPath config items (2026-11-23 user order: fixed directories
  // get no standalone config item, computed from assetsRoot; engine rule entitydef.cpp:159/176
  // fixes {assets}/scripts/entity_defs and {assets}/scripts/entities.xml). Layout base =
  // the active assetsRoot (same resolution rule as the discovery chain), falling back to the workspace root (demo layout) on a miss.
  const layoutGeneration = getRootConfigGeneration();
  const assetsBase = resolveAssetsRootForWorkspace(workspaceRoot) || workspaceRoot;
  const layoutCacheKey = `${workspaceRoot}\n${layoutGeneration}\n${assetsBase}`;
  const cached = layoutCache.get(layoutCacheKey);
  if (cached && layoutCacheProbeValid(workspaceRoot, cached)) {
    return cached.layout;
  }
  const entityDefsCandidates = buildWorkspaceCandidates(
    assetsBase,
    'scripts/entity_defs',
    [
      'entity_defs',
      'scripts/entity_defs',
      'assets/scripts/entity_defs',
      // The fixed style produced by official newassets (kbcmd --newassets)
      'server_assets/scripts/entity_defs'
    ]
  );
  // Unreachable (batch-64 verdict): the candidate list is generated by buildWorkspaceCandidates, whose first item is
  // resolveWorkspacePath(root, config path) — the minimal result of a relative path through path.join is
  // '.', always non-empty, so candidates[0] is always true and entityDefsRoot/entityScriptsRoot are always
  // non-empty strings (batch 62 already declared the `!layout.entityDefsRoot` guard unreachable on this same fact).
  // All null arms in this file depending on those two (the null/'' arms of the ternaries below) are likewise unreachable.
  /* istanbul ignore start */
  const preferredEntityDefsRoot = entityDefsCandidates[0] || null;
  /* istanbul ignore stop */
  let entityDefsRoot = findExistingPath(entityDefsCandidates) || preferredEntityDefsRoot;
  // Batch-125 auto-discovery: when all convention candidates miss, use a bounded deep-scan fallback; the remembered selection among multiple candidates takes priority
  if (!entityDefsRoot || !fs.existsSync(entityDefsRoot)) {
    entityDefsRoot = getDiscoveryChoice(workspaceRoot, 'entityDefs')
      || resolveDiscoveredEntityDefsRoot(workspaceRoot)
      || entityDefsRoot;
  }
  // Unreachable (batch-64 verdict): entityDefsRoot is always a non-empty string — the first candidate is always true,
  // each discovery-fallback arm either hits or keeps the original value; the null arms follow the same interval reasoning as above.
  /* istanbul ignore start */
  const entityScriptsRoot = entityDefsRoot ? getDirectoryPath(entityDefsRoot) : null;
  /* istanbul ignore stop */

  const entitiesXmlCandidates = uniquePaths([
    // Unreachable (batch-64 verdict): entityScriptsRoot is always a non-empty string, see the interval reasoning above.
    /* istanbul ignore start */
    entityScriptsRoot ? joinWorkspacePath(entityScriptsRoot, 'entities.xml') : '',
    /* istanbul ignore stop */
    ...buildWorkspaceCandidates(
      assetsBase,
      'scripts/entities.xml',
      [
        'entities.xml',
        'scripts/entities.xml',
        'assets/scripts/entities.xml',
        'server_assets/scripts/entities.xml'
      ]
    )
  ]);

  const typesXmlCandidates = uniquePaths([
    // Unreachable (batch-64 verdict): entityDefsRoot is always a non-empty string, see the interval reasoning above.
    /* istanbul ignore start */
    entityDefsRoot ? joinWorkspacePath(entityDefsRoot, 'types.xml') : '',
    /* istanbul ignore stop */
    ...buildWorkspaceCandidates(
      assetsBase,
      'scripts/entity_defs/types.xml',
      [
        'types.xml',
        'entity_defs/types.xml',
        'scripts/entity_defs/types.xml',
        'assets/scripts/entity_defs/types.xml',
        'server_assets/scripts/entity_defs/types.xml',
        'scripts/types.xml',
        'assets/scripts/types.xml'
      ]
    )
  ]);

  const userTypeRoots = uniquePaths([
    // Unreachable (batch-64 verdict): entityScriptsRoot is always a non-empty string, see the interval reasoning above.
    /* istanbul ignore start */
    entityScriptsRoot ? joinWorkspacePath(entityScriptsRoot, 'user_type') : '',
    /* istanbul ignore stop */
    joinWorkspacePath(assetsBase, 'user_type'),
    joinWorkspacePath(assetsBase, 'scripts/user_type'),
    joinWorkspacePath(assetsBase, 'assets/scripts/user_type')
  ]);

  const layout: DefinitionWorkspaceLayout = {
    workspaceRoot,
    entityDefsRoot,
    entityScriptsRoot,
    // Unreachable (batch-64 verdict): entityDefsRoot is always a non-empty string, see the interval reasoning above.
    /* istanbul ignore start */
    interfacesRoot: entityDefsRoot ? joinWorkspacePath(entityDefsRoot, 'interfaces') : null,
    componentsRoot: entityDefsRoot ? joinWorkspacePath(entityDefsRoot, 'components') : null,
    /* istanbul ignore stop */
    // Batch-125 auto-discovery: when all convention candidates miss, use a deep-scan fallback (entities.xml prefers
    // the entity-definitions directory's same-parent directory; types.xml prefers below the definitions directory)
    entitiesXmlPath: findExistingPath(entitiesXmlCandidates)
      || getDiscoveryChoice(workspaceRoot, 'entitiesXml')
      || resolveDiscoveredEntitiesXmlPath(workspaceRoot),
    typesXmlPath: findExistingPath(typesXmlCandidates)
      || getDiscoveryChoice(workspaceRoot, 'typesXml')
      || resolveDiscoveredTypesXmlPath(workspaceRoot),
    userTypeRoots
  };
  // KR-AUD-36 (audit round P1/P2 second closure): the hit probe records the "world state at build time" —
  // an existence snapshot of the full candidate lists of the three faces (any candidate being created/deleted can change the priority-order pick;
  // probing only the first item isn't enough: a high-priority non-first candidate appearing later should also trigger recompute) + the three-face discovery selection
  // memory. On a hit, re-verify each one; any flip triggers recompute.
  const probePaths = uniquePaths(
    [
      ...entityDefsCandidates,
      ...entitiesXmlCandidates,
      ...typesXmlCandidates,
      // Third-round closure: resolved paths also enter the probe — a deep-scan-selected path not in the candidate list
      // (no discovery memory) being deleted must trigger recompute through its flip; candidate probes don't change,
      layout.entityDefsRoot,
      layout.entitiesXmlPath,
      layout.typesXmlPath
    ].filter((p): p is string => Boolean(p))
  );
  layoutCache.set(layoutCacheKey, {
    generation: layoutGeneration,
    layout,
    probes: probePaths.map(p => ({ path: p, existed: fs.existsSync(p) })),
    choices: {
      entityDefs: getDiscoveryChoice(workspaceRoot, 'entityDefs'),
      entitiesXml: getDiscoveryChoice(workspaceRoot, 'entitiesXml'),
      typesXml: getDiscoveryChoice(workspaceRoot, 'typesXml')
    }
  });
  // P2: one slot per generation — writing a new entry prunes the rest (including same-generation other config-shape keys). Config A/B
  // toggling back and forth is bounded by "keep only the newest key per generation": one recompute per switch, Map size always ≤1.
  pruneLayoutCache(layoutCacheKey);
  return layout;
}

/** KR-AUD-36 layout cache entry: build-time snapshot + hit re-verification probe */
interface DefinitionLayoutCacheEntry {
  generation: number;
  layout: DefinitionWorkspaceLayout;
  /** Existence snapshot of the full candidate lists of the three faces at build time (for hit re-verification) */
  probes: Array<{ path: string; existed: boolean }>;
  /** The three faces' discovery-selection memory at build time (compared on hit; learning a new selection triggers recompute) */
  choices: Record<'entityDefs' | 'entitiesXml' | 'typesXml', string | null>;
}

/** KR-AUD-36 layout cache: one slot per generation (only the newest key kept); stale cross-generation entries pruned on write */
const layoutCache = new Map<string, DefinitionLayoutCacheEntry>();

/**
 * Hit re-verification: reuse only when all candidate probes' existence matches build time and the three faces' discovery-selection
 * memory is unchanged. Cost = existsSync over the full candidate lists (same order as findExistingPath, saving the deep-scan
 * fallback and duplicate-candidate normalization) + discovery-selection memory reads (1 stat each when present).
 */
function layoutCacheProbeValid(workspaceRoot: string, cached: DefinitionLayoutCacheEntry): boolean {
  for (const probe of cached.probes) {
    if (fs.existsSync(probe.path) !== probe.existed) {
      return false;
    }
  }
  return (Object.keys(cached.choices) as Array<keyof DefinitionLayoutCacheEntry['choices']>)
    .every(key => getDiscoveryChoice(workspaceRoot, key) === cached.choices[key]);
}

/** Prune the other entries when writing a new one (stale cross-generation ones + same-generation other config-shape keys), one slot per generation */
function pruneLayoutCache(keepKey: string): void {
  for (const key of layoutCache.keys()) {
    if (key !== keepKey) {
      layoutCache.delete(key);
    }
  }
}

/** Test face: clear the layout cache (generation reset is handled by resetRootConfigGenerationForTests) */
export function resetDefinitionLayoutCacheForTests(): void {
  layoutCache.clear();
}

/** Test face: current cache entry count (evidence face that cross-generation pruning doesn't leak) */
export function layoutCacheSizeForTests(): number {
  return layoutCache.size;
}

export function getRegisteredEntities(workspaceRoot: string): RegisteredEntityInfo[] {
  const layout = getDefinitionWorkspaceLayout(workspaceRoot);
  const content = layout.entitiesXmlPath ? readTextFile(layout.entitiesXmlPath) : null;
  if (!content) {
    return [];
  }

  const document = parseXmlDocument(content);
  if (!document?.root) {
    return [];
  }

  const entities: RegisteredEntityInfo[] = [];
  const seenNames = new Set<string>();

  // C-13 (V-07·d): flattened + sectioned dual-rule registration face. Sectioning is the BigWorld entities.xml semantics
  // (evidence: the fork cuihairu/kbengine 2.5.10 engine source kbe/src full tree has no section names — the engine
  // would open <name>.def and fail treating the section container as an entity name; the mapping basis is the fork study notes
  // docs/zh/study/05-entitydef-and-entity-definition.md:183-192):
  // ClientServerEntities → hasClient=true;ServerOnlyEntities → hasClient=false
  // (grouping is the final verdict); hasBase/hasCell section formats don't declare it and are still reported per "missing attribute = false",
  // real domain placement is judged by the cell/ and base/ script directories; no truth is fabricated here.
  // Same-name duplicates share the rule with the engine's registerNewScriptDefModule: keep the first in document order.
  const pushEntry = (entryNode: DefElementNode, sectionClient: boolean | null) => {
    const name = entryNode.name;
    if (name === 'root' || seenNames.has(name)) {
      return;
    }
    const attributes = entryNode.attributes;
    const sectionDeclaresClient = sectionClient !== null;
    entities.push({
      name,
      hasBaseDeclared: Object.prototype.hasOwnProperty.call(attributes, 'hasBase'),
      hasCellDeclared: Object.prototype.hasOwnProperty.call(attributes, 'hasCell'),
      hasClientDeclared: sectionDeclaresClient
        || Object.prototype.hasOwnProperty.call(attributes, 'hasClient'),
      hasBase: isTrueAttributeValue(attributes.hasBase),
      hasCell: isTrueAttributeValue(attributes.hasCell),
      hasClient: sectionDeclaresClient
        ? sectionClient
        : isTrueAttributeValue(attributes.hasClient)
    });
    seenNames.add(name);
  };

  for (const childNode of getDirectChildElements(document.root)) {
    if (childNode.name === ENTITIES_XML_SECTION_CLIENT_SERVER) {
      for (const entryNode of getDirectChildElements(childNode)) {
        pushEntry(entryNode, true);
      }
      continue;
    }
    if (childNode.name === ENTITIES_XML_SECTION_SERVER_ONLY) {
      for (const entryNode of getDirectChildElements(childNode)) {
        pushEntry(entryNode, false);
      }
      continue;
    }
    pushEntry(childNode, null);
  }

  return entities;
}

/**
 * KSEM-STRUCT-08: unified same-name type dedupe rule (the engine's datatypes.cpp addDataType errors on duplicate names
 * and rejects registration): types.xml registers first, alias.xml arrives later, a same-name later arrival is voided entirely; within
 * the same kind, first seen in document order wins. Registry extraction (getCustomTypeInfos), stub emission
 * (buildPythonTypeStubPlan) and the interaction resolution chain (buildResolutionContext) share it three-way,
 * guaranteeing stubs and editor results agree under the same semantic snapshot — no longer one each from two same-name sources.
 */
export interface CustomTypesDedupeResult {
  /** Kept entries (canonical order: alias.xml later, then name order) */
  kept: CustomTypeInfo[];
  /** Voided same-name later arrivals (encounter order; the winner is found by same-name lookup inside kept) */
  duplicates: CustomTypeInfo[];
}

export function dedupeCustomTypesByName(
  customTypes: readonly CustomTypeInfo[]
): CustomTypesDedupeResult {
  const ordered = [...customTypes].sort((left, right) => {
    const leftAlias = left.filePath.endsWith('alias.xml') ? 1 : 0;
    const rightAlias = right.filePath.endsWith('alias.xml') ? 1 : 0;
    return leftAlias - rightAlias || left.name.localeCompare(right.name);
  });
  const keptByName = new Map<string, CustomTypeInfo>();
  const duplicates: CustomTypeInfo[] = [];
  for (const info of ordered) {
    if (keptByName.has(info.name)) {
      duplicates.push(info);
      continue;
    }
    keptByName.set(info.name, info);
  }
  return { kept: ordered.filter(info => keptByName.get(info.name) === info), duplicates };
}

export function getCustomTypeInfos(workspaceRoot: string): CustomTypeInfo[] {
  const layout = getDefinitionWorkspaceLayout(workspaceRoot);
  const types = getTypesXmlCustomTypeInfos(workspaceRoot, layout);
  // Independent switch for alias.xml type discovery (user order 2026-10-21): kbengine.types.aliasDiscovery
  // =false falls back to the old rule recognizing only types.xml (alias types yield wholesale; the existing diagnostic chain isn't deleted).
  const aliasDiscoveryEnabled = vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('types.aliasDiscovery', ALIAS_DISCOVERY_ENABLED_DEFAULT);
  const aliases = aliasDiscoveryEnabled ? getAliasXmlCustomTypeInfos(workspaceRoot) : [];
  // IDX-REL-004: def inline FIXED_DICT synthesized entries enter the unified registry. The synthesized name is a flattened
  // identifier (`<entity>_<property>`), in the same name space as declaration names — synthesized entries
  // colliding with a declaration name honestly yield the whole entry (declaration type wins; the engine's addDataType registers-first-wins follows the same rule),
  // the dedupe rule unchanged.
  const inline = filterSyntheticNameCollisions(
    getInlineFixedDictTypeInfos(layout),
    [...types, ...aliases]
  );
  // KSEM-STRUCT-08: extraction-layer single-point dedupe (addDataType first-seen-wins rule) — interaction snapshot /
  // stub emission / contract scan same-source consistent; kept is already in name order.
  return dedupeCustomTypesByName([...types, ...aliases, ...inline]).kept;
}

/**
 * IDX-REL-004: synthesized inline FD entries honestly yield on collision with a declaration name (declaration type wins).
 * The synthesized name is a flattened identifier sharing the declaration name space; on collision the synthesized entry is
 * discarded rather than shadow-overridden (engine addDataType registers-first-wins same rule), def property annotations honestly fall back.
 */
export function filterSyntheticNameCollisions(
  synthetic: readonly CustomTypeInfo[],
  declared: readonly CustomTypeInfo[]
): CustomTypeInfo[] {
  const declaredNames = new Set(declared.map(info => info.name));
  return synthetic.filter(info => !declaredNames.has(info.name));
}

/** kbengine.types.inlineFixedDict default (user order 2026-10-21: new features ship a switch) */
export const INLINE_FIXED_DICT_ENABLED_DEFAULT = true;

/**
 * def inline FIXED_DICT synthesized entries (IDX-REL-004): synchronously enumerate *.def under entity_defs and
 * extract per file (parseDefDocument has a content cache, repeat parsing is cheap). Enumeration
 * failure honestly returns an empty table, no guessing. kbengine.types.inlineFixedDict=false → empty table
 * (no synthesized entries in the registry, annotations honestly fall back to the old Any rule; the stub face correspondingly has no synthesized class).
 */
function getInlineFixedDictTypeInfos(layout: DefinitionWorkspaceLayout): CustomTypeInfo[] {
  const enabled = vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('types.inlineFixedDict', INLINE_FIXED_DICT_ENABLED_DEFAULT);
  if (!enabled) {
    return [];
  }
  const defsRoot = layout.entityDefsRoot;
  if (!defsRoot) {
    return [];
  }
  const entries: CustomTypeInfo[] = [];
  let files: string[] = [];
  try {
    files = fs.readdirSync(defsRoot).filter(name => name.toLowerCase().endsWith('.def'));
  } catch {
    return [];
  }
  for (const name of files) {
    const filePath = path.join(defsRoot, name);
    let text: string;
    try {
      // Reuse the stat-validated raw-text cache populated during discovery.
      text = readFileSyncUtf8Recorded(filePath);
    } catch {
      continue;
    }
    // Only possible inline definitions need an XML tree. Escape sequences
    // and mixed content must still go through the parser.
    if (!text.includes('FIXED_DICT') && !text.includes('&') && !text.includes('<!')) continue;
    const entity = name.replace(/\.def$/i, '');
    entries.push(...extractInlineFixedDictTypes(text, entity, filePath));
  }
  return entries;
}

/**
 * A FIXED_DICT whose implementedBy picker/serializer is proven to return a dict subclass:
 * the engine's wire `values: ARRAY[ITEM_INFO]` is converted in memory to `uuid -> ITEM_INFO`.
 * The wire TypedDict shape must never be used for `.get()`/`.items()` on the runtime object.
 */
interface RuntimeDictType {
  annotation: string;
  keyAnnotation: string;
  valueAnnotation: string;
  elementType: CustomTypeInfo;
  binding: DictSubclassValueBinding;
}

function runtimeDictTypeOf(
  typeName: string,
  entries: readonly CustomTypeInfo[]
): RuntimeDictType | null {
  const trimmed = typeName.trim();
  const info = entries.find(item => item.name === trimmed);
  if (!info?.implementedBy || !info.pythonFilePath) { return null; }
  const binding = extractRuntimeDictValueBinding(
    readWorkspaceTextFile(info.pythonFilePath),
    info.implementedBy
  );
  if (!binding) { return null; }
  const wireProperty = info.properties.find(property => property.name === binding.wireField);
  const wireShape = wireProperty?.typeStructure;
  if (!wireProperty) { return null; }
  const wireAnnotation = resolveCustomTypePropertyAnnotation(wireProperty, entries);
  const rawElement = wireShape?.name === 'ARRAY'
    ? wireShape.children.find(child => child.tag === 'of')?.value.name.trim()
    : /^FixedArray\[([A-Za-z_]\w*)\]$/.exec(wireAnnotation)?.[1];
  if (!rawElement) { return null; }
  const elementName = resolveAnnotationTypeWithReason(rawElement, entries).annotation;
  const elementType = entries.find(item => item.name === elementName);
  if (!elementType || elementType.aliasType !== 'FIXED_DICT') { return null; }
  const keyProperty = elementType.properties.find(property => property.name === binding.keyField);
  if (!keyProperty?.typeName) { return null; }
  const keyAnnotation = resolveAnnotationTypeWithReason(keyProperty.typeName, entries).annotation;
  const valueAnnotation = resolveAnnotationTypeWithReason(elementName, entries).annotation;
  if (keyAnnotation === PYTHON_TYPE_STUB_FALLBACK || valueAnnotation === PYTHON_TYPE_STUB_FALLBACK) {
    return null;
  }
  return {
    annotation: `Dict[${keyAnnotation}, ${valueAnnotation}]`,
    keyAnnotation,
    valueAnnotation,
    elementType,
    binding
  };
}

/** Entity stub face shares the exact runtime-dict derivation used by hover/inlay. */
export function runtimeDictAnnotationForTypeName(
  typeName: string | undefined,
  entries: readonly CustomTypeInfo[]
): string | null {
  return typeName ? runtimeDictTypeOf(typeName, entries)?.annotation ?? null : null;
}

/**
 * Python-facing display annotation. XML `<Type>` names describe the wire/storage form; when an
 * implementedBy chain proves a concrete runtime class, code hover/inlay must show that class instead.
 */
export function runtimeClassDisplayAnnotationForTypeName(
  workspaceRoot: string,
  typeName: string | undefined
): string | null {
  if (!workspaceRoot || !typeName) { return null; }
  return findRuntimeClassDefinitionForCustomType(workspaceRoot, typeName)?.runtimeClass ?? null;
}

/** Runtime dict member face: dict methods and element fields come from the memory shape, not XML wire fields. */
export function resolveRuntimeDictMember(
  typeName: string,
  member: string,
  isCall: boolean,
  entries: readonly CustomTypeInfo[]
): string | null {
  const runtime = runtimeDictTypeOf(typeName, entries);
  if (!runtime) { return null; }
  if (!isCall) { return null; }
  const value = runtimeClassReferenceOf(runtime.elementType)?.runtimeClass ?? runtime.valueAnnotation;
  switch (member) {
    case 'get': return `${value} | None`;
    case 'items': return `ItemsView[${runtime.keyAnnotation}, ${value}]`;
    case 'keys': return `KeysView[${runtime.keyAnnotation}]`;
    case 'values': return `ValuesView[${value}]`;
    default: return null;
  }
}

/**
 * Type registry snapshot (PR4 A4-3, carried uniformly by the semantic index): build products are stored in the
 * semanticIndex snapshot store (key = normalized root path + aliasDiscovery toggle), queries are
 * purely in-memory — per-call statSync fingerprinting is abolished. Rebuilds are driven only by update events:
 * EntityMappingManager's types.xml/alias.xml watcher, on change, calls
 * notifySemanticFilesChanged to precisely void snapshots depending on that file; only on a snapshot miss (first /
 * voided by an event) does it read disk and rebuild once.
 */
export function resolveEntityAnnotationType(workspaceRoot: string, raw: string): string {
  return resolveEntityAnnotationTypeWithReason(workspaceRoot, raw).annotation;
}

/**
 * Same snapshot rule as resolveEntityAnnotationType, additionally exposing the honest reason for falling to Any
 * (TYP-ARRAY (4): cycle/missing/empty pointer → Any + reason, no fabrication). Non-Any results always have a
 * null reason; pure string annotations take .annotation verbatim-identical to the old function.
 */
export function resolveEntityAnnotationTypeWithReason(
  workspaceRoot: string,
  raw: string
): ResolvedAnnotationWithReason {
  // PR1 instrumentation: type-registry-query (high-frequency type annotation queries). From PR4 on there is no fingerprint
  // sub-phase; registry-build only happens on a snapshot miss (first / after event voiding).
  const metrics = startLanguageServiceOperation('type-registry-query', { fileKind: 'types' });
  try {
    if (!workspaceRoot) {
      // With no workspace context only built-in direct lookup and engine aliases remain; custom types are out of the question
      const builtinResolved = resolveAnnotationTypeWithReason(raw, []);
      metrics.countCacheHit();
      metrics.end('ok');
      return builtinResolved;
    }
    const aliasDiscoveryEnabled = vscode.workspace
      .getConfiguration('kbengine')
      .get<boolean>('types.aliasDiscovery', ALIAS_DISCOVERY_ENABLED_DEFAULT);
    let snapshot = getSemanticIndex()
      .getTypeRegistrySnapshot<CustomTypeInfo>(workspaceRoot, aliasDiscoveryEnabled);
    // IDE-SNP-004: a dirty types.xml version of an open document advancing → the old snapshot expires; rebuild only this root's registry
    // (other roots' / other dependencies' snapshots untouched); invalidation of unopened files is still driven by watcher events,
    // the query path never stats disk per query.
    const dependencies = snapshot?.sourceVersions ? snapshot.dependencies : getTypeRegistryDependencyPaths(workspaceRoot);
    const openVersions = collectOpenDocumentVersions(dependencies);
    if (snapshot && registrySnapshotStale(snapshot, openVersions)) {
      snapshot = undefined;
    }
    if (!snapshot) {
      metrics.countCacheMiss();
      const stopRegistryBuild = metrics.startSubPhase('registry-build');
      const customTypes = getCustomTypeInfos(workspaceRoot);
      stopRegistryBuild();
      snapshot = getSemanticIndex().storeTypeRegistrySnapshot(
        workspaceRoot,
        aliasDiscoveryEnabled,
        customTypes,
        dependencies,
        openVersions
      );
    } else {
      metrics.countCacheHit();
    }
    const resolved = resolveAnnotationTypeWithReason(raw, snapshot.entries);
    // A wire FIXED_DICT with a proven dict-subclass serializer lives in memory as Dict[K, V];
    // every Python-side consumer (hover, inlay, generated entity stub) must see that runtime shape.
    const runtime = runtimeDictTypeOf(resolved.annotation, snapshot.entries);
    if (runtime) {
      metrics.end('ok');
      return { annotation: runtime.annotation, reason: null };
    }
    metrics.end('ok');
    return resolved;
  } catch (error) {
    metrics.end('error');
    throw error;
  }
}

/**
 * The registry face of the custom-type snapshot used by resolveEntityAnnotationTypeWithReason,
 * without a workspaceRoot -> an empty registry (builtin direct lookup only). This gives
 * resolveEntityArgTypeWithReason a pure fallback path with no workspace context.
 */
function emptyRegistrySnapshot(): readonly CustomTypeInfo[] {
  return [];
}

/**
 * def <Arg> raw-text face (ARRAY-ARG-INLAY): raw `<Arg>` text -> Python annotation through the
 * same registry/alias chain as resolveEntityAnnotationType, with the ARRAY container recognized
 * on the raw text (`ARRAY <of>UINT8</of>` -> `FixedArray[int]`). The inlay faces consumed raw
 * <Arg> text as a bare type name before, and an inline ARRAY <of> chain was lost on the text ->
 * the slot fell to Any and emitted nothing; this entry restores the element type through the
 * same resolution chain. The honest-fallback rule is unchanged: a broken chain still lands on
 * Any (the caller skips the slot).
 */
export function resolveEntityArgType(
  workspaceRoot: string,
  raw: string
): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return PYTHON_TYPE_STUB_FALLBACK;
  }
  if (!/^ARRAY\b/i.test(trimmed.replace(/\s+/g, ' '))) {
    // Non-ARRAY raw text is the exact old chain (no behavior change for existing faces)
    return resolveEntityAnnotationType(workspaceRoot, raw);
  }
  if (!workspaceRoot) {
    return resolveArgTypeAnnotation(raw, emptyRegistrySnapshot());
  }
  const metrics = startLanguageServiceOperation('type-registry-query', { fileKind: 'types' });
  try {
    const aliasDiscoveryEnabled = vscode.workspace
      .getConfiguration('kbengine')
      .get<boolean>('types.aliasDiscovery', ALIAS_DISCOVERY_ENABLED_DEFAULT);
    let snapshot = getSemanticIndex()
      .getTypeRegistrySnapshot<CustomTypeInfo>(workspaceRoot, aliasDiscoveryEnabled);
    const dependencies = snapshot?.sourceVersions ? snapshot.dependencies : getTypeRegistryDependencyPaths(workspaceRoot);
    const openVersions = collectOpenDocumentVersions(dependencies);
    if (snapshot && registrySnapshotStale(snapshot, openVersions)) {
      snapshot = undefined;
    }
    if (!snapshot) {
      const customTypes = getCustomTypeInfos(workspaceRoot);
      snapshot = getSemanticIndex().storeTypeRegistrySnapshot(
        workspaceRoot,
        aliasDiscoveryEnabled,
        customTypes,
        dependencies,
        openVersions
      );
    }
    const resolved = resolveArgTypeAnnotation(raw, snapshot.entries);
    metrics.end('ok');
    return resolved;
  } catch (error) {
    metrics.end('error');
    throw error;
  }
}

/**
 * This root's CustomTypeInfo registry snapshot (KSEM-STRUCT-02): the same snapshot rule as
 * resolveEntityAnnotationType (semantic index cache, precisely voided on open-document advance), for faces
 * like the subscript chain (fixedDictSubscript) that need the whole registry to take directly; no scoring sub-phase (the scoring face still
 * belongs to type-registry-query single-rule). No-root context returns an empty table (built-in faces are the consumer's business).
 */
export function getEntityCustomTypesSnapshot(workspaceRoot: string): readonly CustomTypeInfo[] {
  if (!workspaceRoot) {
    return [];
  }
  const aliasDiscoveryEnabled = vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('types.aliasDiscovery', ALIAS_DISCOVERY_ENABLED_DEFAULT);
  let snapshot = getSemanticIndex()
    .getTypeRegistrySnapshot<CustomTypeInfo>(workspaceRoot, aliasDiscoveryEnabled);
  const dependencies = snapshot?.sourceVersions ? snapshot.dependencies : getTypeRegistryDependencyPaths(workspaceRoot);
  const openVersions = collectOpenDocumentVersions(dependencies);
  if (snapshot && registrySnapshotStale(snapshot, openVersions)) {
    snapshot = undefined;
  }
  if (!snapshot) {
    snapshot = getSemanticIndex().storeTypeRegistrySnapshot(
      workspaceRoot,
      aliasDiscoveryEnabled,
      getCustomTypeInfos(workspaceRoot),
      dependencies,
      openVersions
    );
  }
  return snapshot.entries;
}

/**
 * FIXED_DICT sub-member resolution entry (2026-10-30 user order): self.<FIXED_DICT property>.<field
 * or dict method> drills into the types.xml type structure. When the root type name is FIXED_DICT and the member hits a field
 * (values etc.) or a dict method (items/keys/values/get), return the Python annotation; otherwise
 * null (no takeover, the caller falls back to the root annotation). The snapshot rule is same-source with
 * resolveEntityAnnotationType (getEntityCustomTypesSnapshot, the same extraction).
 */
export function resolveEntityFixedDictMember(
  workspaceRoot: string,
  rootTypeName: string,
  member: string,
  isCall: boolean
): string | null {
  if (!workspaceRoot) {
    return null;
  }
  const entries = getEntityCustomTypesSnapshot(workspaceRoot);
  const type = entries.find(entry => entry.name === rootTypeName.trim());
  if (type && runtimeClassReferenceOf(type)) {
    return resolveRuntimeDictMember(rootTypeName, member, isCall, entries);
  }
  const hit = resolveFixedDictMember(rootTypeName, member, isCall, entries);
  return hit ? hit.annotation : null;
}

/** Snapshot dependency files (types.xml + alias.xml actual paths; invalidation notifications are precisely judged against this) */
function getTypeRegistryDependencyPaths(workspaceRoot: string): string[] {
  const layout = getDefinitionWorkspaceLayout(workspaceRoot);
  const dependencies = new Set<string>();
  if (layout.typesXmlPath) {
    dependencies.add(layout.typesXmlPath);
  }
  dependencies.add(joinWorkspacePath(workspaceRoot, 'scripts', 'entity_defs', 'alias.xml'));
  // IDX-REL-004: inline FIXED_DICT synthesized entries come from entity_defs/*.def → def files
  // are also registry dependencies (the watcher's .def routing arm precisely voids this snapshot on that basis).
  const defsRoot = layout.entityDefsRoot;
  if (defsRoot) {
    try {
      for (const name of fs.readdirSync(defsRoot)) {
        if (name.toLowerCase().endsWith('.def')) {
          dependencies.add(path.join(defsRoot, name));
        }
      }
    } catch {
      // Enumeration failure follows the same rule as the extraction face: the dependency set is honestly missing, no guessing
    }
  }
  return [...dependencies];
}

// A registry snapshot owns its immutable dependency list. A completion can
// resolve hundreds of arguments without enumerating entity_defs for each one.
const registryDependencySets = new WeakMap<readonly string[], Set<string>>();

/** IDE-SNP-004: dependency files currently having an open document → their edit sequence number (others missing keys) */
function collectOpenDocumentVersions(
  dependencies: readonly string[]
): Record<string, number | undefined> {
  let wanted = registryDependencySets.get(dependencies);
  if (!wanted) {
    wanted = new Set(dependencies.map(normalizeFileIdentity));
    registryDependencySets.set(dependencies, wanted);
  }
  const versions: Record<string, number | undefined> = {};
  for (const document of vscode.workspace.textDocuments) {
    const identity = normalizeFileIdentity(document.uri.fsPath);
    if (wanted.has(identity)) {
      versions[identity] = typeof document.version === 'number' && Number.isFinite(document.version)
        ? document.version
        : undefined;
    }
  }
  return versions;
}

/**
 * IDE-SNP-004: snapshot expiry decision — if the "version open now" and the "version recorded at build time"
 * differ in any way it is expired: opened with version advanced (dirty edit), or opened at build time and now closed (dirty build,
 * buffer no longer visible) both require a rebuild. Dependencies open on neither side (missing key) aren't checked; left to watcher events.
 */
function registrySnapshotStale(
  snapshot: { dependencies: readonly string[]; sourceVersions?: Readonly<Record<string, number | undefined>> },
  openVersions: Readonly<Record<string, number | undefined>>
): boolean {
  if (!snapshot.sourceVersions) {
    // Old snapshot recorded no version: a dependency with an open document is treated as expired (the build may have read disk)
    return Object.keys(openVersions).length > 0;
  }
  const deps = new Set([...Object.keys(openVersions), ...Object.keys(snapshot.sourceVersions)]);
  for (const dep of deps) {
    if (snapshot.sourceVersions[dep] !== openVersions[dep]) {
      return true;
    }
  }
  return false;
}

function getTypesXmlCustomTypeInfos(workspaceRoot: string, layout: DefinitionWorkspaceLayout): CustomTypeInfo[] {
  const snapshot = getTypesXmlSnapshot(workspaceRoot, layout);
  if (!snapshot) {
    return [];
  }

  return snapshot.typeNodes
    .map(typeNode => buildCustomTypeInfo(snapshot.document, snapshot.layout, typeNode));
}

/**
 * BigWorld/old-style alias discovery. The engine reads
 * scripts/entity_defs/alias.xml in DataType::initAliases (data_type.cpp:336)
 * and resolves each child's textual target through DataType::buildDataType
 * (data_type.cpp:247-261). Reusing CustomTypeInfo lets alias.xml share the
 * existing recursive and cycle-safe Python annotation resolver.
 */
function getAliasXmlCustomTypeInfos(workspaceRoot: string): CustomTypeInfo[] {
  const aliasPath = joinWorkspacePath(workspaceRoot, 'scripts', 'entity_defs', 'alias.xml');
  const content = readAliasXml(aliasPath);
  if (!content) {
    return [];
  }
  const document = parseXmlDocument(content);
  if (!document?.root) {
    return [];
  }
  return getDirectChildElements(document.root)
    .map(node => buildAliasXmlCustomTypeInfo(document, aliasPath, node))
    .filter((info): info is CustomTypeInfo => info !== null);
}

function readAliasXml(aliasPath: string): string | null {
  try {
    const value = readFileSyncUtf8Recorded(aliasPath);
    return value;
  } catch {
    return null;
  }
}

function buildAliasXmlCustomTypeInfo(
  document: DefDocument,
  filePath: string,
  aliasNode: DefElementNode
): CustomTypeInfo | null {
  const typeNode = getDirectChildElement(aliasNode, 'Type');
  const childNode = typeNode ?? getDirectChildElements(aliasNode).find(node => node.name !== 'Type');
  if (!childNode && getDirectTextNodes(aliasNode).every(node => node.text.trim().length === 0)) {
    return null;
  }
  const aliasType = childNode
    ? (childNode.name === 'Type'
      ? (getDirectTextNodes(childNode).map(node => node.text.trim()).find(Boolean) || 'ALIAS')
      : childNode.name)
    : (getDirectTextNodes(aliasNode).map(node => node.text.trim()).find(Boolean) || 'ALIAS');
  const structureNode = childNode?.name === 'Type' ? childNode : aliasNode;
  return {
    name: aliasNode.name,
    filePath,
    line: getLineNumberAt(document, aliasNode.tagStart),
    implementedByLine: getLineNumberAt(document, aliasNode.tagStart),
    startOffset: aliasNode.tagStart,
    endOffset: aliasNode.closeTagEnd,
    aliasType,
    rawValue: `<Type>${aliasType}</Type>`,
    structure: parseAliasXmlStructure(structureNode),
    properties: [],
    pythonFilePath: undefined
  };
}

function parseAliasXmlStructure(node: DefElementNode): CustomTypeStructureNode {
  const normalizedRawValue = normalizeXmlText(getInnerXml(node));
  const directText = getDirectTextNodes(node).map(text => text.text.trim()).find(Boolean);
  return {
    name: node.name !== 'Type' && directText ? directText : node.name,
    rawValue: normalizedRawValue || 'ALIAS',
    line: getLineNumberAt(node.document, node.tagStart),
    children: getDirectChildElements(node).map(child => ({
      tag: child.name,
      value: parseAliasXmlStructure(child)
    }))
  };
}

export function getRegisteredCustomTypes(workspaceRoot: string): Set<string> {
  const typeNames = new Set<string>();
  const snapshot = getTypesXmlSnapshot(workspaceRoot);
  if (!snapshot) {
    return typeNames;
  }

  for (const typeNode of snapshot.typeNodes) {
    typeNames.add(typeNode.name);
  }

  return typeNames;
}

/**
 * alias.xml alias-pointing face (name → pointee target, first seen per name; PR-012 gate G-C single-case closure:
 * the parity recompute face included the alias face while the provider completion face lacked it, causing a Rust-only difference ×201).
 * Property-style entries produce nothing (same rule as Rust parse_alias/TS buildAliasXmlCustomTypeInfo);
 * with kbengine.types.aliasDiscovery=false it yields wholesale (same gate as getCustomTypeInfos).
 */
export function getRegisteredAliasTypes(workspaceRoot: string): Map<string, string> {
  const aliasTypes = new Map<string, string>();
  const aliasDiscoveryEnabled = vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('types.aliasDiscovery', ALIAS_DISCOVERY_ENABLED_DEFAULT);
  if (!aliasDiscoveryEnabled) {
    return aliasTypes;
  }
  for (const info of getAliasXmlCustomTypeInfos(workspaceRoot)) {
    if (!aliasTypes.has(info.name)) {
      aliasTypes.set(info.name, info.aliasType);
    }
  }
  return aliasTypes;
}

export function findCustomTypePythonFile(
  workspaceRoot: string,
  typeName: string
): string | null {
  return getCustomTypeInfos(workspaceRoot).find(type => type.name === typeName)?.pythonFilePath || null;
}

export function findCustomTypeInfo(
  typeName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): CustomTypeInfo | null {
  const workspaceRoot = typeof target === 'string'
    ? target
    : getWorkspaceRootForDocument(target);

  if (!workspaceRoot) {
    return null;
  }

  return getCustomTypeInfos(workspaceRoot).find(type => type.name === typeName) || null;
}

export function findCustomTypeDeclarationInfo(
  typeName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): CustomTypeDeclarationInfo | null {
  const workspaceRoot = typeof target === 'string'
    ? target
    : getWorkspaceRootForDocument(target);

  if (!workspaceRoot) {
    return null;
  }

  const snapshot = getTypesXmlSnapshot(workspaceRoot);
  if (!snapshot) {
    return null;
  }

  const typeNode = snapshot.typeNodes.find(node => node.name === typeName);
  if (!typeNode) {
    return null;
  }

  return {
    name: typeNode.name,
    filePath: snapshot.layout.typesXmlPath as string,
    line: getLineNumberAt(snapshot.document, typeNode.tagStart),
    implementedBy: getScalarChildValue(typeNode, 'implementedBy')
  };
}

export function findCustomTypePythonImplementationFile(
  typeName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>,
  implementedBy?: string
): string | null {
  const workspaceRoot = typeof target === 'string'
    ? target
    : getWorkspaceRootForDocument(target);

  if (!workspaceRoot) {
    return null;
  }

  const layout = getDefinitionWorkspaceLayout(workspaceRoot);
  return findCustomTypePythonFileByImplementation(layout, typeName, implementedBy) || null;
}

// Root-fix order (1) (2026-10-10 user real-machine feedback): projects outside the three layout candidates (entity_defs /
// scripts/entity_defs / assets/scripts/entity_defs) — nested directories,
// opening an upper repository root, custom defs directory names — previously could not derive the script directory, so property/method/
// three-kind method-segment navigation silently failed together. In the engine loading semantics entity_defs and
// base/cell/client/interfaces are always at the same level (scripts root = the defs directory's parent),
// so derive it upward from the def file's own path by finding the defs directory. Recognition rule: the directory is named
// entity_defs, or the directory contains entities.xml / types.xml (with non-standard naming, located by the project
// marker file). At most 6 levels upward to avoid crossing out of the project; a miss at the filesystem root returns null.
export function findEntityDefsDirForDefFile(defPath: string): string | null {
  let dir = path.dirname(defPath);
  for (let depth = 0; depth < 6; depth += 1) {
    if (
      path.basename(dir) === 'entity_defs'
      || fs.existsSync(path.join(dir, 'entities.xml'))
      || fs.existsSync(path.join(dir, 'types.xml'))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
  return null;
}

// The scripts root (the defs directory's parent) derived from the def itself; when the def is not under any recognizable
// defs directory, return null and the caller falls back to the workspace candidate chain.
export function getScriptsRootForDefFile(defPath: string): string | null {
  const defsDir = findEntityDefsDirForDefFile(defPath);
  return defsDir ? path.dirname(defsDir) : null;
}

export function findEntityDefinitionFile(
  entityName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): string | null {
  const workspaceRoot = typeof target === 'string'
    ? target
    : getWorkspaceRootForDocument(target);

  if (!workspaceRoot) {
    return null;
  }

  // Unreachable (batch-62 verdict): entityDefsRoot = existing candidate || candidate[0]; the candidate list always contains a
  // non-empty relative path, so the value can only be a string and the guard has no trigger path.
  const layout = getDefinitionWorkspaceLayout(workspaceRoot);
  /* istanbul ignore start */
  if (!layout.entityDefsRoot) {
    return null;
  }
  /* istanbul ignore stop */

  const candidate = joinWorkspacePath(layout.entityDefsRoot, `${entityName}.def`);
  return findExistingLookupPath(candidate);
}

/**
 * entities.xml registration entry -> its .def, resolved from the registry file's
 * own position first (2026-12-21 user report "entities.xml F12 lands nowhere").
 * The engine loads `{assets}/scripts/entities.xml` and reads defs from
 * `{assets}/scripts/entity_defs/` (entitydef.cpp), so probe in engine order:
 * ① `<manifestDir>/entity_defs/<Name>.def` (conventional manifest position),
 * ② `<manifestDir>/<Name>.def` (manifest sitting inside the defs directory
 * itself — root `entity_defs/` in a mixed fixture/project, the case where the
 * layout candidate chain resolves a non-existent `scripts/entity_defs` and the
 * F12 leg returned null even though the `<Name>.def` sits next to the manifest).
 * The layout candidate chain stays the fallback for every pre-existing caller.
 */
export function findEntityDefinitionFileNearDocument(
  entityName: string,
  document: Pick<vscode.TextDocument, 'fileName'>
): string | null {
  const defsDir = findEntityDefsDirForDefFile(document.fileName);
  if (defsDir) {
    const nested = findExistingLookupPath(
      path.join(defsDir, 'entity_defs', `${entityName}.def`)
    );
    if (nested) {
      return nested;
    }
    const sibling = findExistingLookupPath(path.join(defsDir, `${entityName}.def`));
    if (sibling) {
      return sibling;
    }
  }
  return findEntityDefinitionFile(entityName, document);
}

export function findEntityDefinitionsRoot(
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): string | null {
  const workspaceRoot = typeof target === 'string'
    ? target
    : getWorkspaceRootForDocument(target);

  if (!workspaceRoot) {
    return null;
  }

  return getDefinitionWorkspaceLayout(workspaceRoot).entityDefsRoot;
}

// Workspace root lookup sequence for a document target: the document's own root first, remaining workspace roots follow in declaration order
// (in a multi-root project the def and scripts may belong to two roots; 2026-10-12 user order "auto-find if not found").
// A string-shaped target is a single root explicitly specified by the caller; it does not expand.
function getWorkspaceRootCandidatesForLookup(
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): string[] {
  const primary = typeof target === 'string'
    ? target
    : getWorkspaceRootForDocument(target);
  if (typeof target === 'string') {
    return primary ? [primary] : [];
  }

  const roots: string[] = [];
  if (primary) {
    roots.push(primary);
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (!roots.includes(folder.uri.fsPath)) {
      roots.push(folder.uri.fsPath);
    }
  }
  return roots;
}

// Role script directory sequence (verified 2026-10-12 by the user against the official template): in the engine python_assets
// template, scripts/ has only base/cell/bots/interface; client entity scripts live in bots/
// (the BotsApp Python client framework), no client/; only server_assets and other templates have
// client/. The client role is looked up in two tiers client→bots; other roles use a single directory.
export function scriptFoldersForRole(role: 'base' | 'cell' | 'client'): string[] {
  return role === 'client' ? ['client', 'bots'] : [role];
}

// Interface script directory sequence: the engine official template is the singular interface/; the historical rule and the generator use
// the plural interfaces/; both are recognized (plural first, preserving existing project behavior).
const INTERFACE_SCRIPT_FOLDERS = ['interfaces', 'interface'];
/** alias.xml type-discovery switch default (kbengine.types.aliasDiscovery, default on) */
export const ALIAS_DISCOVERY_ENABLED_DEFAULT = true;

// Nested form of interface scripts under a role directory (user-tested 2026-10-12:
// scripts/base/interfaces/, scripts/cell/interfaces/), expanded per role directory.
function interfaceFoldersForRole(role: 'base' | 'cell' | 'client'): string[] {
  return scriptFoldersForRole(role).flatMap(folder => [`${folder}/interfaces`, `${folder}/interface`]);
}

// Two forms of interface script file names: <interface>.py and Interface_<interface>.py (in the user project,
// tested scripts/base/interfaces/Interface_Activity.py, when the def's interface name is
// Activity, the prefix variant hits).
function interfaceScriptFileNames(interfaceName: string): string[] {
  return [`${interfaceName}.py`, `Interface_${interfaceName}.py`];
}

// Batch-110 user order: properties/methods must navigate to the entity script implementation. Return
// scripts/<role>/<entity>.py (base|cell|client, with client accepting bots), the official template
// interface/ interface scripts, and the generator's flat form scripts/<entity>.py (this extension's
// generator defaults pythonOutputPath='scripts'; entity scripts are flat in the scripts root with no role
// subdirectory; role directories take priority — in a mixed project the role directory is what the engine actually loads); the first
// existing path in that order, null when none exists. Unlike getEntityRuntimeProfile,
// the entity need not be registered in entities.xml (pure scripts / orphan defs must also jump).
export function findEntityScriptFile(
  entityName: string,
  role: 'base' | 'cell' | 'client',
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): string | null {
  // Root-fix order (1): file-relative resolution precedes workspace-relative resolution — a hit on the scripts root derived
  // from the def itself returns immediately; on a miss (or the def not under a recognizable defs directory) the
  // workspace candidate chain follows. A string-shaped target means a workspace root; no def path to derive from.
  if (typeof target !== 'string' && target) {
    const defScriptsRoot = getScriptsRootForDefFile(target.fileName);
    if (defScriptsRoot) {
      for (const folder of scriptFoldersForRole(role)) {
        const defRelativeHit = findExistingLookupPath(
          path.join(defScriptsRoot, folder, `${entityName}.py`)
        );
        if (defRelativeHit) {
          return defRelativeHit;
        }
      }
      const defRelativeFlat = findExistingLookupPath(
        path.join(defScriptsRoot, `${entityName}.py`)
      );
      if (defRelativeFlat) {
        return defRelativeFlat;
      }
    }
  }

  for (const workspaceRoot of getWorkspaceRootCandidatesForLookup(target)) {
    const layout = getDefinitionWorkspaceLayout(workspaceRoot);
    // Unreachable (batch-64 verdict): entityScriptsRoot is always a non-empty string, see
    // the interval reasoning of getDefinitionWorkspaceLayout.
    /* istanbul ignore start */
    if (!layout.entityScriptsRoot) {
      continue;
    }
    /* istanbul ignore stop */

    for (const folder of scriptFoldersForRole(role)) {
      const hit = findExistingLookupPath(
        joinWorkspacePath(layout.entityScriptsRoot, folder, `${entityName}.py`)
      );
      if (hit) {
        return hit;
      }
    }
    const flatHit = findExistingLookupPath(
      joinWorkspacePath(layout.entityScriptsRoot, `${entityName}.py`)
    );
    if (flatHit) {
      return flatHit;
    }
  }

  return null;
}

// Batch-111: interface mixin script scripts/interfaces/<interface>.py (the engine mixes the <Interfaces>
// declared interface implementations into each role script of the entity; method implementations may land here). Same rule as
// findEntityScriptFile: no registration required, return if present, otherwise null.
// Role parameter (2026-10-12 user order): a BaseApp def jumps to base, a CellApp def jumps to cell —
// given a role, that role's nested directory precedes the scripts root level; with no role given (the property chain doesn't
// distinguish method-segment roles), the existing order applies: root level first, then all roles' nesting.
export function findInterfaceScriptFile(
  interfaceName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>,
  role?: 'base' | 'cell' | 'client'
): string | null {
  const fileNames = interfaceScriptFileNames(interfaceName);
  // Given a role: the role's nested directory first, scripts root level as fallback; no role: root level first,
  // then all roles' nesting (existing layout behavior unchanged).
  const roles: Array<'base' | 'cell' | 'client'> = role ? [role] : ['base', 'cell', 'client'];
  const nestedFolders = roles.flatMap(interfaceFoldersForRole);
  const orderedFolders = role
    ? [...nestedFolders, ...INTERFACE_SCRIPT_FOLDERS]
    : [...INTERFACE_SCRIPT_FOLDERS, ...nestedFolders];

  // Root-fix order (1): same as findEntityScriptFile, file-relative first, workspace candidate chain as fallback.
  if (typeof target !== 'string' && target) {
    const defScriptsRoot = getScriptsRootForDefFile(target.fileName);
    if (defScriptsRoot) {
      for (const folder of orderedFolders) {
        for (const fileName of fileNames) {
          const defRelativeHit = findExistingLookupPath(path.join(defScriptsRoot, folder, fileName));
          if (defRelativeHit) {
            return defRelativeHit;
          }
        }
      }
    }
  }

  for (const workspaceRoot of getWorkspaceRootCandidatesForLookup(target)) {
    const layout = getDefinitionWorkspaceLayout(workspaceRoot);
    // Unreachable (batch-64 verdict): entityScriptsRoot is always a non-empty string, see
    // the interval reasoning of getDefinitionWorkspaceLayout.
    /* istanbul ignore start */
    if (!layout.entityScriptsRoot) {
      continue;
    }
    /* istanbul ignore stop */

    for (const folder of orderedFolders) {
      for (const fileName of fileNames) {
        const hit = findExistingLookupPath(
          joinWorkspacePath(layout.entityScriptsRoot, folder, fileName)
        );
        if (hit) {
          return hit;
        }
      }
    }
  }

  return null;
}

// Component script scripts/<role>/components/<name>.py (the engine places components per app side,
// same role directory as entity scripts; the manager candidate rule's getPythonCandidates component branch follows this).
// Same rule as findEntityScriptFile: no registration required, return if present, otherwise null.
// 2026-10-12 user order: component scripts under base/cell also join the method-implementation candidate chain.
export function findComponentScriptFile(
  componentName: string,
  role: 'base' | 'cell' | 'client',
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): string | null {
  if (typeof target !== 'string' && target) {
    const defScriptsRoot = getScriptsRootForDefFile(target.fileName);
    if (defScriptsRoot) {
      for (const folder of scriptFoldersForRole(role)) {
        const defRelativeHit = findExistingLookupPath(
          path.join(defScriptsRoot, folder, 'components', `${componentName}.py`)
        );
        if (defRelativeHit) {
          return defRelativeHit;
        }
      }
    }
  }

  for (const workspaceRoot of getWorkspaceRootCandidatesForLookup(target)) {
    const layout = getDefinitionWorkspaceLayout(workspaceRoot);
    // Unreachable (batch-64 verdict): entityScriptsRoot is always a non-empty string, see
    // the interval reasoning of getDefinitionWorkspaceLayout.
    /* istanbul ignore start */
    if (!layout.entityScriptsRoot) {
      continue;
    }
    /* istanbul ignore stop */

    for (const folder of scriptFoldersForRole(role)) {
      const hit = findExistingLookupPath(
        joinWorkspacePath(layout.entityScriptsRoot, folder, 'components', `${componentName}.py`)
      );
      if (hit) {
        return hit;
      }
    }
  }

  return null;
}

// Batch-110: companion text read (for the navigator to locate the class/def line in the script). On unreadable
// (path missing / IO failure) return the empty string; the caller naturally falls to the null fallback treating it as "zero lines",
// no separate failure branch needed.
export function readWorkspaceTextFile(filePath: string): string {
  return readTextFile(filePath) ?? '';
}

// Batch-110: line-array rule (the navigator only needs a line-by-line scan).
export function readWorkspaceTextLines(filePath: string): string[] {
  return readWorkspaceTextFile(filePath).split('\n');
}

export function getEntityRuntimeProfile(
  entityName: string,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): EntityRuntimeProfile | null {
  const workspaceRoot = typeof target === 'string'
    ? target
    : getWorkspaceRootForDocument(target);

  if (!workspaceRoot) {
    return null;
  }

  const layout = getDefinitionWorkspaceLayout(workspaceRoot);
  const entityInfo = getRegisteredEntities(workspaceRoot).find(entity => entity.name === entityName);
  if (!entityInfo) {
    return null;
  }

  const createFacet = (
    role: 'base' | 'cell' | 'client',
    declared: boolean,
    declaredValue: boolean
  ): EntityRuntimeFacet => {
    // Unreachable (batch-64 verdict): layout.entityScriptsRoot is always a non-empty string (see
    // the interval reasoning of getDefinitionWorkspaceLayout); scriptRoot is correspondingly always truthy and always non-empty,
    // both ternaries' null arms are unreachable.
    /* istanbul ignore start */
    const scriptRoot = layout.entityScriptsRoot
      ? joinWorkspacePath(layout.entityScriptsRoot, role)
      : null;
    const scriptPath = scriptRoot
      ? findExistingLookupPath(joinWorkspacePath(scriptRoot, `${entityName}.py`))
      : null;
    /* istanbul ignore stop */
    const scriptExists = !!scriptPath;
    const enabled = declared ? declaredValue : scriptExists;

    return {
      enabled,
      declared,
      scriptExists,
      scriptPath,
      source: declared
        ? (declaredValue ? 'declared' : 'disabled')
        : (scriptExists ? 'inferred' : 'disabled')
    };
  };

  const base = createFacet('base', entityInfo.hasBaseDeclared, entityInfo.hasBase);
  const cell = createFacet('cell', entityInfo.hasCellDeclared, entityInfo.hasCell);
  const client = createFacet('client', entityInfo.hasClientDeclared, entityInfo.hasClient);

  const runtimeRoles = [
    base.enabled ? 'BaseApp' : null,
    cell.enabled ? 'CellApp' : null,
    client.enabled ? 'Client' : null
  ].filter((value): value is string => !!value);
  const runtimeLabel = runtimeRoles.join(' / ') || 'None';
  const visibilityLabel = client.enabled ? 'Client Entity' : 'Server Only';

  const registrationSummary = runtimeRoles.length > 0
    ? `Registered on ${runtimeRoles.join(' / ')}`
    : 'Registered, but no runtime role enabled';

  const visibilitySummary = client.enabled
    ? 'Has client entity definition'
    : 'Server only (no client entity)';

  return {
    base,
    cell,
    client,
    runtimeRoles,
    runtimeLabel,
    visibilityLabel,
    registrationSummary,
    visibilitySummary
  };
}

export function findEntitiesXmlFile(
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): string | null {
  const workspaceRoot = typeof target === 'string'
    ? target
    : getWorkspaceRootForDocument(target);

  if (!workspaceRoot) {
    return null;
  }

  return getDefinitionWorkspaceLayout(workspaceRoot).entitiesXmlPath;
}

// Bookkeeping of already-notified workspace roots for the entities.xml absence degradation notice (source-analysis design D8).
// The engine treats entities.xml absence as legal (pure script definitions, entitydef.cpp:184-186); kode
// degrades to per-file parsing under the same rule, but the notice is sent once per workspace root, not per key.
const entitiesXmlMissingNotifiedRoots = new Set<string>();

export const ENTITIES_XML_MISSING_NOTICE =
  '未找到 entities.xml:实体导航按逐文件解析降级(引擎允许纯脚本定义)';

export function notifyEntitiesXmlMissingOnce(
  workspaceRoot: string,
  notify: (message: string) => void
): void {
  if (entitiesXmlMissingNotifiedRoots.has(workspaceRoot)) {
    return;
  }

  entitiesXmlMissingNotifiedRoots.add(workspaceRoot);
  notify(ENTITIES_XML_MISSING_NOTICE);
}

/** For test isolation: clear the degradation-notice bookkeeping. */
export function resetEntitiesXmlMissingNotices(): void {
  entitiesXmlMissingNotifiedRoots.clear();
}

export function findDefinitionFileByCategory(
  name: string,
  category: DefinitionCategory,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): string | null {
  return findDefinitionEntryByCategory(name, category, target)?.filePath || null;
}

// KSEM-CELL-15: def text reads across the whole cellData consumer chain go through here uniformly — open document buffer
// first (unsaved def edits take effect immediately: "the open document is the text fact source", same overlay rule as
// typesXmlReferences/defSymbolReferences), closed documents fall back to
// disk. A failed read = absent contribution, no guessing.
export function findDefinitionTextByCategory(
  name: string,
  category: DefinitionCategory,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): string | null {
  const filePath = findDefinitionFileByCategory(name, category, target);
  if (!filePath) {
    return null;
  }
  const open = vscode.workspace.textDocuments.find(doc => doc.fileName === filePath);
  if (open) {
    return open.getText();
  }
  try {
    // Shared raw-text cache bookkeeping entry (2026-11-24 cache closure batch): definition file bodies share the same cached raw text with the types.xml/
    // alias.xml read chains; hover/reference paths no longer re-read per face.
    return readFileSyncUtf8Recorded(filePath);
  } catch {
    return null;
  }
}

/**
 * def buffer generation (KSEM-CELL-15): the "relpath#version#dirty" signature of open .def documents in this root,
 * serving as the def-side component of the cellData key-universe cache key. Edits of open documents (version advance) /
 * saves (dirty flip) / closes (removed from textDocuments) all change the signature, invalidating the cache;
 * closed documents' disk changes don't pass through this signature (same rule as the existing def consumer faces, no promise expansion).
 * Cross-root documents don't enter this root's signature (same-named defs across roots don't interfere).
 */
export function defBufferStampForRoot(root: string): string {
  const parts: string[] = [];
  for (const doc of vscode.workspace.textDocuments) {
    if (!doc.fileName.endsWith('.def')) {
      continue;
    }
    const relative = path.relative(root, doc.fileName);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      continue;
    }
    const version = typeof doc.version === 'number' ? doc.version : 0;
    const dirty = doc.isDirty === true ? 1 : 0;
    // Cache signatures are serialized identifiers; keep them platform-neutral
    // so the same open document has the same key on Windows and POSIX.
    parts.push(`${relative.replace(/\\/g, '/')}#${version}#${dirty}`);
  }
  return parts.sort().join('|');
}

export function findDefinitionEntryByCategory(
  name: string,
  category: DefinitionCategory,
  target?: string | Pick<vscode.TextDocument, 'fileName'>
): DefinitionEntry | null {
  const workspaceRoot = typeof target === 'string'
    ? target
    : getWorkspaceRootForDocument(target);

  if (!workspaceRoot) {
    return null;
  }

  const layout = getDefinitionWorkspaceLayout(workspaceRoot);
  let baseDirectory: string | null = null;

  switch (category) {
    case 'type':
      baseDirectory = layout.typesXmlPath;
      break;
    case 'entity':
      baseDirectory = layout.entityDefsRoot;
      break;
    case 'interface':
      baseDirectory = layout.interfacesRoot;
      break;
    case 'component':
      baseDirectory = layout.componentsRoot;
      break;
  }

  if (!baseDirectory) {
    return null;
  }

  if (category === 'type') {
    return getDefinitionEntries(workspaceRoot, category).find(entry => entry.name === name) || null;
  }

  const candidate = joinWorkspacePath(baseDirectory, `${name}.def`);
  const existingPath = findExistingLookupPath(candidate);
  if (!existingPath) {
    return null;
  }

  return {
    name,
    filePath: existingPath,
    category,
    exists: true,
    registered: true
  };
}

export function getDefinitionEntries(
  workspaceRoot: string,
  category: DefinitionCategory
): DefinitionEntry[] {
  const layout = getDefinitionWorkspaceLayout(workspaceRoot);

  if (category === 'type') {
    return getCustomTypeInfos(workspaceRoot)
      .map(type => ({
        name: type.name,
        filePath: type.filePath,
        category,
        exists: pathExists(type.filePath),
        registered: true,
        line: type.line,
        aliasType: type.aliasType,
        rawValue: type.rawValue,
        typeStructure: type.structure,
        implementedBy: type.implementedBy,
        pythonFilePath: type.pythonFilePath,
        typeProperties: type.properties
      }))
      .sort(compareDefinitionEntries);
  }

  if (category === 'entity') {
    const entries = new Map<string, DefinitionEntry>();

    for (const entity of getRegisteredEntities(workspaceRoot)) {
      // Unreachable (batch-64 verdict): layout.entityDefsRoot is always a non-empty string, see
      // the interval reasoning of getDefinitionWorkspaceLayout, so the `${name}.def` fallback arm is unreachable.
      /* istanbul ignore start */
      const filePath = layout.entityDefsRoot
        ? joinWorkspacePath(layout.entityDefsRoot, `${entity.name}.def`)
        : `${entity.name}.def`;
      /* istanbul ignore stop */
      entries.set(entity.name, {
        name: entity.name,
        filePath,
        category,
        exists: pathExists(filePath),
        registered: true,
        hasBaseDeclared: entity.hasBaseDeclared,
        hasCellDeclared: entity.hasCellDeclared,
        hasClientDeclared: entity.hasClientDeclared,
        hasBase: entity.hasBase,
        hasCell: entity.hasCell,
        hasClient: entity.hasClient
      });
    }

    for (const filePath of listDefinitionFiles(layout.entityDefsRoot)) {
      const name = path.basename(filePath, '.def');
      if (!entries.has(name)) {
        entries.set(name, {
          name,
          filePath,
          category,
          exists: true,
          registered: false
        });
      }
    }

    return [...entries.values()].sort(compareDefinitionEntries);
  }

  const directory = category === 'interface' ? layout.interfacesRoot : layout.componentsRoot;
  return listDefinitionFiles(directory)
    .map(filePath => ({
      name: path.basename(filePath, '.def'),
      filePath,
      category,
      exists: true,
      registered: true
    }))
    .sort(compareDefinitionEntries);
}

function buildWorkspaceCandidates(
  workspaceRoot: string,
  configuredPath: string,
  fallbackRelativePaths: string[]
): string[] {
  return uniquePaths([
    resolveWorkspacePath(workspaceRoot, configuredPath),
    ...fallbackRelativePaths.map(relativePath => resolveWorkspacePath(workspaceRoot, relativePath))
  ]);
}

function resolveWorkspacePath(workspaceRoot: string, candidatePath: string): string {
  // First render ${workspaceFolder} etc. placeholders through the renderPathTemplate single source of truth, then anchor by the existing
  // rule. Previously no rendering here: the config value `${workspaceFolder}/scripts/entity_defs`
  // isn't an absolute path → it got literally joined into `<root>/${workspaceFolder}/scripts/entity_defs`
  // (necessarily nonexistent), the def root fell back to that misplaced path, inconsistent with the discovery chain's conclusion for the same input
  // (the two chains' equivalence is locked by tests/pathTemplateEquivalence.test.ts).
  const rendered = renderPathTemplate(candidatePath, workspaceRoot);
  if (path.isAbsolute(rendered)) {
    return rendered;
  }

  return joinWorkspacePath(workspaceRoot, rendered);
}

function joinWorkspacePath(basePath: string, ...segments: string[]): string {
  if (usesPosixPaths(basePath)) {
    return path.posix.join(basePath, ...segments.map(segment => segment.replace(/\\/g, '/')));
  }

  return path.join(basePath, ...segments);
}

function getDirectoryPath(targetPath: string): string {
  return usesPosixPaths(targetPath)
    ? path.posix.dirname(targetPath)
    : path.dirname(targetPath);
}

function usesPosixPaths(targetPath: string): boolean {
  return !/^[A-Za-z]:[\\/]/.test(targetPath) && targetPath.includes('/');
}

function pathExists(candidatePath: string | null | undefined): candidatePath is string {
  return findExistingLookupPath(candidatePath) !== null;
}

function findExistingLookupPath(candidatePath: string | null | undefined): string | null {
  // Unreachable (batch-62 verdict): the only call face that can pass a non-string is listDefinitionFiles's
  // `directory: string | null`; its arguments are layout.entityDefsRoot/interfacesRoot/
  // componentsRoot — the three are null only when entityDefsRoot is empty, and entityDefsRoot
  // is always a string (the candidate list always contains a non-empty relative path), so a null argument has no source.
  /* istanbul ignore start */
  if (typeof candidatePath !== 'string') {
    return null;
  }
  /* istanbul ignore stop */

  for (const lookupPath of getPathLookupCandidates(candidatePath)) {
    if (fs.existsSync(lookupPath)) {
      return lookupPath;
    }
  }

  return null;
}

function findExistingPath(candidates: string[]): string | null {
  for (const candidate of candidates) {
    const existingPath = findExistingLookupPath(candidate);
    if (existingPath) {
      return existingPath;
    }
  }

  return null;
}

function uniquePaths(candidates: string[]): string[] {
  return [...new Set(candidates.filter(Boolean))];
}

function readTextFile(filePath: string): string | null {
  for (const lookupPath of getPathLookupCandidates(filePath)) {
    try {
      return readFileSyncUtf8Recorded(lookupPath);
    } catch {
      continue;
    }
  }

  return null;
}

function getTypesXmlSnapshot(workspaceRoot: string, layout = getDefinitionWorkspaceLayout(workspaceRoot)): {
  layout: DefinitionWorkspaceLayout;
  document: DefDocument;
  typeNodes: DefElementNode[];
} | null {
  // IDE-SNP-004: types.xml text goes through the shared snapshot — an open dirty buffer takes priority (unsaved alias
  // changes enter the registry immediately), unopened files still get disk re-reads as before.
  const content = layout.typesXmlPath ? readSharedFileSnapshot(layout.typesXmlPath)?.content ?? null : null;

  if (!content || !layout.typesXmlPath) {
    return null;
  }

  const document = parseXmlDocument(content);
  if (!document?.root) {
    return null;
  }

  return {
    layout,
    document,
    typeNodes: getDirectChildElements(document.root)
  };
}

function buildCustomTypeInfo(
  document: DefDocument,
  layout: DefinitionWorkspaceLayout,
  typeNode: DefElementNode
): CustomTypeInfo {
  const rawValue = extractCustomTypeRawValue(typeNode);
  const implementedBy = getScalarChildValue(typeNode, 'implementedBy');
  const implementedByNode = getDirectChildElement(typeNode, 'implementedBy');
  const structure = parseCustomTypeStructure(rawValue);
  attachStructureSourceLines(typeNode, structure);

  return {
    name: typeNode.name,
    filePath: layout.typesXmlPath as string,
    line: getLineNumberAt(document, typeNode.tagStart),
    // Reverse-jump landing: the implementedBy reference line itself (must be able to come back after jumping);
    // types without implementedBy fall back to the node row; the field is always populated
    implementedByLine: getLineNumberAt(
      document,
      implementedByNode ? implementedByNode.tagStart : typeNode.tagStart
    ),
    startOffset: typeNode.tagStart,
    endOffset: typeNode.closeTagEnd,
    aliasType: extractCustomTypeAliasType(rawValue),
    rawValue,
    structure,
    implementedBy,
    properties: parseCustomTypeProperties(document, typeNode),
    pythonFilePath: findCustomTypePythonFileByImplementation(layout, typeNode.name, implementedBy)
  };
}









function findCustomTypePythonFileByImplementation(
  layout: DefinitionWorkspaceLayout,
  typeName: string,
  implementedBy?: string
): string | undefined {
  const moduleCandidates = new Set<string>();

  if (implementedBy?.trim()) {
    const normalizedModule = implementedBy.trim().replace(/\./g, '/');
    // Unreachable (batch-64 verdict): the outer `implementedBy?.trim()` being truthy ⇒ the trim result is non-empty,
    // and a non-empty string through replace(/\./g,'/') stays non-empty, so the false arm of `if (normalizedModule)` is
    // unreachable. istanbul ignore only supports whole-line ranges (the nested `if (firstSegment)`
    // false arm is actually reachable when implementedBy starts with '.' (e.g. '.doll'), but its branch
    // entry falls in the same range as the outer one and is ignored together); tests/definitionWorkspaceBranches
    // .test.ts pins that path's behavior with a leading-dot case; the behavior is not unguarded.
    /* istanbul ignore start */
    if (normalizedModule) {
      moduleCandidates.add(normalizedModule);
      const [firstSegment] = normalizedModule.split('/');
      if (firstSegment) {
        moduleCandidates.add(firstSegment);
      }
    }
    /* istanbul ignore stop */
  }

  moduleCandidates.add(typeName);

  const candidates: string[] = [];
  for (const root of layout.userTypeRoots) {
    for (const moduleCandidate of moduleCandidates) {
      candidates.push(joinWorkspacePath(root, `${moduleCandidate}.py`));
    }
  }

  return findExistingPath(candidates) || undefined;
}

/** Finds a symbol's definition line in python module source (1-based, null if not found).
 *  implementedBy's symbol is attached to the module attribute via the engine's GetAttrString; legal definition forms:
 *  `class <sym>` / `def <sym>` / `<sym> =` (datatype.cpp loadImplModule:
 *  L2331-2357 fetches by attribute name; a class is not required) */
export function findPythonSymbolDefinitionLine(source: string, symbol: string): number | null {
  if (!symbol) {
    return null;
  }
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `^[ \\t]*(?:class|def)[ \\t]+${escaped}\\b|^[ \\t]*${escaped}[ \\t]*=`,
    'm'
  );
  const match = pattern.exec(source);
  if (!match) {
    return null;
  }
  return source.slice(0, match.index).split('\n').length;
}

/** Resolves an implementedBy value to a symbol definition line inside a python file (1-based).
 *  Engine semantics (datatype.cpp loadImplModule: the value split on '.' must be exactly two segments
 *  moduleName.symbolName, ImportModule on the first + GetAttrString on the second);
 *  the engine itself errors on non-two-segment values; here honestly return null, jump falls back to the file's first line */
export function findImplementedBySymbolLine(
  pythonFilePath: string,
  implementedBy?: string
): number | null {
  const parts = implementedBy?.trim().split('.') ?? [];
  if (parts.length !== 2 || !parts[1]) {
    return null;
  }
  const source = readTextFile(pythonFilePath);
  return source ? findPythonSymbolDefinitionLine(source, parts[1]) : null;
}

/** types.xml reverse reference resolution: which custom types' implementedBy
 *  point at this symbol in this python file. Module is decided by matching pythonFilePath
 *  against file paths (no guessing module names; package layouts filename != module); a hit maps back to the implementedBy line */
export function findTypesXmlImplementedByReference(
  workspaceRoot: string,
  pythonFilePath: string,
  symbolName: string
): { filePath: string; line: number; typeName: string } | null {
  if (!isUserTypeModule(pythonFilePath)) { return null; }
  const snapshot = getTypesXmlSnapshot(workspaceRoot);
  if (!snapshot) {
    return null;
  }

  for (const typeNode of snapshot.typeNodes) {
    const info = buildCustomTypeInfo(snapshot.document, snapshot.layout, typeNode);
    if (
      info.pythonFilePath &&
      path.resolve(info.pythonFilePath) === path.resolve(pythonFilePath)
    ) {
      const parts = info.implementedBy?.trim().split('.') ?? [];
      if (parts.length === 2 && parts[0] && parts[1] === symbolName) {
        return {
          filePath: info.filePath,
          line: info.implementedByLine,
          typeName: info.name
        };
      }
    }
  }

  return null;
}

/**
 * A wire type declared in types.xml is not the class held in memory. The
 * implementedBy picker's createObjFromDict return value is the real runtime
 * class; this reference links the two so navigation and hover can cross the
 * serialization boundary without treating them as one type.
 */
export interface TypesXmlRuntimeClassReference extends RuntimeClassBinding {
  typeName: string;
  /** types.xml (or alias.xml) declaration file. */
  filePath: string;
  /** 1-based declaration line of the wire type. */
  line: number;
  /** Python implementation file that owns the runtime class. */
  pythonFilePath: string;
}

function runtimeClassReferenceOf(info: CustomTypeInfo): TypesXmlRuntimeClassReference | null {
  if (!info.pythonFilePath || !info.implementedBy) { return null; }
  const source = readWorkspaceTextFile(info.pythonFilePath);
  if (!source) { return null; }
  const binding = extractRuntimeClassBinding(source, info.implementedBy);
  if (!binding) { return null; }
  return {
    ...binding,
    typeName: info.name,
    filePath: info.filePath,
    line: info.line,
    pythonFilePath: info.pythonFilePath
  };
}

/** Runtime class binding for a named XML wire type (the forward type → memory link). */
export function findRuntimeClassDefinitionForCustomType(
  workspaceRoot: string,
  typeName: string,
  entries?: readonly CustomTypeInfo[]
): TypesXmlRuntimeClassReference | null {
  const registry = entries ?? getEntityCustomTypesSnapshot(workspaceRoot);
  const info = registry.find(item => item.name === typeName.trim());
  if (!info?.implementedBy) { return null; }
  if (entries) { return runtimeClassReferenceOf(info); }
  // A Python implementation can appear or move without an XML edit.
  // Recheck only this binding, never the paths of unrelated types.
  const pythonFilePath = findCustomTypePythonImplementationFile(info.name, workspaceRoot, info.implementedBy);
  return pythonFilePath ? runtimeClassReferenceOf({ ...info, pythonFilePath }) : null;
}

/** Reverse link from a Python runtime class name back to its XML wire type and implementation file. */
export function findRuntimeClassReferenceByRuntimeClass(
  workspaceRoot: string,
  runtimeClass: string
): TypesXmlRuntimeClassReference | null {
  const className = runtimeClass.trim();
  if (!workspaceRoot || !className) { return null; }
  for (const info of getCustomTypeInfos(workspaceRoot)) {
    if (!info.pythonFilePath || !info.implementedBy) { continue; }
    const reference = runtimeClassReferenceOf(info);
    if (reference?.runtimeClass === className) { return reference; }
  }
  return null;
}

// All candidate directories in DefinitionWorkspaceLayout.userTypeRoots end
// in user_type. Reject unrelated scripts before reading XML or probing files.
// A matching segment is only a prefilter; exact resolved paths still decide.
function isUserTypeModule(file: string): boolean {
  return /(?:^|[\\/])user_type[\\/]/i.test(path.resolve(file));
}

/** Reverse link: a runtime class (or its picker class) in a Python file → the XML wire type declaration. */
export function findTypesXmlRuntimeClassReference(
  workspaceRoot: string,
  pythonFilePath: string,
  symbolName: string
): TypesXmlRuntimeClassReference | null {
  if (!isUserTypeModule(pythonFilePath)) { return null; }
  for (const info of getCustomTypeInfos(workspaceRoot)) {
    if (!info.pythonFilePath || path.resolve(info.pythonFilePath) !== path.resolve(pythonFilePath)) {
      continue;
    }
    const reference = runtimeClassReferenceOf(info);
    if (reference && (reference.runtimeClass === symbolName || reference.pickerClass === symbolName)) {
      return reference;
    }
  }
  return null;
}


export function listDefinitionFiles(directory: string | null): string[] {
  if (!pathExists(directory)) {
    return [];
  }

  const readdirSync = (fs as typeof fs & {
    readdirSync?: (...args: unknown[]) => unknown[];
  }).readdirSync;

  if (!readdirSync) {
    return [];
  }

  for (const lookupPath of getPathLookupCandidates(directory)) {
    try {
      return mapDefinitionFiles(directory, readdirSync(lookupPath, { withFileTypes: true }));
    } catch {
      try {
        return mapDefinitionFiles(directory, readdirSync(lookupPath));
      } catch {
        continue;
      }
    }
  }

  return [];
}

function mapDefinitionFiles(directory: string, entries: unknown[]): string[] {
  const files: string[] = [];

  for (const entry of entries) {
    if (typeof entry === 'string') {
      if (entry.toLowerCase().endsWith('.def')) {
        files.push(joinWorkspacePath(directory, entry));
      }
      continue;
    }

    const item = entry as {
      name?: string;
      isDirectory?: () => boolean;
      isFile?: () => boolean;
    };

    if (!item.name) {
      continue;
    }

    if (typeof item.isDirectory === 'function' && item.isDirectory()) {
      continue;
    }

    if (typeof item.isFile === 'function' && !item.isFile()) {
      continue;
    }

    if (item.name.toLowerCase().endsWith('.def')) {
      files.push(joinWorkspacePath(directory, item.name));
    }
  }

  return files.sort((left, right) => left.localeCompare(right));
}

function compareDefinitionEntries(left: DefinitionEntry, right: DefinitionEntry): number {
  // Unreachable (ruled out in batch 64): the only input where registered entries mix is the entity category —
  // entries follow Map insertion order, registered first then unregistered, and the unregistered side
  // is already filename-sorted; V8 sort's compare direction is always (later element, earlier element), so the mixed pair's
  // left is always unregistered, hence the true arm of `left.registered ? -1` is unreachable (node
  // probes 12/12, 25/25, 40/40, 60/60 across naming orders only ever hit the false arm). type/
  // interface/component categories are all registered and never enter this if at all.
  /* istanbul ignore start */
  if (left.registered !== right.registered) {
    return left.registered ? -1 : 1;
  }
  /* istanbul ignore stop */

  return left.name.localeCompare(right.name);
}

function getPathLookupCandidates(targetPath: string): string[] {
  const normalizedForward = targetPath.replace(/\\/g, '/');
  const normalizedBackward = targetPath.replace(/\//g, '\\');
  return [...new Set([targetPath, normalizedForward, normalizedBackward])];
}
