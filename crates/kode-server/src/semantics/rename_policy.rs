//! KSEM-RENAME (RUST-114, formerly SEM-012) symbol rename policy (pure library face,
//! no RPC, no TS consumer; the edit execution face belongs to defRenamer (TS) and the RUST-131/131-W
//! cleanup chain; this face only makes policy decisions).
//!
//! Three-way ownership classification ([`classify_symbol_owner`]):
//! - [`SymbolOwner::EngineBuiltin`]: the name hits [`super::engine_meta`]
//!   (RUST-113) in any category (or the given category) -- engine API/callback/builtin object/constant
//!   names are fixed contracts at engine call/registration points (**not directly editable**; user implementations couple to the engine,
//!   renaming must reach the engine contract face; anchor provenance rides along in detail);
//! - [`SymbolOwner::Generated`]: the path falls under managed generated files `<managed_dir>/stubs/`
//!   (TS managedDir convention; the directory name is consumer-supplied, default `.kbengine`) -- generated files
//!   edited directly get overwritten by the next generation (**not directly editable**, zero-overwrite iron rule; changes go
//!   through the explicit `kbengine.python.resetStubs` command or the generation source), and the path check takes priority over
//!   an engine-metadata hit (a builtin name inside generated files is still generated);
//! - [`SymbolOwner::UserCode`]: assets corpus (same convention as doclass [`DocClass`]:
//!   Python entity/component scripts, the three def pools, known XML such as entities.xml) -- **editable**, via the rename closure
//!   (conflict precheck below);
//! - no classification found = [`SymbolOwner::Unknown`] (honest, no guessing).
//!
//! Conflict precheck ([`conflict_precheck`]): reuses the RUST-111 same-name category space
//! [`super::roots::MultiRootRegistry`] resolution face -- a new name already registered under the same kind is a conflict
//! (winner+shadowed all carried); the same name across kinds is not a conflict (same roots category-isolation convention);
//! old name unregistered = the fact reported as-is, no deny (consumer's discretion); old==new = no-op flag.
//! def member-level (same-segment methods/property segments/component fields/inheritance closure) conflicts are already covered by the TS defRenamer
//! (IDE-NAV-008/IDE-AUD-061); this face does not model them again.

use kode_vfs::DocumentKey;

use super::doclass::{classify_document, DocClass};
use super::engine_meta::{EngineMetaLayer, MetaCategory};
use super::roots::{NameKind, RootEntry};

/// Rename target ownership (three-way policy + honest unknown).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SymbolOwner {
    UserCode,
    EngineBuiltin,
    Generated,
    Unknown,
}

/// Classification basis (provenance; anchor origin rides in detail).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerSource {
    /// Engine metadata hit (RUST-113 seed or external override).
    EngineMeta,
    /// Managed generated-file path (`<managed_dir>/stubs/`).
    GeneratedPath,
    /// assets script/def/corpus layout.
    AssetLayout,
    None,
}

/// Classification result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnerClassification {
    pub owner: SymbolOwner,
    pub source: OwnerSource,
    /// Hit details (engine anchor origin / generated-path basis); None when Unknown.
    pub detail: Option<String>,
}

/// Classify symbol ownership. Order: generated path → engine metadata → assets layout →
/// Unknown. `category` = None scans all four categories (any hit means builtin);
/// `version` passes through to the engine metadata layer (undeclared versions are not guessed, same convention as RUST-113).
pub fn classify_symbol_owner(
    meta: &EngineMetaLayer,
    path: &str,
    name: &str,
    category: Option<MetaCategory>,
    version: Option<&str>,
    managed_dir: &str,
) -> OwnerClassification {
    if is_generated_path(path, managed_dir) {
        return OwnerClassification {
            owner: SymbolOwner::Generated,
            source: OwnerSource::GeneratedPath,
            detail: Some(format!("托管生成物路径:{path}")),
        };
    }
    let hit = match category {
        Some(c) => meta.resolve(c, name, version),
        None => ALL_CATEGORIES
            .into_iter()
            .find_map(|c| meta.resolve(c, name, version)),
    };
    if let Some(r) = hit {
        return OwnerClassification {
            owner: SymbolOwner::EngineBuiltin,
            source: OwnerSource::EngineMeta,
            detail: Some(format!(
                "引擎契约锚 {}(category={})",
                r.entry.source,
                r.entry.category.as_str()
            )),
        };
    }
    if is_asset_layout(path) {
        return OwnerClassification {
            owner: SymbolOwner::UserCode,
            source: OwnerSource::AssetLayout,
            detail: None,
        };
    }
    OwnerClassification {
        owner: SymbolOwner::Unknown,
        source: OwnerSource::None,
        detail: None,
    }
}

/// Deterministic all-category scan order (enum declaration order; capability-diff keys namespaced by the `cap/` prefix
/// so they never collide with corpus symbol names).
const ALL_CATEGORIES: [MetaCategory; 5] = [
    MetaCategory::Api,
    MetaCategory::Callback,
    MetaCategory::BuiltinObject,
    MetaCategory::Constant,
    MetaCategory::Capability,
];

/// Managed generated-path check: the path contains a `<managed_dir>/stubs/` segment (segment-level matching avoids
/// false hits; the managed_dir name is consumer-supplied, default `.kbengine`).
fn is_generated_path(path: &str, managed_dir: &str) -> bool {
    let dir = managed_dir.trim_matches('/');
    if dir.is_empty() {
        return false;
    }
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let dir_segs: Vec<&str> = dir.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() <= dir_segs.len() {
        return false;
    }
    let n = dir_segs.len();
    for i in 0..=(segments.len() - n - 1) {
        if segments[i..i + n] == dir_segs[..] && segments[i + n] == "stubs" {
            return true;
        }
    }
    false
}

/// assets layout check (same convention as the doclass single source of truth: Python entity/component scripts, the def
/// three pools, known corpus XML; py outside the layout does not count as user code).
fn is_asset_layout(path: &str) -> bool {
    let key = DocumentKey::new(
        kode_vfs::store::RootId(1),
        kode_vfs::uri::CanonicalUri::from_path(path),
    );
    !matches!(classify_document(&key), DocClass::Other)
}

/// Old-name registration state (fact, no deny).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OldNameStatus {
    /// Old name registered (winner carried).
    Registered(RootEntry),
    /// Old name unregistered (honest fact; the consumer decides whether to continue).
    NotRegistered,
}

/// Conflict precheck report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictReport {
    /// old==new (renaming to itself, no-op).
    pub noop: bool,
    pub old_status: OldNameStatus,
    /// New-name same-kind occupancy fact (winner+shadowed all carried; empty = no conflict).
    pub conflicts: Vec<RootEntry>,
}

/// Rename conflict precheck (same-name category space; same name across kinds is not a conflict = roots category isolation
/// same convention). `registry` = the name-registry face fed by the consumer (RUST-111).
pub fn conflict_precheck(
    registry: &super::roots::MultiRootRegistry,
    kind: NameKind,
    old_name: &str,
    new_name: &str,
) -> ConflictReport {
    let noop = old_name == new_name;
    let old_status = match registry.resolve(kind, old_name).winner {
        Some(w) => OldNameStatus::Registered(w),
        None => OldNameStatus::NotRegistered,
    };
    let resolution = registry.resolve(kind, new_name);
    let mut conflicts = Vec::new();
    if !noop {
        if let Some(winner) = resolution.winner {
            conflicts.push(winner);
        }
    }
    conflicts.extend(resolution.shadowed);
    ConflictReport {
        noop,
        old_status,
        conflicts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::semantics::engine_meta::OverrideSet;
    use crate::semantics::roots::MultiRootRegistry;

    #[test]
    fn engine_builtin_classified_with_anchor_detail() {
        let meta = EngineMetaLayer::new();
        for (name, cat) in [
            ("createEntity", Some(MetaCategory::Api)),
            ("onTimer", Some(MetaCategory::Callback)),
            ("KBEngine.Entity", Some(MetaCategory::BuiltinObject)),
            ("KBEngine.component", Some(MetaCategory::Constant)),
        ] {
            let c = classify_symbol_owner(
                &meta,
                "/proj/scripts/base/Avatar.py",
                name,
                cat,
                None,
                ".kbengine",
            );
            assert_eq!(c.owner, SymbolOwner::EngineBuiltin, "{name}");
            assert_eq!(c.source, OwnerSource::EngineMeta);
            let d = c.detail.expect("锚点 detail");
            assert!(d.contains("引擎契约锚"), "{d}");
        }
    }

    #[test]
    fn category_none_scans_all_categories() {
        let meta = EngineMetaLayer::new();
        let c = classify_symbol_owner(
            &meta,
            "/proj/scripts/Avatar.py",
            "onGetCell",
            None,
            None,
            ".kbengine",
        );
        assert_eq!(c.owner, SymbolOwner::EngineBuiltin);
        assert!(c.detail.unwrap().contains("category=callback"));
    }

    #[test]
    fn generated_path_takes_precedence_over_builtin_name() {
        let meta = EngineMetaLayer::new();
        let c = classify_symbol_owner(
            &meta,
            "/proj/.kbengine/stubs/KBEngine.pyi",
            "createEntity",
            None,
            None,
            ".kbengine",
        );
        assert_eq!(c.owner, SymbolOwner::Generated, "生成物路径优先于内建名");
        assert_eq!(c.source, OwnerSource::GeneratedPath);
        // Nested managed_dir and custom directory names (segment-level matching).
        let nested = classify_symbol_owner(
            &meta,
            "/ws/.kbengine/stubs/x/Entity.pyi",
            "Entity",
            None,
            None,
            ".kbengine",
        );
        assert_eq!(nested.owner, SymbolOwner::Generated);
        let custom = classify_symbol_owner(
            &meta,
            "/proj/kbengine-meta/stubs/KBEngine.pyi",
            "createEntity",
            None,
            None,
            "kbengine-meta",
        );
        assert_eq!(custom.owner, SymbolOwner::Generated);
        // Pseudo-prefixes do not false-hit (segment level).
        let fake = classify_symbol_owner(
            &meta,
            "/proj/notkbengine/stubs/KBEngine.pyi",
            "createEntity",
            None,
            None,
            ".kbengine",
        );
        assert_ne!(fake.owner, SymbolOwner::Generated);
    }

    #[test]
    fn user_code_classified_by_asset_layout() {
        let meta = EngineMetaLayer::new();
        for path in [
            "/proj/scripts/Avatar.py",
            "/proj/scripts/cell/Monster.py",
            "/proj/scripts/entity_defs/Avatar.def",
            "/proj/scripts/entity_defs/interfaces/HasHP.def",
            "/proj/scripts/entities.xml",
        ] {
            let c = classify_symbol_owner(&meta, path, "Avatar", None, None, ".kbengine");
            assert_eq!(c.owner, SymbolOwner::UserCode, "{path}");
            assert_eq!(c.source, OwnerSource::AssetLayout);
        }
        // Component script layout (app-side components) also counts as user code.
        let comp = classify_symbol_owner(
            &meta,
            "/proj/scripts/base/components/Bag.py",
            "Bag",
            None,
            None,
            ".kbengine",
        );
        assert_eq!(comp.owner, SymbolOwner::UserCode);
    }

    #[test]
    fn unknown_path_and_name_stay_unknown() {
        let meta = EngineMetaLayer::new();
        let c = classify_symbol_owner(
            &meta,
            "/proj/notes/readme.txt",
            "Foo",
            None,
            None,
            ".kbengine",
        );
        assert_eq!(c.owner, SymbolOwner::Unknown);
        assert_eq!(c.source, OwnerSource::None);
        assert!(c.detail.is_none());
        // py outside the entity layout still yields no UserCode (honest).
        let plain =
            classify_symbol_owner(&meta, "/proj/tools/gen.py", "Foo", None, None, ".kbengine");
        assert_eq!(plain.owner, SymbolOwner::Unknown);
    }

    #[test]
    fn override_hit_counts_as_builtin() {
        let mut meta = EngineMetaLayer::new();
        meta.add_override(OverrideSet {
            versions: vec![],
            entries: vec![crate::semantics::engine_meta::MetaEntry::new(
                "forkOnlyApi",
                crate::semantics::engine_meta::MetaCategory::Api,
                &["baseapp"],
                "fork/extra.cpp:7",
                None,
            )],
        });
        let c = classify_symbol_owner(
            &meta,
            "/proj/scripts/Avatar.py",
            "forkOnlyApi",
            None,
            Some("9.9.9"),
            ".kbengine",
        );
        assert_eq!(c.owner, SymbolOwner::EngineBuiltin);
        assert!(c.detail.unwrap().contains("fork/extra.cpp:7"));
    }

    fn registry() -> MultiRootRegistry {
        let mut reg = MultiRootRegistry::default();
        reg.add_root("root-a");
        reg.add_root("root-b");
        reg.register(
            "root-a",
            NameKind::Entity,
            "Monster",
            "a/Monster.def",
            Some(3),
        );
        reg.register(
            "root-b",
            NameKind::Entity,
            "Monster",
            "b/Monster.def",
            Some(1),
        );
        reg.register("root-a", NameKind::Entity, "Solo", "a/Solo.def", None);
        reg.register("root-a", NameKind::Type, "Monster", "a/types.xml", None);
        reg
    }

    #[test]
    fn conflict_precheck_reports_same_kind_holder_and_shadowed() {
        let reg = registry();
        let r = conflict_precheck(&reg, NameKind::Entity, "Solo", "Monster");
        assert!(!r.noop);
        assert_eq!(
            r.old_status,
            OldNameStatus::Registered(RootEntry {
                root: "root-a".into(),
                kind: NameKind::Entity,
                name: "Solo".into(),
                file: "a/Solo.def".into(),
                line: None,
            })
        );
        assert_eq!(r.conflicts.len(), 2, "winner + shadowed 全携带");
        assert_eq!(r.conflicts[0].root, "root-a", "显式序 winner 在首");
        assert_eq!(r.conflicts[0].line, Some(3));
        assert_eq!(r.conflicts[1].root, "root-b");
    }

    #[test]
    fn conflict_precheck_clean_and_noop_and_old_missing() {
        let reg = registry();
        let clean = conflict_precheck(&reg, NameKind::Entity, "Solo", "Ghost");
        assert!(clean.conflicts.is_empty());
        assert_eq!(
            clean.old_status,
            OldNameStatus::Registered(RootEntry {
                root: "root-a".into(),
                kind: NameKind::Entity,
                name: "Solo".into(),
                file: "a/Solo.def".into(),
                line: None,
            })
        );
        let noop = conflict_precheck(&reg, NameKind::Entity, "Solo", "Solo");
        assert!(noop.noop);
        assert!(
            noop.conflicts.is_empty(),
            "本名重命名不与自身判冲突(noop 旗标)"
        );
        let missing = conflict_precheck(&reg, NameKind::Entity, "Ghost", "Other");
        assert_eq!(missing.old_status, OldNameStatus::NotRegistered);
    }

    #[test]
    fn cross_kind_same_name_no_conflict() {
        let reg = registry();
        // Type kind already holds "Monster", but the conflict of renaming Entity kind to "Monster"
        // is judged by the Entity kind alone (category isolation).
        let r = conflict_precheck(&reg, NameKind::Entity, "Solo", "Monster");
        let entity_roots: Vec<&str> = r.conflicts.iter().map(|e| e.root.as_str()).collect();
        assert_eq!(entity_roots, ["root-a", "root-b"], "只含 Entity kind 命中");
        let t = conflict_precheck(&reg, NameKind::Type, "ITEM", "Monster");
        assert_eq!(t.conflicts.len(), 1, "Type kind 只见自己的命中");
        assert_eq!(t.conflicts[0].root, "root-a");
    }
}
