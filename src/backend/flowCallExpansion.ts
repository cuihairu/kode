/**
 * KFLOW local call tree expansion (FLOW-005, the aggregation core of G2 static call paths).
 *
 * Acceptance: supports entry downstream / callers upstream, branch conditions, recursion cycles and depth truncation; the same function
 * called several times keeps its call sites, never collapsed into one frame. Input = FLOW-004 parse-core per-file results
 * (the host provides resolveFile; cross-file nodes merge by protocol identity id), output = FlowGraph
 * (FLOW-003 protocol).
 *
 * Criteria:
 *   - entry downstream: DFS from the root function frame; a function frame's out-edges come from its **declaring file**'s
 *     parse result (fn.filePath; module pseudo-frames recovered by the file containing their out-edges); rpc-declaration
 *     /unresolved/external-entry are dead ends (cross-process landing spots and client evidence belong to FLOW-006/
 *     007, not expanded in this core);
 *   - callers upstream: first build a reverse index over all registered files (toNodeId -> call edges),
 *     then DFS the caller chain; the upstream view's edges are rebuilt with direction.kind='upstream-caller'
 *     (call direction from=caller unchanged, only a query-context mark);
 *   - branch conditions: edges carry FLOW-004's condition candidates (kept verbatim by the expansion, execution
 *     order not adjudicated);
 *   - recursion cycles: target already on the current DFS path (ancestors including itself) -> the edge is marked unresolvedReason
 *     {code:'recursion'}, the cycle is not expanded further (the node itself is still a resolved function, entering the graph on first visit);
 *   - depth truncation: nodes reaching maxDepth **enter the graph with their out-edges and target nodes as usual** (facts), but are no
 *     longer expanded, query.truncatedAtDepth=maxDepth recorded honestly, never silent;
 *   - call-site retention: edge identity includes the call site, the parse layer already emits multiple out-edges per call site, the
 *     expansion layer does not dedupe/merge (same node pair called several times = several edges, guaranteed by the protocol).
 */

import {
  flowGraphEdge,
  type FlowGraph,
  type FlowGraphEdge,
  type FlowGraphNode,
  type FlowUnresolvedReason
} from './flowGraphModel';
import type { FlowCallResolverResult } from './flowCallResolver';

export interface FlowExpansionInput {
  /** Root function: declaring file + enclosing class (module function = null) + function name */
  root: { filePath: string; className: string | null; functionName: string };
  direction: 'downstream' | 'upstream';
  /** Maximum expansion depth (root = 0; frames at the limit do not drill further, out-edges and target nodes still enter the graph) */
  maxDepth: number;
  /** Reverse-index scan domain (needed by upstream; downstream may pass an empty array) */
  files: string[];
  /** Per-file parse (host cache; null = unreadable, an honest dead end) */
  resolveFile: (filePath: string) => FlowCallResolverResult | null;
}

export interface FlowExpansionResult {
  graph: FlowGraph;
  /** Function frames actually drilled into (including frames at the limit, excluding dead ends) */
  expandedNodeCount: number;
  /** Number of edges marked as recursion cycles */
  recursionEdgeCount: number;
}

interface FileBundle {
  result: FlowCallResolverResult;
  nodesById: Map<string, FlowGraphNode>;
}

export function expandFlowCallTree(
  input: FlowExpansionInput
): FlowExpansionResult {
  const fileBundles = new Map<string, FileBundle | null>();
  const bundleOf = (filePath: string): FileBundle | null => {
    const cached = fileBundles.get(filePath);
    if (cached !== undefined) {
      return cached;
    }
    const result = input.resolveFile(filePath);
    const bundle: FileBundle | null = result
      ? {
          result,
          nodesById: new Map(result.nodes.map(node => [node.id, node]))
        }
      : null;
    fileBundles.set(filePath, bundle);
    return bundle;
  };

  const graphNodes = new Map<string, FlowGraphNode>();
  const graphEdges = new Map<string, FlowGraphEdge>();
  const addNode = (node: FlowGraphNode): void => {
    if (!graphNodes.has(node.id)) {
      graphNodes.set(node.id, node);
    }
  };
  const addEdge = (edge: FlowGraphEdge): void => {
    graphEdges.set(edge.id, edge);
  };
  /** Cycle mark: rebuild the same-identity edge (the reason is not part of the edge identity, id unchanged) adding the recursion reason */
  const markRecursion = (edge: FlowGraphEdge, detail: string): FlowGraphEdge =>
    flowGraphEdge({
      fromNodeId: edge.fromNodeId,
      toNodeId: edge.toNodeId,
      callSite: edge.callSite,
      direction: edge.direction,
      syncAsync: edge.syncAsync,
      condition: edge.condition,
      messageKind: edge.messageKind,
      evidence: edge.evidence,
      unresolvedReason: {
        code: 'recursion',
        detail
      } satisfies FlowUnresolvedReason
    });

  // -- root location -----------------------------------------------------------------
  const rootBundle = bundleOf(input.root.filePath);
  if (!rootBundle) {
    throw new Error(`root file not resolvable: ${input.root.filePath}`);
  }
  const rootNode = rootBundle.result.nodes.find(node =>
    node.kind === 'function' &&
    node.fn?.name === input.root.functionName &&
    node.fn?.filePath === input.root.filePath &&
    (input.root.className
      ? node.entity?.name === input.root.className
      : node.entity === null)
  );
  if (!rootNode) {
    throw new Error(
      `root function not found: ${input.root.className ?? '(module)'}.${input.root.functionName} in ${input.root.filePath}`
    );
  }
  addNode(rootNode);

  const truncated = { hit: false };
  let expandedNodeCount = 0;
  let recursionEdgeCount = 0;

  /** File holding a function frame's out-edges: fn.filePath; module pseudo-frames recovered by the file containing their out-edges. */
  const homeBundleOf = (node: FlowGraphNode): FileBundle | null => {
    if (node.fn?.filePath) {
      return bundleOf(node.fn.filePath);
    }
    for (const bundle of fileBundles.values()) {
      if (bundle && bundle.result.edges.some(edge => edge.fromNodeId === node.id)) {
        return bundle;
      }
    }
    return null;
  };

  // -- entry downstream: declaring-file DFS -----------------------------------------------
  const expandDownstream = (): void => {
    type Frame = { nodeId: string; depth: number; path: string[] };
    const expanded = new Set<string>();
    const stack: Frame[] = [
      { nodeId: rootNode.id, depth: 0, path: [rootNode.id] }
    ];
    while (stack.length > 0) {
      const frame = stack.pop() as Frame;
      if (expanded.has(frame.nodeId)) {
        continue;
      }
      expanded.add(frame.nodeId);
      expandedNodeCount += 1;
      const node = graphNodes.get(frame.nodeId);
      if (!node) {
        continue;
      }
      const home = homeBundleOf(node);
      if (!home) {
        continue;
      }
      if (frame.depth >= input.maxDepth) {
        // at the limit: out-edges and target nodes enter the graph as usual (facts), no further drilling, truncation recorded honestly
        truncated.hit = true;
        for (const edge of home.result.edges) {
          if (edge.fromNodeId !== frame.nodeId) {
            continue;
          }
          addEdge(edge);
          const target = home.nodesById.get(edge.toNodeId);
          if (target) {
            addNode(target);
          }
        }
        continue;
      }
      for (const edge of home.result.edges) {
        if (edge.fromNodeId !== frame.nodeId) {
          continue;
        }
        addEdge(edge);
        const target = home.nodesById.get(edge.toNodeId);
        if (!target) {
          continue;
        }
        addNode(target);
        if (target.kind !== 'function') {
          continue; // rpc-declaration/unresolved/external-entry dead end
        }
        if (frame.path.includes(target.id)) {
          // recursion cycle: mark the edge, do not expand further (the node itself is already in the graph, expanded on first visit)
          addEdge(markRecursion(edge, `递归环:展开路径回到 ${target.label}`));
          recursionEdgeCount += 1;
          continue;
        }
        if (expanded.has(target.id)) {
          continue; // diamond merge: edges kept, no duplicate expansion
        }
        stack.push({
          nodeId: target.id,
          depth: frame.depth + 1,
          path: [...frame.path, target.id]
        });
      }
    }
  };

  // -- callers upstream: reverse-index DFS over all registered files -------------------------
  const expandUpstream = (): void => {
    const reverseIndex = new Map<string, Array<{ edge: FlowGraphEdge; bundle: FileBundle }>>();
    for (const filePath of input.files) {
      const bundle = bundleOf(filePath);
      if (!bundle) {
        continue;
      }
      for (const edge of bundle.result.edges) {
        const bucket = reverseIndex.get(edge.toNodeId);
        if (bucket) {
          bucket.push({ edge, bundle });
        } else {
          reverseIndex.set(edge.toNodeId, [{ edge, bundle }]);
        }
      }
    }
    type Frame = { nodeId: string; depth: number; path: string[] };
    const expanded = new Set<string>();
    const stack: Frame[] = [
      { nodeId: rootNode.id, depth: 0, path: [rootNode.id] }
    ];
    while (stack.length > 0) {
      const frame = stack.pop() as Frame;
      if (expanded.has(frame.nodeId)) {
        continue;
      }
      expanded.add(frame.nodeId);
      expandedNodeCount += 1;
      if (frame.depth >= input.maxDepth) {
        truncated.hit = true;
      }
      const callers = reverseIndex.get(frame.nodeId) ?? [];
      for (const { edge, bundle } of callers) {
        // upstream view: direction.kind re-labelled upstream-caller (call direction unchanged)
        const viewEdge = flowGraphEdge({
          fromNodeId: edge.fromNodeId,
          toNodeId: edge.toNodeId,
          callSite: edge.callSite,
          direction: {
            fromRole: edge.direction.fromRole,
            toRole: edge.direction.toRole,
            kind: 'upstream-caller'
          },
          syncAsync: edge.syncAsync,
          condition: edge.condition,
          messageKind: edge.messageKind,
          evidence: edge.evidence,
          unresolvedReason: edge.unresolvedReason
        });
        const caller = bundle.nodesById.get(edge.fromNodeId);
        if (!caller) {
          continue;
        }
        addNode(caller);
        if (caller.kind === 'function' && frame.path.includes(caller.id)) {
          addEdge(markRecursion(viewEdge, `递归环:调用者链回到 ${caller.label}`));
          recursionEdgeCount += 1;
          continue;
        }
        addEdge(viewEdge);
        if (caller.kind !== 'function') {
          continue; // external-entry/unresolved caller dead end
        }
        if (expanded.has(caller.id) || frame.depth >= input.maxDepth) {
          continue;
        }
        stack.push({
          nodeId: caller.id,
          depth: frame.depth + 1,
          path: [...frame.path, caller.id]
        });
      }
    }
  };

  if (input.direction === 'downstream') {
    expandDownstream();
  } else {
    expandUpstream();
  }

  const graph: FlowGraph = {
    query: {
      kind: input.direction,
      rootNodeId: rootNode.id,
      truncatedAtDepth: truncated.hit ? input.maxDepth : null
    },
    nodes: [...graphNodes.values()],
    edges: [...graphEdges.values()]
  };
  return { graph, expandedNodeCount, recursionEdgeCount };
}
