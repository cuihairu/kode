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
import type { TypeQueryKey } from './typeQueryKey';
import { TypeQueryService } from './typeQueryService';

export interface FunctionBodyInferenceResolvers {
  locator: DefPropertyLocator;
  annotate: AnnotationResolver;
  resolveDictValue?: DictValueResolver;
  resolveRuntimeValueType?: RuntimeValueTypeResolver;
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

/** Adapt the existing body engine to the shared query cache. Missing evidence remains a cache miss. */
export async function queryFunctionBodyType(
  service: TypeQueryService,
  key: TypeQueryKey,
  version: number,
  lines: readonly string[],
  functionName: string,
  resolvers: FunctionBodyInferenceResolvers,
  uri?: string
): Promise<TypeFact | null> {
  return service.query(key, version, async () => {
    const inferred = await inferDefReturnFromBody(
      lines,
      functionName,
      resolvers.locator,
      resolvers.annotate,
      resolvers.resolveDictValue,
      resolvers.resolveRuntimeValueType,
      key.qualifiedSymbol
    );
    if (!inferred) { return null; }
    return functionBodyInferenceToFact(inferred, version, uri);
  });
}
