//! KBE-PY-008 role-misuse absorption (AUDIT-005 B2 lane batch 2): `$/kode/lint/analyzeRoleMisuse`.
//!
//! TS source = src/backend/roleMisuseDiagnostics.ts, ported semantics-by-semantics faithfully (the parity discipline):
//!   - the mask = crate::python_lexical_mask::mask_python_non_code (the same source semantics as TS);
//!   - line splitting = `\r?\n` (strips at most one `\r` before a `\n`); word chars = ASCII `[A-Za-z0-9_]`;
//!   - the regex `\bself\.(\w+)(?![\w.])`: the lookaround is hand-expanded (the `\b` left bound = the previous
//!     char is a non-word char or line start; `(?![\w.])` = the char after the word-char maximal run is not `.` — a maximal word run
//!     already guarantees it is not a word char, so the negative lookahead only disambiguates `.`);
//!   - messages/evidence (source) never leave Rust: only the structural face returns (code/line/character/length +
//!     propertyName/registeredFaces); l10n rendering and engine evidence stay in TS (the caller validates field
//!     by field, voiding a malformed face wholesale back to TS, the same criteria as serveDiagnosticsFromRust).
//!
//! Input `{text, face, facePropertyNames:{baseapp,cellapp,client}}` (face is resolved by TS:
//! directory domain first, def attribution to a unique face, null for ambiguous/non-entity); output `{items:[...]}`.
//! The face registration set shares its source with TS FACE_PROPERTY_NAMES (the TS bridge's static property table).

use std::collections::HashSet;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::python_lexical_mask::{is_word, mask_python_non_code};
use crate::rpc::RpcRegistry;

pub const CODE_ROLE_MISUSE: &str = "kbengine.roleMisuse";

const FACES: [&str; 3] = ["baseapp", "cellapp", "client"];

pub fn register(reg: &mut RpcRegistry) {
    reg.register("$/kode/lint/analyzeRoleMisuse", analyze_role_misuse);
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct RoleMisuseParams {
    text: String,
    face: Option<String>,
    #[serde(default)]
    face_property_names: FacePropertyNames,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct FacePropertyNames {
    #[serde(default)]
    baseapp: Vec<String>,
    #[serde(default)]
    cellapp: Vec<String>,
    #[serde(default)]
    client: Vec<String>,
}

/// One structural-face item (message rendering and engine evidence live in TS)
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RoleMisuseItem {
    code: &'static str,
    line: usize,
    character: usize,
    length: usize,
    property_name: String,
    registered_faces: Vec<&'static str>,
}

fn analyze_role_misuse(params: Value) -> Result<Value, String> {
    let params: RoleMisuseParams =
        serde_json::from_value(params).map_err(|err| format!("invalid params: {err}"))?;
    let items = find_role_misuse_items(&params);
    Ok(json!({ "items": items }))
}

/// The full verdict (the same semantics as TS findRoleMisuseFindings; face=null non-entity/ambiguous gives zero output)
fn find_role_misuse_items(params: &RoleMisuseParams) -> Vec<RoleMisuseItem> {
    let Some(face) = params.face.as_deref() else {
        return Vec::new();
    };
    let Some(face_index) = FACES.iter().position(|candidate| *candidate == face) else {
        return Vec::new(); // unknown face -> zero output (the TS-side face is always one of the three)
    };
    let face_sets: Vec<HashSet<&str>> = [
        &params.face_property_names.baseapp,
        &params.face_property_names.cellapp,
        &params.face_property_names.client,
    ]
    .iter()
    .map(|names| names.iter().map(String::as_str).collect())
    .collect();
    let all_builtin: HashSet<&str> = face_sets.iter().flatten().copied().collect();

    let masked = mask_python_non_code(&params.text);
    let lines = split_lines(&masked);
    let mut items = Vec::new();
    for (line_index, line) in lines.iter().enumerate() {
        for (character, property_name) in find_self_property_accesses(line) {
            if face_sets[face_index].contains(property_name.as_str()) {
                continue; // the current face has it registered -> a normal access
            }
            if !all_builtin.contains(property_name.as_str()) {
                continue; // no face has it registered -> not builtin, falls back to def/ordinary symbols
            }
            let registered_faces: Vec<&'static str> = FACES
                .iter()
                .enumerate()
                .filter(|(index, _)| face_sets[*index].contains(property_name.as_str()))
                .map(|(_, face)| *face)
                .collect();
            items.push(RoleMisuseItem {
                code: CODE_ROLE_MISUSE,
                line: line_index,
                character,
                length: "self.".len() + property_name.len(),
                property_name,
                registered_faces,
            });
        }
    }
    items
}

/// One line's `\bself\.(\w+)(?![\w.])` hits: (the match start column (UTF-16 code units), the property name)
fn find_self_property_accesses(line: &[u16]) -> Vec<(usize, String)> {
    let mut matches = Vec::new();
    let mut i = 0usize;
    while i < line.len() {
        // the `\b` left bound: the previous code unit is a non-word char or line start; `self` must be immediately followed by `.` (an ASCII code-unit sequence)
        if line[i] == b's' as u16
            && (i == 0 || !is_word(line[i - 1]))
            && line[i..].starts_with(&[
                b's' as u16,
                b'e' as u16,
                b'l' as u16,
                b'f' as u16,
                b'.' as u16,
            ])
        {
            // `(\w+)`: the maximal word-char run (at least 1; `\b` was already judged before `self`)
            let run_start = i + "self.".len();
            let mut end = run_start;
            while end < line.len() && is_word(line[end]) {
                end += 1;
            }
            if end > run_start {
                // `(?![\w.])`: the code unit after the word run is not `.` (non-word-char guaranteed by maximality)
                if end >= line.len() || line[end] != b'.' as u16 {
                    matches.push((i, String::from_utf16(&line[run_start..end]).unwrap()));
                    i = end; // lastIndex = the match end
                    continue;
                }
            }
        }
        i += 1;
    }
    matches
}

/// TS `text.split(/\r?\n/)`: strips at most one `\r` before each `\n` (a lone \r stays in-line).
fn split_lines(text: &[u16]) -> Vec<&[u16]> {
    text.split(|&code| code == b'\n' as u16)
        .map(|line| line.strip_suffix(&[b'\r' as u16]).unwrap_or(line))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn params(text: &str, face: Option<&str>) -> RoleMisuseParams {
        RoleMisuseParams {
            text: text.to_string(),
            face: face.map(str::to_string),
            face_property_names: FacePropertyNames {
                baseapp: vec!["name".into(), "global".into()],
                cellapp: vec!["name".into(), "position".into()],
                client: vec!["name".into(), "position".into(), "hp".into()],
            },
        }
    }

    #[test]
    fn reports_property_registered_on_other_face_only() {
        let text = "class Avatar:\n    def f(self):\n        self.position = 1\n        self.name = 1\n        self.hp = 1\n";
        // the baseapp face: name registered -> no report; position registered on cellapp/client -> report;
        // hp registered on client -> report
        let items = find_role_misuse_items(&params(text, Some("baseapp")));
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].property_name, "position");
        assert_eq!(items[0].line, 2);
        assert_eq!(items[0].registered_faces, vec!["cellapp", "client"]);
        assert_eq!(items[1].property_name, "hp");
        assert_eq!(items[1].registered_faces, vec!["client"]);
    }

    #[test]
    fn null_face_yields_nothing() {
        let items = find_role_misuse_items(&params("self.position = 1", None));
        assert!(items.is_empty());
    }

    #[test]
    fn unknown_face_yields_nothing() {
        let items = find_role_misuse_items(&params("self.position = 1", Some("space")));
        assert!(items.is_empty());
    }

    #[test]
    fn non_builtin_property_is_skipped() {
        let items = find_role_misuse_items(&params("self.weird = 1", Some("baseapp")));
        assert!(items.is_empty());
    }

    #[test]
    fn handles_boundary_and_lookahead_cases() {
        // `myself.position` has no `\b` left bound -> no hit; `self.position.x` is followed by `.`
        // -> the negative lookahead fails; `self.` with an empty property -> no hit; strings/comments already cleared by the mask
        let text = "myself.position = 1\nself.position.x = 1\nself. = 1\n' self.position = 1 '\n# self.position = 1\n";
        let items = find_role_misuse_items(&params(text, Some("baseapp")));
        assert!(items.is_empty());
    }

    #[test]
    fn analyze_role_misuse_params_and_items_shape() {
        let result = analyze_role_misuse(json!({
            "text": "self.position = 1",
            "face": "baseapp",
            "facePropertyNames": {
                "baseapp": ["name"],
                "cellapp": ["name", "position"],
                "client": ["position"]
            }
        }))
        .unwrap();
        let items = result["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["code"], CODE_ROLE_MISUSE);
        assert_eq!(items[0]["line"], 0);
        assert_eq!(items[0]["propertyName"], "position");
        assert_eq!(
            items[0]["registeredFaces"],
            serde_json::json!(["cellapp", "client"])
        );
    }
}
