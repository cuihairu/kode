//! Source -> AST entry point (ruff_python_parser wrapper) + line locations.
//!
//! This module is only a thin "parse + locate" wrapper: it holds no analysis
//! semantics. Analysis lives in [`crate::symbols`] / [`crate::callgraph`] /
//! [`crate::dataflow`].
//!
//! Failure strategy: Python is a dynamic language and KBEngine scripts often carry
//! syntax errors (half-finished files), yet the call graph / symbol tables should still
//! yield "the parseable portion". So this crate never throws outward:
//! [`parse_module`] returns [`ParsedAst`] (which carries the parse error list); each
//! analysis face extracts best-effort from the AST; `errors` is only for the
//! diagnostics face to consume.
//!
//! Before ruff sees the source, [`crate::depth_scan`] measures its bracket /
//! indentation / inline-compound / expression-link nesting linearly. Past a
//! cap the source is NOT parsed (ruff and the AST walkers are recursive and
//! overflowed the stack on such inputs): the result is an empty module plus
//! one syntax error naming the cap, so every consumer sees the usual "no
//! symbols, one error" shape.

use kode_vfs::LineIndex;
use ruff_python_ast::{AtomicNodeIndex, ModModule, PySourceType};
use ruff_python_parser::{parse_unchecked_source, ParseError, ParseErrorType};
use ruff_text_size::{TextLen, TextRange, TextSize};

use crate::depth_scan::{self, DepthViolation};

/// Parse result (always "has an AST or a partial AST"; never fails wholesale on syntax errors).
#[derive(Debug)]
pub struct ParsedAst {
    /// Raw source (used by analysis faces for location fallback and column computation).
    pub source: String,
    /// Line index (0-based line / UTF-16 code unit column).
    pub lines: LineIndex,
    /// Module AST (empty when the nesting pre-scan refused the source).
    syntax: ModModule,
    /// ruff syntax errors, or the single pre-scan refusal.
    errors: Vec<ParseError>,
}

impl ParsedAst {
    /// Parse Python source; syntax errors do not block the return, they are listed in [`Self::errors`].
    ///
    /// Uses `parse_unchecked_source` (the tolerant path): ruff's error recovery yields a partial
    /// AST, and syntax errors are recorded in `errors()` rather than failing the whole parse
    /// (KBEngine scripts often contain half-finished files, so symbols / the call graph should be
    /// produced best-effort). Sources beyond the [`crate::depth_scan`] nesting caps take the
    /// error path without being parsed (see [`refused_module`]).
    pub fn new(source: impl Into<String>) -> ParsedAst {
        let source: String = source.into();
        let lines = LineIndex::new(&source);
        let (syntax, errors) = match depth_scan::scan(&source) {
            Ok(()) => {
                let parsed = parse_unchecked_source(&source, PySourceType::default());
                let errors = parsed.errors().to_vec();
                (parsed.into_syntax(), errors)
            }
            Err(violation) => refused_module(&source, violation),
        };
        ParsedAst {
            source,
            lines,
            syntax,
            errors,
        }
    }

    /// Module AST.
    pub fn module(&self) -> &ModModule {
        &self.syntax
    }

    /// Parse errors (ruff's syntax errors; empty = no errors).
    pub fn errors(&self) -> &[ParseError] {
        &self.errors
    }

    pub fn has_syntax_errors(&self) -> bool {
        !self.errors.is_empty()
    }

    /// Byte offset -> (0-based line, 0-based UTF-16 column).
    pub fn line_col(&self, offset: u32) -> (usize, usize) {
        let pos = self.lines.position_of(&self.source, offset as usize);
        (pos.line as usize, pos.character as usize)
    }

    /// Line count (same semantics as kode-corpus: a trailing newline yields one extra blank line).
    pub fn line_count(&self) -> usize {
        self.lines.line_count()
    }
}

/// The AST for a source the nesting pre-scan refused: an empty module plus
/// one syntax error located at the offending opener, so consumers handle it
/// exactly like a file that failed to parse.
fn refused_module(source: &str, violation: DepthViolation) -> (ModModule, Vec<ParseError>) {
    let at = violation.offset().min(u32::MAX as usize) as u32;
    let location = TextRange::new(TextSize::new(at), TextSize::new(at.saturating_add(1)));
    let error = ParseError {
        error: ParseErrorType::OtherError(format!("{violation}; source not parsed")),
        location,
    };
    let syntax = ModModule {
        node_index: AtomicNodeIndex::NONE,
        range: TextRange::up_to(source.text_len()),
        body: Default::default(),
    };
    (syntax, vec![error])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::depth_scan::MAX_BRACKET_DEPTH;

    #[test]
    fn parses_valid_module() {
        let ast = ParsedAst::new("def foo():\n    return 1\n");
        assert!(!ast.has_syntax_errors());
        assert_eq!(ast.line_count(), 3);
        assert_eq!(ast.line_col(0), (0, 0));
    }

    #[test]
    fn tolerant_of_syntax_errors() {
        let ast = ParsedAst::new("def broken(:\n    pass\n");
        // Does not panic; the error is recorded.
        let _ = ast.errors();
        assert!(ast.has_syntax_errors() || ast.module().body.is_empty());
    }

    #[test]
    fn utf16_columns() {
        // One CJK character = one UTF-16 code unit (LSP column semantics).
        let ast = ParsedAst::new("x = '中'\n");
        // The `x = '` before the Chinese character (U+4E2D) totals 5 UTF-16 units -> column 5.
        let src = ast.source.as_str();
        let offset = src.find('中').unwrap() as u32;
        let (_line, col) = ast.line_col(offset);
        assert_eq!(col, 5);
    }

    /// Depth 100,000 nested parens: refused before the parser, the error is
    /// at the 201st opener, the module is empty (previously: stack overflow
    /// abort of the process).
    #[test]
    fn over_deep_nesting_is_refused_without_parsing() {
        let depth = 100_000;
        let src = format!(
            "class Avatar(object):\n    def f(self):\n        x = {}1{}\n",
            "(".repeat(depth),
            ")".repeat(depth)
        );
        let ast = ParsedAst::new(src);
        assert!(ast.has_syntax_errors());
        assert!(ast.module().body.is_empty());
        let errors = ast.errors();
        assert_eq!(errors.len(), 1);
        assert_eq!(
            errors[0].error,
            ParseErrorType::OtherError(format!(
                "too many nested brackets (depth {} exceeds {}); source not parsed",
                MAX_BRACKET_DEPTH + 1,
                MAX_BRACKET_DEPTH
            ))
        );
        // Line 3 is `        x = ` + the openers: the 201st one sits at column 12 + 200.
        let opener = ast.source.find("x = (").unwrap() + "x = ".len() + MAX_BRACKET_DEPTH;
        assert_eq!(errors[0].location.start().to_usize(), opener);
        assert_eq!(ast.line_col(opener as u32), (2, 12 + MAX_BRACKET_DEPTH));
    }

    /// Depth 200 parses (symbols flow as usual); depth 201 is refused.
    #[test]
    fn bracket_cap_boundary() {
        let ok = ParsedAst::new(format!("x = {}1{}\n", "(".repeat(200), ")".repeat(200)));
        assert!(!ok.has_syntax_errors(), "{:?}", ok.errors());
        assert_eq!(ok.module().body.len(), 1);
        let refused = ParsedAst::new(format!("x = {}1{}\n", "(".repeat(201), ")".repeat(201)));
        assert!(refused.has_syntax_errors());
        assert!(refused.module().body.is_empty());
    }

    /// Refusal still yields the public AST faces without panicking: the
    /// symbol table is empty and the error is in the extraction result.
    #[test]
    fn refused_source_yields_empty_symbols() {
        let src = format!(
            "class A:\n    def f(self):\n        x = {}1{}\n",
            "(".repeat(50_000),
            ")".repeat(50_000)
        );
        let extraction = crate::symbols::parse_ast_symbols(&src);
        assert!(extraction.symbols.classes.is_empty());
        assert_eq!(extraction.errors.len(), 1);
        assert!(
            extraction.errors[0].contains("too many nested brackets"),
            "{}",
            extraction.errors[0]
        );
    }
}
