//! BAS-06 facts and diagnostic evidence.
//!
//! Semantic results are delivered not as "type names" or "confidence numbers" but classified by [`Origin`]:
//! - [`Origin::Declared`] declaration-certain (the engine's def/types/config schema);
//! - [`Origin::Derived`]  code-derived (with the derivation chain, sources kept step by step);
//! - [`Origin::Unknown`]  unknown (with a reason, **never auto-converted to an error** — deciding whether to report
//!   is the consumer's call under its [`Severity`] policy);
//! - [`Origin::Conflict`] conflict (all candidates kept; never picks one arbitrarily).
//!
//! Every fact carries [`Evidence`] (a source path: file + line/col + symbol path), making
//! hover/diagnostic presentations actionable jumps.

/// The source path (file + location; `line/col` 0-based, `None` = not carried).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Evidence {
    /// The path relative to the resource root (or an absolute path outside the workspace, verbatim).
    pub file: String,
    pub line: Option<usize>,
    pub col: Option<usize>,
    /// The symbol path (`Avatar/BaseMethods/teleport/Arg[0]` etc.; optional).
    pub symbol: Option<String>,
}

impl Evidence {
    pub fn new(file: impl Into<String>, line: Option<usize>, col: Option<usize>) -> Self {
        Self {
            file: file.into(),
            line,
            col,
            symbol: None,
        }
    }

    pub fn with_symbol(mut self, symbol: impl Into<String>) -> Self {
        self.symbol = Some(symbol.into());
        self
    }

    /// The human-readable location (for presentation; not an identity key).
    pub fn display(&self) -> String {
        let mut s = self.file.clone();
        if let Some(l) = self.line {
            s.push_str(&format!(":{}", l + 1));
            if let Some(c) = self.col {
                s.push_str(&format!(":{}", c + 1));
            }
        }
        if let Some(sym) = &self.symbol {
            s.push_str(&format!(" [{}]", sym));
        }
        s
    }
}

/// The source category.
#[derive(Debug, Clone, PartialEq)]
pub enum Origin {
    /// Declaration-certain (the engine's def/types/config schema).
    Declared,
    /// Code-derived: the derivation chain kept step by step (`self.r = Repo()` -> `r` -> `Repo.load` -> `DATA`).
    Derived { chain: Vec<String> },
    /// Unknown (a reason; an empty reason is allowed = simply no information).
    Unknown { reason: String },
    /// Conflict (candidate values + a reason; never picks one arbitrarily).
    Conflict {
        candidates: Vec<String>,
        reason: String,
    },
}

impl Origin {
    pub fn declared() -> Self {
        Origin::Declared
    }

    pub fn derived(chain: Vec<String>) -> Self {
        Origin::Derived { chain }
    }

    pub fn unknown(reason: impl Into<String>) -> Self {
        Origin::Unknown {
            reason: reason.into(),
        }
    }

    pub fn conflict(candidates: Vec<String>, reason: impl Into<String>) -> Self {
        Origin::Conflict {
            candidates,
            reason: reason.into(),
        }
    }

    pub fn is_unknown(&self) -> bool {
        matches!(self, Origin::Unknown { .. })
    }

    pub fn is_conflict(&self) -> bool {
        matches!(self, Origin::Conflict { .. })
    }

    /// Whether escalation to "certain error" is allowed — derived/declared yes; unknown/conflict no.
    pub fn may_be_error(&self) -> bool {
        matches!(self, Origin::Declared | Origin::Derived { .. })
    }
}

/// The diagnostic severity (the same words as kode-parser's `Severity`, **not** reusing that type, keeping
/// the semantics layer independent of the parsing layer's enum).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Severity {
    Error,
    Warning,
    Info,
}

impl Severity {
    pub fn as_str(&self) -> &'static str {
        match self {
            Severity::Error => "error",
            Severity::Warning => "warning",
            Severity::Info => "info",
        }
    }
}

/// One semantic fact.
///
/// `value` is the human-readable form (a type display/key name/candidate list); the **semantic structure** is delivered by each
/// module's own types (e.g. [`crate::semantics::SemType`]); this struct owns the evidence face.
#[derive(Debug, Clone, PartialEq)]
pub struct Fact {
    pub value: String,
    pub origin: Origin,
    pub evidence: Vec<Evidence>,
}

impl Fact {
    pub fn new(value: impl Into<String>, origin: Origin) -> Self {
        Self {
            value: value.into(),
            origin,
            evidence: Vec::new(),
        }
    }

    pub fn with_evidence(mut self, ev: Evidence) -> Self {
        self.evidence.push(ev);
        self
    }

    pub fn with_evidences(mut self, evs: impl IntoIterator<Item = Evidence>) -> Self {
        self.evidence.extend(evs);
        self
    }

    /// The fact's severity policy: declared/derived may escalate, unknown/conflict always de-escalate (design section 4:
    /// "unknown never auto-converts to an error; conflict keeps its candidates").
    pub fn severity(&self) -> Severity {
        if self.origin.may_be_error() {
            Severity::Error
        } else {
            Severity::Warning
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_never_escalates_to_error() {
        let f = Fact::new("?", Origin::unknown("no def"));
        assert_eq!(
            f.severity(),
            Severity::Warning,
            "未知不能自动转成错误(BAS-06)"
        );
        assert!(!f.origin.may_be_error());
    }

    #[test]
    fn conflict_keeps_candidates_and_does_not_pick() {
        let origin = Origin::conflict(vec!["A".into(), "B".into()], "two writers");
        let f = Fact::new("A|B", origin.clone());
        assert_eq!(f.severity(), Severity::Warning);
        match origin {
            Origin::Conflict { candidates, .. } => assert_eq!(candidates.len(), 2),
            _ => panic!("必须是 Conflict"),
        }
    }

    #[test]
    fn derived_keeps_chain() {
        let f = Fact::new(
            "DATA",
            Origin::derived(vec!["r".into(), "Repo.load".into()]),
        );
        assert_eq!(f.severity(), Severity::Error);
        match f.origin {
            Origin::Derived { chain } => assert_eq!(chain, ["r", "Repo.load"]),
            _ => panic!("必须是 Derived"),
        }
    }

    #[test]
    fn evidence_display_is_one_based() {
        let ev =
            Evidence::new("defs/avatar.def", Some(0), Some(2)).with_symbol("Avatar/Properties/hp");
        assert_eq!(ev.display(), "defs/avatar.def:1:3 [Avatar/Properties/hp]");
    }

    #[test]
    fn declared_is_error_capable() {
        let f = Fact::new("INT32", Origin::declared());
        assert_eq!(f.severity(), Severity::Error);
    }

    #[test]
    fn origin_predicates_severity_str_and_evidence_faces() {
        // The predicate face: is_unknown/is_conflict mutually exclusive, directly proven (Declared/Derived both false).
        let u = Origin::unknown("");
        assert!(u.is_unknown());
        assert!(!u.is_conflict());
        let c = Origin::conflict(vec!["A".into()], "two");
        assert!(c.is_conflict());
        assert!(!c.is_unknown());
        assert!(!Origin::declared().is_unknown());
        assert!(!Origin::derived(vec![]).is_conflict());
        // Severity::as_str's three arms.
        assert_eq!(Severity::Error.as_str(), "error");
        assert_eq!(Severity::Warning.as_str(), "warning");
        assert_eq!(Severity::Info.as_str(), "info");
        // with_evidences bulk-append + display's two faces for missing line/missing column (no line = bare file name,
        // line without column = line number only).
        let f = Fact::new("v", Origin::declared()).with_evidences([
            Evidence::new("a.def", None, None),
            Evidence::new("b.def", Some(4), None),
        ]);
        assert_eq!(f.evidence.len(), 2, "批量证据一次并入");
        assert_eq!(f.evidence[0].display(), "a.def");
        assert_eq!(f.evidence[1].display(), "b.def:5");
    }
}
