//! Knowledge index orchestration (KODE-MCP-KB-002 P2): Tantivy BM25, SQLite,
//! notify incremental updates, BLAKE3 content addressing, git-state awareness,
//! and unified `search` routing (design doc §6/§8/§9).
//!
//! Routing (design doc §8): exact symbols / types / config keys hit the
//! structure index (SQLite name lookup) with no BM25 scan; term queries hit
//! the BM25 inverted index (Tantivy); natural-language queries would consult
//! the pluggable vector module — the [`SemanticRetriever`] seam is filled by
//! `vector_index::DeterministicVectorRetriever` (feature hashing over the
//! AST-derived nodes, registered at construction) and honestly reports
//! "not configured" only if a caller clears it.
//!
//! Incremental updates (design doc §9): a notify watcher marks touched files
//! (visible via `dirtyPending`), and each reconcile runs a bounded BLAKE3
//! hash sweep — unchanged files are skipped (content-addressed dedup), and
//! git-ignored/generated paths are never indexed (batch `git check-ignore`).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use notify::Watcher;
use serde_json::{json, Value};

use crate::extract;
use crate::fts::FtsIndex;
use crate::git_state;
use crate::kb::AssetKnowledge;
use crate::nodes::{content_hash, IndexNode, Reference};
use crate::store::KbStore;

/// Noise directories never indexed (design doc §9 read-only index).
const SKIP_COMMON: &[&str] = &[
    "target",
    "node_modules",
    ".git",
    ".kbengine",
    ".vscode-test",
    "dist",
    "out",
    "build",
    "vendor",
    "third_party",
];

/// Cap for excel-cell reference edges (deterministic row order, overflow
/// dropped) so a pathological table cannot flood the edge table.
const MAX_EXCEL_REF_EDGES: usize = 4000;

/// get_dependencies traversal bounds (design doc §7: bounded affected range,
/// truncation reported — never silently cut).
pub const MAX_DEP_DEPTH: usize = 6;
pub const MAX_DEP_NODES: usize = 256;

/// P3 seam: pluggable vector semantic retrieval. Filled by the
/// deterministic feature-hashing module (registered at construction); a caller
/// may replace it and NL queries fuse its results with BM25.
pub trait SemanticRetriever: Send + Sync + std::fmt::Debug {
    fn name(&self) -> &'static str;
    fn retrieve(&self, query: &str, limit: usize) -> Result<Vec<(String, f32)>, String>;
}

/// Which retrieval route to take.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Route {
    #[default]
    Auto,
    Exact,
    Bm25,
}

#[derive(Debug, Clone, Default)]
pub struct SearchOptions {
    pub format: Option<String>,
    pub kind: Option<String>,
    pub limit: usize,
    pub route: Route,
}

/// Result of one reconcile sweep (index_status face).
#[derive(Debug, Clone, Default)]
pub struct ReconcileStats {
    pub files_scanned: usize,
    pub added: usize,
    pub changed: usize,
    pub removed: usize,
    pub unchanged: usize,
    pub ignored_by_git: usize,
    pub git_available: bool,
    pub extract_errors: usize,
    /// This sweep's own incompleteness face (KODE-FULL-006): collection truncation + directory/metadata read
    /// failures. When coverage is incomplete the removal face degrades to per-path confirmation; sweep gaps are never treated as deletions.
    pub scan_truncated: bool,
    pub scan_errors: usize,
    /// A collected file on disk that this sweep did not cover (truncation/transient read failure; the old node is kept).
    pub coverage_gaps: usize,
    /// A collected file whose stat is inaccessible (old node kept, the gap reported honestly).
    pub inaccessible: usize,
    /// A file extracted successfully but whose structure/full-text publish failed (KODE-FULL-007: the hash is not committed,
    /// the next round retries it as changed).
    pub publish_errors: usize,
    pub errors: Vec<String>,
    pub elapsed_ms: u128,
}

impl ReconcileStats {
    /// This sweep's coverage is incomplete (truncation/scan error/coverage gap/inaccessible): the removal
    /// and "clean full-sweep" conclusions are untrustworthy, the status face must expose it honestly.
    fn coverage_incomplete(&self) -> bool {
        self.scan_truncated
            || self.scan_errors > 0
            || self.coverage_gaps > 0
            || self.inaccessible > 0
    }

    fn to_value(&self) -> Value {
        json!({
            "filesScanned": self.files_scanned,
            "added": self.added,
            "changed": self.changed,
            "removed": self.removed,
            "unchanged": self.unchanged,
            "ignoredByGit": self.ignored_by_git,
            "gitAvailable": self.git_available,
            "extractErrors": self.extract_errors,
            "scanTruncated": self.scan_truncated,
            "scanErrors": self.scan_errors,
            "coverageGaps": self.coverage_gaps,
            "inaccessibleFiles": self.inaccessible,
            "coverageIncomplete": self.coverage_incomplete(),
            "publishErrors": self.publish_errors,
            "errors": self.errors,
            "elapsedMs": self.elapsed_ms,
        })
    }
}

/// A single BLAKE3-content-addressed file in the index.
#[derive(Debug, Clone)]
struct FileEntry {
    rel_path: String,
    abs_path: PathBuf,
    blake3: String,
    ext: String,
}

/// One sweep's view of the disk, with coverage honesty (KODE-FULL-006):
/// `truncated`/`scan_errors` mean the file list is NOT the full disk truth —
/// callers must not treat missing-from-scan as deleted.
#[derive(Debug, Default)]
struct ScanView {
    entries: Vec<FileEntry>,
    truncated: bool,
    scan_errors: usize,
}

/// Background reconcile worker state (KODE-FULL-005; status's autoReconcile face).
#[derive(Debug, Default)]
struct AutoReconcileState {
    active: bool,
    running: bool,
    pending_retry: bool,
    consecutive_failures: u32,
}

/// Worker tick: watcher events arrive in clusters (an editor save = create/modify/close),
/// each tick checks dirty once and runs one bounded reconcile round when set.
const WORKER_TICK: std::time::Duration = std::time::Duration::from_millis(1500);

/// The consecutive-retry cap after a publish failure: still failing hangs in the failed state awaiting the next change event.
const WORKER_MAX_RETRIES: u32 = 3;

/// The index: SQLite structure store + Tantivy BM25 + notify watcher.
pub struct KnowledgeIndex {
    root: PathBuf,
    project: String,
    /// Arc: the P3 vector module holds a reader handle on the same store.
    store: Arc<KbStore>,
    fts: FtsIndex,
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
    dirty: Arc<Mutex<HashSet<String>>>,
    last_stats: Mutex<ReconcileStats>,
    vector: Mutex<Option<Arc<dyn SemanticRetriever>>>,
    /// Serializes manual build/reconcile against the background worker (KODE-FULL-005).
    reconcile_gate: Mutex<()>,
    /// The attached model cache: refreshed same-generation after a reconcile full publish succeeds (KODE-FULL-005).
    model_cache: Mutex<Option<Arc<RwLock<AssetKnowledge>>>>,
    auto: Mutex<AutoReconcileState>,
}

impl std::fmt::Debug for KnowledgeIndex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KnowledgeIndex")
            .field("root", &self.root)
            .field("project", &self.project)
            .field("store", &self.store)
            .field("fts", &self.fts)
            .finish_non_exhaustive()
    }
}

fn is_skip_component(path: &Path) -> bool {
    path.components().any(|c| {
        c.as_os_str()
            .to_str()
            .map(|s| SKIP_COMMON.contains(&s))
            .unwrap_or(false)
    })
}

/// Stale-dir sweep TTL in hours: `KODE_KB_INDEX_TEMP_TTL_HOURS`,
/// default 168 (7 days); 0 = explicitly disable the sweep.
const KB_INDEX_TEMP_TTL_ENV: &str = "KODE_KB_INDEX_TEMP_TTL_HOURS";
const KB_INDEX_TEMP_TTL_DEFAULT_HOURS: u64 = 168;

fn parse_ttl_hours(raw: Option<&str>) -> u64 {
    raw.and_then(|v| v.parse().ok())
        .unwrap_or(KB_INDEX_TEMP_TTL_DEFAULT_HOURS)
}

/// Sweep-on-open: a `{16hex}-{pid}` dir is stale when its pid is dead and
/// its mtime predates the TTL cutoff. Live-pid dirs are never swept (/proc
/// liveness belt — an idle long-lived session must not lose its index to
/// another process). Returns the removed count; failures are skipped
/// honestly and never fatal.
fn sweep_stale_temp_dirs(base: &Path) -> usize {
    let ttl_hours = parse_ttl_hours(std::env::var(KB_INDEX_TEMP_TTL_ENV).ok().as_deref());
    if ttl_hours == 0 {
        return 0;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    sweep_stale_dirs_at(base, now.saturating_sub(ttl_hours.saturating_mul(3600)))
}

/// Cutoff-injected variant (dir mtimes cannot be backdated portably, so
/// tests pass the cutoff directly): remove only when mtime < cutoff AND the
/// pid is dead.
fn sweep_stale_dirs_at(base: &Path, cutoff_secs: u64) -> usize {
    let Ok(entries) = std::fs::read_dir(base) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let Some(pid) = dir_pid(name) else {
            continue;
        };
        if pid_alive(pid) {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() < cutoff_secs)
            .unwrap_or(false);
        if stale && std::fs::remove_dir_all(entry.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Trailing `-pid` of a dir name (key = 16 hex chars, the root_key form).
fn dir_pid(name: &str) -> Option<u32> {
    let (key, pid) = name.rsplit_once('-')?;
    let key_is_hex = key.len() == 16 && key.chars().all(|c| c.is_ascii_hexdigit());
    if key_is_hex {
        pid.parse().ok()
    } else {
        None
    }
}

/// Liveness belt: Linux checks /proc (pid 0 has no entry = deterministically
/// dead). Other platforms cannot check process liveness without unsafe OS
/// APIs, so they conservatively preserve candidate directories.
#[cfg(target_os = "linux")]
fn pid_alive(pid: u32) -> bool {
    std::path::Path::new("/proc").join(pid.to_string()).exists()
}

#[cfg(not(target_os = "linux"))]
fn pid_alive(_pid: u32) -> bool {
    true
}

impl KnowledgeIndex {
    /// Open the index over `root`. Persistent state lives in the system temp
    /// dir (keyed by the canonical root), keeping the user's tree clean; the
    /// directory is per-process to avoid cross-process SQLite contention when
    /// several MCP servers index the same root concurrently.
    pub fn open(root: &Path) -> Result<KnowledgeIndex, String> {
        let base = std::env::temp_dir().join("kode-mcp-kb-index");
        // todo 2026-11-25 audit residual: per-pid dirs are never removed at
        // process exit and accumulate in the system temp dir without bound.
        // Sweep stale dirs on the open path (production `open` face only;
        // tests pin their own dirs via `open_at` and are never swept).
        // Sweep failures are non-fatal — cleanup must never block opening.
        sweep_stale_temp_dirs(&base);
        let dir = base.join(format!(
            "{}-{}",
            crate::nodes::root_key(root),
            std::process::id()
        ));
        Self::open_at(root, &dir)
    }

    /// Open at an explicit directory (unit/integration tests control it).
    pub fn open_at(root: &Path, dir: &Path) -> Result<KnowledgeIndex, String> {
        let store = Arc::new(KbStore::open(&dir.join("kb.sqlite")).or_else(|e| {
            // Read-only tree or unwritable temp: degrade to memory, honestly.
            KbStore::in_memory().map_err(|m| format!("{e}; memory fallback also failed: {m}"))
        })?);
        let vector_store = store.clone();
        let fts = FtsIndex::open(&dir.join("tantivy"))?;
        let project = root
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("project")
            .to_string();
        let index = KnowledgeIndex {
            root: root.to_path_buf(),
            project,
            store,
            fts,
            watcher: Mutex::new(None),
            dirty: Arc::new(Mutex::new(HashSet::new())),
            last_stats: Mutex::new(ReconcileStats::default()),
            vector: Mutex::new(None),
            reconcile_gate: Mutex::new(()),
            model_cache: Mutex::new(None),
            auto: Mutex::new(AutoReconcileState::default()),
        };
        // P3 vector slot (design doc §12): registered at construction so every
        // open index has it — no caller opt-in. Deterministic feature hashing
        // over the AST-derived nodes: no model, no network, source never
        // leaves the machine. See vector_index.rs for the honest boundary.
        index.set_vector_retriever(Arc::new(
            crate::vector_index::DeterministicVectorRetriever::new(vector_store),
        ));
        Ok(index)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Register a P3 vector retriever (fused on NL queries).
    pub fn set_vector_retriever(&self, retriever: Arc<dyn SemanticRetriever>) {
        *self.vector.lock().expect("vector lock") = Some(retriever);
    }

    /// Files that will be considered by the sweep, in deterministic order,
    /// with the extension group they belong to. Coverage failures (collection
    /// truncation, directory/metadata/read errors) are counted and reported
    /// instead of being silently treated as "not on disk" (KODE-FULL-006).
    fn scan_files(&self) -> ScanView {
        let root = &self.root;
        let mut paths: Vec<(PathBuf, String)> = Vec::new();
        let mut truncated = false;
        let mut scan_errors = 0usize;
        let mut push_scan = |exts: &[&str], roots: &[PathBuf]| {
            for ext in exts {
                let scan = crate::bounded_scan::collect(roots, ext, SKIP_COMMON, 5000);
                truncated |= scan.truncated;
                scan_errors += scan.errors;
                for p in scan.files {
                    paths.push((p, ext.to_string()));
                }
            }
        };
        push_scan(&["md"], std::slice::from_ref(root));
        push_scan(&["py"], &[root.join("scripts")]);
        push_scan(
            &["xlsx", "xlsm", "xls", "ods", "xlsb", "csv"],
            std::slice::from_ref(root),
        );
        // def/xml under scripts (def files + types/alias/entities xml).
        push_scan(&["def", "xml"], &[root.join("scripts")]);
        // KB-003: AI/nav JSON configs and Tiled maps live in asset dirs
        // (res/ etc.), so they scan the whole root — routed to their own
        // adapters by extension, never into the def/xml model parse (the
        // model scan above stays scripts-only).
        push_scan(&["json"], std::slice::from_ref(root));
        push_scan(&["tmx"], std::slice::from_ref(root));
        // Deterministic order + dedup (a file matches one extension).
        paths.sort();
        paths.dedup();
        let mut out = Vec::new();
        for (abs, ext) in paths {
            let meta = match std::fs::metadata(&abs) {
                Ok(m) => m,
                Err(_) => {
                    scan_errors += 1;
                    continue;
                }
            };
            // Policy exclusions (not errors): non-files and >1MB inputs are
            // deliberately not indexed.
            if !meta.is_file() || meta.len() > 1_000_000 {
                continue;
            }
            let bytes = match std::fs::read(&abs) {
                Ok(b) => b,
                Err(_) => {
                    scan_errors += 1;
                    continue;
                }
            };
            let rel = crate::nodes::rel_path(root, &abs);
            out.push(FileEntry {
                rel_path: rel,
                abs_path: abs,
                blake3: content_hash(&bytes),
                ext,
            });
        }
        ScanView {
            entries: out,
            truncated,
            scan_errors,
        }
    }

    /// Full incremental sweep: BLAKE3 diff + per-file re-extraction. Files
    /// git-ignored are never indexed. Content-addressed dedup skips
    /// unchanged files. def/xml nodes come from a freshly parsed model,
    /// loaded here so the sweep always sees the on-disk truth.
    ///
    /// KODE-FULL-006: a stored path missing from this sweep is only removed
    /// after per-path confirmation (git-ignored / stat NotFound / became a
    /// directory or over-size policy exclusion) — truncation and transient
    /// read failures keep the old nodes and surface `coverageIncomplete`.
    /// KODE-FULL-007: content hashes commit ONLY after the structure and FTS
    /// stores both published; a failed round keeps the last-success
    /// generation so the next sweep retries instead of skipping as unchanged.
    /// KODE-FULL-008: git eligibility is one set everywhere — new files skip,
    /// indexed-then-ignored files are explicitly evicted, and the model
    /// rebuild only replaces eligible def/xml files.
    pub fn reconcile(&self) -> ReconcileStats {
        // Serializes manual build against the background worker (KODE-FULL-005).
        let _gate = self.reconcile_gate.lock().expect("reconcile gate");
        let started = std::time::Instant::now();
        // Take this round's batch; new events for the same path during the sweep can still enter the next round.
        self.dirty.lock().expect("dirty lock").clear();
        let view = self.scan_files();
        let entries = view.entries;
        let disk: HashSet<String> = entries.iter().map(|e| e.rel_path.clone()).collect();
        let stored = self.store.file_hashes();
        let mut stats = ReconcileStats {
            files_scanned: entries.len(),
            scan_truncated: view.truncated,
            scan_errors: view.scan_errors,
            ..Default::default()
        };

        // Git ignore state: batch check-ignore over all candidates.
        let cands: Vec<PathBuf> = entries.iter().map(|e| e.abs_path.clone()).collect();
        let git = git_state::probe(&self.root, &cands);
        stats.git_available = git.available;
        stats.ignored_by_git = git.ignored.len();

        // The eligibility set (KODE-FULL-008): ignored paths never enter the index — new files are skipped,
        // collected files that become ignored are evicted explicitly, and model rebuilds use the same set at the same source.
        let eligible: HashSet<String> = disk
            .iter()
            .filter(|p| !(git.available && git.ignored.contains(*p)))
            .cloned()
            .collect();

        let mut changed_files: Vec<FileEntry> = Vec::new();
        for e in &entries {
            if !eligible.contains(&e.rel_path) {
                continue; // never index gitignored/generated paths
            }
            match stored.get(&e.rel_path) {
                Some(hash) if hash == &e.blake3 => stats.unchanged += 1,
                Some(_) => {
                    stats.changed += 1;
                    changed_files.push(e.clone());
                }
                None => {
                    stats.added += 1;
                    changed_files.push(e.clone());
                }
            }
        }

        // Removals (frees ids before re-insert) — confirmed paths only.
        let mut to_remove: Vec<String> = Vec::new();
        for path in stored.keys() {
            if eligible.contains(path) {
                continue;
            }
            if git.available && git.ignored.contains(path) {
                // Explicit eviction: a collected path that became ignored (KODE-FULL-008).
                stats.removed += 1;
                to_remove.push(path.clone());
                continue;
            }
            match std::fs::metadata(self.root.join(path)) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    stats.removed += 1;
                    to_remove.push(path.clone());
                }
                Err(_) => {
                    // Inaccessible: keep the old node, report the gap honestly.
                    stats.inaccessible += 1;
                }
                Ok(meta) if meta.is_file() && meta.len() <= 1_000_000 => {
                    // On disk but not swept this round (truncation/transient read failure): keep the old node.
                    stats.coverage_gaps += 1;
                }
                Ok(_) => {
                    // Now a directory or over 1MB: excluded by policy, confirm removal.
                    stats.removed += 1;
                    to_remove.push(path.clone());
                }
            }
        }

        for path in &to_remove {
            let _ = self.store.remove_file(path);
            let _ = self.fts.remove_file(path);
        }

        // Re-extract changed files. Python/markdown/excel/csv are per-file;
        // def/xml come from the freshly parsed model.
        let changed_rel: HashSet<String> =
            changed_files.iter().map(|e| e.rel_path.clone()).collect();
        for e in &changed_files {
            let ext = e.ext.as_str();
            if matches!(
                ext,
                "md" | "py" | "xlsx" | "xlsm" | "xls" | "ods" | "xlsb" | "csv" | "json" | "tmx"
            ) {
                match extract::extract_file(&self.project, &self.root, &e.abs_path) {
                    Ok(nodes) => {
                        let struct_res = self.store.replace_file_nodes(&e.rel_path, &nodes);
                        let fts_res = self.fts.replace_file(&e.rel_path, &nodes);
                        let mut published = true;
                        for res in [struct_res, fts_res] {
                            if let Err(err) = res {
                                published = false;
                                stats.extract_errors += 1;
                                stats.errors.push(format!("{}: {err}", e.rel_path));
                            }
                        }
                        if published {
                            let _ = self.store.set_file(&e.rel_path, &e.blake3);
                        } else {
                            stats.publish_errors += 1;
                        }
                    }
                    Err(err) => {
                        stats.extract_errors += 1;
                        stats.errors.push(err);
                        // Do not commit the new hash: the next round retries it as changed, the old node is kept
                        //(visible in the errors face; KODE-FULL-007).
                    }
                }
            }
        }

        // def/xml changed (or any def/xml removal): rebuild model-backed nodes.
        let def_xml_dirty = changed_rel
            .iter()
            .any(|p| p.ends_with(".def") || p.ends_with(".xml"));
        // Edge rebuild triggers: edges are produced from def/xml (P1 rules)
        // AND from python class/method names AND from excel/csv cell values,
        // so a python- or excel/csv-only change must rebuild them too (a
        // markdown-, json- or tmx-only change cannot create or invalidate
        // edges — KB-003 assets produce no edge rules). Per-file extracts
        // stay in `changed_rel` so these triggers see them — before
        // P4 this only ran on def/xml dirt, leaving python/excel-derived
        // edges stale.
        let edge_sources_dirty = changed_rel.iter().any(|p| {
            matches!(
                p.rsplit('.').next().unwrap_or(""),
                "def" | "xml" | "py" | "xlsx" | "xlsm" | "xls" | "ods" | "xlsb" | "csv"
            )
        }) || !to_remove.is_empty();
        if def_xml_dirty || edge_sources_dirty {
            // Model loading goes through the same eligibility set: ignored defs never enter the model; nodes/edges share the source
            //(KODE-FULL-008)。
            let kb = AssetKnowledge::load_filtered(&self.root, &git.ignored);
            if def_xml_dirty {
                let model_nodes = extract::def_xml_nodes(&kb, &self.project);
                let mut by_file: HashMap<String, Vec<IndexNode>> = HashMap::new();
                for n in &model_nodes {
                    by_file
                        .entry(n.file_path.clone())
                        .or_default()
                        .push(n.clone());
                }
                // Replace every eligible model-backed file on disk.
                let model_files: Vec<String> = disk
                    .iter()
                    .filter(|p| {
                        (p.ends_with(".def") || p.ends_with(".xml")) && eligible.contains(*p)
                    })
                    .cloned()
                    .collect();
                for rel in &model_files {
                    let nodes = by_file.remove(rel).unwrap_or_default();
                    let struct_res = self.store.replace_file_nodes(rel, &nodes);
                    let fts_res = self.fts.replace_file(rel, &nodes);
                    let mut published = true;
                    for res in [struct_res, fts_res] {
                        if let Err(err) = res {
                            published = false;
                            stats.extract_errors += 1;
                            stats.errors.push(format!("{rel}: {err}"));
                        }
                    }
                    if published {
                        if let Some(e) = entries.iter().find(|e| &e.rel_path == rel) {
                            let _ = self.store.set_file(rel, &e.blake3);
                        }
                    } else {
                        stats.publish_errors += 1;
                    }
                }
            }
            // Rebuild edges from the fresh model + excel rows (P1 rules +
            // excel-cell-name-match, persisted).
            let py = crate::code_index::collect_symbols(&self.root);
            let mut edges = self.semantic_edges(&kb, &py);
            edges.extend(self.excel_edges());
            if let Err(err) = self.store.replace_edges(&edges) {
                stats.publish_errors += 1;
                stats.errors.push(format!("edges: {err}"));
            }
            // Same-generation model publish (KODE-FULL-005): only when this round fully publishes successfully is the attached
            // model cache refreshed; the tool face (def/type semantics) and the structure/full-text index stay the same generation.
            if stats.publish_errors == 0 {
                if let Some(cache) = self.model_cache.lock().expect("model cache lock").clone() {
                    *cache.write().expect("model cache write") = kb;
                }
            }
        }

        // Config catalog nodes: indexed once, never from disk.
        self.ensure_catalog_nodes();

        stats.elapsed_ms = started.elapsed().as_millis();
        *self.last_stats.lock().expect("stats lock") = stats.clone();
        stats
    }

    /// Build (full sweep) from a fresh model load; used at server start.
    pub fn build(&self) -> ReconcileStats {
        self.reconcile()
    }

    fn ensure_catalog_nodes(&self) {
        let rel = "catalog/server-config";
        // Present already (persisted from a previous run / build).
        if !self.store.exact_lookup("baseapp.archivePeriod").is_empty() {
            return;
        }
        let nodes = extract::config_catalog_nodes();
        if nodes.is_empty() {
            return;
        }
        let _ = self.store.replace_file_nodes(rel, &nodes);
        if let Err(e) = self.fts.replace_file(rel, &nodes) {
            if let Ok(mut stats) = self.last_stats.lock() {
                stats.extract_errors += 1;
                stats.errors.push(format!("catalog: {e}"));
            }
        }
    }

    fn semantic_edges(
        &self,
        kb: &AssetKnowledge,
        py: &[crate::code_index::PySymbol],
    ) -> Vec<Reference> {
        crate::semantic_model::semantic_edge_rows(kb, py, &self.root)
            .into_iter()
            .map(|r| Reference {
                source_node: self.canonical_endpoint(&r.from, r.from_file.as_deref()),
                target_node: self.canonical_endpoint(&r.to, r.to_file.as_deref()),
                relation: crate::nodes::Relation::from_name(r.relation),
                confidence: r.confidence,
                rule: r.rule.to_string(),
            })
            .collect()
    }

    /// Map a P1 edge endpoint (`def:Avatar.slot`, `def:Avatar.def`,
    /// `types:SKILL_SLOT`, `py:Impl`, `py:Avatar.make`) to the persisted
    /// IndexNode id carrying the same identity. The P1 vocabulary predates
    /// the node-id scheme; the edge table stores canonical node ids so
    /// get_dependencies traverses rule edges and excel edges in one id
    /// space. Resolution is exact-name (case-insensitive), filtered by kind,
    /// preferring the file hint; an unresolvable endpoint keeps its raw P1 id
    /// and the traversal reports it as unindexed — never silently dropped.
    fn canonical_endpoint(&self, raw: &str, file_hint: Option<&str>) -> String {
        let Some((prefix, raw_name)) = raw.split_once(':') else {
            return raw.to_string();
        };
        // The entity-class-name rule names entities by their def file
        // (`def:Avatar.def`); the node carries the bare class name, so the
        // `.def` suffix selects the entity kind instead of the dotted
        // property/method bucket.
        let (name, kinds): (&str, &[&str]) = match prefix {
            "types" => (raw_name, &["xml-type"]),
            "py" => {
                if raw_name.contains('.') {
                    (raw_name, &["python-method", "python-function"])
                } else {
                    (raw_name, &["python-class"])
                }
            }
            "def" => match raw_name.strip_suffix(".def") {
                Some(stem) => (stem, &["entity"]),
                None if raw_name.contains('.') => (raw_name, &["entity-property", "entity-method"]),
                None => (raw_name, &["entity"]),
            },
            _ => return raw.to_string(),
        };
        let kind_matched: Vec<_> = self
            .store
            .exact_lookup(name)
            .into_iter()
            .filter(|n| kinds.contains(&n.kind.as_str()))
            .collect();
        let picked = kind_matched
            .iter()
            .find(|n| file_hint.is_some_and(|f| n.file_path == f))
            .or_else(|| kind_matched.first());
        match picked {
            Some(node) => node.id.clone(),
            None => raw.to_string(),
        }
    }

    /// Excel-cell reference edges (design doc §10 rule family 2, same-name
    /// heuristic tier): a non-empty cell that exactly names an indexed entity
    /// / xml type / Python class yields an `excel-cell-name-match` edge with
    /// confidence Unknown — never Determined (§10 forbids same-name edges
    /// from claiming certainty). Deterministic: rows in store order, cells
    /// left to right; capped at [`MAX_EXCEL_REF_EDGES`] (overflow dropped).
    fn excel_edges(&self) -> Vec<Reference> {
        let symbols = self
            .store
            .nodes_of_kinds(&["entity", "xml-type", "python-class"]);
        if symbols.is_empty() {
            return Vec::new();
        }
        let mut by_name: HashMap<&str, Vec<&str>> = HashMap::new();
        for s in &symbols {
            by_name
                .entry(s.name.as_str())
                .or_default()
                .push(s.id.as_str());
        }
        let rows = self.store.nodes_of_kinds(&["excel-row"]);
        let mut out: Vec<Reference> = Vec::new();
        'rows: for row in &rows {
            for cell in row.content.split(" | ") {
                let cell = cell.trim();
                if let Some(targets) = by_name.get(cell) {
                    for target in targets {
                        if out.len() >= MAX_EXCEL_REF_EDGES {
                            break 'rows;
                        }
                        out.push(Reference {
                            source_node: row.id.clone(),
                            target_node: (*target).to_string(),
                            relation: crate::nodes::Relation::References,
                            confidence: crate::semantic_model::Confidence::Unknown,
                            rule: "excel-cell-name-match".to_string(),
                        });
                    }
                }
            }
        }
        out
    }

    /// Start the notify watcher over the root (recursive, noise-filtered).
    /// Failure is reported (some environments lack inotify) but never fatal:
    /// the BLAKE3 sweep keeps the index correct without events.
    pub fn start_watch(&self) -> Result<(), String> {
        if self.watcher.lock().expect("watcher lock").is_some() {
            return Ok(()); // already watching
        }
        let root = self.root.clone();
        let dirty = self.dirty.clone();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            if let Ok(event) = res {
                // Only data-change kinds count (Create/Modify/Remove/Rename, i.e. the Modify/Remove family):
                // Access (read) events would record the reconcile's own disk reads as dirty, a self-exciting
                // oscillation that never returns to zero (measured in the 2026-11-19 worker consumption batch).
                let data_changed = !matches!(
                    event.kind,
                    notify::EventKind::Access(_)
                        | notify::EventKind::Other
                        | notify::EventKind::Any
                );
                if !data_changed {
                    return;
                }
                for path in &event.paths {
                    if !is_skip_component(path)
                        && (path.file_name().is_some_and(|name| name == ".gitignore")
                            || path
                                .extension()
                                .and_then(|e| e.to_str())
                                .is_some_and(extract::is_indexable_ext))
                    {
                        let rel = crate::nodes::rel_path(&root, path);
                        dirty.lock().expect("dirty lock").insert(rel);
                    }
                }
            }
        })
        .map_err(|e| e.to_string())?;
        watcher
            .watch(&self.root, notify::RecursiveMode::Recursive)
            .map_err(|e| e.to_string())?;
        *self.watcher.lock().expect("watcher lock") = Some(watcher);
        Ok(())
    }

    pub fn watcher_active(&self) -> bool {
        self.watcher.lock().expect("watcher lock").is_some()
    }

    pub fn dirty_pending(&self) -> usize {
        self.dirty.lock().expect("dirty lock").len()
    }

    /// Attached model cache: refreshed same-generation after a reconcile full publish succeeds (KODE-FULL-005) — the tool
    /// face's def/type semantics and the structure/full-text index no longer run on separate stale generations.
    pub fn attach_model_cache(&self, cache: Arc<RwLock<AssetKnowledge>>) {
        *self.model_cache.lock().expect("model cache lock") = Some(cache);
    }

    /// Starts the background reconcile worker (KODE-FULL-005): the watcher only records dirty, consumption happens here.
    /// Periodically checks dirty (or the retry slot after a publish failure) and serially runs bounded reconcile rounds. A publish failure keeps
    /// the old generation and retries within {WORKER_MAX_RETRIES} consecutive rounds; still failing, the status face honestly reports
    /// failed and waits for the next change event to recover.
    pub fn start_reconcile_worker(self: &Arc<Self>) {
        let mut state = self.auto.lock().expect("auto lock");
        if state.active {
            return; // already running
        }
        state.active = true;
        drop(state);
        let index = Arc::clone(self);
        std::thread::Builder::new()
            .name("kb-reconcile-worker".to_string())
            .spawn(move || loop {
                std::thread::sleep(WORKER_TICK);
                let pending_retry = {
                    let state = index.auto.lock().expect("auto lock");
                    state.pending_retry
                };
                if index.dirty_pending() == 0 && !pending_retry {
                    continue;
                }
                {
                    let mut state = index.auto.lock().expect("auto lock");
                    state.running = true;
                }
                let stats = index.reconcile();
                let mut state = index.auto.lock().expect("auto lock");
                state.running = false;
                if stats.publish_errors > 0 {
                    state.consecutive_failures += 1;
                    state.pending_retry = state.consecutive_failures < WORKER_MAX_RETRIES;
                } else {
                    state.consecutive_failures = 0;
                    state.pending_retry = false;
                }
            })
            .expect("spawn kb-reconcile-worker");
    }

    /// Unified search: routes exact → structure index, term → BM25, and
    /// returns deterministic ranked results (design doc §8).
    pub fn search(&self, query: &str, opts: &SearchOptions) -> Result<Value, String> {
        let q = query.trim();
        if q.is_empty() {
            return Err("empty search query".to_string());
        }
        let limit = opts.limit.clamp(1, 500);
        let is_identifier = !q.contains(char::is_whitespace);
        let route = match opts.route {
            Route::Exact => Route::Exact,
            Route::Bm25 => Route::Bm25,
            Route::Auto => {
                if is_identifier && !self.store.exact_lookup(q).is_empty() {
                    Route::Exact
                } else {
                    Route::Bm25
                }
            }
        };

        let format_filter = opts.format.as_deref().map(str::to_lowercase);
        let kind_filter = opts.kind.as_deref().map(str::to_lowercase);

        let mut rows: Vec<Value> = Vec::new();
        let mut scores: Vec<f32> = Vec::new();
        let mut sort_keys: Vec<(u32, String, String)> = Vec::new();

        if route == Route::Exact {
            for node in self.store.exact_lookup(q) {
                if !matches_filter(&node, format_filter.as_deref(), kind_filter.as_deref()) {
                    continue;
                }
                sort_keys.push((node.kind.rank(), node.file_path.clone(), node.name.clone()));
                rows.push(node_row(&node, None));
                scores.push(0.0);
                if rows.len() >= limit {
                    break;
                }
            }
        } else {
            let hits = self.fts.search(q, limit * 4)?;
            let mut by_id: HashMap<String, f32> = HashMap::new();
            for (id, score) in hits {
                by_id.insert(id, score);
            }
            let mut nodes: Vec<IndexNode> = Vec::new();
            for id in by_id.keys() {
                if let Some(node) = self.store.node_by_id(id) {
                    if !matches_filter(&node, format_filter.as_deref(), kind_filter.as_deref()) {
                        continue;
                    }
                    nodes.push(node);
                }
            }
            // Deterministic: score desc, kind rank, file, name.
            nodes.sort_by(|a, b| {
                let sa = by_id.get(&a.id).copied().unwrap_or(0.0);
                let sb = by_id.get(&b.id).copied().unwrap_or(0.0);
                sb.partial_cmp(&sa)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then(a.kind.rank().cmp(&b.kind.rank()))
                    .then(a.file_path.cmp(&b.file_path))
                    .then(a.name.cmp(&b.name))
            });
            for node in nodes.into_iter().take(limit) {
                let score = by_id.get(&node.id).copied().unwrap_or(0.0);
                sort_keys.push((node.kind.rank(), node.file_path.clone(), node.name.clone()));
                rows.push(node_row(&node, Some(score)));
                scores.push(score);
            }
        }
        let route_str = if route == Route::Exact {
            "exact"
        } else {
            "bm25"
        };

        // Natural-language / fuzzy → vector seam (P3: deterministic feature hashing).
        let vector_info = if looks_natural_language(q) {
            let retriever = self.vector.lock().expect("vector lock").clone();
            match retriever {
                Some(r) => {
                    let mut merged = rows.len();
                    if let Ok(hits) = r.retrieve(q, limit) {
                        for (id, score) in hits {
                            if merged >= limit {
                                break;
                            }
                            if let Some(node) = self.store.node_by_id(&id) {
                                rows.push(node_row(&node, Some(score)));
                                sort_keys.push((node.kind.rank(), node.file_path, node.name));
                                merged += 1;
                            }
                        }
                    }
                    json!({ "configured": true, "engine": r.name() })
                }
                None => json!({ "configured": false, "deferred": "P3 pluggable module not built" }),
            }
        } else {
            Value::Null
        };

        let _ = sort_keys;
        Ok(json!({
            "query": q,
            "route": route_str,
            "count": rows.len(),
            "matches": rows,
            "vector": vector_info,
            "deterministic": true,
        }))
    }

    /// Bounded cross-format dependency closure (design doc §7
    /// `get_dependencies`, §12 P4 "full cross-format trace"): outgoing
    /// references over the persisted edge set — what a change to the seed
    /// symbol propagates to. Each hop carries its production rule and
    /// confidence, so the AI gets the parsed reason per §10. Deterministic
    /// (BFS in edge-store order), cycle-safe (visited set), bounded by depth
    /// and node caps with `truncated` reported. Seeds accept a node id or an
    /// exact node name (structure-first order); unknown symbols error
    /// honestly instead of returning an empty closure.
    pub fn get_dependencies(
        &self,
        symbol: &str,
        max_depth: usize,
        max_nodes: usize,
    ) -> Result<Value, String> {
        let mut seeds: Vec<IndexNode> = if let Some(node) = self.store.node_by_id(symbol) {
            vec![node]
        } else {
            self.store.exact_lookup(symbol)
        };
        if seeds.is_empty() {
            return Err(format!("symbol not found in the knowledge index: {symbol}"));
        }
        seeds.sort_by(|a, b| {
            a.kind
                .rank()
                .cmp(&b.kind.rank())
                .then_with(|| a.id.cmp(&b.id))
        });
        seeds.truncate(8);

        let max_depth = max_depth.clamp(1, MAX_DEP_DEPTH);
        let max_nodes = max_nodes.clamp(1, MAX_DEP_NODES);

        let edges = self.store.edges();
        let mut adjacency: HashMap<&str, Vec<&Reference>> = HashMap::new();
        for e in &edges {
            adjacency.entry(e.source_node.as_str()).or_default().push(e);
        }

        let mut visited: std::collections::HashSet<String> =
            seeds.iter().map(|n| n.id.clone()).collect();
        let mut queue: std::collections::VecDeque<(String, usize)> =
            std::collections::VecDeque::new();
        for s in &seeds {
            queue.push_back((s.id.clone(), 0));
        }
        // (edge, hop depth, whether the reached target is a seed itself)
        let mut reached: Vec<(&Reference, usize)> = Vec::new();
        let mut truncated = false;
        while let Some((id, depth)) = queue.pop_front() {
            if depth >= max_depth || truncated {
                continue;
            }
            let outgoing = adjacency.get(id.as_str()).cloned().unwrap_or_default();
            for e in outgoing {
                if visited.contains(&e.target_node) {
                    continue; // already reached via a shorter path (cycle-safe)
                }
                if visited.len() >= max_nodes {
                    truncated = true;
                    break;
                }
                visited.insert(e.target_node.clone());
                reached.push((e, depth + 1));
                queue.push_back((e.target_node.clone(), depth + 1));
            }
        }

        // Node details: seeds + every reached target. Targets may be rule
        // placeholders not present as nodes (e.g. implementedBy pointing at a
        // module path with no indexed class) — reported as unindexed, never
        // silently skipped.
        let mut node_rows: Vec<Value> = Vec::new();
        let mut seed_ids: Vec<String> = Vec::new();
        for s in &seeds {
            seed_ids.push(s.id.clone());
            node_rows.push(node_row(s, None));
        }
        let mut target_ids: Vec<&String> = reached
            .iter()
            .map(|(e, _)| &e.target_node)
            .collect::<Vec<_>>();
        target_ids.sort();
        target_ids.dedup();
        for id in target_ids {
            if seeds.iter().any(|s| &s.id == id) {
                continue;
            }
            match self.store.node_by_id(id) {
                Some(node) => node_rows.push(node_row(&node, None)),
                None => node_rows.push(json!({
                    "id": id,
                    "indexed": false,
                    "note": "rule target has no indexed node",
                })),
            }
        }

        let edge_rows: Vec<Value> = reached
            .iter()
            .map(|(e, hop)| {
                json!({
                    "from": e.source_node,
                    "to": e.target_node,
                    "relation": e.relation.as_str(),
                    "rule": e.rule,
                    "confidence": e.confidence.as_str(),
                    "hop": hop,
                })
            })
            .collect();

        Ok(json!({
            "root": symbol,
            "seeds": seed_ids,
            "maxDepth": max_depth,
            "nodeCount": visited.len(),
            "edgeCount": reached.len(),
            "truncated": truncated,
            "nodes": node_rows,
            "edges": edge_rows,
            "scope": "outgoing references only (what a change propagates to); incoming dependents are not traced. Python imports, calls and types.xml-to-types.xml references are not indexed edges, so a small closure does not prove a safe change boundary.",
            "deterministic": true,
        }))
    }

    /// Excel query (design doc §7 `query_excel`): filter indexed excel
    /// sheet/column/row nodes by file, sheet name, or cell-text substring;
    /// deterministic order, bounded.
    pub fn query_excel(
        &self,
        file: Option<&str>,
        sheet: Option<&str>,
        text: Option<&str>,
        limit: usize,
    ) -> Value {
        let nodes = self
            .store
            .excel_query(file, sheet, text, limit.clamp(1, 200));
        let count = nodes.len();
        json!({
            "count": count,
            "matches": nodes.iter().map(|n| node_row(n, None)).collect::<Vec<_>>(),
            "deterministic": true,
        })
    }

    /// Asset query (KODE-MCP-KB-003 `query_assets`): filter indexed JSON
    /// path keys and TMX map/tileset/layer/objectgroup nodes by format,
    /// file, name (exact or `{name}.`-prefixed children), or content-text
    /// substring; deterministic order, bounded. A format that has no adapter
    /// errors honestly instead of returning an empty result.
    pub fn query_assets(
        &self,
        format: Option<&str>,
        file: Option<&str>,
        name: Option<&str>,
        text: Option<&str>,
        limit: usize,
    ) -> Result<Value, String> {
        if let Some(f) = format {
            if f != "json" && f != "tmx" {
                return Err(format!(
                    "unknown asset format: {f} (supported: json|tmx; other formats go through search/query_excel)"
                ));
            }
        }
        let nodes = self
            .store
            .asset_query(format, file, name, text, limit.clamp(1, 200));
        let count = nodes.len();
        Ok(json!({
            "count": count,
            "matches": nodes.iter().map(|n| node_row(n, None)).collect::<Vec<_>>(),
            "deterministic": true,
        }))
    }

    /// index_status storage face (merged by the server into the P1 status).
    pub fn status(&self) -> Value {
        let (nodes, edges, by_format) = self.store.stats();
        let stats = self.last_stats.lock().expect("stats lock").clone();
        let auto = self.auto.lock().expect("auto lock");
        json!({
            "nodes": nodes,
            "edges": edges,
            "byFormat": by_format,
            "ftsDocs": self.fts.doc_count(),
            "storageMode": self.store.mode,
            "storagePath": self.store.path.to_string_lossy(),
            "watcherActive": self.watcher_active(),
            "dirtyPending": self.dirty_pending(),
            "autoReconcile": {
                "active": auto.active,
                "running": auto.running,
                "pendingRetry": auto.pending_retry,
                "consecutiveFailures": auto.consecutive_failures,
            },
            "gitAvailable": stats.git_available,
            "gitIgnoredLast": stats.ignored_by_git,
            "contentAddressingIntact": self.store.content_addressing_intact(),
            "lastReconcile": stats.to_value(),
        })
    }

    /// Storage handle for direct tests (BLAKE3 addressing, reopen).
    pub fn store(&self) -> &KbStore {
        &self.store
    }

    /// FTS handle for direct tests.
    pub fn fts(&self) -> &FtsIndex {
        &self.fts
    }
}

fn matches_filter(node: &IndexNode, format: Option<&str>, kind: Option<&str>) -> bool {
    if let Some(f) = format {
        if node.kind.format() != f {
            return false;
        }
    }
    if let Some(k) = kind {
        if node.kind.as_str() != k {
            return false;
        }
    }
    true
}

fn node_row(node: &IndexNode, score: Option<f32>) -> Value {
    let mut row = json!({
        "id": node.id,
        "kind": node.kind.as_str(),
        "format": node.kind.format(),
        "name": node.name,
        "file": node.file_path,
        "location": node.location.display(),
        "confidence": node.confidence.as_str(),
        "snippet": node.content.chars().take(200).collect::<String>(),
    });
    if let Some(score) = score {
        row["score"] = json!(score);
    }
    row
}

/// Heuristic natural-language shape (spaces + several words, or CJK phrases
/// with spaces). Only used to decide whether to consult the vector seam.
fn looks_natural_language(q: &str) -> bool {
    let has_space = q.contains(char::is_whitespace);
    if !has_space {
        return false;
    }
    let words = q.split_whitespace().count();
    let has_cjk = q.chars().any(|c| (0x4E00..=0x9FFF).contains(&(c as u32)));
    words >= 2 && (has_cjk || words >= 4)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Scratch root + index dir pair, unique per tag (removed at test end).
    fn scratch(tag: &str) -> (PathBuf, PathBuf) {
        let root =
            std::env::temp_dir().join(format!("kode-mcp-kbidx-u-{tag}-{}", std::process::id()));
        let dir =
            std::env::temp_dir().join(format!("kode-mcp-kbidx-u-idx-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&root).expect("scratch root");
        (root, dir)
    }

    fn cleanup(root: &Path, dir: &Path) {
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn node(kind: crate::nodes::NodeKind, rel: &str, name: &str, content: &str) -> IndexNode {
        IndexNode {
            id: crate::nodes::node_id(&kind, rel, name),
            project: "proj".to_string(),
            file_path: rel.to_string(),
            kind,
            name: name.to_string(),
            content: content.to_string(),
            location: crate::nodes::SourceLocation::Lines { start: 1, end: 1 },
            content_hash: content_hash(name.as_bytes()),
            confidence: crate::semantic_model::Confidence::Unknown,
        }
    }

    /// The canonical_endpoint residual arm: no prefix kept verbatim / a def with a dotted name resolves via the property-method bucket
    /// to a real node / an unknown prefix kept verbatim (the traversal face reports unindexed).
    #[test]
    fn canonical_endpoint_passthrough_and_dotted_def_resolution() {
        let (root, dir) = scratch("canon");
        let index = KnowledgeIndex::open_at(&root, &dir).expect("open");
        let ent = node(
            crate::nodes::NodeKind::Entity,
            "scripts/entities/Avatar.def",
            "Avatar",
            "",
        );
        let prop = node(
            crate::nodes::NodeKind::EntityProperty,
            "scripts/entities/Avatar.def",
            "Avatar.slot",
            "",
        );
        let prop_id = prop.id.clone();
        let ent_id = ent.id.clone();
        index
            .store
            .replace_file_nodes("scripts/entities/Avatar.def", &[ent, prop])
            .expect("insert nodes");
        assert_eq!(
            index.canonical_endpoint("Avatar", None),
            "Avatar",
            "non-P1 endpoint (no colon) keeps its raw form"
        );
        assert_eq!(
            index.canonical_endpoint("def:Avatar.slot", None),
            prop_id,
            "dotted def endpoint resolves through the property/method bucket"
        );
        assert_eq!(
            index.canonical_endpoint("def:Avatar", None),
            ent_id,
            "dotless def endpoint resolves through the entity bucket"
        );
        assert_eq!(
            index.canonical_endpoint("weird:Thing", None),
            "weird:Thing",
            "unknown prefix keeps its raw form"
        );
        cleanup(&root, &dir);
    }

    /// The excel_edges cap arm: when the row source exceeds MAX_EXCEL_REF_EDGES it truncates at the deterministic cap,
    /// dropping overflow rows rather than drowning the edge table.
    #[test]
    fn excel_edges_caps_at_max_reference_edges() {
        let (root, dir) = scratch("cap");
        let index = KnowledgeIndex::open_at(&root, &dir).expect("open");
        let ent = node(
            crate::nodes::NodeKind::Entity,
            "scripts/entities/Avatar.def",
            "Avatar",
            "",
        );
        index
            .store
            .replace_file_nodes("scripts/entities/Avatar.def", &[ent])
            .expect("insert entity");
        let rows: Vec<IndexNode> = (0..=(MAX_EXCEL_REF_EDGES + 1))
            .map(|i| {
                node(
                    crate::nodes::NodeKind::ExcelRow,
                    "design.xlsx",
                    &format!("row-{i}"),
                    "Avatar | filler",
                )
            })
            .collect();
        index
            .store
            .replace_file_nodes("design.xlsx", &rows)
            .expect("insert rows");
        let edges = index.excel_edges();
        assert_eq!(
            edges.len(),
            MAX_EXCEL_REF_EDGES,
            "overflow rows must be dropped at the deterministic cap"
        );
        cleanup(&root, &dir);
    }

    /// Stale temp-dir sweep (todo 2026-11-25 audit residual): dead pid + old
    /// mtime is removed; live pid is never removed (idle long session); fresh
    /// mtime survives; non-dirs and off-key names are untouched. Cutoff is
    /// injected directly (mtimes cannot be backdated portably), no env
    /// coupling.
    #[test]
    #[cfg(target_os = "linux")]
    fn stale_temp_dir_sweep_faces() {
        let base =
            std::env::temp_dir().join(format!("kode-mcp-kbidx-sweep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).expect("sweep base");
        let mk = |name: &str| {
            let p = base.join(name);
            std::fs::create_dir_all(&p).expect("fixture dir");
            p
        };
        // Dead pid uses 0 (no /proc entry ever = deterministically dead on
        // Linux).
        let stale_dead = mk("0123456789abcdef-0");
        // Live pid = this test process (freshly created dir, mtime=now, a
        // second belt alongside the liveness face).
        let live = mk(format!("aaaabbbbccccdddd-{}", std::process::id()).as_str());
        let junk_file = base.join("not-a-key-123");
        std::fs::write(&junk_file, b"x").expect("junk file");
        let odd_name = mk("zzz-0"); // off-key shape (not 16 hex)

        // Cutoff in the "future" (u64::MAX): every existing dir counts as
        // old → only live pids and off-key names survive; dead-pid dirs go.
        let removed = sweep_stale_dirs_at(&base, u64::MAX);
        assert_eq!(removed, 1, "only the stale dead-pid dir is removed");
        assert!(!stale_dead.exists(), "stale dir swept");
        assert!(live.exists(), "live pid survives even with old mtime");
        assert!(odd_name.exists(), "non-key names untouched");
        assert!(junk_file.exists(), "files untouched");

        // Fresh face: newly created dead-pid dir, cutoff in the past (0) →
        // its mtime is not old, so it survives.
        let fresh_dead = mk("fedcba9876543210-0");
        let removed = sweep_stale_dirs_at(&base, 0);
        assert_eq!(removed, 0, "cutoff in the past removes nothing fresh");
        assert!(fresh_dead.exists() && live.exists());

        let _ = std::fs::remove_dir_all(&base);
    }

    /// Without a portable safe process-liveness API, non-Linux hosts must
    /// preserve candidate directories instead of risking a live-index delete.
    #[test]
    #[cfg(not(target_os = "linux"))]
    fn stale_temp_dir_sweep_is_conservative_on_other_platforms() {
        let base = std::env::temp_dir().join(format!(
            "kode-mcp-kbidx-sweep-conservative-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).expect("sweep base");
        let candidate = base.join("0123456789abcdef-0");
        std::fs::create_dir_all(&candidate).expect("candidate dir");

        let removed = sweep_stale_dirs_at(&base, u64::MAX);
        assert_eq!(removed, 0, "unknown pid liveness must not delete data");
        assert!(candidate.exists(), "candidate dir is preserved");

        let _ = std::fs::remove_dir_all(&base);
    }

    /// TTL parse faces: default 168; 0 = explicit disable; garbage falls
    /// back to the default.
    #[test]
    fn ttl_hours_parse_faces() {
        assert_eq!(parse_ttl_hours(None), 168);
        assert_eq!(parse_ttl_hours(Some("0")), 0);
        assert_eq!(parse_ttl_hours(Some("1")), 1);
        assert_eq!(parse_ttl_hours(Some("banana")), 168);
    }

    /// dir_pid faces: 16hex-pid parses; off-key / missing pid / junk pid all
    /// yield None.
    #[test]
    fn dir_pid_faces() {
        assert_eq!(dir_pid("0123456789abcdef-42"), Some(42));
        assert_eq!(dir_pid("0123456789abcdef-0"), Some(0));
        assert_eq!(dir_pid("short-42"), None);
        assert_eq!(dir_pid("zzzzzzzzzzzzzzzz-42"), None);
        assert_eq!(dir_pid("0123456789abcdef"), None);
        assert_eq!(dir_pid("0123456789abcdef-x"), None);
    }
}
