# 验收证据

每个已验收的 demo 批都会在
`docs/acceptance-evidence/evidence/` 留一份机器写就的证据文件。本站
任何"功能可用"的说法背后都必须有一份这样的证据。

## demo 游戏证据文件

| 文件 | 批 | 证明什么 |
| --- | --- | --- |
| `DEMO-GAME-022-evidence.log` | 022 | 首次真机验收:引擎在 demo 资产上启动,登录链通,evidenceLog 通道 |
| `DEMO-GAME-023-evidence.log` | 023 | 无头 bots 跑通完整玩法闭环(登录→战斗→拾取→宗门) |
| `DEMO-GAME-024-evidence.log` | 024 | DB 往返:MySQL 持久化、重登 DBID 重绑、自动加载恢复 |
| `DEMO-GAME-025-evidence.log` | 025 | 后端导出链(活体 schema 导出、缺表探针) |
| `DEMO-GAME-026-walk.jsonl` | 026(+GAP-B/C) | 11 面编辑器走查矩阵全绿(见[走查](./walkthrough)) |
| `DEMO-GAME-027-godot.json` | 027 | Godot 客户端骨架过真登录链(协议握手、组件字节线格式) |
| `DEMO-GAME-028-panel.json` | 028 | 绑定属性同步的属性面板(`reqPractice` 驱动经验 0→20,13 锚) |
| `DEMO-GAME-029-view.json` | 029 | AOI 对象视图:13 锚——16 邻居、7 怪物、17 标记、19 进场、2 离场、70 次战斗攻击、一次经 client→cell 管道的视野内击杀 |
| `DEMO-GAME-034-quests.json` | 034 | 任务系统:普通(主线/日常/支线)与宗门榜任务各走一遍接→做→交,奖励进活体 cell 背包(`bagGold` 到账、经验在 base),已交付行从 `tbl_Task` 删除 |
| `DEMO-GAME-035-npc.json` | 035 | NPC:cell-only 静态驻留,经自身 cell Exposed 面对话与领赏;世界领赏按普通任务交付,宗门领赏由堂官员贴榜(`posterDbid=0`)、成员从榜接 |
| `DEMO-GAME-036-arena.json` | 036 | 跨服演武场:两个服务组(家服 uid 1000 / 演武场 uid 1002)共享一个 MySQL 库;演武场持有角色时归属仲裁拒绝家服加载(`kbe_entitylog.serverGroupID`),击杀 boss 记一胜,角色带持久结算结果回家服 |
| `DEMO-GAME-037-mail.json` | 037 | 邮箱:bots 演练自寄一封带附件的信(`writeToDB` 落 `tbl_Mail` + `tbl_Mail_attachments` 行),登录拉取推未读头,伪领取被拒,领取经真实 cell 背包(`Inventory.addItem`)入袋并翻 `sm_mailState`,删除连主行带子行同清;留一封普通信件耐久存放供下次开机未读重放 |

同目录其他证据文件(`KB-GC-*`、`RW-REFS-*`、`SWITCH-DEGRADE-*`、
`COREDISCOVER-*`、`DEMO-GAME-004`)属于扩展侧战役,不是 demo 游戏
批的证据。

## 一批要拿出什么才算数

- 功能跑在**真引擎集群**上(不是 mock):起集群、跑对应 runner 或
  bot 面、留 JSONL/JSON/log 输出。
- 锚点是断言出来的,不是肉眼看的:每个 runner 只有全部锚点通过才
  退出 0,证据文件逐锚列出。
- 仓库测试门保持绿(vitest、mocha、语料触面 crate 的 cargo、
  clippy)后才 commit+push。

## 再生证据

Runner 默认写到 `/tmp`(命令见[上手](./getting-started));验收通过
的副本提交在 `docs/acceptance-evidence/evidence/`。同名账号重跑
runner 只覆盖 `/tmp` 输出——已提交的证据保持不动,直到新的验收
运行有意替换它。
