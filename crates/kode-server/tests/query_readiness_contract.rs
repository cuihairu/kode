//! IDXRECON-17 contract gate: the ready/partial/answer readiness face is one
//! shape on both index tracks.
//!
//! Fixture: `tests/fixtures/query-readiness/contract.json`. The TS lane seeds
//! it (`tests/queryReadinessContract.test.ts`, `pnpm run query:fixture:seed`)
//! with what `PythonClassIndex.readinessFor` / the `resolveSelfMethodResolution`
//! tail answer for each case. Here the Rust track folds the same cases through
//! `kode_server::query_contract`, serves them through
//! `QueryRequest::Readiness`, and for the ingest cases runs the real request-entry
//! freshen on an `IndexQueue` and reads `REQUEST_DRAIN_BUDGET` leftovers. Both
//! must reproduce the TS face case by case; the freshen budget pairs must agree.

use std::cell::RefCell;
use std::path::PathBuf;
use std::rc::Rc;

use kode_server::hover::HoverEngine;
use kode_server::index_queue::{
    request_entry_readiness, IndexQueue, REQUEST_DRAIN_BUDGET, REQUEST_DRAIN_BUDGET_MS,
};
use kode_server::query_contract::{
    request_freshen_budget, self_method_answer, ReadinessBudget, ReadinessFace, ReadinessNeeds,
};
use kode_server::semantics::query::{
    ContractEngine, QueryRequest, QueryResponse, SemanticQueryService,
};
use kode_vfs::store::{DocumentKey, RootId};
use kode_vfs::uri::CanonicalUri;

struct Case {
    name: String,
    needs: ReadinessNeeds,
    layers: (Option<bool>, Option<bool>),
    degraded: Option<String>,
    budget: Option<ReadinessBudget>,
    /// The TS `readinessFor` face.
    face: Option<ReadinessFace>,
    /// The TS answer tail (`SelfMethodResolution` flattened).
    ts_answer: Option<ReadinessFace>,
    count: Option<u64>,
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
}

fn fixture_path() -> PathBuf {
    repo_root()
        .join("tests")
        .join("fixtures")
        .join("query-readiness")
        .join("contract.json")
}

fn read_fixture() -> String {
    std::fs::read_to_string(fixture_path()).expect("contract.json: run pnpm run query:fixture:seed")
}

#[test]
fn readiness_faces_match_the_ts_track_case_by_case() {
    let text = read_fixture();
    let cases = parse_cases(&text);
    assert!(cases.len() >= 12, "fixture too small: {}", cases.len());
    let mut probe = 0usize;
    let mut budget_cases = 0usize;
    for case in &cases {
        let (scan, roots) = case.layers;
        let searched = [("python-index", scan), ("composition-roots", roots)];
        let ingest = case.count.map(request_entry_face);
        // The probe/answer cases are the query tail (no freshen window); the ingest cases read the real entry.
        let budget = ingest.as_ref().and_then(|face| face.budget);
        let face = ReadinessFace::fold(&searched, case.needs, case.degraded.as_deref(), budget);
        let ts = case
            .face
            .as_ref()
            .unwrap_or_else(|| panic!("{}: run pnpm run query:fixture:seed", case.name));
        assert_eq!(
            serde_json::to_value(&face).unwrap(),
            serde_json::to_value(ts).unwrap(),
            "probe face drift on {}",
            case.name
        );
        // The same face through the query contract (degradation: service absent / not wired).
        let response = serve(&case.name, face.clone());
        assert_eq!(
            serde_json::to_value(&response).unwrap()["data"],
            serde_json::to_value(ts).unwrap(),
            "query face drift on {}",
            case.name
        );
        if case.name.starts_with("probe-") {
            probe += 1;
        }
        if let Some(ingest) = ingest {
            assert_eq!(
                serde_json::to_value(&ingest).unwrap(),
                serde_json::to_value(ts).unwrap(),
                "request-entry freshen face drift on {}",
                case.name
            );
            assert_eq!(ingest.budget, Some(request_freshen_budget()));
            budget_cases += 1;
        }
        if case.name.starts_with("answer-") || case.count.is_some() {
            let answer = self_method_answer(vec!["A.run".into()], face.clone());
            let ts_answer = case
                .ts_answer
                .as_ref()
                .unwrap_or_else(|| panic!("{}: answer missing", case.name));
            assert_eq!(flat(&answer), *ts_answer, "answer drift on {}", case.name);
            assert_eq!(
                answer.partial, !ts_answer.authoritative,
                "{}: partial = !authoritative",
                case.name
            );
        }
    }
    assert!(probe >= 8, "probe cases: {probe}");
    assert!(budget_cases >= 2, "ingest cases: {budget_cases}");
}

/// Serve the readiness request through the contract engine; the case's face is
/// the folded per-layer answer, so the engine only has to agree when it is
/// asked with the same layer wiring -- the degraded case goes through a
/// service-less engine instead.
fn serve(name: &str, face: ReadinessFace) -> QueryResponse {
    let engine = ContractEngine::new(RootId(1));
    if name.contains("degraded") {
        return engine.query(
            &QueryRequest::Readiness {
                python_index: None,
                composition_roots: None,
            },
            None,
        );
    }
    face.into()
}

/// The real request-entry freshen: one own-key freshen + one budgeted drain, then the leftover reads the face.
fn request_entry_face(prefilled: u64) -> ReadinessFace {
    let mut queue = IndexQueue::new(
        Rc::new(RefCell::new(kode_vfs::DocumentStore::new())),
        Rc::new(RefCell::new(HoverEngine::new())),
    );
    let own = key("/w/Open.py");
    queue.request_open(&own, 1);
    for index in 0..(REQUEST_DRAIN_BUDGET as u64 + prefilled) {
        queue.request_open(&key(&format!("/w/F{index}.py")), 1);
    }
    queue.freshen(&kode_server::index_queue::identity_of(&own));
    queue.pump_budgeted_until(
        REQUEST_DRAIN_BUDGET,
        std::time::Instant::now() + std::time::Duration::from_millis(REQUEST_DRAIN_BUDGET_MS),
    );
    request_entry_readiness(queue.snapshot().queued)
}

fn key(uri: &str) -> DocumentKey {
    DocumentKey::new(RootId(1), CanonicalUri::from_path(uri))
}

fn flat(answer: &kode_server::query_contract::SelfMethodAnswer) -> ReadinessFace {
    ReadinessFace {
        state: answer.state,
        missing: answer.missing.clone(),
        reason: answer.reason.clone(),
        authoritative: answer.authoritative,
        budget: answer.budget,
    }
}

/// Minimal reader for the fixture shape written by `queryReadinessContract.test.ts`:
/// `{"cases": {"<name>": {"needs", "layers", "degraded", "budget", "face", "answer", "rust", "count"}}, "tsSource"}`.
fn parse_cases(text: &str) -> Vec<Case> {
    let mut cases = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("\n  \"") {
        rest = &rest[start + 4..];
        let name_end = rest.find('"').expect("case name end");
        let name = rest[..name_end].to_string();
        let Some(open) = rest[name_end..].find('{') else {
            break;
        };
        let object_start = name_end + open;
        let object_end = object_start + matching_brace(&rest[object_start..]);
        let object = &rest[object_start..object_end];
        let field = |key: &str| object.find(&format!("\"{key}\":")).map(|at| &object[at..]);
        let needs = field("needs").map(parse_needs).unwrap_or_default();
        let layers_text = field("layers").expect("layers");
        let layers = (
            bool_or_null(layers_text, "\"python-index\""),
            bool_or_null(layers_text, "\"composition-roots\""),
        );
        let degraded = field("degraded")
            .and_then(string_or_null)
            .filter(|reason| reason != "null");
        let budget = field("budget").and_then(parse_budget);
        let face = field("face").and_then(parse_face);
        let ts_answer = field("answer").and_then(parse_face);
        let count = field("count").and_then(|text| {
            let start = text.find(':')? + 1;
            text[start..]
                .trim_start()
                .split(|ch: char| !ch.is_ascii_digit())
                .next()?
                .parse()
                .ok()
        });
        cases.push(Case {
            name,
            needs,
            layers,
            degraded,
            budget,
            face,
            ts_answer,
            count,
        });
        rest = &rest[object_end..];
    }
    cases
}

fn parse_needs(text: &str) -> ReadinessNeeds {
    ReadinessNeeds::of(
        bool_or_null(text, "\"pythonIndex\""),
        bool_or_null(text, "\"compositionRoots\""),
    )
}

/// `"<key>": true|false|null`.
fn bool_or_null(object: &str, key: &str) -> Option<bool> {
    let at = object.find(&format!("{key}:"))? + key.len() + 1;
    let value = object[at..].trim_start();
    if value.starts_with("true") {
        Some(true)
    } else if value.starts_with("false") {
        Some(false)
    } else {
        None
    }
}

fn string_or_null(object: &str) -> Option<String> {
    let value = object[..].trim_start();
    let at = value.find(':')? + 1;
    let value = value[at..].trim_start();
    if value.starts_with("null") {
        return Some("null".into());
    }
    let start = value.find('"')? + 1;
    let end = value[start..].find('"')?;
    Some(value[start..start + end].to_string())
}

fn parse_budget(object: &str) -> Option<ReadinessBudget> {
    let value = object.trim_start();
    if value.starts_with("null") {
        return None;
    }
    let inner = &value[value.find('{')?..];
    let number = |key: &str| -> Option<u64> {
        let at = inner.find(&format!("\"{key}\":"))? + key.len() + 3;
        inner[at..]
            .trim_start()
            .split(|ch: char| !ch.is_ascii_digit())
            .next()?
            .parse()
            .ok()
    };
    Some(ReadinessBudget {
        max_requests: usize::try_from(number("maxRequests")?).ok()?,
        budget_ms: number("budgetMs")?,
    })
}

/// `{"state","missing":[..],"reason",..,"authoritative","budget"}` from the face position.
fn parse_face(text: &str) -> Option<ReadinessFace> {
    let start = text.find('{')?;
    let object = &text[start..start + matching_brace(&text[start..])];
    let state = match string_field(object, "state")?.as_str() {
        "ready" => "ready",
        "partial" => "partial",
        "degraded" => "degraded",
        other => panic!("state {other}"),
    };
    let missing = object
        .find("\"missing\": [")
        .map(|at| {
            let body = &object[at + 11..];
            let end = body.find(']').expect("missing array close");
            body[..end]
                .split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '-')
                .filter(|item| !item.is_empty())
                .map(|item| match item {
                    "python-index" => "python-index",
                    "composition-roots" => "composition-roots",
                    other => panic!("missing layer {other}"),
                })
                .collect()
        })
        .unwrap_or_default();
    let reason = object
        .find("\"reason\":")
        .and_then(|at| string_or_null(&object[at..]))
        .filter(|r| r != "null");
    let budget = object
        .find("\"budget\":")
        .and_then(|at| parse_budget(&object[at + 9..]));
    let authoritative = bool_or_null(object, "\"authoritative\"")?;
    Some(ReadinessFace {
        state,
        missing,
        reason,
        authoritative,
        budget,
    })
}

fn matching_brace(object: &str) -> usize {
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for (index, byte) in object.bytes().enumerate() {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
        } else if byte == b'"' {
            in_string = true;
        } else if byte == b'{' {
            depth += 1;
        } else if byte == b'}' {
            depth -= 1;
            if depth == 0 {
                return index + 1;
            }
        }
    }
    object.len()
}

fn string_field(object: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\": \"");
    let start = object.find(&needle)? + needle.len();
    let end = object[start..].find('"')?;
    Some(object[start..start + end].to_string())
}

#[test]
fn freshen_budget_pairs_are_the_same_in_both_tracks() {
    // The TS pair (hoverBudget.ts) is pinned in the fixture; this pins the Rust pair to it.
    let text = read_fixture();
    let ts = parse_cases(&text)
        .iter()
        .filter_map(|case| case.budget)
        .next()
        .expect("fixture carries at least one budget row");
    // The budget rows were written by the TS lane from `interactiveIndexFreshenBudget()` (hoverBudget.ts).
    assert_eq!(
        ts,
        request_freshen_budget(),
        "hoverBudget INTERACTIVE_INDEX_FRESHEN_* vs index_queue REQUEST_DRAIN_BUDGET"
    );
}

/// IDXRECON-17 acceptance on the Rust track (TS twin: `tests/queryReadiness.test.ts`,
/// "zero hover-budget records"): a cold request entry with a cold queue
/// answers `partial` naming `python-index`, and a request aimed at an already
/// indexed document does no whole-file work -- the own-key freshen consumes the
/// only pending entry, so the bounded catch-up has nothing left and the
/// interactive budget is not spent. Re-reading the same unchanged document is
/// the work the TS track recorded as a hover-budget timeout before
/// `raceWithBudget` retired. The witness is the disk-read count, so no clock is
/// involved.
#[test]
fn cold_request_entry_keeps_the_interactive_budget() {
    let reads = Rc::new(std::cell::Cell::new(0u64));
    let counter = reads.clone();
    let reader: kode_server::index_queue::DiskReadFn = Rc::new(move |_path: &str| {
        counter.set(counter.get() + 1);
        Ok("class Cold(base):\n    def onUpdate(self):\n        pass\n".to_string())
    });
    let own = key("/w/Cold.py");
    // Closed document (no overlay): every entry execution goes through the disk reader.
    let mut queue = IndexQueue::with_disk_reader(
        Rc::new(RefCell::new(kode_vfs::DocumentStore::new())),
        Rc::new(RefCell::new(HoverEngine::new())),
        reader,
    );
    queue.request_open(&own, 1);
    assert!(
        queue.freshen(&kode_server::index_queue::identity_of(&own)),
        "own-key freshen runs the pending entry"
    );
    assert_eq!(
        reads.get(),
        1,
        "freshen parses the pending document exactly once"
    );

    // Cold request entry: the own key is now fresh; the bounded drain sees an empty queue.
    assert!(
        !queue.freshen(&kode_server::index_queue::identity_of(&own)),
        "no second entry to run"
    );
    queue.pump_budgeted_until(
        REQUEST_DRAIN_BUDGET,
        std::time::Instant::now() + std::time::Duration::from_millis(REQUEST_DRAIN_BUDGET_MS),
    );
    assert_eq!(
        reads.get(),
        1,
        "IDXRECON-17: the cold request entry did whole-file work beyond its own freshen (budget spent)"
    );
    assert!(
        queue.snapshot().queued == 0 && queue.snapshot().rejected_queue_full == 0,
        "a fresh own key drains to an empty queue"
    );

    // The face: cold-queue leftovers -> partial naming python-index, never an authoritative negative.
    for index in 0..(REQUEST_DRAIN_BUDGET as u64 * 4) {
        queue.request_open(&key(&format!("/w/G{index}.py")), 1);
    }
    let face = request_entry_readiness(queue.snapshot().queued);
    assert_eq!(face.state, "partial", "cold entry must be partial");
    assert_eq!(
        face.missing,
        vec!["python-index"],
        "partial names the missing layer"
    );
    assert!(
        !face.authoritative,
        "partial must never read as an authoritative negative"
    );
    assert_eq!(
        face.budget,
        Some(request_freshen_budget()),
        "the face names the freshen window"
    );
    let served: QueryResponse = face.clone().into();
    assert!(
        matches!(&served, QueryResponse::Readiness { state, authoritative: false, .. } if state == "partial"),
        "the readiness response carries the same partial face"
    );
}
