# kode Windows VSIX 夜间内存增长诊断

2026-12-01 · 源码以 `1c4515c64` 和审计时的工作树为准，引用采用当时的工作树行号。现场 Windows 的 VSIX 哈希、进程 PID、内存曲线和堆快照尚缺。下文按代码证据、空闲时可达性和可能量级排序，18 GB 的现场归因仍待验证。估算用 MiB/GiB，按输入体积或条目数推导。

**先确定涨的是哪个 PID。** 仓库里名为 `kode-kbengine-0.2.0-win32-x64.vsix` 的本地文件，ZIP 中的 `extension/bin/kode-server` 实际是 ELF（头字节 `7f454c46`），清单标的是 `linux-x64`，也没有 `extension/bin/kode-server.exe`。本地 `0.2.1.vsix` 同样打包了 ELF。Windows 本地扩展宿主的自动发现要求 `.exe` 并校验包内二进制，显式 `kbengine.core.serverPath` 可提供另一个进程。若现场无 Rust PID，优先看第 2、4、5 项。若 18 GB 来自插件的 Memory Monitor 图，先核对图上选中的 PID，它显示的是 KBEngine 组件的 machine 广播 `usedmem`。引用 `src/backend/nativeBinary.ts:60-92`、`src/kodeCoreGateWiring.ts:88-102`、`src/backend/componentMetricsSource.ts:158-170`。

## 按可能性排序

### 1. 全量磁盘语料成为 Rust 常驻 overlay，并在扩展宿主保留全文

- **机制。** 默认 Rust 档，Core 可用时激活即启动镜像，枚举匹配扫描根的 `.def`、`types.xml`、`entities.xml`、`alias.xml`，逐个读完整文本。TS 的 `corpus: true` 只控制 gate 的首次填充，wire 上一律是普通 `didOpen`。Rust 在入队之前就把全文及行索引放入 `DocumentStore.overlays`，同时标记诊断脏。队列拒收也已经付出 overlay 驻留。后台磁盘条目没有对应的编辑器 close 事件。入库后的 Def/Types 又各有一份 `HoverEngine.texts`，另有解析模型、符号、前反向依赖。TS 的 `mirrorSnapshots` 同时保留每条原文以供重启回放。引用 `package.json:2279-2297`、`src/kodeCoreGateWiring.ts:164-182`、`src/kodeCoreCorpusMirror.ts:23-29`、`src/kodeCoreCorpusMirror.ts:171-206`、`src/kodeCoreCorpusMirror.ts:241-277`、`src/backend/kodeCoreGate.ts:1016-1029`、`src/backend/kodeCoreClient.ts:895-905`、`crates/kode-server/src/server.rs:1516-1548`、`crates/kode-vfs/src/store.rs:182-219`、`crates/kode-vfs/src/line_index.rs:246-259`、`crates/kode-server/src/hover.rs:660-718`。
- **生命周期缺口。** 同路径同版本或重复首扫会去重。实际文档销毁的 close 事件清 TS 账并释放 Rust overlay，盘上仍在的文件继续供索引。删除/重命名通知可在 Rust 逐出旧键，但 TS 的发送函数没有删自己的两张账，自动重启后这些旧快照还会被回放。Core 这条接线监听 VS Code 文件操作事件，普通外部写盘不经过这一组监听，也没有按本轮发现结果逐出同根消失条目的对账。VS Code 面对目录删除/重命名只报告目录本身，Rust 当前按单文件键清理，子路径也可能残留。复用固定路径只替换同一槽，新增不同路径经镜像/打开入库、旧路径失去清理事件时才会持续累加。显式停 Core 清 TS 账，正常根移除也有对账。引用 `src/extension.ts:486-505`、`src/backend/kodeCoreGate.ts:491-504`、`src/backend/kodeCoreGate.ts:715-721`、`src/backend/kodeCoreGate.ts:755-778`、`src/backend/kodeCoreGate.ts:830-840`、`src/backend/kodeCoreGate.ts:1075-1084`、`src/kodeCoreGateWiring.ts:230-265`、`crates/kode-server/src/server.rs:1600-1625`、`crates/kode-server/src/server.rs:1636-1677`。[VS Code 文件操作事件契约](https://code.visualstudio.com/api/references/vscode-api#workspace.onDidDeleteFiles)。
- **触发。** 使用可执行 Rust Core 打开含大体量语料的工作区，大量关闭状态的磁盘文件即可触发。首扫仍可在用户离开后推进。换根、Core 配置或二进制变更可触发补镜像。删除/重命名、生成路径轮换和自动重启组合可增加旧文件驻留。固定语料且完全静默时，应在首扫、诊断和索引都排空后趋稳。引用 `src/kodeCoreGateWiring.ts:125-143`、`src/kodeCoreGateWiring.ts:189-211`、`src/kodeCoreGateWiring.ts:366-381`、`crates/kode-server/src/main.rs:418-459`。
- **量级。** 设镜像 UTF-8 体积为 `B`，其中 Def/Types 为 `D`。Rust 文本下界约 `B+D`，再加行表（行起点约 4 B/行及容量余量）、模型、符号和分配器余量。TS 另有约一份全文，V8 字符串实际宽度以快照为准。10 万个平均 32 KiB、全部为 Def 的文件，单 Rust 两份原文已约 6.1 GiB。常规小语料离 18 GB 很远。有限语料可造成很高的驻留台阶，若入库已结束且仍持续涨，须看到新增键、重启回放放大或另一路增长的证据。本报告下方有 Linux 实测。

### 2. 扩展宿主后台给每个实体预建完整流程图，全部保留

- **机制。** KBEngine 索引门放行后后台预热，即使从未打开流程图面板，也会遍历实体，构建并发布 `flowGraph:<entity>`，全部值留在 `BackgroundWarmupController.artifacts`。面板首次显示复用预热值，之后重新计算，首次消费没有释放那份预热值。图用有效成员，每个实体按边生成独立成员对象，同一个继承字段还能出现在多个边。语义解析还会为父链复制有效成员和各祖先分组。深继承时后者是独立的冷构建峰值和实体索引驻留放大因素。引用 `src/activate/monitoring.ts:324-337`、`src/activate/monitoring.ts:434-448`、`src/backend/warmupStages.ts:94-126`、`src/backend/backgroundWarmup.ts:171-204`、`src/backend/backgroundWarmup.ts:370-385`、`src/entityFlowWebView.ts:66-101`、`src/entityFlowWebView.ts:196-208`、`src/backend/entityFlowGraph.ts:383-413`、`src/backend/entityFlowGraph.ts:522-569`、`src/backend/definitionSemantics.ts:580-648`。
- **触发与量级。** 安装后打开通过门控的 KBEngine 项目即可，TS 档也走。图的驻留与所有实体的有效成员数之和成正比，共享大父类时约 `实体数 × 共享成员数 × 边重复倍数`。若链长随实体数增长且每层新增成员，有效成员累计可到平方级。2,000 实体 × 1,000 个成员投影 = 200 万条，按 128–256 B/条估计约 0.24–0.48 GiB，含多边重复或深层语义结构可再上升，18 GB 仍需极端规模或其他驻留叠加。每个控制器只开一轮，增长应跟随后台阶段推进并在完成后趋稳。

### 3. Rust 索引读盘完成队列绕过调度器上限，停泵期间可满载原文

- **机制。** `index_queue` 的主调度队列最多 8,192，didChange 风暴缓冲最多 512 个文件，同键合并或较新版本替换，任务终态窗口最多 1,024。另有一条生产读盘线程，它的 job 和 done 都是无界 `mpsc::channel`。任务一提交就可以从调度队列结算，同一 identity 可重复提交，done 每项持有整份 `String`。删文件或移根清的是 wanted 账，已经排队的对象还要被消费。主线程在 `poll_reads` 中按完成顺序应用，完成泵本身没有条数或字节预算，并先于切片的时间检查。引用 `crates/kode-server/src/index_queue.rs:39-63`、`crates/kode-server/src/index_queue.rs:160-215`、`crates/kode-server/src/index_queue.rs:221-246`、`crates/kode-server/src/index_queue.rs:304-336`、`crates/kode-server/src/index_queue.rs:489-550`、`crates/kode-server/src/index_queue.rs:697-733`、`crates/kode-server/src/index_queue.rs:750-762`、`crates/kode-scheduler/src/scheduler.rs:326-330`、`crates/kode-scheduler/src/scheduler.rs:957-975`。
- **触发。** 批量 close、VS Code 文件重命名、新 URI 回读、逐 URI `$/kode/indexGaps` 的 fill 均可走磁盘支路。启动镜像正常走已开 overlay。若许多读盘任务已提交，随后 stdin 持续有帧、诊断很慢或主线程正在处理重请求，读盘可以领先于解析。真实 stdio 循环在 50 ms 接收空档主动 flush 诊断和 index，相关查询也会顺带泵。给出的 `indexGapsE2e` 说明请求追赶可使结果及时可见，真正空闲时这条主循环也能收尾。引用 `crates/kode-server/src/server.rs:695-724`、`crates/kode-server/src/server.rs:1600-1616`、`crates/kode-server/src/server.rs:1650-1658`、`crates/kode-server/src/server.rs:1754-1785`、`crates/kode-server/src/main.rs:32`、`crates/kode-server/src/main.rs:418-459`、`tests/indexGapsE2e.test.ts:72-133`。
- **量级。** 路径队列约 `O(待派发数 × 路径长度)`，结果队列约 `Σ待应用文件字节`。20,000 × 256 KiB 约 4.9 GiB，18 GiB 需要约 73,728 份此大小的结果，或更大的文件。主调度队列和健康报告可显示零时，读盘结果仍可能在途。源停止后主线程能恢复消费时，逐步排空。此条件与长时间反复文件变更相符，现场尚无读盘积压证据。

### 4. TS watcher 把不同路径成批扇出给读盘、语法 RPC 和常驻索引

- **机制。** 主 Python watcher 接收 `py/def/xml`，重配按 pattern 签名跳过重复注册，变更时销毁旧 watcher 及其监听。事件合并器按路径保留一个窗口及 stat，语法前的 coalescer 按路径合并，有时间界和单飞，无全局字节界。flush 逐路径 `void onFileChanged`，不同文件可并发读全文及等待语法 RPC，读盘发生在解析 worker 的预算之前。Python 初扫把每四文件一个任务预排入队，按代际丢弃失效任务，终态任务会删除。已提交的 `fileCache`、事件索引和数据索引按文件保存，普通关闭文件并不卸下这些磁盘索引。组合根有额外全文缓存，走元数据时写入，非 Python 失效会清相关缓存。引用 `src/activate/languageServices.ts:348-355`、`src/activate/languageServices.ts:451-519`、`src/backend/sharedFileEvents.ts:149-223`、`src/backend/indexEventCoalescer.ts:149-220`、`src/backend/pythonClassIndex.ts:574-622`、`src/backend/pythonClassIndex.ts:694-746`、`src/backend/pythonClassIndex.ts:796-810`、`src/backend/pythonClassIndex.ts:960-983`、`src/backend/pythonClassIndex.ts:1328-1368`、`src/backend/indexScheduler.ts:241-255`、`src/backend/indexScheduler.ts:451-461`、`src/workspaceIndex.ts:67-82`、`src/globalDataIndex.ts:199-217`。
- **触发与量级。** 批量生成、同步、分支切换、外部构建反复写入受监视文件。Rust 档的预热阶段跳过主动 TS Python 全扫，TS provider 仍可懒补，其他预热阶段也会工作。不同路径同时在读或等 RPC 时，10,000 × 200 KiB 原文约 1.9 GiB，实际并发取决于流量、管道和文件系统，另计编码缓冲与派生索引。关闭文件及同一路径版本替换本身不会把该路径的所有版本留存。引用 `src/activate/monitoring.ts:297-317`、`src/backend/syntaxGate.ts:234-250`、`src/backend/pythonParserWorkerHost.ts:13-25`。

### 5. 默认的 Console Logger 流与日志 Webview 存在独立的内存放大

- **机制。** ConsoleHub 激活即以固定周期探测，单飞且销毁清 timer。可信工作区有 logger 时，默认自动启动的 tail 把每条推流写入 VS Code OutputChannel，走独立于 LogHub 待发送上限的出口。保活写不检查背压。连接、退避和销毁均有清理，错误重连为指数退避，默认 1–30 秒。另一路 legacy LogCollector 的 Log Viewer 按 250 ms 聚批，`pendingCollectorEntries` 只有时间窗、没有条数或字节硬界，且只检查 panel 是否存在。主 LogHub 待发默认 10,000 条和 8 MiB 双限，历史按 10,000 条，Webview 下游保留一个在途和一个可替换的待发批。引用 `src/activate/console.ts:25-65`、`src/kbengineConsoleHub.ts:58-107`、`src/backend/consoleLogTail.ts:161-162`、`src/backend/consoleLogTail.ts:344-404`、`src/backend/consoleLogTail.ts:427-448`、`src/backend/logHub.ts:69-76`、`src/backend/logHub.ts:174-191`、`src/logWebView.ts:60-106`、`src/logWebView.ts:138-170`。
- **触发与量级。** 有活的 KBEngine logger 持续大量出日志，即使用户不操作也可触发 tail。legacy 聚批需已接 logger 且已开 Log Viewer。8 小时每秒 0.64 MiB 就有约 18 GiB 的累计输入量。要形成该体积的内存，须证实 OutputChannel 读取/渲染或 IPC 的消费长期落后、海量输出被某一 PID 保留，或者极端日志突发压住事件循环。OutputChannel 的最终持有量取决于 VS Code 版本与界面状态。稳定的小日志量、正常消费下预期远低于该量级。

### 6. 监控历史的组件身份无总量上限，watcher 连接可悬挂

- **采集保留。** `MonitoringCollector` 每个 `fullName` 最多保留 300 条 metric（含 detail strings），从未回收离线组件历史。Server Monitoring 打开才开始，隐藏后仍采样，关闭会停 timer，历史归激活期 collector 持有，直到扩展退出。Memory Monitor 按实例缓存两组 60 点，旧 `windows` 键不回收，`latest` 每次成功处理扫描先清空再填，且窗口对所有监控样本建立，UI 配置过滤发生在后。组件键通常是类型名，baseapp/cellapp 按 `groupOrderID`；PID 变化且 groupOrder 复用时仍是同一键。引用 `src/activate/monitoring.ts:79-90`、`src/monitoringWebView.ts:59-79`、`src/monitoringWebView.ts:114-151`、`src/monitoringCollector.ts:55-91`、`src/monitoringCollector.ts:184-234`、`src/monitoringCollector.ts:283-331`、`src/memoryMonitorPanel.ts:78-95`、`src/memoryMonitorPanel.ts:248-277`、`src/backend/kbengineProtocol.ts:433-437`。
- **订阅与网络。** 两个面共用采集函数，分别驱动扫描。两者各有单飞，固定频率无指数退避，失败无新扫描重叠。Memory Monitor 在 Webview 发 `ready` 后启动，dispose 停 interval 并解除两个订阅。侧栏视图与独立 panel 可各建 controller，实例字段只记最后附着者，各视图自身销毁仍能清理各自 controller。Server Monitoring 面板每次打开把三个 listener 的 disposable 放进激活级 subscriptions；关闭会 stop，并清渲染 timer，整体 deactivate 另有 dispose。长期反复开关值得用快照看是否保留旧 VS Code 包装对象。引用 `src/backend/componentMetricsSource.ts:198-275`、`src/memoryMonitorPanel.ts:170-199`、`src/memoryMonitorPanel.ts:343-369`、`src/memoryMonitorPanel.ts:426-488`、`src/monitoringWebView.ts:84-127`、`src/extension.ts:1554-1560`。
- **watcher 边界。** UDP 每次单独建 socket 和去重 Map，成功 bind 后默认 800 ms 到期。TCP 每轮对所有组件散发 2–4 个查询，连上才开始 800 ms 静默计时，数据会续期，返回两个可识别帧后结束。缺少 connect 阶段绝对 deadline、总扫描期限和面板销毁到 socket 的 abort。持续非回调帧可让一个查询长期不 settle，单飞会停住这个扫描器。稳定打开的一套面板不会每拍再漏整轮 socket，反复开关叠加长期挂起的查询才可能累积多批。收包拼接和同一批数据里的结果也没有显式全局字节阈值。引用 `src/backend/componentMetricsSource.ts:119-143`、`src/backend/kbengineProtocol.ts:763-833`、`src/backend/kbengineProtocol.ts:837-933`。
- **同协议的 Runtime Queries 流式轮询。** 该面与上述两套监控的单飞不同。用户打开默认关闭的 `kbengine.runtimeQuery.enabled`、启用流并添加 watcher 路径后，timer 每拍直接发一轮 `Promise.all`，旧轮悬挂期间仍会开新 socket。停止和关面板清 timer，已经发出的查询没有 abort，停流再开也没有轮次代际来隔离迟到结果。默认周期 2 s 时，10 个路径连续 8 小时且所有查询始终未落定，理论上可挂约 144,000 个 socket/Promise，按每项 2–64 KiB 用户态内存估算约 0.27–8.8 GiB，句柄、端口、超时行为和实际 Buffer 大小会先改变曲线。需面板已开流且网络异常，按该场景可将此项上调。验收时用 socket/句柄数斜率和 stop 后残留区分。引用 `src/runtimeQueryWebView.ts:182-201`、`src/runtimeQueryWebView.ts:223-235`、`src/runtimeQueryWebView.ts:264-279`、`src/runtimeQueryWebView.ts:300-343`、`src/runtimeQueryWebView.ts:370-390`、`package.json:1735-1744`。
- **历史 VSIX。** `60c7aea17` 删除了旧 telnet 采样链。其父提交的 `src/backend/memorySampler.ts` 第 24–37 行通过 engine Python 读取 Linux 用量，缓冲和 timer 实际在旧 `src/memoryMonitorPanel.ts`。旧代码第 314–342 行对单 session Buffer 做裁尾，383–389 行每拍发送，259–309 行负责连接和重连。若现场装的是旧版，应核对 telnet 写队列与进程日志。这里的源码没有旧采集器仍在后台运行的路径。
- **触发与量级。** 面板已打开，进程实例号持续变化，或 watcher 卡连接/持续推送，或 renderer 无法消费仍在发送的消息。若 100 个不同身份都曾填满历史，以 2–8 KiB/metric 粗算约 59–234 MiB。100 个新身份且各只采到一笔则约 0.2–0.8 MiB。内存面板每键 120 个数字及少量对象约 1–2 KiB，单靠它需近千万不同键才能接近 18 GiB。机器没有 engine 组件时两面也不会积累历史。已有 Windows 实机证据只做单次扫描和 UI 数据面验收，未覆盖整夜与组件换代。引用 `docs/acceptance-evidence/MEMMON-002.md:10-19`。

### 7. Rust 诊断 sink 以历史 URI 为基数保留，且每次 flush 重拷贝

- **机制。** 每层记录 `PublishRecord`，每新增 4,096 条压缩一次，只保留每个历史 URI 的最新记录。close 清状态但保留 epoch 且不删 sink，删除或移根的索引清理没有清这一层的历史。每次脏集 flush 克隆所有脏 URI，重建类型上下文，未处理尾部再次插回；每轮最多 lint 八个文档但随后遍历合并发布记录、克隆每 URI 的诊断下标。首扫的伪 open 也会触发诊断。引用 `crates/kode-server/src/diagnostic_pipeline.rs:279`、`crates/kode-server/src/diagnostic_pipeline.rs:359-395`、`crates/kode-server/src/diagnostic_pipeline.rs:650-680`、`crates/kode-server/src/diagnostic_layering.rs:162-176`、`crates/kode-server/src/server.rs:1320-1373`、`crates/kode-server/src/server.rs:1416-1442`、`crates/kode-server/src/server.rs:1617-1625`、`crates/kode-server/src/server.rs:1666-1677`。
- **触发与量级。** 大批不同 URI 必须实际产生诊断，尤其是一次镜像大量含错 def、批量换根或生成轮换。同一 URI 重复编辑会被压缩，历史不同 URI 数无总上界。100,000 个 URI × 4 层 × 假设 200 B/条约 76 MiB，加 epochs 和临时 map。若每项另有 1,000 个下标，单是下标就约 1.5 GiB。工作量随库和历史放大，普通固定 URI 负载下单独解释 18 GB 的机会较低。

### 8. TS 快照读写和 Rust 全量请求有峰值，重叠时转为积压

- **机制与触发。** 预热前读取索引 JSON，完成后抓取和序列化完整快照，JSON 字符串、解码结果、磁盘注入索引可同时存在。事件索引恢复对所有文件一次性 `Promise.all` 做指纹检查，漂移重建有并发限制。Python 检查点按块序列化，`writeChain` 等待期间捕获 `entries`，没有硬字节界；完成后安排清理。源码所见持久化是快照/检查点原子替换，未发现 LSP 路径上按每次编辑永久保留全文的 oplog。引用 `src/activate/monitoring.ts:449-465`、`src/activate/monitoring.ts:526-552`、`src/backend/indexDiskCache.ts:155-216`、`src/backend/indexDiskCache.ts:228-254`、`src/workspaceIndex.ts:152-202`、`src/backend/scanProgress.ts:316-375`、`src/backend/scanProgress.ts:383-391`、`crates/kode-vfs/src/persist_store.rs:61-105`。
- **机制与触发。** 进程拓扑诊断在有 manifest、通过调度门时，每次按根读取三类 def 的全文，读并发 8 仍把所有文本汇在一个请求里，多个不同文档上的重算可重叠。Rust completion/hover 多数借用现有语料或按当前文件/继承链解析，引用查找有全语料文本扫描，rename 的 closure 与编辑收集也可能扩大一次请求。语义 RPC 的 `SnapshotStore` 在请求内新建，SymbolIndex 读快照是 Rust 借用。已知 `def_rename` golden dump 走专用入口，有可复用的准备结构及独立的符号分析循环。生产 rename 与 dump 的资源账应分别测量。引用 `src/activate/diagnostics.ts:2213-2253`、`src/activate/diagnostics.ts:2328-2351`、`crates/kode-server/src/diagnostics.rs:209-243`、`crates/kode-server/src/completion.rs:348-378`、`crates/kode-server/src/hover.rs:778-786`、`crates/kode-server/src/references.rs:679-726`、`crates/kode-server/src/def_rename.rs:881-927`、`crates/kode-server/src/def_rename.rs:1292-1376`、`crates/kode-server/src/semantics_rpc.rs:48-74`、`crates/kode-index/src/index.rs:382-399`。
- **传输边界与量级。** `PoolExecutor` 限制执行并发，队列自身没有入队配额；main 在等待内联任务时可以把普通消息不断移到 `deferred`。客户端常规语料镜像逐帧 await，自动重启回放及事件或编辑突发则可能形成待写对象与 FIFO 缓冲；FrameWriter 只计数并串行等 drain。一个 200 MiB 全量请求，在 TS 文本、JSON/Buffer、Rust 解码和重建并存时可产生数百 MiB 到约 1 GiB 峰值。若有在途并发和队列积压则按在途总字节放大。无请求、无后台触发时，这些分配应停止。RSS 可能保留分配器已用高水位。引用 `crates/kode-server/src/executor.rs:252-320`、`crates/kode-server/src/main.rs:327-361`、`src/backend/kodeCoreGate.ts:769-778`、`src/backend/kodeCoreClient.ts:529-559`、`src/backend/kodeCoreClient.ts:843-905`、`src/backend/frameWriter.ts:28-61`。

### 9. 热更暂停或待确认能保留整个事件队列

- **机制与触发。** 批超阈值后进入待确认预览，后续批直接追加到旧预览。暂停会使 wave 停止出队，定稿事件仍追加。源可为启用的外部磁盘 watcher 或保存。定稿只保存 URI、版本、指纹和记录元数据，生命周期延至释放/取消/销毁。常规每文件 debounce 有最大延迟，默认立即冲批时起大预览的机会较低。引用 `src/hotReload.ts:198-234`、`src/backend/hotReloadSavePipeline.ts:297-316`、`src/backend/hotReloadSavePipeline.ts:394-430`、`src/backend/hotReloadSavePipeline.ts:433-443`、`src/backend/hotReloadSavePipeline.ts:725-753`、`src/backend/hotReloadSavePipeline.ts:765-796`、`tests/hotReloadSavePipeline.test.ts:476-497`。
- **量级。** 100 万条 × 约 200–600 B 已约 191–572 MiB。单靠它达到 18 GiB 需要数千万个实际定稿事件或异常大路径/字段。夜间有生成任务且波次一直暂停时才值得提高优先级。

### 10. VFS 冷读、轻量缓存及后台任务的边界

- **VFS 冷读。** `DiskCache` 的 `load` 持有一个路径一份 DocumentBuffer 和行索引，无容量或 TTL。显式删除/重命名有 invalidate，`invalidate_root` 只遍历 overlay 键，完全独立的 disk-only 条目有漏删的 API 风险。当前 LSP 刷新调用独立 `std::fs::read_to_string`，查询已开文档走 `open_buffer`，审计未发现常规 LSP 首扫用 `DocumentStore::snapshot` 进入冷缓存。因此只有确实调用冷读面的消费者才会积累，1 万个 100 KiB 文件约 0.95 GiB 原文。引用 `crates/kode-vfs/src/disk.rs:65-113`、`crates/kode-vfs/src/store.rs:262-287`、`crates/kode-vfs/src/store.rs:343-357`、`crates/kode-server/src/index_queue.rs:135-138`、`crates/kode-server/src/index_queue.rs:750-769`。
- **解析及索引。** Rust 的 256 MiB 是正解析结果的字符串权重预算。负缓存、正缓存条目开销、符号、引用和 hover 的其他语料表不计在这个上限里。非声明路径也可生成轻量 negative entry。同一文件覆盖，根/文件移除会清对应项。量级取决于差异文件和符号总数，十万条轻量路径级记录通常是数十 MiB，含大量字段的语料体积更高。TS 文档快照按版本替换并在 close、移根释放。共享磁盘文本有 64 MiB 预算，def parse 有条数和权重闸，TS token 缓存有版本条数闸。引用 `crates/kode-server/src/hover.rs:585-618`、`crates/kode-vfs/src/parse_cache.rs:142-206`、`crates/kode-parser/src/dep.rs:105-114`、`crates/kode-parser/src/dep.rs:245-253`、`crates/kode-index/src/index.rs:347-374`、`src/backend/documentStore.ts:130-147`、`src/backend/documentStore.ts:302-329`、`src/backend/sharedFileTextCache.ts:64`、`src/backend/defParser.ts:24-59`、`src/semanticTokensProvider.ts:36-56`。
- **任务与轮询。** LSP 主程序用 stdio、固定 worker pool、读盘线程和空闲 tick；EOF/exit 收口 worker 与响应线程。按包检查，`tokio` 的长期运行入口在独立 `kode-mcp`，其 `spawn_blocking` 随搜索请求发生。Core 健康灯单轮完成后约 10 s 安排下一轮，清 timer，回复包含所有已开文档摘要，因此在大量伪 open 时每轮也会有 `O(文档数 × 路径长)` 的编解码峰值。Windows Core 的 `resources` 无原生采样；暖门 RSS 维护回收的是自身 scheduler 终态历史，且 Windows RSS 为 None，768 MiB 阈值不能作为全进程保护。引用 `crates/kode-server/src/main.rs:378-405`、`crates/kode-server/src/main.rs:469-496`、`crates/kode-mcp/src/main.rs:11-20`、`crates/kode-mcp/src/server.rs:555-585`、`src/kodeCoreHealthLight.ts:25-26`、`src/kodeCoreHealthLight.ts:266-294`、`src/kodeCoreHealthLight.ts:393-403`、`crates/kode-server/src/server.rs:1796-1815`、`crates/kode-server/src/server.rs:1923-1931`、`crates/kode-server/src/warm_gate.rs:214-241`。
- **遥测与普通定时器。** Host Vitals 每秒写当前值和高水位等标量，随激活订阅关闭。语言服务指标按已知名称聚合，详细环 500 条，elapsed 每名称达到 4,000 时回裁到 2,000。Core stderr 尾 50 条，自动重启历史按时间窗口和次数裁剪。固定 polling 在失败时会产生瞬时对象和日志，但常规的这些环与数值不随夜间时长持续加条目。引用 `src/backend/hostVitals.ts:108-166`、`src/loggingWiring.ts:182-192`、`src/languageServiceMetrics.ts:104-109`、`src/languageServiceMetrics.ts:271-297`、`src/backend/kodeCoreClient.ts:1093-1098`、`src/backend/kodeCoreClient.ts:1114-1148`。

## Windows 现场验证

1. **先固定进程身份和增长口径。** 以相同工作区配置、扩展和版本复现。用 `Help: Open Process Explorer` 或 `code --status` 找到对应窗口的 Extension Host，另记 `kode-server.exe`、`kode-mcp.exe`、渲染进程及 logger PID。录下 VSIX/可执行文件哈希、`--version`、Core 状态灯后端/路径、根列表、可见及隐藏面板。用 PowerShell 对已确认的 PID 每 60 秒采 `PrivateMemorySize64`、`WorkingSet64`、线程数、句柄数和 CPU 时间。每次 PID 变化单独记一个代际。Private Bytes 同 PID 长期增加优先查驻留或 native 分配，Working Set 单独上升也可能来自页驻留。Process Explorer 的树视图及 Windows 指标口径见 [VS Code 性能调查](https://github.com/microsoft/vscode-wiki/blob/main/Performance-Issues.md)、[微软 PerfMon 说明](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/using-performance-monitor-to-find-a-user-mode-memory-leaks)。

   ```powershell
   # 用 Process Explorer 确认的 PID 替换此数组
   $kodeProbeIds = @(1234, 5678)
   while ($true) {
     Get-Process -Id $kodeProbeIds -ErrorAction SilentlyContinue |
       Select-Object @{n='Time';e={Get-Date -Format o}}, Id, ProcessName,
         PrivateMemorySize64, WorkingSet64, Handles, @{n='Threads';e={$_.Threads.Count}}, CPU |
       Export-Csv -Path (Join-Path $env:TEMP 'kode-memory.csv') -NoTypeInformation -Append
     Start-Sleep -Seconds 60
   }
   ```

2. **Extension Host 堆快照。** 在隔离 VS Code 实例使用 `code --user-data-dir <临时用户目录> --extensions-dir <临时扩展目录> --install-extension <现场VSIX>` 装同一包，再用相同两个目录参数启动 `code --inspect-extensions=9333 <工作区>`。用 Chrome `chrome://inspect/#devices` → Configure 添加 `localhost:9333` → Inspect 对应 Node 目标。Memory → Heap snapshot，分别取激活尽早、增长中、索引结束后三张，先在 Console 单次记录 `process.memoryUsage()` 的 `rss`、`heapUsed`、`external` 和 `arrayBuffers`。用 Comparison 看新增后仍存活的对象，用 Retainers 检查 `KodeCoreGate → mirrorSnapshots → text`、`BackgroundWarmupController → artifacts → flowGraph`、Python/事件索引、`MonitoringCollector.metricsHistory`、`MemoryMonitorController.windows`，以及 socket/Buffer、待发 Promise。若 OS 曲线增长快但 heapUsed 平坦，更关注外部 Buffer、worker、IPC 或其他 PID。趁增长早期取样，堆快照会停顿并额外用内存。 [VS Code inspector 启动参数](https://github.com/microsoft/vscode/blob/main/src/vs/platform/environment/node/argv.ts)、[Chrome 堆快照与 Retainers](https://developer.chrome.com/docs/devtools/memory-problems/heap-snapshots/)。
3. **Rust 看存活文档数、入库进度和原生分配。** `$/kode/health` 的 `documents.length` 比实际打开编辑器多很多，且随 Private Bytes 和 `ingest.executed` 同步上升、`parseCache.residentBytes` 相对很低，是第一名的特征。另取 `ingest.queued/stormBuffered/rejectedQueueFull`、`warm.done/total/state`、`parseCache.valid/negative/evictions` 和 `pool`。`warm.done` 是发送侧首扫收尾的进度，`ingest.executed` 统计主队列任务结算，二者均无法单独证明读盘完成队列已清。现场可在 Node inspector 给现有 `KodeCoreGate.probeHealth` 的 `await client.request` 下断点，对同一 client 低频读取响应，或用下节 stdio 探针复刻相同二进制/输入；生产面板只显示探针状态。锚点 `src/backend/kodeCoreGate.ts:577-605`、`crates/kode-server/src/server.rs:1796-1872`。若 Rust Private Bytes 还在涨且 overlay 数、语料输入与队列均已稳定，使用 Windows Debugging Tools 的 `gflags /i kode-server.exe +ust` 后启动同一复现实例，用对应符号/PDB 对同一 PID 的两份 UMDH 快照做差，完成后 `gflags /i kode-server.exe -ust`。建议的捕获点在增长早期和稳定之前。 [微软 UMDH 差分流程](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/using-umdh-to-find-a-user-mode-memory-leak)。
4. **同条件 A/B 与现有日志。** 用同一 VSIX 分别跑默认 Rust 和 `"kbengine.core.backend": "ts"`，重开窗口固定基线。两组都关闭 Memory Monitor、Server Monitoring、Runtime Queries 和日志面板，再在独立轮次逐个打开。若宿主继续涨，记录后台索引进度停在哪个阶段，并做 `"kbengine.consoleLogTail.enabled": false` 的 logger 单变量对照。Output 的 `KBEngine Index` 默认常开，包含首次扫描进度、Core 启停和重启，`KBEngine Dependency` 有预热终态。默认关闭的 `kbengine.jumpLog` 仅在短时追踪 watcher/索引决策时开启。短时采 `kbengine.metrics.showSummary` 看 Host Vitals，必要时短开 `kbengine.metrics.detailed`、`kbengine.metrics.fileReadDetail`。运行对照时记下文件生成、同步、Git 切换、KBEngine 进程重启时点。引用 `src/backend/indexLog.ts:34-39`、`src/backend/indexLog.ts:69-82`、`src/activate/monitoring.ts:512-525`、`src/activate/languageServices.ts:471-476`、`src/loggingWiring.ts:86-99`、`src/loggingWiring.ts:182-192`。
5. **第一名的确认标准。** 比较同一 PID 的镜像存活总字节或 overlay 数与 RSS/Private Bytes 斜率，结合输入文件原文体积和上面的倍率。在活的项目副本做一次实际删除或移根，观察 Rust `documents`、`parseCache` 和 TS `mirrorSnapshots` 分别是否缩减。Windows 若压根没有 Rust PID，或全部增量在 JS 的 `flowGraph`、logger、监控容器或第三方扩展，按相应条目排查。RSS 在对象已释放后保持高位，使用原生分配栈差分或重复的等量轮次判断是否继续增加。

## 本地最小实验与已测结果

- **实测。** 使用仓库现有 Linux debug `target/debug/kode-server`（`--version` 为 `0.2.0`）、demo 的 `Account.def` 夹具和 stdio，向临时根下的虚拟文档发送与磁盘镜像相同的 `didOpen`。每个文本 33,197 B，绝大部分是无语义注释，放大原文与解析权重的差异。两批之间无编辑器或查询，仅在等待后读一次 health。下表中的 RSS 为 Linux `VmRSS`，单位 KiB。

| 阶段 | health.documents | ingest.queued | ingest.executed | parseCache.residentBytes | VmRSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| 初始化 | 0 | 0 | 0 | 0 | 13,236 |
| 500 个 didOpen 后等待 10 s | 500 | 0 | 500 | 293,000 | 54,976 |
| 1,000 个 didOpen 后等待 12 s | 1,000 | 0 | 1,000 | 586,000 | 95,576 |
| 再静默 3 s | 1,000 | 0 | 1,000 | 586,000 | 95,588 |
| wire 删除全部后等待 2 s | 0 | 0 | 1,000 | 0 | 96,216 |

约 31.7 MiB 原文输入让 Rust 稳态 RSS 增加约 80.4 MiB，解析缓存计量约 0.56 MiB。删除后逻辑数量归零，短期 RSS 未下降，说明不能用一次 RSS 是否下降替代对象或分配栈证据。另一次 2,000 文件短试中，静默 3 s 内 `executed` 从 358 增至 528，`queued` 从 1,642 降至 1,472，RSS 从 101,908 增至 109,648 KiB。这个实验验证了语料大小和空闲期入库能推动驻留，尚未重现 Windows 的 18 GB。

- **最简复跑。** 从仓库根运行下列 Python 3 脚本，可直接粘贴到 Python 或通过 stdin 运行，无需放入仓库。传入现场可执行文件或可信的同版本构建。Windows 用上节 PowerShell 记录探针打印的 PID。目录为空是有意的，验证入库全文来自镜像消息。测试结束会结束探针子进程。

```python
import json
import os
import subprocess
import tempfile
import time
from pathlib import Path

binary = os.environ.get("KODE_MEMORY_PROBE_BINARY", str(Path("target/debug/kode-server").resolve()))
fixture = Path("tests/fixtures/kbengine-demo-assets/scripts/entity_defs/Account.def")
text = fixture.read_text(encoding="utf-8") + "\n<!-- " + "X" * 32000 + " -->"

with tempfile.TemporaryDirectory() as tmp, subprocess.Popen(
    [binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
) as child:
    root = Path(tmp).as_uri()
    print("pid", child.pid, "bytesPerFile", len(text.encode()), flush=True)

    def send(method, params=None, request_id=None):
        message = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        if request_id is not None:
            message["id"] = request_id
        body = json.dumps(message).encode()
        child.stdin.write(f"Content-Length: {len(body)}\r\n\r\n".encode() + body)
        child.stdin.flush()

    def request(method, request_id, params=None):
        send(method, params, request_id)
        while True:
            headers = {}
            while (line := child.stdout.readline()) != b"\r\n":
                if not line:
                    raise EOFError(child.poll())
                key, value = line.split(b":", 1)
                headers[key.lower()] = value.strip()
            message = json.loads(child.stdout.read(int(headers[b"content-length"])))
            if message.get("id") == request_id:
                return message["result"]

    def sample(label, request_id):
        health = request("$/kode/health", request_id)
        print(label, len(health["documents"]), health["ingest"], health["parseCache"],
              health.get("resources"), flush=True)

    request("initialize", 1, {
        "capabilities": {}, "workspaceFolders": [{"uri": root, "name": "probe"}]
    })
    send("initialized", {})
    sample("baseline", 2)
    uris = [f"{root}/entity_defs/E{i}.def" for i in range(1000)]
    for i, uri in enumerate(uris):
        send("textDocument/didOpen", {
            "textDocument": {"uri": uri, "languageId": "kbengine-def", "version": 1, "text": text}
        })
        if i == 499:
            time.sleep(10)
            sample("500", 3)
    time.sleep(12)
    sample("1000", 4)
    time.sleep(3)
    sample("settled", 5)
    send("workspace/didDeleteFiles", {"files": [{"uri": uri} for uri in uris]})
    time.sleep(2)
    sample("deleted", 6)
    request("shutdown", 7)
    send("exit")
    child.stdin.close()
    child.wait(timeout=5)
```

- **扩展宿主对照。** 把 demo 夹具复制到临时目录，再在已识别的 `scripts/entity_defs` 下分别放 500/1,000 个带大注释的 `.def`。只验证镜像时不必把这些文件登记为实体，保留原 demo 的 `entities.xml` 作为根锚。用真实 VSIX 打开这个目录，面板保持关闭，对比 Rust/TS 两轨的 `mirrorSnapshots`、内存与 health。验证第二名时改用注册实体，并设置大量子实体共享同一个带多属性的父定义，按 `流程图 N/M` 取堆快照，比较 `artifacts` 下图成员的留存。验证第三名时把内容改为真实盘上文件，用临时根的批量 `didClose` 或 rename 触发回读，压测时留出空闲期检查队列能否收敛。受压现场先降低文件数量。
- **现有测试。** 本次通过 13 个 Vitest 文件、239 个用例及 26 个 Rust 索引队列用例。Vitest 覆盖 `indexGapsE2e`、Core 镜像/代际/根、监控两面板、watcher 协议边界、热更队列、预热、流程图和 Runtime Queries。以下命令覆盖本报告所用的测试面。仓库还带独立索引内存评估与一小时 soak，历史结果仅适用于其夹具、硬件及负载。引用 `docs/perf/2026-11-15-index-memory-eval.md:10-30`、`docs/perf/2026-11-15-soak-1h.md:13-23`。

```bash
pnpm exec vitest run tests/indexGapsE2e.test.ts tests/kodeCoreCorpusMirror.test.ts tests/kodeCoreCorpusMirrorGenerations.test.ts tests/kodeCoreGateRoots.test.ts tests/componentMetricsSource.test.ts tests/memoryMonitorPanel.test.ts tests/kbengineProtocolGaps.test.ts tests/hotReloadSavePipeline.test.ts tests/backgroundWarmup.test.ts tests/warmupStages.test.ts tests/entityFlowGraph.test.ts tests/runtimeQueryWebView.test.ts tests/runtimeQueryWebViewRedesign.test.ts
cargo test -p kode-server --lib index_queue::tests
```

第二条是读盘队列专项复跑命令。可用 `off_thread_read_applies_after_roundtrip`、`off_thread_purged_read_result_is_dropped`、`off_thread_slow_read_keeps_pump_slices_responsive` 确认单次语义。无界积压需以累计待应用字节或外部原生分配采样判断。引用 `crates/kode-server/src/index_queue.rs:1084`、`crates/kode-server/src/index_queue.rs:1113`、`crates/kode-server/src/index_queue.rs:1223`。

## 修复建议矩阵

| 条目 | 建议 | 改动面 | 风险 | 预期收益 | 行为兼容要求 |
| --- | --- | --- | --- | --- | --- |
| 1 语料驻留和回放 | 将磁盘语料入库与 live overlay 分开，重启从根与磁盘重新播种，仅保留需要恢复的编辑缓冲。按根和 canonical key 对账删除、移动及外部变化。新增 open/磁盘条目及字节量规 | TS gate、LSP/VFS、索引 | 高，版本戳/迟到结果/同根切换 | 最高，去掉一至两份全文，释放历史失联条目 | 是。保住未保存内容优先、关闭后回盘、根归属、UTF-16 坐标和补全/类型/悬停/引用结果 |
| 2 预热图 | 图按需或预热只存轻描述，按字节与条目限制，初次消费或代际结束释放。考虑复用不可变的父链成员数据 | TS 预热、流程图、可选语义层 | 中，首开延迟及版本可见性 | 高，消除全量图驻留，可减轻继承放大 | 是。图边、旗标、成员来源及顺序应等价 |
| 3 读盘队列 | 以字节和任务数约束从派发到应用全链。每文件保留最新请求，旧代际用 token 拒绝，完成泵按预算出队。输出 wanted 条数、done 字节及最大等待时间 | Rust 索引、读线程、health | 中高，串行顺序及漏刷新 | 高，把任意积压变成有界窗口 | 是。回盘最新版本、delete/rename 防复活和 index gap 语义应等价 |
| 4 watcher 与 TS 索引 | watcher 入口按路径限流，读盘前给 `onFileChanged` 并发/字节限额，增量按代际丢旧；常驻派生索引按根/路径逐出 | watcher、TS scheduler、Python 索引 | 中，外部写盘和 dirty overlay 顺序 | 中高，限制宿主和语法 RPC 的请求风暴 | 是。保持最终磁盘版本、现有去抖窗口和候选顺序 |
| 5 日志 | Console Tail 统一使用有字节预算的批量输出，尾部保活遵守 drain，明确 OutputChannel 的保留与轮换；legacy Webview 聚批给硬上限与 drop 计数 | TS 日志和面板 | 低中，高负载时日志完整性 | 高峰时高，普通负载低 | 与索引 golden 无关。保留日志跳转及可观测的丢弃语义 |
| 6 监控 | 给组件历史设总键/总字节或离线 TTL。单 scan 设绝对 deadline、TCP 上限和 AbortSignal，失败退避；Runtime Queries 实施单飞与停流代际；面板订阅随 view 注册/释放，低频最新快照投递 | TS 采集、协议、监控面板 | 中，采样时效和消失实例曲线 | 稳定组件场景低，故障和实例换代下可控 | 与索引 golden 无关。保持 RSS/实体数单位、无响应语义和曲线窗口定义 |
| 7 诊断 | 生产使用当前批次发布或活 URI 的最新状态，及时清理关闭/删除/移根记录。按预算取脏集前缀，用稳定 generation 复用类型上下文 | Rust server/诊断核 | 中，晚到发布和层合并 | 中，避免历史 URI 放大及每 tick 全量分配 | 是。保住诊断条目、层顺序、版本和测试回放 |
| 8 持久化和全量 RPC | 分块恢复/写盘，检查点链限字节；按根＋版本合并拓扑等重复请求并限制入队总字节；制约 restart replay 的 producer，按文件复用语义结果 | TS 持久化、TS transport、Rust RPC | 中高，恢复格式与错误降级 | 峰值高，平稳时中低 | 是。保持旧快照可读、结果和编辑范围；性能改造前后逐项对拍 |
| 9 热更积压 | 设置按文件、版本及字节的上限，溢出给用户可见状态。须完整保留所有定稿轮次时可用限重内存窗口配磁盘暂存 | 热更 pipeline、队列 UI | 中，暂停恢复与预览承诺 | 异常暂停/预览时中，平时低 | 与索引 golden 无关。保护用户确认、顺序和 stale 判定 |
| 10 VFS 与观测 | 冷读缓存设字节限额并补 disk-only root 释放。负解析记录有界且保留聚合计数。健康报文新增只含聚合的轻量读法和 Windows 进程资源采样 | VFS/解析、health 客户端 | 低中，缓存命中与协议附加字段 | 小到中，显著改善现场归因 | 是。保持负索引状态语义和现有 health 字段，附加观测按兼容方式接入 |

回归时用现有 completion、hover、definition、references、rename、diagnostics 和 semantic facts golden 比较原样输出，同时检查读盘竞态、根移除、未保存编辑、Windows 路径大小写/编码和重启回放。已有工作树包含 golden 修改，本次读的是当前源代码，实验和测试未运行 golden 更新命令。
