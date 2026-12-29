//! Python semantic model core (KODE-MCP-KB-002 P1).
//!
//! `.def` + `types.xml` + `.py` are three information sources of **one and the same Python type system**
//! (user architecture order 2026-11-08); this surface unifies them into a queryable semantic model:
//!
//! - **type resolution**: def property / types.xml type `type_name` -> Python type
//!   expression (ARRAY -> `list[T]`, FIXED_DICT -> `dict`/implementing class, builtins -> int/float/
//!   str/bool/bytes, alias chains expanded), with resolution path `via`.
//! - **confidence**: determined (builtin scalars) / inferred (types.xml structure/implementedBy)/
//!   unknown (PYTHON dynamic, unresolved names). Never return dynamic types as determined types.
//! - **implementedBy**: the actual in-memory Python object of a FIXED_DICT's `implementedBy="MODULE.Class"` may be a custom class; find and link a same-named class
//!   in `scripts/`.
//! - **unified symbol lookup** (`find_symbol`): entities/entity properties/types.xml types/Python
//!   symbols in one table, properties carry their resolved Python types.
//! - **index status** (`index_status`): scanned surface, symbol count, confidence distribution, resolution errors.
//!
//! boundary (honest): covers only the Python domain of `scripts/` + the resolved def/types.xml in-memory
//! model (no re-resolution); the call graph/data flow surfaces live in kode-python and are not duplicated here. Tantivy/
//! SQLite persistence, incremental updates, Excel, vector semantics are later phases (see design doc §12).

use std::collections::HashMap;
use std::path::Path;

use kode_parser::model::TypeKind;
use serde_json::{json, Value};

use crate::code_index::{collect_symbols, PySymbol};
use crate::kb::AssetKnowledge;

/// type confidence (user order: distinguish determined/inferred/unknown; never return false certainty conclusions to the AI).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Confidence {
    /// statically determined (builtin scalars: int/float/str/bool/bytes etc.).
    Determined,
    /// consistent inference (obtainable consistently from def+types.xml+py; types.xml structures, implementedBy classes).
    Inferred,
    /// unknown (PYTHON dynamic, unresolved names, dynamic properties).
    Unknown,
}

impl Confidence {
    pub fn as_str(&self) -> &'static str {
        match self {
            Confidence::Determined => "determined",
            Confidence::Inferred => "inferred",
            Confidence::Unknown => "unknown",
        }
    }

    /// Inverse of [`Confidence::as_str`] (unknown strings degrade to Unknown).
    pub fn parse(s: &str) -> Confidence {
        match s {
            "determined" => Confidence::Determined,
            "inferred" => Confidence::Inferred,
            _ => Confidence::Unknown,
        }
    }
}

/// resolution result: Python type expression + confidence + resolution path.
#[derive(Debug, Clone)]
pub struct ResolvedPyType {
    pub display: String,
    pub confidence: Confidence,
    pub via: Vec<String>,
}

/// builtin scalar -> Python type (determined). For KBEngine builtin names see all 21 entries in wire_codec builtin.rs;
/// the PYTHON family = pickle dynamic (unknown).
fn builtin_py(name: &str) -> Option<(String, Confidence)> {
    Some(match name {
        "UINT8" | "UINT16" | "UINT32" | "UINT64" => ("int".into(), Confidence::Determined),
        "INT8" | "INT16" | "INT32" | "INT64" => ("int".into(), Confidence::Determined),
        "FLOAT" | "DOUBLE" => ("float".into(), Confidence::Determined),
        "BOOL" => ("bool".into(), Confidence::Determined),
        "STRING" | "UNICODE" => ("str".into(), Confidence::Determined),
        "BLOB" => ("bytes".into(), Confidence::Determined),
        "VECTOR2" => ("Vector2".into(), Confidence::Determined),
        "VECTOR3" => ("Vector3".into(), Confidence::Determined),
        "VECTOR4" => ("Vector4".into(), Confidence::Determined),
        "ENTITYCALL" => ("EntityCall".into(), Confidence::Unknown),
        "PYTHON" | "PY_DICT" | "PY_TUPLE" | "PY_LIST" => ("Any".into(), Confidence::Unknown),
        _ => return None,
    })
}

/// types.xml type name -> **complete** implementedBy symbol (`MODULE.Class` /
/// `MODULE.inst`). The parser normalizes `implemented_by_symbol` to its last segment (losing the module prefix,
/// model.rs convention); here the module prefix is recovered from the raw types.xml text -- otherwise `a.factory`
/// and `b.factory` are treated as the same symbol and the first same-named class wins (see implementation note).
fn implemented_by_full(kb: &AssetKnowledge) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(text) = &kb.types_text else {
        return map;
    };
    let doc = kode_parser::xml::parse(text, false);
    let Some(root) = doc.root() else {
        return map;
    };
    for child in doc.child_elements(root) {
        let e = doc.element(child);
        if let Some(full) = doc.scalar_child_value(child, "implementedBy") {
            let full = full.trim().to_string();
            if !full.is_empty() {
                map.insert(e.name.clone(), full);
            }
        }
    }
    map
}

/// global class lookup by bare class name (fallback; used only when there is no module prefix or the module file is missing).
fn find_py_class<'a>(py: &'a [PySymbol], impl_symbol: &str) -> Option<&'a PySymbol> {
    let impl_symbol = impl_symbol.trim();
    let last = impl_symbol.rsplit('.').next().unwrap_or(impl_symbol);
    py.iter().find(|s| s.kind == "class" && s.name == last)
}

/// implementedBy -> implementing class name. `full_symbol` = the recovered complete symbol
/// (`MODULE.Class` / `MODULE.inst`). Two forms (user order: the engine loads by "module path.
/// implementing object", and the implementing object may be a class or a module-level assignment pointing to an instance):
/// 1. `MODULE.Class`: the class must live in that module file (never found globally by a same-named class name alone).
/// 2. `MODULE.inst` = module-level `inst = Class()`: scan assignments within that module file.
///
/// no module prefix or module missing -> fall back to a global same-named class / bounded scripts-wide scan of the object name;
/// not found -> None (honest, no guessing).
fn implemented_by_class(py: &[PySymbol], root: &Path, full_symbol: &str) -> Option<String> {
    let full_symbol = full_symbol.trim();
    if let Some((module, name)) = full_symbol.rsplit_once('.') {
        let module = module.trim();
        let name = name.trim();
        if let Some(file) = crate::code_index::find_module(root, module) {
            // class form: the class must live in the module.
            if let Some(cls) = crate::code_index::class_in_file(&file, name) {
                return Some(cls);
            }
            // instance form: module-level `inst = Class()`.
            if let Ok(source) = std::fs::read_to_string(&file) {
                if let Some(cls) = crate::code_index::instance_class_in_source(&source, name) {
                    return Some(cls);
                }
            }
            // module present but neither form hits -> unattributable (honest None, no cross-module guessing).
            return None;
        }
        // module file not found: name may be a bare class name, or an instance name that lost its module prefix during normalization.
        if let Some(cls) = find_py_class(py, name) {
            return Some(cls.name.clone());
        }
        return crate::code_index::find_instance_class(root, name);
    }
    // no dot (already a bare name in the type declaration): global same-named class; otherwise possibly a module-stripped instance name.
    if let Some(cls) = find_py_class(py, full_symbol) {
        return Some(cls.name.clone());
    }
    crate::code_index::find_instance_class(root, full_symbol)
}

/// type name -> Python type expression (recursive expansion; depth guard against cycles).
/// `via` collects the resolution path (types.xml/alias.xml names) so the AI can trace causes.
/// `impl_full` = types.xml type name -> complete implementedBy symbol (see
/// [`implemented_by_full`]; callers build it once per query and reuse).
fn resolve_py_type(
    kb: &AssetKnowledge,
    py: &[PySymbol],
    root: &Path,
    name: &str,
    depth: usize,
    via: &mut Vec<String>,
    impl_full: &HashMap<String, String>,
) -> ResolvedPyType {
    if depth > 8 {
        return ResolvedPyType {
            display: "Any".into(),
            confidence: Confidence::Unknown,
            via: via.clone(),
        };
    }
    if let Some((display, confidence)) = builtin_py(name) {
        return ResolvedPyType {
            display,
            confidence,
            via: via.clone(),
        };
    }
    if let Some(decl) = kb.types.types.iter().find(|t| t.name == name) {
        via.push(format!("types.xml:{name}"));
        return match decl.kind {
            TypeKind::Builtin => {
                if let Some(target) = &decl.directive {
                    return resolve_py_type(kb, py, root, target, depth + 1, via, impl_full);
                }
                ResolvedPyType {
                    display: name.into(),
                    confidence: Confidence::Unknown,
                    via: via.clone(),
                }
            }
            TypeKind::Array => {
                let elem = decl.element_ref.as_deref().unwrap_or("STRING");
                let inner = resolve_py_type(kb, py, root, elem, depth + 1, via, impl_full);
                // the ARRAY container is a types.xml structure (not a builtin) -> at least inferred; if the element is unknown
                // the whole thing is unknown (never fabricate list[Any] as determined).
                let confidence = inner.confidence.max(Confidence::Inferred);
                ResolvedPyType {
                    display: format!("list[{}]", inner.display),
                    confidence,
                    via: via.clone(),
                }
            }
            TypeKind::FixedDict => {
                if let Some(impl_symbol) = &decl.implemented_by_symbol {
                    // prefer the recovered complete symbol (MODULE.Class/MODULE.inst), preserving module identity.
                    let full = impl_full
                        .get(name)
                        .map(|s| s.as_str())
                        .unwrap_or(impl_symbol.as_str());
                    if let Some(cls) = implemented_by_class(py, root, full) {
                        // implementedBy -> custom Python class (class form or instance-assignment form).
                        via.push(format!("implementedBy:{full}"));
                        ResolvedPyType {
                            display: cls,
                            confidence: Confidence::Inferred,
                            via: via.clone(),
                        }
                    } else {
                        // type declaration known but the implementing class not found in its module/scripts -> statically
                        // unobtainable, honest Unknown (never return an unresolved class as inferred).
                        via.push(format!("implementedBy:{full}(class-not-found)"));
                        ResolvedPyType {
                            display: name.into(),
                            confidence: Confidence::Unknown,
                            via: via.clone(),
                        }
                    }
                } else {
                    ResolvedPyType {
                        display: "dict".into(),
                        confidence: Confidence::Inferred,
                        via: via.clone(),
                    }
                }
            }
        };
    } else if let Some(alias) = kb.alias.aliases.iter().find(|a| a.name == name) {
        via.push(format!("alias.xml:{name}"));
        return resolve_py_type(kb, py, root, &alias.alias_type, depth + 1, via, impl_full);
    }
    // unresolved: honestly unknown, no fabrication.
    ResolvedPyType {
        display: name.into(),
        confidence: Confidence::Unknown,
        via: via.clone(),
    }
}

/// one resolution carrying the complete implementedBy symbol table (query-level: build `impl_full` once and reuse).
fn resolve_with(
    kb: &AssetKnowledge,
    py: &[PySymbol],
    root: &Path,
    name: &str,
    impl_full: &HashMap<String, String>,
) -> ResolvedPyType {
    resolve_py_type(kb, py, root, name, 0, &mut Vec::new(), impl_full)
}

/// property type resolution: handles the **inline container** of def properties (`type_name` of
/// `<Type>ARRAY<of>UINT32</of></Type>` is `ARRAY` while the element sits in `type_refs[0]`; `FIXED_DICT` inline -> dict).
/// named types (custom name/builtin) go through [`resolve_with`].
fn resolve_prop(
    kb: &AssetKnowledge,
    py: &[PySymbol],
    root: &Path,
    prop: &kode_parser::model::PropertyDef,
    impl_full: &HashMap<String, String>,
) -> ResolvedPyType {
    let type_name = prop.type_name.as_deref().unwrap_or("STRING");
    if type_name == "ARRAY" {
        if let Some(elem) = prop.type_refs.first() {
            let inner = resolve_with(kb, py, root, elem, impl_full);
            // inline ARRAY container -> at least inferred (element unknown means the whole is unknown).
            return ResolvedPyType {
                display: format!("list[{}]", inner.display),
                confidence: inner.confidence.max(Confidence::Inferred),
                via: inner.via,
            };
        }
    }
    if type_name == "FIXED_DICT" {
        return ResolvedPyType {
            display: "dict".into(),
            confidence: Confidence::Inferred,
            via: vec!["inline-FIXED_DICT".into()],
        };
    }
    resolve_with(kb, py, root, type_name, impl_full)
}

/// Read one exact symbol from the already loaded KB. This deliberately avoids
/// `collect_symbols` and any workspace discovery: MCP type queries are bounded
/// to the requested DEF/type declaration and the in-memory type tables.
pub fn query_type_fact(kb: &AssetKnowledge, root: &Path, symbol: &str) -> Result<Value, String> {
    let symbol = symbol.trim();
    if symbol.is_empty() {
        return Err("empty qualified symbol".into());
    }
    let mut source: Option<(String, usize, String)> = None;
    let mut annotation: Option<Value> = None;
    let mut via = Vec::new();
    if let Some(type_name) = symbol.strip_prefix("type:") {
        if let Some(decl) = kb.types.types.iter().find(|decl| decl.name == type_name) {
            source = Some((
                root.join("scripts/entity_defs/types.xml")
                    .to_string_lossy()
                    .into_owned(),
                decl.line,
                "types.xml declaration".into(),
            ));
            annotation = Some(type_expression_for_name(
                kb,
                type_name,
                0,
                &mut Vec::new(),
                &mut via,
            ));
        } else if let Some(alias) = kb
            .alias
            .aliases
            .iter()
            .find(|alias| alias.name == type_name)
        {
            source = Some((
                root.join("scripts/entity_defs/alias.xml")
                    .to_string_lossy()
                    .into_owned(),
                alias.line,
                "alias.xml declaration".into(),
            ));
            annotation = Some(type_expression_for_name(
                kb,
                &alias.alias_type,
                0,
                &mut Vec::new(),
                &mut via,
            ));
        }
    } else {
        let parts: Vec<&str> = symbol.split('.').collect();
        if parts.len() == 2 {
            if let Some(def) = kb.defs.get(parts[0]) {
                let matches: Vec<_> = def
                    .model
                    .properties
                    .iter()
                    .filter(|property| property.name == parts[1])
                    .collect();
                if matches.len() == 1 {
                    let property = matches[0];
                    source = Some((
                        root.join(&def.rel_path).to_string_lossy().into_owned(),
                        property.line.saturating_sub(1),
                        format!("{}.{} DEF property", def.name, property.name),
                    ));
                    annotation = Some(type_expression_for_property(kb, property, &mut via));
                } else if matches.len() > 1 {
                    let candidates: Vec<_> = matches
                        .iter()
                        .map(|property| type_expression_for_property(kb, property, &mut via))
                        .collect();
                    let evidence: Vec<_> = matches.iter().map(|property| json!({
                        "source": "engine", "uri": root.join(&def.rel_path),
                        "line": property.line.saturating_sub(1), "version": fact_version(kb, &def.text),
                        "detail": format!("duplicate declaration {}.{}", def.name, property.name)
                    })).collect();
                    return Ok(json!({
                        "qualifiedSymbol": symbol,
                        "type": {"kind": "conflict", "candidates": candidates},
                        "evidence": evidence,
                        "version": fact_version(kb, &def.text)
                    }));
                }
            }
        } else if parts.len() == 3 {
            if let Some(def) = kb.defs.get(parts[0]) {
                let (methods, section) = match parts[1] {
                    "BaseMethods" => (&def.model.base_methods, "BaseMethods"),
                    "CellMethods" => (&def.model.cell_methods, "CellMethods"),
                    "ClientMethods" => (&def.model.client_methods, "ClientMethods"),
                    _ => return Err(
                        "qualified method must include BaseMethods, CellMethods, or ClientMethods"
                            .into(),
                    ),
                };
                let matches: Vec<_> = methods
                    .iter()
                    .filter(|method| method.name == parts[2])
                    .collect();
                if matches.len() == 1 {
                    let method = matches[0];
                    source = Some((
                        root.join(&def.rel_path).to_string_lossy().into_owned(),
                        method.line.saturating_sub(1),
                        format!("{}.{}.{} DEF return", def.name, section, method.name),
                    ));
                    if let Some(return_type) = method.return_type.as_deref() {
                        annotation = Some(type_expression_for_name(
                            kb,
                            return_type,
                            0,
                            &mut Vec::new(),
                            &mut via,
                        ));
                    }
                }
            }
        }
    }
    let Some((uri, line, detail)) = source else {
        return Ok(json!({
            "qualifiedSymbol": symbol,
            "type": {"kind": "unknown", "reason": "exact symbol not found in loaded DEF/type declarations"},
            "evidence": [],
            "version": 0
        }));
    };
    let source_text = if uri.ends_with("types.xml") {
        kb.types_text.as_deref().unwrap_or("")
    } else if uri.ends_with("alias.xml") {
        kb.alias_text.as_deref().unwrap_or("")
    } else {
        kb.defs
            .values()
            .find(|def| root.join(&def.rel_path).to_string_lossy() == uri)
            .map(|def| def.text.as_str())
            .unwrap_or("")
    };
    let version = fact_version(kb, source_text);
    Ok(json!({
        "qualifiedSymbol": symbol,
        "type": annotation.unwrap_or_else(|| json!({"kind": "unknown", "reason": "declaration has no supported type"})),
        "evidence": [{"source": "engine", "uri": uri, "line": line, "version": version, "detail": format!("{detail}; via {}", via.join(" -> "))}],
        "version": version
    }))
}

fn fact_version(kb: &AssetKnowledge, source_text: &str) -> u64 {
    let mut input = Vec::with_capacity(
        source_text.len()
            + kb.types_text.as_deref().unwrap_or("").len()
            + kb.alias_text.as_deref().unwrap_or("").len()
            + 2,
    );
    input.extend_from_slice(source_text.as_bytes());
    input.push(0);
    input.extend_from_slice(kb.types_text.as_deref().unwrap_or("").as_bytes());
    input.push(0);
    input.extend_from_slice(kb.alias_text.as_deref().unwrap_or("").as_bytes());
    declaration_version(&input)
}

// Same byte framing and JS-safe integer as declarationVersion in typeQueryService.ts.
fn declaration_version(input: &[u8]) -> u64 {
    use sha2::{Digest, Sha256};
    u64::from_le_bytes(Sha256::digest(input)[..8].try_into().unwrap_or([0; 8]))
        & ((1_u64 << 53) - 1)
}

fn type_expression_for_property(
    kb: &AssetKnowledge,
    property: &kode_parser::model::PropertyDef,
    via: &mut Vec<String>,
) -> Value {
    match property.type_name.as_deref().unwrap_or("STRING") {
        "ARRAY" => property.array_element.as_deref()
            .map(|element| json!({"kind": "named", "name": "list", "args": [type_expression_for_property(kb, element, via)]}))
            .unwrap_or_else(|| json!({"kind": "unknown", "reason": "array element type is missing"})),
        "FIXED_DICT" => json!({"kind": "named", "name": "dict"}),
        name => type_expression_for_name(kb, name, 0, &mut Vec::new(), via),
    }
}

fn type_expression_for_name(
    kb: &AssetKnowledge,
    name: &str,
    depth: usize,
    seen: &mut Vec<String>,
    via: &mut Vec<String>,
) -> Value {
    if depth > 8 || seen.iter().any(|visited| visited == name) {
        return json!({"kind": "unknown", "reason": "type alias cycle or depth limit"});
    }
    if let Some((display, confidence)) = builtin_py(name) {
        via.push(format!("builtin:{name}"));
        return if confidence == Confidence::Unknown {
            json!({"kind": "unknown", "reason": format!("{name} is dynamic")})
        } else {
            json!({"kind": "named", "name": display})
        };
    }
    seen.push(name.to_string());
    if let Some(decl) = kb.types.types.iter().find(|decl| decl.name == name) {
        via.push(format!("types.xml:{name}"));
        let result = match decl.kind {
            TypeKind::Array => decl.element_ref.as_deref()
                .map(|element| json!({"kind": "named", "name": "list", "args": [type_expression_for_name(kb, element, depth + 1, seen, via)]}))
                .unwrap_or_else(|| json!({"kind": "unknown", "reason": "array element type is missing"})),
            TypeKind::FixedDict if decl.implemented_by_symbol.is_some() => json!({"kind": "unknown", "reason": "implementedBy requires Python symbol indexing"}),
            TypeKind::FixedDict => json!({"kind": "named", "name": "dict"}),
            TypeKind::Builtin => decl.directive.as_deref()
                .map(|target| type_expression_for_name(kb, target, depth + 1, seen, via))
                .unwrap_or_else(|| json!({"kind": "unknown", "reason": "built-in type has no directive"})),
        };
        seen.pop();
        return result;
    }
    if let Some(alias) = kb.alias.aliases.iter().find(|alias| alias.name == name) {
        via.push(format!("alias.xml:{name}"));
        let result = type_expression_for_name(kb, &alias.alias_type, depth + 1, seen, via);
        seen.pop();
        return result;
    }
    seen.pop();
    json!({"kind": "unknown", "reason": format!("unresolved type {name}")})
}

/// single resolution for tests (builds the complete implementedBy symbol table).
#[cfg(test)]
fn res(kb: &AssetKnowledge, py: &[PySymbol], root: &Path, name: &str) -> ResolvedPyType {
    let impl_full = implemented_by_full(kb);
    resolve_with(kb, py, root, name, &impl_full)
}

fn py_match_json(sym: &PySymbol) -> Value {
    let mut entry = json!({
        "name": sym.name,
        "kind": sym.kind,
        "file": sym.file.to_string_lossy(),
        "line": sym.line,
    });
    if let Some(class) = &sym.class {
        entry["class"] = Value::String(class.clone());
    }
    entry
}

/// `find_symbol`: unified symbol lookup -- entity / entity property / types.xml type /
/// Python symbols in one table. Properties carry the resolved Python type + confidence + resolution path.
pub fn find_symbol(
    kb: &AssetKnowledge,
    root: &Path,
    query: &str,
    limit: usize,
) -> Result<Value, String> {
    let query = query.trim();
    if query.is_empty() {
        return Err("empty symbol query".to_string());
    }
    let q = query.to_lowercase();
    let py = collect_symbols(root);
    let impl_full = implemented_by_full(kb);
    let mut matches: Vec<Value> = Vec::new();
    let push = |m: Value, matches: &mut Vec<Value>| -> bool {
        matches.push(m);
        matches.len() >= limit
    };

    // entity (def file name = entity name).
    for def in kb.defs.values() {
        if !def.name.to_lowercase().contains(&q) {
            continue;
        }
        if push(
            json!({
                "name": def.name,
                "kind": "entity",
                "file": def.rel_path,
                "line": 1,
                "propertyCount": def.model.properties.len(),
            }),
            &mut matches,
        ) {
            return Ok(json!({"query": query, "count": matches.len(), "matches": matches}));
        }
    }

    // entity property (def property -> Python type resolution).
    for def in kb.defs.values() {
        for prop in &def.model.properties {
            if !prop.name.to_lowercase().contains(&q) {
                continue;
            }
            let type_name = prop.type_name.as_deref().unwrap_or("STRING");
            let resolved = resolve_prop(kb, &py, root, prop, &impl_full);
            if push(
                json!({
                    "name": prop.name,
                    "kind": "entity-property",
                    "entity": def.name,
                    "file": def.rel_path,
                    "line": prop.line,
                    "declaredType": type_name,
                    "pyType": resolved.display,
                    "confidence": resolved.confidence.as_str(),
                    "via": resolved.via,
                }),
                &mut matches,
            ) {
                return Ok(json!({"query": query, "count": matches.len(), "matches": matches}));
            }
        }
    }

    // types.xml type.
    for decl in &kb.types.types {
        if !decl.name.to_lowercase().contains(&q) {
            continue;
        }
        let resolved = resolve_with(kb, &py, root, &decl.name, &impl_full);
        if push(
            json!({
                "name": decl.name,
                "kind": "type",
                "file": "scripts/entity_defs/types.xml",
                "line": decl.line,
                "kindOf": format!("{:?}", decl.kind),
                "implementedBy": decl.implemented_by_symbol,
                "pyType": resolved.display,
                "confidence": resolved.confidence.as_str(),
            }),
            &mut matches,
        ) {
            return Ok(json!({"query": query, "count": matches.len(), "matches": matches}));
        }
    }

    // Python symbol.
    for sym in &py {
        if !sym.name.to_lowercase().contains(&q) {
            continue;
        }
        if push(py_match_json(sym), &mut matches) {
            return Ok(json!({"query": query, "count": matches.len(), "matches": matches}));
        }
    }

    Ok(json!({"query": query, "count": matches.len(), "matches": matches}))
}

/// cross-format reference edges (produced by configurable project rules, not auto-asserted by same name; the P1 surface works from resolved data).
struct RefEdge {
    from: String,
    to: String,
    relation: &'static str,
    rule: &'static str,
    confidence: Confidence,
    from_file: String,
    from_line: usize,
    to_file: Option<String>,
    to_line: Option<usize>,
}

/// full semantic reference edges (bounded: defs x properties/methods + types x implementedBy).
/// same-name heuristic edges (entity<->class, method<->method) rely on names only, with no signature/domain validation -> marked
/// `Unknown` by design (never `Determined`; see design doc §10). implementedBy edges resolve by
/// module identity (class/instance assignment within the module), not by global same-name guessing.
fn build_edges(kb: &AssetKnowledge, py: &[PySymbol], root: &Path) -> Vec<RefEdge> {
    let impl_full = implemented_by_full(kb);
    let mut edges = Vec::new();
    for def in kb.defs.values() {
        // entity <-> same-named Python class (entity name = def file name stripped of .def; same-name heuristic edge -> Unknown).
        if let Some(cls) = py.iter().find(|s| s.kind == "class" && s.name == def.name) {
            edges.push(RefEdge {
                from: format!("def:{}.def", def.name),
                to: format!("py:{}", cls.name),
                relation: "implements",
                rule: "entity-class-name",
                confidence: Confidence::Unknown,
                from_file: def.rel_path.clone(),
                from_line: 1,
                to_file: Some(cls.file.to_string_lossy().into_owned()),
                to_line: Some(cls.line),
            });
        }
        // property -> types.xml/alias type.
        for prop in &def.model.properties {
            let type_name = prop.type_name.as_deref().unwrap_or("STRING");
            let resolved = resolve_prop(kb, py, root, prop, &impl_full);
            if resolved
                .via
                .iter()
                .any(|v| v.contains("types.xml:") || v.contains("alias.xml:"))
            {
                // target line = the types.xml/alias.xml declaration line (precise location, not omitted).
                let to_line = kb
                    .types
                    .types
                    .iter()
                    .find(|t| t.name == type_name)
                    .map(|t| t.line);
                edges.push(RefEdge {
                    from: format!("def:{}.{}", def.name, prop.name),
                    to: format!("types:{}", type_name),
                    relation: "references",
                    rule: "types.xml type-reference",
                    confidence: resolved.confidence,
                    from_file: def.rel_path.clone(),
                    from_line: prop.line,
                    to_file: Some("scripts/entity_defs/types.xml".into()),
                    to_line,
                });
            }
            // implementedBy -> Python class (class form or instance-assignment form, by module identity).
            if let Some(decl) = kb.types.types.iter().find(|t| t.name == type_name) {
                if let Some(impl_sym) = &decl.implemented_by_symbol {
                    let full = impl_full
                        .get(type_name)
                        .map(|s| s.as_str())
                        .unwrap_or(impl_sym.as_str());
                    if let Some(cls) = implemented_by_class(py, root, full) {
                        let sym = py.iter().find(|s| s.kind == "class" && s.name == cls);
                        edges.push(RefEdge {
                            from: format!("def:{}.{}", def.name, prop.name),
                            to: format!("py:{cls}"),
                            relation: "implements",
                            rule: "implementedBy",
                            confidence: Confidence::Inferred,
                            from_file: def.rel_path.clone(),
                            from_line: prop.line,
                            to_file: sym.map(|s| s.file.to_string_lossy().into_owned()),
                            to_line: sym.map(|s| s.line),
                        });
                    }
                }
            }
        }
        // remote method -> same-named Python method (inside the entity class; same-name heuristic edge -> Unknown).
        for m in def
            .model
            .base_methods
            .iter()
            .chain(&def.model.cell_methods)
            .chain(&def.model.client_methods)
        {
            if let Some(method) = py.iter().find(|s| {
                s.kind == "method"
                    && s.class.as_deref() == Some(def.name.as_str())
                    && s.name == m.name
            }) {
                edges.push(RefEdge {
                    from: format!("def:{}.{}", def.name, m.name),
                    to: format!("py:{}.{}", def.name, m.name),
                    relation: "implements",
                    rule: "def-method-name",
                    confidence: Confidence::Unknown,
                    from_file: def.rel_path.clone(),
                    from_line: m.line,
                    to_file: Some(method.file.to_string_lossy().into_owned()),
                    to_line: Some(method.line),
                });
            }
        }
    }
    // types.xml implementedBy -> Python class (independent of def property references, by module identity).
    for decl in &kb.types.types {
        if let Some(impl_sym) = &decl.implemented_by_symbol {
            let full = impl_full
                .get(&decl.name)
                .map(|s| s.as_str())
                .unwrap_or(impl_sym.as_str());
            if let Some(cls) = implemented_by_class(py, root, full) {
                let sym = py.iter().find(|s| s.kind == "class" && s.name == cls);
                edges.push(RefEdge {
                    from: format!("types:{}", decl.name),
                    to: format!("py:{cls}"),
                    relation: "implements",
                    rule: "implementedBy",
                    confidence: Confidence::Inferred,
                    from_file: "scripts/entity_defs/types.xml".into(),
                    from_line: decl.line,
                    to_file: sym.map(|s| s.file.to_string_lossy().into_owned()),
                    to_line: sym.map(|s| s.line),
                });
            }
        }
    }
    edges
}

/// P2 storage face (additive; the P1 `find_references` path is untouched):
/// one exported edge row for persisting in SQLite.
#[derive(Debug, Clone)]
pub(crate) struct SemanticEdgeRow {
    pub from: String,
    pub to: String,
    pub relation: &'static str,
    pub rule: &'static str,
    pub confidence: Confidence,
    /// Endpoint file hints (P4 get_dependencies bridge uses them to pick the
    /// right node when several files carry the same name).
    pub from_file: Option<String>,
    pub to_file: Option<String>,
}

/// Export the semantic edge set built by the P1 rules (KODE-MCP-KB-002 P2,
/// design doc §5/§10) for persistence. Reuses [`build_edges`] verbatim —
/// single source of reference-edge vocabulary.
pub(crate) fn semantic_edge_rows(
    kb: &AssetKnowledge,
    py: &[PySymbol],
    root: &Path,
) -> Vec<SemanticEdgeRow> {
    build_edges(kb, py, root)
        .into_iter()
        .map(|e| SemanticEdgeRow {
            from: e.from,
            to: e.to,
            relation: e.relation,
            rule: e.rule,
            confidence: e.confidence,
            from_file: Some(e.from_file),
            to_file: e.to_file,
        })
        .collect()
}

/// `find_references`: look up cross-format edges referencing a symbol/config (source node, target node,
/// relation, producing rule, confidence, both endpoints file:line). Answers "what else does changing this affect".
pub fn find_references(
    kb: &AssetKnowledge,
    root: &Path,
    symbol: &str,
    limit: usize,
) -> Result<Value, String> {
    let symbol = symbol.trim();
    if symbol.is_empty() {
        return Err("empty symbol query".to_string());
    }
    let q = symbol.to_lowercase();
    let py = collect_symbols(root);
    let mut matches = Vec::new();
    for edge in build_edges(kb, &py, root) {
        let hit = edge.from.to_lowercase().contains(&q)
            || edge.to.to_lowercase().contains(&q)
            || edge
                .from
                .split(':')
                .next_back()
                .unwrap_or("")
                .to_lowercase()
                .contains(&q)
            || edge
                .to
                .split(':')
                .next_back()
                .unwrap_or("")
                .to_lowercase()
                .contains(&q);
        if !hit {
            continue;
        }
        let mut entry = json!({
            "from": edge.from,
            "to": edge.to,
            "relation": edge.relation,
            "rule": edge.rule,
            "confidence": edge.confidence.as_str(),
            "fromFile": edge.from_file,
            "fromLine": edge.from_line,
        });
        if let Some(f) = &edge.to_file {
            entry["toFile"] = Value::String(f.clone());
        }
        if let Some(l) = edge.to_line {
            entry["toLine"] = Value::from(l);
        }
        matches.push(entry);
        if matches.len() >= limit {
            break;
        }
    }
    Ok(json!({
        "symbol": symbol,
        "count": matches.len(),
        "matches": matches,
    }))
}

/// `index_status`: index surface status -- scanned file count, symbol count, confidence distribution, load errors.
/// the Python scan surface reports file count/truncation/scan errors honestly (truncation or a bad file is never masked as "healthy").
pub fn index_status(kb: &AssetKnowledge, root: &Path) -> Value {
    let py = collect_symbols(root);
    let impl_full = implemented_by_full(kb);
    let scan = crate::bounded_scan::collect(
        &[root.join("scripts")],
        "py",
        crate::code_index::SKIP_DIRS,
        crate::code_index::MAX_FILES,
    );
    let mut confidence = [0usize; 3];
    let mut with_resolution = 0usize;
    for def in kb.defs.values() {
        for prop in &def.model.properties {
            let resolved = resolve_prop(kb, &py, root, prop, &impl_full);
            confidence[resolved.confidence as usize] += 1;
            with_resolution += 1;
        }
    }
    for decl in &kb.types.types {
        let resolved = resolve_with(kb, &py, root, &decl.name, &impl_full);
        confidence[resolved.confidence as usize] += 1;
        with_resolution += 1;
    }
    json!({
        "pythonFiles": {
            "files": scan.files.len(),
            "symbols": py.len(),
            "truncated": scan.truncated,
            "scanErrors": scan.errors,
        },
        "schema": {
            "defs": kb.defs.len(),
            "types": kb.types.types.len(),
            "aliases": kb.alias.aliases.len(),
        },
        "resolution": {
            "resolvedTypes": with_resolution,
            "determined": confidence[0],
            "inferred": confidence[1],
            "unknown": confidence[2],
        },
        "loadErrors": kb.load_errors,
    })
}

/// `query_xml`: navigate the resolved XML knowledge structure by element path (KODE-MCP-KB-001 item 5).
/// supported:
/// - `types.<Name>` -- types.xml type declarations (kind/implementedBy/fields included).
/// - `entity.<Name>` -- def entities (property/method summary).
/// - `entity.<Name>.Properties.<prop>` -- a single property (with the resolved Python type).
///
/// property resolution shares the same set as [`find_symbol`] (pass `root`; implementedBy resolves by
/// module identity, never degrading to a type name via an empty symbol table). The "meaning" surface of config keys is owned by
/// why_setting/list_config_settings/get_final_config (this surface handles only XML
/// element structure and does not duplicate config Q&A).
pub fn query_xml(kb: &AssetKnowledge, root: &Path, path: &str) -> Result<Value, String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("empty path".to_string());
    }
    let parts: Vec<&str> = path.split('.').collect();
    match parts.as_slice() {
        ["types", name] => {
            let decl = kb
                .types
                .types
                .iter()
                .find(|t| t.name == *name)
                .ok_or_else(|| format!("type not found: {name}"))?;
            Ok(json!({
                "node": "type",
                "name": decl.name,
                "kind": format!("{:?}", decl.kind),
                "line": decl.line,
                "file": "scripts/entity_defs/types.xml",
                "implementedBy": decl.implemented_by_symbol,
                "directive": decl.directive,
                "fields": decl.field_refs,
                "element": decl.element_ref,
            }))
        }
        ["entity", name] => {
            let def = kb
                .defs
                .get(*name)
                .ok_or_else(|| format!("entity not found: {name}"))?;
            let props: Vec<Value> = def
                .model
                .properties
                .iter()
                .map(|p| json!({"name": p.name, "line": p.line, "type": p.type_name}))
                .collect();
            Ok(json!({
                "node": "entity",
                "name": def.name,
                "file": def.rel_path,
                "category": def.category,
                "propertyCount": def.model.properties.len(),
                "baseMethodCount": def.model.base_methods.len(),
                "cellMethodCount": def.model.cell_methods.len(),
                "clientMethodCount": def.model.client_methods.len(),
                "parent": def.model.parent,
                "properties": props,
            }))
        }
        ["entity", name, "Properties", prop] => {
            let def = kb
                .defs
                .get(*name)
                .ok_or_else(|| format!("entity not found: {name}"))?;
            let p = def
                .model
                .properties
                .iter()
                .find(|p| p.name == *prop)
                .ok_or_else(|| format!("property not found: {name}.{prop}"))?;
            let type_name = p.type_name.as_deref().unwrap_or("STRING");
            let py = collect_symbols(root);
            let impl_full = implemented_by_full(kb);
            let resolved = resolve_prop(kb, &py, root, p, &impl_full);
            Ok(json!({
                "node": "property",
                "entity": def.name,
                "name": p.name,
                "line": p.line,
                "file": def.rel_path,
                "declaredType": type_name,
                "pyType": resolved.display,
                "confidence": resolved.confidence.as_str(),
                "flags": p.flags,
                "persistent": p.persistent,
                "defaultValue": p.default_value,
            }))
        }
        _ => Err(format!(
            "unrecognized path: {path} (expected types.<Name> | entity.<Name> | entity.<Name>.Properties.<prop>)"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn method_evidence_matches_the_extension_projection() {
        let mut knowledge = AssetKnowledge::default();
        let text = "<root><BaseMethods><coins><ReturnType>UINT32</ReturnType></coins></BaseMethods></root>";
        knowledge.defs.insert(
            "Avatar".into(),
            crate::kb::ParsedDef {
                name: "Avatar".into(),
                category: "entity".into(),
                rel_path: "scripts/entity_defs/Avatar.def".into(),
                text: text.into(),
                model: kode_parser::model::parse_def(text),
            },
        );
        let fact = query_type_fact(&knowledge, &root(), "Avatar.BaseMethods.coins").unwrap();
        assert_eq!(fact["evidence"][0]["source"], "engine");
        assert_eq!(fact["version"], 2055967238463461_u64);
        assert_eq!(fact["version"], fact["evidence"][0]["version"]);
    }

    fn kb() -> AssetKnowledge {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("templates/assets");
        AssetKnowledge::load(&root)
    }

    fn root() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("templates/assets")
    }

    #[test]
    fn builtin_resolves_determined() {
        let k = kb();
        let r = res(&k, &[], &root(), "UINT32");
        assert_eq!(r.display, "int");
        assert_eq!(r.confidence, Confidence::Determined);
    }

    #[test]
    fn alias_chain_expands_to_builtin() {
        let k = kb();
        // ITEM_ID = UINT16 (alias chain).
        let r = res(&k, &[], &root(), "ITEM_ID");
        assert_eq!(r.display, "int");
        assert_eq!(r.confidence, Confidence::Determined);
        assert!(r.via.iter().any(|v| v.contains("ITEM_ID")));
    }

    #[test]
    fn array_type_becomes_list_of_element() {
        let k = kb();
        // ITEM_IDS = ARRAY of ITEM_ID → list[int]。
        let r = res(&k, &[], &root(), "ITEM_IDS");
        assert_eq!(r.display, "list[int]");
        assert_eq!(r.confidence, Confidence::Inferred);
    }

    #[test]
    fn fixed_dict_with_implemented_by_resolves_to_python_class_when_found() {
        let k = kb();
        let root = root();
        let py = collect_symbols(&root);
        // SKILL_SLOT implementedBy -> look up the class in the SKILL_SLOT_DATA module (fixture scripts).
        // instance-assignment form (weapon_skill_slot_list_inst = weapon_skill_slot_list())
        // should resolve to the class name, not the type name.
        let r = res(&k, &py, &root, "SKILL_SLOT");
        assert_eq!(r.confidence, Confidence::Inferred);
        assert!(r.via.iter().any(|v| v.starts_with("implementedBy:")));
        // instance-assignment resolution succeeded -> assert the resolved class name (no longer the type name).
        assert_eq!(r.display, "weapon_skill_slot_list");
    }

    #[test]
    fn unknown_type_is_unknown_not_guessed() {
        let k = kb();
        let r = res(&k, &[], &root(), "NO_SUCH_TYPE");
        assert_eq!(r.confidence, Confidence::Unknown);
        assert_eq!(r.display, "NO_SUCH_TYPE");
    }

    #[test]
    fn find_symbol_looks_up_entity_property_and_type() {
        let k = kb();
        let root = root();
        let out = find_symbol(&k, &root, "level", 20).expect("answer");
        // Module split (2026-11-29): level is declared in interfaces/Combat.def,
        // so the match attributes to the defining def, not Avatar.
        let m = out["matches"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["kind"] == "entity-property")
            .expect("property");
        assert_eq!(m["entity"], "Combat");
        assert_eq!(m["pyType"], "int");
        assert_eq!(m["confidence"], "determined");
    }

    #[test]
    fn find_references_traces_implemented_by_to_python_class() {
        let k = kb();
        let root = root();
        // reference edges of SKILL_SLOT (types.xml FIXED_DICT + implementedBy).
        let out = find_references(&k, &root, "SKILL_SLOT", 20).expect("answer");
        assert!(out["count"].as_u64().unwrap() >= 1);
        // at least one implements edge (the implementedBy rule) points to a Python class.
        let implements = out["matches"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["rule"] == "implementedBy" && m["relation"] == "implements");
        assert!(implements, "expected an implementedBy edge");
    }

    #[test]
    fn find_references_empty_query_is_error() {
        let k = kb();
        let root = root();
        assert!(find_references(&k, &root, " ", 20).is_err());
    }

    #[test]
    fn index_status_reports_confidence_distribution() {
        let k = kb();
        let root = root();
        let out = index_status(&k, &root);
        assert!(out["schema"]["defs"].as_u64().unwrap() >= 1);
        assert!(out["resolution"]["resolvedTypes"].as_u64().unwrap() >= 1);
        // all three distribution entries exist and sum = resolved count.
        let total = out["resolution"]["determined"].as_u64().unwrap()
            + out["resolution"]["inferred"].as_u64().unwrap()
            + out["resolution"]["unknown"].as_u64().unwrap();
        assert_eq!(total, out["resolution"]["resolvedTypes"].as_u64().unwrap());
    }

    #[test]
    fn query_xml_navigates_type_entity_and_property() {
        let k = kb();
        // types.<Name>: SKILL_SLOT type declaration (implementedBy present).
        let t = query_xml(&k, &root(), "types.SKILL_SLOT").expect("type");
        assert_eq!(t["node"], "type");
        assert_eq!(t["kind"], "FixedDict");
        assert!(t["implementedBy"].as_str().is_some());

        // entity.<Name>: Avatar def summary.
        let e = query_xml(&k, &root(), "entity.Avatar").expect("entity");
        assert_eq!(e["name"], "Avatar");
        assert!(e["propertyCount"].as_u64().unwrap() >= 1);

        // entity.<Name>.Properties.<prop>: property (with resolved Python type).
        // Module split (2026-11-29): level lives in interfaces/Combat.def, so
        // the def-keyed path addresses Combat, not Avatar.
        let p = query_xml(&k, &root(), "entity.Combat.Properties.level").expect("property");
        assert_eq!(p["name"], "level");
        assert_eq!(p["declaredType"], "UINT32");
        assert_eq!(p["pyType"], "int");
        assert_eq!(p["confidence"], "determined");
    }

    #[test]
    fn query_xml_unknown_path_is_error() {
        let k = kb();
        assert!(query_xml(&k, &root(), "types.NoSuch").is_err());
        assert!(query_xml(&k, &root(), "entity.NoSuch").is_err());
        assert!(query_xml(&k, &root(), "entity.Avatar.Properties.NoSuch").is_err());
        assert!(query_xml(&k, &root(), "garbage").is_err());
        // empty path -> explicit error (same honesty surface as an empty query).
        assert!(query_xml(&k, &root(), "   ").is_err());
    }

    // ---- implementedBy module identity (prove-red: the old code searched globally by bare name, so `mod_b.factory`
    //      would wrongly hit mod_a's same-named class). ----
    #[test]
    fn implemented_by_requires_class_in_declared_module() {
        let root = std::env::temp_dir().join(format!("kode-mcp-mod-id-{}", std::process::id()));
        let scripts = root.join("scripts");
        std::fs::create_dir_all(&scripts).unwrap();
        std::fs::write(scripts.join("mod_a.py"), "class factory:\n    pass\n").unwrap();
        std::fs::write(scripts.join("mod_b.py"), "class unrelated:\n    pass\n").unwrap();
        let py = collect_symbols(&root);
        // mod_a.factory: class lives in that module -> resolves successfully.
        assert_eq!(
            implemented_by_class(&py, &root, "mod_a.factory").as_deref(),
            Some("factory")
        );
        // mod_b.factory: module present but no such class and no such instance assignment -> honest None, never falling back
        // to the global same-named class (mod_a's factory).
        assert_eq!(implemented_by_class(&py, &root, "mod_b.factory"), None);
        // bare class name without a dot: global same-named class.
        assert_eq!(
            implemented_by_class(&py, &root, "factory").as_deref(),
            Some("factory")
        );
        std::fs::remove_dir_all(&root).ok();
    }

    // ---- inline container element types (prove-red: old code `resolve("ARRAY")` -> Unknown "ARRAY"). ----
    #[test]
    fn inline_array_property_resolves_element_type() {
        let k = kb();
        let root = root();
        let py = collect_symbols(&root);
        // interfaces/Combat.def skillSlots = `<Type>ARRAY<of>SKILL_SLOT</of></Type>`
        // (moved out of Avatar.def by the 2026-11-29 module split): type_name is
        // "ARRAY", the element sits in type_refs[0] = SKILL_SLOT(its own implementedBy)。
        let prop = k
            .defs
            .get("Combat")
            .unwrap()
            .model
            .properties
            .iter()
            .find(|p| p.name == "skillSlots")
            .expect("skillSlots prop");
        let r = resolve_prop(&k, &py, &root, prop, &implemented_by_full(&k));
        // list[weapon_skill_slot_list] = element type (the implementedBy class of SKILL_SLOT).
        assert_eq!(r.display, "list[weapon_skill_slot_list]");
        assert_eq!(r.confidence, Confidence::Inferred);
    }

    // ---- same-name heuristic edges marked Unknown (prove-red: old code marked Inferred, violating design §10). ----
    #[test]
    fn heuristic_edges_are_unknown_confidence() {
        let k = kb();
        let root = root();
        let py = collect_symbols(&root);
        let edges = build_edges(&k, &py, &root);
        let mut saw_entity = false;
        let mut saw_method = false;
        for e in &edges {
            if e.rule == "entity-class-name" {
                saw_entity = true;
                assert_eq!(e.confidence, Confidence::Unknown);
            }
            if e.rule == "def-method-name" {
                saw_method = true;
                assert_eq!(e.confidence, Confidence::Unknown);
            }
            if e.rule == "implementedBy" {
                // implementedBy is an association resolved by module identity -> Inferred.
                assert_eq!(e.confidence, Confidence::Inferred);
            }
        }
        assert!(saw_entity, "fixture should yield an entity-class-name edge");
        assert!(saw_method, "fixture should yield a def-method-name edge");
    }

    // ---- query_xml property resolution matches find_symbol (prove-red: old code passed an empty symbol table +
    //      Path("."), implementedBy degraded to a type name). ----
    #[test]
    fn query_xml_property_resolves_implemented_by_consistently() {
        let k = kb();
        let p = query_xml(&k, &root(), "entity.Combat.Properties.skillSlots").expect("prop");
        // same resolution set: inline ARRAY of SKILL_SLOT -> list[implementing class], not bare "ARRAY".
        assert_eq!(p["pyType"], "list[weapon_skill_slot_list]");
        assert_eq!(p["confidence"], "inferred");
    }

    // ---- index_status reports the scan surface honestly (prove-red: old code reported only symbols, no files/
    //      truncated/scanErrors, truncation masked as healthy). ----
    #[test]
    fn index_status_reports_scan_facts() {
        let k = kb();
        let st = index_status(&k, &root());
        assert!(st["pythonFiles"]["files"].is_number());
        assert!(st["pythonFiles"]["truncated"].is_boolean());
        assert!(st["pythonFiles"]["scanErrors"].is_number());
        assert!(st["pythonFiles"]["symbols"].as_u64().unwrap() > 0);
    }

    // ---- builtin scalar full spectrum (covers all 22 builtin_py branches; via always empty). ----
    #[test]
    fn builtin_scalars_map_with_honest_confidence() {
        let k = AssetKnowledge::default();
        let root = root();
        let cases: &[(&str, &str, Confidence)] = &[
            ("UINT8", "int", Confidence::Determined),
            ("UINT16", "int", Confidence::Determined),
            ("UINT32", "int", Confidence::Determined),
            ("UINT64", "int", Confidence::Determined),
            ("INT8", "int", Confidence::Determined),
            ("INT16", "int", Confidence::Determined),
            ("INT32", "int", Confidence::Determined),
            ("INT64", "int", Confidence::Determined),
            ("FLOAT", "float", Confidence::Determined),
            ("DOUBLE", "float", Confidence::Determined),
            ("BOOL", "bool", Confidence::Determined),
            ("STRING", "str", Confidence::Determined),
            ("UNICODE", "str", Confidence::Determined),
            ("BLOB", "bytes", Confidence::Determined),
            ("VECTOR2", "Vector2", Confidence::Determined),
            ("VECTOR3", "Vector3", Confidence::Determined),
            ("VECTOR4", "Vector4", Confidence::Determined),
            ("ENTITYCALL", "EntityCall", Confidence::Unknown),
            ("PYTHON", "Any", Confidence::Unknown),
            ("PY_DICT", "Any", Confidence::Unknown),
            ("PY_TUPLE", "Any", Confidence::Unknown),
            ("PY_LIST", "Any", Confidence::Unknown),
        ];
        for (name, display, conf) in cases {
            let r = res(&k, &[], &root, name);
            assert_eq!(r.display, *display, "{name}");
            assert_eq!(r.confidence, *conf, "{name}");
            assert!(r.via.is_empty(), "{name} via should be empty");
        }
    }

    #[test]
    fn confidence_as_str_maps_each_variant() {
        assert_eq!(Confidence::Determined.as_str(), "determined");
        assert_eq!(Confidence::Inferred.as_str(), "inferred");
        assert_eq!(Confidence::Unknown.as_str(), "unknown");
    }

    // ---- synthetic TypeDecl construction (builds kb.types.types directly, no fixture-form dependency). ----
    fn td(
        name: &str,
        kind: TypeKind,
        directive: Option<&str>,
        impl_sym: Option<&str>,
        element: Option<&str>,
    ) -> kode_parser::model::TypeDecl {
        kode_parser::model::TypeDecl {
            name: name.into(),
            name_span: kode_parser::diag::Span { start: 0, end: 0 },
            line: 1,
            kind,
            directive: directive.map(str::to_string),
            implemented_by_symbol: impl_sym.map(str::to_string),
            field_refs: vec![],
            fields: vec![],
            element_ref: element.map(str::to_string),
        }
    }

    fn py_root(tag: &str, files: &[(&str, &str)]) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("kode-mcp-{tag}-{}", std::process::id()));
        let scripts = root.join("scripts");
        std::fs::create_dir_all(&scripts).unwrap();
        for (name, src) in files {
            std::fs::write(scripts.join(name), src).unwrap();
        }
        root
    }

    #[test]
    fn builtin_alias_without_target_is_unknown_own_name() {
        let mut k = AssetKnowledge::default();
        k.types
            .types
            .push(td("ODD", TypeKind::Builtin, None, None, None));
        let r = res(&k, &[], &root(), "ODD");
        assert_eq!(r.display, "ODD");
        assert_eq!(r.confidence, Confidence::Unknown);
        assert!(r.via.iter().any(|v| v == "types.xml:ODD"));
    }

    #[test]
    fn alias_chain_deeper_than_guard_is_unknown_any() {
        // A0->A1->...->A10 (11 levels): depth at level 10 >8 -> guard returns Unknown Any,
        // never infinite recursion (depth guard against cycles).
        let mut k = AssetKnowledge::default();
        for i in 0..11 {
            let directive = if i < 10 {
                Some(format!("A{}", i + 1))
            } else {
                None
            };
            k.types.types.push(kode_parser::model::TypeDecl {
                name: format!("A{i}"),
                name_span: kode_parser::diag::Span { start: 0, end: 0 },
                line: 1,
                kind: TypeKind::Builtin,
                directive,
                implemented_by_symbol: None,
                field_refs: vec![],
                fields: vec![],
                element_ref: None,
            });
        }
        let r = res(&k, &[], &root(), "A0");
        assert_eq!(r.display, "Any");
        assert_eq!(r.confidence, Confidence::Unknown);
        assert!(
            r.via.len() >= 9,
            "path should record the chain, got {:?}",
            r.via
        );
    }

    #[test]
    fn fixed_dict_without_implemented_by_is_plain_dict() {
        let mut k = AssetKnowledge::default();
        k.types
            .types
            .push(td("PLAIN_FD", TypeKind::FixedDict, None, None, None));
        let r = res(&k, &[], &root(), "PLAIN_FD");
        assert_eq!(r.display, "dict");
        assert_eq!(r.confidence, Confidence::Inferred);
    }

    #[test]
    fn fixed_dict_class_not_found_is_unknown_with_trace() {
        // implementedBy points to a nonexistent module/class -> statically unobtainable -> Unknown, with via carrying
        // (class-not-found) for cause tracing (never return an unresolved class as inferred).
        let mut k = AssetKnowledge::default();
        k.types.types.push(td(
            "GHOST_FD",
            TypeKind::FixedDict,
            None,
            Some("GHOST_DATA.ghost"),
            None,
        ));
        let r = res(&k, &[], &root(), "GHOST_FD");
        assert_eq!(r.display, "GHOST_FD");
        assert_eq!(r.confidence, Confidence::Unknown);
        assert!(r.via.iter().any(|v| v.ends_with("(class-not-found)")));
    }

    #[test]
    fn array_without_element_ref_defaults_to_str_element() {
        let mut k = AssetKnowledge::default();
        k.types
            .types
            .push(td("LOOSE_ARR", TypeKind::Array, None, None, None));
        let r = res(&k, &[], &root(), "LOOSE_ARR");
        assert_eq!(r.display, "list[str]");
        assert_eq!(r.confidence, Confidence::Inferred);
    }

    #[test]
    fn array_of_unknown_element_stays_unknown() {
        let mut k = AssetKnowledge::default();
        k.types.types.push(td(
            "ARR_GHOST",
            TypeKind::Array,
            None,
            None,
            Some("GHOST_ELEM"),
        ));
        let r = res(&k, &[], &root(), "ARR_GHOST");
        assert_eq!(r.display, "list[GHOST_ELEM]");
        assert_eq!(r.confidence, Confidence::Unknown);
    }

    #[test]
    fn implemented_by_full_is_empty_without_types_text_or_root() {
        // no types_text -> empty table; text present but no root element -> empty table (honest, no guessing).
        let k = AssetKnowledge::default();
        assert!(implemented_by_full(&k).is_empty());
        let k2 = AssetKnowledge {
            types_text: Some("".into()),
            ..AssetKnowledge::default()
        };
        assert!(implemented_by_full(&k2).is_empty());
    }

    #[test]
    fn module_missing_falls_back_to_global_class_and_instance_scan() {
        let root = py_root(
            "mfall",
            &[("mod.py", "class factory:\n    pass\n\ninst = Weapon()\n")],
        );
        let py = collect_symbols(&root);
        // module file missing -> fall back to a global same-named class (not orphaned by the missing module).
        assert_eq!(
            implemented_by_class(&py, &root, "ghost_module.factory").as_deref(),
            Some("factory")
        );
        // dot-free instance name -> scan all of scripts for module-level `inst = Class()`.
        assert_eq!(
            implemented_by_class(&py, &root, "inst").as_deref(),
            Some("Weapon")
        );
        // completely unresolvable -> None.
        assert_eq!(
            implemented_by_class(&py, &root, "ghost_module.nothere"),
            None
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn find_symbol_empty_query_is_error() {
        let k = kb();
        assert!(find_symbol(&k, &root(), "  ", 20).is_err());
    }

    #[test]
    fn find_symbol_entity_kind_matched_first() {
        let k = kb();
        let out = find_symbol(&k, &root(), "avatar", 20).expect("answer");
        let m = &out["matches"][0];
        assert_eq!(m["kind"], "entity");
        assert_eq!(m["name"], "Avatar");
    }

    #[test]
    fn find_symbol_limit_stops_early() {
        let k = kb();
        let out = find_symbol(&k, &root(), "a", 1).expect("answer");
        assert_eq!(out["count"], 1);
        assert_eq!(out["matches"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn find_symbol_python_method_carries_class() {
        let k = kb();
        let root = py_root(
            "pymeth",
            &[(
                "mod.py",
                "class Account:\n    def login(self):\n        pass\n",
            )],
        );
        let out = find_symbol(&k, &root, "login", 20).expect("answer");
        let m = out["matches"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["kind"] == "method")
            .expect("method");
        assert_eq!(m["name"], "login");
        assert_eq!(m["class"], "Account");
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn find_references_limit_breaks_early() {
        let k = kb();
        let out = find_references(&k, &root(), "SKILL_SLOT", 1).expect("answer");
        assert_eq!(out["count"], 1);
        assert_eq!(out["matches"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn find_references_instance_only_class_omits_location() {
        // instance-assignment form resolved the class name, but scripts has no such class symbol -> honestly omit toFile/toLine
        // (never fabricate a location).
        let mut k = AssetKnowledge::default();
        k.types.types.push(td(
            "INST_FD",
            TypeKind::FixedDict,
            None,
            Some("m.inst"),
            None,
        ));
        let root = py_root("instonly", &[("m.py", "inst = Weapon()\n")]);
        let out = find_references(&k, &root, "INST_FD", 20).expect("answer");
        let e = out["matches"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["rule"] == "implementedBy")
            .expect("implementedBy edge");
        assert_eq!(e["to"], "py:Weapon");
        assert!(e.get("toFile").is_none());
        assert!(e.get("toLine").is_none());
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn resolve_prop_inline_fixed_dict_is_dict() {
        let k = kb();
        let root = root();
        let py = collect_symbols(&root);
        let mut prop = k.defs["Combat"]
            .model
            .properties
            .iter()
            .find(|p| p.name == "level")
            .unwrap()
            .clone();
        prop.type_name = Some("FIXED_DICT".into());
        prop.type_refs = vec![];
        let r = resolve_prop(&k, &py, &root, &prop, &implemented_by_full(&k));
        assert_eq!(r.display, "dict");
        assert_eq!(r.confidence, Confidence::Inferred);
        assert!(r.via.iter().any(|v| v == "inline-FIXED_DICT"));
    }

    #[test]
    fn resolve_prop_array_without_element_is_unknown_array() {
        let k = kb();
        let root = root();
        let py = collect_symbols(&root);
        let mut prop = k.defs["Combat"]
            .model
            .properties
            .iter()
            .find(|p| p.name == "skillSlots")
            .unwrap()
            .clone();
        // inline ARRAY but no <of> (empty type_refs) -> never fabricate list[Any], honest Unknown.
        prop.type_refs = vec![];
        let r = resolve_prop(&k, &py, &root, &prop, &implemented_by_full(&k));
        assert_eq!(r.display, "ARRAY");
        assert_eq!(r.confidence, Confidence::Unknown);
    }

    #[test]
    fn build_edges_property_implemented_by_edge() {
        // def property type name is exactly an implementedBy type -> the property reference edge carries the implementing class location.
        let mut k = kb();
        let text =
            "<root><Properties><slot><Type> SKILL_SLOT </Type><Flags> BASE </Flags></slot></Properties></root>";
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
        let root = root();
        let py = collect_symbols(&root);
        let edges = build_edges(&k, &py, &root);
        let e = edges
            .iter()
            .find(|e| e.rule == "implementedBy" && e.from == "def:Synthetic.slot")
            .expect("property implementedBy edge");
        assert_eq!(e.to, "py:weapon_skill_slot_list");
        assert_eq!(e.confidence, Confidence::Inferred);
        assert!(
            e.to_file.is_some(),
            "implementedBy edge should carry a location"
        );
        assert!(e.to_line.is_some());
    }

    // ---- closure: alias.xml branch, implementedBy module present but no form matches, find_symbol
    //      early truncation in each of its three loops, build_edges honestly skipping unresolvable implementing classes. ----

    #[test]
    fn alias_branch_resolves_through_alias_xml() {
        let mut k = AssetKnowledge::default();
        k.alias.aliases.push(kode_parser::model::AliasDecl {
            name: "MY_ALIAS".into(),
            name_span: kode_parser::diag::Span { start: 0, end: 0 },
            line: 1,
            alias_type: "UINT32".into(),
        });
        let root = py_root("alias-branch", &[]);
        let resolved = resolve_with(&k, &[], &root, "MY_ALIAS", &Default::default());
        assert_eq!(resolved.display, "int");
        assert_eq!(resolved.confidence, Confidence::Determined);
        assert!(resolved.via.iter().any(|v| v == "alias.xml:MY_ALIAS"));
    }

    #[test]
    fn implemented_by_module_present_without_class_or_instance_is_unknown() {
        // module file present but neither the class form nor the instance-assignment form hits -> honest Unknown +
        // (class-not-found), never cross-module guessing.
        let root = py_root("impl-mod-nocls", &[("bare.py", "x = 1\n")]);
        let mut k = AssetKnowledge::default();
        k.types.types.push(td(
            "GHOST_M",
            TypeKind::FixedDict,
            None,
            Some("bare.Missing"),
            None,
        ));
        let resolved = resolve_with(&k, &[], &root, "GHOST_M", &Default::default());
        assert_eq!(resolved.display, "GHOST_M");
        assert_eq!(resolved.confidence, Confidence::Unknown);
        assert!(resolved.via.iter().any(|v| v.contains("class-not-found")));
    }

    #[test]
    fn implemented_by_unreadable_module_is_unknown_not_panic() {
        // module file present but not readable as UTF-8: class-form read failure -> None, instance-form read
        // failure -> None -> honest Unknown + (class-not-found), no panic.
        let root =
            std::env::temp_dir().join(format!("kode-mcp-impl-badutf-{}", std::process::id()));
        std::fs::create_dir_all(root.join("scripts")).unwrap();
        std::fs::write(root.join("scripts").join("bad.py"), [0xFF, 0xFE, 0x00]).unwrap();
        let mut k = AssetKnowledge::default();
        k.types.types.push(td(
            "GHOST_B",
            TypeKind::FixedDict,
            None,
            Some("bad.Missing"),
            None,
        ));
        let resolved = resolve_with(&k, &[], &root, "GHOST_B", &Default::default());
        assert_eq!(resolved.display, "GHOST_B");
        assert_eq!(resolved.confidence, Confidence::Unknown);
        assert!(resolved.via.iter().any(|v| v.contains("class-not-found")));
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn find_symbol_early_returns_per_loop() {
        let k = kb();
        let root = root();
        // the property loop truncates on first hit (query matches property names only; the def-name loop never matches).
        let out = find_symbol(&k, &root, "skillSlots", 1).expect("answer");
        assert_eq!(out["count"], 1);
        assert_eq!(out["matches"][0]["kind"], "entity-property");
        // types.xml loop: query matches type names only.
        let out = find_symbol(&k, &root, "skill_slot", 1).expect("answer");
        assert_eq!(out["count"], 1);
        assert_eq!(out["matches"][0]["kind"], "type");
        assert_eq!(out["matches"][0]["name"], "SKILL_SLOT");
        // Python symbol loop: query matches py symbols only.
        let out = find_symbol(&k, &root, "weapon_skill", 1).expect("answer");
        assert_eq!(out["count"], 1);
        assert_eq!(out["matches"][0]["kind"], "class");
        // limit not reached -> the type loop continues normally (no early truncation), py symbols also hit.
        let out = find_symbol(&k, &root, "skill_slot", 20).expect("answer");
        assert_eq!(out["count"], 2);
        assert!(out["matches"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["kind"] == "type"));
        assert!(out["matches"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["kind"] == "class"));
    }

    #[test]
    fn build_edges_skips_unresolvable_implemented_by() {
        // Type declaration present but implementing class unresolvable: emit no implementedBy edge (never treat unresolved
        // class as an implementation); a FixedDict without implementedBy takes the plain-dict branch. Both
        // paths likewise cover the unresolvable skips in the standalone types.xml loop.
        let root = py_root("edges-ghost", &[("w.py", "class Weapon:\n    pass\n")]);
        let mut k = AssetKnowledge::default();
        k.types
            .types
            .push(td("PLAIN_FD", TypeKind::FixedDict, None, None, None));
        k.types.types.push(td(
            "GHOST_FD",
            TypeKind::FixedDict,
            None,
            Some("ghost.Ghost"),
            None,
        ));
        let text = "<root><Properties><p><Type> PLAIN_FD </Type><Flags> BASE </Flags></p>\
                    <q><Type> GHOST_FD </Type><Flags> BASE </Flags></q></Properties></root>";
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
        let py = collect_symbols(&root);
        let edges = build_edges(&k, &py, &root);
        assert!(
            !edges
                .iter()
                .any(|e| e.rule == "implementedBy" && e.to.contains("Ghost")),
            "unresolvable implementedBy must not fabricate an edge"
        );
        // PLAIN_FD attributes still emit type reference edges (type declaration present).
        assert!(
            edges
                .iter()
                .any(|e| e.rule == "types.xml type-reference" && e.from == "def:Synthetic.p"),
            "type-reference edge for present declaration"
        );
    }
}

#[test]
fn declaration_version_matches_extension() {
    assert_eq!(
        declaration_version(b"Avatar.def\0types\0alias"),
        5410106738316071
    );
}
