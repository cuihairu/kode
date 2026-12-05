# KB-VIS-003 真机验收报告：组件 load 多序列曲线 + manager 交叉核对（2026-12-05 实测）

> 验收判据（todo 原文）：watcher `load` 曲线与 `queryAppsLoads` 数值一致（差 <0.01），压测时曲线随之抬升。
> **结论一句话：两条数据面真机对拍 6/6 PASS（最大 delta 0.0017，bound 0.01），bots 压测后 cellapp load 0.0595→0.1318、entities 9→19 随压抬升；附带修复两个生产面 bug（watcher 值路径根前缀、runningTime 印花差单位）。**

## 1. 实测环境

- 引擎树 `~/workspaces/kbengine`，`scripts/run-demo-engine.sh start` 起服 9 进程（dbmgr/loginapp/baseappmgr/cellappmgr/cellapp/baseapp/logger/interfaces/machine），随后 `scripts/run-demo-engine.sh bots` 注入无头玩家压测。
- 探针：`scripts/kbvis003-loads-probe.py`（纯 stdlib，线格式与 `src/backend/kbengineProtocol.ts` 同源镜像）：
  - 组件发现：UDP :20086 machine msg 4（20 字节偏移解析 intaddr/intport）；
  - watcher 值：TCP intaddr:intport，per-type msgid（`WATCHER_QUERY_MSG_IDS`），路径 `root`（见 §4），解 65502 type 0 值帧取 `load`（vt=9 FLOAT）；
  - queryAppsLoads：对 baseappmgr 发 50001 / cellappmgr 发 50002 空体帧，解 65503（cellappmgr 20B 行 = uint64 id + float load + int32 n + uint32 flags；baseappmgr 28B 行多 numEntitys/numProxices）。
- 证据日志：`docs/acceptance-evidence/evidence/KB-VIS-003-probe.log`（*.log 不入库），镜像存席位 KB `~/.claude/kb/kode/evidence/evidence-kbvis003-loads-probe-2026-12-05.log`（探针三轮 + 生产 TS 面两次全量输出）。

## 2. 双面对拍（验收判据第一条：<0.01）

探针 `--repeat 3 --gap 2`，每轮先取 manager 行、再逐 app 查 watcher：

| 轮 | app | watcher load | mgr load | delta | 判定 |
| --- | --- | --- | --- | --- | --- |
| 1 | cellapp#7129652375332859700 | 0.0767 | 0.0750 | 0.0017 | PASS |
| 1 | baseapp#6129652375332859700 | 0.0595 | 0.0580 | 0.0015 | PASS |
| 2 | cellapp | 0.0746 | 0.0753 | 0.0008 | PASS |
| 2 | baseapp | 0.0574 | 0.0568 | 0.0005 | PASS |
| 3 | cellapp | 0.0835 | 0.0852 | 0.0017 | PASS |
| 3 | baseapp | 0.0615 | 0.0613 | 0.0002 | PASS |

`done: 0 hard failure(s)`。两面读的是同一引擎侧平滑值（`entity_app getLoad`），delta 全部远小于 0.01 判据。

## 3. 压测抬升（验收判据第二条）与生产 TS 面全链

`scripts/run-demo-engine.sh bots` 注入后用生产采样面（`collectComponentScan`，即 Server Monitoring 面板唯一数据管道）整扫一次（证据日志末段两次全量输出）：

| 面 | 压测前 | 压测后 |
| --- | --- | --- |
| cellapp1 load | 0.0595（空闲探针轮） | **0.1318** |
| cellapp1 entities | 9 | **19** |
| cellapp1 pools | （旧代码 hidden） | Witness:6, EntityRef:6 真实回填 |
| baseapp1 load / entities | 0.0531 / 2 | 0.0946 / 22 |
| mgr 行对拍 | — | cellappmgr 行 load=0.1318 n=19、baseappmgr 行 load=0.0946 n=22，与 watcher 面逐位一致 |
| logger msgRate | — | 40→67（`root/stats/secsNumlogs`，logger 专属） |
| uptime | 1182898287296（bug，见 §4） | **819.7 s**（真实进程年龄） |

面板呈现面（单测钉死，`tests/kbvis003Loads.test.ts`）：负载历史线图双轴（load 左轴 0-1 suggestedMax、entities 右轴虚线 y1），新增 `loadRankChart` 横向条形按当前拍 load 排序、≥0.9 染警色（`LOAD_NEAR_FULL_THRESHOLD=0.9`，`loadAlarmReason` 诊断行压测未触发——本机负载远低于阈值，边界文案单测覆盖 0.89/0.9/1.0/1.4）。

## 4. 附带修复的两个生产面 bug（真机探针暴露，mock-vs-wire 判例）

1. **watcher 值路径根前缀**：`componentMetricsSource` 原查 `''`/`'stats'`/`'objectPools/Witness'`/`'objectPools/EntityRef'`，真机全部落空（KB-VIS-001 报告 §2 早已实测：空串查询返回的是**目录**帧，唯一子键 `root`；真实值挂在 `root/` 子树下）。修复=`queryWatcherValues` 先查 `root`/`root/stats`/`root/objectPools/*`，仅当**已响应但零值**（树形差异）才回落裸路径，未响应（死端口/超时）不补第二枪。单测仿真路由全部钉根前缀，线上路径逐字节断言（`monitoringCollectorSocket.test.ts`：`['root','root/objectPools/EntityRef','root/objectPools/Witness','root/stats']`）。
2. **runningTime 单位**：`profile.cpp:46` `runningTime()` 返回 `TimeStamp` 印花差，秒数须除 `stats/stampsPerSecond`（真机实测 2304199505 ≈ 2.3GHz）。修复后 uptime 819.7s 与进程年龄吻合；无印花率的树按秒直读（仿真器路由兼容）。

另实测定谳：引擎 `stats/` 子树只有 `stampsPerSecond`/`runningTime`（serverapp.cpp:170、baseapp.cpp:401）+ logger 专属 `totalNumlogs`/`secsNumlogs`/`bufferedLogsSize`（logger.cpp:60-62），**不存在 `messagesPerSecond`**——面板 msg/s 在真机恒 0 属如实为零，非缺陷。

## 5. 门禁

`tests/kbvis003Loads.test.ts` 8 项（线格式 20B/28B 行、真实 socket 请求帧逐字节、告警边界、mgr 详情行、webview 双轴+排行条形）+ 监控家族 38 项全绿；tsc/eslint/CJK ratchet 通过；全量 vitest 见本次提交 CI。
