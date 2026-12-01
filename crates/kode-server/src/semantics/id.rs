//! BAS-03 semantic identity.
//!
//! Stable identity = resource root x kind x name x facet, a 4-tuple with structural equality:
//! - same name across projects (different resource roots) -> not equal (isolation);
//! - the Base method facet and the Cell method facet of the same entity -> not equal (roles are not chained);
//! - same name with different kind inside one project (entity/type/alias) -> not equal.
//!
//! The resource root reuses [`kode_vfs::store::RootId`](kode_vfs::RootId) (the identity of a workspace
//! root, allocated by the vfs); no separate project identity is invented. The distinction between runtime instances
//! and static declarations is not part of this ID (static declaration), see [`Facet`] and the snapshot's runtime instance marks.

use kode_vfs::store::RootId;

/// Semantic declaration kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SemKind {
    Entity,
    Property,
    Method,
    Type,
    Alias,
    Component,
}

impl SemKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            SemKind::Entity => "entity",
            SemKind::Property => "property",
            SemKind::Method => "method",
            SemKind::Type => "type",
            SemKind::Alias => "alias",
            SemKind::Component => "component",
        }
    }
}

/// Role facet (method table ownership; entity properties/types have no facet = None).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Facet {
    Base,
    Cell,
    Client,
}

impl Facet {
    pub fn as_str(&self) -> &'static str {
        match self {
            Facet::Base => "base",
            Facet::Cell => "cell",
            Facet::Client => "client",
        }
    }
}

/// Stable semantic ID (4-tuple; structural equality = identity equality).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SemId {
    pub root: RootId,
    pub kind: SemKind,
    pub name: String,
    /// None = no facet (entity/type/alias); Some = Base/Cell/Client method facet.
    pub facet: Option<Facet>,
}

impl SemId {
    pub fn new(root: RootId, kind: SemKind, name: impl Into<String>, facet: Option<Facet>) -> Self {
        Self {
            root,
            kind,
            name: name.into(),
            facet,
        }
    }

    pub fn entity(root: RootId, name: impl Into<String>) -> Self {
        Self::new(root, SemKind::Entity, name, None)
    }

    pub fn method(root: RootId, name: impl Into<String>, facet: Facet) -> Self {
        Self::new(root, SemKind::Method, name, Some(facet))
    }

    /// Human-readable description (for diagnostics/evidence; not an identity key).
    pub fn display(&self) -> String {
        match self.facet {
            Some(f) => format!("{}/{}.{}", self.kind.as_str(), f.as_str(), self.name),
            None => format!("{}/{}", self.kind.as_str(), self.name),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kode_vfs::store::{DocumentKey, RootId};

    fn root(n: u32) -> RootId {
        RootId(n)
    }

    #[test]
    fn same_name_cross_root_not_equal() {
        let a = SemId::entity(root(1), "Avatar");
        let b = SemId::entity(root(2), "Avatar");
        assert_ne!(a, b, "同名跨工程必须不串联(BAS-03)");
    }

    #[test]
    fn base_cell_not_equal() {
        let r = root(1);
        let base = SemId::method(r, "teleport", Facet::Base);
        let cell = SemId::method(r, "teleport", Facet::Cell);
        assert_ne!(base, cell, "Base/Cell 同名方法必须不串联(BAS-03)");
    }

    #[test]
    fn kind_isolation() {
        let r = root(1);
        assert_ne!(
            SemId::entity(r, "Foo"),
            SemId::new(r, SemKind::Type, "Foo", None)
        );
        assert_ne!(
            SemId::entity(r, "Foo"),
            SemId::new(r, SemKind::Alias, "Foo", None)
        );
    }

    #[test]
    fn same_signature_equals() {
        let r = root(7);
        assert_eq!(
            SemId::method(r, "tick", Facet::Cell),
            SemId::method(r, "tick", Facet::Cell)
        );
    }

    #[test]
    fn root_id_compatible_with_vfs_key() {
        // RootId comes from kode_vfs, DocumentKey contains the root -- comparable on the identity face.
        let r = RootId(3);
        let uri = kode_vfs::uri::CanonicalUri::from_path("defs/avatar.def");
        let _k = DocumentKey::new(r, uri);
        let id = SemId::entity(r, "Avatar");
        assert_eq!(id.kind, SemKind::Entity);
    }

    /// display face: all kinds x the two facet shapes, every as_str arm proven directly.
    #[test]
    fn display_renders_kind_and_facet_for_all_kinds() {
        let r = root(1);
        // no facet: entity/property/type/alias/component.
        assert_eq!(SemId::entity(r, "Avatar").display(), "entity/Avatar");
        assert_eq!(
            SemId::new(r, SemKind::Property, "hp", None).display(),
            "property/hp"
        );
        assert_eq!(SemId::new(r, SemKind::Type, "T", None).display(), "type/T");
        assert_eq!(
            SemId::new(r, SemKind::Alias, "A", None).display(),
            "alias/A"
        );
        assert_eq!(
            SemId::new(r, SemKind::Component, "C", None).display(),
            "component/C"
        );
        // with facet: the three Base/Cell/Client facets.
        assert_eq!(
            SemId::new(r, SemKind::Method, "m", Some(Facet::Base)).display(),
            "method/base.m"
        );
        assert_eq!(
            SemId::method(r, "tick", Facet::Cell).display(),
            "method/cell.tick"
        );
        assert_eq!(
            SemId::new(r, SemKind::Method, "go", Some(Facet::Client)).display(),
            "method/client.go"
        );
    }
}
