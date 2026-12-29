import * as path from 'path';
import { typePublications } from './typeQueryService';
import type { TypeEvidenceSource, TypeFact, TypeExpression } from './typeFact';
import { typeExpressionFromAnnotation } from './typeExpressionAnnotation';
import type { TypeQueryKey } from './typeQueryKey';
import { pythonProcessFromPath } from './pythonProcess';

export type EntityMethodReturnStatus = 'missing-implementation' | 'unknown' | 'known';

export interface EntityMethodReturnResolution {
  status: EntityMethodReturnStatus;
  annotation: string;
  key: TypeQueryKey;
  version: number;
  fact: TypeFact;
}

export interface EntityMethodReturnInput {
  entity: string;
  method: string;
  processPath: string;
  assetsRoot?: string;
  section?: string;
  declarationVersion?: number;
  status: EntityMethodReturnStatus;
  annotation?: string;
  reason?: string;
  source: TypeEvidenceSource;
  uri?: string;
  line?: number;
}

export const entityMethodTypeQueries = typePublications.declarations;
const rootVersions = new Map<string, number>();

function rootKey(root: string): string {
  const resolved = path.resolve(root).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function nextVersion(root: string): number {
  const id = rootKey(root);
  const version = (rootVersions.get(id) ?? 0) + 1;
  rootVersions.set(id, version);
  return version;
}

function queryKey(root: string, input: EntityMethodReturnInput): TypeQueryKey {
  const source = input.processPath;
  return {
    workspaceRoot: root,
    assetsRoot: input.assetsRoot ?? root,
    process: input.section === 'CellMethods' ? 'cell' : input.section === 'ClientMethods' ? 'client' : input.section === 'BaseMethods' ? 'base' : pythonProcessFromPath(source) ?? 'base',
    moduleName: 'entity_types',
    qualifiedSymbol: [input.entity, input.section, input.method].filter(Boolean).join('.')
  };
}

function expressionFor(input: EntityMethodReturnInput): TypeExpression {
  const hasContractDespiteMissingImplementation = input.status === 'missing-implementation' && !!input.annotation;
  if ((input.status !== 'known' && !hasContractDespiteMissingImplementation) || !input.annotation) {
    return { kind: 'unknown', reason: input.reason ?? input.status };
  }
  const parsed = typeExpressionFromAnnotation(input.annotation);
  if (parsed.kind === 'any') {
    return { kind: 'unknown', reason: 'return annotation is Any' };
  }
  if (parsed.kind === 'unknown' || parsed.kind === 'conflict') {
    return { kind: 'unknown', reason: parsed.kind === 'unknown' ? parsed.reason : 'return annotation is conflicting' };
  }
  return parsed;
}

/** Publish one complete entity/mailbox return snapshot through the shared, versioned TypeQueryService. */
export function publishEntityMethodReturnFacts(
  workspaceRoot: string,
  inputs: readonly EntityMethodReturnInput[]
): ReadonlyMap<string, EntityMethodReturnResolution> {
  entityMethodTypeQueries.removeWorkspace(workspaceRoot);
  const generation = nextVersion(workspaceRoot);
  const result = new Map<string, EntityMethodReturnResolution>();
  for (const input of inputs) {
    const version = input.declarationVersion ?? generation;
    const key = queryKey(workspaceRoot, input);
    const expression = expressionFor(input);
    const evidence = {
      source: input.source,
      version,
      ...(input.uri ? { uri: input.uri } : {}),
      ...(input.line !== undefined ? { line: input.line } : {}),
      detail: input.status === 'known' ? `entity method return (${input.status})` : input.reason ?? input.status
    };
    const fact: TypeFact = { type: expression, evidence: [evidence] };
    entityMethodTypeQueries.write(key, version, fact);
    const published = entityMethodTypeQueries.read(key, version);
    if (!published) { continue; }
    const resolution: EntityMethodReturnResolution = {
      status: input.status === 'missing-implementation'
        ? 'missing-implementation'
        : published.type.kind === 'unknown' ? 'unknown' : 'known',
      annotation: published.type.kind !== 'unknown' && input.annotation ? input.annotation : 'Any',
      key,
      version,
      fact: published
    };
    const legacy = [input.entity, input.method].join('.');
    if (!result.has(legacy)) { result.set(legacy, resolution); }
    if (input.section) { result.set(key.qualifiedSymbol, resolution); }
  }
  publishedMethods.set(rootKey(workspaceRoot), result);
  return result;
}

const publishedMethods = new Map<string, ReadonlyMap<string, EntityMethodReturnResolution>>();
export function publishedMethod(root: string, entity: string, section: string, method: string) {
  const hit = publishedMethods.get(rootKey(root))?.get([entity, section, method].join('.'));
  if (hit?.key.qualifiedSymbol !== [entity, section, method].join('.')) { return; }
  return entityMethodTypeQueries.read(hit.key, hit.version) ? hit : undefined;
}

const PYTHON37_BUILTINS = new Set([
  'Any', 'None', 'NoneType', 'bool', 'bytes', 'complex', 'float', 'int', 'object', 'str',
  'Callable', 'Dict', 'FrozenSet', 'Iterable', 'Iterator', 'List', 'Mapping', 'MutableMapping',
  'Optional', 'Sequence', 'Set', 'Tuple', 'Type', 'Union', 'Vector2', 'Vector3', 'Vector4', 'FixedArray'
]);

/** Convert an inferred/declaration annotation to an import-safe Python 3.7 spelling, or null when unsafe. */
export function normalizeEntityMethodAnnotationForPython37(
  annotation: string,
  customTypeNames: ReadonlySet<string>,
  entityNames: ReadonlySet<string>
): string | null {
  const render = (type: TypeExpression): string | null => {
    if (type.kind === 'none') { return 'None'; }
    if (type.kind === 'named') {
      const name = type.name;
      let outputName = name;
      if (name === 'list' || name === 'Sequence') { outputName = name === 'list' ? 'List' : name; }
      else if (name === 'dict') { outputName = 'Dict'; }
      else if (name === 'tuple') { outputName = 'Tuple'; }
      else if (name === 'set') { outputName = 'Set'; }
      else if (name === 'frozenset') { outputName = 'FrozenSet'; }
      if (!PYTHON37_BUILTINS.has(outputName) && !customTypeNames.has(outputName) && !entityNames.has(outputName)) {
        return null;
      }
      const args = type.args?.map(render);
      if (args?.some(item => item === null)) { return null; }
      return args?.length ? `${outputName}[${args.join(', ')}]` : outputName;
    }
    if (type.kind === 'union') {
      const options = type.options.map(render);
      return options.some(item => item === null) ? null : `Union[${options.join(', ')}]`;
    }
    return null;
  };
  const parsed = typeExpressionFromAnnotation(annotation);
  if (parsed.kind === 'any' || parsed.kind === 'unknown' || parsed.kind === 'conflict') { return null; }
  return render(parsed);
}
