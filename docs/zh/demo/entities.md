# 实体模型

资产树在 `templates/assets/scripts`。实体类型声明在
`scripts/entities.xml`,定义在 `scripts/entity_defs/*.def`,脚本按面
拆在 `scripts/base/`、`scripts/cell/`、`scripts/client/` 与
`scripts/bots/` 下。

## 实体类型

| 实体 | 面 | 角色 |
| --- | --- | --- |
| Account | base | 登录代理;建角/复角、交客户端、再建 cell |
| Avatar | base + cell + client | 修士本体:修炼、战斗、背包、宗门、宠物 |
| Monster | cell + client | 妖兽,AI 状态机;流式 `aiState` 进客户端视野 |
| Pet | base + cell | 随行宠;跟随主人(5),超 20 传送 |
| Formation | base + cell | 锚点 10 半径内至多 5 人;每人 +10% 伤害 |
| Sect | base | 持久名册(上限 100)带职位梯与部门、宗门资金、宗门副本图、任务榜(QUEST_ENTRY 数组) |
| Task | base | 活体任务实例(16 持久字段:目标/进度/状态/奖励);`writeToDB(None, 1)` 置 autoload 开机恢复活行;已交付行走 `destroy(deleteFromDB=True)` 删行 |
| Npc | cell | 静态驻留(`npcKind` 目录键):对范围内(5)任意角色应答对话与领赏请求,应答直回调用者 cell(`onNpcTalkReply` / `onNpcOfferReply`) |
| ArenaMgr | base | 服务组2 的演武裁判:从共享库扫 PENDING 角色行,载入参赛者、写 ACTIVE 归属锁,驱动雷达战斗,超时强制送回 |
| Mail | base | 持久化邮件行载体:实体只在发信时落一行 `tbl_Mail`(`writeToDB` 后 `destroy()`——`deleteFromDB` 默认 False,行比实体长寿),附件走引擎嵌套子表 `tbl_Mail_attachments`;收件方全程 `executeRawDatabaseCommand` 行面操作,从不加载该实体 |
| Item | base | 持久物品载体(背包堆叠、仓库、邮件附件槽形状) |
| Equipment | base(Parent=Item) | 可穿戴:槽位、强化等级、属性加成 |
| Talisman | base(Parent=Item) | 充能 AOE 消耗品(威力 20、30s、次数) |
| Trade / Mall / Party | base | 交易、商城目录、队伍的会话面 |
| Spaces / Space | base(Space 另有 cell) | 世界/副本管理;宗门图 spaceIndex = 1000 + sectDbid |

## 接口

`scripts/entity_defs/interfaces/` 有 21 个接口 def(ROLE、
Cultivation、Combat、Equip、Ride、Fashion、Social、PetKeeper、
TalismanUser、SectMember、QuestTaker、NpcTalker、ArenaGoer、MailUser、
Trader、Partier、Shopper、BountyHunter、MercCaptain、OpsVip、
FormationCaster)。引擎加载时把它们合并进宿主
模块(`entitydef.cpp` loadInterfaces;同名成员引擎拒收)。Avatar 的
玩法面拆在这些文件里——例如 `reqAttack`/`reqGoto`/`reqRadarPing` 在
`Combat.def`,从调用点做的对象级跳转会落在声明接口文件上。
`NpcTalker` 承载 NPC 交互面(cell 侧扫描/对话/走近/领赏,base 侧
seen/talk 中继)。`ArenaGoer` 承载跨服演武进场面(base 侧暴露
`reqArenaEnter`,cell 侧回报 `onArenaKill`),并带 Avatar 持久化的
`arenaState` / `arenaWins` 信箱属性。 `MailUser` 承载邮箱面
(base 侧暴露 `reqSendMail` / `reqMailFetch` / `reqClaimMail` /
`reqDeleteMail`,客户端推送 `onMailHeader` / `onMailList` /
`onMailResult`,base→cell 的 `mailGrantItems` 发放——先在背包副本上预演、
全有或全无——及其结算钩子 `onMailItemsGranted(dbid, ok)`:ok=1 报成功,
ok=0 把已认领的行退回未读,邮件仍可领取;认领途中丢失 cell 则在丢失当下
退回预留并立刻以 `no-cell` 应答这笔挂起的认领)。

## 脚本面

- `base/` — 持久代理。`Avatar.__init__` 刻意不自行进图:三条取角
  路径都在 `enterSpace` **之前**先 `giveClientTo` 交客户端,因为
  cell-create 消息按发送时点携带 `hasClient`,晚到的 witness 挂载
  救不了已在飞的 create。
- `cell/` — 活体模拟。`Avatar` 战斗(攻击距离 3.5、伤害 15、冷却
  1.5s、每次进 cell 盖 10s 出生保护),`Inventory` 背包(20 格、
  堆叠),`Monster` + `monster_ai.py` 里的 AI 助手
  (待机/游荡/追击/攻击/回归,仇恨 12、攻击 2、脱战 30、游荡 8、
  速度 3)。
- `client/` — 客户端桩。模块必须存在于这里(或在 `entities.xml`
  打旗标),该类型才有客户端面;没有客户端面的实体永远不进客户端
  视野流。
- `bots/` — 无头玩家 AI。bots 组件解析客户端面实体模块**只从
  `scripts/bots/`**,所以每个有客户端面的实体类型都要有同名类
  (继承 bots 的 `Avatar`,镜像 def 层 `<Parent>` 链)。
- `common/` — 纯函数:`cultivation.py`(境界、五行相性、堆叠、阵法
  规则)由 `tests/python/` 下的 pytest 钉死;`DemoConsts.py` 存调参
  常数。

## 修炼数值

- 境界:炼气 → 筑基 → 金丹 → 元婴 → 化神,经验门槛
  0 / 100 / 300 / 900 / 2700。
- 五行相性伤害倍率:克 1.5、生 1.1、被克 0.8、中性 1.0
  (`cultivation.affinity`)。
- 法术:基础伤害 10,冷却 2s。击杀奖励:10 金、30 经验。
- 等级显示每 50 经验一跳;死亡 5s 后满血重生,带 10s 出生保护。
