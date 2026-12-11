# realNavBurst — 真机 F12 连按卡顿标准回归（NAV-REAL-001 / IDXRECON-01）

真实 VS Code 扩展宿主（`@vscode/test-electron` + 本机 VS Code）里的
「F12 → 跳转 → **关闭跳转页** → 再 F12」循环压力测试。**不是 fake-vscode 模拟**：
fake 路径结构性测不出该卡顿（绕过真实 F12 入口 + `isDirty=undefined` 使关闭成空操作），
判例见 `docs/design/index-invalidation-redesign.md` §1。

## 一条命令

```bash
pnpm run test:navburst
```

等价于 `node tests/perf/realNavBurst.runner.cjs`。退出码：`0` = 无卡顿（最慢 <1000ms），
`2` = **复现卡顿**（最慢 >1000ms，判定 REPRODUCED），`1` = 运行错误。
结尾打印 COLD / WARM / STORM 三相数字表（f12/pyOnly 耗时、队列积压、
hoverTimeouts 预算超时层、逐请求决策日志）。
钉了 `KODE_NAV_BACKEND` 时另打印 `core track`（扩展侧读回的模式与解答轨）、rust 腿的
`SERVE-FACE`（直连 kode-server 探 entities.xml/types.xml/.def 定义面：作答/落点/无落点/错误）
与每轮 `STORM queue`（轮末 `indexTasksQueued`）。

## 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `KODE_NAV_FILES` | 2000 | 灌量 Gen*.py 文件数（大仓压力） |
| `KODE_NAV_ASSIGN` | 300 | Inst*.py 赋值桥文件数（组合根输入） |
| `KODE_NAV_BURST` | 10 | 每相循环次数（F12→关页→F12 的「次」数） |
| `KODE_NAV_JUMPLOG` | 1 | `0` = 关 jumpLog（A/B 排除诊断日志 IO） |
| `KODE_NAV_CODELENS` | 1 | `0` = 关 CodeLens（A/B 排除跳转页 CodeLens 重算） |
| `KODE_NAV_INVMRO_MAX` | 1008 | invalidateMroForFile 单请求调用数上限（IDXRECON-02 锚；探针实测基线 1008，旧的 148 是 jumpLog 环形缓冲截断低估；重构后必须 `=0`） |
| `KODE_NAV_RESCANS` | 0 | `N` = COLD 前强制 N 轮全量重扫（`resetForRescan`），造出扫描积压做 IDXRECON-14 的 A/B；构建缺该导出时记 `missing` 并继续 |
| `KODE_NAV_SKIP_PYCOLD` | — | `1` = 跳过 PYCOLD 探询（否则探询会先把积压吃掉，首按测不到） |
| `KODE_NAV_TRACE` | — | `1` = 打开定义请求入口/返回的 `[kode-jump][boot]` 标记（IDXRECON-15 冷启动归因：两标记之间 = 链内耗时；取消也有 `exit-cancel`，入口/出口数不等即 FAIL） |
| `KODE_NAV_TRACE_DETAILED` | — | `1` = 另记每次定向 `.def` glob 的耗时（`targeted-glob <名> <ms> n=<命中数>`） |
| `KODE_NAV_BACKEND` | — | `ts`/`rust` = 激活前以用户级设置钉住 `kbengine.core.backend`（`runTests` 带显式目录不套工作区设置，故写 user 级），做 IDXRECON-19 双轨 A/B；`rust` 腿若实际落到 ts 直接 FAIL |
| `KODE_NAV_KEEP` | — | `1` = 保留临时 fixture 目录（`%TEMP%/kode-nav-real`） |
| `KODE_VSCODE_EXE` | 自动 | 覆盖本机 VS Code 可执行路径 |
| `KODE_VSCODE_VERSION` | 1.141.0 | 本机 VS Code 缺失时的独立下载版本 |

## Fixture 形状（runner 自动构建）

- `scripts/entity_defs/Avatar.def` + `scripts/base/Avatar.py`（调用方，光标落在
  `equipInfo.getItemID()`）+ `types.xml`（`ITEM_INFO`/`ITEMINFO_LIST` FIXED_DICT，
  `implementedBy` 指向 pickler）；
- `scripts/common/item_base.py`（深继承 + 20 方法，跳转目标——每次重开目标页都全量
  重算 CodeLens 链）+ `item_ext.py`；
- `scripts/user_type/ITEM_INFO_IMPL.py` / `ITEM_INFO_LIST.py`（pickler 三方法闭合环）；
- `scripts/common/inst/Inst*.py`（`KODE_NAV_ASSIGN` 个赋值桥）+ `scripts/base/gen/Gen*.py`
  （`KODE_NAV_FILES` 个灌量，`generate-perf-assets.mjs` 生成）。

## 本机/CI 跑法

- **Linux（含 CI）**：需要显示，无头 CI 用 `xvfb-run -a` 包一层：
  `xvfb-run -a pnpm run test:navburst`。runner 在 `DISPLAY` 缺失时直接报错
  （不静默兜底）；Linux 打包版 `code` 以 `--no-sandbox` 启动。
- **VS Code 解析**：优先 `KODE_VSCODE_EXE` / Windows 本机安装路径；都没有则
  按**宿主平台**下载 `KODE_VSCODE_VERSION`（默认 1.141.0），缓存到
  `~/.vscode-test`，后续跑次直接复用（冷机首跑有一次 300MB 级下载）。
- **扩展须先编译**：runner 用 `extensionDevelopmentPath=仓库根`，入口是
  `out/extension.js`，先 `pnpm run compile`（或 `npx tsc -p ./`）。
- 小规模冒烟（约 1 分钟）：`KODE_NAV_FILES=300 KODE_NAV_ASSIGN=60 KODE_NAV_BURST=3`。
- 源码级钉：`tests/realNavBurstRunner.test.ts`（平台探测/缓存/display 闸/环境位透传/退出码合同/README 表）。

## 测试场景（suite 内三相）

1. **COLD**：工作区刚打开、首扫未收敛，20ms 间隔连续循环 ×`KODE_NAV_BURST`；
2. **WARM**：索引稳定后同循环（4s 静置后）；
3. **STORM**：30ms 间隔狂按 ×3 轮（用户「连续按多次就会卡」的急性子按法）。

每循环都在**调用方页**上按 F12，跳转后**关闭目标页**再按——与用户真实操作一致。
每相同时跑 python-only 配对探针（`probeDefinitionTimed`）分离「框架层 vs Python 定义链」，
并记录 `invMro`（`getInvalidateMroCallCount` 增量 = 该次请求触发的
`invalidateMroForFile` 次数，IDXRECON-02 失效刷屏锚）。**锚点实测（2026-12-09 探针版）：
单次冷请求 1008 次**（此前日志口径 148 系 jumpLog 环形缓冲 400 行截断的低估）。

## 真机坑（runner 已内置处理，手动跑脚本时注意）

- **`ELECTRON_RUN_AS_NODE`**：本 agent 宿主注入 `ELECTRON_RUN_AS_NODE=1` 会被子进程继承，
  `Code.exe` 启动即进 Electron node 模式（把工作区路径当 JS 入口），extensionHost/
  shared-process 全崩 code 5。runner 启动前 `delete process.env.ELECTRON_RUN_AS_NODE`
  和 `NODE_OPTIONS`（打包应用拒绝该变量）——**别删这两行**。
- 优先复用本机 VS Code（`Code.exe` 直启 GUI 主进程）；缺失才 `downloadAndUnzipVSCode`
  独立下载（本机有代理时下载常被拦）。
- 扩展宿主用隔离 user-data/extensions 目录，不碰机器全局配置。

## 基线（2026-12-09 实测，5000+600 文件）

| 相 | F12 耗时 |
|---|---|
| COLD 连按第 1~4 次 | 1585 / 1653 / 1578 / 1602 ms |
| COLD 后续 | 60~300 ms（偶发 600~1300ms 尖峰） |
| WARM | 40~130 ms |
| STORM | 单次最差 782 ms |

重构目标（设计档 §6）：冷启动连按 **<200ms**、失效刷屏 **148→0**、warm/STORM 不劣化。
数字改好后须更新 `docs/perf/` 前后对照表（IDXRECON-07/11/15）。
