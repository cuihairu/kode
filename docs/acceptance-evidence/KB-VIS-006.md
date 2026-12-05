# KB-VIS-006 — Network 带宽/包大小排行（真机验收）

日期：2026-12-05。验收环境：demo 引擎真机（machine/logger/interfaces/dbmgr/baseappmgr/cellappmgr/baseapp/cellapp/loginapp 九进程，cellapp telnet 127.0.0.1:33301）。

## 数据面

- `startProfile` profileType=3（`lib/helper/profile_handler.cpp` NetworkProfileHandler），每协议行 = name + send_count/send_size/send_avgsize/total_send_size/total_send_count + recv_*（totals 先 size 后 count）。
- 采集钩子：`lib/network/packet_reader.cpp` / `bundle.cpp` 调 `NetworkStats::trackMessage`；窗口内 send_size 自 handler 建立起累计，avgsize 与 total_* 为 MessageHandler 生命周期统计。
- 回包走 `ConsoleInterface::ConsoleProfileHandler`（CONSOLE_PROFILECB_MSGID=65503，console_helper.h 常量，payload=int8 type(3)+timinglen+ArraySize+行）。

## 关键修复：PROFILE_REQUEST_MSG_IDS 全表为臆造

旧表 {5:51002,...} 是 queryWatcher 固定 id +10000 的臆造值（`watcher 41002 → profile 51002`），真机上静默超时（13s 无响应）。引擎侧事实：

- `messages_fixed_defaults.xml` 只钉 queryWatcher/onExecScriptCommand/onAppActiveTick 等名字；**startProfile 不在其中**。
- `MessageHandlers::add`（lib/network/message_handler.cpp:139）对未钉名字按各 app 接口头文件声明序**顺延分配** id，跳过全局钉死的数字 id（`FixedMessages::isFixed(msgid)` 扫全表）。
- 推导结果（脚本模拟 + 真机命中验证）：cellapp=30、baseapp=46、dbmgr=38、loginapp=25、baseappmgr=23、cellappmgr=16、interfaces=15、bots=12；logger 接口虽声明 startProfile 但无实现（空 handle()），不入表。
- 真机验证：id=30 发往 cellapp1 后 10s 窗口回包 rows>0（连跑三次均 ok=1），证据见 `~/.claude/kb/kode/evidence/kbvis006-live-netprofile.txt`。

同表还修了 parseProfileFrame 的 totals 字段序（引擎写序 total_send_size 在 total_send_count 之前，tests/cov-debug-process.test.ts 夹具随改）。

## 呈现面

- 命令 `kbengine.networkProfile.show`（四文档闸齐：contributes.commands + activationEvents + package.nls.json/zh-cn + docs/guide/commands.md 及 zh 镜像）。
- 面板：组件下拉 + 采样窗输入（5-60s 夹紧，默认 10s）+ 开始/停止；连跑采样轮回填时间线；send/recv 横向柱（按窗口字节）、平均包大小散点、send 速率曲线（窗口字节÷窗长，取 top3）、全量表、最肥消息标注；静默轮以 errNoResponse 明示并停轮（不造假曲线点）。

## 对拍验收（todo 行原文要求）

同一 cellapp 上并行取 TS 窗口与 telnet `:networkprofile` 原始输出（timelen 同 10s）：

| 消息 | TS send_size | telnet send_size | TS avg | telnet avg |
| --- | --- | --- | --- | --- |
| Logger::writeLog | 72839 | 72801 | 82 | 82 |
| Cellappmgr::updateCellapp | 2200 | 2200 | 22 | 22 |
| Baseapp::onBackupEntityCellData | 41 | 41 | 41 | 41 |
| Cellapp::reqBackupEntityCellData | recv 8 | recv 8 | 8 | 8 |

- 名字交集 4/4 非 console 行；telnet-only 的 `console::profile` 是 telnet 命令自身回包流量，TS 窗口无此通道，符合预期。
- 生命周期 avgsize 两面 4/4 全等；生命周期 total 两面差 ≤ 一个窗长的迟到字节（telnet 快照晚 ~0.3s，故略大），无回归。
- 最肥消息 = Logger::writeLog（心跳日志写，demo 机关停时常态）；排行、散点、速率、表均由真实回包驱动。

## 门禁

- vitest：networkProfileWebView + cov-debug-process 70/70；全量套件见 commit 前跑批记录。
- `./node_modules/.bin/tsc` 0 错；eslint 0；CJK ratchet OK；mocha manifest parity 12 passing（新命令四文档闸）。
