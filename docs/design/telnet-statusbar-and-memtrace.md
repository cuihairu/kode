# kode telnet statusbar 状态与依赖功能联动

状态：设计定稿（待实现）
日期：2026-12-01
关联：docs/design/mcp-http-transport.md（statusbar QuickPick 同型交互）

## 背景与目标

telnet 是引擎组件（cellapp/baseapp/loginapp/bots 等 `<telnet_service>`）暴露的运维面。现状：

- 探测/会话/面板已齐：`telnetService`（六态：unconfigured/closed/open/auth-required/auth-rejected/connected）、`telnetWebView`（面板：状态灯+白名单命令+快捷钮）。
- **但没有 statusbar 入口**——用户必须先开面板才知道 telnet 通不通；telnet 不通时，依赖它的功能（bots 控制、debugpy 注入、热更通道、内存/追踪类）静默不可用或点了才报错。

目标：加一个 **telnet statusbar 项**，实时汇总各组件 telnet 状态；点击展开 QuickPick，能直接进入/开启**依赖 telnet 的功能**，并在 telnet 不可用时如实标注「需要 telnet」而不是让功能裸跑失败。

## statusbar 项

位置：右列，priority 与 hotReload(98)/healthLight(91) 同带（取 94，避免打架）。

显示状态机（汇总全部 telnet target 的最差关键态）：

| 汇总态 | 图标+文案 |
|---|---|
| 无配置 | `$(plug) KBEngine telnet: 未配置` |
| 全部 closed | `$(plug) telnet: 关` |
| 有 open/auth-required | `$(plug) telnet: 端口开 (2/4)` |
| 有 connected | `$(check) telnet: 已连接 (3/4)` |
| 有 auth-rejected | `$(error) telnet: 密码被拒` |

数据源：`telnetService` 既有 probe 状态 Map（不新增采样管线）；服务无事件就 5s 轮询一次getState 汇总（轻量，不新建 telnet 连接）。

## 点击 QuickPick

```
KBEngine telnet (3/4 已连接)
  ├─ 打开 telnet 控制面板            （现 telnetWebView）
  ├─ 重新探测
  ├─ 依赖功能 ──────────────────
  ├─ $(check) Bot 控制 (botsControl)      ← 已连接可点
  ├─ $(check) debugpy 自动注入 (autoDebugpy)
  ├─ $(check) 热重载通道 (hotReloadTransport telnet 通道)
  ├─ $(circle-slash) 内存追踪分析 (新功能)  ← 需要已连接, 当前灰色+原因
  └─ telnet 设置…
```

规则：
- 每项标注依赖的组件（如「bots 控制 (需要 bots: 已连接)」），目标态不满足→灰色+原因文案，不消失。
- 点选可用功能=执行其现有入口命令（不重写编排逻辑，只做聚合入口）。
- 「telnet 设置」= 打开 `kbengine.telnet.*` 设置页；未配置时 QuickPick 顶部提示附 kbengine.xml `<telnet_service>` 开启片段（复用 telnetWebView 已有文案面）。

## 内存追踪分析（新功能，MEMTRACE-001..）

依赖 telnet 的原因：追踪要在目标组件 Python 层装采样器，最自然的注入通道就是 telnet `:python` 层（autoDebugpy 已趟平这条注入路径——短命客户端连-注-断，不占面板持久会话）。

设计要点：
- 注入：对已连接组件逐个走 autoDebugpy 同款短命 telnet 客户端，`:python` 切层后注入 tracemalloc 采样器（引擎目标 Python 3.7 兼容面：`sys.settrace`/`tracemalloc` 均在；不用 pympler，不引第三方）。
- 采样：快照 diff 模式——注入时取 baseline snapshot，间隔 N 秒（可配，默认 30s）再取对比快照，按「文件:行号」聚合 top 分配点；数据经 telnet 回传 JSON（大小受限，top 50 截断）。
- 展示：复用 Memory Monitor webview 面板加一个「Memory Tracing」tab（图表面已有），不动采样管线（machine UDP/watcher TCP 只看 RSS 总量，分配点明细必须走注入，两者互补）。
- 卸载：注入的探针带自毁命令（telnet 下发 stop+dump 后 `tracemalloc.stop()`），不残留常驻。
- 安全边界：Windows 引擎 telnet `:python` 可用性如实标注（autoDebugpy tick 里已有「telnet 注入不保证全平台」先例），不可用就禁用该项+写明原因。

## 实现拆分

### A. statusbar 面（TELNET-BAR-001）
- 新 `src/telnetStatusBar.ts`：汇总态纯函数 + StatusBarItem + QuickPick 组装；功能项注册表（id/命令/依赖组件/文案）。
- `extension.ts` 挂载：与 hotReload status 同带注册。
- 单测：汇总态矩阵、QuickPick 项生成（依赖满足/不满足两态）、文案。

### B. 联动入口（TELNET-BAR-002）
- 功能项注册表填实：botsControl / autoDebugpy / hotReload 通道的现有命令 id 接入。
- 「重新探测」接 telnetService 既有 probe 面。
- 单测：注册表完整性（每项命令 id 存在于 package.json contributes.commands）。

### C. 内存追踪 MVP（MEMTRACE-001）
- 新 `src/backend/memTraceInject.ts`：短命 telnet 注入器（复用/抽象 autoDebugpy 的连-注-断核心，不复制粘贴）+ tracemalloc 快照 diff 采集 + JSON 回传解析。
- `memoryMonitorPanel.ts` 加 tab。
- 单测：注入脚本模板（Python 3.7 语法校验）、diff 聚合、top 截断。
- 真机验收：本地 kbengine 起服 → statusbar 点选内存追踪 → 面板出 top 分配点；断服后探针不残留。

## 验收清单

1. telnet 全关：statusbar 显示「关」，依赖功能项全灰+「需要 telnet」。
2. 组件开 telnet 未配密码：显示「端口开」，auth-required 项灰。
3. 连接后：bots/debugpy/热更 三项可点且能进各自功能；内存追踪可点。
4. 内存追踪跑一轮：面板出按文件:行聚合的 top 分配点；stop 后组件内 `tracemalloc.is_tracing()==False`（经 telnet 验证）。
5. 现有 telnetWebView/autoDebugpy/botsControl 回归全绿。

## 明确不做

- 不做 telnet 状态推送式实时（引擎无事件面，轮询足够）。
- 不做 memray/第三方分配器级追踪（引擎 Python 3.7 基线，tracemalloc 够 MVP）。
- 不做跨机远程组件的追踪（先本机闭环，fleetd gateway 到位后另立）。
