# Kode 语言服务性能基线报告(2026)

- 日期:2026-10-23
- 基线代码:PR1「性能观测与基线」提交(commit hash 见 `docs/review/2026-10-22-unified-semantic-index-refactor.md` 跟踪表;本报告与该提交同树)
- 评审来源:docs/review/2026-10-22-unified-semantic-index-refactor.md §2(性能基线与调用链审计)

## 1. 测试环境

| 项 | 值 |
|---|---|
| OS | Linux(host 内核 7.0.0-38-generic) |
| CPU | Intel(R) Core(TM) i9-10880H @ 2.30GHz,14 逻辑核 |
| 内存 | 45GiB(量测时 buff/cache 33GiB,热缓存口径) |
| 存储 | sda,ROTA=1(机械盘特征;具体介质待确认) |
| Node.js | v24.21.0 |
| 量测框架 | vitest 5.0.3(`vitest.bench.config.ts`)+ fake-vscode 桩,真实索引实现 |
| 观测开销 | PR1 埋点已启用(聚合口径,详细记录关闭);数字含埋点开销 |

## 2. 测试资产集

由 `scripts/generate-perf-assets.mjs` 确定性生成(`--large-files 30000`):

| 场景 | 文件数 | 组成 |
|---|---|---|
| small | 7 | 最小资产树(行为口径) |
| large | 30,005 | 30,000 个生成 .py(1 类 2 方法)+ Avatar 骨架 |
| multi-root | 18 | 3 个独立资产根,同名实体 Avatar、同名类 Inventory |
| big-py | 5 | 单文件 8,000 方法(局部变量推导最坏路径) |
| def-heavy | 1,323 | 1,200 个 .def + 40 组 entities/types/alias.xml 变体 |
| noise | 406 | .git/build/third_party 各 200 个干扰 .py(须被排除) |

## 3. 七场景实测数字(真实代码路径,非桩实现)

复现:`KODE_PERF_LARGE_FILES=30000 npx vitest run --config vitest.bench.config.ts tests/perf/baseline.bench.ts`
原始输出:`docs/perf/baseline-run.txt`

> 时点注意:本表数字为 PR1 时点(提交 89e8783,P0 修复前)。P0 修复系列(492fc40..b9c8acb)后同 bench 复测见 `docs/perf/baseline-run-post-p0.txt`(S1 冷扫 107,737ms→4,880ms),对账与取舍分析见 [docs/review/2026-10-27-r1-migration-data-audit.md](https://github.com/cuihairu/kode/blob/main/docs/review/2026-10-27-r1-migration-data-audit.md)。

| # | 场景 | 指标 | 实测 |
|---|---|---|---|
| 1 | 冷启动首次索引(large,30,001 个 .py) | 首次类名查询总耗时 | **107,737 ms(≈107.7s,≈3.6ms/文件)** |
| 1b | 冷启动 entity-mapping 首扫(def-heavy,1,320 .def) | waitForInitialScan | **653 ms** |
| 5′ | .def 修改后热复扫(mtime 缓存命中) | scanEntityMappings | **17 ms**(对比冷扫 653ms,≈38×) |
| 2 | 索引就绪后重复查询 findClassesByName | P50/P95/P99 | 0.01 / 0.02 / 0.04 ms(n=200) |
| 2 | 索引就绪后 computeMRO | P50/P95/P99 | 0.01 / 0.04 / 1.33 ms(n=40) |
| 3 | 新文件落盘后首次查询(未索引文件) | 索引+查询 | **0.75 ms** |
| 4 | 编辑当前文件后查询(big-py,局部变量) | P50/P95/P99 | 0.04 / 0.14 / 79.93 ms(n=20;P99 来自首轮,含 MRO 缓存清空后重建) |
| 6 | 删除 .py 后失效+旧类不再命中 | 失效耗时/命中数 | **6.7 ms / 0 命中** |
| 7 | 60 路并发查询(multi-root 同名类) | wall / 总命中 | **0.34 ms / 360**(6 定义 × 60 查询,跨根不丢) |
| 7 | rootsContaining(组合根,20 次) | P50/P95/P99 | <0.01 / 0.01 / 4.58 ms |
| 8 | 排除式目录不进索引(noise) | 冷扫 / 泄漏类命中 | **1.6 ms / 0 泄漏** |

## 4. 关键发现(基线事实,非优化结论)

1. **冷启动全量 Python 扫描是唯一的秒级瓶颈**:30,001 文件 ≈107.7s(≈3.6ms/文件),验证评审「首次 Definition 被全仓扫描阻塞」的方向。热路径(场景 2/3/4/6/7)均在亚毫秒~低毫秒级。
2. **mtime 缓存有效**:.def 全量扫描 653ms → 热复扫 17ms;单位文件解析不是当前主要矛盾。
3. **编辑后单次 P99 尖峰 79.9ms**(big-py 8,000 方法文件):源于 `updateFile` 清空 MRO 缓存后的重建,量级可接受但应跟踪。
4. **排除式扫描口径正确**:build/third_party/.git 共 600 个干扰 .py 未进索引。

## 5. 待测项(本报告如实标注,不预设结论)

- [ ] VS Code 真实 UI 端到端延迟(hover/definition/completion 真实激活路径,electron 集成):待测 —— 本报告全部为 fake-vscode + 真实索引实现的服务层耗时,不含 UI 序列化与 provider 调度。
- [ ] VS Code 内冷启动场景(扩展激活 → 首次请求),含 EntityMappingManager 与 PythonClassIndex 竞争:待测。
- [ ] 冷/热磁盘缓存分离量测(本报告为热缓存口径):待测。
- [ ] 多资产根场景在 VS Code 内的同名实体导航正确性走查:待测(服务层跨根命中已验证:360/360)。
- [ ] Windows / macOS 平台与慢盘(网络盘)表现:待测。
- [ ] 诊断(.def/entities.xml)批量校验耗时分布:待测(validateDocument 打点已就位,数据待采集)。

## 6. PR1 观测基建清单

- `src/languageServiceMetrics.ts`:单调时钟(perf_hooks)、请求 ID、14 类事件(hover/definition/completion/diagnostics/python-index-scan/python-composition-roots/entity-mapping-scan/semantic-query/type-registry-query/file-discovery/document-parse/document-commit/python-mro-resolve/python-annotation-query/index-scheduler)、子阶段计时、文件发现/读取/解析计数、缓存命中率、是否等初始化、状态(ok/miss/cancelled/error);详细样本默认关闭(`kbengine.metrics.detailed` 开启)。
- 埋点接入:hover/definition/completion/诊断(extension.ts 适配层)、provideDefinitionTraced(semantic-query)、resolveEntityAnnotationType(type-registry-query)、ensureScanned/ensureCompositionRoots、scanEntityMappings、findFilesAcrossRoots、updateFile(document-parse);IDE-RST-009 四阶段补埋:commitParsedFile(document-commit)/mroClasses(python-mro-resolve)/resolveLocalVariableReturnTypeFromSnapshot(python-annotation-query,普通变量 hover 注解路径)。
- 汇总出口:命令面板 `KBEngine: Show Language Service Metrics Summary`(输出 P50/P95/P99/最大值/命中率/计数)。
- 资产生成:`scripts/generate-perf-assets.mjs`;bench:`tests/perf/baseline.bench.ts`(不进 `pnpm test` 门禁)。

## 7. 主要调用链图(真实路径取证,Mermaid)

> 口径说明:§3 的数字是 PR1 时点(提交 89e8783)实测;本节四条链是 **main 当前代码**的真实调用路径(file:line 以落稿时该分支 HEAD b0732e8 为准,含 PR2 快照/PR3 调度器/PR5 去阻塞/PR6 诊断版本守卫,以及 kode2 phase2-slice-a 双轨 shadow 对拍面)。等待点(可能阻塞请求返回的位置)统一用虚线框标出;shadow 对拍腿均为 fire-and-forget,不阻塞返回,不标等待点。
>
> 2026-11-12(CELL-15 批):出处整体对账重探——diagnostics.ts +1(import)、extension.ts 409→410/495→499、hover.ts 277→271(注记挂共享入口后 provideHover 295,contents 数组归一化再 +4 → 299)、pythonDefinition.ts provideDefinition 出处 251→254(HEAD 真位,此前出处欠账)/773→765/879→871、completion.ts 775→766、languageServices 五打点(先 +4 对账,注记装配共享入口后再移 200/257/320/124/707)、inlay.ts 49→52、documentStore.ts 154→155(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-13(KSEM-STRUCT-02):FIXED_DICT 子字段键三面接线后真位重探——hover.ts 顶部 fixedDictSubscript import 块 +8/键悬停臂与 resolveFixedDictKeyHover 前插后净 provideHover 299→306;pythonDefinition.ts 顶部 import +2、FIXED_DICT 键跳转面 arm +60(provideDefinition 254→260——HEAD 真位 256,出处欠账 2 行随本批一并校准——、provideDefinitionTracedImpl 308→312、层0 接收者段闸 765→827、首扫超时闸 871→933);completion.ts 键位派发块前插 FIXED_DICT 键补全面(provideCompletionItems 301→328)+ provideFixedDictKeyCompletions 后接 → PythonCompletionProvider.provideCompletionItems 766→853,出处随 baseline 锁步);STRUCT-03 接收者定型接线——completion.ts provideFixedDictKeyCompletions 注册表前移 +2(PythonCompletionProvider.provideCompletionItems 853→855)、pythonDefinition.ts fdKeyHit 臂注册表前移 +2(层0 闸 827→829/首扫超时闸 933→935;provideDefinition 260/provideDefinitionTracedImpl 312/hover provideHover 306 不变)(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-13(KSEM-STRUCT-04):FD 构造点诊断接线真位重探——diagnostics.ts 顶部 import +2 与 DiagnosticsShared 声明 +4 → 两处诊断打点锚点 152/165→162/175;extension.ts 解构 +2、open 钩 +2 → onDidChangeTextDocument 锚点 410→415,change queued 钩 +2/types.xml 注册表分支 +2 → flushQueued 锚点 499→508,flush timer 内 FD 构造点调度器冲刷 +5(CELL-15 同形)在锚点之后不再位移(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-13(KSEM-STRUCT-07):implementedBy 两表示收口——hover.ts fixedDictSubscript import +1(implementedByFixedDictOfAnnotation)→ provideHover 306→307,出处随 baseline 锁步。
> 2026-11-14(KSEM-SER-07):isSameType 契约边面接线——diagnostics.ts 顶部 import 组累计 +4 行(推入块在打点锚之后不位移)→ def/entities 两处打点锚 191/204→195/208(真位重探,与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-14(KSEM-DATA-02):共享数据键位补全接线——completion.ts 顶部 +4 导入、KBEngineCompletionProvider ctor +4 注入、数据字典键位分支 +12、provideDataDictKeyCompletions 方法块 +56(均在 PythonCompletionProvider 之前)→ PythonCompletionProvider.provideCompletionItems 897→973(净 +76,出处随 baseline 锁步,与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-15(RUST-004-W2):pythonDefinition.ts 预算竞速抽共享核 raceColdIndexReadiness + awaitSpaceDataIndexReady 面净 +41(均在 provideDefinitionTracedImpl 之前)→ 三锚真位重探 413/1001/1107→454/1042/1148;completion.ts spaceData 键位分支预算/marked/isIncomplete 面净 +12(均在 PythonCompletionProvider 之前)→ provideCompletionItems 真位重探 1073→1086(出处随 baseline 锁步,与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-17(RUST-177/KBE-007):types.xml 结构诊断与 def Persistent×ENTITYCALL 诊断接线真位重探——diagnostics.ts import 组并入既有行(打点锚 +3:201/214→204/217,新增 types 打点与调度器块在锚之后)、extension.ts 五调用点累计 +4/+10(onDidChangeTextDocument 472→476,flushQueued 571→581)、validation.ts types 面两函数前插(validateDocument 14→20、shadowObserveDefDocument 调用 38→44、validateEntitiesXmlDocument 256→265、entities-analysis 266→278)(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-22(RUST-142 批 3):diagnostics.ts 顶部 import +1(wireDiagnosticsPush,装配块在全部锚点之后)→打点锚 216/229→217/230,叠加并发会话 QA-001a +9 与 QA-001b +9 后真位 **235/248**(累计 +19);validation.ts mergeRustDefFindings 后插推送消费面 +64 →validateEntitiesXmlDocument 265→329、entities-analysis 278→342(均真位重探,出处随 baseline 锁步,与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-15(RUST-004-W3):冷索引竞速核抽 src/coldIndexReadiness.ts 共享模块(事件索引面接入,三面同判据)——pythonDefinition.ts 净 −80(删竞速核/预算解析/类型块 87 行、补共享模块 import +7,均在三锚之前)→ 三锚真位重探 454/1042/1148→374/962/1068;completion.ts/eventApi.ts/workspaceIndex.ts 零锚面变化(出处随 baseline 锁步,与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-14(KSEM-DATA-04):provideDataDictKeyCompletions 进程域收窄重写(+16:域闸与族内域内访问点过滤/detail 域内计数重排,均在 PythonCompletionProvider 之前)→ PythonCompletionProvider.provideCompletionItems 973→989;hover.ts 数据字典面改动全在 provideHover(:313)之后无位移(出处随 baseline 锁步,与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
>
> 2026-11-14(KSEM-DATA-06):spaceData 键位分支 +14(KBEngineCompletionProvider.provideCompletionItems 内)与 provideSpaceDataKeyCompletions +61 → PythonCompletionProvider.provideCompletionItems 真位重探 989→1064;同批 diagnostics.ts 打点 195/208→200/213、extension.ts 421/518→430/529、pythonDefinition.ts 313/869/975→354/942/1048(均真位重探,出处随 baseline 锁步)。
>
> 2026-11-15(RUST-004-W1):pythonDefinition.ts 顶部 dataDictReadyBudget import +3、预算竞速重写 +56(均在 provideDefinitionTracedImpl 之前)→ 三锚真位重探 354/942/1048→413/1001/1107;completion.ts provideDataDictKeyCompletions marked 路由改写 +9(均在 PythonCompletionProvider 之前)→ provideCompletionItems 真位重探 1064→1073(出处随 baseline 锁步,与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-16(RUST-135):completion resolve 延迟补详情接线——languageServices.ts inline 补全 provider 对象加 resolveCompletionItem 委托 +5(位于 :128 打点之后)→ 其后四打点真位重探 204/277/344/745→209/282/349/750;completion.ts 顶部 import +1、rustResolveData WeakMap 块 +9、lspCompletionToVscode sortText/filterText/snippet/data 面 +12、KBEngineCompletionProvider.resolveCompletionItem +26(均在 PythonCompletionProvider 之前)→ provideCompletionItems 真位重探 1086→1134(出处随 baseline 锁步,与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-16(RUST-144 批 4):languageServices.ts 顶部 import +1(SemanticTokensProvider/buildSemanticTokensLegend)与语义 token 注册块 +14(defProps 注册块之后)→ 五打点 128/209/282/349/750 → 129/210/283/350/765(前四 +1,750 +15,真位重探;与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-18(KODE-CFG-015 恢复批):languageServices.ts 顶部 import +1(EngineSpiCodeLensProvider)+ 返回面接口/返回对象各 +1 + SPI 注册块与命令 +22(位于 :353 打点之后)→ 五打点 132/213/286/353/785 → 134/215/288/355/809(前四 +2,785 +24,真位重探);extension.ts 解构面 +1(engineSpi impl,在 :477 前)→ 477/582 → 478/583,fire 块 +1(582 之后)不再位移(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。 2026-11-18(AI-001 批):extension.ts 顶部 import +1(aiRegistration)+ activate 内 AI 注册块 +4(:220 后,两锚前)→ 478/583 → 483/588,真位重探。
> 2026-11-19(RUST-TRACK-FREEZE-007 刀2):languageServices.ts 顶部 import +1(resolveBackendMode)+ startKbEngineIndexing 门控块净 +11(rust 轨道 pythonClassIndex 懒启动)→ 五打点 143/224/297/386/863 → 144/225/298/397/874,真位重探(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-19(ENGINE-LIB-SCAN-005 刀1):pythonClassIndex.ts 引擎库路径滤除三接线点(onFileChanged 判据 +1、全量发现块 +7、按名懒查块 +5,非均匀)→ CB2 import 绑定循环 :1228→1236、MRO :1559→1572、WAITC :766→767/打点 :772→773,真位重探(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-20(WARM-VISIBILITY-004 刀 B):pythonClassIndex.ts 统一索引通道接线——顶部 import +2、runScheduledScan 内起扫/进度/完成行 +20(非均匀)→ CB2 import 绑定循环 :1267→1289、MRO :1605→1627、WAITC :774→776(打点仍 :781),真位重探(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-20(RUST-140 批 3 signatureHelp 接线):hover.ts 顶部 +1 行 import(serveSignatureHelpFromRust)→ provideHover 真位重探 hover.ts:315→316(唯一 hover.ts 锚点,在本批 provider 体改动之前);其后签名帮助装配在 hover.ts 尾段 +30 行,不越锚点(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-20(ENGINE-LIB-SCAN-005 刀2):pythonClassIndex.ts 起扫行剔除计数 +2(1481 之后,非均匀)→ MRO :1627→1629,真位重探(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-20(ENGINE-LIB-SCAN-005 刀4):pythonClassIndex.ts SCAN_CHUNK_SIZE 常量块扩写 +22(全部锚点之前)+ 块前让路 +7(1130 区,锚点 CB2/MRO 之前)→ CB2 import 绑定循环 :1289→1318、MRO :1629→1658、WAITC :776→798(打点 :781→803),真位重探(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-20(KODE-SYN-005 领域标记接线):languageServices.ts 顶部 import +1(setupKbengineDomainMarkers)+ 领域标记装配块 +7(在前四打点后、python completion 打点前)→ 五打点 226/299/398/145/936 → 227/300/399/146/944(前四 +1,936 +8,真位重探;M3 节点此前仍挂 003 批之前的 143/863,随本批一并校准)(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-19(KODE-RESP-002):pythonClassIndex.ts 发现移出调度执行位(单飞字段块 +7、ensureDiscovered 重写 +22、覆盖式清表 +4,非均匀)→ CB2 import 绑定循环 :1236→1267、MRO :1572→1605、WAITC :767→774/打点 :773→781,真位重探(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-19(RUST-149 批 3):取消令牌贯穿 inlay 四 provider(BuiltinType/InferredMirror/PropertyShadow/ProxyInternalAttr)——入口 cancelled() 闸 + def 归属/方向扫描束放行点复查,顶部累计 +9 → getDocumentLines 出处 inlay.ts 52→61,真位重探(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-12-04(i18n 批 58d822cac):inlay.ts 注释英译改写使 getDocumentLines 段净位移 +2,出处 62→64,真位重探(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-23(SCAN-ROOT 锚点放开腿批):pythonClassIndex.ts 顶部 import 块展开 +5(全部锚点前)、扫描根入行块 +5(1121 区)与锚点 await 块 +3(1268 区)落在二三锚点前 → WAITC :811→816(+5,打点 :817→822)、CB2 :1551→1564(+13)、MRO :1564 前的软指针 :1629 一并校准到 ①② 两段查询 注释行 1688(+13),真位重探(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-25(PROC-BREADCRUMB-002 + FILE-TIME-001 并入收口):languageServices.ts 标题栏上下文键装配块 +4 与行首切换镜装配块 +4(589 区,在前四打点后)→ completion python 语境打点 :944→948;extension.ts 退役 fileModifiedTime 解构与 fire 两行(260/795)→ WATCH :503→502、FL 源锚 :615→614(其余锚不动),真位重探(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-11-26(KODE-CIFIX-DICTTYPE-001 锚点锁步追补):3531ea51 consumer wiring + a935f450 注释追补已把 tests/perfCallChainDoc.test.ts ANCHORS 校到真位(languageServices 五打点 241/314/413/156/964;hover.ts provideHover 320;completion.ts provideCompletionItems 1187);§7 四图出处逐一对拍真位同步,并把早批遗留未校的 pythonDefinition.ts:261→322 与 diagnostics 打点 236/249→239/252 一并校准(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-12-09(7e5a88f97 trace entry):§7.2 provideDefinition 380→**385**、层0 闸 1195→**1201**、等待点 B 857→**863**;PR5 两段 2127→**2147**、等待点 C 1051/1057→**1061/1067**(与 ANCHORS 表锁步)。
> 2026-12-09(bc146a8a8 health diagnostics/MRO invalidate):§7.2 层0 闸 1193→**1195**、PR5 两段查询 1903→**2127**、等待点 C 942/948→**1051/1057**(含 ff04a0f63 +32);§7.3 python 补全 1038→**1052**(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-12-09(def 属性文字 l10n):completion.ts item.detail 拆两行(+2),§7.3 CP 出处 provideCompletionItems 1187→1244(与 ANCHORS 锁步)。
> 2026-12-09(runtime serialization 车道锚点追补):pythonDefinition.ts 层0 接收者段闸 962→**1193**、等待点 B withInteractiveScanBudget 1088→**857**(文件顶部 import 块净增长 + pythonClassIndex.ts 附近插入使两锚此前后倒挂,按注释文本身份重探而非行数算术)、pythonClassIndex.ts ①② 两段查询 1964→**1991**(三锚真位重探);另 §7.1~7.4 图内出处逐一对拍真位:languageServices 五打点 242/315/409/157/1025→**244/317/411/159/1038**、extension.ts 582/694、hover.ts provideHover 320→**330**、pythonDefinition.ts provideDefinition 322→**380**(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。

> 2026-12-11 (IDXRECON-16/17 contract batches): the readiness contract tail reshaped pythonClassIndex non-uniformly — §7.1 RA1 raceWithBudget 59→**73**, §7.2 CB2 resolveClassBase 2721→**2726**, PR5 两段 2905→**2923**, WAITC ensureCompositionRoots joinWait 1594/1624→**660/1629**, all re-probed by symbol identity (与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-12-11 (IDXRECON-15/18 follow-up): pythonDefinition.ts boot-trace rewrite and pythonClassIndex.ts composition-root fingerprint rework re-probed by symbol identity — §7.2 AD2 provideDefinitionTracedImpl 415→**418**, L0 receiver gate 1306→**1309**, WAITB 950→**953**, WAITC ensureCompositionRoots 660→**661** (joinWait 打点 1629→**1644**), CB2 resolveClassBase 2726→**2745**→**2768**, MRO 两段 2923→**2942**→**2969** (joinWait 打点 1629→**1644**→**1667**; IDXRECON-20 version-graph state face, 与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-12-14 (341531cf 双语 hook 批): completion.ts hook 补全取 zh/en 文案(hoverLocale import + 两处装配块,锚前净 +14)→ §7.3 CP 出处 provideCompletionItems 1244→**1258**(真位重探,与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-12-14 (raceWithBudget 负预算早臂,修 CI 49197423659 hover 挂死): hoverBudget.ts raceWithBudget 锚前净 +5(负预算即到期早臂 + JSDoc 改写)→ §7.1 RA1 出处 hoverBudget.ts:73→**78**(真位重探,与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-12-27 (越权读写审计修复): diagnostics.ts 顶部 import +1(pathConfine)与导出助手 configContractDiagnosticPath +17(均在两处打点锚之前)→ 两锚 249/262→**267/280**(真位重探);同批把 §7.4 CALC 出处一并校准到打点真位——图内旧值 243/256 在 HEAD 已漂(243 为空行、256 落在 operation.end),现锁 **269/282**(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。
> 2026-12-29 (托管生成物隔离与引擎内置 Math): 按当前源码符号身份重探本节全部承重锚点;Math 的补全、hover、F12 与 from-import 与 KBEngine 桩共用只读虚拟文档提供者,标准库小写 `math` 不进入该分支(与 tests/perfCallChainDoc.test.ts ANCHORS 表锁步)。

### 7.1 Hover(Python → 实体标注 → 同步回退)

```mermaid
flowchart TD
  VC1["VS Code: registerHoverProvider.provideHover(document, position, token)"]
  M1["activate/languageServices.ts:271 打点<br/>startLanguageServiceOperation('hover', fileKind, documentVersion)"]
  HP["KBEngineHoverProvider.provideHover<br/>languageProviders/hover.ts:373"]
  CFG["getLanguageFeatureConfig() 开关快照"]
  WORD["getWordRangeAtPosition + getText(range)<br/>读 VS Code 缓冲区,不读磁盘"]
  BR{"languageId==python 且<br/>注入 EntityMappingManager?"}
  KN["provideKnownHover 同步链<br/>(Math 向量与词法/静态规则,无异步面)"]
  POS{"位置形态判定(依序)"}
  D1{"def 声明行方法名?"}
  D2{"self.段.方法?<br/>(receiverSections 开)"}
  D3{"self.属性?<br/>(builtinProperties 开)"}
  RA1["raceWithBudget('hover:def-method', …, 2500ms)<br/>hoverBudget.ts:78"]
  RA2["raceWithBudget('hover:receiver-call', …, 2500ms)"]
  RA3["raceWithBudget('hover:builtin-property', …, 2500ms)"]
  RS1["resolveDefMethodAnnotation → def 索引<br/>(形参个数/注解类型闸)"]
  RS2["resolveReceiverCallAnnotation<br/>段过滤 → 形参/类型对账"]
  RS3["resolveBuiltinPropertyAnnotation → 分面内建属性表"]
  LINES["documentStore.getDocumentLines<br/>同版本行快照复用(PR2)<br/>languageProviders/inlay.ts:65 / backend/documentStore.ts:155"]
  MISS["标注落空 → 回退 provideKnownHover"]
  END1["operation.end(ok|miss) → return Hover|null"]

  VC1 --> M1 --> HP --> CFG --> WORD --> BR
  BR -- "否" --> KN
  BR -- "是" --> POS --> D1
  D1 -- "是" --> RA1 --> RS1
  D1 -- "否" --> D2
  D2 -- "是" --> RA2 --> RS2
  D2 -- "否" --> D3
  D3 -- "是" --> RA3 --> RS3
  D3 -- "否" --> KN
  RS1 --> HIT{"标注命中?"}
  RS2 --> HIT
  RS3 --> HIT
  RS1 -.->|行数据| LINES
  HIT -- "否" --> MISS --> END1
  HIT -- "是" --> END1

  WAITA("等待点 A:hoverAsyncBudgetMs=2500 总预算<br/>超时 → resolve null(不永转 loading)+ LogHub warning<br/>(kbengine.hover.asyncBudgetMs,≤0 关闸原样透传)")
  RA1 -.->|预算闸| WAITA

  classDef waitPoint fill:#fff3cd,stroke:#d97706,stroke-dasharray:5 4;
  class WAITA waitPoint;
```

### 7.2 Definition(Python F12,层序即 provideDefinitionTracedImpl 实际顺序)

```mermaid
flowchart TD
  VC2["VS Code: provideDefinition(document, position)"]
  M2["activate/languageServices.ts:345 打点 startLanguageServiceOperation('definition')<br/>(python 侧另有 :440 一路)"]
  AD2["PythonDefinitionProvider.provideDefinition<br/>languageProviders/pythonDefinition.ts:454"]
  TR["provideDefinitionTraced → Impl<br/>semantic-query 入口 :426 / Impl :454"]
  CTX{"isPythonCodePosition<br/>注释/字符串内直接 skip"}
  KBE{"kbe/KBEngine/Math 模块符号?"}
  STUB["内置桩文档(buildKbeStubDocument / buildMathStubDocument)"]
  CB{"class X(Base) 基类位?"}
  CB1["kbe/Math from-import 桩"]
  CB2["pythonClassIndex.resolveClassBase :1302<br/>(显式 import 绑定优先)"]
  CB3["findEntityDefinitionFile → .def<br/>getEntityRuntimeProfile → 实体脚本"]
  REV["types.xml implementedBy 反向跳转"]
  L0["层0 接收者段闸(languageProviders/pythonDefinition.ts:1374)<br/>self.段.方法:段不符即 miss"]
  L1["层1 entity-def 属性子探<br/>resolvePropertyDefinitionForClass / resolvePropertyDefinition"]
  SCAN["indexScheduler 队列(首扫在途时)"]
  TY["findCustomTypeDeclarationInfo 自定义类型声明"]
  MRO["PR5 两段方法解析(backend/pythonClassIndex.ts:1503)<br/>① 静态类 MRO 命中仅记录——不提前返回<br/>(同一 mixin 可被多实体组合,静态命中只是候选之一)<br/>② 组合根 MRO + .def 声明 mixin:每根先精确类身份<br/>再 def mixin;多根命中全保留,provider 出 Location 列表"]
  PASS2["pass2:①② 均落空才等全量收敛重查<br/>(ensureScanned,PR5 主路径首查不等这里)<br/>③ 反向形态:子类 MRO 反查 enclosing(精确身份)"]
  SHD["kode2 shadow 对拍腿:shadowCompareDefinition<br/>languageProviders/navigation.ts:50(fire-and-forget,不改返回值)"]
  END2["operation.end(hit|miss) → Location 或 Location 列表或 null"]

  VC2 --> M2 --> AD2 --> TR --> CTX
  CTX -- "skip" --> END2
  CTX -- "代码位" --> KBE
  KBE -- "命中" --> STUB --> END2
  KBE -- "否" --> CB
  CB -- "kbe from-import" --> CB1 --> END2
  CB -- "显式 import 基类" --> CB2 --> END2
  CB -- "实体基类" --> CB3 --> END2
  CB -- "否" --> REV --> L0
  L0 -- "段命中候选" --> L1
  L0 -- "落空" --> END2
  L1 --> TY
  TY --> MRO
  MRO -- "①② 任一命中" --> END2
  MRO -- "①② 落空" --> PASS2 --> END2
  AD2 -.->|对拍| SHD

  WAITB("等待点 B:waitForDefinitionScan 共享 1s 预算(首扫兜底最后一跳)<br/>languageProviders/pythonDefinition.ts:1018,属性探针增量索引未命中才等;命中直返不经过这里")
  WAITC("等待点 C:ensureCompositionRoots joinWait<br/>组合根未就绪时等待构建(backend/pythonClassIndex.ts:640,打点 backend/pythonCompositionRoots.ts:224)")
  WAITD("等待点 D:pass2 await ensureScanned<br/>①② 均落空才等全量收敛——PR5 主路径首查不等这里")
  L1 -.->|等待| WAITB
  MRO -.->|等待| WAITC
  PASS2 -.->|等待| WAITD
  SCAN -.->|后台| MRO

  classDef waitPoint fill:#fff3cd,stroke:#d97706,stroke-dasharray:5 4;
  class WAITB,WAITC,WAITD waitPoint;
```

### 7.3 Completion(Python self./kbe./Math 语境)

```mermaid
flowchart TD
  VC3["VS Code: provideCompletionItems(document, position)"]
  M3["activate/languageServices.ts:177 打点 startLanguageServiceOperation('completion')<br/>(python 补全语境另有 :1128 一路)"]
  CP["PythonCompletionProvider.provideCompletionItems<br/>languageProviders/completion.ts:1266"]
  KBEC{"kbe./KBEngine./Math. 模块语境?<br/>(已引入/已用别名)"}
  FILTER["模块目录前缀过滤<br/>(Math 共享向量 / engineApiMetadata 目录)"]
  SELFC{"self. 语境?<br/>getPythonSelfCompletionContext :361"}
  MAP["EntityMappingManager.getMappingForPythonFile :1742<br/>(PR4 semanticIndex 兼容查询层,纯内存快照)"]
  NOMAP["mapping 未命中 → return null<br/>(让位 Pylance 等通用补全)"]
  PROPS["mapping.properties 平铺/嵌套属性枚举<br/>+ 引擎 API 面合并"]
  END3["operation.end(ok|miss) → CompletionItem 列表或 null"]

  VC3 --> M3 --> CP --> KBEC
  KBEC -- "是" --> FILTER --> END3
  KBEC -- "否" --> SELFC
  SELFC -- "否" --> END3
  SELFC -- "是" --> MAP
  MAP -- "无映射" --> NOMAP --> END3
  MAP -- "命中" --> PROPS --> END3

  WAITE("等待点 E:补全链无显式预算闸;<br/>getMappingForPythonFile 为纯内存查询<br/>(首扫在途时可能返回部分映射,不阻塞)")
  MAP -.->|查询| WAITE

  classDef waitPoint fill:#fff3cd,stroke:#d97706,stroke-dasharray:5 4;
  class WAITE waitPoint;
```

### 7.4 Diagnostics(.def / entities.xml,PR6 版本化调度)

```mermaid
flowchart TD
  CHG["VS Code: onDidChangeTextDocument"]
  WATCH["extension.ts:606 文档事件适配<br/>(onSave/onOpen 同通道)"]
  RQ["DiagnosticScheduler.requestQueued<br/>backend/diagnosticScheduler.ts:264"]
  CO["同 URI 只留最新版本任务<br/>旧版本记 coalescedStale 永不执行"]
  FL["flushQueued(单轮 25ms 时间片,IDE-DIA-006)<br/>extension.ts:724 → backend/diagnosticScheduler.ts:301"]
  VG{"版本令牌守卫:<br/>任务版本 == 文档当前版本?"}
  DROP["staleDropped 丢弃,不发布"]
  GEN{"同版本+同诊断输入代<br/>已发布?(A6-2 零重算)"}
  SKIP["skippedCurrentVersion 跳过"]
  CALC["computeAndPublish<br/>def 侧打点 activate/diagnostics.ts:272 / entities 侧 :285"]
  VD["validateDocument(languageProviders/validation.ts:20)<br/>parseDefAst 一次结果共用标量+结构校验(languageProviders/validation.ts:20,批92)"]
  VEX["validateEntitiesXmlDocument(languageProviders/validation.ts:359)<br/>documentStore 'entities-analysis' 命名空间缓存(languageProviders/validation.ts:372,A6-3)"]
  SHDD["kode2 shadow 对拍+语料镜像腿<br/>shadowObserveDefDocument(languageProviders/validation.ts:44,fire-and-forget)"]
  DS["文档解析(document-parse 打点)<br/>documentStore 同版本只解析一次(PR2)"]
  PUB["diagnostics.set(uri, items) 发布"]
  CFG2["配置切换 setEnabled/invalidateAll<br/>(backend/diagnosticScheduler.ts:207 / :227)generation+1 → 已发布文档全部重算(A6-4)"]

  CHG --> WATCH --> RQ --> CO --> FL --> VG
  VG -- "版本已前进" --> DROP
  VG -- "当前版本" --> GEN
  GEN -- "已发布" --> SKIP
  GEN -- "需重算" --> CALC
  CALC --> VD
  CALC --> VEX
  VD --> DS
  VEX --> DS
  DS --> PUB
  VD -.->|对拍| SHDD
  CFG2 -.->|失效| GEN

  WAITF("等待点 F:排队合并是唯一缓冲——<br/>编辑风暴中同 URI 后一版本顶掉前一版本,<br/>无固定延时;计算本身同步(毫秒级,见 S4)")
  CO -.->|排队| WAITF

  classDef waitPoint fill:#fff3cd,stroke:#d97706,stroke-dasharray:5 4;
  class WAITF waitPoint;
```
