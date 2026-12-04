# KB-VIS-001 前置核实报告：ENABLE_WATCHERS 与 telnet_service（2026-12-05 实测）

> todo KB-VIS-001 要求的实测报告。**任何 KB-VIS watcher 类面板开工前先读这份报告**。
> 结论一句话：本 Linux 构建 ENABLE_WATCHERS **已生效**（8 个组件 queryWatcher 根路径全部非空）；
> telnet_service 六端口全部开着、其中 4 个组件仍在用引擎默认口令 `pwd123456`（见 §3 改密指令）。

## 1. 实测环境

- 引擎树 `~/workspaces/kbengine`（fork BigWorld-Engine-14.4.1，欢迎横幅实测 `Version: 2.5.10 … Built: 10:19:37 Nov 29 2026`），二进制 `kbe/bin/server/`。
- 起服方式：`scripts/run-demo-engine.sh start`（运行目录 `~/.cache/kode-demo-engine-run`，db `kode_demo`），9 进程齐（machine/dbmgr/loginapp/baseappmgr/cellappmgr/cellapp/baseapp/logger/interfaces），测完 `stop`。
- 探针：`scripts/kbvis001-watcher-probe.py`（纯 stdlib，线格式与 `src/backend/kbengineProtocol.ts` 同源镜像：UDP :20086 machine 发现 msg 4 → 逐组件 TCP 发 `queryWatcher`（per-type msgid 表 `WATCHER_QUERY_MSG_IDS`）→ 解析 65502 WATCHERCB）。证据日志：本地 `docs/acceptance-evidence/evidence/KB-VIS-001-probe.log`（*.log 不入库），镜像存席位 KB `~/.claude/kb/kode/evidence/evidence-kbvis001-probe-2026-12-05.log`（2026-12-05 07:00 本机，37 行全量）。

## 2. queryWatcher 根路径实测（空=宏未开的判据）

**结果：全部非空。根路径（空串查询）每组件返回 1 条子路径 `root`；`/root` 下一层有真实子树与值。**

| 组件 | 根子路径数 | /root 子键 |
| --- | --- | --- |
| dbmgr | 1 (`root`) | DBThreadPool, ThreadPool, cprofiles, db_querys, network, objectPools, stats, syspaths |
| loginapp | 1 (`root`) | ThreadPool, cprofiles, network, objectPools, stats, syspaths |
| baseappmgr | 1 (`root`) | 同 loginapp 六键 |
| cellappmgr | 1 (`root`) | 同 loginapp 六键 |
| cellapp | 1 (`root`) | 同 loginapp 六键 |
| baseapp | 1 (`root`) | 同 loginapp 六键 |
| logger | 1 (`root`) | cprofiles, stats |
| interfaces | 1 (`root`) | 同 loginapp 六键 |
| machine | —（无 per-type query msgid，`WATCHER_QUERY_MSG_IDS` 表无 type 8，与 kode 现表一致） | — |

- `/root` 值面实测：baseapp 11 条、dbmgr 12 条（gametime/globalOrder/componentID 等，UINT32/UINT64 混合），logger 0 条（纯目录）。
- 线格式判例（探针实测钉死，供后续面板复用）：**目录根查询的路径是空串**（发 `""`→ 返回 rootPath `/` + 子键；发 `"/"` 反而返回空帧）。每查询恒回两帧：一帧 type=0 值集（可空）+ 一帧 type=1 目录（rootPath + 子键 CString 连排，无计数前缀）——与 `parseWatcherFrame`（kbengineProtocol.ts:441）逐字节吻合。
- **判据落定：ENABLE_WATCHERS 在本构建生效，KB-VIS 面板可开工**；telnet 密码面见 §3。

## 3. telnet_service 实测端口与口令（全部实测认证通过）

配置源：引擎默认 `kbe/res/server/kbengine_defaults.xml` 每应用一节 `<telnet_service>`（interfaces :260-267=33000、dbmgr :425-432=32000、cellapp :548-555=50000、baseapp :680-687=40000、loginapp :804-811=31000、bots :894-901=51000、logger :928-935=34000，口令一律 `pwd123456`、`default_layer= python`）；项目侧 `res/server/kbengine.xml` 同名节覆盖。

实测（欢迎横幅 + 口令认证全部通过；demo 运行目录由 `scripts/run-demo-engine.sh:90-151` 把 baseapp/cellapp 改口令改端口）：

| 端口 | 进程 | 口令 | 结果 |
| --- | --- | --- | --- |
| 31000 | loginapp | **默认 `pwd123456` 可登录** | accepted |
| 32000 | dbmgr | **默认 `pwd123456` 可登录** | accepted |
| 33000 | interfaces | **默认 `pwd123456` 可登录** | accepted |
| 34000 | logger | **默认 `pwd123456` 可登录** | accepted |
| 33300 | baseapp | `kbe-demo-base`（demo 覆盖） | accepted |
| 33301 | cellapp | `kbe-demo-cell`（demo 覆盖） | accepted |

- 认证协议判例（供 MEMTRACE-001/autoDebugpy 复用）：进命令行必须以 **`\r`（或 `\r\n`）结尾**（telnet_handler.cpp onRecvInput 只认 CR/CR+LF/NUL 为回车）；口令错时服务端**静默留在 PASSWD 态**不回拒绝文案（telnet_handler.cpp processCommand :553-565），`src/backend/telnetClient.ts` 头注与实测一致。
- 版本横幅即认证回执：`welcome to <app>\r\nVersion: 2.5.10 …`。

### 部署侧改密指令（内网开发机/iMac 照抄）

1. 不要改引擎树 `kbe/res/server/kbengine_defaults.xml`（升级会丢）；在**项目资产** `res/server/kbengine.xml` 里给每个开了 telnet_service 的应用节覆盖口令（demo 惯例形如 `<baseapp><telnet_service><port> 33300 </port><password> <强口令> </password><default_layer> python </default_layer></telnet_service></baseapp>`），重启生效。
2. 首要目标：loginapp/dbmgr/interfaces/logger 四个仍用默认 `pwd123456` 的组件（本机实测全可登录）；口令至少 12 位且不含应用名。
3. 端口收敛：默认 31000..34000 全段 `0.0.0.0` 监听；telnet 默认层是 python（等于远端任意代码执行面），只应暴露在内网网卡/本机回环（资产 `kbengine.xml` 各应用 `<internalInterface>` 已限内网 192.168.5.188；再加防火墙只放行可信网段到 31000/32000/33000/33300/33301/34000）。
4. kode 侧消费面（改完即对上）：组件/派生端口由 Rust 核 `derive.telnet` 单源派生，口令由设置覆盖（`src/telnetDeriveTargets.ts`），无硬编码口令面。
