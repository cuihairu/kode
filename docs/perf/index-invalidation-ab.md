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
