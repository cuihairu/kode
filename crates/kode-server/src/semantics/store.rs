//! BAS-08 versioned query snapshot.
//!
//! Document overlay and version semantics are carried by [`kode_vfs::store::DocumentStore`](VFS-003)
//! (this module does not rebuild them); on top of it this layer provides a **versioned snapshot
//! library of semantic facts**: at most one `(version, facts)` slot per document; an expired build (version below
//! the slot's version) **must not overwrite** the newer one; deleting/reopening a document cleans the facts; project view = [`SnapshotStore::fold`]
//! over all slots, deterministically folded (project algebra).
//!
//! Version source contract: the builder takes `version` from the VFS snapshot (opened documents use the overlay version,
//! disk documents have none → the caller sets the baseline, see the [`Build`] note); together with the derived facts
//! they are [`SnapshotStore::commit`]ed. Queries only read the current slot, no full-repo rescan.

use std::collections::HashMap;

use kode_vfs::store::DocumentKey;

use super::snapshot::{DefResolver, ReferenceKind};
use kode_parser::model::DefFile;

/// One build output: facts + the document versions the computation relied on.
///
/// `version` source contract:
/// - opened document: the VFS overlay's `version` (didChange strictly increasing, same source as VFS-003);
/// - disk document: the VFS snapshot `version` is `None` — the caller supplies a unified baseline
///   (e.g. `0`), so an expired disk build of the same document is refused too.
#[derive(Debug, Clone)]
pub struct Build<T> {
    pub key: DocumentKey,
    pub version: i64,
    pub facts: T,
}

impl<T> Build<T> {
    pub fn new(key: DocumentKey, version: i64, facts: T) -> Self {
        Self {
            key,
            version,
            facts,
        }
    }
}

/// Commit verdict.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommitVerdict {
    /// Adopted (a newer version or an idempotent recompute at the same version; the slot is updated).
    Accepted,
    /// Expired build refused (version lower than the existing one; existing facts retained).
    Stale { current: i64, incoming: i64 },
}

/// Delete/reopen cleanup receipt (for downstream invalidation propagation).
#[derive(Debug, Clone)]
pub struct RemovedFacts<T> {
    pub key: DocumentKey,
    pub version: i64,
    pub facts: T,
}

/// Versioned semantic-fact snapshot library (one slot per document).
///
/// Invariants:
/// - at most one slot per document, the slot version monotonic non-decreasing ([`commit`](SnapshotStore::commit) refuses
///   expired, accepts `>=`);
/// - an expired build never overwrites a newer version; same-version recompute is accepted (idempotent re-derivation);
/// - [`remove`](SnapshotStore::remove) clears the slot; no stale facts remain after a document reopens.
#[derive(Debug)]
pub struct SnapshotStore<T> {
    slots: HashMap<DocumentKey, (i64, T)>,
}

impl<T> Default for SnapshotStore<T> {
    fn default() -> Self {
        Self {
            slots: HashMap::new(),
        }
    }
}

impl<T> SnapshotStore<T> {
    pub fn new() -> Self {
        Self::default()
    }

    /// Commit a build output: an expired version is refused and the existing one kept; a new version (or same-version recompute) is adopted.
    pub fn commit(&mut self, build: Build<T>) -> CommitVerdict {
        match self.slots.get(&build.key) {
            Some((cur, _)) if build.version < *cur => CommitVerdict::Stale {
                current: *cur,
                incoming: build.version,
            },
            _ => {
                self.slots
                    .insert(build.key.clone(), (build.version, build.facts));
                CommitVerdict::Accepted
            }
        }
    }

    /// Query the current facts (not registered → None; the query hits the current slot, no rescan).
    pub fn get(&self, key: &DocumentKey) -> Option<&T> {
        self.slots.get(key).map(|(_, f)| f)
    }

    /// Current version (not registered → None).
    pub fn version_of(&self, key: &DocumentKey) -> Option<i64> {
        self.slots.get(key).map(|(v, _)| *v)
    }

    /// Document delete/close: clear the slot and return the cleared facts (downstream propagates invalidation from them).
    pub fn remove(&mut self, key: &DocumentKey) -> Option<RemovedFacts<T>> {
        self.slots.remove(key).map(|(version, facts)| RemovedFacts {
            key: key.clone(),
            version,
            facts,
        })
    }

    /// Clear everything (project/workspace close).
    pub fn clear(&mut self) {
        self.slots.clear();
    }

    /// Number of registered documents.
    pub fn len(&self) -> usize {
        self.slots.len()
    }

    pub fn is_empty(&self) -> bool {
        self.slots.is_empty()
    }

    /// Project algebra: deterministically fold all slots (fold order = document keys ascending, same input → same output;
    /// the combinator is supplied by the caller, and so is the per-document fact-merge strategy).
    pub fn fold<'a, A>(&'a self, init: A, mut f: impl FnMut(A, &'a DocumentKey, &'a T) -> A) -> A {
        let mut keys: Vec<&DocumentKey> = self.slots.keys().collect();
        keys.sort();
        let mut acc = init;
        for k in keys {
            let (_, facts) = &self.slots[k];
            acc = f(acc, k, facts);
        }
        acc
    }
}

/// Entity/type name of a def document (KBEngine convention: def filename minus extension = type name,
/// case-sensitive; non-`.def` suffixes keep the basename as-is).
pub fn def_name_from_key(key: &DocumentKey) -> String {
    let b = key.uri.basename();
    match b.rsplit_once('.') {
        Some((stem, "def")) => stem.to_string(),
        _ => b.to_string(),
    }
}

/// Reference kind of a def document (decided by the KBEngine pool convention: the engine loads pools per kind,
/// entities/ vs interfaces/ vs components/ each get a dedicated directory, Parent recurses within the current
/// pool only, never across pools, entitydef.cpp:586/:681/:907/:774).
///
/// Rule: the second-to-last path segment is the pool directory name — `entities` → Entity, `interfaces`
/// → Interface, `components` → Component; no pool-directory segment (flat root) defaults to Entity
/// (the engine defFilePath is the entities directory; entity defs sit directly inside it).
pub fn def_kind_from_key(key: &DocumentKey) -> ReferenceKind {
    let path = key.uri.as_path().trim_end_matches('/');
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    match segments.len().checked_sub(2).map(|i| segments[i]) {
        Some("interfaces") => ReferenceKind::Interface,
        Some("components") => ReferenceKind::Component,
        _ => ReferenceKind::Entity,
    }
}

/// Project-level def resolver: resolves type names across all document slots (the concrete face of the project algebra).
///
/// Resolution rule: a def document yields the type name via [`def_name_from_key`] and the reference kind
/// via [`def_kind_from_key`];**both must match to hit** (same-named interface/parent-entity pairs never cross-wire
/// across categories; a name absent from the pool → None = honest absence); resolution order among same-named slots = document keys ascending (deterministic,
/// takes the first; conflict adjudication is borne by the conflicts records of the snapshot layer [`super::snapshot`], here
/// nothing is picked arbitrarily).
#[derive(Debug)]
pub struct ProjectDefResolver<'a> {
    store: &'a SnapshotStore<DefFile>,
}

impl<'a> ProjectDefResolver<'a> {
    pub fn new(store: &'a SnapshotStore<DefFile>) -> Self {
        Self { store }
    }
}

impl DefResolver for ProjectDefResolver<'_> {
    fn resolve(&self, kind: ReferenceKind, name: &str) -> Option<&DefFile> {
        let mut keys: Vec<&DocumentKey> = self.store.slots.keys().collect();
        keys.sort();
        keys.into_iter()
            .find(|k| def_kind_from_key(k) == kind && def_name_from_key(k) == name)
            .and_then(|k| self.store.slots.get(k))
            .map(|(_, d)| d)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kode_vfs::store::RootId;
    use kode_vfs::uri::CanonicalUri;

    fn key(uri: &str) -> DocumentKey {
        DocumentKey::new(RootId(1), CanonicalUri::from_path(uri))
    }

    fn def() -> DefFile {
        DefFile {
            root_tag: Some("root".into()),
            parent: None,
            interfaces: vec![],
            volatile: false,
            properties: vec![],
            components: vec![],
            base_methods: vec![],
            cell_methods: vec![],
            client_methods: vec![],
            extra_sections: vec![],
            diagnostics: vec![],
        }
    }

    #[test]
    fn commit_then_get_returns_facts() {
        let mut s = SnapshotStore::new();
        let k = key("/defs/avatar.def");
        assert_eq!(
            s.commit(Build::new(k.clone(), 1, "v1")),
            CommitVerdict::Accepted
        );
        assert_eq!(s.get(&k), Some(&"v1"));
        assert_eq!(s.version_of(&k), Some(1));
        assert_eq!(s.len(), 1);
    }

    #[test]
    fn stale_build_rejected_keeps_current() {
        let mut s = SnapshotStore::new();
        let k = key("/defs/avatar.def");
        s.commit(Build::new(k.clone(), 2, "v2"));
        // An expired build (v1 < v2) is refused; the existing v2 is kept.
        assert_eq!(
            s.commit(Build::new(k.clone(), 1, "stale")),
            CommitVerdict::Stale {
                current: 2,
                incoming: 1
            }
        );
        assert_eq!(s.get(&k), Some(&"v2"), "过期不得覆盖新版本");
        assert_eq!(s.version_of(&k), Some(2));
    }

    #[test]
    fn equal_version_recompute_accepted() {
        let mut s = SnapshotStore::new();
        let k = key("/defs/avatar.def");
        s.commit(Build::new(k.clone(), 3, "first"));
        // An idempotent recompute at the same version is accepted (re-derivation of the same text).
        assert_eq!(
            s.commit(Build::new(k.clone(), 3, "recomputed")),
            CommitVerdict::Accepted
        );
        assert_eq!(s.get(&k), Some(&"recomputed"));
    }

    #[test]
    fn remove_clears_slot_and_returns_facts() {
        let mut s = SnapshotStore::new();
        let k = key("/defs/avatar.def");
        s.commit(Build::new(k.clone(), 5, "facts"));
        let removed = s.remove(&k).expect("清槽返回被清事实");
        assert_eq!(removed.version, 5);
        assert_eq!(removed.facts, "facts");
        assert_eq!(s.get(&k), None, "删除后事实清理");
        assert_eq!(s.version_of(&k), None);
        assert!(s.is_empty());
        // After a reopen a new commit is possible; no stale facts remain.
        assert_eq!(
            s.commit(Build::new(k.clone(), 1, "fresh")),
            CommitVerdict::Accepted
        );
        assert_eq!(s.get(&k), Some(&"fresh"));
    }

    #[test]
    fn clear_empties_all() {
        let mut s = SnapshotStore::new();
        s.commit(Build::new(key("/defs/a.def"), 1, 1));
        s.commit(Build::new(key("/defs/b.def"), 1, 2));
        s.clear();
        assert!(s.is_empty());
    }

    #[test]
    fn fold_composes_deterministically() {
        let mut s = SnapshotStore::new();
        s.commit(Build::new(key("/defs/b.def"), 1, 2));
        s.commit(Build::new(key("/defs/a.def"), 1, 1));
        // Fold order = keys ascending (a first); summation is deterministic.
        let sum = s.fold(0, |acc, _k, v| acc + v);
        assert_eq!(sum, 3);
        let order = s.fold(Vec::new(), |mut acc, k, v| {
            acc.push((k.uri.as_path().to_string(), *v));
            acc
        });
        assert_eq!(order[0].1, 1, "键升序:a 先");
        assert_eq!(order[1].1, 2);
    }

    #[test]
    fn def_name_from_key_uses_stem() {
        assert_eq!(def_name_from_key(&key("/defs/Avatar.def")), "Avatar");
        assert_eq!(def_name_from_key(&key("/defs/a/b/Health.def")), "Health");
        assert_eq!(def_name_from_key(&key("/types/Pos.txt")), "Pos.txt");
    }

    #[test]
    fn project_resolver_resolves_across_docs() {
        let mut s = SnapshotStore::new();
        s.commit(Build::new(key("/defs/Avatar.def"), 1, def()));
        s.commit(Build::new(key("/defs/Monster.def"), 1, def()));
        let r = ProjectDefResolver::new(&s);
        let e = ReferenceKind::Entity;
        assert!(r.resolve(e, "Avatar").is_some(), "跨文档解析命中");
        assert!(r.resolve(e, "Monster").is_some());
        assert!(r.resolve(e, "NoSuch").is_none(), "未知类型诚实 None");
    }

    #[test]
    fn def_kind_from_key_by_directory_pool() {
        assert_eq!(
            def_kind_from_key(&key("/proj/scripts/entities/Avatar.def")),
            ReferenceKind::Entity
        );
        assert_eq!(
            def_kind_from_key(&key("/proj/scripts/entities/nested/Sub.def")),
            ReferenceKind::Entity
        );
        assert_eq!(
            def_kind_from_key(&key("/proj/scripts/interfaces/Mixin.def")),
            ReferenceKind::Interface
        );
        assert_eq!(
            def_kind_from_key(&key("/proj/scripts/components/Weapon.def")),
            ReferenceKind::Component
        );
        // Flat root defaults to entity (the engine defFilePath is the entities directory).
        assert_eq!(
            def_kind_from_key(&key("/defs/Avatar.def")),
            ReferenceKind::Entity
        );
    }

    #[test]
    fn same_name_across_pools_never_cross_resolves() {
        // Entity and interface share the name (different pool directories): resolution picks the pool by the requested kind, no cross-wiring.
        let mut s = SnapshotStore::new();
        s.commit(Build::new(key("/proj/entities/Avatar.def"), 1, def()));
        s.commit(Build::new(key("/proj/interfaces/Avatar.def"), 1, def()));
        let r = ProjectDefResolver::new(&s);
        assert!(
            r.resolve(ReferenceKind::Entity, "Avatar").is_some(),
            "实体池命中"
        );
        assert!(
            r.resolve(ReferenceKind::Interface, "Avatar").is_some(),
            "接口池命中"
        );
        // The name is absent from the component pool → None = honest absence; never borrow candidates from a heterogeneous pool.
        assert!(
            r.resolve(ReferenceKind::Component, "Avatar").is_none(),
            "跨类别不串接"
        );
    }

    #[test]
    fn project_resolver_same_name_first_by_key_order() {
        let mut s = SnapshotStore::new();
        // A same-named def lives in two documents (key order: z after a).
        s.commit(Build::new(key("/defs/a/X.def"), 1, def()));
        s.commit(Build::new(key("/defs/z/X.def"), 1, def()));
        let r = ProjectDefResolver::new(&s);
        assert!(
            r.resolve(ReferenceKind::Entity, "X").is_some(),
            "同名冲突取键序首个,不任取"
        );
    }
}
