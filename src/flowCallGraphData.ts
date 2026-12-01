/**
 * KFLOW call graph data assembly (FLOW-015, the data adaptation core of the G2 swimlane panel).
 *
 * Acceptance: Client/Base/Cell and any other involved processes are split into swimlanes by role;
 * static roles never pass as running instances; running instances carry the component ID.
 *
 * Criteria:
 *   - assembly in two stages: first parse and collect the cross-process triples actually needed
 *     (entity x segment x method; only methods actually sent are parsed, the full def method table is
 *     not pre-parsed); after the host resolves def declarations and implementations
 *     (entityMappingManager, async), the FLOW-012/007 assembly core is fed via the synchronous registry;
 *   - swimlane grouping follows the role first-appearance order of flowReviewSample (one swimlane for each
 *     involved role such as client/base/cell/bridge); swimlanes are labelled "static role" -- static
 *     analysis has no running instances and never fakes them (running instances belong to the G3/TRACE
 *     swimlane, which will carry component IDs);
 *   - def not declared / implementation missing follows the FLOW-007 criteria: the send edge is kept,
 *     not connected, honestly;
 *   - this core has zero vscode dependency: the host faces (file collection/reading/entity
 *     attribution/def/implementation resolution) are all injected, tests use stand-ins.
 */

import { resolveFlowCallSites } from './backend/flowCallResolver';
import type { FlowCallResolverResult } from './backend/flowCallResolver';
import { buildFlowReviewSample, type FlowReviewSample } from './backend/flowReviewSample';

export type FlowRpcSection = 'BaseMethods' | 'CellMethods' | 'ClientMethods';

const ROLE_TO_SECTION: Partial<Record<string, FlowRpcSection>> = {
  base: 'BaseMethods',
  cell: 'CellMethods',
  client: 'ClientMethods'
};

export interface FlowCallGraphSource {
  rootKey: string;
  /** Bounded script file list (collected by the host across multiple roots; truncation policy declared by the host) */
  listScriptFiles(): Promise<string[]>;
  readFile(filePath: string): Promise<string | null>;
  /** Static owning entity of a file; null = no entity (not part of any entity script) */
  entityForFile(filePath: string): Promise<string | null>;
  resolveDefMethod(
    entity: string,
    section: FlowRpcSection,
    methodName: string
  ): Promise<{
    defFile: string;
    line: number;
    /** <Arg> type sequence declared in def; default / empty = not declared (honest, no guessing) */
    declaredArgs?: readonly string[];
    /** <ReturnType> declared in def; null / missing = not declared */
    declaredReturnType?: string | null;
  } | null>;
  resolveImplementation(
    entity: string,
    section: FlowRpcSection,
    methodName: string
  ): Promise<{
    filePath: string;
    line: number;
    signature: string;
    className: string;
    inheritedFrom?: string | null;
  } | null>;
}

export interface NeededRpcTriple {
  entity: string;
  section: FlowRpcSection;
  methodName: string;
  callerFile: string;
}

const tripleKey = (entity: string, section: string, methodName: string): string =>
  `${entity}\u001f${section}\u001f${methodName}`;

/**
 * pass-1: parse file by file and collect the cross-process send triples that actually occur (deduplicated).
 * The originating entity is taken from the owning file of the send edge's fromNodeId (the real
 * originating file before DFS); the segment is taken from the rpc declaration node's role
 * (base/cell/client -> three segments; other roles have no segment and are not collected).
 */
export async function collectNeededRpcTriples(
  texts: ReadonlyMap<string, string>,
  rootKey: string,
  entityForFile: (filePath: string) => Promise<string | null>
): Promise<NeededRpcTriple[]> {
  const needed = new Map<string, NeededRpcTriple>();
  for (const [filePath, text] of texts) {
    let result: FlowCallResolverResult;
    try {
      result = resolveFlowCallSites({ text, filePath, rootKey });
    } catch {
      continue; // a single-file parse failure does not sink the assembly (that file's edges are honestly missing)
    }
    const nodesById = new Map(result.nodes.map(node => [node.id, node]));
    for (const edge of result.edges) {
      if (edge.messageKind !== 'rpc') {
        continue;
      }
      const target = nodesById.get(edge.toNodeId);
      if (!target || target.kind !== 'rpc-declaration' || !target.fn) {
        continue;
      }
      const section = ROLE_TO_SECTION[target.role];
      if (!section) {
        continue;
      }
      const caller = nodesById.get(edge.fromNodeId);
      const callerFile = caller?.fn?.filePath ?? filePath;
      const entity = await entityForFile(callerFile);
      if (!entity) {
        continue;
      }
      const key = tripleKey(entity, section, target.fn.name);
      if (!needed.has(key)) {
        needed.set(key, { entity, section, methodName: target.fn.name, callerFile });
      }
    }
  }
  return [...needed.values()];
}

export interface AssembleOptions {
  maxDepth?: number;
  /**
   * FLOW-019 cancellation token (minimal shape of the host's withProgress token): checked between
   * asynchronous stages; once cancelled it throws and stops the background expansion; the pure core
   * does not import a vscode dependency.
   */
  cancellationToken?: { isCancellationRequested: boolean };
}

/**
 * Assembly: pass-1 triples -> host resolves def/implementation -> pass-2 buildFlowReviewSample.
 * Files whose parsing failed are skipped (that file's face is honestly missing); def/implementation
 * null = unconnected send (FLOW-007).
 */
export async function assembleFlowCallGraph(
  source: FlowCallGraphSource,
  entry: { filePath: string; functionName: string },
  options: AssembleOptions = {}
): Promise<FlowReviewSample> {
  const cancelled = (): boolean => options.cancellationToken?.isCancellationRequested === true;
  const files = await source.listScriptFiles();
  const texts = new Map<string, string>();
  for (const filePath of files) {
    if (cancelled()) {
      throw new Error('flow assembly cancelled');
    }
    const text = await source.readFile(filePath);
    if (text !== null) {
      texts.set(filePath, text);
    }
  }
  if (cancelled()) {
    throw new Error('flow assembly cancelled');
  }
  const needed = await collectNeededRpcTriples(texts, source.rootKey, filePath =>
    source.entityForFile(filePath)
  );
  if (cancelled()) {
    throw new Error('flow assembly cancelled');
  }
  const defRegistry = new Map<
    string,
    {
      defFile: string;
      line: number;
      declaredArgs?: readonly string[];
      declaredReturnType?: string | null;
    }
  >();
  const implRegistry = new Map<
    string,
    {
      filePath: string;
      line: number;
      signature: string;
      className: string;
      inheritedFrom?: string | null;
    }
  >();
  for (const triple of needed) {
    if (cancelled()) {
      throw new Error('flow assembly cancelled');
    }
    const key = tripleKey(triple.entity, triple.section, triple.methodName);
    const def = await source.resolveDefMethod(triple.entity, triple.section, triple.methodName);
    if (def) {
      defRegistry.set(key, def);
    }
    const impl = await source.resolveImplementation(
      triple.entity,
      triple.section,
      triple.methodName
    );
    if (impl) {
      implRegistry.set(key, impl);
    }
  }
  return buildFlowReviewSample({
    rootKey: source.rootKey,
    entry,
    files: texts,
    resolveDefMethod: (entity, section, methodName) =>
      defRegistry.get(tripleKey(entity, section, methodName)) ?? null,
    resolveImplementation: (entity, section, methodName) =>
      implRegistry.get(tripleKey(entity, section, methodName)) ?? null,
    maxDepth: options.maxDepth
  });
}
