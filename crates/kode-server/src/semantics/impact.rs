//! RPC change impact query (KSEM-RPC-09).
//!
//! After a method/Arg change, consumers come with their own call-site index to ask "who is affected". This module
//! does only three things, all deterministic and testable:
//!
//! 1. **Triage**: split index entries into definite call sites (method name literal hit + receiver already
//!    bound to target class + reference shape resolved), uncertain candidates (dynamic method name/receiver unknown/
//!    reference unresolved/arg dynamically expanded) and unaffected (name differs or resolves to another class),
//!    never silently drop uncertain items into "unaffected";
//! 2. **Coverage declaration**: the index coverage state is explicitly given by the consumer (Complete/Partial/Missing)
//!    -- with Partial/Missing, the report **does not constitute a zero-impact conclusion**;
//! 3. **Zero-impact red line**: [`ImpactReport::no_impact_claim`] produces a conclusion only when "coverage complete AND
//!    both lists empty" -- with a missing/incomplete index, the "zero impact" statement is unavailable,
//!    the false-positive defense is in the API shape, not caller discipline.
//!
//! Classification is an **over-approximation** discipline: prefer uncertain candidates over missed reports; deep determinations like direction reachability
//! belong to RPC-05's existing surface; this batch does not re-adjudicate.

use super::id::Facet;

/// Change description.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RpcChange {
    /// Method-level change (rename/delete/whole-signature change).
    MethodChanged {
        /// Target entity class (def module name).
        class: String,
        /// Section containing the declaration (report metadata; classification is not trimmed by direction, prefer over-approximation).
        facet: Facet,
        method: String,
    },
    /// Arg position change (type change/added or removed position).
    ArgChanged {
        class: String,
        facet: Facet,
        method: String,
        /// Changed declaration position (0-based).
        position: usize,
    },
}

impl RpcChange {
    /// Target method name (shared by both states).
    pub fn method(&self) -> &str {
        match self {
            RpcChange::MethodChanged { method, .. } | RpcChange::ArgChanged { method, .. } => {
                method
            }
        }
    }

    /// Target class (shared by both states).
    pub fn class(&self) -> &str {
        match self {
            RpcChange::MethodChanged { class, .. } | RpcChange::ArgChanged { class, .. } => class,
        }
    }
}

/// Call-site index entry (consumer relays from index; resolution facts given per field, unknown = None/false).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RpcUsageSite {
    /// File containing the call (for the report).
    pub file: String,
    /// Line containing the call (for the report).
    pub line: usize,
    /// Called method name; None = dynamically assembled (getattr/string concatenation), known only at runtime.
    pub method_name: Option<String>,
    /// Entity class the receiver is bound to (def module name); None = receiver class unknown.
    /// Component broadcast surface lookup lands on the component def module; fill in the **component class name** here.
    pub receiver_class: Option<String>,
    /// Whether the reference shape is resolved (produced by RPC-01..03 consumers); false = chain unresolved.
    pub reference_resolved: bool,
    /// Whether it is a broadcast surface (allClients/otherClients).
    pub is_broadcast: bool,
    /// Whether args contain dynamic expansion (*args/**kwargs, same origin as the RPC-06 red line).
    pub has_dynamic_args: bool,
}

/// Index coverage state (explicitly declared by the consumer, not inferred by this module).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IndexCoverage {
    /// The index covers all relevant source.
    Complete,
    /// Only covers part beyond the listed scope; `uncovered` = description of the uncovered scope
    /// (unopened files/unindexed directories/index build failure reasons etc.).
    Partial { uncovered: Vec<String> },
    /// Index missing/not built -- this batch's query knows **nothing** about call sites.
    Missing,
}

/// Impact query report.
#[derive(Debug, Clone, PartialEq)]
pub struct ImpactReport {
    pub change: RpcChange,
    /// Definite call site: literal hits target method AND reference resolved AND receiver bound to target class
    /// (for ArgChanged, args contain no dynamic expansion -- unknown expansion count downgrades to uncertain).
    pub definite: Vec<RpcUsageSite>,
    /// Uncertain candidate: possibly affected but incompletely resolved (dynamic method name/receiver unknown/reference unresolved/
    /// dynamic expansion); **never silently classified as unaffected**.
    pub uncertain: Vec<RpcUsageSite>,
    /// Index coverage state (with Partial/Missing, both lists do not constitute zero-impact grounds).
    pub coverage: IndexCoverage,
}

impl ImpactReport {
    /// "Zero impact" conclusion: holds **only** when index coverage is complete and both definite/uncertain lists are empty,
    /// returns the conclusion text; otherwise None (the caller cannot get the "zero impact" statement).
    pub fn no_impact_claim(&self) -> Option<String> {
        if self.coverage != IndexCoverage::Complete {
            return None;
        }
        if self.definite.is_empty() && self.uncertain.is_empty() {
            return Some(format!(
                "索引覆盖完备,未发现调用 {}::{} 的调用点",
                self.change.class(),
                self.change.method()
            ));
        }
        None
    }

    /// Explicit note of coverage gaps (always present with Partial/Missing, None with Complete).
    pub fn coverage_notice(&self) -> Option<String> {
        match &self.coverage {
            IndexCoverage::Complete => None,
            IndexCoverage::Missing => Some(format!(
                "调用点索引缺失:本次查询对调用 {}::{} 的位置一无所知,以下列表(空也罢)不构成零影响结论",
                self.change.class(),
                self.change.method()
            )),
            IndexCoverage::Partial { uncovered } => Some(format!(
                "调用点索引不完整,未覆盖:{};以下列表不构成零影响结论",
                uncovered.join("、")
            )),
        }
    }
}

/// Single-entry triage (the atomic judgment of report construction).
///
/// Judgment order (over-approximation discipline: missed-report defense before false-positive defense):
/// 1. method name dynamic (None) -> uncertain candidate;
/// 2. method name literal differs -> unaffected (enters no list);
/// 3. reference shape unresolved -> uncertain candidate (class name untrustworthy even if given);
/// 4. receiver class unknown -> uncertain candidate;
/// 5. receiver bound to another class -> unaffected (same-named method handled by the other owner's change);
/// 6. class hit -> if ArgChanged and args dynamically expand, downgrade to uncertain; otherwise definite call site.
fn classify_site(change: &RpcChange, site: &RpcUsageSite) -> Option<SiteVerdict> {
    // 1. dynamic method name: landing point known only at runtime, keep as candidate.
    let Some(name) = &site.method_name else {
        return Some(SiteVerdict::Uncertain);
    };
    // 2. name differs: the literal has ruled it out.
    if name != change.method() {
        return None;
    }
    // 3. reference unresolved: chain incomplete, candidate.
    if !site.reference_resolved {
        return Some(SiteVerdict::Uncertain);
    }
    // 4. receiver unknown: same-class-name method may belong elsewhere, candidate.
    let Some(class) = &site.receiver_class else {
        return Some(SiteVerdict::Uncertain);
    };
    // 5. bound to another class: same-named method is not affected by this change.
    if class != change.class() {
        return None;
    }
    // 6. class hit: Arg change with dynamic expansion downgrades (arg count unknown, whether the position is passed unclear).
    match change {
        RpcChange::MethodChanged { .. } => Some(SiteVerdict::Definite),
        RpcChange::ArgChanged { .. } if site.has_dynamic_args => Some(SiteVerdict::Uncertain),
        RpcChange::ArgChanged { .. } => Some(SiteVerdict::Definite),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SiteVerdict {
    Definite,
    Uncertain,
}

/// Build the impact report (triage + coverage declaration).
pub fn impact_query(
    change: RpcChange,
    sites: &[RpcUsageSite],
    coverage: IndexCoverage,
) -> ImpactReport {
    let mut definite = Vec::new();
    let mut uncertain = Vec::new();
    for site in sites {
        match classify_site(&change, site) {
            Some(SiteVerdict::Definite) => definite.push(site.clone()),
            Some(SiteVerdict::Uncertain) => uncertain.push(site.clone()),
            None => {}
        }
    }
    ImpactReport {
        change,
        definite,
        uncertain,
        coverage,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn site(method: Option<&str>, class: Option<&str>, resolved: bool) -> RpcUsageSite {
        RpcUsageSite {
            file: "scripts/cell/Avatar.py".to_string(),
            line: 10,
            method_name: method.map(|s| s.to_string()),
            receiver_class: class.map(|s| s.to_string()),
            reference_resolved: resolved,
            is_broadcast: false,
            has_dynamic_args: false,
        }
    }

    fn change() -> RpcChange {
        RpcChange::MethodChanged {
            class: "Avatar".to_string(),
            facet: Facet::Cell,
            method: "attack".to_string(),
        }
    }

    #[test]
    fn literal_name_bound_class_is_definite() {
        let report = impact_query(
            change(),
            &[site(Some("attack"), Some("Avatar"), true)],
            IndexCoverage::Complete,
        );
        assert_eq!(report.definite.len(), 1);
        assert!(report.uncertain.is_empty());
    }

    #[test]
    fn dynamic_method_name_is_uncertain_never_dropped() {
        let report = impact_query(
            change(),
            &[site(None, Some("Avatar"), true)],
            IndexCoverage::Complete,
        );
        assert!(report.definite.is_empty());
        assert_eq!(report.uncertain.len(), 1);
    }

    #[test]
    fn different_literal_name_is_excluded_from_both_lists() {
        let report = impact_query(
            change(),
            &[site(Some("heal"), Some("Avatar"), true)],
            IndexCoverage::Complete,
        );
        assert!(report.definite.is_empty());
        assert!(report.uncertain.is_empty());
    }

    #[test]
    fn unresolved_reference_stays_uncertain_even_with_class() {
        let report = impact_query(
            change(),
            &[site(Some("attack"), Some("Avatar"), false)],
            IndexCoverage::Complete,
        );
        assert!(report.definite.is_empty());
        assert_eq!(report.uncertain.len(), 1);
    }

    #[test]
    fn unknown_receiver_is_uncertain() {
        let report = impact_query(
            change(),
            &[site(Some("attack"), None, true)],
            IndexCoverage::Complete,
        );
        assert_eq!(report.uncertain.len(), 1);
    }

    #[test]
    fn receiver_bound_to_other_class_is_excluded() {
        let report = impact_query(
            change(),
            &[site(Some("attack"), Some("Monster"), true)],
            IndexCoverage::Complete,
        );
        assert!(report.definite.is_empty());
        assert!(report.uncertain.is_empty());
    }

    #[test]
    fn broadcast_site_resolves_by_lookup_class() {
        // broadcast entries are relayed by the lookup class (component broadcast = component class name); hits are equally definite.
        let mut b = site(Some("attack"), Some("Avatar"), true);
        b.is_broadcast = true;
        let report = impact_query(change(), &[b], IndexCoverage::Complete);
        assert_eq!(report.definite.len(), 1);
    }

    #[test]
    fn arg_change_demotes_dynamic_args_to_uncertain() {
        // Arg position change with *args/**kwargs: whether that position is passed is unknowable, downgrade to uncertain.
        let arg_change = RpcChange::ArgChanged {
            class: "Avatar".to_string(),
            facet: Facet::Cell,
            method: "attack".to_string(),
            position: 1,
        };
        let mut spread = site(Some("attack"), Some("Avatar"), true);
        spread.has_dynamic_args = true;
        let plain = site(Some("attack"), Some("Avatar"), true);
        let report = impact_query(
            arg_change,
            &[spread, plain.clone()],
            IndexCoverage::Complete,
        );
        assert_eq!(report.definite.len(), 1);
        assert_eq!(report.uncertain.len(), 1);
        assert!(report.definite[0].file == plain.file && !report.definite[0].has_dynamic_args);
    }

    #[test]
    fn method_change_keeps_dynamic_args_site_definite() {
        // method-level change is not adjudicated by arg count: expanded or not, it hits the method body.
        let mut spread = site(Some("attack"), Some("Avatar"), true);
        spread.has_dynamic_args = true;
        let report = impact_query(change(), &[spread], IndexCoverage::Complete);
        assert_eq!(report.definite.len(), 1);
    }

    #[test]
    fn missing_index_never_yields_zero_impact_claim() {
        // acceptance red line: with a missing index, an empty list is **not** zero impact -- the conclusion is unavailable, an explanation is required.
        let report = impact_query(change(), &[], IndexCoverage::Missing);
        assert!(report.definite.is_empty());
        assert!(report.uncertain.is_empty());
        assert!(report.no_impact_claim().is_none());
        let notice = report.coverage_notice().unwrap();
        assert!(notice.contains("索引缺失"));
    }

    #[test]
    fn partial_coverage_notices_uncovered_scopes() {
        let report = impact_query(
            change(),
            &[site(Some("attack"), Some("Avatar"), true)],
            IndexCoverage::Partial {
                uncovered: vec!["scripts/bot/ 未索引".to_string()],
            },
        );
        assert_eq!(report.definite.len(), 1);
        let notice = report.coverage_notice().unwrap();
        assert!(notice.contains("scripts/bot/"));
        assert!(report.no_impact_claim().is_none());
    }

    #[test]
    fn complete_index_with_no_sites_yields_zero_impact_claim() {
        let report = impact_query(change(), &[], IndexCoverage::Complete);
        assert!(report.no_impact_claim().is_some());
        assert!(report.coverage_notice().is_none());
    }

    #[test]
    fn uncertain_sites_block_zero_impact_claim_even_if_complete() {
        let report = impact_query(
            change(),
            &[site(None, Some("Avatar"), true)],
            IndexCoverage::Complete,
        );
        assert!(report.no_impact_claim().is_none());
    }

    #[test]
    fn mixed_sites_partition_into_three_buckets() {
        let sites = vec![
            site(Some("attack"), Some("Avatar"), true),  // definite
            site(None, Some("Avatar"), true),            // dynamic name -> candidate
            site(Some("attack"), Some("Avatar"), false), // unresolved -> candidate
            site(Some("heal"), Some("Avatar"), true),    // different name -> unaffected
            site(Some("attack"), Some("Monster"), true), // other class -> unaffected
        ];
        let report = impact_query(change(), &sites, IndexCoverage::Complete);
        assert_eq!(report.definite.len(), 1);
        assert_eq!(report.uncertain.len(), 2);
    }
}
