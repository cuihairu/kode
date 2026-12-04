// SemanticTokens decision core (RUST-144 batch 3, new face): python file structural symbol semantics
// — class/method/module-level function declaration names, def parameter names, decorator names, 5 token kinds total
// (syntax keywords/string literals are left to the TextMate grammar, no overlap with it). Pure functions, zero
// RPC; parsing reuses def_param_hints (python_code_lines/python_statements/
// parse_python_file/parse_def_signature — one and the same def-line scan, consistent convention), all in a
// UTF-16 unit domain. Honest boundary: self.X property access and the local variable face are not done (large
// conflict with Pylance + needs self scope analysis; later batches will rule by the RUST-148 conflict matrix);
// multi-line def parameters ride on KODE-SYN-004 masked-line core support (each parameter span lands on its
// own line, same core as inlay).
use crate::def_param_hints::{
    index_from, is_ident_start, is_ident_unit, parse_def_signature, parse_python_file,
    python_code_lines, python_statements, units, units_to_string,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// The legend order is the encoded typeIndex (same order as TS semanticTokens.ts; do not reorder).
pub const SEMANTIC_TOKEN_TYPES: [&str; 5] = ["class", "function", "method", "parameter", "macro"];

pub const SEMANTIC_TOKEN_MODIFIERS: [&str; 2] = ["declaration", "async"];

/// Structural symbol span (same shape as TS SemanticTokenSpan; the `type` field goes through serde rename).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticTokenSpan {
    /// 0-based line
    pub line: usize,
    /// 0-based UTF-16 column within the line
    pub start_character: usize,
    pub length: usize,
    #[serde(rename = "type")]
    pub token_type: String,
    /// 'declaration' declaration position; 'async' async def (both declaration name and params can carry it)
    pub modifiers: Vec<String>,
}

fn is_js_space(unit: u16) -> bool {
    matches!(unit, 0x20 | 0x09 | 0x0a | 0x0b | 0x0c | 0x0d)
}

fn units_startswith(u: &[u16], word: &str) -> bool {
    let w: Vec<u16> = word.encode_utf16().collect();
    u.len() >= w.len() && u[..w.len()] == w[..]
}

fn skip_js_space(u: &[u16], mut i: usize) -> usize {
    while i < u.len() && is_js_space(u[i]) {
        i += 1;
    }
    i
}

fn ident_end(u: &[u16], mut i: usize) -> usize {
    while i < u.len() && is_ident_unit(u[i]) {
        i += 1;
    }
    i
}

/// `/^\s*class\s+([A-Za-z_]\w*)/` isomorph: returns (name, matched-tail UTF-16 column).
fn match_class_name(line: &str) -> Option<(String, usize)> {
    let u = units(line);
    let mut i = skip_js_space(&u, 0);
    if !units_startswith(&u[i..], "class") {
        return None;
    }
    i += 5;
    let ws_start = i;
    i = skip_js_space(&u, i);
    if i == ws_start || i >= u.len() || !is_ident_start(u[i]) {
        return None;
    }
    let name_start = i;
    let end = ident_end(&u, i);
    Some((units_to_string(&u[name_start..end]), end))
}

/// `/^\s*(async\s+)?def\s+([A-Za-z_]\w*)/` isomorph: returns (async?, name, matched
/// tail UTF-16 column). When the async branch does not hold, falls back to the bare def branch (regex backtracking semantics).
fn match_def_head(text: &str) -> Option<(bool, String, usize)> {
    let u = units(text);
    let i = skip_js_space(&u, 0);
    let mut j = i;
    let mut is_async = false;
    if units_startswith(&u[j..], "async") {
        j += 5;
        let ws_start = j;
        j = skip_js_space(&u, j);
        if j > ws_start && units_startswith(&u[j..], "def") {
            j += 3;
            let ws2 = j;
            j = skip_js_space(&u, j);
            if j > ws2 {
                is_async = true;
            }
        }
    }
    if !is_async {
        j = i;
        if !units_startswith(&u[j..], "def") {
            return None;
        }
        j += 3;
        let ws_start = j;
        j = skip_js_space(&u, j);
        if j == ws_start {
            return None;
        }
    }
    if j >= u.len() || !is_ident_start(u[j]) {
        return None;
    }
    let name_start = j;
    let end = ident_end(&u, j);
    Some((is_async, units_to_string(&u[name_start..end]), end))
}

/// `/^\s*@\s*([A-Za-z_][\w.]*)/` isomorph: returns (decorator full expression, matched-tail UTF-16 column).
fn match_decorator(text: &str) -> Option<(String, usize)> {
    let u = units(text);
    let mut i = skip_js_space(&u, 0);
    if i >= u.len() || u[i] != b'@' as u16 {
        return None;
    }
    i += 1;
    i = skip_js_space(&u, i);
    if i >= u.len() || !is_ident_start(u[i]) {
        return None;
    }
    let name_start = i;
    while i < u.len() && (is_ident_unit(u[i]) || u[i] == b'.' as u16) {
        i += 1;
    }
    Some((units_to_string(&u[name_start..i]), i))
}

/// `/^\s*async\s+def\s/` isomorph (masked-line async detection).
fn is_async_def_line(line: &str) -> bool {
    let u = units(line);
    let mut i = skip_js_space(&u, 0);
    if !units_startswith(&u[i..], "async") {
        return false;
    }
    i += 5;
    let ws_start = i;
    i = skip_js_space(&u, i);
    if i == ws_start || !units_startswith(&u[i..], "def") {
        return false;
    }
    i += 3;
    i < u.len() && is_js_space(u[i])
}

/// def parameter spans (KODE-SYN-004: masked-line domain cross-line core, the same
/// parse_def_signature as inlay; site.params has already stripped the first self/cls param — this extension's parameter
/// semantics = RPC params; the receiver is not a parameter, same convention as inlay/signature formatter; each
/// parameter span lands on the line it sits on).
#[allow(clippy::too_many_arguments)]
fn collect_parameter_spans(
    masked_lines: &[String],
    line: usize,
    method_name: &str,
    name_character: usize,
    modifiers: &[&str],
    spans: &mut Vec<SemanticTokenSpan>,
) {
    let Some(site) = parse_def_signature(
        masked_lines,
        line,
        method_name,
        name_character,
        "ClientMethods",
    ) else {
        return;
    };
    for param in &site.params {
        spans.push(SemanticTokenSpan {
            line: param.line,
            start_character: param.start,
            length: param.end - param.start,
            token_type: "parameter".into(),
            modifiers: modifiers.iter().map(|m| (*m).to_string()).collect(),
        });
    }
}

/// Extract structural symbol spans (line/column ascending, no dedup — a single token can only be produced
/// by one rule). Emitted for any python file (language-level structural semantics, no entity-section gate); empty files/
/// symbol-free files return an empty array.
pub fn build_semantic_token_spans(text: &str) -> Vec<SemanticTokenSpan> {
    let masked_lines = python_code_lines(text);
    let parsed = parse_python_file(text);
    let mut spans: Vec<SemanticTokenSpan> = Vec::new();

    // Class declaration name (the name after class within the masked line; mask positions unchanged, so columns align with the raw text)
    for cls in &parsed {
        let line_text = masked_lines
            .get(cls.start_line)
            .map(String::as_str)
            .unwrap_or("");
        if let Some((name, match_end)) = match_class_name(line_text) {
            let name_units = units(&name).len();
            let from = match_end - name_units;
            let start = index_from(line_text, &name, from).unwrap_or(from);
            spans.push(SemanticTokenSpan {
                line: cls.start_line,
                start_character: start,
                length: name_units,
                token_type: "class".into(),
                modifiers: vec!["declaration".into()],
            });
        }
    }

    // Method declaration names (parse_python_file methods table, row/col used directly; async judged from the masked line)
    let mut class_bound_def_lines: HashSet<usize> = HashSet::new();
    for cls in &parsed {
        for (method_name, line, character) in &cls.methods {
            class_bound_def_lines.insert(*line);
            let mut modifiers = vec!["declaration".to_string()];
            let masked = masked_lines.get(*line).map(String::as_str).unwrap_or("");
            if is_async_def_line(masked) {
                modifiers.push("async".to_string());
            }
            spans.push(SemanticTokenSpan {
                line: *line,
                start_character: *character,
                length: units(method_name).len(),
                token_type: "method".into(),
                modifiers,
            });
        }
    }

    // Statement face: module-level def (function)/decorators (macro)
    for statement in python_statements(text) {
        let mut handled = false;
        if let Some((is_async, name, match_end)) = match_def_head(&statement.text) {
            if !class_bound_def_lines.contains(&statement.line) {
                let mut modifiers = vec!["declaration".to_string()];
                if is_async {
                    modifiers.push("async".to_string());
                }
                let name_units = units(&name).len();
                let from = match_end - name_units;
                let start = index_from(&statement.text, &name, from).unwrap_or(from);
                spans.push(SemanticTokenSpan {
                    line: statement.line,
                    start_character: start,
                    length: name_units,
                    token_type: "function".into(),
                    modifiers: modifiers.clone(),
                });
                let modifier_refs: Vec<&str> = modifiers.iter().map(String::as_str).collect();
                collect_parameter_spans(
                    &masked_lines,
                    statement.line,
                    &name,
                    start,
                    &modifier_refs,
                    &mut spans,
                );
                handled = true;
            }
        }
        if !handled {
            if let Some((name, match_end)) = match_decorator(&statement.text) {
                let name_units = units(&name).len();
                let from = match_end - name_units;
                let start = index_from(&statement.text, &name, from).unwrap_or(from);
                spans.push(SemanticTokenSpan {
                    line: statement.line,
                    start_character: start,
                    length: name_units,
                    token_type: "macro".into(),
                    modifiers: Vec::new(),
                });
            }
        }
    }

    // Parameters: class method def lines (row/col from the parse_python_file table)
    for cls in &parsed {
        for (method_name, line, character) in &cls.methods {
            let masked = masked_lines.get(*line).map(String::as_str).unwrap_or("");
            let modifiers: Vec<&str> = if is_async_def_line(masked) {
                vec!["declaration", "async"]
            } else {
                vec!["declaration"]
            };
            collect_parameter_spans(
                &masked_lines,
                *line,
                method_name,
                *character,
                &modifiers,
                &mut spans,
            );
        }
    }

    spans.sort_by(|a, b| {
        a.line
            .cmp(&b.line)
            .then(a.start_character.cmp(&b.start_character))
    });
    spans
}

/// LSP relative encoding: [deltaLine, deltaStartChar, length, typeIndex,
/// modifierBitmask]. spans must already be line/column ascending (the build guarantees it); the legend index is
/// set by SEMANTIC_TOKEN_TYPES/MODIFIERS; unknown types error (assembly-face bugs blow up early).
pub fn encode_semantic_tokens(spans: &[SemanticTokenSpan]) -> Result<Vec<u32>, String> {
    let mut data: Vec<u32> = Vec::new();
    let mut prev_line = 0usize;
    let mut prev_start = 0usize;
    for span in spans {
        let type_index = SEMANTIC_TOKEN_TYPES
            .iter()
            .position(|t| *t == span.token_type)
            .ok_or_else(|| format!("unknown semantic token type: {}", span.token_type))?;
        let mut modifier_mask = 0u32;
        for modifier in &span.modifiers {
            if let Some(bit) = SEMANTIC_TOKEN_MODIFIERS.iter().position(|m| m == modifier) {
                modifier_mask |= 1 << bit;
            }
        }
        let delta_line = span.line - prev_line;
        let delta_start = if delta_line == 0 {
            span.start_character - prev_start
        } else {
            span.start_character
        };
        data.extend_from_slice(&[
            delta_line as u32,
            delta_start as u32,
            span.length as u32,
            type_index as u32,
            modifier_mask,
        ]);
        prev_line = span.line;
        prev_start = span.start_character;
    }
    Ok(data)
}

/// Corpus entry (py source).
#[derive(Debug, Serialize, Deserialize)]
pub struct SemanticCorpusEntry {
    pub name: String,
    pub text: String,
}

/// Probe face: span extraction / relative encoding.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "face", rename_all = "camelCase")]
pub enum SemanticProbe {
    Spans { corpus: String },
    Encoded { corpus: String },
}

/// Production face (one-to-one with Probe).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "face", rename_all = "camelCase")]
pub enum SemanticProbeOutcome {
    Spans { spans: Vec<SemanticTokenSpan> },
    Encoded { data: Vec<u32> },
}

/// Golden file shape.
#[derive(Debug, Serialize, Deserialize)]
pub struct SemanticTokensGolden {
    pub generator: String,
    pub corpus: Vec<SemanticCorpusEntry>,
    pub probes: Vec<SemanticProbe>,
    pub outcomes: Vec<SemanticProbeOutcome>,
}

pub const GOLDEN_REL_PATH: &str = "crates/kode-server/tests/golden/semantic-tokens-parity.json";

// SemanticCorpusEntry also needs serde (golden serialization).
/// Golden corpus: 8 families (full-class extraction/pseudo declarations/nested classes/CJK column domain/async face/decorator
/// variants/annotations and star params/comments-only empty output).
fn semantic_corpus() -> Vec<SemanticCorpusEntry> {
    vec![
        SemanticCorpusEntry {
            name: "mixed_classes".into(),
            text: concat!(
                "import base\n",
                "\n",
                "@classmethod\n",
                "class Avatar(Base):\n",
                "    async def shoot(self, target, times=1):\n",
                "        pass\n",
                "\n",
                "    def plain(self):\n",
                "        pass\n",
                "\n",
                "def helper(a, b):\n",
                "    pass\n",
            )
            .into(),
        },
        SemanticCorpusEntry {
            name: "pseudo_decls".into(),
            text: concat!(
                "x = \"def fake(self, a):\"\n",
                "# class Ghost:\n",
                "class Real:\n",
                "    def cross(self, a,\n",
                "              b):\n",
                "        pass\n",
            )
            .into(),
        },
        SemanticCorpusEntry {
            name: "nested_class".into(),
            text: concat!(
                "class Outer:\n",
                "    class Inner:\n",
                "        def probe(self, z):\n",
                "            return z\n",
                "\n",
                "    def top(self, y):\n",
                "        pass\n",
            )
            .into(),
        },
        SemanticCorpusEntry {
            name: "cjk_columns".into(),
            text: concat!(
                "# 中文注释:武器类\n",
                "class Weapon:\n",
                "    # 攻击方法\n",
                "    def attack(self, target, times=1):  # 目标 = 敌人\n",
                "        pass\n",
                "\n",
                "def 打印(text):\n",
                "    return text\n",
            )
            .into(),
        },
        SemanticCorpusEntry {
            name: "async_heavy".into(),
            text: concat!(
                "async def fetch(url, retries=3):\n",
                "    pass\n",
                "\n",
                "class Bot:\n",
                "    async def tick(self, dt):\n",
                "        pass\n",
                "\n",
                "    async def stop(self):\n",
                "        pass\n",
            )
            .into(),
        },
        SemanticCorpusEntry {
            name: "decorators_variants".into(),
            text: concat!(
                "@app.route(\"/x\")\n",
                "def handle(req, resp):\n",
                "    pass\n",
                "\n",
                "@base.exposed\n",
                "class Node:\n",
                "    @staticmethod\n",
                "    def make(self, v):\n",
                "        pass\n",
            )
            .into(),
        },
        SemanticCorpusEntry {
            name: "annotated_params".into(),
            text: concat!(
                "class Calc:\n",
                "    def add(self, a: int, b: int = 2, *rest, **kw):\n",
                "        return a + b\n",
                "\n",
                "def scale(v: float, k = 1.5):\n",
                "    return v * k\n",
            )
            .into(),
        },
        SemanticCorpusEntry {
            name: "only_comments".into(),
            text: concat!("# 只有注释\n", "# class Phantom:\n", "\n",).into(),
        },
    ]
}

fn semantic_probes() -> Vec<SemanticProbe> {
    let names = [
        "mixed_classes",
        "pseudo_decls",
        "nested_class",
        "cjk_columns",
        "async_heavy",
        "decorators_variants",
        "annotated_params",
        "only_comments",
    ];
    let mut probes = Vec::new();
    for name in names {
        probes.push(SemanticProbe::Spans {
            corpus: name.into(),
        });
    }
    for name in names {
        probes.push(SemanticProbe::Encoded {
            corpus: name.into(),
        });
    }
    probes
}

fn run_semantic_probe(probe: &SemanticProbe) -> SemanticProbeOutcome {
    let corpus = match probe {
        SemanticProbe::Spans { corpus } => corpus,
        SemanticProbe::Encoded { corpus } => corpus,
    };
    let entry = semantic_corpus()
        .into_iter()
        .find(|entry| &entry.name == corpus)
        .unwrap_or_else(|| panic!("corpus 缺失: {corpus}"));
    let spans = build_semantic_token_spans(&entry.text);
    match probe {
        SemanticProbe::Spans { .. } => SemanticProbeOutcome::Spans { spans },
        SemanticProbe::Encoded { .. } => {
            let data = encode_semantic_tokens(&spans).expect("encode");
            SemanticProbeOutcome::Encoded { data }
        }
    }
}

pub fn dump_semantic_tokens_golden() -> String {
    let probes = semantic_probes();
    let outcomes: Vec<SemanticProbeOutcome> = probes.iter().map(run_semantic_probe).collect();
    let golden = SemanticTokensGolden {
        generator: "dump-semantic-tokens-golden".into(),
        corpus: semantic_corpus(),
        probes,
        outcomes,
    };
    serde_json::to_string(&golden).expect("golden 序列化")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_extraction_async_and_params() {
        let text = concat!(
            "import base\n",
            "\n",
            "@classmethod\n",
            "class Avatar(Base):\n",
            "    async def shoot(self, target, times=1):\n",
            "        pass\n",
            "\n",
            "    def plain(self):\n",
            "        pass\n",
            "\n",
            "def helper(a, b):\n",
            "    pass\n",
        );
        let spans = build_semantic_token_spans(text);
        let kind = |line: usize| -> Vec<&str> {
            spans
                .iter()
                .filter(|span| span.line == line)
                .map(|span| span.token_type.as_str())
                .collect()
        };
        // Line 0 import has no symbols
        assert_eq!(kind(0), Vec::<&str>::new());
        // Line 2 decorator macro
        assert_eq!(kind(2), vec!["macro"]);
        // Line 3 class
        assert_eq!(kind(3), vec!["class"]);
        // Line 4 async def: method + 2 params (self does not count)
        assert_eq!(kind(4), vec!["method", "parameter", "parameter"]);
        // Line 7 ordinary method (no params)
        assert_eq!(kind(7), vec!["method"]);
        // Line 10 module-level function + 2 params
        assert_eq!(kind(10), vec!["function", "parameter", "parameter"]);
        let shoot = spans
            .iter()
            .find(|span| span.token_type == "method" && span.line == 4)
            .expect("shoot span");
        assert_eq!(shoot.modifiers, vec!["declaration", "async"]);
        let avatar = spans
            .iter()
            .find(|span| span.token_type == "class")
            .expect("avatar span");
        assert_eq!(
            avatar,
            &SemanticTokenSpan {
                line: 3,
                start_character: 6,
                length: 6,
                token_type: "class".into(),
                modifiers: vec!["declaration".into()],
            }
        );
    }

    #[test]
    fn pseudo_decls_and_cross_line_def() {
        let text = concat!(
            "x = \"def fake(self, a):\"\n",
            "# class Ghost:\n",
            "class Real:\n",
            "    def cross(self, a,\n",
            "              b):\n",
            "        pass\n",
        );
        let spans = build_semantic_token_spans(text);
        assert!(spans.iter().any(|span| span.token_type == "class"));
        assert!(!spans.iter().any(|span| span.token_type == "function"));
        // Multi-line def (KODE-SYN-004): method name emitted, params land on their own lines (a on line 3/b on line 4)
        assert!(spans.iter().any(|span| span.token_type == "method"));
        let params: Vec<&SemanticTokenSpan> = spans
            .iter()
            .filter(|span| span.token_type == "parameter")
            .collect();
        assert_eq!(
            params,
            vec![
                &SemanticTokenSpan {
                    line: 3,
                    start_character: 20,
                    length: 1,
                    token_type: "parameter".into(),
                    modifiers: vec!["declaration".into()],
                },
                &SemanticTokenSpan {
                    line: 4,
                    start_character: 14,
                    length: 1,
                    token_type: "parameter".into(),
                    modifiers: vec!["declaration".into()],
                },
            ]
        );
    }

    #[test]
    fn encode_relative_and_unknown_type() {
        assert_eq!(
            SEMANTIC_TOKEN_TYPES,
            ["class", "function", "method", "parameter", "macro"]
        );
        assert_eq!(SEMANTIC_TOKEN_MODIFIERS, ["declaration", "async"]);
        let spans = vec![
            SemanticTokenSpan {
                line: 3,
                start_character: 6,
                length: 6,
                token_type: "class".into(),
                modifiers: vec!["declaration".into()],
            },
            SemanticTokenSpan {
                line: 4,
                start_character: 13,
                length: 5,
                token_type: "method".into(),
                modifiers: vec!["declaration".into(), "async".into()],
            },
            SemanticTokenSpan {
                line: 4,
                start_character: 20,
                length: 6,
                token_type: "parameter".into(),
                modifiers: vec!["declaration".into()],
            },
        ];
        // Line 3→4 deltaLine=1 (deltaStart absolute), within line 4 deltaStart=20-13
        assert_eq!(
            encode_semantic_tokens(&spans).expect("encode"),
            vec![3, 6, 6, 0, 1, 1, 13, 5, 2, 3, 0, 7, 6, 3, 1]
        );
        // The first token on a line has an absolute deltaStart column
        let same_line = vec![
            SemanticTokenSpan {
                line: 0,
                start_character: 2,
                length: 3,
                token_type: "class".into(),
                modifiers: Vec::new(),
            },
            SemanticTokenSpan {
                line: 0,
                start_character: 9,
                length: 3,
                token_type: "macro".into(),
                modifiers: Vec::new(),
            },
        ];
        assert_eq!(
            encode_semantic_tokens(&same_line).expect("encode"),
            vec![0, 2, 3, 0, 0, 0, 7, 3, 4, 0]
        );
        // Unknown type errors
        assert!(encode_semantic_tokens(&[SemanticTokenSpan {
            line: 0,
            start_character: 0,
            length: 1,
            token_type: "variable".into(),
            modifiers: Vec::new(),
        }])
        .is_err());
    }
}
