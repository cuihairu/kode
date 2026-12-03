# demo 上手

以下命令全部从仓库根目录执行。集群脚本会把资产树复制到临时目录
(`~/.cache/kode-demo-engine-run`)并在那里启动真引擎,仓库树保持干净。

## 前置条件

- **MySQL**。默认值(与 `scripts/run-demo-engine.sh` 一致):主机
  `127.0.0.1:3306`,库 `kode_demo`(`KBE_DEMO_DB_RESET=1` 时自动
  建库);用 `KBE_DEMO_DB`、`KBE_DEMO_DB_USER`、`KBE_DEMO_DB_PASS`
  覆盖;引擎进程实际读的是脚本起服时生成到运行目录的 `kbengine.xml`(仓库内 `templates/assets/res/server/kbengine.xml` 只留上游注释示例,不带真实凭据)。
- **引擎二进制**。要么用 fork Releases 上的预编译资产
  (<https://github.com/cuihairu/kbengine/releases>,0.1.2:linux64
  tar.gz、win32 zip、SHA256SUMS),要么本地构建 fork master(早于
  `PY_SSIZE_T_CLEAN` + 登录兜底修复的旧二进制过不了登录面,报
  code 19)。

## 在 Kode 中启动开发服

在 VS Code 中打开 Demo 资产目录。在 **KBEngine Explorer → Get Started** 中选择引擎安装目录，再配置 `res/server/kbengine.xml` 的 MySQL 地址和凭据，并准备好对应数据库。「启动开发服」会检查配置和数据库连接并按依赖启动组件。状态栏显示「可登录」后，可以用下面的 Godot 命令验证登录并进入场景。

## 启动集群

```sh
scripts/run-demo-engine.sh start    # 起 9 进程集群
scripts/run-demo-engine.sh stop     # 停
scripts/run-demo-engine.sh clean    # 停 + 删运行目录
```

`start` 之后,loginapp 监听 20013 端口,baseapp 监听 20015(Godot
runner 连 20013,跟随重定向)。脚本级生命周期与玩法证据走 scripts
的 `evidenceLog()` 行。

## 跑无头 bots

```sh
scripts/run-demo-engine.sh bots
```

Bots 登录、选角/建角、走向怪物、战斗、结算击杀与奖励、入宗——
完整玩法闭环,无需显示。bot 进程输出落在 `logs-proc/bots.out`。

## 跨服演武场(双服务组)

036 跨服演练在同机跑两个服务组,共享同一个数据库。组1(家服)先起,
且只有它会重建库;组2(演武场)不启 `machine`(每宿主单例),并把
所有客户端端口、组件 id、热重载端口整体错开,避免两套集群抢绑定。
两侧都开 `shareDB`。

```sh
scripts/run-demo-engine.sh start                   # 组1,9 进程,重建库
scripts/run-demo-engine.sh bots                    # 家服玩家,5 级触发演练
KBE_DEMO_GROUP=2 scripts/run-demo-engine.sh start   # 演武场,8 进程
KBE_DEMO_GROUP=2 scripts/run-demo-engine.sh bots    # 演武场侧 bots
```

`KBE_DEMO_GROUP=2` 通过引擎的 `UUID` 环境变量把 uid 设为 1002
(shell 的 `UID` 是只读的),运行目录加 `-arena` 后缀,并且绝不重建
共享库。停服也带同一个变量
(`KBE_DEMO_GROUP=2 scripts/run-demo-engine.sh stop`);按组匹配组件
id 前缀,停一组不影响另一组。真机运行与全部锚点见
[验收证据](./acceptance)。

## 邮箱

邮箱不需要任何额外步骤:单组起服后 bots 在自己的登录拉取时触发邮件
演练(那是 bots 会话唯一稳定的回调窗口)。一封邮件就是发信时刻一个短命 `Mail`
实体写下的一行 `tbl_Mail`;收件方登录时(以及 `reqMailFetch`)拉取
未读头,领取把附件经真实 cell 背包(`Inventory.addItem`,怪物掉落
同通道)入袋,删除连行带附件子行一起清。演练邮件会被领取并删除;
另一封普通信件留在邮箱里,作为耐久的 `tbl_Mail` /
`tbl_Mail_attachments` 行,下次开机登录拉取时以未读头重放。

## 跑 Godot 无头客户端

`templates/godot-client/scripts/` 下有三个验收 runner。每个只有在
全部锚点通过时才退出 0,并写 JSONL/JSON 证据文件:

```sh
# 登录/协议链 13 锚
godot --headless --path templates/godot-client \
  --script res://scripts/acceptance_runner.gd -- \
  --account=godot001 --password=pwd123456 \
  --ip=127.0.0.1 --port=20013 --timeout=60 \
  --evidence=/tmp/godot-acceptance.log

# 绑定属性同步的属性面板(reqPractice 驱动经验 0 -> 20)
godot --headless --path templates/godot-client \
  --script res://scripts/panel_runner.gd -- \
  --account=godot002 --password=pwd123456 \
  --ip=127.0.0.1 --port=20013 --timeout=60 \
  --evidence=/tmp/godot-panel.log

# AOI 对象视图:实体清单 + 俯视标记;经 client->cell 管道发
# reqGoto/reqAttack,打死一只视野内怪物
godot --headless --path templates/godot-client \
  --script res://scripts/object_view_runner.gd -- \
  --account=godot003 --password=pwd123456 \
  --ip=127.0.0.1 --port=20013 --timeout=80 \
  --evidence=/tmp/godot-view.log
```

每次运行用新的 `--account`;未知账号首次登录自动创建。对象视图
runner 加 `--wire=1` 会额外十六进制转储低号 wire 消息,便于诊断。

## 改完再验

`templates/assets` 是唯一真源。集群跑的是副本,所以改了
`templates/assets` 下的 scripts/defs 之后必须重启集群(`start`
时会从仓库重新复制)。镜像树
`tests/fixtures/kbengine-demo-assets` 中被扩展测试语料覆盖的脚本
必须与模板逐字节一致——测试门禁强制这一点。
