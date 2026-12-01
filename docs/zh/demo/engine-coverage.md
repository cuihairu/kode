# KBEngine 覆盖矩阵

demo 在真引擎上实际压到的面,逐区列出。每行背后至少有一个已验收批
和一份证据文件(见[验收证据](./acceptance))。

## 已压到的引擎面

| 引擎面 | demo 怎么压 | 哪里证明 |
| --- | --- | --- |
| 登录链 | loginapp 鉴权 → MySQL 账号行(首登自动建)→ baseapp 重定向 → 角色清单 → 选角/建角 → `giveClientTo` → `enterSpace` | bots 循环、Godot runner(022/023/027) |
| 实体生命周期 | `createCellEntity`、按发送时点携带 `hasClient` 的 cell-create 消息、进 cell 盖出生保护、死亡/重生 | 对象视图(029) |
| AOI / witness | 进/离视野带别名重编号,双段式离场(pending 旗标 → 周期 flush),优化位置流 | 对象视图(029):17 标记、19 进场、2 离场 |
| 属性同步 | def 旗标含组合别名(`CELL_AND_OTHER_CLIENTS` → `OTHER_CLIENTS`),流向客户端与 Godot 属性面板 | 面板(028):`reqPractice` 驱动经验 0→20 |
| 远程调用 | client→cell 方法管道(wire id 205:`[i32 eid][u16 compUID][u16 utype][args]`)、base↔cell 回调、cell→client 推送 | 对象视图经 `reqGoto`/`reqAttack` 完成击杀(029) |
| MySQL 持久化 | 账号行、重登 DBID 重绑、物品/宗门表、`onWriteToDB` 签名、启动自动加载恢复(`EntityAutoLoader`) | DB 往返(024)、导出链(025) |
| 空间管理 | 世界图进场、宗门副本图(`spaceIndex = 1000 + sectDbid`)、重生位置 | bots 循环(023)、宗门批 |
| 多服务组 / 跨服 | 同机双服务组(uid 取 env `UUID`,不启第二台 machine),全部客户端端口平移,共享同一 MySQL 库(双侧 `<shareDB>true</shareDB>`);实体归属由引擎 `kbe_entitylog` 行裁决(`serverGroupID` 对比加载方 uid):演武场持有角色期间,家服 custodian 的一次性探针加载被拒;落锁靠 `shouldAutoLoad=1` 的写(custody lock)注册 entitylog 行 | 跨服演武演练(036):10 PICKUP → 10 归属锁 → 10 仲裁拒绝 → 5 次 boss 击杀/回合收口 → 5 次回家 |
| 宗门职位 | 五级职位梯+权限矩阵在 base 侧判权;每次拒绝都落证据;名册 rank/dept 持久到 `tbl_Sect_members` 子表 | bots 职位演练(033):无权晋升被拒、记名→长老三升三降、dept=combat 且堂主=yes、踢人 10→9、邀请负例 |
| 任务系统 | `Task` base 实体持久化+开机 autoload 自动恢复;普通(主线/日常/支线)与宗门榜任务同一 Task 面;击杀/破境进度钩子;交付:经验在 base,金币/物品转 cell 侧背包入账,行删除走 `destroy(deleteFromDB=True)` | bots 接取演练(034):两类任务各走一遍接→做→交、宗门发榜+成员接榜、奖励 `bagGold` 到账、已交付行从 `tbl_Task` 消失 |
| NPC / Exposed 交互 | cell-only 静态驻留,由空间定时器孵出;交互走自身 cell 的 Exposed 面(`reqTalkNpc`/`reqTakeNpcOffer` 以目标 id 为参,bots 客户端无法直呼远端实体);应答 cell→cell 直回;NPC 领赏把世界任务交回普通接取面,或把宗门悬赏贴上任务榜(`posterDbid=0`) | bots NPC 演练(035):NPC SEEN 中继、对话文本推送、世界任务领赏接→交、宗门悬赏发榜+接榜+交付 |
| 邮箱 / 离线邮件 | `Mail` 仅 base 持久实体定义 schema;发信 = `createEntityLocally` + `writeToDB`(显式回调,引擎无默认 onDBWrite 钩子)落一行 `tbl_Mail` + `tbl_Mail_attachments` 子行,随后 `destroy()`(deleteFromDB 缺省 False,行比实体活得久);收件方从不加载该实体——取件/领取/删除全走 `executeRawDatabaseCommand` 行检查;领取奖励走真实 cell 背包(`Inventory.addItem`,怪物掉落同通道),全有或全无(背包装不下整份附件即整体拒发,行退回未读,客户端收到 `no-bag`),`onMailItemsGranted(dbid, ok)` 结算 | 邮件演练 via bots(037):伪领取拒绝 → 自寄带附件信 → 登录拉头 → 领取(背包 addItem + 状态翻转)→ 删除(主行+子行同清),留一封普通信件耐久存放供下次开机未读重放 |
| bots 组件 | 无头玩家 AI,客户端面只从 `scripts/bots/` 解析;登录→战斗→拾取→入宗全闭环 | bots(023) |
| wire 协议 | 包帧、组件握手(511/506/518)、分组件消息表、baseapp 周期 tick(id 11 / id 4) | godot 骨架(027)、对象视图(029) |
| 导出链 | 缺表探针、从活 def 导 schema | 导出链(025) |

## 已知引擎残留(已挂账,骑命名后续批)

- **wire id 4**:baseapp 周期性客户端通道消息,定长 2 字节负载,与
  id-11 tick 回包成对。loginapp 腿消息表把它误标成变长,偶发帧错位
  (流自愈)。修复 = 分腿消息表派发批。
- **优化位置流**:id 55/60(打包 xyz / xyz+y)Godot 客户端只计数未
  解码。修复 = 位置族解码批。
- **entities.xml 分化**:测试夹具保留训练语料变体(`Training*` 类型)
  属设计内;模板与夹具在此处有意不同。
- **收集类任务交付**:收集目标的任务在交付被拒
  (`collect-goal-not-wired`);纯规则交付校验面已 pytest 钉死。修复
  骑物品目标批。

## 尚未压到的面

计划批(见 `todo.md`)将补真机覆盖:邮件、容器物品。
这些**未交付**,不计入上表。
