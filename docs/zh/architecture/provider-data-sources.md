# Provider 数据源与副作用清单

- 基线:1813-10-29,ARC-001..005 收敛后(`499d34a`;PDBG-004 增 RemoteServerTreeProvider 并对账全部构造位行号)。性质:描述**当前代码事实**,不是设想稿;与 docs/architecture/semantic-index.md(数据面与调度面)互补,本页回答「每个 provider 查哪些数据、允许造成哪些副作用、还有哪些迁移没做完」。
- 锁定:tests/providerDataSourceDoc.test.ts 逐项对账——extension.ts 实际构造的每个 Provider 类必须在本页出现;watcher 分布清单与 `createFileSystemWatcher` 实际计数逐文件相等;未完成迁移标注在位。代码挪窝必须同笔改本页。

## 1. 副作用边界

读路径总则(ARC-005 定,源级锁 tests/typeStorageWatcherOwnership.test.ts):

- **全仓服务归装配层**:watcher、worker、缓存由 extension.ts 唯一构造、`context.subscriptions` 统一释放、`deactivate()` 收 worker 与快照;provider 不私建第二套全仓服务(`createFileSystemWatcher` 在 languageProviders.ts 为零)。
- provider 允许的副作用只有六类白名单:
  1. **缓存回填**:同版本/mtime 指纹命中失败时填充只读缓存;
  2. **后台补全入队**:首查不等全量,缺口经 `IndexScheduler` 入队后台补(不阻塞请求);
  3. **镜上报**:shadow 对拍/观测腿为 fire-and-forget,不改返回值(确定性面见 docs/perf/2026-baseline.md §7);
  4. **事件发布**:自身 emitter(如 `fireConfigurationChanged`)通知装配线刷新镜;
  5. **UI 面板**:webview/树视图创建与刷新(仅 CallChainController 与 §2b 树 provider);
  6. **编辑提案**:Rename/CodeAction 返回 WorkspaceEdit(宿主/用户执行,provider 不落盘)。
- 禁止:请求路径同步全仓 IO;provider 内建 watcher/worker/第二套索引;读配置/文件作为格式化输入(纯格式化住 hoverMarkdown)。

## 2. Provider 清单

### 2a. 语言 provider(vscode.languages.register\*,34 注册 / 32 类)

注册位为 extension.ts 行号:

| Provider | 类定义 | 注册位 | 数据源 | 允许副作用 |
|---|---|---|---|---|
| KBEngineCompletionProvider | languageProviders/completion.ts:306 | :391 | EntityMappingManager 快照(def 标签/属性语境)+ documentStore 行快照 + GlobalDataDictIndex 键族(KSEM-DATA-02 共享数据键位补全,带写点来源) | 缓存回填 |
| KBEngineSignatureHelpProvider | languageProviders.ts:1264 | :835 | EntityMappingManager(def 方法签名) | 纯读 |
| KBEngineHoverProvider | languageProviders.ts:697 | :872 | EntityMappingManager + documentStore 行快照 + hoverMarkdown 纯格式化 | shadowCompareDefinition 镜上报 |
| ServerConfigHoverProvider | serverConfigHover.ts:366 | activate/languageServices.ts:233 | buildConfigTreePair resolve 缓存树 + CFG-06 来源证据面(backend/configSourceFace)+ CFG-10 修改影响面(backend/configImpact,按被悬停文档实文本计算,未保存修改也刷新) | 纯读(只出示数,绝不写用户配置) |
| StartupScriptHoverProvider | kbengineStartupScript.ts:409 | :916 | 行级纯文本 token 扫描(CLI `--参数` + `$VAR`/`VAR=` 环境变量,KBEXP-1) | 纯读 |
| KBEngineDefinitionProvider | languageProviders.ts:1357 | :930 | EntityMappingManager → SemanticIndex 快照(无全仓等待) | 纯读 |
| PythonDefinitionProvider | languageProviders.ts:3861 | :992 | EntityMappingManager + PythonClassIndex(classes/bases/methods/mro/compositionRoots 五轴) | ensureScanned 后台补全入队 + shadowObserveDefDocument 镜观测 |
| PythonCompletionProvider | languageProviders.ts:5787 | :1286 | EntityMappingManager + engineApiCatalog(:301 异步构建) | 纯读 |
| StartupScriptCompletionProvider | kbengineStartupScript.ts:430 | :921 | 行级纯文本 token 扫描(`--` 补 CLI 参数、`KBE_` 补环境变量,KBEXP-1) | 纯读 |
| ConfigCompletionProvider | configCompletionProvider.ts:75 | activate/languageServices.ts:255(KSEM-CFG-04) | buildConfigTreePair resolve 缓存树(分析缓存按 defaultsTree 身份键 WeakMap)+ CFG-02 契约提取 + CFG-03 字段身份扫描;上下文解析与键/值建议在纯核 backend/configCompletion | 纯读(开关 kbengine.configCompletion.enabled;null defaultsTree → 无建议) |
| ConfigSchemaHoverProvider | configSchemaHover.ts:11 | activate/diagnostics.ts:781(KODE-CFG-016) | 同激活器配置数据扫描自有的 schema 缓存(collectConfigSchema 直读配置绑定/类;随全工作区重扫 800 ms 防抖刷新);provider 自身零 IO/watcher | 纯读(闸 `kbengine.configData.enabled` + KBEngine 工作区探针;非 KBEngine 工作区缓存空) |
| EngineSpiCodeLensProvider | engineSpiCodeLens.ts:255 | activate/languageServices.ts:544(KODE-CFG-015) | configDerive 派生 entryScripts 只读缓存(脚本根;派生未就绪回落路径启发式)+ 文件路径组件角色判定 + 文档文本模块级 def 扫描(pythonSourceMask 掩码;KODE-CFG-012 36 方法表) | fireConfigurationChanged 事件(开关 `kbengine.codeLens.engineSpi`;镜点击仅弹信息,无跳转) |
| ConfigDefinitionProvider | configDefinitionProvider.ts:28 | activate/languageServices.ts:266(KSEM-CFG-06) | buildConfigTreePair defaults 树 + defaults 原文(声明行=CFG-05 行号表)+ buildFinalServerConfig 渲染文(生效值行);纯核 backend/configSourceFace 路径解析 | 纯读(路径解析不出 → 无跳转目标) |
| RpcCodeLensProvider | languageProviders.ts:4651 | :1089 | EntityMappingManager(RPC 镜链) | 纯读 |
| CallChainController | defCallChainProvider.ts:49 | :1096 | EntityMappingManager | webview 面板创建/更新(UI 副作用) |
| PropertyCodeLensProvider | languageProviders.ts:4819 | :1114 | EntityMappingManager(types.xml 属性回指) | fireConfigurationChanged 事件 |
| MroChainCodeLensProvider | languageProviders/codeLens.ts:419 | :553(MRO-CHAIN) | PythonClassIndex `resolveMroMethodChains`(所在类/组合根/反向后代各视角的 C3 `mroClasses` 链;纯核 backend/mroChainLens 出标题与选项形状) | fireConfigurationChanged 事件(开关 `kbengine.codeLens.mroChain`;reveal 命令仅经 kbengine.source.reveal 跳转) |
| EntityCreateCodeLensProvider | languageProviders/codeLens.ts:567 | :643(CREATE-SITE-001) | 文档文本内词法遮罩后的 `KBEngine.createEntity` 族 `entityType` 字符串字面量发现(backend/entityCreateCallSites `findEntityCreateCallSites`)+按不同 entityType 记忆化的解析 `resolveEntityCreateTargets`(全部注册落点:.def 声明与实体脚本 `class <name>(...)` 行并列,每个落点各出一条 lens、def 在前;批160) | fireConfigurationChanged 事件(开关 `kbengine.codeLens.entityCreate`;已注册支经 kbengine.source.reveal 跳转,未注册支携带 kbengine.python.showEntityCreateMiss) |
| ProcessBreadcrumbPythonSymbolProvider | languageProviders/processOwnership.ts:19 | :513 | `scripts/<role>` 目录角色判定(纯核 backend/processOwnershipLens `buildPythonProcessBreadcrumb`,同名文件存在性由注入的 fs.existsSync 判) | 纯读(角色布局外返回 null;文件顶部 CodeLens 面已移除 PROC-BREADCRUMB-001) |
| ProcessOwnershipSwitchCodeLensProvider | languageProviders/processOwnership.ts:69 | :597 | 首行对端切换按钮(PROC-BREADCRUMB-002,2026-11-25):复用纯核 `buildPythonProcessBreadcrumb`,执行已注册的 `kbengine.processOwnership.openCell`/`openBase` 命令 | 纯读(对端不存在不出按钮不猜;配置不敏感无 emitter) |
| KBEngineDocumentSymbolProvider(进程根) | languageProviders/references.ts:346 | :767 | def AST 方法段经纯核 `buildDefProcessBreadcrumb`(对端 `scripts/<role>/<实体>.py` 存在性由 fs.existsSync 判) | 纯读(方法段在场时合成根领头符号树) |
| FileModifiedTimeCodeLensProvider | languageProviders/fileModifiedLens.ts:15 | :526 (SRC-001 L2) | 盘上 mtime 经注入 stat(`vscode.workspace.fs.stat` 默认实现),时间戳格式走纯核 backend/fileModifiedLens | fireConfigurationChanged 事件 + workspace 保存事件(mtime 只在落盘时变) |
| EventCodeLensProvider | eventApi.ts:95 | :1128 | EventCallIndex 小接口(`allEventCalls`,ARC-002;注入 sharedWorkspaceIndex) | 预启动延迟 8s 后共享索引全仓 py 扫描入队(唯一扫描入口) |
| TypesXmlCodeLensProvider | languageProviders/codeLens.ts:360 | activate/languageServices.ts:514 (SRC-001 L2) | databaseSchema 类型存储使用索引(`onTypeStorageUsageIndexPublished` 订阅;构造零依赖) | fireConfigurationChanged 事件;watcher 归装配线(ARC-005) |
| UserTypeSerializationCodeLensProvider | languageProviders/codeLens.ts:363 | activate/languageServices.ts:734 | types.xml 自定义类型中 implementedBy 指向本 Python 模块者(getCustomTypeInfos)+ 纯核心 backend/realFaceExtraction `extractUserTypeSerializationLensSpecs`(开关 `kbengine.codeLens.userTypeSerialization`) | fireConfigurationChanged 事件(点击执行 kbengine.userTypeSerialization.show) |
| GeneratedSourceCodeLensProvider(python 桩) | generatedSourceLenses.ts:11 | activate/languageServices.ts:538(SRC-001 L2) | 构造期快照 buildPythonTypeStubPlan(getCustomTypeInfos) | 纯读 |
| GeneratedSourceCodeLensProvider(entity 桩) | generatedSourceLenses.ts:11 | activate/generators.ts:90(SRC-001 L7) | 构造期快照 buildEntityTypeStubPlan(getAllMappings + getCustomTypeInfos) | 纯读 |
| PythonTypeInlayHintsProvider | typeInlayHints.ts:33 | :1197 | EntityMappingManager | 纯读 |
| KBEngineBuiltinTypeInlayHintsProvider | languageProviders.ts:649 | :1207 | EntityMappingManager | 纯读 |
| GeneratedStubTypeInlayHintsProvider | languageProviders/inlay.ts:83 | activate/languageServices.ts:896 | 托管生成桩(`readGeneratedStub`) + 源码/桩注解差分 + 返回注解的 `queryPyreflyTypeFact`(`kbengine.infer.enabled` 闸;由 `onDidGenerateInferredStubs` 触发刷新) | 纯读 |
| DefParamInlayHintsProvider | defParamInlayHints.ts:226 | :1217 | EntityMappingManager | 纯读 |
| DefPropsInlayHintsProvider | defPropsInlayHints.ts:126 | :1432 | EntityMappingManager(`listPropertyDefinitionsForFile` 锚点所属实体的根级属性清单) | 纯读 |
| LocalizedTextInlayHintsProvider | languageProviders/localizedTextInlay.ts:98 | activate/languageServices.ts:915 | 当前 Python 文档可见区间的 AST 引用 + 注入的 `LocalizedTextReferenceResolver`(解析绑定的国际化常量) | 只读提示;不查询 Pyrefly、不修改源码 |
| LocalizedTextHoverProvider | languageProviders/localizedTextHover.ts | activate/languageServices.ts:926 | 当前 Python 悬停词元 + 注入的 `LocalizedTextHoverResolver`(解析绑定的国际化常量) | 只读悬停;不修改源码 |
| LocalizedTextDefinitionProvider | languageProviders/localizedTextDefinition.ts:25 | activate/languageServices.ts:931 | 当前 Python 符号 + 注入的 `LocalizedTextDefinitionResolver`(解析绑定的国际化常量) | 只读导航到可解析的常量定义 |
| SemanticTokensProvider | semanticTokensProvider.ts:35 | activate/languageServices.ts:644(RUST-144 批 4) | 无(纯文本决策核 backend/semanticTokens.ts,与 Rust golden 对拍同源;按文档版本缓存;kbengine.semanticTokens.enabled 闸,默认关待 RUST-148 冲突矩阵裁定) | 纯读 |
| KBEnginePropertyShadowInlayHintsProvider | languageProviders/inlay.ts:122 | :600 | EntityMappingManager(`resolvePropertyDefinitionInfo` 复制属性与 cellData 键提示的域位/类型面;`kbengine.inlayHints.propertyShadow` × `kbengine.propertyDirectionDiagnostics` 双控) | 纯读 |
| KBEngineProxyInternalAttrHintsProvider | languageProviders/inlay.ts:225 | :609 | 项目桩副本 Proxy.pyi(声明行现场扫描;`kbengine.python.proxyInternalAttrHints` 单闸;仅 demo 资产脚本域) | 纯读 |
| KBEngineCallHierarchyProvider | languageProviders.ts:5013 | :1223 | EntityMappingManager(def/python 双选区调用层级) | 纯读 |
| KBEngineReferencesProvider | languageProviders.ts:5117 | :1235 | EntityMappingManager + defReferenceGraph 引用图 | 纯读 |
| KBEngineDocumentSymbolProvider | languageProviders.ts:5231 | :1256 | 当前文档 def 结构(构造零依赖) | 纯读 |
| KBEngineWorkspaceSymbolProvider | languageProviders.ts:5295 | :1263 | EntityMappingManager(全仓符号检索) | 纯读 |
| KBEngineImplementationProvider | languageProviders.ts:5327 | :1269 | EntityMappingManager(def 接口方法实现定位) | 纯读 |
| KBEngineRenameProvider | languageProviders.ts:5618 | :1277 | EntityMappingManager(def 符号改名) | 编辑提案(WorkspaceEdit) |
| KBEngineTypeCodeActionProvider | languageProviders.ts:5375 | :1761 | 当前文档 def 结构(构造零依赖) | 编辑提案(WorkspaceEdit) |
| KBEngineMethodImplementationCodeActionProvider | languageProviders.ts:5470 | :1768 | EntityMappingManager(接口方法补实现) | 编辑提案(WorkspaceEdit) |
| KBEngineDefPythonParityCodeActionProvider | languageProviders.ts:6058 | :1776 | 诊断面(context.diagnostics,code=def-method-missing-in-python)+双向定位面(目标 Python 文件/类)+当前文档 def 结构(签名类型映射) | 编辑提案(WorkspaceEdit,类尾插方法骨架) |
| KBEngineReceiverNoneGuardCodeActionProvider | languageProviders.ts:5594 | :1784 | 诊断面(context.diagnostics,code=kbengine.receiverNone)+当前文档文本 | 编辑提案(WorkspaceEdit,包裹式首选+早退式) |
| HotReloadFileStateCodeLensProvider | hotReloadFileStateLens.ts:43 | :4456 | HotReloadFileStateMachine 派生视图(台账事实源,IDE-HOT-100) | 纯读;状态点点击命令 kbengine.hotReload.showFileState |
| KBEngineDefFormatProvider | languageProviders/defFormatProvider.ts:23 | activate/utilityCommands.ts:1162/:1166 (KODE-SYN-006,整文档 + 选区两面) | 仅当前文档文本,经 `$/kode/def/format`(crates/kode-parser/src/def_format.rs 精确 span 核、crates/kode-server/src/def_format.rs);UTF-8 字节位 ↔ UTF-16 码元位换算在 backend/defFormat.ts | 编辑提议(TextEdit 集);已格式化、Rust 不可用、应答畸形或 XML 残缺(安全退回)时零编辑 |

命令查询面(非 register\*Provider,同口径记录):符号引用面板 `kbengine.symbolReferences.show` 走 defReferenceGraph 自定义引用图(与 LSP references provider 并存);实体依赖图 `kbengine.dependency.show` 走 dependencyGraph.ts + webview。数据源同为 EntityMappingManager 快照,副作用限于 webview。LSP references provider 还服务 Python receiver RPC 调用位(IDE-REF-003):光标落在 `self.<cell|base|client>.X(` 的方法名段上时,返回对应段的 def 声明与 owner 注册面内本段全部可证明调用点(与 def 面同一双闸:非调用形态不收、跨段/跨实体同名不串账)。`kbengine.findReferencesRW` 的键族面读 GlobalDataDictIndex / spaceData / cellData 既有站点的 kind(复用既有解析链,不造第二套),普通符号面把公开的 `vscode.executeReferenceProvider` 位置与逐文件 `vscode.executeDocumentHighlightProvider` 的 range 对齐;副作用限于常驻的 `kbengine.rwReferences` 树(一次性 QuickPick 形态仍经 `kbengine.findReferencesRW.quickPick` 可达)与 `showTextDocument` 跳转(不改文件、不重注册 provider)。扫描结果按 文档 + 版本 + 光标 缓存;点选树行从不重新扫描。

### 2b. 虚拟文档 provider(registerTextDocumentContentProvider,只读内容面)

| Provider | 类定义 | 注册位 | 数据源 |
|---|---|---|---|
| kbe 模块符号桩(匿名×2) | extension.ts 内联(:442、:488) | :342/:373 | buildKbeStubDocument + engineApiCatalog 元数据 |
| KBEngineDatabaseSchemaProvider | databaseSchemaPresentation.ts(ARC-004 装配面) | :358 | databaseSchema 快照/渲染(委托) |
| KBEngineDatabaseSimulationProvider | databaseSimulator.ts:364 | :364 | databaseSimulator 行模拟(schema 快照之上) |
| FinalConfigContentProvider | serverConfigMerge.ts:2768 | :2716 | kbengine.xml 合成树渲染 |
| GitHistoryVersionContentProvider | gitHistoryDiff.ts:145 | :4143 | kode-git-version 虚拟文档:按 repo/commit/path 三键取版本内容(IDE-GIT-006,有界只读 git show;缺失路径空串/读取失败抛错) |

### 2c. 树/任务 provider(UI 装配面)

构造位迁移史:SRC-001 L4 起,server/telnet/玩家数据/远程服务器/调试目标五个树视图的构造位自 extension.ts 迁 `src/activate/serverControls.ts`;SRC-001 L5 起,实体浏览器/快捷动作/最终配置/文件历史/范围历史五个树视图的构造位自 extension.ts 迁 `src/activate/views.ts`(纯移动;下表迁移行已更新为新构造位,其余行保留基线时点 extension.ts 行号)。

| Provider | 类定义 | 构造位 | 数据源 | 允许副作用 |
|---|---|---|---|---|
| EntityExplorerProvider | explorerProviders.ts:1391 | activate/views.ts(SRC-001 L5) | entities.xml 清单扫描 | 树刷新事件 |
| ServerControlProvider | explorerProviders.ts:1790 | activate/serverControls.ts(SRC-001 L4) | serverManager 状态 | 树刷新 + 用户触发启停命令 |
| TelnetTreeProvider | telnetTree.ts:1798 | activate/serverControls.ts(SRC-001 L4) | telnetService 状态 | 树刷新事件 |
| RemoteServerTreeProvider | remoteServerTree.ts:1813 | activate/serverControls.ts(SRC-001 L4) | ~/.ssh/config 快照 + workspaceState 手动项/选中态(IDE-PDBG-004) | 树刷新事件 |
| PlayerDataTreeProvider | playerDataPanel.ts:108 | activate/serverControls.ts(SRC-001 L4) | configDerive 派生的只读 MySQL 连接档案(Rust `derive_database`,CLONE-P5)+ databaseDrift 只读查询执行器;首帧幂等触发派生,未就绪如实展示「未找到」 | 树刷新事件(查询/刷新命令触发) |
| ComponentStatusTreeProvider | componentStatusPanel.ts:92 | :4607 | 共享 ConsoleHub 的 machined UDP 发现台账(KB-GC-001;pid/cpu/mem/usedmem/state 随 Args25 发现回包自带)+ 解析后的 cpu/mem 阈值;消失进程保留为红色墓碑行 | 树刷新事件(自动轮询 + 手动 `kbengine.consoleComponentPanel.refresh`),异常态红色 ThemeIcon |
| KbengineBuildTaskProvider | buildTaskProvider.ts:2146 | :2094 | 构建任务定义(静态) | 无(仅提供任务) |
| DebugTargetTreeProvider | debugStatusTree.ts:2063 | :2011 | getDebugStatusRows 轮询 | 树刷新事件 |
| QuickActionTreeProvider | quickActionTree.ts:3092 | activate/views.ts(SRC-001 L5) | 快捷动作清单 | 树刷新 + 用户触发命令 |
| FinalConfigTreeProvider | serverConfigMerge.ts:2808 | activate/views.ts(SRC-001 L5) | kbengine.xml 合成树 | 树刷新事件 |
| GitHistoryTreeProvider | gitHistoryTree.ts:165 | activate/views.ts(SRC-001 L5) | GitCommitLog 分页(IDE-GIT-004,仅用户入口按需查询;空闲零 Git),经共享查询门(IDE-GIT-011:去重/并发上限 2 且范围追踪 1/有界队列/LRU 缓存/视图隐藏-禁用-卸载取消) | 树刷新事件 + 用户触发「加载下一页」 |
| GitRangeHistoryTreeProvider | gitRangeHistoryTree.ts:208 | activate/views.ts(SRC-001 L5) | 选区→HEAD 行段映射(IDE-GIT-008)+ 逐提交修改时间线(IDE-GIT-009,仅用户入口按需查询;空闲零 Git,不挂编辑器切换/选区监听),经共享查询门(IDE-GIT-011,重复选区只留最新) | 树刷新事件(标题随状态) |
| PlayerDataTreeProvider | playerDataPanel.ts:108 | :3471 | Rust derive_database 单一真源的 mysql 连接 profile(`configDerive.getDerivedDatabaseProfile`,零手填/改写)+ databaseDrift 只读执行器(连接测试 `SELECT 1`、按 dbid 只读 SELECT;语句白名单 + READ ONLY 会话双保险,CLONE-P5 骨架) | 树刷新事件;只读查询输出到「KBEngine 玩家数据(只读)」通道,零写入;密码永不出值(掩码标记) |

### 2d. 文件树角标 provider(vscode.window.registerFileDecorationProvider,IDE-HOT-100)

| Provider | 类定义 | 注册位 | 数据源 | 允许副作用 |
|---|---|---|---|---|
| HotReloadFileDecorationProvider | hotReloadFileDecorations.ts:35 | :4446 | HotReloadFileStateMachine 派生视图按 (rootId,targetId,file) 聚合,取 worst 态着色 | 纯读;refresh() 经 onDidChangeFileDecorations 事件 |
| FolderColorDecorationProvider | folderColorDecorations.ts:40 | activate/folderColors.ts(自 activate/views.ts 接线,FOLDER-COLOR-001) | folderColorRules 纯核:首条命中赢的规则表(配置 `kbengine.folderColors.rules`,`{assetsRoot}` 取活动 profile)→ 单字母角标+ThemeColor;双条件门(开关+KBEngine 主题族)关=零输出;目录永不装饰(无文件夹底色 API) | 纯读(workspace.fs.stat 判目录);配置/主题变更经 onDidChangeFileDecorations 事件 refresh() |
| ExplorerRootDecorationProvider | explorerRootDecorations.ts:85 | activate/explorerRoots.ts(自 activate/views.ts 接线) | 活动 profile 双根(profile 字段优先,空轴回退 `kbengine.engineRoot`/`kbengine.assetsRoot` 设置)→ 根目录本身挂角标 K 蓝/A 橙/KA 蓝;根不在盘上不标;无开关门(事实标记,非装饰偏好) | 纯读(fs.statSync 判在盘);profile 切换与两根设置变更经 onDidChangeFileDecorations 事件 refresh() |

## 3. 诊断面

无 `registerDiagnosticProvider`;诊断经 DiagnosticScheduler(`getDiagnosticScheduler()` 单例,extension.ts:575;版本令牌 + 分层记账 + 同 URI 新版本胜出):

- 数据源:`validateDocument`(languageProviders.ts:1425)——defParser 一次解析结果共用标量 + 结构校验(`parseDefAst`,:1440),入口为 documentStore 同版本快照;`validateEntitiesXmlDocument`(:1458)——documentStore `entities-analysis` 命名空间缓存(:1471)。
- 副作用:DiagnosticCollection 发布(诊断面合法出口)。
- 通道:`onDidChangeTextDocument`(extension.ts:1835)→ `flushQueued()`(:1909,单轮 25ms 时间片,IDE-DIA-006)→ diagnosticScheduler.ts 调度。
- Python receiver-none 诊断:独立调度 `scheduleReceiverNoneDiagnostics`(extension.ts:660,异步分片 computeReceiverNoneFindingsAsync);诊断带稳定 code(`kbengine.receiverNone`/`kbengine.sectionMismatch`,extension.ts:730 发布处),`KBEngineReceiverNoneGuardCodeActionProvider` 按 code 对账出守卫 QuickFix。

## 4. 共享服务与生命周期所有者

| 服务 | 唯一构造位 | 释放通道 |
|---|---|---|
| IndexScheduler | extension.ts:634 | context.subscriptions |
| EntityMappingManager | extension.ts:652 | context.subscriptions(manager 内 watcher 见 §5) |
| DiagnosticScheduler | extension.ts:575(getDiagnosticScheduler 单例) | 进程生命周期 |
| PythonClassIndex | extension.ts:953 | context.subscriptions |
| WorkspaceIndex | extension.ts:1126(全仓唯一,源级锁) | context.subscriptions |
| TypesXmlCodeLensProvider 实例 | extension.ts:1168 | context.subscriptions(注册面 + impl 实例,ARC-005) |
| typesXml 落库索引 watcher 装配线 | typeStorageIndexWatchers.ts(extension.ts:1175 接线) | context.subscriptions(返回的 Disposable) |
| Python parser worker / 快照缓存 | 装配层 | deactivate():disposePythonParserWorker() + releaseAllDocumentSnapshots() |

## 5. watcher 分布

watcher 分布(基线 499d34a,按**源码调用位**计,测试逐文件对账;GLOBDATA-001 起 globalDataIndex 增 1 处;AUD-035 起 workspaceIndex 增 1 处=workspace py glob+外部根 RelativePattern;KODE-CFG-017 起 inferPipeline 增 1 处=infer 管道 py watcher;配置契约检查诊断起 extension.ts 增 1 处=.kbengine/debug.json/.gitignore/.vscode/settings.json/CLAUDE.md/README 契约文件 watcher;SRC-001 L2 起 extension.ts 拨 1 处=python 类索引 watcher 迁 activate/languageServices.ts,SRC-001 L3 再拨 1 处=配置契约 watcher 迁 activate/diagnostics.ts,SRC-001 L5 再拨 1 处=最终配置 kbengine*.xml watcher 迁 activate/views.ts,SRC-001 L7 拨走最后一处=托管目录 watcher 迁 activate/generators.ts,测试按文件名记账故清单记 src/languageServices.ts、src/views.ts 与 src/generators.ts;PA-007 第二增量起 protocolSchemaSync.ts 增 1 处=协议定义文件 watcher 组(4 个 glob 走同一循环调用位);HR-PR-05 起 hotReload.ts 增 1 处=磁盘侧 vscode.createFileSystemWatcher 真适配落 activate/hotReload.ts,测试按文件名记账折入 src/hotReload.ts;KSEM-CFG-05 起 configValueDiagnosticsWiring.ts 增 1 处=kbengine.xml 值诊断 watcher;KODE-COREDISCOVER-001 起 kodeCoreGateWiring.ts 增 1 处=`<extensionRoot>/bin` 重发现 watcher): src/languageServices.ts=1 src/diagnostics.ts=3 src/typeStorageIndexWatchers.ts=1 src/entityMapping.ts=3 src/hotReload.ts=2 src/pythonTypeStubs.ts=2 src/debugConfig.ts=1 src/workspaceIndex.ts=2 src/globalDataIndex.ts=1 src/inferPipeline.ts=2 src/kodeCoreGateWiring.ts=1 src/views.ts=1 src/generators.ts=1 src/protocolSchemaSync.ts=1 src/configValueDiagnosticsWiring.ts=1;2026-11-24 触发器分工起 diagnostics.ts 增 1 处=configData 全扫的外部增删改 py watcher(;IDX-REL-004 起 pythonTypeStubs.ts 增 1 处=inline FIXED_DICT 的 .def watcher。ARCH-R2 在 inferPipeline.ts 增加生成桩 .pyi 监听，合计 23 处调用位。

- 装配层自持:extension.ts ×1、typeStorageIndexWatchers.ts ×1 调用位(循环建 def/types.xml/entities.xml 3 枚 watcher,ARC-005)——配置契约 watcher 已迁 diagnostics.ts(SRC-001 L3)、最终配置 kbengine*.xml watcher 已迁 views.ts(SRC-001 L5)。
- 模块自持(见 §6 标注):entityMapping ×3、hotReload ×1(显式 dispose/重建)、pythonTypeStubs ×2、debugConfig ×1。
- workspaceIndex ×1(py glob)住类内,但 WorkspaceIndex 全仓唯一构造位在装配层,Disposable 随 context.subscriptions 释放——生命周期口径已符合 ARC-005,不算未完成。

## 6. 未完成迁移

以下各项为**当前明确未完成**的迁移,不写成已完成:

- 【未完成迁移】languageProviders.ts 单体:5,874 行,18 个 export class 同居一文件。ARC-001..005 已切走常量(sourceRevealCommand)、纯类型(eventIndexTypes)、hover 格式化(hoverMarkdown)、schema 适配层(databaseSchemaCore/Presentation)、watcher 装配线(typeStorageIndexWatchers),但按 provider 拆文件未做——是 RST 泳道(Rust 化逐模块替换)前的最大单件风险,见 docs/architecture/current-state.md AUDIT-002。
- 【未完成迁移】签名帮助与补全文案:KBEngineSignatureHelpProvider(languageProviders.ts:1258)的 SignatureInformation 字符串与补全 documentation 文案仍住 languageProviders.ts;ARC-003 只抽离了 hover 五个 render 位到 hoverMarkdown.ts,这两面同词句不同特性未抽。
- 【未完成迁移】entityMapping 双读:types.xml/alias.xml 在 entityMapping.ts 走直读 readFileSync 路径,与 documentStore 快照两条路对同一文件各读一次,结构性重复仍在(current-state.md AUDIT-004 列 CSV 风险列,VFS 迁移时应合并)。
- 【未完成迁移】模块自持 watcher:entityMapping.ts ×3、hotReload.ts ×1、pythonTypeStubs.ts ×2、debugConfig.ts ×1 共七处调用位住非装配层模块。ARC-005 只收了 provider 面(TypesXmlCodeLensProvider);manager/功能模块面是否归装配线未决,待 RST 泳道逐项评审(归线收益 vs 模块内聚)。
