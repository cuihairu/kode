//! Streamable HTTP transport (MCP-HTTP-002, docs/design/mcp-http-transport.md):
//! hosts `KodeMcpServer` behind axum + rmcp's `StreamableHttpService` with a
//! mandatory bearer token. The tool face is the same pure server as stdio --
//! only the transport differs.
//!
//! Host validation (DNS rebinding) is rmcp's own: the default
//! `allowed_hosts` accepts loopback names only. Auth is a layer here because
//! rmcp's bearer/oauth2 faces are heavier than this feature needs (loopback +
//! static token).

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{header::AUTHORIZATION, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use rmcp::transport::streamable_http_server::{
    session::local::LocalSessionManager, StreamableHttpService, StreamableHttpServerConfig,
};
use tokio_util::sync::CancellationToken;

/// Readiness line prefix the extension waits on before registering the HTTP
/// definition. The actual (post-bind) address follows as `addr=<ip>:<port>`;
/// with `--http 127.0.0.1:0` the port is OS-assigned and only this line
/// reports it.
pub const READY_LINE_PREFIX: &str = "KODE_MCP_HTTP_READY";

/// Length-agnostic "front load then fold" comparison: compares every byte
/// (no early return on mismatch) so the guard does not leak how many leading
/// token bytes matched.
fn bearer_matches(expected: &str, header_value: &str) -> bool {
    // An empty token is never a valid configuration (run_http refuses one);
    // matching everything would silently turn a misconfigured server open.
    if expected.is_empty() {
        return false;
    }
    let mut header_bytes = header_value.as_bytes();
    let prefix = b"Bearer ";
    if header_bytes.len() < prefix.len() || &header_bytes[..prefix.len()] != prefix {
        return false;
    }
    header_bytes = &header_bytes[prefix.len()..];
    let expected_bytes = expected.as_bytes();
    let mut diff = header_bytes.len() ^ expected_bytes.len();
    let scope = header_bytes.len().max(expected_bytes.len());
    for i in 0..scope {
        let a = header_bytes.get(i).copied().unwrap_or(0);
        let b = expected_bytes.get(i).copied().unwrap_or(0);
        diff |= (a ^ b) as usize;
    }
    diff == 0
}

/// Bearer gate in front of the rmcp service: anything without exactly
/// `Authorization: Bearer <token>` gets 401 before the MCP face sees it.
async fn auth_guard(
    State(token): State<Arc<String>>,
    request: Request,
    next: Next,
) -> Response {
    let matches = request
        .headers()
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(|value| bearer_matches(&token, value))
        .unwrap_or(false);
    if matches {
        next.run(request).await
    } else {
        (StatusCode::UNAUTHORIZED, "missing or invalid bearer token").into_response()
    }
}

/// Serve `server` over Streamable HTTP on `addr` until interrupted. The
/// caller (run_http) has already validated loopback + token.
///
/// Session/response shape: `legacy_session_mode(false)` + `json_response`
/// so a plain POST gets an `application/json` answer -- the shape external
/// agent configs and the curl acceptance face rely on. SSE stays available
/// for clients that negotiate it.
pub async fn serve(
    server: crate::server::KodeMcpServer,
    addr: std::net::SocketAddr,
    token: String,
) -> Result<(), Box<dyn std::error::Error>> {
    let shutdown = CancellationToken::new();
    let service_token = shutdown.child_token();
    let service = StreamableHttpService::new(
        move || Ok(server.clone()),
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default()
            .with_legacy_session_mode(false)
            .with_json_response(true)
            .with_cancellation_token(service_token),
    );
    let router = axum::Router::new()
        .nest_service("/mcp", service)
        .layer(axum::middleware::from_fn_with_state(
            Arc::new(token),
            auth_guard,
        ));
    // Port already taken (fixed-port mode) fails here and propagates out of
    // main as a non-zero exit: no drift, by design.
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let local = listener.local_addr()?;
    eprintln!("{READY_LINE_PREFIX} addr={local}");
    let runner = shutdown.clone();
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        runner.cancel();
    });
    axum::serve(listener, router)
        .with_graceful_shutdown(async move { shutdown.cancelled().await })
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::bearer_matches;

    #[test]
    fn bearer_matches_accepts_exact_token() {
        assert!(bearer_matches("abc123", "Bearer abc123"));
    }

    #[test]
    fn bearer_matches_rejects_wrong_shape_and_value() {
        assert!(!bearer_matches("abc123", "abc123"));
        assert!(!bearer_matches("abc123", "bearer abc123"));
        assert!(!bearer_matches("abc123", "Bearer abc124"));
        assert!(!bearer_matches("abc123", "Bearer abc1234"));
        assert!(!bearer_matches("abc123", ""));
        assert!(!bearer_matches("", "Bearer "));
    }
}
