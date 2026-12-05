# KB-VIS-005 真机验收报告：dbmgr 队列积压 + 线程池健康面板（2026-12-05 实测）

> 验收判据（todo 原文）：dbmgr 压测写入时速率曲线抬升、积压柱非零可解释；线程池 busyThreadStates 展开为任务栈列表。
> **结论一句话：数据面真机全链 PASS（计数器 0→32→48→57 随登录/autosave 抬升、线程池 11 值含 STRING 型 busyThreadStates 如实采样、面板 HTML 用真引擎数据 bundle 渲染成功）；积压柱本机恒 0 属如实为零（5 线程毫秒级排空本地 MySQL，与 KB-VIS-003 msg/s 恒 0 同判例），busyThreadStates 非空臂由引擎格式单测钉死。**

## 1. 实测环境与探针

- 引擎树 `~/workspaces/kbengine`，`scripts/run-demo-engine.sh start` 9 进程 + `bots` 登录压测（与 KB-VIS-003 同环境）。
- 探针 `scripts/kbvis005-dbpool-probe.py`（纯 stdlib，线格式镜像 `src/backend/kbengineProtocol.ts`）：machine UDP :20086 发现 → dbmgr(41006) watcher TCP :65502，`root`（5 计数器）+ `root/DBThreadPool`（目录）+ 逐 iface `root/DBThreadPool/<iface>`（11 值）。type 12 STRING（busyThreadStates/printBuffered_*）按 cstring 解码。
- 证据日志镜像席位 KB `~/.claude/kb/kode/evidence/evidence-kbvis005-dbpool-probe-2026-12-05.log`（探针轮次 + 生产 TS 面输出 + bundle 渲染面输出；docs 侧 *.log 不入库）。

## 2. 真机数据面（生产采集链 collectComponentScan）

| 面 | 真机实测 |
| --- | --- |
| dbmgr 计数器 | 登录波后 `written 0→32`、`createdAccounts 10`、`rawCommands 20`、`queried 10`；跨探针轮 autosave 续动 `32→48→49→57`（速率曲线抬升判据满足——计数器单调累加，面板按相邻两拍差 ÷ 间隔秒派生 writes/s） |
| DBThreadPool 目录 | `['default']`——**子树键是 db interface 名（`'default'`），不是 todo 原文写的数字 dbid**；`DBThreadPool::name()` 返回 `"DBThreadPool/" + dbinterfaceName_`（db_threadpool.h） |
| 每库积压 | `dbid_tasksSize=0 entityid_tasksSize=0 bufferedTaskSize=0 finiTaskSize=0`（本机 MySQL 毫秒级排空，5 线程全空闲） |
| 线程池健康 | `currentFreeThreadCount=5 normalThreadCount=5 maxThreadCount=5 extraNewAddThreadCount=5`，`busyThreadStates=""`（采样瞬间全空闲） |
| 双注册面 | 同一子树挂两族：dbmgr.cpp:176-185 注册 `dbid_tasksSize/entityid_tasksSize/printBuffered_dbid/printBuffered_entityID`；ThreadPool::initializeWatcher（threadpool.cpp:115-125）注册 `maxThreadCount/extraNewAddThreadCount/currentFreeThreadCount/normalThreadCount/bufferedTaskSize/finiTaskSize/busyThreadStates` |
| 面板 HTML 渲染 | `renderMonitoringWebview` 生产 bundle（esbuild driver + vscode 桩）用 `collectComponentScan({})` 真引擎扫描结果渲染：html ~37k，`dbWriteChart/dbBacklogChart/dbThreadPoolChart` 三画布齐全，嵌入 metrics JSON 携带活体计数 `"written":57`，`DBThreadPool/default` 任务栈明细块由活体 iface 名渲染 |

## 3. 判据逐条裁定

1. **压测写入时速率曲线抬升** — PASS。登录波把 `numWrittenEntity` 从 0 抬到 32（10 账号入库），autosave 让它持续走到 57；面板 dbWriteChart 用 `dbmgrWritesPerSecond`（相邻历史拍计数器差 ÷ dt）画实线、`dbmgrBufferedTasks` 挂右轴虚线。
2. **积压柱非零可解释** — 本机如实为零（判定同 KB-VIS-003 msg/s 恒 0 判例：引擎侧就是 0，面板不造数）。柱面数据链真实：dbBacklogChart 三段堆叠（dbid 队列/entity 队列/线程 buffered）由当前拍 `dbPoolInterfaces` flatMap 直读；单测用仿真引擎值 dbid=3/entity=7/buffered=1 钉死读数路径。真机要看到非零积压需慢盘/大事务负载，本机环境不具备——不影响数据面正确性判定。
3. **busyThreadStates 展开为任务栈列表** — 渲染臂 PASS、真机非空样本未采到。引擎格式 `"0x..:(state), "`（printThreadWorks），空串=采样瞬间全空闲（面板如实注记「采样时刻线程全空闲」）。非空臂由单测钉死：`'0x7f00:(print)'` 原样进 `<pre class="db-thread-states">`，free/normal 计数行 `3/5`。同批 STRING watcher `printBuffered_dbid/printBuffered_entityID` 同法透传。

## 4. 数据面接线判例（mock-vs-wire 复验）

1. **目录读必须单发**：`queryWatcherDirKeys` 不带「已响应但零值回落裸路径」语义（目录查询本就无值帧回带）；若复用 `queryWatcherValues` 枚举会每拍对每个组件多打一条裸路径连接。门禁钉路径序列 `['root','root/stats','root/DBThreadPool','root/DBThreadPool/default']`。
2. **dbmgr 门控**：计数器+池面只在 `componentType === 1 && rootResult.responded` 时读；死 watcher 组件不多连（保护 fake-timer dispose 窗口）。非 dbmgr 组件三字段恒 null/[]/false，无发明。
3. **STRING watcher**：65502 线上 type 12 = cstring，`typeof value === 'string'` 透传，数值 watcher 才走 resolveWatcherNumber。

## 5. 门禁

`tests/kbvis005DbPool.test.ts` 7 项（枚举+计数器+路径钉死、silent→null/false 无发明、空目录→available-but-empty、非 dbmgr 无面、三画布+dataset 接线、隐藏臂、明细块 busy/idle/none 三臂）+ `tests/monitoringWebView.test.ts` 新增速率派生/非 dbmgr nulls 2 项；tsc（根+tests）零错、eslint 零错、CJK ratchet 通过；全量 vitest 见本次提交 CI。
