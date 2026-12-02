import type { RenderEdge, RenderGraph, RenderNode, RenderNodeKind } from '../entityDependencyGraphView';

/**
 * Entity relations browser (RUST-178/KBE-008) pure core, zero vscode:
 * a lazily loaded view model "focus entity -> bidirectional adjacency -> expand on demand" on top of the existing
 * full dependency graph (RenderGraph, the same shape after normalising the Rust core or the TS fallback source). Bidirectional = expanding a
 * node collects both the edges starting from it (component/property type/implementation) and the edges pointing to it (inheritance/
 * registration/referenced-by); lazy = initially only the focus and its direct adjacency are shown, deeper nodes expand level by
 * level on click, the full graph data lives in host memory, the panel renders only the visible subgraph.
 *
 * Rendering reuse face: relationsToRenderGraph projects the view model back into the RenderGraph shape
 * (source/paths kept as is, stats recomputed for the subgraph, legacyStats not carried over -- subgraph statistics
 * never pass as full-graph figures), so the panel's generateMermaidGraph goes through each source's existing rendering
 * branch. The click semantics of the relations mermaid are distinguished by renderRelationsMermaid's directive line:
 * expanded nodes send openFilePath (click opens the file), unexpanded nodes send
 * relationsExpand (click expands) -- the HTML delegation resolves each directive separately, the panel needs no
 * extra state injection.
 *
 * Honest boundary: focus id not in the graph -> ok:false + candidate list (never guessing a similar name);
 * idempotent expansion (repeated click / unknown node) honestly returns expanded:false with zero increments; edges
 * deduplicated by (from,to,kind) so full-graph duplicate edges do not double in the subgraph.
 */

/** View node: the full-graph adjacency count is the lazy-loading badge ("N more to expand"), independent of the expanded state. */
export interface RelationsViewNode {
  readonly id: string;
  readonly name: string;
  readonly kind: RenderNodeKind;
  readonly filePath: string;
  /** Direct adjacency count in the full graph (out + in, deduplicated), including visible adjacency */
  readonly neighborCount: number;
  readonly expanded: boolean;
  /** Expansion levels from the focus (focus = 0, +1 per hop; first-seen keeps its first-seen depth) */
  readonly depth: number;
}

export interface RelationsViewModel {
  readonly focusId: string;
  readonly nodes: readonly RelationsViewNode[];
  /** Visible edges (both endpoints visible), deduplicated by (from,to,kind) */
  readonly edges: readonly RenderEdge[];
  /** Expanded node ids (focus included; decides the rendering directive line and the click semantics) */
  readonly expandedIds: readonly string[];
}

export type EntityRelationsViewResult =
  | { readonly ok: true; readonly model: RelationsViewModel }
  | { readonly ok: false; readonly reason: 'focus-not-found'; readonly candidates: readonly string[] };

export interface EntityRelationsExpansion {
  readonly model: RelationsViewModel;
  /** Whether this call really expanded new nodes (idempotent replay / unknown node = false, zero increments) */
  readonly expanded: boolean;
  readonly addedNodes: number;
  readonly addedEdges: number;
}

/** Direct node adjacency table (out + in unified; id -> set of adjacent ids) */
function buildAdjacency(edges: readonly RenderEdge[]): Map<string, Set<string>> {
  const adjacency = new Map<string, Set<string>>();
  const touch = (id: string): Set<string> => {
    let set = adjacency.get(id);
    if (!set) {
      set = new Set<string>();
      adjacency.set(id, set);
    }
    return set;
  };
  for (const edge of edges) {
    touch(edge.from).add(edge.to);
    touch(edge.to).add(edge.from);
  }
  return adjacency;
}

/** Visible-edge collection: collected only when both endpoints are visible, deduplicated by (from,to,kind) so duplicate edges do not double */
function visibleEdges(edges: readonly RenderEdge[], visible: ReadonlySet<string>): RenderEdge[] {
  const result: RenderEdge[] = [];
  const seen = new Set<string>();
  for (const edge of edges) {
    if (!visible.has(edge.from) || !visible.has(edge.to)) {
      continue;
    }
    const key = `${edge.from}\u0000${edge.to}\u0000${edge.kind}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(edge);
  }
  return result;
}

/** View node production (full-graph adjacency count independent of visibility, for the lazy-loading badge; depth from depthById) */
function buildViewNodes(
  graph: RenderGraph,
  visible: ReadonlySet<string>,
  adjacency: ReadonlyMap<string, Set<string>>,
  expanded: ReadonlySet<string>,
  depthBy: ReadonlyMap<string, number>
): RelationsViewNode[] {
  const nodes: RelationsViewNode[] = [];
  for (const node of graph.nodes) {
    if (!visible.has(node.id)) {
      continue;
    }
    nodes.push({
      id: node.id,
      name: node.name,
      kind: node.kind,
      filePath: node.filePath,
      neighborCount: adjacency.get(node.id)?.size ?? 0,
      expanded: expanded.has(node.id),
      depth: depthBy.get(node.id) ?? 0
    });
  }
  return nodes;
}

/**
 * Create the view: focus + bidirectional direct adjacency visible immediately (the first level is free), the focus marked expanded,
 * adjacent nodes await a click to expand (lazy loading from the second level on).
 */
export function createEntityRelationsViewModel(
  graph: RenderGraph,
  focusId: string
): EntityRelationsViewResult {
  const focus = graph.nodes.find(node => node.id === focusId);
  if (!focus) {
    return { ok: false, reason: 'focus-not-found', candidates: relationFocusCandidates(graph) };
  }
  const adjacency = buildAdjacency(graph.edges);
  const direct = adjacency.get(focusId) ?? new Set<string>();
  const visible = new Set<string>([focusId, ...direct]);
  const expanded = new Set<string>([focusId]);
  const depthBy = new Map<string, number>([[focusId, 0]]);
  for (const neighbor of direct) {
    depthBy.set(neighbor, 1);
  }
  return {
    ok: true,
    model: {
      focusId,
      nodes: buildViewNodes(graph, visible, adjacency, expanded, depthBy),
      edges: visibleEdges(graph.edges, visible),
      expandedIds: [focusId]
    }
  };
}

/**
 * Lazy expansion: merge nodeId's full-graph adjacency into the visible set (bidirectional), recompute the visible edges.
 * Idempotent: node not visible / already expanded / not in the full graph -> expanded:false, the original model returned.
 */
export function expandEntityRelations(
  model: RelationsViewModel,
  graph: RenderGraph,
  nodeId: string
): EntityRelationsExpansion {
  const visible = new Set<string>(model.nodes.map(node => node.id));
  const expanded = new Set<string>(model.expandedIds);
  if (!visible.has(nodeId) || expanded.has(nodeId) || !graph.nodes.some(node => node.id === nodeId)) {
    return { model, expanded: false, addedNodes: 0, addedEdges: 0 };
  }
  const adjacency = buildAdjacency(graph.edges);
  const beforeCount = visible.size;
  const depthBy = new Map<string, number>(model.nodes.map(node => [node.id, node.depth]));
  const nodeDepth = depthBy.get(nodeId) ?? 0;
  for (const neighbor of adjacency.get(nodeId) ?? new Set<string>()) {
    visible.add(neighbor);
    if (!depthBy.has(neighbor)) {
      depthBy.set(neighbor, nodeDepth + 1);
    }
  }
  expanded.add(nodeId);
  const nextEdges = visibleEdges(graph.edges, visible);
  const nextModel: RelationsViewModel = {
    focusId: model.focusId,
    nodes: buildViewNodes(graph, visible, adjacency, expanded, depthBy),
    edges: nextEdges,
    expandedIds: [...expanded]
  };
  return {
    model: nextModel,
    expanded: true,
    addedNodes: nextModel.nodes.length - beforeCount,
    addedEdges: nextEdges.length - model.edges.length
  };
}

/**
 * View model -> RenderGraph subgraph projection (source/paths kept as is; stats recomputed for the subgraph;
 * legacyStats not carried over -- that is the full-graph figure, subgraph statistics never pass as it).
 */
export function relationsToRenderGraph(model: RelationsViewModel, source: RenderGraph): RenderGraph {
  const byId = new Map(source.nodes.map(node => [node.id, node]));
  const nodes = model.nodes
    .map(node => byId.get(node.id))
    .filter((node): node is RenderNode => node !== undefined);
  const countBy = (kind: RenderNodeKind): number => nodes.filter(node => node.kind === kind).length;
  // the stats card of the ts fallback source goes through the legacyStats branch (the template forks by source): here recomputed honestly
  // for the **current subgraph** (entity count / three types faces / visible depth / hottest node of the visible edges),
  // never carrying the full-graph legacyStats over
  const incident = new Map<string, number>();
  for (const edge of model.edges) {
    incident.set(edge.from, (incident.get(edge.from) ?? 0) + 1);
    incident.set(edge.to, (incident.get(edge.to) ?? 0) + 1);
  }
  let mostReferenced = '-';
  let maxIncident = 0;
  for (const node of model.nodes) {
    const count = incident.get(node.id) ?? 0;
    if (count > maxIncident) {
      maxIncident = count;
      mostReferenced = node.name;
    }
  }
  const typesInclude = (face: string): number =>
    nodes.filter(node => (node.types ?? []).includes(face)).length;
  return {
    nodes,
    edges: [...model.edges],
    paths: source.paths,
    stats: {
      nodeCount: nodes.length,
      edgeCount: model.edges.length,
      entityCount: countBy('entity'),
      defCount: countBy('def'),
      interfaceCount: countBy('interface'),
      componentCount: countBy('component'),
      typeCount: countBy('type'),
      pythonCount: countBy('python')
    },
    legacyStats: {
      totalEntities: countBy('entity'),
      baseEntities: typesInclude('Base'),
      cellEntities: typesInclude('Cell'),
      clientEntities: typesInclude('Client'),
      maxDepth: model.nodes.reduce((max, node) => Math.max(max, node.depth), 0),
      mostReferenced
    },
    source: source.source
  };
}

/**
 * Focus resolution: exact id hit first; otherwise hit by name (entity kind first, then the first hit in
 * declaration order). The basename of an active editor's .def/.py file can be passed directly as focus.
 */
export function resolveRelationsFocusId(graph: RenderGraph, focus: string): string | null {
  if (focus.length === 0) {
    return null;
  }
  if (graph.nodes.some(node => node.id === focus)) {
    return focus;
  }
  const byName = graph.nodes.filter(node => node.name === focus);
  if (byName.length === 0) {
    return null;
  }
  const entity = byName.find(node => node.kind === 'entity');
  return (entity ?? byName[0]).id;
}

/** Candidate list: entities first (name order), other kinds after (name order); ids deduplicated. */
export function relationFocusCandidates(graph: RenderGraph): string[] {
  const entities = graph.nodes
    .filter(node => node.kind === 'entity')
    .map(node => node.name)
    .sort((a, b) => a.localeCompare(b));
  const others = graph.nodes
    .filter(node => node.kind !== 'entity')
    .map(node => node.name)
    .sort((a, b) => a.localeCompare(b));
  return [...new Set([...entities, ...others])];
}

const RELATIONS_ARROW: Record<string, string> = {
  inheritance: '-->',
  registration: '---',
  'is-a': '-.->',
  'has-a': '--o',
  implements: '==>',
  'property-type': '-->',
  'method-impl': '-.->'
};

const RELATIONS_KIND_ORDER: RenderNodeKind[] = ['entity', 'def', 'interface', 'component', 'type', 'python'];

const RELATIONS_KIND_STYLE: Record<RenderNodeKind, string> = {
  entity: 'fill:#173a5e,stroke:#3794ff,stroke-width:2px;',
  def: 'fill:#1d3a2a,stroke:#89d185,stroke-width:2px;',
  interface: 'fill:#3a2d10,stroke:#cca700,stroke-width:2px;',
  component: 'fill:#2d1d3a,stroke:#c586c0,stroke-width:2px;',
  type: 'fill:#3a3a3a,stroke:#aaaaaa,stroke-width:1px;',
  python: 'fill:#0f2a1f,stroke:#4ec9b0,stroke-width:2px;'
};

const RELATIONS_FOCUS_STYLE = 'fill:#4b2e83,stroke:#d7a4ff,stroke-width:3px;';

/** String-quote escaping of the mermaid directive line (same criteria as the existing clickLine):
 * backslash first so it cannot turn a trailing path separator into an escape of the closing quote. */
function escapeDirectiveValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Relations subgraph mermaid rendering. The key difference from full-graph rendering is the directive line:
 * - expanded nodes (focus included) with a file path -> `click <id> openFilePath "<path>"`,
 *   click behaviour = open the file (same as the full graph);
 * - unexpanded nodes -> `click <id> relationsExpand "<id>"`, the HTML delegation parses it and sends the
 *   expand message; the node label suffix `+N` (full-graph adjacency count) exposes the lazy-loading affordance.
 * Arrows and classDef fork by graph source: the rust source forks arrows by edge kind and emits classDef per
 * kind; the ts fallback source always uses solid arrows + Base/Cell/Client type classes (one-to-one with the two
 * full-graph branches). The focus node gets the focusNode class appended for highlighting.
 */
export function renderRelationsMermaid(model: RelationsViewModel, source: RenderGraph): string {
  const byId = new Map(source.nodes.map(node => [node.id, node]));
  const expanded = new Set(model.expandedIds);
  let mermaid = 'graph TD\n';
  for (const viewNode of model.nodes) {
    const badge = viewNode.expanded ? '' : `＋${viewNode.neighborCount}`;
    mermaid += `  ${viewNode.id}["${viewNode.name}${badge}"]\n`;
  }
  for (const edge of model.edges) {
    if (source.source === 'rust') {
      const arrow = RELATIONS_ARROW[edge.kind] ?? '-->';
      mermaid += edge.label !== undefined
        ? `  ${edge.from} ${arrow}|${edge.label}| ${edge.to}\n`
        : `  ${edge.from} ${arrow} ${edge.to}\n`;
    } else {
      const label = edge.label ?? '';
      mermaid += label
        ? `  ${edge.from} -->|${label}| ${edge.to}\n`
        : `  ${edge.from} --> ${edge.to}\n`;
    }
  }
  for (const viewNode of model.nodes) {
    if (expanded.has(viewNode.id) && viewNode.filePath) {
      mermaid += `  click ${viewNode.id} openFilePath "${escapeDirectiveValue(viewNode.filePath)}"\n`;
    } else if (!expanded.has(viewNode.id)) {
      mermaid += `  click ${viewNode.id} relationsExpand "${escapeDirectiveValue(viewNode.id)}"\n`;
    }
  }
  if (source.source === 'rust') {
    for (const kind of RELATIONS_KIND_ORDER) {
      if (model.nodes.some(node => node.kind === kind)) {
        mermaid += `  classDef ${kind}Node ${RELATIONS_KIND_STYLE[kind]};\n`;
      }
    }
    for (const viewNode of model.nodes) {
      const origin = byId.get(viewNode.id);
      if (origin && viewNode.id !== model.focusId) {
        mermaid += `  class ${viewNode.id} ${origin.kind}Node;\n`;
      }
    }
  } else {
    mermaid += '\n  classDef baseNode fill:#173a5e,stroke:#3794ff,stroke-width:2px;\n';
    mermaid += '  classDef cellNode fill:#1d3a2a,stroke:#89d185,stroke-width:2px;\n';
    mermaid += '  classDef clientNode fill:#3a2d10,stroke:#cca700,stroke-width:2px;\n';
    for (const viewNode of model.nodes) {
      const origin = byId.get(viewNode.id);
      const types = origin?.types ?? [];
      if (types.includes('Base')) {
        mermaid += `  class ${viewNode.id} baseNode;\n`;
      }
      if (types.includes('Cell')) {
        mermaid += `  class ${viewNode.id} cellNode;\n`;
      }
      if (types.includes('Client')) {
        mermaid += `  class ${viewNode.id} clientNode;\n`;
      }
    }
  }
  if (model.nodes.some(node => node.id === model.focusId)) {
    mermaid += `  classDef focusNode ${RELATIONS_FOCUS_STYLE}\n`;
    mermaid += `  class ${model.focusId} focusNode;\n`;
  }
  return mermaid;
}
