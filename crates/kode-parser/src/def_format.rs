//! `.def` native formatting core (KODE-SYN-006; for the evaluation verdict see
//! docs/design/def-formatter-evaluation.md option B).
//!
//! Pure-function core: kode-parser's exact span tree -> line-based rendering -> a minimal line-level edit set.
//! Zero third-party dependencies (iron rule, same as the crate header comment), never panics on any input.
//!
//! Rules (first version):
//! - **Indent by depth** (default 4 spaces, the official KBEngine `.def` template convention);
//! - **Semantically meaningful value text is rewritten byte-for-byte by span**: attribute values keep their original quote form (single/double/
//!   unquoted each keep their shape), entities are not re-encoded after decoding;
//! - **Comments / CDATA / processing instructions / declarations preserved byte-for-byte as a whole** (first-line indent normalized, block body verbatim);
//! - **Pseudo-comment lines (`#` at line start) preserved verbatim** - the mask function turns such lines into whitespace, so in the
//!   parse tree they hide in the whitespace of text nodes; this core classifies by raw bytes and never drops them as whitespace;
//! - **Conservative blank-line squeezing**: runs of blank lines squeeze to one; the structural newlines at block start/end produce no blank lines;
//! - **Safe fallback**: any parse diagnostic (incomplete XML is the norm in a live editor) -> zero edits,
//!   never a partial rewrite; a render byte-for-byte identical to the source -> zero edits.
//!
//! Idempotent: running it again on already-formatted text returns zero edits (see tests/def_format_units.rs).

use crate::diag::Span;
use crate::xml::{self, Document, NodeData};

/// Formatting rule set (the first version has only the indent size; the other rules are fixed in this core, see the module header).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DefFormatOptions {
    /// Number of spaces per indent level.
    pub indent_size: usize,
}

impl Default for DefFormatOptions {
    fn default() -> Self {
        DefFormatOptions { indent_size: 4 }
    }
}

/// One edit: `[start, end)` is a byte range on the **original text** (`start == end` means a pure insertion).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefFormatEdit {
    pub start: usize,
    pub end: usize,
    pub text: String,
}

/// Render product (shared by the formatting entry point and tests): with parse diagnostics -> the input is returned as-is.
pub fn format_def_text(text: &str, options: &DefFormatOptions) -> String {
    let doc = xml::parse(text, true);
    if !doc.diagnostics.is_empty() {
        return text.to_string();
    }
    render_document(&doc, text, options)
}

/// One parse, two uses: the edit set + the parse diagnostic count (single parse, not counted twice).
///
/// `diagnostics` lets callers honestly split "zero edits" into two cases: **already formatted**
/// (0 diagnostics, 0 edits) vs **failed to parse, safe fallback** (nonzero diagnostics, 0 edits) - the latter must
/// surface the information on the editing face, not stay silent as "nothing to format".
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefFormatReport {
    pub edits: Vec<DefFormatEdit>,
    pub diagnostics: usize,
}

pub fn format_def_report(text: &str, options: &DefFormatOptions) -> DefFormatReport {
    let doc = xml::parse(text, true);
    let diagnostics = doc.diagnostics.len();
    let edits = if doc.diagnostics.is_empty() {
        let formatted = render_document(&doc, text, options);
        if formatted == text {
            Vec::new()
        } else {
            line_edits(text, &formatted)
        }
    } else {
        Vec::new()
    };
    DefFormatReport { edits, diagnostics }
}

/// Minimal edit set: replace the `[start, end)` range with `text`. Empty = no change (already formatted/safe fallback).
pub fn format_def_edits(text: &str, options: &DefFormatOptions) -> Vec<DefFormatEdit> {
    format_def_report(text, options).edits
}

/// The whole renderer: root node sequence -> line item sequence, output normalized to LF with a single trailing newline.
fn render_document(doc: &Document, orig: &str, options: &DefFormatOptions) -> String {
    let mut renderer = Renderer {
        doc,
        orig,
        out: String::new(),
        pending_blank: false,
        options,
    };
    for &node in &doc.roots {
        renderer.render_node(node, 0);
    }
    renderer.out
}

struct Renderer<'a> {
    doc: &'a Document,
    /// Raw text: the mask is strictly the same length, so spans hold byte-for-byte against the original file (pseudo-comments rely on it for verbatim rewrite).
    orig: &'a str,
    out: String,
    /// Pending blank line (at most one after squeezing); emitted as one blank line before the next line item.
    pending_blank: bool,
    options: &'a DefFormatOptions,
}

impl Renderer<'_> {
    fn indent(&mut self, level: usize) {
        for _ in 0..level * self.options.indent_size {
            self.out.push(' ');
        }
    }

    /// Emit one line item: the pending blank line lands first, then indent + content + newline.
    fn emit_line(&mut self, level: usize, content: &str) {
        if self.pending_blank {
            self.out.push('\n');
            self.pending_blank = false;
        }
        self.indent(level);
        self.out.push_str(content);
        self.out.push('\n');
    }

    fn mark_blank(&mut self) {
        self.pending_blank = true;
    }

    /// Block-body primitives (comment/CDATA/PI/declaration): first-line indent normalized, block body copied byte-for-byte verbatim.
    fn emit_verbatim(&mut self, raw: &str, depth: usize) {
        if self.pending_blank {
            self.out.push('\n');
            self.pending_blank = false;
        }
        self.indent(depth);
        let body = raw.strip_suffix('\n').unwrap_or(raw);
        let body = body.strip_suffix('\r').unwrap_or(body);
        self.out.push_str(body);
        self.out.push('\n');
    }

    fn render_node(&mut self, idx: usize, depth: usize) {
        match &self.doc.nodes[idx].data {
            NodeData::Element(_) => self.render_element(idx, depth),
            NodeData::Text { span, .. } => self.render_text(slice_text(self.orig, *span), depth),
            NodeData::Comment { span }
            | NodeData::ProcessingInstruction { span }
            | NodeData::Declaration { span } => {
                self.emit_verbatim(slice_text(self.orig, *span), depth)
            }
            NodeData::Cdata { span, .. } => self.emit_verbatim(slice_text(self.orig, *span), depth),
        }
    }

    fn render_element(&mut self, idx: usize, depth: usize) {
        let e = self.doc.element(idx);
        let mut open = String::new();
        open.push('<');
        open.push_str(&e.name);
        let bytes = self.orig.as_bytes();
        for attr in &e.attributes {
            open.push(' ');
            open.push_str(&attr.name);
            let before = if attr.value_span.start > 0 {
                bytes[attr.value_span.start - 1]
            } else {
                0
            };
            let after = bytes.get(attr.value_span.end).copied().unwrap_or(0);
            if (before == b'"' || before == b'\'') && before == after {
                // Quoted value: value bytes preserved verbatim (entities not re-encoded), quotes keep their original form
                open.push('=');
                open.push(before as char);
                open.push_str(slice_text(self.orig, attr.value_span));
                open.push(before as char);
            }
            // Valueless attribute / unquoted value / unclosed value quote: the parser side carries its own diagnostics ->
            // whole-document safe fallback (see format_def_text); these shapes never reach the render face.
        }

        // Line-item children present (element/comment/CDATA/PI) -> block mode; pure text can be single-lined
        let has_line_children = e
            .children
            .iter()
            .any(|&c| !matches!(self.doc.nodes[c].data, NodeData::Text { .. }));
        let mut text_raw = String::new();
        for &c in &e.children {
            if let NodeData::Text { span, .. } = &self.doc.nodes[c].data {
                text_raw.push_str(slice_text(self.orig, *span));
            }
        }
        let text_trim = text_raw.trim();
        let has_pseudo = self.content_has_pseudo_line(e.content_span);

        // Empty content (self-closing / whitespace-only content) is uniformly normalized to self-closing
        if !has_line_children && !has_pseudo && text_trim.is_empty() {
            self.emit_line(depth, &format!("{open}/>"));
            return;
        }
        // Single-line content: single-line it (no line crossing, no pseudo-comment lines, no line-item children)
        if !has_line_children && !has_pseudo && !text_trim.contains('\n') {
            self.emit_line(depth, &format!("{open}>{text_trim}</{}>", e.name));
            return;
        }
        // Block mode: open-tag line -> child line items -> close-tag line
        self.emit_line(depth, &format!("{open}>"));
        for &c in &e.children {
            match &self.doc.nodes[c].data {
                NodeData::Element(_) => self.render_element(c, depth + 1),
                NodeData::Text { span, .. } => {
                    self.render_text(slice_text(self.orig, *span), depth + 1)
                }
                other => self.emit_verbatim(slice_text(self.orig, node_span(other)), depth + 1),
            }
        }
        self.emit_line(depth, &format!("</{}>", e.name));
    }

    /// Text node -> line item sequence: pseudo-comment lines (`#` at line start, possibly with leading whitespace) kept verbatim;
    /// content lines trimmed (intra-line whitespace kept); blank lines squeezed - the newlines at the node's start/end are structural separators
    /// (producing no blank lines); blank-line runs between them squeeze to one.
    fn render_text(&mut self, raw: &str, depth: usize) {
        let mut blank_run = 0usize;
        let mut saw_item = false;
        for line in raw.split('\n') {
            if line.trim().is_empty() {
                blank_run += 1;
                continue;
            }
            let content = match pseudo_hash_col(line) {
                Some(col) => {
                    let body = &line[col..];
                    body.strip_suffix('\r').unwrap_or(body)
                }
                None => line.trim(),
            };
            // The first newline of the first blank-line run is structural (right after the previous line item), hence -1
            let blanks = if saw_item || blank_run == 0 {
                blank_run.min(1)
            } else {
                blank_run.saturating_sub(1).min(1)
            };
            if blanks > 0 {
                self.mark_blank();
            }
            blank_run = 0;
            saw_item = true;
            self.emit_line(depth, content);
        }
        // Trailing blank lines: the last newline belongs to the close tag/next line item, the rest squeeze to one
        if saw_item && blank_run >= 2 {
            self.mark_blank();
        }
        // Whitespace-only node (indent run between elements): both the first and last newlines are structural
        if !saw_item && blank_run >= 3 {
            self.mark_blank();
        }
    }

    /// Whether any line-start `#` lines exist within `content_span` (after masking they become whitespace, hiding in the
    /// text node; the render must preserve them verbatim, never dropping them as whitespace).
    fn content_has_pseudo_line(&self, span: Span) -> bool {
        let bytes = self.orig.as_bytes();
        let start = span.start.min(bytes.len());
        let end = span.end.min(bytes.len()).max(start);
        let mut line_start = start;
        while line_start < end {
            let mut i = line_start;
            while i < end && is_space(bytes[i]) {
                i += 1;
            }
            if i < end && bytes[i] == b'#' {
                return true;
            }
            while i < end && bytes[i] != b'\n' {
                i += 1;
            }
            line_start = i + 1;
        }
        false
    }
}

/// Slice the original text by span (clamped when out of range, no panic); the mask is strictly the same length, so this holds byte-for-byte against the original file.
fn slice_text(orig: &str, span: Span) -> &str {
    let start = span.start.min(orig.len());
    let end = span.end.min(orig.len()).max(start);
    &orig[start..end]
}

fn node_span(data: &NodeData) -> Span {
    match data {
        NodeData::Text { span, .. }
        | NodeData::Comment { span }
        | NodeData::Cdata { span, .. }
        | NodeData::ProcessingInstruction { span }
        | NodeData::Declaration { span } => *span,
        _ => Span::new(0, 0),
    }
}

fn is_space(b: u8) -> bool {
    b == b' ' || b == b'\t' || b == b'\r'
}

/// Line start (after leading whitespace) is `#` -> pseudo-comment line; returns the byte position of `#`.
fn pseudo_hash_col(line: &str) -> Option<usize> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && is_space(bytes[i]) {
        i += 1;
    }
    (i < bytes.len() && bytes[i] == b'#').then_some(i)
}

/// Minimal line-level edit set: common prefix/suffix lines bracket the differing middle; the middle gets a line-level LCS (size-bounded,
/// over the bound the whole segment becomes one edit - correctness unchanged, granularity coarser); the walk merges consecutive "delete+insert" runs into a single replacement.
/// The text side is sliced by line-start bytes, so ranges match bytes exactly (no extra newline is added even when the last line has none).
fn line_edits(orig: &str, new: &str) -> Vec<DefFormatEdit> {
    // Line = a byte chunk including the trailing newline (the last line without one stays as-is; empty text is one empty line) -
    // lines tile the text exactly; the trailing "newline or not" difference is honestly expressed as "replace that line".
    let a: Vec<&str> = orig.split_inclusive('\n').collect();
    let b: Vec<&str> = new.split_inclusive('\n').collect();
    let mut pre = 0;
    while pre < a.len() && pre < b.len() && a[pre] == b[pre] {
        pre += 1;
    }
    let mut suf = 0;
    while suf < a.len() - pre && suf < b.len() - pre && a[a.len() - 1 - suf] == b[b.len() - 1 - suf]
    {
        suf += 1;
    }
    let mid_a = &a[pre..a.len() - suf];
    let mid_b = &b[pre..b.len() - suf];
    if mid_a.is_empty() && mid_b.is_empty() {
        return Vec::new();
    }
    let a_starts = line_starts(&a, orig.len());
    let b_starts = line_starts(&b, new.len());
    let n = mid_a.len();
    let m = mid_b.len();
    if n.saturating_mul(m) > LCS_CELL_LIMIT {
        // Whole-segment single edit: the original line range `[pre, pre+n)` is fully replaced by the new lines (coarser granularity, same result)
        return match make_edit(
            &a_starts,
            orig,
            &b_starts,
            new,
            Some((pre, pre + n)),
            Some((pre, pre + m)),
        ) {
            Some(edit) => vec![edit],
            None => Vec::new(),
        };
    }
    let w = m + 1;
    let mut dp = vec![0u32; (n + 1) * (m + 1)];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i * w + j] = if mid_a[i] == mid_b[j] {
                dp[(i + 1) * w + j + 1] + 1
            } else {
                dp[i * w + j + 1].max(dp[(i + 1) * w + j])
            };
        }
    }
    let mut edits = Vec::new();
    let mut run_a: Option<(usize, usize)> = None;
    let mut run_b: Option<(usize, usize)> = None;
    let mut ai = 0usize;
    let mut bi = 0usize;
    while ai < n || bi < m {
        if ai < n && bi < m && mid_a[ai] == mid_b[bi] {
            if let Some(edit) =
                make_edit(&a_starts, orig, &b_starts, new, run_a.take(), run_b.take())
            {
                edits.push(edit);
            }
            ai += 1;
            bi += 1;
        } else {
            let go_del = ai < n && (bi >= m || dp[(ai + 1) * w + bi] >= dp[ai * w + bi + 1]);
            if go_del {
                let line = pre + ai;
                run_a = Some(extend(run_a.take(), line, line + 1));
                ai += 1;
            } else {
                let line = pre + bi;
                run_b = Some(extend(run_b.take(), line, line + 1));
                bi += 1;
            }
        }
    }
    if let Some(edit) = make_edit(&a_starts, orig, &b_starts, new, run_a.take(), run_b.take()) {
        edits.push(edit);
    }
    edits
}

/// LCS table size cap: when the product of the middle's two side line counts exceeds it, the whole segment becomes one edit (no O(n*m) memory blowup).
const LCS_CELL_LIMIT: usize = 1_000_000;

/// Line-start table + a trailing sentinel (`'\n'` is one byte, accumulated by line byte length; the sentinel pins the text length,
/// so no out-of-bounds when the last line lacks a newline).
fn line_starts(lines: &[&str], total: usize) -> Vec<usize> {
    let mut starts = Vec::with_capacity(lines.len() + 1);
    let mut acc = 0usize;
    for line in lines {
        starts.push(acc);
        acc += line.len();
    }
    starts.push(total);
    starts
}

/// Consecutive run start: begins at the first line number; later line numbers merge in (only the end extends).
fn extend(run: Option<(usize, usize)>, start: usize, end: usize) -> (usize, usize) {
    match run {
        Some((head, _)) => (head, end),
        None => (start, end),
    }
}

/// One edit: original line range `[a0, a1)` replaced by new lines `[b0, b1)` (absolute line numbers). Deleted lines take
/// their newline along (use the next line's start); inserted lines use a zero-width range; new line text is sliced by line-start bytes.
fn make_edit(
    a_starts: &[usize],
    orig: &str,
    b_starts: &[usize],
    new: &str,
    run_a: Option<(usize, usize)>,
    run_b: Option<(usize, usize)>,
) -> Option<DefFormatEdit> {
    if run_a.is_none() && run_b.is_none() {
        return None;
    }
    let (a0, a1) = match run_a {
        Some(range) => range,
        None => {
            let line = run_b.unwrap().0;
            (line, line)
        }
    };
    let (b0, b1) = match run_b {
        Some(range) => range,
        None => (a0, a0),
    };
    let text = new[b_starts[b0.min(b_starts.len() - 1)].min(new.len())
        ..b_starts[b1.min(b_starts.len() - 1)].min(new.len())]
        .to_string();
    Some(DefFormatEdit {
        start: a_starts[a0.min(a_starts.len() - 1)].min(orig.len()),
        end: a_starts[a1.min(a_starts.len() - 1)].min(orig.len()),
        text,
    })
}
