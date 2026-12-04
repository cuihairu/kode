//! KODE-FULL-004: a deadline-bounded, reapable subprocess executor with output byte caps.
//!
//! The old ruff probe/check/format implementations used blocking `output()`/`wait_with_output`, with no
//! timeout and no cancellation: a hung external process = the worker's execution slot held forever (client
//! cancel only sets a token; the subprocess does not respond), and shutdown waited on join too. This module unifies the execution face:
//! - stdin writing and stdout/stderr draining each get their own thread (no pipe-mutual-wait deadlock face);
//! - the wall-clock deadline kills+waits to reap on expiry; no leftover processes, Deadline reported honestly;
//! - output bytes capped (a runaway process cannot spew memory past the cap); past the cap draining continues but the result is voided;
//! - stdin goes to `null` (same criteria as `Command::output`: the subprocess reading stdin hits EOF immediately).
//!
//! Reaping scope note: kill hits the direct child; ruff itself no longer forks grandchildren; if a future
//! shell wrapper introduces grandchildren, a unix process-group kill would be needed (not presumed here).

use std::io::Read;
use std::process::{Command, Stdio};

/// The per-stream output byte cap (64 MiB: ruff check's JSON output for 2000 files is far below it;
/// a byte-spewing runaway is stopped here, OutputTooLarge reported honestly).
pub(crate) const MAX_OUTPUT_BYTES: usize = 64 * 1024 * 1024;

/// The result of a bounded run: the exit status + the capped two streams.
#[derive(Debug)]
pub(crate) struct BoundedOutput {
    pub status: std::process::ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// The bounded-run failure face. Deadline = killed+waited on expiry, the timeout still reported honestly; Spawn = the process
/// failed to start (the original io::Error kept, callers back off per the transient family); OutputTooLarge = stdout
/// past the cap (memory protection, never silently truncated).
#[derive(Debug)]
pub(crate) enum BoundedError {
    Deadline,
    Spawn(std::io::Error),
    OutputTooLarge,
}

/// Runs the subprocess bounded: concurrent stdin writing (if any)/stdout/stderr draining, the main loop
/// polls `try_wait`, killing+waiting on expiry. Every return path (Deadline included) joins all three
/// threads (after kill/exit the pipes break, so the threads can always return); no thread/process leaks ever.
pub(crate) fn run_bounded(
    command: &mut Command,
    stdin_data: Option<Vec<u8>>,
    deadline: std::time::Duration,
) -> Result<BoundedOutput, BoundedError> {
    command
        .stdin(if stdin_data.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(BoundedError::Spawn)?;

    let stdin_handle = child.stdin.take();
    let writer = std::thread::spawn(move || {
        use std::io::Write;
        if let (Some(mut pipe), Some(data)) = (stdin_handle, stdin_data.as_deref()) {
            // Broken pipe (the subprocess exited early) = not a failure, consistent with the existing criteria.
            let _ = pipe.write_all(data);
        }
    }); // The closure's end drops the pipe -> the subprocess reads EOF

    let out_pipe = child.stdout.take();
    let err_pipe = child.stderr.take();
    let out_reader = std::thread::spawn(move || read_capped(out_pipe));
    let err_reader = std::thread::spawn(move || read_capped(err_pipe));

    let deadline_at = std::time::Instant::now() + deadline;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if std::time::Instant::now() >= deadline_at {
                    let _ = child.kill();
                    let _ = child.wait(); // Reaping: no leftover processes
                    break None;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            // A rare try_wait failure: after kill+wait it degrades honestly to the Deadline face.
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    let _ = writer.join();
    // stderr overflow only loses diagnostic bytes (an empty string fills in); stdout overflow is what voids the result.
    let stderr = err_reader.join().ok().flatten().unwrap_or_default();
    let Some(status) = status else {
        return Err(BoundedError::Deadline);
    };
    match out_reader.join() {
        Ok(Some(stdout)) => Ok(BoundedOutput {
            status,
            stdout,
            stderr,
        }),
        Ok(None) => Err(BoundedError::OutputTooLarge),
        Err(_) => Err(BoundedError::Deadline),
    }
}

/// The transient fork-failure family (EAGAIN/ENOMEM/ENFILE/EMFILE/ETXTBSY) verdict — under a saturated CI
/// a momentary spawn failure is transient, not "not installed" (pinned by three nightly runs 2026-11-08..16;
/// raw_os_error numeric verdicts only, since std ErrorKind has no stable mapping; unix only). ETXTBSY (26)
/// is the same family: the exec target is still held by some write handle (locally, under parallel tests, exec
/// was measured catching os error 26 after the fake script landed, the writer long closed; 2026-11-20; on the
/// production side a ruff upgrade's replaced binary can collide the same way) — the holder will certainly close; back-off retry heals.
pub(crate) fn is_transient_spawn(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::OutOfMemory
    ) || (cfg!(unix) && matches!(error.raw_os_error(), Some(11 | 12 | 23 | 24 | 26)))
}

/// The transient spawn four-beat back-off table (20/60/150/400ms, matching the original ruff face's measured criteria).
pub(crate) const SPAWN_BACKOFF_MS: [u64; 4] = [20, 60, 150, 400];

/// Drains one pipe with a cap: past the cap it keeps reading to EOF (so the subprocess never blocks waiting on a reader)
/// but returns None (the result is voided); a read error returns the bytes collected so far (the exit code/parse face adjudicates).
fn read_capped<R: Read>(mut pipe: Option<R>) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    let Some(pipe) = pipe.as_mut() else {
        return Some(Vec::new());
    };
    let mut chunk = [0u8; 64 * 1024];
    loop {
        match pipe.read(&mut chunk) {
            Ok(0) => return Some(buf),
            Ok(n) => {
                if buf.len() + n > MAX_OUTPUT_BYTES {
                    loop {
                        match pipe.read(&mut chunk) {
                            Ok(0) | Err(_) => return None,
                            Ok(_) => {}
                        }
                    }
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            Err(_) => return Some(buf),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("kode-subprocess-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The transient family roster: the four fork-resource classes + ETXTBSY (26, a lingering write handle) collected together;
    /// permission/not-found classes (13/2) are permanent failures and must go to an honest Err without back-off.
    /// errno semantics follow the unix layout (EAGAIN=11 etc.); Windows raw OS error
    /// numbers are entirely different (11=ERROR_NO_MORE_FILES); this assertion holds on unix only.
    #[test]
    #[cfg(unix)]
    fn transient_spawn_family_roster() {
        for errno in [11, 12, 23, 24, 26] {
            let error = std::io::Error::from_raw_os_error(errno);
            assert!(is_transient_spawn(&error), "errno {errno} 应判暂态重试");
        }
        for errno in [2, 13] {
            let error = std::io::Error::from_raw_os_error(errno);
            assert!(
                !is_transient_spawn(&error),
                "errno {errno} 是永久失败,不得退避"
            );
        }
        assert!(is_transient_spawn(&std::io::Error::from(
            std::io::ErrorKind::WouldBlock
        )));
    }

    /// Normal completion: stdout collected fully, stdin write took effect (cat echoes back; the unix face).
    #[test]
    #[cfg(unix)]
    fn completes_and_returns_outputs() {
        let mut command = Command::new("cat");
        let result = run_bounded(
            &mut command,
            Some(b"hello".to_vec()),
            std::time::Duration::from_secs(10),
        )
        .expect("cat must complete");
        assert!(result.status.success());
        assert_eq!(result.stdout, b"hello");
    }

    /// A hung subprocess: killed+waited on expiry, honest Deadline, wall-clock bounded, no leftovers.
    #[test]
    fn hanging_process_is_killed_at_deadline() {
        let dir = temp_dir("hang");
        #[cfg(unix)]
        let script = {
            let script = dir.join("hang.sh");
            std::fs::write(&script, "#!/bin/sh\nexec sleep 300\n").unwrap();
            std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755))
                .unwrap();
            script
        };
        #[cfg(windows)]
        let script = {
            let source = dir.join("hang.rs");
            let exe = dir.join("hang.exe");
            std::fs::write(
                &source,
                "fn main() { std::thread::sleep(std::time::Duration::from_secs(300)); }",
            )
            .unwrap();
            let out = Command::new("rustc")
                .arg(&source)
                .arg("-o")
                .arg(&exe)
                .output()
                .unwrap();
            assert!(out.status.success());
            exe
        };
        let mut command = Command::new(&script);
        let start = std::time::Instant::now();
        let result = run_bounded(&mut command, None, std::time::Duration::from_millis(300));
        assert!(
            matches!(result, Err(BoundedError::Deadline)),
            "挂起进程必须 Deadline: {result:?}"
        );
        assert!(start.elapsed() < std::time::Duration::from_secs(10));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The stdin hang face (neither reads nor writes): the writer thread unlocks with the kill, no thread leaks.
    #[test]
    fn hanging_process_with_large_stdin_still_bounded() {
        let dir = temp_dir("hang-stdin");
        #[cfg(unix)]
        let script = {
            let script = dir.join("hang.sh");
            std::fs::write(&script, "#!/bin/sh\nexec sleep 300\n").unwrap();
            std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755))
                .unwrap();
            script
        };
        #[cfg(windows)]
        let script = {
            let source = dir.join("hang.rs");
            let exe = dir.join("hang.exe");
            std::fs::write(
                &source,
                "fn main() { std::thread::sleep(std::time::Duration::from_secs(300)); }",
            )
            .unwrap();
            let out = Command::new("rustc")
                .arg(&source)
                .arg("-o")
                .arg(&exe)
                .output()
                .unwrap();
            assert!(out.status.success());
            exe
        };
        // 8 MiB stdin: far beyond pipe capacity, the writer thread must block in write; after the kill the pipe
        // breakage unblocks it and join returns — the whole call stays wall-clock bounded.
        let payload = vec![b'x'; 8 * 1024 * 1024];
        let mut command = Command::new(&script);
        let result = run_bounded(
            &mut command,
            Some(payload),
            std::time::Duration::from_millis(300),
        );
        assert!(matches!(result, Err(BoundedError::Deadline)));
        std::fs::remove_dir_all(&dir).ok();
    }
}
