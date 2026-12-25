<p align="center"><img src="resources/logo.png" width="64" height="64" alt="logo" /></p>

<h1 align="center">Kode — KBEngine Development Environment</h1>

<p align="center">
<a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue.svg" alt="License" /></a> <a href="https://code.visualstudio.com/"><img src="https://img.shields.io/badge/VS_Code-1.82.0+-blue.svg" alt="VS Code" /></a> <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-4.x-blue.svg" alt="TypeScript" /></a> <a href="https://github.com/cuihairu/kode/blob/main/todo.md"><img src="https://img.shields.io/badge/Rust%20Core-v0.2%20WIP-CE422B.svg" alt="Rust Core (v0.2, work in progress)" /></a> <a href="https://marketplace.visualstudio.com/items?itemName=cuihairu.kode-kbengine"><img src="https://img.shields.io/badge/marketplace-v0.2.4-blue" alt="VS Code Marketplace" /></a> <a href="https://codecov.io/gh/cuihairu/kode"><img src="https://codecov.io/gh/cuihairu/kode/branch/main/graph/badge.svg" alt="codecov" /></a> <a href="https://cuihairu.github.io/kode/zh/"><img src="https://img.shields.io/badge/%E6%96%87%E6%A1%A3-blue" alt="docs"></a>
</p>

[English](README.md) | [中文](README.zh.md)

> **Kode** (KBEngine Development Environment) - 面向 KBEngine 的 VS Code 开发辅助扩展

## 简介

**Kode** 是一个为 [KBEngine](https://github.com/kbengine/kbengine) 游戏服务器框架提供语言支持、导航和辅助面板的 VSCode 扩展。

KBEngine 是一个开源的 MMO 游戏服务器框架，采用分布式架构。Kode 面向 KBEngine 的实体定义（`.def`）文件，提供语法高亮、补全、悬停、跳转、诊断，以及实体浏览器、服务器控制、日志、监控、依赖图面板和代码生成器。

## 每日构建

仓库每日自动从 `main` 构建并**滚动发布**到 [Releases 的 `nightly` 标签](https://github.com/cuihairu/kode/releases/tag/nightly)：每次构建替换上一版资产与说明（含构建时间、commit 与资产表），tag 恒为 `nightly`；正式版本（`v0.1.0`–`v0.1.3`）由已发布的 `0.1.x` 线手动出 tag。默认分支 48 小时无新提交时当天定时构建自动跳过；构建流程见 [.github/workflows/nightly.yml](.github/workflows/nightly.yml)。

| 资产 | 平台 | 安装 |
|------|------|------|
| `kode-*-win32-x64.vsix` / `kode-*-win32-arm64.vsix` | Windows x64 / ARM64（含 Rust 后台与协议 CLI） | 下载后执行 `code --install-extension <文件>` |
| `kode-*-darwin-x64.vsix` / `kode-*-darwin-arm64.vsix` | macOS Intel / Apple Silicon（含 Rust 后台与协议 CLI，未签名——见下方说明） | 下载后执行 `code --install-extension <文件>` |
| `kode-*-linux-x64.vsix` / `kode-*-linux-arm64.vsix` | Linux x64 / ARM64（musl 静态，含 Rust 后台与协议 CLI） | 下载后执行 `code --install-extension <文件>` |
| `kode-*-pure-ts.vsix` | 全平台通用（VS Code ≥1.82；纯 TS、无二进制，Rust 独有能力受限） | 下载后执行 `code --install-extension <文件>` |
| `SHA256SUMS` | 全平台 | 上述资产的完整性校验和 |

> **macOS 说明**：内置二进制当前**未签名/未公证**（无 Apple 开发者证书）。Gatekeeper 首次运行可能拦截并报「无法打开」；安装 VSIX 后移除隔离属性即可：
> `xattr -dr com.apple.quarantine ~/.vscode/extensions/cuihairu.kode-kbengine-*/`
> `pure-ts` 包不含二进制，不受影响。

> **已发布到 VSCode Marketplace**：[cuihairu.kode-kbengine](https://marketplace.visualstudio.com/items?itemName=cuihairu.kode-kbengine)
>
> 免本地构建也可用[每日构建](#每日构建)中对应平台的 VSIX（或全平台的 `kode-*-pure-ts.vsix`）；或按下文「安装」从源码构建。

## 本地测试口径

CI 与本地开发按改动面三路分流——改一行文档不该全量编译。

1. **文档改动**（`*.md`、`docs/**`、图片）：不编译。主 CI workflow 的
   `paths-ignore` 已跳过这些路径。
2. **代码改动**：只跑改动子集，不全量。
   - `pnpm test -- --testPathPatterns=<改动>`
3. **全量**（`pnpm test`）：仅以下情形触发——package.json / pnpm-lock.yaml、
   `.github/**`、Docker/Compose 配置、发布前。

## 核心功能

### 语法高亮
- [`.def` 文件语法高亮]
- [源码对齐的基础/容器/细节语义高亮]
- [容器类型（ARRAY, FIXED_DICT, TUPLE）高亮]
- [源码对齐的 Flags / DetailLevel 高亮]

### 智能提示 (IntelliSense)
- [类型自动补全]
- [Flags 智能提示]
- [DetailLevel 提示]
- [XML 标签提示]
- [**钩子方法自动补全 (36 hooks,全部带 KBEngine 源码调用位置)**]

### 代码片段
- [11 个常用 .def 代码模板 + 4 个 Python 热更模板(snippets/kbengine-python.json)+ 2 个 types.xml 类型别名模板(ARRAY 采用引擎 `<of>` 语法;BOOL/TUPLE 等引擎未注册类型已剔除)]
- [一键插入属性定义]
- [快速生成方法定义]
- [选区生成自定义代码片段(Generate Snippet from Selection,合并写入 `.vscode/kbengine-custom.code-snippets`)]

### 悬停文档
- [类型详细说明]
- [Flags 用途解释]
- [使用建议]
- [**钩子文档** (调用时机、函数签名、使用示例、源码位置)]

### 跳转定义
- [从 `entities.xml` 跳转到 `.def` 文件与实体脚本类(双落点,def 先)]
- [快速定位实体定义]
- [def 引用(Shift+F12)跨 def,含 self 属性访问、receiver RPC 调用与未保存缓冲区]
- [def 方法的跳转实现]
- [def 大纲文档符号与工作区符号搜索]
- [悬停时展开 def 链(`kbengine.hover.defChain`)]

### 重构支持
- [.def 文件内 F2 重命名属性/方法]
- [同文件同名声明与 Flags 作用域变体全部更新]
- [Parent 链与 Interfaces 混入的后代 def 复述自动同步]
- [如实边界：仅覆盖 .def 定义与引用面，Python 侧引用与 entities.xml/types.xml 不参与]
- [跨文件 def 重命名:读取未保存 `.def` 缓冲区、校验输入版本、名字冲突拒绝、同步已解析的 Python 引用与 receiver 匹配的 RPC 调用]

### 语法检查
- [实时语法验证]
- [源码可证实的 Flags / DetailLevel / 必填字段校验]
- [类型有效性检查]
- [def↔Python 方法一致性(`kbengine.diagnostics.checkDefMethodMissingInPython` / `checkPythonMethodNotInDef`)带 lint 与快速修复 code action]
- [进程拓扑校验(`kbengine.diagnostics.checkProcessTopology`)]

### 实体浏览器
- [侧边栏显示所有实体]
- [实体类型标识（Cell/Base/Client）]
- [快速导航]

### 钩子系统 (Hooks System)
- [36 个 KBEngine 实体脚本回调（逐条核对引擎源码，剔除无源码依据的条目）]
- [10 个分类：生命周期、数据库与归档、移动、空间、传送、陷阱、Cell、视野、控制权、客户端]
- [完整的钩子文档和使用示例]
- [源码位置标注]

### 热更新支持
- [热更新代码片段（4个,snippets/kbengine-python.json,Python 文件可用）]
- [KBEngine.reloadScript() 智能提示]
- [importlib.reload() Python 脚本热更新]
- [重载相关悬停文档和使用示例]
- [热更状态栏：关→就绪→发送中→已发送(未确认)→失败；完成无错只记「未确认」（不校验回执）；点击状态栏项打开热更审计日志]
- [热更回执：accepted ≠ applied——只有引擎明确回执 confirmed 才算 applied，否则停留在「已发送(未确认)」(三路径 transport_ok ≠ accepted ≠ applied)]
- [多目标热更批次汇总(`kbengine.hotReload.showBatchSummary`)与仅重试失败项(`kbengine.hotReload.retryFailed`)]
- [热更修订证据带来源(`kbengine.hotReload.showRevisionEvidence`);漂移证据按引擎版本留存]
- [结构性 `.def` 变更阻止自动热更并标记需重启]
- [临时编辑热更快捷动作(`kbengine.hotReload.tempEdit.run`):临时编辑→可选自动还原→reloadScript→结果回显;设置 `kbengine.hotReload.tempEdit.*`]

### 服务器管理
- [10个组件启动/停止控制]
- [实时状态显示（停止/启动中/运行中）]
- [进程 PID 显示]
- [组件独立日志输出]
- [状态栏显示运行数量]
- [支持自定义路径和环境变量]

### 日志查看集成
- [logger 连接入口与状态说明]
- [WebView 可视化界面]
- [多级过滤（级别、组件、关键词）]
- [正则表达式搜索]
- [日志导出（txt/log/json 格式）]
- [彩色日志级别显示]

当前 logger 协议适配尚未完成，扩展会明确提示该能力暂不支持，而不是假装已经接通官方协议。

### 嵌入式 Python 调试支持
- [自定义调试配置（.kbengine/debug.json）]
- [debug.json 按 JSONC 处理：自动接线 files.associations（只动自己键、已有值不覆盖；`kbengine.jsoncAssociation`）]
- [组件特定调试设置]
- [自动生成 launch.json]
- [通过 telnet 提示引导开启调试]
- [启动即 attach（`kbengine.debug.autoDebugpy`，默认关）：telnet `:python` 层注入、逐组件端口 5678-5682；`kbengine.python.debugpySync` 把包装进 `<assets>/scripts/common/debugpy`]
- [按 PID 附加到 KBEngine 组件进程]
- [路径映射配置]
- [命名目标按实例 debugpy 端口;选定解释器上 debugpy 预检]
- [附加截止与取消护栏;调试会话结束行为(`kbengine.debug.sessionEndBehavior`)]
- [经 SSH 的远程服务器(`kbengine.remoteServers.*`):远程进程选择、远程附加(`kbengine.debug.attachRemote`)、路径映射]
- [py-spy 性能剖析(`kbengine.debug.pyspyDump`)与工作台内调试状态]
- [启动目标按依赖序启动带环检测、真实就绪探测、按 targetId 分离实例、进程树清理]

### 监控面板
- [基于 machine + watcher 的运行态监控]
- [CPU、内存、实体数量与已核实 watcher 指标展示]
- [系统概览卡片]
- [组件详细指标卡片]
- [可视化图表（柱状图、曲线图）]
- [数据导出（JSON 格式）]

监控数据依赖 `machine` 发现和 `watcher` 查询共同提供。若 watcher 无响应，面板只保留 machine 返回的基础状态，不再把缺失的 watcher 指标伪装成完整遥测。

### Python ↔ Def 双向跳转
- [实体定义映射管理器]
- [从生成的 Python 文件跳转回 .def 定义]
- [Python 文件智能提示（自动补全属性和方法）]
- [自动扫描和建立映射关系]
- [支持多个 Python 生成路径配置]

### 实体依赖关系图
- [自动分析实体继承关系]
- [可视化实体依赖图（使用 Mermaid.js）]
- [显示 Base/Cell/Client 实体类型]
- [统计信息面板（实体数量、最大深度、最常引用实体）]
- [从图跳转到实体定义文件]
- [支持导出图表（PNG/SVG 格式）]

### 代码生成器
- [实体创建向导（逐步引导）]
- [10 个预定义模板（账号、角色、NPC、物品、怪物、场景、公会、队伍、邮件、空实体）]
- [自动生成 .def 文件（符合 KBEngine 格式）]
- [自动生成 Python 文件（包含钩子方法）]
- [自动在 entities.xml 中注册实体]
- [支持自定义属性和方法定义]
- [可配置输出路径和选项]
- [写前预检全部生成目标;计划预览带确认;原子替换;失败回滚部分生成]
- [向导内拒绝覆盖已有 `.def`/Python 文件;为未实现 def 方法生成空实现]

### Telnet 探测与会话联动
- [状态栏 + 服务器控制面板状态灯（已连接/已开启/密码被拒/未开启等）]
- [配置三级：设置项 / kbengine.xml `<telnet_service>` 段 / 引擎七组件默认端口表]
- [低频探测（默认 5s），探完即毁不占连接]
- [端口开启自动握手登录，密码只走 socket 不落日志]
- [面板命令输入（白名单 + 内置只读快捷命令）与输出流回显]
- [未开启时如实提示并附 kbengine.xml 开启配置片段]

### HTTP 快捷请求
- [设置 `kbengine.httpRequests` 列表：名称/URL 模板/method/请求头/请求体/启停/键位展示串，内置示例一条（默认停用），按默认热更新端点形态给出——等价 `curl -X POST 'http://127.0.0.1:8090/hotfix?module_name=entities.fight.FightAI' -d 'module_name=entities.fight.FightAI'`（`module_name` 在 query 与 body 各带一份，兼容不同服务端实现，同值重复无害）]
- [自定义模板变量：`${module}`（按 `__init__.py` 包边界扫模块路径，`entities/fight/FightAI.py` → `entities.fight.FightAI`；`base`/`cell` 角色目录无 `__init__.py` 不算模块段，模块名即文件名）、`${moduleBasename}`（末段一层模块名 `FightAI`）、`${filename}`（文件名）、`${line}`、`${sel}`；按字面替换、不做 URL 编码]
- [官方 VS Code 变量族同样可插（`${file}`=绝对路径、`${workspaceFolder}`/`${fileBasenameNoExtension}`/`${env:NAME}` 等）；两表都不认识的占位原样保留]
- [触发两路：命令面板 quick pick，或经 keybindings.json 为 `kbengine.httpRequest.run` 配 `args.name` 键位直发——打开 .py 按快捷键即发热更新]
- [执行流水进 OUTPUT「KBEngine HTTP 快捷请求」：`▶` 请求行 → `✓` 状态·耗时·回包；失败 `✗` 标记 + 错误弹窗，如实回执不悬挂]

### Rust 核心 (kode2)

Rust 核心与 TypeScript 扩展并行运行,经 stdio 讲同一套 LSP 面;后端可选且可回退:

- [双轨后端(`kbengine.core.backend`:`ts` | `rust` | `shadow`):`rust` = Rust 服务(2026-11-08 切换起的默认;缺二进制或调用失败回落 TypeScript),`ts` = TypeScript 服务(kill-switch),`shadow` = Rust 计算比对但 TypeScript 仍服务;随时可切回 `ts`。逐面对照与选型指引:[TS 还是 Rust:后端怎么选](https://cuihairu.github.io/kode/zh/guide/backend-comparison)]
- [影子差异日志(`kbengine.core.showShadowDiffLog`)按功能面报告 Rust 与 TypeScript 的分歧]
- [Rust 移植的 def 分析:消息表(`message_table.rs`)、依赖图、组件语义、数据库表、def MD5 重放、进程拓扑、客户端 SDK 生成,以及 KBEngine 线格式编解码(`wire_codec.rs`)]
- [Cargo workspace crate:`kode-server`(LSP)、`kode-parser`、`kode-types`、`kode-index`、`kode-scheduler`、`kode-root`、`kode-vfs`、`kode-python`(ruff AST 调用图与数据流)、`kode-corpus`]

### 消息表与客户端 SDK

- [实体消息表预览(`kbengine.messagetable.preview`)与 JSON 导出(`kbengine.messagetable.export`)]
- [客户端 SDK 生成(`kbengine.clientSdk.generate`)绑定活动 profile(`kbengine.clientSdk.outputDir`),输出带引擎 trace 并对引擎做消息号审计]

### 数据库 Schema 与漂移

- [只读表预览(`kbengine.database.previewTable`)带查询取消与超时生命周期(`kbengine.databaseQueryTimeoutMs`)]
- [Schema 影响预览(`kbengine.database.previewSchemaImpact`);结果列回连 def 源码]
- [漂移检查(`kbengine.database.checkDrift` / `checkAllDrift`)带证据复核(`kbengine.database.showDriftEvidence`)与模拟(`kbengine.database.simulate` / `exportSimulation`)]
- [按 profile 隔离数据库连接(`kbengine.database.open`)与表前缀(`kbengine.db.tablePrefix`)]

### 项目 Profile 与远程服务器

- [项目身份库 + profile(`kbengine.project.create` / `import` / `doctor` / `selectActive`;`kbengine.profile.start` / `kbengine.profile.health`);索引跟随 profile 切换]
- [经 SSH 的远程服务器(`kbengine.remoteServers.add` / `select` / `refresh`):远程进程选择、远程调试附加、py-spy]

### Python 工具链

- [逐文件 Python 类型桩(`.pyi`)带别名解析(`kbengine.python.exportStubs` / `exportTypeStubs`;`kbengine.python.stubDir` / `stubExport` / `stubEngineTypings`)]
- [def 调用链视图(`kbengine.python.showCallChain`)与调用链 inlay 提示(`kbengine.python.callChainHints`)]
- [Python 测试发现与运行(`kbengine.tests.list`)与构建任务提供器(`kbengine.build.previewTask`)]
- [Python 语言服务状态检查(`kbengine.python.serviceStatus`)]
- Ruff 格式化配置:一份 `[tool.ruff]` 段(最近的 `pyproject.toml`,默认行宽 88)统一驱动 lint 命令、一键格式化命令与生成器多行化;`kbengine.ruff.ensureConfig`(默认开)在缺失时以确认弹窗引导生成——见[命令指南](./docs/zh/guide/commands.md#kbenginepythonruffformat)

### Inlay 提示与类型推断

- [def 参数 inlay 提示(`kbengine.inlayHints.defParams`)与类型数据 inlay 提示(`kbengine.inlayHints.typeData`)]
- [悬停返回类型推断(`kbengine.hover.returnTypeInference`)与 Python 内建类型 inlay 提示(`kbengine.python.builtinTypeInlayHints`)]
- [data dict 键访问索引(`kbengine.python.enableDataDictIndex`)与引擎感知 API 元数据(`kbengine.python.apiMetadata`)]

### 遥测、指标与性能剖析

- [语言服务指标汇总(`kbengine.metrics.showSummary`)与活动任务计数(`kbengine.metrics.showActiveTasks`)]
- [扩展宿主 CPU profile 采集(`kbengine.metrics.startCpuProfile` / `stopCpuProfile`);宿主 CPU/RSS 体征、事件循环延迟、文件读取明细(`kbengine.metrics.fileReadDetail`)]
- [复现配置导出(`kbengine.diagnostics.exportReproSummary`)与扩展身份报告(`kbengine.extension.identity`)]

## 性能分析

对工作区全部 `.def` 文件做静态检查并输出优化建议(命令面板执行
**`Analyze Def Performance`**,报告写入 `KBEngine Def 分析` 输出面板,
同时以诊断形式落入问题列表):

- 引擎未注册类型(如 `BOOL`/`TUPLE`),实体加载会失败
- 属性缺少有效 `<Type>`、同属性重复 `<Type>` 的冗余定义
- `ALL_CLIENTS` 广播大负载类型(字符串/BLOB/容器/PY_*/VECTOR)的同步开销提示
- `DetailLevel` 配在无客户端可见旗标属性上的冗余字段
- 属性/方法名为 Python 关键字、方法与属性同名冲突(同文件)
- 属性/方法名/组件槽名命中引擎受限名清单(`ENTITY_LIMITED_PROPERTYS`),
  实体加载会失败
- 继承链跨文件同名(`Parent` 链与 `Interfaces` 混入):引擎把子类、父类、
  接口描述装入同一模块,属性/组件槽同名按域位相交拒绝(异域位可共存,
  `CELL` 别名先归一)、属性与方法同名全局拒绝、方法同名仅同段拒绝、
  组件槽与任何同名无条件拒绝,全部实体加载会失败,命中注明来源祖先

## 安装

> **已发布到 VSCode Marketplace**：[cuihairu.kode-kbengine](https://marketplace.visualstudio.com/items?itemName=cuihairu.kode-kbengine)。免本地构建可直接使用[每日构建](#每日构建)中对应平台的 VSIX(或全平台的 `kode-*-pure-ts.vsix`);或按下列步骤从源码构建后本地安装。

### 从源码构建并本地安装

```bash
# 克隆仓库
git clone https://github.com/cuihairu/kode.git

# 安装依赖
cd kode
pnpm install

# 编译
pnpm run compile

# 打包(vsce package 产出 .vsix)
pnpm run package

# 本地安装
code --install-extension kode-kbengine-*.vsix
```

## 文档

- 配置与使用文档位于 [docs/](./docs/)
- 配置说明重点见 [docs/guide/configuration.md](./docs/guide/configuration.md)
- 本项目已添加 VitePress 文档站点，可通过 `pnpm run docs:dev` 本地预览

## 版本策略

已发布版本线为 `0.2.x`，最新发布 `v0.2.4`（Marketplace `cuihairu.kode-kbengine`）。`0.1.x` 线止于 `v0.1.3`。

## 截图

### 语法高亮和智能提示
![def 语法高亮](./docs/screenshots/def-highlighting.png)

![def 智能提示](./docs/screenshots/def-intellisense.png)

### 实体浏览器
![实体浏览器](./docs/screenshots/entity-explorer.png)

### 依赖图
![依赖图](./docs/screenshots/dependency-graph.png)

### 日志查看器与监控面板
![日志查看器](./docs/screenshots/log-viewer.png)

![监控面板](./docs/screenshots/monitoring-panel.png)

## 开发

### 环境要求

- Node.js `^20.19.0 || >=22.12.0`（推荐直接使用 `.nvmrc` 中的版本）
- Git
- VSCode 1.82.0 或更高版本

### 开发步骤

```bash
# 1. 克隆仓库
git clone git@github.com:cuihairu/kode.git

# 2. 安装依赖
cd kode
pnpm install

# 3. 在 VSCode 中打开项目
code .

# 4. 按 F5 启动调试
# 会打开一个新的 VSCode 窗口（扩展开发主机）

# 5. 在新窗口中测试功能
```

### 项目结构

```
kode/
├── src/
│   ├── extension.ts              # 主入口文件
│   ├── languageProviders.ts      # 语言能力
│   ├── explorerProviders.ts      # 树视图与导航
│   ├── kbengineMetadata.ts       # KBEngine 元数据
│   └── ...
├── syntaxes/
│   ├── kbengine.tmLanguage.json  # 语法高亮规则
│   └── kbengine-color-theme.json # 配色主题 (KBEngine Dark)
├── snippets/
│   ├── kbengine.json             # def 代码片段 (11)
│   ├── kbengine-python.json      # Python 热更片段 (4)
│   └── kbengine-types-xml.json   # types.xml 类型别名片段 (2)
├── crates/                       # Rust core workspace (kode-server/parser/types/...)
├── tests/                        # vitest 功能测试
├── docs/                         # VitePress 文档站
├── resources/
│   └── docs/                     # 项目文档
├── .vscode/
│   └── launch.json               # 调试配置
├── package.json                  # 扩展配置
├── tsconfig.json                 # TypeScript 配置
└── README.md                     # 本文件
```

### 测试

```bash
# 运行测试
pnpm test

# 编译
pnpm run compile

# 监听模式编译
pnpm run watch

# 文档
pnpm run docs:dev
```

## 使用文档

详细的使用文档和开发指南，请查看：

- [VitePress 文档](./docs/) - 新版文档入口
- [设计文档](./resources/docs/vscode-extension-design.md) - 立项设计方案
- [快速开始](./resources/docs/vscode-extension-summary.md) - 开发者指南
- [命名方案](./resources/docs/plugin-name-suggestions.md) - 品牌设计

## 测试

两 runner 分层测试架构:vitest 承载全部功能测试(`tests/`,含纯逻辑层、
本地 KBEngine 仿真器层、fake-vscode 替身上的装配与 WebView 面板层,无需真实
KBEngine 环境即可全绿);mocha(`src/test/suite/`,11 个用例)只做编译产物
烟测,验证打包形态的 out/extension.js 可装配激活。带 KBEngine 源码检出时
自动追加"插件数据 vs 引擎源码"逐行校验用例。详见 [TESTING.md](./TESTING.md)
与[重设计说明](./docs/redesign.md)。

```bash
pnpm test           # 全量: vitest + 编译 + mocha 烟测
pnpm test:unit      # 仅 vitest(无引擎、无 VSCode 下载环境即可全绿)
pnpm test:coverage  # vitest + 覆盖率
```

## 贡献

欢迎贡献代码！请查看 [CONTRIBUTING.md](./CONTRIBUTING.md) 了解详情。

### 贡献指南

1. Fork 本仓库
2. 创建特性分支 (`git checkout -b feature/AmazingFeature`)
3. 提交更改 (`git commit -m 'Add some AmazingFeature'`)
4. 推送到分支 (`git push origin feature/AmazingFeature`)
5. 开启 Pull Request

## 许可证

本项目采用 Apache-2.0 许可证 - 详见 [LICENSE](LICENSE) 文件

## 致谢

- [KBEngine](https://github.com/kbengine/kbengine) - 优秀的游戏服务器框架
- [VS Code](https://github.com/microsoft/vscode) - 扩展的宿主编辑器
- 所有贡献者

## 联系方式

- GitHub Issues: [https://github.com/cuihairu/kode/issues](https://github.com/cuihairu/kode/issues)
- Email: cuihairu@gmail.com

## Star History

如果这个项目对你有帮助，请给一个 Star。

---

当前发布版本 v0.1.3，已以 `cuihairu.kode-kbengine` 发布到 Marketplace。已落地 161 条命令、150 个配置项（口径：`main` 的 `package.json` contributes）；[COMPLETED_FEATURES.md](./COMPLETED_FEATURES.md) 的功能清单是 0.1.x 时点快照，测试口径见 [TESTING.md](./TESTING.md)。

### Demo 热更新接收器

Demo 已包含 Base/Cell HTTP 接收器：HTTP 使用适配 Python 3.7.3 的 xreload 原位更新，官方通道使用 KBEngine.reloadScript；核验回执后状态栏显示「已应用」。安装、端口、验证步骤及边界见 [双通道说明](docs/design/demo-hot-reload.md)。
