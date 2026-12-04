//! Incremental reparse registry: zero rebuild when the file is unchanged + a dependency index (book IDX-003 base version / PR-005 requirement).
//!
//! - Reuse kode-vfs's [`kode_vfs::parse_cache::ParseCache`](zero rebuild on fingerprint hit)
//!   together with the FNV-1a content fingerprint (VFS-011), not building a duplicate cache;
//! - After each file is parsed, register its **symbol references** (type references / Parent entity / component type /
//!   interfaces); the reverse index supports "who is affected after changing types.xml/parent def" (dependency index,
//!   the prerequisite for the PR-007 full DAG);
//! - File deletion/rename goes through `invalidate`, cleaning the reverse index along with it.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use kode_vfs::parse_cache::{content_fingerprint, ParseCache};
use kode_vfs::store::{DocumentKey, RootId};
use kode_vfs::uri::CanonicalUri;

use crate::diag::Diagnostic;
use crate::model::{
    parse_alias, parse_def, parse_entities, parse_types, AliasFile, DefFile, EntitiesFile,
    TypesFile,
};

/// Per-file parse result (by file kind).
#[derive(Debug, Clone)]
pub enum ParsedUnit {
    Def(DefFile),
    Entities(EntitiesFile),
    Types(TypesFile),
    Alias(AliasFile),
}

impl ParsedUnit {
    pub fn kind(&self) -> &'static str {
        match self {
            ParsedUnit::Def(_) => "def",
            ParsedUnit::Entities(_) => "entities.xml",
            ParsedUnit::Types(_) => "types.xml",
            ParsedUnit::Alias(_) => "alias.xml",
        }
    }
}

/// The reference set registered for a single file (forward dependency declaration).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RefSet {
    /// Type references (types.xml / alias.xml namespace).
    pub type_refs: BTreeSet<String>,
    /// Parent entity name.
    pub parent_entities: BTreeSet<String>,
    /// Component type name (component def).
    pub component_types: BTreeSet<String>,
    /// The interface def referenced by interfaces.
    pub interface_defs: BTreeSet<String>,
    /// entities.xml: registered entity names (forward registration of entity → def).
    pub registered_entities: BTreeSet<String>,
}

impl RefSet {
    fn names(&self) -> impl Iterator<Item = &String> {
        self.type_refs
            .iter()
            .chain(&self.parent_entities)
            .chain(&self.component_types)
            .chain(&self.interface_defs)
            .chain(&self.registered_entities)
    }
}

/// File kind (determined by the URI suffix; complex engine profile rules follow PR-006).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileKind {
    Def,
    Entities,
    Types,
    Alias,
    Other,
}

pub fn file_kind_of_uri(uri: &CanonicalUri) -> FileKind {
    let path = uri.as_path();
    if path.ends_with(".def") {
        FileKind::Def
    } else if path.ends_with("entities.xml") {
        FileKind::Entities
    } else if path.ends_with("types.xml") {
        FileKind::Types
    } else if path.ends_with("alias.xml") {
        FileKind::Alias
    } else {
        FileKind::Other
    }
}

/// Receipt of a single update (ARCH-004: clearly state what happened, no silence).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateReport {
    /// Whether this update actually reparsed (false = fingerprint hit, zero rebuild).
    pub rebuilt: bool,
    /// Reason when parsing failed (negative cache).
    pub error: Option<String>,
    /// Number of references registered this pass (valid on rebuild; 0 on zero-rebuild).
    pub refs_registered: usize,
}

/// Incremental parse registry.
#[derive(Debug)]
pub struct ParseRegistry {
    cache: ParseCache<ParsedUnit>,
    /// Reverse index: symbol name -> the files referencing it.
    reverse: BTreeMap<String, BTreeSet<DocumentKey>>,
    /// Per-file current reference set (cleaned by delta on invalidation).
    forward: BTreeMap<DocumentKey, RefSet>,
    /// Measured counters (for tests/observation: the basis of zero-rebuild assertions).
    pub stats: RegistryStats,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RegistryStats {
    pub update_calls: u64,
    pub rebuilds: u64,
    pub cache_hits: u64,
    pub negative_hits: u64,
    pub failures: u64,
    /// CORE-013: budget eviction count (observed once the cache budget is enabled).
    pub evictions: u64,
}

impl Default for ParseRegistry {
    fn default() -> Self {
        ParseRegistry {
            cache: ParseCache::new(),
            reverse: BTreeMap::new(),
            forward: BTreeMap::new(),
            stats: RegistryStats::default(),
        }
    }
}

impl ParseRegistry {
    pub fn new() -> ParseRegistry {
        ParseRegistry::default()
    }

    /// CORE-013 base version: registry with a residency budget. Budget unit = resident artifact own-string
    /// bytes (lower-bound proxy, not direct RSS; RUST-129 measured def-form RSS at roughly 3x this weight).
    /// Over budget evicts via second-chance approximated LRU; after eviction an update on the same document rebuilds (losing
    /// the cache does not lose correctness); `new()` stays unbounded, zero change to existing call sites.
    pub fn with_resident_budget(max_bytes: u64) -> ParseRegistry {
        ParseRegistry {
            cache: ParseCache::with_budget(max_bytes, resident_weight_of_unit),
            ..ParseRegistry::default()
        }
    }

    /// Residency budget cap pass-through (unbounded = None; used by the assembly observation surface).
    pub fn resident_budget_bytes(&self) -> Option<u64> {
        self.cache.budget_bytes()
    }

    /// Incremental entry: same (key, fingerprint) returns straight from cache, zero rebuild.
    pub fn update(
        &mut self,
        key: DocumentKey,
        text: &str,
    ) -> (UpdateReport, Option<Arc<ParsedUnit>>) {
        self.stats.update_calls += 1;
        let fingerprint = content_fingerprint(text);
        if let Some(hit) = self.cache.get(&key, fingerprint) {
            self.stats.cache_hits += 1;
            return (
                UpdateReport {
                    rebuilt: false,
                    error: None,
                    refs_registered: 0,
                },
                Some(hit),
            );
        }
        if let Some(reason) = self.cache.get_negative(&key, fingerprint) {
            self.stats.negative_hits += 1;
            return (
                UpdateReport {
                    rebuilt: false,
                    error: Some(reason.to_string()),
                    refs_registered: 0,
                },
                None,
            );
        }

        let kind = file_kind_of_uri(&key.uri);
        let (unit, refs) = match kind {
            FileKind::Def => {
                let def = parse_def(text);
                (
                    ParsedUnit::Def(def.clone()),
                    RefSet {
                        type_refs: def
                            .properties
                            .iter()
                            .flat_map(|p| p.type_refs.iter().cloned())
                            .collect(),
                        parent_entities: def.parent.iter().cloned().collect(),
                        component_types: def
                            .components
                            .iter()
                            .filter_map(|c| c.component_type.clone())
                            .collect(),
                        interface_defs: def.interfaces.iter().cloned().collect(),
                        registered_entities: BTreeSet::new(),
                    },
                )
            }
            FileKind::Entities => {
                let entities = parse_entities(text);
                (
                    ParsedUnit::Entities(entities.clone()),
                    RefSet {
                        registered_entities: entities
                            .entities
                            .iter()
                            .map(|e| e.name.clone())
                            .collect(),
                        ..RefSet::default()
                    },
                )
            }
            FileKind::Types => {
                let types = parse_types(text);
                (
                    ParsedUnit::Types(types.clone()),
                    // types.xml is the type **definer**, not added to the reverse-reference index
                    // (dependents_of(name) semantics = who references this name).
                    RefSet::default(),
                )
            }
            FileKind::Alias => {
                let alias = parse_alias(text);
                (
                    ParsedUnit::Alias(alias.clone()),
                    // alias.xml same as above: a definer.
                    RefSet::default(),
                )
            }
            FileKind::Other => {
                let reason = "非 KBEngine 声明文件(.def/entities.xml/types.xml/alias.xml 之外)";
                self.stats.failures += 1;
                self.cache.insert_negative(key, fingerprint, reason);
                return (
                    UpdateReport {
                        rebuilt: false,
                        error: Some(reason.to_string()),
                        refs_registered: 0,
                    },
                    None,
                );
            }
        };

        // Invalidate old references -> register new references (delta-maintain the reverse index).
        if let Some(old) = self.forward.remove(&key) {
            for name in old.names() {
                if let Some(set) = self.reverse.get_mut(name) {
                    set.remove(&key);
                    if set.is_empty() {
                        self.reverse.remove(name);
                    }
                }
            }
        }
        let count = refs.names().count();
        for name in refs.names().cloned().collect::<Vec<_>>() {
            self.reverse.entry(name).or_default().insert(key.clone());
        }
        self.forward.insert(key.clone(), refs);
        self.cache.insert(key, fingerprint, unit.clone());
        self.stats.rebuilds += 1;
        // CORE-013: budget eviction count mirrored into stats (folded at the end of update, so the next
        // update after an invalidation also carries the evictions out).
        self.stats.evictions = self.cache.evictions();
        (
            UpdateReport {
                rebuilt: true,
                error: None,
                refs_registered: count,
            },
            Some(Arc::new(unit)),
        )
    }

    /// Reverse query: which files reference symbol `name` (type/entity/parent/component/interface).
    pub fn dependents_of(&self, name: &str) -> Vec<DocumentKey> {
        self.reverse
            .get(name)
            .map(|set| set.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn refs_of(&self, key: &DocumentKey) -> Option<&RefSet> {
        self.forward.get(key)
    }

    /// RUST-133: full enumeration of parse-failed files (index-gap partial surface) - negative cache
    /// delegation, ordered lexicographically by (root, path).
    pub fn negative_entries(&self) -> Vec<(DocumentKey, String)> {
        self.cache.negative_entries()
    }

    /// Invalidate on delete/rename (VFS-012 aligned).
    pub fn invalidate(&mut self, key: &DocumentKey) {
        if let Some(old) = self.forward.remove(key) {
            for name in old.names() {
                if let Some(set) = self.reverse.get_mut(name) {
                    set.remove(key);
                    if set.is_empty() {
                        self.reverse.remove(name);
                    }
                }
            }
        }
        self.cache.invalidate(key);
    }

    pub fn clear(&mut self) {
        self.cache.clear();
        self.reverse.clear();
        self.forward.clear();
        self.stats = RegistryStats::default();
    }

    pub fn tracked_files(&self) -> usize {
        self.forward.len()
    }

    /// RUST-125: buffer active notifications (open/edit touch surface) - cache entries get one round of eviction reprieve.
    /// Semantics in [`ParseCache::mark_recent`] (reprieve is not a hard pin: hard pins over budget
    /// would stay resident unboundedly, breaking hot/cold tiering; actively edited files reset the reprieve at high frequency via didChange->update,
    /// and long-untouched open files get evicted once the reprieve lapses = honest cold eviction; requests carry their own text and rebuild).
    pub fn note_buffer_activity(&mut self, key: &DocumentKey) {
        self.cache.mark_recent(key);
    }

    /// RUST-125: parse residency observation (health surface `parseCache` keys share the source; budget surface three counters +
    /// entry count; an unbounded cache has budget=None and resident always 0).
    pub fn parse_cache_stats(&self) -> ParseCacheStats {
        ParseCacheStats {
            budget_bytes: self.cache.budget_bytes(),
            resident_bytes: self.cache.resident_weight(),
            evictions: self.cache.evictions(),
            valid: self.cache.valid_len(),
            negative: self.cache.negative_len(),
        }
    }
}

/// RUST-125: parse residency observation snapshot (health surface `parseCache` keys).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParseCacheStats {
    /// Residency budget cap (byte-weight metric; unbounded cache = None).
    pub budget_bytes: Option<u64>,
    /// Total weight of currently valid entries (always 0 for an unbounded cache, not tracked).
    pub resident_bytes: u64,
    /// Cumulative evicted entry count.
    pub evictions: u64,
    /// Valid (latest snapshot) entry count.
    pub valid: usize,
    /// Negative-cache entry count.
    pub negative: usize,
}

/// CORE-013 budget weight: resident artifact "own string bytes" total + a 64B per-entry structural
/// slack (lower-bound proxy, excluding heap allocation headers and alignment; RUST-129 measured this weight at about 1/3 of RSS,
/// cap conversion is the caller's job). Field-by-field traversal; missing a new field only hurts budget accuracy, not correctness.
fn resident_weight_of_unit(unit: &ParsedUnit) -> u64 {
    fn w(text: &str) -> u64 {
        text.len() as u64
    }
    fn opt(text: &Option<String>) -> u64 {
        text.as_ref().map_or(0, |t| t.len() as u64)
    }
    fn diags(diags: &[Diagnostic]) -> u64 {
        const PER_ENTRY: u64 = 64;
        diags.iter().map(|d| w(&d.message) + PER_ENTRY).sum()
    }
    const PER_ENTRY: u64 = 64;
    match unit {
        ParsedUnit::Def(def) => {
            let mut total = opt(&def.root_tag) + opt(&def.parent) + diags(&def.diagnostics);
            total += def.interfaces.iter().map(|t| w(t)).sum::<u64>();
            for p in &def.properties {
                total += PER_ENTRY
                    + w(&p.name)
                    + opt(&p.type_name)
                    + p.type_refs.iter().map(|t| w(t)).sum::<u64>()
                    + opt(&p.flags_raw)
                    + p.flags.iter().map(|t| w(t)).sum::<u64>()
                    + opt(&p.default_value)
                    + opt(&p.detail_level)
                    + opt(&p.database_length)
                    + opt(&p.identifier)
                    + p.extra_tags.iter().map(|(t, _)| w(t)).sum::<u64>();
            }
            for c in &def.components {
                total += PER_ENTRY + w(&c.name) + opt(&c.component_type);
            }
            for methods in [&def.base_methods, &def.cell_methods, &def.client_methods] {
                for m in methods {
                    total += PER_ENTRY + w(&m.name) + m.args.iter().map(|t| w(t)).sum::<u64>();
                }
            }
            total += def.extra_sections.iter().map(|(t, _)| w(t)).sum::<u64>();
            total
        }
        ParsedUnit::Entities(entities) => {
            let mut total = diags(&entities.diagnostics);
            for e in &entities.entities {
                total += PER_ENTRY
                    + w(&e.name)
                    + e.attributes.iter().map(|(k, v)| w(k) + w(v)).sum::<u64>();
            }
            total
        }
        ParsedUnit::Types(types) => {
            let mut total = diags(&types.diagnostics);
            for t in &types.types {
                total += PER_ENTRY
                    + w(&t.name)
                    + opt(&t.directive)
                    + opt(&t.implemented_by_symbol)
                    + t.field_refs.iter().map(|r| w(r)).sum::<u64>()
                    + opt(&t.element_ref);
            }
            total
        }
        ParsedUnit::Alias(alias) => {
            let mut total = diags(&alias.diagnostics);
            for a in &alias.aliases {
                total += PER_ENTRY + w(&a.name) + w(&a.alias_type);
            }
            for (name, attrs) in &alias.attribute_aliases {
                total += PER_ENTRY + w(name) + attrs.iter().map(|(k, v)| w(k) + w(v)).sum::<u64>();
            }
            total
        }
    }
}

/// Convenience constructor for DocumentKey (tests/examples; production keys come from the server layer).
pub fn key_for(root: RootId, uri: &str) -> DocumentKey {
    DocumentKey::new(root, CanonicalUri::parse(uri).expect("valid file uri"))
}
