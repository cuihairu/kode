//! ROOT-008 engine config rule porting (evidenced): every constant and predicate aligns with
//! `src/workspaceDiscovery.ts`'s existing implementation; each carries a TS file:line note.
//! The parity gate (ROOT-010) guarantees these rules match TS on the same input and output.

use std::path::{Path, PathBuf};

/// The convention path constants, ported verbatim from `src/workspaceDiscovery.ts:16-47`
/// (`DISCOVERY_CONVENTIONS`). Changing any one requires: (1) the same change on the TS side; (2) regenerating
/// the golden; (3) syncing docs/kode2/pr-006.md's evidence table.
#[derive(Debug, Clone)]
pub struct DiscoveryConventions {
    pub entity_defs: &'static [&'static str],
    pub entities_xml: &'static [&'static str],
    pub types_xml: &'static [&'static str],
    /// The engine source root anchor: this repo's fork uses kbe/src/lib, the original uses kbe/src/common
    /// (TS `src/workspaceDiscovery.ts:39-43`)。
    pub kbe_source_anchors: &'static [&'static str],
    /// The asset-root convention candidates (TS `src/workspaceDiscovery.ts:46`; '' means the workspace root itself).
    pub config_roots: &'static [&'static str],
}

/// Shares its source with TS `DISCOVERY_CONVENTIONS` (evidence: `src/workspaceDiscovery.ts:16-47`).
pub const CONVENTIONS: DiscoveryConventions = DiscoveryConventions {
    entity_defs: &[
        "entity_defs",
        "scripts/entity_defs",
        "assets/scripts/entity_defs",
        "server_assets/scripts/entity_defs",
    ],
    entities_xml: &[
        "entities.xml",
        "scripts/entities.xml",
        "assets/scripts/entities.xml",
        "server_assets/scripts/entities.xml",
    ],
    types_xml: &[
        "types.xml",
        "entity_defs/types.xml",
        "scripts/entity_defs/types.xml",
        "assets/scripts/entity_defs/types.xml",
        "server_assets/scripts/entity_defs/types.xml",
        "scripts/types.xml",
        "assets/scripts/types.xml",
    ],
    kbe_source_anchors: &[
        "kbe/src/lib/entitydef/entitydef.cpp",
        "kbe/src/lib/db_mysql/entity_table_mysql.cpp",
        "kbe/src/common/entitydef/entitydef.cpp",
    ],
    config_roots: &["", "assets", "server_assets"],
};

/// The bounded deep-scan cap, ported from TS `src/workspaceDiscovery.ts:103-104`.
pub const DEFAULT_SCAN_DEPTH: usize = 7;
pub const DEFAULT_SCAN_MAX_VISITED: usize = 20_000;

/// The sensitive directory list (ROOT-009), verbatim-aligned with TS `SKIP_DIRECTORY_NAMES`
/// (`src/workspaceDiscovery.ts:100`):node_modules/.git/.vscode/out/dist,
/// plus dot-prefixed directory pruning (TS `src/workspaceDiscovery.ts:168`).
/// Note: this is the discovery layer's list, narrower than kode-vfs::walk's DEFAULT_EXCLUDED_DIRS
/// (VFS-007's file-classification scan list) — the two layers each carry their own evidence criteria and never overwrite each other;
/// parity (ROOT-010) requires verbatim agreement with this list.
pub const SKIP_DIRECTORY_NAMES: &[&str] = &["node_modules", ".git", ".vscode", "out", "dist"];

pub fn is_skipped_directory_name(name: &str) -> bool {
    SKIP_DIRECTORY_NAMES.contains(&name) || name.starts_with('.')
}

/// The asset-root acceptance predicate (ROOT-008/ROOT-015): the engine starts with that directory as cwd and reads
/// `<root>/res/server/kbengine.xml`; ported from TS `hasEngineConfigProbe`
/// (`src/workspaceDiscovery.ts:58-66`; the probe's criteria match `serverManager`).
pub fn has_engine_config_probe(config_root: &Path) -> bool {
    config_root
        .join("res")
        .join("server")
        .join("kbengine.xml")
        .is_file()
}

/// The asset-root convention candidates: the static list + first-level `*_assets` directories (the dynamic segment), ported from TS
/// `conventionalConfigRoots` (`src/workspaceDiscovery.ts:76-98`; the dynamic
/// segment reads one level only; a readdir failure falls back to the static list). Returns absolute paths; order = priority order.
pub fn conventional_config_roots(workspace_root: &Path) -> Vec<PathBuf> {
    let statics: Vec<PathBuf> = CONVENTIONS
        .config_roots
        .iter()
        .map(|rel| workspace_root.join(rel))
        .collect();
    let entries = match std::fs::read_dir(workspace_root) {
        Ok(rd) => rd,
        Err(_) => return statics,
    };
    let mut dynamics: Vec<PathBuf> = Vec::new();
    for entry in entries.filter_map(|e| e.ok()) {
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_dir && name.ends_with("_assets") {
            dynamics.push(workspace_root.join(name));
        }
    }
    let mut merged = statics;
    for d in dynamics {
        if !merged.contains(&d) {
            merged.push(d);
        }
    }
    merged
}

/// The candidate chain takes the first existing entry (TS `firstExisting`, `src/workspaceDiscovery.ts:289-296`).
pub fn first_existing(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|c| c.exists()).cloned()
}

/// Only a unique hit counts; with multiple candidates, prefer absence over guessing (ROOT-001; TS `firstSingle`,
/// `src/workspaceDiscovery.ts:303-305` and its comment: multiple candidates go to the activation-time ask memory;
/// the sync read path never silently rewrites the def root).
pub fn first_single(candidates: &[PathBuf]) -> Option<PathBuf> {
    if candidates.len() == 1 {
        Some(candidates[0].clone())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skipped_directory_names_cover_list_and_dot_prefix() {
        for name in SKIP_DIRECTORY_NAMES {
            assert!(is_skipped_directory_name(name));
        }
        assert!(is_skipped_directory_name(".cache"));
        assert!(!is_skipped_directory_name("scripts"));
        assert!(!is_skipped_directory_name("node_modulesx"));
    }

    #[test]
    fn engine_config_probe_requires_res_server_kbengine_xml() {
        let dir = std::env::temp_dir().join(format!(
            "kode-root-conv-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("res/server")).unwrap();
        assert!(
            !has_engine_config_probe(&dir),
            "缺 kbengine.xml 不算探针命中"
        );
        std::fs::write(dir.join("res/server/kbengine.xml"), "").unwrap();
        assert!(has_engine_config_probe(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn config_roots_fall_back_to_statics_when_read_dir_fails() {
        // Root absent/unreadable: a readdir failure falls back to the static list — no panic, no fabrication.
        let missing = Path::new("/nonexistent-kode-root-probe");
        let roots = conventional_config_roots(missing);
        assert_eq!(
            roots,
            vec![
                missing.to_path_buf(),
                missing.join("assets"),
                missing.join("server_assets"),
            ]
        );
    }

    #[test]
    fn config_roots_append_star_assets_dirs_without_duplicating_statics() {
        let dir = std::env::temp_dir().join(format!(
            "kode-root-conv2-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("my_assets")).unwrap();
        std::fs::create_dir_all(dir.join("server_assets")).unwrap();
        std::fs::create_dir_all(dir.join("plain")).unwrap();
        let roots = conventional_config_roots(&dir);
        // The static list first (priority order), dynamic *_assets appended; a *_assets sharing a name with a static entry is
        // not double-collected; non-*_assets directories stay out.
        assert_eq!(
            roots,
            vec![
                dir.clone(),
                dir.join("assets"),
                dir.join("server_assets"),
                dir.join("my_assets"),
            ]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn first_existing_and_first_single_follow_docs() {
        let real = std::env::temp_dir();
        let fake = PathBuf::from("/nonexistent-kode-root-probe/x.def");
        // first_existing: skip absent entries, take the first that really exists.
        assert_eq!(
            first_existing(&[fake.clone(), real.clone()]),
            Some(real.clone())
        );
        assert_eq!(first_existing(std::slice::from_ref(&fake)), None);
        // first_single: return only with a unique candidate; 0/multiple candidates prefer absence over guessing.
        assert_eq!(
            first_single(std::slice::from_ref(&real)),
            Some(real.clone())
        );
        assert_eq!(first_single(&[]), None);
        assert_eq!(first_single(&[real.clone(), fake]), None);
    }
}
