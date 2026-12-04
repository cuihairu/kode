//! Type graph: node IR, edges, alias chain / inheritance chain evaluation,
//! and whole-graph cycle detection (book §6.2 SEM-002/004/005/013).
//!
//! The builder entries ingest incrementally per input kind
//! ([`TypeGraph::add_types`] and friends); the query face is read-only.
//! Every traversal is bounded (truncated by a visited set), cycles are
//! diagnosed explicitly, and nothing ever loops forever (the same guarantee
//! as IDX-005).

use std::collections::{BTreeMap, BTreeSet};

use kode_parser::model::{AliasFile, DefFile, EntityEntry, TypeKind, TypesFile};
use kode_parser::Span;

use crate::builtin::is_known_terminal;
use crate::provenance::{GenerationTarget, IngestContext, TypeOrigin, TypeRefSite, TypeSourceKind};

/// Stable node id = node table index (unchanged after build completes; base version of SEM-001's TypeId).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct TypeId(pub u32);

/// Type node IR (SEM-002; Builtin creates no node, represented by reference terminal).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TypeNode {
    /// Redirect type: types.xml entries other than FIXED_DICT/ARRAY (directive is the target),
    /// alias.xml entries. Engine addDataType semantics: alias registration, storage/network layer uses the alias name.
    Alias { name: String, target: String },
    /// Array container: `ARRAY <of> element </of>`.
    Array {
        name: String,
        element: Option<String>,
    },
    /// FixedDict container: key field references (flat, order preserved) + implementedBy trailing symbol segment.
    FixedDict {
        name: String,
        implemented_by: Option<String>,
        field_refs: Vec<String>,
    },
    /// User type: entity .def (can be referenced by property type/component/inheritance).
    UserType { name: String },
    /// Unregistered reference terminal (RUST-104-W; IR node form of SEM-013 Unknown): the name
    /// is referenced but not in any registry. On the engine side that name is unavailable -- alias target not found = loadTypes
    /// fails entirely and aborts (datatypes.cpp:170), def property not found = DataType is NULL
    /// (property.cpp:70). **opt-in materialization**: the builder never auto-creates this node
    /// (first-write-wins and chain evaluation semantics unchanged), via [`TypeGraph::materialize_unknown`]
    /// or direct construction into the graph; after materialization the class remains [`TypeClass::Unknown`], chain evaluation terminal
    /// does not count as "known" ([`TypeGraph::known_terminal`] returns false for it).
    Unknown { name: String },
    /// Engine-rejected form (RUST-104-W): a type that exists structurally but aborts as soon as the engine loads it
    /// (reason see [`TypeErrorReason`] engine anchor). Also opt-in (builder does not auto-create);
    /// classified as [`TypeClass::Unknown`] (engine rejection = the name does not exist in the running engine,
    /// not a usable type class), the diagnostics surface enumerates via [`TypeGraph::engine_conformance_reports`]
    /// honestly enumerated.
    Error {
        name: String,
        reason: TypeErrorReason,
    },
}

/// Engine rejection reason (RUST-104-W; "landed according to real KBEngine supported semantics" -- each variant
/// annotates the engine source anchor in parentheses; all = abort at engine load stage, that form is unusable).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TypeErrorReason {
    /// Names with prefix `_`: engine disabled (datatypes.cpp:43-50 validTypeName;
    /// :124-127 illegal name abort).
    ReservedUnderscorePrefix,
    /// Alias/redirect target is empty: engine target not found means loadTypes fails entirely and aborts
    /// (datatypes.cpp:170-177). The parser already skips empty directive entries ->
    /// this form is reachable only via fault-tolerant input fed directly into the graph (existing pinned test semantics preserved).
    EmptyTarget,
    /// ARRAY missing `<of>` (datatype.cpp:1665 `not found "of"` abort).
    ArrayMissingOf,
    /// FIXED_DICT missing `Properties` child node (datatype.cpp:2053 abort).
    /// Inside the graph it cannot be distinguished from "Properties present but empty" (both = field_refs empty)
    /// -> the conformance report does not lie about this reason, only used for direct-construction annotation.
    FixedDictMissingProperties,
    /// FIXED_DICT key references an unregistered type (datatype.cpp:2153
    /// `key[N] did not find type[X]` abort). `target` = type reference name;
    /// the key name is already flattened and lost in IR (same measure as wire_codec), honestly report only the type name.
    FixedDictKeyUnknownType { target: String },
}

impl TypeErrorReason {
    pub fn as_str(&self) -> &str {
        match self {
            TypeErrorReason::ReservedUnderscorePrefix => "reserved_underscore_prefix",
            TypeErrorReason::EmptyTarget => "empty_target",
            TypeErrorReason::ArrayMissingOf => "array_missing_of",
            TypeErrorReason::FixedDictMissingProperties => "fixed_dict_missing_properties",
            TypeErrorReason::FixedDictKeyUnknownType { .. } => "fixed_dict_key_unknown_type",
        }
    }
}

impl TypeNode {
    pub fn name(&self) -> &str {
        match self {
            TypeNode::Alias { name, .. }
            | TypeNode::Array { name, .. }
            | TypeNode::FixedDict { name, .. }
            | TypeNode::UserType { name }
            | TypeNode::Unknown { name } => name,
            TypeNode::Error { name, .. } => name,
        }
    }
}

/// Edge kind (SEM-002's EntityRef/Component expressed as edges; IDX-002 adds inheritance edges).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EdgeKind {
    /// Alias -> target.
    AliasTarget,
    /// Array -> element type.
    ArrayElement,
    /// FixedDict -> key field type.
    Field,
    /// Entity property -> property type reference.
    TypeRef,
    /// Entity -> component type.
    ComponentOf,
    /// Entity -> Parent.
    Inherits,
}

impl EdgeKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            EdgeKind::AliasTarget => "alias_target",
            EdgeKind::ArrayElement => "array_element",
            EdgeKind::Field => "field",
            EdgeKind::TypeRef => "type_ref",
            EdgeKind::ComponentOf => "component_of",
            EdgeKind::Inherits => "inherits",
        }
    }
}

/// Directed edge: from node -> to name (to may be builtin/unknown, not forced into a node).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypeEdge {
    pub from: TypeId,
    pub kind: EdgeKind,
    pub to: String,
}

/// Name classification (SEM-013: Unknown preserved, not posing as builtin).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TypeClass {
    Builtin,
    Alias,
    Array,
    FixedDict,
    Entity,
    Unknown,
}

impl TypeClass {
    pub fn as_str(&self) -> &'static str {
        match self {
            TypeClass::Builtin => "builtin",
            TypeClass::Alias => "alias",
            TypeClass::Array => "array",
            TypeClass::FixedDict => "fixed_dict",
            TypeClass::Entity => "entity",
            TypeClass::Unknown => "unknown",
        }
    }
}

/// Chain evaluation status (cycle/missing are both explicit diagnostics, chain keeps the part already walked).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChainStatus {
    Resolved,
    Cycle,
    /// Alias chain: terminal type not in any registry (SEM-013 reason = terminal name).
    Unknown,
    /// Inheritance chain: some level's Parent is not a registered entity.
    Missing,
}

/// Alias chain evaluation result (SEM-004).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AliasChain {
    pub chain: Vec<String>,
    pub status: ChainStatus,
}

/// Entity inheritance chain evaluation result (SEM-007 inheritance surface base version).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InheritanceChain {
    pub chain: Vec<String>,
    pub status: ChainStatus,
}

/// Structural slot where Optionality lives (RUST-104-W). The engine has no Optional type node
/// -- optionality exists only in slots, with two distinct meanings, classified per engine source:
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OptionalSlot {
    /// FIXED_DICT's `implementedBy` absent: **engine-optional** (official types.md
    /// "Optional implementation" -- absent = dict in-memory representation, custom class only takes over
    /// serialization). In the graph every FixedDict with `implemented_by: None` belongs to this form.
    FixedDictImplementedBy,
    /// ARRAY's `<of>` absent: **engine-rejected** (datatype.cpp:1665 abort).
    /// The IR's Option slot accepts fault-tolerant half-finished input (existing pin: keep node, produce no edge),
    /// this slot does not represent an engine-usable form, diagnostics attributed to [`TypeErrorReason::ArrayMissingOf`].
    ArrayElement,
}

impl OptionalSlot {
    pub fn as_str(&self) -> &'static str {
        match self {
            OptionalSlot::FixedDictImplementedBy => "fixed_dict_implemented_by",
            OptionalSlot::ArrayElement => "array_element",
        }
    }
}

/// Optionality surface: node + slot (query-surface enumeration, does not invent an Optional node to distort the engine).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OptionalFace {
    pub node: TypeId,
    pub name: String,
    pub slot: OptionalSlot,
}

/// Engine conformance report: forms in the graph that the engine rejects immediately on load (pure query, zero change to build semantics).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConformanceReport {
    pub node: TypeId,
    pub name: String,
    pub reason: TypeErrorReason,
}

/// Type graph.
#[derive(Debug, Clone, Default)]
pub struct TypeGraph {
    pub nodes: Vec<TypeNode>,
    pub by_name: BTreeMap<String, TypeId>,
    pub edges: Vec<TypeEdge>,
    /// Entity name -> Parent declaration (from .def; no Parent does not enter table).
    pub entity_parents: BTreeMap<String, String>,
    /// entities.xml registered names (registration surface; may overlap with .def).
    pub registered_entities: BTreeSet<String>,
    /// Node origin parallel table (RUST-105; `push_node` single chokepoint lockstep; bypassing push_node
    /// and writing the node table directly is not in lockstep, read surface [`TypeGraph::origin_of`] defensively returns None).
    pub origins: Vec<TypeOrigin>,
    /// Reference point record (RUST-105; anchor = referrer declaration name span, unified measure see
    /// [`crate::provenance`] module doc).
    pub ref_sites: Vec<TypeRefSite>,
    /// entities.xml registration origin (RUST-105; registration surface has no node, pure side table, same name first come first served).
    pub entity_registrations: BTreeMap<String, TypeOrigin>,
    /// Generated mapping (RUST-105; opt-in registration, builder never auto-fills).
    pub generation_links: BTreeMap<String, Vec<GenerationTarget>>,
    /// .def method metadata (RUST-108; add_def registration order, duplicate entity not registered twice).
    pub methods: Vec<crate::methods::MethodMeta>,
    /// Ingest context (set via [`TypeGraph::set_ingest`]; add_* stamps carry it).
    pub(crate) ingest: IngestContext,
}

impl TypeGraph {
    pub fn new() -> TypeGraph {
        TypeGraph::default()
    }

    /// Node enters graph; same name first come first served (same measure as TS-side Map first-write wins), duplicate returns None
    /// and its edges are skipped along with it (declaration and edges share the same source, avoiding duplicates). Origin enters with [`TypeOrigin`]
    /// parallel table (index lockstep).
    fn push_node(&mut self, node: TypeNode, origin: TypeOrigin) -> Option<TypeId> {
        let name = node.name().to_string();
        if self.by_name.contains_key(&name) {
            return None;
        }
        let id = TypeId(self.nodes.len() as u32);
        self.nodes.push(node);
        self.origins.push(origin);
        self.by_name.insert(name, id);
        Some(id)
    }

    /// Origin stamp: ingest context (root/version) + source kind + declaration site.
    pub(crate) fn origin_for(
        &self,
        source: TypeSourceKind,
        span: Option<Span>,
        line: Option<usize>,
    ) -> TypeOrigin {
        TypeOrigin {
            source,
            span,
            line,
            root: self.ingest.root.clone(),
            version: self.ingest.version,
        }
    }

    /// Ingest types.xml (kode_parser::model::parse_types output).
    ///
    /// Measure: FixedDict/Array build container nodes; directives of other entries are treated as redirect targets
    /// and build Alias nodes (engine addDataType alias registration semantics, one-to-one with TS parseTypesXml's
    /// `kind: 'builtin'` entries). Empty directive entries are already skipped by the parser.
    pub fn add_types(&mut self, types: &TypesFile) {
        for decl in &types.types {
            let origin = self.origin_for(
                TypeSourceKind::TypesXml,
                Some(decl.name_span),
                Some(decl.line),
            );
            let Some(id) = (match &decl.kind {
                TypeKind::FixedDict => self.push_node(
                    TypeNode::FixedDict {
                        name: decl.name.clone(),
                        implemented_by: decl.implemented_by_symbol.clone(),
                        field_refs: decl.field_refs.clone(),
                    },
                    origin,
                ),
                TypeKind::Array => self.push_node(
                    TypeNode::Array {
                        name: decl.name.clone(),
                        element: decl.element_ref.clone(),
                    },
                    origin,
                ),
                TypeKind::Builtin => self.push_node(
                    TypeNode::Alias {
                        name: decl.name.clone(),
                        // first token of directive is the redirect target; when unavailable keep it as an alias with no target.
                        target: decl.directive.clone().unwrap_or_default(),
                    },
                    origin,
                ),
            }) else {
                continue;
            };
            match &decl.kind {
                TypeKind::FixedDict => {
                    let node = &self.nodes[id.0 as usize];
                    if let TypeNode::FixedDict { field_refs, .. } = node {
                        for r in field_refs.clone() {
                            self.edges.push(TypeEdge {
                                from: id,
                                kind: EdgeKind::Field,
                                to: r.clone(),
                            });
                            self.ref_sites.push(TypeRefSite {
                                from: id,
                                kind: EdgeKind::Field,
                                name: r,
                                // anchor = referrer (container) declaration name; parser does not expose
                                // the `<Type>` text's independent span.
                                span: Some(decl.name_span),
                                line: Some(decl.line),
                            });
                        }
                    }
                }
                TypeKind::Array => {
                    if let Some(element) = &decl.element_ref {
                        if !element.is_empty() {
                            self.edges.push(TypeEdge {
                                from: id,
                                kind: EdgeKind::ArrayElement,
                                to: element.clone(),
                            });
                            self.ref_sites.push(TypeRefSite {
                                from: id,
                                kind: EdgeKind::ArrayElement,
                                name: element.clone(),
                                span: Some(decl.name_span),
                                line: Some(decl.line),
                            });
                        }
                    }
                }
                TypeKind::Builtin => {
                    let node = &self.nodes[id.0 as usize];
                    if let TypeNode::Alias { target, .. } = node {
                        if !target.is_empty() {
                            self.edges.push(TypeEdge {
                                from: id,
                                kind: EdgeKind::AliasTarget,
                                to: target.clone(),
                            });
                            self.ref_sites.push(TypeRefSite {
                                from: id,
                                kind: EdgeKind::AliasTarget,
                                name: target.clone(),
                                span: Some(decl.name_span),
                                line: Some(decl.line),
                            });
                        }
                    }
                }
            }
        }
    }

    /// Ingest alias.xml (kode_parser::model::parse_alias output; attribute-style entries
    /// are already structurally isolated by the parser, do not enter the graph, same measure as current TS implementation).
    pub fn add_alias(&mut self, alias: &AliasFile) {
        for decl in &alias.aliases {
            let origin = self.origin_for(
                TypeSourceKind::AliasXml,
                Some(decl.name_span),
                Some(decl.line),
            );
            let Some(id) = self.push_node(
                TypeNode::Alias {
                    name: decl.name.clone(),
                    target: decl.alias_type.clone(),
                },
                origin,
            ) else {
                continue;
            };
            if !decl.alias_type.is_empty() {
                self.edges.push(TypeEdge {
                    from: id,
                    kind: EdgeKind::AliasTarget,
                    to: decl.alias_type.clone(),
                });
                self.ref_sites.push(TypeRefSite {
                    from: id,
                    kind: EdgeKind::AliasTarget,
                    name: decl.alias_type.clone(),
                    span: Some(decl.name_span),
                    line: Some(decl.line),
                });
            }
        }
    }

    /// Ingest entity .def (name = filename minus .def, same measure as kode-index::def_entity_name).
    /// Origin = definition origin; entity name comes from filename, body has no declaration site -> span/line are
    /// None (no fabrication).
    pub fn add_def(&mut self, name: &str, def: &DefFile) {
        let origin = self.origin_for(TypeSourceKind::Def, None, None);
        let Some(id) = self.push_node(
            TypeNode::UserType {
                name: name.to_string(),
            },
            origin,
        ) else {
            return;
        };
        if let Some(parent) = &def.parent {
            self.entity_parents
                .entry(name.to_string())
                .or_insert_with(|| parent.clone());
            self.edges.push(TypeEdge {
                from: id,
                kind: EdgeKind::Inherits,
                to: parent.clone(),
            });
            // DefFile.parent carries no span, reference point honestly has no anchor.
            self.ref_sites.push(TypeRefSite {
                from: id,
                kind: EdgeKind::Inherits,
                name: parent.clone(),
                span: None,
                line: None,
            });
        }
        for comp in &def.components {
            if let Some(t) = &comp.component_type {
                self.edges.push(TypeEdge {
                    from: id,
                    kind: EdgeKind::ComponentOf,
                    to: t.clone(),
                });
                // Anchor = referrer (component slot) declaration name.
                self.ref_sites.push(TypeRefSite {
                    from: id,
                    kind: EdgeKind::ComponentOf,
                    name: t.clone(),
                    span: Some(comp.name_span),
                    line: Some(comp.line),
                });
            }
        }
        for prop in &def.properties {
            for r in &prop.type_refs {
                self.edges.push(TypeEdge {
                    from: id,
                    kind: EdgeKind::TypeRef,
                    to: r.clone(),
                });
                // Anchor = referrer (property) declaration name; `<Type>` text has no independent span.
                self.ref_sites.push(TypeRefSite {
                    from: id,
                    kind: EdgeKind::TypeRef,
                    name: r.clone(),
                    span: Some(prop.name_span),
                    line: Some(prop.line),
                });
            }
        }
        self.record_methods(name, def);
    }

    /// Ingest entities.xml registration surface (parse output already excludes the root pseudo-entry). Registration origin
    /// lands in [`TypeGraph::entity_registrations`] side table (same name first come first served).
    pub fn register_entities(&mut self, entries: &[EntityEntry]) {
        for e in entries {
            self.registered_entities.insert(e.name.clone());
            let origin =
                self.origin_for(TypeSourceKind::EntitiesXml, Some(e.name_span), Some(e.line));
            self.entity_registrations
                .entry(e.name.clone())
                .or_insert(origin);
        }
    }

    /// Name classification (SEM-013: nowhere to go -> Unknown).
    pub fn classify(&self, name: &str) -> TypeClass {
        if crate::builtin::is_builtin(name) {
            return TypeClass::Builtin;
        }
        match self.by_name.get(name) {
            None => {
                if self.registered_entities.contains(name) {
                    TypeClass::Entity
                } else {
                    TypeClass::Unknown
                }
            }
            Some(id) => match &self.nodes[id.0 as usize] {
                TypeNode::Alias { .. } => TypeClass::Alias,
                TypeNode::Array { .. } => TypeClass::Array,
                TypeNode::FixedDict { .. } => TypeClass::FixedDict,
                TypeNode::UserType { .. } => TypeClass::Entity,
                // Unknown/Error nodes (materialized/annotated forms) are both not usable type classes:
                // Unknown = unregistered; Error = engine aborts immediately on load.
                TypeNode::Unknown { .. } | TypeNode::Error { .. } => TypeClass::Unknown,
            },
        }
    }

    fn alias_target(&self, name: &str) -> Option<&str> {
        let id = self.by_name.get(name)?;
        match &self.nodes[id.0 as usize] {
            TypeNode::Alias { target, .. } => Some(target),
            _ => None,
        }
    }

    /// Terminal known-ness (variant-aware, RUST-104-W): materialized Unknown/Error nodes are in
    /// `by_name`, but are not "known terminals" -- otherwise chain evaluation would judge unregistered/rejected forms as
    /// Resolved (a lie); the existing four node classes and registered entity semantics are unchanged.
    fn known_terminal(&self, name: &str) -> bool {
        if is_known_terminal(name) || self.registered_entities.contains(name) {
            return true;
        }
        match self.by_name.get(name).map(|id| &self.nodes[id.0 as usize]) {
            Some(TypeNode::Unknown { .. }) | Some(TypeNode::Error { .. }) => false,
            Some(_) => true,
            None => false,
        }
    }

    /// Explicitly materialize an Unknown node (RUST-104-W; opt-in, builder never calls automatically):
    /// name non-empty, not a builtin terminal, no node, not a registered entity -> build [`TypeNode::Unknown`]
    /// into graph; otherwise `None` (known name re-materialization rejected). Classification/chain evaluation semantics before and after materialization
    /// stay identical (still Unknown), only now IR has an explicit node form for diagnostic enumeration.
    pub fn materialize_unknown(&mut self, name: &str) -> Option<TypeId> {
        if name.is_empty()
            || is_known_terminal(name)
            || self.by_name.contains_key(name)
            || self.registered_entities.contains(name)
        {
            return None;
        }
        self.push_node(
            TypeNode::Unknown {
                name: name.to_string(),
            },
            TypeOrigin::direct(),
        )
    }

    /// Explicitly register engine-rejected form (RUST-104-W; opt-in, carrying [`TypeErrorReason`]
    /// engine anchor). Same name first come first served (same measure as [`TypeGraph::push_node`]).
    pub fn push_error_node(&mut self, name: &str, reason: TypeErrorReason) -> Option<TypeId> {
        if name.is_empty() {
            return None;
        }
        self.push_node(
            TypeNode::Error {
                name: name.to_string(),
                reason,
            },
            TypeOrigin::direct(),
        )
    }

    /// Whole-graph dangling reference enumeration (RUST-104-W; SEM-013 Unknown preserved, not posing): each edge's
    /// `to` name, any that is not a builtin terminal, has no node, is not a registered entity -> Unknown. On the engine side that name
    /// is unavailable immediately on load (alias target datatypes.cpp:170 / def property property.cpp:70).
    /// Output deduplicated in alphabetical order; pure query, no automatic materialization.
    pub fn unknown_terminals(&self) -> Vec<String> {
        let mut out: BTreeSet<String> = BTreeSet::new();
        for edge in &self.edges {
            let n = &edge.to;
            if !n.is_empty()
                && !is_known_terminal(n)
                && !self.by_name.contains_key(n)
                && !self.registered_entities.contains(n)
            {
                out.insert(n.clone());
            }
        }
        out.into_iter().collect()
    }

    /// Optionality surface enumeration (RUST-104-W): all `Option` structural slots in the graph, annotated per
    /// [`OptionalSlot`]'s engine-source two meanings. Output stable by node order.
    pub fn optional_faces(&self) -> Vec<OptionalFace> {
        let mut out = Vec::new();
        for (i, node) in self.nodes.iter().enumerate() {
            let face = match node {
                TypeNode::FixedDict {
                    name,
                    implemented_by: None,
                    ..
                } => OptionalFace {
                    node: TypeId(i as u32),
                    name: name.clone(),
                    slot: OptionalSlot::FixedDictImplementedBy,
                },
                TypeNode::Array {
                    name,
                    element: None,
                } => OptionalFace {
                    node: TypeId(i as u32),
                    name: name.clone(),
                    slot: OptionalSlot::ArrayElement,
                },
                _ => continue,
            };
            out.push(face);
        }
        out
    }

    /// Whole-graph engine conformance report (RUST-104-W; pure query, zero change to build semantics): enumerates forms in the graph
    /// that the engine rejects immediately on load. Only recognizes detection surfaces provable from in-graph data -- `_` prefix names
    /// (datatypes.cpp:43-50), empty-target aliases (fault-tolerant input, datatypes.cpp:170),
    /// ARRAY missing `<of>` (datatype.cpp:1665), FIXED_DICT key type referencing an unregistered
    /// (datatype.cpp:2153, key names already flattened in IR so only type name reported). FIXED_DICT missing
    /// Properties (datatype.cpp:2053) and "Properties empty" are the same shape in the graph,
    /// indistinguishable -> no false report. Output stable by node order.
    pub fn engine_conformance_reports(&self) -> Vec<ConformanceReport> {
        let mut out = Vec::new();
        for (i, node) in self.nodes.iter().enumerate() {
            let id = TypeId(i as u32);
            let name = node.name();
            if name.starts_with('_') {
                out.push(ConformanceReport {
                    node: id,
                    name: name.to_string(),
                    reason: TypeErrorReason::ReservedUnderscorePrefix,
                });
            }
            match node {
                TypeNode::Alias { target, .. } if target.is_empty() => {
                    out.push(ConformanceReport {
                        node: id,
                        name: name.to_string(),
                        reason: TypeErrorReason::EmptyTarget,
                    });
                }
                TypeNode::Array { element, .. } if element.as_deref().is_none_or(str::is_empty) => {
                    out.push(ConformanceReport {
                        node: id,
                        name: name.to_string(),
                        reason: TypeErrorReason::ArrayMissingOf,
                    });
                }
                TypeNode::FixedDict { field_refs, .. } => {
                    for target in field_refs {
                        if target.is_empty()
                            || is_known_terminal(target)
                            || self.by_name.contains_key(target)
                            || self.registered_entities.contains(target)
                        {
                            continue;
                        }
                        out.push(ConformanceReport {
                            node: id,
                            name: name.to_string(),
                            reason: TypeErrorReason::FixedDictKeyUnknownType {
                                target: target.clone(),
                            },
                        });
                    }
                }
                _ => {}
            }
        }
        out
    }

    /// Alias chain (SEM-004): from alias name walk AliasTarget to a non-alias terminal.
    /// Cycle -> [`ChainStatus::Cycle`] and truncate before the repeated point; terminal not registered ->
    /// [`ChainStatus::Unknown`] (reason = terminal name).
    pub fn resolve_alias_chain(&self, name: &str) -> AliasChain {
        let mut chain = vec![name.to_string()];
        let mut seen: BTreeSet<String> = BTreeSet::from([name.to_string()]);
        let mut cycle = false;
        let mut current = name;
        while let Some(target) = self.alias_target(current) {
            if !target.is_empty() && seen.contains(target) {
                cycle = true;
                break;
            }
            if target.is_empty() {
                break;
            }
            chain.push(target.to_string());
            seen.insert(target.to_string());
            current = target;
        }
        let status = if cycle {
            ChainStatus::Cycle
        } else if self.known_terminal(current) {
            ChainStatus::Resolved
        } else {
            ChainStatus::Unknown
        };
        AliasChain { chain, status }
    }

    /// Entity inheritance chain (SEM-007 base version): from entity walk Parent to root.
    /// Cycle -> [`ChainStatus::Cycle`]; some level's Parent unregistered ->
    /// [`ChainStatus::Missing`] (reason = that level's name); otherwise [`ChainStatus::Resolved`].
    pub fn resolve_inheritance(&self, entity: &str) -> InheritanceChain {
        let mut chain = vec![entity.to_string()];
        let mut seen: BTreeSet<String> = BTreeSet::from([entity.to_string()]);
        let mut status = ChainStatus::Resolved;
        let mut current = entity;
        while let Some(parent) = self.entity_parents.get(current) {
            if seen.contains(parent) {
                status = ChainStatus::Cycle;
                break;
            }
            chain.push(parent.clone());
            seen.insert(parent.clone());
            if !self.known_entity(parent) {
                status = ChainStatus::Missing;
                break;
            }
            current = parent.as_str();
        }
        InheritanceChain { chain, status }
    }

    fn known_entity(&self, name: &str) -> bool {
        self.entity_parents.contains_key(name)
            || self.registered_entities.contains(name)
            || matches!(
                self.by_name.get(name).map(|id| &self.nodes[id.0 as usize]),
                Some(TypeNode::UserType { .. })
            )
    }

    /// Whole-graph cycle detection: iterative three-color DFS over all edges whose "terminal resolves to a node",
    /// each back edge reports one cycle path (self-loop reports a single-element cycle). Output deduplicated in discovery order,
    /// node order/adjacency order deterministic -> result deterministic.
    pub fn find_cycles(&self) -> Vec<Vec<String>> {
        // Adjacency list: node id -> (target name, target id).
        let mut adj: BTreeMap<u32, Vec<(String, u32)>> = BTreeMap::new();
        for edge in &self.edges {
            if let Some(to_id) = self.by_name.get(&edge.to) {
                adj.entry(edge.from.0)
                    .or_default()
                    .push((edge.to.clone(), to_id.0));
            }
        }
        const WHITE: u8 = 0;
        const GREY: u8 = 1;
        const BLACK: u8 = 2;
        let mut color = vec![WHITE; self.nodes.len()];
        let mut cycles: Vec<Vec<String>> = Vec::new();
        let mut seen_cycles: BTreeSet<Vec<String>> = BTreeSet::new();

        for start in 0..self.nodes.len() {
            if color[start] != WHITE {
                continue;
            }
            // Iterative DFS: stack element = (node, expanded adjacency cursor).
            let mut stack: Vec<(u32, usize)> = vec![(start as u32, 0)];
            let mut path: Vec<u32> = vec![start as u32];
            color[start] = GREY;
            while let Some((node, cursor)) = stack.last_mut() {
                let node = *node;
                let neighbours = adj.get(&node).cloned().unwrap_or_default();
                if *cursor >= neighbours.len() {
                    color[node as usize] = BLACK;
                    stack.pop();
                    path.pop();
                    continue;
                }
                let (to_name, to_id) = neighbours[*cursor].clone();
                *cursor += 1;
                match color[to_id as usize] {
                    GREY => {
                        // Back edge: first occurrence of to_id on the path -> current forms a cycle.
                        let pos = path.iter().position(|n| *n == to_id).unwrap_or(0);
                        let cycle: Vec<String> = path[pos..]
                            .iter()
                            .map(|n| self.nodes[*n as usize].name().to_string())
                            .chain(std::iter::once(to_name))
                            .collect();
                        if seen_cycles.insert(cycle.clone()) {
                            cycles.push(cycle);
                        }
                    }
                    WHITE => {
                        color[to_id as usize] = GREY;
                        stack.push((to_id, 0));
                        path.push(to_id);
                    }
                    _ => {}
                }
            }
        }
        cycles
    }
}
