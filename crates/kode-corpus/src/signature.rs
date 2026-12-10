//! IDXRECON-16: the one "L2 structural signature" definition, shared by both
//! index tracks.
//!
//! TS `PythonClassIndex.commitParsedFile` classifies an edit as Identical /
//! BodyOnly / Signature from its own parse product (classes / bases / methods /
//! imports). This module is the Rust lane of the same definition: one parsed
//! product -> signature facts -> verdict. `tests/l2_signature_parity.rs` runs it
//! on the same bytes TS committed to `tests/fixtures/l2-signature/cases.json`
//! and requires the same verdict case by case (no second hash per track).
//!
//! Signature facts (a change to any one = `signature`):
//! - `.py`: class set per file (own name + qualified name, order kept) and
//!   per class the base list and the method name -> (line, character) map;
//!   plus the import binding table (binding -> module / symbol).
//! - non-`.py` (`.def` body / entities.xml): the symbol records (name, kind,
//!   line, facet, detail) and the `.def` entity parent.
//!
//! Position rules follow the TS parser contract (0-based lines, UTF-16
//! columns; a method's character is the column of its method name), so
//! `def m` -> `async def m` at the same indent is `signature` on both tracks.

use std::collections::BTreeMap;

use kode_index::symbol::{extract_records, SymbolRecord};
use kode_parser::dep::{file_kind_of_uri, key_for};
use kode_parser::model::{parse_def, parse_entities};
use kode_parser::{FileKind, ParseRegistry, ParsedUnit};
use kode_vfs::store::RootId;

use crate::symbols::{parse_python_module, PythonModule};

/// The three verdicts (same table as `kode_index::ChangeCategory`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum L2Verdict {
    Identical,
    BodyOnly,
    Signature,
}

impl L2Verdict {
    pub fn as_str(self) -> &'static str {
        match self {
            L2Verdict::Identical => "identical",
            L2Verdict::BodyOnly => "body-only",
            L2Verdict::Signature => "signature",
        }
    }
}

/// Signature facts of one parsed file, independent of the track holding them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct L2Facts {
    /// `.py`: ordered (name, qualified name, bases, methods in source order).
    pub classes: Vec<L2Class>,
    /// `.py`: binding -> "module|symbol"; non-`.py`: empty.
    pub imports: BTreeMap<String, String>,
    /// non-`.py`: symbol records in document order.
    pub records: Vec<SymbolRecord>,
    /// non-`.py` `.def`: entity parent.
    pub parent: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct L2Class {
    pub name: String,
    pub qualified_name: String,
    pub bases: Vec<String>,
    /// (method name, line, character) in source order.
    pub methods: Vec<(String, usize, usize)>,
}

impl L2Facts {
    /// Facts of a `.py` module (order kept: a reorder is a signature change).
    pub fn from_python(module: &PythonModule) -> L2Facts {
        let classes = module
            .classes
            .iter()
            .map(|class| {
                // `MethodSymbol.class` holds the class name, not the qualified name
                let methods = module
                    .methods
                    .iter()
                    .filter(|method| method.class == class.name)
                    .map(|method| (method.name.clone(), method.line, method.character))
                    .collect();
                L2Class {
                    name: class.name.clone(),
                    qualified_name: class.qualified_name.clone(),
                    bases: class.bases.clone(),
                    methods,
                }
            })
            .collect();
        let imports = module
            .imports
            .iter()
            .map(|import| {
                (
                    import.binding.clone(),
                    format!("{}|{}", import.module, import.symbol.clone().unwrap_or_default()),
                )
            })
            .collect();
        L2Facts { classes, imports, records: Vec::new(), parent: None }
    }

    /// Facts of a `.def` / entities.xml document through the index's own
    /// record extractor (the exact records the Rust track compares).
    pub fn from_non_python(uri: &str, text: &str) -> L2Facts {
        let key = key_for(RootId(0), uri);
        let kind = file_kind_of_uri(&key.uri);
        let mut registry = ParseRegistry::new();
        registry.update(key.clone(), text);
        let unit = match kind {
            FileKind::Def => ParsedUnit::Def(parse_def(text)),
            FileKind::Entities => ParsedUnit::Entities(parse_entities(text)),
            _ => {
                return L2Facts::default();
            }
        };
        let (records, declaration) = extract_records(&key, &unit);
        L2Facts { classes: Vec::new(), imports: BTreeMap::new(), records, parent: declaration.and_then(|(_, p)| p) }
    }
}

/// Same-bytes shortcut: text unchanged = `identical`.
pub fn classify(identical: bool, before: &L2Facts, after: &L2Facts) -> L2Verdict {
    if identical {
        L2Verdict::Identical
    } else if before == after {
        L2Verdict::BodyOnly
    } else {
        L2Verdict::Signature
    }
}

/// Classify a `.py` edit from before/after source text.
pub fn classify_python(before: &str, after: &str) -> L2Verdict {
    if before == after {
        return L2Verdict::Identical;
    }
    classify(false, &L2Facts::from_python(&parse_python_module(before)), &L2Facts::from_python(&parse_python_module(after)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_body_only_keeps_signature() {
        let before = "class A(object):\n    def run(self):\n        return 1\n";
        let after = "class A:\n    def run(self):\n        x = 2\n        return x\n";
        assert_eq!(classify_python(before, after), L2Verdict::BodyOnly);
    }

    #[test]
    fn python_signature_moves() {
        let before = "class A:\n    def run(self):\n        pass\n";
        let moved = "class A:\n\n    def run(self):\n        pass\n";
        let renamed = "class A:\n    def walk(self):\n        pass\n";
        assert_eq!(classify_python(before, moved), L2Verdict::Signature);
        assert_eq!(classify_python(before, renamed), L2Verdict::Signature);
        assert_eq!(classify_python(before, before), L2Verdict::Identical);
    }

    #[test]
    fn def_facts_carry_records_and_parent() {
        let def = "<root>\n  <Properties>\n    <hp>\n      <Type> INT32 </Type>\n    </hp>\n  </Properties>\n</root>\n";
        let facts = L2Facts::from_non_python("/p/scripts/entity_defs/Avatar.def", def);
        assert!(facts.records.iter().any(|r| r.name == "Avatar"));
        assert!(facts.records.iter().any(|r| r.name == "hp"));
    }
}
