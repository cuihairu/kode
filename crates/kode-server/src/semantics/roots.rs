//! KSEM-ROOTS (RUST-111, the old SEM-009) multi-root same-name resolution (a pure library face, no RPC/
//! no TS consumer).
//!
//! The engine truth source: KBEngine loads exactly **one** assets root per process; the engine never merges multi-roots;
//! the multi-root search order is an **IDE convention** (VS Code multi-root workspace folder order), supplied explicitly
//! by the consumer via `add_root` — this module only resolves in order and produces ambiguity facts, never stating
//! that order as engine semantics**. Name spaces are isolated by [`NameKind`]'s three classes: a same-named entity
//! (root-a) and a same-named type (root-b) never ambiguity each other.
//!
//! The resolution semantics: `resolve` always takes the **highest-priority root**'s hit as winner by the explicit
//! priority order; the remaining hits = `shadowed` (ambiguity facts, for consumers to raise diagnostics; resolution itself stays
//! deterministic — "ambiguous" never changes the winner). `ambiguities()` enumerates every (kind,name) hit by
//! >=2 roots; single hits/nameless entries produce no facts.
//!
//! Boundary: same-root duplicate-definition detection belongs to RUST-112 (a separate face) — this module stores by
//! the (root, kind, name) unique key; re-feeding the same key = replace (file-update semantics), never doing
//! same-root duplicate detection. Multi-root's RUST-105/RUST-110 faces keep their first-come-first-registered
//! behavior unchanged; consumers should resolve the winner through this face before feeding those faces.

use std::collections::BTreeMap;

/// The name-space classes (entity/component/type; same names across classes never ambiguity each other).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum NameKind {
    Entity,
    Component,
    Type,
}

impl NameKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            NameKind::Entity => "entity",
            NameKind::Component => "component",
            NameKind::Type => "type",
        }
    }
}

/// One name registration inside a single root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootEntry {
    pub root: String,
    pub kind: NameKind,
    pub name: String,
    /// The declaring file (a root-relative or absolute path, the consumer's criteria verbatim).
    pub file: String,
    /// The declaring line (the source criteria verbatim; no line position, e.g. an entity name from the file name's body = `None`).
    pub line: Option<usize>,
}

/// The explicit-priority multi-root name registry. Root order = `add_root`'s supply order (0 highest);
/// re-adding the same root = moved to the queue's tail (a reordering signal). The name tables' iteration order =
/// BTreeMap key order, deterministic.
#[derive(Debug, Default)]
pub struct MultiRootRegistry {
    roots: Vec<String>,
    entries: BTreeMap<(NameKind, String), Vec<RootEntry>>,
}

/// The per-kind resolution result: winner = the highest-priority root's hit (missing = `None`, nothing found);
/// shadowed = the remaining hits (ambiguity facts).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NameResolution {
    pub winner: Option<RootEntry>,
    pub shadowed: Vec<RootEntry>,
}

/// A cross-root same-name ambiguity fact (>=2 root hits; winner = the explicit order's highest priority, never
/// changed by "ambiguous" — resolution determinism).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AmbiguityFact {
    pub kind: NameKind,
    pub name: String,
    pub winner: RootEntry,
    pub shadowed: Vec<RootEntry>,
}

impl MultiRootRegistry {
    /// Registers a root (explicit priority order; re-adding a same-named root = moved to the queue's tail, the consumer's reorder).
    pub fn add_root(&mut self, root: &str) {
        self.roots.retain(|r| r != root);
        self.roots.push(root.to_string());
    }

    /// Registers a name (the (root, kind, name) unique key; re-feeding the same key = replace). A root never
    /// `add_root`ed is accepted too (a root outside the explicit order = lowest priority, landed at the bottom by arrival order).
    pub fn register(
        &mut self,
        root: &str,
        kind: NameKind,
        name: &str,
        file: &str,
        line: Option<usize>,
    ) {
        if !self.roots.iter().any(|r| r == root) {
            self.roots.push(root.to_string());
        }
        let bucket = self.entries.entry((kind, name.to_string())).or_default();
        let entry = RootEntry {
            root: root.to_string(),
            kind,
            name: name.to_string(),
            file: file.to_string(),
            line,
        };
        match bucket.iter_mut().find(|e| e.root == root) {
            Some(slot) => *slot = entry,
            None => bucket.push(entry),
        }
    }

    fn priority(&self, root: &str) -> usize {
        self.roots
            .iter()
            .position(|r| r == root)
            .unwrap_or(usize::MAX)
    }

    /// Per-kind resolution: takes the highest-priority root's hit by the explicit order; the rest enter `shadowed`.
    pub fn resolve(&self, kind: NameKind, name: &str) -> NameResolution {
        let mut hits: Vec<&RootEntry> = self
            .entries
            .get(&(kind, name.to_string()))
            .map(|b| b.iter().collect())
            .unwrap_or_default();
        hits.sort_by_key(|e| self.priority(&e.root));
        match hits.split_first() {
            None => NameResolution {
                winner: None,
                shadowed: Vec::new(),
            },
            Some((first, rest)) => NameResolution {
                winner: Some((*first).clone()),
                shadowed: rest.iter().map(|e| (*e).clone()).collect(),
            },
        }
    }

    /// The ambiguity fact enumeration (every (kind,name) with >=2 root hits; BTreeMap key order, deterministic).
    pub fn ambiguities(&self) -> Vec<AmbiguityFact> {
        self.entries
            .iter()
            .filter(|(_, b)| b.len() > 1)
            .map(|((kind, name), _)| {
                let r = self.resolve(*kind, name);
                AmbiguityFact {
                    kind: *kind,
                    name: name.clone(),
                    winner: r.winner.expect("len>1 必有 winner"),
                    shadowed: r.shadowed,
                }
            })
            .collect()
    }

    /// The explicit root order (0 highest; read-only).
    pub fn root_order(&self) -> &[String] {
        &self.roots
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_order_wins_and_shadowed_recorded() {
        let mut reg = MultiRootRegistry::default();
        reg.add_root("root-a");
        reg.add_root("root-b");
        reg.register(
            "root-b",
            NameKind::Entity,
            "Avatar",
            "b/Avatar.def",
            Some(1),
        );
        reg.register(
            "root-a",
            NameKind::Entity,
            "Avatar",
            "a/Avatar.def",
            Some(3),
        );
        let r = reg.resolve(NameKind::Entity, "Avatar");
        let w = r.winner.expect("命中");
        assert_eq!(w.root, "root-a", "显式序最高优先胜,与喂入序无关");
        assert_eq!(w.line, Some(3));
        assert_eq!(r.shadowed.len(), 1);
        assert_eq!(r.shadowed[0].root, "root-b");
    }

    #[test]
    fn reorder_via_add_root_flips_winner_deterministically() {
        let mut reg = MultiRootRegistry::default();
        reg.add_root("root-a");
        reg.add_root("root-b");
        reg.register("root-a", NameKind::Type, "ITEM_ID", "a/types.xml", None);
        reg.register("root-b", NameKind::Type, "ITEM_ID", "b/types.xml", None);
        assert_eq!(
            reg.resolve(NameKind::Type, "ITEM_ID")
                .winner
                .as_ref()
                .unwrap()
                .root,
            "root-a"
        );
        reg.add_root("root-a"); // re-add = moved to the queue's tail (a reordering signal)
        assert_eq!(reg.root_order(), ["root-b", "root-a"]);
        assert_eq!(
            reg.resolve(NameKind::Type, "ITEM_ID")
                .winner
                .as_ref()
                .unwrap()
                .root,
            "root-b"
        );
    }

    #[test]
    fn kinds_are_isolated_namespaces() {
        let mut reg = MultiRootRegistry::default();
        reg.add_root("root-a");
        reg.add_root("root-b");
        reg.register("root-a", NameKind::Entity, "Item", "a/Item.def", Some(1));
        reg.register("root-b", NameKind::Type, "Item", "b/types.xml", None);
        let e = reg.resolve(NameKind::Entity, "Item");
        assert_eq!(e.winner.as_ref().unwrap().root, "root-a");
        assert!(e.shadowed.is_empty(), "跨类别同名不互歧义");
        let t = reg.resolve(NameKind::Type, "Item");
        assert_eq!(t.winner.as_ref().unwrap().root, "root-b");
        assert!(t.shadowed.is_empty());
        assert!(reg.ambiguities().is_empty());
    }

    #[test]
    fn unknown_name_resolves_to_none_without_facts() {
        let reg = MultiRootRegistry::default();
        let r = reg.resolve(NameKind::Entity, "Ghost");
        assert!(r.winner.is_none());
        assert!(r.shadowed.is_empty());
        assert!(reg.ambiguities().is_empty());
    }

    #[test]
    fn ambiguities_enumerate_all_multi_root_hits() {
        let mut reg = MultiRootRegistry::default();
        reg.add_root("root-a");
        reg.add_root("root-b");
        reg.add_root("root-c");
        reg.register("root-a", NameKind::Component, "Bag", "a/Bag.def", Some(2));
        reg.register("root-c", NameKind::Component, "Bag", "c/Bag.def", None);
        reg.register("root-b", NameKind::Component, "Bag", "b/Bag.def", Some(7));
        reg.register("root-a", NameKind::Entity, "Solo", "a/Solo.def", None);
        let facts = reg.ambiguities();
        assert_eq!(facts.len(), 1, "单命中(Solo)不产事实");
        let f = &facts[0];
        assert_eq!(f.kind, NameKind::Component);
        assert_eq!(f.name, "Bag");
        assert_eq!(f.winner.root, "root-a");
        // shadowed = the explicit order's runners-up (root-b before root-c)
        let roots: Vec<&str> = f.shadowed.iter().map(|e| e.root.as_str()).collect();
        assert_eq!(roots, ["root-b", "root-c"]);
        assert_eq!(f.shadowed[0].line, Some(7));
    }

    #[test]
    fn same_key_refeed_replaces_within_root() {
        let mut reg = MultiRootRegistry::default();
        reg.add_root("root-a");
        reg.register(
            "root-a",
            NameKind::Entity,
            "Avatar",
            "a/old/Avatar.def",
            Some(9),
        );
        reg.register(
            "root-a",
            NameKind::Entity,
            "Avatar",
            "a/new/Avatar.def",
            Some(4),
        );
        let r = reg.resolve(NameKind::Entity, "Avatar");
        assert_eq!(
            r.winner.as_ref().unwrap().file,
            "a/new/Avatar.def",
            "同键重喂=替换"
        );
        assert!(r.shadowed.is_empty(), "同 root 不产歧义(RUST-112 另面)");
    }

    #[test]
    fn unregistered_root_lands_lowest_priority() {
        let mut reg = MultiRootRegistry::default();
        reg.add_root("root-a");
        reg.register("root-a", NameKind::Type, "T", "a/types.xml", None);
        reg.register("late-root", NameKind::Type, "T", "x/types.xml", None);
        let r = reg.resolve(NameKind::Type, "T");
        assert_eq!(
            r.winner.as_ref().unwrap().root,
            "root-a",
            "显式序内 root 胜过序外"
        );
        assert_eq!(r.shadowed[0].root, "late-root");
    }
}
