import * as path from 'path';
import {
  inferDefReturnFromBody,
  type DefReturnInferred
} from './functionReturnBodyInference';
import type {
  AnnotationResolver,
  DefPropertyLocator,
  DictValueResolver,
  RuntimeValueTypeResolver
} from './selfPropertyTypeInference';
import type { TypeEvidence, TypeExpression, TypeFact } from './typeFact';
import { typeQueryKeyId, type TypeQueryKey } from './typeQueryKey';
import { TypeQueryService } from './typeQueryService';
import { extractFileImports } from './pythonReturnTypeInference';
import type { ImportedCallTypeResolver } from './functionReturnBodyInference';
import { buildExprContext, findAllFunctions, functionName, functionQualifiedName } from './typeExpressionAst';

export interface FunctionBodyInferenceResolvers {
  locator: DefPropertyLocator;
  annotate: AnnotationResolver;
  resolveDictValue?: DictValueResolver;
  resolveRuntimeValueType?: RuntimeValueTypeResolver;
}

export interface ImportedPythonModule {
  key: TypeQueryKey;
  version: number;
  lines: readonly string[];
  uri?: string;
  resolvers?: FunctionBodyInferenceResolvers;
}

export type ImportedPythonModuleProvider = (
  importer: TypeQueryKey,
  moduleName: string
) => Promise<ImportedPythonModule | null>;

/** Return the AST scope path only when the name identifies one function in this module. */
export function uniqueQualifiedFunctionName(lines: readonly string[], name: string): string | null {
  const context = buildExprContext(lines);
  const matches = findAllFunctions(context).filter(fn => functionName(context, fn) === name);
  return matches.length === 1 ? functionQualifiedName(context, matches[0]) : null;
}

function splitTopLevel(text: string, separator: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '[' || char === '(') { depth += 1; }
    else if (char === ']' || char === ')') { depth -= 1; }
    else if (char === separator && depth === 0) {
      result.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  result.push(text.slice(start).trim());
  return result.filter(Boolean);
}

/** Convert the existing body's annotation text into the shared recursive type model. */
export function typeExpressionFromAnnotation(annotation: string): TypeExpression {
  const text = annotation.trim();
  const union = splitTopLevel(text, '|');
  if (union.length > 1) {
    const options = union.map(typeExpressionFromAnnotation);
    const unique = new Map(options.map(option => [JSON.stringify(option), option]));
    const members = [...unique.values()];
    return members.length === 1 ? members[0] : { kind: 'union', options: members };
  }
  const open = text.indexOf('[');
  if (open > 0 && text.endsWith(']')) {
    const name = text.slice(0, open).trim();
    const args = splitTopLevel(text.slice(open + 1, -1), ',').map(typeExpressionFromAnnotation);
    return { kind: 'named', name, args };
  }
  if (text === 'None') { return { kind: 'none' }; }
  if (text === 'Any') { return { kind: 'any', explicit: false }; }
  if (!text || text === 'Unknown') { return { kind: 'unknown', reason: 'function body return type was not resolved' }; }
  return { kind: 'named', name: text };
}

export function functionBodyInferenceToFact(
  inferred: DefReturnInferred,
  version: number,
  uri?: string
): TypeFact {
  const evidence: TypeEvidence = {
    source: 'inference',
    version,
    ...(uri ? { uri } : {}),
    line: inferred.returnLines[0],
    detail: `function body return sites: ${inferred.returnLines.join(', ')}`
  };
  return { type: typeExpressionFromAnnotation(inferred.annotation), evidence: [evidence] };
}

export function annotationFromTypeExpression(type: TypeExpression): string | null {
  switch (type.kind) {
    case 'named':
      return type.args?.length
        ? `${type.name}[${type.args.map(annotationFromTypeExpression).join(', ')}]`
        : type.name;
    case 'union': {
      const options = type.options.map(annotationFromTypeExpression);
      return options.some(option => option === null) ? null : options.join(' | ');
    }
    case 'none': return 'None';
    case 'any': return 'Any';
    case 'literal': return String(type.value);
    case 'unknown':
    case 'conflict': return null;
  }
}

function normalizedRoot(root: string): string {
  const resolved = root.trim() ? path.resolve(root).replace(/[\\/]+$/, '') : '';
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Resolve imported calls with explicit aliases, role isolation, dependency recording, and cycle fencing. */
export function createImportedCallTypeResolver(
  service: TypeQueryService,
  callerKey: TypeQueryKey,
  lines: readonly string[],
  resolvers: FunctionBodyInferenceResolvers,
  moduleProvider: ImportedPythonModuleProvider,
  active = new Set<string>()
): ImportedCallTypeResolver {
  const imports = extractFileImports(lines);
  const activeKey = typeQueryKeyId(callerKey);
  active.add(activeKey);
  const resolve = async (callee: string): Promise<string | null> => {
    const segments = callee.split('.');
    let binding: { module: string; symbol: string } | undefined;
    if (segments.length === 1) {
      binding = imports.names.get(callee);
    } else {
      const module = imports.receivers.get(segments[0]);
      if (module) { binding = { module, symbol: segments.slice(1).join('.') }; }
    }
    if (!binding) { return null; }
    const imported = await moduleProvider(callerKey, binding.module);
    if (!imported || imported.key.process !== callerKey.process ||
        normalizedRoot(imported.key.workspaceRoot) !== normalizedRoot(callerKey.workspaceRoot) ||
        normalizedRoot(imported.key.assetsRoot) !== normalizedRoot(callerKey.assetsRoot)) {
      return null;
    }
    const targetKey: TypeQueryKey = { ...imported.key, qualifiedSymbol: binding.symbol };
    const targetId = typeQueryKeyId(targetKey);
    if (active.has(targetId)) { return null; }
    active.add(targetId);
    service.recordDependencies(callerKey, [targetKey]);
    try {
      const targetResolvers = imported.resolvers ?? resolvers;
      const fact = await service.query(targetKey, imported.version, async () => {
        const nestedResolver = createImportedCallTypeResolver(
          service, targetKey, imported.lines, targetResolvers,
          async (_nestedImporter, moduleName) => moduleProvider(targetKey, moduleName),
          active
        );
        const parts = binding!.symbol.split('.');
        const methodName = parts[parts.length - 1];
        const inferred = await inferDefReturnFromBody(
          imported.lines, methodName, targetResolvers.locator, targetResolvers.annotate,
          targetResolvers.resolveDictValue, targetResolvers.resolveRuntimeValueType,
          binding!.symbol, nestedResolver
        );
        return inferred ? functionBodyInferenceToFact(inferred, imported.version, imported.uri) : null;
      });
      return fact ? annotationFromTypeExpression(fact.type) : null;
    } finally {
      active.delete(targetId);
    }
  };
  // The root key remains active only for the lifetime of this resolver closure.
  // Imported calls share the set, so A -> B -> A fails closed instead of recursing.
  return resolve;
}

/** Adapt the existing body engine to the shared query cache. Missing evidence remains a cache miss. */
export async function queryFunctionBodyType(
  service: TypeQueryService,
  key: TypeQueryKey,
  version: number,
  lines: readonly string[],
  functionName: string,
  resolvers: FunctionBodyInferenceResolvers,
  uri?: string,
  resolveImportedCall?: ImportedCallTypeResolver
): Promise<TypeFact | null> {
  return service.query(key, version, async () => {
    const inferred = await inferDefReturnFromBody(
      lines,
      functionName,
      resolvers.locator,
      resolvers.annotate,
      resolvers.resolveDictValue,
      resolvers.resolveRuntimeValueType,
      key.qualifiedSymbol,
      resolveImportedCall
    );
    if (!inferred) { return null; }
    return functionBodyInferenceToFact(inferred, version, uri);
  });
}
