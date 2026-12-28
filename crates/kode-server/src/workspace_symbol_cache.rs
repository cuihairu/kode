//! workspace/symbol folded-index cache (the P1 "hot query re-walks every folding
//! closure" fix).
//!
//! `HoverEngine::workspace_symbols_by_prefix` is a pure read over the filed def
//! corpus, but every call used to redo the whole derivation: enumerate every
//! entity root, build each root's folding closure (`def_fold_paths` + the two
//! dedup sets) and only then apply the prefix filter. Ctrl+T fires one of those
//! per keystroke, and the corpus does not change between keystrokes.
//!
//! This module holds that derivation once, in the already-published
//! `rootName -> symbolName -> line` order, so a query becomes a linear prefix
//! scan over a pre-sorted vector. It changes **no** result: the cached vector is
//! byte-for-byte the vector the uncached path produced, which the
//! `cached_and_uncached_paths_agree` unit pin and the existing
//! `workspace-symbols-parity.json` golden both hold down.
//!
//! Invalidation is path-targeted, never a blanket "the corpus moved, drop it
//! all": an edit only invalidates the roots whose derivation actually read the
//! edited file (recorded per root in `inputs`), plus - when the edit can move the
//! root set itself - the roots anchored on a path under the same `defs_root`.
//! That second rule is not cosmetic: adding or removing `entities.xml` changes
//! `defs_root()` for every def beneath it, so those roots can appear, disappear or
//! re-attribute without the edited path ever appearing in their inputs.
//!
//! Ownership: the engine owns the cache and is the only writer (same single
//! threaded `Rc<RefCell<HoverEngine>>` world as `done_log`); the cache itself is
//! passive, so [`WorkspaceSymbolCache`] takes no engine borrow and callers can
//! keep reading the engine through the same `&self`.

use std::collections::{BTreeMap, BTreeSet};

use crate::workspace_symbols::WorkspaceSymbolHit;

/// One root's derived symbols plus every corpus path that fed the derivation.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RootFoldCache {
    /// The folded hits this root contributes, already in `symbolName -> line`
    /// order (the global order is a merge of these per-root slices).
    pub hits: Vec<WorkspaceSymbolHit>,
    /// Corpus paths read while folding this root: the root def, every path in each
    /// folding closure, and each candidate component def that was considered.
    /// A change to any of them changes this root's derivation.
    pub inputs: BTreeSet<String>,
}

/// The folded-symbol cache (see the module note).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct WorkspaceSymbolCache {
    /// Whether `roots` reflects the current corpus root set.
    roots_ready: bool,
    /// The derived root set, in the deterministic path order the uncached walk uses.
    roots: Vec<(String, String)>,
    /// Whether `all` reflects every root in `roots`.
    all_ready: bool,
    /// The full universe in `rootName -> symbolName -> line` order (the empty-prefix answer).
    all: Vec<WorkspaceSymbolHit>,
    /// root def path -> its derived symbols. Kept across `forget_root_set` so an
    /// edit that only changes the root set does not re-fold every surviving root.
    per_root: BTreeMap<String, RootFoldCache>,
    /// Cumulative derivation / skip counters (health-face observation, never a decision input).
    pub stats: WorkspaceSymbolCacheStats,
}

/// Cache observation counters.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSymbolCacheStats {
    /// Queries answered from a complete universe (the hot path).
    pub universe_hits: u64,
    /// Queries that had to rebuild the universe (the cold path).
    pub universe_builds: u64,
    /// Individual root derivations (folding closures actually walked).
    pub root_folds: u64,
    /// Individual root derivations skipped because the cached entry was reusable.
    pub root_reuses: u64,
    /// Targeted per-root invalidations.
    pub invalidations: u64,
    /// Whole-cache drops (root purge / a change that can move `defs_root`).
    pub flushes: u64,
}

impl WorkspaceSymbolCache {
    /// The derived root set, when it is still valid.
    pub fn roots(&self) -> Option<&[(String, String)]> {
        self.roots_ready.then_some(self.roots.as_slice())
    }

    /// Record the derived root set.
    pub fn store_roots(&mut self, roots: Vec<(String, String)>) {
        self.roots = roots;
        self.roots_ready = true;
    }

    /// One root's cached derivation, when it is still valid.
    pub fn root_fold(&self, root_def: &str) -> Option<&RootFoldCache> {
        self.per_root.get(root_def)
    }

    /// Record one root's derivation.
    pub fn store_root_fold(&mut self, root_def: String, fold: RootFoldCache) {
        self.stats.root_folds += 1;
        self.per_root.insert(root_def, fold);
    }

    /// Count a reused root derivation (kept separate from `root_fold` so the read
    /// side can stay `&self` for the lookup and only borrow mutably to account).
    pub fn note_root_reuse(&mut self) {
        self.stats.root_reuses += 1;
    }

    /// The whole universe, when it is still valid.
    pub fn universe(&self) -> Option<&[WorkspaceSymbolHit]> {
        self.all_ready.then_some(self.all.as_slice())
    }

    /// Record the whole universe.
    pub fn store_universe(&mut self, all: Vec<WorkspaceSymbolHit>) {
        self.all = all;
        self.all_ready = true;
    }

    /// Count one hot-path answer / one cold-path build.
    pub fn note_universe_hit(&mut self) {
        self.stats.universe_hits += 1;
    }

    /// See [`WorkspaceSymbolCache::note_universe_hit`].
    pub fn note_universe_build(&mut self) {
        self.stats.universe_builds += 1;
    }

    /// A corpus path changed. Drops exactly the roots that derived from it, plus
    /// the root set when the change can move `defs_root()`.
    ///
    /// `moves_root_set` is the caller's judgement that the edited file is one whose
    /// presence decides what a `defs_root` is (today: `entities.xml`) - those edits
    /// can add, remove or re-attribute roots that never listed the edited path.
    pub fn invalidate_path(&mut self, path: &str, moves_root_set: bool) {
        let doomed: Vec<String> = self
            .per_root
            .iter()
            .filter(|(root_def, fold)| root_def.as_str() == path || fold.inputs.contains(path))
            .map(|(root_def, _)| root_def.clone())
            .collect();
        for root_def in &doomed {
            self.per_root.remove(root_def);
            self.stats.invalidations += 1;
        }
        if !doomed.is_empty() {
            self.all_ready = false;
        }
        if moves_root_set {
            self.forget_root_set();
        }
    }

    /// Forget the derived root set and the universe built from it; keep every
    /// per-root derivation (a surviving root's folding closure did not change just
    /// because a sibling root appeared or disappeared).
    pub fn forget_root_set(&mut self) {
        self.roots_ready = false;
        self.all_ready = false;
    }

    /// Drop everything (root purge fan-out).
    pub fn clear(&mut self) {
        if self.roots_ready || self.all_ready || !self.per_root.is_empty() {
            self.stats.flushes += 1;
        }
        self.roots_ready = false;
        self.all_ready = false;
        self.roots.clear();
        self.all.clear();
        self.per_root.clear();
    }

    /// Whether anything is cached (test / health-face observation).
    pub fn is_empty(&self) -> bool {
        !self.roots_ready && !self.all_ready && self.per_root.is_empty()
    }
}

/// The prefix filter over a pre-sorted universe. `universe` must already be in
/// `rootName -> symbolName -> line` order, which is what makes the output of a
/// filtered scan identical to the output of filter-then-sort: the filter is
/// order-preserving and the input order is the required output order.
pub fn filter_by_prefix(universe: &[WorkspaceSymbolHit], needle: &str) -> Vec<WorkspaceSymbolHit> {
    if needle.is_empty() {
        return universe.to_vec();
    }
    universe
        .iter()
        .filter(|hit| hit.symbol_name.to_lowercase().starts_with(needle))
        .cloned()
        .collect()
}

impl WorkspaceSymbolCache {
    /// Answer a prefix query straight from the cached universe, cloning **only the
    /// hits**. This is the hot path: the universe holds tens of thousands of entries
    /// and a typical query matches a handful, so materializing the whole vector just
    /// to filter it was the dominant per-keystroke cost. Returns None when the
    /// universe is not built yet (the caller then rebuilds it).
    pub fn filtered_by_prefix(&self, needle: &str) -> Option<Vec<WorkspaceSymbolHit>> {
        let universe = self.universe()?;
        if needle.is_empty() {
            // The empty prefix is the whole set, so the clone is unavoidable here --
            // but it is the only shape where it is.
            return Some(universe.to_vec());
        }
        Some(
            universe
                .iter()
                .filter(|hit| hit.symbol_name.to_lowercase().starts_with(needle))
                .cloned()
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hit(root: &str, symbol: &str, line: u32) -> WorkspaceSymbolHit {
        WorkspaceSymbolHit {
            symbol_name: symbol.to_string(),
            kind: "property",
            section: None,
            root_name: root.to_string(),
            root_def_file: format!("/p/{root}.def"),
            def_file: format!("/p/{root}.def"),
            line,
        }
    }

    fn fold(root: &str, symbol: &str, inputs: &[&str]) -> RootFoldCache {
        RootFoldCache {
            hits: vec![hit(root, symbol, 1)],
            inputs: inputs.iter().map(|p| p.to_string()).collect(),
        }
    }

    #[test]
    fn a_change_drops_only_the_roots_that_derived_from_it() {
        let mut cache = WorkspaceSymbolCache::default();
        cache.store_root_fold(
            "/p/Avatar.def".into(),
            fold("Avatar", "hp", &["/p/Avatar.def", "/p/ROLE.def"]),
        );
        cache.store_root_fold(
            "/p/Monster.def".into(),
            fold("Monster", "hp", &["/p/Monster.def", "/p/Avatar.def"]),
        );
        cache.store_universe(vec![hit("Avatar", "hp", 1), hit("Monster", "hp", 1)]);

        cache.invalidate_path("/p/ROLE.def", false);
        assert!(cache.root_fold("/p/Avatar.def").is_none());
        // Monster never read ROLE.def, so its derivation survives the edit.
        assert!(cache.root_fold("/p/Monster.def").is_some());
        assert!(cache.universe().is_none(), "the universe is now stale");
        assert_eq!(cache.stats.invalidations, 1);
    }

    #[test]
    fn a_root_set_change_keeps_surviving_root_folds() {
        let mut cache = WorkspaceSymbolCache::default();
        cache.store_roots(vec![("Avatar".into(), "/p/Avatar.def".into())]);
        cache.store_root_fold(
            "/p/Avatar.def".into(),
            fold("Avatar", "hp", &["/p/Avatar.def"]),
        );
        cache.store_universe(vec![hit("Avatar", "hp", 1)]);

        cache.invalidate_path("/p/entities.xml", true);
        assert!(cache.roots().is_none(), "the root set must be re-derived");
        assert!(cache.universe().is_none());
        assert!(
            cache.root_fold("/p/Avatar.def").is_some(),
            "a surviving root's folding closure did not change"
        );
    }

    #[test]
    fn a_root_edit_invalidates_its_own_fold_even_before_it_has_inputs() {
        let mut cache = WorkspaceSymbolCache::default();
        cache.store_root_fold("/p/Avatar.def".into(), fold("Avatar", "hp", &[]));
        cache.invalidate_path("/p/Avatar.def", false);
        assert!(cache.root_fold("/p/Avatar.def").is_none());
    }

    #[test]
    fn clear_drops_everything_and_counts_one_flush() {
        let mut cache = WorkspaceSymbolCache::default();
        cache.store_roots(vec![("Avatar".into(), "/p/Avatar.def".into())]);
        cache.store_universe(vec![hit("Avatar", "hp", 1)]);
        cache.clear();
        assert!(cache.is_empty());
        assert_eq!(cache.stats.flushes, 1);
        // A second clear on an already-empty cache is not a flush.
        cache.clear();
        assert_eq!(cache.stats.flushes, 1);
    }

    #[test]
    fn prefix_filter_is_order_preserving_and_case_folded() {
        let universe = vec![hit("Avatar", "onTalk", 8), hit("Hero", "onHello", 6)];
        let filtered = filter_by_prefix(&universe, "onhe");
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].symbol_name, "onHello");
        // An empty needle is the universe itself, in the same order.
        assert_eq!(filter_by_prefix(&universe, ""), universe);
    }

    /// The hot-path filter answers from the cached universe without materializing it.
    /// None means "not built yet" (the caller rebuilds); a built cache must agree with the
    /// standalone filter on every needle, empty included.
    #[test]
    fn cached_filter_agrees_with_the_standalone_filter() {
        let universe = vec![
            hit("Avatar", "hp", 3),
            hit("Avatar", "onTalk", 8),
            hit("Hero", "onHello", 6),
        ];
        let mut cache = WorkspaceSymbolCache::default();
        assert!(
            cache.filtered_by_prefix("hp").is_none(),
            "an unbuilt universe must report a miss, not an empty answer"
        );
        cache.store_universe(universe.clone());
        for needle in ["", "hp", "on", "ONHE", "zz"] {
            assert_eq!(
                cache.filtered_by_prefix(needle),
                Some(filter_by_prefix(&universe, needle)),
                "cached filter diverges at {needle:?}"
            );
        }
    }
}
