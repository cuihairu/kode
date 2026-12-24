//! Lint .py sources via ruff (IDE-RUST-005, plan A: shell out to the ruff binary).
//!
//! Command face `$/kode/ruff/lint` (dispatched through a single `$/kode/rpc` arm): input
//! `{files: string[], ruffPath?: string}`, output
//! `{available, version?, diags: [{file,line,col,endLine,endCol,code,message,
//! severity,fixable}]}`。
//!
//! - **zero API coupling**: no embedded ruff_linter crate, just spawn the binary; ruff upgrades never touch this module.
//! - **py37 pinned**: KBEngine 3.7.3 targets Python 3.7, so always pass
//!   `--target-version py37` (ruff trims its rule set accordingly).
//! - **never writes the user workspace**: `--no-cache` — never drops a `.ruff_cache/` into a KBEngine project.
//! - **missing ruff honestly falls back without erroring**: `available:false` (plan A's "no error on missing ruff" contract);
//!   the TS side offers a pip install entry accordingly (consent-based, never a silent install).
//! - `ruffPath` is passed explicitly by TS (located under the interpreter bin); the default falls back to `ruff` on PATH.
//! - output is stably sorted by (file,line,col); severity: E9xx (ruff's syntax/IO error family) →
//!   error, everything else warning.

use serde_json::{json, Value};

use crate::rpc::RpcRegistry;

/// Per-lint file-count cap (bounded; over the cap honestly errors so TS splits into batches, no silent truncation).
const MAX_FILES_PER_CALL: usize = 2000;

pub fn register(reg: &mut RpcRegistry) {
    reg.register("$/kode/ruff/lint", ruff_lint_handler);
}

fn ruff_lint_handler(params: Value) -> Result<Value, String> {
    let ruff_path = params
        .get("ruffPath")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let files: Vec<String> = params
        .get("files")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    lint(&files, ruff_path.as_deref())
}

/// Wall-clock deadline for a single `ruff check` (2000-file cap): normal batches finish in seconds;
/// 120s is extreme headroom including slow CI machines; on expiry kill+wait and report the timeout honestly.
const RUFF_CHECK_DEADLINE: std::time::Duration = std::time::Duration::from_secs(120);
/// Wall-clock deadline for the `ruff --version` probe (fast command, 10s extreme headroom).
const RUFF_PROBE_DEADLINE: std::time::Duration = std::time::Duration::from_secs(10);

#[cfg(test)]
thread_local! {
    static TEST_RUFF_DEADLINE_MS: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
    static TEST_RUFF_PROBE_DEADLINE_MS: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(crate) fn set_test_ruff_deadline_ms(value: u64) {
    TEST_RUFF_DEADLINE_MS.with(|deadline| deadline.set(Some(value)));
}

/// Pin the `--version` probe's window INDEPENDENTLY of the execution window
/// (2026-12-24 flake fix): the hanging-format test needs a 300ms execution
/// window but a load-tolerant probe window — sharing one window made the
/// probe itself time out on busy machines, degrading to available:false
/// instead of reaching the format deadline. Unset = inherit the shared
/// window (the probe-degradation test relies on that inheritance).
#[cfg(test)]
pub(crate) fn set_test_ruff_probe_deadline_ms(value: u64) {
    TEST_RUFF_PROBE_DEADLINE_MS.with(|deadline| deadline.set(Some(value)));
}

/// Reads `KODE_RUFF_DEADLINE_MS` (test-narrowed window). Unit tests use a thread-local override so one hanging-process
/// test cannot shorten deadlines for unrelated tests running in parallel.
pub(crate) fn ruff_deadline(default: std::time::Duration) -> std::time::Duration {
    #[cfg(test)]
    if let Some(milliseconds) = TEST_RUFF_DEADLINE_MS.with(std::cell::Cell::get) {
        return std::time::Duration::from_millis(milliseconds);
    }
    std::env::var("KODE_RUFF_DEADLINE_MS")
        .ok()
        .and_then(|raw| raw.parse::<u64>().ok())
        .map(std::time::Duration::from_millis)
        .unwrap_or(default)
}

/// Bounded ruff execution: [`crate::subprocess::run_bounded`] is the unified execution face (concurrent
/// stdin writes / stdout+stderr drain, kill+wait at the deadline, output byte cap); the outer layer
/// wraps the same-table transient spawn backoff — under full load fork occasionally hits EAGAIN (WouldBlock) / ENOMEM
/// (OutOfMemory), which are transient, not "not installed" (2026-11-08 CI observation: under llvm-cov
/// whole-workspace parallelism a probe spawn's instant failure was swallowed by `.ok()?` into available:false,
/// falsely reporting ruff missing; re-proven by 2026-11-13 nightly linux-arm64 and 2026-11-16 linux-x64,
/// so EMFILE/ENFILE (file-table exhaustion, judged by raw_os_error value — std ErrorKind has no
/// stable mapping, unix only) joined the transient family, with the 20/60/150/400ms four-beat backoff).
fn run_ruff_bounded(
    command: &mut std::process::Command,
    deadline: std::time::Duration,
) -> Result<std::process::Output, String> {
    for backoff in crate::subprocess::SPAWN_BACKOFF_MS {
        match crate::subprocess::run_bounded(command, None, deadline) {
            Ok(bounded) => {
                return Ok(std::process::Output {
                    status: bounded.status,
                    stdout: bounded.stdout,
                    stderr: bounded.stderr,
                })
            }
            Err(crate::subprocess::BoundedError::Spawn(error))
                if crate::subprocess::is_transient_spawn(&error) =>
            {
                std::thread::sleep(std::time::Duration::from_millis(backoff));
            }
            Err(crate::subprocess::BoundedError::Spawn(error)) => {
                return Err(format!("spawn failed: {error}"))
            }
            Err(crate::subprocess::BoundedError::Deadline) => {
                return Err(format!(
                    "timed out after {}ms (process killed)",
                    deadline.as_millis()
                ))
            }
            Err(crate::subprocess::BoundedError::OutputTooLarge) => {
                return Err(format!(
                    "output exceeds {} bytes",
                    crate::subprocess::MAX_OUTPUT_BYTES
                ))
            }
        }
    }
    Err("spawn retries exhausted".to_string())
}

fn lint(files: &[String], ruff_path: Option<&str>) -> Result<Value, String> {
    if files.len() > MAX_FILES_PER_CALL {
        return Err(format!(
            "ruff lint: too many files in one call ({} > {MAX_FILES_PER_CALL}); batch on the TS side",
            files.len()
        ));
    }
    let program = ruff_path.unwrap_or("ruff");
    let version = match probe_version(program) {
        Some(version) => version,
        None => {
            // spawn failure (NotFound / permission) = not installed; honest fallback, no error report.
            return Ok(json!({ "available": false, "diags": [] }));
        }
    };
    if files.is_empty() {
        return Ok(json!({ "available": true, "version": version, "diags": [] }));
    }

    let mut cmd = std::process::Command::new(program);
    cmd.args([
        "check",
        "--target-version",
        "py37",
        "--output-format",
        "json",
        "--exit-zero",
        "--no-cache",
        "--",
    ]);
    cmd.args(files);
    let output = run_ruff_bounded(&mut cmd, ruff_deadline(RUFF_CHECK_DEADLINE))
        .map_err(|e| format!("ruff check: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "ruff check failed (exit {:?}, ruff {version}): {}",
            output.status.code(),
            stderr.trim()
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: Vec<Value> = serde_json::from_str(&stdout)
        .map_err(|e| format!("ruff check: failed to parse JSON output (ruff {version}): {e}"))?;
    let mut diags: Vec<Value> = parsed
        .iter()
        .map(|item| {
            let code = item.get("code").and_then(|v| v.as_str()).unwrap_or("");
            json!({
                "file": item.get("filename").and_then(|v| v.as_str()).unwrap_or(""),
                "line": item.get("location").and_then(|l| l.get("row")).and_then(|v| v.as_u64()).unwrap_or(0),
                "col": item.get("location").and_then(|l| l.get("column")).and_then(|v| v.as_u64()).unwrap_or(0),
                "endLine": item.get("end_location").and_then(|l| l.get("row")).and_then(|v| v.as_u64()).unwrap_or(0),
                "endCol": item.get("end_location").and_then(|l| l.get("column")).and_then(|v| v.as_u64()).unwrap_or(0),
                "code": code,
                "message": item.get("message").and_then(|v| v.as_str()).unwrap_or(""),
                // E9xx = ruff's syntax/IO error family (E902 IO / E999 syntax); everything else is reported as warning.
                "severity": if code.starts_with("E9") { "error" } else { "warning" },
                "fixable": item.get("fix").map(|f| !f.is_null()).unwrap_or(false),
            })
        })
        .collect();
    diags.sort_by(|a, b| {
        let key = |v: &Value| {
            (
                v.get("file")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
                v.get("line").and_then(|x| x.as_u64()).unwrap_or(0),
                v.get("col").and_then(|x| x.as_u64()).unwrap_or(0),
            )
        };
        key(a).cmp(&key(b))
    });
    Ok(json!({ "available": true, "version": version, "diags": diags }))
}

/// The `--version` probe's deadline: independently pinnable in tests (see
/// set_test_ruff_probe_deadline_ms); otherwise the shared window applies.
fn probe_deadline() -> std::time::Duration {
    #[cfg(test)]
    if let Some(milliseconds) = TEST_RUFF_PROBE_DEADLINE_MS.with(std::cell::Cell::get) {
        return std::time::Duration::from_millis(milliseconds);
    }
    ruff_deadline(RUFF_PROBE_DEADLINE)
}

/// `ruff --version` probe; hung/failed (not installed / not executable) = None (degraded availability face,
/// no infinite wait; transient fork failures are retried by run_ruff_bounded, not misjudged here).
pub(crate) fn probe_version(program: &str) -> Option<String> {
    let mut command = std::process::Command::new(program);
    command.arg("--version");
    let output = run_ruff_bounded(&mut command, probe_deadline()).ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        return None;
    }
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    fn compile_stub(dir: &std::path::Path, body: &str) -> std::path::PathBuf {
        let source = dir.join("stub.rs");
        let executable = dir.join("stub.exe");
        std::fs::write(&source, body).expect("write native fixture");
        let output = std::process::Command::new("rustc")
            .arg("--crate-name")
            .arg("kode_ruff_fixture")
            .arg(&source)
            .arg("-o")
            .arg(&executable)
            .output()
            .expect("compile native fixture");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        executable
    }

    /// Unique temp directory (isolated by process id), cleaned up after tests.
    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("kode-ruff-{}-{tag}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir temp");
        dir
    }

    /// Probe failure honestly returns None: two cases — non-zero exit and empty output.
    #[test]
    fn probe_version_rejects_failing_and_silent_programs() {
        assert_eq!(probe_version("/bin/false"), None);
        // exit 0 but no --version output → likewise not a usable version.
        let dir = temp_dir("silent");
        #[cfg(unix)]
        let script = dir.join("silent.sh");
        #[cfg(unix)]
        std::fs::write(&script, "#!/bin/sh\nexit 0\n").expect("write silent script");
        #[cfg(unix)]
        std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .expect("chmod");
        #[cfg(windows)]
        let script = compile_stub(&dir, "fn main() {}");
        assert_eq!(probe_version(script.to_str().expect("utf8 path")), None);
        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    /// ruff exists but check exits non-zero (a failure --exit-zero cannot suppress, e.g. bad flags / IO)
    /// → honest Err with the exit code and stderr, no silent swallowing.
    #[test]
    fn nonzero_check_exit_is_surfaced_as_err() {
        let dir = temp_dir("check-fail");
        #[cfg(unix)]
        let script = dir.join("fake-ruff.sh");
        #[cfg(unix)]
        std::fs::write(
            &script,
            "#!/bin/sh\n\
             if [ \"$1\" = \"--version\" ]; then echo \"ruff 0.0.0-fake\"; exit 0; fi\n\
             echo boom >&2\n\
             exit 3\n",
        )
        .expect("write fake ruff");
        #[cfg(unix)]
        std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .expect("chmod");
        #[cfg(windows)]
        let script = compile_stub(
            &dir,
            "fn main() { if std::env::args().any(|a| a == \"--version\") { \
             println!(\"ruff 0.0.0-fake\"); return; } \
             eprintln!(\"boom\"); std::process::exit(3); }",
        );
        let error = lint(
            &["/w/x.py".to_string()],
            Some(script.to_str().expect("utf8 path")),
        )
        .expect_err("非零退出应报错");
        assert!(error.contains("ruff check failed"), "{error}");
        assert!(error.contains("Some(3)"), "{error}");
        assert!(error.contains("ruff 0.0.0-fake"), "{error}");
        assert!(error.contains("boom"), "{error}");
        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    /// Missing binary (NotFound, permanent failure) never enters the backoff retry; honest fallback to
    /// the `available:false` face (pinned in the same commit as the 2026-11-16 nightly linux-x64 transient-family fix:
    /// the retry family only admits transient errors; NotFound must short-circuit).
    #[test]
    fn missing_binary_falls_back_to_unavailable_face() {
        let dir = temp_dir("missing");
        let missing = dir.join("no-such-ruff");
        let face = lint(
            &["/w/x.py".to_string()],
            Some(missing.to_str().expect("utf8 path")),
        )
        .expect("缺二进制如实回退不报错");
        assert_eq!(face["available"], serde_json::json!(false));
        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    /// KODE-FULL-004: bounded harvest of the hang face. A probe stub hung forever → probe degrades to None at its
    /// independently pinned probe deadline; a check stub that returns a version instantly while check hangs → kill+wait
    /// at the execution deadline, reported honestly (not swallowed into available:false). Both windows are pinned
    /// independently per phase (2026-12-24), so no phase can degrade into a different face under load. The
    /// KODE_RUFF_DEADLINE_MS narrowed window is set-only, never removed
    /// (parallel-test race precedent: remove_var gets read away by another test and the window drifts back to the default, a false red).
    #[test]
    fn hanging_stub_times_out_and_probe_degrades() {
        let version_dir = temp_dir("hang-v");
        #[cfg(unix)]
        let version_stub = {
            let script = version_dir.join("hang.sh");
            std::fs::write(&script, "#!/bin/sh\nexec sleep 300\n").expect("write hang stub");
            std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755))
                .expect("chmod");
            script
        };
        #[cfg(windows)]
        let version_stub = compile_stub(
            &version_dir,
            "fn main() { std::thread::sleep(std::time::Duration::from_secs(300)); }",
        );
        set_test_ruff_deadline_ms(300);
        // probe-face hang: degrade to None at the probe's OWN pinned deadline
        // (2026-12-24: the probe window is now independently controllable, so
        // this phase verifies probe degradation on its own terms instead of
        // borrowing the execution window — same 300ms outcome, clearer intent).
        set_test_ruff_probe_deadline_ms(300);
        assert_eq!(
            probe_version(version_stub.to_str().expect("utf8 path")),
            None
        );

        let check_dir = temp_dir("hang-c");
        #[cfg(unix)]
        let check_stub = {
            let script = check_dir.join("hang.sh");
            std::fs::write(
                &script,
                "#!/bin/sh\n\
                 if [ \"$1\" = \"--version\" ]; then echo \"ruff 0.0.0-fake\"; exit 0; fi\n\
                 exec sleep 300\n",
            )
            .expect("write hang stub");
            std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755))
                .expect("chmod");
            script
        };
        #[cfg(windows)]
        let check_stub = compile_stub(
            &check_dir,
            "fn main() { \
             if std::env::args().any(|a| a == \"--version\") { println!(\"ruff 0.0.0-fake\"); return; } \
             std::thread::sleep(std::time::Duration::from_secs(300)); }",
        );
        // check face: probe returns immediately; a check hang → Deadline reports the error honestly (not available:false).
        // 2026-12-24 flake fix (same shape as ruff_format): pin the probe
        // window independently AFTER the probe-degradation phase above (which
        // intentionally uses the shared 300ms window). Without this, a busy
        // machine can time out the version probe inside lint() and degrade to
        // available:false before the check deadline is ever reached.
        set_test_ruff_probe_deadline_ms(10_000);
        let error = lint(
            &["/w/x.py".to_string()],
            Some(check_stub.to_str().expect("utf8 path")),
        )
        .expect_err("挂起 check 必须报超时");
        assert!(error.contains("ruff check"), "{error}");
        assert!(error.contains("timed out"), "{error}");
        std::fs::remove_dir_all(&version_dir).ok();
        std::fs::remove_dir_all(&check_dir).ok();
    }
}
