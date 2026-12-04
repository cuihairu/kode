// SRC-012: the dependency-graph rendering half moved out of entityDependencyWebView.ts (a pure move): the rendering-layer types
// (RenderNodeKind/RenderNode/RenderEdge/RenderGraph), the style/emoji tables, rust id sanitization,
// the three-source normalization (normalizeDependencyGraph/normalizeGraphSource/normalizeRustGraph) and
// the legacy/rust two mermaid renderings. The region's original text unchanged (only renderLegacy/renderRustMermaid
// gained export for the panel class to call); types-only imports, no runtime cycle.
import type { DependencyGraph } from './entityDependency';
import type { DependencyGraphRust } from './backend/dependencyGraphRust';
import type { DependencyGraphSource } from './backend/warmupStages';
export type RenderNodeKind = 'entity' | 'def' | 'interface' | 'component' | 'type' | 'python';

/**
 * The normalized render node: id is the final mermaid id (rawId sanitized + collision-resolved), label the display name.
 */
export interface RenderNode {
  readonly id: string;
  readonly rawId: string;
  readonly label: string;
  readonly name: string;
  readonly filePath: string;
  readonly kind: RenderNodeKind;
  readonly types?: string[];
}

export interface RenderEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly label?: string;
}

/**
 * The unified two-source render graph: the Rust source carries three key paths and eight counters; the TS fallback source
 * has paths null and additionally carries legacyStats (the data face of the six legacy stat cards).
 */
export interface RenderGraph {
  readonly nodes: RenderNode[];
  readonly edges: RenderEdge[];
  readonly paths: { entitiesXml: string; defsRoot: string; typesXml: string } | null;
  readonly stats: {
    nodeCount: number;
    edgeCount: number;
    entityCount: number;
    defCount: number;
    interfaceCount: number;
    componentCount: number;
    typeCount: number;
    pythonCount: number;
  };
  readonly legacyStats?: {
    totalEntities: number;
    baseEntities: number;
    cellEntities: number;
    clientEntities: number;
    maxDepth: number;
    mostReferenced: string;
  };
  readonly source: 'rust' | 'ts';
}

/**
 * Domain emoji per type (Base🔵 Cell🟢 Client🟡; both sources' entity nodes share it).
 */
function typeEmoji(t: string): string {
  switch (t) {
    case 'Base': return '🔵';
    case 'Cell': return '🟢';
    case 'Client': return '🟡';
    // Unreachable: both sources' entity types can only be Base/Cell/Client
    // (the TS side's EntityType has three members; the Rust side derives from hasBase/hasCell/hasClient).
    /* istanbul ignore start */
    default: return '';
    /* istanbul ignore stop */
  }
}

/** The kind emoji for the Rust source's non-entity nodes. */
const KIND_EMOJI: Record<RenderNodeKind, string> = {
  entity: '🔵',
  def: '📄',
  interface: '🧩',
  component: '⚙️',
  type: '🧬',
  python: '🐍'
};

/** The Rust source's classDef style per kind (entity reuses the legacy baseNode palette). */
const KIND_STYLE: Record<RenderNodeKind, string> = {
  entity: 'fill:#173a5e,stroke:#3794ff,stroke-width:2px',
  def: 'fill:#243a44,stroke:#75beff,stroke-width:2px',
  interface: 'fill:#103a35,stroke:#4ec9b0,stroke-width:2px',
  component: 'fill:#2d1d3a,stroke:#c586c0,stroke-width:2px',
  type: 'fill:#3a2d10,stroke:#cca700,stroke-width:2px',
  python: 'fill:#1d3a2a,stroke:#89d185,stroke-width:2px'
};

/** Rust-source edge kind -> mermaid arrow; an unregistered kind falls back to -->. */
const RUST_ARROW: Record<string, string> = {
  inheritance: '-->',
  // `--` is a broken link in mermaid 12 syntax (must be `---`/`-->`); the whole graph errors out
  registration: '---',
  'is-a': '-.->',
  'has-a': '--o',
  implements: '==>',
  'property-type': '-->',
  'method-impl': '-.->'
};

/** mermaid id sanitization: anything outside [A-Za-z0-9_] becomes '_' (entity:Hero -> entity_Hero). */
export function sanitizeRustId(rawId: string): string {
  return rawId.replace(/[^a-zA-Z0-9_]/g, '_');
}

/**
 * The TS fallback analysis graph -> RenderGraph (id hyphen-stripped and label assembly identical to the pre-move rendering).
 */
export function normalizeDependencyGraph(graph: DependencyGraph): RenderGraph {
  const nodes: RenderNode[] = graph.nodes.map((node) => ({
    id: node.name.replace(/-/g, '_'),
    rawId: node.name,
    label: `${node.types.map(typeEmoji).join('')} ${node.name}`,
    name: node.name,
    filePath: node.defFile,
    kind: 'entity',
    types: [...node.types]
  }));
  const edges: RenderEdge[] = graph.edges.map((edge) => ({
    from: edge.from.replace(/-/g, '_'),
    to: edge.to.replace(/-/g, '_'),
    kind: edge.type,
    label: edge.label
  }));
  return {
    nodes,
    edges,
    paths: null,
    stats: {
      nodeCount: graph.nodes.length,
      edgeCount: graph.edges.length,
      entityCount: graph.stats.totalEntities,
      defCount: 0,
      interfaceCount: 0,
      componentCount: 0,
      typeCount: 0,
      pythonCount: 0
    },
    legacyStats: { ...graph.stats },
    source: 'ts'
  };
}

/**
 * BG-WARM: the warmup product -> the render graph. The Rust source goes through rust normalization, the TS fallback
 * source through legacy normalization — the same source and criteria as the live-compute path (the product just moves the
 * same computation into the background, done early).
 */
export function normalizeGraphSource(source: DependencyGraphSource): RenderGraph {
  return source.kind === 'rust'
    ? normalizeRustGraph(source.graph as DependencyGraphRust)
    : normalizeDependencyGraph(source.graph as DependencyGraph);
}

/**
 * The Rust core graph -> RenderGraph: id sanitization + collision resolution (_2/_3…); label entity = domain
 * emoji, everything else = kind emoji.
 */
export function normalizeRustGraph(graph: DependencyGraphRust): RenderGraph {
  const idMap = new Map<string, string>();
  const used = new Set<string>();
  const nodes: RenderNode[] = graph.nodes.map((node) => {
    const base = sanitizeRustId(node.id);
    let id = base;
    let suffix = 2;
    while (used.has(id)) {
      id = `${base}_${suffix}`;
      suffix += 1;
    }
    used.add(id);
    idMap.set(node.id, id);

    let label: string;
    if (node.kind === 'entity') {
      const domains = (node.types ?? []).map(typeEmoji).join('');
      label = domains ? `${domains} ${node.name}` : node.name;
    } else {
      label = `${KIND_EMOJI[node.kind]} ${node.name}`;
    }
    return {
      id,
      rawId: node.id,
      label,
      name: node.name,
      filePath: node.filePath,
      kind: node.kind,
      ...(node.types ? { types: [...node.types] } : {})
    };
  });
  const edges: RenderEdge[] = graph.edges.map((edge) => ({
    from: idMap.get(edge.from) ?? sanitizeRustId(edge.from),
    to: idMap.get(edge.to) ?? sanitizeRustId(edge.to),
    kind: edge.kind,
    ...(edge.label !== undefined ? { label: edge.label } : {})
  }));
  return {
    nodes,
    edges,
    paths: graph.paths,
    stats: {
      nodeCount: graph.stats.nodeCount,
      edgeCount: graph.stats.edgeCount,
      entityCount: graph.stats.entityCount,
      defCount: graph.stats.defCount,
      interfaceCount: graph.stats.interfaceCount,
      componentCount: graph.stats.componentCount,
      typeCount: graph.stats.typeCount,
      pythonCount: graph.stats.pythonCount
    },
    source: 'rust'
  };
}

/** The click directive: the webview script registers an openFilePath callback and throws openNode back to open the file.
 * Backslashes are escaped first, so a trailing path separator cannot turn the closing quote into an escape sequence
 * (an unterminated string). */
export function clickLine(node: { id: string; filePath: string }): string {
  return `  click ${node.id} openFilePath "${node.filePath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\n`;
}

/**
 * The TS fallback rendering: nodes/edges/the three classDefs byte-for-byte identical to before the move; only click
 * directives are appended (an empty graph has no nodes, output unchanged).
 */
export function renderLegacyMermaid(graph: RenderGraph): string {
  let mermaid = 'graph TD\n';

  // add the nodes
  for (const node of graph.nodes) {
    mermaid += `  ${node.id}["${node.label}"]\n`;
  }

  // add the edges (inheritance/composition etc. all solid-line arrows). An empty label emits no pipe segment: the
  // offline-bundled mermaid (@mermaid-js/tiny 12) errors directly on `-->||` and the whole graph fails to render.
  for (const edge of graph.edges) {
    const label = edge.label ?? '';
    mermaid += label
      ? `  ${edge.from} -->|${label}| ${edge.to}\n`
      : `  ${edge.from} --> ${edge.to}\n`;
  }

  // add the click jumps
  for (const node of graph.nodes) {
    if (node.filePath) {
      mermaid += clickLine(node);
    }
  }

  // add the styles
  mermaid += '\n  classDef baseNode fill:#173a5e,stroke:#3794ff,stroke-width:2px;\n';
  mermaid += '  classDef cellNode fill:#1d3a2a,stroke:#89d185,stroke-width:2px;\n';
  mermaid += '  classDef clientNode fill:#3a2d10,stroke:#cca700,stroke-width:2px;\n';

  for (const node of graph.nodes) {
    const types = node.types ?? [];
    if (types.includes('Base')) {
      mermaid += `  class ${node.id} baseNode;\n`;
    }
    if (types.includes('Cell')) {
      mermaid += `  class ${node.id} cellNode;\n`;
    }
    if (types.includes('Client')) {
      mermaid += `  class ${node.id} clientNode;\n`;
    }
  }

  return mermaid;
}

/**
 * The Rust core rendering: kind emoji labels, arrows split by edge kind, classDefs per kind
 * (only the kinds that appeared, canonical order) and class assignment, click jumps.
 */
export function renderRustMermaid(graph: RenderGraph): string {
  let mermaid = 'graph TD\n';

  // add the nodes
  for (const node of graph.nodes) {
    mermaid += `  ${node.id}["${node.label}"]\n`;
  }

  // add the edges (edges with a label render the |label| segment)
  for (const edge of graph.edges) {
    const arrow = RUST_ARROW[edge.kind] ?? '-->';
    if (edge.label !== undefined) {
      mermaid += `  ${edge.from} ${arrow}|${edge.label}| ${edge.to}\n`;
    } else {
      mermaid += `  ${edge.from} ${arrow} ${edge.to}\n`;
    }
  }

  // add the click jumps
  for (const node of graph.nodes) {
    if (node.filePath) {
      mermaid += clickLine(node);
    }
  }

  // add the styles: classDefs in the canonical order of the kinds' appearance
  mermaid += '\n';
  const kindOrder: RenderNodeKind[] = ['entity', 'def', 'interface', 'component', 'type', 'python'];
  for (const kind of kindOrder) {
    if (graph.nodes.some((node) => node.kind === kind)) {
      mermaid += `  classDef ${kind}Node ${KIND_STYLE[kind]};\n`;
    }
  }

  for (const node of graph.nodes) {
    mermaid += `  class ${node.id} ${node.kind}Node;\n`;
  }

  return mermaid;
}
