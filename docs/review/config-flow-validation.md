# 配置缓存与函数推导验收

实现提交 `2fddfdd1`，对照基线 `27737fcf`。正式 demo 的配置入口只有包说明，因此测试在临时副本补入写入、读取和跨模块调用，保留原始 GameTables 表。没有使用内网项目。

## 对照结果

| CFG-FLOW | 主要测试文件（tests/） | 通过条件 |
| --- | --- | --- |
| 01–03 | exportConfigTypedDictStubs.test.ts | 项目、资产和 scripts 根均识别配置。限定导入、别名及相对导入指向同一行类型，保留自定义范围和遮蔽行为。 |
| 04–05 | configFlow.test.ts | 表别名及键、行、键值对遍历保留类型，重赋值后旧证据失效。 |
| 06–07 | configFlow.test.ts | 局部记录与直接写入保留字段结构，get 根据缺失可能性和默认值合并返回类型。 |
| 08–10 | configFlow.test.ts | update 合并异型值，分组得到 `dict[int, list[Item]]`，分支缺失字段为 NotRequired。 |
| 11–13 | configFlow.test.ts、exportConfigTypedDictStubs.test.ts | 调用参数传入写入函数后，原 `dict[Any, Any]` 变为 `INDEX: dict[int, Item]`，读取得到 `find(key: int) -> Item`。二级索引传播保留显式注解。 |
| 14–15 | configFlow.test.ts | 有种子的循环能传播，无种子时保留未知。检查取消、传播上限、跨文件写入、循环导入、遮蔽及资产根隔离。 |
| 16 | configFlow.test.ts、exportConfigTypedDictStubs.test.ts | 价格 100 改为 200 时传播 0 轮。改成字符串时重算依赖，删除写入后清除旧类型，连续保存采用最新版。 |
| 17 | inferPipeline.test.ts | 生成树采用当前托管桩，增量复用能校正过期接口，保留源码旁手写桩。 |
| 18 | configFlow.test.ts、exportConfigTypedDictStubs.test.ts | KBEngine Index 汇总模块、变量及未知原因，限制重复输出。超限中断单独报告。 |
| 19 | configFlowEditor.test.ts | 核对三个配置桩与生成树一致。入口 GROUPS、INDEX、NAMES、COPY 缺失 0，意外 Any 为 0。真实 check 识别错误键、缺失字段及字段类型错误。 |
| 20 | configFlowEditor.test.ts、engineApi 系列、kodeRustFirstDefinitionE2E | 真实 LSP 检查分组元素、二级索引和跨模块返回值的 Hover 与 price 补全。引擎 API 与定义跳转另跑回归。 |

## Windows 单次计时

通过模拟 VS Code 工作区调用配置导出和 runInfer，使用本机 Pyrefly。总耗时包括配置导出和推导，不含编辑器启动和后续 LSP 验证。目标数按 stubgen 参数中的 Python 文件去重。

| 场景 | 配置 ms | 总耗时 ms | 传播轮数 | 重算配置模块 | stubgen 目标 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 冷启动 | 64 | 5603 | 4 | 2 | 100 |
| 配置入口新增函数 | 17 | 832 | 4 | 2 | 1 |
| Avatar.py 新增函数 | 5 | 1273 | 0 | 0 | 1 |

KTYPE-36 原始 demo 冷启动 99 个目标、8945 ms，Avatar 保存 1 个目标、3748 ms。本轮新增 secondary.py，样本与环境存在差异，不能直接换算提速比例。这里验证保存的重算范围，未测内网工程 F12 延迟或 Rust 服务超时。

## 复跑

在仓库根使用 PowerShell，确保 pyrefly 和项目依赖可用。第一组 39 个文件 467 项通过，第二组 1 项通过。另通过 TypeScript 无输出编译及变更源码 ESLint 检查。

```powershell
$env:KODE_TEST_PYREFLY=(Get-Command pyrefly).Source; node_modules/.bin/vitest.cmd run --maxWorkers=2 --reporter=dot configData configTypedDict configFlow.test configGetChain configSource configSchema configContract exportConfig moduleDictTypedDicts inferPipeline engineApi kbengineStubTemplate kodeRustFirstDefinitionE2E typeDependencyGraph typeQueryService pyreflyInfer functionReturnBodyInference configFieldAccess baseInputReadiness pathConfine pythonTypeFingerprints configNegativeCorpus typeRegistry
node_modules/.bin/vitest.cmd run configFlowEditor
```

静态传播依赖可解析的导入与写入。动态构造、无法定位的别名和没有初始证据的循环仍可能留下未知类型。传播默认最多 24 轮，时间预算 10 秒，按模块协作检查，超限或取消时不发布完整快照。
