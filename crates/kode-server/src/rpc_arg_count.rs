//! rpcArgCount diagnostic lexical counting face (AUDIT-005 B2 lane batch 8, IDE-LINT-008/KBE-PY-009
//! user order 2026-11-06): TS supplies the call-site discovery face (findPythonReceiverCalls walks masked text,
//! column offsets unchanged) + a semantic gate (mapping.methods declaration reconciliation/segment matching/star params; message rendering stays
//! with TS as the single source); Rust only does a verbatim port of `countCallArguments` — **the raw text** carries its own string/
//! comment lexical states (commas/brackets/stars inside strings don't count, comments run to end of line, top-level commas are argument separators),
//! a bracket stack counts across lines; star argument/unclosed bracket/non-'(' after name → null (unknown, TS does not report).
//! UTF-16 code unit base; `\s` = the full JS class (batch 7 crlf/js-space parity convention: NBSP/full-width space
//! both count as whitespace); line splitting = `split(/\r?\n/)` semantics (strip only a \r directly before \n, a lone trailing \r
//! on the last line is kept — in this counting face a trailing \r is whitespace and indistinguishable, keeping it is the faithful implementation). Response
//! {counts:[u64|null]} is aligned with the calls order (unknown=null is a legal face, not an error).

use serde::Deserialize;
use serde_json::Value;

use crate::rpc::RpcRegistry;

pub fn register(reg: &mut RpcRegistry) {
    reg.register("$/kode/lint/analyzeRpcArgCount", analyze_rpc_arg_count);
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct RpcArgCountParams {
    /// Raw text (the counting face carries its own lexical state; the discovery face's masked coordinates align at the same positions in the raw text)
    text: String,
    /// TS discovery-face call sites (structural subset; the order is the alignment order for counts)
    calls: Vec<CallItem>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct CallItem {
    line: usize,
    character: usize,
    method_name: String,
}

#[derive(serde::Serialize)]
struct RpcArgCountReport {
    counts: Vec<Option<u64>>,
}

fn analyze_rpc_arg_count(params: Value) -> Result<Value, String> {
    let params: RpcArgCountParams =
        serde_json::from_value(params).map_err(|err| err.to_string())?;
    let lines = split_lines(&params.text);
    let counts = params
        .calls
        .iter()
        .map(|call| {
            let method: Vec<u16> = call.method_name.encode_utf16().collect();
            count_call_arguments(&lines, call.line, call.character, &method)
        })
        .collect();
    let report = RpcArgCountReport { counts };
    serde_json::to_value(report).map_err(|err| err.to_string())
}

/// In-line regex `\s` full class (JS spec, batch 7 js-space parity convention; a narrow ASCII class would
/// diverge from TS on NBSP/full-width indentation)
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

/// Line split = TS `split(/\r?\n/)` (strip only one \r directly before \n; the last line has no \n, a trailing \r is kept;
/// a lone \r within a line is kept)
fn split_lines(text: &str) -> Vec<Vec<u16>> {
    let all: Vec<u16> = text.encode_utf16().collect();
    let mut lines: Vec<Vec<u16>> = Vec::new();
    let mut current: Vec<u16> = Vec::new();
    for &code in &all {
        if code == 10 {
            let mut line = std::mem::take(&mut current);
            if line.last() == Some(&0x0D) {
                line.pop();
            }
            lines.push(line);
        } else {
            current.push(code);
        }
    }
    lines.push(current);
    lines
}

/// Triple-quote check (TS `text.startsWith(q.repeat(3), col)`)
fn starts_with_triple(text: &[u16], at: usize, q: u16) -> bool {
    at + 3 <= text.len() && text[at] == q && text[at + 1] == q && text[at + 2] == q
}

/// Verbatim port of TS countCallArguments: find '(' on the same line after the name (another non-whitespace token appearing first →
/// unknown shape); bracket-close symbol stack (the call's own '(' is the root and is not pushed); when the stack is empty, a seen ')' closes and returns,
/// a seen comma segments the count; string state (quote-delimited, an escape swallows the next char, a triple quote exits over 3 cells);
/// '#' comments run to end of line; a leading '*' in a segment → unpack/collect is undecidable; unclosed at end of file → None.
fn count_call_arguments(
    lines: &[Vec<u16>],
    line: usize,
    character: usize,
    method: &[u16],
) -> Option<u64> {
    let name_end = character + method.len();
    let first_line: &[u16] = lines.get(line).map(|v| v.as_slice()).unwrap_or(&[]);

    // Find '(' on the same line after the method name; another non-whitespace token appearing first → unknown shape, unknown
    let mut open_paren = None;
    for (i, &ch) in first_line.iter().enumerate().skip(name_end) {
        if ch == 0x28 {
            open_paren = Some(i);
            break;
        }
        if !is_regex_space(ch) {
            return None;
        }
    }
    let open_paren = open_paren?;

    let mut count: u64 = 0;
    // Bracket-close symbol stack: the call's own '(' is the root (not pushed), only nested ( [ { inside it are pushed;
    // a ')' seen while the stack is empty is the call close; a comma seen while the stack is empty is a top-level argument separator.
    let mut closer_stack: Vec<u16> = Vec::new();
    let mut at_segment_start = true; // Segment start (after a bracket/after a comma)
    let mut segment_has_star = false; // A '*' at segment start → unpack/collect, count is undecidable
    let mut segment_has_code = false; // Argument content within a segment (before a comma)
    let mut in_string: Option<u16> = None; // String delimiter quote; None = not in a string
    let mut triple_string = false;

    for (line_idx, line_text) in lines.iter().enumerate().skip(line) {
        let text: &[u16] = line_text;
        let mut col = if line_idx == line { open_paren + 1 } else { 0 };
        while col < text.len() {
            let ch = text[col];
            // String state: every character inside quotes is not counted (commas/brackets/stars/comment markers included)
            if let Some(q) = in_string {
                if ch == 0x5C {
                    col += 2; // An escape swallows the next character
                    continue;
                }
                if triple_string {
                    if starts_with_triple(text, col, q) {
                        in_string = None;
                        triple_string = false;
                        col += 2; // Together with the +1 at the loop tail, nets a 3-cell jump (the triple quote exits as a whole)
                    }
                } else if ch == q {
                    in_string = None;
                }
                col += 1;
                continue;
            }
            // A quote enters string state (the whole string is one argument's content, internal commas are not expanded)
            if ch == 0x22 || ch == 0x27 {
                triple_string = starts_with_triple(text, col, ch);
                in_string = Some(ch);
                if closer_stack.is_empty() {
                    segment_has_code = true;
                    at_segment_start = false;
                }
                if triple_string {
                    col += 3;
                } else {
                    col += 1;
                }
                continue;
            }
            // Comment: to end of line (scanning resumes at the next line start)
            if ch == 0x23 {
                break;
            }
            if closer_stack.is_empty() {
                if ch == 0x29 {
                    if segment_has_star {
                        return None;
                    }
                    if segment_has_code {
                        count += 1;
                    }
                    return Some(count);
                }
                if ch == 0x2C {
                    if segment_has_star {
                        return None;
                    }
                    if segment_has_code {
                        count += 1;
                    }
                    at_segment_start = true;
                    segment_has_star = false;
                    segment_has_code = false;
                    col += 1;
                    continue;
                }
                // A nested structure counts as one argument's content in full; stars inside a segment do not affect the outer count
                if ch == 0x28 {
                    closer_stack.push(0x29);
                    segment_has_code = true;
                    at_segment_start = false;
                    col += 1;
                    continue;
                }
                if ch == 0x5B {
                    closer_stack.push(0x5D);
                    segment_has_code = true;
                    at_segment_start = false;
                    col += 1;
                    continue;
                }
                if ch == 0x7B {
                    closer_stack.push(0x7D);
                    segment_has_code = true;
                    at_segment_start = false;
                    col += 1;
                    continue;
                }
                if ch == 0x2A && at_segment_start {
                    segment_has_star = true;
                    col += 1;
                    continue;
                }
                if !is_regex_space(ch) {
                    segment_has_code = true;
                    at_segment_start = false;
                }
                col += 1;
                continue;
            }
            // Nesting depth >0: only track bracket pairing, does not participate in top-level argument counting
            let top = *closer_stack.last().expect("stack checked non-empty");
            if ch == top {
                closer_stack.pop();
            } else if ch == 0x28 {
                closer_stack.push(0x29);
            } else if ch == 0x5B {
                closer_stack.push(0x5D);
            } else if ch == 0x7B {
                closer_stack.push(0x7D);
            }
            col += 1;
        }
    }
    None // '(' unclosed to end of file: unknown shape, unknown
}

// ---- Unit tests -----------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const P: &str = "self.cell.";

    fn count(text: &str, line: usize, character: usize, method: &str) -> Option<u64> {
        let lines = split_lines(text);
        count_call_arguments(
            &lines,
            line,
            character,
            method.encode_utf16().collect::<Vec<u16>>().as_slice(),
        )
    }

    fn count_first(text: &str, method: &str) -> Option<u64> {
        count(text, 0, P.len(), method)
    }

    #[test]
    fn basic_top_level_comma_counting() {
        assert_eq!(count_first("self.cell.foo()", "foo"), Some(0));
        assert_eq!(count_first("self.cell.foo(1)", "foo"), Some(1));
        assert_eq!(count_first("self.cell.foo(1, 2)", "foo"), Some(2));
        assert_eq!(count_first("self.cell.foo( 1 , 2 , 3 )", "foo"), Some(3));
        assert_eq!(count_first("self.cell.foo(1,)", "foo"), Some(1)); // Trailing commas are not double counted
    }

    #[test]
    fn shape_failures_are_null() {
        // No '(' after the name / another token appears first after the name / no bracket at end of line
        assert_eq!(count_first("self.cell.foo", "foo"), None);
        assert_eq!(count_first("self.cell.foo x(1)", "foo"), None);
        assert_eq!(count("x\nself.cell.foo", 1, P.len(), "foo"), None);
        // Line number out of range (empty-line stand-in, same as TS's ?? '' convention)
        assert_eq!(count("", 3, 0, "foo"), None);
    }

    #[test]
    fn whitespace_before_paren_ok() {
        assert_eq!(count_first("self.cell.foo (1, 2)", "foo"), Some(2));
    }

    #[test]
    fn star_argument_is_undecidable() {
        assert_eq!(count_first("self.cell.foo(*args)", "foo"), None);
        assert_eq!(count_first("self.cell.foo(1, *kw)", "foo"), None);
        assert_eq!(count_first("self.cell.foo(**kw)", "foo"), None);
        // Binary multiplication stars do not trigger (not at segment start)
        assert_eq!(count_first("self.cell.foo(a * b)", "foo"), Some(1));
    }

    #[test]
    fn strings_do_not_count_separators() {
        assert_eq!(count_first("self.cell.foo(\"a,b\", 2)", "foo"), Some(2));
        assert_eq!(count_first("self.cell.foo(\"(x)\")", "foo"), Some(1));
        assert_eq!(count_first("self.cell.foo('a\\'b', 1)", "foo"), Some(2));
        assert_eq!(
            count_first("self.cell.foo(\"\"\"a,b(c)\"\"\", 1)", "foo"),
            Some(2)
        );
    }

    #[test]
    fn comments_break_line_but_scan_continues() {
        // Comment then newline, scanning continues: foo(1, # c\n 2) counts 2
        assert_eq!(count_first("self.cell.foo(1, # c\n 2)", "foo"), Some(2));
        assert_eq!(count_first("self.cell.foo(1, 2) # , 3", "foo"), Some(2));
    }

    #[test]
    fn nested_brackets_count_as_one_argument() {
        assert_eq!(count_first("self.cell.foo([1, 2], (a, b))", "foo"), Some(2));
        assert_eq!(count_first("self.cell.foo(f(1, 2), 3)", "foo"), Some(2));
        assert_eq!(count_first("self.cell.foo({\"k\": 1})", "foo"), Some(1));
    }

    #[test]
    fn cross_line_and_unclosed() {
        assert_eq!(
            count("x = self.cell.foo(\n  1,\n  2\n)", 0, P.len() + 4, "foo"),
            Some(2)
        );
        assert_eq!(count("x = self.cell.foo(1,", 0, P.len() + 4, "foo"), None);
    }

    #[test]
    fn crlf_lines_count_same() {
        assert_eq!(count("self.cell.foo(1,\r\n 2)", 0, P.len(), "foo"), Some(2));
    }

    #[test]
    fn second_line_call_counts() {
        // Second-line call site: line number offset parses correctly (first-line content does not interfere)
        let text = "self.cell.a(1)\nself.cell.b(1, 2)\n";
        assert_eq!(count(text, 1, P.len(), "b"), Some(2));
    }

    #[test]
    fn report_shape_serializes_nulls() {
        let report = RpcArgCountReport {
            counts: vec![Some(2), None],
        };
        let encoded = serde_json::to_value(&report).unwrap();
        assert_eq!(encoded["counts"], json!([2, null]));
    }

    #[test]
    fn rpc_entry_round_trip_and_bad_shape_is_error() {
        // RPC entry direct call: a well-formed round trip aligns counts with the calls order; non-object params Err.
        let ok = analyze_rpc_arg_count(json!({
            "text": "self.cell.foo(1, 2)\n",
            "calls": [
                {"line": 0, "character": 10, "methodName": "foo"},
                {"line": 5, "character": 10, "methodName": "bar"}
            ]
        }))
        .expect("ok entry");
        assert_eq!(ok["counts"][0], json!(2));
        // Line number out of range: empty-line stand-in, no '(' after the name → null (unknown, not an error)
        assert_eq!(ok["counts"][1], json!(null));
        assert!(analyze_rpc_arg_count(json!(7)).is_err());
    }

    #[test]
    fn star_segment_then_top_level_comma_is_null() {
        // Top-level comma after a star segment: unpack count is undecidable, null directly inside the comma arm
        //(unlike the null path of a closing bracket after a star segment).
        assert_eq!(count_first("self.cell.foo(*a, 1)", "foo"), None);
    }

    #[test]
    fn nested_opens_at_depth_push_matching_closers() {
        // The three opener kinds at depth >0 each push their paired closer (a first-level opener takes the depth-0 arm,
        // only a second-level opener enters the depth >0 push stack); paired closers pop, and top-level counting is unaffected by
        // commas/brackets inside the nesting.
        assert_eq!(count_first("self.cell.foo(bar(baz(1, 2)))", "foo"), Some(1));
        assert_eq!(count_first("self.cell.foo(bar(baz[1, 2]))", "foo"), Some(1));
        assert_eq!(count_first("self.cell.foo(bar(baz{1, 2}))", "foo"), Some(1));
    }
}
