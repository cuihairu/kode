//! readOnlyWrite diagnostics adoption (AUDIT-005 B2 lane batch 5): `$/kode/lint/analyzeReadOnlyWrite`.
//!
//! TS source = src/backend/readOnlyWriteDiagnostics.ts, ported faithfully per semantic (parity discipline):
//!   - the whole scan runs on the UTF-16 code unit surface (`Vec<u16>`) — the TS `match.index` is a UTF-16
//!     code unit column; byte columns of non-ASCII lines would drift;
//!   - the mask = crate::python_lexical_mask::mask_python_non_code (same-source semantics as the TS
//!     maskPythonNonCode, length- and line-preserving, string/comment content not misread);
//!   - `\bself\.(\w+)\b` expanded by hand: left boundary = the previous code unit is not a word char or start of text; after `\w+` greedily consumes
//!     the word chars the trailing `\b` always holds (the next code unit is necessarily a non-word char or line end, no backtracking needed);
//!   - write-shape classification (plain/augmented/annotated/del) ported shape by shape: attribute continuation (`.`)/subscript write (`[`)/
//!     comparison (`==`)/walrus (`:=`)/compound-statement suite colon (first depth-0 colon + compound keyword
//!     head) are explicitly excluded; two-char augmented assignments are checked first, three-char (**= //= <<= >>=) checked as a follow-up;
//!   - the read-only property gate = the readonlyNames set supplied by TS (face context already parsed in TS: the face table's
//!     readonly name set) — the engine property table does not pass through Rust (single source stays in TS); the rendering side on TS
//!     re-resolves via resolveEntityBuiltinPropertyHit as an integrity check (a contradiction invalidates the whole face).
//!
//! Input `{text, readonlyNames:[…]}`; output `{items:[{code,line,character,length,
//! propertyName,kind}]`, kind ∈ assign|augmented|annotated|del. Messages never leave Rust.

use std::collections::HashSet;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::python_lexical_mask::{is_word, mask_python_non_code};
use crate::rpc::RpcRegistry;

pub const CODE_READ_ONLY_WRITE: &str = "kbengine.readOnlyWrite";

/// TS COMPOUND_KEYWORDS: statement-head keywords that introduce a compound statement suite (one-line body `:`).
const COMPOUND_KEYWORDS: [&str; 13] = [
    "if", "elif", "else", "for", "while", "with", "try", "except", "finally", "def", "class",
    "match", "case",
];

/// TS AUGMENTED_OPS two-char items (`//= **= <<= >>=`; three-char items are checked separately as a follow-up)
const AUG_TWO: [&str; 9] = ["+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "@="];
const AUG_THREE: [&str; 4] = ["//=", "**=", "<<=", ">>="];

pub fn register(reg: &mut RpcRegistry) {
    reg.register("$/kode/lint/analyzeReadOnlyWrite", analyze_read_only_write);
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ReadOnlyWriteParams {
    text: String,
    /// The TS face table's readonly name set (face context already parsed)
    #[serde(default)]
    readonly_names: Vec<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadOnlyWriteItem {
    code: &'static str,
    line: usize,
    character: usize,
    length: usize,
    property_name: String,
    kind: &'static str,
}

fn analyze_read_only_write(params: Value) -> Result<Value, String> {
    let params: ReadOnlyWriteParams =
        serde_json::from_value(params).map_err(|err| err.to_string())?;
    let items = compute_read_only_write_items(&params.text, &params.readonly_names);
    Ok(json!({ "items": items }))
}

// ---- Basic word char/whitespace predicates -----------------------------------

/// In-line whitespace = space/tab (the TS shape-detection surface only accepts `' '/'\t'`, different from \s)
fn is_line_space(code: u16) -> bool {
    code == 0x20 || code == 0x09
}

/// TS word-start character class `[A-Za-z_]` (for statement-head words/del detection; no digits)
fn is_name_start(code: u16) -> bool {
    code == 0x5F || (0x41..=0x5A).contains(&code) || (0x61..=0x7A).contains(&code)
}

fn is_name_char(code: u16) -> bool {
    is_name_start(code) || (0x30..=0x39).contains(&code)
}

fn starts_with(text: &[u16], at: usize, word: &str) -> bool {
    let mut expected = word.encode_utf16();
    for &code in text.get(at..).unwrap_or(&[]) {
        match expected.next() {
            Some(want) => {
                if code != want {
                    return false;
                }
            }
            None => return true, // Word chars exhausted = the prefix holds
        }
    }
    expected.next().is_none()
}

fn eq_u16(text: &[u16], word: &str) -> bool {
    text.len() == word.encode_utf16().count() && text.iter().copied().eq(word.encode_utf16())
}

/// Line splitting = `\r?\n` (strip at most one `\r` before the `\n`)
fn split_lines(text: &[u16]) -> Vec<Vec<u16>> {
    let mut lines: Vec<Vec<u16>> = Vec::new();
    let mut current: Vec<u16> = Vec::new();
    for &code in text {
        if code == 0x0A {
            if let Some(last) = current.last() {
                if *last == 0x0D {
                    current.pop();
                }
            }
            lines.push(std::mem::take(&mut current));
        } else {
            current.push(code);
        }
    }
    if let Some(last) = current.last() {
        if *last == 0x0D {
            current.pop();
        }
    }
    lines.push(current);
    lines
}

/// `line[at..at+n] == word` (window out of bounds = no match; same semantics as the TS `?? ''` short-window shape:
/// a short window never hits the set)
fn window_is(line: &[u16], at: usize, word: &str) -> bool {
    let w: Vec<u16> = word.encode_utf16().collect();
    if at + w.len() > line.len() {
        return false;
    }
    line[at..at + w.len()].iter().copied().eq(w.iter().copied())
}

// ---- Write shape classification (isomorphic to TS classifyWriteKindAfter / isSuiteColon) -----

/// Whether the `:` is a compound statement suite colon: it is the **first** depth-0 colon within its simple statement,
/// and the statement's starting word is a compound statement-head keyword.
fn is_suite_colon(line: &[u16], colon_index: usize) -> bool {
    let mut depth: i64 = 0;
    let mut i: i64 = colon_index as i64 - 1;
    // Scan left to the simple statement boundary (line start or a depth-0 `;`); a depth-0 colon along the way =
    // not the first depth-0 colon -> not a suite colon
    while i >= 0 {
        let ch = line[i as usize];
        if ch == 0x29 || ch == 0x5D || ch == 0x7D {
            depth += 1;
        } else if ch == 0x28 || ch == 0x5B || ch == 0x7B {
            depth -= 1;
        } else if ch == 0x3B && depth == 0 {
            break;
        } else if ch == 0x3A && depth == 0 {
            return false;
        }
        i -= 1;
    }
    // Whether the first word at the statement start (line start or after `;`) is a compound keyword
    let mut j = (i + 1) as usize;
    while j < line.len() && is_line_space(line[j]) {
        j += 1;
    }
    let start = j;
    while j < line.len() && is_name_start(line[j]) {
        j += 1;
    }
    let word = &line[start..j];
    COMPOUND_KEYWORDS.iter().any(|k| eq_u16(word, k))
}

/// Classify the operator immediately following the matched `self.<name>` on the same line; None = not a write target
fn classify_write_kind_after(line: &[u16], after_index: usize) -> Option<&'static str> {
    let mut i = after_index;
    while i < line.len() && is_line_space(line[i]) {
        i += 1;
    }
    if i >= line.len() {
        return None;
    }
    let c = line[i];
    if c == 0x2E {
        return None; // self.<p>.x: attribute continuation, not a rebinding
    }
    if c == 0x5B {
        return None; // self.<p>[i]=x: subscript write, not a rebinding
    }
    if c == 0x3D {
        if line.get(i + 1) == Some(&0x3D) {
            return None; // comparison ==
        }
        return Some("assign"); // plain assignment =
    }
    if c == 0x3A {
        if line.get(i + 1) == Some(&0x3D) {
            return None; // walrus := (illegal attribute target, not a write)
        }
        // Compound statement suite colon (if/for/while one-line body): the top-level `=` in the body belongs to the body statement
        if is_suite_colon(line, i) {
            return None;
        }
        // Annotated assignment `: <type> =`: an `=` must be found at the same level (paren depth 0), in the same statement (before `;`)
        // to count; `==`/`=>` excluded; no top-level `=` found at line end/slice/dict key position -> not a write
        let mut depth: i64 = 0;
        let mut j = i;
        while j < line.len() {
            let ch = line[j];
            if ch == 0x28 || ch == 0x5B || ch == 0x7B {
                depth += 1;
            } else if ch == 0x29 || ch == 0x5D || ch == 0x7D {
                depth -= 1;
            } else if ch == 0x3B && depth == 0 {
                return None; // Statement boundary: an annotation's `=` will not come after it
            } else if ch == 0x3D
                && depth == 0
                && line.get(j - 1) != Some(&0x3D)
                && line.get(j + 1) != Some(&0x3D)
                && line.get(j + 1) != Some(&0x3E)
            {
                return Some("annotated");
            }
            j += 1;
        }
        return None;
    }
    if AUG_TWO.iter().any(|op| window_is(line, i, op)) {
        return Some("augmented");
    }
    // Three-char augmented assignments (**= //= <<= >>=): the two-char prefix is not in the set, so one more char is joined to decide
    if AUG_THREE.iter().any(|op| window_is(line, i, op)) {
        return Some("augmented");
    }
    if c == 0x3C || c == 0x3E || c == 0x21 {
        return None; // <= >= !=
    }
    None // Unary arithmetic + - * / etc.: value context, not a write target
}

/// Whether the token immediately before `self` on the same line (separated by whitespace) is the `del` keyword (whole word)
fn preceded_by_del(line: &[u16], self_index: usize) -> bool {
    let mut i: i64 = self_index as i64 - 1;
    while i >= 0 && is_line_space(line[i as usize]) {
        i -= 1;
    }
    if i < 0 {
        return false;
    }
    let end = (i + 1) as usize;
    while i >= 0 && is_name_start(line[i as usize]) {
        i -= 1;
    }
    eq_u16(&line[(i + 1) as usize..end], "del")
}

// ---- Line-by-line scan (isomorphic to TS findReadOnlyWriteFindings) --------------------------

fn compute_read_only_write_items(text: &str, readonly_names: &[String]) -> Vec<ReadOnlyWriteItem> {
    let masked = mask_python_non_code(text);
    let lines = split_lines(&masked);
    let names: HashSet<Vec<u16>> = readonly_names
        .iter()
        .map(|n| n.encode_utf16().collect())
        .collect();
    let mut items: Vec<ReadOnlyWriteItem> = Vec::new();

    for (line_no, line) in lines.iter().enumerate() {
        let mut pos = 0usize;
        while pos + 5 <= line.len() {
            // Find the next `\bself\.` (left boundary = the previous code unit is not a word char or start of text)
            let mut found: Option<usize> = None;
            let mut i = pos;
            while i + 5 <= line.len() {
                if starts_with(line, i, "self.") && (i == 0 || !is_word(line[i - 1])) {
                    found = Some(i);
                    break;
                }
                i += 1;
            }
            let Some(self_index) = found else { break };
            let name_start = self_index + 5;
            let mut name_end = name_start;
            while name_end < line.len() && is_name_char(line[name_end]) {
                name_end += 1;
            }
            if name_end == name_start {
                // `\w+` does not match (e.g. `self.(`): the engine advances one step and retries
                pos = self_index + 1;
                continue;
            }
            // Trailing `\b`: after greedily consuming the word chars the boundary always holds (the next code unit is necessarily a non-word char or line end)
            let after_index = name_end;
            // Continuation/subscript writes are not rebindings (the del path does not let them through either)
            let mut after_first = after_index;
            while after_first < line.len() && is_line_space(line[after_first]) {
                after_first += 1;
            }
            if after_first < line.len() && (line[after_first] == 0x2E || line[after_first] == 0x5B)
            {
                pos = name_end;
                continue;
            }
            let mut kind = classify_write_kind_after(line, after_index);
            if kind.is_none() && preceded_by_del(line, self_index) {
                kind = Some("del");
            }
            let Some(kind) = kind else {
                pos = name_end;
                continue;
            };
            let name: Vec<u16> = line[name_start..name_end].to_vec();
            if !names.contains(&name) {
                pos = name_end;
                continue;
            }
            items.push(ReadOnlyWriteItem {
                code: CODE_READ_ONLY_WRITE,
                line: line_no,
                character: self_index,
                length: name_end - self_index,
                property_name: String::from_utf16_lossy(&name),
                kind,
            });
            pos = name_end;
        }
    }
    items
}

// ---- Unit tests (shape surface; behavior surface is parity-checked by tests/readOnlyWriteRustParity.test.ts) -----

#[cfg(test)]
mod tests {
    use super::*;

    fn items(text: &str) -> Vec<ReadOnlyWriteItem> {
        let names = [
            "id",
            "isDestroyed",
            "className",
            "cell",
            "base",
            "client",
            "databaseID",
        ];
        compute_read_only_write_items(
            text,
            &names.iter().map(|n| n.to_string()).collect::<Vec<_>>(),
        )
    }

    #[test]
    fn plain_assign_reports() {
        let items = items("class A:\n    def f(self):\n        self.id = 1\n");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].line, 2);
        assert_eq!(items[0].character, 8);
        assert_eq!(items[0].length, 7);
        assert_eq!(items[0].property_name, "id");
        assert_eq!(items[0].kind, "assign");
    }

    #[test]
    fn augmented_two_and_three_char_ops_report() {
        assert_eq!(items("self.id += 1\n")[0].kind, "augmented");
        assert_eq!(items("self.id //= 2\n")[0].kind, "augmented");
        assert_eq!(items("self.id **= 2\n")[0].kind, "augmented");
        assert_eq!(items("self.id <<= 1\n")[0].kind, "augmented");
    }

    #[test]
    fn annotated_assign_reports() {
        assert_eq!(items("self.id: int = 0\n")[0].kind, "annotated");
        // Same-line annotated assignment after a def head colon: not a suite colon, correctly reported
        assert_eq!(items("def m(self): self.id: int = 0\n").len(), 1);
        // One-line body suite colon: the `=` in the body belongs to the body statement, not reported
        assert_eq!(items("if self.isDestroyed: self.counter = 0\n").len(), 0);
    }

    #[test]
    fn del_reports_and_edge_forms_do_not() {
        assert_eq!(items("del self.id\n")[0].kind, "del");
        assert_eq!(items("del  self.id\n")[0].kind, "del");
        // Rare paren/comma prefix shape: not reported (known boundary)
        assert_eq!(items("del (self.id)\n").len(), 0);
    }

    #[test]
    fn comparisons_and_value_context_do_not_report() {
        assert_eq!(items("x = self.id == 1\n").len(), 0);
        assert_eq!(items("x = self.id != 1\n").len(), 0);
        assert_eq!(items("x = self.id >= 1\n").len(), 0);
        assert_eq!(items("x = self.id + 1\n").len(), 0);
        assert_eq!(items("self.id := 1\n").len(), 0);
    }

    #[test]
    fn attr_chain_and_subscript_do_not_report() {
        assert_eq!(items("self.id.x = 1\n").len(), 0);
        assert_eq!(items("self.id[0] = 1\n").len(), 0);
        assert_eq!(items("del self.id.x\n").len(), 0);
    }

    #[test]
    fn writable_names_do_not_report() {
        // The read-only name set is the face table's readonly set: the writable property (position) is not in it -> not reported
        let writable = compute_read_only_write_items(
            "self.position = (0,0,0)\nself.id = 1\n",
            &["id".to_string()],
        );
        assert_eq!(writable.len(), 1);
        assert_eq!(writable[0].property_name, "id");
        assert_eq!(writable[0].line, 1);
    }

    #[test]
    fn masked_string_comment_do_not_report() {
        assert_eq!(items("# self.id = 1\n").len(), 0);
        assert_eq!(items("s = \"self.id = 1\"\n").len(), 0);
    }

    #[test]
    fn non_ascii_columns_are_utf16() {
        // Mask preserves positions: the column count before the CJK string is counted in UTF-16 code units (Rust str::len() is
        // 15 in bytes, TS .len is 11 in code units — the parity baseline is code units)
        let text = "s = \"庆祝\" ; self.id = 1\n";
        let items = items(text);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].character, 11);
    }

    #[test]
    fn multi_findings_in_order() {
        let items = items("def f(self):\n    self.id = 1\n    del self.className\n");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].line, 1);
        assert_eq!(items[0].kind, "assign");
        assert_eq!(items[1].line, 2);
        assert_eq!(items[1].kind, "del");
    }

    #[test]
    fn params_round_trip() {
        let params: ReadOnlyWriteParams = serde_json::from_value(json!({
            "text": "self.id = 1\n",
            "readonlyNames": ["id"]
        }))
        .expect("params decode");
        let encoded = serde_json::to_value(
            &compute_read_only_write_items(&params.text, &params.readonly_names)[0],
        )
        .expect("item encode");
        assert_eq!(encoded["code"], json!("kbengine.readOnlyWrite"));
        assert_eq!(encoded["line"], json!(0));
        assert_eq!(encoded["character"], json!(0));
        assert_eq!(encoded["length"], json!(7));
        assert_eq!(encoded["propertyName"], json!("id"));
        assert_eq!(encoded["kind"], json!("assign"));
    }

    use crate::def_param_hints::units;

    #[test]
    fn rpc_entry_round_trip_and_bad_shape_is_error() {
        // RPC entry direct call: a well-formed roundtrip yields items; a non-object argument errs faithfully.
        let ok = analyze_read_only_write(json!({
            "text": "self.id = 1\n",
            "readonlyNames": ["id"]
        }))
        .expect("ok entry");
        assert_eq!(ok["items"].as_array().map(Vec::len), Some(1));
        assert!(analyze_read_only_write(json!(7)).is_err());
    }

    #[test]
    fn starts_with_text_exhaustion_faces() {
        // Word exhausted first (a hit) and text exhausted first (short window, no match): the compute loop has the i+5 guard
        // so it never hits the short window; the direct call pins the trailing-boundary truth.
        assert!(starts_with(&units("self."), 0, "self."));
        assert!(!starts_with(&units("sel"), 0, "self."));
    }

    #[test]
    fn crlf_bare_lf_and_trailing_cr_split() {
        // Line splitting, three facets: an in-line crlf pair stripped / a bare lf at line start as an empty line / a lone \r at text end stripped.
        let a = items("self.id = 1\r\nself.id = 2\n");
        assert_eq!(a.len(), 2);
        assert_eq!((a[0].line, a[1].line), (0, 1));
        let b = items("\nself.id = 1\n");
        assert_eq!(b.len(), 1);
        assert_eq!(b[0].line, 1);
        let c = items("self.id = 1\r");
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].kind, "assign");
    }

    #[test]
    fn suite_colon_bracket_depth_and_semicolon_start() {
        // Paren depth pairing: the leftward scan passes [] pairs without misjudging a statement boundary (the parens must be on the leftward-scan path —
        // a `)` immediately after the name is taken by the classify pre-check arm); `;` at depth 0 breaks the statement
        // start; leading indentation whitespace is skipped — across all three suite-colon leftward-scan facets, top-level = inside the body is never reported.
        assert_eq!(
            items("if x[1] and self.isDestroyed: self.counter = 0\n").len(),
            0
        );
        assert_eq!(items("; if self.isDestroyed: self.counter = 0\n").len(), 0);
        assert_eq!(
            items("    if self.isDestroyed: self.counter = 0\n").len(),
            0
        );
    }

    #[test]
    fn classify_dot_and_subscript_direct_calls() {
        // classify's `.`/`[` arms: the compute pre-check (301) intercepts at the same position, so classify
        // never receives them — the direct call pins the "not a rebinding" truth.
        assert_eq!(classify_write_kind_after(&units("self.id.x = 1"), 7), None);
        assert_eq!(classify_write_kind_after(&units("self.id[0] = 1"), 7), None);
    }

    #[test]
    fn annotated_scan_depth_boundary_and_missing_eq() {
        // Annotation forward scan: = inside paren depth is not recognized; `;` at depth 0 breaks the statement; no = at line end means no write.
        let a = items("self.id: list[int] = []\n");
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].kind, "annotated");
        assert_eq!(items("self.id: int; y = 1\n").len(), 0);
        assert_eq!(items("self.id: int\n").len(), 0);
    }

    #[test]
    fn self_dot_without_name_advances() {
        // No name after `self.` (e.g. `self.(`): \w+ does not match, the engine advances one step and retries.
        assert_eq!(items("self.(x) = 1\n").len(), 0);
    }
}
