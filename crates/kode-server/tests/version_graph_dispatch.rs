//! IDXRECON-20: the `$/kode/versionGraph` snapshot is the same JSON shape on
//! both tracks -- this test locks the Rust face against the TS golden
//! `tests/fixtures/version-graph/snapshot.json` (seeded by
//! `tests/versionGraphState.test.ts`) and pins the RUST-120-W counters it
//! reuses through a real classification leg (body-only skip moves the L4 face,
//! not the generation; a signature change moves both).

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use kode_protocol::{IncomingMessage, Request, RequestId};
use kode_server::server::Outgoing;
use kode_server::{handle_message, ServerState};
use kode_vfs::CanonicalUri;

const GOLDEN: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../tests/fixtures/version-graph/snapshot.json"
);

fn request(id: i64, method: &str, params: Value) -> IncomingMessage {
    IncomingMessage::Request(Request {
        jsonrpc: "2.0".into(),
        id: RequestId::Number(id),
        method: method.into(),
        params: Some(params),
    })
}

fn unique_dir() -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("kode-idxrecon20-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create tmpdir");
    dir
}

fn init_state(dir: &std::path::Path) -> ServerState {
    let mut state = ServerState::new();
    let out = handle_message(
        &mut state,
        request(
            0,
            "initialize",
            json!({"capabilities": {}, "workspaceFolders": [
                {"uri": CanonicalUri::from_path(&dir.to_string_lossy()).to_uri_string()}
            ]}),
        ),
    );
    assert_eq!(out.len(), 1, "initialize needs one reply");
    state
}

fn version_graph(state: &mut ServerState, id: i64) -> Value {
    // didOpen enqueues and didChange buffers for the debounce window; the main
    // loop's idle slices flush and run them (RUST-082 / CORE-005/008).
    state
        .index
        .flush_due(std::time::Instant::now() + std::time::Duration::from_secs(1));
    state.index.pump_budgeted(64);
    let out = handle_message(state, request(id, "$/kode/versionGraph", json!({})));
    assert_eq!(out.len(), 1, "versionGraph needs exactly one reply");
    match out.into_iter().next().unwrap() {
        Outgoing::Response(response) => {
            assert!(
                response.error.is_none(),
                "versionGraph failed: {response:?}"
            );
            response.result.expect("versionGraph always has a result")
        }
        other => panic!("unexpected versionGraph reply shape: {other:?}"),
    }
}

fn did_open(state: &mut ServerState, uri: &str, text: &str) {
    let out = handle_message(
        state,
        IncomingMessage::Notification(kode_protocol::Notification {
            jsonrpc: "2.0".into(),
            method: "textDocument/didOpen".into(),
            params: json!({"textDocument": {"uri": uri, "languageId": "python", "version": 1, "text": text}}).into(),
        }),
    );
    assert!(out.is_empty(), "didOpen has no reply: {out:?}");
}

fn did_change(state: &mut ServerState, uri: &str, version: i64, text: &str) {
    let out = handle_message(
        state,
        IncomingMessage::Notification(kode_protocol::Notification {
            jsonrpc: "2.0".into(),
            method: "textDocument/didChange".into(),
            params: json!({
                "textDocument": {"uri": uri, "version": version},
                "contentChanges": [{"text": text}]
            })
            .into(),
        }),
    );
    assert!(out.is_empty(), "didChange has no reply: {out:?}");
}

#[test]
fn rust_snapshot_matches_the_ts_golden_shape() {
    let text = std::fs::read_to_string(GOLDEN)
        .expect("golden present (seed it with tests/versionGraphState.test.ts)");
    let golden: Value = serde_json::from_str(&text).expect("golden is JSON");
    let expected = &golden["state"];
    assert_eq!(expected["l5"], "n/a", "golden carries the terminal layer");
    assert!(
        expected["l4"]["fingerprint"].is_string(),
        "golden pins the l4 fingerprint cell type"
    );
    let rust = golden["backendFaces"]["rust"]
        .as_object()
        .expect("golden carries the rust face");
    // The rust face must pin every layer the TS face pins (no silently fewer cells).
    let ts = golden["backendFaces"]["ts"]
        .as_object()
        .expect("golden carries the ts face");
    let ts_layers: std::collections::BTreeSet<&str> = ts
        .keys()
        .map(|key| key.split_once('.').unwrap_or((key.as_str(), "")).0)
        .collect();
    let layers: std::collections::BTreeSet<&str> = rust
        .keys()
        .map(|key| key.split_once('.').unwrap_or((key.as_str(), "")).0)
        .collect();
    assert_eq!(
        layers, ts_layers,
        "rust face must pin the same layers as the ts face"
    );
    assert_eq!(
        ts.len(),
        rust.len(),
        "rust face must pin as many cells as the ts face"
    );

    let dir = unique_dir();
    let mut state = init_state(&dir);
    let graph = version_graph(&mut state, 1);
    for key in rust.keys() {
        // Dot cell paths ("l2.bases"); "l1"/"l5" are the top-level values themselves.
        let (layer, field) = key.split_once('.').unwrap_or((key.as_str(), ""));
        let cell = if field.is_empty() {
            &graph[layer]
        } else {
            &graph[layer][field]
        };
        match key.as_str() {
            // Before any ingest both tracks print 'none', like the TS face.
            "l4.fingerprint" => assert_eq!(
                cell, &expected["l4"]["fingerprint"],
                "rust {key} must equal the TS face before any ingest"
            ),
            k if k.ends_with(".fingerprint") => assert!(
                cell.as_str().is_some_and(
                    |value| value.len() == 16 && value.bytes().all(|b| b.is_ascii_hexdigit())
                ),
                "rust {key} must equal the TS face or be a 16-hex fingerprint, got {cell}"
            ),
            k if k.ends_with(".state") => assert!(
                matches!(cell.as_str(), Some("absent" | "stale" | "fresh")),
                "rust {key} must be a known state, got {cell}"
            ),
            "l5" => assert_eq!(graph.get("l5"), Some(&expected["l5"]), "rust {key}"),
            _ => assert_eq!(
                cell.as_i64(),
                Some(0),
                "rust {key} is 0 before any ingest, got {cell}"
            ),
        }
    }
    std::fs::remove_dir_all(&dir).ok();
}

/// One body-only edit (same property, blank line added) vs. a signature edit:
/// the snapshot's L4 face reuses the counters the ingest already keeps, so the
/// cross-track table shows whether a landing actually moved derived state.
#[test]
fn rust_snapshot_reuses_the_ingest_counters() {
    let dir = unique_dir();
    let path = dir.join("Avatar.def");
    let v1 = "<root>\n  <Properties>\n    <hp>\n      <Type>UINT32</Type>\n    </hp>\n  </Properties>\n</root>\n";
    std::fs::write(&path, v1).expect("write def");
    let uri = CanonicalUri::from_path(&path.to_string_lossy()).to_uri_string();
    let mut state = init_state(&dir);
    did_open(&mut state, &uri, v1);
    let before = version_graph(&mut state, 1);
    assert_eq!(
        before["l4"]["fingerprint"].as_str().map(str::len),
        Some(16),
        "{before}"
    );

    did_change(
        &mut state,
        &uri,
        2,
        &v1.replacen("    </hp>\n", "    </hp>\n\n", 1),
    );
    let body_only = version_graph(&mut state, 2);
    assert_eq!(
        body_only["l4"]["fingerprint"], before["l4"]["fingerprint"],
        "a body-only skip lands no signature input: {body_only}"
    );
    assert_eq!(
        body_only["l1"], 1,
        "a body-only skip keeps the generation at its single seed bump: {body_only}"
    );

    did_change(&mut state, &uri, 3, &v1.replace("UINT32", "UINT64"));
    let signature = version_graph(&mut state, 3);
    assert_ne!(
        signature["l4"]["fingerprint"], before["l4"]["fingerprint"],
        "a signature change must move the L4 row: {signature}"
    );
    assert_eq!(
        signature["l1"], 2,
        "the first classification after the seed bumps again (body-only stayed put): {signature}"
    );
    std::fs::remove_dir_all(&dir).ok();
}
