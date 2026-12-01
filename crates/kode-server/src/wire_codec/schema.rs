// ---------------------------------------------------------------------------
// Schema(types.xml/alias.xml 结构重解析 → 名→布局)
// ---------------------------------------------------------------------------

use std::collections::{BTreeMap, BTreeSet};

use kode_parser::xml::parse as parse_xml;

use super::errors::WireError;
use super::types::WireField;
use super::types::WireLayout;

/// Type resolution recursion cap (same value as kode-kbengine-schema
/// `wire::MAX_TYPE_DEPTH`). An alias chain or ARRAY/FIXED_DICT nesting deeper
/// than this stops descending with [`WireError::TypeTooDeep`] instead of
/// growing the stack: the cycle guard only catches same-name re-entry, so a
/// chain of N distinct aliases recursed N deep (100k aliases aborted the
/// process before the cap).
pub const MAX_TYPE_DEPTH: usize = 64;

/// Total number of layout nodes one `resolve` may materialize. A FIXED_DICT
/// whose fields reference the next type twice expands to 2^depth nodes; past
/// the budget the resolution fails with [`WireError::ExpansionTooLarge`]
/// instead of exhausting time and memory. Real projects resolve in the low
/// hundreds of nodes.
pub const MAX_EXPANDED_NODES: usize = 100_000;

// ---------------------------------------------------------------------------
// Schema(types.xml/alias.xml 结构重解析 → 名→布局)
// ---------------------------------------------------------------------------

/// 结构重解析得到的类型表达式(保留字段名/声明序,环在 resolve 检测)。
#[derive(Debug, Clone, PartialEq)]
enum RawType {
    /// 内建标量(UINT32/STRING/VECTOR3/...)。
    Builtin(String),
    /// 指向另一命名类型(types.xml 别名 directive / alias.xml 目标 / 自定义名)。
    Named(String),
    /// ARRAY <of> 元素表达式。
    Array(Box<RawType>),
    /// FIXED_DICT 字段(名 + 表达式),声明序。
    FixedDict(Vec<(String, RawType)>),
    /// XML 嵌套超过 [`MAX_TYPE_DEPTH`]:`from_sources` 停止下探的占位,resolve 报 TypeTooDeep。
    TooDeep,
}

/// def 类型 schema:`types.xml` + `alias.xml` → 可解析类型名 → [`WireLayout`]。
/// 自足(结构重解析),不依赖 TypeGraph——graph 的 `field_refs` 丢名折平 <of>。
#[derive(Debug)]
pub struct WireSchema {
    types: BTreeMap<String, RawType>,
}

/// Per-`resolve` accounting: recursion depth (alias hops + container nesting)
/// and materialized layout nodes. A refused `enter` / `charge_node` leaves the
/// counters untouched and reports the value that would have been reached; the
/// error paths drop the whole budget instead of unwinding it.
#[derive(Debug, Default)]
struct ResolveBudget {
    depth: usize,
    nodes: usize,
}

impl ResolveBudget {
    /// Enter one recursion level; refuse past the cap naming `at`.
    fn enter(&mut self, at: &str) -> Result<(), WireError> {
        let next = self.depth + 1;
        if next > MAX_TYPE_DEPTH {
            return Err(WireError::TypeTooDeep {
                name: at.to_string(),
                depth: next,
            });
        }
        self.depth = next;
        Ok(())
    }

    fn leave(&mut self) {
        self.depth -= 1;
    }

    /// Charge one materialized node; refuse past the budget.
    fn charge_node(&mut self) -> Result<(), WireError> {
        let next = self.nodes + 1;
        if next > MAX_EXPANDED_NODES {
            return Err(WireError::ExpansionTooLarge { nodes: next });
        }
        self.nodes = next;
        Ok(())
    }
}

impl WireSchema {
    /// 从 `types.xml` + `alias.xml` 文本构建(结构重解析,镜像 extract_types)。
    pub fn from_sources(types_xml: &str, alias_xml: &str) -> Self {
        let mut types = BTreeMap::new();
        if !types_xml.is_empty() {
            let doc = parse_xml(types_xml, false);
            if let Some(root) = doc.root() {
                for child in doc.child_elements(root) {
                    let e = doc.element(child);
                    let raw = raw_type_from_element(&doc, child, 0);
                    types.insert(e.name.clone(), raw);
                }
            }
        }
        if !alias_xml.is_empty() {
            let doc = parse_xml(alias_xml, false);
            if let Some(root) = doc.root() {
                for child in doc.child_elements(root) {
                    let e = doc.element(child);
                    let target = alias_target_of(&doc, child);
                    if target.is_empty() {
                        continue;
                    }
                    types.insert(e.name.clone(), RawType::Named(target));
                }
            }
        }
        WireSchema { types }
    }

    /// 按名取布局(递归;环→[`WireError::Cycle`],未注册→[`WireError::UnknownType`],
    /// 深度/展开预算→[`WireError::TypeTooDeep`]/[`WireError::ExpansionTooLarge`])。
    pub fn resolve(&self, name: &str) -> Result<WireLayout, WireError> {
        let mut visiting = BTreeSet::new();
        let mut budget = ResolveBudget::default();
        self.resolve_inner(name, &mut visiting, &mut budget)
    }

    fn resolve_inner(
        &self,
        name: &str,
        visiting: &mut BTreeSet<String>,
        budget: &mut ResolveBudget,
    ) -> Result<WireLayout, WireError> {
        if let Some(layout) = builtin_layout(name) {
            return Ok(layout);
        }
        if !visiting.insert(name.to_string()) {
            return Err(WireError::Cycle(name.to_string()));
        }
        let raw = self
            .types
            .get(name)
            .ok_or_else(|| WireError::UnknownType(name.to_string()))?;
        budget.enter(name)?;
        let layout = self.raw_to_layout(raw, visiting, budget)?;
        budget.leave();
        visiting.remove(name);
        Ok(layout)
    }

    fn raw_to_layout(
        &self,
        raw: &RawType,
        visiting: &mut BTreeSet<String>,
        budget: &mut ResolveBudget,
    ) -> Result<WireLayout, WireError> {
        budget.charge_node()?;
        match raw {
            RawType::Builtin(b) => {
                builtin_layout(b).ok_or_else(|| WireError::UnknownType(b.clone()))
            }
            RawType::TooDeep => Err(WireError::TypeTooDeep {
                name: String::new(),
                depth: MAX_TYPE_DEPTH + 1,
            }),
            RawType::Named(n) => self.resolve_inner(n, visiting, budget),
            RawType::Array(elem) => {
                budget.enter("")?;
                let inner = self.raw_to_layout(elem, visiting, budget)?;
                budget.leave();
                Ok(WireLayout::Array(Box::new(inner)))
            }
            RawType::FixedDict(fields) => {
                budget.enter("")?;
                let mut ws = Vec::with_capacity(fields.len());
                for (fname, frt) in fields {
                    ws.push(WireField {
                        name: fname.clone(),
                        layout: self.raw_to_layout(frt, visiting, budget)?,
                    });
                }
                budget.leave();
                Ok(WireLayout::FixedDict(ws))
            }
        }
    }
}

/// 内建标量 → 布局(builtin.rs BUILTIN_TYPES 全 21 项;VECTOR 是内建容器标量)。
fn builtin_layout(name: &str) -> Option<WireLayout> {
    Some(match name {
        "UINT8" => WireLayout::U8,
        "UINT16" => WireLayout::U16,
        "UINT32" => WireLayout::U32,
        "UINT64" => WireLayout::U64,
        "INT8" => WireLayout::I8,
        "INT16" => WireLayout::I16,
        "INT32" => WireLayout::I32,
        "INT64" => WireLayout::I64,
        "FLOAT" => WireLayout::F32,
        "DOUBLE" => WireLayout::F64,
        "BOOL" => WireLayout::Bool,
        "STRING" => WireLayout::Str,
        "UNICODE" => WireLayout::Unicode,
        "PYTHON" => WireLayout::Py,
        "PY_DICT" => WireLayout::PyDict,
        "PY_TUPLE" => WireLayout::PyTuple,
        "PY_LIST" => WireLayout::PyList,
        "ENTITYCALL" => WireLayout::EntityCall,
        "BLOB" => WireLayout::Blob,
        "VECTOR2" => WireLayout::Vec2,
        "VECTOR3" => WireLayout::Vec3,
        "VECTOR4" => WireLayout::Vec4,
        _ => return None,
    })
}

/// 从 `<Type>` 元素(或顶层 `<NAME>` 元素)重解析出结构类型表达式。
///
/// `depth` is the XML nesting level below the top-level declaration; past
/// [`MAX_TYPE_DEPTH`] the element is recorded as [`RawType::TooDeep`] and the
/// subtree is not read (the XML parser itself is iterative, this walk was the
/// only recursion left).
fn raw_type_from_element(doc: &kode_parser::xml::Document, idx: usize, depth: usize) -> RawType {
    if depth > MAX_TYPE_DEPTH {
        return RawType::TooDeep;
    }
    let next_depth = depth + 1;
    let directive = directive_of(doc, idx);
    match directive.as_str() {
        "FIXED_DICT" => {
            let mut fields = Vec::new();
            if let Some(props) = doc.child_element(idx, "Properties") {
                for prop in doc.child_elements(props) {
                    let p = doc.element(prop);
                    let name = p.name.clone();
                    if let Some(t) = doc.child_element(prop, "Type") {
                        fields.push((name, raw_type_from_element(doc, t, next_depth)));
                    }
                }
            }
            RawType::FixedDict(fields)
        }
        "ARRAY" => {
            let elem = doc
                .child_element(idx, "of")
                .map(|of| raw_type_from_element(doc, of, next_depth))
                .unwrap_or(RawType::Builtin("STRING".to_string()));
            RawType::Array(Box::new(elem))
        }
        "" => RawType::Builtin(String::new()),
        other => RawType::Named(other.to_string()),
    }
}

/// 类型表达式指引:元素文本首个 token;空则回落 `type` 属性值(extract_types 同款)。
fn directive_of(doc: &kode_parser::xml::Document, idx: usize) -> String {
    let e = doc.element(idx);
    if let Some(t) = e.first_text_token(doc) {
        let t = t.trim().to_string();
        if !t.is_empty() {
            return t;
        }
    }
    e.attributes
        .iter()
        .find(|a| a.name == "type")
        .map(|a| a.value.trim().to_string())
        .unwrap_or_default()
}

/// alias.xml 条目的目标名:Type 子元素文本 / 首个非 Type 子元素标签名 / 自身文本。
fn alias_target_of(doc: &kode_parser::xml::Document, idx: usize) -> String {
    let e = doc.element(idx);
    if let Some(t) = doc.child_element(idx, "Type") {
        let text = doc.element(t).text(doc).trim().to_string();
        if let Some(tok) = text.split_whitespace().next() {
            if !tok.is_empty() {
                return tok.to_string();
            }
        }
    }
    if let Some(other) = doc
        .child_elements(idx)
        .into_iter()
        .find(|&c| doc.element(c).name != "Type")
    {
        return doc.element(other).name.clone();
    }
    e.first_text_token(doc).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budget_counts_depth_and_nodes() {
        let mut budget = ResolveBudget::default();
        for _ in 0..MAX_TYPE_DEPTH {
            budget.enter("x").expect("within cap");
        }
        assert!(matches!(
            budget.enter("x"),
            Err(WireError::TypeTooDeep { depth, .. }) if depth == MAX_TYPE_DEPTH + 1
        ));
        budget.leave();
        budget.enter("x").expect("back within cap after leave");

        let mut budget = ResolveBudget::default();
        for _ in 0..MAX_EXPANDED_NODES {
            budget.charge_node().expect("within budget");
        }
        assert!(matches!(
            budget.charge_node(),
            Err(WireError::ExpansionTooLarge { nodes }) if nodes == MAX_EXPANDED_NODES + 1
        ));
        // A refused charge is not accumulated: a repeat refusal reports the same count.
        assert!(matches!(
            budget.charge_node(),
            Err(WireError::ExpansionTooLarge { nodes }) if nodes == MAX_EXPANDED_NODES + 1
        ));
    }

    #[test]
    fn deep_raw_nesting_is_capped_at_parse_time() {
        let nesting = 100_000;
        let mut xml = String::from("<root><X>ARRAY");
        for _ in 0..nesting {
            xml.push_str("<of>ARRAY");
        }
        xml.push_str("<of>UINT8</of>");
        for _ in 0..nesting + 1 {
            xml.push_str("</of>");
        }
        xml.push_str("</X></root>");
        let schema = WireSchema::from_sources(&xml, "");
        assert!(matches!(
            schema.resolve("X"),
            Err(WireError::TypeTooDeep { .. })
        ));
    }
}
