/**
 * Entity architecture flow-graph data model (batch 124).
 *
 * Answers one question: what happens to an entity from client to server —
 *   (1) which server methods the client can call (call direction decided by <Exposed>);
 *   (2) which properties auto-sync to baseapp / cellapp / the client (direction and audience decided
 *       by the <Flags> bits);
 *   (3) which properties land in the database (<Persistent>).
 *
 * Semantics and provenance all align with the engine source (kbe/src/..., file:line in each
 * ED_FLAG constant and the CITATIONS comments); this layer never invents rules:
 *   - Bit truth values      the 8 ED_FLAG_* enums at entitydef/common.h L19-28
 *   - Flag-name->bit map    g_entityFlagMapping's 12 spellings at entitydef/entitydef.cpp L161-174
 *   - Domain member masks   common.h L41-55 (BASE/CELL/CLIENT_DATA_FLAGS and the three BROADCAST_*)
 *   - Domain registration   entitydef.cpp L1150-1168 (setBase/setCell/setClient by mask bits)
 *   - cell->base backup     cellapp/entity.cpp L1129-1139 backupCellData->addCellDataToStream,
 *                           message BaseappInterface::onBackupEntityCellData (L1170) -> baseapp.cpp L4674
 *   - Property change push  baseapp/entity.cpp L128 (ED_FLAG_BASE_AND_CLIENT gate) -> L137
 *                           ClientInterface::onUpdatePropertys; cellapp/entity.cpp L721 (other clients),
 *                           L851 (own client), L863 (the same client message)
 *   - Method exposure gate  baseapp/entity.cpp L960, cellapp/entity.cpp L963 (not exposed -> rejected)
 *   - Client callback entry client_lib/client_interface.h L81 onRemoteMethodCall
 */

import type {
  DefinitionMethod,
  DefinitionProperty,
  ResolvedDefinitionSemantics
} from './definitionSemantics';

/** Flow-graph participants. */
export type FlowActor = 'client' | 'base' | 'cell' | 'db' | 'aoi';

export const FLOW_ACTORS: FlowActor[] = ['client', 'base', 'cell', 'aoi', 'db'];

export const FLOW_ACTOR_LABELS: Record<FlowActor, string> = {
  client: '客户端实体',
  base: 'baseapp 实体',
  cell: 'cellapp 实体',
  aoi: '空间广播（其它 cell / 其它客户端）',
  db: 'dbmgr（MySQL）'
};

/** Engine provenance: the source line behind one edge or one note. */
export interface FlowCitation {
  file: string;
  line: number;
  note: string;
}

/** One member on an edge (method or property), with its declaration origin; clicking jumps back to the declaration line. */
export interface FlowMember {
  name: string;
  kind: 'method' | 'property';
  /** Property: the normalized flag string; empty for methods. */
  flags?: string;
  /** Method: the <Exposed> boolean; empty for properties. */
  exposed?: boolean;
  /** Property: the <Persistent> value; empty for methods. */
  persistent?: boolean;
  /** The child structure path of a container property (ARRAY's `[].value`, FIXED_DICT's sub-keys). */
  structure?: string[];
  /** Declaration origin label (local / interface / parent / component + owner). */
  source: string;
  /** Declaration file (the def itself or an ancestor/interface/component def along the inheritance chain). */
  filePath: string;
  line: number;
}

export type FlowEdgeKind = 'method' | 'property' | 'persistence';

export interface FlowEdge {
  id: string;
  from: FlowActor;
  to: FlowActor;
  kind: FlowEdgeKind;
  /** One-sentence semantics: why this edge exists and under what condition it fires. */
  semantic: string;
  /** The flag set driving this edge (property edges; empty for method edges). */
  flags: string[];
  members: FlowMember[];
  citations: FlowCitation[];
}

/** Methods the client cannot call: no edge drawn, listed separately with the engine's rejection site. */
export interface FlowBlockedCall {
  method: string;
  section: 'BaseMethods' | 'CellMethods';
  source: string;
  filePath: string;
  line: number;
  reason: string;
  citation: FlowCitation;
}

export interface EntityFlowStats {
  properties: number;
  methods: number;
  exposedCalls: number;
  clientCallbacks: number;
  persistentProperties: number;
  blockedCalls: number;
}

export interface EntityFlowGraph {
  entityName: string;
  defFilePath: string;
  /** Whether the entity has a cell face (entities.xml hasCell or a cell script exists). */
  hasCell: boolean;
  actors: FlowActor[];
  edges: FlowEdge[];
  blocked: FlowBlockedCall[];
  stats: EntityFlowStats;
}

/** The bit truth values at entitydef/common.h L19-28. */
export const ED_FLAG_BITS = {
  CELL_PUBLIC: 0x00000001,
  CELL_PRIVATE: 0x00000002,
  ALL_CLIENTS: 0x00000004,
  CELL_PUBLIC_AND_OWN: 0x00000008,
  OWN_CLIENT: 0x00000010,
  BASE_AND_CLIENT: 0x00000020,
  BASE: 0x00000040,
  OTHER_CLIENTS: 0x00000080
} as const;

/** common.h L41 BASE | BASE_AND_CLIENT。 */
const BASE_DATA_FLAGS = ED_FLAG_BITS.BASE | ED_FLAG_BITS.BASE_AND_CLIENT;
/** common.h L43 CELL_PUBLIC|CELL_PRIVATE|ALL_CLIENTS|CELL_PUBLIC_AND_OWN|OTHER_CLIENTS|OWN_CLIENT。 */
const CELL_DATA_FLAGS =
  ED_FLAG_BITS.CELL_PUBLIC |
  ED_FLAG_BITS.CELL_PRIVATE |
  ED_FLAG_BITS.ALL_CLIENTS |
  ED_FLAG_BITS.CELL_PUBLIC_AND_OWN |
  ED_FLAG_BITS.OTHER_CLIENTS |
  ED_FLAG_BITS.OWN_CLIENT;
/** common.h L45 BASE_AND_CLIENT|ALL_CLIENTS|CELL_PUBLIC_AND_OWN|OTHER_CLIENTS|OWN_CLIENT。 */
const CLIENT_DATA_FLAGS =
  ED_FLAG_BITS.BASE_AND_CLIENT |
  ED_FLAG_BITS.ALL_CLIENTS |
  ED_FLAG_BITS.CELL_PUBLIC_AND_OWN |
  ED_FLAG_BITS.OTHER_CLIENTS |
  ED_FLAG_BITS.OWN_CLIENT;
/** The flags common.h L47 broadcasts to other cellapps. */
const BROADCAST_CELL_FLAGS =
  ED_FLAG_BITS.CELL_PUBLIC |
  ED_FLAG_BITS.ALL_CLIENTS |
  ED_FLAG_BITS.CELL_PUBLIC_AND_OWN |
  ED_FLAG_BITS.OTHER_CLIENTS;
/** The flags common.h L49 broadcasts to other clients (excluding self). */
const BROADCAST_OTHER_CLIENT_FLAGS =
  ED_FLAG_BITS.OTHER_CLIENTS | ED_FLAG_BITS.ALL_CLIENTS;
/** The flags common.h L51 broadcasts to the own client. */
const BROADCAST_OWN_CLIENT_FLAGS =
  ED_FLAG_BITS.ALL_CLIENTS |
  ED_FLAG_BITS.CELL_PUBLIC_AND_OWN |
  ED_FLAG_BITS.OWN_CLIENT |
  ED_FLAG_BITS.BASE_AND_CLIENT;

/**
 * Flag name -> bit value (the 12 spellings of g_entityFlagMapping at entitydef.cpp L161-174).
 * CELL/CELL_AND_CLIENT/CELL_AND_CLIENTS/CELL_AND_OTHER_CLIENTS are aliases landing on the same
 * bit as their target flag — the engine normalizes to the bit at load time, then judges domains by mask.
 */
export const PROPERTY_FLAG_BITS: Record<string, number> = {
  BASE: ED_FLAG_BITS.BASE,
  BASE_AND_CLIENT: ED_FLAG_BITS.BASE_AND_CLIENT,
  CELL: ED_FLAG_BITS.CELL_PUBLIC,
  CELL_PUBLIC: ED_FLAG_BITS.CELL_PUBLIC,
  CELL_PRIVATE: ED_FLAG_BITS.CELL_PRIVATE,
  ALL_CLIENTS: ED_FLAG_BITS.ALL_CLIENTS,
  CELL_AND_CLIENTS: ED_FLAG_BITS.ALL_CLIENTS,
  CELL_PUBLIC_AND_OWN: ED_FLAG_BITS.CELL_PUBLIC_AND_OWN,
  CELL_AND_CLIENT: ED_FLAG_BITS.CELL_PUBLIC_AND_OWN,
  OWN_CLIENT: ED_FLAG_BITS.OWN_CLIENT,
  OTHER_CLIENTS: ED_FLAG_BITS.OTHER_CLIENTS,
  CELL_AND_OTHER_CLIENTS: ED_FLAG_BITS.OTHER_CLIENTS
};

export interface PropertyFlagSemantics {
  /** The normalized flag string (unknown spellings kept verbatim, no information dropped). */
  flags: string;
  bits: number;
  /** The property registers on the baseapp's entity (entitydef.cpp L1150-1152). */
  base: boolean;
  /** The property registers on the cellapp's entity (entitydef.cpp L1154-1156). */
  cell: boolean;
  /** The property registers on the client entity (entitydef.cpp L1158-1160). */
  client: boolean;
  /** cell -> other cellapp broadcast (common.h L47). */
  broadcastCells: boolean;
  /** cell -> broadcast to other clients inside AOI (cellapp/entity.cpp L721). */
  broadcastOtherClients: boolean;
  /** -> push to the own client (baseapp/entity.cpp L128 / cellapp/entity.cpp L851). */
  broadcastOwnClient: boolean;
  /** A flag spelling the engine has not registered (diagnostics would block it; carried out honestly here). */
  unknownFlags: string[];
}

/**
 * Parses a def's <Flags> text into sync semantics. The engine looks the whole string up in its table
 * (entitydef.cpp L1134-1149, toupper first then g_entityFlagMapping.find; a miss returns false
 * directly and rejects loading); this layer splits on '|' for tolerance and lists unknown spellings separately without dropping them.
 */
export function describePropertyFlagSemantics(flags?: string): PropertyFlagSemantics {
  const tokens = (flags ?? '')
    .split('|')
    .map(token => token.trim().toUpperCase())
    .filter(Boolean);
  const unknownFlags: string[] = [];
  let bits = 0;
  for (const token of tokens) {
    const bit = PROPERTY_FLAG_BITS[token];
    if (bit === undefined) {
      if (!unknownFlags.includes(token)) {
        unknownFlags.push(token);
      }
      continue;
    }
    bits |= bit;
  }

  return {
    flags: tokens.join('|'),
    bits,
    base: (bits & BASE_DATA_FLAGS) > 0,
    cell: (bits & CELL_DATA_FLAGS) > 0,
    client: (bits & CLIENT_DATA_FLAGS) > 0,
    broadcastCells: (bits & BROADCAST_CELL_FLAGS) > 0,
    broadcastOtherClients: (bits & BROADCAST_OTHER_CLIENT_FLAGS) > 0,
    broadcastOwnClient: (bits & BROADCAST_OWN_CLIENT_FLAGS) > 0,
    unknownFlags
  };
}

/**
 * GEN-DEF-1e (3): renders a def property's <Flags> into display text for the data-flow direction (e.g.
 * "cellapp -> all clients"). Direction and audience are decided by describePropertyFlagSemantics'
 * broadcast bits (same source as the entityFlowGraph main graph, no separate rules):
 *  - own client + AOI others = all clients; pure AOI others = broadcast others;
 *  - broadcast bits with base registration -> initiated by baseapp, otherwise cellapp;
 *  - no broadcast bits reports only the registration domain (baseapp/cellapp/client), never inventing a direction.
 */
export function describePropertySyncDirection(flags?: string): string {
  const semantics = describePropertyFlagSemantics(flags);
  const parts: string[] = [];
  if (semantics.broadcastOwnClient && semantics.broadcastOtherClients) {
    parts.push(semantics.base ? 'baseapp→所有客户端' : 'cellapp→所有客户端');
  } else if (semantics.broadcastOwnClient) {
    parts.push(semantics.base ? 'baseapp→所属客户端' : 'cellapp→所属客户端');
  }
  if (semantics.broadcastOtherClients) {
    parts.push('cellapp→AOI 其它客户端');
  }
  if (semantics.broadcastCells) {
    parts.push('cellapp→其它 cellapp');
  }
  if (parts.length === 0) {
    const domains: string[] = [];
    if (semantics.base) {
      domains.push('baseapp');
    }
    if (semantics.cell) {
      domains.push('cellapp');
    }
    if (semantics.client) {
      domains.push('客户端');
    }
    if (domains.length > 0) {
      parts.push(`仅${domains.join('+')}注册`);
    }
  }
  if (parts.length === 0) {
    return '无同步旗标(不注册任何域)';
  }
  return parts.join('; ');
}

/**
 * GEN-DEF-1e (3): call-direction display text for the def method sections. Engine method-section semantics
 * (baseapp/cellapp methods are called remotely by the client, ClientMethods are server-side callbacks into the client,
 * same source as buildEntityFlowGraph's method edges):
 *  - BaseMethods -> baseapp methods, remotely callable by the client (when exposed);
 *  - CellMethods -> cellapp methods (the client goes through baseapp forwarding);
 *  - ClientMethods -> client callback methods (server -> client).
 */
export function describeMethodCallDirection(section: string | undefined): string {
  switch (section) {
    case 'BaseMethods':
      return 'baseapp 方法(客户端远程调用 → baseapp)';
    case 'CellMethods':
      return 'cellapp 方法(客户端经 baseapp 转发 → cellapp)';
    case 'ClientMethods':
      return '客户端回调(服务端 → 客户端)';
    default:
      return '';
  }
}

/** Method exposure gate: the engine rejects client calls to non-Exposed methods. */
const BASE_EXPOSED_GATE: FlowCitation = {
  file: 'kbe/src/server/baseapp/entity.cpp',
  line: 960,
  note: 'Base Entity::onRemoteMethodCall:非 Exposed 方法直接报错 call is illegal'
};
const CELL_EXPOSED_GATE: FlowCitation = {
  file: 'kbe/src/server/cellapp/entity.cpp',
  line: 963,
  note: 'Cell Entity::onRemoteCallMethodFromClient:非 Exposed 方法直接报错 call is illegal'
};
const BASE_CALL_ENTRY: FlowCitation = {
  file: 'kbe/src/server/baseapp/baseapp_interface.h',
  line: 306,
  note: 'BaseappInterface 的 onRemoteMethodCall 消息(客户端调用直达 base 实体)'
};
const CELL_CALL_FORWARD: FlowCitation = {
  file: 'kbe/src/server/baseapp/baseapp.cpp',
  line: 4533,
  note: 'Baseapp::onRemoteCallCellMethodFromClient:客户端调 cell 方法经 baseapp 转发'
};
const CELL_CALL_ENTRY: FlowCitation = {
  file: 'kbe/src/server/cellapp/cellapp_interface.h',
  line: 113,
  note: 'CellappInterface 的 onRemoteCallMethodFromClient 消息'
};
const CLIENT_CALLBACK_ENTRY: FlowCitation = {
  file: 'kbe/src/lib/client_lib/client_interface.h',
  line: 81,
  note: 'ClientInterface::onRemoteMethodCall:服务端回调在客户端实体的入口'
};
const CLIENT_CALLBACK_DISPATCH: FlowCitation = {
  file: 'kbe/src/lib/client_lib/clientobjectbase.cpp',
  line: 1099,
  note: 'ClientObjectBase::onRemoteMethodCall_ 按 eid 找到客户端实体再分发'
};
const CELL_TO_BASE_BACKUP: FlowCitation = {
  file: 'kbe/src/server/cellapp/entity.cpp',
  line: 1129,
  note: 'Cell Entity::backupCellData → addCellDataToStream(BASEAPP_TYPE, ENTITY_CELL_DATA_FLAGS)'
};
const CELL_TO_BASE_MESSAGE: FlowCitation = {
  file: 'kbe/src/server/baseapp/baseapp.cpp',
  line: 4674,
  note: 'Baseapp::onBackupEntityCellData 收 cell 属性备份并写进 base 实体影子副本'
};
const BASE_TO_CLIENT: FlowCitation = {
  file: 'kbe/src/server/baseapp/entity.cpp',
  line: 128,
  note: 'Base Entity::onDefDataChanged:flags & ED_FLAG_BASE_AND_CLIENT 才推自己的客户端'
};
const CELL_TO_CLIENT_OWN: FlowCitation = {
  file: 'kbe/src/server/cellapp/entity.cpp',
  line: 851,
  note: 'Cell Entity::onDefDataChanged:ENTITY_BROADCAST_OWN_CLIENT_FLAGS 命中才推自己的客户端'
};
const CELL_TO_CLIENT_OTHERS: FlowCitation = {
  file: 'kbe/src/server/cellapp/entity.cpp',
  line: 721,
  note: 'Cell Entity::onDefDataChanged:ENTITY_BROADCAST_OTHER_CLIENT_FLAGS 命中才广播 AOI 内其它客户端'
};
const CLIENT_PROPERTY_MESSAGE: FlowCitation = {
  file: 'kbe/src/lib/client_lib/client_interface.h',
  line: 89,
  note: 'ClientInterface::onUpdatePropertys:属性增量推送到客户端的消息'
};
const PERSISTENT_DIRTY: FlowCitation = {
  file: 'kbe/src/server/baseapp/entity.cpp',
  line: 102,
  note: 'Base Entity::onDefDataChanged:isPersistent 属性变更即 setDirty,进回库队列'
};
const WRITE_TO_DB: FlowCitation = {
  file: 'kbe/src/server/baseapp/entity.cpp',
  line: 1141,
  note: 'Base Entity::writeToDB 打包持久属性交给 dbmgr'
};
const WRITE_TO_DB_VIA_CELL: FlowCitation = {
  file: 'kbe/src/server/baseapp/entity.cpp',
  line: 1224,
  note: 'Entity::writeToDB:cellEntityCall 非空(实体有 cell 面)时改走 CellappInterface::reqWriteToDBFromBaseapp,由 cell 回写'
};

const methodMember = (method: DefinitionMethod): FlowMember => ({
  name: method.name,
  kind: 'method',
  exposed: method.exposed,
  source: method.source.label,
  filePath: method.owner.filePath,
  line: method.line
});

/** Container property child structure: ARRAY lands a `value` sub-column, FIXED_DICT lands same-named sub-columns (sub-keys). */
const propertyStructure = (property: DefinitionProperty): string[] => {
  const paths: string[] = [];
  if (property.arrayElement) {
    paths.push('[].value');
  }
  for (const child of property.children) {
    paths.push(child.name);
  }
  return paths;
};

const propertyMember = (property: DefinitionProperty): FlowMember => ({
  name: property.name,
  kind: 'property',
  flags: describePropertyFlagSemantics(property.flags).flags,
  persistent: property.persistent === true,
  structure: propertyStructure(property),
  source: property.source.label,
  filePath: property.owner.filePath,
  line: property.line
});

/**
 * The deduplicated flag set on an edge. Every entering property passed the flag-bit filter (an engine
 * g_entityFlagMapping table hit), so flags are always non-empty known spellings and never need an
 * empty-string fallback.
 */
const distinctFlags = (properties: DefinitionProperty[]): string[] =>
  [...new Set(properties.map(property => property.flags as string))].sort();

export interface EntityFlowInput {
  semantics: ResolvedDefinitionSemantics;
  hasCell: boolean;
}

/**
 * Builds the flow graph from parsed definition semantics.
 * Method face: Exposed Base/Cell methods draw client -> server edges; ClientMethods draw
 * server -> client callback edges (the cell side holds only when the entity has a cell face).
 * Property face: three directions by flag bits — cell-bit properties' cell -> base auto backup, client-bit
 * properties' server -> client push (including AOI broadcast), Persistent properties' database landing.
 */
export function buildEntityFlowGraph(input: EntityFlowInput): EntityFlowGraph {
  const { semantics, hasCell } = input;
  const edges: FlowEdge[] = [];
  const blocked: FlowBlockedCall[] = [];

  const baseMethods = semantics.effectiveMethodsBySection.BaseMethods;
  const cellMethods = semantics.effectiveMethodsBySection.CellMethods;
  const clientMethods = semantics.effectiveMethodsBySection.ClientMethods;

  const exposedBase = baseMethods.filter(method => method.exposed);
  const exposedCell = cellMethods.filter(method => method.exposed);
  const localBase = baseMethods.filter(method => !method.exposed);
  const localCell = cellMethods.filter(method => !method.exposed);

  if (exposedBase.length > 0) {
    edges.push({
      id: 'method-client-base',
      from: 'client',
      to: 'base',
      kind: 'method',
      semantic: `客户端远程调用 base 方法(${exposedBase.length} 个 Exposed)`,
      flags: [],
      members: exposedBase.map(methodMember),
      citations: [BASE_CALL_ENTRY, BASE_EXPOSED_GATE]
    });
  }
  if (exposedCell.length > 0) {
    edges.push({
      id: 'method-client-cell',
      from: 'client',
      to: 'cell',
      kind: 'method',
      semantic: `客户端远程调用 cell 方法(${exposedCell.length} 个 Exposed,经 baseapp 转发)`,
      flags: [],
      members: exposedCell.map(methodMember),
      citations: [CELL_CALL_FORWARD, CELL_CALL_ENTRY, CELL_EXPOSED_GATE]
    });
  }
  for (const method of localBase) {
    blocked.push({
      method: method.name,
      section: 'BaseMethods',
      source: method.source.label,
      filePath: method.owner.filePath,
      line: method.line,
      reason: '未标 <Exposed>,客户端远程调用会被引擎拒绝',
      citation: BASE_EXPOSED_GATE
    });
  }
  for (const method of localCell) {
    blocked.push({
      method: method.name,
      section: 'CellMethods',
      source: method.source.label,
      filePath: method.owner.filePath,
      line: method.line,
      reason: '未标 <Exposed>,客户端远程调用会被引擎拒绝',
      citation: CELL_EXPOSED_GATE
    });
  }

  const callbackMembers = clientMethods.map(methodMember);
  if (callbackMembers.length > 0) {
    const citations = [CLIENT_CALLBACK_ENTRY, CLIENT_CALLBACK_DISPATCH];
    edges.push({
      id: 'method-base-client',
      from: 'base',
      to: 'client',
      kind: 'method',
      semantic: `base 调用客户端回调方法(${callbackMembers.length} 个 ClientMethods)`,
      flags: [],
      members: callbackMembers,
      citations
    });
    if (hasCell) {
      edges.push({
        id: 'method-cell-client',
        from: 'cell',
        to: 'client',
        kind: 'method',
        semantic: `cell 调用客户端回调方法(${callbackMembers.length} 个 ClientMethods)`,
        flags: [],
        members: callbackMembers,
        citations
      });
    }
  }

  const cellProps = semantics.effectiveProperties.filter(property =>
    describePropertyFlagSemantics(property.flags).cell
  );
  if (cellProps.length > 0) {
    edges.push({
      id: 'property-cell-base',
      from: 'cell',
      to: 'base',
      kind: 'property',
      semantic: `属性自动备份到 baseapp(${cellProps.length} 个带 cell 位的属性,entity 销毁/迁移时用于恢复)`,
      flags: distinctFlags(cellProps),
      members: cellProps.map(propertyMember),
      citations: [CELL_TO_BASE_BACKUP, CELL_TO_BASE_MESSAGE]
    });
  }

  const ownClientProps = semantics.effectiveProperties.filter(property =>
    describePropertyFlagSemantics(property.flags).broadcastOwnClient
  );
  if (ownClientProps.length > 0) {
    const baseSide = ownClientProps.filter(property =>
      describePropertyFlagSemantics(property.flags).base
    );
    const cellSide = ownClientProps.filter(property =>
      describePropertyFlagSemantics(property.flags).cell
    );
    if (baseSide.length > 0) {
      edges.push({
        id: 'property-base-client',
        from: 'base',
        to: 'client',
        kind: 'property',
        semantic: `属性自动同步给自己的客户端(${baseSide.length} 个 BASE_AND_CLIENT 属性,变更即推)`,
        flags: distinctFlags(baseSide),
        members: baseSide.map(propertyMember),
        citations: [BASE_TO_CLIENT, CLIENT_PROPERTY_MESSAGE]
      });
    }
    if (cellSide.length > 0) {
      edges.push({
        id: 'property-cell-client',
        from: 'cell',
        to: 'client',
        kind: 'property',
        semantic: `属性自动同步给自己的客户端(${cellSide.length} 个客户端可见的 cell 属性,变更即推)`,
        flags: distinctFlags(cellSide),
        members: cellSide.map(propertyMember),
        citations: [CELL_TO_CLIENT_OWN, CLIENT_PROPERTY_MESSAGE]
      });
    }
  }

  const broadcastProps = semantics.effectiveProperties.filter(property =>
    describePropertyFlagSemantics(property.flags).broadcastOtherClients
  );
  if (broadcastProps.length > 0) {
    edges.push({
      id: 'property-cell-aoi',
      from: 'cell',
      to: 'aoi',
      kind: 'property',
      semantic: `属性自动广播给 AOI 内其它客户端(${broadcastProps.length} 个 ALL_CLIENTS / OTHER_CLIENTS 属性)`,
      flags: distinctFlags(broadcastProps),
      members: broadcastProps.map(propertyMember),
      citations: [CELL_TO_CLIENT_OTHERS, CLIENT_PROPERTY_MESSAGE]
    });
  }

  const cellBroadcastProps = semantics.effectiveProperties.filter(property =>
    describePropertyFlagSemantics(property.flags).broadcastCells
  );
  if (cellBroadcastProps.length > 0 && hasCell) {
    edges.push({
      id: 'property-cell-othercell',
      from: 'cell',
      to: 'aoi',
      kind: 'property',
      semantic: `属性自动广播给其它 cellapp(${cellBroadcastProps.length} 个 CELL_PUBLIC 类属性,跨进程可见)`,
      flags: distinctFlags(cellBroadcastProps),
      members: cellBroadcastProps.map(propertyMember),
      citations: [
        {
          file: 'kbe/src/lib/entitydef/common.h',
          line: 47,
          note: 'ENTITY_BROADCAST_CELL_FLAGS:需要广播给其它 cellapp 的旗标集合'
        }
      ]
    });
  }

  const persistentProps = semantics.effectiveProperties.filter(
    property => property.persistent === true
  );
  if (persistentProps.length > 0) {
    const baseSide = persistentProps.filter(property =>
      describePropertyFlagSemantics(property.flags).base
    );
    const cellSide = persistentProps.filter(property =>
      describePropertyFlagSemantics(property.flags).cell
    );
    if (baseSide.length > 0) {
      edges.push({
        id: 'persistence-base-db',
        from: 'base',
        to: 'db',
        kind: 'persistence',
        semantic: `持久属性写库(${baseSide.length} 个 Persistent 属性由 baseapp 回写${hasCell ? ',经 cell 转写' : ''})`,
        flags: distinctFlags(baseSide),
        members: baseSide.map(propertyMember),
        citations: hasCell ? [PERSISTENT_DIRTY, WRITE_TO_DB, WRITE_TO_DB_VIA_CELL] : [PERSISTENT_DIRTY, WRITE_TO_DB]
      });
    }
    if (cellSide.length > 0) {
      edges.push({
        id: 'persistence-cell-db',
        from: 'cell',
        to: 'db',
        kind: 'persistence',
        semantic: `持久属性写库(${cellSide.length} 个 Persistent 属性只挂在 cell 上,由 cell 回写)`,
        flags: distinctFlags(cellSide),
        members: cellSide.map(propertyMember),
        citations: [PERSISTENT_DIRTY, WRITE_TO_DB_VIA_CELL]
      });
    }
  }

  const actors = FLOW_ACTORS.filter(actor =>
    edges.some(edge => edge.from === actor || edge.to === actor)
  );

  return {
    entityName: semantics.owner.name,
    defFilePath: semantics.owner.filePath,
    hasCell,
    actors,
    edges,
    blocked,
    stats: {
      properties: semantics.effectiveProperties.length,
      methods: baseMethods.length + cellMethods.length + clientMethods.length,
      exposedCalls: exposedBase.length + exposedCell.length,
      clientCallbacks: clientMethods.length,
      persistentProperties: persistentProps.length,
      blockedCalls: blocked.length
    }
  };
}

const EDGE_STYLES: Record<FlowActor, string> = {
  client: 'fill:#fff8e1,stroke:#f9a825,stroke-width:2px;',
  base: 'fill:#e3f2fd,stroke:#1565c0,stroke-width:2px;',
  cell: 'fill:#e8f5e9,stroke:#2e7d32,stroke-width:2px;',
  aoi: 'fill:#f3e5f5,stroke:#6a1b9a,stroke-width:1px,stroke-dasharray:4 3;',
  db: 'fill:#eceff1,stroke:#455a64,stroke-width:2px;'
};

/** mermaid label escaping: quotes/hashes/square brackets truncate labels; uniformly replaced with fullwidth forms. */
const MERMAID_LABEL_ESCAPES: Record<string, string> = {
  '"': '＂',
  '#': '＃',
  '[': '［',
  ']': '］'
};
const mermaidLabel = (text: string): string =>
  // The escape table's key set matches the regex character set above one to one; a table lookup always hits.
  text.replace(/["#[\]]/g, char => MERMAID_LABEL_ESCAPES[char]);

/** mermaid text: participants as nodes, edge labels carrying semantic summaries. */
export function renderEntityFlowMermaid(graph: EntityFlowGraph): string {
  const lines: string[] = ['graph LR'];
  for (const actor of graph.actors) {
    lines.push(`  ${actor}["${FLOW_ACTOR_LABELS[actor]}"]`);
  }
  for (const edge of graph.edges) {
    lines.push(`  ${edge.from} -->|"${mermaidLabel(edge.semantic)}"| ${edge.to}`);
  }
  for (const actor of graph.actors) {
    lines.push(`  classDef ${actor} ${EDGE_STYLES[actor]}`);
    lines.push(`  class ${actor} ${actor};`);
  }
  return `${lines.join('\n')}\n`;
}

/** Human-readable text: edge semantics + flags + engine provenance + member lists, reused by export and the panel table. */
export function renderEntityFlowMarkdown(graph: EntityFlowGraph): string {
  const lines: string[] = [
    `# KBEngine 架构流程图：${graph.entityName}`,
    '',
    `定义文件：${graph.defFilePath}`,
    `实体有 cell 面：${graph.hasCell ? '是' : '否'}`,
    `属性 ${graph.stats.properties} / 方法 ${graph.stats.methods} / 客户端可调 ${graph.stats.exposedCalls} / 客户端回调 ${graph.stats.clientCallbacks} / 持久属性 ${graph.stats.persistentProperties}`,
    ''
  ];

  if (graph.edges.length === 0) {
    lines.push('（该实体没有可展示的调用或同步关系）', '');
  }

  for (const edge of graph.edges) {
    lines.push(
      `## ${FLOW_ACTOR_LABELS[edge.from]} → ${FLOW_ACTOR_LABELS[edge.to]}（${edge.kind}）`
    );
    lines.push('');
    lines.push(`语义：${edge.semantic}`);
    if (edge.flags.length > 0) {
      lines.push(`旗标：${edge.flags.map(flag => `\`${flag}\``).join('、')}`);
    }
    lines.push('引擎出处：');
    for (const citation of edge.citations) {
      lines.push(`- \`${citation.file}:${citation.line}\` — ${citation.note}`);
    }
    lines.push('成员：');
    for (const member of edge.members) {
      const detail = member.kind === 'method'
        ? `${member.exposed ? 'Exposed' : '非 Exposed'}`
        : `${member.flags ?? ''}${member.persistent ? ' · Persistent' : ''}${
          member.structure && member.structure.length > 0
            ? ` · 结构 ${member.structure.map(item => `\`${item}\``).join(' ')}`
            : ''
        }`;
      lines.push(
        `- \`${member.name}\`（${detail}）— ${member.source} · \`${member.filePath}:${member.line}\``
      );
    }
    lines.push('');
  }

  if (graph.blocked.length > 0) {
    lines.push('## 客户端调不到的方法', '');
    for (const entry of graph.blocked) {
      lines.push(
        `- \`${entry.method}\`（${entry.section}，${entry.source}）— ${entry.reason}（\`${entry.citation.file}:${entry.citation.line}\`）`
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}