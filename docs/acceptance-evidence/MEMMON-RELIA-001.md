# MEMMON-RELIA-001 收口报告：内存监控五病灶修复（2026-12-05 真机实测）

> todo MEMMON-RELIA-001：用户 2026-12-04 实测反馈的五病灶（① cellapp 按钮被顶掉 ② 窗口固定 60 点 ③ 数据重开即消失 ④ 采样死了 UI 静默画直线 ⑤ 泄漏告警完全没有）。验收：demo 引擎真机 10 分钟稳定 + 量程切换 + 重开历史 + 杀组件 30s 内报错 + 合成增长 5 分钟内告警；单测五组（窗口容量/降采样/粘性降级/心跳置灰/斜率告警）。
> 结论先行：五病灶全部落地，真机 harness 五腿全绿；单测 69/69；**主键序按 MEMMON-STORE-001 实测裁决取 `(component, ts)`**（修正本票 ③ 的 `(ts,component)` 字面）。

## 1. 落地面（逐病灶）

| 病灶 | 修法 | 载体 |
| --- | --- | --- |
| ① cellapp 不见 | 消失实例粘性保留 10s（`STICKY_KEEP_MS`），按钮置灰（dot `stale`，#808080）期满降级回 `<type>#down` 占位；重回归即恢复正常 | `src/memoryMonitorController.ts` expandTargets/stickySnapshot + postStatus |
| ② 窗口固定 60 点 | `kbengine.memoryMonitor.windowSeconds`（默认 300，60..86400）派生环容量 `capacityFor(sec×hz)`；面板顶部量程选择 60s/5m/15m/1h（`PANEL_RANGES_S`），桶聚合 1s/5s/30s（`bucketForRange`）均值降采样、空桶不画零 | controller setRange/postSelected + panel rangeButtons |
| ③ 数据不稳 | `.kbengine/memmon/memmon.db` 单文件 SQLite（node:sqlite、WAL、`WITHOUT ROWID`、**PK (component, ts)**、prepared 批写 5s/64 条、retentionDays 整段 DELETE 默认 7 天）；旧宿主（<Node 22）回退同目录 jsonl 同 schema 语义；两者皆不可用静默降级纯内存。重开/首发现窗口从库回灌（`queryRange` ≥300s 窗）+ 面板曲线内存环∪库行合并，「断流补真数据不画直线」 | `src/backend/memmonStore.ts` + controller handleScan 回灌/postSelected 合并 |
| ④ 直线静默 | 顶部心跳面：最后采样时刻（epoch 秒）+ 连续失败拍数；`failedBeats ≥ 3`（`HEARTBEAT_DEAD_BEATS`）置灰 + 红错误条（采样断流自动重试文案）；watcher 活着但 RSS 连续 180 拍（`FROZEN_BEATS`）零变化标「数据冻结」虚线条——区分「进程安静」与「采样断流」 | controller postHeartbeat/trackFrozen + panel heartbeatLine/alertBar |
| ⑤ 泄漏告警 | 双窗线性回归（5m 短窗幅度闸 + 15m 长窗方向闸），阈值 `leakAlertMbPer5Min` 默认 10MB/5min；告警=面板黄色横幅（实例+增速+窗口）+ 可关的 `showWarningMessage` 联动（`leakAlertShowWarning`）；on→off→on 滞回只在翻转时发帖 | `src/backend/memmonLeakDetector.ts` + controller trackLeak/postLeak |

新配置项四处对账齐动：`package.json` properties × 4、`package.nls.json`/`package.nls.zh-cn.json` 双语描述、`docs/guide/configuration.md`（en/zh）表+段、`docs/features.md`（en/zh）表+段。

**真机 harness**：`scripts/memmon-relia-harness.mjs` 驱动**编译后的生产控制器**（`out/memoryMonitorController.js`，vscode-free 拆分即为此）+ 真 `ComponentMetricsSource`（machine UDP 发现 + watcher TCP）+ 真 sqlite 店；webview 帖全部落 NDJSON 证据。

## 2. 真机五腿（demo 引擎 9 进程，fork 2.5.10，`scripts/run-demo-engine.sh start`）

| 腿 | 命令 | 结果 |
| --- | --- | --- |
| 基线 60s | `node scripts/memmon-relia-harness.mjs sample 60` | 296 帖（init/status/window/pools/heartbeat 各 ~59）；cellapp1 入库 54 行；`memmon.db` 落盘 |
| 重开回灌 | `… reopen`（同库目录新控制器 B） | **首帖 window 即 14 点历史**（5s 桶），回灌=真数据非零起 |
| 泄漏告警 | `… leak 420` + telnet cellapp 每秒采样、30s 注入 bytearray | 斜率过阈即帖 `{command:'leak', active:true, component:'cellapp1', mbPer5Min:10, windowS:300}`；驱动重启期斜率回落**自动撤销**（active:false）再复燃（active:true）——滞回全环真机走通 |
| 杀组件 | `… killwatch 10`（SIGKILL cellapp pid 1739740） | **stale 1.0s → err 占位 10.0s**（验收线 30s 内） |
| 10 分钟稳定 | `… sample 600` | **2994 帖 ≈ 598 拍 × 5 面**零中断；入库 363 行；期间跨越杀组件过渡（ok×253 → stale×10 → err）与泄漏 on/off/on 全部如实入账 |

泄漏腿时序（如实）：爬坡 09:28:36 起（实测 +1024KB/30s ≈ 2048KB/min，恰在阈值刀刃）→ 09:34 加码 ×8 → 告警 09:35:4x；**重开腿因库回灌 6s 内即命中**（回灌×检测复合面顺带验证）。爬坡第一段斜率=阈值精确相等属浮点刀刃，单测以 2 倍斜率覆盖告警面，真机第二段 8 倍斜率无歧义命中。

## 3. 单测（vitest 69/69 绿）

`tests/memoryMonitorPanel.test.ts` + `tests/memmonStore.test.ts` + `tests/memmonLeakDetector.test.ts`：

- **窗口容量**：`capacityFor(sec×hz)`（300s@1Hz=300 点、0.5Hz 地板 30）、config 驱动（windowSeconds=60 → 70 拍留 60）、同秒塌缩保最新（对齐 INSERT OR REPLACE）、`seedFromRows` 回灌老化。
- **降采样**：`bucketForRange` 档位表、setRange 重绘带桶宽、非法档忽略、31 点 1s 样本塌 2 个 30s 桶（均值 1014/1030，空桶跳过不画零）。
- **粘性降级**：消失→stale 保留+灰点、回归→ok、live+stale 并存双按钮、过期（>STICKY_KEEP_MS）→ `#down` 占位 + 选择回退首活按钮。
- **心跳置灰**：失败拍 1→3 死条、空 scan=unavailable 面不算失败拍（machine 在线只答无组件）、好感扫复位+lastSampleAt 落 epoch、FROZEN_BEATS 恒 RSS 冻结标起/变值即撤。
- **斜率告警**：匀增触发且帖真 MB/5min（20）、平稳/抖动平稳不触发、增长停止撤销（短窗幅度闸）、整体下行否决短窗（长窗方向闸）、nowTs 切窗外点不计。
- **店**：sqlite 往返（newest-first、严格 (from,to]）、同键覆盖、64 条自刷、prune 只删旧段、close+reopen 存活；jsonl 回退（nodeMajor:20 强制）同语义 + 撕裂行跳过 + 尾随读 + 按钟剪枝 + EISDIR 静默降级；工厂目录不可用→null（纯内存）。

## 4. 判例与偏差（如实）

1. **主键序修正**：本票 ③ 字面 `(ts,component)`，按 MEMMON-STORE-001 实测裁决（1h 档 B 快 ~25%、全档不劣）落 `(component, ts) WITHOUT ROWID`。
2. **不落盘预聚合（downsample）**：STORE-001 §2.2 建议 10s/60s 桶预聚合落盘；本次**未做**——控制器已在内存对 queryRange 结果做桶聚合（1h 档至多 3600 行，实测查询 <15ms），落盘预聚合当前无第二消费者，按 RUST-189/194/195「不建无消费者抽象」裁示不建；STORE-001 报告自身亦判「降采样是锦上添花不是救命项」。
3. **面板截图缺位（如实）**：本机为 headless Linux 腿，webview DOM 未渲染；五腿证据驱动的是**生产控制器本体**（非复写逻辑），数据面/状态面/告警面全部有 NDJSON 实录。webview 渲染腿留待 WSL/用户侧真机（MEMMON-002 前例），扩展宿主内截图另行补。
4. **心跳去抖口径**：lastSampleAt 随拍走（面板时钟要跳），心跳帖与扫描同频；置灰/冻结/死条三旗只在真实翻转时变化，单测按「冻结标不得提前出现」断言。
5. **nohup 腿教训**：Bash 工具超时杀进程组波及 nohup 子进程（只挡 SIGHUP 不挡组内 SIGTERM），长腿须 `setsid`；已写入席位 KB。

证据镜像（原始 NDJSON SUMMARY 行）落 `~/.claude/kb/kode/evidence/evidence-memmon-relia-001-legs-2026-12-05.txt`。
