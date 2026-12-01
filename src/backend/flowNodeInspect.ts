/**
 * KFLOW node reverse lookup (FLOW-018, the pure core of G2 workspace-level upstream/downstream lookup for the selected node).
 *
 * Acceptance: look up upstream/downstream of the selected node, navigation history kept (panel responsibility); unknown and ambiguous
 * results viewable.
 *
 * Criteria:
 *   - upstream = whole-workspace scan: parse call edges file by file, two kinds of matches -- (1) local/imported call:
 *     the fn segment of toNodeId equals exactly `target file#function name` (exact node identity match, no guessing);
 *     (2) cross-process send: toNodeId is an rpc-declaration (the parse-layer fn carries a pending-def
 *     mark, no entity segment) and its role segment = the role derived from the target file face, fn name exactly equal -- a same-named
 *     method may belong to another entity, honestly annotated "entity pending" candidate (ambiguity viewable, not adjudicated);
 *   - downstream = the parse edges of the target function's own file: resolved edges enter the downstream face; edges carrying an
 *     unresolved reason code are listed separately on the unresolved face (code + detail + call site, the unknown viewable);
 *   - the "open graph" link is given only for renderable targets: the target function has a function
 *     node on its own file's parse face (the scene entry can be found); pending-def declaration nodes have no real file, no link
 *     (implementation landing belongs to the def contract wiring, not to this lookup);
 *   - line numbers: callSite.line is 0-based (parse-layer criteria), display +1, jump 0-based as is;
 *   - zero vscode dependency; vocabulary red line R1 (candidate frame/upstream/downstream, no stack vocabulary).
 */

import { resolveFlowCallSites } from './flowCallResolver';
import type { FlowGraphEdge, FlowGraphNode } from './flowGraphModel';

export interface FlowNodeInspectInput {
  rootKey: string;
  target: { filePath: string; functionName: string };
  /** Workspace script text (bounded collection by the host; the target file must be inside) */
  files: ReadonlyMap<string, string>;
  /** Static owning entity of the file; null = no entity */
  entityForFile: (filePath: string) => string | null;
  /** The panel shows a back link when it has a previous view (navigation history non-empty) */
  canGoBack: boolean;
}

/** Lookup entry (same shape for upstream callers / downstream callees) */
export interface FlowInspectItem {
  /** Caller/callee file (null for pending-def declaration nodes) */
  file: string | null;
  functionName: string | null;
  label: string;
  /** Call site (0-based; declaration contract segment / unresolved without call site = null) */
  callSiteLine0: number | null;
  /** local = local/imported call; cross-process = cross-process send candidate (entity pending) */
  match: 'local' | 'cross-process';
  /** Open-graph link (the target function renderable as a scene entry) */
  openable: boolean;
  note: string | null;
}

export interface FlowNodeInspectResult {
  target: { filePath: string; functionName: string; entity: string | null };
  upstream: FlowInspectItem[];
  downstream: FlowInspectItem[];
  /** Unresolved face: reason code + detail + call site (the unknown viewable) */
  unresolved: Array<{ code: string; detail: string; callSiteLine0: number | null }>;
  html: string;
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Role derived from the file face (same source as the parse layer: scripts/<face>/ directory; no match = null) */
const faceRoleOf = (filePath: string): string | null => {
  const match = filePath.match(/[/\\]scripts[/\\](base|cell|client)[/\\]/);
  return match ? match[1] : null;
};

const callSiteOf = (edge: { callSite: { line: number } | null }): number | null =>
  edge.callSite ? edge.callSite.line : null;

export function buildFlowNodeInspect(input: FlowNodeInspectInput): FlowNodeInspectResult {
  const { rootKey, target, files, entityForFile } = input;
  const text = files.get(target.filePath);
  if (text === undefined) {
    throw new Error(`target file not readable: ${target.filePath}`);
  }
  const own = resolveFlowCallSites({ text, filePath: target.filePath, rootKey });
  const fnNode = own.nodes.find(
    node => node.kind === 'function' && node.fn?.filePath === target.filePath && node.fn.name === target.functionName
  );
  if (!fnNode) {
    throw new Error(`target function not found in file parse: ${target.functionName}`);
  }
  const entity = entityForFile(target.filePath);
  const targetRole = faceRoleOf(target.filePath);

  // set of function node names on the target file's parse face (renderability criterion for the open-graph link)
  const renderableByFile = new Map<string, Set<string>>();
  const noteRenderable = (filePath: string, nodes: FlowGraphNode[]): void => {
    const names = renderableByFile.get(filePath) ?? new Set<string>();
    for (const node of nodes) {
      if (node.kind === 'function' && node.fn) {
        names.add(node.fn.name);
      }
    }
    renderableByFile.set(filePath, names);
  };
  noteRenderable(target.filePath, own.nodes);

  const upstream: FlowInspectItem[] = [];
  const downstream: FlowInspectItem[] = [];
  const unresolved: Array<{ code: string; detail: string; callSiteLine0: number | null }> = [];
  const seenUpstream = new Set<string>();

  /** Upstream matches (two kinds): local/imported call = exact node identity match; cross-process send = role + method name (entity pending) */
  const matchUpstreamEdge = (
    edge: FlowGraphEdge,
    nodesById: ReadonlyMap<string, FlowGraphNode>
  ): FlowInspectItem | null => {
    const parts = edge.toNodeId.split('\u001f');
    const kindPart = parts[2];
    const rolePart = parts[1];
    const fnPart = parts[4] ?? '';
    const caller = nodesById.get(edge.fromNodeId);
    if (!caller?.fn) {
      return null;
    }
    if (kindPart === 'function' && fnPart === `${target.filePath}#${target.functionName}`) {
      return {
        file: caller.fn.filePath,
        functionName: caller.fn.name,
        label: caller.label,
        callSiteLine0: callSiteOf(edge),
        match: 'local',
        openable: renderableByFile.get(caller.fn.filePath)?.has(caller.fn.name) ?? false,
        note: null
      };
    }
    if (
      kindPart === 'rpc-declaration' &&
      targetRole !== null &&
      rolePart === targetRole &&
      fnPart.endsWith(`#${target.functionName}`)
    ) {
      return {
        file: caller.fn.filePath,
        functionName: caller.fn.name,
        label: caller.label,
        callSiteLine0: callSiteOf(edge),
        match: 'cross-process',
        openable: renderableByFile.get(caller.fn.filePath)?.has(caller.fn.name) ?? false,
        note: '跨进程发送候选(声明节点无实体归属,同名方法不判别实体)'
      };
    }
    return null;
  };
  const pushUpstream = (item: FlowInspectItem): void => {
    const dedupeKey = `${item.file}\u001f${item.functionName}\u001f${item.callSiteLine0}\u001f${item.match}`;
    if (!seenUpstream.has(dedupeKey)) {
      seenUpstream.add(dedupeKey);
      upstream.push(item);
    }
  };

  for (const [filePath, fileText] of files) {
    let result;
    try {
      result = resolveFlowCallSites({ text: fileText, filePath, rootKey });
    } catch {
      continue; // a single-file parse failure does not drag down the lookup (that file face reported missing, honestly)
    }
    noteRenderable(filePath, result.nodes);
    const nodesById = new Map(result.nodes.map(node => [node.id, node]));

    // own file: upstream face (in-edges, same-file callers) + downstream face (out-edges)
    if (filePath === target.filePath) {
      for (const edge of result.edges) {
        if (edge.fromNodeId === fnNode.id) {
          continue; // the downstream face handled separately (see below)
        }
        const item = matchUpstreamEdge(edge, nodesById);
        if (item) {
          pushUpstream(item);
        }
      }
      for (const edge of result.edges) {
        if (edge.fromNodeId !== fnNode.id) {
          continue;
        }
        if (edge.unresolvedReason) {
          unresolved.push({
            code: edge.unresolvedReason.code,
            detail: edge.unresolvedReason.detail,
            callSiteLine0: callSiteOf(edge)
          });
          continue;
        }
        const toNode = nodesById.get(edge.toNodeId);
        const isDeclaration = toNode?.kind === 'rpc-declaration';
        const targetFn = toNode?.fn ?? null;
        const isRenderable =
          targetFn !== null && !targetFn.filePath.startsWith('pending-def:')
            ? renderableByFile.get(targetFn.filePath)?.has(targetFn.name) ?? false
            : false;
        downstream.push({
          file: targetFn && !targetFn.filePath.startsWith('pending-def:') ? targetFn.filePath : null,
          functionName: targetFn?.name ?? null,
          label: toNode?.label ?? edge.toNodeId,
          callSiteLine0: callSiteOf(edge),
          match: isDeclaration ? 'cross-process' : 'local',
          openable: isRenderable,
          note: isDeclaration ? '实现落点经 def 契约接线(不在此反查)' : null
        });
      }
      continue;
    }

    // upstream face: reverse lookup over other files' call edges
    for (const edge of result.edges) {
      const item = matchUpstreamEdge(edge, nodesById);
      if (item) {
        pushUpstream(item);
      }
    }
  }

  return {
    target: { filePath: target.filePath, functionName: target.functionName, entity },
    upstream,
    downstream,
    unresolved,
    html: renderInspectHtml({
      target: { filePath: target.filePath, functionName: target.functionName, entity },
      upstream,
      downstream,
      unresolved,
      canGoBack: input.canGoBack
    })
  };
}

/** Reverse-lookup view HTML (self-contained, zero scripts; jump/open/back activated inside the panel through the nonce bridge) */
const renderInspectHtml = (face: {
  target: { filePath: string; functionName: string; entity: string | null };
  upstream: FlowInspectItem[];
  downstream: FlowInspectItem[];
  unresolved: Array<{ code: string; detail: string; callSiteLine0: number | null }>;
  canGoBack: boolean;
}): string => {
  const itemRow = (item: FlowInspectItem): string => {
    const callsite =
      item.callSiteLine0 !== null && item.file
        ? `<span class="callsite" data-flow-jump="${esc(item.file)}:${item.callSiteLine0}">调用点 ${esc(item.file)}:${item.callSiteLine0 + 1}</span>`
        : '';
    const open =
      item.openable && item.file && item.functionName
        ? `<span class="open-graph" data-flow-open-file="${esc(item.file)}" data-flow-open-fn="${esc(item.functionName)}">打开图</span>`
        : '';
    const note = item.note ? `<span class="note">${esc(item.note)}</span>` : '';
    return `<li><span class="who">${esc(item.label)}</span>${callsite}${open}${note}</li>`;
  };
  const back = face.canGoBack
    ? '<div class="nav"><span class="flow-back" data-flow-back="1">← 返回上一视图</span></div>'
    : '';
  return [
    '<!DOCTYPE html><html><head><meta charset="utf-8"><style>',
    'body { font-family: sans-serif; margin: 12px; color: #1e1e1e; }',
    'h1 { font-size: 15px; } h2 { font-size: 13px; margin: 14px 0 6px; }',
    'ul { list-style: none; padding-left: 0; } li { margin: 4px 0; }',
    '.callsite, .open-graph { color: #14538a; font-family: monospace; font-size: 12px; margin-left: 10px; }',
    '.note { color: #8a4d00; font-size: 12px; margin-left: 10px; }',
    '.flow-back { color: #14538a; cursor: pointer; }',
    '.empty { color: #666; font-size: 12px; }',
    '.un-code { font-family: monospace; color: #8a1f1f; margin-right: 6px; }',
    '.un-detail { color: #444; font-size: 12px; margin-left: 6px; }',
    '.target { color: #555; font-size: 12px; }',
    '</style></head><body>',
    `<h1>反查:${esc(face.target.functionName)}</h1>`,
    `<div class="target">${esc(face.target.filePath)}${face.target.entity ? `(实体 ${esc(face.target.entity)})` : ''} · 反查=静态可能路径,不是执行顺序</div>`,
    back,
    `<h2>上游 ${face.upstream.length} 条(谁调用它)</h2>`,
    face.upstream.length
      ? `<ul>${face.upstream.map(itemRow).join('')}</ul>`
      : '<div class="empty">无静态可证调用者(如实)</div>',
    `<h2>下游 ${face.downstream.length} 条(它调用谁)</h2>`,
    face.downstream.length
      ? `<ul>${face.downstream.map(itemRow).join('')}</ul>`
      : '<div class="empty">无静态可证被调者(如实)</div>',
    `<h2>未解析 ${face.unresolved.length} 条(未知可查看)</h2>`,
    face.unresolved.length
      ? `<ul>${face.unresolved
          .map(
            entry =>
              `<li><span class="un-code">${esc(entry.code)}</span><span class="un-detail">${esc(entry.detail)}</span>${
                entry.callSiteLine0 !== null && face.target.filePath
                  ? `<span class="callsite" data-flow-jump="${esc(face.target.filePath)}:${entry.callSiteLine0}">调用点 ${esc(face.target.filePath)}:${entry.callSiteLine0 + 1}</span>`
                  : ''
              }</li>`
          )
          .join('')}</ul>`
      : '<div class="empty">无未解析边</div>',
    '</body></html>'
  ].join('\n');
};
