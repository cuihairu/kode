# RUST-116 验收:语义 fixture 金标数据 + Rust/TS 差异分类账

日期:2026-11-16。验收对象:todo.md RUST-116(旧 SEM-014)「建立语义 fixture 金标数据,跨 Rust/TS 老逻辑差异必须人工分类审查」。

## 1. 判据词 → 实现面映射

| 判据词 | 实现面 | 语义 |
|---|---|---|
| 语义 fixture 金标数据 | `crates/kode-server/src/semantics_golden.rs`(`dump_semantics_golden`)+ frozen golden `crates/kode-server/tests/golden/semantics-facts.json` + 对拍测试 `tests/semantic_golden.rs` | 真实资产夹具 tests/fixtures/kbengine-demo-assets(65 语料文件)上,KSEM 纯库面产出整体快照:doclass 逐文件分类 65 行 / nav 三腿导航链 12 实体(含注册位属性+行号、def 段事实=hasXxx 旗标、Python 腿类位 AST 0 基)/ 忽略账 37 条(not-script-layout/entity-not-registered 诚实入账)/ 跨文件重复三面(干净语料钉空)/ rename 归属三分(语料逐 py + 内建/生成物两固定探针)。全数组显式排序,重放字节级可对拍 |
| 金标再生成纪律 | dump bin + 对拍测试失败文案 | 仅语料夹具或面语义变更时再生成;**差异必须先入本账(§3)人工审查,确认裁决后再再生成**——不得静默重生成吞掉 |
| 跨 Rust/TS 老逻辑差异必须人工分类审查 | 本文档 §3 分类账 | 裁决四档 = 精确升级 / 同语义双实现 / TS 独有消费面 / 真分歧待修;每条带证据(commit/测试/golden);**账内未登记的新差异不得合并**(纪律红线,测试失败文案内显式指回本账) |

## 2. 实现要点

- 模式沿 def-md5 golden 先例:dump bin(`cargo run -p kode-server --bin dump-semantics-golden`)+ 重放对拍(逐字节)+ 覆盖锚断言(corpusCount>20/Avatar 三腿/忽略账/两探针);
- 语料收集递归 read_dir 排序;doclass/nav/rename 分类复用既有纯库面(doclass/nav/rename_policy),零新语义逻辑——金标只做**快照与对拍**,不引入第二实现;
- 行号双口径原样保留(注册位 parser 1 基/类位 AST 0 基),逐字段在 golden 中可核;
- 模块测试 2 例(两次 dump 同字节/覆盖锚)+ 对拍测试 2 例(字节相等/锚面);

## 3. 差异分类账(人工分类审查记录)

| # | 面 | Rust 现状 | TS 老逻辑 | 裁决档 | 证据 |
|---|---|---|---|---|---|
| 1 | 实体注册重复(entities.xml 同名) | `doclass::duplicate_registrations`(RUST-112) | `entitiesXmlAnalysis` warning 诊断 | 同语义双实现(诊断发射属 TS 消费面,Rust 事实面待接线) | ba8fc3c3 / 引擎锚 entitydef.cpp:255-262 |
| 2 | 跨文件同池同名 def / 同文件重复类 | `doclass::duplicate_defs` / `duplicate_py_classes`(RUST-112,只报事实不选 winner) | 无对应 TS 面(lint `duplicate-definition` 只覆盖文件内) | Rust-only 新面 + 文件内面边界划分 | ba8fc3c3 |
| 3 | 实体三腿导航链 | `nav::EntityNavIndex`(RUST-110) | `defPythonParity`/`entityWizard` 布局推导(零散) | 同语义双实现(nav 统一面,消费接线归各域账行) | 14743c86 |
| 4 | 多 root 同名消解 | `roots::MultiRootRegistry`(RUST-111,显式序=IDE 约定) | 无对应 TS 面(引擎单 root 不合并) | Rust-only 新面(引擎真源边界诚实) | 7204b744 |
| 5 | 引擎 API/回调/内建对象/常量元数据 | `engine_meta`(RUST-113,seed 29 条+版本覆盖) | `engineVersion.ts` 版本设置键(PRESETS 归一) | 同语义双实现(版本归一属 TS 消费面,Rust 精确串不猜) | 4951883b |
| 6 | rename 归属策略与冲突预检 | `rename_policy`(RUST-114) | `defRenamer` def 成员级冲突(IDE-NAV-008/AUD-061) | 同语义双实现,成员级归 TS 不重复建模(RUST-114 模块 doc 钉边界) | 229f49a5 |
| 7 | Python 流推导(self_flow/typeOfExpr/localReturnType) | kode-python ruff AST 引擎 | TS 推导引擎(冻结为杀开关兜底) | **精确升级(已裁决)**——Rust 为主 TS 兜底,假阳性清除+真值补上 | d9765f08 / 92a24fc7 / d5e0bb74 / 81f57678(2026-11-11 精确性主车道 A→D) |
| 8 | def MD5 规范推导 | Rust 重放器(引擎 EntityDef::md5 字节序镜像) | TS defMd5Check | 字节对拍锁(golden: def-md5-parity.json) | 1cc63444 等 def-md5 账行 |
| 9 | provider 面(hover/completion/definition/diagnostics/flag-domains/wire) | Rust dispatch 输出 | TS provider 输出 | 字节对拍锁(golden: 6 份 *-parity.json) | crates/kode-server/tests/golden/ |
| 10 | 本金标(semantics-facts.json) | KSEM 纯库面快照 | 无逐面对应 TS 老逻辑(各面裁决见 #1-#6) | 快照锁(本账载体;后续重放差异按四档入账) | 本批 |
| 11 | 语料夹具行号位移(MRO-CHAIN demo 扩展:TrainingAvatar/TrainingMonster 尾追加 onCrossDay 遍历调度器) | `doclass` 两处 `class_end_line` 46→58 / 23→34,零语义事实增删(方法级事实不在采集面) | 无涉(纯夹具变更) | 夹具扩展快照锁步——裁决=预期位移,再生成合法 | 4ee6aae3(载体)/本批 MRO-CHAIN |
| 12 | 语料夹具快照位移三源(demo def 批系列新增 24 语料文件 + i18n py 注释英译移动 46 个 py 文件行位 + Avatar.def interfaces 拆分新增 16 个 interfaces/*.def) | corpusCount 66→104;python-entity facets 增(Equipment/Mall/Pet/Sect/Trade/Talisman/Formation 等 base/cell);def/interface 增 16 条;既有条目仅 `class_line`/`class_end_line` 成对位移,零语义事实删改(逐行 diff 核过) | 无涉(纯夹具变更) | 夹具扩展快照锁步——裁决=预期位移,再生成合法(金标自 718a26710 后未随 demo def 批与 i18n 批锁步,属补账非吞差异) | 718a26710..HEAD 19 commit(1ed50bd1a..7b906c7cf 等)+本批 interfaces 拆分载体 |
| 13 | 语料夹具行号位移(MEMMON-002 真机腿资产修补:`scripts/base/Activity.py` 尾追加 `reqActivityDrill` 诚实桩 7 行;`scripts/common/KodeHotReload.py` 第 19 行同行补 `INFO_MSG` 导入,零位移) | `doclass` 一处 `class_end_line` 114→121(base facet Activity);零语义事实增删(逐行 diff 核过:全文件仅此一键) | 无涉(纯夹具变更) | 夹具修补快照锁步——裁决=预期位移,再生成合法(8113c0777 先把本金标钉到不含该桩的提交语料,本行随桩落地补锁步;同批锁步 python-call-at / signature-help 两份对拍金标,差异同样只落这两个文件的 probeCount) | 本批 MEMMON-002 载体(与本行同 commit) |
| 14 | 语料夹具行号位移(全仓对抗审查 2026-12-01 修复批 lane A 邮件面:`scripts/base/Avatar.py` 邮件认领改逐行守卫(`_claimLookups`/`_claimReserved` 两集合 + `_claimHeld`/`_denyClaim`/`_releaseClaim`/`_mailOnCellLost`,认领/删除回调链改 `functools.partial` 带 dbid)+ 演练改按标题锁定自己那封邮件(两封发送的行号落地顺序不定);`base/Account.py` 名册归属路径/`cell/Avatar.py` mailTakeItems/`common/mail.py` claim_release_sql 同批) | `doclass` 一处 `class_end_line` 3009→3047(base facet Avatar,`class_line` 63 不动);零语义事实增删(逐行 diff 核过:全文件仅此一键) | 无涉(纯夹具变更) | 夹具修补快照锁步——裁决=预期位移,再生成合法(同批锁步 python-call-at / signature-help 两份对拍金标:仅 demo Avatar.py 一条目位移,probeCount 118231→120052/hitCount 7349→7389,新命中全落新代码 functools.partial/_claimHeld/_claimLookups/_claimReserved,signature-help 77 条目内容全同仅 52 条移行) | 本批 ADVREV 修复载体(与金标同 commit) |
| 15 | 语料夹具行号位移(全仓对抗审查 2026-12-01 复审三必修 R1 邮件附件全有或全无:`scripts/cell/Avatar.py` mailGrantItems 改先在背包副本上重放 `cultivation.merge_stack` 验包位、缺位整单拒绝并回调 `onMailItemsGranted(dbid, 0)`(+31 行);`scripts/base/Avatar.py` onMailItemsGranted 加 ok 参,ok=0 走 `_releaseClaim(dbid, "no-bag")` 回退 UNREAD 并推 no-bag 拒绝,无在途认领却收到 ok=0 记 WARNING(退款栈丢失)(+13 行);`entity_defs/interfaces/MailUser.def` onMailItemsGranted 加 `<Arg> UINT8 </Arg>` 且注释改写(注释 +3 行)) | `doclass` 两处 `class_end_line` base Avatar 3047→3060 / cell Avatar 648→679;零语义事实增删(逐键 diff 核过)。同批 15 份金标锁步再生成,差异全部只落上述三文件的行号/偏移/计数:semantics-facts(本行)/ def-md5(demo 样本流 onMailItemsGranted 多一 UINT8 参,+12 字节,md5 E5E8E3AE→5AC659FB)/ def-parity + symbol-parity(MailUser.def `onMailItemsGranted` args `[UINT64]`→`[UINT64, UINT8]`,后续 4 条目移行 +3/+4/+6/+6)/ schema-demo-assets(Avatar base_methods[86] args 1→2)/ completion(scenarioCount 1558→1560:MailUser.def 新 Arg 行多 2 探针,其余条目移行)/ hover(onMailItemsGranted argCount 1→2,注释文本随 def)/ definition / document-symbols / references / workspace-symbols(纯行号)/ references-semantic(probeCount 581→582)/ def-rename(demo 工作区 MailUser.def probeCount 3870→4185,130 条 symbolHits 偏移位移+Avatar.def/Monster.def 闭包检查冲突行位移,零条目增删)/ python-call-at(probeCount 396754→398738,hitCount 21499→21551:base Avatar `_releaseClaim` 新调用点 1350 行 +20 探针;cell Avatar +32 净增=`onMailItemsGranted` 回调 29/`plan.append` 17/`merge_stack` 2,`bag.addItem` 探针位随实参变短 −16)/ signature-help(resolvedCount 2465→2478:cell Avatar entries 31→33,新条目=`onMailItemsGranted(self, arg1: int, arg2: int)` 签名 ×3 替旧单参 ×1;base Avatar 77 条内容全同仅移行) | 无涉(纯夹具变更) | 夹具修补快照锁步——裁决=预期位移,再生成合法(再生命令与 #13/#14 同;逐键 diff 脚本核过零条目增删) | 本批 ADVREV 复审修复载体(与金标同 commit) |
| 16 | 语料夹具行号位移(全仓对抗审查 2026-12-01 复审跟进 R1 邮件 cell 丢失闭环:`scripts/base/Avatar.py` `_onClaimAttRows` 开头加预留守卫——行在途期间预留已被释放(丢 cell)则记 WARNING 丢弃该批行,不再向任何现存 cell 发放(+10 行);`_mailOnCellLost` 释放每笔预留的同时 `_denyClaim(dbid, "no-cell")` 当下应答客户端(+2 行);两处 docstring 改写零位移(+1/+2 行净)) | `doclass` 一处 `class_end_line` base Avatar 3060→3076;零语义事实增删(逐键 diff 核过:全文件仅此一键)。同批锁步 python-call-at(probeCount 398738→399645,hitCount 21551→21570:按行对齐后旧命中零丢失,新增 +19 全落两处新行——1279 行 `if mailDbid not in self._claimReserved():` +2、1338 行 `self._denyClaim(dbid, "no-cell")` +17;其余 107 文件逐字节同)/ signature-help(base Avatar 77 条目内容全同仅移行:25 条不动、1 条 +10、51 条 +16;probeCount 120638→121545/hitCount 7409→7428 为文件变长后的探针/命中聚合计数,与 python-call-at 同源) | 无涉(纯夹具变更) | 夹具修补快照锁步——裁决=预期位移,再生成合法(再生命令与 #13-#15 同;行对齐脚本核过:旧命中零丢失、新命中全落插入行) | 本批 ADVREV 复审跟进载体(与金标同 commit) |
| 17 | 语料夹具行号位移(GitHub CodeQL 安全批 2026-12-02:`scripts/base/Account.py` onLogonAttempt 停记口令——`INFO_MSG(ip, port, password)` 改 `INFO_MSG(ip, port)`,凭据不入日志(py/clear-text-logging 修复),附 2 行英文注释(+2 行净);`scripts/common/KodeHotReload.py` 热重载路径钉 `Path(file).resolve()` 规范化、下游唯一吃规范路径(py/clear-text-... 修复),文件变长 +137 探针位) | `doclass` 一处 `class_end_line` Account 345→347(实体面仅此一键);零语义事实增删(集合差 diff 核过:全金标仅 nav 账 Account 一条目换位,KodeHotReload 非实体不在 doclass 面)。同批锁步 python-call-at(probeCount 399645→399881,hitCount 21570→21590:仅 Account.py 14460→14559 纯探针位、KodeHotReload.py 18550→18687 探针+137/命中 +20 落 resolve 规范化调用;其余 106 文件逐字节同)/ signature-help(probeCount/hitCount 同源 399645→399881/21570→21590,变化面同上两文件) | 无涉(纯夹具变更) | 夹具修补快照锁步——裁决=预期位移,再生成合法(再生命令与 #13-#16 同:dump bin stdout 重定向;集合差脚本核过零条目增删) | 本批 CodeQL 安全批载体(与金标同 commit) |

| 18 | 语料夹具行号位移 + 新模块(DEMO-GAME 批 A 真机验收载体 2026-12-04:新增 `scripts/common/Evidence.py` 真机取证通道模块(open-append-close 写 `$KBE_DEMO_EVIDENCE`,非实体普通模块);`scripts/base/Avatar.py` 头部加 INFO_MSG 证据影子 + 装备演练 14 拍状态机(+390 行);`scripts/cell/Avatar.py` 头部同款 INFO_MSG 影子(+78 行)) | `doclass` corpusCount 144→145(Evidence.py 入账 class=other)+ 两处 class 界位移 base Avatar 78/3654→108/4044、cell Avatar 11/679→23/757;ignore 账 +1(Evidence.py, reason=not-script-layout);unknown 归属符号 +1(Evidence 模块符号)。零既有语义事实删改(逐行 diff 核过:全金标仅此四键)。同批锁步 9 份对拍金标:def-rename(symbolHitCount 8787→8965)/ completion / document-symbols / hover / python-call-at(fileCount 112→113,probeCount 460306→483831,hitCount 25436→27172,新探针全落演练机与 Evidence.py)/ references / references-semantic / signature-help / workspace-symbols / def-md5 | 无涉(纯夹具变更) | 夹具扩展快照锁步——裁决=预期位移,再生成合法(再生命令各测试自报;semantics 经本行裁决后再生) | 本批 DEMO-GAME 批 A 载体 a15f390eb(与金标同批) |

| 19 | 语料夹具扩展 + 行号位移(DEMO-GAME-041 redis 排行榜载体 2026-12-05:新增 5 文件——`scripts/base/RankMgr.py` 常驻排行单例 113 行、`scripts/common/rankings.py` 纯榜单规则、`scripts/common/redis_client.py` stdlib RESP2 客户端、`scripts/entity_defs/RankMgr.def` base-only 实体 def、`scripts/entity_defs/interfaces/RankGoer.def` 排行接口 def;`scripts/entity_defs/Avatar.def` 接口列尾加 RankGoer;`scripts/base/Avatar.py` rank 面 +102 行(import 1 + 查询/演练/回执方法块 101);`scripts/bots/Avatar.py` 客户端回执 + 演练触发 +15 行;`scripts/base/kbemain.py` RankMgr 引导 +12 行) | `doclass` corpusCount 145→150(+5 恰五新文件)+ 一处既有 class 界位移 base Avatar class_line 108→109 / class_end_line 4044→4146(+102)+ 新增 RankMgr 实体记录(class 8-113, facet base)与 RankGoer 实体记录(python 空);ignore 账 +2(rankings.py / redis_client.py, reason=not-script-layout);归属符号 +3(RankMgr=user-code,rankings / redis_client=unknown)。零既有语义事实删改(逐行 diff 73 行全归因)。同批锁步 13 份对拍金标:completion / def-md5 / def-rename / definition / diagnostic-layering / diagnostics / document-symbols / hover / python-call-at / references / references-semantic / signature-help / workspace-symbols(差异全落五新文件条目与 base Avatar 移行) | 无涉(纯夹具变更) | 夹具扩展快照锁步——裁决=预期位移,再生成合法(再生命令各测试自报;semantics 经本行裁决后再生) | 本批 DEMO-GAME-041 载体 9a2fcd3cf(与金标同批) |

账内规则:后续任何重放/对拍发现的新差异,**先入本表补行并给裁决档+证据,再谈合并**;「真分歧待修」档的修复必须有独立账行驱动,不允许借再生成静默对齐。

## 4. 测试与 prove-red

- 模块 2 例(dump 两次同字节/覆盖锚=语料规模+Avatar hasXxx 三段+忽略账+内建/生成物探针)+ 对拍 2 例(重放字节相等/锚面);
- prove-red 三靶(cp 备份+python3 变异+cmp 字节还原):① doclass 标签串变异 → 重放字节红;② 忽略账静默吞(not 入账)→ 重放红;③ def 段事实丢旗标 → 重放红(覆盖锚前置字节闸)。

## 5. 门禁(2026-11-16 实跑)

见 todo 勾行(与 RUST-114 批同轮全门禁口径;本批新增 semantic_golden 4 例 + golden 1045 行)。

## 6. 结论

判据词全落:语义 fixture 金标(真实资产语料全量快照+字节对拍+再生成纪律)与差异分类账(四档裁决+证据+合并红线)。整行 `[x]` 勾账。
