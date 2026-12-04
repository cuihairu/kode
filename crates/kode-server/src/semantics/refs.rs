//! KSEM-RPC-01 role-typed reference types.
//!
//! Engine facts (kbe/src, line anchors in the local workspace `../kbengine`):
//! - **EntityCall = remote handle**, carrying `(componentID, entity id, call type)`,
//!   holds no target object, keeps nothing alive, no invalidation notification (`lib/entitydef/entity_call.h:15`);
//!   only methods declared in `.def` are callable; engine methods/properties are unreachable (api-core-concepts §1.1);
//! - **Seven call types** (`lib/common/common.h:283-291`): CELL/BASE/CLIENT +
//!   routing variants CELL_VIA_BASE/BASE_VIA_CELL/CLIENT_VIA_CELL/CLIENT_VIA_BASE;
//!   via only describes the **transport path**; the method table is still looked up by the target face (`entity_call.cpp:85-115`
//!   switch: CELL_VIA_BASE likewise findCellMethodDescription);
//! - **Face-hop rules** (`entity_call.cpp:136-168`): reading on an EntityCall
//!   `.cell`/`.base`/`.client`; the server side constructs a **new EntityCall** (same module → same entity
//!   type, `:166`; only base's own `cellEntityCall_` is rewritten in place on migration — see
//!   knowledge/entity-migration-and-cross-process-references.md §rule 2);
//!   the self-name gate blocks first (`:136 strcmp(ccattr, TO_NAME_TABLE[type_]`; fetching again on cell
//!   `.cell` is rejected as a no-op); client/bots component side returns its own handle as-is (`:171`);
//! - **Distinction between local Entity and EntityCall**: an in-process reference holds the entity object itself
//!   (engine API + full def method surface available); cross-process can only hold an EntityCall;
//! - **Value acceptance rules for the ENTITYCALL field type** (`lib/entitydef/datatype.cpp:1484`
//!   `EntityCallType::isSameType`): EntityCall instance, None, and actual Entity instance
//!   are all three accepted, the rest OUT_TYPE_ERROR; the field default is None (`:1506-1508`
//!   parseDefaultStr Py_RETURN_NONE);
//! - **Unknown concrete class is not guessed**: a def's ENTITYCALL field type itself does not specify Avatar etc.
//!   concrete entities (design §2 "ENTITYCALL type" row); [`EntityRef`]'s class is always
//!   Option; None stays None, never forging a concrete class name.
//!
//! Pure library surface (no RPC/no TS consumption): method/component-slot landing belongs to KSEM-RPC-04; self role
//! binding see [`bind_self_role`](RPC-02).

use super::id::Facet;

/// The seven ENTITYCALL_TYPE values (`lib/common/common.h:283-291`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CallType {
    Cell,
    Base,
    Client,
    CellViaBase,
    BaseViaCell,
    ClientViaCell,
    ClientViaBase,
}

impl CallType {
    /// Method-table attribution (`entity_call.cpp:85-115`): VIA variants likewise look up the target face's table.
    pub fn target_facet(self) -> Facet {
        match self {
            CallType::Cell | CallType::CellViaBase => Facet::Cell,
            CallType::Base | CallType::BaseViaCell => Facet::Base,
            CallType::Client | CallType::ClientViaCell | CallType::ClientViaBase => Facet::Client,
        }
    }

    /// Single-literal attribute name (`common.h:321` ENTITYCALL_TYPE_TO_NAME_TABLE; the EX table
    /// `:333` is the display face and does not participate in the self-name gate).
    pub fn table_name(self) -> &'static str {
        match self {
            CallType::Cell | CallType::CellViaBase => "cell",
            CallType::Base | CallType::BaseViaCell => "base",
            CallType::Client | CallType::ClientViaCell | CallType::ClientViaBase => "client",
        }
    }

    /// Face-hop (`entity_call.cpp:136-168`, server-side semantics): the self-name gate blocks same-face no-ops;
    /// the rest follow the source's three branches; combinations without a source rule → None (no guessing).
    pub fn hop(self, attr: &str) -> Option<CallType> {
        if attr == self.table_name() {
            return None;
        }
        match (self, attr) {
            (CallType::Cell, "base") => Some(CallType::BaseViaCell),
            (CallType::Cell, "client") => Some(CallType::ClientViaCell),
            (CallType::Base, "cell") => Some(CallType::CellViaBase),
            (CallType::Base, "client") => Some(CallType::ClientViaBase),
            // Direct-connect stripping: CELL_VIA_BASE takes .base → direct BASE; BASE_VIA_CELL takes
            // .cell → direct CELL (`:146-150`'s de-via branch).
            (CallType::CellViaBase, "base") => Some(CallType::Base),
            (CallType::BaseViaCell, "cell") => Some(CallType::Cell),
            // CLIENT handle face fetch: the default arm of the cell/base branches (`:144/:149` else).
            (CallType::Client, "cell") => Some(CallType::CellViaBase),
            (CallType::Client, "base") => Some(CallType::BaseViaCell),
            // CLIENT_VIA_* reuse the same three branches (neither BASE nor CELL takes the default arm).
            (CallType::ClientViaCell, "cell") | (CallType::ClientViaBase, "cell") => {
                Some(CallType::CellViaBase)
            }
            (CallType::ClientViaCell, "base") | (CallType::ClientViaBase, "base") => {
                Some(CallType::BaseViaCell)
            }
            // CELL_VIA_BASE takes .client / BASE_VIA_CELL takes .client: the client branch
            // only accepts BASE/CELL (`:151-156`) → mbtype=-1, falls back to the attribute-error tail (`:177`).
            _ => None,
        }
    }
}

/// Script value form (the object isSameType discriminates in `datatype.cpp:1484`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScriptValue {
    /// EntityCall instance (any call type).
    EntityCall,
    /// Actual Entity instance (PyObject_IsInstance "Entity").
    LocalEntity,
    /// Py_None。
    NoneLiteral,
    /// Everything else (int/str/dict/...).
    Other,
}

/// Role-typed entity reference (the three forms Python side can hold a reference in).
#[derive(Debug, Clone, PartialEq)]
pub enum EntityRef {
    /// Local entity object (same process; engine API + full def method surface available).
    Local { class: Option<String> },
    /// Remote EntityCall handle (only def-declared methods callable; class is Option, None is not guessed).
    Remote {
        class: Option<String>,
        call: CallType,
    },
    /// A definite None handed out by the engine (an unbound face such as `self.cell` with no cell;
    /// the ENTITYCALL field default, `datatype.cpp:1506-1508`).
    None,
}

/// Value acceptance for the ENTITYCALL field type (`datatype.cpp:1484-1505`): EntityCall,
/// None, and actual Entity are all three accepted; the rest OUT_TYPE_ERROR.
pub fn entity_call_field_accepts(value: ScriptValue) -> bool {
    matches!(
        value,
        ScriptValue::EntityCall | ScriptValue::LocalEntity | ScriptValue::NoneLiteral
    )
}

/// Entity script faces (layout `scripts/{base,cell,client}/<Name>.py`, KR-AUD-74;
/// the three face scripts of the same entity type each have different visible role attributes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScriptFace {
    Base,
    Cell,
    Client,
}

/// `self.<attr>` role binding result (a value exists only if the getter table has it; no such attribute on the face → None, no guessing).
#[derive(Debug, Clone, PartialEq)]
pub struct SelfRoleBinding {
    pub reference: EntityRef,
    /// Source-provable None: all role getters map NULL → S_Return(Py None) —
    /// a binding existing ≠ the face being currently bound (KSEM-CELL-11 same framing: one async create ≠ already held).
    pub none_possible: bool,
    /// Construction point/guard notes (for evidence; line anchors in `../kbengine`).
    pub note: &'static str,
}

/// Bind the `self.<attr>` role reference (query the engine per face per attribute, RPC-02).
///
/// Getter table (SCRIPT_GET_DECLARE): baseapp/entity.cpp:36-37 (`.cell`/`.client`,
/// **no `.base`** — itself is the base face); cellapp/entity.cpp:74-75 (`.base`/`.client`,
/// **no `.cell`**); lib/client_lib/entity.cpp:41-43 (`.base`/`.cell`/`.clientapp`,
/// **no `.client`** — `.clientapp` is the client app object, not a role reference).
///
/// Call type construction points:
/// - base `.cell` = CELL(baseapp/entity.cpp:1028 onGetCell;:1059 onLoseCell
///   released back to None); base `.client` = CLIENT (proxy.cpp:411 onGiveClientTo;
///   **only Proxy-family entities** have a client binding — baseapp/entity.cpp:157 notes "having
///   clientEntityCall_ implies proxy"; the two getters :752/:802 destroyed reads
///   AssertionError; cell/client face getters lack this guard);
/// - cell `.base` = BASE (cellapp/entity.cpp:4105; an entity with no base part → NULL);
///   cell `.client` = **CLIENT_VIA_BASE** — onGetWitness reads
///   `.client` via `baseEntityCall()` to construct (:2104-2110); the client connects to baseapp,
///   so cellapp-side calls must route via base; disconnect clears to NULL (:2211);
/// - client `.base` = BASE / `.cell` = CELL(lib/client_lib/clientobjectbase.cpp
///   :787/:860/:903, direct-connect type).
///
/// Other attribute names are not role references (component slots/methods/built-in attributes belong to their own batches); None, no guessing.
pub fn bind_self_role(
    face: ScriptFace,
    attr: &str,
    class: Option<&str>,
) -> Option<SelfRoleBinding> {
    let bind = |call: CallType, note: &'static str| {
        Some(SelfRoleBinding {
            reference: EntityRef::Remote {
                class: class.map(str::to_string),
                call,
            },
            none_possible: true,
            note,
        })
    };
    match (face, attr) {
        (ScriptFace::Base, "cell") => bind(
            CallType::Cell,
            "getter baseapp/entity.cpp:750;onGetCell :1028 构造 CELL,onLoseCell :1059 释放回 None;destroyed 读 AssertionError :752",
        ),
        (ScriptFace::Base, "client") => bind(
            CallType::Client,
            "getter baseapp/entity.cpp:800;proxy.cpp:411 onGiveClientTo 构造 CLIENT;仅 Proxy 系实体有绑定(baseapp/entity.cpp:157 注);destroyed 读 AssertionError :802",
        ),
        (ScriptFace::Cell, "base") => bind(
            CallType::Base,
            "getter cellapp/entity.cpp:391;:4105 构造 BASE;无 base 部件实体 → NULL;getter 无 destroyed 守卫",
        ),
        (ScriptFace::Cell, "client") => bind(
            CallType::ClientViaBase,
            "getter cellapp/entity.cpp:573;onGetWitness 经 baseEntityCall() 读 .client 构造 :2104-2110 → CLIENT_VIA_BASE(客户端连在 baseapp,经 base 路由);断连清 NULL :2211",
        ),
        (ScriptFace::Client, "base") => bind(
            CallType::Base,
            "getter lib/client_lib/entity.cpp:104;clientobjectbase.cpp:787 构造 BASE",
        ),
        (ScriptFace::Client, "cell") => bind(
            CallType::Cell,
            "getter lib/client_lib/entity.cpp:115;clientobjectbase.cpp:860/:903 构造 CELL",
        ),
        // base.base / cell.cell / client.client: no such attribute on the same face (itself is that face);
        // the client face's same-name is .clientapp (client app object, not a role reference).
        // Other attribute names (methods/component slots/built-in attributes) are not role references; they belong to their own batches.
        _ => None,
    }
}

// ---- RPC-03 reference alias propagation ----

/// Reference value carried by a local name.
#[derive(Debug, Clone, PartialEq)]
pub enum AliasValue {
    /// Definite reference (single).
    Ref(EntityRef),
    /// Merged multiple candidates (branches differ; order = branch order, dedupe preserves order; the consumer must not pick one
    /// as a definite object — no guessing by same-name method).
    Candidates(Vec<EntityRef>),
    /// Unknown origin (rebound to a non-reference form/cannot infer/merge contains an unknown branch) —
    /// **does not keep the old value**, no guessing (rebinding shadows, same semantics as the flow surface's "most recent write wins").
    Unknown(String),
}

/// Assignment source form (AST classification belongs to BAS-07 expr.rs; this is the reduced consumer surface).
#[derive(Debug, Clone, PartialEq)]
pub enum AliasSource {
    /// `self.<attr>`。
    SelfRole { attr: String },
    /// `<name>` (alias copy).
    LocalName { name: String },
    /// `<name>.<attr>` (face fetch after alias).
    LocalHop { name: String, attr: String },
    /// Literal/call/other forms (reason) — cannot infer means unknown.
    NonReference(String),
}

/// Local alias table: name → most recent binding.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AliasTable {
    latest: std::collections::HashMap<String, AliasValue>,
    order: Vec<String>,
}

impl AliasTable {
    /// Rebinding shadows: the old value is replaced (including replacement by Unknown), no looking back.
    pub fn assign(&mut self, name: impl Into<String>, value: AliasValue) {
        let name = name.into();
        if !self.latest.contains_key(&name) {
            self.order.push(name.clone());
        }
        self.latest.insert(name, value);
    }

    /// Most recent binding; unbound name → None (the caller handles honestly, no guessing).
    pub fn lookup(&self, name: &str) -> Option<&AliasValue> {
        self.latest.get(name)
    }

    /// `dst = <src>` propagation (self role/alias copy/alias face fetch/non-reference form).
    pub fn apply(
        &mut self,
        dst: &str,
        src: AliasSource,
        face: ScriptFace,
        self_class: Option<&str>,
    ) {
        let value = match src {
            AliasSource::SelfRole { attr } => match bind_self_role(face, &attr, self_class) {
                Some(binding) => AliasValue::Ref(binding.reference),
                None => AliasValue::Unknown(format!("self.{attr}:该面无此角色属性")),
            },
            AliasSource::LocalName { name } => match self.lookup(&name) {
                Some(v) => v.clone(),
                None => AliasValue::Unknown(format!("{name}:未绑定,不猜")),
            },
            AliasSource::LocalHop { name, attr } => match self.lookup(&name) {
                Some(AliasValue::Ref(r)) => match r.hop_attr(&attr) {
                    Some(hopped) => AliasValue::Ref(hopped),
                    None => AliasValue::Unknown(format!(
                        "{name}({}).{attr}:面跳无源码规则",
                        r.display()
                    )),
                },
                Some(AliasValue::Candidates(cands)) => {
                    let mut hopped: Vec<EntityRef> = Vec::new();
                    for c in cands {
                        if let Some(h) = c.hop_attr(&attr) {
                            if !hopped.contains(&h) {
                                hopped.push(h);
                            }
                        }
                    }
                    match hopped.len() {
                        1 => AliasValue::Ref(hopped.pop().expect("len==1")),
                        2.. => AliasValue::Candidates(hopped),
                        // All-candidate face-hop failure → unknown; do not fabricate a concrete call type.
                        0 => AliasValue::Unknown(format!("{name}.{attr}:全候选面跳无源码规则")),
                    }
                }
                Some(AliasValue::Unknown(reason)) => AliasValue::Unknown(reason.clone()),
                None => AliasValue::Unknown(format!("{name}:未绑定,不猜")),
            },
            AliasSource::NonReference(reason) => AliasValue::Unknown(reason),
        };
        self.assign(dst, value);
    }

    /// Branch merge: same name same value kept; differing values → Candidates (dedupe preserves order); either side containing
    /// Unknown → Unknown absorbs (candidates ∪ anything = anything, no pretending it is still definite); one side missing →
    /// the other side; both sides missing → missing.
    pub fn merge(left: &AliasTable, right: &AliasTable) -> AliasTable {
        let mut out = AliasTable::default();
        for name in &left.order {
            if let Some(rv) = right.lookup(name) {
                let lv = left.lookup(name).expect("order 与 latest 同步");
                out.assign(name.clone(), merge_value(lv, rv));
            } else {
                out.assign(
                    name.clone(),
                    left.latest.get(name).expect("order 同步").clone(),
                );
            }
        }
        for name in &right.order {
            if left.lookup(name).is_none() {
                out.assign(
                    name.clone(),
                    right.latest.get(name).expect("order 同步").clone(),
                );
            }
        }
        out
    }
}

fn merge_value(left: &AliasValue, right: &AliasValue) -> AliasValue {
    use AliasValue::{Candidates, Ref, Unknown};
    if left == right {
        return left.clone();
    }
    match (left, right) {
        (Unknown(reason), _) | (_, Unknown(reason)) => Unknown(reason.clone()),
        (Ref(a), Ref(b)) => Candidates(vec![a.clone(), b.clone()]),
        (Ref(a), Candidates(bs)) | (Candidates(bs), Ref(a)) => {
            // In or mode bs is always the Candidates side's candidate table; seed then fills in the other side.
            let mut all = bs.clone();
            if !all.contains(a) {
                all.push(a.clone());
            }
            Candidates(all)
        }
        (Candidates(as_), Candidates(bs)) => {
            let mut all = as_.clone();
            for b in bs {
                if !all.contains(b) {
                    all.push(b.clone());
                }
            }
            Candidates(all)
        }
    }
}

impl EntityRef {
    /// Face-hop attribute read (`.cell`/`.base`/`.client`): the server-side new EntityCall, same module
    /// construction (`entity_call.cpp:166`) → **class preserved as-is, unknown stays unknown**;
    /// the client/bots component side returns its own handle as-is (`:171`, call type unchanged; for this model
    /// equivalent to an unchanged reference — recorded in a comment, no separate form established). Local references/None do not undergo
    /// an EntityCall face-hop (local `self.base` etc. per-face bindings belong to RPC-02).
    pub fn hop_attr(&self, attr: &str) -> Option<EntityRef> {
        match self {
            EntityRef::Remote { class, call } => call.hop(attr).map(|c| EntityRef::Remote {
                class: class.clone(),
                call: c,
            }),
            _ => None,
        }
    }

    /// Human-readable (diagnostics/evidence; not an identity key). An unknown class is honestly marked `?`, never forged.
    pub fn display(&self) -> String {
        fn cls(c: &Option<String>) -> &str {
            c.as_deref().unwrap_or("?")
        }
        match self {
            EntityRef::Local { class } => format!("Entity<{}>", cls(class)),
            EntityRef::Remote { class, call } => {
                format!("EntityCall<{}@{}>", cls(class), call.table_name())
            }
            EntityRef::None => "None".to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_facet_via_routes_to_target_table() {
        // via only describes the transport path; the method table is looked up by the target face (entity_call.cpp:85-115).
        assert_eq!(CallType::Cell.target_facet(), Facet::Cell);
        assert_eq!(CallType::CellViaBase.target_facet(), Facet::Cell);
        assert_eq!(CallType::Base.target_facet(), Facet::Base);
        assert_eq!(CallType::BaseViaCell.target_facet(), Facet::Base);
        assert_eq!(CallType::Client.target_facet(), Facet::Client);
        assert_eq!(CallType::ClientViaCell.target_facet(), Facet::Client);
        assert_eq!(CallType::ClientViaBase.target_facet(), Facet::Client);
    }

    #[test]
    fn table_name_matches_common_h() {
        // common.h:321 TO_NAME_TABLE checked position by position (CELL_VIA_BASE="cell" etc.).
        assert_eq!(CallType::Cell.table_name(), "cell");
        assert_eq!(CallType::Base.table_name(), "base");
        assert_eq!(CallType::Client.table_name(), "client");
        assert_eq!(CallType::CellViaBase.table_name(), "cell");
        assert_eq!(CallType::BaseViaCell.table_name(), "base");
        assert_eq!(CallType::ClientViaCell.table_name(), "client");
        assert_eq!(CallType::ClientViaBase.table_name(), "client");
    }

    /// Full 7×3 matrix (entity_call.cpp:136-168 branch by branch; None = no source rule/self-name gate).
    #[test]
    fn hop_full_matrix_pinned() {
        type Row = [(CallType, &'static str, Option<CallType>); 3];
        let cell: Row = [
            (CallType::Cell, "cell", None), // self-name gate (:136)
            (CallType::Cell, "base", Some(CallType::BaseViaCell)),
            (CallType::Cell, "client", Some(CallType::ClientViaCell)),
        ];
        let base: Row = [
            (CallType::Base, "cell", Some(CallType::CellViaBase)),
            (CallType::Base, "base", None), // self-name gate
            (CallType::Base, "client", Some(CallType::ClientViaBase)),
        ];
        let client: Row = [
            (CallType::Client, "cell", Some(CallType::CellViaBase)), // default arm
            (CallType::Client, "base", Some(CallType::BaseViaCell)), // default arm
            (CallType::Client, "client", None),                      // self-name gate + branch -1
        ];
        let cell_via_base: Row = [
            (CallType::CellViaBase, "cell", None), // self-name gate (TO table="cell")
            (CallType::CellViaBase, "base", Some(CallType::Base)), // strip direct connect
            (CallType::CellViaBase, "client", None), // client branch only accepts BASE/CELL
        ];
        let base_via_cell: Row = [
            (CallType::BaseViaCell, "cell", Some(CallType::Cell)), // strip direct connect
            (CallType::BaseViaCell, "base", None),                 // self-name gate (TO table="base")
            (CallType::BaseViaCell, "client", None),               // client branch only accepts BASE/CELL
        ];
        let client_via_cell: Row = [
            (CallType::ClientViaCell, "cell", Some(CallType::CellViaBase)),
            (CallType::ClientViaCell, "base", Some(CallType::BaseViaCell)),
            (CallType::ClientViaCell, "client", None), // self-name gate
        ];
        let client_via_base: Row = [
            (CallType::ClientViaBase, "cell", Some(CallType::CellViaBase)),
            (CallType::ClientViaBase, "base", Some(CallType::BaseViaCell)),
            (CallType::ClientViaBase, "client", None), // self-name gate
        ];
        for row in [
            cell,
            base,
            client,
            cell_via_base,
            base_via_cell,
            client_via_cell,
            client_via_base,
        ] {
            for (from, attr, expected) in row {
                assert_eq!(from.hop(attr), expected, "{from:?}.{attr}");
            }
        }
    }

    #[test]
    fn hop_preserves_class_and_unknown_stays_unknown() {
        // Same-module construction (entity_call.cpp:166) → type preserved; unknown class stays unknown, no guessing.
        let known = EntityRef::Remote {
            class: Some("Avatar".into()),
            call: CallType::Cell,
        };
        match known.hop_attr("base") {
            Some(EntityRef::Remote { class, call }) => {
                assert_eq!(class.as_deref(), Some("Avatar"));
                assert_eq!(call, CallType::BaseViaCell);
            }
            other => panic!("expected Remote, got {other:?}"),
        }
        let unknown = EntityRef::Remote {
            class: None,
            call: CallType::Base,
        };
        assert_eq!(
            unknown.hop_attr("client"),
            Some(EntityRef::Remote {
                class: None,
                call: CallType::ClientViaBase
            }),
            "类未知必须保持 None,绝不伪造具体实体类(RPC-01 验收)"
        );
    }

    #[test]
    fn hop_only_on_remote() {
        // Local references/None do not undergo an EntityCall face-hop (local self role binding belongs to RPC-02).
        let local = EntityRef::Local {
            class: Some("Avatar".into()),
        };
        assert_eq!(local.hop_attr("cell"), None);
        assert_eq!(EntityRef::None.hop_attr("cell"), None);
    }

    #[test]
    fn entity_call_field_acceptance_per_source() {
        // datatype.cpp:1484-1505: EntityCall/None/Entity are all three accepted, the rest rejected.
        assert!(entity_call_field_accepts(ScriptValue::EntityCall));
        assert!(entity_call_field_accepts(ScriptValue::NoneLiteral));
        assert!(entity_call_field_accepts(ScriptValue::LocalEntity));
        assert!(!entity_call_field_accepts(ScriptValue::Other));
    }

    #[test]
    fn display_honest_unknown_class() {
        assert_eq!(
            EntityRef::Local {
                class: Some("Avatar".into())
            }
            .display(),
            "Entity<Avatar>"
        );
        assert_eq!(
            EntityRef::Remote {
                class: Some("Avatar".into()),
                call: CallType::CellViaBase
            }
            .display(),
            "EntityCall<Avatar@cell>"
        );
        assert_eq!(
            EntityRef::Remote {
                class: None,
                call: CallType::ClientViaBase
            }
            .display(),
            "EntityCall<?@client>",
            "类未知以 ? 标注,不伪造具体类"
        );
        assert_eq!(EntityRef::None.display(), "None");
    }

    // ---- RPC-02: self role reference binding ----

    #[test]
    fn self_role_table_pinned_per_face() {
        let class = || Some("Avatar".to_string());
        // base face: .cell=CELL / .client=CLIENT / .base none (itself is the base face).
        assert_eq!(
            bind_self_role(ScriptFace::Base, "cell", Some("Avatar")),
            Some(SelfRoleBinding {
                reference: EntityRef::Remote {
                    class: class(),
                    call: CallType::Cell
                },
                none_possible: true,
                note: bind_self_role(ScriptFace::Base, "cell", Some("Avatar"))
                    .unwrap()
                    .note,
            })
        );
        assert_eq!(
            bind_self_role(ScriptFace::Base, "client", Some("Avatar"))
                .unwrap()
                .reference,
            EntityRef::Remote {
                class: class(),
                call: CallType::Client
            }
        );
        assert_eq!(
            bind_self_role(ScriptFace::Base, "base", Some("Avatar")),
            None
        );
        // cell face: .base=BASE / .client=CLIENT_VIA_BASE (trap pin for routing via base)/
        // .cell none (itself is the cell face).
        assert_eq!(
            bind_self_role(ScriptFace::Cell, "base", Some("Avatar"))
                .unwrap()
                .reference,
            EntityRef::Remote {
                class: class(),
                call: CallType::Base
            }
        );
        assert_eq!(
            bind_self_role(ScriptFace::Cell, "client", Some("Avatar")).unwrap().reference,
            EntityRef::Remote { class: class(), call: CallType::ClientViaBase },
            "cellapp 的 self.client 必是 CLIENT_VIA_BASE(onGetWitness 经 baseEntityCall() 读 .client 构造),不是直连 CLIENT"
        );
        assert_eq!(
            bind_self_role(ScriptFace::Cell, "cell", Some("Avatar")),
            None
        );
        // client face: .base=BASE / .cell=CELL / .client none (.clientapp is a separate thing).
        assert_eq!(
            bind_self_role(ScriptFace::Client, "base", Some("Avatar"))
                .unwrap()
                .reference,
            EntityRef::Remote {
                class: class(),
                call: CallType::Base
            }
        );
        assert_eq!(
            bind_self_role(ScriptFace::Client, "cell", Some("Avatar"))
                .unwrap()
                .reference,
            EntityRef::Remote {
                class: class(),
                call: CallType::Cell
            }
        );
        assert_eq!(
            bind_self_role(ScriptFace::Client, "client", Some("Avatar")),
            None
        );
    }

    #[test]
    fn self_role_non_role_attr_not_guessed() {
        // Non-role attributes (methods/component slots/built-in) produce no binding, no guessing.
        assert_eq!(bind_self_role(ScriptFace::Cell, "addObject", None), None);
        assert_eq!(bind_self_role(ScriptFace::Base, "weapon", None), None);
        assert_eq!(bind_self_role(ScriptFace::Client, "clientapp", None), None);
    }

    #[test]
    fn self_role_binding_none_possible_everywhere() {
        // All role getters map NULL → S_Return(None): binding exists ≠ currently bound.
        for (face, attr) in [
            (ScriptFace::Base, "cell"),
            (ScriptFace::Base, "client"),
            (ScriptFace::Cell, "base"),
            (ScriptFace::Cell, "client"),
            (ScriptFace::Client, "base"),
            (ScriptFace::Client, "cell"),
        ] {
            let b = bind_self_role(face, attr, None).unwrap();
            assert!(b.none_possible, "{:?}.{}", face, attr);
            assert!(!b.note.is_empty(), "{:?}.{} 必须带构造点注记", face, attr);
        }
    }

    #[test]
    fn proven_forward_chains() {
        // Proven forwarding chain = self binding (construction site) composed with EntityCall face hop (entity_call.cpp).
        // cellapp:self.client(CLIENT_VIA_BASE).base → BASE_VIA_CELL (:149 else arm).
        let cell_client = bind_self_role(ScriptFace::Cell, "client", Some("Avatar")).unwrap();
        assert_eq!(
            cell_client.reference.hop_attr("base"),
            Some(EntityRef::Remote {
                class: Some("Avatar".into()),
                call: CallType::BaseViaCell
            })
        );
        // cellapp:self.client(CLIENT_VIA_BASE).cell → CELL_VIA_BASE ("cell" branch
        // default arm; TO table[CLIENT_VIA_BASE]="client" does not block .cell — what it blocks is .client).
        assert_eq!(
            cell_client.reference.hop_attr("cell"),
            Some(EntityRef::Remote {
                class: Some("Avatar".into()),
                call: CallType::CellViaBase
            })
        );
        // Same handle .client → self-name gate (TO table[CLIENT_VIA_BASE]="client") rejects → None.
        assert_eq!(cell_client.reference.hop_attr("client"), None);
        // baseapp:self.cell(CELL).client → CLIENT_VIA_CELL (:151-156 CELL arm).
        let base_cell = bind_self_role(ScriptFace::Base, "cell", Some("Avatar")).unwrap();
        assert_eq!(
            base_cell.reference.hop_attr("client"),
            Some(EntityRef::Remote {
                class: Some("Avatar".into()),
                call: CallType::ClientViaCell
            })
        );
        // baseapp:self.client(CLIENT).cell → CELL_VIA_BASE (:144 else arm).
        let base_client = bind_self_role(ScriptFace::Base, "client", Some("Avatar")).unwrap();
        assert_eq!(
            base_client.reference.hop_attr("cell"),
            Some(EntityRef::Remote {
                class: Some("Avatar".into()),
                call: CallType::CellViaBase
            })
        );
        // Nonexistent chain: baseapp self.cell is CELL, no .cell (self-name gate).
        assert_eq!(base_cell.reference.hop_attr("cell"), None);
    }

    #[test]
    fn self_role_class_unknown_preserved() {
        let b = bind_self_role(ScriptFace::Cell, "client", None).unwrap();
        assert_eq!(
            b.reference,
            EntityRef::Remote {
                class: None,
                call: CallType::ClientViaBase
            },
            "脚本面在但实体类未知 → class 保持 None 不猜"
        );
        assert_eq!(b.reference.display(), "EntityCall<?@client>");
    }

    // ---- RPC-03: reference alias propagation ----

    fn cell_face() -> ScriptFace {
        ScriptFace::Cell
    }

    #[test]
    fn alias_keeps_entity_and_role() {
        // peer = self.cell keeps entity/role (first sentence of RPC-03 acceptance; base face self.cell=CELL).
        let mut t = AliasTable::default();
        t.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "cell".into(),
            },
            ScriptFace::Base,
            Some("Avatar"),
        );
        assert_eq!(
            t.lookup("peer"),
            Some(&AliasValue::Ref(EntityRef::Remote {
                class: Some("Avatar".into()),
                call: CallType::Cell
            })),
            "别名必须保留实体与角色"
        );
    }

    #[test]
    fn alias_keeps_role_cellapp_client_via_base() {
        // peer = self.client on the cellapp face keeps CLIENT_VIA_BASE as-is.
        let mut t = AliasTable::default();
        t.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "client".into(),
            },
            cell_face(),
            Some("Avatar"),
        );
        assert_eq!(
            t.lookup("peer"),
            Some(&AliasValue::Ref(EntityRef::Remote {
                class: Some("Avatar".into()),
                call: CallType::ClientViaBase
            }))
        );
    }

    #[test]
    fn rebind_shadows_old_ref() {
        // Rebinding (including non-ref forms) shadows: the old reference must no longer be found.
        let mut t = AliasTable::default();
        t.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "client".into(),
            },
            cell_face(),
            Some("Avatar"),
        );
        assert!(matches!(t.lookup("peer"), Some(AliasValue::Ref(_))));
        t.apply(
            "peer",
            AliasSource::NonReference("字面量赋值:42".into()),
            cell_face(),
            Some("Avatar"),
        );
        assert_eq!(
            t.lookup("peer"),
            Some(&AliasValue::Unknown("字面量赋值:42".into())),
            "重绑定后必须查到新值(未知),绝不回落旧引用"
        );
    }

    #[test]
    fn alias_copy_and_hop() {
        let mut t = AliasTable::default();
        t.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "client".into(),
            },
            cell_face(),
            Some("Avatar"),
        );
        // p2 = peer → same reference.
        t.apply(
            "p2",
            AliasSource::LocalName {
                name: "peer".into(),
            },
            cell_face(),
            Some("Avatar"),
        );
        assert_eq!(t.lookup("p2"), t.lookup("peer"));
        // base2 = peer.base → CLIENT_VIA_BASE + base → BASE_VIA_CELL (proven chain via alias).
        t.apply(
            "base2",
            AliasSource::LocalHop {
                name: "peer".into(),
                attr: "base".into(),
            },
            cell_face(),
            Some("Avatar"),
        );
        assert_eq!(
            t.lookup("base2"),
            Some(&AliasValue::Ref(EntityRef::Remote {
                class: Some("Avatar".into()),
                call: CallType::BaseViaCell
            }))
        );
        // hop2 = p2.client → self-name gate (TO table[CLIENT_VIA_BASE]="client") rejects → Unknown.
        t.apply(
            "hop2",
            AliasSource::LocalHop {
                name: "p2".into(),
                attr: "client".into(),
            },
            cell_face(),
            Some("Avatar"),
        );
        assert!(
            matches!(t.lookup("hop2"), Some(AliasValue::Unknown(_))),
            "面跳被闸拒 → 未知,不造调用类型"
        );
    }

    #[test]
    fn unknown_receiver_not_guessed() {
        // Unknown receiver does not guess the object by same-name method: unbound name / non-ref origin → Unknown.
        let mut t = AliasTable::default();
        t.apply(
            "x",
            AliasSource::LocalName {
                name: "never_bound".into(),
            },
            cell_face(),
            None,
        );
        assert_eq!(
            t.lookup("x"),
            Some(&AliasValue::Unknown("never_bound:未绑定,不猜".into()))
        );
        // Face extraction on Unknown stays Unknown (the reason is not lost).
        t.apply(
            "y",
            AliasSource::LocalHop {
                name: "x".into(),
                attr: "base".into(),
            },
            cell_face(),
            None,
        );
        assert_eq!(
            t.lookup("y"),
            Some(&AliasValue::Unknown("never_bound:未绑定,不猜".into()))
        );
    }

    #[test]
    fn self_role_absent_on_face_is_unknown_not_ref() {
        // cell face self.cell has no such property → Unknown (this face has no such role property), not a reference.
        let mut t = AliasTable::default();
        t.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "cell".into(),
            },
            cell_face(),
            Some("Avatar"),
        );
        assert_eq!(
            t.lookup("peer"),
            Some(&AliasValue::Unknown("self.cell:该面无此角色属性".into()))
        );
    }

    #[test]
    fn merge_same_keeps_different_candidates() {
        // Merge: same value stays Ref; differing values → Candidates (order = branch order).
        let mut a = AliasTable::default();
        let mut b = AliasTable::default();
        a.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "client".into(),
            },
            cell_face(),
            Some("Avatar"),
        );
        b.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "client".into(),
            },
            cell_face(),
            Some("Avatar"),
        );
        let m = AliasTable::merge(&a, &b);
        assert!(
            matches!(m.lookup("peer"), Some(AliasValue::Ref(_))),
            "同值合流保持 Ref 不升级候选"
        );
        // Differing values: peer = cell face self.client (CLIENT_VIA_BASE) vs base face self.cell (CELL).
        let mut c = AliasTable::default();
        c.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "cell".into(),
            },
            ScriptFace::Base,
            Some("Avatar"),
        );
        let m2 = AliasTable::merge(&a, &c);
        match m2.lookup("peer") {
            Some(AliasValue::Candidates(v)) => {
                assert_eq!(v.len(), 2);
                assert_eq!(
                    v[0],
                    EntityRef::Remote {
                        class: Some("Avatar".into()),
                        call: CallType::ClientViaBase
                    }
                );
                assert_eq!(
                    v[1],
                    EntityRef::Remote {
                        class: Some("Avatar".into()),
                        call: CallType::Cell
                    }
                );
            }
            other => panic!("异值合流必须成候选,got {other:?}"),
        }
    }

    #[test]
    fn merge_unknown_dominates_and_single_side_passes() {
        // Either side Unknown → Unknown wins (candidates ∪ any = any, no faked certainty).
        let mut a = AliasTable::default();
        let mut b = AliasTable::default();
        a.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "client".into(),
            },
            cell_face(),
            Some("Avatar"),
        );
        b.apply(
            "peer",
            AliasSource::NonReference("分支内重绑定为调用结果".into()),
            cell_face(),
            Some("Avatar"),
        );
        let m = AliasTable::merge(&a, &b);
        assert_eq!(
            m.lookup("peer"),
            Some(&AliasValue::Unknown("分支内重绑定为调用结果".into()))
        );
        // Single-side binding: other side absent → original value passes (not dropped because another branch did not bind).
        let m2 = AliasTable::merge(&a, &AliasTable::default());
        assert_eq!(m2.lookup("peer"), a.lookup("peer"));
    }

    #[test]
    fn candidates_hop_collects_per_candidate() {
        // Candidate construction: branch a (base face) peer=self.cell → CELL; branch b (cell face)
        // peer=self.base → BASE, then peer=peer.cell → CELL_VIA_BASE (BASE.cell
        // routing arm). Merge yields two candidates [CELL, CELL_VIA_BASE].
        let mut a = AliasTable::default();
        a.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "cell".into(),
            },
            ScriptFace::Base,
            Some("Avatar"),
        );
        let mut b = AliasTable::default();
        b.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "base".into(),
            },
            ScriptFace::Cell,
            Some("Avatar"),
        );
        b.apply(
            "peer",
            AliasSource::LocalHop {
                name: "peer".into(),
                attr: "cell".into(),
            },
            ScriptFace::Cell,
            Some("Avatar"),
        );
        let mut t = AliasTable::merge(&a, &b);
        match t.lookup("peer") {
            Some(AliasValue::Candidates(v)) => assert_eq!(v.len(), 2, "合流必须双候选"),
            other => panic!("期望合流双候选,got {other:?}"),
        }
        // Face extraction .base: CELL.base → BASE_VIA_CELL, CELL_VIA_BASE.base → BASE (de-direct):
        // differing values → keep both candidates, no merge.
        t.apply(
            "hop",
            AliasSource::LocalHop {
                name: "peer".into(),
                attr: "base".into(),
            },
            ScriptFace::Base,
            Some("Avatar"),
        );
        match t.lookup("hop") {
            Some(AliasValue::Candidates(v)) => {
                assert_eq!(v.len(), 2);
                assert!(v.contains(&EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::Base
                }));
                assert!(v.contains(&EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::BaseViaCell
                }));
            }
            other => panic!("异 hop 结果必须保持候选,got {other:?}"),
        }
        // Single candidate converges: on .client CLIENT_VIA_BASE self-name gate rejects, CELL.client →
        // CLIENT_VIA_CELL → only one path succeeds → definite Ref.
        let mut c = AliasTable::default();
        let mut d = AliasTable::default();
        c.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "client".into(),
            },
            ScriptFace::Cell,
            Some("Avatar"),
        );
        d.apply(
            "peer",
            AliasSource::SelfRole {
                attr: "cell".into(),
            },
            ScriptFace::Base,
            Some("Avatar"),
        );
        let mut t2 = AliasTable::merge(&c, &d);
        t2.apply(
            "hop3",
            AliasSource::LocalHop {
                name: "peer".into(),
                attr: "client".into(),
            },
            ScriptFace::Cell,
            Some("Avatar"),
        );
        assert_eq!(
            t2.lookup("hop3"),
            Some(&AliasValue::Ref(EntityRef::Remote {
                class: Some("Avatar".into()),
                call: CallType::ClientViaCell
            })),
            "全候选仅一路 hop 成功 → 收敛 Ref"
        );
    }

    #[test]
    fn apply_local_hop_all_candidates_fail_and_unbound_name() {
        // All candidates fail the face hop (CELL/CELL_VIA_BASE taking .cell both self-name gate reject) → Unknown,
        // no fabricated concrete call type; unbound name face hop → Unknown (no guessing).
        let mut t = AliasTable::default();
        t.assign(
            "peer",
            AliasValue::Candidates(vec![
                EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::Cell,
                },
                EntityRef::Remote {
                    class: Some("Avatar".into()),
                    call: CallType::CellViaBase,
                },
            ]),
        );
        t.apply(
            "hop",
            AliasSource::LocalHop {
                name: "peer".into(),
                attr: "cell".into(),
            },
            ScriptFace::Base,
            Some("Avatar"),
        );
        assert!(matches!(
            t.lookup("hop"),
            Some(AliasValue::Unknown(reason))
                if reason.contains("全候选面跳无源码规则")
        ));
        t.apply(
            "loner",
            AliasSource::LocalHop {
                name: "absent".into(),
                attr: "cell".into(),
            },
            ScriptFace::Base,
            Some("Avatar"),
        );
        assert!(matches!(
            t.lookup("loner"),
            Some(AliasValue::Unknown(reason)) if reason.contains("未绑定,不猜")
        ));
    }

    #[test]
    fn merge_single_side_pass_and_candidate_union_faces() {
        // One side missing → the other side passes through (right-side-only names take the right.order re-scan arm);
        // Ref⊕Candidates / Candidates⊕Ref / Candidates⊕Candidates → candidate
        // union dedup keeping order (Candidates side first, Ref appended after; cross-side same-value dedup).
        let a = EntityRef::Remote {
            class: Some("Avatar".into()),
            call: CallType::Base,
        };
        let b = EntityRef::Remote {
            class: Some("Avatar".into()),
            call: CallType::Cell,
        };
        let c = EntityRef::Remote {
            class: Some("Avatar".into()),
            call: CallType::Client,
        };
        let d = EntityRef::Remote {
            class: Some("Monster".into()),
            call: CallType::ClientViaCell,
        };
        let mut left = AliasTable::default();
        left.assign("rc", AliasValue::Ref(a.clone()));
        left.assign("cr", AliasValue::Candidates(vec![b.clone(), c.clone()]));
        left.assign("cc", AliasValue::Candidates(vec![b.clone(), c.clone()]));
        left.assign("only_left", AliasValue::Ref(a.clone()));
        let mut right = AliasTable::default();
        right.assign("rc", AliasValue::Candidates(vec![b.clone(), c.clone()]));
        right.assign("cr", AliasValue::Ref(a.clone()));
        right.assign("cc", AliasValue::Candidates(vec![c.clone(), a.clone()]));
        right.assign("only_right", AliasValue::Ref(d.clone()));
        let t = AliasTable::merge(&left, &right);
        assert_eq!(t.lookup("only_left"), Some(&AliasValue::Ref(a.clone())));
        assert_eq!(t.lookup("only_right"), Some(&AliasValue::Ref(d.clone())));
        let want = AliasValue::Candidates(vec![b.clone(), c.clone(), a.clone()]);
        assert_eq!(
            t.lookup("rc"),
            Some(&want),
            "Ref⊕Candidates:Candidates 先,Ref 后补"
        );
        assert_eq!(
            t.lookup("cr"),
            Some(&want),
            "Candidates⊕Ref:同上(or 模式镜像)"
        );
        assert_eq!(
            t.lookup("cc"),
            Some(&want),
            "Candidates⊕Candidates:跨侧同值去重保序"
        );
    }
}
