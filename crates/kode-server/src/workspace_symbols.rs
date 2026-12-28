//! WorkspaceSymbol quick-search decision core (RUST-139 batch 2; the TS
//! EntityMappingManager.searchDefSymbolsByPrefix + collectProperty/
//! collectMethodDefinitions decision chain is mirrored down here).
//!
//! On top of batch 1 DocumentSymbol (7947d7dc document_symbols.rs), the symbol search half:
//! root set = corpus entity class defs (same stance as TS mappingIndexesByRoot -- interface/component
//! defs are not indexed separately and are traced via ownerName); each root walks the effective folding closure
//! (own -> interfaces -> parent chain, first-wins dedup) yielding properties/
//! methods hits, while component slots use a separate slot face (local + parent chain Components section, slot names
//! deduped, then each slot walks the component's own folding closure -- the same shape as the TS collectMethodDefinitions component arm
//! ). Prefix filtering is case-insensitive + trim (same stance as the TS needle), sorted by
//! rootName -> symbolName -> line (the corpus is all ASCII, so byte order = locale order).
//!
//! Honest boundary (registered, not faked): TS effectivePropertyKey =
//! `fullPath::sortedFlagDomains`, dedup happens at the effective merge layer (top-level property
//! granularity, first-wins whole-tree absorption -- the loser's subtree produces no symbols); this face mirrors it: top-level
//! dedup by `name + sort flags` key (corpus top-level fullPath=name), and the winner's subtree is no longer recursively
//! deduped (TS pushProperty has no recursive dedup). TS rootName comes from the entities.xml
//! entity name, while this face takes the def basename (the two values are always equal in the corpus; the alias-register scenario belongs to the wiring batch).
//!
//! LSP wiring (textDocument/workspaceSymbol server.rs/rpc.rs) is left to the wiring batch;
//! this batch adds no server.rs wiring and the pure library is unchanged.

use serde::Serialize;
use std::collections::BTreeSet;
use std::path::Path;

use kode_parser::model::PropertyDef;

use crate::hover::{category_of, Category, HoverEngine};

/// Three-section extractor (direct DefFile field reads).
type SectionMethods = fn(&kode_parser::model::DefFile) -> &Vec<kode_parser::model::MethodDef>;

/// Section order matches collection order (kode-parser DefFile field order; the TS
/// DEF_METHOD_SECTIONS has the same order).
const METHOD_SECTIONS: &[(&str, SectionMethods)] = &[
    ("BaseMethods", |d| &d.base_methods),
    ("CellMethods", |d| &d.cell_methods),
    ("ClientMethods", |d| &d.client_methods),
];

/// Search hit (mirrors TS WorkspaceDefSymbolHit; the search face carries no slot name/flags --
/// the provider containerName uses rootName·section, identity details live only on the jump face).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSymbolHit {
    pub symbol_name: String,
    /// "property" | "method"。
    pub kind: &'static str,
    /// Present only for methods; same stance as TS hit.section (property has no section).
    pub section: Option<&'static str>,
    pub root_name: String,
    pub root_def_file: String,
    /// Declaration site (interface/parent/component def; TS hit.defFile = identity site).
    pub def_file: String,
    /// 1-based declaration line (same stance as defParser/LineMap).
    pub line: u32,
}

/// Property subtree recursion context: root name/root site/declaration site/needle are constant for the same property tree
/// (recursion changes only prop/full_path).
struct PropertyHitContext<'a> {
    root_name: &'a str,
    root_def: &'a str,
    def_file: &'a str,
    needle: &'a str,
}

impl HoverEngine {
    /// The full set of corpus entity class defs is the root set (deterministic path order; the TS root discovery order is
    /// normalized after final sorting, and both the mirror and golden iterate in path order).
    pub(crate) fn workspace_symbol_roots(&self) -> Vec<(String, String)> {
        if let Some(roots) = self.workspace_symbols.borrow().roots() {
            return roots.to_vec();
        }
        let roots = self.compute_workspace_symbol_roots();
        self.workspace_symbols
            .borrow_mut()
            .store_roots(roots.clone());
        roots
    }

    /// The uncached root-set walk (the reference implementation the cache is filled from).
    fn compute_workspace_symbol_roots(&self) -> Vec<(String, String)> {
        let mut roots = Vec::new();
        for path in self.corpus_defs.iter() {
            let Some(defs_root) = self.defs_root(path) else {
                continue;
            };
            if category_of(&defs_root, path) != Category::Entity {
                continue;
            }
            let base = &path[path.rfind('/').map(|i| i + 1).unwrap_or(0)..];
            let name = base.strip_suffix(".def").unwrap_or(base);
            roots.push((name.to_string(), path.clone()));
        }
        roots
    }

    /// Component slots on the host chain (local + parent chain Components section, slot names deduped lowercased
    /// first-wins -- same stance as the TS semantics.components fold; interface defs produce no slots).
    pub(crate) fn component_slot_defs(&self, root_def: &str) -> Vec<(String, String)> {
        self.component_slot_defs_recording(root_def, None)
    }

    /// Same walk, optionally recording every path it consulted. A component def that
    /// is added later must invalidate the host root, so a *miss* is recorded too --
    /// otherwise the root would keep its stale (slot-less) derivation forever.
    fn component_slot_defs_recording(
        &self,
        root_def: &str,
        mut inputs: Option<&mut BTreeSet<String>>,
    ) -> Vec<(String, String)> {
        let mut out = Vec::new();
        let mut seen_slots = BTreeSet::new();
        for node in self.parent_chain_paths(root_def) {
            let Some(cdef) = self.corpus_def(&node) else {
                break;
            };
            let Some(defs_root) = self.defs_root(&node) else {
                continue;
            };
            for comp in &cdef.components {
                let Some(component_type) = &comp.component_type else {
                    continue;
                };
                if !seen_slots.insert(comp.name.to_lowercase()) {
                    continue;
                }
                let candidate = format!("{defs_root}/components/{component_type}.def");
                if let Some(inputs) = inputs.as_deref_mut() {
                    inputs.insert(candidate.clone());
                }
                if self.corpus_defs.contains(&candidate) {
                    out.push((comp.name.clone(), candidate));
                }
            }
        }
        out
    }

    /// Prefix search (quick-search decision core). Empty prefix = full set; needle is trimmed + lowercased,
    /// and the symbol name must satisfy toLowerCase().startsWith(needle) (same stance as TS).
    ///
    /// P1 (folded-index cache): the universe is derived once and then filtered in place, cloning only the
    /// hits. The answer is identical to the pre-cache walk -- same hits, same order -- because the universe
    /// is stored in the published `rootName -> symbolName -> line` order and the filter preserves order.
    pub fn workspace_symbols_by_prefix(&self, prefix: &str) -> Vec<WorkspaceSymbolHit> {
        let needle = prefix.trim().to_lowercase();
        // Hot path: filter the cached universe where it lives. Borrowing ends with this statement, so the
        // accounting write below cannot collide with it.
        let cached = self.workspace_symbols.borrow().filtered_by_prefix(&needle);
        if let Some(hits) = cached {
            self.workspace_symbols.borrow_mut().note_universe_hit();
            return hits;
        }
        let universe = self.rebuild_workspace_symbol_universe();
        let hits = crate::workspace_symbol_cache::filter_by_prefix(&universe, &needle);
        self.workspace_symbols.borrow_mut().note_universe_hit();
        hits
    }

    /// Build the full folded symbol set in `rootName -> symbolName -> line` order and store it (the cold path).
    fn rebuild_workspace_symbol_universe(&self) -> Vec<WorkspaceSymbolHit> {
        self.workspace_symbols.borrow_mut().note_universe_build();
        let roots = self.workspace_symbol_roots();
        let mut all: Vec<WorkspaceSymbolHit> = Vec::new();
        for (root_name, root_def) in &roots {
            all.extend(self.workspace_symbol_fold_for(root_name, root_def).hits);
        }
        // Roots arrive in path order, so this is the same total order the uncached walk produced.
        all.sort_by(compare_hits);
        self.workspace_symbols.borrow_mut().store_universe(all.clone());
        all
    }

    /// One root's cached folded derivation (own folding closure + every component slot's).
    fn workspace_symbol_fold_for(
        &self,
        root_name: &str,
        root_def: &str,
    ) -> crate::workspace_symbol_cache::RootFoldCache {
        // The cached lookup takes its own borrow scope: the engine hands out the same RefCell to
        // every query, and a borrow held across the accounting write would panic on a warm cache.
        let cached = self
            .workspace_symbols
            .borrow()
            .root_fold(root_def)
            .cloned();
        if let Some(fold) = cached {
            self.workspace_symbols.borrow_mut().note_root_reuse();
            return fold;
        }
        let fold = self.compute_root_fold(root_name, root_def);
        self.workspace_symbols
            .borrow_mut()
            .store_root_fold(root_def.to_string(), fold.clone());
        fold
    }

    /// The uncached per-root derivation (the reference implementation the cache is filled from).
    fn compute_root_fold(
        &self,
        root_name: &str,
        root_def: &str,
    ) -> crate::workspace_symbol_cache::RootFoldCache {
        let mut hits = Vec::new();
        let mut inputs = BTreeSet::new();
        inputs.insert(root_def.to_string());
        self.push_fold_hits(&mut hits, root_name, root_def, root_def, "", &mut inputs);
        for (_slot, comp_path) in self.component_slot_defs_recording(root_def, Some(&mut inputs)) {
            inputs.insert(comp_path.clone());
            self.push_fold_hits(&mut hits, root_name, root_def, &comp_path, "", &mut inputs);
        }
        // The universe is a concatenation of per-root slices, so each slice must already carry the
        // published order for the merged vector to be identical to the uncached sort.
        hits.sort_by(compare_hits);
        crate::workspace_symbol_cache::RootFoldCache { hits, inputs }
    }

    /// The uncached full walk (kept as the equivalence reference for the cached path and for the golden
    /// generator's universe face; production queries go through [`HoverEngine::workspace_symbols_by_prefix`]).
    pub fn workspace_symbols_by_prefix_uncached(&self, prefix: &str) -> Vec<WorkspaceSymbolHit> {
        let needle = prefix.trim().to_lowercase();
        let mut hits = Vec::new();
        for (root_name, root_def) in self.compute_workspace_symbol_roots() {
            let mut ignored = BTreeSet::new();
            self.push_fold_hits(&mut hits, &root_name, &root_def, &root_def, &needle, &mut ignored);
            for (_slot, comp_path) in self.component_slot_defs(&root_def) {
                self.push_fold_hits(&mut hits, &root_name, &root_def, &comp_path, &needle, &mut ignored);
            }
        }
        hits.sort_by(compare_hits);
        hits
    }

    /// One folding closure (first-wins dedup by top-level property `name + sort flags`/`section+name`)
    /// collects the hits. The property key mirrors TS effectivePropertyKey
    /// (`fullPath::sortedFlagDomains`) -- corpus top-level fullPath=name, and dedup
    /// happens at the effective merge layer (top-level property granularity); the winner's subtree is not recursively deduped
    /// (TS pushProperty has no recursive dedup); the method key = section + method name (same shape as the TS
    /// effectiveMethodMaps). Dedup happens before prefix filtering (fold first, filter later,
    /// which is equivalent for same-named symbols).
    ///
    /// `inputs` records every corpus path this closure actually read -- a later edit to any of them changes
    /// this derivation, which is what makes the cached entry invalid.
    fn push_fold_hits(
        &self,
        hits: &mut Vec<WorkspaceSymbolHit>,
        root_name: &str,
        root_def: &str,
        start_def: &str,
        needle: &str,
        inputs: &mut BTreeSet<String>,
    ) {
        let mut seen_props = BTreeSet::new();
        let mut seen_methods = BTreeSet::new();
        for path in self.def_fold_paths(start_def) {
            inputs.insert(path.clone());
            let Some(cdef) = self.corpus_def(&path) else {
                break;
            };
            for prop in &cdef.properties {
                let mut domains = prop.flags.clone();
                domains.sort();
                let key = format!("{}\u{1}{}", prop.name, domains.join("\u{2}"));
                if !seen_props.insert(key) {
                    // Whole-tree absorption of the loser: its subtree produces no symbols (same as the TS effectivePropertyMap
                    // first-entry shadowing).
                    continue;
                }
                let ctx = PropertyHitContext {
                    root_name,
                    root_def,
                    def_file: &path,
                    needle,
                };
                self.push_property_hits(hits, &ctx, prop, &prop.name);
            }
            for (section, methods) in METHOD_SECTIONS {
                for method in (methods)(cdef) {
                    let key = format!("{section}\u{1}{}", method.name);
                    if !seen_methods.insert(key) {
                        continue;
                    }
                    if !symbol_matches_prefix(&method.name, needle) {
                        continue;
                    }
                    hits.push(WorkspaceSymbolHit {
                        symbol_name: method.name.clone(),
                        kind: "method",
                        section: Some(section),
                        root_name: root_name.to_string(),
                        root_def_file: root_def.to_string(),
                        def_file: path.clone(),
                        line: method.line as u32,
                    });
                }
            }
        }
    }

    /// Property subtree hits are collected (TS pushProperty recursion order: self -> children in declaration order
    /// -> arrayElement; recursion does not dedup, the full path only serves as a traversal clue mirroring TS fullPath,
    /// and the hit symbol name = leaf name, site = declaring def, line = leaf declaration line).
    fn push_property_hits(
        &self,
        hits: &mut Vec<WorkspaceSymbolHit>,
        ctx: &PropertyHitContext<'_>,
        prop: &PropertyDef,
        full_path: &str,
    ) {
        if symbol_matches_prefix(&prop.name, ctx.needle) {
            hits.push(WorkspaceSymbolHit {
                symbol_name: prop.name.clone(),
                kind: "property",
                section: None,
                root_name: ctx.root_name.to_string(),
                root_def_file: ctx.root_def.to_string(),
                def_file: ctx.def_file.to_string(),
                line: prop.line as u32,
            });
        }
        for child in &prop.children {
            let child_path = format!("{full_path}.{}", child.name);
            self.push_property_hits(hits, ctx, child, &child_path);
        }
        if let Some(element) = &prop.array_element {
            let element_path = format!("{full_path}[]");
            self.push_property_hits(hits, ctx, element, &element_path);
        }
    }
}

/// Empty needle is always true; otherwise the lowercased symbol name must startWith it (same case-insensitive stance as TS).
fn symbol_matches_prefix(symbol_name: &str, needle: &str) -> bool {
    needle.is_empty() || symbol_name.to_lowercase().starts_with(needle)
}

/// The published hit order: `rootName -> symbolName -> line` (byte order; the corpus is all ASCII, so byte
/// order = locale order). One definition so the cached path, the uncached reference walk and the golden
/// generator cannot drift apart.
fn compare_hits(a: &WorkspaceSymbolHit, b: &WorkspaceSymbolHit) -> std::cmp::Ordering {
    a.root_name
        .cmp(&b.root_name)
        .then_with(|| a.symbol_name.cmp(&b.symbol_name))
        .then_with(|| a.line.cmp(&b.line))
}

// ---------------------------------------------------------------------------
// Golden third face (determinism probe: prefixes derived from the full symbol name set + negative cases + empty prefix over the full set)
// ---------------------------------------------------------------------------

pub const WORKSPACE_SYMBOLS_GOLDEN_REL_PATH: &str =
    "crates/kode-server/tests/golden/workspace-symbols-parity.json";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GoldenDump<'a> {
    generator: &'a str,
    /// Number of entity roots (interface/component defs do not count).
    root_count: usize,
    /// Number of deduped symbol names in the full set.
    symbol_count: usize,
    probe_count: usize,
    hit_count: usize,
    /// Number of hits for the empty prefix (full set).
    universe_count: usize,
    probes: Vec<GoldenProbe>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GoldenProbe {
    prefix: String,
    hits: Vec<WorkspaceSymbolHit>,
}

/// Take the first two UTF-8 characters (corpus symbol names are ASCII; non-ASCII is split per character).
fn first_two_chars(name: &str) -> Option<String> {
    let mut chars = name.chars();
    let first = chars.next()?;
    let second = chars.next()?;
    Some(format!("{first}{second}"))
}

/// Probe set (deterministically derived, no separate probe face):
/// - each full-set symbol name verbatim (exact-hit arm);
/// - the lowercased first two characters of each symbol name (truncated-prefix arm);
/// - the verbatim first two characters of each symbol name (case-folding arm: uppercase needle hits lowercase symbols);
/// - negative cases "zz"/"qq" (always empty in the corpus, guarding against all-green degradation);
/// - the empty prefix once (full set).
fn derive_probes(universe: &[WorkspaceSymbolHit]) -> Vec<String> {
    let mut names: BTreeSet<&str> = BTreeSet::new();
    for hit in universe {
        names.insert(&hit.symbol_name);
    }
    let mut probes = BTreeSet::new();
    probes.insert(String::new());
    probes.insert("zz".to_string());
    probes.insert("qq".to_string());
    for name in names {
        probes.insert(name.to_string());
        if let Some(head) = first_two_chars(name) {
            probes.insert(head.to_lowercase());
            probes.insert(head);
        }
    }
    probes.into_iter().collect()
}

pub fn dump_workspace_symbols_golden(repo_root: &Path) -> String {
    use kode_parser::json::{collect_corpus, PARITY_CORPORA};

    let files = collect_corpus(repo_root, PARITY_CORPORA);
    let registry = crate::golden_corpus::corpus_registry();
    let mut engine = HoverEngine::new();
    for (path, (_kind, text)) in &files {
        engine.update(crate::golden_corpus::corpus_key(&registry, path), text);
    }
    let universe = engine.workspace_symbols_by_prefix("");
    let symbol_count = universe
        .iter()
        .map(|hit| hit.symbol_name.as_str())
        .collect::<BTreeSet<_>>()
        .len();
    let prefixes = derive_probes(&universe);
    let mut dump = GoldenDump {
        generator: "kode-server dump-workspace-symbols-golden",
        root_count: engine.workspace_symbol_roots().len(),
        symbol_count,
        probe_count: prefixes.len(),
        hit_count: 0,
        universe_count: universe.len(),
        probes: Vec::new(),
    };
    for prefix in &prefixes {
        let hits = if prefix.is_empty() {
            universe.clone()
        } else {
            engine.workspace_symbols_by_prefix(prefix)
        };
        dump.hit_count += hits.len();
        dump.probes.push(GoldenProbe {
            prefix: prefix.clone(),
            hits,
        });
    }
    serde_json::to_string_pretty(&dump).expect("golden JSON")
}

// ---------------------------------------------------------------------------
// Unit pins (synthetic corpus; for the RUST-149 cross-cut see the last two pins)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use kode_vfs::store::{DocumentKey, RootRegistry};
    use kode_vfs::uri::CanonicalUri;

    use super::*;

    fn registry() -> RootRegistry {
        let mut registry = RootRegistry::new();
        registry.register("/proj-a");
        registry.register("/proj-b");
        registry
    }

    fn key_for(registry: &RootRegistry, path: &str) -> DocumentKey {
        let uri = CanonicalUri::from_path(path);
        DocumentKey::new(registry.root_for(&uri), uri)
    }

    const A_ENTITIES: &str =
        "<root>\n  <Avatar> scripts/entity_defs/Avatar.def </Avatar>\n</root>\n";
    /// Host: own properties hp/level, three-section methods (same-name cross-section dedup arm), interface folding,
    /// component slots, and a parent class for Monster to override.
    const A_AVATAR: &str = "<root>\n\
        \x20 <Properties>\n\
        \x20   <hp>\n        <Type> UINT32 </Type>\n      </hp>\n\
        \x20   <level>\n        <Type> UINT8 </Type>\n      </level>\n\
        \x20   <shared>\n        <Type> INT8 </Type>\n      </shared>\n\
        \x20   <parentOnly>\n        <Type> STRING </Type>\n      </parentOnly>\n\
        \x20 </Properties>\n\
        \x20 <Interfaces>\n    <interface> ROLE </interface>\n  </Interfaces>\n\
        \x20 <Components>\n\
        \x20   <Turret>\n        <Type> Turret </Type>\n      </Turret>\n\
        \x20 </Components>\n\
        \x20 <BaseMethods>\n    <onTalk>\n      <Arg> STRING </Arg>\n    </onTalk>\n  </BaseMethods>\n\
        \x20 <CellMethods>\n    <onTalk>\n      <Arg> UINT32 </Arg>\n    </onTalk>\n    <onMove>\n      <Exposed>true</Exposed>\n    </onMove>\n  </CellMethods>\n\
        \x20 <ClientMethods>\n    <onUi>\n      <Arg> FLOAT </Arg>\n    </onUi>\n  </ClientMethods>\n\
        </root>\n";
    /// Parent-only declarations live on Avatar.def (parentOnly; see A_AVATAR).    /// Interface: shared (overrides same-named parent)/roleExtra; interfaces do not follow Parent (A_PAIRED
    /// 's Parent is not folded).
    const A_ROLE: &str = "<root>\n\
        \x20 <Properties>\n\
        \x20   <shared>\n        <Type> INT32 </Type>\n      </shared>\n\
        \x20   <roleExtra>\n        <Type> STRING </Type>\n      </roleExtra>\n\
        \x20 </Properties>\n\
        \x20 <BaseMethods>\n    <onRoleRpc>\n      <Arg> UINT32 </Arg>\n    </onRoleRpc>\n  </BaseMethods>\n\
        </root>\n";
    /// Mixed interface + parent entity: interface shared overrides parent shared (fold-order arm).
    const A_MIXED: &str = "<root>\n\
        \x20 <Parent> Avatar </Parent>\n\
        \x20 <Interfaces>\n    <interface> ROLE </interface>\n  </Interfaces>\n\
        </root>\n";
    /// Subclass: hp overrides the parent.
    const A_MONSTER: &str = "<root>\n\
        \x20 <Parent> Avatar </Parent>\n\
        \x20 <Properties>\n\
        \x20   <hp>\n        <Type> UINT16 </Type>\n      </hp>\n\
        \x20 </Properties>\n\
        </root>\n";
    /// Component and parent component (in-slot folding closure arm).
    const A_TURRET: &str = "<root>\n\
        \x20 <Parent> BaseTurret </Parent>\n\
        \x20 <Properties>\n\
        \x20   <cooldown>\n        <Type> UINT32 </Type>\n      </cooldown>\n\
        \x20 </Properties>\n\
        \x20 <BaseMethods>\n    <onFire>\n      <Arg> UINT8 </Arg>\n    </onFire>\n  </BaseMethods>\n\
        </root>\n";
    const A_BASE_TURRET: &str = "<root>\n\
        \x20 <Properties>\n\
        \x20   <range>\n        <Type> FLOAT </Type>\n      </range>\n\
        \x20 </Properties>\n\
        </root>\n";
    /// Nested-face synthetic corpus: FIXED_DICT sub-properties (`cfg`'s `<Properties>`) + ARRAY
    /// `<of>` synthesized value (`slots`'s `<Type>/<of>`; element sub-properties come from
    /// `<Type>/<Properties>`, same shape as TS parseProperties).
    const A_DICT: &str = "<root>\n\
        \x20 <Properties>\n\
        \x20   <cfg>\n\
        \x20     <Type> FIXED_DICT </Type>\n\
        \x20     <Properties>\n\
        \x20       <width>\n        <Type> UINT32 </Type>\n      </width>\n\
        \x20       <height>\n        <Type> UINT32 </Type>\n      </height>\n\
        \x20     </Properties>\n\
        \x20   </cfg>\n\
        \x20   <slots>\n\
        \x20     <Type>\n        ARRAY\n        <of> SLOT </of>\n\
        \x20       <Properties>\n\
        \x20         <pos>\n        <Type> INT32 </Type>\n      </pos>\n\
        \x20       </Properties>\n\
        \x20     </Type>\n\
        \x20   </slots>\n\
        \x20 </Properties>\n\
        </root>\n";
    /// Interface: cfg sub-property depth (when the entity's own cfg wins, the whole tree should be absorbed -- the loser's subtree
    /// produces no symbols).
    const A_DICT_INTERFACE: &str = "<root>\n\
        \x20 <Properties>\n\
        \x20   <cfg>\n\
        \x20     <Type> FIXED_DICT </Type>\n\
        \x20     <Properties>\n\
        \x20       <depth>\n        <Type> UINT8 </Type>\n      </depth>\n\
        \x20     </Properties>\n\
        \x20   </cfg>\n\
        \x20 </Properties>\n\
        </root>\n";
    /// own cfg (sub-property width) overrides interface cfg (sub-property depth): the winner's subtree is present
    /// and the loser's subtree is wholly absorbed.
    const A_DICT_MIXED: &str = "<root>\n\
        \x20 <Interfaces>\n    <interface> DICTROLE </interface>\n  </Interfaces>\n\
        \x20 <Properties>\n\
        \x20   <cfg>\n\
        \x20     <Type> FIXED_DICT </Type>\n\
        \x20     <Properties>\n\
        \x20       <width>\n        <Type> UINT32 </Type>\n      </width>\n\
        \x20     </Properties>\n\
        \x20   </cfg>\n\
        \x20 </Properties>\n\
        </root>\n";
    /// RUST-139 batch 6: interface entry element form (the first non-comment child node is an element, skipping inter-element
    /// whitespace-only text). Interface name = the first element's tag name GadgetIface; an interface-def-only property
    /// gadgetOnly folds into the entity root via the element-form entry. Before the fix, the first
    /// child node inside `<interface>` was newline-indent whitespace text -> an empty string was read -> the whole entry was lost.
    const A_ELEM_IFACE: &str = "<root>\n\
        \x20 <Properties>\n\
        \x20   <gadgetOwn>\n        <Type> UINT8 </Type>\n      </gadgetOwn>\n\
        \x20 </Properties>\n\
        \x20 <Interfaces>\n\
        \x20   <interface>\n\
        \x20     <GadgetIface/>\n\
        \x20   </interface>\n\
        \x20 </Interfaces>\n\
        </root>\n";
    const A_GADGET_IFACE: &str = "<root>\n\
        \x20 <Properties>\n\
        \x20   <gadgetOnly>\n        <Type> STRING </Type>\n      </gadgetOnly>\n\
        \x20 </Properties>\n\
        </root>\n";
    /// Same-named entity across roots (root isolation arm).
    const B_ENTITIES: &str =
        "<root>\n  <Avatar> scripts/entity_defs/Avatar.def </Avatar>\n</root>\n";
    const B_AVATAR: &str = "<root>\n\
        \x20 <Properties>\n\
        \x20   <hp>\n        <Type> UINT64 </Type>\n      </hp>\n\
        \x20 </Properties>\n\
        </root>\n";

    fn build() -> (RootRegistry, HoverEngine) {
        let registry = registry();
        let mut engine = HoverEngine::new();
        for (path, text) in [
            ("/proj-a/scripts/entities.xml", A_ENTITIES),
            ("/proj-a/scripts/entity_defs/Avatar.def", A_AVATAR),
            ("/proj-a/scripts/entity_defs/Monster.def", A_MONSTER),
            ("/proj-a/scripts/entity_defs/Mixed.def", A_MIXED),
            ("/proj-a/scripts/entity_defs/Dict.def", A_DICT),
            ("/proj-a/scripts/entity_defs/DictMixed.def", A_DICT_MIXED),
            ("/proj-a/scripts/entity_defs/ElemIface.def", A_ELEM_IFACE),
            ("/proj-a/scripts/entity_defs/interfaces/ROLE.def", A_ROLE),
            (
                "/proj-a/scripts/entity_defs/interfaces/DICTROLE.def",
                A_DICT_INTERFACE,
            ),
            (
                "/proj-a/scripts/entity_defs/interfaces/GadgetIface.def",
                A_GADGET_IFACE,
            ),
            (
                "/proj-a/scripts/entity_defs/components/Turret.def",
                A_TURRET,
            ),
            (
                "/proj-a/scripts/entity_defs/components/BaseTurret.def",
                A_BASE_TURRET,
            ),
            ("/proj-b/scripts/entities.xml", B_ENTITIES),
            ("/proj-b/scripts/entity_defs/Avatar.def", B_AVATAR),
        ] {
            engine.update(key_for(&registry, path), text);
        }
        (registry, engine)
    }

    fn files_of(hits: &[WorkspaceSymbolHit]) -> Vec<&str> {
        hits.iter().map(|hit| hit.def_file.as_str()).collect()
    }

    /// effective fold order: own overrides interface/parent (hp lands on Monster.def under the Monster root,
    /// and on Avatar.def under the Avatar root); interface overrides parent (Mixed's shared lands on
    /// ROLE.def rather than Avatar.def); parent-only declarations fold in (parentOnly).
    #[test]
    fn fold_order_first_wins_matches_ts_effective_sets() {
        let (_registry, engine) = build();
        let monster_hp = engine
            .workspace_symbols_by_prefix("hp")
            .into_iter()
            .filter(|hit| hit.root_name == "Monster")
            .collect::<Vec<_>>();
        assert_eq!(
            files_of(&monster_hp),
            vec!["/proj-a/scripts/entity_defs/Monster.def"]
        );
        let mixed_shared = engine
            .workspace_symbols_by_prefix("shared")
            .into_iter()
            .filter(|hit| hit.root_name == "Mixed")
            .collect::<Vec<_>>();
        assert_eq!(
            files_of(&mixed_shared),
            vec!["/proj-a/scripts/entity_defs/interfaces/ROLE.def"],
            "接口声明压父类同名(折叠序 own > interfaces > parent)"
        );
        let parent_only = engine
            .workspace_symbols_by_prefix("parentOnly")
            .into_iter()
            .filter(|hit| hit.root_name == "Mixed")
            .collect::<Vec<_>>();
        assert_eq!(
            files_of(&parent_only),
            vec!["/proj-a/scripts/entity_defs/Avatar.def"],
            "父类独有声明折入"
        );
    }

    /// Method section dedup key = section + name: the same name across sections yields separate hits, while the same name in one section is first-wins
    /// (Avatar onTalk gets Base/Cell double hits; Monster's Base onTalk still lands on
    /// Avatar.def -- Monster does not override the method).
    #[test]
    fn method_dedupe_is_per_section() {
        let (_registry, engine) = build();
        let avatar_talk = engine
            .workspace_symbols_by_prefix("onTalk")
            .into_iter()
            .filter(|hit| hit.root_name == "Avatar")
            .collect::<Vec<_>>();
        assert_eq!(avatar_talk.len(), 2, "Base/Cell 双段各自在场");
        assert_eq!(avatar_talk[0].section, Some("BaseMethods"));
        assert_eq!(avatar_talk[1].section, Some("CellMethods"));
        let monster_talk = engine
            .workspace_symbols_by_prefix("onTalk")
            .into_iter()
            .filter(|hit| hit.root_name == "Monster")
            .collect::<Vec<_>>();
        assert_eq!(
            files_of(&monster_talk)[0],
            "/proj-a/scripts/entity_defs/Avatar.def"
        );
    }

    /// Component slots form a separate face: in-slot declarations become hits (site = component def), and the in-slot folding closure
    /// (Turret Parent BaseTurret -> range folds in); the host effective face
    /// does not absorb component declarations (dedup keys do not cross the slot face).
    #[test]
    fn component_slot_entries_emit_with_slot_closure() {
        let (_registry, engine) = build();
        let fire = engine
            .workspace_symbols_by_prefix("onFire")
            .into_iter()
            .filter(|hit| hit.root_name == "Avatar")
            .collect::<Vec<_>>();
        assert_eq!(
            files_of(&fire),
            vec!["/proj-a/scripts/entity_defs/components/Turret.def"]
        );
        assert_eq!(fire[0].section, Some("BaseMethods"));
        let range = engine
            .workspace_symbols_by_prefix("range")
            .into_iter()
            .filter(|hit| hit.root_name == "Avatar")
            .collect::<Vec<_>>();
        assert_eq!(
            files_of(&range),
            vec!["/proj-a/scripts/entity_defs/components/BaseTurret.def"],
            "槽内 Parent 链折叠"
        );
    }

    /// root set = entity class defs: interface/component defs are not roots (ROLE/Turret appear only through
    /// entity closures); same-named entities across roots each become a root and do not absorb each other (hit attribution
    /// root_name)。
    #[test]
    fn roots_are_entity_defs_only() {
        let (_registry, engine) = build();
        assert_eq!(
            engine
                .workspace_symbol_roots()
                .iter()
                .map(|(name, path)| (name.as_str(), path.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("Avatar", "/proj-a/scripts/entity_defs/Avatar.def"),
                ("Dict", "/proj-a/scripts/entity_defs/Dict.def"),
                ("DictMixed", "/proj-a/scripts/entity_defs/DictMixed.def",),
                ("ElemIface", "/proj-a/scripts/entity_defs/ElemIface.def"),
                ("Mixed", "/proj-a/scripts/entity_defs/Mixed.def"),
                ("Monster", "/proj-a/scripts/entity_defs/Monster.def"),
                ("Avatar", "/proj-b/scripts/entity_defs/Avatar.def"),
            ],
            "接口/组件 def 不建索引;跨 root 同名各自成 root(路径序)"
        );
        for hit in engine.workspace_symbols_by_prefix("") {
            assert!(
                !hit.root_def_file.contains("/interfaces/")
                    && !hit.root_def_file.contains("/components/"),
                "root 恒实体 def"
            );
        }
    }

    /// Prefix stance: trim + case-insensitive (same shape as the TS needle); empty prefix = full set.
    #[test]
    fn prefix_filter_trims_and_folds_case() {
        let (_registry, engine) = build();
        let universe = engine.workspace_symbols_by_prefix("");
        let padded = engine.workspace_symbols_by_prefix("  ONTA  ");
        // Three roots Avatar/Mixed/Monster (the latter two folded in via parent chain) x Base/Cell two sections.
        assert_eq!(padded.len(), 6, "trim + 大写 needle 命中小写符号");
        assert_eq!(padded[0].symbol_name, "onTalk");
        assert_eq!(padded[0].section, Some("BaseMethods"));
        assert_eq!(engine.workspace_symbols_by_prefix("onta").len(), 6);
        assert_eq!(
            engine.workspace_symbols_by_prefix("zz"),
            Vec::<WorkspaceSymbolHit>::new()
        );
        for probe in ["", " ", "\t"] {
            assert_eq!(
                engine.workspace_symbols_by_prefix(probe).len(),
                universe.len()
            );
        }
    }

    /// Sort face: rootName -> symbolName -> line byte order; same-named hits across roots are placed by
    /// rootName tie-breaking (Avatar.proj-a < Avatar.proj-b).
    #[test]
    fn sort_order_root_symbol_line() {
        let (_registry, engine) = build();
        let hits = engine.workspace_symbols_by_prefix("");
        assert!(hits.len() > 4);
        for pair in hits.windows(2) {
            let (a, b) = (&pair[0], &pair[1]);
            let key_a = (a.root_name.as_str(), a.symbol_name.as_str(), a.line);
            let key_b = (b.root_name.as_str(), b.symbol_name.as_str(), b.line);
            assert!(key_a <= key_b, "排序面 violated: {key_a:?} !<= {key_b:?}");
        }
        let hp_hits = engine
            .workspace_symbols_by_prefix("hp")
            .into_iter()
            .map(|hit| hit.root_def_file)
            .collect::<Vec<_>>();
        assert_eq!(
            hp_hits,
            vec![
                "/proj-a/scripts/entity_defs/Avatar.def",
                // Ties on (rootName, symbolName, line) stay stable in iteration order (path order).
                "/proj-b/scripts/entity_defs/Avatar.def",
                "/proj-a/scripts/entity_defs/Mixed.def",
                "/proj-a/scripts/entity_defs/Monster.def",
            ],
            "同符号按 rootName 归位;跨 root 平位按路径序稳定"
        );
    }

    /// RUST-149 cross-cut (root removal): after proj-b is dropped, its root and hit fan-out are removed
    /// (no phantom hits); hits in the proj-a domain stay unchanged.
    #[test]
    fn root_removal_drops_hits_and_keeps_other_roots() {
        let (registry, mut engine) = build();
        assert!(engine
            .workspace_symbols_by_prefix("hp")
            .iter()
            .any(|hit| hit.root_def_file.starts_with("/proj-b")));
        let root = registry.root_for(&CanonicalUri::from_path("/proj-b/scripts/entities.xml"));
        engine.invalidate_root(root);
        let after = engine.workspace_symbols_by_prefix("hp");
        assert!(
            after
                .iter()
                .all(|hit| !hit.root_def_file.starts_with("/proj-b")),
            "撤根后陈旧 root 命中整个消失"
        );
        assert!(after
            .iter()
            .any(|hit| hit.root_def_file == "/proj-a/scripts/entity_defs/Avatar.def"));
    }

    /// RUST-149 cross-cut (stale replacement): a newer def generation on the same path swaps the hits (no stale symbols reported),
    /// stale/cancel/cold are N-A for this synchronous pure face (registration).
    #[test]
    fn def_update_swaps_hits_same_path() {
        let (registry, mut engine) = build();
        let key = key_for(&registry, "/proj-b/scripts/entity_defs/Avatar.def");
        engine.update(
            key,
            "<root>\n  <Properties>\n    <renamed>\n      <Type> UINT64 </Type>\n    </renamed>\n  </Properties>\n</root>\n",
        );
        let hits = engine.workspace_symbols_by_prefix("");
        assert!(
            !hits
                .iter()
                .any(|hit| hit.root_def_file.starts_with("/proj-b") && hit.symbol_name == "hp"),
            "换代后旧符号不虚报"
        );
        assert!(hits
            .iter()
            .any(|hit| hit.root_def_file.starts_with("/proj-b") && hit.symbol_name == "renamed"));
    }

    /// Nested-face recursion (isomorphic to TS pushProperty): FIXED_DICT child properties present, ARRAY
    /// synthetic `<of>` value present with line = parent line, element child properties taken from `<Type>/<Properties>`.
    /// Hits go through the global ordering (rootName → symbolName → line); assertions compare sets sorted by the same keys,
    /// so set comparison holds (the recursion order itself is pinned by the TS parity golden).
    #[test]
    fn nested_property_symbols_recurse_in_push_order() {
        let (_registry, engine) = build();
        let mut dict = engine
            .workspace_symbols_by_prefix("")
            .into_iter()
            .filter(|hit| hit.root_name == "Dict")
            .map(|hit| (hit.symbol_name.clone(), hit.def_file.clone(), hit.line))
            .collect::<Vec<_>>();
        let dict_def = "/proj-a/scripts/entity_defs/Dict.def";
        let mut expected = vec![
            ("cfg".to_string(), dict_def.to_string(), 3),
            ("width".to_string(), dict_def.to_string(), 6),
            ("height".to_string(), dict_def.to_string(), 9),
            ("slots".to_string(), dict_def.to_string(), 14),
            // value = synthesized element: name is always value, line = parent line (slots), element child properties
            // pos taken from `<Type>/<Properties>`.
            ("value".to_string(), dict_def.to_string(), 14),
            ("pos".to_string(), dict_def.to_string(), 19),
        ];
        dict.sort();
        expected.sort();
        assert_eq!(
            dict, expected,
            "递归 self → children → arrayElement;arrayElement 行=父行"
        );
    }

    /// The loser's whole tree is swallowed: own cfg (child property width) overrides interface cfg (child property depth),
    /// winner subtree present, loser subtree yields no symbols at all (same shape as the first-entry shadowing in the TS effectivePropertyMap
    /// — dedup happens at the effective merge layer, not the recursion layer).
    #[test]
    fn losing_property_subtree_is_wholly_discarded() {
        let (_registry, engine) = build();
        let dict_mixed = engine
            .workspace_symbols_by_prefix("")
            .into_iter()
            .filter(|hit| hit.root_name == "DictMixed")
            .map(|hit| (hit.symbol_name.clone(), hit.def_file.clone()))
            .collect::<Vec<_>>();
        assert_eq!(
            dict_mixed,
            vec![
                (
                    "cfg".to_string(),
                    "/proj-a/scripts/entity_defs/DictMixed.def".to_string()
                ),
                (
                    "width".to_string(),
                    "/proj-a/scripts/entity_defs/DictMixed.def".to_string()
                ),
            ],
            "败者接口 cfg 子树(depth)整体不产符号"
        );
        assert!(
            !engine
                .workspace_symbols_by_prefix("")
                .iter()
                .any(|hit| hit.root_name == "DictMixed" && hit.symbol_name == "depth"),
            "败者接口子符号不虚报"
        );
    }

    /// RUST-139 batch 6: interface entry element form. `<interface>\n  <X/>\n</interface>`
    /// whose first non-comment child node is newline-indented whitespace text (pre-fix an empty string was picked → entry lost) plus
    /// the element `<X/>`; after the fix the interface name = first element tag name X, and interface def properties fold into the entity.
    /// The existing arm for plain-text-form entries does not regress (A_AVATAR ROLE).
    #[test]
    fn element_child_interface_entry_folds_interface_symbols() {
        let (_registry, engine) = build();
        let elem = engine
            .workspace_symbols_by_prefix("gadget")
            .into_iter()
            .filter(|hit| hit.root_name == "ElemIface")
            .collect::<Vec<_>>();
        assert_eq!(
            files_of(&elem),
            vec![
                "/proj-a/scripts/entity_defs/interfaces/GadgetIface.def",
                "/proj-a/scripts/entity_defs/ElemIface.def",
            ],
            "gadgetOnly(元素形态接口折入)+gadgetOwn(own),按 symbolName 排序"
        );
        // Plain-text-form interface entries still fold in (no regression).
        let role = engine
            .workspace_symbols_by_prefix("roleExtra")
            .into_iter()
            .filter(|hit| hit.root_name == "Avatar")
            .collect::<Vec<_>>();
        assert_eq!(
            files_of(&role),
            vec!["/proj-a/scripts/entity_defs/interfaces/ROLE.def"],
            "文本形态接口条目不回归"
        );
    }

    // -----------------------------------------------------------------------
    // Folded-index cache (P1): the cached answer must be the uncached answer, and
    // a warm query must not re-derive anything.
    // -----------------------------------------------------------------------

    /// The cached path and the uncached reference walk agree, hit for hit and in the
    /// same order, over every probe shape the synthetic corpus distinguishes.
    #[test]
    fn cached_and_uncached_paths_agree() {
        let (_registry, engine) = build();
        for prefix in ["", " ", "\t", "hp", "on", "ONTA", "shared", "zz", "roleExtra"] {
            assert_eq!(
                engine.workspace_symbols_by_prefix(prefix),
                engine.workspace_symbols_by_prefix_uncached(prefix),
                "cached vs uncached diverge at prefix {prefix:?}"
            );
            // Second call is the warm path and must still agree.
            assert_eq!(
                engine.workspace_symbols_by_prefix(prefix),
                engine.workspace_symbols_by_prefix_uncached(prefix),
                "warm cached vs uncached diverge at prefix {prefix:?}"
            );
        }
    }

    /// The point of the cache: a second query re-derives nothing. Every root is folded
    /// exactly once across the whole probe sequence, and the universe is built once.
    #[test]
    fn warm_queries_reuse_the_folded_index_instead_of_re_folding() {
        let (_registry, engine) = build();
        let root_count = engine.workspace_symbol_roots().len() as u64;
        let _ = engine.workspace_symbols_by_prefix("hp");
        let after_first = engine.workspace_symbols.borrow().stats;
        assert_eq!(after_first.universe_builds, 1, "the universe is built once");
        assert_eq!(
            after_first.root_folds, root_count,
            "each root is folded once for the first query"
        );

        for prefix in ["on", "zz", "", "shared", "ONTA"] {
            let _ = engine.workspace_symbols_by_prefix(prefix);
        }
        let after_warm = engine.workspace_symbols.borrow().stats;
        assert_eq!(
            after_warm.universe_builds, 1,
            "warm queries must not rebuild the universe"
        );
        assert_eq!(
            after_warm.root_folds, root_count,
            "warm queries must not re-fold any root"
        );
        assert!(
            after_warm.universe_hits >= 6,
            "warm queries are served from the cached universe"
        );
    }

    /// A def edit invalidates only the roots that derived from it, and the next query
    /// both reports the new symbol and leaves every unrelated root's fold untouched.
    #[test]
    fn def_edit_re_folds_only_the_affected_roots() {
        let (registry, mut engine) = build();
        let _ = engine.workspace_symbols_by_prefix("");
        let baseline_folds = engine.workspace_symbols.borrow().stats.root_folds;

        // proj-b's Avatar gains a property; nothing in proj-a changed.
        let key = key_for(&registry, "/proj-b/scripts/entity_defs/Avatar.def");
        engine.update(
            key,
            "<root>\n  <Properties>\n    <renamed>\n      <Type> UINT64 </Type>\n    </renamed>\n  </Properties>\n</root>\n",
        );
        let hits = engine.workspace_symbols_by_prefix("");
        assert!(hits.iter().any(|hit| hit.symbol_name == "renamed"));
        assert!(!hits.iter().any(|hit| hit.root_def_file.starts_with("/proj-b")
            && hit.symbol_name == "hp"));
        assert_eq!(
            hits,
            engine.workspace_symbols_by_prefix_uncached(""),
            "the invalidated cache must re-derive the same answer"
        );
        let folds_after = engine.workspace_symbols.borrow().stats.root_folds;
        assert_eq!(
            folds_after,
            baseline_folds + 1,
            "exactly the one affected root is re-folded, not the whole corpus"
        );
    }

    /// Removing a def must drop it from the answer immediately -- the cache may never
    /// keep serving a symbol whose file is gone.
    #[test]
    fn removing_a_def_drops_its_symbols_from_a_warm_cache() {
        let (registry, mut engine) = build();
        assert!(engine
            .workspace_symbols_by_prefix("roleExtra")
            .iter()
            .any(|hit| hit.symbol_name == "roleExtra"));
        let key = key_for(&registry, "/proj-a/scripts/entity_defs/interfaces/ROLE.def");
        engine.remove(&key);
        assert!(
            engine.workspace_symbols_by_prefix("roleExtra").is_empty(),
            "a removed interface must not keep contributing symbols"
        );
        assert_eq!(
            engine.workspace_symbols_by_prefix(""),
            engine.workspace_symbols_by_prefix_uncached("")
        );
    }

    /// Root purge is the wholesale drop: nothing cached survives it.
    #[test]
    fn root_purge_clears_the_folded_index() {
        let (registry, mut engine) = build();
        let _ = engine.workspace_symbols_by_prefix("");
        assert!(!engine.workspace_symbols.borrow().is_empty());
        let root = registry.root_for(&CanonicalUri::from_path("/proj-b/scripts/entities.xml"));
        engine.invalidate_root(root);
        assert!(
            engine.workspace_symbols.borrow().is_empty(),
            "a root purge must not leave cached derivations behind"
        );
        assert_eq!(
            engine.workspace_symbols_by_prefix("hp"),
            engine.workspace_symbols_by_prefix_uncached("hp")
        );
    }

    /// An `entities.xml` edit can move `defs_root()` for every def beneath it, so the cached
    /// root set must not survive it. Moving the anchor up one directory changes what
    /// `defs_root()` answers for `/proj-b/scripts/entity_defs/Avatar.def`, and that is
    /// exactly a change no def edit would ever have announced to the cache.
    #[test]
    fn entities_xml_edit_rederives_the_root_set() {
        let (registry, mut engine) = build();
        assert_eq!(
            engine.workspace_symbol_roots().len(),
            7,
            "baseline: seven entity roots across the two projects"
        );
        // Drop the anchor proj-b's defs were resolving against...
        engine.remove(&key_for(&registry, "/proj-b/scripts/entities.xml"));
        // ...and file a new one one level up. defs_root now answers "/proj-b" for the same
        // def, so the root set is re-derived rather than served from the cache.
        engine.update(
            key_for(&registry, "/proj-b/entities.xml"),
            "<root>\n  <Avatar> scripts/entity_defs/Avatar.def </Avatar>\n</root>\n",
        );
        assert!(
            engine.workspace_symbols.borrow().roots().is_none(),
            "an entities.xml change must not leave a cached root set standing"
        );
        assert_eq!(
            engine.workspace_symbols_by_prefix(""),
            engine.workspace_symbols_by_prefix_uncached(""),
            "the re-derived root set must agree with the uncached walk"
        );
    }
}
