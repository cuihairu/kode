//! user_type real-face extraction (FDREAL-02/04 RUST lane): the "real type" surface of a
//! KBEngine `implementedBy` implementation, extracted from the ruff AST (the crate's true
//! parser) — NOT the legacy TS regex pseudo-parser in `pythonParser.ts`.
//!
//! This is the Rust twin of `src/backend/realFaceExtraction.ts`. The two lanes must agree
//! on the same real fixtures (POSITION_DATA / SKILL_SLOT_DATA), so neither system drifts.
//!
//! Engine contract (datatype.cpp `setImplModule` L2383-2397) needs three methods on the
//! implementedBy object. This module answers the typing-index questions those methods imply:
//!
//! - FDREAL-02: which class does `createObjFromDict` actually return? (the real in-memory
//!   type the engine holds — not the types.xml alias name)
//! - FDREAL-04: which class does `isSameType` accept via `isinstance(obj, X)`? (the guard the
//!   engine runs right after `createObjFromDict`, see `impl_createObjFromDict` + `impl_isSameType`
//!   in datatype.cpp; must agree with the FDREAL-02 result)
//!
//! FDREAL-03 (real-face fields) is already served by `AstClass::attributes` in [`crate::symbols`]
//! (the `collect_attributes` walk covers `self.<name> = ...` in `__init__`, branch bodies, nested
//! structures). Only the two direct return-site analyses here are new.
//!
//! Both real forms of the `createObjFromDict` return are handled:
//!   1. direct:       `return SomeClass(...)`             -> SomeClass
//!   2. indirection:  `inst = SomeClass(...)`; `return inst` -> SomeClass
//!      (POSITION_DATA / SKILL_SLOT_DATA both use this form; a regex pass cannot resolve it,
//!       an AST pass can.)

use ruff_python_ast::{self as ast, Expr, Stmt};

use crate::parse::ParsedAst;

/// How a `createObjFromDict` return class was resolved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReturnClassForm {
    Direct,
    Indirect,
    Unknown,
}

/// FDREAL-02 result: the real class returned by `createObjFromDict`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateObjFromDictReturn {
    pub class_name: Option<String>,
    pub form: ReturnClassForm,
    /// Evidence text (the matched return/call expression) for honest hover/verification.
    pub evidence: String,
}

/// FDREAL-04 result: the class accepted by `isSameType`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IsSameTypeTarget {
    pub class_name: Option<String>,
    pub is_instanceof: bool,
    pub evidence: String,
}

/// Find a method (by name) owned by any class, or a module-level function of that name
/// (the function-object implementedBy form). Returns its body statements.
fn find_method_body<'a>(ast: &'a ParsedAst, name: &str) -> Option<(&'a str, &'a [Stmt])> {
    for stmt in &ast.module().body {
        if let Stmt::ClassDef(cls) = stmt {
            for s in &cls.body {
                if let Stmt::FunctionDef(f) = s {
                    if f.name.as_str() == name {
                        return Some((cls.name.as_str(), &f.body));
                    }
                }
            }
        }
    }
    // Module-level function of the same name (function-object form).
    for stmt in &ast.module().body {
        if let Stmt::FunctionDef(f) = stmt {
            if f.name.as_str() == name {
                return Some(("<module>", &f.body));
            }
        }
    }
    None
}

/// Recursively collect `name = Call(...)` bindings in a body, keyed by the assigned bare name.
fn collect_call_assignments(body: &[Stmt], out: &mut Vec<(String, String)>) {
    for stmt in body {
        match stmt {
            Stmt::Assign(a) => {
                for target in &a.targets {
                    if let (Expr::Name(n), Expr::Call(call)) = (target, a.value.as_ref()) {
                        if let Some(callee) = dotted_first_segment(&call.func) {
                            out.push((n.id.as_str().to_string(), callee));
                        }
                    }
                }
            }
            Stmt::If(i) => {
                collect_call_assignments(&i.body, out);
                for clause in &i.elif_else_clauses {
                    collect_call_assignments(&clause.body, out);
                }
            }
            Stmt::For(f) => {
                collect_call_assignments(&f.body, out);
                collect_call_assignments(&f.orelse, out);
            }
            Stmt::While(w) => {
                collect_call_assignments(&w.body, out);
                collect_call_assignments(&w.orelse, out);
            }
            Stmt::With(w) => {
                collect_call_assignments(&w.body, out);
            }
            Stmt::Try(t) => {
                collect_call_assignments(&t.body, out);
                for h in &t.handlers {
                    if let ast::ExceptHandler::ExceptHandler(inner) = h {
                        collect_call_assignments(&inner.body, out);
                    }
                }
                collect_call_assignments(&t.orelse, out);
                collect_call_assignments(&t.finalbody, out);
            }
            Stmt::Match(m) => {
                for case in &m.cases {
                    collect_call_assignments(&case.body, out);
                }
            }
            _ => {}
        }
    }
}

/// First dotted identifier segment of a call's callee (`X` of `X(...)` / `a.b.X(...)`); `None` for
/// a dynamic callee (subscript, lambda, attribute-return, ...).
fn dotted_first_segment(expr: &Expr) -> Option<String> {
    match expr {
        Expr::Name(n) => Some(n.id.as_str().to_string()),
        Expr::Attribute(a) => dotted_first_segment(&a.value),
        _ => None,
    }
}

/// Resolve the class returned by `createObjFromDict` (walk its body; direct + indirection forms).
fn resolve_return_class(source: &str, body: &[Stmt]) -> CreateObjFromDictReturn {
    let mut call_assignments: Vec<(String, String)> = Vec::new();
    collect_call_assignments(body, &mut call_assignments);

    for stmt in body {
        if let Stmt::Return(ret) = stmt {
            if let Some(value) = ret.value.as_deref() {
                // direct: `return SomeClass(...)` — only a bare-name callee is a constructor;
                // a method call (`return d.get("x")`, `return self.foo()`) is NOT a class.
                if let Expr::Call(call) = value {
                    if let Expr::Name(name) = call.func.as_ref() {
                        return CreateObjFromDictReturn {
                            class_name: Some(name.id.as_str().to_string()),
                            form: ReturnClassForm::Direct,
                            evidence: source_slice(source, call),
                        };
                    }
                    // Any non-bare-name callee is a method/attribute call -> honestly unknown.
                    return CreateObjFromDictReturn {
                        class_name: None,
                        form: ReturnClassForm::Unknown,
                        evidence: source_slice(source, ret),
                    };
                }
                // indirection: `return name` -> look up `name = SomeClass(...)`
                if let Expr::Name(n) = value {
                    let target = n.id.as_str();
                    if let Some((_, callee)) =
                        call_assignments.iter().rev().find(|(t, _)| t == target)
                    {
                        return CreateObjFromDictReturn {
                            class_name: Some(callee.clone()),
                            form: ReturnClassForm::Indirect,
                            evidence: callee.clone(),
                        };
                    }
                }
            }
            // Any other return shape (return expr, return self.foo(), ...) is honestly unknown.
            return CreateObjFromDictReturn {
                class_name: None,
                form: ReturnClassForm::Unknown,
                evidence: source_slice(source, ret),
            };
        }
    }
    CreateObjFromDictReturn {
        class_name: None,
        form: ReturnClassForm::Unknown,
        evidence: String::new(),
    }
}

fn source_slice(source: &str, node: &impl ruff_text_size::Ranged) -> String {
    let start = node.start().to_u32() as usize;
    let end = node.end().to_u32() as usize;
    source.get(start..end).unwrap_or("").to_string()
}

/// FDREAL-02 entry: the real class returned by `createObjFromDict`.
pub fn create_obj_from_dict_return(ast: &ParsedAst) -> CreateObjFromDictReturn {
    match find_method_body(ast, "createObjFromDict") {
        Some((_owner, body)) => resolve_return_class(&ast.source, body),
        None => CreateObjFromDictReturn {
            class_name: None,
            form: ReturnClassForm::Unknown,
            evidence: String::new(),
        },
    }
}

/// FDREAL-04 entry: the class accepted by `isSameType` (`X` in `isinstance(obj, X)`).
pub fn is_same_type_target(ast: &ParsedAst) -> IsSameTypeTarget {
    let Some((_owner, body)) = find_method_body(ast, "isSameType") else {
        return IsSameTypeTarget {
            class_name: None,
            is_instanceof: false,
            evidence: String::new(),
        };
    };
    for stmt in body {
        if let Stmt::Return(ret) = stmt {
            if let Some(Expr::Call(call)) = ret.value.as_deref() {
                if let Some(callee) = dotted_first_segment(&call.func) {
                    if callee == "isinstance" {
                        // isinstance(obj, X): the last bare-name argument is the type target.
                        let last = call
                            .arguments
                            .args
                            .iter()
                            .filter_map(|a| match a {
                                Expr::Name(n) => Some(n.id.as_str().to_string()),
                                _ => None,
                            })
                            .last();
                        return IsSameTypeTarget {
                            class_name: last,
                            is_instanceof: true,
                            evidence: source_slice(&ast.source, call),
                        };
                    }
                }
            }
        }
    }
    IsSameTypeTarget {
        class_name: None,
        is_instanceof: false,
        evidence: String::new(),
    }
}

// ---- unit tests (real fixtures: must mirror the TS realFaceExtraction.test.ts) ----

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse::ParsedAst;

    const POSITION: &str = r#"class position(object):
    def __init__(self):
        self._dict = {"x": 0.0, "y": 0.0, "z": 0.0}

    def createObjFromDict(self, dictData):
        inst = position()
        inst._dict = {"x": dictData.get("x", 0.0)}
        return inst

    def getDictFromObj(self, obj):
        return dict(obj._dict)

    def isSameType(self, obj):
        return isinstance(obj, position)
"#;

    const SKILL_SLOT: &str = r#"class weapon_skill_slot_list:
    def __init__(self):
        self._slots = []
        self._count = 0

    def createObjFromDict(self, dictData):
        inst = weapon_skill_slot_list()
        inst._slots = list(dictData.get("slot_list", []))
        return inst

    def isSameType(self, obj):
        return isinstance(obj, weapon_skill_slot_list)
"#;

    #[test]
    fn position_indirect_return_class() {
        let r = create_obj_from_dict_return(&ParsedAst::new(POSITION));
        assert_eq!(r.class_name.as_deref(), Some("position"));
        assert_eq!(r.form, ReturnClassForm::Indirect);
    }

    #[test]
    fn skill_slot_indirect_return_class() {
        let r = create_obj_from_dict_return(&ParsedAst::new(SKILL_SLOT));
        assert_eq!(r.class_name.as_deref(), Some("weapon_skill_slot_list"));
        assert_eq!(r.form, ReturnClassForm::Indirect);
    }

    #[test]
    fn direct_return_class() {
        let src = "class A:\n    def createObjFromDict(self, d):\n        return Foo()\n";
        let r = create_obj_from_dict_return(&ParsedAst::new(src));
        assert_eq!(r.class_name.as_deref(), Some("Foo"));
        assert_eq!(r.form, ReturnClassForm::Direct);
    }

    #[test]
    fn unknown_on_dynamic_return() {
        let src = "class A:\n    def createObjFromDict(self, d):\n        return d.get(\"x\")\n";
        let r = create_obj_from_dict_return(&ParsedAst::new(src));
        assert_eq!(r.class_name, None);
        assert_eq!(r.form, ReturnClassForm::Unknown);
    }

    #[test]
    fn is_same_type_target_position() {
        let t = is_same_type_target(&ParsedAst::new(POSITION));
        assert_eq!(t.class_name.as_deref(), Some("position"));
        assert!(t.is_instanceof);
    }

    #[test]
    fn is_same_type_target_skill_slot() {
        let t = is_same_type_target(&ParsedAst::new(SKILL_SLOT));
        assert_eq!(t.class_name.as_deref(), Some("weapon_skill_slot_list"));
        assert!(t.is_instanceof);
    }

    #[test]
    fn cross_check_return_equals_same_type() {
        let ast = ParsedAst::new(POSITION);
        let ret = create_obj_from_dict_return(&ast);
        let same = is_same_type_target(&ast);
        assert_eq!(ret.class_name, same.class_name);
    }
}
