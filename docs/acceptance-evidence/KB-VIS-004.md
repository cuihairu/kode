# KB-VIS-004 真机验收报告：watcher 全量树浏览器（可展开树 + 叶子 sparkline）（2026-12-05 实测）

> 验收判据（todo 原文）：queryWatcher 65502 递归取子路径，呈现为可展开树（懒加载按目录展开，cellapp 的 objectPools 叶子极多不得全量 dump）；对叶子名含 `*Time/*count/*Size/*load` 自动挂 1-2s 轮询迷你曲线；选中叶子出当前值+路径+复制。验收=对 baseapp/cellapp/dbmgr 三组件各展开两层不卡（首屏 <1s），叶子轮询 2s 不占满扩展 CPU。
> **结论一句话：真机全链 PASS——三组件懒展开全在 1-5ms（判据 <1s），每层展开恰 1 条连接、轮询每轮对展开目录恰 1 条连接（全量 dump 结构上不存在：children 只在展开后存在），sparkline 家族 2s 三轮 ring 采样单调递增且失败轮不造点，默认关闸（kbengine.runtimeQuery.enabled）面板不启动定时器。**

## 1. 实测环境与探针

- 引擎树 `~/workspaces/kbengine`，`scripts/run-demo-engine.sh start` 9 进程（与 KB-VIS-003/005 同环境）。
- 发现面：`discoverLocalComponents`（machine UDP :20086 msg-4 应答，生产 `collectComponentScan` 同一入口）。真机 9 组件全发现；**发现回空先查引擎是否真在跑**（本批踩坑：引擎进程组被会话回收后 discovery 空转 4 次重试也无果——空应答≠代码坏）。
- 驱动 esbuild bundle + vscode CJS 桩跑生产 `queryWatcherPath` + 生产 `watcherTreeModel` 投影。
- 证据镜像席位 KB `~/.claude/kb/kode/evidence/kbvis004-live-tree.txt`（三层展开计时 + 轮询环）与 `kbvis004-receipt-shapes.txt`（双 Bundle 原始键形）；docs 侧不留 log。

## 2. 真机三层展开（生产协议 + 生产模型）

| 组件 | L1 root | L2 首 dir | L3 首 subdir |
| --- | --- | --- | --- |
| dbmgr | 5ms，dirs=8 leaves=12 | `root/DBThreadPool` 1ms，dirs=1 | `root/DBThreadPool/default` 1ms，leaves=11（bufferedTaskSize/busyThreadStates/…） |
| cellapp1 | 2ms，dirs=6 leaves=10 | `root/ThreadPool` 1ms，leaves=7 直挂（无 L3，如实无子目录） | — |
| baseapp1 | 1ms，dirs=6 leaves=11 | `root/ThreadPool` 1ms，leaves=7 直挂 | — |

- 全部查询 ≪1s 判据；每层展开 = 恰 1 条 65502 连接（协议每查询新开一 socket、收完即关）。
- `objectPools` 未全量 dump：树只挂展开过的目录，cellapp `root/objectPools` 展开后其子目录仍是惰性节点，叶子数量由展开深度决定不由树决定。

## 3. 判据逐条裁定

1. **可展开树懒加载** — PASS。L1→L2→L3 逐层 `expand` 各 1 连接；collapse 丢子树、collapse-all 保留骨架行丢全部子树（单测钉死）。
2. **不得全量 dump** — 结构性成立（懒模型：children 只在展开后存在；`buildWatcherChildren` 只投影已查询目录的投影）。
3. **sparkline 家族 1-2s 轮询** — PASS。家族正则 `/(?:time|count|size|load)$/i` 真机命中的 dbmgr root 叶子：`gametime`、`numCreatedAccount`；3 轮 ×2s 恰 3 条连接（每轮 1 条），ring `[1911,1931,1951]` 单调进样，cap=30 不越。失败轮不进样（曲线暂停不造点，单测钉死）。
4. **不占满扩展 CPU** — 默认关闸：自动采样挂 `kbengine.runtimeQuery.enabled`（与运行时面板同一 deliberate switch，默认 off），关闸时展开/选中全手动可用、无定时器（fake-timer 单测钉死）；开闸时轮询间隔取 `runtimeQuery.pollIntervalMs` 收敛到 1-2s 窗（clamp 单测钉死），每轮连接数 = 带 spark 叶子的展开目录数（本样=1-2 条/2s）。
5. **选中叶子当前值+路径+复制** — 单测钉死 `select` → `{path, value, samplesText}` + 复制按钮（1.2s 已复制回退）；真机渲染臂由面板 HTML 含树容器/spark canvas/选中面板钉死。

## 4. 数据面接线判例（mock-vs-wire 复验）

1. **双 Bundle 键是相对单段名**（本批最大修）——引擎 `WatcherPaths::readChildPaths`（lib/helper/watcher.cpp:462-481）先写 srcPath 一帧再逐写子目录名；真机 `Q root/DBThreadPool` → type=1 `keys=["default"]`（相对名），不是全路径。模型 `expandWatcherResult` 必须把 keys join 到被查路径（带前缀的键原样透传兜底）；type=0 值键同法 join（与 shipped `watcherResultRows` 的 `joinWatcherPath` 一致）。初次驱动 L2 用相对名裸查 → 引擎静默回空（不报错），全部 dirs=0——**目录查询回空先对拍键形再怀疑引擎**。
2. **无法解析的路径=空应答非错误**：裸 `DBThreadPool`（无 root/ 前缀）两帧全空；面板对空投影如实显示空目录，不发明节点。
3. **发现面选型**：`discoverLocalComponents` 生产入口真机可用（引擎 9 进程在跑时）；回空只可能是引擎没起来或重试窗太短，不改协议。

## 5. 门禁

`tests/watcherTreeWebView.test.ts` 12 项（双 Bundle 投影相对键 join、dir-first children、sparkline 家族含负值/排除 stampsPerSecond、ring cap+失败不进样+非数值串不解析、clamp 1-2s、渲染钉树容器/spark canvas/expandRoot 字面量/关闸提示点名闸键、展开恰 1 连接+合并子树、collapse 双臂、select 三元组、关闸无定时器+开闸每轮 2 连接、失败轮保值停曲线、展开失败 error kind 不动树）；tsc（根）零错、eslint 零错、CJK ratchet 通过、编译 mocha 烟测门 12 passing（`registers exactly the commands contributed by the manifest` 钉新命令注册面）。
