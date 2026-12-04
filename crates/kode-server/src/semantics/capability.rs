//! KSEM-CAP (RUST-117, formerly SEM-015) engine-version-difference capability profile (a pure library
//! face, no RPC / no TS consumer).
//!
//! Discipline (the todo's original sentence): engine version differences are decided through the capability profile, **never
//! scattered `if version` comparisons at call sites** — the caller resolves [`CapabilityProfile`] once at the
//! assembly point with the project's declared version, then asks per capability via [`CapabilityProfile::capability`]/
//! [`CapabilityProfile::is_supported`]; branching lands only on capability states, and call sites never see
//! version-string comparisons.
//!
//! Capability facts ride on RUST-113's [`EngineMetaLayer`] version override machine (`MetaCategory::
//! Capability`, key convention: `cap/<id>` = the capability exists, `cap/no/<id>` = evidenced absence,
//! neither key = [`CapabilityState::Unknown`], never guessed); seed = the local engine tree's
//! 2.5.10 evidenced baseline, other version differences supplied by `OverrideSet`'s external version overrides —
//! "external versions may override" holds for capability differences too. Undeclared version: the version-domain override
//! does not apply (never guessed), the seed baseline applies as usual.
//!
//! Boundary with RUST-113: 113 supplies individual engine facts (APIs/callbacks/builtin objects/constants);
//! this face condenses **capability differences** (version-related behavior differences) into a single-point profile for
//! consumers to branch on; real difference adjudication belongs to consumers, this face never guesses version compatibility.

use std::collections::BTreeMap;

use crate::semantics::engine_meta::{EngineMetaLayer, MetaCategory};

/// Capability state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CapabilityState {
    /// The capability exists (evidence anchor attached).
    Supported { source: String },
    /// The capability is absent (evidenced absence, anchor attached; not Unknown — absence is also an evidenced fact).
    Unsupported { source: String },
    /// No evidence (never guessed; callers handle conservatively).
    Unknown,
}

impl CapabilityState {
    pub fn as_str(&self) -> &'static str {
        match self {
            CapabilityState::Supported { .. } => "supported",
            CapabilityState::Unsupported { .. } => "unsupported",
            CapabilityState::Unknown => "unknown",
        }
    }
}

/// The capability profile of one declared version (resolved once, queried per capability; immutable after construction).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CapabilityProfile {
    /// The declared version (verbatim; `None` = the project declared nothing, the seed baseline applies as usual, and the
    /// version-domain override does not apply — same criteria as RUST-113).
    pub version: Option<String>,
    caps: BTreeMap<String, CapabilityState>,
}

impl CapabilityProfile {
    /// Resolves the capability profile for the declared version (meta.entries filtered across the table for the Capability
    /// category; the `cap/no/` prefix = Unsupported, the `cap/` prefix = Supported; key order
    /// determined by BTreeMap).
    pub fn resolve(meta: &EngineMetaLayer, version: Option<&str>) -> Self {
        let mut caps: BTreeMap<String, CapabilityState> = BTreeMap::new();
        for r in meta.entries(version) {
            if r.entry.category != MetaCategory::Capability {
                continue;
            }
            if let Some(id) = r.entry.name.strip_prefix("cap/no/") {
                caps.insert(
                    id.to_string(),
                    CapabilityState::Unsupported {
                        source: r.entry.source.clone(),
                    },
                );
            } else if let Some(id) = r.entry.name.strip_prefix("cap/") {
                caps.insert(
                    id.to_string(),
                    CapabilityState::Supported {
                        source: r.entry.source.clone(),
                    },
                );
            }
        }
        CapabilityProfile {
            version: version.map(|v| v.to_string()),
            caps,
        }
    }

    /// Per-capability query (a miss = Unknown, never guessed).
    pub fn capability(&self, id: &str) -> &CapabilityState {
        self.caps.get(id).unwrap_or(&CapabilityState::Unknown)
    }

    /// True only for Supported (both Unknown and Unsupported are false — the conservative criteria).
    pub fn is_supported(&self, id: &str) -> bool {
        matches!(self.capability(id), CapabilityState::Supported { .. })
    }

    /// Registered capability ids (deterministic key order; no Unknown placeholders — Unknown is a query
    /// product and never enters the table).
    pub fn ids(&self) -> impl Iterator<Item = &str> {
        self.caps.keys().map(|s| s.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::semantics::engine_meta::{MetaEntry, OverrideSet};

    #[test]
    fn baseline_seed_capabilities_resolved() {
        let meta = EngineMetaLayer::new();
        let p = CapabilityProfile::resolve(&meta, Some("2.5.10"));
        assert_eq!(p.version.as_deref(), Some("2.5.10"));
        let math = p.capability("math-module-vectors");
        let CapabilityState::Supported { source } = math else {
            panic!("math 向量能力在,得 {math:?}");
        };
        assert_eq!(source, "math.cpp:17-21, script.cpp:291");
        let no_etc = p.capability("entitycall-type-python-constants");
        let CapabilityState::Unsupported { source } = no_etc else {
            panic!("ENTITYCALL_TYPE 常量实证缺席,得 {no_etc:?}");
        };
        assert_eq!(source, "common.h:283-292");
        // Baseline with no declared version equals the seed (the baseline = all-version facts; only overrides look at versions).
        let p0 = CapabilityProfile::resolve(&meta, None);
        assert_eq!(
            p0.capability("component-string-constant"),
            p.capability("component-string-constant")
        );
    }

    #[test]
    fn is_supported_strict_and_unknown_not_guessed() {
        let meta = EngineMetaLayer::new();
        let p = CapabilityProfile::resolve(&meta, None);
        assert!(p.is_supported("component-string-constant"));
        assert!(
            !p.is_supported("entitycall-type-python-constants"),
            "缺席≠支持"
        );
        assert_eq!(p.capability("ghost-cap"), &CapabilityState::Unknown);
        assert!(!p.is_supported("ghost-cap"), "查无不猜支持");
    }

    #[test]
    fn version_scoped_override_flips_capability_only_at_scope() {
        let mut meta = EngineMetaLayer::new();
        meta.add_override(OverrideSet {
            versions: vec!["3.7.3".into()],
            entries: vec![MetaEntry::new(
                "cap/no/math-module-vectors",
                MetaCategory::Capability,
                &[],
                "fork3x/math.cpp(2026-11-16 假设登记,真实 fork 证据随登记)",
                Some("fork 3.x 移除 Math 模块 = 能力缺"),
            )],
        });
        let at = CapabilityProfile::resolve(&meta, Some("3.7.3"));
        let CapabilityState::Unsupported { source } = at.capability("math-module-vectors") else {
            panic!(
                "版本域覆盖生效,得 {:?}",
                at.capability("math-module-vectors")
            );
        };
        assert!(source.starts_with("fork3x/"));
        // When two facts for the same key coexist (cap present + cap/no absent), the entries table filter registers both
        // — the latter (cap/no sorts later) wins; the semantics here = fork overriding seed.
        let other = CapabilityProfile::resolve(&meta, Some("2.5.10"));
        assert!(
            other.is_supported("math-module-vectors"),
            "域外 seed 基线不变"
        );
    }

    #[test]
    fn override_adds_capability_only_for_declared_version() {
        let mut meta = EngineMetaLayer::new();
        meta.add_override(OverrideSet {
            versions: vec!["9.9.9-fork".into()],
            entries: vec![MetaEntry::new(
                "cap/fork-only-hot-api",
                MetaCategory::Capability,
                &[],
                "fork/extra.cpp:7",
                None,
            )],
        });
        let at = CapabilityProfile::resolve(&meta, Some("9.9.9-fork"));
        assert!(at.is_supported("fork-only-hot-api"));
        let none = CapabilityProfile::resolve(&meta, None);
        assert_eq!(
            none.capability("fork-only-hot-api"),
            &CapabilityState::Unknown,
            "未声明版本不入 override 专有能力(不猜)"
        );
    }

    #[test]
    fn unversioned_override_applies_to_all() {
        let mut meta = EngineMetaLayer::new();
        meta.add_override(OverrideSet {
            versions: vec![],
            entries: vec![MetaEntry::new(
                "cap/no/component-string-constant",
                MetaCategory::Capability,
                &[],
                "stub-build/script.cpp(桩环境无进程注册)",
                None,
            )],
        });
        for v in [None, Some("2.5.10"), Some("3.7.3")] {
            let p = CapabilityProfile::resolve(&meta, v);
            let CapabilityState::Unsupported { .. } = p.capability("component-string-constant")
            else {
                panic!(
                    "全版本覆盖生效,得 {v:?} → {:?}",
                    p.capability("component-string-constant")
                );
            };
        }
    }

    #[test]
    fn profile_consume_shape_no_version_at_call_site() {
        let meta = EngineMetaLayer::new();
        // Consumption shape pinned: resolve once at the assembly point, call sites only ask capabilities, no version-string comparisons.
        let profile = CapabilityProfile::resolve(&meta, Some("2.5.10"));
        let can_vectors = profile.is_supported("math-module-vectors");
        let can_etc = profile.is_supported("entitycall-type-python-constants");
        assert!(can_vectors && !can_etc);
        assert_eq!(
            profile.capability("math-module-vectors").as_str(),
            "supported"
        );
        assert_eq!(
            profile
                .capability("entitycall-type-python-constants")
                .as_str(),
            "unsupported"
        );
    }

    #[test]
    fn ids_enumeration_sorted_and_capability_only() {
        let meta = EngineMetaLayer::new();
        let p = CapabilityProfile::resolve(&meta, None);
        let ids: Vec<&str> = p.ids().collect();
        let mut sorted = ids.clone();
        sorted.sort_unstable();
        assert_eq!(ids, sorted, "键序确定");
        assert_eq!(ids.len(), 3, "seed 三条能力差;非能力类别不入表");
        assert!(ids.contains(&"math-module-vectors"));
        assert!(ids.contains(&"component-string-constant"));
        assert!(ids.contains(&"entitycall-type-python-constants"));
    }

    #[test]
    fn namespaced_keys_do_not_leak_into_rename_scan() {
        // Capability key namespacing: the corpus symbol name (Avatar) is not misjudged as builtin by capability facts.
        let meta = EngineMetaLayer::new();
        let c = crate::semantics::rename_policy::classify_symbol_owner(
            &meta,
            "/proj/scripts/Avatar.py",
            "Avatar",
            None,
            None,
            ".kbengine",
        );
        assert_eq!(
            c.owner,
            crate::semantics::rename_policy::SymbolOwner::UserCode
        );
        // The capability key itself hits per the meta contract (a builtin fact) — consistent criteria.
        let k = crate::semantics::rename_policy::classify_symbol_owner(
            &meta,
            "/proj/scripts/Avatar.py",
            "cap/math-module-vectors",
            None,
            None,
            ".kbengine",
        );
        assert_eq!(
            k.owner,
            crate::semantics::rename_policy::SymbolOwner::EngineBuiltin
        );
    }

    #[test]
    fn double_registered_key_absent_form_wins_deterministically() {
        // cap/<id> and cap/no/<id> coexisting (fork overrides seed): in entries' BTreeMap key order
        // "cap/math-module-vectors" < "cap/no/...", the later write wins = the absence
        // override is in effect. A determinism pin.
        let mut meta = EngineMetaLayer::new();
        meta.add_override(OverrideSet {
            versions: vec!["3.7.3".into()],
            entries: vec![
                MetaEntry::new(
                    "cap/math-module-vectors",
                    MetaCategory::Capability,
                    &[],
                    "fork3x/math-restored.cpp:1",
                    None,
                ),
                MetaEntry::new(
                    "cap/no/math-module-vectors",
                    MetaCategory::Capability,
                    &[],
                    "fork3x/math-removed.cpp:2",
                    None,
                ),
            ],
        });
        let p = CapabilityProfile::resolve(&meta, Some("3.7.3"));
        assert_eq!(
            p.capability("math-module-vectors"),
            &CapabilityState::Unsupported {
                source: "fork3x/math-removed.cpp:2".into()
            },
            "同 id 两形态并存:cap/no 后写胜(键序确定)"
        );
    }
}
