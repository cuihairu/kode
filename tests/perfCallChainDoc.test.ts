import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

// A1-7「主要调用链图(Mermaid)」文档锁:docs/perf/2026-baseline.md §7 的四条
// 调用链(hover / definition / completion / diagnostics)是"真实路径取证"文档,
// 不是示意图——图上一处 file:line 一旦漂移,文档就在骗读者。此锁分两面:
// ① 结构面:四个 mermaid 块必须是 flowchart TD、节点标签引号配平、边只用
//   `-->` / `-.->`、等待点统一走 classDef waitPoint 虚线框且都进了 class 列表;
// ② 取证面:块内每个 `file.ts:NNN` 出处都要能解析到真实文件且行号不越界,
//   并逐个核对关键锚点行首仍是所引符号/注释(代码迁移即红,防文档悄悄过期)。
// 未覆盖项如实标注:完整 mermaid 语法解析另走脚本(mermaid dist 声明的
// dompurify 是幻影依赖,Node 侧要 resolve hook 兜底,不适合塞进测试门禁)。

const root = join(__dirname, '..');
const reportPath = join(root, 'docs', 'perf', '2026-baseline.md');
const report = readFileSync(reportPath, 'utf8');

// 2026-12-14 (341531cf bilingual hook batch): completion.ts grew +14 above
// (the hook completion copy import + two wiring blocks) -> section 7.3 CP
// re-probed 1244->1258, locks with ANCHORS below. Same batch widened the fence
// regex `\n` to `\r?\n`: with core.autocrlf=true the baseline md checks out
// CRLF on Windows and the exact `\n` read zero mermaid blocks (whole structure
// lane red); CI (Linux, LF checkout) is unaffected.
const mermaidBlocks: string[] = [...report.matchAll(/```mermaid\r?\n([\s\S]*?)```/g)].map(
  match => match[1].trim()
);

const NODE_LINE = /^([A-Za-z][A-Za-z0-9_]*)([[{(])(".+?)([\]})])\s*$/;
const EDGE_OPERATORS = ['-->', '-.->'];
const CITATION = /([A-Za-z][A-Za-z0-9_./-]*\.ts):(\d{1,5})\b/g;

const sourceLines = (relative: string): string[] =>
  readFileSync(join(root, relative), 'utf8').split('\n');

/** §7 四条链的承重锚点:行号 → 该行必须仍含所引符号(迁移即红) */
const ANCHORS: Array<[string, number, string]> = [
  // 2026-12-09 bc146a8a8 + ff04a0f63 re-probe: 1052 / 1051 / 1945 / 2127 / 1195.
  // 2026-11-03:extension.ts 顶部新增三行 import(injectDebugpyListen /
  // runListeningRowFocus / makeProbeOne),§7 四条链的 extension.ts
  // 锚点与 docs/perf/2026-baseline.md 的出处整体 +3
  // 2026-11-03(二):extension.ts 新增 activateInferPipeline import(221)与
  // 装配行(4731,在全部锚点之后),§7 全部 extension.ts 锚点与出处 +1
  // KODE-AUD-001:extension.ts 测试访问器块 +14 行(427 前锚点) +
  // setProcessTopologySchedulerForTests 装配行 +1 行(1597 后锚点再 +1):
  // 549~1298 锚点 +14,1839/1913 锚点 +15
  // 2026-11-04:IDE-HOT-102 extension.ts 顶部新增两行 import(hotReloadChannelConfig
  // /hotReloadTransport),全部 extension.ts 锚点 +2(出处随 baseline 锁步)
  // 2026-11-04(二):KODE-PERF-001 流解析缓存——extension.ts 顶部新增 1 行
  // import(flowVersionKeyForDocument) + 诊断装配块 +6 行(723):723 前锚点
  // +1(566/579→567/580),723 后锚点 +7(821/903/954/1017/1315/1857/1931 各 +7)
  // 2026-11-05:KB-VER-002(31c3417)/KB-VER-004(d88a221) 与 IDE-GIT-001 的
  // 语言服务导入与命令装配行位移——languageProviders.ts 顶部 import +1(全部
  // 锚点 +1)、extension.ts 顶部 import/引擎版本建议装配 +10(全部锚点 +10),
  // §7 出处随 baseline 锁步
  // 2026-11-05(二):IDE-GIT-005 文件历史视图——extension.ts 顶部新增 5 行
  // import(gitHistoryTree 三符号),全部 extension.ts 锚点 +5(出处随 baseline 锁步)
  // 2026-11-05(三):IDE-GIT-006 版本 diff/内容——extension.ts 顶部新增 8 行
  // import(gitHistoryTree type GitHistoryItem + gitHistoryDiff 五符号),全部
  // extension.ts 锚点再 +8(出处随 baseline 锁步)
  // 2026-11-05(四):IDE-GIT-010 范围历史视图——extension.ts 顶部新增 8 行
  // import(gitRangeHistoryTree 四符号 + editorSelectionToRange),全部
  // extension.ts 锚点再 +8(出处随 baseline 锁步)
  // 2026-11-05(五):IDE-GIT-011 历史查询协调门——extension.ts 顶部新增 1 行
  // import(sharedGitQueryGate),全部 extension.ts 锚点 +1(本批已提交);
  // pythonClassIndex.ts 锚点保持 1233/1345(HEAD 口径)——并发会话在途 +9 未提交,
  // 非本批代码;该会话提交其 +9 时须把锚点再移到 1242/1354 并随 baseline 锁步。
  // 2026-11-05(六):积压锚点真位对账——KB-VER/KB-API/IDE-GIT/CFG 系列提交与
  // AUD-016(languageProviders.ts 定义派发后闸)累计位移未锁步,锚点红。逐符号
  // 真位重探:extension.ts 锚点 942/993/1056/860/1354→964/1015/1078/882/1376
  // (+22),599/612→605/618(+6,其后新增 +16),1896/1970→1918/1992(+22);
  // languageProviders.ts 非均匀位移 725/815/1623/1682/1706/1834/4475/4896/
  // 5002/6777→849/939/1778/1837/1861/1989/4713/5121/5227/7007(TYP-ARRAY/
  // NAV-PROP/KB-API 悬停面等多段新增);pythonClassIndex.ts 并发会话审计批次
  // (KR-AUD-26/28)落位 640/1233/1345→657/1264/1376。出处随 baseline 锁步。
  // 2026-11-05(七):KODE-CFG-006 entryScriptFile 断点预填——extension.ts 顶部
  // 新增 1 行 import(prefillEntryScriptBreakpoints),全部 extension.ts 锚点再
  // +1(965/1016/1079/883/1377/606/619/1919/1993,出处随 baseline 锁步)。
  // 2026-11-05(八):热更巷(RT-3/RT-9)——extension.ts 顶部 +1 行 import
  // (createDefStructuralGate),全部 extension.ts 锚点 +1(966/1017/1080/884/
  // 1378/607/620/1920/1994);其后 4718 附近共享 def 闸装配块 +10 与重试闸
  // 依赖块 +12 均在全部锚点之后,不再位移。出处随 baseline 锁步。
  // 2026-11-05(十):并入 main(IDE-GIT 守卫顶部 import)后全部 extension.ts 锚点再 +1;
  // 出处随 baseline 锁步(2026-baseline.md 同步)。
  // 2026-11-05(八):IDE-GIT 范围历史未保存守卫——extension.ts 顶部新增 1 行
  // import(rangeHistoryDirtyGuard),全部 extension.ts 锚点再 +1(出处随 baseline 锁步)。
  // 2026-11-05(九):IDE-LINT-007 只读写入诊断——extension.ts 顶部新增 5 行
  // import(readOnlyWriteDiagnostics 三符号),诊断集合块 +47 行(1669 后锚点),
  // 触发行 open/close/change 各 +1:567 前锚点全部 +5,1921/1995 锚点分别
  // +63/+65(真位重探:1984/2060,出处随 baseline 锁步)。
  // 2026-11-06:IDE-LINT-011 lint 规则注册表——extension.ts 顶部新增 1 行
  // import(renderLintRulesReport),全部 extension.ts 锚点 +1(真位重探
  // 973/1024/1087/891/1385/614/627/1985/2061,命令装配块在全部锚点之后不再
  // 位移;出处随 baseline 锁步)。
  // 2026-11-06(二):IDE-LINT-008 RPC 实参数量诊断——extension.ts 顶部新增
  // 5 行 import(rpcArgCountDiagnostics 三符号),全部锚点 +5;诊断装配块
  // (entityMapping 提升 + rpcArgCountItems +20)在 632 后,其后锚点再 +20:
  // 真位重探 998/1049/1112/916/1410/619/632/2010/2086,出处随 baseline 锁步。
  // 2026-11-06(三):IDE-LINT-009 角色错用诊断——顶部再 +5 行 import
  // (roleMisuseDiagnostics 三符号),全部锚点 +5;独立集合装配块 +54 在
  // 1415 后,其后锚点再 +54;open/close 触发 +2/+3、change 触发 +2 依次
  // 累计,onDidChangeTextDocument 锚点 +64、flushQueued 锚点 +66(flush
  // 触发 +2 在锚点后不累计):真位重探 624/637/921/1003/1054/1117/1415/
  // 2074/2152,出处随 baseline 锁步。
  // 2026-11-06(四):IDE-LINT-010 销毁后访问诊断——顶部再 +5 行 import
  // (postDestroyDiagnostics 三符号),全部锚点再 +5;独立集合装配块 +55
  // 在 1420 后,其后锚点再 +55;open/close 触发 +2/+3、change 触发 +2、
  // flush 触发 +2 依次累计,onDidChangeTextDocument 锚点 +70、flushQueued
  // 锚点 +72(flush 触发在两者之间):真位重探 629/642/926/1008/1059/1122/
  // 1420/2144/2224,出处随 baseline 锁步。
  // 2026-11-06(五):KR-AUD-78 来源镜真实行映射——extension.ts 顶部 +2 行
  // import(buildPythonTypeStubLineMap / buildEntityTypeStubLineMap),1309 处
  // python 来源镜装配块 +6 行,1309 前锚点 +2、其后锚点 +8(5389 处 entity
  // 来源镜装配块 +8 在全部锚点之后不再位移):真位重探 631/644/928/1010/
  // 1061/1124/1428/2152/2232,出处随 baseline 锁步。
  // 2026-11-06(六):KR-AUD-54 拓扑根随触发文档(48bccec)——1894/1913/1998
  // 三处闭包签名各 +1(2016/2028 行内改写无净增,2442 后 KR-AUD-55 块在锚点
  // 后不累计),onDidChangeTextDocument/flushQueued 锚点 +3:真位重探
  // 2155/2235,出处随 baseline 锁步;并发会话在途 extension.ts 未提交编辑
  // 不入本批校准,其提交时须自行再探。
  // 2026-11-06(七+八+九):并发合流——PY-ENV 二期 venv 自动发现(顶部 +13 行
  // import)与 CLONE-P5 玩家数据克隆(顶部 +10 行 import)先后落在 extension.ts
  // 顶部(前段锚点累计 +23);CFG-02 configContract 展开 +6 落在 1532,只推
  // 后段锚点(onDidChangeTextDocument/flushQueued)再 +6,前段锚点不再位移;
  // BG-WARM 后台预热顶部另 +2 行 import(backgroundWarmup / warmupStages)。
  // 逐符号真位重探(相对 origin/main 的 1043/1094/1157/961/1461/664/677/
  // 2330/2410,再叠加 BG-WARM +2):1045/1096/1159/963/1463/666/679/2332/2412,
  // 出处随 baseline 锁步。
  // 2026-11-06(十一):fileChangeMeta(方案 B)——extension.ts 顶部 import 由 1 行
  // 变 3 行(setJumpLogEnabled 保留,新增 createFileChangeMetaResolver /
  // logIndexFileChangeMeta,+2),python 索引订阅处新增解析器装配块 +13 与
  // 第二订阅者 +6(共 +19,落在 1159 与 1463 之间):
  // 1159 前锚点 +2(666/679/963/1045/1096→668/681/965/1047/1098),
  // 1159 本身 +2(→1161),其后锚点 +21(1463/2332/2412→1484/2353/2433),
  // 出处随 baseline 锁步。
  // 2026-11-06(十二):热更监视面批次——顶部再 +1 行 import
  // (createFileChangeRouter)+ activate 内 +2 行(捕获 setupKodeCoreGate 返回的
  // 门,给 §11.3 旁路投递口用),全部 extension.ts 锚点再 +3(真位重探
  // 671/684/968/1050/1101/1164/1487/2356/2436);路由表装配(约 5581)与
  // activate 返回的 registerFileChangeConsumer 都在全部锚点之后不再位移;
  // 出处随 baseline 锁步。
  // 2026-11-06(十三):ruff lint 批次(IDE-RUST-005)——顶部 import +7
  // (child_process execFile 1 行 + ruffLint 导入块 6 行),全部 extension.ts
  // 锚点再 +7(真位重探 678/691/975/1057/1108/1171/1494/2363/2443);ruff 接线
  // 本体(约 6861)在全部锚点之后不再位移;出处随 baseline 锁步。
  // 2026-11-06(十四):机器人控制批次(IDE-BOT-001)——TelnetWebView import 后
  // 新增 botsControl 导入块 5 行,全部 extension.ts 锚点再 +5(真位重探
  // 683/696/980/1062/1113/1176/1499/2368/2448);bots 命令装配(约 4269)在
  // 全部锚点之后不再位移;出处随 baseline 锁步。
  // 2026-11-09(HOT-VER 集成):状态栏版本号批次——extension.ts 顶部 import
  // +3(hotReloadSectionReader / readHotReloadSettings 各 +1,新增
  // hotReloadFileVersion +1),叠在 IDE-PYSPY-001 的 +2 之上:全部 extension.ts
  // 锚点 = PYSPY 批次真位再 +3(版本簿装配块约 5506 起,在全部锚点之后不再
  // 位移)。逐符号真位重探 685/698/982/1064/1115/1178/1501 →
  // 688/701/985/1067/1118/1181/1504,出处随 baseline 锁步。
  // 2026-11-07(DEMO-GAME-006):空工程脚手架批次——projectCreate import 1 行
  // 拆 3 行(createDemoGameProject + demoGameTemplate/demoGameScaffoldPrompt
  // 各 +1),全部 extension.ts 锚点再 +2(真位重探 690/703/987/1069/1120/
  // 1183/1506/2375/2455);命令装配块(约 6388 起)在 flushQueued 之后不再
  // 位移;出处随 baseline 锁步。
  // 2026-11-07(合并 origin/main):KODE-DBG-001(+1)、KODE-I18N-002(+1)与
  // KODE-CFG-009 配置消费通道接线(顶部 import +2 + activate 预取 +3 = +5)均
  // 作用于 extension.ts 顶部——全部 extension.ts 锚点按合并树真位重探
  // 683/696/980/1062/1113/1176/1499,出处随 baseline 锁步。
  // 2026-11-07(批B):C-22 def 属性只读视图 inlay——extension.ts 顶部 import +1
  // (366 行)与装配块 +10(1435 行),366 后锚点 +1、1435 后锚点 +11:真位重探
  // 684/697/981/1063/1114/1177/1510/2379/2459,出处随 baseline 锁步。
  // 2026-11-07(KODE-ARCH-002 数据库域抽装):extension.ts 顶部 import 精简
  // -60 行(数据库域 import 随块迁 databaseWiring.ts)+ 数据库域装配块
  // 2902..3504(603 行)整体迁出换 4 行 wireDatabase 调用:全部 extension.ts
  // 锚点 -60(真位重探 624/637/921/1003/1054/1117/1450/2319/2399);其后无
  // extension.ts 锚点。baseline §7 六处 extension.ts 出处随 baseline 锁步。

  // 2026-11-07(C-23 批):extension.ts 顶部 +1 行 import(trapDiagnosticsWiring,
  // wireTrapLintDiagnostics 装配 +7 在 6990 尾段全部锚点之后)与 hover.ts 顶部
  // +1 行 import(trapsKnowledge)——上列全部锚点 +1、provideHover 锚点 129→130
  // (真位重探 625/638/922/1004/1055/1118/1451/2320/2400),出处随 baseline 锁步。

  // 2026-11-07(main 修复批):ARCH-001 拆分丢失的 C-23 hover 布线回归
  // (attachBehaviorNotesToHoverResult/applyBehaviorNotes 两函数 +51 行插在
  // KBEngineHoverProvider 类前),provideHover 锚点 130→188(真位重探),出处随
  // baseline 锁步。
  // 2026-11-07(KB-GC-001 guiconsole 期一):extension.ts 顶部 +3 行 import
  // (kbengineConsoleHub/consoleLogTail/componentStatusPanel),装配块 +66 落在
  // 4554(全部锚点之后不再位移)——全部 extension.ts 锚点 +3(真位重探
  // 628/641/925/1007/1058/1121/1454/2323/2403),出处随 baseline 锁步。
  // 2026-11-07(二):KB-GC-001 缺什么补什么——视图占位先行(activate 首行装配块
  // +11)与 indexWatcherScope 签名守卫/排除目录出口过滤(watchPythonIndex 块
  // +13)接线:前六锚(+13:628→641/641→654/925→938/1007→1020/1058→1071/
  // 1121→1134,均在 watchPythonIndex 之前),后三锚再 +13(+26 总:1454→1480/
  // 2323→2349/2403→2429,在 watchPythonIndex 之后)。真位重探确认,出处随
  // baseline 锁步。
  // 2026-11-07(SRC-001 L0 基础设施抽装):extension.ts activate 头段 505..620
  // (占位视图/API 目录/虚拟文档 provider/日志开关/core 门/选择器与谓词,116 行)
  // 整体迁 src/activate/infrastructure.ts 换 22 行组合根调用块,叠加顶部 import
  // 精简 14 行:全部 extension.ts 锚点 -111(真位重探 530/543/827/909/960/1023/
  // 1369/2238/2318,均在替换段之后);其后无 extension.ts 锚点。baseline §7 出处
  // 随 baseline 锁步。
  // 2026-11-07(SRC-001 L1 共享核心服务抽装):indexScheduler 段(614..638,
  // 25 行)迁 src/activate/coreServices.ts 换 12 行组合根调用块(-13),dataDict
  // 原装配块(884..889,6 行)随迁(-6),叠加顶部 import 精简 2 行:638..884 间
  // 锚点 -16(completion 827→811)、885 后锚点 -22(真位重探 528/541/811/887/
  // 938/1001/1347/2216/2296);其后无 extension.ts 锚点。baseline §7 出处锁步。
  // 2026-11-07(SRC-001 L2 语言服务抽装):extension.ts 797..1368(补全/签名/
  // 悬停/定义/引用/重命名/CodeLens/inlay/callHierarchy/documentSymbol/
  // workspaceSymbol/implementations 20+ provider 装配+pythonClassIndex/
  // watcher 机制,572 行)迁 src/activate/languageServices.ts 换 29 行调用块
  // (+留守 pythonIndexEditEvents/FlushTimer/pendingCount 三件被事件面写值的
  // let/Map 与顶部 import 精简 45 名):五条打点锚点随区域迁入 languageServices
  // .ts(锚定文件换,真位重探 completion 117/650、hover 193、definition 244/
  // 307),extension.ts 侧 diagnostics 385/398、事件接线 1536/1616;extension.ts
  // 现 5985 行。baseline §7 出处锁步。
  // 2026-11-07(SRC-001 L3):诊断调度抽装——PR1 计时助手×2 迁 src/activate/
  // diagnostics.ts(116/129),didChange 冲刷面留组合根但位移(531/611);
  // 7 独立调度器+配置契约块+测试访问器随迁,extension.ts 现 4980 行。
  // 2026-11-08(SRC-001 L4 服务器/调试抽装):serverManager/telnet/玩家数据/
  // 远程服务器/调试会话与目标/server 控制命令/调试配置与 py-spy 命令/状态栏
  // 1006 行迁 src/activate/serverControls.ts 换 10 行调用块(顶部 import 剪
  // 67 名):两条 extension.ts 锚点因头部 import 精简整体 -58(真位重探
  // 531/611→473/553,均在替换段之前);其后无 extension.ts 锚点。
  // baseline §7 出处锁步。extension.ts 现 3919 行。
  // 2026-11-08(SRC-001 L5 视图层抽装):实体浏览器/HTTP 快捷请求/最终配置/文件
  // 历史与范围历史/快捷动作 486 行迁 src/activate/views.ts 换 6 个原位调用块
  // (顶部 import 剪 45 名):两条 extension.ts 锚点因头部 import 精简再 -43(真位
  // 重探 473/553→430/510,均在替换段之前);其后无 extension.ts 锚点。
  // baseline §7 出处锁步。extension.ts 现 3421 行。
  // 2026-11-08(SRC-001 L6 热重载抽装):热更状态机/台账/版本簿/通道快速切换/
  // 呈现面/临时编辑热更 567 行迁 src/activate/hotReload.ts 换 15 行调用块
  // (顶部 import 剪 24 名):两条 extension.ts 锚点因头部 import 精简再 -23
  // (真位重探 430/510→407/487,均在替换段之前);SRC-001 L7 生成器/项目层
  // 迁 activate/generators.ts(区域 1646..1946,锚点之后)且 import 头清理
  // 净删 1 行,锚点 +1 真位重探 407/487→408/488;SRC-001 L8 监控/面板层迁
  // activate/monitoring.ts(区域 1311..1607,锚点之后)且 import 头清理
  // 净删 5 行,锚点 -5 真位重探 408/488→403/483;SRC-001 L9 console 层迁
  // activate/console.ts(区域 1230..1304,锚点之后,新 activator import 头
  // +1 净增 1 行)锚点 +1 真位重探 403/483→404/484;SRC-001 L10 工具命令层
  // 迁 activate/utilityCommands.ts(区域 1304..1900,锚点之后)且 import 头
  // 清理净删 38 行,锚点 -19 真位重探 404/484→385/465;其后无 extension.ts
  // 锚点。
  // baseline §7 出处锁步。extension.ts 现 2845 行。
  // 2026-11-09:139f7035(inferred mirror)落树未锁步,本批补校——
  // languageServices.ts 五条打点真位重探 117/193/244/307/650→118/194/245/308/660,
  // inlay.ts 新 provider 顶置 42→44,hover.ts 经 139f7035 链尾段与 6bf9ebed
  // 尾拆净位移 189→183;出处随 baseline 锁步。

  // 2026-11-10(二):cellData 复制属性批次——languageServices.ts 顶部 import
  // +1 行(五条打点 118/194/245/308/660 → 119/195/246/309/674,前四条 +1,
  // completion 注册块前新插 provider 装配 +14 行致 660→674)、
  // languageProviders/inlay.ts 顶部 import +5 行(42→44→49,真位重探);
  // 出处随 baseline 锁步。
  // 2026-11-11(PD-R1):inlay.ts propertyDirection 臂 Rust-first 接线顶部
  // import +1 行(49→50,真位重探)。
  // 2026-11-12(四，CELL-15 追补):hover 装配漂移修复——languageServices.ts
  // 顶部 import +1(provideHoverWithNotes)与计时装配 +5,五打点 199→200/
  // 250→257/313→320/123→124/700→707;hover.ts 注记挂共享入口 provideHover
  // WithNotes(+24),provideHover 271→295;Hover contents 数组归一化再 +4
  // (295→299,真位重探),出处随 baseline 锁步。
    // 2026-11-12(三，CELL-15):def 脏 overlay 读面进 cellData 五面——
  // diagnostics.ts 顶部 import 行 +1(151/164→152/165)、extension.ts 顶部
  // destructure +1 与 isDefDocument 臂 +4(409→410,495→499)、hover.ts 净删
  // fs import 等(-6,277→271)、pythonDefinition.ts 净删/换 import
  // (309→308,773→765,879→871)、completion.ts 净删(-9,775→766,真位仍在
  // PythonCompletionProvider);出处随 baseline 锁步。
  // 2026-11-13(PROC-TAG-001):languageServices.ts 顶部 import +1(Process
  // OwnershipCodeLensProvider)与 LanguageServicesShared 声明 +1 → 五打点
  // 200/257/320/124/707 → 202/259/322/126/707(前三 +2 与打点间注册块无关,
  // 707 另加进程归属镜注册块 +14 = +16,真位重探);extension.ts 解构 +1 与
  // codeLens fire 块 +1 → onDidChangeTextDocument 420→421、flushQueued
  // 517→518(+1,均在其前仅解构位移;fire 块在两锚点之后不再位移)。出处随
  // baseline 锁步。
  // 2026-11-14(KSEM-CFG-04):languageServices.ts 顶部 import +1
  // (ConfigCompletionProvider)与 startupScript 注册块后配置补全注册块 +8
  // → 五打点 202/259/322/126/723 → 203/268/331/127/732(126→127 为 import
  // 位移,259/322/723 另加注册块 = +9;真位重探)。出处随 baseline 锁步。
  // 2026-11-14(KSEM-CFG-06):languageServices.ts 顶部 import +1
  // (ConfigDefinitionProvider)与配置补全注册块后来源跳转注册块 +8 →
  // 五打点 203/268/331/127/732 → 204/277/340/128/741(import 全体 +1,
  // 268/331/732 三点另加注册块 = +9;真位重探)。出处随 baseline 锁步。
  // 2026-11-15(RUST-001):激活预热块改异步入口(preheatDiscoveryScanActivation)
  // 注释 +4 行 → 预热块后的两点 +4(340/741 → 344/745;204/277/128 在块前不动)。
  // 2026-11-16(RUST-135):inline 补全 provider 对象加 resolveCompletionItem 委托
  // +5 行(位于 128 打点之后)→ 其后四点 +5(204/277/344/745 → 209/282/349/750,
  // 真位重探)。出处随 baseline 锁步。
  // 2026-11-17(FILE-TIME-001):languageServices.ts 顶部 import +2(新
  // provider+切换命令注册)+ 共享服务类型面 +1 → 前四打点 129/210/283/350 →
  // 132/213/286/353(+3);processOwnership 块后注册块(+1 调用+新 provider
  // 装配)→ 750 一路 +20 → 785,真位重探;出处随 baseline 锁步。
  // 2026-11-18(KODE-CFG-015 恢复批):languageServices.ts 顶部 import +1
  // (EngineSpiCodeLensProvider)+ 返回面接口与返回对象各 +1 + fileModified
  // 块后 SPI 注册块与命令(+22,位于 353 打点之后)→ 前四打点 132/213/286/353
  // → 134/215/288/355(+2),785 → 809(+24),真位重探;出处随 baseline 锁步。
  // 2026-11-19(RUST-TRACK-FREEZE-007 刀2):顶部 import +1(resolveBackendMode)
  // + startKbEngineIndexing 门控块净 +11(rust 轨道 pythonClassIndex 懒启动)
  // → 五打点 143/224/297/386/863 → 144/225/298/397/874,真位重探;出处随 baseline 锁步。
  // 2026-11-18(PROC-BREADCRUMB-001):processOwnership 镜链移除(接口字段-1,
  // lens 注册块换成面包屑符号 provider 净 -4)→ 前四打点 134/215/288/355 →
  // 133/214/287/354(-1),809 → 804(-5),真位重探;出处随 baseline 锁步。
  // 2026-11-18(SCAN-RESUME-001):顶部 import +3(path + indexDiskCache/
  // scanProgress 两行)与 PythonClassIndex 装配块净 +10(350 后)→ 前三打点
  // 133/214/287 → 136/217/290(+3),354 → 367/804 → 817(+13),真位重探;
  // 出处随 baseline 锁步。
  // 2026-11-18(INDEX-DISCIPLINE-001+P0 三故障):languageServices.ts 顶部 import
  // +1(indexEventCoalescer)、PythonClassIndex 装配块 +4(coalescer 注入,均在
  // 前三打点前)、首扫兜底闸块 extension 侧接线 +8(definition 第二个打点后)
  // → 139/220/293/379 → 140/221/294/387、840 → 848(真位重探)。extension.ts
  // 顶部 import +1(engineRootAutoFill)、激活链补探针块 +8(在 onDidChange
  // TextDocument 前)、诊断解构 flush 块净 +6 → 480/587 → 488/593(真位重探)。
  // pythonDefinition.ts 顶部 import 同数(换符号)、属性探针抽函数+首扫兜底
  // 重写净 +20 → withInitialScanTimeout 锚点 1068 → 1088 且符号改
  // withInteractiveScanBudget(故障 C:查询先查增量索引,首扫只作兜底最后一跳)。
  // 出处随 baseline 锁步。
  // 2026-11-18(缓存版本键拍板批):顶部 import -1(activeProfileEngineMajor)
  // 与 PythonClassIndex 装配块净 -4(ScanProgressController 构造收参回两参,
  // engineMajor 键整体拆除)→ 五打点 140/221/294/387/848 → 139/220/293/382/843
  // (前三 -1,后二在装配块后再 -4,真位重探);出处随 baseline 锁步。
  // 2026-11-18(MRO-CHAIN):languageServices.ts 顶部 import +4
  // (MroChainCodeLensProvider/revealMroChainCommand/MRO_CHAIN_COMMAND)与
  // MRO 链镜注册块 +16(在 843 打点前)→ 139/220/293/382 → 143/224/297/386、
  // 843 → 863(真位重探)。extension.ts 解构 +1(mroChainCodeLensProviderImpl)
  // → 488/593 → 489/594(真位重探)。pythonClassIndex.ts MroChainEntry/
  // MroMethodChain 接口块 +20(146 前)→ 746/1415/1539 → 766/1435/1559
  // (真位重探;resolveMroMethodChains 追加在文件尾不再位移)。出处随 baseline 锁步。
  // 2026-11-20(KODE-SYN-003):alias.xml 编辑能力批——languageServices.ts 顶部
  // import +1、alias 双 provider 注册块 +62(在前四打点后、python completion 打
  // 点前)→ 225/298/397/144 → 226/299/398/145,874(python completion)→ 936
  // (真位重探,fileKind 'python' 双面确认)。diagnostics.ts 顶部 import +1、
  // deps/共享面声明 +1(打点前)→ 214/227 → 216/229(alias 计时臂 257 在全部
  // 锚点之后)。extension.ts 解构 +3(489 前)→ 492,onDidChange alias 路由臂
  // +3 → 594 → 600(真位重探)。inlay.ts:61 → 62 系 peer 17570cb5 顶置行
  // (getDocumentLines 真位 62,随本批一并校准)。出处随 baseline 锁步。
  // 2026-11-20(KODE-SYN-005):领域标记接线——languageServices.ts 顶部 import +1
  // (setupKbengineDomainMarkers)、领域标记装配块 +7(在前四打点后、python
  // completion 打点前)→ 226/299/398/145 → 227/300/399/146,936 → 944
  // (真位重探,startLanguageServiceOperation 内容双面确认)。出处随 baseline 锁步。
  // 2026-11-24(C-19-MRO):languageServices.ts MRO 判存臂接线块 lane 侧曾 +9
  // (399→408、944→953);同题双裁弃该接线块(机制留 pythonBaseChain 同源),
  // languageServices 回 38d6e015 形态 → 锚点回 399/944,真位重探核实。
  // 2026-11-26(KODE-DICTTYPE-001):consumer wiring——languageServices.ts import
  // DictValueTypeStore +1、store 构造装配块 +9(前四打点后、python completion
  // 打点前)→ hover 227→240、definition#1 300→313、python completion 146→155、
  // definition#2 399→412、python completion#2 948→963;hover.ts import +4 +
  // buildDictValueTypeHover 方法 +4 → provideHover 316→320;completion.ts import
  // +3 + arm 重排(普通 dict 键位上移至 fd 链前)→ provideCompletionItems#2
  // 1134→1186。HEAD 基线与随批真位重探双面对账,内容双面确认。
  // 2026-11-26(CIFIX 追补):3531ea51 后注释口径修正又 +1 行(store 生命周期
  // 措辞,落 hover 打点前)→ 五锚点各 +1:240→241/313→314/412→413/155→156/
  // 963→964(真位重探;CI 45775775295 红因=该行未随 3531ea51 提交)。
  // 2026-11-26(KODE-CIFIX-DICTTYPE-001 ⑥审查):resolveReceiver 用
  // classAtLine[ctx.line] 替代 line[0](self 接收者按光标行所在类解析,
  // 非全文件首行猜)→ ctx 接口 +1、函数签名 +1、调用点传 line +1
  // (completion.ts 净 +1,provideCompletionItems 1186→1187);多类文件证明红线 R4 已加
  // (tests/dictValueType.providers.test.ts 第 5 例,还原 classAtLine[0] 红)。
  // 2026-11-25(PROC-BREADCRUMB-002 + FILE-TIME-001 并入收口):languageServices.ts
  // 标题栏上下文键装配块 +4 与行首切换镜装配块 +4(589 区,在前四打点后)→
  // completion python 语境打点 944 → 948;extension.ts 退役 fileModifiedTime
  // 解构与 fire 两行(260/795)→ 其后锚 503/615 → 502/614(diagnosticScheduler
  // 228/258 与其余锚不动)。出处随 baseline 锁步。
  // 2026-11-28 (typesXmlPathForDocument + dict-face fallback): no import
  // changes in languageServices.ts; four probes re-anchored 241/314/413/156
  // -> 242/315/414/157, python-context completion probe 973 -> 977.
  // 2026-12-10 (CREATE-SITE-001): entityCreate imports (+3 at :58) and the
  // Shared interface field (+1 at :117) push every probe +4; the registration
  // block (+19 at :634) pushes the python-context completion probe +19 more.
  // Re-probed at HEAD: 244->248, 317->321, 411->415, 159->163, 1052->1075.
  // 2026-12-17: re-probed the full anchor set after subsequent service/index growth;
  // the line literals below track current call sites, not the historical offsets above.
  // 2026-12-29: re-probed after managed-artifact isolation and built-in Math support.
  ['src/activate/languageServices.ts', 275, "startLanguageServiceOperation('hover'"],
  ['src/activate/languageServices.ts', 349, "startLanguageServiceOperation('definition'"],
  // 2026-12-01 (ADVREV-R2 late folder re-arm): the activation-time gate
  // call moved below the folder handler (5 lines removed at the old spot,
  // +13 for the gate flag/helper and +19 in the folder handler): definition
  // probe 414 -> 409, python-context completion probe 977 -> 1004
  // (re-probed at the real position).
  ['src/activate/languageServices.ts', 446, "startLanguageServiceOperation('definition'"],
  ['src/activate/languageServices.ts', 181, "startLanguageServiceOperation('completion'"],
  // 2026-11-27(index-ready inlay 刷新):装配区 +9 行(typeInlayHintsProviderInstance
  // 变量与 onIndexReady().finally fire 块)→ completion 打点锚 964→973(真位重探)。
  // 2026-12-02(ADVREV-R2 follow-up): the once-per-window start latch over the
  // gate helper (+7 lines) moves this probe 1004 -> 1010 (re-probed).
  // 2026-12-04(IDE-REF-005/006, 75d0122c): the entities.xml/alias.xml
  // references faces (+17 net at ~:898) move this probe 1010 -> 1025
  // (re-probed; the :936 hit is the alias probe, not this one).
  ['src/activate/languageServices.ts', 1114, "startLanguageServiceOperation('completion'"],
  // 2026-11-10(SPN-R1):diagnostics.ts spaceNav 臂 Rust-first 接线顶部 import
  // +1 行 → 两处诊断打点锚点 +1(117/130 → 118/131,真位重探)。
  // 2026-11-10(RN-R1):diagnostics.ts receiverNone 臂 Rust-first 接线顶部 import
  // 再 +1 行 → 两处诊断打点锚点再 +1(118/131 → 119/132,真位重探)。
  // 2026-11-10(PD-R1):diagnostics.ts postDestroy 臂 Rust-first 接线顶部 import
  // 再 +1 行 → 两处诊断打点锚点再 +1(119/132 → 120/133,真位重探)。
  // 2026-11-10(RW-R1):diagnostics.ts readOnlyWrite 臂 Rust-first 接线顶部 import
  // 再 +1 行 → 两处诊断打点锚点再 +1(120/133 → 121/134,真位重探)。
  // 2026-11-10(AN-R1):diagnostics.ts attributeNone 臂 Rust-first 接线顶部 import
  // 再 +1 行 → 两处诊断打点锚点再 +1(121/134 → 122/135,真位重探)。
  // 2026-11-11(PD-R1):diagnostics.ts propertyDirection 臂 Rust-first 接线顶部
  // import 再 +1 行 → 两处诊断打点锚点再 +1(122/135 → 123/136,真位重探)。
  // 2026-11-11(UTC-R1):diagnostics.ts userTypeContract 臂 Rust-first 接线顶部
  // import 再 +1 行 → 两处诊断打点锚点再 +1(123/136 → 124/137,真位重探)。
  // 2026-11-12(KSEM-CELL-08):diagnostics.ts 顶部 import +2(cellDataWriteCheck
  // /cellDataCompletion)与 DiagnosticsShared 声明 +3 → 两处诊断打点锚点 +5
  // (124/137 → 129/142,真位重探);cellDataWrite 管线块 +66 在锚点之后不再
  // 位移。extension.ts 解构 +3、open +2、close +3 → onDidChangeTextDocument
  // 锚点 +8(385→393),change 触发 +2 → flushQueued 锚点 +10(465→475);
  // 其后主开关 +4/配置开关 +1/配置重算 +4 均在锚点之后不再位移。出处随
  // 2026-11-12(KSEM-CELL-10):diagnostics.ts 顶部 import +5(cellDataKeyTracking
  // /cellDataWrongKey)与 DiagnosticsShared 声明 +5 → 两处诊断打点锚点 +13
  // (129/142 → 142/155,真位重探);cellDataWrongKey 管线块 +72 在锚点之后
  // 不再位移。extension.ts 解构 +3、open +2 → onDidChangeTextDocument 锚点
  // +8(393→401);close +3/change +2/开关面在锚点之后 → flushQueued 锚点
  // +10(475→485)。出处随 baseline 锁步。
  // baseline 锁步。
  // 2026-11-13(KSEM-STRUCT-04):diagnostics.ts 顶部 import +2
  // (fixedDictConstructCheck/definitionWorkspace 扩展)与 DiagnosticsShared 声明 +4
  // → 两处诊断打点锚点 +10(152/165 → 162/175,真位重探);FD 构造点管线块在其后
  // 不再位移。extension.ts 解构 +2、open 钩 +2 → onDidChangeTextDocument 锚点
  // +5(410→415);change queued 钩 +2/types.xml 注册表分支 +2 → flushQueued 锚点
  // +9(499→508);flush timer 内 FD 构造点调度器冲刷 +5(CELL-15 同形)在锚点之后
  // 不再位移。出处随 baseline 锁步。
  // 2026-11-13(KSEM-STRUCT-05):diagnostics.ts 顶部 import +6(scalarAssignCheck)
  // 与 DiagnosticsShared 声明 +4 → 两处诊断打点锚点 +10(162/175 → 172/185,真位重探);
  // 标量赋值管线块在其后不再位移。extension.ts 解构 +3、open 钩 +2 →
  // onDidChangeTextDocument 锚点 +5(415→420);change queued 钩 +2/types.xml
  // 注册表分支 +2 → flushQueued 锚点 +9(508→517);flush timer 内标量赋值
  // 调度器冲刷 +2(CELL-15 同形)在锚点之后不再位移。出处随 baseline 锁步。
  // 2026-11-13(KSEM-SER-03):diagnostics.ts 顶部 import +4
  // (computeGetDictFromObjReturnFindings/fixedDictReturnFindingToItem)→
  // 两处诊断打点锚点 +4(172/185 → 176/189,真位重探);FD 出口面组装块
  // 在其后不再位移。出处随 baseline 锁步。
  // 2026-11-14(KSEM-SER-04):diagnostics.ts 顶部 import +2(createObjFromDictInput
  // 导入块)+ SER-03 组装块扩展 +4(SER-04 输入键 findings push +1 行并入既有
  // 组装块)→ 两处诊断打点锚点 +6(176/189 → 182/195,真位重探);出处随
  // baseline 锁步。
  // 2026-11-14(KSEM-SER-05):diagnostics.ts 顶部 import +7(convertedObjMembers
  // 导入块)+ 组装块扩展 +13(SER-05 成员 findings push + createInputs 提升)
  // → 两处诊断打点锚点 +5(182/195 → 187/200,真位重探);出处随 baseline 锁步。
  // 2026-11-14(KSEM-DATA-06):diagnostics.ts 顶部 import +2(spaceDataProtectedKey
  // 导入块)+ 诊断族接口 +3(日程/集合/调度器三行,均在打点前)→ 两处打点锚点
  // +5(195/208 → 200/213,真位重探);出处随 baseline 锁步。
  // 2026-11-17(RUST-176):diagnostics.ts 顶部 import +1(rpcArgTypeCompat)
  // → 两处打点锚点 +1(200/213 → 201/214,真位重探);出处随 baseline 锁步。
  // 2026-11-17(KODE-CFG-016 恢复批):diagnostics.ts 顶部 import +10
  // (configDataMutation/configSchemaHover 导入块)→ 两处打点锚点 +10
  // (204/217 → 214/227,真位重探);出处随 baseline 锁步。
  // 2026-11-22(QA-001a):entityScriptBaseClass 导入块(+6)与两处接口条目(+3)
  // → 两处打点锚点 +9(216/229 → 225/238,真位重探),出处随 baseline 锁步。
  // 2026-11-22(QA-001b):proxySession 导入块(+6)与两处接口条目(+3)
  // → 两处打点锚点 +9(225/238 → 234/247,真位重探),出处随 baseline 锁步。
  // 2026-11-22(RUST-142 批 3):diagnostics.ts 顶部 import 再 +1
  // (wireDiagnosticsPush)→ 叠加 QA-001b 后累计 +10,两处打点锚点 225/238 →
  // 235/248(真位重探;wire 装配块在全部锚点之后不再位移);出处随 baseline 锁步。
  // 2026-11-23(SCAN-NARROW 批):diagnostics.ts 顶部 import +1(findFilesAcrossRoots
  // /getIndexScanRoots)→ 两处打点锚点 +1(235/248 → 236/249,真位重探);
  // 出处随 baseline 锁步。
  // 2026-11-24(Navigation 刷屏修复批):diagnostics.ts 顶部 import +1
  // (configDataScanSource)→ 两处打点锚点 +1(236/249 → 237/250,真位重探)。
  // 2026-12-08 (config TypedDict stub export batch): diagnostics.ts gains
  // one top import (exportConfigTypedDictStubs), so both anchors shift +1
  // (239/252 -> 240/253, re-probed in place); baseline cites follow.
  // 2026-12-08 (config getchain stub write batch, CFG-GETCHAIN-003): one more
  // top import (exportConfigGetChainStubs) -> both anchors +1 (240/253 -> 241/254,
  // re-probed in place); baseline cites follow.
  // 2026-12-10 (KBE-PY-032 RPC return-value lint): diagnostics.ts gained one top
  // import (rpcReturnValueDiagnostics) -> both anchors +1 (241/254 -> 242/255),
  // plus the rpcReturnValue collection/scheduler block before `return {` (+18
  // before the second anchor only... probes re-found at 243/261: the +1 import
  // shifts both, the DiagnosticsShared interface entry (+1) shifts both too,
  // the second probe re-found at 256 — the block landed after the probes, not between them). Re-probed at HEAD; provenance
  // follows baseline lockstep.
  // 2026-12-18: source anchors re-probed after the diagnostics timing wrappers
  // changed from direct calls to named `*Timed` closures.
  // 2026-12-27 (path-confine audit): diagnostics.ts gained one top import
  // (pathConfine) and the exported `configContractDiagnosticRelPath` helper (+18,
  // both above these anchors) -> both anchors +19 (249/262 -> 268/281),
  // re-probed at HEAD; the baseline §7 CALC citation follows lockstep.
  ['src/activate/diagnostics.ts', 273, 'const validateDocumentTimed'],
  ['src/activate/diagnostics.ts', 286, 'const validateEntitiesXmlDocumentTimed'],
  // KODE-AUD-002:extension.ts C-19 诊断注释 +1 行(1326 后锚点随之 +1)
  // 2026-11-06(五):KR-AUD 席 C——languageProviders.ts 悬停面两处改动(数据字典
  // 落点判定与 definition 同源 + findEventCalls 版本键缓存)使 1134/1516 之后的
  // 锚点整体 +12(真位重探 1778/1837/1861/1989/4713/5121/5227/7038 →
  // 1790/1849/1873/2001/4725/5133/5239/7050)。
  // 2026-11-06(六):IDE-PYSPY-001 extension.ts 顶部 import +2 行(PYSPY_RECORD_DEFAULTS/
  // runPyspySchedule 引入)→ 上列 9 处 extension.ts 锚点整体 +2(真位重探 683/696/980/
  // 1062/1113/1176/1499/2368/2448 → 685/698/982/1064/1115/1178/1501/2370/2450);
  // HOT-VER 再 +3(见上)→ 后段锚点 2373/2453;DEMO-GAME-006 再 +2(见上)→ 2375/2455。
  // 2026-11-14(KSEM-DATA-06):extension.ts 顶部 import +1(spaceDataIndex 开关
  // )、诊断解构 +3、onDidOpen immediate +2、closeWatcher 生命周期 +3(均在其
  // 前)→ 421/518 → 430/529,真位重探;出处随 baseline 锁步。
  // 2026-11-15(RUST-022):extension.ts 顶部 import +1(activationProfile)、
  // activate 同步体分段埋点 +10(enter 注释+标记 5、l0/l1/l2/l3 各 1、其余
  // 段位在后)→ 430/529 → 440/539,真位重探;出处随 baseline 锁步。
  // 2026-11-17(RUST-149 批 1):extension.ts 诊断解构 +2(fixedDict/scalarAssign
  // collections)、closeWatcher 生命周期 +7(两族 close 摘除,均在其前)→
  // 440/539 → 449/548,真位重探;出处随 baseline 锁步。
  // 2026-11-17(RUST-149 批 2):closeWatcher body 提取 teardownDocumentState
  // +新增 rootRemovalWatcher 根移除扇出(净 +23,均在其前)→ 449/548 →
  // 472/571,真位重探;出处随 baseline 锁步。
  // 2026-11-17(FILE-TIME-001):extension.ts 解构面 +1(新 provider impl,
  // 在 476 前)→ 476/581 → 477/582;fire 块 +1(785 之后,不影响本表),
  // 真位重探;出处随 baseline 锁步。
  // 2026-11-18(KODE-CFG-015 恢复批):extension.ts 解构面 +1(engineSpi impl,
  // 在 477 前)→ 477/582 → 478/583;fire 块 +1(582 之后,不影响本表),真位
  // 重探;出处随 baseline 锁步。
  // 2026-11-18(AI-001 批):extension.ts 顶部 import +1(aiRegistration,在
  // spaceDataIndex 之后)+ activate 内 AI 注册块 +4(:220 push 行后,两锚前)
  // → 478/583 → 483/588,真位重探;出处随 baseline 锁步。
  // 2026-11-18(PROC-BREADCRUMB-001):extension.ts 解构面 -1(processOwnership
  // 镜实例)→ 483/588 → 482/587(fire 调用行在其后,不影响本组),真位重探。
  // 2026-11-22(QA-001a):extension.ts 三处接线(解构+1/打开+2/变更+2)
  // → 492/600 → 495/605(真位重探),出处随 baseline 锁步。
  // 2026-11-22(QA-001b):extension.ts 三处接线(解构+1/打开+2/变更+2)
  // → 495/605 → 498/610(真位重探),出处随 baseline 锁步。
  // 2026-11-22(RUST-403):extension.ts 顶部 import +1(hotReloadFingerprintStats)
  // + activate 头段指纹统计台账 +4(注释 3 + const 1,均在锚点前)→ 叠加 QA-001a/b
  // → 498/610 → 503/615,真位重探;出处随 baseline 锁步(2026-baseline.md 同步)。
  // 2026-11-27(ACT-TRACE):activate() 头段加激活追踪 +17(console 打点 + bin
  // 发现 import/try 块)→ 502/614 → 519/631,真位重探;出处随 baseline 锁步。
  // 2026-12-01(全仓对抗审查 ADVREV-14):无文件夹窗口文档监听无条件注册——
  // 开档分发去重为 runOpenDocumentDiagnostics + 后加文件夹补发轮,块内
  // 净 +47(519→566/631→678,块后 -3);出处随 baseline 锁步
  // 2026-12-03(IDE-UX-015): extension.ts head import split + ACT-TRACE now
  // reads real version/build commit, net +7 in the block → 573/685,
  // re-explored; provenance follows baseline lockstep
  // 2026-12-03(IDE-CHANGE-004): rpcTestMapping import block +8 lines at the
  // head, both probes 573/685 -> 581/693; provenance follows baseline lockstep
  // 2026-12-10 (IDXRECON-12/13 P3 query-face redesign): definition entry grew a
  // health-snapshot log line (+1 above every pythonDefinition anchor) and the
  // tier-0 comment block shifted; pythonClassIndex grew the whole IDXRECON
  // readiness/SWR/scheduler blocks (non-uniform): ensureCompositionRoots entry
  // 1070->1539 (joinWait instrumentation 1076->1569), resolveClassBase
  // 2003->2636, the ①② two-pass comment 2187->2820; extension.ts watcher
  // wiring +1 (rootRemovalWatcher line) above both anchors: 582/694->583/695.
  // Re-probed at HEAD; provenance follows baseline lockstep.
  // 2026-12-10 (KBE-PY-032): extension.ts gained one destructuring line and two
  // trigger lines (open immediate + change queued, all above the probes) ->
  // 584/696 -> 587/701, re-probed at HEAD; provenance follows baseline lockstep.
  ['src/extension.ts', 610, 'onDidChangeTextDocument'],
  ['src/extension.ts', 729, 'flushQueued()'],
  // 2026-11-07(IDE-LIV-007):extension.ts 顶部 import +1(exceptionSourceLocator)
  // → 上列全部 extension.ts 锚点再 +1(真位重探 691/704/988/1070/1121/1184/1507/2376/2456),
  // LIV-007 命令装配约 5361 起在全部锚点之后不再位移;出处随 baseline 锁步。
  // 2026-11-07(KODE-CFG-009):配置消费通道接线——顶部 import +2(serverConfigResolve
  // 块 1 行 + profileConfigResolveOverrides 并入既有 profileDatabaseConnection import
  // 1 行),activate 门接线后预取 +3 行(注释 2 + void ensureConfigResolved 1)
  // → 全部 extension.ts 锚点再 +5;合并 origin/main 后真位已按合并树重探
  // 683/696/980/1062/1113/1176/1499/2368/2448(见上「合并 origin/main」条),
  // 连接读值接线(约 3040 起与 3217/3252/3300/3337 四命令 await)在全部锚点之后
  // 不再位移;出处随 baseline 锁步。
  // KODE-AUD-002:languageProviders.ts 顶部 import +1 行 + C-19 code 常量注释块
  // +6 行(6140 后锚点 +7,6140 前锚点 +1)
  // TYP-ARRAY(2026-11-04):languageProviders.ts 新增 def 属性类型推导 hover 面
  // (import + getLanguageFeatureConfig 注释 + 内建分支链接 + 独立异步面 +
  // resolveSelfPropertyAnnotationHover 方法 + locator 守卫),§7 的
  // languageProviders.ts 锚点按真位逐点重探(非均匀位移),出处随 baseline 锁步
  // NAV-PROP(2026-11-04):languageProviders.ts 移除 EntityMappingIndex import
  // (-1,行 41 后全部锚点 -1)+ F12 属性命中改 defLocation 优先 + 新增
  // providePythonPropertyReferences / enclosingPythonClassAt 方法面,§7 的
  // languageProviders.ts 锚点逐点重探:724/814/1622/1681/1705/1833/4474/4895/
  // 5001 各 -1,provideCompletionItems 6707→6776(非均匀),出处随 baseline 锁步
  // 2026-11-06(十五):属性先装载镜批次(IDE-PROP-001)——languageProviders.ts
  // 顶部 import +1(propertyInitOrderLens)+ getLanguageFeatureConfig 配置键 +3
  // (313)+ resolvePropertyLandingLine 导出注释 +1(3908)+ PropertyCodeLensProvider
  // provideCodeLenses 重构 +33(5693,双开关分流):3908 前锚点 +4,
  // 3908~5688 锚点 +5,其后锚点(provider 重构后)+38(真位重探 853/943/1794/
  // 1853/1877/2005/4730/5151/5257/7101);出处随 baseline 锁步(4691/5151/5257
  // 三处 baseline 原引 4673/5133/5133 系既有漂移,本批一并修到真位)。
  // 2026-11-07:C-21 KBEngine Python API 文档 hover——languageProviders.ts
  // 顶部 import +13(pythonApiHoverDocs 五符号 + hoverLocale 三符号)+
  // getLanguageFeatureConfig hover.apiDocs 配置键 +3(329)+ provideKnownHover
  // C-21 文档段 +22(1639)+ resolveBuiltinPropertyAnnotation B 触发追加段
  // +9:全部锚点非均匀位移,真位重探 871/961/1841/1900/1924/2052/4801/
  // 5209/5315/7159;baseline 原引 2018→2065、4691→4749 一并锁步。交付②第四类
  // 触发点(def 声明方法追加段)resolveDefMethodAnnotation +12:1360 后锚点
  // 再 +12(1852/1911/1935/2063/4812/5220/5326/7170),baseline 同步。
  // 2026-11-09:139f7035 新增 GeneratedStubTypeInlayHintsProvider 顶置两行,
  // getDocumentLines 行 42→44,真位重探,出处随 baseline 锁步。
  // 2026-11-19(RUST-149 批 3):inlay 四 provider 补 token/cancel 接线,顶部
  // cancelled() 入口/放行闸插行,getDocumentLines 行 52→61,真位重探,出处随
  // baseline 锁步。
  // 2026-12-04: i18n drain batch (58d822cac) rewrote inlay.ts comments to
  // english and shifted the block by +2 lines; anchor re-probed 62->64
  // (docs/perf/2026-baseline.md citation kept in lockstep)
  ['src/languageProviders/inlay.ts', 65, 'getDocumentLines(document)'],
  // 2026-11-08:「直接切」批次位移——navigation.ts Rust-first 派发块
  // (serveDefinitionFromRust await + 语料镜像前置,24→47)、completion.ts
  // Rust-first 包装层(provideCompletionRustFirst + lspCompletionToVscode,
  // 633→699)为本批已提交代码,真位重探,出处随 baseline 锁步;
  // 2026-11-08(hover 服务轨道接线提交):provideHoverTimed 顶部插 Rust
  // 派发块(serveHoverFromRust 命中直出/null 经 rustHoverAttempted 重入,
  // +1 行),provideHover 真位重探 188→189,出处随 baseline 锁步。
  // 2026-11-09:139f7035 链尾段与 6bf9ebed 尾拆(hoverBuilders)叠加后
  // provideHover 净位移 189→183,真位重探,出处随 baseline 锁步。
  // 2026-11-11(批 D 精确性主车道):provideHoverTimed 签名 +1 参
  // (localReturnAttempted)与 gate 重入透传 +2,provideHover 真位重探
  // 183→185,出处随 baseline 锁步。
  // 2026-11-12(5200bfc0/026254bc 位移重探):hover.ts cellData 别名面
  // +1(provideHover 185→186);pythonDefinition.ts 顶部 import +6
  // (provideDefinitionTracedImpl 303→309)、cellData 键跳转面 +62
  // (层0 接收者段闸 711→773,首扫超时闸 817→879);completion.ts 顶部
  // import +3(provideCompletionItems 772→775),出处随 baseline 锁步。
  // 2026-11-12(二,CELL-14):hover.ts 顶部 fs import +1、cellData 三行
  // import +3、applyBehaviorNotes 后挂 cellData 生命周期注记块 +87,
  // provideHover 真位重探 186→277,出处随 baseline 锁步。
  // 2026-11-13(KSEM-STRUCT-02):hover.ts 顶部 fixedDictSubscript/
  // formatFixedDictKeyHover/getEntityCustomTypesSnapshot import +4、
  // provideHover 后插 resolveFixedDictKeyHover 臂(+3),provideHover
  // 真位重探 299→306,出处随 baseline 锁步。
  // 2026-11-13(KSEM-STRUCT-07):hover.ts fixedDictSubscript import +1
  // (implementedByFixedDictOfAnnotation),provideHover 真位重探 306→307,
  // 出处随 baseline 锁步。
  // 2026-11-14(KSEM-SER-04):hover.ts 顶部 createObjFromDictInput 导入 +1、
  // resolveWireDictSubscriptKeyFromContainer 并入 fixedDictSubscript import +1、
  // resolveFixedDictKeyHover 内输入面臂 +4 → provideHover 真位重探 307→313,
  // 出处随 baseline 锁步。
  // HOOK-TIMING-001:hover.ts 顶部新增 1 行 import(renderDefPropertyTimingNote)
  // API-PARAM-HOVER-001:hover.ts 顶部再 +1 行 import(nodeFs,实体类映射存在性)
  // RUST-140 批 3(signatureHelp 接线):hover.ts 顶部 +1 行 import
  // (serveSignatureHelpFromRust),其后 provideHover 真位重探 315→316,
  // 出处随 baseline 锁步。
  // 2026-11-28 (CREATE-06 re-probe): the createNamespace timeline branch on
  // __init__ declarations added +1 net line above the shared entry, so
  // provideHover re-probed 320->321; provenance follows the baseline lockstep.
  // 2026-11-28 (dict-face restore): typesXmlPathForDocument helper +8 lines
  // above the entry, provideHover re-probed 321->329.
  // 2026-12-12 (CI anchor re-probe): provideHover sat at line 331 while the
  // anchor pinned 330, so the anchor-drift gate went red on every build;
  // re-probed 330->331, provenance follows the baseline lockstep.
  // 2026-12-24 (KODE-CALLARG-001): getCallArgTypeStore import +1 at the top of
  // hover.ts (call-site argument -> parameter type face); provideHover
  // re-probed 346->347 against the real position, provenance follows the
  // baseline lockstep.
  // 2026-12-24 (KODE-ENTITYFLOW-001): resolveEntityTypeOfName import +1 at
  // the top of hover.ts (entity receiver/variable face); provideHover
  // re-probed 347->348 against the real position, provenance follows the
  // baseline lockstep.
  // 2026-12-25 (MODULE-DICT-TYPEDDICT-001): moduleDict records cache block +
  // imports at the top of hover.ts (module-level dict TypedDict face);
  // provideHover re-probed 348->366 against the real position, provenance
  // follows the baseline lockstep.
  ['src/languageProviders/hover.ts', 373, 'provideHover('],
  // 2026-11-29 (def module-split batch): interface def collection in the
  // python class index and the pushDefChain extraction in navigation.ts
  // added +1 line above the shared entry, shadowCompareDefinition call
  // re-probed 48->49; provenance follows the baseline lockstep.
  // 2026-12-21 (entities.xml dual landing): findEntityClassLine import added
  // +1 line above the shared entry, re-probed 49->50; provenance follows the
  // baseline lockstep.
  ['src/languageProviders/navigation.ts', 50, 'shadowCompareDefinition'],
  // 2026-11-09(flags 别名归一批):validation.ts 顶部加 FLAG_DOMAIN_ALIAS
  // import(+1 行),其后 validation.ts 三锚点真位重探 13→14/37→38/255→256,
  // 出处随 baseline 锁步。
  ['src/languageProviders/validation.ts', 20, 'export function validateDocument('],
  ['src/languageProviders/validation.ts', 44, 'shadowObserveDefDocument'],
  // 2026-11-08(诊断面切流):validateDocument 后插入 rust 服务腿块
  // (serveRustDiagnosticsFace/mergeRustDiagnosticsFace/lspSeverityToVscode,
  // 约 +105 行),其后锚点真位重探 165→255,出处随 baseline 锁步。
  // 2026-11-22(RUST-142 批 3):mergeRustDefFindings 后插推送消费面
  // (RustDiagnosticsPushParams/applyRustDiagnosticsPush/wireDiagnosticsPush,
  // +64 行),validateEntitiesXmlDocument 真位重探 265→329('entities-analysis'
  // 命名空间缓存 278→342);出处随 baseline 锁步。
  // 2026-11-28(CREATE-05 re-probe): the create params checks wiring inserted
  // +3 lines above the function, validateEntitiesXmlDocument re-probed
  // 329->332; provenance follows the baseline lockstep.
  // 2026-11-29(GAP-B): the py diagnostics leg (serveRustPythonDiagnosticsFace)
  // inserted +27 lines above, validateEntitiesXmlDocument re-probed 332->359.
  ['src/languageProviders/validation.ts', 359, 'validateEntitiesXmlDocument'],
  // 2026-11-06(十六):IDE-DB-001 持久字段容量说明——languageProviders.ts
  // describeTypeStorageShape 各形态分支附容量行,2776 后 +11;其后锚点
  // 随之 +11(真位重探 4741/5162/5268/7112;2005 前不受影响;出处随 baseline
  // 锁步)。
  // 2026-11-13(KSEM-STRUCT-02):pythonDefinition.ts 顶部 fixedDictSubscript/
  // getEntityCustomTypesSnapshot import +4、definitionWorkspace 的
  // getEntityCustomTypesSnapshot import +1、FIXED_DICT 键跳转面 arm +3,
  // 真位重探 308→312,出处随 baseline 锁步。
  // 2026-11-14(KSEM-SER-04):pythonDefinition.ts 顶部 createObjFromDictInput
  // 导入 +1 与 fixedDictSubscript import 扩 1 符 → provideDefinitionTracedImpl
  // 真位重探 312→313;fdKeyHit 臂输入面接管块 +40 落在 provideDefinition 之后
  // → 层0 接收者段闸 829→869、withInitialScanTimeout 935→975(真位重探);
  // 出处随 baseline 锁步。
  // 2026-11-14(KSEM-DATA-06):pythonDefinition.ts 顶部 import +2(spaceDataIndexCore
  // /spaceDataIndex)、resolveSpaceDataSitesAtPosition 共享实现 +41(在
  // provideDefinitionTracedImpl 前)、spaceData 键族互链 arm +32(TracedImpl 内
  // globaldata 块之后)→ provideDefinitionTracedImpl 313→354(+41)、其后的
  // 层0 接收者段闸/withInitialScanTimeout +73(869/975 → 942/1048,真位重探);
  // 出处随 baseline 锁步。
  // 2026-11-15(RUST-004-W1):顶部 dataDictReadyBudget import +3、
  // resolveDataDictReadyBudgetMs/awaitDataDictIndexReady 预算竞速重写 +56
  // (均在 provideDefinitionTracedImpl 之前)→ 真位重探 354→413;其后
  // 层0 接收者段闸/withInitialScanTimeout +59(942/1048 → 1001/1107),
  // 出处随 baseline 锁步。
  // 2026-11-15(RUST-004-W2):预算竞速抽共享核 raceColdIndexReadiness +
  // awaitSpaceDataIndexReady 面净 +41(均在 provideDefinitionTracedImpl
  // 之前)→ 真位重探 413→454;其后 层0 接收者段闸/withInitialScanTimeout
  // +41(1001/1107 → 1042/1148),出处随 baseline 锁步。
  // 2026-11-15(RUST-004-W3):冷索引竞速核抽 src/coldIndexReadiness.ts 共享
  // 模块(事件索引面接入,三面同判据)——pythonDefinition 净 −80(删竞速核/
  // 预算解析/类型块 87 行,补共享模块 import +7,均在三锚之前)→ 三锚真位
  // 重探 454/1042/1148 → 374/962/1068,出处随 baseline 锁步。
  // 2026-12-10 (IDXRECON P3): definition entry grew one health-snapshot log
  // line above, tier-0 comment anchor 1228->1234; re-probe at HEAD.
  // 2026-12-10 (CREATE-SITE-001): pythonDefinition.ts grew the entity-create
  // import (+1) and the create-site branch before isPythonCodePosition (+37)
  // -> definition anchors re-probed 385->387 / 878->922 / 1234->1278;
  // extension.ts grew the entityCreateCodeLensProviderImpl destructure line
  // (+1 at the L2 assembly block) -> 583->584, 695->696.
  // 2026-12-10 (#69 receiver impl-first): pythonDefinition.ts top navigation
  // import (+1) plus defDocumentShim helper and gap-2 fallback block (+20)
  // before the tier-0 gate -> three anchors re-probed 387/922/1278 ->
  // 408/943/1299; baseline file.ts citations re-locked in step.
  // 2026-12-11 (IDXRECON-15 first-press def globs, e4481068): +7 above the
  // entry -> 408/943/1299 -> 415/950/1306; baseline citations follow.
  // 2026-12-11 (IDXRECON-15/18): pythonDefinition.ts boot-trace rewrite (entry/exit-cancel
  // marks) and pythonClassIndex.ts composition-root fingerprint rework moved the §7 anchors;
  // re-probed by symbol identity (provideDefinitionTracedImpl 418, receiver gate 1309,
  // WAITB 953, WAITC ensureCompositionRoots 661/joinWait 1667, resolveClassBase 2768, ①② 2969).
  // 2026-12-11 (IDXRECON-15 lexical gate): the data-dict resolver reads its lexically typed position
  // before the cold wait (net -4); same window, the spaceData resolver moved its lexical probe above the
  // readiness wait (+6). True positions re-probed by text: 418->413, 953->961, 1309->1317.
  // 2026-12-12 (batch 160 createEntity dual landing): entity-create branch returns Location[]
  // (def + script class); branch sits BELOW this line, so 413 holds (net 0 here).
  ['src/languageProviders/pythonDefinition.ts', 454, 'provideDefinitionTracedImpl'],
  // 2026-11-06(六):二次并入 origin main(KR-AUD-84 引擎整串开关表在 4725 后
  // +13)——层0 接收者段闸/withInitialScanTimeout/provideCompletionItems 锚点
  // 再 +13(真位重探 5146/5252/7063,出处随 baseline 锁步)。
  // 2026-11-13(KSEM-STRUCT-03):fdKeyHit 臂注册表前移 +2 行(注释+customTypes
  // const,provideDefinition 260/provideDefinitionTracedImpl 312 不变)→ 其后锚点
  // +2(真位重探 829/935,出处随 baseline 锁步)。
  // 2026-12-05(I18N-DRAIN anchor batch): line 962 comment translated to
  // English, expected text follows the translation (line numbers unchanged,
  // zero churn).
  // 2026-12-10 (IDXRECON P3): definition entry grew one health-snapshot log
  // line above, tier-0 comment anchor 1228->1234; re-probed at HEAD.
  // 2026-12-12 (batch 160): entity-create branch +1 -> 1317->1318.
  ['src/languageProviders/pythonDefinition.ts', 1374, 'Tier-0 receiver-section gate'],
  // 2026-11-18(P0 故障 C):pythonDefinition.ts 属性探针抽 runPropertyProbes
  // 闭包 + 首扫兜底闸由 5s 全量完成闸(withInitialScanTimeout)改交互预算
  // (withInteractiveScanBudget)净 +20 → 锚点 1068 → 1088,符号同改;前两个锚
  // (374/962)在其前不位移。出处随 baseline 锁步。
  // 2026-12-10 (IDXRECON P3): first-scan fallback probe re-anchored with the
  // health-log line shift; re-probed at HEAD (872->878).
  // 2026-12-12 (batch 160): entity-create branch +1 -> 961->962.
  ['src/languageProviders/pythonDefinition.ts', 1018, 'waitForDefinitionScan'],
  // 2026-11-06:IDE-LINT-012 快速修复边界——languageProviders.ts 在 receiver
  // 守卫 provider 前新增 receiverFromDiagnosticLine helper(区间归属提取)+
  // 提取块重写,+31 行,7007 后锚点随之 +31(真位重探 7038;其余 languageProviders
  // 锚点均在 helper 之前,不受影响;出处随 baseline 锁步)。
  // 2026-11-12(KSEM-CELL-04):completion.ts 顶部 import +2(fs/findDefinitionFileByCategory)
  // + cellDataCompletion import +1 + KBEngineCompletionProvider.provideCompletionItems
  // 键位派发块(cellCtx 探测 + provideCellDataKeyCompletions 前插,299→301 起后文 +73)
  // → PythonCompletionProvider.provideCompletionItems 699→772,出处随 baseline 锁步。
  // 2026-11-13(KSEM-STRUCT-02):补全键位派发块前插 FIXED_DICT 键补全面(cellCtx 臂后、
  // Rust-first 闸前),provideCompletionItems 真位 766→853,出处随 baseline 锁步。
  // 2026-11-13(KSEM-STRUCT-03):provideFixedDictKeyCompletions 注册表前移 +2 行
  // (注释+customTypes const,删除后位原 const 净零)→ 真位 853→855,出处随 baseline 锁步。
  // 2026-11-14(KSEM-SER-04):completion.ts 顶部 createObjFromDictInput 导入块
  // +3、fixedDictSubscript import 扩 1 符与 fdKeyCompletionsOf 抽取重排
  // (provideFixedDictKeyCompletions 内输入面臂 +27)→ provideCompletionItems
  // 真位重探 855→897,出处随 baseline 锁步。
  // 2026-11-14(KSEM-DATA-02):顶部 +4 导入、KBEngineCompletionProvider ctor
  // +4 注入、数据字典键位分支 +12、provideDataDictKeyCompletions +56
  // (KBEngine 类域内,PythonCompletionProvider 之前)→ provideCompletionItems
  // 真位重探 897→973,出处随 baseline 锁步。
  // 2026-11-14(KSEM-DATA-04):provideDataDictKeyCompletions 进程域收窄重写
  // (+16:域闸 +7/族内域内访问点过滤与 detail 域内计数重排 +9)→
  // provideCompletionItems 真位重探 973→989,出处随 baseline 锁步。
  // 2026-11-14(KSEM-DATA-06):KBEngineCompletionProvider 键位分支 +14 与
  // provideSpaceDataKeyCompletions +61(均在 PythonCompletionProvider 之前)
  // → provideCompletionItems 真位重探 989→1064,出处随 baseline 锁步。
  // 2026-11-15(RUST-004-W1):provideDataDictKeyCompletions marked 路由改写
  // (+9:queryKeyFamiliesMarked 调用 + isIncomplete 分支三处,均在
  // PythonCompletionProvider 之前)→ provideCompletionItems 真位重探
  // 1064→1073,出处随 baseline 锁步。
  // 2026-11-15(RUST-004-W2):顶部 import 扩 1 符、spaceData 键位分支
  // .then 改 async、provideSpaceDataKeyCompletions 预算/marked/isIncomplete
  // 面净 +12(均在 PythonCompletionProvider 之前)→ 真位重探 1073→1086,
  // 出处随 baseline 锁步。
  // 2026-11-16(RUST-135):顶部 import +1、rustResolveData WeakMap 块 +9、
  // lspCompletionToVscode sortText/filterText/snippet/data 面 +12、
  // KBEngineCompletionProvider.resolveCompletionItem +26(均在
  // PythonCompletionProvider 之前)→ 真位重探 1086→1134,出处随 baseline 锁步。
  // 2026-11-27(def-属性补全):completion.ts withDefPropertyCompletions 及其
  // 装配调用在 provideCompletionItems#2 前插入 +55 行 → 锚 1187→1242(真位重探)。
  ['src/languageProviders/completion.ts', 1266, 'provideCompletionItems('],
  // KR-AUD-04(DIA-1,2026-11-04):diagnosticScheduler.ts 统计面新增 errored
  // 字段(+4 行接口 +1 行初始化,全在诊断链锚点之前),本文件两个锚点 +5,
  // 出处随 baseline 锁步(baseline 的 :218/:248 本就指向注释行,越界面不受影响)
  // 2026-11-26(COM-EN 注释翻译批):diagnosticScheduler.ts 文件头 JSDoc 翻译
  // 行数位移,逐符号真位重探:requestQueued 228→259、flushQueued 258→296
  // (setEnabled 176→202,invalidateAll 195→222,出处随 baseline 锁步)。
  ['src/backend/diagnosticScheduler.ts', 264, 'requestQueued'],
  ['src/backend/diagnosticScheduler.ts', 301, 'flushQueued'],
  // 2026-12-11 (IDXRECON-17): hoverBudget gained the interactive index freshen
  // budget (+14 above raceWithBudget) -- re-probed 59->73.
  // 2026-12-14 (CI 49197423659 hang fix): raceWithBudget gained the negative-budget
  // already-expired early arm (+5 above the old position) -- re-probed 73->78.
  ['src/hoverBudget.ts', 78, 'raceWithBudget'],
  ['src/backend/documentStore.ts', 155, 'getDocumentLines'],
  // 2026-11-15:RUST-031 降级明示面——pythonClassIndex.ts 模块级降级警示块 +31
  // (657→688,543 打点注释同段),onDocumentChanged/asyncDocumentParse 两 catch
  // 注释再 +5(1264→1300,1384→1420,非均匀位移逐段探测)。出处随 baseline 锁步。
  // 2026-11-18:SCAN-RESUME-001 断点续扫——pythonClassIndex.ts 顶部 import +5、
  // 字段+构造器段 +15、runScheduledScan 恢复块 +46(非均匀):688→706(+18)、
  // 1300→1366/1420→1486(+66)。出处随 baseline 锁步。
  // 2026-11-20(WARM-VISIBILITY-004 刀 B):pythonClassIndex.ts 顶部 import +2、
  // runScheduledScan 内 indexLog/进度块 +20(非均匀):774→776(+2)、
  // 1481→1503(+22)、1605→1627(+22)。出处随 baseline 锁步。
  // 2026-11-20(ENGINE-LIB-SCAN-005 刀2):runScheduledScan 起扫行剔除计数 +2
  // (1481 之后,非均匀):1503→1505、1627→1629。出处随 baseline 锁步。
  // 2026-11-20(ENGINE-LIB-SCAN-005 刀4):SCAN_CHUNK_SIZE 常量块扩写 +22(在
  // 全部锚点之前)+ 块前让路 +7(1481 之后,非均匀):776→798(+22)、
  // 1505→1534(+29)、1629→1658(+29)。出处随 baseline 锁步。
  // 2026-11-23(SCAN-NARROW 批):pythonClassIndex.ts scanDetailSink 字段块 +5
  // (355)、waitForInitialScan onProgress 注入面 +8(363/366,均在全部锚点前)
  // + pyProgress 镜像块 +4(1124,二三锚点前)→ 非均匀:798→811(+13)、
  // 1534→1551(+17)、1658→1675(+17)。出处随 baseline 锁步。
  // 2026-11-23(锚点放开腿批):pythonClassIndex.ts 顶部 import 块展开 +5(全部
  // 锚点前)、扫描根入行块 +5(1121 区)与锚点 await 块 +3(1268 区)落在二三锚
  // 点前 → 811→816(+5)、1551→1564(+13)、1675→1688(+13),真位重探。
  // 出处随 baseline 锁步。
  // 2026-11-24(共享原文缓存批):pythonClassIndex.ts 共享缓存 import +1(全部
  // 锚点前)、两处盘腿读改走缓存各 +4(~641/~1430)→ 816→821(+5)、
  // 1564→1572(+8)、1688→1696(+8),真位重探。
  // 2026-11-24(lane/typ-dictget 合并):lane 侧 MroImplementationOutcome 注入面
  // 类型块(+14)与 resolveMroImplementationOutcome(+69)按同题双裁弃用(机制留
  // pythonBaseChain 同源,收编其注明残差进 entityMapping/pythonBaseChain),
  // pythonClassIndex 回 38d6e015 形态 → 锚点维持 832/1583/1707,真位重探核实。
  // 2026-11-26(COM-EN 注释翻译批):全文件注释翻译非均匀位移,逐符号真位重探:
  // 832→924、1583→1800。出处随 baseline 锁步。
  // 2026-12-08 (import binding module-path strip): resolveSymbol's plain
  // `import a.b.c` arm grew +18 lines above every pythonClassIndex anchor
  // (uniform shift), re-probed 924->942; provenance follows the baseline lockstep.
  // 2026-12-10 (IDXRECON-14/15 rebase): parse-target-direct + version-graph
  // batches reshaped the composition-root region (non-uniform) — re-probed
  // 1539->1594, 2636->2721, 2820->2905; baseline section 7 citations follow.
  // 2026-12-11 (IDXRECON-16/17 contract batches): readiness contract tail reshaped
  // pythonClassIndex (non-uniform, composition-roots wait block above the def) --
  // re-probed 1594->660 joinWait, 2721->2726 resolveClassBase, 2905->2923 ①②;
  // baseline section 7 citations follow.
  // 2026-12-11 (IDXRECON-20 version-graph state): diff hunks are +26 (pythonClassIndex
  // imports), +2 (index-counts field), +16 (versionGraphState + fingerprint helpers).
  // joinWait is past the third hunk: 661->664, resolveClassBase 2768->2774, ①② 2969->2975 (the comment; the loop below followed);
  // the baseline section 7 / wait-point C citations follow.
  ['src/backend/pythonClassIndex.ts', 642, 'ensureCompositionRoots'],
  // 2026-11-29 (def module-split batch): interface def files now feed the
  // derivation (group.interfaceDefs collection block, +7 lines above the
  // entry), resolveClassBase re-probed 1800->1807; provenance follows the
  // baseline lockstep.
  // 2026-12-08 (import binding module-path strip): the same +18 uniform shift
  // above, resolveClassBase re-probed 1807->1825.
  // 2026-12-25 (pythonClassIndex split: scan/adoption/roots modules):
  // resolveClassBase re-probed 2794->1302, ①② two-pass 2995->1503,
  // ensureCompositionRoots wait 665->640 (instrumentation moved to
  // pythonCompositionRoots.ts:224, provenance follows the baseline lockstep).
  ['src/backend/pythonClassIndex.ts', 1304, 'resolveClassBase'],
  // 2026-11-07:DEMO-GAME-001 夹具扩容——pythonClassIndex.ts 组合根缓存注释块
  // +8 行(1345 前锚点),1376→1384(出处随 baseline 锁步)
  // 2026-11-26(COM-EN):①② 注释已译英文,真位 1707→1939,锚文本随真位更新。
  // 2026-11-29 (def module-split batch): interface-def collection block +7
  // lines above the entry, re-probed 1939->1946.
  // 2026-12-08 (import binding module-path strip): the same +18 uniform shift
  // above, re-probed 1946->1964.
  ['src/backend/pythonClassIndex.ts', 1505, '①② two-pass query'],
  // 2026-11-19(KODE-RESP-002):pythonClassIndex.ts 发现移出调度执行位——
  // 单飞字段块 +7、ensureDiscovered 重写 +22、零失败清表改覆盖式 +4(非均匀):
  // 767→774(+7)、1448→1481(+33)、1572→1605(+33)。出处随 baseline 锁步。
  // 2026-11-19(ENGINE-LIB-SCAN-005 刀1):pythonClassIndex.ts 引擎库路径滤除
  // 三接线点——onFileChanged 判据 +1、全量发现块 +7、按名懒查块 +5(非均匀):
  // 766→767(+1)、1435→1448(+13)、1559→1572(+13)。出处随 baseline 锁步。
  // 2026-11-06:KBE-CFG-001..005(2a87d77)工作区配置契约诊断——extension.ts
  // 顶部 import +4(1014 前锚点全 +4),activate 装配块 +136 落在 1432 之后:
  // onDidChangeTextDocument/flushQueued 锚点 +140(2155→2295/2235→2375);
  // languageProviders/diagnosticScheduler 等其余锚点经合并后真位复核不变
  // (本侧 6947a63 与 origin 9947c55 两路重探收敛同值)。出处随 baseline 锁步。
  // KODE-ARCH-001(2026-11-07):languageProviders.ts 纯移动拆分为
  // src/languageProviders/* 子模块——languageProviders.ts 锚点随拆分轮次逐轮
  // 真位重探到新模块文件,出处随 baseline 锁步;行映射由拆分脚本机械推导,
  // 零行为变更。

  // 2026-11-16(RUST-144 批 4):languageServices.ts 顶部 import +1
  // (SemanticTokensProvider/buildSemanticTokensLegend)与语义 token 注册块
  // +14(defProps 注册块之后)——前四打点 128/209/282/349 → 129/210/283/
  // 350(+1),750 → 765(+15,真位重探);出处随 baseline 锁步。
];

  // 2026-11-14(KSEM-SER-07):diagnostics.ts SER-07 push 块 + import 组累计
  // +4 行 → 两处打点锚 +4(191/204→195/208,真位重探),baseline §7 同步  // 2026-11-14(KSEM-SER-06):diagnostics.ts 顶部 import +3 + push 面锚定线移位(187/200→191/204),baseline §7 同步

  // 2026-11-17(RUST-177/KBE-007):types.xml 结构诊断与 def Persistent×ENTITYCALL
  // 诊断接线——diagnostics.ts import 并入既有行(打点锚 +3:201/214→204/217,
  // types 打点块在其后)、extension.ts 五调用点累计(onDidChangeTextDocument
  // 472→476,flushQueued 571→581)、validation.ts types 面两函数前插(validateDocument
  // 14→20、shadowObserveDefDocument 调用 38→44、validateEntitiesXmlDocument 256→265),
  // baseline §7 出处随本批锁步。
describe('perf baseline §7 调用链图结构面', () => {
  it('四条调用链的 mermaid 块齐备且都是 flowchart TD', () => {
    expect(mermaidBlocks.length).toBe(4);
    mermaidBlocks.forEach((block, index) => {
      expect(block.split('\n')[0].trim(), `第 ${index + 1} 块缺 flowchart 头`).toBe('flowchart TD');
    });
    expect(report).toContain('## 7. 主要调用链图');
    for (const heading of ['### 7.1 Hover', '### 7.2 Definition', '### 7.3 Completion', '### 7.4 Diagnostics']) {
      expect(report, `缺小节 ${heading}`).toContain(heading);
    }
  });

  it('标签引号配平、边只用 -->/-.->、每块等待点都进 class 列表', () => {
    const problems: string[] = [];
    mermaidBlocks.forEach((block, index) => {
      const quoteCount = (block.match(/"/g) ?? []).length;
      if (quoteCount % 2 !== 0) {
        problems.push(`块${index + 1} 双引号 ${quoteCount} 个,未配平`);
      }
      for (const line of block.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed === 'flowchart TD') continue;
        if (trimmed.startsWith('classDef ') || trimmed.startsWith('class ')) continue;
        if (NODE_LINE.test(trimmed)) continue;
        if (trimmed.includes('-->') || trimmed.includes('-.->')) {
          const pipes = (trimmed.match(/\|/g) ?? []).length;
          if (pipes % 2 !== 0) {
            problems.push(`块${index + 1} 边标签竖线未配平: ${trimmed}`);
          }
          continue;
        }
        problems.push(`块${index + 1} 不识别的行: ${trimmed}`);
      }
      const classLine = block.split('\n').find(line => line.trim().startsWith('class '));
      if (!/classDef waitPoint fill:#fff3cd/.test(block)) {
        problems.push(`块${index + 1} 缺 waitPoint 虚线框样式`);
      }
      if (!classLine || !/waitPoint/.test(classLine)) {
        problems.push(`块${index + 1} 没有把等待点编入 class 列表`);
      }
    });
    expect(problems, `mermaid 结构问题: ${problems.join('; ')}`).toEqual([]);
    expect(EDGE_OPERATORS.length).toBe(2);
  });
});

describe('perf baseline §7 调用链图取证面', () => {
  it('块内每个 file.ts:NNN 出处都能解析且不越界', () => {
    const unresolved: string[] = [];
    for (const block of mermaidBlocks) {
      let match: RegExpExecArray | null;
      CITATION.lastIndex = 0;
      while ((match = CITATION.exec(block)) !== null) {
        const [citation, file, rawLine] = match;
        let lines: string[];
        try {
          lines = sourceLines(`src/${file}`);
        } catch {
          unresolved.push(`${citation}(文件不存在)`);
          continue;
        }
        const line = Number(rawLine);
        if (line < 1 || line > lines.length) {
          unresolved.push(`${citation}(该文件仅 ${lines.length} 行)`);
        }
      }
    }
    expect(unresolved, `过期/越界出处: ${unresolved.join(', ')}`).toEqual([]);
  });

  it('承重锚点行首仍是所引符号(迁移即红)', () => {
    const drift: string[] = [];
    for (const [relative, line, expected] of ANCHORS) {
      const actual = sourceLines(relative)[line - 1] ?? '';
      if (!actual.includes(expected)) {
        drift.push(`${relative}:${line} 期望含「${expected}」,实际「${actual.trim() || '(空行)'}」`);
      }
    }
    expect(drift, `锚点漂移: ${drift.join('; ')}`).toEqual([]);
  });
});
