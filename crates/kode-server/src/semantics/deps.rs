//! BAS-09 incremental dependency edges.
//!
//! Records **producer -> consumers reverse dependencies**: the producer is a definition/type/Python/config
//! file, the consumer is a file referencing it. On a producer change [`DependencyGraph::invalidate`]
//! returns only **related items** (direct consumers; cascades go through [`invalidate_closure`]'s bounded BFS),
//! so a single-file change never triggers a repo-wide resweep.
//!
//! The producer classification comes from [`producer_kind`] by URI extension (def/types definitions,
//! xml/yaml/json configs, py Python; everything else None = not a producer) — the classification is a
//! call-site fact; the graph itself stores only inter-document edges and never re-encodes classification.
//!
//! Symmetric cleanup on document deletion: removing a consumer also removes its in-edges, removing a producer also removes its out-edges
//! ([`remove`]), preventing dangling keys from leaving stale invalidation false positives.

use std::collections::{BTreeSet, HashMap};

use kode_vfs::store::DocumentKey;

/// The producer kind (classified by URI extension; otherwise None).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProducerKind {
    /// `.def` entity definitions.
    Def,
    /// `.types` type definitions.
    Types,
    /// Config files (`.xml`/`.yaml`/`.yml`/`.json`; the KBEngine resource config convention).
    Config,
    /// `.py` Python source.
    Python,
}

/// Classifies the producer by URI extension (a call-site fact; the graph never re-encodes it).
pub fn producer_kind(key: &DocumentKey) -> Option<ProducerKind> {
    let b = key.uri.basename();
    match b.rsplit_once('.') {
        Some((_, "def")) => Some(ProducerKind::Def),
        Some((_, "types")) => Some(ProducerKind::Types),
        Some((_, "xml")) | Some((_, "yaml")) | Some((_, "yml")) | Some((_, "json")) => {
            Some(ProducerKind::Config)
        }
        Some((_, "py")) => Some(ProducerKind::Python),
        _ => None,
    }
}

/// The incremental dependency graph (producer -> consumers reverse dependency).
///
/// Invariants:
/// - every edge is recorded both ways (`reverse`/`forward` complementary), deletion cleans symmetrically;
/// - consumer sets are `BTreeSet` (deterministic order); duplicate undirected edges are idempotent;
/// - [`invalidate`] returns only direct consumers, cascades need an explicit [`invalidate_closure`].
#[derive(Debug, Default)]
pub struct DependencyGraph {
    /// producer -> consumer set (reverse dependency).
    reverse: HashMap<DocumentKey, BTreeSet<DocumentKey>>,
    /// consumer -> producer set (forward dependency; used for symmetric deletion cleanup).
    forward: HashMap<DocumentKey, BTreeSet<DocumentKey>>,
}

impl DependencyGraph {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a producer -> consumer edge (idempotent; re-registering the same edge has no side effects).
    pub fn add_edge(&mut self, producer: &DocumentKey, consumer: &DocumentKey) {
        self.reverse
            .entry(producer.clone())
            .or_default()
            .insert(consumer.clone());
        self.forward
            .entry(consumer.clone())
            .or_default()
            .insert(producer.clone());
    }

    /// The producer's direct consumers (ascending; no consumers -> empty).
    pub fn consumers_of(&self, producer: &DocumentKey) -> Vec<DocumentKey> {
        self.reverse
            .get(producer)
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// The consumer's direct producers (ascending; none -> empty).
    pub fn producers_of(&self, consumer: &DocumentKey) -> Vec<DocumentKey> {
        self.forward
            .get(consumer)
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// The invalidation set for a single-file change: direct consumers (related items; the producer itself excluded).
    pub fn invalidate(&self, producer: &DocumentKey) -> Vec<DocumentKey> {
        self.consumers_of(producer)
    }

    /// Cascading invalidation (bounded BFS): after a producer change, returns the consumer-chain nodes at edge
    /// distance <= `max_hops` (direct consumers = distance 1; `max_hops = 0` -> empty, the producer itself
    /// not counted). Results in discovery order (keys ascending within a layer, deduplicated); cycle-safe (visited set).
    pub fn invalidate_closure(&self, producer: &DocumentKey, max_hops: usize) -> Vec<DocumentKey> {
        let mut out = Vec::new();
        let mut visited: BTreeSet<DocumentKey> = BTreeSet::new();
        let mut frontier: Vec<DocumentKey> = self.consumers_of(producer);
        let mut depth = 1;
        while !frontier.is_empty() && depth <= max_hops {
            let mut next = Vec::new();
            for c in frontier {
                if visited.insert(c.clone()) {
                    out.push(c.clone());
                    next.extend(self.consumers_of(&c));
                }
            }
            frontier = next;
            depth += 1;
        }
        out
    }

    /// Deletes a document: symmetric cleanup (both the consumer and producer roles fully cleared), returns whether edges actually existed.
    pub fn remove(&mut self, doc: &DocumentKey) -> bool {
        let mut touched = false;
        // As producer: clear its out-edges + remove this key from consumers' in-edges.
        if let Some(consumers) = self.reverse.remove(doc) {
            for c in &consumers {
                if let Some(ps) = self.forward.get_mut(c) {
                    ps.remove(doc);
                    if ps.is_empty() {
                        self.forward.remove(c);
                    }
                }
            }
            touched = true;
        }
        // As consumer: clear its in-edges + remove this key from producers' out-edges.
        if let Some(producers) = self.forward.remove(doc) {
            for p in &producers {
                if let Some(cs) = self.reverse.get_mut(p) {
                    cs.remove(doc);
                    if cs.is_empty() {
                        self.reverse.remove(p);
                    }
                }
            }
            touched = true;
        }
        touched
    }

    /// Total edge count (diagnostics).
    pub fn edge_count(&self) -> usize {
        self.reverse.values().map(|s| s.len()).sum()
    }

    pub fn is_empty(&self) -> bool {
        self.reverse.is_empty() && self.forward.is_empty()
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

    #[test]
    fn producer_kind_classifies_by_extension() {
        assert_eq!(
            producer_kind(&key("/defs/Avatar.def")),
            Some(ProducerKind::Def)
        );
        assert_eq!(
            producer_kind(&key("/types/Pos.types")),
            Some(ProducerKind::Types)
        );
        assert_eq!(
            producer_kind(&key("/res/server.xml")),
            Some(ProducerKind::Config)
        );
        assert_eq!(
            producer_kind(&key("/res/game.yml")),
            Some(ProducerKind::Config)
        );
        assert_eq!(
            producer_kind(&key("/res/game.yaml")),
            Some(ProducerKind::Config)
        );
        assert_eq!(
            producer_kind(&key("/res/paths.json")),
            Some(ProducerKind::Config)
        );
        assert_eq!(
            producer_kind(&key("/scripts/avatar.py")),
            Some(ProducerKind::Python)
        );
        assert_eq!(
            producer_kind(&key("/docs/readme.md")),
            None,
            "非 producer 无分类"
        );
    }

    #[test]
    fn add_and_query_reverse_dependency() {
        let mut g = DependencyGraph::new();
        let def = key("/defs/Monster.def");
        let avatar = key("/defs/Avatar.def");
        let py = key("/scripts/avatar.py");
        g.add_edge(&def, &avatar);
        g.add_edge(&def, &py);
        assert_eq!(
            g.consumers_of(&def),
            vec![avatar.clone(), py.clone()],
            "升序消费者"
        );
        assert_eq!(g.producers_of(&avatar), vec![def.clone()]);
        assert_eq!(
            g.invalidate(&def),
            vec![avatar.clone(), py.clone()],
            "单文件变更只失效相关项"
        );
        assert_eq!(
            g.consumers_of(&key("/defs/None.def")),
            Vec::<DocumentKey>::new(),
            "无消费者 → 空"
        );
    }

    #[test]
    fn duplicate_edge_idempotent() {
        let mut g = DependencyGraph::new();
        let p = key("/defs/A.def");
        let c = key("/defs/B.def");
        g.add_edge(&p, &c);
        g.add_edge(&p, &c);
        assert_eq!(g.consumers_of(&p).len(), 1, "同边重复幂等");
        assert_eq!(g.edge_count(), 1);
    }

    #[test]
    fn invalidate_closure_bounded_and_cycle_safe() {
        let mut g = DependencyGraph::new();
        let a = key("/defs/A.def");
        let b = key("/defs/B.def");
        let c = key("/defs/C.def");
        // A->B->C->A cycle.
        g.add_edge(&a, &b);
        g.add_edge(&b, &c);
        g.add_edge(&c, &a);
        // Distance 1: only B (the direct consumer).
        assert_eq!(g.invalidate_closure(&a, 1), vec![b.clone()]);
        // Distance 3: cycle-safe, deduplicated.
        let cl = g.invalidate_closure(&a, 3);
        assert_eq!(cl.len(), 3, "环安全不无限: {cl:?}");
        assert!(cl.contains(&b) && cl.contains(&c) && cl.contains(&a));
    }

    #[test]
    fn invalidate_closure_depth_zero_is_direct() {
        let mut g = DependencyGraph::new();
        let a = key("/defs/A.def");
        let b = key("/defs/B.def");
        let c = key("/defs/C.def");
        g.add_edge(&a, &b);
        g.add_edge(&b, &c);
        assert_eq!(
            g.invalidate_closure(&a, 0),
            Vec::<DocumentKey>::new(),
            "0 = 无(producer 不计)"
        );
        assert_eq!(
            g.invalidate_closure(&a, 1),
            vec![b.clone()],
            "1 = 直接消费者"
        );
        assert_eq!(
            g.invalidate_closure(&a, 2),
            vec![b.clone(), c.clone()],
            "2 = 含二级"
        );
    }

    #[test]
    fn remove_symmetric_cleanup() {
        let mut g = DependencyGraph::new();
        let a = key("/defs/A.def");
        let b = key("/defs/B.def");
        let c = key("/defs/C.def");
        g.add_edge(&a, &b);
        g.add_edge(&b, &c);
        // Deleting the middle consumer b: its in-edge (a->b) and out-edge (b->c) are both cleared.
        assert!(g.remove(&b));
        assert_eq!(
            g.consumers_of(&a),
            Vec::<DocumentKey>::new(),
            "a 的出边随 b 删除清理"
        );
        assert_eq!(
            g.consumers_of(&b),
            Vec::<DocumentKey>::new(),
            "b 的出边清除"
        );
        assert_eq!(
            g.producers_of(&c),
            Vec::<DocumentKey>::new(),
            "c 的入边清除"
        );
        assert!(g.is_empty() || g.edge_count() == 0, "无残留悬空键");
        // Repeated deletion is idempotent.
        assert!(!g.remove(&b));
    }
}
