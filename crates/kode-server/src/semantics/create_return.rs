//! Derivation of create-API return values (KSEM-CREATE-03).
//!
//! A create API's return value is typed per concrete API (CREATE-01 contract-table driven, the two faces never drift):
//!
//! - **Synchronous entity return** covers only two local APIs (baseapp/cellapp's `createEntity`):
//!   the call expression evaluates to the local entity object, with the class name taken from the entityType literal argument
//!   (`SemType::Entity(class name)`); a dynamic entity name -> `Unknown` (the entity reference stands,
//!   the class is unknown, never fabricated);
//! - **Async APIs** (the anywhere/remotely/FromDBID families / the createCellEntity family):
//!   the call expression evaluates to None — **never treated as returning a local object** (acceptance red line); entity
//!   value travels through the callback delivery face (`delivery_type_of`): anywhere/remotely single argument =
//!   entity object or BASE EntityCall handle (statically non-directed -> a union, never picking one);
//!   the FromDBID family's three arguments = entity|None + dbid + wasActive; the createCellEntity family
//!   has no callback argument and surfaces through `onGetCell`;
//! - API not found (side+name not in the contract table) -> None — never guessed.
//!
//! Engine provenance: the synchronous face baseapp.cpp:977-980 / cellapp.cpp:517-530 returns the
//! entity object directly (failure raises, not None); the async face's S_Return returns None
//! (baseapp.cpp:1024/:1084/:1206 etc.); anywhere callbacks have two branches entity/handle
//! (baseapp.cpp:2798-2859); FromDBID three args "OKi" (baseapp.cpp:1375).

use super::create_api::{contracts, lookup, ApiSide, CallbackShape, SyncReturn};
use super::types::SemType;

/// The evaluation shape of a create-API call expression.
#[derive(Debug, Clone, PartialEq)]
pub enum CallValue {
    /// Synchronous local-entity return; carries the entity class type (literal name -> Entity(class name),
    /// dynamic name -> Unknown with a cause).
    LocalEntity(SemType),
    /// Async API: the call expression evaluates to None — consumers must not do entity operations on it.
    AsyncNone,
}

/// Callback delivery shape (the entity-value entry for async APIs).
#[derive(Debug, Clone, PartialEq)]
pub enum Delivery {
    /// The contract has no callback argument.
    NoCallback,
    /// Surfaces through Base's argument-less `onGetCell()` callback.
    OnGetCell,
    /// Single argument: created on this app = entity object; cross-app = BASE EntityCall handle
    /// (statically non-directed -> a two-state union, consumers never pick one).
    EntityOrMailbox { entity: SemType, mailbox: SemType },
    /// Three arguments: entity reference|None, dbid (integer), wasActive (0/1 integer).
    RefDbidWasActive {
        /// Lookup failure is None -> Nullable wrapping the entity type; entity materialization failure is silent (not in this type).
        entity: SemType,
        dbid: SemType,
        was_active: SemType,
    },
}

/// Return-value shape of a create-API call expression; API not found (side+name not in the table) -> None.
pub fn call_value_of(
    side: ApiSide,
    api: &str,
    entity_type_literal: Option<&str>,
) -> Option<CallValue> {
    let contract = lookup(side, api)?;
    match contract.sync_return {
        SyncReturn::EntityDirect => {
            let ty = match entity_type_literal {
                Some(name) => SemType::Entity(name.to_string()),
                None => SemType::Unknown("本地实体引用成立,但实体名为动态形态,类未知".to_string()),
            };
            Some(CallValue::LocalEntity(ty))
        }
        SyncReturn::NoneAsync => Some(CallValue::AsyncNone),
    }
}

/// The callback delivery face for async APIs; API not found -> None.
pub fn delivery_type_of(
    side: ApiSide,
    api: &str,
    entity_type_literal: Option<&str>,
) -> Option<Delivery> {
    let contract = lookup(side, api)?;
    let entity_ty = || match entity_type_literal {
        Some(name) => SemType::Entity(name.to_string()),
        None => SemType::Unknown("实体名动态,交付实体类未知".to_string()),
    };
    Some(match contract.callback {
        CallbackShape::None => Delivery::NoCallback,
        CallbackShape::OnGetCellNoArgs => Delivery::OnGetCell,
        CallbackShape::OneArgEntityOrMailbox => Delivery::EntityOrMailbox {
            entity: entity_ty(),
            mailbox: SemType::Builtin("ENTITYCALL".to_string()),
        },
        CallbackShape::ThreeArgRefDbidWasActive => Delivery::RefDbidWasActive {
            entity: SemType::Nullable(Box::new(entity_ty())),
            dbid: SemType::Builtin("DBID".to_string()),
            was_active: SemType::Builtin("UINT8".to_string()),
        },
    })
}

/// Whole-table consistency check (for tests/audits): an API that synchronously returns an entity must be in the Local family,
/// and an async API must never produce LocalEntity — the structural defense line for
/// "never treat every create API as returning a local object".
pub fn audit_sync_local_only() -> Result<(), String> {
    for c in contracts() {
        match c.sync_return {
            SyncReturn::EntityDirect if c.kind != super::create_api::CreateKind::Local => {
                return Err(format!("{} 非本地创建却同步返实体", c.name));
            }
            SyncReturn::NoneAsync => {}
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn baseapp_local_create_returns_local_entity_with_literal_class() {
        let v = call_value_of(ApiSide::KBEngineBaseapp, "createEntity", Some("Avatar")).unwrap();
        assert_eq!(
            v,
            CallValue::LocalEntity(SemType::Entity("Avatar".to_string()))
        );
    }

    #[test]
    fn dynamic_entity_name_keeps_unknown_not_fake_class() {
        let v = call_value_of(ApiSide::KBEngineBaseapp, "createEntity", None).unwrap();
        assert!(matches!(v, CallValue::LocalEntity(SemType::Unknown(_))));
    }

    #[test]
    fn cellapp_local_create_returns_local_entity() {
        let v =
            call_value_of(ApiSide::KBEngineCellapp, "createEntity", Some("SpawnPoint")).unwrap();
        assert_eq!(
            v,
            CallValue::LocalEntity(SemType::Entity("SpawnPoint".to_string()))
        );
    }

    #[test]
    fn async_apis_never_return_local_object() {
        // Acceptance red line: all seven async APIs return nothing and are never treated as local objects.
        for (side, api) in [
            (ApiSide::KBEngineBaseapp, "createEntityAnywhere"),
            (ApiSide::KBEngineBaseapp, "createEntityRemotely"),
            (ApiSide::KBEngineBaseapp, "createEntityFromDBID"),
            (ApiSide::KBEngineBaseapp, "createEntityAnywhereFromDBID"),
            (ApiSide::KBEngineBaseapp, "createEntityRemotelyFromDBID"),
            (ApiSide::Base, "createCellEntity"),
            (ApiSide::Base, "createCellEntityInNewSpace"),
        ] {
            assert_eq!(
                call_value_of(side, api, Some("Avatar")),
                Some(CallValue::AsyncNone),
                "{api}"
            );
        }
    }

    #[test]
    fn unknown_api_is_none_not_guessed() {
        assert!(call_value_of(ApiSide::KBEngineBaseapp, "createEntityMagically", None).is_none());
        assert!(call_value_of(ApiSide::Base, "createEntity", None).is_none());
        assert!(call_value_of(ApiSide::KBEngineCellapp, "createEntityAnywhere", None).is_none());
    }

    #[test]
    fn anywhere_delivery_is_entity_or_mailbox_union() {
        let d = delivery_type_of(
            ApiSide::KBEngineBaseapp,
            "createEntityAnywhere",
            Some("Avatar"),
        )
        .unwrap();
        assert_eq!(
            d,
            Delivery::EntityOrMailbox {
                entity: SemType::Entity("Avatar".to_string()),
                mailbox: SemType::Builtin("ENTITYCALL".to_string()),
            }
        );
    }

    #[test]
    fn from_dbid_delivery_is_nullable_triple() {
        for api in [
            "createEntityFromDBID",
            "createEntityAnywhereFromDBID",
            "createEntityRemotelyFromDBID",
        ] {
            let d = delivery_type_of(ApiSide::KBEngineBaseapp, api, None).unwrap();
            match d {
                Delivery::RefDbidWasActive { entity, .. } => {
                    // Lookup failure is None -> Nullable wrapping the entity type.
                    assert!(
                        matches!(entity, SemType::Nullable(inner)
                        if matches!(&*inner, SemType::Unknown(_))),
                        "{api}"
                    );
                }
                other => panic!("{api} 交付面错: {other:?}"),
            }
        }
    }

    #[test]
    fn cell_entity_delivery_is_on_get_cell() {
        for api in ["createCellEntity", "createCellEntityInNewSpace"] {
            assert_eq!(
                delivery_type_of(ApiSide::Base, api, None),
                Some(Delivery::OnGetCell),
                "{api}"
            );
        }
    }

    #[test]
    fn local_creates_have_no_callback_delivery() {
        for (side, api) in [
            (ApiSide::KBEngineBaseapp, "createEntity"),
            (ApiSide::KBEngineCellapp, "createEntity"),
        ] {
            assert_eq!(
                delivery_type_of(side, api, None),
                Some(Delivery::NoCallback),
                "{api}"
            );
        }
    }

    #[test]
    fn delivery_unknown_api_is_none() {
        assert!(delivery_type_of(ApiSide::KBEngineCellapp, "createCellEntity", None).is_none());
    }

    #[test]
    fn audit_holds_on_registry() {
        audit_sync_local_only().expect("契约表自洽");
    }
}
