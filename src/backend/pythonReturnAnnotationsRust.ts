/**
 * Per-file return-annotation extraction folded into Rust (RUST-MIGRATION-AUDIT-006 B1 lane
 * batch 3): the TS wiring surface of `$/kode/python/returnAnnotations`. The extraction core
 * (maskCodeLine/collectFileAnnotationFacts/extractFileImports/parseLocalAssignmentCall from
 * pythonReturnTypeInference.ts, ported verbatim, including single-line masking and the
 * first-definition-wins semantics) lives in Rust; this module only does: a cheap precheck (no
 * `def` substring in the source -> zero facts, no RPC sent) -> gate.runInRust({text: source}) ->
 * facts shape validation (array / non-empty-string names / annotation null or string; a malformed
 * whole face is discarded) -> the fact sequence. Import bindings and per-line call facts ride
 * along with the same RPC and the parity tests consume them directly; the production consumers
 * are the annotation fact buckets (cold build), while query cascades (matchingAssignments / import
 * bindings) stay in TS. Unavailable / failed / malformed returns null -> the caller falls back to
 * cooperative TS extraction -- partial adoption is forbidden; the kill switch
 * kbengine.core.backend=ts keeps its semantics unchanged.
 */
import { getKodeCoreShadowGate } from './kodeCoreShadowFaces';

const RETURN_ANNOTATIONS_RUST_METHOD = '$/kode/python/returnAnnotations';

/** One annotation fact (name = the method name; annotation=null means the def is there but `->` is missing) */
export interface RustReturnAnnotationFact {
  name: string;
  annotation: string | null;
}

export interface RustReturnAnnotationsFace {
  facts: RustReturnAnnotationFact[];
  imports: {
    names: Array<{ local: string; module: string; symbol: string }>;
    receivers: Array<{ local: string; module: string }>;
  };
  localAssignmentCalls: Array<{
    line: number; target: string; receiver: string | null; methodName: string;
  }>;
}

/**
 * Rust-first annotation facts: no gate / zero `def` clue in the source / failure / malformed ->
 * null or a legitimately empty face ([] for zero clues, the same output as the fallback, no
 * wasted RPC).
 */
export async function extractFileReturnAnnotationFactsFromRust(
  source: string
): Promise<RustReturnAnnotationFact[] | null> {
  if (!source.includes('def')) return getKodeCoreShadowGate() ? [] : null;
  const face = await extractFileReturnAnnotationsFaceFromRust(source);
  return face?.facts ?? null;
}

export async function extractFileReturnAnnotationsFaceFromRust(
  source: string
): Promise<RustReturnAnnotationsFace | null> {
  const gate = getKodeCoreShadowGate();
  if (!gate) {
    return null;
  }
  const response = await gate.runInRust<unknown>(RETURN_ANNOTATIONS_RUST_METHOD, {
    text: source
  });
  if (!response.ok) {
    return null;
  }
  const payload = response.result as Record<string, unknown>;
  const facts = payload.facts;
  const imports = payload.imports as Record<string, unknown> | undefined;
  const names = imports?.names;
  const receivers = imports?.receivers;
  const calls = payload.localAssignmentCalls;
  if (!Array.isArray(facts) || !Array.isArray(names) || !Array.isArray(receivers) || !Array.isArray(calls)) {
    return null;
  }
  for (const fact of facts) {
    if (fact === null || typeof fact !== 'object') {
      return null;
    }
    const record = fact as Record<string, unknown>;
    if (typeof record.name !== 'string' || record.name.length === 0) {
      return null;
    }
    if (record.annotation !== null && typeof record.annotation !== 'string') {
      return null;
    }
  }
  const validBinding = (value: unknown, needsSymbol: boolean): boolean => {
    if (!value || typeof value !== 'object') return false;
    const row = value as Record<string, unknown>;
    return typeof row.local === 'string' && row.local.length > 0 && typeof row.module === 'string'
      && (!needsSymbol || typeof row.symbol === 'string');
  };
  if (!names.every(value => validBinding(value, true)) || !receivers.every(value => validBinding(value, false))
    || !calls.every(value => {
      if (!value || typeof value !== 'object') return false;
      const row = value as Record<string, unknown>;
      return Number.isInteger(row.line) && typeof row.target === 'string'
        && (row.receiver === null || typeof row.receiver === 'string')
        && typeof row.methodName === 'string';
    })) return null;
  return {
    facts: facts.map(fact => {
    const record = fact as { name: string; annotation: string | null };
    return { name: record.name, annotation: record.annotation };
    }),
    imports: {
      names: names as RustReturnAnnotationsFace['imports']['names'],
      receivers: receivers as RustReturnAnnotationsFace['imports']['receivers']
    },
    localAssignmentCalls: calls as RustReturnAnnotationsFace['localAssignmentCalls']
  };
}
