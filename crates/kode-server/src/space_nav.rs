//! SP-4 space/navigation semantic diagnostics intake (AUDIT-005 B2 lane batch 3): `$/kode/lint/analyzeSpaceNav`.
//!
//! TS source = src/backend/spaceNavDiagnostics.ts, faithfully ported semantics by semantics (parity discipline):
//!   - All scanning happens on the UTF-16 code-unit surface (`Vec<u16>`, encode_utf16) -- TS's
//!     `match.index`/`slice`/`charCodeAt` are all UTF-16 code-unit columns; the byte surface would drift;
//!   - Lexical mask = this module's own code_mask (same semantics as TS spaceNavDiagnostics.codeMask
//!     : line comments #, single/double-quoted strings including triple quotes are wholly set non-code -- **excluding**
//!     python_lexical_mask's f-string interpolation retention; space navigation call tokens inside f-string
//!     interpolation bodies are wholly non-code per TS spec);
//!   - Three conservative checks: 1) setSpaceData/delSpaceData use the reserved key "_mapping";
//!     2) self.navigate/navigatePathPoints appear but canNavigate is absent from the whole text;
//!     3) addSpaceGeometryMapping params dict top-level quoted keys (the engine needs int keys).
//!   - Messages do not come from this module: only the structural surface is returned (code/line/character/length/kind + optional
//!     key), l10n rendering stays in TS (kind selects the message, key fills the {key} placeholder).
//!
//! Input `{text}`; output `{items:[...]}`. kind is mappingKey|navigateNoGuard|
//! paramsStringKey。

use serde::Deserialize;
use serde_json::{json, Value};

use crate::rpc::RpcRegistry;

pub const CODE_SPACE_NAV: &str = "kbengine.spaceNav";

pub fn register(reg: &mut RpcRegistry) {
    reg.register("$/kode/lint/analyzeSpaceNav", analyze_space_nav);
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct SpaceNavParams {
    text: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SpaceNavItem {
    code: &'static str,
    line: usize,
    character: usize,
    length: usize,
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    key: Option<String>,
}

fn analyze_space_nav(params: Value) -> Result<Value, String> {
    let params: SpaceNavParams =
        serde_json::from_value(params).map_err(|err| format!("invalid params: {err}"))?;
    let items = compute_space_nav_items(&params.text);
    Ok(json!({ "items": items }))
}

// ---- UTF-16 code-unit surface scan helpers ------------------------------------------------

/// TS `\s`: space/tab/newline/CR/form feed/vertical tab + common Unicode whitespace (NBSP etc.).
fn is_js_space(code: u16) -> bool {
    matches!(
        code,
        0x09 | 0x0A | 0x0B | 0x0C | 0x0D | 0x20 | 0xA0 | 0x1680 | 0x2000
            ..=0x200A | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000
    )
}

/// TS regex `\b` word token: JS `\w` = [A-Za-z0-9_] (ASCII).
fn is_word(code: u16) -> bool {
    code == b'_' as u16 || matches!(code, 0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A)
}

fn is_ascii_letter(code: u16) -> bool {
    matches!(code, 0x41..=0x5A | 0x61..=0x7A)
}

/// Whole-text 0-based line start offset table (position after each '\n'; UTF-16 code units).
fn line_starts(text: &[u16]) -> Vec<usize> {
    let mut starts = vec![0usize];
    for (i, &code) in text.iter().enumerate() {
        if code == b'\n' as u16 {
            starts.push(i + 1);
        }
    }
    starts
}

/// offset -> 0-based line number (two-pointer/binary search, same values as TS offsetToLine).
fn offset_to_line(starts: &[usize], offset: usize) -> usize {
    let mut lo = 0usize;
    let mut hi = starts.len() - 1;
    while lo < hi {
        let mid = (lo + hi + 1) >> 1;
        if starts[mid] <= offset {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    lo
}

fn offset_to_col(starts: &[usize], offset: usize) -> usize {
    offset - starts[offset_to_line(starts, offset)]
}

/// TS spaceNavDiagnostics.codeMask: true = code region (not comment/string).
/// Per-character state machine: line comments #, single/double-quoted strings (including triple quotes). Same semantics as TS,
/// returns a bool array (length in UTF-16 code units).
fn code_mask(text: &[u16]) -> Vec<bool> {
    let mut mask = vec![true; text.len()];
    let mut i = 0usize;
    let n = text.len();
    while i < n {
        let ch = text[i];
        if ch == b'#' as u16 {
            while i < n && text[i] != b'\n' as u16 {
                mask[i] = false;
                i += 1;
            }
            continue;
        }
        if ch == b'"' as u16 || ch == b'\'' as u16 {
            let q = ch;
            let triple = i + 2 < n && text[i + 1] == q && text[i + 2] == q;
            mask[i] = false;
            i += 1;
            if triple {
                mask[i] = false;
                i += 1;
                mask[i] = false;
                i += 1;
            }
            while i < n {
                mask[i] = false;
                if text[i] == b'\\' as u16 {
                    i += 1;
                    if i < n {
                        mask[i] = false;
                        i += 1;
                    }
                    continue;
                }
                if triple {
                    if i + 2 < n && text[i] == q && text[i + 1] == q && text[i + 2] == q {
                        mask[i] = false;
                        mask[i + 1] = false;
                        mask[i + 2] = false;
                        i += 3;
                        break;
                    }
                } else if text[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        i += 1;
    }
    mask
}

// ---- 1) reserved key "_mapping" --------------------------------------------------
/// Matches `\b(?:setSpaceData|delSpaceData)\s*\(\s*[^,)]+,\s*("|')_mapping\1`
/// Returns: match start (UTF-16 code unit) and key token start, key token length (including quotes).
fn match_mapping_key(text: &[u16], at: usize) -> Option<(usize, usize, usize)> {
    // \b left boundary: preceding code unit is non-word or at text start; followed by setSpaceData|delSpaceData
    let kw = at + 4 < text.len()
        && is_ascii_letter(text[at])
        && text[at..].starts_with(&[
            b's' as u16,
            b'e' as u16,
            b't' as u16,
            b'S' as u16,
            b'p' as u16,
            b'a' as u16,
            b'c' as u16,
            b'e' as u16,
            b'D' as u16,
            b'a' as u16,
            b't' as u16,
            b'a' as u16,
        ]);
    let kw_del = at + 4 < text.len()
        && is_ascii_letter(text[at])
        && text[at..].starts_with(&[
            b'd' as u16,
            b'e' as u16,
            b'l' as u16,
            b'S' as u16,
            b'p' as u16,
            b'a' as u16,
            b'c' as u16,
            b'e' as u16,
            b'D' as u16,
            b'a' as u16,
            b't' as u16,
            b'a' as u16,
        ]);
    if at > 0 && is_word(text[at - 1]) {
        return None;
    }
    if !(kw || kw_del) {
        return None;
    }
    let mut i = at + 12; // setSpaceData/delSpaceData are both 12 characters
                         // \s*(
    while i < text.len() && is_js_space(text[i]) {
        i += 1;
    }
    if i >= text.len() || text[i] != b'(' as u16 {
        return None;
    }
    i += 1;
    // \s*
    while i < text.len() && is_js_space(text[i]) {
        i += 1;
    }
    // [^,)]+
    let arg_start = i;
    while i < text.len() && text[i] != b',' as u16 && text[i] != b')' as u16 {
        i += 1;
    }
    if i == arg_start {
        return None;
    }
    // ,\s*
    if i >= text.len() || text[i] != b',' as u16 {
        return None;
    }
    i += 1;
    while i < text.len() && is_js_space(text[i]) {
        i += 1;
    }
    // ("|')_mapping\1
    if i >= text.len() || (text[i] != b'"' as u16 && text[i] != b'\'' as u16) {
        return None;
    }
    let q = text[i];
    let key_start = i;
    let body_start = i + 1;
    if body_start + "_mapping".len() > text.len() {
        return None;
    }
    if !text[body_start..].starts_with(
        b"_mapping"
            .iter()
            .map(|&b| b as u16)
            .collect::<Vec<u16>>()
            .as_slice(),
    ) {
        return None;
    }
    let after = body_start + "_mapping".len();
    if after >= text.len() || text[after] != q {
        return None;
    }
    // key token length = "_mapping" + two quotes
    Some((at, key_start, "_mapping".len() + 2))
}

// ---- 2) navigate without canNavigate --------------------------------------------
/// `\bself\s*\.\s*(navigate|navigatePathPoints)\s*\(`
/// Returns: (call match start, method name start, method name length)
fn match_nav_call(text: &[u16], at: usize) -> Option<(usize, usize, usize)> {
    // \bself
    if at > 0 && is_word(text[at - 1]) {
        return None;
    }
    if at + 4 > text.len()
        || !text[at..].starts_with(
            b"self"
                .iter()
                .map(|&b| b as u16)
                .collect::<Vec<u16>>()
                .as_slice(),
        )
    {
        return None;
    }
    let mut i = at + 4;
    // \s*\.
    while i < text.len() && is_js_space(text[i]) {
        i += 1;
    }
    if i >= text.len() || text[i] != b'.' as u16 {
        return None;
    }
    i += 1;
    while i < text.len() && is_js_space(text[i]) {
        i += 1;
    }
    // (navigate|navigatePathPoints)
    let method_start = i;
    let nav = text[i..].starts_with(
        b"navigate"
            .iter()
            .map(|&b| b as u16)
            .collect::<Vec<u16>>()
            .as_slice(),
    ) && (i + 8 >= text.len() || !is_word(text[i + 8]));
    let nav_pp = text[i..].starts_with(
        b"navigatePathPoints"
            .iter()
            .map(|&b| b as u16)
            .collect::<Vec<u16>>()
            .as_slice(),
    ) && (i + 18 >= text.len() || !is_word(text[i + 18]));
    let method_len = if nav {
        8
    } else if nav_pp {
        18
    } else {
        return None;
    };
    i += method_len;
    while i < text.len() && is_js_space(text[i]) {
        i += 1;
    }
    if i >= text.len() || text[i] != b'(' as u16 {
        return None;
    }
    Some((at, method_start, method_len))
}

/// `\bcanNavigate\b` hit (start code unit).
fn match_can_navigate(text: &[u16], at: usize) -> bool {
    if at > 0 && is_word(text[at - 1]) {
        return false;
    }
    if at + 11 > text.len()
        || !text[at..].starts_with(
            b"canNavigate"
                .iter()
                .map(|&b| b as u16)
                .collect::<Vec<u16>>()
                .as_slice(),
        )
    {
        return false;
    }
    if at + 11 < text.len() && is_word(text[at + 11]) {
        return false;
    }
    true
}

// ---- 3) params dict quoted keys --------------------------------------------------
/// `\baddSpaceGeometryMapping\s*\(` hit: returns the call opening paren start.
fn match_mapping_call(text: &[u16], at: usize) -> Option<usize> {
    if at > 0 && is_word(text[at - 1]) {
        return None;
    }
    let kw = b"addSpaceGeometryMapping"
        .iter()
        .map(|&b| b as u16)
        .collect::<Vec<u16>>();
    if at + kw.len() > text.len() || !text[at..].starts_with(&kw) {
        return None;
    }
    let mut i = at + kw.len();
    while i < text.len() && is_js_space(text[i]) {
        i += 1;
    }
    if i >= text.len() || text[i] != b'(' as u16 {
        return None;
    }
    Some(i)
}

/// addSpaceGeometryMapping call params dict range ([dictOpen, dictClose], including parens).
/// Paren-depth scan from the call opening paren, skipping strings; the `{` with depth==1 is the params dict.
fn find_params_dict_span(text: &[u16], call_open: usize) -> Option<(usize, usize)> {
    let mut depth = 0i32;
    let mut in_string: Option<u16> = None;
    let mut dict_open: i64 = -1;
    let mut i = call_open;
    while i < text.len() {
        let ch = text[i];
        if let Some(q) = in_string {
            if ch == b'\\' as u16 {
                i += 1;
            } else if ch == q {
                in_string = None;
            }
            i += 1;
            continue;
        }
        if ch == b'"' as u16 || ch == b'\'' as u16 {
            in_string = Some(ch);
            i += 1;
            continue;
        }
        if ch == b'(' as u16 || ch == b'[' as u16 || ch == b'{' as u16 {
            if ch == b'{' as u16 && depth == 1 && dict_open < 0 {
                dict_open = i as i64;
            }
            depth += 1;
            i += 1;
            continue;
        }
        if ch == b')' as u16 || ch == b']' as u16 || ch == b'}' as u16 {
            depth -= 1;
            if depth == 0 {
                return None;
            }
            if ch == b'}' as u16 && dict_open >= 0 && depth == 1 {
                return Some((dict_open as usize, i));
            }
        }
        i += 1;
    }
    None
}

/// **Top-level** quoted keys in the dict body (nested dict/list not collected): returns [(body offset, key token UTF-16)].
/// Per-character scan: strings skipped whole (including escapes); after a closing quote, skip whitespace, then a following `:` at depth 0 marks a key position.
fn top_level_quoted_keys(body: &[u16]) -> Vec<(usize, Vec<u16>)> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut i = 0usize;
    let n = body.len();
    while i < n {
        let ch = body[i];
        if ch == b'"' as u16 || ch == b'\'' as u16 {
            let q = ch;
            let mut j = i + 1;
            while j < n {
                if body[j] == b'\\' as u16 {
                    j += 2;
                    continue;
                }
                if body[j] == q {
                    break;
                }
                j += 1;
            }
            if j >= n {
                return out; // unclosed: stop conservatively
            }
            let token = body[i..=j].to_vec();
            let mut k = j + 1;
            while k < n && is_js_space(body[k]) {
                k += 1;
            }
            if depth == 0 && k < n && body[k] == b':' as u16 {
                out.push((i, token));
            }
            i = j + 1;
            continue;
        }
        if ch == b'{' as u16 || ch == b'[' as u16 {
            depth += 1;
        } else if ch == b'}' as u16 || ch == b']' as u16 {
            depth -= 1;
        }
        i += 1;
    }
    out
}

// ---- full determination ----------------------------------------------------------------
fn compute_space_nav_items(text: &str) -> Vec<SpaceNavItem> {
    if text.is_empty() {
        return Vec::new();
    }
    let text: Vec<u16> = text.encode_utf16().collect();
    let starts = line_starts(&text);
    let mask = code_mask(&text);
    let in_code = |offset: usize| offset < mask.len() && mask[offset];
    let mut items = Vec::new();

    // 1) _mapping reserved key
    let mut i = 0usize;
    while i < text.len() {
        if let Some((_, key_start, key_len)) = match_mapping_key(&text, i) {
            if in_code(i) {
                let line = offset_to_line(&starts, key_start);
                let col = offset_to_col(&starts, key_start);
                items.push(SpaceNavItem {
                    code: CODE_SPACE_NAV,
                    line,
                    character: col,
                    length: key_len,
                    kind: "mappingKey",
                    key: None,
                });
                i = key_start + key_len;
                continue;
            }
        }
        i += 1;
    }

    // 2) navigate without canNavigate
    let mut has_can_navigate = false;
    let mut i = 0usize;
    while i < text.len() {
        if match_can_navigate(&text, i) && in_code(i) {
            has_can_navigate = true;
            break;
        }
        i += 1;
    }
    if !has_can_navigate {
        let mut i = 0usize;
        while i < text.len() {
            if let Some((_, method_start, method_len)) = match_nav_call(&text, i) {
                if in_code(i) {
                    let line = offset_to_line(&starts, method_start);
                    let col = offset_to_col(&starts, method_start);
                    items.push(SpaceNavItem {
                        code: CODE_SPACE_NAV,
                        line,
                        character: col,
                        length: method_len,
                        kind: "navigateNoGuard",
                        key: None,
                    });
                    i = method_start + method_len;
                    continue;
                }
            }
            i += 1;
        }
    }

    // 3) params dict quoted keys
    let mut i = 0usize;
    while i < text.len() {
        if let Some(call_open) = match_mapping_call(&text, i) {
            if in_code(i) {
                if let Some((dict_open, dict_close)) = find_params_dict_span(&text, call_open) {
                    let dict_body = &text[dict_open + 1..dict_close];
                    for (body_offset, token) in top_level_quoted_keys(dict_body) {
                        let key_offset = dict_open + 1 + body_offset;
                        let line = offset_to_line(&starts, key_offset);
                        let col = offset_to_col(&starts, key_offset);
                        items.push(SpaceNavItem {
                            code: CODE_SPACE_NAV,
                            line,
                            character: col,
                            length: token.len(),
                            kind: "paramsStringKey",
                            key: Some(String::from_utf16(&token).unwrap_or_default()),
                        });
                    }
                    i = dict_close + 1;
                    continue;
                }
            }
        }
        i += 1;
    }

    // TS ordering: line asc, start asc
    items.sort_by(|a, b| a.line.cmp(&b.line).then(a.character.cmp(&b.character)));
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(text: &str) -> Vec<SpaceNavItem> {
        compute_space_nav_items(text)
    }

    #[test]
    fn reports_mapping_reserved_key() {
        let found = run("self.setSpaceData(\"foo\", \"_mapping\")\n");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "mappingKey");
        assert_eq!(found[0].line, 0);
        assert_eq!(found[0].length, 10); // "_mapping"(8) + 2 quotes
    }

    #[test]
    fn navigate_without_guard_reports_and_with_guard_does_not() {
        let found = run("def f(self):\n    self.navigate(1)\n");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "navigateNoGuard");
        let guarded = run("def f(self):\n    if self.canNavigate():\n        self.navigate(1)\n");
        assert!(guarded.is_empty());
    }

    #[test]
    fn params_string_key_reports() {
        let found = run("self.addSpaceGeometryMapping(0, 1, 2, 3, {\"0\": \"x.navmesh\"})\n");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "paramsStringKey");
        assert_eq!(found[0].key.as_deref(), Some("\"0\""));
    }

    #[test]
    fn comments_and_strings_do_not_trigger() {
        let found = run("# self.setSpaceData(\"a\", \"_mapping\")\n' self.navigate(1) '\n");
        assert!(found.is_empty());
    }

    #[test]
    fn nested_dict_string_key_is_ignored() {
        // top-level key 0 is int; the string key of nested {\"a\": 1} is not collected
        let found = run("self.addSpaceGeometryMapping(0, 1, 2, 3, {0: {\"a\": 1}})\n");
        assert!(found.is_empty());
    }

    /// Full RPC entry chain (previously only the compute surface was tested): valid args return items, type errors return Err.
    #[test]
    fn rpc_entry_returns_items_and_rejects_bad_params() {
        let ok = analyze_space_nav(json!({"text": "self.setSpaceData(\"foo\", \"_mapping\")\n"}))
            .expect("合法参数必 Ok");
        assert_eq!(ok["items"].as_array().map(Vec::len), Some(1));
        assert_eq!(ok["items"][0]["kind"], "mappingKey");
        // text type error (number) -> deserialization failure; default arg (no text) -> empty text, zero items.
        let err = analyze_space_nav(json!({"text": 42})).expect_err("类型错必 Err");
        assert!(err.starts_with("invalid params"), "{err}");
        let empty = analyze_space_nav(json!({})).expect("缺省参走 Default");
        assert_eq!(empty["items"].as_array().map(Vec::len), Some(0));
    }

    /// Empty/odd-shaped text early exit.
    #[test]
    fn empty_text_yields_no_items() {
        assert!(run("").is_empty());
    }

    /// TS `\s` full spectrum (NBSP/line separator/math space/ideographic space) counts as whitespace at every separator position.
    #[test]
    fn exotic_js_whitespace_still_separates_tokens() {
        let found = run("self.setSpaceData\u{a0}(\u{2003}x,\u{2028}'_mapping')\n");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "mappingKey");
        assert_eq!(found[0].length, 10);
        let found = run("self\u{2029}.\u{3000}navigate\u{205f}(\u{1680}1)\n");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "navigateNoGuard");
    }

    /// code_mask triple quotes (open/close) and escapes (\" inside strings and a lone backslash at string end) are wholly non-code.
    #[test]
    fn triple_quotes_and_escapes_mask_calls_inside_strings() {
        let text = "s = \"a\\\"b\"\nt = '''self.navigate(1)'''\nu = \"\"\"self.setSpaceData(x, \"_mapping\")\"\"\"\nv = 'tail\\\n";
        assert!(run(text).is_empty(), "全部命中均在掩码区");
        // real calls outside the mask are still reported (proving the mask does not swallow normal code).
        let found = run("s = \"a\\\"b\"\nself.navigate(1)\n");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "navigateNoGuard");
    }

    /// match_mapping_key full rejection arms + whitespace-tolerant positive forms.
    #[test]
    fn mapping_key_reject_arms_and_space_tolerant_forms() {
        // whitespace between the keyword and ( plus whitespace around args: still hits.
        let found = run("setSpaceData ( x , \"_mapping\")\n");
        assert_eq!(found.len(), 1);
        // the del variant follows the same rule.
        let found = run("delSpaceData(\tx,\n  '_mapping')\n");
        assert_eq!(found.len(), 1);
        // rejection arms: non-( after keyword / empty arg / no comma / second arg not quoted /
        // key body truncated / key body not _mapping / closing quote unpaired.
        for text in [
            "setSpaceData;\n",
            "setSpaceData(, \"_mapping\")\n",
            "setSpaceData(x)\n",
            "setSpaceData(x, y)\n",
            "setSpaceData(x, \"_mapp",
            "setSpaceData(x, \"_notmapping\")\n",
            "setSpaceData(x, \"_mapping')\n",
        ] {
            assert!(run(text).is_empty(), "须无报告: {text}");
        }
    }

    /// match_nav_call whitespace tolerance + long name navigatePathPoints + no-paren rejection.
    #[test]
    fn nav_call_spaces_long_name_and_rejects() {
        // whitespace on both sides of . + long method name navigatePathPoints(18)+ whitespace before (.
        let found = run("def f(self):\n    self . navigatePathPoints (1)\n");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "navigateNoGuard");
        assert_eq!(found[0].length, 18, "navigatePathPoints 方法名长 18");
        // no ( after the method name: EOF truncation rejected.
        assert!(run("self.navigate").is_empty());
    }

    /// canNavigate right word boundary: canNavigateX does not count as a guard.
    #[test]
    fn can_navigate_right_boundary_rejects_suffix() {
        let found = run("def f(self):\n    if self.canNavigateX():\n        self.navigate(1)\n");
        assert_eq!(found.len(), 1, "假守卫不拦截报告");
        assert_eq!(found[0].kind, "navigateNoGuard");
    }

    /// match_mapping_call / find_params_dict_span boundaries: whitespace, missing dict, EOF unclosed.
    #[test]
    fn mapping_call_span_edges() {
        // whitespace between keyword and ( + top-level quoted dict keys still reported.
        let found = run("self.addSpaceGeometryMapping ({\"a\": 1})\n");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "paramsStringKey");
        // no ( after the keyword.
        assert!(run("self.addSpaceGeometryMapping;\n").is_empty());
        // call without dict: stop once depth returns to zero, no false positive.
        assert!(run("self.addSpaceGeometryMapping(0, 1)\n").is_empty());
        // call unclosed at EOF: scan to the end and return conservatively.
        assert!(run("self.addSpaceGeometryMapping(0,").is_empty());
        // escaped quotes inside dict value strings: the paren-depth scan skips strings unharmed, int top-level keys not reported.
        assert!(run("self.addSpaceGeometryMapping({0: \"a\\\"b\"})\n").is_empty());
    }

    /// params dict top-level key micro-arms: escaped quotes inside key / whitespace then colon after closing quote / unclosed stops conservatively.
    #[test]
    fn params_dict_key_edge_arms() {
        // key "a\"b" contains escaped quotes: the token skips escapes char by char then collects the key whole.
        let found = run("self.addSpaceGeometryMapping({\"a\\\"b\": 1})\n");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].key.as_deref(), Some("\"a\\\"b\""));
        // whitespace between closing quote and colon: still judged as a key position after skipping.
        let found = run("self.addSpaceGeometryMapping({ \"a\" : 1})\n");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].key.as_deref(), Some("\"a\""));
        // unclosed quote body: directly assert the conservative-stop contract on top_level_quoted_keys
        //(under the compute pipeline the dict closing brace gets swallowed by the unclosed string; this arm is reachable only on the bare call face).
        let body: Vec<u16> = "\"unclosed".encode_utf16().collect();
        assert!(top_level_quoted_keys(&body).is_empty());
    }
}
