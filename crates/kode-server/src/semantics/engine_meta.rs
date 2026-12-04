//! KSEM-EMETA (RUST-113, formerly SEM-011): versioned metadata for engine key APIs/callbacks/built-in objects/constants
//! (pure library surface, no RPC / no TS consumer).
//!
//! Four seed tables ([`seed_entries`]): key APIs (module-level methods) / entity callbacks / built-in objects
//! (script classes) / constants, each entry carrying its process face (engine component name) and engine provenance (file:line).
//! All anchors are verified against the local engine tree (2.5.10, kbe/src/lib/common/kbeversion.h);
//! the full member census belongs to the pyi static-template lane (docs/design/kbengine-pyi-compiled-module-plan.md,
//! finalized as a typings static template); this table is a **representative registry, not exhaustive**.
//!
//! Version-layer semantics:
//! - version string = what the project declares (the TS `kbengine.engineVersion` setting; the Rust side does not guess
//!   a default -- undeclared = `None`);
//! - version matching = **exact string** (engine/fork version strings are arbitrary; no semver guessing;
//!   PRESETS normalization belongs to the TS consumer; wiring belongs to each domain's ledger row);
//! - external overrides = [`OverrideSet`] (version-scope list; empty = applies to all versions), **later-registered
//!   wins**; overridden seeds / earlier overrides go into the `shadowed` facts (not deleted),
//!   provenance carried per entry;
//! - undeclared version: version-scoped overrides never apply (no guessing); all-version overrides still
//!   apply;
//! - `resolve` miss = `None`; never fabricated.
//!
//! Boundary with RUST-117 (capability profile): this surface only supplies engine facts by version;
//! consumers do not scatter `if version` checks; modeling of divergent behavior belongs to the other RUST-117 surface.

use std::collections::{BTreeMap, BTreeSet};

/// Engine metadata category (key APIs / callbacks / built-in objects / constants; derives Ord, used directly as BTreeMap keys).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum MetaCategory {
    Api,
    Callback,
    BuiltinObject,
    Constant,
    /// Capability-delta facts (consumed by the RUST-117 capability profile; key convention: `cap/<id>` =
    /// capability present, `cap/no/<id>` = verified absence; neither key = Unknown, no guessing).
    Capability,
}

impl MetaCategory {
    pub fn as_str(&self) -> &'static str {
        match self {
            MetaCategory::Api => "api",
            MetaCategory::Callback => "callback",
            MetaCategory::BuiltinObject => "builtin-object",
            MetaCategory::Constant => "constant",
            MetaCategory::Capability => "capability",
        }
    }
}

/// One engine metadata fact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetaEntry {
    /// Name (method/callback name; built-in objects carry a host prefix such as `KBEngine.Entity`/`Math.Vector3`).
    pub name: String,
    pub category: MetaCategory,
    /// Process face (engine component name); empty = shared by all processes in the script library surface.
    pub faces: Vec<String>,
    /// Engine provenance (file:line, verified against this tree at 2.5.10).
    pub source: String,
    pub note: Option<String>,
}

impl MetaEntry {
    pub fn new(
        name: &str,
        category: MetaCategory,
        faces: &[&str],
        source: &str,
        note: Option<&str>,
    ) -> Self {
        MetaEntry {
            name: name.to_string(),
            category,
            faces: faces.iter().map(|f| f.to_string()).collect(),
            source: source.to_string(),
            note: note.map(|n| n.to_string()),
        }
    }
}

/// External version override set (exact version-scope match; empty `versions` = applies to all versions).
#[derive(Debug, Clone)]
pub struct OverrideSet {
    pub versions: Vec<String>,
    pub entries: Vec<MetaEntry>,
}

/// Source (provenance) of the hit entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    Seed,
    ExternalOverride,
}

/// Resolve hit: the effective entry + source + shadowed facts (not deleted, only recorded).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedEntry {
    pub entry: MetaEntry,
    pub origin: Origin,
    /// Earlier overrides / seeds shadowed by this entry (shadow order = registration order, newest to oldest).
    pub shadowed: Vec<(Origin, MetaEntry)>,
}

/// Engine metadata layer: seed tables + external overrides (later-registered wins). Query iteration order =
/// BTreeMap key order; deterministic.
#[derive(Debug)]
pub struct EngineMetaLayer {
    seed: BTreeMap<(MetaCategory, String), MetaEntry>,
    overrides: Vec<OverrideSet>,
}

/// Seed tables (representative registry; anchors verified against the local engine tree 2.5.10, file:line per entry).
pub fn seed_entries() -> Vec<MetaEntry> {
    vec![
        // ---- Key APIs (KBEngine module-level methods) ----
        MetaEntry::new(
            "time",
            MetaCategory::Api,
            &["baseapp", "cellapp"],
            "baseapp.cpp:430, cellapp.cpp:173",
            None,
        ),
        MetaEntry::new(
            "createEntity",
            MetaCategory::Api,
            &["baseapp", "cellapp"],
            "baseapp.cpp:431, cellapp.cpp:174",
            None,
        ),
        MetaEntry::new(
            "createEntityLocally",
            MetaCategory::Api,
            &["baseapp"],
            "baseapp.cpp:432",
            Some("同步返回=本地实体(create_api.rs SyncReturn 面)"),
        ),
        MetaEntry::new(
            "createEntityAnywhere",
            MetaCategory::Api,
            &["baseapp"],
            "baseapp.cpp:433",
            None,
        ),
        MetaEntry::new(
            "createEntityRemotely",
            MetaCategory::Api,
            &["baseapp"],
            "baseapp.cpp:434",
            None,
        ),
        MetaEntry::new(
            "createEntityFromDBID",
            MetaCategory::Api,
            &["baseapp"],
            "baseapp.cpp:435",
            Some("回调三参 = 可空实体+dbid+wasActive(create_api.rs)"),
        ),
        MetaEntry::new(
            "createEntityAnywhereFromDBID",
            MetaCategory::Api,
            &["baseapp"],
            "baseapp.cpp:436",
            None,
        ),
        MetaEntry::new(
            "createEntityRemotelyFromDBID",
            MetaCategory::Api,
            &["baseapp"],
            "baseapp.cpp:437",
            None,
        ),
        MetaEntry::new(
            "executeRawDatabaseCommand",
            MetaCategory::Api,
            &["baseapp", "cellapp"],
            "baseapp.cpp:438, cellapp.cpp:175",
            None,
        ),
        MetaEntry::new(
            "quantumPassedPercent",
            MetaCategory::Api,
            &["baseapp"],
            "baseapp.cpp:439",
            None,
        ),
        MetaEntry::new(
            "reloadScript",
            MetaCategory::Api,
            &["cellapp"],
            "cellapp.cpp:176",
            Some("热更触发面(HOT 泳道消费)"),
        ),
        MetaEntry::new(
            "setSpaceData",
            MetaCategory::Api,
            &["cellapp"],
            "cellapp.cpp:183",
            None,
        ),
        MetaEntry::new(
            "getSpaceData",
            MetaCategory::Api,
            &["cellapp"],
            "cellapp.cpp:184",
            None,
        ),
        // ---- Entity callbacks (engine call-site anchors) ----
        MetaEntry::new(
            "onClientEnabled",
            MetaCategory::Callback,
            &["baseapp"],
            "proxy.cpp:174, 178",
            None,
        ),
        MetaEntry::new(
            "onTimer",
            MetaCategory::Callback,
            &["cellapp"],
            "cellapp/entity.cpp:4358",
            Some("各进程均有计时器,本锚 = cellapp 实证"),
        ),
        MetaEntry::new(
            "onDestroy",
            MetaCategory::Callback,
            &["baseapp", "cellapp"],
            "baseapp/entity.cpp:169, cellapp/entity.cpp:211",
            None,
        ),
        MetaEntry::new(
            "onGetCell",
            MetaCategory::Callback,
            &["baseapp"],
            "baseapp/entity.cpp:1032",
            None,
        ),
        MetaEntry::new(
            "onLoseCell",
            MetaCategory::Callback,
            &["baseapp"],
            "baseapp/entity.cpp:1065",
            None,
        ),
        MetaEntry::new(
            "onInit",
            MetaCategory::Callback,
            &["baseapp", "cellapp"],
            "baseapp.cpp:3701, cellapp/initprogress_handler.cpp:138",
            None,
        ),
        // ---- Built-in objects (script classes; host module name prefix) ----
        MetaEntry::new(
            "KBEngine.Entity",
            MetaCategory::BuiltinObject,
            &["baseapp", "cellapp"],
            "baseapp.cpp:407, cellapp.cpp:153",
            None,
        ),
        MetaEntry::new(
            "KBEngine.Proxy",
            MetaCategory::BuiltinObject,
            &["baseapp"],
            "baseapp.cpp:408",
            None,
        ),
        MetaEntry::new(
            "KBEngine.Space",
            MetaCategory::BuiltinObject,
            &["baseapp", "cellapp"],
            "baseapp.cpp:409, cellapp.cpp:154",
            None,
        ),
        MetaEntry::new(
            "KBEngine.EntityComponent",
            MetaCategory::BuiltinObject,
            &["baseapp", "cellapp"],
            "baseapp.cpp:410, cellapp.cpp:155",
            None,
        ),
        MetaEntry::new(
            "KBEngine.GlobalDataClient",
            MetaCategory::BuiltinObject,
            &["baseapp", "cellapp"],
            "baseapp.cpp:411, cellapp.cpp:156",
            None,
        ),
        MetaEntry::new(
            "Math.Vector2",
            MetaCategory::BuiltinObject,
            &[],
            "math.cpp:17, script.cpp:291",
            Some("宿主模块名 Math(script.cpp:291);空 faces = 全进程共有"),
        ),
        MetaEntry::new(
            "Math.Vector3",
            MetaCategory::BuiltinObject,
            &[],
            "math.cpp:19, script.cpp:291",
            None,
        ),
        MetaEntry::new(
            "Math.Vector4",
            MetaCategory::BuiltinObject,
            &[],
            "math.cpp:21, script.cpp:291",
            None,
        ),
        MetaEntry::new(
            "KBEngine.EntityCall",
            MetaCategory::BuiltinObject,
            &[],
            "entity_call.cpp:34-35",
            Some("entitydef 库面脚本类型,构造锚;远端句柄语义归 refs.rs"),
        ),
        // ---- Constants ----
        MetaEntry::new(
            "KBEngine.component",
            MetaCategory::Constant,
            &[],
            "script.cpp:248",
            Some("进程组件名常量(Script::install 每进程注册)"),
        ),
        // ---- Capability-delta facts (consumed by the RUST-117 capability profile; seed = this tree's
        // verified 2.5.10 baseline; other-version deltas are supplied externally by OverrideSet) ----
        MetaEntry::new(
            "cap/no/entitycall-type-python-constants",
            MetaCategory::Capability,
            &[],
            "common.h:283-292",
            Some("ENTITYCALL_TYPE 为内部枚举,本 lineage 无 Python 常量注册点(2026-11-16 实证)= 能力缺"),
        ),
        MetaEntry::new(
            "cap/component-string-constant",
            MetaCategory::Capability,
            &[],
            "script.cpp:248",
            Some("KBEngine.component 每进程注册 = 能力在"),
        ),
        MetaEntry::new(
            "cap/math-module-vectors",
            MetaCategory::Capability,
            &[],
            "math.cpp:17-21, script.cpp:291",
            Some("Math.Vector2/3/4 脚本类安装 = 能力在"),
        ),
    ]
}

impl EngineMetaLayer {
    /// Builds from the seed tables (append external version overrides via [`add_override`]).
    pub fn new() -> Self {
        let seed: BTreeMap<(MetaCategory, String), MetaEntry> = seed_entries()
            .into_iter()
            .map(|e| ((e.category, e.name.clone()), e))
            .collect();
        EngineMetaLayer {
            seed,
            overrides: Vec::new(),
        }
    }

    /// Appends an external version override set (later-registered wins).
    pub fn add_override(&mut self, set: OverrideSet) {
        self.overrides.push(set);
    }

    /// Overrides applying to the current version (registration order, newest to oldest; an undeclared version only gets all-version sets).
    fn matching_overrides(&self, version: Option<&str>) -> Vec<&OverrideSet> {
        self.overrides
            .iter()
            .rev()
            .filter(|set| {
                set.versions.is_empty()
                    || version
                        .map(|v| set.versions.iter().any(|sv| sv == v))
                        .unwrap_or(false)
            })
            .collect()
    }

    /// Resolves per category per name: newest applicable override hit → ExternalOverride (shadowed
    /// earlier overrides + seeds go into shadowed); otherwise seed; miss → None (never
    /// fabricated).
    pub fn resolve(
        &self,
        category: MetaCategory,
        name: &str,
        version: Option<&str>,
    ) -> Option<ResolvedEntry> {
        let matching = self.matching_overrides(version);
        let hit = matching.iter().position(|set| {
            set.entries
                .iter()
                .any(|e| e.category == category && e.name == name)
        });
        if let Some(pos) = hit {
            let winner = matching[pos]
                .entries
                .iter()
                .find(|e| e.category == category && e.name == name)
                .expect("position 已命中");
            let mut shadowed = Vec::new();
            for older in &matching[pos + 1..] {
                if let Some(oe) = older
                    .entries
                    .iter()
                    .find(|e| e.category == category && e.name == name)
                {
                    shadowed.push((Origin::ExternalOverride, oe.clone()));
                }
            }
            if let Some(se) = self.seed.get(&(category, name.to_string())) {
                shadowed.push((Origin::Seed, se.clone()));
            }
            return Some(ResolvedEntry {
                entry: winner.clone(),
                origin: Origin::ExternalOverride,
                shadowed,
            });
        }
        self.seed
            .get(&(category, name.to_string()))
            .map(|se| ResolvedEntry {
                entry: se.clone(),
                origin: Origin::Seed,
                shadowed: Vec::new(),
            })
    }

    /// The full table effective for the current version (key order = (category, name) BTreeMap order; override-only
    /// keys appear only when the version applies -- undeclared versions are not guessed).
    pub fn entries(&self, version: Option<&str>) -> Vec<ResolvedEntry> {
        let mut keys: BTreeSet<(MetaCategory, String)> = self.seed.keys().cloned().collect();
        for set in self.matching_overrides(version) {
            for e in &set.entries {
                keys.insert((e.category, e.name.clone()));
            }
        }
        keys.into_iter()
            .filter_map(|(c, n)| self.resolve(c, &n, version))
            .collect()
    }
}

impl Default for EngineMetaLayer {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seed_table_representative_four_categories() {
        let table = seed_entries();
        assert_eq!(table.len(), 32, "seed 表代表性登记数(漂移即钉)");
        // verifies one anchor for each of the four categories.
        let layer = EngineMetaLayer::new();
        let time = layer
            .resolve(MetaCategory::Api, "time", None)
            .expect("seed 命中");
        assert_eq!(time.origin, Origin::Seed);
        assert_eq!(time.entry.faces, ["baseapp", "cellapp"]);
        assert_eq!(time.entry.source, "baseapp.cpp:430, cellapp.cpp:173");
        let cb = layer
            .resolve(MetaCategory::Callback, "onClientEnabled", None)
            .expect("seed 命中");
        assert_eq!(cb.entry.source, "proxy.cpp:174, 178");
        let obj = layer
            .resolve(MetaCategory::BuiltinObject, "Math.Vector3", None)
            .expect("seed 命中");
        assert!(obj.entry.faces.is_empty(), "库面全进程共有");
        let konst = layer
            .resolve(MetaCategory::Constant, "KBEngine.component", None)
            .expect("seed 命中");
        assert_eq!(konst.entry.source, "script.cpp:248");
    }

    #[test]
    fn version_scoped_override_wins_and_shadowed() {
        let mut layer = EngineMetaLayer::new();
        layer.add_override(OverrideSet {
            versions: vec!["3.7.3".into()],
            entries: vec![MetaEntry::new(
                "createEntity",
                MetaCategory::Api,
                &["baseapp"],
                "fork/baseapp.cpp:500",
                Some("fork 语义覆盖"),
            )],
        });
        let r = layer
            .resolve(MetaCategory::Api, "createEntity", Some("3.7.3"))
            .expect("override 命中");
        assert_eq!(r.origin, Origin::ExternalOverride);
        assert_eq!(r.entry.source, "fork/baseapp.cpp:500");
        assert_eq!(r.shadowed.len(), 1);
        assert_eq!(r.shadowed[0].0, Origin::Seed);
        assert_eq!(r.shadowed[0].1.source, "baseapp.cpp:431, cellapp.cpp:174");
        // other versions do not apply → seed wins.
        let other = layer
            .resolve(MetaCategory::Api, "createEntity", Some("2.5.10"))
            .expect("seed 命中");
        assert_eq!(other.origin, Origin::Seed);
        assert!(other.shadowed.is_empty());
    }

    #[test]
    fn override_for_unrelated_version_ignored() {
        let mut layer = EngineMetaLayer::new();
        layer.add_override(OverrideSet {
            versions: vec!["9.9.9".into()],
            entries: vec![MetaEntry::new(
                "time",
                MetaCategory::Api,
                &["baseapp"],
                "fork/time.cpp:1",
                None,
            )],
        });
        let r = layer
            .resolve(MetaCategory::Api, "time", Some("3.7.3"))
            .expect("seed 命中");
        assert_eq!(r.origin, Origin::Seed);
        assert_eq!(r.entry.source, "baseapp.cpp:430, cellapp.cpp:173");
    }

    #[test]
    fn unversioned_override_applies_regardless() {
        let mut layer = EngineMetaLayer::new();
        layer.add_override(OverrideSet {
            versions: vec![],
            entries: vec![MetaEntry::new(
                "onTimer",
                MetaCategory::Callback,
                &["baseapp"],
                "fork/timer.cpp:10",
                None,
            )],
        });
        for v in [None, Some("3.7.3"), Some("2.5.10")] {
            let r = layer
                .resolve(MetaCategory::Callback, "onTimer", v)
                .expect("全版本 override 命中");
            assert_eq!(r.origin, Origin::ExternalOverride);
            assert_eq!(r.entry.source, "fork/timer.cpp:10");
        }
    }

    #[test]
    fn no_version_declared_versioned_override_not_applied() {
        let mut layer = EngineMetaLayer::new();
        layer.add_override(OverrideSet {
            versions: vec!["3.7.3".into()],
            entries: vec![MetaEntry::new(
                "onGetCell",
                MetaCategory::Callback,
                &["baseapp"],
                "fork/cell.cpp:1",
                None,
            )],
        });
        let r = layer
            .resolve(MetaCategory::Callback, "onGetCell", None)
            .expect("未声明版本 → seed(不猜)");
        assert_eq!(r.origin, Origin::Seed);
        assert_eq!(r.entry.source, "baseapp/entity.cpp:1032");
        assert!(r.shadowed.is_empty());
    }

    #[test]
    fn override_adds_entry_absent_from_seed() {
        let mut layer = EngineMetaLayer::new();
        assert!(layer
            .resolve(MetaCategory::Api, "forkOnlyApi", Some("9.9.9"))
            .is_none());
        layer.add_override(OverrideSet {
            versions: vec!["9.9.9".into()],
            entries: vec![MetaEntry::new(
                "forkOnlyApi",
                MetaCategory::Api,
                &["baseapp"],
                "fork/extra.cpp:7",
                None,
            )],
        });
        let r = layer
            .resolve(MetaCategory::Api, "forkOnlyApi", Some("9.9.9"))
            .expect("override 专有键命中");
        assert_eq!(r.origin, Origin::ExternalOverride);
        assert!(r.shadowed.is_empty(), "seed 无此键,无遮蔽事实");
    }

    #[test]
    fn unknown_name_resolves_none() {
        let layer = EngineMetaLayer::new();
        assert!(layer.resolve(MetaCategory::Api, "ghost", None).is_none());
        assert!(layer
            .resolve(
                MetaCategory::Constant,
                "KBEngine.ENTITYCALL_TYPE_CELL",
                None
            )
            .is_none());
        assert_eq!(layer.entries(Some("3.7.3")).len(), 32);
        assert!(layer
            .entries(Some("3.7.3"))
            .iter()
            .all(|r| r.entry.name != "ghost"));
    }

    #[test]
    fn later_override_wins_between_overrides() {
        let mut layer = EngineMetaLayer::new();
        layer.add_override(OverrideSet {
            versions: vec!["3.7.3".into()],
            entries: vec![MetaEntry::new(
                "KBEngine.component",
                MetaCategory::Constant,
                &[],
                "fork/first.cpp:1",
                None,
            )],
        });
        layer.add_override(OverrideSet {
            versions: vec![],
            entries: vec![MetaEntry::new(
                "KBEngine.component",
                MetaCategory::Constant,
                &[],
                "fork/second.cpp:2",
                None,
            )],
        });
        let r = layer
            .resolve(MetaCategory::Constant, "KBEngine.component", Some("3.7.3"))
            .expect("命中");
        assert_eq!(r.entry.source, "fork/second.cpp:2", "后登记者优先");
        assert_eq!(r.shadowed.len(), 2);
        assert_eq!(r.shadowed[0].0, Origin::ExternalOverride);
        assert_eq!(r.shadowed[0].1.source, "fork/first.cpp:1");
        assert_eq!(r.shadowed[1].0, Origin::Seed);
    }

    #[test]
    fn entries_audit_sorted_with_provenance() {
        let mut layer = EngineMetaLayer::new();
        layer.add_override(OverrideSet {
            versions: vec!["9.9.9".into()],
            entries: vec![MetaEntry::new(
                "forkOnlyApi",
                MetaCategory::Api,
                &["baseapp"],
                "fork/extra.cpp:7",
                None,
            )],
        });
        let at = layer.entries(Some("9.9.9"));
        assert_eq!(at.len(), 33, "seed 32 + override 专有 1");
        let pairs: Vec<(MetaCategory, &str)> = at
            .iter()
            .map(|r| (r.entry.category, r.entry.name.as_str()))
            .collect();
        let mut expect: Vec<(MetaCategory, &str)> = pairs.clone();
        expect.sort();
        assert_eq!(pairs, expect, "键序确定性(BTreeSet 迭代序)");
        let forked = at
            .iter()
            .find(|r| r.entry.name == "forkOnlyApi")
            .expect("override 专有键入表");
        assert_eq!(forked.origin, Origin::ExternalOverride);
        // undeclared version: override-only keys stay out of the table (no guessing).
        assert_eq!(layer.entries(None).len(), 32);
        assert!(layer
            .entries(None)
            .iter()
            .all(|r| r.entry.name != "forkOnlyApi"));
    }
}
