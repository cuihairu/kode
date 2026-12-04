//! C-23 trap three-rule consolidation (AUDIT-005 B2 lane first batch): `$/kode/lint/analyzeTraps`.
//!
//! TS source = src/backend/fixedDictMutationDiagnostics.ts (KBE-PY-015)/
//! destroyedEntityCaptureDiagnostics.ts(KBE-PY-016)/
//! timerCleanupDiagnostics.ts (KBE-PY-017), ported faithfully per semantic (parity discipline):
//!   - line split = `\r?\n` (strip at most one `\r` before `\n`); token = ASCII `[A-Za-z0-9_]`;
//!   - TS regex lookaround expanded by hand (check `[\w.]` before/after standalone self);
//!   - greedy segment semantics: only `.`/tokens (non-whitespace/operators) appear between structure segments, greedy scan directly equals without backtracking;
//!   - message text does not leave Rust: only the structure face is returned (code/line/character/length +
//!     property/container), l10n rendering stays in TS (the caller validates per field, a malformed whole face
//!     invalidates back to TS, same criteria as serveDiagnosticsFromRust).
//!
//! input `{text, fixedDictProperties?, enabled?}`; output `{items:[...]}`.

use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::rpc::RpcRegistry;

pub const CODE_FIXED_DICT_MUTATION: &str = "kbengine.fixedDictNestedMutation";
pub const CODE_DESTROYED_ENTITY_REFERENCE: &str = "kbengine.destroyedEntityReference";
pub const CODE_TIMER_CLEANUP_ON_DESTROY: &str = "kbengine.timerCleanupOnDestroy";

pub fn register(reg: &mut RpcRegistry) {
    reg.register("$/kode/lint/analyzeTraps", analyze_traps);
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct TrapLintParams {
    text: String,
    #[serde(default)]
    fixed_dict_properties: HashMap<String, Vec<String>>,
    #[serde(default)]
    enabled: TrapLintEnabled,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct TrapLintEnabled {
    fixed_dict_mutation: bool,
    destroyed_entity_reference: bool,
    timer_cleanup: bool,
}

impl Default for TrapLintEnabled {
    fn default() -> Self {
        Self {
            fixed_dict_mutation: true,
            destroyed_entity_reference: true,
            timer_cleanup: true,
        }
    }
}

/// one structure-face product (message rendering in TS; l10n parameter fields carried by code)
#[derive(serde::Serialize)]
struct TrapItem {
    code: &'static str,
    line: usize,
    character: usize,
    length: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    property: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    container: Option<String>,
}

fn analyze_traps(params: Value) -> Result<Value, String> {
    let params: TrapLintParams =
        serde_json::from_value(params).map_err(|err| format!("invalid params: {err}"))?;
    let lines = split_lines(&params.text);
    let mut items = Vec::new();
    if params.enabled.fixed_dict_mutation {
        for (line, character, length, property) in
            analyze_fixed_dict_mutations(&lines, &params.fixed_dict_properties)
        {
            items.push(TrapItem {
                code: CODE_FIXED_DICT_MUTATION,
                line,
                character,
                length,
                property: Some(property),
                container: None,
            });
        }
    }
    if params.enabled.destroyed_entity_reference {
        for (line, character, container) in analyze_destroyed_entity_captures(&lines) {
            items.push(TrapItem {
                code: CODE_DESTROYED_ENTITY_REFERENCE,
                line,
                character,
                length: "self".len(),
                property: None,
                container: Some(container),
            });
        }
    }
    if params.enabled.timer_cleanup {
        for (line, character, length) in analyze_timer_cleanup_on_destroy(&lines) {
            items.push(TrapItem {
                code: CODE_TIMER_CLEANUP_ON_DESTROY,
                line,
                character,
                length,
                property: None,
                container: None,
            });
        }
    }
    Ok(json!({ "items": items }))
}

// ---- basic semantics (TS regex equivalents) ----------------------------------------------

/// TS `text.split(/\r?\n/)`: strip at most one `\r` before each `\n` (a single \r stays in-line).
fn split_lines(text: &str) -> Vec<&str> {
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

/// ASCII token (TS `\w` = `[A-Za-z0-9_]`; Rust regex defaults to different Unicode semantics, hence hand-written)
fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// first character of a token; `\b` left boundary = previous character is not a token or is line start
fn is_word_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_'
}

/// `[\w.]` (standalone self's boundary exclusion set)
fn is_word_or_dot(byte: u8) -> bool {
    is_word(byte) || byte == b'.'
}

/// JS regex `\s`'s ASCII subset (no \n in-line; non-ASCII whitespace line-start shapes are not in the parity corpus)
fn is_js_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | 0x0B | 0x0C)
}

/// line-start indentation column (TS `length - trimStart().length`)
fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

/// assignment operator face (TS `(?:=[^=]|[+\-*/%|&^]=)`): `=` followed by non-`=`, or augmented assignment
fn is_assign_at(bytes: &[u8], at: usize) -> bool {
    match bytes.get(at) {
        Some(b'=') => bytes.get(at + 1).is_some_and(|&next| next != b'='),
        Some(b'+' | b'-' | b'*' | b'/' | b'%' | b'|' | b'&' | b'^') => {
            bytes.get(at + 1) == Some(&b'=')
        }
        _ => false,
    }
}

/// first occurrence of `(?<![\w.])self(?![\w.])` (column from 0); None if absent
fn standalone_self_offset(text: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    for (offset, _) in text.match_indices("self") {
        let before_ok = offset == 0 || !is_word_or_dot(bytes[offset - 1]);
        let after = offset + "self".len();
        let after_ok = after >= bytes.len() || !is_word_or_dot(bytes[after]);
        if before_ok && after_ok {
            return Some(offset);
        }
    }
    None
}

// ---- KBE-PY-015 FIXED_DICT sub-key assignment ----------------------------------------

/// property sub-key assignment product: (line, character, length, property)
fn analyze_fixed_dict_mutations(
    lines: &[&str],
    fixed_dict_properties: &HashMap<String, Vec<String>>,
) -> Vec<(usize, usize, usize, String)> {
    let mut findings = Vec::new();
    for (index, raw) in lines.iter().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some(property) = match_fixed_dict_target(raw, fixed_dict_properties) else {
            continue;
        };
        findings.push(build_fixed_dict_finding(index, raw, &property));
    }
    findings
}

/// single-line target match: hits the property name; string line-start/comment/non-table property does not hit
fn match_fixed_dict_target(
    line: &str,
    fixed_dict_properties: &HashMap<String, Vec<String>>,
) -> Option<String> {
    let stripped = line.trim();
    if stripped.starts_with('"') || stripped.starts_with('\'') {
        return None;
    }
    if let Some(property) = match_attr_target(line) {
        if fixed_dict_properties.contains_key(&property) {
            return Some(property);
        }
    }
    if let Some(property) = match_subscript_target(line) {
        if fixed_dict_properties.contains_key(&property) {
            return Some(property);
        }
    }
    None
}

/// TS ATTR_TARGET:`^\s*self\.(\w+)(?:\.\w+)+\s*(?:=[^=]|[+\-*/%|&^]=)`
/// between structure segments only `.`/tokens (non-whitespace/operators), greedy scan directly equals without backtracking; at least one segment after the property
/// `.word` (whole assignment `self.<prop> = …` is not this form).
fn match_attr_target(line: &str) -> Option<String> {
    let bytes = line.as_bytes();
    let mut i = skip_spaces(line, 0);
    if !line[i..].starts_with("self.") {
        return None;
    }
    i += "self.".len();
    let property = take_word(line, i)?;
    i += property.len();
    let mut segments = 0;
    while bytes.get(i) == Some(&b'.') {
        match take_word(line, i + 1) {
            Some(segment) => i += 1 + segment.len(),
            None => break,
        }
        segments += 1;
    }
    if segments == 0 {
        return None;
    }
    let i = skip_spaces(line, i);
    if !is_assign_at(bytes, i) {
        return None;
    }
    Some(property.to_string())
}

/// TS SUBSCRIPT_TARGET:`^\s*self\.(\w+)\[(['key"])\]\s*(?:=[^=]|[+\-*/%|&^]=)`
fn match_subscript_target(line: &str) -> Option<String> {
    let bytes = line.as_bytes();
    let mut i = skip_spaces(line, 0);
    if !line[i..].starts_with("self.") {
        return None;
    }
    i += "self.".len();
    let property = take_word(line, i)?;
    i += property.len();
    if bytes.get(i) != Some(&b'[') {
        return None;
    }
    // key = `'[^']*'` or `"[^"]*"` (no backtracking inside the same quotes)
    let Some(&quote @ (b'\'' | b'"')) = bytes.get(i + 1) else {
        return None;
    };
    i += 2;
    while bytes.get(i).is_some_and(|&byte| byte != quote) {
        i += 1;
    }
    if bytes.get(i) != Some(&quote) {
        return None;
    }
    i += 1;
    if bytes.get(i) != Some(&b']') {
        return None;
    }
    let i = skip_spaces(line, i + 1);
    if !is_assign_at(bytes, i) {
        return None;
    }
    Some(property.to_string())
}

/// TS buildFinding: character = line-leading indent column, length = target expression length
/// group 1 of (`^\s*(self\.\w+(?:\.\w+)*(?:\[[^\]]+\])*)\s*(?:=…)`;
/// on match failure falls back to the trimStart remainder of the line).
fn build_fixed_dict_finding(
    index: usize,
    raw: &str,
    property: &str,
) -> (usize, usize, usize, String) {
    let indent = indent_of(raw);
    let target_len = match match_fixed_dict_expression(raw) {
        Some((_, length)) => length,
        None => raw.len() - indent,
    };
    (index, indent, target_len, property.to_string())
}

/// TS `^\s*(self\.\w+(?:\.\w+)*(?:\[[^\]]+\])*)\s*(?:=[^=]|[+\-*/%|&^]=)`
/// group 1: returns (expression start column, expression length; whitespace tail before the operator excluded)
fn match_fixed_dict_expression(line: &str) -> Option<(usize, usize)> {
    let bytes = line.as_bytes();
    let start = skip_spaces(line, 0);
    if !line[start..].starts_with("self.") {
        return None;
    }
    let mut i = start + "self.".len();
    let property = take_word(line, i)?;
    i += property.len();
    loop {
        // (?:\.\w+)* (zero or more segments)
        if bytes.get(i) == Some(&b'.') {
            if let Some(segment) = take_word(line, i + 1) {
                i += 1 + segment.len();
                continue;
            }
        }
        // (?:\[[^\]]+\])* (zero or more groups; each group has at least 1 char that is not `]`)
        if bytes.get(i) == Some(&b'[') {
            let mut j = i + 1;
            while bytes.get(j).is_some_and(|&byte| byte != b']') {
                j += 1;
            }
            if bytes.get(j) == Some(&b']') && j > i + 1 {
                i = j + 1;
                continue;
            }
        }
        break;
    }
    let expression_end = i;
    let i = skip_spaces(line, i);
    if !is_assign_at(bytes, i) {
        return None;
    }
    Some((start, expression_end - start))
}

/// TS `/\[['"]([^'"]+)['"]\]/` first group (both quote kinds excluded from the key)
#[allow(dead_code)]
fn subscript_key_of(target: &str) -> Option<String> {
    let bytes = target.as_bytes();
    for (open, _) in target.match_indices('[') {
        let Some(&quote @ (b'\'' | b'"')) = bytes.get(open + 1) else {
            continue;
        };
        let mut i = open + 2;
        let key_start = i;
        while bytes
            .get(i)
            .is_some_and(|&byte| byte != b'\'' && byte != b'"')
        {
            i += 1;
        }
        if i == key_start {
            continue;
        }
        if bytes.get(i) != Some(&quote) || bytes.get(i + 1) != Some(&b']') {
            continue;
        }
        return Some(target[key_start..i].to_string());
    }
    None
}

// ---- KBE-PY-016 lingering references to destroyed entities ----------------------------------------

/// captured outputs: (line, character, container)
fn analyze_destroyed_entity_captures(lines: &[&str]) -> Vec<(usize, usize, String)> {
    let mut findings = Vec::new();
    // pass 1: container declarations (`^NAME\s*=\s*(\[\]|\{\}|set\(\))\s*$`; anchored at line start, so indented lines do not take part)
    let mut containers: HashSet<&str> = HashSet::new();
    for raw in lines {
        if let Some(name) = match_container_init(raw) {
            containers.insert(name);
        }
    }
    // pass 2: (indented) statements inside the class body store self into a container
    for (index, raw) in lines.iter().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || !raw.starts_with(' ') {
            continue;
        }
        let line_indent = indent_of(raw);
        // call branch goes first: on a hit (even with no self in the args) continue; the subscript form is not judged again
        if let Some((container, args, arg_start)) = match_container_call(trimmed, &containers) {
            if let Some(self_offset) = standalone_self_offset(args) {
                findings.push((
                    index,
                    line_indent + arg_start + self_offset,
                    container.to_string(),
                ));
            }
            continue;
        }
        if let Some((container, rhs, target_len)) = match_container_subscript(trimmed, &containers)
        {
            if let Some(self_offset) = standalone_self_offset(rhs) {
                findings.push((
                    index,
                    line_indent + target_len + self_offset,
                    container.to_string(),
                ));
            }
        }
    }
    findings
}

/// TS CONTAINER_INIT:`^([A-Za-z_]\w*)\s*=\s*(\[\]|\{\}|set\(\))\s*$`
fn match_container_init(line: &str) -> Option<&str> {
    let bytes = line.as_bytes();
    if !bytes.first().copied().is_some_and(is_word_start) {
        return None;
    }
    let mut i = 0;
    while bytes.get(i).is_some_and(|&byte| is_word(byte)) {
        i += 1;
    }
    let name = &line[..i];
    let mut i = skip_spaces(line, i);
    if bytes.get(i) != Some(&b'=') {
        return None;
    }
    i = skip_spaces(line, i + 1);
    for literal in ["[]", "{}", "set()"] {
        if line[i..].starts_with(literal) {
            let end = skip_spaces(line, i + literal.len());
            if end == line.len() {
                return Some(name);
            }
            return None;
        }
    }
    None
}

/// TS CALL_CAPTURE:`\b(\w+)\.(append|add|extend|update)\((.+)\)`(leftmost
/// candidate; the args are greedily eaten up to the last `)` in the line). Returns (container name, arg text, arg in-line column)
fn match_container_call<'a>(
    trimmed: &'a str,
    containers: &HashSet<&str>,
) -> Option<(&'a str, &'a str, usize)> {
    let bytes = trimmed.as_bytes();
    for (start, _) in trimmed.char_indices() {
        if !is_word_start(bytes[start]) || (start > 0 && is_word(bytes[start - 1])) {
            continue; // \b left boundary
        }
        let mut i = start;
        while bytes.get(i).is_some_and(|&byte| is_word(byte)) {
            i += 1;
        }
        let name = &trimmed[start..i];
        if !containers.contains(name) || bytes.get(i) != Some(&b'.') {
            continue;
        }
        i += 1;
        let method = ["append", "add", "extend", "update"]
            .into_iter()
            .find(|candidate| trimmed[i..].starts_with(candidate));
        let Some(method) = method else { continue };
        i += method.len();
        if bytes.get(i) != Some(&b'(') {
            continue;
        }
        // (.+)\) greedy: args = from after `(` to the last `)` in the line (at least 1 char required)
        let close = trimmed[i + 1..].rfind(')')? + i + 1;
        if close <= i + 1 {
            continue;
        }
        return Some((name, &trimmed[i + 1..close], i + 1));
    }
    None
}

/// TS SUBSCRIPT_CAPTURE:`\b(\w+)\[[^\]]+\]\s*=\s*(.+)`
/// returns (container name, RHS text, target expression length = RHS start - name start)
fn match_container_subscript<'a>(
    trimmed: &'a str,
    containers: &HashSet<&str>,
) -> Option<(&'a str, &'a str, usize)> {
    let bytes = trimmed.as_bytes();
    for (start, _) in trimmed.char_indices() {
        if !is_word_start(bytes[start]) || (start > 0 && is_word(bytes[start - 1])) {
            continue; // \b left boundary
        }
        let mut i = start;
        while bytes.get(i).is_some_and(|&byte| is_word(byte)) {
            i += 1;
        }
        let name = &trimmed[start..i];
        if !containers.contains(name) || bytes.get(i) != Some(&b'[') {
            continue;
        }
        let mut j = i + 1;
        while bytes.get(j).is_some_and(|&byte| byte != b']') {
            j += 1;
        }
        if bytes.get(j) != Some(&b']') || j == i + 1 {
            continue;
        }
        let mut k = skip_spaces(trimmed, j + 1);
        // `\s*=\s*` (no `[^=]` guard on `=` here; same as TS)
        if bytes.get(k) != Some(&b'=') {
            continue;
        }
        k = skip_spaces(trimmed, k + 1);
        if k >= trimmed.len() {
            continue; // (.+) at least 1 character
        }
        return Some((name, &trimmed[k..], k - start));
    }
    None
}

// ---- KBE-PY-017 redundant delTimer inside onDestroy --------------------------------------

/// outputs: (line, character, length)
fn analyze_timer_cleanup_on_destroy(lines: &[&str]) -> Vec<(usize, usize, usize)> {
    let mut findings = Vec::new();
    let mut on_destroy_indent: Option<usize> = None;
    for (index, raw) in lines.iter().enumerate() {
        let trimmed = raw.trim();
        let indent = indent_of(raw);
        if let Some(header_indent) = on_destroy_indent {
            // block closed: a non-empty line's indent returns to/falls below the method header indent
            if !trimmed.is_empty() && indent <= header_indent {
                on_destroy_indent = None;
            }
        }
        if on_destroy_indent.is_none() {
            if let Some(header_indent) = match_on_destroy_header(raw) {
                on_destroy_indent = Some(header_indent);
            }
            continue;
        }
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((at, length)) = match_del_timer_call(trimmed) {
            findings.push((index, indent + at, length));
        }
    }
    findings
}

/// TS ON_DESTROY_HEADER:`^\s*(?:async\s+)?def\s+onDestroy\s*\(\s*self\b`
fn match_on_destroy_header(line: &str) -> Option<usize> {
    let bytes = line.as_bytes();
    let mut i = skip_spaces(line, 0);
    let indent = i;
    if trimmed_prefix(line, i, "async") {
        let after = i + "async".len();
        let spaces = count_spaces(line, after);
        if spaces == 0 {
            return None; // `async\s+`: at least one whitespace required after async
        }
        i = after + spaces;
    }
    if !trimmed_prefix(line, i, "def") {
        return None;
    }
    i += "def".len();
    let spaces = count_spaces(line, i);
    if spaces == 0 {
        return None;
    }
    i += spaces;
    if !trimmed_prefix(line, i, "onDestroy") {
        return None;
    }
    i += "onDestroy".len();
    let i = skip_spaces(line, i);
    if bytes.get(i) != Some(&b'(') {
        return None;
    }
    let i = skip_spaces(line, i + 1);
    if !trimmed_prefix(line, i, "self") {
        return None;
    }
    // \b: the following character is not a word token (or is end of line)
    if bytes.get(i + "self".len()).copied().is_some_and(is_word) {
        return None;
    }
    Some(indent)
}

/// TS DEL_TIMER_CALL: first match of `\bself\.delTimer\s*\(`; returns (in-line column, match length)
fn match_del_timer_call(trimmed: &str) -> Option<(usize, usize)> {
    let bytes = trimmed.as_bytes();
    for (at, _) in trimmed.match_indices("self.delTimer") {
        if at > 0 && is_word(bytes[at - 1]) {
            continue; // \b left boundary
        }
        let mut i = at + "self.delTimer".len();
        while bytes.get(i).is_some_and(|&byte| is_js_space(byte)) {
            i += 1;
        }
        if bytes.get(i) == Some(&b'(') {
            return Some((at, i + 1 - at));
        }
    }
    None
}

// ---- small utilities ----------------------------------------------------------------

fn skip_spaces(line: &str, mut at: usize) -> usize {
    let bytes = line.as_bytes();
    while bytes.get(at).is_some_and(|&byte| is_js_space(byte)) {
        at += 1;
    }
    at
}

fn count_spaces(line: &str, at: usize) -> usize {
    skip_spaces(line, at) - at
}

/// `line[at..]` starts with `prefix` (bounds-safe; whether a word token follows the prefix is the caller's call)
fn trimmed_prefix(line: &str, at: usize, prefix: &str) -> bool {
    line[at..].starts_with(prefix)
}

/// longest ASCII word token starting at `line[at..]` (returns None when empty)
fn take_word(line: &str, at: usize) -> Option<&str> {
    let bytes = line.as_bytes();
    let mut end = at;
    while bytes.get(end).is_some_and(|&byte| is_word(byte)) {
        end += 1;
    }
    if end == at {
        return None;
    }
    Some(&line[at..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(entries: &[(&str, &[&str])]) -> HashMap<String, Vec<String>> {
        entries
            .iter()
            .map(|(name, keys)| {
                (
                    name.to_string(),
                    keys.iter().map(|key| key.to_string()).collect(),
                )
            })
            .collect()
    }

    #[test]
    fn fixed_dict_hits_subkey_and_misses_whole_assign() {
        let lines =
            split_lines("self.profile.name = 'x'\nself.profile = {}\nself.other.name = 'y'\n");
        let table = table(&[("profile", &["name"])]);
        let findings = analyze_fixed_dict_mutations(&lines, &table);
        assert_eq!(findings.len(), 1);
        let (line, character, length, property) = &findings[0];
        assert_eq!(*line, 0);
        assert_eq!(*character, 0);
        assert_eq!(*length, "self.profile.name".len());
        assert_eq!(property, "profile");
    }

    #[test]
    fn fixed_dict_handles_augmented_strings_and_deep_chain() {
        let lines = split_lines(
            "self.profile.name += 'x'\n'self.profile.name = inside string'\n# self.profile.name = comment\nself.profile.name == y\nself.profile.a.b = 1\nself.profile['slot'] = 1\n",
        );
        let table = table(&[("profile", &["name"])]);
        let findings = analyze_fixed_dict_mutations(&lines, &table);
        // deep chain and subscript hit in two places; augmented/string/comment/comparison in four places report nothing
        assert_eq!(findings.len(), 3);
        assert_eq!(findings[0].0, 0);
        assert_eq!(findings[1].0, 4);
        assert_eq!(findings[2].0, 5);
    }

    #[test]
    fn destroyed_capture_reports_append_and_skips_member_read() {
        let lines = split_lines(
            "REGISTRY = []\nCACHE = {}\nclass Avatar:\n    def register(self):\n        REGISTRY.append(self)\n        CACHE['a'] = self\n        CACHE['b'] = self.id\n",
        );
        let findings = analyze_destroyed_entity_captures(&lines);
        assert_eq!(findings.len(), 2);
        assert_eq!(findings[0].0, 4);
        assert_eq!(findings[0].2, "REGISTRY");
        assert_eq!(findings[1].0, 5);
        assert_eq!(findings[1].2, "CACHE");
    }

    #[test]
    fn timer_cleanup_reports_inside_block_only() {
        let lines = split_lines(
            "class Avatar:\n    def onDestroy(self):\n        pass\n        self.delTimer(self.tid)\n    def tick(self):\n        self.delTimer(self.tid)\n",
        );
        let findings = analyze_timer_cleanup_on_destroy(&lines);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].0, 3);
    }

    #[test]
    fn analyze_traps_params_and_items_shape() {
        let result = analyze_traps(json!({
            "text": "CACHE = []\nclass A:\n    def f(self):\n        CACHE.append(self)\n    def onDestroy(self):\n        self.delTimer(1)\n",
            "fixedDictProperties": {},
            "enabled": {"fixedDictMutation": false, "destroyedEntityReference": true, "timerCleanup": true}
        }))
        .unwrap();
        let items = result["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["code"], CODE_DESTROYED_ENTITY_REFERENCE);
        assert_eq!(items[0]["line"], 3);
        assert_eq!(items[0]["container"], "CACHE");
        assert_eq!(items[1]["code"], CODE_TIMER_CLEANUP_ON_DESTROY);
    }

    // ---- COV-005 coverage fill batch (2026-11-19): three-gate switch region + target/expression/
    // subscript key/container/header match, all rejection arms tested directly. ----

    #[test]
    fn analyze_traps_covers_all_three_gates() {
        // default enabled (all true): the fixed_dict gate enters items
        let result = analyze_traps(json!({
            "text": "self.profile.name = 'x'\n",
            "fixedDictProperties": {"profile": ["name"]}
        }))
        .unwrap();
        let items = result["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["code"], CODE_FIXED_DICT_MUTATION);
        assert_eq!(items[0]["line"], 0);
        assert_eq!(items[0]["character"], 0);
        assert_eq!(items[0]["length"], "self.profile.name".len());
        assert_eq!(items[0]["property"], "profile");
        assert!(items[0].get("container").is_none()); // skip_serializing_if takes effect
                                                      // destroyed gate off: empty items
        let off_destroyed = analyze_traps(json!({
            "text": "CACHE = []\n    CACHE.append(self)\n",
            "enabled": {"destroyedEntityReference": false}
        }))
        .unwrap();
        assert_eq!(off_destroyed["items"].as_array().unwrap().len(), 0);
        // timer gate off: empty items
        let off_timer = analyze_traps(json!({
            "text": "def onDestroy(self):\n    self.delTimer(1)\n",
            "enabled": {"timerCleanup": false}
        }))
        .unwrap();
        assert_eq!(off_timer["items"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn cov_assign_and_attr_target_reject_arms() {
        // is_assign_at `_` arm: position at end of line (None) or a non-operator byte
        assert!(!is_assign_at(b"self.a.b", 8));
        assert!(!is_assign_at(b"self.a.b;", 8));
        // attr target rejection arm
        assert!(match_attr_target("x.y.z = 1").is_none()); // does not start with self
        assert!(match_attr_target("self.profile. = 1").is_none()); // no word token after the dot
        assert!(match_attr_target("self.profile.name").is_none()); // no operator at end of line
                                                                   // take_word empty token
        assert!(take_word("  x", 0).is_none());
        assert!(take_word("= 1", 0).is_none());
    }

    #[test]
    fn cov_subscript_target_reject_arms() {
        assert!(match_subscript_target("cache['k'] = 1").is_none()); // does not start with self
        assert!(match_subscript_target("self.profile[k] = 1").is_none()); // bare subscript
        assert!(match_subscript_target("self.profile['k = 1").is_none()); // unclosed quote
        assert!(match_subscript_target("self.profile['k'x] = 1").is_none()); // non-] after the closing quote
        assert!(match_subscript_target("self.profile['k'] == 1").is_none()); // == is not assignment
    }

    #[test]
    fn cov_fixed_dict_expression_direct_arms() {
        assert_eq!(match_fixed_dict_expression("x.y = 1"), None); // does not start with self
                                                                  // no token after the dot / empty subscript group: the expression stops at the dot or `[` so `\s*=` cannot attach,
                                                                  // the regex has no alternative expression to backtrack into → the whole match fails
        assert_eq!(match_fixed_dict_expression("self.a. = 1"), None);
        assert_eq!(match_fixed_dict_expression("self.a[] = 1"), None);
        assert_eq!(match_fixed_dict_expression("self.a.b == 1"), None); // == is not assignment
    }

    #[test]
    fn cov_fixed_dict_fallback_length_and_table_miss() {
        // line 0: subscript hits but the property is not in the table → not reported;
        // line 1: the key contains ] → the expression scan gives up midway → falls back to the full length of the trimStart remainder
        let lines = split_lines("self.other['k'] = 1\nself.profile['a]b'] = 2\n");
        let table = table(&[("profile", &["a"])]);
        let findings = analyze_fixed_dict_mutations(&lines, &table);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].0, 1);
        assert_eq!(findings[0].1, 0);
        assert_eq!(findings[0].2, "self.profile['a]b'] = 2".len());
        assert_eq!(findings[0].3, "profile");
    }

    #[test]
    fn cov_subscript_key_of_dead_code_arms() {
        // dead_code face: TS `/\[['"]([^'"]+)['"]\]/` all arms expanded by hand
        assert_eq!(subscript_key_of("cache['uid']"), Some("uid".to_string()));
        assert_eq!(subscript_key_of("cache[\"uid\"]"), Some("uid".to_string()));
        assert_eq!(subscript_key_of("cache[0]"), None); // key does not start with a quote
        assert_eq!(subscript_key_of("cache['']"), None); // empty key
        assert_eq!(subscript_key_of("cache['a]"), None); // unclosed quote / non-] after it
        assert_eq!(subscript_key_of("plain"), None); // no subscript
    }

    #[test]
    fn cov_container_init_reject_arms() {
        assert_eq!(match_container_init("X = []"), Some("X")); // baseline hit
        assert_eq!(match_container_init("X = set()  "), Some("X")); // trailing whitespace OK
        assert_eq!(match_container_init("X = [] # note"), None); // trailing content after the literal
        assert_eq!(match_container_init("X = list()"), None); // no literal hit
    }

    #[test]
    fn cov_container_call_and_subscript_reject_arms() {
        let mut containers: HashSet<&str> = HashSet::new();
        containers.insert("REGISTRY");
        containers.insert("CACHE");
        // call: the method prefix hits but is not followed by '(' / empty args
        assert!(match_container_call("REGISTRY.appends(self)", &containers).is_none());
        assert!(match_container_call("REGISTRY.append()", &containers).is_none());
        let (name, args, at) = match_container_call("REGISTRY.append(self)", &containers).unwrap();
        assert_eq!((name, args, at), ("REGISTRY", "self", 16));
        // subscript: no closing ] / empty subscript / operator not = / empty RHS
        assert!(match_container_subscript("CACHE[x = 1", &containers).is_none());
        assert!(match_container_subscript("CACHE[] = 1", &containers).is_none());
        assert!(match_container_subscript("CACHE[i] += self", &containers).is_none());
        assert!(match_container_subscript("CACHE[i] =", &containers).is_none());
    }

    #[test]
    fn cov_on_destroy_header_reject_arms() {
        assert_eq!(
            match_on_destroy_header("    async def onDestroy(self):"),
            Some(4)
        );
        assert_eq!(match_on_destroy_header("asyncdef onDestroy(self):"), None); // whitespace required after async
        assert_eq!(match_on_destroy_header("defonDestroy(self):"), None); // whitespace required after def
        assert_eq!(match_on_destroy_header("def onDestroy cls):"), None); // no (
        assert_eq!(match_on_destroy_header("def onDestroy(cls):"), None); // not a _self parameter
        assert_eq!(match_on_destroy_header("def onDestroy(selfish):"), None); // word token after self
    }

    #[test]
    fn cov_del_timer_call_boundary_arms() {
        assert!(match_del_timer_call("xself.delTimer(1)").is_none()); // \b left boundary
        let (at, len) = match_del_timer_call("self.delTimer  (1)").unwrap(); // whitespace after the name
        assert_eq!(at, 0);
        assert_eq!(len, "self.delTimer  (".len());
        assert!(match_del_timer_call("self.delTimer 1").is_none()); // tail is not (
    }
}
