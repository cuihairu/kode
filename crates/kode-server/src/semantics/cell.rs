//! KSEM-CELL-01 cellData field set.
//!
//! Engine facts (docs/design/kbengine-semantic-precision-and-process-flow.md §2,
//! kbe/src/server/baseapp/entity.cpp:238/250 `Entity::createCellData`):
//! - **Created only with a Cell part**: an entity with no cell face (no cell-domain properties, no cell methods,
//!   no component slots) gets no cellData from the engine — state [`CellDataStatus::NoCellPart`],
//!   field table always empty, never fabricated;
//! - **Fields come from Cell property descriptions**: domain-bit truth = [`kode_parser::model::flag_domains`]
//!   (common.h truth table, same source as the TS generated mirror; includes the KR-AUD-87 OWN_CLIENT/
//!   OTHER_CLIENTS);
//! - **Components build their own Cell data** (CELL-03): each component slot becomes a key under cellData, value =
//!   the component def's **Cell-side fields** sub-dict (cell domain only; BASE/CLIENT excluded);
//!   nested component sections expand recursively (cycle-safe + depth-bounded); slot declaration jump targets preserved
//!   ([`ComponentCellData::file`/`line`]);
//! - **Built-in keys** (CELL-02): position/direction register from a separate engine source
//!   ([`builtin_cell_fields`], def declarations cannot be required); other cellapp built-in properties
//!   (spaceID/controlledBy/topSpeed etc.) are not verified as cellData keys -> not in the table;
//! - **Script plane** (KR-AUD-74 layout): the engine loads the cell
//!   part script — the script universe is caller-provided (the TS-known workspace script set); when not provided the script plane
//!   is [`CellDataStatus::ScriptUnknown`] (honest; never guesses existence).
//!
//! Inheritance/interface expansion reuses BAS-05 [`super::snapshot::EntitySnapshot`] (expansion order
//! self -> parent chain -> interfaces; same-name multi-source goes into conflicts rather than picking one); this module only filters
//! out the cell face by domain bits.

use kode_parser::model::DefFile;

use super::facts::{Evidence, Fact, Origin};
use super::snapshot::{ComponentView, EntitySnapshot, PropertyView};
use kode_types::TypeGraph;

/// cellData structure state (missing Cell script / no Cell part are separate states, never mixed).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CellDataStatus {
    /// Cell part present and cell script present: the field table is the current def plane (component-slot expansion awaits CELL-03).
    Ready,
    /// No Cell part: the engine does not create cellData (entity.cpp createCellData builds it only with a part).
    NoCellPart,
    /// Cell part present but `scripts/cell/<Name>.py` missing (KR-AUD-74 layout).
    CellScriptMissing,
    /// Script universe not provided: the script plane is undecidable (honest degradation; never guesses existence).
    ScriptUnknown,
}

impl CellDataStatus {
    /// Stable string for the RPC/display plane (contract plane; consumers type-discriminate on it).
    pub fn as_str(&self) -> &'static str {
        match self {
            CellDataStatus::Ready => "ready",
            CellDataStatus::NoCellPart => "no-cell-part",
            CellDataStatus::CellScriptMissing => "cell-script-missing",
            CellDataStatus::ScriptUnknown => "script-unknown",
        }
    }
}

/// Script availability plane for entities (caller supplies the workspace-known script set; the engine does not re-read disk).
pub trait ScriptUniverse {
    /// Whether the cell part script exists (`scripts/cell/<Name>.py`, KR-AUD-74 layout).
    fn has_cell_script(&self, entity_name: &str) -> bool;
}

/// A set of script names (minimal [`ScriptUniverse`] implementation; name = entity name, case-sensitive).
#[derive(Debug, Clone, Default)]
pub struct ScriptNameSet {
    names: std::collections::BTreeSet<String>,
}

impl ScriptNameSet {
    pub fn from_names<I: IntoIterator<Item = String>>(names: I) -> Self {
        Self {
            names: names.into_iter().collect(),
        }
    }
}

impl ScriptUniverse for ScriptNameSet {
    fn has_cell_script(&self, entity_name: &str) -> bool {
        self.names.contains(entity_name)
    }
}

/// Initial shape of the engine built-in keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BuiltinShape {
    /// three-axis floats; position axis order x/y/z, direction axis order roll/pitch/yaw
    /// (engine table build same source: sm_0/1/2_position -> position.x/y/z,
    /// sm_0/1/2_direction -> direction.roll/pitch/yaw; script-visible type
    /// Vector3Like = Union[Tuple[float, float, float], Sequence[float]],
    /// corrected pyi _KBEngine_common.pyi:22).
    Vector3 { axes: [&'static str; 3] },
}

impl BuiltinShape {
    /// script-visible type display text (same labels as TS entityBuiltinProperties).
    pub fn type_label(&self) -> &'static str {
        match self {
            BuiltinShape::Vector3 { .. } => "Vector3Like",
        }
    }
}

/// engine builtin key (independent engine source; not a def declaration, def cannot be required).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltinField {
    pub name: &'static str,
    pub shape: BuiltinShape,
    /// engine evidence (file:line; createCellData stuffs this key into cellData on the engine face).
    pub source: &'static str,
}

/// engine builtin keys verified as cellData keys (**closed table**; additions enter only after engine source verification).
///
/// verification chain: design §2 (kbe/src/server/baseapp/entity.cpp:238/250
/// `Entity::createCellData` additionally adds position/direction) + engine table six columns
/// (EntityTableMysql,position x/y/z + direction roll/pitch/yaw)。
/// remaining cellapp builtin properties (spaceID/controlledBy/topSpeed/topSpeedY/layer/
/// volatileInfo/allClients/otherClients/isWitnessed/hasWitness/isOnGround,
/// TS entityBuiltinProperties.ts verified as **Entity properties**) not verified as
/// **cellData keys** -> never enter the table (no guessing; after verification add per CELL-02 criteria).
pub fn builtin_cell_fields() -> &'static [BuiltinField] {
    &[
        BuiltinField {
            name: "position",
            shape: BuiltinShape::Vector3 {
                axes: ["x", "y", "z"],
            },
            source: "server/baseapp/entity.cpp:250",
        },
        BuiltinField {
            name: "direction",
            shape: BuiltinShape::Vector3 {
                axes: ["roll", "pitch", "yaw"],
            },
            source: "server/baseapp/entity.cpp:250",
        },
    ]
}

/// component slot cellData expansion face (CELL-03: structure layer recursively resolving `cellData[component slot][field]`).
///
/// engine fact (design §2: components additionally build Cell data): each slot is keyed under cellData, value =
/// sub-dictionary of the component def's **Cell-side fields** (BASE/CLIENT domains excluded); the component def's
/// component section recurses further (nested slots). Declaration jump face (def/line of the slot name) kept — acceptance
/// criterion "keep the component declaration jump".
#[derive(Debug, Clone)]
pub struct ComponentCellData {
    /// slot name (the cellData key; the def component section label name).
    pub slot: String,
    /// component type name (declaration face component_type; missing -> None, fields not guessed).
    pub component_type: Option<String>,
    /// declaration jump face (def/line where the component declaration is).
    pub file: String,
    pub line: Option<usize>,
    /// component def's Cell-side fields (cell domain only; expansion order same as BAS-05; same-name multi-source
    /// entries each kept, none picked).
    pub fields: Vec<PropertyView>,
    /// nested component slot cell data (the component def's component section, expanded recursively).
    pub nested: Vec<ComponentCellData>,
    /// expansion facts (cycle/depth overflow/missing component def side; same family as snapshot issues).
    pub issues: Vec<Fact>,
}

/// component recursion depth bound (cycle safety double insurance: visited path primary, depth bound fallback that never hangs).
const COMPONENT_CELL_MAX_DEPTH: usize = 8;

fn expand_component_cell(
    slot: &ComponentView,
    resolve: &dyn super::snapshot::DefResolver,
    graph: &TypeGraph,
    root_id: kode_vfs::store::RootId,
    path: &mut Vec<String>,
    depth: usize,
) -> ComponentCellData {
    let mut issues = Vec::new();
    let (fields, nested) = match &slot.component_type {
        None => (Vec::new(), Vec::new()),
        Some(ct) if path.contains(ct) => {
            issues.push(issue_fact(
                &format!("component-cell-cycle:{ct}"),
                root_id,
                ct,
            ));
            (Vec::new(), Vec::new())
        }
        Some(ct) if depth >= COMPONENT_CELL_MAX_DEPTH => {
            issues.push(issue_fact("component-cell-depth-overflow", root_id, ct));
            (Vec::new(), Vec::new())
        }
        Some(ct) => match resolve.resolve(super::snapshot::ReferenceKind::Component, ct) {
            None => {
                // type not present: slot face kept, fields not fabricated (owner-level missing-component-type
                // already in shape.issues, not double-counted).
                (Vec::new(), Vec::new())
            }
            Some(component_def) => {
                let snap = EntitySnapshot::build(
                    component_def,
                    super::snapshot::ReferenceKind::Component,
                    resolve,
                    graph,
                    root_id,
                    ct,
                );
                let fields: Vec<PropertyView> = snap
                    .properties
                    .iter()
                    .filter(|p| p.domains.contains(&"cell"))
                    .cloned()
                    .collect();
                issues.extend(snap.issues);
                path.push(ct.clone());
                let nested: Vec<ComponentCellData> = snap
                    .components
                    .iter()
                    .map(|c| expand_component_cell(c, resolve, graph, root_id, path, depth + 1))
                    .collect();
                path.pop();
                (fields, nested)
            }
        },
    };
    ComponentCellData {
        slot: slot.name.clone(),
        component_type: slot.component_type.clone(),
        file: slot.file.clone(),
        line: slot.line,
        fields,
        nested,
        issues,
    }
}

/// cellData key source face (completion/jump consumption: which face provided the key).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum CellDataKeyKind {
    /// def field (cell domain; including inheritance/interface expansion sources).
    DefField,
    /// engine builtin key (CELL-02; position/direction).
    Builtin,
    /// component slot (fields nest further under cellData[slot], CELL-03).
    ComponentSlot,
}

/// cellData key view (key completion/jump/type consumption face).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellDataKeyView {
    pub key: String,
    pub kind: CellDataKeyKind,
    /// type display text (def field type / Vector3Like / component slot None).
    pub type_label: Option<String>,
    /// jump target (def declaration `{from}.def` / engine evidence / component declaration `{entity}.def`).
    pub source_file: Option<String>,
    pub source_line: Option<usize>,
}

/// effective cellData structure (def field face + engine builtin key face + component slot expansion face).
#[derive(Debug, Clone)]
pub struct CellDataShape {
    pub entity: String,
    pub status: CellDataStatus,
    /// engine effective Cell property table (expansion order self->parent chain->interface; cell domain only; same-name conflict items
    /// still each kept — none picked, the ruling face sees [`Self::conflict_names`]).
    pub fields: Vec<PropertyView>,
    /// same-name multi-source cell field names (conflict-keep candidates).
    pub conflict_names: Vec<String>,
    /// engine builtin key (present whenever a Cell part exists; engine-inserted itself, kept separate from the def field face, not mixed).
    pub builtins: Vec<&'static BuiltinField>,
    /// component slot (flat slot face: declaration order, same-order correspondence with [`Self::component_cells`]).
    pub component_slots: Vec<ComponentView>,
    /// component slot expansion face (CELL-03; `cellData[component slot][field]` structure).
    pub component_cells: Vec<ComponentCellData>,
    /// ruling facts (cell part basis/script face; same family as snapshot issues).
    pub issues: Vec<Fact>,
}

impl CellDataShape {
    /// built from the entity's own def + resolver (BAS-05 expansion semantics, cell domain filter).
    pub fn build(
        own: &DefFile,
        resolve: &dyn super::snapshot::DefResolver,
        graph: &TypeGraph,
        root_id: kode_vfs::store::RootId,
        entity_name: &str,
        scripts: Option<&dyn ScriptUniverse>,
    ) -> CellDataShape {
        let snap = EntitySnapshot::build(
            own,
            super::snapshot::ReferenceKind::Entity,
            resolve,
            graph,
            root_id,
            entity_name,
        );

        let fields: Vec<PropertyView> = snap
            .properties
            .iter()
            .filter(|p| p.domains.contains(&"cell"))
            .cloned()
            .collect();
        let conflict_names: Vec<String> = snap
            .conflicts
            .iter()
            .filter(|c| fields.iter().any(|f| f.name == c.name))
            .map(|c| c.name.clone())
            .collect();

        // Cell part ruling (def face): cell field / cell method, either means present; component slot
        // "additionally builds Cell data" (entity.cpp), slot present means potential nested face (fields belong to CELL-03).
        let has_cell_part =
            !fields.is_empty() || !snap.cell_methods.is_empty() || !snap.components.is_empty();

        let mut issues = snap.issues;
        let status = if !has_cell_part {
            // state is the conclusion: with no part the field table is always empty, yet ruling facts still leave a trace.
            issues.push(issue_fact("no-cell-part", root_id, entity_name));
            CellDataStatus::NoCellPart
        } else {
            match scripts {
                Some(u) => {
                    if u.has_cell_script(entity_name) {
                        CellDataStatus::Ready
                    } else {
                        issues.push(issue_fact(
                            &format!("missing-cell-script:{entity_name}"),
                            root_id,
                            entity_name,
                        ));
                        CellDataStatus::CellScriptMissing
                    }
                }
                None => CellDataStatus::ScriptUnknown,
            }
        };

        // builtin key: cellData is created only when a Cell part exists (entity.cpp:238/250), so
        // no part -> no builtin key; part present -> the engine-inserted key is always there (script face irrelevant — the script
        // being missing does not affect engine behavior, only the analysis-available surface).
        let builtins: Vec<&'static BuiltinField> = if has_cell_part {
            builtin_cell_fields().iter().collect()
        } else {
            Vec::new()
        };

        // component slot expansion (CELL-03): the slot is keyed under cellData, value = the component def's
        // cell-side field sub-dictionary; nested component sections recurse (cycle-safe + depth bound).
        let mut path: Vec<String> = vec![entity_name.to_string()];
        let component_cells: Vec<ComponentCellData> = snap
            .components
            .iter()
            .map(|c| expand_component_cell(c, resolve, graph, root_id, &mut path, 0))
            .collect();

        CellDataShape {
            entity: entity_name.to_string(),
            status,
            fields,
            conflict_names,
            builtins,
            component_slots: snap.components,
            component_cells,
            issues,
        }
    }

    /// key universe view (key completion/jump consumption face): def field -> builtin key -> component slot,
    /// each in its own declaration order, deterministic; source faces not mixed (kind distinguishes).
    pub fn key_views(&self) -> Vec<CellDataKeyView> {
        let mut views = Vec::new();
        for f in &self.fields {
            views.push(CellDataKeyView {
                key: f.name.clone(),
                kind: CellDataKeyKind::DefField,
                type_label: Some(f.ty.display()),
                source_file: Some(f.file.clone()),
                source_line: f.line,
            });
        }
        for b in &self.builtins {
            views.push(CellDataKeyView {
                key: b.name.to_string(),
                kind: CellDataKeyKind::Builtin,
                type_label: Some(b.shape.type_label().to_string()),
                source_file: Some(b.source.to_string()),
                source_line: None,
            });
        }
        for c in &self.component_cells {
            views.push(CellDataKeyView {
                key: c.slot.clone(),
                kind: CellDataKeyKind::ComponentSlot,
                type_label: c.component_type.clone(),
                source_file: Some(c.file.clone()),
                source_line: c.line,
            });
        }
        views
    }
}

fn issue_fact(reason: &str, _root: kode_vfs::store::RootId, entity: &str) -> Fact {
    Fact::new(reason.to_string(), Origin::unknown(reason)).with_evidence(Evidence::new(
        format!("{entity}.def"),
        None,
        None,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use kode_parser::model::{ComponentDef, MethodDef, PropertyDef};

    /// flags handed directly as normalized tokens (same face as the parser's normalization product).
    fn prop(name: &str, ty: &str, flags: &[&str]) -> PropertyDef {
        PropertyDef {
            name: name.into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 1,
            type_name: Some(ty.into()),
            type_refs: vec![ty.into()],
            of_ref: None,
            flags_raw: None,
            flags: flags.iter().map(|s| s.to_string()).collect(),
            default_value: None,
            detail_level: None,
            database_length: None,
            identifier: None,
            persistent: None,
            sensitive: false,
            extra_tags: vec![],
            children: vec![],
            array_element: None,
        }
    }

    fn method(name: &str) -> MethodDef {
        MethodDef {
            name: name.into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 2,
            args: vec![],
            arg_type_refs: vec![],
            return_type: None,
            exposed: false,
        }
    }

    fn def(parent: Option<&str>, interfaces: Vec<&str>, props: Vec<PropertyDef>) -> DefFile {
        DefFile {
            root_tag: Some("root".into()),
            parent: parent.map(|s| s.to_string()),
            interfaces: interfaces.into_iter().map(|s| s.to_string()).collect(),
            volatile: false,
            properties: props,
            components: vec![],
            base_methods: vec![],
            cell_methods: vec![],
            client_methods: vec![],
            extra_sections: vec![],
            diagnostics: vec![],
        }
    }

    use super::super::snapshot::ReferenceKind as K;
    const E: K = K::Entity;
    const I: K = K::Interface;
    const C: K = K::Component;

    struct DefMap(Vec<(super::super::snapshot::ReferenceKind, &'static str, DefFile)>);

    impl super::super::snapshot::DefResolver for DefMap {
        fn resolve(
            &self,
            kind: super::super::snapshot::ReferenceKind,
            name: &str,
        ) -> Option<&DefFile> {
            self.0
                .iter()
                .find(|(k, n, _)| *k == kind && *n == name)
                .map(|(_, _, d)| d)
        }
    }

    fn build(own: &DefFile, map: &DefMap, scripts: Option<&dyn ScriptUniverse>) -> CellDataShape {
        let g = TypeGraph::new();
        CellDataShape::build(own, map, &g, kode_vfs::store::RootId(1), "Avatar", scripts)
    }

    #[test]
    fn cell_fields_only_own_def() {
        let own = def(
            None,
            vec![],
            vec![
                prop("hp", "UINT16", &["CELL_PUBLIC"]),
                prop("level", "UINT8", &["BASE"]),
                prop("name", "STRING", &[]),
            ],
        );
        let map = DefMap(vec![]);
        let shape = build(&own, &map, None);
        let names: Vec<&str> = shape.fields.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["hp"], "仅 cell 域进字段表");
        assert!(shape.fields[0].domains.contains(&"cell"));
        assert_eq!(
            shape.status,
            CellDataStatus::ScriptUnknown,
            "脚本宇宙未供 → 诚实未知"
        );
    }

    #[test]
    fn own_client_flags_count_as_cell() {
        // KR-AUD-87: OWN_CLIENT/OTHER_CLIENTS are both in ENTITY_CELL_DATA_FLAGS.
        let own = def(None, vec![], vec![prop("gold", "UINT32", &["OWN_CLIENT"])]);
        let map = DefMap(vec![]);
        let shape = build(&own, &map, None);
        assert_eq!(shape.fields.len(), 1, "OWN_CLIENT 属 cell 面");
    }

    #[test]
    fn parent_and_interface_cell_fields_expanded() {
        let own = def(
            Some("Monster"),
            vec!["Mixin"],
            vec![prop("hp", "UINT16", &["CELL_PUBLIC"])],
        );
        let monster = def(
            None,
            vec![],
            vec![prop("speed", "FLOAT32", &["CELL_PRIVATE"])],
        );
        let mixin = def(None, vec![], vec![prop("soul", "INT32", &["CELL_PUBLIC"])]);
        let map = DefMap(vec![(E, "Monster", monster), (I, "Mixin", mixin)]);
        let shape = build(&own, &map, None);
        let names: Vec<&str> = shape.fields.iter().map(|f| f.name.as_str()).collect();
        // expansion order: own hp -> parent speed -> interface soul; sources kept.
        assert_eq!(names, ["hp", "speed", "soul"]);
        assert!(shape.fields[1].inherited);
        assert_eq!(shape.fields[1].from, "Monster");
        assert_eq!(shape.fields[2].from, "Mixin");
    }

    #[test]
    fn base_only_entity_has_no_cell_part() {
        let mut own = def(None, vec![], vec![prop("level", "UINT8", &["BASE"])]);
        own.base_methods = vec![method("tp")];
        let map = DefMap(vec![]);
        let shape = build(
            &own,
            &map,
            Some(&ScriptNameSet::from_names(vec!["Avatar".into()])),
        );
        assert_eq!(
            shape.status,
            CellDataStatus::NoCellPart,
            "无 cell 面 → 引擎不建 cellData"
        );
        assert!(shape.fields.is_empty());
        assert!(
            shape.issues.iter().any(|f| f.value == "no-cell-part"),
            "判定事实留痕"
        );
    }

    #[test]
    fn inherited_cell_method_counts_as_cell_part() {
        let own = def(Some("Monster"), vec![], vec![]);
        let mut monster = def(None, vec![], vec![]);
        monster.cell_methods = vec![method("tick")];
        let map = DefMap(vec![(E, "Monster", monster)]);
        let shape = build(&own, &map, None);
        assert_ne!(
            shape.status,
            CellDataStatus::NoCellPart,
            "继承的 cell 方法即部件"
        );
    }

    #[test]
    fn component_slot_is_cell_face_fields_pending() {
        let mut own = def(None, vec![], vec![]);
        own.components = vec![ComponentDef {
            name: "weapon".into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 3,
            component_type: Some("Weapon".into()),
            persistent: Some(false),
        }];
        let map = DefMap(vec![]);
        let shape = build(&own, &map, None);
        assert_ne!(
            shape.status,
            CellDataStatus::NoCellPart,
            "组件另建 Cell 数据 → 非「无部件」"
        );
        assert_eq!(
            shape.component_slots.len(),
            1,
            "槽面登记,字段展开归 CELL-03"
        );
        assert!(shape.fields.is_empty());
    }

    #[test]
    fn missing_cell_script_is_its_own_status() {
        let own = def(None, vec![], vec![prop("hp", "UINT16", &["CELL_PUBLIC"])]);
        let map = DefMap(vec![]);
        // script universe exists but no Avatar -> missing Cell script (neither Ready nor unknown).
        let scripts = ScriptNameSet::from_names(vec!["Other".into()]);
        let shape = build(&own, &map, Some(&scripts));
        assert_eq!(shape.status, CellDataStatus::CellScriptMissing);
        assert!(!shape.fields.is_empty(), "def 面字段表仍构建,状态另记");
        assert!(shape
            .issues
            .iter()
            .any(|f| f.value == "missing-cell-script:Avatar"));
    }

    #[test]
    fn ready_when_cell_script_present() {
        let own = def(None, vec![], vec![prop("hp", "UINT16", &["CELL_PUBLIC"])]);
        let map = DefMap(vec![]);
        let scripts = ScriptNameSet::from_names(vec!["Avatar".into()]);
        let shape = build(&own, &map, Some(&scripts));
        assert_eq!(shape.status, CellDataStatus::Ready);
    }

    #[test]
    fn cell_field_conflict_keeps_all_candidates() {
        let own = def(
            None,
            vec!["Mixin"],
            vec![prop("x", "INT32", &["CELL_PUBLIC"])],
        );
        let mixin = def(None, vec![], vec![prop("x", "STRING", &["CELL_PUBLIC"])]);
        let map = DefMap(vec![(I, "Mixin", mixin)]);
        let shape = build(&own, &map, None);
        assert_eq!(shape.fields.len(), 2, "同名冲突项逐条保留,不任取");
        assert_eq!(shape.conflict_names, ["x"]);
    }

    #[test]
    fn builtin_registry_is_verified_closed_set() {
        let reg = builtin_cell_fields();
        let names: Vec<&str> = reg.iter().map(|b| b.name).collect();
        assert_eq!(
            names,
            ["position", "direction"],
            "封闭表=已核对集;其余内建未核对不入"
        );
        assert!(
            reg.iter().all(|b| b.source.contains("entity.cpp")),
            "内建键带引擎取证"
        );
    }

    #[test]
    fn builtin_axes_pin_engine_column_truth() {
        let reg = builtin_cell_fields();
        let pos = reg.iter().find(|b| b.name == "position").unwrap();
        let dir = reg.iter().find(|b| b.name == "direction").unwrap();
        assert_eq!(
            pos.shape,
            BuiltinShape::Vector3 {
                axes: ["x", "y", "z"]
            }
        );
        assert_eq!(
            dir.shape,
            BuiltinShape::Vector3 {
                axes: ["roll", "pitch", "yaw"]
            }
        );
        assert_eq!(pos.shape.type_label(), "Vector3Like");
    }

    #[test]
    fn builtins_present_only_with_cell_part() {
        let cell_own = def(None, vec![], vec![prop("hp", "UINT16", &["CELL_PUBLIC"])]);
        let map = DefMap(vec![]);
        let with = build(&cell_own, &map, None);
        assert_eq!(
            with.builtins.len(),
            2,
            "有部件 → 引擎自塞键恒在(与脚本面无关)"
        );

        let mut base_own = def(None, vec![], vec![prop("level", "UINT8", &["BASE"])]);
        base_own.base_methods = vec![method("tp")];
        let without = build(
            &base_own,
            &map,
            Some(&ScriptNameSet::from_names(vec!["Avatar".into()])),
        );
        assert_eq!(without.status, CellDataStatus::NoCellPart);
        assert!(
            without.builtins.is_empty(),
            "无部件 → 引擎不建 cellData,无内建键"
        );
    }

    #[test]
    fn builtins_stay_engine_face_not_def_fields() {
        let own = def(None, vec![], vec![prop("hp", "UINT16", &["CELL_PUBLIC"])]);
        let map = DefMap(vec![]);
        let shape = build(&own, &map, None);
        assert!(
            shape.fields.iter().all(|f| f.name != "position"),
            "def 字段面不含内建键"
        );
        assert!(
            shape.builtins.iter().all(|b| b.name != "hp"),
            "内建键面不含 def 字段"
        );
    }

    fn component(name: &str, component_type: Option<&str>, line: usize) -> ComponentDef {
        ComponentDef {
            name: name.into(),
            name_span: kode_parser::Span::new(0, 0),
            line,
            component_type: component_type.map(|s| s.to_string()),
            persistent: None,
        }
    }

    #[test]
    fn component_slot_expands_only_cell_fields() {
        let mut weapon = def(
            None,
            vec![],
            vec![
                prop("ammo", "UINT16", &["CELL_PUBLIC"]),
                prop("skin", "STRING", &["BASE"]),
                prop("uid", "UINT64", &["BASE_AND_CLIENT"]),
            ],
        );
        weapon.base_methods = vec![method("onAttach")];
        let mut own = def(None, vec![], vec![]);
        own.components = vec![component("weapon", Some("Weapon"), 3)];
        let map = DefMap(vec![(C, "Weapon", weapon)]);
        let shape = build(&own, &map, None);
        assert_eq!(shape.component_cells.len(), 1);
        let cell = &shape.component_cells[0];
        // only component Cell-side fields enter the sub-dictionary: ammo in, skin/uid (BASE domain) out;
        // the component def's base methods do not participate (only cell methods count as the part).
        let names: Vec<&str> = cell.fields.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["ammo"], "仅组件 Cell 侧字段");
        assert_eq!(cell.slot, "weapon");
        assert_eq!(cell.component_type.as_deref(), Some("Weapon"));
    }

    #[test]
    fn component_declaration_jump_face_preserved() {
        let mut own = def(None, vec![], vec![]);
        own.components = vec![component("weapon", Some("Weapon"), 7)];
        let map = DefMap(vec![]);
        let shape = build(&own, &map, None);
        let cell = &shape.component_cells[0];
        assert_eq!(cell.file, "Avatar.def", "槽声明跳转=组件声明 def");
        assert_eq!(cell.line, Some(7));
    }

    #[test]
    fn nested_component_recursion() {
        // Weapon component section further mounts Sight -> cellData["weapon"]["sight"] recursion.
        let mut sight = def(
            None,
            vec![],
            vec![prop("zoom", "FLOAT32", &["CELL_PUBLIC"])],
        );
        sight.cell_methods = vec![method("track")];
        let mut weapon = def(None, vec![], vec![prop("ammo", "UINT16", &["CELL_PUBLIC"])]);
        weapon.components = vec![component("sight", Some("Sight"), 5)];
        let mut own = def(None, vec![], vec![]);
        own.components = vec![component("weapon", Some("Weapon"), 3)];
        let map = DefMap(vec![(C, "Weapon", weapon), (C, "Sight", sight)]);
        let shape = build(&own, &map, None);
        let weapon_cell = &shape.component_cells[0];
        assert_eq!(weapon_cell.nested.len(), 1, "嵌套槽递归展开");
        let sight_cell = &weapon_cell.nested[0];
        assert_eq!(sight_cell.slot, "sight");
        assert_eq!(sight_cell.fields[0].name, "zoom");
        assert_eq!(sight_cell.fields[0].from, "Sight", "来源=组件 def");
    }

    #[test]
    fn component_cycle_is_diagnosed_not_hang() {
        // Weapon mounts Mount, Mount mounts Weapon (component section cycle) -> record the fact, no hang.
        let mut weapon = def(None, vec![], vec![prop("ammo", "UINT16", &["CELL_PUBLIC"])]);
        weapon.components = vec![component("mount", Some("Mount"), 4)];
        let mut mount = def(None, vec![], vec![]);
        mount.components = vec![component("weapon", Some("Weapon"), 4)];
        let mut own = def(None, vec![], vec![]);
        own.components = vec![component("weapon", Some("Weapon"), 3)];
        let map = DefMap(vec![(C, "Weapon", weapon), (C, "Mount", mount)]);
        let shape = build(&own, &map, None);
        // the cycle closes where the Mount section remounts Weapon: path=[Avatar,Weapon,Mount],Weapon
        // already in -> the cycle is recorded on the weapon slot expansion (Avatar>weapon>mount>weapon).
        let mount_cell = &shape.component_cells[0].nested[0];
        assert!(
            mount_cell.nested[0]
                .issues
                .iter()
                .any(|f| f.value.contains("component-cell-cycle")),
            "环记事实"
        );
        assert!(mount_cell.nested[0].fields.is_empty(), "环内不 hang 不展开");
    }

    #[test]
    fn component_type_missing_or_untyped_no_fields_fabricated() {
        // component type not present / component section has no type: slot face kept, fields not fabricated.
        let mut own = def(None, vec![], vec![]);
        own.components = vec![
            component("weapon", Some("Ghost"), 3),
            component("raw", None, 4),
        ];
        let map = DefMap(vec![]);
        let shape = build(&own, &map, None);
        assert_eq!(shape.component_cells.len(), 2);
        assert!(
            shape.component_cells[0].fields.is_empty(),
            "类型缺 → 不造字段"
        );
        assert!(
            shape.component_cells[1].fields.is_empty(),
            "无类型 → 不造字段"
        );
        assert!(shape.component_cells[1].component_type.is_none());
    }

    #[test]
    fn component_fields_expand_parent_and_interfaces() {
        // the component def's inheritance/interface cell fields are expanded too (BAS-05 expansion semantics reused).
        let mut weapon = def(
            Some("WeaponBase"),
            vec![],
            vec![prop("ammo", "UINT16", &["CELL_PUBLIC"])],
        );
        weapon.components = vec![];
        let mut weapon_base = def(
            None,
            vec![],
            vec![prop("durability", "UINT16", &["CELL_PUBLIC"])],
        );
        weapon_base.components = vec![];
        let mut own = def(None, vec![], vec![]);
        own.components = vec![component("weapon", Some("Weapon"), 3)];
        let map = DefMap(vec![(C, "Weapon", weapon), (C, "WeaponBase", weapon_base)]);
        let shape = build(&own, &map, None);
        let names: Vec<&str> = shape.component_cells[0]
            .fields
            .iter()
            .map(|f| f.name.as_str())
            .collect();
        assert_eq!(names, ["ammo", "durability"], "组件字段含继承面");
        assert!(shape.component_cells[0].fields[1].inherited);
    }
}
