# Python 统一类型推导架构

**设计决策 · 2026-12-15**　本文取代 2026-11-17 的 Python 类型策略（RUST-157），是 Kode 内部类型推导和存根生成的目标规范。各阶段的实现状态见下文。

同一工作区、进程、源码版本和代码位置上的表达式，Kode 只推导一次。悬停、补全、诊断、类型预览和 `.pyi` 导出使用同一个结构化结果。举例来说，若 `getItems()` 返回 `list[Item]`，调用者的局部变量、循环元素和生成的方法签名应分别得到 `list[Item]`、`Item` 和 `-> list[Item]`。

## 数据流和职责

```mermaid
flowchart TD
  A["Python AST 与作用域"] --> D["符号解析与依赖索引"]
  B["DEF、types.xml、引擎 API"] --> D
  C["配置字面量与声明式 Schema"] --> D
  D --> E["表达式与控制流推导"]
  E --> F["结构化类型、来源、未知原因"]
  F --> G["悬停、补全、行内提示、诊断"]
  F --> H["实体、配置、进程存根与类型预览"]
  H --> I["Pylance / Pyright"]
```

[语义索引](../architecture/semantic-index.md)提供文档快照、符号身份和依赖边。推导器根据这些事实计算类型。各功能只决定如何展示、筛选或输出结果。Pylance 和 Pyrefly 仍可独立分析用户源码。

| 层次 | 输入与输出 | 迁移时可复用的代码 |
| --- | --- | --- |
| 解析与绑定 | AST、导入、词法作用域、接收者和进程 → 唯一符号或歧义 | `typeExpressionAst.ts`、`kode-python/src/local_return.rs` |
| 领域类型 | DEF 属性、方法、别名、配置键 → 类型和定义位置 | `selfPropertyTypeInference.ts`、`configTypedDict.ts`、`configGetChainStubs.ts` |
| 表达式与函数 | 表达式、赋值、循环、分支和被调函数 → 返回类型及依赖 | `functionReturnBodyInference.ts`、`pythonReturnTypeInference.ts` |
| 消费与导出 | 同一查询结果 → 提示、诊断、预览或合法 Python 注解 | `hover.ts`、`entityTypeStubs.ts`、`exportConfigTypedDictStubs.ts` |

## 查询与类型模型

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

## 从返回语句到调用方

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

## 配置类型与存根

配置字面量和 `kbengine.configData.schemas` 汇入同一 Schema。表包含模块、绑定、主键、行结构和来源。显式声明只覆盖已绑定的对应字段，其他字段由样本推导。不同样本的字段类型取并集，缺失字段标记为可选。

Python 字典行输出为 `TypedDict`，动态管理器按真实接口生成 `get`、下标或已存在的方法签名。单独的 `config_gen.pyi` 不会自动改变其他模块的同名对象。接入前必须验证实际导入路径。仅有 `source` 元数据也不能证明已经读取 Excel。

保留引擎、进程、实体和自定义类型存根。按角色隔离 `extraPaths`，保留用户的 JSONC、显式路径和 Python 版本。Pyrefly 的 `.kbengine/stubs/generated/` 供下游读取，排除在下一轮源扫描之外。源码就地分析，不复制整棵脚本树。配置同名桩只在生成标记与内容校验一致时自动更新，保留手写、已编辑及旧版无标记文件。

## 缓存、失效与后端迁移

编辑器查询使用最新缓冲区。导出使用同一批次的稳定快照，写入前复核版本。文件保存、改名、删除、导入变化、DEF 或 Schema 更新时，沿依赖边使关联类型和调用方缓存失效。取消或过期的查询不能覆盖新结果。

目标由 Rust 负责可复用的语义查询，TypeScript 负责 VS Code 交互、协议适配和输出。在迁移期间，`ts` 与 `rust` 遵循同一结果约定，`shadow` 对同一快照比较规范化类型、符号和未知原因。按规则逐项迁移，验证一致后移除旧实现。

## 实现状态与验收

目前 TypeScript 的函数体分析供部分悬停和实体导出使用，Rust 的同文件调用解析主要依赖已有注解。配置推断和管理器声明仍分别生成存根。统一查询协议、跨文件数据流和后端一致性仍在规划中。

| 顺序 | 迁移范围 | 验收条件 |
| --- | --- | --- |
| 1 | 基础值、容器、返回语句 | 嵌套列表、混合元素、固定元组和未知返回值均产生可解析的注解 |
| 2 | 局部数据流、推导式、同文件调用 | 上例通过。重赋值、方法重名、分支缺失返回与递归均有反例 |
| 3 | 配置、跨文件调用与实体 | 修改配置字段后，调用方提示和桩同步更新。多工作区及 Base/Cell 同名符号互不污染 |
| 4 | Rust 查询和消费者迁移 | 同一组样例在三种模式下对照。悬停、预览和桩语义一致，实际导入通过 Pyright 检查 |

相关设计见 [DEF 与自定义类型存根](./def-pyi-stubs.md)。
