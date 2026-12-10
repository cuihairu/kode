//! IDXRECON-18: the L4 derivation input fingerprint, one definition for both
//! index tracks.
//!
//! The TS twin lives in `src/backend/rootsFingerprint.ts`: same function, same
//! byte face, same serialization. The shared fixture
//! `tests/fixtures/roots-fingerprint/cases.json` is seeded by
//! `tests/rootsFingerprintParity.test.ts` and checked by
//! `crates/kode-server/tests/roots_fingerprint_parity.rs`, so the two
//! implementations cannot drift apart silently.
//!
//! - Content hash: FNV-1a 64 with the byte length folded in via
//!   `hash ^ (len as u64).rotate_left(32)`.
//! - Input fingerprint: the byte stream `token U+0001` followed by every
//!   derivation input in ascending path order, one row each as
//!   `path U+0000 hash U+0001`, hashed once with the content hash.
//! - Values are shown as fixed-width lowercase hex (16 chars).

/// FNV-1a 64 over arbitrary bytes with the length fold.
pub fn fnv1a64_bytes(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash ^ (bytes.len() as u64).rotate_left(32)
}

/// Fixed-width lowercase hex (16 chars).
pub fn hex64(value: u64) -> String {
    format!("{value:016x}")
}

/// Content hash of one derivation input, in the display form both tracks record.
pub fn metadata_file_hash(text: &str) -> String {
    hex64(fnv1a64_bytes(text.as_bytes()))
}

/// The L4 input fingerprint: bridge token plus every `(path, content hash)`
/// pair, sorted by path and hashed as one byte stream.
pub fn roots_input_fingerprint(assignments_token: &str, inputs: &[(String, String)]) -> String {
    let mut rows: Vec<&(String, String)> = inputs.iter().collect();
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    let mut bytes = Vec::new();
    bytes.extend_from_slice(assignments_token.as_bytes());
    bytes.push(0x01);
    for (path, hash) in rows {
        bytes.extend_from_slice(path.as_bytes());
        bytes.push(0x00);
        bytes.extend_from_slice(hash.as_bytes());
        bytes.push(0x01);
    }
    hex64(fnv1a64_bytes(&bytes))
}

/// L4 input fingerprint of the version graph from its parts (IDXRECON-20): the
/// assignment bridge as `file#variable=class` items, joined `|` in ascending
/// order, plus a content-hash row per metadata input. The TS twin
/// (`versionGraphFingerprint`) feeds its own state into the same definition.
pub fn version_graph_fingerprint(
    assignment_rows: &[(String, String)],
    metadata_hashes: &[(String, String)],
) -> String {
    let mut items: Vec<String> = assignment_rows
        .iter()
        .map(|(file, item)| format!("{file}#{item}"))
        .collect();
    items.sort();
    roots_input_fingerprint(&items.join("|"), metadata_hashes)
}

/// IDXRECON-20: the version graph as one row of the cross-track table
/// (track name + one cell per layer). None = the track has no snapshot.
pub fn version_graph_row(track: &str, snapshot: Option<&serde_json::Value>) -> String {
    let Some(g) = snapshot else {
        return format!("{track}\t(none)");
    };
    let cell = |path: &[&str]| -> String {
        let mut node = g;
        for key in path {
            node = &node[*key];
        }
        node.as_str()
            .map(str::to_string)
            .unwrap_or_else(|| node.to_string())
    };
    format!(
        "{track}\tL1 v{}\tL2 v{}/{}/{}\tL3(v{},miss={})\tL4(v{},fp={},{})\tL5 {}",
        cell(&["l1"]),
        cell(&["l2", "classes"]),
        cell(&["l2", "bases"]),
        cell(&["l2", "methods"]),
        cell(&["l3", "version"]),
        cell(&["l3", "misses"]),
        cell(&["l4", "version"]),
        cell(&["l4", "fingerprint"]),
        cell(&["l4", "state"]),
        cell(&["l5"]),
    )
}
