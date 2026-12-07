# FIXED_DICT implementedBy 类型索引缺口分析(双面类型模型)

**日期**:2026-12-07
**触发访谈**:用户问「types.xml 里复杂类型 FIXED_DICT 是不是顶部只有这一种」并指出还应有 FIXED_ARRAY;继而要求梳理 `implementedBy` 与 pickler 三方法(`createObjFromDict` / `getDictFromObj` / `isSameType`)之间的关系,并主张「真实类型 = createObjFromDict 返回类型」需要单独建立索引与 TypedDict,作为字段校验与补全的地基。

**依据**:fork KBEngine 引擎源码 `D:\workspaces\kbengine`(HEAD 55a66552)`kbe/src/lib/entitydef/datatype.cpp` / `datatype.h` / `py_entitydef.h`,`kode` 仓内既有契约档 `docs/knowledge/user-type-impl-contract.md`、`docs/review/2026-11-13-ksem-struct-06-implemented-by-binding.md`、`docs/review/2026-11-13-ksem-struct-07-object-vs-transport.md`;真实用例 `kode/templates/assets/scripts/user_type/{SKILL_SLOT_DATA,POSITION_DATA}.py`。

---

## 1. 结构类型不是只有 FIXED_DICT:还有 FIXED_ARRAY

引擎里 `DataType` 之下有两种结构化复杂类型,都派生自 `DataType`(datatype.h):

| 引擎类型 | 引擎 C++ 类 | 声明位置 | 初始化入口 | 结构载体 |
|---|---|---|---|---|
| FIXED_DICT | `FixedDictType` | types.xml **别名**(`FIXED_DICT` + `<Properties>`),`.def` 属性按别名名引用 | `DataTypes::loadTypes` → `FixedDictType::initialize`(datatype.cpp:2048)/ `PyEntityDef::FixedDictType::initialize`(datatype.cpp:2200) | `keyTypes_`(`FIXEDDICT_KEYTYPE_MAP`,声明序有序键值对) |
| ARRAY | `FixedArrayType` | `.def` 属性内联 `<Type>ARRAY<of>元素</of></Type>`;types.xml 别名表也可声明(`<X> ARRAY <of>Y</of> </X>`) | `FixedArrayType::initialize`(datatype.cpp:1658)/ `PyEntityDef::FixedArrayType::initialize`(datatype.cpp:1722) | `dataType_`(单元素类型,可递归嵌套) |

关键澄清:

1. **XML 文本指令里写的是 `ARRAY`,不是 `FIXED_ARRAY`**。`FIXED_ARRAY` 只出现在 `.def` 脚本解析路径的 `DefContext` 枚举 `DC_TYPE_FIXED_ARRAY`(py_entitydef.h:31)。二者指向同一个 `FixedArrayType`。
2. types.xml 里 `ARRAY` 与 `FIXED_DICT` 是**并列**的两类结构声明,`ARRAY` 靠 `<of>` 子节点取元素类型(`FixedArrayType::initialize` 缺 `<of>` 即报 `not found "of"` 并中止),`FIXED_DICT` 靠 `<Properties>` 子节点取键表。
3. **在 `kode` 中 `FIXED_ARRAY` 目前没有正式索引**。它只被放进 `src/backend/defAnalyzer.ts:127` 的 `PHANTOM_TYPE_NAMES = Set(['BOOL','BOOLEAN','TUPLE','MAP','FIXED_ARRAY'])`,当作「引擎不存在的幻影类型」一并跳过。这是一个明确的缺口:`ARRAY`(即 `FixedArrayType`)是真实存在且有自己的 `<of>` 元素类型链,应当有一张「ARRAY 别名 → 元素类型 → 元素类型的(递归)结构」索引,而不是与 `BOOL/MAP` 混为一谈。

---

## 2. pickler 三方法契约(引擎真相,datatype.cpp:2362-2464)

`implementedBy` 装载的就是「pickler」——用户自定义类型的序列化实现。引擎 `FixedDictType::setImplModule` 从实现对象上按属性名抓三个方法,**缺一即装载失败**:

```cpp
pycreateObjFromDict_ = PyObject_GetAttrString(implObj_, "createObjFromDict");
pygetDictFromObj_     = PyObject_GetAttrString(implObj_, "getDictFromObj");
pyisSameType_         = PyObject_GetAttrString(implObj_, "isSameType");
```

三者的方向与关系(这是要建索引的核心):

| 方法 | 方向 | 入参 | 返回 | 引擎校验 |
|---|---|---|---|---|
| `createObjFromDict(dictData)` | wire/db → 内存 | wire form dict(`<Properties>` 键表) | **内存真实对象** | `impl_createObjFromDict`(datatype.cpp:2410)返回前强校验 `impl_isSameType(pyRet)`,不过则报 `{}.isSameType() is failed!` 回退 `None` |
| `getDictFromObj(obj)` | 内存 → wire/db | 内存对象 | wire form dict | `impl_getDictFromObj`(datatype.cpp:2435)返回的 dict 由引擎逐键 `keyTypes_` 检查,缺失/类型错静默填默认值 |
| `isSameType(obj)` | 判定 | 任意 Python 对象 | bool | 同时是 `createObjFromDict` 返回值的**后置守卫**与赋值入口的**前置守卫** |

三者成闭合环:**`isSameType` 定义「真类型」判据 → `createObjFromDict` 是该判据下的构造器 → `getDictFromObj` 是该类型的序列化导出**。

补充:`loadImplModule`(datatype.cpp:2333)对 `implementedBy` 值按 `.` 拆段、必须**恰好两段** `moduleName.Symbol`,前段 `ImportModule` 后段 `GetAttrString`,不要求是 class(类/函数/实例赋值三形态皆可)。该绑定解析 kode 已交付(`implementedByBinding.ts`,KSEM-STRUCT-06)。

---

## 3. 真实返回类型 ≠ 声明类型(实证)

用仓库内真实实现验证「createObjFromDict 返回类型才是代码里真实映射的类型」:

**用例 A — `SKILL_SLOT`**(`templates/assets/scripts/entity_defs/types.xml`):

```xml
<SKILL_SLOT>
  FIXED_DICT
  <Properties>
    <slot_list><Type>ARRAY<of>UINT32</of></Type></slot_list>
    <count><Type>UINT32</Type></count>
  </Properties>
  <implementedBy> SKILL_SLOT_DATA.weapon_skill_slot_list_inst </implementedBy>
</SKILL_SLOT>
```

`templates/assets/scripts/user_type/SKILL_SLOT_DATA.py`:

```python
def createObjFromDict(self, dictData):
    inst = weapon_skill_slot_list()      # ← 返回 weapon_skill_slot_list,不是 SKILL_SLOT
    inst._slots = list(dictData.get("slot_list", []))
    inst._count = int(dictData.get("count", 0))
    return inst

def getDictFromObj(self, obj):
    return {"slot_list": list(obj._slots), "count": obj._count}

def isSameType(self, obj):
    return isinstance(obj, weapon_skill_slot_list)
```

**用例 B — `POSITION`**(声明别名 `{x,y,z:FLOAT}`)→ `POSITION_DATA.position_inst`,返回 `position` 类,内部真实字段是 `self._dict = {"x":0.0,"y":0.0,"z":0.0}`。

结论正如用户所述:`self.skill_slot` / `self.position` 属性在内存里是 `weapon_skill_slot_list` / `position`,**不是** `SKILL_SLOT` / `POSITION`。真实字段是 `_slots`/`_count` 与 `_dict`,不是 `<Properties>` 里声明的 `slot_list`/`count` 与 `x`/`y`/`z`。

**当前生成器的塌陷点**:`kbengine/tools/generate_kbengine_entity_stubs.py` 的 `render_typed_dict_blocks`(:800-818)只按 `<Properties>` 生成 `class POSITION(TypedDict)`,`implemented_by` 被解析进 `TypeDescriptor.implemented_by`(:168)但**从头到尾没有任何消费点**。`KBENGINE_TYPING_TODO.md:97` 也自认「`implementedBy` 仍未映射为具体 Python 类」。因此 `weapon_skill_slot_list._slots`、`position._dict` 这些真实字段在任何 `.pyi` 里都不存在,IDE 无从提示与校验。

---

## 4. 应建立的索引模型(缺的那一层)

现有索引(线上面)只能覆盖「wire form」,缺「real form」一层。目标是把别名解析链补全成三面,每面独立索引:

```
FIXED_DICT 别名 (SKILL_SLOT)
  ├─ wire face 索引:   Properties → wireTypedDict {slot_list: list[UINT32], count: UINT32}   [已有:pythonTypeStubs/kbe_types.pyi]
  ├─ implementedBy 绑定: "SKILL_SLOT_DATA.weapon_skill_slot_list_inst" → 模块 + 符号          [已有:implementedByBinding.ts,KSEM-STRUCT-06]
  └─ real face 索引:    createObjFromDict 的 return → weapon_skill_slot_list 类               [★ 完全缺失]
        ├─ 类字段扫描:  __init__ 中 self._slots / self._count → realTypedDict/Protocol        [★ 缺失]
        ├─ isSameType 目标: isinstance(obj, weapon_skill_slot_list) → 真类型判据锚            [★ 缺失]
        └─ 双向契约:    getDictFromObj 键 ↔ Properties 键 一一对应校验                          [部分:getDictFromObjReturnCheck,键对应未建立]
```

其中 `real face` 才是「代码里真实映射的类型」,应与 `wire face` 一起参与。

### 4.1 头等约束:真实类型必须与 types.xml 声明的属性「逐层对应并展开」

这是整张索引最重要的一条互锁,也是一旦做错就会让补全整体失效的语义点:

> **真实类型的字段类型,必须由 types.xml 里声明的属性类型,沿元素类型链逐层「展开」得到;`ARRAY of XXX` 的 `XXX` 必须在 real-face `.pyi` 里展开为元素类型,而不是留一个笼统的别名/`Any`。**

具体规则(锚定引擎 `FixedArrayType::initialize`,datatype.cpp:1658-1719):

- `<of>` 文本是 `ARRAY` → **递归**再取一层 `<of>`(datatype.cpp:1671-1691);
- `<of>` 文本是其它名字 → `DataTypes::getDataType(strType)` 取该名字对应的元素类型(datatype.cpp:1694),即「别名 → 别名链末端标量/结构」。

落到 `SKILL_SLOT` 用例上就是:

```
types.xml:  slot_list : ARRAY <of> UINT32 </of>
真实类:     self._slots = list(dictData.get("slot_list", []))   # 列表元素是 UINT32
```

则 real-face 里 `_slots` 的声明必须是 `list[int]`(UINT32 → `int`),**不能**是 `list[Any]`、`list[UINT32]`(别名残留在 pyi 里不可解析)或又把 `slot_list` 当成一层 FIXED_DICT。同理若 `ARRAY <of> SOME_FIXED_DICT </of>`,元素类型要沿 `SOME_FIXED_DICT` 的 `<Properties>` 继续展开出它的 TypedDict,再写作 `list[SomeFixedDict]`。

因此「字段对应」不是键名对齐这么浅,而是**键名 + 元素类型链的双重递归展开**:

- 字段键名:  real-face 成员 ↔ `getDictFromObj` 返回 dict 的键 ↔ `<Properties>` 声明的键,三者对齐;
- 字段类型:  real-face 成员类型 = `<Properties>` 字段的 `<Type>` 沿别名/ARRAY `<of>` 链**递归展开**后的最终类型(标量落地为 pyi 标量,结构落地为对应 TypedDict/Protocol,ARRAY 落地为 `list[展开后的元素类型]`)。

缺这一条,`self._slots` 永远推不出 `list[int]`,后续补全、`.get()`/下标/迭代等一切提示都悬空。这一条必须在 FDREAL 全族里作为前置验收口径,而非可选增强。

---

其中 `real face` 才是「代码里真实映射的类型」,应与 `wire face` 一起参与:

1. **createObjFromDict 返回类型解析**:从 `implementedBy` 绑定的实现文件里,提取 `createObjFromDict` 方法体 `return` 语句的构造类名(`weapon_skill_slot_list()` / `position()`),得到真类型名。
2. **真类型字段扫描**:扫该类的 `__init__`/属性赋值,收集 `self._slots`/`self._count`/`self._dict` 等真实成员,生成 `realTypedDict` 或 `Protocol`。
3. **isSameType 判据锚**:提取 `isinstance(obj, X)` 中的 `X`,作为前述真类型的交叉验证锚。
4. **双向字段一一对应(含元素类型链递归展开,见 4.1)**:`getDictFromObj` 返回 dict 的键 ↔ `Properties` 声明的键,建立映射(可校验「漏键/错键/类型不符」);`createObjFromDict` 入参 dict 的键读取 ↔ `Properties` 键(可校验「读未声明键」)。字段类型按 `<Type>` 沿别名/ARRAY `<of>` 链递归展开,`ARRAY of XXX` 的 `XXX` 落到 real-face 为 `list[展开(XXX)]`。
5. **产物落地**:生成真实类的 TypedDict/Protocol,与 wire-TypedDict 并存,让 `self.position._dict["x"]`、`self.skill_slot._slots`(类型 `list[int]`)这类真实写法可提示、可校验。

这一层建好后,`convertedObjMembers.ts` / `createObjFromDictInput.ts` / `getDictFromObjReturnCheck.ts` 里现有的「wire form 结构推断」才有真正的 real-face 落点,补全与提示的基础也随之成立。

### 4.2 已落地的索引面盘点(2026-12-07)

截至 FDREAL-01~06 全部收尾,本文主张的"缺的一层"已补齐,共建立 **7 个索引面**,按层级分四类:

| # | 索引面 | 实现位置(TS / Rust / Python) | 回答的问题 |
|---|---|---|---|
| 1 | createObjFromDict 返回类型索引 | `realFaceExtraction.ts::extractCreateObjFromDictReturn` / `user_type_real_face.rs::create_obj_from_dict_return` | 真类型是哪个类(直接 `return X()` / 间接 `inst=X(); return inst`) |
| 2 | real-face 字段索引 | `realFaceExtraction.ts::extractRealFaceFields` | 真类的 `self.<field> = ...` 成员面(补全/校验地基) |
| 3 | isSameType 判据锚索引 | `realFaceExtraction.ts::extractIsSameTypeTarget` / `user_type_real_face.rs::is_same_type_target` | `isinstance(obj, X)` 的 X,交叉验证真类型 |
| 4 | real-face ↔ wire-face 双向对应索引 | `realFaceWireIndex.ts::buildRealFaceWireIndex` | member ↔ wireKey(rename/pack 两形态)+ `missing-key`/`undeclared-key`/`extra-member` 诊断 |
| 5 | ARRAY 元素类型链索引 | `pythonTypeStubs.ts::resolveArrayElementTypeSurface` | `<of>` 元素的原始类型名 + kind |
| 6 | ARRAY 元素类型递归链索引 | `pythonTypeStubs.ts::resolveArrayElementTypeChain` | `ARRAY of XXX → list[展开(XXX)]` 的最终展开链 |
| 7 | Python AST 底座 | `pythonAst.ts::parsePythonAst`(Lezer)/ Python 侧 stdlib `ast` | 上面 1–4 所有索引的地基(真 AST,非正则) |

落地形态与边界(诚实口径):

- 上述 7 面中,**能直接产出类型关系的索引是 #1–#6**(纯函数、从 AST 即时计算);#7 是它们共用的解析底座。
- **双向(#1/#2/#3/#4)是 TS(Lezer)+ Rust(ruff) 双语镜像**,同一语义两套实现,`crates/kode-python/src/user_type_real_face.rs` 与 `realFaceExtraction.ts` 一一对应;生成器侧(FDREAL-06)在 `tools/generate_kbengine_entity_stubs.py` 用 stdlib `ast` 做了等价提取。
- **这些索引目前是"按需即时计算",尚未落盘成增量缓存**(kode 已有 `indexDiskCache.ts`/`indexScheduler.ts` 基础设施,但还没喂给这一类索引)。因此严格说是"索引面",不是"持久化索引"——这是后续可做的优化点,不在 FDREAL 验收范围内。

---

## 5. 待办(→ todo.md)

实现项与验收口径见 `todo.md` 新增段「2026-12-07 FIXED_DICT real-face 类型索引」。要点:

1. 为 `ARRAY`(= `FixedArrayType`)建立正式结构索引,把 `PHANTOM_TYPE_NAMES` 里的 `FIXED_ARRAY` 占位替换为真实单元素递归模型。
2. 实现 `createObjFromDict` 返回类型解析 + real-face 字段扫描 + `isSameType` 判据锚。
3. 建立 real-face ↔ wire-face 双向字段对应关系,生成 real-TypedDict/Protocol。
4. 把 `kbengine/tools/generate_kbengine_entity_stubs.py` 的 `implemented_by` 真正消费起来。

> **进度(2026-12-07)**:以上 1–4 已全部落实。
> - TS/Node 侧(真 Lezer AST):`src/backend/pythonAst.ts`、`realFaceExtraction.ts`(FDREAL-02/03/04)、`realFaceWireIndex.ts`(FDREAL-05 双向字段对应,rename/pack 两形态)。
> - 引擎仓 Python 侧(真 stdlib ast):`tools/generate_kbengine_entity_stubs.py`(FDREAL-06,消费 `implemented_by`,real-face TypedDict + 内联 `ARRAY of X → list[X]` 递归展开)。
> - 剩余接线:实体属性类型(`self.position: position`)尚未指向 real-face 类,仍指向 wire `POSITION`;嵌套内联 `ARRAY<of>ARRAY<of>…` 多级未递归。

