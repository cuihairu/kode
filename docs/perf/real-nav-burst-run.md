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
