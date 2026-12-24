# 功能概览

语言服务有两套实现——TypeScript 面与 Rust 核心（`kode-server`）。`kbengine.core.backend`（`ts` | `rust` | `shadow`，默认 `rust`）决定交互面由谁服务、怎么服务；逐面对照表与选型指引见 [TS 还是 Rust：后端怎么选](./backend-comparison.md)。

## 语言能力

- `.def` 语法高亮（内建 XML 语法委托 + 引擎语义着色）
- 类型、Flags、DetailLevel 智能提示
- 标签、值、自定义符号 Hover
- `entities.xml` → `.def` 与实体脚本类跳转(双落点:def 先、`class <Name>(` 行后;清单自身目录优先解析 def,非约定布局亦命中)
- entities.xml 实体登记悬停带清单序号（批147，`**Utype**` 行：引擎按 entities.xml 清单顺序分配 utype，序号取首次出现位置）
- def 链合并悬停（批148，source-analysis D5 收口）：`.def` 内悬停根级 `<Parent>` 元素呈现该 def 的继承闭包三面——Parent 链递归、`interfaces/` 平铺、`components/` 挂接，与引擎归并口径一致；父名/接口/组件缺 def 文件如实标注，环被 visited 截断并标注（引擎 loadParentClass 无防环，kode 不照抄）
- `.def` 内实体引用跳转
- types.xml 符号引用查询（Shift+F12，IDE-NAV-017）：types.xml 自定义类型符号列出工作区全部使用位（`.def` 属性类型、`ARRAY of X`/`FIXED_DICT` 元素类型、`<Arg>` 值、types.xml 内其他引用位）；内建类型无引用面；空结果如实无引用不虚构
- Python 与 `.def` 双向导航
- RPC 方法标记（Python 实现脚本里命中 def 方法声明的函数出一行可点 CodeLens，点击跳回 def 声明）
- 语言功能按功能可独立开关（批154）：CodeLens 四类（RPC 标记/事件回调/属性标记/types.xml 落库镜链）与悬停六类（自定义类型存储、implementedBy 反链、实体注册、def 链、事件统计、服务配置字段）各一枚 `kbengine.*` 开关，默认全开、不设总闸一刀切；CodeLens 开关变更即时生效
- Python 属性类型内联提示（批154）：`self.<属性>` 访问处以内联 hint 显示 def 声明的 `types.xml` 数据类型，与属性 F12 同一解析索引，受 `kbengine.inlayHints.typeData` 控制（inlay 无变更事件，下一次渲染生效）；数组 `<of>` 元素类型在 `for item in self.<属性>:` 迭代目标与 `x = self.<属性>[i]` 下标赋值局部变量后内联显示（同一解析链）
- Python def 声明属性类型悬停：悬停 `self.<def 属性>` 显示 def 声明的类型（types.xml 别名断到内建，如 EQUIP_TRACK_LIST→FixedArray[EQUIP_INFO]）；悬停 for 目标或下标赋值局部变量推导 `<of>` 元素类型（局部变量间接一层；空 `<of>`/别名链环/类型缺失如实 `Any` 并亮出原因），受 `kbengine.entity.builtinProperties` 控制。完整对照表（引擎标量 → Python、`FixedArray`/`FixedDict`/`Vector*` 方法面 vs `list`/`dict`、别名链规则与诚实的 `Any` 原因）收在知识库页面[类型体系（内部 ↔ Python 对照）](../knowledge/type-system.md)
- FIXED_DICT 子键类型 / 补全 / 跳转（KSEM-STRUCT-02）：def 属性类型是 types.xml FIXED_DICT 时，`self.<属性>["键"]`（与 `.get("键")`）逐层按 `<Properties>` 字段名解析该层键——补全列出该层容器的全部字段（附值注解与 types.xml 声明行），F12 跳到字段声明行，悬停给 `**键: <注解>**` + 声明位置；嵌套与别名接收者同面（`self.info["pos"]["x"]` → `POSITION.x: float`），数组元素本身是 FIXED_DICT 时经 `self.bag[0]["x"]` 达同一面；访问形态取引擎真形（字符串下标与 dict 方法——FixedDict 无属性直通），故 `fd.<字段>` 属性式、字典上的整数下标、数组字段上的字符串键一律诚实落空不造类型；字段缺 `<Type>` 时注解留诚实 `Any`（悬停不显示类型而非冒充实类型）；链深上限 8 段，类型图有环时停下不空转；悬停面与姊妹的 def 属性类型悬停同处 `kbengine.entity.builtinProperties` 总闸内，补全与跳转两面不设该闸（与 cellData 键位面同口径）
- FIXED_DICT 元素接收者（KSEM-STRUCT-03）：STRUCT-02 的键位三面延伸到持有数组元素的接收者——迭代目标（`for pos in self.bag:` 后 `pos["x"]`）与下标 RHS 别名（`d = self.bag[0]` 后 `d["x"]`）都继承元素结构（`POSITION`），补全、F12 与键悬停经它们点亮；切片 RHS（`d = self.bag[0:2]`）保留数组原形，裸 `FixedArray[POSITION]` 注解根走同一链；接收者定型是向上有界扫描（200 行、别名深度 ≤2、最近绑定胜出）；非法下标与动态形态诚实落空——FIXED_DICT 上的整数下标、数组上的字符串键、调用/算术 RHS、`.values()`、`enumerate` 元组目标一律不造键
- FIXED_DICT 构造点校验（KSEM-STRUCT-04）：整段 dict 字面量赋给 FIXED_DICT 型目标（`self.<属性> = {…}` / 嵌套 `self.<属性>["<键>"]… = {…}`）按 types.xml 声明字段集校验——缺声明字段、声明集外字面量键、内置标量字段值结构错配报 `kbengine.fixedDictConstruct` Warning；普通 dict（裸名目标、非 FD/标量/数组目标、增强赋值、比较、调用 RHS）一律不接管；`{**展开}`/动态键开放键宇宙（缺字段不报,未知字面量键照报）；标量范围面归范围车道,嵌套 dict 字面量暂不下钻
- def 属性标量赋值校验（KSEM-STRUCT-05）：整行字面量赋给可解析为引擎标量的目标（`self.<属性> = <字面量>` 根形态含别名链、`self.<属性>["<键>"]… = <字面量>` FD 字段形态、`self.<属性>[<整数>] = <字面量>` 数组元素形态）按 CELL-08 同一引擎标量真源裁结构错配（字符串/bytes/向量/None）与整数越界（BigInt 精确边界）,报 `kbengine.scalarAssign` Warning 并附声明来源;引擎标量名注册表层裁定（不凭 Python 类型名）,`bool` 按 `int` 放行,dict 字面量归构造面;名字/调用 RHS、目标不可解析、FD 容器、数组 FD 元素与混合链一律诚实落空
- implementedBy 绑定解析（KSEM-STRUCT-06）：types.xml 自定义类型悬停把 `implementedBy` 解析到真实 Python 绑定——引擎真形 `loadImplModule`（恰两段,class/def/赋值皆合法）,真实导入解析包 `__init__.py` 胜同名 `.py`（CPython 包优先,本地实测）,符号形态分类为类/函数/对象（别名一跳到本文件 class/def 单处定义以对象绑定）;重名（同文件多定义/跨根同模块）、动态赋值 RHS 与模块/符号缺失一律保留未知并在悬停给出随引擎依据的原因
- 对象表示与传输表示区分（KSEM-STRUCT-07）：`implementedBy` 重定义 FIXED_DICT 内存形式（访问面由实现类定义——官方示例是 list 子类）,FIXED_DICT `Properties` 键位只描述引擎在 `getDictFromObj` 边界还原的传输/存储形式——字典键位面（下标补全/悬停/跳转、标量赋值链、构造点校验）不再穿过 implementedBy 容器,implementedBy 接收者的字符串下标悬停给机制说明,自定义类型悬停把 Properties 标题框为「传输/存储形式」（普通类型不变）;非 FD 自定义类型本就在 aliasType 门之外——既有口径钉住
- 类型桩与编辑器结果对齐（KSEM-STRUCT-08）：自定义类型注册表在提取层单点去重,口径=引擎 `datatypes.cpp addDataType` 拒重复注册——types.xml 先注册、alias.xml 后到、先见保留；这一份去重同时喂 pyi 存根发射 plan、交互注解解析链、实体桩注解表,同名并存（或单文件重复声明）时生成的桩与补全/悬停/跳转解析到同一条；循环/未知类型/跨镜像目录同名保持既有一致行为（共享解析器/两向 Any/独立 kbe_types 分件）——钉住
- def 属性只读视图内联提示（C-22）：Python 文件里含锚 `# kode:props-from-def` 的整行注释,在该行尾内联显示所属实体 .def 声明的根级属性总览（逐段 `名称: 类型`,每个锚一条;逐段悬停给 def 声明行/可见域/持久化;类型解析不出只显名——如实不伪造）。纯渲染不写代码:属性唯一事实源仍是 `.def`,属性 F12 照旧直达声明行;FIXED_DICT 子键与组件槽成员不进总览（各有访问点既有提示）;无所属实体或无属性零渲染;受 `kbengine.inlayHints.defProps` 控制（下一次渲染生效）
- 普通 dict 值类型推导（单文件 + 跨文件，KODE-DICTTYPE-001/002）：模块级 `NAME = {...}`（含注解形态）、类内 `self.<attr> = {...}`（同类各方法间合并）与函数局部 dict 字面量按键推导值类型——读点 `CONFIG["PORT"]` 悬停与 inlay 显示写入类型（`: int`），`CONFIG["…"` 键位补全列出已知键及类型，多写点联合逐类型带 file:line 产源，单 init 且零再写的容器带「固定类型」只读标记；键大小写敏感，类型不可推的写点与删除点如实计数、绝不猜进联合。导入接收者（`from M import C` → `C["k"]`、`import M` → `M.C["k"]`，含点分模块路径）把定义文件的事实与每个已知导入者的写点合并：远端写点带自己的 file:line 进联合，并同时打破定义文件里的 frozen 标记；工作区 import 扫描收敛后，frozen 文案明确升级为「本文件及全部导入文件内无再写」；解析不到的 import 一律剥离不猜（证据：src/backend/dictValueTypeCore.ts、src/dictValueTypes.ts、src/languageProviders/hover.ts、src/typeInlayHints.ts、src/languageProviders/completion.ts）
- 调用实参反推形参类型（KODE-CALLARG-001）：未注解的 `def f(x)` 从调用点实际传入的实参获得类型——`f(1)` / `f("s")` 合并为 `x: int | str`，形参悬停显示联合类型、逐类型调用产源 file:line 与不可推实参的诚实计数，无注解形参名后出 inlay `: type`；关键字实参按名绑定（含 keyword-only 形参），类内 `self.m(...)` 解析到所属类，跨文件调用经 `from M import f [as g]` / `import M` → `M.f(...)` / `from M import C` → `C.m(...)` 解析。已注解形参以声明类型为准（不出推导面），实例调用 `obj.m(...)`、`*args`/`**kwargs` 解包与非字面量实参一律诚实未知，工作区扫描未收敛时明确标注「仅含已索引调用点」（证据：src/backend/callArgTypesCore.ts、src/callArgTypes.ts、src/languageProviders/hover.ts、src/typeInlayHints.ts）
- 实体类型传播（KODE-ENTITYFLOW-001）：`x = KBEngine.createEntity("Avatar")`（整个创建 API 家族，含一层别名）把 x 绑定为 Avatar——悬停 `avatar.reqAttack(...)` 显示该实体的 def 方法（签名 + section + 声明出处），实体绑定的变量显示其实体类名，`heal(avatar)` 把被调函数形参推为 Avatar，因此 `def heal(target)` 体内的 `target.reqAttack(...)` 也能解析；entityType 非字面量、实体未注册、接收者不可解析一律诚实落空（证据：src/backend/entityFlowCore.ts、src/entityFlowTypes.ts、src/languageProviders/hover.ts）
- `.def` 属性/方法 F2 重命名（同文件声明 + 后代 def 复述，见语言能力页边界说明）

## 诊断能力

- 未知类型检查
- 未知 Flags 检查
- 未知 DetailLevel 检查
- 重复定义检查
- 缺失 `Type` / `Flags` 检查
- entities.xml 同名重复登记检查（批147）：同名实体条目引擎按首条静默合并、后续条目不生效，kode 在重复条目上给出 warning；受 `kbengine.enableDiagnostics` 总开关控制
- 行为知识诊断（C-23）：从语义陷阱总索引条目交付的三条知识取证型 Python 诊断——FIXED_DICT 子键赋值不同步（`kbengine.fixedDictNestedMutation`，附整体重赋快速修复）、`self` 登记进模块级容器而 `onDestroy` 未按容器名移除（`kbengine.destroyedEntityReference`）、类内 `KBEngine.addTimer(…, repeat≠0, self.回调)` 且 `onDestroy` 无 `KBEngine.delTimer`（`kbengine.timerLeakOnDestroy`；实体级 `self.addTimer` 绝不报）；各自独立 `kbengine.*Diagnostics` 开关（默认开），判定边界见 lint 规则指南

## 工具面板

- 实体浏览器
- 服务器控制面板
- 日志查看器
- 监控面板
- 实体依赖关系图
- 实体架构流程图

说明：
日志查看器当前尚未完成官方 logger watcher 协议适配。
监控面板在 watcher 无响应时只保留 machine 返回的基础状态。

### 侧栏视图排布（UX-REVIEW-011）

- **实体视图置顶**（KBEngine explorer 第一个视图）。树首次渲染后标题挂计数徽章（四组合计），tooltip 分解为 实体/类型/接口/组件——空项目不挂徽章（挂 0 是噪音）
- **开始**紧随其后驱动项目识别，scanning / not-found / failed 状态如实可辨，条目全指向真实命令
- **组件状态**在引擎就绪前隐藏（`kbengine.engineReady` context key，由开始状态机落）——就绪前 machined 发现在轮询也只剩噪音
- **配置视图标题按钮**：「查看最终服务器配置」与「配置合并可视化」（合并解析 webview 面板）在 Config 视图标题栏一键可达——命令面板同入

## 原始日志 ERROR 扫描（盘点 G6）

- `Scan Raw Log Errors` 命令选原始日志文件或文件夹（文件夹只扫一层 `.log`/`.txt`/`.out`，按名排序、去重），经与日志面板同一个解析器挑出 `ERROR`/`CRITICAL` 行
- 按「组件 + 归一签名」聚合计数（数字折成 `N`、空白压缩、签名截 160 字符），面板给计数 / 级别 / 组件 / 签名 / 最近时间，点行打开源文件对应行，「重新扫描」按上一批文件重跑
- 不依赖 logger watcher 协议：logger 通道没连上时这条路径照样能用；单文件 64MB 上限，超限或读失败记 readError，不中断其余文件

## Telnet 探测与会话联动

- 配置显式开启 telnet（设置显式端口，或 kbengine.xml 有 `<telnet_service>` 段）才展示 telnet 相关内容；两处都没配时不探测、不展示，状态灯、独立树视图与面板命令入口全部隐藏。引擎 defaults 里虽有 `<telnet_service>` 段，但 defaults 只供数值回落，不单独把 telnet 打开
- 状态栏与服务器控制面板状态灯：已连接 / 已开启·未配密码 / 密码被拒 / 未开启 / 未配置
- 目标解析链：kode 设置（`kbengine.telnet.host/port/password`）→ 元件 `kbengine.xml` 的 `<telnet_service>` 段（`kbengine.telnet.configXmlPath` 指定，未指定时 `kbengine.assetsRoot/kbengine.xml` 优先，再按约定路径探测工作区根：`kbengine.xml`、`res/server/kbengine.xml`、`assets/res/server/kbengine.xml`）→ 引擎 `kbengine_defaults.xml`（经 `kbengine.binPath` 推导）。端口与密码都按这个顺序取第一个非空值；`.kbengine/debug.json` 不参与 telnet 探测
- 探测默认 5 秒一轮，单端口 1.5 秒超时，探完即毁不占连接
- 端口开启时自动握手登录；密码只经 socket 提交，不进日志
- 面板命令输入走白名单加内置只读快捷命令，`:quit` 恒被拒绝
- 断线状态翻转可重连，掉线不崩面板

## 调试支持

- 调试配置只读工作区 `.kbengine/debug.json`：`telnetHost`/`telnetPort`/`telnetEnableCommands` 仅服务 `Start Debugging` 的提示语，`pathMappings` 用于生成 launch.json；telnet 探测/面板/状态灯走上面的三层链，不读这个文件
- 生成的启动配置是 `debugpy` 的 attach 形态；本地附加由扩展列出本机进程（匹配组件名的置顶标 ✓），选中即以 PID 组装配置，不再手输 PID
- 远程附加（`kbengine.debug.attachRemote`）的目标来自设置 `kbengine.debug.remoteTargets`，以 debugpy `connect` 模式直连远端 debugpy 监听端口
- 调试模型：先经 telnet 向组件输入开启调试命令，再附加目标进程
- 附加双模式（IDE-PDBG-001）：`.kbengine/debug.json` 里配置了 `debugpyPort`（> 0，可配伴随 `debugpyHost`）的组件恒走端口模式——`Start Debugging` 跳过 telnet 简报，以 debugpy `connect` 直连 `debugpyHost:debugpyPort`（host 缺省 `127.0.0.1`），`Attach to Component` 同一分派；未配置端口的组件第一次会问选哪种模式——端口模式（connect；未配端口时按组件默认端口表 baseapp 5678 / cellapp 5679 / loginapp 5680 / dbmgr 5681 / logger 5682，表外 5678）或进程附加模式（本机进程选择器按 PID 组装配置）——选择记入工作区状态，之后的附加不再问；首次提示里的「清除记住的选择」本次不附加也不记忆，`kbengine.debug.resetAttachMode`（面板：`Reset Debug Attach Mode Choice`）清除记忆让下次附加重新问
- 端口模式前提是监听已在：引擎进程不会自己起 debugpy 监听——内嵌 Python 得先跑到 `debugpy.listen(port)`（或等价引导），IDE 才连得上。kode 备好三条现成路径：`kbengine.debug.autoDebugpy` 在组件启动后经 telnet 注入 `debugpy.listen`；显式 opt-in 的 `kbengine.debug.waitAtStartup` 在最早的 Python 处插入 `listen` + `wait_for_client` 引导块；`kbengine.python.debugpySync` 把 debugpy 包复制进 `<assets>/scripts/common/debugpy`，引擎里 `import debugpy` 可解析
- 端口模式前置探测（IDE-PDBG-002）：connect 前 kode 先对 debugpy 端口做 TCP 探测（1.5s，与 telnet 探测同口径）；端口通则直接附加零多余弹窗，不通则分开说原因——没人监听 / 网络超时 / 主机名解析不了——且本机解释器链没装 debugpy（或版本过老）时给一键安装（`<解释器> -m pip install -U debugpy`）或手装指引；安装失败如实报 pip 退出码与输出尾部，装完再探一次端口——装包本身不会把端口开起来，端口仍不开就进「下一步」引导而不是就此打住：提示带最新未开原因、三条起监听路径与 launch.json 落点，三个控件 `起监听并附加`（先确保 debugpy 已同步进 `<assets>/scripts/common/debugpy`，再等组件 telnet 就绪经 `:python` 层发 `debugpy.listen`，成功后重探端口并立即附加；失败如实报错）/ `重试附加`（直接重探，端口已从别处起来就接上）/ `起监听指引`（三条路径 + 可复制的 `python -m debugpy --listen 127.0.0.1:<口> --wait-for-client <入口脚本>`）。端口模式每次附加还把该组件 `host:port` 的 connect 条目幂等写进 `.vscode/launch.json`（`type`/`request`/`connect` 三件套，用户条目与手改字段原样保留，同组件旧端口的生成条目回收；文件带注释或语法坏则拒绝改写并说明），Run and Debug 里可直接 F5 附加；绝不朝没人听的端口硬附加
- py-spy 性能分析入口（IDE-PDBG-003）：服务器树 debug 附加图标后带 `$(pulse)` 图标；选组件（树节点或选择器）选进程（复用既有选择器，组件名命中置顶 ✓）后跑 `py-spy dump --pid <pid> --nonblocking`，Python 调用栈写进「KBEngine py-spy」输出通道——nonblocking 不暂停目标进程。探测按所选解释器旁定位（venv `bin`/Windows `Scripts`、`~/.local/bin`、PATH 三级，装进解释器环境也能识别）；本机未装先问一次，按所选解释器 `<解释器> -m pip install -U py-spy` 一键安装（失败如实报错，不循环重试）；权限失败带 ptrace 口径：py-spy 经 ptrace 读目标进程栈，Linux 需 `kernel.yama.ptrace_scope=0`（或 sudo/能力位），容器内需 `--cap-add=SYS_PTRACE`，Windows 需管理员或同用户会话
- 远程服务器视图与分派（IDE-PDBG-004）：KBEngine 侧栏的「Remote Servers」视图列出 `~/.ssh/config` 里的主机（逐 Host 块收 HostName/User/Port/ProxyJump 跳板链，通配与 negated 别名不列）加手动添加项，「本地(直接执行)」恒第一且默认选中；点节点（或面板 `Select Remote Server`）把选择存进工作区状态，debug 与 py-spy 的分派按 组件 `sshHost` > `debug.defaultSshHost` > 视图选中 > 本地 的优先级走。目标是远程时：端口模式附加先起 `ssh -N -L` 隧道（BatchMode 免密口径，跳板链与端口随 config），connect 到 `127.0.0.1:<本地口>`，成功附加后隧道活到该调试会话终止才拆（失败/取消与扩展卸载也拆）；py-spy 的探测/安装/dump 全经 `ssh <host> -- …` 在远端跑。别名不在 config 里按裸主机名连（ssh 语义）；`Include` 指令不展开——写在被 include 文件里的主机不会出现在视图（如实局限）。隧道起不来 / 主机不可达时如实报失败原因（点名 BatchMode 免密登录），绝不假附加
- 远程进程选择对齐（IDE-PDBG-005）：远程目标的进程清单经 `ssh <host> -- ps -axo pid=,comm=` 取得，选择器与本地同一张脸——组件名命中置顶 ✓、description 承载 PID；清单取不到（ssh 退出码/超时/不可达）如实报主机与原因、不弹选择器，绝不回落本地清单冒充远端

- 编辑期校验（批136 G3）：kode 随包贡献 `.kbengine/debug.json` 的 JSON Schema（`contributes.jsonValidation` 匹配 `**/.kbengine/debug.json`），VS Code 的 JSON 扩展在保存前就把类型写错、`telnetPort` 写成字符串、`pathMappings` 缺 `localRoot`/`remoteRoot`、`method` 不在白名单等问题标红；校验只作提示，解析器逐条剔除与类型回落的规则不变
- 缺失即自动生成（批143）：工作区里找不到 `.kbengine/debug.json` 时，激活期在生效工作目录建 `.kbengine/` 并写一份带注释的骨架；骨架按 JSONC 写（允许 `//` 与块注释，同 `tsconfig.json` 口径），kode 读配置前统一剥注释，你自己写的注释不会让配置读不动。**已存在的文件绝不覆盖**，目录不可写只往「KBEngine 配置」输出通道如实说明，不影响其余能力

说明：
KBEngine 组件是 C++ 进程内嵌 Python 运行时，调试走 attach，不存在「扩展直接启动 Python 脚本」的形态。

## 最终配置视图

- 按引擎装载规则合成最终生效配置：先载引擎默认 `kbengine_defaults.xml`，再以元件 `kbengine.xml` 同键覆盖（子键按名对齐），只读虚拟文档 `kbengine-final.xml`，不落盘
- 三个入口：侧栏 Config 视图的「最终配置」节点、命令面板 `Show Final Server Config`、激活后自动后台打开（`kbengine.showFinalConfigOnOpen`，默认开）
- defaults 或元件 `kbengine.xml` 保存后自动重算（`kbengine.autoRefreshFinalConfig`，默认开）；字段悬浮可看作用说明
- 分层口径与前后对照见 [配置说明](./configuration.md) 的「服务端配置的三层」

## 属性 → 数据库提示与 Schema 视图

- Persistent 属性悬停追加「数据库存储」行：完整 `` `db`.`table`.`column` `` 全名 + 引擎 DDL 片段（列型、`not null`、`DEFAULT`）+ 具体取值约束（整型按 MySQL 区间、varchar 按解析后长度；未写 `<DatabaseLength>` 缺省 255，`entity_table_mysql.cpp:1829-1833`）；同 DDL 多列并作一条（向量三列一条）
- ARRAY / 组件属性不在主表：悬停说明去往的子表与 `parentID` 关联，F12 落 schema 的子表行（子表带 `父表：` 注记）
- 连接要素直接读引擎自身配置（不手填）：合成后的 `<dbmgr><databaseInterfaces><default>`（引擎 defaults + 元件 `kbengine.xml` 同键覆盖），端口 `0` 落 MySQL 默认 3306（`db_interface_mysql.cpp:166-167`）；密码仅在 `<encrypt>false</encrypt>`（明文配置）时读出且从不展示，`encrypt=true` 的 RSA 密文不解读。读值按「工作区 + binPath」缓存，`kbengine*.xml` 或配置变更即失效重读
- Schema 视图（`kbengine.database.open`）：中文标签渲染（批133）。头部给实体名、`存储引擎`、`定义文件` 与 `表: N 张 · 列: M（其中 .def 声明 K）` 概览，配置读得时另给 `数据库: 库名@host:端口`，再附「读图方式」图例（`tbl_` / `sm_` 前缀、引擎列不落 def、`parentID` 关联、flags 含义、SQL 粘贴用法）；每表标 `表类型`（实体表 / 组件表 / 数组子表）、`定义来源`（工作区内相对路径）与 `父表：`，字段分「引擎列（引擎自动建，.def 无需声明）」（`id` / `autoLoad` / `parentID` / 位置朝向六列各带固定语义注解）与「属性列（.def 里声明的）」两组，属性列行尾 `← 文件:行 <属性>` 标 def 落点，只有引擎列的表照实提示 `属性列: 无（本表只有引擎列，没有 .def 声明的数据列）`；每表尾部给三行可粘贴 SQL（全列 SELECT、只含 def 属性列的 `SQL(属性列)`、子表的 `SQL(子表 JOIN)` 按 `parentID` 关联父表，`LEFT JOIN` 保住空元素属性行）；均带库表前缀与反引号转义，库名读不到时退化为表级全名，仍合法
- 库表前缀可覆盖：设置 `kbengine.db.tablePrefix`（缺省空 = 引擎默认 `tbl_`），表名与三行 SQL 模板同源替换；ARRAY 子表悬停同样给出可粘贴的 JOIN 语句
- types.xml 类型形态与引用反扫（批134）：类型声明名悬停追加「落库形态」（builtin 落主表单列附列型、FIXED_DICT 平铺成列不成表、ARRAY 成 `tbl_<实体>_<属性>` 子表并递归一层元素落列、未解析明说引擎装载会失败）；声明行上方 CodeLens 逐条反扫真实引用落点（`Hero.itemId → tbl_Hero.sm_itemId`），点击打开该实体 Schema 视图定位到对应列，超 10 处折叠计数镜，`.def`/`types.xml`/`entities.xml` 变更即失效重扫；反扫落点取自 schema 快照（与渲染同一套引擎语义），不另造落库规则
- 数据库漂移校验（`kbengine.database.checkDrift` / `checkAllDrift`）：比对缺表 / 缺列 / 多列 / 型别 / 可空性 / 默认值 / 索引与残留表，可检查单实体或全部工作区实体；连接信息读引擎配置（`encrypt=false` 明文密码），查询与会话均只读；建连与每条查询在 `kbengine.databaseQueryTimeoutMs` 时限与可取消的进度通知下运行——超时或取消即按原因返回并释放连接（表预览与结构影响预览命令同享该时限与取消）。结构影响预览（`kbengine.database.previewSchemaImpact`）把单实体真实表结构与 def 推导虚拟 schema 对照，给出按当前 def 同步库的新增 / 移除 / 类型变化清单——全程只读，无任何 DDL。真实漂移执行按引擎版本落证据（`kbengine.database.showDriftEvidence` 可重查；版本探不到保持 unknown，不宣称兼容）。详见 [数据库漂移校验](./database-drift-check.md)

## 数据库模拟

- 在数据库 schema 快照之上模拟建表与行数据:`.dbsim` 虚拟文档一体展示 DDL、模拟行 JSON、INSERT 语句与引擎差异清单
- DDL 逐条对齐引擎 MySQL 落库实现(表前缀 `tbl_`、`parentID` 子表列、`sm_autoLoad`、逐类型列型别、`(@DATALEN@)` 空宽度剥离、`ENGINE=InnoDB`),出处见 [数据库模拟](./database-simulation.md)
- 行校验走严格引擎语义:任一不过整条拒绝,DELETE 递归级联清子表;UNIQUE 预检是模拟器比引擎多做的事,已如实登记
- 入口:`Simulate Entity Database`(不传实体名时取活动 `.def` 推断)、`Export Entity Database Simulation`(导出 Markdown)

## 配置自动发现

- 干净工作区零配置可用核心功能(打开 `.def` → 实体浏览器/依赖图/流程图/属性面板/数据库 schema/悬停)
- 发现链:显式配置 → 约定布局 → 有界深扫描(限深 7 层/2 万条目,剪 node_modules/.git 等)→ 唯一命中即用,多候选激活期弹一次 quick pick 并按工作区记忆
- 服务器资产根 `kbengine.assetsRoot` 同链发现(批128):原值以引擎装载探针 `res/server/kbengine.xml` 验收,未通过时按约定链(工作区根、assets/、server_assets/)→ 记忆选择 → 深扫描唯一命中兜底,telnet 探测与最终配置视图同步受益
- 纯发现、无配置项:`types.xml`、`messages_fixed(_defaults).xml`、引擎 defaults 的源码根兜底;def 根推出的子路径(interfaces/components/user_type)不进配置
- 定位失败不再静默:`kbengine.discovery.report` 命令在 OUTPUT 面板逐键摊开发现结果(最终取用值与来源、显式配置存在性、约定链命中/未命中、深扫描命中、记忆选择、深扫描截断标注),附逐项补救建议,报告可整段复制回传维护者
- 详见 [配置说明](./configuration.md) 的「路径类配置的自动发现」与全量对照表

## Python 生态接线（盘点 G1 / G2）

- extraPaths 接线（批136 G1）：把工作区发现的 KBEngine scripts 根以 `${workspaceFolder}/...` 变量形态写入 `python.analysis.extraPaths`（WorkspaceFolder 级）——带工作区根前缀的存量绝对路径自动迁移，其余用户手填路径永不被动；同一次同步显式写 `python.analysis.stubPath` = `${workspaceFolder}/.kbengine/stubs`（Pylance 优先级：同名 .pyi → stubPath → extraPaths）；无变化不写、无可发现根静默；`Sync Python Extra Paths` 命令手动重跑，激活期自动同步一次全程零提示（`kbengine.python.extraPathsSync` 默认开可关）
- `.pyi` 存根导出（批136 G2）：把内置 KBEngine Python API 符号索引（与补全/悬停/跳转同源）导出为真文件 `KBEngine.pyi`——虚拟桩文档 Python 扩展看不见，真文件配合 extraPaths 接线才解析 `import KBEngine`；内容一致零写、索引更新后陈旧才重写，激活期静默自动一次，`Export KBEngine Python Stubs` 手动入口导出后链一次 extraPaths 同步
- 存根目录可配（批142）：`kbengine.python.stubDir` 三级解析——设置 > 环境变量 `KBENGINE_STUB_DIR` > 默认约定 `.kbengine/stubs`。默认目录归 kode 自管（按内容比对刷新）；**用户指定的目录只进不出**：目录里已有任何 `.pyi` 一律当用户资产不覆盖，没有才生成一份，目录读不到如实提示不盲写
- types.xml 类型桩（def-pyi-stubs §6）：把 `entity_defs/types.xml` 自定义类型导出成真 `.py` 模块 `kbe_types.py`（`FIXED_DICT`→`TypedDict`、`ARRAY`→`List[元素]`、别名→类型名，别名按依赖拓扑排序，成环/空指引跳过并说明）——真模块既是 Pylance 类型来源也可被运行时 `import kbe_types`；与 `KBEngine.pyi` 同目录同开关（`kbengine.python.stubExport`），内容确定性保证零写纪律，`Export KBEngine Python Type Stubs` 手动入口导出后链一次 extraPaths 同步，`types.xml` 落盘（保存/新建/删除）后由 watcher 静默自动重生成
- 实体桩随 def 变更自动再生（C-22）：任意 `.def` 新建/修改/删除在 400ms 尾沿去抖（连发合并为一次）后再生 `entity_types.pyi`，并原地刷新 `entity_types.pyi` 来源镜 CodeLens 计划——此前改 def 后生成桩要旧到窗口重载;再生共用 `kbengine.python.stubExport` 总闸与内容比对零写纪律,再生失败不刷新镜计划。口径:只盯 `.def`（types.xml 已有自身再生路径;entities.xml 未接线）
- 配置表 TypedDict 影子桩（KODE-CFG-TYPEDDICT）：把配置目录（`kbengine.configData` 的 `configDirGlobs`，**仅配置目录**——其他目录里同款 dict 字面量一律不碰）里 Excel 导出的表物化成**同目录影子桩**：`GameTables.py` 旁生成 `GameTables.pyi`，源码逐字保留（import 行原位改写为 `as` 再导出——`.pyi` 里裸 `from x import y` / `import x` 都不会把名字交还给消费者；表与标量绑定的字面量原位替换为声明类型 `GAME_ITEMS: dict[int, Item]`、`GAME_GLOBAL: Global`——裸字面量会被检查器推成匿名 `dict[str, Unknown]`，标量表换成 TypedDict 后下标与 `.get(...)` 都拿到 `float`），末尾追加 `TypedDict` 类段（前向引用任意顺序都解析；追加不前插，首行 `__future__`/编码 cookie 位不破坏）。影子桩与源同目录同名，Pylance/pyright 按「同名 `.pyi` 优先」整体替换该模块接口——`from config.GameTables import GAME_ITEMS` 解析到的就是它，`GAME_ITEMS[1]["itemId"]` 推成 `int`（真 pyright 1.1.414 对 demo 夹具端到端实测 0 error；旧的单合并模块 `config_gen_types.pyi` 因模块身份对不上、该 import 永远读不到它）。写盘纪律：同目录 `.pyi` 仅在 Kode 生成标记与内容校验一致时自动更新，保留手写、已编辑和旧版无标记文件；汇总 `config_gen_types.pyi` 仍落 kode 管理存根目录按内容漂移重写；共用 `kbengine.python.stubExport` 总闸，watcher 只盯 `.py`（产物不自触发），本车道不删产物（源 `.py` 删掉后孤儿桩无人 import，惰性留存）。诚实边界：影子桩整体替换源模块接口，源码其余语句逐字保留但不再参与推断；把标量表当裸 `dict[str, X]` 传参的旧写法会按 `Global` 报错（真实代码都是逐字段读，pyright 实测钉下此取舍）；无 `TypedDict` 可物化的源不产桩。

## 变量替换（批141）

- 路径类设置、`.kbengine/debug.json` 的 `quickActions` 与 `workspaceRoot`、`kbengine.python.stubDir` 走同一套 VS Code 官方变量替换，不再各处各写一份
- 支持 `${workspaceFolder}`、`${workspaceFolderBasename}`、`${file}`、`${fileBasename}`、`${fileBasenameNoExtension}`、`${fileDirname}`、`${fileExtname}`、`${relativeFile}`、`${relativeFileDirname}`、`${cwd}`、`${userHome}`、`${pathSeparator}`、`${env:NAME}`
- 相对路径族只在文件落于某个工作区根之下时给相对写法，区外回退绝对路径；未知变量按语义分两种口径——quick action 执行期报错并指名变量中止（静默空串会把脚本跑成「路径为空」的假成功），路径类设置回落空串沿既有约定

## HTTP 快捷请求

- 设置 `kbengine.httpRequests` 列表：名称 / URL 模板 / method / 请求头 / 请求体 / 启停 / 键位展示串
- 模板变量 `${module}` / `${file}` / `${line}` / `${sel}`，按字面替换、不做 URL 编码；`${module}` 取工作区相对模块路径（`entities/fight/FightAI.py` → `entities.fight.FightAI`）
- 触发两路：命令面板 quick pick；经 keybindings.json 为 `kbengine.httpRequest.run` 配 `args.name` 键位直发
- 执行流水进 OUTPUT 面板「KBEngine HTTP 快捷请求」；失败以 `✗` 标记加错误弹窗呈现

字段与变量表见 [配置说明](./configuration.md)，命令细节见 [命令与面板](./commands.md)。

## 快速执行动作

- 动作清单写在工作区 `.kbengine/debug.json` 顶层 `quickActions` 数组（跟着 KBEngine 工程走，不进 VS Code 设置、不进 `launch.json`）
- 三类后端白名单：`command`（VS Code 命令）、`script`（配置里显式声明的脚本）、`http`（配置里写死的本地热更 URL）；不做任意 shell 入口
- 触发两路：Servers 视图标题栏按钮 + `.def` / Python / XML 编辑器右上角按钮 + 命令面板 `Run Quick Actions`
- 动作缺省弹 modal 确认框，流水进 OUTPUT 面板「KBEngine 快速执行动作」，失败一次性弹窗并留退出码/状态码
- 首次创建配置扫描生效配置根与 `assetsRoot` 的 `.bat` / `.ps1`；扫描动作的 `cwd` 指向脚本所在目录。命令面板可用 `Rescan Scripts for Quick Actions` 更新扫描动作且保留手工动作
- `.ps1` 显式使用 PowerShell 执行；script 动作可选启用 Python venv 并指定目录，或自动查找 `.venv` / `venv`
- 首装扫一层工作区根的 `.bat` 与 `.ps1`，全部列入多选提示登记（词表只定分类），取消后本工作区不再自动弹

命令细节见 [命令与面板](./commands.md)，配置键与变量表见 [配置说明](./configuration.md)。

## 自动热重载（盘点 G5）

- 文件保存/监视 → 按名触发上面的 `quickActions` 动作。门控 `kbengine.hotReload.enabled` **默认开启**（用户令 2026-11-06）：新工作区不写配置也按 `**/*.py` 建监视，`actionName` 留空时保存即向 `http://127.0.0.1:8090/hotfix?module_name=<模块名>` 发默认热更请求（`module_name=<模块名>` 在 query 与 body 各带一份），引擎不可达如实报失败。一键关 = 点状态栏「热更」项或 `kbengine.hotReload.toggle`；首次激活弹一次可关闭的非模态提示。开关改动即时生效，不必重启窗口
- 变更、创建、删除三通道都算保存事件，经去抖合并成一次执行；触发路径跳过执行确认框，动作失败或异步执行异常会被捕获并报告，不产生未处理 Promise rejection
- `actionName` 留空或匹配不到任何动作时，事件照常触发但只往 OUTPUT 通道「KBEngine 快速执行动作」落一行流水，不弹窗、不执行
- `http` 动作的真实响应会进逐目标台账：2xx 落「已送达未确认」（仅当回包体按已记录回执协议逐字回显所发文件时才升格 accepted），非 2xx 落 failed 点名状态码；未知回包体保持未确认。宣称 `applied` 需要双证——回执 digest 必须与所发文件内容 sha256 一致——证据不足（运行时无协议、内容不可读、digest 不符、核验超时）一律保持未确认并记录阻塞原因
- 批内出现 `.def` 文件先过结构闸：序列化/RPC 参数变化（属性或方法增删、类型/Flags/签名变化）整批不发普通 reload 并弹需重启警告；注释/空白级 def 编辑与纯 Python 批照常发送
- `kbengine.hotReload.showBatchSummary` 把台账全部目标聚合进日志通道：有败有成显示 partial 点名失败目标，各目标逐文件原因可查
- `kbengine.hotReload.retryFailed` 只把失败目标经真实 quick action 入口重发（已确认成功侧绝不重发）；命令在可取消的进度通知下执行——取消后不再发送——重发成功后经与 fire 路径同一套回执/核验面把台账如实翻面
- `kbengine.hotReload.showRevisionEvidence` 逐文件展示带来源标签的 revision 证据：本地重算的 fileHash、`.def` 结构 semanticHash、运行时回执的 engineDigest（只归到回执逐字回显的文件）；跨类不比较，缺的种类如实缺席

## 依赖图能力

- Mermaid 可视化
- 继承与 `ENTITYCALL` 关系展示
- 图中跳转到实体定义
- 导出 SVG
- 导出 PNG

## 流程图能力

- 客户端到 baseapp/cellapp 的方法调用与属性自动同步关系，Mermaid 可视化
- 边语义按属性 `Flags` 位标注，逐边列出引擎出处（文件:行号）与成员声明位置
- 点击成员行回跳 `.def` 声明处
- 未 Exposed 的 BaseMethods 单列「客户端调不到的方法」
- 刷新重读磁盘上的 `def`/`entities.xml`
- 导出 Markdown、SVG、PNG

## 代码生成

- 实体创建向导
- 预置模板（10 个：账号、角色、NPC、物品、怪物、场景、公会、队伍、邮件、空实体）
- 自动生成 `.def`
- 自动生成 Python
- 自动注册到 `entities.xml`
- 客户端实体 SDK 生成（按 `entities.xml` 登记的实体生成客户端骨架，TypeScript / C# / Python 可多选）
- 定义形态向导（批139，盘点 G7）：实体向导之外一次生成一种形态——代理（`proxy_defs/` 下的 Proxy def，`Parent` 指向被代理实体；引擎只从 `entity_defs/` 装载 def，文件头与结果说明注明须移入该目录并在 `entities.xml` 登记）、空间（`entities.xml` 登记 `hasBase` + `hasCell`）、组件（`components/` 下 def，可选往实体 `<Properties>` 段末挂一条 `COMPONENT` 属性）、固定字典类型（写入 `types.xml`）。已存在的文件默认不覆盖，重复登记与结构异常都如实说明不硬插

说明：
生成器受 `kbengine.generator.*` 配置影响，`entities.xml` 写入固定位置 `{assetsRoot}/scripts/entities.xml`；客户端实体 SDK 受 `kbengine.clientSdk.outputDir` 影响。

## 性能分析

- 工作区全量 `.def` 静态检查（`Analyze Def Performance` 命令）
- 优化建议写入输出面板，并以诊断落入问题列表

## 代码片段生成

- 选区生成自定义片段（`Generate Snippet from Selection` 命令）
- 片段语法转义并剥离公共缩进（按编辑器 `tabSize` 列语义，tab/空格混用仍保相对层级），合并写入 `.vscode/kbengine-custom.code-snippets`
