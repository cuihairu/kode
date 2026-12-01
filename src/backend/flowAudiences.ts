/**
 * KFLOW audience classification and component slot assembly (FLOW-008, the broadcast/component call classification core of G2).
 *
 * Acceptance: show single-target/multi-target/AOI audiences and component slots; broadcast never fabricates a fixed receiving instance.
 *
 * Criteria:
 *   - single target = self.<role>.X / self.<slot>.X (rpc send edges; the receiving instance is provable via mailbox/component
 *     slot); multi-target = self.allClients.X (all clients held in the AOI range); AOI audience
 *     same-source (allClients is the AOI audience); otherClients = inside the AOI except the given entity;
 *   - broadcast target node instanceCandidates is always empty (established by the FLOW-004 parse face; the
 *     invariant is checked here -- the audience is a runtime dynamic set; a static graph must not fabricate a fixed receiving instance);
 *   - component slots: the parse layer produces component call edges per the registry (carrying component-slot candidates); this core
 *     reconciles the slot identity with the def registration location (assembled only when slot/entity/def location agree);
 *   - self.<name>.X on an unregistered slot: honestly classified into unknownSlotCalls (possibly a plain attribute chain,
 *     no component semantics guessed);
 *   - the classification result faces the UI swimlanes (FLOW-014+): the audience field describes the audience shape; the edge itself
 *     is still the parse-layer syntax-anchored edge (evidence unchanged).
 */

import type {
  FlowCallResolverResult,
  FlowComponentSlot
} from './flowCallResolver';
import type { FlowGraphEdge } from './flowGraphModel';

export interface FlowAudienceInput {
  files: string[];
  resolveFile: (filePath: string) => FlowCallResolverResult | null;
  /** Component slot registry (same copy as the parse layer; for reconciliation) */
  componentSlots?: ReadonlyMap<string, FlowComponentSlot>;
}

export type FlowAudienceKind =
  | 'single-mailbox'
  | 'single-component-slot'
  | 'aoi-all-clients'
  | 'aoi-other-clients';

export interface FlowAudienceRecord {
  audience: FlowAudienceKind;
  methodName: string;
  /** Syntax-anchored edge of the call site (the parse layer's original edge) */
  callEdge: FlowGraphEdge;
  callerLabel: string;
  /** Declaration node id (rpc declaration; the broadcast target candidate set is always empty) */
  declarationNodeId: string;
  /** Result of the invariant check that the broadcast target candidate set is empty (true = no fabricated receiving instance) */
  noFabricatedReceiver: boolean;
}

export interface FlowComponentCallRecord {
  slot: string;
  componentEntity: string;
  methodName: string;
  callEdge: FlowGraphEdge;
  callerLabel: string;
  declarationNodeId: string;
  /** Slot reconciliation: def registration location agrees with the registry */
  defLocationMatchesRegistry: boolean;
}

export interface FlowAudienceResult {
  /** Audience record at (caller, method) granularity (edge level; multiple call sites of the same method give multiple records) */
  audiences: FlowAudienceRecord[];
  componentCalls: FlowComponentCallRecord[];
  /** self.<name>.X on unregistered slots (no component semantics guessed, honestly listed) */
  unknownSlotCalls: Array<{
    slot: string;
    methodName: string;
    callerLabel: string;
  }>;
  /** Summary: single-target/multi-target/AOI/component-slot counts (consumed directly by the UI swimlanes) */
  summary: {
    singleMailbox: number;
    singleComponentSlot: number;
    aoiAllClients: number;
    aoiOtherClients: number;
    unknownSlots: number;
  };
}

export function classifyAudiences(input: FlowAudienceInput): FlowAudienceResult {
  const audiences: FlowAudienceRecord[] = [];
  const componentCalls: FlowComponentCallRecord[] = [];
  const unknownSlotCalls: FlowAudienceResult['unknownSlotCalls'] = [];
  const unknownSlotSeen = new Set<string>();
  let singleMailbox = 0;
  let singleComponentSlot = 0;
  let aoiAllClients = 0;
  let aoiOtherClients = 0;

  for (const filePath of input.files) {
    const result = input.resolveFile(filePath);
    if (!result) {
      continue;
    }
    const nodesById = new Map(result.nodes.map(node => [node.id, node]));
    for (const edge of result.edges) {
      const target = nodesById.get(edge.toNodeId);
      if (!target) {
        continue;
      }
      const caller = nodesById.get(edge.fromNodeId);
      const callerLabel = caller?.label ?? edge.fromNodeId;

      // broadcast edge (allClients/otherClients, established by the parse layer)
      if (edge.messageKind === 'broadcast') {
        const isAll = edge.evidence.type === 'syntax-anchor' &&
          edge.evidence.detail.includes('allClients:');
        const kind: FlowAudienceKind = isAll ? 'aoi-all-clients' : 'aoi-other-clients';
        if (isAll) {
          aoiAllClients += 1;
        } else {
          aoiOtherClients += 1;
        }
        audiences.push({
          audience: kind,
          methodName: target.fn?.name ?? '',
          callEdge: edge,
          callerLabel,
          declarationNodeId: target.id,
          noFabricatedReceiver:
            target.instanceCandidates.length === 0 && target.entity === null
        });
        continue;
      }

      // component slot edge (produced by the parse layer per the registry; target carries component-slot candidates)
      const slotCandidate = target.instanceCandidates.find(
        candidate => candidate.kind === 'component-slot'
      );
      if (slotCandidate && slotCandidate.kind === 'component-slot') {
        const slot = slotCandidate.identity;
        const registry = input.componentSlots?.get(slot);
        const defLocationMatchesRegistry = Boolean(
          registry &&
          target.entity?.name === registry.entity &&
          target.declaration?.file === registry.defFile &&
          target.declaration?.line === registry.line
        );
        if (slotCandidate) {
          singleComponentSlot += 1;
        }
        componentCalls.push({
          slot,
          componentEntity: target.entity?.name ?? '',
          methodName: target.fn?.name ?? '',
          callEdge: edge,
          callerLabel,
          declarationNodeId: target.id,
          defLocationMatchesRegistry
        });
        continue;
      }

      // single-target mailbox send (self.<role>.X, rpc syntax-anchored edge)
      if (
        edge.messageKind === 'rpc' &&
        edge.syncAsync === 'async-send' &&
        edge.callSite !== null &&
        target.kind === 'rpc-declaration' &&
        target.instanceCandidates.length === 0
      ) {
        singleMailbox += 1;
        audiences.push({
          audience: 'single-mailbox',
          methodName: target.fn?.name ?? '',
          callEdge: edge,
          callerLabel,
          declarationNodeId: target.id,
          noFabricatedReceiver: false
        });
        continue;
      }

      // unregistered slot: only the unknown-receiver two-segment chain (evidence of the form self.<slot>.<callee>;
      // other unresolved codes such as face-invalid are not the slot face -- allClients on the base face is an illegal broadcast
      // attempt, not passing as a known slot); mid-segment attribute chains of three or more segments are not slots, honestly left unknown
      if (
        edge.messageKind === 'unresolved' &&
        edge.unresolvedReason?.code === 'unknown-receiver' &&
        edge.evidence.type === 'syntax-anchor'
      ) {
        const m = /^self\.([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(
          edge.evidence.detail
        );
        if (m && !unknownSlotSeen.has(`${m[1]}\u001f${m[2]}\u001f${callerLabel}`)) {
          unknownSlotSeen.add(`${m[1]}\u001f${m[2]}\u001f${callerLabel}`);
          unknownSlotCalls.push({
            slot: m[1],
            methodName: m[2],
            callerLabel
          });
        }
      }
    }
  }

  return {
    audiences,
    componentCalls,
    unknownSlotCalls,
    summary: {
      singleMailbox,
      singleComponentSlot,
      aoiAllClients,
      aoiOtherClients,
      unknownSlots: unknownSlotCalls.length
    }
  };
}
