// SRC-012: the call-graph rendering half moved out of entityDependencyWebView.ts (a pure move): the collection bound constants
// (CALLGRAPH_*), the call-graph types (CollectedPythonFiles/CallGraphNode/Edge/Graph),
// the KIND table, file stems, Rust symbol normalization (normalizeCallGraph), and the mermaid rendering + legend.
// Region text unchanged (only callGraphLegendHtml gained an export for the panel class to call); type-only imports.
import { clickLine, sanitizeRustId } from './entityDependencyGraphView';
import type { PythonCallGraphNode, PythonCallGraphRustResult } from './backend/pythonCallGraphRust';
// ---------------------------------------------------------------------------
// The C-20 callgraph mode: types/constants/normalization/rendering
// ---------------------------------------------------------------------------

// KODE-PERF-004: callgraph collection-face constants (exported so tests can pin the values).
/** The *.py file count collection cap: past it, truncate and show a warning bar (an explicit policy, never silently posing as complete). */
export const CALLGRAPH_MAX_FILES = 10_000;
/** The bounded concurrent async-read cap (the host never blocks). */
export const CALLGRAPH_READ_CONCURRENCY = 8;
/** callgraph collection exclusion globs (never descending into node_modules/out/vscode-test/git). */
export const CALLGRAPH_EXCLUDE_GLOB =
  '{**/node_modules/**,**/out/**,**/.vscode-test/**,**/.git/**}';

/** KODE-PERF-004: the collection result (the file set + truncation info). */
export interface CollectedPythonFiles {
  files: Array<{ path: string; text: string }>;
  /** The past-cap truncation flag (the explicit policy = the panel shows a warning bar; never silently posing as complete). */
  truncated: boolean;
  /** The *.py total actually found across all roots (> files.length when truncated). */
  totalDiscovered: number;
}

/** The callgraph render-layer node kind (four members; Rust nodes + unresolved stubs). */
export type CallGraphNodeKind = 'method' | 'function' | 'module' | 'external';

export interface CallGraphNode {
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly filePath: string;
  readonly kind: CallGraphNodeKind;
  readonly className?: string;
  readonly line?: number;
}

export interface CallGraphEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly callerLine?: number;
}

/** The callgraph normalized render graph (Rust source only; no TS fallback). */
export interface CallGraphGraph {
  readonly nodes: CallGraphNode[];
  readonly edges: CallGraphEdge[];
  readonly stats: {
    nodeCount: number;
    edgeCount: number;
    fileCount: number;
    errorCount: number;
    /** KODE-PERF-004: past-cap truncation (an explicit policy; the panel shows a warning bar). */
    truncated?: boolean;
    /** The total actually found across all roots (> fileCount when truncated). */
    totalDiscovered?: number;
  };
  readonly processRoles: string[];
  readonly source: 'rust';
}

/** The call-graph node kind emoji. */
const CALL_KIND_EMOJI: Record<CallGraphNodeKind, string> = {
  method: '🔧',
  function: 'ƒ',
  module: '📦',
  external: '❓'
};

/** Edge kind -> mermaid arrow (kbe broadcast/API use solid or double lines; unregistered falls back to -->). */
const CALL_KIND_ARROW: Record<string, string> = {
  local: '-->',
  'self-method': '-.->',
  method: '-->',
  'kbe-broadcast': '==>',
  'kbe-base-clients': '==>',
  'kbe-cross-process': '-.->',
  'kbe-api': '---',
  unknown: '---'
};

/** Edge kind -> classDef fill color (a per-kind palette, so the legend stays legible). */
const CALL_KIND_STYLE: Record<CallGraphNodeKind, string> = {
  method: 'fill:#173a5e,stroke:#3794ff,stroke-width:2px',
  function: 'fill:#243a44,stroke:#75beff,stroke-width:2px',
  module: 'fill:#2d1d3a,stroke:#c586c0,stroke-width:2px',
  external: 'fill:#333333,stroke:#808080,stroke-width:1px,stroke-dasharray:3 3'
};

/** Edge kind -> the zh legend (unregistered falls back to "unknown"). */
const CALL_KIND_LABEL: Record<string, string> = {
  local: '本地调用',
  'self-method': '自身方法',
  method: '对象方法',
  'kbe-broadcast': '客户端广播',
  'kbe-base-clients': 'base 广播',
  'kbe-cross-process': '跨进程',
  'kbe-api': '引擎 API',
  unknown: '未知'
};

/** The basename minus `.py` (the same criteria as Rust's file_stem). */
function callGraphFileStem(filePath: string): string {
  const base = filePath.split('/').pop() ?? filePath;
  return base.endsWith('.py') ? base.slice(0, -3) : base;
}

/**
 * Rust call graph -> CallGraphGraph: RPC nodes seed the graph; each edge
 * resolves its callee one by one, unresolved ones gain stubs (ext:/kbe:
 * external nodes), and call sites are never dropped. from/to both use the
 * unified logical id (both sides agree once sanitizeRustId washes them into
 * mermaid ids).
 */
export function normalizeCallGraph(graph: PythonCallGraphRustResult): CallGraphGraph {
  const nodes = new Map<string, CallGraphNode>();
  const edges: CallGraphEdge[] = [];

  const toKind = (kind: string): CallGraphNodeKind =>
    kind === 'method' ? 'method' : kind === 'function' ? 'function' : 'module';

  const seed = (node: PythonCallGraphNode): void => {
    const kind = toKind(node.kind);
    nodes.set(node.id, {
      id: node.id,
      label: `${CALL_KIND_EMOJI[kind]} ${node.name}`,
      name: node.name,
      filePath: node.filePath,
      kind,
      ...(node.className !== undefined ? { className: node.className } : {}),
      ...(node.line !== undefined ? { line: node.line } : {})
    });
  };
  for (const node of graph.nodes) {
    seed(node);
  }

  const ensure = (
    id: string,
    name: string,
    filePath: string,
    kind: CallGraphNodeKind
  ): void => {
    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        label: `${CALL_KIND_EMOJI[kind]} ${name}`,
        name,
        filePath,
        kind
      });
    }
  };

  const moduleCaller = '<module>';
  for (const edge of graph.edges) {
    const stem = callGraphFileStem(edge.filePath);
    // Caller node id: class method `Class.method` / top level `<stem>` / module function `<stem>::func`.
    const fromId = edge.callerId ?? (edge.callerClass
      ? `${edge.callerClass}.${edge.caller}`
      : edge.caller === moduleCaller
        ? stem
        : `${stem}::${edge.caller}`);
    ensure(
      fromId,
      edge.caller === moduleCaller ? stem : edge.caller,
      edge.filePath,
      edge.callerClass ? 'method' : edge.caller === moduleCaller ? 'module' : 'function'
    );

    // Callee node id (unresolved ones gain stubs; externals carry the ext:/kbe: prefix).
    let toId: string;
    let toKind: CallGraphNodeKind;
    switch (edge.kind) {
      case 'self-method':
        toId = `${edge.callerClass ?? ''}${edge.callerClass ? '.' : ''}${edge.callee}`;
        toKind = 'method';
        break;
      case 'local':
        toId = `${stem}::${edge.callee}`;
        toKind = 'function';
        break;
      case 'method':
        toId = `ext:${edge.receiver ?? '?'}.${edge.callee}`;
        toKind = 'external';
        break;
      case 'kbe-broadcast':
      case 'kbe-base-clients':
      case 'kbe-cross-process':
      case 'kbe-api':
        toId = `kbe:${edge.callee}`;
        toKind = 'external';
        break;
      default:
        toId = `ext:${edge.callee}`;
        toKind = 'external';
        break;
    }
    toId = edge.calleeId ?? toId;
    ensure(toId, edge.callee, edge.filePath, toKind);

    edges.push({
      from: fromId,
      to: toId,
      kind: edge.kind,
      ...(edge.callerLine !== undefined ? { callerLine: edge.callerLine } : {})
    });
  }

  return {
    nodes: [...nodes.values()],
    edges,
    stats: {
      nodeCount: nodes.size,
      edgeCount: edges.length,
      fileCount: graph.stats.fileCount,
      errorCount: graph.stats.errorCount
    },
    processRoles: graph.processRoles,
    source: 'rust'
  };
}

/**
 * callgraph rendering: mermaid graph TD + nodes/edges/click/classDef. Edge
 * arrows follow the kind; node classDefs take the canonical order of kind
 * first appearance; an empty graph emits only the header (same as
 * dependency).
 */
export function renderCallGraphMermaid(graph: CallGraphGraph): string {
  let mermaid = 'graph TD\n';
  for (const node of graph.nodes) {
    mermaid += `  ${sanitizeRustId(node.id)}["${node.label}"]\n`;
  }
  for (const edge of graph.edges) {
    const arrow = CALL_KIND_ARROW[edge.kind] ?? '-->';
    mermaid += `  ${sanitizeRustId(edge.from)} ${arrow} ${sanitizeRustId(edge.to)}\n`;
  }
  for (const node of graph.nodes) {
    if (node.filePath) {
      mermaid += clickLine({ id: sanitizeRustId(node.id), filePath: node.filePath });
    }
  }
  mermaid += '\n';
  const kindOrder: CallGraphNodeKind[] = ['method', 'function', 'module', 'external'];
  for (const kind of kindOrder) {
    if (graph.nodes.some((node) => node.kind === kind)) {
      mermaid += `  classDef ${kind}Call ${CALL_KIND_STYLE[kind]};\n`;
    }
  }
  for (const node of graph.nodes) {
    mermaid += `  class ${sanitizeRustId(node.id)} ${node.kind}Call;\n`;
  }
  return mermaid;
}

/** The callgraph legend HTML (by the kinds that appear; the edge-kind legend is a fixed 8). */
export function callGraphLegendHtml(): string {
  const nodeLegend = (['method', 'function', 'module', 'external'] as CallGraphNodeKind[])
    .map(
      (kind) => `<div class="legend-item">
      <div class="legend-dot" style="background-color: ${CALL_KIND_STYLE[kind].split(',')[0].split(':')[1]};"></div>
      <span>${kind === 'method' ? '方法' : kind === 'function' ? '函数' : kind === 'module' ? '模块' : '外部/未解析'}</span>
    </div>`
    )
    .join('\n');
  const edgeLegend = Object.entries(CALL_KIND_LABEL)
    .map(
      ([kind, label]) => `<div class="legend-item">
      <span>${CALL_KIND_ARROW[kind] ?? '-->'} ${label}</span>
    </div>`
    )
    .join('\n');
  return nodeLegend + '\n' + edgeLegend;
}
