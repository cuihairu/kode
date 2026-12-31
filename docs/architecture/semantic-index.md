# Unified semantic index architecture · ARCH-R3

**Migration plan based on `41ee78fe`.** Queries read a published workspace snapshot. Background analysis consumes file changes. A missing fact may trigger bounded local work through the scheduler. Interactive requests never wait for a full scan. Track work in [todo.md](https://github.com/cuihairu/kode/blob/main/todo.md).

## 1. Layers and dependencies

| Layer | Published data | Boundary |
| --- | --- | --- |
| L0 | Workspace, asset roots, engine version and process role | Identify each project before starting analysis or creating .kbengine. A scripts directory alone is insufficient |
| L1 | FileId, revision, text, content fingerprint and change sets | Reconcile DocumentStore, shared snapshots and Rust VFS. Open buffers win. Pin export inputs |
| L2 | Syntax, locations, imports, declarations and parse errors | Parse Python, DEF and XML once per file version and options. Exchange facts without copying whole trees across RPC |
| L3 | SymbolId, definitions, references, inheritance, dependencies and domain semantics | Preserve entities, RPC, engine APIs, config rows, constants and translations. Separate reference edges from invalidation dependencies |
| L4 | Type evidence, provenance and input versions | Publish engine and configuration facts before optional Pyrefly enrichment |
| L5 | Read-only definition, reference, type, member and value queries | Reuse TypeQueryService and specialist indexes. Pin a single generation per read |
| L6 | Editor features, diagnostics, CodeLens, MCP, views and final stubs | Keep writes behind explicit commands and ownership checks |

File snapshots move from L0 to L1, syntax moves to L2 and symbol resolution joins domain semantics at L3. IDXRECON L1–L5 remain internal Python class index version axes. L3 can serve L5 directly while L4 runs.

## 2. Existing contracts and migration

See [index ownership](./index-ownership.md), [provider inventory](./provider-data-sources.md) and [two-stage inference](../design/python-typings-strategy.md). TS, workers and Rust still share responsibilities. `41ee78fe` moved import analysis to a worker, reused method analysis within an entity and directory probes within a DEF walk, and batched generated stub reads. Cross-consumer reuse and read-only navigation still need verification.

- Preserve DocumentStore and shared file snapshots, PythonClassIndex version axes, WorkspaceIndex candidates, SemanticIndex ownership and dependency edges.
- Replace synchronous methodReturnsKey file checks in src/activate/generators.ts with dependency versions. Keep preview and export on the same published facts.
- Retain index and diagnostic coalescing, cancellation and stale-result rejection in src/backend. Coordinate them with Rust execution budgets.
- Move publication to Rust per workspace and fact family. Keep document events, cancellation, presentation and request forwarding in the extension host. Compare outputs in tests before switching each publisher. Retain rollback per feature without running two complete production pipelines.

### 2.1 Migration and acceptance

The [task ledger](https://github.com/cuihairu/kode/blob/main/todo.md) owns task IDs, dependencies and exit criteria. Milestones group deliverables, not a mandatory serial execution order.

- **M1: Baselines and tracing.** Capture results and timings before switching readers. Define a single publisher and rollback control per fact family and partition (73). Inject side effects to prove CI detects them (76). Reject late writes across every publisher switch.
- **M2: Files and parsing. M3: Read-only navigation.** Reconcile file identity, versions and cancellation budgets before publishing symbols. Use local binding tests as a reference, not a second permanent index. Define access operations and confidence on reference edges (79) before building the reverse table (33). Ship navigation independently of type enrichment. Remove synchronous generator scans as soon as signature and domain dependencies are available (47).
- **M4: Invalidation and recovery. M5: Types and read/write queries.** Verify save, restart and reconnect consistency before retiring old paths. Compare confirmed read/write sites with Shift+F12 under the same snapshot and declaration setting (90). Gate latency, memory and cancellation under load on a stable same-machine baseline (77). Faster results cannot offset incorrect answers or side effects.
- **M6: Rename and usage browsing. M7: Advanced refactoring follow-up.** F2 uses the full impact set and must pass preview and grouped undo checks (106). Data flow, safe delete, signature changes and extraction retain their task IDs but require separate review and do not block M1–M6.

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

Publish symbols and edges atomically after checking the root, role, revision and input generation. Never publish cancelled or stale results. Flag parse failures and avoid reporting obsolete ranges as current.

| Change | Recompute |
| --- | --- |
| Python edit | Local symbols and edges. Propagate changed public signatures to dependents |
| New Base method in Avatar.def followed by implementation | Bind declaration and implementation, update affected descendants, RPC uses and stubs, retire the missing-method warning |
| types.xml, alias.xml or entities.xml | Registry and dependent entities in the affected root |
| Config or translation value | Consumers of the record, including types that use literals or narrowing. Field shape changes propagate to type consumers |
| Delete, rename or buffer close | Remove old edges and reveal the latest disk text on close |
| Stub write | Update the artifact index and suppress matching self-events while retaining user edits |

Use process APIs, KBE_SYMBOLS, Engine API Catalog, DEF and config evidence first. Infer dynamic ID maps such as `dict[int, ItemConfig]` from writes and use TypedDict for known row fields. Preserve None for missing keys. Publish base facts, generate Pyrefly inputs, then merge enrichment by identity. Prefer explicit declarations and keep unknowns explicit. Final stubs never overwrite source evidence. Engine, config and localization queries remain available without Pyrefly.

## 5. Scheduling, startup and recovery

Map the existing scheduler explicitly to the proposed service priorities. P0 reserves capacity for definitions, references and completion. P1 covers active documents, hover and visible hints. P2 coalesces saves, dependency updates and diagnostics. P3 yields between inference and export batches. P4 drains idle validation and rebuild work. Carry cancellation and one deadline across queues.

Validate persisted partitions by format, workspace, asset root, role, engine, interpreter and input fingerprints. Serve the current document and compatible partitions first. Verify differences in the background. Reject only affected partitions on corruption. Build flow graphs, schemas, full dependency graphs and call graphs on demand. Warmup stage counts do not determine readiness.

Healthy runs normally. Busy throttles background work. Degraded retains compatible partitions and stops expensive retries. Recovering reconnects and replays changes. Offline exposes bounded local navigation with explicit gaps. Return to Healthy after a matching generation and successful probe. Correlate host lag, RPC duration, queue, lock, execution, serialization, budget, cancellation and active tasks without logging source or process arguments. Host lag alone cannot establish a Rust failure.

## 6. Navigation and diagnostics

Resolve the cursor by workspace, asset root, role, module, qualified name and scope. Preserve aliases, shadowing, MRO and separate DEF and Python locations. F12 reads definitions. Shift+F12 reads reverse edges including unopened files, deduplicates URI and range, and honors includeDeclaration.

Only complete queries can confirm zero matches. On a miss, schedule bounded candidate work and pin a new snapshot after publication. At deadline return verified partial results or defer with an indexing status. Keep dynamic candidates distinct. Navigation must never schedule workspace scans, Pyrefly, stub generation or diagnostic refreshes. Track URI, version and origin to distinguish initial diagnostics for a newly opened file from repeated publication.

The first implementation shares versioned function-local bindings across navigation, read/write search and F2. It handles simple, chained, destructured and augmented assignments and deletion. Dual sites count once in the total. The current limit is 65536 UTF-16 code units and 12000 lines. Without a registered Pylance extension, Kode offers local F2 in unmanaged .py files in recognized projects. Parameters, functions with nested scopes or imports, and detected dynamic access are excluded from local rename. Unified cross-file and cross-language edits remain planned.

### 6.1 General read and write references

Today `kbengine.findReferencesRW` handles KBEngine keys, DEF properties and ordinary symbols. For ordinary symbols outside the local index, src/rwReferencesCommand.ts requests references and per-file highlights. `$/kode/rwReferences` supplies name candidates with a lexical fallback. Some key sites default to read. The total now counts unique positions across groups.

L2 identifies operands and targets. L3 stores the scoped SymbolId, file version, exact range, access path, operations, source and confidence on each reverse edge. L5 filters those facts. Shift+F12 retains all references and includeDeclaration. The sidebar and QuickPick use the same service without invoking providers recursively or opening referenced documents.

| Expression | Expected classification |
| --- | --- |
| `x = y`, `a, b = pair` | Write bindings and read operands. Respect parameter, loop, comprehension, exception, with and assignment-expression scopes |
| `x += n`, `self.hp -= damage` | Read and write the target once. Read the receiver and operands |
| `self.hp = v`, `del self.hp` | Write or delete the member linked to the correct DEF property. Read self |
| `items[i] = v`, `del items[i]` | Write or delete the element. Read i and the container. Record mutation separately from rebinding |
| `data["hp"] += delta` | Read and write the resolved key. Mutate the container. Keep same-named keys on unrelated objects separate |
| `items.append(v)`, `data.update(m)` | Infer mutation only for verified type and method contracts. Names alone cannot prove effects |
| `f(arg)`, `from m import f as g` | Calls read the callee and arguments. Track imports and alias bindings separately from writes to the original |

Keep declaration, import and call roles separate from access flags. Filter by all, read, write, delete or other. Allow the write view to include labeled mutations. Dual sites appear in both groups but count once by URI and exact range. Separate uncertain lexical candidates and unknown effects. Preserve globalData, spaceData, cellData, configuration and DEF evidence. Dynamic keys do not establish writes to any particular constant. Explicit external-language adapters may use available highlights without re-entering Kode.

Extend tests/fixtures/rwReferencesParity with exact ranges, bindings, operations and confidence. Verify unopened files, unsaved changes, aliases, shadowing, roles and Pylance independence. Edits in referenced files invalidate cached views. Warm lookups and filter changes must not stat the workspace, run lexical scans, open documents or refresh diagnostics.

### 6.2 Semantic rename and refactoring

Kode currently registers KBEngineRenameProvider only for defDocumentSelector in src/activate/languageServices.ts. Preserve existing property and method renames, inheritance direction, conflict checks, version guards and resolved Python accesses and receiver calls in src/languageProviders/rename.ts.

The proposed F2 flow starts at a declaration or use. Enter a new name and confirm once. A complete safe plan returns one WorkspaceEdit for VS Code to apply and undo. Support preview and cancellation for cross-file and RPC changes. Test coexistence with Python providers and expose an explicit Kode entry point without duplicate edits.

1. Pin symbol identity, target range and input versions in prepareRename. Extend by scope from local bindings and parameters (including resolved keyword arguments) to functions, classes, module variables, members and DEF/RPC.
2. Collect all declarations, reads, writes, deletes, imports and calls regardless of the current view filter. Renaming price in `from m import price as p` preserves p. Renaming p affects only that binding. Preserve DEF restatement direction, role and ownership boundaries.
3. Check identifiers, keywords, shadowing, changed bindings including unedited references, imports, inheritance and DEF conflicts. Reject incomplete plans, required read-only edits and out-of-root changes. Exclude comments, arbitrary strings, name-only candidates, generated files, engine APIs and third-party sources. Flag reflection, persistence, protocol and external client risks. Block direct application when required edits cannot be established.
4. Deduplicate UTF-16 ranges, reject overlaps and recheck all versions, identities and original tokens before returning edits. Recompute for review or abort on drift. Respect unsaved buffers. Do not save automatically or retry individual writes after failure. Change events refresh references, types and diagnostics on apply and undo.
5. Extract a pure plan interface for impact analysis, validation and preview. Offer fixed config key rename separately only with complete static evidence. Dynamic IDs, database migration, file moves, method extraction and signature changes are outside the first F2 release.

### 6.3 Workflow targets informed by IntelliJ IDEA and PyCharm

These are proposed capabilities. Use IDEA for interaction patterns and PyCharm for Python-specific refactoring examples. Release each supported subset only after verifying it against the KBEngine demo.

| Workflow | Reuse in Kode | Target behavior |
| --- | --- | --- |
| [Find usages](https://www.jetbrains.com/help/idea/find-highlight-usages.html) and [inspect results](https://www.jetbrains.com/help/idea/find-tool-window.html) | Shift+F12, read/write tree and QuickPick | Filter by root, role, file, operation and confidence. Preview context, pin results, mark stale views and refresh explicitly |
| [Browse hierarchies](https://www.jetbrains.com/help/idea/viewing-structure-and-hierarchy-of-the-source-code.html) | Call Hierarchy, MRO lenses and implementation navigation | Switch between callers, callees and overrides. Distinguish RPC, Python, parent and interface edges. Expand one level with cycle detection |
| [Trace data flow](https://www.jetbrains.com/help/idea/analyzing-data-flow.html) | Access edges, type evidence, configuration and call graph | Trace reaching writes and downstream uses of `self.hp`. Start with assignments, branches and returns, then add proven argument, parameter and return edges. Exclude unrelated writes |
| [Context actions](https://www.jetbrains.com/help/idea/intention-actions.html) | Code actions, DEF implementation and signature checks | Offer applicable actions with previews, blocked reasons and no repeated fixes after resolution |
| [Safe delete](https://www.jetbrains.com/help/pycharm/safe-delete.html) | References, overrides, registrations and process APIs | List usage, contract and uncertainty blockers first. Only edit supported unused bindings without side effects. Engine callbacks can have zero Python callers |
| [Change signature](https://www.jetbrains.com/help/pycharm/change-signature.html?section=Windows) | DEF consistency, impact analysis and rename plan | Start with statically bound Python functions. Preview positional and keyword calls, defaults and overrides. Block unsafe evaluation reordering, unknown unpacking, decorators and external RPC protocol edits |
| [Extract](https://www.jetbrains.com/help/pycharm/extract-method.html?section=Windows), [inline](https://www.jetbrains.com/help/pycharm/inline.html) and [move](https://www.jetbrains.com/help/pycharm/move-refactorings.html?keymap=primary_default_for_windows) | Syntax, scope, access facts and edit plans | Start with pure expressions and single-exit blocks without capture. Preview import cycles, role and name conflicts before module moves |

Add a reproducible Avatar.hp scenario to a demo copy. Navigate from DEF to Python writes, filter Cell, trace damage inputs, preview F2 and undo. Exclude unrelated fields and report persistence or protocol risks. Demo evidence cannot establish external contracts.

Group 6 defines shared reference edges. Groups 15 and 16 add access classification, queries and validated edit plans. Usage browsing (group 17) belongs to M6; analysis and code transformations (groups 18–19) belong to M7. Expand graphs on demand with cancellation, pagination and explicit truncation. A filtered or paged view cannot authorize edits. Verify expected diffs, parsing, behavior and undo before enabling each change.

## 7. Performance and regression criteria

One run per stage on an expanded templates/assets demo in isolated VS Code 1.151.1 with 727 Python files, 158 DEF files and Pylance disabled. A 20 ms timer measures host lag during startup (about 12 seconds) and navigation separately. Command times are distinct. Values below are milliseconds.

| Metric | Before | First pass | Second pass |
| --- | ---: | ---: | ---: |
| Peak startup lag | 780 | 399 | 129 |
| Peak navigation lag | 380 | 86 | 73 |
| First cross-file F12 | 190 | 51 | 59 |
| First cross-file Shift+F12 | 85 | 19 | 20 |

These local observations do not establish P95. Peak navigation lag still exceeds the target. The [R2 report](https://github.com/cuihairu/kode/blob/main/docs/review/arch-r2-validation.md) used a different fixture.

Proposed warm P95 targets are 30 ms each for F12 and hover, 50 ms each for references and completion. Peak host lag targets are 50 ms during navigation and 100 ms during background indexing. Require zero navigation-triggered scans, unrelated diagnostics and stub runs, zero duplicate parses for retained identical inputs and zero auxiliary directories in unrelated workspaces.

Use seeded fixtures of 727, 3000 and 10000 Python files with and without Pylance. Separate startup, warm queries, active indexing, save bursts and recovery. Collect at least 30 valid warm requests per group. Report platform, versions, sample count, P50, P95, maximum, errors, timeouts, cancellations, result correctness and peak memory. Mark missing measurements explicitly. Time debugpy pickProcess until the list appears. Enable latency gates only after establishing a stable baseline.
