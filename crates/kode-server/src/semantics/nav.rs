//! KSEM-NAV (RUST-110, formerly SEM-008) cross-language reversible entity navigation chain (pure library face, no RPC/
//! no TS consumption).
//!
//! Three-leg chain: entities.xml registration site → `.def` declaration site → Python implementation site. The Python leg
//! is inferred from the file path by the standard KBEngine layout: root piece `<assets>/scripts/<Entity>.py`,
//! section pieces `<assets>/scripts/{base,cell,client}/<Entity>.py` (same conventions
//! as the TS defPythonParity); there are only three section dirs, base/cell/client (the engine installs only these
//! three), other dirs produce no leg. Reversible = Python file → entity (drop `.py` from the file name for the entity
//! name; a top-level class named after the entity is the engine's script binding requirement) → def → registration site.
//!
//! Honest boundaries:
//! - Missing class (file present, no same-named top-level class) → the leg exists, class site `None`, no invented line numbers;
//! - Scripts for entity names neither registered nor declared in a def are not fed in (`FeedOutcome::Ignored` with reason),
//!   no ghost entries — feeding the Python leg requires the entity to be on record (feeding entities.xml/def
//!   corpus before Python is the natural asset corpus order);
//! - Multi-root same-name ambiguity belongs to RUST-111: the registration site is first come first served (RUST-105
//!   entity_registrations conventions); this module does not judge ambiguity;
//! - Line numbering is honestly dual-convention: registration site = parser 1-based, class site = kode-python AST 0-based
//!   (the in-repo Python face convention), pinned per field in comments; this module does no conversion.
//!
//! Update semantics: same-name entity registration is first come first served; re-feeding `declare_def` / `feed_python` with the same key =
//! replace (file update semantics); `remove_python_file` symmetrically cleans the reverse map (after removal
//! `reverse_from_file` is `None`).

use std::collections::BTreeMap;

use kode_parser::model::EntityEntry;

use super::id::Facet;

/// Python implementation leg kind. `BTreeMap` key order = enum declaration order (Root < Base < Cell <
/// Client), so the `python` leg set iteration order is deterministic.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum PyFacet {
    /// `scripts/<Entity>.py` root piece (the entity's main class).
    Root,
    /// `scripts/base/<Entity>.py` section piece.
    Base,
    /// `scripts/cell/<Entity>.py` section piece.
    Cell,
    /// `scripts/client/<Entity>.py` section piece.
    Client,
}

impl PyFacet {
    pub fn as_str(&self) -> &'static str {
        match self {
            PyFacet::Root => "root",
            PyFacet::Base => "base",
            PyFacet::Cell => "cell",
            PyFacet::Client => "client",
        }
    }
}

/// entities.xml registration site.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistrationSite {
    pub file: String,
    /// Entry line (parser 1-based).
    pub line: usize,
    /// Entry attribute facts (document order, kept as-is unparsed).
    pub attributes: Vec<(String, String)>,
}

impl RegistrationSite {
    /// `hasBase` / `hasCell` / `hasClient` boolean reads: missing attribute = `None`; a value of
    /// `true` / `1` (case-insensitive) = true, anything else = false (the TS wizard writes the boolean
    /// stringified as `"true"` / `"false"`, as do the official templates).
    pub fn flag(&self, name: &str) -> Option<bool> {
        self.attributes
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.eq_ignore_ascii_case("true") || v == "1")
    }
}

/// Python implementation leg (single file; at most one file per entity per leg = the standard layout's unique path).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PyImplSite {
    pub file: String,
    pub facet: PyFacet,
    /// Start line of the top-level class named after the entity (kode-python AST 0-based as-is; missing class =
    /// `None`, no invented line numbers).
    pub class_line: Option<usize>,
    /// Class end line (exclusive, AST as-is; missing class = `None`).
    pub class_end_line: Option<usize>,
    /// That class's base class names (AST as-is facts; this module does not validate base class semantics).
    pub bases: Vec<String>,
}

/// One entity's navigation chain (three legs each an independent Optional; any missing leg is honestly `None`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntityNavEntry {
    pub entity: String,
    pub registration: Option<RegistrationSite>,
    pub def_file: Option<String>,
    /// def section facts (fed by the consumer, in registration order; whether an empty section counts is the consumer's call).
    pub def_facets: Vec<Facet>,
    pub python: BTreeMap<PyFacet, PyImplSite>,
}

/// Reason `feed_python` ignored the input (not fed in, no entry produced).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeedIgnoreReason {
    /// Not in the standard scripts layout (see [`script_layout`]).
    NotScriptLayout,
    /// The entity name inferred from the layout is neither registered nor declared in a def.
    EntityNotRegistered,
}

/// `feed_python` result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeedOutcome {
    Fed {
        entity: String,
        facet: PyFacet,
        /// Class site (`None` = missing class, the leg is still registered).
        class_line: Option<usize>,
    },
    Ignored(FeedIgnoreReason),
}

/// Standard KBEngine script layout inference: a path (with mixed `\` / `/`) containing a `scripts` segment,
/// whose next segment is `base` / `cell` / `client` → section leg (the segment after that must be
/// an `<Entity>.py` file), otherwise that segment is the `<Entity>.py` → root leg. Everything else (no
/// `scripts` segment / non-standard subdir / not `.py` / empty name) is `None`.
pub fn script_layout(py_path: &str) -> Option<(PyFacet, String)> {
    let comps: Vec<&str> = py_path
        .split(['/', '\\'])
        .filter(|s| !s.is_empty())
        .collect();
    let scripts = comps.iter().position(|c| *c == "scripts")?;
    let rest = &comps[scripts + 1..];
    let (facet, name) = match rest.first().copied() {
        Some("base") => (PyFacet::Base, rest.get(1).copied()),
        Some("cell") => (PyFacet::Cell, rest.get(1).copied()),
        Some("client") => (PyFacet::Client, rest.get(1).copied()),
        Some(name) => (PyFacet::Root, Some(name)),
        None => return None,
    };
    let entity = name?.strip_suffix(".py")?;
    if entity.is_empty() {
        return None;
    }
    Some((facet, entity.to_string()))
}

/// Navigation index. The reverse map (`by_py_file`) is maintained in sync with the forward leg set; internal
/// structures never leak out; queries go through [`EntityNavIndex::forward`] / [`EntityNavIndex::reverse_from_file`].
#[derive(Debug, Default)]
pub struct EntityNavIndex {
    entries: BTreeMap<String, EntityNavEntry>,
    by_py_file: BTreeMap<String, String>,
}

impl EntityNavIndex {
    /// Register an entities.xml registration site. Same-name entities are first come first served (RUST-111 ambiguity is a separate ledger),
    /// later entries do not overwrite.
    pub fn register_entity(&mut self, file: &str, entry: &EntityEntry) {
        let site = RegistrationSite {
            file: file.to_string(),
            line: entry.line,
            attributes: entry.attributes.clone(),
        };
        let e = self
            .entries
            .entry(entry.name.clone())
            .or_insert_with(|| EntityNavEntry {
                entity: entry.name.clone(),
                registration: None,
                def_file: None,
                def_facets: Vec::new(),
                python: BTreeMap::new(),
            });
        if e.registration.is_none() {
            e.registration = Some(site);
        }
    }

    /// Register a def declaration site (entity name = def file name minus `.def`, mapped by the consumer). Re-feeding
    /// the same entity = replace. A def-only declaration (unregistered) still counts as on record — the Python leg may attach.
    pub fn declare_def(&mut self, entity: &str, def_file: &str, facets: &[Facet]) {
        let e = self.entry_or_blank(entity);
        e.def_file = Some(def_file.to_string());
        e.def_facets = facets.to_vec();
    }

    /// Feed in one Python file (layout infers the leg kind + entity name; same-named top-level class facts are taken
    /// directly from the kode-python AST, 0-based as-is). Re-feeding the same path = replace. Returns
    /// [`FeedOutcome`] — when ignored, **no entry of any kind is produced**.
    pub fn feed_python(
        &mut self,
        py_file: &str,
        symbols: &kode_python::model::AstSymbols,
    ) -> FeedOutcome {
        let Some((facet, entity)) = script_layout(py_file) else {
            return FeedOutcome::Ignored(FeedIgnoreReason::NotScriptLayout);
        };
        if !self.entries.contains_key(&entity) {
            return FeedOutcome::Ignored(FeedIgnoreReason::EntityNotRegistered);
        }
        let cls = symbols
            .classes
            .iter()
            .find(|c| c.qualified_name == entity)
            .cloned();
        let class_line = cls.as_ref().map(|c| c.start_line);
        let site = PyImplSite {
            file: py_file.to_string(),
            facet,
            class_line,
            class_end_line: cls.as_ref().map(|c| c.end_line),
            bases: cls.map(|c| c.bases).unwrap_or_default(),
        };
        self.entry_or_blank(&entity).python.insert(facet, site);
        self.by_py_file.insert(py_file.to_string(), entity.clone());
        FeedOutcome::Fed {
            entity,
            facet,
            class_line,
        }
    }

    /// Remove one Python file (delete symmetry: the leg and reverse map are cleared together). Returns whether
    /// anything was actually removed.
    pub fn remove_python_file(&mut self, py_file: &str) -> bool {
        let Some(entity) = self.by_py_file.remove(py_file) else {
            return false;
        };
        let Some((facet, _)) = script_layout(py_file) else {
            return false;
        };
        self.entries
            .get_mut(&entity)
            .map(|e| e.python.remove(&facet).is_some())
            .unwrap_or(false)
    }

    /// Forward: entity name → navigation chain.
    pub fn forward(&self, entity: &str) -> Option<&EntityNavEntry> {
        self.entries.get(entity)
    }

    /// Reverse: Python file → entity navigation chain (no reverse map hit = `None`).
    pub fn reverse_from_file(&self, py_file: &str) -> Option<&EntityNavEntry> {
        let entity = self.by_py_file.get(py_file)?;
        self.forward(entity)
    }

    fn entry_or_blank(&mut self, entity: &str) -> &mut EntityNavEntry {
        self.entries
            .entry(entity.to_string())
            .or_insert_with(|| EntityNavEntry {
                entity: entity.to_string(),
                registration: None,
                def_file: None,
                def_facets: Vec::new(),
                python: BTreeMap::new(),
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn py(source: &str) -> kode_python::model::AstSymbols {
        kode_python::symbols::extract(&kode_python::parse::ParsedAst::new(source))
    }

    fn avatar_index() -> EntityNavIndex {
        let mut idx = EntityNavIndex::default();
        let ents = kode_parser::model::parse_entities(
            "<root>\n <Avatar hasBase=\"true\" hasCell=\"true\" hasClient=\"true\"/>\n</root>",
        );
        idx.register_entity("assets/scripts/entities.xml", &ents.entities[0]);
        idx.declare_def(
            "Avatar",
            "assets/scripts/entity_defs/Avatar.def",
            &[Facet::Base, Facet::Cell, Facet::Client],
        );
        idx
    }

    #[test]
    fn full_chain_forward_legs_in_deterministic_order() {
        let mut idx = avatar_index();
        assert!(matches!(
            idx.feed_python(
                "assets/scripts/Avatar.py",
                &py("class Avatar(Base):\n  pass\n")
            ),
            FeedOutcome::Fed { .. }
        ));
        assert!(matches!(
            idx.feed_python(
                "assets/scripts/base/Avatar.py",
                &py("class Avatar(AvatarBase):\n  def onJump(self):\n    pass\n")
            ),
            FeedOutcome::Fed { .. }
        ));
        idx.feed_python(
            "assets/scripts/cell/Avatar.py",
            &py("class Avatar(CellBase):\n  pass\n"),
        );
        idx.feed_python(
            "assets/scripts/client/Avatar.py",
            &py("class Avatar(ClientBase):\n  pass\n"),
        );

        let entry = idx.forward("Avatar").expect("在册");
        let reg = entry.registration.as_ref().expect("注册位");
        assert_eq!(reg.file, "assets/scripts/entities.xml");
        assert_eq!(reg.line, 2, "parser 1 基");
        assert_eq!(reg.flag("hasBase"), Some(true));
        assert_eq!(reg.flag("hasCell"), Some(true));
        assert_eq!(
            entry.def_file.as_deref(),
            Some("assets/scripts/entity_defs/Avatar.def")
        );
        let keys: Vec<PyFacet> = entry.python.keys().copied().collect();
        assert_eq!(
            keys,
            [PyFacet::Root, PyFacet::Base, PyFacet::Cell, PyFacet::Client]
        );
        assert_eq!(
            entry.python[&PyFacet::Root].class_line,
            Some(0),
            "AST 0 基原样"
        );
        assert_eq!(entry.python[&PyFacet::Base].bases, ["AvatarBase"]);
    }

    #[test]
    fn script_layout_inference_table() {
        assert_eq!(
            script_layout("a/scripts/Avatar.py"),
            Some((PyFacet::Root, "Avatar".into()))
        );
        assert_eq!(
            script_layout("a\\scripts\\base\\Avatar.py"),
            Some((PyFacet::Base, "Avatar".into()))
        );
        assert_eq!(
            script_layout("/x/scripts/cell/Monster.py"),
            Some((PyFacet::Cell, "Monster".into()))
        );
        assert_eq!(
            script_layout("x/scripts/client/Spaces.py"),
            Some((PyFacet::Client, "Spaces".into()))
        );
        assert_eq!(script_layout("src/Avatar.py"), None, "无 scripts 段");
        assert_eq!(script_layout("scripts/"), None);
        assert_eq!(script_layout("scripts/Avatar.ts"), None, "非 .py");
        assert_eq!(
            script_layout("scripts/base/sub/Avatar.py"),
            None,
            "段下多一层非标准"
        );
        assert_eq!(script_layout("scripts/.py"), None, "空实体名");
    }

    #[test]
    fn unregistered_entity_script_is_ignored_without_phantom_entry() {
        let mut idx = EntityNavIndex::default();
        assert_eq!(
            idx.feed_python("scripts/Ghost.py", &py("class Ghost:\n  pass\n")),
            FeedOutcome::Ignored(FeedIgnoreReason::EntityNotRegistered)
        );
        assert!(idx.forward("Ghost").is_none(), "不产幽灵条目");
        // A def-only declaration (unregistered) still counts as on record: the Python leg may attach.
        idx.declare_def("Only", "a/Only.def", &[]);
        assert!(matches!(
            idx.feed_python("scripts/Only.py", &py("class Only:\n  pass\n")),
            FeedOutcome::Fed { .. }
        ));
    }

    #[test]
    fn non_standard_layout_is_ignored() {
        let mut idx = avatar_index();
        assert_eq!(
            idx.feed_python("scripts/common/Helper.py", &py("class Helper:\n  pass\n")),
            FeedOutcome::Ignored(FeedIgnoreReason::NotScriptLayout)
        );
        assert!(idx.forward("Avatar").unwrap().python.is_empty());
    }

    #[test]
    fn class_missing_keeps_leg_with_honest_none_site() {
        let mut idx = avatar_index();
        assert_eq!(
            idx.feed_python("scripts/Avatar.py", &py("import kbengine\n\nx = 1\n")),
            FeedOutcome::Fed {
                entity: "Avatar".into(),
                facet: PyFacet::Root,
                class_line: None
            }
        );
        let leg = &idx.forward("Avatar").unwrap().python[&PyFacet::Root];
        assert_eq!(leg.class_line, None, "类缺失不造行号");
        assert_eq!(leg.class_end_line, None);
        assert!(leg.bases.is_empty());
    }

    #[test]
    fn reverse_navigation_and_symmetric_removal() {
        let mut idx = avatar_index();
        idx.feed_python("scripts/Avatar.py", &py("class Avatar:\n  pass\n"));
        assert_eq!(
            idx.reverse_from_file("scripts/Avatar.py")
                .map(|e| e.entity.as_str()),
            Some("Avatar")
        );
        assert!(idx.remove_python_file("scripts/Avatar.py"));
        assert!(idx.reverse_from_file("scripts/Avatar.py").is_none());
        assert!(idx.forward("Avatar").unwrap().python.is_empty(), "腿同清");
        assert!(
            !idx.remove_python_file("scripts/Avatar.py"),
            "重复删 = false"
        );
        assert!(!idx.remove_python_file("scripts/Untracked.py"));
    }

    #[test]
    fn registration_first_wins_rust_111_deferred() {
        let mut idx = EntityNavIndex::default();
        let a = kode_parser::model::parse_entities("<root>\n <Avatar/>\n</root>");
        idx.register_entity("root-a/scripts/entities.xml", &a.entities[0]);
        let b = kode_parser::model::parse_entities("<root>\n\n\n\n <Avatar/>\n</root>");
        idx.register_entity("root-b/scripts/entities.xml", &b.entities[0]);
        let reg = idx
            .forward("Avatar")
            .unwrap()
            .registration
            .as_ref()
            .unwrap();
        assert_eq!(reg.file, "root-a/scripts/entities.xml", "先到先得");
        assert_eq!(reg.line, 2);
    }

    #[test]
    fn refed_python_file_replaces_leg_without_duplicate() {
        let mut idx = avatar_index();
        idx.feed_python("scripts/Avatar.py", &py("class Avatar:\n  pass\n"));
        idx.feed_python("scripts/Avatar.py", &py("import kbengine\n"));
        let entry = idx.forward("Avatar").unwrap();
        assert_eq!(entry.python.len(), 1, "同腿重喂 = 替换不叠加");
        assert_eq!(entry.python[&PyFacet::Root].class_line, None);
    }

    #[test]
    fn flag_accessor_truthy_table() {
        let site = RegistrationSite {
            file: "entities.xml".into(),
            line: 1,
            attributes: vec![
                ("hasBase".into(), "true".into()),
                ("hasCell".into(), "1".into()),
                ("hasClient".into(), "false".into()),
                ("custom".into(), "yes".into()),
            ],
        };
        assert_eq!(site.flag("hasBase"), Some(true));
        assert_eq!(site.flag("hasCell"), Some(true));
        assert_eq!(site.flag("hasClient"), Some(false));
        assert_eq!(site.flag("custom"), Some(false), "非 true/1 = false");
        assert_eq!(site.flag("hasGhost"), None, "缺属性 = None");
    }

    #[test]
    fn pyfacet_as_str_all_arms() {
        assert_eq!(PyFacet::Root.as_str(), "root");
        assert_eq!(PyFacet::Base.as_str(), "base");
        assert_eq!(PyFacet::Cell.as_str(), "cell");
        assert_eq!(PyFacet::Client.as_str(), "client");
    }
}
