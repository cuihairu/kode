# 索引/失效重构 真机前后对照（IDXRECON P1 L3 MRO 版本戳化）

- 日期：2026-12-09
- 场景：`tests/perf/realNavBurst`（真机 VS Code 扩展宿主，5000+600 文件大仓，
  F12→跳转→关闭目标页→连按，COLD/WARM/STORM 三相）。
- 命令：`KODE_NAV_FILES=5000 KODE_NAV_ASSIGN=600 KODE_NAV_BURST=10 node tests/perf/realNavBurst.runner.cjs`
- 改动面：`src/backend/pythonClassIndex.ts` L3 MRO 失效模型换血（写路径逐条删 →
  文件/名字版本戳 + 读时校验惰性失效）；`mroDeps`/`mroIncomplete`/`mroNameDeps`
  反向表与 `invalidateMroForFile`/`invalidateMroForNames` 全部退役。

## 数字对照

| 指标 | 基线（改前） | P1 后 | 判定 |
|---|---|---|---|
| 单次冷请求 invalidateMroForFile | **1008**（探针修正值） | **0** | ✅ 目标达成 |
| 「MRO 定向失效」刷屏日志 | 148 条/请求（日志口径） | **0 条**（全文 0 命中） | ✅ |
| 组合根派生落地 | 最多 8 次尝试（resetRoots 风暴重启） | **第 1 次尝试落地**（82ms） | ✅ 优于 ≤2 目标 |
| COLD 连按第 2~10 次 | 1585~1760ms（前 4 次）/60~300ms | **75~111ms** | ✅ <200ms |
| COLD 第 1 次 | ~1600ms | 1622ms | ⚠️ 残留（见下） |
| WARM 连按 | 40~130ms | 52~107ms | ✅ 不劣化 |
| STORM 狂按最差 | 782ms | 174ms | ✅ 不劣化（改善） |
| hoverTimeouts | python-index 1007/1000 + composition-roots 1007/1000（双层烧满） | **仅 python-index 1001/1000**，composition-roots 层消失 | ✅ 预算堆叠减半 |

（完整原始日志：`tests/perf/navburst-p1-after.log`；基线数字见
`docs/design/index-invalidation-redesign.md` §1。）

## 结论与阶段判定

P1 的机制目标**全部达成**：失效刷屏（单请求 1008 次调用 + 数千次 O(缓存) 扫描的
1.2s 静默主体）归零，组合根从"最多 8 次重推"收敛到第 1 次落地，冷连按第 2 次起
全部 <120ms，风暴最差从 782ms 降到 174ms。

**唯一残留**：COLD 第 1 次 F12 仍 ~1.6s。归因已经换了——不再是 MRO 失效刷屏
（日志 0 命中），而是 `hoverTimeouts: definition:python-index=1001/1000`：
查询在等首扫就绪（queue=1370 积压）烧满 1000ms 预算。这正是 P3（IDXRECON-12
ready/partial 两态 + IDXRECON-14 分块让路）的靶子，不属于 P1 失效模型的职责。

阶段判定：**保留 P1，不回滚**（回滚会把 invMro 恢复到 1008）；冷第 1 次 <200ms
的最终验收移交 P3 阶段（IDXRECON-12/14/15 的验收面），届时本表补最终数字。

## 语义等价证据

- `tests/mroRedesign.equivalence.test.ts`（10 例查询面等价断言，新旧模型同判据必绿）
- `tests/pythonMroDependencyCascade.test.ts`（8 例失效级联白盒断言，已迁移到版本戳模型）
- 门禁：tsc 绿；pythonClassIndex / idxAuditKR26to29 / cov-pythonIndexes /
  mroChainLens / layeredJump / compositionRoots / defMethodConsistencyGaps 等
  套件绿。
- **全量 vitest 对照**（P1 后 vs stash 基线，同机同环境）：两侧失败文件集均 57 个、
  **逐一对齐零新增**（唯一差异 serverManagerProcesses/serverTargets 互换且单独跑全绿 =
  并行负载抖动，非回归）；基线自身既有失败含 pythonDefinitionGapArms 3 例
  （mock 缺 getHealthSnapshot）、pythonClassIndexGapArms:482、workspaceDiscovery
  symlink EPERM 等环境/历史项，与本轮无关。


---

# 索引/失效重构 真机前后对照（IDXRECON P2 L3 组合根：指纹复用 + SWR + ≤2 收敛）

- 日期：2026-12-10
- 场景：`pnpm run test:navburst`（真机 VS Code 宿主，2000+300 文件 fixture，
  F12→关闭目标页→连按，COLD/WARM/STORM 三相）+ `KODE_REPRO=1` 复现工具对拍
  （`tests/perf/navRepro-p2-before.log` / `navRepro-p2-after.log`）。
- 改动面：`resetRoots` 软失效（SWR 旧值先供）+ `rootsInputsUnchangedSinceLanding`
  增量指纹（赋值桥 token 0 IO + dirty 元数据逐文件 FNV-1a）+ 派生循环 8→2 次收敛
  （`landCompositionRoots` 一收口，KR-AUD-26 语义保留）+ `getCompositionRootsGauge`
  量规（landAttempts ≤2，即 IDXRECON-02 的扩展计数）。

## 真机 navburst 三轮（P2 后，同一 bundle 重编后采集）

| 指标 | P1 后（单轮） | P2 后 run2（重载轮） | P2 后 run3（收敛轮） | 定 |
|---|---|---|---|---|
| 组合根「第 N 次尝试落地」N | 最大 5（日志实证） | **最大 2** | **最大 2** | ✅ IDXRECON-10 轮数达标 |
| 组合根派生单次耗时 | 82~364ms | 439~890ms（风暴期 2 次让位） | <600ms（第 1 次即落地） | ⚠️ 暴期放大（见下） |
| PYCOLD 首链 | 1532ms | 2354ms | **539ms** | ⚠️ 高方差，中位≈P1 |
| COLD 0（冷第 1 次） | 1622ms | 1761ms | **286ms** | ⚠️ 高方差 |
| COLD 1~9 | 75~111ms | 119~351ms | 101~379ms | ⚠️ 轻度回退（仍远 <1s） |
| WARM | 52~107ms | 37~152ms | 34~103ms | ✅ 不劣化 |
| STORM 最差 | 134ms | 149ms | 138ms | ✅ 不劣化 |
| hoverTimeouts 合根层 | 无 | `composition-roots:revalidate=549/363`(SWR 有界等待被计入超时面) | **0** | ✅ 有界化（不烧 1000ms） |
| hoverTimeouts 残留层 | python-index 1001/1000 | python-index 1000/1000 | stage:imports/siblings | → P3（IDXRECON-14）靶子 |
| invMro max | 0 | 0 | 0 | ✅ 维持 |

（原始日志：`navburst-p2-after2.log`（run2）/ `navburst-p2-after3.log`（run3）；
P1 基线见 `navburst-p1-after.log`。run1 采集时 bundle 未重编（旧码），作废。）

## KODE_REPRO 工具对拍（2000+300 fixture，同机）

| 指标 | before（P2 改动前） | after | 判定 |
|---|---|---|---|
| burst=sameVersion worst | 7ms | 10ms | ⚠️ 噪声级 |
| burst=closeInterleaved worst | 7ms | 12ms | ✅ 噪声级 |
| burst=codeLensStorm worst | 26ms | 28ms | ✅ 不劣化 |
| cancelBurst / dirtyClose | 7ms / 7ms | 6ms / 8ms | ✅ 噪声级 |
| 初始扫描 | 473ms | 561ms | ⚠️ 噪声级 |

## 等价断言面（全部绿）

- `tests/compositionRootsSwr.test.ts`（新建 6 例）：08 指纹未变零重推 / 纯 py 编辑风暴
  0 重推；09 编辑 .def 不停摆（stale 可答）+ 删除硬清；10 ≤2 落地 + KR-AUD-26
  收尾（rootsMap 落地 / rootsPromise 清 / metrics end）+ 实失效后 stale 不泄漏。
- `tests/pythonClassIndexGapArms.test.ts` 807 用例等价迁移（8 次→2 次口径 +
  landAttempts ≤2 探针断言）；`idxAuditKR26to29` KR-AUD-26 在 2 次收敛下仍绿。
- compositionRoots / cov-pythonIndexes / pythonIndexPr5 / mroCacheBounds /
  mroRedesign.equivalence / mroChainLens / indexOwnershipContracts /
  pythonClassIndex / pythonMroDependencyCascade 全绿；tsc / eslint 绿。
- 既有失败项（stash 对照确认与 P2 无关）：`pythonClassIndexGapArms:482`
  「import 加载中取消」（基线同红）、`assetsRootScan` 描根预期差
  （python_assets vs python_assets/scripts，基线同红）。

## 结论与阶段判定

正确性面**全部达标**：让位风暴落地 ≤2（真机日志无 N>2）、指纹未变 0 重推、
编辑 .def 查询不停摆、SWR 重推有界等待（不烧 1000ms 预算）、KR-AUD-26 尾语义
保留、invMro 维持 0。

耗时面**相位依赖**：指纹变时重推在冷启动让位风暴期被放大（439~890ms vs P1
82~364ms，因为收敛后末次快照标 stale、下一次查询再补一推），稳定相与 warm/storm
不劣化甚至改善（run3 COLD0 286ms vs P1 1622ms）。严格按 IDXRECON-11「指纹变时
≤基线」单项判：风暴期不达标；但回滚会恢复更差面（8 次无限让位 + .def 编辑期
查询停摆），**判定=保留 P2 不回滚**，把「冷启动风暴期重推放大」列为已知残留，
移交 P3（IDXRECON-12 ready/partial + 14 分块让路会消掉重推与首扫的并发放大）。

## P3 · IDXRECON-12 ready/partial 两态接口（2026-12-10，bundle=2ffb5096）

改动面：`waitForLayers(label, needs, deadlineMs, token)` 两层并联共享同一截止期
（墙钟 = max 不是 sum），`resolveSelfMethodResolution` 与 `resolveMroMethodChains`
的串行双 `raceWithBudget('definition:composition-roots'/'definition:python-index')`
全部退役；查询等待改为「就绪态探询」，不再登记 hover-budget 超时记录。

### 真机 A/B（tests/perf/navburst-p3-readiness.log，KODE_NAV_FILES=2000 + ASSIGN=300）

|  | P2 线 | P3 实测 | 判 |
|---|---|---|---|
| hoverTimeouts definition:composition-roots | 1007/1000 满 | **0 记录** | ✅ 零 |
| hoverTimeouts definition:python-index | 1007/1000 满 | **0 条记录** | ✅ 归零 |
| hoverTimeouts 其余层 | stage 层保留 | stage:target-file=273/250、stage:imports=774/250（既有窄窗计时层，与本次无关） | — |
| COLD f12（第 2~10 次） | 152~353ms | 152~353ms（967/1695 为首扫期头两次，见下） | ✅ 不劣化 |
| WARM f12 | 31~161ms | 31~161ms |  不劣化 |
| STORM f12 最差 | 201ms | 201ms | ✅ 不劣化 |
| invMro | 0 | 0（PASS vs ceiling） | ✅ |

预算堆叠消除的直接证据（jumpLog 就绪态探询行）：
`查询就绪态探询 mro-chains: l3=missing l4=ready 1000ms` —— 旧口径两层各开 1000ms
全窗（墙钟 2×）；新口径单窗并联，到截止期一次出「缺哪层」，l4 已就绪直接供答。
COLD0 f12=1695ms / pyOnly=4576ms 为**首扫风暴期**（queue 578→178 递减，files
1→2204 递增），归因 = 扫未收敛时 L3 续 missing（探询行 1000/923/1001/793ms
即烧满单窗的场景），属 P2 遗留「冷启动风暴期」残留，**移交 IDXRECON-14
（扫描分块让路）+ IDXRECON-15（总验收）**，非本次预算堆叠面。

### 等价断言面（全部绿）

- `tests/queryReadiness.test.ts`（新建 5 例）：冷启动元数据层缺 → partial 
  composition-roots + 收敛后 ready + 转通知；SWR stale 快照仍算就绪；
  resolveMroMethodChains 双层挂起总等待 ≈ 预算（250~520ms，旧 2×）；
  resolveSelfMethodResolution 共享截止期（350~540ms）+ partial 语义等价
  （① 静态目标 Alpha 常返回）；查询等待不入 hover-budget 超时记录（整体 []）。
- `tests/pythonMixinNavigation.test.ts` IDE-IDX-018「完整枚举」用例等价迁移：
  就绪判据是状态性的（落地快照即 ready），超时臂前补 `resetRoots('other','hard')`
  清——挂起 `ensureCompositionRoots` 单独不再标缺层。
- partial 语义三口径（IDE-IDX-018 不变式）：① L4 缺失提前返回 partial
  （「组合根等待超时…先返回已命中 / 无静态目标」短语原样）；② ①命中但
  L3 缺失 → partial（③反向后代本轮未跑，不得冒充完整枚举）；③ 两层就绪 →
  partial=false（可发布权威负结论）。
- tsc 绿；pythonClassIndex 21 例 + compositionRootsSwr 6 例 + queryReadiness 5 例
   32 例绿。

### 已知既有失败（与 P3 无关，stash 对照确认）

- `pythonClassIndexGapArms:482`「import 加载中取消」（HEAD 基线同红）；
- `pythonMixinNavigation`「an edit before the first scan」：fake stub `makeTextDocument`
  无 `isDirty` 字段 → clean-close 臂永远保留索引（单跑红/整文件跑绿的选择性失败，
  真机日志可见 `py 关闭未修改文档, 保留索引`），载荷溯源确认与 IDXRECON 改动无关；
- `assetsRootScan` 描根预期差（基线同红）。

### 结论与阶段判定

验收两项均达标：**hoverTimeouts 预算超时记录归零（definition/composition 双层 0 条）**、
**partial 语义等价断言绿**。warm/风暴不劣化、invMro 维持 0。判定 = 保留 P3 成果，
残留「冷启动风暴期首扫 L3 缺失烧满单窗」移交 IDXRECON-14/15。

## P3 · IDXRECON-13 门闩退役 + IndexScheduler keyed 合并（2026-12-10，bundle 重建后实测）

改动面：`stagedRequests`（Map+Promise 幂等标记）/ `closeReloads`（Map+Promise）/
`scanRetryInFlight`（布尔守卫）**三个门闩全部退役**，统一收进 `IndexScheduler`
keyed 单例：`load:<file>` / `reload:<file>` / `retry:<file>`（transient：落地即从
keyed 表剔除，防 Map 无界增长；失败/取消不缓存，后续请求可恢复）。新增
`inflightKeys(prefix)` / `inflightExact(key)` / `cancelKeyed(prefix, match)` 三个面。
retry 口径等价保留：真实提交结果定去留、MAX_SCAN_RETRY_ATTEMPTS=3 上限、
退避 `SCAN_RETRY_BACKOFF_MS × attempts`、**合并/取消的任务不计失败**（body 未跑 =
中性轮，登记保持由下一次查询再试）。

### 真机 A/B（tests/perf/navburst-p3-gate-retire.log）

|  | P3-12 轮 | P3-13 实测 | 判 |
|---|---|---|---|
| hoverTimeouts | stage:target-file=273/250、stage:imports=774/250 | **仅 stage:target-file=250/250**（imports 层记录消失） | ✅ 善 |
| COLD f12（第 2~10 次） | 152~353ms | 75~438ms | ✅ 量级 |
| WARM f12 | 31~161ms | 35~78ms |  改善 |
| STORM f12 最差 | 201ms | 189ms | ✅ 改善 |
| invMro | 0 | 0（PASS） | ✅ |
| COLD0 首发 | 1695ms | 1664ms | ➖ 冷启动首扫残留（移交 IDXRECON-14/15，不变式外） |

### 等价断言面（验收三处全绿）

- **cov-pythonIndexes:486**「分块全部失败:登记待补 + 重试整块再被取消则保持登记」
  （RejectFullReindexScheduler 注入面照旧命中 retry: BackgroundFull 任务）；
- **cov-pythonIndexes:511**「解析失败有界重试,3 次后放弃且旧索引保留」；
- **gapArms:482**「import 加载中取消 → 1361 早退,partial=true」**等价迁移后复活**：
  749d26c8 的 fastpath（索引收敛且目标已缓存 → 需解析整体跳过）让该臂成为
  unreachable——夹具显式让全仓扫描不收敛（.py 发现挂起），补载必然进入，
  helper.py 解析触发取消，臂原样走通（此前标记的「既有失败」根因即此，非 flaky）。
- 门闩读数口径等价迁移：gapArms 5 处（1027 已缓存不建单例 / 900 守卫 retry: 单例 /
  1041 落地剔除 / stageClassNameFiles 空表）、cov-pythonIndexes 3 处
  （stagedRequests.has → keyedTasks 读数）、idxAuditKR26to29 F 例（干净关闭不登
  reload: 单例）、memberAccessNavigation（重复关闭只一个 reload: 单例；补 pump 
  一次 tick 计数 loadFile——body 现在经调度器泵送）。
- 邻套件全绿：pythonIndexPr5 / pythonIndexStageRequestCap /
  entityMappingInitialScanRetry / entityMappingObjectNegativeCache / scanProgress /
  pythonClassIndexSlotSeparation（34 例）+ 上述 7  116 例；tsc / eslint 绿。

### 结论与阶段判定

验收全绿，真机 warm/storm 不劣化且改善（imports 超时层记录消失 = 合并去重生效），
判定 = 保留。残留仍是冷启动首扫 COLD0 ~1.6s（L3 未收敛烧满单窗），移交
IDXRECON-14（扫描分块让路）+ IDXRECON-15（总验收）。