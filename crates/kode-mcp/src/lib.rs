//! kode-mcp: expose the def knowledge base to AI agents (MCP-001).

mod bounded_scan;
pub mod code_index;
pub mod config_catalog;
pub mod config_qa;
pub mod docs_index;
pub mod explain;
pub mod extract;
mod http;
pub mod fts;
pub mod git_state;
pub mod kb;
pub mod kb_index;
pub mod nodes;
pub mod protocol_frame;
pub mod read_node;
pub mod semantic_model;
pub mod server;
pub mod store;
pub mod vector_index;

pub use http::{serve as serve_http, READY_LINE_PREFIX};
pub use kb::{AssetKnowledge, ParsedDef};
pub use server::{run_http, run_stdio, run_stdio_probe, KodeMcpServer};
