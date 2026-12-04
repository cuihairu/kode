//! The generic command RPC face (Phase0 wiring): `$/kode/rpc` single-arm dispatch + a handler registry.
//!
//! User-initiated commands (generation/message table/lint etc.) each add a handler on the Rust side and register here,
//! no longer widening `server.rs`'s top-level match arms (those are the serving faces like hover/completion).
//! Handlers are pure functions: params pass straight through from TS (TS already read disk; no mirror corpus dependency),
//! returning a JSON result or Err (copy goes back down TS's fallback path; never treated as a Rust assertion failure).
//!
//! Later increments (message table/generation/lint) each implement `pub fn register(reg: &mut RpcRegistry)`,
//! registered in `ServerState::new()` via `crate::<mod>::register(&mut rpc)` — each
//! increment touches only its own module + one server.rs line; mutually conflict-free, parallelizable.

use std::collections::BTreeMap;

use serde_json::Value;

/// One command handler: input = `$/kode/rpc`'s params (any JSON), output = the result JSON.
/// Err = an input/internal error; TS falls back as unavailable (no panic, never kills the server).
pub type RpcHandler = fn(Value) -> Result<Value, String>;

/// The command registry: method (e.g. `$/kode/messageTable/build`) -> handler.
/// Registration order is stable (BTreeMap); the health face can enumerate it.
#[derive(Debug, Default)]
pub struct RpcRegistry {
    handlers: BTreeMap<String, RpcHandler>,
}

impl RpcRegistry {
    pub fn new() -> Self {
        let mut reg = RpcRegistry::default();
        register_builtins(&mut reg);
        reg
    }

    /// Registers a command handler; re-registering the same method is a programming error — panic to prevent silent overwrite.
    pub fn register(&mut self, method: &'static str, handler: RpcHandler) {
        let prev = self.handlers.insert(method.to_string(), handler);
        assert!(prev.is_none(), "rpc method {method} registered twice");
    }

    /// Dispatches a command; an unregistered method -> Err (the same copy as the top-level unknown-method case).
    pub fn dispatch(&self, method: &str, params: Value) -> Result<Value, String> {
        match self.handlers.get(method) {
            Some(handler) => handler(params),
            None => Err(format!("method not found: {method}")),
        }
    }

    /// The registered method list (the health/parity face).
    pub fn methods(&self) -> impl Iterator<Item = &str> {
        self.handlers.keys().map(|k| k.as_str())
    }

    /// RUST-075-W: a cross-thread-capable snapshot (fn pointers are Send+Sync) — the worker pool holds this
    /// snapshot and runs pure handlers, sharing nothing with the main thread's ServerState. Derived from the same registration source;
    /// consistency is pinned by snapshot_matches_registry.
    pub fn snapshot(&self) -> RegistrySnapshot {
        RegistrySnapshot {
            handlers: self.handlers.clone(),
        }
    }
}

/// RUST-068-W: an envelope-level span id (the top-level `spanId` string in `$/kode/rpc` params,
/// generated at TS's request entry). Absent/non-string = None (a purely server-initiated call carries no span).
/// Only fished out, never semantically validated; the log face prints the value only, never params (redacted).
pub fn span_id_of(params: Option<&Value>) -> Option<&str> {
    params
        .and_then(|p| p.get("spanId"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
}

/// The registry snapshot (the worker pool's dispatch basis): fields share source and shape with RpcRegistry;
/// registry changes after the snapshot never flow back (registration happens only during construction; no runtime additions).
#[derive(Debug, Default, Clone)]
pub struct RegistrySnapshot {
    handlers: BTreeMap<String, RpcHandler>,
}

impl RegistrySnapshot {
    /// Dispatches a command; an unregistered method -> Err (the same copy as RpcRegistry).
    pub fn dispatch(&self, method: &str, params: Value) -> Result<Value, String> {
        match self.handlers.get(method) {
            Some(handler) => handler(params),
            None => Err(format!("method not found: {method}")),
        }
    }

    /// The registered method list (the parity face).
    pub fn methods(&self) -> impl Iterator<Item = &str> {
        self.handlers.keys().map(|k| k.as_str())
    }

    /// The registered method count.
    pub fn len(&self) -> usize {
        self.handlers.len()
    }

    pub fn is_empty(&self) -> bool {
        self.handlers.is_empty()
    }
}

/// The builtin handler (Phase0 self-check): echo returns verbatim, proving the dispatch chain runs end to end.
/// The test/transport health-probe entry (consumed on the TS side by test fixtures only); not a user feature face.
fn echo(params: Value) -> Result<Value, String> {
    Ok(params)
}

/// Registers the builtin handlers; increment commands (message table/generation/lint) each provide
/// their own `register()`, called by `ServerState::new()` — never crowded into this one spot.
pub fn register_builtins(reg: &mut RpcRegistry) {
    reg.register("$/kode/echo", echo);
}
