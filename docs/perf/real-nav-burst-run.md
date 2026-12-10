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
