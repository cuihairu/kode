# cultivation demo assets (KBEngine)

KBEngine 修仙 demo 的 Python 资产树(本体在仓库 `templates/assets`),配套引擎 fork
`templates/kbe`(cuihairu/kbengine,上游 0.1.2 基线;Linux/Windows 预编译二进制见
<https://github.com/cuihairu/kbengine/releases>)。

This is the cultivation-themed KBEngine demo asset tree. Engine fork lives in
`templates/kbe`; prebuilt binaries are on the fork's GitHub releases.

## 目录速览 / Layout

- `scripts/entity_defs/` 实体定义(Avatar/Monster/Pet/Item/Equipment/Talisman/Formation/Sect …);
  Avatar 的按模块游戏面拆在 `scripts/entity_defs/interfaces/`(Cultivation/Combat/Equip/Ride/
  Fashion/Social/PetKeeper/TalismanUser/SectMember/Trader/Partier/Shopper/BountyHunter/
  MercCaptain/OpsVip/FormationCaster),引擎经 `<Interfaces>` 合并回宿主
  (entitydef.cpp loadInterfaces,同名成员拒绝重复声明)
- `scripts/base/` `scripts/cell/` 基座/cell 双面脚本;`scripts/common/` 纯函数核
  (`cultivation.py` 境界/五行/堆叠/阵法规则 + pytest 钉死:`tests/python/`)
- `scripts/bots/` 无头玩家回路(bots 组件从 `scripts/bots/` 解析客户端面实体模块,
  客户端面实体须在此有同名类);`scripts/client/` 客户端桩
- `res/server/kbengine.xml` 服务端配置;`res/server/log4cxx_properties/` 日志配置
- `res/spaces/` `scripts/data/` `scripts/server_common/` 占位目录(sdk 模板惯例,按需填充)

## MySQL 建库 / Database

引擎需要 MySQL。默认约定(与 `scripts/run-demo-engine.sh` 的 `KBE_DEMO_DB` 一致):

- 主机:`127.0.0.1:3306`(可用 `KBE_DEMO_DB` 覆盖)
- 库名:`kode_demo`(起服前先建库;`KBE_DEMO_DB_RESET=1` 时脚本会重建干净库)
- 账号/密码在 `res/server/kbengine.xml` 的 `<databaseInterfaces>` 节配置

The engine expects MySQL. Defaults: host `127.0.0.1:3306`, database
`kode_demo` (create it before the first start); credentials live in
`res/server/kbengine.xml`.

## 起服 / Run server

仓库自带真引擎起服脚本(复制资产到独立运行目录后起 9 进程,验收锚见脚本头注):

```sh
scripts/run-demo-engine.sh start    # 起服(KBE_DEMO_ASSETS=templates/assets 验证本模板)
scripts/run-demo-engine.sh bots     # 起无头玩家回路
scripts/run-demo-engine.sh stop     # 杀引擎进程
scripts/run-demo-engine.sh clean    # stop + 删运行目录
```

引擎二进制也可从 fork release 手动展开后直接用 `templates/assets/start_server.sh`
起服(`cd kbe && ./start_server.sh` 布局,见 fork release 说明)。

## bots(无头验收)

`scripts/run-demo-engine.sh bots` 会跑登录→建角→进世界→自动战斗回路;
脚本与 bots 实体逻辑在 `scripts/bots/`。

## Godot 客户端 / Godot client

`templates/godot-client` 现有一个 **无头协议骨架**(非可视客户端):
GDScript TCP 直连引擎,登录链 loginapp→518→hello/login→onLoginSuccessfully→
baseapp→519 entity def 导入→loginBaseapp→onCreatedProxies→onLoginOK→
reqSelectAvatar→Avatar onEntityEnterWorld + 属性流,全部按线上字节序解包
(含属性/方法流的组件字节前缀)。13 锚点验收 runner 已在真机引擎
(kbengine master,含 PY_SSIZE_T_CLEAN 与 loginapp 登录 fall-through 两处
修复)上全绿:

```bash
scripts/run-demo-engine.sh start   # 起服
timeout 100 godot --headless --path templates/godot-client \
  --script res://scripts/acceptance_runner.gd -- \
  --account=godot001 --password=pwd123456 \
  --ip=127.0.0.1 --port=20013 --timeout=60 \
  --evidence=/tmp/godot-acceptance.log
```

退出码 0 = 全锚点绿;evidence 为 JSONL。**注意**:旧引擎二进制(无上述
两修复)会在登录面收到 code=19,骨架无法通过——必须用含修复的
kbengine master 重新构建的产物。

DEMO-GAME-028 数值面板已落:`scripts/kb/stats_panel.gd` 用 Label 行展示
HP/境界/经验/五灵根/宠物名册/宗门信息,绑 `avatar_props_changed` 信号
随属性推送刷新;灵石与背包暂无线上数据源,行内如实标注 "(no data source
yet)"。验收 `scripts/panel_runner.gd` 头less 真机全锚绿:面板行文本与
`format_rows(实时属性)` 逐行对拍,reqPractice 往返经验 0→20 触发信号刷新
(evidence `docs/acceptance-evidence/evidence/DEMO-GAME-028-panel.json`)。

DEMO-GAME-029 AOI 对象视图已落:`scripts/kb/object_view.gd` 展示视野内
实体清单(Avatar/Monster,Monster 行带 aiState 标签)+ 2D 俯视坐标标记
(世界 x→右、z→下,±80 覆盖视野半径,越界即验收红,不裁剪);AOI 进出
视野走优化流(506/509,别名表镜像增删)。实体行/标记格式为静态单源,
runner 从实体表重算同 dict 逐项对拍。验收 `scripts/object_view_runner.gd`
真机全锚绿(登录→建视图→邻居/怪物入表→行列与标记对拍→AOI 进/出均见→
space 解析),AOI 出视野由 runner 经 id 205 客户端→cell 通道
(Baseapp_onRemoteCallCellMethodFromClient)驱动 reqGoto/reqAttack 打死
视野内怪物触发;evidence
`docs/acceptance-evidence/evidence/DEMO-GAME-029-view.json`。引擎侧配套:
选角三路统一「先 giveClientTo 后 enterSpace」(cell-create 消息按发送时
clientEntityCall 定 hasClient,晚绑定补偿救不了已发出的 create——见
base/Avatar.py 头注)、出生保护 10 秒(怪物刷新环贴脸,过保护期免伤防
进门即被围殴)、Monster 补客户端面(entities.xml hasClient + aiState
CELL_AND_OTHER_CLIENTS,无客户端面的模块不进 AOI 视野流)。

已知残留:baseapp 心跳回包里有一条 wire id 4 定长消息(负载 2 字节,
与 id 11 tick 回包成对),客户端表按 loginapp 腿导出误标为变长→偶发
帧错位(流自恢复);修复挂在 per-leg 消息表派发批。优化位置流(55/60)
解码未接(位置仍走 511 快照),挂位置族解码批。

DEMO-GAME-033 宗门职位/权限/部门已落:MEMBER_INFO.rank/dept(019 起已
声明)接上真语义——五级职位梯(宗主/长老/内门/外门/记名,创宗者入
宗主,加入者记名起步)+ 三部门(战斗堂/丹药堂/任务堂,堂主=持堂的
长老兼任)。判权全在 `common/cultivation.py` 纯函数(职位梯、权限矩阵
邀请/踢人/晋升/发任务/开宗门图、踢人/派堂闸、堂主判定;由
`tests/python/test_cultivation_rules.py` SectRankTests 钉死);
`base/Sect.py` 的 promote/demote/kick/invite/setDept 全走守卫方法,
每次拒绝都落证据;`base/Avatar.py` 暴露 reqSectPromote/Demote/Kick/
Invite/SetDept 加创始人专属验收演练(reqSectRankDrill:无权尝试必须
被拒,授权梯与派堂必须落地,踢人移除一名记名成员)。真机:bots 在
第三次破境时发演练——无权晋升被拒、记名→长老三升再三降、
dept=combat 且 deptLeader=yes、踢出记名成员(名册 10→9)、对已在宗
目标的邀请被拒;tbl_Sect_members 保留宗主 rank 0、演练成员回到
rank 4 带 dept 1、被踢 dbid 不在册(evidence
`docs/acceptance-evidence/evidence/DEMO-GAME-033-sect-ranks.json`)。
集群注意:demo 游戏 bots 腿必须以 `KBE_DEMO_ASSETS=templates/assets`
启动——脚本默认指向夹具,那是训练语料变体,entities.xml 没有 demo
名册。

DEMO-GAME-034 任务系统已落:纯规则面 `common/quests.py`(任务目录
4 条:主线 q-main-beasts、日常 q-daily-slaughter、支线
q-side-breakthrough、宗门 sq-blood-pact;接取闸/击杀进度/就绪判定/
交付校验/奖励摘要,由 `tests/python/test_quest_rules.py` 18 例钉死)
+ `Task` 实体(base 侧持久,16 字段全落库,`writeToDB(None, 1)` 置
autoload 开机自动恢复)+ `QuestTaker` 接口(Avatar 第 18 个接口)。
普通任务与宗门任务同一 Task 面:宗门榜(QUEST_ENTRY 数组,长老+
PERM_ASSIGN_QUEST 可发,榜容 10)挂在 `Sect.questBoard`,成员
reqAcceptSectQuest 从榜接。交付结算:经验在 base 侧
(cellAddExperience),金币/物品经 cell 面 onQuestDeliver 入包——
背包组件旗标是 CELL_PUBLIC,base 侧无描述符(023 判例);行删除走
引擎删除面 `destroy(deleteFromDB=True)`(baseapp/entity.cpp:625,
base 实体没有独立 deleteFromDB 方法,真机第三轮抓到)。bots 在
5 级倍数触发接取演练(reqQuestDrill:普通腿+宗门腿各走一遍
接→做→交),收集类目标交付未接线(deny collect-goal-not-wired,
纯面钉死骑物品目标批)(evidence
`docs/acceptance-evidence/evidence/DEMO-GAME-034-quests.json`)。

DEMO-GAME-035 NPC 已落:`Npc` 实体(cell-only 静态驻留,不主动
攻击、无定时器;`npcKind` STRING 目录键,Space 孵出
n-world-guide/n-sect-hall 两尊)+ `NpcTalker` 接口(Avatar 第 19 个
接口)。交互走 Exposed 方法面:客户端对远端 NPC 不可直呼(bots
进程 cell 侧 client 恒 None),以自身 cell Exposed 方法带目标 id 为参
(reqNpcScan 进场扫一遍、reqTalkNpc 对话、reqTakeNpcOffer 领赏、
reqWalkToNpc 距离 5 外走近,速度 2)。纯规则面 `common/npcs.py`
(目录/对话文本/领赏闸:unknown-npc→not-offered→unknown-quest→
wrong-class 四级拒绝,由 `tests/python/test_npc_rules.py` 钉死)。
世界任务直发(走普通 reqAcceptQuest 面,支线 q-side-breakthrough
破境目标 2 次);宗门悬赏由堂官员贴榜(postNpcQuest,posterDbid=0
表 NPC 代发,榜容/防重闸复用),成员照常从榜接——bots 5 级倍数
触发 NPC 演练(reqNpcDrill:对话→领赏→接→做→交两腿各一遍)
(evidence `docs/acceptance-evidence/evidence/DEMO-GAME-035-npc.json`)。

DEMO-GAME-036 跨服演武场已落:同机双服务组(uid 取引擎 env `UUID`,
shell 的 `UID` 只读;组2=1002 且不启 machine——每宿主单例,组1 的
machine 注册双 uid)、共享同一 MySQL 库(双侧 `<shareDB>true</shareDB>`,
syncToDB 闸拒混合配置)、客户端端口/组件 id/热重载端口整体错开。
归属仲裁走引擎 `kbe_entitylog` 行(主键 dbid+type,带 serverGroupID):
`createEntityFromDBID` 在他组持有时拒载(`DBTaskLookUpEntityByDBID`,
dbmgr/dbtasks.cpp),锁行靠 `shouldAutoLoad=1` 的 writeToDB 注册。
玩法闭环:Avatar 5 级触发 `reqArenaEnter` → 客户端寄存回 Account、
行置 PENDING 后自毁(释放归属)→ ArenaMgr(组2 裁判)扫 PENDING 行
拾人,载入后写 ACTIVE+归属锁 → 家服 custodian 一次性探针被仲裁拒
(DENY 证据)→ 演武场雷达驱动打 boss(每 2s 复 ping 重盖 aiTargetId,
base 钩子 reqGoto+reqAttack)→ 击杀记 `arenaWins`、行置 RETURNED、
自毁释放归属 → 家服轮询发现 RETURNED 重载回家(HOMECOMING 带胜场)。
纯规则面 `common/arena.py`(状态 NONE/PENDING/ACTIVE/RETURNED、
进场闸、home_may_load 只认 RETURNED),由
`tests/python/test_arena_rules.py` 钉死(evidence
`docs/acceptance-evidence/evidence/DEMO-GAME-036-arena.json`:10 拾取
→10 归属锁→10 仲裁拒→5 boss 击杀/5 回合收口→5 回家)。

DEMO-GAME-037 邮箱已落:`Mail` 是仅 base 持久实体,只当 schema
写入器——发信时 `createEntityLocally` + `writeToDB`(显式回调,引擎
无默认 onDBWrite 钩子)落一行 `tbl_Mail` + 每个附件一行
`tbl_Mail_attachments` 子行(引擎嵌套 ARRAY 子表形状,035 已真机
验证),回调里 `destroy()`(deleteFromDB 缺省 False,行比实体活得
久)——邮箱就是数据库本身。收件方从不加载该实体:登录(及
`reqMailFetch`)拉未读头走 `executeRawDatabaseCommand` 行检查;领取
把附件经真实 cell 背包入袋(`Inventory.addItem`,怪物掉落同通道;先在
背包副本上预演,装不下整份即整体拒发、背包不动),cell 回 base
`onMailItemsGranted(dbid, ok)`:ok=1 只报成功(行已由条件 UPDATE 翻成
`sm_mailState=1`),ok=0 把行退回未读并推 `no-bag`;
删除连主行带子行一起清(引擎不级联手工 DELETE)。收件人以
`tbl_Avatar.sm_name` 解析。bots 演练(每次会话一次,在登录拉取回调里触发——那是 bots 会话
唯一稳定的回调窗口,037 真机判例:等级时刻会与 036 演武场收容
碰撞,62 次 Illegal access):伪领取拒绝锚 → 自寄带附件信 → 拉头
→ 领取(背包 addItem 证据)→ 删除(主行+子行同清);另留一封普通
信件耐久存放,下次开机登录拉取时以未读头重放。纯规则面 `common/mail.py`(校验上限、
领取/删除闸、字节行解码),由 `tests/python/test_mail_rules.py`
钉死(evidence `docs/acceptance-evidence/evidence/DEMO-GAME-037-mail.json`)。

DEMO-GAME-038 容器物品族已落:三档 `Parent=Item` 实体——
`SpatialRing`(收纳戒,4 格)/`StorageBag`(储物袋,12 格)/
`StorageSpace`(储物空间,40 格),每档 BASE+Persistent 的
`capacity` + `contents ARRAY<ITEM_INFO>`,dbmgr 开机即预建各自主表
+ 嵌套 `*_contents` 子表。Avatar 侧容器栏 `containerBar
ARRAY<UINT64>`(子表 `tbl_Avatar_containerBar`)只是摘要面:归属
解析走 ownerDbid+className 实体扫描(`_findContainer`),每档子表
各自编号,同一 avatar 三档的数值 dbid 可以重复,栏上一档一条。
存入:base 先过 `can_store` 闸(容量/合并预演,部分装得下也整单
拒绝、绝不截断),再 cell `containerTakeFromBag` →
`Inventory.takeItem`(`take_stacks`)→ 回 base 合并写行;取出:
base 过 `can_take` 闸 → cell `containerGrantItems` →
`Inventory.addItem`(怪物掉落同通道)→ 回 base 拆槽写行。bots 演练
(同登录拉取窗口触发):种子自足(`containerSeedItems` 走真实
addItem 通道,全新开机 bots 没有野怪击杀、邮件领取只给一份而
space 存入一次就要两份)→ 收纳戒超总量计数在 base 闸 `bad-count`
拒、同一计数过储物袋闸落到诚实的 `no-bag` cell 拒(两档上限差异,
背包从未被碰)→ space+ring 存入、ring 取出空转 → 第二次开机(不重
置库)EntityAutoLoader 零重建恢复全部行,并在本次存入之前重放上次
的 space 堆叠(`slots=1, rows from previous boots`)。纯规则面
`common/containers.py`(档位目录、存/取闸、合并/拆槽),由
`tests/python/test_container_rules.py` 钉死(evidence
`docs/acceptance-evidence/evidence/DEMO-GAME-038-containers.json`)。

DEMO-GAME-039 技能系统已落:`common/skills.py` 四技能表——炎枪
(单体,火,25力/10灵力/8秒冷)/霜华(AOE,水,18力/14灵力/12秒冷)/
石盾(自身增益,土,8灵力/20秒冷)/气罡(被动,金)。学习走
`skillSlots ARRAY<SKILL_SLOT>` 消费面(每技能一条 implementedBy 实现
对象;引擎 set 闸实测:裸 list 整体拒绝、裸 dict 静默落 def 默认——
只有 `SKILL_SLOT_DATA` 实例能 set+落库+恢复,engine 源码裁定后真机
三连证)。施放闸分两面:base 先过已学闸(`can_cast_base`),cell 面
过灵力(`mana` UINT32 OWN_CLIENT,重生按 def 默认回满)+逐技能冷却
(`lastCastAt`,拒绝载荷=剩余秒+1)。伤害 = `int(power ×
五行亲和)`,与 012 近战同一亲和表;结算 `onSkillEvent`(HIT/AOE/
BUFF/DENY/MANA)cell→base 中继。石盾期间受击减半,气罡常驻减 5。
bots 演练(同登录拉取窗口):学两技能 → 施放掉血 `dmg=25` + 灵力
`30→20→12` → 立即重施吃冷却拒 → 石盾 arm → 第二次开机(不重置库)
`skillSlots` 以实现对象原样恢复(`START slots=2` ×10,零重学)并
重跑全部锚。纯规则面由 `tests/python/test_skill_rules.py` 钉死
(evidence `docs/acceptance-evidence/evidence/DEMO-GAME-039-skills.json`)。

`templates/godot-client` now holds a **headless protocol skeleton** (not a
visual client): a GDScript TCP client that walks the real login chain
(loginapp -> 518 -> hello/login -> onLoginSuccessfully -> baseapp -> 519
entity def import -> loginBaseapp -> onCreatedProxies -> onLoginOK ->
reqSelectAvatar -> Avatar onEntityEnterWorld + property stream), decoding
the wire byte-for-byte including the component-byte prefix on property and
method streams. The 13-anchor acceptance runner passes on the live engine
(kbengine master with the PY_SSIZE_T_CLEAN and loginapp login fall-through
fixes); exit code 0 = all anchors green, evidence file is JSONL. Older
engine binaries fail the login face with code 19 — rebuild from fixed
kbengine master.

DEMO-GAME-028 adds the stats panel: `scripts/kb/stats_panel.gd` renders
HP / realm / exp / spirit roots / pet roster / sect info as Label rows
bound to the `avatar_props_changed` signal; spirit stones and bag have no
wire data source yet and say so honestly. The `scripts/panel_runner.gd`
acceptance passes headless on the live engine — every row is compared
against `format_rows(live props)`, and a reqPractice round trip advances
exp 0 -> 20 through the push (evidence
`docs/acceptance-evidence/evidence/DEMO-GAME-028-panel.json`).

DEMO-GAME-029 adds the AOI object view: `scripts/kb/object_view.gd` shows
the in-view entity list (Avatar/Monster, monster rows tagged with their
streamed aiState) plus a 2D top-down marker map (world x -> right, z ->
down, +-80 spans the view radius; out-of-span marks fail acceptance
instead of being clamped). AOI enter/leave rides the optimized stream
(506/509) with a client-side alias mirror. Entity rows and markers have a
single static formatting source; the acceptance runner recomputes the
same dicts from the live entity table and compares item by item. The
`scripts/object_view_runner.gd` probe passes headless on the live engine
(login -> view build -> neighbors/monsters tabulated -> rows and markers
compared -> AOI enter and leave both observed -> space face parsed); the
leave is triggered deterministically by the probe driving reqGoto/reqAttack
over the id-205 client->cell channel
(Baseapp_onRemoteCallCellMethodFromClient) to kill an in-view monster
(evidence `docs/acceptance-evidence/evidence/DEMO-GAME-029-view.json`).
Engine-side changes in the same batch: all three avatar-acquisition paths
now hand the client over BEFORE creating the cell (the cell-create message
carries hasClient as of send time; the late-bind compensation cannot rescue
a create already in flight — see base/Avatar.py), a 10-second spawn-protection
window (the monster spawn ring starts next to the origin, so a fresh spawn
was getting farmed down before the client saw its own enter-world push),
and Monster gained its client face (entities.xml hasClient + aiState
CELL_AND_OTHER_CLIENTS — a module without a client face is never streamed
into client views).

Known leftovers: one periodic baseapp->client wire id 4 message (fixed
2-byte payload, paired with the id-11 tick reply) is mislabeled variable by
the loginapp-leg table entry, causing occasional frame mis-splits (the
stream self-recovers); the fix rides the per-leg message-table dispatch
batch. Optimized position updates (55/60) are not decoded yet (positions
still arrive via the 511 snapshot); that rides the position-family decode
batch.

DEMO-GAME-033 adds the sect rank face: MEMBER_INFO.rank/dept (declared
since 019) now carry real semantics — a five-rank ladder (leader / elder /
inner / outer / probation, founder enters as leader, joiners at probation)
plus three departments (combat / pill / quest, hall head = elder holding
the dept). All judgment lives in `common/cultivation.py` pure functions
(rank ladder, permission matrix invite/kick/promote/assign-quest/open-map,
kick/dept gates, hall-head check; pinned by `tests/python/
test_cultivation_rules.py`); `base/Sect.py` enforces promote/demote/kick/
invite/setDept through guarded methods that log every denial, and
`base/Avatar.py` exposes reqSectPromote/Demote/Kick/Invite/SetDept plus a
founder-only acceptance drill (reqSectRankDrill: unauthorized attempts must
be rejected, the authorized ladder and dept assignment must land, kick
removes a probation member). Real-machine run: bots fire the drill at their
third realm-up — unauthorized promotes denied, the probation→elder ladder
and back, dept=combat with deptLeader=yes, a probation member kicked
(roster 10→9), invite of an already-sected target rejected; tbl_Sect_members
keeps leader rank 0, the drill member back at rank 4 with dept 1, and the
kicked dbid absent (evidence
`docs/acceptance-evidence/evidence/DEMO-GAME-033-sect-ranks.json`).
Cluster note: the demo-game bots leg must boot with
`KBE_DEMO_ASSETS=templates/assets` — the fixture default is the
training-corpus variant whose entities.xml lacks the demo roster.

DEMO-GAME-034 adds the quest system: a pure rule module
`common/quests.py` (catalog of 4 quests: main q-main-beasts, daily
q-daily-slaughter, side q-side-breakthrough, sect sq-blood-pact;
accept gate, kill progress, ready check, deliver check, reward summary,
pinned by `tests/python/test_quest_rules.py`, 18 cases) plus the `Task`
entity (base-side persisted, 16 fields all in the DB,
`writeToDB(None, 1)` sets autoload so live tasks restore on boot) and
the `QuestTaker` interface (Avatar's 18th). Normal and sect quests share
one Task face: the sect board (QUEST_ENTRY array, elder+ via
PERM_ASSIGN_QUEST posts, cap 10) hangs off `Sect.questBoard` and members
accept from it through reqAcceptSectQuest. Delivery settlement:
experience on the base (cellAddExperience), gold/item grant forwarded to
the cell face onQuestDeliver into the live bag — the bag component flags
are CELL_PUBLIC so the base side has no descriptor (023 ruling); row
removal goes through the engine delete face
`destroy(deleteFromDB=True)` (baseapp/entity.cpp:625 — base entities
have no standalone deleteFromDB method; caught on real-machine round
three). Bots fire the acceptance drill at every level-5 multiple
(reqQuestDrill: a normal leg plus a sect leg each walking accept→do→
deliver); collect-goal delivery is not wired yet (denied
collect-goal-not-wired, pure face pinned, rides the item-goal batch)
(evidence `docs/acceptance-evidence/evidence/DEMO-GAME-034-quests.json`).

DEMO-GAME-035 adds NPCs: the `Npc` entity (cell-only static presence,
never attacks, no timers; STRING `npcKind` as the catalog key; the space
spawns two — n-world-guide and n-sect-hall) plus the `NpcTalker`
interface (Avatar's 19th). Interaction rides the Exposed method face: a
bots client cannot call a remote entity directly (the cell-side client is
always None in the bots process), so every interaction is an own-cell
Exposed method carrying the target id as its argument (reqNpcScan sweeps
the roster on space entry, reqTalkNpc talks, reqTakeNpcOffer takes a
quest offer, reqWalkToNpc closes in from beyond range 5 at speed 2).
The pure rule module `common/npcs.py` (catalog, dialogue text, offer
gates in denial order unknown-npc → not-offered → unknown-quest →
wrong-class, pinned by `tests/python/test_npc_rules.py`). World offers go
straight to the normal accept face (side quest q-side-breakthrough,
realm goal ×2); the hall official posts its bounty to the board
(postNpcQuest, posterDbid=0 marks an NPC posting, board cap/dupe gates
reused) and members take it from the board as usual — bots fire the NPC
drill at every level-5 multiple (reqNpcDrill: talk → offer → accept →
do → deliver on both legs)
(evidence `docs/acceptance-evidence/evidence/DEMO-GAME-035-npc.json`).

DEMO-GAME-036 adds a cross-server arena: two service groups on one host
(uid from the engine's `UUID` env, shell `UID` is read-only; group 2 uses
1002 and skips `machine`, which is a per-host singleton registered by
group 1) share one MySQL database (`<shareDB>true</shareDB>` on both
sides; the syncToDB gate rejects mixed settings). Client ports, component
ids and hot-reload ports are shifted so the two clusters do not collide.
Custody is arbitrated by the engine's `kbe_entitylog` row (key dbid+type,
carrying `serverGroupID`): `createEntityFromDBID` refuses a dbid held by
the other group (`DBTaskLookUpEntityByDBID`, dbmgr/dbtasks.cpp), and the
lock row is registered by a `writeToDB(..., 1)` (shouldAutoLoad) call.
Round trip: an avatar at level 5 calls `reqArenaEnter` → the client is
parked back on the Account, the row is set PENDING and the avatar
destroys itself (releasing custody) → ArenaMgr (group-2 referee) sweeps
PENDING rows, loads each entrant, writes ACTIVE plus the custody lock →
the home custodian's one-shot probe is denied by arbitration (DENY
anchor) → the referee re-pings each entrant every 2s to re-stamp
aiTargetId and drive the base hook (reqGoto + reqAttack) against the boss
→ a kill increments `arenaWins`, sets the row RETURNED and destroys the
entrant → the home poll sees RETURNED, reloads the avatar and hands the
client back (HOMECOMING with the win count). Pure rules live in
`common/arena.py` (state NONE/PENDING/ACTIVE/RETURNED, entry gate,
`home_may_load` only accepts RETURNED), pinned by
`tests/python/test_arena_rules.py` (evidence
`docs/acceptance-evidence/evidence/DEMO-GAME-036-arena.json`: 10 pickups
→ 10 custody locks → 10 arbitration denials → 5 boss kills/5 round
closes → 5 homecomings).

DEMO-GAME-037 adds a mailbox: `Mail` is a base-only persistent entity
used purely as the schema writer — at send time `createEntityLocally` +
`writeToDB` (explicit callback; the engine has no default onDBWrite
hook) lands one `tbl_Mail` row plus one `tbl_Mail_attachments` child
row per attachment (the engine nested ARRAY child-table shape proven
live in 035), and the callback destroys the entity (deleteFromDB
defaults to False, the row outlives it) — the mailbox is the database
itself. Recipients never load the entity: login (and `reqMailFetch`)
pulls unread headers through `executeRawDatabaseCommand` row checks;
claiming pushes the attachment through the real cell bag
(`Inventory.addItem`, the monster-drop channel; replayed on a bag copy
first, a bag without room for the whole grant refuses it and keeps its
stacks) and the cell calls back `onMailItemsGranted(dbid, ok)` -- ok=1
reports the grant (the conditional reserve already flipped the row),
ok=0 reverts the row to unread and pushes `no-bag`; delete clears the
main row and the child rows together (the engine does not cascade
manual DELETEs). The recipient is resolved by `tbl_Avatar.sm_name`.
The bots drill (one-shot per session, fired from the login-pull
callback -- the one stable callback window a bots session owns; the
037 real-machine finding is that level-up moments collide with the 036
arena teardown, 62 Illegal-access rejections): bogus-claim deny anchor
→ send self-mail with attachment → fetch headers → claim (bag addItem
evidence) → delete (main + child rows gone); one plain letter stays
durable and replays as an unread header on the next boot's login pull. Pure rules live in `common/mail.py`
(validation caps, claim/delete gates, bytes row decoders), pinned by
`tests/python/test_mail_rules.py` (evidence
`docs/acceptance-evidence/evidence/DEMO-GAME-037-mail.json`).

DEMO-GAME-038 adds the container item family: three `Parent=Item`
tiers — `SpatialRing` (4 slots) / `StorageBag` (12) / `StorageSpace`
(40) — each a BASE+Persistent entity with `capacity` +
`contents ARRAY<ITEM_INFO>`; dbmgr pre-creates each tier's main table
plus its nested `*_contents` child table at boot. The avatar-side
container bar (`containerBar ARRAY<UINT64>`, child table
`tbl_Avatar_containerBar`) is a summary face: ownership resolves
through the ownerDbid+className entity scan (`_findContainer`), and
since each tier table numbers its own rows the three tiers of one
avatar can share a numeric dbid — the bar keeps one entry per owned
tier. Storing gates `can_store` base-side first (capacity / merge
preview; a partial fit is refused whole, never truncated), then the
cell takes the stacks out of the real bag (`Inventory.takeItem`,
`take_stacks`) and the base merges + writes the row; taking gates the
contents, grants back through `Inventory.addItem` (the monster-drop
channel), and splits the slot off the row. The bots drill (same
login-pull window) seeds its own store legs through that same bag
channel (`containerSeedItems` — bots have no kills on a fresh boot and
the mail claim grants one stack while the space put alone asks for
two), anchors the capacity caps (a count over the ring total denies
`bad-count` at the base gate while the same count passes the bag gate
to the honest `no-bag` cell deny — the bag is never touched), stores
into space + ring, round-trips the ring to empty, and on the second
boot (no database reset) the EntityAutoLoader restores every row with
zero re-creates and replays the previous session's space stack
(`slots=1, rows from previous boots`) before storing anything new.
Pure rules live in `common/containers.py` (tier catalog, store/take
gates, merge/split), pinned by `tests/python/test_container_rules.py`
(evidence
`docs/acceptance-evidence/evidence/DEMO-GAME-038-containers.json`).

DEMO-GAME-039 adds the skill system: a four-skill table in
`common/skills.py` — flame lance (single target, fire, 25 power / 10
mana / 8s cooldown), frost novae (aoe, water, 18 / 14 / 12s), stone
guard (self shield, earth, 8 mana / 20s) and qi mantle (passive,
metal). Learning rides the `skillSlots ARRAY<SKILL_SLOT>` consumption
face (one implementedBy instance per skill; the engine set-gate
rejects a raw list outright and a raw dict silently persists the def
default — only `SKILL_SLOT_DATA` instances round-trip set + persist +
restore, ruled from the engine source then machine-proven). Casting
gates split across faces: the base checks the learned side
(`can_cast_base`), the cell checks `mana` (UINT32 OWN_CLIENT, respawn
refills from the def default) and per-skill cooldowns (`lastCastAt`,
deny payload = seconds+1). Damage is `int(power × affinity)` on the
same five-element table the melee path uses; settlements relay
cell → base via `onSkillEvent` (HIT/AOE/BUFF/DENY/MANA). Stone guard
halves incoming damage while armed; qi mantle is a flat −5. The bots
drill (same login-pull window) learns two skills, casts a hit with the
mana deduction (`30→20→12`), recasts into the cooldown deny, arms the
shield, and on the second boot (no database reset) restores `skillSlots`
as impl instances (`START slots=2` ×10, zero re-learns) before
re-running every anchor. Pure rules are pinned by
`tests/python/test_skill_rules.py` (evidence
`docs/acceptance-evidence/evidence/DEMO-GAME-039-skills.json`).

## kode 走查入口 / Walking the tree with kode

用 kode(VSIX)打开本仓库后:

- 资产根(assets root):`templates/assets`
- 引擎根(engine root):`templates/kbe`

即可对 `entity_defs`↔`base`/`cell` 脚本做跳转/诊断/引用走查。

With the kode extension installed, point the profile's assets root at
`templates/assets` and the engine root at `templates/kbe`.
