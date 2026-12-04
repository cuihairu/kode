//! ROOT-002/006/011 platform path rules and root identity.
//!
//! - **Windows** (ROOT-002):case-insensitive path semantics → identity comparison folds case;
//!   drive-letter uppercasing is already done by kode-vfs `CanonicalUri::from_path` (`C:/x` ↔ `/C:/x`).
//! - **macOS**:the default filesystem (APFS) is case-insensitive but case-preserving → identity comparison
//!   folds case; on a case-sensitive volume (APFS Case-Sensitive) folding would wrongly merge
//!   two genuinely different paths — a known boundary, per the PR-006 baseline:declared rather than
//!   silently guessed; probing the volume case format is IO-specific work, not done here (VFS-001 same discipline).
//! - **Linux**:case-sensitive, byte-for-byte comparison.
//! - **WSL**:`\\wsl$\<distro>\...` / `\\wsl.localhost\<distro>\...` UNC forms
//!   are normalized to `/` separators and kept;the distro segment is case-sensitive (WSL really distinguishes); the UNC prefix
//!   is case-insensitive when accessed from the Windows host side; uniformly compared folded and documented.
//! - **ROOT-006 alias paths**:`dir//sub`, `dir/./sub`, `dir/../dir/sub`,
//!   trailing `/` share one identity after CanonicalUri lexical resolution;symlink aliases in follow mode
//!   are merged by [`crate::scan`]'s canonical visited set (not merged when not following, matching
//!   aligned with TS/PR-004 semantics).
//! - **ROOT-011 UR+Path**: `RootPath::parse` accepts both `file:///...` URIs and
//!   raw paths, uniformly routed through `kode_vfs::CanonicalUri`, with non-file schemes reported explicitly.

use kode_vfs::CanonicalUri;

/// Target platform path semantics (ROOT-002). Tests may construct explicitly;`detect()` only does compile-time
/// detection plus the /proc/version WSL heuristic (declared best-effort, no strong conclusion).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PlatformTarget {
    Windows,
    Macos,
    Linux,
    /// WSL environment on Linux (path semantics same as Linux, one extra UNC form).
    Wsl,
}

impl PlatformTarget {
    /// Compile-time detection; WSL runtime detection reads /proc/version for the microsoft marker.
    pub fn detect() -> PlatformTarget {
        if cfg!(target_os = "windows") {
            return PlatformTarget::Windows;
        }
        if cfg!(target_os = "macos") {
            return PlatformTarget::Macos;
        }
        if Self::proc_version_mentions_wsl() {
            return PlatformTarget::Wsl;
        }
        PlatformTarget::Linux
    }

    fn proc_version_mentions_wsl() -> bool {
        // best-effort: if unreadable, treat as non-WSL, no guessing (PH1-05 basic-version semantics).
        std::fs::read_to_string("/proc/version")
            .map(|v| {
                let lower = v.to_ascii_lowercase();
                lower.contains("microsoft")
            })
            .unwrap_or(false)
    }
}

/// Whether platform identity comparison folds case (ROOT-002; macOS boundary per the module header declaration).
pub fn case_folds(platform: PlatformTarget) -> bool {
    matches!(platform, PlatformTarget::Windows | PlatformTarget::Macos)
}

/// Root path parse error (ROOT-011: illegal input reported explicitly, no silent downgrade).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RootPathError {
    /// Illegal/non-local URI (passes through kode-vfs semantics).
    InvalidUri(String),
    /// Relative path: the root must be absolute.
    NotAbsolute,
}

impl std::fmt::Display for RootPathError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RootPathError::InvalidUri(s) => write!(f, "invalid root path/URI: {s}"),
            RootPathError::NotAbsolute => write!(f, "root path must be absolute"),
        }
    }
}

impl std::error::Error for RootPathError {}

/// Root identity: canonical form + owning platform semantics (ROOT-011).
/// Comparison goes through [`RootPath::identity_eq`](platform-fold-aware); the raw spelling does not participate in identity.
/// WSL UNC (`//wsl$/<distro>/…`, `//wsl.localhost/<distro>/…`) during parsing
/// splits off the distro segment and goes through CanonicalUri;`as_path()` restores the `//wsl.localhost/` prefix form, guaranteeing prefix ownership
/// (ROOT-014) input-form consistency.
#[derive(Debug, Clone)]
pub struct RootPath {
    platform: PlatformTarget,
    uri: CanonicalUri,
    /// The distro segment of a WSL UNC (None for non-UNC input).
    wsl_distro: Option<String>,
}

impl RootPath {
    /// Dual UR+Path support (ROOT-011): `file:///w/a` and `/w/a` share one identity.
    pub fn parse(input: &str, platform: PlatformTarget) -> Result<RootPath, RootPathError> {
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return Err(RootPathError::NotAbsolute);
        }
        if trimmed.starts_with("file:") {
            let uri = CanonicalUri::parse(trimmed)
                .map_err(|e| RootPathError::InvalidUri(e.to_string()))?;
            return Ok(RootPath {
                platform,
                uri,
                wsl_distro: None,
            });
        }
        if kode_vfs_canonical_rejects_scheme(trimmed) {
            return Err(RootPathError::InvalidUri(format!(
                "unsupported scheme in {trimmed}"
            )));
        }
        // WSL UNC prefix segment split (ROOT-002): backslash forms are first normalized to `/`.
        let slashed = trimmed.replace('\\', "/");
        let (distro, rest): (Option<String>, &str) =
            if let Some(rest) = slashed.strip_prefix("//wsl$/") {
                split_distro(rest)
            } else if let Some(rest) = slashed.strip_prefix("//wsl.localhost/") {
                split_distro(rest)
            } else {
                (None, slashed.as_str())
            };
        if let Some(d) = &distro {
            if d.is_empty() {
                return Err(RootPathError::NotAbsolute);
            }
        }
        let path_input = if distro.is_some() {
            format!("/{rest}")
        } else {
            rest.to_string()
        };
        let uri = CanonicalUri::from_path(&path_input);
        if !uri.as_path().starts_with('/') {
            return Err(RootPathError::NotAbsolute);
        }
        Ok(RootPath {
            platform,
            uri,
            wsl_distro: distro,
        })
    }

    pub fn platform(&self) -> PlatformTarget {
        self.platform
    }

    pub fn uri(&self) -> &CanonicalUri {
        &self.uri
    }

    /// Canonical path (for disk IO and prefix ownership; WSL UNC restores the `//wsl.localhost/` form).
    pub fn as_path(&self) -> String {
        match &self.wsl_distro {
            Some(d) => format!("//wsl.localhost/{d}{}", self.uri.as_path()),
            None => self.uri.as_path().to_string(),
        }
    }

    /// Platform-fold-aware identity comparison (ROOT-002/006): Windows/macOS fold case,
    /// Linux/WSL byte-for-byte (the WSL distro segment is compared exactly too).
    pub fn identity_eq(&self, other: &RootPath) -> bool {
        if self.platform != other.platform {
            // Cross-platform comparison defines no identity; explicitly unequal (no cross-semantics guessing).
            return false;
        }
        if self.wsl_distro != other.wsl_distro {
            return false;
        }
        if case_folds(self.platform) {
            self.uri.as_path().eq_ignore_ascii_case(other.uri.as_path())
        } else {
            self.uri.as_path() == other.uri.as_path()
        }
    }

    /// WSL UNC form detection (ROOT-002). Returns the distro segment (if any).
    pub fn wsl_unc_distro(&self) -> Option<String> {
        self.wsl_distro.clone()
    }
}

/// Splitting the distro segment of a WSL UNC: `Ubuntu-22.04/home/u` → `(Ubuntu-22.04, home/u)`.
fn split_distro(rest: &str) -> (Option<String>, &str) {
    match rest.find('/') {
        Some(i) => (Some(rest[..i].to_string()), &rest[i + 1..]),
        None => (Some(rest.to_string()), ""),
    }
}

/// Determine whether the input carries a non-file URI scheme (rejection semantics aligned with kode-vfs).
/// A single-letter scheme (`c:/…`) is treated as a Windows drive letter, not a protocol.
fn kode_vfs_canonical_rejects_scheme(input: &str) -> bool {
    // `scheme:` shape: starts with a letter, followed by alphanumerics plus -. and more content after.
    let bytes = input.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    let mut i = 1;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b':' {
            // A single-character "scheme" = a drive letter (C:/…), not a protocol.
            return i > 1 && i + 1 < bytes.len();
        }
        let ok = b.is_ascii_alphanumeric() || b == b'+' || b == b'-' || b == b'.';
        if !ok {
            return false;
        }
        i += 1;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn case_folding_matches_platform_semantics() {
        assert!(case_folds(PlatformTarget::Windows));
        assert!(case_folds(PlatformTarget::Macos));
        assert!(!case_folds(PlatformTarget::Linux));
        assert!(!case_folds(PlatformTarget::Wsl));
    }

    #[test]
    fn detect_returns_current_host_variant() {
        let d = PlatformTarget::detect();
        if cfg!(target_os = "windows") {
            assert_eq!(d, PlatformTarget::Windows);
        } else if cfg!(target_os = "macos") {
            assert_eq!(d, PlatformTarget::Macos);
        } else {
            assert!(matches!(d, PlatformTarget::Linux | PlatformTarget::Wsl));
        }
    }

    #[test]
    fn parse_accepts_file_uri_and_plain_absolute_path_same_identity() {
        let from_uri = RootPath::parse("file:///w/demo", PlatformTarget::Linux).unwrap();
        let from_path = RootPath::parse("/w/demo", PlatformTarget::Linux).unwrap();
        assert!(from_uri.identity_eq(&from_path));
        assert_eq!(from_uri.as_path(), "/w/demo");
        assert_eq!(from_uri.platform(), PlatformTarget::Linux);
    }

    #[test]
    fn parse_rejects_relative_and_unsupported_schemes() {
        // Empty/relative path → NotAbsolute (no cwd guessing).
        assert!(matches!(
            RootPath::parse("", PlatformTarget::Linux),
            Err(RootPathError::NotAbsolute)
        ));
        assert!(matches!(
            RootPath::parse("plainpath", PlatformTarget::Linux),
            Err(RootPathError::NotAbsolute)
        ));
        assert!(matches!(
            RootPath::parse("rel/demo", PlatformTarget::Linux),
            Err(RootPathError::NotAbsolute)
        ));
        // Non-file schemes are reported explicitly, no silent downgrade.
        assert!(matches!(
            RootPath::parse("http://x/y", PlatformTarget::Linux),
            Err(RootPathError::InvalidUri(_))
        ));
        assert!(matches!(
            RootPath::parse("file:/w/a", PlatformTarget::Linux),
            Err(RootPathError::InvalidUri(_))
        ));
    }

    #[test]
    fn wsl_unc_is_split_and_round_trips_distro_prefix() {
        // WSL UNC dual forms → the distro segment is split out, as_path restores the wsl.localhost prefix.
        for input in [
            "//wsl$/Ubuntu-22.04/home/u",
            "//wsl.localhost/Ubuntu-22.04/home/u",
        ] {
            let root = RootPath::parse(input, PlatformTarget::Wsl).unwrap();
            assert_eq!(root.wsl_unc_distro().as_deref(), Some("Ubuntu-22.04"));
            assert_eq!(root.as_path(), "//wsl.localhost/Ubuntu-22.04/home/u");
            // Backslash forms are normalized the same way.
            let back = RootPath::parse("\\\\wsl$\\Ubuntu\\home\\u", PlatformTarget::Wsl).unwrap();
            assert_eq!(back.wsl_unc_distro().as_deref(), Some("Ubuntu"));
        }
        // Empty distro segment → NotAbsolute.
        assert!(matches!(
            RootPath::parse("//wsl$/", PlatformTarget::Wsl),
            Err(RootPathError::NotAbsolute)
        ));
    }

    #[test]
    fn identity_eq_folds_only_on_case_insensitive_platforms() {
        let linux_a = RootPath::parse("/W/Demo", PlatformTarget::Linux).unwrap();
        let linux_b = RootPath::parse("/w/demo", PlatformTarget::Linux).unwrap();
        assert!(!linux_a.identity_eq(&linux_b), "Linux 大小写敏感");
        let win_a = RootPath::parse("/W/Demo", PlatformTarget::Windows).unwrap();
        let win_b = RootPath::parse("/w/demo", PlatformTarget::Windows).unwrap();
        assert!(win_a.identity_eq(&win_b), "Windows 折叠大小写");
        // Cross-platform identity undefined → explicitly unequal.
        assert!(!win_a.identity_eq(&linux_b));
        // Different WSL distro segment → unequal.
        let d1 = RootPath::parse("//wsl$/Ubuntu/home/u", PlatformTarget::Wsl).unwrap();
        let d2 = RootPath::parse("//wsl$/Debian/home/u", PlatformTarget::Wsl).unwrap();
        assert!(!d1.identity_eq(&d2));
    }

    #[test]
    fn scheme_detector_accepts_plain_and_drive_forms() {
        // All alphanumerics, no colon: not a scheme (the false branch at line 217).
        assert!(!kode_vfs_canonical_rejects_scheme("abcdef"));
        // Single character = drive letter, not a protocol.
        assert!(!kode_vfs_canonical_rejects_scheme("c:/x"));
        // Multi-character scheme with content → rejected.
        assert!(kode_vfs_canonical_rejects_scheme("http://x"));
        // Empty / not starting with a letter → not a scheme.
        assert!(!kode_vfs_canonical_rejects_scheme(""));
        assert!(!kode_vfs_canonical_rejects_scheme("/w/x"));
    }
}
