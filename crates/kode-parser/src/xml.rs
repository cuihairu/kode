//! Byte-exact XML state machine:arena tree + precise spans + fault-tolerant recovery (SYNTAX-002/003/005).
//!
//! - The input is **raw bytes** (UTF-8); text/attribute values decode the five predefined entities and `&#..;`.
//! - Every node keeps exact byte ranges for open/close tags, content, and name; `.def` hover/diagnostic
//!   file:line mapping never loses position.
//! - Any bad input:record a structured diagnostic, recover locally (skip to the next `<`), **never panic,
//!   never discard the already-parsed part** (a live editor being mid-edit incomplete is the norm).
//! - `.def` pseudo-comments:the engine's legacy format allows `#`-prefixed lines (e.g. a `# <was 80 columns>` truncation header);
//!   [`mask_def_pseudo_comments`] replaces such lines wholesale with spaces — byte length unchanged,
//!   so spans stay exact against the original file.
//! - Nesting cap: the parser itself is an iterative state machine, but every walker over
//!   `Document` (model / def_format / config / schema) recurses; elements nested past
//!   [`MAX_XML_DEPTH`] are dropped together with their subtree and reported as
//!   `kp-nesting-too-deep` (a 60k-level .def used to overflow the downstream stacks).

use crate::diag::{DiagCode, Diagnostic, Span};

/// Element nesting cap for one document. Past it the over-deep element and its whole subtree
/// are dropped (one `kp-nesting-too-deep` diagnostic each); the shallow part of the tree is
/// unchanged. Real def/config/types files nest under 15 levels.
pub const MAX_XML_DEPTH: usize = 256;

/// Parse-tree node (arena index reference; parent pointers avoid recursive ownership).
#[derive(Debug, Clone)]
pub struct Node {
    pub parent: Option<usize>,
    pub data: NodeData,
}

/// Node body.Comment/PI/declaration keep only the span (the engine format does not consume their content).
#[derive(Debug, Clone)]
pub enum NodeData {
    Element(ElementData),
    Text { span: Span, decoded: String },
    Comment { span: Span },
    Cdata { span: Span, decoded: String },
    ProcessingInstruction { span: Span },
    Declaration { span: Span },
}

/// Element:open/close tags, content, name span and attributes (SYNTAX-002: value parsing keeps positions).
#[derive(Debug, Clone)]
pub struct ElementData {
    pub name: String,
    pub name_span: Span,
    /// The open tag as a whole `<name ...>` (including `<` and `>`).
    pub open_span: Span,
    /// The content range between the open and close tags (empty when self-closing).
    pub content_span: Span,
    /// The close tag as a whole; an empty range when self-closing, start = end of the open tag.
    pub close_span: Span,
    pub self_closing: bool,
    pub attributes: Vec<Attribute>,
    pub children: Vec<usize>,
}

impl ElementData {
    pub fn attribute(&self, name: &str) -> Option<&Attribute> {
        self.attributes.iter().find(|a| a.name == name)
    }

    /// Decoded-text concatenation of direct text children (equivalent of TS getElementText).
    pub fn text(&self, doc: &Document) -> String {
        let mut out = String::new();
        for &c in &self.children {
            if let NodeData::Text { decoded, .. } = &doc.nodes[c].data {
                out.push_str(decoded);
            }
        }
        out
    }

    /// Equivalent of getElementText(item).trim().split(/\s+/)[0]:the first non-whitespace token.
    pub fn first_text_token(&self, doc: &Document) -> Option<String> {
        self.text(doc)
            .split_whitespace()
            .next()
            .filter(|t| !t.is_empty())
            .map(str::to_string)
    }
}

/// Attribute:decoded value + name/value spans.
#[derive(Debug, Clone)]
pub struct Attribute {
    pub name: String,
    pub name_span: Span,
    pub value: String,
    pub value_span: Span,
}

/// Parse output:arena + top-level nodes + diagnostics.
#[derive(Debug, Clone)]
pub struct Document {
    pub nodes: Vec<Node>,
    pub roots: Vec<usize>,
    pub diagnostics: Vec<Diagnostic>,
    pub len: usize,
    /// The byte sequence actually parsed (UTF-8; a masked copy when mask_pseudo_comments is set),
    /// all spans use it as the coordinate system — for consumers that need to classify **raw** bytes
    /// (e.g. tinyxml2 Identify classifies whitespace before entity decoding).
    pub source: String,
}

impl Document {
    /// The first top-level element (the fxp preserveOrder equivalent of document.root).
    pub fn root(&self) -> Option<usize> {
        self.roots
            .iter()
            .copied()
            .find(|&i| matches!(self.nodes[i].data, NodeData::Element(_)))
    }

    pub fn element(&self, idx: usize) -> &ElementData {
        match &self.nodes[idx].data {
            NodeData::Element(e) => e,
            _ => unreachable!("element() called on non-element node"),
        }
    }

    /// Indices of direct element children.
    pub fn child_elements(&self, idx: usize) -> Vec<usize> {
        self.element(idx)
            .children
            .iter()
            .copied()
            .filter(|&c| matches!(self.nodes[c].data, NodeData::Element(_)))
            .collect()
    }

    /// The first direct element child with a matching name.
    pub fn child_element(&self, idx: usize, name: &str) -> Option<usize> {
        self.child_elements(idx)
            .into_iter()
            .find(|&c| self.element(c).name == name)
    }

    /// All direct element children with a matching name.
    pub fn child_elements_named(&self, idx: usize, name: &str) -> Vec<usize> {
        self.child_elements(idx)
            .into_iter()
            .filter(|&c| self.element(c).name == name)
            .collect()
    }

    /// TS getScalarChildValue:direct child text trimmed; an empty string counts as absent.
    pub fn scalar_child_value(&self, idx: usize, name: &str) -> Option<String> {
        let child = self.child_element(idx, name)?;
        let value = self.element(child).text(self).trim().to_string();
        if value.is_empty() {
            None
        } else {
            Some(value)
        }
    }

    /// TS hasTruthyChildTag:self-closing is true; text ∈ {'', true, 1, yes} (lowercase) is true.
    pub fn truthy_child(&self, idx: usize, name: &str) -> bool {
        let child = match self.child_element(idx, name) {
            Some(c) => c,
            None => return false,
        };
        let e = self.element(child);
        if e.self_closing {
            return true;
        }
        matches!(
            e.text(self).trim().to_ascii_lowercase().as_str(),
            "" | "true" | "1" | "yes"
        )
    }
}

/// Parse entry point.When `mask_pseudo_comments` is true, `#` lines are masked first (`.def` only).
pub fn parse(text: &str, mask_pseudo_comments: bool) -> Document {
    let owned;
    let bytes: &[u8] = if mask_pseudo_comments {
        owned = mask_def_pseudo_comments(text.as_bytes());
        &owned
    } else {
        text.as_bytes()
    };
    let mut p = Parser {
        b: bytes,
        pos: 0,
        nodes: Vec::new(),
        roots: Vec::new(),
        diagnostics: Vec::new(),
        stack: Vec::new(),
    };
    p.run();
    Document {
        nodes: p.nodes,
        roots: p.roots,
        diagnostics: p.diagnostics,
        len: bytes.len(),
        source: String::from_utf8_lossy(bytes).into_owned(),
    }
}

struct Parser<'a> {
    b: &'a [u8],
    pos: usize,
    nodes: Vec<Node>,
    roots: Vec<usize>,
    diagnostics: Vec<Diagnostic>,
    stack: Vec<usize>,
}

fn is_name_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b':'
}

fn is_name_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b':' || b == b'-' || b == b'.'
}

impl<'a> Parser<'a> {
    fn run(&mut self) {
        while self.pos < self.b.len() {
            if self.b[self.pos] != b'<' {
                self.parse_text();
                continue;
            }
            match self.peek_after_lt() {
                b'!' if self.starts_with(b"<!--") => self.parse_comment(),
                b'!' if self.starts_with(b"<![CDATA[") => self.parse_cdata(),
                b'!' => self.parse_doctype(),
                b'?' => self.parse_pi(),
                b'/' => self.parse_close_tag(),
                _ if self.pos + 1 < self.b.len() && is_name_start(self.b[self.pos + 1]) => {
                    self.parse_open_tag();
                }
                _ => {
                    // No valid construct after '<':record a diagnostic, swallow the '<' as text and continue.
                    let span = Span::new(self.pos, self.pos + 1);
                    self.diagnostics.push(Diagnostic::new(
                        DiagCode::UnexpectedLt,
                        crate::diag::Severity::Error,
                        span,
                        "'<' 后不是可识别的标签/注释/CDATA/PI 构造",
                    ));
                    self.pos += 1;
                }
            }
        }
        // Unclosed elements remain at EOF:fault-tolerant shutdown (close spans filled in one by one); the tree is kept.
        let end = self.b.len();
        while let Some(idx) = self.stack.pop() {
            let name_start = {
                let e = self.element_mut(idx);
                e.content_span = Span::new(e.content_span.start, end);
                e.close_span = Span::new(end, end);
                e.name_span.start
            };
            self.diagnostics.push(Diagnostic::new(
                DiagCode::UnclosedElement,
                crate::diag::Severity::Error,
                Span::new(name_start, end),
                "未闭合元素(输入在标签内结束)",
            ));
        }
    }

    fn peek_after_lt(&self) -> u8 {
        *self.b.get(self.pos + 1).unwrap_or(&0)
    }

    fn starts_with(&self, pat: &[u8]) -> bool {
        self.b[self.pos..].starts_with(pat)
    }

    fn push_node(&mut self, data: NodeData) -> usize {
        let parent = self.stack.last().copied();
        let idx = self.nodes.len();
        self.nodes.push(Node { parent, data });
        match parent {
            Some(p) => self.element_mut(p).children.push(idx),
            None => self.roots.push(idx),
        }
        idx
    }

    fn element_mut(&mut self, idx: usize) -> &mut ElementData {
        match &mut self.nodes[idx].data {
            NodeData::Element(e) => e,
            _ => unreachable!("element_mut on non-element"),
        }
    }

    fn parse_text(&mut self) {
        let start = self.pos;
        while self.pos < self.b.len() && self.b[self.pos] != b'<' {
            self.pos += 1;
        }
        let span = Span::new(start, self.pos);
        let bytes = self.b;
        let decoded = decode_entities(
            &bytes[span.start..span.end],
            &mut self.diagnostics,
            span.start,
        );
        // Whitespace-only text is kept too:TS fxp(trimValues:false) likewise emits whitespace text nodes,
        // so the first-token semantics of getElementText depend on their presence equivalently.
        self.push_node(NodeData::Text { span, decoded });
    }

    fn parse_comment(&mut self) {
        let start = self.pos;
        self.pos += 4;
        let mut end = self.pos;
        let mut closed = false;
        while end + 2 < self.b.len() + 1 {
            if end + 3 <= self.b.len() && &self.b[end..end + 3] == b"-->" {
                closed = true;
                break;
            }
            end += 1;
        }
        if closed {
            self.pos = end + 3;
            self.push_node(NodeData::Comment {
                span: Span::new(start, self.pos),
            });
        } else {
            self.pos = self.b.len();
            self.diagnostics.push(Diagnostic::new(
                DiagCode::UnterminatedComment,
                crate::diag::Severity::Error,
                Span::new(start, self.pos),
                "注释未闭合(缺 '-->')",
            ));
        }
    }

    fn parse_cdata(&mut self) {
        let start = self.pos;
        self.pos += 9;
        let content_start = self.pos;
        let mut end = content_start;
        let mut closed = false;
        while end + 3 <= self.b.len() {
            if &self.b[end..end + 3] == b"]]>" {
                closed = true;
                break;
            }
            end += 1;
        }
        if closed {
            let bytes = self.b;
            let decoded = String::from_utf8_lossy(&bytes[content_start..end]).into_owned();
            self.pos = end + 3;
            self.push_node(NodeData::Cdata {
                span: Span::new(start, self.pos),
                decoded,
            });
        } else {
            self.pos = self.b.len();
            self.diagnostics.push(Diagnostic::new(
                DiagCode::UnterminatedCdata,
                crate::diag::Severity::Error,
                Span::new(start, self.pos),
                "CDATA 未闭合(缺 ']]>')",
            ));
        }
    }

    fn parse_doctype(&mut self) {
        let start = self.pos;
        let mut end = self.pos;
        let mut closed = false;
        while end < self.b.len() {
            if self.b[end] == b'>' {
                closed = true;
                break;
            }
            end += 1;
        }
        if closed {
            self.pos = end + 1;
        } else {
            self.pos = self.b.len();
        }
        self.push_node(NodeData::Declaration {
            span: Span::new(start, self.pos),
        });
        if !closed {
            self.diagnostics.push(Diagnostic::new(
                DiagCode::UnterminatedComment,
                crate::diag::Severity::Error,
                Span::new(start, self.pos),
                "<!...> 构造未闭合",
            ));
        }
    }

    fn parse_pi(&mut self) {
        let start = self.pos;
        let mut end = self.pos + 2;
        let mut closed = false;
        while end + 2 <= self.b.len() {
            if &self.b[end..end + 2] == b"?>" {
                closed = true;
                break;
            }
            end += 1;
        }
        if closed {
            self.pos = end + 2;
        } else {
            self.pos = self.b.len();
            self.diagnostics.push(Diagnostic::new(
                DiagCode::UnterminatedProcessingInstruction,
                crate::diag::Severity::Error,
                Span::new(start, self.pos),
                "处理指令未闭合(缺 '?>')",
            ));
        }
        self.push_node(NodeData::ProcessingInstruction {
            span: Span::new(start, self.pos),
        });
    }

    fn parse_close_tag(&mut self) {
        let start = self.pos;
        self.pos += 2;
        let name_start = self.pos;
        while self.pos < self.b.len() && is_name_char(self.b[self.pos]) {
            self.pos += 1;
        }
        let name = String::from_utf8_lossy(&self.b[name_start..self.pos]).into_owned();
        // Skip garbage after the name up to '>'
        while self.pos < self.b.len() && self.b[self.pos] != b'>' {
            self.pos += 1;
        }
        let end = (self.pos + 1).min(self.b.len());
        self.pos = end;
        let span = Span::new(start, end);
        if name.is_empty() {
            self.diagnostics.push(Diagnostic::new(
                DiagCode::InvalidTagName,
                crate::diag::Severity::Error,
                span,
                "闭合标签缺名字",
            ));
            return;
        }
        // Find the same name in the stack:if found, pop layer by layer filling diagnostics; if not, it is an orphan close.
        // Exact match first; degraded tolerance for legacy multi-word tags (</Client> closes <Client Flags>).
        let open_canon = crate::model::canonical_tag(&name);
        let match_depth = self
            .stack
            .iter()
            .rev()
            .position(|&idx| self.element_ref(idx).name == name)
            .or_else(|| {
                if open_canon.chars().count() < 3 {
                    return None;
                }
                self.stack.iter().rev().position(|&idx| {
                    let open = crate::model::canonical_tag(&self.element_ref(idx).name);
                    open.starts_with(&open_canon) && open != open_canon
                })
            });
        match match_depth {
            Some(depth_from_top) => {
                // Pop depth_from_top+1 layers:the layer closed by the same name gets the exact close span,
                // layers closed along the way get MismatchedCloseTag (fault-tolerant close-out; the tree is kept).
                for k in 0..=depth_from_top {
                    let idx = self.stack[self.stack.len() - 1 - k];
                    if k > 0 {
                        let n = self.element_ref(idx).name.clone();
                        self.diagnostics.push(Diagnostic::new(
                            DiagCode::MismatchedCloseTag,
                            crate::diag::Severity::Error,
                            span,
                            format!("<{n}> 被更内层的 </{name}> 连带闭合"),
                        ));
                    }
                    self.close_element(idx, span);
                }
                self.stack.truncate(self.stack.len() - 1 - depth_from_top);
            }
            None => {
                self.diagnostics.push(Diagnostic::new(
                    DiagCode::StrayCloseTag,
                    crate::diag::Severity::Error,
                    span,
                    format!("</{name}> 没有对应的打开标签"),
                ));
            }
        }
    }

    fn element_ref(&self, idx: usize) -> &ElementData {
        match &self.nodes[idx].data {
            NodeData::Element(e) => e,
            _ => unreachable!("element_ref on non-element"),
        }
    }

    fn close_element(&mut self, idx: usize, close_span: Span) {
        let e = self.element_mut(idx);
        e.close_span = close_span;
        e.content_span = Span::new(e.content_span.start, close_span.start);
    }

    fn parse_open_tag(&mut self) {
        if self.stack.len() >= MAX_XML_DEPTH {
            // Over-deep: consume the open tag and its whole subtree without building nodes;
            // the enclosing element stays open and closes normally.
            let tag_start = self.pos;
            let self_closing = self.skip_tag();
            if !self_closing {
                self.skip_subtree();
            }
            self.diagnostics.push(Diagnostic::new(
                DiagCode::NestingTooDeep,
                crate::diag::Severity::Error,
                Span::new(tag_start, self.pos),
                format!("element nesting exceeds {MAX_XML_DEPTH} levels; the subtree is skipped"),
            ));
            return;
        }
        let tag_start = self.pos;
        self.pos += 1; // '<'
        let name_start = self.pos;
        while self.pos < self.b.len() && is_name_char(self.b[self.pos]) {
            self.pos += 1;
        }
        let name_span = Span::new(name_start, self.pos);
        let name = String::from_utf8_lossy(&self.b[name_span.start..name_span.end]).into_owned();
        let idx = self.push_node(NodeData::Element(ElementData {
            name: name.clone(),
            name_span,
            open_span: Span::new(tag_start, tag_start),
            content_span: Span::new(self.pos, self.pos),
            close_span: Span::new(self.pos, self.pos),
            self_closing: false,
            attributes: Vec::new(),
            children: Vec::new(),
        }));
        self.stack.push(idx);

        let mut attributes: Vec<Attribute> = Vec::new();
        loop {
            self.skip_ws();
            match self.b.get(self.pos).copied() {
                None => {
                    // Input ends inside an open tag:tolerated, the tag stays open (handled by EOF close-out).
                    let p = self.pos;
                    let e = self.element_mut(idx);
                    e.open_span = Span::new(tag_start, p);
                    e.attributes = attributes;
                    return;
                }
                Some(b'>') => {
                    self.pos += 1;
                    let p = self.pos;
                    let e = self.element_mut(idx);
                    e.open_span = Span::new(tag_start, p);
                    e.content_span = Span::new(p, p);
                    e.close_span = Span::new(p, p);
                    e.attributes = attributes;
                    return;
                }
                Some(b'/') => {
                    // '/>':requires an immediately adjacent '>', otherwise tolerated as garbage before '>'.
                    if self.b.get(self.pos + 1) == Some(&b'>') {
                        self.pos += 2;
                        let p = self.pos;
                        let e = self.element_mut(idx);
                        e.open_span = Span::new(tag_start, p);
                        e.content_span = Span::new(p, p);
                        e.close_span = Span::new(p, p);
                        e.self_closing = true;
                        e.attributes = attributes;
                        self.stack.pop();
                        return;
                    }
                    self.pos += 1;
                }
                Some(_) => {
                    // Legacy multi-word tag tolerance:when the attribute position holds "a bare word without = directly followed by >"
                    // (e.g. `<Client Flags> ALL_CLIENTS </Client Flags>`),
                    // treat it as a continuation of the tag name, not an attribute.
                    let word_start = self.pos;
                    let save = self.pos;
                    while self.pos < self.b.len() && is_name_char(self.b[self.pos]) {
                        self.pos += 1;
                    }
                    let is_bare_name = self.pos > word_start;
                    let word_end = self.pos;
                    self.skip_ws();
                    if is_bare_name && self.b.get(self.pos) == Some(&b'>') {
                        self.pos = word_end;
                        let word =
                            String::from_utf8_lossy(&self.b[word_start..word_end]).into_owned();
                        let p = self.pos;
                        let e = self.element_mut(idx);
                        e.name.push(' ');
                        e.name.push_str(&word);
                        e.name_span = Span::new(e.name_span.start, p);
                        continue;
                    }
                    self.pos = save;
                    let _ = self.parse_attribute(&mut attributes);
                }
            }
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.b.len() && self.b[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    /// Consume the tag starting at `self.pos` (`<`) up to and including its `>`, honouring
    /// quoted attribute values; returns whether it was self-closing. EOF inside the tag leaves
    /// `self.pos` at the end (treated as an open element).
    fn skip_tag(&mut self) -> bool {
        let mut quote = 0u8;
        while self.pos < self.b.len() {
            let c = self.b[self.pos];
            if quote != 0 {
                if c == quote {
                    quote = 0;
                }
                self.pos += 1;
                continue;
            }
            match c {
                b'"' | b'\'' => {
                    quote = c;
                    self.pos += 1;
                }
                b'/' if self.b.get(self.pos + 1) == Some(&b'>') => {
                    self.pos += 2;
                    return true;
                }
                b'>' => {
                    self.pos += 1;
                    return false;
                }
                _ => self.pos += 1,
            }
        }
        false
    }

    /// Skip the subtree under an open tag already consumed: nested open/close tags are counted
    /// to the matching close (comments, CDATA and `<!`/`<?` constructs skipped whole).
    fn skip_subtree(&mut self) {
        let mut depth = 1usize;
        while depth > 0 && self.pos < self.b.len() {
            if self.b[self.pos] != b'<' {
                self.pos += 1;
                continue;
            }
            if self.starts_with(b"<!--") || self.starts_with(b"<![CDATA[") {
                let closer = if self.b[self.pos + 1] == b'!' && self.starts_with(b"<!--") {
                    b"-->"
                } else {
                    b"]]>"
                };
                self.pos += if closer == b"-->" { 4 } else { 9 };
                while self.pos < self.b.len() && !self.starts_with(closer) {
                    self.pos += 1;
                }
                self.pos = (self.pos + 3).min(self.b.len());
                continue;
            }
            match self.peek_after_lt() {
                b'/' => {
                    self.skip_tag();
                    depth -= 1;
                }
                b'?' | b'!' => {
                    self.skip_tag();
                }
                _ if self.pos + 1 < self.b.len() && is_name_start(self.b[self.pos + 1]) => {
                    if !self.skip_tag() {
                        depth += 1;
                    }
                }
                _ => self.pos += 1,
            }
        }
    }

    fn parse_attribute(&mut self, attributes: &mut Vec<Attribute>) -> Option<()> {
        let name_start = self.pos;
        if !self.b.get(self.pos).copied().is_some_and(is_name_start) {
            // Garbage in the attribute position:record a diagnostic, skip to '>' or the next plausible name start.
            let junk_start = self.pos;
            while self.pos < self.b.len()
                && !self.b[self.pos].is_ascii_whitespace()
                && self.b[self.pos] != b'>'
                && self.b[self.pos] != b'/'
            {
                self.pos += 1;
            }
            if self.pos == junk_start {
                self.pos += 1; // Guarantee forward progress; avoid infinite loops
            }
            self.diagnostics.push(Diagnostic::new(
                DiagCode::InvalidAttribute,
                crate::diag::Severity::Error,
                Span::new(junk_start, self.pos),
                "属性位出现非法字符",
            ));
            return None;
        }
        while self.pos < self.b.len() && is_name_char(self.b[self.pos]) {
            self.pos += 1;
        }
        let name_span = Span::new(name_start, self.pos);
        let name = String::from_utf8_lossy(&self.b[name_span.start..name_span.end]).into_owned();
        self.skip_ws();
        let value;
        let value_span;
        if self.b.get(self.pos) == Some(&b'=') {
            self.pos += 1;
            self.skip_ws();
            match self.b.get(self.pos).copied() {
                Some(q @ (b'"' | b'\'')) => {
                    self.pos += 1;
                    let vstart = self.pos;
                    while self.pos < self.b.len() && self.b[self.pos] != q {
                        self.pos += 1;
                    }
                    if self.pos >= self.b.len() {
                        self.diagnostics.push(Diagnostic::new(
                            DiagCode::UnterminatedAttributeValue,
                            crate::diag::Severity::Error,
                            Span::new(vstart - 1, self.pos),
                            format!("属性 {name} 的引号值未闭合"),
                        ));
                    }
                    value_span = Span::new(vstart, self.pos);
                    let bytes = self.b;
                    let decoded = decode_entities(
                        &bytes[vstart..value_span.end],
                        &mut self.diagnostics,
                        vstart,
                    );
                    if self.pos < self.b.len() {
                        self.pos += 1; // Consume the closing quote
                    }
                    value = decoded;
                }
                Some(_) => {
                    let vstart = self.pos;
                    while self.pos < self.b.len()
                        && !self.b[self.pos].is_ascii_whitespace()
                        && self.b[self.pos] != b'>'
                    {
                        self.pos += 1;
                    }
                    value_span = Span::new(vstart, self.pos);
                    let bytes = self.b;
                    value =
                        decode_entities(&bytes[vstart..self.pos], &mut self.diagnostics, vstart);
                    self.diagnostics.push(Diagnostic::new(
                        DiagCode::InvalidAttribute,
                        crate::diag::Severity::Warning,
                        Span::new(name_span.start, self.pos),
                        format!("属性 {name} 值未加引号"),
                    ));
                }
                None => {
                    self.diagnostics.push(Diagnostic::new(
                        DiagCode::UnterminatedAttributeValue,
                        crate::diag::Severity::Error,
                        Span::new(self.pos, self.pos),
                        format!("属性 {name} 缺值(输入结束)"),
                    ));
                    value = String::new();
                    value_span = Span::new(self.pos, self.pos);
                }
            }
        } else {
            self.diagnostics.push(Diagnostic::new(
                DiagCode::InvalidAttribute,
                crate::diag::Severity::Error,
                name_span,
                format!("属性 {name} 缺 '='"),
            ));
            value = String::new();
            value_span = Span::new(self.pos, self.pos);
        }
        if attributes.iter().any(|a| a.name == name) {
            self.diagnostics.push(Diagnostic::new(
                DiagCode::DuplicateAttribute,
                crate::diag::Severity::Warning,
                name_span,
                format!("重复属性 {name}(保留首个)"),
            ));
            return Some(());
        }
        attributes.push(Attribute {
            name,
            name_span,
            value,
            value_span,
        });
        Some(())
    }
}

/// Entity decoding (shared by text/attributes).Unknown entities get a diagnostic and keep the original text.
fn decode_entities(bytes: &[u8], diags: &mut Vec<Diagnostic>, base: usize) -> String {
    let mut out = String::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'&' {
            // Copy directly as UTF-8 (the input is guaranteed to be an &str slice; multibyte sequences are whole)
            let ch_start = i;
            i += 1;
            while i < bytes.len() && (bytes[i] & 0xC0) == 0x80 {
                i += 1;
            }
            out.push_str(&String::from_utf8_lossy(&bytes[ch_start..i]));
            continue;
        }
        let ent_start = i;
        let mut j = i + 1;
        let known: &[(&[u8], &str)] = &[
            (b"amp;", "&"),
            (b"lt;", "<"),
            (b"gt;", ">"),
            (b"quot;", "\""),
            (b"apos;", "'"),
        ];
        let mut matched = false;
        for (pat, rep) in known {
            if bytes[j..].starts_with(pat) {
                out.push_str(rep);
                j += pat.len();
                matched = true;
                break;
            }
        }
        if matched {
            i = j;
            continue;
        }
        // Numeric entities &#NN; / &#xHH;
        if bytes.get(j) == Some(&b'#') {
            j += 1;
            let hex = bytes.get(j).copied() == Some(b'x') || bytes.get(j).copied() == Some(b'X');
            if hex {
                j += 1;
            }
            let digits_start = j;
            while j < bytes.len()
                && (if hex {
                    bytes[j].is_ascii_hexdigit()
                } else {
                    bytes[j].is_ascii_digit()
                })
            {
                j += 1;
            }
            if j > digits_start && bytes.get(j) == Some(&b';') {
                let digits = std::str::from_utf8(&bytes[digits_start..j]).unwrap_or("0");
                let code = u32::from_str_radix(digits, if hex { 16 } else { 10 }).unwrap_or(0xFFFD);
                out.push(char::from_u32(code).unwrap_or('\u{FFFD}'));
                i = j + 1;
                continue;
            }
        }
        // Unknown entity:keep the original bytes, record a diagnostic.
        while j < bytes.len()
            && bytes[j] != b';'
            && bytes[j] != b'<'
            && bytes[j].is_ascii_alphanumeric()
        {
            j += 1;
        }
        let ent_end = (j + 1).min(bytes.len());
        diags.push(Diagnostic::new(
            DiagCode::InvalidEntity,
            crate::diag::Severity::Warning,
            Span::new(base + ent_start, base + ent_end),
            "未知实体引用,按原文保留",
        ));
        out.push_str(&String::from_utf8_lossy(&bytes[ent_start..ent_end]));
        i = ent_end;
    }
    out
}

/// `.def` pseudo-comment mask:`#`-prefixed lines (leading whitespace allowed) are replaced wholesale with spaces.
///
/// - Applies only **outside tags** (the state machine tracks `<`/quotes); a `#` inside a tag line is unaffected;
/// - Byte length strictly unchanged → spans on the masked text hold byte-for-byte for the original file;
/// - Known limitation (documented):a leading `#` inside CDATA is masked too.KBEngine .def does not use
///   CDATA;if ever needed, run a CDATA-range scan before masking.
pub fn mask_def_pseudo_comments(input: &[u8]) -> Vec<u8> {
    let mut out = input.to_vec();
    let mut in_tag = false;
    let mut quote: Option<u8> = None;
    let mut line_start_ws_only = true;
    let mut i = 0;
    while i < out.len() {
        let b = out[i];
        if b == b'\n' {
            line_start_ws_only = true;
            i += 1;
            continue;
        }
        if line_start_ws_only && b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if line_start_ws_only && b == b'#' && !in_tag {
            while i < out.len() && out[i] != b'\n' {
                out[i] = b' ';
                i += 1;
            }
            continue;
        }
        line_start_ws_only = false;
        if in_tag {
            if let Some(q) = quote {
                if b == q {
                    quote = None;
                }
            } else if b == b'"' || b == b'\'' {
                quote = Some(b);
            } else if b == b'>' {
                in_tag = false;
            }
        } else if b == b'<' {
            in_tag = true;
        }
        i += 1;
    }
    out
}
