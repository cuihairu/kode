# TS 还是 Rust：后端怎么选（`kbengine.core.backend`）

扩展自带两套语言服务实现：原始的 TypeScript 面与 Rust 核心（`kode-server`，kode2）。`kbengine.core.backend` 决定谁服务、怎么服务。开关是活的——改动经既有配置变更链即时重装配轨道（不重载窗口），且永远可逆；任何非法值一律回落 `ts`。

先讲清本页其余内容都依赖的一个区分：扩展实际有**两条车道**，后端开关只管其中一条。

- **服务车道**（交互式请求：定义、悬停、补全……）——按模式分轨。`rust` 由 kode-server 服务；`ts` 纯 TypeScript 服务；`shadow` 由 TypeScript 服务并镜像比对。
- **工具车道**（命令级分析：def 格式化、def MD5、客户端 SDK 生成、trap 三规则、配置派生/解析、消息表……）——**只看二进制在不在，不看模式**。这些面只要 kode-server 二进制能解析到就会走 Rust，任何模式下都一样；二进制缺失时各面回落自己的 TypeScript 实现或如实报"无操作"（以各面自己的文档为准）。

## 三种模式一览

| | `rust`（默认） | `ts` | `shadow` |
| --- | --- | --- | --- |
| 服务车道 | kode-server 优先服务；空结果 / 失败 / 2 秒交互预算耗尽时回落 TS | TS 服务；Rust 服务车道关闭，切换瞬间停掉进程 | TS 服务 |
| 影子镜像比对 | 不跑（rust 服务轨道不走 compare） | 不跑 | `textDocument/definition` 与 `textDocument/diagnostic` 两面同参请求镜像给 kode-server，结果（`match` / `diff` / `rust-error` / `rust-timeout` / `rust-unavailable`）只进差异日志，永不改变你看到的内容 |
| 诊断面 | TS 基础面在先，Rust 补充诊断异步并集（`.def` 面需五个 def 细分开关全开；Python create-params 面仅 Rust 有）；Rust 失败/超时静默保持 TS 面 | 仅 TS 面 | 仅 TS 面（诊断面同时是两个镜像面之一） |
| 工具车道 | Rust 优先 | **仍然 Rust 优先**——工具车道只要求 kode-server 二进制在位 | Rust 优先（与 `rust` 相同） |
| kode-server 进程 | 按需拉起 | 切换瞬间停止；此后的工具车道调用若二进制在位会重新接上 | 按需拉起 |
| 语料镜像给 Rust | 开（每 8 文件让路交互一帧；镜像轮代际单飞） | 关 | 开 |
| 差异日志 | 不写 | 不写 | 写；经 `kbengine.core.showShadowDiffLog` 查看 |

相关配置：`kbengine.core.serverPath`（二进制路径；留空自动按扩展根下 `target/{debug,release}/kode-server` 探测；`rust` 下探测落空则服务车道回落 TS）与 `kbengine.core.shadow.timeoutMs`（镜像请求超时，默认 2000；超时只记 `rust-timeout`，不改变任何行为）。

## 服务车道各面逐项

以下每个面在 `backend=rust` 且二进制在位时都是 **Rust 优先 + TS 回落**：Rust 应答生效；空结果、失败或 2 秒交互预算耗尽则把请求交给 TypeScript 实现。失败永远不会砍掉能力——哨兵设计区分"Rust 权威的无结果"与"Rust 失败"，失败时 TS 面照常跑。`shadow` 下以下全部由 TypeScript 服务，只有标注的两面额外镜像。

| 面 | 说明 |
| --- | --- |
| 定义跳转（F12 / 悬停链接） | 同时是 shadow 镜像面 |
| 悬停 | |
| 补全 | |
| 补全项 resolve | |
| 查找引用 | |
| 文档符号（大纲） | |
| 工作区符号（Ctrl+T） | 应答带 readiness 面（IDXRECON-17）：语料还在追赶索引时 Rust 自报 `partial`，此时空集是「还没找到」而非「项目里没有」，该应答回落到常驻的 TS 索引链 |
| prepareRename | |
| 重命名 | `.def` 实体重命名驱动 def↔py 全语料重命名管道 |
| 代码动作 | |
| 签名帮助 | |
| 诊断——`.def` 面 | Rust 补充按消息键并集进 TS collection；需五个 def 细分开关全开，否则整面保持 TS |
| 诊断——Python 面 | TS 基础面 + Rust 补充；create-params 检查只在 Rust 侧有 |

服务车道保护：每个请求竞速 2 秒交互预算；启动失败按 client 记账，楔死的服务端不可能挂住编辑器（请求回落 TS）。

## 工具车道各面（只看二进制）

以下面经命令级 RPC 腿调用 kode-server，与后端模式无关：

- `.def` 原生格式化——**仅 Rust**；无二进制时格式化器如实返回"无编辑"
- def MD5（引擎格式 MD5）——**仅 Rust**；无二进制时工作区 MD5 如实报"未知"，不给错值
- 客户端实体 SDK 生成——Rust 主路径；Rust 不可用回落 TypeScript 生成器
- Trap 三规则（fixedDict 嵌套改写 / 已销毁实体引用 / timer 清理）——Rust 回结构面、消息渲染留 TS；应答畸形则整面作废回 TS 分析器（禁部分采用）
- 配置派生 / 配置解析、工作区锚点扫描、消息表构建、def 首扫符号提取、self 属性流 / None 诊断、RPC 参数个数检查、局部返回类型推断、space 导航、cellData 键补全、索引事件归并

命令腿保护：连续超时开熔断（`kbengine.core.restart` 或进程重建复位），把工具车道导回 TS，不再对楔死进程空烧预算。

## 哪些面从来不依赖 kode-server

以下在三种模式下行为完全一致，与后端开关无关：

- pyrefly 桩推断（`kbengine.infer.*`——Python 工具链，独立发现 / 自动安装 / 版本闸）
- Python 索引及其 TS 侧服务（`rust` 轨道下全量首扫不再随激活自启，首个 TS 面查询才懒补扫）
- 引擎生命周期：服务端启停、telnet、热重载、日志尾随
- Webview 面板、代码/实体生成器、配置自动发现、数据库模拟与漂移校验、依赖图、流程图
- Wireshark/协议工具链分析（乘 `kode-kbengine` CLI——另一个二进制，走 `kbengine.protocol.cliPath`，不是后端开关）
- 内建 Kode MCP（`kode-mcp` 二进制，`kbengine.mcp.enabled`——同样不是后端开关）

## 该选哪个模式？

- **`rust`（默认）**——想要最快最全的应答与 Rust 独有能力（def 格式化、def MD5、Rust 侧诊断补充）。装了或打了二进制的项目一律推荐。
- **`ts`**——kill-switch。Rust 核心行为异常（楔死、崩溃循环）连 `kbengine.core.restart` 都救不回来时，切到 `ts` 立即停掉服务车道，用户无感回退；交互行为回到纯 TypeScript 实现。工具车道在二进制在位时照常使用。
- **`shadow`**——信任服务车道前的等价性验证：TypeScript 照常服务，定义与诊断请求同步给 Rust 交叉核对，差异落差异日志。想在自己的语料上度量 Rust 与 TS 的等价性且不改变任何行为时选它。
- **完全没有二进制**（pure-ts VSIX，或 `rust` 下自动发现落空）：服务车道反正就是 TypeScript；工具车道按面如实降级。装平台 VSIX（随包 `bin/kode-server`）或 `cargo build -p kode-server --release` 即恢复——装完跑一次 **Developer: Reload Window** 让激活链重新发现二进制。

## 怎么判断当前在哪条轨道、怎么切

- 状态栏 **Kode 核心** 灯（优先级 94）：显示当前车道（Rust / Rust 降级 TS / TS / 对拍）；点击打开 `kbengine.core.statusQuickPick` 聚合菜单——后端模式日志、复制 kode-server 启动命令、独立终端运行 kode-server。
- 状态栏 **Core 健康** 灯（优先级 91）：每 10 秒探活 kode-server（2 秒预算竞速）；六态——`off`（backend=ts，整灯隐藏）、`bypassed`（配了 rust/shadow 但二进制落空——实际在跑 TS）、`unresponsive`、`degraded`（探针过但命令腿超时）、`ok`、`idle`。点击看详情、重启或切轨道（切换写 `kbengine.core.backend`）。
- 命令：`kbengine.core.restart`（停进程，下次请求按当前配置重建）、`kbengine.core.statusQuickPick`、`kbengine.core.healthPanel`、`kbengine.core.showShadowDiffLog`、`kbengine.core.standaloneTerminal`。

事实锚点：`src/backend/kodeCoreGate.ts`（模式解析、`serveFromRust`、`runInRust`、熔断）、`src/backend/kodeCoreShadowFaces.ts`（服务面、影子比对）、`src/languageProviders/*`（提供器接线）、`src/kodeCoreHealthLight.ts`（六态灯）、`src/kodeCoreGateWiring.ts`（命令与车道重装配）、`src/sdk-gen/clientSdkGenerator.ts`、`src/defMd5Check.ts`、`src/backend/defFormat.ts`。
