//! def knowledge base core (MCP-001): asset-root loading + the pure logic surface of the def/type/message/db-table tools.
//!
//! Unit tests share the same source as kode-server: the message table/database schema call kode-server's
//! existing implementations via `RpcRegistry` (no logic copied); the type graph/entity model/validation call
//! kode-parser directly. bin (server.rs) is only thin assembly.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use kode_parser::diag::LineMap;
use kode_parser::model::{
    flag_domains, parse_alias, parse_def, parse_types, AliasFile, DefFile, TypesFile,
};
use kode_server::process_topology::{validate_process_topology, DefInput};
use kode_server::rpc::RpcRegistry;
use kode_server::wire_codec::{
    decode_value, encode_value, WireCursor, WireLayout, WireSchema, WireValue,
};
use serde_json::{json, Value};

/// One parsed def (entities/interfaces/components unified here, indexed by file name).
#[derive(Debug, Clone)]
pub struct ParsedDef {
    pub name: String,
    /// entity | interface | component (by directory ownership).
    pub category: String,
    /// Path relative to the asset root (forward slashes).
    pub rel_path: String,
    pub text: String,
    pub model: DefFile,
}

/// Asset-root knowledge base: the def set of `<root>/scripts/entity_defs` + types.xml +
/// alias.xml + `<root>/scripts/entities.xml`. Load fault tolerance: a single-file parse failure
/// is recorded into load_errors without interrupting the remaining files.
#[derive(Debug, Default)]
pub struct AssetKnowledge {
    pub defs: BTreeMap<String, ParsedDef>,
    pub types_text: Option<String>,
    pub alias_text: Option<String>,
    pub entities_xml_text: Option<String>,
    pub types: TypesFile,
    pub alias: AliasFile,
    pub load_errors: Vec<String>,
}

impl AssetKnowledge {
    /// Load from the asset root (missing directory = empty library without throwing; load_errors recorded faithfully).
    pub fn load(root: &Path) -> AssetKnowledge {
        Self::load_filtered(root, &HashSet::new())
    }

    /// Load while skipping defs in `skip` (root-relative, forward-slash keys). The git-ignore eligibility
    /// set goes through this surface: ignored defs do not enter the model, so nodes/edges/model stay same-source and are not
    /// re-admitted by bulk rebuilds triggered by other defs' ordinary changes (KODE-FULL-008).
    pub fn load_filtered(root: &Path, skip: &HashSet<String>) -> AssetKnowledge {
        let mut kb = AssetKnowledge::default();
        let defs_dir = root.join("scripts").join("entity_defs");
        collect_defs(&defs_dir, "", &mut kb, skip);
        kb.types_text = read_opt(&defs_dir.join("types.xml"));
        kb.alias_text = read_opt(&defs_dir.join("alias.xml"));
        kb.entities_xml_text = read_opt(&root.join("scripts").join("entities.xml"));
        if let Some(text) = &kb.types_text {
            kb.types = parse_types(text);
        }
        if let Some(text) = &kb.alias_text {
            kb.alias = parse_alias(text);
        }
        kb
    }

    fn rpc_registry() -> RpcRegistry {
        let mut reg = RpcRegistry::new();
        kode_server::message_table::register(&mut reg);
        kode_server::database_schema::register(&mut reg);
        reg
    }

    /// search_entities: substring filter by entity name or tag (property/method name), case-insensitive.
    pub fn search_entities(&self, query: &str, limit: usize) -> Value {
        let needle = query.to_lowercase();
        let mut out = Vec::new();
        for def in self.defs.values() {
            let mut matched_tags = Vec::new();
            let name_hit = def.name.to_lowercase().contains(&needle);
            for prop in &def.model.properties {
                if prop.name.to_lowercase().contains(&needle) {
                    matched_tags.push(json!({"kind": "property", "name": prop.name}));
                }
            }
            for method in def
                .model
                .base_methods
                .iter()
                .chain(&def.model.cell_methods)
                .chain(&def.model.client_methods)
            {
                if method.name.to_lowercase().contains(&needle) {
                    matched_tags.push(json!({"kind": "method", "name": method.name}));
                }
            }
            if name_hit || !matched_tags.is_empty() {
                out.push(json!({
                    "name": def.name,
                    "category": def.category,
                    "file": def.rel_path,
                    "nameMatch": name_hit,
                    "matchedTags": matched_tags,
                    "summary": summarize(&def.model),
                }));
                if out.len() >= limit {
                    break;
                }
            }
        }
        json!({ "matches": out, "totalDefs": self.defs.len() })
    }

    /// get_entity_model: the entity's full model (properties/methods/Flags domains/process ownership).
    pub fn get_entity_model(&self, entity: &str) -> Result<Value, String> {
        let def = self.defs.get(entity).ok_or_else(|| {
            format!(
                "entity not found: {entity} (known: {:?})",
                self.defs.keys().take(20).collect::<Vec<_>>()
            )
        })?;
        let model = &def.model;
        let properties: Vec<Value> = model
            .properties
            .iter()
            .map(|p| {
                json!({
                    "name": p.name,
                    "line": p.line,
                    "type": p.type_name,
                    "typeRefs": p.type_refs,
                    "flags": p.flags,
                    "domains": flag_domains(&p.flags),
                    "persistent": p.persistent.unwrap_or(false),
                    "databaseLength": p.database_length,
                    "default": p.default_value,
                    "identifier": p.identifier,
                })
            })
            .collect();
        let methods = |section: &str, list: &[kode_parser::model::MethodDef]| -> Vec<Value> {
            list.iter()
                .map(|m| {
                    json!({
                        "name": m.name,
                        "line": m.line,
                        "args": m.args,
                        "exposed": m.exposed,
                        "section": section,
                    })
                })
                .collect()
        };
        // Process ownership: component slot -> component def type (the component carries its own properties' ownership).
        let components: Vec<Value> = model
            .components
            .iter()
            .map(|c| {
                json!({
                    "name": c.name,
                    "type": c.component_type,
                    "persistent": c.persistent.unwrap_or(false),
                    "line": c.line,
                })
            })
            .collect();
        let parse_diagnostics: Vec<Value> = {
            let lines = LineMap::new(&def.text);
            def.model
                .diagnostics
                .iter()
                .map(|d| diag_json(d, &lines))
                .collect()
        };
        Ok(json!({
            "name": def.name,
            "category": def.category,
            "file": def.rel_path,
            "parent": model.parent,
            "interfaces": model.interfaces,
            "volatile": model.volatile,
            "properties": properties,
            "baseMethods": methods("BaseMethods", &model.base_methods),
            "cellMethods": methods("CellMethods", &model.cell_methods),
            "clientMethods": methods("ClientMethods", &model.client_methods),
            "components": components,
            "processOwnership": {
                "cellSide": !model.cell_methods.is_empty()
                    || model.properties.iter().any(|p| flag_domains(&p.flags).contains(&"cell")),
                "baseSide": !model.base_methods.is_empty()
                    || model.properties.iter().any(|p| flag_domains(&p.flags).contains(&"base")),
                "componentTypes": component_types_deep(self, model, &mut Vec::new()),
            },
            "parseDiagnostics": parse_diagnostics,
        }))
    }

    /// get_type_graph: types.xml custom types (alias/array/FIXED_DICT) +
    /// alias.xml associations, plus reference edges between nodes.
    pub fn get_type_graph(&self) -> Value {
        let type_lines = self
            .types_text
            .as_deref()
            .map(LineMap::new)
            .map(|lines| {
                self.types
                    .diagnostics
                    .iter()
                    .map(|d| diag_json(d, &lines))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let alias_lines = self
            .alias_text
            .as_deref()
            .map(LineMap::new)
            .map(|lines| {
                self.alias
                    .diagnostics
                    .iter()
                    .map(|d| diag_json(d, &lines))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let nodes: Vec<Value> = self
            .types
            .types
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "line": t.line,
                    "kind": format!("{:?}", t.kind),
                    "directive": t.directive,
                    "implementedBy": t.implemented_by_symbol,
                    "fieldRefs": t.field_refs,
                    "elementRef": t.element_ref,
                })
            })
            .collect();
        let mut edges = Vec::new();
        for t in &self.types.types {
            // types.xml alias chain: `<ITEM_ID> UINT16 </ITEM_ID>` = kind Builtin +
            // a directive pointing at the target — that is the alias edge.
            if t.kind == kode_parser::model::TypeKind::Builtin {
                if let Some(target) = &t.directive {
                    edges.push(json!({"from": t.name, "to": target, "kind": "alias"}));
                }
            }
            for field in &t.field_refs {
                edges.push(json!({"from": t.name, "to": field, "kind": "field"}));
            }
            if let Some(element) = &t.element_ref {
                edges.push(json!({"from": t.name, "to": element, "kind": "element"}));
            }
        }
        let aliases: Vec<Value> = self
            .alias
            .aliases
            .iter()
            .map(|a| json!({"name": a.name, "line": a.line, "aliasType": a.alias_type}))
            .collect();
        for a in &self.alias.aliases {
            edges.push(json!({"from": a.name, "to": a.alias_type, "kind": "alias"}));
        }
        json!({
            "types": nodes,
            "aliases": aliases,
            "edges": edges,
            "diagnostics": {
                "typesXml": type_lines,
                "aliasXml": alias_lines,
            },
        })
    }

    /// validate_defs: parse diagnostics for all def/types/entities (file+line) +
    /// optional process topology mismatch warnings (when manifestPath provides the C-17 manifest).
    pub fn validate_defs(&self, manifest_path: Option<&str>) -> Value {
        let mut findings = Vec::new();
        for def in self.defs.values() {
            let lines = LineMap::new(&def.text);
            for diag in &def.model.diagnostics {
                let mut entry = diag_json(diag, &lines);
                entry["file"] = json!(def.rel_path);
                findings.push(entry);
            }
        }
        if let Some(text) = &self.types_text {
            let lines = LineMap::new(text);
            for diag in &self.types.diagnostics {
                let mut entry = diag_json(diag, &lines);
                entry["file"] = json!("scripts/entity_defs/types.xml");
                findings.push(entry);
            }
        }
        let mut topology: Vec<Value> = Vec::new();
        if let Some(path) = manifest_path {
            match std::fs::read_to_string(path) {
                Ok(manifest_text) => {
                    let defs = self
                        .defs
                        .values()
                        .map(|d| DefInput {
                            name: d.name.clone(),
                            category: d.category.clone(),
                            file_path: d.rel_path.clone(),
                            text: d.text.clone(),
                        })
                        .collect();
                    for finding in validate_process_topology(
                        &manifest_text,
                        self.entities_xml_text.as_deref(),
                        defs,
                    ) {
                        topology.push(json!({
                            "target": finding.target,
                            "file": finding.file_path,
                            "line": finding.line,
                            "severity": finding.severity,
                            "code": finding.code,
                            "message": finding.message,
                        }));
                    }
                }
                Err(error) => {
                    findings.push(json!({
                        "file": path,
                        "line": 1,
                        "code": "ManifestUnreadable",
                        "message": error.to_string(),
                    }));
                }
            }
        }
        json!({ "findings": findings, "processTopology": topology })
    }

    /// get_message_entry: the kode-server message table (C-15) built per entity, optionally filtered
    /// by method name; returns table entries with utype/aliasID/argument layout.
    pub fn get_message_entry(&self, entity: &str, method: Option<&str>) -> Result<Value, String> {
        let table = self.message_table(entity)?;
        let needle = method.map(str::to_lowercase);
        let methods: Vec<Value> = table
            .get("methods")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|entry| match &needle {
                Some(needle) => entry
                    .get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|name| name.to_lowercase().contains(needle)),
                None => true,
            })
            .collect();
        Ok(json!({
            "entity": entity,
            "entries": methods,
            "loadFailed": table.get("loadFailed").cloned().unwrap_or(Value::Bool(false)),
            "issues": table.get("issues").cloned().unwrap_or(Value::Array(vec![])),
        }))
    }

    /// Full message table (direct C-15 call, same source via RpcRegistry).
    pub fn message_table(&self, entity: &str) -> Result<Value, String> {
        let def = self
            .defs
            .get(entity)
            .ok_or_else(|| format!("entity not found: {entity}"))?;
        let mut defs = BTreeMap::new();
        let mut paths = BTreeMap::new();
        for (name, parsed) in &self.defs {
            defs.insert(name.clone(), parsed.text.clone());
            paths.insert(name.clone(), parsed.rel_path.clone());
        }
        let params = json!({
            "entityName": entity,
            "defText": def.text,
            "typesXml": self.types_text,
            "defs": defs,
            "paths": paths,
        });
        Self::rpc_registry().dispatch("$/kode/messageTable/build", params)
    }

    /// encode_decode_sample: type name + JSON value -> wire-format byte sample (hex) +
    /// decode back (roundtrip self-check). Via kode-server wire_codec (same source as C-15).
    /// `value` uses plain JSON (integer/float/bool/string/array/object), mapped to wire values by the
    /// parsed layout; a tagged form (e.g. `{"U16": 7}`) can also be passed directly.
    pub fn encode_decode_sample(&self, type_name: &str, value: &Value) -> Result<Value, String> {
        let resolver = WireSchema::from_sources(
            self.types_text.as_deref().unwrap_or(""),
            self.alias_text.as_deref().unwrap_or(""),
        );
        let layout = resolver.resolve(type_name).map_err(|e| e.to_string())?;
        let wire = wire_from_json(&layout, value)?;
        let mut out = Vec::new();
        encode_value(&layout, &wire, &mut out).map_err(|e| e.to_string())?;
        let mut cursor = WireCursor::new(&out);
        let decoded = decode_value(&layout, &mut cursor).map_err(|e| e.to_string())?;
        Ok(json!({
            "type": type_name,
            "hex": hex(&out),
            "byteLen": out.len(),
            "decoded": serde_json::to_value(&decoded).map_err(|e| e.to_string())?,
        }))
    }

    /// db_schema_preview: kode-server database schema (direct C-16 call) def -> DDL preview;
    /// entity default = derive each of all entities one by one.
    pub fn db_schema_preview(&self, entity: Option<&str>) -> Result<Value, String> {
        let mut tables = Vec::new();
        let mut errors = Vec::new();
        let mut seen = 0usize;
        for (name, def) in &self.defs {
            if def.category != "entity" {
                continue;
            }
            if entity.is_some_and(|want| want != name) {
                continue;
            }
            seen += 1;
            let properties: Vec<Value> = def
                .model
                .properties
                .iter()
                .map(|p| {
                    json!({
                        "name": p.name,
                        "typeName": p.type_name.as_deref().unwrap_or_default(),
                        "persistent": p.persistent.unwrap_or(false),
                        "databaseLength": p.database_length.as_deref().and_then(|s| s.parse::<i64>().ok()),
                        "defaultValue": p.default_value,
                        "identifier": p.identifier.is_some(),
                        "flags": p.flags.join(" "),
                        "scopes": flag_domains(&p.flags),
                        "source": {
                            "filePath": def.rel_path,
                            "line": p.line,
                            "path": format!("{}/{}", def.name, p.name),
                            "category": "entity",
                        },
                    })
                })
                .collect();
            let has_cell_content = !def.model.cell_methods.is_empty()
                || !def.model.components.is_empty()
                || def
                    .model
                    .properties
                    .iter()
                    .any(|p| flag_domains(&p.flags).contains(&"cell"));
            let params = json!({
                "entityName": name,
                "defFilePath": def.rel_path,
                "properties": properties,
                "hasCellContent": has_cell_content,
            });
            match Self::rpc_registry().dispatch("$/kode/databaseSchema/build", params) {
                Ok(result) => {
                    if let Some(list) = result.get("tables").and_then(Value::as_array) {
                        tables.extend(list.clone());
                    }
                }
                Err(error) => errors.push(json!({"entity": name, "error": error})),
            }
        }
        if let Some(want) = entity {
            if seen == 0 {
                return Err(format!("entity not found: {want}"));
            }
        }
        Ok(json!({ "tables": tables, "errors": errors }))
    }
}

fn summarize(model: &DefFile) -> Value {
    json!({
        "properties": model.properties.len(),
        "baseMethods": model.base_methods.len(),
        "cellMethods": model.cell_methods.len(),
        "clientMethods": model.client_methods.len(),
        "components": model.components.len(),
        "parent": model.parent,
    })
}

/// Component slot type tree (with a recursive-path cycle guard): resolve the component def along component slots and recurse.
/// `seen` holds the def names on the current recursion path; meeting a same-name def again is a cycle (self-referencing/mutually referencing components),
/// the slot is marked `"cycle": true` and not expanded, avoiding unbounded-recursion stack overflow (audit finding).
fn component_types_deep(
    kb: &AssetKnowledge,
    model: &DefFile,
    seen: &mut Vec<String>,
) -> Vec<Value> {
    let mut out = Vec::new();
    for slot in &model.components {
        let Some(component_type) = &slot.component_type else {
            continue;
        };
        // Component slot type: first look up the def by the slot's type name (the component def itself), then fall back to the slot name.
        let resolved = kb
            .defs
            .get(component_type)
            .or_else(|| kb.defs.get(&slot.name));
        let mut entry = json!({
            "slot": slot.name,
            "type": component_type,
        });
        if let Some(component_def) = resolved {
            entry["file"] = json!(component_def.rel_path);
            if seen.contains(&component_def.name) {
                // Cycle: the def is already on the current path (self-reference/mutual reference) -> mark the cycle, do not recurse.
                entry["cycle"] = json!(true);
            } else {
                seen.push(component_def.name.clone());
                entry["componentTypes"] =
                    json!(component_types_deep(kb, &component_def.model, seen));
                seen.pop();
            }
        }
        out.push(entry);
    }
    out
}

fn diag_json(diag: &kode_parser::diag::Diagnostic, lines: &LineMap) -> Value {
    json!({
        "line": lines.line_of(diag.span.start),
        "code": format!("{:?}", diag.code),
        "message": diag.message,
    })
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Plain JSON -> wire value: pick the WireValue variant by layout; a tagged object (`{"U16": 7}`) is taken directly.
fn wire_from_json(layout: &WireLayout, value: &Value) -> Result<WireValue, String> {
    // The tagged form only takes priority under **scalar** layouts (matching WireValue's serde shape);
    // a single-key object under a composite layout (container/struct) is an ordinary dict/struct and must not be treated as a tagged value —
    // otherwise a single-field FIXED_DICT `{"hp":100}` gets misjudged as `tagged value hp ...`,
    // and a field name that happens to equal a tag name (e.g. field `Str`) is misidentified too (audit finding).
    let is_scalar_layout = !matches!(layout, WireLayout::FixedDict(_) | WireLayout::Array(_));
    if is_scalar_layout {
        if let Some(map) = value.as_object() {
            if map.len() == 1 {
                let (tag, inner) = map.iter().next().unwrap();
                let from_inner: Result<WireValue, String> = match tag.as_str() {
                    "U8" => inner.as_u64().map(|v| WireValue::U8(v as u8)),
                    "U16" => inner.as_u64().map(|v| WireValue::U16(v as u16)),
                    "U32" => inner.as_u64().map(|v| WireValue::U32(v as u32)),
                    "U64" => inner.as_u64().map(WireValue::U64),
                    "I8" => inner.as_i64().map(|v| WireValue::I8(v as i8)),
                    "I16" => inner.as_i64().map(|v| WireValue::I16(v as i16)),
                    "I32" => inner.as_i64().map(|v| WireValue::I32(v as i32)),
                    "I64" => inner.as_i64().map(WireValue::I64),
                    "F32" => inner.as_f64().map(|v| WireValue::F32(v as f32)),
                    "F64" => inner.as_f64().map(WireValue::F64),
                    "Bool" => inner.as_bool().map(WireValue::Bool),
                    "Str" => inner.as_str().map(|s| WireValue::Str(s.to_string())),
                    _ => None,
                }
                .ok_or_else(|| format!("tagged value {tag} payload type mismatch"));
                if from_inner.is_ok() || !inner.is_object() {
                    return from_inner;
                }
                return serde_json::from_value(value.clone()).map_err(|e| format!("value: {e}"));
            }
        }
    }
    match layout {
        WireLayout::U8 => Ok(WireValue::U8(u64_from(value)? as u8)),
        WireLayout::U16 => Ok(WireValue::U16(u64_from(value)? as u16)),
        WireLayout::U32 => Ok(WireValue::U32(u64_from(value)? as u32)),
        WireLayout::U64 => Ok(WireValue::U64(u64_from(value)?)),
        WireLayout::I8 => Ok(WireValue::I8(i64_from(value)? as i8)),
        WireLayout::I16 => Ok(WireValue::I16(i64_from(value)? as i16)),
        WireLayout::I32 => Ok(WireValue::I32(i64_from(value)? as i32)),
        WireLayout::I64 => Ok(WireValue::I64(i64_from(value)?)),
        WireLayout::F32 => Ok(WireValue::F32(f64_from(value)? as f32)),
        WireLayout::F64 => Ok(WireValue::F64(f64_from(value)?)),
        WireLayout::Bool => Ok(WireValue::Bool(
            value.as_bool().ok_or("expected bool for Bool layout")?,
        )),
        WireLayout::Str => Ok(WireValue::Str(
            value
                .as_str()
                .ok_or("expected string for Str layout")?
                .to_string(),
        )),
        WireLayout::Unicode => Ok(WireValue::Unicode(
            value
                .as_str()
                .ok_or("expected string for Unicode layout")?
                .as_bytes()
                .to_vec(),
        )),
        WireLayout::Blob => Ok(WireValue::Blob(
            value
                .as_str()
                // Bytes go into the blob byte by byte from the string's literal text, with no base64/hex decoding —
                // the prompt must not claim decoding (audit finding: text contradicted behavior).
                .ok_or("expected string for Blob (bytes taken verbatim)")?
                .as_bytes()
                .to_vec(),
        )),
        WireLayout::Array(inner) => {
            let items = value.as_array().ok_or("expected array for Array layout")?;
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(wire_from_json(inner, item)?);
            }
            Ok(WireValue::Array(out))
        }
        WireLayout::FixedDict(fields) => {
            let map = value
                .as_object()
                .ok_or("expected object for FixedDict layout")?;
            // Engine positional order: collect values in field declaration order (WireValue::FixedDict(Vec<WireValue>)).
            let mut out = Vec::with_capacity(fields.len());
            for field in fields {
                let item = map
                    .get(&field.name)
                    .ok_or_else(|| format!("missing FixedDict field: {}", field.name))?;
                out.push(wire_from_json(&field.layout, item)?);
            }
            Ok(WireValue::FixedDict(out))
        }
        other => Err(format!(
            "layout {other:?} not supported for plain-JSON input; use the tagged form"
        )),
    }
}

fn u64_from(value: &Value) -> Result<u64, String> {
    value
        .as_u64()
        .ok_or_else(|| format!("expected unsigned integer, got {value}"))
}

fn i64_from(value: &Value) -> Result<i64, String> {
    value
        .as_i64()
        .ok_or_else(|| format!("expected integer, got {value}"))
}

fn f64_from(value: &Value) -> Result<f64, String> {
    value
        .as_f64()
        .ok_or_else(|| format!("expected number, got {value}"))
}

fn read_opt(path: &Path) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

fn collect_defs(dir: &Path, prefix: &str, kb: &mut AssetKnowledge, skip: &HashSet<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        if !prefix.is_empty() {
            kb.load_errors
                .push(format!("unreadable dir: {}", dir.display()));
        }
        return;
    };
    let mut entries: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    entries.sort();
    for path in entries {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let rel = if prefix.is_empty() {
            name.to_string()
        } else {
            format!("{prefix}/{name}")
        };
        if path.is_dir() {
            collect_defs(&path, &rel, kb, skip);
        } else if name.to_lowercase().ends_with(".def") {
            // Eligibility filter: an ignored def skips the whole file (same key convention as rel_path).
            if skip.contains(&format!("scripts/entity_defs/{rel}")) {
                continue;
            }
            let stem = name.trim_end_matches(".def").to_string();
            match std::fs::read_to_string(&path) {
                Ok(text) => {
                    let category = if prefix == "interfaces" {
                        "interface"
                    } else if prefix == "components" {
                        "component"
                    } else {
                        "entity"
                    }
                    .to_string();
                    let model = parse_def(&text);
                    kb.defs.insert(
                        stem.clone(),
                        ParsedDef {
                            name: stem,
                            category,
                            rel_path: format!("scripts/entity_defs/{rel}"),
                            text,
                            model,
                        },
                    );
                }
                Err(error) => kb.load_errors.push(format!("{rel}: {error}")),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kode_server::wire_codec::WireField;

    fn fixture_like_demo_assets() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("tests/fixtures/kbengine-demo-assets")
    }

    #[test]
    fn single_key_object_is_plain_fixed_dict_not_tagged() {
        // Single-field FIXED_DICT `{"hp":100}`: the key hp is not a known tag -> it must be an ordinary struct,
        // and must not be misjudged as a tagged value (audit finding: the old code returned a tagged value hp ... error).
        let layout = WireLayout::FixedDict(vec![WireField {
            name: "hp".into(),
            layout: WireLayout::U32,
        }]);
        let value = serde_json::json!({"hp": 100});
        let wire = wire_from_json(&layout, &value).unwrap();
        assert_eq!(wire, WireValue::FixedDict(vec![WireValue::U32(100)]));
    }

    #[test]
    fn dict_field_named_like_tag_is_not_mistaken_for_tagged() {
        // Field name that happens to equal a tag name (e.g. `Str`): the single-field FIXED_DICT `{"Str":"x"}` is decoded by layout
        // into the Str field value, rather than treating the whole object as a tagged Str value.
        let layout = WireLayout::FixedDict(vec![WireField {
            name: "Str".into(),
            layout: WireLayout::Str,
        }]);
        let value = serde_json::json!({"Str": "x"});
        let wire = wire_from_json(&layout, &value).unwrap();
        assert_eq!(wire, WireValue::FixedDict(vec![WireValue::Str("x".into())]));
    }

    #[test]
    fn scalar_layout_still_accepts_tagged_form() {
        // The tagged form under scalar layouts is unaffected (the lossless roundtrip entry).
        let wire = wire_from_json(&WireLayout::U16, &serde_json::json!({"U16": 7})).unwrap();
        assert_eq!(wire, WireValue::U16(7));
    }

    #[test]
    fn unicode_and_blob_take_text_verbatim() {
        // Unicode/Blob: plain strings go into the wire value byte by byte from the literal text (no base64/hex decoding).
        let wire = wire_from_json(&WireLayout::Unicode, &serde_json::json!("你好")).unwrap();
        assert_eq!(wire, WireValue::Unicode("你好".as_bytes().to_vec()));
        let wire = wire_from_json(&WireLayout::Blob, &serde_json::json!("abc")).unwrap();
        assert_eq!(wire, WireValue::Blob(b"abc".to_vec()));
    }

    #[test]
    fn unsupported_scalar_layout_is_an_error_not_a_guess() {
        // Layouts not expressible in plain JSON, such as EntityCall: both tagged and plain forms error explicitly.
        assert!(wire_from_json(&WireLayout::EntityCall, &serde_json::json!(1)).is_err());
        assert!(wire_from_json(&WireLayout::Py, &serde_json::json!({"x": 1})).is_err());
    }

    #[test]
    fn validate_defs_reports_unreadable_manifest() {
        let k = AssetKnowledge::load(&fixture_like_demo_assets());
        let out = k.validate_defs(Some("/definitely/not/a/manifest.xml"));
        let findings = out["findings"].as_array().unwrap();
        let hit = findings
            .iter()
            .find(|f| f["code"] == "ManifestUnreadable")
            .expect("manifest finding");
        assert_eq!(hit["file"], "/definitely/not/a/manifest.xml");
    }

    #[test]
    fn component_slot_without_type_is_skipped() {
        // Component slot without <Type> (component_type None) -> skip; do not guess the component def.
        let mut k = AssetKnowledge::default();
        let text =
            "<root><Components><slotA><Persistent> true </Persistent></slotA></Components></root>";
        let model = parse_def(text);
        k.defs.insert(
            "A".into(),
            ParsedDef {
                name: "A".into(),
                category: "component".into(),
                rel_path: "scripts/entity_defs/components/A.def".into(),
                text: text.into(),
                model,
            },
        );
        let out = component_types_deep(&k, &k.defs["A"].model, &mut Vec::new());
        assert!(out.is_empty());
    }

    #[test]
    fn db_schema_preview_unknown_property_type_stays_graceful() {
        // Unresolvable property type -> no panic, no false error; fall back to the existing derivation surface to produce the table.
        let mut k = AssetKnowledge::default();
        let text = "<root><Properties><junk><Type> UNKNOWN_TYPE_XYZ </Type>\
                    <Flags> BASE </Flags><Persistent> true </Persistent></junk></Properties></root>";
        let model = parse_def(text);
        k.defs.insert(
            "Broken".into(),
            ParsedDef {
                name: "Broken".into(),
                category: "entity".into(),
                rel_path: "scripts/entity_defs/Broken.def".into(),
                text: text.into(),
                model,
            },
        );
        let out = k.db_schema_preview(Some("Broken")).unwrap();
        assert!(out["errors"].as_array().unwrap().is_empty());
        // Unknown entity name -> Err with the same error surface.
        assert!(k.db_schema_preview(Some("NoSuch")).is_err());
    }
}

#[test]
fn component_types_deep_marks_self_reference_cycle_without_infinite_recursion() {
    // Self-referencing component: A's slot Type=A -> recursion re-enters A; the old code hit unbounded-recursion stack overflow;
    // after the fix it is marked cycle and not expanded, with bounded depth.
    let mut kb = AssetKnowledge::default();
    let text = "<root><Components><selfSlot><Type>A</Type></selfSlot></Components></root>";
    let model = parse_def(text);
    kb.defs.insert(
        "A".into(),
        ParsedDef {
            name: "A".into(),
            category: "component".into(),
            rel_path: "scripts/entity_defs/components/A.def".into(),
            text: text.into(),
            model,
        },
    );
    let out = component_types_deep(&kb, &kb.defs["A"].model, &mut Vec::new());
    assert_eq!(out.len(), 1);
    assert_eq!(out[0]["type"], "A");
    // The cycle marker lands on the re-entry layer; componentTypes is not expanded again.
    let nested = out[0]["componentTypes"].as_array().unwrap();
    assert_eq!(nested.len(), 1);
    assert_eq!(nested[0]["cycle"], true);
    assert!(nested[0].get("componentTypes").is_none());
}

#[test]
fn component_types_deep_marks_mutual_reference_cycle() {
    // Mutually referencing components A<->B: A->B->A->B... the old code recursed infinitely; after the fix it is bounded and marked with cycle.
    let mut kb = AssetKnowledge::default();
    let a_text = "<root><Components><bSlot><Type>B</Type></bSlot></Components></root>";
    let b_text = "<root><Components><aSlot><Type>A</Type></aSlot></Components></root>";
    let def = |name: &str, text: &str| ParsedDef {
        name: name.into(),
        category: "component".into(),
        rel_path: format!("scripts/entity_defs/components/{name}.def"),
        text: text.into(),
        model: parse_def(text),
    };
    kb.defs.insert("A".into(), def("A", a_text));
    kb.defs.insert("B".into(), def("B", b_text));
    let out = component_types_deep(&kb, &kb.defs["A"].model, &mut Vec::new());
    // A->B->A->B: layer two's B bSlot hits the B already on the path -> cycle.
    assert_eq!(out[0]["type"], "B");
    let lvl2 = out[0]["componentTypes"].as_array().unwrap();
    assert_eq!(lvl2[0]["type"], "A");
    let lvl3 = lvl2[0]["componentTypes"].as_array().unwrap();
    assert_eq!(lvl3[0]["cycle"], true);
}

#[test]
fn component_def_missing_is_skipped_without_fabricated_type() {
    // Component slot type with no corresponding def (no def for the slot name either) -> the slot faithfully has no file/componentTypes,
    // nothing is fabricated (covers the resolved None branch).
    let mut k = AssetKnowledge::default();
    let text = "<root><Components><slot><Type> GhostComponent </Type></slot></Components></root>";
    let model = parse_def(text);
    k.defs.insert(
        "Host".into(),
        ParsedDef {
            name: "Host".into(),
            category: "entity".into(),
            rel_path: "scripts/entity_defs/Host.def".into(),
            text: text.into(),
            model,
        },
    );
    let out = component_types_deep(&k, &k.defs["Host"].model, &mut Vec::new());
    assert_eq!(out[0]["slot"], "slot");
    assert_eq!(out[0]["type"], "GhostComponent");
    assert!(out[0].get("file").is_none());
    assert!(out[0].get("componentTypes").is_none());
    assert!(out[0].get("cycle").is_none());
}

#[test]
fn validate_defs_without_types_text_reports_only_manifest_findings() {
    // types_text None (types.xml not loaded) -> no types diagnostics; an unreadable manifest
    // is still reported faithfully; errors are not silently swallowed because types.xml is missing.
    let k = AssetKnowledge::default();
    let out = k.validate_defs(Some("/definitely/not/a/manifest.xml"));
    let findings = out["findings"].as_array().unwrap();
    assert!(findings.iter().any(|f| f["code"] == "ManifestUnreadable"));
    assert!(
        findings
            .iter()
            .all(|f| f["file"] != "scripts/entity_defs/types.xml"),
        "no types.xml diagnostics without types.xml"
    );
}

#[test]
fn wire_from_json_rejects_multi_key_object_on_scalar_layout() {
    // The tagged form only accepts single-key objects; multi-key objects fall back to ordinary values (a single-field FIXED_DICT
    // `{"hp":100}` is not misjudged as a tagged value) -> type errors are reported faithfully under scalar layouts.
    assert!(wire_from_json(&WireLayout::U16, &json!({"a": 1, "b": 2})).is_err());
    // A single-key tagged object -> take the inner value directly.
    assert_eq!(
        wire_from_json(&WireLayout::U16, &json!({"U16": 7})).unwrap(),
        WireValue::U16(7)
    );
}
