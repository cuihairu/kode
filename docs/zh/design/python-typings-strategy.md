# Python 统一类型推导与配置值提示

**设计决策 · 2026-12-15**　本文替换 RUST-157 的旧策略和此前的单阶段推导图。下文使用“现状”标记已核实的代码行为，其他章节规定迁移目标。新架构保留引擎 API 索引。配置类型在 Pyrefly 启动前就绪，语言文本不依赖 Pyrefly。

## 1. 两阶段推导

```mermaid
flowchart TD
  S["文档快照、AST、作用域、依赖"] --> K["现有引擎 API 与进程类型"]
  S --> D["DEF、types.xml、实体、共享数据"]
  S --> C["配置 Schema、常量、值和引用"]
  K --> A["阶段一：Kode 基础类型快照"]
  D --> A
  C --> A
  A --> P["按工作区和进程发布基础桩"]
  P --> B["阶段二：Pyrefly stubgen"]
  B --> V["校验输出、绑定符号、丢弃过期结果"]
  V --> Q["统一类型与值查询"]
  A --> Q
  C --> Q
  Q --> H["悬停、补全、行内提示、诊断和跳转"]
  Q --> O["类型预览、最终桩、MCP"]
```

**阶段一**按工作区、资产根和进程建立批次。引擎、DEF 与配置可并行读取。配置服务拥有扫描、Schema 合并和发布，诊断订阅其结果。局部表达式推导可直接服务未保存的编辑。业务代码才能确定的字段暂记未知，不能让基础快照等待 Pyrefly。

**发布条件**是该批次所有必需输入都有明确状态。就绪或无配置可继续，用户关闭的输入标为已禁用。失败时保留其他可用类型并标记缺失来源，依赖缺失输入的结果不进入完整缓存。取消和版本过期直接丢弃。首次启动、手动刷新和文件监听统一经过同一调度入口。编辑器请求不等待批量分析。

**阶段二**按角色将真实脚本作为目标，基础桩作为搜索路径，写入托管的 `stubs/generated/`。排除前轮业务产物和最终导出，防止结果反向成为推导前提。按批次校验退出码、预期文件、版本、模块归属和类型质量后再发布。失败批次不覆盖其他进程的结果。工具缺失、版本不兼容或关闭时仍提供 Kode 查询。

**现状与差距**　`src/activate/generators.ts` 已依次准备引擎、自定义类型、实体桩并启动 Pyrefly。`src/activate/diagnostics.ts` 独立扫描配置，当前没有等待配置发布的保证。`src/inferPipeline.ts` 按脚本根计算指纹，按进程分批运行。`src/inferredMirrorLookup.ts` 检查脏文档和文件时间，`src/backend/inferredEnrichment.ts` 过滤低质量注解。统一查询、跨文件精确失效与语言值提示仍待实现。

## 2. 保留引擎 API 索引

[统一语义索引](../architecture/semantic-index.md)的 L3 通过适配器读取已有引擎事实。`typings/process-api.json` 和 `typings/<role>/KBEngine/` 保留进程可见性；`src/kbeModuleIndex.ts` 的 `KBE_SYMBOLS` 是补充说明和兼容别名的精选子集。已知角色走 `processApiSymbols` 与 `filterKbeSymbols`，保留 API 参数、返回值、文档、源码位置和 `kbe-stub` 虚拟文档。引擎版本信息沿用 `src/backend/engineApiMetadata.ts`。通用脚本遵守共享入口的可见范围。

| 变化 | 应更新 | 必须保留 |
| --- | --- | --- |
| 翻译、显示语言或普通配置值 | 相关记录和可见提示 | 引擎 API、进程桩和无关的类型结果 |
| 配置字段类型、DEF 属性或业务函数返回值 | 对应契约和反向依赖 | 引擎目录、别名、文档与其他角色的结果 |
| 引擎根、版本、角色或 API 清单变化 | 受影响的引擎视图与调用方 | 其他工作区和未受影响的角色 |

引擎身份包含工作区、引擎根、版本、角色和 API 清单指纹。翻译和业务批次号不参与引擎键。保留按角色的 `executionEnvironments` 和独立 `stubs/_shared`。拒绝发布遮蔽 `KBEngine`、共享包或基础实体桩的业务产物。用户路径冲突只报告。迁移前后按角色对照补全、悬停、签名和 F12，尤其验证 Base 专用符号不进入 Cell。新增查询不可用时仍能走原有引擎路径。

详见[引擎 API 覆盖差异](./engine-api-coverage.md)。八个进程的 502 项查询均命中，其中 78 个不同名称缺少精选条目。补充说明时保留进程签名，不把缺说明当成缺 API。

## 3. Pyrefly 的输入与证据

在 Windows、Pyrefly 1.5.2、目标 Python 3.7 下，用一个显式注解对照函数和五个无返回注解函数实测。基础桩声明 `Avatar.get_ids() -> list[int]`，业务模块通过 `from entity_types import Avatar` 引用。下表按获得具体返回类型的函数计数，排除显式对照。

| 附加参数 | 结果 | 观察 |
| --- | --- | --- |
| 无 | 0/5 | 五个函数均为 `Incomplete` |
| `--check-unannotated-defs=true` | 0/5 | 仅检查函数体不够 |
| `--infer-return-types checked` | 2/5 | 实体方法调用和字符串推导式成功 |
| 两项同时启用 | 4/5 | 直接列表、同文件调用、实体调用和字符串推导式成功。空列表后 `append(1)` 仍为 `Incomplete` |

四组实验已在 Windows、Pyrefly 1.5.2、目标 Python 3.7 下重跑。显式注解对照 `explicit_control` 在四组中始终为 `list[int]`；其余五个函数计入表中。可复现源码位于 [`tests/fixtures/pyrefly-return-inference/sample.py`](https://github.com/cuihairu/kode/blob/main/tests/fixtures/pyrefly-return-inference/sample.py)，基础声明位于同目录 `entity_types.pyi`；源码按 LF 规范化后的 SHA-256 为 `b0c861c94ca500e2277ca5fa46ad97a179fe5f8e30b5d2db31348e3c87617790`。与早先记录相比，只有 `--infer-return-types checked` 的组由 1/5 修正为 2/5，原因是字符串推导式也获得了 `list[str]`。生产仍按二进制能力探测参数，完整源码推导结果还需结合实际工程验证。目标命令示意如下，按角色重复传入必要的搜索路径。

按真实业务 import 形态另测了 [`pyrefly-business-import`](https://github.com/cuihairu/kode/tree/main/tests/fixtures/pyrefly-business-import)：`from config.GameTables import GAME_ITEMS` 和 `from Avatar import Avatar`。在 Pyrefly 1.5.2、目标 Python 3.7 下，原有 scripts/base + scripts 搜索路径使配置字段返回 `Incomplete`，实体方法调用已推为 `list[int]`；加入 `scripts/data` 后，配置字段也推为 `int`。因此 `runInfer` 在该目录存在时把 `scripts/data` 传给每个角色批次。stubgen 的目标仍只来自原始 scripts 源文件，`.kbengine/stubs/generated` 仍只作为输出目录，前轮产物不加入目标清单。

每批还会核对 `.py` 到 `.pyi` 的精确映射及角色输出目录。即使进程退出码为 0，缺少目标桩、桩写入其他角色，或输出早于本批次/源文件的结果都会判失败；失败批次不会更新完整缓存指纹。

业务 generated 桩只作为源文件映射后的提示候选，不加入 Python import 搜索路径。声明按作用域和名称一对一绑定；`Incomplete`、`Any`、`Unknown` 均丢弃。每个角色写入独立输出目录，一个批次失败不会阻断其他角色。

Pyrefly 候选按工作区/资产根、进程、模块和限定符号写入 `TypeQueryService`。未保存文档会被拒绝；Python 文档编辑立即使工作区推导代次失效，只有对应角色批次成功或完整缓存校验命中后才重新开放磁盘候选，避免依赖已更新时继续使用旧事实。

`TypeQueryService` 同时维护符号依赖有向边和反向调用方查询。符号删除/改名会清理关联边并淘汰依赖结果；移除工作区时按规范化根路径隔离清理。

推导缓存将每个模块的类型签名与普通源码值分开。`PRICE = 100` 改为 `PRICE = 200` 时签名不变，改为 `PRICE = '200'` 时签名变化。显式 `Literal[...]` 的值仍参与签名，并单独记录 Literal 指纹。后台运行按文件比较签名，仅对变化模块调用 stubgen；无关桩文件的时间戳保持不变。已有防抖调度器会合并连续保存，并在批次执行期间有新保存时，结束后仅补一轮最新状态。工具、配置和基础桩变更仍会使整个脚本根目录失效。Python 解析不确定时保守地对完整源码做哈希，避免漏掉类型变化。

每个变化模块批次都会根据生成桩的签名补算，直到签名稳定。重复签名视为递归环；每批最多三轮、60 秒，并为子进程设置超时。环、超时和轮数上限都会记录退出原因，并使批次失败，避免不完整结果进入完整缓存。

函数体返回分析继续复用 `functionReturnBodyInference`；`functionBodyTypeAdapter` 将已有注解和返回位置证据转换为共享递归 `TypeFact`，并通过 `TypeQueryService` 查询。无法解析的函数体保持缓存未命中。原有列表追加、嵌套元组和显式 `None` 行为保持一致。

函数体定位受模块、进程和限定符号共同约束。同名方法按类作用域选取；内置函数身份和无法解析的接收者不会回退到同名局部函数。旧式仅按名称查找遇到歧义时返回未命中。

局部返回值只读取当前函数内的写入。后续无条件赋值覆盖先前状态；完整 `if/else` 两支的赋值合并为联合类型；存在未初始化路径时保持未知。条件分支中的 `append` 会贡献元素类型，但不会假定该分支必然执行。

跨模块函数调用使用显式导入绑定（包括别名）和模块提供器。候选目标必须与调用方的工作区、资产根和进程角色一致。调用方到被调用方的依赖边写入 `TypeQueryService`；活动遍历再次遇到相同键时停止递归并返回未知。模块缺失或身份不唯一时保持未命中。

局部返回类型 Hover 现在以带版本的 `TypeFact` 写入统一查询服务。键包含源码缓冲区哈希，未保存编辑优先；重新打开且内容已变化的缓冲区也不会复用旧结果。关闭 Pyrefly 生成后，本地解析仍可运行；证据记录推导来源位置，Hover 会显示来源。

```text
pyrefly stubgen --python-version <version> --include-private
  --check-unannotated-defs=true --infer-return-types checked
  --search-path <role-stubs> --search-path <shared-stubs>
  --search-path <scripts> --output-dir <managed-batch> <source-files>
```

保留 `stubgen` 的只写托管目录约束。`infer` 可能写回源码，样例中的 `infer --dry-run` 只报告修改数量。旧版缺参数时使用兼容命令并记录降级。将生效参数和工具版本加入缓存键。退出码为零但文件缺失、过期或只有 `Incomplete` 时，不能据此宣布推导成功。

## 4. 查询与类型模型

查询携带工作区根、进程角色、模块、限定符号、文档版本和表达式位置。跨文件调用先解析导入，再解析接收者、类与继承关系。禁止只按方法短名跨类匹配。Base 与 Cell 的同名方法按各自的声明段和实现文件解析。

结果包含递归类型、来源位置、依赖版本和未知原因。下面是协议草案，字段名不代表已经发布的 API。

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

- 实体方法优先使用可解析的 DEF `<ReturnType>`，其次采用 Python 显式返回注解，最后分析实现。普通 Python 函数从显式注解开始。声明冲突应记录双方位置。
- `None` 表示确定没有返回值、显式返回空值或存在可到达的空返回路径。`Unknown` 表示信息不够，如接收者歧义、循环依赖或超出预算。源码显式声明的 `Any` 单独保留。
- 未知元素保留外层容器。空列表在收集写入前没有元素证据，最终仍未知才在存根中输出 `list[Any]`。有值返回但无法推导时输出 `Any`，悬停可说明原因。未知结果不计为精确推导。
- 合并所有可达分支，联合类型去重。区分字段缺失与字段值允许 `None`。只有导出器负责按项目 Python 版本选择注解写法和导入。

## 5. 从返回语句到调用方

```python
def get_ids(self):
    ids = []
    for item in self.getItems():
        ids.append(item["itemId"])
    return ids

names = [str(i) for i in self.get_ids()]
```

假设 `getItems()` 已绑定到返回 `list[Item]` 的方法，且 `Item.itemId` 对应的字典字段是 `int`。推导器先确定循环变量为 `Item`，再将写入的 `int` 合并到 `ids`。方法和调用表达式得到 `list[int]`。推导式再次绑定 `i`，分析输出表达式 `str(i)`，最终得到 `list[str]`。

| 场景 | 推导规则 |
| --- | --- |
| 字面量与嵌套容器 | 递归分析键、值和元素。元组保留位置和长度，`return 1, "a"` 对应 `tuple[int, str]` |
| 局部变量 | 在当前作用域内追踪可达写入。重新赋值替换旧值，分支汇合时合并各路径。嵌套函数的写入单独计算 |
| 容器变更 | `append`、`insert` 加入单个元素，`extend` 提取迭代元素，`dict.update` 分别合并键和值 |
| 推导式与内置调用 | 将迭代元素绑定到目标，再分析输出。先检查名称遮蔽，再应用 `list`、`sorted`、`range`、`zip` 等签名 |
| 函数调用 | 按确定的符号查询签名或函数体。记录调用依赖，对递归环和预算耗尽返回带原因的未知值 |

## 6. 配置类型与存根

配置字面量和 `kbengine.configData.schemas` 汇入同一 Schema。表包含模块、绑定、主键、行结构和来源。显式声明只覆盖已绑定的对应字段，其他字段由样本推导。不同样本的字段类型取并集，缺失字段标记为可选。

Python 字典行输出为 `TypedDict`，动态管理器按真实接口生成 `get`、下标或已存在的方法签名。单独的 `config_gen.pyi` 不会自动改变其他模块的同名对象。接入前必须验证实际导入路径。仅有 `source` 元数据也不能证明已经读取 Excel。

保留引擎、进程、实体和自定义类型存根。按角色隔离 `extraPaths`，保留用户的 JSONC、显式路径和 Python 版本。Pyrefly 的 `.kbengine/stubs/generated/` 供下游读取，排除在下一轮源扫描之外。源码就地分析，不复制整棵脚本树。配置同名桩只在生成标记与内容校验一致时自动更新，保留手写、已编辑及旧版无标记文件。

## 7. 配置值、常量与国际化

配置扫描一次产生五种可查询的事实。下列名称表示逻辑职责，底层复用文件解析和依赖图。

| 事实 | 键和内容 |
| --- | --- |
| 常量 | 限定符号 → 字面量、别名目标、定义位置。解析显式导入与模块别名，遇到环或动态表达式停止 |
| Schema | 模块与表绑定 → 主键类型、字段类型、可选性、来源。显式声明仅覆盖匹配字段 |
| 值 | 工作区、表、带类型主键和字段路径 → 静态值与源码范围。整数 `1` 与字符串 `"1"` 分开 |
| 引用 | 常量、限定函数的参数位或字段 → 目标表及字段。记录正向和反向依赖，检测循环和歧义 |
| 语言记录 | 语言表、ID、语种 → 原文、占位符和记录位置。界面语言与游戏文本语言分别选择 |

首批以已有 Python 配置和可静态确定的常量为输入，只解析源码。Excel、JSON 直读和任意运行时加载器需单独确认。下例展示目标交互，表名、字段名与函数签名均为示例。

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

在常量引用旁显示 **金币不足**。悬停显示 ID、多语言原文、常量定义和配置记录。两个位置分别提供跳转。行内文字仅绘制在可见范围，不写入源码。`addGold(10001)` 不显示译文。只有当 `sendError` 的接收者与参数位置明确绑定到语言表时，`sendError(10001)` 才显示。

1. 先解析限定符号或配置字段，再取得静态值。处理显式别名和能够唯一追踪的局部赋值。多条可达路径值不同则不贴标签。
2. 按声明的关系解析 `ITEMS[1001].nameId → LANGUAGE[20001]`。同一个数字可以同时是物品 ID 和语言 ID。仅凭数值、短函数名或字段后缀不能建立关联。
3. 优先显示所选语言，再查明确配置的回退语言并标明回退。两者都缺失时保留 ID，提供可定位的诊断。重复键冲突、引用环或动态 ID 不选择任意一条。
4. 对长文本截断行内展示，悬停保留全文。静态参数齐全且占位符语法已识别时才预览替换。动态参数保留原占位符。按纯文本展示，禁止执行配置表达式。
5. 缺失 ID、重复键、缺译和占位符不一致分别报告。只对已完整加载且绑定明确的表报缺失。动态引用不能作为删除“未使用”记录的依据。

语言源路径、常量命名、语种列、回退顺序、占位符语法和管理器方法由项目样例决定。本文未新增可用的 VS Code 设置。物品、技能、任务与地图可复用同一关系查询。

## 8. 结果合并、失效与验收

`TypeQueryService` 按作用域和版本提供符号、表达式、函数返回、成员、迭代元素、常量值和引用来源查询。基础契约、推导候选和最终展示分开保存。查询结果附带来源、依赖、版本和未知原因。解析身份不唯一时不借用同名函数。

跨 Rust/TypeScript 的 DTO 由 `kode-protocol::type_query` 与本地 `TypeFact` 对齐；共享样例 `crates/kode-protocol/tests/golden/type-query.json` 固定递归容器、显式 `Any`、`unknown`、声明 `conflict`、`None`、证据字段及完整 Python 角色查询键。改动线协议时，两侧都必须从同一 JSON 样例往返校验。

类型诊断也消费同一 `TypeFact`：字面量沿本地路径判定，简单变量可读当前有效版本的推导事实；未知、显式 `Any`、冲突或无法唯一归类的联合不升级为不兼容错误。确认冲突时，诊断关联到参与冲突的声明位置；确定的不兼容诊断同时关联调用实参事实和契约声明。

| 输入 | 应答 |
| --- | --- |
| 同一实体契约存在 DEF 与源码注解冲突 | 采用可解析的 DEF 并记录两处来源。普通函数沿用显式注解 |
| Kode 推得 `list[Any]`，Pyrefly 提供 `list[Item]` | 若元素是推导缺口则补为 `Item`。显式声明的 `Any` 不擅自收窄 |
| 已知 `list[Item]`，外部产物为 `Incomplete` | 保留精确结果，阻止低质量桩遮蔽真实模块 |
| 两个精确候选不兼容 | 保留双方来源，优先可信声明。无声明依据时标记冲突，不按完成先后覆盖 |

缓存键覆盖工作区、资产根、进程、模块、符号、文件版本、引擎与工具版本、有效配置及输入依赖。编辑使用内存版本，磁盘推导不得覆盖脏文档。删除、改名和配置切换要撤销旧绑定与反向边。提交结果前复核批次及依赖版本。

- **仅值变化**：价格从 100 改为 200，或译文发生变化，刷新相关值和提示。公开类型没有变化时跳过业务重推，依赖具体常量值的类型查询除外。
- **结构变化**：`price: int` 变为 `str`，只使引用该字段的类型和依赖模块过期。按公开签名哈希决定是否继续传播。
- **有限补算**：仅对出现新公共类型的依赖项安排补算，签名稳定即停。限制轮数与耗时，遇环记录原因。禁止让最终桩进入下一轮基础扫描。
- **兼容迁移**：Rust 逐步接管可复用查询，TypeScript 保留交互与导出。`shadow` 对相同快照比较类型、来源、进程边界和未知原因。通过后再替换旧查询，保留回退路径。

验收同时检查实际导入、Pyright 结果、编辑器提示及索引变化范围。比较冷启动、单文件保存、语言切换和配置改型的耗时、重推文件数与过期回包数。实现任务见仓库根目录 `todo.md` 的 KAPI、KTYPE 和 KVAL 条目。

返回类型行内提示和 Hover 共用 `queryPyreflyTypeFact` 的 `TypeFact`，由同一符号键和有效版本确定结果；行内位置仍由生成桩与源码的差异定位。源码已有返回注解时差异器不产生提示。未知、Any、Incomplete 等不确定结果不显示。参数和变量提示仍由镜像差异提供，后续迁移需另立验收。

容器元素成员补全只接受可确认的 list[Item] 等单元素容器事实。对 items[0].，从统一查询解析局部生产函数返回类型，并仅在当前文件存在唯一 Item 定义时列出其注解字段和方法。未知/Any、元素联合歧义、动态下标、缺少生产者或类定义不提供推导候选；items.member 不误当作元素访问。

实体方法和 mailbox 方法共享版本化 TypeFact 快照，键包含工作区、资产根、进程、`entity_types` 模块和限定实体方法。每个方法区分实现缺失、结果未知和已确认类型；只有确认为空返回才生成 None，缺失/未知按 Any 展示。方法返回注解按 KBEngine 的 Python 3.7 目标校验：PEP 604 联合改写为 Union，内建容器泛型改写为 List/Dict/Tuple/Set；无法解析或无法导入的名字降级为未知。生成器从返回注解收集 `typing`、KBEngine 和 kbe_types 导入。

实体方法返回事实由导出链解析一次，类型预览和生成源 CodeLens 复用相同的查询键、版本和 TypeFact。预览方法叶子展示同一返回注解，并保留键/版本元数据；方法行映射使用 section + method 名解析回 .def 源行。多工作区缓存按工作区隔离。
