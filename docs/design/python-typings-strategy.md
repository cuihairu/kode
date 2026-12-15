# Unified Python type inference

**Design decision · 2026-12-15**. This specification replaces the November 2026 Python typing strategy (RUST-157). It describes the target architecture. The migration table below distinguishes the design from the current implementation.

For a given workspace, process, document version and expression, Kode computes one structured type result. Hover, completion, inlay hints, diagnostics, previews and stub generation consume it. If `getItems()` returns `list[Item]`, the caller sees `list[Item]`, iteration yields `Item`, and the generated signature ends in `-> list[Item]`.

## Data flow and ownership

```mermaid
flowchart TD
  A["Python AST and lexical scopes"] --> D["Symbol resolution and dependency index"]
  B["DEF, types.xml and engine APIs"] --> D
  C["Config literals and declared schemas"] --> D
  D --> E["Expression and control flow inference"]
  E --> F["Type, provenance and unknown reasons"]
  F --> G["Hover, completion, hints and diagnostics"]
  F --> H["Entity, config and process stubs plus previews"]
  H --> I["Pylance / Pyright"]
```

The [semantic index](../architecture/semantic-index.md) supplies snapshots, symbol identities and dependencies. Consumers format or filter results. Pylance and Pyrefly retain their own analysis of project sources.

| Layer | Responsibility | Existing code to migrate |
| --- | --- | --- |
| Binding | Resolve imports, scopes, receivers and process roles | `typeExpressionAst.ts`, `kode-python/src/local_return.rs` |
| Domain types | Resolve DEF properties, aliases, methods and config keys | `selfPropertyTypeInference.ts`, `configTypedDict.ts`, `configGetChainStubs.ts` |
| Inference | Evaluate expressions, assignments, loops, branches and calls | `functionReturnBodyInference.ts`, `pythonReturnTypeInference.ts` |
| Consumers | Produce editor results and valid Python annotations | `hover.ts`, `entityTypeStubs.ts`, `exportConfigTypedDictStubs.ts` |

## Query and type model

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

## From a return statement to a caller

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

## Configuration and stub ownership

Combine literal evidence with `kbengine.configData.schemas` in a schema keyed by module and binding. Preserve key type, row fields and provenance. Explicit declarations override matching fields only. Union observed field types and mark missing keys as optional.

Render dictionary records as `TypedDict`. Bind manager overloads and methods to their actual module and runtime interface. A standalone `config_gen.pyi` cannot type an unrelated same-named object. Verify the consumer import. A `source` comment alone does not establish spreadsheet ingestion.

Keep engine, process, entity and custom type stubs. Isolate process-specific `extraPaths` and preserve user JSONC, explicit paths and Python version. Exclude Pyrefly output in `.kbengine/stubs/generated/` from subsequent source scans. Analyze scripts in place without mirroring the source tree. Refresh sibling configuration stubs only when their generated checksum matches. Preserve edited and unmarked files.

## Invalidation and backend migration

Use open buffers for editor requests. Export from a consistent snapshot and recheck versions before writing. Invalidate dependent callers on edits, renames, deletions, import changes or DEF and schema updates. Discard cancelled and stale results.

Rust will own reusable semantic queries. TypeScript will handle VS Code integration, protocol adaptation and rendering. During migration, `ts` and `rust` share a result contract. In `shadow` mode compare normalized types, symbols and unknown reasons on identical snapshots. Retire each old rule after parity checks.

## Implementation status and acceptance

TypeScript currently supplies body inference for some hovers and entity exports. Rust same-file call resolution primarily relies on annotations. Config literals and declared managers still have separate generators. The shared protocol, cross-file data flow and backend parity remain planned.

| Phase | Scope | Acceptance |
| --- | --- | --- |
| 1 | Values, containers and returns | Nested lists, mixed elements, fixed tuples and unknown values produce valid annotations |
| 2 | Local flow, comprehensions and same-file calls | The example passes alongside reassignment, name collision, fallthrough and recursion cases |
| 3 | Configuration, cross-file calls and entities | Field edits update callers and stubs. Workspace roots and Base/Cell symbols remain isolated |
| 4 | Rust queries and consumers | Compare all three modes. Hover, previews and stubs agree, and Pyright resolves real imports |

See [DEF and custom type stubs](./def-pyi-stubs.md).
