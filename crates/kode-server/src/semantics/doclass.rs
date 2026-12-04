//! KSEM-DOCLASS (RUST-112, formerly SEM-010) document classification and duplicate-definition detection (pure
//! library face; no RPC, no TS consumer).
//!
//! Classification: `classify_document` sorts document keys into [`DocClass`] by the KBEngine path conventions --
//! Python entity scripts (`scripts/<Entity>.py` root file + `scripts/{base,cell,client}/
//! <Entity>.py` segment files, same rule as nav [`super::nav::script_layout`]) / Python component
//! scripts (`scripts/{base,cell}/components/<Name>.py`; engine components install app-side only,
//! client/components yields no such class, same rule as the TS defMd5Check component-script face) / the three def
//! pools (`def_kind_from_key` same rule) / entities.xml / types.xml / alias.xml / other.
//!
//! Duplicate-definition detection, three faces (in-file duplicates are covered by the lint `duplicate-definition`/
//! `duplicate-type-tag`; here only the cross-document / manifest / Python faces):
//! - `duplicate_defs`: same-name def in one pool across files (engine load order follows the filesystem, no explicit
//!   precedence -- report the fact only, **never pick a winner**, unlike the RUST-111 IDE explicit-order resolution);
//! - `duplicate_registrations`: same-name duplicate entries in entities.xml (the engine silently reuses the existing
//!   module `registerNewScriptDefModule`, entitydef.cpp:255-262; the second entry and
//!   its property assertions take no effect, unnoticed by the author -- kode reports it as is);
//! - `duplicate_py_classes`: same-file duplicate class definitions (Python module attributes: later ones shadow earlier,
//!   the engine has no diagnostic, kode reports it as is).
//!
//! Component-binding distinction: `resolve_pool_ref` sorts def property type names into the three pools (components/
//! entities/interfaces) -- component binding, entity reference, interface reference, multi-pool hit
//! (ambiguity fully listed, none picked arbitrarily), no hit in any pool (builtin/type-map faces left to the caller).

use std::collections::BTreeMap;

use kode_parser::model::EntityEntry;
use kode_vfs::DocumentKey;

use super::id::Facet;
use super::nav::{script_layout, PyFacet};
use super::snapshot::ReferenceKind;
use super::store::{def_kind_from_key, def_name_from_key};

/// Deterministic pool-disambiguation order (enum declaration order; `ReferenceKind` does not derive Ord, so BTreeMap keys
/// must be numericized).
fn kind_rank(kind: ReferenceKind) -> u8 {
    match kind {
        ReferenceKind::Entity => 0,
        ReferenceKind::Interface => 1,
        ReferenceKind::Component => 2,
    }
}

/// Document category (path-based verdict).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocClass {
    /// Python entity script (root/segment files, nav layout rule).
    PythonEntity(PyFacet),
    /// Python component script (`scripts/{base,cell}/components/<Name>.py`; engine
    /// components install app-side only, `client/components` yields no such class).
    PythonComponent(Facet),
    /// The three def pools (entities/interfaces/components).
    Def(ReferenceKind),
    EntitiesXml,
    TypesXml,
    AliasXml,
    /// Everything else (Python outside the entity/component script layouts, unrecognized XML, other files).
    Other,
}

/// Document key -> category. Verdict order: `.py` (component layout before entity layout) -> known XML names ->
/// `.def` (three pools) -> other.
pub fn classify_document(key: &DocumentKey) -> DocClass {
    let path = key.uri.as_path();
    let basename = key.uri.basename();
    if basename.ends_with(".py") {
        // Component script: scripts/{base,cell}/components/<Name>.py (the third-from-last segment
        // must be a role directory and the second-from-last segment must be components).
        let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        if segments.len() >= 3 {
            let role = segments[segments.len() - 3];
            let pool = segments[segments.len() - 2];
            let role_facet = match role {
                "base" => Some(Facet::Base),
                "cell" => Some(Facet::Cell),
                _ => None,
            };
            if pool == "components" {
                if let Some(facet) = role_facet {
                    return DocClass::PythonComponent(facet);
                }
                // client/components is not loaded by the engine, falls into Other (honest: no segment leg).
                return DocClass::Other;
            }
        }
        return match script_layout(path) {
            Some((facet, _)) => DocClass::PythonEntity(facet),
            None => DocClass::Other,
        };
    }
    match basename {
        "entities.xml" => return DocClass::EntitiesXml,
        "types.xml" => return DocClass::TypesXml,
        "alias.xml" => return DocClass::AliasXml,
        _ => {}
    }
    if basename.ends_with(".def") {
        return DocClass::Def(def_kind_from_key(key));
    }
    DocClass::Other
}

/// Cross-file same-pool same-name def duplicate facts (file keys ascending, deterministic).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefDuplicateFact {
    pub kind: ReferenceKind,
    pub name: String,
    pub files: Vec<String>,
}

/// Cross-document def same-pool same-name duplicates (>= 2 files in one pool; same names across pools are not merged). Engine load
/// order follows the filesystem; this face only reports facts and picks no winner.
pub fn duplicate_defs(keys: &[DocumentKey]) -> Vec<DefDuplicateFact> {
    let mut buckets: BTreeMap<(u8, String), Vec<String>> = BTreeMap::new();
    for key in keys {
        let name = def_name_from_key(key);
        if !key.uri.basename().ends_with(".def") {
            continue;
        }
        let kind = def_kind_from_key(key);
        buckets
            .entry((kind_rank(kind), name.clone()))
            .or_default()
            .push(key.uri.as_path().to_string());
    }
    buckets
        .into_iter()
        .filter(|(_, files)| files.len() > 1)
        .map(|((rank, name), mut files)| {
            files.sort();
            DefDuplicateFact {
                kind: rank_kind(rank),
                name,
                files,
            }
        })
        .collect()
}

/// Inverse map of [`kind_rank`] (rank constants map one-to-one onto the enum).
fn rank_kind(rank: u8) -> ReferenceKind {
    match rank {
        0 => ReferenceKind::Entity,
        1 => ReferenceKind::Interface,
        _ => ReferenceKind::Component,
    }
}

/// entities.xml same-name duplicate entry facts (lines = parser 1-based; first occurrence + all later ones listed).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistrationDuplicateFact {
    pub name: String,
    pub lines: Vec<usize>,
}

/// entities.xml same-name duplicate entries (the engine silently reuses the existing module; the second entry takes no effect).
pub fn duplicate_registrations(entries: &[EntityEntry]) -> Vec<RegistrationDuplicateFact> {
    let mut seen: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for e in entries {
        seen.entry(e.name.clone()).or_default().push(e.line);
    }
    seen.into_iter()
        .filter(|(_, lines)| lines.len() > 1)
        .map(|(name, lines)| RegistrationDuplicateFact { name, lines })
        .collect()
}

/// Same-file duplicate class definition facts (lines = AST 0-based; first occurrence + all later ones listed).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PyClassDuplicateFact {
    pub class: String,
    pub lines: Vec<usize>,
}

/// Same-file duplicate class definitions (module attributes: later wins; the file-level class table dedupes by qualified name).
pub fn duplicate_py_classes(symbols: &kode_python::model::AstSymbols) -> Vec<PyClassDuplicateFact> {
    let mut seen: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for c in &symbols.classes {
        seen.entry(c.qualified_name.clone())
            .or_default()
            .push(c.start_line);
    }
    seen.into_iter()
        .filter(|(_, lines)| lines.len() > 1)
        .map(|(class, lines)| PyClassDuplicateFact { class, lines })
        .collect()
}

/// Pool ownership of def property references (component-binding distinction).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PoolRef {
    /// Component binding (components pool hit; file keys ascending).
    Component(Vec<String>),
    /// Entity reference (entities pool; file keys ascending).
    Entity(Vec<String>),
    /// Interface reference (interfaces pool; illegal at the property position, the fact is still reported, legality belongs to the consumer face).
    Interface(Vec<String>),
    /// Multi-pool same-name hits (all ambiguous facts listed, none picked arbitrarily; bucket order = enum declaration order).
    Ambiguous(Vec<(ReferenceKind, Vec<String>)>),
    /// No hit in any pool (builtin/type-map faces left to the caller).
    NoPoolHit,
}

/// Property type name -> pool ownership. All hit files are collected into (kind, name) buckets (keys ascending);
/// exactly one pool hit -> the matching variant; >= 2 pool hits -> `Ambiguous` with all listed; zero hits ->
/// `NoPoolHit`。
pub fn resolve_pool_ref(keys: &[DocumentKey], name: &str) -> PoolRef {
    let mut by_kind: BTreeMap<u8, Vec<String>> = BTreeMap::new();
    for key in keys {
        if key.uri.basename().ends_with(".def") && def_name_from_key(key) == name {
            by_kind
                .entry(kind_rank(def_kind_from_key(key)))
                .or_default()
                .push(key.uri.as_path().to_string());
        }
    }
    let mut sorted: Vec<(u8, Vec<String>)> = by_kind.into_iter().collect();
    for (_, files) in &mut sorted {
        files.sort();
    }
    match sorted.len() {
        0 => PoolRef::NoPoolHit,
        1 => match rank_kind(sorted[0].0) {
            ReferenceKind::Component => PoolRef::Component(sorted.remove(0).1),
            ReferenceKind::Interface => PoolRef::Interface(sorted.remove(0).1),
            ReferenceKind::Entity => PoolRef::Entity(sorted.remove(0).1),
        },
        _ => PoolRef::Ambiguous(
            sorted
                .into_iter()
                .map(|(rank, files)| (rank_kind(rank), files))
                .collect(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kode_vfs::store::RootId;
    use kode_vfs::uri::CanonicalUri;

    fn key(path: &str) -> DocumentKey {
        DocumentKey::new(RootId(1), CanonicalUri::from_path(path))
    }

    #[test]
    fn def_classes_by_directory_pool() {
        assert_eq!(
            classify_document(&key("/proj/scripts/entities/Avatar.def")),
            DocClass::Def(ReferenceKind::Entity)
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/entity_defs/Avatar.def")),
            DocClass::Def(ReferenceKind::Entity),
            "无池目录段默认实体池"
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/entity_defs/interfaces/HasHP.def")),
            DocClass::Def(ReferenceKind::Interface)
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/entity_defs/components/Bag.def")),
            DocClass::Def(ReferenceKind::Component)
        );
    }

    #[test]
    fn python_entity_and_component_scripts_distinguished() {
        assert_eq!(
            classify_document(&key("/proj/scripts/Avatar.py")),
            DocClass::PythonEntity(PyFacet::Root)
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/base/Avatar.py")),
            DocClass::PythonEntity(PyFacet::Base)
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/cell/Monster.py")),
            DocClass::PythonEntity(PyFacet::Cell)
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/client/Avatar.py")),
            DocClass::PythonEntity(PyFacet::Client)
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/base/components/Bag.py")),
            DocClass::PythonComponent(Facet::Base)
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/cell/components/Bag.py")),
            DocClass::PythonComponent(Facet::Cell)
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/client/components/Bag.py")),
            DocClass::Other,
            "client/components 引擎不装载,诚实落 Other"
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/common/Helper.py")),
            DocClass::Other
        );
    }

    #[test]
    fn xml_corpus_and_other_files() {
        assert_eq!(
            classify_document(&key("/proj/scripts/entities.xml")),
            DocClass::EntitiesXml
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/entity_defs/types.xml")),
            DocClass::TypesXml
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/entity_defs/alias.xml")),
            DocClass::AliasXml
        );
        assert_eq!(
            classify_document(&key("/proj/scripts/entity_defs/other.xml")),
            DocClass::Other
        );
        assert_eq!(classify_document(&key("/proj/notes.txt")), DocClass::Other);
    }

    #[test]
    fn cross_file_same_pool_def_duplicates() {
        let keys = vec![
            key("/proj/scripts/entities/Avatar.def"),
            key("/proj/scripts/entities/nested/Avatar.def"),
            key("/proj/scripts/entity_defs/Monster.def"),
            key("/proj/scripts/entity_defs/interfaces/HasHP.def"),
        ];
        let facts = duplicate_defs(&keys);
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0].kind, ReferenceKind::Entity);
        assert_eq!(facts[0].name, "Avatar");
        assert_eq!(
            facts[0].files,
            [
                "/proj/scripts/entities/Avatar.def",
                "/proj/scripts/entities/nested/Avatar.def"
            ],
            "文件键升序"
        );
    }

    #[test]
    fn def_duplicates_kind_isolated_and_singles_absent() {
        let keys = vec![
            key("/proj/scripts/entities/Bag.def"),
            key("/proj/scripts/entity_defs/components/Bag.def"),
            key("/proj/scripts/entity_defs/Unique.def"),
        ];
        let facts = duplicate_defs(&keys);
        assert!(facts.is_empty(), "跨池同名不合并,单文件不产事实");
    }

    #[test]
    fn duplicate_registrations_report_all_lines() {
        let ents = kode_parser::model::parse_entities(
            "<root>\n <Avatar/>\n <Monster/>\n <Avatar/>\n\n <Avatar/>\n</root>",
        );
        let facts = duplicate_registrations(&ents.entities);
        assert_eq!(facts.len(), 1, "Monster 单条目不产");
        assert_eq!(facts[0].name, "Avatar");
        assert_eq!(facts[0].lines, [2, 4, 6], "首见+后续全列(parser 1 基)");
    }

    #[test]
    fn duplicate_py_classes_report_all_lines() {
        let symbols = kode_python::symbols::extract(&kode_python::parse::ParsedAst::new(
            "class Avatar:\n  pass\n\nclass Other:\n  pass\n\nclass Avatar:\n  pass\n",
        ));
        let facts = duplicate_py_classes(&symbols);
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0].class, "Avatar");
        assert_eq!(facts[0].lines, [0, 6], "AST 0 基首见+后续");
    }

    #[test]
    fn pool_ref_component_entity_interface_hits() {
        let keys = vec![
            key("/proj/scripts/entity_defs/components/Bag.def"),
            key("/proj/scripts/entities/Avatar.def"),
            key("/proj/scripts/entity_defs/interfaces/HasHP.def"),
        ];
        assert_eq!(
            resolve_pool_ref(&keys, "Bag"),
            PoolRef::Component(vec!["/proj/scripts/entity_defs/components/Bag.def".into()])
        );
        assert_eq!(
            resolve_pool_ref(&keys, "Avatar"),
            PoolRef::Entity(vec!["/proj/scripts/entities/Avatar.def".into()])
        );
        assert_eq!(
            resolve_pool_ref(&keys, "HasHP"),
            PoolRef::Interface(vec!["/proj/scripts/entity_defs/interfaces/HasHP.def".into()])
        );
        assert_eq!(resolve_pool_ref(&keys, "Ghost"), PoolRef::NoPoolHit);
    }

    #[test]
    fn pool_ref_multi_kind_hits_enumerate_ambiguity() {
        let keys = vec![
            key("/proj/scripts/entities/Bag.def"),
            key("/proj/scripts/entity_defs/components/Bag.def"),
        ];
        let r = resolve_pool_ref(&keys, "Bag");
        let PoolRef::Ambiguous(buckets) = r else {
            panic!("多池命中须 Ambiguous,得 {r:?}");
        };
        assert_eq!(buckets.len(), 2);
        assert_eq!(
            buckets[0].0,
            ReferenceKind::Entity,
            "桶序 = 枚举声明序(Entity/Interface/Component)"
        );
        assert_eq!(
            buckets[0].1,
            ["/proj/scripts/entities/Bag.def"],
            "文件键升序"
        );
        assert_eq!(buckets[1].0, ReferenceKind::Component);
    }
}
