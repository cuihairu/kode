//! RUST-069-W: workspace root lifecycle wiring -- WorkspaceSession takes over the server-side unique root
//! registry. Added/removed roots reach the session through real RPC: registry update (root ids are only issued
//! by the session, avatar-isolated, ids never reused) + shared caches fanned out and cleared in registration order
//! (document-store mirror overlay / hover-engine symbols+corpus+def candidates); the receipt
//! carries the cleared count per consuming face (ARCH-004).
//!
//! Goes through the top-level request arm rather than RpcRegistry: root lifecycle needs to touch `&mut ServerState`
//! (registry + cache fan-out); not a pure-function command. Request rather than notification: the receipt lets the wiring
//! tests assert that the fan-out clearing really happened (unknown root honestly answers removed:false, no throw, no guess).

use serde_json::{json, Value};

use kode_protocol::{error_codes, Request, Response};

use crate::server::ServerState;

/// `$/kode/workspace/rootAdded` `{ path }` -> `{ root }` (idempotent: re-registering the same path
/// returns the existing id).
pub fn handle_root_added(state: &mut ServerState, request: Request) -> Response {
    let Some(path) = root_path(&request) else {
        return Response::error(
            Some(request.id),
            error_codes::INVALID_PARAMS,
            "rootAdded requires non-empty string `path`",
        );
    };
    let root = state.session.add_root(&path);
    Response::success(request.id, json!({ "root": root.0 }))
}

/// `$/kode/workspace/rootRemoved` `{ path }` -> a registered root answers
/// `{ removed: true, root, invalidated: [[sink, cleared]...] }` (in registration order);
/// an unknown root `{ removed: false }` (no fan-out).
pub fn handle_root_removed(state: &mut ServerState, request: Request) -> Response {
    let Some(path) = root_path(&request) else {
        return Response::error(
            Some(request.id),
            error_codes::INVALID_PARAMS,
            "rootRemoved requires non-empty string `path`",
        );
    };
    let Some(removal) = state.session.remove_root(&path) else {
        return Response::success(request.id, json!({ "removed": false }));
    };
    // RUST-069-W queue-side extension of root-removal cache clearing (RUST-070/071/073): pending index refreshes of that root
    // are all removed -- a leftover refresh after root removal would pour the old root's corpus back in (the revival defect).
    let purged = state.index.purge_root(removal.root);
    let invalidated: Vec<Value> = removal
        .invalidated
        .iter()
        .map(|(sink, cleared)| json!([sink, cleared]))
        .collect();
    Response::success(
        request.id,
        json!({
            "removed": true,
            "root": removal.root.0,
            "invalidated": invalidated,
            "purgedPendingRefresh": purged,
        }),
    )
}

/// `$/kode/workspace/roots` -> `{ roots: [[id, path]...] }` (wiring/test reconciliation face).
pub fn handle_roots_list(state: &mut ServerState, request: Request) -> Response {
    let roots: Vec<Value> = state
        .session
        .roots()
        .iter()
        .map(|(root, path)| json!([root.0, path]))
        .collect();
    Response::success(request.id, json!({ "roots": roots }))
}

fn root_path(request: &Request) -> Option<String> {
    request
        .params
        .as_ref()
        .and_then(|params| params.get("path"))
        .and_then(Value::as_str)
        .map(|path| path.to_string())
        .filter(|path| !path.is_empty())
}
