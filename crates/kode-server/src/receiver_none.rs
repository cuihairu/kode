//! receiver-none diagnostics adoption (AUDIT-005 B2 lane batch 3): `$/kode/lint/analyzeReceiverNone`.
//!
//! TS source = src/backend/receiverNoneDiagnostics.ts, faithful semantics-by-semantics port (parity discipline):
//!   - all scanning runs on the UTF-16 code-unit plane (`Vec<u16>`, encode_utf16) — TS's
//!     `match.index`/`slice` are UTF-16 code-unit sequences; a non-ASCII line's byte plane would drift;
//!   - mask = crate::python_lexical_mask::mask_python_non_code (same-source semantics as TS,
//!     length- and line-preserving, column offsets unchanged); line split = `\r?\n` (strip at most one `\r` before `\n`);
//!   - regexes fully hand-expanded: `\b` left boundary = previous code unit non-word or start of text; word unit =
//!     `[A-Za-z0-9_]`; lookahead/lookbehind expanded by hand; top-level and/or splits follow the
//!     `\s+and\s` shape judged position by position (paren depth 0);
//!   - method spans (class/def line numbers) are supplied by the TS parsing face (parsePythonFile is the shared upstream,
//!     same caliber as roleMisuse's face) — this module does not re-parse, it only does text analysis;
//!   - messages never leave Rust: only the structural face is returned (code/line/character/length/kind + receiver/
//!     methodName), l10n rendering and engine evidence stay in TS (kind discriminates the message; a segment-mismatched
//!     declared is recomputed TS-side from the same mapping snapshot; malformed/contradictory semantics void the whole face).
//!
//! Input `{text, methods:[{startLine,endLine,defLines:[…]}],
//! declarations:{methodName:[section,…]}}`; output `{items:[...]}`.
//! kind ∈ receiverNone|sectionMismatch (receiverNone uses code
//! kbengine.receiverNone / sectionMismatch uses kbengine.sectionMismatch).

use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::python_lexical_mask::{is_word, mask_python_non_code};
use crate::rpc::RpcRegistry;

pub const CODE_RECEIVER_NONE: &str = "kbengine.receiverNone";
pub const CODE_SECTION_MISMATCH: &str = "kbengine.sectionMismatch";

/// TS ENGINE_VALIDATOR_NAMES: engine validator list ( USER-LINT-01 ). Later engine-side
/// validator additions just append qualified names here; do not scatter hardcodes.
const ENGINE_VALIDATOR_NAMES: [&str; 1] = ["kbe.isValid"];

/// TS PYTHON_RECEIVER_SECTIONS: receiver -> .def section.
const SECTIONS: [(&str, &str); 3] = [
    ("cell", "CellMethods"),
    ("base", "BaseMethods"),
    ("client", "ClientMethods"),
];

/// Per-face semantic gate (deep-review-3; same origin as the refs.rs bind_self_role nine-face attribute
/// table: baseapp has .cell/.client (entity.cpp:750/:800), cellapp has .base/.client (:391/:573),
/// client has .base/.cell (client_lib/entity.cpp:104/:115); missing the attribute on the same face =
/// an AttributeError reference). Face unknown (None) -> always false, keeps the old caliber.
fn receiver_not_on_face(caller_face: Option<&str>, receiver: &str) -> bool {
    match caller_face {
        Some("base") => receiver != "cell" && receiver != "client",
        Some("cell") => receiver != "base" && receiver != "client",
        Some("client") => receiver != "base" && receiver != "cell",
        _ => false,
    }
}

pub fn register(reg: &mut RpcRegistry) {
    reg.register("$/kode/lint/analyzeReceiverNone", analyze_receiver_none);
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ReceiverNoneParams {
    text: String,
    /// TS parsePythonFile -> class method spans (def line numbers, Map deduped by name then passed through
    /// as-is; span derivation (sorting/boundaries) happens in this module, same semantics as TS buildMethodSpans)
    #[serde(default)]
    methods: Vec<ClassMethodsInput>,
    /// mapping.methods projection (the section-mismatch face; empty table = no mapping, zero section-mismatch output)
    #[serde(default)]
    declarations: HashMap<String, Vec<String>>,
    /// Caller face (deep-review-3 per-face semantic gate; TS pythonScriptDomain directory-domain conversion).
    /// Some and the face lacks that role attribute (nine-face table base.base/cell.cell/client.client,
    /// same origin as refs.rs bind_self_role) -> the reference is an AttributeError, filtered the moment the
    /// face is found (neither receiverNone nor section mismatch judge it); None = face unknown, keeps the old caliber.
    #[serde(default)]
    caller_face: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ClassMethodsInput {
    start_line: usize,
    end_line: usize,
    #[serde(default)]
    def_lines: Vec<usize>,
}

/// One structural-face product (message rendering and engine evidence live in TS)
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ReceiverNoneItem {
    code: &'static str,
    line: usize,
    character: usize,
    length: usize,
    kind: &'static str,
    receiver: &'static str,
    method_name: String,
}

fn analyze_receiver_none(params: Value) -> Result<Value, String> {
    let params: ReceiverNoneParams =
        serde_json::from_value(params).map_err(|err| format!("invalid params: {err}"))?;
    let items = compute_receiver_none_items(&params);
    Ok(json!({ "items": items }))
}

// ---- UTF-16 code-unit plane utilities -------------------------------------------------------

/// TS `\s`: common Unicode whitespace (same table as space_nav.rs).
fn is_js_space(code: u16) -> bool {
    matches!(
        code,
        0x09 | 0x0A | 0x0B | 0x0C | 0x0D | 0x20 | 0xA0 | 0x1680 | 0x2000
            ..=0x200A | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000
    )
}

/// TS `\b` word unit: JS `\w` = [A-Za-z0-9_] (ASCII).
fn is_name_start(code: u16) -> bool {
    matches!(code, 0x41..=0x5A | 0x61..=0x7A | 0x5F)
}

fn starts_with(text: &[u16], at: usize, word: &str) -> bool {
    let bytes: Vec<u16> = word.encode_utf16().collect();
    at + bytes.len() <= text.len() && text[at..].starts_with(&bytes)
}

fn eq_u16(text: &[u16], word: &str) -> bool {
    text == word.encode_utf16().collect::<Vec<u16>>().as_slice()
}

/// TS `String.prototype.trim` (common whitespace face; same table as is_js_space).
fn trim_u16(text: &[u16]) -> &[u16] {
    let mut start = 0usize;
    let mut end = text.len();
    while start < end && is_js_space(text[start]) {
        start += 1;
    }
    while end > start && is_js_space(text[end - 1]) {
        end -= 1;
    }
    &text[start..end]
}

fn is_all_space(text: &[u16]) -> bool {
    text.iter().all(|&code| is_js_space(code))
}

/// TS `text.split(/\r?\n/)`: strip at most one `\r` before each `\n` (a lone \r stays inside the line).
fn split_lines(text: &[u16]) -> Vec<&[u16]> {
    text.split(|&code| code == b'\n' as u16)
        .map(|line| line.strip_suffix(&[b'\r' as u16]).unwrap_or(line))
        .collect()
}

/// TS indentOf: leading whitespace length (each \t counts 4, same value as `replace(/\t/g, '    ')`).
fn indent_of(line: &[u16]) -> usize {
    let mut indent = 0usize;
    for &code in line {
        if code == b' ' as u16 {
            indent += 1;
        } else if code == b'\t' as u16 {
            indent += 4;
        } else {
            break;
        }
    }
    indent
}

/// TS COMMENT_ONLY `/^\s*(#.*)?$/`: all whitespace, or a single `#` after leading whitespace (masked lines'
/// comments are already blanked, the `#` branch normally never fires; kept for semantic alignment).
fn comment_only(line: &[u16]) -> bool {
    let mut i = 0usize;
    while i < line.len() && is_js_space(line[i]) {
        i += 1;
    }
    i == line.len() || line[i] == b'#' as u16
}

/// TS NESTED_SCOPE_HEADER `/^\s*(?:async\s+)?def\s|^\s*class\s`。
fn nested_scope_header(line: &[u16]) -> bool {
    let mut i = 0usize;
    while i < line.len() && is_js_space(line[i]) {
        i += 1;
    }
    let rest = &line[i..];
    if starts_with(rest, 0, "class") && rest.len() > 5 && is_js_space(rest[5]) {
        return true;
    }
    let body = if starts_with(rest, 0, "async") {
        let mut j = 5usize;
        let ws_start = j;
        while j < rest.len() && is_js_space(rest[j]) {
            j += 1;
        }
        if j == ws_start {
            return false; // `async\s+` requires at least one whitespace
        }
        &rest[j..]
    } else {
        rest
    };
    starts_with(body, 0, "def") && body.len() > 3 && is_js_space(body[3])
}

/// TS RECEIVER_ALIAS_ASSIGN
/// `/^([ \t]*)([A-Za-z_]\w*)\s*=\s*self\.(cell|base|client)(.*)$/`:
/// Returns Some((name, receiver, whether the tail is pure whitespace)).
fn receiver_alias_assign(line: &[u16]) -> Option<(Vec<u16>, &'static str, bool)> {
    let mut i = 0usize;
    while i < line.len() && (line[i] == b' ' as u16 || line[i] == b'\t' as u16) {
        i += 1;
    }
    if i >= line.len() || !is_name_start(line[i]) {
        return None;
    }
    let name_start = i;
    while i < line.len() && is_word(line[i]) {
        i += 1;
    }
    let name = line[name_start..i].to_vec();
    while i < line.len() && is_js_space(line[i]) {
        i += 1;
    }
    if i >= line.len() || line[i] != b'=' as u16 {
        return None;
    }
    i += 1;
    while i < line.len() && is_js_space(line[i]) {
        i += 1;
    }
    if !starts_with(line, i, "self.") {
        return None;
    }
    i += "self.".len();
    let mut role: Option<&'static str> = None;
    for (candidate, _) in SECTIONS {
        if starts_with(line, i, candidate) {
            role = Some(candidate);
            break;
        }
    }
    let role = role?;
    let rest = &line[i + role.len()..];
    Some((name, role, is_all_space(rest)))
}

/// TS rebindPattern(target):
/// `\bTARGET\s*(?:(?:\*\*|//|>>|<<|[-+*/%&|^])?=(?!=)|:=)`。
fn rebind_match(line: &[u16], subject: &[u16]) -> bool {
    for at in find_word_occurrences(line, subject) {
        let mut j = at + subject.len();
        while j < line.len() && is_js_space(line[j]) {
            j += 1;
        }
        // `:=` branch
        if j + 1 < line.len() && line[j] == b':' as u16 && line[j + 1] == b'=' as u16 {
            return true;
        }
        // optional two-char operators (** // >> <<) then optional one-char ([-+*/%&|^]), then `=(?!=)`
        let mut k = j;
        for op in ["**", "//", ">>", "<<"] {
            if starts_with(line, k, op) {
                k += 2;
                break;
            }
        }
        if k < line.len()
            && matches!(
                line[k],
                0x2D | 0x2B | 0x2A | 0x2F | 0x25 | 0x26 | 0x7C | 0x5E
            )
        {
            k += 1;
        }
        if k < line.len()
            && line[k] == b'=' as u16
            && (k + 1 >= line.len() || line[k + 1] != b'=' as u16)
        {
            return true;
        }
    }
    false
}

/// TS nameRebindExtras(name):`\b(?:for|del|as)\s+NAME\b`。
fn name_rebind_extras(line: &[u16], name: &[u16]) -> bool {
    for keyword in ["for", "del", "as"] {
        for at in find_word_occurrences(
            line,
            keyword.encode_utf16().collect::<Vec<u16>>().as_slice(),
        ) {
            let mut j = at + keyword.len();
            let ws_start = j;
            while j < line.len() && is_js_space(line[j]) {
                j += 1;
            }
            if j == ws_start {
                continue; // `\s+` requires at least one whitespace
            }
            if j + name.len() <= line.len()
                && line[j..].starts_with(name)
                && (j + name.len() >= line.len() || !is_word(line[j + name.len()]))
            {
                return true;
            }
        }
    }
    false
}

/// Literal occurrence positions of the subject under the word-unit left boundary (`\b`) constraint: previous code unit non-word or start of text.
fn find_word_occurrences(line: &[u16], subject: &[u16]) -> Vec<usize> {
    let mut out = Vec::new();
    if subject.is_empty() {
        return out;
    }
    for at in 0..line.len() {
        if at > 0 && is_word(line[at - 1]) {
            continue;
        }
        if line[at..].starts_with(subject) {
            out.push(at);
        }
    }
    out
}

/// All hits of TS ALIAS_ATTR_USE `\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)`:
/// returns [(name start column, name, attr start column, attr)] (left to right within the line).
fn alias_attr_uses(line: &[u16]) -> Vec<(usize, Vec<u16>, usize, Vec<u16>)> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < line.len() {
        if (i == 0 || !is_word(line[i - 1])) && is_name_start(line[i]) {
            let name_start = i;
            let mut end = i;
            while end < line.len() && is_word(line[end]) {
                end += 1;
            }
            if end < line.len()
                && line[end] == b'.' as u16
                && end + 1 < line.len()
                && is_name_start(line[end + 1])
            {
                let attr_start = end + 1;
                let mut attr_end = attr_start;
                while attr_end < line.len() && is_word(line[attr_end]) {
                    attr_end += 1;
                }
                out.push((
                    name_start,
                    line[name_start..end].to_vec(),
                    attr_start,
                    line[attr_start..attr_end].to_vec(),
                ));
                i = attr_end; // lastIndex = match end
                continue;
            }
        }
        i += 1;
    }
    out
}

// ---- if-header condition extraction and boolean-semantic triage (IDE-LINT-002) -------------------------------

/// TS extractIfHeader: scan from after `if` to the first `:` at paren depth 0.
/// Returns (condition slice (already trimmed), block body start column).
fn extract_if_header(line: &[u16]) -> Option<(Vec<u16>, usize)> {
    let mut i = 0usize;
    while i < line.len() && is_js_space(line[i]) {
        i += 1;
    }
    if !starts_with(line, i, "if") {
        return None;
    }
    i += 2;
    let ws_start = i;
    while i < line.len() && is_js_space(line[i]) {
        i += 1;
    }
    if i == ws_start {
        return None; // `if\s+` requires at least one whitespace
    }
    let mut depth = 0i32;
    while i < line.len() {
        let ch = line[i];
        if ch == b'(' as u16 || ch == b'[' as u16 || ch == b'{' as u16 {
            depth += 1;
        } else if ch == b')' as u16 || ch == b']' as u16 || ch == b'}' as u16 {
            depth = depth.saturating_sub(1);
        } else if ch == b':' as u16 && depth == 0 {
            return Some((trim_u16(&line[ws_start..i]).to_vec(), i + 1));
        }
        i += 1;
    }
    None
}

/// TS stripOuterParens: strip the outermost paired parentheses (returns as-is when the outer pair does not span everything).
fn strip_outer_parens(expr: &[u16]) -> Vec<u16> {
    let mut current = trim_u16(expr).to_vec();
    loop {
        if current.len() >= 2
            && current[0] == b'(' as u16
            && current[current.len() - 1] == b')' as u16
        {
            let mut depth = 0i32;
            let mut wraps = true;
            for (i, &ch) in current.iter().enumerate() {
                if ch == b'(' as u16 {
                    depth += 1;
                } else if ch == b')' as u16 {
                    depth -= 1;
                    if depth == 0 && i < current.len() - 1 {
                        wraps = false;
                        break;
                    }
                }
            }
            if !wraps || depth != 0 {
                break;
            }
            current = trim_u16(&current[1..current.len() - 1]).to_vec();
            continue;
        }
        break;
    }
    current
}

/// TS isEngineValidatorCall: atom is exactly `<validator>(subject)` (whitespace-tolerant inside the argument;
/// extra arguments / prefix-suffix mismatch rejected).
fn is_engine_validator_call(atom: &[u16], subject: &[u16]) -> bool {
    for name in ENGINE_VALIDATOR_NAMES {
        let prefix = format!("{name}(");
        let prefix_u16: Vec<u16> = prefix.encode_utf16().collect();
        if atom.len() > prefix_u16.len()
            && atom.starts_with(&prefix_u16)
            && atom[atom.len() - 1] == b')' as u16
        {
            let inner = trim_u16(&atom[prefix_u16.len()..atom.len() - 1]);
            if inner == subject {
                return true;
            }
        }
    }
    false
}

/// TS splitTopLevel: split on and/or at the top level (paren depth 0). Split-point shape =
/// `\s+and\s` (`\s+` at least 1, `and` followed by whitespace or end of text).
fn split_top_level(expr: &[u16], op: &str) -> Vec<Vec<u16>> {
    let mut parts: Vec<Vec<u16>> = Vec::new();
    let mut depth = 0i32;
    let mut start = 0usize;
    let mut i = 0usize;
    while i < expr.len() {
        let ch = expr[i];
        if ch == b'(' as u16 || ch == b'[' as u16 || ch == b'{' as u16 {
            depth += 1;
            i += 1;
            continue;
        }
        if ch == b')' as u16 || ch == b']' as u16 || ch == b'}' as u16 {
            depth = depth.saturating_sub(1);
            i += 1;
            continue;
        }
        if depth == 0 && is_js_space(expr[i]) {
            let mut k = i;
            while k < expr.len() && is_js_space(expr[k]) {
                k += 1;
            }
            if starts_with(expr, k, op)
                && (k + op.len() >= expr.len() || is_js_space(expr[k + op.len()]))
            {
                let rest_len = (k - i) + op.len() + usize::from(k + op.len() < expr.len());
                parts.push(expr[start..i].to_vec());
                i += rest_len - 1;
                start = i + 1;
            }
        }
        i += 1;
    }
    parts.push(expr[start..].to_vec());
    parts
}

/// TS conditionVerdict: positive | early-exit | null (undetermined).
#[derive(PartialEq, Clone, Copy)]
enum ConditionVerdict {
    Positive,
    EarlyExit,
}

fn condition_verdict(condition: &[u16], subject: &[u16]) -> Option<ConditionVerdict> {
    let expr = strip_outer_parens(condition);
    if split_top_level(&expr, "or").len() > 1 {
        return None;
    }
    let conjuncts = split_top_level(&expr, "and");
    let positive_atom = |atom_raw: &[u16]| -> bool {
        let atom = strip_outer_parens(atom_raw);
        if atom == subject
            || eq_u16(
                &atom,
                &format!("{} is not None", String::from_utf16_lossy(subject)),
            )
        {
            return true;
        }
        if is_engine_validator_call(&atom, subject) {
            return true;
        }
        // `not (subject is None)` is the only recognized positive not form
        if is_not_prefixed(&atom) {
            return eq_u16(
                &strip_outer_parens(&atom[3..]),
                &format!("{} is None", String::from_utf16_lossy(subject)),
            );
        }
        false
    };
    if conjuncts.len() > 1 {
        return if conjuncts.iter().any(|atom| positive_atom(atom)) {
            Some(ConditionVerdict::Positive)
        } else {
            None
        };
    }
    let atom = strip_outer_parens(&conjuncts[0]);
    if positive_atom(&atom) {
        return Some(ConditionVerdict::Positive);
    }
    if is_not_prefixed(&atom) {
        let inner = strip_outer_parens(&atom[3..]);
        if inner == subject || is_engine_validator_call(&inner, subject) {
            return Some(ConditionVerdict::EarlyExit);
        }
    }
    if eq_u16(
        &atom,
        &format!("{} is None", String::from_utf16_lossy(subject)),
    ) {
        return Some(ConditionVerdict::EarlyExit);
    }
    None
}

/// TS `/^not\b/`: prefix `not` with the next code unit non-word (or end of text).
fn is_not_prefixed(atom: &[u16]) -> bool {
    starts_with(atom, 0, "not") && (atom.len() == 3 || !is_word(atom[3]))
}

// ---- guard prefix scan (IDE-DIA-004 single pass) ---------------------------------------

struct MethodSpan {
    start_line: usize,
    end_line: usize,
}

struct ClassSpans {
    start_line: usize,
    end_line: usize,
    spans: Vec<MethodSpan>,
}

/// TS buildMethodSpans: def lines inside a class sorted, then method spans derived by boundaries
/// (each ends the line before the next def starts, the last reaches class endLine-1; endLine is exclusive).
fn build_method_spans(classes: &[ClassMethodsInput]) -> Vec<ClassSpans> {
    classes
        .iter()
        .map(|cls| {
            let mut starts = cls.def_lines.clone();
            starts.sort_unstable();
            starts.dedup();
            let spans = starts
                .iter()
                .enumerate()
                .map(|(i, &start_line)| MethodSpan {
                    start_line,
                    end_line: if i + 1 < starts.len() {
                        starts[i + 1] - 1
                    } else {
                        cls.end_line.saturating_sub(1)
                    },
                })
                .collect();
            ClassSpans {
                start_line: cls.start_line,
                end_line: cls.end_line,
                spans,
            }
        })
        .collect()
}

/// TS enclosingMethodSpan: method body bounds (0-based lines, tail inclusive; class order kept, spans taken in reverse).
fn enclosing_method_span(classes: &[ClassSpans], line: usize) -> Option<MethodSpan> {
    for cls in classes {
        if line < cls.start_line || line >= cls.end_line {
            continue;
        }
        for span in cls.spans.iter().rev() {
            if span.start_line <= line {
                return Some(MethodSpan {
                    start_line: span.start_line,
                    end_line: span.end_line,
                });
            }
        }
        return None;
    }
    None
}

struct GuardCandidate {
    line: usize,
    indent: usize,
    kind: ConditionVerdict,
    /// The matched clause's subject (plain text; TS's escaped form only serves as the rebind table key, plain text used directly here)
    subject: Vec<u16>,
    /// Positive guard: if-block closing line (first non-empty line with indent <= ifIndent; if none, method body bound + 1)
    block_end: Option<usize>,
    /// Early-exit guard: first unconditional return/raise line inside the block body
    exit_line: Option<usize>,
}

struct MethodGuardScan {
    receiver: &'static str,
    candidates: Vec<GuardCandidate>,
    /// Alias assignment lines and names (`x = self.<role>`)
    aliases: Vec<(usize, Vec<u16>)>,
    /// Plain-text subject -> rebinding line table (a rebind between guard and use voids the old proof)
    rebinds: HashMap<Vec<u16>, Vec<usize>>,
    /// Nested def/class header lines inside the method body (a guard proof never crosses scope boundaries)
    nested_headers: Vec<usize>,
}

/// Single pass over the method body (masked lines): maintain the live subject set (starts from self.<role>, grows on alias
/// assignments), record rebinding lines and nested def/class headers; guard shape is triaged by the condition's boolean semantics.
fn scan_guard_candidates(
    lines: &[&[u16]],
    span: &MethodSpan,
    receiver: &'static str,
) -> MethodGuardScan {
    let mut candidates: Vec<GuardCandidate> = Vec::new();
    let mut aliases: Vec<(usize, Vec<u16>)> = Vec::new();
    let mut rebinds: HashMap<Vec<u16>, Vec<usize>> = HashMap::new();
    let mut nested_headers: Vec<usize> = Vec::new();
    let self_subject: Vec<u16> = format!("self.{receiver}").encode_utf16().collect();
    let mut subjects: Vec<Vec<u16>> = vec![self_subject.clone()];
    let mut alias_names: HashSet<Vec<u16>> = HashSet::new();
    let mut nested_indents: Vec<usize> = Vec::new();
    for j in span.start_line..=span.end_line {
        let Some(text) = lines.get(j) else {
            continue; // Line out-of-bounds defense (TS survives via coercion; Rust skips explicitly)
        };
        let text = *text;
        if comment_only(text) {
            continue;
        }
        let indent = indent_of(text);
        while let Some(&top) = nested_indents.last() {
            if indent <= top {
                nested_indents.pop();
            } else {
                break;
            }
        }
        if j > span.start_line && nested_scope_header(text) {
            nested_indents.push(indent);
            nested_headers.push(j);
            continue; // A nested scope header line itself is not a guard/alias line
        }
        let nested = !nested_indents.is_empty();
        if !nested {
            if let Some((name, role, rest_ws)) = receiver_alias_assign(text) {
                if role == receiver && rest_ws {
                    aliases.push((j, name.clone()));
                    if alias_names.insert(name.clone()) {
                        subjects.push(name);
                    }
                    continue; // An alias assignment line itself is not a guard line
                }
            }
        }
        // Rebind bookkeeping: reassignment/for/del/as of alias names and the self.<role> attribute
        for subject in &subjects {
            let hit = rebind_match(text, subject)
                || (!starts_with(subject, 0, "self.") && name_rebind_extras(text, subject));
            if hit {
                rebinds.entry(subject.clone()).or_default().push(j);
            }
        }
        // Guard shape decision: if-header condition triaged by boolean semantics (an inline single-line body is not a block guard)
        let Some((condition, body_start)) = extract_if_header(text) else {
            continue;
        };
        let inline_body = !is_all_space(&text[body_start..]);
        let mut positive: Option<Vec<u16>> = None;
        let mut early: Option<Vec<u16>> = None;
        for subject in &subjects {
            match condition_verdict(&condition, subject) {
                Some(ConditionVerdict::Positive) if positive.is_none() => {
                    positive = Some(subject.clone());
                }
                Some(ConditionVerdict::EarlyExit) if early.is_none() => {
                    early = Some(subject.clone());
                }
                _ => {}
            }
        }
        if inline_body {
            continue;
        }
        if let Some(subject) = positive {
            candidates.push(GuardCandidate {
                line: j,
                indent,
                kind: ConditionVerdict::Positive,
                subject,
                block_end: None,
                exit_line: None,
            });
        } else if let Some(subject) = early {
            candidates.push(GuardCandidate {
                line: j,
                indent,
                kind: ConditionVerdict::EarlyExit,
                subject,
                block_end: None,
                exit_line: None,
            });
        }
    }
    // Block bounds / early-exit positions precomputed once per candidate (at scan time); each call only does the position-gate check
    for candidate in &mut candidates {
        if candidate.kind == ConditionVerdict::Positive {
            candidate.block_end = Some(first_dedent_after(lines, span, candidate));
        } else {
            candidate.exit_line = first_exit_after(lines, span, candidate);
        }
    }
    MethodGuardScan {
        receiver,
        candidates,
        aliases,
        rebinds,
        nested_headers,
    }
}

/// TS firstDedentAfter: first non-empty line at indent <= ifIndent after the candidate line;
/// when the block runs through to the method body bound, the bound + 1.
fn first_dedent_after(lines: &[&[u16]], span: &MethodSpan, candidate: &GuardCandidate) -> usize {
    for j in candidate.line + 1..=span.end_line {
        let Some(text) = lines.get(j) else {
            continue;
        };
        if comment_only(text) {
            continue;
        }
        if indent_of(text) <= candidate.indent {
            return j;
        }
    }
    span.end_line + 1
}

/// TS firstExitAfter: first unconditional return/raise line inside the block (block-level statements scanned in order;
/// the first block-level compound statement means undetermined; deeper indentation is skipped).
fn first_exit_after(
    lines: &[&[u16]],
    span: &MethodSpan,
    candidate: &GuardCandidate,
) -> Option<usize> {
    let mut body_indent: Option<usize> = None;
    for j in candidate.line + 1..=span.end_line {
        let Some(text) = lines.get(j) else {
            continue;
        };
        if comment_only(text) {
            continue;
        }
        let indent = indent_of(text);
        if indent <= candidate.indent {
            return None; // block already closed
        }
        if body_indent.is_none() {
            body_indent = Some(indent);
        }
        if Some(indent) == body_indent {
            if keyword_bounded_at(text, &["return", "raise"]) {
                return Some(j);
            }
            if keyword_bounded_at(
                text,
                &[
                    "if", "elif", "else", "for", "while", "try", "except", "finally", "with",
                    "def", "class", "match", "case",
                ],
            ) {
                return None;
            }
        }
    }
    None
}

/// TS `/^\s*(?:kw|…)\b/`: any keyword after leading whitespace with the next code unit non-word.
fn keyword_bounded_at(text: &[u16], keywords: &[&str]) -> bool {
    let mut i = 0usize;
    while i < text.len() && is_js_space(text[i]) {
        i += 1;
    }
    for keyword in keywords {
        if starts_with(text, i, keyword)
            && (i + keyword.len() >= text.len() || !is_word(text[i + keyword.len()]))
        {
            return true;
        }
    }
    false
}

/// TS bindingStableBetween: no rebinding of the subject between guard and use.
fn binding_stable_between(
    scan: &MethodGuardScan,
    subject: &[u16],
    from_line: usize,
    to_line: usize,
) -> bool {
    let Some(list) = scan.rebinds.get(subject) else {
        return true;
    };
    !list.iter().any(|&line| line > from_line && line < to_line)
}

/// TS proofWindowStart: an alias guard's proof window start = the most recent receiver assignment
/// of that name before the guard; for self.<role> itself the window is the guard line.
fn proof_window_start(scan: &MethodGuardScan, candidate: &GuardCandidate) -> Option<usize> {
    let self_subject: Vec<u16> = format!("self.{}", scan.receiver).encode_utf16().collect();
    if candidate.subject == self_subject {
        return Some(candidate.line);
    }
    let mut start: Option<usize> = None;
    for (line, name) in &scan.aliases {
        if *name == candidate.subject && *line < candidate.line {
            start = Some(*line);
        }
    }
    start
}

/// TS crossesNestedScope: guard and use do not cross a nested def/class boundary.
fn crosses_nested_scope(scan: &MethodGuardScan, from_line: usize, to_line: usize) -> bool {
    scan.nested_headers
        .iter()
        .any(|&header| header > from_line && header < to_line)
}

/// TS hasReceiverGuardFromScan: candidate passes the gates (position gate + rebind/cross-scope invalidation gate,
/// zero text rescans) + same-line guard (single-line if / ternary leading null check).
fn has_receiver_guard_from_scan(lines: &[&[u16]], scan: &MethodGuardScan, use_line: usize) -> bool {
    let Some(use_text) = lines.get(use_line) else {
        return false;
    };
    let use_indent = indent_of(use_text);
    for candidate in &scan.candidates {
        if candidate.line >= use_line {
            continue;
        }
        if crosses_nested_scope(scan, candidate.line, use_line) {
            continue;
        }
        let Some(proof_start) = proof_window_start(scan, candidate) else {
            continue;
        };
        let self_subject: Vec<u16> = format!("self.{}", scan.receiver).encode_utf16().collect();
        if !binding_stable_between(scan, &candidate.subject, proof_start, use_line)
            // Alias value and receiver attribute share a source: if self.<role> is reassigned in between, the old proof is equally void
            || !binding_stable_between(scan, &self_subject, proof_start, use_line)
        {
            continue;
        }
        if candidate.kind == ConditionVerdict::Positive {
            if candidate.indent < use_indent && candidate.block_end.unwrap_or(0) > use_line {
                return true;
            }
        } else if candidate.indent <= use_indent
            && candidate.exit_line.is_some_and(|exit| exit < use_line)
        {
            return true;
        }
    }
    // Same-line guard: single-line if (condition judged by boolean semantics) / ternary leading null check
    let use_text = *use_text;
    for subject in scan_subjects_up_to(scan, use_line) {
        if let Some((condition, body_start)) = extract_if_header(use_text) {
            if !is_all_space(&use_text[body_start..])
                && condition_verdict(&condition, &subject) == Some(ConditionVerdict::Positive)
            {
                return true;
            }
        }
        if same_line_ternary(use_text, &subject) {
            return true;
        }
    }
    false
}

/// TS scanSubjectsUpTo: the receiver itself + aliases assigned before the use and not rebound since.
fn scan_subjects_up_to(scan: &MethodGuardScan, use_line: usize) -> Vec<Vec<u16>> {
    let self_subject: Vec<u16> = format!("self.{}", scan.receiver).encode_utf16().collect();
    let mut subjects = vec![self_subject];
    for (line, name) in &scan.aliases {
        if *line < use_line && binding_stable_between(scan, name, *line, use_line) {
            subjects.push(name.clone());
        }
    }
    subjects
}

/// TS sameLineTernary:`\bif\s+SUBJECT\s*(?:is\s+not\s+None)?\s+else\b`。
/// `\s*`+`\s+` are adjacent same char classes; backtracking only redistributes the total between them -> equivalent shapes:
/// with the optional group absent, subject and else need >=1 whitespace between them and else directly follows the run;
/// with the optional group present, "None" and else need >=1 whitespace between them.
fn same_line_ternary(line: &[u16], subject: &[u16]) -> bool {
    for at in 0..line.len() {
        if at > 0 && is_word(line[at - 1]) {
            continue;
        }
        if !starts_with(line, at, "if") {
            continue;
        }
        let mut j = at + 2;
        let ws_start = j;
        while j < line.len() && is_js_space(line[j]) {
            j += 1;
        }
        if j == ws_start {
            continue; // `\s+` requires at least one whitespace
        }
        if j + subject.len() > line.len() || !line[j..].starts_with(subject) {
            continue;
        }
        let k = j + subject.len();
        let mut run = k;
        while run < line.len() && is_js_space(line[run]) {
            run += 1;
        }
        // optional group absent: `\s+else` (>=1 whitespace then else + word right boundary)
        if run > k
            && starts_with(line, run, "else")
            && (run + 4 >= line.len() || !is_word(line[run + 4]))
        {
            return true;
        }
        // Optional group `is\s+not\s+None`: TS `\s*(is\s+not\s+None)?` skips any whitespace run before the group, so the
        // group can only start at the end of that run (`run`; zero-width when the subject is directly followed by `is`).
        if starts_with(line, run, "is") {
            let mut m = run + 2;
            let ws = m;
            while m < line.len() && is_js_space(line[m]) {
                m += 1;
            }
            if m > ws && starts_with(line, m, "not") {
                let mut n = m + 3;
                let ws = n;
                while n < line.len() && is_js_space(line[n]) {
                    n += 1;
                }
                if n > ws && starts_with(line, n, "None") {
                    let mut q = n + 4;
                    let ws = q;
                    while q < line.len() && is_js_space(line[q]) {
                        q += 1;
                    }
                    if q > ws
                        && starts_with(line, q, "else")
                        && (q + 4 >= line.len() || !is_word(line[q + 4]))
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

// ---- local alias use sites (IDE-LINT-006) --------------------------------------------

struct AliasScope {
    indent: i64,
    /// Name -> receiver binding (line number); None = already rebound to some other value
    bindings: HashMap<Vec<u16>, Option<(&'static str, usize)>>,
}

/// TS collectAliasUseCalls: collect use sites of local aliases in the method body (single pass, masked lines,
/// once per method span). Scope-chain resolution: each nested def/class holds its own binding table; a use resolves
/// outward to the innermost scope that binds the name.
fn collect_alias_use_calls(
    lines: &[&[u16]],
    span: &MethodSpan,
) -> Vec<(usize, usize, &'static str, String)> {
    let mut calls: Vec<(usize, usize, &'static str, String)> = Vec::new();
    let mut scopes: Vec<AliasScope> = vec![AliasScope {
        indent: -1,
        bindings: HashMap::new(),
    }];
    for j in span.start_line + 1..=span.end_line {
        let Some(text) = lines.get(j) else {
            continue;
        };
        let text = *text;
        if comment_only(text) {
            continue;
        }
        let indent = indent_of(text) as i64;
        while scopes.len() > 1 && indent <= scopes[scopes.len() - 1].indent {
            scopes.pop();
        }
        if nested_scope_header(text) {
            scopes.push(AliasScope {
                indent,
                bindings: HashMap::new(),
            });
            continue;
        }
        let scope_index = scopes.len() - 1;
        let scope = &mut scopes[scope_index];
        if let Some((name, role, rest_ws)) = receiver_alias_assign(text) {
            if rest_ws {
                scope.bindings.insert(name, Some((role, j)));
                continue;
            }
        }
        // A rebind inside this scope voids the name's binding
        let names: Vec<Vec<u16>> = scope.bindings.keys().cloned().collect();
        for name in names {
            if scope.bindings.get(&name) == Some(&None) {
                continue;
            }
            if rebind_match(text, &name) || name_rebind_extras(text, &name) {
                scope.bindings.insert(name, None);
            }
        }
        for (_, name, attr_start, attr) in alias_attr_uses(text) {
            // Scope-chain outward resolution: the innermost scope holding a binding of the name
            let binding = scopes.iter().rev().find_map(|s| s.bindings.get(&name));
            match binding {
                Some(Some((receiver, line))) if *line != j => {
                    calls.push((
                        j,
                        attr_start,
                        receiver,
                        String::from_utf16(&attr).unwrap_or_default(),
                    ));
                }
                _ => {}
            }
        }
    }
    calls
}

// ---- full judgment -------------------------------------------------------------------------

/// TS findPythonReceiverCalls:`\bself\.(cell|base|client)\.([A-Za-z_]\w*)`
/// Line-by-line scan (masked text); returns (line, method-name start column, receiver, method name).
fn find_receiver_calls(lines: &[&[u16]]) -> Vec<(usize, usize, &'static str, String)> {
    let mut calls = Vec::new();
    for (line_index, line) in lines.iter().enumerate() {
        let mut i = 0usize;
        while i < line.len() {
            if line[i] == b's' as u16
                && (i == 0 || !is_word(line[i - 1]))
                && starts_with(line, i, "self.")
            {
                let mut j = i + "self.".len();
                let mut role: Option<&'static str> = None;
                for (candidate, _) in SECTIONS {
                    if starts_with(line, j, candidate) {
                        role = Some(candidate);
                        break;
                    }
                }
                if let Some(role) = role {
                    j += role.len();
                    if j < line.len() && line[j] == b'.' as u16 {
                        j += 1;
                        if j < line.len() && is_name_start(line[j]) {
                            let name_start = j;
                            while j < line.len() && is_word(line[j]) {
                                j += 1;
                            }
                            calls.push((
                                line_index,
                                name_start,
                                role,
                                String::from_utf16(&line[name_start..j]).unwrap_or_default(),
                            ));
                            i = j; // lastIndex = match end
                            continue;
                        }
                    }
                }
            }
            i += 1;
        }
    }
    calls
}

/// TS RECEIVER_ALIAS_HINT:
/// `\b[A-Za-z_]\w*\s*=\s*self\.(?:cell|base|client)\b` (whole text, `\s` may span lines).
fn has_alias_hint(text: &[u16]) -> bool {
    let mut i = 0usize;
    while i < text.len() {
        if (i == 0 || !is_word(text[i - 1])) && is_name_start(text[i]) {
            let mut j = i;
            while j < text.len() && is_word(text[j]) {
                j += 1;
            }
            while j < text.len() && is_js_space(text[j]) {
                j += 1;
            }
            if j < text.len() && text[j] == b'=' as u16 {
                j += 1;
                while j < text.len() && is_js_space(text[j]) {
                    j += 1;
                }
                if starts_with(text, j, "self.") {
                    j += "self.".len();
                    for (candidate, _) in SECTIONS {
                        if starts_with(text, j, candidate) {
                            let after = j + candidate.len();
                            if after >= text.len() || !is_word(text[after]) {
                                return true;
                            }
                        }
                    }
                }
            }
        }
        i += 1;
    }
    false
}

/// TS sectionMismatch judgment: the method is declared in def but nowhere in the receiver's sections.
/// Returns Some(()) = mismatch holds.
fn section_mismatches(
    declarations: &HashMap<String, Vec<String>>,
    receiver: &'static str,
    method_name: &str,
) -> bool {
    let Some(list) = declarations.get(method_name) else {
        return false;
    };
    if list.is_empty() {
        return false;
    }
    let expected = SECTIONS
        .iter()
        .find(|(candidate, _)| *candidate == receiver)
        .map(|(_, section)| *section)
        .unwrap_or("");
    !list.iter().any(|section| section == expected)
}

/// Full judgment (same semantics as TS computeReceiverNoneFindings): receiver references without a
/// null-check guard (receiver-none) + .def section mismatches (section-mismatch).
fn compute_receiver_none_items(params: &ReceiverNoneParams) -> Vec<ReceiverNoneItem> {
    let masked = mask_python_non_code(&params.text);
    let lines = split_lines(&masked);
    let base_calls = find_receiver_calls(&lines);
    let alias_hint = has_alias_hint(&masked);
    if base_calls.is_empty() && !alias_hint {
        return Vec::new();
    }
    let classes = build_method_spans(&params.methods);
    // The guard prefix scan runs once per (method span, receiver); same method and receiver share one candidate set
    let mut scan_cache: HashMap<(usize, usize, &'static str), MethodGuardScan> = HashMap::new();
    let mut alias_calls: Vec<(usize, usize, &'static str, String)> = Vec::new();
    if alias_hint {
        for cls in &classes {
            for span in &cls.spans {
                alias_calls.extend(collect_alias_use_calls(&lines, span));
            }
        }
    }
    let mut items = Vec::new();
    for (line, character, receiver, method_name) in base_calls.into_iter().chain(alias_calls) {
        // Per-face semantic gate (deep-review-3): a face lacking the role attribute = an AttributeError reference,
        // neither the guard scan nor the section reconciliation applies; alias use sites share the gate (same file, same face).
        if receiver_not_on_face(params.caller_face.as_deref(), receiver) {
            continue;
        }
        if let Some(span) = enclosing_method_span(&classes, line) {
            let key = (span.start_line, span.end_line, receiver);
            let scan = scan_cache
                .entry(key)
                .or_insert_with(|| scan_guard_candidates(&lines, &span, receiver));
            if !has_receiver_guard_from_scan(&lines, scan, line) {
                items.push(ReceiverNoneItem {
                    code: CODE_RECEIVER_NONE,
                    line,
                    character,
                    length: method_name.encode_utf16().count(),
                    kind: "receiverNone",
                    receiver,
                    method_name: method_name.clone(),
                });
            }
        }
        if section_mismatches(&params.declarations, receiver, &method_name) {
            items.push(ReceiverNoneItem {
                code: CODE_SECTION_MISMATCH,
                line,
                character,
                length: method_name.encode_utf16().count(),
                kind: "sectionMismatch",
                receiver,
                method_name,
            });
        }
    }
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(text: &str) -> Vec<ReceiverNoneItem> {
        compute_receiver_none_items(&ReceiverNoneParams {
            text: text.to_string(),
            methods: Vec::new(),
            declarations: HashMap::new(),
            caller_face: None,
        })
    }

    fn run_with(
        text: &str,
        methods: Vec<ClassMethodsInput>,
        declarations: HashMap<String, Vec<String>>,
    ) -> Vec<ReceiverNoneItem> {
        compute_receiver_none_items(&ReceiverNoneParams {
            text: text.to_string(),
            methods,
            declarations,
            caller_face: None,
        })
    }

    fn class(start: usize, end: usize, defs: &[usize]) -> ClassMethodsInput {
        ClassMethodsInput {
            start_line: start,
            end_line: end,
            def_lines: defs.to_vec(),
        }
    }

    #[test]
    fn unguarded_receiver_call_reports() {
        let found = run("class A:\n    def f(self):\n        self.cell.foo()\n");
        assert_eq!(found.len(), 0); // No method-span input (empty methods) -> no guard gate face; TS same semantics
        let found = run_with(
            "class A:\n    def f(self):\n        self.cell.foo()\n",
            vec![class(0, 4, &[1])],
            HashMap::new(),
        );
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "receiverNone");
        assert_eq!(found[0].line, 2);
        assert_eq!(found[0].character, 18); // method-name start column after the self.cell. prefix
        assert_eq!(found[0].code, CODE_RECEIVER_NONE);
    }

    #[test]
    fn guarded_forms_do_not_report() {
        let body = "    def f(self):\n";
        for guard in [
            "        if self.cell:\n",
            "        if self.cell is not None:\n",
            "        if not (self.cell is None):\n",
            "        if kbe.isValid(self.cell):\n",
        ] {
            let text = format!("class A:\n{body}{guard}            self.cell.foo()\n");
            let found = run_with(&text, vec![class(0, 7, &[1])], HashMap::new());
            assert!(found.is_empty(), "guard form should suppress: {guard}");
        }
    }

    #[test]
    fn early_exit_guard_with_return_suppresses() {
        let text = "class A:\n    def f(self):\n        if not self.cell:\n            return\n        self.cell.foo()\n";
        let found = run_with(text, vec![class(0, 6, &[1])], HashMap::new());
        assert!(found.is_empty());
        let text = "class A:\n    def f(self):\n        if self.cell is None:\n            return\n        self.cell.foo()\n";
        let found = run_with(text, vec![class(0, 6, &[1])], HashMap::new());
        assert!(found.is_empty());
    }

    #[test]
    fn alias_positive_guard_suppresses_but_rebind_invalidates() {
        let ok = "class A:\n    def f(self):\n        cell = self.cell\n        if cell:\n            cell.foo()\n";
        assert!(run_with(ok, vec![class(0, 6, &[1])], HashMap::new()).is_empty());
        // Alias guard with alias reassignment between it and the self.<role> use -> old proof void -> report
        // (the alias use site itself, rebound to None, is no longer a receiver call; same semantics as TS)
        let bad = "class A:\n    def f(self):\n        cell = self.cell\n        if cell:\n            cell = None\n            self.cell.foo()\n";
        let found = run_with(bad, vec![class(0, 7, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "receiverNone");
        assert_eq!(found[0].line, 5);
    }

    #[test]
    fn same_line_ternary_suppresses() {
        let text = "class A:\n    def f(self):\n        v = self.cell.foo() if self.cell else 0\n";
        assert!(run_with(text, vec![class(0, 5, &[1])], HashMap::new()).is_empty());
    }

    #[test]
    fn masks_strings_and_comments() {
        let text = "class A:\n    def f(self):\n        # self.cell.foo()\n        s = \"self.cell.foo()\"\n";
        assert!(run_with(text, vec![class(0, 6, &[1])], HashMap::new()).is_empty());
    }

    #[test]
    fn section_mismatch_reports_and_match_does_not() {
        let text = "class A:\n    def f(self):\n        self.base.jump()\n";
        let mut decls = HashMap::new();
        decls.insert("jump".to_string(), vec!["CellMethods".to_string()]);
        let found = run_with(text, vec![class(0, 4, &[1])], decls);
        // Unguarded receiver references and section mismatches each become an entry (receiverNone first, same order as TS)
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].kind, "receiverNone");
        assert_eq!(found[1].kind, "sectionMismatch");
        assert_eq!(found[1].code, CODE_SECTION_MISMATCH);
        let mut decls = HashMap::new();
        decls.insert("jump".to_string(), vec!["BaseMethods".to_string()]);
        let found = run_with(text, vec![class(0, 4, &[1])], decls);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "receiverNone");
    }

    #[test]
    fn alias_use_via_local_name_collects_calls() {
        let text = "class A:\n    def f(self):\n        cell = self.cell\n        cell.foo()\n";
        let found = run_with(text, vec![class(0, 5, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].line, 3);
        assert_eq!(found[0].method_name, "foo");
    }

    /// Judgment with caller_face (for parity between the Rust-first face and the TS fallback).
    fn run_face(
        text: &str,
        methods: Vec<ClassMethodsInput>,
        declarations: HashMap<String, Vec<String>>,
        caller_face: Option<&str>,
    ) -> Vec<ReceiverNoneItem> {
        compute_receiver_none_items(&ReceiverNoneParams {
            text: text.to_string(),
            methods,
            declarations,
            caller_face: caller_face.map(str::to_string),
        })
    }

    #[test]
    fn face_invalid_receiver_is_filtered_not_diagnosed() {
        // Per-face semantic gate (deep-review-3): self.cell on cellapp (cell face) is an AttributeError
        // reference (nine-face table, same origin as refs.rs bind_self_role); guard/section reconciliation both skip it;
        // self.base valid on that face reports as usual; face unknown (None) keeps the old all-report caliber.
        let text = "class A:\n    def f(self):\n        self.cell.foo()\n        self.base.bar()\n";
        let methods = || vec![class(0, 5, &[1])];
        // Face unknown: both reported (old caliber)
        assert_eq!(run_face(text, methods(), HashMap::new(), None).len(), 2);
        // cell face: self.cell filtered out, self.base reports receiverNone
        let found = run_face(text, methods(), HashMap::new(), Some("cell"));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "receiverNone");
        assert_eq!(found[0].method_name, "bar");
        // base face: self.base filtered out, self.cell reports
        let found = run_face(text, methods(), HashMap::new(), Some("base"));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].method_name, "foo");
        // client face: self.client filtered out (absent in this sample), base/cell both report
        assert_eq!(
            run_face(text, methods(), HashMap::new(), Some("client")).len(),
            2
        );
        // Section-mismatch face shares the gate: a self.cell declaration outside its section on the cell face is not reported
        let mut decls = HashMap::new();
        decls.insert("foo".to_string(), vec!["BaseMethods".to_string()]);
        assert_eq!(run_face(text, methods(), decls, Some("cell")).len(), 1);
    }

    #[test]
    fn non_ascii_offsets_stay_in_utf16_code_units() {
        // Non-ASCII inside strings masked into same-length whitespace (code units preserved); call columns do not drift
        let text = "class A:\n    def f(self):\n        print(\"庆祝🎉\") ; self.cell.foo()\n";
        let found = run_with(text, vec![class(0, 5, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].character, 34); // start of foo after self.cell. (code-unit column)
    }

    // ---- COV-003 coverage-fill batch (2026-11-19): lexer micro-arm direct tests + guard geometry/alias
    // ---- scope-chain / rebind-invalidation pipeline arms. ----

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn cov_lexical_micro_arms() {
        // indent_of: \t counts 4
        assert_eq!(indent_of(&u("\t\t x")), 9);
        // is_js_space exotic-whitespace face via trim_u16 (\u000B/\u000C/\u00A0/\u2028)
        assert_eq!(trim_u16(&u("\u{000B}a\u{000C}")), u("a"));
        assert_eq!(trim_u16(&u("\u{00A0}hi\u{2028}")), u("hi"));
        assert_eq!(
            trim_u16(&u("\u{1680}\u{2001}\u{2029}\u{202F}\u{205F}\u{3000}x")),
            u("x")
        );
        // comment_only: the # branch (normally masked away; direct test pins the semantics)
        assert!(comment_only(&u("# x")));
        assert!(comment_only(&u("   ")));
        assert!(!comment_only(&u("x")));
        // nested_scope_header: async branch
        assert!(nested_scope_header(&u("    async def g():")));
        assert!(!nested_scope_header(&u("    asyncx def g():"))); // whitespace required after async
        assert!(nested_scope_header(&u("    def g():")));
        assert!(nested_scope_header(&u("  class B:")));
        assert!(!nested_scope_header(&u("    defx g():")));
        // receiver_alias_assign rejection arms
        assert!(receiver_alias_assign(&u("123 = self.cell")).is_none()); // name leading char not letter or _
        assert!(receiver_alias_assign(&u("x = self.other")).is_none()); // non-receiver role
        let (name, role, rest_ws) = receiver_alias_assign(&u("x = self.cellx")).unwrap();
        assert_eq!(name, u("x"));
        assert_eq!(role, "cell"); // cellx starts with cell but the tail is not pure whitespace
        assert!(!rest_ws);
        // rebind_match operator families
        assert!(rebind_match(&u("cell := 5"), &u("cell"))); // walrus
        assert!(rebind_match(&u("cell **= 2"), &u("cell"))); // two-char
        assert!(rebind_match(&u("cell <<= 2"), &u("cell")));
        assert!(rebind_match(&u("cell += 1"), &u("cell"))); // single-char augmented
        assert!(!rebind_match(&u("cell == 1"), &u("cell"))); // == is not a rebind
        assert!(!rebind_match(&u("cell != 1"), &u("cell")));
        // name_rebind_extras:for/del/as
        assert!(name_rebind_extras(&u("for cell in xs"), &u("cell")));
        assert!(name_rebind_extras(&u("del cell"), &u("cell")));
        assert!(name_rebind_extras(&u("import q as cell"), &u("cell")));
        assert!(!name_rebind_extras(&u("forx cell"), &u("cell"))); // whitespace required after the keyword
        assert!(!name_rebind_extras(&u("forcell"), &u("cell")));
        // find_word_occurrences empty-subject guard and word left boundary
        assert!(find_word_occurrences(&u("x"), &[]).is_empty());
        // left word boundary only: the cell prefix of cellx also hits (TS \bcell has no right bound, faithful)
        assert_eq!(
            find_word_occurrences(&u("a cell + cellx"), &u("cell")),
            vec![2, 9]
        );
        // keyword_bounded_at word right boundary
        assert!(keyword_bounded_at(&u("   return"), &["return", "raise"]));
        assert!(!keyword_bounded_at(&u("   returns"), &["return"]));
    }

    #[test]
    fn cov_if_header_and_boolean_micro_arms() {
        // extract_if_header rejection / boundary arms
        assert!(extract_if_header(&u("if(self.cell): x")).is_none()); // whitespace required after if
        assert!(extract_if_header(&u("if self.cell")).is_none()); // no top-level colon
        let (cond, body) = extract_if_header(&u("  if a[1] and b: pass")).unwrap();
        assert_eq!(cond, u("a[1] and b"));
        assert_eq!(body, 16); // colon at 15, body = the column after the colon
                              // strip_outer_parens
        assert_eq!(strip_outer_parens(&u("(a) + (b)")), u("(a) + (b)")); // outer parens do not span everything
        assert_eq!(strip_outer_parens(&u("((a))")), u("a")); // strip two layers
        assert_eq!(strip_outer_parens(&u("(a")), u("(a")); // unbalanced parens
                                                           // is_engine_validator_call
        assert!(is_engine_validator_call(
            &u("kbe.isValid( self.cell )"),
            &u("self.cell")
        ));
        assert!(!is_engine_validator_call(
            &u("kbe.isValid(x, self.cell)"),
            &u("self.cell")
        ));
        assert!(!is_engine_validator_call(
            &u("xkbe.isValid(self.cell)"),
            &u("self.cell")
        ));
        // split_top_level
        let parts = split_top_level(&u("a and (b or c) and d"), "and");
        assert_eq!(parts.len(), 3);
        assert_eq!(split_top_level(&u("x or y"), "or").len(), 2);
        assert_eq!(split_top_level(&u("sandy road"), "and").len(), 1); // and inside a word does not split
                                                                       // condition_verdict all arms
        let cell = u("self.cell");
        assert!(condition_verdict(&u("self.cell or x"), &cell).is_none()); // or split -> undetermined
        assert!(matches!(
            condition_verdict(&u("self.cell and ok"), &cell),
            Some(ConditionVerdict::Positive)
        ));
        assert!(condition_verdict(&u("ok and other"), &cell).is_none()); // no positive clause
        assert!(matches!(
            condition_verdict(&u("not self.cell"), &cell),
            Some(ConditionVerdict::EarlyExit)
        ));
        assert!(matches!(
            condition_verdict(&u("not kbe.isValid(self.cell)"), &cell),
            Some(ConditionVerdict::EarlyExit)
        ));
        assert!(matches!(
            condition_verdict(&u("self.cell is None"), &cell),
            Some(ConditionVerdict::EarlyExit)
        ));
        assert!(condition_verdict(&u("other is None"), &cell).is_none());
        assert!(matches!(
            condition_verdict(&u("(self.cell)"), &cell),
            Some(ConditionVerdict::Positive)
        )); // the body after paren stripping
            // is_not_prefixed
        assert!(is_not_prefixed(&u("not")));
        assert!(!is_not_prefixed(&u("nothing")));
        // same_line_ternary both shapes and rejection
        assert!(same_line_ternary(&u("v = x if cell else y"), &u("cell")));
        // Spaced full form (the idiomatic shape): TS `\s*(is\s+not\s+None)?` skips the whitespace before the group,
        // so the Rust arm must too -- it used to require the subject to be directly followed by `is`, which left this
        // shape unsuppressed and reported a false positive on the production lane.
        assert!(same_line_ternary(
            &u("v = x if cell is not None else y"),
            &u("cell")
        ));
        // Zero-whitespace form: subject directly followed by `is` (TS is true as well: no `\b` before the group).
        assert!(same_line_ternary(
            &u("v = x if cellis not None else y"),
            &u("cell")
        ));
        assert!(!same_line_ternary(&u("x = y iffy cell else z"), &u("cell")));
        assert!(!same_line_ternary(&u("x = y if other else z"), &u("cell")));
        // Whitespace inside the group and the `else` word boundary are still required (TS `\s+` / `\b`).
        assert!(!same_line_ternary(
            &u("v = x if cell isnot None else y"),
            &u("cell")
        ));
        assert!(!same_line_ternary(
            &u("v = x if cell is not Noneelse y"),
            &u("cell")
        ));
        assert!(!same_line_ternary(
            &u("v = x if cell is not None elsey"),
            &u("cell")
        ));
        // Whitespace run before `else` may be several spaces or a tab (TS `\s+`).
        assert!(same_line_ternary(
            &u("v = x if cell   is  not\tNone  else y"),
            &u("cell")
        ));
        // has_alias_hint boundaries
        assert!(has_alias_hint(&u("q = self.base")));
        assert!(has_alias_hint(&u("q=self.cell"))); // no-whitespace shape
        assert!(!has_alias_hint(&u("q = self.cellx"))); // word right boundary
                                                        // section_mismatches: empty declaration-table entry -> not judged
        let mut decls = HashMap::new();
        decls.insert("foo".to_string(), Vec::new());
        assert!(!section_mismatches(&decls, "cell", "foo"));
    }

    #[test]
    fn cov_multi_def_span_boundaries_and_dedent() {
        let text = concat!(
            "class A:\n",                // 0
            "    self.cell.foo()\n",     // 1 before the first def: enclosing None -> not judged
            "    def f(self):\n",        // 2
            "        self.cell.foo()\n", // 3 no guard -> report
            "    def g(self):\n",        // 4
            "        if self.cell:\n",   // 5 positive guard
            "            pass\n",        // 6
            "        self.cell.foo()\n", // 7 same indent as the guard = outside the block -> report
        );
        let found = run_with(text, vec![class(0, 8, &[2, 4])], HashMap::new());
        let lines: Vec<usize> = found.iter().map(|i| i.line).collect();
        assert_eq!(lines, vec![3, 7]);
    }

    #[test]
    fn cov_guard_after_use_reports() {
        let text = concat!(
            "class A:\n",                // 0
            "    def f(self):\n",        // 1
            "        self.cell.foo()\n", // 2 use
            "        if self.cell:\n",   // 3 guard after the use -> does not count
            "            pass\n",
        );
        let found = run_with(text, vec![class(0, 5, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].line, 2);
    }

    #[test]
    fn cov_guard_crossing_nested_scope_invalid() {
        let text = concat!(
            "class A:\n",                // 0
            "    def f(self):\n",        // 1
            "        if self.cell:\n",   // 2 guard
            "            pass\n",        // 3
            "        def inner():\n",    // 4 nested scope header
            "            pass\n",        // 5
            "        self.cell.foo()\n", // 6 crossing a nested header -> proof void -> report
        );
        let found = run_with(text, vec![class(0, 7, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].line, 6);
    }

    #[test]
    fn cov_early_exit_variants() {
        // raise counts as an early exit too
        let raise_form = concat!(
            "class A:\n",                       // 0
            "    def f(self):\n",               // 1
            "        if not self.cell:\n",      // 2
            "            raise ValueError()\n", // 3
            "        self.cell.foo()\n",        // 4
        );
        assert!(run_with(raise_form, vec![class(0, 5, &[1])], HashMap::new()).is_empty());
        // block closed without an early exit -> not a guard -> report
        let no_exit = concat!(
            "class A:\n",                      // 0
            "    def f(self):\n",              // 1
            "        if self.cell is None:\n", // 2
            "            log()\n",             // 3
            "        self.cell.foo()\n",       // 4
        );
        let found = run_with(no_exit, vec![class(0, 5, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
        // first statement in the block is compound -> undetermined -> report
        let compound_first = concat!(
            "class A:\n",                      // 0
            "    def f(self):\n",              // 1
            "        if self.cell is None:\n", // 2
            "            if deep:\n",          // 3
            "                return\n",        // 4
            "        self.cell.foo()\n",       // 5
        );
        let found = run_with(compound_first, vec![class(0, 6, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
        // comments inside the block skipped + block reaching the method body bound with no early exit (exit=None via loop tail)
        let comment_tail = concat!(
            "class A:\n",                      // 0
            "    def f(self):\n",              // 1
            "        self.cell.foo()\n",       // 2
            "        if self.cell is None:\n", // 3
            "            # gone\n",            // 4 all whitespace after masking, skipped
            "            pass\n",              // 5
        );
        let found = run_with(comment_tail, vec![class(0, 6, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].line, 2);
    }

    #[test]
    fn cov_same_line_if_guard_suppresses() {
        let text = concat!(
            "class A:\n",                              // 0
            "    def f(self):\n",                      // 1
            "        if self.cell: self.cell.foo()\n", // 2 single-line body
        );
        assert!(run_with(text, vec![class(0, 3, &[1])], HashMap::new()).is_empty());
    }

    #[test]
    fn cov_and_or_condition_verdicts() {
        let and_positive = concat!(
            "class A:\n",                     // 0
            "    def f(self):\n",             // 1
            "        if self.cell and ok:\n", // 2 contains a positive clause
            "            self.cell.foo()\n",  // 3
        );
        assert!(run_with(and_positive, vec![class(0, 4, &[1])], HashMap::new()).is_empty());
        let with_or = concat!(
            "class A:\n",                    // 0
            "    def f(self):\n",            // 1
            "        if ok or self.cell:\n", // 2 or split -> undetermined
            "            self.cell.foo()\n", // 3
        );
        let found = run_with(with_or, vec![class(0, 4, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
        let no_positive = concat!(
            "class A:\n",                    // 0
            "    def f(self):\n",            // 1
            "        if ok and other:\n",    // 2 no positive clause
            "            self.cell.foo()\n", // 3
        );
        let found = run_with(no_positive, vec![class(0, 4, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
    }

    #[test]
    fn cov_ternary_full_form_suppresses_spaced_and_zero_ws() {
        // Spaced full form (the idiomatic `x if c is not None else y`): the TS regex matches it, so the Rust arm
        // suppresses the finding too -- the production lane must not report a false positive here.
        let spaced = concat!(
            "class A:\n",                                                    // 0
            "    def f(self):\n",                                            // 1
            "        v = self.cell.foo() if self.cell is not None else 0\n", // 2
        );
        assert!(run_with(spaced, vec![class(0, 3, &[1])], HashMap::new()).is_empty());
        // A broken full form is still reported: `None` must be followed by whitespace before `else` (TS `\s+else\b`).
        let glued = concat!(
            "class A:\n",                                                   // 0
            "    def f(self):\n",                                           // 1
            "        v = self.cell.foo() if self.cell is not Noneelse 0\n", // 2
        );
        let found = run_with(glued, vec![class(0, 3, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, "receiverNone");
        // Zero-whitespace form: subject directly followed by `is` -> deep arm true -> suppressed
        let zero_ws = concat!(
            "class A:\n",                                                   // 0
            "    def f(self):\n",                                           // 1
            "        v = self.cell.foo() if self.cellis not None else 0\n", // 2
        );
        assert!(run_with(zero_ws, vec![class(0, 3, &[1])], HashMap::new()).is_empty());
    }

    #[test]
    fn cov_same_line_double_call() {
        let text = concat!(
            "class A:\n",                                 // 0
            "    def f(self):\n",                         // 1
            "        self.cell.foo(); self.cell.bar()\n", // 2 two calls on the same line
        );
        let found = run_with(text, vec![class(0, 3, &[1])], HashMap::new());
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].method_name, "foo");
        assert_eq!(found[1].method_name, "bar");
    }

    #[test]
    fn cov_module_level_call_outside_class_not_spanned() {
        // module-level reference outside a class: enclosing None -> no guard gate face (same semantics as TS)
        let text = "self.cell.foo()\nclass A:\n    pass\n";
        let found = run_with(text, vec![class(1, 3, &[])], HashMap::new());
        assert!(found.is_empty());
    }

    #[test]
    fn cov_alias_guard_invalidated_by_for_rebind() {
        let text = concat!(
            "class A:\n",                 // 0
            "    def f(self):\n",         // 1
            "        cell = self.cell\n", // 2 aliases
            "        if cell:\n",         // 3 alias positive guard
            "            pass\n",         // 4
            "        for cell in xs:\n",  // 5 for rebind -> old proof void
            "            pass\n",         // 6
            "        self.cell.foo()\n",  // 7 -> report
        );
        let found = run_with(text, vec![class(0, 8, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].line, 7);
    }

    #[test]
    fn cov_alias_use_in_nested_scope_resolves_chain() {
        let text = concat!(
            "class A:\n",                 // 0
            "    def f(self):\n",         // 1
            "        cell = self.cell\n", // 2
            "        def inner():\n",     // 3 nested scope
            "            cell.foo()\n",   // 4 chained resolution to the outer binding
        );
        let found = run_with(text, vec![class(0, 5, &[1])], HashMap::new());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].line, 4);
        assert_eq!(found[0].receiver, "cell");
        assert_eq!(found[0].method_name, "foo");
    }

    #[test]
    fn cov_empty_text_early_return() {
        assert!(run("x = 1\n").is_empty());
    }

    #[test]
    fn params_shape_round_trip() {
        let result = analyze_receiver_none(json!({
            "text": "class A:\n    def f(self):\n        self.cell.foo()\n",
            "methods": [{ "startLine": 0, "endLine": 4, "defLines": [1] }],
            "declarations": {}
        }))
        .unwrap();
        let items = result["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["code"], CODE_RECEIVER_NONE);
        assert_eq!(items[0]["kind"], "receiverNone");
        assert_eq!(items[0]["receiver"], "cell");
        assert_eq!(items[0]["methodName"], "foo");
    }
}
