//! RPC-05 roles and exposure rules (pure library face, no RPC/no TS consumption).
//!
//! The three diagnostic classes are emitted separately (verified line-by-line against `../kbengine`):
//! - **Client Exposed**: when the caller process is client/bots and the reference shape is a remote handle,
//!   def table hits but all candidates un-Exposed -> fall back to the normal property arm (entity_call.cpp:117-121;
//!   component same gate entity_component_call.cpp:99-103) -> property error, call unreachable;
//!   local entity/local component is plain Python dispatch, no such gate;
//! - **Server call direction**: the reference shape is unavailable on the current script face — the self role property
//!   is absent there (RPC-02 three-face table) + call types unreachable via face-hop closure (RPC-01 matrix)
//!   + None reference + missing component slot structure (chain complete yet no such slot/type unspecified);
//! - **Missing method**: declaration ready (class known, snapshot in hand, slot chain complete), the corresponding face's Methods section
//!   confirms no such name -> remote handle path entity_call.cpp:126-177 property error tail;
//! - **Declaration not ready yet** (class unknown/snapshot missing/component class missing/base chain unexpanded/component slot missing
//!   but the host inheritance/interface chain has gaps) — always [`RpcCheck::NotReady`], never rule a definite
//!   missing (acceptance red line).

use super::dispatch::{
    resolve_dispatch, DispatchTarget, MethodCandidate, PyClassResolver, Receiver,
};
use super::refs::{bind_self_role, CallType, EntityRef, ScriptFace};
use super::snapshot::EntitySnapshot;
use super::Facet;

/// role/exposure rule check result (six mutually exclusive states; three diagnostic classes separate, not merged).
#[derive(Debug, Clone, PartialEq)]
pub enum RpcCheck {
    /// call reachable: candidates (including def+Python double jumps; multiple candidates = all ambiguities listed).
    Reachable { candidates: Vec<MethodCandidate> },
    /// client joined-server call not Exposed (remote reference path only; client/bots process not
    /// Exposed falls back to the normal property arm -> property error).
    ClientNotExposed { method: String, facet: Facet },
    /// call direction/structure unreachable: reference shape unavailable on that face, None reference, component slot
    /// chain complete yet no such slot/type unspecified (engine has no such path).
    DirectionUnreachable { reason: String },
    /// missing method: declaration ready, the corresponding face's Methods section confirms no such name.
    MethodMissing {
        method: String,
        facet: Facet,
        class: String,
    },
    /// declaration not ready yet (class unknown/snapshot missing/component script class missing/base chain unexpanded) — not ruled missing.
    NotReady { reason: String },
    /// rule inapplicable: local entity reference method calls are plain Python dispatch, a def section
    /// not declaring it does not constitute definite missing (engine ScriptObject direct landing).
    NotApplicable { reason: String },
}

/// check one method call (caller script face + receiver + method name).
///
/// - `caller_face`: caller process face (Base/Cell=server, Client=client);
/// - `owner_snapshot`: Role=receiver entity snapshot; ComponentSlot=slot host snapshot;
/// - `component_snapshot`: ComponentSlot=the component type's own snapshot (Role ignored).
pub fn check_rpc_call(
    caller_face: ScriptFace,
    receiver: &Receiver,
    method: &str,
    owner_snapshot: Option<&EntitySnapshot>,
    component_snapshot: Option<&EntitySnapshot>,
    py: &dyn PyClassResolver,
) -> RpcCheck {
    // structure guard: component slot triple (host snapshot/slot declaration/component type).
    let reference: EntityRef = match receiver {
        Receiver::Role { reference, .. } => reference.clone(),
        Receiver::ComponentSlot { parent, slot, .. } => {
            let owner = match owner_snapshot {
                Some(s) => s,
                None => {
                    return RpcCheck::NotReady {
                        reason: "槽宿主无快照,不判缺失".into(),
                    }
                }
            };
            let comp_view = match owner.components.iter().find(|c| c.name == *slot) {
                Some(c) => c,
                None => {
                    // slot not in snapshot: components merge interface->self->parent chain (entitydef.cpp
                    // :351/:363/:372); a gap in the source face (missing parent/missing interface/cycle/overflow)
                    // makes the merge result incomplete, "no such slot in the full chain" cannot be proven -> declaration not ready,
                    // never upgraded to direction-unreachable (deep-review-4 red line: incomplete != structure missing);
                    // only a complete chain can prove a structure missing.
                    let sources_incomplete = owner.issues.iter().any(|fact| {
                        let v = &fact.value;
                        v.starts_with("missing-parent:")
                            || v.starts_with("missing-interface:")
                            || v.starts_with("inheritance-cycle")
                            || v.starts_with("inheritance-chain-overflow")
                            || v.starts_with("interface-cycle-or-duplicate")
                    });
                    if sources_incomplete {
                        return RpcCheck::NotReady {
                            reason: format!(
                                "组件槽 {slot} 不在快照,且宿主继承/接口链有缺口,来源不完整不判结构缺失"
                            ),
                        };
                    }
                    return RpcCheck::DirectionUnreachable {
                        reason: format!("组件槽 {slot} 未声明(宿主 def 全链无此槽)"),
                    };
                }
            };
            if comp_view.component_type.is_none() {
                return RpcCheck::DirectionUnreachable {
                    reason: format!("组件槽 {slot} 未指定组件类型"),
                };
            }
            if component_snapshot.is_none() {
                return RpcCheck::NotReady {
                    reason: "组件无快照,不判缺失".into(),
                };
            }
            (*parent).clone()
        }
    };

    // reference guard: class unknown -> not ready; direction unavailable -> direction diagnostic (before landing).
    match &reference {
        EntityRef::None => {
            return RpcCheck::DirectionUnreachable {
                reason: "None 引用无方法可调".into(),
            }
        }
        EntityRef::Remote { class, call } => {
            if class.is_none() {
                return RpcCheck::NotReady {
                    reason: "实体类未知,不判缺失".into(),
                };
            }
            if !acquirable_calls(caller_face).contains(call) {
                return RpcCheck::DirectionUnreachable {
                    reason: format!(
                        "{call:?} 句柄在 {caller_face:?} 面不可获取(self 角色属性+面跳闭包推不到)"
                    ),
                };
            }
        }
        EntityRef::Local { class } => {
            if class.is_none() {
                return RpcCheck::NotReady {
                    reason: "本地实体类未知,不判缺失".into(),
                };
            }
        }
    }

    // snapshot guard (Role): declaration not ready, not ruled missing.
    if matches!(receiver, Receiver::Role { .. }) && owner_snapshot.is_none() {
        return RpcCheck::NotReady {
            reason: "接收者无实体快照,不判缺失".into(),
        };
    }

    // landing resolution (dispatch RPC-04). By now the guards have guaranteed: class known, snapshot complete,
    // direction reachable -> dispatch's Unknown can only be "missing method on the section" (remote path) or
    // "component class missing method/class missing" (local component path).
    let target = resolve_dispatch(receiver, method, owner_snapshot, component_snapshot, py);
    match target {
        DispatchTarget::Resolved(candidates) => {
            // Exposed gate only for the remote reference path (client/bots process); local entity/local
            // component is plain Python dispatch, no gate. Any candidate Exposed means reachable.
            let remote_path = matches!(reference, EntityRef::Remote { .. });
            if caller_face == ScriptFace::Client
                && remote_path
                && candidates.iter().all(|c| !c.exposed)
            {
                if let Some(first) = candidates.first() {
                    return RpcCheck::ClientNotExposed {
                        method: method.into(),
                        facet: first.facet,
                    };
                }
            }
            RpcCheck::Reachable { candidates }
        }
        DispatchTarget::Unknown(_) => {
            classify_dispatch_miss(receiver, &reference, method, owner_snapshot)
        }
    }
}

/// dispatch miss classification (premise: structure/class/direction guards passed, Unknown text not read).
fn classify_dispatch_miss(
    receiver: &Receiver,
    reference: &EntityRef,
    method: &str,
    owner_snapshot: Option<&EntitySnapshot>,
) -> RpcCheck {
    match receiver {
        Receiver::Role { .. } => match reference {
            // local entity: plain Python dispatch, def section is not a gate -> not ruled missing.
            EntityRef::Local { .. } => RpcCheck::NotApplicable {
                reason: format!(
                    "本地实体方法调用为 plain Python 派发,{method} 未入该面 def 段不构成确定缺失"
                ),
            },
            // remote handle: can only be a missing method on the target face section (guards already excluded class unknown/snapshot missing).
            EntityRef::Remote { class, call } => RpcCheck::MethodMissing {
                method: method.into(),
                facet: call.target_facet(),
                class: class.clone().unwrap_or_default(),
            },
            EntityRef::None => RpcCheck::DirectionUnreachable {
                reason: "None 引用无方法可调".into(),
            },
        },
        Receiver::ComponentSlot { parent, slot, .. } => match parent {
            // remote host component slot: missing method on the component def module's corresponding face section (entity_component_call.cpp).
            EntityRef::Remote { call, .. } => RpcCheck::MethodMissing {
                method: method.into(),
                facet: call.target_facet(),
                class: component_type_of(owner_snapshot, slot).unwrap_or_default(),
            },
            // local host component slot: plain Python dispatch; undeclared in the class and the base chain unexpanded
            // (PyClassFacts flat facts) -> not ruled definite missing.
            EntityRef::Local { .. } => RpcCheck::NotReady {
                reason: format!("组件类内未声明 {method} 且基类链未展开,不判确定缺失"),
            },
            EntityRef::None => RpcCheck::DirectionUnreachable {
                reason: "None 引用无组件槽".into(),
            },
        },
    }
}

/// component type name (looked up in the slot host snapshot; the guard has guaranteed the slot declaration exists).
fn component_type_of(owner: Option<&EntitySnapshot>, slot: &str) -> Option<String> {
    owner.and_then(|s| {
        s.components
            .iter()
            .find(|c| c.name == slot)
            .and_then(|c| c.component_type.clone())
    })
}

/// set of call types obtainable on this script face (self role property seed + face hops, per-face criteria differ).
///
/// - **client face**: face hop returns one's own handle as-is (entity_call.cpp:164-171,
///   client/bots process constructs no new EntityCall) -> obtainable set = seed set
///   {BASE, CELL}; VIA variants and CLIENT direct types are both unconstructible;
/// - **server face**: face hop constructs new handles per the RPC-01 matrix -> closure:
///   base face = all seven types (direct BASE constructible via the self.client.cell.base de-direct chain
///   ; Proxy restrictions recorded separately); cell face = all except direct CLIENT
///   (CLIENT only accepts BASE/CELL direct types, :151-156, cellapp has no direct client connection);
///   (RPC-01 matrix face hop `hop_attr` is server-side semantics; the client face is pre-diverted accordingly.)
fn acquirable_calls(face: ScriptFace) -> Vec<CallType> {
    let mut set: Vec<CallType> = Vec::new();
    let mut frontier: Vec<CallType> = Vec::new();
    for attr in ["base", "cell", "client"] {
        if let Some(binding) = bind_self_role(face, attr, None) {
            if let EntityRef::Remote { call, .. } = binding.reference {
                if !set.contains(&call) {
                    set.push(call);
                    frontier.push(call);
                }
            }
        }
    }
    if face == ScriptFace::Client {
        return set;
    }
    while let Some(call) = frontier.pop() {
        for attr in ["base", "cell", "client"] {
            if let Some(next) = call.hop(attr) {
                if !set.contains(&next) {
                    set.push(next);
                    frontier.push(next);
                }
            }
        }
    }
    set
}

#[cfg(test)]
mod tests {
    use super::super::dispatch::{PyClassFacts, PyMethodFacts};
    use super::super::facts::{Fact, Origin};
    use super::super::snapshot::{ComponentView, MethodView};
    use super::*;
    use std::collections::HashMap;

    fn view(name: &str, facet: Facet, from: &str, line: usize, exposed: bool) -> MethodView {
        MethodView {
            name: name.into(),
            facet,
            args: vec!["self".into()],
            exposed,
            file: format!("{from}.def"),
            line: Some(line),
            from: from.into(),
        }
    }

    fn py_method(name: &str, line: usize) -> PyMethodFacts {
        PyMethodFacts {
            name: name.into(),
            line,
            params: vec!["self".into()],
        }
    }

    struct StubPy(HashMap<(&'static str, String), PyClassFacts>);

    impl StubPy {
        fn with(mut self, face: ScriptFace, facts: PyClassFacts) -> Self {
            let dir = match face {
                ScriptFace::Base => "base",
                ScriptFace::Cell => "cell",
                ScriptFace::Client => "client",
            };
            self.0.insert((dir, facts.class_name.clone()), facts);
            self
        }
    }

    impl PyClassResolver for StubPy {
        fn resolve(&self, face: ScriptFace, class_name: &str) -> Option<&PyClassFacts> {
            let dir = match face {
                ScriptFace::Base => "base",
                ScriptFace::Cell => "cell",
                ScriptFace::Client => "client",
            };
            self.0.get(&(dir, class_name.to_string()))
        }
    }

    fn role_remote(class: Option<&str>, call: CallType) -> Receiver {
        Receiver::Role {
            reference: EntityRef::Remote {
                class: class.map(|c| c.into()),
                call,
            },
            script_face: None,
        }
    }

    fn check(
        face: ScriptFace,
        receiver: &Receiver,
        method: &str,
        snap: Option<&EntitySnapshot>,
        py: &StubPy,
    ) -> RpcCheck {
        check_rpc_call(face, receiver, method, snap, None, py)
    }

    // ---- client Exposed gate ----

    #[test]
    fn client_caller_non_exposed_is_client_not_exposed() {
        let snap = EntitySnapshot {
            base_methods: vec![view("recycle", Facet::Base, "Avatar", 30, false)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new());
        let r = check(
            ScriptFace::Client,
            &role_remote(Some("Avatar"), CallType::Base),
            "recycle",
            Some(&snap),
            &py,
        );
        assert_eq!(
            r,
            RpcCheck::ClientNotExposed {
                method: "recycle".into(),
                facet: Facet::Base
            }
        );
    }

    #[test]
    fn client_caller_exposed_is_reachable() {
        let snap = EntitySnapshot {
            base_methods: vec![view("request", Facet::Base, "Avatar", 31, true)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new());
        let r = check(
            ScriptFace::Client,
            &role_remote(Some("Avatar"), CallType::Base),
            "request",
            Some(&snap),
            &py,
        );
        match r {
            RpcCheck::Reachable { candidates } => assert_eq!(candidates.len(), 1),
            other => panic!("期望 Reachable,得 {other:?}"),
        }
    }

    #[test]
    fn server_caller_skips_exposed_gate() {
        // The Exposed gate exists only in the client/bots process (entity_call.cpp:117 judges
        // g_componentType): server-side calls to un-Exposed methods stay reachable as usual.
        let snap = EntitySnapshot {
            cell_methods: vec![view("fire", Facet::Cell, "Avatar", 88, false)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new());
        let r = check(
            ScriptFace::Cell,
            &role_remote(Some("Avatar"), CallType::Cell),
            "fire",
            Some(&snap),
            &py,
        );
        match r {
            RpcCheck::Reachable { candidates } => assert_eq!(candidates.len(), 1),
            other => panic!("期望 Reachable,得 {other:?}"),
        }
    }

    #[test]
    fn local_paths_have_no_exposed_gate() {
        // local entity/local component plain Python dispatch: the client call face also does not gate Exposed.
        let snap = EntitySnapshot {
            client_methods: vec![view("recycle", Facet::Client, "Avatar", 30, false)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new());
        let r = check(
            ScriptFace::Client,
            &Receiver::Role {
                reference: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                script_face: Some(ScriptFace::Client),
            },
            "recycle",
            Some(&snap),
            &py,
        );
        match r {
            RpcCheck::Reachable { candidates } => assert_eq!(candidates.len(), 1),
            other => panic!("期望 Reachable,得 {other:?}"),
        }
    }

    // ---- server call direction ----

    #[test]
    fn direction_client_direct_on_cell_face_unreachable() {
        // cellapp has no direct client connection: the CLIENT direct type is underivable in the cell face closure
        // (the client branch only accepts BASE/CELL, entity_call.cpp:151-156;
        // self.client gives CLIENT_VIA_BASE, the .client chain cannot derive direct CLIENT).
        let py = StubPy(HashMap::new());
        let r = check(
            ScriptFace::Cell,
            &role_remote(Some("Avatar"), CallType::Client),
            "fire",
            Some(&EntitySnapshot::default()),
            &py,
        );
        match r {
            RpcCheck::DirectionUnreachable { reason } => assert!(reason.contains("不可获取")),
            other => panic!("期望 DirectionUnreachable,得 {other:?}"),
        }
    }

    #[test]
    fn direction_via_types_unconstructible_on_client_face() {
        // client/bots process face hop returns one's own handle as-is (entity_call.cpp:164-171):
        // VIA variants and the CLIENT direct type are unconstructible on the client face; direct BASE is obtainable.
        let py = StubPy(HashMap::new());
        let via = check(
            ScriptFace::Client,
            &role_remote(Some("Avatar"), CallType::CellViaBase),
            "m",
            Some(&EntitySnapshot::default()),
            &py,
        );
        assert!(matches!(via, RpcCheck::DirectionUnreachable { .. }));
        let client_direct = check(
            ScriptFace::Client,
            &role_remote(Some("Avatar"), CallType::Client),
            "m",
            Some(&EntitySnapshot::default()),
            &py,
        );
        assert!(matches!(
            client_direct,
            RpcCheck::DirectionUnreachable { .. }
        ));
        // direct BASE obtainable (client face seed) -> direction open, enter the landing face.
        let ok = check(
            ScriptFace::Client,
            &role_remote(Some("Avatar"), CallType::Base),
            "m",
            Some(&EntitySnapshot::default()),
            &py,
        );
        assert!(matches!(ok, RpcCheck::MethodMissing { .. }));
    }

    #[test]
    fn direction_cell_handle_on_base_face_acquirable() {
        // baseapp self.cell seed: direct CELL obtainable -> direction open, enter the landing face.
        let py = StubPy(HashMap::new());
        let r = check(
            ScriptFace::Base,
            &role_remote(Some("Avatar"), CallType::Cell),
            "m",
            Some(&EntitySnapshot::default()),
            &py,
        );
        assert!(matches!(r, RpcCheck::MethodMissing { .. }));
    }

    #[test]
    fn direction_client_face_has_no_client_handle() {
        // client face has no .client: CLIENT handle unobtainable; but direct CELL is obtainable.
        let py = StubPy(HashMap::new());
        let bad = check(
            ScriptFace::Client,
            &role_remote(Some("Avatar"), CallType::Client),
            "m",
            Some(&EntitySnapshot::default()),
            &py,
        );
        assert!(matches!(bad, RpcCheck::DirectionUnreachable { .. }));
        let ok = check(
            ScriptFace::Client,
            &role_remote(Some("Avatar"), CallType::Cell),
            "m",
            Some(&EntitySnapshot::default()),
            &py,
        );
        // direction open -> enter the landing face (cell section empty -> missing method, no longer a direction diagnostic).
        assert!(matches!(ok, RpcCheck::MethodMissing { .. }));
    }

    #[test]
    fn direction_via_types_acquirable_through_closure() {
        // closure derivation: CLIENT_VIA_CELL is obtainable on the base face (self.cell.client two hops).
        let py = StubPy(HashMap::new());
        let snap = EntitySnapshot {
            client_methods: vec![view("showTip", Facet::Client, "Avatar", 120, false)],
            ..Default::default()
        };
        let r = check(
            ScriptFace::Base,
            &role_remote(Some("Avatar"), CallType::ClientViaCell),
            "showTip",
            Some(&snap),
            &py,
        );
        match r {
            RpcCheck::Reachable { candidates } => assert_eq!(candidates.len(), 1),
            other => panic!("期望 Reachable,得 {other:?}"),
        }
    }

    #[test]
    fn none_reference_is_direction_unreachable() {
        let py = StubPy(HashMap::new());
        let r = check(
            ScriptFace::Base,
            &Receiver::Role {
                reference: EntityRef::None,
                script_face: Some(ScriptFace::Base),
            },
            "m",
            Some(&EntitySnapshot::default()),
            &py,
        );
        assert!(matches!(r, RpcCheck::DirectionUnreachable { .. }));
    }

    // ---- missing method (separate from not-ready) ----

    #[test]
    fn remote_section_empty_is_method_missing() {
        let snap = EntitySnapshot {
            base_methods: vec![view("recycle", Facet::Base, "Avatar", 30, false)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new());
        let r = check(
            ScriptFace::Cell,
            &role_remote(Some("Avatar"), CallType::Cell),
            "recycle",
            Some(&snap),
            &py,
        );
        assert_eq!(
            r,
            RpcCheck::MethodMissing {
                method: "recycle".into(),
                facet: Facet::Cell,
                class: "Avatar".into()
            }
        );
    }

    #[test]
    fn unknown_class_is_not_ready_never_missing() {
        // acceptance red line: declaration not ready yet (class unknown) is never ruled definite missing.
        let py = StubPy(HashMap::new());
        let r = check(
            ScriptFace::Cell,
            &role_remote(None, CallType::Cell),
            "fire",
            Some(&EntitySnapshot::default()),
            &py,
        );
        assert_eq!(
            r,
            RpcCheck::NotReady {
                reason: "实体类未知,不判缺失".into()
            }
        );
    }

    #[test]
    fn missing_snapshot_is_not_ready_never_missing() {
        let py = StubPy(HashMap::new());
        let r = check(
            ScriptFace::Cell,
            &role_remote(Some("Avatar"), CallType::Cell),
            "fire",
            None,
            &py,
        );
        assert!(matches!(r, RpcCheck::NotReady { .. }));
    }

    #[test]
    fn local_entity_def_miss_is_not_applicable() {
        // local entity plain dispatch: def section missing != missing method (Python class face checked separately).
        let py = StubPy(HashMap::new());
        let r = check(
            ScriptFace::Base,
            &Receiver::Role {
                reference: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                script_face: Some(ScriptFace::Base),
            },
            "helper",
            Some(&EntitySnapshot::default()),
            &py,
        );
        assert!(matches!(r, RpcCheck::NotApplicable { .. }));
    }

    // ---- component slot rules ----

    fn slot_host(slot: &str, comp_type: Option<&str>) -> EntitySnapshot {
        EntitySnapshot {
            components: vec![ComponentView {
                name: slot.into(),
                component_type: comp_type.map(|t| t.into()),
                persistent: None,
                file: "Avatar.def".into(),
                line: Some(15),
            }],
            ..Default::default()
        }
    }

    #[test]
    fn component_slot_remote_client_exposed_gate() {
        // component calls same gate (entity_component_call.cpp:99-103): in the client process
        // non-Exposed component methods are unreachable; on the server they are reachable.
        let host = slot_host("weapon", Some("Weapon"));
        let comp = EntitySnapshot {
            cell_methods: vec![view("swing", Facet::Cell, "Weapon", 77, false)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new());
        let recv = |call| Receiver::ComponentSlot {
            parent: EntityRef::Remote {
                class: Some("Avatar".into()),
                call,
            },
            slot: "weapon".into(),
            script_face: None,
        };
        let client_hit = check_rpc_call(
            ScriptFace::Client,
            &recv(CallType::Cell),
            "swing",
            Some(&host),
            Some(&comp),
            &py,
        );
        assert_eq!(
            client_hit,
            RpcCheck::ClientNotExposed {
                method: "swing".into(),
                facet: Facet::Cell
            }
        );
        let server_hit = check_rpc_call(
            ScriptFace::Cell,
            &recv(CallType::Cell),
            "swing",
            Some(&host),
            Some(&comp),
            &py,
        );
        assert!(matches!(server_hit, RpcCheck::Reachable { .. }));
    }

    #[test]
    fn component_slot_structural_gaps_split_from_missing() {
        let py = StubPy(HashMap::new());
        let recv = |call| Receiver::ComponentSlot {
            parent: EntityRef::Remote {
                class: Some("Avatar".into()),
                call,
            },
            slot: "weapon".into(),
            script_face: None,
        };
        // slot undeclared = structure missing (direction family), not missing method.
        let host_other = slot_host("bag", Some("Bag"));
        let no_slot = check(
            ScriptFace::Cell,
            &recv(CallType::Cell),
            "swing",
            Some(&host_other),
            &py,
        );
        match no_slot {
            RpcCheck::DirectionUnreachable { reason } => assert!(reason.contains("未声明")),
            other => panic!("期望 DirectionUnreachable,得 {other:?}"),
        }
        // slot present but no type = structure missing.
        let host_no_type = slot_host("weapon", None);
        let no_type = check(
            ScriptFace::Cell,
            &recv(CallType::Cell),
            "swing",
            Some(&host_no_type),
            &py,
        );
        match no_type {
            RpcCheck::DirectionUnreachable { reason } => assert!(reason.contains("未指定组件类型")),
            other => panic!("期望 DirectionUnreachable,得 {other:?}"),
        }
        // component snapshot missing = not ready, not ruled missing.
        let host_ok = slot_host("weapon", Some("Weapon"));
        let no_comp = check(
            ScriptFace::Cell,
            &recv(CallType::Cell),
            "swing",
            Some(&host_ok),
            &py,
        );
        assert!(matches!(no_comp, RpcCheck::NotReady { .. }));
    }

    #[test]
    fn component_slot_absent_with_chain_gaps_is_not_ready() {
        // slot not in snapshot + host inheritance/interface chain has a gap (missing parent/cycle): components per
        // interface->self->parent chain merge (entitydef.cpp:351/:363/:372), incomplete source
        // so "no such slot in the full chain" is unprovable -> not ready, never report direction-unreachable (deep-review-4:
        // incomplete != structure missing).
        let py = StubPy(HashMap::new());
        let recv = |call| Receiver::ComponentSlot {
            parent: EntityRef::Remote {
                class: Some("Avatar".into()),
                call,
            },
            slot: "weapon".into(),
            script_face: None,
        };
        let mut missing_parent = slot_host("bag", Some("Bag"));
        missing_parent.issues.push(Fact::new(
            "missing-parent:Base".to_string(),
            Origin::unknown("missing-parent:Base"),
        ));
        let r = check(
            ScriptFace::Cell,
            &recv(CallType::Cell),
            "swing",
            Some(&missing_parent),
            &py,
        );
        match r {
            RpcCheck::NotReady { reason } => assert!(reason.contains("来源不完整")),
            other => panic!("期望 NotReady,得 {other:?}"),
        }
        let mut cycle = slot_host("bag", Some("Bag"));
        cycle.issues.push(Fact::new(
            "inheritance-cycle:Avatar".to_string(),
            Origin::unknown("inheritance-cycle:Avatar"),
        ));
        let r = check(
            ScriptFace::Cell,
            &recv(CallType::Cell),
            "swing",
            Some(&cycle),
            &py,
        );
        assert!(matches!(r, RpcCheck::NotReady { .. }));
    }

    #[test]
    fn component_slot_remote_missing_is_method_missing() {
        let host = slot_host("weapon", Some("Weapon"));
        let comp = EntitySnapshot {
            cell_methods: vec![view("swing", Facet::Cell, "Weapon", 77, false)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new());
        let r = check_rpc_call(
            ScriptFace::Cell,
            &Receiver::ComponentSlot {
                parent: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::Cell,
                },
                slot: "weapon".into(),
                script_face: None,
            },
            "swing_missing",
            Some(&host),
            Some(&comp),
            &py,
        );
        assert_eq!(
            r,
            RpcCheck::MethodMissing {
                method: "swing_missing".into(),
                facet: Facet::Cell,
                class: "Weapon".into()
            }
        );
    }

    #[test]
    fn component_slot_local_missing_method_is_not_ready() {
        // local component plain dispatch + PyClassFacts flat facts (base chain unexpanded):
        // undeclared in the class -> not ruled definite missing (acceptance red line).
        let host = slot_host("weapon", Some("Weapon"));
        let py = StubPy(HashMap::new()).with(
            ScriptFace::Cell,
            PyClassFacts {
                class_name: "Weapon".into(),
                methods: vec![py_method("other", 1)],
            },
        );
        let r = check_rpc_call(
            ScriptFace::Cell,
            &Receiver::ComponentSlot {
                parent: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                slot: "weapon".into(),
                script_face: Some(ScriptFace::Cell),
            },
            "swing",
            Some(&host),
            Some(&EntitySnapshot::default()),
            &py,
        );
        match r {
            RpcCheck::NotReady { reason } => assert!(reason.contains("基类链未展开")),
            other => panic!("期望 NotReady,得 {other:?}"),
        }
    }

    // ---- COV-021 residual arms ----

    fn slot_recv(parent: EntityRef) -> Receiver {
        Receiver::ComponentSlot {
            parent,
            slot: "weapon".into(),
            script_face: None,
        }
    }

    #[test]
    fn component_slot_without_owner_snapshot_is_not_ready() {
        // structure triple, first: slot host snapshot missing -> not ready, not ruled missing.
        let py = StubPy(HashMap::new());
        let r = check_rpc_call(
            ScriptFace::Cell,
            &slot_recv(EntityRef::Remote {
                class: Some("Avatar".into()),
                call: CallType::Cell,
            }),
            "swing",
            None,
            None,
            &py,
        );
        match r {
            RpcCheck::NotReady { reason } => assert!(reason.contains("槽宿主无快照")),
            other => panic!("期望 NotReady,得 {other:?}"),
        }
    }

    #[test]
    fn component_slot_chain_overflow_and_iface_cycle_are_not_ready() {
        // the chain-gap predicate's latter two arms: inheritance-chain-overflow /
        // interface-cycle-or-duplicate -> incomplete source -> not ready
        //(incomplete != structure missing, deep-review-4).
        let py = StubPy(HashMap::new());
        let recv = slot_recv(EntityRef::Remote {
            class: Some("Avatar".into()),
            call: CallType::Cell,
        });
        let mut overflow = slot_host("bag", Some("Bag"));
        overflow.issues.push(Fact::new(
            "inheritance-chain-overflow:32".to_string(),
            Origin::unknown("inheritance-chain-overflow:32"),
        ));
        match check(ScriptFace::Cell, &recv, "swing", Some(&overflow), &py) {
            RpcCheck::NotReady { reason } => assert!(reason.contains("来源不完整")),
            other => panic!("期望 NotReady,得 {other:?}"),
        }
        let mut dup = slot_host("bag", Some("Bag"));
        dup.issues.push(Fact::new(
            "interface-cycle-or-duplicate:Iface".to_string(),
            Origin::unknown("interface-cycle-or-duplicate:Iface"),
        ));
        assert!(matches!(
            check(ScriptFace::Cell, &recv, "swing", Some(&dup), &py),
            RpcCheck::NotReady { .. }
        ));
    }

    #[test]
    fn local_entity_unknown_class_is_not_ready() {
        // local reference class unknown: not ruled missing (wording differs from the remote arm's class-unknown).
        let py = StubPy(HashMap::new());
        let r = check(
            ScriptFace::Base,
            &Receiver::Role {
                reference: EntityRef::Local { class: None },
                script_face: Some(ScriptFace::Base),
            },
            "m",
            Some(&EntitySnapshot::default()),
            &py,
        );
        match r {
            RpcCheck::NotReady { reason } => assert!(reason.contains("本地实体类未知")),
            other => panic!("期望 NotReady,得 {other:?}"),
        }
    }

    #[test]
    fn classify_none_arms_direct_calls() {
        // classify_dispatch_miss's None arm: check_rpc_call's reference guard
        //(None -> direction unreachable) returns first, classify never receives None — direct calls pin the
        // fallback true value (guard and classifier on the same criteria).
        let role_none = Receiver::Role {
            reference: EntityRef::None,
            script_face: None,
        };
        match classify_dispatch_miss(&role_none, &EntityRef::None, "m", None) {
            RpcCheck::DirectionUnreachable { reason } => {
                assert!(reason.contains("None 引用无方法可调"))
            }
            other => panic!("期望 DirectionUnreachable,得 {other:?}"),
        }
        let slot_none = Receiver::ComponentSlot {
            parent: EntityRef::None,
            slot: "weapon".into(),
            script_face: None,
        };
        match classify_dispatch_miss(&slot_none, &EntityRef::None, "m", None) {
            RpcCheck::DirectionUnreachable { reason } => {
                assert!(reason.contains("None 引用无组件槽"))
            }
            other => panic!("期望 DirectionUnreachable,得 {other:?}"),
        }
    }

    #[test]
    fn py_facts_on_base_and_client_faces_resolve() {
        // StubPy::with's Base/Client face arm + double jump: Base face local entity def
        // declaration + Python implementation double hit; Client face local component plain dispatch hit.
        let py = StubPy(HashMap::new())
            .with(
                ScriptFace::Base,
                PyClassFacts {
                    class_name: "Avatar".into(),
                    methods: vec![py_method("helper", 12)],
                },
            )
            .with(
                ScriptFace::Client,
                PyClassFacts {
                    class_name: "Weapon".into(),
                    methods: vec![py_method("redraw", 7)],
                },
            );
        let snap = EntitySnapshot {
            base_methods: vec![view("helper", Facet::Base, "Avatar", 20, false)],
            ..Default::default()
        };
        match check(
            ScriptFace::Base,
            &Receiver::Role {
                reference: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                script_face: Some(ScriptFace::Base),
            },
            "helper",
            Some(&snap),
            &py,
        ) {
            RpcCheck::Reachable { candidates } => {
                assert_eq!(candidates.len(), 1);
                assert_eq!(
                    candidates[0].py_file.as_deref(),
                    Some("scripts/base/Avatar.py")
                );
                assert_eq!(candidates[0].py_line, Some(12));
            }
            other => panic!("期望 Reachable,得 {other:?}"),
        }
        let host = slot_host("weapon", Some("Weapon"));
        match check_rpc_call(
            ScriptFace::Client,
            &Receiver::ComponentSlot {
                parent: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                slot: "weapon".into(),
                script_face: Some(ScriptFace::Client),
            },
            "redraw",
            Some(&host),
            Some(&EntitySnapshot::default()),
            &py,
        ) {
            RpcCheck::Reachable { candidates } => assert_eq!(candidates.len(), 1),
            other => panic!("期望 Reachable,得 {other:?}"),
        }
    }
}
