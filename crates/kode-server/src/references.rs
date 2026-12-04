//! references response chain (RUST-138 batch 1 corpus face + batch 2 semantic-classification face,
//! IDE-NAV-017/018 sunk down).
//!
//! Face = **corpus reference sites**: UTF-16 position -> symbol target (kind+name) -> LSP Location
//! list. Shares the HoverEngine corpus view with definition.rs; the TS production face
//! (src/defSymbolReferences.ts + src/typesXmlReferences.ts) splits into two halves:
//! - **pure corpus half** (batch 1): reference-site scans + corpus declaration drop points for def type
//!   names (`<Type>/<Arg>/<of>` values), entity names (`<Parent>` values), interface names (`<Interfaces>` wrapper
//!   values) and top-level symbols (declared names / value references);
//! - **semantic-classification half** (batch 2): three-way classification of same-name sites across
//!   roots/trees (Semantic = the site domain's declaration resolves to the query declaration /
//!   Shadow = a different declaration / Dangling = unresolvable in the site domain) -- "a real reference
//!   is provable via the type IR"; both faces share the def_reference_query/types_reference_query query core;
//! - **entityMapping runtime half** (batch 3+, not in this batch): Properties attribute access, three-method
//!   section implementations / receiver calls, python data dicts / cellData key families — TS goes through
//!   EntityMappingManager to look up the py implementation; Rust has no such capability, stays null.
//!
//! Point-by-point isomorphism (TS -> Rust):
//! - `wordAt(offset)` ASCII `\w` word expansion (JS `/\w/` strictly ASCII, unlike hover's
//!   Unicode is_alphanumeric); single position parameter at the entry, the word computed inside the resolver;
//! - `resolveDefSymbolReferenceTarget`: chain walk four arms (KR-AUD-77: the wrappers directly
//!   under `<Interfaces>` spelled interface/Interface/type/Type, priority to judge interface;
//!   `Type/Arg/of` values -> type; `Parent` value -> parent; `Interfaces`
//!   span -> interface); container literals ARRAY/FIXED_DICT and empty words rejected;
//! - `resolveTypesXmlSymbolName`: top-level declaration name (parent is the `<root>` literal && word ==
//!   element name && offset inside the opening-tag span) + references within `Type/Arg/of` values;
//! - `scanTypeReferencesInXml`: `<Type>` direct text (container literals excluded) + Type direct
//!   `<of>` child element values + `<Arg>` direct text + free `<of>` (parent not Type) values;
//! - `collectTokenSites`: value span split into tokens on whitespace; `indexOf` advances to locate each
//!   (repeated tokens each get a site);
//! - built-in types (same table as KBENGINE_TYPES) have no reference face -> None;
//! - declaration drop points corpus-ified: a custom type = the declaration line in the same root's types_files (TS
//!   findCustomTypeInfo/findCustomTypeDeclarationInfo's workspaceRoot scoping);
//!   entity = first line of `{entity_defs_root}/{name}.def` (the findEntityDefinitionFile
//!   single rule); interface = first line of `{entity_defs_root}/interfaces/{name}.def`
//!   (findDefinitionFileByCategory('interface')); the types.xml arm has no declaration site
//!   (TS provideTypesXmlReferences ignores includeDeclaration and emits no declaration);
//! - dedup keys: decl = `file:line` (no column, same as TS), site = `file:line:start`;
//!   with includeDeclaration=true the declaration comes first.
//!
//! New engine residency: the def/types corpus **raw text** (`texts`; reference scanning re-scans whole files
//! while definition/hover only consume the parse model and do not need the raw text). Memory cost = def/xml
//! asset bytes (structured assets, small scale); BodyOnly (same model, different text, e.g. comment
//! add/remove) also refreshes the raw text — reference-site coordinates depend directly on raw-text line
//!
//! positions; stale text cannot be used.
//! Product-face fact (honest boundary): TS-side references go through ReferenceProvider (languageProviders/
//! references.ts); the Rust side in this batch lands only the pure library + parity golden; the LSP wiring of
//! `textDocument/references` server.rs belongs to batch 2+ (server.rs's existing in-flight changes,

use kode_parser::dep::{file_kind_of_uri, FileKind};
use kode_parser::model::TypeDecl;
use kode_parser::xml;
use kode_vfs::store::DocumentKey;

use crate::definition::{
    byte_offset_to_position, deepest_element_with_chain, file_head_location, is_builtin_type,
    line_start_location, position_to_byte_offset, DefinitionLocation, LspPosition, LspRange,
};
use crate::hover::HoverEngine;

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

/// Reference kind of the symbol at the def cursor (same shape as TS DefSymbolReferenceKind).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefKind {
    Type,
    Parent,
    Interface,
}

/// The reference target resolved at the cursor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefTarget {
    pub kind: RefKind,
    pub name: String,
}

/// One reference site (same shape as TS TypesXmlRefSite: file + 0-based line + in-line UTF-16 start/end columns).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefSite {
    pub uri: String,
    pub line: u32,
    pub start: u32,
    pub end: u32,
}

/// Semantic classification of reference sites (RUST-138 batch 2: same-name three-way split across roots/trees):
/// - `Semantic`: the site's own resolution domain resolves the name to the declaration == the query
///   IR node) — a genuine semantic reference;
/// - `Shadow`: resolves to a **different** declaration in the site domain (another-root same-name types declaration /
///   same-name entity def / same-name interface def, including multiple entity_defs trees in one root) — syntactic same-name;
/// - `Dangling`: unresolvable in the site domain (the asset tree has no such symbol) — syntactic same-name
///   and dangling.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum SemanticClass {
    Semantic,
    Shadow,
    Dangling,
}

impl SemanticClass {
    pub fn as_str(self) -> &'static str {
        match self {
            SemanticClass::Semantic => "semantic",
            SemanticClass::Shadow => "shadow",
            SemanticClass::Dangling => "dangling",
        }
    }
}

impl serde::Serialize for SemanticClass {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

/// A classified reference site (evidence = the declaration path hit in the site domain; Dangling has no evidence, no guessing).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClassifiedSite {
    pub site: RefSite,
    pub semantic: SemanticClass,
    pub evidence: Option<String>,
}

/// Container literals are not type symbols (same table as TS CONTAINER_LITERALS).
const CONTAINER_LITERALS: &[&str] = &["ARRAY", "FIXED_DICT"];

/// The four wrapper spellings the engine accepts under `<Interfaces>` (same table and order as TS
/// defRenamer.INTERFACE_WRAPPER_NAMES — Set insertion order is the scan order,
/// entitydef.cpp:563-566, case-sensitive).
const INTERFACE_WRAPPER_NAMES: &[&str] = &["interface", "Interface", "type", "Type"];

fn is_container_literal(word: &str) -> bool {
    CONTAINER_LITERALS.contains(&word)
}

// ---------------------------------------------------------------------------
// Word and token location (collectTokenSites mirror)
// ---------------------------------------------------------------------------

/// Isomorphic to TS wordAt: ASCII `\w` word expansion at offset (JS `/\w/` = [A-Za-z0-9_];
/// not hover::word_at's Unicode semantics — both TS wordAt sites are ASCII).
fn word_at_offset(text: &str, offset: usize) -> String {
    let offset = offset.min(text.len());
    let mut start = offset;
    while start > 0 {
        let mut prev = start - 1;
        while !text.is_char_boundary(prev) {
            prev -= 1;
        }
        let Some(c) = text[prev..].chars().next() else {
            break;
        };
        if !(c.is_ascii_alphanumeric() || c == '_') {
            break;
        }
        start = prev;
    }
    let mut end = offset;
    while end < text.len() {
        let Some(c) = text[end..].chars().next() else {
            break;
        };
        if !(c.is_ascii_alphanumeric() || c == '_') {
            break;
        }
        end += c.len_utf8();
    }
    text[start..end].to_string()
}

/// Split tokens on whitespace (equivalent of JS `split(/\s+/)`: empty segments yield no token; the
/// corpus is ASCII, so Unicode whitespace differences do not matter).
fn for_each_token(raw: &str, mut visit: impl FnMut(&str)) {
    let mut token_start: Option<usize> = None;
    for (idx, ch) in raw.char_indices() {
        if ch.is_whitespace() {
            if let Some(start) = token_start.take() {
                visit(&raw[start..idx]);
            }
        } else if token_start.is_none() {
            token_start = Some(idx);
        }
    }
    if let Some(start) = token_start {
        visit(&raw[start..]);
    }
}

/// Isomorphic to TS collectTokenSites: locate each whitespace-separated token in the [start,end) value
/// range (`indexOf` advances from search_from; stop when not found or past the range); token ==
/// target records a reference site; with exclude_containers, ARRAY/FIXED_DICT are skipped (the types.xml
/// scan face; the def-side collection carries no exclusion — the two TS collectTokenSites sites differ in parameters).
fn token_sites(
    text: &str,
    uri: &str,
    start: usize,
    end: usize,
    target: &str,
    exclude_containers: bool,
    sites: &mut Vec<RefSite>,
) {
    let end = end.min(text.len());
    if start >= end {
        return;
    }
    let raw = &text[start..end];
    let mut search_from = start;
    for_each_token(raw, |token| {
        let Some(idx) = text[search_from..].find(token).map(|i| search_from + i) else {
            return;
        };
        if idx >= end {
            return;
        }
        if !(exclude_containers && is_container_literal(token)) && token == target {
            let pos = byte_offset_to_position(text, idx);
            let width: u32 = token.chars().map(|c| c.len_utf16() as u32).sum();
            sites.push(RefSite {
                uri: uri.to_string(),
                line: pos.line,
                start: pos.character,
                end: pos.character + width,
            });
        }
        search_from = idx + token.len();
    });
}

// ---------------------------------------------------------------------------
// Reference-site scanning (scanTypeReferencesInXml / scanDefTagValueSites mirror)
// ---------------------------------------------------------------------------

/// Pre-order walk over every element carrying the tag above it (a child directly under the root carries the root's tag).
fn walk_with_parent(
    doc: &xml::Document,
    node: usize,
    parent_name: Option<&str>,
    visit: &mut impl FnMut(usize, Option<&str>),
) {
    visit(node, parent_name);
    let name = doc.element(node).name.clone();
    for &child in &doc.element(node).children {
        if matches!(doc.nodes[child].data, xml::NodeData::Element(_)) {
            walk_with_parent(doc, child, Some(&name), visit);
        }
    }
}

/// Isomorphic to TS scanTypeReferencesInXml: within one .def / types.xml segment, every site of the
/// target type name gets recorded as a reference site.
pub fn scan_type_references_in_xml(text: &str, uri: &str, target: &str) -> Vec<RefSite> {
    let doc = xml::parse(text, true);
    let Some(root) = doc.root() else {
        return Vec::new();
    };
    let mut sites = Vec::new();
    walk_with_parent(&doc, root, None, &mut |node, parent_name| {
        let el = doc.element(node);
        match el.name.as_str() {
            "Type" => {
                // Direct text (container literals excluded) + direct `<of>` child element values (not excluded).
                for &child in &el.children {
                    if let xml::NodeData::Text { span, .. } = &doc.nodes[child].data {
                        token_sites(text, uri, span.start, span.end, target, true, &mut sites);
                    }
                }
                for &child in &el.children {
                    if matches!(doc.nodes[child].data, xml::NodeData::Element(_))
                        && doc.element(child).name == "of"
                    {
                        let content = doc.element(child).content_span;
                        token_sites(
                            text,
                            uri,
                            content.start,
                            content.end,
                            target,
                            false,
                            &mut sites,
                        );
                    }
                }
            }
            "Arg" => {
                for &child in &el.children {
                    if let xml::NodeData::Text { span, .. } = &doc.nodes[child].data {
                        token_sites(text, uri, span.start, span.end, target, false, &mut sites);
                    }
                }
            }
            "of" if parent_name != Some("Type") => {
                // Free `<of>` (its direct child already taken by the Type branch).
                let content = el.content_span;
                token_sites(
                    text,
                    uri,
                    content.start,
                    content.end,
                    target,
                    false,
                    &mut sites,
                );
            }
            _ => {}
        }
    });
    sites
}

/// Isomorphic to TS scanDefTagValueSites: reference sites of all `<tag_name>` value-range tokens ==
/// target within a single file; with only_direct_interfaces_child only direct children of `<Interfaces>`
/// count (KR-AUD-77: same-name elements like attribute `<Type>` are not miscounted).
fn scan_def_tag_value_sites(
    text: &str,
    uri: &str,
    tag_name: &str,
    target: &str,
    only_direct_interfaces_child: bool,
) -> Vec<RefSite> {
    let doc = xml::parse(text, true);
    let Some(root) = doc.root() else {
        return Vec::new();
    };
    let mut sites = Vec::new();
    walk_with_parent(&doc, root, None, &mut |node, parent_name| {
        let el = doc.element(node);
        if el.name != tag_name {
            return;
        }
        if only_direct_interfaces_child && parent_name != Some("Interfaces") {
            return;
        }
        let content = el.content_span;
        token_sites(
            text,
            uri,
            content.start,
            content.end,
            target,
            false,
            &mut sites,
        );
    });
    sites
}

// ---------------------------------------------------------------------------
// Cursor target identification (resolveDefSymbolReferenceTarget /
// resolveTypesXmlSymbolName mirror)
// ---------------------------------------------------------------------------

/// Isomorphic to TS resolveDefSymbolReferenceTarget: the reference kind of the symbol at the def cursor.
/// When the offset falls on text it matches "text node.parent" (= the deepest element containing the offset); on a tag
/// same as findDeepestElementAtOffset at the time—the two TS arms merge into the deepest
/// element chain. Container literals and empty words rejected; a wrapper directly hanging
pub(crate) fn def_symbol_reference_target_at(text: &str, offset: usize) -> Option<RefTarget> {
    let doc = xml::parse(text, true);
    let root = doc.root()?;
    let (_hit, chain) = deepest_element_with_chain(&doc, root, offset)?;
    let word = word_at_offset(text, offset);
    if word.is_empty() || is_container_literal(&word) {
        return None;
    }
    for idx in (0..chain.len()).rev() {
        let el = doc.element(chain[idx]);
        let parent_name = if idx > 0 {
            Some(doc.element(chain[idx - 1]).name.as_str())
        } else {
            None
        };
        let content = el.content_span;
        let in_value = offset >= content.start && offset <= content.end;
        // KR-AUD-77: a wrapper directly hanging `<Interfaces>` is judged an interface first (`<Interfaces>`
        // outside still same-named `<Type>` is the property type).
        if INTERFACE_WRAPPER_NAMES.contains(&el.name.as_str())
            && parent_name == Some("Interfaces")
            && in_value
        {
            return Some(RefTarget {
                kind: RefKind::Interface,
                name: word,
            });
        }
        if (el.name == "Type" || el.name == "Arg" || el.name == "of") && in_value {
            return Some(RefTarget {
                kind: RefKind::Type,
                name: word,
            });
        }
        if el.name == "Parent" && in_value {
            return Some(RefTarget {
                kind: RefKind::Parent,
                name: word,
            });
        }
        if el.name == "Interfaces" && in_value {
            return Some(RefTarget {
                kind: RefKind::Interface,
                name: word,
            });
        }
    }
    None
}

/// isomorphic to TS resolveTypesXmlSymbolName: the type name of the symbol at the types.xml cursor
/// (top-level declaration name or a `Type/Arg/of` value reference; container literal/implementedBy/other
/// tags None).
pub(crate) fn types_xml_symbol_name_at(text: &str, offset: usize) -> Option<String> {
    let doc = xml::parse(text, true);
    let root = doc.root()?;
    let (_hit, chain) = deepest_element_with_chain(&doc, root, offset)?;
    let el_idx = *chain.last()?;
    let el = doc.element(el_idx);
    let word = word_at_offset(text, offset);
    if word.is_empty() || is_container_literal(&word) {
        return None;
    }
    // top-level type declaration name: parent is `<root>` (literal 'root'; TS element.parent?.name
    // === 'root'), cursor in the open-tag segment (word == element name && offset < contentStart).
    if chain.len() >= 2
        && doc.element(chain[chain.len() - 2]).name == "root"
        && el.name == word
        && offset < el.content_span.start
    {
        return Some(word);
    }
    // reference inside a `Type/Arg/of` value.
    if (el.name == "Type" || el.name == "Arg" || el.name == "of")
        && offset >= el.content_span.start
        && offset <= el.content_span.end
    {
        return Some(word);
    }
    None
}

// ---------------------------------------------------------------------------
// response chain (HoverEngine corpus view)
// ---------------------------------------------------------------------------

/// query resolution product (shared by the batch 1 positional face and the batch 2 semantic face): target + declaration landing + corpus
/// site. The positional face consumes declaration+site; the semantic face consumes target+site and classifies per item.
struct ReferenceQuery {
    target: RefTarget,
    declaration: Option<DefinitionLocation>,
    sites: Vec<RefSite>,
}

fn site_location(site: &RefSite) -> DefinitionLocation {
    let pos = LspPosition {
        line: site.line,
        character: site.start,
    };
    DefinitionLocation {
        uri: site.uri.clone(),
        range: LspRange {
            start: pos.clone(),
            end: pos,
        },
    }
}

/// declaration first + site order; dedup key: decl = file:line (no column),
/// site = file:line:start (TS same). `sites` is passed to the semantic filter face as the filtered subset
/// (the positional face passes the full set).
fn assemble_reference_locations(
    query: &ReferenceQuery,
    include_declaration: bool,
    sites: &[RefSite],
) -> Option<Vec<DefinitionLocation>> {
    let mut locations = Vec::new();
    let mut seen = std::collections::HashSet::new();
    if include_declaration {
        if let Some(decl) = &query.declaration {
            seen.insert(format!("{}:{}", decl.uri, decl.range.start.line));
            locations.push(decl.clone());
        }
    }
    for site in sites {
        let dedup_key = format!("{}:{}:{}", site.uri, site.line, site.start);
        if seen.insert(dedup_key) {
            locations.push(site_location(site));
        }
    }
    if locations.is_empty() {
        None
    } else {
        Some(locations)
    }
}

impl HoverEngine {
    /// interaction entry: UTF-16 position → symbol target → Location list (includeDeclaration
    /// only applies to the def face; the types.xml face TS ignores this flag). Unknown symbols/empty results truthfully
    /// None (allowed by LSP), nothing fabricated.
    pub fn references(
        &self,
        key: &DocumentKey,
        text: &str,
        line: u32,
        character: u32,
        include_declaration: bool,
    ) -> Option<Vec<DefinitionLocation>> {
        self.references_at(key, text, line, character, include_declaration)
    }

    /// positional entry (same style for golden generation; 0-based lines).
    pub fn references_at(
        &self,
        key: &DocumentKey,
        text: &str,
        line0: u32,
        character: u32,
        include_declaration: bool,
    ) -> Option<Vec<DefinitionLocation>> {
        match file_kind_of_uri(&key.uri) {
            FileKind::Def => self.def_references(key, text, line0, character, include_declaration),
            FileKind::Types => self.types_references(key, text, line0, character),
            // python docs (entityMapping runtime face)/entities.xml/alias.xml
            // no Rust reference face (TS provider same null).
            _ => None,
        }
    }

    /// def query core (shared by the batch 1 positional face and the batch 2 semantic face): cursor target → declaration landing +
    /// whole-corpus site; target unresolvable (both type chains empty / entity def missing) → None.
    fn def_reference_query(
        &self,
        key: &DocumentKey,
        text: &str,
        line0: u32,
        character: u32,
    ) -> Option<ReferenceQuery> {
        let offset = position_to_byte_offset(text, line0, character);
        let target = def_symbol_reference_target_at(text, offset)?;
        // builtin types have no reference face (TS builtIns same; includes ARRAY/FIXED_DICT containers).
        if is_builtin_type(&target.name) {
            return None;
        }
        let path = key.uri.as_path();
        let declaration: Option<DefinitionLocation>;
        let sites: Vec<RefSite>;
        match target.kind {
            RefKind::Type => {
                if let Some((types_path, decl)) = self.same_root_type_decl(key.root, &target.name) {
                    sites = self.custom_type_sites(&target.name);
                    declaration = Some(line_start_location(types_path, decl.line));
                } else {
                    let entity_path = self.entity_def_file(path, &target.name)?;
                    sites = self.entity_sites(&target.name);
                    declaration = Some(file_head_location(&entity_path));
                }
            }
            RefKind::Parent => {
                let entity_path = self.entity_def_file(path, &target.name)?;
                sites = self.entity_sites(&target.name);
                declaration = Some(file_head_location(&entity_path));
            }
            RefKind::Interface => {
                sites = self.interface_sites(&target.name);
                declaration = self
                    .interface_def_file(path, &target.name)
                    .map(|ref path| file_head_location(path));
            }
        }
        Some(ReferenceQuery {
            target,
            declaration,
            sites,
        })
    }

    /// types.xml query core (shared): symbol name → same-root types declaration existence gate → whole corpus
    /// .def + types.xml reference sites (the types.xml face has no declaration site—TS same).
    fn types_reference_query(
        &self,
        key: &DocumentKey,
        text: &str,
        line0: u32,
        character: u32,
    ) -> Option<ReferenceQuery> {
        let offset = position_to_byte_offset(text, line0, character);
        let name = types_xml_symbol_name_at(text, offset)?;
        // only emit references for custom types declared in same-root types.xml (builtin types are not
        // types.xml symbols, avoiding noise from same-named builtin usages across the whole repo).
        self.same_root_type_decl(key.root, &name)?;
        let mut sites = Vec::new();
        for uri in self.scan_corpus_uris() {
            let Some(content) = self.corpus_text(&uri) else {
                continue;
            };
            sites.extend(scan_type_references_in_xml(content, &uri, &name));
        }
        Some(ReferenceQuery {
            target: RefTarget {
                kind: RefKind::Type,
                name,
            },
            declaration: None,
            sites,
        })
    }

    /// def face (TS provideDefSymbolReferences corpus half).
    fn def_references(
        &self,
        key: &DocumentKey,
        text: &str,
        line0: u32,
        character: u32,
        include_declaration: bool,
    ) -> Option<Vec<DefinitionLocation>> {
        let query = self.def_reference_query(key, text, line0, character)?;
        assemble_reference_locations(&query, include_declaration, &query.sites)
    }

    /// types.xml face (TS provideTypesXmlReferences): symbol name → same-root types
    /// declaration existence gate → whole-corpus reference sites (no declaration site, no dedup—TS same; empty result
    /// None)。
    fn types_references(
        &self,
        key: &DocumentKey,
        text: &str,
        line0: u32,
        character: u32,
    ) -> Option<Vec<DefinitionLocation>> {
        let query = self.types_reference_query(key, text, line0, character)?;
        let locations: Vec<DefinitionLocation> = query.sites.iter().map(site_location).collect();
        if locations.is_empty() {
            None
        } else {
            Some(locations)
        }
    }

    /// corpus-ification of TS findCustomTypeInfo/findCustomTypeDeclarationInfo: the querying
    /// same-root (path_roots membership) types.xml declaration; types_files path first-seen in dictionary order.
    fn same_root_type_decl(
        &self,
        root: kode_vfs::store::RootId,
        name: &str,
    ) -> Option<(&String, &TypeDecl)> {
        for (types_path, types) in &self.types_files {
            if self.path_root_of(types_path) != Some(root) {
                continue;
            }
            if let Some(decl) = types.types.iter().find(|t| t.name == name) {
                return Some((types_path, decl));
            }
        }
        None
    }

    /// corpus-ification of TS findEntityDefinitionFile: {entity_defs_root}/{name}.def
    /// in the corpus (existence check; single rule, no candidate-ambiguity face).
    fn entity_def_file(&self, path: &str, name: &str) -> Option<String> {
        let defs_root = self.entity_defs_root(path)?;
        let candidate = format!("{defs_root}/{name}.def");
        self.corpus_defs.contains(&candidate).then_some(candidate)
    }

    /// corpus-ification of TS findDefinitionFileByCategory('interface'):
    /// `{entity_defs_root}/interfaces/{name}.def` (TS interfacesRoot single rule).
    fn interface_def_file(&self, path: &str, name: &str) -> Option<String> {
        let defs_root = self.entity_defs_root(path)?;
        let candidate = format!("{defs_root}/interfaces/{name}.def");
        self.corpus_defs.contains(&candidate).then_some(candidate)
    }

    /// corpus mirror of TS collectCustomTypeSites: whole-corpus .def + types.xml (def first
    /// then types, each in corpus dictionary order = TS findFilesAcrossRoots double glob concatenation order).
    fn custom_type_sites(&self, name: &str) -> Vec<RefSite> {
        let mut sites = Vec::new();
        for uri in self.scan_corpus_uris() {
            let Some(content) = self.corpus_text(&uri) else {
                continue;
            };
            sites.extend(scan_type_references_in_xml(content, &uri, name));
        }
        sites
    }

    /// corpus mirror of TS collectEntitySites: whole-corpus .def, each file's `<Parent>` value
    /// first, then type references (`scanTypeReferencesInXml`'s Type/Arg/of face).
    fn entity_sites(&self, name: &str) -> Vec<RefSite> {
        let mut sites = Vec::new();
        for uri in &self.corpus_defs {
            let Some(content) = self.corpus_text(uri) else {
                continue;
            };
            sites.extend(scan_def_tag_value_sites(
                content, uri, "Parent", name, false,
            ));
            sites.extend(scan_type_references_in_xml(content, uri, name));
        }
        sites
    }

    /// corpus mirror of TS collectInterfaceSites: whole-corpus .def, each file by wrapper
    /// spelling order (interface/Interface/type/Type) each pass, only `<Interfaces>`
    /// direct-hang counts.
    fn interface_sites(&self, name: &str) -> Vec<RefSite> {
        let mut sites = Vec::new();
        for uri in &self.corpus_defs {
            let Some(content) = self.corpus_text(uri) else {
                continue;
            };
            for tag in INTERFACE_WRAPPER_NAMES {
                sites.extend(scan_def_tag_value_sites(content, uri, tag, name, true));
            }
        }
        sites
    }

    /// reference scan corpus order (TS `[...defFiles, ...typesXmlFiles]` mirror): corpus
    /// def (dictionary order) + types (dictionary order).
    fn scan_corpus_uris(&self) -> Vec<String> {
        let mut uris: Vec<String> = self.corpus_defs.iter().cloned().collect();
        uris.extend(self.types_files.keys().cloned());
        uris
    }

    // -----------------------------------------------------------------------
    // semantic classification face (RUST-138 batch 2: real reference = provable by type IR)
    // -----------------------------------------------------------------------

    /// the declaration path of the name within the given file's resolution domain (same chain as the batch 1 query arm: Type = same-root
    /// types first-seen declaration in dictionary order, else entity def; Parent = entity def; Interface =
    /// interface def). None = domain unresolvable (no guessing). The domain is determined by **the site's own path**
    /// (defs_root walks path by path, multiple entity_defs trees under the same root do not cross).
    fn name_decl_path_at(&self, kind: RefKind, path: &str, name: &str) -> Option<String> {
        match kind {
            RefKind::Type => self
                .path_root_of(path)
                .and_then(|root| self.same_root_type_decl(root, name))
                .map(|(types_path, _)| types_path.clone())
                .or_else(|| self.entity_def_file(path, name)),
            RefKind::Parent => self.entity_def_file(path, name),
            RefKind::Interface => self.interface_def_file(path, name),
        }
    }

    /// the query's own declaration path (same chain as name_decl_path_at, in the query document's domain).
    /// same source as the batch 1 positional face declaration landing (Type=types declaration file/entity def; Interface
    /// can be None—the precedent of listing sites even when the positional face lacks a declaration position).
    fn query_decl_path(&self, key: &DocumentKey, query: &ReferenceQuery) -> Option<String> {
        self.name_decl_path_at(query.target.kind, key.uri.as_path(), &query.target.name)
    }

    /// per-site semantic classification (batch 2 core): the declaration in the site's domain == the query declaration (same IR node)
    /// → Semantic; different declaration (same-named types/entity/interface declaration in another root/tree)
    /// → Shadow; the site domain unresolvable → Dangling. Evidence = the declaration path hit in the site domain,
    /// Dangling has no evidence (no guessing).
    fn classify_sites(&self, key: &DocumentKey, query: &ReferenceQuery) -> Vec<ClassifiedSite> {
        let query_decl = self.query_decl_path(key, query);
        query
            .sites
            .iter()
            .map(|site| {
                let site_decl =
                    self.name_decl_path_at(query.target.kind, &site.uri, &query.target.name);
                let (semantic, evidence) = match (&site_decl, &query_decl) {
                    (Some(d), Some(q)) if d == q => (SemanticClass::Semantic, Some(d.clone())),
                    (Some(d), _) => (SemanticClass::Shadow, Some(d.clone())),
                    (None, _) => (SemanticClass::Dangling, None),
                };
                ClassifiedSite {
                    site: site.clone(),
                    semantic,
                    evidence,
                }
            })
            .collect()
    }

    /// keep only sites of real semantic references (filter face core).
    fn semantic_only_sites(&self, key: &DocumentKey, query: &ReferenceQuery) -> Vec<RefSite> {
        self.classify_sites(key, query)
            .into_iter()
            .filter(|c| c.semantic == SemanticClass::Semantic)
            .map(|c| c.site)
            .collect()
    }

    /// classification face entry: target + per-site semantic classification (0-based lines). Same gate as references_at
    /// (builtin type / unresolvable target / non-def·types document → None); an empty site set still returns
    /// (the classification face is honest, the caller takes what it needs).
    pub fn classified_references(
        &self,
        key: &DocumentKey,
        text: &str,
        line0: u32,
        character: u32,
    ) -> Option<(RefTarget, Vec<ClassifiedSite>)> {
        match file_kind_of_uri(&key.uri) {
            FileKind::Def => {
                let query = self.def_reference_query(key, text, line0, character)?;
                let sites = self.classify_sites(key, &query);
                Some((query.target, sites))
            }
            FileKind::Types => {
                let query = self.types_reference_query(key, text, line0, character)?;
                let sites = self.classify_sites(key, &query);
                Some((query.target, sites))
            }
            // python docs (entityMapping runtime face)/entities.xml/alias.xml
            // no Rust reference face (TS provider same null).
            _ => None,
        }
    }

    /// semantic filter face: keep only Locations of real semantic references (Semantic) (def face
    /// declaration first + dedup same as the positional face; the types face without a declaration does not dedup like the positional face; empty result
    /// None). Cross-root same-named different declarations (Shadow) and unresolvable (Dangling) are not listed.
    pub fn semantic_reference_locations(
        &self,
        key: &DocumentKey,
        text: &str,
        line0: u32,
        character: u32,
        include_declaration: bool,
    ) -> Option<Vec<DefinitionLocation>> {
        match file_kind_of_uri(&key.uri) {
            FileKind::Def => {
                let query = self.def_reference_query(key, text, line0, character)?;
                let sites = self.semantic_only_sites(key, &query);
                assemble_reference_locations(&query, include_declaration, &sites)
            }
            FileKind::Types => {
                let query = self.types_reference_query(key, text, line0, character)?;
                let sites = self.semantic_only_sites(key, &query);
                let locations: Vec<DefinitionLocation> = sites.iter().map(site_location).collect();
                if locations.is_empty() {
                    None
                } else {
                    Some(locations)
                }
            }
            _ => None,
        }
    }
}

// ---------------------------------------------------------------------------
// parity golden (write-only, never read; TS side tests/kodeReferencesParity.test.ts recomputes)
// ---------------------------------------------------------------------------

/// golden file name (relative to the repo).
pub const GOLDEN_REL_PATH: &str = "crates/kode-server/tests/golden/references-parity.json";

/// golden probe (1-based line + UTF-16 column; the word is not in the probe—the reference resolver computes the word internally,
/// TS mirror same). Positional-decision faces (Parent/Type/Arg/of values, top-level declaration names).
#[derive(Debug, Clone, PartialEq, Eq)]
struct GoldenProbe {
    line: usize,
    character: u32,
}

/// probe ordering (line, full column order) + dedup of adjacent fully-equal items.
fn order_probes(mut probes: Vec<GoldenProbe>) -> Vec<GoldenProbe> {
    probes.sort_by(|a, b| (&a.line, &a.character).cmp(&(&b.line, &b.character)));
    probes.dedup();
    probes
}

#[derive(Debug, serde::Serialize)]
struct GoldenReference {
    line: usize,
    character: u32,
    locations: Vec<DefinitionLocation>,
}

#[derive(Debug, serde::Serialize)]
struct GoldenFile {
    file: String,
    kind: String,
    references: Vec<GoldenReference>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GoldenDump {
    generator: &'static str,
    file_count: usize,
    reference_count: usize,
    files: Vec<GoldenFile>,
}

/// first-token probe of element text content (word start line/column; the production trigger position of value-decision faces).
fn value_token_probe(doc: &xml::Document, node: usize, text: &str) -> Option<GoldenProbe> {
    let el = doc.element(node);
    let content = text.get(el.content_span.start..el.content_span.end)?;
    let trimmed = content.trim_start();
    if trimmed.is_empty() {
        return None;
    }
    let lead = content.len() - trimmed.len();
    let pos = byte_offset_to_position(text, el.content_span.start + lead);
    Some(GoldenProbe {
        line: pos.line as usize + 1,
        character: pos.character,
    })
}

/// top-level element name declaration probe (open tag name first; the production trigger position of the TS top-level declaration arm:
/// offset in the open-tag segment && word == element name).
fn declaration_name_probe(doc: &xml::Document, node: usize, text: &str) -> Option<GoldenProbe> {
    let name_start = doc.element(node).name_span.start;
    let pos = byte_offset_to_position(text, name_start);
    Some(GoldenProbe {
        line: pos.line as usize + 1,
        character: pos.character,
    })
}

/// def file probe set: `<Parent>` value word (value decision, not definition; word compared at column 0)
/// + whole-tree `Type/of/Arg` value words + first words of element content inside `<Interfaces>` segments.
fn def_probes(doc: &xml::Document, root: usize, text: &str) -> Vec<GoldenProbe> {
    let mut probes = Vec::new();
    let mut parent_tags: Vec<usize> = Vec::new();
    let mut value_tags: Vec<usize> = Vec::new();
    let mut interface_segments: Vec<usize> = Vec::new();
    walk_with_parent(
        doc,
        root,
        None,
        &mut |node, _| match doc.element(node).name.as_str() {
            "Parent" => parent_tags.push(node),
            "Type" | "of" | "Arg" => value_tags.push(node),
            "Interfaces" => interface_segments.push(node),
            _ => {}
        },
    );
    for node in parent_tags {
        if let Some(probe) = value_token_probe(doc, node, text) {
            probes.push(probe);
        }
    }
    for node in value_tags {
        if let Some(probe) = value_token_probe(doc, node, text) {
            probes.push(probe);
        }
    }
    for segment in interface_segments {
        walk_with_parent(doc, segment, None, &mut |inner, _| {
            if inner != segment {
                if let Some(probe) = value_token_probe(doc, inner, text) {
                    probes.push(probe);
                }
            }
        });
    }
    probes
}

/// types.xml probe set: top-level declaration name (open tag name first) + whole-tree `Type/Arg/of` value words.
fn types_probes(doc: &xml::Document, root: usize, text: &str) -> Vec<GoldenProbe> {
    let mut probes = Vec::new();
    for &child in &doc.element(root).children {
        if matches!(doc.nodes[child].data, xml::NodeData::Element(_)) {
            if let Some(probe) = declaration_name_probe(doc, child, text) {
                probes.push(probe);
            }
        }
    }
    walk_with_parent(doc, root, None, &mut |node, _| {
        if matches!(doc.element(node).name.as_str(), "Type" | "of" | "Arg") {
            if let Some(probe) = value_token_probe(doc, node, text) {
                probes.push(probe);
            }
        }
    });
    probes
}

/// whole-corpus references golden JSON (per-probe reference sites of def/types files;
/// entities/alias have no TS reference face, empty array placeholder).
pub fn dump_references_golden(repo_root: &std::path::Path) -> String {
    use kode_parser::json::{collect_corpus, PARITY_CORPORA};

    let files = collect_corpus(repo_root, PARITY_CORPORA);
    let registry = crate::golden_corpus::corpus_registry();
    let mut engine = HoverEngine::new();
    // ingest all first (dictionary order = TS corpus order; keys = each corpus project root, KBUG-ROOT isolation).
    for (path, (_kind, text)) in &files {
        engine.update(crate::golden_corpus::corpus_key(&registry, path), text);
    }
    let mut dump = GoldenDump {
        generator: "kode-server dump-references-golden",
        file_count: files.len(),
        reference_count: 0,
        files: Vec::new(),
    };
    for (path, (kind, text)) in &files {
        let key = crate::golden_corpus::corpus_key(&registry, path);
        let mut probes: Vec<GoldenProbe> = Vec::new();
        match *kind {
            "def" => {
                let doc = xml::parse(text, true);
                if let Some(root) = doc.root() {
                    probes.extend(def_probes(&doc, root, text));
                }
            }
            "types" => {
                let doc = xml::parse(text, true);
                if let Some(root) = doc.root() {
                    probes.extend(types_probes(&doc, root, text));
                }
            }
            // entities/alias: TS provider truthfully null for non-.def/types.xml files.
            _ => {}
        }
        let probes = order_probes(probes);
        let mut references = Vec::new();
        for probe in probes {
            if let Some(locations) =
                engine.references_at(&key, text, probe.line as u32 - 1, probe.character, true)
            {
                references.push(GoldenReference {
                    line: probe.line,
                    character: probe.character,
                    locations,
                });
            }
        }
        dump.reference_count += references.len();
        dump.files.push(GoldenFile {
            file: path.clone(),
            kind: kind.to_string(),
            references,
        });
    }
    serde_json::to_string(&dump).expect("serialize references golden")
}

// ---------------------------------------------------------------------------
// semantic classification golden (batch 2; write-only; TS side
// tests/kodeReferencesSemanticParity.test.ts recomputes)
// ---------------------------------------------------------------------------

/// golden file name (relative to the repo).
pub const SEMANTIC_GOLDEN_REL_PATH: &str =
    "crates/kode-server/tests/golden/references-semantic-parity.json";

#[derive(Debug, serde::Serialize)]
struct GoldenTarget {
    kind: &'static str,
    name: String,
}

fn golden_target_kind(kind: RefKind) -> &'static str {
    match kind {
        RefKind::Type => "type",
        RefKind::Parent => "parent",
        RefKind::Interface => "interface",
    }
}

#[derive(Debug, serde::Serialize)]
struct GoldenClassifiedSite {
    uri: String,
    line: u32,
    start: u32,
    end: u32,
    semantic: SemanticClass,
    evidence: Option<String>,
}

#[derive(Debug, serde::Serialize)]
struct GoldenSemanticReference {
    line: usize,
    character: u32,
    target: GoldenTarget,
    sites: Vec<GoldenClassifiedSite>,
}

#[derive(Debug, serde::Serialize)]
struct GoldenSemanticFile {
    file: String,
    kind: String,
    references: Vec<GoldenSemanticReference>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GoldenSemanticDump {
    generator: &'static str,
    file_count: usize,
    /// archived reference entry count (probes with non-empty sites; full probe count see probe_count).
    reference_count: usize,
    /// full probe count (including empty results—the classification face audit basis).
    probe_count: usize,
    /// total classified sites (sum of the three class_counts = site_count).
    site_count: usize,
    /// three-way classification counts (BTreeMap key order = semantic/shadow/dangling dictionary order).
    class_counts: std::collections::BTreeMap<&'static str, usize>,
    files: Vec<GoldenSemanticFile>,
}

/// whole-corpus references semantic classification golden (batch 1 same probe set, per-probe with per-site
/// classification; probes with empty sites are not archived).
pub fn dump_references_semantic_golden(repo_root: &std::path::Path) -> String {
    use kode_parser::json::{collect_corpus, PARITY_CORPORA};

    let files = collect_corpus(repo_root, PARITY_CORPORA);
    let registry = crate::golden_corpus::corpus_registry();
    let mut engine = HoverEngine::new();
    for (path, (_kind, text)) in &files {
        engine.update(crate::golden_corpus::corpus_key(&registry, path), text);
    }
    let mut dump = GoldenSemanticDump {
        generator: "kode-server dump-references-semantic-golden",
        file_count: files.len(),
        reference_count: 0,
        probe_count: 0,
        site_count: 0,
        class_counts: std::collections::BTreeMap::new(),
        files: Vec::new(),
    };
    for (path, (kind, text)) in &files {
        let key = crate::golden_corpus::corpus_key(&registry, path);
        let mut probes: Vec<GoldenProbe> = Vec::new();
        match *kind {
            "def" => {
                let doc = xml::parse(text, true);
                if let Some(root) = doc.root() {
                    probes.extend(def_probes(&doc, root, text));
                }
            }
            "types" => {
                let doc = xml::parse(text, true);
                if let Some(root) = doc.root() {
                    probes.extend(types_probes(&doc, root, text));
                }
            }
            _ => {}
        }
        let probes = order_probes(probes);
        dump.probe_count += probes.len();
        let mut references = Vec::new();
        for probe in probes {
            if let Some((target, classified)) =
                engine.classified_references(&key, text, probe.line as u32 - 1, probe.character)
            {
                if classified.is_empty() {
                    continue;
                }
                for site in &classified {
                    *dump.class_counts.entry(site.semantic.as_str()).or_insert(0) += 1;
                    dump.site_count += 1;
                }
                references.push(GoldenSemanticReference {
                    line: probe.line,
                    character: probe.character,
                    target: GoldenTarget {
                        kind: golden_target_kind(target.kind),
                        name: target.name,
                    },
                    sites: classified
                        .into_iter()
                        .map(|c| GoldenClassifiedSite {
                            uri: c.site.uri,
                            line: c.site.line,
                            start: c.site.start,
                            end: c.site.end,
                            semantic: c.semantic,
                            evidence: c.evidence,
                        })
                        .collect(),
                });
            }
        }
        dump.reference_count += references.len();
        dump.files.push(GoldenSemanticFile {
            file: path.clone(),
            kind: kind.to_string(),
            references,
        });
    }
    serde_json::to_string(&dump).expect("serialize references semantic golden")
}

// ---------------------------------------------------------------------------
// unit pins (synthetic corpus)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use kode_vfs::store::{DocumentKey, RootRegistry};
    use kode_vfs::uri::CanonicalUri;

    use super::*;

    fn registry() -> RootRegistry {
        let mut registry = RootRegistry::new();
        registry.register("/proj-a");
        registry.register("/proj-b");
        registry
    }

    fn key_for(registry: &RootRegistry, path: &str) -> DocumentKey {
        let uri = CanonicalUri::from_path(path);
        DocumentKey::new(registry.root_for(&uri), uri)
    }

    const A_ENTITIES: &str = "<root>\n  <Avatar> scripts/entity_defs/Avatar.def </Avatar>\n  <Monster> scripts/entity_defs/Monster.def </Monster>\n</root>\n";
    const B_ENTITIES: &str =
        "<root>\n  <Avatar> scripts/entity_defs/Avatar.def </Avatar>\n</root>\n";
    const A_TYPES: &str = "<root>\n  <ITEM_ID> UINT16 </ITEM_ID>\n</root>\n";
    const A_AVATAR: &str = "<root>\n  <Properties>\n    <hp>\n      <Type> ITEM_ID </Type>\n    </hp>\n  </Properties>\n</root>\n";
    const A_MONSTER: &str = "<root>\n  <Parent> Avatar </Parent>\n  <Properties>\n    <ai>\n      <Type> Avatar </Type>\n    </ai>\n  </Properties>\n</root>\n";
    const A_ROLE: &str = "<root>\n  <CellMethods>\n    <onMove>\n      <Arg> UINT32 </Arg>\n    </onMove>\n  </CellMethods>\n</root>\n";
    const A_IFACE_AVATAR: &str = "<root>\n  <Interfaces>\n    <interface> ROLE </interface>\n  </Interfaces>\n  <Properties>\n    <hp>\n      <Type> ROLE </Type>\n    </hp>\n  </Properties>\n</root>\n";
    const B_TYPES: &str = "<root>\n  <ITEM_ID> INT8 </ITEM_ID>\n</root>\n";
    const B_AVATAR: &str = "<root>\n  <Properties>\n    <hp>\n      <Type> ITEM_ID </Type>\n    </hp>\n  </Properties>\n</root>\n";

    fn build() -> (RootRegistry, HoverEngine) {
        let registry = registry();
        let mut engine = HoverEngine::new();
        for (path, text) in [
            ("/proj-a/scripts/entities.xml", A_ENTITIES),
            ("/proj-a/scripts/entity_defs/types.xml", A_TYPES),
            ("/proj-a/scripts/entity_defs/Avatar.def", A_AVATAR),
            ("/proj-a/scripts/entity_defs/Monster.def", A_MONSTER),
            ("/proj-a/scripts/entity_defs/interfaces/ROLE.def", A_ROLE),
            (
                "/proj-a/scripts/entity_defs/AvatarIface.def",
                A_IFACE_AVATAR,
            ),
            ("/proj-b/scripts/entities.xml", B_ENTITIES),
            ("/proj-b/scripts/entity_defs/types.xml", B_TYPES),
            ("/proj-b/scripts/entity_defs/Avatar.def", B_AVATAR),
        ] {
            engine.update(key_for(&registry, path), text);
        }
        (registry, engine)
    }

    /// (1-based line, column) probe of the first token of element content (for test locating).
    fn probe_of(text: &str, tag: &str) -> (usize, u32) {
        let doc = xml::parse(text, true);
        let root = doc.root().expect("root");
        let mut hit = None;
        walk_with_parent(&doc, root, None, &mut |node, _| {
            if hit.is_none() && doc.element(node).name == tag {
                let el = doc.element(node);
                let content = &text[el.content_span.start..el.content_span.end];
                let trimmed = content.trim_start();
                if !trimmed.is_empty() {
                    let lead = content.len() - trimmed.len();
                    let pos = byte_offset_to_position(text, el.content_span.start + lead);
                    hit = Some((pos.line as usize + 1, pos.character));
                }
            }
        });
        hit.expect("probe tag")
    }

    fn probe_at_decl(text: &str, tag: &str) -> (usize, u32) {
        let doc = xml::parse(text, true);
        let root = doc.root().expect("root");
        for &child in &doc.element(root).children {
            if matches!(doc.nodes[child].data, xml::NodeData::Element(_))
                && doc.element(child).name == tag
            {
                let pos = byte_offset_to_position(text, doc.element(child).name_span.start);
                return (pos.line as usize + 1, pos.character);
            }
        }
        panic!("decl tag not found: {tag}");
    }

    fn refs_at(
        engine: &HoverEngine,
        registry: &RootRegistry,
        path: &str,
        text: &str,
        line1: usize,
        character: u32,
    ) -> Option<Vec<DefinitionLocation>> {
        engine.references_at(
            &key_for(registry, path),
            text,
            line1 as u32 - 1,
            character,
            true,
        )
    }

    fn uris_of(locations: &[DefinitionLocation]) -> Vec<&str> {
        locations.iter().map(|loc| loc.uri.as_str()).collect()
    }

    #[test]
    fn target_resolution_faces() {
        // Type value → type; Parent value → parent; wrapper directly hanging Interfaces →
        // interface; a property's same-named Type is not misjudged as an interface (KR-AUD-77); Flags word → None.
        assert_eq!(
            def_symbol_reference_target_at(A_AVATAR, position_of(A_AVATAR, 4, 14)).map(|t| t.kind),
            Some(RefKind::Type)
        );
        assert_eq!(
            def_symbol_reference_target_at(A_MONSTER, position_of(A_MONSTER, 2, 12))
                .map(|t| t.kind),
            Some(RefKind::Parent)
        );
        assert_eq!(
            def_symbol_reference_target_at(A_IFACE_AVATAR, position_of(A_IFACE_AVATAR, 3, 18))
                .map(|t| t.kind),
            Some(RefKind::Interface)
        );
        assert_eq!(
            def_symbol_reference_target_at(A_IFACE_AVATAR, position_of(A_IFACE_AVATAR, 7, 14))
                .map(|t| t.kind),
            Some(RefKind::Type)
        );
        // non-symbol element (on segment-name tags) → None (chain walk has no hit arm).
        assert_eq!(
            def_symbol_reference_target_at(A_ROLE, position_of(A_ROLE, 2, 5)),
            None
        );
    }

    /// (1-based line, UTF-16 column) → byte offset.
    fn position_of(text: &str, line1: usize, character: u32) -> usize {
        position_to_byte_offset(text, line1 as u32 - 1, character)
    }

    #[test]
    fn type_face_custom_type_same_root_decl_and_cross_root_sites() {
        let (registry, engine) = build();
        let (line1, character) = probe_of(A_AVATAR, "Type");
        let locations = refs_at(
            &engine,
            &registry,
            "/proj-a/scripts/entity_defs/Avatar.def",
            A_AVATAR,
            line1,
            character,
        )
        .expect("type face");
        // declaration first = head of the same-root types.xml ITEM_ID declaration line; sites include this def's usage
        // (a cross-root /proj-b Avatar.def usage is also listed—TS scans the whole workspace).
        assert_eq!(locations[0].uri, "/proj-a/scripts/entity_defs/types.xml");
        assert!(locations[0].range.start.character == 0);
        let uris = uris_of(&locations);
        assert!(uris.contains(&"/proj-a/scripts/entity_defs/Avatar.def"));
        assert!(uris.contains(&"/proj-b/scripts/entity_defs/Avatar.def"));
        // cross-root same name: a proj-b query lands on proj-b's declaration.
        let (bline, bchar) = probe_of(B_AVATAR, "Type");
        let b_locations = refs_at(
            &engine,
            &registry,
            "/proj-b/scripts/entity_defs/Avatar.def",
            B_AVATAR,
            bline,
            bchar,
        )
        .expect("type face b");
        assert_eq!(b_locations[0].uri, "/proj-b/scripts/entity_defs/types.xml");
    }

    #[test]
    fn builtin_type_has_no_face() {
        let (registry, mut engine) = registry_holder();
        let text = "<root>\n  <Properties>\n    <hp>\n      <Type> UINT32 </Type>\n    </hp>\n  </Properties>\n</root>\n";
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/Builtin.def"),
            text,
        );
        let (bl, bc) = probe_of(text, "Type");
        assert_eq!(
            refs_at(
                &engine,
                &registry,
                "/proj-a/scripts/entity_defs/Builtin.def",
                text,
                bl,
                bc
            ),
            None
        );
    }

    #[test]
    fn container_literal_rejected_at_target_resolution() {
        // ARRAY on directly-hanging Type text: word = ARRAY container literal → None (the reference face rejects it too).
        let text = "<root>\n  <Properties>\n    <bag>\n      <Type>\n        ARRAY\n        <of> UINT32 </of>\n      </Type>\n    </bag>\n  </Properties>\n</root>\n";
        let (registry, mut engine) = registry_holder();
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/Bag.def"),
            text,
        );
        let (line1, character) = probe_of(text, "Type");
        assert_eq!(
            refs_at(
                &engine,
                &registry,
                "/proj-a/scripts/entity_defs/Bag.def",
                text,
                line1,
                character
            ),
            None
        );
    }

    fn registry_holder() -> (RootRegistry, HoverEngine) {
        (registry(), HoverEngine::new())
    }

    #[test]
    fn entity_face_parent_and_type_refs() {
        let (registry, mut engine) = build();
        let (line1, character) = probe_of(A_MONSTER, "Parent");
        let locations = refs_at(
            &engine,
            &registry,
            "/proj-a/scripts/entity_defs/Monster.def",
            A_MONSTER,
            line1,
            character,
        )
        .expect("entity face");
        // declaration first = Avatar.def first line; sites = Parent value first, then Type entity references
        // (full three-way ordering pin: the order of two sites in the same file is also a contract, TS mirror same order).
        assert_eq!(locations[0].uri, "/proj-a/scripts/entity_defs/Avatar.def");
        assert_eq!(locations[0].range.start.line, 0);
        let (pl, pc) = probe_of(A_MONSTER, "Parent");
        let (tl, tc) = probe_of(A_MONSTER, "Type");
        let faces: Vec<(&str, u32, u32)> = locations
            .iter()
            .map(|loc| {
                (
                    loc.uri.as_str(),
                    loc.range.start.line,
                    loc.range.start.character,
                )
            })
            .collect();
        assert_eq!(
            faces,
            vec![
                ("/proj-a/scripts/entity_defs/Avatar.def", 0, 0),
                ("/proj-a/scripts/entity_defs/Monster.def", pl as u32 - 1, pc),
                ("/proj-a/scripts/entity_defs/Monster.def", tl as u32 - 1, tc),
            ]
        );
        assert_eq!(
            uris_of(&locations),
            vec![
                "/proj-a/scripts/entity_defs/Avatar.def",
                "/proj-a/scripts/entity_defs/Monster.def",
                "/proj-a/scripts/entity_defs/Monster.def",
            ]
        );
        // Parent word of an unregistered entity: corpus lacks the def → None.
        let missing = "<root>\n  <Parent> Ghost </Parent>\n</root>\n";
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/GhostRef.def"),
            missing,
        );
        let (gl, gc) = probe_of(missing, "Parent");
        assert_eq!(
            refs_at(
                &engine,
                &registry,
                "/proj-a/scripts/entity_defs/GhostRef.def",
                missing,
                gl,
                gc
            ),
            None
        );
    }

    #[test]
    fn interface_face_wrapper_direct_child_only() {
        let (registry, mut engine) = build();
        // word on a wrapper value → interface face: sites only include directly-hanging wrapper values,
        // property `<Type>` ROLE is not mixed in (KR-AUD-77).
        let (line1, character) = probe_of(A_IFACE_AVATAR, "interface");
        let locations = refs_at(
            &engine,
            &registry,
            "/proj-a/scripts/entity_defs/AvatarIface.def",
            A_IFACE_AVATAR,
            line1,
            character,
        )
        .expect("interface face");
        assert_eq!(
            locations[0].uri,
            "/proj-a/scripts/entity_defs/interfaces/ROLE.def"
        );
        assert_eq!(
            uris_of(&locations),
            vec![
                "/proj-a/scripts/entity_defs/interfaces/ROLE.def",
                "/proj-a/scripts/entity_defs/AvatarIface.def"
            ]
        );
        // interface def missing from corpus: sites are still listed, no declaration position.
        let missing = "<root>\n  <Interfaces>\n    <Interface> GHOST_IFACE </Interface>\n  </Interfaces>\n</root>\n";
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/IfaceMissing.def"),
            missing,
        );
        let (ml, mc) = probe_of(missing, "Interface");
        let locations = refs_at(
            &engine,
            &registry,
            "/proj-a/scripts/entity_defs/IfaceMissing.def",
            missing,
            ml,
            mc,
        )
        .expect("interface sites without decl");
        assert_eq!(
            uris_of(&locations),
            vec!["/proj-a/scripts/entity_defs/IfaceMissing.def"]
        );
    }

    #[test]
    fn include_declaration_false_drops_decl_only() {
        let (registry, engine) = build();
        let (line1, character) = probe_of(A_AVATAR, "Type");
        let key = key_for(&registry, "/proj-a/scripts/entity_defs/Avatar.def");
        let with_decl = engine
            .references_at(&key, A_AVATAR, line1 as u32 - 1, character, true)
            .expect("with decl");
        let without = engine
            .references_at(&key, A_AVATAR, line1 as u32 - 1, character, false)
            .expect("without decl");
        assert_eq!(with_decl.len() - without.len(), 1);
        assert_ne!(with_decl[0].uri, without[0].uri);
    }

    #[test]
    fn types_xml_face_declaration_name_and_value_refs() {
        let (registry, engine) = build();
        // top-level declaration name probe (open tag name first) → types face: whole-corpus reference sites, no declaration position.
        let (line1, character) = probe_at_decl(A_TYPES, "ITEM_ID");
        let locations = refs_at(
            &engine,
            &registry,
            "/proj-a/scripts/entity_defs/types.xml",
            A_TYPES,
            line1,
            character,
        )
        .expect("types face");
        let uris = uris_of(&locations);
        assert!(uris.contains(&"/proj-a/scripts/entity_defs/Avatar.def"));
        // the `<of>` ITEM_ID of ITEM_IDS inside types.xml is also a reference site.
        let types_text = "<root>\n  <ITEM_ID> UINT16 </ITEM_ID>\n  <ITEM_IDS>\n    ARRAY\n    <of> ITEM_ID </of>\n  </ITEM_IDS>\n</root>\n";
        let mut local = HoverEngine::new();
        local.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/types.xml"),
            types_text,
        );
        local.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/Avatar.def"),
            A_AVATAR,
        );
        let (dl, dc) = probe_at_decl(types_text, "ITEM_ID");
        let locations = local
            .references_at(
                &key_for(&registry, "/proj-a/scripts/entity_defs/types.xml"),
                types_text,
                dl as u32 - 1,
                dc,
                true,
            )
            .expect("types face with of");
        assert_eq!(
            uris_of(&locations),
            vec![
                "/proj-a/scripts/entity_defs/Avatar.def",
                "/proj-a/scripts/entity_defs/types.xml",
            ]
        );
    }

    #[test]
    fn alias_xml_has_no_face() {
        let (registry, mut engine) = registry_holder();
        let text = "<root>\n  <GHOST_ALIAS> UINT16 </GHOST_ALIAS>\n</root>\n";
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/alias.xml"),
            text,
        );
        let (line1, character) = probe_at_decl(text, "GHOST_ALIAS");
        assert_eq!(
            refs_at(
                &engine,
                &registry,
                "/proj-a/scripts/entity_defs/alias.xml",
                text,
                line1,
                character
            ),
            None
        );
    }

    #[test]
    fn token_sites_repeat_tokens_each_located() {
        let text = "<root>\n  <Type> ITEM_ID ITEM_ID </Type>\n</root>\n";
        let sites = scan_type_references_in_xml(text, "/x.def", "ITEM_ID");
        assert_eq!(sites.len(), 2);
        assert_ne!(sites[0].start, sites[1].start);
        assert_eq!(sites[0].end - sites[0].start, sites[1].end - sites[1].start);
    }

    #[test]
    fn bodyonly_text_change_refreshes_scan_text() {
        // model same text but different (extra comment lines): BodyOnly also refreshes the text residency—reference site line numbers
        // must follow the new text, old-text coordinates must not be used.
        let (registry, mut engine) = registry_holder();
        let v1 = "<root>\n  <!-- c -->\n  <Properties>\n    <hp>\n      <Type> ITEM_ID </Type>\n    </hp>\n  </Properties>\n</root>\n";
        let v2 = "<root>\n  <!-- c1 -->\n  <!-- c2 -->\n  <Properties>\n    <hp>\n      <Type> ITEM_ID </Type>\n    </hp>\n  </Properties>\n</root>\n";
        let types = A_TYPES;
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/types.xml"),
            types,
        );
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/Avatar.def"),
            v1,
        );
        let (l1, c1) = probe_of(v1, "Type");
        let r1 = refs_at(
            &engine,
            &registry,
            "/proj-a/scripts/entity_defs/Avatar.def",
            v1,
            l1,
            c1,
        )
        .expect("v1");
        let site1 = r1
            .iter()
            .find(|loc| loc.uri.ends_with("Avatar.def"))
            .expect("site");
        assert_eq!(site1.range.start.line, (l1 - 1) as u32);
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/Avatar.def"),
            v2,
        );
        let (l2, c2) = probe_of(v2, "Type");
        let r2 = refs_at(
            &engine,
            &registry,
            "/proj-a/scripts/entity_defs/Avatar.def",
            v2,
            l2,
            c2,
        )
        .expect("v2");
        let site2 = r2
            .iter()
            .find(|loc| loc.uri.ends_with("Avatar.def"))
            .expect("site");
        assert_eq!(site2.range.start.line, (l2 - 1) as u32);
        assert_ne!(site1.range.start.line, site2.range.start.line);
        let _ = (c1, c2);
    }

    #[test]
    fn remove_clears_corpus_text() {
        let (registry, mut engine) = registry_holder();
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/Avatar.def"),
            A_AVATAR,
        );
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/types.xml"),
            A_TYPES,
        );
        engine.remove(&key_for(
            &registry,
            "/proj-a/scripts/entity_defs/Avatar.def",
        ));
        assert_eq!(
            engine.corpus_text("/proj-a/scripts/entity_defs/Avatar.def"),
            None
        );
        assert!(engine
            .types_files
            .contains_key("/proj-a/scripts/entity_defs/types.xml"));
    }

    // ---- boundary face / entry wrapper / direct-hang text arm (COV batch supplement) --------------------------------

    #[test]
    fn word_at_multibyte_boundary_walks_back_to_ascii() {
        // rescan past non-boundary byte positions across multibyte characters, stopping at the ASCII word head
        assert_eq!(word_at_offset("a中b", 4), "b");
        assert_eq!(word_at_offset("中word中", 6), "word");
    }

    #[test]
    fn token_sites_empty_range_and_empty_documents_are_noop() {
        let mut sites = Vec::new();
        token_sites("abc", "u", 2, 2, "a", false, &mut sites);
        assert!(sites.is_empty());
        assert!(scan_type_references_in_xml("", "u", "T").is_empty());
        assert!(scan_def_tag_value_sites("", "u", "Parent", "T", false).is_empty());
    }

    #[test]
    fn interfaces_direct_text_resolves_interface_kind() {
        // `<Interfaces>` direct-hang text (no wrapper child elements) also judged as interface face
        let text = "<root>\n  <Interfaces> WIDGET </Interfaces>\n</root>\n";
        let offset = text.find("WIDGET").unwrap();
        let target = def_symbol_reference_target_at(text, offset).expect("interface target");
        assert_eq!(target.kind, RefKind::Interface);
        assert_eq!(target.name, "WIDGET");
    }

    #[test]
    fn types_xml_value_reference_and_none_faces() {
        let with_arg = "<root>\n  <T1>\n    <Arg> UINT8 </Arg>\n  </T1>\n</root>\n";
        assert_eq!(
            types_xml_symbol_name_at(with_arg, with_arg.find("UINT8").unwrap()).as_deref(),
            Some("UINT8")
        );
        // a word inside a top-level declaration element's value is not a declaration name (the declaration arm requires word == element name)
        assert_eq!(
            types_xml_symbol_name_at(B_TYPES, B_TYPES.find("INT8").unwrap()),
            None
        );
    }

    #[test]
    fn references_wrapper_entry_delegates() {
        let (registry, engine) = build();
        let (line1, character) = probe_of(A_AVATAR, "Type");
        let key = key_for(&registry, "/proj-a/scripts/entity_defs/Avatar.def");
        let locations = engine
            .references(&key, A_AVATAR, (line1 - 1) as u32, character, true)
            .expect("wrapper delegates to references_at");
        assert!(locations.iter().any(|loc| loc.uri.ends_with("types.xml")));
    }

    #[test]
    fn type_target_without_types_decl_falls_back_to_entity_def() {
        // Avatar is not a custom type declared in types.xml → fall back to the entity def file head
        let (registry, engine) = build();
        let (line1, character) = probe_of(A_MONSTER, "Type");
        let locations = refs_at(
            &engine,
            &registry,
            "/proj-a/scripts/entity_defs/Monster.def",
            A_MONSTER,
            line1,
            character,
        )
        .expect("Avatar 作为实体名有 def 文件");
        assert!(locations.iter().any(|loc| loc.uri.ends_with("Avatar.def")));
    }

    #[test]
    fn interfaces_direct_text_without_sites_is_none_when_declaration_excluded() {
        let (registry, mut engine) = registry_holder();
        let text = "<root>\n  <Interfaces> WIDGET </Interfaces>\n</root>\n";
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/Direct.def"),
            text,
        );
        let key = key_for(&registry, "/proj-a/scripts/entity_defs/Direct.def");
        let offset = text.find("WIDGET").unwrap();
        let pos = byte_offset_to_position(text, offset);
        // direct-hang text form with no wrapper child elements → zero sites; excluding declaration position → empty result truthfully None
        assert_eq!(
            engine.references_at(&key, text, pos.line, pos.character, false),
            None
        );
    }

    #[test]
    fn value_token_probe_skips_whitespace_only_content() {
        let text = "<root>\n  <Empty>   </Empty>\n</root>\n";
        let doc = xml::parse(text, true);
        let root = doc.root().expect("root");
        let mut hit = false;
        walk_with_parent(&doc, root, None, &mut |node, _| {
            if doc.element(node).name == "Empty" {
                hit = true;
                assert_eq!(value_token_probe(&doc, node, text), None);
            }
        });
        assert!(hit, "Empty 元素被访问");
    }

    #[test]
    #[should_panic(expected = "decl tag not found")]
    fn probe_at_decl_missing_tag_panics_honestly() {
        probe_at_decl(A_TYPES, "NOPE");
    }

    // ---- semantic classification face (batch 2: real reference = provable by type IR) ------------------------

    #[test]
    fn shadow_site_when_cross_root_has_own_decl() {
        // proj-a queries ITEM_ID (its own types declaration): the proj-b usage site is **syntactically
        // same-named**—proj-b has its own ITEM_ID declaration (different IR node) → Shadow,
        // evidence = proj-b's own types.xml declaration file.
        let (registry, engine) = build();
        let (line1, character) = probe_of(A_AVATAR, "Type");
        let (target, classified) = engine
            .classified_references(
                &key_for(&registry, "/proj-a/scripts/entity_defs/Avatar.def"),
                A_AVATAR,
                line1 as u32 - 1,
                character,
            )
            .expect("classified type face");
        assert_eq!(target.kind, RefKind::Type);
        assert_eq!(target.name, "ITEM_ID");
        let shadow: Vec<&ClassifiedSite> = classified
            .iter()
            .filter(|c| c.site.uri.starts_with("/proj-b"))
            .collect();
        assert_eq!(shadow.len(), 1);
        assert_eq!(shadow[0].semantic, SemanticClass::Shadow);
        assert_eq!(
            shadow[0].evidence.as_deref(),
            Some("/proj-b/scripts/entity_defs/types.xml")
        );
        // same-root site = real semantic reference, evidence == query declaration.
        let semantic = classified
            .iter()
            .find(|c| c.site.uri.starts_with("/proj-a"))
            .expect("same-root site");
        assert_eq!(semantic.semantic, SemanticClass::Semantic);
        assert_eq!(
            semantic.evidence.as_deref(),
            Some("/proj-a/scripts/entity_defs/types.xml")
        );
    }

    #[test]
    fn dangling_site_when_cross_root_cannot_resolve() {
        // proj-b has neither types.xml nor a same-named entity def: usage site unresolvable → Dangling,
        // no evidence (no guessing).
        let registry = registry();
        let mut engine = HoverEngine::new();
        for (path, text) in [
            ("/proj-a/scripts/entities.xml", A_ENTITIES),
            ("/proj-a/scripts/entity_defs/types.xml", A_TYPES),
            ("/proj-a/scripts/entity_defs/Avatar.def", A_AVATAR),
            ("/proj-b/scripts/entities.xml", B_ENTITIES),
            ("/proj-b/scripts/entity_defs/Avatar.def", B_AVATAR),
        ] {
            engine.update(key_for(&registry, path), text);
        }
        let (line1, character) = probe_of(A_AVATAR, "Type");
        let (_target, classified) = engine
            .classified_references(
                &key_for(&registry, "/proj-a/scripts/entity_defs/Avatar.def"),
                A_AVATAR,
                line1 as u32 - 1,
                character,
            )
            .expect("classified dangling face");
        let proj_b: Vec<&ClassifiedSite> = classified
            .iter()
            .filter(|c| c.site.uri.starts_with("/proj-b"))
            .collect();
        assert_eq!(proj_b.len(), 1);
        assert_eq!(proj_b[0].semantic, SemanticClass::Dangling);
        assert_eq!(proj_b[0].evidence, None);
    }

    #[test]
    fn semantic_filter_keeps_same_decl_sites_only() {
        let (registry, engine) = build();
        let (line1, character) = probe_of(A_AVATAR, "Type");
        let key = key_for(&registry, "/proj-a/scripts/entity_defs/Avatar.def");
        // without declaration: only proj-a's same-declaration site remains, proj-b Shadow not listed.
        let filtered = engine
            .semantic_reference_locations(&key, A_AVATAR, line1 as u32 - 1, character, false)
            .expect("filtered locations");
        assert!(filtered.iter().all(|loc| loc.uri.starts_with("/proj-a")));
        assert_eq!(filtered.len(), 1);
        // with declaration: declaration first + same-declaration sites; the full positional face has one more proj-b position than the filter face.
        let with_decl = engine
            .semantic_reference_locations(&key, A_AVATAR, line1 as u32 - 1, character, true)
            .expect("filtered with decl");
        assert_eq!(with_decl[0].uri, "/proj-a/scripts/entity_defs/types.xml");
        assert_eq!(with_decl.len(), filtered.len() + 1);
        let full = engine
            .references_at(&key, A_AVATAR, line1 as u32 - 1, character, false)
            .expect("unfiltered");
        assert_eq!(full.len(), filtered.len() + 1);
    }

    #[test]
    fn interface_missing_decl_sites_dangle() {
        // interface def missing (same root): positional face still lists sites (batch 1 precedent), semantic face
        // truthfully Dangling (site domain unresolvable), no evidence.
        let (registry, mut engine) = registry_holder();
        let missing = "<root>\n  <Interfaces>\n    <Interface> GHOST_IFACE </Interface>\n  </Interfaces>\n</root>\n";
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/IfaceMissing.def"),
            missing,
        );
        let (ml, mc) = probe_of(missing, "Interface");
        let (_target, classified) = engine
            .classified_references(
                &key_for(&registry, "/proj-a/scripts/entity_defs/IfaceMissing.def"),
                missing,
                ml as u32 - 1,
                mc,
            )
            .expect("classified missing interface");
        assert_eq!(classified.len(), 1);
        assert_eq!(classified[0].semantic, SemanticClass::Dangling);
        assert_eq!(classified[0].evidence, None);
        // filter face: all Dangling → empty result None (nothing fabricated).
        assert_eq!(
            engine.semantic_reference_locations(
                &key_for(&registry, "/proj-a/scripts/entity_defs/IfaceMissing.def"),
                missing,
                ml as u32 - 1,
                mc,
                true
            ),
            None
        );
    }

    #[test]
    fn interface_shadow_across_trees_in_same_root() {
        // two entity_defs trees under the same root: tree 2 has its own ROLE.def interface—
        // a ROLE reference queried from tree 1 used in tree 2 = same-named different declaration (Shadow),
        // the domain walks by site path, same root does not affect the verdict.
        let registry = registry();
        let mut engine = HoverEngine::new();
        let tree_one =
            "<root>\n  <Interfaces>\n    <interface> ROLE </interface>\n  </Interfaces>\n</root>\n";
        let tree_two =
            "<root>\n  <Interfaces>\n    <interface> ROLE </interface>\n  </Interfaces>\n</root>\n";
        for (path, text) in [
            ("/proj-a/scripts/entities.xml", A_ENTITIES),
            ("/proj-a/scripts/entity_defs/interfaces/ROLE.def", A_ROLE),
            ("/proj-a/alt/scripts/entities.xml", B_ENTITIES),
            (
                "/proj-a/alt/scripts/entity_defs/interfaces/ROLE.def",
                A_ROLE,
            ),
            ("/proj-a/alt/scripts/entity_defs/Alt.def", tree_two),
            ("/proj-a/scripts/entity_defs/TreeOne.def", tree_one),
        ] {
            engine.update(key_for(&registry, path), text);
        }
        let (line1, character) = probe_of(tree_one, "interface");
        let (_target, classified) = engine
            .classified_references(
                &key_for(&registry, "/proj-a/scripts/entity_defs/TreeOne.def"),
                tree_one,
                line1 as u32 - 1,
                character,
            )
            .expect("classified cross-tree interface");
        let mut faces: Vec<(&str, SemanticClass, Option<&str>)> = classified
            .iter()
            .map(|c| (c.site.uri.as_str(), c.semantic, c.evidence.as_deref()))
            .collect();
        faces.sort();
        assert_eq!(
            faces,
            vec![
                (
                    "/proj-a/alt/scripts/entity_defs/Alt.def",
                    SemanticClass::Shadow,
                    Some("/proj-a/alt/scripts/entity_defs/interfaces/ROLE.def")
                ),
                (
                    "/proj-a/scripts/entity_defs/TreeOne.def",
                    SemanticClass::Semantic,
                    Some("/proj-a/scripts/entity_defs/interfaces/ROLE.def")
                ),
            ]
        );
    }

    #[test]
    fn types_xml_face_classifies_cross_root_shadow() {
        // the types.xml query face (declaration-name probe) uses the same classification basis: proj-b usage site is Shadow.
        let (registry, engine) = build();
        let (line1, character) = probe_at_decl(A_TYPES, "ITEM_ID");
        let (target, classified) = engine
            .classified_references(
                &key_for(&registry, "/proj-a/scripts/entity_defs/types.xml"),
                A_TYPES,
                line1 as u32 - 1,
                character,
            )
            .expect("classified types face");
        assert_eq!(target.kind, RefKind::Type);
        assert_eq!(target.name, "ITEM_ID");
        assert!(classified
            .iter()
            .any(|c| c.site.uri.starts_with("/proj-b") && c.semantic == SemanticClass::Shadow));
        assert!(classified
            .iter()
            .any(|c| c.site.uri.starts_with("/proj-a") && c.semantic == SemanticClass::Semantic));
    }

    #[test]
    fn classified_face_absent_for_non_corpus_kinds() {
        // entities.xml / alias.xml have no reference face (same gate as the positional face).
        let (registry, mut engine) = registry_holder();
        engine.update(
            key_for(&registry, "/proj-a/scripts/entities.xml"),
            A_ENTITIES,
        );
        let key = key_for(&registry, "/proj-a/scripts/entities.xml");
        assert_eq!(engine.classified_references(&key, A_ENTITIES, 0, 0), None);
        assert_eq!(
            engine.semantic_reference_locations(&key, A_ENTITIES, 0, 0, true),
            None
        );
    }

    #[test]
    fn root_removal_drops_stale_sites_and_keeps_query_domain() {
        // RUST-149 crosscut (root removal): after the proj-b root is removed its files are detached by fan-out
        // (corpus/texts/path_roots cleared)—site collection no longer scans proj-b (stale
        // sites disappear entirely, not falsely reported as Shadow/Dangling); the query domain (proj-a)
        // classification unchanged (still Semantic, evidence is still the same-root declaration).
        let (registry, mut engine) = build();
        let (line1, character) = probe_of(A_AVATAR, "Type");
        let key = key_for(&registry, "/proj-a/scripts/entity_defs/Avatar.def");
        let before = engine
            .classified_references(&key, A_AVATAR, line1 as u32 - 1, character)
            .expect("before removal");
        assert!(before
            .1
            .iter()
            .any(|c| c.site.uri.starts_with("/proj-b") && c.semantic == SemanticClass::Shadow));
        let root_b = registry.root_for(&kode_vfs::uri::CanonicalUri::from_path(
            "/proj-b/scripts/entities.xml",
        ));
        engine.invalidate_root(root_b);
        let after = engine
            .classified_references(&key, A_AVATAR, line1 as u32 - 1, character)
            .expect("after removal");
        assert!(
            after.1.iter().all(|c| !c.site.uri.starts_with("/proj-b")),
            "被撤根站点的陈旧引用位不得残留"
        );
        assert_eq!(after.1.len(), before.1.len() - 1);
        let semantic = after
            .1
            .iter()
            .find(|c| c.site.uri.starts_with("/proj-a"))
            .expect("query-domain site survives");
        assert_eq!(semantic.semantic, SemanticClass::Semantic);
        assert_eq!(
            semantic.evidence.as_deref(),
            Some("/proj-a/scripts/entity_defs/types.xml")
        );
    }
}
