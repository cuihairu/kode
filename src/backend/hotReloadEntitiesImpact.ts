/**
 * RUST-399 (HR-HASH-012): entities.xml registration entry changes -> affected-entity annotation and
 * registration version status report. The registry is an engine load-time structural face: Python reload cannot replace a registry
 * change (by default no Python hot-reload request is sent in place of a structural change), this module only produces the report.
 *
 * Criteria:
 * - entity registration = every child element of the entities.xml <root> (element name = entity registration name;
 *   attributes hasBase/hasCell/hasClient/config and child elements enter the shape together; a registration attribute change
 *   is a registration entry change).
 * - registration entry change = add/remove/shape change of an entity registration; shape = normalised structure serialisation (same
 *   discipline as hotReloadDefStructure.structuralNodeFingerprint / RUST-398:
 *   comments/whitespace removed, children sorted, attributes in the shape) -- comments/whitespace/reordering are non-structural.
 * - version status = registry level: a registration entry change is a change of the engine's entity registry version (the engine reads
 *   entities.xml at load time to define the registry; additions/removals/attribute binding changes all need a restart to load, Python
 *   reload does not replace it); affected entities = the change set named item by item, including the registration attribute delta.
 * - changes to the entity attributes hasBase/hasCell/hasClient directly change the engine's decision on the existence of that
 *   entity's parts (a config change rebinds the default config set) -- all annotated as registration entry changes.
 *
 * Pure logic, no vscode/fs dependency, driven directly by unit tests; execution orchestration belongs to the hotReload pipeline caller.
 */

import { getDirectChildElements, tryParseDefDocument, type DefElementNode } from './defParser';

export interface EntityRegistration {
  name: string;
  /** Normalised structural shape (attributes + child elements, comments/whitespace removed, children sorted): change = registration entry change */
  shape: string;
  /** Registration attribute snapshot (hasBase/hasCell/hasClient/config/...), for the report to echo the delta */
  attributes: Readonly<Record<string, string>>;
}

export type EntityChangeKind = 'added' | 'removed' | 'changed';

export interface EntityRegistrationChange {
  name: string;
  change: EntityChangeKind;
  /** Change description (same source for echo/report, including the registration attribute delta) */
  reason: string;
}

export interface EntitiesImpactReport {
  /** Entity registration entry changes item by item (add/remove/shape change) */
  readonly changedEntities: EntityRegistrationChange[];
  readonly totalEntityCount: number;
  readonly changedEntityCount: number;
  /** Any registration entry change -> engine registry version change, restart needed, no automatic hot reload */
  readonly anyAffected: boolean;
  /** Registry version status (load-time structural face, Python reload does not replace it) */
  readonly versionStatus: string;
}

/** Registration attribute snapshot (values as strings; a missing attribute recorded as '(none)') */
const attributesOf = (element: DefElementNode): Record<string, string> => {
  const attributes: Record<string, string> = {};
  for (const [key, value] of Object.entries(element.attributes)) {
    attributes[key] = value;
  }
  return attributes;
};

/**
 * Normalised structure serialisation (same discipline as hotReloadTypesImpact.structuralShape):
 * recursive element name + text, comments/whitespace removed, children sorted -- comments/whitespace/reordering produce no difference,
 * a change of structure, attributes or text does.
 */
const structuralShape = (element: DefElementNode): string => {
  const parts: string[] = [];
  // attributes enter the shape: changing config in `<Avatar config="kbengine_avatar_defaults"/>` rebinds the
  // default config set; ignoring attributes would judge a registration change as unchanged.
  for (const [key, value] of Object.entries(element.attributes)) {
    parts.push(`${key}=${value}`);
  }
  for (const child of element.children) {
    if (child.kind === 'text') {
      const text = child.text.trim();
      if (text) {
        parts.push(text);
      }
    } else {
      parts.push(`${child.name}{${structuralShape(child)}}`);
    }
  }
  return parts.sort().join('|');
};

/** Registration attribute delta: the two attribute tables compared key by key, missing recorded as '(none)' */
const attributeDelta = (
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>
): string => {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const deltas: string[] = [];
  for (const key of keys) {
    const beforeValue = before[key] ?? '(无)';
    const afterValue = after[key] ?? '(无)';
    if (beforeValue !== afterValue) {
      deltas.push(`${key}: ${beforeValue} → ${afterValue}`);
    }
  }
  return deltas.join(',');
};

/**
 * Parse entities.xml -> entity registry (registration name -> registration entry). No parsable root = empty table
 * (honest, no invented registrations); the first of duplicate registration names wins (same criteria as BTreeMap entry/or_insert).
 */
export function parseEntityRegistrations(entitiesXml: string): Map<string, EntityRegistration> {
  const document = tryParseDefDocument(entitiesXml);
  const root = document?.root ?? null;
  const table = new Map<string, EntityRegistration>();
  if (!root) {
    return table;
  }
  for (const child of getDirectChildElements(root)) {
    if (!table.has(child.name)) {
      table.set(child.name, {
        name: child.name,
        shape: structuralShape(child),
        attributes: attributesOf(child)
      });
    }
  }
  return table;
}

export interface EntitiesImpactInput {
  /** entities.xml text before the change */
  readonly beforeEntitiesXml: string;
  /** entities.xml text after the change */
  readonly afterEntitiesXml: string;
}

/**
 * entities.xml entity registration entry change impact report (HR-HASH-012). Change set = add/remove/shape change;
 * version status = registry level (any registration entry change = engine entity registry version change, restart needed to load,
 * Python reload does not replace a registry change).
 */
export function analyzeEntitiesImpact(input: EntitiesImpactInput): EntitiesImpactReport {
  const before = parseEntityRegistrations(input.beforeEntitiesXml);
  const after = parseEntityRegistrations(input.afterEntitiesXml);
  const names = new Set<string>([...before.keys(), ...after.keys()]);

  const changedEntities: EntityRegistrationChange[] = [];
  for (const name of [...names].sort()) {
    const beforeReg = before.get(name);
    const afterReg = after.get(name);
    if (!beforeReg) {
      changedEntities.push({
        name,
        change: 'added',
        reason: `实体注册新增: ${name}(引擎按装载期注册表创建/校验该类型,新增注册需重启加载)`
      });
    } else if (!afterReg) {
      changedEntities.push({
        name,
        change: 'removed',
        reason: `实体注册删除: ${name}(注册表不再含该类型,运行期实例与注册表脱离,需重启加载)`
      });
    } else if (beforeReg.shape !== afterReg.shape) {
      const delta = attributeDelta(beforeReg.attributes, afterReg.attributes);
      changedEntities.push({
        name,
        change: 'changed',
        reason: delta
          ? `实体注册变化: ${name}(注册属性 ${delta})`
          : `实体注册变化: ${name}(子元素注册结构变化)`
      });
    }
  }

  const versionStatus =
    '实体注册表版本变化(引擎装载期读 entities.xml 定注册表;Python reload 不替代注册表变更,需重启加载)';

  return {
    changedEntities,
    totalEntityCount: names.size,
    changedEntityCount: changedEntities.length,
    anyAffected: changedEntities.length > 0,
    versionStatus
  };
}

/** Impact report echo line (shown directly on the detail face) */
export function formatEntitiesImpactReport(report: EntitiesImpactReport): string {
  if (report.changedEntities.length === 0) {
    return 'entities.xml 无实体注册项变化';
  }
  const lines = report.changedEntities.map(change => change.reason).join(';');
  return `entities.xml 注册变化: ${lines};受影响 ${report.changedEntityCount}/${report.totalEntityCount} 个实体(${report.versionStatus})`;
}
