# 索引与失效重构方案：版本驱动的分层失效

> 本文 L1–L5 为 Python 类索引内部的缓存版本层次。全局层次和对应关系见[统一语义索引架构](../zh/architecture/semantic-index.md)。

- 日期：2026-12-09
- 触发：用户令「这些所有有先后依赖关系的……想把这块重构下，感觉现在索引和失效很不合理」。
- 性质：重构设计档（why / problems / how-to-avoid / 迁移顺序），原子任务拆解入
  `TODO.md`「2026-12-09 索引与失效重构」节（IDXRECON-01..20）。
- 实测依据：真机复现工具 `tests/perf/realNavBurst.runner.cjs` +
  `realNavBurst.suite.cjs`（真实 VS Code 扩展宿主，非 fake-vscode 模拟），
  对象场景 = `Avatar.py: equipInfo.getItemID()` F12 → 跳转 → 关闭目标页 → 连按。

## 1. 为什么要重新设计（动机与实测症状）

用户症状：`equipInfo.getItemID()` 按 F12 跳转、关闭跳转后的页面、**连续按多次就会卡**。

真机复现（5000+600 文件大仓，本机 VS Code 1.149 隔离扩展宿主）：

| 场景 | F12 耗时 |
|---|---|
| 冷启动（索引未收敛）连按第 1~4 次 | **1585 / 1653 / 1578 / 1602 ms** |
| 冷启动后续按 | 60~300 ms（偶发 600~1300ms 尖峰） |
| 索引收敛后（warm）连按 | 40~130 ms |
| 狂按风暴（30ms 间隔） | 单次最差 **782 ms** |

归因测量（同缓存状态配对对照）：

- 完整 `F12` 命令 vs 直调 `pythonDefinitionImpl.provideDefinition`：1585ms vs 1427ms
  → **卡在 Python 定义链内部**，不是 VS Code 框架层、不是其他 provider。
- `editor.codeLens=off` A/B：卡顿不变 → 不是跳转后 CodeLens 重算。
- `kbengine.jumpLog=off` A/B：卡顿不变 → 不是诊断日志 IO。
- 预算超时记录：`definition:python-index=1007/1000`、`definition:composition-roots=1007/1000`
  —— 查询在等索引就绪，且各层等待**串联可叠加**（`INTERACTIVE_INDEX_WAIT_MS=1000`）。
- 冷启动请求日志剖面：组合根派生 147ms + 实际解析命中 20ms，**中间约 1.2 秒完全静默**；
  期间后台刷出 **148 条「MRO 定向失效 Gen*.py」**——静默主体是逐文件失效/重算，
  不是任何单个有名字的慢步骤。

结论：卡顿不是一个点状 bug，是**失效结构本身不合理**在大仓冷启动 + 连按下的必然表现。

## 2. 现状问题（P1~P5，均带代码锚）

现状数据面（`src/backend/pythonClassIndex.ts`，2500+ 行）：5 个并列缓存字段
`fileCache / byName / mroCache(mroDeps, mroIncomplete) / rootsMap(rootsByScope, rootsContentCache) / stagedRequests+closeReloads`，
加 5 套版本账本 `indexVersions{classes,bases,methods,mro,compositionRoots}` +
`generation` + `scanGeneration` + `rootsEpoch` + `revisions`。

实际存在**五层先后依赖**（用户所指的「所有有先后依赖关系」）：

```text
L1 文件内容 → L2 类图(fileCache/byName) → L3 MRO(mroCache) → L4 组合根(rootsMap) → L5 消费者缓存(CodeLens 链等)
```

但代码里没有「层」的概念，依赖全是隐式的：

### P1 失效靠人肉插桩，依赖不可见

- `resetRoots()` 7 个调用点：`pythonClassIndex.ts:715,726,747,804,1043,1912,1966`（定义 :809）。
- `invalidateMroForFile()` 6 个调用点：`:731,798,904,1008,1015,1908`（定义 :382）。
- 每个事件入口（`onFileChanged` / `onDocumentClosed` / `commitParsedFile` / `invalidate` /
  `unindexFile` / `removeRoot` …）都要**自己记住该打哪几个缓存**。漏打 = 脏读/缓存穿透，
  错打 = 无谓重算；两者都是**沉默故障**（不报错，只跳错位置/变慢）。
- 新增一个事件源就要记得补插桩——没有任何机制保证不漏。

### P2 失效粒度与代价严重错配（卡顿主体）

- `invalidateMroForFile` 每次调用都跟着 `mroIncomplete.clear()` 全量清空（`:389-390`）。
  首扫期间**每提交一个文件就调一次**：单次冷 F12 请求实测 148 条刷屏，
  5600 文件仓库 = 数千次 O(剩余缓存) 扫描 ≈ 那 1.2s 静默。
- 组合根是**全量重推**：`resetRoots()` 清空 `rootsMap/rootsByScope/rootsPromise`，
  下次查询从头重来（3 轮 findFiles + 逐文件 readText + derive，实测 150~240ms）；
  重推期输入仍在变则**最多 8 次重试循环**（`ensureCompositionRoots` :1179-1275）。
  而它的真正输入只是「entities.xml + .def + types.xml + 实例赋值桥」，变动频率比 py 低一个数量级。
- `closeReloads` 语义是「关闭即挂起阻塞式 reload」，重复 Alt+← 曾靠注释级修修补补防排队。

### P3 调度器单并发、不抢占

`IndexScheduler`（`src/backend/indexScheduler.ts`）单并发 pump，`pickNext` 的优先级排序
只在**选下一个任务**时生效，正在运行的 `full-reindex` 分块跑完前交互任务只能等。
冷启动连按时，后台扫描分块反复压住交互查询（实测 `queue=1330` 积压下 F12 1.6s）。

### P4 账本与缓存不分，查询面被迫自证就绪

- `indexVersions` 5 轴 + `generation` + `scanGeneration` + `rootsEpoch` 语义互相重叠，
  「哪个版本变了该失效什么」要人脑对账。
- 查询路径用 `raceWithBudget` **串联双等待**（`definition:composition-roots` 与
  `definition:python-index` 各 1000ms 预算，`:2273/:2325/:2480/:2482`），
  超时就返回 partial——**查询面承担了"等依赖就绪"的职责**，职责倒置；
  诊断时只能靠 jumpLog 反推谁在等谁。

### P5 幂等靠注释维持，改动脆弱

`stagedRequests` / `closeReloads` / `scanRetryInFlight` 各是「Map + 布尔」的散落标记。
实证：NAV-BURST-001 把重试块拆成逐文件任务时，直接撞坏 3 个测试
（`cov-pythonIndexes.test.ts:486/:511`、`pythonClassIndexGapArms.test.ts:482`）——
「一坨可变状态互相牵制」的典型症状：改动一处，别处的隐式契约断裂。

## 3. 目标架构：版本驱动的分层失效

核心一句话：**依赖只允许自下而上、显式声明；每层缓存只认「输入层版本戳」，读时校验、
失效自动级联；文件事件只打到 L1；查询只声明依赖不等待。**

```text
L5 消费者缓存（CodeLens 链等）        ← 订阅 L4 版本
L4 组合根（实体/def/类型表/赋值指纹）  ← 订阅 L1 指纹
L3 MRO 缓存                          ← 订阅 L2 结构签名版本
L2 类图（类/基类/方法/导入）          ← 订阅 L1
L1 文件解析（内容+AST，按文件版本单元）← 唯一被事件命中的层
     ▲ 文件事件 / 扫描 只打到这里
```

### 设计规则（如何规避 P1~P5）

- **R1 单向显式依赖**（治 P1）：每层声明 `inputs: LayerRef[]`，禁横向/反向引用。
  失效只发生在 L1；L2~L5 通过「读时比对输入版本戳」自动过期。
  新增事件源只需更新 L1，不可能漏打上层。
- **R2 读时校验、惰性失效**（治 P2 刷屏）：写路径**不再逐条删缓存**；
  缓存条目带输入版本戳，读取时戳不匹配即弃用并顺手清理。
  全量清空只允许由「层整体重建」触发。首扫的几千次定向失效调用直接消失。
- **R3 指纹 + stale-while-revalidate**（治 P2 重推）：衍生层（L4）以「输入指纹」
  判定有效性：指纹未变 = 零重算；变了 = 先继续供旧值，后台增量换新后原子切换。
  8 次重试循环退化为「至多一次重推 + 后台补算」。
- **R4 查询只声明依赖，调度器回答就绪态**（治 P3/P4/P5）：查询 `needs(L3, L4)` →
  调度器返回 `ready | partial(缺哪层)` 两态，`raceWithBudget` 堆叠等待与
  `stagedRequests`/`closeReloads` 门闩全部退役；任务合并/去重是调度器 keyed
  单例的唯一职责（NAV-BURST-001 已做一半，补全之）。
  调度器补「分块内交互检查点」：扫描分块每 N 文件让路一次交互任务（治 P3 不抢占）。
- **R5 版本图可诊断**：健康快照直接输出「L1 v / L2 v / L3(v,miss) / L4 指纹」，
  谁等谁、谁过期一眼可见，替代 jumpLog 反推。

## 4. 迁移计划（逐层换血，与 TODO.md 一一对应）

原则：**不一次性重写**（2500 行单文件），自上而下逐层替换，每步顺序固定——
先钉「新模型下的等价语义断言」→ 改 → 既有套件全绿 → 真机 A/B 对拍 → 独立 commit。

| 阶段 | 任务 | 目标 |
|---|---|---|
| P0 基线 | IDXRECON-01..02 | 真机用例入仓 + 失效刷屏计数锚（现值 148/请求） |
| P1 L3 MRO 版本戳化 | IDXRECON-03..07 | 消灭失效刷屏（148→0），冷启动连按 <200ms |
| P2 L4 组合根 | IDXRECON-08..11 | 指纹复用 + 增量重推，派生落地 ≤2 次 |
| P3 查询收编 | IDXRECON-12..15 | ready/partial 两态、门闩退役、分块让路、总验收 |
| P4 Rust 双轨对齐 | IDXRECON-16..20 | 签名/指纹/协议口径统一 + 双轨真机 A/B（§8） |

先做 L3 的原因：收益最大（直接命中 1.2s 静默主体）、风险最小
（MRO 缓存是纯衍生数据，版本戳化不改任何查询语义）。

## 5. 风险与回滚

- **语义等价风险**：partial 结果语义（IDE-IDX-018「partial 不得当权威否定」）、
  重试上限（`MAX_SCAN_RETRY_ATTEMPTS=3` + NAV-BURST-001 退避）、
  负缓存（`miss(负缓存命中)`）——每阶段动手前先把这三类行为写成新模型下的
  等价断言（IDXRECON-07/11 专项），防语义漂移。
- **内存风险**：惰性失效会让过期条目滞留 → IDXRECON-06 有界清扫
  （低优先级压缩任务，mroCache 容量上限 + LRU）。
- **回滚**：每阶段独立 commit、真机数字不达标即回滚该阶段；
  P0 基线数字固化在 `docs/perf/` 作为前后对照的唯一标尺。

## 6. 验收标准（前后对照）

| 指标 | 基线（2026-12-09 实测） | 目标 |
|---|---|---|
| 冷启动连按 F12（前 4 次） | 1585~1760 ms（首轮）/ 单发 1609ms 复现；2026-12-11 实测 1488 ms（IDXRECON-15，残余=首扫首 chunk+组合根派生） | < 200 ms（实测 268 ms，未达，续跟） |
| 单次冷请求 invalidateMroForFile 调用 | **1008**（探针实测；此前 148 是 jumpLog 环形缓冲（400 行）截断造成的低估） | 0 |
| 组合根派生落地 | 最多 8 次尝试 | ≤ 2 次 |
| 组合根重推耗时 | 150~240ms/次（每次查询） | 指纹未变 0ms |
| warm 连按 / 狂按风暴 | 40~130ms / 最差 782ms | 不劣化 |
| 语义等价 | — | 既有语义测试等价迁移全绿 + 全量 vitest/tsc 绿 |

## 7. 相关文档

- 现状架构（重构前事实档）：`docs/architecture/semantic-index.md`
- 真机复现工具：`tests/perf/realNavBurst.runner.cjs` / `realNavBurst.suite.cjs`
- 原子任务账本：`TODO.md`「2026-12-09 索引与失效重构」节（IDXRECON-01..20）
- 相关判例：NAV-BURST-001（重试块拆分，本档 P5 实证来源）

## 8. TS/Rust 双轨范围（2026-12-09 补充，用户令「包含 ts 和 rust 版本」）

本仓是双实现：TS 面（`src/backend/pythonClassIndex.ts` 等，VS Code 扩展主轨道）与
Rust 面（`crates/`，经 `kodeCoreGate`/`kodeCoreShadowFaces` 的 `$/kode/*` RPC 以
serve/shadow 两轨接入）。本次重构的失效模型必须**两轨同构**，否则将来任一轨回退到
人肉插桩就重蹈 P1~P5。盘点结论（事实档）：

### 8.1 Rust 侧已有的对应原语（部分已是 TS 重构的目标形态）

| 目标规则 | Rust 现状 | 位置 |
|---|---|---|
| R2 读时校验/差量失效 | `ChangeCategory{Identical,BodyOnly,Signature}` 差量判等：指纹命中零重建、body-only 不动代数不 bump generation、签名变了才重挂 | `kode-index/src/index.rs`（RUST-120-W） |
| R2 版本代际 | `SymbolIndex` 原子 generation + `is_current`/stale snapshot 拒绝晚到结果 | `kode-index/src/index.rs:596,654,680` |
| R1 依赖只打 L1 + 级联 | `InvalidationGraph::affected_by` + `with_call_dependents`（被调文件变更→重算调用方），有界 BFS | `kode-scheduler/src/invalidation.rs`、`kode-server/src/semantics/deps.rs`（BAS-09） |
| R4 keyed 合并/让路 | `index_queue` keyed 单例合并（CORE-008 同文件同版本合并/旧版本让位）、请求入口 16 条/4ms 让路预算（RESP-001）、didChange 风暴缓冲（CORE-017） | `kode-server/src/index_queue.rs` |
| R3 指纹零重算 | ParseCache 指纹命中 = 零重建（VFS-011 FNV-1a） | `kode-parser/src/dep.rs` |
| R5 可诊断 | `IndexStats`（rebuilds/cache_hits/body_only_skips/generation_bumps）计数面 | `kode-index/src/index.rs:26-50` |

### 8.2 双轨对齐判据（防漂移，新增原子任务 IDXRECON-16..20）

- **结构签名口径统一**：TS `commitParsedFile:1000-1012` 的 classes/bases/methods/imports
  四面哈希 与 Rust `ChangeCategory::Signature` 的 records+Parent+reference set 必须
  **同定义、可互证**（同一 fixture 两侧判等结果逐例一致，parity 测试锁死）。
  IDXRECON-03 的 L2 结构签名版本即以此为准，禁止两轨各造一套。
- **ready/partial 两态协议统一**：TS R4 的 `needs(L3,L4)→ready|partial` 与 Rust
  `semantics/query`（BAS-10「service 缺失即 degraded」）+ `index_queue` 请求入口
  freshen 语义对齐为同一响应形状，TS/Rust 消费方共享同一契约测试。
- **L4 输入指纹口径统一**：TS 组合根输入指纹（entities.xml/.def/types.xml/赋值桥）与
  Rust ParseCache FNV-1a 指纹同口径（同输入→同指纹字节），使「指纹未变=零重算」
  两轨判定一致。
- **真机双轨 A/B**：`realNavBurst` 加 `kbengine.core.backend=rust|ts` 变体，两轨
  同场景数字同表打印；serve 轨不得引入 TS 轨没有的新卡顿，反之亦然。
- **版本图快照统一 schema**：R5 的 L1 v/L2 v/L3(v,miss)/L4 指纹快照在 TS
  `getHealthSnapshot` 与 Rust `IndexStats` 上以同一 JSON 形状暴露，诊断一眼横比。
