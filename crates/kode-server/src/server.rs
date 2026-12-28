//! kode-server state machine: message dispatch, document sync, cancellation, health reporting.
//!
//! Pure sync + no IO (the stdio pump lives in main.rs); everything is unit-testable:
//! - CORE-002 `initialize` negotiation (capabilities/serverInfo; repeated initialize is idempotent)
//! - CORE-003 request_id threading: responses/cancellations/health reports all carry the original id
//! - CORE-015 exit semantics: an exit without shutdown can be recognized by the client as a crash and restarted
//! - CORE-016 the `$/kode/health` health probe
//! - VFS-002/003/009 (PR-004): document sync goes through the kode-vfs DocumentStore --
//!   identity (root_id, canonical URI), open overlay, strict version transition,
//!   full/ranged dual-mode change, root registration and longest-prefix ownership.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use kode_protocol::{
    error_codes, CodeActionDiagnostic, CodeActionParams, CompletionParams, ContentChangeEvent,
    CoreResources, DefinitionParams, DeleteFilesParams, DeletedFile, DidChangeParams,
    DidCloseParams, DidOpenParams, DocumentDiagnosticParams, DocumentSummary, DocumentSymbolParams,
    HealthReport, HoverParams, IncomingMessage, InitializeParams, InitializeResult, Notification,
    PrepareRenameParams, ReferenceParams, RenameFilesParams, RenameParams, RenamedFile, Request,
    RequestId, Response, ServerCapabilities, ServerInfo, ServerNotification, SignatureHelpParams,
    TextDocumentSyncOptions, WorkspaceSymbolParams, PROTOCOL_VERSION,
};
use kode_scheduler::{EnqueueDecision, RootInvalidationSink, WorkspaceSession};
use kode_vfs::{CanonicalUri, DocumentKey, DocumentStore, TextChange};

use crate::completion::to_lsp_items;
use crate::diagnostics::DiagnosticFace;
use crate::hover::HoverEngine;

/// Server name (used by the TS side for handshake validation).
pub const SERVER_NAME: &str = "kode-server";

/// `$/kode/wait` per-call wait cap (ms): prevents misuse from wedging the pump.
const WAIT_MAX_MS: u64 = 10_000;

/// Cap on the answered-request tombstone ring: a late cancellation (a $/cancelRequest arriving after the request was answered)
/// is judged "request already done" against it. Only the most recent N entries are kept; late cancels for older ids fall into the
/// bounded drop of the arrived-early ledger (total memory stays bounded).
const FINISHED_TOMBSTONE_CAP: usize = 4096;
/// Arrived-early ledger cap: the legal shape is "cancel arrives first, request follows immediately", a tiny window; on overflow the oldest
/// entry is dropped -- dropping only degrades into "answering that request normally", never a wrongful cancellation.
const BEFORE_START_CAP: usize = 1024;

/// Bounded insertion-ordered set (arrived-early ledger): live for dedup/membership, order defines the eviction order.
#[derive(Debug, Default)]
struct BeforeStartLedger {
    live: HashSet<RequestId>,
    order: VecDeque<RequestId>,
}

impl BeforeStartLedger {
    fn insert(&mut self, id: RequestId) {
        if self.live.insert(id.clone()) {
            self.order.push_back(id);
        }
        while self.order.len() > BEFORE_START_CAP {
            if let Some(old) = self.order.pop_front() {
                self.live.remove(&old);
            }
        }
    }
    fn remove(&mut self, id: &RequestId) -> bool {
        self.live.remove(id)
    }
    fn len(&self) -> usize {
        self.live.len()
    }
}

/// Answered-request tombstone ring (bounded): decides late cancellations.
#[derive(Debug, Default)]
struct FinishedTombstones {
    seen: HashSet<RequestId>,
    order: VecDeque<RequestId>,
}

impl FinishedTombstones {
    fn note(&mut self, id: RequestId) {
        if self.seen.insert(id.clone()) {
            self.order.push_back(id);
        }
        while self.order.len() > FINISHED_TOMBSTONE_CAP {
            if let Some(old) = self.order.pop_front() {
                self.seen.remove(&old);
            }
        }
    }
    fn contains(&self, id: &RequestId) -> bool {
        self.seen.contains(id)
    }
}

/// Cancellation registry: split out of ServerState into an Arc-shareable unit,
/// so the stdio pump can still register an early-arrived cancel notification while a long request (`$/kode/wait`) sleeps
/// (the cancellation channel of the single-threaded blocking pump; minimal CORE-007 implementation).
///
/// All three orderings covered (production wiring audit P1-1):
/// - cancel arrives first, request later -> arrived-early ledger, consumed at the request dispatch entry;
/// - request in flight (pending) -> set the cancel flag, observed at the handler's polling points;
/// - request already answered, cancel late -> the tombstone ring judges it done and drops it outright, no ledger entry
///   (previously it landed in before_start forever, an unbounded leak).
#[derive(Debug, Default)]
pub struct CancelRegistry {
    /// Cancellable request in progress -> cancel flag.
    pending: Mutex<HashMap<RequestId, Arc<AtomicBool>>>,
    /// Cancel notification arrives before the request (LSP allows it): record in the ledger first, verify when the request arrives. Bounded.
    before_start: Mutex<BeforeStartLedger>,
    /// Answered requests (bounded ring): their cancels are always late; drop them.
    finished: Mutex<FinishedTombstones>,
}

impl CancelRegistry {
    /// Cancel flag: set it if already pending; drop as late if the request was answered; otherwise record in the arrived-early ledger.
    pub fn request_cancel(&self, id: &RequestId) {
        if let Some(flag) = self.pending.lock().expect("cancel map").get(id) {
            flag.store(true, Ordering::SeqCst);
            return;
        }
        if self
            .finished
            .lock()
            .expect("cancel-finished set")
            .contains(id)
        {
            // Late cancel: the request was already answered (no-op per LSP semantics); the tombstone drops it outright.
            return;
        }
        self.before_start
            .lock()
            .expect("cancel-before set")
            .insert(id.clone());
    }

    /// Request answer finalization (called uniformly at the end of dispatch): cancels for the same id after this are late cancels.
    pub fn note_finished(&self, id: &RequestId) {
        self.finished
            .lock()
            .expect("cancel-finished set")
            .note(id.clone());
    }

    /// The request dispatch entry consumes the arrived-early ledger uniformly: the ledger is cleared as soon as the request arrives (cancellable methods pass the early result
    /// into the handler; ordinary methods consume-and-drop -- cancellation semantics were fully wired in with the thread-pool threading batch).
    /// Previously ordinary RPCs never consumed it, so early cancel markers accumulated unboundedly (production wiring audit batch).
    pub fn consume_early(&self, id: &RequestId) -> bool {
        self.before_start
            .lock()
            .expect("cancel-before set")
            .remove(id)
    }

    /// Request start: register the cancel flag; if the cancel notification arrived earlier, return cancelled immediately.
    pub fn begin_cancellable(&self, id: &RequestId) -> (Arc<AtomicBool>, bool) {
        let early = self.consume_early(id);
        let flag = Arc::new(AtomicBool::new(false));
        self.pending
            .lock()
            .expect("cancel map")
            .insert(id.clone(), Arc::clone(&flag));
        (flag, early)
    }

    /// Only registers the cancel flag, does not consume the arrived-early ledger (the early-arrival verdict is consumed uniformly by the dispatch entry and passed in,
    /// avoiding the entry snatching the ledger while handlers each consume it).
    pub fn register_cancellable(&self, id: &RequestId) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        self.pending
            .lock()
            .expect("cancel map")
            .insert(id.clone(), Arc::clone(&flag));
        flag
    }

    pub fn end_cancellable(&self, id: &RequestId) {
        self.pending.lock().expect("cancel map").remove(id);
    }

    /// Test surface: arrived-early ledger depth (leak pin).
    pub fn before_start_len_for_tests(&self) -> usize {
        self.before_start.lock().expect("cancel-before set").len()
    }

    /// Test surface: tombstone ring depth.
    pub fn finished_len_for_tests(&self) -> usize {
        self.finished
            .lock()
            .expect("cancel-finished set")
            .seen
            .len()
    }
}

/// Server state.
#[derive(Debug)]
pub struct ServerState {
    pub initialized: bool,
    pub shutdown_requested: bool,
    pub exit_requested: bool,
    /// The generation passed by the client in initialize.initializationOptions.restartGeneration;
    /// the health report echoes it back verbatim for the TS side's restart logic to reconcile (CORE-015/016).
    pub restart_generation: u64,
    pub started_at: Instant,
    /// Document sync (VFS-002/003): identity = (root_id, canonical URI);
    /// the open overlay + strict version transition live in the kode-vfs DocumentStore.
    /// RUST-069-W: provided via Rc for WorkspaceSession root-revocation fan-out (shared ownership).
    pub store: Rc<RefCell<DocumentStore>>,
    /// RUST-069-W: the sole root registry = WorkspaceSession -- every RootId is issued only through it,
    /// root-revocation fan-out shares caches (document-store / hover-engine), and ids are never reused (incarnation isolation).
    pub session: WorkspaceSession,
    /// Hover response chain (PR-010/LSP-003): symbol index + def corpus view, purely in-memory answers.
    /// RUST-069-W: provided via Rc for WorkspaceSession root-revocation fan-out (shared ownership).
    pub hover: Rc<RefCell<HoverEngine>>,
    pub cancels: Arc<CancelRegistry>,
    /// Generic command RPC face (Phase0 wiring): `$/kode/rpc` single-arm dispatch + registry.
    pub rpc: crate::rpc::RpcRegistry,
    /// RUST-075-W: worker pool accounting snapshot (the health face's `pool` key). Injected once main
    /// assembles the executor; direct construction (unit tests) is None and the health face omits the key (existing shape unchanged).
    pub pool_stats: Option<Arc<Mutex<crate::executor::PoolStats>>>,
    /// RUST-074-W: warm-gate state machine (keyed singleton for the first scan + cold-request observation during Warming).
    /// Always assembled (the health face's `warm` key is always present); the four-state face goes through the top-level request arm (warm_gate).
    pub warm: crate::warm_gate::WarmGate,
    /// RUST-070/071/073: index refresh queue (the hover corpus ingest assembly line). Always assembled
    /// (the health face's `ingest` key is always present); didOpen/didChange/didClose enqueue, and the main loop's
    /// idle slices + freshen at the request entry are self-key driven (small-scope interaction on open documents > local refresh).
    pub index: crate::index_queue::IndexQueue,
    /// RUST-142: diagnostics tiering assembly line (didChange -> four-tier scheduling core -> publishDiagnostics).
    /// The tier core is the batch 1 replay core + the batch 2 decision table; once wired in production it is drained by the main loop's idle tick
    /// (flush_diagnostics_pipeline). Always assembled (not exposed on the health face; purely internal face).
    pub diagnostics_pipelines: crate::diagnostic_layering::LayeredSchedulers,
    /// RUST-142: dirty documents pending flush (client uri original string -> latest didChange version,
    /// same root and uri as the store's DocumentKey but keeping the client's original string for notification echo).
    /// didOpen/didChange mark, didClose removes; main loop flush drains and emits
    /// `$/kode/publishDiagnostics` notifications (empty set passes through at zero cost).
    pub diagnostics_dirty: BTreeMap<String, i64>,
    /// RUST-RW-REFS-001: resident identifier-occurrence index for the RW
    /// references command (TS-fed via `$/kode/rwReferences/sync`, queried via
    /// `$/kode/rwReferences`). Always assembled; purely additive face.
    pub rw_references: crate::rw_references::RwReferencesState,
}

impl ServerState {
    pub fn new() -> Self {
        // Built-in commands (echo) register here; incremental commands each call crate::<mod>::register(&mut rpc)
        // Add one line (message table/gen/lint modules ship their own register, see rpc.rs module note).
        let mut rpc = crate::rpc::RpcRegistry::new();
        crate::client_sdk::register(&mut rpc);
        crate::config_rpc::register(&mut rpc);
        crate::config_rpc::register_resolve(&mut rpc);
        crate::database_schema::register(&mut rpc);
        crate::api_docs::register(&mut rpc);
        crate::db_clone::register(&mut rpc);
        crate::dependency_graph::register(&mut rpc);
        crate::lint::register(&mut rpc);
        crate::message_table::register(&mut rpc);
        crate::process_topology::register(&mut rpc);
        crate::python_callgraph::register(&mut rpc);
        crate::ruff_format::register(&mut rpc);
        // KODE-SYN-006: native .def formatting (pure parse surface, core converges in kode-parser, plan B).
        crate::def_format::register(&mut rpc);
        crate::event_coalesce::register(&mut rpc);
        crate::ruff_lint::register(&mut rpc);
        crate::syntax_gate::register(&mut rpc);
        crate::semantics_rpc::register(&mut rpc);
        // wire/encode|decode not registered: zero TS consumers, kode-mcp reuses wire_codec directly
        // library not exposed over RPC (avoids "capability migrated" confusion, RUST-MIGRATION-AUDIT-004).
        crate::def_md5::register(&mut rpc);
        crate::attribute_none::register(&mut rpc);
        crate::self_attribute_flow::register(&mut rpc);
        crate::return_annotations::register(&mut rpc);
        crate::local_return::register(&mut rpc);
        crate::user_type_contract::register(&mut rpc);
        crate::property_direction::register(&mut rpc);
        crate::rpc_arg_count::register(&mut rpc);
        crate::trap_lints::register(&mut rpc);
        crate::post_destroy::register(&mut rpc);
        crate::readonly_write::register(&mut rpc);
        crate::role_misuse::register(&mut rpc);
        crate::receiver_none::register(&mut rpc);
        crate::space_nav::register(&mut rpc);
        crate::workspace_discovery::register(&mut rpc);
        // RUST-069-W: root lifecycle single-registry assembly — shared caches registered via Rc as root-removal fan-out
        // sinks (registration order: mirror repo then hover engine); the receipt lists clear counts in this order.
        let store = Rc::new(RefCell::new(DocumentStore::new()));
        let hover = Rc::new(RefCell::new(HoverEngine::new()));
        let mut session = WorkspaceSession::new();
        session.register_sink(Rc::clone(&store) as Rc<RefCell<dyn RootInvalidationSink>>);
        session.register_sink(Rc::clone(&hover) as Rc<RefCell<dyn RootInvalidationSink>>);
        // RUST-070/071/073: index refresh queue holds engine handles (build at enqueue, truth at execution
        // time); RUST-082: didChange storms buffered in the queue. RESP-001b:
        // fallback disk reads go through a dedicated read thread (protocol thread never reads disk inline).
        let index_queue = crate::index_queue::IndexQueue::with_off_thread_reader(
            Rc::clone(&store),
            Rc::clone(&hover),
            std::sync::Arc::new(|path| std::fs::read_to_string(path)),
        );
        ServerState {
            initialized: false,
            shutdown_requested: false,
            exit_requested: false,
            restart_generation: 0,
            started_at: Instant::now(),
            store,
            session,
            hover,
            cancels: Arc::new(CancelRegistry::default()),
            rpc,
            // RUST-075-W: main injects health-surface accounting after assembling executor; direct construction None.
            pool_stats: None,
            warm: crate::warm_gate::WarmGate::new(),
            index: index_queue,
            diagnostics_pipelines: crate::diagnostic_layering::LayeredSchedulers::new(),
            diagnostics_dirty: BTreeMap::new(),
            rw_references: crate::rw_references::RwReferencesState::default(),
        }
    }
}

impl Default for ServerState {
    fn default() -> Self {
        Self::new()
    }
}

/// Outbound message: a response or a server notification.
#[derive(Debug, Clone)]
pub enum Outgoing {
    Response(Response),
    Notification(ServerNotification),
}

/// Dispatch one inbound message, yielding 0..n outbound messages.
pub fn handle_message(state: &mut ServerState, message: IncomingMessage) -> Vec<Outgoing> {
    handle_message_with_poll(state, message, &mut || false)
}

/// Dispatch with a `poll` hook: `poll` is called in sleep gaps of long requests, pumping newly arrived
/// stdio bytes and registering cancellation notices (returns true if $/cancelRequest was seen).
pub fn handle_message_with_poll(
    state: &mut ServerState,
    message: IncomingMessage,
    poll: &mut dyn FnMut() -> bool,
) -> Vec<Outgoing> {
    match message {
        IncomingMessage::Request(request) => handle_request(state, request, poll),
        IncomingMessage::Notification(notification) => handle_notification(state, notification),
    }
}

/// Check whether a decoded message is $/cancelRequest and, if so, take its target id.
pub fn cancel_target(value: &serde_json::Value) -> Option<RequestId> {
    if value.get("method").and_then(|m| m.as_str()) != Some("$/cancelRequest") {
        return None;
    }
    value
        .get("params")
        .and_then(|p| p.get("id"))
        .and_then(|id| serde_json::from_value::<RequestId>(id.clone()).ok())
}

fn handle_request(
    state: &mut ServerState,
    request: Request,
    poll: &mut dyn FnMut() -> bool,
) -> Vec<Outgoing> {
    let request_id = request.id.clone();
    let outgoings = handle_request_inner(state, request, poll);
    // Cancellation lifecycle wrap-up (P1-1): once the request has been answered (including -32002/-32601 error replies),
    // afterwards any $/cancelRequest with the same id is a late cancel; the tombstone ring sees it complete and drops it,
    // no longer permanently recording early arrivals (previously 1000 completed requests plus late cancels left 1000 records).
    state.cancels.note_finished(&request_id);
    outgoings
}

fn handle_request_inner(
    state: &mut ServerState,
    request: Request,
    poll: &mut dyn FnMut() -> bool,
) -> Vec<Outgoing> {
    // CORE-003: requests other than initialize/shutdown are rejected while uninitialized (-32002).
    if request.method != "initialize" && !state.initialized {
        return vec![Outgoing::Response(Response::error(
            Some(request.id),
            error_codes::SERVER_NOT_INITIALIZED,
            "server is not initialized",
        ))];
    }
    // Early-cancel ledger is consumed once uniformly on request arrival (prevents unbounded buildup; handlers no longer consume it individually,
    // avoiding ledger races). Cancellable methods use an early result to cancel immediately; other methods consume-and-discard this batch
    // (cancellation registration surface wired uniformly with the thread pool across the batch).
    let cancelled_early = state.cancels.consume_early(&request.id);
    match request.method.as_str() {
        "initialize" => vec![Outgoing::Response(handle_initialize(state, request))],
        "shutdown" => {
            state.shutdown_requested = true;
            vec![Outgoing::Response(Response::success(
                request.id,
                serde_json::Value::Null,
            ))]
        }
        "$/kode/health" => {
            vec![Outgoing::Response(Response::success(
                request.id,
                health_report(state),
            ))]
        }
        // IDXRECON-20: the version graph in the same shape as the TS `getVersionGraph` state
        // (both tracks build it through `roots_fingerprint::version_graph_fingerprint`).
        "$/kode/versionGraph" => vec![Outgoing::Response(Response::success(
            request.id,
            version_graph_report(state),
        ))],
        "$/kode/wait" => vec![Outgoing::Response(handle_wait(
            state,
            request,
            poll,
            cancelled_early,
        ))],
        "$/kode/rpc" => vec![Outgoing::Response(handle_rpc(state, request))],
        "textDocument/hover" => vec![Outgoing::Response(handle_hover(state, request))],
        "textDocument/completion" => {
            vec![Outgoing::Response(handle_completion(
                state,
                request,
                cancelled_early,
            ))]
        }
        "completionItem/resolve" => {
            vec![Outgoing::Response(handle_completion_resolve(
                state,
                request,
                cancelled_early,
            ))]
        }
        "textDocument/definition" => vec![Outgoing::Response(handle_definition(state, request))],
        "textDocument/diagnostic" => vec![Outgoing::Response(handle_diagnostic(state, request))],
        // RUST-139 batch 3: def section symbol surface (Properties/three-method section containers + direct declarations inside sections).
        "textDocument/documentSymbol" => {
            vec![Outgoing::Response(handle_document_symbol(state, request))]
        }
        // RUST-138 batch 3: corpus reference positions (attribute and call-site surfaces of Properties/method sections remain
        // TS entityMapping runtime surfaces; Rust surface = type/entity/interface reference positions).
        "textDocument/references" => vec![Outgoing::Response(handle_references(state, request))],
        // RUST-141 batch 2: def rename surface (symbol resolution/closure conflicts/edit recomputation; python
        // self-access rewrite surface belongs to TS entityMapping).
        "textDocument/prepareRename" => {
            vec![Outgoing::Response(handle_prepare_rename(state, request))]
        }
        "textDocument/rename" => vec![Outgoing::Response(handle_rename(state, request))],
        // RUST-143 batch 3: codeAction four-family assembly surface (decision core code_action_assembly;
        // diagnostic object construction/l10n titles/WorkspaceEdit assembly belong to the TS thin shell).
        "textDocument/codeAction" => vec![Outgoing::Response(handle_code_action(state, request))],
        "textDocument/signatureHelp" => {
            vec![Outgoing::Response(handle_signature_help(state, request))]
        }
        // RUST-139 batch 4: workspace/symbol def symbol prefix search surface (decision core
        // workspace_symbols.rs batch 2; todo/review docs record it as textDocument/workspaceSymbol).
        "workspace/symbol" => vec![Outgoing::Response(handle_workspace_symbol(state, request))],
        // RUST-069-W root lifecycle: added/removed roots go into the WorkspaceSession single registry
        // (removal fans out shared cache cleanup of mirrors/symbols/corpus candidates); roots list supports assembly reconciliation.
        "$/kode/workspace/rootAdded" => {
            vec![Outgoing::Response(
                crate::root_lifecycle::handle_root_added(state, request),
            )]
        }
        "$/kode/workspace/rootRemoved" => {
            vec![Outgoing::Response(
                crate::root_lifecycle::handle_root_removed(state, request),
            )]
        }
        "$/kode/workspace/roots" => {
            vec![Outgoing::Response(
                crate::root_lifecycle::handle_roots_list(state, request),
            )]
        }
        // RUST-074-W warm gate four faces: first-scan keyed state machine (begin/complete/cancel) +
        // warm-state observation. To touch the state machine inside &mut ServerState, use a top-level arm (root_lifecycle
        // same precedent), not via RpcRegistry (pool snapshot surface is stateless).
        "$/kode/index/beginBackgroundScan" => {
            vec![Outgoing::Response(
                crate::warm_gate::handle_begin_background_scan(state, request),
            )]
        }
        "$/kode/index/scanComplete" => {
            vec![Outgoing::Response(crate::warm_gate::handle_scan_complete(
                state, request,
            ))]
        }
        "$/kode/index/scanCancel" => {
            vec![Outgoing::Response(crate::warm_gate::handle_scan_cancel(
                state, request,
            ))]
        }
        "$/kode/index/warmState" => {
            vec![Outgoing::Response(crate::warm_gate::handle_warm_state(
                state, request,
            ))]
        }
        // RUST-133: index gap report (per-URI verdict + fill on demand; aggregate surface shares
        // source with the health indexGaps key). To touch ServerState (fill enqueue), use a top-level arm.
        "$/kode/indexGaps" => {
            vec![Outgoing::Response(handle_index_gaps(state, request))]
        }
        // RUST-RW-REFS-001: resident identifier-occurrence index (TS-fed sync +
        // bounded name lookup). Top-level arms because the state is resident on
        // ServerState; the pure `$/kode/rpc` registry has no state access.
        "$/kode/rwReferences/sync" => vec![Outgoing::Response(crate::rw_references::handle_sync(
            state, request,
        ))],
        "$/kode/rwReferences" => vec![Outgoing::Response(crate::rw_references::handle_query(
            state, request,
        ))],
        _ => vec![Outgoing::Response(Response::error(
            Some(request.id),
            error_codes::METHOD_NOT_FOUND,
            format!("method not found: {}", request.method),
        ))],
    }
}

/// `$/kode/rpc` generic command surface: params = `{ method, params }`, dispatched via the registry.
/// Unregistered method → -32601; handler Err → -32602 (input/internal error, TS fallback).
fn handle_rpc(state: &mut ServerState, request: Request) -> Response {
    let payload = request.params.unwrap_or(serde_json::Value::Null);
    let method = payload
        .get("method")
        .and_then(|m| m.as_str())
        .unwrap_or("")
        .to_string();
    let params = payload
        .get("params")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    match state.rpc.dispatch(&method, params) {
        Ok(value) => Response::success(request.id, value),
        Err(msg) => {
            let code = if msg.starts_with("method not found") {
                error_codes::METHOD_NOT_FOUND
            } else {
                error_codes::INVALID_PARAMS
            };
            Response::error(Some(request.id), code, msg)
        }
    }
}

/// CORE-002: initialize negotiation. Repeated initialize is idempotent (client may resend after restart).
fn handle_initialize(state: &mut ServerState, request: Request) -> Response {
    let params: InitializeParams = request
        .params
        .and_then(|p| serde_json::from_value(p).ok())
        .unwrap_or_default();
    state.restart_generation = params
        .initialization_options
        .as_ref()
        .and_then(|opts| opts.get("restartGeneration"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    // VFS-009: rootUri registered as the first resource root (registration order = explicit priority order).
    // RUST-069-W: registration goes through the WorkspaceSession sole allocator (repeated initialize is idempotent).
    if let Some(root_uri) = params.root_uri.as_deref() {
        if let Ok(root) = CanonicalUri::parse(root_uri) {
            state.session.add_root(root.as_path());
        }
    }
    // KBUG-ROOT: multiple workspace folders registered one by one (LSP workspaceFolders); attribution basis,
    // isolation of same-name entities across roots relies on this registration being complete.
    for folder in params.workspace_folders.into_iter().flatten() {
        if let Ok(root) = CanonicalUri::parse(&folder.uri) {
            state.session.add_root(root.as_path());
        }
    }
    state.initialized = true;
    let result = InitializeResult {
        capabilities: ServerCapabilities {
            text_document_sync: TextDocumentSyncOptions {
                open_close: true,
                change: 1,
            },
            hover_provider: true,
            // Phase2 first slice: textDocument/definition (corpus declaration landing-site surface).
            definition_provider: true,
            // RUST-139 batch 3: textDocument/documentSymbol (def section symbol surface).
            document_symbol_provider: true,
            // RUST-138 batch 3: textDocument/references (corpus declarations + reference positions).
            references_provider: true,
            // RUST-141 batch 2: textDocument/rename+prepareRename (def rename surface).
            rename_provider: true,
            // RUST-143 batch 3: textDocument/codeAction (four-family assembly surface).
            code_action_provider: true,
            signature_help_provider: true,
            // RUST-139 batch 4: workspace/symbol (def symbol prefix search surface).
            workspace_symbol_provider: true,
            // PR-011: completion trigger character `<` (def tag position).
            completion_provider: Some(kode_protocol::CompletionOptions {
                trigger_characters: vec!["<".to_string()],
                // RUST-135: completionItem/resolve deferred detail-fill surface.
                resolve_provider: true,
            }),
            // IDXRECON-20: `$/kode/versionGraph` answers in schema "idxrecon-20" (the TS
            // gate queries only an announcing server; both tracks share the shape).
            experimental: Some(serde_json::json!({
                "kode/versionGraph": { "schema": "idxrecon-20" }
            })),
        },
        server_info: ServerInfo {
            name: SERVER_NAME.to_string(),
            version: PROTOCOL_VERSION.to_string(),
        },
    };
    Response::success(
        request.id,
        serde_json::to_value(result).expect("serialize initialize"),
    )
}

/// Cancellable test/probe request: wait the given milliseconds; if cancelled by $/cancelRequest return -32800.
/// Call `poll` in sleep gaps to pump newly arrived input, ensuring cancel notices cross the blocking pump.
fn handle_wait(
    state: &mut ServerState,
    request: Request,
    poll: &mut dyn FnMut() -> bool,
    cancelled_early: bool,
) -> Response {
    let ms = request
        .params
        .as_ref()
        .and_then(|p| p.get("ms"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
        .min(WAIT_MAX_MS);
    let flag = state.cancels.register_cancellable(&request.id);
    let outcome = (|| {
        if cancelled_early || flag.load(Ordering::SeqCst) {
            return Err(());
        }
        // Chunked sleep + gap polling: cancellation propagation granularity 5ms.
        let step = Duration::from_millis(5);
        let mut waited = Duration::ZERO;
        while waited < Duration::from_millis(ms) {
            if flag.load(Ordering::SeqCst) {
                return Err(());
            }
            std::thread::sleep(step);
            waited += step;
            poll();
            if flag.load(Ordering::SeqCst) {
                return Err(());
            }
        }
        Ok(waited.as_millis() as u64)
    })();
    state.cancels.end_cancellable(&request.id);
    match outcome {
        Ok(waited_ms) => {
            Response::success(request.id, serde_json::json!({ "waitedMs": waited_ms }))
        }
        Err(()) => Response::error(
            Some(request.id),
            error_codes::REQUEST_CANCELLED,
            "request cancelled via $/cancelRequest",
        ),
    }
}

fn handle_notification(state: &mut ServerState, notification: Notification) -> Vec<Outgoing> {
    // Notifications before initialization are dropped (LSP spec).
    if !state.initialized && notification.method != "$/cancelRequest" {
        return Vec::new();
    }
    match notification.method.as_str() {
        "initialized" => Vec::new(),
        "exit" => {
            state.exit_requested = true;
            Vec::new()
        }
        "textDocument/didOpen" => {
            handle_did_open(state, notification.params);
            Vec::new()
        }
        "textDocument/didChange" => {
            handle_did_change(state, notification.params);
            Vec::new()
        }
        "textDocument/didClose" => {
            handle_did_close(state, notification.params);
            Vec::new()
        }
        "workspace/didDeleteFiles" => {
            handle_did_delete_files(state, notification.params);
            Vec::new()
        }
        "workspace/didRenameFiles" => {
            handle_did_rename_files(state, notification.params);
            Vec::new()
        }
        "$/cancelRequest" => {
            if let Some(id) = notification
                .params
                .as_ref()
                .and_then(|p| p.get("id"))
                .and_then(|v| serde_json::from_value::<RequestId>(v.clone()).ok())
            {
                state.cancels.request_cancel(&id);
            }
            Vec::new()
        }
        // Unknown notifications: silently dropped (LSP spec) for forward compatibility.
        _ => Vec::new(),
    }
}

/// RUST-070/071/073: request-entry refresh (freshen self key + bounded catch-up). Files the request needs
/// are served before execution (open-document small-scope interaction > local refresh, CORE-005); small corpora
/// are fully ready for a single request (synchronous semantics unchanged); large-corpus remainder is left to idle slices.
fn drain_index_for_request(state: &mut ServerState, key: &DocumentKey) {
    let identity = crate::index_queue::identity_of(key);
    // RUST-082: if the file is still inside the storm window, hand it over immediately (do not wait for expiry); the following
    // freshen can then execute it — open-document requests are fresh right away.
    state.index.take_buffered(&identity);
    state.index.freshen(&identity);
    state.index.pump_budgeted_until(
        crate::index_queue::REQUEST_DRAIN_BUDGET,
        std::time::Instant::now()
            + std::time::Duration::from_millis(crate::index_queue::REQUEST_DRAIN_BUDGET_MS),
    );
}

/// Wall-clock guard for search-surface catch-up: see [`crate::index_queue::GLOBAL_REQUEST_DRAIN_GUARD_SECS`]
/// (it lives with the other queue budgets, because the readiness face reports it as the window that
/// bounded a partial search answer).
use crate::index_queue::GLOBAL_REQUEST_DRAIN_GUARD_SECS;

/// Request-entry refresh without document context (RUST-139 batch 4: workspace/symbol): the search surface
/// carries no document key, nothing to freshen, so it can only catch up the ingest queue — otherwise while didOpen's ingest task
/// is still queued the corpus view is not ready and the search surface is always empty (unlike documentSymbol and peers refreshed by document key
/// on a different arm). Catch-up is a **pure count bound**: the search surface errs with an empty set, not a slow answer —
/// finishes, answering early makes users think the symbol is absent from the project (reproduced 2026-11-24:
/// under llvm-cov instrumentation load the 4ms wall bound necessarily stops early; CI workspace_symbol_dispatch
/// three cases always empty, locally uninstrumented always green = load family). Worst no-response interval is still bounded by count bound + per-task
/// capped parse duration (RESP-001b disk reads already offline); the document-key arm is untouched and still uses the 4ms wall bound.
/// Returns how many refresh tasks are still queued after the catch-up (the readiness input: a non-zero
/// remainder means the corpus this answer reads is still being refilled, so the answer is `partial`).
fn drain_index_for_global_request(state: &mut ServerState) -> u64 {
    state.index.pump_budgeted_until(
        crate::index_queue::REQUEST_DRAIN_BUDGET,
        std::time::Instant::now() + std::time::Duration::from_secs(GLOBAL_REQUEST_DRAIN_GUARD_SECS),
    );
    state.index.snapshot().queued
}

/// textDocument/hover (PR-010/LSP-003): the document must be open (open overlay takes priority,
/// VFS-003); unopened/unknown words always return a null result (allowed by LSP), no error, no blocking.
/// Response shape: contents.markdown (LSP compatible) + structured link surface pinned in kode-server-side
/// unit tests/parity golden (this slice does not leak extension fields).
fn handle_hover(state: &mut ServerState, request: Request) -> Response {
    let params: HoverParams = match request.params.and_then(|p| serde_json::from_value(p).ok()) {
        Some(params) => params,
        None => {
            return Response::error(
                Some(request.id),
                error_codes::INVALID_PARAMS,
                "invalid textDocument/hover params",
            )
        }
    };
    let Ok(uri) = CanonicalUri::parse(&params.text_document.uri) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let root = state.session.root_for(&uri);
    let key = DocumentKey::new(root, uri);
    drain_index_for_request(state, &key);
    let Some((_, buffer)) = state.store.borrow().open_buffer(&key) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let text = buffer.text().to_string();
    if let Some(hover) = crate::python_process::hover(
        key.uri.as_path(),
        &text,
        params.position.line,
        params.position.character,
    ) {
        return Response::success(request.id, hover);
    }
    let hover =
        state
            .hover
            .borrow()
            .hover(&key, &text, params.position.line, params.position.character);
    match hover {
        Some(response) => Response::success(
            request.id,
            serde_json::json!({
                "contents": {
                    "kind": "markdown",
                    "value": crate::hover::render_markdown(&response),
                }
            }),
        ),
        None => Response::success(request.id, serde_json::Value::Null),
    }
}

/// textDocument/completion (PR-011/LSP-005): the document must be open (open overlay takes priority,
/// VFS-003); unopened/undetermined context always returns a null result (allowed by LSP), no error, no blocking.
/// Cancellable query (CORE-007 same channel): early cancel notice or cancel flag set → -32800;
/// the computation itself is pure in-memory; cancel checks at entry only (no polling gaps opened for pure synchronous work).
/// Versioned: answers only use the overlay truth after DocumentStore's strict version transition
/// (VFS-003/004; stale-version changes are rejected, requests never see old text).
fn handle_completion(state: &mut ServerState, request: Request, cancelled_early: bool) -> Response {
    let params: CompletionParams = match request.params.and_then(|p| serde_json::from_value(p).ok())
    {
        Some(params) => params,
        None => {
            return Response::error(
                Some(request.id),
                error_codes::INVALID_PARAMS,
                "invalid textDocument/completion params",
            )
        }
    };
    let flag = state.cancels.register_cancellable(&request.id);
    let cancelled = cancelled_early || flag.load(Ordering::SeqCst);
    state.cancels.end_cancellable(&request.id);
    if cancelled {
        return Response::error(
            Some(request.id),
            error_codes::REQUEST_CANCELLED,
            "request cancelled via $/cancelRequest",
        );
    }
    let Ok(uri) = CanonicalUri::parse(&params.text_document.uri) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let root = state.session.root_for(&uri);
    let key = DocumentKey::new(root, uri);
    drain_index_for_request(state, &key);
    let Some((_, buffer)) = state.store.borrow().open_buffer(&key) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let text = buffer.text().to_string();
    let completion = state.hover.borrow().completion(
        &key,
        &text,
        params.position.line,
        params.position.character,
    );
    match completion {
        Some(response) => Response::success(request.id, to_lsp_items(&response, key.root)),
        None => Response::success(request.id, serde_json::Value::Null),
    }
}

/// completionItem/resolve (RUST-135 deferred detail fill): params = the client-echoed
/// CompletionItem (including the data round-trip payload embedded at completion time); recompute from the payload
/// document face (type/Flags/signature/facets/origin), zero IO — only touches the already-ingested corpus view.
/// undecidable payload/missing corpus/ambiguous attribution → return input unchanged (no empty document). Cancellable
/// (same entry-decision criteria as completion).
fn handle_completion_resolve(
    state: &mut ServerState,
    request: Request,
    cancelled_early: bool,
) -> Response {
    let item: serde_json::Value = match request.params.and_then(|p| serde_json::from_value(p).ok())
    {
        Some(item) => item,
        None => {
            return Response::error(
                Some(request.id),
                error_codes::INVALID_PARAMS,
                "invalid completionItem/resolve params",
            )
        }
    };
    let flag = state.cancels.register_cancellable(&request.id);
    let cancelled = cancelled_early || flag.load(Ordering::SeqCst);
    state.cancels.end_cancellable(&request.id);
    if cancelled {
        return Response::error(
            Some(request.id),
            error_codes::REQUEST_CANCELLED,
            "request cancelled via $/cancelRequest",
        );
    }
    Response::success(
        request.id,
        crate::completion::resolve_item(&state.hover.borrow(), &item),
    )
}

/// textDocument/definition (Phase2 first slice): the document must be open; unopened/unknown word/
/// no corpus landing site always returns a null result (allowed by LSP), no error, no blocking. Surface = corpus declaration
/// landing sites (docs/kode2/phase2-slice-a.md section face definition; Python/schema/stub landing sites
/// are out of this surface; Rust always null as the boundary).
fn handle_definition(state: &mut ServerState, request: Request) -> Response {
    let params: DefinitionParams = match request.params.and_then(|p| serde_json::from_value(p).ok())
    {
        Some(params) => params,
        None => {
            return Response::error(
                Some(request.id),
                error_codes::INVALID_PARAMS,
                "invalid textDocument/definition params",
            )
        }
    };
    let Ok(uri) = CanonicalUri::parse(&params.text_document.uri) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let root = state.session.root_for(&uri);
    let key = DocumentKey::new(root, uri);
    drain_index_for_request(state, &key);
    let Some((_, buffer)) = state.store.borrow().open_buffer(&key) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let text = buffer.text().to_string();
    let definition = state.hover.borrow().definition(
        &key,
        &text,
        params.position.line,
        params.position.character,
    );
    match definition {
        Some(location) => Response::success(
            request.id,
            serde_json::to_value(location).expect("serialize location"),
        ),
        None => Response::success(request.id, serde_json::Value::Null),
    }
}

/// textDocument/documentSymbol (RUST-139 batch 3): def section symbol surface — Properties/
/// three-method sections as container symbols, direct in-section declarations as child symbols (core in
/// [`crate::document_symbols::document_symbols`], structurally identical point by point with TS IDE-NAV-005).
/// The document must be open; unopened/unparseable root always returns null (allowed by LSP), no error, no blocking.
/// Honest boundary: this surface emits only the section symbol tree; the cross-process breadcrumb synthetic root (cross-file peer jump) is TS
/// provider projection-layer responsibility, not on this surface (Rust never includes the synthetic root).
fn handle_document_symbol(state: &mut ServerState, request: Request) -> Response {
    let params: DocumentSymbolParams =
        match request.params.and_then(|p| serde_json::from_value(p).ok()) {
            Some(params) => params,
            None => {
                return Response::error(
                    Some(request.id),
                    error_codes::INVALID_PARAMS,
                    "invalid textDocument/documentSymbol params",
                )
            }
        };
    let Ok(uri) = CanonicalUri::parse(&params.text_document.uri) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let root = state.session.root_for(&uri);
    let key = DocumentKey::new(root, uri);
    drain_index_for_request(state, &key);
    let Some((_, buffer)) = state.store.borrow().open_buffer(&key) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let text = buffer.text().to_string();
    match crate::document_symbols::document_symbols(&text) {
        Some(symbols) => Response::success(
            request.id,
            serde_json::to_value(symbols).expect("serialize document symbols"),
        ),
        None => Response::success(request.id, serde_json::Value::Null),
    }
}

/// textDocument/references (RUST-138 batch 3 wiring; batch 4 switches to the semantic filter surface):
/// corpus reference surface — for def documents, declaration positions of three target kinds: custom types/entity Parent/interface names
/// (prepended only if includeDeclaration) + corpus-wide site positions; for types.xml documents, emit that type name in
/// corpus-wide .def/<Type>/<Arg>/<of> values and reference positions inside types.xml (this surface has no declaration positions,
/// includeDeclaration has no effect, same as TS provideTypesXmlReferences).
/// The document must be open; unopened/unknown symbol/empty result always returns null (allowed by LSP), no error.
/// Honest boundary: this surface emits only corpus-surface references. Attribute self access in Properties/method sections and
/// Python call-site surfaces are handled by the entityMapping runtime index (TS); for Python documents this surface always
/// null. The site surface goes through semantic_reference_locations (batch 2 classifier filter): cross-root
/// same-name different-declaration (Shadow) and unresolvable site domains (Dangling) are excluded — on 2026-11-21 the user
/// decided "switch to Rust first, tests will find issues": false kills are fixed as found, no longer backfilled by TS fallback
/// same-name syntax sites (consumer at the authoritative branch of references.ts).
fn handle_references(state: &mut ServerState, request: Request) -> Response {
    let params: ReferenceParams = match request.params.and_then(|p| serde_json::from_value(p).ok())
    {
        Some(params) => params,
        None => {
            return Response::error(
                Some(request.id),
                error_codes::INVALID_PARAMS,
                "invalid textDocument/references params",
            )
        }
    };
    let Ok(uri) = CanonicalUri::parse(&params.text_document.uri) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let root = state.session.root_for(&uri);
    let key = DocumentKey::new(root, uri);
    drain_index_for_request(state, &key);
    let Some((_, buffer)) = state.store.borrow().open_buffer(&key) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let text = buffer.text().to_string();
    let locations = state.hover.borrow().semantic_reference_locations(
        &key,
        &text,
        params.position.line,
        params.position.character,
        params.context.include_declaration,
    );
    match locations {
        Some(locations) => Response::success(
            request.id,
            serde_json::to_value(locations).expect("serialize reference locations"),
        ),
        None => Response::success(request.id, serde_json::Value::Null),
    }
}

/// Request document text (uri parse → root attribution → index drain pump → open buffer; unopened None).
/// Common shape of the synchronous precondition chain shared by the two rename arms and documentSymbol/references.
fn request_document_text(
    state: &mut ServerState,
    uri_string: &str,
) -> Option<(DocumentKey, String)> {
    let uri = CanonicalUri::parse(uri_string).ok()?;
    let root = state.session.root_for(&uri);
    let key = DocumentKey::new(root, uri);
    drain_index_for_request(state, &key);
    let (_, buffer) = state.store.borrow().open_buffer(&key)?;
    Some((key, buffer.text().to_string()))
}

/// textDocument/prepareRename (RUST-141 batch 2): renameable symbol resolution surface — def
/// a cursor on an attribute/method name yields the candidate-name range and placeholder name (core
/// [`crate::def_rename::resolve_rename_symbol_at_offset`], structurally identical to TS defRenamer).
/// The document must be open; unopened or cursor not on a renameable symbol returns null (allowed by LSP).
fn handle_prepare_rename(state: &mut ServerState, request: Request) -> Response {
    let params: PrepareRenameParams =
        match request.params.and_then(|p| serde_json::from_value(p).ok()) {
            Some(params) => params,
            None => {
                return Response::error(
                    Some(request.id),
                    error_codes::INVALID_PARAMS,
                    "invalid textDocument/prepareRename params",
                )
            }
        };
    let Some((_, text)) = request_document_text(state, &params.text_document.uri) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let units: Vec<u16> = text.encode_utf16().collect();
    let offset = crate::def_rename::utf16_position_to_offset(
        &units,
        params.position.line as usize,
        params.position.character as usize,
    );
    let Some(symbol) = crate::def_rename::resolve_rename_symbol_at_offset(&text, offset) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let (start_line, start_character) =
        crate::def_rename::utf16_offset_to_position(&units, symbol.word_start);
    let (end_line, end_character) =
        crate::def_rename::utf16_offset_to_position(&units, symbol.word_end);
    Response::success(
        request.id,
        serde_json::json!({
            "range": {
                "start": {"line": start_line, "character": start_character},
                "end": {"line": end_line, "character": end_character}
            },
            "placeholder": symbol.name,
        }),
    )
}

/// textDocument/rename (RUST-141 batch 2): def rename edit recomputation surface — symbol resolution +
/// same-file conflict pre-check (NAV-008) + ancestor/descendant closure name pre-check (AUD-061) + target and descendants
/// def full edits (AUD-046 closure semantics). Response = `{conflict, closureConflict,
/// fileEdits}` three keys (conflict bits do not block the response; the caller decides the error text; fileEdits is non-empty only when
/// both conflicts are empty; edit positions are LSP (line,character) ranges, each line converted against the file's own
/// text). python self access/receiver call rewrite surfaces belong to TS entityMapping,
/// not this surface.
/// Honest boundary: closure pre-checks and descendant discovery walk the on-disk corpus (`find_entity_defs_root_from_file`
/// walks up through entities.xml + recursively lists defs; existing decision-core behavior); cross-file text checks server-side
/// synced documents first (open buffer priority, same semantics as TS readSharedFileSnapshot) before reading from disk.
fn handle_rename(state: &mut ServerState, request: Request) -> Response {
    let params: RenameParams = match request.params.and_then(|p| serde_json::from_value(p).ok()) {
        Some(params) => params,
        None => {
            return Response::error(
                Some(request.id),
                error_codes::INVALID_PARAMS,
                "invalid textDocument/rename params",
            )
        }
    };
    let Some((key, text)) = request_document_text(state, &params.text_document.uri) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    // def_rename walks the filesystem (entity_defs roots / descendant DEFs),
    // so pass the platform-native path rather than VFS's canonical identity
    // spelling (`/C:/...` on Windows).
    let path = key.uri.to_native_path();
    let units: Vec<u16> = text.encode_utf16().collect();
    let offset = crate::def_rename::utf16_position_to_offset(
        &units,
        params.position.line as usize,
        params.position.character as usize,
    );
    let Some(symbol) = crate::def_rename::resolve_rename_symbol_at_offset(&text, offset) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let conflict = crate::def_rename::find_def_rename_conflict(&text, &symbol, &params.new_name);
    // Cross-file reads: synced documents (open buffer) take priority, else disk read (same as TS
    // readSharedFileSnapshot semantics). DocumentStore has no buffer for the path = not
    // mirrored or already closed; the disk read is the snapshot truth.
    let cross_file = |file: &std::path::Path| -> Option<String> {
        let file_path = file.to_string_lossy();
        // std::fs::canonicalize on Windows commonly returns the extended path
        // form `\\?\C:\...`; VFS document identities intentionally use the
        // ordinary drive form, so remove the transport prefix before lookup.
        let identity_path = file_path.strip_prefix(r"\\?\").unwrap_or(&file_path);
        let uri = kode_vfs::CanonicalUri::from_path(identity_path);
        let root = state.session.root_for(&uri);
        let key = DocumentKey::new(root, uri);
        if let Some((_, buffer)) = state.store.borrow().open_buffer(&key) {
            return Some(buffer.text().to_string());
        }
        std::fs::read_to_string(file).ok()
    };
    let closure_conflict = crate::def_rename::find_def_rename_conflict_in_closure(
        std::path::Path::new(&path),
        &text,
        &symbol,
        &params.new_name,
        &cross_file,
    );
    let mut file_edits = Vec::new();
    if conflict.is_none() && closure_conflict.is_none() {
        for edit in crate::def_rename::compute_def_rename_edits(
            std::path::Path::new(&path),
            &text,
            &symbol,
            &params.new_name,
            &cross_file,
        ) {
            let file_units: Vec<u16> = edit.text.encode_utf16().collect();
            let ranges: Vec<serde_json::Value> = edit
                .edits
                .iter()
                .map(|range| {
                    let (start_line, start_character) =
                        crate::def_rename::utf16_offset_to_position(&file_units, range.start);
                    let (end_line, end_character) =
                        crate::def_rename::utf16_offset_to_position(&file_units, range.end);
                    serde_json::json!({
                        "start": {"line": start_line, "character": start_character},
                        "end": {"line": end_line, "character": end_character},
                    })
                })
                .collect();
            file_edits.push(serde_json::json!({
                "filePath": edit.file_path.to_string_lossy(),
                "edits": ranges,
            }));
        }
    }
    Response::success(
        request.id,
        serde_json::json!({
            "conflict": conflict.map(|c| serde_json::to_value(c).expect("serialize conflict")),
            "closureConflict": closure_conflict
                .map(|c| serde_json::to_value(c).expect("serialize conflict")),
            "fileEdits": file_edits,
        }),
    )
}

/// textDocument/codeAction (RUST-143 batch 3): four-family assembly decision surface — fix parameter types/
/// create missing definition/conflict location (receiver-none guard double action + FIXED_DICT whole reassignment).
/// Decision core [`crate::code_action_assembly`] used directly as a pure library; `family` dispatches single-family assembly,
/// producing an ActionFace descriptor array. Honest boundary: the registered near-spelling universe is supplied by TS
/// getKnownTypeContext as input; the parity family target python snapshot is read in as input by TS
/// readSharedFileSnapshot with open-buffer priority; vscode.Diagnostic/WorkspaceEdit
/// object construction and l10n titles (titleParams interpolated per family) belong to the TS thin shell, not this surface.
/// The document must be open (unopened returns null); unknown family returns -32602 (honest rejection of enum inputs,
/// no silent empty array).
fn handle_code_action(state: &mut ServerState, request: Request) -> Response {
    let params: CodeActionParams = match request.params.and_then(|p| serde_json::from_value(p).ok())
    {
        Some(params) => params,
        None => {
            return Response::error(
                Some(request.id),
                error_codes::INVALID_PARAMS,
                "invalid textDocument/codeAction params",
            )
        }
    };
    let Some((key, text)) = request_document_text(state, &params.text_document.uri) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let doc_file = key.uri.as_path().to_string();
    let to_gate_range = |range: &kode_protocol::Range| crate::code_action_assembly::GateRange {
        start_line: range.start.line as usize,
        start_char: range.start.character as usize,
        end_line: range.end.line as usize,
        end_char: range.end.character as usize,
    };
    let diagnostics: Vec<CodeActionDiagnostic> = params.diagnostics;
    let gate_diagnostics: Vec<crate::code_action_assembly::DiagnosticGateFace> = diagnostics
        .iter()
        .map(
            |diagnostic| crate::code_action_assembly::DiagnosticGateFace {
                code: diagnostic.code.clone(),
                range: to_gate_range(&diagnostic.range),
                related_file: diagnostic.related_file.clone(),
                related_message: diagnostic.related_message.clone(),
            },
        )
        .collect();
    let request_range = crate::code_action_assembly::RequestRangeFace {
        start_line: params.range.start.line as usize,
        start_char: params.range.start.character as usize,
        end_line: params.range.end.line as usize,
        end_char: params.range.end.character as usize,
    };
    let registered: Vec<&str> = params.registered.iter().map(String::as_str).collect();
    let actions = match params.family.as_str() {
        "typeReplacement" => crate::code_action_assembly::assemble_type_replacement_actions(
            &text,
            &doc_file,
            &registered,
            &gate_diagnostics,
            &request_range,
        ),
        "parityMethod" => crate::code_action_assembly::assemble_parity_method_actions(
            &text,
            &doc_file,
            params.snapshot_text.as_deref(),
            &gate_diagnostics,
            &request_range,
        ),
        "receiverNone" => crate::code_action_assembly::assemble_receiver_none_actions(
            &text,
            &doc_file,
            &gate_diagnostics,
            &request_range,
        ),
        "fixedDict" => crate::code_action_assembly::assemble_fixed_dict_actions(
            &text,
            &doc_file,
            &gate_diagnostics,
            &request_range,
        ),
        _ => {
            return Response::error(
                Some(request.id),
                error_codes::INVALID_PARAMS,
                "unknown codeAction family",
            )
        }
    };
    let faces: Vec<serde_json::Value> = actions
        .iter()
        .map(|action| serde_json::to_value(action).expect("serialize action face"))
        .collect();
    Response::success(request.id, serde_json::Value::Array(faces))
}

/// textDocument/signatureHelp (RUST-140 batch 3): python call-site lexing (python_call_at,
/// isomorphic to TS getPythonCallAtPosition) → domain-local inheritance-chain closure signature decision (signature_help
/// decision core; scoring/segment gates/fallback/skeleton assembly all in Rust) → SignatureHelpFace + active parameter
/// highlight (clamped). The document must be open (unopened returns null); cursor not on a call site / no parseable signature →
/// null (allowed by LSP). Honest boundary: the entity registry runtime chain (EntityMappingManager) does not cross
/// this surface; signature source is the corpus def view; vscode SignatureHelp/ParameterInformation
/// object construction and MarkdownString wrapping belong to the TS thin shell.
fn handle_signature_help(state: &mut ServerState, request: Request) -> Response {
    let params: SignatureHelpParams =
        match request.params.and_then(|p| serde_json::from_value(p).ok()) {
            Some(params) => params,
            None => {
                return Response::error(
                    Some(request.id),
                    error_codes::INVALID_PARAMS,
                    "invalid textDocument/signatureHelp params",
                );
            }
        };
    let Some((key, text)) = request_document_text(state, &params.text_document.uri) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let Some(line) = text.split('\n').nth(params.position.line as usize) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let Some(call) = crate::python_call_at::get_python_call_at_position(
        line,
        params.position.character as usize,
    ) else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let doc_file = key.uri.as_path().to_string();
    let face = state
        .hover
        .borrow()
        .signature_help(&doc_file, &call.method_name, call.section);
    let Some(face) = face else {
        return Response::success(request.id, serde_json::Value::Null);
    };
    let active_parameter =
        crate::signature_help::clamp_active_parameter(call.active_argument, face.parameters.len());
    Response::success(
        request.id,
        serde_json::json!({
            "signature": face,
            "activeParameter": active_parameter
        }),
    )
}

/// workspace/symbol (RUST-139 batch 4 wiring; LSP spec method name, todo/review docs
/// call it textDocument/workspaceSymbol): Ctrl+T def symbol prefix search surface. Decision core =
/// workspace_symbols.rs batch 2 (corpus entity-class def root set + effective fold
/// closure + independent component-slot face, sorted by rootName→symbolName→line three keys); this arm adds zero decision input.
/// Response `{symbols:[WorkspaceSymbolHit...], readiness:{state,missing,reason,authoritative,budget}}`;
/// empty prefix = full set; no hits return an empty set, not null (same criteria as documentSymbol's
/// "empty set = parseable, no symbol sections" distinction).
///
/// IDXRECON-17 (P1): the readiness face is the honesty half of the answer. The catch-up above is bounded,
/// so on a large corpus (or during a didOpen storm) the queue still holds work when this answers -- an
/// empty `symbols` then means "not found *yet*", never "not in the project" (IDE-IDX-018). The face says
/// so: `state:"partial"`, `missing:["python-index"]`, `authoritative:false`, plus the count bound and the
/// anti-hang guard that actually bounded it. The symbols array itself stays best-effort -- a partial
/// answer is still the honest best answer available right now, and consumers that know how to re-query
/// (the TS thin shell falls back to its own resident index) can act on the face.
fn handle_workspace_symbol(state: &mut ServerState, request: Request) -> Response {
    let params: WorkspaceSymbolParams =
        match request.params.and_then(|p| serde_json::from_value(p).ok()) {
            Some(params) => params,
            None => {
                return Response::error(
                    Some(request.id),
                    error_codes::INVALID_PARAMS,
                    "invalid workspace/symbol params",
                );
            }
        };
    // The search surface has no document key; just catch up backlog ingest (see drain_index_for_global_request).
    let leftover = drain_index_for_global_request(state);
    let hits = state
        .hover
        .borrow()
        .workspace_symbols_by_prefix(&params.query);
    let readiness = crate::index_queue::global_request_readiness(leftover);
    Response::success(
        request.id,
        serde_json::json!({ "symbols": hits, "readiness": readiness }),
    )
}

/// RUST-142/RESP-001: diagnostic flush slice budget — at most this many dirty documents **and** never past the wall-clock bound.
/// Dual bound of the same origin as the index `pump_budgeted_until`: lint parsing is non-preemptible, so the count bound cannot restrain
/// response time (draining a 30×200KB dirty set in one go = seconds of main-loop blocking, health rounds queued up),
/// so the slice width matches the index slice (16ms).
pub const DIAGNOSTIC_FLUSH_BUDGET_MS: u64 = 16;
/// Upper bound on documents per diagnostic slice (second guard beside the wall-clock bound: tiny-document batching).
pub const DIAGNOSTIC_FLUSH_MAX_DOCS: usize = 8;

/// RUST-142: diagnostic pipeline flush — drains dirty documents, computes/throttles through the four-layer scheduling core and emits
/// `$/kode/publishDiagnostics` notifications. Called on main-loop idle ticks; returns the notifications pending
/// write-out (write_outgoing lands on stdout). Empty dirty set passes through at zero cost.
///
/// RESP-001: diagnostic lint, like ingest, is a non-preemptible single task — sliced by the
/// `DIAGNOSTIC_FLUSH_MAX_DOCS` + `deadline` dual bound; remainder beyond bounds returns to the dirty set as-is,
/// caught up by later idle ticks (floods are caught up in quiet periods). The slice-start `deadline` is always in the future,
/// so each slice handles at least the first item: CORE-006 never postpones forever.
///
/// Emission surface = the layer-core sink's "latest record per (layer, uri) requested this flush" (after generation
/// changes old items are not misreported, batch 1 semantics; cross-flush stale records are skipped as "not requested this flush",
/// no replay). Findings themselves are kept by the caller ((uri, layer) → Vec<Finding>),
/// the scheduler keeps only the bookkeeping index (TaskSpec.items are bucket offsets; computation stays in the caller).
/// C-19 (def↔Python consistency) inputs are sampled fresh on the TS side; this surface runs on default parity inputs
/// (zero output) — honest boundary: C-19 still goes through the TS pull leg; this surface does not re-emit.
pub fn flush_diagnostics_pipeline(state: &mut ServerState, deadline: Instant) -> Vec<Outgoing> {
    use crate::diagnostic_pipeline::{DiagnosticLayer, PublishRecord, TaskSpec};
    use crate::lint::{
        analyze_create_params_calls, analyze_def_with_python, Finding, InheritedNames,
        PythonParityInput,
    };

    let dirty: Vec<(String, i64)> = state
        .diagnostics_dirty
        .iter()
        .map(|(uri, version)| (uri.clone(), *version))
        .collect();
    state.diagnostics_dirty.clear();
    if dirty.is_empty() {
        return Vec::new();
    }
    // Known-type corpus (engine entities + types.xml/alias.xml customs; the known set of the unknown-type-
    // reference rule, same basis as the golden dump).
    let type_ctx = state.hover.borrow().type_context();
    let known: Vec<&str> = type_ctx
        .entity_types
        .iter()
        .chain(type_ctx.custom_types.iter())
        .map(|s| s.as_str())
        .collect();
    let mut resolved: BTreeMap<(String, DiagnosticLayer), Vec<Finding>> = BTreeMap::new();
    let mut requested: BTreeSet<(String, DiagnosticLayer)> = BTreeSet::new();
    for (index, (uri_string, version)) in dirty.iter().enumerate() {
        if index >= DIAGNOSTIC_FLUSH_MAX_DOCS || Instant::now() >= deadline {
            // Remainder beyond bounds returns to the dirty set (version unchanged), caught up by later idle ticks.
            for (rest_uri, rest_version) in dirty[index..].iter() {
                state
                    .diagnostics_dirty
                    .insert(rest_uri.clone(), *rest_version);
            }
            break;
        }
        let Ok(uri) = CanonicalUri::parse(uri_string) else {
            continue;
        };
        let root = state.session.root_for(&uri);
        let key = DocumentKey::new(root, uri);
        let Some((_, buffer)) = state.store.borrow().open_buffer(&key) else {
            continue;
        };
        let text = buffer.text().to_string();
        // Document-kind dispatch: .def documents run the def lint; .py
        // documents run the CREATE-05 creation-API params face (the params
        // dict of the creation-API family lands in the engine-internal
        // createNamespace). Everything else: rootless XML -> empty face,
        // same discipline as before the dispatch existed.
        let findings = if key.uri.as_path().ends_with(".py") {
            // Field catalog from the hover corpus (same root as the .py
            // document). Entities absent from the corpus stay silent inside
            // check_params (IndexMissing; never "def does not declare").
            let hover = state.hover.borrow();
            let catalog = |entity: &str| {
                hover
                    .def_by_name
                    .get(&(root, entity.to_string()))
                    .and_then(|paths| paths.iter().find_map(|path| hover.def_file(path)))
                    .map(|def| {
                        crate::lint::create_params_calls::EntityFieldSet::from_def(&def.properties)
                    })
            };
            analyze_create_params_calls(&text, &catalog)
        } else {
            let Ok(findings) = analyze_def_with_python(
                &text,
                &InheritedNames::default(),
                &known,
                PythonParityInput::default(),
            ) else {
                continue;
            };
            findings
        };
        let routed = crate::diagnostic_layering::route_findings(findings);
        for layer in DiagnosticLayer::ALL {
            let bucket = routed.bucket(layer);
            if bucket.is_empty() {
                continue;
            }
            resolved.insert((uri_string.clone(), layer), bucket.clone());
            requested.insert((uri_string.clone(), layer));
            let items: Vec<u32> = (0..bucket.len() as u32).collect();
            state.diagnostics_pipelines.core(layer).request(
                uri_string,
                Some(*version),
                TaskSpec {
                    items,
                    async_id: None,
                    side_effects: Vec::new(),
                },
            );
        }
    }
    // Merge → latest record per (layer, uri) (layer-name byte order + in-layer request order, last entry wins).
    let mut latest: BTreeMap<(String, String), Vec<u32>> = BTreeMap::new();
    for record in state.diagnostics_pipelines.merged_publish() {
        if let PublishRecord::Publish { layer, uri, items } = record {
            latest.insert((layer.as_str().to_string(), uri.clone()), items.clone());
        }
    }
    let mut out = Vec::new();
    for ((layer_name, uri), items) in latest {
        let layer = DiagnosticLayer::parse(&layer_name).expect("layer name");
        if !requested.contains(&(uri.clone(), layer)) {
            // This flush did not request that (layer, uri): a cross-flush stale record, not replayed.
            continue;
        }
        let mut findings: Vec<Finding> = Vec::new();
        for index in items {
            if let Some(finding) = resolved
                .get(&(uri.clone(), layer))
                .and_then(|bucket| bucket.get(index as usize))
            {
                findings.push(finding.clone());
            }
        }
        let version = dirty.iter().find(|(u, _)| *u == uri).map(|(_, v)| *v);
        out.push(Outgoing::Notification(ServerNotification::new(
            "$/kode/publishDiagnostics",
            Some(serde_json::json!({
                "uri": uri,
                "version": version,
                "layer": layer_name,
                "findings": findings,
            })),
        )));
    }
    out
}

/// textDocument/diagnostic (Phase2 first slice, LSP pull diagnostics full report shape):
/// `{kind:"full", items:[DiagnosticFace...]}`. The document must be open; unopened returns
/// empty items (no error, no blocking). Surface = the corpus subset of TS validateDocument.
fn handle_diagnostic(state: &mut ServerState, request: Request) -> Response {
    let params: DocumentDiagnosticParams =
        match request.params.and_then(|p| serde_json::from_value(p).ok()) {
            Some(params) => params,
            None => {
                return Response::error(
                    Some(request.id),
                    error_codes::INVALID_PARAMS,
                    "invalid textDocument/diagnostic params",
                )
            }
        };
    let Ok(uri) = CanonicalUri::parse(&params.text_document.uri) else {
        return Response::success(
            request.id,
            serde_json::json!({ "kind": "full", "items": [] }),
        );
    };
    let root = state.session.root_for(&uri);
    let key = DocumentKey::new(root, uri);
    drain_index_for_request(state, &key);
    let Some((_, buffer)) = state.store.borrow().open_buffer(&key) else {
        return Response::success(
            request.id,
            serde_json::json!({ "kind": "full", "items": [] }),
        );
    };
    let text = buffer.text().to_string();
    let items: Vec<DiagnosticFace> =
        state
            .hover
            .borrow()
            .diagnostics(root, key.uri.as_path(), &text);
    Response::success(
        request.id,
        serde_json::json!({ "kind": "full", "items": items }),
    )
}

/// didOpen → kode-vfs overlay (VFS-003). Root attribution by longest prefix over the roots
/// registered at initialize (VFS-009); stale-version replays are rejected and silently ignored (defensive).
fn handle_did_open(state: &mut ServerState, params: Option<serde_json::Value>) {
    let Ok(params) = serde_json::from_value::<DidOpenParams>(params.unwrap_or_default()) else {
        return;
    };
    let Ok(uri) = CanonicalUri::parse(&params.text_document.uri) else {
        return;
    };
    let root = state.session.root_for(&uri);
    let key = DocumentKey::new(root, uri.clone());
    if state
        .store
        .borrow_mut()
        .open(
            key.clone(),
            params.text_document.version,
            params.text_document.text.clone(),
        )
        .is_ok()
    {
        // hover corpus ingest enters the index refresh queue (RUST-070/071/073: DEPENDENCY_
        // UPDATE keyed dedup) — no more inline parsing; mirror floods no longer crush interactive frames; the request
        // entry freshens its own key so open documents are instantly fresh. Version = open version (same-version resends
        // merge while queued). open bypasses the storm window (immediate interactive need).
        let version = u64::try_from(params.text_document.version).unwrap_or(0);
        // RUST-125: opening touches the parse cache (eviction reprieve; "currently open file wins").
        state.index.note_buffer_open(&key);
        state.index.request_open(&key, version);
        // RUST-142: opening immediately marks diagnostics dirty (the main-loop flush computes and emits that version's diagnostics;
        // independent of the index storm buffer; layer-core throttling face). uri keeps the client's original string (notification echo stays reconcilable).
        state.diagnostics_dirty.insert(
            params.text_document.uri.clone(),
            params.text_document.version,
        );
    }
}

/// didChange → kode-vfs version transition (VFS-003):
/// every full-sync change has no range; incremental changes carry a range through VFS-004 exact coordinates;
/// changes for unopened documents or without a version bump are always ignored (no stale overwrite, ARCH-005).
fn handle_did_change(state: &mut ServerState, params: Option<serde_json::Value>) {
    let Ok(params) = serde_json::from_value::<DidChangeParams>(params.unwrap_or_default()) else {
        return;
    };
    let Ok(uri) = CanonicalUri::parse(&params.text_document.uri) else {
        return;
    };
    let root = state.session.root_for(&uri);
    let key = DocumentKey::new(root, uri);
    let changes: Vec<TextChange> = params
        .content_changes
        .into_iter()
        .map(|change: ContentChangeEvent| TextChange {
            range: change.range.map(|range| kode_vfs::Range {
                start: kode_vfs::Position {
                    line: range.start.line,
                    character: range.start.character,
                },
                end: kode_vfs::Position {
                    line: range.end.line,
                    character: range.end.character,
                },
            }),
            text: change.text,
        })
        .collect();
    let _ = state
        .store
        .borrow_mut()
        .change(&key, params.text_document.version, changes);
    // hover corpus ingest enters the storm buffer (RUST-082: time-window merging, bounded max latency
    // — continuous typing yields at most one batch per window; CORE-008 keyed yielding still backstops). Window expiry hands off to the
    // scheduling queue via the main loop's flush_due; the request entry hands that file over immediately (take_buffered)
    // so open-document requests are instantly fresh.
    let version = u64::try_from(params.text_document.version).unwrap_or(0);
    state.index.record_change(&key, version);
    // RUST-142: a successful version transition immediately marks diagnostics dirty (independent of the index storm buffer; layer-core throttling is
    // driven by the main-loop flush; a version change recomputes and republishes; same-version skip semantics live inside the layer core).
    state.diagnostics_dirty.insert(
        params.text_document.uri.clone(),
        params.text_document.version,
    );
}

/// didClose → remove the overlay; the document falls back to disk truth (VFS-003 close transition).
fn handle_did_close(state: &mut ServerState, params: Option<serde_json::Value>) {
    let Ok(params) = serde_json::from_value::<DidCloseParams>(params.unwrap_or_default()) else {
        return;
    };
    let Ok(uri) = CanonicalUri::parse(&params.text_document.uri) else {
        return;
    };
    let root = state.session.root_for(&uri);
    let key = DocumentKey::new(root, uri);
    state.store.borrow_mut().close(&key);
    // VFS-012 downstream cleanup (revised): close ≠ delete. Refresh enqueue (RUST-070/071/073):
    // execution-time truth = still on disk, reads back from disk to rebuild the corpus view (symbols/defs/types keep feeding
    // completion and hover); only a failed disk read (deleted/unreadable) truly evicts — previously the chain also included
    // hover.remove, so on-disk types vanished and consumer-file completion silently emptied. version=None
    // keys differently from open/edit's Some(version): after close it must yield and re-enqueue, never merge
    // (close bypasses the storm window: state transition).
    state.index.request_close(&key);
    // RUST-142: close drops the dirty mark + four-layer release (layer-core releasedDropped accounting; late
    // async paths publish with their own version / close-generation guard prevents misreporting — batch 1 semantics inherited).
    state.diagnostics_dirty.remove(&params.text_document.uri);
    for layer in crate::diagnostic_pipeline::DiagnosticLayer::ALL {
        state
            .diagnostics_pipelines
            .core(layer)
            .release_document(&params.text_document.uri);
    }
}

/// RUST-131-W: workspace/didDeleteFiles (production file events) — full-chain revocation of the old URI:
/// the queue drops that identity's pending refreshes and storm-buffer events (late old-task revival ban) +
/// store overlay/disk-cache eviction (VFS-012) + hover symbol/corpus/def candidate/parse
/// registry chain teardown (symbols, reverse deps, parse cache closed by one remove chain). Out-of-root paths
/// and unparseable URIs are honestly skipped (shared-cache identities never leave their registered roots). Diagnostics stay
/// pull-shaped: textDocument/diagnostic returns empty items for evicted keys (existing shape).
/// References and generated-source maps have no separate storage face on this track — references are revoked with the key via the parse
/// registry; generated-source maps are not wired (honest boundary, see the acceptance doc).
fn handle_did_delete_files(state: &mut ServerState, params: Option<serde_json::Value>) {
    let Ok(params) = serde_json::from_value::<DeleteFilesParams>(params.unwrap_or_default()) else {
        return;
    };
    for DeletedFile { uri } in &params.files {
        evict_uri(state, uri);
    }
}

/// RUST-131-W: workspace/didRenameFiles — full-chain revocation of the old URI (same chain as delete);
/// the new URI replays execution-time truth via request_close (overlay first, falling back to disk; failed read
/// = eviction): if didOpen(new) arrives first the overlay's unsaved revision wins; if it arrives later its own
/// enqueue acts as the fallback; unopened means re-reading the new file from disk; cross-root moves re-attribute old and new to their own roots.
fn handle_did_rename_files(state: &mut ServerState, params: Option<serde_json::Value>) {
    let Ok(params) = serde_json::from_value::<RenameFilesParams>(params.unwrap_or_default()) else {
        return;
    };
    for RenamedFile { old_uri, new_uri } in &params.files {
        evict_uri(state, old_uri);
        if let Ok(new) = CanonicalUri::parse(new_uri) {
            if let Some(new_key) = state.session.key_for(&new) {
                state.index.request_close(&new_key);
            }
        }
    }
}

/// Full-chain revocation for one URI (delete trunk, rename old side shares it): unparseable/out-of-root honestly skipped;
/// on hit: queue removal + store eviction + hover full-chain remove (synchronous order, no concurrent interleaving;
/// the pump could only revive via leftover pending tasks — all have been removed).
fn evict_uri(state: &mut ServerState, uri: &str) {
    let Ok(parsed) = CanonicalUri::parse(uri) else {
        return;
    };
    let Some(key) = state.session.key_for(&parsed) else {
        return;
    };
    let identity = crate::index_queue::identity_of(&key);
    state.index.purge_key(&identity);
    state.store.borrow_mut().remove(&key);
    state.hover.borrow_mut().remove(&key);
}

/// RUST-133: index gap aggregate report (same source as the health `indexGaps` key and the `$/kode/indexGaps`
/// no-uri form). Three families: unindexed (unfinished amount of the warm-scan plan; outside warm scan there is no full
/// plan ledger, known/missing honestly null, no fabricated 0) / partial (parse-failure negative cache,
/// count + bounded samples) / stale (refresh in flight: scheduling queue + storm buffer).
fn index_gaps_report(state: &ServerState) -> serde_json::Value {
    let negatives = state.hover.borrow().index.negative_entries();
    const SAMPLE_MAX: usize = 8;
    let samples: Vec<serde_json::Value> = negatives
        .iter()
        .take(SAMPLE_MAX)
        .map(|(key, reason)| serde_json::json!({ "uri": key.uri.to_string(), "reason": reason }))
        .collect();
    let warm = state.warm.snapshot();
    let ingest = state.index.snapshot();
    let (known, missing) = match warm.total {
        Some(total) => (
            serde_json::Value::from(total),
            serde_json::Value::from(total.saturating_sub(warm.done).saturating_sub(warm.failed)),
        ),
        None => (serde_json::Value::Null, serde_json::Value::Null),
    };
    serde_json::json!({
        "unindexed": { "known": known, "indexed": warm.done, "missing": missing },
        "partial": { "count": negatives.len(), "samples": samples },
        "stale": { "queued": ingest.queued, "stormBuffered": ingest.storm_buffered },
    })
}

/// RUST-133: $/kode/indexGaps — index gap report and on-demand fill. No uri = aggregate report;
/// with uri = per-URI verdict {uri, tracked, parseError, pendingRefresh, gap,
/// filled}: gap has four states unindexed (unknown to the index) / partial (negative cache, parse failure) /
/// stale (refresh in flight) / none; verdict order stale → unindexed → partial (an in-flight refresh
/// rewrites resident truth, so it reports first; only real gaps reach fill); when fill=true and unindexed,
/// request_close fills on demand (execution-time truth replay: a legal file on disk is read back and ingested).
fn handle_index_gaps(state: &mut ServerState, request: Request) -> Response {
    let params: serde_json::Value = request.params.clone().unwrap_or_default();
    let Some(uri) = params.get("uri").and_then(|v| v.as_str()) else {
        return Response::success(request.id, index_gaps_report(state));
    };
    let fill = params
        .get("fill")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let Ok(parsed) = CanonicalUri::parse(uri) else {
        return Response::success(
            request.id,
            serde_json::json!({
                "uri": uri,
                "tracked": false,
                "parseError": serde_json::Value::Null,
                "pendingRefresh": false,
                "filled": false,
                "gap": "unindexed",
            }),
        );
    };
    let Some(key) = state.session.key_for(&parsed) else {
        return Response::success(
            request.id,
            serde_json::json!({
                "uri": uri,
                "tracked": false,
                "parseError": serde_json::Value::Null,
                "pendingRefresh": false,
                "filled": false,
                "gap": "unindexed",
            }),
        );
    };
    let known = state.hover.borrow().index.known_to_registry(&key);
    let parse_error = state
        .hover
        .borrow()
        .index
        .negative_entries()
        .into_iter()
        .find(|(k, _)| *k == key)
        .map(|(_, reason)| reason);
    let pending_refresh = state
        .index
        .has_pending(&crate::index_queue::identity_of(&key));
    // tracked = the index knows it in any form (successfully ingested or parse failure recorded); negative-cache files
    // do not enter the registry forward table, so judging by known alone would misreport partial as unindexed.
    let tracked = known || parse_error.is_some();
    // Verdict order: stale before everything (an in-flight refresh rewrites resident truth; consumers need not act);
    // real gap unindexed (fill's applicable face) before partial (the gap is a parse failure; the remedy
    // chain is fixing the file and reparsing, not re-ingesting).
    let gap = if pending_refresh {
        "stale"
    } else if !tracked {
        "unindexed"
    } else if parse_error.is_some() {
        "partial"
    } else {
        "none"
    };
    // fill only takes effect for unindexed: partial/stale/none each have their own existing remedy chains
    // (negative-cache reparse / refresh in flight / no gap); fill does not overstep and replay.
    let mut filled = false;
    if fill && gap == "unindexed" {
        let decision = state.index.request_close(&key);
        filled = matches!(decision, EnqueueDecision::Queued | EnqueueDecision::Merged);
    }
    Response::success(
        request.id,
        serde_json::json!({
            "uri": uri,
            "tracked": tracked,
            "parseError": parse_error,
            "pendingRefresh": pending_refresh,
            "filled": filled,
            "gap": gap,
        }),
    )
}

/// IDXRECON-20 version graph snapshot (L1..L5), the same shape as the TS
/// `PythonClassIndex.versionGraphState()`. The L4 fingerprint comes from the
/// shared definition and feeds the counters the index queue already keeps
/// (RUST-120-W classified ingest): every signature-classified file is one L4
/// input that actually landed, every body-only skip is one input that landed
/// without moving any derived state. The assignment bridge and the metadata
/// content are not resident in this process yet, so they are the empty set
/// (the TS feed of them is the open follow-up). L5 is not a layer of either track.
fn version_graph_report(state: &ServerState) -> serde_json::Value {
    let ingest = state.index.snapshot();
    let index = &state.hover.borrow().index;
    let generation = index.generation();
    // L4 input rows: one per classified ingest, plus the existing zero-rebuild
    // counters (RUST-120-W) -- no new counter is introduced for the snapshot.
    let fingerprint = |landed: u64| {
        if landed == 0 {
            return "none".to_string();
        }
        crate::roots_fingerprint::version_graph_fingerprint(
            &[],
            &[("index/signature".to_string(), format!("{landed:016x}"))],
        )
    };
    eprintln!(
        "IDXRECON-20 rust: ingestSignature={} ingestBodyOnly={} ingestIdentical={} ingestRemoved={} generationBumps={} bodyOnlySkips={}",
        ingest.ingest_signature,
        ingest.ingest_body_only,
        ingest.ingest_identical,
        ingest.ingest_removed,
        index.stats.generation_bumps,
        index.stats.body_only_skips,
    );
    serde_json::json!({
        "l1": generation,
        "l2": { "classes": 0, "bases": 0, "methods": 0 },
        "l3": { "version": generation, "misses": ingest.ingest_signature },
        "l4": {
            "version": generation,
            "fingerprint": fingerprint(ingest.ingest_signature),
            "state": if ingest.ingest_body_only > 0 { "fresh" } else { "absent" },
        },
        "l5": "n/a",
    })
}

/// CORE-016 health report: status/pid/version/uptime/document summary; sorting by uri guarantees determinism.
fn health_report(state: &ServerState) -> serde_json::Value {
    let documents: Vec<DocumentSummary> = state
        .store
        .borrow()
        .open_summaries()
        .into_iter()
        .map(|(uri, version)| DocumentSummary { uri, version })
        .collect();
    let report = HealthReport {
        status: "ok".to_string(),
        pid: std::process::id(),
        server_version: PROTOCOL_VERSION.to_string(),
        uptime_ms: state.started_at.elapsed().as_millis() as u64,
        initialized: state.initialized,
        shutdown_requested: state.shutdown_requested,
        restart_generation: state.restart_generation,
        documents,
        resources: read_core_resources(),
    };
    let mut value = serde_json::to_value(report).expect("serialize health report");
    // RUST-075-W: worker pool accounting (present after executor assembly; direct construction omits the key).
    if let Some(stats_cell) = &state.pool_stats {
        if let Ok(stats) = stats_cell.lock() {
            value["pool"] = serde_json::to_value(*stats).expect("serialize pool stats");
        }
    }
    // RUST-074-W: warm gate observation (first-scan state machine + cold-request count during Warming). The warm gate is always assembled,
    // so the key is always present.
    let warm = state.warm.snapshot();
    value["warm"] = serde_json::json!({
        "state": warm.state,
        "coldWhileWarming": warm.cold_while_warming,
        "done": warm.done,
        "failed": warm.failed,
        "total": warm.total,
    });
    // RUST-078-W: residency maintenance observation (idle aging + memory-pressure proactive reclaim), always assembled.
    let maintenance = state.warm.maintenance_snapshot();
    value["maintenance"] = serde_json::json!({
        "agedTerminal": maintenance.aged_terminal,
        "pressureReclaims": maintenance.pressure_reclaims,
        "lastRssBytes": maintenance.last_rss_bytes,
    });
    // RUST-070/071/073: index refresh queue observation (CORE-005/006/008 production face).
    let ingest = state.index.snapshot();
    value["ingest"] = serde_json::json!({
        "queued": ingest.queued,
        "enqueued": ingest.enqueued,
        "merged": ingest.merged,
        "staleDropped": ingest.stale_dropped,
        "rejectedQueueFull": ingest.rejected_queue_full,
        "executed": ingest.executed,
        "purged": ingest.purged,
        "stormSeen": ingest.storm_seen,
        "stormMerged": ingest.storm_merged,
        "stormBuffered": ingest.storm_buffered,
        "stormDeadlineFlushes": ingest.storm_deadline_flushes,
        "stormForcedFlushes": ingest.storm_forced_flushes,
        // RUST-120-W: categorized invalidation counters (differentiated invalidation observation face).
        "ingestIdentical": ingest.ingest_identical,
        "ingestBodyOnly": ingest.ingest_body_only,
        "ingestSignature": ingest.ingest_signature,
        "ingestRemoved": ingest.ingest_removed,
    });
    // RUST-125: parse residency observation (hot/cold tiering runtime face: budget/residency/eviction three counters).
    let pc = state.hover.borrow().index.parse_cache_stats();
    value["parseCache"] = serde_json::json!({
        "budgetBytes": pc.budget_bytes,
        "residentBytes": pc.resident_bytes,
        "evictions": pc.evictions,
        "valid": pc.valid,
        "negative": pc.negative,
    });
    // RUST-133: index gap observation (three-family aggregate unindexed/partial/stale; same source
    // as the $/kode/indexGaps no-uri form).
    value["indexGaps"] = index_gaps_report(state);
    // Main-loop activity: last / slowest / last stalled op, so the client sees why
    // a probe waited instead of guessing.
    value["loop"] = crate::loop_activity::snapshot_json();
    value
}

/// RUST-026 Core process resource snapshot (Linux /proc; non-Linux/parse failure = None honest degradation,
/// never fabricating zeros). disk read/write_bytes come from /proc/self/io, counting only real storage IO
/// (page-cache hits excluded).
#[cfg(target_os = "linux")]
fn read_core_resources() -> Option<CoreResources> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let mut rss_kb: Option<u64> = None;
    let mut threads: Option<u32> = None;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            rss_kb = rest.split_whitespace().next()?.parse().ok();
        } else if let Some(rest) = line.strip_prefix("Threads:") {
            threads = rest.trim().parse().ok();
        }
    }
    let io = std::fs::read_to_string("/proc/self/io").ok()?;
    let mut disk_read_bytes: Option<u64> = None;
    let mut disk_write_bytes: Option<u64> = None;
    for line in io.lines() {
        if let Some(rest) = line.strip_prefix("read_bytes:") {
            disk_read_bytes = rest.trim().parse().ok();
        } else if let Some(rest) = line.strip_prefix("write_bytes:") {
            disk_write_bytes = rest.trim().parse().ok();
        }
    }
    // /proc/self/stat: after pid (comm) the first token = state (field 3); utime = field 14,
    // stime = field 15 → indexes 11/12 after dropping the head. CLK_TCK=100 is the standard Linux assumption.
    let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
    let after_comm = stat.rsplit_once(')').map(|(_, rest)| rest.trim())?;
    let stat_fields: Vec<&str> = after_comm.split_whitespace().collect();
    let cpu_ticks: u64 = stat_fields
        .get(11)
        .and_then(|utime| utime.parse::<u64>().ok())
        .zip(
            stat_fields
                .get(12)
                .and_then(|stime| stime.parse::<u64>().ok()),
        )
        .map(|(utime, stime)| utime + stime)?;
    Some(CoreResources {
        rss_bytes: rss_kb? * 1024,
        threads: threads?,
        disk_read_bytes: disk_read_bytes?,
        disk_write_bytes: disk_write_bytes?,
        cpu_time_ms: cpu_ticks * 10,
    })
}

#[cfg(not(target_os = "linux"))]
fn read_core_resources() -> Option<CoreResources> {
    None
}

/// RUST-078-W: process RSS bytes (warm gate maintenance-face pressure sampling; non-Linux/read failure = None,
/// never fabricating zeros).
pub fn self_rss_bytes() -> Option<u64> {
    read_core_resources().map(|r| r.rss_bytes)
}

#[cfg(test)]
mod tests {
    // The only test is linux-only (/proc face); `use` behind the same gate so Windows night builds do not pull a dead import.
    #[cfg(target_os = "linux")]
    use super::*;

    /// RUST-026: on Linux the resource snapshot comes from /proc with complete nonzero fields (never fabricating zeros).
    #[test]
    #[cfg(target_os = "linux")]
    fn core_resources_reads_proc_fields() {
        let resources =
            read_core_resources().expect("linux 下 /proc/self/status 与 /proc/self/io 应可读");
        assert!(resources.rss_bytes > 0, "RSS 必须为正");
        assert!(resources.threads >= 1, "至少主线程");
        // cpu_time_ms=0 is a legal reading: a young process may have less than 1 tick (10ms) of CPU,
        // Assert presence, not values (same convention as the disk IO counters)
        // /proc/self/io counters only count real storage IO syscalls; binaries loaded via mmap
        // never pass through read(), so a young process may show 0 for both — only assert the fields were parsed, not the values
        // (honest observation semantics: 0 is a valid reading, not missing data)
    }
}
