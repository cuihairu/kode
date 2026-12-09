//! Main-loop activity tracking for `$/kode/health` (`loop` field).
//!
//! The main thread marks each unit of work (one frame, a diagnostics flush,
//! an ingest slice) with a guard; on drop the duration is recorded. Health
//! reads a snapshot, so the client sees *why* it waited instead of guessing.
//!
//! Note: health is answered inline on the main thread, so `current` normally
//! shows the health frame itself; `last` / `slowest` / stall counters are the
//! diagnostic signal. `current` becomes meaningful once health is served from
//! a separate thread.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

/// Work longer than this counts as a stall (health budget is 2s; 500ms is
/// already user-visible latency).
pub const STALL_THRESHOLD_MS: u64 = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Message,
    Diagnostics,
    Ingest,
}

impl Phase {
    fn as_str(self) -> &'static str {
        match self {
            Phase::Message => "message",
            Phase::Diagnostics => "diagnostics",
            Phase::Ingest => "ingest",
        }
    }
}

#[derive(Debug, Clone, Default)]
struct Op {
    phase: &'static str,
    method: String,
    /// ms since tracker start
    started_ms: u64,
    duration_ms: u64,
}

#[derive(Default)]
struct Inner {
    current: Option<Op>,
    last: Option<Op>,
    slowest: Option<Op>,
    last_stall: Option<Op>,
}

fn epoch() -> &'static Instant {
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    EPOCH.get_or_init(Instant::now)
}

fn inner() -> &'static Mutex<Inner> {
    static INNER: OnceLock<Mutex<Inner>> = OnceLock::new();
    INNER.get_or_init(|| Mutex::new(Inner::default()))
}

static OPS: AtomicU64 = AtomicU64::new(0);
static STALLS: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    epoch().elapsed().as_millis() as u64
}

/// RAII guard: records the op duration on drop.
#[derive(Debug)]
pub struct ActivityGuard {
    started: Instant,
}

/// Mark the start of a unit of main-loop work.
pub fn begin(phase: Phase, method: &str) -> ActivityGuard {
    let started_ms = now_ms();
    if let Ok(mut g) = inner().lock() {
        g.current = Some(Op {
            phase: phase.as_str(),
            method: method.to_string(),
            started_ms,
            duration_ms: 0,
        });
    }
    ActivityGuard { started: Instant::now() }
}

impl Drop for ActivityGuard {
    fn drop(&mut self) {
        let duration_ms = self.started.elapsed().as_millis() as u64;
        OPS.fetch_add(1, Ordering::Relaxed);
        let Ok(mut g) = inner().lock() else { return };
        let Some(mut op) = g.current.take() else { return };
        op.duration_ms = duration_ms;
        if duration_ms >= STALL_THRESHOLD_MS {
            STALLS.fetch_add(1, Ordering::Relaxed);
            g.last_stall = Some(op.clone());
        }
        if g.slowest.as_ref().is_none_or(|s| duration_ms > s.duration_ms) {
            g.slowest = Some(op.clone());
        }
        g.last = Some(op);
    }
}

fn op_json(op: &Op, now: u64) -> serde_json::Value {
    serde_json::json!({
        "phase": op.phase,
        "method": op.method,
        "durationMs": op.duration_ms,
        "agoMs": now.saturating_sub(op.started_ms + op.duration_ms),
    })
}

/// Snapshot for the health `loop` field.
pub fn snapshot_json() -> serde_json::Value {
    let now = now_ms();
    let g = match inner().lock() {
        Ok(g) => g,
        Err(_) => return serde_json::Value::Null,
    };
    serde_json::json!({
        "current": g.current.as_ref().map(|op| serde_json::json!({
            "phase": op.phase,
            "method": op.method,
            "elapsedMs": now.saturating_sub(op.started_ms),
        })),
        "last": g.last.as_ref().map(|op| op_json(op, now)),
        "slowest": g.slowest.as_ref().map(|op| op_json(op, now)),
        "lastStall": g.last_stall.as_ref().map(|op| op_json(op, now)),
        "ops": OPS.load(Ordering::Relaxed),
        "stalls": STALLS.load(Ordering::Relaxed),
        "stallThresholdMs": STALL_THRESHOLD_MS,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guard_records_last_and_slowest() {
        {
            let _g = begin(Phase::Message, "textDocument/hover");
        }
        let snap = snapshot_json();
        assert_eq!(snap["last"]["method"], "textDocument/hover");
        assert!(snap["current"].is_null());
        assert!(snap["ops"].as_u64().unwrap() >= 1);
        assert!(!snap["slowest"].is_null());
    }
}
