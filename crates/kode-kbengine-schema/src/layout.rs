//! Project-side layout extraction: types.xml / alias.xml → the alias wire-type table;
//! entities.xml + .def → the entity wire-format entries (todo PA-002 "Wire Type Layout").
//!
//! Division of labor with the kode-types type graph: the type graph (`kode_types::graph`)
//! answers script semantics (reference edges / alias chains / inheritance chains); this module
//! evaluates recursively **independently** per the network serialization rules into
//! [`WireType`]. The type graph ≠ the network serialization rules (PA-002 acceptance text); the
//! two do not share evaluation.

use std::collections::BTreeMap;
use std::path::Path;

use kode_parser::model::{parse_entities, DefFile, MethodDef, PropertyDef};
use kode_parser::xml::{self, NodeData};
use kode_types::builtin;

use crate::schema::{EntityMethodWire, EntityPropertyWire, EntityWireInfo};
use crate::wire::{builtin_wire_type, DictField, WireType, MAX_TYPE_DEPTH};

/// The raw alias table (name → wire type; evaluation results are recursively expanded; cycles →
/// Unresolved).
pub type AliasMap = BTreeMap<String, WireType>;

/// The raw declarations from types.xml + alias.xml (XML layer; collect first, evaluate later).
#[derive(Debug, Default)]
pub struct RawTypes {
    /// name → directive (builtin name / FIXED_DICT / ARRAY).
    directives: BTreeMap<String, RawDecl>,
}

#[derive(Debug)]
struct RawDecl {
    directive: String,
    /// FIXED_DICT: field declaration order (field name, type reference or inline ARRAY element
    /// reference).
    dict_fields: Vec<(String, Option<String>)>,
    /// FIXED_DICT: the implementedBy verbatim.
    implemented_by: Option<String>,
    /// ARRAY: the `<of>` element reference.
    of: Option<String>,
}

pub fn collect_raw_types(types_xml: &str, alias_xml: Option<&str>) -> RawTypes {
    let mut out = RawTypes {
        directives: BTreeMap::new(),
    };
    collect_types_xml(types_xml, &mut out);
    if let Some(alias) = alias_xml {
        collect_alias_xml(alias, &mut out);
    }
    out
}

fn collect_types_xml(text: &str, out: &mut RawTypes) {
    let doc = xml::parse(text, false);
    let root = match doc.root() {
        Some(r) => r,
        None => return,
    };
    for child in doc.child_elements(root) {
        let el = doc.element(child);
        let name = el.name.clone();
        if name == "root" {
            continue;
        }
        // The first non-empty text token = the directive (FIXED_DICT/ARRAY/builtin name); if empty,
        // fall back to the type attribute.
        let mut directive = el
            .text(&doc)
            .split_whitespace()
            .next()
            .unwrap_or_default()
            .to_string();
        if directive.is_empty() {
            directive = el
                .attribute("type")
                .map(|a| a.value.trim().to_string())
                .unwrap_or_default();
        }
        if directive.is_empty() {
            continue;
        }
        let mut decl = RawDecl {
            directive: directive.to_ascii_uppercase(),
            dict_fields: Vec::new(),
            implemented_by: None,
            of: None,
        };
        if decl.directive == "FIXED_DICT" {
            if let Some(ib) = doc.child_element(child, "implementedBy") {
                let t = doc.element(ib).text(&doc).trim().to_string();
                if !t.is_empty() {
                    decl.implemented_by = Some(t);
                }
            }
            if let Some(props) = doc.child_element(child, "Properties") {
                for &prop in &doc.element(props).children {
                    if let NodeData::Element(prop_el) = &doc.nodes[prop].data {
                        let field_name = prop_el.name.clone();
                        let field_type = doc.child_element(prop, "Type");
                        let field_ref = field_type.and_then(|t| {
                            let te = doc.element(t);
                            // The array element is written as the <of> inside <Type>; otherwise take the first token
                            // of the Type text.
                            doc.child_element(t, "of")
                                .map(|of| doc.element(of).text(&doc).trim().to_string())
                                .filter(|s| !s.is_empty())
                                .or_else(|| {
                                    te.text(&doc).split_whitespace().next().map(str::to_string)
                                })
                        });
                        decl.dict_fields.push((field_name, field_ref));
                    }
                }
            }
        } else if decl.directive == "ARRAY" {
            decl.of = doc
                .child_element(child, "of")
                .map(|of| doc.element(of).text(&doc).trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    el.attribute("of")
                        .map(|a| a.value.trim().to_string())
                        .filter(|s| !s.is_empty())
                });
        }
        out.directives.insert(name, decl);
    }
}

/// alias.xml (`<Name><Type> T </Type></Name>` association table; the kode-parser `parse_alias`
/// semantics as a wire type version: name → target reference).
fn collect_alias_xml(text: &str, out: &mut RawTypes) {
    let doc = xml::parse(text, false);
    let root = match doc.root() {
        Some(r) => r,
        None => return,
    };
    for child in doc.child_elements(root) {
        let el = doc.element(child);
        let name = el.name.clone();
        if name == "root" {
            continue;
        }
        let target = doc
            .child_element(child, "Type")
            .map(|t| doc.element(t).text(&doc).trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                doc.child_elements(child)
                    .into_iter()
                    .find(|&c| doc.element(c).name != "Type")
                    .map(|c| doc.element(c).name.clone())
            })
            .or_else(|| el.text(&doc).split_whitespace().next().map(str::to_string));
        let Some(target) = target else { continue };
        out.directives.insert(
            name,
            RawDecl {
                directive: target,
                dict_fields: Vec::new(),
                implemented_by: None,
                of: None,
            },
        );
    }
}

/// Total number of wire-type nodes one evaluation (the whole alias table, or one entity) may
/// materialize. A FIXED_DICT whose fields reference the next type expands to 2^depth nodes
/// (depth 22 reached 7.7 GB / 132 s before the budget; the depth cap of 64 never trips on such
/// chains). Past the budget the evaluation fails with [`ExpansionError`] instead of exhausting
/// time and memory. Real projects evaluate in the low hundreds of nodes.
pub const MAX_EXPANDED_NODES: usize = 100_000;

/// A type expansion past [`MAX_EXPANDED_NODES`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpansionError {
    /// The reference whose expansion exhausted the budget.
    pub name: String,
    /// Nodes materialized when the budget tripped.
    pub nodes: usize,
}

impl std::fmt::Display for ExpansionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "type expansion of {} exceeds {MAX_EXPANDED_NODES} wire-type nodes (stopped at {}): \
             FIXED_DICT fan-out in types.xml is too deep",
            self.name, self.nodes
        )
    }
}
impl std::error::Error for ExpansionError {}

/// Node accounting for one evaluation (see [`MAX_EXPANDED_NODES`]). Every materialized
/// [`WireType`] node is charged; the result trees are owned (no sharing), so memoizing a
/// sub-expression would still clone it per reference and cannot replace the budget.
#[derive(Debug, Default)]
pub struct NodeBudget {
    used: usize,
}

impl NodeBudget {
    pub fn new() -> NodeBudget {
        NodeBudget { used: 0 }
    }

    /// Charge one materialized node for the reference `at`; `Err` once past the budget.
    fn charge(&mut self, at: &str) -> Result<(), ExpansionError> {
        self.used += 1;
        if self.used > MAX_EXPANDED_NODES {
            return Err(ExpansionError {
                name: at.to_string(),
                nodes: self.used,
            });
        }
        Ok(())
    }
}

/// Recursive evaluation: reference name → wire type. Builtin names map directly; custom names
/// look up the declaration table; cycles/missing → Unresolved (depth cap [`MAX_TYPE_DEPTH`], never
/// infinite recursion). One call gets one fresh [`NodeBudget`]; a fan-out past
/// [`MAX_EXPANDED_NODES`] degrades to `Unresolved` like the depth cap does (callers that must
/// see the budget error use [`resolve_ref_within`]).
pub fn resolve_ref(raw: &RawTypes, ref_name: &str, depth: usize) -> WireType {
    let mut budget = NodeBudget::new();
    match resolve_ref_within(raw, ref_name, depth, &mut budget) {
        Ok(ty) => ty,
        Err(e) => WireType::Unresolved(format!("{ref_name} ({e})")),
    }
}

/// [`resolve_ref`] with the caller's node accounting.
fn resolve_ref_within(
    raw: &RawTypes,
    ref_name: &str,
    depth: usize,
    budget: &mut NodeBudget,
) -> Result<WireType, ExpansionError> {
    if depth > MAX_TYPE_DEPTH {
        return Ok(WireType::Unresolved(format!("{ref_name} (depth limit)")));
    }
    let trimmed = ref_name.trim();
    if let Some(b) = builtin_wire_type(trimmed) {
        budget.charge(trimmed)?;
        return Ok(b);
    }
    match raw.directives.get(trimmed) {
        None => {
            budget.charge(trimmed)?;
            Ok(WireType::Unresolved(trimmed.to_string()))
        }
        Some(decl) => match decl.directive.as_str() {
            "ARRAY" => {
                budget.charge(trimmed)?;
                let of = match decl.of.as_deref() {
                    Some(o) => resolve_ref_within(raw, o, depth + 1, budget)?,
                    None => {
                        budget.charge(trimmed)?;
                        WireType::Unresolved("ARRAY <of> missing".into())
                    }
                };
                Ok(WireType::Array { of: Box::new(of) })
            }
            "FIXED_DICT" => {
                budget.charge(trimmed)?;
                let mut fields = Vec::with_capacity(decl.dict_fields.len());
                for (name, ty_ref) in &decl.dict_fields {
                    let ty = match ty_ref {
                        Some(r) => resolve_ref_within(raw, r, depth + 1, budget)?,
                        None => {
                            budget.charge(name)?;
                            WireType::Unresolved(format!("{name} <Type> missing"))
                        }
                    };
                    fields.push(DictField {
                        name: name.clone(),
                        ty: Box::new(ty),
                    });
                }
                Ok(WireType::FixedDict {
                    module: decl.implemented_by.clone(),
                    fields,
                })
            }
            // Alias chains (ITEM_ID → UINT16 / custom → custom): keep recursing; cycles fall
            // back to Unresolved via the depth cap.
            other => resolve_ref_within(raw, other, depth + 1, budget),
        },
    }
}

/// Whole-table evaluation (order = declaration order; diagnostics: cycles/missing land one by one
/// as `Unresolved`, no failure). Every entry shares one [`NodeBudget`]: a fan-out bomb in any
/// entry fails the whole table with [`ExpansionError`] (the caller turns that into a build
/// failure rather than an exit-0 JSON with half the aliases missing).
pub fn resolve_alias_map(raw: &RawTypes) -> Result<AliasMap, ExpansionError> {
    let mut out = AliasMap::new();
    let mut budget = NodeBudget::new();
    for name in raw.directives.keys() {
        let mut ty = resolve_ref_within(raw, name, 0, &mut budget)?;
        if let WireType::Unresolved(msg) = &ty {
            if msg.contains("depth limit") {
                ty = WireType::Unresolved(format!("{name} (alias cycle)"));
            }
        }
        out.insert(name.clone(), ty);
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// .def → entity wire format
// ---------------------------------------------------------------------------

/// Merge order: parent .def → interface .def → own (the engine's EntityDef load order; first-come
/// for same-name properties, own overrides parent).
fn merged_def(
    entity_name: &str,
    load_def: &mut dyn FnMut(&str) -> Option<DefFile>,
) -> Option<DefFile> {
    let own = load_def(entity_name)?;
    let mut props: Vec<PropertyDef> = Vec::new();
    let mut base: Vec<MethodDef> = Vec::new();
    let mut cell: Vec<MethodDef> = Vec::new();
    let mut client: Vec<MethodDef> = Vec::new();

    let mut push_def = |d: &DefFile, props: &mut Vec<PropertyDef>| {
        for p in &d.properties {
            if !props.iter().any(|q| q.name == p.name) {
                props.push(p.clone());
            }
        }
        for (src, dst) in [
            (&d.base_methods, &mut base),
            (&d.cell_methods, &mut cell),
            (&d.client_methods, &mut client),
        ] {
            for m in src {
                if !dst.iter().any(|q| q.name == m.name) {
                    dst.push(m.clone());
                }
            }
        }
    };

    if let Some(parent) = &own.parent {
        if let Some(pd) = load_def(parent) {
            push_def(&pd, &mut props);
        }
    }
    for iface in &own.interfaces {
        if let Some(id) = load_def(iface) {
            push_def(&id, &mut props);
        }
    }
    push_def(&own, &mut props);

    let mut out = own.clone();
    out.properties = props;
    out.base_methods = base;
    out.cell_methods = cell;
    out.client_methods = client;
    Some(out)
}

/// One .def semantic view → the entity wire-format entry (properties/method arguments all
/// recursively evaluated to wire types). The entity gets one fresh [`NodeBudget`]: a property
/// type whose expansion exceeds [`MAX_EXPANDED_NODES`] fails with [`ExpansionError`] instead of
/// producing an entry with silently unresolved properties.
pub fn entity_wire_info(
    entity_name: &str,
    load_def: &mut dyn FnMut(&str) -> Option<DefFile>,
    raw: &RawTypes,
) -> Result<Option<EntityWireInfo>, ExpansionError> {
    let Some(def) = merged_def(entity_name, load_def) else {
        return Ok(None);
    };
    let mut budget = NodeBudget::new();
    let mut ty = |ref_name: &str| resolve_ref_within(raw, ref_name, 0, &mut budget);

    let mut properties = Vec::with_capacity(def.properties.len());
    for p in &def.properties {
        let ty = match p.type_refs.first() {
            Some(r) => ty(r)?,
            None => WireType::Unresolved(format!("{} <Type> missing", p.name)),
        };
        properties.push(EntityPropertyWire {
            name: p.name.clone(),
            ty,
            flags: p.flags.clone(),
        });
    }

    let conv = |ms: &[MethodDef],
                ty: &mut dyn FnMut(&str) -> Result<WireType, ExpansionError>|
     -> Result<Vec<EntityMethodWire>, ExpansionError> {
        let mut out = Vec::with_capacity(ms.len());
        for m in ms {
            let mut args = Vec::with_capacity(m.args.len());
            for a in &m.args {
                args.push(ty(a)?);
            }
            out.push(EntityMethodWire {
                name: m.name.clone(),
                exposed: m.exposed,
                args,
            });
        }
        Ok(out)
    };

    Ok(Some(EntityWireInfo {
        name: entity_name.to_string(),
        parent: def.parent.clone(),
        interfaces: def.interfaces.clone(),
        volatile: def.volatile,
        properties,
        base_methods: conv(&def.base_methods, &mut ty)?,
        cell_methods: conv(&def.cell_methods, &mut ty)?,
        client_methods: conv(&def.client_methods, &mut ty)?,
    }))
}

/// Helper for loading .def semantics: file name (without directory, without suffix) → the
/// entity/interface name.
pub fn def_file_name(path: &Path) -> Option<String> {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.strip_suffix(".def").unwrap_or(n).to_string())
}

/// Reads the entity registration attributes (hasClient and the like) from entities.xml.
pub fn entity_registered(entities_xml: &str) -> Vec<(String, Vec<(String, String)>)> {
    parse_entities(entities_xml)
        .entities
        .iter()
        .map(|e| (e.name.clone(), e.attributes.clone()))
        .collect()
}

/// Builtin transparent forwarding (the kode-types reuse surface; keeps the alias classification
/// semantics consistent).
pub fn is_builtin_type(name: &str) -> bool {
    builtin::is_builtin(name)
}
