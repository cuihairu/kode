# 系统调用索引覆盖盘点：哪些 KBEngine API 的参数需要建立索引

- 日期：2026-12-10
- 触发：用户令「KBEngine.createEntity("Swim",...) 这种第一个参数虽然是字符串，但应该对应到对应
  Class Swim(KBEngine.Entity) 这个实体，这个需要实现对应的跳转和 codelens 提示，**类似的其他的 api
  都整理分析下，哪些是需要建立索引的**」。
- 性质：盘点分析档（现状清点 + 缺口归类 + 排期建议），供用户挑选下一批索引面。
- 配套实现：CREATE-SITE-001（创建族 entityType 字面量跳转 + CodeLens，本轮已落地，见
  `src/backend/entityCreateCallSites.ts`、`tests/entityCreateCallSites.test.ts`）。

## 1. 判据：什么样的参数需要索引

系统调用（`KBEngine.*` 模块函数、Entity/Proxy 实体方法）的参数按语义分三类：

| 形态 | 判据 | 是否建索引 |
| --- | --- | --- |
| **符号字面量** | 参数是字符串字面量，语义指向工作区里的一条**定义**（实体类/事件名/组件名/资源文件/配置键） | ✅ 建：F12 跳定义 + CodeLens + 未注册 lint |
| **枚举字面量** | 参数是字符串字面量，语义指向引擎侧的固定取值表（LOG_TYPE_* 等） | 🟡 建 lint（取值表校验），不做跳转（无本地定义可跳） |
| **运行时值/表达式** | 参数是 int、Vector3、EntityCall、回调对象、SQL 串等运行期值 | ❌ 不建：无可静态定位的定义面（表达式本身走普通 Python 跳转） |

余下一切（异形调用、`from KBEngine import createEntity` 别名形态）维持 CREATE-SITE-001 的诚实立场：
**不认、不猜**（import 别名改写会猜错；非字面量参数永远不虚构落点）。

## 2. 现状清点（已建索引的系统调用面）

| 调用面 | 参数 | 索引面 | 实现位置 |
| --- | --- | --- | --- |
| `KBEngine.<api>(entityType)` 参数家族 9 个（7 个 createEntity* + deleteEntityByDBID / lookUpEntityByDBID） | entityType（第 1 参，字符串字面量） | ✅ F12 → .def 优先 / 实体脚本 `class <Name>` 次之；CodeLens「创建实体 Swim → Swim.def:1」；未注册「未注册」镜像；**反向引用（P0 后半，已落地）**：实体类声明名 / entities.xml 注册名 → Shift+F12 列全部同名 entityType 调用点 | CREATE-SITE-001，`src/backend/entityCreateCallSites.ts`（正向 + 反向收集器）、`src/languageProviders/references.ts`（两面接线，开关 `kbengine.references.entityCreate`） |
| `KBEngine.createEntity*` 族 params 字典 | 字典键名 | ✅ 键 → .def 属性名核对（时序面 CREATE-06 + `collectCreationParamsKeys`） | `src/backend/createNamespaceTimeline.ts` |
| `entity.fire`/`registerEvent`/`emitEvent`/`removeEvent`/`deregisterEvent`（实体事件总线） | eventName（标识符或字符串） | ✅ 注册↔触发双向事件索引（EventCallIndex） | `src/eventApi.ts`、`src/backend/eventIndexTypes.ts` |
| `KBEngine.setSpaceData`/`getSpaceData`/`delSpaceData` | key（字符串） | ✅ spaceData 键族索引（KSEM-DATA-05/06，保护键 `_mapping` 检查） | `src/globalDataIndex.ts` 面、`src/backend/spaceDataProtectedKeyCheck.ts` |
| `self.cell.*` / `self.base.*` / `self.client.*` receiver 调用 | 方法名 | ✅ 接收者段闸过滤（entity.receiverSections）+ RPC CodeLens；**跳转到目标进程 Python 实现仍有缺口（task #69）** | `src/languageProviders/pythonDefinition.ts` Tier-0 |
| `KBEngine.executeRawDatabaseCommand` | dbInterfaceName（尾参） | 🟡 部分：配置解析面（`profileDatabaseConnection`）认它；无调用点 lint | `src/backend/flowBridges.ts` |

## 3. 缺口归类（建议建立的索引面）

### P0 — 与 CREATE-SITE-001 同面扩展（entityType 字面量第 1 参）✅ 已落地

| API | 签名要点 | 为什么建 | 建法 |
| --- | --- | --- | --- |
| `KBEngine.deleteEntityByDBID(entityType, dbID, ...)` | entityType 第 1 参 | 与创建族同一「实体类型名」语义槽（kbeModuleIndex baseapp face `:444-461` 有文档、无 entityTypeHint 标记） | ✅ 已并入 `ENTITY_TYPE_ARG_APIS`（9 API），CodeLens/发现器同文案；lint 同「未注册」 |
| `KBEngine.lookUpEntityByDBID(entityType, dbID, callback, ...)` | entityType 第 1 参 | 同上（`:462-470`） | ✅ 同上 |

> 这两个与创建族的差异只在语义动作（删/查 vs 建）；字面量 → 实体定义的映射完全一致，成本是发现器加两个 API 名。

### P1 — 符号字面量 → 工作区定义（各自独立索引面）

| API | 参数 | 指向 | 建法 |
| --- | --- | --- | --- |
| `entity.getComponent(componentName)` | componentName（字符串） | `entity_defs/components/<Name>.def` + EntityComponent 类（KB-API-005） | 复用组件 def 索引（databaseSchemaCore 已有 getComponentModuleScopes），补调用点发现器 + F12 + CodeLens |
| `entity.fireEvent(eventName, *args)` | eventName（字符串） | 事件注册点（registerEvent/addEvent 索引已有，**触发面 fireEvent 不在 eventApi.ts 的认领正则里**——正则只认 addEvent/registerEvent/emitEvent/removeEvent/deregisterEvent） | eventApi.ts 认领正则扩 `fireEvent`，注册↔触发双向引用顺手补全 |
| `KBEngine.addSpaceGeometryMapping(spaceID, mapper, path, params)` | path（字符串）→ res 资源文件；params（dict）layer→navmesh 文件 | `res/` 下几何/navmesh 文件存在性 | lint 面（文件存在性）优先；跳转面低价值（navmesh 是二进制资源） |
| `KBEngine.executeRawDatabaseCommand(command, callback, threadID, dbInterfaceName)` | dbInterfaceName（字符串） | `kbengine.xml` `<dbInterface>` 配置键 | lint 面：键名未配置即警告（demo 真机 14 处调用，出现频度高） |

### P2 — 枚举字面量 lint（无跳转，仅取值校验）

| API | 参数 | 取值表 | 建法 |
| --- | --- | --- | --- |
| `KBEngine.scriptLogType(logType)` | logType | `LOG_TYPE_*`（`entity_app.h:429`） | lint：非常量/越表警告 |
| `entity.writeToDB(..., dbInterfaceName="default")` | dbInterfaceName | 同 P1 dbInterface 配置键 | 与 executeRawDatabaseCommand 同一 lint 规则 |
| `KBEngine.urlopen(url, ...)` | url（字符串） | 协议头（http/https） | 轻 lint：非 http(s) 头警告（demo 3 处） |

### 不建议建索引（运行时值/表达式参数）

| API | 参数形态 | 理由 |
| --- | --- | --- |
| `KBEngine.charge(ordersID, dbID, byteDatas, ...)` | 计费订单串/字节流 | 运行期值，无工作区定义面 |
| `entity.teleport(nearbyMBRef, position, direction)` | EntityCall/Vector3 表达式 | 表达式走普通 Python 跳转 |
| `entity.addTimer`/`delTimer`/`addProximityController` 等控制器链 | int/Vector3/callback 对象 | 同上（`api-cellapp-entity.md §2` 控制器链全部是运行期值） |
| `KBEngine.registerReadFileDescriptor` 等 FD 族 | fd 对象 + callback 引用 | callback 是对象引用非字符串，Python 跳转天然可达 |
| `KBEngine.addWatcher(path, dataType, getFunction)` | watcher 树路径 | 引擎侧 watcher 树，无本地定义 |
| `KBEngine.createSpace` | — | **不存在**（`api-cellapp.md §2` 明确：cellapp 源码材料无此注册，空间创建走 baseapp→cellappmgr 路径）；调用点见到即 lint「未注册 API」候选 |

### 已天然覆盖、无需专门索引

- **Entity/Proxy 实体方法面**（`createCellEntity`/`destroyCellEntity`/`writeToDB`/`onTimer` 回调等，
  `api-baseapp-entity.md`/`api-cellapp-entity.md` 的类方法）：python-mro / class 索引已按类成员处理，
  F12 走方法解析链（MRO-CHAIN 面），不需要「调用点参数」索引。
- **回调形参（callback）**：Python 对象引用，普通跳转/补全已覆盖。

## 4. 真机调用点分布佐证（决定优先级）

demo fixture（`tests/fixtures/kbengine-demo-assets/scripts`）`KBEngine.*` 调用频度：

| 调用 | 次数 | 对应索引面 |
| --- | --- | --- |
| `createEntityLocally` | 18 | ✅ CREATE-SITE-001 已覆盖 |
| `executeRawDatabaseCommand` | 14 | 🟡 P1 dbInterface lint |
| `createEntityFromDBID` | 6 | ✅ 已覆盖 |
| `scriptLogType` | 5 | 🟡 P2 枚举 lint |
| `register/deregisterReadFileDescriptor` | 7 | ❌ 不建 |
| `urlopen` | 3 | 🟡 P2 url lint |
| `createEntity` / `createEntityFromDB` | 6 | ✅ 已覆盖（`createEntityFromDB` 疑似旧名，调用点 lint「未知 API」候选） |
| `addTimer` / `publish` / `reloadScript` | 6 | ❌ 不建 |

receiver 调用面（同 fixture）：`self.cell.*` 27 处、`self.base.*` 22 处、`self.client.*` 12 处
——均为 RPC 方法名，已由接收者段闸 + RPC CodeLens 覆盖，跳转补齐即 task #69。

## 5. 排期建议（供用户挑选）

1. **P0 批（半天内）** ✅：deleteEntityByDBID / lookUpEntityByDBID 并入 entityType 参数家族
   （发现器改名扩 API 列表 + 测试扩两臂）。
2. **P1 批**：fireEvent 事件名 → 注册点索引（eventApi.ts 正则扩展 + 双向引用）；
   getComponent 组件名 → components/.def 跳转。
3. **P1 批（lint 面，与 task #67 RPC 返回值 lint 同一诊断管线）**：
   dbInterfaceName 未配置警告 + createEntityFromDB 未知 API 警告。
4. **P2 批**：addSpaceGeometryMapping 资源存在性 lint、scriptLogType 枚举 lint、urlopen 协议 lint。
5. **并行**：task #69（self.cell/base/client 跳转目标进程 Python 实现）、
   task #70 后半 ✅（实体定义 → 创建调用点反向引用：类声明 + entities.xml 注册名两面接线，
   开关 `kbengine.references.entityCreate`）。

## 6. 边界立场（与 CREATE-SITE-001 一致）

- 只认 `KBEngine.<api>(` 形态；`from KBEngine import x` 别名调用**不认**（会猜错绑定）。
- 非字面量参数（变量/f-string/表达式）**永不虚构落点**；未注册实体名的 CodeLens 镜像
  「未注册」且点击只解释、不假跳。
- 每个新索引面独立配置开关（batch 154 惯例，默认开）。
