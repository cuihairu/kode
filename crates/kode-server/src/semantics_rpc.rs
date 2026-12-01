//! Semantics engine RPC wiring (KSEM-CELL-04 key completion face): connects the pure library queries of [`crate::semantics`]
//! to the `$/kode/rpc` registry (stateless handler: TS supplies the def universe per request,
//! same criteria as `$/kode/lint/analyzeDef` -- the def data flow TS -> Rust is supplied per request,
//! the engine neither scans the disk nor caches). See [`crate::semantics::query`] for the consumption boundary protocol.
//!
//! `$/kode/semantics/cellDataKeys` {entity, defs:[{name,text}]} →
//! {entity, status, keys:[{key,kind,typeLabel,sourceFile,sourceLine}]}:
//! - entity unresolvable (the entity is not in defs) -> empty keys, nothing fabricated;
//! - defs lack the parent/interface/component types -> the corresponding contribution is absent (honest; TS owns closure completeness);
//! - script universe not supplied -> status=script-unknown (the key set is unrelated to the script face).

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::rpc::RpcRegistry;
use crate::semantics::cell::CellDataShape;
use crate::semantics::store::{Build, ProjectDefResolver, SnapshotStore};
use kode_types::TypeGraph;
use kode_vfs::store::{DocumentKey, RootId};
use kode_vfs::uri::CanonicalUri;

pub fn register(reg: &mut RpcRegistry) {
    reg.register("$/kode/semantics/cellDataKeys", handle_cell_data_keys);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CellDataKeysParams {
    entity: String,
    #[serde(default)]
    defs: Vec<DefSource>,
}

#[derive(Deserialize)]
struct DefSource {
    name: String,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CellDataKeysResponse {
    entity: String,
    status: &'static str,
    keys: Vec<crate::semantics::cell::CellDataKeyView>,
}

fn handle_cell_data_keys(params: Value) -> Result<Value, String> {
    let p: CellDataKeysParams =
        serde_json::from_value(params).map_err(|e| format!("bad params: {e}"))?;
    let root = RootId(0);
    let mut defs = SnapshotStore::new();
    for (i, d) in p.defs.iter().enumerate() {
        let key = DocumentKey::new(
            root,
            CanonicalUri::from_path(&format!("/defs/{}.def", d.name)),
        );
        defs.commit(Build::new(
            key,
            (i + 1) as i64,
            kode_parser::parse_def(&d.text),
        ));
    }
    let resolver = ProjectDefResolver::new(&defs);
    let Some(own) = crate::semantics::snapshot::DefResolver::resolve(
        &resolver,
        crate::semantics::snapshot::ReferenceKind::Entity,
        &p.entity,
    ) else {
        // the entity def is not in the supplied universe: keys empty, nothing fabricated (response-level state, not CellDataStatus).
        return serde_json::to_value(CellDataKeysResponse {
            entity: p.entity,
            status: "entity-missing",
            keys: Vec::new(),
        })
        .map_err(|e| format!("encode: {e}"));
    };
    let g = TypeGraph::new();
    let shape = CellDataShape::build(own, &resolver, &g, root, &p.entity, None);
    serde_json::to_value(CellDataKeysResponse {
        entity: p.entity,
        status: shape.status.as_str(),
        keys: shape.key_views(),
    })
    .map_err(|e| format!("encode: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keys_include_all_three_faces() {
        let params = json!({
            "entity": "Avatar",
            "defs": [
                {"name": "Avatar", "text": "<root><Properties><hp><Type>UINT16</Type><Flags>CELL_PUBLIC</Flags></hp></Properties><Components><weapon><Type>Weapon</Type></weapon></Components></root>"},
                {"name": "Weapon", "text": "<root><Properties><ammo><Type>UINT32</Type><Flags>CELL_PRIVATE</Flags></ammo><skin><Type>STRING</Type><Flags>BASE</Flags></skin></Properties></root>"}
            ]
        });
        let v = handle_cell_data_keys(params).unwrap();
        let keys = v["keys"].as_array().unwrap();
        let kinds: Vec<(&str, &str)> = keys
            .iter()
            .map(|k| {
                (
                    k["key"].as_str().unwrap(),
                    k["kind"]["kind"].as_str().unwrap(),
                )
            })
            .collect();
        assert!(kinds.contains(&("hp", "defField")), "def 字段面: {kinds:?}");
        assert!(
            kinds.contains(&("position", "builtin")),
            "内建键面: {kinds:?}"
        );
        assert!(
            kinds.contains(&("weapon", "componentSlot")),
            "组件槽面: {kinds:?}"
        );
        // component slot type label = component type name.
        let weapon = keys.iter().find(|k| k["key"] == "weapon").unwrap();
        assert_eq!(weapon["typeLabel"], "Weapon");
    }

    #[test]
    fn component_slot_excludes_non_cell_fields() {
        let params = json!({
            "entity": "Avatar",
            "defs": [
                {"name": "Avatar", "text": "<root><Components><weapon><Type>Weapon</Type></weapon></Components></root>"},
                {"name": "Weapon", "text": "<root><Properties><ammo><Type>UINT32</Type><Flags>CELL_PRIVATE</Flags></ammo><skin><Type>STRING</Type><Flags>BASE</Flags></skin></Properties></root>"}
            ]
        });
        // fields under a component slot are not in the top-level key universe (nested face); the top level only has the slot name.
        let v = handle_cell_data_keys(params).unwrap();
        let keys: Vec<&str> = v["keys"]
            .as_array()
            .unwrap()
            .iter()
            .map(|k| k["key"].as_str().unwrap())
            .collect();
        assert_eq!(
            keys,
            ["position", "direction", "weapon"],
            "顶层=内建键+槽;组件字段在嵌套面"
        );
    }

    #[test]
    fn entity_missing_keys_empty_no_fabrication() {
        let params = json!({"entity": "Ghost", "defs": []});
        let v = handle_cell_data_keys(params).unwrap();
        assert_eq!(v["keys"].as_array().unwrap().len(), 0);
        assert_eq!(
            v["status"], "entity-missing",
            "实体不在宇宙 → 响应级状态,不冒充无部件"
        );
    }

    #[test]
    fn malformed_params_is_error_not_panic() {
        assert!(handle_cell_data_keys(json!({"defs": "nope"})).is_err());
        assert!(handle_cell_data_keys(json!(null)).is_err());
    }
}
