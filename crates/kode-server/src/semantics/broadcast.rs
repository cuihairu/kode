//! Broadcast call semantics registration (KSEM-RPC-08).
//!
//! The engine's broadcast receiver surfaces are the two property objects `allClients` / `otherClients`
//! (cellapp/entity.cpp:76-77 SCRIPT_GET_DECLARE, **cellapp process only**;
//! baseapp/entity.cpp:36-41 has no such getter, nor does client_lib) — implemented
//! by the single `AllClients` type carrying the `otherClients_` flag for the two states
//! (cellapp/entity.cpp:118-119:allClients=…,false / otherClients=…,true)。
//!
//! Receiver sets (verified line by line against clients_remote_entity_method.cpp::callmethod):
//! - `allClients.m()`: **sends to its own client first** (:101-108, requires pWitness &&
//!   clientEntityCall), then broadcasts to each observer entity's client (:117-138 loop,
//!   requiring peer pWitness/not destroyed/has clientEntityCall/channel/`entityInView`);
//! - `otherClients.m()`: skips itself, **observers' clients only** (:97-99 with zero observers
//!   it returns directly) — may have zero receivers;
//! - both are **one call reaching N clients** (onRemoteMethodCall / alias-optimized variant),
//!   distinct from `self.client.m()` (single receiver, own client only): three different receiver classes,
//!   never model a broadcast as a single client.
//!
//! Method lookup only searches the **client section** (`findClientMethodDescription`,
//! all_clients.cpp:81/:167); component broadcast `allClients.<component>.m()` is resolved by
//! `AllClientsComponent` searching the **component's own def module** client section and passing through
//! the otherClients flag (all_clients.cpp:60-95). A property name missing the client section
//! falls back to the plain property arm (same family as RPC-04; no hard error at property access).
//! Non-cellapp process context: the entity lacks this property -> AttributeError; forwarding a component path to
//! the host entity's `allClients` is also AttributeError (entity_component.cpp:1664-1670).
//!
//! Call-site argument count: client section methods have `isCell()`=false and checkArgs offset=0
//! (method.cpp:83) -> broadcast call arguments always follow the def declaration positions, no caller injection.

use super::refs::ScriptFace;
use super::snapshot::{EntitySnapshot, MethodView};

/// Broadcast property names (the actual engine API; no other names accepted).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BroadcastAttr {
    /// `allClients`: own client + all observer clients.
    AllClients,
    /// `otherClients`: observer clients only, excluding itself; may have zero receivers.
    OtherClients,
}

/// Receiver sets (registered after verifying each engine send surface item by item; never merged into "some client").
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecipientSet {
    /// Single receiver: the `self.client.m()` family — only the entity's own client
    /// (this module does not produce that state; listed for comparison; single-receiver surfaces belong to RPC-04/RPC-05 reference resolution).
    OwnClient,
    /// Multi receiver: own client (if any) + every observer's client (allClients).
    OwnPlusWitnesses,
    /// Multi receiver: observers' clients only, excluding itself; may have zero receivers (otherClients).
    WitnessesOnly,
}

/// Broadcast check verdict.
#[derive(Debug, Clone, PartialEq)]
pub enum BroadcastCheck {
    /// Broadcast holds: the method hits the client section of the corresponding def module; receivers split into sets by property name.
    Delivered {
        /// allClients → OwnPlusWitnesses;otherClients → WitnessesOnly。
        recipients: RecipientSet,
        /// Some(component name) for component broadcasts — the lookup surface is the component's own def module.
        component: Option<String>,
        /// The declaration hit in the client section (usually one; interface merges list every candidate, none picked arbitrarily).
        targets: Vec<MethodView>,
    },
    /// Name not in the client section: the engine falls back to the plain property arm at property access
    /// (tail of all_clients.cpp onScriptGetAttribute); it is not a broadcast call;
    /// whether to error is up to the consumer (same discipline as RPC-04 local dispatch).
    NotBroadcastTarget { component: Option<String> },
    /// Non-cellapp process context: baseapp/client process entities have no allClients/otherClients
    /// property (runtime AttributeError; component path forwarding to the host errors the same way).
    UnavailableOnProcess { caller_face: ScriptFace },
    /// Declaration not ready yet (entity snapshot missing/component snapshot missing) — not judged a definitive absence.
    NotReady { reason: String },
}

/// Checks one broadcast call (the `self.allClients[.<component>].<method>(...)` shape).
///
/// Decision order: process availability (structural, decided first) -> declaration readiness -> client section lookup -> triage.
/// Lookup surface: no component = the host entity snapshot's client section; with a component = the **component's own snapshot**
/// client section (a same-name hit in the host snapshot does not participate, preventing cross-module same-name misbinding).
pub fn check_broadcast(
    caller_face: ScriptFace,
    receiver: BroadcastAttr,
    component: Option<&str>,
    method: &str,
    owner_snapshot: Option<&EntitySnapshot>,
    component_snapshot: Option<&EntitySnapshot>,
) -> BroadcastCheck {
    // Broadcast properties exist only in the cellapp process (cellapp/entity.cpp:76-77;
    // baseapp/client sides have no getter -> AttributeError).
    if caller_face != ScriptFace::Cell {
        return BroadcastCheck::UnavailableOnProcess { caller_face };
    }

    // Receiver sets are registered item by item by property name; the two states differ and are never merged.
    let recipients = match receiver {
        BroadcastAttr::AllClients => RecipientSet::OwnPlusWitnesses,
        BroadcastAttr::OtherClients => RecipientSet::WitnessesOnly,
    };

    // Component broadcast searches the component's own def module (all_clients.cpp:60-95); no component searches the host.
    let (snapshot, is_component) = match component {
        Some(name) => match component_snapshot {
            Some(snap) => (Some(snap), Some(name.to_string())),
            None => (None, Some(name.to_string())),
        },
        None => (owner_snapshot, None),
    };

    let Some(snapshot) = snapshot else {
        return BroadcastCheck::NotReady {
            reason: match is_component {
                Some(name) => format!("组件 {name} 的 def 快照缺失"),
                None => "实体 def 快照缺失".to_string(),
            },
        };
    };

    // Only the client section is searched (findClientMethodDescription, all_clients.cpp:81/:167);
    // same-name base/cell sections do not participate.
    let targets: Vec<MethodView> = snapshot
        .client_methods
        .iter()
        .filter(|m| m.name == method)
        .cloned()
        .collect();

    if targets.is_empty() {
        return BroadcastCheck::NotBroadcastTarget {
            component: is_component,
        };
    }

    BroadcastCheck::Delivered {
        recipients,
        component: is_component,
        targets,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::semantics::id::Facet;

    fn view(name: &str, facet: Facet) -> MethodView {
        MethodView {
            name: name.to_string(),
            facet,
            args: vec![],
            exposed: false,
            file: "test.entities".to_string(),
            line: Some(1),
            from: "Avatar".to_string(),
        }
    }

    fn snapshot_with_client(methods: &[&str]) -> EntitySnapshot {
        let mut snap = EntitySnapshot::default();
        for m in methods {
            snap.client_methods.push(view(m, Facet::Client));
        }
        // Decoy: the same name lands in the base/cell sections; the client section lookup must ignore it.
        snap.base_methods.push(view("hit", Facet::Base));
        snap.cell_methods.push(view("hit", Facet::Cell));
        snap
    }

    #[test]
    fn all_clients_on_cell_reaches_own_plus_witnesses() {
        let snap = snapshot_with_client(&["hit"]);
        let check = check_broadcast(
            ScriptFace::Cell,
            BroadcastAttr::AllClients,
            None,
            "hit",
            Some(&snap),
            None,
        );
        assert_eq!(
            check,
            BroadcastCheck::Delivered {
                recipients: RecipientSet::OwnPlusWitnesses,
                component: None,
                targets: vec![view("hit", Facet::Client)],
            }
        );
    }

    #[test]
    fn other_clients_excludes_own_client() {
        // otherClients only reaches observer clients, excluding itself; may have zero receivers.
        let snap = snapshot_with_client(&["hit"]);
        let check = check_broadcast(
            ScriptFace::Cell,
            BroadcastAttr::OtherClients,
            None,
            "hit",
            Some(&snap),
            None,
        );
        assert!(matches!(
            check,
            BroadcastCheck::Delivered {
                recipients: RecipientSet::WitnessesOnly,
                ..
            }
        ));
    }

    #[test]
    fn broadcast_is_never_drawn_as_single_client() {
        // Acceptance red line: both broadcast receiver surfaces differ in class from "single client".
        let snap = snapshot_with_client(&["hit"]);
        for attr in [BroadcastAttr::AllClients, BroadcastAttr::OtherClients] {
            let check = check_broadcast(ScriptFace::Cell, attr, None, "hit", Some(&snap), None);
            match check {
                BroadcastCheck::Delivered { recipients, .. } => {
                    assert_ne!(recipients, RecipientSet::OwnClient, "{attr:?}");
                }
                other => panic!("{attr:?} → {other:?}"),
            }
        }
        // and allClients differs from otherClients.
        let a = check_broadcast(
            ScriptFace::Cell,
            BroadcastAttr::AllClients,
            None,
            "hit",
            Some(&snap),
            None,
        );
        let b = check_broadcast(
            ScriptFace::Cell,
            BroadcastAttr::OtherClients,
            None,
            "hit",
            Some(&snap),
            None,
        );
        assert_ne!(a, b);
    }

    #[test]
    fn baseapp_and_client_faces_have_no_broadcast_attrs() {
        // Non-cellapp processes lack this property (runtime AttributeError) — structural check first,
        // and missing snapshots do not mask this verdict.
        let check = check_broadcast(
            ScriptFace::Base,
            BroadcastAttr::AllClients,
            None,
            "hit",
            None,
            None,
        );
        assert_eq!(
            check,
            BroadcastCheck::UnavailableOnProcess {
                caller_face: ScriptFace::Base,
            }
        );
        let check = check_broadcast(
            ScriptFace::Client,
            BroadcastAttr::OtherClients,
            None,
            "hit",
            None,
            None,
        );
        assert!(matches!(
            check,
            BroadcastCheck::UnavailableOnProcess {
                caller_face: ScriptFace::Client
            }
        ));
    }

    #[test]
    fn component_broadcast_resolves_in_component_module() {
        // Component broadcast searches the component's own def module client section; the otherClients flag passes through.
        let owner = snapshot_with_client(&["hit"]); // the host has the same name and does not participate in the component lookup
        let mut comp = EntitySnapshot::default();
        comp.client_methods.push(view("compHit", Facet::Client));
        let check = check_broadcast(
            ScriptFace::Cell,
            BroadcastAttr::AllClients,
            Some("Bag"),
            "compHit",
            Some(&owner),
            Some(&comp),
        );
        assert!(matches!(check,
            BroadcastCheck::Delivered { recipients: RecipientSet::OwnPlusWitnesses, component: Some(ref c), .. }
            if c == "Bag"));
        if let BroadcastCheck::Delivered { targets, .. } = check {
            assert_eq!(targets.len(), 1);
            assert_eq!(targets[0].name, "compHit");
        }
    }

    #[test]
    fn component_same_name_owner_hit_is_not_bound() {
        // For component broadcasts, same-name methods in the host client section do not participate (prevents cross-module same-name misbinding).
        let owner = snapshot_with_client(&["hit"]);
        let mut comp = EntitySnapshot::default();
        comp.client_methods.push(view("hit", Facet::Client));
        let check = check_broadcast(
            ScriptFace::Cell,
            BroadcastAttr::AllClients,
            Some("Bag"),
            "hit",
            Some(&owner),
            Some(&comp),
        );
        if let BroadcastCheck::Delivered { targets, .. } = check {
            // Only one copy from the component module is taken; the host's same-name one is not mixed in.
            assert_eq!(targets.len(), 1);
        } else {
            panic!("expected Delivered, got {check:?}");
        }
    }

    #[test]
    fn component_snapshot_missing_is_not_ready() {
        let owner = snapshot_with_client(&["hit"]);
        let check = check_broadcast(
            ScriptFace::Cell,
            BroadcastAttr::OtherClients,
            Some("Bag"),
            "hit",
            Some(&owner),
            None,
        );
        assert!(matches!(check, BroadcastCheck::NotReady { .. }));
    }

    #[test]
    fn owner_snapshot_missing_is_not_ready() {
        let check = check_broadcast(
            ScriptFace::Cell,
            BroadcastAttr::AllClients,
            None,
            "hit",
            None,
            None,
        );
        assert!(matches!(check, BroadcastCheck::NotReady { .. }));
    }

    #[test]
    fn method_only_in_base_or_cell_section_is_not_broadcast_target() {
        // Broadcast only searches the client section; the same name exists only in the base/cell sections -> not a broadcast target.
        let mut snap = EntitySnapshot::default();
        snap.base_methods.push(view("hit", Facet::Base));
        snap.cell_methods.push(view("hit", Facet::Cell));
        let check = check_broadcast(
            ScriptFace::Cell,
            BroadcastAttr::AllClients,
            None,
            "hit",
            Some(&snap),
            None,
        );
        assert_eq!(
            check,
            BroadcastCheck::NotBroadcastTarget { component: None }
        );
    }

    #[test]
    fn client_section_miss_is_not_broadcast_target() {
        let snap = snapshot_with_client(&["other"]);
        let check = check_broadcast(
            ScriptFace::Cell,
            BroadcastAttr::AllClients,
            None,
            "hit",
            Some(&snap),
            None,
        );
        assert_eq!(
            check,
            BroadcastCheck::NotBroadcastTarget { component: None }
        );
    }

    #[test]
    fn client_method_need_not_be_exposed_for_broadcast() {
        // Broadcasts in the server -> client direction have no Exposed gate (the RPC-05 gate is the reverse
        // surface of the client process calling the server); non-exposed client section methods broadcast as usual.
        let mut snap = EntitySnapshot::default();
        let mut m = view("hit", Facet::Client);
        m.exposed = false;
        snap.client_methods.push(m);
        let check = check_broadcast(
            ScriptFace::Cell,
            BroadcastAttr::AllClients,
            None,
            "hit",
            Some(&snap),
            None,
        );
        assert!(matches!(check, BroadcastCheck::Delivered { .. }));
    }

    #[test]
    fn component_broadcast_on_base_face_is_unavailable() {
        // The component path forwards to the host allClients (entity_component.cpp:1664-1670),
        // the baseapp host lacks this property -> AttributeError, same cause as the direct path.
        let mut comp = EntitySnapshot::default();
        comp.client_methods.push(view("hit", Facet::Client));
        let check = check_broadcast(
            ScriptFace::Base,
            BroadcastAttr::AllClients,
            Some("Bag"),
            "hit",
            None,
            Some(&comp),
        );
        assert!(matches!(
            check,
            BroadcastCheck::UnavailableOnProcess {
                caller_face: ScriptFace::Base
            }
        ));
    }
}
