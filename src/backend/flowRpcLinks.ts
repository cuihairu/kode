/**
 * KFLOW RPC cross-process links (FLOW-007, the send -> remote-execution two-segment assembly
 * core of G2).
 *
 * Acceptance: find the receiving implementation using the role-tagged EntityCall and a valid
 * def; message sending and remote execution are separate edges and are never drawn as a
 * synchronous Python sub-stack.
 *
 * Contract:
 *   - Two-segment modeling: segment one = the send edge (caller frame -> rpc declaration node,
 *     async-send, syntax anchor, already produced by FLOW-004; this core does not rewrite it);
 *     segment two = the remote execution edge (rpc declaration node -> implementing function
 *     frame, declaration-contract evidence). The two segments split explicitly at the rpc
 *     declaration node — no "synchronous sub-stack" shape exists in the topology; the execution
 *     segment is a local execution (sync) inside the remote process while messageKind stays rpc;
 *   - Receiving entity = the sender's entity (self.<role>.X mailbox semantics: a call on another
 *     face of the same entity); engine-ref sends (found = KBEngine.entities.get(...);
 *     found.cell.X) have a landing entity that is only known at runtime -> faithfully unresolved
 *     (unknown-receiver), never guess the entity;
 *   - "Valid def" is the reachability precondition: cross-process methods dispatch by def method
 *     index; if the def does not declare the method -> missing-declaration (the link is not
 *     drawn even when a same-named implementation exists on the python side — the engine would
 *     not dispatch it); if the def declares it but the implementing file has no such method ->
 *     missing-declaration;
 *   - Inherited implementations: when the implementation resolver returns inheritedFrom the
 *     evidence says so (S5 lesson: inherited-chain implementations must be reachable; identity
 *     comparison is not dragged by sourceKind — the host resolves through the full owner chain);
 *   - face-invalid sends (self.base.X called on the base face) are not legal sends and do not
 *     enter the links (already the unresolved face-invalid-receiver shape in the per-file graph);
 *   - Implementation nodes merge by protocol identity: one implementation reached by several
 *     send edges -> a single node carrying multiple edges.
 */

import {
  flowGraphEdge,
  flowGraphNode,
  type FlowGraphEdge,
  type FlowGraphNode,
  type FlowUnresolvedReasonCode
} from './flowGraphModel';
import type { FlowCallResolverResult } from './flowCallResolver';

export interface FlowRpcLinkInput {
  rootKey: string;
  /** Script files that take part in the scan (all faces; per-file parsing finds send edges) */
  files: string[];
  resolveFile: (filePath: string) => FlowCallResolverResult | null;
  /** def-side declaration lookup: entity + face + method name -> def location; null = not declared in the def */
  resolveDefMethod: (
    entity: string,
    section: 'BaseMethods' | 'CellMethods' | 'ClientMethods',
    methodName: string
  ) => {
    defFile: string;
    line: number;
    /** The <Arg> type sequence declared by the def; missing/empty = undeclared (reported as-is, never guessed) */
    declaredArgs?: readonly string[];
    /** The <ReturnType> literal text declared by the def; null/missing = undeclared */
    declaredReturnType?: string | null;
  } | null;
  /** Implementation lookup: entity + face + method name -> python implementation location
 *  (the host resolves through the full owner chain); null = implementation missing */
  resolveImplementation: (
    entity: string,
    section: 'BaseMethods' | 'CellMethods' | 'ClientMethods',
    methodName: string
  ) => {
    filePath: string;
    line: number;
    signature: string;
    className: string;
    inheritedFrom?: string | null;
  } | null;
}

export interface FlowRpcLink {
  /** Segment one: the send edge (the parser layer's original edge; async-send, syntax anchor) */
  sendEdge: FlowGraphEdge;
  /** The rpc declaration node (backfilled from the def declaration location; same id as the parser layer) */
  rpcNode: FlowGraphNode;
  /** Segment two: the remote execution edge (rpc declaration -> implementation frame, declaration-contract) */
  execEdge: FlowGraphEdge;
  /** The implementing function frame node */
  implNode: FlowGraphNode;
  callerEntity: string;
  /** The <Arg> type sequence declared by the def (empty array = undeclared in the def; reported as-is, never guessed, FLOW-017) */
  declaredArgs: readonly string[];
  /** The <ReturnType> declared by the def; null = undeclared */
  declaredReturnType: string | null;
}

export interface FlowRpcUnresolvedLink {
  sendEdge: FlowGraphEdge;
  rpcNode: FlowGraphNode;
  /** Unresolved execution edge (rpc declaration -> unresolved node, with a reason code) */
  execUnresolvedEdge: FlowGraphEdge;
  code: FlowUnresolvedReasonCode;
  detail: string;
  callerEntity: string | null;
}

export interface FlowRpcLinkResult {
  links: FlowRpcLink[];
  unresolvedLinks: FlowRpcUnresolvedLink[];
}

const ROLE_TO_SECTION: Record<'base' | 'cell' | 'client', 'BaseMethods' | 'CellMethods' | 'ClientMethods'> = {
  base: 'BaseMethods',
  cell: 'CellMethods',
  client: 'ClientMethods'
};

export function buildRpcLinks(input: FlowRpcLinkInput): FlowRpcLinkResult {
  const links: FlowRpcLink[] = [];
  const unresolvedLinks: FlowRpcUnresolvedLink[] = [];
  const implNodeCache = new Map<string, FlowGraphNode>();

  for (const filePath of input.files) {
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
      // FLOW-008 mechanical guarantee: broadcast produces no remote execution frame (the audience is a dynamic AOI set, not a
      // fabricated fixed receiver list) — broadcast send edges are presented independently in the walk order; the def contract face does not enter this linker
      if (edge.messageKind === 'broadcast') {
        continue;
      }
      // Only legal send edges are collected (syntax anchor, no unresolved reason); face-invalid / engine-ref
      // unresolved sends are each handled by their own rule
      const caller = nodesById.get(edge.fromNodeId);
      if (!caller) {
        continue;
      }
      const methodName = target.fn?.name ?? '';
      const role = target.role;
      const callerEntity = caller.entity?.name ?? null;

      if (edge.unresolvedReason?.code === 'unknown-receiver') {
        // Engine-ref sends: the landing entity is only known at runtime; the link is faithfully not drawn
        const code: FlowUnresolvedReasonCode = 'unknown-receiver';
        const detail = `落点实体未知(引擎引用 ${callerEntity ?? '?'}.${methodName}):远端执行边不成立,发送边已证`;
        unresolvedLinks.push({
          sendEdge: edge,
          rpcNode: target,
          execUnresolvedEdge: flowGraphEdge({
            fromNodeId: target.id,
            toNodeId: flowGraphNode({
              rootKey: input.rootKey,
              role,
              kind: 'unresolved',
              unresolvedCode: code,
              unresolvedDetail: detail,
              label: `未解析落点:${methodName}(${role};实体未知)`
            }).id,
            callSite: null,
            direction: {
              fromRole: role,
              toRole: role,
              kind: 'downstream-call'
            },
            syncAsync: 'unknown',
            messageKind: 'unresolved',
            evidence: {
              type: 'declaration-contract',
              detail: '发送边已证(语法锚),落点实体未知——远端执行待运行时证据'
            },
            unresolvedReason: { code, detail }
          }),
          code,
          detail,
          callerEntity
        });
        continue;
      }
      if (edge.unresolvedReason !== null) {
        continue; // Illegal sends such as face-invalid: they do not enter the link face
      }
      if (!callerEntity) {
        continue; // Legal send edges without an entity (rare): they go to the per-file graph; no entity guessing
      }

      const section = ROLE_TO_SECTION[role as 'base' | 'cell' | 'client'];
      const defDecl = input.resolveDefMethod(callerEntity, section, methodName);
      if (!defDecl) {
        const code: FlowUnresolvedReasonCode = 'missing-declaration';
        const detail = `def ${callerEntity}.${section} 未声明 ${methodName}(跨进程按 def 方法索引派发,无声明不可达,python 同名实现也不连线)`;
        unresolvedLinks.push({
          sendEdge: edge,
          rpcNode: target,
          execUnresolvedEdge: flowGraphEdge({
            fromNodeId: target.id,
            toNodeId: flowGraphNode({
              rootKey: input.rootKey,
              role,
              kind: 'unresolved',
              unresolvedCode: code,
              unresolvedDetail: detail,
              label: `未解析落点:${methodName}(def 未声明)`
            }).id,
            callSite: null,
            direction: { fromRole: role, toRole: role, kind: 'downstream-call' },
            syncAsync: 'unknown',
            messageKind: 'unresolved',
            evidence: {
              type: 'declaration-contract',
              detail: '发送边已证(语法锚),def 侧无声明——引擎不会派发该方法'
            },
            unresolvedReason: { code, detail }
          }),
          code,
          detail,
          callerEntity
        });
        continue;
      }
      const impl = input.resolveImplementation(callerEntity, section, methodName);
      if (!impl) {
        const code: FlowUnresolvedReasonCode = 'missing-declaration';
        const detail = `def ${callerEntity}.${section}.${methodName} 已声明(def ${defDecl.defFile}:${defDecl.line})但实现文件无该方法(全 owner 链未找到)`;
        unresolvedLinks.push({
          sendEdge: edge,
          rpcNode: target,
          execUnresolvedEdge: flowGraphEdge({
            fromNodeId: target.id,
            toNodeId: flowGraphNode({
              rootKey: input.rootKey,
              role,
              kind: 'unresolved',
              unresolvedCode: code,
              unresolvedDetail: detail,
              label: `未解析落点:${methodName}(实现缺失)`
            }).id,
            callSite: null,
            direction: { fromRole: role, toRole: role, kind: 'downstream-call' },
            syncAsync: 'unknown',
            messageKind: 'unresolved',
            evidence: {
              type: 'declaration-contract',
              detail: `def 声明在 ${defDecl.defFile}:${defDecl.line},实现缺失`
            },
            unresolvedReason: { code, detail }
          }),
          code,
          detail,
          callerEntity
        });
        continue;
      }

      // Valid def + implementation: assemble both segments
      const rpcNode: FlowGraphNode = flowGraphNode({
        rootKey: input.rootKey,
        role,
        kind: 'rpc-declaration',
        fn: { name: methodName, filePath: `pending-def:${role}`, signature: '' },
        declaration: { file: defDecl.defFile, line: defDecl.line, character: 0 },
        label: `RPC 声明:${methodName}(${role};def ${defDecl.defFile}:${defDecl.line})`
      });
      const implCacheKey = `${callerEntity}\u001f${role}\u001f${methodName}`;
      let implNode = implNodeCache.get(implCacheKey);
      if (!implNode) {
        implNode = flowGraphNode({
          rootKey: input.rootKey,
          role,
          kind: 'function',
          entity: { name: callerEntity, defFile: defDecl.defFile },
          fn: {
            name: methodName,
            filePath: impl.filePath,
            signature: impl.signature
          },
          declaration: { file: impl.filePath, line: impl.line, character: 0 },
          label: `候选帧 ${callerEntity}.${methodName}(${role}${impl.inheritedFrom ? `;继承自 ${impl.inheritedFrom}` : ''})`
        });
        implNodeCache.set(implCacheKey, implNode);
      }
      const execEdge = flowGraphEdge({
        fromNodeId: rpcNode.id,
        toNodeId: implNode.id,
        callSite: null,
        direction: { fromRole: role, toRole: role, kind: 'downstream-call' },
        syncAsync: 'sync',
        messageKind: 'rpc',
        evidence: {
          type: 'declaration-contract',
          detail: `def ${callerEntity}.${section}.${methodName}(${defDecl.defFile}:${defDecl.line}) → ${impl.filePath}:${impl.line}${impl.inheritedFrom ? `(继承自 ${impl.inheritedFrom})` : ''}`
        }
      });
      links.push({
        sendEdge: edge,
        rpcNode,
        execEdge,
        implNode,
        callerEntity,
        declaredArgs: defDecl.declaredArgs ?? [],
        declaredReturnType: defDecl.declaredReturnType ?? null
      });
    }
  }
  return { links, unresolvedLinks };
}
