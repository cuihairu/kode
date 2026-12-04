//! Identifier occurrence extraction + reverse index (RUST-RW-REFS-001 step ①).
//!
//! The RW (find-references) face previously scanned the whole workspace per
//! query on the main thread: a synchronous lexical token walk over every
//! `.py` file plus per-site statement re-joining. This module is the resident
//! replacement: occurrences are extracted from the parse AST at index time and
//! looked up by identifier name in O(log n).
//!
//! Classification mirrors the TS lexical classifier
//! (`src/backend/rwReferencesCore.ts:classifyRwPythonSite`) on the classes it
//! is built for — declaration, plain read, plain write, augmented/subscript
//! dual, delete, attribute read/write — so the two faces agree on the corpus
//! that matters for KBEngine entity scripts. As an AST face it additionally
//! surfaces references the TS string-masking scanner masks away (f-string
//! interpolation, keyword-argument names, import bindings, function parameters,
//! comprehension targets). Those are documented divergences, not parity
//! targets; see the module tests.
//!
//! The index keeps a per-file site list (replacement unit) and a name -> site
//! reverse map, mirroring the shape of `SymbolIndex` in kode-index: one file
//! changing re-registers only that file's occurrences. Resident sites are
//! compact (bitflag kinds, `u32` positions, interned file/symbol names) because
//! a thousand-file corpus carries ~10^6 sites; the public [`RwOccurrence`]
//! lookup result is materialized per query and is allowed to be generous.

use std::collections::BTreeMap;
use std::sync::Arc;

use ruff_python_ast::visitor::{self, Visitor};
use ruff_python_ast::{self as ast, Expr, ExprContext, Stmt};

use crate::parse::ParsedAst;

/// How an occurrence site is used (mirrors the TS `RwKind` union).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum RwOccurrenceKind {
    /// The name is read (load context, or a call/annotation/parameter face).
    Read,
    /// The name is written (assignment target).
    Write,
    /// The name is deleted (`del`).
    Delete,
    /// The name is a declaration or a type-annotation position — a
    /// definition-side site, not a runtime read or write.
    Other,
}

/// One site's usage kinds as a cheap bitflag set (resident representation).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RwOccurrenceKinds(u8);

impl RwOccurrenceKinds {
    const READ_BIT: u8 = 0b0001;
    const WRITE_BIT: u8 = 0b0010;
    const DELETE_BIT: u8 = 0b0100;
    const OTHER_BIT: u8 = 0b1000;

    pub fn read() -> Self {
        Self(Self::READ_BIT)
    }
    pub fn write() -> Self {
        Self(Self::WRITE_BIT)
    }
    pub fn delete() -> Self {
        Self(Self::DELETE_BIT)
    }
    pub fn other() -> Self {
        Self(Self::OTHER_BIT)
    }
    pub fn read_write() -> Self {
        Self(Self::READ_BIT | Self::WRITE_BIT)
    }

    pub fn contains(&self, kind: RwOccurrenceKind) -> bool {
        let bit = match kind {
            RwOccurrenceKind::Read => Self::READ_BIT,
            RwOccurrenceKind::Write => Self::WRITE_BIT,
            RwOccurrenceKind::Delete => Self::DELETE_BIT,
            RwOccurrenceKind::Other => Self::OTHER_BIT,
        };
        self.0 & bit != 0
    }

    /// Whether the site is both a read and a write (augmented assign /
    /// subscript store), matching the TS `dual` flag.
    pub fn is_dual(&self) -> bool {
        self.0 & Self::READ_BIT != 0 && self.0 & Self::WRITE_BIT != 0
    }

    /// Expand to the ordered kind list (`Read, Write, Delete, Other`).
    pub fn to_vec(&self) -> Vec<RwOccurrenceKind> {
        [
            RwOccurrenceKind::Read,
            RwOccurrenceKind::Write,
            RwOccurrenceKind::Delete,
            RwOccurrenceKind::Other,
        ]
        .into_iter()
        .filter(|kind| self.contains(*kind))
        .collect()
    }
}

/// One identifier occurrence, with LSP-compatible position and classification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RwOccurrence {
    /// File path the occurrence came from (as handed to
    /// [`RwOccurrenceIndex::update`]).
    pub file: String,
    /// 1-based line number (LSP convention).
    pub line: u32,
    /// 0-based UTF-16 code-unit column (LSP convention; same encoding as
    /// `ParsedAst::line_col`).
    pub character: u32,
    /// The identifier text.
    pub symbol: String,
    /// Usage kinds (a dual site carries both read and write).
    pub kinds: Vec<RwOccurrenceKind>,
    /// Whether the site is both a read and a write (augmented assign / subscript
    /// store), matching the TS `dual` flag.
    pub dual: bool,
}

/// A single-file occurrence extraction unit (`symbol` still owned because it is
/// transient between parse and index insert).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RwOccurrenceSite {
    pub line: u32,
    pub character: u32,
    pub symbol: String,
    pub kinds: RwOccurrenceKinds,
}

/// Assignment-target context carried through the AST walk.
#[derive(Debug, Clone, Copy)]
enum TargetKind {
    /// Plain assignment target (`a = ...`, `a, b = ...`): write.
    Write,
    /// Augmented assignment target (`a += ...`) or subscript store (`a[i] = ...`):
    /// read + write.
    Dual,
    /// Annotated-assignment target (`x: int = ...`): the TS lexical classifier
    /// reads an annotated name (PEP 526 targets stay in the namespace), so the
    /// AST face follows.
    Read,
    /// Delete target (`del x`, `del obj[key]`): the container is deleted.
    Delete,
}

/// Extract every identifier occurrence of one file from its parse AST.
///
/// Parse failures yield a partial AST (`ParsedAst` never fails wholesale), so
/// a syntactically broken file simply contributes the occurrences its
/// recovered AST exposes — never a panic.
pub fn extract_rw_occurrences(text: &str) -> Vec<RwOccurrenceSite> {
    let parsed = ParsedAst::new(text);
    let mut extractor = OccurrenceExtractor {
        ast: &parsed,
        out: Vec::new(),
        target: None,
    };
    for stmt in &parsed.module().body {
        visitor::Visitor::visit_stmt(&mut extractor, stmt);
    }
    extractor.out
}

struct OccurrenceExtractor<'a> {
    ast: &'a ParsedAst,
    out: Vec<RwOccurrenceSite>,
    target: Option<TargetKind>,
}

impl OccurrenceExtractor<'_> {
    /// Kinds from the node's own expression context (load -> read, store ->
    /// write, del -> delete). An explicit assignment target wins via
    /// [`Self::active_kinds`].
    fn kinds_for(&self, ctx: ExprContext) -> RwOccurrenceKinds {
        match ctx {
            ExprContext::Load | ExprContext::Invalid => RwOccurrenceKinds::read(),
            ExprContext::Store => RwOccurrenceKinds::write(),
            ExprContext::Del => RwOccurrenceKinds::delete(),
        }
    }

    fn kinds_for_target(&self, kind: TargetKind) -> RwOccurrenceKinds {
        match kind {
            TargetKind::Write => RwOccurrenceKinds::write(),
            TargetKind::Dual => RwOccurrenceKinds::read_write(),
            TargetKind::Read => RwOccurrenceKinds::read(),
            TargetKind::Delete => RwOccurrenceKinds::delete(),
        }
    }

    /// Kinds for the current site: an explicit assignment target wins over the
    /// node's own expression context.
    fn active_kinds(&self, ctx: ExprContext) -> RwOccurrenceKinds {
        match self.target {
            Some(kind) => self.kinds_for_target(kind),
            None => self.kinds_for(ctx),
        }
    }

    fn record(&mut self, symbol: &str, offset: ruff_text_size::TextSize, kinds: RwOccurrenceKinds) {
        let (line, character) = self.ast.line_col(offset.to_u32());
        self.out.push(RwOccurrenceSite {
            line: line as u32 + 1,
            character: character as u32,
            symbol: symbol.to_string(),
            kinds,
        });
    }
}

impl Visitor<'_> for OccurrenceExtractor<'_> {
    fn visit_stmt(&mut self, stmt: &Stmt) {
        match stmt {
            // Assignment targets are walked by hand so the container/index split
            // stays explicit; the value side is evaluated (read) as usual.
            // Routed through `visit_expr` (not `walk_expr`) so a bare `Name`
            // value is intercepted too — `walk_X` descends into children and
            // never calls `visit_expr` on a leaf.
            Stmt::Assign(assign) => {
                for target in &assign.targets {
                    self.walk_target(target, TargetKind::Write);
                }
                self.visit_expr(&assign.value);
            }
            Stmt::AugAssign(aug) => {
                self.walk_target(&aug.target, TargetKind::Dual);
                self.visit_expr(&aug.value);
            }
            Stmt::AnnAssign(ann) => {
                self.walk_target(&ann.target, TargetKind::Read);
                self.visit_expr(&ann.annotation);
                if let Some(value) = &ann.value {
                    self.visit_expr(value);
                }
            }
            // `del x` / `del obj[key]`: ruff may report ctx=Load on the target,
            // so the delete side is set explicitly.
            Stmt::Delete(d) => {
                for target in &d.targets {
                    self.walk_target(target, TargetKind::Delete);
                }
            }
            // Declaration names: the TS lexical face classifies a `class`/`def`
            // name site as `other`, so the AST face records the identifier too.
            Stmt::FunctionDef(f) => {
                self.record(
                    f.name.id.as_str(),
                    f.name.range.start(),
                    RwOccurrenceKinds::other(),
                );
                self.record_parameters(&f.parameters);
                visitor::walk_stmt(self, stmt);
            }
            Stmt::ClassDef(c) => {
                self.record(
                    c.name.id.as_str(),
                    c.name.range.start(),
                    RwOccurrenceKinds::other(),
                );
                visitor::walk_stmt(self, stmt);
            }
            // `global x` / `nonlocal x`: the TS lexical face reads these names.
            Stmt::Global(g) => {
                for name in &g.names {
                    self.record(
                        name.id.as_str(),
                        name.range.start(),
                        RwOccurrenceKinds::read(),
                    );
                }
            }
            Stmt::Nonlocal(n) => {
                for name in &n.names {
                    self.record(
                        name.id.as_str(),
                        name.range.start(),
                        RwOccurrenceKinds::read(),
                    );
                }
            }
            // Import bindings are read sites: `from x import hp` binds `hp`;
            // `... as h` also binds `h` (both are reference positions for the
            // lexical face).
            Stmt::ImportFrom(impf) => {
                for alias in &impf.names {
                    if alias.name.as_str() == "*" {
                        continue;
                    }
                    self.record(
                        alias.name.id.as_str(),
                        alias.name.range.start(),
                        RwOccurrenceKinds::read(),
                    );
                    if let Some(asname) = &alias.asname {
                        self.record(
                            asname.id.as_str(),
                            asname.range.start(),
                            RwOccurrenceKinds::read(),
                        );
                    }
                }
                visitor::walk_stmt(self, stmt);
            }
            Stmt::Import(imp) => {
                for alias in &imp.names {
                    if let Some(asname) = &alias.asname {
                        self.record(
                            asname.id.as_str(),
                            asname.range.start(),
                            RwOccurrenceKinds::read(),
                        );
                    }
                }
                visitor::walk_stmt(self, stmt);
            }
            _ => visitor::walk_stmt(self, stmt),
        }
    }

    fn visit_expr(&mut self, expr: &Expr) {
        match expr {
            Expr::Name(n) => {
                self.record(n.id.as_str(), n.range.start(), self.active_kinds(n.ctx));
                visitor::walk_expr(self, expr);
            }
            Expr::Attribute(a) => {
                // The member name is an occurrence; the base object never is.
                self.record(
                    a.attr.id.as_str(),
                    a.attr.range.start(),
                    self.active_kinds(a.ctx),
                );
                // Attribute value is walked target-free: in `self.hp = 1` the
                // `self` read is not the assignment target.
                let prev = self.target;
                self.target = None;
                self.visit_expr(&a.value);
                self.target = prev;
            }
            Expr::Subscript(s) => {
                match self.target {
                    // `a[i] = ...`: the container is read+written; `del a[i]`:
                    // the container is deleted. The index expression is always
                    // evaluated (read), never a write/delete target.
                    Some(TargetKind::Write) | Some(TargetKind::Dual) => {
                        self.record_at(&s.value, RwOccurrenceKinds::read_write());
                        let prev = self.target;
                        self.target = None;
                        self.visit_expr(&s.slice);
                        self.target = prev;
                    }
                    Some(TargetKind::Delete) => {
                        self.record_at(&s.value, RwOccurrenceKinds::delete());
                        let prev = self.target;
                        self.target = None;
                        self.visit_expr(&s.slice);
                        self.target = prev;
                    }
                    _ => {
                        self.visit_expr(&s.value);
                        self.visit_expr(&s.slice);
                    }
                }
            }
            // Keyword-argument names are read positions (`f(hp=1)` reads `hp`).
            // Documented divergence: the TS string-masking scanner never sees
            // the name, the AST does.
            Expr::Call(call) => {
                for keyword in &call.arguments.keywords {
                    if let Some(arg) = &keyword.arg {
                        self.record(
                            arg.id.as_str(),
                            arg.range.start(),
                            RwOccurrenceKinds::read(),
                        );
                    }
                }
                visitor::walk_expr(self, expr);
            }
            _ => visitor::walk_expr(self, expr),
        }
    }
}

impl OccurrenceExtractor<'_> {
    /// Walk one assignment target with an explicit target kind. `visit_expr`
    /// (not `walk_expr`) so leaf `Name` targets are intercepted.
    fn walk_target(&mut self, expr: &Expr, kind: TargetKind) {
        let prev = self.target;
        self.target = Some(kind);
        self.visit_expr(expr);
        self.target = prev;
    }

    /// Record the leading identifier of `expr` with an explicit kind set
    /// (used for the container side of a subscript store).
    fn record_at(&mut self, expr: &Expr, kinds: RwOccurrenceKinds) {
        match expr {
            Expr::Name(n) => self.record(n.id.as_str(), n.range.start(), kinds),
            Expr::Attribute(a) => self.record(a.attr.id.as_str(), a.attr.range.start(), kinds),
            _ => {}
        }
    }

    fn record_parameters(&mut self, parameters: &ast::Parameters) {
        for param in parameters.iter() {
            let name = param.name();
            self.record(
                name.id.as_str(),
                name.range.start(),
                RwOccurrenceKinds::read(),
            );
        }
    }
}

/// Comparison key of a resident site (file, line, column) — the display order the
/// RW faces render in.
type SiteKey<'a> = (&'a Arc<str>, u32, u32);

fn site_key(site: &Site) -> SiteKey<'_> {
    (&site.file, site.line, site.character)
}

/// One compact resident site (interned file/symbol, bitflag kinds).
#[derive(Debug, Clone)]
struct Site {
    file: Arc<str>,
    line: u32,
    character: u32,
    symbol: Arc<str>,
    kinds: RwOccurrenceKinds,
}

/// Resident occurrence reverse index (identifier name -> sites, per file).
///
/// Update granularity is one file at a time (same shape as
/// `kode_index::SymbolIndex`): a changed file re-registers only its own
/// occurrences; lookups are BTreeMap walks, never a full scan. Symbol and file
/// strings are interned so a corpus of 10^6 sites stays compact.
#[derive(Debug, Default, Clone)]
pub struct RwOccurrenceIndex {
    /// File path -> that file's site list (replacement unit).
    by_file: BTreeMap<Arc<str>, Vec<Site>>,
    /// Interner: symbol text -> shared `Arc` (one allocation per distinct name).
    names: BTreeMap<String, Arc<str>>,
    /// Name -> that name's sites.
    by_name: BTreeMap<Arc<str>, Vec<Site>>,
}

/// A name lookup result: the (possibly capped) site list plus whether the cap
/// dropped sites.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RwLookup {
    pub occurrences: Vec<RwOccurrence>,
    /// true when the result was cut by the request limit.
    pub truncated: bool,
}

impl RwOccurrenceIndex {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register (or re-register) one file's occurrences. Only this file's sites
    /// change in every name bucket.
    pub fn update(&mut self, file: &str, text: &str) {
        let sites = extract_rw_occurrences(text);
        let file_arc = self.intern_file(file);
        self.remove_file_sites(&file_arc);
        if sites.is_empty() {
            return;
        }
        let mut stored = Vec::with_capacity(sites.len());
        for site in sites {
            let symbol = self.intern_symbol(&site.symbol);
            let resident = Site {
                file: file_arc.clone(),
                line: site.line,
                character: site.character,
                symbol: symbol.clone(),
                kinds: site.kinds,
            };
            binary_search_insert(self.by_name.entry(symbol).or_default(), resident.clone());
            stored.push(resident);
        }
        self.by_file.insert(file_arc, stored);
    }

    /// Drop one file's occurrences (rename/delete invalidation).
    pub fn remove(&mut self, file: &str) {
        if let Some(file_arc) = self
            .by_file
            .keys()
            .find(|key| key.as_ref() == file)
            .cloned()
        {
            self.remove_file_sites(&file_arc);
        }
    }

    /// Every occurrence of `name`, sorted by (file, line, column) — the shape
    /// the RW command's tree/quick-pick faces consume. Bounded variant:
    /// [`Self::lookup_bounded`].
    pub fn lookup(&self, name: &str) -> Vec<RwOccurrence> {
        self.lookup_bounded(name, usize::MAX).occurrences
    }

    /// Lookup with a result cap. Buckets are kept sorted on insert, so a bounded
    /// query is O(log n + limit) — a symbol with 10^5 sites (e.g. `self`) can
    /// never blow up the response or the main thread.
    pub fn lookup_bounded(&self, name: &str, limit: usize) -> RwLookup {
        let Some(sites) = self.by_name.get(name) else {
            return RwLookup {
                occurrences: Vec::new(),
                truncated: false,
            };
        };
        let total = sites.len();
        let cap = limit.min(total);
        let occurrences = sites
            .iter()
            .take(cap)
            .map(|site| RwOccurrence {
                file: site.file.as_ref().to_string(),
                line: site.line,
                character: site.character,
                symbol: site.symbol.as_ref().to_string(),
                kinds: site.kinds.to_vec(),
                dual: site.kinds.is_dual(),
            })
            .collect();
        RwLookup {
            occurrences,
            truncated: total > cap,
        }
    }

    /// Whether `name` has any occurrence (the cheap existence probe).
    pub fn contains(&self, name: &str) -> bool {
        self.by_name.contains_key(name)
    }

    /// Number of indexed files.
    pub fn file_count(&self) -> usize {
        self.by_file.len()
    }

    /// Total number of indexed occurrences.
    pub fn occurrence_count(&self) -> usize {
        self.by_file.values().map(Vec::len).sum()
    }

    fn intern_file(&mut self, file: &str) -> Arc<str> {
        if let Some(existing) = self.by_file.keys().find(|key| key.as_ref() == file) {
            return existing.clone();
        }
        Arc::from(file)
    }

    fn intern_symbol(&mut self, symbol: &str) -> Arc<str> {
        if let Some(existing) = self.names.get(symbol) {
            return existing.clone();
        }
        let arc: Arc<str> = Arc::from(symbol);
        self.names.insert(symbol.to_string(), arc.clone());
        arc
    }

    fn remove_file_sites(&mut self, file: &Arc<str>) {
        let Some(old) = self.by_file.remove(file) else {
            return;
        };
        for site in old {
            if let Some(bucket) = self.by_name.get_mut(&site.symbol) {
                // Exact key removal at the sorted position: O(log n), so a
                // bucket with 10^5 sites stays cheap to invalidate.
                let pos = bucket.partition_point(|candidate| site_key(candidate) < site_key(&site));
                if pos < bucket.len() && site_key(&bucket[pos]) == site_key(&site) {
                    bucket.remove(pos);
                }
            }
        }
    }
}

/// Keep a per-name site bucket sorted by (file, line, column) on insert so
/// lookups skip their own sort.
fn binary_search_insert(bucket: &mut Vec<Site>, site: Site) {
    let key = site_key(&site);
    let pos = bucket.partition_point(|candidate| site_key(candidate) < key);
    bucket.insert(pos, site);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Occurrences of one symbol in one snippet, as (line, character, kinds).
    fn sites_of(text: &str, symbol: &str) -> Vec<(u32, u32, Vec<RwOccurrenceKind>)> {
        extract_rw_occurrences(text)
            .into_iter()
            .filter(|site| site.symbol == symbol)
            .map(|site| (site.line, site.character, site.kinds.to_vec()))
            .collect()
    }

    #[test]
    fn plain_read_and_write() {
        // x is written on L1 and read on L2.
        assert_eq!(
            sites_of("x = 1\ny = x + 1\n", "x"),
            vec![
                (1, 0, vec![RwOccurrenceKind::Write]),
                (2, 4, vec![RwOccurrenceKind::Read]),
            ]
        );
    }

    #[test]
    fn augmented_assignment_is_dual() {
        let sites = sites_of("x = 1\nx += 2\n", "x");
        assert_eq!(sites.len(), 2);
        assert_eq!(
            sites[1].2,
            vec![RwOccurrenceKind::Read, RwOccurrenceKind::Write]
        );
    }

    #[test]
    fn subscript_store_is_dual_and_index_is_read() {
        // a[i] = 1: a read+write, i read.
        assert_eq!(
            sites_of("a[i] = 1\n", "a"),
            vec![(1, 0, vec![RwOccurrenceKind::Read, RwOccurrenceKind::Write])]
        );
        assert_eq!(
            sites_of("a[i] = 1\n", "i"),
            vec![(1, 2, vec![RwOccurrenceKind::Read])]
        );
    }

    #[test]
    fn subscript_read_side() {
        // v = a[i]: a read, i read.
        assert_eq!(
            sites_of("v = a[i]\n", "a"),
            vec![(1, 4, vec![RwOccurrenceKind::Read])]
        );
        assert_eq!(
            sites_of("v = a[i]\n", "i"),
            vec![(1, 6, vec![RwOccurrenceKind::Read])]
        );
    }

    #[test]
    fn delete_target() {
        assert_eq!(
            sites_of("del x\n", "x"),
            vec![(1, 4, vec![RwOccurrenceKind::Delete])]
        );
        // del obj[key]: obj delete, key read.
        assert_eq!(
            sites_of("del obj[key]\n", "obj"),
            vec![(1, 4, vec![RwOccurrenceKind::Delete])]
        );
        assert_eq!(
            sites_of("del obj[key]\n", "key"),
            vec![(1, 8, vec![RwOccurrenceKind::Read])]
        );
    }

    #[test]
    fn attribute_read_and_write() {
        // self.hp read, then written.
        assert_eq!(
            sites_of("v = self.hp\nself.hp = 5\n", "hp"),
            vec![
                (1, 9, vec![RwOccurrenceKind::Read]),
                (2, 5, vec![RwOccurrenceKind::Write]),
            ]
        );
    }

    #[test]
    fn attribute_augmented_is_dual() {
        assert_eq!(
            sites_of("self.hp += 1\n", "hp"),
            vec![(1, 5, vec![RwOccurrenceKind::Read, RwOccurrenceKind::Write])]
        );
    }

    #[test]
    fn declaration_names_are_other() {
        assert_eq!(
            sites_of("class Foo:\n    pass\n", "Foo"),
            vec![(1, 6, vec![RwOccurrenceKind::Other])]
        );
        assert_eq!(
            sites_of("def bar():\n    pass\n", "bar"),
            vec![(1, 4, vec![RwOccurrenceKind::Other])]
        );
    }

    #[test]
    fn method_name_is_other_and_self_is_read() {
        assert_eq!(
            sites_of("def update(self):\n    self.update()\n", "update"),
            vec![
                (1, 4, vec![RwOccurrenceKind::Other]),
                (2, 9, vec![RwOccurrenceKind::Read]),
            ]
        );
        assert_eq!(
            sites_of("def update(self):\n    self.update()\n", "self"),
            vec![
                (1, 11, vec![RwOccurrenceKind::Read]),
                (2, 4, vec![RwOccurrenceKind::Read]),
            ]
        );
    }

    #[test]
    fn annotated_assignment_target_is_read() {
        // PEP 526: x stays in the namespace; the TS face reads it.
        assert_eq!(
            sites_of("x: int = 1\n", "x"),
            vec![(1, 0, vec![RwOccurrenceKind::Read])]
        );
    }

    #[test]
    fn unpack_targets_are_writes() {
        assert_eq!(
            sites_of("a, b = 1, 2\n", "a"),
            vec![(1, 0, vec![RwOccurrenceKind::Write])]
        );
        assert_eq!(
            sites_of("a, b = 1, 2\n", "b"),
            vec![(1, 3, vec![RwOccurrenceKind::Write])]
        );
    }

    #[test]
    fn import_alias_and_from_import_are_reads() {
        assert_eq!(
            sites_of("from x import hp as h\n", "h"),
            vec![(1, 20, vec![RwOccurrenceKind::Read])]
        );
        assert_eq!(
            sites_of("from x import hp\n", "hp"),
            vec![(1, 14, vec![RwOccurrenceKind::Read])]
        );
    }

    #[test]
    fn keyword_argument_name_is_read() {
        assert_eq!(
            sites_of("f(hp=1)\n", "hp"),
            vec![(1, 2, vec![RwOccurrenceKind::Read])]
        );
    }

    #[test]
    fn function_parameters_are_reads() {
        assert_eq!(
            sites_of("def f(hp):\n    return hp\n", "hp"),
            vec![
                (1, 6, vec![RwOccurrenceKind::Read]),
                (2, 11, vec![RwOccurrenceKind::Read]),
            ]
        );
    }

    #[test]
    fn comprehension_target_is_write_and_element_is_read() {
        // Documented divergence: the TS lexical face reads a `for` target;
        // the AST face classifies the raised binding as a write (correct).
        assert_eq!(
            sites_of("[x for x in y]\n", "x"),
            vec![
                (1, 7, vec![RwOccurrenceKind::Write]),
                (1, 1, vec![RwOccurrenceKind::Read]),
            ]
        );
        assert_eq!(
            sites_of("[x for x in y]\n", "y"),
            vec![(1, 12, vec![RwOccurrenceKind::Read])]
        );
    }

    #[test]
    fn fstring_interpolation_is_a_read() {
        // Documented divergence: the TS string-masking scanner misses f-string
        // contents; the AST face records the real reference.
        assert_eq!(
            sites_of("f\"{hp}\"\n", "hp"),
            vec![(1, 3, vec![RwOccurrenceKind::Read])]
        );
    }

    #[test]
    fn broken_source_does_not_panic() {
        // Parse failures yield a partial AST; extraction must return, never panic.
        let _ = extract_rw_occurrences("def broken(:\n    pass\n");
    }

    #[test]
    fn index_lookup_is_reverse_and_sorted() {
        let mut index = RwOccurrenceIndex::new();
        index.update("a.py", "hp = 1\nv = hp\n");
        index.update("b.py", "w = hp\n");
        assert_eq!(index.file_count(), 2);
        // a.py:1 write, a.py:2 read, b.py:1 read — sorted by file, line, column.
        assert_eq!(
            index
                .lookup("hp")
                .iter()
                .map(|h| (h.file.as_str(), h.line, h.kinds.clone()))
                .collect::<Vec<_>>(),
            vec![
                ("a.py", 1, vec![RwOccurrenceKind::Write]),
                ("a.py", 2, vec![RwOccurrenceKind::Read]),
                ("b.py", 1, vec![RwOccurrenceKind::Read]),
            ]
        );
        assert!(index.contains("hp"));
        assert!(!index.contains("nope"));
    }

    #[test]
    fn index_replace_drops_old_sites() {
        let mut index = RwOccurrenceIndex::new();
        index.update("a.py", "hp = 1\n");
        assert_eq!(index.lookup("hp").len(), 1);
        // Re-register the same file with different content: the old site must
        // disappear from every bucket.
        index.update("a.py", "vigor = 1\n");
        assert!(index.lookup("hp").is_empty());
        assert_eq!(index.lookup("vigor").len(), 1);
        assert_eq!(index.file_count(), 1);
    }

    #[test]
    fn index_remove_clears_file() {
        let mut index = RwOccurrenceIndex::new();
        index.update("a.py", "hp = 1\n");
        index.remove("a.py");
        assert!(index.lookup("hp").is_empty());
        assert_eq!(index.file_count(), 0);
    }

    #[test]
    fn index_occurrence_count_matches() {
        let mut index = RwOccurrenceIndex::new();
        index.update("a.py", "hp = 1\nv = hp\n");
        index.update("b.py", "w = hp\n");
        assert_eq!(index.occurrence_count(), 5);
    }

    #[test]
    fn bounded_lookup_truncates_and_reports() {
        let mut index = RwOccurrenceIndex::new();
        for file in ["a.py", "b.py", "c.py"] {
            index.update(file, "hp = 1\n");
        }
        let all = index.lookup_bounded("hp", 10);
        assert_eq!(all.occurrences.len(), 3);
        assert!(!all.truncated);
        let cut = index.lookup_bounded("hp", 2);
        assert_eq!(cut.occurrences.len(), 2);
        assert!(cut.truncated);
        // Deterministic prefix: sorted by file.
        assert_eq!(cut.occurrences[0].file, "a.py");
        assert_eq!(cut.occurrences[1].file, "b.py");
    }

    #[test]
    fn sorted_bucket_survives_replacement() {
        let mut index = RwOccurrenceIndex::new();
        index.update("b.py", "hp = 1\nhp = 2\n");
        index.update("a.py", "hp = 3\n");
        // Bucket stays sorted by file after a later-file insert.
        let hits = index.lookup("hp");
        assert_eq!(
            hits.iter()
                .map(|h| (h.file.as_str(), h.line))
                .collect::<Vec<_>>(),
            vec![("a.py", 1), ("b.py", 1), ("b.py", 2)]
        );
        // Replacing b.py keeps a.py's site and re-sorts b.py's.
        index.update("b.py", "hp = 9\n");
        let hits = index.lookup("hp");
        assert_eq!(
            hits.iter()
                .map(|h| (h.file.as_str(), h.line))
                .collect::<Vec<_>>(),
            vec![("a.py", 1), ("b.py", 1)]
        );
    }

    #[test]
    fn interned_lookup_still_matches_by_text() {
        // Two files sharing a name must land in one bucket with both files.
        let mut index = RwOccurrenceIndex::new();
        index.update("a.py", "hp = 1\n");
        index.update("b.py", "hp = 2\n");
        let hits = index.lookup("hp");
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].file, "a.py");
        assert_eq!(hits[1].file, "b.py");
        assert_eq!(hits[0].symbol, "hp");
    }
}
