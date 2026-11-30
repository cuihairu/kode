# KODE-CI-FLAKE-001: did_close completion test CI flake fix (2026-11-30)

Task: rust-coverage job 141629827884 failed on
`did_close_keeps_disk_types_in_corpus` (panic "didClose 后盘上 types.xml
仍应喂补全: []" at completion_dispatch.rs:354) while the same commit passed
elsewhere. Constraints: no test deletion, no ignore, no rerun-to-green.

## Flake evidence (same commit, two executions)

| Run | Job | Result |
|---|---|---|
| 46352772393 | rust-coverage (141629827884) | **failure** — did_close_keeps_disk_types_in_corpus, items `[]` |
| 46352789625 | Existing full correctness gate (nightly, same commit f8d63c27a) | success |

## Root cause (code-read, mechanism closed)

The completion request drain (`drain_index_for_request`, server.rs) runs the
request's own file via `freshen` (unconditional queue jump), then FIFO
catch-up via `pump_budgeted_until(16, now + 4ms)`. `pump_budgeted_until`
checked `Instant::now() >= deadline` **between tasks — including before the
first task**. A pre-slice scheduling stall (thread preemption: CI runner runs
16 test threads of this binary on 4 vCPUs) can therefore exhaust the 4 ms
budget before the first clock read, and the slice then runs **zero**
catch-up tasks.

In the flaking test the pending queue holds exactly the types.xml refreshes
(didOpen v1 task + didClose version=None task; both are DEPENDENCY_UPDATE
priority 2, which is `is_interactive` (p < 3), so the scheduler's
interactive cooldown / Postponed path never applies to them — ruled out).
With zero catch-up, the corpus never receives the disk types.xml (the
didClose overlay eviction is inline but the disk re-ingest is the queued
refresh), so completion returns `items: []` — the observed panic.

This is the per-document-key arm of the same family already fixed for the
global arm in RUST-139 batch 4 (`drain_index_for_global_request`, pure
count bound + 30 s guard, citing "llvm-cov 仪表化负载下 4ms 墙钟界必然提前
收工"); that fix deliberately left per-doc arms on the 4 ms wall clock, and
this flake is that residual gap biting.

Local reproduction attempts (90+ runs) never fired — the machine has enough
cores that the pre-slice stall never exceeds 4 ms, including a 40x loop
pinned to 4 CPUs via taskset and a 30x loop under 8 spinners. The
same-commit red/green pair plus the closed mechanism is the evidence basis;
no local red was ever observed, before or after the fix.

## Fix (commit 6065c55df)

1. `index_queue.rs pump_budgeted_until`: the clock never guards the FIRST
   task of a slice. RESP-001's documented worst case is already "one task's
   parse duration" (a running task cannot be preempted), so guaranteeing one
   catch-up task per slice stays inside that bound while eliminating the
   zero-progress wrong-answer window. Subsequent tasks remain clock-guarded.
2. Regression unit test `deadline_past_slice_still_runs_the_first_task`
   (index_queue.rs): a slice whose deadline is already in the past must run
   exactly one pending task (old code: zero).
3. Test hardening (completion_dispatch.rs): the temp root gains a test-name
   tag in addition to the pid, so a recycled pid across sequential cargo
   test binaries can never collide with a stale sibling directory.

No assertion weakened, no test skipped or deleted; the e2e test itself is
untouched apart from the temp-dir name.

## Verification

- Unit: `cargo test -p kode-server --lib index_queue` — 25 passed
  (incl. the new regression test).
- Acceptance loop: full `completion_dispatch` binary 50x, pinned to 4 CPUs
  (`taskset -c 0-3`) — 0 failures (local-50x-loop.log).
- CI: rust-coverage green on the fix commit (6065c55df) in two consecutive
  independent CI/CD runs:
  - Run 46358464936 — all 5 jobs success (cargo-deny, scheduler-stress,
    build (24.x), rust-coverage, perf-gate).
    rust-coverage job: https://github.com/cuihairu/kode/actions/runs/46358464936/job/141647950671
  - Run 46361721865 (dispatched separately) — all 5 jobs success, including
    rust-coverage.
    rust-coverage job: https://github.com/cuihairu/kode/actions/runs/46361721865/job/141658156131
  - Both runs' headSha = 6065c55dfa59ffea47198888c979664436cb83ed.

## Red-line compliance

- No test deleted, no `#[ignore]`, no assertion weakened.
- Fix is in the production drain path (correctness), not a test-only band-aid.
