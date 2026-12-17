//! KBEngine semantic model: .def / entities.xml / types.xml / alias.xml (book §6.2 basic version).
//!
//! Extraction rules align with the existing TS implementation (the same-caliber functions in defParser/defAnalyzer/compositionRoots/
//! definitionWorkspace), with each divergence recorded item by item in docs/kode2/pr-005.md:
//! - Known tags match by **normalized name** (lowercased, spaces/underscores/hyphens stripped) to tolerate the engine's
//!   historic spelling variants (`DetailLevel`/`Detaillevel`, `All Clients`/`ALL_CLIENTS`,
//!   `ClientFlags`/`Client Flags`); the fixture corpus uses canonical spellings throughout, so results agree with the TS
//!   exact-name matching (covered by parity checks).
//! - Unknown child tags/unknown sections are **kept** in `extra_*`, never failing on an unknown tag (SYNTAX-005).

use crate::diag::{DiagCode, Diagnostic, LineMap, Severity, Span};
use crate::xml::{Document, NodeData};

/// Nesting cap for property containers (`<Properties>` under `<Type>` / inside a property):
/// past it the property keeps the children it already has and a `kp-nesting-too-deep`
/// diagnostic is recorded (the extraction walks are recursive; the document itself is bounded
/// by [`crate::xml::MAX_XML_DEPTH`]).
pub const MAX_PROPERTY_NESTING: usize = 32;

// ---------------------------------------------------------------------------
// .def
// ---------------------------------------------------------------------------

/// Method sections (the engine's three entitydef sections; order kept stable for serialization).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MethodSection {
    Base,
    Cell,
    Client,
}

impl MethodSection {
    pub fn as_str(&self) -> &'static str {
        match self {
            MethodSection::Base => "base",
            MethodSection::Cell => "cell",
            MethodSection::Client => "client",
        }
    }

    fn section_tag(&self) -> &'static str {
        match self {
            MethodSection::Base => "BaseMethods",
            MethodSection::Cell => "CellMethods",
            MethodSection::Client => "ClientMethods",
        }
    }

    /// Maps each resolved method-section name in a .def → the list of methods in that section.
    pub fn extract_methods_of(self, doc: &Document, root: usize) -> Vec<usize> {
        doc.child_element(root, self.section_tag())
            .map(|s| doc.child_elements(s))
            .unwrap_or_default()
    }
}

/// Property flags (after normalization; unknown flags kept verbatim in uppercase).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PropertyDef {
    pub name: String,
    pub name_span: Span,
    pub line: usize,
    /// First token of `<Type>` direct text (ARRAY/FIXED_DICT/builtin name/custom name).
    pub type_name: Option<String>,
    /// All type references on `<Type>` (text token minus ARRAY/FIXED_DICT plus `<of>` text;
    /// same caliber as TS collectTypeReferences).
    pub type_refs: Vec<String>,
    /// The `<of>` element type of `<Type>` (ARRAY property; consumed by the RUST-136 hover fullType,
    /// not in the parser golden).
    pub of_ref: Option<String>,
    /// `<Flags>` raw text (trimmed).
    pub flags_raw: Option<String>,
    /// Normalized flag tokens (order preserved).
    pub flags: Vec<String>,
    /// `<Default>` raw text (trimmed; same caliber as TS symbolInfo.defaultValue).
    pub default_value: Option<String>,
    /// `<DetailLevel>` (legacy spellings such as `Detaillevel` recognized the same).
    pub detail_level: Option<String>,
    /// `<DatabaseLength>` raw text (trimmed; same caliber as TS symbolInfo.database).
    pub database_length: Option<String>,
    /// `<Identifier>` raw text (trimmed; same caliber as TS symbolInfo.identifier).
    pub identifier: Option<String>,
    /// `<Persistent>` (truthy semantics same as TS hasTruthyChildTag).
    pub persistent: Option<bool>,
    /// Legacy `<Sensitive>` / `<ClientFlags>` tags present and truthy.
    pub sensitive: bool,
    /// Unknown child tags (name + span kept; SYNTAX-005).
    pub extra_tags: Vec<(String, Span)>,
    /// Nested `<Properties>` child properties (FIXED_DICT sub-items; isomorphic to the TS
    /// `DefinitionProperty.children`). Always empty when the corpus has no such form (consumed by the RUST-139
    /// nested symbol face). Not in the def golden (zero disturbance to the serialize face).
    pub children: Vec<PropertyDef>,
    /// The `<of>` element symbol of an ARRAY property (isomorphic to TS parseProperties' arrayElement:
    /// name always `value`, typeName = `<of>` text, line = parent property line; flags/persistent/
    /// detailLevel/databaseLength inherited from the parent, `children` from the `<Properties>` nested in
    /// `<Type>`). Non-ARRAY properties are always None.
    pub array_element: Option<Box<PropertyDef>>,
}

/// Method declarations (inside the Base/Cell/Client sections).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MethodDef {
    pub name: String,
    pub name_span: Span,
    pub line: usize,
    /// `<Arg>` texts (in order of appearance).
    pub args: Vec<String>,
    /// Type references per `<Arg>` (same caliber as collect_type_refs: ARRAY/FIXED_DICT
    /// directive stripping + `<of>` text; consumed by RUST-108 method metadata; not in the parser golden).
    pub arg_type_refs: Vec<Vec<String>>,
    /// Direct text of the `<ReturnType>` child value (same caliber as TS definitionSemantics getScalarChildValue;
    /// missing/empty = None. RUST-108; not in the parser golden).
    pub return_type: Option<String>,
    /// `<Exposed>` truthy。
    pub exposed: bool,
}

/// Component slots (`<Components>` entries).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComponentDef {
    pub name: String,
    pub name_span: Span,
    pub line: usize,
    pub component_type: Option<String>,
    pub persistent: Option<bool>,
}

/// Semantic view of a single .def file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefFile {
    pub root_tag: Option<String>,
    pub parent: Option<String>,
    pub interfaces: Vec<String>,
    pub volatile: bool,
    pub properties: Vec<PropertyDef>,
    pub components: Vec<ComponentDef>,
    pub base_methods: Vec<MethodDef>,
    pub cell_methods: Vec<MethodDef>,
    pub client_methods: Vec<MethodDef>,
    /// Unrecognized top-level sections (name + span; SYNTAX-005).
    pub extra_sections: Vec<(String, Span)>,
    pub diagnostics: Vec<Diagnostic>,
}

/// Parse a .def (with pseudo-comment masking).
pub fn parse_def(text: &str) -> DefFile {
    let doc = crate::xml::parse(text, true);
    extract_def(&doc, text)
}

/// Extract .def semantics from a parsed document (raw text for line computation; masking never changes length).
pub fn extract_def(doc: &Document, raw_text: &str) -> DefFile {
    let lines = LineMap::new(raw_text);
    let mut out = DefFile {
        root_tag: None,
        parent: None,
        interfaces: Vec::new(),
        volatile: false,
        properties: Vec::new(),
        components: Vec::new(),
        base_methods: Vec::new(),
        cell_methods: Vec::new(),
        client_methods: Vec::new(),
        extra_sections: Vec::new(),
        diagnostics: doc.diagnostics.clone(),
    };
    let root = match doc.root() {
        Some(r) => r,
        None => return out,
    };
    // Nesting diagnostics surfaced by the property extraction (appended after the parse ones).
    let mut nesting: Vec<Diagnostic> = Vec::new();
    out.root_tag = Some(doc.element(root).name.clone());
    for child in doc.child_elements(root) {
        let e = doc.element(child);
        match canonical_tag(&e.name).as_str() {
            "parent" => {
                let t = e.text(doc).trim().to_string();
                if !t.is_empty() {
                    out.parent = Some(t);
                }
            }
            "interfaces" => {
                for iface in doc.child_elements(child) {
                    // KR-AUD-88: the engine loadInterfaces caliber (entitydef.cpp:561-585) —
                    // an entry's getKey must be one of {interface,Interface,type,Type}; the interface name =
                    // getKey of the entry's first non-comment child node (trim(Value), xml.cpp:72-95/
                    // 113-119): text form takes the trimmed text, element form takes the element name (same root as
                    // KR-AUD-80 def_md5; before the fix only direct text was taken, so the element form was lost entirely).
                    // RUST-139 batch 6: skip pure-whitespace text nodes to align with the production
                    // getReferenceTargetName (defRenamer.ts:673) — the engine's tinyxml
                    // Blank() branch drops pure whitespace between elements (tinyxmlparser.cpp:1204-1213);
                    // before the fix, a newline-indent whitespace first non-comment child yielded an empty string, so the element form
                    // `<interface>\n  <X/>\n</interface>` was lost entirely.
                    let entry = doc.element(iface).name.as_str();
                    if !matches!(entry, "interface" | "Interface" | "type" | "Type") {
                        continue;
                    }
                    let first = doc.element(iface).children.iter().copied().find(|&c| {
                        match &doc.nodes[c].data {
                            NodeData::Comment { .. } => false,
                            NodeData::Text { decoded, .. } | NodeData::Cdata { decoded, .. } => {
                                !decoded.trim().is_empty()
                            }
                            _ => true,
                        }
                    });
                    let name = match first {
                        Some(idx) => match &doc.nodes[idx].data {
                            NodeData::Element(e) => e.name.trim().to_string(),
                            NodeData::Text { decoded, .. } | NodeData::Cdata { decoded, .. } => {
                                decoded.trim().to_string()
                            }
                            _ => String::new(),
                        },
                        None => String::new(),
                    };
                    if !name.is_empty() {
                        out.interfaces.push(name);
                    }
                }
            }
            "volatile" => out.volatile = doc.truthy_child(root, &e.name),
            "properties" => {
                // Multiple `<Properties>` sections side by side (the one-section-per-property synthesized form) append section by section;
                // never replace a whole section (a later one would swallow the earlier).
                out.properties
                    .extend(extract_properties_list(doc, child, &lines, 0, &mut nesting));
            }
            "components" => {
                for comp in doc.child_elements(child) {
                    let ce = doc.element(comp);
                    out.components.push(ComponentDef {
                        name: ce.name.clone(),
                        name_span: ce.name_span,
                        line: lines.line_of(ce.name_span.start),
                        component_type: doc.scalar_child_value(comp, "Type"),
                        persistent: doc
                            .child_element(comp, "Persistent")
                            .map(|_| doc.truthy_child(comp, "Persistent")),
                    });
                }
            }
            "basemethods" => {
                out.base_methods = extract_methods(doc, child, &lines);
            }
            "cellmethods" => {
                out.cell_methods = extract_methods(doc, child, &lines);
            }
            "clientmethods" => {
                out.client_methods = extract_methods(doc, child, &lines);
            }
            _ => out.extra_sections.push((e.name.clone(), e.name_span)),
        }
    }
    out.diagnostics.extend(nesting);
    out
}

/// Property-list extraction shared by sections and nesting (`Properties` container element → per property; `depth` = the container
/// nesting level, bounded by [`MAX_PROPERTY_NESTING`] through [`nested_properties`]).
fn extract_properties_list(
    doc: &Document,
    section: usize,
    lines: &LineMap,
    depth: usize,
    diagnostics: &mut Vec<Diagnostic>,
) -> Vec<PropertyDef> {
    doc.child_elements(section)
        .into_iter()
        .map(|prop| extract_property(doc, prop, lines, depth, diagnostics))
        .collect()
}

/// Descend into one nested property container, or past [`MAX_PROPERTY_NESTING`] record a
/// diagnostic and leave the property without children.
fn nested_properties(
    doc: &Document,
    section: usize,
    lines: &LineMap,
    depth: usize,
    diagnostics: &mut Vec<Diagnostic>,
) -> Vec<PropertyDef> {
    if depth >= MAX_PROPERTY_NESTING {
        let e = doc.element(section);
        diagnostics.push(Diagnostic::new(
            DiagCode::NestingTooDeep,
            Severity::Error,
            e.name_span,
            format!(
                "<Properties> nesting exceeds {MAX_PROPERTY_NESTING} levels; nested properties are skipped"
            ),
        ));
        return Vec::new();
    }
    extract_properties_list(doc, section, lines, depth + 1, diagnostics)
}

fn extract_property(
    doc: &Document,
    idx: usize,
    lines: &LineMap,
    depth: usize,
    diagnostics: &mut Vec<Diagnostic>,
) -> PropertyDef {
    let e = doc.element(idx);
    let mut prop = PropertyDef {
        name: e.name.clone(),
        name_span: e.name_span,
        line: lines.line_of(e.name_span.start),
        type_name: None,
        type_refs: Vec::new(),
        of_ref: None,
        flags_raw: None,
        flags: Vec::new(),
        default_value: None,
        detail_level: None,
        database_length: None,
        identifier: None,
        persistent: None,
        sensitive: false,
        extra_tags: Vec::new(),
        children: Vec::new(),
        array_element: None,
    };
    // RUST-139 nested face: the `<of>` element span (anchor of the synthesized value element) plus the `<Properties>`
    // nested inside `<Type>` (element child properties of an ARRAY of FIXED_DICT).
    let mut of_name_span: Option<Span> = None;
    let mut array_children: Option<Vec<PropertyDef>> = None;
    for child in doc.child_elements(idx) {
        let ce = doc.element(child);
        match canonical_tag(&ce.name).as_str() {
            "type" => {
                let refs = collect_type_refs(doc, child);
                prop.type_name = ce.first_text_token(doc);
                if let Some(o) = doc.child_element(child, "of") {
                    let text = doc.element(o).text(doc).trim().to_string();
                    if !text.is_empty() {
                        prop.of_ref = Some(text);
                        of_name_span = Some(doc.element(o).name_span);
                    }
                }
                if let Some(props) = doc.child_element(child, "Properties") {
                    array_children = Some(nested_properties(doc, props, lines, depth, diagnostics));
                }
                prop.type_refs = refs;
            }
            "properties" => {
                // FIXED_DICT child properties (isomorphic to TS parseProperties nested `<Properties>` recursion).
                prop.children = nested_properties(doc, child, lines, depth, diagnostics);
            }
            "flags" | "clientflags" => {
                let raw = ce.text(doc).trim().to_string();
                if !raw.is_empty() {
                    let tokens = normalize_flag_tokens(&raw);
                    // Merge the legacy dual tags (Client Flags + Flags), deduplicating while keeping order.
                    for t in tokens {
                        if !prop.flags.contains(&t) {
                            prop.flags.push(t);
                        }
                    }
                    let raw_full = match &prop.flags_raw {
                        Some(prev) => format!("{prev}|{raw}"),
                        None => raw,
                    };
                    prop.flags_raw = Some(raw_full);
                }
            }
            "default" => {
                let t = ce.text(doc).trim().to_string();
                if !t.is_empty() {
                    prop.default_value = Some(t);
                }
            }
            "detaillevel" => {
                let t = ce.text(doc).trim().to_string();
                if !t.is_empty() {
                    prop.detail_level = Some(t);
                }
            }
            "databaselength" => {
                let t = ce.text(doc).trim().to_string();
                if !t.is_empty() {
                    prop.database_length = Some(t);
                }
            }
            "identifier" => {
                let t = ce.text(doc).trim().to_string();
                if !t.is_empty() {
                    prop.identifier = Some(t);
                }
            }
            "persistent" => prop.persistent = Some(doc.truthy_child(idx, &ce.name)),
            "sensitive" => prop.sensitive = doc.truthy_child(idx, &ce.name) || prop.sensitive,
            _ => prop.extra_tags.push((ce.name.clone(), ce.name_span)),
        }
    }
    // RUST-139 nested face: ARRAY `<of>` → synthesized `value` element (isomorphic to TS arrayElement:
    // name always value, typeName = `<of>` text, line = parent line; flags/persistent/detailLevel/
    // databaseLength inherited from the parent, default/identifier/sensitive cleared, and arrayElement no longer
    // descends further (TS arrayElement: undefined). children = the `<Properties>` nested in `<Type>`.
    if let Some(of_span) = of_name_span {
        let children = array_children.take().unwrap_or_default();
        prop.array_element = Some(Box::new(PropertyDef {
            name: "value".to_string(),
            name_span: of_span,
            line: prop.line,
            type_name: prop.of_ref.clone(),
            type_refs: Vec::new(),
            of_ref: None,
            flags_raw: prop.flags_raw.clone(),
            flags: prop.flags.clone(),
            default_value: None,
            detail_level: prop.detail_level.clone(),
            database_length: prop.database_length.clone(),
            identifier: None,
            persistent: prop.persistent,
            sensitive: false,
            extra_tags: Vec::new(),
            children,
            array_element: None,
        }));
    }
    prop
}

fn extract_methods(doc: &Document, section: usize, lines: &LineMap) -> Vec<MethodDef> {
    let mut out = Vec::new();
    for m in doc.child_elements(section) {
        let me = doc.element(m);
        let mut args = Vec::new();
        let mut arg_type_refs = Vec::new();
        let mut return_type: Option<String> = None;
        let mut exposed = false;
        for child in doc.child_elements(m) {
            let ce = doc.element(child);
            match canonical_tag(&ce.name).as_str() {
                "arg" => {
                    let t = ce.text(doc).trim().to_string();
                    if !t.is_empty() {
                        args.push(t);
                        // Same caliber as the property type_refs (ARRAY/FIXED_DICT stripped +
                        // `<of>` text); an Arg used only by a directive yields an empty ref, reported as-is.
                        arg_type_refs.push(collect_type_refs(doc, child));
                    }
                }
                "returntype" => {
                    let t = ce.text(doc).trim().to_string();
                    if !t.is_empty() {
                        return_type = Some(t);
                    }
                }
                "exposed" => exposed = doc.truthy_child(m, &ce.name),
                _ => {}
            }
        }
        out.push(MethodDef {
            name: me.name.clone(),
            name_span: me.name_span,
            line: lines.line_of(me.name_span.start),
            args,
            arg_type_refs,
            return_type,
            exposed,
        });
    }
    out
}

/// Same caliber as TS collectTypeReferences: Type direct-text tokens (ARRAY/FIXED_DICT removed)
/// plus `<of>` text, in order of appearance.
pub fn collect_type_refs(doc: &Document, type_idx: usize) -> Vec<String> {
    let mut names = Vec::new();
    let e = doc.element(type_idx);
    for token in e.text(doc).split_whitespace() {
        if token != "ARRAY" && token != "FIXED_DICT" {
            names.push(token.to_string());
        }
    }
    for child in doc.child_elements(type_idx) {
        let ce = doc.element(child);
        if ce.name == "of" {
            let of = ce.text(doc).trim().to_string();
            if !of.is_empty() {
                names.push(of);
            }
        }
    }
    names
}

/// Normalized tag name: lowercase + spaces/underscores/hyphens removed (legacy spelling tolerance).
pub fn canonical_tag(name: &str) -> String {
    name.chars()
        .filter(|c| !matches!(c, ' ' | '_' | '-' | '\t'))
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Flag text → normalized tokens (joined by `|`).
///
/// Same base as TS defAnalyzer: trim + uppercase, then look up the engine's `g_entityFlagMapping`
/// 12-entry mapping table (entitydef.cpp:161-172) — beyond the 8 canonical names, 4 legacy aliases
/// `CELL`/`CELL_AND_CLIENT`/`CELL_AND_CLIENTS`/`CELL_AND_OTHER_CLIENTS`
/// land on the CELL_PUBLIC/CELL_PUBLIC_AND_OWN/ALL_CLIENTS/OTHER_CLIENTS slots;
/// On top of that, **legacy spelling tolerance**: `All Clients`/`ALL CLIENTS`/`ALL_CLIENTS`
/// and other whitespace/hyphen variants collapse to the canonical form (retry after stripping separators); unknown tokens are kept
/// verbatim in uppercase, never silently dropped.
pub fn normalize_flag_tokens(raw: &str) -> Vec<String> {
    const KNOWN: &[&str] = &[
        "BASE",
        "BASE_AND_CLIENT",
        "CELL_PUBLIC",
        "CELL_PRIVATE",
        "ALL_CLIENTS",
        "CELL_PUBLIC_AND_OWN",
        "OWN_CLIENT",
        "OTHER_CLIENTS",
    ];
    // Legacy alias spellings (entitydef.cpp:161-164; mapping target = canonical name).
    const ALIASES: &[(&str, &str)] = &[
        ("CELL", "CELL_PUBLIC"),
        ("CELL_AND_CLIENT", "CELL_PUBLIC_AND_OWN"),
        ("CELL_AND_CLIENTS", "ALL_CLIENTS"),
        ("CELL_AND_OTHER_CLIENTS", "OTHER_CLIENTS"),
    ];
    let mut out = Vec::new();
    for token in raw.split('|') {
        let upper = token.trim().to_uppercase();
        if upper.is_empty() {
            continue;
        }
        let canonical = if let Some((_, target)) = ALIASES.iter().find(|(a, _)| *a == upper) {
            (*target).to_string()
        } else if KNOWN.contains(&upper.as_str()) {
            upper
        } else {
            // Legacy variants: compare against the canonical form after stripping whitespace/hyphens (ALL CLIENTS → ALLCLIENTS → ALL_CLIENTS)
            let compact: String = upper
                .chars()
                .filter(|c| !matches!(c, ' ' | '_' | '-' | '\t'))
                .collect();
            match KNOWN
                .iter()
                .find(|k| k.chars().filter(|c| *c != '_').eq(compact.chars()))
            {
                Some(k) => (*k).to_string(),
                None => upper,
            }
        };
        if !out.contains(&canonical) {
            out.push(canonical);
        }
    }
    out
}

/// Three-domain flags (base/cell/client) mapping (ground truth from common.h, same table as TS defAnalyzer).
pub fn flag_domains(flags: &[String]) -> Vec<&'static str> {
    let mut has_base = false;
    let mut has_cell = false;
    let mut has_client = false;
    for f in flags {
        match f.as_str() {
            "BASE" => has_base = true,
            "BASE_AND_CLIENT" => {
                has_base = true;
                has_client = true;
            }
            "CELL_PUBLIC" | "CELL_PRIVATE" => has_cell = true,
            "ALL_CLIENTS" | "CELL_PUBLIC_AND_OWN" => {
                has_cell = true;
                has_client = true;
            }
            // KR-AUD-87:ED_FLAG_OWN_CLIENT(0x10)/ED_FLAG_OTHER_CLIENTS(0x80)
            // all sit within ENTITY_CELL_DATA_FLAGS (common.h:43) — the engine's
            // loadDefPropertys registers them into the cell map via hasCellFlags.
            "OWN_CLIENT" | "OTHER_CLIENTS" => {
                has_cell = true;
                has_client = true;
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    if has_base {
        out.push("base");
    }
    if has_cell {
        out.push("cell");
    }
    if has_client {
        out.push("client");
    }
    out
}

impl DefFile {
    pub fn methods(&self, section: MethodSection) -> &[MethodDef] {
        match section {
            MethodSection::Base => &self.base_methods,
            MethodSection::Cell => &self.cell_methods,
            MethodSection::Client => &self.client_methods,
        }
    }
}

// ---------------------------------------------------------------------------
// entities.xml
// ---------------------------------------------------------------------------

/// Entity registration entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntityEntry {
    pub name: String,
    pub name_span: Span,
    pub line: usize,
    /// Properties (hasBase/hasCell/hasClient etc., document order).
    pub attributes: Vec<(String, String)>,
}

/// entities.xml registration list (root pseudo-entry excluded; same caliber as TS getRegisteredEntities).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EntitiesFile {
    pub entities: Vec<EntityEntry>,
    pub diagnostics: Vec<Diagnostic>,
}

pub fn parse_entities(text: &str) -> EntitiesFile {
    let doc = crate::xml::parse(text, false);
    let lines = LineMap::new(text);
    let mut out = EntitiesFile {
        entities: Vec::new(),
        diagnostics: doc.diagnostics.clone(),
    };
    let root = match doc.root() {
        Some(r) => r,
        None => return out,
    };
    for child in doc.child_elements(root) {
        let e = doc.element(child);
        if e.name == "root" {
            continue;
        }
        out.entities.push(EntityEntry {
            name: e.name.clone(),
            name_span: e.name_span,
            line: lines.line_of(e.name_span.start),
            attributes: e
                .attributes
                .iter()
                .map(|a| (a.name.clone(), a.value.clone()))
                .collect(),
        });
    }
    out
}

// ---------------------------------------------------------------------------
// types.xml
// ---------------------------------------------------------------------------

/// Custom type declarations (same caliber as TS compositionRoots::parseTypesXml).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TypeKind {
    FixedDict,
    Array,
    Builtin,
}

/// FIXED_DICT key fields (per property: name + first token of the Type directive + `<of>` element;
/// consumed by the RUST-136 hover fullType; not in the parser golden).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypeField {
    pub name: String,
    /// First token of the field's `<Type>` direct text (ARRAY/builtin name/custom name).
    pub directive: String,
    /// The `<of>` element type of the field's `<Type>` (ARRAY field).
    pub of_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypeDecl {
    pub name: String,
    pub name_span: Span,
    pub line: usize,
    pub kind: TypeKind,
    /// First token of the directive text (FIXED_DICT/ARRAY or redirect target; consumed by the PR-008 type graph
    /// alias node; not in the parser golden).
    pub directive: Option<String>,
    /// Last-segment symbol of a FIXED_DICT implementedBy (MODULE.Symbol → Symbol).
    pub implemented_by_symbol: Option<String>,
    /// FIXED_DICT key-field type references (Type collected per property).
    pub field_refs: Vec<String>,
    /// FIXED_DICT key fields (name+directive+of; same source as field_refs, per property; consumed by the RUST-136
    /// fullType; not in the parser golden).
    pub fields: Vec<TypeField>,
    /// The `<of>` element type of an ARRAY.
    pub element_ref: Option<String>,
}

/// The types.xml type table.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TypesFile {
    pub types: Vec<TypeDecl>,
    pub diagnostics: Vec<Diagnostic>,
}

pub fn parse_types(text: &str) -> TypesFile {
    let doc = crate::xml::parse(text, false);
    extract_types(&doc, text)
}

pub fn extract_types(doc: &Document, raw_text: &str) -> TypesFile {
    let lines = LineMap::new(raw_text);
    let mut out = TypesFile {
        types: Vec::new(),
        diagnostics: doc.diagnostics.clone(),
    };
    let root = match doc.root() {
        Some(r) => r,
        None => return out,
    };
    for child in doc.child_elements(root) {
        let e = doc.element(child);
        let text_directive = e.first_text_token(doc).unwrap_or_default();
        // Element-form top-level declarations wrap their directive (`<X><ARRAY>…` or
        // `<X><FIXED_DICT>…`) instead of storing it as direct text.
        let directive_element = doc
            .child_element(child, "FIXED_DICT")
            .or_else(|| doc.child_element(child, "ARRAY"));
        // Attribute-form entry (`<JSONDATA type="UINT32"/>`): with no text directive, fall back to the `type`
        // attribute value (PR-012 gate §1.3-(1) caliber closed: attribute-form entries were previously skipped, inconsistent with the TS provider/
        // parseTypesXml registration face; for an attribute-form ARRAY the element type falls back to the `of` attribute).
        let directive = if !text_directive.is_empty() {
            text_directive
        } else if let Some(element) = directive_element {
            doc.element(element).name.clone()
        } else {
            e.attributes
                .iter()
                .find(|a| a.name == "type")
                .map(|a| a.value.trim().to_string())
                .unwrap_or_default()
        };
        let definition_node = directive_element.unwrap_or(child);
        let kind = match directive.as_str() {
            "FIXED_DICT" => TypeKind::FixedDict,
            "ARRAY" => TypeKind::Array,
            "" => continue, // Empty entries (comment-only spots) produce nothing, matching TS
            _ => TypeKind::Builtin,
        };
        let (implemented_by_symbol, field_refs, fields, element_ref) = match kind {
            TypeKind::FixedDict => {
                let symbol = doc
                    .scalar_child_value(definition_node, "implementedBy")
                    .map(|full| {
                        full.trim()
                            .rsplit('.')
                            .next()
                            .unwrap_or("")
                            .trim()
                            .to_string()
                    })
                    .filter(|s| !s.is_empty());
                let mut field_refs = Vec::new();
                let mut fields = Vec::new();
                if let Some(props) = doc.child_element(definition_node, "Properties") {
                    for prop in doc.child_elements(props) {
                        if let Some(t) = doc.child_element(prop, "Type") {
                            field_refs.extend(collect_type_refs(doc, t));
                            fields.push(TypeField {
                                name: doc.element(prop).name.clone(),
                                directive: doc.element(t).first_text_token(doc).unwrap_or_default(),
                                of_ref: doc
                                    .child_element(t, "of")
                                    .map(|o| doc.element(o).text(doc).trim().to_string())
                                    .filter(|s| !s.is_empty()),
                            });
                        }
                    }
                }
                (symbol, field_refs, fields, None)
            }
            TypeKind::Array => {
                let element_ref = doc
                    .child_element(definition_node, "of")
                    .map(|of| doc.element(of).text(doc).trim().to_string())
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        // Attribute form: the element type of `<X type="ARRAY" of="UINT32"/>`.
                        e.attributes
                            .iter()
                            .find(|a| a.name == "of")
                            .map(|a| a.value.trim().to_string())
                            .filter(|s| !s.is_empty())
                    });
                (None, Vec::new(), Vec::new(), element_ref)
            }
            TypeKind::Builtin => (None, Vec::new(), Vec::new(), None),
        };
        out.types.push(TypeDecl {
            name: e.name.clone(),
            name_span: e.name_span,
            line: lines.line_of(e.name_span.start),
            kind,
            directive: if directive.is_empty() {
                None
            } else {
                Some(directive)
            },
            implemented_by_symbol,
            field_refs,
            fields,
            element_ref,
        });
    }
    out
}

// ---------------------------------------------------------------------------
// alias.xml
// ---------------------------------------------------------------------------

/// Alias association (extraction result of the same caliber as TS buildAliasXmlCustomTypeInfo).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AliasDecl {
    pub name: String,
    pub name_span: Span,
    pub line: usize,
    /// Alias target: first non-empty text of a Type child / tag name of the first non-Type child element /
    /// the entity's own first non-empty text; with none of these, no entry is produced.
    pub alias_type: String,
}

/// The alias.xml association table.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AliasFile {
    pub aliases: Vec<AliasDecl>,
    /// Attribute-form alias (`<Foo type="ARRAY" of="UINT32"/>`; the current TS implementation skips it, while Rust
    /// keeps it structured; not in the parity golden).
    pub attribute_aliases: Vec<(String, Vec<(String, String)>)>,
    pub diagnostics: Vec<Diagnostic>,
}

pub fn parse_alias(text: &str) -> AliasFile {
    let document = crate::xml::parse(text, false);
    let doc = &document;
    let lines = LineMap::new(text);
    let mut out = AliasFile {
        aliases: Vec::new(),
        attribute_aliases: Vec::new(),
        diagnostics: doc.diagnostics.clone(),
    };
    let root = match doc.root() {
        Some(r) => r,
        None => return out,
    };
    for child in doc.child_elements(root) {
        let e = doc.element(child);
        let type_child = doc.child_element(child, "Type");
        let other_child = doc
            .child_elements(child)
            .into_iter()
            .find(|&c| doc.element(c).name != "Type");
        let direct_text_non_empty = direct_text_token(doc, child);
        match (type_child, other_child, direct_text_non_empty) {
            (None, None, None) => {
                // Same caliber as TS: no child element and no non-empty text → skip; attribute form kept structured.
                if !e.attributes.is_empty() {
                    out.attribute_aliases.push((
                        e.name.clone(),
                        e.attributes
                            .iter()
                            .map(|a| (a.name.clone(), a.value.clone()))
                            .collect(),
                    ));
                }
            }
            (tc, oc, dt) => {
                let alias_type = match (tc, oc, dt) {
                    (Some(t), _, _) => doc
                        .element(t)
                        .text(doc)
                        .split_whitespace()
                        .next()
                        .map(str::to_string)
                        .unwrap_or_else(|| "ALIAS".to_string()),
                    (None, Some(c), _) => doc.element(c).name.clone(),
                    (None, None, Some(text)) => text,
                    (None, None, None) => "ALIAS".to_string(),
                };
                out.aliases.push(AliasDecl {
                    name: e.name.clone(),
                    name_span: e.name_span,
                    line: lines.line_of(e.name_span.start),
                    alias_type,
                });
            }
        }
    }
    out
}

/// First non-empty trimmed text token (direct text child nodes).
fn direct_text_token(doc: &Document, idx: usize) -> Option<String> {
    doc.element(idx)
        .text(doc)
        .split_whitespace()
        .next()
        .map(str::to_string)
}

// ---------------------------------------------------------------------------
// Inheritance/component trees (SEM-007/SEM-008 basic version)
// ---------------------------------------------------------------------------

/// One node in an entity's inheritance chain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChainNode {
    pub entity: String,
    pub parent: Option<String>,
}

/// Entity inheritance chain resolution: `parents` maps entity name → the Parent declaration extracted from its .def.
/// Returns (the chain from this entity to the root, cycle diagnostics). On a cycle it truncates at the repeat point with a precise diagnostic,
/// never looping forever (same class of guarantee as SEM-004/IDX-005).
pub fn resolve_parent_chain(
    entity: &str,
    parents: &std::collections::HashMap<String, String>,
) -> (Vec<ChainNode>, Option<Diagnostic>) {
    let mut chain = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut current = Some(entity.to_string());
    let mut cycle = None;
    while let Some(name) = current {
        if !seen.insert(name.clone()) {
            cycle = Some(Diagnostic::new(
                crate::diag::DiagCode::InheritanceCycle,
                crate::diag::Severity::Error,
                Span::new(0, 0),
                format!("实体继承链存在环:{name}"),
            ));
            break;
        }
        let parent = parents.get(&name).cloned();
        chain.push(ChainNode {
            entity: name.clone(),
            parent: parent.clone(),
        });
        current = parent;
    }
    (chain, cycle)
}

/// Component tree: entity → list of component types (shallow; re-nesting component defs is done by the caller's recursion).
pub fn component_types(def: &DefFile) -> Vec<String> {
    def.components
        .iter()
        .filter_map(|c| c.component_type.clone())
        .collect()
}
