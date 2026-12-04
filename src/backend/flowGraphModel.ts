/**
 * KFLOW flow graph node/edge protocol (the G2 static call path model of the FLOW-002 contract, delivered by FLOW-003).
 *
 * Governing contract: docs/design/kflow-three-graph-contract.md §1-G2 (data face) + §2-R2
 * (evidence typing; this model has no runtime evidence slot, the "stack frame" vocabulary belongs
 * only to the G3 trace event model, and the types/fields/labels in this file use "call frame/candidate
 * frame" throughout). Acceptance mapping:
 *   node six faces  = project (rootKey)/role (role)/instance candidates (instanceCandidates)/
 *              entity (entity)/function (fn)/source (declaration);
 *   edge seven faces    = call site (callSite)/direction (direction)/sync-async (syncAsync)/
 *              condition (condition)/message RPC (messageKind)/evidence (evidence)/
 *              unresolved reason (unresolvedReason).
 *
 * Edge identity includes the call site: multiple calls between the same function pair are
 * **multiple edges** (FLOW-005 acceptance: keep call sites, never collapse into one frame);
 * unresolved nodes are owned by the entity of their call site (the FLOW-001 S4 lesson), the
 * constructor's responsibility, and the protocol records it honestly only in reason.
 *
 * This module is a pure protocol face (types + construction validation), zero vscode dependency;
 * consumers are wired in FLOW-004/005 (parsing and expansion) and FLOW-014+ (presentation).
 */

/** Static process roles. bridge:* appears only on bridges with a verified contract (FLOW-002 §1-G1/G2:
 * fully connected topologies are forbidden; machine/logger and the like, which have no real business edges, never appear). */
export type FlowProcessRole =
  | 'client'
  | 'base'
  | 'cell'
  | 'bridge:loginapp'
  | 'bridge:dbmgr'
  | 'bridge:interfaces'
  | 'bridge:other'
  | 'unknown';

/** The node shape. */
export type FlowGraphNodeKind =
  /** An expandable local call frame (candidate frame, static) */
  | 'function'
  /** An RPC declaration face node (a def method, the remote landing candidate of a send edge) */
  | 'rpc-declaration'
  /** External entries (Exposed entry markers when the client has no source, etc.; carried with evidence, never fake frames) */
  | 'external-entry'
  /** Unresolved nodes (with a reason code; owner = the entity of the call site) */
  | 'unresolved';

/** Instance candidates: static roles never impersonate running instances (same source as FLOW-015); only statically provable candidates are listed. */
export type FlowInstanceCandidate =
  | { kind: 'entity-type'; identity: string }
  | { kind: 'component-slot'; identity: string }
  | { kind: 'known-instance'; identity: string };

export interface FlowEntityRef {
  /** Entity type name (the def name) */
  name: string;
  defFile: string;
}

export interface FlowFunctionRef {
  name: string;
  /** Implementation file (python); declaration-face nodes may point at a def file */
  filePath: string;
  signature: string;
}

/** Source position (0-based line/column declared by the constructor; the protocol does not convert). */
export interface FlowSourceLocation {
  file: string;
  line: number;
  character: number;
}

/** Evidence typing (contract R2): G2 has static evidence only; runtime evidence (runtime-source) never enters this model. */
export type FlowEvidence =
  | { type: 'syntax-anchor'; /** Call-site syntax anchor (consistent with callSite; broadcast/entry edges may carry only this) */ detail: string }
  | { type: 'declaration-contract'; /** Declaration contract evidence (<Exposed>/def section/engine provenance file:line) */ detail: string }
  | { type: 'external-source'; /** External provenance evidence (client source call site/docs/user declaration) */ detail: string };

/** Unresolved reason codes (the FLOW-001 S1-S6 full spectrum + the dynamic faces FLOW-011 asked for). */
export type FlowUnresolvedReasonCode =
  | 'dynamic-getattr'
  | 'unknown-receiver'
  | 'third-party-function'
  | 'native-function'
  | 'face-invalid-receiver'
  | 'no-client-source'
  | 'ambiguous-name'
  | 'missing-declaration'
  | 'depth-truncated'
  | 'recursion';

export interface FlowUnresolvedReason {
  code: FlowUnresolvedReasonCode;
  /** Human-readable detail (not part of identity; same code with different detail does not split edge identity) */
  detail: string;
}

/** Sync/async form. engine-callback is listed separately: request and callback are two edge segments (FLOW-010). */
export type FlowSyncAsync = 'sync' | 'async-send' | 'async-callback' | 'unknown';

/** Message/RPC form (contract §1-G2: cross-process = a two-segment message edge, never drawn as a synchronous Python sub-stack). */
export type FlowMessageKind =
  | 'local-call'
  | 'rpc'
  | 'broadcast'
  | 'engine-callback'
  | 'external-call'
  | 'unresolved';

/** Edge direction: the inter-process direction + the call-relative direction. */
export interface FlowEdgeDirection {
  fromRole: FlowProcessRole;
  toRole: FlowProcessRole;
  /** downstream-call = an edge in an entry-downward query; upstream-caller = an edge in a caller-upward query */
  kind: 'downstream-call' | 'upstream-caller' | 'cross-process';
}

export interface FlowEdgeCondition {
  /** Condition expression verbatim (e.g. an if branch/type discriminant); a candidate marker, not execution order */
  text: string;
  /** The condition provenance form */
  kind: 'if-branch' | 'type-discriminant' | 'caller-asserted' | 'other';
}

// -- Nodes --------------------------------------------------------------

export interface FlowGraphNode {
  /** Stable identity; generated by flowGraphNodeIdentity (call sites are not in node identity) */
  readonly id: string;
  readonly kind: FlowGraphNodeKind;
  /** Project/resource root identity (cross-root isolation) */
  readonly rootKey: string;
  readonly role: FlowProcessRole;
  /** Instance candidates; an empty array = no static candidates (honest), fabrication forbidden */
  readonly instanceCandidates: readonly FlowInstanceCandidate[];
  readonly entity: FlowEntityRef | null;
  readonly fn: FlowFunctionRef | null;
  /** Declaration source position (nullable) */
  readonly declaration: FlowSourceLocation | null;
  /** Display name (candidate frame/declaration/external entry; no "stack frame" vocabulary — contract R1) */
  readonly label: string;
}

/** Stable node identity: one node per function; entities default to unknown. */
export function flowGraphNodeIdentity(input: {
  rootKey: string;
  role: FlowProcessRole;
  entity?: FlowEntityRef | null;
  fn?: FlowFunctionRef | null;
  kind: FlowGraphNodeKind;
  /** Unresolved nodes carry their reason code into identity (different reasons never merge); other shapes may leave it empty */
  unresolvedCode?: FlowUnresolvedReasonCode;
}): string {
  const parts = [
    input.rootKey,
    input.role,
    input.kind,
    input.entity ? input.entity.name : 'no-entity',
    input.fn ? `${input.fn.filePath}#${input.fn.name}` : 'no-fn',
    input.unresolvedCode ?? 'no-reason'
  ];
  return parts.join('\u001f');
}

export function flowGraphNode(input: {
  rootKey: string;
  role: FlowProcessRole;
  kind: FlowGraphNodeKind;
  instanceCandidates?: readonly FlowInstanceCandidate[];
  entity?: FlowEntityRef | null;
  fn?: FlowFunctionRef | null;
  declaration?: FlowSourceLocation | null;
  label: string;
  unresolvedCode?: FlowUnresolvedReasonCode;
  unresolvedDetail?: string;
}): FlowGraphNode {
  if (input.kind === 'unresolved' && !input.unresolvedCode) {
    throw new Error('unresolved node requires a reason code');
  }
  if (input.kind === 'external-entry' && input.fn) {
    throw new Error('external-entry node carries no fabricated function frame');
  }
  return {
    id: flowGraphNodeIdentity(input),
    kind: input.kind,
    rootKey: input.rootKey,
    role: input.role,
    instanceCandidates: Object.freeze([...(input.instanceCandidates ?? [])]),
    entity: input.entity ?? null,
    fn: input.fn ?? null,
    declaration: input.declaration ?? null,
    label: input.label
  };
}

// -- Edges ----------------------------------------------------------------

export interface FlowGraphEdge {
  /** Stable identity: node pair + call site (multiple calls between the same function pair = multiple edges, FLOW-005) */
  readonly id: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  /** Call site (syntax anchor); the send segment of broadcast/engine-callback may be null (evidence instead) */
  readonly callSite: FlowSourceLocation | null;
  readonly direction: FlowEdgeDirection;
  readonly syncAsync: FlowSyncAsync;
  readonly condition: FlowEdgeCondition | null;
  readonly messageKind: FlowMessageKind;
  readonly evidence: FlowEvidence;
  /** Required on resolution failure (enforced by the constructor); null on successful edges */
  readonly unresolvedReason: FlowUnresolvedReason | null;
}

export function flowGraphEdgeIdentity(input: {
  fromNodeId: string;
  toNodeId: string;
  callSite: FlowSourceLocation | null;
  directionKind: FlowEdgeDirection['kind'];
}): string {
  const site = input.callSite
    ? `${input.callSite.file}#${input.callSite.line}#${input.callSite.character}`
    : 'no-site';
  return [input.fromNodeId, input.toNodeId, site, input.directionKind].join('\u001f');
}

export function flowGraphEdge(input: {
  fromNodeId: string;
  toNodeId: string;
  callSite?: FlowSourceLocation | null;
  direction: FlowEdgeDirection;
  syncAsync: FlowSyncAsync;
  condition?: FlowEdgeCondition | null;
  messageKind: FlowMessageKind;
  evidence: FlowEvidence;
  unresolvedReason?: FlowUnresolvedReason | null;
}): FlowGraphEdge {
  const callSite = input.callSite ?? null;
  if (input.evidence.type === 'syntax-anchor' && !callSite) {
    throw new Error('syntax-anchor evidence requires a call site');
  }
  const needsReason =
    input.messageKind === 'unresolved' || input.toNodeId.includes('unresolved');
  if (needsReason && !input.unresolvedReason) {
    throw new Error('unresolved edge requires a reason');
  }
  return {
    id: flowGraphEdgeIdentity({
      fromNodeId: input.fromNodeId,
      toNodeId: input.toNodeId,
      callSite,
      directionKind: input.direction.kind
    }),
    fromNodeId: input.fromNodeId,
    toNodeId: input.toNodeId,
    callSite,
    direction: input.direction,
    syncAsync: input.syncAsync,
    condition: input.condition ?? null,
    messageKind: input.messageKind,
    evidence: input.evidence,
    unresolvedReason: input.unresolvedReason ?? null
  };
}

/** Graph container: a node set + an edge set; no "stack"-semantic container (contract R1). */
export interface FlowGraph {
  /** Query direction (entry-downward/caller-upward) and the root node */
  readonly query: {
    kind: 'downstream' | 'upstream';
    rootNodeId: string;
    /** Record depth truncation honestly (FLOW-005), never silently */
    truncatedAtDepth: number | null;
  };
  readonly nodes: readonly FlowGraphNode[];
  /** Multiple edges may share a node pair (call sites distinguish them); order = construction order, the render layer sorts later */
  readonly edges: readonly FlowGraphEdge[];
}
