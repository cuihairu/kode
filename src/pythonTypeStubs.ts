/**
 * types.xml custom types → Python type stubs (docs/design/def-pyi-stubs.md §6):
 * emit the custom types (utype) in entity_defs/types.xml, split per file, into
 * `<typings root>/<scripts mirror-relative dir>/kbe_types.pyi`.
 *
 * Artifact shape (B ticket, 2026-10-21): pure .pyi declaration stubs, one per types.xml in the
 * mirrored scripts tree, collected under a kode-managed standalone typings root (default
 * .kbengine/stubs, still through stubDir 3-level resolution). T-04 tradeoff: no same-dir
 * same-name sidecar for types.xml — dropping types.pyi into the project scripts tree would mix
 * generated artifacts into the user asset tree and spread the red-line risk of .pyi shadowing
 * user .py along directories; use "mirror tree + standalone root" instead, isomorphic to the
 * kbengine repo typings/ layering.
 * The old single-file kbe_types.py extraPaths merge detection is kept (typeStubArtifactExists); migration leftovers still connect.
 *
 * Mapping: FIXED_DICT → TypedDict (properties in types.xml document order); aliases
 * (<Type alias=base/>) resolve layer by layer to the engine-registered builtin then map to Python types.
 * Registration names follow the addDataType surface of DataTypes::initialize in kbe/src/lib/entitydef/datatypes.cpp; mapped values reuse PYTHON_BUILTIN_TYPE_ANNOTATIONS
 * (int family→int, FLOAT/DOUBLE→float, STRING/UNICODE→str, BLOB→bytes,
 * VECTOR2/3/4→fixed-length Tuple, PYTHON family and ENTITYCALL→Any family), no entries invented.
 * Cyclic aliases keep cycle detection and skip the whole chain; every emitted declared name must
 * be resolved or defined in this file, no dangling bare names. Content determinism first: no
 * timestamp in the header; identical input gives byte-identical output, upholding the "identical content, zero write" discipline shared with KBEngine.pyi.
 */

import * as vscode from 'vscode';
import {
  dedupeCustomTypesByName,
  getCustomTypeInfos,
  type CustomTypeInfo,
  type CustomTypePropertyInfo,
  type CustomTypeStructureNode
} from './definitionWorkspace';
import {
  PYTHON_STUB_EXPORT_ENABLED_DEFAULT,
  fileSystemStubExportDeps,
  kbeStubDir,
  MANAGED_DIR_DEFAULT,
  readManagedDirSetting,
  readStubDirSetting,
  resolveManagedDirName,
  resolveStubDir,
  type StubExportDeps
} from './pythonStubExport';
import { confineAbsolutePath, isSafeRelativePath } from './backend/pathConfine';
import { PYTHON_FAMILY_BASE, inferPythonLiteralAnnotation } from './backend/pythonLiteralTypes';
import { FIXED_DICT_TYPE_NAME } from './backend/kbengineMetadata';
import { createWatcherPathFilter } from './indexWatcherScope';

export const PYTHON_TYPE_STUB_FILE_NAME = 'kbe_types.pyi';

/** Legacy single-file artifact name (pre-B ticket); extraPaths wiring keeps merging on-disk leftovers (migration period) */
export const PYTHON_TYPE_STUB_LEGACY_FILE_NAME = 'kbe_types.py';

/**
 * Engine-level type aliases in the KBEngine API stubs (docs/design/def-pyi-stubs.md, same
 * source as the engine typings). types.xml properties referencing them pass through by name and
 * are imported from KBEngine in the header; other unknown names still fall back to Any, avoiding emitted references with no provenance.
 */
const KBENGINE_TYPE_ALIASES = new Set(['Address', 'WatcherValue']);

/**
 * KBEngine builtin types → Python annotations. The Python face of the same semantic table as
 * clientSdkGenerator's TS_BUILTIN_TYPES; registration names align with datatypes.cpp addDataType:
 * int family→int, float family→float, string family→str; PY_DICT/PY_TUPLE/PY_LIST use typing
 * generics (py3.7-safe, future-annotations does not help module-level assignments); ENTITYCALL and
 * PYTHON (PythonType = any picklable object, datatype.h:528), which have no engine-side counterpart, map to Any.
 */
export const PYTHON_BUILTIN_TYPE_ANNOTATIONS: Record<string, string> = {
  UINT8: 'int',
  UINT16: 'int',
  UINT32: 'int',
  UINT64: 'int',
  INT8: 'int',
  INT16: 'int',
  INT32: 'int',
  INT64: 'int',
  FLOAT: 'float',
  DOUBLE: 'float',
  STRING: 'str',
  UNICODE: 'str',
  BOOL: 'bool',
  VECTOR2: 'Vector2',
  VECTOR3: 'Vector3',
  VECTOR4: 'Vector4',
  ENTITYCALL: 'Any',
  PYTHON: 'Any',
  PY_DICT: 'dict',
  PY_TUPLE: 'tuple',
  PY_LIST: 'list',
  BLOB: 'bytes'
};

/** Fallback annotation for unrecognized types (lossy but valid, per analysis §2) */
import { PYTHON_TYPE_STUB_FALLBACK } from './backend/pythonTypeFallback';
export { PYTHON_TYPE_STUB_FALLBACK };

export interface PythonTypeStubClassEntry {
  kind: 'class';
  name: string;
  properties: Array<{ name: string; annotation: string }>;
  /** Declaration line of the FIXED_DICT type node (1-based); null when test injection lacks a source */
  sourceLine?: number | null;
  /** Source file tag (types.xml / alias.xml); per-entry distinguishable in merged partitions */
  sourceFile?: string;
  /** Property name → property line or inline <Type> line (1-based) */
  propertySourceLines?: Record<string, number | null>;
  /** IDX-REL-004: marker for synthesized inline FIXED_DICT entries (registry name is the flattened identifier) */
  synthetic?: boolean;
}

export interface PythonTypeStubAliasEntry {
  kind: 'alias';
  name: string;
  annotation: string;
  /** Declaration line of the alias node (1-based); null when test injection lacks a source */
  sourceLine?: number | null;
  /** Source file tag (types.xml / alias.xml): per-entry distinguishable between the two sources in merged partitions */
  sourceFile?: string;
}

export type PythonTypeStubEntry = PythonTypeStubClassEntry | PythonTypeStubAliasEntry;

export interface PythonTypeStubSkipped {
  name: string;
  reason: string;
}

export interface PythonTypeStubPlan {
  /** Full module text ready to write to disk; null when zero entries are emittable (no file generated) */
  content: string | null;
  entries: PythonTypeStubEntry[];
  skipped: PythonTypeStubSkipped[];
}

function joinPath(...segments: string[]): string {
  return segments.join('/').replace(/\\/g, '/');
}

/**
 * Confined join (audit 2026-12-27, out-of-bounds write): `<root>/<segments...>` as an
 * absolute path, only when every segment is a safe relative path and the
 * result stays inside `root`. null = skip the disk operation.
 */
function joinPathConfined(root: string, ...segments: string[]): string | null {
  if (segments.some(segment => !isSafeRelativePath(segment))) {
    return null;
  }
  const joined = joinPath(root, ...segments);
  // Confine as a CHECK, but return the joined string: this module's established contract is
  // forward-slash normalized paths (joinPath), and confineAbsolutePath would re-resolve to the
  // platform separator (backslashes on Windows) and silently change every emitted path.
  return confineAbsolutePath(root, joined) === null ? null : joined;
}

/** Type stub conventional path: root-level partition under the typings root (kode-managed default dir, fallback layout) */
export function kbeTypeStubFilePath(
  workspaceRoot: string,
  managedDirName: string = MANAGED_DIR_DEFAULT
): string {
  return joinPath(kbeStubDir(workspaceRoot, managedDirName), PYTHON_TYPE_STUB_FILE_NAME);
}

/**
 * Conventional landing spot of the partition mirror under the default layout (scripts/entity_defs/types.xml);
 * the extraPaths wiring uses it to probe "type stub partition already on disk".
 */
function kbeTypeStubMirrorFilePath(
  workspaceRoot: string,
  managedDirName: string = MANAGED_DIR_DEFAULT
): string {
  return joinPath(kbeStubDir(workspaceRoot, managedDirName), 'scripts', 'entity_defs', PYTHON_TYPE_STUB_FILE_NAME);
}

/**
 * Whether types.xml already has a type stub artifact on disk (both old and new landing spots count).
 * Used by the extraPaths wiring "directory merge" decision: legacy single-file kbe_types.py leftovers
 * count too, no drop during migration. managedDirName defaults to .kbengine; the assembly layer passes the configured value (kbengine.managedDir).
 */
export function typeStubArtifactExists(
  deps: Pick<StubExportDeps, 'exists'>,
  workspaceRoot: string,
  managedDirName: string = MANAGED_DIR_DEFAULT
): boolean {
  return (
    deps.exists(kbeTypeStubFilePath(workspaceRoot, managedDirName)) ||
    deps.exists(kbeTypeStubMirrorFilePath(workspaceRoot, managedDirName)) ||
    deps.exists(joinPath(kbeStubDir(workspaceRoot, managedDirName), PYTHON_TYPE_STUB_LEGACY_FILE_NAME))
  );
}

/**
 * Partition mirror relative dir (T-04): a types.xml inside the workspace tree mirrors its directory
 * as-is into the typings root (e.g. /ws/scripts/entity_defs/types.xml → scripts/entity_defs/kbe_types.pyi
 * under the typings root); outside the workspace but with a /scripts/ segment, mirror from that segment;
 * neither recognized → null (fall back to a root-level single file under the typings root). No same-dir same-name sidecar.
 */
export function typeStubMirrorRelativeDir(
  typesXmlPath: string,
  workspaceRoot: string
): string | null {
  const normalize = (value: string): string => value.replace(/\\/g, '/');
  const file = normalize(typesXmlPath);
  const dir = file.slice(0, Math.max(file.lastIndexOf('/'), 0));
  const root = normalize(workspaceRoot).replace(/\/+$/, '');
  if (root.length > 0 && (dir + '/').startsWith(root + '/')) {
    const relative = dir.slice(root.length).replace(/^\/+/, '');
    return relative.length > 0 ? relative : null;
  }
  const scriptsIndex = dir.indexOf('/scripts/');
  if (scriptsIndex >= 0) {
    return dir.slice(scriptsIndex + 1);
  }
  return null;
}

/**
 * Group by partition mirror dir (= kbe_types.pyi module identity, user order 2026-10-27 pyi ④):
 * same-dir types.xml and alias.xml land in the same mirror kbe_types.pyi — writing one per source
 * file would overwrite each other (same landing spot) and cross-referenced names would resolve
 * against separate tables and fail. Key = mirror relative dir ('' = root level); Map keeps insertion order, deterministic.
 */
export function groupCustomTypesByModule(
  customTypes: readonly CustomTypeInfo[],
  workspaceRoot: string | undefined
): Map<string, CustomTypeInfo[]> {
  const groups = new Map<string, CustomTypeInfo[]>();
  for (const info of customTypes) {
    // IDX-REL-004: inline FIXED_DICT synthetic entries always join the root
    // kbe_types module — their names are flat identifiers in one type space,
    // so mirroring the .def directory would fragment one entity's types
    // across per-directory modules for no consumer benefit.
    const key = info.synthetic
      ? ''
      : workspaceRoot
        ? typeStubMirrorRelativeDir(info.filePath, workspaceRoot) ?? ''
        : '';
    const group = groups.get(key);
    if (group) {
      group.push(info);
    } else {
      groups.set(key, [info]);
    }
  }
  return groups;
}

/** Mirror dir key → dotted module path ('' → root-level kbe_types), same source as the entity-side export rule */
export function kbeTypesModuleOfKey(moduleKey: string): string {
  return moduleKey === '' ? 'kbe_types' : `${moduleKey.replace(/\//g, '.')}.kbe_types`;
}

/** Source file tag (types.xml / alias.xml): per-entry distinguishable between the two sources in merged partitions */
function sourceLabelOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return base === '' ? 'types.xml' : base;
}

/** Internal signal for alias resolution failure (empty target/cycle/upstream skipped); reason can go into skipped directly */
class AliasResolutionError extends Error {
  constructor(
    readonly sourceName: string,
    readonly reason: string
  ) {
    super(reason);
  }
}

const EMPTY_GUIDANCE_REASON = 'types.xml 指引为空,无法解析目标类型';
const CYCLE_REASON = '别名链成环,无法排出依赖序,整链跳过';

interface ResolutionContext {
  /** All custom type names → definitions (resolution targets) */
  byName: ReadonlyMap<string, CustomTypeInfo>;
  /** Name stack during alias resolution (cycle detection) */
  resolving: Set<string>;
  /** Skipped names → reason (both downstream cascade and class-body fallback read it) */
  poisoned: Map<string, string>;
  /** Cross-module reference face: names already emitted by other kbe_types modules → module path */
  externalModules?: ReadonlyMap<string, string>;
  /** Cross-module names actually referenced in this resolution (name → module path), header import face */
  referencedExternals: Map<string, string>;
}

/**
 * Single type name → Python annotation (shared by the property face and alias targets). Aliases
 * drill down layer by layer until they land on the builtin table, a TypedDict class name or an engine type alias; unrecognized falls to Any, never a dangling bare name.
 */
function resolveTypeName(typeName: string, context: ResolutionContext): string {
  const trimmed = typeName.trim();
  if (trimmed.length === 0 || trimmed === 'ALIAS') {
    // Empty targets or "unresolved" placeholders must not be emitted as type names
    return PYTHON_TYPE_STUB_FALLBACK;
  }
  const builtin = PYTHON_BUILTIN_TYPE_ANNOTATIONS[trimmed];
  if (builtin !== undefined) {
    return builtin;
  }
  const info = context.byName.get(trimmed);
  if (info !== undefined) {
    if (info.aliasType === FIXED_DICT_TYPE_NAME) {
      // Class definitions are emitted in this file before aliases, so referencing a class name is not dangling. IDX-REL-004: synthesized
      // inline FD registry names are already valid identifiers (flattened form; the registry merge face already blocks
      // declared-name collisions), annotations reference them directly, no mapping layer.
      return trimmed;
    }
    // Aliases (incl. ARRAY) all go through resolveAliasInfo: cycle detection and cascade skipping live at that layer
    return resolveAliasInfo(info, context);
  }
  if (KBENGINE_TYPE_ALIASES.has(trimmed)) {
    return trimmed;
  }
  const external = context.externalModules?.get(trimmed);
  if (external !== undefined) {
    // Cross-module reference (pyi ④): another kbe_types partition already emitted this name — reference by name,
    // add the import in the header, never fall to Any just because "it is not in this file"
    context.referencedExternals.set(trimmed, external);
    return trimmed;
  }
  return PYTHON_TYPE_STUB_FALLBACK;
}

/**
 * Element annotation of array structures: of nested in of recurses into FixedArray[FixedArray[...]]
 * (the runtime container of a def property is the engine FixedArray, script::Sequence semantics,
 * not a Python list); missing of falls to FixedArray[Any].
 */
function resolveStructureElement(
  node: CustomTypeStructureNode,
  context: ResolutionContext
): string {
  if (node.name === 'ARRAY') {
    const ofChild = node.children.find(child => child.tag === 'of');
    if (!ofChild) {
      // Bare ARRAY (missing <of>): still an array, just element type lossily falls to Any
      return `FixedArray[${PYTHON_TYPE_STUB_FALLBACK}]`;
    }
    return `FixedArray[${resolveStructureElement(ofChild.value, context)}]`;
  }
  return resolveTypeName(node.name, context);
}

/**
 * Alias entry resolution: drill down layer by layer to the base type; on a cycle/empty target record this
 * name into poisoned then throw, and callers along the call chain record "cascade skip" layer by layer — the whole chain never emits a dangling assignment.
 */
function resolveAliasInfo(info: CustomTypeInfo, context: ResolutionContext): string {
  const poisoned = context.poisoned.get(info.name);
  if (poisoned !== undefined) {
    throw new AliasResolutionError(info.name, poisoned);
  }
  if (context.resolving.has(info.name)) {
    if (!context.poisoned.has(info.name)) {
      context.poisoned.set(info.name, CYCLE_REASON);
    }
    throw new AliasResolutionError(info.name, CYCLE_REASON);
  }
  context.resolving.add(info.name);
  try {
    if (info.aliasType === 'ARRAY') {
      // the structure top node is itself ARRAY; resolveStructureElement wraps List itself
      return resolveStructureElement(info.structure, context);
    }
    if (info.aliasType === 'ALIAS') {
      throw new AliasResolutionError(info.name, EMPTY_GUIDANCE_REASON);
    }
    return resolveTypeName(info.aliasType, context);
  } catch (error) {
    if (error instanceof AliasResolutionError && !context.poisoned.has(info.name)) {
      const reason =
        error.sourceName === info.name
          ? error.reason
          : `依赖的类型 ${error.sourceName} 未能解析,连带跳过`;
      context.poisoned.set(info.name, reason);
    }
    throw error;
  } finally {
    context.resolving.delete(info.name);
  }
}

/** FIXED_DICT property annotation: aliases resolve all the way down too; referencing a skipped alias falls to Any, never a bare hang */
function propertyAnnotation(property: CustomTypePropertyInfo, context: ResolutionContext): string {
  const typeName = property.typeName?.trim();
  if (typeName === undefined || typeName.length === 0) {
    return PYTHON_TYPE_STUB_FALLBACK;
  }
  if (typeName === 'ARRAY') {
    // Property-face inline array (<Type>ARRAY<of>X</of></Type>): element type resolved by the property structure tree
    // (produced by definitionWorkspace.parseCustomTypeProperties, same source as the type-entry top level
    // tree); only a missing tree/parse failure lossily falls to FixedArray[Any] (closed per user report 2026-10-29)
    if (property.typeStructure) {
      try {
        return resolveStructureElement(property.typeStructure, context);
      } catch {
        return `FixedArray[${PYTHON_TYPE_STUB_FALLBACK}]`;
      }
    }
    return `FixedArray[${PYTHON_TYPE_STUB_FALLBACK}]`;
  }
  // GEN-DEF-1c: PYTHON-family fields refine when a <Default> literal is present (e.g. PY_LIST
  // <Default>[1, 2]</Default> → list[int]); no Default/parse failure falls back along the same chain.
  if (PYTHON_FAMILY_BASE[typeName] !== undefined) {
    return inferPythonLiteralAnnotation(property.defaultValue, typeName);
  }
  try {
    return resolveTypeName(typeName, context);
  } catch {
    return PYTHON_TYPE_STUB_FALLBACK;
  }
}

/**
 * ARRAY (FixedArrayType) element type surface — the real-face indexing ground truth (FDREAL-01).
 *
 * Engine anchor: FixedArrayType::initialize (datatype.cpp L1658-1719) reads the `<of>` child, then
 * recurses only when the `<of>` text is exactly "ARRAY"; every other token is handed to
 * DataTypes::getDataType(strType) as the element type NAME — the element is not itself expanded or
 * flattened here, that happens later wherever the consumer needs the concrete Python type.
 *
 * This function returns that raw element type NAME plus its registry kind, so a real-face consumer can
 * decide the expansion itself:
 *   - `array`    → nested ARRAY, `list[ … recursive element … ]`
 *   - `fixedDict`→ the element is a FIXED_DICT alias, reference its TypedDict class by name
 *   - `alias`    → a plain alias (e.g. ITEM_ID → UINT16), drill the alias chain to a builtin
 *   - `builtin`  → an engine builtin scalar (UINT32/STRING/…), map via PYTHON_BUILTIN_TYPE_ANNOTATIONS
 *
 * `SKILL_SLOT.slot_list` is `ARRAY <of> UINT32 </of>` → `{ name: 'UINT32', kind: 'builtin' }`; the real-face
 * `.pyi` then declares `_slots: list[int]` (the element chain is expanded by the caller, never left as a bare
 * alias here). A missing `<of>` yields a null result (the engine aborts load with "not found of", so the caller
 * may treat it as unindexable rather than guessing).
 */
export type ArrayElementKind = 'array' | 'fixedDict' | 'alias' | 'builtin';

export interface ArrayElementTypeSurface {
  /** Raw element type name from `<of>` (not expanded). */
  name: string;
  kind: ArrayElementKind;
}

export function resolveArrayElementTypeSurface(
  info: CustomTypeInfo,
  customTypes: readonly CustomTypeInfo[]
): ArrayElementTypeSurface | null {
  if (info.aliasType !== 'ARRAY') {
    return null;
  }
  const ofChild = info.structure.children.find(child => child.tag === 'of');
  if (!ofChild) {
    return null; // engine: not found "of" → load aborts; unindexable, never guess
  }
  const elementName = ofChild.value.name.trim();
  if (!elementName || elementName === 'ALIAS' || elementName === 'ARRAY') {
    // ARRAY <of> text is exactly "ARRAY" → the element is itself an array container; represent the
    // nested surface so the caller recurses, but with no deeper <of> here it is unindexable downstream.
    return elementName === 'ARRAY' ? { name: 'ARRAY', kind: 'array' } : null;
  }
  const byName = new Map(customTypes.map(entry => [entry.name, entry]));
  const target = byName.get(elementName);
  if (target === undefined) {
    // Engine scalar family / builtin name (PYTHON_BUILTIN_TYPE_ANNOTATIONS carry the full builtin set).
    return PYTHON_BUILTIN_TYPE_ANNOTATIONS[elementName] !== undefined
      ? { name: elementName, kind: 'builtin' }
      : { name: elementName, kind: 'alias' }; // unknown custom name → alias (drill downstream, may fall to Any)
  }
  if (target.aliasType === FIXED_DICT_TYPE_NAME) {
    return { name: elementName, kind: 'fixedDict' };
  }
  if (target.aliasType === 'ARRAY') {
    return { name: elementName, kind: 'array' };
  }
  return { name: elementName, kind: 'alias' };
}

/**
 * ARRAY (FixedArrayType) element chain, recursively expanded to the terminal element type name (FDREAL-01).
 *
 * Engine anchor: FixedArrayType::initialize (datatype.cpp L1658-1719) — `<of>` text "ARRAY" recurses one
 * level deeper; any other token is handed to DataTypes::getDataType(strType) as the element type name. This
 * function mirrors that recursion and returns the innermost element type surface, so a consumer can expand the
 * full element chain (nested lists / FIXED_DICT references) without re-walking the alias table itself.
 *
 * `MATRIX: ARRAY <of> ROW </of>` where `ROW: ARRAY <of> UINT32 </of>` → `{ name: 'UINT32', kind: 'builtin' }`
 * with depth 2. Cycle / unresolved / missing `<of>` stop at the last resolvable surface (never infinite; the
 * visited-name guard matches the engine's single-pass addDataType order sensitivity).
 */
export interface ArrayElementTypeChain {
  /** Innermost element type surface (not expanded). */
  element: ArrayElementTypeSurface;
  /** Nesting depth: 1 = single ARRAY, 2 = ARRAY of ARRAY, … */
  depth: number;
}

export function resolveArrayElementTypeChain(
  info: CustomTypeInfo,
  customTypes: readonly CustomTypeInfo[]
): ArrayElementTypeChain | null {
  const byName = new Map(customTypes.map(entry => [entry.name, entry]));
  const visited = new Set<string>();
  let current: CustomTypeInfo | undefined = info;
  let surface: ArrayElementTypeSurface | null = null;
  let depth = 0;
  while (current && current.aliasType === 'ARRAY') {
    depth += 1;
    visited.add(current.name);
    const step = resolveArrayElementTypeSurface(current, customTypes);
    if (!step) {
      return null; // missing <of> → engine aborts load, unindexable
    }
    surface = step;
    if (step.kind !== 'array') {
      return { element: step, depth };
    }
    const nextName = step.name;
    if (visited.has(nextName)) {
      return { element: step, depth }; // cycle guard: stop at the last resolvable level
    }
    current = byName.get(nextName);
  }
  return surface ? { element: surface, depth } : null;
}

/**
 * Unified resolution base (user order 2026-10-21): single type name → Python annotation, one chain shared by
 * hover signatures, completion detail and the entity_types.pyi method face — a) builtin direct lookup in
 * PYTHON_BUILTIN_TYPE_ANNOTATIONS; b) layer-by-layer drill into the types.xml/alias.xml custom type registry
 * (reusing the alias chain and cycle detection of resolveTypeName/resolveAliasInfo above, a second copy is
 * forbidden); c) broken chain/cycle/still unknown falls to Any, never fabricated. Pure logic, no caching: the registry
 * is supplied per workspace by the caller (definitionWorkspace.resolveEntityAnnotationType).
 */
export function resolveAnnotationTypeWithRegistry(
  raw: string,
  customTypes: readonly CustomTypeInfo[]
): string {
  const context = buildResolutionContext(customTypes);
  try {
    return resolveTypeName(raw.trim(), context);
  } catch {
    // cycle/empty target already recorded into poisoned per the B-ticket rule; fall back to Any here uniformly
    return PYTHON_TYPE_STUB_FALLBACK;
  }
}

/** Resolution result + honest Any reason (TYP-ARRAY ④): reason is always null when non-Any. */
export interface ResolvedAnnotationWithReason {
  annotation: string;
  /** Honest reason when the annotation falls to Any (cycle/missing/empty target); always null when non-Any */
  reason: string | null;
}

/**
 * Same resolution chain as resolveAnnotationTypeWithRegistry, additionally exposing the honest reason when
 * falling to Any (TYP-ARRAY ④: empty <of>/alias chain cycle/missing type → Any + reason, never fabricated).
 * Three reason sources: ① registry poisoned face (cycle/empty target/dependent cascade, already recorded per the
 * B-ticket rule); ② empty-target placeholder; ③ not in the registry → explicit "unresolved".
 */
export function resolveAnnotationTypeWithReason(
  raw: string,
  customTypes: readonly CustomTypeInfo[]
): ResolvedAnnotationWithReason {
  const context = buildResolutionContext(customTypes);
  const trimmed = raw.trim();
  let annotation: string;
  try {
    annotation = resolveTypeName(trimmed, context);
  } catch {
    annotation = PYTHON_TYPE_STUB_FALLBACK;
  }
  if (annotation !== PYTHON_TYPE_STUB_FALLBACK) {
    return { annotation, reason: null };
  }
  const poisoned = context.poisoned.get(trimmed);
  if (poisoned !== undefined) {
    return { annotation, reason: poisoned };
  }
  if (trimmed.length === 0 || trimmed === 'ALIAS') {
    return { annotation, reason: EMPTY_GUIDANCE_REASON };
  }
  return { annotation, reason: `类型 ${trimmed} 未在 types.xml/alias.xml 解析到,回退 Any` };
}

/**
 * def <Arg> sequence face: raw <Arg> text → Python annotation (ARRAY-ARG-INLAY).
 * The inlay/signature faces consumed the raw <Arg> text as a bare type name through
 * resolveTypeName, and an inline `<Arg> ARRAY <of>UINT8</of></Arg>` is not a bare
 * name (the structured `<of>` chain is lost on the raw text) -> the slot fell to Any
 * and emitted nothing. This entry recognizes the ARRAY container on the raw text
 * (line breaks/tabs collapse into single spaces first; the engine stores the direct
 * text, so multiple lines become a space-joined stream) and resolves the element
 * annotation through the same chain as the property face. The container wrapper is
 * FixedArray[T] (script::Sequence, fixedarray.h) -- the same surface as
 * resolveStructureElement; a bare `ARRAY` without `<of>` honestly falls to
 * `FixedArray[Any]` (same lossy face as the property chain), everything else hands
 * back to the normal name resolution.
 */
export function resolveArgTypeAnnotation(
  raw: string,
  customTypes: readonly CustomTypeInfo[]
): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  // Case-insensitive ARRAY detection (the doc comment has always claimed /i; a lowercase
  // `array <of>…` raw text previously missed this branch and the whole text went to name
  // resolution, landing on Any with the container lost).
  if (/^ARRAY\b/i.test(normalized)) {
    const context = buildResolutionContext(customTypes);
    const ofText = normalized.replace(/^ARRAY\s*/i, '');
    // Element text strips <of>…</of> tags OR a bare "of" separator word (raw text serialized
    // without tags, e.g. `ARRAY of DBID`); either way the remainder is the element type.
    const element = ofText
      .replace(/^<of>\s*/i, '')
      .replace(/\s*<\/of>\s*$/i, '')
      .replace(/^\bof\b\s*/i, '')
      .trim();
    if (element.length === 0) {
      return `FixedArray[${PYTHON_TYPE_STUB_FALLBACK}]`;
    }
    try {
      // nested ARRAY (`ARRAY <of> ARRAY <of>UINT8</of></of>`) recurses one layer per <of>,
      // same as parseArgType/resolveStructureElement; the element type unknown honestly
      // lands FixedArray[Any] (the wrapper is still true -- same face as the property chain)
      const elementAnnotation = /^ARRAY\b/i.test(element)
        ? resolveArgTypeAnnotation(element, customTypes)
        : resolveTypeName(element, context);
      return `FixedArray[${elementAnnotation}]`;
    } catch {
      return `FixedArray[${PYTHON_TYPE_STUB_FALLBACK}]`;
    }
  }
  return resolveTypeName(normalized, buildResolutionContext(customTypes));
}

/** Registry resolution context (KSEM-STRUCT-08: same-name dedupe shares one source with stub emission — addDataType
 * keeps first-seen, types.xml registers first and alias.xml arrives later; the old rule used a by-name Map with last-wins,
 * so two sources with one name gave the stub plan and the editor different picks and the stub diverged from the editor; poisoned/external are independent per resolution) */
function buildResolutionContext(customTypes: readonly CustomTypeInfo[]): ResolutionContext {
  const kept = dedupeCustomTypesByName(customTypes).kept;
  return {
    byName: new Map(kept.map(info => [info.name, info])),
    resolving: new Set(),
    poisoned: new Map(),
    referencedExternals: new Map()
  };
}

/**
 * Public resolution of the custom-type property face (same chain as stub emission, 2026-10-30 user order FIXED_DICT
 * sub-member inference): single property field → Python annotation. ARRAY fields resolve the element type via
 * typeStructure; aliases/builtins go through the same registry; broken chain/unknown falls to Any. The property face never hangs a bare name.
 */
export function resolveCustomTypePropertyAnnotation(
  property: CustomTypePropertyInfo,
  customTypes: readonly CustomTypeInfo[]
): string {
  const context = buildResolutionContext(customTypes);
  try {
    return propertyAnnotation(property, context);
  } catch {
    return PYTHON_TYPE_STUB_FALLBACK;
  }
}

/**
 * Dict method face of FIXED_DICT (user order 2026-10-30 map-type items()/keys()):
 * FIXED_DICT → TypedDict, a dict subclass at runtime, so engine-side property access to its dict methods
 * (items/keys/values/get) and field reads should both be inferable. Return types follow the typing view face:
 * items()→ItemsView[str, value union], keys()→KeysView[str], values()→ValuesView[value union],
 * get()→value union|None; value union = deduped union of all field annotations (empty fields → Any).
 */
const FIXED_DICT_DICT_METHODS: Record<string, (union: string) => string> = {
  items: union => `ItemsView[str, ${union}]`,
  keys: () => 'KeysView[str]',
  values: union => `ValuesView[${union}]`,
  get: union => `${union} | None`
};

export interface FixedDictMemberHit {
  /** Python annotation resolved for the member */
  annotation: string;
  /** Hit kind: field read (types.xml field) or dict method (dict view) */
  kind: 'field' | 'method';
}

/**
 * FIXED_DICT sub-member resolution (2026-10-30 user order): when the root type name is a FIXED_DICT,
 * a member name can hit a) a types.xml field name → field annotation; b) a dict method name (items/keys/
 * values/get) with isCall → view annotation. Field names win (a name shared with a dict method, e.g. values,
 * reads as a field); a hit returns the annotation and kind, a miss/non-FIXED_DICT root returns null
 * (no takeover, fall back to the root annotation). Pure logic: the registry is supplied per workspace by the caller.
 */
export function resolveFixedDictMember(
  rootTypeName: string,
  member: string,
  isCall: boolean,
  customTypes: readonly CustomTypeInfo[]
): FixedDictMemberHit | null {
  const trimmed = rootTypeName.trim();
  const info = customTypes.find(item => item.name === trimmed);
  if (!info || info.aliasType !== FIXED_DICT_TYPE_NAME) {
    return null;
  }
  const field = info.properties.find(property => property.name === member);
  if (field) {
    return {
      annotation: resolveCustomTypePropertyAnnotation(field, customTypes),
      kind: 'field'
    };
  }
  if (!isCall) {
    return null;
  }
  const method = FIXED_DICT_DICT_METHODS[member];
  if (!method) {
    return null;
  }
  const annotations = info.properties.map(property =>
    resolveCustomTypePropertyAnnotation(property, customTypes)
  );
  const unique = [...new Set(annotations)];
  const union = unique.length === 0 ? 'Any' : unique.length === 1 ? unique[0] : unique.join(' | ');
  return { annotation: method(union), kind: 'method' };
}

export interface PythonTypeStubPlanOptions {
  /** Names already emitted by other kbe_types partitions → module path (cross-module reference face) */
  externalModules?: ReadonlyMap<string, string>;
}

export function buildPythonTypeStubPlan(
  customTypes: readonly CustomTypeInfo[],
  options: PythonTypeStubPlanOptions = {}
): PythonTypeStubPlan {
  // Same-name dedupe (KSEM-STRUCT-08 unified rule; the engine datatypes.cpp addDataType errors on duplicate
  // names and refuses registration): types.xml registers first, alias.xml arrives later; a same-name later arrival voids the whole entry;
  // within either kind, first seen wins. Shares dedupeCustomTypesByName with registry extraction/interaction resolution chains.
  // IDX-REL-004: synthesized def inline FIXED_DICT entries go into the plan too — the registry name has been
  // flattened into a valid identifier by the merge face and cleared of declared-name collisions; emit directly here, the annotation face references
  // by the same name, no second naming scheme.
  const { kept: keptList, duplicates } = dedupeCustomTypesByName(customTypes);
  const kept = new Map<string, CustomTypeInfo>(keptList.map(info => [info.name, info]));
  const duplicateSkipped: PythonTypeStubSkipped[] = duplicates.map(info => {
    const winner = kept.get(info.name) as CustomTypeInfo;
    return {
      name: info.name,
      reason: `与 ${sourceLabelOf(winner.filePath)}:${winner.line} 同名,引擎 addDataType 拒绝重复注册,后到不发射`
    };
  });
  const sorted = keptList;
  const context: ResolutionContext = {
    byName: kept,
    resolving: new Set(),
    poisoned: new Map(),
    externalModules: options.externalModules,
    referencedExternals: new Map()
  };

  // Resolve alias entries first: the poison table records everything (cycle/empty target/cascade), class bodies reference it afterwards as the fallback.
  // After resolution an alias annotation contains only builtins/typing/class names/engine aliases, no mutual references; emit in name order
  // and the output is independent of input order.
  const aliases: PythonTypeStubAliasEntry[] = [];
  for (const info of sorted) {
    if (info.aliasType === FIXED_DICT_TYPE_NAME) {
      continue;
    }
    try {
      aliases.push({
        kind: 'alias',
        name: info.name,
        annotation: resolveAliasInfo(info, context),
        sourceLine: info.line,
        sourceFile: sourceLabelOf(info.filePath)
      });
    } catch {
      // failure already recorded in poisoned, do not emit this entry
    }
  }
  aliases.sort((left, right) => left.name.localeCompare(right.name));

  const classes: PythonTypeStubClassEntry[] = [];
  for (const info of sorted) {
    if (info.aliasType !== FIXED_DICT_TYPE_NAME) {
      continue;
    }
    classes.push({
      kind: 'class',
      name: info.name,
      synthetic: info.synthetic,
      properties: info.properties.map(property => ({
        name: property.name,
        annotation: propertyAnnotation(property, context)
      })),
      sourceLine: info.line,
      sourceFile: sourceLabelOf(info.filePath),
      propertySourceLines: Object.fromEntries(info.properties.map(property => {
        const sourceLine = property.typeLine ?? property.line;
        return [property.name, sourceLine === undefined ? null : sourceLine];
      }))
    });
  }

  const entries: PythonTypeStubEntry[] = [...classes, ...aliases];
  const skipped: PythonTypeStubSkipped[] = [
    ...[...duplicateSkipped].map(item => ({ ...item })),
    ...[...context.poisoned.entries()].map(([name, reason]) => ({ name, reason }))
  ].sort((left, right) => left.name.localeCompare(right.name));
  return {
    content: buildPythonTypeStubContent(entries, context.referencedExternals),
    entries,
    skipped
  };
}

/**
 * Full module text: the header declares artifact identity and a gitignore suggestion (deterministic, no timestamp),
 * class bodies first, then alias assignments (all fully resolved, in name order). Returns null for zero entries.
 */
export function buildPythonTypeStubContent(
  entries: readonly PythonTypeStubEntry[],
  externalImports: ReadonlyMap<string, string> = new Map()
): string | null {
  return renderPythonTypeStub(entries, externalImports, null, null)?.content ?? null;
}

/** KR-AUD-78: generated-doc line map — entry name → class/alias declaration line (0-based), class name →
 * property name → property line (0-based). The source mirror maps by exact line, no more hardcoded 0/2.
 * Returns null when content is null (zero entries). */
export interface PythonTypeStubLineMap {
  readonly entryLines: ReadonlyMap<string, number>;
  readonly propertyLines: ReadonlyMap<string, Readonly<Record<string, number>>>;
}

export function buildPythonTypeStubLineMap(
  entries: readonly PythonTypeStubEntry[],
  externalImports: ReadonlyMap<string, string> = new Map()
): PythonTypeStubLineMap | null {
  const entryLines = new Map<string, number>();
  const propertyLines = new Map<string, Record<string, number>>();
  const rendered = renderPythonTypeStub(entries, externalImports, (name, line) => {
    entryLines.set(name, line);
  }, (name, property, line) => {
    const bucket = propertyLines.get(name) ?? {};
    bucket[property] = line;
    propertyLines.set(name, bucket);
  });
  return rendered === null ? null : { entryLines, propertyLines };
}

interface RenderedPythonTypeStub {
  readonly content: string;
}

function renderPythonTypeStub(
  entries: readonly PythonTypeStubEntry[],
  externalImports: ReadonlyMap<string, string>,
  recordEntryLine: ((name: string, line: number) => void) | null,
  recordPropertyLine: ((name: string, property: string, line: number) => void) | null
): RenderedPythonTypeStub | null {
  if (entries.length === 0) {
    return null;
  }
  const lines = [
    '# KBE types.xml 自定义类型 → Python 类型桩(由 kode 扩展的',
    '# kbengine.python.exportTypeStubs 生成)。手工修改会在下次生成时被覆盖;',
    '# 默认目录 .kbengine/stubs 是 kode 管理目录,建议把 .kbengine/ 加入',
    '# .gitignore(生成物不入库)。用户自配目录里的同名文件按用户资产不动。',
    'from __future__ import annotations',
    '',
    'from typing import Any, Callable, Dict, List, Tuple, TypedDict, Union'
  ];
  lines.push('import KBEngine');
  // KBEngine import face (GEN-DEF-1b): Entity always imported; when the annotation face contains an ARRAY container
  // FixedArray is imported from KBEngine too (the real runtime container type, defined in KBEngine.pyi).
  const referencedKbeNames = new Set<string>(['Entity']);
  const referencedEngineAliases = new Set<string>();
  const collectEngineAliases = (annotation: string): void => {
    for (const alias of KBENGINE_TYPE_ALIASES) {
      if (new RegExp(`\\b${escapeRegExp(alias)}\\b`).test(annotation)) {
        referencedEngineAliases.add(alias);
      }
    }
    if (/\bFixedArray\b/.test(annotation)) {
      referencedKbeNames.add('FixedArray');
    }
    // GEN-DEF-1c: the VECTOR2/3/4 annotation face references KBEngine.Vector2/3/4; import them too.
    for (const name of ['Vector2', 'Vector3', 'Vector4']) {
      if (new RegExp(`\\b${name}\\b`).test(annotation)) {
        referencedKbeNames.add(name);
      }
    }
  };
  for (const entry of entries) {
    if (entry.kind === 'class') {
      for (const property of entry.properties) {
        collectEngineAliases(property.annotation);
      }
    } else {
      collectEngineAliases(entry.annotation);
    }
  }
  lines.push(`from KBEngine import ${[...referencedKbeNames].sort().join(', ')}`);
  if (referencedEngineAliases.size > 0) {
    lines.push(`from KBEngine import ${[...referencedEngineAliases].sort().join(', ')}`);
  }
  // Cross-module reference face (pyi ④): when an annotation references a name emitted by another kbe_types partition, import
  // grouped by module; same-dir merged partitions (types.xml+alias.xml) are excluded — references within the same file.
  if (externalImports.size > 0) {
    const byModule = new Map<string, string[]>();
    for (const [name, modulePath] of externalImports) {
      const list = byModule.get(modulePath) ?? [];
      list.push(name);
      byModule.set(modulePath, list);
    }
    for (const [modulePath, names] of [...byModule.entries()]
      .sort((left, right) => left[0].localeCompare(right[0]))) {
      lines.push(`from ${modulePath} import ${[...names].sort().join(', ')}`);
    }
  }
  for (const entry of entries) {
    lines.push('', '');
    if (entry.kind === 'class') {
      lines.push(`# source: ${entry.sourceFile ?? 'types.xml'}:${entry.sourceLine ?? 'unknown'}`);
      if (entry.synthetic) {
        lines.push(`# inline FIXED_DICT (synthetic, declared inline in a .def)`);
      }
      lines.push(`class ${entry.name}(TypedDict):`);
      recordEntryLine?.(entry.name, lines.length - 1);
      if (entry.properties.length === 0) {
        lines.push('    pass');
      } else {
        for (const property of entry.properties) {
          const sourceLine = entry.propertySourceLines?.[property.name];
          lines.push(`    # source: ${entry.sourceFile ?? 'types.xml'}:${sourceLine ?? 'unknown'}`);
          lines.push(`    ${property.name}: ${property.annotation}`);
          recordPropertyLine?.(entry.name, property.name, lines.length - 1);
        }
      }
    } else {
      lines.push(`# source: ${entry.sourceFile ?? 'types.xml'}:${entry.sourceLine ?? 'unknown'}`);
      lines.push(`${entry.name} = ${entry.annotation}`);
      recordEntryLine?.(entry.name, lines.length - 1);
      }
  }
  lines.push('');
  return { content: lines.join('\n') };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Runtime companion module file name, written beside each kbe_types.pyi */
export const KBE_RUNTIME_FILE_NAME = 'kbe_runtime.py';

/**
 * IDX-REL-004: kbe_runtime.py debug-assist layer generated from the FIXED_DICT
 * entries of one module group (declared types + inline FIXED_DICT synthetic
 * entries alike — both carry declaration-ordered properties):
 * - FIXED_DICT_FIELDS: type -> field tuple in declaration order;
 * - FIXED_DICT_DEFAULTS: type -> declared <Default> literal per field, only
 *   for literal-safe values (numbers / quoted strings / true-false); engine
 *   composite defaults (VECTOR3(...) etc.) are skipped, not guessed;
 * - repr_fixed_dict: debug repr with the type name and fields in declaration
 *   order, missing keys marked `<missing>`, undeclared keys `<unknown>`;
 * - ensure_fixed_dict: convenience factory filling declared defaults for
 *   missing keys, unknown keys rejected with the declared field list.
 *
 * Acceptance anchor: repr output contains the type name and the declared
 * field order. Returns null when the group has no FIXED_DICT entries (no
 * runtime file beside a class-less stub module).
 */
export function buildKbeRuntimeModule(
  customTypes: readonly CustomTypeInfo[]
): string | null {
  const fixedDicts = customTypes.filter(info => info.aliasType === FIXED_DICT_TYPE_NAME);
  if (fixedDicts.length === 0) {
    return null;
  }
  const fieldsLines = fixedDicts.map(info => {
    const names = info.properties.map(property => `'${escapeSingleQuoted(property.name)}'`);
    return `    '${escapeSingleQuoted(info.name)}': (${names.join(', ')}${names.length === 1 ? ',' : ''}),`;
  });
  const defaultsLines: string[] = [];
  for (const info of fixedDicts) {
    const defaults: string[] = [];
    for (const property of info.properties) {
      const literal = pythonLiteralOfDefault(property.defaultValue);
      if (literal !== null) {
        defaults.push(`'${escapeSingleQuoted(property.name)}': ${literal}`);
      }
    }
    if (defaults.length > 0) {
      defaultsLines.push(`    '${escapeSingleQuoted(info.name)}': {${defaults.join(', ')}},`);
    }
  }
  const lines: string[] = [
    '# Kode generated runtime helpers, paired with kbe_types.pyi.',
    '# Regenerated on types.xml / .def changes; do not edit by hand.',
    '',
    '# FIXED_DICT_FIELDS: type -> field names in declaration order.',
    'FIXED_DICT_FIELDS = {',
    ...fieldsLines,
    '}',
    '',
    '# FIXED_DICT_DEFAULTS: type -> {field: declared <Default> literal};',
    '# composite engine defaults are skipped (not guessed).',
    'FIXED_DICT_DEFAULTS = {',
    ...defaultsLines,
    '}',
    '',
    '',
    'def fixed_dict_fields(type_name):',
    '    """Field names of type_name in declaration order ([] when unknown)."""',
    '    return list(FIXED_DICT_FIELDS.get(type_name, ()))',
    '',
    '',
    'def repr_fixed_dict(value, type_name):',
    '    """Debug repr: type name + fields in declaration order.',
    '',
    '    Missing declared keys are marked <missing>; keys not in the',
    '    declaration are marked <unknown> (honest surface, no guessing).',
    '    """',
    '    fields = fixed_dict_fields(type_name)',
    '    parts = []',
    '    for field in fields:',
    '        if field in value:',
    "            parts.append('%s=%r' % (field, value[field]))",
    '        else:',
    "            parts.append('%s=<missing>' % field)",
    '    for field in value:',
    '        if field not in fields:',
    "            parts.append('%s=<unknown> %r' % (field, value[field]))",
    "    return '%s(%s)' % (type_name or type(value).__name__, ', '.join(parts))",
    '',
    '',
    'def ensure_fixed_dict(type_name, data):',
    '    """Convenience factory: fill declared defaults for missing keys.',
    '',
    '    Unknown keys raise KeyError with the declared field list; missing',
    '    keys without a declared default stay absent (the engine fills them).',
    '    """',
    '    fields = FIXED_DICT_FIELDS.get(type_name)',
    '    if fields is None:',
    "        raise KeyError('unknown FIXED_DICT type: %s' % type_name)",
    '    unknown = [key for key in data if key not in fields]',
    '    if unknown:',
    "        raise KeyError('%s fields are %s; unknown keys: %s' % (type_name, list(fields), unknown))",
    '    result = dict(FIXED_DICT_DEFAULTS.get(type_name, {}))',
    '    result.update(data)',
    '    return result',
    ''
  ];
  return lines.join('\n');
}

/** Single-quoted python string literal body (quotes/backslashes escaped) */
function escapeSingleQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * <Default> text -> safe python literal (null when not literal-safe):
 * integers, decimals, single/double-quoted strings, true/false. Engine
 * composite defaults (VECTOR3(...), tuples) are skipped honestly.
 */
function pythonLiteralOfDefault(text: string | undefined): string | null {
  const trimmed = text?.trim();
  if (!trimmed) {
    return null;
  }
  if (/^-?\d+$/.test(trimmed) || /^-?\d+\.\d+$/.test(trimmed)) {
    return trimmed;
  }
  if (trimmed === 'true' || trimmed === 'false') {
    return trimmed === 'true' ? 'True' : 'False';
  }
  if (
    trimmed.length >= 2 &&
    (trimmed.startsWith("'") && trimmed.endsWith("'") ||
      trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    const inner = trimmed.slice(1, -1);
    if (!inner.includes(trimmed[0]) && !inner.includes('\\')) {
      return `'${escapeSingleQuoted(inner)}'`;
    }
    return null;
  }
  return null;
}

/** writeModuleFile outcome: folded into the export loop's folder flags */
type ModuleFileOutcome = 'written' | 'unchanged' | 'user-owned' | 'failed';

/**
 * Shared write discipline for one stub module file (kbe_types.pyi and the
 * IDX-REL-004 kbe_runtime.py companion): user-owned dirs never overwrite an
 * existing file; kode-managed dirs rewrite only on content drift; read or
 * existence errors count as stale (rewrite); unwritable dirs report failure
 * without blocking the remaining files/folders.
 */
function writeModuleFile(
  deps: StubExportDeps,
  resolved: { dir: string; userOwned?: boolean; escapesWorkspace?: boolean },
  moduleKey: string,
  fileName: string,
  content: string,
  mkdirDone?: Set<string>
): ModuleFileOutcome {
  // Audit 2026-12-27 (out-of-bounds write): an escaping stub root, or a moduleKey/fileName
  // that is not a safe relative path, is refused before any disk touch.
  if (resolved.escapesWorkspace === true) {
    return 'failed';
  }
  if (moduleKey !== '' && !isSafeRelativePath(moduleKey)) {
    return 'failed';
  }
  if (!isSafeRelativePath(fileName)) {
    return 'failed';
  }
  const target = moduleKey === ''
    ? joinPathConfined(resolved.dir, fileName)
    : joinPathConfined(resolved.dir, moduleKey, fileName);
  if (target === null) {
    return 'failed';
  }
  // The confine anchor is the resolved stub dir itself: a user-configured absolute directory is
  // legitimate (see resolveStubDir), so what must hold is "nothing lands outside that directory".
  if (confineAbsolutePath(resolved.dir, target) === null) {
    return 'failed';
  }
  if (resolved.userOwned && deps.exists(target)) {
    return 'user-owned';
  }
  let unchanged = false;
  try {
    unchanged = deps.exists(target) && deps.readFile(target) === content;
  } catch {
    unchanged = false;
  }
  if (unchanged) {
    return 'unchanged';
  }
  try {
    const moduleDir = moduleKey === '' ? resolved.dir : joinPathConfined(resolved.dir, moduleKey);
    if (moduleDir === null) {
      return 'failed';
    }
    // One mkdir per module dir per folder pass: the .pyi and the runtime
    // companion share the dir, a second mkdir call would pollute call logs
    // that tests pin exactly.
    if (!mkdirDone || !mkdirDone.has(moduleDir)) {
      deps.mkdir(moduleDir);
      mkdirDone?.add(moduleDir);
    }
    deps.writeFile(target, content);
    return 'written';
  } catch {
    return 'failed';
  }
}

export interface PythonTypeStubExportOptions {
  roots?: ReadonlySet<string>;
  /** Pass true for activation-time auto export: zero notifications throughout; manual export from the command palette keeps announcing */
  silent?: boolean;
  /** Custom type source (test injection; the assembly layer uses definitionWorkspace.getCustomTypeInfos) */
  listCustomTypes?: (workspaceRoot: string) => CustomTypeInfo[];
}

/**
 * Per workspace, export types.xml custom types to kbe_types.pyi (B ticket: partition by mirror dir,
 * same-dir types.xml/alias.xml merge into one module, the mirrored scripts tree collected under a standalone
 * typings root, T-04 no same-dir sidecar), same discipline as exportKbeStubs: shares the
 * kbengine.python.stubExport switch; no custom types → no generation; a same-name file already in a user-configured
 * dir is skipped as user assets; default dir is zero-write on identical content, rewritten when stale; unwritable dir warns and continues
 * with the remaining folders. Returns the list of folder names actually written.
 */
export async function exportPythonTypeStubs(
  deps: StubExportDeps = fileSystemStubExportDeps,
  options: PythonTypeStubExportOptions = {}
): Promise<string[]> {
  const enabled = vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('python.stubExport', PYTHON_STUB_EXPORT_ENABLED_DEFAULT);
  if (!enabled) {
    if (!options.silent) {
      await vscode.window.showInformationMessage(
        'KBEngine 类型桩导出已关闭(kbengine.python.stubExport,与 KBEngine.pyi 存根共用开关)'
      );
    }
    return [];
  }
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => !options.roots || options.roots.has(f.uri.fsPath));
  if (folders.length === 0) {
    if (!options.silent) {
      await vscode.window.showInformationMessage('未打开工作区,跳过 KBEngine 类型桩导出');
    }
    return [];
  }
  const listCustomTypes = options.listCustomTypes ?? getCustomTypeInfos;
  const written: string[] = [];
  const failed: string[] = [];
  const skipped: string[] = [];
  for (const folder of folders) {
    const customTypes = listCustomTypes(folder.uri.fsPath);
    if (customTypes.length === 0) {
      skipped.push(`${folder.name}(无自定义类型(types.xml),无需类型桩)`);
      continue;
    }
    const resolved = resolveStubDir(folder.uri.fsPath, {
      setting: readStubDirSetting(),
      managedDir: resolveManagedDirName(readManagedDirSetting()).name,
      folders: [{ fsPath: folder.uri.fsPath, name: folder.name }],
      filePath: vscode.window.activeTextEditor?.document.fileName
    });
    // Audit 2026-12-27: an escaping stub root is reported, never written to.
    if (resolved.escapesWorkspace === true) {
      failed.push(`${folder.name}(存根目录 ${resolved.dir} 含 .. 穿越片段,拒绝写入)`);
      continue;
    }
    let folderWritten = false;
    let folderFailed = false;
    // One mkdir per directory (see writeModuleFile): .pyi and kbe_runtime.py share a directory,
    // repeated mkdir would pollute the per-call asserted directory list
    const mkdirDone = new Set<string>();
    // Two-pass resolution (pyi ④): first build each module's plan grouped by mirror dir to get emitted names, then take "names"
    // other modules emitted" as the cross-module reference face and re-resolve — references only change header imports, not
    // the entry face; entries are identical across both passes.
    const moduleGroups = groupCustomTypesByModule(customTypes, folder.uri.fsPath);
    const firstPass = new Map<string, PythonTypeStubPlan>();
    for (const [moduleKey, group] of moduleGroups) {
      firstPass.set(moduleKey, buildPythonTypeStubPlan(group));
    }
    const emittedOwner = new Map<string, string>();
    for (const [moduleKey, plan] of firstPass) {
      for (const entry of plan.entries) {
        if (!emittedOwner.has(entry.name)) {
          emittedOwner.set(entry.name, moduleKey);
        }
      }
    }
    for (const [moduleKey, basePlan] of firstPass) {
      const externalModules = new Map<string, string>();
      for (const [name, ownerKey] of emittedOwner) {
        if (ownerKey !== moduleKey) {
          externalModules.set(name, kbeTypesModuleOfKey(ownerKey));
        }
      }
      const plan = externalModules.size > 0
        ? buildPythonTypeStubPlan(moduleGroups.get(moduleKey)!, { externalModules })
        : basePlan;
      // when the whole module is skipped (cycle/empty target), no file is written
      if (plan.content === null) {
        continue;
      }
      const outcome = writeModuleFile(
        deps, resolved, moduleKey, PYTHON_TYPE_STUB_FILE_NAME, plan.content, mkdirDone
      );
      if (outcome === 'written') {
        folderWritten = true;
      } else if (outcome === 'failed') {
        folderFailed = true;
      } else if (outcome === 'user-owned') {
        skipped.push(`${folder.name}(${joinPath(resolved.dir, moduleKey, PYTHON_TYPE_STUB_FILE_NAME)} 已存在,按用户资产不覆盖)`);
      }
      // IDX-REL-004: the kbe_runtime.py companion module (debug helper layer) — same dir, same discipline
      // (zero-write on identical content/user assets untouched/unwritable dir warns and continues); empty FD entries write no
      // file; written after the .pyi so the first-write slot of existing per-write assertions stays kbe_types.pyi
      const runtimeContent = buildKbeRuntimeModule(moduleGroups.get(moduleKey)!);
      if (runtimeContent !== null) {
        const runtimeOutcome = writeModuleFile(
          deps, resolved, moduleKey, KBE_RUNTIME_FILE_NAME, runtimeContent, mkdirDone
        );
        if (runtimeOutcome === 'written') {
          folderWritten = true;
        } else if (runtimeOutcome === 'failed') {
          folderFailed = true;
        } else if (runtimeOutcome === 'user-owned') {
          skipped.push(`${folder.name}(${KBE_RUNTIME_FILE_NAME} 已存在,按用户资产不覆盖)`);
        }
      }
    }
    if (folderWritten) {
      written.push(folder.name);
    }
    if (folderFailed) {
      failed.push(folder.name);
    }
  }
  if (skipped.length > 0 && !options.silent) {
    await vscode.window.showInformationMessage(`KBEngine 类型桩导出已跳过:${skipped.join(';')}`);
  }
  if (failed.length > 0 && !options.silent) {
    await vscode.window.showWarningMessage(
      `KBEngine 类型桩导出失败(目录不可写?): ${failed.join('、')}`
    );
  }
  if (written.length > 0 && !options.silent) {
    await vscode.window.showInformationMessage(
      `已为 ${written.join('、')} 导出 kbe_types.pyi 类型桩(按镜像目录分件,同目录 types.xml/alias.xml 合并,FIXED_DICT→TypedDict、别名解析到内建再映射,配合 extraPaths 接线供 Python 扩展解析)`
    );
  }
  return written;
}

/**
 * Test seam for setupTypeStubRegeneration: drives the regeneration directly
 * (production events arrive from the real watchers' globs and call the same
 * regenerate; the aggregate exists so tests can fire both arms through one
 * handle that is also pushed into context.subscriptions).
 */
export interface TypeStubRegenerationHandle {
  fireChange(uri: vscode.Uri): void;
  fireCreate(uri: vscode.Uri): void;
  fireDelete(uri: vscode.Uri): void;
  dispose(): void;
}

/**
 * types.xml/.def watcher auto-regeneration (def-pyi-stubs §4 phase 2 + IDX-REL-004):
 * silently re-export the .pyi partitions after types.xml save/create/delete; since IDX-REL-004 .def is
 * also a content source of kbe_types.pyi (synthesized inline FIXED_DICT entries), so .def add/remove/change
 * triggers too. No debounce, no extra switch — the export function carries its own `kbengine.python.stubExport`
 * gate (turning it off stops everything), and content determinism plus the zero-write discipline make repeated
 * triggers side-effect free; snapshots read disk directly every time, so events read fresh content on arrival,
 * no cache race. Honest boundary: alias.xml is also a registry source but this watcher does not watch it
 * (pre-existing boundary, not introduced by this batch); stub refresh after an alias change still goes through activation-time export/manual command; writing its own artifacts does not re-trigger itself (.pyi not watched).
 */
export function setupTypeStubRegeneration(
  context: vscode.ExtensionContext,
  deps: StubExportDeps = fileSystemStubExportDeps,
  listCustomTypes?: (workspaceRoot: string) => CustomTypeInfo[]
): TypeStubRegenerationHandle {
  const typesWatcher = vscode.workspace.createFileSystemWatcher('**/types.xml');
  const defWatcher = vscode.workspace.createFileSystemWatcher('**/*.def');
  const regenerateFor = (pattern: string): ((uri?: vscode.Uri) => void) => {
    const isExcluded = createWatcherPathFilter(pattern);
    return uri => {
      if (uri && isExcluded(uri.fsPath)) return;
      void exportPythonTypeStubs(deps, { silent: true, listCustomTypes });
    };
  };
  const regenerateTypes = regenerateFor('**/types.xml');
  const regenerateDefs = regenerateFor('**/*.def');
  typesWatcher.onDidChange(regenerateTypes);
  typesWatcher.onDidCreate(regenerateTypes);
  typesWatcher.onDidDelete(regenerateTypes);
  defWatcher.onDidChange(regenerateDefs);
  defWatcher.onDidCreate(regenerateDefs);
  defWatcher.onDidDelete(regenerateDefs);
  context.subscriptions.push(typesWatcher, defWatcher);
  const handle: TypeStubRegenerationHandle = {
    fireChange: (uri?: vscode.Uri) => regenerateTypes(uri),
    fireCreate: (uri?: vscode.Uri) => regenerateTypes(uri),
    fireDelete: (uri?: vscode.Uri) => regenerateTypes(uri),
    dispose: () => {
      typesWatcher.dispose();
      defWatcher.dispose();
    }
  };
  context.subscriptions.push(handle);
  return handle;
}
