//! propertyDirection diagnostic lexical scan face (AUDIT-005 B2 lane batch 7, GEN-DEF-1e (4) direction
//! violations + 2026-11-10 shadow/cellData two streams): one RPC returns **three scan bundles**; TS drives its core with the same bundle
//! (shadow suppression/two-stream classification/def parsing/message rendering all stay in TS as the single source; both streams
//! -- the diagnostic stream and the hint stream -- are kept whole, not absorbed or deleted). The three scans align with TS verbatim:
//!   1) accesses = `\bself\.(\w+(?:\.\w+)*)` (same regex as propertyCodeLens; column taken via
//!      suffix arithmetic match.index+len-path_len, dodging indexOf same-shape substrings); run over the
//!      lexically masked text (maskPythonNonCode landed on the TS face in 4b7d7b9f — comments/strings
//!      blanked with same-length fill, line/column offsets unchanged, so commented-out or quoted
//!      `self.<prop>` mentions never enter the bundle);
//!   2) init assignment scan = out-of-block indent line scan for `def __init__` + `self.(\w+)\s*=(?!=)`
//!      plus `self.cellData[\"k\"]`/`.get(\"k\")` key extraction inside the RHS (raw text — the TS
//!      findInitAssignedSelfProperties face reads raw text too). All scans split lines by
//!      CRLF or LF; an isolated \r stays as is;
//!   3) cellData key access = `self.cellData[\"k\"]` (closing ] required)/`.get(\"k\")` (no
//!      closing ) required) — raw text as well (the key lives inside quotes the mask would blank out);
//!      column uses match[0].indexOf(key) first-occurrence semantics (existing convention, including a key name hitting
//!      the 'self.cellData' prefix as existing behavior).
//!
//! Returns the struct face {accesses,initNames,initSites,initCellDataKeys,cellDataAccesses}.

use serde::Deserialize;
use serde_json::{json, Value};

use crate::rpc::RpcRegistry;

pub fn register(reg: &mut RpcRegistry) {
    reg.register(
        "$/kode/lint/analyzePropertyDirection",
        analyze_property_direction,
    );
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct PropertyDirectionParams {
    /// source text (scan 1 masks comments/strings like TS; scans 2 and 3 run on raw text — key
    /// names live inside quotes the mask would blank out)
    text: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AccessItem {
    line: usize,
    character: usize,
    full_path: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct InitSiteItem {
    name: String,
    line: usize,
    character: usize,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CellDataKeyPair {
    name: String,
    key: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CellDataAccessItem {
    line: usize,
    character: usize,
    length: usize,
    access_end: usize,
    key: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PropertyDirectionScan {
    accesses: Vec<AccessItem>,
    init_names: Vec<String>,
    init_sites: Vec<InitSiteItem>,
    init_cell_data_keys: Vec<CellDataKeyPair>,
    cell_data_accesses: Vec<CellDataAccessItem>,
}

fn analyze_property_direction(params: Value) -> Result<Value, String> {
    let params: PropertyDirectionParams =
        serde_json::from_value(params).map_err(|err| err.to_string())?;
    let scan = scan_property_direction(&params.text);
    Ok(json!({ "scan": scan }))
}

/// TS token class `\w` = `[A-Za-z0-9_]` (digits may lead -- access path segments and assignment names are both `\w+`)
fn is_word(code: u16) -> bool {
    code == 0x5F
        || (0x30..=0x39).contains(&code)
        || (0x41..=0x5A).contains(&code)
        || (0x61..=0x7A).contains(&code)
}

/// the in-line regex `\s` full class (JS spec: tab/LF/VT/FF/CR/space + NBSP/U+1680/
/// U+2000..U+200A/U+2028/U+2029/U+202F/U+205F/U+3000/ZWNBSP; the narrow ASCII class
/// diverges from TS on NBSP/full-width indents; js-space is the cross-check convention)
fn is_regex_space(code: u16) -> bool {
    matches!(
        code,
        0x09 | 0x0A
            | 0x0B
            | 0x0C
            | 0x0D
            | 0x20
            | 0xA0
            | 0x1680
            | 0x2028
            | 0x2029
            | 0x202F
            | 0x205F
            | 0x3000
            | 0xFEFF
    ) || (0x2000..=0x200A).contains(&code)
}

/// line terminators (regex `.` does not match them: \r/U+2028/U+2029; \n is already split out of lines) --
/// key to the `(.*)$` tail-anchor semantics
fn is_line_terminator(code: u16) -> bool {
    matches!(code, 0x0D | 0x2028 | 0x2029)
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
            None => return true, // tokens exhausted = the prefix holds
        }
    }
    expected.next().is_none()
}

/// first-occurrence offset of the substring inside the matched segment (existing TS `match[0].indexOf(key)` convention)
fn first_occurrence(span: &[u16], needle: &[u16]) -> Option<usize> {
    if needle.is_empty() || needle.len() > span.len() {
        return None;
    }
    for start in 0..=(span.len() - needle.len()) {
        if &span[start..start + needle.len()] == needle {
            return Some(start);
        }
    }
    None
}

/// dual view of the line split (line numbers agree; the first single view stripped trailing \r too widely, caught by cross-checking):
/// stripped = TS `split(/\r?\n/)` (strips only the one \r adjacent to \n; the last line has no \n, its trailing \r
/// is kept -- with `get("hp"` and a lone trailing \r the TS key class `[^"')]+` includes \r); raw = TS
/// `split('\n')` (keeps everything). A lone in-line \r is kept in both views.
fn split_lines(text: &str) -> (Vec<Vec<u16>>, Vec<Vec<u16>>) {
    let all: Vec<u16> = text.encode_utf16().collect();
    let mut raw_lines: Vec<Vec<u16>> = Vec::new();
    let mut stripped_lines: Vec<Vec<u16>> = Vec::new();
    let mut current: Vec<u16> = Vec::new();
    for &code in &all {
        if code == 10 {
            let line = std::mem::take(&mut current);
            raw_lines.push(line.clone());
            let mut stripped = line;
            if stripped.last() == Some(&0x0D) {
                stripped.pop();
            }
            stripped_lines.push(stripped);
        } else {
            current.push(code);
        }
    }
    // last line (no trailing \n; the tail line of empty text) fully kept in both views
    raw_lines.push(current.clone());
    stripped_lines.push(current);
    (stripped_lines, raw_lines)
}

// ---- scan 1: self.<path> access (\bself\.(\w+(?:\.\w+)*)) ----------------------

/// Line split over the masked UTF-16 buffer with TS `split(/\r?\n/)` semantics:
/// split on `\n`, strip exactly one adjacent `\r`; a lone in-line `\r` and a
/// trailing `\r` on the final line stay (same as split_lines' stripped view).
fn split_masked_lines(masked: &[u16]) -> Vec<Vec<u16>> {
    let mut lines = Vec::new();
    let mut start = 0usize;
    for i in 0..masked.len() {
        if masked[i] == 0x0A {
            let mut end = i;
            if end > start && masked[end - 1] == 0x0D {
                end -= 1;
            }
            lines.push(masked[start..end].to_vec());
            start = i + 1;
        }
    }
    lines.push(masked[start..].to_vec());
    lines
}

/// greedy path never backtracks: each `(?:\.\w+)*` group expands only when a word token follows `.`; shrinking produces no
/// new candidate (likewise for greedy tokens inside a segment) -- judging group by group is equivalent.
/// Input runs through the lexical mask first (TS findPythonSelfPropertyAccesses does
/// maskPythonNonCode(text).split(/\r?\n/) since 4b7d7b9f): comments/strings become
/// same-length blanks, so line numbers and columns of real accesses are unchanged.
fn scan_self_accesses(text: &str) -> Vec<AccessItem> {
    let masked = crate::python_lexical_mask::mask_python_non_code(text);
    let lines = split_masked_lines(&masked);
    let mut items = Vec::new();
    for (line_idx, line) in lines.iter().enumerate() {
        let mut i = 0usize;
        while i < line.len() {
            let boundary = i == 0 || !is_word(line[i - 1]);
            if boundary && starts_with(line, i, "self") && line.get(i + 4) == Some(&0x2E) {
                // first segment \w+ (digits may lead)
                let path_start = i + 5;
                if let Some(&first) = line.get(path_start) {
                    if is_word(first) {
                        let mut j = path_start;
                        while j < line.len() && is_word(line[j]) {
                            j += 1;
                        }
                        // (?:\.\w+)*: a word token must immediately follow each '.'
                        let mut end = j;
                        while end + 1 < line.len() && line[end] == 0x2E && is_word(line[end + 1]) {
                            end += 1;
                            while end < line.len() && is_word(line[end]) {
                                end += 1;
                            }
                        }
                        let full_path =
                            String::from_utf16(&line[path_start..end]).unwrap_or_default();
                        // column = match.index + match.len - path.len (suffix arithmetic):
                        // match[0] = 'self.' + path → the column always equals path_start(i+5)
                        items.push(AccessItem {
                            line: line_idx,
                            character: path_start,
                            full_path,
                        });
                        i = end; // g regex lastIndex: skip past the whole segment
                        continue;
                    }
                }
            }
            i += 1;
        }
    }
    items
}

// ---- scan 2: self.<name> = assignments inside def __init__ + RHS cellData keys -------------

/// `self\.cellData\s*(?:\[\s*(["'])([^"'\]]+)\1|\.get\s*\(\s*(["'])([^"')]+)\3)`
/// first-hit key name (form 1 needs no closing ]; form 2 needs no closing ); miss → None.
fn cell_data_key_after(text: &[u16]) -> Option<String> {
    let mut i = 0usize;
    while i < text.len() {
        if starts_with(text, i, "self.cellData") {
            let mut j = i + "self.cellData".len();
            while j < text.len() && is_regex_space(text[j]) {
                j += 1;
            }
            match text.get(j) {
                // form 1: ['k'] (key ends at quote/]; must close with the same quote)
                Some(&0x5B) => {
                    let mut k = j + 1;
                    while k < text.len() && is_regex_space(text[k]) {
                        k += 1;
                    }
                    if let Some(&q @ (0x22 | 0x27)) = text.get(k) {
                        let key_start = k + 1;
                        let mut m = key_start;
                        while m < text.len() && text[m] != q && text[m] != 0x5D {
                            m += 1;
                        }
                        if m > key_start && text.get(m) == Some(&q) {
                            return Some(
                                String::from_utf16(&text[key_start..m]).unwrap_or_default(),
                            );
                        }
                    }
                }
                // form 2: .get('k') (key ends at quote/); must close with the same quote)
                Some(&0x2E) if starts_with(text, j, ".get") => {
                    let mut k = j + 4;
                    while k < text.len() && is_regex_space(text[k]) {
                        k += 1;
                    }
                    if text.get(k) == Some(&0x28) {
                        let mut m = k + 1;
                        while m < text.len() && is_regex_space(text[m]) {
                            m += 1;
                        }
                        if let Some(&q @ (0x22 | 0x27)) = text.get(m) {
                            let key_start = m + 1;
                            let mut n = key_start;
                            while n < text.len() && text[n] != q && text[n] != 0x29 {
                                n += 1;
                            }
                            if n > key_start && text.get(n) == Some(&q) {
                                return Some(
                                    String::from_utf16(&text[key_start..n]).unwrap_or_default(),
                                );
                            }
                        }
                    }
                }
                _ => {}
            }
            // no hit at this position: the 'self.cellData' substring has no left-boundary constraint; the g regex advances by whole matches
            // (on a failed match exec resumes from lastIndex+1); a conservative +1 here aligns
            i += 1;
            continue;
        }
        i += 1;
    }
    None
}

/// TS `^(\s*)def\s+__init__\s*\(` (def __init__( after line-leading whitespace; returns the indent)
fn init_def_indent(line: &[u16]) -> Option<usize> {
    let mut i = 0usize;
    while i < line.len() && is_regex_space(line[i]) {
        i += 1;
    }
    if !starts_with(line, i, "def") {
        return None;
    }
    let mut j = i + 3;
    let ws_start = j;
    while j < line.len() && is_regex_space(line[j]) {
        j += 1;
    }
    if j == ws_start {
        return None; // \s+ at least one whitespace
    }
    if !starts_with(line, j, "__init__") {
        return None;
    }
    let mut k = j + "__init__".len();
    while k < line.len() && is_regex_space(line[k]) {
        k += 1;
    }
    if line.get(k) == Some(&0x28) {
        Some(i)
    } else {
        None
    }
}

/// TS `^(\s*)self\.(\w+)\s*=(?!=)(.*)$` (returns (indent, name, token tail column, RHS slice start)).
/// tail-anchor semantics: a real divergence caught by crlf cross-checking -- JS `.` does not match line terminators; when the line end carries \r
/// `(.*)$` is unreachable and the **whole match fails** (not "RHS contains \r and keeps matching"); in the backtracking surface
/// shrinking prefix whitespace/\w+/\s* yields no new '=' candidate, so "a terminator after the first matchable '=' ⇒
/// None" is verbatim-equivalent. A lone in-line \r inside the `\s*` segment can still match (full \s class).
fn init_assign_of(line: &[u16]) -> Option<(usize, String, usize, usize)> {
    let mut i = 0usize;
    while i < line.len() && is_regex_space(line[i]) {
        i += 1;
    }
    if !starts_with(line, i, "self.") {
        return None;
    }
    let name_start = i + 5;
    let mut j = name_start;
    while j < line.len() && is_word(line[j]) {
        j += 1;
    }
    if j == name_start {
        return None; // \w+ at least one token
    }
    let mut k = j;
    while k < line.len() && is_regex_space(line[k]) {
        k += 1;
    }
    if line.get(k) != Some(&0x3D) || line.get(k + 1) == Some(&0x3D) {
        return None; // '=' followed by a non-'=' (== / += / <= all miss)
    }
    if line[k + 1..].iter().any(|&code| is_line_terminator(code)) {
        return None; // `(.*)$`: the RHS segment contains a line terminator → the TS whole match fails
    }
    let name = String::from_utf16(&line[name_start..j]).unwrap_or_default();
    // TS character = ws + 5 + name.len → always the name end j (UTF-16 code units)
    Some((i, name, j, k + 1))
}

/// def __init__ out-of-block scan (TS `split(/\r?\n/)` convention: strips the \r of CRLF, keeps a lone \r;
/// blank lines (trim to all whitespace, JS full class) are skipped without exiting; an indent fallback exits the block; `==`/augmented/annotated
/// do not count). Returns (names, sites, cellKeys).
fn scan_init_assignments(text: &str) -> (Vec<String>, Vec<InitSiteItem>, Vec<CellDataKeyPair>) {
    let mut names = Vec::new();
    let mut sites = Vec::new();
    let mut cell_keys = Vec::new();
    let mut init_indent: Option<usize> = None;
    for (line_idx, line) in split_lines(text).0.iter().enumerate() {
        if let Some(indent) = init_def_indent(line) {
            init_indent = Some(indent);
            continue;
        }
        let Some(block_indent) = init_indent else {
            continue;
        };
        // pure-whitespace lines (including those carrying \r) are skipped; an indent fallback exits the block (that line itself is not scanned)
        let is_blank = line.iter().all(|&code| is_regex_space(code));
        let indent = line
            .iter()
            .take_while(|&&code| is_regex_space(code))
            .count();
        if is_blank {
            continue;
        }
        if indent <= block_indent {
            init_indent = None;
            continue;
        }
        if let Some((_, name, token_end, rhs_start)) = init_assign_of(line) {
            if !names.contains(&name) {
                names.push(name.clone());
            }
            sites.push(InitSiteItem {
                name: name.clone(),
                line: line_idx,
                character: token_end,
            });
            if let Some(key) = cell_data_key_after(&line[rhs_start..]) {
                cell_keys.push(CellDataKeyPair { name, key });
            }
        }
    }
    (names, sites, cell_keys)
}

// ---- scan 3: self.cellData["k"] / self.cellData.get("k") access ---------------

const CELL_DATA_HEAD: &str = "self.cellData";

/// form 1: `\[\s*(["'])([^"'\]]+)\1\s*\]` (closing ] required); returns (key start, key end, expression end)
fn bracket_key_at(text: &[u16], mut j: usize) -> Option<(usize, usize, usize)> {
    while j < text.len() && is_regex_space(text[j]) {
        j += 1;
    }
    let q = *text.get(j)?;
    if q != 0x22 && q != 0x27 {
        return None;
    }
    let key_start = j + 1;
    let mut m = key_start;
    while m < text.len() && text[m] != q && text[m] != 0x5D {
        m += 1;
    }
    if m == key_start || text.get(m) != Some(&q) {
        return None;
    }
    let mut e = m + 1;
    while e < text.len() && is_regex_space(text[e]) {
        e += 1;
    }
    if text.get(e) != Some(&0x5D) {
        return None; // form 1 requires the closing ]
    }
    Some((key_start, m, e + 1))
}

/// form 2: `\.get\s*\(\s*(["'])([^"')]+)\3` (closing ) not required); returns (key start, key end, expression end)
fn get_call_key_at(text: &[u16], mut j: usize) -> Option<(usize, usize, usize)> {
    if !starts_with(text, j, ".get") {
        return None;
    }
    j += 4;
    while j < text.len() && is_regex_space(text[j]) {
        j += 1;
    }
    if text.get(j) != Some(&0x28) {
        return None;
    }
    let mut m = j + 1;
    while m < text.len() && is_regex_space(text[m]) {
        m += 1;
    }
    let q = *text.get(m)?;
    if q != 0x22 && q != 0x27 {
        return None;
    }
    let key_start = m + 1;
    let mut n = key_start;
    while n < text.len() && text[n] != q && text[n] != 0x29 {
        n += 1;
    }
    if n == key_start || text.get(n) != Some(&q) {
        return None;
    }
    Some((key_start, n, n + 1))
}

/// whole-text cellData key access scan (TS `split(/\r?\n/)` convention; column uses indexOf first-occurrence semantics).
fn scan_cell_data_accesses(text: &str) -> Vec<CellDataAccessItem> {
    let mut items = Vec::new();
    let head: Vec<u16> = CELL_DATA_HEAD.encode_utf16().collect();
    for (line_idx, line) in split_lines(text).0.iter().enumerate() {
        let mut i = 0usize;
        while i < line.len() {
            if line[i..].len() >= head.len() && line[i..i + head.len()] == head[..] {
                let mut j = i + head.len();
                while j < line.len() && is_regex_space(line[j]) {
                    j += 1;
                }
                let matched = match line.get(j) {
                    // j points at '['; form 1 skips further whitespace from there to find the opening quote
                    Some(&0x5B) => bracket_key_at(line, j + 1),
                    Some(&0x2E) => get_call_key_at(line, j),
                    _ => None,
                };
                if let Some((key_start, key_end, expr_end)) = matched {
                    let key = String::from_utf16(&line[key_start..key_end]).unwrap_or_default();
                    let key_u16: Vec<u16> = key.encode_utf16().collect();
                    let span = &line[i..expr_end];
                    let offset = first_occurrence(span, &key_u16).unwrap_or(0);
                    items.push(CellDataAccessItem {
                        line: line_idx,
                        character: i + offset,
                        length: key_end - key_start,
                        access_end: expr_end,
                        key,
                    });
                    i = expr_end; // g regex lastIndex: skip past the whole match
                    continue;
                }
            }
            i += 1;
        }
    }
    items
}

fn scan_property_direction(text: &str) -> PropertyDirectionScan {
    let accesses = scan_self_accesses(text);
    let (init_names, init_sites, init_cell_data_keys) = scan_init_assignments(text);
    let cell_data_accesses = scan_cell_data_accesses(text);
    PropertyDirectionScan {
        accesses,
        init_names,
        init_sites,
        init_cell_data_keys,
        cell_data_accesses,
    }
}

// ---- unit tests ---------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accesses_basic_path_and_column() {
        let items = scan_self_accesses("  self.hp.max\n");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].full_path, "hp.max");
        assert_eq!(items[0].character, 7);
        assert_eq!(items[0].line, 0);
    }

    #[test]
    fn accesses_single_segment_suffix_arithmetic() {
        let items = scan_self_accesses("self.hp\n");
        assert_eq!(items[0].full_path, "hp");
        assert_eq!(items[0].character, 5);
    }

    #[test]
    fn accesses_digits_start_segment_matches() {
        // \w+ may start with a digit (same convention as TS; differs from the [A-Za-z_]-leading class)
        let items = scan_self_accesses("self.9x.y\n");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].full_path, "9x.y");
    }

    #[test]
    fn accesses_word_boundary_and_double_dot() {
        assert!(scan_self_accesses("myself.a.b\n").is_empty());
        assert!(scan_self_accesses("_self.a.b\n").is_empty());
        // self..a: empty first segment, the whole position fails
        assert!(scan_self_accesses("self..a.b\n").is_empty());
    }

    #[test]
    fn accesses_mask_comments_and_strings() {
        // TS 4b7d7b9f: the accesses face scans masked text — a commented-out or
        // quoted `self.<prop>` mention never enters the bundle; real code on the
        // same line keeps its exact line/column (mask is same-length).
        let items = scan_self_accesses(
            "# self.commentedOut()\nreturn \"self.quotedOut()\"  # self.trailing()\nself.real()\n",
        );
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].full_path, "real");
        assert_eq!(items[0].line, 2);
        assert_eq!(items[0].character, 5);
        // blank-masked mentions inside strings do not break the real access's column
        let inline = scan_self_accesses("x = \"self.fake\"; self.hp\n");
        assert_eq!(inline.len(), 1);
        assert_eq!(inline[0].full_path, "hp");
        assert_eq!(inline[0].character, 22);
    }

    #[test]
    fn init_assignment_basic_with_cell_key() {
        let text = "class A:\n    def __init__(self):\n        self.spaceUType = self.cellData[\"spaceUType\"]\n        self.plain = 1\n";
        let (names, sites, keys) = scan_init_assignments(text);
        assert_eq!(names, vec!["spaceUType", "plain"]);
        assert_eq!(sites[0].line, 2);
        // character = indent 8 + 'self.'(5) + spaceUType(10) = 23 (name end)
        assert_eq!(sites[0].character, 23);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].name, "spaceUType");
        assert_eq!(keys[0].key, "spaceUType");
    }

    #[test]
    fn init_assignment_excludes_compare_and_augmented() {
        let text = "class A:\n    def __init__(self):\n        self.a == 1\n        self.b += 1\n        self.c: int = 0\n        self.d = 1\n";
        let (names, _, _) = scan_init_assignments(text);
        assert_eq!(names, vec!["d"]);
    }

    #[test]
    fn init_assignment_crlf_preserves_cell_data_copy() {
        let text =
            "class A:\r\n    def __init__(self):\r\n        self.hp = self.cellData[\"hp\"]\r\n";
        let (names, sites, keys) = scan_init_assignments(text);
        assert_eq!(names, vec!["hp"]);
        assert_eq!(sites[0].line, 2);
        assert_eq!(sites[0].character, 15);
        assert_eq!(keys[0].key, "hp");
    }

    #[test]
    fn init_assignment_matches_full_js_space_indent() {
        // `\s` full class: NBSP/full-width space counts as indent whitespace (the line-level narrow ASCII class misses it)
        let text = "class A:\n\u{00a0}def __init__(self):\n\u{3000}\u{3000}self.hp = 1\n";
        let (names, sites, _) = scan_init_assignments(text);
        assert_eq!(names, vec!["hp"]);
        // character = indent 2 code units + 'self.'(5) + hp(2) = 9
        assert_eq!(sites[0].character, 9);
    }

    #[test]
    fn final_line_without_newline_keeps_trailing_cr() {
        // split(/\r?\n/) strips only the one \r adjacent to \n; the last line has no \n so nothing is stripped (verbatim equal to TS splitting
        // there; with a lone trailing \r all three regex match faces stop at quote/]/), kept as the faithful implementation face)
        let (stripped, raw) = split_lines("x\r\ny\r");
        assert_eq!(raw[0].last(), Some(&0x0D));
        assert_ne!(stripped[0].last(), Some(&0x0D)); // \r\n pair stripped
        assert_eq!(raw[1].last(), Some(&0x0D));
        assert_eq!(stripped[1].last(), Some(&0x0D)); // last line not stripped
                                                     // no closing quote + trailing \r: the key class [^"')]+ swallows \r but the quote close fails, same verdict as TS backtracking
                                                     // (empty face)
        assert!(scan_cell_data_accesses("self.cellData.get(\"hp\r").is_empty());
        // with a closing quote: the match stops at the quote and the trailing \r stays outside it (both sides have the key hp)
        let items = scan_cell_data_accesses("self.cellData.get(\"hp\"\r");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, "hp");
    }

    #[test]
    fn init_block_exits_on_dedent_and_reenters_next_class() {
        let text = "class A:\n    def __init__(self):\n        self.a = 1\n\n    def other(self):\n        self.b = 2\nclass B:\n    def __init__(self):\n        self.c = 3\n";
        let (names, sites, _) = scan_init_assignments(text);
        // a (inside __init__) and c (class-B __init__) are in; b (other method, after leaving the block) is not
        assert_eq!(names, vec!["a", "c"]);
        assert_eq!(sites.len(), 2);
    }

    #[test]
    fn init_rhs_get_form_key() {
        let text = "class A:\n    def __init__(self):\n        self.x = self.cellData.get('k')\n";
        let (_, _, keys) = scan_init_assignments(text);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].key, "k");
    }

    #[test]
    fn init_rhs_non_cell_data_no_key() {
        let text = "class A:\n    def __init__(self):\n        self.x = foo()\n";
        let (_, _, keys) = scan_init_assignments(text);
        assert!(keys.is_empty());
    }

    #[test]
    fn cell_data_access_bracket_form() {
        let items = scan_cell_data_accesses("v = self.cellData[\"hp\"]\n");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, "hp");
        // indexOf first-occurrence semantics: inside 'self.cellData["hp"]' indexOf('hp') = 15 → 4+15
        assert_eq!(items[0].character, 19);
        assert_eq!(items[0].length, 2);
        assert_eq!(items[0].access_end, 23);
    }

    #[test]
    fn cell_data_access_get_form_no_close_paren_required() {
        let items = scan_cell_data_accesses("v = self.cellData.get('hp')\n");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, "hp");
        // the shape without a closing ) also hits (TS form 2 has no closing-paren requirement)
        assert_eq!(
            scan_cell_data_accesses("v = self.cellData.get('hp'\n").len(),
            1
        );
        // form 1 without a closing ] does not hit (form 1 requires ])
        assert!(scan_cell_data_accesses("v = self.cellData[\"hp\"\n").is_empty());
    }

    #[test]
    fn cell_data_access_keyname_indexof_quirk() {
        // the key name hits the 'self.cellData' prefix: indexOf('cellData') = 5 (existing convention)
        // → character = match start 4 + 5 = 9
        let items = scan_cell_data_accesses("x = self.cellData[\"cellData\"]\n");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].character, 9);
    }

    #[test]
    fn cell_data_access_unterminated_bracket_form_fails() {
        // the key segment after [ hits EOF with no closing quote → miss; form 1 missing ] misses (see the test above)
        assert!(scan_cell_data_accesses("x = self.cellData[hp]\n").is_empty());
    }

    #[test]
    fn scan_bundle_integration() {
        let scan = scan_property_direction(
            "class A:\n    def __init__(self):\n        self.k = self.cellData[\"hp\"]\n    def m(self):\n        self.k.pos.x\n        v = self.cellData.get(\"k\")\n"
        );
        // 4 spots: k (assignment LHS) + cellData (L2) + k.pos.x (L4) + cellData.get (L5,
        // the greedy path swallows up to cellData.get)
        assert_eq!(scan.accesses.len(), 4);
        assert_eq!(scan.init_names, vec!["k"]);
        assert_eq!(scan.init_cell_data_keys.len(), 1);
        assert_eq!(scan.cell_data_accesses.len(), 2);
    }

    #[test]
    fn encoded_shape_is_camel_case() {
        let scan = scan_property_direction("self.hp\n");
        let encoded = serde_json::to_value(&scan).unwrap();
        assert_eq!(encoded["accesses"][0]["fullPath"], json!("hp"));
        let scan2 = scan_property_direction("x = self.cellData[\"k\"]\n");
        let encoded2 = serde_json::to_value(&scan2).unwrap();
        // 'self.cellData["k"]' is 18 long, match start 4 → accessEnd = 22
        assert_eq!(encoded2["cellDataAccesses"][0]["accessEnd"], json!(22));
    }

    // ---- entry/low-level shape faces (COV batch supplement) ---------------------------

    /// RPC entry direct call: well-formed parameter round-trip + null params honestly Err.
    #[test]
    fn rpc_entry_round_trip_and_bad_shape_is_error() {
        let v = analyze_property_direction(json!({ "text": "self.hp\n" })).unwrap();
        assert_eq!(v["scan"]["accesses"][0]["fullPath"], json!("hp"));
        assert!(analyze_property_direction(json!(null)).is_err());
    }

    /// first_occurrence helper boundary faces: needle longer than haystack/no hit/hit offset (the online path always hits,
    /// direct calls pin the edges).
    #[test]
    fn first_occurrence_helper_edges() {
        let s = |t: &str| t.encode_utf16().collect::<Vec<u16>>();
        assert_eq!(first_occurrence(&s("ab"), &s("abc")), None);
        assert_eq!(first_occurrence(&s("abc"), &s("z")), None);
        assert_eq!(first_occurrence(&s("abc"), &s("bc")), Some(1));
    }

    /// access scan boundary faces: bare self. at end of line / non-token after self. / multi-line line numbers.
    #[test]
    fn access_scan_edge_faces() {
        assert!(scan_self_accesses("self.").is_empty());
        assert!(scan_self_accesses("self. hp").is_empty());
        let items = scan_self_accesses("self.a\nx.self.b.c\n");
        assert_eq!(items.len(), 2);
        assert_eq!(items[1].line, 1);
        assert_eq!(items[1].full_path, "b.c");
        assert_eq!(items[1].character, 7);
    }

    /// RHS cellData key, both forms with whitespace (full-class whitespace skipped after the head/after [/after get/after () and
    /// rejection faces (non-quote/not .get; after the guard fails, advance and hit again).
    #[test]
    fn rhs_cell_key_spaced_forms_and_reject_faces() {
        let s = |t: &str| t.encode_utf16().collect::<Vec<u16>>();
        assert_eq!(
            cell_data_key_after(&s("self.cellData [ \"k\"")),
            Some("k".to_string())
        );
        assert_eq!(
            cell_data_key_after(&s("self.cellData .get ( 'k'")),
            Some("k".to_string())
        );
        assert_eq!(cell_data_key_after(&s("self.cellData [x")), None);
        assert_eq!(cell_data_key_after(&s("self.cellData [")), None);
        assert_eq!(cell_data_key_after(&s("self.cellData.get (1)")), None);
        assert_eq!(cell_data_key_after(&s("self.cellData.get (")), None);
        assert_eq!(cell_data_key_after(&s("self.cellData.get")), None);
        // quote opened but the key never closes (EOF): both forms honestly return None
        assert_eq!(cell_data_key_after(&s("self.cellData[\"k")), None);
        assert_eq!(cell_data_key_after(&s("self.cellData.get('k")), None);
        assert_eq!(cell_data_key_after(&s("self.cellData + 1")), None);
        assert_eq!(
            cell_data_key_after(&s("self.cellData.z self.cellData[\"k\"]")),
            Some("k".to_string())
        );
    }

    /// init header judgment rejection faces and whitespace shapes: no whitespace after def/not closed by (/still holds with indent and whitespace.
    #[test]
    fn init_def_indent_reject_and_spaced_faces() {
        let s = |t: &str| t.encode_utf16().collect::<Vec<u16>>();
        assert_eq!(init_def_indent(&s("def__init__(self):")), None);
        assert_eq!(init_def_indent(&s("def __init__ [")), None);
        assert_eq!(init_def_indent(&s("  def __init__ (self):")), Some(2));
        assert_eq!(init_def_indent(&s("def other(self):")), None);
    }

    /// assignment-line rejection faces: not starting with self./empty name/augmented assignment.
    #[test]
    fn init_assign_reject_faces() {
        let s = |t: &str| t.encode_utf16().collect::<Vec<u16>>();
        assert_eq!(init_assign_of(&s("x = 1")), None);
        assert_eq!(init_assign_of(&s("self. = 1")), None);
        assert_eq!(init_assign_of(&s("self.a += 1")), None);
    }

    /// scan 3 both forms with whitespace plus rejection faces: quote not closed / not .get / non-( after .get /
    /// non-quote after ( / neither [ nor . after the head.
    #[test]
    fn scan3_spaced_forms_and_reject_faces() {
        let items = scan_cell_data_accesses("x = self.cellData[ \"k\" ]\n");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, "k");
        let items = scan_cell_data_accesses("x = self.cellData [\"k\"]\n");
        assert_eq!(items.len(), 1);
        let items = scan_cell_data_accesses("x = self.cellData .get ( 'k'\n");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, "k");
        assert!(scan_cell_data_accesses("x = self.cellData[\"abc\n").is_empty());
        assert!(scan_cell_data_accesses("x = self.cellData.x\n").is_empty());
        assert!(scan_cell_data_accesses("x = self.cellData.getx\n").is_empty());
        assert!(scan_cell_data_accesses("x = self.cellData.get(1)\n").is_empty());
        assert!(scan_cell_data_accesses("x = self.cellData;\n").is_empty());
    }
}
