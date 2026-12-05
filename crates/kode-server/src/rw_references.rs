//! Resident identifier-occurrence index for the Find References (Read/Write)
//! command (RUST-RW-REFS-001 steps ②/③).
//!
//! Face = two top-level custom requests (state lives on [`ServerState`], so the
//! resident index survives between calls; the pure `$/kode/rpc` registry is
//! untouched — its handlers are fn pointers with no state access):
//!
//! - `$/kode/rwReferences/sync`: TS pushes `{path, version, text}` batches
//!   (TS read disk; the server never touches the workspace — same stance as
//!   the `$/kode/rpc` command faces). Per file: an unchanged version is
//!   skipped with no reparse; a changed one is re-extracted through
//!   `kode_python::RwOccurrenceIndex::update` (one-file replacement unit).
//!   A wall-clock budget bounds one call's parse work (default 50ms, clamped
//!   10..=250) so the main pump never stalls behind a first-sync flood; files
//!   past the budget are left unprocessed and reported honestly
//!   (`remaining:true` + `accepted` cursor) — TS resends the tail.
//! - `$/kode/rwReferences`: bounded name lookup, O(log n + limit) — the
//!   buckets are kept sorted on insert, so even a `self`-scale bucket stays
//!   cheap. The wire `line` is 0-based (converted from the resident 1-based
//!   LSP convention).
//!
//! Honest boundaries: this is a name-level net (no scope resolution —
//! cross-scope same-name sites are listed; the language provider face stays
//! the scope-truth authority, matching the TS lexical net it replaces); the
//! index is TS-fed (no fs-watch claim of its own); root removal is driven by
//! the sync `removed` list (TS watchers), not server-side revocation.

use std::collections::HashMap;
use std::time::Instant;

use kode_protocol::{error_codes, Request, RequestId, Response};
use kode_python::{RwOccurrenceIndex, RwOccurrenceKind};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::server::ServerState;

/// Wall-clock budget for one sync call's parse work (ms). A thousand-file
/// first sync averages <1ms/file (RUST-RW-REFS-001 step ① measurement), so
/// 50ms per call ≈ 50+ files per call with the main pump never blocked for
/// long; TS loops over the honest `remaining` cursor.
pub const DEFAULT_SYNC_BUDGET_MS: u64 = 50;
pub const MIN_SYNC_BUDGET_MS: u64 = 10;
pub const MAX_SYNC_BUDGET_MS: u64 = 250;

/// Per-call file-count cap (bounded; over the cap honestly errors so TS
/// batches, no silent truncation — same stance as ruff lint's MAX_FILES_PER_CALL).
pub const MAX_FILES_PER_SYNC: usize = 512;

/// Default lookup cap: a `self`-scale bucket (10^5 sites) must never blow up
/// the response or the main thread; `truncated:true` reports the cut honestly.
pub const DEFAULT_LOOKUP_LIMIT: usize = 20_000;
pub const MAX_LOOKUP_LIMIT: usize = 200_000;

/// Resident state: the occurrence index plus the per-file version TS declared
/// at sync time (identity = TS-side mtime+size, so an unchanged file is
/// skipped without a reparse or a content hash).
#[derive(Debug, Default)]
pub struct RwReferencesState {
    index: RwOccurrenceIndex,
    versions: HashMap<String, String>,
}

#[derive(Deserialize)]
struct RwSyncFile {
    path: String,
    version: String,
    text: String,
}

#[derive(Deserialize)]
struct RwSyncParams {
    #[serde(default)]
    files: Vec<RwSyncFile>,
    #[serde(default)]
    removed: Vec<String>,
    #[serde(default)]
    budget_ms: Option<u64>,
}

#[derive(Deserialize)]
struct RwLookupParams {
    symbol: String,
    #[serde(default)]
    limit: Option<usize>,
}

fn invalid_params_id(id: &RequestId, method: &str) -> Response {
    Response::error(
        Some(id.clone()),
        error_codes::INVALID_PARAMS,
        format!("invalid {method} params"),
    )
}

/// `$/kode/rwReferences/sync` — apply one batch. Removals run first (cheap,
/// never budgeted); files are processed in order until the budget expires
/// (always at least one file, so progress is guaranteed even at the minimum
/// budget).
pub fn handle_sync(state: &mut ServerState, request: Request) -> Response {
    let Request { id, params, .. } = request;
    let params: RwSyncParams = match params.and_then(|p| serde_json::from_value(p).ok()) {
        Some(params) => params,
        None => return invalid_params_id(&id, "$/kode/rwReferences/sync"),
    };
    if params.files.len() > MAX_FILES_PER_SYNC {
        return Response::error(
            Some(id),
            error_codes::INVALID_PARAMS,
            format!(
                "rwReferences/sync: too many files in one call ({} > {MAX_FILES_PER_SYNC}); batch on the TS side",
                params.files.len()
            ),
        );
    }
    let budget_ms = params
        .budget_ms
        .unwrap_or(DEFAULT_SYNC_BUDGET_MS)
        .clamp(MIN_SYNC_BUDGET_MS, MAX_SYNC_BUDGET_MS);
    let started = Instant::now();

    let mut removed_count = 0usize;
    for path in &params.removed {
        if state.rw_references.versions.remove(path).is_some() {
            removed_count += 1;
        }
        state.rw_references.index.remove(path);
    }

    let mut parsed = 0usize;
    let mut skipped = 0usize;
    let mut accepted = 0usize;
    let mut remaining = false;
    for file in &params.files {
        // Budget check sits before every file but never before the first one:
        // one file per call still moves the cursor forward (a stalled first
        // sync with a tiny budget can never make zero progress).
        if accepted > 0 && started.elapsed().as_millis() as u64 >= budget_ms {
            remaining = true;
            break;
        }
        if state
            .rw_references
            .versions
            .get(&file.path)
            .map(|v| v == &file.version)
            .unwrap_or(false)
        {
            skipped += 1;
        } else {
            state.rw_references.index.update(&file.path, &file.text);
            state
                .rw_references
                .versions
                .insert(file.path.clone(), file.version.clone());
            parsed += 1;
        }
        accepted += 1;
    }

    Response::success(
        id,
        json!({
            "accepted": accepted,
            "parsed": parsed,
            "skippedUnchanged": skipped,
            "removed": removed_count,
            "remaining": remaining,
            "fileCount": state.rw_references.index.file_count(),
            "occurrenceCount": state.rw_references.index.occurrence_count(),
            "budgetMs": budget_ms,
        }),
    )
}

fn kind_to_wire(kind: RwOccurrenceKind) -> &'static str {
    match kind {
        RwOccurrenceKind::Read => "read",
        RwOccurrenceKind::Write => "write",
        RwOccurrenceKind::Delete => "delete",
        RwOccurrenceKind::Other => "other",
    }
}

/// `$/kode/rwReferences` — bounded name lookup. Empty/whitespace symbol is an
/// input error (not an empty result): the caller asked for nothing.
pub fn handle_query(state: &mut ServerState, request: Request) -> Response {
    let Request { id, params, .. } = request;
    let params: RwLookupParams = match params.and_then(|p| serde_json::from_value(p).ok()) {
        Some(params) => params,
        None => return invalid_params_id(&id, "$/kode/rwReferences"),
    };
    if params.symbol.trim().is_empty() {
        return invalid_params_id(&id, "$/kode/rwReferences");
    }
    let limit = params
        .limit
        .unwrap_or(DEFAULT_LOOKUP_LIMIT)
        .clamp(1, MAX_LOOKUP_LIMIT);
    let lookup = state
        .rw_references
        .index
        .lookup_bounded(&params.symbol, limit);
    let occurrences: Vec<Value> = lookup
        .occurrences
        .iter()
        .map(|site| {
            json!({
                "file": site.file,
                // Resident lines are 1-based (LSP convention); the wire is
                // 0-based (TS convention). saturating_sub keeps a malformed
                // 0 line from wrapping.
                "line": site.line.saturating_sub(1),
                "character": site.character,
                "symbol": site.symbol,
                "kinds": site
                    .kinds
                    .iter()
                    .map(|kind| kind_to_wire(*kind))
                    .collect::<Vec<_>>(),
                "dual": site.dual,
            })
        })
        .collect();
    Response::success(
        id,
        json!({
            "occurrences": occurrences,
            "total": lookup.total,
            "truncated": lookup.truncated,
            "fileCount": state.rw_references.index.file_count(),
            "occurrenceCount": state.rw_references.index.occurrence_count(),
        }),
    )
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::*;
    use kode_protocol::RequestId;

    fn request(params: Value) -> Request {
        Request {
            jsonrpc: "2.0".to_string(),
            id: RequestId::Number(1),
            method: "$/kode/rwReferences".to_string(),
            params: Some(params),
        }
    }

    fn sync_params(files: Vec<(&str, &str, &str)>, removed: Vec<&str>) -> Value {
        serde_json::json!({
            "files": files
                .into_iter()
                .map(|(path, version, text)| serde_json::json!({
                    "path": path, "version": version, "text": text
                }))
                .collect::<Vec<_>>(),
            "removed": removed,
        })
    }

    fn result_of(response: Response) -> Value {
        match response {
            Response {
                result: Some(value),
                ..
            } => value,
            other => panic!("expected success response, got {other:?}"),
        }
    }

    fn error_of(response: Response) -> String {
        match response {
            Response {
                error: Some(error), ..
            } => error.message,
            other => panic!("expected error response, got {other:?}"),
        }
    }

    fn query(state: &mut ServerState, symbol: &str) -> Value {
        let response = handle_query(state, request(serde_json::json!({ "symbol": symbol })));
        result_of(response)
    }

    fn occurrences_of(value: &Value) -> &Vec<Value> {
        value
            .get("occurrences")
            .and_then(|v| v.as_array())
            .expect("occurrences array")
    }

    #[test]
    fn sync_parses_then_skips_unchanged_and_reparses_changed() {
        let mut state = ServerState::new();
        let response = handle_sync(
            &mut state,
            request(sync_params(
                vec![("/w/a.py", "1:10", "hp = 1\ny = hp + 1\n")],
                vec![],
            )),
        );
        let value = result_of(response);
        // occurrenceCount is index-wide: hp-write + y-write + hp-read = 3
        // identifier sites in this source (not just the hp sites).
        assert_eq!(value["parsed"], serde_json::json!(1));
        assert_eq!(value["skippedUnchanged"], serde_json::json!(0));
        assert_eq!(value["fileCount"], serde_json::json!(1));
        assert_eq!(value["occurrenceCount"], serde_json::json!(3));

        // Same versions: skipped with no reparse (counts stay identical).
        let value = result_of(handle_sync(
            &mut state,
            request(sync_params(
                vec![("/w/a.py", "1:10", "hp = 1\ny = hp + 1\n")],
                vec![],
            )),
        ));
        assert_eq!(value["parsed"], serde_json::json!(0));
        assert_eq!(value["skippedUnchanged"], serde_json::json!(1));
        assert_eq!(value["occurrenceCount"], serde_json::json!(3));

        // Changed version: reparse replaces the file's sites (hp-write,
        // y-write, hp-read, z-write, hp-read = 5 identifier sites).
        let value = result_of(handle_sync(
            &mut state,
            request(sync_params(
                vec![("/w/a.py", "1:11", "hp = 1\ny = hp + 1\nz = hp\n")],
                vec![],
            )),
        ));
        assert_eq!(value["parsed"], serde_json::json!(1));
        assert_eq!(value["occurrenceCount"], serde_json::json!(5));
    }

    #[test]
    fn sync_removed_drops_sites_and_versions() {
        let mut state = ServerState::new();
        result_of(handle_sync(
            &mut state,
            request(sync_params(vec![("/w/a.py", "1:10", "hp = 1\n")], vec![])),
        ));
        assert_eq!(query(&mut state, "hp")["total"], serde_json::json!(1));

        // Unknown path: removed:0 (idempotent, no fan-out lie).
        let value = result_of(handle_sync(
            &mut state,
            request(sync_params(vec![], vec!["/w/never.py"])),
        ));
        assert_eq!(value["removed"], serde_json::json!(0));
        assert_eq!(query(&mut state, "hp")["total"], serde_json::json!(1));

        let value = result_of(handle_sync(
            &mut state,
            request(sync_params(vec![], vec!["/w/a.py"])),
        ));
        assert_eq!(value["removed"], serde_json::json!(1));
        let value = query(&mut state, "hp");
        assert_eq!(value["total"], serde_json::json!(0));
        assert_eq!(value["fileCount"], serde_json::json!(0));
    }

    #[test]
    fn sync_budget_reports_an_honest_cursor() {
        let mut state = ServerState::new();
        let files: Vec<Value> = (0..8)
            .map(|index| {
                serde_json::json!({
                    "path": format!("/w/f{index}.py"),
                    "version": "1:10",
                    "text": format!("hp{index} = {index}\n"),
                })
            })
            .collect();
        // Invariant contract (machine-speed independent): progress is never
        // zero (at least one file), parsed+skipped equals accepted exactly,
        // and remaining:true only appears with a real tail.
        let value = result_of(handle_sync(
            &mut state,
            request(serde_json::json!({ "files": files, "budgetMs": 10 })),
        ));
        let accepted = value["accepted"].as_u64().expect("accepted count") as usize;
        let remaining = value["remaining"].as_bool().expect("remaining flag");
        assert!(accepted >= 1, "budget expiry must still accept one file");
        let parsed = value["parsed"].as_u64().expect("parsed count") as usize;
        let skipped = value["skippedUnchanged"].as_u64().expect("skipped count") as usize;
        assert_eq!(parsed + skipped, accepted);
        assert!(accepted <= 8);
        if remaining {
            assert!(accepted < 8, "remaining:true implies a tail");
        }
        // TS-side convergence loop: resend the unprocessed tail until the
        // server reports it is done; every file ends up in the index.
        let mut tail = files;
        let mut rounds = 0;
        while !tail.is_empty() {
            rounds += 1;
            assert!(rounds <= 16, "convergence loop must terminate");
            let value = result_of(handle_sync(
                &mut state,
                request(serde_json::json!({ "files": tail, "budgetMs": 10 })),
            ));
            let moved = value["accepted"].as_u64().expect("accepted") as usize;
            assert!(moved >= 1, "tail resend must make progress");
            tail.drain(..moved.min(tail.len()));
            if value["remaining"].as_bool() != Some(true) {
                break;
            }
        }
        for index in 0..8 {
            let value = query(&mut state, &format!("hp{index}"));
            assert_eq!(
                value["total"],
                serde_json::json!(1),
                "file {index} survived the budget dance"
            );
        }
        assert_eq!(
            result_of(handle_sync(
                &mut state,
                request(sync_params(vec![], vec![]))
            ))["occurrenceCount"],
            serde_json::json!(8),
            "index-wide count covers every synced file"
        );
    }

    #[test]
    fn query_wire_line_is_zero_based_and_kinds_map() {
        let mut state = ServerState::new();
        let source = "\
hp = 1
class Hero:
    def level_up(self):
        self.hp += 1
        return self.hp
del hp
";
        result_of(handle_sync(
            &mut state,
            request(sync_params(vec![("/w/hero.py", "1:10", source)], vec![])),
        ));
        let value = query(&mut state, "hp");
        let sites = occurrences_of(&value);
        // write (L1), dual attr store (L4), read attr (L5), delete (L6) —
        // wire lines are 0-based, so L1 -> 0.
        let expected_lines: Vec<i64> = vec![0, 3, 4, 5];
        let lines: Vec<i64> = sites
            .iter()
            .map(|site| site["line"].as_i64().expect("line"))
            .collect();
        assert_eq!(lines, expected_lines, "sites: {sites:?}");
        assert_eq!(sites[0]["kinds"], serde_json::json!(["write"]));
        assert_eq!(sites[0]["dual"], serde_json::json!(false));
        assert_eq!(
            sites[1]["kinds"],
            serde_json::json!(["read", "write"]),
            "augmented attr store is dual"
        );
        assert_eq!(sites[1]["dual"], serde_json::json!(true));
        assert_eq!(sites[2]["kinds"], serde_json::json!(["read"]));
        assert_eq!(sites[3]["kinds"], serde_json::json!(["delete"]));
    }

    #[test]
    fn query_bounded_lookup_truncates_honestly() {
        let mut state = ServerState::new();
        let source: String = (0..50)
            .map(|index| format!("y{index} = hp + {index}\n"))
            .collect();
        result_of(handle_sync(
            &mut state,
            request(sync_params(vec![("/w/many.py", "1:10", &source)], vec![])),
        ));
        let value = result_of(handle_query(
            &mut state,
            request(serde_json::json!({ "symbol": "hp", "limit": 10 })),
        ));
        assert_eq!(occurrences_of(&value).len(), 10);
        assert_eq!(value["total"], serde_json::json!(50), "total is pre-cap");
        assert_eq!(value["truncated"], serde_json::json!(true));
        // Index-wide: 50 y-writes + 50 hp-reads = 100 identifier sites.
        assert_eq!(value["occurrenceCount"], serde_json::json!(100));

        // Under the cap: no truncation flag.
        let value = result_of(handle_query(
            &mut state,
            request(serde_json::json!({ "symbol": "hp", "limit": 50 })),
        ));
        assert_eq!(value["truncated"], serde_json::json!(false));

        // Unknown symbol: empty, not truncated, zero-cost shape.
        let value = query(&mut state, "never_named");
        assert!(occurrences_of(&value).is_empty());
        assert_eq!(value["truncated"], serde_json::json!(false));
    }

    #[test]
    fn declaration_sites_carry_the_other_kind() {
        let mut state = ServerState::new();
        result_of(handle_sync(
            &mut state,
            request(sync_params(
                vec![("/w/decl.py", "1:10", "def hp():\n    return 1\nx = hp()\n")],
                vec![],
            )),
        ));
        let value = query(&mut state, "hp");
        let sites = occurrences_of(&value);
        assert_eq!(sites.len(), 2, "declaration + call site: {sites:?}");
        assert_eq!(sites[0]["kinds"], serde_json::json!(["other"]));
        assert_eq!(sites[1]["kinds"], serde_json::json!(["read"]));
    }

    #[test]
    fn over_cap_batch_is_an_input_error() {
        let mut state = ServerState::new();
        let files: Vec<Value> = (0..=MAX_FILES_PER_SYNC)
            .map(|index| {
                serde_json::json!({ "path": format!("/w/f{index}.py"), "version": "1", "text": "" })
            })
            .collect();
        let error = error_of(handle_sync(
            &mut state,
            request(serde_json::json!({ "files": files })),
        ));
        assert!(error.contains("too many files"), "{error}");
    }

    #[test]
    fn malformed_params_are_input_errors_not_panics() {
        let mut state = ServerState::new();
        assert!(error_of(handle_sync(&mut state, request(Value::Null))).contains("invalid"));
        assert!(
            error_of(handle_sync(&mut state, request(serde_json::json!(42)))).contains("invalid")
        );
        assert!(
            error_of(handle_sync(
                &mut state,
                request(serde_json::json!({ "files": [{ "path": "/w/a.py" }] }))
            ))
            .contains("invalid"),
            "missing version/text is an input error"
        );
        assert!(error_of(handle_query(&mut state, request(Value::Null))).contains("invalid"));
        assert!(error_of(handle_query(
            &mut state,
            request(serde_json::json!({ "symbol": "  " }))
        ))
        .contains("invalid"));
    }

    // ---- RUST-RW-REFS-001 step ④: wire-level parity golden over the frozen
    // fixture corpus (tests/fixtures/rwReferencesParity). The committed
    // golden.json is the single source both this test and the TS parity test
    // (tests/rwReferencesParity.test.ts) consume: regenerate with
    // KODE_RW_GOLDEN_REGEN=1 cargo test -p kode-server parity.

    const PARITY_SYMBOLS: [&str; 6] = ["KBEngine", "damage", "heal", "hp", "self", "total"];

    #[test]
    fn parity_golden_matches_frozen_corpus() {
        let root =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/rwReferencesParity");
        let golden_path = root.join("golden.json");
        let mut py_files: Vec<PathBuf> = std::fs::read_dir(&root)
            .expect("parity fixture dir readable")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("py"))
            .collect();
        py_files.sort();

        let mut state = ServerState::new();
        let files: Vec<Value> = py_files
            .iter()
            .map(|path| {
                let text = std::fs::read_to_string(path).expect("fixture file readable");
                serde_json::json!({
                    "path": path.file_name().expect("file name").to_string_lossy(),
                    "version": "golden",
                    "text": text,
                })
            })
            .collect();
        let file_count = files.len();
        let receipt = result_of(handle_sync(
            &mut state,
            request(serde_json::json!({ "files": files, "removed": [] })),
        ));
        assert_eq!(receipt["accepted"].as_u64(), Some(file_count as u64));

        let mut lookups = serde_json::Map::new();
        for symbol in PARITY_SYMBOLS {
            let value = result_of(handle_query(
                &mut state,
                request(serde_json::json!({ "symbol": symbol })),
            ));
            let occurrences = value["occurrences"].as_array().expect("occurrences array");
            let rows: Vec<Value> = occurrences
                .iter()
                .map(|occurrence| {
                    serde_json::json!({
                        "file": occurrence["file"],
                        "line": occurrence["line"],
                        "character": occurrence["character"],
                        "kinds": occurrence["kinds"],
                        "dual": occurrence["dual"],
                    })
                })
                .collect();
            lookups.insert(
                symbol.to_string(),
                serde_json::json!({ "total": value["total"], "occurrences": rows }),
            );
        }
        let golden = serde_json::json!({ "lookups": lookups });

        if std::env::var("KODE_RW_GOLDEN_REGEN").ok().as_deref() == Some("1") {
            std::fs::write(
                &golden_path,
                format!(
                    "{}\n",
                    serde_json::to_string_pretty(&golden).expect("golden serializes")
                ),
            )
            .expect("golden writable");
            return;
        }
        let committed = std::fs::read_to_string(&golden_path).expect(
            "committed golden.json present (regen: KODE_RW_GOLDEN_REGEN=1 cargo test -p kode-server parity)",
        );
        let expected: Value = serde_json::from_str(&committed).expect("golden parses");
        assert_eq!(
            golden, expected,
            "wire face drifted from the committed parity golden"
        );
    }

    // ---- RUST-RW-REFS-001 step ④: perf evidence. A thousand-file synthetic
    // corpus (~2 identifier sites per line) through the real wire handlers:
    // warmup is the honest multi-batch sync (server-side parse budget), the
    // steady-state sync is a pure version skip, and the query is one bounded
    // O(log n) lookup. Run with:
    //   cargo test -p kode-server perf_thousand -- --ignored --nocapture

    #[test]
    #[ignore = "perf evidence: cargo test -p kode-server perf_thousand -- --ignored --nocapture"]
    fn perf_thousand_file_sync_and_query() {
        let mut state = ServerState::new();
        let mut files = Vec::new();
        for file_index in 0..1000 {
            let mut text = String::new();
            for line_index in 0..60 {
                let symbol = format!("sym{}", line_index % 40);
                let other = format!("x{}", line_index);
                let line = match line_index % 6 {
                    0 => format!("{symbol} = {line_index}\n"),
                    1 => format!("{other} = {symbol} + 1\n"),
                    2 => format!("{symbol} += {other}\n"),
                    3 => format!("self.{symbol} = {other}\n"),
                    4 => format!("del {other}\n"),
                    _ => format!("log({symbol} = {other})\n"),
                };
                text.push_str(&line);
            }
            files.push(serde_json::json!({
                "path": format!("/pkg/file{file_index:04}.py"),
                "version": "1",
                "text": text,
            }));
        }

        // Warmup: budgeted multi-batch sync with honest-cursor convergence
        // (accepted prefix commits, tail re-queues — the TS loop's shape).
        let started = std::time::Instant::now();
        let mut queue = files.clone();
        let mut parsed_total = 0usize;
        let mut batches = 0usize;
        while !queue.is_empty() {
            let take = 512.min(queue.len());
            let batch: Vec<Value> = queue.drain(..take).collect();
            let receipt = result_of(handle_sync(
                &mut state,
                request(serde_json::json!({ "files": batch, "removed": [] })),
            ));
            batches += 1;
            parsed_total += receipt["parsed"].as_u64().unwrap_or(0) as usize;
            let accepted = if receipt["remaining"].as_bool() == Some(true) {
                receipt["accepted"].as_u64().unwrap_or(0) as usize
            } else {
                batch.len()
            };
            if accepted < batch.len() {
                let tail = batch[accepted..].to_vec();
                queue.splice(..0, tail);
            }
        }
        let warmup = started.elapsed();

        // Steady state: same stat versions -> pure skip, no reparse.
        let started = std::time::Instant::now();
        let batch: Vec<Value> = files.iter().take(512).cloned().collect();
        let receipt = result_of(handle_sync(
            &mut state,
            request(serde_json::json!({ "files": batch, "removed": [] })),
        ));
        let steady = started.elapsed();
        assert_eq!(receipt["skippedUnchanged"].as_u64(), Some(512));

        // Query: one bounded name lookup over the resident index.
        let started = std::time::Instant::now();
        let value = result_of(handle_query(
            &mut state,
            request(serde_json::json!({ "symbol": "sym7" })),
        ));
        let query = started.elapsed();
        let total = value["total"].as_u64().expect("query total");
        let occurrence_count = value["occurrenceCount"].as_u64().expect("index count");

        println!("corpus: 1000 files x 60 lines, {occurrence_count} sites indexed");
        println!("warmup sync (parsed {parsed_total} in {batches} budgeted batches): {warmup:?}");
        println!("steady-state sync (512 unchanged versions): {steady:?}");
        println!("query sym7 (total {total}): {query:?}");
        assert!(total > 0);
        assert!(
            query.as_millis() < 500,
            "steady-state query must stay far under 500ms, got {query:?}"
        );
        assert!(
            steady.as_millis() < 500,
            "steady-state sync must stay far under 500ms, got {steady:?}"
        );
    }
}
