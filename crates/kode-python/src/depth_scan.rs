//! Non-recursive nesting pre-scan guarding the recursive Python parser.
//!
//! ruff's recursive-descent parser and the AST walkers of this crate
//! ([`crate::symbols`], [`crate::callgraph`], [`crate::dataflow`]) and of its
//! consumers all descend one stack frame per nesting level. A source with tens
//! of thousands of nested brackets or compound-statement levels overflowed the
//! thread stack and aborted the process (the release `kode-server` at 20k
//! nested parens, the debug build at 3k). CPython's tokenizer refuses deep
//! bracket (`too many nested parentheses`, MAXLEVEL=200) and indentation
//! (MAXINDENT=100) nesting before building an AST, so the same limits are
//! applied here as a linear byte scan run before the parser: a source past a
//! cap becomes a syntax error instead of being parsed. (CPython's PEG parser
//! does NOT refuse long operator chains: 3.14 compiles a 1,611-term sum, so
//! the expression caps below are this crate's own, sized from measured stack
//! thresholds, not borrowed from CPython.)
//!
//! Brackets alone do not bound the AST: `a.b.c`, `a + b + c`, `a[b][c]`,
//! `f(x)(y)`, `not not x` and `x if c else y` nest one AST level per link while
//! no bracket stays open (a 100k-term `1 + 1 + ...` killed the server the same
//! way), so the scan also counts expression links per element, by precedence
//! level, in two classes with separately measured stack costs (release build
//! on a 2 MiB thread; the kode-server pool workers get a 16 MiB stack, and a
//! debug build's frames are ~4x larger than release, which that margin covers):
//!
//! - [`MAX_PREFIX_DEPTH`] (1,000): links the parser itself recurses on:
//!   `not` / `await`, unary `- + ~ *` in operand position (~2,781 levels to
//!   overflow) and `**` chains (right-associative, ~4,093). No legitimate
//!   file nests prefix operators past a few dozen.
//! - [`MAX_EXPRESSION_DEPTH`] (2,500): the whole chain: binary operators
//!   (~5,968), calls / subscripts (~5,968), attributes and ternaries
//!   (>16,000).
//!
//! Links are counted per precedence level because that is how the AST nests:
//! a lower-precedence operator sits on top of the chain of its left operand
//! (`t1 + t2 + ...` nests one level per term whatever the terms contain), so
//! each operator closes the higher-precedence chains counted so far and adds
//! to its own level. The estimate follows the deepest path through the chains
//! being read: the links accumulate going up the levels (each chain is the
//! right operand of the one below it) and the operand heights sit under that
//! many links. A closed chain is not forgotten (`a*a*... + a + a + ...` nests
//! as deep as its `*` and `+` chains added up): it becomes an operand height
//! of the level below, and so does a closed bracket (`(a*a*...) + a + a + ...`
//! nests the bracket's chain under the `+` chain, so what the bracket's level
//! reached past its spine is kept as the operand height of the link that
//! opened it). A byte count would refuse sympy's polynomial tables (~500
//! terms of `c*a**2*b*c**3` per statement, ~5,000 operator bytes but ~550 AST
//! levels); they must pass. A group's content hangs under the binary / prefix
//! links around the group and the group's own link, so `(...)` inside a chain
//! adds up instead of starting over, but not under the postfix chain read
//! before it: `a.b(c)` makes that chain the func of the call, a sibling of
//! the argument, so only the deeper of the two counts.
//!
//! Sibling boundaries (`,` `;` `:` `=` and a comprehension `for`) and every
//! new statement line restart the counts: a long list of short elements is
//! flat in the AST and must pass. The same holds for `lambda` nesting
//! (bodies `lambda: lambda:`, defaults `lambda a=lambda b:`) and for
//! `if a: if b:` chains on one line ([`MAX_COMPOUND_DEPTH`]).
//!
//! The scan only counts structure; it never decides validity. Strings,
//! comments and line continuations are skipped so their contents are not
//! mistaken for code, while the code inside f-string replacement fields is
//! scanned like any other code (nested f-strings included): the f-string is
//! one link, each field is a bracket level carrying the chain it sits in,
//! and fields are siblings whose own chains never add up. It is
//! deliberately conservative: over-counting would refuse a legitimate file,
//! under-counting only leaves ruff's own limits in charge. Bytes are scanned
//! directly; UTF-8 continuation bytes never collide with the ASCII bytes that
//! carry structure.

use std::fmt;

/// Open bracket nesting cap (`(`, `[`, `{`); CPython tokenizer MAXLEVEL.
pub const MAX_BRACKET_DEPTH: usize = 200;
/// Indentation level cap; CPython tokenizer MAXINDENT.
pub const MAX_INDENT_DEPTH: usize = 100;
/// `lambda` nesting (body chains `lambda: lambda:`, defaults `lambda
/// a=lambda b: ...`) anywhere, and compound keywords (`if`/`for`/...) nested
/// on one logical line. Multi-line nesting is already bounded by
/// [`MAX_INDENT_DEPTH`]; inline `if a: if b: ...` and `lambda: lambda: ...`
/// chains bypass the indentation limit, so they get their own.
pub const MAX_COMPOUND_DEPTH: usize = 100;
/// Expression links (binary operators, attribute / subscript / call links,
/// conditional keywords, one per bracket group or f-string) stacked on
/// one path inside one element, counted per precedence level (see
/// [`Level`]); a closed bracket keeps what its own level reached as the
/// operand height of the link that opened it, so a chain left of a deep
/// bracket group is refused the same as a chain inside it. Measured walker
/// overflow on a 2 MiB thread: ~5,968 (`+` / call / subscript chains);
/// machine-generated sympy polynomial tables reach ~550 (`+` / `*` mixed)
/// or ~1,600 (pure `+`) and must pass.
pub const MAX_EXPRESSION_DEPTH: usize = 2_500;
/// Prefix links the parser itself recurses on: `not` / `await`, unary
/// `- + ~ *` in operand position, and `**` (right-associative; the separate
/// `s**2` factors of a polynomial do not accumulate, a chain `a**b**c`
/// does). Measured parser overflow on a 2 MiB thread: ~2,781 (`not` / unary
/// minus / tilde). The scanner's operand-position tracking can misread at
/// most the first link of a chain, so a mixed chain still trips this cap one
/// link late at worst.
pub const MAX_PREFIX_DEPTH: usize = 1_000;

/// Nesting past a cap; `offset` is the byte offset of the offending opener,
/// keyword, operator or line start, `depth` the level at which the scan
/// stopped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DepthViolation {
    Brackets { offset: usize, depth: usize },
    Indent { offset: usize, depth: usize },
    Compound { offset: usize, depth: usize },
    Expression { offset: usize, depth: usize },
    Prefix { offset: usize, depth: usize },
}

impl DepthViolation {
    /// Byte offset of the offending opener / keyword / operator / line start.
    pub fn offset(&self) -> usize {
        match self {
            DepthViolation::Brackets { offset, .. }
            | DepthViolation::Indent { offset, .. }
            | DepthViolation::Compound { offset, .. }
            | DepthViolation::Expression { offset, .. }
            | DepthViolation::Prefix { offset, .. } => *offset,
        }
    }
}

impl fmt::Display for DepthViolation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DepthViolation::Brackets { depth, .. } => write!(
                f,
                "too many nested brackets (depth {depth} exceeds {MAX_BRACKET_DEPTH})"
            ),
            DepthViolation::Indent { depth, .. } => write!(
                f,
                "too many levels of indentation (depth {depth} exceeds {MAX_INDENT_DEPTH})"
            ),
            DepthViolation::Compound { depth, .. } => write!(
                f,
                "too many nested compound statements (depth {depth} exceeds {MAX_COMPOUND_DEPTH})"
            ),
            DepthViolation::Expression { depth, .. } => write!(
                f,
                "too deeply nested expression (depth {depth} exceeds {MAX_EXPRESSION_DEPTH})"
            ),
            DepthViolation::Prefix { depth, .. } => write!(
                f,
                "too deeply nested prefix expression (depth {depth} exceeds {MAX_PREFIX_DEPTH})"
            ),
        }
    }
}

/// Scan `source`; `Err` reports the first cap exceeded.
pub fn scan(source: &str) -> Result<(), DepthViolation> {
    let mut scanner = Scanner {
        bytes: source.as_bytes(),
        pos: 0,
        expect_operand: true,
        brackets: Vec::new(),
        levels: vec![Level::ZERO],
        statements: 0,
        after_lambda_colon: false,
        literals: Vec::new(),
        indents: vec![0],
        line_start: true,
        line_offset: 0,
        continued: false,
    };
    scanner.run()
}

/// Precedence levels of the links the scanner counts, lowest first. A link
/// at level `p` closes the chains counted at every level above `p` (the
/// left operand is complete) and adds to its own level; the nesting estimate
/// is the deepest path through the levels' chains and operand heights (see
/// [`Level::estimate`]), which bounds how deep the AST really is.
const L_TERNARY: usize = 0; // `if` / `else`, `:=`
const L_OR: usize = 1; // `or`, `yield`
const L_AND: usize = 2; // `and`
const L_NOT: usize = 3; // `not` (prefix)
const L_CMP: usize = 4; // `<` `>` `<=` `>=` `==` `!=` `in` `is` `not in` `is not`
const L_BOR: usize = 5; // `|`
const L_BXOR: usize = 6; // `^`
const L_BAND: usize = 7; // `&`
const L_SHIFT: usize = 8; // `<<` `>>`
const L_ADD: usize = 9; // binary `+` `-`
const L_MUL: usize = 10; // `*` `/` `//` `%` `@`
const L_UNARY: usize = 11; // unary `+` `-` `~` `*` (prefix)
const L_POW: usize = 12; // `**` (right-associative; prefix class)
const L_AWAIT: usize = 13; // `await` (prefix)
const L_POSTFIX: usize = 14; // `.` `[` `(` `{`, one per f-string
const LEVELS: usize = 15;
/// The levels the parser itself recurses on ([`MAX_PREFIX_DEPTH`]).
const PREFIX_LEVELS: [usize; 4] = [L_NOT, L_UNARY, L_POW, L_AWAIT];

/// State of one bracket level; index 0 is the statement level.
#[derive(Debug, Clone, Copy)]
struct Level {
    /// Links per precedence level in the chain being read here (since the
    /// last sibling boundary).
    counts: [usize; LEVELS],
    /// The height of the tallest operand under the chain being read at each
    /// level: a closed bracket's content (what its level reached past its
    /// spine), or a completed higher-precedence chain folded in when it
    /// closed. A left-associative chain is `counts + heights` deep: every
    /// link charged later sits above the operand, so its height must stay
    /// counted for the rest of the sibling.
    heights: [usize; LEVELS],
    /// The depth of the path this level's content hangs under, fixed when the
    /// level opened: the enclosing levels' spines, the non-postfix links of
    /// the chain the group opened in and the group's own link. The estimate
    /// here adds its own chains under it.
    spine: usize,
    /// The largest estimate reached at this level (handed back as the
    /// operand height when the bracket closes).
    peak: usize,
    /// Lambdas nested since the last element boundary at this level (a body
    /// chain `lambda: lambda:`, or a default `lambda a=lambda b: ...`).
    lambdas: usize,
    /// Lambda nesting inherited from the enclosing level when this one opened
    /// (the lambdas whose bodies still surround it).
    inherited: usize,
    /// Lambda parameter lists opened at this level whose `:` is not read yet.
    lambda_params: usize,
}

impl Level {
    const ZERO: Level = Level {
        counts: [0; LEVELS],
        heights: [0; LEVELS],
        spine: 0,
        peak: 0,
        lambdas: 0,
        inherited: 0,
        lambda_params: 0,
    };

    /// Nesting estimate: the enclosing chain plus the deepest path through
    /// the chains being read. Chains at a lower-precedence level hold the
    /// higher ones as their right operand, so the links accumulate going up
    /// and each level's operand heights sit under that many links.
    fn estimate(&self) -> usize {
        let mut links = 0;
        let mut deepest = 0;
        for level in 0..LEVELS {
            links += self.counts[level];
            deepest = deepest.max(links + self.heights[level]);
        }
        self.spine + deepest
    }

    /// Links in the prefix class in the chains being read (the parser's own
    /// recursion: a completed chain no longer holds parser frames).
    fn prefix_links(&self) -> usize {
        PREFIX_LEVELS.iter().map(|&p| self.counts[p]).sum()
    }

    /// Close the chains counted above `level` (the left operand is
    /// complete): from the top down, each becomes an operand of the chain
    /// one level below, so its links and its operand heights move there.
    fn close_above(&mut self, level: usize) {
        for i in (level + 1..LEVELS).rev() {
            let folded = self.counts[i] + self.heights[i];
            self.heights[i - 1] = self.heights[i - 1].max(folded);
            self.counts[i] = 0;
            self.heights[i] = 0;
        }
    }

    /// A closed bracket whose level reached `peak` past its spine is an
    /// operand of the postfix link that opened it.
    fn take_operand(&mut self, height: usize) {
        self.heights[L_POSTFIX] = self.heights[L_POSTFIX].max(height);
    }

    /// The path a bracket group opened here hangs its content under: this
    /// level's spine, the binary / prefix links of the chain being read (they
    /// enclose whatever comes next) and the group's own link. The postfix
    /// links read before the group are its func / value, a sibling subtree of
    /// the content, and the operand heights sit in completed left operands:
    /// neither is on that path.
    fn content_spine(&self) -> usize {
        self.spine + self.counts[..L_POSTFIX].iter().sum::<usize>() + 1
    }

    /// A bracket group about to open: the postfix chain read so far is its
    /// func / value, so it becomes an operand height instead of staying a
    /// chain the content would be counted under (the estimate is unchanged:
    /// `links + heights` either way).
    fn fold_postfix(&mut self) {
        let folded = self.counts[L_POSTFIX] + self.heights[L_POSTFIX];
        self.heights[L_POSTFIX] = folded;
        self.counts[L_POSTFIX] = 0;
    }
}

/// Bracket-stack entry for the `{` of an f-string replacement field (never a
/// real bracket byte): closing it hands the bytes back to the string literal.
const FSTRING_BRACE: u8 = 0;

/// A string literal being read (prefix already consumed).
#[derive(Debug, Clone, Copy)]
struct Literal {
    quote: u8,
    triple: bool,
    fstring: bool,
}

/// Where [`Scanner::scan_literal`] stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LiteralStop {
    /// The literal ends; the payload is the offset just past the closing
    /// quote (at the newline of an unterminated single-quoted literal, or at
    /// the end of the source).
    Closed(usize),
    /// An f-string `{` opened a replacement field (pushed as a bracket); the
    /// payload is the offset just past it.
    Expression(usize),
}

struct Scanner<'a> {
    bytes: &'a [u8],
    pos: usize,
    /// Whether the next token is in operand position: after an operator, a
    /// separator, an opening bracket or a line start a `- + ~ *` is a prefix
    /// operator ([`MAX_PREFIX_DEPTH`]); after a value it is binary.
    expect_operand: bool,
    /// Open `(` / `[` / `{` and [`FSTRING_BRACE`]; the stack length is the
    /// bracket depth.
    brackets: Vec<u8>,
    /// Counters per bracket level; one entry more than `brackets` (index 0 =
    /// statement level).
    levels: Vec<Level>,
    /// Compound statement keywords (`if` / `for` / ...) on the current
    /// logical line at statement level (`if a: for b in c: ...`).
    statements: usize,
    /// Whether the last `:` read was a lambda's (`lambda:`): its body is a
    /// child, so a `lambda` right after it nests.
    after_lambda_colon: bool,
    /// Literals whose f-string replacement field is being read as code
    /// (innermost last); empty in plain code.
    literals: Vec<Literal>,
    /// Column widths of the open indentation levels (level 0 = column 0).
    indents: Vec<usize>,
    /// The current position starts a physical line whose indentation has not
    /// been processed yet.
    line_start: bool,
    /// Byte offset of the current physical line (violation anchor).
    line_offset: usize,
    /// The previous physical line ended with a backslash continuation.
    continued: bool,
}

impl Scanner<'_> {
    fn run(&mut self) -> Result<(), DepthViolation> {
        while self.pos < self.bytes.len() {
            if self.line_start {
                self.line_start = false;
                if self.brackets.is_empty() && !self.continued {
                    // A new logical line at statement level starts over: links
                    // and lambdas never span statements (implicit line joining
                    // only happens inside brackets).
                    self.levels[0] = Level::ZERO;
                    self.expect_operand = true;
                    self.consume_line_indentation()?;
                }
                self.continued = false;
                if self.pos >= self.bytes.len() {
                    break;
                }
            }
            let b = self.bytes[self.pos];
            match b {
                b'\n' => {
                    self.pos += 1;
                    self.line_start = true;
                }
                // A lone `\r` ends a line for CPython too (classic Mac line
                // endings); `\r\n` is handled by its `\n` so a continuation
                // before it stays one.
                b'\r' if self.peek(1) != Some(b'\n') => {
                    self.pos += 1;
                    self.line_start = true;
                }
                b'\\' if self.peek(1) == Some(b'\n') => {
                    self.pos += 2;
                    self.continued = true;
                    self.line_start = true;
                }
                b'\\' if self.peek(1) == Some(b'\r') && self.peek(2) == Some(b'\n') => {
                    self.pos += 3;
                    self.continued = true;
                    self.line_start = true;
                }
                b'#' => {
                    while self.pos < self.bytes.len()
                        && !matches!(self.bytes[self.pos], b'\n' | b'\r')
                    {
                        self.pos += 1;
                    }
                }
                b'\'' | b'"' => self.start_literal()?,
                b'(' | b'[' | b'{' => self.push_bracket(b)?,
                b')' | b']' | b'}' => {
                    let offset = self.pos;
                    self.pos += 1;
                    self.expect_operand = false;
                    if self.pop_bracket(offset)? == Some(FSTRING_BRACE) {
                        // The field's counters left with its level (what it
                        // reached is now the f-string's operand height); the
                        // chain around the f-string keeps counting.
                        self.resume_literal()?;
                    }
                }
                b'a'..=b'z' | b'A'..=b'Z' | b'_' => {
                    let start = self.pos;
                    self.pos = identifier_end(self.bytes, start);
                    self.count_keyword(start)?;
                    self.count_expression_word(start)?;
                }
                // `**` is one right-associative power link. Otherwise
                // `- + ~ *` in operand position are prefix operators (the
                // parser recurses on each) and after a value binary links at
                // their precedence level.
                b'*' if self.peek(1) == Some(b'*') => {
                    self.pos += 2;
                    self.charge_power(self.pos - 2)?;
                    self.expect_operand = true;
                }
                b'+' | b'-' => {
                    self.pos += 1;
                    let offset = self.pos - 1;
                    if self.expect_operand {
                        self.charge_prefix(L_UNARY, offset)?;
                    } else {
                        self.charge_binary(L_ADD, offset)?;
                    }
                    self.expect_operand = true;
                }
                b'*' | b'/' | b'%' | b'@' => {
                    let offset = self.pos;
                    self.pos += if b == b'/' && self.peek(1) == Some(b'/') {
                        2
                    } else {
                        1
                    };
                    if self.expect_operand {
                        // `*args`: a Starred operand, recursed on like unary.
                        self.charge_prefix(L_UNARY, offset)?;
                    } else {
                        self.charge_binary(L_MUL, offset)?;
                    }
                    self.expect_operand = true;
                }
                b'~' => {
                    self.pos += 1;
                    self.charge_prefix(L_UNARY, self.pos - 1)?;
                    self.expect_operand = true;
                }
                b'<' | b'>' => {
                    // Shift, augmented comparison or comparison; `<=` / `>=`
                    // must be one token or the `=` would end the element.
                    let offset = self.pos;
                    let second = self.peek(1);
                    self.pos += if matches!(second, Some(b'<') | Some(b'>') | Some(b'=')) {
                        2
                    } else {
                        1
                    };
                    let level = if matches!(second, Some(b'<') | Some(b'>')) {
                        L_SHIFT
                    } else {
                        L_CMP
                    };
                    self.charge_binary(level, offset)?;
                    self.expect_operand = true;
                }
                // `.` is an attribute link only before a name (possibly on
                // the next line): `...` and a trailing-dot float (`5.`) end
                // a value instead.
                b'.' => {
                    let link = self.attribute_link_follows(self.pos);
                    self.pos += 1;
                    if link {
                        self.charge_postfix(self.pos - 1)?;
                        self.expect_operand = true;
                    } else {
                        self.expect_operand = false;
                    }
                }
                // Bitwise operators double as set / dict / matrix operators;
                // `&` `|` `^` are only binary, one link either way.
                b'&' => {
                    self.pos += 1;
                    self.charge_binary(L_BAND, self.pos - 1)?;
                    self.expect_operand = true;
                }
                b'^' => {
                    self.pos += 1;
                    self.charge_binary(L_BXOR, self.pos - 1)?;
                    self.expect_operand = true;
                }
                b'|' => {
                    self.pos += 1;
                    self.charge_binary(L_BOR, self.pos - 1)?;
                    self.expect_operand = true;
                }
                b'!' => {
                    self.pos += if self.peek(1) == Some(b'=') { 2 } else { 1 };
                    self.charge_binary(L_CMP, self.pos - 1)?;
                    self.expect_operand = true;
                }
                b'=' => {
                    if self.peek(1) == Some(b'=') {
                        self.pos += 2;
                        self.charge_binary(L_CMP, self.pos - 2)?;
                    } else {
                        // Assignment / keyword / default: the value is a child,
                        // not a link on the current path.
                        self.pos += 1;
                        self.reset_siblings();
                    }
                    self.expect_operand = true;
                }
                b':' => {
                    if self.peek(1) == Some(b'=') {
                        self.pos += 2;
                        self.charge_binary(L_TERNARY, self.pos - 2)?;
                    } else {
                        self.pos += 1;
                        self.read_colon();
                        self.reset_siblings();
                    }
                    self.expect_operand = true;
                }
                b',' | b';' => {
                    self.pos += 1;
                    self.reset_siblings();
                    self.expect_operand = true;
                    // Elements / statements are siblings; a comma inside a
                    // lambda parameter list separates parameters only.
                    if self.top().lambda_params == 0 {
                        self.top_mut().lambdas = 0;
                    }
                }
                // Digits and non-ASCII bytes end a value (numbers,
                // identifiers); whitespace leaves the position unchanged.
                b'0'..=b'9' | 0x80..=0xff => {
                    self.pos += 1;
                    self.expect_operand = false;
                }
                _ => self.pos += 1,
            }
        }
        Ok(())
    }

    fn top(&self) -> Level {
        *self.levels.last().expect("level stack")
    }

    fn top_mut(&mut self) -> &mut Level {
        self.levels.last_mut().expect("level stack")
    }

    /// A `:` closes the innermost open lambda parameter list (its body is a
    /// child of that lambda); any other colon (`if x:`, dict pair, slice,
    /// annotation) ends the element, so lambdas counted at this level are
    /// closed by it.
    fn read_colon(&mut self) {
        let lambda_colon = self.top().lambda_params > 0;
        self.after_lambda_colon = lambda_colon;
        let top = self.top_mut();
        if lambda_colon {
            top.lambda_params -= 1;
        } else {
            top.lambdas = 0;
        }
    }

    fn peek(&self, ahead: usize) -> Option<u8> {
        self.bytes.get(self.pos + ahead).copied()
    }

    fn peek_at(&self, at: usize) -> Option<u8> {
        self.bytes.get(at).copied()
    }

    /// Whether the `.` at `dot` is followed by a name (whitespace and line
    /// breaks in between included), which makes it an attribute link.
    fn attribute_link_follows(&self, dot: usize) -> bool {
        let mut i = dot + 1;
        while matches!(
            self.bytes.get(i),
            Some(b' ' | b'\t' | b'\n' | b'\r' | b'\\')
        ) {
            i += 1;
        }
        matches!(self.bytes.get(i), Some(b'a'..=b'z' | b'A'..=b'Z' | b'_'))
    }

    /// A binary (left-associative) link at `level`: it sits on top of the
    /// completed left operand, whose higher-precedence chains it closes (the
    /// chain of the right operand starts fresh; the closed ones become the
    /// operand heights of this level). Refuse when the operator would land
    /// past the cap, anchored at `offset`.
    fn charge_binary(&mut self, level: usize, offset: usize) -> Result<(), DepthViolation> {
        let top = self.top_mut();
        let before = top.estimate() + 1;
        if before > MAX_EXPRESSION_DEPTH {
            return Err(DepthViolation::Expression {
                offset,
                depth: before,
            });
        }
        top.close_above(level);
        top.counts[level] += 1;
        self.check_estimate(offset)
    }

    /// A prefix link at `level` (`not`, unary, `await`): its operand is what
    /// follows, so the higher-precedence links already counted lie inside it
    /// and are folded into it (their operand heights too); the prefix cap
    /// applies to the prefix levels.
    fn charge_prefix(&mut self, level: usize, offset: usize) -> Result<(), DepthViolation> {
        let top = self.top_mut();
        let folded: usize = top.counts[level + 1..].iter().sum();
        let tallest = top.heights[level + 1..].iter().copied().max().unwrap_or(0);
        top.counts[level] += 1 + folded;
        top.counts[level + 1..].fill(0);
        top.heights[level] = top.heights[level].max(tallest);
        top.heights[level + 1..].fill(0);
        self.check_estimate(offset)
    }

    /// `**`: right-associative, so it keeps every chain at or below its own
    /// level (`await a ** b` binds as `(await a) ** b`, the `await` chain is
    /// live across it) and closes the attribute chains of its operands like
    /// any binary link (they stay counted as operand heights).
    fn charge_power(&mut self, offset: usize) -> Result<(), DepthViolation> {
        let top = self.top_mut();
        top.close_above(L_AWAIT);
        top.counts[L_POW] += 1;
        self.check_estimate(offset)
    }

    /// `.` `[` `(` `{`: the tightest links, nothing above them to close.
    fn charge_postfix(&mut self, offset: usize) -> Result<(), DepthViolation> {
        self.top_mut().counts[L_POSTFIX] += 1;
        self.check_estimate(offset)
    }

    /// Refuse past the prefix cap first (the parser overflows there
    /// earliest), then past the whole-chain cap. Records the estimate as the
    /// level's peak first: a closing bracket hands it back as operand height.
    fn check_estimate(&mut self, offset: usize) -> Result<(), DepthViolation> {
        let top = self.top_mut();
        let prefix = top.prefix_links();
        let estimate = top.estimate();
        top.peak = top.peak.max(estimate);
        if prefix > MAX_PREFIX_DEPTH {
            return Err(DepthViolation::Prefix {
                offset,
                depth: prefix,
            });
        }
        if estimate > MAX_EXPRESSION_DEPTH {
            return Err(DepthViolation::Expression {
                offset,
                depth: estimate,
            });
        }
        Ok(())
    }

    /// `,` `;` `:` `=` (and a comprehension `for`): what follows is a sibling
    /// of what precedes, the link counts start over.
    fn reset_siblings(&mut self) {
        let top = self.top_mut();
        top.counts = [0; LEVELS];
        top.heights = [0; LEVELS];
    }

    /// Push `kind` at `self.pos`: a call / subscript / group / display is
    /// one link on the current level and opens a new one whose content hangs
    /// under the chain around the group (not under the group's own func /
    /// value) and inherits the lambdas still open around it.
    fn push_bracket(&mut self, kind: u8) -> Result<(), DepthViolation> {
        self.top_mut().fold_postfix();
        self.charge_postfix(self.pos)?;
        self.open_level(kind)
    }

    /// Open `kind` at `self.pos` without a link of its own (an f-string
    /// replacement field: the f-string itself was charged).
    fn open_level(&mut self, kind: u8) -> Result<(), DepthViolation> {
        let spine = self.top().content_spine();
        let inherited = self.lambda_depth();
        self.brackets.push(kind);
        self.levels.push(Level {
            spine,
            peak: spine,
            inherited,
            ..Level::ZERO
        });
        self.pos += 1;
        self.expect_operand = true;
        if self.brackets.len() > MAX_BRACKET_DEPTH {
            return Err(DepthViolation::Brackets {
                offset: self.pos - 1,
                depth: self.brackets.len(),
            });
        }
        Ok(())
    }

    /// Pop the innermost bracket (a closer with nothing open is left to the
    /// tokenizer): what its level reached past its spine becomes the operand
    /// height of the link that opened it, so a later link charged above it
    /// is refused when the path through it would pass the cap. Returns the
    /// kind popped.
    fn pop_bracket(&mut self, offset: usize) -> Result<Option<u8>, DepthViolation> {
        if self.brackets.is_empty() {
            return Ok(None);
        }
        let inner = self.levels.pop().unwrap_or(Level::ZERO);
        let kind = self.brackets.pop();
        self.top_mut()
            .take_operand(inner.peak.saturating_sub(inner.spine));
        self.check_estimate(offset)?;
        Ok(kind)
    }

    /// Lambda nesting at the current position (open bodies outside this level
    /// plus the chain at this level).
    fn lambda_depth(&self) -> usize {
        let top = self.top();
        top.inherited + top.lambdas
    }

    /// Read the literal whose first quote byte is at `self.pos` (any prefix
    /// ends right before it). An f-string that opens a replacement field
    /// stays on [`Self::literals`] until its `}` closes; its first field
    /// charges the f-string as one link on the level it sits in.
    fn start_literal(&mut self) -> Result<(), DepthViolation> {
        let quote = self.bytes[self.pos];
        let literal = Literal {
            quote,
            triple: self.peek(1) == Some(quote) && self.peek(2) == Some(quote),
            fstring: has_fstring_prefix(self.bytes, self.pos),
        };
        let body = if literal.triple {
            self.pos + 3
        } else {
            self.pos + 1
        };
        match self.scan_literal(literal, body, true)? {
            // A closed string is a value; replacement-field code starts in
            // operand position.
            LiteralStop::Closed(end) => {
                self.pos = end;
                self.expect_operand = false;
            }
            LiteralStop::Expression(after_brace) => {
                self.literals.push(literal);
                self.pos = after_brace;
                self.expect_operand = true;
            }
        }
        Ok(())
    }

    /// Continue the innermost literal right after the `}` that closed its
    /// replacement field (`self.pos` is just past it).
    fn resume_literal(&mut self) -> Result<(), DepthViolation> {
        // Mid-line: a newline inside the field (3.12 f-strings) must not make
        // the rest of the literal look like indentation.
        self.line_start = false;
        let Some(&literal) = self.literals.last() else {
            return Ok(());
        };
        match self.scan_literal(literal, self.pos, false)? {
            LiteralStop::Closed(end) => {
                self.literals.pop();
                self.pos = end;
                self.expect_operand = false;
            }
            LiteralStop::Expression(after_brace) => {
                self.pos = after_brace;
                self.expect_operand = true;
            }
        }
        Ok(())
    }

    /// Skip the literal body starting at `pos`. Quotes, escapes and doubled
    /// braces are handled here; replacement-field code is handed back to
    /// [`Self::run`] so it is counted like any other code. `first_field`
    /// says whether a replacement field found here would be the literal's
    /// first (the f-string is charged once, not per field: fields are
    /// siblings in the AST).
    fn scan_literal(
        &mut self,
        literal: Literal,
        mut pos: usize,
        first_field: bool,
    ) -> Result<LiteralStop, DepthViolation> {
        let Literal {
            quote,
            triple,
            fstring,
        } = literal;
        let mut escaped = false;
        while pos < self.bytes.len() {
            let b = self.bytes[pos];
            if escaped {
                escaped = false;
                pos += 1;
                continue;
            }
            if b == b'\\' {
                escaped = true;
                pos += 1;
                continue;
            }
            if fstring && b == b'{' {
                if self.peek_at(pos + 1) == Some(b'{') {
                    pos += 2;
                    continue;
                }
                self.pos = pos;
                if first_field {
                    self.charge_postfix(pos)?;
                }
                self.open_level(FSTRING_BRACE)?;
                return Ok(LiteralStop::Expression(self.pos));
            }
            if fstring && b == b'}' && self.peek_at(pos + 1) == Some(b'}') {
                pos += 2;
                continue;
            }
            if b == quote {
                if !triple {
                    return Ok(LiteralStop::Closed(pos + 1));
                }
                if self.peek_at(pos + 1) == Some(quote) && self.peek_at(pos + 2) == Some(quote) {
                    return Ok(LiteralStop::Closed(pos + 3));
                }
                pos += 1;
                continue;
            }
            if matches!(b, b'\n' | b'\r') && !triple {
                // Unterminated single-quoted literal: the tokenizer ends it at
                // the newline (ruff reports it); the line end stays for `run`.
                return Ok(LiteralStop::Closed(pos));
            }
            pos += 1;
        }
        Ok(LiteralStop::Closed(pos))
    }

    /// Measure the leading whitespace of the line at `self.pos` and update
    /// the indentation stack. Blank and comment-only lines never change it.
    fn consume_line_indentation(&mut self) -> Result<(), DepthViolation> {
        self.line_offset = self.pos;
        self.statements = 0;
        let mut width = 0usize;
        loop {
            match self.peek(0) {
                Some(b' ') => width += 1,
                Some(b'\t') => width = (width / 8 + 1) * 8,
                Some(b'\x0c') => width = 0,
                _ => break,
            }
            self.pos += 1;
        }
        match self.peek(0) {
            None | Some(b'\n') | Some(b'#') => return Ok(()),
            Some(b'\r') if self.peek(1) == Some(b'\n') => return Ok(()),
            _ => {}
        }
        while self.indents.len() > 1 && *self.indents.last().unwrap() > width {
            self.indents.pop();
        }
        if *self.indents.last().unwrap() < width {
            self.indents.push(width);
            let depth = self.indents.len() - 1;
            if depth > MAX_INDENT_DEPTH {
                return Err(DepthViolation::Indent {
                    offset: self.line_offset,
                    depth,
                });
            }
        }
        Ok(())
    }

    /// `lambda` nests at any bracket depth when it is the body of the lambda
    /// before it (`: lambda`, `[lambda: lambda: ...]`), a default inside an
    /// open parameter list (`lambda a=lambda b: ...: ...`) or anything inside
    /// a lambda body (`lambda: [lambda: 0]`); a lambda that is an element, a
    /// dict value or a keyword argument with no lambda around it counts
    /// nothing. Statement keywords (`if` / `for` / ...) only nest at bracket
    /// depth 0, one statement per keyword on a logical line
    /// (`if a: for b in c: ...`).
    fn count_keyword(&mut self, start: usize) -> Result<(), DepthViolation> {
        let word = &self.bytes[start..self.pos];
        if word == b"lambda" {
            let outer = self.lambda_depth();
            let nested = outer > 0
                || (self.after_lambda_colon && self.preceded_by(start, b':'))
                || (self.top().lambda_params > 0 && self.preceded_by_lone_equals(start));
            self.top_mut().lambda_params += 1;
            if nested {
                self.top_mut().lambdas += 1;
                let depth = outer + 1;
                if depth > MAX_COMPOUND_DEPTH {
                    return Err(DepthViolation::Compound {
                        offset: start,
                        depth,
                    });
                }
            }
            return Ok(());
        }
        if self.brackets.is_empty() && is_compound_keyword(word) {
            self.statements += 1;
            if self.statements > MAX_COMPOUND_DEPTH {
                return Err(DepthViolation::Compound {
                    offset: start,
                    depth: self.statements,
                });
            }
        }
        Ok(())
    }

    /// Expression keywords are links: `not` / `await` are prefix operators
    /// (the parser recurses per link), `if` / `else` / `or` / `and` / `in` /
    /// `is` / `yield` are binary ones at their precedence; a comprehension
    /// `for` starts the next clause instead. `not in` and `is not` are one
    /// comparison link each (the tokenizer reads them as one operator and
    /// the AST holds them in one flat comparison), so the `not` of `not in`
    /// and the `not` after `is` are consumed with their partner. Any other
    /// word is a value or a keyword whose argument is not an expression link,
    /// so the next `- + ~ *` after it reads as binary, so at worst the first
    /// link of a prefix chain is charged to the loose cap, which still
    /// refuses past [`MAX_EXPRESSION_DEPTH`].
    fn count_expression_word(&mut self, start: usize) -> Result<(), DepthViolation> {
        let word = &self.bytes[start..self.pos];
        if word == b"for" && !self.brackets.is_empty() {
            self.reset_siblings();
            self.expect_operand = true;
            return Ok(());
        }
        if word == b"not" {
            if let Some(end) = self.next_word_end(b"in") {
                self.pos = end;
                self.charge_binary(L_CMP, start)?;
            } else {
                self.charge_prefix(L_NOT, start)?;
            }
            self.expect_operand = true;
            return Ok(());
        }
        if word == b"await" {
            self.charge_prefix(L_AWAIT, start)?;
            self.expect_operand = true;
            return Ok(());
        }
        let level = match word {
            b"if" | b"else" => L_TERNARY,
            b"or" | b"yield" => L_OR,
            b"and" => L_AND,
            b"in" => L_CMP,
            b"is" => {
                if let Some(end) = self.next_word_end(b"not") {
                    self.pos = end;
                }
                L_CMP
            }
            _ => {
                self.expect_operand = false;
                return Ok(());
            }
        };
        self.charge_binary(level, start)?;
        self.expect_operand = true;
        Ok(())
    }

    /// Offset just past `word` when the next token after the word that ends
    /// at `self.pos` (whitespace and line breaks in between) is exactly that
    /// word.
    fn next_word_end(&self, word: &[u8]) -> Option<usize> {
        let mut i = self.pos;
        while matches!(
            self.bytes.get(i),
            Some(b' ' | b'\t' | b'\n' | b'\r' | b'\\')
        ) {
            i += 1;
        }
        let after = i + word.len();
        if self.bytes.get(i..after) == Some(word)
            && !matches!(
                self.bytes.get(after),
                Some(b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_')
            )
        {
            Some(after)
        } else {
            None
        }
    }

    /// Offset of the first non-whitespace byte before `start` (whitespace
    /// includes the newlines of a multi-line bracketed lambda body), or the
    /// line start when there is none.
    fn previous_token(&self, start: usize) -> usize {
        let mut i = start;
        while i > 0 && matches!(self.bytes[i - 1], b' ' | b'\t' | b'\n' | b'\r') {
            i -= 1;
        }
        i
    }

    /// Whether the byte before `start` (skipping whitespace) is `byte`.
    fn preceded_by(&self, start: usize, byte: u8) -> bool {
        let at = self.previous_token(start);
        at > 0 && self.bytes[at - 1] == byte
    }

    /// Whether the byte before `start` (skipping whitespace) is a lone `=`
    /// (not `==` or an augmented assignment).
    fn preceded_by_lone_equals(&self, start: usize) -> bool {
        let at = self.previous_token(start);
        at > 1
            && self.bytes[at - 1] == b'='
            && !matches!(
                self.bytes[at - 2],
                b'=' | b'<'
                    | b'>'
                    | b'!'
                    | b'+'
                    | b'-'
                    | b'*'
                    | b'/'
                    | b'%'
                    | b'&'
                    | b'|'
                    | b'^'
                    | b':'
                    | b'@'
            )
    }
}

fn identifier_end(bytes: &[u8], start: usize) -> usize {
    let mut end = start;
    while end < bytes.len() && matches!(bytes[end], b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_')
    {
        end += 1;
    }
    end
}

/// Statement keywords that open a nested block when chained after `:` on one
/// logical line.
fn is_compound_keyword(word: &[u8]) -> bool {
    matches!(
        word,
        b"if"
            | b"elif"
            | b"else"
            | b"for"
            | b"while"
            | b"with"
            | b"try"
            | b"except"
            | b"finally"
            | b"def"
            | b"class"
    )
}

/// Whether the identifier token right before the quote at `quote_pos` is a
/// valid f-string prefix (`f`, `fr`, `rf` in any case). Other words glued to
/// the quote (`if"x": ...`) are not prefixes.
fn has_fstring_prefix(bytes: &[u8], quote_pos: usize) -> bool {
    let mut start = quote_pos;
    while start > 0 && matches!(bytes[start - 1], b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_') {
        start -= 1;
    }
    let prefix = bytes[start..quote_pos].to_ascii_lowercase();
    matches!(prefix.as_slice(), b"f" | b"fr" | b"rf")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Source generator for a nesting shape: the argument is the link count.
    type Shape = Box<dyn Fn(usize) -> String>;

    fn brackets(n: usize) -> String {
        format!("x = {}1{}\n", "(".repeat(n), ")".repeat(n))
    }

    #[test]
    fn brackets_at_cap_pass_one_more_is_refused() {
        assert_eq!(scan(&brackets(MAX_BRACKET_DEPTH)), Ok(()));
        let src = brackets(MAX_BRACKET_DEPTH + 1);
        let opener = src.find('(').unwrap() + MAX_BRACKET_DEPTH;
        assert_eq!(
            scan(&src),
            Err(DepthViolation::Brackets {
                offset: opener,
                depth: MAX_BRACKET_DEPTH + 1
            })
        );
        assert!(scan(&brackets(100_000)).is_err());
    }

    #[test]
    fn mismatched_brackets_never_panic_or_underflow() {
        assert_eq!(scan(")]}x = (((([[[\n"), Ok(()));
    }

    #[test]
    fn strings_comments_and_continuations_are_not_code() {
        // 300 brackets inside strings, raw strings, triple quotes, a comment,
        // a docstring with a quote escape and a continuation line.
        let many = "(".repeat(300);
        let src = format!(
            "s = '{many}'\nr = r\"{many}\"\nt = '''{many} \" '''\n# {many}\nq = \"a\\\"b{many}\"\nu = 1 + \\\n  (2)\n\"\"\"{many}\n{many}\"\"\"\n"
        );
        assert_eq!(scan(&src), Ok(()));
        // Brackets after a continuation are still code: the cap applies.
        let src = format!("u = 1 + \\\n  {}2{}\n", many, ")".repeat(300));
        assert!(matches!(scan(&src), Err(DepthViolation::Brackets { .. })));
    }

    #[test]
    fn fstring_expression_brackets_count_literal_braces_do_not() {
        let many = "(".repeat(MAX_BRACKET_DEPTH + 1);
        // Literal doubled braces are text, not nesting.
        assert_eq!(
            scan(&format!("s = f'{}{{}}}}'\n", "{{".repeat(500))),
            Ok(())
        );
        // Brackets inside an expression are real nesting for the parser.
        assert!(matches!(
            scan(&format!(
                "s = f'{{{many}1{}}}'\n",
                ")".repeat(MAX_BRACKET_DEPTH + 1)
            )),
            Err(DepthViolation::Brackets { .. })
        ));
        // At the cap the expression still passes; nested strings inside it
        // are skipped, not treated as code.
        let at_cap = "(".repeat(MAX_BRACKET_DEPTH - 2);
        assert_eq!(
            scan(&format!(
                "s = f\"{{{at_cap}d['(((']{}}}\"\n",
                ")".repeat(MAX_BRACKET_DEPTH - 2)
            )),
            Ok(())
        );
        // A keyword glued to a quote is not an f prefix.
        assert_eq!(scan("if\"x\": pass\n"), Ok(()));
    }

    #[test]
    fn fstring_field_code_counts_like_code_and_fields_are_siblings() {
        // Links inside a replacement field (attribute chains, nested
        // f-strings) are AST depth like anywhere else; a field carries the
        // chain it sits in -- the `+` links before it and the f-string's own
        // link (spines 1, 2, 3 here, 4 for the nested field).
        let attrs = |n: usize| {
            format!(
                "x = f\"{{a{}}}\" + f\"{{a{}}}\" + f\"{{f'{{a{}}}'}}\"\n",
                ".b".repeat(n),
                ".c".repeat(n),
                ".b".repeat(n)
            )
        };
        assert_eq!(scan(&attrs(MAX_EXPRESSION_DEPTH - 4)), Ok(()));
        // The first field to exceed is the first one; each field is its own
        // level, so no offset is shared between them.
        assert!(matches!(
            scan(&attrs(MAX_EXPRESSION_DEPTH - 3)),
            Err(DepthViolation::Expression { depth, .. }) if depth == MAX_EXPRESSION_DEPTH + 1
        ));
        // The chain around an f-string keeps counting across its fields: a
        // `+` chain threaded through f-strings is a `+` chain still (closing
        // a field used to restart the enclosing level, which let any length
        // of such a chain pass).
        let threaded = |n: usize| format!("x = 1{}\n", " + f\"{d}\" + 1".repeat(n));
        assert_eq!(scan(&threaded(1_200)), Ok(()));
        assert!(matches!(
            scan(&threaded(1_300)),
            Err(DepthViolation::Expression { depth, .. }) if depth == MAX_EXPRESSION_DEPTH + 1
        ));
        let after_attrs = format!(
            "x = a{}{}\n",
            ".b".repeat(2_000),
            " + f\"{d}\" + e".repeat(300)
        );
        assert!(matches!(
            scan(&after_attrs),
            Err(DepthViolation::Expression { .. })
        ));
        // Prefix operators inside a field hit the prefix cap.
        let prefix = |n: usize| format!("x = f\"{{{}}}\"\n", "not ".repeat(n));
        assert_eq!(scan(&prefix(MAX_PREFIX_DEPTH)), Ok(()));
        assert!(matches!(
            scan(&prefix(MAX_PREFIX_DEPTH + 1)),
            Err(DepthViolation::Prefix { depth, .. }) if depth == MAX_PREFIX_DEPTH + 1
        ));
        // Two nested fields carry two openers on the spine.
        let nested = format!(
            "x = f\"{{f'{{a{}}}'}}\"\n",
            ".b".repeat(MAX_EXPRESSION_DEPTH - 1)
        );
        let last = nested.rfind(".b").unwrap();
        assert_eq!(
            scan(&nested),
            Err(DepthViolation::Expression {
                offset: last,
                depth: MAX_EXPRESSION_DEPTH + 1
            })
        );
        // Fields of one f-string are siblings: many short fields pass, and
        // a dict display inside a field is a code brace, not a field.
        let fields: String = (0..20_000).map(|i| format!("{{a{i}}}")).collect();
        assert_eq!(scan(&format!("s = f\"{fields}\"\n")), Ok(()));
        assert_eq!(scan("s = f\"{ {1: 2}['k'] }\"\n"), Ok(()));
        // A newline inside a field (3.12 f-strings) keeps the literal going
        // and does not turn the rest of the line into indentation.
        assert_eq!(scan("s = f\"{a\n.b}\"\nx = (1)\n"), Ok(()));
        assert_eq!(scan("s = f\"{a\".b\n"), Ok(()));
    }

    #[test]
    fn unterminated_single_quoted_string_ends_at_newline() {
        // The stray quote must not swallow the next line's nesting.
        let src = format!("s = \"oops\n{}\n", brackets(MAX_BRACKET_DEPTH + 1));
        assert!(matches!(scan(&src), Err(DepthViolation::Brackets { .. })));
    }

    #[test]
    fn indentation_at_cap_passes_one_more_is_refused() {
        let ok: String = (0..MAX_INDENT_DEPTH)
            .map(|i| format!("{}if a:\n", " ".repeat(i)))
            .chain(std::iter::once(format!(
                "{}pass\n",
                " ".repeat(MAX_INDENT_DEPTH)
            )))
            .collect();
        assert_eq!(scan(&ok), Ok(()));
        let deep: String = (0..=MAX_INDENT_DEPTH)
            .map(|i| format!("{}if a:\n", " ".repeat(i)))
            .chain(std::iter::once(format!(
                "{}pass\n",
                " ".repeat(MAX_INDENT_DEPTH + 1)
            )))
            .collect();
        // The 101st `if` line is level 100 (allowed); the `pass` body under
        // it is the refused level 101.
        let refused_line = deep.trim_end_matches('\n').rfind('\n').unwrap() + 1;
        assert_eq!(
            scan(&deep),
            Err(DepthViolation::Indent {
                offset: refused_line,
                depth: MAX_INDENT_DEPTH + 1
            })
        );
        // Tabs count 8 columns: one level per tab, same cap.
        let tabs: String = (0..=MAX_INDENT_DEPTH)
            .map(|i| format!("{}x = 1\n", "\t".repeat(i)))
            .collect();
        assert_eq!(scan(&tabs), Ok(()));
        let tabs: String = (0..=MAX_INDENT_DEPTH + 1)
            .map(|i| format!("{}x = 1\n", "\t".repeat(i)))
            .collect();
        assert!(matches!(scan(&tabs), Err(DepthViolation::Indent { .. })));
        let mixed = "a\n\t\tb\n\n# comment\n\tc\n      d\n";
        assert_eq!(scan(mixed), Ok(()));
    }

    #[test]
    fn inline_compound_chains_are_capped_but_normal_lines_are_not() {
        let chain = |kw: &str, n: usize| format!("{}1\n", format!("{kw} a: ").repeat(n));
        assert_eq!(scan(&chain("if", MAX_COMPOUND_DEPTH)), Ok(()));
        let src = chain("if", MAX_COMPOUND_DEPTH + 1);
        let last = src.rfind("if").unwrap();
        assert_eq!(
            scan(&src),
            Err(DepthViolation::Compound {
                offset: last,
                depth: MAX_COMPOUND_DEPTH + 1
            })
        );
        // Lambdas nest through their bodies: counted at any bracket depth
        // (the first one follows `[`/`=`, only `: lambda` is a nesting).
        let lambdas = |n: usize| format!("f = [{}0]\n", "lambda: ".repeat(n));
        assert_eq!(scan(&lambdas(MAX_COMPOUND_DEPTH + 1)), Ok(()));
        let src = lambdas(MAX_COMPOUND_DEPTH + 2);
        let last = src.rfind("lambda").unwrap();
        assert_eq!(
            scan(&src),
            Err(DepthViolation::Compound {
                offset: last,
                depth: MAX_COMPOUND_DEPTH + 1
            })
        );
        let src = format!("f = {}0\n", "lambda: ".repeat(MAX_COMPOUND_DEPTH + 2));
        assert!(matches!(scan(&src), Err(DepthViolation::Compound { .. })));
        // One lambda per physical line inside brackets is still a body chain.
        let src = format!(
            "f = [\n    lambda:\n{}    0]\n",
            "    lambda:\n".repeat(MAX_COMPOUND_DEPTH + 1)
        );
        assert!(matches!(scan(&src), Err(DepthViolation::Compound { .. })));
        // Sibling lambdas and dict values do not nest.
        let siblings: String = (0..500).map(|i| format!("g{i} = lambda: {i}\n")).collect();
        assert_eq!(scan(&siblings), Ok(()));
        let dict = format!(
            "d = {{{}}}\n",
            (0..500)
                .map(|i| format!("{i}: lambda: {i}, "))
                .collect::<String>()
        );
        assert_eq!(scan(&dict), Ok(()));
        // Comprehension keywords live inside brackets; ternaries and
        // multi-line blocks count one per logical line.
        assert_eq!(
            scan("x = [i for i in range(3) if i if i else i]\ny = 1 if a else 2 if b else 3\nif a:\n  for b in c:\n    with d:\n      pass\n"),
            Ok(())
        );
    }

    /// Lambda nesting is counted through bodies and defaults, whatever the
    /// brackets and commas around them; sibling lambdas never accumulate.
    #[test]
    fn lambda_nesting_follows_bodies_and_defaults() {
        let last_refused = |src: &str| {
            let last = src.rfind("lambda").unwrap();
            assert_eq!(
                scan(src),
                Err(DepthViolation::Compound {
                    offset: last,
                    depth: MAX_COMPOUND_DEPTH + 1
                })
            )
        };
        // A dict value is a sibling, but its body chain nests.
        let dict_chain = format!(
            "d = {{1: {}0}}\n",
            "lambda: ".repeat(MAX_COMPOUND_DEPTH + 2)
        );
        last_refused(&dict_chain);
        assert_eq!(
            scan(&format!(
                "d = {{1: {}0}}\n",
                "lambda: ".repeat(MAX_COMPOUND_DEPTH + 1)
            )),
            Ok(())
        );
        // Defaults nest through the parameter list, commas included
        // (`lambda a=0, b=lambda a=0, b=...: 0: 0`).
        let defaults = |n: usize| {
            format!(
                "f = {}0{}\n",
                (0..n)
                    .map(|i| format!("lambda a{i}=0, b{i}="))
                    .collect::<String>(),
                ": 0".repeat(n)
            )
        };
        assert_eq!(scan(&defaults(MAX_COMPOUND_DEPTH + 1)), Ok(()));
        last_refused(&defaults(MAX_COMPOUND_DEPTH + 2));
        // The lambdas open outside a bracket are still open inside it, even
        // past a comma at the inner level.
        let nested = format!(
            "x = [{}[a, b][lambda: lambda: 0]]\n",
            "lambda: ".repeat(MAX_COMPOUND_DEPTH)
        );
        last_refused(&nested);
        assert_eq!(
            scan(&format!(
                "x = [{}[a, b][lambda: 0]]\n",
                "lambda: ".repeat(MAX_COMPOUND_DEPTH)
            )),
            Ok(())
        );
        // Elements and keyword arguments are siblings, parenthesized or not.
        let elements = format!("f = [{}]\n", vec!["lambda: lambda: 0"; 2_000].join(", "));
        assert_eq!(scan(&elements), Ok(()));
        let kwargs = format!(
            "f({})\n",
            (0..2_000)
                .map(|i| format!("a{i}=lambda b{i}: {i}"))
                .collect::<Vec<_>>()
                .join(", ")
        );
        assert_eq!(scan(&kwargs), Ok(()));
        let parenthesized = format!(
            "f({})\n",
            (0..2_000)
                .map(|i| format!("a{i}=(lambda b{i}=lambda: {i})"))
                .collect::<Vec<_>>()
                .join(", ")
        );
        assert_eq!(scan(&parenthesized), Ok(()));
        assert_eq!(scan("x = {1: lambda: 0, 2: lambda: lambda: 0}\n"), Ok(()));
    }

    /// Links are counted per statement: a long body of plain call lines is
    /// flat in the AST and must pass, continuation lines are one statement.
    #[test]
    fn statement_lines_do_not_accumulate() {
        let body = |line: &str| format!("def f(self):\n{}", format!("    {line}\n").repeat(3_000));
        assert_eq!(scan(&body("self.foo.bar()")), Ok(()));
        assert_eq!(scan(&body("logger.info(\"x\")")), Ok(()));
        assert_eq!(scan(&format!("{}\n", "@a.b.c\n".repeat(3_000))), Ok(()));
        assert_eq!(scan(&body("self.handler.lookup(key).run(value)")), Ok(()));
        let continued = format!(
            "x = 1 + \\\n{} 1\n",
            " 1 + \\\n".repeat(MAX_EXPRESSION_DEPTH)
        );
        assert!(matches!(
            scan(&continued),
            Err(DepthViolation::Expression { .. })
        ));
    }

    #[test]
    fn expression_links_are_capped_whatever_the_line_shape() {
        // Every shape below nests one AST level per link without keeping a
        // bracket open; each was a process abort at 100k before the cap.
        // `base` is the links before the first repeat, `per` the links each
        // repeat adds: the estimate is `base + per * n`.
        let shapes: [(&str, Shape, usize, usize); 10] = [
            (
                "binop",
                Box::new(|n| format!("x = 1{}\n", " + 1".repeat(n))),
                0,
                1,
            ),
            (
                "binop_lines",
                Box::new(|n| format!("x = (1\n{} )\n", " + 1\n".repeat(n))),
                1,
                1,
            ),
            (
                "attribute",
                Box::new(|n| format!("x = a{}\n", ".b".repeat(n))),
                0,
                1,
            ),
            (
                "attribute_lines",
                Box::new(|n| format!("x = (a\n{} )\n", ".b\n".repeat(n))),
                1,
                1,
            ),
            (
                "subscript",
                Box::new(|n| format!("x = a{}\n", "[b]".repeat(n))),
                0,
                1,
            ),
            (
                "call",
                Box::new(|n| format!("x = f(g){}\n", "(g)".repeat(n))),
                1,
                1,
            ),
            (
                "ternary",
                Box::new(|n| format!("x = [{}1]\n", "1 if c else ".repeat(n))),
                1,
                2,
            ),
            // Multi-byte comparison tokens are one link; the `=` of `<=`
            // must not end the element.
            (
                "compare",
                Box::new(|n| format!("x = a{}\n", " <= b".repeat(n))),
                0,
                1,
            ),
            (
                "not_equal",
                Box::new(|n| format!("x = a{}\n", " != b".repeat(n))),
                0,
                1,
            ),
            (
                "shift",
                Box::new(|n| format!("x = a{}\n", " << b".repeat(n))),
                0,
                1,
            ),
        ];
        for (name, shape, base, per) in &shapes {
            assert!(scan(&shape(200)).is_ok(), "{name} at 200 links must pass");
            // Exactly at the cap passes (the boundary is `> cap`, never `>=`).
            let at_cap = (MAX_EXPRESSION_DEPTH - base) / per;
            assert_eq!(scan(&shape(at_cap)), Ok(()), "{name} at the cap");
            let src = shape(at_cap + 1);
            let err = scan(&src).expect_err(name);
            assert!(
                matches!(err, DepthViolation::Expression { depth, .. } if depth == MAX_EXPRESSION_DEPTH + 1),
                "{name}: {err:?}"
            );
            assert!(
                scan(&shape(100_000)).is_err(),
                "{name} at 100k must be refused"
            );
        }
        // Machine-generated tables legitimately chain ~1,600 binary
        // operators in one statement (sympy polynomials): they must pass.
        let polynomial = format!("x = 1{}\n", " + 1".repeat(2_000));
        assert_eq!(scan(&polynomial), Ok(()));
        // A mixed-precedence polynomial (sympy `resolvent_lookup.py`: ~500
        // terms of `c*s1**2*s3*s4**3*s5*s6`, ~8 operator bytes per term but
        // one `+` level per term) counts per precedence level and passes; a
        // byte count (~5,000) would refuse it.
        let mixed: String = (0..600)
            .map(|i| format!("{}s1**2*s3*s4**3*s5*s6", 3 * i + 1))
            .collect::<Vec<_>>()
            .join(" + ");
        assert_eq!(scan(&format!("x = {mixed}\n")), Ok(()));
        // A sum of products is as deep as its `+` chain plus one `*` link:
        // the `*` chains of separate terms are siblings, only the longest
        // one counts (summing them would refuse this at 2,599).
        let products: String = (0..1_300)
            .map(|i| format!("{}*s1", i))
            .collect::<Vec<_>>()
            .join(" + ");
        assert_eq!(scan(&format!("x = {products}\n")), Ok(()));
        // One term's `*` chain still adds to the `+` spine: 2,500 terms with
        // five `*` each is past the cap (2,499 `+` and 5 `*` on one path).
        let deep: String = (0..2_500)
            .map(|i| format!("{}*s1*s2*s3*s4*s5", i))
            .collect::<Vec<_>>()
            .join(" + ");
        assert!(matches!(
            scan(&format!("x = {deep}\n")),
            Err(DepthViolation::Expression { .. })
        ));
        // Chains in completed left operands are still on the left spine: a
        // `*` chain, then `+`, then `<<` nest as deep as their sum. Restarting
        // the counters per level let this shape hide 7,500 real levels behind
        // a 2,500 estimate.
        let stacked = |n: usize| {
            format!(
                "x = a{}{}{}\n",
                " * a".repeat(n),
                " + a".repeat(n),
                " << a".repeat(n)
            )
        };
        assert_eq!(scan(&stacked(833)), Ok(()));
        assert!(matches!(
            scan(&stacked(834)),
            Err(DepthViolation::Expression { depth, .. }) if depth == MAX_EXPRESSION_DEPTH + 1
        ));
        let extreme = format!(
            "x = a{}{}{}\n",
            " * a".repeat(2_499),
            " + a".repeat(2_499),
            " << a".repeat(2_500)
        );
        assert!(scan(&extreme).is_err());
        // A ternary's `if`/`else` count two links per level: half the chain
        // is enough to hit the cap.
        let ternary = format!(
            "x = [{}1]\n",
            "1 if c else ".repeat(MAX_EXPRESSION_DEPTH / 2 + 1)
        );
        assert!(matches!(
            scan(&ternary),
            Err(DepthViolation::Expression { .. })
        ));
    }

    #[test]
    fn closed_groups_stay_on_the_left_spine_and_not_under_their_func() {
        // What a closed group reached stays with the link that opened it: the
        // AST has the group's chain directly under the links charged later
        // (parentheses are transparent), so they add up. A per-level estimate
        // that forgot completed groups let this shape hide 2,400 real levels
        // behind every 100 new ones.
        let chain = |n: usize| " + a".repeat(n);
        let wrapped =
            |inner: usize, outer: usize| format!("x = (a{}){}\n", chain(inner), chain(outer));
        assert_eq!(scan(&wrapped(2_400, 99)), Ok(()));
        assert!(matches!(
            scan(&wrapped(2_400, 100)),
            Err(DepthViolation::Expression { depth, .. }) if depth == MAX_EXPRESSION_DEPTH + 1
        ));
        // Two groups deep: the inner chain is under the outer group's link
        // and the outer chain, so the outer chain gets fewer links, and the
        // outer group's result is again an operand of the statement chain.
        let nested = |inner: usize, mid: usize, outer: usize| {
            format!("x = ((a{}){}){}\n", chain(inner), chain(mid), chain(outer))
        };
        assert_eq!(scan(&nested(2_400, 98, 0)), Ok(()));
        assert!(matches!(
            scan(&nested(2_400, 98, 1)),
            Err(DepthViolation::Expression { depth, .. }) if depth == MAX_EXPRESSION_DEPTH + 1
        ));
        assert!(scan(&nested(2_400, 99, 0)).is_err());
        // The same inside an f-string replacement field.
        let field = format!("x = f\"{{(a{}{})}}\"\n", chain(2_400), chain(98));
        assert_eq!(scan(&field), Ok(()));
        let field_over = format!("x = f\"{{(a{}{})}}\"\n", chain(2_400), chain(99));
        assert!(matches!(
            scan(&field_over),
            Err(DepthViolation::Expression { depth, .. }) if depth == MAX_EXPRESSION_DEPTH + 1
        ));
        // The func / value chain of a group is a sibling subtree of its
        // content (the call node holds both): only the deeper one counts, so
        // a long attribute chain called with a long argument passes. An
        // estimate that hung the content under the chain refused this.
        let func = format!("x = a{}(a{})\n", ".b".repeat(1_300), ".c".repeat(1_200));
        assert_eq!(scan(&func), Ok(()));
        let func_over = format!("x = a{}(a{})\n", ".b".repeat(1_300), ".c".repeat(1_201));
        assert_eq!(scan(&func_over), Ok(()));
        // ... while a link charged after the group sits above both.
        let after = format!(
            "x = a{}(a{}).d{}\n",
            ".b".repeat(1_300),
            ".c".repeat(1_199),
            ".d".repeat(1_200)
        );
        assert!(matches!(
            scan(&after),
            Err(DepthViolation::Expression { depth, .. }) if depth == MAX_EXPRESSION_DEPTH + 1
        ));
        // Sibling operands never add: two deep groups around one `+`, or two
        // deep f-strings around one `+`, are as deep as the deeper one.
        let groups = format!("x = (a{}) + (a{})\n", chain(2_400), chain(2_400));
        assert_eq!(scan(&groups), Ok(()));
        let fstrings = format!(
            "x = f\"{{a{}}}\" + f\"{{a{}}}\"\n",
            ".b".repeat(2_400),
            ".c".repeat(2_400)
        );
        assert_eq!(scan(&fstrings), Ok(()));
        // ... and a postfix chain charged after a group or an f-string sits
        // above what it reached.
        let dotted = format!(
            "x = f\"{{a{}}}\".d{}\n",
            ".b".repeat(2_400),
            ".d".repeat(100)
        );
        assert!(matches!(
            scan(&dotted),
            Err(DepthViolation::Expression { depth, .. }) if depth == MAX_EXPRESSION_DEPTH + 1
        ));
    }

    /// Prefix operators (`not` / `await`, unary `- + ~ *` in operand
    /// position) recurse in the parser itself and get the tighter cap.
    #[test]
    fn prefix_links_are_capped_tighter() {
        let shapes: [(&str, Shape); 6] = [
            ("not", Box::new(|n| format!("x = {}1\n", "not ".repeat(n)))),
            ("minus", Box::new(|n| format!("x = {}1\n", "-".repeat(n)))),
            ("plus", Box::new(|n| format!("x = {}1\n", "+".repeat(n)))),
            ("tilde", Box::new(|n| format!("x = {}1\n", "~".repeat(n)))),
            ("spaced", Box::new(|n| format!("x = {}1\n", "- ".repeat(n)))),
            (
                "await",
                Box::new(|n| format!("async def f():\n    return {}x\n", "await ".repeat(n))),
            ),
        ];
        for (name, shape) in &shapes {
            assert_eq!(scan(&shape(MAX_PREFIX_DEPTH)), Ok(()), "{name} at cap");
            let err = scan(&shape(MAX_PREFIX_DEPTH + 1)).expect_err(name);
            assert!(
                matches!(err, DepthViolation::Prefix { depth, .. } if depth == MAX_PREFIX_DEPTH + 1),
                "{name}: {err:?}"
            );
            assert!(
                scan(&shape(100_000)).is_err(),
                "{name} at 100k must be refused"
            );
        }
        // After a keyword the first `-` reads as binary (the position tracker
        // does not model statement keywords), the rest stay prefix: the chain
        // trips the prefix cap one link late at worst.
        let after_return = format!(
            "def f():\n    return {}x\n",
            "-".repeat(MAX_PREFIX_DEPTH + 2)
        );
        assert!(matches!(
            scan(&after_return),
            Err(DepthViolation::Prefix { .. })
        ));
        // `1 - -1`: the first `-` is binary, the second prefix.
        assert_eq!(scan("x = 1 - -1\n"), Ok(()));
        // `**` chains recurse in the parser too; each `**` is one prefix
        // link, so the chain is refused far below the measured ~4,093
        // overflow, while the separate `s**2` factors of a polynomial (closed
        // by the next `*`) never accumulate: they count as `*` links only.
        let power = format!("x = a{}\n", "**a".repeat(MAX_PREFIX_DEPTH + 1));
        assert!(matches!(scan(&power), Err(DepthViolation::Prefix { .. })));
        let factors = |n: usize| format!("x = a{}\n", "**2*b".repeat(n));
        assert_eq!(scan(&factors(MAX_PREFIX_DEPTH + 1)), Ok(()));
        assert!(matches!(
            scan(&factors(MAX_EXPRESSION_DEPTH + 1)),
            Err(DepthViolation::Expression { .. })
        ));
    }

    #[test]
    fn siblings_do_not_accumulate() {
        // Long but flat: every element restarts the link count.
        let floats = format!("v = [{}]\n", vec!["-1.5e-3"; 100_000].join(", "));
        assert_eq!(scan(&floats), Ok(()));
        let sums = format!("v = [{}]\n", vec!["[x + y, x - y]"; 100_000].join(",\n"));
        assert_eq!(scan(&sums), Ok(()));
        let kwargs = format!(
            "f({})\n",
            (0..100_000)
                .map(|i| format!("a{i}=b{i} + 1"))
                .collect::<Vec<_>>()
                .join(", ")
        );
        assert_eq!(scan(&kwargs), Ok(()));
        let dict = format!(
            "d = {{{}}}\n",
            (0..100_000)
                .map(|i| format!("{i}: {{'k': v{i} * 2}}"))
                .collect::<Vec<_>>()
                .join(", ")
        );
        assert_eq!(scan(&dict), Ok(()));
        let comprehension = format!("v = [i + j{}]\n", " for i in r for j in r".repeat(20_000));
        assert_eq!(scan(&comprehension), Ok(()));
        let args = format!(
            "f({})\n",
            (0..100_000)
                .map(|i| format!("a{i}"))
                .collect::<Vec<_>>()
                .join(", ")
        );
        assert_eq!(scan(&args), Ok(()));
        // Statement separators and annotated defaults.
        assert_eq!(
            scan("x = -1; y = +2; z = ~3\ndef f(a: int = 1 + 2, b: int = 3 + 4) -> int:\n    return a if b else c\n"),
            Ok(())
        );
        assert_eq!(scan("if a + b and c + d:\n    x = (y := f(x))\n"), Ok(()));
        assert_eq!(
            scan("import a.b.c\nfrom .rel.mod import x\n@dec.a.b(c.d)\ndef g(): pass\n"),
            Ok(())
        );
        assert_eq!(
            scan("x = {i: [j + 1, k + 2] for i in range(3) for j in range(3)}\n"),
            Ok(())
        );
        assert_eq!(scan("m = a[1 + 1:2 + 2, 3 + 3:4 + 4]\n"), Ok(()));
        assert_eq!(scan("match p:\n    case {'a': [1, 2], 'b': x}:\n        pass\n    case 1 | 2 | 3:\n        pass\n"), Ok(()));
    }

    /// `not in` / `is not` are one comparison link (flat in the AST), a lone
    /// `\r` ends a line like `\n`, and `...` / a trailing-dot float end a
    /// value instead of opening an attribute link.
    #[test]
    fn compound_comparison_words_lone_cr_and_dots_are_read_right() {
        let not_in = |n: usize| format!("x = a{}\n", " not in b".repeat(n));
        assert_eq!(scan(&not_in(1_000)), Ok(()));
        let is_not = |n: usize| format!("x = a{}\n", " is not b".repeat(n));
        assert_eq!(scan(&is_not(1_000)), Ok(()));
        // `not` alone is still a prefix link; names starting with the words
        // are names.
        assert!(matches!(
            scan(&format!("x = {}1\n", "not ".repeat(MAX_PREFIX_DEPTH + 1))),
            Err(DepthViolation::Prefix { .. })
        ));
        assert_eq!(scan("y = a not_b in_x\n"), Ok(()));
        assert_eq!(scan("y = [i for i in r if i not in s is not t]\n"), Ok(()));
        // Lone `\r` line endings: every statement restarts the counts, a
        // comment ends at the `\r`, and `\` before `\r\n` still continues.
        let cr_lines = format!("{}\r", "self.foo.bar()\r".repeat(3_000));
        assert_eq!(scan(&cr_lines), Ok(()));
        let cr_comment = format!("# note\rx = 1{}\r", " + 1".repeat(MAX_EXPRESSION_DEPTH + 1));
        assert!(matches!(
            scan(&cr_comment),
            Err(DepthViolation::Expression { .. })
        ));
        assert_eq!(scan("x = 1 + \\\r\n  2\r\n"), Ok(()));
        let cr_continued = format!(
            "x = 1 + \\\r\n{} 1\r\n",
            " 1 + \\\r\n".repeat(MAX_EXPRESSION_DEPTH)
        );
        assert!(matches!(
            scan(&cr_continued),
            Err(DepthViolation::Expression { .. })
        ));
        // `...` and `5.` end a value: the following `-` is a binary link.
        let ellipsis = format!("x = ...{}\n", " - ...".repeat(300));
        assert_eq!(scan(&ellipsis), Ok(()));
        let floats = format!("x = 5.{}\n", " - 5.".repeat(600));
        assert_eq!(scan(&floats), Ok(()));
        assert!(matches!(
            scan(&format!(
                "x = 5.{}\n",
                " - 5.".repeat(MAX_EXPRESSION_DEPTH + 1)
            )),
            Err(DepthViolation::Expression { .. })
        ));
        // An attribute link may wrap after the dot.
        let wrapped = format!("x = (a{} b)\n", ".\nb".repeat(MAX_EXPRESSION_DEPTH));
        assert!(matches!(
            scan(&wrapped),
            Err(DepthViolation::Expression { .. })
        ));
    }

    #[test]
    fn crlf_and_real_modules_pass() {
        assert_eq!(
            scan("def f():\r\n    if a:\r\n        return (1, [2, {3: 4}])\r\n"),
            Ok(())
        );
        assert_eq!(scan(""), Ok(()));
        assert_eq!(scan("\n\n\n"), Ok(()));
        assert_eq!(
            scan(&format!(
                "class Avatar(object):\n    def f(self):\n        x = {}1{}\n",
                "(".repeat(MAX_BRACKET_DEPTH),
                ")".repeat(MAX_BRACKET_DEPTH)
            )),
            Ok(())
        );
        // Non-ASCII identifiers and text around structure.
        assert_eq!(scan("变量 = 对象.方法(1) + 2  # 注释\n"), Ok(()));
        assert_eq!(scan("s = f\"{对象.方法()}\"\n"), Ok(()));
    }

    /// Every shipped script passes the scan: the caps must never refuse a
    /// real KBEngine project (a refusal here means a cap or a boundary rule
    /// is wrong, not that the script is too deep).
    #[test]
    fn demo_scripts_pass_the_scan() {
        let roots = [
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../templates/assets"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../templates/godot-client"),
        ];
        let mut scanned = 0usize;
        for root in roots {
            for path in python_files(std::path::Path::new(root)) {
                let source = std::fs::read_to_string(&path).unwrap();
                assert_eq!(
                    scan(&source),
                    Ok(()),
                    "{}",
                    path.strip_prefix(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
                        .unwrap()
                        .display()
                );
                scanned += 1;
            }
        }
        assert!(scanned > 100, "corpus not found: {scanned} files");
    }

    fn python_files(root: &std::path::Path) -> Vec<std::path::PathBuf> {
        let mut out = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                // Symlinked directories are not followed (fixture trees carry
                // links; a cycle would never end the walk).
                match entry.file_type() {
                    Ok(kind) if kind.is_symlink() => continue,
                    Ok(kind) if kind.is_dir() => {
                        if path.file_name().and_then(|n| n.to_str()) != Some("__pycache__") {
                            stack.push(path);
                        }
                    }
                    Ok(_) => {
                        if path.extension().and_then(|e| e.to_str()) == Some("py") {
                            out.push(path);
                        }
                    }
                    Err(_) => {}
                }
            }
        }
        out.sort();
        out
    }
}
