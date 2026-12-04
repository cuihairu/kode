//! RUST-074-W: warm-gate integration — a warm-state machine over the real production first scan (the TS corpus mirror) and on-demand parsing,
//! wired to the CORE-009 keyed singleton (`begin_background_scan`).
//!
//! All server handlers are text-in pure functions; there is no server-side disk scanning of its own; the real production first scan
//! = the TS corpus mirror (kodeCoreCorpusMirror: enumerate → didOpen per file → complete).
//! This module maps the whole mirror run onto the warm-gate state machine: begin = enqueue the marker task (Warming),
//! complete = pump to the terminal state (Warm), cancel = cancel the queued task (Idle, no fake pending left);
//! failure/cancel does not cache a fake warm impression (same convention as the scheduler; reopening warms again; after Warm a
//! begin = a fresh enqueue, so the refresh loop holds). Real RPCs arriving during Warming (the pool dispatch face)
//! are recorded as cold_while_warming observations — "requests do not wait for the first scan" is delivered by pool interaction priority
//! (RUST-075-W); the scheduler.cold_request enqueue form is enabled when the parse-cache consumer wiring
//! (RUST-070/071/073) lands; no enqueue is faked here.
//!
//! Go through the top-level request arm rather than RpcRegistry: four faces need to touch the state machine inside `&mut ServerState`
//! (same precedent as root_lifecycle); the request face returns a receipt so assembly/E2E can assert the real migration happened.

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use kode_protocol::{error_codes, Request, Response};
use kode_scheduler::{
    model::priority::BACKGROUND_FULL, EnsureDecision, Scheduler, SchedulerOptions, TaskKind,
    TaskSpec, WarmState,
};

use crate::server::{self_rss_bytes, ServerState};

/// RUST-078-W: warm-gate scheduler residency budget (queue cap). `SchedulerOptions::default`
/// 's `max_queued: None` is the TS parity baseline shape (unbounded = the TS status quo); a service resident in a production
/// process must be constructed with a budget — the warm-gate scheduler only carries first-scan marker tasks (a single keyed key),
/// and 64 far exceeds real concurrency needs, so having the budget structurally rules out unbounded queueing.
pub const WARM_QUEUE_BUDGET: usize = 64;
/// RUST-078-W: idle aging — a terminal-state record idle beyond this duration is removed (wall-clock ms).
pub const IDLE_TERMINAL_MAX_MS: u64 = 60_000;
/// RUST-078-W: memory-pressure sampling throttle (wall-clock ms) — the minimum interval between two RSS samples.
pub const PRESSURE_CHECK_INTERVAL_MS: u64 = 5_000;
/// RUST-078-W: memory-pressure threshold (RSS bytes) — exceeding it actively reclaims terminal-state history.
pub const PRESSURE_RSS_BUDGET_BYTES: u64 = 768 * 1024 * 1024;

/// Wall-clock milliseconds (maintenance-plane timebase; kept in sync with the scheduler logical clock).
pub fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Warm-gate state machine: the scheduler keyed singleton holds queued/in-flight/final states; mirror counts (total/
/// completed/failed) and cold-request observations are tracked at this layer.
pub struct WarmGate {
    scheduler: Scheduler,
    /// RUST-078-W: construction options on record (observation plane; budget constants share the same source).
    opts: SchedulerOptions,
    /// Corpus total last declared by begin (self-reported by the mirror plane; never begun = None).
    total: Option<u64>,
    done: u64,
    failed: u64,
    /// Real RPC count dispatched via the pool during Warming (recorded at the main pump dispatch point).
    cold_while_warming: u64,
    /// RUST-078-W maintenance bookkeeping: cumulative removals by idle aging.
    aged_terminal: u64,
    /// Memory-pressure proactive reclaim count (at most once per throttle window).
    pressure_reclaims: u64,
    /// RSS bytes at the last pressure sample (never sampled = None; always None off Linux,
    /// never fabricated as zero).
    last_rss_bytes: Option<u64>,
    /// Wall-clock ms of the last pressure sample (throttling).
    last_pressure_check_ms: Option<u64>,
    /// Wall-clock ms of the last logical-clock sync (logical clock catches up to wall clock; aging timebase alignment).
    last_clock_sync_ms: Option<u64>,
}

/// Warm-gate snapshot (same source as the health-plane `warm` key / warmState receipt).
#[derive(Debug, Clone, Copy)]
pub struct WarmSnapshot {
    pub state: &'static str,
    pub cold_while_warming: u64,
    pub done: u64,
    pub failed: u64,
    pub total: Option<u64>,
}

impl WarmGate {
    pub fn new() -> Self {
        WarmGate {
            // RUST-078-W: budgeted production-residency construction (queue cap; default None is unbounded,
            // which is the TS parity baseline; production is never unbounded).
            opts: SchedulerOptions {
                max_queued: Some(WARM_QUEUE_BUDGET),
                ..SchedulerOptions::default()
            },
            scheduler: Scheduler::new(SchedulerOptions {
                max_queued: Some(WARM_QUEUE_BUDGET),
                ..SchedulerOptions::default()
            }),
            total: None,
            done: 0,
            failed: 0,
            cold_while_warming: 0,
            aged_terminal: 0,
            pressure_reclaims: 0,
            last_rss_bytes: None,
            last_pressure_check_ms: None,
            last_clock_sync_ms: None,
        }
    }

    /// Observation plane for scheduler options (unit tests assert budgets are present; Copy value).
    pub fn options(&self) -> SchedulerOptions {
        self.opts
    }

    fn state_name(&self) -> &'static str {
        match self.scheduler.warm_state() {
            WarmState::Idle => "idle",
            WarmState::Warming => "warming",
            WarmState::Warm => "warm",
        }
    }

    fn decision_name(decision: EnsureDecision) -> &'static str {
        match decision {
            EnsureDecision::Queued => "queued",
            EnsureDecision::Reused => "reused",
            EnsureDecision::Recovered => "recovered",
            EnsureDecision::Rejected => "rejected",
        }
    }

    /// First-scan start: enqueue the marker task as BACKGROUND_FULL (reuse while in progress; after failure/cancel
    /// restart = recovered; after Warm = fresh enqueue, refreshing the cycle). Returns
    /// `(state, decision, scanId)`。
    pub fn begin(&mut self, total: u64) -> (&'static str, &'static str, u64) {
        self.sync_clock(unix_now_ms());
        let (decision, id) = self.scheduler.begin_background_scan(TaskSpec {
            kind: TaskKind::InitialScan,
            priority: BACKGROUND_FULL,
            file: None,
            version: None,
            target: None,
            // Marker task: the real work of the first scan (TS mirror didOpen ingestion) happens across the mirror
            // as a whole; this task carries the keyed state-machine lifecycle, and reaching a final state means Warm.
            run: Box::new(|_token| Ok(())),
        });
        self.total = Some(total);
        (self.state_name(), Self::decision_name(decision), id)
    }

    /// First-scan complete: valid only during Warming; pump the marker task to a final state -> Warm. A late complete
    /// (already Warm/already cancelled/never begun) errors honestly and never back-writes a fake Warm ledger elsewhere.
    pub fn complete(&mut self, done: u64, failed: u64) -> Result<&'static str, &'static str> {
        if self.scheduler.warm_state() != WarmState::Warming {
            return Err("no background scan in progress");
        }
        self.sync_clock(unix_now_ms());
        // Single background task and no interactive enqueues (no other producers on this scheduler) -> first pump reaches a final state;
        // failing to reach Warm within the budget is treated as a state-machine fault and errors honestly (never lies warm).
        self.scheduler.drain(200);
        if self.scheduler.warm_state() != WarmState::Warm {
            return Err("background scan task did not reach terminal state");
        }
        self.done = done;
        self.failed = failed;
        Ok(self.state_name())
    }

    /// First-scan cancel (mirror interrupted/track switched away): cancel the queued task -> Idle, no fake pending left.
    /// Idempotent outside Warming (returns the current real state, no error).
    pub fn cancel(&mut self) -> &'static str {
        self.sync_clock(unix_now_ms());
        if self.scheduler.warm_state() == WarmState::Warming {
            self.scheduler
                .cancel_queued_tasks("background scan cancelled");
        }
        self.state_name()
    }

    /// Records real RPC dispatches during Warming (called at the main pump pool dispatch point; not counted outside Warming).
    pub fn note_cold_request(&mut self) {
        if self.scheduler.warm_state() == WarmState::Warming {
            self.cold_while_warming += 1;
        }
    }

    /// Snapshot (same source as the health-plane warm key / warmState receipt).
    pub fn snapshot(&self) -> WarmSnapshot {
        WarmSnapshot {
            state: self.state_name(),
            cold_while_warming: self.cold_while_warming,
            done: self.done,
            failed: self.failed,
            total: self.total,
        }
    }

    /// Sync the logical clock to wall clock (aging now shares a timebase with final-state moments; the warm-gate scheduler
    /// has no interactive cooldown/starvation semantics, and clock advance has zero side effects). begin/complete/cancel/maintain
    /// all sync on entry — final-state stamps must land on wall clock, or the very first maintenance pass reports fake over-age.
    fn sync_clock(&mut self, now_ms: u64) {
        let delta = match self.last_clock_sync_ms {
            None => now_ms,
            Some(last) => now_ms.saturating_sub(last),
        };
        self.scheduler.advance_clock(delta);
        self.last_clock_sync_ms = Some(now_ms);
    }

    /// RUST-078-W: residency maintenance (idle aging + memory-pressure proactive reclaim). Production trigger surface =
    /// the four warm-gate arms + the main.rs pool dispatch point; `now_ms` is wall clock (logical clock synced to catch up),
    /// `rss_bytes` is sampled by the caller (`/proc`; None = off Linux/read failure, the pressure plane
    /// must not act and never fabricates). Red lines: queued/running are never touched, the keyed ledger is never touched
    /// (zero impact on the warm-gate state machine), zero change to the metrics/golden parity surface.
    pub fn maintain(&mut self, now_ms: u64, rss_bytes: Option<u64>) {
        self.sync_clock(now_ms);
        let aged = self
            .scheduler
            .age_out_terminal(now_ms, IDLE_TERMINAL_MAX_MS);
        self.aged_terminal += aged as u64;

        let due = match self.last_pressure_check_ms {
            None => true,
            Some(last) => now_ms.saturating_sub(last) >= PRESSURE_CHECK_INTERVAL_MS,
        };
        if due {
            self.last_pressure_check_ms = Some(now_ms);
            if let Some(rss) = rss_bytes {
                self.last_rss_bytes = Some(rss);
                if rss > PRESSURE_RSS_BUDGET_BYTES {
                    let _ = self.scheduler.reclaim_history();
                    self.pressure_reclaims += 1;
                }
            }
        }
    }

    /// Maintenance observation snapshot (same source as the health-plane `maintenance` key).
    pub fn maintenance_snapshot(&self) -> MaintenanceSnapshot {
        MaintenanceSnapshot {
            aged_terminal: self.aged_terminal,
            pressure_reclaims: self.pressure_reclaims,
            last_rss_bytes: self.last_rss_bytes,
        }
    }
}

/// RUST-078-W: residency maintenance observations (health-plane `maintenance` key).
#[derive(Debug, Clone, Copy)]
pub struct MaintenanceSnapshot {
    pub aged_terminal: u64,
    pub pressure_reclaims: u64,
    /// RSS at the last pressure sample (never sampled/off Linux = None).
    pub last_rss_bytes: Option<u64>,
}

impl Default for WarmGate {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Debug for WarmGate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let snapshot = self.snapshot();
        f.debug_struct("WarmGate")
            .field("state", &snapshot.state)
            .field("cold_while_warming", &snapshot.cold_while_warming)
            .field("done", &snapshot.done)
            .field("failed", &snapshot.failed)
            .field("total", &snapshot.total)
            .finish_non_exhaustive()
    }
}

fn u64_param(params: Option<&Value>, key: &str) -> Option<u64> {
    params.and_then(|p| p.get(key)).and_then(|v| v.as_u64())
}

/// `$/kode/index/beginBackgroundScan` `{ total }` → `{ state, decision, scanId }`。
pub fn handle_begin_background_scan(state: &mut ServerState, request: Request) -> Response {
    // RUST-078-W: the warm-gate arms are the maintenance points (residency aging + pressure reclaim advance with production traffic).
    state.warm.maintain(unix_now_ms(), self_rss_bytes());
    let Some(total) = u64_param(request.params.as_ref(), "total") else {
        return Response::error(
            Some(request.id),
            error_codes::INVALID_PARAMS,
            "beginBackgroundScan requires numeric `total`",
        );
    };
    let (warm_state, decision, scan_id) = state.warm.begin(total);
    Response::success(
        request.id,
        json!({ "state": warm_state, "decision": decision, "scanId": scan_id }),
    )
}

/// `$/kode/index/scanComplete` `{ done, failed }` → `{ state, done, failed }`;
/// No first scan in progress -> -32602 (late receipts are refused honestly, no fake pending left).
pub fn handle_scan_complete(state: &mut ServerState, request: Request) -> Response {
    // RUST-078-W: the warm-gate arms are the maintenance points (residency aging + pressure reclaim advance with production traffic).
    state.warm.maintain(unix_now_ms(), self_rss_bytes());
    let (Some(done), Some(failed)) = (
        u64_param(request.params.as_ref(), "done"),
        u64_param(request.params.as_ref(), "failed"),
    ) else {
        return Response::error(
            Some(request.id),
            error_codes::INVALID_PARAMS,
            "scanComplete requires numeric `done` and `failed`",
        );
    };
    match state.warm.complete(done, failed) {
        Ok(warm_state) => Response::success(
            request.id,
            json!({ "state": warm_state, "done": done, "failed": failed }),
        ),
        Err(message) => Response::error(Some(request.id), error_codes::INVALID_PARAMS, message),
    }
}

/// `$/kode/index/scanCancel` `{}` -> `{ state }` (idempotent: outside Warming returns
/// the current real state).
pub fn handle_scan_cancel(state: &mut ServerState, request: Request) -> Response {
    // RUST-078-W: the warm-gate arms are the maintenance points (residency aging + pressure reclaim advance with production traffic).
    state.warm.maintain(unix_now_ms(), self_rss_bytes());
    let warm_state = state.warm.cancel();
    Response::success(request.id, json!({ "state": warm_state }))
}

/// `$/kode/index/warmState` `{}` → `{ state, coldWhileWarming, done, failed, total }`。
pub fn handle_warm_state(state: &mut ServerState, request: Request) -> Response {
    // RUST-078-W: the warm-gate arms are the maintenance points (residency aging + pressure reclaim advance with production traffic).
    state.warm.maintain(unix_now_ms(), self_rss_bytes());
    let snapshot = state.warm.snapshot();
    Response::success(
        request.id,
        json!({
            "state": snapshot.state,
            "coldWhileWarming": snapshot.cold_while_warming,
            "done": snapshot.done,
            "failed": snapshot.failed,
            "total": snapshot.total,
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use kode_protocol::RequestId;

    fn req(id: i64, params: Value) -> Request {
        Request {
            jsonrpc: "2.0".to_string(),
            id: RequestId::Number(id),
            method: "$/kode/index/test".to_string(),
            params: Some(params),
        }
    }

    fn result_of(response: Response) -> Value {
        assert!(response.error.is_none(), "unexpected error: {response:?}");
        response.result.expect("success response carries result")
    }

    fn error_of(response: Response) -> String {
        response
            .error
            .expect("expected error response")
            .message
            .to_string()
    }

    #[test]
    fn begin_enters_warming_and_reuses_in_flight_scan() {
        let mut state = ServerState::new();
        let (warm_state, decision, scan_id) = state.warm.begin(10);
        assert_eq!(warm_state, "warming");
        assert_eq!(decision, "queued");
        assert_eq!(scan_id, 1);
        // In-progress reuse: a second begin with the same key does not re-enqueue and the id stays unchanged.
        let (warm_state, decision, scan_id) = state.warm.begin(10);
        assert_eq!(warm_state, "warming");
        assert_eq!(decision, "reused");
        assert_eq!(scan_id, 1);
    }

    #[test]
    fn complete_without_begin_is_error() {
        let mut gate = WarmGate::new();
        assert_eq!(gate.complete(0, 0), Err("no background scan in progress"));
    }

    #[test]
    fn complete_pumps_to_warm_and_records_counts() {
        let mut state = ServerState::new();
        state.warm.begin(10);
        assert_eq!(state.warm.complete(7, 3), Ok("warm"));
        let snapshot = state.warm.snapshot();
        assert_eq!(snapshot.state, "warm");
        assert_eq!(snapshot.done, 7);
        assert_eq!(snapshot.failed, 3);
        assert_eq!(snapshot.total, Some(10));
    }

    #[test]
    fn cancel_returns_to_idle_reopen_recovered_late_complete_refused() {
        let mut gate = WarmGate::new();
        gate.begin(5);
        assert_eq!(gate.cancel(), "idle");
        assert_eq!(gate.snapshot().state, "idle");
        // Restart after cancel: the scheduler records recovered (no cached illusion of a cancelled state).
        let (_, decision, _) = gate.begin(5);
        assert_eq!(decision, "recovered");
        gate.cancel();
        // Late complete (arrives after cancel): errors honestly, never back-writes Warm onto a cancelled state.
        assert_eq!(gate.complete(5, 0), Err("no background scan in progress"));
        assert_eq!(gate.snapshot().state, "idle");
    }

    #[test]
    fn begin_after_warm_queues_fresh_scan_refresh_loop() {
        let mut gate = WarmGate::new();
        gate.begin(10);
        gate.complete(10, 0).expect("first scan completes");
        // begin again after Warm (roots changed -> re-mirror): fresh enqueue, the refresh cycle holds.
        let (warm_state, decision, _) = gate.begin(12);
        assert_eq!(warm_state, "warming");
        assert_eq!(decision, "queued");
        assert_eq!(gate.complete(12, 1), Ok("warm"));
        let snapshot = gate.snapshot();
        assert_eq!(snapshot.done, 12);
        assert_eq!(snapshot.failed, 1);
        assert_eq!(snapshot.total, Some(12));
    }

    #[test]
    fn cold_requests_counted_only_while_warming_and_survive_reset() {
        let mut gate = WarmGate::new();
        gate.note_cold_request();
        assert_eq!(gate.snapshot().cold_while_warming, 0);
        gate.begin(3);
        gate.note_cold_request();
        gate.note_cold_request();
        gate.complete(3, 0).expect("completes");
        gate.note_cold_request();
        assert_eq!(gate.snapshot().cold_while_warming, 2);
        // Cumulative observation plane: cancel/restart does not erase the ledger (observations are session-level, not per-scan).
        gate.cancel();
        assert_eq!(gate.snapshot().cold_while_warming, 2);
    }

    #[test]
    fn handler_warm_state_reports_full_snapshot() {
        let mut state = ServerState::new();
        let value = result_of(handle_warm_state(&mut state, req(1, json!({}))));
        assert_eq!(
            value,
            json!({ "state": "idle", "coldWhileWarming": 0, "done": 0, "failed": 0, "total": null })
        );
    }

    #[test]
    fn handler_begin_requires_numeric_total() {
        let mut state = ServerState::new();
        let message = error_of(handle_begin_background_scan(&mut state, req(1, json!({}))));
        assert!(message.contains("requires numeric `total`"), "{message}");
    }

    #[test]
    fn handler_complete_requires_done_and_failed() {
        let mut state = ServerState::new();
        let message = error_of(handle_scan_complete(
            &mut state,
            req(1, json!({ "done": 1 })),
        ));
        assert!(message.contains("`done` and `failed`"), "{message}");
    }

    #[test]
    fn handler_round_trip_begin_reused_complete_then_late_complete_refused() {
        let mut state = ServerState::new();
        let value = result_of(handle_begin_background_scan(
            &mut state,
            req(1, json!({ "total": 1000 })),
        ));
        assert_eq!(
            value,
            json!({ "state": "warming", "decision": "queued", "scanId": 1 })
        );
        let value = result_of(handle_begin_background_scan(
            &mut state,
            req(2, json!({ "total": 1000 })),
        ));
        assert_eq!(
            value,
            json!({ "state": "warming", "decision": "reused", "scanId": 1 })
        );
        let value = result_of(handle_scan_complete(
            &mut state,
            req(3, json!({ "done": 1000, "failed": 0 })),
        ));
        assert_eq!(value, json!({ "state": "warm", "done": 1000, "failed": 0 }));
        // A late complete (completing again while Warm) is refused honestly.
        let message = error_of(handle_scan_complete(
            &mut state,
            req(4, json!({ "done": 1, "failed": 1 })),
        ));
        assert!(
            message.contains("no background scan in progress"),
            "{message}"
        );
        // Idempotent cancel: returns the current real state outside Warming.
        let value = result_of(handle_scan_cancel(&mut state, req(5, json!({}))));
        assert_eq!(value, json!({ "state": "warm" }));
    }

    /// RUST-078-W: budgeted production-residency construction — max_queued is always Some(WARM_QUEUE_BUDGET),
    /// never reusing the TS unbounded baseline shape.
    #[test]
    fn warm_gate_constructs_with_queue_budget() {
        let gate = WarmGate::new();
        assert_eq!(gate.options().max_queued, Some(WARM_QUEUE_BUDGET));
    }

    /// RUST-078-W: idle aging — over-age final-state records are removed; the warm state (keyed ledger) is
    /// unaffected and the aged count is truthful.
    #[test]
    fn maintain_ages_expired_terminal_records_without_touching_warm_state() {
        let mut state = ServerState::new();
        state.warm.begin(10);
        assert_eq!(state.warm.complete(7, 3), Ok("warm"));
        // After complete the tasks table keeps a Completed final-state record.
        assert!(state.warm.scheduler.retained_task_count() >= 1);
        // Within the fresh window (60s) nothing is removed.
        state.warm.maintain(unix_now_ms(), None);
        assert_eq!(state.warm.maintenance_snapshot().aged_terminal, 0);
        // Over-age (now advanced 60s+1) removes it; the keyed ledger stays intact -> warm state preserved.
        let later = unix_now_ms() + IDLE_TERMINAL_MAX_MS + 1;
        state.warm.maintain(later, None);
        assert!(
            state.warm.maintenance_snapshot().aged_terminal >= 1,
            "超龄终态必须老化摘除"
        );
        assert_eq!(state.warm.snapshot().state, "warm", "keyed 台账永不动");
    }

    /// RUST-078-W: memory-pressure proactive reclaim — RSS over the threshold triggers final-state history reclaim; no
    /// repeated sampling within the throttle window; lastRssBytes records truthfully; None (off Linux/read failure) takes no action.
    #[test]
    fn maintain_reclaims_history_under_memory_pressure_with_throttle() {
        let mut state = ServerState::new();
        state.warm.begin(10);
        assert_eq!(state.warm.complete(7, 3), Ok("warm"));
        let now = unix_now_ms();
        // First sample over budget -> one reclaim, history cleared to zero, RSS recorded.
        state
            .warm
            .maintain(now, Some(PRESSURE_RSS_BUDGET_BYTES + 1));
        let snap = state.warm.maintenance_snapshot();
        assert_eq!(snap.pressure_reclaims, 1);
        assert_eq!(snap.last_rss_bytes, Some(PRESSURE_RSS_BUDGET_BYTES + 1));
        assert_eq!(
            state.warm.scheduler.retained_task_count(),
            0,
            "终态历史全摘"
        );
        assert_eq!(state.warm.snapshot().state, "warm", "keyed/暖态零影响");
        // Over budget again within the throttle window (<5s) is not re-checked.
        state
            .warm
            .maintain(now + 1_000, Some(PRESSURE_RSS_BUDGET_BYTES + 2));
        assert_eq!(state.warm.maintenance_snapshot().pressure_reclaims, 1);
        // Over budget again after the window -> a second reclaim event (history already empty, 0 records to remove).
        state.warm.maintain(
            now + PRESSURE_CHECK_INTERVAL_MS,
            Some(PRESSURE_RSS_BUDGET_BYTES + 3),
        );
        assert_eq!(state.warm.maintenance_snapshot().pressure_reclaims, 2);
        // Sample None (off Linux/read failure): no action, lastRssBytes not overwritten.
        state
            .warm
            .maintain(now + 2 * PRESSURE_CHECK_INTERVAL_MS, None);
        assert_eq!(
            state.warm.maintenance_snapshot().last_rss_bytes,
            Some(PRESSURE_RSS_BUDGET_BYTES + 3),
            "None 采样绝不伪造清零"
        );
    }

    /// RUST-078-W: Warming-period maintenance red line — queued/running tasks are never removed by aging/reclaim,
    /// and the state machine is unaffected.
    #[test]
    fn maintain_never_touches_live_tasks_while_warming() {
        let mut state = ServerState::new();
        state.warm.begin(10);
        assert_eq!(state.warm.snapshot().state, "warming");
        let now = unix_now_ms();
        state
            .warm
            .maintain(now, Some(PRESSURE_RSS_BUDGET_BYTES + 100));
        assert_eq!(
            state.warm.snapshot().state,
            "warming",
            "在飞首扫不受压力回收影响"
        );
        assert!(
            state.warm.scheduler.retained_task_count() >= 1,
            "queued/running 任务永不动"
        );
        assert_eq!(state.warm.maintenance_snapshot().aged_terminal, 0);
    }

    /// On a full queue (64 cap) begin refuses honestly: no fake keyed pending is written and the warm state stays idle;
    /// Default is isomorphic to new; Debug output carries the observation fields.
    #[test]
    fn begin_rejects_when_queue_saturated_and_default_debug_faces() {
        let mut state = ServerState::new();
        for i in 0..WARM_QUEUE_BUDGET {
            state
                .warm
                .scheduler
                .cold_request(format!("f{i}.py"), 1, Box::new(|_token| Ok(())));
        }
        let (state_name, decision, _id) = state.warm.begin(10);
        assert_eq!(decision, "rejected", "队满时入队被拒不造假 pending");
        assert_eq!(state_name, "idle", "拒绝不写 keyed,warm 态仍 idle");
        let gate = WarmGate::default();
        assert_eq!(gate.options().max_queued, Some(WARM_QUEUE_BUDGET));
        let dbg = format!("{gate:?}");
        assert!(dbg.contains("WarmGate"), "{dbg}");
        assert!(dbg.contains("state"), "{dbg}");
    }
}
