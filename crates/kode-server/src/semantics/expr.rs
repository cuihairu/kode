//! BAS-07 Python expression provenance.
//!
//! Goes straight through the Ruff AST (design §4 "provenance"): classify the expression at a `(line, col)` position as
//! attribute read/subscript/call/local assignment, and use statement position to tell apart **same-line execution order** (column order).
//! Alias rebinding invalidates: for a same-named local assignment take the latest one by `(line, col)`; a later rebind
//! shadows (same semantics as "latest write wins" on the flow face).
//!
//! Unknown shapes are honestly mapped to [`ExprKind::Unknown`](reason), never guessed as some expression.

use ruff_python_ast::{self as ast, Expr, Stmt};
use ruff_text_size::{Ranged, TextRange};

use kode_python::ParsedAst;

/// Expression provenance classification.
#[derive(Debug, Clone, PartialEq)]
pub enum ExprKind {
    /// `base.attr` (attribute read; base is the receiver text).
    Attribute { base: String, attr: String },
    /// `base[key]` (subscript read; key is the key text, nullable = unknown key).
    Subscript { base: String, key: Option<String> },
    /// `callee(...)` (call; callee text, covering all forms like `A.m`/`self.m`).
    Call { callee: String },
    /// `target = value` (local assignment; target is the assignment target text).
    LocalAssign { target: String },
    /// Unknown shape (reason; never fabricated).
    Unknown(String),
}

/// One local assignment event (sort key = position; same line by column order).
#[derive(Debug, Clone, PartialEq)]
pub struct AssignEvent {
    pub line: usize,
    pub col: usize,
    pub target: String,
    pub value: ExprKind,
}

fn range_contains(r: TextRange, line: usize, col: usize, ast: &ParsedAst) -> bool {
    let (s_line, s_col) = ast.line_col(r.start().to_u32());
    if s_line != line {
        return false;
    }
    // exclusive end: end-1 is the last character column (except empty ranges).
    if r.is_empty() {
        return s_col <= col;
    }
    let (e_line, e_col) = ast.line_col(r.end().to_u32() - 1);
    if e_line != line {
        return true;
    }
    s_col <= col && col <= e_col
}

fn name_text(e: &Expr) -> Option<String> {
    match e {
        Expr::Name(n) => Some(n.id.to_string()),
        _ => None,
    }
}

/// Bound names inside an unpack target (nested Tuple/List/Starred expanded; leaves record their own span;
/// non-binding targets like `obj.attr` produce no name).
fn binding_target_names(e: &Expr, out: &mut Vec<(String, TextRange)>) {
    match e {
        Expr::Tuple(tp) => {
            for t in &tp.elts {
                binding_target_names(t, out);
            }
        }
        Expr::List(l) => {
            for t in &l.elts {
                binding_target_names(t, out);
            }
        }
        Expr::Starred(s) => binding_target_names(&s.value, out),
        _ => {
            if let Some(n) = name_text(e) {
                out.push((n, e.range()));
            }
        }
    }
}

/// Expression classification (RHS value shape).
pub fn classify(ast: &ParsedAst, e: &Expr) -> ExprKind {
    match e {
        Expr::Attribute(a) => ExprKind::Attribute {
            base: expr_text(ast, &a.value),
            attr: a.attr.to_string(),
        },
        Expr::Subscript(s) => ExprKind::Subscript {
            base: expr_text(ast, &s.value),
            key: Some(expr_text(ast, &s.slice)),
        },
        Expr::Call(c) => ExprKind::Call {
            callee: expr_text(ast, &c.func),
        },
        Expr::Name(n) => ExprKind::LocalAssign {
            target: n.id.to_string(),
        },
        Expr::Await(a) => classify(ast, &a.value),
        Expr::Named(ne) => classify(ast, &ne.value),
        Expr::BoolOp(b) => {
            let first = b.values.first();
            first
                .map(|v| classify(ast, v))
                .unwrap_or_else(|| ExprKind::Unknown("empty-boolop".into()))
        }
        Expr::BinOp(b) => classify(ast, &b.left),
        Expr::UnaryOp(u) => classify(ast, &u.operand),
        Expr::If(ie) => classify(ast, &ie.body),
        Expr::List(l) => l
            .elts
            .first()
            .map(|v| classify(ast, v))
            .unwrap_or_else(|| ExprKind::Unknown("empty-list".into())),
        Expr::Tuple(t) => t
            .elts
            .first()
            .map(|v| classify(ast, v))
            .unwrap_or_else(|| ExprKind::Unknown("empty-tuple".into())),
        Expr::Set(s) => s
            .elts
            .first()
            .map(|v| classify(ast, v))
            .unwrap_or_else(|| ExprKind::Unknown("empty-set".into())),
        Expr::Dict(d) => d
            .items
            .first()
            .map(|i| classify(ast, &i.value))
            .unwrap_or_else(|| ExprKind::Unknown("empty-dict".into())),
        Expr::StringLiteral(c) => ExprKind::LocalAssign {
            target: c.value.to_str().to_string(),
        },
        Expr::NumberLiteral(c) => ExprKind::LocalAssign {
            target: match &c.value {
                ast::Number::Int(i) => i.to_string(),
                ast::Number::Float(f) => f.to_string(),
                ast::Number::Complex { real, imag } => format!("{real}+{imag}j"),
            },
        },
        Expr::BooleanLiteral(c) => ExprKind::LocalAssign {
            target: c.value.to_string(),
        },
        Expr::NoneLiteral(_) => ExprKind::LocalAssign {
            target: "None".into(),
        },
        Expr::BytesLiteral(c) => ExprKind::LocalAssign {
            // Multi-part implicitly concatenated bytes are also lossless (literal text concatenated segment by segment).
            target: c
                .value
                .iter()
                .map(|b| String::from_utf8_lossy(b.as_slice()).to_string())
                .collect::<Vec<_>>()
                .join(""),
        },
        Expr::EllipsisLiteral(_) => ExprKind::LocalAssign {
            target: "...".into(),
        },
        Expr::Lambda(_) => ExprKind::Unknown("lambda".into()),
        Expr::Generator(_) | Expr::ListComp(_) | Expr::SetComp(_) | Expr::DictComp(_) => {
            ExprKind::Unknown("comprehension".into())
        }
        _ => ExprKind::Unknown("unhandled-expr".into()),
    }
}

/// Expression text (for display; truncated to 80 chars as a guard).
fn expr_text(ast: &ParsedAst, e: &Expr) -> String {
    let r = e.range();
    let start = r.start().to_u32() as usize;
    let end = r.end().to_u32() as usize;
    if end <= start || end > ast.source.len() {
        return "?".into();
    }
    let mut s = ast.source[start..end].to_string();
    if s.chars().count() > 80 {
        s = s.chars().take(80).collect();
        s.push('…');
    }
    s
}

/// All local assignment events in the module (recursive; ascending by (line,col), column order on the same line).
pub fn collect_assign_events(ast: &ParsedAst) -> Vec<AssignEvent> {
    let mut out = Vec::new();
    walk_stmts(ast, &ast.module().body, &mut out);
    out.sort_by_key(|e| (e.line, e.col));
    out
}

fn walk_stmts(ast: &ParsedAst, stmts: &[Stmt], out: &mut Vec<AssignEvent>) {
    for s in stmts {
        walk_stmt(ast, s, out);
    }
}

/// Register a group of bound names (position = each name's span).
fn push_names(
    ast: &ParsedAst,
    names: Vec<(String, TextRange)>,
    value: ExprKind,
    out: &mut Vec<AssignEvent>,
) {
    for (target, r) in names {
        let (line, col) = ast.line_col(r.start().to_u32());
        out.push(AssignEvent {
            line,
            col,
            target,
            value: value.clone(),
        });
    }
}

/// Destructuring pattern bound names (all patterns except MatchValue can bind; As/Star/Mapping rest are
/// direct bound names, Sequence/Or/Class recurse downward; capture position = name span).
fn pattern_binding_names(p: &ast::Pattern, out: &mut Vec<(String, TextRange)>) {
    use ast::Pattern as P;
    match p {
        P::MatchValue(_) | P::MatchSingleton(_) => {}
        P::MatchSequence(s) => {
            for sub in &s.patterns {
                pattern_binding_names(sub, out);
            }
        }
        P::MatchMapping(m) => {
            if let Some(rest) = &m.rest {
                out.push((rest.as_str().to_string(), rest.range));
            }
            for sub in &m.patterns {
                pattern_binding_names(sub, out);
            }
        }
        P::MatchClass(c) => {
            for sub in &c.arguments.patterns {
                pattern_binding_names(sub, out);
            }
            for kw in &c.arguments.keywords {
                pattern_binding_names(&kw.pattern, out);
            }
        }
        P::MatchStar(s) => {
            if let Some(n) = &s.name {
                out.push((n.as_str().to_string(), n.range));
            }
        }
        P::MatchAs(a) => {
            if let Some(n) = &a.name {
                out.push((n.as_str().to_string(), n.range));
            }
            if let Some(sub) = &a.pattern {
                pattern_binding_names(sub, out);
            }
        }
        P::MatchOr(o) => {
            for sub in &o.patterns {
                pattern_binding_names(sub, out);
            }
        }
    }
}

fn walk_stmt(ast: &ParsedAst, s: &Stmt, out: &mut Vec<AssignEvent>) {
    match s {
        Stmt::Assign(a) => {
            let kind = classify(ast, &a.value);
            for t in &a.targets {
                match t {
                    // Register unpack targets name by name (position = each name's span; distinguishable on one line by column order).
                    Expr::Tuple(_) | Expr::List(_) | Expr::Starred(_) => {
                        let mut names = Vec::new();
                        binding_target_names(t, &mut names);
                        push_names(ast, names, kind.clone(), out);
                    }
                    _ => {
                        if let Some(target) = name_text(t) {
                            let r = a.value.range();
                            let (line, col) = ast.line_col(r.start().to_u32());
                            out.push(AssignEvent {
                                line,
                                col,
                                target,
                                value: kind.clone(),
                            });
                        }
                    }
                }
            }
            walk_expr(ast, &a.value, out);
        }
        Stmt::AnnAssign(a) => {
            let kind = a
                .value
                .as_ref()
                .map(|v| classify(ast, v))
                .unwrap_or_else(|| ExprKind::Unknown("annassign-no-value".into()));
            if let Some(target) = name_text(&a.target) {
                let r = a.target.range();
                let (line, col) = ast.line_col(r.start().to_u32());
                out.push(AssignEvent {
                    line,
                    col,
                    target,
                    value: kind,
                });
            }
            if let Some(v) = &a.value {
                walk_expr(ast, v, out);
            }
        }
        Stmt::AugAssign(a) => {
            if let Some(target) = name_text(&a.target) {
                let r = a.target.range();
                let (line, col) = ast.line_col(r.start().to_u32());
                out.push(AssignEvent {
                    line,
                    col,
                    target,
                    value: classify(ast, &a.value),
                });
            }
            walk_expr(ast, &a.value, out);
        }
        Stmt::Expr(e) => walk_expr(ast, &e.value, out),
        Stmt::For(f) => {
            // Loop variable = iteration element shape (unpack targets expanded).
            let kind = classify(ast, &f.iter);
            let mut names = Vec::new();
            binding_target_names(&f.target, &mut names);
            push_names(ast, names, kind, out);
            walk_expr(ast, &f.iter, out);
            walk_stmts(ast, &f.body, out);
            walk_stmts(ast, &f.orelse, out);
        }
        Stmt::While(w) => {
            walk_expr(ast, &w.test, out);
            walk_stmts(ast, &w.body, out);
            walk_stmts(ast, &w.orelse, out);
        }
        Stmt::If(i) => {
            walk_expr(ast, &i.test, out);
            walk_stmts(ast, &i.body, out);
            for clause in &i.elif_else_clauses {
                if let Some(t) = &clause.test {
                    walk_expr(ast, t, out);
                }
                walk_stmts(ast, &clause.body, out);
            }
        }
        Stmt::With(w) => {
            for item in &w.items {
                // as variable = context expression shape (unpack targets expanded).
                if let Some(v) = &item.optional_vars {
                    let mut names = Vec::new();
                    binding_target_names(v, &mut names);
                    push_names(ast, names, classify(ast, &item.context_expr), out);
                }
                walk_expr(ast, &item.context_expr, out);
            }
            walk_stmts(ast, &w.body, out);
        }
        Stmt::Try(t) => {
            walk_stmts(ast, &t.body, out);
            for h in &t.handlers {
                let ast::ExceptHandler::ExceptHandler(h) = h;
                // except E as e: exception variable = exception type expression shape; bare except has no type.
                if let Some(n) = &h.name {
                    let kind = h
                        .type_
                        .as_ref()
                        .map(|te| classify(ast, te))
                        .unwrap_or_else(|| ExprKind::Unknown("bare-except".into()));
                    let (line, col) = ast.line_col(n.range.start().to_u32());
                    out.push(AssignEvent {
                        line,
                        col,
                        target: n.as_str().to_string(),
                        value: kind,
                    });
                }
                walk_stmts(ast, &h.body, out);
            }
            walk_stmts(ast, &t.orelse, out);
            walk_stmts(ast, &t.finalbody, out);
        }
        Stmt::Return(r) => {
            if let Some(v) = &r.value {
                walk_expr(ast, v, out);
            }
        }
        Stmt::FunctionDef(f) => walk_stmts(ast, &f.body, out),
        Stmt::ClassDef(c) => walk_stmts(ast, &c.body, out),
        Stmt::Match(m) => {
            let kind = classify(ast, &m.subject);
            walk_expr(ast, &m.subject, out);
            for arm in &m.cases {
                // case pattern binding = subject shape (destructuring patterns expanded).
                let mut names = Vec::new();
                pattern_binding_names(&arm.pattern, &mut names);
                push_names(ast, names, kind.clone(), out);
                walk_stmts(ast, &arm.body, out);
            }
        }
        _ => {}
    }
}

/// Recurse into nested expressions, registering **Expr-level local write points** (walrus assignment `x := v`);
/// pure read expressions (attribute/subscript/call/literal) produce no events; the point query in [`find_expr_at`]
/// handles those. Tuple unpack write points are registered at the statement level ([`walk_stmt`] Assign arm).
fn walk_expr(ast: &ParsedAst, e: &Expr, out: &mut Vec<AssignEvent>) {
    match e {
        Expr::Attribute(a) => walk_expr(ast, &a.value, out),
        Expr::Subscript(s) => {
            walk_expr(ast, &s.value, out);
            walk_expr(ast, &s.slice, out);
        }
        Expr::Call(c) => {
            walk_expr(ast, &c.func, out);
            for a in &c.arguments.args {
                walk_expr(ast, a, out);
            }
            for k in &c.arguments.keywords {
                walk_expr(ast, &k.value, out);
            }
        }
        Expr::BinOp(b) => {
            walk_expr(ast, &b.left, out);
            walk_expr(ast, &b.right, out);
        }
        Expr::UnaryOp(u) => walk_expr(ast, &u.operand, out),
        Expr::BoolOp(b) => {
            for v in &b.values {
                walk_expr(ast, v, out);
            }
        }
        Expr::Compare(c) => {
            for op in &c.operands {
                walk_expr(ast, op, out);
            }
        }
        Expr::If(ie) => {
            walk_expr(ast, &ie.test, out);
            walk_expr(ast, &ie.body, out);
            walk_expr(ast, &ie.orelse, out);
        }
        Expr::Await(a) => walk_expr(ast, &a.value, out),
        Expr::Named(ne) => {
            // Walrus assignment = Expr-level local write point (target name span key; same-line column order holds).
            let mut names = Vec::new();
            binding_target_names(&ne.target, &mut names);
            for (target, r) in names {
                let (line, col) = ast.line_col(r.start().to_u32());
                out.push(AssignEvent {
                    line,
                    col,
                    target,
                    value: classify(ast, &ne.value),
                });
            }
            walk_expr(ast, &ne.value, out);
        }
        Expr::List(l) => {
            for v in &l.elts {
                walk_expr(ast, v, out);
            }
        }
        Expr::Tuple(t) => {
            for v in &t.elts {
                walk_expr(ast, v, out);
            }
        }
        Expr::Set(s) => {
            for v in &s.elts {
                walk_expr(ast, v, out);
            }
        }
        Expr::Dict(d) => {
            for i in &d.items {
                if let Some(k) = &i.key {
                    walk_expr(ast, k, out);
                }
                walk_expr(ast, &i.value, out);
            }
        }
        Expr::FString(fs) => {
            if let Some(single) = fs.as_single_part_fstring() {
                for e in single.elements.interpolations() {
                    walk_expr(ast, &e.expression, out);
                }
            }
        }
        _ => {}
    }
}

/// Expression classification at a target position: first find the innermost assignment/call expression containing `(line,col)`,
/// and on miss fall back to the latest local assignment event before `(line,col)` (alias rebinding
/// semantics: take the latest; a later rebind shadows).
pub fn expr_kind_at(ast: &ParsedAst, line: usize, col: usize) -> Option<ExprKind> {
    // Direct expression hit: recurse into the statement body to find the expression containing the point.
    if let Some(kind) = find_expr_at(ast, &ast.module().body, line, col) {
        return Some(kind);
    }
    // Fallback: latest assignment before the point (any name, not limited to the target).
    collect_assign_events(ast)
        .into_iter()
        .rfind(|e| (e.line, e.col) <= (line, col))
        .map(|e| e.value)
}

/// Local binding: latest assignment to `name` before the point (rebinding invalidates = take the latest).
///
/// `events` must come from [`collect_assign_events`] (already ascending by `(line,col)`,
/// so "latest" = the last match).
pub fn local_binding_at<'a>(
    events: &'a [AssignEvent],
    line: usize,
    col: usize,
    name: &str,
) -> Option<&'a AssignEvent> {
    events
        .iter()
        .rfind(|e| e.target == name && (e.line, e.col) <= (line, col))
}

fn find_expr_at(ast: &ParsedAst, stmts: &[Stmt], line: usize, col: usize) -> Option<ExprKind> {
    for s in stmts {
        if let Some(kind) = find_expr_in_stmt(ast, s, line, col) {
            return Some(kind);
        }
    }
    None
}

fn find_expr_in_stmt(ast: &ParsedAst, s: &Stmt, line: usize, col: usize) -> Option<ExprKind> {
    match s {
        Stmt::Assign(a) => {
            if range_contains(a.value.range(), line, col, ast) {
                return Some(classify(ast, &a.value));
            }
            find_expr_in_list(ast, &[&a.value], line, col)
        }
        Stmt::AnnAssign(a) => {
            if let Some(v) = &a.value {
                if range_contains(v.range(), line, col, ast) {
                    return Some(classify(ast, v));
                }
                return find_expr_in_list(ast, &[v], line, col);
            }
            None
        }
        Stmt::AugAssign(a) => {
            if range_contains(a.value.range(), line, col, ast) {
                return Some(classify(ast, &a.value));
            }
            None
        }
        Stmt::Expr(e) => {
            if range_contains(e.value.range(), line, col, ast) {
                return Some(classify(ast, &e.value));
            }
            find_expr_in_list(ast, &[&e.value], line, col)
        }
        Stmt::For(f) => {
            if range_contains(f.iter.range(), line, col, ast) {
                return Some(classify(ast, &f.iter));
            }
            find_expr_at(ast, &f.body, line, col)
                .or_else(|| find_expr_at(ast, &f.orelse, line, col))
        }
        Stmt::While(w) => {
            if range_contains(w.test.range(), line, col, ast) {
                return Some(classify(ast, &w.test));
            }
            find_expr_at(ast, &w.body, line, col)
        }
        Stmt::If(i) => {
            if range_contains(i.test.range(), line, col, ast) {
                return Some(classify(ast, &i.test));
            }
            if let Some(kind) = find_expr_at(ast, &i.body, line, col) {
                return Some(kind);
            }
            for clause in &i.elif_else_clauses {
                if let Some(t) = &clause.test {
                    if range_contains(t.range(), line, col, ast) {
                        return Some(classify(ast, t));
                    }
                }
                if let Some(kind) = find_expr_at(ast, &clause.body, line, col) {
                    return Some(kind);
                }
            }
            None
        }
        Stmt::With(w) => {
            for item in &w.items {
                if range_contains(item.context_expr.range(), line, col, ast) {
                    return Some(classify(ast, &item.context_expr));
                }
            }
            find_expr_at(ast, &w.body, line, col)
        }
        Stmt::Return(r) => r.value.as_ref().and_then(|v| {
            if range_contains(v.range(), line, col, ast) {
                Some(classify(ast, v))
            } else {
                find_expr_in_list(ast, &[v], line, col)
            }
        }),
        Stmt::FunctionDef(f) => find_expr_at(ast, &f.body, line, col),
        Stmt::ClassDef(c) => find_expr_at(ast, &c.body, line, col),
        Stmt::Try(t) => find_expr_at(ast, &t.body, line, col)
            .or_else(|| {
                t.handlers.iter().find_map(|h| {
                    let ast::ExceptHandler::ExceptHandler(h) = h;
                    find_expr_at(ast, &h.body, line, col)
                })
            })
            .or_else(|| find_expr_at(ast, &t.orelse, line, col))
            .or_else(|| find_expr_at(ast, &t.finalbody, line, col)),
        _ => None,
    }
}

fn find_expr_in_list(
    ast: &ParsedAst,
    exprs: &[&Expr],
    line: usize,
    col: usize,
) -> Option<ExprKind> {
    for e in exprs {
        if range_contains(e.range(), line, col, ast) {
            return Some(classify(ast, e));
        }
        // Descend into containers/call arguments.
        let inner = match e {
            Expr::Attribute(a) => Some(&a.value),
            Expr::Subscript(s) => Some(&s.value),
            Expr::Call(c) => Some(&c.func),
            _ => None,
        };
        if let Some(i) = inner {
            if range_contains(i.range(), line, col, ast) {
                return Some(classify(ast, i));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ast(src: &str) -> ParsedAst {
        ParsedAst::new(src)
    }

    #[test]
    fn classifies_call_subscript_attribute() {
        let a = ast("x = repo.load()\ny = data['hp']\nz = self.cell\n");
        // x line: call.
        assert!(matches!(
            expr_kind_at(&a, 0, 4),
            Some(ExprKind::Call { .. })
        ));
        // y line: subscript.
        assert!(matches!(
            expr_kind_at(&a, 1, 4),
            Some(ExprKind::Subscript { .. })
        ));
        // z line: attribute read.
        assert!(matches!(
            expr_kind_at(&a, 2, 4),
            Some(ExprKind::Attribute { .. })
        ));
    }

    #[test]
    fn local_assign_recognized() {
        let a = ast("x = build()\n");
        let ev = collect_assign_events(&a);
        assert!(matches!(
            local_binding_at(&ev, 0, 5, "x"),
            Some(AssignEvent {
                value: ExprKind::Call { .. },
                ..
            })
        ));
    }

    #[test]
    fn rebinding_invalidates() {
        let a = ast("x = 1\nx = build()\n");
        let ev = collect_assign_events(&a);
        // Point after line 1 → latest binding = line 1 (build call).
        let b = local_binding_at(&ev, 1, 5, "x").expect("最近写点胜");
        assert_eq!(b.line, 1);
        assert!(matches!(b.value, ExprKind::Call { .. }));
        // Point on line 0 → first binding.
        let b0 = local_binding_at(&ev, 0, 5, "x").expect("首绑定");
        assert_eq!(b0.line, 0);
    }

    #[test]
    fn same_line_ordered_by_column() {
        let a = ast("x = 1; y = 2\n");
        let events = collect_assign_events(&a);
        assert_eq!(events.len(), 2);
        assert!(events[0].col < events[1].col, "同行按列序");
        assert_eq!(events[0].target, "x");
        assert_eq!(events[1].target, "y");
    }

    #[test]
    fn tuple_unpack_registers_each_target() {
        let a = ast("a, b = 1, 2\n");
        let events = collect_assign_events(&a);
        assert_eq!(events.len(), 2, "解包逐名登记");
        assert_eq!(events[0].target, "a");
        assert_eq!(events[1].target, "b");
        assert!(events[0].col < events[1].col, "同行按列序");
        assert!(
            matches!(events[0].value, ExprKind::LocalAssign { .. }),
            "字面量 RHS"
        );
    }

    #[test]
    fn nested_unpack_and_starred() {
        let a = ast("a, (b, *rest) = shape\n");
        let events = collect_assign_events(&a);
        let targets: Vec<&str> = events.iter().map(|e| e.target.as_str()).collect();
        assert_eq!(targets, ["a", "b", "rest"], "嵌套/Starred 展开登记");
        assert!(events
            .iter()
            .all(|e| matches!(e.value, ExprKind::LocalAssign { .. })));
    }

    #[test]
    fn walrus_write_registered() {
        let a = ast("if (n := len(data)) > 0:\n    pass\n");
        let events = collect_assign_events(&a);
        assert_eq!(events.len(), 1, "海象 = Expr 层局部写点");
        assert_eq!(events[0].target, "n");
        assert!(matches!(events[0].value, ExprKind::Call { .. }));
    }

    #[test]
    fn multi_target_assign_all_registered() {
        let a = ast("x = y = build()\n");
        let events = collect_assign_events(&a);
        assert_eq!(events.len(), 2, "链式多目标逐名登记");
        assert!(events
            .iter()
            .all(|e| matches!(e.value, ExprKind::Call { .. })));
        assert_eq!(events[0].target, "x");
        assert_eq!(events[1].target, "y");
    }

    #[test]
    fn for_target_and_unpack_registered() {
        let a = ast("for i in items:\n    pass\nfor k, v in pairs:\n    pass\n");
        let events = collect_assign_events(&a);
        let targets: Vec<&str> = events.iter().map(|e| e.target.as_str()).collect();
        assert_eq!(targets, ["i", "k", "v"], "循环变量与解构展开");
        assert!(
            matches!(events[0].value, ExprKind::LocalAssign { .. }),
            "iter 名归局部赋值形态"
        );
    }

    #[test]
    fn match_case_bindings_registered() {
        let a = ast("match point:\n    case (x, y):\n        pass\n    case [a, *rest]:\n        pass\n    case {'k': v}:\n        pass\n    case C():\n        pass\n    case str() as s:\n        pass\n    case _:\n        pass\n");
        let events = collect_assign_events(&a);
        let targets: Vec<&str> = events.iter().map(|e| e.target.as_str()).collect();
        // Register bindings from every matched case (names may repeat across cases; order = pattern order).
        assert!(targets.contains(&"x"), "序列模式绑定:x in {targets:?}");
        assert!(targets.contains(&"y"), "序列模式绑定:y in {targets:?}");
        assert!(targets.contains(&"a"), "列表模式绑定:a in {targets:?}");
        assert!(
            targets.contains(&"rest"),
            "Star 模式绑定:rest in {targets:?}"
        );
        assert!(targets.contains(&"v"), "映射模式值绑定:v in {targets:?}");
        assert!(targets.contains(&"s"), "As 捕获:s in {targets:?}");
        assert!(!targets.contains(&"_"), "通配 `_` 不产生绑定");
    }

    #[test]
    fn with_as_and_except_as_registered() {
        let a = ast(
            "with open(p) as f:\n    pass\ntry:\n    pass\nexcept ValueError as e:\n    pass\n",
        );
        let events = collect_assign_events(&a);
        let targets: Vec<&str> = events.iter().map(|e| e.target.as_str()).collect();
        assert_eq!(targets, ["f", "e"], "with-as/except-as 均为局部绑定");
        assert!(
            matches!(events[0].value, ExprKind::Call { .. }),
            "as 值形态=上下文表达式"
        );
        assert!(
            matches!(&events[1].value, ExprKind::LocalAssign { target } if target == "ValueError"),
            "except 值形态=异常类型名表达式"
        );
    }

    #[test]
    fn unknown_form_not_fabricated() {
        let a = ast("x = lambda: 1\n");
        assert!(matches!(expr_kind_at(&a, 0, 4), Some(ExprKind::Unknown(_))));
    }

    #[test]
    fn call_receiver_text_preserved() {
        let a = ast("v = self.mgr.fetch()\n");
        if let Some(ExprKind::Call { callee }) = expr_kind_at(&a, 0, 4) {
            assert!(
                callee.contains("self.mgr.fetch"),
                "callee 全形态保留: {callee}"
            );
        } else {
            panic!("必须 Call");
        }
    }

    // ---- COV-002 coverage fill batch (2026-11-19): classify literal full set/walk deep arms/
    // ---- find_expr_at direct-hit family/pattern full arms/text truncation. ----

    #[test]
    fn cov_classify_literal_and_operator_firsts() {
        let a = ast(concat!(
            "x0 = await foo()\n",
            "x1 = (n := 5)\n",
            "x2 = a and b\n",
            "x3 = a + b\n",
            "x4 = -a\n",
            "x5 = a if c else b\n",
            "x6 = [u, v]\n",
            "x7 = (u, v)\n",
            "x8 = {u, v}\n",
            "x9 = {'k': u}\n",
            "x10 = 'txt'\n",
            "x11 = 42\n",
            "x12 = 3.5\n",
            "x13 = 1j\n",
            "x14 = True\n",
            "x15 = None\n",
            "x16 = b'bytes'\n",
            "x17 = ...\n",
            "x18 = [i for i in y]\n",
            "x19 = {i for i in y}\n",
            "x20 = {i: i for i in y}\n",
            "x21 = (i for i in y)\n",
            "x22 = f'{a}'\n",
        ));
        let ev = collect_assign_events(&a);
        let val = |t: &str| {
            ev.iter()
                .find(|e| e.target == t)
                .unwrap_or_else(|| panic!("缺事件 {t}"))
                .value
                .clone()
        };
        assert!(matches!(val("x0"), ExprKind::Call { .. }), "await 透传调用");
        assert!(
            matches!(val("x1"), ExprKind::LocalAssign { target } if target == "5"),
            "Named 海象取内值"
        );
        assert!(
            matches!(val("x2"), ExprKind::LocalAssign { .. }),
            "BoolOp 首"
        );
        assert!(
            matches!(val("x3"), ExprKind::LocalAssign { .. }),
            "BinOp 左"
        );
        assert!(matches!(val("x4"), ExprKind::LocalAssign { .. }), "UnaryOp");
        assert!(
            matches!(val("x5"), ExprKind::LocalAssign { .. }),
            "IfExp 体"
        );
        assert!(matches!(val("x6"), ExprKind::LocalAssign { .. }), "List 首");
        assert!(
            matches!(val("x7"), ExprKind::LocalAssign { .. }),
            "Tuple 首"
        );
        assert!(matches!(val("x8"), ExprKind::LocalAssign { .. }), "Set 首");
        assert!(
            matches!(val("x9"), ExprKind::LocalAssign { .. }),
            "Dict 首值"
        );
        assert!(
            matches!(val("x10"), ExprKind::LocalAssign { target } if target == "txt"),
            "字符串"
        );
        assert!(
            matches!(val("x11"), ExprKind::LocalAssign { target } if target == "42"),
            "整数"
        );
        assert!(
            matches!(val("x12"), ExprKind::LocalAssign { target } if target == "3.5"),
            "浮点"
        );
        assert!(
            matches!(val("x13"), ExprKind::LocalAssign { target } if target.ends_with('j')),
            "复数 {target:?}",
            target = format!("{:?}", val("x13"))
        );
        assert!(
            matches!(val("x14"), ExprKind::LocalAssign { target } if target == "true"),
            "布尔"
        );
        assert!(
            matches!(val("x15"), ExprKind::LocalAssign { target } if target == "None"),
            "None"
        );
        assert!(
            matches!(val("x16"), ExprKind::LocalAssign { target } if target == "bytes"),
            "bytes"
        );
        assert!(
            matches!(val("x17"), ExprKind::LocalAssign { target } if target == "..."),
            "省略号"
        );
        for t in ["x18", "x19", "x20", "x21"] {
            assert!(
                matches!(val(t), ExprKind::Unknown(ref r) if r == "comprehension"),
                "推导式 {t}"
            );
        }
        assert!(
            matches!(val("x22"), ExprKind::Unknown(_)),
            "f-string 未分类"
        );
    }

    #[test]
    fn cov_classify_empty_containers_honest_unknown() {
        let a = ast("a = []\nb = ()\nc = {}\n");
        let ev = collect_assign_events(&a);
        let reason = |t: &str| match &ev.iter().find(|e| e.target == t).unwrap().value {
            ExprKind::Unknown(r) => r.clone(),
            other => panic!("{t} 应 Unknown: {other:?}"),
        };
        assert_eq!(reason("a"), "empty-list");
        assert_eq!(reason("b"), "empty-tuple");
        assert_eq!(reason("c"), "empty-dict");
    }

    #[test]
    fn cov_expr_text_truncated_at_80_chars() {
        let long = "a".repeat(90);
        let src = format!("v = {long}.attr\n");
        let a = ast(&src);
        match expr_kind_at(&a, 0, 4) {
            Some(ExprKind::Attribute { base, attr }) => {
                assert!(base.ends_with('…'), "80 字符截断: {base}");
                assert_eq!(base.chars().count(), 81);
                assert_eq!(attr, "attr");
            }
            other => panic!("应 Attribute: {other:?}"),
        }
    }

    #[test]
    fn cov_list_target_unpack_and_non_name_target() {
        let a = ast("[a, b] = pair\nobj.attr = 5\n[c, [d, e]] = deep\n");
        let ev = collect_assign_events(&a);
        let targets: Vec<&str> = ev.iter().map(|e| e.target.as_str()).collect();
        assert_eq!(
            targets,
            ["a", "b", "c", "d", "e"],
            "List 目标展开;obj.attr 不登记"
        );
    }

    #[test]
    fn cov_pattern_singleton_mapping_rest_class_or() {
        let a = ast(concat!(
            "match p:\n",
            "    case True:\n",
            "        pass\n",
            "    case {'k': v, **rest}:\n",
            "        pass\n",
            "    case Point(x, y, tag=t):\n",
            "        pass\n",
            "    case 1 | 2:\n",
            "        pass\n",
        ));
        let ev = collect_assign_events(&a);
        let targets: Vec<&str> = ev.iter().map(|e| e.target.as_str()).collect();
        assert!(targets.contains(&"v"), "映射值绑定");
        assert!(targets.contains(&"rest"), "映射 **rest 绑定");
        assert!(
            targets.contains(&"x") && targets.contains(&"y"),
            "类模式位置参数绑定"
        );
        assert!(targets.contains(&"t"), "类模式关键字模式绑定");
    }

    #[test]
    fn cov_ann_aug_assign_events() {
        let a = ast("x: T = build()\ny: T\nz += other.load()\n");
        let ev = collect_assign_events(&a);
        assert!(matches!(
            local_binding_at(&ev, 0, 9, "x").map(|e| &e.value),
            Some(ExprKind::Call { .. })
        ));
        let y = local_binding_at(&ev, 1, 1, "y").unwrap();
        assert!(
            matches!(&y.value, ExprKind::Unknown(r) if r == "annassign-no-value"),
            "无值注解赋值"
        );
        assert!(matches!(
            local_binding_at(&ev, 2, 5, "z").map(|e| &e.value),
            Some(ExprKind::Call { .. })
        ));
    }

    #[test]
    fn cov_nested_walrus_in_all_walk_expr_arms() {
        let a = ast(concat!(
            "v0 = d[(i := 0)]\n",            // Subscript value+slice
            "v1 = f(k=(w := 1))\n",          // Call keywords
            "v2 = a + (w := 1)\n",           // BinOp right
            "v3 = -(w := 1)\n",              // UnaryOp
            "v4 = a and (w := 1)\n",         // BoolOp
            "v5 = (w := 1) if c else b\n",   // IfExp test
            "v6 = await (w := 1)\n",         // Await
            "v7 = [(w := 1)]\n",             // List elt
            "v8 = ((w := 1),)\n",            // Tuple elt
            "v9 = {(w := 1)}\n",             // Set elt
            "v10 = {(w := 1): q}\n",         // Dict key
            "v11 = f'{(w := 1)}'\n",         // f-string interpolation
            "v12 = f'{(w5 := 1)}' f'lit'\n", // implicitly concatenated f-string (not a single piece)
            "while (m := cond()):\n",        // While test
            "    pass\n",
            "if a():\n",
            "    pass\n",
            "elif (m2 := check()):\n", // elif test
            "    pass\n",
            "def fn():\n",
            "    return (r := inner())\n", // Return value
            "class C:\n",
            "    inner = (q := 1)\n", // ClassDef body
        ));
        let ev = collect_assign_events(&a);
        let targets: Vec<&str> = ev.iter().map(|e| e.target.as_str()).collect();
        for name in [
            "i", "w", "v0", "v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8", "v9", "v10", "v11",
            "m", "m2", "r", "q",
        ] {
            assert!(targets.contains(&name), "缺 {name}: {targets:?}");
        }
    }

    #[test]
    fn cov_find_expr_at_direct_hits_per_stmt_kind() {
        let a = ast(concat!(
            "v0 = repo.load()\n",  // 0
            "v1: T = data['x']\n", // 1
            "v2 += other.attr\n",  // 2
            "repo.save(v2)\n",     // 3
            "for it in gen():\n",  // 4
            "    pass\n",
            "while cond():\n", // 6
            "    pass\n",
            "if a():\n", // 8
            "    pass\n",
            "elif b():\n", // 10
            "    pass\n",
            "with ctx():\n", // 12
            "    pass\n",
            "def fn():\n",               // 14
            "    return inner.call()\n", // 15
            "class C:\n",                // 17
            "    attr = obj.x\n",        // 18
            "try:\n",                    // 19
            "    maybe()\n",             // 20
            "except E:\n",               // 21
            "    handle()\n",            // 22
            "finally:\n",
            "    done()\n",  // 23
            "if a():\n",     // 24
            "    inner()\n", // 25
            "elif b():\n",   // 26
            "    other()\n", // 27
            "else:\n",       // 28
            "    final()\n", // 29
        ));
        let call_at = |line: usize, col: usize| {
            matches!(expr_kind_at(&a, line, col), Some(ExprKind::Call { .. }))
        };
        assert!(call_at(0, 5), "Assign RHS 直击");
        assert!(
            matches!(expr_kind_at(&a, 1, 10), Some(ExprKind::Subscript { .. })),
            "AnnAssign RHS 直击"
        );
        assert!(
            matches!(expr_kind_at(&a, 2, 6), Some(ExprKind::Attribute { .. })),
            "AugAssign RHS 直击"
        );
        assert!(call_at(3, 1), "Expr 语句直击");
        assert!(call_at(4, 11), "For iter 直击");
        assert!(call_at(6, 7), "While test 直击");
        assert!(call_at(8, 4), "If test 直击");
        assert!(call_at(10, 6), "elif test 直击");
        assert!(call_at(12, 6), "With 上下文直击");
        assert!(call_at(15, 12), "Return 直击(经 FunctionDef 下钻)");
        assert!(
            matches!(expr_kind_at(&a, 17, 12), Some(ExprKind::Attribute { .. })),
            "ClassDef 体下钻直击"
        );
        assert!(call_at(19, 4), "try 体直击");
        assert!(call_at(21, 4), "except 体直击");
        assert!(call_at(23, 4), "finally 直击");
        assert!(
            matches!(expr_kind_at(&a, 2, 1), Some(ExprKind::Attribute { .. })),
            "AugAssign 目位列询走回退最近赋值事件(顺带走 walk 全语句:Expr 语句/裸 except)"
        );
        // Fallback path pinned: the query point lands in an expression-free area, fall back to the latest assignment event
        assert!(
            matches!(expr_kind_at(&a, 3, 1), Some(ExprKind::Call { .. })),
            "Expr 语句位也命中;此处无先前同名路径歧义"
        );
    }

    #[test]
    fn cov_if_elif_else_body_hits_and_annassign_no_value() {
        let a = ast(concat!(
            "q: T\n",        // 0 valueless annotated assignment
            "if a():\n",     // 1
            "    inner()\n", // 2
            "elif b():\n",   // 3
            "    other()\n", // 4
            "else:\n",       // 5
            "    final()\n", // 6
        ));
        let call_at = |l, c| matches!(expr_kind_at(&a, l, c), Some(ExprKind::Call { .. }));
        assert!(call_at(2, 4), "if 体下钻命中(test 不含点位)");
        assert!(call_at(4, 4), "elif 体下钻命中");
        assert!(call_at(6, 4), "else 体下钻命中(无 test 子句)");
        // Valueless annotated assignment: find has no value to query and returns None, fall back to the event table
        assert!(
            matches!(expr_kind_at(&a, 0, 1), Some(ExprKind::Unknown(r)) if r == "annassign-no-value"),
            "无值 AnnAssign 走事件回退"
        );
    }

    #[test]
    fn cov_multiline_rhs_start_line_query() {
        let a = ast("v = repo.load(\n    a.b\n)\n");
        // Query on the RHS start line, range end on a later line: the whole start line is included
        assert!(
            matches!(expr_kind_at(&a, 0, 6), Some(ExprKind::Call { .. })),
            "跨行 RHS 起始行查询命中"
        );
    }

    #[test]
    fn cov_multiline_rhs_continuation_line_queries() {
        // Continuation line (not the start line) query: outer value start line does not match → find_expr_in_list.
        // Non-attr/subscript/call container (BinOp) → the inner match `_ => None` branch;
        // the result falls back via expr_kind_at to the latest assignment event before this line (classify(BinOp) = left operand).
        let a = ast("v = (x +\n     2)\n");
        assert!(
            matches!(expr_kind_at(&a, 1, 5),
                     Some(ExprKind::LocalAssign { target }) if target == "x"),
            "BinOp 续行查询应回退到左操作数绑定"
        );
        // Call continuation: inner=func (start line = line 0) exists but does not contain the line-1 point → exit the loop empty-handed;
        // likewise fall back to the assignment event; classify(Call) = callee in all forms.
        let b = ast("w = foo.bar(\n    arg)\n");
        assert!(
            matches!(expr_kind_at(&b, 1, 4),
                     Some(ExprKind::Call { callee }) if callee == "foo.bar"),
            "Call 续行查询应回退到赋值事件 callee"
        );
    }
}
