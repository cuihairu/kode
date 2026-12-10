//! BAS-10 shared query contract.
//!
//! Boundary: Rust fact queries consumed by TS/LSP. The `$/kode/rpc` single-arm dispatch already lives in
//! [`crate::rpc`](crate::rpc) (Value in and out); this module defines the **semantic query request/response
//! contract** (serde JSON, kind-tagged); the same shape serves hover/completion/definition/
//! diagnostics consumers. Missing service degrades: [`QueryResponse::Unavailable`] is a **well-defined
//! degradation value, not an error** -- when the service is absent or the query is unwired, consumers fall back on that response,
//! never throwing, never spinning.
//!
//! Contract protocol (TS consumer face):
//! - request `{"kind":"exprKind","params":{"uri","line","col"}}` → response
//!   `{"kind":"exprKind","data":{...}|null}`;
//! - `bindingAt` → `bindingAt` (local binding view);
//! - `entitySnapshot` → `entitySnapshot` (snapshot view, key face);
//! - `invalidate` → `invalidate` (invalidated document uri list);
//! - `typeAt` → `unavailable` (type resolution unwired, honest degradation, no guessing);
//! - `readiness` → `readiness` (IDXRECON-17: the shared ready/partial/degraded face, the
//!   same shape as the TS `PythonClassIndex.readinessFor`; service absent = `degraded`);
//!
//! Positional queries (exprKind/bindingAt) get `source` from the caller (full document text, already read from disk by TS);
//! the engine does not re-read disk. Document identity: uri is the contract key; the root mapping is given at engine
//! construction (the root context of [`ContractEngine::new`]) -- ambiguity of one uri across roots is carried by
//! root assignment semantics; the contract itself carries no root (division of labor with VFS keys, not re-invented).

use serde::{Deserialize, Serialize};

use kode_python::ParsedAst;
use kode_vfs::store::{DocumentKey, RootId};
use kode_vfs::uri::CanonicalUri;

use crate::query_contract::{ReadinessBudget, ReadinessFace, ReadinessNeeds};

use super::deps::DependencyGraph;
use super::expr::{collect_assign_events, expr_kind_at, local_binding_at, ExprKind};
use super::snapshot::EntitySnapshot;
use super::store::{def_name_from_key, ProjectDefResolver, SnapshotStore};
use kode_parser::model::DefFile;
use kode_types::TypeGraph;

/// Query request (kind-tagged JSON; TS consumer face).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "params", rename_all = "camelCase")]
pub enum QueryRequest {
    /// Positional expression source (BAS-07; `source` = full document text).
    ExprKind {
        uri: String,
        line: usize,
        col: usize,
    },
    /// Positional type display (BAS-04; currently unwired → honest Unavailable degradation).
    TypeAt {
        uri: String,
        line: usize,
        col: usize,
    },
    /// Name-local binding (BAS-07; `source` = full document text).
    BindingAt {
        uri: String,
        line: usize,
        col: usize,
        name: String,
    },
    /// Entity declaration snapshot (BAS-05; keyed by document).
    EntitySnapshot { uri: String },
    /// Dependency invalidation set (BAS-09; items affected by a single-file change).
    Invalidate { uri: String },
    /// Service health (degradation-face probe).
    Ping,
    /// IDXRECON-17: the readiness face for the declared needs (`null`/absent = needed).
    Readiness {
        #[serde(default, rename = "pythonIndex")]
        python_index: Option<bool>,
        #[serde(default, rename = "compositionRoots")]
        composition_roots: Option<bool>,
    },
}

/// Expression source view (serde; mirrors the [`ExprKind`] core type).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "shape", rename_all = "camelCase")]
pub enum ExprKindView {
    Attribute { base: String, attr: String },
    Subscript { base: String, key: Option<String> },
    Call { callee: String },
    LocalAssign { target: String },
    Unknown { reason: String },
}

impl From<&ExprKind> for ExprKindView {
    fn from(k: &ExprKind) -> Self {
        match k {
            ExprKind::Attribute { base, attr } => ExprKindView::Attribute {
                base: base.clone(),
                attr: attr.clone(),
            },
            ExprKind::Subscript { base, key } => ExprKindView::Subscript {
                base: base.clone(),
                key: key.clone(),
            },
            ExprKind::Call { callee } => ExprKindView::Call {
                callee: callee.clone(),
            },
            ExprKind::LocalAssign { target } => ExprKindView::LocalAssign {
                target: target.clone(),
            },
            ExprKind::Unknown(r) => ExprKindView::Unknown { reason: r.clone() },
        }
    }
}

/// Local binding view (BAS-07).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindingView {
    pub line: usize,
    pub col: usize,
    pub target: String,
    pub value: ExprKindView,
}

/// Entity snapshot view (BAS-05 key face: identity/inheritance/interfaces/properties/conflicts/diagnostics).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotView {
    pub name: String,
    pub parent_chain: Vec<String>,
    pub interfaces: Vec<String>,
    pub property_names: Vec<String>,
    pub conflict_names: Vec<String>,
    pub issue_severities: Vec<String>,
}

impl From<&EntitySnapshot> for SnapshotView {
    fn from(s: &EntitySnapshot) -> Self {
        SnapshotView {
            name: s.parent_chain.first().cloned().unwrap_or_default(),
            parent_chain: s.parent_chain.clone(),
            interfaces: s.interfaces.clone(),
            property_names: s.properties.iter().map(|p| p.name.clone()).collect(),
            conflict_names: s.conflicts.iter().map(|c| c.name.clone()).collect(),
            issue_severities: s
                .issues
                .iter()
                .map(|i| i.severity().as_str().to_string())
                .collect(),
        }
    }
}

/// Query response (the same shape serves hover/completion/definition/diagnostics).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "camelCase")]
pub enum QueryResponse {
    ExprKind(Option<ExprKindView>),
    TypeAt(Option<String>),
    BindingAt(Option<BindingView>),
    EntitySnapshot(Option<SnapshotView>),
    Invalidate(Vec<String>),
    Ping {
        available: bool,
    },
    /// Missing-service degradation (unwired/service absent → this value, no error).
    Unavailable {
        reason: String,
    },
    /// IDXRECON-17: the readiness face (TS `IndexLayerReadiness`).
    Readiness {
        state: String,
        missing: Vec<String>,
        reason: Option<String>,
        authoritative: bool,
        budget: Option<ReadinessBudget>,
    },
}

impl QueryResponse {
    /// Degradation predicate (single fallback entry for consumers).
    pub fn is_unavailable(&self) -> bool {
        matches!(self, QueryResponse::Unavailable { .. })
    }
}

/// Semantic query service boundary (object safe; missing service expressed via [`QueryResponse::Unavailable`]).
pub trait SemanticQueryService {
    /// Service availability (whole face; per-query degradation is expressed fine-grained by the response's Unavailable).
    fn available(&self) -> bool;

    /// Execute a query. `source` = the document's full text for positional queries (caller already read it);
    /// pass None for non-positional queries.
    fn query(&self, req: &QueryRequest, source: Option<&str>) -> QueryResponse;
}

/// Minimal contract engine: answer what it can, **honestly degrade** what it cannot (Unavailable, no guessing).
///
/// - ExprKind/BindingAt: parse `source` (kode-python ParsedAst) via BAS-07;
/// - EntitySnapshot: take the document def from the injected [`SnapshotStore<DefFile>`], build via
///   [`ProjectDefResolver`] (type graph injected or empty);
/// - Invalidate: direct consumer of the injected [`DependencyGraph`];
/// - TypeAt: unwired → Unavailable (type resolution belongs to the flow face, consumer boundary pending);
/// - Ping:available()。
#[derive(Debug)]
pub struct ContractEngine {
    root: RootId,
    graph: TypeGraph,
    defs: Option<SnapshotStore<DefFile>>,
    deps: Option<DependencyGraph>,
    available: bool,
}

impl ContractEngine {
    pub fn new(root: RootId) -> Self {
        Self {
            root,
            graph: TypeGraph::new(),
            defs: None,
            deps: None,
            available: false,
        }
    }

    /// Inject the def snapshot store (entity snapshot query face).
    pub fn with_defs(mut self, defs: SnapshotStore<DefFile>) -> Self {
        self.defs = Some(defs);
        self.available = true;
        self
    }

    /// Inject the dependency graph (invalidation query face).
    pub fn with_deps(mut self, deps: DependencyGraph) -> Self {
        self.deps = Some(deps);
        self.available = true;
        self
    }

    fn key(&self, uri: &str) -> DocumentKey {
        DocumentKey::new(self.root, CanonicalUri::from_path(uri))
    }
}

impl SemanticQueryService for ContractEngine {
    fn available(&self) -> bool {
        self.available
    }

    fn query(&self, req: &QueryRequest, source: Option<&str>) -> QueryResponse {
        match req {
            QueryRequest::ExprKind { uri: _, line, col } => {
                let Some(src) = source else {
                    return QueryResponse::Unavailable {
                        reason: "source-missing".into(),
                    };
                };
                let ast = ParsedAst::new(src);
                match expr_kind_at(&ast, *line, *col) {
                    Some(k) => QueryResponse::ExprKind(Some(ExprKindView::from(&k))),
                    None => QueryResponse::ExprKind(None),
                }
            }
            QueryRequest::BindingAt {
                uri: _,
                line,
                col,
                name,
            } => {
                let Some(src) = source else {
                    return QueryResponse::Unavailable {
                        reason: "source-missing".into(),
                    };
                };
                let ast = ParsedAst::new(src);
                let events = collect_assign_events(&ast);
                match local_binding_at(&events, *line, *col, name) {
                    Some(b) => QueryResponse::BindingAt(Some(BindingView {
                        line: b.line,
                        col: b.col,
                        target: b.target.clone(),
                        value: ExprKindView::from(&b.value),
                    })),
                    None => QueryResponse::BindingAt(None),
                }
            }
            QueryRequest::TypeAt { .. } => QueryResponse::Unavailable {
                reason: "type-resolution-not-wired".into(),
            },
            QueryRequest::EntitySnapshot { uri } => {
                let Some(defs) = &self.defs else {
                    return QueryResponse::Unavailable {
                        reason: "def-store-absent".into(),
                    };
                };
                let key = self.key(uri);
                let Some(own) = defs.get(&key) else {
                    return QueryResponse::EntitySnapshot(None);
                };
                let resolver = ProjectDefResolver::new(defs);
                let own_kind = crate::semantics::store::def_kind_from_key(&key);
                let snap = EntitySnapshot::build(
                    own,
                    own_kind,
                    &resolver,
                    &self.graph,
                    self.root,
                    &def_name_from_key(&key),
                );
                QueryResponse::EntitySnapshot(Some(SnapshotView::from(&snap)))
            }
            QueryRequest::Invalidate { uri } => {
                let Some(deps) = &self.deps else {
                    return QueryResponse::Unavailable {
                        reason: "deps-absent".into(),
                    };
                };
                let key = self.key(uri);
                QueryResponse::Invalidate(
                    deps.consumers_of(&key)
                        .iter()
                        .map(|k| k.uri.to_uri_string())
                        .collect(),
                )
            }
            QueryRequest::Ping => QueryResponse::Ping {
                available: self.available(),
            },
            QueryRequest::Readiness {
                python_index,
                composition_roots,
            } => {
                if !self.available() {
                    return ReadinessFace::service_absent().into();
                }
                // The contract engine holds no ingest view of its own: what it can answer is
                // reported per layer (the def store backs the composition roots), the rest is
                // `partial` with the layer named -- never an unearned `ready`.
                let defs = self.defs.is_some();
                ReadinessFace::fold(
                    &[("python-index", None), ("composition-roots", Some(defs))],
                    ReadinessNeeds::of(*python_index, *composition_roots),
                    None,
                    None,
                )
                .into()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expr_kind_contract_round_trip() {
        let e = QueryResponse::ExprKind(Some(ExprKindView::Call {
            callee: "self.load()".into(),
        }));
        let v = serde_json::to_value(&e).unwrap();
        // Contract face: kind-tagged, TS can discriminate the type.
        assert_eq!(v["kind"], "exprKind");
        assert_eq!(v["data"]["shape"], "call");
        assert_eq!(v["data"]["callee"], "self.load()");
        // Deserializes back to the original value.
        let back: QueryResponse = serde_json::from_value(v).unwrap();
        assert_eq!(back, e);
    }

    #[test]
    fn request_round_trip_shape() {
        let r = QueryRequest::ExprKind {
            uri: "file:///a.py".into(),
            line: 1,
            col: 2,
        };
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["kind"], "exprKind");
        assert_eq!(v["params"]["line"], 1);
        let back: QueryRequest = serde_json::from_value(v).unwrap();
        assert_eq!(back, r);
    }

    #[test]
    fn unavailable_is_defined_degradation() {
        let e = ContractEngine::new(RootId(1));
        let r = e.query(
            &QueryRequest::TypeAt {
                uri: "x".into(),
                line: 0,
                col: 0,
            },
            None,
        );
        assert!(r.is_unavailable(), "未接线查询 = 定义好降级,不报错");
        assert_eq!(
            e.query(&QueryRequest::Ping, None),
            QueryResponse::Ping { available: false }
        );
    }

    #[test]
    fn ping_reflects_wired_state() {
        let e = ContractEngine::new(RootId(1)).with_deps(DependencyGraph::new());
        assert_eq!(
            e.query(&QueryRequest::Ping, None),
            QueryResponse::Ping { available: true }
        );
    }

    #[test]
    fn source_query_served_via_contract() {
        let e = ContractEngine::new(RootId(1)).with_defs(SnapshotStore::new());
        let src = "v = self.mgr.fetch()\n";
        match e.query(
            &QueryRequest::ExprKind {
                uri: "u".into(),
                line: 0,
                col: 4,
            },
            Some(src),
        ) {
            QueryResponse::ExprKind(Some(ExprKindView::Call { callee })) => {
                assert!(callee.contains("self.mgr.fetch"), "callee 全形态: {callee}");
            }
            other => panic!("expected Call view, got {other:?}"),
        }
        match e.query(
            &QueryRequest::BindingAt {
                uri: "u".into(),
                line: 0,
                col: 5,
                name: "v".into(),
            },
            Some(src),
        ) {
            QueryResponse::BindingAt(Some(b)) => {
                assert_eq!(b.target, "v");
                assert!(matches!(b.value, ExprKindView::Call { .. }));
            }
            other => panic!("expected BindingAt, got {other:?}"),
        }
    }

    #[test]
    fn source_missing_is_degraded() {
        let e = ContractEngine::new(RootId(1));
        assert!(e
            .query(
                &QueryRequest::ExprKind {
                    uri: "u".into(),
                    line: 0,
                    col: 0
                },
                None
            )
            .is_unavailable());
        assert!(e
            .query(
                &QueryRequest::BindingAt {
                    uri: "u".into(),
                    line: 0,
                    col: 0,
                    name: "x".into()
                },
                None
            )
            .is_unavailable());
    }

    #[test]
    fn entity_snapshot_served_from_store() {
        let mut defs = SnapshotStore::new();
        let k = DocumentKey::new(RootId(1), CanonicalUri::from_path("/defs/Avatar.def"));
        defs.commit(super::super::store::Build::new(
            k,
            1,
            kode_parser::model::parse_def("<root><Properties><hp>INT32</hp></Properties></root>"),
        ));
        let e = ContractEngine::new(RootId(1)).with_defs(defs);
        match e.query(
            &QueryRequest::EntitySnapshot {
                uri: "/defs/Avatar.def".into(),
            },
            None,
        ) {
            QueryResponse::EntitySnapshot(Some(s)) => {
                assert_eq!(s.name, "Avatar");
                assert!(s.property_names.iter().any(|p| p == "hp"));
            }
            other => panic!("expected snapshot view, got {other:?}"),
        }
    }

    #[test]
    fn invalidate_served_from_graph() {
        let mut deps = DependencyGraph::new();
        let p = DocumentKey::new(RootId(1), CanonicalUri::from_path("/defs/Monster.def"));
        let c = DocumentKey::new(RootId(1), CanonicalUri::from_path("/scripts/avatar.py"));
        deps.add_edge(&p, &c);
        let e = ContractEngine::new(RootId(1)).with_deps(deps);
        match e.query(
            &QueryRequest::Invalidate {
                uri: "/defs/Monster.def".into(),
            },
            None,
        ) {
            QueryResponse::Invalidate(v) => assert_eq!(v.len(), 1),
            other => panic!("expected invalidate list, got {other:?}"),
        }
    }

    #[test]
    fn defs_absent_snapshot_degrades() {
        let e = ContractEngine::new(RootId(1));
        assert!(e
            .query(
                &QueryRequest::EntitySnapshot {
                    uri: "/defs/A.def".into()
                },
                None
            )
            .is_unavailable());
    }

    #[test]
    fn expr_kind_view_from_all_variants() {
        // From<&ExprKind> all arms directly proven: Attribute/Subscript (key Some/None, two faces)/
        // LocalAssign/Unknown -- the view mirrors the core type, every field passed through.
        assert_eq!(
            ExprKindView::from(&ExprKind::Attribute {
                base: "self".into(),
                attr: "cell".into()
            }),
            ExprKindView::Attribute {
                base: "self".into(),
                attr: "cell".into()
            }
        );
        assert_eq!(
            ExprKindView::from(&ExprKind::Subscript {
                base: "v".into(),
                key: Some("0".into())
            }),
            ExprKindView::Subscript {
                base: "v".into(),
                key: Some("0".into())
            }
        );
        assert_eq!(
            ExprKindView::from(&ExprKind::Subscript {
                base: "v".into(),
                key: None
            }),
            ExprKindView::Subscript {
                base: "v".into(),
                key: None
            }
        );
        assert_eq!(
            ExprKindView::from(&ExprKind::LocalAssign {
                target: "hp".into()
            }),
            ExprKindView::LocalAssign {
                target: "hp".into()
            }
        );
        assert_eq!(
            ExprKindView::from(&ExprKind::Unknown("bare-name".into())),
            ExprKindView::Unknown {
                reason: "bare-name".into()
            }
        );
    }

    #[test]
    fn expr_kind_and_binding_miss_faces() {
        // No expression at the position → ExprKind(None); no binding for the name → BindingAt(None)
        //(None is a defined query result, not a degradation).
        let e = ContractEngine::new(RootId(1));
        // No expression source (a pass statement): the position lands on no expression → None
        //(note: an out-of-range line is clamped to the last statement, not the None face).
        let src = "pass\n";
        assert_eq!(
            e.query(
                &QueryRequest::ExprKind {
                    uri: "u".into(),
                    line: 0,
                    col: 0
                },
                Some(src)
            ),
            QueryResponse::ExprKind(None)
        );
        let src = "v = 1\n";
        assert_eq!(
            e.query(
                &QueryRequest::BindingAt {
                    uri: "u".into(),
                    line: 0,
                    col: 0,
                    name: "zzz".into()
                },
                Some(src)
            ),
            QueryResponse::BindingAt(None)
        );
    }

    #[test]
    fn invalidate_without_deps_degrades_and_absent_key_is_none() {
        // No dependency graph injected → Invalidate degrades to Unavailable; store present but key absent →
        // EntitySnapshot(None) (distinct from Unavailable when the store is missing).
        let e = ContractEngine::new(RootId(1));
        assert!(e
            .query(&QueryRequest::Invalidate { uri: "u".into() }, None)
            .is_unavailable());
        let with_store = ContractEngine::new(RootId(1)).with_defs(SnapshotStore::new());
        assert_eq!(
            with_store.query(
                &QueryRequest::EntitySnapshot {
                    uri: "/nope.def".into()
                },
                None
            ),
            QueryResponse::EntitySnapshot(None)
        );
    }

    #[test]
    fn readiness_degrades_without_service_and_names_missing_layers() {
        let absent = ContractEngine::new(RootId(1));
        let v = serde_json::to_value(absent.query(
            &QueryRequest::Readiness {
                python_index: None,
                composition_roots: None,
            },
            None,
        ))
        .unwrap();
        assert_eq!(v["kind"], "readiness");
        assert_eq!(v["data"]["state"], "degraded");
        assert_eq!(v["data"]["reason"], "service-absent");
        assert_eq!(v["data"]["authoritative"], false);

        let wired = ContractEngine::new(RootId(1)).with_defs(SnapshotStore::new());
        let roots_only = wired.query(
            &QueryRequest::Readiness {
                python_index: Some(false),
                composition_roots: None,
            },
            None,
        );
        assert!(
            matches!(roots_only, QueryResponse::Readiness { ref state, authoritative: true, .. } if state == "ready")
        );
        let both = wired.query(
            &QueryRequest::Readiness {
                python_index: None,
                composition_roots: None,
            },
            None,
        );
        match both {
            QueryResponse::Readiness {
                state,
                missing,
                authoritative,
                ..
            } => {
                assert_eq!(state, "partial");
                assert_eq!(missing, vec!["python-index".to_string()]);
                assert!(!authoritative);
            }
            other => panic!("expected Readiness, got {other:?}"),
        }
        // Request face: absent needs = every layer needed (serde default).
        let params_face = serde_json::from_value::<QueryRequest>(
            serde_json::json!({"kind": "readiness", "params": {}}),
        )
        .unwrap();
        assert_eq!(
            params_face,
            QueryRequest::Readiness {
                python_index: None,
                composition_roots: None
            }
        );
        let camel = serde_json::from_value::<QueryRequest>(serde_json::json!({
            "kind": "readiness", "params": {"pythonIndex": false, "compositionRoots": true}
        }))
        .unwrap();
        assert_eq!(
            camel,
            QueryRequest::Readiness {
                python_index: Some(false),
                composition_roots: Some(true)
            }
        );
    }
}
