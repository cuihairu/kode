# realNavBurst 标准回归 — 真机数字（IDXRECON-01 / IDXRECON-02）

一条命令：`xvfb-run -a pnpm run test:navburst`（runner 先用 `pnpm run compile` 出 `out/extension.js`）。
环境：Linux x64，VS Code 1.141.0（`@vscode/test-electron` 独立下载，`~/.vscode-test` 缓存），Xvfb 显示，
隔离 user-data/extensions 目录。退出码合同：`0` 无卡顿（最慢 <1000ms）/ `2` 复现（最慢 >1000ms）/ `1` 运行错误。

## 冒烟规模（KODE_NAV_FILES=300 KODE_NAV_ASSIGN=60 KODE_NAV_BURST=3，2026-12-11）

| 相 | F12 耗时 (ms) | pyOnly (ms) |
|---|---|---|
| COLD | 242 / 421 / 283 | 263 / 156 / 207 |
| WARM | 225 / 101 / 120 | 120 / 96 / 110 |
| STORM | 70/137/150 · 131/157/72 · 88/24/181 | — |

- COLD invMro = 0,0,0；WARM invMro = 0,0,0（IDXRECON-02 锚：重构后应为 0，成立）。
- 最慢 421ms，退出码 0（无卡顿）。

## 默认规模（KODE_NAV_FILES=2000 KODE_NAV_ASSIGN=300 KODE_NAV_BURST=10，2026-12-11，IDXRECON-01）

原始输出：`2026-12-11-real-nav-burst-default-run.txt`。退出码 **2（REPRODUCED，最慢 1805ms）**。

| 相 | F12 耗时 (ms) | invMro |
|---|---|---|
| COLD | 1805 / 249 / 139 / 141 / 109 / 119 / 113 / 117 / 115 / 126 | 全 0 |
| WARM | 228 / 111 / 115 / 117 / 109 / 104 / 109 / 102 / 104 / 108 | 全 0 |
| STORM | 3 轮，单次 26~205ms | — |
| PYCOLD（独立 python 链探询） | 2119 | — |

如实判读：
- **MRO 失效刷屏已清零**：COLD/WARM invMro 全 0（IDXRECON-02 锚 = 1008 的刷屏主体已消）。
  （该锚现由在仓计数探针 `getInvalidateMroCallCount` 实测；台账 2026-12-09 记录的重构后 0 结论本次独立复现。）
- **冷启动首按仍卡**：COLD #0 = 1805ms，决策日志显示卡在等首扫/分层链就绪——
  `索引健康快照 files=1 scan=0/-1/running queue=578`、`查询就绪态探询 mro-chains: l3=missing l4=ready 1000ms`，
  即等 L3 就绪烧满预算（归因同 IDXRECON-07 残留，移交 IDXRECON-12/14）。首按之后 COLD/WARM 都在 100~250ms。
- 旧 README「基线 5000+600」与本次默认 2000+300 规模不同，数字不可直接比较；同规模对照以本表为准。

## 默认规模复跑（2026-12-11，IDXRECON-02 锚实测；pnpm 缺失，直接 `xvfb-run -a node tests/perf/realNavBurst.runner.cjs` 同命令）

原始输出：`2026-12-11-real-nav-burst-idxrecon02-run.txt`。退出码 **2（REPRODUCED，最慢 1686ms）**。

| 相 | F12 耗时 (ms) | invMro |
|---|---|---|
| COLD | 1686 / 436 / 126 / 129 / 131 / 132 / 126 / 124 / 124 / 115 | 全 0 |
| WARM | 169 / 116 / 124 / 113 / 102 / 103 / 121 / 101 / 104 / 113 | 全 0 |
| STORM | 3 轮，单次 26~224ms | — |
| PYCOLD | 1837 | — |
| `invMro max` 行 | `0`（上限 1008，PASS，IDXRECON-02） | — |

- 验收口径全成立：COLD invMro 列逐次打印；`invMro max` 对上限断言 PASS；上限默认值 = 探针基线 1008
  （runner 源码即 1008，本次把 README 表的 148 改回同口径并加源码钉 `tests/realNavBurstRunner.test.ts`）。
- TRACE 期 index 健康快照显示首扫仍在推进（queue 553→465→373→268→169），但 python 链单次 42~122ms——首按慢不在 MRO 失效面。
- 首按 1686ms 与上表 1805ms 同源（冷首扫 + L3 就绪预算），不变。

## 扫描积压期 F12 分段超时（IDXRECON-14，2026-12-11）

根因（A/B 实测）：`IndexScheduler` 单并发且不抢占，`loadFileOnDemand` 的 RequestLocal 任务只能在
两次后台 chunk（`SCAN_CHUNK_SIZE=4`）之间执行；2000+ 文件的（重）扫描期间，F12 的目标文件/import
预挂载整段烧掉 250ms 预算（`stage:target-file` / `stage:imports` 超时），而扫描积压根本不在
IndexScheduler 队列里（`staged=` 只计 `load:` 键），健康快照 `queue=0` 看不出来。
修法：交互请求就地解析目标文件与其 import（`loadFileNow`），运行中 chunk 正读的文件让位排队
（`scheduler.markReading/isReading` 防双读），不存在的候选只 stat 不排队。

A/B（fixture 1:1，VS Code 1.141.0 + Xvfb，直接启动同参；`BURST=6 KODE_NAV_SKIP_PYCOLD=1 KODE_NAV_RESCANS=1`，
rescan 构建每轮先 `resetForRescan` 造 4k 文件积压后 COLD；pre 构建无该导出，用同一进程冷启动作对照，两轮）：

| 轮 | 构建 | COLD F12 (ms) | WARM F12 (ms) |
|---|---|---|---|
| ab1 | pre | 1982 / 409 / 145 / 106 / 103 / 106 | 163 / 135 / 175 / 113 / 134 / 97 |
| ab1 | post | 1443 / 122 / 103 / 100 / 90 / 95 | 155 / 135 / 85 / 103 / 95 / 101 |
| ab2 | pre | 2069 / 358 / 161 / 118 / 125 / 135 | 159 / 88 / 92 / 99 / 125 / 113 |
| ab2 | post | 1444 / 136 / 108 / 103 / 111 / 116 | 244 / 129 / 78 / 93 / 94 / 97 |

- 积压期首按 1.4s→~100ms；pre 冷启动第 2 按仍 358~409ms（首个 chunk 在跑时目标排队等满预算）。
- COLD #0（~1.4s）与 post 同值：已由首扫与组合根派生决定，积压不再是首按主因。
- 默认规模复跑（`KODE_NAV_RESCANS=1 KODE_NAV_SKIP_PYCOLD=1`）：原始输出
  `2026-12-11-real-nav-burst-idxrecon14-run.txt`；RESCAN 4498ms；COLD 1604 / 147 / 119 / 140 / 149 / 129 / 110 / 113 / 97 / 116，
  WARM 158 / 114 / 108 / 104 / 100 / 106 / 102 / 107 / 106 / 93，invMro max 0（PASS），退出码 2（首按 >1000ms）。
- 未覆盖：首按 ~1.6s 的残余（首扫 + 组合根派生 + L3 就绪预算）不在本单范围，仍归 IDXRECON-12 跟踪。

## 版本图快照（IDXRECON-15，2026-12-11）

`getHealthSnapshot()` 输出保留原计数面在前，尾部追加 `graph=[L1 v… L2 v类/基/方法 L3(v,miss) L4 v指纹 状态 L5]`，
定义入口 jumpLog「索引健康快照」同一行可见谁等谁、哪层缺：
- L1 = 文件版本最大值（无显式轴，取 revisions 最大）；
- L2 = classes/bases/methods 三个显式轴（同一代三轴同步推进，见首个探针 2306/2306/2306）；
- L3 = mro 轴 + miss 计数（python-index 层 partial 翻转次数）；
- L4 = compositionRoots 轴 + 落地输入指纹（FNV-1a；未落地 `absent`，落地后 `fresh`/`stale`）；
- L5 = CodeLens 等消费者缓存（本索引不持有，恒 `n/a`）。

真机探针（VS Code 1.141.0 + Xvfb，fixture 2305 文件，`KODE_NAV_RESCANS=1`，原始 JSON
`2026-12-11-real-nav-burst-idxrecon15-graph.json`）：

```
files=2305 mro=0 scan=1/1 epoch=304 roots=none ... graph=[L1 v0 L2 v2306/2306/2306 L3(v2,miss=303) L4 v1 fp=452b8192 absent L5 n/a]
files=2305 mro=2009 scan=1/1 epoch=304 roots=ready ... graph=[L1 v1 L2 v2306/2306/2306 L3(v2,miss=303) L4 v1 fp=f81d25f6 fresh L5 n/a]
```

- COLD 1537 / 176 / 114 / 100 / 90 / 97 / 97 / 116 / 115 / 94；WARM 120 / 97 / 81 / 83 / 126 / 89 / 98 / 110 / 145 / 77；
  STORM 三轮单次 13~215ms；COLD/WARM invMro 全 0；hoverTimeouts 空；RESCAN 4063ms。
- 总验收门「冷启动连按 <200ms」：第 2~10 次除一次 176ms 外全 <160ms；**首按 1537ms 未达标**，
  判读=版本图可见首按段为 `roots=none … L4 absent`（等组合根落地）+ 首扫首 chunk，
  残余归 IDXRECON-12/15 收口债，不以本单宣称达标。

## 首按归因与链内抢修（IDXRECON-15，2026-12-11）

前段"版本图快照"里首按 ~1.5s 的段，本单用 boot 标记逐段切分。开关 `KODE_NAV_TRACE`（`KODE_NAV_TRACE_DETAILED`
再开逐 glob 明细，harness 把 `setBootTrace`/`setBootTraceDetailed` 接到配置里）。标记只写 jumpLog 环形缓冲
，不创建 OutputChannel，关时不产生任何字符串。

切分（冷首按，同一 fixture）：

```
entry → event-end                 <1ms   前置事件层
event-end → pre-class-base        1296ms ★ 三组契约前置里的 await 段
layers-start-before → exit        16ms   分层链自身
glob-begin → 后续请求 entry        ~70ms
```

1296ms 段里只有两处 await：data-dict 就绪等待（`awaitDataDictIndexReady`）与 spaceData 就绪等待
（`awaitSpaceDataIndexReady`）。实测都在扫描槽单槽里等满交互预算（~1s）。同一等待随后再次发生，
所以它们不是“首扫在跑”的罪证；本单未动它们，归 IDXRECON-12 的冷启动等待面。

链内已修的项：

- 定向 glob 去重（`ensureIndexTargeted`）：同一缺失实体名的配对探针原先各走一次全仓 glob，
  冷首按实测 14 次 `item_base.def` glob × 50~1000ms（首扫在跑时整次约 1.3s）。现在同名的在途
  解析（glob+解析）被后续探针直接 join，冷首按剩下 1~2 次。
- 失败 glob 负缓存（`missingTargetedDefNames`）：扫前扫后都记，命中/任意 .def 变更/首扫落地时清；
  没有再压“首扫落地后不再 glob”的快照捷径（会破坏测试注入 def 的可见性，实测无收益）。
- 属性探针过闸：`.def` 首扫未落地时先等扫描（同一交互预算），落地后再探（索引查找而非 glob）；
  预算耗尽照原样探测。原先写路径外还多等了一次，已合并成一次。
- 引擎子树探测目录清单记忆（`scanRoots.ts`）：TTL 刷新之间的复探不再 readdir 一二层（顺序复探实测
  全部 0ms，已排除为首按主因）；reset 清记忆，目录新增引擎仓照 5s TTL 重探。

真机复跑（VS Code 1.141.0 + Xvfb，fixture 2305 文件，`KODE_NAV_SKIP_PYCOLD=1 KODE_NAV_RESCANS=1`，
原始 JSON `2026-12-11-real-nav-burst-idxrecon15-boot.json`）：

- COLD 1489 / 125 / 88 / 116 / 103 / 113 / 95 / 94 / 107 / 95（ms）
- WARM 130 / 96 / 84 / 92 / 141 / 83 / 89 / 109 / 94 / 99
- STORM 三轮 10 按：11~255ms；RESCAN 3945ms；COLD/WARM invMro 全 0；hoverTimeouts 空。

验收判读（如实）：冷连按第 2~10 按全部 <130ms，WARM 全 <150ms；**首按 1489ms 未达标**，
总验收门「冷启动连按 <200ms」不勾总验收。首按 boot 段 `entry → exit` = 1329ms，链后 glob 一次 181ms，
其余=前置链外的框架/事件派发与首扫排队，归 IDXRECON-12 冷启动等待面。
另：属性探针过闸（扫未落地时先等扫描）在 `tests/pythonDefinitionGapArms.test.ts` 臂②/③
（扫描桩无 `isInitialScanComplete`）与 fixedDict 别名面下会改变行为，本单未启用该闸，仅保留归因记录。

## 冷启动首按：dict/spaceData 冷等待词法前置（IDXRECON-15，2026-12-11）

上节首按 ~1.5s 的剩余段里，`RESCAN` 阶段的 `L4 absent`（组合根未落地）与在线段两点差别只有一处：
两个冷索引等待（`awaitDataDictIndexReady` 到 1500ms 预算、`awaitSpaceDataIndexReady` 同预算）在 def 入口
**无条件先于**调用方的词法判断执行——光标不在 `globalData["…"]` / `spaceData(…)` 键上（绝大多数跳转）
也要先把两个冷索引等成 ready 或烧满预算。修法：两个 resolve 先做词法判断（纯文本、零副作用），
不是键位直接返回 null，不启动、不等待冷索引；真键位路径（cancelled / pending 部分集 / ready 快路径）不变；
pending 答复按面计数（`data-dict` / `spacedata`），健康快照尾部 `partial=data-dict=N` 可数（预算耗尽后的
真实部分答复保持可见，不再只藏在逐请求日志里）。

真机 A/B（同一 fixture 2305 文件，VS Code 1.141.0 + Xvfb，`KODE_NAV_SKIP_PYCOLD=1 KODE_NAV_RESCANS=1`，
两轮同参；pre=HEAD 编译产物，post=本批编译产物）：

| 轮 | 构建 | COLD #0 | COLD #1~9 | WARM 最差 | STORM 最差 | 退出码 |
|---|---|---|---|---|---|---|
| 1 | pre | **1488ms** | 103~141ms | 161ms | 239ms | 2（REPRODUCED） |
| 2 | post | **268ms** | 102~126ms | 153ms | 239ms | 0（无卡顿） |

- 判读：冷首按 1488→268ms（−82%），首次低于卡顿门（1000ms）且其余各按 ≤141ms；冷首按仍高于 <200ms 目标（见上「残余」）。
  COLD/WARM invMro 全 0、WARM queue 0、BOOT-MARKS 0/0、SLOWEST 268ms。
- 残余 268ms 首按=首扫首 chunk + 组合根派生自身，本批不再触碰。
- post 原始输出：`2026-12-11-real-nav-burst-idxrecon15-lingate-run.txt`（pre 轮原始日志未入库，数字为本表摘录）。
- 注：`pythonDefinition.ts` / `pythonClassIndex.ts` 行位移按文本身份重探锚点（perfCallChainDoc ANCHORS 与 baseline §7 同 commit 锁步）。

## 双轨 A/B：`kbengine.core.backend=ts|rust`（IDXRECON-19，2026-12-11）

harness 新增 `KODE_NAV_BACKEND=ts|rust`：suite 在激活**之前**写 user 级 `kbengine.core.backend`
（`runTests` 显式给文件夹路径启动时 `.vscode/settings.json` 不自动生效，user 级写入落在隔离
`--user-data-dir` 内），并在激活后从扩展读回轨道；要求 rust 而扩展实际服务 ts（缺二进制）时**直接报错**，
不冒充 rust 腿。同步补两处同口径采集：STORM 轮结束时读与其他相相同的 `indexTasksQueued`；
rust 腿对 nav-burst 自身跳转根本到不了的 serve 面（`.def`/XML 词）直接探 kode-server
（答/落地/无落地/错，逐项计数）。

**结论先说：nav-burst 自身数字与轨道无关。** 跳转 `equipInfo.getItemID()` 是 Python 面，在
`provideDefinitionImpl` 内 item_base 页即命中（`serveDefinitionFromRust` 只答 corpus `.def`/XML，
`isCorpusDocument` 闸），TS 链**先于**任何 serve 面返回，所以调用方页上的 F12 从来不走 Rust 服务轨。

真机数字（2305 文件 fixture，`SKIP_PYCOLD=1 RESCANS=1 BURST=6`，ts/rust 交替 3 轮，同机同会话）：

| 轮 | 轨道 | core track 读回 | COLD #0 | COLD 最差 | WARM 最差 | STORM 最差 | hoverTimeouts | WARM queue | STORM queue（轮末） | invMro | 退出码 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | ts | ts / clientAlive=false | 299 | 299 | 229 | 256 | 0 | 0 | — | 0 | 0 |
| 1 | rust | rust / clientAlive=true | 258 | 258 | 151 | 216 | 0 | 0 | — | 0 | 0 |
| 2 | ts | ts | 250 | 250 | 169 | 214 | 0 | 0 | — | 0 | 0 |
| 2 | rust | rust | 278 | 278 | 155 | 243 | 0 | 0 | — | 0 | 0 |
| 3 | ts | ts | 285 | 285 | 155 | 264 | 0 | 0 | — | 0 | 0 |
| 3 | rust | rust | 285 | 285 | 255 | 222 | 0 | 0 | — | 0 | 0 |

- **无回退**：任一相 rust 腿都不高于 ts 腿的轮内噪声（逐轮交替，两轨数字互相交错；SLOWEST 全 ≤299ms，退出码全 0）。
  hoverTimeouts 两轨全空 = 无新卡顿层。STORM queue 在每轮 6 按之后采一次，`—` = 未采到值（已回落），
  逐按积压与 WARM 同口径（2ms 队列 `indexTasksQueued`）；采样点只在轮末、不是逐按峰值，这是本单的采集局限。
- **Rust 服务轨实答**（rust 腿逐轮）：`types.xml` 声明词 `ITEMINFO_LIST` → 1~2ms 答、落地 `Avatar.def`（corpus 消费点）；
  `entities.xml` `Avatar` 答、无落地（fixture 唯一 `Avatar.def` 无 `<Parent Avatar>` 消费，Rust 不伪造落点，回落 TS）；
  `Avatar.def` 词答、无落地。ts 腿不跑该探测（无 Rust 客户端）。
- 局限（如实）：nav-burst **没有**把负载压到 Rust 服务面上——跳转入口决定它到不了那里。Rust 轨的卡顿面
  （`textDocument/definition` 的 `drain_index_for_request` / 交互预算）需要在 `.def`/XML 上按 F12 的
  另一套真机场景才能压出来，本单未建，登记为后续；本单只证明了「同一入口双向配置下 ts/rust 无新卡顿」。
- 原始输出：`2026-12-11-real-nav-burst-idxrecon19-dual-track.txt`（6 轮完整日志）。
