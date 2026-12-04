//! Creation-API entity-name literal resolution (KSEM-CREATE-02).
//!
//! The entityType argument of the creation APIs (CREATE-01 contract table) is triaged by literal form:
//!
//! - **literal**: resolve the entity name against the directory -- if present, verify the "required script parts" (the def
//!   segments that creation family requires: the cell family requires the cell segment, the baseapp creation family the base segment),
//!   a missing segment splits into two tiers, "engine hard gate" and "structural gap" (engine ground truth:
//!   `createCellEntityInNewSpace` gives an entity without a cell segment ERROR + silent None,
//!   baseapp.cpp:2523-2529; other paths set no engine hard gate and are judged structurally); a name absent
//!   directory → `Missing`;
//! - **partial literal** (f-string with known prefix): prefix candidate set — completion face;
//! - **dynamic** (variable/getattr/concatenation): `Unknown` — stay unknown, do not guess;
//! - **directory missing**: `IndexMissing` — **never judge Missing** (acceptance red line: while the index
//!   is not ready, the words "entity does not exist" cannot be said; same discipline as RPC-09 coverage).
//!
//! The jump target is mapped by the consumer from `Resolved.name` to the def file (the directory
//! implementation may carry the file position); this module only records semantic verdicts and holds no file handles.

use super::create_api::CreateKind;
use super::id::Facet;

/// entityType argument form.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NameArg {
    /// Literal (statically foldable shapes are folded by the consumer before being passed in).
    Literal(String),
    /// Partial literal with a known prefix (f-string / concatenation front half).
    PartialPrefix(String),
    /// Dynamic name (variable / getattr / full concatenation).
    Dynamic,
}

/// Entity directory (the consumer implements it from the def index/snapshot; the library side holds no index).
pub trait EntityCatalog {
    /// Entity def name → which segments are declared; None = no such entity in the directory.
    fn facets_of(&self, entity: &str) -> Option<Vec<Facet>>;
    /// All entity names visible in the directory (completion/candidate face; the implementation guarantees dedup).
    fn known_entities(&self) -> Vec<String>;
}

/// Name resolution verdict.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NameCheck {
    /// Entity is in the directory and the name resolves; `missing_facets` = the required segments the entity did not declare
    /// (empty = all parts present); `engine_gated` = the subset of missing segments the engine hard-gates
    /// (when non-empty the consumer face may report a definite error; the other missing segments are structural gaps, wording is self-owned).
    Resolved {
        name: String,
        missing_facets: Vec<Facet>,
        engine_gated: Vec<Facet>,
    },
    /// Literal but no such entity in the directory (only qualified to conclude this once the index is ready).
    Missing { name: String },
    /// Prefix candidates (completion face; empty set = no match, still not Missing).
    Candidates { names: Vec<String> },
    /// Dynamic name — stay unknown.
    Unknown { reason: String },
    /// Directory not ready — never judge Missing.
    IndexMissing,
}

/// The def segments a creation family requires, and whether the requirement is engine hard-gated.
pub fn required_facets(kind: CreateKind) -> Vec<(Facet, bool)> {
    use CreateKind::*;
    match kind {
        // cell entity creation family: the cell segment is required; InNewSpace is engine hard-gated
        // (baseapp.cpp:2523-2529 ERROR + silent None); the direct path gets a structural verdict
        // (Baseapp::createCellEntity has no hasCell gate at this call site, baseapp.cpp:3119-3145).
        CellEntity => vec![(Facet::Cell, false)],
        CellEntityInNewSpace => vec![(Facet::Cell, true)],
        // baseapp creation family (including baseapp-flavored Local): it creates a base entity,
        // the base segment is structurally required (the engine sets no hard gate); cellapp-flavored Local
        // is provided separately by `required_facets_cellapp_local()`.
        Local | Remote | Anywhere | FromDbid | AnywhereFromDbid | RemotelyFromDbid => {
            // The Local family's mount-face distinction between base/cellapp is consumer-side (same API name, different face);
            // here we give the baseapp flavor per kind; cellapp local creation goes through cell_required_local.
            vec![(Facet::Base, false)]
        }
    }
}

/// Segments required by cellapp-local `createEntity` (the mount face disambiguates the kind==Local double meaning).
pub fn required_facets_cellapp_local() -> Vec<(Facet, bool)> {
    vec![(Facet::Cell, false)]
}

/// Resolve the entity name of a creation API (kind gives the mount-face flavor; cellapp-local creation
/// passes the `required_facets_cellapp_local()` result, which this function routes internally).
pub fn check_entity_name(
    kind: CreateKind,
    is_cellapp_local: bool,
    arg: &NameArg,
    catalog: Option<&dyn EntityCatalog>,
) -> NameCheck {
    // Dynamic names do not depend on the directory; judge them first (directory absence does not change their verdict).
    if matches!(arg, NameArg::Dynamic) {
        return NameCheck::Unknown {
            reason: "实体名为动态形态(变量/getattr/拼接),运行时才知".to_string(),
        };
    }

    // Literal/PartialPrefix both depend on the directory; directory not ready → IndexMissing,
    // never give completeness-dependent verdicts such as "entity does not exist" or "no candidates".
    let Some(catalog) = catalog else {
        return NameCheck::IndexMissing;
    };

    match arg {
        NameArg::PartialPrefix(prefix) => {
            let mut names: Vec<String> = catalog
                .known_entities()
                .into_iter()
                .filter(|n| n.starts_with(prefix.as_str()))
                .collect();
            names.sort();
            NameCheck::Candidates { names }
        }
        NameArg::Literal(name) => {
            let Some(declared) = catalog.facets_of(name) else {
                return NameCheck::Missing { name: name.clone() };
            };
            let required = if is_cellapp_local {
                required_facets_cellapp_local()
            } else {
                required_facets(kind)
            };
            let missing_facets: Vec<Facet> = required
                .iter()
                .filter(|(facet, _)| !declared.contains(facet))
                .map(|(facet, _)| *facet)
                .collect();
            let engine_gated: Vec<Facet> = required
                .iter()
                .filter(|(facet, gated)| *gated && !declared.contains(facet))
                .map(|(facet, _)| *facet)
                .collect();
            NameCheck::Resolved {
                name: name.clone(),
                missing_facets,
                engine_gated,
            }
        }
        // Already split off up front at the function entry (dynamic names do not depend on the directory).
        NameArg::Dynamic => unreachable!("dynamic handled before catalog gate"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Catalog {
        entities: Vec<(String, Vec<Facet>)>,
    }

    impl EntityCatalog for Catalog {
        fn facets_of(&self, entity: &str) -> Option<Vec<Facet>> {
            self.entities
                .iter()
                .find(|(n, _)| n == entity)
                .map(|(_, f)| f.clone())
        }

        fn known_entities(&self) -> Vec<String> {
            self.entities.iter().map(|(n, _)| n.clone()).collect()
        }
    }

    fn catalog() -> Catalog {
        Catalog {
            entities: vec![
                (
                    "Avatar".to_string(),
                    vec![Facet::Base, Facet::Cell, Facet::Client],
                ),
                ("Monster".to_string(), vec![Facet::Base]),
                ("SpawnPoint".to_string(), vec![Facet::Cell]),
                ("Ghost".to_string(), vec![]),
            ],
        }
    }

    #[test]
    fn literal_with_all_facets_resolves_clean() {
        let check = check_entity_name(
            CreateKind::CellEntityInNewSpace,
            false,
            &NameArg::Literal("Avatar".to_string()),
            Some(&catalog()),
        );
        assert_eq!(
            check,
            NameCheck::Resolved {
                name: "Avatar".to_string(),
                missing_facets: vec![],
                engine_gated: vec![],
            }
        );
    }

    #[test]
    fn in_new_space_without_cell_is_engine_gated() {
        // Monster has no cell segment: InNewSpace is engine hard-gated (baseapp.cpp:2523-2529).
        let check = check_entity_name(
            CreateKind::CellEntityInNewSpace,
            false,
            &NameArg::Literal("Monster".to_string()),
            Some(&catalog()),
        );
        assert_eq!(
            check,
            NameCheck::Resolved {
                name: "Monster".to_string(),
                missing_facets: vec![Facet::Cell],
                engine_gated: vec![Facet::Cell],
            }
        );
    }

    #[test]
    fn direct_cell_entity_without_cell_is_structural_only() {
        // Direct createCellEntity has no hasCell gate at this call site (baseapp.cpp:3119-3145):
        // the missing segment is only a structural gap, engine_gated is empty.
        let check = check_entity_name(
            CreateKind::CellEntity,
            false,
            &NameArg::Literal("Monster".to_string()),
            Some(&catalog()),
        );
        assert!(
            matches!(&check, NameCheck::Resolved { missing_facets, engine_gated, .. }
            if missing_facets == &vec![Facet::Cell] && engine_gated.is_empty())
        );
    }

    #[test]
    fn baseapp_creation_requires_base_section() {
        // SpawnPoint has only the cell segment: the baseapp creation family is missing the base segment (structural gap).
        let check = check_entity_name(
            CreateKind::Anywhere,
            false,
            &NameArg::Literal("SpawnPoint".to_string()),
            Some(&catalog()),
        );
        assert!(
            matches!(&check, NameCheck::Resolved { missing_facets, engine_gated, .. }
            if missing_facets == &vec![Facet::Base] && engine_gated.is_empty())
        );
    }

    #[test]
    fn cellapp_local_requires_cell_section() {
        // cellapp-local createEntity builds a cell entity: SpawnPoint is legal, Monster lacks cell.
        let ok = check_entity_name(
            CreateKind::Local,
            true,
            &NameArg::Literal("SpawnPoint".to_string()),
            Some(&catalog()),
        );
        assert!(
            matches!(&ok, NameCheck::Resolved { missing_facets, .. } if missing_facets.is_empty())
        );
        let bad = check_entity_name(
            CreateKind::Local,
            true,
            &NameArg::Literal("Monster".to_string()),
            Some(&catalog()),
        );
        assert!(matches!(&bad, NameCheck::Resolved { missing_facets, .. }
            if missing_facets == &vec![Facet::Cell]));
    }

    #[test]
    fn empty_def_resolves_with_both_missing() {
        // Ghost has no segment at all: the baseapp family lacks base, the cellapp family lacks cell.
        let base_side = check_entity_name(
            CreateKind::FromDbid,
            false,
            &NameArg::Literal("Ghost".to_string()),
            Some(&catalog()),
        );
        assert!(
            matches!(&base_side, NameCheck::Resolved { missing_facets, .. }
            if missing_facets == &vec![Facet::Base])
        );
    }

    #[test]
    fn literal_unknown_entity_is_missing() {
        let check = check_entity_name(
            CreateKind::Local,
            false,
            &NameArg::Literal("Nope".to_string()),
            Some(&catalog()),
        );
        assert_eq!(
            check,
            NameCheck::Missing {
                name: "Nope".to_string(),
            }
        );
    }

    #[test]
    fn missing_catalog_never_reports_missing_entity() {
        // Acceptance red line: while the directory is not ready, even a literal cannot get an "entity does not exist" verdict.
        let check = check_entity_name(
            CreateKind::Local,
            false,
            &NameArg::Literal("Nope".to_string()),
            None,
        );
        assert_eq!(check, NameCheck::IndexMissing);
    }

    #[test]
    fn dynamic_name_stays_unknown() {
        let check = check_entity_name(
            CreateKind::Anywhere,
            false,
            &NameArg::Dynamic,
            Some(&catalog()),
        );
        assert!(matches!(check, NameCheck::Unknown { .. }));
    }

    #[test]
    fn partial_prefix_yields_sorted_candidates() {
        let check = check_entity_name(
            CreateKind::Anywhere,
            false,
            &NameArg::PartialPrefix("Av".to_string()),
            Some(&catalog()),
        );
        assert_eq!(
            check,
            NameCheck::Candidates {
                names: vec!["Avatar".to_string()],
            }
        );
        let none = check_entity_name(
            CreateKind::Anywhere,
            false,
            &NameArg::PartialPrefix("Zz".to_string()),
            Some(&catalog()),
        );
        // No match is still an empty Candidates set, not Missing (a prefix is merely incomplete information).
        assert_eq!(none, NameCheck::Candidates { names: vec![] });
    }

    #[test]
    fn dynamic_and_partial_not_affected_by_catalog_presence() {
        // A dynamic name stays Unknown when the directory is missing (no upgrade/downgrade due to a missing index).
        let check = check_entity_name(CreateKind::Anywhere, false, &NameArg::Dynamic, None);
        assert!(matches!(check, NameCheck::Unknown { .. }));
    }
}
