//! BAS-05 effective entity declaration snapshot.
//!
//! Expands the entity's own `.def` + Parent/Interfaces/component definitions into an [`EntitySnapshot`]:
//! - inheritance chain (cycle detection, including self-cycles — never hangs);
//! - interface expansion (method/property contributions);
//! - component slots (component_type resolution);
//! - overrides and clash records (**never silently choose just one candidate** — when one property or method name comes from several origins
//!   all are kept in `conflicts`, so consumers can show candidates instead of blindly taking the first);
//! - missing (unregistered parent/interface) and cycles → diagnostic facts (honest, no faked completion).

use std::collections::BTreeMap;

use kode_parser::model::{flag_domains, DefFile};

use super::facts::{Evidence, Fact, Origin};
use super::id::Facet;
use super::types::SemType;

/// Property view (source preserved).
#[derive(Debug, Clone, PartialEq)]
pub struct PropertyView {
    pub name: String,
    pub ty: SemType,
    /// Declaring source symbol path (`Avatar/Properties/hp` etc.; nullable).
    pub symbol: Option<String>,
    pub file: String,
    pub line: Option<usize>,
    /// Whether inherited (not declared by itself).
    pub inherited: bool,
    /// Source name (`Avatar`/`Mixin`/parent entity name).
    pub from: String,
    /// Domain position (base/cell/client; truth values from [`kode_parser::model::flag_domains`],
    /// no Flags → empty). The CELL-01 cellData field surface filters on this.
    pub domains: Vec<&'static str>,
}

/// Method view (faceted by role).
#[derive(Debug, Clone, PartialEq)]
pub struct MethodView {
    pub name: String,
    pub facet: Facet,
    pub args: Vec<String>,
    pub exposed: bool,
    pub file: String,
    pub line: Option<usize>,
    pub from: String,
}

/// Component slot view.
#[derive(Debug, Clone, PartialEq)]
pub struct ComponentView {
    pub name: String,
    pub component_type: Option<String>,
    pub persistent: Option<bool>,
    /// Declaring source def (`Avatar.def`; jump target — CELL-03 keeps component-declaration jumps).
    pub file: String,
    pub line: Option<usize>,
}

/// Conflicts (multiple candidates; never arbitrarily pick one).
#[derive(Debug, Clone, PartialEq)]
pub struct Conflict {
    /// Conflicting item name (property/method name).
    pub name: String,
    /// All candidate sources (in expansion order).
    pub candidates: Vec<String>,
    pub reason: String,
}

/// Effective entity declaration snapshot.
#[derive(Debug, Clone, Default)]
pub struct EntitySnapshot {
    /// Inheritance chain (self first; cycles/missing recorded separately as status facts).
    pub parent_chain: Vec<String>,
    /// Expanded interface names (deduped, order preserved).
    pub interfaces: Vec<String>,
    pub properties: Vec<PropertyView>,
    pub base_methods: Vec<MethodView>,
    pub cell_methods: Vec<MethodView>,
    pub client_methods: Vec<MethodView>,
    pub components: Vec<ComponentView>,
    /// Several claimants (one item name declared by more than one origin).
    pub conflicts: Vec<Conflict>,
    /// Diagnostic facts (missing parent/interface, cycles, unresolved component types).
    pub issues: Vec<Fact>,
}

/// def reference category (KBEngine pools by category: entities/interfaces/components each live in dedicated directories; the engine's
/// Parent recursion stays in the current pool — an entity under entities/ finds entity parents, one under components/
/// finds component parents, never crossing pools; entitydef.cpp:586/:681/:907/:774).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReferenceKind {
    /// Entity defs (scripts/entities/*.def; Parent references the same kind).
    Entity,
    /// Interface defs (scripts/interfaces/*.def; `<Implements>` references).
    Interface,
    /// Component defs (scripts/components/*.def; `<Components>` slot type references).
    Component,
}

/// def name → def file resolver (object-safe; borrows the caller's defs, no 'static required).
///
/// Resolution is partitioned by reference category: identically named entries across the pools never reference each other — a pool without that name
/// it returns None (honest miss), never borrowing candidates from a foreign pool.
pub trait DefResolver {
    fn resolve(&self, kind: ReferenceKind, name: &str) -> Option<&DefFile>;
}

impl EntitySnapshot {
    /// Build a snapshot.
    ///
    /// - `own` the entity's own DefFile; `own_kind` its own category (the parent chain resolves in that pool —
    ///   engine entity parents find entities, component parents find components, entitydef.cpp:907/:774);
    /// - `resolve` fetches defs by name (parent/interface/component type; missing returns None → honest miss);
    /// - `graph` type graph (property type resolution);
    /// - `root_id`/`entity_name` for identity evidence.
    pub fn build(
        own: &DefFile,
        own_kind: ReferenceKind,
        resolve: &dyn DefResolver,
        graph: &kode_types::TypeGraph,
        root_id: kode_vfs::store::RootId,
        entity_name: &str,
    ) -> EntitySnapshot {
        let mut snap = EntitySnapshot::default();
        // Source dedup keys on the composite (category, name): after pooling, a same-named parent entity and a same-named interface are two
        // distinct sources that do not swallow each other (in-pool duplicates/cycles still hit by composite key).
        let mut visited: Vec<(ReferenceKind, String)> = Vec::new();

        // Inheritance chain (with self-cycle detection).
        let mut chain = vec![entity_name.to_string()];
        let mut cur = own.parent.clone();
        let mut cycle = false;
        let mut depth = 0;
        while let Some(p) = cur {
            depth += 1;
            if depth > 64 {
                snap.issues.push(issue_fact(
                    &format!("inheritance-chain-overflow:{entity_name}"),
                    root_id,
                    entity_name,
                ));
                break;
            }
            if p == entity_name || chain.contains(&p) {
                cycle = true;
                chain.push(p);
                break;
            }
            chain.push(p.clone());
            cur = resolve.resolve(own_kind, &p).and_then(|d| d.parent.clone());
        }
        snap.parent_chain = chain;
        if cycle {
            snap.issues.push(issue_fact(
                &format!("inheritance-cycle:{entity_name}"),
                root_id,
                entity_name,
            ));
        }
        if let Some(p) = &own.parent {
            if resolve.resolve(own_kind, p).is_none() {
                snap.issues.push(issue_fact(
                    &format!("missing-parent:{p}"),
                    root_id,
                    entity_name,
                ));
            }
        }

        // Collect source definitions (self + parent chain + interfaces; order preserved).
        let mut sources: Vec<(String, &DefFile)> = Vec::new();

        visited.push((own_kind, entity_name.to_string()));
        sources.push((entity_name.to_string(), own));
        for name in snap.parent_chain.iter().skip(1) {
            let key = (own_kind, name.clone());
            if visited.contains(&key) {
                continue;
            }
            if let Some(d) = resolve.resolve(own_kind, name) {
                visited.push(key);
                sources.push((name.clone(), d));
            }
        }
        for name in &own.interfaces {
            snap.interfaces.push(name.clone());
            let key = (ReferenceKind::Interface, name.clone());
            if visited.contains(&key) {
                snap.issues.push(issue_fact(
                    &format!("interface-cycle-or-duplicate:{name}"),
                    root_id,
                    entity_name,
                ));
                continue;
            }
            match resolve.resolve(ReferenceKind::Interface, name) {
                Some(d) => {
                    visited.push(key);
                    sources.push((name.clone(), d));
                }
                None => snap.issues.push(issue_fact(
                    &format!("missing-interface:{name}"),
                    root_id,
                    entity_name,
                )),
            }
        }

        // Properties: expand in source order; same name from multiple sources → conflict (no arbitrary pick).
        let mut prop_seen: BTreeMap<&str, Vec<String>> = BTreeMap::new();
        for (from, def) in &sources {
            let own_decl = from == entity_name;
            for p in &def.properties {
                let entry = prop_seen.entry(p.name.as_str()).or_default();
                if !entry.contains(from) {
                    entry.push(from.clone());
                }
                let ty = match &p.type_name {
                    Some(tn) => SemType::from_type_graph(graph, tn, 4),
                    None => SemType::Unknown("no-type".into()),
                };
                snap.properties.push(PropertyView {
                    name: p.name.clone(),
                    ty,
                    symbol: Some(format!("{from}/Properties/{}", p.name)),
                    file: format!("{from}.def"),
                    line: Some(p.line),
                    inherited: !own_decl,
                    from: from.clone(),
                    domains: flag_domains(&p.flags),
                });
            }
        }
        for (name, froms) in &prop_seen {
            if froms.len() > 1 {
                snap.conflicts.push(Conflict {
                    name: (*name).to_string(),
                    candidates: froms.clone(),
                    reason: "property-defined-in-multiple-sources".into(),
                });
            }
        }

        // Methods (per face): same name from multiple sources → conflict.
        for (facet, _list) in [
            (Facet::Base, &own.base_methods),
            (Facet::Cell, &own.cell_methods),
            (Facet::Client, &own.client_methods),
        ] {
            let mut seen: BTreeMap<&str, Vec<String>> = BTreeMap::new();
            let mut views = Vec::new();
            for (from, def) in &sources {
                let method_list = match facet {
                    Facet::Base => &def.base_methods,
                    Facet::Cell => &def.cell_methods,
                    Facet::Client => &def.client_methods,
                };
                for m in method_list {
                    let entry = seen.entry(m.name.as_str()).or_default();
                    if !entry.contains(from) {
                        entry.push(from.clone());
                    }
                    views.push(MethodView {
                        name: m.name.clone(),
                        facet,
                        args: m.args.clone(),
                        exposed: m.exposed,
                        file: format!("{from}.def"),
                        line: Some(m.line),
                        from: from.clone(),
                    });
                }
            }
            for (name, froms) in &seen {
                if froms.len() > 1 {
                    snap.conflicts.push(Conflict {
                        name: (*name).to_string(),
                        candidates: froms.clone(),
                        reason: "method-defined-in-multiple-sources".into(),
                    });
                }
            }
            match facet {
                Facet::Base => snap.base_methods = views,
                Facet::Cell => snap.cell_methods = views,
                Facet::Client => snap.client_methods = views,
            }
        }

        // Component slots: the engine loads each source's <Components> into the same ScriptDefModule — interfaces
        // first (entitydef.cpp:351→:616, same module), self next (:363), parent chain last
        // (loadParentClass :372 recursively loadDefInfo :915, same module);
        // addComponentDescription directly overwrites a same-named slot (scriptdef_module.cpp:1070
        // map assignment) = later load wins → the deepest ancestor definition in load order wins. Previously only the own
        // def was merged: slots declared by parent entities/interfaces did not exist in the snapshot, and the rpc structural guard misreported
        // legal engine dispatches as "slot not declared" (deep-audit-4 evidence). Same name from multiple sources records a conflict (same as properties/
        // methods); missing component types are registered per source — the engine still attaches properties to overwritten slots
        // (entitydef.cpp:742 addComponentProperty), so overwriting grants no exemption from checks.
        // Interfaces of parent entities are not expanded (the model-side parent.interfaces is unresolved, consistent with the property/method
        // source criterion).
        let mut comp_sources: Vec<(String, &DefFile)> = Vec::new();
        for name in &own.interfaces {
            if let Some(d) = resolve.resolve(ReferenceKind::Interface, name) {
                comp_sources.push((name.clone(), d));
            }
        }
        comp_sources.push((entity_name.to_string(), own));
        for name in snap.parent_chain.iter().skip(1) {
            if let Some(d) = resolve.resolve(own_kind, name) {
                comp_sources.push((name.clone(), d));
            }
        }
        let mut comp_seen: BTreeMap<&str, Vec<String>> = BTreeMap::new();
        let mut comp_winner: std::collections::HashMap<&str, ComponentView> =
            std::collections::HashMap::new();
        let mut comp_order: Vec<&str> = Vec::new();
        for (from, def) in &comp_sources {
            for c in &def.components {
                let entry = comp_seen.entry(c.name.as_str()).or_default();
                if !entry.contains(from) {
                    entry.push(from.clone());
                }
                if !comp_order.contains(&c.name.as_str()) {
                    comp_order.push(c.name.as_str());
                }
                if let Some(ct) = &c.component_type {
                    if resolve.resolve(ReferenceKind::Component, ct).is_none() {
                        snap.issues.push(issue_fact(
                            &format!("missing-component-type:{ct}"),
                            root_id,
                            entity_name,
                        ));
                    }
                }
                comp_winner.insert(
                    c.name.as_str(),
                    ComponentView {
                        name: c.name.clone(),
                        component_type: c.component_type.clone(),
                        persistent: c.persistent,
                        file: format!("{from}.def"),
                        line: Some(c.line),
                    },
                );
            }
        }
        // The flat slot surface keeps declaration order (first-occurrence position of the slot name; cell.rs key-universe contract); the value takes
        // the winner under engine override semantics.
        snap.components = comp_order
            .iter()
            .filter_map(|k| comp_winner.remove(k))
            .collect();
        for (name, froms) in &comp_seen {
            if froms.len() > 1 {
                snap.conflicts.push(Conflict {
                    name: (*name).to_string(),
                    candidates: froms.clone(),
                    reason: "component-defined-in-multiple-sources".into(),
                });
            }
        }

        snap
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

    fn prop(name: &str, ty: &str) -> PropertyDef {
        PropertyDef {
            name: name.into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 1,
            type_name: Some(ty.into()),
            type_refs: vec![ty.into()],
            of_ref: None,
            flags_raw: None,
            flags: vec![],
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

    fn method(name: &str, exposed: bool) -> MethodDef {
        MethodDef {
            name: name.into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 2,
            args: vec![],
            arg_type_refs: vec![],
            return_type: None,
            exposed,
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

    struct DefMap(Vec<(super::ReferenceKind, &'static str, DefFile)>);

    impl DefMap {
        fn get(&self, name: &str) -> Option<&DefFile> {
            self.0
                .iter()
                .find(|(_, n, _)| *n == name)
                .map(|(_, _, d)| d)
        }
    }

    impl super::DefResolver for DefMap {
        fn resolve(&self, kind: super::ReferenceKind, name: &str) -> Option<&DefFile> {
            self.0
                .iter()
                .find(|(k, n, _)| *k == kind && *n == name)
                .map(|(_, _, d)| d)
        }
    }

    /// Single-pool convenience constructor (all one category; build [`DefMap`] directly for cross-pool cases).
    fn map_defs(defs: Vec<(&'static str, DefFile)>, kind: super::ReferenceKind) -> DefMap {
        DefMap(defs.into_iter().map(|(n, d)| (kind, n, d)).collect())
    }

    #[test]
    fn expands_parent_and_interfaces_keeps_order() {
        let own = def(Some("Monster"), vec!["Mixin"], vec![prop("hp", "INT32")]);
        let monster = def(None, vec![], vec![prop("level", "UINT8")]);
        let mixin = def(None, vec![], vec![prop("soul", "INT32")]);
        let resolve = DefMap(vec![
            (super::ReferenceKind::Entity, "Monster", monster),
            (super::ReferenceKind::Interface, "Mixin", mixin),
        ]);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        assert_eq!(snap.parent_chain, ["Avatar", "Monster"]);
        assert_eq!(snap.interfaces, ["Mixin"]);
        // Property order: own hp → parent level → interface soul.
        let names: Vec<&str> = snap.properties.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["hp", "level", "soul"]);
        assert!(snap.properties[1].inherited);
    }

    #[test]
    fn cycle_is_diagnosed_not_hang() {
        let a = def(Some("B"), vec![], vec![]);
        let b = def(Some("A"), vec![], vec![]);
        let resolve = map_defs(vec![("A", a), ("B", b)], super::ReferenceKind::Entity);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            resolve.get("A").unwrap(),
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "A",
        );
        assert!(snap
            .issues
            .iter()
            .any(|f| f.value.contains("inheritance-cycle")));
    }

    #[test]
    fn conflict_keeps_both_candidates() {
        let own = def(None, vec!["Mixin"], vec![prop("x", "INT32")]);
        let mixin = def(None, vec![], vec![prop("x", "STRING")]);
        let resolve = map_defs(vec![("Mixin", mixin)], super::ReferenceKind::Interface);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        let conflict = snap
            .conflicts
            .iter()
            .find(|c| c.name == "x")
            .expect("同名属性必须冲突");
        assert_eq!(conflict.candidates.len(), 2, "多候选不任取一个");
    }

    #[test]
    fn same_name_across_pools_keeps_parent_and_interface_split() {
        // Same-named X: one copy in the entity pool (parent chain) and one in the interface pool (Implements) — pooled resolution
        // never cross-wires; the parent chain takes the entity, interfaces take the interface.
        let own = def(Some("X"), vec!["X"], vec![prop("hp", "INT32")]);
        let x_entity = def(None, vec![], vec![prop("level", "UINT8")]);
        let x_iface = def(None, vec![], vec![prop("soul", "INT32")]);
        let resolve = DefMap(vec![
            (super::ReferenceKind::Entity, "X", x_entity),
            (super::ReferenceKind::Interface, "X", x_iface),
        ]);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        assert_eq!(snap.parent_chain, ["Avatar", "X"]);
        let from_names: Vec<&str> = snap.properties.iter().map(|p| p.name.as_str()).collect();
        // hp (own) + level (parent = entity-pool X) + soul (interface = interface-pool X) — each pool takes its own.
        assert_eq!(from_names, ["hp", "level", "soul"]);
        assert!(
            snap.issues.iter().all(|f| !f.value.contains("missing-")),
            "分池齐备无缺失误报"
        );
    }

    #[test]
    fn missing_parent_is_diagnosed_not_fabricated() {
        let own = def(Some("Ghost"), vec![], vec![]);
        let resolve = map_defs(vec![], super::ReferenceKind::Entity);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        assert!(snap
            .issues
            .iter()
            .any(|f| f.value.contains("missing-parent:Ghost")));
    }

    #[test]
    fn methods_split_by_facet() {
        let mut own = def(None, vec![], vec![]);
        own.base_methods = vec![method("tp", false)];
        own.cell_methods = vec![method("tick", false)];
        own.client_methods = vec![method("move", true)];
        let resolve = map_defs(vec![], super::ReferenceKind::Entity);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        assert_eq!(snap.base_methods.len(), 1);
        assert_eq!(snap.cell_methods[0].name, "tick");
        assert!(snap.client_methods[0].exposed);
    }

    #[test]
    fn components_resolve_type() {
        let mut own = def(None, vec![], vec![]);
        own.components = vec![ComponentDef {
            name: "weapon".into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 3,
            component_type: Some("Weapon".into()),
            persistent: Some(false),
        }];
        let resolve = map_defs(vec![], super::ReferenceKind::Entity);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        assert_eq!(snap.components.len(), 1);
        assert!(snap
            .issues
            .iter()
            .any(|f| f.value.contains("missing-component-type:Weapon")));
    }

    fn comp(name: &str, ty: Option<&str>) -> ComponentDef {
        ComponentDef {
            name: name.into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 3,
            component_type: ty.map(|t| t.into()),
            persistent: Some(false),
        }
    }

    #[test]
    fn components_merge_parent_chain_and_interfaces() {
        // The engine loads <Components> from interface→self→parent chain into the same ScriptDefModule
        // (entitydef.cpp:351/:363/:372): slots declared by parents/interfaces must stay visible, otherwise
        // the rpc structural guard misreports legal dispatches as "slot not declared" (deep-audit-4).
        let mut own = def(Some("Monster"), vec!["Mixin"], vec![]);
        own.components = vec![comp("tail", Some("Tail"))];
        let mut monster = def(None, vec![], vec![]);
        monster.components = vec![comp("weapon", Some("Weapon"))];
        let mut mixin = def(None, vec![], vec![]);
        mixin.components = vec![comp("aura", Some("Aura"))];
        let resolve = DefMap(vec![
            (super::ReferenceKind::Entity, "Monster", monster),
            (super::ReferenceKind::Interface, "Mixin", mixin),
            (
                super::ReferenceKind::Component,
                "Weapon",
                def(None, vec![], vec![]),
            ),
            (
                super::ReferenceKind::Component,
                "Aura",
                def(None, vec![], vec![]),
            ),
            (
                super::ReferenceKind::Component,
                "Tail",
                def(None, vec![], vec![]),
            ),
        ]);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        let mut names: Vec<&str> = snap.components.iter().map(|c| c.name.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["aura", "tail", "weapon"]);
    }

    #[test]
    fn component_same_name_deepest_ancestor_wins_with_conflict() {
        // Same-named slot: the engine's addComponentDescription directly overwrites (scriptdef_module.cpp
        // :1070 map assignment); load order interface→self→parent chain → the deepest ancestor on the chain wins;
        // multiple sources record a conflict, not swallowed.
        let mut own = def(Some("Monster"), vec!["Mixin"], vec![]);
        own.components = vec![comp("weapon", Some("OwnW"))];
        let mut monster = def(None, vec![], vec![]);
        monster.components = vec![comp("weapon", Some("MonsterW"))];
        let mut mixin = def(None, vec![], vec![]);
        mixin.components = vec![comp("weapon", Some("MixinW"))];
        let resolve = DefMap(vec![
            (super::ReferenceKind::Entity, "Monster", monster),
            (super::ReferenceKind::Interface, "Mixin", mixin),
            (
                super::ReferenceKind::Component,
                "OwnW",
                def(None, vec![], vec![]),
            ),
            (
                super::ReferenceKind::Component,
                "MonsterW",
                def(None, vec![], vec![]),
            ),
            (
                super::ReferenceKind::Component,
                "MixinW",
                def(None, vec![], vec![]),
            ),
        ]);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        assert_eq!(snap.components.len(), 1);
        assert_eq!(
            snap.components[0].component_type.as_deref(),
            Some("MonsterW")
        );
        assert_eq!(snap.components[0].file, "Monster.def");
        let conflict = snap
            .conflicts
            .iter()
            .find(|c| c.name == "weapon")
            .expect("conflict recorded");
        assert_eq!(conflict.reason, "component-defined-in-multiple-sources");
        assert_eq!(conflict.candidates, ["Mixin", "Avatar", "Monster"]);
    }

    #[test]
    fn own_slot_beats_interface_declaration() {
        // The own def's same-named slot overrides the interface declaration (engine order: interfaces load first, own loads later and overwrites).
        let mut own = def(None, vec!["Mixin"], vec![]);
        own.components = vec![comp("weapon", Some("OwnW"))];
        let mut mixin = def(None, vec![], vec![]);
        mixin.components = vec![comp("weapon", Some("MixinW"))];
        let resolve = DefMap(vec![
            (super::ReferenceKind::Interface, "Mixin", mixin),
            (
                super::ReferenceKind::Component,
                "OwnW",
                def(None, vec![], vec![]),
            ),
            (
                super::ReferenceKind::Component,
                "MixinW",
                def(None, vec![], vec![]),
            ),
        ]);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        assert_eq!(snap.components.len(), 1);
        assert_eq!(snap.components[0].component_type.as_deref(), Some("OwnW"));
        assert_eq!(snap.components[0].file, "Avatar.def");
    }

    #[test]
    fn overwritten_slot_still_records_missing_type() {
        // The engine still attaches properties to slots overridden by the same name (entitydef.cpp:742); their missing component
        // types must still be registered — overwriting grants no exemption.
        let mut own = def(Some("Monster"), vec![], vec![]);
        own.components = vec![comp("weapon", Some("Ghost"))];
        let mut monster = def(None, vec![], vec![]);
        monster.components = vec![comp("weapon", Some("RealW"))];
        let resolve = DefMap(vec![
            (super::ReferenceKind::Entity, "Monster", monster),
            (
                super::ReferenceKind::Component,
                "RealW",
                def(None, vec![], vec![]),
            ),
        ]);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        assert!(snap
            .issues
            .iter()
            .any(|f| f.value.contains("missing-component-type:Ghost")));
        assert_eq!(snap.components[0].component_type.as_deref(), Some("RealW"));
    }

    #[test]
    fn chain_overflow_at_65_is_diagnosed() {
        // A 65-level parent chain (deeper than the 64 cap) → overflow diagnostic; break stops expanding further.
        let mut defs: Vec<(&'static str, DefFile)> = Vec::new();
        for i in 1..=64u32 {
            let name: &'static str = Box::leak(format!("E{i}").into_boxed_str());
            let next: &'static str = Box::leak(format!("E{}", i + 1).into_boxed_str());
            defs.push((name, def(Some(next), vec![], vec![])));
        }
        let own = def(Some("E1"), vec![], vec![]);
        let resolve = map_defs(defs, super::ReferenceKind::Entity);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        assert!(snap
            .issues
            .iter()
            .any(|f| f.value.contains("inheritance-chain-overflow:Avatar")));
    }

    #[test]
    fn interface_duplicate_and_missing_are_diagnosed() {
        // Duplicate interfaces (second visited hit) and unresolvable interfaces → separate diagnostics, not conflated.
        let own = def(None, vec!["Mixin", "Mixin", "Ghost"], vec![]);
        let mixin = def(None, vec![], vec![]);
        let resolve = map_defs(vec![("Mixin", mixin)], super::ReferenceKind::Interface);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        assert!(snap
            .issues
            .iter()
            .any(|f| f.value.contains("interface-cycle-or-duplicate:Mixin")));
        assert!(snap
            .issues
            .iter()
            .any(|f| f.value.contains("missing-interface:Ghost")));
    }

    #[test]
    fn same_method_two_sources_conflicts() {
        // Same-face same-named method from two sources (self+parent) → method-defined-in-multiple-sources,
        // two candidates, no arbitrary pick.
        let mut own = def(Some("P"), vec![], vec![]);
        own.base_methods = vec![method("attack", false)];
        let mut parent = def(None, vec![], vec![]);
        parent.base_methods = vec![method("attack", true)];
        let resolve = map_defs(vec![("P", parent)], super::ReferenceKind::Entity);
        let g = kode_types::TypeGraph::new();
        let snap = EntitySnapshot::build(
            &own,
            super::ReferenceKind::Entity,
            &resolve,
            &g,
            kode_vfs::store::RootId(1),
            "Avatar",
        );
        let conflict = snap
            .conflicts
            .iter()
            .find(|c| c.name == "attack")
            .expect("同名方法必须冲突");
        assert_eq!(conflict.reason, "method-defined-in-multiple-sources");
        assert_eq!(conflict.candidates.len(), 2, "自身+父两候选");
    }
}
