/**
 * Entity built-in property table (user order 2026-10-21, implementation sheet
 * docs/review/2026-10-21-entity-builtin-properties.md section 4): the
 * `self.<property>` hover/completion data source, faceted by component. Pure
 * logic layer; does not import vscode/entityMapping.
 *
 * All data is evidenced from in-repo fact sources, zero invented:
 * - Read/write-ness and the engine registration face -> report section 2
 *   (file:line recorded in each entry's source);
 * - Types -> the corrected engine pyi under
 *   docs/reference/kbengine-typings-2026-10-21/ (process Entity: id: int /
 *   position getter: Vector3 / shouldAutoBackup: Union[bool, int] etc.; the
 *   client-face bots Entity: velocity: float / clientapp: Any).
 *
 * Component-face decision (section 4-3): the base/cell/client directory-domain
 * rules share the same source as entityMapping's
 * scriptFoldersForRole/getSectionFolder; def attribution comes from the
 * EntityMappingManager owner-file section position (wired in
 * languageProviders; this module only receives results).
 * Neither the directory nor the def attribution can decide -> non-entity
 * scripts are not taken over; decided an entity but the face is ambiguous ->
 * only the 3 macro-common entries are offered.
 */

import { maskPythonNonCode } from './pythonLexicalMask';
import { pythonProcessFromPath } from './pythonProcess';

/** Component face (report section 2: baseapp/cellapp/client each carry their own getset table) */
export type EntityComponentFace = 'baseapp' | 'cellapp' | 'client';

export interface EntityBuiltinProperty {
  /** Property name (the engine-registered name) */
  name: string;
  /** true = GET only (read-only); false = GET+SET (writable) */
  readonly: boolean;
  /** Script-visible type (aligned with the corrected pyi) */
  type: string;
  /** Engine evidence (report section 2 file:line) */
  source: string;
}

/**
 * The 3 macro-common entries (report section 2.1: lib/entitydef/entity_macro.h:33-35,
 * inherited by every entity class). The fallback set when the face cannot be
 * decided (user order item 4).
 */
export const ENTITY_BUILTIN_COMMON_PROPERTIES: readonly EntityBuiltinProperty[] = [
  { name: 'id', readonly: true, type: 'int', source: 'lib/entitydef/entity_macro.h:33' },
  { name: 'isDestroyed', readonly: true, type: 'bool', source: 'lib/entitydef/entity_macro.h:34' },
  { name: 'className', readonly: true, type: 'str', source: 'lib/entitydef/entity_macro.h:35' }
];

const BASEAPP_FACE_PROPERTIES: readonly EntityBuiltinProperty[] = [
  ...ENTITY_BUILTIN_COMMON_PROPERTIES,
  { name: 'cell', readonly: true, type: 'Union[EntityCall, None]', source: 'server/baseapp/entity.cpp:36' },
  { name: 'client', readonly: true, type: 'Union[EntityCall, None]', source: 'server/baseapp/entity.cpp:37' },
  { name: 'databaseID', readonly: true, type: 'int', source: 'server/baseapp/entity.cpp:38' },
  { name: 'databaseInterfaceName', readonly: true, type: 'str', source: 'server/baseapp/entity.cpp:39' },
  { name: 'shouldAutoBackup', readonly: false, type: 'Union[bool, int]', source: 'server/baseapp/entity.cpp:40' },
  { name: 'shouldAutoArchive', readonly: false, type: 'Union[bool, int]', source: 'server/baseapp/entity.cpp:41' }
];

const CELLAPP_FACE_PROPERTIES: readonly EntityBuiltinProperty[] = [
  ...ENTITY_BUILTIN_COMMON_PROPERTIES,
  { name: 'base', readonly: true, type: 'Union[EntityCall, None]', source: 'server/cellapp/entity.cpp:74' },
  { name: 'client', readonly: true, type: 'Union[EntityCall, None]', source: 'server/cellapp/entity.cpp:75' },
  { name: 'allClients', readonly: true, type: 'Any', source: 'server/cellapp/entity.cpp:76' },
  { name: 'otherClients', readonly: true, type: 'Any', source: 'server/cellapp/entity.cpp:77' },
  { name: 'isWitnessed', readonly: true, type: 'bool', source: 'server/cellapp/entity.cpp:78' },
  { name: 'hasWitness', readonly: true, type: 'bool', source: 'server/cellapp/entity.cpp:79' },
  { name: 'isOnGround', readonly: true, type: 'bool', source: 'server/cellapp/entity.cpp:80' },
  { name: 'spaceID', readonly: true, type: 'int', source: 'server/cellapp/entity.cpp:81' },
  { name: 'layer', readonly: false, type: 'int', source: 'server/cellapp/entity.cpp:82' },
  { name: 'position', readonly: false, type: 'Vector3', source: 'server/cellapp/entity.cpp:83' },
  { name: 'direction', readonly: false, type: 'Vector3', source: 'server/cellapp/entity.cpp:84' },
  { name: 'topSpeed', readonly: false, type: 'float', source: 'server/cellapp/entity.cpp:85' },
  { name: 'topSpeedY', readonly: false, type: 'float', source: 'server/cellapp/entity.cpp:86' },
  { name: 'controlledBy', readonly: false, type: 'Any', source: 'server/cellapp/entity.cpp:87' },
  { name: 'volatileInfo', readonly: false, type: 'Any', source: 'server/cellapp/entity.cpp:88' }
];

/**
 * Client face: the four client-macro entries (report section 2.1 client macro
 * block :56-61) instead of the server's 3 macro-common ones, plus the six
 * entries from lib/client_lib/entity.cpp:41-46.
 */
const CLIENT_FACE_PROPERTIES: readonly EntityBuiltinProperty[] = [
  { name: 'id', readonly: true, type: 'int', source: 'lib/entitydef/entity_macro.h:58' },
  { name: 'spaceID', readonly: true, type: 'int', source: 'lib/entitydef/entity_macro.h:59' },
  { name: 'isDestroyed', readonly: true, type: 'bool', source: 'lib/entitydef/entity_macro.h:60' },
  { name: 'className', readonly: true, type: 'str', source: 'lib/entitydef/entity_macro.h:61' },
  { name: 'base', readonly: true, type: 'Union[EntityCall, None]', source: 'lib/client_lib/entity.cpp:41' },
  { name: 'cell', readonly: true, type: 'Union[EntityCall, None]', source: 'lib/client_lib/entity.cpp:42' },
  { name: 'clientapp', readonly: true, type: 'Any', source: 'lib/client_lib/entity.cpp:43' },
  { name: 'position', readonly: false, type: 'Vector3', source: 'lib/client_lib/entity.cpp:44' },
  { name: 'direction', readonly: false, type: 'Vector3', source: 'lib/client_lib/entity.cpp:45' },
  { name: 'velocity', readonly: false, type: 'float', source: 'lib/client_lib/entity.cpp:46' }
];

/** The face's full property set (already includes its macro-common/client-macro entries; face=null -> the 3 macro-common) */
export function getEntityBuiltinPropertiesForFace(
  face: EntityComponentFace | null
): readonly EntityBuiltinProperty[] {
  switch (face) {
    case 'baseapp':
      return BASEAPP_FACE_PROPERTIES;
    case 'cellapp':
      return CELLAPP_FACE_PROPERTIES;
    case 'client':
      return CLIENT_FACE_PROPERTIES;
    default:
      return ENTITY_BUILTIN_COMMON_PROPERTIES;
  }
}

/**
 * Directory domain -> component face: any of base/cell/client appearing as a
 * path segment assigns the face (the same rule as entityMapping
 * collectAllPythonMethodHits' domain directory gate: filePath is split by
 * path.sep and judged with includes). Undecidable -> null (left to def
 * attribution or the fallback). The process-directory mapping reuses
 * pythonProcess; bots/client use the client entity face.
 */
export function resolveEntityComponentFaceFromPath(filePath: string): EntityComponentFace | null {
  const role = pythonProcessFromPath(filePath);
  return role === 'base' ? 'baseapp' : role === 'cell' ? 'cellapp' :
    role === 'client' || role === 'bots' ? 'client' : null;
}

export interface EntityBuiltinPropertyHit {
  /** Effective face (null = face undecided; only the 3 macro-common domain matches) */
  face: EntityComponentFace | null;
  property: EntityBuiltinProperty;
}

/**
 * `self.<property>` hit resolution (user order items 2 and 4):
 * - pathFace and defFaces both empty -> non-entity script -> null (no takeover);
 * - the directory domain decides the face first; without one, a unique def
 *   face takes effect, multiple ambiguous faces -> only the 3 macro-common are queried;
 * - the face lacks this property -> null (falls back to the existing hover
 *   chain, never shadowing def properties/ordinary symbols).
 */
export function resolveEntityBuiltinPropertyHit(
  attributeName: string,
  pathFace: EntityComponentFace | null,
  defFaces: readonly EntityComponentFace[] | null
): EntityBuiltinPropertyHit | null {
  const isEntityScript = pathFace !== null || (defFaces !== null && defFaces.length > 0);
  if (!isEntityScript) {
    return null;
  }
  const face =
    pathFace ??
    (defFaces !== null && defFaces.length === 1 ? defFaces[0] : null);
  const property =
    getEntityBuiltinPropertiesForFace(face).find(item => item.name === attributeName) ?? null;
  return property ? { face, property } : null;
}

/**
 * Single detail formatter (user order 2026-10-21 form-upgrade sheet item 1):
 * the hover first line and the completion detail share one "face - read/write"
 * short phrase, so the two cannot drift; the type segment is taken by the
 * caller per use (hover splices it into `**self.<name>: <type>**`, completion
 * puts it in the label's right-hand description).
 */
export function formatEntityBuiltinPropertyDetail(
  face: EntityComponentFace | null,
  property: EntityBuiltinProperty
): string {
  const faceLabel = face ?? '公共';
  return `${faceLabel}面 · ${property.readonly ? '只读' : '可写'}`;
}

/**
 * The "infer before showing" gate (user order 2026-10-21): a type face at Any
 * means the engine-side provable type chain is broken
 * (allClients/otherClients/controlledBy/volatileInfo/clientapp etc.); all
 * three hint faces degrade to no hint (never `: Any`, never an empty type);
 * the data table keeps the Any fact slot, and the pyi generation is not
 * subject to this gate (still emits Any per PYTHON_TYPE_STUB_FALLBACK).
 */
export function hasKnownEntityBuiltinPropertyType(property: EntityBuiltinProperty): boolean {
  return property.type !== '' && property.type !== 'Any';
}

/** Name+type one-piece segment (hover first line): `**self.<name>: <type>** — <face> face · read-only/writable`;
 * an Any slot (unknown) shows no type segment: `**self.<name>** — ...` (degrades to no hint) */
export function formatEntityBuiltinPropertyHeadline(
  name: string,
  face: EntityComponentFace | null,
  property: EntityBuiltinProperty
): string {
  const typeSegment = hasKnownEntityBuiltinPropertyType(property) ? `: ${property.type}` : '';
  return `**self.${name}${typeSegment}** — ${formatEntityBuiltinPropertyDetail(face, property)}`;
}

/** Inline inlay target: a single-segment `self.<builtin property>` access within one line (hit resolution result + range) */
export interface EntityBuiltinPropertyInlayTarget {
  /** Line number (zero-based) */
  line: number;
  /** Property-name segment start (zero-based) */
  character: number;
  /** Property-name segment end (zero-based, exclusive; the inlay hangs after it) */
  endCharacter: number;
  /** Effective face (null = the 3 macro-common domain) */
  face: EntityComponentFace | null;
  property: EntityBuiltinProperty;
}

/**
 * Inline type-hint target collection (form-upgrade sheet item 3): scans each
 * line for a single-segment `self.<property>` (same gate as hover: fullPath
 * has no second segment; multi-segment `self.cell.X` etc. are not taken
 * over); hits share the same source as hover (resolveEntityBuiltinPropertyHit).
 */
export function collectEntityBuiltinPropertyInlayTargets(
  lines: readonly string[],
  pathFace: EntityComponentFace | null,
  defFaces: readonly EntityComponentFace[] | null
): EntityBuiltinPropertyInlayTarget[] {
  const targets: EntityBuiltinPropertyInlayTarget[] = [];
  const pattern = /\bself\.(\w+)(?![\w.])/g;
  // KR-AUD-62: matching runs over the lexically masked text (comments/strings replaced with same-length fill; line/column offsets unchanged) —
  // matching the raw lines would produce builtin-property hints inside comment/string mentions. Mask the whole text once.
  const maskedLines = maskPythonNonCode(lines.join('\n')).split('\n');
  for (let line = 0; line < maskedLines.length; line += 1) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(maskedLines[line])) !== null) {
      const attributeName = match[1];
      const hit = resolveEntityBuiltinPropertyHit(attributeName, pathFace, defFaces);
      if (!hit) {
        continue;
      }
      const nameStart = match.index + match[0].length - attributeName.length;
      targets.push({
        line,
        character: nameStart,
        endCharacter: nameStart + attributeName.length,
        face: hit.face,
        property: hit.property
      });
    }
  }
  return targets;
}
