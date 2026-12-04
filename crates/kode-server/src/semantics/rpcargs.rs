//! RPC-06 ordinary RPC param type check (pure library facet, no RPC/no TS consumer).
//!
//! Checks call arguments position by position against the `<Arg>` types declared by the def method (literals + inferable variables),
//! reports call site/expected/actual/declaration. Compatibility semantics follow the engine `isSameType` source
//! (`../kbengine kbe/src/lib/entitydef/datatype.cpp`):
//! - integer family (INT8..INT64/UINT8..UINT64): `PyLong_Check` + per-width conversion
//!   (`:130/:260/:381` series; UINT family rejects negatives, :279-289) → bool literal is also
//!   a PyLong subclass, accepted;
//! - **FLOAT/DOUBLE: `PyFloat_Check` single check (`:497/:587`) — integer literal
//!   not accepted** (engine truth, not intuitive conversion semantics);
//! - STRING/UNICODE:`PyUnicode_Check`(`:988/:1093`);BLOB:`PyBytes_Check`
//!   (`:1423`); PY_DICT/PY_TUPLE/PY_LIST: respective container check (`:1255/:1311/:1367`);
//!   PYTHON: accepted if picklable (`:1177`);
//! - ENTITYCALL: EntityCall/None/Entity three shapes (RPC-01 pinned, `datatype.cpp:1484`);
//! - FixedArray: sequence + per-element `isSameType` (`:1794-1812`).
//!
//! Acceptance red line: dynamic `*args` keeps unknown (expansion count unknowable → neither per-position nor count judged).

use super::types::SemType;

/// Call argument shape (consumer reduces from ruff AST; this module only checks after reduction).
#[derive(Debug, Clone, PartialEq)]
pub enum CallArg {
    /// Literal (shape + value; Int uses i128 to prevent UINT64 boundary overflow).
    Literal(LiteralValue),
    /// Variable (name for evidence; derived = already inferred type, None = cannot infer).
    Variable {
        name: String,
        derived: Option<SemType>,
    },
    /// `*args` dynamic expansion (keeps unknown, no count no per-position judgment).
    StarArgs,
    /// `**kwargs` dynamic expansion (same as above).
    KwArgs,
    /// Other expressions (call result/attribute chain/complex expression; cannot infer = unknown).
    Opaque { reason: String },
}

/// Python literal value shape (containers record shape only, element depth not at position level).
#[derive(Debug, Clone, PartialEq)]
pub enum LiteralValue {
    Int(i128),
    Float(f64),
    Str(String),
    Bool(bool),
    NoneLiteral,
    Bytes,
    List,
    Dict,
    Set,
    Tuple,
}

/// Single-position check report.
#[derive(Debug, Clone, PartialEq)]
pub struct ArgReport {
    pub position: usize,
    /// Call site line (call line given by consumer, filled back as-is).
    pub call_line: usize,
    /// Declaration line (def method line; None if absent).
    pub decl_line: Option<usize>,
    /// Expected (declared type display).
    pub expected: String,
    /// Actual (literal shape/inferred type display; unknown position "not inferable").
    pub actual: String,
    pub verdict: ArgVerdict,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ArgVerdict {
    Compatible,
    DefiniteMismatch,
    Unknown(String),
}

/// Checks all argument positions of one call.
///
/// - `declared`: declared parameter types (consumer resolves each `MethodView.args` one by one
///   via `SemType::from_type_graph` then passes in; def `<Arg>` text is an anonymous position type);
/// - under-passing (missing position) and over-passing (beyond declaration) both reported per position (engine MethodDescription
///   fixed args mailed, count fixed); call args contain StarArgs/KwArgs → count unknowable,
///   neither per-position nor count judged (acceptance red line).
pub fn check_rpc_args(
    declared: &[SemType],
    decl_line: Option<usize>,
    call_line: usize,
    call_args: &[CallArg],
) -> Vec<ArgReport> {
    if call_args
        .iter()
        .any(|a| matches!(a, CallArg::StarArgs | CallArg::KwArgs))
    {
        return (0..declared.len().max(call_args.len()))
            .map(|position| ArgReport {
                position,
                call_line,
                decl_line,
                expected: declared
                    .get(position)
                    .map(|t| t.display())
                    .unwrap_or_else(|| "无此声明位".into()),
                actual: "动态 *args/**kwargs".into(),
                verdict: ArgVerdict::Unknown("动态展开,保留未知".into()),
            })
            .collect();
    }

    let mut reports = Vec::new();
    let positions = declared.len().max(call_args.len());
    for position in 0..positions {
        let declared_ty = declared.get(position);
        let actual_arg = call_args.get(position);
        let report = match (declared_ty, actual_arg) {
            (Some(ty), Some(arg)) => ArgReport {
                position,
                call_line,
                decl_line,
                expected: ty.display(),
                actual: describe_arg(arg),
                verdict: check_one(ty, arg),
            },
            // Declared but not passed at call (all-literal/variable call missing position).
            (Some(ty), None) => ArgReport {
                position,
                call_line,
                decl_line,
                expected: ty.display(),
                actual: "未传(缺位)".into(),
                verdict: ArgVerdict::DefiniteMismatch,
            },
            // Passed at call but not declared (beyond declared position).
            (None, Some(arg)) => ArgReport {
                position,
                call_line,
                decl_line,
                expected: "无此声明位".into(),
                actual: describe_arg(arg),
                verdict: ArgVerdict::DefiniteMismatch,
            },
            (None, None) => unreachable!("positions = max(两长),必有一侧"),
        };
        reports.push(report);
    }
    reports
}

/// Single-position compatibility decision (engine isSameType source semantics).
fn check_one(declared: &SemType, arg: &CallArg) -> ArgVerdict {
    match arg {
        CallArg::Variable {
            derived: None,
            name,
        } => {
            return ArgVerdict::Unknown(format!("变量 {name} 类型推不出,保留未知"));
        }
        CallArg::StarArgs | CallArg::KwArgs => {
            return ArgVerdict::Unknown("动态展开,保留未知".into());
        }
        CallArg::Opaque { reason } => {
            return ArgVerdict::Unknown(format!("表达式推导不出({reason}),保留未知"));
        }
        _ => {}
    }

    // None literal special case: EntityRef three shapes (datatype.cpp:1484) and Nullable
    // accepted; other isSameType always rejects NULL.
    if matches!(arg, CallArg::Literal(LiteralValue::NoneLiteral)) {
        return if none_accepts(declared) {
            ArgVerdict::Compatible
        } else {
            ArgVerdict::DefiniteMismatch
        };
    }

    let (actual, actual_is_any) = match arg {
        CallArg::Literal(v) => (literal_shape(v), false),
        CallArg::Variable {
            derived: Some(t), ..
        } => match variable_shape(t) {
            Ok(VarShape::One(s)) => (s, false),
            Ok(VarShape::Any) => (PyShape::Int, true),
            Err(reason) => return ArgVerdict::Unknown(reason),
        },
        _ => unreachable!("前置臂已处理"),
    };

    // Declared shape expansion (Alias/Range/Nullable pass through; Union any branch compatible passes;
    // unrecognized branch → keeps unknown, no guessing).
    let mut expected = Vec::new();
    let mut any_flag = false;
    let mut unrecognized = false;
    collect_declared_shapes(declared, &mut expected, &mut any_flag, &mut unrecognized);
    if unrecognized && expected.is_empty() && !any_flag {
        return ArgVerdict::Unknown("声明类型形态不可识别,保留未知".into());
    }
    if any_flag || actual_is_any || expected.contains(&actual) {
        // Integer family declaration + integer literal: value-range precise check (family bound + explicit Range bound).
        if let CallArg::Literal(LiteralValue::Int(v)) = arg {
            if let Some((lo, hi)) = int_bounds(declared) {
                if *v < lo || *v > hi {
                    return ArgVerdict::DefiniteMismatch;
                }
            }
            if let Some((lo, hi)) = range_bounds(declared) {
                if *v < lo || *v > hi {
                    return ArgVerdict::DefiniteMismatch;
                }
            }
        }
        ArgVerdict::Compatible
    } else if unrecognized {
        ArgVerdict::Unknown("联合含不可识别分支,保留未知".into())
    } else {
        ArgVerdict::DefiniteMismatch
    }
}

/// Declared type → accepted Python shape set (expanded into `expected`; `any` = PYTHON
/// any shape; `unrecognized` = has unrecognized branch).
fn collect_declared_shapes(
    ty: &SemType,
    expected: &mut Vec<PyShape>,
    any: &mut bool,
    unrecognized: &mut bool,
) {
    match ty {
        SemType::Alias(_, inner) | SemType::Range { base: inner, .. } => {
            collect_declared_shapes(inner, expected, any, unrecognized)
        }
        SemType::Nullable(inner) => collect_declared_shapes(inner, expected, any, unrecognized),
        SemType::Union(ts) => {
            for t in ts {
                collect_declared_shapes(t, expected, any, unrecognized);
            }
        }
        SemType::Unknown(_) => *unrecognized = true,
        SemType::Builtin(n) if n == "PYTHON" => *any = true,
        _ => match single_shape(ty) {
            Some(s) => expected.push(s),
            None => *unrecognized = true,
        },
    }
}

/// Declared type → single shape (container/scalar/reference; Union/Unknown expanded at outer layer).
fn single_shape(ty: &SemType) -> Option<PyShape> {
    match ty {
        SemType::Builtin(n) => builtin_shape(n),
        SemType::Alias(_, inner) | SemType::Range { base: inner, .. } => single_shape(inner),
        SemType::Nullable(inner) => single_shape(inner),
        SemType::Array(_) => Some(PyShape::List),
        SemType::FixedDict { .. } => Some(PyShape::Dict),
        SemType::Entity(_) | SemType::Component(_) => Some(PyShape::EntityRef),
        SemType::Union(_) | SemType::Unknown(_) => None,
    }
}

/// Actual shape inferred for a variable (One=single shape; Any=PYTHON any shape).
enum VarShape {
    One(PyShape),
    Any,
}

/// Variable already-inferred type → actual shape (union variable takes branch set; unrecognized → unknown).
fn variable_shape(ty: &SemType) -> Result<VarShape, String> {
    let mut expected = Vec::new();
    let mut any = false;
    let mut unrecognized = false;
    collect_declared_shapes(ty, &mut expected, &mut any, &mut unrecognized);
    if any {
        return Ok(VarShape::Any);
    }
    if expected.is_empty() {
        return Err("变量推导类型形态不可识别,保留未知".into());
    }
    let first = expected[0];
    if expected.iter().all(|s| *s == first) {
        Ok(VarShape::One(first))
    } else {
        // Union variable: do not pick any branch (same discipline as RPC-03 candidates not picking).
        Err("变量推导类型为联合,不任取分支,保留未知".into())
    }
}

fn builtin_shape(name: &str) -> Option<PyShape> {
    match name {
        "INT8" | "INT16" | "INT32" | "INT64" | "UINT8" | "UINT16" | "UINT32" | "UINT64" => {
            Some(PyShape::Int)
        }
        "FLOAT" | "DOUBLE" => Some(PyShape::Float),
        "STRING" | "UNICODE" => Some(PyShape::Str),
        "BLOB" => Some(PyShape::Bytes),
        "PY_DICT" | "FIXED_DICT" => Some(PyShape::Dict),
        "PY_LIST" => Some(PyShape::List),
        "PY_TUPLE" => Some(PyShape::Tuple),
        "PY_SET" => Some(PyShape::Set),
        "VECTOR2" | "VECTOR3" | "VECTOR4" => Some(PyShape::Vector),
        // PYTHON is pre-blocked as any in collect_declared_shapes, not through this table.
        "ENTITYCALL" | "ENTITYCALL_COMPONENT" => Some(PyShape::EntityRef),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PyShape {
    Int,
    Float,
    Str,
    Bytes,
    Dict,
    List,
    Tuple,
    Set,
    Vector,
    /// ENTITYCALL/Entity/Component reference shape.
    EntityRef,
}

/// Literal → Python shape.
fn literal_shape(v: &LiteralValue) -> PyShape {
    match v {
        // bool is a PyLong subclass (int family PyLong_Check accepts, datatype.cpp:130 series).
        LiteralValue::Int(_) | LiteralValue::Bool(_) => PyShape::Int,
        LiteralValue::Float(_) => PyShape::Float,
        LiteralValue::Str(_) => PyShape::Str,
        LiteralValue::NoneLiteral => PyShape::EntityRef,
        LiteralValue::Bytes => PyShape::Bytes,
        LiteralValue::List => PyShape::List,
        LiteralValue::Dict => PyShape::Dict,
        LiteralValue::Set => PyShape::Set,
        LiteralValue::Tuple => PyShape::Tuple,
    }
}

/// None literal acceptance facet: EntityRef three shapes (datatype.cpp:1484) and Nullable
/// (nullable definition accepts None; Alias passes through).
fn none_accepts(ty: &SemType) -> bool {
    match ty {
        SemType::Alias(_, inner) => none_accepts(inner),
        SemType::Nullable(_) => true,
        SemType::Entity(_) | SemType::Component(_) => true,
        SemType::Builtin(n) => {
            matches!(n.as_str(), "ENTITYCALL" | "ENTITYCALL_COMPONENT" | "PYTHON")
        }
        SemType::Union(ts) => ts.iter().any(none_accepts),
        _ => false,
    }
}

/// Integer family declaration → value range (per-width conversion bound, datatype.cpp:130-587 series; non-integer family → None).
fn int_bounds(ty: &SemType) -> Option<(i128, i128)> {
    let n = match ty {
        SemType::Builtin(n) => n.as_str(),
        SemType::Alias(_, inner) | SemType::Range { base: inner, .. } => return int_bounds(inner),
        _ => return None,
    };
    match n {
        "INT8" => Some((-(1 << 7), (1 << 7) - 1)),
        "UINT8" => Some((0, (1 << 8) - 1)),
        "INT16" => Some((-(1 << 15), (1 << 15) - 1)),
        "UINT16" => Some((0, (1 << 16) - 1)),
        "INT32" => Some((-(1 << 31), (1 << 31) - 1)),
        "UINT32" => Some((0, (1 << 32) - 1)),
        "INT64" => Some((-(1 << 63), (1 << 63) - 1)),
        "UINT64" => Some((0, (1 << 64) - 1)),
        _ => None,
    }
}

/// Explicit Range numeric bound (compare only when min/max parse as i128).
fn range_bounds(ty: &SemType) -> Option<(i128, i128)> {
    match ty {
        SemType::Range { min, max, .. } => Some((
            min.as_ref()
                .and_then(|s| s.trim().parse::<i128>().ok())
                .unwrap_or(i128::MIN),
            max.as_ref()
                .and_then(|s| s.trim().parse::<i128>().ok())
                .unwrap_or(i128::MAX),
        )),
        SemType::Alias(_, inner) => range_bounds(inner),
        _ => None,
    }
}

/// Argument evidence text (reports the actual facet).
fn describe_arg(arg: &CallArg) -> String {
    match arg {
        CallArg::Literal(v) => match v {
            LiteralValue::Int(i) => format!("int 字面量 {i}"),
            LiteralValue::Float(f) => format!("float 字面量 {f}"),
            LiteralValue::Str(s) => format!("str 字面量 \"{s}\""),
            LiteralValue::Bool(b) => format!("bool 字面量 {b}"),
            LiteralValue::NoneLiteral => "None 字面量".into(),
            LiteralValue::Bytes => "bytes 字面量".into(),
            LiteralValue::List => "list 字面量".into(),
            LiteralValue::Dict => "dict 字面量".into(),
            LiteralValue::Set => "set 字面量".into(),
            LiteralValue::Tuple => "tuple 字面量".into(),
        },
        CallArg::Variable {
            name,
            derived: Some(t),
        } => format!("变量 {name}:{}", t.display()),
        CallArg::Variable {
            name,
            derived: None,
        } => format!("变量 {name}(类型推不出)"),
        CallArg::StarArgs => "*args".into(),
        CallArg::KwArgs => "**kwargs".into(),
        CallArg::Opaque { reason } => format!("不可推导表达式({reason})"),
    }
}

/// def `<Arg>` text → `SemType` conversion bridge (deep-review-2).
///
/// The real shape of def `<Arg>` is **a single datatype name** (may carry whitespace, fixtures/engine
/// evidence: `UINT32`/`VECTOR3`/types.xml custom name `ENTITY_ID`); ARRAY/FIXED_DICT
/// defined via types.xml nodes, not inlined in Arg text:
///
/// - builtin name → `Builtin` (direct map);
/// - with type graph → [`SemType::from_type_graph`] recursion (alias/ARRAY/FIXED_DICT/
///   UserType→Entity);
/// - no graph or name not in graph → **`Unknown` with original text** — never default `Builtin("PYTHON")`
///   (PYTHON=accepts all picklable, defaulting to it=swallows all mismatch, deep-review red line);
///   only explicit `<Arg>PYTHON</Arg>` is `Builtin("PYTHON")` (explicit legitimate).
///
/// Consumer: `check_rpc_args`'s `declared` just takes the bridge result per position (wires up the real
/// RPC param check chain).
pub fn arg_text_to_sem_type(text: &str, graph: Option<&kode_types::TypeGraph>) -> SemType {
    let name = text.trim();
    if name.is_empty() {
        return SemType::Unknown("empty-arg-text".into());
    }
    match graph {
        Some(g) => SemType::from_type_graph(g, name, 8),
        // No graph: only builtin names decidable, rest keeps unknown (no PYTHON guess, no Entity guess).
        None if kode_types::is_builtin(name) => SemType::Builtin(name.to_string()),
        None => SemType::Unknown(format!("unresolved:{name};type-graph-missing")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bt(n: &str) -> SemType {
        SemType::Builtin(n.into())
    }

    #[test]
    fn int_literal_within_family_bounds() {
        let r = check_rpc_args(
            &[bt("INT32")],
            Some(10),
            42,
            &[CallArg::Literal(LiteralValue::Int(5))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        assert_eq!(r[0].call_line, 42);
        assert_eq!(r[0].decl_line, Some(10));
        assert_eq!(r[0].expected, "INT32");
        assert_eq!(r[0].actual, "int 字面量 5");
        // Value-range precise check: INT8 cannot hold 300.
        let r = check_rpc_args(
            &[bt("INT8")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Int(300))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::DefiniteMismatch);
        // UINT family rejects negatives (datatype.cpp:279-289).
        let r = check_rpc_args(
            &[bt("UINT32")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Int(-1))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::DefiniteMismatch);
        // UINT64 upper bound does not overflow i128.
        let r = check_rpc_args(
            &[bt("UINT64")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Int(u64::MAX as i128))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
    }

    #[test]
    fn int_literal_to_float_is_mismatch_engine_truth() {
        // Engine truth trap: FLOAT/DOUBLE only PyFloat_Check (:497/:587),
        // int literal not accepted — not the intuitive "numeric convertible".
        let r = check_rpc_args(
            &[bt("FLOAT")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Int(5))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::DefiniteMismatch);
        let r = check_rpc_args(
            &[bt("FLOAT")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Float(1.5))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
    }

    #[test]
    fn bool_literal_is_int_family_not_float() {
        // bool ⊂ PyLong (PyLong_Check accepts).
        let r = check_rpc_args(
            &[bt("INT8")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Bool(true))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        // but bool is not PyFloat → FLOAT rejects.
        let r = check_rpc_args(
            &[bt("FLOAT")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Bool(true))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::DefiniteMismatch);
    }

    #[test]
    fn str_and_container_shapes() {
        let r = check_rpc_args(
            &[
                bt("STRING"),
                bt("UNICODE"),
                bt("BLOB"),
                bt("PY_DICT"),
                bt("PY_TUPLE"),
            ],
            None,
            7,
            &[
                CallArg::Literal(LiteralValue::Str("x".into())),
                CallArg::Literal(LiteralValue::Str("y".into())),
                CallArg::Literal(LiteralValue::Bytes),
                CallArg::Literal(LiteralValue::Dict),
                CallArg::Literal(LiteralValue::Tuple),
            ],
        );
        assert!(r.iter().all(|x| x.verdict == ArgVerdict::Compatible));
        // str → INT32 mismatch.
        let r = check_rpc_args(
            &[bt("INT32")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Str("1".into()))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::DefiniteMismatch);
    }

    #[test]
    fn none_literal_entity_and_nullable() {
        // EntityRef three shapes include None (datatype.cpp:1484, RPC-01 pinned).
        let r = check_rpc_args(
            &[SemType::Entity("Avatar".into())],
            None,
            7,
            &[CallArg::Literal(LiteralValue::NoneLiteral)],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        let r = check_rpc_args(
            &[SemType::Nullable(Box::new(bt("INT32")))],
            None,
            7,
            &[CallArg::Literal(LiteralValue::NoneLiteral)],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        // None → INT32 mismatch (NULL always rejected).
        let r = check_rpc_args(
            &[bt("INT32")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::NoneLiteral)],
        );
        assert_eq!(r[0].verdict, ArgVerdict::DefiniteMismatch);
    }

    #[test]
    fn variable_with_derived_type() {
        let r = check_rpc_args(
            &[bt("STRING")],
            None,
            7,
            &[CallArg::Variable {
                name: "s".into(),
                derived: Some(bt("STRING")),
            }],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        assert_eq!(r[0].actual, "变量 s:STRING");
        // Inferred type does not match the declared family.
        let r = check_rpc_args(
            &[bt("INT32")],
            None,
            7,
            &[CallArg::Variable {
                name: "s".into(),
                derived: Some(bt("STRING")),
            }],
        );
        assert_eq!(r[0].verdict, ArgVerdict::DefiniteMismatch);
        // Cannot infer = unknown, never hard-judge.
        let r = check_rpc_args(
            &[bt("INT32")],
            None,
            7,
            &[CallArg::Variable {
                name: "x".into(),
                derived: None,
            }],
        );
        assert!(matches!(r[0].verdict, ArgVerdict::Unknown(_)));
    }

    #[test]
    fn union_variable_not_picking_branch() {
        // Union variable: do not pick any branch (RPC-03 same discipline).
        let u = SemType::Union(vec![bt("INT32"), bt("STRING")]);
        let r = check_rpc_args(
            &[bt("INT32")],
            None,
            7,
            &[CallArg::Variable {
                name: "x".into(),
                derived: Some(u),
            }],
        );
        assert!(matches!(r[0].verdict, ArgVerdict::Unknown(_)));
        // Union declaration: any branch compatible passes.
        let d = SemType::Union(vec![bt("FLOAT"), bt("STRING")]);
        let r = check_rpc_args(
            &[d],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Str("a".into()))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
    }

    #[test]
    fn star_args_keeps_everything_unknown() {
        // Acceptance red line: dynamic *args keeps unknown (neither per-position nor count judged).
        let declared = vec![bt("INT32"), bt("STRING"), bt("FLOAT")];
        let r = check_rpc_args(&declared, Some(20), 9, &[CallArg::StarArgs]);
        assert_eq!(r.len(), 3);
        assert!(r
            .iter()
            .all(|x| matches!(x.verdict, ArgVerdict::Unknown(_))));
        // **kwargs same.
        let r = check_rpc_args(&declared, None, 9, &[CallArg::KwArgs]);
        assert!(r
            .iter()
            .all(|x| matches!(x.verdict, ArgVerdict::Unknown(_))));
    }

    #[test]
    fn opaque_expression_is_unknown() {
        let r = check_rpc_args(
            &[bt("INT32")],
            None,
            7,
            &[CallArg::Opaque {
                reason: "调用结果".into(),
            }],
        );
        assert!(matches!(r[0].verdict, ArgVerdict::Unknown(_)));
    }

    #[test]
    fn arity_extra_and_missing_positions() {
        // Over-passing: beyond declared position → mismatch.
        let r = check_rpc_args(
            &[bt("INT32")],
            Some(10),
            7,
            &[
                CallArg::Literal(LiteralValue::Int(1)),
                CallArg::Literal(LiteralValue::Int(2)),
            ],
        );
        assert_eq!(r.len(), 2);
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        assert_eq!(r[1].verdict, ArgVerdict::DefiniteMismatch);
        assert_eq!(r[1].expected, "无此声明位");
        // Under-passing: declared position not given → mismatch.
        let r = check_rpc_args(
            &[bt("INT32"), bt("STRING")],
            Some(10),
            7,
            &[CallArg::Literal(LiteralValue::Int(1))],
        );
        assert_eq!(r.len(), 2);
        assert_eq!(r[1].verdict, ArgVerdict::DefiniteMismatch);
        assert_eq!(r[1].actual, "未传(缺位)");
    }

    #[test]
    fn python_type_accepts_anything() {
        // PYTHON: accepted if picklable (:1177).
        let r = check_rpc_args(
            &[bt("PYTHON")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Dict)],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
    }

    #[test]
    fn container_declaration_shape_level() {
        // ARRAY/FIXED_DICT declaration: position level checks container shape; element/field depth belongs to
        // the types facet existing diagnostic family (CELL-08/09/10), not in this batch.
        let arr = SemType::Array(Box::new(bt("INT32")));
        let r = check_rpc_args(&[arr], None, 7, &[CallArg::Literal(LiteralValue::List)]);
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        let fd = SemType::FixedDict {
            name: Some("D".into()),
            fields: Vec::new(),
        };
        let r = check_rpc_args(
            std::slice::from_ref(&fd),
            None,
            7,
            &[CallArg::Literal(LiteralValue::Dict)],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        // list → FIXED_DICT mismatch.
        let r = check_rpc_args(
            std::slice::from_ref(&fd),
            None,
            7,
            &[CallArg::Literal(LiteralValue::List)],
        );
        assert_eq!(r[0].verdict, ArgVerdict::DefiniteMismatch);
    }

    #[test]
    fn unknown_declaration_and_alias_recurse() {
        // Unknown declaration → keeps unknown, no judgment.
        let r = check_rpc_args(
            &[SemType::Unknown("未注册类型".into())],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Int(1))],
        );
        assert!(matches!(r[0].verdict, ArgVerdict::Unknown(_)));
        // Alias passes through.
        let alias = SemType::Alias("HP".into(), Box::new(bt("INT32")));
        let r = check_rpc_args(&[alias], None, 7, &[CallArg::Literal(LiteralValue::Int(5))]);
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
    }

    #[test]
    fn range_bounds_checked_when_parseable() {
        // Explicit Range: compare only when value bound parseable (base compatible + out-of-bound mismatch).
        let ranged = SemType::Range {
            base: Box::new(bt("INT32")),
            min: Some("1".into()),
            max: Some("100".into()),
        };
        let r = check_rpc_args(
            &[ranged],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Int(150))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::DefiniteMismatch);
        let ranged_ok = SemType::Range {
            base: Box::new(bt("INT32")),
            min: Some("1".into()),
            max: Some("100".into()),
        };
        let r = check_rpc_args(
            &[ranged_ok],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Int(50))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
    }

    // ---- deep-review-2: def `<Arg>` text → SemType conversion bridge ----

    fn push_node(g: &mut kode_types::TypeGraph, node: kode_types::TypeNode) {
        let name = node.name().to_string();
        let id = kode_types::TypeId(g.nodes.len() as u32);
        g.nodes.push(node);
        g.by_name.insert(name, id);
    }

    #[test]
    fn bridge_builtin_direct_without_graph() {
        assert_eq!(arg_text_to_sem_type("UINT32", None), bt("UINT32"));
        assert_eq!(arg_text_to_sem_type("VECTOR3", None), bt("VECTOR3"));
        assert_eq!(arg_text_to_sem_type("ENTITYCALL", None), bt("ENTITYCALL"));
    }

    #[test]
    fn bridge_trims_surrounding_whitespace() {
        // fixtures evidence: Arg text may carry whitespace.
        assert_eq!(arg_text_to_sem_type("  VECTOR3  ", None), bt("VECTOR3"));
        assert_eq!(arg_text_to_sem_type("\tUINT8\n", None), bt("UINT8"));
    }

    #[test]
    fn bridge_explicit_python_is_legal() {
        // Only explicit <Arg>PYTHON</Arg> is PYTHON (accepts all picklable, engine :1177).
        assert_eq!(arg_text_to_sem_type("PYTHON", None), bt("PYTHON"));
    }

    #[test]
    fn bridge_unknown_text_never_defaults_to_python() {
        // Deep-review red line: unrecognized text never defaults to Builtin("PYTHON")
        // (PYTHON=accepts all, defaulting to it=swallows all mismatch).
        let t = arg_text_to_sem_type("ENTITY_ID", None);
        assert!(
            !matches!(&t, SemType::Builtin(n) if n == "PYTHON"),
            "未识别不得默认 PYTHON"
        );
        match &t {
            SemType::Unknown(r) => {
                assert!(r.contains("unresolved:ENTITY_ID"), "未知带原文: {r}");
                assert!(r.contains("type-graph-missing"));
            }
            other => panic!("expected Unknown, got {other:?}"),
        }
    }

    #[test]
    fn bridge_empty_text_is_unknown() {
        assert!(
            matches!(arg_text_to_sem_type("", None), SemType::Unknown(ref r) if r.contains("empty-arg-text"))
        );
        assert!(matches!(
            arg_text_to_sem_type("   ", None),
            SemType::Unknown(_)
        ));
    }

    #[test]
    fn bridge_alias_via_graph() {
        let mut g = kode_types::TypeGraph::new();
        let mk = |name: &str, tgt: &str| kode_parser::model::AliasDecl {
            name: name.into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 1,
            alias_type: tgt.into(),
        };
        g.add_alias(&kode_parser::model::AliasFile {
            aliases: vec![mk("ENTITY_ID", "UINT32")],
            ..Default::default()
        });
        assert_eq!(
            arg_text_to_sem_type("ENTITY_ID", Some(&g)),
            SemType::Alias("ENTITY_ID".into(), Box::new(bt("UINT32")))
        );
    }

    #[test]
    fn bridge_array_and_fixed_dict_via_graph() {
        use kode_parser::model::TypeKind;
        let mut g = kode_types::TypeGraph::new();
        let td = |name: &str, kind: TypeKind, element: Option<&str>, fields: Vec<&str>| {
            kode_parser::model::TypeDecl {
                name: name.into(),
                name_span: kode_parser::Span::new(0, 0),
                line: 1,
                kind,
                directive: None,
                implemented_by_symbol: None,
                field_refs: fields.into_iter().map(|s| s.into()).collect(),
                fields: Vec::new(),
                element_ref: element.map(|s| s.into()),
            }
        };
        g.add_types(&kode_parser::model::TypesFile {
            types: vec![
                td("Ints", TypeKind::Array, Some("UINT32"), vec![]),
                td("Pos", TypeKind::FixedDict, None, vec!["x", "y"]),
            ],
            ..Default::default()
        });
        assert_eq!(
            arg_text_to_sem_type("Ints", Some(&g)),
            SemType::Array(Box::new(bt("UINT32"))),
            "ARRAY 节点递归出元素"
        );
        match arg_text_to_sem_type("Pos", Some(&g)) {
            SemType::FixedDict { fields, .. } => {
                assert_eq!(
                    fields.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(),
                    ["x", "y"]
                );
            }
            other => panic!("expected FixedDict, got {other:?}"),
        }
    }

    #[test]
    fn bridge_user_type_via_graph_is_entity() {
        let mut g = kode_types::TypeGraph::new();
        push_node(
            &mut g,
            kode_types::TypeNode::UserType {
                name: "Avatar".into(),
            },
        );
        assert_eq!(
            arg_text_to_sem_type("Avatar", Some(&g)),
            SemType::Entity("Avatar".into())
        );
    }

    #[test]
    fn bridge_missing_name_with_graph_is_unknown() {
        let g = kode_types::TypeGraph::new();
        match arg_text_to_sem_type("Ghost", Some(&g)) {
            SemType::Unknown(r) => assert!(r.contains("unresolved:Ghost"), "{r}"),
            other => panic!("expected Unknown, got {other:?}"),
        }
    }

    #[test]
    fn bridge_feeds_check_rpc_args_end_to_end() {
        // Real chain: declaration position = bridge product. Recognized position checked as usual (int→FLOAT engine truth
        // mismatch); unknown declaration position verdict Unknown — never Compatible due to defaulting PYTHON.
        let declared = vec![
            arg_text_to_sem_type("UINT32", None),
            arg_text_to_sem_type("FLOAT", None),
            arg_text_to_sem_type("ENTITY_ID", None), // no graph unrecognized
        ];
        let r = check_rpc_args(
            &declared,
            Some(3),
            40,
            &[
                CallArg::Literal(LiteralValue::Int(5)),
                CallArg::Literal(LiteralValue::Int(5)),
                CallArg::Literal(LiteralValue::Int(5)),
            ],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        assert_eq!(r[1].verdict, ArgVerdict::DefiniteMismatch);
        assert!(
            matches!(r[2].verdict, ArgVerdict::Unknown(_)),
            "未知声明位保留未知,不吞 mismatch"
        );
    }

    #[test]
    fn variable_derived_python_and_vector_shapes() {
        // PYTHON inferred variable → Any shape (actual_is_any → compatible with any declaration).
        let r = check_rpc_args(
            &[bt("STRING")],
            None,
            7,
            &[CallArg::Variable {
                name: "p".into(),
                derived: Some(bt("PYTHON")),
            }],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        // VECTOR3 inferred variable → One(Vector), same shape as VECTOR3 declaration.
        let r = check_rpc_args(
            &[bt("VECTOR3")],
            None,
            7,
            &[CallArg::Variable {
                name: "v".into(),
                derived: Some(bt("VECTOR3")),
            }],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        // PYTHON declaration + int literal: any_flag passes; int_bounds(PYTHON)=None
        // no precise check (not an integer family name).
        let r = check_rpc_args(
            &[bt("PYTHON")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Int(5))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
    }

    #[test]
    fn py_set_entitycall_and_unregistered_builtin() {
        // PY_SET declaration + set literal: builtin_shape/literal shape/evidence text three facets.
        let r = check_rpc_args(
            &[bt("PY_SET")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Set)],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        assert_eq!(r[0].actual, "set 字面量");
        // ENTITYCALL declaration + int literal: EntityRef shape mismatch (int is not None).
        let r = check_rpc_args(
            &[bt("ENTITYCALL")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Int(1))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::DefiniteMismatch);
        // Unregistered builtin name declaration: shape unrecognized → keeps unknown, never guess.
        let r = check_rpc_args(
            &[bt("NOSUCH")],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Int(1))],
        );
        assert!(matches!(r[0].verdict, ArgVerdict::Unknown(_)));
    }

    #[test]
    fn nullable_declaration_and_union_unrecognized_branch() {
        // Nullable declaration passes through to inner shape: int literal compatible.
        let r = check_rpc_args(
            &[SemType::Nullable(Box::new(bt("INT32")))],
            None,
            7,
            &[CallArg::Literal(LiteralValue::Int(5))],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        // Union declaration with unrecognized branch, literal matches no known branch → union unknown.
        let d = SemType::Union(vec![bt("INT32"), SemType::Unknown("x".into())]);
        let r = check_rpc_args(&[d], None, 7, &[CallArg::Literal(LiteralValue::Float(1.5))]);
        assert!(matches!(r[0].verdict, ArgVerdict::Unknown(_)));
        // Pure known union + int literal: int_bounds(Union)=None (not Builtin/
        // Alias/Range) no precise check, compatible.
        let d = SemType::Union(vec![bt("INT32"), bt("STRING")]);
        let r = check_rpc_args(&[d], None, 7, &[CallArg::Literal(LiteralValue::Int(5))]);
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
    }

    #[test]
    fn variable_derived_unknown_shape_is_unknown() {
        // Inferred type shape unrecognized (expected empty) → variable facet unknown.
        let r = check_rpc_args(
            &[bt("INT32")],
            None,
            7,
            &[CallArg::Variable {
                name: "u".into(),
                derived: Some(SemType::Unknown("ghost".into())),
            }],
        );
        assert!(matches!(r[0].verdict, ArgVerdict::Unknown(_)));
    }

    #[test]
    fn none_literal_alias_union_and_container_reject() {
        // None + Alias pass through: ENTITYCALL alias accepts.
        let alias = SemType::Alias("Call".into(), Box::new(bt("ENTITYCALL")));
        let r = check_rpc_args(
            &[alias],
            None,
            7,
            &[CallArg::Literal(LiteralValue::NoneLiteral)],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        // None + union: any branch accepts means accepts.
        let u = SemType::Union(vec![bt("INT32"), SemType::Entity("Avatar".into())]);
        let r = check_rpc_args(
            &[u],
            None,
            7,
            &[CallArg::Literal(LiteralValue::NoneLiteral)],
        );
        assert_eq!(r[0].verdict, ArgVerdict::Compatible);
        // None + ARRAY container: reject (none_accepts fallback facet).
        let arr = SemType::Array(Box::new(bt("INT32")));
        let r = check_rpc_args(
            &[arr],
            None,
            7,
            &[CallArg::Literal(LiteralValue::NoneLiteral)],
        );
        assert_eq!(r[0].verdict, ArgVerdict::DefiniteMismatch);
    }

    #[test]
    fn helper_defensive_arms_direct_calls() {
        // single_shape direct call: Alias/Nullable/Entity/Union/Unknown arms are pre-blocked in the sole
        // caller collect_declared_shapes, only direct call can reach.
        let alias = SemType::Alias("HP".into(), Box::new(bt("INT32")));
        assert_eq!(single_shape(&alias), Some(PyShape::Int));
        let nullable = SemType::Nullable(Box::new(bt("STRING")));
        assert_eq!(single_shape(&nullable), Some(PyShape::Str));
        assert_eq!(
            single_shape(&SemType::Entity("Avatar".into())),
            Some(PyShape::EntityRef)
        );
        assert_eq!(single_shape(&SemType::Union(vec![bt("INT32")])), None);
        assert_eq!(single_shape(&SemType::Unknown("x".into())), None);
        // literal_shape direct call: NoneLiteral is special-cased and returned before check_one, never
        // enters literal_shape — direct call pins the EntityRef mapping truth (one of three shapes).
        assert_eq!(
            literal_shape(&LiteralValue::NoneLiteral),
            PyShape::EntityRef
        );
        // describe_arg direct call: *args/**kwargs are fully pre-blocked by check_rpc_args's front gate,
        // describe never receives them — direct call pins the evidence text.
        assert_eq!(describe_arg(&CallArg::StarArgs), "*args");
        assert_eq!(describe_arg(&CallArg::KwArgs), "**kwargs");
        // check_one direct call: same front gate, check_one never receives StarArgs — direct call
        // pins the defensive arm "keeps unknown" truth.
        assert!(matches!(
            check_one(&bt("INT32"), &CallArg::StarArgs),
            ArgVerdict::Unknown(_)
        ));
        assert!(matches!(
            check_one(&bt("INT32"), &CallArg::KwArgs),
            ArgVerdict::Unknown(_)
        ));
    }
}
