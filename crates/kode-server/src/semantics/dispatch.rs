//! RPC-04 method and component-slot landing (pure library face, no RPC/no TS consumer).
//!
//! Static resolution of the three engine paths (verified line by line against `../kbengine`):
//! - **Remote entity method**: `entity_call.cpp:82-123` — the handle looks up the
//!   **target face** method table by call type (via only describes the transport path); hit → RemoteEntityMethod,
//!   miss falls to an attribute error;
//! - **Component-slot remote path**: `entity_component_call.cpp:64-110` — the same seven-way
//!   switch, but looks up the **component's own def module** face method table (no face jump, no self-name gate);
//!   miss falls to `ScriptObject::onScriptGetAttribute` (plain property arm);
//! - **Component-slot local path**: `cellapp/entity_component.cpp:35-53` — the real-body arm is empty,
//!   falling straight to `ScriptObject` (plain Python attribute dispatch, the def split face sets **no gate**);
//!   only ghosts (!isReal) additionally check the component module cell method table (RealEntityMethod,
//!   migration-period RPC back to the real body); `baseapp/entity_component.cpp:31-35` falls unconditionally.
//!
//! Acceptance rule (todo.md RPC-04): search only the corresponding Methods section and component slots, offering
//! both def and Python implementation jumps; ambiguity lists all candidates. When nothing can be derived (unknown class/face missing declaration/
//! missing slot/missing script class) return [`DispatchTarget::Unknown`] with a reason; never fabricate a landing.

use super::refs::{EntityRef, ScriptFace};
use super::snapshot::{EntitySnapshot, MethodView};
use super::Facet;

/// Python class method facts (consumers resolve them from `scripts/<face>/<class>.py`, kode-python
/// `AstMethod` taken directly; line/parameter figures pass through as the parser produced them, no conversion here).
#[derive(Debug, Clone, PartialEq)]
pub struct PyMethodFacts {
    pub name: String,
    pub line: usize,
    pub params: Vec<String>,
}

/// Python class facts (the class named `<class>` in that face's script; base class chain expansion belongs to the consumer).
#[derive(Debug, Clone, PartialEq)]
pub struct PyClassFacts {
    pub class_name: String,
    pub methods: Vec<PyMethodFacts>,
}

/// Script-face Python class resolver (object-safe; None = no such script/class on that face, no line guessing).
pub trait PyClassResolver {
    fn resolve(&self, face: ScriptFace, class_name: &str) -> Option<&PyClassFacts>;
}

/// Method landing candidate (dual jump: def declaration face + Python implementation face).
#[derive(Debug, Clone, PartialEq)]
pub struct MethodCandidate {
    pub name: String,
    pub facet: Facet,
    pub args: Vec<String>,
    /// def-side exposed (always false for pure local methods under plain dispatch — exposed is
    /// a def-side concept).
    pub exposed: bool,
    /// def declaration jump (`Avatar.def`; plain dispatch with no def declaration → None).
    pub def_file: Option<String>,
    pub def_line: Option<usize>,
    /// Source of the def declaration (entity itself/interface/parent; = Python implementation class name).
    pub from: String,
    /// Python implementation jump: `scripts/<face>/<class>.py` only when the class resolves; never invent a path.
    pub py_file: Option<String>,
    /// Python def line (class present but method missing → None; honest, no invented line number).
    pub py_line: Option<usize>,
}

/// Method landing result: a definite candidate (≥2 = ambiguous, list all, never pick one) or honest unknown.
#[derive(Debug, Clone, PartialEq)]
pub enum DispatchTarget {
    Resolved(Vec<MethodCandidate>),
    Unknown(String),
}

/// Method call receiver (`ref.method(...)` / `self.<slot>.method(...)`; the reference shape
/// is reduced by RPC-01..03; this module only looks up the landing by reference shape).
#[derive(Debug, Clone, PartialEq)]
pub enum Receiver {
    /// Entity reference receiver. `script_face` is only needed for local references (fixes the assigned face); a remote reference's
    /// assigned face is decided by the call type's target face.
    Role {
        reference: EntityRef,
        script_face: Option<ScriptFace>,
    },
    /// Component-slot receiver. `script_face` is only needed for the local host (fixes the script face for plain dispatch);
    /// the remote host's assigned face is likewise decided by the call type's target face.
    ComponentSlot {
        parent: EntityRef,
        slot: String,
        script_face: Option<ScriptFace>,
    },
}

/// Resolve the method landing.
///
/// - `owner_snapshot`: Role = receiver entity snapshot; ComponentSlot = slot host entity
///   snapshot (component slot declarations read-only);
/// - `component_snapshot`: ComponentSlot = the component type's own snapshot (Role ignored).
pub fn resolve_dispatch(
    receiver: &Receiver,
    method: &str,
    owner_snapshot: Option<&EntitySnapshot>,
    component_snapshot: Option<&EntitySnapshot>,
    py: &dyn PyClassResolver,
) -> DispatchTarget {
    match receiver {
        Receiver::Role {
            reference,
            script_face,
        } => resolve_role(reference, *script_face, method, owner_snapshot, py),
        Receiver::ComponentSlot {
            parent,
            slot,
            script_face,
        } => resolve_component_slot(
            parent,
            slot,
            *script_face,
            method,
            owner_snapshot,
            component_snapshot,
            py,
        ),
    }
}

/// Entity reference landing (entity_call.cpp:82-123: the assigned face comes from the call type's target face;
/// local references assign by script face).
fn resolve_role(
    reference: &EntityRef,
    script_face: Option<ScriptFace>,
    method: &str,
    snap: Option<&EntitySnapshot>,
    py: &dyn PyClassResolver,
) -> DispatchTarget {
    // (assigned face, class name): remote handle face = target face; local reference face = script face.
    let (facet, class) = match reference {
        EntityRef::None => return DispatchTarget::Unknown("None 引用无可调方法".into()),
        EntityRef::Local { class } => match script_face {
            Some(face) => (facet_of_face(face), class),
            None => return DispatchTarget::Unknown("本地实体缺脚本面,不猜分面".into()),
        },
        EntityRef::Remote { class, call } => (call.target_facet(), class),
    };
    let class_name = match class {
        Some(c) => c,
        None => return DispatchTarget::Unknown("实体类未知,不猜落点".into()),
    };
    let snap = match snap {
        Some(s) => s,
        None => return DispatchTarget::Unknown(format!("{class_name}:无实体快照,不猜落点")),
    };
    def_facet_candidates(snap, facet, method, py)
}

/// Component-slot landing (entity_component_call.cpp:64-110 remote path /
/// cellapp entity_component.cpp:35-53 + baseapp :31-35 local path).
fn resolve_component_slot(
    parent: &EntityRef,
    slot: &str,
    script_face: Option<ScriptFace>,
    method: &str,
    owner_snapshot: Option<&EntitySnapshot>,
    component_snapshot: Option<&EntitySnapshot>,
    py: &dyn PyClassResolver,
) -> DispatchTarget {
    let owner = match owner_snapshot {
        Some(s) => s,
        None => return DispatchTarget::Unknown("槽宿主无快照,不猜组件槽".into()),
    };
    let comp_view = match owner.components.iter().find(|c| c.name == slot) {
        Some(c) => c,
        None => return DispatchTarget::Unknown(format!("组件槽 {slot} 未声明(槽宿主 def 无此槽)")),
    };
    let comp_type = match &comp_view.component_type {
        Some(t) => t,
        None => return DispatchTarget::Unknown(format!("组件槽 {slot} 未指定组件类型,不猜落点")),
    };
    match parent {
        EntityRef::None => DispatchTarget::Unknown("None 引用无组件槽".into()),
        EntityRef::Remote { call, .. } => {
            // Slot on a remote handle: EntityComponentCall looks up the **component's own
            // def module** face method table by the handle's call type (entity_component_call.cpp:64-110, same seven-way
            // switch, no face jump; an unknown class does not block — the component type comes from the slot declaration).
            let comp = match component_snapshot {
                Some(c) => c,
                None => {
                    return DispatchTarget::Unknown(format!("组件 {comp_type} 无快照,不猜落点"))
                }
            };
            def_facet_candidates(comp, call.target_facet(), method, py)
        }
        EntityRef::Local { .. } => {
            // Local real component: plain Python attribute dispatch (cellapp real-body arm empty, else
            // falls straight to ScriptObject; baseapp falls unconditionally) — the def assigned face sets no gate,
            // candidates = the component Python class's methods, with same-face def declarations appended.
            let face = match script_face {
                Some(f) => f,
                None => return DispatchTarget::Unknown("本地组件缺脚本面,不猜分面".into()),
            };
            local_component_candidates(comp_type, face, method, component_snapshot, py)
        }
    }
}

/// def assigned-face candidates: search only that face's Methods section (acceptance rule); list all sources of a same name.
fn def_facet_candidates(
    snap: &EntitySnapshot,
    facet: Facet,
    method: &str,
    py: &dyn PyClassResolver,
) -> DispatchTarget {
    let views = facet_views(snap, facet);
    let hits: Vec<&MethodView> = views.iter().filter(|v| v.name == method).collect();
    if hits.is_empty() {
        return DispatchTarget::Unknown(format!(
            "{} Methods 段无 {method}(不可达)",
            facet_dir(facet)
        ));
    }
    DispatchTarget::Resolved(hits.iter().map(|v| enrich_def_candidate(v, py)).collect())
}

/// def declaration candidates → dual-jump candidates (def face + Python implementation face).
fn enrich_def_candidate(view: &MethodView, py: &dyn PyClassResolver) -> MethodCandidate {
    let face = facet_face(view.facet);
    let (py_file, py_line) = match py.resolve(face, &view.from) {
        Some(facts) => (
            Some(format!("scripts/{}/{}.py", face_dir(face), view.from)),
            facts
                .methods
                .iter()
                .find(|m| m.name == view.name)
                .map(|m| m.line),
        ),
        None => (None, None),
    };
    MethodCandidate {
        name: view.name.clone(),
        facet: view.facet,
        args: view.args.clone(),
        exposed: view.exposed,
        def_file: Some(view.file.clone()),
        def_line: view.line,
        from: view.from.clone(),
        py_file,
        py_line,
    }
}

/// Local real component method candidates (plain Python dispatch; same-face def declarations appended).
fn local_component_candidates(
    comp_type: &str,
    face: ScriptFace,
    method: &str,
    component_snapshot: Option<&EntitySnapshot>,
    py: &dyn PyClassResolver,
) -> DispatchTarget {
    let facts = match py.resolve(face, comp_type) {
        Some(f) => f,
        None => {
            return DispatchTarget::Unknown(format!(
                "组件 {comp_type} 该面脚本/类未解析到,不猜落点"
            ))
        }
    };
    let facet = facet_of_face(face);
    let mut candidates = Vec::new();
    for m in facts.methods.iter().filter(|m| m.name == method) {
        // def declaration face appending: a def jump is given only for a same-name declaration in the same face's Methods section — plain dispatch
        // does not consult the def table; a declaration's existence is documentation only, not a runtime gate.
        let def_view = component_snapshot
            .map(|s| facet_views(s, facet).iter().find(|v| v.name == method))
            .unwrap_or(None);
        candidates.push(MethodCandidate {
            name: m.name.clone(),
            facet,
            args: def_view
                .map(|v| v.args.clone())
                .unwrap_or_else(|| m.params.clone()),
            exposed: def_view.map(|v| v.exposed).unwrap_or(false),
            def_file: def_view.map(|v| v.file.clone()),
            def_line: def_view.and_then(|v| v.line),
            from: comp_type.to_string(),
            py_file: Some(format!("scripts/{}/{}.py", face_dir(face), comp_type)),
            py_line: Some(m.line),
        });
    }
    if candidates.is_empty() {
        return DispatchTarget::Unknown(format!("组件 {comp_type} 该面类无 {method} 方法"));
    }
    DispatchTarget::Resolved(candidates)
}

fn facet_views(snap: &EntitySnapshot, facet: Facet) -> &[MethodView] {
    match facet {
        Facet::Base => &snap.base_methods,
        Facet::Cell => &snap.cell_methods,
        Facet::Client => &snap.client_methods,
    }
}

fn facet_of_face(face: ScriptFace) -> Facet {
    match face {
        ScriptFace::Base => Facet::Base,
        ScriptFace::Cell => Facet::Cell,
        ScriptFace::Client => Facet::Client,
    }
}

fn facet_face(facet: Facet) -> ScriptFace {
    match facet {
        Facet::Base => ScriptFace::Base,
        Facet::Cell => ScriptFace::Cell,
        Facet::Client => ScriptFace::Client,
    }
}

fn face_dir(face: ScriptFace) -> &'static str {
    match face {
        ScriptFace::Base => "base",
        ScriptFace::Cell => "cell",
        ScriptFace::Client => "client",
    }
}

fn facet_dir(facet: Facet) -> &'static str {
    match facet {
        Facet::Base => "base",
        Facet::Cell => "cell",
        Facet::Client => "client",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::semantics::refs::CallType;
    use crate::semantics::snapshot::ComponentView;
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

    fn py_class(name: &str, methods: Vec<PyMethodFacts>) -> PyClassFacts {
        PyClassFacts {
            class_name: name.into(),
            methods,
        }
    }

    /// Test stub: look up class facts by (face, class name); None = no such script/class on that face.
    struct StubPy(HashMap<(&'static str, String), PyClassFacts>);

    impl StubPy {
        fn with(mut self, face: ScriptFace, facts: PyClassFacts) -> Self {
            self.0
                .insert((face_dir(face), facts.class_name.clone()), facts);
            self
        }
    }

    impl PyClassResolver for StubPy {
        fn resolve(&self, face: ScriptFace, class_name: &str) -> Option<&PyClassFacts> {
            self.0.get(&(face_dir(face), class_name.to_string()))
        }
    }

    fn resolved(target: DispatchTarget) -> Vec<MethodCandidate> {
        match target {
            DispatchTarget::Resolved(v) => v,
            DispatchTarget::Unknown(r) => panic!("期望 Resolved,得 Unknown({r})"),
        }
    }

    fn unknown_reason(target: DispatchTarget) -> String {
        match target {
            DispatchTarget::Unknown(r) => r,
            DispatchTarget::Resolved(_) => panic!("期望 Unknown,得 Resolved"),
        }
    }

    // ---- Entity reference landing (entity_call.cpp method table) ----

    #[test]
    fn role_remote_searches_only_target_facet_section() {
        // Acceptance "search only the corresponding Methods section": a method hit in the cell Methods section
        // must not appear as a base-section declaration among cell handle candidates, and vice versa stays unreachable.
        let snap = EntitySnapshot {
            base_methods: vec![view("recycle", Facet::Base, "Avatar", 30, false)],
            cell_methods: vec![view("fire", Facet::Cell, "Avatar", 88, true)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new()).with(
            ScriptFace::Cell,
            py_class("Avatar", vec![py_method("fire", 410)]),
        );
        let r = resolve_dispatch(
            &Receiver::Role {
                reference: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::Cell,
                },
                script_face: None,
            },
            "fire",
            Some(&snap),
            None,
            &py,
        );
        let cands = resolved(r);
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0].facet, Facet::Cell);
        assert!(cands[0].exposed);
        // Dual jump: def declaration face + Python implementation face.
        assert_eq!(cands[0].def_file.as_deref(), Some("Avatar.def"));
        assert_eq!(cands[0].def_line, Some(88));
        assert_eq!(cands[0].py_file.as_deref(), Some("scripts/cell/Avatar.py"));
        assert_eq!(cands[0].py_line, Some(410));
        // base-section methods are unreachable from a cell handle (no cross-section search).
        let miss = resolve_dispatch(
            &Receiver::Role {
                reference: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::Cell,
                },
                script_face: None,
            },
            "recycle",
            Some(&snap),
            None,
            &py,
        );
        assert!(unknown_reason(miss).contains("cell Methods 段无 recycle"));
    }

    #[test]
    fn role_remote_via_uses_target_facet_not_transport() {
        // via only describes the transport path: a CLIENT_VIA_BASE handle searches the client section (not base).
        let snap = EntitySnapshot {
            client_methods: vec![view("showTip", Facet::Client, "Avatar", 120, false)],
            base_methods: vec![view("showTip", Facet::Base, "Avatar", 20, false)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new());
        let cands = resolved(resolve_dispatch(
            &Receiver::Role {
                reference: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::ClientViaBase,
                },
                script_face: None,
            },
            "showTip",
            Some(&snap),
            None,
            &py,
        ));
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0].facet, Facet::Client);
        assert_eq!(cands[0].def_line, Some(120));
    }

    #[test]
    fn role_local_uses_script_face_facet() {
        let snap = EntitySnapshot {
            base_methods: vec![view("recycle", Facet::Base, "Avatar", 30, false)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new());
        // baseapp local entity (self/KBEngine.entities[]): assign the face by the script face (base).
        let cands = resolved(resolve_dispatch(
            &Receiver::Role {
                reference: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                script_face: Some(ScriptFace::Base),
            },
            "recycle",
            Some(&snap),
            None,
            &py,
        ));
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0].facet, Facet::Base);
        // local reference without a script face → do not guess the assigned face.
        let no_face = resolve_dispatch(
            &Receiver::Role {
                reference: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                script_face: None,
            },
            "recycle",
            Some(&snap),
            None,
            &py,
        );
        assert!(unknown_reason(no_face).contains("缺脚本面"));
    }

    #[test]
    fn role_unknown_class_and_none_ref_not_guessed() {
        let snap = EntitySnapshot {
            cell_methods: vec![view("fire", Facet::Cell, "Avatar", 88, false)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new());
        // unknown class: the landing cannot be guessed (even with a snapshot in hand — the reference shape's class field is authoritative, no peeking).
        let unk = resolve_dispatch(
            &Receiver::Role {
                reference: EntityRef::Remote {
                    class: None,
                    call: CallType::Cell,
                },
                script_face: None,
            },
            "fire",
            Some(&snap),
            None,
            &py,
        );
        assert_eq!(unknown_reason(unk), "实体类未知,不猜落点");
        // None reference: no method to call.
        let none = resolve_dispatch(
            &Receiver::Role {
                reference: EntityRef::None,
                script_face: Some(ScriptFace::Cell),
            },
            "fire",
            Some(&snap),
            None,
            &py,
        );
        assert!(unknown_reason(none).contains("None 引用"));
    }

    #[test]
    fn role_py_jump_honest_when_class_or_method_missing() {
        // class present but method missing → py_file set, py_line None; class missing → both None.
        let snap = EntitySnapshot {
            cell_methods: vec![
                view("fire", Facet::Cell, "Avatar", 88, false),
                view("heal", Facet::Cell, "Mixin", 55, false),
            ],
            ..Default::default()
        };
        let py = StubPy(HashMap::new()).with(
            ScriptFace::Cell,
            // the Avatar class exists but has no fire; heal's source Mixin class does not exist.
            py_class("Avatar", vec![py_method("other", 1)]),
        );
        let cands = resolved(resolve_dispatch(
            &Receiver::Role {
                reference: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::Cell,
                },
                script_face: None,
            },
            "fire",
            Some(&snap),
            None,
            &py,
        ));
        assert_eq!(cands[0].py_file.as_deref(), Some("scripts/cell/Avatar.py"));
        assert_eq!(cands[0].py_line, None);
        let heal = resolved(resolve_dispatch(
            &Receiver::Role {
                reference: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::Cell,
                },
                script_face: None,
            },
            "heal",
            Some(&snap),
            None,
            &py,
        ));
        assert_eq!(heal[0].py_file, None);
        assert_eq!(heal[0].py_line, None);
    }

    #[test]
    fn role_multi_source_ambiguity_lists_all_candidates() {
        // Acceptance "ambiguity shows multiple candidates": self + interface same-name methods all listed, each with its own jump.
        let snap = EntitySnapshot {
            cell_methods: vec![
                view("onPick", Facet::Cell, "Avatar", 200, false),
                view("onPick", Facet::Cell, "Pickable", 42, true),
            ],
            ..Default::default()
        };
        let py = StubPy(HashMap::new())
            .with(
                ScriptFace::Cell,
                py_class("Avatar", vec![py_method("onPick", 210)]),
            )
            .with(
                ScriptFace::Cell,
                py_class("Pickable", vec![py_method("onPick", 50)]),
            );
        let cands = resolved(resolve_dispatch(
            &Receiver::Role {
                reference: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::Cell,
                },
                script_face: None,
            },
            "onPick",
            Some(&snap),
            None,
            &py,
        ));
        assert_eq!(cands.len(), 2);
        let froms: Vec<&str> = cands.iter().map(|c| c.from.as_str()).collect();
        assert_eq!(froms, vec!["Avatar", "Pickable"]);
        assert_eq!(cands[0].def_line, Some(200));
        assert_eq!(cands[0].py_line, Some(210));
        assert_eq!(cands[1].def_file.as_deref(), Some("Pickable.def"));
        assert!(cands[1].exposed);
        assert_eq!(cands[1].py_line, Some(50));
    }

    // ---- Component-slot landing (entity_component_call / entity_component) ----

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
    fn component_slot_remote_uses_component_module_target_facet() {
        // Slot on a remote handle: search the component's own def module face table (entity_component_call.cpp:64-110),
        // not the host entity's table — the host deliberately puts a same-name method in the base section as a differentiator.
        let host = EntitySnapshot {
            base_methods: vec![view("swing", Facet::Base, "Avatar", 30, false)],
            ..slot_host("weapon", Some("Weapon"))
        };
        let comp = EntitySnapshot {
            cell_methods: vec![view("swing", Facet::Cell, "Weapon", 77, true)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new());
        let cands = resolved(resolve_dispatch(
            &Receiver::ComponentSlot {
                parent: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::CellViaBase,
                },
                slot: "weapon".into(),
                script_face: None,
            },
            "swing",
            Some(&host),
            Some(&comp),
            &py,
        ));
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0].facet, Facet::Cell);
        assert_eq!(cands[0].from, "Weapon");
        assert_eq!(cands[0].def_file.as_deref(), Some("Weapon.def"));
        // CELL_VIA_BASE shares CELL's target face (search the cell section, not base).
        let via = resolved(resolve_dispatch(
            &Receiver::ComponentSlot {
                parent: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::BaseViaCell,
                },
                slot: "weapon".into(),
                script_face: None,
            },
            "swing",
            Some(&host),
            Some(&EntitySnapshot {
                base_methods: vec![view("swing", Facet::Base, "Weapon", 71, false)],
                ..Default::default()
            }),
            &py,
        ));
        assert_eq!(via[0].facet, Facet::Base);
    }

    #[test]
    fn component_slot_missing_pieces_are_unknown() {
        let comp = EntitySnapshot::default();
        let py = StubPy(HashMap::new());
        // no snapshot for the slot host.
        let no_host = resolve_dispatch(
            &Receiver::ComponentSlot {
                parent: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::Cell,
                },
                slot: "weapon".into(),
                script_face: None,
            },
            "swing",
            None,
            Some(&comp),
            &py,
        );
        assert!(unknown_reason(no_host).contains("槽宿主无快照"));
        // slot not declared.
        let host = slot_host("bag", Some("Bag"));
        let no_slot = resolve_dispatch(
            &Receiver::ComponentSlot {
                parent: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::Cell,
                },
                slot: "weapon".into(),
                script_face: None,
            },
            "swing",
            Some(&host),
            Some(&comp),
            &py,
        );
        assert!(unknown_reason(no_slot).contains("组件槽 weapon 未声明"));
        // slot present but component type unspecified.
        let host_no_type = slot_host("weapon", None);
        let no_type = resolve_dispatch(
            &Receiver::ComponentSlot {
                parent: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::Cell,
                },
                slot: "weapon".into(),
                script_face: None,
            },
            "swing",
            Some(&host_no_type),
            Some(&comp),
            &py,
        );
        assert!(unknown_reason(no_type).contains("未指定组件类型"));
        // no snapshot for the component.
        let host_ok = slot_host("weapon", Some("Weapon"));
        let no_comp = resolve_dispatch(
            &Receiver::ComponentSlot {
                parent: EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::Cell,
                },
                slot: "weapon".into(),
                script_face: None,
            },
            "swing",
            Some(&host_ok),
            None,
            &py,
        );
        assert!(unknown_reason(no_comp).contains("组件 Weapon 无快照"));
    }

    #[test]
    fn component_slot_local_real_is_plain_python_dispatch() {
        // local real body: plain Python dispatch (cellapp real-body arm empty, else falls straight to ScriptObject;
        // baseapp falls unconditionally) — the def section sets no gate, any method present in the class is callable,
        // with same-face def declarations appended as the def jump.
        let comp = EntitySnapshot {
            cell_methods: vec![view("swing", Facet::Cell, "Weapon", 77, true)],
            ..Default::default()
        };
        let py = StubPy(HashMap::new()).with(
            ScriptFace::Cell,
            py_class(
                "Weapon",
                vec![
                    py_method("swing", 70),
                    // py-only: not declared in any def section, still callable locally.
                    py_method("polish", 90),
                ],
            ),
        );
        let host = slot_host("weapon", Some("Weapon"));
        // declared in def: both jumps present.
        let both = resolved(resolve_dispatch(
            &Receiver::ComponentSlot {
                parent: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                slot: "weapon".into(),
                script_face: Some(ScriptFace::Cell),
            },
            "swing",
            Some(&host),
            Some(&comp),
            &py,
        ));
        assert_eq!(both.len(), 1);
        assert_eq!(both[0].py_file.as_deref(), Some("scripts/cell/Weapon.py"));
        assert_eq!(both[0].py_line, Some(70));
        assert_eq!(both[0].def_file.as_deref(), Some("Weapon.def"));
        assert!(both[0].exposed);
        // py-only: def fields honestly None, args taken from the class facts' parameters.
        let only = resolved(resolve_dispatch(
            &Receiver::ComponentSlot {
                parent: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                slot: "weapon".into(),
                script_face: Some(ScriptFace::Cell),
            },
            "polish",
            Some(&host),
            Some(&comp),
            &py,
        ));
        assert_eq!(only[0].def_file, None);
        assert_eq!(only[0].def_line, None);
        assert_eq!(only[0].py_line, Some(90));
        assert_eq!(only[0].args, vec!["self".to_string()]);
    }

    #[test]
    fn component_slot_local_base_face_fallthrough() {
        // baseapp local component: falls unconditionally to ScriptObject (entity_component.cpp:31-35),
        // resolved by the script face's (base) class.
        let py = StubPy(HashMap::new()).with(
            ScriptFace::Base,
            py_class("Bag", vec![py_method("open", 12)]),
        );
        let host = slot_host("bag", Some("Bag"));
        let cands = resolved(resolve_dispatch(
            &Receiver::ComponentSlot {
                parent: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                slot: "bag".into(),
                script_face: Some(ScriptFace::Base),
            },
            "open",
            Some(&host),
            Some(&EntitySnapshot::default()),
            &py,
        ));
        assert_eq!(cands[0].py_file.as_deref(), Some("scripts/base/Bag.py"));
        assert_eq!(cands[0].facet, Facet::Base);
    }

    #[test]
    fn component_slot_local_missing_script_or_method_is_unknown() {
        let host = slot_host("weapon", Some("Weapon"));
        let py = StubPy(HashMap::new());
        // local host lacks a script face.
        let no_face = resolve_dispatch(
            &Receiver::ComponentSlot {
                parent: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                slot: "weapon".into(),
                script_face: None,
            },
            "swing",
            Some(&host),
            None,
            &py,
        );
        assert!(unknown_reason(no_face).contains("缺脚本面"));
        // that face's script/class is missing.
        let no_class = resolve_dispatch(
            &Receiver::ComponentSlot {
                parent: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                slot: "weapon".into(),
                script_face: Some(ScriptFace::Cell),
            },
            "swing",
            Some(&host),
            None,
            &py,
        );
        assert!(unknown_reason(no_class).contains("脚本/类未解析到"));
        // class present but method absent.
        let py2 = StubPy(HashMap::new()).with(
            ScriptFace::Cell,
            py_class("Weapon", vec![py_method("other", 1)]),
        );
        let no_method = resolve_dispatch(
            &Receiver::ComponentSlot {
                parent: EntityRef::Local {
                    class: Some("Avatar".into()),
                },
                slot: "weapon".into(),
                script_face: Some(ScriptFace::Cell),
            },
            "swing",
            Some(&host),
            None,
            &py2,
        );
        assert!(unknown_reason(no_method).contains("该面类无 swing"));
    }
}
