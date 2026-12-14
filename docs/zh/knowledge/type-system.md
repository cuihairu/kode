# Kode 引擎类型体系——内部类型 ↔ Python 类型对照

> 源自任务「Kode 引擎类型体系文档(内部类型 ↔ Python 类型对照)」。一页回答:对每一种
> 引擎类型形态,引擎语义是什么、kode 渲染出哪个 Python 类型、以及两面在哪些地方
> **刻意**不一致。取证底料:引擎检出 `/d/workspaces/kbengine`(`kbe/src`,HEAD
> `082e58486`,2026-12-14 核验)加本仓的映射表与桩发射器。每条结论都带两侧之一的
> `file:line` 锚点;凡是有损、漂移或缺失的面都照实写出——不补空、不虚构。英文双胞胎
> 在 `docs/knowledge/type-system.md`。

## 1. 「这个类型对应哪个 Python 类型」由哪一层回答

这个问题有五层;kode 每个消费面都写明自己吃哪一层,且各层**不共享第二份映射副本**
(副本会让桩文件与编辑器各说各话)。

| 层 | 装什么 | 谁消费 |
| --- | --- | --- |
| 引擎注册表 | `DataTypes::initialize` 注册 21 个名字加两个结构指令 `ARRAY` / `FIXED_DICT`(`kbe/src/lib/entitydef/datatypes.cpp:56-79`) | —(真源) |
| 内建 → Python 注解 | `PYTHON_BUILTIN_TYPE_ANNOTATIONS`(`src/pythonTypeStubs.ts:66-89`) | 桩发射、实体桩、定义悬停、RPC 对拍校验 |
| 自定义类型注册表 | types.xml / alias.xml 条目去重一次,先到先得(引擎 `addDataType` 拒绝重复注册,`datatypes.cpp:190-201`;kode `dedupeCustomTypesByName` 定义在 `src/definitionWorkspace.ts:489`,由 `buildResolutionContext` 在 `src/pythonTypeStubs.ts:607-615` 调用) | 下面所有解析链 |
| 解析核心 | `resolveTypeName`(`src/pythonTypeStubs.ts:270-302`)与带原因的孪生 `resolveAnnotationTypeWithReason`(`:538-561`) | 悬停、内联、补全、`.pyi` 发射 |
| 渲染面 | 悬停、内联提示、补全、生成的 `kbe_types` / `kbe_runtime` 桩、`typings/<role>/KBEngine` 进程桩 | 你实际看到的东西 |

引擎侧「这个名字到底合不合法」是另一张表:`PHANTOM_TYPE_NAMES`
(`src/backend/defAnalyzer.ts:133`)——`<Type>` 一旦 `getDataType` 未命中就中止装载
(`datatypes.cpp:171-177`),所以这些名字走**标记**而不是走解析。

## 2. 引擎标量注册表 → Python

### 2.1 21 个内建名字

注册顺序依 `DataTypes::initialize`(`kbe/src/lib/entitydef/datatypes.cpp:56-79`);
Python 注解列取 `PYTHON_BUILTIN_TYPE_ANNOTATIONS`(`src/pythonTypeStubs.ts:66-89`);
整数边界取 `SCALAR_FAMILIES` 的 BigInt 精确表(`src/backend/scalarFamilies.ts:36-53`);
落库列取 `SIMPLE_DB_TYPE_LABELS`(`src/backend/databaseSchemaCore.ts:199-218`)。

| 引擎类型 | Python 注解 | 取值范围 / 形态 | 落库列(MySQL) |
| --- | --- | --- | --- |
| `INT8` | `int` | −128 … 127 | `tinyint` |
| `INT16` | `int` | −32768 … 32767 | `smallint` |
| `INT32` | `int` | −2^31 … 2^31−1 | `int` |
| `INT64` | `int` | −2^63 … 2^63−1 | `bigint` |
| `UINT8` | `int` | 0 … 255 | `tinyint unsigned` |
| `UINT16` | `int` | 0 … 65535 | `smallint unsigned` |
| `UINT32` | `int` | 0 … 4294967295 | `int unsigned` |
| `UINT64` | `int` | 0 … 2^64−1 | `bigint unsigned` |
| `FLOAT` | `float` | IEEE 单精度 | `float` |
| `DOUBLE` | `float` | IEEE 双精度 | `double` |
| `STRING` | `str` | 字节串面 | `varchar` |
| `UNICODE` | `str` | unicode 面 | `varchar` |
| `BLOB` | `bytes` | 只收 bytes | `blob` |
| `PYTHON` | `Any` | 任意可 pickle 对象(`datatype.h:528`) | `blob` |
| `PY_DICT` | `dict` | pickle 的 dict | `blob` |
| `PY_TUPLE` | `tuple` | pickle 的 tuple | `blob` |
| `PY_LIST` | `list` | pickle 的 list | `blob` |
| `ENTITYCALL` | `Any` | 远程句柄,无 Python 对应物 | `blob` |
| `VECTOR2` | `Vector2` | 2 元数值序列 | vector(三列) |
| `VECTOR3` | `Vector3` | 3 元数值序列 | vector(三列) |
| `VECTOR4` | `Vector4` | 4 元数值序列 | vector(三列) |

三点值得一直记着:

- **八个整数类型共用一个 Python 面。** `INT8 … UINT64` 全部塌缩成 `int`;位宽与
  符号只活在上面的范围表和落库里列。因此越界是**诊断**问题
  (`kbengine.scalarAssign`,`src/backend/scalarFamilies.ts`),从来不是类型体系问题。
- **`PYTHON` 与 `ENTITYCALL` 是设计上的 `Any`,不是失败的 `Any`。** 引擎的
  `PythonType` 收任意可 pickle 对象(`datatype.h:528`),不存在更窄而诚实的注解;
  表里如实记下,而不是猜一个。
- **向量是对象,不是 tuple。** 注解是运行时类(`Vector2/3/4`,见 §4),不是
  `Tuple[float, float, float]`。

### 2.2 这些名字根本不是类型

`BOOL`、`BOOLEAN`、`TUPLE`、`MAP`、`FIXED_ARRAY` **都不是**已注册的引擎数据类型——
把它们写成 `<Type>` 文本会中止装载,因为 `DataTypes::loadTypes` 只认两个结构指令,
其余一律落进 `getDataType`,而未命中是致命的
(`kbe/src/lib/entitydef/datatypes.cpp:135`、`:152`、`:171-177`)。kode 把它们放进
`PHANTOM_TYPE_NAMES`(`src/backend/defAnalyzer.ts:133`),并给出**如实的指引**而不是
一个类型:

| 拼写 | 它实际是什么 |
| --- | --- |
| `BOOL` / `BOOLEAN` | 从来不是 `<Type>`;引擎只在 **watcher / 服务端 datatype-id** 表里映射 `BOOL`(`kbe/src/lib/pyscript/pywatcher.cpp:131`、`kbe/src/lib/server/common.cpp:25`),那不是类型注册表 |
| `TUPLE` / `MAP` | Python 词汇,不是引擎词汇;引擎拼写是 `PY_TUPLE` / `PY_DICT` |
| `FIXED_ARRAY` | `.def` 的 DefContext 枚举拼写 `DC_TYPE_FIXED_ARRAY`(`py_entitydef.h:31`);同一种引擎类型在 XML 下叫 `ARRAY`,所以指引是「用 `ARRAY <of>…</of>`」 |

`src/pythonTypeStubs.ts:79` 仍保留 `BOOL → bool` 这条**注解**面防御性条目:它是给
「解析不到任何东西」的名字兜底的,而注册表里没有任何东西注册 `BOOL`,所以它永远
造不出一个可装载的类型。

### 2.3 除注解外,族还决定什么

同一个内建名喂三个互相独立的判定,而它们并不总与注解列一致:

- **RPC 实参序列化**(`src/backend/rpcArgTypeCompat.ts:106-128`):整数族转换失败时
  打包 `0`,`FLOAT`/`DOUBLE`/`STRING`/`UNICODE` 直接把该实参丢出流(远端于是读到
  错位字节),`BLOB` 只收 `bytes`,向量走序列协议逐分量读。静态可判定为**肯定无法
  序列化**的字面量报 `kbengine.rpcArgType` Warning;非字面量形态、别名、
  `ARRAY`/`FIXED_DICT`、pickle 族与 `ENTITYCALL` 一律不表态。
- **标量赋值范围校验**(`src/backend/scalarFamilies.ts:36-53`):BigInt 精确边界;
  `bool` 按 `int` 放行;dict 字面量归 FIXED_DICT 构造面。
- **数据库 Schema 派生**(`src/backend/databaseSchemaCore.ts:199-218`):上表的列名
  加向量集;`PYTHON`/`PY_*`/`ENTITYCALL` 全部落 `blob`。

## 3. 容器

### 3.1 `ARRAY` → `FixedArray[T]`

def 属性或 types.xml 条目声明为 `ARRAY <of> X </of>` 时,引擎类型是 `FixedArrayType`
(`kbe/src/lib/entitydef/datatype.cpp:1658-1719`),其 Python 运行时类是 `FixedArray`
(`kbe/src/lib/entitydef/fixedarray.h:13`)——一个 `script::Sequence`,**不是** Python
`list`。因此 kode 把容器注解成 `FixedArray[T]`(`resolveStructureElement`,
`src/pythonTypeStubs.ts:309-322`;`<Arg>` 面在 `:577-602`),并把类本身发射出来
(`emitKbeContainerStubClasses`,`src/kbeModuleIndex.ts:1097-1133`)。

元素类型 `T` 是 `<of>` 的递归:`<of>` 文本为 `ARRAY` 时向下递归一层,任何其他 token
交给 `DataTypes::getDataType` 当元素名(`datatype.cpp:1671-1707`),由
`resolveArrayElementTypeChain`(`src/pythonTypeStubs.ts:475-502`)以 visited 集镜像,
环在最后一个可解析层停下而不是空转。

### 3.2 `FixedArray` 方法面 vs `list`

引擎方法表在 `kbe/src/lib/entitydef/fixedarray.cpp:9-19`;序列协议来自
`script::Sequence`(`kbe/src/lib/pyscript/sequence.cpp:18-31`)。桩面是
`typings/shared/_kbengine_shared/FixedArray.pyi`,KBE_SYMBOLS 条目在
`src/kbeModuleIndex.ts:558-565`。

| `list` | `FixedArray` | 引擎锚点 |
| --- | --- | --- |
| `append(x) → None` | `append(x) → bool` | `fixedarray.cpp:219-224` 返回 `PyBool_FromLong(... == 0)` |
| `extend(it) → None` | `extend(it) → bool` | `fixedarray.cpp:238-244` |
| `insert(i, x) → None` | `insert(i, x) → bool` | `fixedarray.cpp:262-284` |
| `remove(x) → None` | `remove(x) → bool`(未找到 → `ValueError` 已 set,但函数仍返回 int `-1` 而非 `NULL`,所以 CPython 永不抛出 —— `fixedarray.cpp:343-346`) | `fixedarray.cpp:338-353` |
| `pop([i]) → 元素` | `pop([i]) → 元素`(空表 → `IndexError`) | `fixedarray.cpp:287-335` |
| `index(x) → int` | `index(x) → int`(未找到 → `ValueError`) | `fixedarray.cpp:247-259` |
| `count(x) → int` | `count(x) → int` | `fixedarray.cpp:227-235` |
| `clear() → None` | `clear() → None` | `fixedarray.cpp:356` |
| `sort()` / `reverse()` / `copy()` / `popitem()` | **没有** | 方法表 `fixedarray.cpp:9-19` 无此类条目;`grep sort\|reverse` 扫 `fixedarray.cpp` 为空 |
| `del a[i]` | **支持**——`sq_ass_item` 槽已安装,`value == NULL` 分支删除元素(`sequence.cpp:252-285`) | `sequence.cpp:18-31` |
| `a[i:j]` 读 | **支持**,但*返回类型是你赋值进去的那个 `list`*:整段切片返回同一个 `Sequence` 对象(`sequence.cpp:235-239`),其余切片构造 `PyList`(`sequence.cpp:241-248`)——而桩承诺的是 `List[T]`(`FixedArray.pyi`,`__getitem__(slice)`) | `sequence.cpp:220-249` |
| `a[i:j] = it` | **走不到**——`Sequence::seq_ass_slice` 自带元素类型检查(`sequence.cpp:295-383`),但已安装的 `PySequenceMethods` 表里该槽是 `0`(`sequence.cpp:26`),`Sequence::seqMapping` 的 `mp_ass_subscript` 也是 `0`(`sequence.cpp:11-15`);Python 层的 `a[i:j] = v` 执行 `STORE_SUBSCR` → `PyObject_SetItem`,没有 `mp_ass_subscript` 就够不到切片槽(`sq_ass_slice` 字段在 CPython 3 的 `PySequenceMethods` 里是死的 `void *` 占位),于是抛 `type_error("sequence index must be integer, not 'slice'")`;显式走 `PySequence_SetSlice` 的 C API 同样抛「doesn't support slice assignment」(两个函数体均对 CPython `Objects/abstract.c` 核实),所以那份实现是死代码 | `sequence.cpp:11-15`、`:26`、`:295-383` |
| `a == b` | **未实现**——`tp_richcompare` 为 `0`(`kbe/src/lib/pyscript/scriptobject.h:390`),只有同一性比较。`in` 经 `seq_contains` 可用(`sequence.cpp:386-390`,委托给 `findFrom`(`:78-87`)) | `scriptobject.h:390` |

两点务必记住:

1. **`bool` 返回是成功标志,不是长度。** `append` 返回 `False` 意味着元素没通过
   `isSameItemType`、**没有**被追加——容器长度停在原处;定容溢出走同一条失败路径
   (引擎把元素存在 `std::vector` 里,没有独立的容量面,增长只受序列辅助函数的失败
   路径约束)。
2. **`sort`/`reverse` 就是没有。** 要排序一个 def ARRAY 必须先拷成 Python `list`
   (`list(arr)`),而 `arr == other` 永远不比较内容。

### 3.3 `FIXED_DICT` → `TypedDict`(静态)/ `FixedDict`(运行时)

这是一份声明的两张脸,不能混:

- **静态面——`TypedDict`。** 桩发射写 `class <NAME>(TypedDict):`,字段按 types.xml
  文档序(`src/pythonTypeStubs.ts:896`;顺序注释在 `:15-17`)。def 属性注解用的就是
  它,所以字段访问键位精确。
- **运行时面——`FixedDict`。** 引擎真实的容器是 `FixedDict : public script::Map`
  (`kbe/src/lib/entitydef/fixeddict.h:15`),由 `emitKbeContainerStubClasses`
  (`src/kbeModuleIndex.ts:1134-1155`)发射,并在 KBE_SYMBOLS 里记作
  `class FixedDict(Mapping[str, Any])`(`src/kbeModuleIndex.ts:567-574`)。

`implementedBy` 把两者再切一刀:它重定义**内存态**对象面(官方示例是一个 `list`
子类),而 `Properties` 只描述 `getDictFromObj` 边界上还原的**传输/存储**形态。
经由 `implementedBy` 容器的 dict 键面会刻意落空(KSEM-STRUCT-07,
[../guide/features](../guide/features.md))。

### 3.4 `FixedDict` 方法面 vs `dict`

自有方法表:`kbe/src/lib/entitydef/fixeddict.cpp:33-39`;映射/序列槽:`:10-31`;
继承来的 `Map` 表补上 `update` 与 `get`(`kbe/src/lib/pyscript/map.cpp:36-43`),由
`setupScriptMethodAndAttribute` 合并进已安装的方法列表
(`kbe/src/lib/pyscript/scriptobject.h:234-276`,`SUPERCLASS` 递归在 `:275`)。

| `dict` | `FixedDict` | 引擎锚点 |
| --- | --- | --- |
| `d[k]` | `d[k]`,缺键 → `KeyError` | `fixeddict.cpp:349-361` |
| `d[k] = v` | `d[k] = v`,按声明字段类型检查 | `fixeddict.cpp:272-303` |
| `del d[k]` | **既不抛也不删**——`value == NULL` 分支调 `checkDataChanged(..., isDelete=true)`,它 raise `TypeError: can't delete from FIXED_DICT key[...]` 但紧接着用 `PyErr_PrintEx(0)` 把错误**清掉**(`fixeddict.cpp:321-328`)并返回 `false`;调用方于是 `return 0`(`fixeddict.cpp:287-290`),Python 看到的是一次*成功*的 `del`,而键原地不动 | `fixeddict.cpp:285-293`、`:312-346`、`datatype.h:23-28` |
| `len(d)` | `len(d)`,经 `mp_length` | `fixeddict.cpp:12`、`:266-269` |
| `k in d` | `k in d`,经 `PyMapping_HasKey` | `fixeddict.cpp:19-31` |
| `keys/values/items` | 有 | `fixeddict.cpp:36-38` |
| `get(k[, 默认])` | 有(继承 `Map::get`;无默认且键缺失返回 `None`) | `map.cpp:42`、`:152-183` |
| `update(other)` | 有,但**只写已声明的键**:它绑定 `Map::__py_update`(`map.cpp:204-217`,`PyDict_Update` 打包 dict)——引擎从未把它以 `FixedDict::update` 的名义暴露;那条只写声明键的循环(`fixeddict.cpp:363-384`)只被内部 `initialize` 路径(`fixeddict.cpp:145-151`)调用,所以在 Python 面上 `update` 拷贝实参里的**每一个**键 | `map.cpp:41`、`:204-217`;`fixeddict.cpp:363-384` |
| `has_key(k)` | 有(遗留 `dict` 面) | `fixeddict.cpp:35` |
| `setdefault` / `pop` / `popitem` / `copy` / `clear` | **没有**——自有表与 `Map` 表里都没有 | `fixeddict.cpp:33-39`、`map.cpp:36-43` |
| 属性访问 `fd.字段` | **不是直通**——`SCRIPT_GETSET` 块是空的;只有字符串下标与 dict 方法 | `fixeddict.cpp:45-46` |
| `fd == other` | **未实现**——`tp_richcompare` 为 `0`(`scriptobject.h:390`) | `scriptobject.h:390` |

内部那份 `FixedDict::update`(`fixeddict.cpp:363-384`,只被 `initialize` 调用)确实是
只写声明键的拷贝,但 Python 可见的 `update` 是 `Map::__py_update`(`map.cpp:204-217`),
拷贝一切;未声明键在 `d[k] = v` 赋值路径就被 `checkDataChanged`(`fixeddict.cpp:341-345`,
`TypeError: set FIXED_DICT to a unknown key`)与 `createNewItemFromObj`
(`datatype.cpp:2001-2019`)挡掉。kode 的 dict 键诊断读的是声明字段集,不是运行时 dict。

## 4. 向量

### 4.1 `Vector2` / `Vector3` / `Vector4`

引擎类是 `ScriptVector2/3/4`,以短名暴露给 Python
(`kbe/src/lib/pyscript/vector2.cpp:80-101`、`vector3.cpp:80-104`、`vector4.cpp`);
kode 把它们发射成 `Vector2/3/4`(`emitKbeVectorStubClasses`,
`src/kbeModuleIndex.ts:1162-1274`)并在 KBE_SYMBOLS 记档
(`src/kbeModuleIndex.ts:576-604`)。

| 面 | 形态 |
| --- | --- |
| 分量 | `x`/`(y/z/w)` 读写 getset——`vector2.cpp:96-101`、`vector3.cpp:98-104` |
| `length` / `lengthSquared` | **只读属性**(`SCRIPT_GET_DECLARE`),`vector2.cpp:99-100`、`vector3.cpp:102-103`、`vector4.cpp:101-102` |
| 距离 / 数学 | `distTo`、`distSqrTo`、`scale`(**返回新向量**)、`dot`、`normalise`(就地,返回 `None`)、`tuple()`、`list()`、`set()`;`Vector2`/`Vector3` 另有 `cross2D`;`Vector3` 另有 `flatDistTo`/`flatDistSqrTo`(XZ 平面距离) |
| 序列协议 | `__len__`、`__getitem__`、`__setitem__`(`sequence.cpp:18-31` 面) |
| 算术 | `__add__`、`__sub__`、`__mul__`、`__rmul__`、`__neg__`、`__pos__`、`__bool__`,外加就地 `__iadd__`/`__isub__`/`__imul__`——以及如实的缺席:`__truediv__`/`__itruediv__` **未接线**(`nb_true_divide` / `nb_inplace_true_divide` 在 `vector2.cpp:65,67`、`vector3.cpp:65,67`、`vector4.cpp:66,68` 全是 `0`,尽管 `py_divide` 还留在 `vector2.cpp:481`),`__neg__` 是返回 `None` 的桩(`py_negative` 函数体是 `S_Return`,`vector2.cpp:497-501`、`vector3.cpp:531-535`、`vector4.cpp:533-537`)而 `__pos__` 反而取负(`vector2.cpp:504-508`)——两份桩说的正相反(`_vectors.pyi:56,264`;`kbeModuleIndex.ts:1196,1266`) |

向量本身不是独立的 DB 存储结构:`VECTOR3` 属性落库为三列 float,数据库视图把三列
合并成一条提示。

### 4.2 `Vector3Like`

`Vector3Like = Union[Vector3, Tuple[float, float, float], Sequence[float]]`
(`typings/shared/_kbengine_shared/_types.pyi:5`)是**实参**面,不是属性面:引擎里
*接受*位置的 API(`createEntity`、`navigate`、`raycast`、`Entity.position` setter)
收这个联合,于是字面量 tuple 或任意 3 元数值序列都能过类型检查;而声明为 `VECTOR3`
的属性读回来仍是 `Vector3` 对象。已发布签名见 `typings/process-api.json:1077` 与
`:1238`。

### 4.3 诚实面:三个表面,一处漂移

三个向量表面今天并非逐字节一致,本页照实记下差异而不是抹平:

| 表面 | `length` / `lengthSquared` | `Vector3` 的 `flatDistTo` |
| --- | --- | --- |
| 引擎 | 只读 getset(`vector2.cpp:99-100`) | 有(`vector3.cpp` 方法表) |
| `typings/shared/_kbengine_shared/_vectors.pyi` | `@property`(`:97-103`) | 有(`:110-113`) |
| `emitKbeVectorStubClasses`(`src/kbeModuleIndex.ts:1176-1177`) | `length: float` 类属性 | 有(`:1214`) |

KBE_SYMBOLS 摘要已经写明「只读 `length`/`lengthSquared`」
(`src/kbeModuleIndex.ts:579-580`、`:589-590`、`:599-600`),所以悬停说的是真话;
两份生成面之间属性 vs 类属性的差别是唯一未合拢的漂移,此处点名而不是悄悄抹平。

## 5. 解析:别名、`Any` 与诚实的原因

### 5.1 解析顺序

`resolveTypeName`(`src/pythonTypeStubs.ts:270-302`)依次走:

1. 空文本或 `ALIAS` 占位 → `Any`(`:272-275`);
2. 命中内建表 → Python 注解(`:276-279`);
3. 命中注册表:`FIXED_DICT` 直接返回自己的名字(`TypedDict` 类先于引用发射,
   所以引用永不悬空,`:282-287`);其余一律进 `resolveAliasInfo`(`:288-289`),
   带环检测地逐层钻别名链;
4. 引擎侧那两个别名 `Address` / `WatcherValue` → 各自名字(`:291-293`,表在 `:57`);
5. 已由另一个 `kbe_types` 分区发射过的跨镜像目录引用 → 该名字加表头 import,
   **绝不**只因为「不在本文件」就落 `Any`(`:294-300`);
6. 否则 → `Any`(`:301`)。

`resolveAnnotationTypeWithReason`(`:538-561`)是同一条链但保留原因,悬停显示的
就是这张脸:非 `Any` 的结果 `reason` 恒为 `null`,而 `Any` 必带其一——空指引 /
`ALIAS` 占位(`EMPTY_GUIDANCE_REASON`,`:250`)、被污染的链(环、空目标、或依赖
级联跳过,由 `resolveAliasInfo` 在 `:346-356` 记录)、或明确的「types.xml/alias.xml
里没解析到」(`:560`)。

### 5.2 值得写死的规则

- **先到先得。** 注册表按引擎规则去重一次(`addDataType` 拒绝二次注册,
  `datatypes.cpp:190-201`),于是一个在 `types.xml` 与 `alias.xml` 里都声明的名字,
  在生成桩与补全/悬停/定义里解析到同一条目(`dedupeCustomTypesByName` 共享于
  `src/pythonTypeStubs.ts:607-616`)。
- **环会停,不会空转。** `resolving` 集与 `resolveArrayElementTypeChain` 里的
  visited 名字卫兵(`:475-502`)把环截断在最后一个可解析层;结果是带环原因的
  `Any`,不是编造的元素类型。
- **`Any` 是判决,不是占位。** 本页每处 `Any` 都意味着上面三种原因之一;注解永远
  不会被「猜一个更好的」。
- **未知的自定义名保持未知。** `TypeNode::Unknown` 是按需物化并归类为
  `TypeClass::Unknown`——SEM-013 保留原因本身,不让它冒充内建
  (`crates/kode-types/src/graph.rs:47-58`、`:148-158`)。

## 6. `<Arg>` 里的内联 `ARRAY` → `FixedArray[...]`

`.def` 方法实参可以写成结构化的 `<Arg>ARRAY <of>UINT8</of></Arg>`。该元素的**原始
文本不是**裸类型名,于是普通名字链会丢掉 `<of>`、槽位落 `Any`。
`resolveArgTypeAnnotation`(`src/pythonTypeStubs.ts:577-602`)先在原始文本上识别
`ARRAY` 前缀(先折叠空白——引擎存的就是直文本,跨行 `<Arg>` 是空格拼接的流),每层
递归剥一个 `<of>`,再把解析出的元素包成 `FixedArray[...]`;没有 `<of>` 的裸 `ARRAY`
如实落 `FixedArray[Any]`,与属性链同一个有损面。

该入口的消费者正是过去吞掉结构的那几张脸:

| 面 | 位点 |
| --- | --- |
| RPC 调用点形参内联(`: 类型`) | `src/typeInlayHints.ts:695` |
| 区块定义点的 `def` 形参内联 | `src/defParamInlayHints.ts:261` |
| 形参类型补全 | `src/languageProviders/completion.ts:118` |
| 纯入口(旁路注册表快照) | `src/definitionWorkspace.ts:771-815` |

非 `ARRAY` 的原始文本走完全不变的老链(`src/definitionWorkspace.ts:778-780`),
既有面行为保持不变。

## 7. 相关页面

- `.def` 属性 Flags——引擎完整真值:[def-flags](def-flags.md)
- 实体回调时序总图:[hook-sequencing](hook-sequencing.md)
- 陷阱索引:[traps-index](traps-index.md)
- 功能概览(本页列为消费者的那些面):[../guide/features](../guide/features.md)
