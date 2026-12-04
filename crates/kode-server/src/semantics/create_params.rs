//! Create API init params dict check (KSEM-CREATE-05).
//!
//! params dict triaged per key; key paths follow engine createNamespace's three-way truth (entity_macro.h
//! :391-508, verified line by line):
//!
//! - **special key "cellData"** (:417-432): value must be dict, merged into entity cellData;
//!   non-dict literal -> definite error face (ERROR "cellData is not a dict");
//! - **def-declared property** (:442-468 HasAttr arm): normal property path, direct setattr;
//!   cell-segment properties go through cellData dict channel (:470-485);
//! - **def-undeclared key** (:486-502): PyObject_SetAttr dynamically creates instance attribute; engine
//!   **does not block** -- `UndeclaredDynamicAttr` is hint-level, not an error (multi-key rule per
//!   source: no error);
//! - **missing-key rule per source**: properties first get default values via `initProperty`
//!   (entity_macro.h:1614-1623 newDefaultVal); missing key in params uses the default,
//!   engine has no required concept -- **does not report missing key**;
//! - **type comparison is static discipline, not engine error prediction**: on create face createNamespace does plain
//!   setattr without checking def type (type discipline lives in sync flow); literal values and field-type families
//!   compatible -> Ok, incompatible -> `Suspicious` (hint-level); dynamic value/unknown type -> Unknown
//!   not judged;
//! - dynamic keys not compared, not guessed; directory not ready -> `IndexMissing`, **never judge "def undeclared"**
//!   (acceptance red line, same discipline as CREATE-02/RPC-09).
//!
//! No directory means no key-path triage; nested cellData inner key face belongs to consumer batch (this batch is shape-level).

use super::types::SemType;

/// params dict entry shape (consumer folds from call-site AST).
#[derive(Debug, Clone, PartialEq)]
pub enum ParamEntry {
    /// Literal key + value shape.
    Named { key: String, value: ValueArg },
    /// Dynamic key (variable/** expansion) -- not compared, not guessed.
    DynamicKey,
}

/// params value shape.
#[derive(Debug, Clone, PartialEq)]
pub enum ValueArg {
    /// Foldable literal (passed in after consumer folding).
    Literal(ParamLiteral),
    /// Dynamic expression -- not compared.
    Dynamic,
}

/// Literal value shape.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParamLiteral {
    Str,
    Int,
    Float,
    Bool,
    None,
    List,
    Dict,
    Set,
    Tuple,
}

/// Field channel (entity_macro.h two paths: HasAttr setattr / cellData dict).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldChannel {
    /// Normal property path (:442-468).
    Property,
    /// cell-segment property, via cellData dict channel (:470-485).
    CellData,
}

/// def field info (consumer supplies from snapshot).
#[derive(Debug, Clone, PartialEq)]
pub struct FieldInfo {
    pub ty: SemType,
    pub channel: FieldChannel,
}

/// params field directory (consumer implements from entity snapshot; library face holds no index).
pub trait ParamFields {
    /// key -> def-declared field; None = def undeclared (only eligible to conclude this when directory is ready).
    fn field_of(&self, key: &str) -> Option<FieldInfo>;
}

/// value type comparison conclusion (static discipline, hint-level; not engine error prediction -- create face does not validate).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValueCheck {
    /// literal value compatible with field-type family (element/nested key face not expanded).
    Ok,
    /// Family incompatible -- hint-level.
    Suspicious { reason: String },
    /// Dynamic value/field type unknown -- not judged.
    Unknown,
}

/// Single-key check conclusion.
#[derive(Debug, Clone, PartialEq)]
pub enum KeyCheck {
    /// def normal property path (:442-468).
    PropertyPath { value: ValueCheck },
    /// cell-segment property via cellData channel (:470-485).
    CellDataPath { value: ValueCheck },
    /// Special key "cellData" (:417-432): value must be dict; `Some(false)` = non-dict
    /// literal, definite error face; `None` = dynamic value not judged.
    CellDataDict { is_dict_literal: Option<bool> },
    /// def undeclared: dynamic attribute, engine does not block (hint-level, not error).
    UndeclaredDynamicAttr,
    /// Directory not ready -- key-path triage cannot conclude; never judge "def undeclared".
    IndexMissing,
}

/// Single-key finding.
#[derive(Debug, Clone, PartialEq)]
pub enum KeyFinding {
    Named {
        key: String,
        check: KeyCheck,
    },
    /// Dynamic key not compared, not guessed.
    Dynamic,
}

/// Missing-key rule (pinned by source): no report. def properties first get default values via initProperty
/// (entity_macro.h:1614-1623); missing key in params uses default; engine has no required concept.
pub const MISSING_KEYS_RULE: &str = "缺键不报:def 属性先经 initProperty 落默认值(newDefaultVal),params 缺键即用默认值,引擎无必填概念";

/// Multi-key rule (pinned by source): no error. For def-undeclared keys createNamespace uses
/// PyObject_SetAttr to dynamically create instance attributes (entity_macro.h:486-502); engine does not block;
/// UndeclaredDynamicAttr is hint-level.
pub const EXTRA_KEYS_RULE: &str =
    "多键不报错:def 未声明键走 PyObject_SetAttr 动态造属性,引擎不拦;UndeclaredDynamicAttr 为提示级";

/// Literal value family.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ValueFamily {
    Numeric,
    Text,
    NoneLike,
    Seq,
    Mapping,
    SetLike,
    TupleLike,
}

fn literal_family(lit: ParamLiteral) -> ValueFamily {
    match lit {
        ParamLiteral::Str => ValueFamily::Text,
        ParamLiteral::Int | ParamLiteral::Float | ParamLiteral::Bool => ValueFamily::Numeric,
        ParamLiteral::None => ValueFamily::NoneLike,
        ParamLiteral::List => ValueFamily::Seq,
        ParamLiteral::Dict => ValueFamily::Mapping,
        ParamLiteral::Set => ValueFamily::SetLike,
        ParamLiteral::Tuple => ValueFamily::TupleLike,
    }
}

/// Engine datatype name -> field family (Builtin name table: INT*/UINT*/FLOAT/DOUBLE/
/// DBID=numeric; STRING/UNICODE=text; VECTOR*=tuple shape; others None=not compared).
fn builtin_family(name: &str) -> Option<ValueFamily> {
    const NUMERIC: &[&str] = &[
        "INT8", "INT16", "INT32", "INT64", "UINT8", "UINT16", "UINT32", "UINT64", "FLOAT",
        "DOUBLE", "DBID",
    ];
    if NUMERIC.contains(&name) {
        Some(ValueFamily::Numeric)
    } else if name == "STRING" || name == "UNICODE" {
        Some(ValueFamily::Text)
    } else if name.starts_with("VECTOR") {
        Some(ValueFamily::TupleLike)
    } else {
        None
    }
}

/// Field SemType -> family (recursive Alias/Range/Nullable; Union/nested structures left to
/// comparator special-casing; Entity/Component/Unknown -> None, not compared).
fn field_family(ty: &SemType) -> Option<ValueFamily> {
    match ty {
        SemType::Builtin(name) => builtin_family(name),
        SemType::Alias(_, inner) | SemType::Nullable(inner) => field_family(inner),
        SemType::Range { base, .. } => field_family(base),
        SemType::Array(_) => Some(ValueFamily::Seq),
        SemType::FixedDict { .. } => Some(ValueFamily::Mapping),
        _ => None,
    }
}

/// Single-value parity check (elements/nested key surfaces not expanded — shape-level).
fn check_value(value: &ValueArg, field: &FieldInfo) -> ValueCheck {
    let ValueArg::Literal(lit) = value else {
        return ValueCheck::Unknown;
    };
    check_literal(*lit, &field.ty)
}

fn check_literal(lit: ParamLiteral, ty: &SemType) -> ValueCheck {
    // Ok if any Union member is compatible; Suspicious only when all are incompatible.
    if let SemType::Union(items) = ty {
        for member in items {
            if check_literal(lit, member) == ValueCheck::Ok {
                return ValueCheck::Ok;
            }
        }
        return ValueCheck::Suspicious {
            reason: "字面量与联合所有成员均不相容".to_string(),
        };
    }
    // Nullable accepts None (RPC-01 ground truth: nullable channel).
    if let SemType::Nullable(inner) = ty {
        if lit == ParamLiteral::None {
            return ValueCheck::Ok;
        }
        return check_literal(lit, inner);
    }
    let Some(field_f) = field_family(ty) else {
        // ENTITYCALL accepts None (RPC-01: ENTITYCALL values accept EntityCall/None/Entity).
        if lit == ParamLiteral::None && matches!(ty, SemType::Builtin(n) if n == "ENTITYCALL") {
            return ValueCheck::Ok;
        }
        return ValueCheck::Unknown;
    };
    let value_f = literal_family(lit);
    let ok = match (value_f, field_f) {
        (ValueFamily::Numeric, ValueFamily::Numeric) => true, // bool is an int subclass; numeric values are mutually recognized
        (ValueFamily::Text, ValueFamily::Text) => true,
        (ValueFamily::Seq, ValueFamily::Seq) => true, // shape-level, elements not expanded
        (ValueFamily::TupleLike, ValueFamily::TupleLike) => true, // VECTOR passed as tuple
        (ValueFamily::Mapping, ValueFamily::Mapping) => true, // FIXED_DICT nested key surface not expanded
        _ => false,
    };
    if ok {
        ValueCheck::Ok
    } else {
        ValueCheck::Suspicious {
            reason: format!(
                "值家族 {value_f:?} 与字段型家族 {field_f:?} 不相容(静态纪律提示;创建面引擎不校验)"
            ),
        }
    }
}

/// Check the params dict key by key; `fields = None` means the catalog is not ready (key-path triage cannot go down).
pub fn check_params(entries: &[ParamEntry], fields: Option<&dyn ParamFields>) -> Vec<KeyFinding> {
    entries
        .iter()
        .map(|entry| match entry {
            ParamEntry::DynamicKey => KeyFinding::Dynamic,
            ParamEntry::Named { key, value } => {
                // Special key "cellData": structured channel, does not depend on the catalog (:417-432).
                if key == "cellData" {
                    let is_dict_literal = match value {
                        ValueArg::Literal(ParamLiteral::Dict) => Some(true),
                        ValueArg::Literal(l) => Some(matches!(l, ParamLiteral::Dict)),
                        ValueArg::Dynamic => None,
                    };
                    return KeyFinding::Named {
                        key: key.clone(),
                        check: KeyCheck::CellDataDict { is_dict_literal },
                    };
                }
                let Some(catalog) = fields else {
                    return KeyFinding::Named {
                        key: key.clone(),
                        check: KeyCheck::IndexMissing,
                    };
                };
                let check = match catalog.field_of(key) {
                    None => KeyCheck::UndeclaredDynamicAttr,
                    Some(info) => {
                        let value_check = check_value(value, &info);
                        match info.channel {
                            FieldChannel::Property => KeyCheck::PropertyPath { value: value_check },
                            FieldChannel::CellData => KeyCheck::CellDataPath { value: value_check },
                        }
                    }
                };
                KeyFinding::Named {
                    key: key.clone(),
                    check,
                }
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Catalog {
        fields: Vec<(String, FieldInfo)>,
    }

    impl ParamFields for Catalog {
        fn field_of(&self, key: &str) -> Option<FieldInfo> {
            self.fields
                .iter()
                .find(|(n, _)| n == key)
                .map(|(_, f)| f.clone())
        }
    }

    fn catalog() -> Catalog {
        Catalog {
            fields: vec![
                (
                    "level".to_string(),
                    FieldInfo {
                        ty: SemType::Builtin("INT32".into()),
                        channel: FieldChannel::Property,
                    },
                ),
                (
                    "name".to_string(),
                    FieldInfo {
                        ty: SemType::Builtin("STRING".into()),
                        channel: FieldChannel::Property,
                    },
                ),
                (
                    "hp".to_string(),
                    FieldInfo {
                        ty: SemType::Nullable(Box::new(SemType::Builtin("UINT32".into()))),
                        channel: FieldChannel::Property,
                    },
                ),
                (
                    "movSpeed".to_string(),
                    FieldInfo {
                        ty: SemType::Builtin("FLOAT".into()),
                        channel: FieldChannel::CellData,
                    },
                ),
                (
                    "position".to_string(),
                    FieldInfo {
                        ty: SemType::Builtin("VECTOR3".into()),
                        channel: FieldChannel::CellData,
                    },
                ),
                (
                    "equipment".to_string(),
                    FieldInfo {
                        ty: SemType::Array(Box::new(SemType::Builtin("INT32".into()))),
                        channel: FieldChannel::Property,
                    },
                ),
                (
                    "tags".to_string(),
                    FieldInfo {
                        ty: SemType::FixedDict {
                            name: None,
                            fields: vec![],
                        },
                        channel: FieldChannel::Property,
                    },
                ),
                (
                    "mailbox".to_string(),
                    FieldInfo {
                        ty: SemType::Builtin("ENTITYCALL".into()),
                        channel: FieldChannel::Property,
                    },
                ),
                (
                    "mode".to_string(),
                    FieldInfo {
                        ty: SemType::Union(vec![
                            SemType::Builtin("STRING".into()),
                            SemType::Builtin("INT32".into()),
                        ]),
                        channel: FieldChannel::Property,
                    },
                ),
            ],
        }
    }

    fn named(key: &str, lit: ParamLiteral) -> ParamEntry {
        ParamEntry::Named {
            key: key.to_string(),
            value: ValueArg::Literal(lit),
        }
    }

    #[test]
    fn declared_property_compatible_literal_is_ok() {
        let findings = check_params(&[named("level", ParamLiteral::Int)], Some(&catalog()));
        assert_eq!(
            findings,
            vec![KeyFinding::Named {
                key: "level".to_string(),
                check: KeyCheck::PropertyPath {
                    value: ValueCheck::Ok
                },
            }]
        );
    }

    #[test]
    fn declared_property_incompatible_literal_is_suspicious_not_engine_error() {
        // Static discipline, hint level: on the create face the engine setattr as-is, no type check.
        let findings = check_params(&[named("level", ParamLiteral::Str)], Some(&catalog()));
        match &findings[0] {
            KeyFinding::Named {
                check:
                    KeyCheck::PropertyPath {
                        value: ValueCheck::Suspicious { .. },
                    },
                ..
            } => {}
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn numeric_cross_family_int_vs_float_is_ok() {
        let findings = check_params(&[named("movSpeed", ParamLiteral::Int)], Some(&catalog()));
        match &findings[0] {
            KeyFinding::Named {
                check:
                    KeyCheck::CellDataPath {
                        value: ValueCheck::Ok,
                    },
                ..
            } => {}
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn cell_data_channel_routes_via_cell_data_path() {
        let findings = check_params(&[named("movSpeed", ParamLiteral::Float)], Some(&catalog()));
        assert!(matches!(
            &findings[0],
            KeyFinding::Named {
                check: KeyCheck::CellDataPath {
                    value: ValueCheck::Ok
                },
                ..
            }
        ));
    }

    #[test]
    fn cell_data_special_key_with_dict_is_structural_ok() {
        let findings = check_params(&[named("cellData", ParamLiteral::Dict)], Some(&catalog()));
        assert_eq!(
            findings,
            vec![KeyFinding::Named {
                key: "cellData".to_string(),
                check: KeyCheck::CellDataDict {
                    is_dict_literal: Some(true)
                },
            }]
        );
    }

    #[test]
    fn cell_data_special_key_non_dict_is_definite_error_face() {
        // non-dict literal → engine ERROR "cellData is not a dict" (entity_macro.h:426-428).
        let findings = check_params(&[named("cellData", ParamLiteral::List)], Some(&catalog()));
        assert_eq!(
            findings,
            vec![KeyFinding::Named {
                key: "cellData".to_string(),
                check: KeyCheck::CellDataDict {
                    is_dict_literal: Some(false)
                },
            }]
        );
    }

    #[test]
    fn cell_data_special_key_dynamic_value_not_judged() {
        let findings = check_params(
            &[ParamEntry::Named {
                key: "cellData".to_string(),
                value: ValueArg::Dynamic,
            }],
            Some(&catalog()),
        );
        assert_eq!(
            findings,
            vec![KeyFinding::Named {
                key: "cellData".to_string(),
                check: KeyCheck::CellDataDict {
                    is_dict_literal: None
                },
            }]
        );
    }

    #[test]
    fn undeclared_key_is_advisory_not_error() {
        // multi-key rule settled from source: dynamic setattr is not blocked, hint level.
        let findings = check_params(&[named("customField", ParamLiteral::Int)], Some(&catalog()));
        assert_eq!(
            findings,
            vec![KeyFinding::Named {
                key: "customField".to_string(),
                check: KeyCheck::UndeclaredDynamicAttr,
            }]
        );
    }

    #[test]
    fn missing_catalog_never_reports_undeclared() {
        // acceptance red line: never judge "def not declared" while the catalog is not ready.
        let findings = check_params(
            &[
                named("customField", ParamLiteral::Int),
                named("level", ParamLiteral::Int),
            ],
            None,
        );
        for f in &findings {
            assert!(
                matches!(
                    f,
                    KeyFinding::Named {
                        check: KeyCheck::IndexMissing,
                        ..
                    }
                ),
                "{f:?}"
            );
        }
    }

    #[test]
    fn dynamic_key_and_value_not_judged() {
        let findings = check_params(
            &[
                ParamEntry::DynamicKey,
                ParamEntry::Named {
                    key: "level".to_string(),
                    value: ValueArg::Dynamic,
                },
            ],
            Some(&catalog()),
        );
        assert!(matches!(findings[0], KeyFinding::Dynamic));
        assert!(matches!(
            &findings[1],
            KeyFinding::Named {
                check: KeyCheck::PropertyPath {
                    value: ValueCheck::Unknown
                },
                ..
            }
        ));
    }

    #[test]
    fn nullable_and_union_and_entitycall_null_acceptance() {
        // Nullable accepts None.
        let f = check_params(&[named("hp", ParamLiteral::None)], Some(&catalog()));
        assert!(matches!(
            &f[0],
            KeyFinding::Named {
                check: KeyCheck::PropertyPath {
                    value: ValueCheck::Ok
                },
                ..
            }
        ));
        // None against scalar → Suspicious.
        let f = check_params(&[named("level", ParamLiteral::None)], Some(&catalog()));
        assert!(matches!(
            &f[0],
            KeyFinding::Named {
                check: KeyCheck::PropertyPath {
                    value: ValueCheck::Suspicious { .. }
                },
                ..
            }
        ));
        // ENTITYCALL accepts None (RPC-01 ground truth).
        let f = check_params(&[named("mailbox", ParamLiteral::None)], Some(&catalog()));
        assert!(matches!(
            &f[0],
            KeyFinding::Named {
                check: KeyCheck::PropertyPath {
                    value: ValueCheck::Ok
                },
                ..
            }
        ));
        // Ok if any Union member is compatible.
        let f = check_params(&[named("mode", ParamLiteral::Int)], Some(&catalog()));
        assert!(matches!(
            &f[0],
            KeyFinding::Named {
                check: KeyCheck::PropertyPath {
                    value: ValueCheck::Ok
                },
                ..
            }
        ));
    }

    #[test]
    fn shape_level_containers() {
        // List vs Array shape-level Ok (elements not expanded).
        let f = check_params(&[named("equipment", ParamLiteral::List)], Some(&catalog()));
        assert!(matches!(
            &f[0],
            KeyFinding::Named {
                check: KeyCheck::PropertyPath {
                    value: ValueCheck::Ok
                },
                ..
            }
        ));
        // Tuple vs VECTOR3 Ok (engine VECTOR passed as tuple).
        let f = check_params(&[named("position", ParamLiteral::Tuple)], Some(&catalog()));
        assert!(matches!(
            &f[0],
            KeyFinding::Named {
                check: KeyCheck::CellDataPath {
                    value: ValueCheck::Ok
                },
                ..
            }
        ));
        // Dict vs FIXED_DICT shape-level Ok (nested key surface not expanded).
        let f = check_params(&[named("tags", ParamLiteral::Dict)], Some(&catalog()));
        assert!(matches!(
            &f[0],
            KeyFinding::Named {
                check: KeyCheck::PropertyPath {
                    value: ValueCheck::Ok
                },
                ..
            }
        ));
        // Set has no engine datatype → Suspicious.
        let f = check_params(&[named("level", ParamLiteral::Set)], Some(&catalog()));
        assert!(matches!(
            &f[0],
            KeyFinding::Named {
                check: KeyCheck::PropertyPath {
                    value: ValueCheck::Suspicious { .. }
                },
                ..
            }
        ));
    }

    #[test]
    fn rules_are_pinned() {
        // missing-key/extra-key rules pinned from source, constants non-empty (consumer message anchor).
        assert!(!MISSING_KEYS_RULE.is_empty());
        assert!(!EXTRA_KEYS_RULE.is_empty());
        assert!(MISSING_KEYS_RULE.contains("默认值"));
        assert!(EXTRA_KEYS_RULE.contains("不报错"));
    }
    #[test]
    fn check_literal_direct_family_faces() {
        // Alias recurses to its family.
        let alias = SemType::Alias("Level".into(), Box::new(SemType::Builtin("INT32".into())));
        assert!(matches!(
            check_literal(ParamLiteral::Int, &alias),
            ValueCheck::Ok
        ));
        // Range takes the base family.
        let range = SemType::Range {
            base: Box::new(SemType::Builtin("INT32".into())),
            min: None,
            max: None,
        };
        assert!(matches!(
            check_literal(ParamLiteral::Int, &range),
            ValueCheck::Ok
        ));
        // Nullable: non-None goes into the inner recursion, None is directly Ok (RPC-01 nullable channel).
        let nullable = SemType::Nullable(Box::new(SemType::Builtin("UINT32".into())));
        assert!(matches!(
            check_literal(ParamLiteral::Int, &nullable),
            ValueCheck::Ok
        ));
        assert!(matches!(
            check_literal(ParamLiteral::None, &nullable),
            ValueCheck::Ok
        ));
        // Union: Ok if a single member is compatible, all incompatible → Suspicious.
        let union = SemType::Union(vec![
            SemType::Builtin("STRING".into()),
            SemType::Builtin("VECTOR3".into()),
        ]);
        assert!(matches!(
            check_literal(ParamLiteral::Int, &union),
            ValueCheck::Suspicious { .. }
        ));
        assert!(matches!(
            check_literal(ParamLiteral::Str, &union),
            ValueCheck::Ok
        ));
        // Entity has no family → Unknown (not judged).
        assert!(matches!(
            check_literal(ParamLiteral::Int, &SemType::Entity("Avatar".into())),
            ValueCheck::Unknown
        ));
        // Text x Text compatible.
        assert!(matches!(
            check_literal(ParamLiteral::Str, &SemType::Builtin("STRING".into())),
            ValueCheck::Ok
        ));
    }
}
