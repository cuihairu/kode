//! Async callback binding for creation APIs (KSEM-CREATE-04).
//!
//! callback argument binding for async creation APIs (the CREATE-01 contract): propagate the parameter identity of an "explicit callback"
//! out from the contract shape (one param = entity|handle union; three params = entity|None +
//! dbid+wasActive); failure value faces are registered per family (FromDBID regular failure = first param None,
//! AnywhereFromDbid id allocation failure = single param False, materialization failure = no notification -- the notification
//! never closes all three states; verified in CREATE-01).
//!
//! - **Resolvable callback** (bound method `self.onCreated` / module function; the consumer
//!   resolves the target name + parameter list and passes them in): parameter count matches the contract → `Bound` with per-parameter types;
//!   no match → `ArityMismatch` (engine TypeError / silent, per the guards);
//! - **Dynamic callback** (variable/getattr/lambda/arbitrary expression): `Unresolved` --
//!   **no guessing** (acceptance red line);
//! - **Not provided** (optional callback omitted): `NotProvided` -- legal, the result has no notification face;
//! - **Contract has no callback slot** (local createEntity / the cell family passed a callable):
//!   `NoCallbackSlot` -- the engine does not accept this parameter; the misplaced argument falls to the CREATE-01 arity gate;
//!   cell-family success surfacing goes through Base's zero-arg `onGetCell()` callback →
//!   `DeliveredViaOnGetCell` (no parameter identity to propagate);
//! - API not found → None -- no guessing.
//!
//! Engine provenance (carried over from CREATE-01 line-by-line verification): anywhere one-param both branches baseapp.cpp:
//! 2798-2859; three-param "OKi" baseapp.cpp:1375; id allocation failure single-param False
//! baseapp.cpp:1678-1690; materialization failure no notification baseapp.cpp:1428-1436;
//! onGetCell surfacing baseapp/entity.cpp:1032.

use super::create_api::{lookup, ApiSide, CallbackShape};
use super::types::SemType;

/// Shape of the callback argument (the consumer folds it from the call-site AST and passes it in).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallbackArg {
    /// Resolvable callback (bound method / module function): target name + parameter list
    /// (the parameter list is resolved by the consumer from the target def; the library surface holds no AST).
    Resolvable { target: String, params: Vec<String> },
    /// Dynamic shape (variable/getattr/lambda/arbitrary expression) -- no guessing.
    Dynamic,
    /// Optional callback parameter not provided.
    Absent,
}

/// Failure notification shapes (registered per family; the notification never closes all three states, carried over from CREATE-01).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureNotice {
    /// FromDBID family regular failure (DB lookup finds nothing): the three-param callback gets None as its first param.
    FirstArgNone,
    /// AnywhereFromDbid id allocation failure: the callback becomes **single-param False**
    /// (baseapp.cpp:1678-1690) -- a different shape from the regular three params; consumers triage by position.
    SingleArgFalse,
    /// Materialization failure: the callback **does not fire** (baseapp.cpp:1428-1436) -- not closed.
    NotNotified,
}

/// Callback binding verdict.
#[derive(Debug, Clone, PartialEq)]
pub enum BindCheck {
    /// Binding holds: target name + per-parameter (param name → type) + failure notification face.
    /// One-param type = entity|ENTITYCALL union (same app = entity, cross app = handle; statically
    /// neither is pinned nor picked arbitrarily); three-param type = Nullable(entity), DBID, UINT8.
    Bound {
        target: String,
        params: Vec<(String, SemType)>,
        failure_notices: Vec<FailureNotice>,
    },
    /// Parameter count does not match the contract (engine TypeError or silent; belongs to the CREATE-01 guards).
    ArityMismatch {
        target: String,
        expected: usize,
        actual: usize,
    },
    /// Dynamic callback -- stays unknown, no guessing.
    Unresolved { reason: String },
    /// Optional callback not provided -- legal default; the result has no notification face.
    NotProvided,
    /// This API's contract has no callback slot (even if passed, the engine does not accept it).
    NoCallbackSlot,
    /// Cell family: the passing face has no callback parameter; success surfacing goes through Base's zero-arg
    /// `onGetCell()` callback -- no parameter identity to propagate.
    DeliveredViaOnGetCell,
}

/// Binds the callback argument to the contract; API not found (side+name not in the tables) → None.
pub fn bind_callback(
    side: ApiSide,
    api: &str,
    entity_type_literal: Option<&str>,
    arg: &CallbackArg,
) -> Option<BindCheck> {
    let contract = lookup(side, api)?;
    let entity_ty = || match entity_type_literal {
        Some(name) => SemType::Entity(name.to_string()),
        None => SemType::Unknown("实体名动态,交付实体类未知".to_string()),
    };
    Some(match contract.callback {
        // contract has no callback slot: local createEntity (synchronous return) and the cell family.
        CallbackShape::None => BindCheck::NoCallbackSlot,
        CallbackShape::OnGetCellNoArgs => match arg {
            // no callable passed = the normal state (the cell family has no callback slot anyway; surfacing goes through onGetCell).
            CallbackArg::Absent => BindCheck::DeliveredViaOnGetCell,
            _ => BindCheck::NoCallbackSlot,
        },
        CallbackShape::OneArgEntityOrMailbox => match arg {
            CallbackArg::Absent => BindCheck::NotProvided,
            CallbackArg::Dynamic => BindCheck::Unresolved {
                reason: "回调实参为动态形态(变量/getattr/lambda),目标不可解析".to_string(),
            },
            CallbackArg::Resolvable { target, params } => {
                if params.len() != 1 {
                    return Some(BindCheck::ArityMismatch {
                        target: target.clone(),
                        expected: 1,
                        actual: params.len(),
                    });
                }
                BindCheck::Bound {
                    target: target.clone(),
                    params: vec![(
                        params[0].clone(),
                        SemType::Union(vec![
                            entity_ty(),
                            SemType::Builtin("ENTITYCALL".to_string()),
                        ]),
                    )],
                    failure_notices: vec![],
                }
            }
        },
        CallbackShape::ThreeArgRefDbidWasActive => match arg {
            CallbackArg::Absent => BindCheck::NotProvided,
            CallbackArg::Dynamic => BindCheck::Unresolved {
                reason: "回调实参为动态形态(变量/getattr/lambda),目标不可解析".to_string(),
            },
            CallbackArg::Resolvable { target, params } => {
                if params.len() != 3 {
                    return Some(BindCheck::ArityMismatch {
                        target: target.clone(),
                        expected: 3,
                        actual: params.len(),
                    });
                }
                // failure faces: DB lookup failure = first param None; materialization failure does not fire;
                // AnywhereFromDbid id allocation failure additionally becomes single-param False.
                let mut notices = vec![FailureNotice::FirstArgNone, FailureNotice::NotNotified];
                if contract.name == "createEntityAnywhereFromDBID" {
                    notices.push(FailureNotice::SingleArgFalse);
                }
                BindCheck::Bound {
                    target: target.clone(),
                    params: vec![
                        (params[0].clone(), SemType::Nullable(Box::new(entity_ty()))),
                        (params[1].clone(), SemType::Builtin("DBID".to_string())),
                        (params[2].clone(), SemType::Builtin("UINT8".to_string())),
                    ],
                    failure_notices: notices,
                }
            }
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resolvable(name: &str, n: usize) -> CallbackArg {
        CallbackArg::Resolvable {
            target: name.to_string(),
            params: (0..n).map(|i| format!("p{i}")).collect(),
        }
    }

    #[test]
    fn anywhere_bound_method_single_param_gets_union() {
        let b = bind_callback(
            ApiSide::KBEngineBaseapp,
            "createEntityAnywhere",
            Some("Avatar"),
            &resolvable("self.onCreated", 1),
        )
        .unwrap();
        match b {
            BindCheck::Bound {
                target,
                params,
                failure_notices,
            } => {
                assert_eq!(target, "self.onCreated");
                assert_eq!(failure_notices, vec![]);
                assert_eq!(
                    params[0].1,
                    SemType::Union(vec![
                        SemType::Entity("Avatar".to_string()),
                        SemType::Builtin("ENTITYCALL".to_string()),
                    ])
                );
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn dynamic_entity_name_propagates_unknown_in_union() {
        let b = bind_callback(
            ApiSide::KBEngineBaseapp,
            "createEntityAnywhere",
            None,
            &resolvable("on_created", 1),
        )
        .unwrap();
        match b {
            BindCheck::Bound { params, .. } => assert!(matches!(
                &params[0].1,
                SemType::Union(items)
                    if matches!(&items[0], SemType::Unknown(_))
            )),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn dynamic_callback_never_binds() {
        // Acceptance red line: dynamic callbacks are not guessed; never produce Bound.
        for api in [
            "createEntityAnywhere",
            "createEntityRemotely",
            "createEntityFromDBID",
        ] {
            let b = bind_callback(
                ApiSide::KBEngineBaseapp,
                api,
                Some("Avatar"),
                &CallbackArg::Dynamic,
            )
            .unwrap();
            assert!(matches!(b, BindCheck::Unresolved { .. }), "{api}");
        }
    }

    #[test]
    fn absent_callback_is_legal_default() {
        let b = bind_callback(
            ApiSide::KBEngineBaseapp,
            "createEntityAnywhere",
            None,
            &CallbackArg::Absent,
        )
        .unwrap();
        assert_eq!(b, BindCheck::NotProvided);
    }

    #[test]
    fn from_dbid_triple_binds_nullable_dbid_uint8_with_failure_notices() {
        let b = bind_callback(
            ApiSide::KBEngineBaseapp,
            "createEntityFromDBID",
            Some("Avatar"),
            &resolvable("self.onLoaded", 3),
        )
        .unwrap();
        match b {
            BindCheck::Bound {
                params,
                failure_notices,
                ..
            } => {
                assert!(matches!(&params[0].1, SemType::Nullable(_)));
                assert_eq!(params[1].1, SemType::Builtin("DBID".to_string()));
                assert_eq!(params[2].1, SemType::Builtin("UINT8".to_string()));
                assert_eq!(
                    failure_notices,
                    vec![FailureNotice::FirstArgNone, FailureNotice::NotNotified]
                );
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn anywhere_from_dbid_adds_single_arg_false_notice() {
        let b = bind_callback(
            ApiSide::KBEngineBaseapp,
            "createEntityAnywhereFromDBID",
            None,
            &resolvable("onLoaded", 3),
        )
        .unwrap();
        match b {
            BindCheck::Bound {
                failure_notices, ..
            } => assert_eq!(
                failure_notices,
                vec![
                    FailureNotice::FirstArgNone,
                    FailureNotice::NotNotified,
                    FailureNotice::SingleArgFalse,
                ]
            ),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn arity_mismatch_on_wrong_param_counts() {
        // Three-param contract receiving a one-param callback.
        let b = bind_callback(
            ApiSide::KBEngineBaseapp,
            "createEntityFromDBID",
            None,
            &resolvable("cb", 1),
        )
        .unwrap();
        assert_eq!(
            b,
            BindCheck::ArityMismatch {
                target: "cb".to_string(),
                expected: 3,
                actual: 1
            }
        );
        // One-param contract receiving a three-param callback.
        let b = bind_callback(
            ApiSide::KBEngineBaseapp,
            "createEntityRemotely",
            None,
            &resolvable("cb", 3),
        )
        .unwrap();
        assert_eq!(
            b,
            BindCheck::ArityMismatch {
                target: "cb".to_string(),
                expected: 1,
                actual: 3
            }
        );
    }

    #[test]
    fn local_creates_have_no_callback_slot() {
        // Local createEntity returns synchronously; the contract has no callback slot; the engine ignores one if passed.
        for (side, api) in [
            (ApiSide::KBEngineBaseapp, "createEntity"),
            (ApiSide::KBEngineCellapp, "createEntity"),
        ] {
            let b = bind_callback(side, api, Some("Avatar"), &resolvable("cb", 1)).unwrap();
            assert_eq!(b, BindCheck::NoCallbackSlot, "{api}");
        }
    }

    #[test]
    fn cell_family_absent_delivers_via_on_get_cell() {
        for api in ["createCellEntity", "createCellEntityInNewSpace"] {
            let b = bind_callback(ApiSide::Base, api, None, &CallbackArg::Absent).unwrap();
            assert_eq!(b, BindCheck::DeliveredViaOnGetCell, "{api}");
            // Passing a callable still yields NoCallbackSlot (the engine does not take it).
            let b = bind_callback(ApiSide::Base, api, None, &resolvable("cb", 0)).unwrap();
            assert_eq!(b, BindCheck::NoCallbackSlot, "{api}");
        }
    }

    #[test]
    fn unknown_api_is_none_not_guessed() {
        assert!(bind_callback(
            ApiSide::KBEngineBaseapp,
            "createEntityMagically",
            None,
            &resolvable("cb", 1)
        )
        .is_none());
        assert!(bind_callback(
            ApiSide::Base,
            "createEntityAnywhere",
            None,
            &CallbackArg::Absent
        )
        .is_none());
    }

    #[test]
    fn bound_only_from_resolvable() {
        // Structural check: the Dynamic/Absent forms produce no Bound on any API.
        for c in super::super::create_api::contracts() {
            for arg in [CallbackArg::Dynamic, CallbackArg::Absent] {
                if let Some(BindCheck::Bound { .. }) =
                    bind_callback(c.side, c.name, Some("Avatar"), &arg)
                {
                    panic!("{} 上 {arg:?} 产出了 Bound", c.name);
                }
            }
        }
    }
}
