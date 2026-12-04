//! kode-mcp bin: stdio MCP server (default) or Streamable HTTP server
//! (--http, MCP-HTTP-002; docs/design/mcp-http-transport.md).
//!
//! Arguments: [--probe] [--http 127.0.0.1:<port> --token <hex>] [asset root]
//! (defaults to the current directory); remaining arguments = extra knowledge
//! paths (search_docs collects `.md` files here plus under the asset root,
//! e.g. game configuration specs).
//! `--probe`: liveness mode (skips corpus loading, serves the handshake face
//! only; used by the extension health probe). stdio only: --probe and --http
//! are mutually exclusive.
//! `--http` + `--token`: Streamable HTTP transport on the loopback address
//! with mandatory bearer auth; a fixed port that is already taken fails with
//! a non-zero exit (no drift), and one `KODE_MCP_HTTP_READY addr=<local>`
//! line goes to stderr once the listener is bound.

use std::path::PathBuf;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut probe = false;
    let mut http_addr: Option<std::net::SocketAddr> = None;
    let mut token: Option<String> = None;
    let mut positional: Vec<PathBuf> = Vec::new();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--probe" => probe = true,
            "--http" => {
                let value = args
                    .next()
                    .ok_or("--http requires an address (127.0.0.1:<port>)")?;
                http_addr = Some(value.parse().map_err(|error| {
                    format!("invalid --http address {value:?}: {error}")
                })?);
            }
            "--token" => {
                token = Some(args.next().ok_or("--token requires a value")?);
            }
            _ => positional.push(PathBuf::from(arg)),
        }
    }
    let mut positional = positional.into_iter();
    let root = positional.next().unwrap_or_else(|| PathBuf::from("."));
    let extra_paths: Vec<PathBuf> = positional.collect();
    if probe && http_addr.is_some() {
        return Err("--probe serves stdio only; --http and --probe are mutually exclusive".into());
    }
    if let Some(addr) = http_addr {
        let token = token
            .filter(|value| !value.is_empty())
            .ok_or("--http requires a bearer token (--token <hex>; refusing an open server)")?;
        return kode_mcp::run_http(root, extra_paths, addr, token).await;
    }
    if probe {
        kode_mcp::run_stdio_probe(root, extra_paths).await
    } else {
        kode_mcp::run_stdio(root, extra_paths).await
    }
}
