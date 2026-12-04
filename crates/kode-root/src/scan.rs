//! ROOT-004/005/007/009/013 bounded deep scan: anchor collection + boundary annotation + cycle immunity.
//!
//! Parity criterion (ROOT-010): traversal semantics in default mode align verbatim with TS
//! `scanWorkspaceAnchors`(`src/workspaceDiscovery.ts:129-206`):
//! - Each readdir entry counts one visited (including pruned directories and symlinks);
//! - Directories: `SKIP_DIRECTORY_NAMES`/dot-prefix pruning; `entity_defs` directories record anchors;
//! - Files: entities.xml/types.xml/messages dual names record anchors; `entitydef.cpp`/
//!   `entity_table_mysql.cpp` walks up to a `kbe` ancestor to record the engine source root (deduped),
//!   `kbengine.xml` exactly at `<root>/res/server/` records the assets root;
//! - Depth 7 / 20000 entries: cap truncation is annotated honestly (ROOT-013).
//!
//! Extensions (absent in TS, parity-neutral): boundary annotation (ROOT-004), symlink follow mode and
//! cycle guardrails (ROOT-005/007), sensitive-directory ledger (ROOT-009). Extensions do not change the parity
//! fields' members or the visited count — part of the tests/discovery.rs assertion surface.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use crate::conventions::{is_skipped_directory_name, DEFAULT_SCAN_DEPTH, DEFAULT_SCAN_MAX_VISITED};
use crate::diag::{RootDiagnostic, RootDiagnosticCode};

/// vendored detection list (ROOT-004; a kode-root decision, no such concept in TS):
/// Any relative-path component hit marks the tree as third-party vendored; internal anchors are downgraded.
pub const VENDORED_DIR_NAMES: &[&str] = &[
    "vendor",
    "vendors",
    "third_party",
    "thirdparty",
    "external",
    "deps",
];

/// Repository boundary category (ROOT-004).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum BoundaryKind {
    /// Nested repositories named by `.gitmodules` or marked by `.git` (the workspace root's own .git does not count).
    Submodule,
    /// Directories on the vendored list.
    Vendored,
}

/// One boundary (ROOT-004): anchors inside the boundary still enter the parity raw set but are downgraded at resolve time.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Boundary {
    pub kind: BoundaryKind,
    pub path: PathBuf,
}

/// Scan options (ROOT-013 defaults share the source with TS).
#[derive(Debug, Clone)]
pub struct ScanOptions {
    pub max_depth: usize,
    pub max_visited: usize,
    /// ROOT-005/007: whether to follow directory symlinks (default false = TS/VFS-010 criterion,
    /// cycles naturally immune; true adds a canonical-identity visited-set guardrail + RK004 diagnostics).
    pub follow_dir_symlinks: bool,
}

impl Default for ScanOptions {
    fn default() -> Self {
        ScanOptions {
            max_depth: DEFAULT_SCAN_DEPTH,
            max_visited: DEFAULT_SCAN_MAX_VISITED,
            follow_dir_symlinks: false,
        }
    }
}

/// All anchors collected by one bounded walk (fields aligned with TS `DiscoveredCandidateSet`,
/// `src/workspaceDiscovery.ts:106-119`; extension fields come after the divider).
#[derive(Debug, Clone, Default)]
pub struct ScanResult {
    pub entity_defs: Vec<PathBuf>,
    pub entities_xml: Vec<PathBuf>,
    pub types_xml: Vec<PathBuf>,
    pub kbe_source_roots: Vec<PathBuf>,
    /// Engine message table dual names (TS: `messages_fixed.xml` user copy /
    /// `messages_fixed_defaults.xml` default, `src/workspaceDiscovery.ts:111`).
    pub messages_xml: Vec<PathBuf>,
    /// Assets roots hit by the deep scan (the directory family containing the `res/server/kbengine.xml` probe).
    pub config_roots: Vec<PathBuf>,
    pub scan_visited: usize,
    pub scan_truncated: bool,
    // ---- kode-root extensions (parity-neutral vs TS)----
    /// ROOT-004 repository/vendor boundaries.
    pub boundaries: Vec<Boundary>,
    /// ROOT-009 sensitive-directory ledger (per-directory paths, including dot-prefix pruning).
    pub skipped_sensitive: Vec<PathBuf>,
    /// ROOT-005/007 cycle-skip ledger (follow mode).
    pub cycles_skipped: Vec<PathBuf>,
    /// ROOT-012 scan-time diagnostics (cold runs only; cache hits do not re-emit, see resolve::DiscoveryEngine).
    pub diagnostics: Vec<RootDiagnostic>,
}

impl ScanResult {
    /// Sorted deduped view (both parity goldens and TS-side comparisons use this shape, removing readdir order differences).
    pub fn sorted_view(&self) -> SortedScanView {
        SortedScanView {
            entity_defs: sorted_unique(&self.entity_defs),
            entities_xml: sorted_unique(&self.entities_xml),
            types_xml: sorted_unique(&self.types_xml),
            kbe_source_roots: sorted_unique(&self.kbe_source_roots),
            messages_xml: sorted_unique(&self.messages_xml),
            config_roots: sorted_unique(&self.config_roots),
            scan_visited: self.scan_visited,
            scan_truncated: self.scan_truncated,
        }
    }

    /// ROOT-004: whether an anchor falls inside a boundary (nested repo/vendored).
    pub fn anchor_is_foreign(&self, root: &Path, anchor: &Path) -> bool {
        let ok = anchor.strip_prefix(root).is_ok_and(|rel| {
            rel.components().count() > 0
                && rel
                    .components()
                    .filter_map(|c| c.as_os_str().to_str())
                    .any(|c| VENDORED_DIR_NAMES.contains(&c))
        });
        if ok {
            return true;
        }
        self.boundaries.iter().any(|b| {
            b.kind == BoundaryKind::Submodule && anchor.starts_with(&b.path) && anchor != b.path
        })
    }
}

/// Sorted deduped scan view (parity shape).
#[derive(Debug, Clone)]
pub struct SortedScanView {
    pub entity_defs: Vec<PathBuf>,
    pub entities_xml: Vec<PathBuf>,
    pub types_xml: Vec<PathBuf>,
    pub kbe_source_roots: Vec<PathBuf>,
    pub messages_xml: Vec<PathBuf>,
    pub config_roots: Vec<PathBuf>,
    pub scan_visited: usize,
    pub scan_truncated: bool,
}

fn sorted_unique(paths: &[PathBuf]) -> Vec<PathBuf> {
    let set: BTreeSet<&PathBuf> = paths.iter().collect();
    set.into_iter().cloned().collect()
}

/// Bounded deep-scan entry (ROOT-013; Rust port of TS `scanWorkspaceAnchors` + extensions).
pub fn scan_workspace_anchors(workspace_root: &Path, options: &ScanOptions) -> ScanResult {
    AnchorScanner::new(options).scan(workspace_root)
}

/// Scanner (reusable visited/guardrail state; one root per scan).
#[derive(Debug)]
pub struct AnchorScanner {
    options: ScanOptions,
    visited: usize,
    truncated: bool,
    result: ScanResult,
    /// Canonical identity set in ROOT-005/007 follow mode (termination guarantee for mount/symlink cycles).
    descended_canonical: BTreeSet<PathBuf>,
}

impl AnchorScanner {
    pub fn new(options: &ScanOptions) -> AnchorScanner {
        AnchorScanner {
            options: options.clone(),
            visited: 0,
            truncated: false,
            result: ScanResult::default(),
            descended_canonical: BTreeSet::new(),
        }
    }

    pub fn scan(mut self, workspace_root: &Path) -> ScanResult {
        let root_canonical =
            std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
        self.descended_canonical.insert(root_canonical);
        self.walk(workspace_root, 0);
        self.result.scan_visited = self.visited;
        self.result.scan_truncated = self.truncated;
        self.result.boundaries.sort();
        self.result.boundaries.dedup();
        self.result.skipped_sensitive.sort();
        self.result.skipped_sensitive.dedup();
        self.result
    }

    fn walk(&mut self, dir: &Path, depth: usize) {
        if depth > self.options.max_depth || self.visited >= self.options.max_visited {
            // Cap truncation: the hit set may be incomplete; the report annotates honestly (same criterion as TS :149-153).
            self.truncated = true;
            return;
        }
        let entries: Vec<std::fs::DirEntry> = match std::fs::read_dir(dir) {
            Ok(rd) => rd.filter_map(|e| e.ok()).collect(),
            Err(_) => return, // Permission/vanished: skip without panic (VFS-010 criterion)
        };
        self.prescan_boundaries(dir, &entries);
        for entry in entries {
            if self.visited >= self.options.max_visited {
                self.truncated = true;
                return;
            }
            self.visited += 1;
            let name = entry.file_name().to_string_lossy().into_owned();
            let full = dir.join(&name);
            let file_type = match entry.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            if file_type.is_dir() {
                self.visit_directory(&full, &name, depth);
                continue;
            }
            if file_type.is_file() {
                self.visit_file(&full, &name, dir);
                continue;
            }
            // Symlinks: not followed by default (TS Dirent.isDirectory/isFile are both
            // false for symlinks, same criterion); follow mode resolves the target shape into the directory/file branch (ROOT-007).
            if file_type.is_symlink() && self.options.follow_dir_symlinks {
                self.visit_symlink(&full, &name, dir, depth);
            }
        }
    }

    fn visit_directory(&mut self, full: &Path, name: &str, depth: usize) {
        if is_skipped_directory_name(name) {
            // ROOT-009 sensitive-directory ledger: count one visited (already counted above), do not descend.
            self.result.skipped_sensitive.push(full.to_path_buf());
            return;
        }
        if name == "entity_defs" {
            self.result.entity_defs.push(full.to_path_buf());
        }
        self.walk(full, depth + 1);
    }

    fn visit_file(&mut self, full: &Path, name: &str, dir: &Path) {
        match name {
            "entities.xml" => self.result.entities_xml.push(full.to_path_buf()),
            "types.xml" => self.result.types_xml.push(full.to_path_buf()),
            "messages_fixed.xml" | "messages_fixed_defaults.xml" => {
                self.result.messages_xml.push(full.to_path_buf());
            }
            "entitydef.cpp" | "entity_table_mysql.cpp" => {
                if let Some(kbe_root) = find_kbe_root_anchor(full) {
                    if !self.result.kbe_source_roots.contains(&kbe_root) {
                        self.result.kbe_source_roots.push(kbe_root);
                    }
                }
            }
            "kbengine.xml"
                if dir.file_name().map(|n| n == "server").unwrap_or(false)
                    && dir
                        .parent()
                        .and_then(|p| p.file_name())
                        .map(|n| n == "res")
                        .unwrap_or(false) =>
            {
                // Assets-root probe shape (TS :189-197): kbengine.xml located exactly under
                // <root>/res/server/; the assets root = two levels further up.
                if let Some(root_dir) = dir.parent().and_then(|p| p.parent()) {
                    self.result.config_roots.push(root_dir.to_path_buf());
                }
            }
            _ => {}
        }
    }

    fn visit_symlink(&mut self, full: &Path, name: &str, dir: &Path, depth: usize) {
        // Dispatch by link target shape first; resolve failure (dangling) is ignored as a plain entry.
        let target_type = std::fs::metadata(full).map(|m| m.file_type());
        match target_type {
            Ok(t) if t.is_dir() => {
                // ROOT-005/007 cycle guardrail: canonical identity already seen (symlink cycles,
                // bind-mount cycles, alias path convergence) → skip + RK004 diagnostic.
                let canonical = std::fs::canonicalize(full).unwrap_or_else(|_| full.to_path_buf());
                if !self.descended_canonical.insert(canonical) {
                    self.result.cycles_skipped.push(full.to_path_buf());
                    self.result.diagnostics.push(RootDiagnostic::new(
                        RootDiagnosticCode::CycleSkipped,
                        full.to_string_lossy(),
                        "目录符号链接/挂载目标的 canonical 身份已在本次下降集合中,跳过以防循环",
                    ));
                    return;
                }
                self.visit_directory(full, name, depth);
            }
            Ok(t) if t.is_file() => {
                self.visit_file(full, name, dir);
            }
            _ => {}
        }
    }

    /// ROOT-004 boundary pre-scan: subdirectories containing `.git` (nested repos) and paths named by
    /// `.gitmodules`, plus vendored-list directories.
    fn prescan_boundaries(&mut self, dir: &Path, entries: &[std::fs::DirEntry]) {
        let names: Vec<String> = entries
            .iter()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        // vendored: current directory name hits the list (the workspace root itself does not count).
        if let Some(name) = dir.file_name().map(|n| n.to_string_lossy().into_owned()) {
            if VENDORED_DIR_NAMES.contains(&name.as_str()) {
                self.result.boundaries.push(Boundary {
                    kind: BoundaryKind::Vendored,
                    path: dir.to_path_buf(),
                });
            }
        }
        // Submodule paths named by .gitmodules (relative to the current directory).
        if names.iter().any(|n| n == ".gitmodules") {
            let gm = dir.join(".gitmodules");
            for sub in parse_gitmodules_paths(&gm) {
                self.result.boundaries.push(Boundary {
                    kind: BoundaryKind::Submodule,
                    path: dir.join(sub),
                });
            }
        }
        // .git directory marker (real submodule checkout shape; the name must be exact).
        if names.iter().any(|n| n == ".git") {
            let entry = entries
                .iter()
                .find(|e| e.file_name().to_string_lossy() == ".git");
            if let Some(e) = entry {
                if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    self.result.boundaries.push(Boundary {
                        kind: BoundaryKind::Submodule,
                        path: dir.to_path_buf(),
                    });
                }
            }
        }
    }
}

/// Engine source-root anchor: from the anchor file, walk up to an ancestor directory named `kbe`
/// (TS `findKbeRootAnchor`,`src/workspaceDiscovery.ts:209-221`)。
pub fn find_kbe_root_anchor(file: &Path) -> Option<PathBuf> {
    let mut dir = file.parent()?;
    loop {
        if dir.file_name().map(|n| n == "kbe").unwrap_or(false) {
            return Some(dir.to_path_buf());
        }
        let parent = dir.parent()?;
        dir = parent;
    }
}

/// Minimal `.gitmodules` parsing: only takes the value of `path = X` lines (ROOT-004).
fn parse_gitmodules_paths(gitmodules: &Path) -> Vec<String> {
    let text = match std::fs::read_to_string(gitmodules) {
        Ok(t) => t,
        Err(_) => return Vec::new(),
    };
    let mut paths = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("path") {
            let rest = rest.trim_start();
            if let Some(value) = rest.strip_prefix('=') {
                let value = value.trim();
                if !value.is_empty() {
                    paths.push(value.to_string());
                }
            }
        }
    }
    paths
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kode-root-scan-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn entitydef_cpp_without_kbe_ancestor_is_ignored() {
        // Engine source file names without a kbe ancestor: no engine source root recorded (do not fabricate).
        let dir = temp_dir("nokbe");
        std::fs::write(dir.join("entitydef.cpp"), "").unwrap();
        std::fs::write(dir.join("entity_table_mysql.cpp"), "").unwrap();
        let result = scan_workspace_anchors(&dir, &ScanOptions::default());
        assert!(result.kbe_source_roots.is_empty());
        // Direct probe: no kbe found upward → None; the root path itself has no parent → None.
        assert_eq!(find_kbe_root_anchor(&dir.join("entitydef.cpp")), None);
        assert_eq!(find_kbe_root_anchor(Path::new("/")), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn entitydef_cpp_with_kbe_ancestor_records_deduped_root() {
        // kbe ancestor shape: two anchor files hitting the same kbe root → deduped, recorded once.
        let dir = temp_dir("kbe");
        let src = dir.join("kbe/src/server");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("entitydef.cpp"), "").unwrap();
        std::fs::write(src.join("entity_table_mysql.cpp"), "").unwrap();
        let result = scan_workspace_anchors(&dir, &ScanOptions::default());
        assert_eq!(result.kbe_source_roots, vec![dir.join("kbe")]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn unreadable_dir_is_skipped_without_panicking() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("perm");
        let locked = dir.join("locked");
        // The readable leg: real entity_defs anchors.
        std::fs::create_dir_all(dir.join("entity_defs")).unwrap();
        std::fs::write(dir.join("entity_defs/ok.def"), "").unwrap();
        // The locked leg: anchors are inside; a read failure must skip the whole thing.
        std::fs::create_dir_all(locked.join("entity_defs")).unwrap();
        std::fs::write(locked.join("entity_defs/secret.def"), "").unwrap();
        let mut perms = std::fs::metadata(&locked).unwrap().permissions();
        perms.set_mode(0o000);
        std::fs::set_permissions(&locked, perms).unwrap();

        let result = scan_workspace_anchors(&dir, &ScanOptions::default());
        // Read failures skip without panic; only the readable leg's anchors get recorded.
        assert_eq!(result.entity_defs, vec![dir.join("entity_defs")]);

        let mut perms = std::fs::metadata(&locked).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&locked, perms).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symlink_follow_mode_resolves_targets_and_guards_cycles() {
        let dir = temp_dir("follow");
        let sub = dir.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("entities.xml"), "").unwrap();
        // Symlink → file: handled by the file branch (anchor name uses the link name).
        std::os::unix::fs::symlink(sub.join("entities.xml"), dir.join("entities.xml")).unwrap();
        // Symlink → directory (not a cycle): descend into the target.
        std::os::unix::fs::symlink(sub, dir.join("link")).unwrap();
        // Symlink → cycle (pointing back to the workspace root): canonical identity already seen → skip + RK004.
        std::os::unix::fs::symlink(&dir, dir.join("self")).unwrap();
        // Dangling symlinks: resolve failures are ignored as plain entries, no panic.
        std::os::unix::fs::symlink(dir.join("gone.xml"), dir.join("dangling.xml")).unwrap();

        let opts = ScanOptions {
            follow_dir_symlinks: true,
            ..Default::default()
        };
        let result = scan_workspace_anchors(&dir, &opts);
        // One entry per path: real directory sub/, directory link link/ (followed down),
        // file link entities.xml (recorded by link name).
        assert_eq!(result.entities_xml.len(), 3, "{:?}", result.entities_xml);
        let ends: Vec<String> = result
            .entities_xml
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        assert!(
            ends.iter().any(|s| s.ends_with("/sub/entities.xml")),
            "{ends:?}"
        );
        assert!(
            ends.iter().any(|s| s.ends_with("/link/entities.xml")),
            "{ends:?}"
        );
        assert!(
            ends.iter().any(|s| s.ends_with("/entities.xml")),
            "{ends:?}"
        );
        // The cycle is skipped and carries an RK004 diagnostic.
        assert_eq!(
            result.cycles_skipped.len(),
            1,
            "{:?}",
            result.cycles_skipped
        );
        assert!(result.cycles_skipped[0].to_string_lossy().ends_with("self"));
        assert_eq!(result.diagnostics.len(), 1);
        assert_eq!(result.diagnostics[0].code.code(), "RK004");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn boundaries_mark_submodules_vendored_and_git_markers() {
        let dir = temp_dir("boundary");
        // Vendored-list directories: anchors inside the boundary still enter the raw set, downgraded at resolve time.
        let vendor = dir.join("vendor");
        std::fs::create_dir_all(vendor.join("lib")).unwrap();
        std::fs::write(vendor.join("lib/x.def"), "").unwrap();
        // Submodule paths named by .gitmodules.
        std::fs::write(
            dir.join(".gitmodules"),
            "[submodule \"a\"]\npath = othermod\npath =\nsubpath = ignored\n",
        )
        .unwrap();
        // Real submodule checkout shape: .git directory marker (the name must be exact).
        let nested = dir.join("nested");
        std::fs::create_dir_all(nested.join(".git")).unwrap();
        std::fs::write(nested.join("entities.xml"), "").unwrap();
        // A sibling directory with a .git file (not a directory) → does not count as a boundary marker.
        let filegit = dir.join("filegit");
        std::fs::create_dir_all(&filegit).unwrap();
        std::fs::write(filegit.join(".git"), "gitdir: elsewhere\n").unwrap();

        let result = scan_workspace_anchors(&dir, &ScanOptions::default());
        let submodule_paths: Vec<String> = result
            .boundaries
            .iter()
            .filter(|b| b.kind == BoundaryKind::Submodule)
            .map(|b| b.path.to_string_lossy().into_owned())
            .collect();
        // gitmodules naming + .git directory marker each record one entry (different paths); a .git file does not count.
        assert_eq!(submodule_paths.len(), 2, "{submodule_paths:?}");
        assert!(
            submodule_paths.iter().any(|p| p.ends_with("othermod")),
            "{submodule_paths:?}"
        );
        assert!(
            submodule_paths.iter().any(|p| p.ends_with("nested")),
            "{submodule_paths:?}"
        );
        let vendored: Vec<_> = result
            .boundaries
            .iter()
            .filter(|b| b.kind == BoundaryKind::Vendored)
            .collect();
        assert_eq!(vendored.len(), 1);
        assert!(vendored[0].path.ends_with("vendor"));
        // Inside/outside-boundary anchor judgment.
        assert!(result.anchor_is_foreign(&dir, &vendor.join("lib/x.def")));
        assert!(result.anchor_is_foreign(&dir, &nested.join("entities.xml")));
        assert!(!result.anchor_is_foreign(&dir, &dir.join("outside.def")));
        // The boundary itself does not count as an "internal anchor" (must be strictly inside the boundary).
        assert!(!result.anchor_is_foreign(&dir, &nested));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn gitmodules_parser_tolerates_malformed_lines_and_missing_file() {
        let dir = temp_dir("gm");
        let gm = dir.join(".gitmodules");
        // Only `path =`-prefixed lines yield values; empty values/other keys/inexact prefixes are all skipped.
        std::fs::write(
            &gm,
            "path = a\npath  =  b\ncpath = c\npathX = d\npath =\n   path = e\n",
        )
        .unwrap();
        assert_eq!(parse_gitmodules_paths(&gm), vec!["a", "b", "e"]);
        // Read failure (path missing) → empty table, no panic.
        assert!(parse_gitmodules_paths(&dir.join("missing.gitmodules")).is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn prescan_with_root_less_dir_name_is_noop() {
        // The workspace root itself has no file_name (e.g. "/"): vendored detection is skipped, no panic.
        let mut scanner = AnchorScanner::new(&ScanOptions::default());
        scanner.prescan_boundaries(Path::new("/"), &[]);
        assert!(scanner.result.boundaries.is_empty());
    }

    #[test]
    fn default_options_mirror_ts_scan_budgets() {
        // Default budgets share the source with TS (ROOT-013): depth 7 / nonzero entry cap.
        let opts = ScanOptions::default();
        assert_eq!(opts.max_depth, 7);
        assert!(opts.max_visited >= 20000);
        assert!(!opts.follow_dir_symlinks);
    }
}
