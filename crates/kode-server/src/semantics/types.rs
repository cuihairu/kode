//! BAS-04 structural type expressions.
//!
//! [`SemType`] is the semantics layer's type expression: scalar (builtin)/range (scalar value bounds)/alias/
//! array/fixed dict/component/entity reference/nullable/union/unknown. Field names, declaration order, source position
//! are kept in [`FieldDef`]; missing positions (the type graph does not carry them) are honestly marked `None`, never faked.
//!
//! Converted from [`kode_types::TypeGraph`](kode_types::TypeGraph): alias chains resolve bounded
//! (cycles/missing terminals -> Unknown{reason}), array/fixed-dict shapes preserved, unknown references degrade to
//! Unknown without borrowing an "any" type to mask absence (the same honesty discipline as kode-types SEM-013).
//!
//! **Production boundary**: the type graph carries only Alias/Array/FixedDict/UserType nodes, so
//! `from_type_graph` only produces Builtin/Alias/Array/FixedDict/Entity/Unknown;
//! Range/Component/Nullable/Union are the expression-language face (pinned by construction + display tests); their production points
//! await later batches (range resolution/component slots/derivation confluence) to wire in.

use kode_types::TypeGraph;

/// Source position (0-based line/column; None = the source carried no position).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    pub line: usize,
    pub col: usize,
}

impl Span {
    pub fn new(line: usize, col: usize) -> Self {
        Self { line, col }
    }
}

/// Fixed-dict fields (field name/declaration order/position preserved).
#[derive(Debug, Clone, PartialEq)]
pub struct FieldDef {
    pub name: String,
    pub span: Option<Span>,
    pub ty: SemType,
}

impl FieldDef {
    pub fn new(name: impl Into<String>, span: Option<Span>, ty: SemType) -> Self {
        Self {
            name: name.into(),
            span,
            ty,
        }
    }
}

/// A structural type expression.
#[derive(Debug, Clone, PartialEq)]
pub enum SemType {
    /// A builtin scalar/container name (INT32/FLOAT/VECTOR3/STRING/...; no container expansion).
    Builtin(String),
    /// A scalar value range (`<Range>` and the like; min/max kept verbatim, units interpreted by the referrer).
    Range {
        base: Box<SemType>,
        min: Option<String>,
        max: Option<String>,
    },
    /// An alias (name + resolved target; cycle/missing terminal -> Unknown with reason).
    Alias(String, Box<SemType>),
    /// An array element.
    Array(Box<SemType>),
    /// A fixed dict (field order preserved; name = the type name, None when unnamed (an anonymous dict)).
    FixedDict {
        name: Option<String>,
        fields: Vec<FieldDef>,
    },
    /// An entity reference (by name; identity binding is done by the snapshot via SemId).
    Entity(String),
    /// A component type reference (resolved via ComponentOf edges; a bare name unresolvable in the type graph -> Unknown).
    Component(String),
    /// Nullable (provable None merged in).
    Nullable(Box<SemType>),
    /// A union (multi-candidate/multi-writer confluence; order preserved).
    Union(Vec<SemType>),
    /// Unknown (with reason; an "any" type never masks absence).
    Unknown(String),
}

impl SemType {
    /// Human-readable (diagnostics/evidence; not an identity key).
    pub fn display(&self) -> String {
        match self {
            SemType::Builtin(n) => n.clone(),
            SemType::Range { base, min, max } => {
                let b = base.display();
                match (min, max) {
                    (Some(mn), Some(mx)) => format!("{b}[{mn}..{mx}]"),
                    (Some(mn), None) => format!("{b}[{mn}..]"),
                    (None, Some(mx)) => format!("{b}[..{mx}]"),
                    (None, None) => b,
                }
            }
            SemType::Alias(n, inner) => format!("{n}={}", inner.display()),
            SemType::Array(e) => format!("ARRAY<{}>", e.display()),
            SemType::FixedDict { name, fields } => {
                let body: Vec<String> = fields
                    .iter()
                    .map(|f| format!("{}:{}", f.name, f.ty.display()))
                    .collect();
                match name {
                    Some(n) => format!("{n}{{{}}}", body.join(",")),
                    None => format!("{{{}}}", body.join(",")),
                }
            }
            SemType::Entity(n) => format!("Entity<{n}>"),
            SemType::Component(n) => format!("Component<{n}>"),
            SemType::Nullable(t) => format!("{}?", t.display()),
            SemType::Union(ts) => format!(
                "Union({})",
                ts.iter().map(|t| t.display()).collect::<Vec<_>>().join("|")
            ),
            SemType::Unknown(r) => format!("Unknown({r})"),
        }
    }

    /// Resolves from the type graph by name (bounded; unknown/cycle -> Unknown with reason).
    pub fn from_type_graph(graph: &TypeGraph, name: &str, max_hops: usize) -> SemType {
        Self::resolve(graph, name, max_hops, 0)
    }

    fn resolve(graph: &TypeGraph, name: &str, max_hops: usize, depth: usize) -> SemType {
        if depth > max_hops {
            return SemType::Unknown(format!("alias-chain-overflow:{name}"));
        }
        if kode_types::is_builtin(name) {
            return SemType::Builtin(name.to_string());
        }
        let Some(&id) = graph.by_name.get(name) else {
            return SemType::Unknown(format!("unresolved:{name}"));
        };
        match &graph.nodes[id.0 as usize] {
            kode_types::TypeNode::Alias { target, .. } => {
                let inner = Self::resolve(graph, target, max_hops, depth + 1);
                // The cycle makes the whole chain untrustworthy: the over-limit Unknown no longer wraps per-level Aliases, passes through at the top level.
                if let SemType::Unknown(ref r) = inner {
                    if r.starts_with("alias-chain-overflow") {
                        return inner;
                    }
                }
                SemType::Alias(name.to_string(), Box::new(inner))
            }
            kode_types::TypeNode::Array { element, .. } => {
                let inner = match element.as_deref() {
                    Some(e) if !e.is_empty() => Self::resolve(graph, e, max_hops, depth + 1),
                    _ => SemType::Unknown("array-no-element".into()),
                };
                SemType::Array(Box::new(inner))
            }
            kode_types::TypeNode::FixedDict { field_refs, .. } => {
                let fields = field_refs
                    .iter()
                    .map(|r| {
                        FieldDef::new(
                            r.clone(),
                            None,
                            Self::resolve(graph, r, max_hops, depth + 1),
                        )
                    })
                    .collect();
                SemType::FixedDict {
                    name: Some(name.to_string()),
                    fields,
                }
            }
            // A user-type node = an entity .def reference -> an entity reference.
            kode_types::TypeNode::UserType { .. } => SemType::Entity(name.to_string()),
            // Unknown/Error nodes (the RUST-104-W opt-in shape) = unavailable types:
            // unregistered terminals / rejected at engine load; honest Unknown with reason, never posing as a usable type.
            kode_types::TypeNode::Unknown { .. } => {
                SemType::Unknown(format!("unknown-terminal:{name}"))
            }
            kode_types::TypeNode::Error { .. } => {
                SemType::Unknown(format!("engine-rejected:{name}"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kode_parser::model::{AliasDecl, AliasFile, TypeDecl, TypeKind, TypesFile};

    #[test]
    fn builtin_direct() {
        let g = TypeGraph::new();
        let t = SemType::from_type_graph(&g, "INT32", 4);
        assert_eq!(t, SemType::Builtin("INT32".into()));
    }

    #[test]
    fn unresolved_is_unknown_not_fabricated() {
        let g = TypeGraph::new();
        let t = SemType::from_type_graph(&g, "NoSuchType", 4);
        assert!(
            matches!(t, SemType::Unknown(_)),
            "未知引用必须降级 Unknown 不伪造"
        );
        assert!(t.display().contains("unresolved"));
    }

    /// RUST-104-W: a materialized Unknown/Error node resolved through the bridge is still an honest Unknown with reason,
    /// never posing as any usable type.
    #[test]
    fn unknown_and_error_nodes_resolve_to_reasoned_unknown() {
        let mut g = TypeGraph::new();
        g.materialize_unknown("Ghost").expect("悬挂名可物化");
        g.push_error_node("_Bad", kode_types::TypeErrorReason::ArrayMissingOf)
            .expect("拒收形态可登记");
        let t = SemType::from_type_graph(&g, "Ghost", 4);
        assert!(
            t.display().contains("unknown-terminal:Ghost"),
            "{}",
            t.display()
        );
        let t = SemType::from_type_graph(&g, "_Bad", 4);
        assert!(
            t.display().contains("engine-rejected:_Bad"),
            "{}",
            t.display()
        );
    }

    #[test]
    fn alias_chain_resolves_to_builtin() {
        let mut g = TypeGraph::new();
        let mk = |name: &str, tgt: &str| AliasDecl {
            name: name.into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 1,
            alias_type: tgt.into(),
        };
        g.add_alias(&AliasFile {
            aliases: vec![mk("A", "B"), mk("B", "INT32")],
            ..Default::default()
        });
        let t = SemType::from_type_graph(&g, "A", 4);
        match t {
            SemType::Alias(_, inner) => match *inner {
                SemType::Alias(_, inner2) => assert!(matches!(*inner2, SemType::Builtin(_))),
                other => panic!("expected Alias, got {other:?}"),
            },
            other => panic!("expected Alias, got {other:?}"),
        }
    }

    #[test]
    fn fixed_dict_preserves_field_order_and_names() {
        let mut g = TypeGraph::new();
        let decl = TypeDecl {
            name: "Pos".into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 1,
            kind: TypeKind::FixedDict,
            directive: Some("FIXED_DICT".into()),
            implemented_by_symbol: None,
            field_refs: vec!["x".into(), "y".into(), "z".into()],
            fields: vec![],
            element_ref: None,
        };
        g.add_types(&TypesFile {
            types: vec![decl],
            ..Default::default()
        });
        let t = SemType::from_type_graph(&g, "Pos", 4);
        match t {
            SemType::FixedDict { fields, .. } => {
                assert_eq!(
                    fields.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(),
                    ["x", "y", "z"]
                );
            }
            other => panic!("expected FixedDict, got {other:?}"),
        }
    }

    #[test]
    fn array_shape_preserved() {
        let mut g = TypeGraph::new();
        let decl = TypeDecl {
            name: "Ints".into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 1,
            kind: TypeKind::Array,
            directive: Some("ARRAY".into()),
            implemented_by_symbol: None,
            field_refs: vec![],
            fields: vec![],
            element_ref: Some("UINT32".into()),
        };
        g.add_types(&TypesFile {
            types: vec![decl],
            ..Default::default()
        });
        let t = SemType::from_type_graph(&g, "Ints", 4);
        assert!(
            matches!(t, SemType::Array(e) if matches!(&*e, SemType::Builtin(n) if n == "UINT32"))
        );
    }

    #[test]
    fn nullable_and_union_display() {
        assert_eq!(
            SemType::Nullable(Box::new(SemType::Builtin("INT32".into()))).display(),
            "INT32?"
        );
        let u = SemType::Union(vec![
            SemType::Builtin("INT32".into()),
            SemType::Builtin("STRING".into()),
        ]);
        assert_eq!(u.display(), "Union(INT32|STRING)");
    }

    #[test]
    fn alias_cycle_reports_overflow() {
        let mut g = TypeGraph::new();
        let mk = |name: &str, tgt: &str| AliasDecl {
            name: name.into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 1,
            alias_type: tgt.into(),
        };
        g.add_alias(&AliasFile {
            aliases: vec![mk("A", "B"), mk("B", "A")],
            ..Default::default()
        });
        let t = SemType::from_type_graph(&g, "A", 4);
        assert!(matches!(t, SemType::Unknown(r) if r.contains("alias-chain-overflow")));
    }

    // Range/Component have no production point in the type graph (the graph carries only Alias/Array/FixedDict/
    // UserType nodes); the expression face is pinned by construction + display; the production face awaits wiring in later batches.
    #[test]
    fn range_display_keeps_bounds() {
        let r = SemType::Range {
            base: Box::new(SemType::Builtin("UINT8".into())),
            min: Some("0".into()),
            max: Some("100".into()),
        };
        assert_eq!(r.display(), "UINT8[0..100]");
        assert_eq!(
            SemType::Range {
                base: Box::new(SemType::Builtin("INT32".into())),
                min: None,
                max: Some("5".into())
            }
            .display(),
            "INT32[..5]"
        );
    }

    #[test]
    fn component_and_entity_display() {
        assert_eq!(
            SemType::Component("Weapon".into()).display(),
            "Component<Weapon>"
        );
        assert_eq!(SemType::Entity("Avatar".into()).display(), "Entity<Avatar>");
    }
    #[test]
    fn span_new_and_range_partial_display_faces() {
        // Span::new direct construction (0-based line/column).
        let sp = Span::new(3, 5);
        assert_eq!((sp.line, sp.col), (3, 5));
        // Range's half-open two faces: lower bound only/upper bound only.
        let lower = SemType::Range {
            base: Box::new(SemType::Builtin("INT32".into())),
            min: Some("1".into()),
            max: None,
        };
        assert_eq!(lower.display(), "INT32[1..]");
        let upper = SemType::Range {
            base: Box::new(SemType::Builtin("INT32".into())),
            min: None,
            max: Some("9".into()),
        };
        assert_eq!(upper.display(), "INT32[..9]");
        // Fully open Range: the base name displays directly without bound marks.
        let open = SemType::Range {
            base: Box::new(SemType::Builtin("INT32".into())),
            min: None,
            max: None,
        };
        assert_eq!(open.display(), "INT32");
        // An anonymous FIXED_DICT displays without a name prefix.
        let anon = SemType::FixedDict {
            name: None,
            fields: vec![FieldDef::new("x", None, SemType::Builtin("INT32".into()))],
        };
        assert_eq!(anon.display(), "{x:INT32}");
    }

    #[test]
    fn alias_overflow_propagates_top_level_and_array_without_element() {
        let mut g = TypeGraph::new();
        let mk = |name: &str, tgt: &str| AliasDecl {
            name: name.into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 1,
            alias_type: tgt.into(),
        };
        g.add_alias(&AliasFile {
            aliases: vec![mk("A", "B"), mk("B", "C"), mk("C", "INT32")],
            ..Default::default()
        });
        // max_hops=1: A(0)->B(1)->C(2) over the limit; the overflow Unknown passes through per level without wrapping Alias.
        let t = SemType::from_type_graph(&g, "A", 1);
        assert_eq!(
            t,
            SemType::Unknown("alias-chain-overflow:C".into()),
            "环/超限不可信:顶层直传溢出原因,不逐层包 Alias"
        );
        // Unknowns with non-overflow reasons (e.g. unresolved) still wrap Alias per level (only cycles/over-limit pass through).
        let mut g2 = TypeGraph::new();
        g2.add_alias(&AliasFile {
            aliases: vec![mk("D", "_Missing")],
            ..Default::default()
        });
        let d = SemType::from_type_graph(&g2, "D", 4);
        assert_eq!(
            d.display(),
            "D=Unknown(unresolved:_Missing)",
            "悬挂别名包 Alias 展示,与溢出透传区分"
        );
        // An ARRAY with no element: honestly degrades to array-no-element.
        let decl = TypeDecl {
            name: "Hollow".into(),
            name_span: kode_parser::Span::new(0, 0),
            line: 1,
            kind: TypeKind::Array,
            directive: Some("ARRAY".into()),
            implemented_by_symbol: None,
            field_refs: vec![],
            fields: vec![],
            element_ref: None,
        };
        g.add_types(&TypesFile {
            types: vec![decl],
            ..Default::default()
        });
        let t = SemType::from_type_graph(&g, "Hollow", 4);
        assert!(matches!(
            t,
            SemType::Array(e) if matches!(&*e, SemType::Unknown(r) if r == "array-no-element")
        ));
    }
}
