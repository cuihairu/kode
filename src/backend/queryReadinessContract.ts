/**
 * IDXRECON-17: the one ready/partial/answer response shape shared by both
 * index tracks.
 *
 * - TS: `PythonClassIndex.readinessFor` (needs -> ready | partial + the
 *   missing layers) and `resolveSelfMethodResolution` (the query answer, with
 *   the same readiness face attached).
 * - Rust: `semantics/query.rs` (`QueryRequest::Readiness` / `QueryResponse::Readiness`,
 *   and the `readiness` field of every answer) and `index_queue`'s request-entry
 *   freshen, which attaches its own readiness face before answering.
 *
 * The shapes below are a transposed copy of the Rust enums; the Rust twin in
 * `crates/kode-server/src/query_contract.rs` serializes them to the same JSON
 * and `tests/queryReadinessContract.test.ts` compares the two tables
 * case by case (shared fixture `tests/fixtures/query-readiness/contract.json`).
 *
 * Normative fields:
 * - `state`: `ready` (every needed layer can answer; stale snapshots count,
 *   readiness != freshness), `partial` (at least one needed layer is missing,
 *   naming it in `missing`), `degraded` (the service/face is absent or unwired,
 *   with a `reason` -- well-defined, never an error).
 * - `missing`: the missing layers, explicit. A `partial` result is never an
 *   authoritative negative (IDE-IDX-018): "nothing found" from a partial
 *   enumeration is "not found yet".
 * - `authoritative`: true only for `ready` (the consumer publishes a negative
 *   verdict on that basis alone).
 * - `budget`: the request-entry freshen window that produced this face
 *   (`maxRequests` count bound + `budgetMs` wall bound); null when the entry
 *   did not spend a bounded freshen (the read-only readiness probe).
 */

/** Layer names, in declaration order (L3 before L4); the order is part of the contract. */
export const READINESS_LAYERS = ['python-index', 'composition-roots'] as const;

export type ReadinessLayer = typeof READINESS_LAYERS[number];

export type ReadinessState = 'ready' | 'partial' | 'degraded';

/** The bounded request-entry freshen window (Rust `REQUEST_DRAIN_BUDGET` / `REQUEST_DRAIN_BUDGET_MS`). */
export interface ReadinessBudget {
  readonly maxRequests: number;
  readonly budgetMs: number;
}

/** The readiness face: the same shape for `state`, `missing`, the degradation reason and the budget. */
export interface ReadinessFace {
  readonly state: ReadinessState;
  /** `partial` only: which needed layers are missing (never empty on `partial`). */
  readonly missing: readonly ReadinessLayer[];
  /** `degraded` only: why the face cannot answer (`service-absent`, `not-wired`, `source-missing`, `store-absent`). */
  readonly reason: string | null;
  readonly authoritative: boolean;
  readonly budget: ReadinessBudget | null;
}

/**
 * What a request declares it needs (absent flag = not needed). The query
 * declares its layers and stops judging readiness itself (R4); the index
 * answers with the readiness face.
 */
export interface ReadinessNeeds {
  readonly compositionRoots?: boolean;
  readonly pythonIndex?: boolean;
}

const needsOf = (needs: ReadinessNeeds | undefined, layer: ReadinessLayer): boolean => {
  if (layer === 'python-index') { return needs?.pythonIndex !== false; }
  return needs?.compositionRoots !== false;
};

/**
 * Fold a per-layer ready flag (true = the layer can answer, including from a
 * stale snapshot; null = the layer was not searched this round) into the face.
 * Degradation wins over a missing layer: an absent service means no layer was
 * searched.
 */
export const readinessFace = (
  searched: ReadonlyMap<ReadinessLayer, boolean | null>,
  options: { degraded?: string | null; needs?: ReadinessNeeds; budget?: ReadinessBudget | null } = {}
): ReadinessFace => {
  const budget = options.budget ?? null;
  if (options.degraded) {
    return { state: 'degraded', missing: [], reason: options.degraded, authoritative: false, budget };
  }
  const missing = READINESS_LAYERS.filter(layer =>
    needsOf(options.needs, layer) && searched.get(layer) !== true);
  return missing.length > 0
    ? { state: 'partial', missing, reason: null, authoritative: false, budget }
    : { state: 'ready', missing: [], reason: null, authoritative: true, budget };
};
