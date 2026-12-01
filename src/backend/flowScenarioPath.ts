/**
 * KFLOW business scenario paths (FLOW-012, the end-to-end scenario walkthrough core of G2).
 *
 * Acceptance: for a selected entry, query the local frames and cross-process edges of Client->Base->Cell->Client;
 * branches are candidates, not a fixed execution order.
 *
 * Criteria:
 *   - scenario = a bounded walkthrough from one entry frame: local frame (parse graph local-call) -> cross-process
 *     send edge (async-send) -> jump to the remote execution frame via the FLOW-007 two-segment link -> recurse into
 *     its local subtree; broadcast edges only record the send step (the audience is a dynamic AOI set with no single
 *     execution frame to connect to -- FLOW-008 red line); unresolved sends do not continue (the reason is on the
 *     FLOW-007/011 face);
 *   - the step order is a "walkthrough trace", not an execution order: branch conditions on edges always land in
 *     branchCandidates (candidates, not a fixed execution order; else-branch semantics not expanded, honestly labelled);
 *   - bounded depth + visited guard against cycles; over the bound is honestly truncated;
 *   - reuse of existing faces: FLOW-004 parse graph / FLOW-007 rpc two-segment link / FLOW-003 protocol
 *     condition field -- this core only assembles, creates no new evidence.
 */

import type { FlowCallResolverResult } from './flowCallResolver';
import { buildRpcLinks, type FlowRpcLinkInput } from './flowRpcLinks';
import type { FlowGraphEdge, FlowGraphNode, FlowProcessRole } from './flowGraphModel';

export interface FlowScenarioEntryPoint {
  filePath: string;
  functionName: string;
}

export interface FlowScenarioInput {
  rootKey: string;
  entry: FlowScenarioEntryPoint;
  files: string[];
  resolveFile: (filePath: string) => FlowCallResolverResult | null;
  resolveDefMethod: FlowRpcLinkInput['resolveDefMethod'];
  resolveImplementation: FlowRpcLinkInput['resolveImplementation'];
  /** Walkthrough depth bound (default 8; over the bound is honestly truncated) */
  maxDepth?: number;
}

export type FlowScenarioStepKind =
  | 'local-frame'
  | 'cross-process-send'
  | 'remote-exec';

export interface FlowScenarioStep {
  index: number;
  kind: FlowScenarioStepKind;
  role: FlowProcessRole;
  nodeId: string;
  label: string;
  /** Walkthrough depth (entry frame 0; depth-bound judgement = this step's depth >= maxDepth stops) */
  depth: number;
  /** The edge leading to this step (none for the entry frame) */
  edge: FlowGraphEdge | null;
  /** Send edge id corresponding to the remote-exec step (present for remote-exec) */
  viaSendEdgeId: string | null;
}

export interface FlowScenarioBranchCandidate {
  /** Branch condition verbatim (if/elif header; else branch = negated-branch semantics not expanded) */
  text: string;
  kind: 'if-branch' | 'type-discriminant' | 'caller-asserted' | 'other';
  /** Edge id of the step where the condition lives */
  edgeId: string;
  /** Candidate semantics annotation (not a fixed execution order) */
  note: string;
}

export interface FlowScenarioResult {
  entryNodeId: string;
  entryRole: FlowProcessRole;
  steps: FlowScenarioStep[];
  branchCandidates: FlowScenarioBranchCandidate[];
  truncated: boolean;
  /** Depth bound of this walkthrough (truncation boundary criterion: step.depth >= maxDepth) */
  maxDepth: number;
}

export function buildScenarioPath(input: FlowScenarioInput): FlowScenarioResult {
  const maxDepth = input.maxDepth ?? 8;
  const fileGraphs = new Map<string, FlowCallResolverResult | null>();
  const graphFor = (filePath: string): FlowCallResolverResult | null => {
    if (!fileGraphs.has(filePath)) {
      fileGraphs.set(filePath, input.resolveFile(filePath));
    }
    return fileGraphs.get(filePath) ?? null;
  };

  const rpc = buildRpcLinks({
    rootKey: input.rootKey,
    files: input.files,
    resolveFile: input.resolveFile,
    resolveDefMethod: input.resolveDefMethod,
    resolveImplementation: input.resolveImplementation
  });
  const linkBySendEdge = new Map(rpc.links.map(link => [link.sendEdge.id, link]));

  const entryGraph = graphFor(input.entry.filePath);
  if (!entryGraph) {
    throw new Error(`scenario entry file not resolvable: ${input.entry.filePath}`);
  }
  const entryNode = entryGraph.nodes.find(
    node =>
      node.kind === 'function' &&
      node.fn?.name === input.entry.functionName &&
      node.fn?.filePath === input.entry.filePath
  );
  if (!entryNode) {
    throw new Error(`scenario entry function not found: ${input.entry.functionName}`);
  }

  const steps: FlowScenarioStep[] = [];
  const branchCandidates: FlowScenarioBranchCandidate[] = [];
  const visited = new Set<string>();
  let truncated = false;

  const recordCandidate = (edge: FlowGraphEdge): void => {
    if (!edge.condition) {
      return;
    }
    branchCandidates.push({
      text: edge.condition.text,
      kind: edge.condition.kind,
      edgeId: edge.id,
      note: '分支为候选路径,不是固定执行顺序'
    });
  };

  const visit = (
    node: FlowGraphNode,
    depth: number,
    via?: { edge: FlowGraphEdge; sendEdgeId: string }
  ): void => {
    if (visited.has(node.id)) {
      return;
    }
    visited.add(node.id);
    steps.push({
      index: steps.length,
      kind: via ? 'remote-exec' : 'local-frame',
      role: node.role,
      nodeId: node.id,
      label: node.label,
      depth,
      edge: via?.edge ?? null,
      viaSendEdgeId: via?.sendEdgeId ?? null
    });
    if (depth >= maxDepth) {
      truncated = true;
      return;
    }
    const graph = graphFor(node.fn?.filePath ?? input.entry.filePath);
    if (!graph) {
      return;
    }
    const nodesById = new Map(graph.nodes.map(candidate => [candidate.id, candidate]));
    for (const edge of graph.edges) {
      if (edge.fromNodeId !== node.id || edge.unresolvedReason !== null) {
        continue;
      }
      recordCandidate(edge);
      const target = nodesById.get(edge.toNodeId);
      if (!target) {
        continue;
      }
      // local call frame (same process, synchronous)
      if (edge.messageKind === 'local-call' && target.kind === 'function') {
        visit(target, depth + 1);
        continue;
      }
      // cross-process send (async-send) -> FLOW-007 two-segment jump to the remote execution frame
      if (
        edge.syncAsync === 'async-send' &&
        (edge.messageKind === 'rpc' || edge.messageKind === 'broadcast')
      ) {
        steps.push({
          index: steps.length,
          kind: 'cross-process-send',
          role: edge.direction.toRole,
          nodeId: target.id,
          label: target.label,
          depth,
          edge,
          viaSendEdgeId: edge.id
        });
        const link = linkBySendEdge.get(edge.id);
        if (link) {
          visit(link.implNode, depth + 1, { edge: link.execEdge, sendEdgeId: edge.id });
        }
        // broadcast / unconnected send: only the send step is recorded (dynamic audience set or def/implementation gap; no fabricated execution frame)
      }
    }
  };

  visit(entryNode, 0);
  return {
    entryNodeId: entryNode.id,
    entryRole: entryNode.role,
    steps,
    branchCandidates,
    truncated,
    maxDepth
  };
}
