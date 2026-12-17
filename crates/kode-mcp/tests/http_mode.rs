//! Streamable HTTP transport end-to-end (MCP-HTTP-002,
//! docs/design/mcp-http-transport.md). Pins the acceptance face with the real
//! binary and a raw HTTP/1.1 client (the "curl" face of the design doc):
//! - initialize handshake succeeds over POST /mcp with a bearer token;
//! - a missing/wrong token gets 401 before the MCP face sees anything;
//! - `--http` without `--token` refuses to start (no open server);
//! - a fixed port that is already taken exits non-zero (no drift);
//! - a non-loopback bind address refuses to start (127.0.0.1 hard rule);
//! - `--probe` + `--http` are mutually exclusive.
//!
//! The client is a hand-rolled HTTP/1.1 POST over TcpStream (Connection:
//! close, so read-to-end terminates): no new dev-dependency for one probe,
//! and the JSON response shape (`json_response(true)`) keeps the assertion a
//! plain substring check instead of SSE parsing.

use std::path::PathBuf;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use std::process::Stdio;

use tokio::process::Command;

const TOKEN: &str = "test-token-abc123";
const READY_PREFIX: &str = "KODE_MCP_HTTP_READY addr=";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

fn demo_assets_root() -> PathBuf {
    let mut p = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    p.pop();
    p.pop();
    p.push("templates/assets");
    p
}

fn initialize_body() -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "kode-mcp-http-test", "version": "0.0.0"}
        }
    })
    .to_string()
}

/// Spawn `kode-mcp --http 127.0.0.1:0 --token <TOKEN>` and wait for the
/// READY line; returns the post-bind address plus the child (kill_on_drop).
async fn spawn_http_ready() -> (String, tokio::process::Child) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_kode-mcp"))
        .arg("--http")
        .arg("127.0.0.1:0")
        .arg("--token")
        .arg(TOKEN)
        .arg(demo_assets_root())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn kode-mcp --http");
    let stderr = child.stderr.take().expect("piped stderr");
    let mut lines = BufReader::new(stderr).lines();
    let deadline = tokio::time::Instant::now() + REQUEST_TIMEOUT;
    let addr = loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let line = tokio::time::timeout(remaining, lines.next_line())
            .await
            .expect("timed out waiting for the READY line")
            .expect("stderr read failed")
            .expect("stderr closed before the READY line");
        if let Some(rest) = line.strip_prefix(READY_PREFIX) {
            break rest.to_string();
        }
    };
    (addr, child)
}

/// Raw HTTP/1.1 POST to `{addr}/mcp`; returns (status line code, full text).
async fn post_mcp(addr: &str, token: Option<&str>, body: &str) -> (u16, String) {
    let mut stream = tokio::time::timeout(REQUEST_TIMEOUT, TcpStream::connect(addr))
        .await
        .expect("timed out connecting")
        .expect("connect to the HTTP server");
    let auth = token
        .map(|value| format!("Authorization: Bearer {value}\r\n"))
        .unwrap_or_default();
    let request = format!(
        "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nAccept: application/json, text/event-stream\r\nContent-Type: application/json\r\n{auth}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    tokio::time::timeout(REQUEST_TIMEOUT, stream.write_all(request.as_bytes()))
        .await
        .expect("timed out writing the request")
        .expect("write the request");
    let mut buffer = Vec::new();
    tokio::time::timeout(REQUEST_TIMEOUT, stream.read_to_end(&mut buffer))
        .await
        .expect("timed out reading the response")
        .expect("read the response");
    let text = String::from_utf8_lossy(&buffer).to_string();
    let status = text
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .unwrap_or(0);
    (status, text)
}

#[tokio::test]
async fn http_answers_initialize_with_bearer_token() {
    let (addr, _child) = spawn_http_ready().await;
    let (status, text) = post_mcp(&addr, Some(TOKEN), &initialize_body()).await;
    assert_eq!(status, 200, "initialize must succeed, got: {text}");
    assert!(
        text.contains("serverInfo"),
        "initialize result must carry serverInfo, got: {text}"
    );
}

#[tokio::test]
async fn http_rejects_missing_and_wrong_tokens_with_401() {
    let (addr, _child) = spawn_http_ready().await;
    let (status, _) = post_mcp(&addr, None, &initialize_body()).await;
    assert_eq!(status, 401, "a request without a token must get 401");
    let (status, _) = post_mcp(&addr, Some("not-the-token"), &initialize_body()).await;
    assert_eq!(status, 401, "a request with a wrong token must get 401");
}

async fn assert_non_zero_exit(mut child: tokio::process::Child, scenario: &str) {
    let output = tokio::time::timeout(REQUEST_TIMEOUT, child.wait())
        .await
        .expect("timed out waiting for the refusal exit")
        .expect("wait on the child");
    assert!(
        !output.success(),
        "{scenario} must refuse to start with a non-zero exit"
    );
}

#[tokio::test]
async fn http_without_token_refuses_to_start() {
    let child = Command::new(env!("CARGO_BIN_EXE_kode-mcp"))
        .arg("--http")
        .arg("127.0.0.1:0")
        .arg(demo_assets_root())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn kode-mcp without --token");
    assert_non_zero_exit(child, "--http without --token").await;
}

#[tokio::test]
async fn http_fixed_port_conflict_exits_non_zero() {
    // Hold a listener so the server's bind on the same port must fail.
    let holder = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind a port to hold");
    let taken = holder.local_addr().expect("holder address");
    let child = Command::new(env!("CARGO_BIN_EXE_kode-mcp"))
        .arg("--http")
        .arg(taken.to_string())
        .arg("--token")
        .arg(TOKEN)
        .arg(demo_assets_root())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn kode-mcp on a taken port");
    assert_non_zero_exit(child, "fixed port already taken").await;
    drop(holder);
}

#[tokio::test]
async fn http_refuses_non_loopback_bind() {
    let child = Command::new(env!("CARGO_BIN_EXE_kode-mcp"))
        .arg("--http")
        .arg("0.0.0.0:0")
        .arg("--token")
        .arg(TOKEN)
        .arg(demo_assets_root())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn kode-mcp on 0.0.0.0");
    assert_non_zero_exit(child, "non-loopback bind address").await;
}

#[tokio::test]
async fn probe_and_http_are_mutually_exclusive() {
    let child = Command::new(env!("CARGO_BIN_EXE_kode-mcp"))
        .arg("--probe")
        .arg("--http")
        .arg("127.0.0.1:0")
        .arg("--token")
        .arg(TOKEN)
        .arg(demo_assets_root())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn kode-mcp with --probe --http");
    assert_non_zero_exit(child, "--probe with --http").await;
}
