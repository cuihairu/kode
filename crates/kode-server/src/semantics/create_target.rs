//! Cell creation target checks (KSEM-CREATE-06).
//!
//! Verification of the create API's space/target EntityCall preconditions, **reporting only statically provable
//! role and type errors** (acceptance red line — no guessing for dynamic targets):
//!
//! - **Target EntityCall role gate (statically provable)**: the arguments to `createCellEntity` must
//!   be a direct CELL-type EntityCall (baseapp/entity.cpp:1452-1461 TypeError
//!   「not is a direct cellEntityCall!」);`createEntityRemotely`/
//!   The arguments to `createEntityRemotelyFromDBID` must be a direct BASE-type (baseapp.cpp
//!   :1073-1080/:2129-2138 TypeError). If the consumer folds a role → a mismatch against the requirement is
//!   `RoleMismatch` is a definite error; if folding fails (role unknown) → `Unknown` is not reported;
//!   Non-EntityCall form → `NotEntityCall` (:1443-1451/:2119-2127);
//!   Missing argument → `MissingArg` (all three API arguments are required);
//! - **space side (not statically provable, recorded not judged)**: cellapp `createEntity`'s
//!   spaceID existence is runtime state (`findSpace(spaceID)==NULL || !isGood()
//!   → TypeError, cellapp.cpp:492-499) — no literal can prove existence,
//!   `RuntimeGate` registered; `createCellEntityInNewSpace(cellappIndex)`:
//!   0 = not forced, non-zero wraps modulo (:2531-2545), **non-int silently falls back to 0**
//!   (PyLong_Check failing keeps 0, not an error), negatives wrap via AsUnsignedLong
//!   — both are hint-level and do not produce a TypeError;
//! - API not found → None — no guessing.
//!
//! All engine sources were line-by-line verified under CREATE-01; this batch re-checks the role gate and the inNewSpace fallback semantics.

use super::create_api::{lookup, ApiSide};

/// EntityCall target role (the consumer folds it from the source: attribute name / construction form).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallRole {
    Base,
    Cell,
    Client,
}

/// The target EntityCall actual-argument form.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EntityCallArg {
    /// EntityCall reference; the role is folded (Some) or unknown (None).
    EntityCall { role: Option<CallRole> },
    /// The fold result is not an EntityCall (Entity reference / scalar etc.).
    NotEntityCall,
    /// A required argument was not passed.
    Absent,
    /// A dynamic expression.
    Dynamic,
}

/// The target EntityCall check conclusion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TargetCheck {
    Ok,
    /// The role does not match the API requirement → engine TypeError (statically provable).
    RoleMismatch {
        expected: CallRole,
        actual: CallRole,
    },
    /// The actual argument is not an EntityCall → engine TypeError "argN is not xxxEntityCall!".
    NotEntityCall,
    /// A missing required argument → engine TypeError (args error).
    MissingArg,
    /// Dynamic target — no guessing (red line: only report statically provable errors).
    Unknown,
}

/// The space-family argument form (spaceID / cellappIndex).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpaceArg {
    /// A literal integer.
    Literal(i64),
    /// A literal non-integer (inNewSpace silently falls back to 0; the cellapp spaceID goes through args
    /// digit-count gate, not judged here).
    NonIntegerLiteral,
    /// A dynamic expression.
    Dynamic,
}

/// The space-family check conclusion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpaceCheck {
    /// Legal (including 0 = not forced; positive = pick the Nth, wrapping modulo when insufficient).
    Ok,
    /// A negative literal: PyLong_AsUnsignedLong wraps it into a huge uint32, behavior undefined
    /// — hint-level, does not produce a TypeError.
    NegativeWraps { value: i64 },
    /// A non-int literal: PyLong_Check fails → keep 0 (not forced), silent fallback
    /// — hint-level, not an error (baseapp.cpp:2539-2542).
    NonIntegerFallsBackToZero,
    /// spaceID existence is runtime state, statically unprovable — record the engine gate, do not judge
    /// (cellapp.cpp:492-499)。
    RuntimeGate { gate: &'static str },
    /// Dynamic — not judged.
    Unknown,
}

/// The required roles of the three target EntityCall APIs; API not found or not a target family → None.
fn expected_role(side: ApiSide, api: &str) -> Option<CallRole> {
    lookup(side, api)?;
    match (side, api) {
        (ApiSide::Base, "createCellEntity") => Some(CallRole::Cell),
        (ApiSide::KBEngineBaseapp, "createEntityRemotely") => Some(CallRole::Base),
        (ApiSide::KBEngineBaseapp, "createEntityRemotelyFromDBID") => Some(CallRole::Base),
        _ => None,
    }
}

/// Verify the target EntityCall actual arguments; API not found / not a target family → None.
pub fn check_call_target(side: ApiSide, api: &str, arg: &EntityCallArg) -> Option<TargetCheck> {
    let expected = expected_role(side, api)?;
    Some(match arg {
        EntityCallArg::EntityCall { role: Some(actual) } => {
            if *actual == expected {
                TargetCheck::Ok
            } else {
                TargetCheck::RoleMismatch {
                    expected,
                    actual: *actual,
                }
            }
        }
        // The role could not be folded — statically unprovable, not reported (red line).
        EntityCallArg::EntityCall { role: None } => TargetCheck::Unknown,
        EntityCallArg::NotEntityCall => TargetCheck::NotEntityCall,
        EntityCallArg::Absent => TargetCheck::MissingArg,
        EntityCallArg::Dynamic => TargetCheck::Unknown,
    })
}

/// Verify the space-family arguments; API not found / not a space family → None.
pub fn check_space_target(side: ApiSide, api: &str, arg: &SpaceArg) -> Option<SpaceCheck> {
    lookup(side, api)?;
    match (side, api) {
        // cellapp local createEntity (spaceID): existence is a runtime state, statically unprovable.
        (ApiSide::KBEngineCellapp, "createEntity") => Some(match arg {
            SpaceArg::Literal(_) => SpaceCheck::RuntimeGate {
                gate: "spaceID 存在性运行时检查(findSpace+isGood,cellapp.cpp:492-499),静态不可证",
            },
            SpaceArg::NonIntegerLiteral | SpaceArg::Dynamic => SpaceCheck::Unknown,
        }),
        (ApiSide::Base, "createCellEntityInNewSpace") => Some(match arg {
            SpaceArg::Literal(v) if *v < 0 => SpaceCheck::NegativeWraps { value: *v },
            SpaceArg::Literal(_) => SpaceCheck::Ok,
            SpaceArg::NonIntegerLiteral => SpaceCheck::NonIntegerFallsBackToZero,
            SpaceArg::Dynamic => SpaceCheck::Unknown,
        }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cell_entity_call_with_cell_role_is_ok() {
        let c = check_call_target(
            ApiSide::Base,
            "createCellEntity",
            &EntityCallArg::EntityCall {
                role: Some(CallRole::Cell),
            },
        )
        .unwrap();
        assert_eq!(c, TargetCheck::Ok);
    }

    #[test]
    fn cell_entity_call_role_mismatch_is_definite() {
        // Engine TypeError "not is a direct cellEntityCall!" (entity.cpp:1452-1461).
        let c = check_call_target(
            ApiSide::Base,
            "createCellEntity",
            &EntityCallArg::EntityCall {
                role: Some(CallRole::Base),
            },
        )
        .unwrap();
        assert_eq!(
            c,
            TargetCheck::RoleMismatch {
                expected: CallRole::Cell,
                actual: CallRole::Base
            }
        );
    }

    #[test]
    fn remotely_apis_require_base_role() {
        let bad = check_call_target(
            ApiSide::KBEngineBaseapp,
            "createEntityRemotely",
            &EntityCallArg::EntityCall {
                role: Some(CallRole::Cell),
            },
        )
        .unwrap();
        assert_eq!(
            bad,
            TargetCheck::RoleMismatch {
                expected: CallRole::Base,
                actual: CallRole::Cell
            }
        );
        let ok = check_call_target(
            ApiSide::KBEngineBaseapp,
            "createEntityRemotelyFromDBID",
            &EntityCallArg::EntityCall {
                role: Some(CallRole::Base),
            },
        )
        .unwrap();
        assert_eq!(ok, TargetCheck::Ok);
    }

    #[test]
    fn unresolved_role_never_mismatches() {
        // Acceptance red line: only report statically provable errors — do not report when the role cannot be folded.
        let c = check_call_target(
            ApiSide::Base,
            "createCellEntity",
            &EntityCallArg::EntityCall { role: None },
        )
        .unwrap();
        assert_eq!(c, TargetCheck::Unknown);
    }

    #[test]
    fn not_entity_call_is_definite_type_error() {
        let c = check_call_target(
            ApiSide::Base,
            "createCellEntity",
            &EntityCallArg::NotEntityCall,
        )
        .unwrap();
        assert_eq!(c, TargetCheck::NotEntityCall);
    }

    #[test]
    fn absent_mandatory_arg_is_definite() {
        let c =
            check_call_target(ApiSide::Base, "createCellEntity", &EntityCallArg::Absent).unwrap();
        assert_eq!(c, TargetCheck::MissingArg);
        let c = check_call_target(
            ApiSide::KBEngineBaseapp,
            "createEntityRemotely",
            &EntityCallArg::Absent,
        )
        .unwrap();
        assert_eq!(c, TargetCheck::MissingArg);
    }

    #[test]
    fn dynamic_target_not_judged() {
        let c =
            check_call_target(ApiSide::Base, "createCellEntity", &EntityCallArg::Dynamic).unwrap();
        assert_eq!(c, TargetCheck::Unknown);
    }

    #[test]
    fn call_target_unknown_api_is_none() {
        assert!(
            check_call_target(ApiSide::Base, "createCellEntity", &EntityCallArg::Dynamic).is_some()
        );
        // Not an EntityCall family → None, no guessing.
        assert!(check_call_target(
            ApiSide::KBEngineBaseapp,
            "createEntityAnywhere",
            &EntityCallArg::Dynamic,
        )
        .is_none());
        assert!(check_call_target(
            ApiSide::Base,
            "createEntityMagically",
            &EntityCallArg::Dynamic
        )
        .is_none());
    }

    #[test]
    fn space_id_is_runtime_gate_never_static() {
        // spaceID existence is runtime state; no literal can prove it — record, do not judge.
        for v in [1, -1, 999999] {
            let c = check_space_target(
                ApiSide::KBEngineCellapp,
                "createEntity",
                &SpaceArg::Literal(v),
            )
            .unwrap();
            assert!(matches!(c, SpaceCheck::RuntimeGate { .. }), "{v}");
        }
        let c = check_space_target(ApiSide::KBEngineCellapp, "createEntity", &SpaceArg::Dynamic)
            .unwrap();
        assert_eq!(c, SpaceCheck::Unknown);
    }

    #[test]
    fn cellapp_index_zero_and_positive_are_ok() {
        // 0 = not forced; positive = pick the Nth, wrapping modulo when insufficient (baseapp.cpp:2531-2545).
        for v in [0, 1, 4] {
            let c = check_space_target(
                ApiSide::Base,
                "createCellEntityInNewSpace",
                &SpaceArg::Literal(v),
            )
            .unwrap();
            assert_eq!(c, SpaceCheck::Ok, "{v}");
        }
    }

    #[test]
    fn negative_index_wraps_advisory() {
        let c = check_space_target(
            ApiSide::Base,
            "createCellEntityInNewSpace",
            &SpaceArg::Literal(-1),
        )
        .unwrap();
        assert_eq!(c, SpaceCheck::NegativeWraps { value: -1 });
    }

    #[test]
    fn non_integer_index_silently_falls_back_to_zero() {
        // Non-int silently falls back to 0 (baseapp.cpp:2539-2542), hint-level, not an error.
        let c = check_space_target(
            ApiSide::Base,
            "createCellEntityInNewSpace",
            &SpaceArg::NonIntegerLiteral,
        )
        .unwrap();
        assert_eq!(c, SpaceCheck::NonIntegerFallsBackToZero);
    }

    #[test]
    fn space_target_unknown_api_is_none() {
        assert!(
            check_space_target(ApiSide::Base, "createCellEntity", &SpaceArg::Literal(0)).is_none()
        );
        assert!(check_space_target(
            ApiSide::KBEngineCellapp,
            "createEntityMagically",
            &SpaceArg::Literal(0)
        )
        .is_none());
    }

    #[test]
    fn unknown_role_never_mismatches_across_apis() {
        // Structural check: role=None can never produce a RoleMismatch on any target API.
        for (side, api) in [
            (ApiSide::Base, "createCellEntity"),
            (ApiSide::KBEngineBaseapp, "createEntityRemotely"),
            (ApiSide::KBEngineBaseapp, "createEntityRemotelyFromDBID"),
        ] {
            let c =
                check_call_target(side, api, &EntityCallArg::EntityCall { role: None }).unwrap();
            assert_ne!(
                c,
                TargetCheck::RoleMismatch {
                    expected: CallRole::Base,
                    actual: CallRole::Base
                }
            );
            assert!(matches!(c, TargetCheck::Unknown), "{api}");
        }
    }
}
