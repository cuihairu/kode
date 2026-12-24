//! Flow-sensitive `self.<attr>` type RPC face (RUST-MIGRATION-AUDIT-006 B1 lane batch 1,
//! LANG-NAR-1): thin registration of `$/kode/python/selfAttributeFlow`; the engine body is
//! [`kode_python::self_flow`](kode_python::self_flow)(TS
//! a verbatim port of selfAttributeFlowTypes.ts). This file only shapes parameters/responses.
//!
//! Contract (same shape as the TS pure function):
//! - input `{lines: string[], queryLine, attr, versionKey?}`: lines = the caller's
//!   line array as is (the inlay path passes the product of `getText().split(/\r?\n/)`, the diagnostics path passes masked lines;
//!   Rust neither masks again nor splits lines), queryLine/line numbers 0-based, attr is the attribute name,
//!   versionKey = the opaque cache key produced by TS flowVersionKeyForDocument (default =
//!   parse now, no cache);
//! - output `{flow: null | {types: string[], annotation: string|null,
//!   hasNone, narrowed}}`: types sorted ascending, deduplicated; annotation joined with ` | ` or null
//!   (types empty); illegal input (attr empty / query line out of range / queryLine negative) -> flow:null,
//!   aligned verbatim with TS inferSelfAttributeFlow returning null;
//! - this face replaces the old "flow evidence stays TS single-source" criteria (attribute_none.rs header updated in sync);
//!   the TS engine is kept as fallback (kbengine.core.backend=ts kill-switch semantics unchanged).

use serde::Deserialize;
use serde_json::{json, Value};

use kode_python::self_flow::{infer_self_attribute_flow, infer_self_attribute_flow_batch, SelfAttributeFlow};

use crate::rpc::RpcRegistry;

pub fn register(reg: &mut RpcRegistry) {
    reg.register("$/kode/python/selfAttributeFlow", self_attribute_flow);
    reg.register("$/kode/python/selfAttributeFlowBatch", self_attribute_flow_batch);
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct SelfAttributeFlowParams {
    /// The caller's line array as is (no masking / no splitting)
    lines: Vec<String>,
    /// 0-based query line (negative is illegal -> flow null)
    query_line: i64,
    /// Attribute name (empty -> flow null)
    attr: String,
    /// LRU parse cache key (opaque string; no cache by default)
    version_key: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SelfAttributeFlowPayload {
    types: Vec<String>,
    annotation: Option<String>,
    has_none: bool,
    narrowed: bool,
}

fn self_attribute_flow(params: Value) -> Result<Value, String> {
    let params: SelfAttributeFlowParams =
        serde_json::from_value(params).map_err(|err| err.to_string())?;
    let flow = if params.query_line < 0 {
        None
    } else {
        let lines: Vec<Vec<u16>> = params
            .lines
            .iter()
            .map(|line| line.encode_utf16().collect())
            .collect();
        // RUST-072: cancellation (Err) is settled by the worker as -32800 per the cancellation table, passed through here.
        infer_self_attribute_flow(
            &lines,
            params.query_line as usize,
            &params.attr.encode_utf16().collect::<Vec<u16>>(),
            params.version_key.as_deref(),
        )?
        .map(
            |SelfAttributeFlow {
                 types,
                 annotation,
                 has_none,
                 narrowed,
             }| {
                SelfAttributeFlowPayload {
                    types,
                    annotation,
                    has_none,
                    narrowed,
                }
            },
        )
    };
    Ok(json!({ "flow": flow }))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct SelfAttributeFlowBatchItem {
    query_line: i64,
    attr: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct SelfAttributeFlowBatchParams {
    /// The caller's line array as is (no masking / no splitting)
    lines: Vec<String>,
    /// Query items sharing this ONE document payload (the inlay path's
    /// distinct self.<attr> properties of a single document)
    items: Vec<SelfAttributeFlowBatchItem>,
    /// LRU parse cache key (opaque string; no cache by default)
    version_key: Option<String>,
}

/// Batch face (2026-12-24 perf report): the inlay path issued one
/// full-document RPC per distinct self.<attr> property — O(properties x
/// document size) of JSON + UTF-16 transfer per inlay pass. One parse, N
/// query items, per-item flow:null semantics identical to the single face.
fn self_attribute_flow_batch(params: Value) -> Result<Value, String> {
    let params: SelfAttributeFlowBatchParams =
        serde_json::from_value(params).map_err(|err| err.to_string())?;
    let lines: Vec<Vec<u16>> = params
        .lines
        .iter()
        .map(|line| line.encode_utf16().collect())
        .collect();
    let items: Vec<(usize, Vec<u16>)> = params
        .items
        .iter()
        .map(|item| {
            (
                // negative query line = illegal input -> flow:null (usize::MAX
                // always fails the helper's out-of-range check), mirroring the
                // single face's `query_line < 0` arm instead of clamping to 0
                if item.query_line < 0 {
                    usize::MAX
                } else {
                    item.query_line as usize
                },
                item.attr.encode_utf16().collect::<Vec<u16>>(),
            )
        })
        .collect();
    // RUST-072: cancellation (Err) is settled by the worker as -32800 per the cancellation table, passed through here.
    let flows = infer_self_attribute_flow_batch(&lines, &items, params.version_key.as_deref())?;
    let payloads: Vec<Value> = flows
        .into_iter()
        .map(|flow| match flow {
            Some(SelfAttributeFlow {
                types,
                annotation,
                has_none,
                narrowed,
            }) => json!(SelfAttributeFlowPayload {
                types,
                annotation,
                has_none,
                narrowed,
            }),
            None => Value::Null,
        })
        .collect();
    Ok(json!({ "flows": payloads }))
}
