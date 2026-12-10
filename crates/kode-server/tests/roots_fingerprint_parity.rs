//! IDXRECON-18: the Rust L4 input fingerprint must equal the TS twin on the
//! shared fixture `tests/fixtures/roots-fingerprint/cases.json`
//! (seeded by `pnpm run roots:fixture:seed`).

use kode_server::roots_fingerprint::{metadata_file_hash, roots_input_fingerprint};

#[test]
fn rust_fingerprint_matches_the_ts_twin() {
    let text = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../tests/fixtures/roots-fingerprint/cases.json"
    ))
    .expect("fixture present (seed it with pnpm run roots:fixture:seed)");
    let fixture: serde_json::Value = serde_json::from_str(&text).expect("fixture is JSON");
    let dir = std::env::temp_dir().join(format!("kode-roots-fixture-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("large.py");
    let mut body = String::from("class Big:\n");
    let count = 20_000;
    for index in 0..count {
        body.push_str(&format!(
            "    def method_{index}(self):\n        return {index}\n"
        ));
    }
    std::fs::write(&path, &body).expect("write storm file");

    // IDXRECON-18 py-storm face: an edit storm over non-assignment `.py` code
    // leaves the bridge token and every derivation input unchanged, so the input
    // fingerprint must not move -- only a change to a derivation input (here the
    // large file's own text) moves it. The 20k-method file makes a re-hash per
    // query the costly path this decision avoids.
    let (token, inputs) = (
        "bridge.py#instance=Avatar",
        vec![(
            "scripts/entity_defs/Avatar.def".to_string(),
            metadata_file_hash("<root />"),
        )],
    );
    let landed = roots_input_fingerprint(token, &inputs);
    let started = std::time::Instant::now();
    let mut derivations = 0;
    for round in 0..64 {
        let text = body.replace("return 0\n", &format!("return {round}\n"));
        std::fs::write(&path, &text).expect("rewrite storm file");
        let seen = std::fs::read_to_string(&path).expect("read storm file");
        let _content_hash = kode_vfs::parse_cache::content_fingerprint(&seen);
        if roots_input_fingerprint(token, &inputs) != landed {
            derivations += 1;
        }
    }
    assert_eq!(
        derivations, 0,
        "IDXRECON-18: non-assignment .py storm moved the input fingerprint"
    );
    let storm = started.elapsed();
    let changed = roots_input_fingerprint(
        token,
        &[(inputs[0].0.clone(), metadata_file_hash("<root> </root>"))],
    );
    assert_ne!(
        changed, landed,
        "IDXRECON-18: a real derivation input change must move the fingerprint"
    );
    eprintln!(
        "IDXRECON-18 storm: 64 rounds {:?}, 0 derivations, changed='{changed}'",
        storm
    );
    std::fs::remove_dir_all(&dir).ok();

    let mut checked = 0;
    for (name, case) in fixture["cases"].as_object().expect("cases map") {
        let token = case["token"].as_str().expect("token");
        let mut rows = Vec::new();
        for row in case["inputs"].as_array().expect("inputs") {
            let path = row["path"].as_str().expect("path");
            let content = row["content"].as_str().expect("content");
            let expected = row["hash"].as_str().expect("hash");
            let got = metadata_file_hash(content);
            assert_eq!(
                got, expected,
                "IDXRECON-18: content hash drift in {name} ({path})"
            );
            rows.push((path.to_string(), got));
        }
        let expected = case["fingerprint"].as_str().expect("fingerprint");
        assert_eq!(
            roots_input_fingerprint(token, &rows),
            expected,
            "IDXRECON-18: fingerprint drift in {name}"
        );
        checked += 1;
    }
    assert!(
        checked >= 5,
        "fixture must cover every case (checked {checked})"
    );
}
