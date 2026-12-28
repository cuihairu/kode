//! IDXRECON-17: the one ready/partial/answer readiness face, shared by both index tracks.
//!
//! TS twin: `src/backend/queryReadinessContract.ts` (`readinessFace`, used by
//! `PythonClassIndex.readinessFor` and `resolveSelfMethodResolution`). This
//! module is the Rust lane: [`ReadinessFace`] / [`ReadinessBudget`] serialize
//! to the same JSON, [`self_method_answer`] is the answer shape both tracks
//! emit (served verbatim by `semantics/query.rs`'s `QueryRequest::Readiness`),
//! and [`request_freshen_budget`] is the request-entry freshen window
//! (`index_queue`'s `REQUEST_DRAIN_BUDGET` / `REQUEST_DRAIN_BUDGET_MS`).
//!
//! Shape (`camelCase`, field order as declared):
//! - readiness face: `{state, missing, reason, authoritative, budget}`;
//! - answer: `{candidates, partial, readiness}` plus the same four fields;
//! - `state`: `ready` | `partial` | `degraded`; `missing` names the missing
//!   needed layers in [`LAYERS`] order; `partial` is never authoritative
//!   (IDE-IDX-018: a partial "nothing found" is "not found yet").
//!
//! `tests/query_readiness_contract.rs` runs both the TS table and this one on
//! the shared fixture and must agree case by case.

use serde::{Deserialize, Serialize};

use crate::index_queue::{REQUEST_DRAIN_BUDGET, REQUEST_DRAIN_BUDGET_MS};

/// Layer names, in contract order (L3 before L4).
pub const LAYERS: [&str; 2] = ["python-index", "composition-roots"];

/// What a query declares it needs (absent flag = not needed); the same keys as the TS `ReadinessNeeds`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReadinessNeeds {
    pub python_index: Option<bool>,
    pub composition_roots: Option<bool>,
}

impl ReadinessNeeds {
    /// Every layer is needed when the request does not say otherwise.
    pub fn all() -> Self {
        Self::default()
    }

    /// Declare the needs like the TS call `{pythonIndex: a, compositionRoots: b}`.
    pub fn of(python_index: Option<bool>, composition_roots: Option<bool>) -> Self {
        Self {
            python_index,
            composition_roots,
        }
    }

    fn needs(&self, layer: &str) -> bool {
        match layer {
            "python-index" => self.python_index.unwrap_or(true),
            _ => self.composition_roots.unwrap_or(true),
        }
    }
}

/// The bounded request-entry freshen window (count bound + wall bound).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessBudget {
    pub max_requests: usize,
    pub budget_ms: u64,
}

/// The request-entry freshen window every pending-key / global search request spends.
pub fn request_freshen_budget() -> ReadinessBudget {
    ReadinessBudget {
        max_requests: REQUEST_DRAIN_BUDGET,
        budget_ms: REQUEST_DRAIN_BUDGET_MS,
    }
}

/// The search surface's own catch-up window. `workspace/symbol` carries no document key, so it has
/// nothing to freshen and only catches the ingest queue up; that catch-up is deliberately a **pure
/// count bound** (the 4ms wall bound made the CI dispatch cases answer from an empty corpus under
/// llvm-cov load), so its wall bound is the anti-hang guard, not the 4ms entry window. A partial
/// answer from this arm must report the window that actually bounded it.
pub fn global_search_freshen_budget() -> ReadinessBudget {
    ReadinessBudget {
        max_requests: REQUEST_DRAIN_BUDGET,
        budget_ms: crate::index_queue::GLOBAL_REQUEST_DRAIN_GUARD_SECS * 1000,
    }
}

/// The readiness face (same JSON as the TS `ReadinessFace`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessFace {
    /// `ready` | `partial` | `degraded`.
    pub state: &'static str,
    /// Missing needed layers (`partial` only; never empty there).
    pub missing: Vec<&'static str>,
    /// Degradation reason (`degraded` only).
    pub reason: Option<String>,
    /// True only for `ready`: the consumer may publish a negative verdict.
    pub authoritative: bool,
    pub budget: Option<ReadinessBudget>,
}

impl ReadinessFace {
    /// Fold a per-layer answer (true = the layer can answer, incl. from a stale
    /// snapshot; None = not searched this round) into the face. Degradation
    /// wins over a missing layer; a layer without an entry is not searched
    /// this round = missing (never silently ready).
    pub fn fold(
        searched: &[(&str, Option<bool>)],
        needs: ReadinessNeeds,
        degraded: Option<&str>,
        budget: Option<ReadinessBudget>,
    ) -> ReadinessFace {
        if let Some(reason) = degraded {
            return ReadinessFace {
                state: "degraded",
                missing: Vec::new(),
                reason: Some(reason.to_string()),
                authoritative: false,
                budget,
            };
        }
        let answer = |layer: &str| {
            searched
                .iter()
                .find(|(name, _)| *name == layer)
                .and_then(|(_, ready)| *ready)
        };
        let missing: Vec<&'static str> = LAYERS
            .iter()
            .copied()
            .filter(|layer| needs.needs(layer) && answer(layer) != Some(true))
            .collect();
        if missing.is_empty() {
            ReadinessFace {
                state: "ready",
                missing,
                reason: None,
                authoritative: true,
                budget,
            }
        } else {
            ReadinessFace {
                state: "partial",
                missing,
                reason: None,
                authoritative: false,
                budget,
            }
        }
    }

    /// The face of a service that is absent (BAS-10: missing service = a well-defined degraded value).
    pub fn service_absent() -> ReadinessFace {
        ReadinessFace::fold(&[], ReadinessNeeds::all(), Some("service-absent"), None)
    }
}

/// The query answer with its readiness face (same JSON as the TS `SelfMethodResolution`:
/// the first three fields, then the face flattened).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfMethodAnswer {
    pub candidates: Vec<String>,
    pub partial: bool,
    pub readiness: ReadinessFace,
    pub state: &'static str,
    pub missing: Vec<&'static str>,
    pub reason: Option<String>,
    pub authoritative: bool,
    pub budget: Option<ReadinessBudget>,
}

/// Build the answer: `partial` is always `!readiness.authoritative`.
pub fn self_method_answer(candidates: Vec<String>, readiness: ReadinessFace) -> SelfMethodAnswer {
    SelfMethodAnswer {
        candidates,
        partial: !readiness.authoritative,
        state: readiness.state,
        missing: readiness.missing.clone(),
        reason: readiness.reason.clone(),
        authoritative: readiness.authoritative,
        budget: readiness.budget,
        readiness,
    }
}

impl From<ReadinessFace> for crate::semantics::query::QueryResponse {
    /// The `QueryRequest::Readiness` answer (`{"kind":"readiness","data":<face>}`).
    fn from(face: ReadinessFace) -> Self {
        crate::semantics::query::QueryResponse::Readiness {
            state: face.state.to_string(),
            missing: face.missing.into_iter().map(str::to_string).collect(),
            reason: face.reason,
            authoritative: face.authoritative,
            budget: face.budget,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fold_partial_names_the_missing_layers_in_order() {
        let face = ReadinessFace::fold(
            &[
                ("composition-roots", Some(true)),
                ("python-index", Some(false)),
            ],
            ReadinessNeeds::all(),
            None,
            Some(request_freshen_budget()),
        );
        assert_eq!(face.state, "partial");
        assert_eq!(face.missing, vec!["python-index"]);
        assert!(!face.authoritative);
    }

    #[test]
    fn fold_ready_only_when_every_needed_layer_answered() {
        let face = ReadinessFace::fold(
            &[
                ("python-index", Some(true)),
                ("composition-roots", Some(true)),
            ],
            ReadinessNeeds::all(),
            None,
            None,
        );
        assert_eq!(face.state, "ready");
        assert!(face.authoritative);
        // A stale-snapshot answer is still an answer (readiness != freshness): python-index alone, roots not needed.
        let stale = ReadinessFace::fold(
            &[("python-index", Some(true))],
            ReadinessNeeds::of(Some(true), Some(false)),
            None,
            None,
        );
        assert_eq!(stale.state, "ready");
        let unsearched = ReadinessFace::fold(
            &[("python-index", None)],
            ReadinessNeeds::of(Some(true), Some(false)),
            None,
            None,
        );
        assert_eq!(unsearched.missing, vec!["python-index"]);
    }

    #[test]
    fn degradation_wins_and_answer_mirrors_partial() {
        let degraded = ReadinessFace::fold(
            &[("python-index", Some(true))],
            ReadinessNeeds::all(),
            Some("not-wired"),
            None,
        );
        assert_eq!(degraded.state, "degraded");
        assert_eq!(degraded.reason.as_deref(), Some("not-wired"));
        assert!(degraded.missing.is_empty());
        let answer = self_method_answer(vec!["A.run".into()], degraded);
        assert!(answer.partial && !answer.authoritative);
        assert_eq!(answer.readiness, answer_readiness(&answer));
    }

    fn answer_readiness(answer: &SelfMethodAnswer) -> ReadinessFace {
        ReadinessFace {
            state: answer.state,
            missing: answer.missing.clone(),
            reason: answer.reason.clone(),
            authoritative: answer.authoritative,
            budget: answer.budget,
        }
    }
}
