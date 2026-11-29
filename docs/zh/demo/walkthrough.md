# kode 走查矩阵

demo 资产树兼任扩展的走查语料:每个编辑器功能面都在 Xvfb 真机、真
VS Code 上对着真语料跑一遍,运行落地
`docs/acceptance-evidence/evidence/DEMO-GAME-026-walk.jsonl`。11 面全
绿(face 10 经 GAP-B/GAP-C 两个后续批闭项)。

| # | 面 | 在 demo 语料上证明什么 |
| --- | --- | --- |
| 1 | def↔py 跳转 | `reqAttack` 双向跳:def 方法 ↔ `cell/Avatar.py` 实现 |
| 2 | Parent 链 / MRO | class 镜头链(Avatar +2 根)、零链闸、`Equipment`→`Item` 与 `Monster`→`Avatar` 基名跳 |
| 3 | 读写分组引用 | `Sect.members` 分组 1 写 / 6 读,quickpick 截获真链 |
| 4 | dict 键值 hover | 字面键读与 `.get()` 显示键类型 + 首个写点 |
| 5 | FIXED_DICT 内联 | `SPIRIT_ROOTS` def hover 与内联 FIXED_DICT 的 `self.` 属性 hover |
| 6 | 配置合并 | `kbengine.xml` 覆盖值叠加显示在真引擎 defaults(500)之上 |
| 7 | createNamespace 时序 | `base/Pet.py __init__` 里的 hover 讲清 namespace 时序 |
| 8 | 热更面板 | 真 webview tab 打开(viewType 会被宿主加前缀) |
| 9 | base↔cell 切换 | 面切换落到 Avatar 镜像文件 |
| 10 | create-params 诊断 | py 侧参数调用点诊断产出(GAP-B 闭:Rust 拉取面 + TS 桥放行闸 + 生产接线;GAP-C 闭:推导式形状) |
| 11 | entities.xml 审计 | 对照真注册表如实报告被修剪的类型 |

## 怎么跑

走查套件是脚本化的真机运行:对 demo 夹具树
(`tests/fixtures/kbengine-demo-assets`)起真编辑器,经扩展的公开
命令逐面驱动,每面落一行 JSONL。重跑必须退出 0 且全面绿,批才能
宣称编辑器功能面仍然可用——移动锚点的夹具改动会先在这里爆红,
这是设计使然。

## 为什么用这套语料

demo 资产里全是 kode 必须理解的构造:19 个接口、组合 cell/client
旗标、内联 FIXED_DICT、dict 键写点、`Parent=` 继承、entities.xml
注册——走查全绿就是端到端证明:语言功能面扛得住真游戏代码的接触,
不只是合成测试文件。
