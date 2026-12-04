//! KBEngine shared semantic model (KSEM-BAS, design
//! docs/design/kbengine-semantic-precision-and-process-flow.md §4)。
//!
//! landing spot = within existing crate boundaries (kode-server, which already depends on kode-types/kode-index/
//! kode-parser/kode-python; no new parser is started). Rust owns semantic facts and queries,
//! TS owns document/workspace input, interaction and presentation (consumption boundary: see [`query`]).
//!
//! Modules map to todo.md atomic tasks:
//! - [`id`] BAS-03 semantic identity (stable IDs for project/asset root/entity/role/component/declaration,
//!   with same names across projects and Base/Cell never chained);
//! - [`types`] BAS-04 structured type expressions (scalar/range/alias/array/fixed dict/component/
//!   entity reference/nullable/union/unknown; field names/declaration order/source positions preserved);
//! - [`snapshot`] BAS-05 effective entity declaration snapshot (Parent/Interfaces/component expansion,
//!   with overrides and conflicts recorded; missing/cycle/multiple candidates never picks one arbitrarily);
//! - [`facts`] BAS-06 facts and diagnostic evidence (declaration facts/code derivations/unknowns/conflicts +
//!   origin paths; unknowns are never auto-promoted to errors);
//! - [`expr`] BAS-07 Python expression origins (Ruff AST attribute/subscript/call/local assignment;
//!   alias rebinding invalidates; same line ordered by column);
//! - [`store`] BAS-08 versioned query snapshots (document overlay + project generation; stale builds
//!   never overwrite newer versions; deletion/reopen clears facts; project view = deterministic fold);
//!   [`ProjectDefResolver`] is project-level def resolution (filename stem = type name);
//! - [`deps`] BAS-09 incremental dependency edges (def/types/Python/config → reverse edges to the consuming
//!   files; a single-file change invalidates only related items; cascading invalidation is bounded BFS, deletion cleans up symmetrically);
//! - [`query`] BAS-10 shared query contract (boundary between Rust fact queries and TS/LSP consumption;
//!   one structure serving hover/completion/definition/diagnostics; degraded when a service is missing).
//! - [`cell`] CELL-01/02 cellData field sets and engine builtin keys (effective Cell property table,
//!   reusing BAS-05 for inheritance/interface expansion; separate states for missing Cell script/no Cell part; builtin keys
//!   position/direction have a closed engine-sourced table; component slot expansion belongs to CELL-03).
//! - [`refs`] RPC-01..03 role-typed reference kinds/self role binding/reference alias propagation (
//!   EntityCall<class, call type> distinguished from the local Entity; the per-call-type target-face table for all seven call types,
//!   ownership/self-name gate/full face-hop matrix; ENTITYCALL field value accepts = EntityCall/None/Entity
//!   per the source; unknown classes stay unknown with no guessing; `bind_self_role` binds per face per property
//!   self.base/cell/client — the cellapp self.client=CLIENT_VIA_BASE trap is pinned down;
//!   forwarding chain = binding + face-hop composition; `AliasTable` alias propagation — rebinding shadows and never falls back to the old reference,
//!   merged divergent values become candidates with no arbitrary pick, unknowns are never guessed from same-named methods).
//! - [`dispatch`] RPC-04 method/component slot landing (only the corresponding face's Methods section is queried — remote handles
//!   facet=call-type target facet, local ref=script facet; component slot remote path looks up the component's own def
//!   module correspondence facet table, local real body=plain Python dispatch, def same-facet declaration appended;
//!   def + Python implementation dual jump, ambiguity lists all candidates; unknown class / missing facet declaration / missing slot
//!   all become Unknown with reason, never fabricated).
//! - [`callers`] RPC-07 special caller rules (EXPOSED_AND_CALLER_CHECK four contexts
//!   separated: transport/call site always per def declaration position — callerID not upstream, call site never passes it;
//!   implementation position only cellapp cell segment exposed injection has exactly one extra param; startup reconcile exposed+1
//!   upgrade/otherwise reject; base·client segment implementation+1=silent upgrade but runtime will surely TypeError;
//!   expected_arity counts per side; sharing one number across both sides always yields a false report one way).
//! - [`broadcast`] RPC-08 broadcast call semantics (allClients/otherClients receiver sets
//!   registered item by item: allClients=own client + all observer clients, otherClients=observers only
//!   can be empty, never depict as a single client; only the cellapp process has this attribute, base/client context
//!   AttributeError; broadcast only checks the client segment, component broadcast looks up the component's own def module and passes through
//!   the flag, host same-name not mixed in; client segment miss falls back to the attribute arm, snapshot missing not judged missing).
//! - [`impact`] RPC-09 RPC change impact query (method/Arg change → definite call sites/
//!   uncertain candidates/not affected three-bucket triage, over-approximation discipline prefers candidates over missed reports; index coverage state
//!   declared explicitly by the consumer, Partial/Missing does not constitute a zero-impact basis; no_impact_claim
//!   concludes only when coverage complete ∧ both lists empty — the zero-impact red line pinned on API shape).
//! - [`create_api`] CREATE-01 create API contract table (nine APIs registered item by item: signature/sync
//!   return/callback shape/callable gate/structural precondition+engine source; sync returning entity only two local
//!   APIs; callback split three=one-param entity|handle, three-param OKi, onGetCell no-param; callable gate
//!   split two=non-DBID silently ignored vs DBID family AssertionError; FromDBID failure notification
//!   not closed=None/False/silent drop three states coexist; direct-connect gate BASE/CELL distinct).
//! - [`entity_name`] CREATE-02 create API entity name resolution (literal→directory resolution+required
//!   segment check, missing segment split into engine hard gate (InNewSpace hasCell) and structural missing two tiers; prefix candidate=
//!   completion facet; dynamic name=Unknown no guessing; directory not ready=IndexMissing never judged Missing).
//! - [`create_return`] CREATE-03 create API return value inference (sync returning entity only two
//!   local createEntity, class name per entityType literal, dynamic name Unknown not fabricated;
//!   seven async API call expressions=AsyncNone never treated as local object; callback delivery facet=
//!   one-param entity|ENTITYCALL handle union, three-param Nullable entity+DBID+wasActive,
//!   cell family onGetCell surfaced; API not found=None no guessing).
//! - [`create_bind`] CREATE-04 async create callback binding (resolvable bound method/
//!   function assigns type per parameter: one-param=entity|handle union, three-param=Nullable+DBID+UINT8;
//!   failure value facet registered per family=first param None/id allocation failure single-param False/entity instantiation failure not triggered;
//!   param count wrong=ArityMismatch; dynamic callback=Unresolved no guessing; not passed=legal default;
//!   contract has no param slot=NoCallbackSlot, cell family surfaces via onGetCell).
//! - [`create_params`] CREATE-05 init param dict check (params key by key per
//!   createNamespace three-way triage: cellData special key must be dict, def property ordinary/
//!   cellData two channels, def undeclared key=dynamic setattr not blocked hint level; missing key not reported=
//!   initProperty default value fallback no required concept; literal value family comparison=static discipline hint level
//!   not an engine error prediction; directory not ready=IndexMissing never judged undeclared).
//! - [`create_target`] CREATE-06 Cell create target check (reports only statically provable
//!   role and type errors: target EntityCall role gate=cell family requires CELL/remotely family requires
//!   BASE direct connection, role not folded=Unknown not reported; spaceID existence=runtime state registered
//!   RuntimeGate not judged; inNewSpace non-int silently falls back 0/negative wraparound=hint level).
//! - [`rpcargs`] RPC-06 ordinary RPC param type check + deep-review-2 def `<Arg>` text
//!   conversion bridge (`arg_text_to_sem_type`: builtin direct map, trim both ends, with graph use
//!   `from_type_graph` recursion (alias/ARRAY/FIXED_DICT/UserType); no graph or graph missing
//!   =Unknown with original text, never default PYTHON — PYTHON accepts all picklable, defaulting to it
//!   =swallows all mismatch; explicit `<Arg>PYTHON</Arg>` is legitimate PYTHON).
//! - [`doclass`] DOCLASS-01/RUST-112 document class distinction and duplicate definition detection (Python
//!   entity script/component script/def three pools/XML corpus path discrimination; cross-file same-pool same-name def,
//!   entities.xml duplicate entry, same-file duplicate class definition three duplicate facets — report facts only, no winner
//!   selection; def property reference three-pool classification=component binding distinction, multi-pool hit ambiguity lists all).
//! - [`engine_meta`] EMETA-01/RUST-113 engine key API/callback/builtin object/constant
//!   versioned metadata layer (five seed table classes each with engine source+process facet; version match=
//!   exact string no semver guessing; external version override=OverrideSet later registered has priority, shadowed
//!   goes into shadowed fact not deleted; undeclared version no guessing — version domain override not effective,
//!   full version set as usual; not found=None never fabricated; full census belongs to pyi static template lane;
//!   capability difference category=RUST-117 consumer, key convention cap/<id>=present, cap/no/<id>=missing).
//! - [`capability`] CAP-01/RUST-117 engine version difference capability profile
//!   (caller resolves the profile once at the assembly point per declared version, then queries per capability
//!   Supported/Unsupported/Unknown, branches only on capability state — call sites never see version strings
//!   comparison, eliminating scattered if version; seed=2.5.10 empirical baseline, other version differences via
//!   OverrideSet external override supply; not found Unknown no guessing).
//! - [`rename_policy`] RENAME-01/RUST-114 symbol rename policy (ownership split three=
//!   user code changeable/engine builtin not directly changeable (RUST-113 metadata hit is contract, anchor follows
//!   detail)/managed generated artifacts not directly changeable (`<managed_dir>/stubs/` path decision takes priority over
//!   builtin name, zero-override iron rule)/not found Unknown honest; conflict precheck=reuse roots resolution facet,
//!   new name same kind occupied is a conflict fact (winner+shadowed all carried), cross-kind same name
//!   not a conflict, old name unregistered still reported not denied, old==new noop flag; def member-level conflict
//!   belongs to TS defRenamer no duplicate modeling).
//! - [`nav`] NAV-01/RUST-110 entity cross-language reversible navigation chain (entities.xml registration position →
//!   def declaration position → Python implementation position three legs, standard layout path infers leg kind; Python file reverse
//!   links back to entity; missing class not fabricate line number/unregistered not produce ghost entry/multi-root ambiguity belongs RUST-111).
//! - [`roots`] ROOTS-01/RUST-111 multi-root same-name resolution (explicit priority order=consumer supplied
//!   IDE convention, engine loads only one assets root per process no merge; per kind resolve
//!   winner+shadowed ambiguity facts, resolution determinacy "ambiguity" does not change winner; cross-category
//!   same name not mutually ambiguous; same-root duplicate definition detection belongs RUST-112 another facet).
//! - [`store`] deep-review-1 def resolution pools by reference kind (`ReferenceKind` three pools=
//!   entities/interfaces/components directory convention, engine Parent recurses per current pool;
//!   `def_kind_from_key` decides pool by path, resolve category+name double match, same-name interface/
//!   parent entity/component/entity cross-category not chained; `EntitySnapshot::build` adds own_kind,
//!   component def's parent chain goes through component pool).

pub mod broadcast;
pub mod callers;
pub mod capability;
pub mod cell;
pub mod create_api;
pub mod create_bind;
pub mod create_params;
pub mod create_return;
pub mod create_target;
pub mod deps;
pub mod dispatch;
pub mod doclass;
pub mod engine_meta;
pub mod entity_name;
pub mod expr;
pub mod facts;
pub mod id;
pub mod impact;
pub mod nav;
pub mod query;
pub mod refs;
pub mod rename_policy;
pub mod roots;
pub mod rpcargs;
pub mod rules;
pub mod snapshot;
pub mod store;
pub mod types;

pub use id::{Facet, SemId, SemKind};
pub use types::{FieldDef, SemType};
