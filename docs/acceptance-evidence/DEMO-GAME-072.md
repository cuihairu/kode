# DEMO-GAME-072 Windows 起服脚本验收证据

- 日期:2026-12-05(Windows 真机腿,本机 imac/Windows 11 Pro 10.0.26300)
- 载体:`scripts/run-demo-engine.bat` + `tests/runDemoEngineBat.test.ts`(win32 契约钉,非 win32 skip)
- 合同对齐:`run-demo-engine.sh` 同名环境位(KBE_DEMO_DB/DB_USER/DB_PASS/ASSETS/DB_RESET/RUN/GROUP/NIC/MYSQL_BIN)+ start/stop/bots/clean 四动作 + 建库重置(同一 DROP/CREATE SQL,group2 共库跳过)+ KBE_DEMO_EVIDENCE 证据位 + cid 矩阵(group1 原值/group2 arena 变换 9+首字符+去第二位)+ 客户端端口 +100 位移 + telnet 端口组
- Windows 侧取舍(注释面如实落档):engine 二进制面沿用上游 start_server.bat 惯例(KBE_ROOT\kbe\bin\server,DEMO-GAME-030/031 分发),scaffold 只做环境装配;stop 用 PowerShell Win32_Process 按 cid 前缀过滤杀进程(pkill -f 的组作用域孪生);无 stdbuf 行缓冲孪生(锚实时性差异注记在脚本头);mysql 客户端走 MYSQL_PWD 环境位非命令行明文
- **真机引擎起服锚(Spaces created/spawn done/onEnterSpace)待引擎二进制窗口**:本机 `~/workspaces/kbengine/kbe/bin/server` 无 .exe(仅 dll/properties),MySQL 客户端也不在 PATH——起服链按合同顺序在两道闸如实中止;两闸之后的行为(9/8 进程拉起+logs-proc 重定向)由合同钉+装配面已验部分覆盖

## 1. 真机干跑记录(2026-12-05,逐动作)

```
$ cmd /c scripts\run-demo-engine.bat                 # 无参
Usage: scripts\run-demo-engine.bat | start | bots | stop | clean   → exit 2

$ cmd /c scripts\run-demo-engine.bat stop
engine processes stopped (group=1)                                  → exit 0

$ cmd /c scripts\run-demo-engine.bat start          # 无 mysql(默认 PATH)
run dir: C:\Users\cui\.cache\kode-demo-engine-bat-verify (group=1 nic=192.168.5.117 db=127.0.0.1:3306/kode_demo)
run-demo-engine: mysql client not found (set KBE_DEMO_MYSQL_BIN)    → exit 1
# 运行目录已装配:资产全拷(17 项,含 scripts/entities.xml)+ .vscode 剥离
# + res/server/kbengine.xml 生成(dbmgr host/port/dbName/shareDB+全组件 internalInterface+telnet 33301/33300)
# [System.Xml.XmlDocument].Load 解析 OK(良构 XML)

$ cmd /c scripts\run-demo-engine.bat start          # 假 mysql(exit 0)继续走链
database kode_demo reset on 127.0.0.1:3306/kode_demo
fake-mysql-ok + -h 127.0.0.1 -P 3306 -u root -e "DROP DATABASE IF EXISTS kode_demo; CREATE DATABASE kode_demo;"
KBE_ROOT=... / KBE_RES_PATH=...(分号+正斜杠,上游 Windows 惯例)/ KBE_DEMO_EVIDENCE=...\evidence.log
run-demo-engine: engine binary not found: "...\kbe/bin/server/machine.exe"   → exit 1(引擎二进制闸,如式中止)

$ KBE_DEMO_GROUP=2 cmd /c scripts\run-demo-engine.bat start
run dir: ...-arena (group=2 nic=192.168.5.117 ...)
db reset skipped (group2 shares the home database; reset only from group1)   # 不碰共库
(同闸中止于 logger.exe)
# group2 xml 注入核对:externalTcpPorts_min 20113/http_cbport 21113/baseapp 20115..20119+UDP 20105..20109/
# interfaces port_min 30198..30199/telnet 33401+33400 —— 与 .sh group2 端口组逐值一致

$ cmd /c scripts\run-demo-engine.bat bots           # 未装配运行目录
run-demo-engine: run dir not prepared at "...", run start first    → exit 1

$ cmd /c scripts\run-demo-engine.bat clean
cleaned C:\Users\cui\.cache\kode-demo-engine-bat-verify            → exit 0(目录实测消失)
```

- cid_arena 变换独立复核:logger `1129653375331859700→9129653375331859700`、bots `8129652375332859701→9829652375332859701`(与 .sh printf 变换逐位一致)

## 2. 测试钉(Windows 真机跑)

`pnpm vitest run tests/runDemoEngineBat.test.ts tests/demoGameTemplate.test.ts tests/hotfixSpellingGate.test.ts`
→ **3 文件全绿**(runDemoEngineBat 8 例 win32 实跑;拼写门 0 命中)。CI(ubuntu)腿 skip(.bat 为 Windows 面),与 iOS/鸿蒙「先写码后真机」判例同口径。

## 3. 残差(如实)

- 真机引擎起服全链锚:待引擎二进制窗口(见上)
- bots 动作的真机行为(固定 --cid 账号名锚):同窗口
