# Unified semantic index architecture

**Target design · 2026-12-15**. Types and configuration values share symbol identities, snapshots and invalidation. Sections 2–7 retain existing contracts and historical measurements. See [current ownership](./index-ownership.md) and [two-stage inference](../design/python-typings-strategy.md).

## 1. Layers and dependencies

```mermaid
flowchart TD
  A["L0 Workspace, role and snapshots"] --> B["L1 Python AST, DEF and XML"]
  B --> C["L2 Symbols, imports, inheritance and reverse dependencies"]
  C --> D["L3 Entities, configuration, constants and translations"]
  D --> E["L4 Kode contracts and local inference"]
  E --> F["L4 Background Pyrefly inference"]
  D --> G["L5 Shared type and value queries"]
  E --> G
  F --> G
  G --> H["L6 Editor, diagnostics, previews and final stubs"]
```

| Layer | Owns | Implementation and migration |
| --- | --- | --- |
| L0 | Roots, roles, file revisions and text | ScanRoots, DocumentStore and Rust VFS. Editor queries use buffers. Batch export uses stable snapshots |
| L1 | Syntax and source ranges per revision | Python AST and DEF/XML parsers. Isolate malformed files |
| L2 | Symbol binding, callers and importers | WorkspaceIndex, PythonClassIndex and the dependency graph. Qualify names by role and module |
| L3 | KBEngine domain facts | EntityMappingManager, SemanticIndex, GlobalDataDictIndex and ConfigDataIndex. Share scans across schema, constants, values, foreign keys and translations |
| L4 | Expression and function inference | Kode supplies foundational stubs and immediate results. Pyrefly adds business types in the background |
| L5 | Revision checks, evidence merging and queries | The planned TypeQueryService reuses specialized indexes and exposes types, members, values and provenance |
| L6 | Presentation and export | Hover, completion, hints, definitions, diagnostics, previews, MCP and final stubs |

L0–L6 describe global dependencies. IDXRECON L1–L5 describe version propagation inside the Python class index. Its file parsing maps to global L0–L1, class graph and MRO to L2, composition roots to L2–L3, and consumer caches to L5–L6. Retain the existing revision checks, scheduler priorities and performance baselines.

**Interactive queries** read the current snapshot and may return partial evidence or a pending state. The scheduler queues missing work. Localization can travel directly from L3 through L5 to L6 with Pyrefly disabled. Providers never scan directories or spawn processes on a request.

**Updates** start at L0. Derived entries check their dependency revisions. Keep asset roots, Base and Cell modules, and buffer revisions distinct. Propagate public type changes to callers. Value and translation changes refresh dependent views only, unless a type query used that value for a Literal, narrowing or a return type.

## 2. Index data model

### 2.1 DocumentStore (src/documentStore.ts)

- Key: normalized file path; value: document snapshot { version, text line
  index, lightweight parse structure (parse result), parse status, last
  successfully parsed version }.
- Contract: parse once per version (`getOrParseDocumentSync` version axis);
  edits arriving during a parse do not overwrite the new version; open
  documents follow VS Code's in-memory text.
- Measured figure: same-version .def parse hit rate 96.1% (n=51, see
  docs/perf/final-pr2-run.txt).

### 2.2 SemanticIndex (src/semanticIndex.ts)

- Data: `SemanticEntityRegistration` (entity registrations),
  `SemanticEntityEntry` (entity entries: owner reference, def, root),
  `SemanticTypeRegistrySnapshot<T>` (type-registry snapshots),
  `EntityRecord`/`TypeRegistryRecord` internal records.
- Query APIs: resolve entity ownership per root, same-name conflict list
  (`findEntityConflicts`, winner first), type-registry snapshot reads, and the
  file-change invalidation entry `notifySemanticFilesChanged(changedFiles)`
  (returns the invalidated count).
- EntityMappingManager's queries go through its compatibility layer with the
  same ordering (no parallel index is built).

### 2.3 SemanticDependencyGraph (src/dependencyGraph.ts)

- Records: file ↔ dependency files/symbols (`DependencyRecord`); invalidation
  plan `InvalidationPlan { invalidateFiles }`.
- Rule: a single-file change → `invalidate = { that file } ∪ transitive
  dependents`, output sorted; **escalating any change into a whole-repo
  rebuild is forbidden** (`fullRebuild` always false, asserted since PR5).

### 2.4 PythonClassIndex five version axes (src/pythonClassIndex.ts)

- Per-file `revisions` Map (each file increments independently) +
  `fileCache` (version→ParsedPythonFile); composition-root derivation
  stability uses "composition-root epoch (rootsEpoch) + assignment-bridge
  fingerprint", not the per-increment generation.
- Data axes: classes / bases / methods / mro / compositionRoots invalidate
  independently; deletes/renames go through `unindexFile` for precise removal
  (scenario 6: zero stale hits after deletion).
- Composition-root cache: mtime+size fingerprint over XML/def content —
  re-derivation re-reads nothing.

### 2.5 DiagnosticScheduler (src/diagnosticScheduler.ts)

- Tasks carry document version tokens; the per-URI queue is "newest version
  wins", superseded stale tasks (`coalescedStale`) never execute; versions are
  re-checked before flush, and stale results are `staleDropped`.
- Layering: 'local' (pure text/AST) and 'semantic' (index-dependent) are
  accounted separately; per-URI keying means unrelated file changes cause zero
  tasks; same version + same diagnostics generation = zero recompute
  (`skippedCurrentVersion`).

## 3. Scope rules (multiple asset roots)

Basis: docs/review/2026-10-23-pr4-lookup-order-forensics.md (forensics +
locked tests).

1. **Root registration**: `registerRoot(normalized path)` is idempotent; the
   stable rootID = the normalized path; explicit order = registration order
   (workspace roots first, external asset roots in getIndexScanRoots
   declaration order) — query results **never depend on Map insertion order
   or OS enumeration order**.
2. **File-to-root ownership**: longest-prefix match (nested asset roots win).
3. **Scan order = registration order**: `findFilesAcrossRoots` enumerates in
   root order, so "first registration wins"-style rules are reproducible.
4. **Same-name symbol policies** (locked tests in semanticIndex.test.ts):
   - Entity-name mapping: later registration overwrites earlier (single
     winner); conflicts are fully exposed via `findEntityConflicts`, never
     silent;
   - Class name→entity and owner (kind+name) backtracking: first registration
     wins (first in registration order);
   - Python file→entity: exact owner match (case-insensitive path) → basename
     entity-name fallback → upper-layer PythonClassIndex as backstop;
   - Invalidation is root-isolated: rootB's types.xml change does not
     invalidate rootA snapshots; same-name defs across roots stay separate via
     the documentStore version axis.

## 4. Invalidation rules

| Change | Invalidation scope | Mechanism |
|---|---|---|
| Python file edit | that file's revisions+1 → classes/bases/methods/mro axes rebuilt per parse result; MRO cache cleared | documentStore version check + pythonClassIndex single-file path |
| .def / entities.xml / types.xml / alias.xml | composition-root fingerprint (mtime+size) mismatch triggers re-derivation; affected symbols adjudicated via SemanticDependencyGraph | notifySemanticFilesChanged → InvalidationPlan |
| Type-registry files | only that root's type-registry snapshot is invalidated, rebuilt keyed by (root, switch) | PR4: per-call statSync fingerprints removed; rebuilds driven only by update events |
| File delete/rename | unindexFile removes the old symbol entries precisely | Scenario 6: 11.3ms, 0 stale hits |
| Diagnostics config change | only diagnostics-related keys (enableDiagnostics/enableStructureDiagnostics/diagnostics.*) trigger cleanup (invalidateAll) or recompute; other kbengine.* changes cause 0 recomputes | extension.ts config surface + diagnosticScheduler |
| When VS Code file events are unreliable | explicit consistency-check entry (bounded rescan / manual refresh); no per-query full metadata checks | scanRoots result lifecycle cache |

## 5. Task scheduling (src/indexScheduler.ts)

- Task kinds: `initial-scan` / `single-file-update` / `dependency-update` /
  `delete-cleanup` / `full-reindex` / `non-interactive`.
- Priority (lower number first): CurrentFileLight 0 → RequestLocal 1 →
  DependencyUpdate 2 → BackgroundFull 3 → NonInteractive 4;
  `isInteractivePriority` = priority < 3.
- Mechanics:
  - same-key task merge (same URI, newest version wins; stale tasks
    cancelled/dropped);
  - interactive cooldown (interactiveCooldownMs): background full tasks yield
    to interactive tasks, chunked 16-way concurrency per chunk with
    inter-chunk preemption;
  - failure recovery: failed tasks retry and never sit in pending forever
    (locked test); staging probe failures are not cached forever;
  - status queries: `SchedulerStatus` / `SchedulerMetrics` (includes
    backgroundDelayMs);
  - activation schedules initial-scan (entity discovery) + full-reindex
    immediately (extension.ts); providers only wait for RequestLocal-level
    tasks. Since KODE-RESP-002 the python workspace discovery runs as an
    in-class generation-keyed single flight outside the scheduler (it never
    occupies the single execution slot; stale-generation results are dropped),
    so the scheduler only carries chunked parsing and single-file loads.

## 6. Data-flow example (cold-start Definition; final report U1=475.34ms)

```text
activation ─▶ scheduler queues initial-scan (entity discovery) + full-reindex (chunked background; python discovery single-flights outside the scheduler)
user's first Definition ─▶ Provider: ① static MRO hit? ② composition-root hit? ──yes──▶ answer now (no waiting)
                                        └──no──▶ RequestLocal on-demand single-file parse (query file/import candidates/same dir)
                                                 still missing ▶ re-query after background convergence (③ reverse shape)
background scan of 30,001 files continues ▶ finishes at U2=106.6s; interaction never blocked meanwhile
```

## 7. Related documents

- [Unified Python type inference](../design/python-typings-strategy.md)
- Final performance report: docs/perf/2026-final-report.md
- Baseline: docs/perf/2026-baseline.md; per-PR reports: docs/perf/2026-pr2/3/5/6-*.md
- Lookup-order forensics: docs/review/2026-10-23-pr4-lookup-order-forensics.md
- Review master doc: docs/review/2026-10-22-unified-semantic-index-refactor.md
