# KB-VIS-001 前置核实：ENABLE_WATCHERS 与 telnet_service（2026-12-05）

> 任务单 `todo.md` KB-VIS-001 [P0]：核实目标 Linux 构建是否开 `ENABLE_WATCHERS`，确认 telnet_service 端口与口令配置位置。**这是全部 watcher 类面板的空/有开关**。Windows 腿=引擎源码分析+文档，不编译。
>
> 结论一句话：本 Linux 构建 `ENABLE_WATCHERS` **已生效**（8 个可查组件 `queryWatcher` 根路径全部非空，实测报告见 §2）；telnet 六端口全开、其中 4 个组件仍用引擎默认口令 `pwd123456`，改密步骤见 §4。
>
> 实测报告原件（探针脚本+完整证据日志）已落 `docs/acceptance-evidence/KB-VIS-001.md`（载体 commit `088b49e0`，探针 `scripts/kbvis001-watcher-probe.py`）。本文件是评审面归档，证据以该报告为准，此处给源码层 file:line 判据。

## 1. 宏开关状态：开（源码层判据）

- Linux 构建：`skills/kbengine-expert/references/source/kbe/src/build/common.mak:127-129`——`ifndef DISABLE_WATCHERS` 分支内无条件 `CPPFLAGS += -DENABLE_WATCHERS`。Makefile 无 `DISABLE_WATCHERS` 定义（全树 `.mak` grep 仅此一处 `-DENABLE_WATCHERS`、无一处 `-DDISABLE_WATCHERS`）⇒ 默认编进。任务单原述「仅 logger.vcxproj:102 有定义，Makefile 无」指的是 Windows vcxproj 分工程定义面；Linux 侧由 common.mak 统一注入，两平台一致。
- 关闭时的退化判据（面板空/有的代码依据）：`skills/kbengine-expert/references/source/kbe/src/lib/helper/watcher.h:494-501`——`#else` 分支 `WATCH_OBJECT` 退化为返回 NULL 的 `__addWatcher`，注册全丢；`profile.h:220-232` 的 `AUTO_SCOPED_PROFILE` 同理。宏未开时 `queryWatcher`/cprofile/对象池/线程池全不可用。
- 实测印证（Linux 真机，2026-12-05）：`run-demo-engine.sh start` 起 9 进程（fork 2.5.10，Nov 29 2026 构建），8 个可查组件 `queryWatcher` 根路径（空串查询）每组件返回 1 条子路径 `root`，`/root` 下 `ThreadPool/cprofiles/network/objectPools/stats/syspaths`（dbmgr 另有 `DBThreadPool/db_querys`）等真实子树 ⇒ **宏已生效，面板可开工**。machine 无 per-type query msgid（`WATCHER_QUERY_MSG_IDS` 表无 type 8），如实记录、与 kode 现表一致。
- 线格式判例（面板复用）：目录根查询路径用**空串**（发 `"/"` 反得空帧）；每查询恒回两帧（type0 值集+type1 目录），与 `src/backend/kbengineProtocol.ts` 的 `parseWatcherFrame`（:441）逐字节吻合。

## 2. telnet 面板空/有结论

- 面板面**有**：六端口全部实测认证通过（欢迎横幅 `welcome to <app>` + 口令接受即认证回执）。这是 telnet 类面板（KB-VIS-002 拓扑表 telnet 列、MEMTRACE/autoDebugpy 等）可以做的依据。
- 端口与口令的配置源：`skills/kbengine-expert/references/source/kbe/res/server/kbengine_defaults.xml` 每应用节 `<telnet_service>`（interfaces :260-267=33000、dbmgr :425-432=32000、cellapp :548-555=50000、baseapp :680-687=40000、loginapp :804-811=31000、bots :894-901=51000、logger :928-935=34000；口令一律 `pwd123456`、`default_layer=python`）；项目资产 `res/server/kbengine.xml` 同名节覆盖。
- 实测（demo 运行目录由 `scripts/run-demo-engine.sh:90-151` 改 baseapp/cellapp 口令改端口）：

| 端口 | 进程 | 口令 | 结果 |
| --- | --- | --- | --- |
| 31000 | loginapp | **默认 `pwd123456` 可登录** | accepted |
| 32000 | dbmgr | **默认 `pwd123456` 可登录** | accepted |
| 33000 | interfaces | **默认 `pwd123456` 可登录** | accepted |
| 34000 | logger | **默认 `pwd123456` 可登录** | accepted |
| 33300 | baseapp | `kbe-demo-base`（demo 覆盖） | accepted |
| 33301 | cellapp | `kbe-demo-cell`（demo 覆盖） | accepted |

- 认证协议判例（telnet 面板实现直接复用）：进命令必须以 `\r`（或 `\r\n`）结尾（`telnet_handler.cpp` onRecvInput 只认 CR/CR+LF/NUL 为回车）；口令错时服务端**静默留在 PASSWD 态**、不回拒绝文案（telnet_handler.cpp processCommand :553-565）。`src/backend/telnetClient.ts` 头注与实测一致。

## 3. 证据链

- 实测报告：`docs/acceptance-evidence/KB-VIS-001.md`（探针 `scripts/kbvis001-watcher-probe.py`，纯 stdlib，线格式与 `src/backend/kbengineProtocol.ts` 同源镜像；日志镜像席位 KB `~/.claude/kb/kode/evidence/evidence-kbvis001-probe-2026-12-05.log`）。
- 源码判据：本文件 §1-§2 全部 file:line。
- todo 收口：`todo.md:3482` `[x]`，证据行记载体 `088b49e02`。

## 4. 部署侧改密步骤（安全红线，未改密不得做一键连面板）

telnet 暴露任意 python 执行面（`telnet_handler.cpp:539-776`，默认层 `python`=远端代码执行面）。默认口令 `pwd123456` **必须先改且限内网**：

1. 不改引擎树 `kbe/res/server/kbengine_defaults.xml`（升级会丢）；在项目资产 `res/server/kbengine.xml` 给每个开了 `telnet_service` 的应用节覆盖口令（demo 惯例形如 `<baseapp><telnet_service><port> 33300 </port><password> <强口令> </password><default_layer> python </default_layer></telnet_service></baseapp>`），重启生效。
2. 首要目标：loginapp/dbmgr/interfaces/logger 四个仍用默认 `pwd123456` 的组件（本机实测全可登录）；口令至少 12 位且不含应用名。
3. 端口收敛：默认 31000..34000 全段 `0.0.0.0` 监听；各应用 `<internalInterface>` 已限内网（实测 192.168.5.188），再加防火墙只放行可信网段到 31000/32000/33000/33300/33301/34000。
4. kode 侧消费面：组件/派生端口由 Rust 核 `derive.telnet` 单源派生，口令由设置覆盖（`src/telnetDeriveTargets.ts`），无硬编码口令面——面板口令一律读设置，不落盘。
5. **红线**：改密完成前，telnet 面板不得做成一键连（会拿默认口令直连 31000-34000 的 python 执行面）；面板实现以「口令来自用户设置」为前置。
