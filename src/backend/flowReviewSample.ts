/**
 * KFLOW review sample graph (FLOW-014, the review sample generation core of the G2 swimlane view).
 *
 * Acceptance: draw swimlanes, messages, and local function frames from a real call fixture,
 * branch/async/unknown marked; every edge in the sample graph carries traceable evidence.
 *
 * Scope (docs/design/kflow-three-graph-contract.md §2):
 *   - R1 vocabulary: the whole graph says "candidate frame/call frame"; "stack frame/call
 *     stack/stack trace" never appear;
 *   - R3 display: the source label is always "static possible path (G2)"; step order is a
 *     walkthrough trace, not an execution order, not a timeline; branches are always
 *     marked candidate;
 *   - every edge carries evidence (EV numbers traceable to the evidence table: evidence
 *     type/detail/call site; call-site line numbers shown human 1-based, parser-internal 0-based);
 *   - cross-process messages show two stages (send -> remote execution frame, FLOW-007);
 *     broadcasts record only the send step (the audience is a dynamic AOI set, no fabricated
 *     execution frame, FLOW-008); a disconnected send (def/implementation gap) records only
 *     the send step; unknown edges carry reason codes (FLOW-011);
 *   - swimlanes split by role (client/base/cell/bridge process), roles come from the
 *     parse graph, a static role never poses as a running instance (FLOW-015 lands interaction; this
 *     core only produces the review sample);
 *   - this core is a pure generator (zero vscode dependency), the panel (FLOW-015+) consumes
 *     the same model.
 */

import type { FlowCallResolverResult } from './flowCallResolver';
import { resolveFlowCallSites } from './flowCallResolver';
import { buildScenarioPath } from './flowScenarioPath';
import { buildRpcLinks, type FlowRpcLinkInput } from './flowRpcLinks';
import type { FlowGraphEdge, FlowGraphNode, FlowProcessRole } from './flowGraphModel';

export interface FlowReviewSampleInput {
  rootKey: string;
  entry: { filePath: string; functionName: string };
  files: ReadonlyMap<string, string>;
  resolveDefMethod: FlowRpcLinkInput['resolveDefMethod'];
  resolveImplementation: FlowRpcLinkInput['resolveImplementation'];
  maxDepth?: number;
}

export interface FlowReviewFrame {
  nodeId: string;
  /** The candidate-frame/call-frame label (R1 vocabulary; the parse graph's original) */
  label: string;
  role: FlowProcessRole;
  kind: 'local-frame' | 'remote-exec';
  file: string | null;
  /** The function name (for continuing expansion; declaration/external frames have none = null) */
  functionName: string | null;
  /** The walkthrough depth (entry 0; the truncation-boundary criterion) */
  depth: number;
  /** The truncation-boundary frame (truncated and depth>=maxDepth; can continue expanding the entry) */
  truncationBoundary: boolean;
}

export type FlowReviewLinkKind =
  | 'local-call'
  | 'send'
  | 'broadcast-send'
  | 'remote-exec'
  | 'unresolved';

export interface FlowReviewLink {
  /** The stable in-graph number L-01..(walkthrough order first, in-frame supplements after) */
  id: string;
  edgeId: string;
  kind: FlowReviewLinkKind;
  syncAsync: string;
  fromLabel: string;
  toLabel: string;
  evidenceId: string;
  evidenceType: string;
  evidenceDetail: string;
  /** Human 1-based (file:line); null = no call-site anchor */
  callSite: string | null;
  /** The call-site jump face (file+0-based open row, FLOW-016); null = no anchor, cannot jump */
  callSiteJump: { file: string; line0: number } | null;
  /** The declaration position (call site and declaration presented/jumped separately, FLOW-016); null = no declaration point (broadcast/unresolved, as-is) */
  declaration: FlowReviewDeclaration | null;
  /** The branch candidate (not a fixed execution order) */
  branchCandidate: { text: string; note: string } | null;
  unresolvedCode: string | null;
  unresolvedDetail: string | null;
  /** The send-edge id corresponding to remote-exec (two-stage presentation) */
  pairedSendEdgeId: string | null;
  /** Whether the send step has a remote execution frame (false = def/implementation gap or broadcast, as-is) */
  connectedToExec: boolean;
  /** The direction (the role face, FLOW-017); an edge always has one */
  direction: { from: string; to: string; kind: string };
  /** The Arg type note (source = def declaration; undeclared/no contract is as-is, never guessed) */
  argNote: string | null;
}

export interface FlowReviewDeclaration {
  file: string;
  /** Human 1-based display row (python declarations are 0-based +1; def-file declarations stay the source's 1-based) */
  displayLine: number;
  /** The 0-based open row (panel jumps; data-flow-jump carries this value) */
  line0: number;
}

export interface FlowReviewSwimlane {
  role: FlowProcessRole;
  frames: FlowReviewFrame[];
}

export interface FlowReviewFrameLocals {
  frameId: string;
  frameLabel: string;
  role: FlowProcessRole;
  links: FlowReviewLink[];
}

export interface FlowReviewEvidence {
  id: string;
  edgeId: string;
  evidenceType: string;
  evidenceDetail: string;
  callSite: string | null;
}

/** The walkthrough sequence entry: swimlane-table rows interleave by this order (frame row/link row) */
export type FlowReviewRow =
  | { type: 'frame'; frame: FlowReviewFrame }
  | { type: 'link'; link: FlowReviewLink };

export interface FlowReviewSample {
  /** The source label (R3: always "static possible path") */
  sourceLabel: string;
  walkNote: string;
  branchNote: string;
  unresolvedNote: string;
  /** Swimlanes split by role; roles by first-appearance order */
  swimlanes: FlowReviewSwimlane[];
  /** The cross-process walkthrough link (send/remote execution/broadcast send/disconnected send) */
  walkLinks: FlowReviewLink[];
  /** The in-frame supplement: local calls and unresolved links (grouped per frame) */
  frameLocals: FlowReviewFrameLocals[];
  /** The walkthrough sequence (swimlane-table row order) */
  rows: FlowReviewRow[];
  /** The evidence index: EV number -> type/detail/call site (each edge traceable) */
  evidenceIndex: FlowReviewEvidence[];
  truncated: boolean;
  html: string;
}

const WALK_NOTE =
  '本图步序是走查轨迹:按入口展开的可能路径遍历,不是执行顺序、不是时间轴。实际执行记录见 G3(TRACE),不得由本图推导。';
const BRANCH_NOTE = '分支一律为候选路径,不是固定执行顺序;else 分支语义未展开如实标注。';
const UNRESOLVED_NOTE =
  '未知边(动态分发/未知 receiver/第三方/native)标原因码保留,不静默消失、不猜唯一落点。';

const esc = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Parser-internal 0-based -> human 1-based display */
const callSiteLabel = (edge: FlowGraphEdge): string | null => {
  if (!edge.callSite) {
    return null;
  }
  return `${edge.callSite.file}:${edge.callSite.line + 1}`;
};

const LINK_KIND_BADGE: Record<FlowReviewLinkKind, string> = {
  'local-call': '本地调用(sync)',
  send: '跨进程发送(async-send)',
  'broadcast-send': '广播发送(async-send;受众=AOI 动态集合,无单一执行帧)',
  'remote-exec': '远端执行帧(声明契约段)',
  unresolved: '未解析(原因码见明细)'
};

/**
 * Declaration-position normalization: python declarations (parse frames/impl frames) 0-based -> human +1; def-file
 * declarations (rpc declarations/external entries, the def index is 1-based) stay as-is. The line
 * base follows the node shape; never guessed.
 */
const declarationOf = (node: FlowGraphNode | undefined): FlowReviewDeclaration | null => {
  if (!node || !node.declaration) {
    return null;
  }
  const { file, line } = node.declaration;
  if (node.kind === 'rpc-declaration' || node.kind === 'external-entry') {
    return { file, displayLine: line, line0: Math.max(0, line - 1) };
  }
  return { file, displayLine: line + 1, line0: line };
};

export function buildFlowReviewSample(input: FlowReviewSampleInput): FlowReviewSample {
  const graphs = new Map<string, FlowCallResolverResult | null>();
  const graphFor = (filePath: string): FlowCallResolverResult | null => {
    if (!graphs.has(filePath)) {
      const text = input.files.get(filePath);
      graphs.set(
        filePath,
        text === undefined ? null : resolveFlowCallSites({ text, filePath, rootKey: input.rootKey })
      );
    }
    return graphs.get(filePath) ?? null;
  };
  const nodesById = new Map<string, FlowGraphNode>();
  for (const filePath of input.files.keys()) {
    const graph = graphFor(filePath);
    if (!graph) {
      continue;
    }
    for (const node of graph.nodes) {
      nodesById.set(node.id, node);
    }
  }

  // The impl node synthesized by an rpc link (not in the parse graph) also enters the index: the remote-exec
  const rpc = buildRpcLinks({
    rootKey: input.rootKey,
    files: [...input.files.keys()],
    resolveFile: graphFor,
    resolveDefMethod: input.resolveDefMethod,
    resolveImplementation: input.resolveImplementation
  });
  for (const link of rpc.links) {
    if (!nodesById.has(link.implNode.id)) {
      nodesById.set(link.implNode.id, link.implNode);
    }
    // The rpc declaration backfill node (carrying the def declaration position, the FLOW-016 declaration jump face) overrides the parse layer
    // The placeholder node (same id, the backfill face is fuller); unresolved links' declaration nodes likewise
    nodesById.set(link.rpcNode.id, link.rpcNode);
  }
  for (const unresolvedLink of rpc.unresolvedLinks) {
    nodesById.set(unresolvedLink.rpcNode.id, unresolvedLink.rpcNode);
  }

  const scenario = buildScenarioPath({
    rootKey: input.rootKey,
    entry: input.entry,
    files: [...input.files.keys()],
    resolveFile: graphFor,
    resolveDefMethod: input.resolveDefMethod,
    resolveImplementation: input.resolveImplementation,
    maxDepth: input.maxDepth
  });

  // The frame comes from a walkthrough step (local-frame/remote-exec); a cross-process send step is not a frame
  const frames: FlowReviewFrame[] = [];
  for (const step of scenario.steps) {
    if (step.kind === 'cross-process-send') {
      continue;
    }
    const node = nodesById.get(step.nodeId);
    frames.push({
      nodeId: step.nodeId,
      label: step.label,
      role: step.role,
      kind: step.kind,
      file: node?.fn?.filePath ?? null,
      functionName: node?.fn?.name ?? null,
      depth: step.depth,
      truncationBoundary: scenario.truncated && step.depth >= scenario.maxDepth
    });
  }

  // Swimlanes split by role, roles by first-appearance order
  const swimlaneOrder: FlowProcessRole[] = [];
  for (const frame of frames) {
    if (!swimlaneOrder.includes(frame.role)) {
      swimlaneOrder.push(frame.role);
    }
  }
  const swimlanes: FlowReviewSwimlane[] = swimlaneOrder.map(role => ({
    role,
    frames: frames.filter(frame => frame.role === role)
  }));

  // The evidence index: an EV number assigned per edge by first appearance (each edge traceable)
  const evidenceById = new Map<string, FlowReviewEvidence>();
  const evidenceFor = (edge: FlowGraphEdge): FlowReviewEvidence => {
    const existing = evidenceById.get(edge.id);
    if (existing) {
      return existing;
    }
    const entry: FlowReviewEvidence = {
      id: `EV-${String(evidenceById.size + 1).padStart(2, '0')}`,
      edgeId: edge.id,
      evidenceType: edge.evidence.type,
      evidenceDetail: edge.evidence.detail,
      callSite: callSiteLabel(edge)
    };
    evidenceById.set(edge.id, entry);
    return entry;
  };

  // FLOW-017: edges display the Arg type (source = def declaration); the send edge and the remote-execution segment share the contract;
  // undeclared/gap is reported as-is "never guessed"; a broadcast has no def contract (dynamic audience set) and carries no note
  const argNoteByEdge = new Map<string, string>();
  for (const link of rpc.links) {
    const parts = [
      link.declaredArgs.length > 0
        ? `参数(def):${link.declaredArgs.join(', ')}`
        : '参数:def 未声明(不猜)'
    ];
    if (link.declaredReturnType) {
      parts.push(`返回(def):${link.declaredReturnType}`);
    }
    argNoteByEdge.set(link.sendEdge.id, parts.join(';'));
    argNoteByEdge.set(link.execEdge.id, parts.join(';'));
  }
  for (const unresolvedLink of rpc.unresolvedLinks) {
    argNoteByEdge.set(unresolvedLink.sendEdge.id, '参数:def 未声明(不猜)');
  }

  const makeLink = (
    kind: FlowReviewLinkKind,
    edge: FlowGraphEdge,
    fromLabel: string,
    toLabel: string,
    extras: Partial<FlowReviewLink> = {}
  ): FlowReviewLink => {
    const evidence = evidenceFor(edge);
    return {
      id: '',
      edgeId: edge.id,
      kind,
      syncAsync: edge.syncAsync,
      fromLabel,
      toLabel,
      evidenceId: evidence.id,
      evidenceType: evidence.evidenceType,
      evidenceDetail: evidence.evidenceDetail,
      callSite: evidence.callSite,
      callSiteJump: edge.callSite
        ? { file: edge.callSite.file, line0: edge.callSite.line }
        : null,
      declaration: declarationOf(nodesById.get(edge.toNodeId)),
      branchCandidate: edge.condition
        ? { text: edge.condition.text, note: '分支为候选路径,不是固定执行顺序' }
        : null,
      unresolvedCode: edge.unresolvedReason?.code ?? null,
      unresolvedDetail: edge.unresolvedReason?.detail ?? null,
      pairedSendEdgeId: null,
      connectedToExec: true,
      direction: {
        from: edge.direction.fromRole,
        to: edge.direction.toRole,
        kind: edge.direction.kind
      },
      argNote: argNoteByEdge.get(edge.id) ?? null,
      ...extras
    };
  };

  // The walkthrough link and the walkthrough sequence: produced by replaying the same step order once (frame rows/link rows interleaved, the two stages in lockstep)
  const rows: FlowReviewRow[] = [];
  const frameByNode = new Map(frames.map(frame => [frame.nodeId, frame]));
  let lastFrameLabel = scenario.steps[0]?.label ?? '';
  let linkSeq = 0;
  const nextLinkId = (): string => `L-${String(++linkSeq).padStart(2, '0')}`;
  const sendLinkByEdge = new Map<string, FlowReviewLink>();

  for (const step of scenario.steps) {
    if (step.kind === 'cross-process-send') {
      const edge = step.edge;
      if (!edge) {
        continue;
      }
      // The initiator frame takes the edge fromNodeId's real label (after DFS backtracking lastFrameLabel would point at the wrong frame)
      const fromLabel = nodesById.get(edge.fromNodeId)?.label ?? lastFrameLabel;
      const link = makeLink(
        edge.messageKind === 'broadcast' ? 'broadcast-send' : 'send',
        edge,
        fromLabel,
        step.label
      );
      link.id = nextLinkId();
      sendLinkByEdge.set(link.edgeId, link);
      rows.push({ type: 'link', link });
      continue;
    }
    const frame = frameByNode.get(step.nodeId);
    if (frame) {
      lastFrameLabel = frame.label;
      rows.push({ type: 'frame', frame });
    }
    if (step.kind === 'remote-exec' && step.viaSendEdgeId && step.edge) {
      const link = makeLink('remote-exec', step.edge, step.label, step.label, {
        pairedSendEdgeId: step.viaSendEdgeId
      });
      link.id = nextLinkId();
      rows.push({ type: 'link', link });
    }
  }

  // The pairing core for the send step and the remote-execution segment: a send with no execution segment = disconnected (a def/implementation gap or a broadcast), as-is
  const pairedSends = new Set(
    rows
      .filter((row): row is { type: 'link'; link: FlowReviewLink } =>
        row.type === 'link' && row.link.kind === 'remote-exec')
      .map(row => row.link.pairedSendEdgeId)
  );
  for (const link of sendLinkByEdge.values()) {
    link.connectedToExec = pairedSends.has(link.edgeId);
  }

  // The in-frame supplement: local calls and unresolved links (grouped per frame; cross-process sends already entered the walkthrough order, not duplicated)
  const frameLocals: FlowReviewFrameLocals[] = [];
  for (const frame of frames) {
    const node = nodesById.get(frame.nodeId);
    const graph = node?.fn?.filePath ? graphFor(node.fn.filePath) : null;
    if (!graph) {
      continue;
    }
    const links: FlowReviewLink[] = [];
    for (const edge of graph.edges) {
      if (edge.fromNodeId !== frame.nodeId) {
        continue;
      }
      if (edge.unresolvedReason) {
        const link = makeLink('unresolved', edge, frame.label, edge.evidence.detail);
        link.id = nextLinkId();
        links.push(link);
        continue;
      }
      if (edge.messageKind === 'local-call') {
        const target = nodesById.get(edge.toNodeId);
        const link = makeLink('local-call', edge, frame.label, target?.label ?? edge.toNodeId);
        link.id = nextLinkId();
        links.push(link);
      }
    }
    if (links.length > 0) {
      frameLocals.push({ frameId: frame.nodeId, frameLabel: frame.label, role: frame.role, links });
    }
  }

  const walkLinks = rows
    .filter((row): row is { type: 'link'; link: FlowReviewLink } => row.type === 'link')
    .map(row => row.link);
  const evidenceIndex = [...evidenceById.values()];
  const sourceLabel = '静态可能路径(G2)';
  const truncated = scenario.truncated;

  const html = renderHtml({
    sourceLabel,
    walkNote: WALK_NOTE,
    branchNote: BRANCH_NOTE,
    unresolvedNote: UNRESOLVED_NOTE,
    swimlanes,
    rows,
    frameLocals,
    evidenceIndex,
    truncated,
    entryLabel: scenario.steps[0]?.label ?? ''
  });

  return {
    sourceLabel,
    walkNote: WALK_NOTE,
    branchNote: BRANCH_NOTE,
    unresolvedNote: UNRESOLVED_NOTE,
    swimlanes,
    walkLinks,
    frameLocals,
    rows,
    evidenceIndex,
    truncated,
    html
  };
}

interface HtmlInput {
  sourceLabel: string;
  walkNote: string;
  branchNote: string;
  unresolvedNote: string;
  swimlanes: FlowReviewSwimlane[];
  rows: FlowReviewRow[];
  frameLocals: FlowReviewFrameLocals[];
  evidenceIndex: FlowReviewEvidence[];
  truncated: boolean;
  entryLabel: string;
}

const emitFrameRow = (frame: FlowReviewFrame, roleColumns: FlowProcessRole[]): string => {
  const tds = roleColumns.map(role => {
    if (role !== frame.role) {
      return '<td class="empty"></td>';
    }
    // FLOW-019: the truncation-boundary frame carries "continue expanding" (walk through again with that frame as the entry; activated inside the panel)
    const cont =
      frame.truncationBoundary && frame.file && frame.functionName
        ? `<span class="continue" data-flow-open-file="${esc(frame.file)}" data-flow-open-fn="${esc(frame.functionName)}">继续展开</span>`
        : '';
    const boundary = frame.truncationBoundary
      ? '<span class="boundary-note">截断边界</span>'
      : '';
    return `<td><div class="frame ${frame.kind === 'remote-exec' ? 'remote' : ''}" data-node="${esc(frame.nodeId)}"><span class="frame-kind">${frame.kind === 'remote-exec' ? '远端执行帧' : '候选帧'}</span> ${esc(frame.label.replace(/^候选帧 /, ''))}<span class="file">${esc(frame.file ?? '文件未解析')}</span>${boundary}${cont}</div></td>`;
  });
  return `<tr class="frame-row">${tds.join('')}</tr>`;
};

/** The panel jump attribute (value = file:0-based open row; no script inside the review artifact, the attribute is lazy) */
const jumpAttr = (file: string, line0: number): string =>
  ` data-flow-jump="${esc(file)}:${line0}"`;

const emitLinkRow = (link: FlowReviewLink, roleColumns: FlowProcessRole[]): string => {
  const branch = link.branchCandidate
    ? `<span class="branch">分支候选:${esc(link.branchCandidate.text)}(${esc(link.branchCandidate.note)})</span>`
    : '';
  const unresolved = link.unresolvedCode
    ? `<span class="unresolved">原因码 ${esc(link.unresolvedCode)}:${esc(link.unresolvedDetail ?? '')}</span>`
    : '';
  const pairing =
    link.kind === 'remote-exec' && link.pairedSendEdgeId
      ? `<span class="pairing">两段:与发送边 ${esc(link.pairedSendEdgeId)} 配对</span>`
      : '';
  const disconnected =
    link.kind === 'send' && !link.connectedToExec
      ? '<span class="pairing">未连接:无远端执行帧(def/实现缺口),只记发送步</span>'
      : '';
  // FLOW-017: cross-process edges display direction; a server-role -> client message is marked a callback (a direction fact,
  // with no execution-order semantics — R3)
  const direction =
    link.direction.kind === 'cross-process'
      ? `<span class="dir">方向 ${esc(link.direction.from)}→${esc(link.direction.to)}</span>${link.direction.to === 'client' && link.direction.from !== 'client' ? '<span class="callback">回调</span>' : ''}`
      : '';
  const args = link.argNote ? `<span class="args">${esc(link.argNote)}</span>` : '';
  const callSiteJump = link.callSiteJump ? jumpAttr(link.callSiteJump.file, link.callSiteJump.line0) : '';
  const callSite = link.callSite
    ? `<span class="callsite"${callSiteJump}>调用点 ${esc(link.callSite)}</span>`
    : '<span class="callsite">无调用点锚</span>';
  const declaration = link.declaration
    ? `<span class="decl">声明 ${esc(link.declaration.file)}:${link.declaration.displayLine}</span>${jumpAttr(link.declaration.file, link.declaration.line0)}`
    : '';
  return `<tr class="link-row"><td colspan="${roleColumns.length}"><span class="badge ${link.kind}">${esc(LINK_KIND_BADGE[link.kind])}</span> <span class="arrow">${esc(link.fromLabel)} → ${esc(link.toLabel)}</span> <span class="ev">[${esc(link.evidenceId)}]</span>${direction}${args}${branch}${unresolved}${pairing}${disconnected}${callSite}${declaration}</td></tr>`;
};

const renderHtml = (input: HtmlInput): string => {
  const roleColumns = input.swimlanes.map(lane => lane.role);
  const tableRows = input.rows.map(row =>
    row.type === 'frame'
      ? emitFrameRow(row.frame, roleColumns)
      : emitLinkRow(row.link, roleColumns)
  );

  // FLOW-016: the in-frame local-call tree is collapsed by default (<details>, zero-script native expand/collapse) —
  // the default view = the business main path (the swimlane walkthrough); expanding is the only way to see the entry-to-helper call tree.
  const localsHtml = input.frameLocals
    .map(group => {
      const unresolvedCount = group.links.filter(link => link.kind === 'unresolved').length;
      const countLabel =
        unresolvedCount > 0
          ? `本地调用树 ${group.links.length} 条(含未解析 ${unresolvedCount})`
          : `本地调用树 ${group.links.length} 条`;
      const items = group.links
        .map(link => {
          const branch = link.branchCandidate
            ? `<span class="branch">分支候选:${esc(link.branchCandidate.text)}</span>`
            : '';
          const unresolved = link.unresolvedCode
            ? `<span class="unresolved">原因码 ${esc(link.unresolvedCode)}:${esc(link.unresolvedDetail ?? '')}</span>`
            : '';
          const callSiteJump = link.callSiteJump ? jumpAttr(link.callSiteJump.file, link.callSiteJump.line0) : '';
          const callSite = link.callSite
            ? `<span class="callsite"${callSiteJump}>调用点 ${esc(link.callSite)}</span>`
            : '<span class="callsite">无调用点锚</span>';
          const declaration = link.declaration
            ? `<span class="decl">声明 ${esc(link.declaration.file)}:${link.declaration.displayLine}</span>${jumpAttr(link.declaration.file, link.declaration.line0)}`
            : '';
          return `<li><span class="badge ${link.kind}">${esc(LINK_KIND_BADGE[link.kind])}</span> ${esc(link.fromLabel)} → ${esc(link.toLabel)} <span class="ev">[${esc(link.evidenceId)}]</span>${branch}${unresolved}${callSite}${declaration}</li>`;
        })
        .join('');
      return `<details class="locals-group"><summary>帧内 · ${esc(group.frameLabel)} <span class="role-tag">${esc(group.role)}</span> · ${esc(countLabel)}</summary><ul>${items}</ul></details>`;
    })
    .join('');

  const evidenceHtml = input.evidenceIndex
    .map(
      evidence =>
        `<tr><td>${esc(evidence.id)}</td><td>${esc(evidence.edgeId)}</td><td>${esc(evidence.evidenceType)}</td><td>${esc(evidence.evidenceDetail)}</td><td>${esc(evidence.callSite ?? '无调用点锚')}</td></tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>KFLOW 评审样图 · 静态调用路径(G2)</title>
<style>
body { font-family: 'Segoe UI', 'Microsoft YaHei', sans-serif; margin: 24px; color: #1e1e1e; background: #fafafa; }
.source-label { display: inline-block; background: #2d5ba9; color: #fff; padding: 4px 12px; border-radius: 4px; font-weight: 600; }
.walk-note { margin: 12px 0; padding: 10px 14px; background: #fff6e5; border-left: 4px solid #d99a1b; }
.note { margin: 8px 0; color: #555; }
h1 { font-size: 20px; } h2 { font-size: 16px; margin-top: 28px; } h3 { font-size: 14px; }
table.swimlanes { border-collapse: collapse; width: 100%; table-layout: fixed; background: #fff; }
table.swimlanes th { background: #eef2f8; border: 1px solid #ccd6e4; padding: 8px; }
table.swimlanes td { border: 1px solid #dde4ee; padding: 6px 10px; vertical-align: top; }
td.empty { background: #f6f7f9; }
.frame { background: #eef4ff; border: 2px solid #2d5ba9; border-radius: 6px; padding: 8px; }
.frame.remote { background: #f3eefe; border-color: #6a3ab2; }
.frame-kind { font-size: 11px; color: #2d5ba9; font-weight: 700; display: block; }
.frame .file { display: block; font-size: 11px; color: #667; margin-top: 4px; }
tr.link-row td { background: #fffdf5; font-size: 13px; }
.badge { display: inline-block; font-size: 11px; padding: 2px 8px; border-radius: 10px; font-weight: 600; }
.badge.send { background: #d9ecff; color: #14538a; }
.badge.broadcast-send { background: #e2e8ff; color: #3346c4; }
.badge.remote-exec { background: #ecdfff; color: #4d2b8f; }
.badge.local-call { background: #e2f6e6; color: #1c6b33; }
.badge.unresolved { background: #ffe4e4; color: #992222; }
.arrow { font-weight: 600; }
.ev { color: #7a5b00; font-family: monospace; font-size: 12px; }
.callsite { color: #556; font-family: monospace; font-size: 12px; margin-left: 8px; }
.decl { color: #1c6b33; font-family: monospace; font-size: 12px; margin-left: 8px; }
.branch { color: #8a6d00; margin-left: 8px; font-size: 12px; }
.unresolved { color: #992222; margin-left: 8px; font-size: 12px; }
.pairing { color: #3346c4; margin-left: 8px; font-size: 12px; }
.dir { color: #14538a; margin-left: 8px; font-size: 12px; font-family: monospace; }
.callback { display: inline-block; background: #ffe9cc; color: #8a4d00; font-size: 11px; padding: 1px 8px; border-radius: 10px; font-weight: 600; margin-left: 8px; }
.args { color: #1c6b33; margin-left: 8px; font-size: 12px; font-family: monospace; }
.boundary-note { display: inline-block; background: #f3e8ff; color: #6b21a8; font-size: 11px; padding: 1px 8px; border-radius: 10px; font-weight: 600; margin-left: 8px; }
.continue { color: #6b21a8; font-size: 12px; margin-left: 8px; }
.role-tag { color: #889; font-size: 11px; }
details.locals-group { margin: 6px 0; background: #fff; border: 1px solid #dde4ee; border-radius: 4px; padding: 4px 10px; }
details.locals-group > summary { cursor: pointer; font-size: 13px; color: #2d5ba9; font-weight: 600; }
.locals-group ul { margin: 4px 0 12px 20px; padding: 0; }
.locals-group li { margin: 4px 0; font-size: 13px; }
table.evidence { border-collapse: collapse; width: 100%; background: #fff; font-size: 12px; }
table.evidence th, table.evidence td { border: 1px solid #ccd6e4; padding: 6px 8px; text-align: left; }
table.evidence th { background: #eef2f8; }
.truncated { color: #992222; font-weight: 600; }
footer { margin-top: 28px; color: #667; font-size: 12px; }
</style>
</head>
<body>
<h1>KFLOW 评审样图 · 静态调用路径(G2)</h1>
<p><span class="source-label">来源:${esc(input.sourceLabel)}</span>${input.truncated ? ' <span class="truncated">走查深度截断:truncated 如实,不假装完整</span>' : ''}</p>
<div class="walk-note">${esc(input.walkNote)}</div>
<div class="note">${esc(input.branchNote)}</div>
<div class="note">${esc(input.unresolvedNote)}</div>
<h2>泳道(按角色分列)· 走查轨迹</h2>
<table class="swimlanes">
<thead><tr>${roleColumns.map(role => `<th>泳道:${esc(role)}(静态角色,非运行实例)</th>`).join('')}</tr></thead>
<tbody>
${tableRows.join('\n')}
</tbody>
</table>
<h2>帧内 · 本地调用与未解析(默认折叠;展开见入口到 helper 的调用树)</h2>
${localsHtml || '<p class="note">(无帧内本地调用/未解析链接)</p>'}
<h2>证据索引(每边可追溯)</h2>
<table class="evidence">
<thead><tr><th>EV</th><th>边 id</th><th>证据类型</th><th>明细</th><th>调用点(人读 1 基)</th></tr></thead>
<tbody>
${evidenceHtml}
</tbody>
</table>
<footer>生成自 src/backend/flowReviewSample.ts(FLOW-014);数据面:FLOW-004 解析图 / FLOW-007 两段链接 / FLOW-008 广播 / FLOW-011 未解析保留 / FLOW-012 场景走查。入口:${esc(input.entryLabel)}。未知边与候选分支如实标注;静态角色不冒充运行实例。</footer>
</body>
</html>
`;
};
