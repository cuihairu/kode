# Unified Python inference and configuration value hints

**Decision · 2026-12-15**. This replaces RUST-157 and the earlier single-stage diagram. The design preserves engine API lookup, prepares configuration contracts before Pyrefly, and makes translation hints independent of the external tool. The implementation notes below distinguish existing behavior from planned work.

## 1. Two-stage inference

```mermaid
flowchart TD
  S["Snapshot, syntax, scopes and dependencies"] --> K["Existing engine APIs and process types"]
  S --> D["DEF, types.xml, entities and shared data"]
  S --> C["Schemas, constants, values and references"]
  K --> A["Stage 1: Kode foundation snapshot"]
  D --> A
  C --> A
  A --> P["Publish contracts by workspace and role"]
  P --> B["Stage 2: Pyrefly stubgen"]
  B --> V["Validate output, bind symbols and reject stale results"]
  V --> Q["Unified type and value queries"]
  A --> Q
  C --> Q
  Q --> H["Hover, completion, hints, diagnostics and navigation"]
  Q --> O["Preview, final stubs and MCP"]
```

**Stage 1** groups inputs by workspace, asset root and process. Read engine metadata, DEF and configuration concurrently. A configuration service owns discovery, schema merging and publication. Diagnostics subscribe to it. Local inference can answer unsaved edits immediately. Defer fields that need business logic so the foundation never waits for Pyrefly.

**Readiness** requires a state for each required input. Ready or absent configuration permits progress. Record disabled inputs explicitly. On failure retain independent facts and mark missing sources. Never cache a partial result as complete. Discard cancelled or stale work. Startup, manual refresh and file events share the same scheduler. Interactive requests never wait for bulk analysis.

**Stage 2** analyzes real scripts by role using foundational search paths. Write to managed `stubs/generated/`. Exclude prior business output and final stubs from the next input. Validate exit status, expected files, revision, module ownership and quality before publishing a batch. A failed batch cannot replace other roles. Kode queries remain available when Pyrefly is missing, incompatible or disabled.

**Current implementation**. `src/activate/generators.ts` prepares engine, custom and entity stubs before starting Pyrefly. `src/activate/diagnostics.ts` scans configuration independently, so ordering is not guaranteed. `src/inferPipeline.ts` fingerprints script roots and batches by role. `src/inferredMirrorLookup.ts` checks dirty buffers and timestamps. `src/backend/inferredEnrichment.ts` filters imprecise annotations. Shared queries, precise cross-file invalidation and translation hints are planned.

## 2. Preserve engine API lookup

L3 of the [semantic index](../architecture/semantic-index.md) adapts existing facts. Keep role visibility from `typings/process-api.json` and `typings/<role>/KBEngine/`. The curated `KBE_SYMBOLS` subset in `src/kbeModuleIndex.ts` supplements documentation and compatibility aliases. Known roles use `processApiSymbols` and `filterKbeSymbols`. Preserve parameters, returns, documentation, source locations, the `kbe-stub` virtual document and version metadata from `src/backend/engineApiMetadata.ts`. Common scripts keep shared visibility.

| Event | Refresh | Preserve |
| --- | --- | --- |
| Translation, locale or ordinary value edit | Affected records and visible hints | Engine APIs, role stubs and unrelated types |
| Config field type, DEF property or business return change | Relevant contracts and reverse dependencies | Engine catalog, aliases, docs and unrelated roles |
| Engine root, version, role or manifest change | Affected engine views and callers | Other workspaces and unaffected roles |

Engine identity includes workspace, engine root, version, role and manifest fingerprint. Exclude translation and business generation counters. Preserve per-role `executionEnvironments` and the isolated `stubs/_shared`. Reject generated modules that shadow `KBEngine`, shared packages or foundational entity stubs. Report user path conflicts without replacing them. Compare completion, hover, signatures and F12 before and after migration. Keep Base-only symbols out of Cell and retain existing engine lookup if the new service fails.

See [engine API coverage gaps](./engine-api-coverage.md). All 502 role lookups succeeded. Enrich the 78 distinct uncurated names without changing role-specific signatures.

## 3. Pyrefly inputs and evidence

### Rust and TypeScript shadow comparison for same-file return facts

The first migrated same-file Python return-annotation face keeps Rust as the selected extraction result whenever its complete response validates; an unavailable or malformed Rust response falls back to cooperative TypeScript extraction. In `shadow` mode, the already-obtained Rust response is compared with the TypeScript result and recorded in the existing shadow diff log under `$/kode/python/returnAnnotations`. This reuses the Rust response and does not issue a second RPC.

Before comparison, imports are converted from maps/arrays to arrays sorted by local binding and target, avoiding ordering-only differences. Return facts retain source order because first-definition-wins is semantic; local assignment calls retain line order. The comparison includes annotation facts, from-import bindings, bare-import receivers, and single-hop local assignment calls. It never replaces the selected result and cannot affect the TS fallback. The initial implementation has no URI attribution because the cold-build caller currently passes source text without its file path.

Windows, Pyrefly 1.5.2, Python target 3.7. A fixture imported `Avatar` from `entity_types` with `get_ids() -> list[int]`. The five functions below lack explicit return annotations. An explicitly annotated control is excluded.

| Extra arguments | Resolved | Observation |
| --- | --- | --- |
| None | 0/5 | All five returned `Incomplete` |
| `--check-unannotated-defs=true` | 0/5 | Checking bodies alone was insufficient |
| `--infer-return-types checked` | 2/5 | The entity call and string comprehension succeeded |
| Both | 4/5 | Literal list, local call, entity call and string comprehension succeeded. Empty list followed by `append(1)` stayed `Incomplete` |

The four groups were rerun on Windows with Pyrefly 1.5.2 and Python target 3.7. The `explicit_control` annotation stayed `list[int]` in every group and is excluded from the five-function count. Reproducible source is in [`tests/fixtures/pyrefly-return-inference/sample.py`](https://github.com/cuihairu/kode/blob/main/tests/fixtures/pyrefly-return-inference/sample.py), with the base declaration in `entity_types.pyi`. The LF-normalized source SHA-256 is `b0c861c94ca500e2277ca5fa46ad97a179fe5f8e30b5d2db31348e3c87617790`. The infer-only result is corrected from the earlier 1/5 record because the string comprehension also resolved to `list[str]`. Production probes capabilities per binary; verify inference results against actual projects. Repeat search paths for each role. The planned invocation is shown across lines for readability.

The [`pyrefly-business-import`](https://github.com/cuihairu/kode/tree/main/tests/fixtures/pyrefly-business-import) fixture checks the business import forms `from config.GameTables import GAME_ITEMS` and `from Avatar import Avatar`. With Pyrefly 1.5.2 and Python target 3.7, the existing `scripts/base` + `scripts` paths left the config field `Incomplete` while the entity method call inferred `list[int]`; adding `scripts/data` inferred the field as `int`. `runInfer` now passes `scripts/data` when that directory exists. Stubgen targets still come only from original scripts sources; `.kbengine/stubs/generated` remains the output location and previous generated files are not target inputs.

Batch success is verified against the exact .py to .pyi mapping under each role's output directory. A zero exit is rejected when an expected stub is absent, lands under another role, or predates the current batch/source; failed batches do not update the complete cache fingerprint.

Generated business stubs remain source-mapped hint candidates and never enter Python import search paths. Declarations bind one-to-one by scope/name; `Incomplete`, `Any`, and `Unknown` are discarded. Each role writes to its own output tree, so a failed batch does not block another role.

Pyrefly candidates are published into `TypeQueryService` under workspace/assets root, process, module and qualified symbol. Dirty documents are rejected. Python document edits invalidate the workspace generation immediately; only a successful role batch or a verified cache hit re-enables disk candidates, so changed dependencies cannot keep serving the previous fact.

`TypeQueryService` also records directed symbol dependencies with reverse caller lookup. Removing a renamed/deleted symbol clears its incident edges and evicts dependent facts; workspace removal is scoped by normalized root.

Inference cache inputs separate per-module type signatures from ordinary source values. Assignments such as `PRICE = 100` and `PRICE = 200` share a signature, while `PRICE = '200'` changes it. Explicit `Literal[...]` values remain signature-sensitive and are tracked in a separate literal fingerprint. Background runs compare signatures per source file and call stubgen only for changed modules; unaffected generated stub files retain their timestamps. The existing debounce scheduler folds save bursts together and runs one latest-state follow-up if a save arrives during an active batch. Tool, configuration, and foundational stub changes still invalidate the full scripts root. Malformed Python is hashed conservatively so parsing uncertainty cannot hide a type change.

Each changed-module batch recomputes generated stub signatures until they stop changing. Repeated signatures are treated as a cycle; each batch is limited to three rounds and 60 seconds, including a process-level timeout. Cycle, timeout, and round-limit exits are recorded and fail the batch so the incomplete result cannot enter the complete cache.

Function body return analysis continues to use `functionReturnBodyInference`; `functionBodyTypeAdapter` converts its annotation and return-site evidence into the shared recursive `TypeFact` and queries it through `TypeQueryService`. An unresolved body remains a cache miss. The existing list mutation, nested tuple, and explicit `None` behavior is preserved.

Body lookup is fenced by the full qualified symbol inside its module and process identity. Two same-named methods are resolved by class scope; builtin identities and unresolved receivers cannot fall back to a same-named local function. Ambiguous legacy name-only lookup returns no result.

Local return values use writes from the current function only. A later unconditional assignment replaces prior state; assignments across a complete `if/else` are unioned, while an uninitialized path stays unresolved. Mutations such as a conditional `append` contribute their element type without assuming that the branch executes.

Cross-module function calls use explicit import bindings (including aliases) and a module provider. A candidate is accepted only when workspace, assets root and process role match. The caller-to-callee edge is recorded in `TypeQueryService`; a repeated key in the active traversal ends the import cycle as unresolved. Ambiguous or missing modules remain misses.

Local-return Hover now stores its result as a versioned `TypeFact` in the same query service. Its key includes the source-buffer hash, so unsaved edits are authoritative and reopening a changed buffer cannot reuse an old result. The resolver continues to run when Pyrefly generation is disabled; evidence records the inferred source location and the Hover shows it.

```text
pyrefly stubgen --python-version <version> --include-private
  --check-unannotated-defs=true --infer-return-types checked
  --search-path <role-stubs> --search-path <shared-stubs>
  --search-path <scripts> --output-dir <managed-batch> <source-files>
```

Keep `stubgen` writes inside the managed directory. `infer` may edit source, and `infer --dry-run` only reported counts in this experiment. Log fallback for unsupported flags. Include effective arguments and binary version in cache keys. A zero exit code cannot establish coverage when files are absent, stale or contain only `Incomplete`.

## 4. Query and type model

A query identifies the workspace root, process role, module, qualified symbol, document version and expression position. Resolve imports, receivers and inheritance before following a call. Method names alone cannot identify a callee. Resolve Base and Cell implementations separately.

Results carry source locations, dependency versions and reasons for uncertainty. The following draft illustrates the recursive type model.

```ts
type Type =
  | { kind: 'scalar'; name: 'int' | 'float' | 'str' | 'bool' | 'bytes' }
  | { kind: 'none' | 'any' }
  | { kind: 'unknown'; reason: string }
  | { kind: 'list' | 'set'; element: Type }
  | { kind: 'tuple'; elements: Type[]; variadic: boolean }
  | { kind: 'dict'; key: Type; value: Type }
  | { kind: 'record'; fields: Record<string, { type: Type; required: boolean }> }
  | { kind: 'named'; symbolId: string; args: Type[] }
  | { kind: 'union'; members: Type[] }
```

- A resolved DEF `<ReturnType>` takes precedence over a Python return annotation, followed by body inference. Ordinary functions start with their explicit annotations. Record both locations for conflicts.
- Use `None` for a known absence of a value, explicit null or reachable fallthrough. Preserve explicit `Any`. Record ambiguity, recursion and exhausted budgets as unknowns.
- Preserve the container when its element is unknown. An empty list starts without element evidence. Emit `list[Any]` only if writes provide no further information. A value of unresolved type becomes `Any` in a stub and does not count as precise coverage.
- Merge reachable branches and deduplicate unions. Missing fields and nullable fields are distinct. The renderer selects imports and syntax for the target Python version.

## 5. From a return statement to a caller

```python
def get_ids(self):
    ids = []
    for item in self.getItems():
        ids.append(item["itemId"])
    return ids

names = [str(i) for i in self.get_ids()]
```

Given `getItems() -> list[Item]` and an integer `itemId` field, iteration binds `item` to `Item`. Appending the field makes `ids` a `list[int]`. The caller receives that same type. The comprehension evaluates `str(i)` in its own scope, producing `list[str]`.

| Case | Rule |
| --- | --- |
| Literals | Recurse through elements, keys and values. Preserve tuple positions and length. Emit `tuple[int, str]` for `return 1, "a"` |
| Locals | Track reaching writes, replace prior values on reassignment and merge branches. Isolate nested scopes |
| Mutations | Add one element for `append` and `insert`. Extract iterable elements for `extend`. Merge keys and values separately for `dict.update` |
| Comprehensions and builtins | Bind the iteration variable before evaluating the output. Check shadowing before using signatures for `list`, `sorted`, `range` and `zip` |
| Calls | Follow the resolved symbol and record dependency edges. Bound recursion and report why inference stopped |

## 6. Configuration and stub ownership

Combine literal evidence with `kbengine.configData.schemas` in a schema keyed by module and binding. Preserve key type, row fields and provenance. Explicit declarations override matching fields only. Union observed field types and mark missing keys as optional.

Render dictionary records as `TypedDict`. Bind manager overloads and methods to their actual module and runtime interface. A standalone `config_gen.pyi` cannot type an unrelated same-named object. Verify the consumer import. A `source` comment alone does not establish spreadsheet ingestion.

Keep engine, process, entity and custom type stubs. Isolate process-specific `extraPaths` and preserve user JSONC, explicit paths and Python version. Exclude Pyrefly output in `.kbengine/stubs/generated/` from subsequent source scans. Analyze scripts in place without mirroring the source tree. Refresh sibling configuration stubs only when their generated checksum matches. Preserve edited and unmarked files.

## 7. Constants, configuration values and localization

One scan produces five queryable facts. Share parsed files and dependency edges.

| Fact | Identity and payload |
| --- | --- |
| Constant | Qualified symbol → literal, alias target and definition span. Stop at cycles and dynamic expressions |
| Schema | Module and table binding → key type, fields, optionality and provenance. Override only declared fields |
| Value | Workspace, table, typed key and field path → static value and range. Keep integer `1` distinct from string `"1"` |
| Reference | Constant, qualified argument position or field → target table and field. Record reverse edges, cycles and ambiguity |
| Translation | Table, ID and locale → text, placeholders and location. Game language is independent of editor locale |

Start with Python configuration and statically known constants. Parse without executing project code. Direct Excel and JSON readers and arbitrary runtime loaders require separate decisions. Names and signatures in this example are illustrative.

```python
# i18n.py
GOLD_NOT_ENOUGH = 10001

# Language.py
LANGUAGE = {10001: {"zh_CN": "金币不足", "en_US": "Insufficient gold"}}

# Avatar.py
from common import i18n
self.sendError(i18n.GOLD_NOT_ENOUGH)
self.addGold(10001)
```

Display **金币不足** next to the constant for Chinese. Hover shows the ID, translations, definition and record, with separate navigation targets. Visible-range hints never modify the document. Suppress hints for `addGold(10001)`. Show one for `sendError(10001)` only with a verified receiver and argument binding.

1. Resolve the qualified symbol or field before reading the value. Follow imports, aliases and unambiguous local assignments. Suppress hints when reaching values disagree.
2. Follow declared relations such as `ITEMS[1001].nameId → LANGUAGE[20001]`. A number, short method name or field suffix alone cannot identify a table.
3. Use the selected locale, then a labeled explicit fallback. Keep the ID when both are missing. Do not choose arbitrary winners for duplicate keys, cycles or dynamic IDs.
4. Truncate long inline text and retain full hover text. Substitute only known static arguments with a recognized placeholder syntax. Preserve dynamic placeholders and render plain text.
5. Diagnose missing IDs, duplicate keys, missing translations and placeholder mismatches separately. Require a complete bound table before reporting missing keys. Dynamic uses prevent reliable unused-entry deletion.

Source paths, names, locale columns, fallback order, formatting conventions and manager methods require project examples. No new VS Code setting ships with this design. Items, skills, quests and maps can reuse the same reference queries.

## 8. Merging, invalidation and acceptance

`TypeQueryService` exposes scoped and versioned symbol, expression, return, member, iterable, constant and provenance queries. Keep contracts, inferred candidates and presentation distinct. Record dependencies, revisions and reasons. Never bind an ambiguous receiver by short name.

| Evidence | Result |
| --- | --- |
| DEF conflicts with an implementation annotation | Use the resolved engine contract and record both locations. Keep ordinary Python annotations authoritative |
| Kode inferred `list[Any]`, Pyrefly reports `list[Item]` | Refine an unknown element only. Preserve explicitly declared `Any` |
| Known `list[Item]`, external `Incomplete` | Keep the precise result and prevent weak stubs from hiding source |
| Incompatible precise candidates | Retain both origins. Prefer authoritative declarations or report ambiguity independently of arrival order |

Scope caches by workspace, asset root, role, module, symbol, source revision, engine and tool versions, configuration and input dependencies. Disk results cannot replace dirty buffers. Retract bindings and reverse edges on deletion, rename or configuration changes. Recheck revisions before publishing.

- **Value edits** such as a price changing from 100 to 200 or a translation edit update dependent views. Skip business inference unless a type query depends on that literal.
- **Shape edits** such as `price: int` becoming `str` invalidate dependent field queries and modules. Propagate only changed public signatures.
- **Bounded refinement** runs only for new public evidence. Stop on stable signatures, cycle, time or iteration limits. Keep final outputs out of foundational discovery.
- **Migration** moves reusable queries to Rust while TypeScript owns interaction and rendering. Compare types, provenance, process boundaries and unknown reasons in `shadow` mode. Retain fallback until parity is established.

Verify real imports, Pyright results, editor hints and invalidation scope. Measure cold startup, single-file saves, language switching and schema edits. Record latency, reanalyzed files and discarded stale replies. See KAPI, KTYPE and KVAL in the repository's `todo.md`.

Return type inlay hints and Hover share the `TypeFact` from `queryPyreflyTypeFact`, resolved with the same symbol key and current version. The generated-stub/source diff still locates the hint. An existing source return annotation produces no hint. Unknown, Any and Incomplete results stay hidden. Parameter and variable hints still come from mirror diffs and require separate migration acceptance.

Iterable member completion accepts only definite single-element container facts such as list[Item]. For items[0]., it queries the local producer function through the shared type query and lists annotated fields and methods only when Item has one declaration in the current file. Unknown/Any, ambiguous unions, dynamic indices, missing producers or missing class declarations produce no inferred candidates; items.member is not treated as element access.

Entity and mailbox methods share a versioned TypeFact snapshot keyed by workspace, assets root, process, `entity_types` module and qualified entity method. Each method distinguishes a missing implementation, an unknown result and a confirmed type; only a confirmed empty return emits None, while missing or unknown evidence emits Any. Return annotations are checked against KBEngine's Python 3.7 target: PEP 604 unions become Union, and built-in container generics become List/Dict/Tuple/Set. Unresolved or unimportable names degrade to unknown. The emitter collects `typing`, KBEngine and kbe_types imports from return annotations.

Entity method return facts are resolved once by the export chain. Type preview and generated-source CodeLens reuse the same query key, version and TypeFact. Preview leaves render that annotation and retain key/version metadata; generated method rows map back to the .def declaration by section and method name. The cache is isolated per workspace.
