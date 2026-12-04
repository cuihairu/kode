/**
 * KFLOW Client real call-entry resolution (FLOW-006, the G2 entry layer; the
 * repair face of FLOW-001 S6).
 *
 * Acceptance: with client source code, actual call sites bind to Exposed
 * RPCs; without client source, only external entries and evidence show —
 * the Client function stack is never fabricated.
 *
 * Contract:
 *   - Evidence binding: the role-tagged send edges in client scripts (the
 *     client/bots faces; self.base.X / self.cell.X, produced by FLOW-004
 *     resolution) are real call-site evidence — bound to the Exposed registry
 *     by (caller entity, section->role, method name); the caller frames are
 *     real client function frames (with fn/declaration), never synthesized;
 *   - Evidence-less Exposed: only an external-entry node is created (the
 *     protocol rejects fn — the Client function stack is not fabricated) plus
 *     a declaration-contract evidence edge (<Exposed> def location), proving
 *     at most "an invocable entry";
 *   - Exposed in the ClientMethods section points server->client, not a
 *     client entry; it is faithfully skipped and logged (never posing as an
 *     entry);
 *   - Module-level callers (no entity): bind only on a unique (role, method
 *     name) match; multiple entities sharing a name = ambiguous-name,
 *     recorded as-is, no guessing;
 *   - RPC calls sent by the client that have no registry entry: listed as
 *     unmatched as-is (the edge itself stays in the per-file parse graph and
 *     never silently disappears);
 *   - The bound rpc-declaration node gets declaration backfilled (the def
 *     location) — node identity does not include declaration, so it merges
 *     under the same id as FLOW-004's pending-def nodes.
 */

import {
  flowGraphEdge,
  flowGraphNode,
  type FlowGraphEdge,
  type FlowGraphNode,
  type FlowProcessRole,
  type FlowUnresolvedReasonCode
} from './flowGraphModel';
import type { FlowCallResolverResult } from './flowCallResolver';

/** Exposed method registry entry (provided by the def semantics layer; this core does not parse defs). */
export interface FlowExposedMethod {
  /** Entity type name (the def name) */
  entity: string;
  section: 'BaseMethods' | 'CellMethods' | 'ClientMethods';
  methodName: string;
  defFile: string;
  line: number;
}

export interface FlowClientEntryInput {
  rootKey: string;
  exposedMethods: FlowExposedMethod[];
  /** Client-face script files (parsed one by one for send-edge evidence) */
  clientFiles: string[];
  resolveFile: (filePath: string) => FlowCallResolverResult | null;
}

export interface FlowClientBinding {
  exposed: FlowExposedMethod;
  /** The bound declaration node (declaration backfilled with the def location; same id as the resolution layer) */
  rpcNode: FlowGraphNode;
  /** Real client caller frames (one frame reference per call site; the same frame may appear many times) */
  callerNodes: FlowGraphNode[];
  /** Syntax-anchored call edges (client frame -> rpc declaration; the resolution layer's original edges, not deduped) */
  callEdges: FlowGraphEdge[];
}

export interface FlowExternalEntry {
  exposed: FlowExposedMethod;
  /** external-entry node (no fn — the Client function stack is not fabricated) */
  entryNode: FlowGraphNode;
  /** Evidence edge: external-entry -> declaration node (declaration-contract, <Exposed>) */
  entryEdge: FlowGraphEdge;
  rpcNode: FlowGraphNode;
}

export interface FlowClientEntryResult {
  bindings: FlowClientBinding[];
  externalEntries: FlowExternalEntry[];
  /** Exposed in the ClientMethods section: the wrong direction for a client entry; faithfully skipped */
  skipped: Array<{ exposed: FlowExposedMethod; reason: string }>;
  /** Module-level caller with several same-named entities: ambiguous-name; the unique landing spot is never guessed */
  ambiguous: Array<{
    methodName: string;
    role: FlowProcessRole;
    candidates: string[];
    code: FlowUnresolvedReasonCode;
  }>;
  /** Calls the client sends that have no matching Exposed in the registry (the edge stays in the per-file graph; only logged here) */
  unmatchedClientCalls: Array<{
    methodName: string;
    role: FlowProcessRole;
    callerLabel: string;
  }>;
}

const SECTION_TO_ROLE: Record<'BaseMethods' | 'CellMethods', 'base' | 'cell'> = {
  BaseMethods: 'base',
  CellMethods: 'cell'
};

export function buildClientEntries(
  input: FlowClientEntryInput
): FlowClientEntryResult {
  const bindings = new Map<string, FlowClientBinding>();
  const externalEntries: FlowExternalEntry[] = [];
  const skipped: FlowClientEntryResult['skipped'] = [];
  const ambiguous: FlowClientEntryResult['ambiguous'] = [];
  const unmatchedClientCalls: FlowClientEntryResult['unmatchedClientCalls'] = [];

  /** Registry declaration node (same id as the FLOW-004 rpc node; declaration backfilled) */
  const registryNodeFor = (exposed: FlowExposedMethod): FlowGraphNode => {
    const role = SECTION_TO_ROLE[exposed.section as 'BaseMethods' | 'CellMethods'];
    return flowGraphNode({
      rootKey: input.rootKey,
      role,
      kind: 'rpc-declaration',
      fn: { name: exposed.methodName, filePath: `pending-def:${role}`, signature: '' },
      declaration: { file: exposed.defFile, line: exposed.line, character: 0 },
      label: `RPC 声明:${exposed.methodName}(${role};<Exposed> ${exposed.entity}.def)`
    });
  };

  // -- client evidence scan: role-tagged send edges inside client files --
  // evidence: (entity | null, role, methodName) -> call-site set
  const evidence = new Map<
    string,
    { role: 'base' | 'cell'; methodName: string; callerNode: FlowGraphNode; edge: FlowGraphEdge }[]
  >();
  const unmatchedSeen = new Set<string>();
  for (const filePath of input.clientFiles) {
    const result = input.resolveFile(filePath);
    if (!result) {
      continue;
    }
    const nodesById = new Map(result.nodes.map(node => [node.id, node]));
    for (const edge of result.edges) {
      const target = nodesById.get(edge.toNodeId);
      if (!target || target.kind !== 'rpc-declaration') {
        continue;
      }
      const role = target.role;
      if (role !== 'base' && role !== 'cell') {
        continue;
      }
      const methodName = target.fn?.name ?? '';
      const caller = nodesById.get(edge.fromNodeId);
      if (!caller) {
        continue;
      }
      const entityKey = caller.entity?.name ?? null;
      const key = `${entityKey ?? '*'}\u001f${role}\u001f${methodName}`;
      const bucket = evidence.get(key) ?? [];
      bucket.push({ role, methodName, callerNode: caller, edge });
      evidence.set(key, bucket);
      // Registry-match pre-check (same key semantics)
      const candidates = input.exposedMethods.filter(m =>
        SECTION_TO_ROLE[m.section as 'BaseMethods' | 'CellMethods'] === role &&
        m.methodName === methodName &&
        (entityKey === null || m.entity === entityKey)
      );
      if (candidates.length === 0 && !unmatchedSeen.has(key)) {
        unmatchedSeen.add(key);
        unmatchedClientCalls.push({
          methodName,
          role,
          callerLabel: caller.label
        });
      }
    }
  }

  // -- per-Exposed-method assembly entry --
  for (const exposed of input.exposedMethods) {
    if (exposed.section === 'ClientMethods') {
      skipped.push({
        exposed,
        reason: 'ClientMethods 段是服务端→客户端方向,不是 client 入口'
      });
      continue;
    }
    const role = SECTION_TO_ROLE[exposed.section];
    const entityKey = exposed.entity;
    // Evidence binding: exact match on the same entity, or a module-level caller (entityKey='*')
    const exact = evidence.get(`${entityKey}\u001f${role}\u001f${exposed.methodName}`) ?? [];
    const moduleLevel = evidence.get(`*\u001f${role}\u001f${exposed.methodName}`) ?? [];
    const hasExact = exact.length > 0;
    const multiEntityNamed = input.exposedMethods.filter(m =>
      SECTION_TO_ROLE[m.section as 'BaseMethods' | 'CellMethods'] === role &&
      m.methodName === exposed.methodName
    ).length > 1;
    if (hasExact) {
      const rpcNode = registryNodeFor(exposed);
      bindings.set(exposed.methodName + '\u001f' + entityKey + '\u001f' + role, {
        exposed,
        rpcNode,
        callerNodes: exact.map(item => item.callerNode),
        callEdges: exact.map(item => item.edge)
      });
    } else if (moduleLevel.length > 0 && !multiEntityNamed) {
      // Module-level caller + (role,name) unique across the whole registry: bind (entity unknown but unique)
      const rpcNode = registryNodeFor(exposed);
      bindings.set(exposed.methodName + '\u001f' + entityKey + '\u001f' + role, {
        exposed,
        rpcNode,
        callerNodes: moduleLevel.map(item => item.callerNode),
        callEdges: moduleLevel.map(item => item.edge)
      });
    } else if (moduleLevel.length > 0 && multiEntityNamed) {
      // Module-level caller with several same-named entities: attribution is never guessed; every candidate still gets an external-entry
      //(the def flag is a fact); the ambiguity is logged as-is
      ambiguous.push({
        methodName: exposed.methodName,
        role,
        candidates: input.exposedMethods
          .filter(m => SECTION_TO_ROLE[m.section as 'BaseMethods' | 'CellMethods'] === role && m.methodName === exposed.methodName)
          .map(m => m.entity),
        code: 'ambiguous-name'
      });
      const entryNode = flowGraphNode({
        rootKey: input.rootKey,
        role: 'client',
        kind: 'external-entry',
        label: `外部入口:<Exposed> ${exposed.entity}.${exposed.methodName}(${role};模块级调用者多实体同名,归属未定)`
      });
      const rpcNode = registryNodeFor(exposed);
      const entryEdge = flowGraphEdge({
        fromNodeId: entryNode.id,
        toNodeId: rpcNode.id,
        callSite: null,
        direction: { fromRole: 'client', toRole: role, kind: 'cross-process' },
        syncAsync: 'async-send',
        messageKind: 'rpc',
        evidence: {
          type: 'declaration-contract',
          detail: `<Exposed> 旗标 ${exposed.defFile}:${exposed.line}(存在模块级调用者但实体归属歧义,不猜)`
        }
      });
      externalEntries.push({ exposed, entryNode, entryEdge, rpcNode });
    } else {
      // No client evidence: external-entry + <Exposed> evidence edge; the Client frame is never fabricated
      const entryNode = flowGraphNode({
        rootKey: input.rootKey,
        role: 'client',
        kind: 'external-entry',
        label: `外部入口:<Exposed> ${exposed.entity}.${exposed.methodName}(${role};无客户端源码证据)`
      });
      const rpcNode = registryNodeFor(exposed);
      const entryEdge = flowGraphEdge({
        fromNodeId: entryNode.id,
        toNodeId: rpcNode.id,
        callSite: null,
        direction: { fromRole: 'client', toRole: role, kind: 'cross-process' },
        syncAsync: 'async-send',
        messageKind: 'rpc',
        evidence: {
          type: 'declaration-contract',
          detail: `<Exposed> 旗标 ${exposed.defFile}:${exposed.line}(无客户端调用点,至多证明可调用入口)`
        }
      });
      externalEntries.push({ exposed, entryNode, entryEdge, rpcNode });
    }
  }

  return { bindings: [...bindings.values()], externalEntries, skipped, ambiguous, unmatchedClientCalls };
}
