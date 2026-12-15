import type { TypeExpression, TypeFact } from './typeFact';

function typeKey(type: TypeExpression): string {
  return JSON.stringify(type);
}

function sortedUnique(types: readonly TypeExpression[]): TypeExpression[] {
  const byKey = new Map(types.map(type => [typeKey(type), type]));
  return [...byKey.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, type]) => type);
}

function mergeExpressions(types: readonly TypeExpression[], declarationConflict: boolean): TypeExpression {
  const known = types.filter(type => type.kind !== 'unknown');
  if (known.length === 0) {
    const reasons = [...new Set(types.flatMap(type => type.kind === 'unknown' ? [type.reason] : []))].sort();
    return { kind: 'unknown', reason: reasons.join('; ') || 'no type candidates' };
  }

  // Explicit Any records an intentional widening and must not be narrowed by inference.
  if (known.some(type => type.kind === 'any' && type.explicit)) {
    return { kind: 'any', explicit: true };
  }
  const precise = known.filter(type => type.kind !== 'any');
  if (precise.length === 0) { return { kind: 'any', explicit: false }; }

  if (precise.every(type => type.kind === 'named' && type.name === (precise[0] as Extract<TypeExpression, { kind: 'named' }>).name &&
      (type.args?.length ?? 0) === ((precise[0] as Extract<TypeExpression, { kind: 'named' }>).args?.length ?? 0))) {
    const named = precise as Extract<TypeExpression, { kind: 'named' }>[];
    const first = named[0];
    const args = first.args?.map((_, index) => mergeExpressions(
      named.map(type => type.args![index]), declarationConflict
    ));
    return { kind: 'named', name: first.name, ...(args ? { args } : {}) };
  }

  const unique = sortedUnique(precise.flatMap(type => type.kind === 'union' ? type.options : [type]));
  if (unique.length === 1) { return unique[0]; }
  return declarationConflict
    ? { kind: 'conflict', candidates: unique }
    : { kind: 'union', options: unique };
}

/** Merge competing facts without depending on provider response order. */
export function mergeTypeFacts(candidates: readonly TypeFact[]): TypeFact {
  if (candidates.length === 0) {
    return { type: { kind: 'unknown', reason: 'no type candidates' }, evidence: [] };
  }
  const declarationTypes = candidates
    .filter(candidate => candidate.evidence.some(item => item.source === 'annotation'))
    .map(candidate => typeKey(candidate.type));
  const declarationConflict = new Set(declarationTypes).size > 1;
  const evidenceByKey = new Map(candidates.flatMap(candidate => candidate.evidence).map(item => [JSON.stringify(item), item]));
  const evidence = [...evidenceByKey.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, item]) => item);
  return {
    type: mergeExpressions(candidates.map(candidate => candidate.type), declarationConflict),
    evidence
  };
}
