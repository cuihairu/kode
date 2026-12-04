//! ROOT-001/012/014/015 root resolution: the priority chain, prefer-missing over guessing, the engine location families,
//! multi-root ownership, and "diagnostics on fresh start only".
//!
//! Porting evidence (ROOT-008/015, aligned function by function with TS):
//! - def root family resolution `src/workspaceDiscovery.ts:308-332` (memory first, otherwise only a
//!   unique deep-scan hit is accepted);
//! - assets root resolution `src/workspaceDiscovery.ts:340-352` (convention probe hit → memory-
//!   verified probe → unique deep-scan hit);
//! - engine source root `src/workspaceDiscovery.ts:358-367` (convention anchor direct check → first
//!   deep-scan item);
//! - engine messages table two-name four-level `src/workspaceDiscovery.ts:382-413` (user copy →
//!   source-root user copy → defaults → source-root defaults);
//! - candidate inventory and ambiguity decision `src/workspaceDiscovery.ts:423-469`.
//!
//! Behavioral differences (declared honestly, see docs/kode2/pr-006.md): an in-boundary anchor (ROOT-004)
//! degrades to producing a resolution set when non-boundary candidates exist — TS has no such concept; it is a kode-root extension;
//! explicit-config priority sits in TS at the layout assembly layer, while here it is folded in as the first tier of the resolution chain (ROOT-001).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use kode_vfs::store::RootId;

use crate::conventions::{
    conventional_config_roots, first_existing, first_single, has_engine_config_probe, CONVENTIONS,
};
use crate::diag::{RootDiagnostic, RootDiagnosticCode};
use crate::platform::{case_folds, PlatformTarget, RootPath};
use crate::scan::{BoundaryKind, ScanOptions, ScanResult};

/// Anchor key (aligned with TS `DiscoveryKey`, `src/workspaceDiscovery.ts:230`, extended
/// two location families on the engine side).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum AnchorKey {
    EntityDefs,
    EntitiesXml,
    TypesXml,
    ConfigRoot,
    KbeSourceRoot,
    MessagesXml,
}

impl AnchorKey {
    pub fn label(self) -> &'static str {
        match self {
            AnchorKey::EntityDefs => "实体定义目录 entity_defs",
            AnchorKey::EntitiesXml => "entities.xml",
            AnchorKey::TypesXml => "types.xml",
            AnchorKey::ConfigRoot => "服务器资产根 kbengine.assetsRoot",
            AnchorKey::KbeSourceRoot => "引擎源码根 kbe/",
            AnchorKey::MessagesXml => "引擎消息表 messages_fixed.xml",
        }
    }
}

/// Field status (aligned with TS `DiscoveryFieldStatus`, `src/workspaceDiscovery.ts:520`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldStatus {
    /// Resolution succeeded and the path truly exists.
    Ok,
    /// Multiple candidates unresolved (better none than guessing; defer to activation-time memory prompt).
    Ambiguous,
    /// No usable path resolved.
    Missing,
    /// Unresolvable but normal for this workspace shape (e.g. pure asset repo has no engine messages table); not counted as a problem.
    Informational,
}

/// Value source (aligned with TS `DiscoveryValueSource`, `src/workspaceDiscovery.ts:522-529`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolutionSource {
    ExplicitConfig,
    RememberedChoice,
    Convention,
    DeepScan,
    Derived,
    Fallback,
    None,
}

/// Explicit config input (first level of ROOT-001 priority chain; lives in assembly layer in TS, made explicit here).
#[derive(Debug, Clone, Default)]
pub struct ExplicitConfig {
    pub entity_defs: Option<String>,
    pub entities_xml: Option<String>,
    pub types_xml: Option<String>,
    pub config_root: Option<String>,
}

/// Single-field resolution report.
#[derive(Debug, Clone)]
pub struct FieldReport {
    pub key: AnchorKey,
    pub status: FieldStatus,
    pub resolved: Option<PathBuf>,
    pub source: ResolutionSource,
    /// Full set of deep scan hits (sorted, deduped).
    pub scan_hits: Vec<PathBuf>,
    /// Convention chain hits (existing entries, absolute paths).
    pub convention_hits: Vec<PathBuf>,
    pub remembered: Option<PathBuf>,
    pub explicit: Option<String>,
    /// ROOT-004: resolved result falls within repo/factory boundary.
    pub foreign: bool,
}

/// One discovery report (ROOT-012: when `from_cache=true`, diagnostics are always empty).
#[derive(Debug, Clone)]
pub struct DiscoveryReport {
    pub workspace_root: PathBuf,
    pub from_cache: bool,
    pub fields: Vec<FieldReport>,
    pub diagnostics: Vec<RootDiagnostic>,
    pub scan_visited: usize,
    pub scan_truncated: bool,
}

impl DiscoveryReport {
    /// Number of problem fields (outside ok/informational).
    pub fn issue_count(&self) -> usize {
        self.fields
            .iter()
            .filter(|f| !matches!(f.status, FieldStatus::Ok | FieldStatus::Informational))
            .count()
    }
}

/// Discovery engine: scan cache + memory selection + priority resolution (ROOT-001/012).
#[derive(Debug)]
pub struct DiscoveryEngine {
    pub platform: PlatformTarget,
    options: ScanOptions,
    scans: HashMap<PathBuf, Arc<ScanResult>>,
    remembered: HashMap<(PathBuf, AnchorKey), PathBuf>,
}

impl Default for DiscoveryEngine {
    fn default() -> Self {
        Self::new(PlatformTarget::detect())
    }
}

impl DiscoveryEngine {
    pub fn new(platform: PlatformTarget) -> DiscoveryEngine {
        DiscoveryEngine {
            platform,
            options: ScanOptions::default(),
            scans: HashMap::new(),
            remembered: HashMap::new(),
        }
    }

    pub fn with_options(platform: PlatformTarget, options: ScanOptions) -> DiscoveryEngine {
        DiscoveryEngine {
            platform,
            options,
            scans: HashMap::new(),
            remembered: HashMap::new(),
        }
    }

    /// Memory selection obtained from activation-time prompt (ROOT-001 second level).
    pub fn set_remembered(&mut self, workspace_root: &Path, key: AnchorKey, path: PathBuf) {
        self.remembered
            .insert((workspace_root.to_path_buf(), key), path);
    }

    pub fn remembered(&self, workspace_root: &Path, key: AnchorKey) -> Option<&PathBuf> {
        self.remembered
            .get(&(workspace_root.to_path_buf(), key))
            .filter(|p| p.exists())
    }

    /// Scan result (cache hit returns cache; the cache face of ROOT-012).
    pub fn scan_result(&mut self, workspace_root: &Path) -> Arc<ScanResult> {
        if let Some(cached) = self.scans.get(workspace_root) {
            return cached.clone();
        }
        let result = Arc::new(crate::scan::scan_workspace_anchors(
            workspace_root,
            &self.options,
        ));
        self.scans
            .insert(workspace_root.to_path_buf(), result.clone());
        result
    }

    /// Invalidate (ROOT-012: after invalidation, next discover re-runs cold and re-emits diagnostics).
    pub fn invalidate(&mut self, workspace_root: &Path) {
        self.scans.remove(workspace_root);
    }

    /// Full discovery (ROOT-001): cold run produces diagnostics, cache hit only reports the table (ROOT-012).
    pub fn discover(
        &mut self,
        workspace_root: &Path,
        explicit: &ExplicitConfig,
    ) -> DiscoveryReport {
        let from_cache = self.scans.contains_key(workspace_root);
        let scan = self.scan_result(workspace_root);
        let fields = vec![
            self.resolve_anchor_field(
                workspace_root,
                AnchorKey::EntityDefs,
                &scan,
                |ws| convention_hits(ws, CONVENTIONS.entity_defs),
                explicit.entity_defs.as_deref(),
            ),
            self.resolve_anchor_field(
                workspace_root,
                AnchorKey::EntitiesXml,
                &scan,
                |ws| convention_hits(ws, CONVENTIONS.entities_xml),
                explicit.entities_xml.as_deref(),
            ),
            self.resolve_anchor_field(
                workspace_root,
                AnchorKey::TypesXml,
                &scan,
                |ws| convention_hits(ws, CONVENTIONS.types_xml),
                explicit.types_xml.as_deref(),
            ),
            self.resolve_config_field(workspace_root, &scan, explicit.config_root.as_deref()),
            self.resolve_kbe_source_field(workspace_root, &scan),
            self.resolve_messages_field(workspace_root, &scan),
        ];

        let mut diagnostics: Vec<RootDiagnostic> = Vec::new();
        if from_cache {
            // ROOT-012: cache hit does not re-emit diagnostics (the report still has full fields).
            return DiscoveryReport {
                workspace_root: workspace_root.to_path_buf(),
                from_cache,
                fields,
                diagnostics,
                scan_visited: scan.scan_visited,
                scan_truncated: scan.scan_truncated,
            };
        }
        for field in &fields {
            if field.status == FieldStatus::Ambiguous {
                let n = union_existing(&field.convention_hits, &field.scan_hits).len();
                diagnostics.push(RootDiagnostic::new(
                    RootDiagnosticCode::AmbiguousAnchor,
                    field.key.label(),
                    format!("找到 {n} 个候选但未选定:宁缺勿猜,交激活期一次性询问记忆"),
                ));
            }
            if field.foreign {
                diagnostics.push(RootDiagnostic::new(
                    RootDiagnosticCode::ForeignAnchorDeprioritized,
                    field
                        .resolved
                        .as_ref()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    "解析结果落在 submodule/vendored 边界内,仅作降级使用",
                ));
            }
        }
        if scan.scan_truncated {
            diagnostics.push(RootDiagnostic::new(
                RootDiagnosticCode::ScanTruncated,
                workspace_root.to_string_lossy(),
                format!(
                    "有界深扫描触顶截断(深度 {}/条目 {}),命中集可能不全",
                    self.options.max_depth, self.options.max_visited
                ),
            ));
        }
        if !scan.skipped_sensitive.is_empty() {
            diagnostics.push(RootDiagnostic::new(
                RootDiagnosticCode::SensitiveDirPruned,
                workspace_root.to_string_lossy(),
                format!(
                    "敏感目录剪枝 {} 个(逐目录见 scan.skipped_sensitive 台账)",
                    scan.skipped_sensitive.len()
                ),
            ));
        }
        DiscoveryReport {
            workspace_root: workspace_root.to_path_buf(),
            from_cache,
            fields,
            diagnostics,
            scan_visited: scan.scan_visited,
            scan_truncated: scan.scan_truncated,
        }
    }

    /// def root family field (ROOT-001 priority chain; explicit config -> memory -> unique hit;
    /// multiple candidates: better none than guessing).
    fn resolve_anchor_field(
        &self,
        workspace_root: &Path,
        key: AnchorKey,
        scan: &ScanResult,
        conventions_of: impl Fn(&Path) -> Vec<PathBuf>,
        explicit: Option<&str>,
    ) -> FieldReport {
        let convention_hits = conventions_of(workspace_root);
        let scan_hits = match key {
            AnchorKey::EntityDefs => &scan.entity_defs,
            AnchorKey::EntitiesXml => &scan.entities_xml,
            AnchorKey::TypesXml => &scan.types_xml,
            _ => unreachable!("anchor field invoked with engine-side key"),
        };
        let remembered = self.remembered(workspace_root, key).cloned();
        let explicit = explicit.map(str::to_string);
        let validator = |p: &Path| p.exists();
        resolve_field_common(
            workspace_root,
            key,
            scan,
            convention_hits,
            scan_hits.clone(),
            remembered,
            explicit,
            validator,
        )
    }

    /// Asset root field (ROOT-015, TS `resolveDiscoveredConfigRoot` semantics):
    /// convention probe hit -> explicit/memory (probe-validated) -> deep scan unique hit.
    fn resolve_config_field(
        &self,
        workspace_root: &Path,
        scan: &ScanResult,
        explicit: Option<&str>,
    ) -> FieldReport {
        let conventional = conventional_config_roots(workspace_root);
        let convention_hits: Vec<PathBuf> = conventional
            .iter()
            .filter(|p| has_engine_config_probe(p))
            .cloned()
            .collect();
        let remembered = self
            .remembered(workspace_root, AnchorKey::ConfigRoot)
            .cloned();
        let explicit = explicit.map(str::to_string);
        let validator = |p: &Path| has_engine_config_probe(p);
        resolve_field_common(
            workspace_root,
            AnchorKey::ConfigRoot,
            scan,
            convention_hits,
            scan.config_roots.clone(),
            remembered,
            explicit,
            validator,
        )
    }

    /// Engine source root (ROOT-015, TS `resolveKbeSourceRoot` semantics):
    /// direct convention anchor lookup looking upward for kbe -> first deep scan item.
    fn resolve_kbe_source_field(&self, workspace_root: &Path, scan: &ScanResult) -> FieldReport {
        let convention_hits: Vec<PathBuf> = CONVENTIONS
            .kbe_source_anchors
            .iter()
            .map(|a| workspace_root.join(a))
            .filter(|p| p.exists())
            .collect();
        let conventional_root =
            first_existing(&convention_hits).and_then(|p| crate::scan::find_kbe_root_anchor(&p));
        let resolved = conventional_root
            .clone()
            .or_else(|| scan.kbe_source_roots.first().cloned());
        let source = if resolved.is_none() {
            ResolutionSource::None
        } else if conventional_root.is_some() {
            ResolutionSource::Convention
        } else {
            ResolutionSource::DeepScan
        };
        let status = match &resolved {
            Some(p) if p.exists() => FieldStatus::Ok,
            // Missing engine source root is normal for pure asset workspaces (same semantics as messages table informational);
            // installed in engine repo but unresolvable is expressed by the upper-layer binPath report.
            None => FieldStatus::Informational,
            Some(_) => FieldStatus::Missing,
        };
        FieldReport {
            key: AnchorKey::KbeSourceRoot,
            status,
            foreign: resolved
                .as_deref()
                .map(|r| scan.anchor_is_foreign(workspace_root, r))
                .unwrap_or(false),
            resolved,
            source,
            scan_hits: scan.kbe_source_roots.clone(),
            convention_hits,
            remembered: None,
            explicit: None,
        }
    }

    /// Engine messages table two-name four-level (ROOT-015, TS `resolveEngineMessagesXmlFrom`
    /// `src/workspaceDiscovery.ts:382-409`)。
    fn resolve_messages_field(&self, workspace_root: &Path, scan: &ScanResult) -> FieldReport {
        let kbe_root = self.resolve_kbe_source_field(workspace_root, scan);
        let resolved = resolve_engine_messages_xml(scan, kbe_root.resolved.as_deref());
        // Status semantics (TS :756-760): ok; no source root and workspace has no messages table = informational;
        // source root present but neither copy exists = missing.
        let status = match &resolved {
            Some(p) if p.exists() => FieldStatus::Ok,
            _ if kbe_root.resolved.is_none() => FieldStatus::Informational,
            _ => FieldStatus::Missing,
        };
        let source = if resolved.is_some() {
            ResolutionSource::Derived
        } else {
            ResolutionSource::None
        };
        FieldReport {
            key: AnchorKey::MessagesXml,
            status,
            foreign: false,
            resolved,
            source,
            scan_hits: scan.messages_xml.clone(),
            convention_hits: Vec::new(),
            remembered: None,
            explicit: None,
        }
    }
}

/// Messages table two-name four-level (ROOT-015; pure function, line-by-line with TS `resolveEngineMessagesXmlFrom`
/// alignment: (1) scanned user copy (2) source-root user copy (3) scanned defaults
/// (4) source-root defaults; user copy and defaults each stay in their own tree).
pub fn resolve_engine_messages_xml(scan: &ScanResult, kbe_root: Option<&Path>) -> Option<PathBuf> {
    let scan_hit = |name: &str| {
        scan.messages_xml
            .iter()
            .find(|p| p.file_name().map(|n| n == name).unwrap_or(false))
            .cloned()
    };
    if let Some(user) = scan_hit("messages_fixed.xml") {
        return Some(user);
    }
    if let Some(root) = kbe_root {
        let source_user = root.join("res").join("server").join("messages_fixed.xml");
        if source_user.exists() {
            return Some(source_user);
        }
    }
    if let Some(defaults) = scan_hit("messages_fixed_defaults.xml") {
        return Some(defaults);
    }
    if let Some(root) = kbe_root {
        let source_defaults = root
            .join("res")
            .join("server")
            .join("messages_fixed_defaults.xml");
        if source_defaults.exists() {
            return Some(source_defaults);
        }
    }
    None
}

/// Messages table two-name labels (ROOT-015; engine load order: defaults load first as base, user copy loads after to
/// override; evidence in TS `src/workspaceDiscovery.ts:370-374`).
pub const ENGINE_MESSAGES_LABELS: [(&str, &str); 2] = [
    ("messages_fixed.xml", "用户副本(生效表)"),
    ("messages_fixed_defaults.xml", "缺省表(打底)"),
];

#[allow(clippy::too_many_arguments)]
fn resolve_field_common(
    workspace_root: &Path,
    key: AnchorKey,
    scan: &ScanResult,
    convention_hits: Vec<PathBuf>,
    scan_hits: Vec<PathBuf>,
    remembered: Option<PathBuf>,
    explicit: Option<String>,
    validator: impl Fn(&Path) -> bool,
) -> FieldReport {
    // ROOT-001: (1) explicit config (validated) -> (2) memory selection (validated) -> (3) unique hit.
    let explicit_resolved = explicit
        .as_deref()
        .map(|v| resolve_against_workspace(workspace_root, v))
        .filter(|p| validator(p));
    let remembered_resolved = remembered.clone().filter(|p| validator(p));
    // Boundary downgrade (ROOT-004): when non-boundary candidates exist, out-of-boundary candidates leave the resolution set.
    let demoted_scan_hits = demote_foreign(workspace_root, scan, &scan_hits);
    let resolved = explicit_resolved
        .clone()
        .or(remembered_resolved.clone())
        .or_else(|| first_single(&demoted_scan_hits));
    let existing = union_existing(&convention_hits, &scan_hits);
    let status = match &resolved {
        Some(p) if validator(p) => FieldStatus::Ok,
        _ if existing.len() > 1 => FieldStatus::Ambiguous,
        _ => FieldStatus::Missing,
    };
    let source = source_of(
        resolved.as_deref(),
        explicit_resolved.as_deref(),
        remembered_resolved.as_deref(),
        &convention_hits,
        &scan_hits,
        &existing,
    );
    FieldReport {
        key,
        status,
        foreign: resolved
            .as_deref()
            .map(|r| scan.anchor_is_foreign(workspace_root, r))
            .unwrap_or(false),
        resolved,
        source,
        scan_hits,
        convention_hits,
        remembered,
        explicit,
    }
}

/// ROOT-004: in-boundary candidate downgrade -- when non-boundary candidates exist return the non-boundary subset, else unchanged
/// (the subject of better-none-than-guessing is candidate count, not boundary).
fn demote_foreign(workspace_root: &Path, scan: &ScanResult, hits: &[PathBuf]) -> Vec<PathBuf> {
    let inner: Vec<PathBuf> = hits
        .iter()
        .filter(|p| !scan.anchor_is_foreign(workspace_root, p))
        .cloned()
        .collect();
    if inner.is_empty() || inner.len() == hits.len() {
        hits.to_vec()
    } else {
        inner
    }
}

#[allow(clippy::too_many_arguments)]
fn source_of(
    resolved: Option<&Path>,
    explicit: Option<&Path>,
    remembered: Option<&Path>,
    conventions: &[PathBuf],
    scan_hits: &[PathBuf],
    _existing: &[PathBuf],
) -> ResolutionSource {
    let Some(resolved) = resolved else {
        return ResolutionSource::None;
    };
    if explicit.map(|e| e == resolved).unwrap_or(false) {
        return ResolutionSource::ExplicitConfig;
    }
    if remembered.map(|r| r == resolved).unwrap_or(false) {
        return ResolutionSource::RememberedChoice;
    }
    if conventions.iter().any(|c| c == resolved) {
        return ResolutionSource::Convention;
    }
    if scan_hits.iter().any(|s| s == resolved) {
        return ResolutionSource::DeepScan;
    }
    if resolved.exists() {
        ResolutionSource::Derived
    } else {
        ResolutionSource::Fallback
    }
}

fn union_existing(a: &[PathBuf], b: &[PathBuf]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for p in a.iter().chain(b.iter()) {
        if p.exists() && !out.contains(p) {
            out.push(p.clone());
        }
    }
    out
}

/// Convention chain hits (existing entries; absolute paths, convention order = priority order).
fn convention_hits(workspace_root: &Path, conventions: &[&str]) -> Vec<PathBuf> {
    conventions
        .iter()
        .map(|rel| workspace_root.join(rel))
        .filter(|p| p.exists())
        .collect()
}

/// Raw config value resolution: `${workspaceFolder}` placeholder and relative paths
/// (TS `resolveAgainstWorkspace`,`src/workspaceDiscovery.ts:853-856`)。
pub fn resolve_against_workspace(workspace_root: &Path, value: &str) -> PathBuf {
    let with_workspace = if workspace_root
        .as_os_str()
        .to_string_lossy()
        .contains("${workspaceFolder}")
    {
        value.to_string()
    } else {
        value.replace("${workspaceFolder}", &workspace_root.to_string_lossy())
    };
    let p = PathBuf::from(&with_workspace);
    if p.is_absolute() {
        p
    } else {
        workspace_root.join(p)
    }
}

/// ROOT-014 multi-root registration and ownership: registration order = priority order, longest-prefix ownership, platform case-folding aware.
/// Identity layer still uses kode-vfs `RootId`; discovery layer does not invent identities.
#[derive(Debug)]
pub struct PlatformRootRegistry {
    platform: PlatformTarget,
    roots: Vec<(RootId, RootPath)>,
}

impl PlatformRootRegistry {
    pub fn new(platform: PlatformTarget) -> PlatformRootRegistry {
        PlatformRootRegistry {
            platform,
            roots: Vec::new(),
        }
    }

    /// Register a root (registration order is priority order; duplicate identity returns existing id idempotently).
    pub fn register(&mut self, path: &str) -> Result<RootId, crate::platform::RootPathError> {
        let rp = RootPath::parse(path, self.platform)?;
        if let Some((id, _)) = self.roots.iter().find(|(_, r)| r.identity_eq(&rp)) {
            return Ok(*id);
        }
        let id = RootId(self.roots.len() as u32 + 1); // 0 = UNROOTED(VFS-002)
        self.roots.push((id, rp));
        Ok(id)
    }

    pub fn roots(&self) -> &[(RootId, RootPath)] {
        &self.roots
    }

    /// Longest-prefix ownership (platform case-folding aware; no owner = None, caller falls to UNROOTED).
    pub fn root_for(&self, path: &RootPath) -> Option<RootId> {
        let mut best: Option<(RootId, usize)> = None;
        for (id, root) in &self.roots {
            let root_s = root.as_path();
            let p = path.as_path();
            let is_prefix = if case_folds(self.platform) {
                let lower_p = p.to_ascii_lowercase();
                let lower_r = root_s.to_ascii_lowercase();
                lower_p.starts_with(&lower_r)
            } else {
                p.starts_with(root_s.as_str())
            };
            if is_prefix {
                let len = root_s.len();
                if best.map(|(_, l)| len > l).unwrap_or(true) {
                    best = Some((*id, len));
                }
            }
        }
        best.map(|(id, _)| id)
    }

    /// Prefix conflict diagnostic entry (same semantics as VFS-009 overlapping_roots).
    pub fn overlapping(&self, path: &RootPath) -> Vec<RootId> {
        self.roots
            .iter()
            .filter(|(_, root)| {
                if case_folds(self.platform) {
                    path.as_path()
                        .to_ascii_lowercase()
                        .starts_with(&root.as_path().to_ascii_lowercase())
                } else {
                    path.as_path().starts_with(root.as_path().as_str())
                }
            })
            .map(|(id, _)| *id)
            .collect()
    }

    /// Boundary category alias (for tests and diagnostics).
    pub fn boundary_kind_label(kind: BoundaryKind) -> &'static str {
        match kind {
            BoundaryKind::Submodule => "submodule",
            BoundaryKind::Vendored => "vendored",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kode-root-resolve-{tag}-{}-{}",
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
    fn anchor_key_labels_are_non_empty_for_every_key() {
        for key in [
            AnchorKey::EntityDefs,
            AnchorKey::EntitiesXml,
            AnchorKey::TypesXml,
            AnchorKey::ConfigRoot,
            AnchorKey::KbeSourceRoot,
            AnchorKey::MessagesXml,
        ] {
            assert!(!key.label().is_empty(), "{key:?} 缺标签");
        }
        assert_eq!(
            AnchorKey::ConfigRoot.label(),
            "服务器资产根 kbengine.assetsRoot"
        );
        assert_eq!(AnchorKey::KbeSourceRoot.label(), "引擎源码根 kbe/");
    }

    #[test]
    fn default_engine_uses_host_platform_and_discovers() {
        // Default must use the actual host, including Windows and macOS.
        let mut engine = DiscoveryEngine::default();
        assert_eq!(engine.platform, PlatformTarget::detect());
        let dir = temp_dir("default");
        std::fs::create_dir_all(dir.join("entity_defs")).unwrap();
        let report = engine.discover(&dir, &ExplicitConfig::default());
        let defs = report
            .fields
            .iter()
            .find(|f| f.key == AnchorKey::EntityDefs)
            .unwrap();
        assert_eq!(defs.status, FieldStatus::Ok);
        assert_eq!(defs.resolved, Some(dir.join("entity_defs")));
        // ws/entity_defs hits both the first convention chain item and deep scan: convention level wins.
        assert_eq!(defs.source, ResolutionSource::Convention);
        assert_eq!(defs.scan_hits, vec![dir.join("entity_defs")]);
        assert_eq!(defs.convention_hits, vec![dir.join("entity_defs")]);
        assert!(!report.from_cache);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn with_options_budgets_surface_in_truncation_diagnostic() {
        // Custom budget exhausted: RK002 diagnostic faithfully carries depth/entry upper bounds (ROOT-013).
        let dir = temp_dir("budget");
        std::fs::write(dir.join("a.txt"), "").unwrap();
        std::fs::write(dir.join("b.txt"), "").unwrap();
        let mut engine = DiscoveryEngine::with_options(
            PlatformTarget::Linux,
            ScanOptions {
                max_depth: 0,
                max_visited: 1,
                follow_dir_symlinks: false,
            },
        );
        let report = engine.discover(&dir, &ExplicitConfig::default());
        assert!(report.scan_truncated);
        let rk002 = report
            .diagnostics
            .iter()
            .find(|d| d.code.code() == "RK002")
            .expect("触顶必须有 RK002");
        assert!(rk002.message.contains("深度 0/条目 1"), "{}", rk002.message);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn stale_cached_scan_reports_missing_not_ambiguity() {
        // Engine tree removed after scan: stale path in cache remains in resolution set, but validation fails
        // -> Missing (no panic, no fabricated existence).
        let dir = temp_dir("stale");
        std::fs::create_dir_all(dir.join("kbe/src/lib/entitydef")).unwrap();
        std::fs::write(dir.join("kbe/src/lib/entitydef/entitydef.cpp"), "").unwrap();
        let mut engine = DiscoveryEngine::new(PlatformTarget::Linux);
        engine.scan_result(&dir); // Prewarm cache
        std::fs::remove_dir_all(dir.join("kbe")).unwrap();
        let report = engine.discover(&dir, &ExplicitConfig::default());
        assert!(report.from_cache);
        let kbe = report
            .fields
            .iter()
            .find(|f| f.key == AnchorKey::KbeSourceRoot)
            .unwrap();
        assert_eq!(kbe.status, FieldStatus::Missing);
        assert!(kbe.resolved.is_some(), "陈旧路径仍在解析集(缓存语义)");
    }

    #[test]
    fn engine_messages_xml_follows_four_level_precedence() {
        // Four levels: (1) scanned user copy (2) source-root user copy (3) scanned defaults table (4) source-root defaults table.
        let dir = temp_dir("msgs");
        let kbe = dir.join("kbe");
        std::fs::create_dir_all(kbe.join("res/server")).unwrap();
        let mut scan = ScanResult::default();
        let scan_user = dir.join("messages_fixed.xml");
        let scan_defaults = dir.join("messages_fixed_defaults.xml");
        let src_user = kbe.join("res/server/messages_fixed.xml");
        let src_defaults = kbe.join("res/server/messages_fixed_defaults.xml");

        // All exist: (1) highest.
        for p in [&scan_user, &scan_defaults, &src_user, &src_defaults] {
            std::fs::write(p, "").unwrap();
        }
        scan.messages_xml = vec![scan_defaults.clone(), scan_user.clone()];
        assert_eq!(
            resolve_engine_messages_xml(&scan, Some(&kbe)),
            Some(scan_user.clone())
        );
        // Without (1): (2) source-root user copy wins.
        std::fs::remove_file(&scan_user).unwrap();
        scan.messages_xml = vec![scan_defaults.clone()];
        assert_eq!(
            resolve_engine_messages_xml(&scan, Some(&kbe)),
            Some(src_user.clone())
        );
        // Without (2): (3) scanned defaults table wins.
        std::fs::remove_file(&src_user).unwrap();
        assert_eq!(
            resolve_engine_messages_xml(&scan, Some(&kbe)),
            Some(scan_defaults.clone())
        );
        // Without (3): (4) source-root defaults table as fallback.
        std::fs::remove_file(&scan_defaults).unwrap();
        scan.messages_xml = Vec::new();
        assert_eq!(
            resolve_engine_messages_xml(&scan, Some(&kbe)),
            Some(src_defaults.clone())
        );
        // All absent: None (no fabrication).
        std::fs::remove_file(&src_defaults).unwrap();
        assert_eq!(resolve_engine_messages_xml(&scan, Some(&kbe)), None);
        assert_eq!(resolve_engine_messages_xml(&scan, None), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn resolve_against_workspace_handles_placeholder_and_relative_values() {
        // Root path itself contains ${workspaceFolder} placeholder (unexpanded config form):
        // placeholder in value is not replaced again (avoid double expansion).
        let ws = Path::new("/w/${workspaceFolder}");
        assert_eq!(
            resolve_against_workspace(ws, "/abs/defs"),
            PathBuf::from("/abs/defs")
        );
        // Relative value resolves under the workspace root.
        let normal = Path::new("/w/demo");
        assert_eq!(
            resolve_against_workspace(normal, "scripts/entity_defs"),
            PathBuf::from("/w/demo/scripts/entity_defs")
        );
        // Placeholder expansion: ${workspaceFolder} in value replaced by the root.
        assert_eq!(
            resolve_against_workspace(normal, "${workspaceFolder}/assets"),
            PathBuf::from("/w/demo/assets")
        );
    }

    #[test]
    fn source_of_falls_back_to_derived_or_fallback_for_untagged_paths() {
        // Resolved result belongs to none of explicit/memory/convention/scan lists: exists -> Derived,
        // absent -> Fallback (does not pretend to be a real source).
        let dir = temp_dir("srcof");
        let real = dir.join("derived");
        std::fs::create_dir_all(&real).unwrap();
        let gone = dir.join("gone");
        assert_eq!(
            source_of(Some(&real), None, None, &[], &[], &[]),
            ResolutionSource::Derived
        );
        assert_eq!(
            source_of(Some(&gone), None, None, &[], &[], &[]),
            ResolutionSource::Fallback
        );
        assert_eq!(
            source_of(None, None, None, &[], &[], &[]),
            ResolutionSource::None
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn registry_prefix_match_folds_case_on_windows_only() {
        let mut reg = PlatformRootRegistry::new(PlatformTarget::Windows);
        let id = reg.register("/W/Demo").unwrap();
        let sub = RootPath::parse("/w/demo/sub/x.def", PlatformTarget::Windows).unwrap();
        assert_eq!(reg.root_for(&sub), Some(id));
        assert_eq!(reg.overlapping(&sub), vec![id]);
        // Linux byte-by-byte: different case means no ownership.
        let mut linux = PlatformRootRegistry::new(PlatformTarget::Linux);
        let lid = linux.register("/W/Demo").unwrap();
        let lsub = RootPath::parse("/w/demo/x.def", PlatformTarget::Linux).unwrap();
        assert_eq!(linux.root_for(&lsub), None);
        assert!(linux.overlapping(&lsub).is_empty());
        // Two roots with same prefix: longest prefix wins; exact full root equality also owns.
        let inner = linux.register("/w/demo/engine").unwrap();
        let deep = RootPath::parse("/w/demo/engine/x.def", PlatformTarget::Linux).unwrap();
        assert_eq!(linux.root_for(&deep), Some(inner));
        let exact = RootPath::parse("/W/Demo", PlatformTarget::Linux).unwrap();
        assert_eq!(linux.overlapping(&exact), vec![lid]);
    }

    #[test]
    fn boundary_kind_labels_are_stable() {
        assert_eq!(
            PlatformRootRegistry::boundary_kind_label(BoundaryKind::Submodule),
            "submodule"
        );
        assert_eq!(
            PlatformRootRegistry::boundary_kind_label(BoundaryKind::Vendored),
            "vendored"
        );
    }
}
