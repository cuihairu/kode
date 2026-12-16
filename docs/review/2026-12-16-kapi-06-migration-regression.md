# KAPI-06 引擎 API 迁移回归记录

日期：2026-12-16  
基线：仓库内 KBEngine demo fixture 与测试中的固定输入  
范围：引擎 API 适配器迁移后，配置变化及关闭 Pyrefly 时的独立语言服务行为

## 对照结果

| 操作 | 固定输入 / 验收面 | 迁移前基准 | 迁移后预期及证据 |
| --- | --- | --- | --- |
| Base / Cell API 补全 | `createEntity`、逐角色清单符号 | `getKbeSymbol` / `filterKbeSymbols` 原索引 | 适配器查询同一索引；逐角色签名和不可见符号由 `engineProcessLookup.test.ts` 覆盖；异常时回退一致性由 `engineApiAdapter.test.ts` 覆盖 |
| API 悬停 | `KBEngine.createEntity` 与进程域文档 | 原精选 API 文档索引 | `pythonApiHoverDocs.test.ts` 验证访问位置、进程域过滤、签名及说明渲染；服务继续读取同一精选条目 |
| DEF 签名帮助 | `self.cell.setHP(100, 20)` | DEF 方法映射提供签名 | `batch159RevealSignature.test.ts` 验证签名、活动参数和映射查询；该功能不读取 Pyrefly 推导结果 |
| F12 | `kb.KBEntity`（`import kbe as kb`） | `kbe-stub` 虚拟桩 | `pythonDefinitionGapArms.test.ts` 验证跳转到 `KBEngine.pyi`；适配器保留原符号源位置 |
| 配置与推导开关 | 同一工作区，不改 Python / DEF 输入 | 使用既有引擎 API 索引及 DEF 映射 | `kbengine.infer.enabled=false` 关闭推导管线；语言服务仍由独立注册的 providers 执行。`pythonProcessStubs.test.ts` 验证 Base/Cell/common 搜索路径及无 generated 桩遮蔽 |

## 可重复检查

```powershell
npx vitest run tests/engineApiAdapter.test.ts tests/engineProcessLookup.test.ts tests/pythonApiHoverDocs.test.ts tests/batch159RevealSignature.test.ts tests/pythonDefinitionGapArms.test.ts tests/pythonProcessStubs.test.ts
```

测试使用仓库测试替身调用真实 provider/索引代码，不需要 Pyrefly 进程。KAPI-04 的 adapter 测试也模拟查询层抛错，确认既有索引仍能提供签名、双语说明、源码位置；KAPI-05 的测试锁定配置迁移后的进程桩搜索顺序。

## 证据边界

仓库没有可供自动化驱动的已安装 VS Code 实例，也没有真实用户工程的迁移前基准快照。本记录因此是同一仓库输入上的代码级回归对照，不声称记录了 IDE 画面、真实工作区手工操作或迁移前后耗时。若要补 IDE 实机记录，需在目标 VS Code 工程中按表格输入逐项观察；演示 fixture 不包含用户业务实体定义。
