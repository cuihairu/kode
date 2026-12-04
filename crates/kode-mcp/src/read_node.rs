//! `read_node` (KODE-MCP-KB-002 P1 closure): precisely read the definition nodes of the parsed model.
//!
//! Design docs/design/kode-mcp-knowledge-index.md §7/§12: read_node only
//! delivers precise positions from already-parsed data —
//! - **Python symbols** carry a start..end exact block (1-based, including the block end);
//! - **def attributes / types.xml types / alias.xml aliases / entities** carry a 1-based line +
//!   byte `name_span` (XML face); without a block end, give a line-anchored bounded window and annotate honestly
//!   (`endLine` defaulted, `excerptTruncated` honest).
//!
//! Match basis: node names are case-insensitive **exact equality** (not substrings — the read face needs "exact read",
//! fuzzy location is delegated to find_symbol / search_symbols). The excerpt has a double cap
//! (line count + byte count), reporting truncation honestly, never silently pretending to be complete.

use std::path::Path;

use serde_json::{json, Value};

use crate::code_index::{collect_symbols, PySymbol};
use crate::kb::AssetKnowledge;

/// Default excerpt line cap (the server.rs dispatch default shares the same source).
pub(crate) const DEFAULT_LIMIT_LINES: usize = 120;
/// Hard excerpt line cap (prevents one call from dragging back a whole file).
const MAX_LIMIT_LINES: usize = 400;
/// Line count of the line-anchored window for nodes without a block end (def attributes/types/aliases/entities).
const WINDOW_LINES: usize = 12;
/// Per-excerpt byte cap.
const MAX_EXCERPT_BYTES: usize = 16_000;
/// Per-file read cap (same basis as search_symbols/docs_index).
const MAX_FILE_BYTES: u64 = 1_000_000;
/// Match-count cap (reports resultsLimited honestly when exceeded).
const MAX_MATCHES: usize = 20;

/// Read a file (1MB cap; over-limit/unreadable → None, the caller skips it honestly).
fn read_text(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if meta.len() > MAX_FILE_BYTES {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

/// Take up to `max_lines` lines from `start_line` (1-based); return early once the line/byte cap is hit.
/// Returns (excerpt, hit_cap): `hit_cap` = stopped early due to the cap (the source may have more lines),
/// Whether it is truly truncated is decided by the caller semantically — a block-end cap on an exact block is not truncation, a window cap is.
fn excerpt(text: &str, start_line: usize, max_lines: usize) -> (String, bool) {
    let mut out = String::new();
    let mut bytes = 0usize;
    for (taken, line) in text.lines().skip(start_line.saturating_sub(1)).enumerate() {
        if taken >= max_lines {
            return (out, true);
        }
        if bytes + line.len() + 1 > MAX_EXCERPT_BYTES {
            return (out, true);
        }
        out.push_str(line);
        out.push('\n');
        bytes += line.len() + 1;
    }
    (out, false)
}

/// Python symbol match entry: file + 1-based start..end exact block + excerpt.
fn py_entry(root: &Path, sym: &PySymbol, max_lines: usize) -> Option<Value> {
    let text = read_text(&sym.file)?;
    // Exact block: the line count is capped by end_line (not a window guess); a block-end cap is not truncation,
    // truncation is reported honestly only when the request cap is smaller than the block itself.
    let block_lines = sym.end_line.saturating_sub(sym.line) + 1;
    let (body, hit_cap) = excerpt(&text, sym.line, block_lines.min(max_lines));
    let truncated = hit_cap && block_lines > max_lines;
    let rel = sym
        .file
        .strip_prefix(root)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| sym.file.to_string_lossy().to_string());
    let mut entry = json!({
        "kind": sym.kind,
        "name": sym.name,
        "file": rel,
        "line": sym.line,
        "endLine": sym.end_line,
        "excerpt": body,
        "excerptTruncated": truncated,
    });
    if let Some(class) = &sym.class {
        entry["class"] = Value::String(class.clone());
    }
    Some(entry)
}

/// Line-anchored entry (def/type/alias/entity): 1-based line + optional byte span + window excerpt.
fn line_entry(
    kind: &str,
    name: &str,
    file: &str,
    line: usize,
    span: Option<(usize, usize)>,
    text: Option<&str>,
    max_lines: usize,
) -> Value {
    let window = if kind == "entity" {
        max_lines
    } else {
        WINDOW_LINES
    };
    let (body, truncated) = match text {
        Some(t) => excerpt(t, line, window),
        None => (String::new(), true),
    };
    let mut entry = json!({
        "kind": kind,
        "name": name,
        "file": file,
        "line": line,
        "excerpt": body,
        "excerptTruncated": truncated,
    });
    if let Some((start, end)) = span {
        entry["span"] = json!({"start": start, "end": end});
    }
    entry
}

/// `read_node`: read the definition site closely by node name (case-insensitive equality). Covers entities /
/// entity attributes / types.xml types / alias.xml aliases / Python classes·functions·methods.
/// No hit → an empty set, honestly; an empty locator → Err.
pub fn read_node(
    kb: &AssetKnowledge,
    root: &Path,
    node: &str,
    limit: usize,
) -> Result<Value, String> {
    let node = node.trim();
    if node.is_empty() {
        return Err("empty node locator".to_string());
    }
    let limit = limit.clamp(1, MAX_LIMIT_LINES);
    let q = node.to_lowercase();
    let py = collect_symbols(root);
    let mut matches: Vec<Value> = Vec::new();
    let mut results_limited = false;
    let push = |entry: Value, matches: &mut Vec<Value>| -> bool {
        if matches.len() >= MAX_MATCHES {
            return true;
        }
        matches.push(entry);
        matches.len() >= MAX_MATCHES
    };

    // Entity (def file name = entity name; text in memory, starting at line 1).
    for def in kb.defs.values() {
        if def.name.to_lowercase() != q {
            continue;
        }
        let entry = line_entry(
            "entity",
            &def.name,
            &def.rel_path,
            1,
            None,
            Some(&def.text),
            limit,
        );
        if push(entry, &mut matches) {
            results_limited = true;
            break;
        }
    }
    if !results_limited {
        // Entity attributes (line-anchored window; type/confidence and other parse faces go to find_symbol).
        for def in kb.defs.values() {
            for prop in &def.model.properties {
                if prop.name.to_lowercase() != q {
                    continue;
                }
                let mut entry = line_entry(
                    "entity-property",
                    &prop.name,
                    &def.rel_path,
                    prop.line,
                    None,
                    Some(&def.text),
                    limit,
                );
                entry["entity"] = Value::String(def.name.clone());
                if push(entry, &mut matches) {
                    results_limited = true;
                    break;
                }
            }
            if results_limited {
                break;
            }
        }
    }
    if !results_limited {
        // types.xml type (line + byte name_span).
        for decl in &kb.types.types {
            if decl.name.to_lowercase() != q {
                continue;
            }
            let entry = line_entry(
                "type",
                &decl.name,
                "scripts/entity_defs/types.xml",
                decl.line,
                Some((decl.name_span.start, decl.name_span.end)),
                kb.types_text.as_deref(),
                limit,
            );
            if push(entry, &mut matches) {
                results_limited = true;
                break;
            }
        }
    }
    if !results_limited {
        // alias.xml alias (line + byte name_span).
        for alias in &kb.alias.aliases {
            if alias.name.to_lowercase() != q {
                continue;
            }
            let entry = line_entry(
                "alias",
                &alias.name,
                "scripts/entity_defs/alias.xml",
                alias.line,
                Some((alias.name_span.start, alias.name_span.end)),
                kb.alias_text.as_deref(),
                limit,
            );
            if push(entry, &mut matches) {
                results_limited = true;
                break;
            }
        }
    }
    if !results_limited {
        // Python symbol (exact block start..end).
        for sym in &py {
            if sym.name.to_lowercase() != q {
                continue;
            }
            let Some(entry) = py_entry(root, sym, limit) else {
                continue;
            };
            if push(entry, &mut matches) {
                results_limited = true;
                break;
            }
        }
    }

    Ok(json!({
        "node": node,
        "count": matches.len(),
        "resultsLimited": results_limited,
        "matches": matches,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kb::ParsedDef;

    /// Pure Python fixture root (only scripts/ is written, no def).
    fn py_root(tag: &str, files: &[(&str, &str)]) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("kode-mcp-read-{tag}-{}", std::process::id()));
        let scripts = root.join("scripts");
        std::fs::create_dir_all(&scripts).unwrap();
        for (name, src) in files {
            std::fs::write(scripts.join(name), src).unwrap();
        }
        root
    }

    /// In-memory knowledge base: nothing is written to disk; directly holds the def/types/alias parse results.
    fn kb_with_def(text: &str) -> AssetKnowledge {
        let mut k = AssetKnowledge::default();
        k.defs.insert(
            "Avatar".into(),
            ParsedDef {
                name: "Avatar".into(),
                category: "entity".into(),
                rel_path: "scripts/entity_defs/Avatar.def".into(),
                text: text.into(),
                model: kode_parser::model::parse_def(text),
            },
        );
        let types_text = "<root>\n<ITEM_ID> UINT16 </ITEM_ID>\n</root>";
        k.types_text = Some(types_text.into());
        k.types = kode_parser::model::parse_types(types_text);
        let alias_text = "<root>\n<ITEM_ID><Type>UINT16</Type></ITEM_ID>\n</root>";
        k.alias_text = Some(alias_text.into());
        k.alias = kode_parser::model::parse_alias(alias_text);
        k
    }

    #[test]
    fn empty_locator_is_error() {
        let k = AssetKnowledge::default();
        let root = py_root("empty", &[]);
        assert!(read_node(&k, &root, "  ", 120).is_err());
    }

    #[test]
    fn missing_node_is_honest_empty() {
        let k = AssetKnowledge::default();
        let root = py_root("missing", &[("a.py", "x = 1\n")]);
        let out = read_node(&k, &root, "nope", 120).unwrap();
        assert_eq!(out["count"], 0);
        assert!(out["matches"].as_array().unwrap().is_empty());
    }

    #[test]
    fn python_class_block_is_precise_start_to_end() {
        // Exact block: endLine covers the class body's last method, not the module-level trailing code after it.
        let src = "class Avatar:\n    def make(self):\n        pass\n\n    def kill(self):\n        pass\n\nx = 1\n";
        let root = py_root("cls-block", &[("avatar.py", src)]);
        let k = AssetKnowledge::default();
        let out = read_node(&k, &root, "avatar", 120).unwrap();
        assert_eq!(out["count"], 1);
        let m = &out["matches"][0];
        assert_eq!(m["kind"], "class");
        assert_eq!(m["name"], "Avatar");
        assert_eq!(m["line"], 1);
        assert_eq!(m["endLine"], 6);
        let body = m["excerpt"].as_str().unwrap();
        assert!(body.contains("def kill"), "excerpt should cover class tail");
        assert!(
            !body.contains("x = 1"),
            "excerpt must not include module tail"
        );
        assert_eq!(m["excerptTruncated"], false);
    }

    #[test]
    fn python_method_block_carries_class_and_own_range() {
        let src = "class Avatar:\n    def make(self):\n        pass\n\ndef helper():\n    pass\n";
        let root = py_root("method-block", &[("avatar.py", src)]);
        let k = AssetKnowledge::default();
        let out = read_node(&k, &root, "make", 120).unwrap();
        assert_eq!(out["count"], 1);
        let m = &out["matches"][0];
        assert_eq!(m["kind"], "method");
        assert_eq!(m["class"], "Avatar");
        assert_eq!(m["line"], 2);
        assert_eq!(m["endLine"], 3);
        // Same-name does not cross-contaminate: helper does not appear in make's matches.
        let out2 = read_node(&k, &root, "helper", 120).unwrap();
        assert_eq!(out2["matches"][0]["kind"], "function");
    }

    #[test]
    fn def_property_window_is_line_anchored_without_endline() {
        // def attribute: no block end → no endLine, has a window excerpt, truncation honest.
        let text = "<root>\n<Properties>\n<hp>\n<Type>UINT32</Type>\n<Flags>BASE</Flags>\n</hp>\n</Properties>\n</root>\n";
        let k = kb_with_def(text);
        let root = py_root("prop-window", &[]);
        let out = read_node(&k, &root, "hp", 120).unwrap();
        assert_eq!(out["count"], 1);
        let m = &out["matches"][0];
        assert_eq!(m["kind"], "entity-property");
        assert_eq!(m["entity"], "Avatar");
        assert_eq!(m["file"], "scripts/entity_defs/Avatar.def");
        // Attribute line = the 1-based line where the `<hp>` tag sits (line1 root / line2 Properties / line3 hp).
        assert_eq!(m["line"], 3);
        assert!(m.get("endLine").is_none(), "windowed entry has no endLine");
        let body = m["excerpt"].as_str().unwrap();
        assert!(body.contains("<Type>UINT32</Type>"));
        assert_eq!(m["excerptTruncated"], false);
    }

    #[test]
    fn type_and_alias_entries_carry_byte_span() {
        let k = kb_with_def("<root><Properties /></root>");
        let root = py_root("span", &[]);
        let out = read_node(&k, &root, "ITEM_ID", 120).unwrap();
        // ITEM_ID is both a types.xml type and an alias.xml alias → two entries, each with its own span.
        assert_eq!(out["count"], 2);
        let kinds: Vec<&str> = out["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["kind"].as_str().unwrap())
            .collect();
        assert!(kinds.contains(&"type"));
        assert!(kinds.contains(&"alias"));
        for m in out["matches"].as_array().unwrap() {
            assert!(m["span"]["start"].as_u64().is_some(), "byte span present");
            assert_eq!(m["excerptTruncated"], false);
        }
        let t = out["matches"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["kind"] == "type")
            .unwrap();
        assert_eq!(t["file"], "scripts/entity_defs/types.xml");
        // The span points at the type-name text: both excerpt and span being non-empty makes it trustworthy.
        assert!(t["span"]["end"].as_u64().unwrap() > t["span"]["start"].as_u64().unwrap());
    }

    #[test]
    fn entity_entry_reads_from_line_one_with_limit_cap() {
        let mut text = String::from("<root>\n<Properties>\n");
        for i in 0..30 {
            text.push_str(&format!("<p{i}><Type>UINT32</Type></p{i}>\n"));
        }
        text.push_str("</Properties>\n</root>\n");
        let k = kb_with_def(&text);
        let root = py_root("entity-cap", &[]);
        let out = read_node(&k, &root, "Avatar", 10).unwrap();
        assert_eq!(out["count"], 1);
        let m = &out["matches"][0];
        assert_eq!(m["kind"], "entity");
        assert_eq!(m["line"], 1);
        // limit=10 → exactly 10 lines with truncation honestly marked (source is 35 lines).
        assert_eq!(m["excerpt"].as_str().unwrap().lines().count(), 10);
        assert_eq!(m["excerptTruncated"], true);
    }

    #[test]
    fn case_insensitive_exact_but_never_substring() {
        let src = "class Avatar:\n    pass\n";
        let root = py_root("ci-exact", &[("avatar.py", src)]);
        let k = AssetKnowledge::default();
        // Case-insensitive equality hit.
        let out = read_node(&k, &root, "AVATAR", 120).unwrap();
        assert_eq!(out["count"], 1);
        // Substrings do not count as hits (the read face needs precision; the fuzzy face is find_symbol/search_symbols).
        let out2 = read_node(&k, &root, "Avat", 120).unwrap();
        assert_eq!(out2["count"], 0);
    }

    #[test]
    fn oversized_python_file_is_skipped_not_fabricated() {
        // Single file >1MB: skip that match (under-report honestly), do not fabricate an empty excerpt.
        let mut src = String::from("class Avatar:\n    pass\n# ");
        src.push_str(&"x".repeat(1_000_001));
        let root = py_root("oversize", &[("avatar.py", &src)]);
        let k = AssetKnowledge::default();
        let out = read_node(&k, &root, "Avatar", 120).unwrap();
        assert_eq!(out["count"], 0);
    }

    #[test]
    fn limit_is_clamped_to_hard_cap() {
        // limit=100000 is clamped to 400; a 1-line class is not truncated.
        let src = "class Avatar:\n    pass\n";
        let root = py_root("clamp", &[("avatar.py", src)]);
        let k = AssetKnowledge::default();
        let out = read_node(&k, &root, "Avatar", 100_000).unwrap();
        assert_eq!(out["matches"][0]["excerptTruncated"], false);
    }

    // ------- residual arms: byte cap / no-text arm / per-family resultsLimited truncation chain -------

    /// In-memory construction of n defs (each with one same-named attribute): inserted directly into defs, not written to disk.
    fn kb_with_defs(n: usize, prop: &str) -> AssetKnowledge {
        let mut k = AssetKnowledge::default();
        for i in 0..n {
            let text = format!(
                "<root>\n<Properties>\n<{prop}><Type>UINT8</Type></{prop}>\n</Properties>\n</root>\n"
            );
            let model = kode_parser::model::parse_def(&text);
            k.defs.insert(
                format!("scripts/entity_defs/E{i}.def"),
                ParsedDef {
                    name: format!("E{i}"),
                    category: "entity".into(),
                    rel_path: format!("scripts/entity_defs/E{i}.def"),
                    text,
                    model,
                },
            );
        }
        k
    }

    /// excerpt byte cap: when a single line exceeds 16KB, stop early by byte cap, keeping the front part and marking truncation honestly.
    #[test]
    fn byte_cap_truncates_oversized_line_honestly() {
        let mut text =
            String::from("<root>\n<Properties>\n<p0><Type>UINT8</Type></p0>\n</Properties>\n");
        text.push_str("<!-- ");
        text.push_str(&"a".repeat(MAX_EXCERPT_BYTES));
        text.push_str(" -->\n</root>\n");
        let model = kode_parser::model::parse_def(&text);
        let mut k = AssetKnowledge::default();
        k.defs.insert(
            "Avatar".into(),
            ParsedDef {
                name: "Avatar".into(),
                category: "entity".into(),
                rel_path: "scripts/entity_defs/Avatar.def".into(),
                text,
                model,
            },
        );
        let root = py_root("bytecap", &[]);
        let out = read_node(&k, &root, "Avatar", 120).unwrap();
        assert_eq!(out["count"], 1);
        let m = &out["matches"][0];
        assert_eq!(m["excerptTruncated"], true);
        let ex = m["excerpt"].as_str().unwrap();
        assert!(
            ex.contains("<p0>"),
            "lines before the oversized one survive"
        );
        assert!(!ex.contains("aaaa"), "oversized line cut at the byte cap");
    }

    /// When a types entry has no types_text (pure in-memory parse result): empty excerpt + honest truncation,
    /// the span still comes from the parse result.
    #[test]
    fn type_entry_without_types_text_is_flagged_truncated() {
        let mut k = AssetKnowledge::default();
        let types_text = "<root>\n<ITEM_ID> UINT16 </ITEM_ID>\n</root>";
        // Intentionally not loading types_text → line_entry takes the no-text arm.
        k.types = kode_parser::model::parse_types(types_text);
        let root = py_root("notext", &[]);
        let out = read_node(&k, &root, "ITEM_ID", 120).unwrap();
        assert_eq!(out["count"], 1);
        let m = &out["matches"][0];
        assert_eq!(m["kind"], "type");
        assert_eq!(m["excerpt"], "");
        assert_eq!(m["excerptTruncated"], true);
        assert!(m.get("span").is_some(), "span still reported from parse");
    }

    /// Entity-family truncation: 20 cross-directory same-named defs fill the 20 cap → resultsLimited.
    #[test]
    fn twenty_same_name_entities_cap_results_limited() {
        let mut k = AssetKnowledge::default();
        for i in 0..20 {
            let rel = format!("scripts/entity_defs/d{i}/Dup.def");
            let model = kode_parser::model::parse_def("<root/>\n");
            k.defs.insert(
                rel.clone(),
                ParsedDef {
                    name: "Dup".into(),
                    category: "entity".into(),
                    rel_path: rel,
                    text: "<root/>\n".into(),
                    model,
                },
            );
        }
        let root = py_root("ent20", &[]);
        let out = read_node(&k, &root, "dup", 120).unwrap();
        assert_eq!(out["count"], 20);
        assert_eq!(out["resultsLimited"], true);
    }

    /// Attribute-family truncation: 21 defs each with a same-named attribute → the 20th sets the limit, with a double break inside and out.
    #[test]
    fn twenty_same_name_properties_cap_results_limited() {
        let k = kb_with_defs(21, "shared");
        let root = py_root("prop20", &[]);
        let out = read_node(&k, &root, "shared", 120).unwrap();
        assert_eq!(out["count"], 20);
        assert_eq!(out["resultsLimited"], true);
        assert!(out["matches"]
            .as_array()
            .unwrap()
            .iter()
            .all(|m| m["kind"] == "entity-property"));
    }

    /// types-family truncation: 19 attribute pad slots + 1 same-named type pushes onto the 20th seat → the limit is set.
    #[test]
    fn types_takes_twentieth_slot_and_caps_results() {
        let mut k = kb_with_defs(19, "mixa");
        let types_text = "<root>\n<mixa> UINT16 </mixa>\n</root>";
        k.types_text = Some(types_text.into());
        k.types = kode_parser::model::parse_types(types_text);
        let root = py_root("type20", &[]);
        let out = read_node(&k, &root, "mixa", 120).unwrap();
        assert_eq!(out["count"], 20);
        assert_eq!(out["resultsLimited"], true);
        assert_eq!(out["matches"][19]["kind"], "type");
    }

    /// alias-family truncation: 19 attribute pad slots + 1 same-named alias pushes onto the 20th seat → the limit is set.
    #[test]
    fn alias_takes_twentieth_slot_and_caps_results() {
        let mut k = kb_with_defs(19, "mixb");
        let alias_text = "<root>\n<mixb><Type>UINT16</Type></mixb>\n</root>";
        k.alias_text = Some(alias_text.into());
        k.alias = kode_parser::model::parse_alias(alias_text);
        let root = py_root("alias20", &[]);
        let out = read_node(&k, &root, "mixb", 120).unwrap();
        assert_eq!(out["count"], 20);
        assert_eq!(out["resultsLimited"], true);
        assert_eq!(out["matches"][19]["kind"], "alias");
    }

    /// Python-family truncation: 19 attribute pad slots + 1 same-named class pushes onto the 20th seat → the limit is set.
    #[test]
    fn python_takes_twentieth_slot_and_caps_results() {
        let k = kb_with_defs(19, "mixc");
        let root = py_root("py20", &[("mixc.py", "class Mixc:\n    pass\n")]);
        let out = read_node(&k, &root, "mixc", 120).unwrap();
        assert_eq!(out["count"], 20);
        assert_eq!(out["resultsLimited"], true);
        assert_eq!(out["matches"][19]["kind"], "class");
    }
}
