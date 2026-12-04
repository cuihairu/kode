//! SignatureHelp decision core (RUST-140 batch 2): that of src/languageProviders/hover.ts
//! KBEngineSignatureHelpProvider decision chain ported isomorphically -- call-site lexical surface (batch 1
//! python_call_at) -> method declaration resolution (type IR surface: entity ownership/inheritance closure/receiver
//! section gate) -> signature assembly (label/param annotations/documentation/activeParameter).
//!
//! resolution chain aligned with TS `EntityMappingManager.resolveMethodDefinition`:
//! 1. caller python path -> owner triple (kind/name/section, three inference surfaces
//!    isomorphic to TS verbatim); owner kind = `/components/` -> component,
//!    `/interfaces/`→interface、`.py`→entity;
//! 2. candidates = inheritance-closure declarations of the local-domain owner entity def (TS index.methodDefinitions
//!    = the collection surface of the owner entity's resolved semantics; component slot expansion deferred to the wiring batch,
//!    componentSlotName always absent -> the +30 branch does not participate);
//! 3. receiver-section gate (user order 2026-10-21): receiverSection present = hard filter
//!    (mismatched sections are always removed, not down-weighted), applied before scoring; no gate when the section is absent,
//!    the caller's directory section gets a natural +20 bias via scoring;
//! 4. scoring: ownerKind +40 / ownerName +40 / callerSection +20 /
//!    sourceKind local +10 (corpus candidates always declare on this surface); ties broken by normalized def path
//!    lexicographic order, then line number stably (TS localeCompare divergence boundary: corpus paths are all
//!    lowercase ASCII, so byte order matches locale order);
//! 5. local-domain miss and ownerKind==interface && section present -> cross-def full-corpus fallback
//!    (same convention as TS allowCrossDefFallback; interface files without a section do not fall back, preventing misbinding to unrelated
//!    entity declarations).
//!
//! signature assembly aligned with TS formatDefMethodParameter/formatDefMethodSignature:
//! param names argN use the same convention as the stub generator; type annotations come from the builtin direct-lookup surface
//! (resolve_annotation_direct, workspaceRoot='' context; the types.xml/alias.xml
//! registry snapshot chain stays in TS, same honesty boundary as RUST-144), broken chain/unknown does not show `: Any`,
//! name only without typing. documentation three-part concatenation matches TS appendMarkdown byte for byte.
//!
//! resilience surface (RUST-149 crosscut): this surface is synchronous pure functions, zero await/RPC -- stale/cancel/
//! cold dimensions are N/A; the root dimension is pinned by unit tests (after invalidate_root candidates are removed, resolution
//! honestly misses) and pinned closed by def generation replacement.

use std::collections::BTreeMap;

use serde::Serialize;

use crate::def_param_hints::{
    infer_method_section_from_python_file, normalize_file_identity, resolve_annotation_direct,
};
use crate::hover::{category_of, Category, HoverEngine};
use crate::python_call_at::get_python_call_at_position;

// ---------------------------------------------------------------------------
// caller python path identity (isomorphic to entityMappingHelpers)
// ---------------------------------------------------------------------------

/// isomorphic to TS inferOwnerKindFromPythonFile: the normalized lowercase path containing `/components/`
/// -> component, containing `/interfaces/` -> interface, ending with `.py` -> entity.
pub fn infer_owner_kind_from_python_file(python_file: &str) -> Option<&'static str> {
    let normalized = normalize_file_identity(python_file).to_lowercase();
    if normalized.contains("/components/") {
        return Some("component");
    }
    if normalized.contains("/interfaces/") {
        return Some("interface");
    }
    if normalized.ends_with(".py") {
        return Some("entity");
    }
    None
}

/// isomorphic to TS inferOwnerNameFromPythonFile (path.basename(pythonFile, '.py')):
/// last segment stripped of the `.py` suffix; non-.py files returned as-is (same TS basename semantics).
pub fn infer_owner_name_from_python_file(python_file: &str) -> String {
    let base = python_file
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(python_file);
    base.strip_suffix(".py").unwrap_or(base).to_string()
}

// ---------------------------------------------------------------------------
// def method candidate index (type IR surface)
// ---------------------------------------------------------------------------

/// def method declaration candidate (subset of TS IndexedMethodDefinition decision-core fields; component slot
/// expansion deferred to the wiring batch, hence no componentSlotName).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MethodDefCandidate {
    pub def_file: String,
    /// declaration line (1-based, same convention as parser MethodDef.line).
    pub line: u32,
    pub section: &'static str,
    pub exposed: bool,
    pub owner_kind: &'static str,
    /// file name of the declaring def stripped of .def (= same path as TS owner.name).
    pub owner_name: String,
    pub symbol_name: String,
    /// `<Arg>` literal text sequence (annotation parsing happens on the assembly surface, not budgeted here).
    pub declared_args: Vec<String>,
}

impl HoverEngine {
    /// full-corpus def method candidate index: the corpus def view expands base/cell/client per file
    /// in three sections; ownerKind follows the directory segment relative to defs_root (TS definitionSemantics loads by
    /// category directory, same path). Corpus lexicographic order = stable collection order.
    pub(crate) fn method_def_candidates(&self) -> Vec<MethodDefCandidate> {
        let mut out = Vec::new();
        for path in &self.corpus_defs {
            let Some(def) = self.corpus_def(path) else {
                continue;
            };
            let owner_kind = match self.defs_root(path) {
                Some(defs_root) => match category_of(&defs_root, path) {
                    Category::Entity => "entity",
                    Category::Interface => "interface",
                    Category::Component => "component",
                },
                None => "entity",
            };
            let owner_name = path
                .rsplit('/')
                .next()
                .unwrap_or(path)
                .strip_suffix(".def")
                .unwrap_or(path)
                .to_string();
            for (section, methods) in [
                ("BaseMethods", &def.base_methods),
                ("CellMethods", &def.cell_methods),
                ("ClientMethods", &def.client_methods),
            ] {
                for method in methods {
                    out.push(MethodDefCandidate {
                        def_file: path.clone(),
                        line: method.line as u32,
                        section,
                        exposed: method.exposed,
                        owner_kind,
                        owner_name: owner_name.clone(),
                        symbol_name: method.name.clone(),
                        declared_args: method.args.clone(),
                    });
                }
            }
        }
        out
    }

    /// the **path set** of the owner entity def's inheritance-chain closure (local candidate domain; chain_face is the same
    /// walk convention, taking only existing paths: self + parent chain + interfaces + components,
    /// interface defs do not follow Parent, cycles truncated). Owner def not in corpus -> None
    /// (same convention as TS ensureIndexForPythonFile falling empty).
    fn owner_chain_paths(&self, python_file: &str) -> Option<Vec<String>> {
        let owner_name = infer_owner_name_from_python_file(python_file);
        // entity_defs root resolution: python files live under the entities directory tree but usually not in
        // entity_defs, so defs_root returns the entities directory itself -- resolve per the TS
        // layout.entityDefsRoot convention to `{entities_dir}/entity_defs`
        // (the resolution branch of definition.rs entity_defs_root is unreachable for out-of-tree paths,
        // so resolve locally here; this surface's defect is registered without pretending to fix it, belongs to the definition lane).
        let defs_root_dir = self.defs_root(python_file)?;
        let entity_defs = if defs_root_dir.ends_with("/entity_defs") {
            defs_root_dir.clone()
        } else {
            format!("{defs_root_dir}/entity_defs")
        };
        let owner_path = format!("{entity_defs}/{owner_name}.def");
        if !self.corpus_defs.contains(&owner_path) {
            return None;
        }
        Some(self.def_chain_paths(&owner_path))
    }

    /// inheritance-chain closure path set starting from the def path (the walk core of owner_chain_paths;
    /// RUST-139 workspace_symbols shares it). Self + interfaces + components +
    /// parent chain, interface defs do not follow Parent, cycles truncated, only existing corpus paths taken.
    pub(crate) fn def_chain_paths(&self, owner_path: &str) -> Vec<String> {
        self.def_chain_paths_impl(owner_path, true)
    }

    /// closure path set under the effective folding convention (excludes components -- TS
    /// effectiveProperties/effectiveMethodsBySection folding does not fold components; component slots
    /// follow an independent slot surface in workspace_symbols).
    pub(crate) fn def_fold_paths(&self, owner_path: &str) -> Vec<String> {
        self.def_chain_paths_impl(owner_path, false)
    }

    /// self + parent chain (does not fold interfaces/components; interface defs do not follow
    /// Parent). workspace_symbols component slot collection uses it to locate the host chain's Components
    /// section (same convention as TS semantics.components = local + parent chain folding).
    pub(crate) fn parent_chain_paths(&self, owner_path: &str) -> Vec<String> {
        let Some(defs_root) = self.defs_root(owner_path) else {
            return vec![owner_path.to_string()];
        };
        let mut out = Vec::new();
        let mut seen = std::collections::BTreeSet::new();
        let mut current = Some(owner_path.to_string());
        while let Some(cpath) = current {
            if !seen.insert(cpath.clone()) {
                break;
            }
            let Some(cdef) = self.corpus_def(&cpath) else {
                break;
            };
            out.push(cpath.clone());
            let category = category_of(&defs_root, &cpath);
            // interface defs do not follow Parent (engine loadInterfaces convention).
            let parent = match category {
                Category::Interface => None,
                _ => cdef.parent.clone(),
            };
            let Some(parent) = parent.filter(|p| !p.is_empty()) else {
                break;
            };
            let parent_dir = match category {
                Category::Component => format!("{defs_root}/components"),
                _ => defs_root.clone(),
            };
            let parent_path = format!("{parent_dir}/{parent}.def");
            if !self.corpus_defs.contains(&parent_path) {
                break;
            }
            current = Some(parent_path);
        }
        out
    }

    fn def_chain_paths_impl(&self, owner_path: &str, with_components: bool) -> Vec<String> {
        let Some(defs_root) = self.defs_root(owner_path) else {
            return vec![owner_path.to_string()];
        };
        let mut out = Vec::new();
        let mut seen = std::collections::BTreeSet::new();
        let mut current = Some(owner_path.to_string());
        while let Some(cpath) = current {
            if !seen.insert(cpath.clone()) {
                break;
            }
            let Some(cdef) = self.corpus_def(&cpath) else {
                break;
            };
            out.push(cpath.clone());
            let category = category_of(&defs_root, &cpath);
            for name in &cdef.interfaces {
                let candidate = format!("{defs_root}/interfaces/{name}.def");
                if self.corpus_defs.contains(&candidate) && seen.insert(candidate.clone()) {
                    out.push(candidate);
                }
            }
            if with_components {
                for comp in &cdef.components {
                    let Some(name) = &comp.component_type else {
                        continue;
                    };
                    let candidate = format!("{defs_root}/components/{name}.def");
                    if self.corpus_defs.contains(&candidate) && seen.insert(candidate.clone()) {
                        out.push(candidate);
                    }
                }
            }
            // interface defs do not follow Parent (engine loadInterfaces convention).
            let parent = match category {
                Category::Interface => None,
                _ => cdef.parent.clone(),
            };
            let Some(parent) = parent.filter(|p| !p.is_empty()) else {
                break;
            };
            let parent_dir = match category {
                Category::Component => format!("{defs_root}/components"),
                _ => defs_root.clone(),
            };
            let parent_path = format!("{parent_dir}/{parent}.def");
            // seen dedup is left to the loop top (enqueue pushes at the loop top; pre-inserting here would
            // double-insert the parent path, and next round insert false would break directly -- the parent chain would never be enqueued).
            if !self.corpus_defs.contains(&parent_path) || seen.contains(&parent_path) {
                break;
            }
            current = Some(parent_path);
        }
        out
    }
}

// ---------------------------------------------------------------------------
// resolution decision core (TS filterMethodDefinitionsBySection + selectMethodDefinition)
// ---------------------------------------------------------------------------

/// candidate scoring: ownerKind +40 / ownerName +40 / callerSection +20 /
/// sourceKind local +10 (corpus candidates always declare on this surface, always +10). ownerName empty string
/// treated as TS falsy, not counted. The component slot +30 branch enters with the slot expansion batch.
fn score_candidate(
    candidate: &MethodDefCandidate,
    owner_kind: Option<&str>,
    owner_name: &str,
    caller_section: Option<&str>,
) -> u32 {
    let mut score = 0;
    if owner_kind == Some(candidate.owner_kind) {
        score += 40;
    }
    if !owner_name.is_empty() && candidate.owner_name == owner_name {
        score += 40;
    }
    if caller_section == Some(candidate.section) {
        score += 20;
    }
    score += 10;
    score
}

/// method declaration resolution: name match -> receiver-section hard gate (mismatched sections removed, not down-weighted) ->
/// score sorting (descending score; ties by normalized def path lexicographic, then line number) -> first pick.
pub fn resolve_method_definition<'a>(
    candidates: &'a [MethodDefCandidate],
    python_file: &str,
    method_name: &str,
    receiver_section: Option<&str>,
) -> Option<&'a MethodDefCandidate> {
    let owner_kind = infer_owner_kind_from_python_file(python_file);
    let owner_name = infer_owner_name_from_python_file(python_file);
    let caller_section = infer_method_section_from_python_file(python_file);
    let mut scored: Vec<(u32, &MethodDefCandidate)> = candidates
        .iter()
        .filter(|c| c.symbol_name == method_name)
        // receiver-section gate: when receiverSection is present, keep only declarations with a matching section (hard filter).
        .filter(|c| receiver_section.is_none_or(|s| c.section == s))
        .map(|c| {
            (
                score_candidate(c, owner_kind, &owner_name, caller_section),
                c,
            )
        })
        .collect();
    scored.sort_by(|(sa, ca), (sb, cb)| {
        sb.cmp(sa)
            .then_with(|| {
                normalize_file_identity(&ca.def_file).cmp(&normalize_file_identity(&cb.def_file))
            })
            .then_with(|| ca.line.cmp(&cb.line))
    });
    scored.first().map(|(_, c)| *c)
}

// ---------------------------------------------------------------------------
// signature assembly (isomorphic to TS formatDefMethodParameter/formatDefMethodSignature)
// ---------------------------------------------------------------------------

/// param label: has `<Arg>` but no type text or resolution yields Any -> name only (`argN`, does not show
/// `: Any`; ENTITYCALL/PYTHON builtin resolution values are also Any, likewise name only -- TS
/// formatDefMethodParameter's same closure for PYTHON_TYPE_STUB_FALLBACK);
/// other builtin direct-lookup hits -> `argN: type`.
pub fn format_def_method_parameter(arg: &str, index: usize) -> String {
    let trimmed = arg.trim();
    if trimmed.is_empty() {
        return format!("arg{}", index + 1);
    }
    match resolve_annotation_direct(trimmed) {
        Some(annotation) if annotation != "Any" => format!("arg{}: {}", index + 1, annotation),
        _ => format!("arg{}", index + 1),
    }
}

/// signature label: `def <name>(self)` / `def <name>(self, p1, p2)`.
pub fn format_def_method_signature(method_name: &str, parameters: &[String]) -> String {
    if parameters.is_empty() {
        format!("def {method_name}(self)")
    } else {
        format!("def {method_name}(self, {})", parameters.join(", "))
    }
}

/// target surface of the selected declaration (shared by golden and wiring surfaces).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureDefinition {
    pub file: String,
    /// declaration line (1-based).
    pub line: u32,
    pub section: &'static str,
    pub exposed: bool,
}

/// one SignatureHelp decision product (activeParameter depends on cursor position, given
/// separately by clamp_active_parameter; this struct holds only the four position-independent items).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureHelpFace {
    pub label: String,
    pub parameters: Vec<String>,
    pub documentation: String,
    pub definition: SignatureDefinition,
}

/// active param highlight: out-of-range arg index clamped to the last param; zero params always 0 (isomorphic to TS Math.min surface).
pub fn clamp_active_parameter(active_argument: u32, parameter_count: usize) -> u32 {
    if parameter_count == 0 {
        0
    } else {
        active_argument.min(parameter_count as u32 - 1)
    }
}

impl HoverEngine {
    /// SignatureHelp decision core: local inheritance-chain closure resolution -> miss and interface file and section
    /// present -> full-corpus fallback -> signature assembly. Returns None = no signature (same convention as TS location null
    /// convention, provider emits null).
    pub fn signature_help(
        &self,
        python_file: &str,
        method_name: &str,
        receiver_section: Option<&str>,
    ) -> Option<SignatureHelpFace> {
        let owner_kind = infer_owner_kind_from_python_file(python_file);
        let candidates = self.method_def_candidates();
        let selected = {
            let local = self
                .owner_chain_paths(python_file)
                .map(|scope| {
                    let scoped: Vec<MethodDefCandidate> = candidates
                        .iter()
                        .filter(|c| scope.contains(&c.def_file))
                        .cloned()
                        .collect();
                    resolve_method_definition(&scoped, python_file, method_name, receiver_section)
                        .cloned()
                })
                .unwrap_or(None);
            match local {
                Some(selected) => Some(selected),
                // cross-def fallback only for interface files with a section (TS allowCrossDefFallback).
                None if owner_kind == Some("interface") && receiver_section.is_some() => {
                    resolve_method_definition(
                        &candidates,
                        python_file,
                        method_name,
                        receiver_section,
                    )
                    .cloned()
                }
                None => None,
            }
        }?;
        let parameters: Vec<String> = selected
            .declared_args
            .iter()
            .enumerate()
            .map(|(index, arg)| format_def_method_parameter(arg, index))
            .collect();
        let mut documentation = format!("此调用是实体 def 声明的 {} 方法", selected.section);
        if let Some(receiver) = receiver_section {
            documentation.push_str(&format!("(接收者 self.{receiver})"));
        }
        if selected.exposed {
            documentation.push_str(" · **Exposed**: 可被客户端远程调用");
        }
        Some(SignatureHelpFace {
            label: format_def_method_signature(method_name, &parameters),
            parameters,
            documentation,
            definition: SignatureDefinition {
                file: selected.def_file.clone(),
                line: selected.line,
                section: selected.section,
                exposed: selected.exposed,
            },
        })
    }
}

// ---------------------------------------------------------------------------
// golden (Rust-side truth; TS side recomputed by tests/kodeSignatureHelpParity.test.ts)
// ---------------------------------------------------------------------------

pub const SIGNATURE_GOLDEN_REL_PATH: &str =
    "crates/kode-server/tests/golden/signature-help-parity.json";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GoldenDump {
    generator: &'static str,
    file_count: usize,
    /// full-set probe (positions per line = line UTF-16 length + 1; same convention as batch 1 probing).
    probe_count: usize,
    /// batch 1 lexical hit full set (same value as python-call-at golden hitCount, reconciliation anchor).
    hit_count: usize,
    /// hit positions that resolve a signature (= sum of activations).
    resolved_count: usize,
    files: Vec<GoldenFile>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GoldenFile {
    file: String,
    probe_count: usize,
    hit_count: usize,
    entries: Vec<GoldenEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GoldenEntry {
    /// call line (1-based).
    line: u32,
    call: GoldenCallRef,
    help: SignatureHelpFace,
    /// hit positions covered by this call group (character ascending).
    activations: Vec<GoldenActivation>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GoldenCallRef {
    method_name: String,
    section: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GoldenActivation {
    character: usize,
    active_argument: u32,
    active_parameter: u32,
}

/// per corpus python file, per line, per position: batch 1 lexical hit -> decision-core resolution; hit group
/// (line, method name, receiver section) records one entry, the four signature items take the group's first resolution (intra-group determinism:
/// resolution depends only on python file + method name + section), activations recorded per position
/// activeArgument->activeParameter highlight. Unresolved hits are not recorded (reconciliation relies on
/// the hitCount/resolvedCount difference; TS-side recomputation of unresolved positions must fall empty likewise).
pub fn dump_signature_help_golden(repo_root: &std::path::Path) -> String {
    use kode_parser::json::{collect_corpus, PARITY_CORPORA};

    let py_corpus = crate::python_call_at::collect_python_corpus(repo_root);
    let files = collect_corpus(repo_root, PARITY_CORPORA);
    let registry = crate::golden_corpus::corpus_registry();
    let mut engine = HoverEngine::new();
    for (path, (_kind, text)) in &files {
        engine.update(crate::golden_corpus::corpus_key(&registry, path), text);
    }
    let mut dump = GoldenDump {
        generator: "kode-server dump-signature-help-golden",
        file_count: py_corpus.len(),
        probe_count: 0,
        hit_count: 0,
        resolved_count: 0,
        files: Vec::new(),
    };
    for (path, text) in &py_corpus {
        let mut golden_file = GoldenFile {
            file: path.clone(),
            probe_count: 0,
            hit_count: 0,
            entries: Vec::new(),
        };
        // group key: (line, method name, receiver section); first-seen signature in group + per-position activations.
        let mut groups: BTreeMap<(u32, String, Option<&'static str>), GroupAcc> = BTreeMap::new();
        for (idx, raw_line) in text.split('\n').enumerate() {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            let units: Vec<u16> = line.encode_utf16().collect();
            golden_file.probe_count += units.len() + 1;
            for character in 0..=units.len() {
                let Some(call) = get_python_call_at_position(line, character) else {
                    continue;
                };
                golden_file.hit_count += 1;
                let face = engine.signature_help(path, &call.method_name, call.section);
                let Some(face) = face else {
                    continue;
                };
                let key = (idx as u32 + 1, call.method_name.clone(), call.section);
                let group = groups.entry(key).or_insert(GroupAcc {
                    face,
                    activations: Vec::new(),
                });
                group.activations.push(GoldenActivation {
                    character,
                    active_argument: call.active_argument,
                    active_parameter: clamp_active_parameter(
                        call.active_argument,
                        group.face.parameters.len(),
                    ),
                });
            }
        }
        dump.probe_count += golden_file.probe_count;
        dump.hit_count += golden_file.hit_count;
        for ((line, method_name, section), group) in groups {
            dump.resolved_count += group.activations.len();
            golden_file.entries.push(GoldenEntry {
                line,
                call: GoldenCallRef {
                    method_name,
                    section,
                },
                help: group.face,
                activations: group.activations,
            });
        }
        dump.files.push(golden_file);
    }
    serde_json::to_string_pretty(&dump).expect("serialize")
}

struct GroupAcc {
    face: SignatureHelpFace,
    activations: Vec<GoldenActivation>,
}

// ---------------------------------------------------------------------------
// unit pins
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
    /// same-name method in both sections: cell section first (collection order), base section after -- the section gate is a hard filter, not down-weighting.
    const A_AVATAR_SECTIONS: &str = "<root>\n  <CellMethods>\n    <onRpc>\n      <Arg> UINT32 </Arg>\n    </onRpc>\n  </CellMethods>\n  <BaseMethods>\n    <onRpc>\n      <Arg> INT8 </Arg>\n      <Arg> STRING </Arg>\n    </onRpc>\n    <onExposed>\n      <Exposed>true</Exposed>\n    </onExposed>\n  </BaseMethods>\n</root>\n";
    /// interface declaration (closure folded in via <Interfaces>).
    const A_ROLE: &str = "<root>\n  <BaseMethods>\n    <onRoleRpc>\n      <Arg> UINT32 </Arg>\n    </onRoleRpc>\n  </BaseMethods>\n</root>\n";
    const A_IFACE_AVATAR: &str =
        "<root>\n  <Interfaces>\n    <interface> ROLE </interface>\n  </Interfaces>\n</root>\n";
    /// same-name entity across roots, only the base section declares (used for local isolation/tie-break scenarios).
    const B_ENTITIES: &str =
        "<root>\n  <Avatar> scripts/entity_defs/Avatar.def </Avatar>\n</root>\n";
    const B_AVATAR: &str = "<root>\n  <BaseMethods>\n    <onRpc>\n      <Arg> UINT64 </Arg>\n    </onRpc>\n  </BaseMethods>\n</root>\n";

    fn build() -> (RootRegistry, HoverEngine) {
        let registry = registry();
        let mut engine = HoverEngine::new();
        for (path, text) in [
            ("/proj-a/scripts/entities.xml", A_ENTITIES),
            ("/proj-a/scripts/entity_defs/Avatar.def", A_AVATAR_SECTIONS),
            ("/proj-a/scripts/entity_defs/interfaces/ROLE.def", A_ROLE),
            (
                "/proj-a/scripts/entity_defs/AvatarIface.def",
                A_IFACE_AVATAR,
            ),
            ("/proj-b/scripts/entities.xml", B_ENTITIES),
            ("/proj-b/scripts/entity_defs/Avatar.def", B_AVATAR),
        ] {
            engine.update(key_for(&registry, path), text);
        }
        (registry, engine)
    }

    fn py_path(dir: &str, stem: &str) -> String {
        format!("/proj-a/scripts/{dir}/{stem}.py")
    }

    /// the section gate is a hard filter (user order 2026-10-21): when receiverSection is present, mismatched
    /// declarations never enter scoring -- for a same-owner same-name method in both sections, a base request keeps only the base section,
    /// a cell request keeps only the cell section.
    #[test]
    fn section_gate_hard_filters_before_scoring() {
        let (_registry, engine) = build();
        let py = py_path("base", "Avatar");
        let face = engine
            .signature_help(&py, "onRpc", Some("BaseMethods"))
            .expect("base 段命中");
        assert_eq!(face.definition.section, "BaseMethods");
        assert_eq!(face.parameters, vec!["arg1: int", "arg2: str"]);
        let face = engine
            .signature_help(&py, "onRpc", Some("CellMethods"))
            .expect("cell 段命中");
        assert_eq!(face.definition.section, "CellMethods");
        assert_eq!(face.parameters, vec!["arg1: int"]);
    }

    /// no gate when the section is absent: the caller directory section gets a natural +20 bias via scoring (cell declarations come
    /// earlier in collection order, yet the base bias still selects the base section -- proving it is scoring, not collection order).
    #[test]
    fn caller_section_bias_without_receiver_gate() {
        let (_registry, engine) = build();
        let py = py_path("base", "Avatar");
        let face = engine
            .signature_help(&py, "onRpc", None)
            .expect("无段请求命中");
        assert_eq!(face.definition.section, "BaseMethods");
    }

    /// local isolation: same-name entity declarations across roots do not enter local candidates (the owner closure domain contains only the local
    /// root inheritance chain).
    #[test]
    fn local_scope_excludes_cross_root_same_name_decl() {
        let (_registry, engine) = build();
        let py = py_path("base", "Avatar");
        let face = engine
            .signature_help(&py, "onRpc", Some("BaseMethods"))
            .expect("本域命中");
        assert_eq!(
            face.definition.file, "/proj-a/scripts/entity_defs/Avatar.def",
            "跨 root 同名实体声明不进本域候选"
        );
    }

    /// inheritance-chain closure: interface declarations folded into the local domain (entity <Interfaces> -> interfaces/ROLE.def
    /// BaseMethods declarations are resolvable).
    #[test]
    fn interface_closure_decl_resolves_locally() {
        let (_registry, engine) = build();
        let py = py_path("base", "AvatarIface");
        let face = engine
            .signature_help(&py, "onRoleRpc", Some("BaseMethods"))
            .expect("接口闭包命中");
        assert_eq!(
            face.definition.file,
            "/proj-a/scripts/entity_defs/interfaces/ROLE.def"
        );
        assert_eq!(face.parameters, vec!["arg1: int"]);
    }

    /// fallback gate arm one: interface file but no section (TS allowCrossDefFallback requires
    /// !!section) -> after local miss, no fallback, honest None (onRpc is declared in Avatar.def,
    /// not inside the ROLE closure).
    #[test]
    fn interface_python_without_section_never_falls_back() {
        let (_registry, engine) = build();
        let py = "/proj-a/scripts/interfaces/ROLE.py";
        assert!(engine.signature_help(py, "onRpc", None).is_none());
    }

    /// fallback gate arm two: interface file + section present + owner def not in corpus -> full-corpus fallback
    /// hit (GHOST.def missing, falls back to an Avatar.def declaration outside the local domain).
    #[test]
    fn interface_owner_def_missing_falls_back_globally() {
        let (_registry, engine) = build();
        let py = "/proj-a/scripts/base/interfaces/GHOST.py";
        let face = engine
            .signature_help(py, "onRpc", Some("BaseMethods"))
            .expect("跨 def 回退命中");
        assert_eq!(
            face.definition.file,
            "/proj-a/scripts/entity_defs/Avatar.def"
        );
        assert_eq!(face.definition.section, "BaseMethods");
    }

    /// positive anchor: interface file + section present + owner def in corpus (ROLE.def) -> local
    /// self-hit, not a fallback arm (clearly separated from the fallback arm).
    #[test]
    fn interface_python_with_own_def_resolves_locally() {
        let (_registry, engine) = build();
        let py = "/proj-a/scripts/base/interfaces/ROLE.py";
        let face = engine
            .signature_help(py, "onRoleRpc", Some("BaseMethods"))
            .expect("接口文件本域命中");
        assert_eq!(
            face.definition.file,
            "/proj-a/scripts/entity_defs/interfaces/ROLE.def"
        );
    }

    /// resolve level: tied candidates broken by normalized def path lexicographic order (same-name entities in two roots
    /// same section same name, score equally 50, paths /proj-a < /proj-b).
    #[test]
    fn tie_break_normalized_path_then_line() {
        let (_registry, engine) = build();
        let candidates = engine.method_def_candidates();
        let py = "/other/anonymous.py";
        let picked = resolve_method_definition(&candidates, py, "onRpc", Some("BaseMethods"))
            .expect("平分取路径序首");
        assert_eq!(
            picked.def_file, "/proj-a/scripts/entity_defs/Avatar.def",
            "同分按规范化路径字典序,proj-a 先"
        );
    }

    /// line-number tie-break: duplicate declarations in the same file and section (corpus allows duplicate tags), same path ties by line number.
    #[test]
    fn tie_break_line_within_same_file() {
        let candidate = |line: u32| MethodDefCandidate {
            def_file: "/p/entity_defs/Avatar.def".into(),
            line,
            section: "BaseMethods",
            exposed: false,
            owner_kind: "entity",
            owner_name: "Avatar".into(),
            symbol_name: "onRpc".into(),
            declared_args: vec![],
        };
        let candidates = vec![candidate(9), candidate(3)];
        let picked =
            resolve_method_definition(&candidates, "/p/base/Avatar.py", "onRpc", None).unwrap();
        assert_eq!(picked.line, 3);
    }

    /// owner attribution scoring: both ownerKind/ownerName hit outweighs directory-section hit (a same method declared in
    /// another's def; a request from Aut olar.py selects the self-name def rather than a section-consistent declaration from another).
    #[test]
    fn owner_match_beats_section_only_match() {
        let candidates = vec![
            MethodDefCandidate {
                def_file: "/p/entity_defs/Monster.def".into(),
                line: 2,
                section: "BaseMethods",
                exposed: false,
                owner_kind: "entity",
                owner_name: "Monster".into(),
                symbol_name: "onRpc".into(),
                declared_args: vec![],
            },
            MethodDefCandidate {
                def_file: "/p/entity_defs/Avatar.def".into(),
                line: 7,
                section: "CellMethods",
                exposed: false,
                owner_kind: "entity",
                owner_name: "Avatar".into(),
                symbol_name: "onRpc".into(),
                declared_args: vec![],
            },
        ];
        // no receiver-section gate (section absent): Monster has callerSection +20, Avatar has
        // ownerName +40 -- owner attribution wins.
        let picked =
            resolve_method_definition(&candidates, "/p/base/Avatar.py", "onRpc", None).unwrap();
        assert_eq!(picked.owner_name, "Avatar");
    }

    /// activeParameter clamping: out-of-range clamped to the last param; zero params always 0.
    #[test]
    fn active_parameter_clamps() {
        assert_eq!(clamp_active_parameter(0, 2), 0);
        assert_eq!(clamp_active_parameter(5, 2), 1);
        assert_eq!(clamp_active_parameter(3, 0), 0);
    }

    /// assembly surface: Exposed tail note + receiver-section note byte for byte; zero-param label closure.
    #[test]
    fn documentation_composition_matches_ts_fragments() {
        let (_registry, engine) = build();
        let py = py_path("base", "Avatar");
        let face = engine
            .signature_help(&py, "onExposed", Some("BaseMethods"))
            .expect("命中");
        assert_eq!(
            face.documentation,
            "此调用是实体 def 声明的 BaseMethods 方法(接收者 self.BaseMethods) · **Exposed**: 可被客户端远程调用"
        );
        assert_eq!(face.label, "def onExposed(self)");
    }

    /// param annotation boundary: builtin hit types it (arg1: int); broken chain/unknown shows only the name without Any
    /// (same convention as the three TS hint surfaces); empty type text shows only the name; label concatenation.
    #[test]
    fn parameter_annotation_boundaries() {
        assert_eq!(format_def_method_parameter("UINT32", 0), "arg1: int");
        assert_eq!(format_def_method_parameter("STRING", 0), "arg1: str");
        assert_eq!(format_def_method_parameter("NOT_A_TYPE", 0), "arg1");
        assert_eq!(format_def_method_parameter("", 1), "arg2");
        assert_eq!(format_def_method_parameter("  ", 0), "arg1");
        assert_eq!(
            format_def_method_signature("onRpc", &["arg1: int".into()]),
            "def onRpc(self, arg1: int)"
        );
        assert_eq!(format_def_method_signature("onRpc", &[]), "def onRpc(self)");
    }

    /// RUST-149 crosscut (root dimension): after root removal fan-out, candidates are removed and resolution honestly misses,
    /// no false cross-root residual report.
    #[test]
    fn root_removal_drops_resolution() {
        let (registry, mut engine) = build();
        let py = py_path("base", "Avatar");
        assert!(engine
            .signature_help(&py, "onRpc", Some("BaseMethods"))
            .is_some());
        engine.invalidate_root(registry.root_for(&CanonicalUri::from_path("/proj-a/x.def")));
        assert!(
            engine
                .signature_help(&py, "onRpc", Some("BaseMethods"))
                .is_none(),
            "撤根后本域声明消失,解析如实 miss"
        );
    }

    /// RUST-149 crosscut (stale-surface replacement pin): a same-path def generation swap swaps the signature, zero stale
    /// residency; stale/cancel/cold are N/A for this surface -- synchronous pure functions with zero await/RPC, see module
    /// header note.
    #[test]
    fn def_update_swaps_signature_same_path() {
        let (registry, mut engine) = build();
        let py = py_path("base", "Avatar");
        let before = engine
            .signature_help(&py, "onRpc", Some("BaseMethods"))
            .expect("初版命中");
        assert_eq!(before.parameters, vec!["arg1: int", "arg2: str"]);
        let updated = "<root>\n  <BaseMethods>\n    <onRpc>\n      <Arg> STRING </Arg>\n    </onRpc>\n  </BaseMethods>\n</root>\n";
        engine.update(
            key_for(&registry, "/proj-a/scripts/entity_defs/Avatar.def"),
            updated,
        );
        let after = engine
            .signature_help(&py, "onRpc", Some("BaseMethods"))
            .expect("换代命中");
        assert_eq!(after.parameters, vec!["arg1: str"]);
    }
}
