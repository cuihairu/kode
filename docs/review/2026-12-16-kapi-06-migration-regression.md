# KAPI-06 引擎 API 迁移回归记录

日期：2026-12-16  
基线：仓库内 KBEngine demo fixture 与测试中的固定输入  
范围：引擎 API 适配器迁移后，配置变化及关闭 Pyrefly 时的独立语言服务行为

## 对照结果

| 操作 | 固定输入 / 验收面 | 迁移前基准 | 迁移后预期及证据 |
| --- | --- | --- | --- |
| Base API 补全 | `import KBEngine; KBEngine.cre` | `filterKbeSymbols("cre", "base")` | 新增 `engineApiMigrationRegression.test.ts` 调用真实 Python completion provider，逐项比对标签和签名 |
| API 悬停 | `KBEngine.createEntity` | `getKbeSymbol("createEntity", "base")` | 同一回归测试调用真实 hover provider 并核对输出 |
| DEF 签名帮助 | `self.cell.setHP(100, 20)` | DEF 方法映射提供签名 | 同一回归测试核对 `def setHP(self, arg1: int, arg2: int)`；既有 `batch159RevealSignature.test.ts` 另覆盖活动参数 |
| F12 | `kb.KBEntity`（`import kbe as kb`） | `kbe-stub` 虚拟桩 | 同一回归测试核对目标 `KBEngine.pyi`；既有 `pythonDefinitionGapArms.test.ts` 另覆盖 import 形态 |
| 配置与推导开关 | 同一工作区、同一文件内容 | `kbengine.infer.enabled=true` | 回归测试切换为 `false` 后再次调用四个 provider；结果与开启时深度相等。测试不启动 Pyrefly；另由 `pythonProcessStubs.test.ts` 验证 Base/Cell/common 搜索路径和无 generated 桩遮蔽 |

## 可重复检查

```powershell
npx vitest run tests/engineApiMigrationRegression.test.ts tests/engineApiAdapter.test.ts tests/engineProcessLookup.test.ts tests/pythonApiHoverDocs.test.ts tests/batch159RevealSignature.test.ts tests/pythonDefinitionGapArms.test.ts tests/pythonProcessStubs.test.ts
```

测试使用仓库测试替身调用真实 provider/索引代码，不需要 Pyrefly 进程。迁移前基准由原索引 `getKbeSymbol` / `filterKbeSymbols` 直接读取；迁移后走实际 provider；同一回归测试再关闭推导开关复跑 provider 并比较完整结果。KAPI-04 的 adapter 测试也模拟查询层抛错，确认既有索引仍能提供签名、双语说明、源码位置；KAPI-05 的测试锁定配置迁移后的进程桩搜索顺序。

## 证据边界

仓库没有可供自动化驱动的已安装 VS Code 实例，也没有真实用户工程的迁移前基准快照。本记录因此是同一仓库输入上的代码级回归对照，不声称记录了 IDE 画面、真实工作区手工操作或迁移前后耗时。若要补 IDE 实机记录，需在目标 VS Code 工程中按表格输入逐项观察；演示 fixture 不包含用户业务实体定义。
