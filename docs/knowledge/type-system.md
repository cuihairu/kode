# The Kode engine type system — internal types ↔ Python types

> From the task "Kode 引擎类型体系文档（内部类型 ↔ Python 类型对照）". One page that
> answers, per engine type form: what it means to the engine, which Python type kode
> renders for it, and where the two faces deliberately differ. Grounding: the engine
> checkout at `/d/workspaces/kbengine` (`kbe/src`, HEAD `082e58486`, verified on
> 2026-12-14) plus this repo's mapping tables and stub emitters. Every claim carries a
> `file:line` anchor on one of the two sides; where a face is lossy, drifted or absent
> it is stated as such — nothing is filled in. The bilingual twin is
> `docs/zh/knowledge/type-system.md`.

## 1. Which layer answers "what Python type is this"

The question has five layers; each kode face names the layer it consumes, and the
layers never share a second copy of the mapping (a duplicate copy would let the stub
file and the editor disagree).

| Layer | What it holds | Consumed by |
| --- | --- | --- |
| Engine registration | `DataTypes::initialize` registers 21 names plus the two structural directives `ARRAY` / `FIXED_DICT` (`kbe/src/lib/entitydef/datatypes.cpp:56-79`) | — (ground truth) |
| Builtin → Python annotation | `PYTHON_BUILTIN_TYPE_ANNOTATIONS` (`src/pythonTypeStubs.ts:66-89`) | stub emission, entity stubs, definition hover, RPC-parity checks |
| Custom-type registry | types.xml / alias.xml entries deduped once, first occurrence wins (engine `addDataType` rejects duplicates, `datatypes.cpp:190-201`; kode `dedupeCustomTypesByName` defined at `src/definitionWorkspace.ts:489`, called from `buildResolutionContext` at `src/pythonTypeStubs.ts:607-615`) | every resolution chain below |
| Resolution core | `resolveTypeName` (`src/pythonTypeStubs.ts:270-302`) and the reason-returning twin `resolveAnnotationTypeWithReason` (`:538-561`) | hover, inlay, completion, `.pyi` emission |
| Render surfaces | hover, inlay hints, completion, generated `kbe_types` / `kbe_runtime` stubs, `typings/<role>/KBEngine` process stubs | what you actually see |

The engine-side "is this name even legal" gate is a separate table: `PHANTOM_TYPE_NAMES`
(`src/backend/defAnalyzer.ts:133`) — a `<Type>` that misses `getDataType` aborts the load
(`datatypes.cpp:171-177`), so those names are flagged rather than resolved.

## 2. Engine scalar registry → Python

### 2.1 The 21 builtin names

Registration order follows `DataTypes::initialize` (`kbe/src/lib/entitydef/datatypes.cpp:56-79`);
the Python annotation column is `PYTHON_BUILTIN_TYPE_ANNOTATIONS` (`src/pythonTypeStubs.ts:66-89`);
the integer bounds are the `SCALAR_FAMILIES` BigInt-exact table (`src/backend/scalarFamilies.ts:36-53`);
the DB column is `SIMPLE_DB_TYPE_LABELS` (`src/backend/databaseSchemaCore.ts:199-218`).

| Engine type | Python annotation | Value range / shape | Persistent column (MySQL) |
| --- | --- | --- | --- |
| `INT8` | `int` | −128 … 127 | `tinyint` |
| `INT16` | `int` | −32768 … 32767 | `smallint` |
| `INT32` | `int` | −2^31 … 2^31−1 | `int` |
| `INT64` | `int` | −2^63 … 2^63−1 | `bigint` |
| `UINT8` | `int` | 0 … 255 | `tinyint unsigned` |
| `UINT16` | `int` | 0 … 65535 | `smallint unsigned` |
| `UINT32` | `int` | 0 … 4294967295 | `int unsigned` |
| `UINT64` | `int` | 0 … 2^64−1 | `bigint unsigned` |
| `FLOAT` | `float` | IEEE single | `float` |
| `DOUBLE` | `float` | IEEE double | `double` |
| `STRING` | `str` | byte string face | `varchar` |
| `UNICODE` | `str` | unicode face | `varchar` |
| `BLOB` | `bytes` | bytes only | `blob` |
| `PYTHON` | `Any` | any picklable object (`datatype.h:528`) | `blob` |
| `PY_DICT` | `dict` | pickled dict | `blob` |
| `PY_TUPLE` | `tuple` | pickled tuple | `blob` |
| `PY_LIST` | `list` | pickled list | `blob` |
| `ENTITYCALL` | `Any` | remote handle, no Python counterpart | `blob` |
| `VECTOR2` | `Vector2` | 2-number sequence | vector (three columns) |
| `VECTOR3` | `Vector3` | 3-number sequence | vector (three columns) |
| `VECTOR4` | `Vector4` | 4-number sequence | vector (three columns) |

Three observations worth keeping in view:

- **One Python face for eight integer types.** `INT8 … UINT64` all collapse to `int`;
  the width and signedness survive only in the range table above and in the DB column.
  A range violation is therefore a *diagnostics* concern (`kbengine.scalarAssign`,
  `src/backend/scalarFamilies.ts`), never a type-system concern.
- **`PYTHON` and `ENTITYCALL` are `Any` by design, not by failure.** The engine's
  `PythonType` accepts any picklable object (`datatype.h:528`), so there is no narrower
  honest annotation; the table records that rather than guessing one.
- **Vectors are objects, not tuples.** The annotation is the runtime class
  (`Vector2/3/4`, §4), not `Tuple[float, float, float]`.

### 2.2 The names that are not types

`BOOL`, `BOOLEAN`, `TUPLE`, `MAP` and `FIXED_ARRAY` are **not** registered engine
datatypes — writing any of them as `<Type>` text aborts the load, because
`DataTypes::loadTypes` only recognizes the two structural directives and then falls
through to `getDataType`, whose miss is fatal (`kbe/src/lib/entitydef/datatypes.cpp:135`,
`:152`, `:171-177`). kode keeps them in `PHANTOM_TYPE_NAMES` (`src/backend/defAnalyzer.ts:133`)
and gives the truthful guidance instead of a type:

| Spelling | What it actually is |
| --- | --- |
| `BOOL` / `BOOLEAN` | never a `<Type>`; the engine only maps `BOOL` in the *watcher / server datatype-id* tables (`kbe/src/lib/pyscript/pywatcher.cpp:131`, `kbe/src/lib/server/common.cpp:25`), which are not the type registry |
| `TUPLE` / `MAP` | Python vocabulary, not engine vocabulary; the engine spellings are `PY_TUPLE` / `PY_DICT` |
| `FIXED_ARRAY` | the `.def` DefContext enum spelling `DC_TYPE_FIXED_ARRAY` (`py_entitydef.h:31`); the same engine type exists under the XML name `ARRAY`, so the guidance is "use `ARRAY <of>…</of>`" |

`src/pythonTypeStubs.ts:79` still maps `BOOL → bool` for the *annotation* face: it is a
defensive entry for a name that resolves to nothing else, and it is unreachable through
the registry (nothing registers `BOOL`), so it never fabricates a loadable type.

### 2.3 What the families decide besides the annotation

The same builtin name feeds three independent decisions, and they do not always agree
with the annotation column:

- **RPC argument serialization** (`src/backend/rpcArgTypeCompat.ts:106-128`): the integer
  family packs `0` on a failed conversion, `FLOAT`/`DOUBLE`/`STRING`/`UNICODE` drop the
  argument from the stream (so the remote side reads misaligned bytes), `BLOB` accepts
  only `bytes`, vectors read components through the sequence protocol. A literal that
  definitely cannot serialize is a `kbengine.rpcArgType` Warning; non-literal forms,
  aliases, `ARRAY`/`FIXED_DICT`, the pickle families and `ENTITYCALL` never claim.
- **Scalar assignment range check** (`src/backend/scalarFamilies.ts:36-53`): BigInt-exact
  bounds; `bool` counts as `int`; dict literals stay with the FIXED_DICT construction face.
- **DB schema derivation** (`src/backend/databaseSchemaCore.ts:199-218`): the column table
  above plus the vector set; `PYTHON`/`PY_*`/`ENTITYCALL` all land on `blob`.

## 3. Containers

### 3.1 `ARRAY` → `FixedArray[T]`

A def property or types.xml entry declared `ARRAY <of> X </of>` has the engine type
`FixedArrayType` (`kbe/src/lib/entitydef/datatype.cpp:1658-1719`), whose Python runtime
class is `FixedArray` (`kbe/src/lib/entitydef/fixedarray.h:13`) — a `script::Sequence`,
**not** a Python `list`. kode therefore annotates the container as `FixedArray[T]`
(`resolveStructureElement`, `src/pythonTypeStubs.ts:309-322`; the arg face at `:577-602`)
and emits the class itself (`emitKbeContainerStubClasses`, `src/kbeModuleIndex.ts:1097-1133`).

The element type `T` is the recursion of `<of>`: an `<of>` whose text is `ARRAY` recurses
one level deeper, any other token goes to `DataTypes::getDataType` as the element name
(`datatype.cpp:1671-1707`), mirrored by `resolveArrayElementTypeChain`
(`src/pythonTypeStubs.ts:475-502`) with a visited-set guard so a cycle stops at the last
resolvable level instead of looping.

### 3.2 `FixedArray` method face vs `list`

The engine method table is `kbe/src/lib/entitydef/fixedarray.cpp:9-19`; the sequence
protocol comes from `script::Sequence` (`kbe/src/lib/pyscript/sequence.cpp:18-31`).
The stub face is `typings/shared/_kbengine_shared/FixedArray.pyi` and the KBE_SYMBOLS
entry `src/kbeModuleIndex.ts:558-565`.

| `list` | `FixedArray` | Engine anchor |
| --- | --- | --- |
| `append(x) → None` | `append(x) → bool` | `fixedarray.cpp:219-224` returns `PyBool_FromLong(... == 0)` |
| `extend(it) → None` | `extend(it) → bool` | `fixedarray.cpp:238-244` |
| `insert(i, x) → None` | `insert(i, x) → bool` | `fixedarray.cpp:262-284` |
| `remove(x) → None` | `remove(x) → bool` (absent → `ValueError` set, but the function still returns the int `-1` rather than `NULL`, so CPython never raises it — `fixedarray.cpp:343-346`) | `fixedarray.cpp:338-353` |
| `pop([i]) → element` | `pop([i]) → element` (empty → `IndexError`) | `fixedarray.cpp:287-335` |
| `index(x) → int` | `index(x) → int` (absent → `ValueError`) | `fixedarray.cpp:247-259` |
| `count(x) → int` | `count(x) → int` | `fixedarray.cpp:227-235` |
| `clear() → None` | `clear() → None` | `fixedarray.cpp:356` |
| `sort()` / `reverse()` / `copy()` / `popitem()` | **absent** | method table `fixedarray.cpp:9-19` has no such entry; `grep sort\|reverse` over `fixedarray.cpp` is empty |
| `del a[i]` | **supported** — the `sq_ass_item` slot is installed and its `value == NULL` branch erases the element (`sequence.cpp:252-285`) | `sequence.cpp:18-31` |
| `a[i:j]` read | **supported**, but the *return type is the `list` you assigned from*: a full-range slice returns the same `Sequence` object (`sequence.cpp:235-239`), any other slice builds a `PyList` (`sequence.cpp:241-248`) — while the stub promises `List[T]` (`FixedArray.pyi`, `__getitem__(slice)`) | `sequence.cpp:220-249` |
| `a[i:j] = it` | **not reachable** — `Sequence::seq_ass_slice` carries the element-type check (`sequence.cpp:295-383`), but the slot is `0` in the installed `PySequenceMethods` table (`sequence.cpp:26`) and `Sequence::seqMapping` sets `mp_ass_subscript = 0` (`sequence.cpp:11-15`); a Python-level `a[i:j] = v` executes `STORE_SUBSCR` → `PyObject_SetItem`, which with no `mp_ass_subscript` cannot reach a slice slot (the `sq_ass_slice` field is a dead `void *` placeholder in CPython 3 `PySequenceMethods`) and raises `type_error("sequence index must be integer, not 'slice'")` — the explicit `PySequence_SetSlice` C API likewise raises "doesn't support slice assignment" (both bodies verified against CPython `Objects/abstract.c`), so the implementation is dead code | `sequence.cpp:11-15`, `:26`, `:295-383` |
| `a == b` | **not implemented** — `tp_richcompare` is `0` (`kbe/src/lib/pyscript/scriptobject.h:390`); identity comparison only. `in` works through `seq_contains` (`sequence.cpp:386-390`, delegating to `findFrom` at `:78-87`) | `scriptobject.h:390` |

Two consequences to keep in mind:

1. **`bool` returns are success flags, not lengths.** `append` returning `False` means
   the element failed `isSameItemType` and was *not* appended — the container stays at
   its previous length, and a fixed-capacity overflow surfaces the same way (the engine
   stores elements in a `std::vector` with no separate capacity face, so growth is
   bounded only by the sequence helpers' failure path).
2. **`sort`/`reverse` are simply not there.** Code that sorts a def ARRAY must copy to a
   Python `list` first (`list(arr)`), and `arr == other` never compares contents.

### 3.3 `FIXED_DICT` → `TypedDict` (static) / `FixedDict` (runtime)

These are two different faces of one declaration and must not be confused:

- **Static face — `TypedDict`.** Stub emission writes `class <NAME>(TypedDict):` with the
  fields in types.xml document order (`src/pythonTypeStubs.ts:896`; ordering comment at
  `:15-17`). This is what a def property is annotated with, so field access is
  key-precise.
- **Runtime face — `FixedDict`.** The engine's actual container is
  `FixedDict : public script::Map` (`kbe/src/lib/entitydef/fixeddict.h:15`), emitted by
  `emitKbeContainerStubClasses` (`src/kbeModuleIndex.ts:1134-1155`) and documented as
  `class FixedDict(Mapping[str, Any])` in KBE_SYMBOLS (`src/kbeModuleIndex.ts:567-574`).

`implementedBy` splits them further: it redefines the *in-memory* object face (the
official example is a `list` subclass) while `Properties` describes only the
transport/storage form restored at `getDictFromObj` boundaries. dict-key faces decline
through an `implementedBy` container on purpose (KSEM-STRUCT-07, `docs/guide/features.md`).

### 3.4 `FixedDict` method face vs `dict`

Own method table: `kbe/src/lib/entitydef/fixeddict.cpp:33-39`; mapping/sequence slots:
`:10-31`; the inherited `Map` table adds `update` and `get` (`kbe/src/lib/pyscript/map.cpp:36-43`),
merged into the installed method list by `setupScriptMethodAndAttribute`
(`kbe/src/lib/pyscript/scriptobject.h:234-276`, recursion into `SUPERCLASS` at `:275`).

| `dict` | `FixedDict` | Engine anchor |
| --- | --- | --- |
| `d[k]` | `d[k]`, missing key → `KeyError` | `fixeddict.cpp:349-361` |
| `d[k] = v` | `d[k] = v`, type-checked against the declared field type | `fixeddict.cpp:272-303` |
| `del d[k]` | **never raises and never deletes** — the `value == NULL` branch calls `checkDataChanged(..., isDelete=true)`, which raises `TypeError: can't delete from FIXED_DICT key[...]` but immediately clears it with `PyErr_PrintEx(0)` (`fixeddict.cpp:321-328`) and returns `false`; the caller then returns `0` (`fixeddict.cpp:287-290`), so Python sees a *successful* `del` while the key stays | `fixeddict.cpp:285-293`, `:312-346`, `datatype.h:23-28` |
| `len(d)` | `len(d)` via `mp_length` | `fixeddict.cpp:12`, `:266-269` |
| `k in d` | `k in d` via `PyMapping_HasKey` | `fixeddict.cpp:19-31` |
| `keys/values/items` | present | `fixeddict.cpp:36-38` |
| `get(k[, default])` | present (inherits `Map::get`; absent key with no default returns `None`) | `map.cpp:42`, `:152-183` |
| `update(other)` | present, but **only declared keys are written**: it binds `Map::__py_update` (`map.cpp:204-217`, `PyDict_Update` on the wrapped dict), which the engine never exposes as `FixedDict::update` — that declared-keys-only loop (`fixeddict.cpp:363-384`) is reached solely from the internal `initialize` path (`fixeddict.cpp:145-151`), so at the Python surface `update` copies *every* key in the argument | `map.cpp:41`, `:204-217`; `fixeddict.cpp:363-384` |
| `has_key(k)` | present (legacy `dict` face) | `fixeddict.cpp:35` |
| `setdefault` / `pop` / `popitem` / `copy` / `clear` | **absent** — not in the own table nor in `Map`'s | `fixeddict.cpp:33-39`, `map.cpp:36-43` |
| attribute access `fd.field` | **not a passthrough** — the `SCRIPT_GETSET` block is empty (`fixeddict.cpp:45-46`); only string subscript and dict methods exist | `fixeddict.cpp:45-46` |
| `fd == other` | **not implemented** — `tp_richcompare` is `0` (`scriptobject.h:390`) | `scriptobject.h:390` |

Because the key set is fixed by the declaration, the *internal* `FixedDict::update`
(`fixeddict.cpp:363-384`, only called by `initialize`) is the declared-keys-only copy —
but the Python-visible `update` is `Map::__py_update` (`map.cpp:204-217`) and copies
everything; undeclared keys in a `d[k] = v` assignment are rejected earlier by
`checkDataChanged` (`fixeddict.cpp:341-345`, `TypeError: set FIXED_DICT to a unknown key`)
and by `createNewItemFromObj` (`datatype.cpp:2001-2019`).
kode's dict-key diagnostics read the declared field set, not the runtime dict.

## 4. Vectors

### 4.1 `Vector2` / `Vector3` / `Vector4`

The engine classes are `ScriptVector2/3/4` exposed to Python under the short names
(`kbe/src/lib/pyscript/vector2.cpp:80-101`, `vector3.cpp:80-104`, `vector4.cpp`);
kode emits them as `Vector2/3/4` (`emitKbeVectorStubClasses`, `src/kbeModuleIndex.ts:1162-1274`)
and documents them in KBE_SYMBOLS (`src/kbeModuleIndex.ts:576-601`).

| Face | Shape |
| --- | --- |
| Components | `x`/`y` (and `z`, `w`) read/write getsets — `vector2.cpp:96-101`, `vector3.cpp:98-104` |
| `length` / `lengthSquared` | **read-only properties** (`SCRIPT_GET_DECLARE`), `vector2.cpp:99-100`, `vector3.cpp:102-103`, `vector4.cpp:101-102` |
| Distance / math | `distTo`, `distSqrTo`, `scale` (returns a **new** vector), `dot`, `normalise` (in place, returns `None`), `tuple()`, `list()`, `set()`; `Vector2`/`Vector3` add `cross2D`; `Vector3` adds `flatDistTo`/`flatDistSqrTo` (XZ-plane distances) |
| Sequence protocol | `__len__`, `__getitem__`, `__setitem__` (`sequence.cpp:18-31` face) |
| Arithmetic | `__add__`, `__sub__`, `__mul__`, `__rmul__`, `__neg__`, `__pos__`, `__bool__`, plus the in-place `__iadd__`/`__isub__`/`__imul__` — and the honest absence: `__truediv__`/`__itruediv__` are **not wired** (`nb_true_divide` / `nb_inplace_true_divide` are `0` in `vector2.cpp:65,67`, `vector3.cpp:65,67`, `vector4.cpp:66,68`, even though `py_divide` still exists at `vector2.cpp:481`), and `__neg__` is a stub returning `None` (`py_negative` body is `S_Return`, `vector2.cpp:497-501`, `vector3.cpp:531-535`, `vector4.cpp:533-537`) while `__pos__` negates (`vector2.cpp:504-508`) — both stubs claim the opposite (`_vectors.pyi:56,264`; `kbeModuleIndex.ts:1196,1266`) |

Vectors are *not* DB storage structures in their own right: a `VECTOR3` property persists
as three float columns, merged into one hint line by the database view.

### 4.2 `Vector3Like`

`Vector3Like = Union[Vector3, Tuple[float, float, float], Sequence[float]]`
(`typings/shared/_kbengine_shared/_types.pyi:5`) is the **argument** face, not the
property face: engine APIs that *accept* a position (`createEntity`, `navigate`,
`raycast`, `Entity.position` setter) take the union so a literal tuple or any3-number
sequence type-checks, while a property *declared* `VECTOR3` still reads back as the
`Vector3` object. See `typings/process-api.json:1077` and `:1238` for the shipped
signatures.

### 4.3 Honest face: three surfaces, one drift

The three vector surfaces are not byte-identical today, and this page records the
difference rather than papering over it:

| Surface | `length` / `lengthSquared` | `flatDistTo` on `Vector3` |
| --- | --- | --- |
| Engine | read-only getset (`vector2.cpp:99-100`) | yes (`vector3.cpp` method table) |
| `typings/shared/_kbengine_shared/_vectors.pyi` | `@property` (`:97-103`) | yes (`:110-113`) |
| `emitKbeVectorStubClasses` (`src/kbeModuleIndex.ts:1176-1177`) | `length: float` class attribute | yes (`:1214`) |

The KBE_SYMBOLS summaries already say "read-only `length`/`lengthSquared`"
(`src/kbeModuleIndex.ts:579-580`, `:589-590`, `:599-600`), so hover tells the truth; the
attribute-vs-property difference between the two generated faces is the only open drift
and is called out here instead of being silently harmonized.

## 5. Resolution: aliases, `Any`, and the honest reason

### 5.1 Order of resolution

`resolveTypeName` (`src/pythonTypeStubs.ts:270-302`) walks, in order:

1. empty text or the `ALIAS` placeholder → `Any` (`:272-275`);
2. builtin table hit → the Python annotation (`:276-279`);
3. registry hit: a `FIXED_DICT` returns its own name (the `TypedDict` class is emitted
   before use, so the reference is never dangling, `:282-287`); anything else goes to
   `resolveAliasInfo` (`:288-289`), which drills the alias chain with cycle detection;
4. the two engine-side aliases `Address` / `WatcherValue` → their names (`:291-293`,
   table at `:57`);
5. a cross-mirror-dir reference already emitted by another `kbe_types` partition → the
   name plus a header import, never `Any` merely because "it is not in this file"
   (`:294-300`);
6. otherwise → `Any` (`:301`).

`resolveAnnotationTypeWithReason` (`:538-561`) is the same chain with the reason
preserved, which is the face hover shows: a non-`Any` result always has `reason: null`,
and an `Any` always carries one of — an empty/`ALIAS` guidance (`EMPTY_GUIDANCE_REASON`,
`:250`), a poisoned chain (cycle, empty target, or a dependent cascade skip, recorded by
`resolveAliasInfo` at `:346-356`), or an explicit "not found in types.xml/alias.xml"
(`:560`).

### 5.2 Rules worth stating explicitly

- **First occurrence wins.** The registry is deduped once with the engine's rule
  (`addDataType` rejects a second registration, `datatypes.cpp:190-201`), so a name
  declared in both `types.xml` and `alias.xml` resolves to the same entry in generated
  stubs and in completion/hover/definition (`dedupeCustomTypesByName` shared at
  `src/pythonTypeStubs.ts:607-616`).
- **Cycles stop, they do not hang.** The `resolving` set plus the visited-name guard in
  `resolveArrayElementTypeChain` (`:475-502`) truncate a cycle at the last resolvable
  level; the result is `Any` with the cycle reason, never a fabricated element type.
- **`Any` is a verdict, not a placeholder.** Every `Any` on this page means one of the
  three reasons above; the annotation is never "improved" by guessing.
- **Unknown custom names stay unknown.** `TypeNode::Unknown` is opt-in materialization
  and classifies as `TypeClass::Unknown` — SEM-013 keeps the reason intact rather than
  letting it pose as a builtin (`crates/kode-types/src/graph.rs:47-58`, `:148-158`).

## 6. Inline `ARRAY` inside `<Arg>` → `FixedArray[...]`

A `.def` method argument may be written as a structured `<Arg>ARRAY <of>UINT8</of></Arg>`.
The raw text of that element is *not* a bare type name, so the plain name chain would
lose the `<of>` and the slot would fall to `Any`. `resolveArgTypeAnnotation`
(`src/pythonTypeStubs.ts:577-602`) recognizes the `ARRAY` prefix on the raw text
(whitespace collapsed first — the engine stores the direct text, so a multi-line `<Arg>`
is a space-joined stream), strips one `<of>` layer per recursion, and wraps the resolved
element as `FixedArray[...]`; a bare `ARRAY` with no `<of>` honestly lands on
`FixedArray[Any]`, the same lossy face as the property chain.

The consumers of that entry are the faces that used to swallow the structure:

| Face | Site |
| --- | --- |
| RPC call-site parameter inlay (`: type`) | `src/typeInlayHints.ts:695` |
| `def` parameter inlay at section definition sites | `src/defParamInlayHints.ts:261` |
| parameter-type completion | `src/languageProviders/completion.ts:118` |
| pure entry point (registry snapshot aside) | `src/definitionWorkspace.ts:771-815` |

A non-`ARRAY` raw text takes the exact old chain unchanged (`src/definitionWorkspace.ts:778-780`),
so existing faces keep their behavior.

## 7. Related pages

- `.def` property Flags — the complete engine truth: [def-flags](def-flags.md)
- Entity callback sequencing map: [hook-sequencing](hook-sequencing.md)
- Traps index: [traps-index](traps-index.md)
- Feature overview (the faces listed here as consumers): [../guide/features](../guide/features.md)
