//! VFS-011 parse cache: keep only the latest valid snapshot per document + a negative cache.
//!
//! - `valid`: `DocumentKey → (input fingerprint, parsed artifact Arc<V>)`. **A document keeps only
//!   the latest one** (the new artifact overwrites the old — latest successful AST semantics); a fingerprint mismatch counts as
//!   a miss; a stale value never impersonates a fresh one (ARCH-005).
//! - `negative`: documents that failed parsing record (input fingerprint, reason); the same input is not parsed twice;
//!   any document change changes the fingerprint, auto-invalidating the negative cache.
//! - Invalidation entries align with VFS-012: `invalidate` (delete/rename), `invalidate_root``
//!   (root switch), `clear`.
//! - CORE-013 base version: **residency budget + second-chance approximate LRU**. `with_budget` takes
//!   a weight cap and a per-entry weight function (unit defined by the caller; kode-parser uses "resident content
//!   owned string bytes" as a lower-bound proxy); over budget, evict by an insertion-order clock sweep: a hit sets
//!   the "recently used" bit, the sweep first clears the bit for one reprieve and evicts only on re-encounter; stale clock keys
//!   left by invalidation are skipped lazily, compacted when proportions drift. Unbounded by default; existing behavior unchanged.
//!
//! Input fingerprint uses FNV-1a (content + length): zero dependencies in the base version; a semantic-level fingerprint (HR-HASH-003)
//! replaces it in a later PR; this module's interface stays unchanged.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

use crate::store::{DocumentKey, RootId};

/// Content fingerprint (FNV-1a 64; length included to guard tail collisions).
pub fn content_fingerprint(text: &str) -> u64 {
    content_fingerprint_bytes(text.as_bytes())
}

/// Byte-face content fingerprint (same algorithm and length mixing as [`content_fingerprint`]; RUST-127
/// persisted-frame corruption detection goes through here; the payload is arbitrary bytes, not UTF-8).
pub fn content_fingerprint_bytes(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash ^ (bytes.len() as u64).rotate_left(32)
}

struct ValidEntry<V> {
    input: u64,
    value: Arc<V>,
    /// CORE-013: recently-used bit (set on a get hit; the eviction sweep clears it first for one reprieve).
    recent: bool,
}

struct NegativeEntry {
    input: u64,
    reason: String,
}

/// Residency budget (weight unit defined by the caller; the CORE-013 base version uses "resident content owned string
/// bytes" as a lower-bound proxy, not a direct RSS measure — measured 2026-11-15 in RUST-129: the def shape gives
/// RSS ≈ byte weight x3; the conversion factor belongs to the caller's configuration).
struct Budget<V> {
    /// Weight cap; when a single entry exceeds it, that entry is evicted right at insert (the budget is never exceeded without bound).
    max_weight: u64,
    weight: Arc<dyn Fn(&V) -> u64 + Send + Sync>,
}

/// Parse cache (V generic: AST/symbol tables/diagnostic sets etc.).
pub struct ParseCache<V> {
    valid: HashMap<DocumentKey, ValidEntry<V>>,
    negative: HashMap<DocumentKey, NegativeEntry>,
    /// CORE-013 residency budget. None = unbounded (existing behavior, zero change).
    budget: Option<Budget<V>>,
    /// Second-chance clock ring: insertion order; stale keys from invalidation are skipped lazily, compacted when proportions drift.
    clock: VecDeque<DocumentKey>,
    /// Total weight of currently valid entries (maintained only on the budget face; always 0 for an unbounded cache).
    weight_total: u64,
    /// Cumulative evicted entry count (CORE-013 budget-face observation).
    evictions: u64,
}

impl<V> std::fmt::Debug for ParseCache<V> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Do not print V (possibly huge); print only the entry counts.
        f.debug_struct("ParseCache")
            .field("valid", &self.valid.len())
            .field("negative", &self.negative.len())
            .finish()
    }
}

impl<V> Default for ParseCache<V> {
    fn default() -> Self {
        ParseCache {
            valid: HashMap::new(),
            negative: HashMap::new(),
            budget: None,
            clock: VecDeque::new(),
            weight_total: 0,
            evictions: 0,
        }
    }
}

impl<V> ParseCache<V> {
    pub fn new() -> ParseCache<V> {
        ParseCache::default()
    }

    /// CORE-013 base version: cache with a residency budget. `weight` gives the per-entry residency weight;
    /// when the total exceeds `max_weight`, evict by second-chance approximate LRU.
    pub fn with_budget(
        max_weight: u64,
        weight: impl Fn(&V) -> u64 + Send + Sync + 'static,
    ) -> ParseCache<V> {
        ParseCache {
            budget: Some(Budget {
                max_weight,
                weight: Arc::new(weight),
            }),
            ..ParseCache::default()
        }
    }

    /// Hit the latest valid snapshot: returned only when the input fingerprint matches; a hit sets the "recently used" bit
    /// (CORE-013: the eviction sweep clears the bit first, granting one reprieve).
    pub fn get(&mut self, key: &DocumentKey, input_fingerprint: u64) -> Option<Arc<V>> {
        let entry = self.valid.get_mut(key)?;
        if entry.input == input_fingerprint {
            entry.recent = true;
            Some(Arc::clone(&entry.value))
        } else {
            None
        }
    }

    /// RUST-125: buffer active notifications (open/edit touch face) — set the "recently used" bit to grant one
    /// eviction reprieve. Zero-op when the entry is invalid (not resident/already evicted). A reprieve, not a hard pin: a hard pin
    /// would form unbounded residency when over budget (defeating the hot/cold layering intent); a valid key is always on the clock ring
    /// (insert/enforce clear bits in a full loop), so setting the bit protects it on the next sweep.
    pub fn mark_recent(&mut self, key: &DocumentKey) {
        if let Some(entry) = self.valid.get_mut(key) {
            entry.recent = true;
        }
    }

    /// Record one successful parse: overwrite the same document's old value (keep only the latest valid snapshot); on the budget face,
    /// exceeding the cap evicts by approximate LRU.
    pub fn insert(&mut self, key: DocumentKey, input_fingerprint: u64, value: V) {
        self.negative.remove(&key);
        let (max, weight) = match self.budget.as_ref() {
            Some(budget) => (budget.max_weight, budget.weight.clone()),
            None => (
                u64::MAX,
                Arc::new(|_: &V| 0u64) as Arc<dyn Fn(&V) -> u64 + Send + Sync>,
            ),
        };
        // Replace same key: subtract the old value's weight first, then count the new one.
        if let Some(old) = self.valid.remove(&key) {
            self.weight_total -= weight(&old.value);
        }
        self.weight_total += weight(&value);
        self.valid.insert(
            key.clone(),
            ValidEntry {
                input: input_fingerprint,
                value: Arc::new(value),
                recent: false,
            },
        );
        self.clock.push_back(key);
        self.enforce(max, &*weight);
    }

    /// Negative cache hit: a failure on the same input is not parsed twice.
    pub fn get_negative(&self, key: &DocumentKey, input_fingerprint: u64) -> Option<&str> {
        let entry = self.negative.get(key)?;
        if entry.input == input_fingerprint {
            Some(&entry.reason)
        } else {
            None
        }
    }

    /// Record one parse failure (deduped per input; a successful write clears the negative cache).
    pub fn insert_negative(
        &mut self,
        key: DocumentKey,
        input_fingerprint: u64,
        reason: impl Into<String>,
    ) {
        self.valid.remove(&key);
        self.negative.insert(
            key,
            NegativeEntry {
                input: input_fingerprint,
                reason: reason.into(),
            },
        );
    }

    /// VFS-012: invalidate on delete/rename.
    pub fn invalidate(&mut self, key: &DocumentKey) {
        if let Some(old) = self.valid.remove(key) {
            self.subtract_weight(&old.value);
        }
        self.negative.remove(key);
    }

    /// Invalidate on root switch (VFS-013).
    pub fn invalidate_root(&mut self, root: RootId) {
        self.valid.retain(|key, _| key.root != root);
        self.negative.retain(|key, _| key.root != root);
        self.reset_weight_total();
    }

    pub fn clear(&mut self) {
        self.valid.clear();
        self.negative.clear();
        self.clock.clear();
        self.weight_total = 0;
    }

    /// Total weight of currently valid entries (meaningful only on the budget face; always 0 for an unbounded cache).
    pub fn resident_weight(&self) -> u64 {
        self.weight_total
    }

    /// Cumulative evicted entry count (CORE-013 budget-face observation).
    pub fn evictions(&self) -> u64 {
        self.evictions
    }

    /// Residency budget cap (unbounded cache = None; for the assembly observation face, no behavior change).
    pub fn budget_bytes(&self) -> Option<u64> {
        self.budget.as_ref().map(|b| b.max_weight)
    }

    pub fn valid_len(&self) -> usize {
        self.valid.len()
    }

    /// Whether the entry is validly resident (pure observation, **does not set the recent bit** — a get hit would set it and extend the reprieve,
    /// so eviction-behavior assertions must go through here).
    pub fn contains(&self, key: &DocumentKey) -> bool {
        self.valid.contains_key(key)
    }

    pub fn negative_len(&self) -> usize {
        self.negative.len()
    }

    /// RUST-133: full negative-cache enumeration (record source for the index-gap partial face) — sorted by
    /// (root, path) lexicographic order; HashMap iteration order is unstable, so output is sorted and reason is copied.
    pub fn negative_entries(&self) -> Vec<(DocumentKey, String)> {
        let mut entries: Vec<(DocumentKey, String)> = self
            .negative
            .iter()
            .map(|(key, entry)| (key.clone(), entry.reason.clone()))
            .collect();
        entries
            .sort_by(|a, b| (a.0.root.0, a.0.uri.as_path()).cmp(&(b.0.root.0, b.0.uri.as_path())));
        entries
    }

    /// Over-budget eviction: second-chance clock sweep; recent entries get their bit cleared for one reprieve and are evicted only on re-encounter;
    /// stale keys on the clock ring (entry already invalidated) are skipped lazily, compacted when proportions drift.
    ///
    /// Termination: each round either evicts (a recent entry with a cleared bit is necessarily evicted on re-encounter) or pops a stale key;
    /// an entry that alone exceeds the limit is eventually evicted (the budget is never exceeded without bound). Extreme degradation (clock exhausted
    /// with no victim = an implementation invariant is broken) clears residency as a conservative fallback, never hangs.
    fn enforce(&mut self, max: u64, weight: &(dyn Fn(&V) -> u64 + Send + Sync)) {
        while self.weight_total > max {
            let mut victim = None;
            while let Some(key) = self.clock.pop_front() {
                match self.valid.get_mut(&key) {
                    // entry already removed by invalidation → stale key, keep sweeping.
                    None => continue,
                    Some(entry) => {
                        if entry.recent {
                            entry.recent = false;
                            self.clock.push_back(key);
                        } else {
                            victim = Some(key);
                            break;
                        }
                    }
                }
            }
            let Some(key) = victim else {
                let drained = self.valid.len();
                self.valid.clear();
                self.clock.clear();
                self.weight_total = 0;
                self.evictions += drained as u64;
                return;
            };
            if let Some(entry) = self.valid.remove(&key) {
                self.weight_total -= weight(&entry.value);
                self.evictions += 1;
            }
        }
        if self.clock.len() > self.valid.len() * 2 + 64 {
            self.clock.retain(|key| self.valid.contains_key(key));
        }
    }

    /// Subtract a single entry's weight (budget face only).
    fn subtract_weight(&mut self, value: &Arc<V>) {
        if let Some(budget) = self.budget.as_ref() {
            let weight = budget.weight.clone();
            self.weight_total -= weight(value);
        }
    }

    /// Recompute the weight total after a bulk invalidation (root switch).
    fn reset_weight_total(&mut self) {
        let Some(budget) = self.budget.as_ref() else {
            self.weight_total = 0;
            return;
        };
        let weight = budget.weight.clone();
        self.weight_total = self.valid.values().map(|entry| weight(&entry.value)).sum();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::uri::CanonicalUri;

    fn key(root: u32, path: &str) -> DocumentKey {
        DocumentKey::new(RootId(root), CanonicalUri::from_path(path))
    }

    #[test]
    fn keeps_only_latest_valid_snapshot() {
        let mut cache: ParseCache<String> = ParseCache::new();
        let k = key(1, "/w/a.def");
        let fp1 = content_fingerprint("v1");
        cache.insert(k.clone(), fp1, "ast-v1".into());
        assert_eq!(cache.get(&k, fp1).unwrap().as_str(), "ast-v1");
        // a new parse overwrites the old value: the old fingerprint misses immediately.
        let fp2 = content_fingerprint("v2");
        cache.insert(k.clone(), fp2, "ast-v2".into());
        assert!(cache.get(&k, fp1).is_none());
        assert_eq!(cache.get(&k, fp2).unwrap().as_str(), "ast-v2");
        assert_eq!(cache.valid_len(), 1);
    }

    #[test]
    fn negative_cache_hits_same_input_only() {
        let mut cache: ParseCache<String> = ParseCache::new();
        let k = key(1, "/w/broken.def");
        let fp = content_fingerprint("<Entity>");
        cache.insert_negative(k.clone(), fp, "unterminated tag");
        assert_eq!(cache.get_negative(&k, fp), Some("unterminated tag"));
        // any content change auto-invalidates the negative cache.
        assert!(cache
            .get_negative(&k, content_fingerprint("<Entity/>"))
            .is_none());
        // a successful parse clears the negative cache.
        cache.insert(k.clone(), fp, "ast".into());
        assert_eq!(cache.negative_len(), 0);
    }

    #[test]
    fn negative_entries_sorted_and_reason_copied() {
        // RUST-133: HashMap iteration order is unstable → enumeration must sort by (root, path) lexicographic order;
        // reason is a copy, not a borrow (the consumer takes the Vec while the cache stays mutable).
        let mut cache: ParseCache<String> = ParseCache::new();
        cache.insert_negative(key(2, "/w/zz.def"), 1, "root-2");
        cache.insert_negative(key(1, "/w/aa.def"), 2, "root-1-aa");
        cache.insert_negative(key(1, "/w/mm.def"), 3, "root-1-mm");
        let entries = cache.negative_entries();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].1, "root-1-aa");
        assert_eq!(entries[1].1, "root-1-mm");
        assert_eq!(entries[2].1, "root-2");
        assert_eq!(entries[0].0.uri.as_path(), "/w/aa.def");
        // after a successful write clears the negative cache, the enumeration shrinks in step.
        cache.insert(key(1, "/w/aa.def"), 2, "ast".into());
        assert_eq!(cache.negative_entries().len(), 2);
    }

    #[test]
    fn invalidate_and_invalidate_root() {
        let mut cache: ParseCache<String> = ParseCache::new();
        let a = key(1, "/w/a.def");
        let b = key(2, "/w/b.def");
        cache.insert(a.clone(), 1, "x".into());
        cache.insert(b.clone(), 1, "y".into());
        cache.invalidate(&a);
        assert!(cache.get(&a, 1).is_none());
        assert!(cache.get(&b, 1).is_some());
        cache.invalidate_root(RootId(2));
        assert!(cache.get(&b, 1).is_none());
    }

    #[test]
    fn fingerprint_is_stable_and_length_sensitive() {
        assert_eq!(content_fingerprint("abc"), content_fingerprint("abc"));
        assert_ne!(content_fingerprint("abc"), content_fingerprint("abd"));
        assert_ne!(content_fingerprint("ab"), content_fingerprint("abc"));
    }

    #[test]
    fn debug_fmt_shows_entry_counts_not_values() {
        // Debug does not print V (possibly huge), only the valid/negative entry counts.
        let mut cache: ParseCache<String> = ParseCache::new();
        assert_eq!(format!("{cache:?}"), "ParseCache { valid: 0, negative: 0 }");
        let k = key(1, "/w/a.def");
        cache.insert(k.clone(), content_fingerprint("v"), "big-ast".into());
        cache.insert_negative(key(2, "/w/b.def"), content_fingerprint("bad"), "syntax");
        let dbg = format!("{cache:?}");
        assert!(dbg.contains("valid: 1"), "{dbg}");
        assert!(dbg.contains("negative: 1"), "{dbg}");
        assert!(!dbg.contains("big-ast"), "V 不得泄漏进 Debug");
    }

    #[test]
    fn clear_empties_both_valid_and_negative() {
        let mut cache: ParseCache<String> = ParseCache::new();
        let k = key(1, "/w/a.def");
        cache.insert(k.clone(), content_fingerprint("v"), "ast".into());
        cache.insert_negative(key(2, "/w/b.def"), content_fingerprint("bad"), "syntax");
        assert_eq!(cache.valid_len(), 1);
        assert_eq!(cache.negative_len(), 1);
        cache.clear();
        assert_eq!(cache.valid_len(), 0);
        assert_eq!(cache.negative_len(), 0);
        assert!(cache.get(&k, content_fingerprint("v")).is_none());
    }

    // ---- CORE-013 budget face ----

    // &String here is required by the type: ParseCache::with_budget's weight contract is Fn(&V),
    // and with V=String the signature must match exactly (&str cannot even take the generic slot).
    #[allow(clippy::ptr_arg)]
    fn len_weight(value: &String) -> u64 {
        value.len() as u64
    }

    #[test]
    fn budget_evicts_least_recently_used() {
        let mut cache: ParseCache<String> = ParseCache::with_budget(20, len_weight);
        let a = key(1, "/w/a.def");
        let b = key(2, "/w/b.def");
        let c = key(3, "/w/c.def");
        cache.insert(a.clone(), 1, "0123456789".into());
        cache.insert(b.clone(), 1, "9876543210".into());
        assert_eq!(cache.resident_weight(), 20);
        // hit A: second-chance protection.
        assert_eq!(cache.get(&a, 1).unwrap().as_str(), "0123456789");
        cache.insert(c.clone(), 1, "abcdefghij".into());
        // B (least recently used) is evicted; A gets a reprieve from the recent hit.
        assert!(cache.get(&a, 1).is_some(), "近期命中条目必须被保护");
        assert!(cache.get(&b, 1).is_none(), "最久未用条目必须被驱逐");
        assert_eq!(cache.evictions(), 1);
        assert_eq!(cache.resident_weight(), 20);
    }

    #[test]
    fn mark_recent_grants_one_round_reprieve() {
        let mut cache: ParseCache<String> = ParseCache::with_budget(20, len_weight);
        let a = key(1, "/w/a.def");
        let b = key(2, "/w/b.def");
        cache.insert(a.clone(), 1, "0123456789".into());
        cache.insert(b.clone(), 1, "9876543210".into());
        // RUST-125: open event touch (no fingerprint get, pure mark_recent).
        cache.mark_recent(&a);
        cache.insert(key(3, "/w/c.def"), 1, "abcdefghij".into());
        // b (untouched) is evicted; a survives on the mark_recent reprieve (contains is pure observation,
        // a get hit would set the bit and pollute the assertion).
        assert!(cache.contains(&a), "mark_recent 必须缓刑一轮");
        assert!(!cache.contains(&b), "未触达条目先被驱逐");
        // The reprieve window is finite: after its bit is cleared a moves to the ring tail; later over-budget rounds evict the ring head first (c),
        // and sustained over-budget eventually reaches a — a long-untouched open file gives way in the end, no fabricated hard pin
        // (second-chance clock approximate-LRU semantics; victim order = ring order, not strict LRU order).
        cache.insert(key(4, "/w/d.def"), 1, "klmnopqrst".into());
        assert!(!cache.contains(&key(3, "/w/c.def")), "环头未触达条目先逐");
        cache.insert(key(5, "/w/e.def"), 1, "uvwxyz0123".into());
        assert!(!cache.contains(&a), "持续超限最终逐出缓刑条目");
    }

    #[test]
    fn mark_recent_unknown_key_is_noop() {
        let mut cache: ParseCache<String> = ParseCache::with_budget(20, len_weight);
        cache.mark_recent(&key(9, "/w/ghost.def"));
        assert_eq!(cache.valid_len(), 0);
        assert_eq!(cache.evictions(), 0);
    }

    #[test]
    fn budget_single_entry_over_limit_is_evicted_immediately() {
        let mut cache: ParseCache<String> = ParseCache::with_budget(5, len_weight);
        let k = key(1, "/w/huge.def");
        cache.insert(k.clone(), 1, "0123456789".into());
        // a single entry alone exceeds the budget: evicted at insert, the budget is never exceeded without bound (termination guard).
        assert!(cache.get(&k, 1).is_none());
        assert_eq!(cache.valid_len(), 0);
        assert_eq!(cache.resident_weight(), 0);
        assert_eq!(cache.evictions(), 1);
    }

    #[test]
    fn fingerprint_mismatch_does_not_mark_recent() {
        let mut cache: ParseCache<String> = ParseCache::with_budget(20, len_weight);
        let a = key(1, "/w/a.def");
        let b = key(2, "/w/b.def");
        let c = key(3, "/w/c.def");
        cache.insert(a.clone(), 1, "0123456789".into());
        cache.insert(b.clone(), 1, "9876543210".into());
        // a fingerprint-mismatch "miss" must not set the recent bit: stale entries get no reprieve.
        assert!(cache.get(&a, 42).is_none());
        cache.insert(c.clone(), 1, "abcdefghij".into());
        assert!(cache.get(&a, 1).is_none(), "过期命中不得保护条目");
        assert!(cache.get(&b, 1).is_some());
    }

    #[test]
    fn replace_same_key_updates_weight() {
        let mut cache: ParseCache<String> = ParseCache::with_budget(15, len_weight);
        let a = key(1, "/w/a.def");
        let b = key(2, "/w/b.def");
        cache.insert(a.clone(), 1, "0123456789".into());
        cache.insert(a.clone(), 2, "01234567".into());
        assert_eq!(cache.resident_weight(), 8, "替换同键必须重算权重");
        assert_eq!(cache.get(&a, 2).unwrap().as_str(), "01234567");
        cache.insert(b.clone(), 1, "9876543210".into());
        // 8+10=18 > 15: evict A (its recent bit was set at get; the bit is cleared first for a reprieve,
        // and after sweeping B the clock ring loops back to A and evicts — converges within two rounds).
        assert!(cache.get(&b, 1).is_some());
        assert!(cache.get(&a, 2).is_none(), "超限后必须驱逐到预算内");
        assert!(cache.resident_weight() <= 15);
    }

    #[test]
    fn invalidate_adjusts_budget_weight() {
        let mut cache: ParseCache<String> = ParseCache::with_budget(20, len_weight);
        let a = key(1, "/w/a.def");
        let b = key(2, "/w/b.def");
        let c = key(3, "/w/c.def");
        cache.insert(a.clone(), 1, "0123456789".into());
        cache.insert(b.clone(), 1, "9876543210".into());
        cache.invalidate(&a);
        assert_eq!(cache.resident_weight(), 10, "失效必须同步扣权重");
        cache.insert(c.clone(), 1, "abcdefghij".into());
        // 10+10=20 is exactly within budget: no wrongful eviction.
        assert_eq!(cache.evictions(), 0);
        assert!(cache.get(&b, 1).is_some());
        assert!(cache.get(&c, 1).is_some());
    }

    #[test]
    fn invalidate_root_recomputes_budget_weight() {
        let mut cache: ParseCache<String> = ParseCache::with_budget(20, len_weight);
        let a = key(1, "/w/a.def");
        let b = key(2, "/w/b.def");
        let c = key(3, "/w/c.def");
        cache.insert(a.clone(), 1, "0123456789".into());
        cache.insert(b.clone(), 2, "9876543210".into());
        cache.invalidate_root(RootId(1));
        assert_eq!(cache.resident_weight(), 10, "根切换必须重算权重合计");
        cache.insert(c.clone(), 3, "abcdefghij".into());
        assert_eq!(cache.evictions(), 0);
        assert!(cache.get(&b, 2).is_some());
    }

    #[test]
    fn unbounded_default_never_evicts() {
        let mut cache: ParseCache<String> = ParseCache::new();
        for i in 0..64 {
            cache.insert(key((i % 8) as u32, "/w/x.def"), i as u64, "some-ast".into());
        }
        assert_eq!(cache.evictions(), 0);
        assert_eq!(cache.resident_weight(), 0, "无界缓存不追踪权重");
        assert_eq!(cache.valid_len(), 8);
    }

    #[test]
    fn budget_keeps_lookup_correct_under_pressure() {
        // eviction loses only the cache, not correctness: re-inserting rebuilds it.
        let mut cache: ParseCache<String> = ParseCache::with_budget(12, len_weight);
        let a = key(1, "/w/a.def");
        let b = key(2, "/w/b.def");
        let fp = content_fingerprint("v");
        cache.insert(a.clone(), fp, "0123456789".into());
        cache.insert(b.clone(), fp, "9876543210".into());
        assert!(cache.get(&a, fp).is_none(), "A 被驱逐");
        cache.insert(a.clone(), fp, "0123456789".into());
        assert_eq!(
            cache.get(&a, fp).unwrap().as_str(),
            "0123456789",
            "重插即恢复"
        );
    }

    #[test]
    fn budget_bytes_face() {
        // bounded=Some (pass-through), default unbounded=None: same rule as the dep-layer accessor.
        assert_eq!(
            ParseCache::<String>::with_budget(20, len_weight).budget_bytes(),
            Some(20)
        );
        assert_eq!(ParseCache::<String>::new().budget_bytes(), None);
    }

    #[test]
    fn stale_clock_key_is_skipped_in_eviction_scan() {
        let mut cache: ParseCache<String> = ParseCache::with_budget(20, len_weight);
        let fp = content_fingerprint("v");
        let a = key(1, "/w/a.def");
        cache.insert(a.clone(), fp, "0123456789".into());
        // invalidation deletes only valid, stale keys linger in the clock → the sweep takes the skip arm when it pops them
        cache.invalidate(&a);
        cache.insert(key(1, "/w/b.def"), fp, "x".repeat(25));
        assert_eq!(cache.valid_len(), 0, "超限条目被驱逐");
        assert_eq!(cache.evictions(), 1);
    }

    #[test]
    fn clock_compacts_after_stale_key_flood() {
        let mut cache: ParseCache<String> = ParseCache::with_budget(100, len_weight);
        let fp = content_fingerprint("v");
        for i in 0..70 {
            let k = key(1, &format!("/w/f{i}.def"));
            cache.insert(k.clone(), fp, "x".into());
            cache.invalidate(&k);
        }
        // clock 71 keys vs valid 1: 71 > 1*2+64 → proportional compaction; no eviction when within budget
        cache.insert(key(1, "/w/keep.def"), fp, "y".into());
        assert_eq!(cache.valid_len(), 1);
        assert_eq!(cache.evictions(), 0, "未超预算不得驱逐");
    }
}
