# KODE-MEMMON-002 真机验收证据:内存监控面板改骑 machine 广播 + watcher 共享数据面

- 日期:2026-11-30
- 目标:内存监控面板不再依赖 telnet 取样器(Linux-only,Windows 上恒失败),目标组件来自 machine discovery,RSS ← machine 广播 `usedmem`/`mem`,实体数 ← `extradata`,对象池计数 ← watcher `objectPools/*`(watcher 无返回时诚实隐藏);与服务器监控共用一条数据管线(`src/backend/componentMetricsSource.ts`);无 telnet 回退
- 真机:cuihaitao(Windows 10.0.26300)。引擎 fork 跑在该机 WSL2 mirrored 模式 distro `kode-demo`(Ubuntu 26.04,glibc 2.43 = 引擎二进制地板),9 组件全部绑 loopback,由 systemd unit `kode-engine.service` 拉起;demo 资产 = `templates/assets`(Activity 语料);VS Code 1.148.0 + 本仓库 VSIX(0.2.1)
- 命令面:全部经 fleetd `host ps1` / `host shot`(本机不手搓脚本通道);脚本文件是经 herestring 落到对端 `C:\Users\admin\wsl-dl\` 的落地物

## 1. 数据面真机证据(生产模块探针,2026-11-30 22:34)

面板的数据面 = `src/backend/componentMetricsSource.ts` 的 `collectComponentScan`。用 esbuild 把该生产模块打成无 vscode 依赖的单文件包(17 KB),在 cuihaitao 上以 VS Code 自带 node(`Code.exe`,`ELECTRON_RUN_AS_NODE=1`)直接运行,对活引擎做一次真实 `collectComponentScan({host:'127.0.0.1', port:20086})`:

```
discoveredCount = 8
baseapp1   pid 1548  rssKb 49788  entityCount 4   watcherResponded true
cellapp1   pid 1550  rssKb 50944  entityCount 11  watcherResponded true  poolsAvailable true
dbmgr      pid 1543  rssKb 58308  entityCount 0   watcherResponded false  (无 watcher 通道,设计内)
interfaces pid 1540  rssKb 27264  entityCount 0   watcherResponded false  (无 watcher 通道,设计内)
```

完整原始输出:同目录 `MEMMON-002/windows-production-probe.json`(8 条样本 + 注记)。

判定:
- **baseapp + cellapp 两条曲线的数据源都在**:RSS(`usedmem`/1024)非零、实体数(`extradata`)非零——任务书要求「baseapp+cellapp 两条曲线、实体数非零」的数据前提在真机活引擎上成立(baseapp 4 个实体 = 账号/空间等 base 实体;cellapp 11 = 基础空间 + 刷新出的怪物)
- **watcher 通道在 Windows 上通**(`watcherResponded true`):旧 telnet 路径在 Windows 上恒失败,这是本单的核心修复点;集群绑 loopback 后 UDP 20086 与 watcher 33300/33301 全通
- **诚实边界**:该引擎构建上 watcher 值表(`''`/`stats`/`objectPools/*`)回空——WSL 腿与本机 Linux 引擎用同一探针结果一致,属既有 `queryWatcherPath` 行为(非本单回归);面板对象池计数因此诚实显示 0,不编造

## 2. 面板截图(待补)

截图时点控制台处于**锁屏**(`Get-Process LogonUI` 存在):锁屏下 SendKeys / SetForegroundWindow / `host shot` 全部不可用(交互桌面被 Winlogon 占据),面板无法经命令面板打开。解锁后补:`kode-open-panel3`(交互计划任务,EnumWindows 找 VS Code 窗口 → Ctrl+Shift+P「Show Memory Monitor」)→ `host shot` → 截图落 `MEMMON-002/`。

## 3. 真机腿搭建过程中暴露并修掉的资产缺陷(本单顺手,均两份资产锁步)

- `Activity.def` 声明了 `reqActivityDrill` 但 `Activity.py` 未实现 → baseapp def 检查不过起不来。补诚实桩(日志 `DRILL PENDING reason=no-stage-machine`),阶段机留给 DEMO-GAME-040
- `KodeHotReload.py` 心跳用 `INFO_MSG` 但未导入 → 首个 tick `NameError`。第 19 行零漂移补 `from KBEDebug import INFO_MSG`(同行 `;` 拼接,不挪 `@95..@199` 行锚)
- 两处语料改动 → `python-call-at-parity.json` / `signature-help-parity.json` 锁步再生(只有这两个文件的 probeCount 变,命中数不变)

## 4. 门禁

- `tests/monitoringCollector*.test.ts` 未改动且全绿(服务器监控指标语义不变红线)
- `tests/memoryMonitorPanel.test.ts` 重写 + `tests/componentMetricsSource.test.ts` 新增;`tests/kbengineProtocol*.test.ts` 绿
- 全量 vitest:13306 用例(2 skipped 文件 / 8 skipped 用例)。首轮 13296 绿 / 2 红,2 红都是 §3 的语料改动引起的 golden 漂移(`kodePythonCallAtParity` / `kodeSignatureHelpParity` 同一文件对);golden 再生后这 2 文件 7/7 绿
- Rust 语料面:`cargo test -p kode-server -p kode-kbengine -p kode-kbengine-schema -p kode-index -p kode-parser --no-fail-fast` → 144 target / 1858 passed,首轮 1 红 = `semantics_golden_matches_regenerated_dump`(同 §3 的语料改动:`doclass` 一处 `class_end_line` 114→121,零语义事实增删,按分类账 docs/review/2026-11-16-rust-116-semantic-golden.md 第 13 行「预期位移,再生成合法」锁步);再生后 semantic_golden / python_call_at_golden / signature_help_golden 三靶 6/6 绿

## 5. 待补项

- 面板截图(§2):等 cuihaitao 控制台解锁后补;数据面前提(§1)已在真机活引擎上成立
