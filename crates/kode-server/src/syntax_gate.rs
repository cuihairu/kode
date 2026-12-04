//! INDEX-DISCIPLINE-001 (3): python index-input syntax gate - a lightweight precheck pure core (Rust main
//! path; the TS side `src/backend/syntaxGate.ts` mirrors it as an isomorphic fallback).
//!
//! User directive (2026-11-18): "after a py file is edited, compile it with py_compile before indexing;
//! there is no point indexing when errors exist" + discipline revision "no py_compile/subprocess" - this core is
//! a single-pass scanner-level precheck (microsecond scale, zero spawn):
//! - Bracket balance: `()`/`[]`/`{}` balanced across lines (brackets inside strings and comments do not count);
//! - Quote balance: `'`/`"`/`'''`/`"""` balanced (escapes honored; a bare newline inside a
//!   single-quoted string = unterminated);
//! - Indent consistency: tab/space mixing, or a dedent landing on a level never seen -> broken.
//!
//! **Rather miss than falsely accuse**: this gate is a coarse check, blocking only "definitely broken" (explicit breakage mid-edit); a false OK
//! is acceptable (the real diagnostic chain still reports errors), a false NO is not (it would starve the index). Continuation
//! lines (trailing backslash)/newlines inside brackets/indentation inside triple-quoted strings are never judged.
//!
//! Consumption discipline (user directive): failing the gate -> skip feeding symbols into the index and bindings; the index keeps the previous
//! healthy version's symbols (navigation stays alive during editing); diagnostics still report syntax errors via the existing diagnostic chain; this gate
//! Emits no diagnostics, only gates; a save passing the gate → automatic full re-index (onDidSave chain).

use crate::rpc::RpcRegistry;
use serde_json::{json, Value};

/// Precheck result: when `ok=false`, `reasons` carries line-number locations (for logs/observability, not diagnostics).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyntaxGateResult {
    pub ok: bool,
    pub reasons: Vec<String>,
}

/// Single-pass scanning precheck. Input is the whole file text; output see [`SyntaxGateResult`].
pub fn syntax_gate(text: &str) -> SyntaxGateResult {
    let mut reasons: Vec<String> = Vec::new();
    // Bracket stack: (char, line number)
    let mut brackets: Vec<(char, usize)> = Vec::new();
    // Indent levels (literal prefix set); the first non-blank indent fixes the tab/space tone
    let mut levels: Vec<String> = Vec::new();
    let mut indent_char: Option<char> = None;
    // Some(q) = inside a triple-quoted string opened by quote byte q; the
    // closing triple must use the same quote char (the other one is content).
    let mut triple_quote: Option<u8> = None;
    let mut physical_line = 0usize;
    let mut lines_iter = text.split('\n');
    let mut pending: Option<String> = None; // Continuation-line buffer (trailing backslash)

    while let Some(raw_line) = lines_iter.next().map(|l| {
        // CRLF tolerance: strip a trailing \r (counting still by physical lines)
        l.strip_suffix('\r').unwrap_or(l)
    }) {
        physical_line += 1;
        let line = pending.take().unwrap_or_default() + raw_line;
        let line_no = physical_line;

        // Inside a triple-quoted string: only look for the closing quote (indent/brackets are never judged)
        if let Some(quote) = triple_quote {
            if let Some(close_col) = find_close_triple(&line, quote) {
                // Content after the string on the same line — scanned as a plain segment; a new triple quote re-enters string state
                triple_quote =
                    scan_segment(&line[close_col + 3..], line_no, &mut brackets, &mut reasons);
            }
            continue;
        }

        // Continuation line (trailing backslash): merge first, then scan — this physical line is not judged, it merges into the next;
        // otherwise a backslash-continued string like `'abc \` gets misjudged as unterminated.
        // A backslash at the end of a comment line is not a continuation (Python rule): merging it hides the next line's
        // brackets inside the comment (`# path C:\dir\` + `foo = (` → falsely judged unclosed).
        if line.ends_with('\\') && comment_start(&line).is_none() {
            pending = Some(line[..line.len() - 1].to_string());
            continue;
        }

        // Line-start indent judgment (blank line / comment-only line / unclosed bracket / previous line continuation → not judged)
        let trimmed_start = line.len() - line.trim_start_matches([' ', '\t']).len();
        let indent = &line[..trimmed_start];
        let rest = &line[trimmed_start..];
        let is_blank = rest.is_empty();
        let is_comment = rest.starts_with('#');
        let in_brackets = !brackets.is_empty();
        if !is_blank && !is_comment && !in_brackets {
            if !indent.is_empty() {
                // Tone check: tab/space mixing (mixed within one line or a cross-line tone switch are both blocked)
                let has_space = indent.contains(' ');
                let has_tab = indent.contains('\t');
                if has_space && has_tab {
                    reasons.push(format!("mixed-indent at line {line_no}"));
                } else {
                    let this_char = if has_tab { '\t' } else { ' ' };
                    match indent_char {
                        None => indent_char = Some(this_char),
                        Some(prev) if prev != this_char => {
                            reasons.push(format!("mixed-indent at line {line_no}"));
                        }
                        _ => {}
                    }
                }
                // dedent consistency: the indent prefix must hit one of the existing levels (or enter the stack as a new deeper indent)
                if !levels.iter().any(|lvl| lvl == indent) {
                    // A new level is legal iff it is deeper than the current deepest level (an extension);
                    // otherwise = dedent to a level that never existed = bad
                    let deepest = levels.last().map(|s| s.len()).unwrap_or(0);
                    if indent.len() < deepest {
                        reasons.push(format!("inconsistent-dedent at line {line_no}"));
                    } else {
                        levels.push(indent.to_string());
                    }
                } else {
                    // Back to an existing level: deeper levels pop off the stack
                    while levels.last().map(|s| s.as_str()) != Some(indent) {
                        levels.pop();
                    }
                }
            } else if !levels.is_empty() {
                // Non-blank line at column zero: all levels pop off the stack
                levels.clear();
            }
        }
        if !is_blank && !is_comment {
            // Line body scan (brackets/quotes; a quote opening a triple-quoted string sets the state) — an unclosed bracket / continuation
            // only skips the indent judgment; the line body is still scanned (brackets balance across lines).
            triple_quote = scan_segment(rest, line_no, &mut brackets, &mut reasons);
        }
    }

    if triple_quote.is_some() {
        reasons.push("unterminated-string at EOF".to_string());
    }
    for (open, line_no) in brackets {
        reasons.push(format!("unclosed-bracket '{open}' from line {line_no}"));
    }

    SyntaxGateResult {
        ok: reasons.is_empty(),
        reasons,
    }
}

/// Segment scan: only bracket balancing and unterminated-string location (indent judgment is not this face).
/// Byte-index advance (ASCII quote/bracket/backslash semantics can be handled per byte).
/// Returns `Some(quote)` = a triple-quoted string opened and left unclosed in the segment (opening quote byte; the caller must set triple-quote state).
/// When a triple-quoted string opens in the segment and closes on the same line (same quote char tail) it does not count as an open string: scan past the closing
/// quote and continue — single-line docstrings (`"""Doc."""`) are the most common legal form; the old logic treated them all
/// as "open strings" and misjudged unterminated at EOF (a false NO = starved indexing).
fn scan_segment(
    segment: &str,
    line_no: usize,
    brackets: &mut Vec<(char, usize)>,
    reasons: &mut Vec<String>,
) -> Option<u8> {
    let bytes = segment.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        match b {
            b'#' => return None,
            b'\\' => {
                i += 2;
            }
            b'\'' | b'"' => {
                let triple = bytes.get(i + 1) == Some(&b) && bytes.get(i + 2) == Some(&b);
                if triple {
                    // Same-line close (same quote char, escapes honored) ends
                    // the string here; only an unclosed one stays open.
                    match find_close_triple_from(bytes, i + 3, b) {
                        Some(close) => i = close + 3,
                        None => return Some(b),
                    }
                    continue;
                }
                let mut probe = i + 1;
                let mut closed = false;
                while probe < bytes.len() {
                    if bytes[probe] == b'\\' {
                        probe += 2;
                        continue;
                    }
                    if bytes[probe] == b {
                        closed = true;
                        break;
                    }
                    probe += 1;
                }
                if !closed {
                    reasons.push(format!("unterminated-string at line {line_no}"));
                    return None;
                }
                i = probe + 1;
            }
            b'(' | b'[' | b'{' => {
                brackets.push((b as char, line_no));
                i += 1;
            }
            b')' | b']' | b'}' => {
                let expect = match b {
                    b')' => '(',
                    b']' => '[',
                    _ => '{',
                };
                match brackets.last() {
                    Some((open, _)) if *open == expect => {
                        brackets.pop();
                    }
                    Some((open, open_line)) => {
                        let want = match open {
                            '(' => ')',
                            '[' => ']',
                            _ => '{',
                        };
                        reasons.push(format!(
                            "unbalanced-bracket at line {line_no} (expected '{want}' for line {open_line})"
                        ));
                        brackets.pop();
                    }
                    None => {
                        reasons.push(format!("unbalanced-bracket at line {line_no}"));
                    }
                }
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }
    None
}

/// Find the closing of a triple-quoted string opened with `quote` on the line (same quote char `'''`/`"""`, escapes respected);
/// returns the starting byte position. A triple of the other quote char is string body content, not a closer.
fn find_close_triple(line: &str, quote: u8) -> Option<usize> {
    find_close_triple_from(line.as_bytes(), 0, quote)
}

/// Find a `quote` triple in `bytes` starting at `from` (backslash escapes respected); returns the starting byte position.
fn find_close_triple_from(bytes: &[u8], from: usize, quote: u8) -> Option<usize> {
    let mut i = from;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == quote && bytes.get(i + 1) == Some(&quote) && bytes.get(i + 2) == Some(&quote)
        {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Byte position of the first "outside-string" `#` on the line (`#` inside strings does not count); `None` if absent.
/// A string (including triple-quoted) opened and left unclosed on the line → `None`: string body content is not judged as a comment.
fn comment_start(line: &str) -> Option<usize> {
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        match b {
            b'\\' => i += 2,
            b'#' => return Some(i),
            b'\'' | b'"' => {
                let triple = bytes.get(i + 1) == Some(&b) && bytes.get(i + 2) == Some(&b);
                let end = if triple {
                    find_close_triple_from(bytes, i + 3, b).map(|close| close + 3)
                } else {
                    let mut probe = i + 1;
                    let mut end = None;
                    while probe < bytes.len() {
                        if bytes[probe] == b'\\' {
                            probe += 2;
                            continue;
                        }
                        if bytes[probe] == b {
                            end = Some(probe + 1);
                            break;
                        }
                        probe += 1;
                    }
                    end
                };
                i = end?;
            }
            _ => i += 1,
        }
    }
    None
}

pub fn register(reg: &mut RpcRegistry) {
    reg.register("$/kode/syntax/gate", syntax_gate_handler);
}

/// `$/kode/syntax/gate` bridge: {text} → {ok, reasons}. A missing text returns Err honestly.
fn syntax_gate_handler(params: Value) -> Result<Value, String> {
    let text = params
        .get("text")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "syntaxGate: text (string) required".to_string())?;
    let result = syntax_gate(text);
    Ok(json!({ "ok": result.ok, "reasons": result.reasons }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_healthy_python() {
        let src = "class Avatar(object):\n    def __init__(self):\n        self.x = [1, 2, {'k': (1, 2)}]\n        s = \"tricky '\\\" quote\"\n";
        let result = syntax_gate(src);
        assert!(result.ok, "reasons={:?}", result.reasons);
    }

    #[test]
    fn accepts_triple_string_with_brackets_inside() {
        let src = "def f():\n    doc = '''\n    ))))((({{{  [[[\n    not code at all\n    '''\n    return doc\n";
        assert!(syntax_gate(src).ok);
    }

    #[test]
    fn accepts_multiline_bracket_continuation() {
        let src = "values = [\n    1,\n        2,  # 括号内缩进随意\n]\n";
        assert!(syntax_gate(src).ok);
    }

    #[test]
    fn rejects_unclosed_bracket() {
        let result = syntax_gate("def f(:\n    pass\n");
        assert!(!result.ok);
        assert!(result.reasons.iter().any(|r| r.contains("bracket")));
    }

    #[test]
    fn rejects_mismatched_bracket() {
        let result = syntax_gate("x = (1, 2]\n");
        assert!(!result.ok);
        assert!(result
            .reasons
            .iter()
            .any(|r| r.contains("unbalanced-bracket")));
    }

    #[test]
    fn rejects_unterminated_string() {
        let result = syntax_gate("x = 'abc\n");
        assert!(!result.ok);
        assert!(result
            .reasons
            .iter()
            .any(|r| r.contains("unterminated-string")));
    }

    #[test]
    fn rejects_unterminated_triple_string() {
        let result = syntax_gate("doc = '''\nstuff\n");
        assert!(!result.ok);
        assert!(result
            .reasons
            .iter()
            .any(|r| r.contains("unterminated-string")));
    }

    #[test]
    fn rejects_mixed_indent() {
        let result = syntax_gate("if True:\n    x = 1\n\ty = 2\n");
        assert!(!result.ok);
        assert!(result.reasons.iter().any(|r| r.contains("mixed-indent")));
    }

    #[test]
    fn rejects_inconsistent_dedent() {
        // dedent to 2 spaces (a level that never existed) = bad
        let result = syntax_gate("def f():\n        x = 1\n  y = 2\n");
        assert!(!result.ok);
        assert!(result
            .reasons
            .iter()
            .any(|r| r.contains("inconsistent-dedent")));
    }

    #[test]
    fn accepts_escaped_quotes_and_comments() {
        let src = "s = 'it\\'s fine'  # comment with ( unbalanced\n";
        assert!(syntax_gate(src).ok);
    }

    #[test]
    fn accepts_backslash_continuation_odd_indent() {
        // The line after a continuation line (trailing backslash) gets no indent judgment
        let src = "total = 1 + \\\n        2\n";
        assert!(syntax_gate(src).ok);
    }

    #[test]
    fn handler_requires_text() {
        let err = syntax_gate_handler(json!({})).unwrap_err();
        assert!(err.contains("text"));
    }

    #[test]
    fn handler_roundtrip() {
        let out = syntax_gate_handler(json!({ "text": "x = (" })).unwrap();
        assert_eq!(out["ok"], false);
        assert!(!out["reasons"].as_array().unwrap().is_empty());
    }

    #[test]
    fn indent_mixed_dedent_pop_and_flush_clear_faces() {
        // space+tab mixed within one line → mixed-indent.
        let mixed = syntax_gate("x = 1\n \ty = 2\n");
        assert!(!mixed.ok, "reasons={:?}", mixed.reasons);
        assert!(mixed
            .reasons
            .iter()
            .any(|r| r.contains("mixed-indent at line 2")));
        // Back to an existing level: deeper levels pop off, a legal dedent.
        let dedent = syntax_gate("if a:\n    b = 1\n    if c:\n        d = 2\n    e = 5\n");
        assert!(dedent.ok, "reasons={:?}", dedent.reasons);
        // Non-blank line at column zero: all levels cleared off the stack.
        let flush = syntax_gate("x = 1\n    y = 2\nz = 3\n");
        assert!(flush.ok, "reasons={:?}", flush.reasons);
    }

    #[test]
    fn bracket_mismatch_maps_expected_and_empty_stack_closer() {
        // A mismatched closer maps the expected char from the opener (here [ opened on (, expecting ']').
        let mismatched = syntax_gate("([)]\n");
        assert!(!mismatched.ok);
        assert!(mismatched
            .reasons
            .iter()
            .any(|r| r.contains("(expected ']' for line 1)")));
        // Closer on an empty stack: a bare report without the (expected tail.
        let orphan = syntax_gate("x = )\n");
        assert!(!orphan.ok);
        assert!(orphan
            .reasons
            .iter()
            .any(|r| r == "unbalanced-bracket at line 1"));
    }

    #[test]
    fn string_reopen_after_close_code_backslash_and_body_escape() {
        // After a triple-quote close, a new triple quote opens on the same line → back into triple-quote state, overall still balanced.
        let reopen = syntax_gate("a = \"\"\"text\nend\"\"\" b = \"\"\"\ntail\n\"\"\"\n");
        assert!(reopen.ok, "reasons={:?}", reopen.reasons);
        // A backslash outside a string: the byte pair is skipped, no effect on balancing.
        let code_bs = syntax_gate("a = 1 \\ 2\n");
        assert!(code_bs.ok, "reasons={:?}", code_bs.reasons);
        // Inside a triple-quoted body, escape pairs are skipped before the closing quote is recognized.
        let body_esc = syntax_gate("a = \"\"\"\nsay(\\\"hi\\\")\n\"\"\"\n");
        assert!(body_esc.ok, "reasons={:?}", body_esc.reasons);
    }

    #[test]
    fn accepts_single_line_triple_quoted_strings() {
        // Docstrings are the most common legal form; an opening triple that
        // closes on the same line is a balanced string, not an open one.
        let docstrings = syntax_gate(
            "\"\"\"Module doc.\"\"\"\nimport base\n\nclass Avatar(object):\n    \"\"\"Class doc.\"\"\"\n\n    def f(self):\n        \"\"\"Doc with ( bracket and ' quote.\"\"\"\n        return 1\n",
        );
        assert!(docstrings.ok, "reasons={:?}", docstrings.reasons);
        // Code after a same-line close is still scanned: an unclosed bracket
        // behind the string is reported, a balanced one is not.
        let unclosed = syntax_gate("x = \"\"\"a\"\"\" + (\n");
        assert!(!unclosed.ok);
        assert!(unclosed
            .reasons
            .iter()
            .any(|r| r.contains("unclosed-bracket")));
        assert!(syntax_gate("x = \"\"\"a\"\"\" + (1, 2)\n").ok);
        // Concatenation and the other quote char.
        assert!(syntax_gate("x = '''a''' \"\"\"b\"\"\"\n").ok);
        // Six quotes = empty string; seven = body quote then a dangling quote
        // (Python rejects both four and seven; six is legal).
        assert!(syntax_gate("x = \"\"\"\"\"\"\n").ok, "empty triple string");
        let seven = syntax_gate("x = \"\"\"\"\"\"\"\n");
        assert!(!seven.ok, "reasons={:?}", seven.reasons);
    }

    #[test]
    fn triple_body_only_closes_on_own_quote_char() {
        // The other quote char's triple is body content, never a closer.
        let multi_line = syntax_gate("x = \"\"\"\n''' still body\n\"\"\"\n");
        assert!(multi_line.ok, "reasons={:?}", multi_line.reasons);
        assert!(syntax_gate("x = \"\"\"'''\"\"\"\n").ok);
        assert!(syntax_gate("x = '''\"\"\"'''\n").ok);
        // Raw string: a backslash still defers the closer (Python: unterminated).
        let raw = syntax_gate("x = r\"\"\"a\\\"\"\"\n");
        assert!(!raw.ok, "reasons={:?}", raw.reasons);
        // Four quotes: body starts with a quote char and the string stays open.
        let four = syntax_gate("x = \"\"\"\"\n");
        assert!(!four.ok, "reasons={:?}", four.reasons);
    }

    #[test]
    fn trailing_backslash_in_comment_is_not_a_continuation() {
        // Python: a backslash ending a comment does not join the next line.
        // Joining it would hide the next line's brackets inside the comment.
        let src = "# path C:\\dir\\\nfoo = (\n    1,\n)\n";
        let result = syntax_gate(src);
        assert!(result.ok, "reasons={:?}", result.reasons);
        // A `#` inside a string is content, so the backslash there is still a
        // continuation (merged before scanning, string stays balanced).
        let in_string = syntax_gate("value = '# not a comment \\\n    tail'\n");
        assert!(in_string.ok, "reasons={:?}", in_string.reasons);
        // Code backslash continuation keeps working.
        assert!(syntax_gate("total = (1 + \\\n    2)\n").ok);
    }
}
