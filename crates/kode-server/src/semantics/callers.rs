//! EXPOSED_AND_CALLER_CHECK special caller rules (KSEM-RPC-07).
//!
//! The engine promotes "whether an exposed method implementation has one extra callerID parameter" into a separate exposed type
//! EXPOSED_AND_CALLER_CHECK (method.h:27-37: EXPOSED=1 may omit the caller parameter,
//! =2 means the first parameter is a caller ID for scripts to verify source legitimacy). Following engine source semantics, this module
//! separates the contexts of the four arities:
//!
//! - **Transmission/Python call sites** (stream uplink and script source calls): always the def declared arity,
//!   callerID never goes uplink (addToStream skips the first slot by offset, method.cpp:165-171),
//!   and script callers never pass callerID;
//! - **Implementation signature**: cellapp cell-section exposed methods inject at createFromStream
//!   `EntityDef::context().currEntityID` into the tuple head (method.cpp:175-192,
//!   cellapp/entity.cpp:1025 puts srcEntityID into the context) — implementation arity = declared arity+1;
//!   other contexts (baseapp/client/base/client sections) have offset=0, implementation arity = declared arity;
//! - **Startup reconciliation** (entitydef.cpp:1840-1892): implementation arity exactly one more and exposed ->
//!   promoted to caller-check; other mismatches -> ERROR "parameter is incorrect" (:1879);
//! - **Advisory**: cell-section exposed without callerID in the implementation -> a startup WARNING suggests
//!   the `def m(self, callerID, ...)` shape (:1886-1892); not an error.
//!
//! Two-way guard against arity false positives: call-site arity is **not compared against the implementation arity** (callerID is engine-injected,
//! not passed by the caller); implementation-side arity is **not compared against the declared arity** (with injection it is exactly one more).
//! [`expected_arity`] exposes both sides' arities explicitly; consumers fetch per side and never share one number.

use super::id::Facet;

/// Implementation signature facts (Python side; consumers relay them from `dispatch::PyMethodFacts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImplArity {
    /// Implementation parameter count (excluding self).
    pub params: usize,
    /// Implementation first-parameter name (reporting only; the engine judges purely by parameter count, never by name —
    /// callerEntityID in the hint text is just an example name, method.cpp:246-253).
    pub first_param: Option<String>,
}

/// Caller-contract check input (def-side facts + optional implementation-side facts).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallerFacts {
    /// The section where the def is declared.
    pub facet: Facet,
    /// Whether the def is exposed.
    pub exposed: bool,
    /// Number of `<Arg>` declarations in the def = transmission/call-site arity.
    pub declared_args: usize,
    /// Python implementation-side facts; None = implementation unknown (class missing/method missing/file unparsed).
    pub impl_arity: Option<ImplArity>,
}

/// The two causes of arity mismatch (different engine behavior, different consumer wording).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MismatchReason {
    /// Rejected at startup: non-exposed implementation +1, or exposed implementation +/- something other than 0/+1
    /// (entitydef.cpp:1879-1885 ERROR "parameter is incorrect"; def load fails).
    StartupRejected,
    /// Exposed implementation exactly +1 but the section is not cell: startup reconciliation silently promotes the exposed type to
    /// the caller-check flag (entitydef.cpp:1872-1877 checks only isExposed, not the section),
    /// but the runtime injection condition `g_componentType == CELLAPP_TYPE && isCell()`
    /// (method.cpp:83/:165/:185) is never satisfied -> no injection, TypeError on every call,
    /// with the engine hinting "try adding callerEntityID" only at the tail (method.cpp:246-253).
    /// An implementation +1 in the base/client sections is a real defect, not a callerID contract.
    CallerNeverInjected,
}

/// Caller-contract check verdict.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallerCheck {
    /// callerID injection applies (only context: cell section + exposed + implementation exactly one parameter more).
    /// Implementation arity = declared arity+1, the first slot being callerID (a runtime integer entity ID;
    /// scripts conventionally self-verify the source with `if callerID == self.id`).
    CallerInjected {
        declared: usize,
        impl_params: usize,
        /// Implementation first-parameter name (for reporting; may be None).
        first_param: Option<String>,
    },
    /// Arity exact (implementation arity = declared arity). With cell-section exposed, `advisory=true`:
    /// the engine logs a startup WARNING advising adding callerID (entitydef.cpp:1886-1892);
    /// the advisory is not an error — the method is reachable and the arity contract holds.
    Exact {
        declared: usize,
        impl_params: usize,
        advisory: bool,
    },
    /// Implementation unknown — implementation arity is not judged; the transmission contract stands independently (declared arity stays trustworthy).
    ImplUnknown { declared: usize },
    /// Arity mismatch, split by cause (see [`MismatchReason`]).
    CountMismatch {
        declared: usize,
        impl_params: usize,
        reason: MismatchReason,
    },
}

/// Which side the arity comes from: transmission/call site or implementation signature.
///
/// False-positive guard entry — consumers validating "call-site argument count" must take
/// [`AritySide::Transmission`] (always = declared arity); validating/displaying the implementation signature takes
/// [`AritySide::Implementation`]. The two sides can differ by one (caller-check); sharing
/// one number inevitably produces a false positive in one direction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AritySide {
    /// Transmission uplink and Python call sites: callerID never goes uplink (method.cpp:165-171),
    /// callers never pass it — always the def declared arity.
    Transmission,
    /// Implementation signature (the tuple shape after engine injection).
    Implementation,
}

/// Check the caller contract (a static version of the engine startup reconciliation, entitydef.cpp:1840-1892).
///
/// Decision order (each item maps to engine behavior; line numbers in comments):
/// 1. Implementation unknown -> `ImplUnknown` (no hard verdict);
/// 2. Implementation arity = declared arity -> `Exact`; cell-section exposed adds an advisory;
/// 3. cell section + exposed + implementation arity = declared arity+1 -> `CallerInjected`;
/// 4. exposed + implementation arity = declared arity+1 but section is not cell -> `CallerNeverInjected`;
/// 5. The rest (non-exposed +1, any +/- other value) -> `StartupRejected`.
pub fn check_caller_contract(facts: &CallerFacts) -> CallerCheck {
    let Some(impl_arity) = &facts.impl_arity else {
        return CallerCheck::ImplUnknown {
            declared: facts.declared_args,
        };
    };

    let declared = facts.declared_args;
    let params = impl_arity.params;

    if params == declared {
        return CallerCheck::Exact {
            declared,
            impl_params: params,
            advisory: facts.facet == Facet::Cell && facts.exposed,
        };
    }

    if params == declared + 1 {
        if facts.facet == Facet::Cell && facts.exposed {
            return CallerCheck::CallerInjected {
                declared,
                impl_params: params,
                first_param: impl_arity.first_param.clone(),
            };
        }
        if facts.exposed {
            // Startup reconciliation still promotes the flag (entitydef.cpp:1872-1877 does not check the section),
            // but the injection condition (method.cpp:83) is never satisfied — a real defect.
            return CallerCheck::CountMismatch {
                declared,
                impl_params: params,
                reason: MismatchReason::CallerNeverInjected,
            };
        }
        // Non-exposed: +1 gets no promotion (entitydef.cpp:1872-1877 requires isExposed)
        // -> startup ERROR "parameter is incorrect", def load fails.
        return CallerCheck::CountMismatch {
            declared,
            impl_params: params,
            reason: MismatchReason::StartupRejected,
        };
    }

    // Non-exposed +1 and every other deviation: startup ERROR "parameter is incorrect"
    // (entitydef.cpp:1879-1885; the promotion branch requires isExposed).
    CallerCheck::CountMismatch {
        declared,
        impl_params: params,
        reason: MismatchReason::StartupRejected,
    }
}

/// Take the expected arity per side; return None for an undecidable side (never invent numbers).
///
/// - Transmission: always = declared arity (callerID never goes uplink, callers never pass it);
/// - Implementation: with injection = declared arity+1, exact = declared arity,
///   unknown implementation/mismatch = None (the former is unknown; the latter is left to the error-plane report wording,
///   no longer emits an "expected count" to fuel false positives).
pub fn expected_arity(check: &CallerCheck, side: AritySide) -> Option<usize> {
    match side {
        AritySide::Transmission => match check {
            CallerCheck::CallerInjected { declared, .. }
            | CallerCheck::Exact { declared, .. }
            | CallerCheck::ImplUnknown { declared }
            | CallerCheck::CountMismatch { declared, .. } => Some(*declared),
        },
        AritySide::Implementation => match check {
            CallerCheck::CallerInjected { declared, .. } => Some(declared + 1),
            CallerCheck::Exact { declared, .. } => Some(*declared),
            CallerCheck::ImplUnknown { .. } | CallerCheck::CountMismatch { .. } => None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(
        facet: Facet,
        exposed: bool,
        declared: usize,
        impl_params: Option<usize>,
    ) -> CallerFacts {
        CallerFacts {
            facet,
            exposed,
            declared_args: declared,
            impl_arity: impl_params.map(|p| ImplArity {
                params: p,
                first_param: if p == 0 {
                    None
                } else {
                    Some("arg0".to_string())
                },
            }),
        }
    }

    #[test]
    fn caller_check_cell_exposed_plus_one_is_injected() {
        // The only legal context: cell-section exposed implementation with exactly one extra parameter (method.cpp:83).
        let check = check_caller_contract(&facts(Facet::Cell, true, 2, Some(3)));
        assert_eq!(
            check,
            CallerCheck::CallerInjected {
                declared: 2,
                impl_params: 3,
                first_param: Some("arg0".to_string()),
            }
        );
        // Transmission side = declared arity; implementation side = declared arity+1 — each side takes its own.
        assert_eq!(expected_arity(&check, AritySide::Transmission), Some(2));
        assert_eq!(expected_arity(&check, AritySide::Implementation), Some(3));
    }

    #[test]
    fn transmission_side_never_includes_caller() {
        // With injection, call sites still compare against the declared arity: 2 arguments legal, 3 actually a mismatch.
        let check = check_caller_contract(&facts(Facet::Cell, true, 2, Some(3)));
        assert_eq!(expected_arity(&check, AritySide::Transmission), Some(2));
        assert_ne!(expected_arity(&check, AritySide::Transmission), Some(3));
    }

    #[test]
    fn cell_exposed_exact_counts_carries_advisory() {
        // Cell-section exposed without callerID in the implementation: startup WARNING advisory
        // (entitydef.cpp:1886-1892), not an error.
        let check = check_caller_contract(&facts(Facet::Cell, true, 1, Some(1)));
        assert_eq!(
            check,
            CallerCheck::Exact {
                declared: 1,
                impl_params: 1,
                advisory: true,
            }
        );
        assert_eq!(expected_arity(&check, AritySide::Implementation), Some(1));
    }

    #[test]
    fn base_and_client_exact_no_advisory() {
        // The advisory only applies to cell-section exposed; base/client implementations = declared arity have nothing to say.
        for facet in [Facet::Base, Facet::Client] {
            let check = check_caller_contract(&facts(facet, true, 2, Some(2)));
            assert_eq!(
                check,
                CallerCheck::Exact {
                    declared: 2,
                    impl_params: 2,
                    advisory: false,
                },
                "{facet:?}"
            );
        }
    }

    #[test]
    fn non_cell_exposed_plus_one_never_gets_injection() {
        // base/client section exposed implementation +1: startup silently promotes the flag
        // (entitydef.cpp:1872-1877 checks only isExposed), but the injection condition
        // (method.cpp:83 CELLAPP && isCell) is never satisfied — TypeError at runtime for sure.
        for facet in [Facet::Base, Facet::Client] {
            let check = check_caller_contract(&facts(facet, true, 2, Some(3)));
            assert_eq!(
                check,
                CallerCheck::CountMismatch {
                    declared: 2,
                    impl_params: 3,
                    reason: MismatchReason::CallerNeverInjected,
                },
                "{facet:?}"
            );
            // The error plane no longer produces an "expected count".
            assert_eq!(expected_arity(&check, AritySide::Implementation), None);
        }
    }

    #[test]
    fn non_exposed_plus_one_is_startup_rejected() {
        // Non-exposed implementation +1: the promotion branch requires isExposed
        // (entitydef.cpp:1872-1877), landing in ERROR "parameter is incorrect".
        let check = check_caller_contract(&facts(Facet::Cell, false, 1, Some(2)));
        assert_eq!(
            check,
            CallerCheck::CountMismatch {
                declared: 1,
                impl_params: 2,
                reason: MismatchReason::StartupRejected,
            }
        );
    }

    #[test]
    fn other_arity_drift_is_startup_rejected() {
        // Exposed but implementation +/- other than 0/+1 (two extra/one short) is likewise rejected at startup.
        for delta in [-1i64, 2, -2] {
            let declared = 3usize;
            let params = (declared as i64 + delta) as usize;
            let check = check_caller_contract(&facts(Facet::Cell, true, declared, Some(params)));
            assert_eq!(
                check,
                CallerCheck::CountMismatch {
                    declared,
                    impl_params: params,
                    reason: MismatchReason::StartupRejected,
                },
                "delta={delta}"
            );
        }
    }

    #[test]
    fn unknown_impl_keeps_wire_contract() {
        // Unknown implementation: implementation arity is not judged; the transmission contract stands independently (declared arity stays trustworthy).
        let check = check_caller_contract(&facts(Facet::Cell, true, 4, None));
        assert_eq!(check, CallerCheck::ImplUnknown { declared: 4 });
        assert_eq!(expected_arity(&check, AritySide::Transmission), Some(4));
        assert_eq!(expected_arity(&check, AritySide::Implementation), None);
    }

    #[test]
    fn zero_arg_cell_exposed_without_caller_still_advised() {
        // A zero-parameter cell exposed implementation self() also gets the advisory (parameters irrelevant; only section + exposed matter).
        let check = check_caller_contract(&facts(Facet::Cell, true, 0, Some(0)));
        assert_eq!(
            check,
            CallerCheck::Exact {
                declared: 0,
                impl_params: 0,
                advisory: true,
            }
        );
        assert_eq!(expected_arity(&check, AritySide::Transmission), Some(0));
    }

    #[test]
    fn non_exposed_exact_is_plain_python_dispatch() {
        // Non-exposed with implementation arity = declared arity: plain dispatch, no advisory, no injection.
        let check = check_caller_contract(&facts(Facet::Base, false, 2, Some(2)));
        assert_eq!(
            check,
            CallerCheck::Exact {
                declared: 2,
                impl_params: 2,
                advisory: false,
            }
        );
    }

    #[test]
    fn injected_impl_arity_side_is_only_implementation() {
        // With injection the two sides' arities must differ by one — sharing one number must produce a one-direction false positive (acceptance core).
        let check = check_caller_contract(&facts(Facet::Cell, true, 3, Some(4)));
        let t = expected_arity(&check, AritySide::Transmission);
        let i = expected_arity(&check, AritySide::Implementation);
        assert_eq!(t, Some(3));
        assert_eq!(i, Some(4));
        assert_ne!(t, i);
    }

    #[test]
    fn first_param_name_does_not_gate_classification() {
        // The engine judges by count, not by name: the first param not named callerID still holds, and naming it does not waive the count.
        // (The first-param name is carried along with the verdict, report data only; it does not affect classification.)
        for name in ["callerEntityID", "whatever"] {
            let check = check_caller_contract(&CallerFacts {
                facet: Facet::Cell,
                exposed: true,
                declared_args: 1,
                impl_arity: Some(ImplArity {
                    params: 2,
                    first_param: Some(name.to_string()),
                }),
            });
            assert!(
                matches!(check, CallerCheck::CallerInjected { .. }),
                "name={name}"
            );
        }
    }
}
