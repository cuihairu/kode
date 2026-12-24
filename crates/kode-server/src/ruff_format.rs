//! .py source formatting via ruff (batch A, 2026-11-18, inspection sheet
//! kode-ruff-format-statusbar.md; option A shells out, sharing ruff_lint's source criteria).
//!
//! The command face `$/kode/ruff/format` (dispatched via the `$/kode/rpc` single arm): input
//! `{content: string, fileName: string, ruffPath?: string}`, output
//! `{available, version?, formatted}`。
//!
//! - **stdin->stdout pipe**: `ruff format --stdin-filename <file> -` — the file
//!   never touches disk; content goes in via stdin and the formatted result comes back via stdout (a lossless content roundtrip).
//! - **py37 locked**: ruled the same as ruff_lint — KBEngine 3.7.3's Python face targets 3.7,
//!   so `--target-version py37` is always passed.
//! - **never writes the user's workspace**: `--no-cache` (the same criteria as ruff_lint; never lets
//!   `.ruff_cache/` land inside a KBEngine project).
//! - **missing ruff honestly falls back, no error**: `available:false` (option A's criteria; TS takes the
//!   consent-based install precedent from here).
//! - **failure is an honest Err**: present but a non-zero exit (bad flags/IO/syntax crash) carries the exit code and
//!   stderr, never silently swallowed (the same face as ruff_lint's check).
//! - `ruffPath` is passed explicitly by TS (located under the interpreter's bin); omitted falls back to PATH's `ruff`.
//! - Version probing shares ruff_lint (probe_version promoted to pub(crate) for sharing); the format face's
//!   stdin shape differs, so it goes through subprocess::run_bounded's bounded pipe (the same transient-family table's
//!   backoff, see spawn_format_pipe).

use serde_json::{json, Value};

use crate::rpc::RpcRegistry;
use crate::ruff_lint::{probe_version, ruff_deadline};
use crate::subprocess;

pub fn register(reg: &mut RpcRegistry) {
    reg.register("$/kode/ruff/format", ruff_format_handler);
}

fn ruff_format_handler(params: Value) -> Result<Value, String> {
    let ruff_path = params
        .get("ruffPath")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let content = params
        .get("content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "ruff format: missing content".to_string())?
        .to_string();
    let file_name = params
        .get("fileName")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "ruff format: missing fileName".to_string())?
        .to_string();
    format_content(&content, &file_name, ruff_path.as_deref())
}

/// One format's wall-clock deadline (a fast per-file command; 60s is extreme headroom).
const RUFF_FORMAT_DEADLINE: std::time::Duration = std::time::Duration::from_secs(60);

/// The stdin pipe's bounded execution: subprocess::run_bounded is the unified execution face (writing stdin concurrently with
/// draining stdout/stderr — the old implementation wrote everything before waiting, so a large file filled both pipe directions and the two sides
/// waited on each other, deadlocked; on deadline kill+wait, output bytes capped), with the outer same-table transient spawn backoff
/// (the same family and table as ruff_lint); the stdin write and the wait themselves never retry (a real failure is an honest Err).
fn spawn_format_pipe(
    program: &str,
    args: &[&str],
    stdin_data: &str,
    deadline: std::time::Duration,
) -> Result<std::process::Output, String> {
    for backoff in subprocess::SPAWN_BACKOFF_MS {
        let mut command = std::process::Command::new(program);
        command.args(args);
        match subprocess::run_bounded(&mut command, Some(stdin_data.as_bytes().to_vec()), deadline)
        {
            Ok(bounded) => {
                return Ok(std::process::Output {
                    status: bounded.status,
                    stdout: bounded.stdout,
                    stderr: bounded.stderr,
                })
            }
            Err(subprocess::BoundedError::Spawn(error))
                if subprocess::is_transient_spawn(&error) =>
            {
                std::thread::sleep(std::time::Duration::from_millis(backoff));
            }
            Err(subprocess::BoundedError::Spawn(error)) => {
                return Err(format!("spawn failed: {error}"))
            }
            Err(subprocess::BoundedError::Deadline) => {
                return Err(format!(
                    "timed out after {}ms (process killed)",
                    deadline.as_millis()
                ))
            }
            Err(subprocess::BoundedError::OutputTooLarge) => {
                return Err(format!(
                    "output exceeds {} bytes",
                    subprocess::MAX_OUTPUT_BYTES
                ))
            }
        }
    }
    Err("spawn retries exhausted".to_string())
}

fn format_content(
    content: &str,
    file_name: &str,
    ruff_path: Option<&str>,
) -> Result<Value, String> {
    let program = ruff_path.unwrap_or("ruff");
    let version = match probe_version(program) {
        Some(version) => version,
        None => {
            // spawn failure (NotFound/permissions) = not installed; honestly fall back without reporting.
            return Ok(json!({ "available": false }));
        }
    };
    let deadline = ruff_deadline(RUFF_FORMAT_DEADLINE);
    let output = spawn_format_pipe(
        program,
        &[
            "format",
            "--target-version",
            "py37",
            "--no-cache",
            "--stdin-filename",
            file_name,
            "-",
        ],
        content,
        deadline,
    )
    .map_err(|e| format!("ruff format: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "ruff format failed (exit {:?}, ruff {version}): {}",
            output.status.code(),
            stderr.trim()
        ));
    }
    let formatted = String::from_utf8_lossy(&output.stdout).to_string();
    Ok(json!({ "available": true, "version": version, "formatted": formatted }))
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
            .arg("kode_ruff_fmt_fixture")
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

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("kode-ruff-fmt-{}-{tag}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir temp");
        dir
    }

    /// The roundtrip contract: the stub format reads stdin, transforms it (one line added at each end) and returns stdout
    /// — pinning "content roundtrips losslessly through the pipe" (the intermediate form is the stub's business; ruff semantics are not tested here).
    #[test]
    fn stdin_pipe_roundtrips_content() {
        let dir = temp_dir("roundtrip");
        #[cfg(unix)]
        let script = dir.join("fake-ruff.sh");
        #[cfg(unix)]
        std::fs::write(
            &script,
            "#!/bin/sh\n\
             if [ \"$1\" = \"--version\" ]; then echo \"ruff 0.0.0-fake\"; exit 0; fi\n\
             echo \"# head\"; cat; echo \"# tail\"\n",
        )
        .expect("write fake ruff");
        #[cfg(unix)]
        std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .expect("chmod");
        #[cfg(windows)]
        let script = compile_stub(
            &dir,
            "fn main() { \
             if std::env::args().any(|a| a == \"--version\") { println!(\"ruff 0.0.0-fake\"); return; } \
             println!(\"# head\"); \
             let mut s = String::new(); std::io::Read::read_to_string(&mut std::io::stdin(), &mut s).unwrap(); \
             print!(\"{s}\"); println!(\"# tail\"); }",
        );
        let face = format_content(
            "x=1\n",
            "/w/a.py",
            Some(script.to_str().expect("utf8 path")),
        )
        .expect("roundtrip face");
        assert_eq!(face["available"], serde_json::json!(true));
        assert_eq!(
            face["formatted"],
            serde_json::json!("# head\nx=1\n# tail\n")
        );
        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    /// Missing binary (NotFound) -> available:false, no error (the same face as ruff_lint).
    #[test]
    fn missing_binary_falls_back_to_unavailable_face() {
        let dir = temp_dir("missing");
        let missing = dir.join("no-such-ruff");
        let face = format_content(
            "x=1\n",
            "/w/a.py",
            Some(missing.to_str().expect("utf8 path")),
        )
        .expect("缺二进制如实回退不报错");
        assert_eq!(face["available"], serde_json::json!(false));
        assert!(face.get("formatted").is_none());
        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    /// Present but a non-zero exit -> an honest Err carrying exit code/stderr/version (never silently swallowed).
    #[test]
    fn nonzero_format_exit_is_surfaced_as_err() {
        let dir = temp_dir("fmt-fail");
        #[cfg(unix)]
        let script = dir.join("fake-ruff.sh");
        #[cfg(unix)]
        std::fs::write(
            &script,
            "#!/bin/sh\n\
             if [ \"$1\" = \"--version\" ]; then echo \"ruff 0.0.0-fake\"; exit 0; fi\n\
             cat > /dev/null\n\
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
            "fn main() { \
             if std::env::args().any(|a| a == \"--version\") { println!(\"ruff 0.0.0-fake\"); return; } \
             let mut s = String::new(); std::io::Read::read_to_string(&mut std::io::stdin(), &mut s).unwrap(); \
             eprintln!(\"boom\"); std::process::exit(3); }",
        );
        let error = format_content(
            "x=1\n",
            "/w/a.py",
            Some(script.to_str().expect("utf8 path")),
        )
        .expect_err("非零退出应报错");
        assert!(error.contains("ruff format failed"), "{error}");
        assert!(error.contains("Some(3)"), "{error}");
        assert!(error.contains("boom"), "{error}");
        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    /// Missing content/fileName in the input -> an honest Err (the payload contract never silently defaults).
    #[test]
    fn handler_requires_content_and_file_name() {
        assert!(ruff_format_handler(serde_json::json!({ "fileName": "/w/a.py" })).is_err());
        assert!(ruff_format_handler(serde_json::json!({ "content": "x=1" })).is_err());
    }

    /// KODE-FULL-004: a hanging stub (version returns immediately, format hangs forever) is kill+wait'd at the deadline, an honest
    /// Err carrying the timeout face; the narrowing-window env only sets, never removes (the parallel-races precedent).
    #[test]
    fn hanging_format_stub_times_out_bounded() {
        let dir = temp_dir("hang");
        #[cfg(unix)]
        let script = {
            let script = dir.join("hang.sh");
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
        let script = compile_stub(
            &dir,
            "fn main() { \
             if std::env::args().any(|a| a == \"--version\") { println!(\"ruff 0.0.0-fake\"); return; } \
             std::thread::sleep(std::time::Duration::from_secs(300)); }",
        );
        crate::ruff_lint::set_test_ruff_deadline_ms(300);
        // 2026-12-24 flake fix: the probe gets its OWN load-tolerant window.
        // Sharing the 300ms execution window meant a busy machine could time
        // out the version probe itself -> available:false (never reaching the
        // format deadline under test); now the only thing racing the 300ms
        // window is the intentionally-hanging format process.
        crate::ruff_lint::set_test_ruff_probe_deadline_ms(10_000);
        let error = format_content(
            "x=1\n",
            "/w/a.py",
            Some(script.to_str().expect("utf8 path")),
        )
        .expect_err("挂起 format 必须报超时");
        assert!(error.contains("ruff format"), "{error}");
        assert!(error.contains("timed out"), "{error}");
        std::fs::remove_dir_all(&dir).ok();
    }
}
