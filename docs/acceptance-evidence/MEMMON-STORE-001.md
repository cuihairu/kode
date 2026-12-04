# MEMMON-STORE-001 收口报告：时序存储后端评估（2026-12-05 实测）

> todo MEMMON-STORE-001 验收两条：①现状 SQLite 实测 7 天数据查询（60s/5m/1h 三档）均 <200ms；②产出 `MetricsStore` 抽象接口定义（write/queryRange/downsample/prune），SQLite 为其唯一实现。
> 结论先行（与 todo 行预判一致，实测加码）：**SQLite 留任，主键序取 `(component, ts)`，`WITHOUT ROWID`，不引 DuckDB**。实测最差档 1h 窗口中位 **7.6~14.1ms**，距 200ms 门槛 14~26 倍余量。

## 1. 实测（node:sqlite，Node v24.21.0 本机）

- 脚本 `scripts/memmon-store-bench.mjs`（可复跑，`node scripts/memmon-store-bench.mjs`，数据确定性伪随机）；证据 `~/.claude/kb/kode/evidence/evidence-memmon-store-001-bench-2026-12-05.txt`。
- 数据量按 todo 估算满配：4 组件 × 1Hz × 7 天 = **2,419,204 行/schema**，库文件 65~66MB，事务内灌库 9~10s。
- 两套 schema 对拍（两张票面写法不一致，实测定夺）：
  - A：`PRIMARY KEY (ts, component)`（MEMMON-RELIA-001 ③ 字面）
  - B：`PRIMARY KEY (component, ts)`（按面板查询形「单组件 + 时间段」聚簇）
  - 均 `WITHOUT ROWID` + WAL + prepared statement，每查询跑 20 次取中位。

| 查询档 | A (ts,component) 中位 | B (component,ts) 中位 |
| --- | --- | --- |
| 单组件 60s（60 行） | 0.07~0.13ms | 0.08~0.10ms |
| 单组件 5m（300 行） | 0.50~0.63ms | 0.40~0.47ms |
| 单组件 1h（3600 行） | 6.95~7.64ms | **4.57~5.41ms**（冷跑 10~11ms 仍远低于门槛） |

- 判例：**B 全档不劣于 A，1h 档稳定快 ~25%**（B 的聚簇序=查询序，免回表乱序）；`ORDER BY ts DESC` 在 B 下是聚簇内倒序，无额外排序。**主键序定 `(component, ts)`**；MEMMON-RELIA-001 ③ 的 `PRIMARY KEY(ts,component)` 字面据此修正。

## 2. 决策记录（承 todo 行结论，逐条落实）

1. **不引 DuckDB**：实测门槛以 26 倍余量通过，DuckDB 的列式/扫描优势在本量级（240 万行、面板只拉尾窗）无兑现点；`@duckdb/node-api` 每平台 ~50MB 原生二进制的打包代价（VSIX 五平台）不成比例。
2. **真正的省量在表结构+降采样+保留**（MEMMON-RELIA-001 ③ 落地时按此实现）：①原始层 1s 样本只留 ring（内存）；②落盘层按 10s/60s 桶预聚合（min/max/avg/p95）行数降 10~60x；③`WITHOUT ROWID`+复合主键（本报告定序）；④`retentionDays`（默认 7）整段 DELETE。本次 66MB/7 天 × 全分辨率已证明即使不降采样也不构成体积/查询压力——降采样是锦上添花不是救命项。
3. **引擎可换**：`MetricsStore` 接口先行（下节），后续若要跨月分析/parquet 导出，加 DuckDB 后端即可，消费面不动。

## 3. `MetricsStore` 接口定义（交付物；实现载体=MEMMON-RELIA-001 ③）

接口定义落在本报告（设计面）；**生产实现随 MEMMON-RELIA-001 ③ 接线**（届时 SQLite 为唯一后端，node:sqlite 宿主检测 + jsonl 降级面照该行执行）。接口形状以面板真实消费面为准（尾窗 range、聚合曲线、剪枝）：

```ts
/** One stored sample: 1s-resolution ring entry, flushed in batches (5s/64 records). */
export interface MemmonSample {
  ts: number;              // epoch seconds
  component: string;       // 'baseapp1' style fullName
  rssKb: number;
  entities: number;
  watcherOk: 0 | 1;
}

export interface MetricsStore {
  /** Batch write; caller owns batching cadence, store owns the transaction. */
  write(samples: readonly MemmonSample[]): void;
  /** Range read for the panel tail: [fromTs, toTs] for one component, newest first. */
  queryRange(component: string, fromTs: number, toTs: number): MemmonSample[];
  /** Downsampled buckets for long ranges: 10s/60s buckets, min/max/avg/p95 per bucket. */
  downsample(component: string, fromTs: number, toTs: number, bucketS: number): Array<{
    bucketTs: number; min: number; max: number; avg: number; p95: number; count: number;
  }>;
  /** Retention sweep: delete whole segments older than keepDays (7 default). */
  prune(keepDays: number): number; // rows removed
}
```

- 本报告不新增 src/ 消费面（避免无消费者的抽象——RUST-189/194/195 用户拍板口径）；`node:sqlite` 宿主检测、jsonl 回退、WAL 批写全部归 MEMMON-RELIA-001 ③ 实现。
- 表结构（定稿）：`samples(ts INTEGER, component TEXT, rss_kb INTEGER, entities INTEGER, watcher_ok INTEGER, PRIMARY KEY(component, ts)) WITHOUT ROWID` + `meta(key, value)`（schema 版本/会话 id）。
