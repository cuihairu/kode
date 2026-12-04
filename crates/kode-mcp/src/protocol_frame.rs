//! Protocol frame structure rendering (KODE-MCP-KB-001 3): the `protocol_frame` tool.
//!
//! resolves def method parameters / types.xml types through kode-server wire_codec (same lineage as C-15), rendering
//! into [`WireLayout`], rendered as a per-field wire layout tree (type / byte width / offset / nesting), answering "what does the wire
//! frame structure look like". This is the frame-structure face of request 3 ("data frame after protocol parsing"); byte samples
//! are handled by the existing `encode_decode_sample` (this face only draws structure, it does not encode values).
//!
//! Offset semantics (honest): `offset` is the byte offset relative to the **direct parent container origin**, and is available only when every
//! preceding field on the path is fixed-length (dynamic type → null). When the container itself has no fixed size, its child
//! field offsets stay relative to that container origin and are not converted to frame-absolute offsets (avoiding fake precision).

use kode_server::wire_codec::{WireLayout, WireSchema};
use serde_json::{json, Value};

use crate::kb::AssetKnowledge;

/// Scalar fixed-length line width (bytes); dynamic types (None).
/// FIXED_DICT is fixed-length only when all fields are fixed-length (recursive), otherwise dynamic — nested all-fixed-length dicts are no longer
/// misjudged as dynamic and inflating unknown offsets.
fn fixed_size(layout: &WireLayout) -> Option<usize> {
    Some(match layout {
        WireLayout::U8 | WireLayout::I8 | WireLayout::Bool => 1,
        WireLayout::U16 | WireLayout::I16 => 2,
        WireLayout::U32 | WireLayout::I32 | WireLayout::F32 => 4,
        WireLayout::U64 | WireLayout::I64 | WireLayout::F64 => 8,
        WireLayout::Vec2 => 8,
        WireLayout::Vec3 => 12,
        WireLayout::Vec4 => 16,
        WireLayout::EntityCall => 16,
        WireLayout::FixedDict(fields) => {
            let mut total = 0usize;
            for f in fields {
                total += fixed_size(&f.layout)?;
            }
            return Some(total);
        }
        _ => return None, // Str/Unicode/Blob/Py*/Array: dynamic
    })
}

fn kind_of(layout: &WireLayout) -> &'static str {
    match layout {
        WireLayout::U8 => "UINT8",
        WireLayout::U16 => "UINT16",
        WireLayout::U32 => "UINT32",
        WireLayout::U64 => "UINT64",
        WireLayout::I8 => "INT8",
        WireLayout::I16 => "INT16",
        WireLayout::I32 => "INT32",
        WireLayout::I64 => "INT64",
        WireLayout::F32 => "FLOAT",
        WireLayout::F64 => "DOUBLE",
        WireLayout::Bool => "BOOL",
        WireLayout::Str => "STRING",
        WireLayout::Unicode => "UNICODE",
        WireLayout::Blob => "BLOB",
        WireLayout::Py => "PYTHON",
        WireLayout::PyDict => "PY_DICT",
        WireLayout::PyTuple => "PY_TUPLE",
        WireLayout::PyList => "PY_LIST",
        WireLayout::EntityCall => "ENTITYCALL",
        WireLayout::Vec2 => "VECTOR2",
        WireLayout::Vec3 => "VECTOR3",
        WireLayout::Vec4 => "VECTOR4",
        WireLayout::Array(_) => "ARRAY",
        WireLayout::FixedDict(_) => "FIXED_DICT",
    }
}

/// Renders the layout tree: `name` field name; `offset` = offset relative to the parent container origin (only computable when all preceding fields are
/// fixed-length; otherwise None). Returns (node, end offset of this container).
fn render_layout(layout: &WireLayout, name: &str, offset: Option<usize>) -> (Value, Option<usize>) {
    let size = fixed_size(layout);
    let mut node = json!({
        "name": name,
        "kind": kind_of(layout),
        "size": size,          // null = dynamic (length prefix / variable length)
        "offset": offset,      // null = offset not precisely computable
    });
    match layout {
        WireLayout::Array(elem) => {
            node["lengthPrefix"] = json!(true);
            let (el, _) = render_layout(elem, "[element]", None);
            node["element"] = el;
            // Dynamic container: end offset unknown.
            (node, None)
        }
        WireLayout::FixedDict(fields) => {
            // Child field offsets are relative to this container origin (0-based), independent of the container's own position; preceding
            // fields that grow variable-length make later offsets uncomputable (no fake precision).
            let mut off = Some(0usize);
            let mut children = Vec::new();
            for field in fields {
                let (child, end) = render_layout(&field.layout, &field.name, off);
                children.push(child);
                off = end; // None propagation: subsequent field offsets uncomputable
            }
            node["fields"] = Value::Array(children);
            // Container end (relative to parent) = own offset + internal total length; only when all fields are
            // fixed-length and its own position is known.
            let end = if fields.iter().all(|f| fixed_size(&f.layout).is_some()) {
                let total: usize = fields.iter().filter_map(|f| fixed_size(&f.layout)).sum();
                offset.map(|o| o + total)
            } else {
                None
            };
            (node, end)
        }
        _ => {
            // Fixed-length field: end = start + size; unknown start (variable-length predecessor) → end also unknown
            // (never `offset.unwrap_or(0)` fabricating a fake-precision absolute offset).
            let end = match (size, offset) {
                (Some(s), Some(o)) => Some(o + s),
                _ => None,
            };
            (node, end)
        }
    }
}

/// Method parameter type token (first word of `<Arg> UINT32 </Arg>`; empty-argument fallback STRING).
fn arg_type_token(arg: &str) -> &str {
    arg.split_whitespace().next().unwrap_or("STRING")
}

/// `protocol_frame`: draws the protocol frame structure. Three entry points:
/// - `typeName`: resolves the layout of a types.xml/alias.xml type directly.
/// - `entity` + `method`: the frame structure of each parameter of that entity's remote method (any section).
///
/// No entry point → Err. `typeName` takes precedence over entity+method.
pub fn protocol_frame(
    kb: &AssetKnowledge,
    type_name: Option<&str>,
    entity: Option<&str>,
    method: Option<&str>,
    section: Option<&str>,
) -> Result<Value, String> {
    let resolver = WireSchema::from_sources(
        kb.types_text.as_deref().unwrap_or(""),
        kb.alias_text.as_deref().unwrap_or(""),
    );
    if let Some(type_name) = type_name {
        let layout = resolver
            .resolve(type_name)
            .map_err(|e| format!("{type_name}: {e}"))?;
        let (root, _) = render_layout(&layout, type_name, Some(0));
        return Ok(json!({ "type": type_name, "layout": root }));
    }
    let entity = entity.ok_or("missing argument: entity (or typeName)")?;
    let method = method.ok_or("missing argument: method (or typeName)")?;
    let def = kb
        .defs
        .get(entity)
        .ok_or_else(|| format!("entity not found: {entity}"))?;
    let sections: [(&str, &[kode_parser::model::MethodDef]); 3] = [
        ("BaseMethods", &def.model.base_methods),
        ("CellMethods", &def.model.cell_methods),
        ("ClientMethods", &def.model.client_methods),
    ];
    let (section, m) = match section {
        // Explicit section filter: disambiguates same-named methods across sections.
        Some(sec) => {
            let matched = sections
                .iter()
                .find(|(name, _)| *name == sec)
                .ok_or_else(|| {
                    format!("unknown section: {sec} (expected BaseMethods | CellMethods | ClientMethods)")
                })?;
            let m = matched
                .1
                .iter()
                .find(|m| m.name == method)
                .ok_or_else(|| format!("method not found: {entity}.{method} in {sec}"))?;
            (matched.0, m)
        }
        // No section given: take the first in Base/Cell/Client order (honestly reported).
        None => {
            let matched = sections
                .iter()
                .find(|(_, list)| list.iter().any(|m| m.name == method))
                .ok_or_else(|| format!("method not found: {entity}.{method}"))?;
            let m = matched
                .1
                .iter()
                .find(|m| m.name == method)
                .expect("method present");
            (matched.0, m)
        }
    };
    let mut fields = Vec::new();
    let mut off = Some(0usize);
    for arg in &m.args {
        let tok = arg_type_token(arg);
        let layout = resolver
            .resolve(tok)
            .map_err(|e| format!("arg {arg:?}: {e}"))?;
        let (field, end) = render_layout(&layout, tok, off);
        fields.push(field);
        off = end; // Accumulated frame-body offset (computable only when all fields are fixed-length)
    }
    Ok(json!({
        "frame": format!("{entity}.{method}"),
        "section": section,
        "argCount": fields.len(),
        "fields": fields,
        "source": { "file": def.rel_path, "line": m.line },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kb() -> AssetKnowledge {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("tests/fixtures/kbengine-demo-assets");
        AssetKnowledge::load(&root)
    }

    #[test]
    fn resolves_type_to_fixed_dict_layout() {
        let k = kb();
        // SKILL_SLOT is a FIXED_DICT in types.xml (note SKILL_SLOT_DATA is the
        // Python module path of the implementedBy, not a type name).
        let out = protocol_frame(&k, Some("SKILL_SLOT"), None, None, None).expect("frame");
        assert_eq!(out["type"], "SKILL_SLOT");
        assert_eq!(out["layout"]["kind"], "FIXED_DICT");
        assert!(!out["layout"]["fields"].as_array().unwrap().is_empty());
        // slot_list is ARRAY of UINT32 (length-prefixed dynamic); count is UINT32 fixed-length.
        let fields = out["layout"]["fields"].as_array().unwrap();
        let slot = fields
            .iter()
            .find(|f| f["name"] == "slot_list")
            .expect("slot_list");
        assert_eq!(slot["kind"], "ARRAY");
        assert_eq!(slot["size"], Value::Null); // dynamic
        let count = fields.iter().find(|f| f["name"] == "count").expect("count");
        assert_eq!(count["size"], 4);
    }

    #[test]
    fn method_frame_resolves_args_with_offsets() {
        let k = kb();
        // Account.reqCreateAvatar two parameters (DEMO-GAME-069 race choice): STRING (length-prefixed dynamic) + UINT8.
        let out = protocol_frame(&k, None, Some("Account"), Some("reqCreateAvatar"), None)
            .expect("frame");
        assert_eq!(out["frame"], "Account.reqCreateAvatar");
        assert_eq!(out["argCount"], 2);
        assert_eq!(out["fields"][0]["name"], "STRING");
        assert_eq!(out["fields"][0]["offset"], 0);
        assert_eq!(out["fields"][0]["size"], Value::Null); // STRING dynamic
        assert_eq!(out["fields"][1]["name"], "UINT8");
        // Predecessor is variable-length STRING: offset not computable (never fake precision), fixed size 1 byte.
        assert_eq!(out["fields"][1]["offset"], Value::Null);
        assert_eq!(out["fields"][1]["size"], 1);
    }

    #[test]
    fn missing_method_is_error() {
        let k = kb();
        assert!(protocol_frame(&k, None, Some("Account"), Some("NoSuch"), None).is_err());
    }

    // ---- Offset honesty (prove-red: the old code's `offset.unwrap_or(0)` fabricated fake precision
    //      after variable-length fields; dict child fields were assigned the container's own offset). ----
    #[test]
    fn offset_after_variable_length_is_not_falsely_precise() {
        use kode_server::wire_codec::{WireField, WireLayout};
        let layout = WireLayout::FixedDict(vec![
            WireField {
                name: "s".into(),
                layout: WireLayout::Str,
            },
            WireField {
                name: "a".into(),
                layout: WireLayout::U32,
            },
            WireField {
                name: "b".into(),
                layout: WireLayout::U16,
            },
        ]);
        let (node, end) = render_layout(&layout, "T", Some(0));
        let fields = node["fields"].as_array().unwrap();
        // First field fixed-length start 0; a and b after it have uncomputable offsets due to the variable-length predecessor (never fake 4/6).
        assert_eq!(fields[0]["offset"], 0);
        assert_eq!(fields[1]["offset"], Value::Null);
        assert_eq!(fields[2]["offset"], Value::Null);
        // Container overall dynamic → end offset unknown.
        assert_eq!(node["size"], Value::Null);
        assert_eq!(end, None);
    }

    #[test]
    fn nested_dict_children_are_relative_to_own_start() {
        use kode_server::wire_codec::{WireField, WireLayout};
        // Inner all-fixed-length dict (3×U32); outer places the inner at offset 4.
        let inner = WireLayout::FixedDict(vec![
            WireField {
                name: "x".into(),
                layout: WireLayout::U32,
            },
            WireField {
                name: "y".into(),
                layout: WireLayout::U32,
            },
        ]);
        let outer = WireLayout::FixedDict(vec![
            WireField {
                name: "pre".into(),
                layout: WireLayout::U32,
            },
            WireField {
                name: "inner".into(),
                layout: inner,
            },
        ]);
        let (node, _) = render_layout(&outer, "Outer", Some(0));
        let fields = node["fields"].as_array().unwrap();
        // Child field offsets are relative to this container origin (0-based); they do not carry the container's own offset.
        assert_eq!(fields[0]["offset"], 0);
        assert_eq!(fields[1]["offset"], 4);
        let inner_node = &fields[1];
        let inner_fields = inner_node["fields"].as_array().unwrap();
        // Inner child fields relative to the inner origin: 0 and 4, not inheriting the outer 4.
        assert_eq!(inner_fields[0]["offset"], 0);
        assert_eq!(inner_fields[1]["offset"], 4);
        // All-fixed-length inner → fixed size 8.
        assert_eq!(inner_node["size"], 8);
    }

    #[test]
    fn nested_all_fixed_dict_is_fixed_size() {
        use kode_server::wire_codec::{WireField, WireLayout};
        let inner = WireLayout::FixedDict(vec![
            WireField {
                name: "a".into(),
                layout: WireLayout::U32,
            },
            WireField {
                name: "b".into(),
                layout: WireLayout::U16,
            },
        ]);
        // Nested all-fixed-length dict is fixed-length (the old code's shallow fixed_size was always None for FixedDict).
        assert_eq!(
            fixed_size(&WireLayout::FixedDict(vec![WireField {
                name: "i".into(),
                layout: inner.clone()
            },])),
            Some(6)
        );
        // Inner contains dynamic fields → overall dynamic.
        let dyn_inner = WireLayout::FixedDict(vec![WireField {
            name: "s".into(),
            layout: WireLayout::Str,
        }]);
        assert_eq!(
            fixed_size(&WireLayout::FixedDict(vec![WireField {
                name: "i".into(),
                layout: dyn_inner
            },])),
            None
        );
    }

    // ---- Cross-section same-name method disambiguation (prove-red: the old code had no section parameter; the first section won). ----
    #[test]
    fn section_filter_disambiguates_same_named_method() {
        let k = kb();
        // No section given: returns the Base first section (or the actually-hit section) with the section name.
        let any = protocol_frame(&k, None, Some("Account"), Some("reqCreateAvatar"), None)
            .expect("frame");
        assert!(any["section"].as_str().is_some());
        // Explicit section filter: hits that section.
        let sec = any["section"].as_str().unwrap();
        let filtered = protocol_frame(
            &k,
            None,
            Some("Account"),
            Some("reqCreateAvatar"),
            Some(sec),
        )
        .expect("frame");
        assert_eq!(filtered["section"], sec);
        // Unknown section → Err.
        assert!(protocol_frame(
            &k,
            None,
            Some("Account"),
            Some("reqCreateAvatar"),
            Some("Nope")
        )
        .is_err());
    }

    // ---- Scalar/container line width and the full type-name spectrum (covering all built-in branches of fixed_size/kind_of). ----
    #[test]
    fn scalar_types_render_expected_kind_and_size() {
        let k = kb();
        let cases: &[(&str, &str, Option<u64>)] = &[
            ("UINT8", "UINT8", Some(1)),
            ("UINT16", "UINT16", Some(2)),
            ("UINT32", "UINT32", Some(4)),
            ("UINT64", "UINT64", Some(8)),
            ("INT8", "INT8", Some(1)),
            ("INT16", "INT16", Some(2)),
            ("INT32", "INT32", Some(4)),
            ("INT64", "INT64", Some(8)),
            ("FLOAT", "FLOAT", Some(4)),
            ("DOUBLE", "DOUBLE", Some(8)),
            ("BOOL", "BOOL", Some(1)),
            ("STRING", "STRING", None),
            ("UNICODE", "UNICODE", None),
            ("BLOB", "BLOB", None),
            ("VECTOR2", "VECTOR2", Some(8)),
            ("VECTOR3", "VECTOR3", Some(12)),
            ("VECTOR4", "VECTOR4", Some(16)),
            ("ENTITYCALL", "ENTITYCALL", Some(16)),
            ("PYTHON", "PYTHON", None),
            ("PY_DICT", "PY_DICT", None),
            ("PY_TUPLE", "PY_TUPLE", None),
            ("PY_LIST", "PY_LIST", None),
        ];
        for (name, kind, size) in cases {
            let out = protocol_frame(&k, Some(name), None, None, None)
                .unwrap_or_else(|e| panic!("{name}: {e}"));
            assert_eq!(out["layout"]["kind"], *kind, "{name}");
            assert_eq!(out["layout"]["offset"], 0, "{name}");
            match size {
                Some(s) => assert_eq!(out["layout"]["size"], *s, "{name}"),
                None => assert_eq!(out["layout"]["size"], Value::Null, "{name}"),
            }
        }
    }

    #[test]
    fn array_type_marks_length_prefix_and_element() {
        let k = kb();
        // ITEM_IDS = ARRAY of ITEM_ID (alias → UINT16).
        let out = protocol_frame(&k, Some("ITEM_IDS"), None, None, None).expect("array");
        assert_eq!(out["layout"]["kind"], "ARRAY");
        assert_eq!(out["layout"]["lengthPrefix"], true);
        assert_eq!(out["layout"]["element"]["kind"], "UINT16");
        assert_eq!(out["layout"]["element"]["offset"], Value::Null);
    }

    #[test]
    fn arg_type_token_contract_and_empty_arg_is_no_phantom_field() {
        // token contract: take the first whitespace-separated word; all-whitespace → fall back to STRING (the parser never emits
        // empty arguments; this is a pure-function contract face).
        assert_eq!(arg_type_token("UINT32"), "UINT32");
        assert_eq!(arg_type_token("  FIXED_DICT  "), "FIXED_DICT");
        assert_eq!(arg_type_token(""), "STRING");
        assert_eq!(arg_type_token("   "), "STRING");
        // The parser emits no phantom field for an all-whitespace `<Arg>` (argCount 0).
        let mut k = kb();
        let text = "<root><BaseMethods><m><Arg>   </Arg></m></BaseMethods></root>";
        let model = kode_parser::model::parse_def(text);
        k.defs.insert(
            "Synthetic".into(),
            crate::kb::ParsedDef {
                name: "Synthetic".into(),
                category: "entity".into(),
                rel_path: "scripts/entity_defs/Synthetic.def".into(),
                text: text.into(),
                model,
            },
        );
        let out = protocol_frame(&k, None, Some("Synthetic"), Some("m"), None).expect("frame");
        assert_eq!(out["argCount"], 0);
        assert!(out["fields"].as_array().unwrap().is_empty());
    }

    #[test]
    fn unknown_entity_and_method_are_errors() {
        let k = kb();
        assert!(protocol_frame(&k, None, Some("NoSuchEntity"), Some("m"), None).is_err());
        assert!(protocol_frame(
            &k,
            None,
            Some("Account"),
            Some("NoSuchMethod"),
            Some("BaseMethods"),
        )
        .is_err());
    }
}
