//! Config derivation (KODE-CFG-004): parsed config tree → `DeriveCapabilities`.
//!
//! Pure functions, zero third-party dependencies, no panic (keeping this crate's iron rules). Semantics aligned item by item with design doc
//! `docs/design/config-first.md` §2.2/§2.5 and the `DeriveCapabilities` shape of §5.2,
//! mirroring the existing TS-side implementation:
//!
//! - **def scan root**: the matched section of `server/kbengine.xml` → truncate at `rfind("res")` (anchor =
//!   the `res` path segment) then append `scripts/` (resmgr.cpp:489-499); on miss → degraded +
//!   workspace root fallback. `assets/res` and `assets/scripts` are sibling directories, so the cut is at
//!   the **start** of the `res` segment (keeping the parent directory), not after it — otherwise scripts would land inside res,
//!   contradicting "strip /scripts to get the assets root".
//! - **telnet**: the switch = the component `kbengine.xml` having a top-level `<telnet_service>` section
//!   (batch 111 policy: the defaults section only fills values, never acts as the switch); port = the component section's explicit port >
//!   the defaults per-component port > the hard-coded engine default port table (mirrors `ENGINE_DEFAULT_TELNET_PORTS`).
//! - **entryScripts**: passes through the facts probed by TS (path existence/entry location; core does no queries).
//! - **debug readiness**: derivation with no fatal gaps → ready; fatal = no scannable root at all (no res anchor
//!   and no workspace root). Degradations (scan-root fallback/missing entries) are recorded in reasons, non-blocking.
//!
//! The TS-side settings half (host override/explicit port/command whitelist) and existence checks stay in TS (design
//! §4 #24/#28); this module does only the derivation half. TS has no reference derivation implementation, so this domain gets no TS parity pass; acceptance is
//! unit tests covering "config changes → derivation changes" and "config section missing → default derivation" in both directions.

use crate::config::ConfigNode;

/// Engine semantic constant: per-component telnet default port table (mirrors TS `ENGINE_DEFAULT_TELNET_PORTS`,
/// `src/telnetService.ts:37`; design §4 #26 assigns it to the Rust core).
pub const ENGINE_DEFAULT_TELNET_PORTS: &[(&str, u16)] = &[
    ("loginapp", 31000),
    ("dbmgr", 32000),
    ("interfaces", 33000),
    ("logger", 34000),
    ("baseapp", 40000),
    ("cellapp", 50000),
    ("bots", 51000),
];

/// Per-process entry module probe results (TS already located them by convention/index; core does no queries).
#[derive(Debug, Clone, PartialEq)]
pub struct EntryScriptFact {
    pub process: String,
    pub module: String,
    /// Located path; null = not located
    pub path: Option<String>,
    pub exists: bool,
}

/// Static derivation inputs (probed by TS; core issues no queries, design §3.3-4).
#[derive(Debug, Default)]
pub struct DeriveFacts<'a> {
    /// Workspace root (scan-root fallback)
    pub workspace_root: Option<&'a str>,
    /// Located path of the component `kbengine.xml` (`{assets}/res/server/kbengine.xml`);
    /// None = no custom config (defaults-only)
    pub custom_config_path: Option<&'a str>,
    /// Per-process entry locations
    pub entry_scripts: Vec<EntryScriptFact>,
}

/// def scan roots (design §5.2 `defScanRoots` shape).
#[derive(Debug, Clone, PartialEq)]
pub struct DefScanRoots {
    pub roots: Vec<String>,
    /// Fallback strategy name; `Some("workspaceRoot")` when degraded, else None
    pub fallback: Option<String>,
    pub degraded: bool,
}

/// Telnet endpoint (derivation half; host is the engine default, the settings override stays in TS).
#[derive(Debug, Clone, PartialEq)]
pub struct TelnetEndpoint {
    pub component: String,
    pub host: String,
    pub port: u16,
    pub password_set: bool,
}

/// Telnet capability (design §5.2 `telnet` shape).
#[derive(Debug, Clone, PartialEq)]
pub struct TelnetCapabilities {
    pub enabled: bool,
    pub endpoints: Vec<TelnetEndpoint>,
}

/// Debug readiness (design §5.2 `debug` shape; computation belongs to the Rust core, display stays in TS).
#[derive(Debug, Clone, PartialEq)]
pub struct DebugReady {
    pub ready: bool,
    pub reasons: Vec<String>,
}

/// Database connection profile (CLONE-P5 skeleton, user order 2026-11-06: Rust reads the engine config to derive
/// the MySQL connection; mirrors TS `extractDatabaseInterfaceConfig`, `serverConfigMerge.ts:538`).
///
/// Only `<dbmgr><databaseInterfaces><default>` is taken (same policy as TS; more interfaces later as needed).
/// The password is **never returned in plaintext** (mirrors the telnet `passwordSet` policy): `password_available`
/// only means "encrypt=false and the config has non-empty plaintext that can connect"; the plaintext is read in place by the TS connection side from the same
/// engine config (neither side interprets the RSA ciphertext).
#[derive(Debug, Clone, PartialEq)]
pub struct DatabaseProfile {
    /// Whether the `dbmgr/databaseInterfaces/default` section is available (unavailable = engine config not found,
    /// remaining fields fall back to engine leaf defaults, honestly displayed as "config section not found").
    pub available: bool,
    /// `<type>` (mysql/redis); redis is display-only, no connection is made (the connection side is mysql-only).
    pub db_type: String,
    pub host: String,
    /// Already settled per engine semantics: 0/invalid/missing → 3306 (db_interface_mysql.cpp:166-167).
    pub port: u16,
    pub username: String,
    pub database_name: String,
    pub character_set: String,
    /// `<auth><encrypt>` anything other than `false` means true (engine default is RSA ciphertext).
    pub encrypt: bool,
    /// encrypt=false and `<auth><password>` non-empty → true (plaintext can connect, value never returned).
    pub password_available: bool,
}

/// Derived capability set (design §5.2 `derive` shape).
#[derive(Debug, Clone, PartialEq)]
pub struct DeriveCapabilities {
    pub def_scan_roots: DefScanRoots,
    pub telnet: TelnetCapabilities,
    pub database: DatabaseProfile,
    pub entry_scripts: Vec<EntryScriptFact>,
    pub debug: DebugReady,
}

/// Derivation entry: computes the four capability groups from the component tree + engine defaults tree + TS-probed facts.
///
/// `custom_tree` = parsed tree of the component `kbengine.xml` (None = no custom config);
/// `defaults_tree` = parsed tree of the engine `kbengine_defaults.xml` (None = engine unknown,
/// used only to fill telnet port values). Pure function: no fs callbacks, no vscode, no cross-request state.
pub fn derive_capabilities(
    custom_tree: Option<&ConfigNode>,
    defaults_tree: Option<&ConfigNode>,
    facts: &DeriveFacts,
) -> DeriveCapabilities {
    let def_scan_roots = derive_def_scan_roots(facts);
    let telnet = derive_telnet(custom_tree, defaults_tree);
    let database = derive_database(custom_tree, defaults_tree);
    let entry_scripts = facts.entry_scripts.clone();
    let debug = derive_debug(&def_scan_roots, &entry_scripts);
    DeriveCapabilities {
        def_scan_roots,
        telnet,
        database,
        entry_scripts,
        debug,
    }
}

/// Find the start of the last "res" path segment in a path (preceded by string start/a path boundary, followed by a path boundary/string end).
/// Returns the byte index of that segment's `r`. Empty path/no segment → None. No panic (scans ASCII byte by byte,
/// slicing only at char boundaries).
fn find_res_segment_start(path: &str) -> Option<usize> {
    let bytes = path.as_bytes();
    let mut found = None;
    let mut i = 0;
    while i + 3 <= bytes.len() {
        if bytes[i] == b'r' && bytes[i + 1] == b'e' && bytes[i + 2] == b's' {
            let prev_ok = i == 0 || bytes[i - 1] == b'/';
            let after = i + 3;
            let next_ok = after == bytes.len() || bytes[after] == b'/';
            if prev_ok && next_ok {
                found = Some(i);
            }
        }
        i += 1;
    }
    // Can only land on a char boundary (preceded by string start or '/'), defensive check kept anyway
    found.filter(|&i| path.is_char_boundary(i))
}

/// Derive the def scan root from the located component `kbengine.xml` path:
/// truncate at `rfind("res")` (anchor = start of the res path segment) then append `scripts/`.
fn scripts_root_from_config_path(path: &str) -> Option<String> {
    let start = find_res_segment_start(path)?;
    let parent = path[..start].trim_end_matches('/');
    Some(format!("{parent}/scripts"))
}

fn derive_def_scan_roots(facts: &DeriveFacts) -> DefScanRoots {
    match facts
        .custom_config_path
        .and_then(scripts_root_from_config_path)
    {
        Some(root) => DefScanRoots {
            roots: vec![root],
            fallback: None,
            degraded: false,
        },
        None => {
            let roots: Vec<String> = facts
                .workspace_root
                .map(str::to_string)
                .into_iter()
                .collect();
            DefScanRoots {
                roots,
                fallback: Some("workspaceRoot".to_string()),
                degraded: true,
            }
        }
    }
}

/// Read values from the component `kbengine.xml` top-level `<telnet_service>` section (mirrors
/// `parseKbengineXmlTelnet`, `telnetService.ts:70`; finds the first section in document order within the tree,
/// matching the regex "first `<telnet_service>`"). The port accepts only positive finite integers (0/negative/non-number
/// all treated as unspecified — TS's NaN port is a degenerate state that Rust's `Option<u16>` cannot express,
/// so this hardens it; documented divergence).
struct CustomTelnet {
    port: Option<u16>,
    password: Option<String>,
}

/// First name-matching node in document order (depth-first; mirrors the regex's first `<name>` occurrence).
fn first_node<'a>(node: &'a ConfigNode, name: &str) -> Option<&'a ConfigNode> {
    for child in &node.children {
        if child.name == name {
            return Some(child);
        }
    }
    for child in &node.children {
        if let Some(found) = first_node(child, name) {
            return Some(found);
        }
    }
    None
}

fn read_custom_telnet(tree: &ConfigNode) -> Option<CustomTelnet> {
    let section = first_node(tree, "telnet_service")?;
    let pick = |name: &str| {
        section
            .children
            .iter()
            .find(|c| c.name == name)
            .map(|c| c.text.trim().to_string())
            .filter(|t| !t.is_empty())
    };
    let port = pick("port")
        .as_deref()
        .and_then(|t| t.parse::<u16>().ok())
        .filter(|p| *p > 0);
    Some(CustomTelnet {
        port,
        password: pick("password"),
    })
}

/// Read per-component telnet values from the engine defaults (mirrors `parseKbengineDefaultsTelnet`,
/// `telnetService.ts:104`; port = Number(text) and >0, password takes the first non-empty).
struct DefaultsTelnet {
    ports: std::collections::HashMap<String, u16>,
    password: Option<String>,
}

fn read_defaults_telnet(tree: &ConfigNode) -> Option<DefaultsTelnet> {
    let mut ports = std::collections::HashMap::new();
    let mut password = None;
    for (component, _) in ENGINE_DEFAULT_TELNET_PORTS {
        // Mirrors the regex `<component>…</component>`: the first in document order (any depth, including
        // under a `<root>` wrapper) — same as parseKbengineDefaultsTelnet's first occurrence.
        let Some(comp) = first_node(tree, component) else {
            continue;
        };
        let Some(telnet) = comp.children.iter().find(|c| c.name == "telnet_service") else {
            continue;
        };
        let port_text = telnet
            .children
            .iter()
            .find(|c| c.name == "port")
            .map(|c| c.text.trim().to_string());
        if let Some(t) = &port_text {
            if let Ok(port) = t.parse::<u16>() {
                if port > 0 {
                    ports.insert((*component).to_string(), port);
                }
            }
        }
        if password.is_none() {
            let pwd = telnet
                .children
                .iter()
                .find(|c| c.name == "password")
                .map(|c| c.text.trim().to_string())
                .unwrap_or_default();
            if !pwd.is_empty() {
                password = Some(pwd);
            }
        }
    }
    if ports.is_empty() && password.is_none() {
        None
    } else {
        Some(DefaultsTelnet { ports, password })
    }
}

fn derive_telnet(
    custom_tree: Option<&ConfigNode>,
    defaults_tree: Option<&ConfigNode>,
) -> TelnetCapabilities {
    let xml = custom_tree.and_then(read_custom_telnet);
    let defaults_info = defaults_tree.and_then(read_defaults_telnet);
    let enabled = xml.is_some();
    let mut endpoints = Vec::new();
    if let Some(xml) = &xml {
        let password = xml.password.as_deref().unwrap_or("");
        let defaults_password = defaults_info
            .as_ref()
            .and_then(|d| d.password.as_deref())
            .unwrap_or("");
        let password_set = !password.is_empty() || !defaults_password.is_empty();
        if let Some(port) = xml.port {
            // Explicit port: single target, component marked as the source (mirrors buildTelnetTargets's
            // label policy; the settings half's "custom targets" stay in TS).
            endpoints.push(TelnetEndpoint {
                component: "kbengine.xml".to_string(),
                host: "127.0.0.1".to_string(),
                port,
                password_set,
            });
        } else {
            // No explicit port: per-component port = defaults fill-in > hard-coded table (batch 112 policy).
            for (component, writein) in ENGINE_DEFAULT_TELNET_PORTS {
                let port = defaults_info
                    .as_ref()
                    .and_then(|d| d.ports.get(*component).copied())
                    .unwrap_or(*writein);
                endpoints.push(TelnetEndpoint {
                    component: (*component).to_string(),
                    host: "127.0.0.1".to_string(),
                    port,
                    password_set,
                });
            }
        }
    }
    TelnetCapabilities { enabled, endpoints }
}

/// Engine leaf defaults (mirrors TS `ENGINE_DB_INTERFACE_DEFAULTS`,
/// kbengine_defaults.xml `<dbmgr><databaseInterfaces><default>`)。
const ENGINE_DB_HOST: &str = "localhost";
const ENGINE_DB_PORT: u16 = 3306;
const ENGINE_DB_USERNAME: &str = "kbe";
const ENGINE_DB_NAME: &str = "kbe";
const ENGINE_DB_CHARSET: &str = "utf8mb4";
const ENGINE_DB_TYPE: &str = "mysql";

/// raw leaves of the default interface in one config tree (None when missing; trimmed, empty text counts as None).
struct RawDbInterface {
    db_type: Option<String>,
    host: Option<String>,
    port_text: Option<String>,
    username: Option<String>,
    password: Option<String>,
    encrypt_text: Option<String>,
    database_name: Option<String>,
    character_set: Option<String>,
}

fn read_default_interface(tree: Option<&ConfigNode>) -> Option<RawDbInterface> {
    let dbmgr = tree.and_then(|t| first_node(t, "dbmgr"))?;
    // Same policy as TS: databaseInterfaces and default are both **direct** children of dbmgr.
    let interfaces = dbmgr
        .children
        .iter()
        .find(|c| c.name == "databaseInterfaces")?;
    let iface = interfaces.children.iter().find(|c| c.name == "default")?;
    let leaf = |name: &str| {
        iface
            .children
            .iter()
            .find(|c| c.name == name)
            .map(|c| c.text.trim().to_string())
            .filter(|t| !t.is_empty())
    };
    let auth = iface.children.iter().find(|c| c.name == "auth");
    let auth_leaf = |name: &str| {
        auth.and_then(|a| {
            a.children
                .iter()
                .find(|c| c.name == name)
                .map(|c| c.text.trim().to_string())
                .filter(|t| !t.is_empty())
        })
    };
    let unicode = iface.children.iter().find(|c| c.name == "unicodeString");
    let charset = unicode.and_then(|u| {
        u.children
            .iter()
            .find(|c| c.name == "characterSet")
            .map(|c| c.text.trim().to_string())
            .filter(|t| !t.is_empty())
    });
    Some(RawDbInterface {
        db_type: leaf("type"),
        host: leaf("host"),
        port_text: leaf("port"),
        username: auth_leaf("username"),
        password: auth_leaf("password"),
        encrypt_text: auth_leaf("encrypt"),
        database_name: leaf("databaseName"),
        character_set: charset,
    })
}

/// Database connection profile derivation (CLONE-P5 skeleton): the `dbmgr/databaseInterfaces/default`
/// connection elements; custom (component kbengine.xml) non-empty leaves override defaults, missing leaves fall back to
/// engine constants; port 0/invalid/missing → 3306; encrypt anything other than `false` means ciphertext (default).
/// The password value is never returned — `password_available` only marks "plaintext readable" (encrypt=false and
/// non-empty); the plaintext is read by the TS connection side from the same engine config, and neither side interprets the RSA ciphertext.
fn derive_database(
    custom_tree: Option<&ConfigNode>,
    defaults_tree: Option<&ConfigNode>,
) -> DatabaseProfile {
    let defaults_raw = read_default_interface(defaults_tree);
    let custom_raw = read_default_interface(custom_tree);
    let available = defaults_raw.is_some() || custom_raw.is_some();
    let pick = |custom: Option<String>, defaults: Option<String>| -> Option<String> {
        custom.or(defaults)
    };
    let db_type = pick(
        custom_raw.as_ref().and_then(|r| r.db_type.clone()),
        defaults_raw.as_ref().and_then(|r| r.db_type.clone()),
    )
    .unwrap_or_else(|| ENGINE_DB_TYPE.to_string());
    let host = pick(
        custom_raw.as_ref().and_then(|r| r.host.clone()),
        defaults_raw.as_ref().and_then(|r| r.host.clone()),
    )
    .unwrap_or_else(|| ENGINE_DB_HOST.to_string());
    let port_text = pick(
        custom_raw.as_ref().and_then(|r| r.port_text.clone()),
        defaults_raw.as_ref().and_then(|r| r.port_text.clone()),
    );
    let port = port_text
        .as_deref()
        .and_then(|t| t.parse::<u16>().ok())
        .filter(|p| *p > 0)
        .unwrap_or(ENGINE_DB_PORT);
    let username = pick(
        custom_raw.as_ref().and_then(|r| r.username.clone()),
        defaults_raw.as_ref().and_then(|r| r.username.clone()),
    )
    .unwrap_or_else(|| ENGINE_DB_USERNAME.to_string());
    let database_name = pick(
        custom_raw.as_ref().and_then(|r| r.database_name.clone()),
        defaults_raw.as_ref().and_then(|r| r.database_name.clone()),
    )
    .unwrap_or_else(|| ENGINE_DB_NAME.to_string());
    let character_set = pick(
        custom_raw.as_ref().and_then(|r| r.character_set.clone()),
        defaults_raw.as_ref().and_then(|r| r.character_set.clone()),
    )
    .unwrap_or_else(|| ENGINE_DB_CHARSET.to_string());
    // encrypt: engine semantics "anything other than false means ciphertext" (missing = true, same policy as TS).
    let encrypt_text = pick(
        custom_raw.as_ref().and_then(|r| r.encrypt_text.clone()),
        defaults_raw.as_ref().and_then(|r| r.encrypt_text.clone()),
    );
    let encrypt = encrypt_text
        .map(|t| !t.eq_ignore_ascii_case("false"))
        .unwrap_or(true);
    let password = pick(
        custom_raw.as_ref().and_then(|r| r.password.clone()),
        defaults_raw.as_ref().and_then(|r| r.password.clone()),
    );
    let password_available = !encrypt && password.is_some();
    DatabaseProfile {
        available,
        db_type,
        host,
        port,
        username,
        database_name,
        character_set,
        encrypt,
        password_available,
    }
}

fn derive_debug(def: &DefScanRoots, entry_scripts: &[EntryScriptFact]) -> DebugReady {
    let mut reasons = Vec::new();
    if def.degraded {
        reasons.push("def scan root degraded: workspace root fallback".to_string());
    }
    for es in entry_scripts {
        if !es.exists {
            reasons.push(format!(
                "entry script missing: {}/{}",
                es.process, es.module
            ));
        }
    }
    // Fatal: no scannable root at all (no res anchor and no workspace root) — derivation cannot continue.
    let fatal = def.roots.is_empty();
    if fatal {
        reasons.push("no def scan root (no res anchor and no workspace root)".to_string());
    }
    DebugReady {
        ready: !fatal,
        reasons,
    }
}
