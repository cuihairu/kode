//! IDXRECON-16 parity gate for the shared L2 structural signature.
//!
//! Fixture: `tests/fixtures/l2-signature/cases.json`. TS seeds it with the
//! before/after source and `commitParsedFile`'s verdict for each pair
//! (`tests/l2SignatureParity.test.ts`, `pnpm run l2:fixture:seed`).
//! Here the Rust track classifies the same bytes with the shared classifier
//! and must reproduce the TS verdict, plus the content fingerprints the TS
//! cache keys on. Each side is the other's judge on one file, and neither
//! writer runs from a test (no shared-fixture writes racing parallel workers).

use std::path::PathBuf;

use kode_corpus::content_fingerprint;
use kode_corpus::signature::{classify, classify_python, L2Facts};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("..")
}

fn cases_path() -> PathBuf {
    repo_root().join("tests").join("fixtures").join("l2-signature").join("cases.json")
}

struct Case {
    name: String,
    file: String,
    before: String,
    after: String,
    /// TS row: body-only / signature / identical; `changed` (non-identical, finer split is Rust's) for .def / entities.xml.
    ts_verdict: Option<String>,
    fnv: (String, String),
}

#[test]
fn l2_signature_verdicts_match_the_ts_track_case_by_case() {
    let path = cases_path();
    let text = std::fs::read_to_string(&path).expect("cases.json");
    let cases = parse_cases(&text);
    assert!(cases.len() >= 10, "fixture too small: {}", cases.len());
    let mut python_rows = 0usize;
    let mut record_rows = 0usize;
    for case in &cases {
        let verdict = if case.file.ends_with(".py") {
            classify_python(&case.before, &case.after)
        } else {
            let before = L2Facts::from_non_python(&case.file, &case.before);
            let after = L2Facts::from_non_python(&case.file, &case.after);
            classify(case.before == case.after, &before, &after)
        };
        if case.file.ends_with(".py") {
            let ts = case.ts_verdict.as_deref().expect("tsVerdict missing: pnpm run l2:fixture:seed");
            assert_eq!(verdict.as_str(), ts, "L2 verdict drift on {}", case.name);
            println!("L2 verdict {}={} (ts {})", case.name, verdict.as_str(), ts);
            python_rows += 1;
        } else {
            // No TS L2 hash for .def / entities.xml: the TS row only carries same-bytes, which must agree.
            assert_eq!(case.ts_verdict.as_deref(), Some(if case.before == case.after { "identical" } else { "changed" }), "ts row on {}", case.name);
            println!("L2 verdict {}={} (rust record track)", case.name, verdict.as_str());
            record_rows += 1;
        }
        assert_eq!(content_fingerprint(case.before.as_bytes()).to_string(), case.fnv.0, "fnv(before) drift on {}", case.name);
        assert_eq!(content_fingerprint(case.after.as_bytes()).to_string(), case.fnv.1, "fnv(after) drift on {}", case.name);
    }
    assert!(python_rows >= 8, "python rows: {python_rows}");
    assert!(record_rows >= 3, "def/entities rows: {record_rows}");
}

/// Minimal reader for the fixture shape written by `l2SignatureParity.test.ts`:
/// `{"cases": {"<name>": {"file", "before", "after", "verdict", "fnv": [b, a], "tsVerdict"}}}`.
fn parse_cases(text: &str) -> Vec<Case> {
    let mut cases = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("\n  \"") {
        rest = &rest[start + 4..];
        let name_end = rest.find('"').expect("case name end");
        let name = rest[..name_end].to_string();
        let Some(open) = rest[name_end..].find('{') else { break };
        let object_start = name_end + open;
        let object_end = object_start + matching_brace(&rest[object_start..]);
        let object = &rest[object_start..object_end];
        let fnv = string_array(&object[object.find("\"fnv\"").expect("fnv")..]);
        cases.push(Case {
            name,
            file: string_field(object, "file").expect("file"),
            before: string_field(object, "before").expect("before"),
            after: string_field(object, "after").expect("after"),
            ts_verdict: string_field(object, "tsVerdict"),
            fnv: (fnv[0].clone(), fnv[1].clone()),
        });
        rest = &rest[object_end..];
    }
    cases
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
    let mut out = String::new();
    let mut chars = object[start..].chars();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => return Some(out),
            '\\' => match chars.next()? {
                'n' => out.push('\n'),
                't' => out.push('\t'),
                'r' => out.push('\r'),
                'u' => {
                    let hex: String = (0..4).filter_map(|_| chars.next()).collect();
                    out.push(char::from_u32(u32::from_str_radix(&hex, 16).ok()?)?);
                }
                other => out.push(other),
            },
            other => out.push(other),
        }
    }
    None
}

fn string_array(text: &str) -> Vec<String> {
    let start = text.find('[').expect("array open");
    let end = start + text[start..].find(']').expect("array close");
    text[start + 1..end]
        .split(',')
        .map(|item| item.trim().trim_matches('"').to_string())
        .collect()
}
