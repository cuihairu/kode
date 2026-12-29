# 配置说明


Kode 的配置分两摊:`kbengine.*` 设置项(VSCode `settings.json`)和服务端 XML 配置(`kbengine_defaults.xml`、元件 `kbengine.xml`)。设置项**按功能分区**介绍(诊断、悬停、CodeLens 与 inlay、跳转、路径、配置视图、服务与日志、远程调试、Python、生成器、telnet、HTTP、热重载、数据库)——每区一张小表给出类型、默认值与说明,表后是该区改动影响与常见误配;服务端配置怎么分层合并、telnet 端口/密码从哪来,先读「服务端配置的三层」。

设置项默认值均取自本扩展 package.json 贡献点,引擎侧取值取自 `kbengine_defaults.xml`;两处都查不到的,标「来源未考」。

## 服务端配置的三层

引擎装载服务端配置的规则:先读引擎默认配置,再读元件配置,同键覆盖。Kode 的 telnet 探测和「最终配置」视图都按这个口径取值。

| 层 | 文件 | 定位方式 |
| --- | --- | --- |
| 1 引擎默认 | `kbe/res/server/kbengine_defaults.xml` | 由 `kbengine.binPath`(指向 `kbe/bin/server`)向上推导 |
| 2 元件覆盖 | `kbengine.xml` | `kbengine.assetsRoot` 下的 `kbengine.xml` 与其 `res/server/kbengine.xml` 优先;未设或未命中时发现出的资产根(批128)参与;最后按约定路径探测工作区根:`kbengine.xml` → `res/server/kbengine.xml` → `assets/res/server/kbengine.xml`,取第一个存在的 |
| 3 最终生效 | (合成,不落盘) | 第 1 层先载,第 2 层同键覆盖 |

层的定位设置 `kbengine.assetsRoot`(以及退役的二进制路径覆盖值,见下方退役注记)都是支持 VS Code 变量的目录:值先做变量展开(`${workspaceFolder}`/`${env:NAME}` 等),相对路径按工作区根拼接;展开为空串按「未配置」处理,照常走自动发现。

覆盖口径:

- 同名键两边都有:取元件配置的值;
- 只有默认有:保留默认;
- 只有元件有:新增;
- 容器段两边都有:递归下钻,子键按名字对齐;
- 重复名列表(如 `<addresses>` 下多个地址):元件配置整表替换,不与默认表交错。

前后对照:

| 键 | 引擎默认 | 元件 kbengine.xml | 最终生效 |
| --- | --- | --- | --- |
| `baseapp/telnet_service/port` | 40000 | 41000 | 41000(覆盖) |
| `baseapp/telnet_service/password` | `pwd123456` | (未写) | `pwd123456`(仅默认有,保留) |
| `baseapp/archivePeriod` | 300 | 600 | 600(覆盖) |
| `baseapp/externalAddress` | (未写) | `10.0.0.9` | 10.0.0.9(新增) |

### 查看最终配置

三个入口,内容相同,都是只读虚拟文档 `kbengine-final.xml`,不落盘:

- 侧栏 KBEngine → Config 视图的「最终配置」节点,点击即开;
- 命令面板 `Show Final Server Config`(`kbengine.config.showFinal`);
- 扩展激活且能定位 defaults 时自动在后台打开(设置 `kbengine.showFinalConfigOnOpen`,默认关闭;找不到 defaults 静默跳过)。

文档头部注释标明 defaults 与元件配置的来源路径。defaults 或元件 `kbengine.xml` 保存、新增、删除后自动重算(`kbengine.autoRefreshFinalConfig`,默认开)。对字段悬浮可看作用说明。

### telnet 端口/密码怎么读

telnet 没有独立一套参数,就是上面三层加一个显式设置层,按序取第一个非空值:

| 参数 | 取值顺序 |
| --- | --- |
| 端口 | 设置 `kbengine.telnet.port`(>0)→ 元件 `kbengine.xml` `<telnet_service>` 的 `port` → 引擎 defaults 该组件的端口 |
| 密码 | 设置 `kbengine.telnet.password` → 元件段 `password` → 引擎 defaults `password` → 空(不自动登录) |
| 主机 | 设置 `kbengine.telnet.host`,留空用 `127.0.0.1` |

两条边界:

- 元件 `kbengine.xml` 没有 `<telnet_service>` 段且设置没给端口 → 不探测,telnet 面板、状态灯、独立树视图都不出现。引擎 defaults 里虽有 `<telnet_service>` 段,但 defaults 只供数值回落,不会单独把 telnet「打开」;
- 元件段存在但没写端口 → 按引擎默认组件端口表逐组件探测:loginapp 31000 / dbmgr 32000 / interfaces 33000 / logger 34000 / baseapp 40000 / cellapp 50000 / bots 51000;defaults 里写了端口的组件以 defaults 为准。

`.kbengine/debug.json` 与这条链无关,它只服务调试流程(见「调试配置文件」一节)。

## kbengine.* 设置项总览(按功能分区)

207 项设置按功能分区,每区一张小表(配置项/类型/默认值/说明),表后紧接该区的改动影响与常见误配——不再是一张 76 行的大表。找一个设置,先按功能定位分区,再在区内对行。

VS Code 设置界每个键的提示都以 `markdownDescription` 写成:一句话作用 + 「默认值」段 + 跳回本指南的深链。设置 UI 只渲染 `markdownDescription`(裸 `description` 里的 markdown 不渲染)。`tests/configMarkdownDescription.test.ts` 把 package.json 与本页对账锁定:每键必须有含默认值段的 `markdownDescription`、每个 enum 必须逐选项给说明、提示里的指南链接锚点必须真存在于本页标题。

### 游戏文本本地化

| 设置 | 类型 | 默认值 | 用途 |
| --- | --- | --- | --- |
| `kbengine.localization.enabled` | 布尔 | `false` | 启用游戏文本静态本地化查询。 |
| `kbengine.localization.inlayHints` | 布尔 | `true` | 在 Python 行内提示中显示解析出的游戏文本。 |
| `kbengine.localization.hover` | 布尔 | `true` | 在悬停中显示游戏文本 ID 和已配置译文。 |
| `kbengine.localization.tableName` | 字符串 | `""` | 语言表的 Python 全局变量名。 |
| `kbengine.localization.idColumn` | 字符串 | `""` | 语言表每行保存游戏文本 ID 的字段名。 |
| `kbengine.localization.languages` | 数组 | `[]` | 映射游戏语言 ID 与语言表字段。 |
| `kbengine.localization.selectedLanguageId` | 字符串或数字 | `""` | 当前游戏语言 ID；空值停用查询。 |
| `kbengine.localization.fallbackLanguageIds` | 数组 | `[]` | 按查询顺序排列的回退游戏语言 ID。 |
| `kbengine.localization.constantModules` | 数组 | `[]` | 语言 ID 常量模块的工作区相对路径白名单。 |
| `kbengine.localization.callBindings` | 数组 | `[]` | 将本地化文本提示限定到已配置调用及参数位置。 |

### 诊断

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.enableDiagnostics` | boolean | `true` | `.def` 诊断总开关(批147 起同管 entities.xml 同名重复登记检查) |
| `kbengine.enableStructureDiagnostics` | boolean | `true` | 结构化校验开关(重复属性/方法、子标签位置、缺字段、字段重复定义) |
| `kbengine.receiverNoneDiagnostics` | boolean | `true` | Python 侧诊断:`self.client`/`self.cell`/`self.base` 成员引用无判空 guard(正向 if、早退、别名；hasattr 不代表非 None)报 Warning 并附引擎源码;同时检查 `.def` 段错配(经接收者调用其对应 section 未声明的方法) |
| `kbengine.configContractDiagnostics` | boolean | `true` | 工作区配置层只读契约检查(工作区级):`.kbengine/debug.json` 的 `components` 空/缺、已知组件 telnet 端口缺失或偏离引擎默认、telnet 段被注释、JSON 不可解析;`python.analysis.extraPaths` 含 `../..` 双层上跳、指向不存在目录,或 `python.analysis.extraPaths` 绝对路径条目(`kbengine.configContract.extraPathsAbsolute`);`.gitignore` 缺 `.kbengine/`;CLAUDE.md/README 声明的 telnet 密码/端口与 debug.json 实值冲突。每条 finding 报 Warning 附中英修复建议;激活首扫、契约文件打开/保存即扫、变更即重算。仅在存在 `.kbengine/` 托管目录的工作区启用(其余工作区零噪声) |
| `kbengine.configValueDiagnostics` | boolean | `true` | `kbengine.xml` 配置值校验——只查有源码/schema 依据的维度:类型不符(引擎读取点/注释类型声明证据)报 Error(引擎启动时解析该键);不在注释枚举块的值报 Warning(引擎对未登记值按掩码/忽略处理);`kbengine_defaults.xml` 不存在的键报 Information(配置层只读已知键,custom 独有键被容忍忽略——自己工具在用可无视)。范围/必填无机器可判证据源,如实不实现(零产出,不虚构区间) |
| `kbengine.attributeNoneDiagnostics` | boolean | `true` | Python 侧诊断:用户自管属性(非 `.def` 声明)`self.<属性>` 的类型收敛含 None 且当前位未窄化时,成员访问/调用前判空报 Warning(流敏感:`__init__` 赋值收敛、`is None`/`is not None` 守卫与早退均参与窄化) |
| `kbengine.propertyDirectionDiagnostics` | boolean | `true` | Python 侧诊断:def 属性访问方向违规——`self.<属性>`/`self.<role>.<属性>` 的访问位置(裸访问取进程作用域、接收者限定取接收者角色)不在属性 Flags 推导的三域位内时报 Warning;文件作用域无法确定(不在 `scripts/base|cell|client|bots`)时降级为 Information(不标 Error) |
| `kbengine.readOnlyWriteDiagnostics` | boolean | `true` | Python 侧诊断:实体脚本对引擎内建只读属性(`self.id`/`self.isDestroyed`/`self.className` 及各面只读项)的普通赋值/增强赋值/注解赋值/del 报 Warning(引擎仅 GET,写入运行时被拒);合法可写属性(`self.position`、`self.shouldAutoBackup` 等)与非实体脚本同名字段不报 |
| `kbengine.startupScriptDiagnostics` | boolean | `true` | 启动脚本诊断:.sh/.bat 启动脚本里的服务器进程启动行(machine/logger/dbmgr/baseappmgr/cellappmgr/baseapp/cellapp/loginapp/bots)——未知 `--xxx` 参数(疑似拼写错误)、`--cid`/`--gus` 值非数字、引用 `$KBE_RES_PATH`/`$KBE_BIN_PATH`/`$KBE_ROOT` 但本文件未赋值且未 source——报 Warning;非启动行(echo/pkill/注释,以及参数面不同的独立工具 kbcmd/guiconsole)一律不检,`--help` 之类不会误报 |
| `kbengine.spaceNavDiagnostics` | boolean | `true` | 空间/导航语义诊断:setSpaceData/delSpaceData 使用保留键 `_mapping`、调用 navigate/navigatePathPoints 但全文无 canNavigate、addSpaceGeometryMapping params 字典的字符串层键——报 Warning(默认启用) |
| `kbengine.rpcArgCountDiagnostics` | boolean | `true` | RPC 实参数量诊断:`self.base/cell/client.<method>(...)` 调用点顶层实参数与 .def 该方法(调用所属 section)声明的 `<Arg>` 数明确不符时报 `kbengine.rpcArgCount` Warning(默认启用);星号实参/动态接收者/声明未就绪/段外声明/括号不闭合保留未知一律不报,inlay 提示不替代诊断 |
| `kbengine.rpcReturnValueDiagnostics` | boolean | `true` | RPC 方法返回值 lint(KBE-PY-032/032b):.def exposed 方法(BaseMethods/CellMethods/ClientMethods)实现里带返回值的 return 报 Warning——KBE 远程方法调用是单向的,引擎直接丢弃 Python 返回值(baseapp/entity.cpp:990、cellapp/entity.cpp:1034、client_lib/entity.cpp:233),调用方永远收不到;返回值可证是实体(createEntity*/entities 查询/实体脚本类实例化/赋值链)报 Error(被丢弃的实体永不销毁,C++ 内存泄漏;魔改 fork 可能回收,仍告警)。非 exposed 块/未声明方法/嵌套 def/裸 return/return None/实体面不可证保留未知一律不报;应改用回程 RPC 而不是 return |
| `kbengine.rpcArgTypeDiagnostics` | boolean | `true` | RPC 参数序列化类型诊断：`self.base/cell/client.<method>(...)` 调用点实参为字面量形态可判定、且与调用所属 section 声明的 `<Arg>` 内建类型族明确不兼容时报 `kbengine.rpcArgType` Warning，逐族引引擎打包行为取证（整数族传错型静默打 0，FLOAT/DOUBLE/STRING/UNICODE 不写流致远端按定宽读取错位，BLOB 只收 bytes，VECTOR 经序列协议逐分量读取；默认启用）；非字面量形态/types.xml 别名与 ARRAY、FIXED_DICT/pickle 族/ENTITYCALL 永不声称，VECTOR 的 list/tuple 实参留未知，数量不符归 rpcArgCount 诊断 |
| `kbengine.roleMisuseDiagnostics` | boolean | `true` | 角色错用诊断:实体脚本里 `self.<内建属性>` 属于其他角色面(baseapp/cellapp/client)而当前面未注册时报 `kbengine.roleMisuse` Warning 并引注册面引擎源码(默认启用);角色不明与普通 Python 类不猜,属性面表与内建属性 hover 元数据同源 |
| `kbengine.entityScriptBaseClassDiagnostics` | boolean | `true` | 实体脚本基类面诊断:实体模块文件(`{EntityName}.py`)必须暴露与模块名同名的类(类名一致性硬闸,引擎 `GetAttrString`),实体类必须派生自组件名册任一基类(基类合法性硬闸,引擎 `isSubClass`;cellapp=Entity/EntityComponent,baseapp=Entity/Proxy/EntityComponent)。只报可证形态——类名闸对模块命名空间绑定名放行(定义类/模块级实例赋值/import 任一,`GetAttrString` 取得到即过),基类闸只报「无任何直接基类 + 名册非空」;client 名册未取证与面歧义不猜(默认启用) |
| `kbengine.proxySessionSemanticsDiagnostics` | boolean | `true` | Proxy 会话语义诊断(baseapp 实体脚本):`onLogOnAttempt` 返回 `LOG_ON_WAIT_FOR_DESTROY`(当前引擎未为该值落地排队等待流程,`baseapp.cpp:4020-4021` 与 default 同支=实际同拒绝;仅 `LOG_ON_ACCEPT`/`LOG_ON_REJECT` 稳定)与 `giveClientTo(self)`(目标是自己=giveClientTo 前置校验必败,引擎抛 `onGiveClientToFailure`)报 `kbengine.proxySessionSemantics` Warning;只接管 baseapp 面,面不明与非 baseapp 不猜(默认启用) |
| `kbengine.postDestroyDiagnostics` | boolean | `true` | 销毁后访问诊断:同一函数内可确定的同块 `self.destroy()` 之后直接访问 `self.<成员>`(id/isDestroyed/className/destroy 除外),且两者间无同层无条件早退,报 `kbengine.postDestroy` Warning(默认启用);条件销毁/跨块/跨回调/异常/def 声明 destroy(动态分派)一律不猜 |
| `kbengine.cellDataWriteDiagnostics` | boolean | `true` | cellData 已知字段写入诊断:对已知 `self.cellData["<键>"]` 字段的字面量赋值按声明类型校验引擎标量结构与取值范围(datatypes.cpp 注册表),报 `kbengine.cellDataWriteType` Warning 并附声明来源(默认启用);未知键、非标量类型(PYTHON 族、ARRAY、FIXED_DICT、自定义别名)、右侧非字面量或跨行、bool 入整数、int 入 FLOAT 一律不报;别名接收者按最近赋值规则核定,重绑定后不查 |
| `kbengine.spaceDataProtectedKeyDiagnostics` | boolean | `true` | spaceData 保护键写入诊断:`setSpaceData` / `delSpaceData` 的 key 为 `_mapping`(引擎按大小写不敏感拒收并抛 `AssertionError "key{_mapping} is protected!"`,spacememory.cpp 保护契约)时报 `kbengine.spaceDataProtectedKey` Error,锚在键字面量上(默认启用);`getSpaceData("_mapping")` 豁免(`_mapping` 即空间几何映射路径,引擎自写自读,spacememory.cpp:543-554);键保护与 spaceID 可解性正交,动态空间的写/删照报;非字面量键不判 |
| `kbengine.cellDataWrongKeyDiagnostics` | boolean | `true` | cellData 错键提示:未知键的裸下标读已证缺失且文档内无追踪不到的增键面(动态键写/`update`/`setdefault`)时报 `kbengine.cellDataWrongKey` Warning 并给最接近的声明键候选与声明来源;世界开放或 `.get` 形态只给低置信建议(`.get` 永不报必然 KeyError);声明键/内建键、写点(写即引入键)、已证存在的未知键一律不报;距离超上限或平局不给候选 |
| `kbengine.cellDataCallbackDiagnostics` | boolean | `true` | cellData 回调入口访问诊断:onGetCell 是唯一确定窗口——引擎在调用脚本回调前已销毁 cellData 属性(baseapp/entity.cpp:1024 删属性,回调自 :1030 起),回调内先读 `self.cellData` 必抛 AttributeError,报 `kbengine.cellDataLifecycle` Warning;方法内普通赋值重建属性后读取静默,`del` 之后再读重新可报,下标/`.get`/迭代/别名都按读取算;仅 base 角色实体脚本,其余回调(onLoseCell/onRestore 等)一律不分析(默认启用) |
| `kbengine.fixedDictMutationDiagnostics` | boolean | `true` | FIXED_DICT 子键赋值诊断(KBE-PY-015):FIXED_DICT 属性的子键赋值(`self.<属性>.<键>` / `self.<属性>['<键>']`,含增强赋值)不触发属性同步事件,报 `kbengine.fixedDictNestedMutation` Warning 并给「整体重赋」quick fix(`{**old, key: rhs}`);属性顶层整体赋值/非 FIXED_DICT 属性不报 |
| `kbengine.fixedDictConstructDiagnostics` | boolean | `true` | FIXED_DICT 构造点诊断:整段 dict 字面量赋给 FIXED_DICT 型目标(`self.<属性> = {…}` / `self.<属性>["<键>"]… = {…}`)按 types.xml 声明字段集校验,缺字段、未知键、字段值结构错配报 `kbengine.fixedDictConstruct` Warning 并附声明来源(默认启用);普通 dict(裸名目标、属性不可解析或非 FIXED_DICT 型、增强赋值、比较/调用右侧)不接管;`{**展开}` 或动态键开放键宇宙(缺字段不报,未知字面量键照报);标量范围面归范围车道,嵌套 dict 字面量不下钻 |
| `kbengine.scalarAssignDiagnostics` | boolean | `true` | def 属性标量赋值诊断:整行字面量赋给可解析为引擎标量的目标(`self.<属性> = …` 根形态含沿 types.xml aliasType 链下钻的别名、`self.<属性>["<键>"]… = …` FD 字段形态经 STRUCT-02 键链、`self.<属性>[<整数>] = …` 数组元素形态)按同一 CELL-08 datatypes.cpp 注册表裁结构与范围——结构错配(字符串/bytes/向量/None)与整数越界(负入无符号、越带宽边界,BigInt 精确)报 `kbengine.scalarAssign` Warning 并附声明来源(`Avatar.def:5` / `types.xml:30` 形;默认启用);引擎标量名在注册表层裁定,绝不凭 Python 类型名判断;`bool` 按 `int` 放行;dict 字面量归构造面;名字/调用右侧、目标不可解析、FD 容器、数组 FD 元素与混合链(数组元素再取键)一律不报 |
| `kbengine.destroyedEntityReferenceDiagnostics` | boolean | `true` | 已销毁实体引用滞留诊断(KBE-PY-016):把 `self` 存入模块级 list/dict/set 报 `kbengine.destroyedEntityReference` Warning——实体销毁后引用滞留,引擎 3600 s 后打 garbages 泄漏告警,应在 `onDestroy` 里解除引用;局部容器/非 self 实参/读操作不报 |
| `kbengine.entityReferenceCacheDiagnostics` | boolean | `true` | 实体引用缓存诊断(KBE-PY-031):可静态证明为实体的对象存入类属性、模块级容器或引擎定时器闭包时报 `kbengine.entityReferenceCache` Warning——销毁后 C++ 内存无法释放,garbages 3600 s 才告警;quick fix 改存 `entity.id`(下游读取需手动同步)。仅分析固定钩子形参、`KBEngine.entities` 查询与赋值链种子——`self.addTimer`(KB-001 安全)、`createEntity*`、`.id` 读取、裸名字与动态调用一律不报 |
| `kbengine.typeImpact.enabled` | boolean | `true` | 类型影响面预览(IDX-REL-001):`kbengine.showTypeImpact` 对一个 types.xml/alias.xml 自定义类型条目(典型场景:FIXED_DICT 字段变更),列出类型链能到达它的全部 .def 属性——直接引用、ARRAY 元素型、别名链——并经实体映射索引列出这些属性的 .py 访问点。def 边索引按文件+内容身份增量更新,改一个 types.xml 不会重解析 def 文件 |
| `kbengine.fieldChannels.enabled` | boolean | `true` | 序列化往返索引(IDX-REL-003):`kbengine.showFieldChannels` 对一个字段或 def 属性列出三通道的具体编码点——wire encode(引擎 addToStreamEx,用户实现 getDictFromObj 时锚在其返回字面量键位)、wire decode(引擎 createFromStreamEx,用户实现 createObjFromDict 时锚在其入参键读取位)、DB 落库(持久属性按流序入 entity_table blob;非持久属性如实报「不落库」)。序列化形状按文件+内容身份增量缓存,types.xml 字段改名不会重解析 python;改名后旧拼写作为 stale 锚点单独列出 |
| `kbengine.timerCleanupDiagnostics` | boolean | `true` | 定时器注销提示(KBE-PY-017):`onDestroy` 方法体内的 `self.delTimer(...)` 实语句报 `kbengine.timerCleanupOnDestroy` Information——引擎 `destroy()` 已取消全部定时器(`scriptTimers_.cancelAll()`),销毁期注销冗余;陈旧 id 静默返回 -1 |
| `kbengine.diagnostics.checkUnknownTypes` | boolean | `true` | 检查未知类型名 |
| `kbengine.diagnostics.checkUnknownFlags` | boolean | `true` | 检查未知 Flags 值 |
| `kbengine.diagnostics.checkUnknownDetailLevels` | boolean | `true` | 检查非法 DetailLevel 值 |
| `kbengine.diagnostics.checkDuplicateDefinitions` | boolean | `true` | 检查重名属性/方法 |
| `kbengine.diagnostics.checkMissingPropertyFields` | boolean | `true` | 检查属性缺 `Type`/`Flags` 或字段重复 |
| `kbengine.diagnostics.checkDefMethodMissingInPython` | boolean | `true` | def↔Python 方法一致性(正向):实体 `.def`(Base/Cell/Client 方法节)声明的方法在对应同名 Python 实体类中无实现时,在 def 方法行报 Warning 并关联目标 Python 文件与类名(默认开) |
| `kbengine.diagnostics.checkPythonMethodNotInDef` | boolean | `false` | def↔Python 方法一致性(反向,启发式):Python 实体类方法在 `.def` 中无声明时报 Warning——跳过引擎钩子与 `__dunder__`(默认关;要更严的方向再开) |
| `kbengine.diagnostics.checkProcessTopology` | boolean | `true` | 进程拓扑定义期错配预警:校验 workspace 根(可选)的 `process_topology.xml` 清单与实体 def——方法节(Base/Cell)或持久属性对应的拓扑角色缺失、进程名/端口重复、单例角色重复、未知角色/依赖、`hosts` 承载归属矛盾,全部报定位精确的 Warning(默认开;无清单时静默零发现) |

| 配置项 | 关掉会怎样 | 常见误配 |
| --- | --- | --- |
| `enableDiagnostics` | `.def` 的类型、Flags、结构问题与 entities.xml 同名重复登记全部不再提示 | 忘了重开,以为代码没写错 |
| `enableStructureDiagnostics` | 重复属性/方法、子标签位置错、缺 `Type`/`Flags`、字段重复定义都不报 | 与上一项搞混:这项只管结构,类型名拼错归 `checkUnknownTypes` |
| `receiverNoneDiagnostics` | Python 脚本里无判空的 `self.cell`/`self.base`/`self.client` 引用与 `.def` 段错配不再提示 | 接收者在对端不在时(玩家离线、丢 cell)就是 None;关掉只是不告警,调用并不会因此安全 |
| `configContractDiagnostics` | 配置层契约违规(components 空、telnet 端口偏离默认、extraPaths 双层上跳、缺 `.kbengine/` ignore 条目、文档与配置密码/端口冲突)不再提示 | 这些正是一个真实内网开发机暴露过的事故形态(Start Debugging 无预设目标、照文档密码连不上 telnet、一次 `git add -A` 把含明文密码的 debug.json 提交进仓);关掉只是不告警,问题本身还在 |
| `propertyDirectionDiagnostics` | Python 脚本里方向违规的 def 属性访问不再提示 | base 段访问 cell 域属性是真实引擎侧失效(该域不存在此属性);关掉只是不告警 |
| `startupScriptDiagnostics` | 启动脚本诊断(未知 `--参数`、`--cid`/`--gus` 非数字、`$KBE_RES_PATH`/`$KBE_BIN_PATH`/`$KBE_ROOT` 引用未赋值)不再提示 | 关掉只是不告警;本文件从不赋值 `$KBE_RES_PATH` 的进程照样找不到资源 |
| `diagnostics.checkUnknownTypes` | 类型名拼错不再报 | 自定义类型要能找到才不误报:先查 `entity_defs/types.xml`、`scripts/entity_defs/types.xml`、`assets/scripts/entity_defs/types.xml`,再到 `user_type/<Type>.py`、`scripts/user_type/<Type>.py`、`assets/scripts/user_type/<Type>.py` |
| `diagnostics.checkUnknownFlags` | Flags 拼错不再报 | — |
| `diagnostics.checkUnknownDetailLevels` | DetailLevel 非法值不再报 | — |
| `diagnostics.checkDuplicateDefinitions` | 真重名漏报 | 提示过多的项目可关,代价是漏掉真重名 |
| `diagnostics.checkMissingPropertyFields` | 缺 `Type`/`Flags` 的属性不报 | — |
| `diagnostics.checkDefMethodMissingInPython` | def 方法缺 Python 实现不再提示 | def 侧的一键生成实现 CodeAction 仍然可用,只静音诊断 |
| `diagnostics.checkPythonMethodNotInDef` | Python 里 def 未声明的方法不再提示 | — |

诊断只在打开或编辑 `.def` 文件时触发;`kbengine.receiverNoneDiagnostics` 另在打开或编辑 Python 实体脚本时触发。`kbengine.*` 配置变化后会重扫已打开文档。

### 悬停

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.hover.showTagDocs` | boolean | `true` | `<Type>`、`<Flags>`、`<Properties>` 这类标签的悬停说明(出现频率最高,嫌提示多优先关它) |
| `kbengine.hover.showValueDocs` | boolean | `true` | `UINT32`、`BASE_AND_CLIENT`、`FAR` 这类值的悬停说明 |
| `kbengine.hover.showSymbolDocs` | boolean | `true` | 悬停自定义属性名/方法名显示当前定义的 `Type`、`Flags`、`Arg` 等上下文 |
| `kbengine.hover.returnTypeInference` | boolean | `true` | 悬停时根据 Python 返回注解推导局部变量类型；关闭后悬停不会启动注解索引构建 |
| `kbengine.hover.typeStorage` | boolean | `true` | `.def`/`types.xml` 里 types.xml 自定义类型的存储悬停(落库表/列/类型与形态) |
| `kbengine.hover.implementedBy` | boolean | `true` | python 侧悬停被 types.xml `implementedBy` 引用的符号时的反链 |
| `kbengine.hover.entityRegistration` | boolean | `true` | 悬停 `entities.xml` 实体名时的注册信息(`Utype`/清单位置) |
| `kbengine.hover.defChain` | boolean | `true` | 悬停 `Parent`/`Interfaces` 等声明元素时的归并 def 链 |
| `kbengine.hover.eventStats` | boolean | `true` | python 侧悬停事件名时的注册/触发统计 |
| `kbengine.hover.createNamespaceTimeline` | boolean | `true` | python 侧 `__init__` 声明行的 createNamespace 时序面板（def 属性默认值装载、params 逐键处理、之后才进 `__init__`，带引擎源码行号取证）（CREATE-06） |
| `kbengine.hover.apiDocs` | boolean | `true` | 悬停显示 KBEngine Python API 文档(`KBEngine.<api>` 访问、生命周期回调 def 行、内建属性追加段) |
| `kbengine.hover.behaviorNotes` | boolean | `true` | 悬停追加实体行为注记段(属性/回调的行为知识提示,文案取自知识页抽取库) |
| `kbengine.hover.serverConfig` | boolean | `true` | 悬停 `kbengine.xml` 服务配置字段时的取值与说明(批112 悬停面整体关断) |
| `kbengine.hover.language` | string | `auto` | 悬停文案语言(IDE-I18N-002):`auto` 探测——VS Code 界面语言/系统 locale 为中文或 UTC+8 时区取中文,否则英文;亦可显式 `en`/`zh-cn`。服务配置悬停面已接入,其余悬停面逐步接入 |
| `kbengine.hover.startupScript` | boolean | `true` | 悬停/补全 .sh/.bat 启动脚本里的 KBEngine 启动参数与说明——CLI 参数 `--cid`/`--gus`/`--hide`/`--KBE_ROOT`/`--KBE_RES_PATH`/`--KBE_BIN_PATH`、环境变量 `KBE_ROOT`/`KBE_RES_PATH`/`KBE_BIN_PATH`/`KBE_TIMING_METHOD`/`KBE_COMPONENTID`/`KBE_BOOTIDX_GLOBAL`/`KBE_BOOTIDX_GROUP`/`UID`/`UUID`(双语,附引擎源码行);`--` 前缀补全参数、`KBE_` 前缀补全环境变量;关闭即同时关断悬浮与补全两面 |
| `kbengine.hover.asyncBudgetMs` | number | `2500` | 悬停 def 方法/接收者调用/内建属性三条异步链的总预算(毫秒):超预算即截断该层并记 LogHub(过滤 `[kode-hover][timeout]`),不再永转 loading;`<= 0` 关闭预算闸(旧的无限等待) |

前三项全关后 `.def` 悬停只剩语法高亮。批154(2026-10-20)起其余六面按功能各一枚独立开关,不设总闸一刀切——只关吵的那一面,其余照常。

### 配置补全

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.configCompletion.enabled` | boolean | `true` | 配置 XML 键与枚举值补全(`kbengine.xml` / `kbengine_defaults.xml` / `messages_fixed*.xml`):键名按光标父路径限定为恰一层子键(取自引擎 defaults 快照的字段身份,KSEM-CFG-03);值只按确定证据补全——注释枚举块逐值建议(附含义)、`Type: Boolean` 注解建议 `true`/`false`,其余类型不给值建议(不回填默认值,不猜) |

### CodeLens 与 inlay hints

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.codeLens.rpc` | boolean | `true` | Python 实现脚本里 def 声明的方法声明行上方的 RPC 标记(批126) |
| `kbengine.codeLens.eventCallbacks` | boolean | `true` | 事件回调标记——`addEvent`/`registerEvent` 的回调 def 声明处标事件名,`emitEvent` 处标监听数(批154 起从 RPC 镜链拆出独立注册) |
| `kbengine.codeLens.property` | boolean | `true` | Python 脚本 `self.<属性>` 访问处的属性标记(批135) |
| `kbengine.codeLens.propertyInitOrder` | boolean | `true` | 实体类 `__init__` 声明处标「属性先于 __init__ 装载 · 来自 <实体>.def」(IDE-PROP-001;引擎在 __init__ 前装载 Entity.def 属性,脚本未必有同名赋值;点击回 def) |
| `kbengine.codeLens.typesXml` | boolean | `true` | types.xml 类型声明行的落库镜链(批134) |
| `kbengine.codeLens.userTypeSerialization` | boolean | `true` | user_type 的 picker 类（`.py` 中继承 `Implements` 的类）及其运行时方法（`decode`/`asDict`/`createFromDict`）上的双向序列化 CodeLens：一行同时标明 XML wire 类型与 dict/list/对象内存类型，转换方向一眼可读（TYP-SERIAL-001） |
| `kbengine.codeLens.engineSpi` | boolean | `true` | 引擎经 `getEntryScript()` 以 SPI 模式调用的入口模块级函数标引擎 SPI 镜(KODE-CFG-012 36 方法表,标题带触发时机;组件角色由配置派生定,普通函数与表外方法不出镜) |
| ~~`kbengine.codeLens.fileModifiedTime`~~ | boolean | 2026-11-25 退役 | 已退役:独立文件修改时间镜并入热更状态镜(mtime 段现挂首行状态点尾部);键不再出现在设置面板(残留工作区值被静默忽略) |
| `kbengine.codeLens.mroChain` | boolean | `true` | mixin 链执行序镜：Python 方法 `def` 声明行显示「链 N: A → B → C」——所在类与各组合根 MRO 上定义了该方法的全部类按序排列，即 `for cls in type(self).__mro__` 遍历与 `super()` 接力在运行时的真实执行顺序（C3 完全由基类声明序决定，静态可推导；≥2 定义者才出镜，单定义者无顺序可言；点击按执行位次列出全部链落点，含多根视角）
| `kbengine.codeLens.entityCreate` | boolean | `true` | 创建实体调用点镜(CREATE-SITE-001):`KBEngine.createEntity(...)` 族 API 的 `entityType` 字符串字面量显示「创建实体 Swim → Swim.def:1」——优先解析 .def 声明,其次实体脚本的 `class Swim(...)` 行;未注册的名字显示「创建实体 <名字> · 未注册」且不带跳转目标,点击它解释未命中原因(kbengine.python.showEntityCreateMiss),而不是给一个死跳 |
| `kbengine.inlayHints.typeData` | boolean | `true` | python 侧 `self.<属性>` 访问处以内联提示显示解析到底的类型注解(types.xml 别名逐层解析到底层内建,如 SERVER_ID→int;PYTHON/未知落 Any 不显示);`self.base/cell/client` RPC 调用点每实参后内联显示 def 已声明的形参类型(`: 类型`,只显类型不带合成形参名,只做已声明的,过段闸);数组 `<of>` 元素类型在 `for item in self.<属性>:` 迭代目标与 `x = self.<属性>[i]` 下标赋值局部变量后内联显示(同一解析链),与属性 F12 同一解析索引(批154;解析到底口径 2026-10-29;元素类型 2026-11-04) |
| `kbengine.inlayHints.defParams` | boolean | `true` | entity 脚本区块(ClientMethods/BaseMethods/CellMethods)内 def 定义点的内联提示:未手写标注的形参名后内联 def 声明的 `<Arg>` 类型(`: 类型`),声明 `<ReturnType>` 时闭括号后内联 `-> 类型`;跨行 def 不出(与调用点 inlay 同规则) |
| `kbengine.inlayHints.defProps` | boolean | `true` | entity 脚本内整行注释锚 `# kode:props-from-def` 行尾内联渲染该实体 def 根级属性只读清单(逐属性名+解析类型;段悬停给 def 声明出处)。纯渲染层,不写代码,属性唯一事实源仍为 .def |
| `kbengine.semanticTokens.enabled` | boolean | `false` | Python 结构符号语义 token:class/function/method/parameter 名与装饰器(macro),declaration/async 修饰;决策核与 Rust golden 对拍同源(RUST-144)。默认关闭——Python 语义高亮通常由 Pylance 提供,冲突矩阵(RUST-148)裁定前按需开启;关闭时零 token |
| `kbengine.inlayHints.propertyShadow` | boolean | `true` | 淡色内嵌提示,永不下划线:`self.y = self.cellData["x"]` 赋值行与裸的域外读取处渲染「复制属性 x: <类型> · cell」;`self.cellData["key"]` 访问后渲染 key 的 def 面(标签只显 cell 面,域位不含 cell 保持原域位并追加「不在 cellData」,完整并集留悬停);解析得出 def 声明的提示把声明落点作导航目标(Ctrl+点击,与非复制提示一致);受 `kbengine.propertyDirectionDiagnostics` 双控 |
| `kbengine.domainMarkers.enabled` | boolean | `false` | 为**已解析**的 KBEngine 符号加编辑器装饰(下划线类,零颜色,悬停给域身份与出处),与 Pylance 语义高亮分层共存(装饰层,不占 semantic token 命名空间,RUST-148 默认关闭决策不变)。四个试点面:① `self.<DEF 属性>` 访问命中 def 属性(与 F12 同一解析索引,继承链由索引侧裁定);② `self.base/cell/client.<RPC>` 命中 def 方法(过段闸,同名跨 Base/Cell/Client 由接收者段分辨);③ entity 脚本树内、类体上声明且名字命中 36 条引擎生命周期钩子表的方法声明;④ 有确定身份的数据字典键(globalData/baseAppData/cellAppData 访问点键签名在索引里有真实写点)。解析未命中/索引未就绪(首扫)/未知接收者一律零装饰不猜;默认关闭(KODE-SYN-005 试点) |

四类 CodeLens 开关变更即时生效,不用重载窗口;inlay 无变更事件,关掉后下一次渲染生效。

### 跳转与导航

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.jumpLog` | boolean | `false` | 跳转决策路径日志开关(输出面板 KBEngine Navigation,过滤 `[kode-jump]`;关闭时零开销) |
| `kbengine.annotationLog` | boolean | `false` | 注解来源日志:开启后 hover 推导答话把所用来源(文档桶/磁盘快照)落到 KBEngine Annotations 输出通道;关闭时零开销 |
| `kbengine.index.syntaxGate` | boolean | `true` | Python 索引输入语法门(INDEX-DISCIPLINE-001):落盘重索引(保存/外部写盘经合并器收口)前做括号/引号/缩进单遍预检(零子进程);编辑中途保存的烂文件不入索引、索引保留上一次健康符号(诊断照常报语法错,编辑中导航不断);关闭后回到旧行为,烂文件照常入索引 |
| `kbengine.index.scanExcludeGlobs` | string[] | `[]` | 业务索引的用户排除 glob 兜底(ENGINE-LIB-SCAN-005):每条 glob 经 minimatch(dot 开)编译,对规范化绝对路径匹配,命中的文件/目录不进业务索引——发现链 def、事件/方法索引、Python 类索引共用同一排除面。裸目录名简写(如 `kbe`)按「任意前缀/kbe/任意后缀」的双星 glob 形态解释;坏模式跳过不炸扫描。引擎仓子树由引擎树标记自动剔除(见上文「怎么看索引工作状态」),本键是额外兜底 |
| `kbengine.python.enableMroJump` | boolean | `true` | Python 跳转层2(跨文件 C3-MRO + 组合根解析 mixin/基类方法)开关;关闭时层2 记 skip、不做全仓扫描,跳转回落层1(`.def` 派生索引)与层3(当前文件类作用域) |
| `kbengine.python.enableDataDictIndex` | boolean | `true` | KBEngine.globalData/baseAppData/cellAppData 跨进程数据字典键索引开关;键访问写点 `[K]=RHS` 与读点 `[K]`/`.get(K)` 按键签名互链,支持 Shift+F12 引用与 F12 跳转(读点跳写点);写点 RHS 值类型能推才显,同键读点 inlay/hover 显示该类型(如 `{"gold": 1}` 写点在 `get("cfg")` 读点显 `Dict[str, int]`);关闭后不查索引,引用/跳转交回常规链 |
| `kbengine.python.enableSpaceDataIndex` | boolean | `true` | 引擎 `KBEngine.setSpaceData` / `getSpaceData` / `delSpaceData`(仅 cellapp 注册、逐空间存储)的空间数据读写索引开关;spaceID 为 int 字面量或本文件模块级 int 常量绑定、key 为字符串字面量的调用按 `(spaceID, key)` 全等归族,支持键位补全、Shift+F12 引用与 F12 跳转(读/删点跳写点、写点跳首个异类点);动态 spaceID(解析不出)永不建族——动态空间不合并为同一确定对象;关闭后不查索引,补全/引用/跳转交回常规链 |
| `kbengine.python.callChainHints` | boolean | `true` | Python 实体方法 Call Chain 镜链与 `Show Call Chain` 命令;关闭后不显示链入口,命令也不生成预览 |
| `kbengine.python.callChainView` | string | `graph` | `Show Call Chain` 面板初始视图:`graph`(面板内嵌 mermaid,npm 依赖打包,离线可用)或 `text`(文本链兜底);面板内 Tab 选择持久到工作区状态且优先于本配置;graph 渲染失败自动回落 text 并在面板头说明 |
| `kbengine.python.apiMetadata` | boolean | `true` | KBEngine API 引擎版本/源码提交标识与原始声明位置;取不到源码标识显示 `unknown`,不硬造 |
| `kbengine.references.entityCreate` | boolean | `true` | 实体创建调用点反向引用(CREATE-SITE-001):光标停在实体类声明名(`class Swim(...)`)或 entities.xml 实体注册名上时,Shift+F12 列出工作区内所有 `entityType` 字面量同名的调用点(`KBEngine.<api>(entityType)` 参数家族——7 个创建 API 加 `deleteEntityByDBID` / `lookUpEntityByDBID`);空结果诚实交回常规链,不摆死胡同;关闭后两面都停用 |

`kbengine.python.enableMroJump` 改动即时生效(不重载窗口);关闭后层2 只在跳转轨迹里记 skip、不做全仓 `.py` 扫描,`.py` 变更也不再投喂索引。方法使用处优先寻找 Python 实现，`.def` 方法声明会暂存为回退目标；属性访问和方法声明处保持 `.def` 导航。索引区分模块与 base/cell 同名类，并使用未保存的编辑器内容。逐层轨迹与排障口径见「日志」文档的 `[kode-jump]` 决策路径一节。引擎源码配置同时服务 `kbengine.python.apiMetadata`;元数据在激活期派生,不把本机路径写进代码。

### 索引输入纪律

`kbengine.index.syntaxGate` 与 INDEX-DISCIPLINE-001 输入纪律:重索引只认落盘状态——保存(`onDidSave`)与外部写盘(watcher)在 300ms 合并窗口内同文件并成一次重索引(编辑中的文件尾随顺延到下一窗,总上限 5 秒;同批 flush 的文件里最近触碰的最后重索引);纯编辑事件从不触发重索引,只登记文档身份,查询面(补全/悬停)靠按需的版本键解析看到未保存缓冲。重索引前文件先过 `kbengine.index.syntaxGate` 预检:编辑中途保存的烂文件(括号/引号断裂、缩进错乱)不入索引,索引保留上一次健康符号(导航不断链),语法错照常由诊断链报告;保存修复后的文件自动恢复全量索引。状态栏 tooltip 实时显示纪律计数(待合并数与语法门拦截数)。

### 路径与工作区发现

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.configData` | object | `enabled: true`,3 个默认配置目录 glob、`*Config`/`*Data` 类名、`reload*`/`hotUpdate*` 热更入口、空 `mutationExclude` | 配置数据保护:配置绑定意外写诊断(`kbengine.configDataMutation`)+ 直读 schema 悬停;详见下方[配置数据保护](#配置数据保护kbengineconfigdata) |
| `kbengine.configData.schemas` | object | `{}`(未声明) | 配置管理器对象(`config.getXXX()` / `config[key]`)的声明式类型:管理器对象表达式 → 表键集合;生成存根读该声明而非推断;详见下方[配置数据保护](#配置数据保护kbengineconfigdata) |
| `kbengine.assetsRoot` | string | `""` | 资产根目录(其下含 `res/`、`scripts/`),留空自动发现。Python/def 索引只扫 `{assetsRoot}/scripts`——详见下方 assetsRoot 细节 |
| `kbengine.managedDir` | string | `".kbengine"` | 托管目录名(生成/派生产物落盘目录,相对工作区根);含非法路径字符时按 `.kbengine` 兜底 |
| `kbengine.engineRoot` | string | `""` | KBEngine 引擎安装根(kbe 目录本身:res/bin/src/tools 的直接父目录,与引擎 KBE_ROOT「装载 res 的根」同语义;身份判定看结构锚 `<安装根>/res/server/kbengine_defaults.xml`,不看目录名)。用途:引擎树识别、引擎版本标记探测、引擎树从工作区扫描剔除、SDK 桩装配。显式值经结构锚校验通过才认(防误配整树误剔);留空走自动补录/探测链(当前目录/上一层目录唯一结构命中才认,歧义不猜)——详见下方 engineRoot 细节 |
| `kbengine.gitHistory.enabled` | boolean | `true` | 文件 Git 历史功能开关(IDE-GIT-001):开启时出现「查看文件历史 / 查看选中范围历史」入口(资源管理器/编辑器右键+命令面板),仅在用户点开入口时按需查询 Git(激活/打开文件/光标/选区变化绝不运行 Git,不预取不轮询);关闭后入口隐藏,直接调用命令也不运行任何 Git |

其余路径项都是「可选覆盖」:配置了就照配置,没配就按发现链找,详见下文「路径类配置的自动发现」。同日(2026-11-23)另有 4 项删除(读取面保留为隐藏覆盖,既有 `settings.json` 值继续生效):`kbengine.binPath`(二进制布局是引擎钉死的——`start_server.sh` 硬编码 `kbe/bin/server`,扩展经引擎根与自动发现推导)、`kbengine.engineVersion`(版本标记自动探测+项目向导预设,显式值仍生效)、`kbengine.loggerPort`(引擎 logger 的日志监听端口启动时才分配——引擎侧无 20022)、`kbengine.console.discoveryHost`(默认即 localhost-only;隐藏值保留作跨机逃生口)。引擎根默认探测(2026-11-23):自动补录/探测链(`kbengine.engineRoot`、profile `engineRoot`)只找两处——当前目录下有 `kbe` 引擎树,或上一层目录下有;都没查到就如实保持缺失,由 engine-missing 提示你配置 `kbengine.engineRoot`(不做多级向上递归,也不按目录名猜兄弟)。2026-11-24 语义改版:`engineRoot` 的语义是**引擎安装根**(kbe 目录本身,`res/bin/src/tools` 的直接父目录,与引擎 `KBE_ROOT`「装载 res 的根」同语义);身份判定看结构锚 `<安装根>/res/server/kbengine_defaults.xml`,**不看目录名**——把 `kbe` 改名(如 `engine-2.5.10`)照样认;两处探测按同一结构锚在一层孩子里找(唯一命中才写,多处命中视为歧义不猜);旧语义记录的仓库根由自动补录一次性下移迁移(唯一结构孩子才迁,歧义/缺失不动)。`kbengine.entityDefsPath`/`kbengine.entitiesXmlPath` 已删(2026-11-23):引擎对这两处布局是钉死的(`entitydef.cpp:159/176-181` 只认 `{assets}/scripts` 之下的 `entities.xml`、`entity_defs/`、`types.xml`),目录固定就不设独立配置项——两处均由 `kbengine.assetsRoot` 计算。逐项细节:

#### def 侧固定布局(无配置项,由 `kbengine.assetsRoot` 计算)

- 实体定义目录:`{assetsRoot}/scripts/entity_defs`;`entities.xml`:`{assetsRoot}/scripts/entities.xml`;`types.xml`:`{assetsRoot}/scripts/entity_defs/types.xml`(2026-11-23:原 `kbengine.entityDefsPath`/`kbengine.entitiesXmlPath` 配置项删除——引擎只从这些固定位置装载,按目录单设配置项没有引擎支持的语义)
- 用途:实体浏览器列表、`entities.xml` 跳转、生成器 `.def` 输出、依赖图读取与实体注册
- `kbengine.assetsRoot` 未配置时资产根回落工作区根(demo 布局);扩展内的约定候选与深扫描兜底仍作解析辅助,发现报告对缺失布局照常报问题、补救指向 `kbengine.assetsRoot`
- 误配:`kbengine.assetsRoot` 指错则实体浏览器为空

#### `kbengine.assetsRoot`

- 类型:string;默认 `""`(留空 = 自动发现)。批131(2026-10-15)自 `kbengine.configPath` 更名:与引擎领域术语对齐(引擎资产树就叫 assets,约定扫描也是 `*_assets`,见 `kbemain.h:133-137` 的 `../../../assets/res/server/`);同时废默认值 `${workspaceFolder}/server`——旧默认形同把未配置伪装成显式配置,空串才让代码里的「未设 → 自动发现」路径真实生效
- 这是资产根(assets root,引擎资产树根,如 `flyff_assets`),三处生效:
  1. 组件进程的工作目录(cwd)——引擎按相对路径找资产时以这里为基准;
  2. 进程环境 `KBE_RES_PATH` 的项目侧条目:完整顺序为 `KBE_ROOT/kbe/res`、资产根、`资产根/res`、`资产根/scripts`;
  3. 元件 `kbengine.xml` 的首选定位处:`资产根/kbengine.xml`。
- 批128 起自动发现:原值未过引擎装载探针(其下无 `res/server/kbengine.xml`)时,按 约定链 → 多候选记忆选择 → 深扫描唯一命中 兜底;发现出的根同样供 telnet 探测与最终配置视图取元件 `kbengine.xml`。约定链批129 起含工作区一级 `*_assets` 目录(如 `flyff_assets`)——目录名只是准入,命中仍以探针验收
- 探针只验用户副本 `kbengine.xml`,不要求 `kbengine_defaults.xml` 在场:引擎对两份配置各在各的树里装载(kbemain.h:71-74 先载 defaults 再载用户副本覆盖;引擎注释 kbemain.h:133-137 示例即 defaults 在引擎 res 树、用户副本在资产树),资产根的锚点就是用户副本——引擎 `getPyUserResPath()` 也以 `matchRes("server/kbengine.xml")` 定位资产树。扩展同口径:defaults 从 binPath/引擎源码根推导(`deriveEngineDefaultsXmlPath`),用户副本从资产根找,两树独立
- 启动前会校验:发现与显式都落空时空串、目录不存在、路径不是目录都会报错并中止启动;目录在而探针文件缺 → 输出通道留 `[WARN]` 不拦截(批127)
- **索引扫描根(2026-11-23 用户令)**:Python/def 索引**只扫 `{assetsRoot}/scripts`**——脚本源是最小的有用范围,资产树其余部分(`res/`、`entity_defs/`…)对类/实体索引无用。`{assetsRoot}/scripts` 不存在时,索引扫描根列表为**空**(什么都不扫),**绝不回退**到 assetsRoot 本体或 workspace 顶层——那会把引擎仓/依赖树/构建产物扫进索引(2398 文件全盘扫即由此来)。调用方按「配置不对」处理空根而非静默全扫。显式配置但解析不出的资产根(配置值指向不存在的路径)同样是空扫描根——显式配置是意图不是猜测,不拿 workspace 顶替。无资产根的 workspace 只有文件夹根下**确有 `scripts` 子目录**(引擎钉死的默认落点)才贡献扫描根(收窄到该 `scripts`),没有就不贡献。扫描根落在工作区之外时(资产根在别的目录),工作区本体一概不扫:全工作区 glob 只在扫描根为空时跑,外部根另行遍历补齐;收窄 glob 的结果同样过排除过滤,收窄只省 IO 不放宽匹配范围。引擎 res 树(`{KBE_ROOT}/kbe/res/`)永不入索引:里面只有引擎默认配置(`kbengine_defaults.xml`、错误/消息/邮件 defaults——没有 `entities.xml`、没有 `entity_defs/`),引擎解析实体定义只走 `{assets}/scripts`(`resmgr.cpp` `getPyUserScriptsPath()`;`entitydef.cpp:159/176-181`),扩展因此把引擎子树整体剔出扫描
- **收窄令覆盖所有 KBEngine 面(2026-11-23)**:configData 诊断、ruff 文件收集、eventApi F12 候选枚举三面复用同一扫描根——有 KBEngine 扫描根时收窄到 `scripts`,只在无 KBEngine 根的工作区(通用 Python 工程)维持原 workspace 全量行为;def md5 面此前已走扫描根。预热门探测(决定状态栏预热进度是否启动)同样把外部扫描根视作 KBEngine 信号——外部资产工作区的预热进度从此不再被恒关门挡住。预热管线新增「python 类索引」阶段:全扫 N/M 明细与发现链、事件索引阶段同形态镜像进状态栏 message。2026-11-24 收口:三面的「锚点根先行 + 收窄/裸 glob」装配统一收编进扫描根模块的共享发现入口,与索引面同 gate——误配(显式资产根解析不出/资产在而 `scripts` 缺)时三面同样零产出,不再各自跌回 workspace 裸 glob 全盘扫(把 `tools/`、依赖树扫进来掩盖配置错误)
- 误配:指到仓库根而不是资产目录 → 探针不通过,自动发现接管;发现也落空时引擎在 `res`/`scripts` 子目录下找不到脚本,组件起不来;元件 `kbengine.xml` 定位不到时 telnet 与最终配置退回纯默认

### 最终配置视图

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.showFinalConfigOnOpen` | boolean | `false` | 扩展激活且能定位 defaults 时,自动在后台打开最终配置(不抢焦点);定位失败静默跳过,不弹错。关闭后仍可用命令或侧栏 Config 视图的「最终配置」节点手动打开 |
| `kbengine.finalConfigView` | string enum | `gui` | 最终配置打开哪个面:`gui`=配置合并可视化面板(默认,2026-11-12 用户令),`text`=只读合成文档 `kbengine-final.xml`。作用于 `kbengine.config.showFinal`、侧栏 Config 视图「最终配置」节点与激活自动打开;`kbengine.config.showFinalText` 恒开文本面,面板工具栏「文本视图」按钮恒开图形面的文本对照 |
| `kbengine.autoRefreshFinalConfig` | boolean | `true` | defaults 或元件 `kbengine.xml` 保存、新增、删除后,自动重算已打开的合成文档。关闭后需重开文档或重跑命令 |
| `kbengine.finalConfigComments` | boolean | `true` | 合成的最终配置视图里为每个配置元素在元素内部加作用注释并按段内功能子分类排序(查不到含义的自定义项归入「自定义配置」标「未识别」);注释逐条取证自引擎默认配置与源码,语言跟随 VS Code 显示语言。关闭则按原顺序、无注释展示 |

### 目录着色

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.folderColors.enabled` | boolean | `true` | 工作区目录着色总开关(FOLDER-COLOR-001)。启用需双条件:本开关开启 + `workbench.colorTheme` 属 KBEngine 主题族——用其他主题时功能完全静默,与未安装无异;运行中切换主题即时生效。能力边界如实:VS Code 无原生 Explorer 文件夹底色 API,只装饰「文件」角标(单字母+主题色)与自有树视图,不承诺文件夹底色 |
| `kbengine.folderColors.rules` | array | 见下文 | 着色规则表(glob+语义+单条开关)。数组序即命中优先序:第一条命中即用,调序即覆盖;脏条目(glob 空串/语义未知)自动滤除。glob 支持 `**` 跨段、`*` 段内、`?` 单字符、`{a,b}` 备选;`{assetsRoot}` 占位符解析期展开为活动 profile 资产根(绝对路径)。未设置 = 内置六条默认规则;显式 `[]` = 零规则零装饰。面孔:资产 A 橙 · venv V 弱化灰 · 文档 D 蓝 · 配置 C 紫 · 日志 L 红 · scripts 下进程色(baseapp 蓝 B/cellapp 绿 C/client 黄 U/bots 紫 T,与进程面包屑同源判定链) |

内置默认规则(按序):`{assetsRoot}/**`→资产、`**/{venv,.venv}/**`→虚拟环境、`**/docs/**`→文档、`**/configs/**`→配置、`**/logs/**`→日志、`**/scripts/**`→进程色。默认口径下任意层的同名 `docs/` 目录都会命中——嫌宽可用自定义 rules 数组收窄或调序。

门开启期间,KBEngine 侧栏实体树四分组(Types/Entities/Interfaces/Components)同时换彩色 SVG 图标(`resources/icons/folder-colors/`);门关(或非 KBEngine 主题)回落默认主题图标。另见 [UI 区域页的目录着色节](./ui-areas.md#目录着色)。

### 服务器与日志

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.autoStart` | string[] | `["machine","logger","dbmgr"]` | 不带参数启动时拉起的组件。合法值取自组件注册表(`src/serverManager.ts`)——每个组件的取舍见设置的 `markdownEnumDescriptions`:`machine`、`logger`、`interfaces`、`dbmgr`、`baseappmgr`、`cellappmgr`、`loginapp`、`baseapp`、`cellapp`、`bots`。列表按组件声明序过滤后经依赖就绪图统一启动——machine 启动失败/未就绪时,依赖它的下游组件不再启动 |
| `kbengine.logAutoConnect` | boolean | `true` | 激活即尝试连接一次 logger;失败静默,走重连 |
| `kbengine.webviewConsoleLogs` | boolean | `true` | 采集日志面板页面 `console` 输出与未捕获异常,并入同一日志流 |
| `kbengine.webviewLocale` | `"auto" \| "zh" \| "en"` | `"auto"` | Webview 面板显示语言;`auto` 跟随 VS Code 显示语言(zh-cn/zh-tw → 中文,其余 → 英文);`zh`/`en` 显式强制覆盖。只改面板文案,编辑器内诊断与悬停不受影响 |
| `kbengine.maxLogEntries` | number | `10000` | 日志 WebView 缓存上限(条)。超出后从最旧开始丢弃,重启窗口缓冲清零。日志量大调低省内存,想留更长历史调高 |

### Console 链（实时日志 tail 与组件状态面板）

guiconsole 协议链（machined UDP 发现 + 直连各组件 TCP）：日志 tail 向发现到的 logger 注册 `Logger::registerLogWatcher`（702），把 65501 长连推流渲染进「KBEngine Console 日志」输出通道；组件状态面板读 machine 发现广播（pid/cpu/mem/usedmem/state 负载快照随回包自带）。两个面共用同一个发现 hub，不建第二条轮询链。

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.consoleLogTail.enabled` | boolean | `true` | 实时日志 tail（702 → 65501 长连推流）总开关。配置缺失视为开，只有显式 `false` 才关（与热更/门控同类口径）。状态栏项显示连接中/已连/退避重连态；断线按指数退避自动重连（1s 起翻倍，封顶 30s）。工作区信任闸(RUST-422):tail 长连经 machined 发现到 logger,发现广播目标默认 127.0.0.1,未信任工作区里 tail 不建立连接(状态灯如实隐藏);信任工作区后下一轮发现即恢复连接。闸为执行时刻读,与 telnet 信任闸同口径 |
| `kbengine.consoleLogTail.components` | string[] | `[]` | tail 组件过滤：只保留数组内组件类型名的日志行（引擎 `COMPONENT_NAME`：`cellapp`、`baseapp`、`logger` 等），空数组 = 不过滤。改数组后下一次 tail 重连（开关一次）即生效 |
| `kbengine.componentStatusPanel.refreshSeconds` | number | `5` | 共享 hub 的 machined 发现轮询间隔（秒）——同时供面板行与 tail 的 logger 地址 |
| `kbengine.componentStatusPanel.cpuThresholdPercent` | number | `90` | 组件广播 `cpu` 超过该百分比时面板红色标记；进程消失与 state 非运行态（关停值 2/3/4）同样红色（0=INIT/1=RUN 是常态——真机 machine/bots 恒报 INIT） |
| `kbengine.componentStatusPanel.memThresholdMb` | number | `1024` | 内存红色阈值（MB）；线上 `usedmem` 字段实为字节，按字节换算后比较（真机实测口径） |

### 远程调试

> **Python 3.7.3 版本约束：**引擎包锁定 `debugpy==1.7.0`，VS Code 调试器锁定 `ms-python.debugpy@2024.0.0`，Python 扩展复现基线为 `2024.0.1`。现有自动安装/同步路径仍假定新版 Python，不能用于该目标；请按[固定版本安装说明](python-debugger-compatibility.md)手工准备。

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.debug.remoteTargets` | array | `[]` | 远程调试目标列表,`Attach to Remote Component` 的目标选择源;`Update launch.json` 把它们以 debugpy `connect` 形式追加进 `launch.json` |
| `kbengine.jsoncAssociation` | boolean | `true` | 自动把 debug.json 的 glob 键写成 `jsonc` 写进工作区 `.vscode/settings.json` 的 `files.associations`(WorkspaceFolder 级)——debug.json 是 JSONC(带注释),按 json 处理注释会划红线。只动自己那一个键:已有值(用户手填 json/json5/任何值)永不覆盖;关闭时激活只说明不动手。`kbengine.jsoncAssociation.off` 命令把开关翻成 false 并只回收本扩展写入的键(你后来改过值的键原样保留) |
| `kbengine.debug.autoDebugpy` | boolean | `false` | 组件启动成功后,kode 经该组件 telnet 的 `:python` 层注入 `debugpy.listen`(自建短命客户端;逐组件端口 baseapp 5678/cellapp 5679/loginapp 5680/dbmgr 5681/logger 5682,只绑 127.0.0.1,避开 31000-51000 telnet 段)。命名实例(同组件多开)从该组件 8 槽窗口各取独立口(baseapp 5700/cellapp 5708/loginapp 5716/dbmgr 5724/logger 5732,首闲分配;同组件命名实例超过 8 个,多出的记 warning 跳过)。单组件失败只记日志,绝不阻塞启动。注入前先对所选解释器(`kbengine.python.interpreterPath`→工作区 venv→PATH 链)做 debugpy 预检:缺解释器/缺包/版本过老提前给可操作状态(解释器路径+安装命令),不等注入阶段才报未知失败;资产树已同步过包则照常注入(引擎导入的是资产树包,不依赖本机解释器)。要求组件已开 telnet;端口表外组件(machine/interfaces/bots)跳过。开启后 `Update launch.json` 会为每组件生成一条 debugpy `connect` 附加配置(localRoot=工作区根),并为每个运行中的命名实例追加一条 `component#实例` 条目指向其独立口。首次使用先跑 `kbengine.python.debugpySync` 把系统 debugpy 复制进 `<assets>/scripts/common/debugpy`(引擎模块搜索路径第一位,python_app.cpp:167)。局限如实写明:注入走 telnet,entitydef 装载与早期 config 阶段已过——早期断点由下方独立的启动等待模式覆盖。工作区信任闸(RUST-422):注入目标是该组件 telnet 端点(工作区配置声明),未信任工作区里跳过注入(不发探测包不发 `debugpy.listen` 命令,调试状态板如实呈现该组件「未注入」);信任工作区并重启组件即恢复注入 |
| `kbengine.debug.pythonTarget` | string | `""` | 引擎目标 Python 三段版本(如 `3.7.3`),debugpy 安装/同步/预检兼容策略的唯一依据(3.7 严格锁 `1.7.0`——debugpy 1.8.0 起要求 Python ≥3.8;3.8 → `1.8.1` 线;3.9 → `1.8.13` 线;3.10+ 下限 `1.8.0`;无已核实支持线的版本绝不盲装)。留空 = 从活动项目的引擎二进制自动判定(`kbe/bin/server` 版本串跨二进制投票);仍判不出 = 诚实未知:自动安装/同步拒绝盲动,预检只报装没装 |
| `kbengine.debug.debugpyInject` | boolean | `true` | 一键注入命令 `kbengine.debug.debugpyInject` 的总闸（KODE-DBG-001）：选中运行中组件后，经其 telnet 的 `:python` 层发送 `debugpy.listen`（逐组件端口表，表外回落 5678，只绑 `127.0.0.1`），监听就绪即走端口模式附加（探端口→connect；监听起不来如实报错，不硬附加）。复用资产树 debugpy 包同步与短命 telnet 客户端，不起第二条注入通路。关闭后命令只提示不动作。启动最早期断点不在此覆盖——用 `kbengine.debug.waitAtStartup` |
| `kbengine.debug.waitAtStartup` | boolean | `false` | 显式 opt-in 的启动等待模式(on/off 命令在入口脚本 `scripts/kbengine.py` 插入/移除带标记的引导块,移除逐字节还原)。引导块读 `KODE_DEBUGPY_WAIT_PORT`(启动器为表内组件的默认实例按分配表口下发)并在最早的 Python 处执行 `debugpy.listen` + `wait_for_client()`,组件停在早期断点之前,直到 VS Code 附加对应的 debugpy attach 配置。无环境变量、没有 debugpy 包或任何异常都静默放行,绝不阻塞启动。边界:命名实例仍走 telnet 注入路径(逐实例口来自启动联动窗口,等待模式暂不覆盖);开启期间默认实例的 telnet 注入跳过并记一条日志 |
| `kbengine.debug.sessionEndBehavior` | string | `"detach"` | 调试会话结束时对目标进程的行为。`detach`(默认):断开调试器,进程照跑——其他实例与未关联进程一律不动。`stop-process`:只停止该会话附加的那个目标(按组件+实例精确定位,同组件的其他实例不受牵连);仅对扩展生成的 attach 配置(条目名带目标身份)生效,用户自建调试会话不受影响 |
| `kbengine.debug.attachTimeoutMs` | number | `15000` | 附加调试命令(Attach to Component / Attach to Remote Component)的截止毫秒数。附加期间显示可取消的进度通知:无人监听的端口到点即停掉卡住的调试会话并如实提示——入口不会永久等待,本次不再重试;在通知上取消走同一停止路径。`0` 或负值不限时(等到底,手动取消仍可用) |

每个条目:

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `name` | string | 是 | 目标显示名(选择器里的标识) |
| `host` | string | 是 | 远端 IP 或主机名 |
| `port` | number | 否 | debugpy 监听端口,缺省 `5678` |
| `localRoot` | string | 否 | 本机源码根,写进 `pathMappings`;须与 `remoteRoot` 成对提供,半配不收录 |
| `remoteRoot` | string | 否 | 远端源码根,写进 `pathMappings`;须与 `localRoot` 成对提供,半配不收录 |

- 前提:远端组件先经 telnet 发开启调试命令,并起好 debugpy 监听;扩展以 `connect: {host, port}` 附加。条目带成对 `localRoot`/`remoteRoot` 时,附加配置与 launch.json 远程条目写该 `pathMappings`;半配或未配保持省略
- 误配:`host` 填错 → 附加失败走错误通道;`port` 不对 → 连不上 debugpy;`name`/`host` 为空的条目不收录

### Python 集成

**解释器解析链（PY-ENV）** —— profile 解释器按此链解析：`kbengine.python.interpreterPath` 设置（文件存在才采用，支持 `${workspaceFolder}`）→ 工作区虚拟环境扫描 → PATH 上的 `python3`/`python` → 如实记缺失状态（绝不伪造路径）。工作区扫描（PY-ENV 二期）以工作区根为起点按深度封顶（3）走查，跳过 `node_modules`/`target`/`.git` 等依赖/构建目录，且只认真实证据——`pyvenv.cfg`（venv）或 `conda-meta/`（conda）加盘上已验证的解释器二进制（`bin/python`，Windows 走 `Scripts/python.exe`）；损坏目录绝不认领。`kbengine.python.venvDirectories` 名单作为同深度优先提示，不是门。

**解释器状态栏与一键创建 venv** —— 状态栏项显示当前解释器及其来源徽标（`auto` 发现 / `configured` 设置 / `PATH`），点击（`kbengine.python.selectInterpreter`）进 QuickPick，选中即写入 `kbengine.python.interpreterPath`（workspace 级）并即刻生效；列表尾「创建新 venv…」（`kbengine.python.createVenv`）在进度通知里跑 `python -m venv`（基础解释器只走 PATH 链——缺失时在任何 spawn 之前如实拒绝），并自动选用验真的新环境。命令面见 commands 指南的 `kbengine.python.selectInterpreter` / `kbengine.python.createVenv` 小节。

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.python.interpreterPath` | string | 空 | 项目 profile 连来源一并记录的 Python 解释器路径:本设置存在才采用(支持 `${workspaceFolder}`);否则工作区扫描已验证环境(`pyvenv.cfg`/`conda-meta` 证据 + 解释器二进制,深度封顶、依赖/构建目录剪枝);否则定位 PATH 里的 python3/python;都找不到时 profile 如实记缺失状态,不伪造路径 |
| `kbengine.python.venvDirectories` | string[] | `[".venv", "venv", ".kbenv"]` | 虚拟环境目录名清单(单段目录名,不含路径分隔符):快速执行动作启用 venv 且未写 `venv.path` 时,按此清单在动作目录与配置根逐名探测(动作目录优先);解释器链在 `interpreterPath` 为空时把该清单作为工作区环境扫描的同深度优先提示。非数组或全无效回落默认 |
| `kbengine.python.extraPathsSync` | boolean | `true` | 自动把工作区发现的 KBEngine scripts 根写入 `python.analysis.extraPaths`(WorkspaceFolder 级)。生成的 `python.analysis.extraPaths` 条目一律写成 `${workspaceFolder}/...` 变量形态;工作区前缀可替换的存量绝对路径在下次同步时自动迁移,不可替换的绝对路径由 `kbengine.configContract.extraPathsAbsolute` 报出。只管理本扩展写入的那一段(除该工作区前缀迁移外用户手填路径原样保留;无变化不写)。关掉后 `kbengine.python.syncExtraPaths` 命令只说明不写 |
| `kbengine.ruff.ensureConfig` | boolean | `true` | 首次执行 ruff lint/format（或生成器多行化）时检测工作区根的 ruff 配置（pyproject.toml 的 `[tool.ruff]` / ruff.toml）：缺失时询问一次，同意即生成最小 `[tool.ruff]` 段（`line-length = 88`，附常用值注释）；已有 `[tool.ruff]` 绝不动，无法证明 TOML 安全的追加如实跳过。拒绝后本会话不再询问 |
| `kbengine.python.stubCopy` | boolean | `true` | 识别到 KBEngine 项目后，自动复制缺失的内置引擎桩。设为 `false` 可关闭自动复制，手动导出和重置命令仍可用。 |
| `kbengine.python.stubExport` | boolean | `true` | 把插件内置 KBEngine 桩包(仓库顶层 `typings/` 模板,派生自 cuihairu/kbengine fork typings;copy-if-absent,项目副本永不覆盖)复制到存根目录供 Pylance 解析 `import KBEngine`,并把 types.xml 自定义类型导出为 `kbe_types.py` 类型桩(`FIXED_DICT`→`TypedDict`、别名→类型名)。激活期静默自动一次,`kbengine.python.exportStubs`/`kbengine.python.exportTypeStubs` 手动入口,`kbengine.python.resetStubs` 是唯一覆盖通道 关闭即停导出停接线：下次同步（激活期静默链或手动命令）把存根目录撤出 `python.analysis.extraPaths` 管理段，并不再写 `python.analysis.stubPath` 与 `reportMissingModuleSource` 压制；已在盘的桩文件保留（本开关管导出不管删除），已写入的值保留（无托管记忆键、无法与用户自设值区分，详见 docs/review/2026-11-17-rust-168-typings-toggle-audit.md） |
| `kbengine.python.stubDir` | string | 空 | `.pyi` 存根目录,三级解析:设置 > 环境变量 `KBENGINE_STUB_DIR` > 默认约定 `.kbengine/stubs`。支持 `${workspaceFolder}`/`${env:NAME}` 等 VS Code 变量;相对路径按工作区根拼接,绝对路径原样使用 |
| `kbengine.python.entityStubMethods` | boolean | `true` | `entity_types.pyi` 实体存根包含 def 方法面(Base/Cell/ClientMethods,默认开);关掉回落只含属性面 |

**Pylance 版本、诊断范围与引擎内置模块** —— 用户在 KBEngine 开发环境中实测的最佳 Pylance 版本是 **2023.8.50**，离线安装包为 `ms-python.vscode-pylance-2023.8.50.vsix`。这是用户实测推荐；既有验收报告中的 Pylance 2026.4.1 仍作为当时的历史测试记录保留，不被篡改成新版本。详见[版本兼容说明](python-debugger-compatibility.md)。已识别的 KBEngine 工作区文件夹存在可用 Python 根时，现有 extraPaths 同步链还会在 WorkspaceFolder 级写入 `python.analysis.diagnosticMode: "openFilesOnly"`。Pylance 的包默认值不算用户选择；用户级、工作区级、工作区文件夹级及 `[python]` 语言级的明确设置均保留，包括用户主动选择的 `"workspace"` 与显式 `null`。设置已存在时重复同步零写入；普通 Python 工作区、没有可用 Python 根的文件夹不会被改写。此设置只把诊断工作范围收敛到打开的文件，不替代 `extraPaths`、`stubPath` 或导入解析配置。

桩导出还包含根级 `Math.pyi`，对应 KBEngine 在引擎内注册的 `Math` 模块，并复用 `KBEngine` 的同一套 `Vector2`、`Vector3`、`Vector4` 类型。普通项目与进程项目都可解析 `import Math`、`from Math import Vector3`，同时不接管标准库小写 `math` 模块。已有用户文件仍遵守 copy-if-absent；Kode 的内置补全、悬停与转到定义也支持该模块。

**生成的 Pyright Python 版本** —— 进程配置链创建或维护由本扩展生成的 `pyrightconfig.json` 时，会写入三段式 `pythonVersion`。版本解析限定于当前工作区文件夹：优先从当前引擎 `<引擎根>/bin/server`（通常是 `kbe/bin/server`）的服务二进制识别实际版本；无法取得可信版本时，读取有效的 `kbengine.debug.pythonTarget` 项目设置；仍无法确定时回退到 **`3.7.3`**。不会用开发机选中的 Python 解释器冒充引擎版本。缺失键会补齐，用户编辑过的 `pythonVersion`（包括 `null`）会保留；与上次本扩展生成基线相同的值可跟随引擎版本变化。用户自有的既有配置在自动同步时仍不读不写，确认后的手动接管也遵守同样的保护规则；值已一致的紧凑 JSONC 不会被重新排版或写入。debugpy 兼容检查仍保持独立的「显式设置优先、无法确定则未知」策略。本次修改不会给普通非进程 Python 工作区新增 `pyrightconfig.json`。

### 无标注函数 stub 推断(2026-11-03,pyrefly)

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.infer.enabled` | boolean | `true` | 识别到 KBEngine 项目且本机有 Pyrefly 时默认启用。生成的项目 `.pyi` 放在 `.kbengine/stubs/generated/`，Kode 按源码路径读取并补充悬停和行内提示。 |
| `kbengine.infer.pyreflyPath` | string | 空 | pyrefly 可执行文件绝对路径(留空则按 PATH 再 `~/.local/bin` pipx 默认位发现;找不到时 `kbengine.infer.run` 如实提示,功能降级不报错) |
| `kbengine.infer.pythonVersion` | string | `3.7` | pyrefly stubgen `--python-version` 目标(KBEngine 内嵌解释器版本;官方最小支持 3.5) |
| `kbengine.infer.sourceWrite` | string | `managed` | 旧版兼容设置。当前流程只读源码，仅在托管目录写入 .pyi。 |
| `kbengine.infer.exclusionsSync` | boolean | `true` | 自动把 `.kbengine` 从 `search.exclude` / `files.watcherExclude` 排除;git 仓根 `.gitignore` 已存在时走**建议**:弹询问、用户点击「加入」才追加——绝不擅自编辑、绝不创建(SVN/无 VCS 不写任何 git 专属物)。写一次记忆:接受**或拒答**都每 仓根×托管目录名 记一次「已定局」——之后再缺失=用户已表态(如想提交 `.kbengine`),不再重复弹、永不补写;`kbengine.managedDir.syncExclusions` 命令是显式绕过入口,`KBE-CFG-004` 诊断继续提示未忽略 `debug.json` 含密码的误提交风险 |

pyrefly 二进制本体要求 python >= 3.8(PyPI 元数据 `requires-python >= 3.8`)。`Python37\Scripts`(或更老)目录里的 `pyrefly.exe` 不可能是那个解释器的 pip 装的——pip 不会把它放在那里,其退出码不可作为产出证据。发现的二进制位于更老的安装目录下时,`kbengine.infer.run` 会在通道里打告警。

最初触发该告警的「六批全 exit 0、零 `.pyi`」后来根因归到上游,不是坏二进制:**pyrefly 1.5.1 的 Windows stubgen 会建好输出目录、每批退出码 0、却不写任何 `.pyi`**——假绿,**1.5.2** 已修复(真机验证:Windows 工作区、assets 路径带空格、`--python-version 3.7`)。因 `--version` 探针在 1.5.1 上是通的,版本闸改为平台条件式:**Windows 上要求 pyrefly >= 1.5.2**(`minPyreflyVersion()`),其余平台地板仍是 1.2.0。`--python-version 3.7` 作为桩**目标**仍然有效:pyrefly 1.4.0 接受该值并产出真实的 3.7 形态桩(真实语料实测——数量与默认目标一致,少数文件语法/质量有形变,无一退化为空)。自查产出:PowerShell `(Get-ChildItem .kbengine\stubs\generated -Recurse -Filter *.pyi | Measure-Object).Count`——「跑完全 0 退出码」但计数为 0,问题在二进制不在管线。

生成桩目录形态:`.kbengine/stubs/generated/` 按各 scripts 根的**工作区相对路径**镜像,多根工作区里两个根都可能有 `scripts/base/Avatar.py`,镜像形态就是防同名互写的措施,该形态由测试钉死。消费面是 kode 自己的**只读**内部读取:KBEngine 解析链全部未命中时的 hover 回退、渲染桩携带 `: <type>`/`-> <type>` 的 inlay 提示、以及 stub lens。**Pylance 刻意不消费这棵树**——T-04 遮蔽禁令把它挡在 `python.analysis.extraPaths` 与一切导入解析之外(plan+静态审计测试钉死),桩永远不可能遮蔽语言服务真正读的源码。

### 实体脚本增强(2026-10-21)

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.entity.builtinProperties` | boolean | `true` | 实体脚本 `self.<内建属性>` 的悬停标注与 `self.` 补全(按 base/cell/client 分面),以及 def 声明属性类型 / 数组元素类型 hover(TYP-ARRAY);关掉整体让位,回落普通符号链 |
| `kbengine.entity.receiverSections` | boolean | `true` | `self.cell.`/`self.base.`/`self.client.` 调用按接收者段过滤 def 候选(悬停/F12/RPC 镜链,默认开);关掉回归不感知段的旧解析,def 形参/类型闸门不受影响 |
| `kbengine.entity.methodStubBody` | string | `pass` | def 侧一键生成实现骨架的体:`pass`(空体)或 `raise`(`raise NotImplementedError`);形参自 def `<Arg>` 类型映射——内建发注解(`int`/`float`/`str`/`bool`/`bytes`),其余裸形参名 |
| `kbengine.python.builtinTypeInlayHints` | boolean | `true` | 实体脚本 `self.<内建属性>` 访问处行内 `: <类型>` 提示(与悬停同一命中底座,默认开);受总闸 `kbengine.entity.builtinProperties` 与本键双控,任一关闭都不渲染内建属性 inlay |
| `kbengine.python.proxyInternalAttrHints` | boolean | `true` | 实体脚本 `self.__ACCOUNT_NAME__` / `self.__ACCOUNT_PASSWORD__` 访问处渲染「内部属性 · Proxy」淡色小字(名字表 entitydef/common.h:142-143,baseapp 在 baseapp.cpp:4241-4246 注入);项目桩副本 `KBEngine/Proxy.pyi` 在盘时提示带导航(Ctrl+点击直达声明行);声明行现场扫描项目副本(副本可魔改,钉死行号必漂) |
| `kbengine.types.aliasDiscovery` | boolean | `true` | 从 `scripts/entity_defs/alias.xml` 发现自定义类型并入类型表(默认开);关掉回落只认 `types.xml` |
| `kbengine.types.inlineFixedDict` | boolean | `true` | def 属性内联 `FIXED_DICT` 直写(`<Type>FIXED_DICT<Properties>`)注册为合成类型进统一注册表(展平名 `<实体>_<属性>`):`self.<属性>` 的 hover/inlay 注解、成员钻取、字典键面诊断与 `kbe_types.pyi`/`kbe_runtime.py` 发射全部打通;关闭回落旧口径(注解如实落 `Any`,桩面无合成类) |

`kbengine.python.stubDir` 留空(默认)时目录是 kode 自管的 `.kbengine/stubs`:内容一致零写、陈旧(索引更新后)自动重写、手改不保留,建议在 `.gitignore` 里忽略。**配了目录则目录归用户所有**:kode 只扫描不覆盖——目录里已有任何 `.pyi` 一律当用户资产不碰,没有 `.pyi` 才生成一份;目录读不到(不存在/无权限)如实提示,不盲写。**「重置 KBEngine Python Stubs」命令只在本工作区内的存根目录删除并重建**:指向工作区外的目录不会被重置(不删也不写,仅提示),外部目录继续用「导出 KBEngine 桩包」补齐(copy-if-absent,从不覆盖)。

边界:extraPaths 的管理段只认默认约定目录 `.kbengine/stubs`(导出开且 `KBEngine.pyi` 或 `kbe_types.py` 在盘时并入,两份生成物同居一个目录);用户配置的 `kbengine.python.stubDir` 目录不并入管理段,需要时自行加入 `python.analysis.extraPaths`。

kode 按进程导出独立桩包：`.kbengine/stubs/base`、`cell`、`bots`、`client`、`dbmgr`、`interfaces`、`logger`、`loginapp`。脚本目录 `scripts/base`、`scripts/cell` 分别对应引擎组件 `baseapp`、`cellapp`，选择同名的 `base`、`cell` 桩根。`pyrightconfig.json` 的 executionEnvironments 为每个脚本目录优先配置对应进程的 extraPaths。各进程还有独立的 `entity_types.pyi`，按属性 Flags、方法所属侧过滤，并分别声明远程句柄；不会在业务脚本旁生成遮蔽实现的同名桩。

解析优先级按真机实测（RUST-170，Pylance 2026.4.1 / Pyright 1.1.414）：stubPath → extraPaths → 同目录 .pyi——importer 自身目录不是绝对 import 的搜索根，同名 .pyi 只在无其他来源时兜底命中（证据见 docs/review/2026-11-17-rust-170-stub-priority-realenv.md）。为防止旧混合 KBEngine 桩抢先命中，kode 管理的 `python.analysis.stubPath` 改为 `${workspaceFolder}/.kbengine/stubs/_shared`，项目配置使用等价相对路径；路径随 `kbengine.managedDir`、自定义 `kbengine.python.stubDir` 或 `KBENGINE_STUB_DIR` 解析。用户路径、JSONC 注释和其他配置保留。已有 TOML Pyright 配置、extends、冲突的用户执行环境或自设全局 stubPath 需要显式接入，kode 保留配置并报告冲突。同步还会键级合并 `python.analysis.diagnosticSeverityOverrides` 中的 `reportMissingModuleSource: none`，消除 C++ 内嵌模块没有 .py 源码的提示。导出与同步总开关继续生效。本车道在激活期跑一次，每次桩导出/重置/类型桩导出命令后也链一次；`kbengine.managedDir` 或 `kbengine.python.stubDir` 变更即按新位置重导存根并静默重同步整套接线（settings 键与 `pyrightconfig.json`）。

已有桩文件仍遵守 copy-if-absent，新进程目录与旧副本并存；旧根桩不会覆盖进程分析。需要替换修改过的进程模板时，使用显式重置命令并核对确认提示。未归属具体进程的公共脚本只获得公共向量/容器类型，不再获得服务器与 bots API 的混合超集。详见[进程类型设计](../../design/python-process-typings.md)。

### 代码生成器

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.generator.defOutputPath` | string | `scripts/entity_defs` | 生成的 `.def` 写到哪;默认值即发现出的 def 根,配置只作覆盖 |
| `kbengine.generator.pythonOutputPath` | string | `scripts` | 生成的 Python 写到哪;默认值时从发现出的 def 根父目录推导(如 `assets/scripts`),配置只作覆盖 |
| `kbengine.generator.generatePython` | boolean | `true` | 向导/模板创建实体时是否同时生成 Python 文件 |
| `kbengine.generator.registerInEntitiesXml` | boolean | `true` | 生成后自动写入 `entities.xml`(固定 `{assetsRoot}/scripts/entities.xml`) |

#### `kbengine.clientSdk.outputDir`

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.clientSdk.outputDir` | string | `scripts/client_entities` | 客户端实体 SDK 生成器(`kbengine.clientSdk.generate`)的输出目录,TypeScript / C# / Python 骨架与伴随文件都写到这里;相对工作区根 |

语言清单与覆盖策略在命令内的 quick pick 里选择,默认不覆盖已存在的文件;详见 [客户端实体 SDK 生成](./client-sdk.md)。

### telnet 探测

telnet 的展示面(独立树视图、状态灯、面板)只在配置显式开 telnet 时出现,取值链见「telnet 端口/密码怎么读」。

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.telnet.host` | string | `127.0.0.1` | 探测目标主机。远端机器填其 IP |
| `kbengine.telnet.port` | number | `0` | 显式端口。>0 时锁定单一目标(不再逐组件探测);0 = 未显式指定,按元件 `kbengine.xml` 段与 defaults 回落 |
| `kbengine.telnet.password` | string | 空 | 自动握手登录用,只写 socket 不写日志。留空则不自动登录,状态灯停「端口开·未配密码」 |
| `kbengine.telnet.enableCommands` | string[] | `[]` | telnet 面板可发送的命令白名单(精确匹配或「命令 + 空格 + 参数」前缀匹配)。内置只读快捷命令(实体数量/实体清单/全局数据键/`:help`)默认放行;`:quit` 会关闭服务端进程,配进白名单也恒被拒绝 |
| `kbengine.telnet.configXmlPath` | string | 空 | 显式指定元件 `kbengine.xml`(支持 `${workspaceFolder}`),优先于自动探测;设置显式端口 >0 时端口以设置为准 |
| `kbengine.telnet.probeIntervalSeconds` | number | `5` | 探测轮询间隔(秒),低于 1 按 1 秒执行 |

工作区信任闸(RUST-422):目标主机来自工作区配置,未信任工作区里 telnet 探测不连任何配置声明的主机、不建持久会话(状态灯如实关闭;信任工作区后下一轮探测恢复)。闸为执行时刻读,与 HTTP 快捷请求信任闸同口径。

### 内存监控

内存监控面板(`kbengine.memoryMonitor.show`,右栏 webview)与服务器监控共用同一条数据面(MEMMON-002):machine UDP 广播本就持续采样各组件(CPU / RSS(`usedmem`)/ 实体数(`extradata`)),watcher TCP 查询补充组件明细——不再建 telnet 会话,无需密码/端口配置,也没有自造采样器。面板展示数字卡(当前 RSS / 窗口峰值 / 实体总数 / 采样频率,各带环比 delta)、60 秒 canvas 折线图(青色 RSS 主线 + 紫色虚线实体数右轴 + 灰色虚线窗口峰值线)与 cellapp watcher 的对象池计数 chip(`objectPools/Witness` + `objectPools/EntityRef`;watcher 无返回时 chip 如实隐藏,绝不编造)。顶栏按钮切换绘制的实例,每个配置的组件类型按发现的实例展开(绿点=有采样且 watcher 已响应,黄点=仅 machine 可见,红点=扫描无此实例);所有配置实例并行累积,切换不清曲线;暂停停采样保留曲线,清空清当前曲线。machine discovery 未发现组件时面板如实提示(machine :20086 不可达)。可靠性批(MEMMON-RELIA-001)新增:60s/5m/15m/1h 时间范围选择(在 `windowSeconds` 采样环上按 1s/5s/30s 桶聚合),采样落盘 `.kbengine/memmon/memmon.db`(Node >= 22 用 SQLite,旧宿主回退 jsonl——重开面板回填真实历史,断流段画库里数据,保留期走 `retentionDays`),心跳行(最后采样时间+连续失败拍数;连续 3 拍失败亮红色采样断流条,RSS 连续 180 拍零变化亮「数据冻结」标记),消失 10 秒内的实例按钮灰点保留(`stale` 态),以及内存泄漏告警(`leakAlertMbPer5Min` 每 5 分钟 MB 数,跨 5m/15m 双窗确认,横幅+可选 VS Code 警告)。

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.memoryMonitor.sampleHz` | number | `1` | 采样频率(Hz);`0.5` = 每 2 秒一次,`2` = 每秒两次。改动从下一个采样周期生效 |
| `kbengine.memoryMonitor.defaultTargets` | string[] | `["baseapp", "cellapp"]` | 面板展示按钮的组件类型,按 machine discovery 发现的实例展开 |
| `kbengine.memoryMonitor.autoStart` | string | `"off"` | telnet 探针首次报告活组件时自动启动内存监控:`off` 仅手动、`panel` 自动打开面板一次(本会话手动关闭后不再自动弹)、`background` 静默采样(稍后手动打开面板即见已累积历史,不弹窗) |
| `kbengine.memoryMonitor.windowSeconds` | number | `300` | 采样环历史窗口秒数;面板时间范围选择(60s/5m/15m/1h)在其上按 1s/5s/30s 桶聚合绘制 |
| `kbengine.memoryMonitor.retentionDays` | number | `7` | 内存采样落盘保留天数(`.kbengine/memmon/memmon.db`,Node >= 22 用 SQLite,旧宿主回退 jsonl);超期分段删除 |
| `kbengine.memoryMonitor.leakAlertMbPer5Min` | number | `10` | 内存泄漏告警阈值:每 5 分钟持续增长 MB 数(5m/15m 双窗回归斜率) |
| `kbengine.memoryMonitor.leakAlertShowWarning` | boolean | `true` | 泄漏告警触发时同时弹 VS Code 警告消息 |
| `kbengine.memoryTrace.intervalSeconds` | number | `30` | 内存追踪页签：基线快照到自动对比采集的间隔秒数（1–3600）；采集后探针自毁，再次采集须重新开始追踪 |

### HTTP 快捷请求

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.httpRequests` | array | 见下文 | HTTP 快捷请求列表(默认含一条停用示例) |
| `kbengine.http.allowNonLoopback` | boolean | `false` | HTTP 快捷请求与热更部署通道是否允许发往非 loopback 端点。默认关闭:只放行确认的 loopback 目标(本机引擎:`localhost` / `*.localhost` / `127.0.0.0/8` / `[::1]`,按 host 字面量分类,不做 DNS 解析);非 loopback 目标(内网/公网主机、云元数据地址如 `169.254.169.254`)在请求发出前一律阻止,落可审查的 `⛔` 阻止行+错误弹窗(SSRF/数据外带防护)。开启后非 loopback 放行但逐次先落 `⚠` 安全警告——仅在你信任该主机时使用 |

类型:array;默认含一条停用的示例(热更新示例,`enabled: false`),按默认热更新端点形态给出(`POST http://127.0.0.1:8090/hotfix?module_name=<模块名>`,body `module_name=<模块名>`)——`module_name` 刻意在 query 与 body 各带一份,兼容不同服务端实现(读 query 还是读 body 都取得到),同值重复无害——等价于命令行:

```bash
curl -X POST 'http://127.0.0.1:8090/hotfix?module_name=entities.fight.FightAI' -d 'module_name=entities.fight.FightAI'
```

增删改走设置界面的列表编辑器,启停 = 条目 `enabled` 开关。每条字段:

| 字段 | 类型 | 说明 |
|------|------|------|
| `name` | string | 请求名(quick pick 与日志标识),必填 |
| `url` | string | URL 模板,可含模板变量,必填 |
| `method` | string | HTTP 方法,缺省 `GET` |
| `headers` | object | 请求头(值同样走模板替换) |
| `body` | string | 请求体(非空才随请求发送,同样走模板替换) |
| `enabled` | boolean | 启停开关,缺省启用 |
| `keybinding` | string | 键位展示串(quick pick 详情列显示) |

模板变量(URL/请求体/请求头值通用,按字面替换、不做 URL 编码):

| 变量 | 含义 |
|------|------|
| `${module}` | 按 `__init__.py` 包边界扫出的模块路径:`entities/`、`fight/` 各带 `__init__.py` 时 `entities/fight/FightAI.py` → `entities.fight.FightAI`;KBEngine 脚本所在的 `base/`、`cell/` 是引擎角色目录,没有 `__init__.py`,不算模块段——此时模块名就是文件名去 `.py`(即「没有模块就直接文件名」形态) |
| `${moduleBasename}` | 末段一层模块名:`entities.fight.FightAI` → `FightAI`;无包段形态下与 `${module}` 一致 |
| `${filename}` | 文件名(`FightAI.py`) |
| `${line}` | 光标行(1 起) |
| `${sel}` | 选中文本 |

另支持 VS Code 官方变量族(`${file}`=绝对路径、`${workspaceFolder}`、`${workspaceFolderBasename}`、`${fileBasename}`、`${fileBasenameNoExtension}`、`${fileDirname}`、`${fileExtname}`、`${relativeFile}`、`${relativeFileDirname}`、`${env:NAME}`、`${cwd}`、`${userHome}`、`${pathSeparator}`,多根工作区可用 `${workspaceFolder:Name}` 指名取根)。两表都不认识的占位原样保留(不替换为空串)。

> 历史:批152 之前文件名占位叫 `${file}`(与本扩展当时未接官方变量族有关);批153 起官方变量族接入,`${file}` 归还官方绝对路径语义,文件名请改用 `${filename}`。

无活动编辑器时各变量替换为空串。

快捷键绑定:VS Code 无运行时注册键位的 API,在「键盘快捷方式」里为 `kbengine.httpRequest.run` 绑定按键并在 `args` 里带请求名:

```json
{
  "key": "ctrl+alt+h",
  "command": "kbengine.httpRequest.run",
  "args": { "name": "热更新(示例)" }
}
```

执行流水进 OUTPUT 面板「KBEngine HTTP 快捷请求」:`▶` 请求行 → `✓` 状态码 · 耗时 → 回包(超 4000 字符截断标注全长);失败以 `✗` 标记 + 错误弹窗呈现。

端点策略(RUST-420,与工作区信任闸互补):模板变量插值后的真实 URL 必须指向本机确认的 loopback 端点才发出。非 loopback 主机被阻止(请求不出本机;落 `⛔` 阻止行+错误弹窗,点名主机与 `kbengine.http.allowNonLoopback` 设置),除非显式开启该设置——开启后逐次先落 `⚠` 安全警告再放行。未信任工作区更早被信任闸拦,与本闸无关。分类只认 host 字面量——名字恰好解析到 loopback 的公网域名仍按非 loopback 拦(可显式授权放行);`file://` 等非 HTTP URL 过本闸后由传输面按协议拒绝。同一端点策略也闸 profile 化热更部署通道(`HttpReloadTransport`):其发送与探活都在请求发出前过本策略——非 loopback 未授权一律阻止(逐文件 `failed` 回执带阻止原因,不发请求),已授权逐次把 `⚠` 安全警告贴在回执上(台账逐次可见)。该通道默认模板端点是 `127.0.0.1:8090`,loopback 恒放行。

### 自动热重载

文件保存/监视 → 按名触发 `quickActions` 动作。**默认开启**(用户令 2026-11-06):新工作区不写任何配置也会建监视——`globs` 未设时范围**按 `kbengine.assetsRoot` 派生**为 `<assetsRoot>/**/*.py`(写了 `globs` 则按模式各建一个);解析不到有效 assetsRoot 时状态栏报 ready-with-error 并给出补救,绝不静默改为全工作区扫;`actionName` 留空(默认)时,保存 .py 即发默认热更请求 `POST http://127.0.0.1:8090/hotfix?module_name=<模块名>`,body 带 `module_name=<模块名>`(query 与 body 双带,兼容不同服务端)——引擎未启动如实显示**失败**,绝不假成功。一键关:点击状态栏「热更」项或运行命令 `kbengine.hotReload.toggle`(写回本配置);首次激活弹一次非模态提示,可永久关闭。`enabled` 改成 `false` 即刻拆除监视,配置变更即时生效,不必重启窗口。结构性 `.def` 变更仍被拦下(需重启),不会当普通 reload 发出。

**快捷启用键位(默认开箱即用)**:`ctrl+alt+r`(macOS `cmd+alt+r`)默认绑定 `kbengine.hotReload.configureChannel`,无 `when` 收窄——编辑器/工作区任意位置都能按,扩展装上即生效。按下直接进「预设一键启用」首屏(自研接收器[推荐] / KBEngine 官方 / 未配置 + 「高级配置」):单 profile 直接进预设列表、多 profile 先选 profile,合计 ≤2 步;选中即按默认本机端口/路径探活、通过即启用;零配置也不静默(无 profile 会如实提示先建 profile)。预设默认参数 = `http://127.0.0.1:8000/reload` + POST + 体 `{"files":${files}}`(JSON 对象体,能带 `targetId`/`sender_digests`,接收端核对后才回 applied);接收器要按 **`node scripts/hot-reload-receiver/referenceReceiver.mjs --port 8000 --root <暂存根> --mode apply`** 启动(脚本默认 `--port 0` 随机端口,不改则 8000 探活如实报不通)。

改键:在「键盘快捷方式」里改,或在 `keybindings.json` **先解除默认绑定再绑新键**(只加一条同命令的新绑定不会自动删掉默认键)——

```json
[
  { "key": "ctrl+alt+r", "command": "-kbengine.hotReload.configureChannel" },
  { "key": "ctrl+shift+r", "command": "kbengine.hotReload.configureChannel" }
]
```

macOS 同理，**用户键位规则用 `key` 字段**（`keybindings.json` 不写 `mac`）：

```json
[
  { "key": "cmd+alt+r", "command": "-kbengine.hotReload.configureChannel" },
  { "key": "cmd+shift+r", "command": "kbengine.hotReload.configureChannel" }
]
```

冲突口径:同一键位还绑着别的命令时,「键盘快捷方式」把两条并列并标冲突;按键绑定规则**自下而上取第一条命中 `when` 的规则**——用户规则排在默认规则之后,故用户自绑(或上面的解除行)优先,同一层再以实际顺序与上下文为准。默认键位刻意避开仓内既占键位:`ctrl+alt+h` 已是本指南 HTTP 快捷请求的示例键位、`ctrl+]`/`ctrl+d` 是 telnet 面板键位,故热更快捷启用取 `ctrl+alt+r`(有测试锁,键位互撞即红)。


| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.hotReload.enabled` | boolean | `true` | 总开关,**默认开启**;开时按 `globs` 各建一个文件监视(未设 `globs` 则范围按 `assetsRoot` 派生,见下),关则拆除 |
| `kbengine.hotReload.actionName` | string | 空 | 要触发的动作名,须在 `quickActions` 数组里存在;留空(默认)= 发默认热更请求 `POST http://127.0.0.1:8090/hotfix?module_name=<模块名>`(body `module_name=<模块名>`,两处都带) |
| `kbengine.hotReload.globs` | string[] | 未设 → 按 `kbengine.assetsRoot` 派生 | 监视模式(VS Code glob),每个模式各建一个文件监视。未设时派生 `<assetsRoot>/**/*.py`(只盯 .py,绝不全工作区扫);显式填空数组 = 不建监视 |
| `kbengine.hotReload.denylist` | string[] | 空 | 路径拒绝表(RUST-337):路径前缀命中文件规范路径即不纳入热更(严格前缀+整段边界,与脚本资源根同 canonical 化;**拒绝优先于根许可**——同文件既在许可根又在拒绝表=拒绝)。未配置=空表(行为与既有一致) |
| `kbengine.hotReload.pathAllowlist` | string[] | 空 | 路径许可表(RUST-337):非空时只纳入表内路径前缀下的文件热更(严格前缀+整段边界,与脚本资源根同 canonical 化;**拒绝优先于许可**——同文件既在拒绝表又在许可表=拒绝)。未配置=空表(不限,行为与既有一致) |
| `kbengine.hotReload.debounceMs` | number | `500` | 触发前去抖毫秒数,`0` 为不去抖 |
| `kbengine.hotReload.triggerMode` | string 枚举 | `onSave` | 触发源模式(HR-WATCH-001):`onSave` = watcher 写盘事件驱动热更(编辑器保存/自动保存即发,未保存的缓冲编辑永不进链)——默认;`onDiskChange` = 另建按已声明根的原生文件监视,外部改动/生成文件/Git checkout 也触发热更(与保存事件在同一流水线内重叠去重不双发) |
| `kbengine.hotReload.notify` | string 枚举 | `errors` | 通知模式(HR-UI-013):`silent` = 成功/失败/摘要全程无弹窗(信息照旧落审计/状态栏/历史不丢);`errors` = 失败弹窗+成功静默(缺省,保持既有行为);`summary` = 每批完成弹一条批量结果摘要(成功也弹,含失败明细)。防风暴=每批一条,绝不逐文件刷屏 |
| `kbengine.hotReload.stabilityWindowMs` | number | `0` | 写入稳定窗(HR-WATCH-007):事件后先做两拍快照比对,两拍内容一致才判定写稳并发送;探测超上限仍不稳则如实发送并标注 unstable。`0` = 不做稳定等待(现有时序不变);设为如 `200` 启用(毫秒) |
| `kbengine.hotReload.syntaxGate` | boolean | `false` | 语法闸(HR-WATCH-012):定稿内容先经解释器 `compile()` 全量语法检查(只编译不执行)再发送,语法错的内容被拦下且不占版本号。检查器自身故障(解释器缺失/超时)一律放行并记一次日志,绝不因检查器不可用拦热更 |
| `kbengine.hotReload.batchFlushMs` | number | `0` | 波次冲口(HR-WATCH-013):同窗定稿的文件在波尾归集成一批(延迟=定稿后最多再加本窗)。`0` = 定稿即汇入合并池(现有时序);设为如 `300` 让同窗文件合成单批(也是批量预览阈值生效的前提——阈值按批计数) |
| `kbengine.hotReload.batchPreviewThreshold` | number | `50` | 批量预览阈值(HR-WATCH-016):一波批次文件数超过此值时只滞留预览不自动发,用「KBEngine: 放行热更预览批次」命令显式放行;滞留期间新批次并入同批。`0` = 一律滞留 |
| `kbengine.hotReload.sendViaProviders` | boolean | `false` | 发送 provider 插槽(HR-PR-08):开启后,未配动作名的自动热更先问发送 provider 注册表(fork 专属实现优先应答,按注入序先到先应答;重复 id/apiVersion 不符的注册如实拒绝不静默替换),无人应答才落默认 HTTP hotfix 面;关闭(默认)时该面不进链,发送行为与既有完全一致 |
| `kbengine.hotReload.allowRootLevelStem` | boolean | `false` | 根下单层回退（HR-MOD-008）：脚本资源根直接包含 `Foo.py` 时，双名称解析默认判不支持（reason `root-level`，书 §19.1），默认热更回落包边界扫描；开启 = 显式回落裸短名（`Foo`），与引擎进程根直下文件在 `sys.modules` 里的裸名解析一致；关闭（默认）零配置行为不变 |
| `kbengine.hotReload.tempEdit.enabled` | boolean | `false` | 临时编辑热更新命令总开关(默认关;与 `hotReload.enabled` 相互独立——后者默认开,本命令默认关) |
| `kbengine.hotReload.tempEdit.actionName` | string | 空 | 第 3 步 reloadScript 按名触发的 quick action(HTTP/终端均可);留空按配置错误中止 |
| `kbengine.hotReload.tempEdit.autoRestore` | boolean | `true` | 发送 reloadScript 前自动还原原始内容;还原失败即中止请求 |
| `kbengine.hotReload.tempEdit.scriptRoot` | string | 空 | 双名称解析的脚本资源根(fullModule/requestModule);留空回显模块名未解析,不猜 |
| `kbengine.hotReload.tempEdit.scriptRoots` | string[] | 空 | 双名称解析的有序多根优先级列表(索引小=优先;命中多根时选唯一最小索引根,绝不猜;不在清单里的根不被提升);未配置沿用单根行为 |

状态栏版本号(HOT-VER):状态栏在五种监视状态之上**正交叠加**每文件版本号——单号(`热更: 就绪 v3`)= 盘上内容与已核验基线一致(已同步),双号(`热更: … v2→v3`)= 基线 → 盘上当前版本(待同步)。版本台账存在热更台账里,**独立于 `enabled` 开关**:监视关着时手动触发路径(`kbengine.hotReload.showFileState`、`kbengine.hotReload.retryFailed`、右键手动跑一次热更动作)照样出号,与开监视时同文件同版本逐字相等——是否在监视范围只看 `globs`,watcher 只是版本簿的默认事件来源,不是前提。不在 `globs` 范围的文件不显版本号;开日志命令 `kbengine.hotReload.showLog`(状态栏开关提示的「打开日志」入口)会把版本台账(当前文件、基线版本、盘上版本、每次版本跃迁的时间/attempt/digest 前 8 位/accepted-applied-failed 回执)追加进「KBEngine 热更新」OUTPUT 通道。版本号只数盘上变了几次、标基线在哪,绝不声称重载已生效。

行为口径:

- **三通道都触发**:文件的变更、创建、删除都算保存事件,任一触发都进入去抖。
- **去抖合并**:一次触发到下一次触发之间的连发事件合并成一次执行;去抖期间关掉开关会取消尚未触发的计时。
- **无人值守**:触发路径跳过执行确认框(即使动作 `confirm` 为 `true`);动作自身的失败仍照常弹窗报错——那是执行结果,不是交互确认。执行记录照常写入「上次执行」记忆,因此 Explorer 顶栏 ▶ 也指向最近一次触发的动作。
- **找不到名字不打扰**:`actionName` 留空,或匹配不到任何动作时,事件照常触发但只往 OUTPUT 通道「KBEngine 快速执行动作」落一行流水,不弹窗、不执行。
- **默认范围锚 assetsRoot**:没写 `globs` 时按 `<assetsRoot>/**/*.py` 派生,只盯资产树。解析不到有效的 `kbengine.assetsRoot` 时,状态栏 ready-with-error 显式报错并指明补救(配置 `kbengine.assetsRoot`,或把工作区设为资产根的父目录),绝不静默全工作区扫。
- **非 py 变化走旁路通道**:assetsRoot 下非 `.py` 的文件变化照捕但不进热更投递(零投递、零状态跃迁),没有消费者时只如实记一行「待路由」;按扩展名/路径前缀注册消费者后,可经现有 LSP 通知帧 `$/kode/fileChanged` 按需转给 rust 解析(rust 不可用静默降级)。
- **配置容错**:类型写错(`enabled` 不是布尔、`globs` 不是数组、`debounceMs` 是负数或非数字)一律回落默认,不报错不中断装配;`globs` 里的空串与非字符串项被剔除——剔空按「显式空数组」处理(watch-off),没写或类型写坏则派生 `<assetsRoot>/**/*.py`,绝不回落裸的全工作区模式。

### 运行时查询

运行时查询面板（`kbengine.runtimeQuery.show`）走引擎控制台协议查询在跑的 KBEngine：组件发现、单条 watcher 路径查询（结果渲染成表格）、Space 快照。其操作面——watcher 观察清单（增删）与结果订阅流——**默认关**，避免对线上服务端误轮询。Watcher 树浏览器（`kbengine.watcherTree.show`）共用同一开关：展开与选中始终手动可用,只有自动叶子迷你曲线采样等待该开关打开。

| 设置项 | 类型 | 默认值 | 用途 |
| --- | --- | --- | --- |
| `kbengine.runtimeQuery.enabled` | boolean | `false` | 操作面总开关（观察清单增删与结果订阅流）；关闭时面板只剩单次手动查询 |
| `kbengine.metrics.fileReadDetail` | boolean | `false` | 记录文件读取明细（路径+字节数，环形缓冲 256 条，经 `kbengine.metrics.showSummary` 查看）；关闭时只保留累计读取次数与字节数（开销有界） |
| `kbengine.metrics.detailed` | boolean | `false` | 语言服务指标逐样本记账(每次操作记一条样本,经 `kbengine.metrics.showSummary` 查看);关闭时只保留累计计数(开销有界) |
| `kbengine.runtimeQuery.pollIntervalMs` | number | `2000` | 结果订阅流轮询间隔毫秒数；仅在 `kbengine.runtimeQuery.enabled` 开启时生效 |

行为规则：

- **默认关在边界处强制**：`kbengine.runtimeQuery.enabled` 未设置或为 false 时，启动订阅流会给出 `watchList: Result stream is off by default; enable kbengine.runtimeQuery.enabled.`，且不发起任何查询——面板停留在单次手动查询。
- **观察清单条目是查询目标，不是引擎 watcher**：`KBEngine.addWatcher` / `delWatcher` 是进程内脚本 API（`kbe/src/lib/pyscript/pywatcher.cpp`），不是控制台协议消息，面板无法远程增删引擎内部的 watcher。加入路径只是把它登记为面板自身的查询目标。
- **间隔下限**：低于 `500` 的值运行时按 `500` 生效（schema 亦声明 `minimum: 500`），误填 `50` 会按 500ms 轮询而不是 50ms。
- **空清单是空转轮次**：观察清单为空时轮次不发起请求，也不清空表格已有行。
- **流随面板关闭而停**：关闭 webview 即销毁定时器；面板关闭后才 resolve 的轮次直接丢弃，不回灌。

边界：这些是引擎**运行期**控制台观测协议消息，只对正在运行的 KBEngine 服务端可达。端到端断言无法在仓库内或 CI 中跑——重开条件见 `docs/design/space-viewer-watcher.md` §8。

### 双轨后端门（kode2 Rust Core）

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.core.backend` | string | `"rust"` | 双轨后端开关（kill-switch，管交互服务车道）：默认 `rust`（2026-11-08 用户令「直接切」——交互面（定义/悬停/补全/引用/文档与工作区符号/重命名/代码动作/签名帮助）由 kode-server Rust-first 服务，空结果/失败回落 TS）；`ts` 单轨回落（改回 `ts` 立即停用 Rust 进程，交互面用户无感回退）；`shadow` 影子比对——TS 照常服务，`textDocument/definition` 与 `textDocument/diagnostic` 两面同参请求镜像给 kode-server 只记差异日志。任何非法值一律回落 `ts`。命令级分析面（def 格式化、def MD5、客户端 SDK 生成、trap 三规则、配置派生/解析……）只看二进制在不在、不看模式：任何模式下只要 kode-server 二进制解析到就走 Rust。`rust` 轨道下 TS 侧 python 索引全量首扫不再随激活自启（首个 TS 面查询才懒补扫——RUST-TRACK-FREEZE-007），语料镜像每 8 文件让路交互一帧；镜像轮代际单飞，新轮取消旧轮、重启先掐在途轮，晚到旧语料不落库（KODE-RESP-006）。Core 健康灯也可写此项（点击灯 → 切轨道），切换经既有配置变更链即时重装配轨道，不重载窗口。逐面对照表：[TS 还是 Rust：后端怎么选](./backend-comparison.md) |
| `kbengine.core.serverPath` | string | 空 | kode-server 二进制路径（cargo build -p kode-server 产物）。backend=rust 服务车道与 shadow 影子比对共用，命令级工具面也只认它。留空则自动按扩展根下的 `target/{debug,release}/kode-server` 探测；探测也落空时 backend=rust 的服务车道回落 ts（不启动进程、不误伤） |
| `kbengine.core.shadow.timeoutMs` | number | `2000` | 影子比对镜像请求超时（毫秒）；超时只记差异日志 `rust-timeout`，不影响 TS 服务路径 |

铁律：开关管的是交互服务车道，且是活的 kill-switch。默认 `rust` 下交互面（定义/悬停/补全/引用/文档与工作区符号/重命名/代码动作/签名帮助）由 kode-server Rust-first 服务——空结果/失败/2 秒交互预算耗尽回落 TS；诊断面保持 TS 基础面，Rust 补充诊断异步并集其上（Python create-params 面仅 Rust 有）。`ts` 下服务车道退出、Rust 进程立即停止——交互行为无感回退纯 TS 实现（命令级工具车道在二进制解析到时照常使用）。`shadow` 模式 TS 照常服务，`textDocument/definition` 与 `textDocument/diagnostic` 镜像比对；结果只进输出通道「KBEngine Core Shadow」的差异日志（命令 `kbengine.core.showShadowDiffLog` 查看），永不影响任何用户可见结果。

### 内建 Kode MCP

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.mcp.enabled` | boolean | `true` | 内建 Kode MCP 服务器定义（VS Code 原生 MCP API，≥1.101）：`kode-mcp` 二进制在位时扩展按工作区文件夹逐个注册 stdio 服务器（command=二进制路径、args=[资产根]）；服务器默认出现在原生 MCP 服务器列表，状态栏 `$(plug) Kode MCP` 项点击即切换。二进制缺失 → 不注册不硬造；老宿主回落为仅状态栏探测。启用详见 [Kode MCP 启用指南](https://cuihairu.github.io/kode/guide/kode-mcp-enablement) |
| `kbengine.mcp.transport` | string | `"stdio"` | Kode MCP 传输方式：`stdio` = 每工作区文件夹一个 `kode-mcp` 服务器（默认）；`http` = 每窗口一个收敛的 streamable HTTP 端点（`127.0.0.1:<httpPort>/mcp`，Bearer token）。详见 [Kode MCP 启用指南](./kode-mcp-enablement.md)。 |
| `kbengine.mcp.httpPort` | number | `9361` | HTTP 传输的固定回环端口；端口被占则拒绝启动（不漂移）。`0` = 系统分配（仅 VS Code 内部可用；外部 agent 配置需要稳定端口）。 |
| `kbengine.mcp.httpToken` | string | `""` | HTTP 传输的 Bearer token。为空时扩展生成一次 32 字节 hex token 并持久化到 workspace 存储；外部 agent 配置按原样嵌入。 |

### 协议工具链检测（PA-007）

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.protocol.tsharkPath` | string | `"tshark"` | 协议工具链检测使用的 tshark 可执行名或路径，按 PATH 解析；命令 `kbengine.protocol.showStatus` 出状态报告 |
| `kbengine.protocol.wiresharkPath` | string | `"wireshark"` | Wireshark GUI 可执行名或路径；GUI 未装时报告如实显示未检出，分析面仍可经 tshark/CLI 使用 |
| `kbengine.protocol.cliPath` | string | 空 | kode-kbengine CLI 路径覆盖；留空走扩展根 `target/{debug,release}` 自动发现（与 kode-server 同款），版本经 `--version` 单行契约获取 |
| `kbengine.protocol.schemaAutoBuild` | boolean | `true` | 协议定义文件变更时自动重建协议 Schema（资产根内 `.def` / `types.xml` / `entities.xml` / `alias.xml`）；Python 文件不在监听范围——命令 `kbengine.protocol.buildSchema` 可手动建图 |

`kbengine.protocol.buildSchema` 把资产根（复用 `kbengine.assetsRoot` 配置与既有发现链）经 kode-kbengine CLI `schema build` 生成 Schema JSON，落扩展 globalStorage 的 `kbengine-schema.json`（CLI `schema inspect/diff` 的输入）。诚实边界：激活不主动起子进程——首次生成发生在首个协议文件事件或手动命令；自动面失败只落输出通道「KBEngine Protocol Tooling」不刷通知；项目根外的协议文件事件不触发（防仓库内 fixture 误触发）；建图在途不重入，完成后补一次尾随变更（连改合并为一轮）；CLI 未检出/资产根未检出时如实不建并给出归因。

### 数据库

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.db.tablePrefix` | string | `""`（空 = 引擎默认 `tbl_`） | 数据库表名前缀，schema 视图与 SQL 模板同源替换 |
| `kbengine.databaseQueryTimeoutMs` | number | `10000` | 只读数据库命令（漂移校验/表预览）单条建连与查询的超时毫秒数。执行期间显示可取消的进度通知：超时或取消即按原因返回并释放连接（挂死的连接强制销毁），不永久等待；在通知上取消走同一返回路径。`0` 或负值不限时（等到底，手动取消仍可用） |

设成自定义值（如 `kb_`）后，schema 视图里的表名与三行 SQL 模板同源替换：

| 模板 | 用途 |
| --- | --- |
| `SQL: SELECT * FROM ...` | 全列（引擎结构列 + 属性列） |
| `SQL(属性列): SELECT ...` | 只列 def 属性落成的列，剔掉 `id` / `sm_autoLoad` / `parentID` / 位置朝向六列 |
| `SQL(子表 JOIN): ...` | 仅 ARRAY / 组件子表：按 `parentID` 关联父表，`LEFT JOIN` 保住空元素的属性行 |

子表 JOIN 同样出现在 ARRAY / 组件属性的悬停行里。不改引擎默认前缀的工程留空即可，行为与之前一致。

#### 数据库漂移校验的连接信息

`kbengine.database.checkDrift` 的连接信息**全部来自引擎配置，不新增设置项**：合成后的 `<dbmgr><databaseInterfaces><default>`（引擎 `kbengine_defaults.xml` + 元件 `kbengine.xml` 同键覆盖），端口 `0` 落 MySQL 默认 3306。

账号密码需明文存放（`<encrypt>false</encrypt>`）。引擎默认的 `encrypt=true` 是 RSA 密文，kode 不解读，此时命令如实提示「未校验」——不会为了跑一次校验要求改引擎配置或手填密码。校验口径与只读红线见 [数据库漂移校验](./database-drift-check.md)。

### 玩家数据克隆

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.clone.archiveEncryption` | `"encrypted" \| "plain"` | `"encrypted"` | 玩家数据克隆归档的加密默认值。`encrypted`（默认）= 导出写 chacha20poly1305 加密归档，密钥存本机 globalStorage `clone-keys/`（0600）——归档移机后须回原机取钥；`plain` = 导出写明文归档（敏感列仍脱敏），适合需要跨机转移的场景。该值只是默认：导出确认页每次可切换。逐项取舍见设置的 `markdownEnumDescriptions`；运维与密钥处理见 [玩家数据克隆运维与安全](/player-clone/ops-and-security)（英文站页） |
| `kbengine.clone.probeTimeoutMs` | number | `5000` | 玩家数据克隆导出源连接探针的独立超时毫秒数。探针只回答「现在连不连得上」：超时立即以失败进重试/配置弹窗，不占用导出执行侧的长超时档（默认 120s）——源连不上时这是体感最大的卡点。导出执行（读表/写档）超时不受此配置影响 |
| `kbengine.clone.defaultEntity` | string | `""` | 玩家数据克隆导出的默认实体（`kbengine.clone.export`）。实体选择弹窗会在首位给一项「From config: <实体名>」，把配置值内联展示出来，回车即选中该实体；留空（默认）= 不出配置项，弹窗列表与旧版一致；填的实体名不在当前工程实体清单里 → 也不出配置项（kode 不猜实体名）。该值只是便捷入口：每次导出仍可改选 |
| `kbengine.clone.defaultDbId` | string | `""` | 玩家数据克隆导出的默认根表 DBID。DBID 输入框会在提示行写明「config default: <值>」并预填（上次成功导出的 DBID 优先于配置值，与实体记忆口径一致），回车即接受配置值；留空（默认）= 提示行与预填与旧版一致。只填数字：导出链对 DBID 做正整数校验 |

### AI(自愿开启的底座,AI-001)

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `kbengine.ai.baseUrl` | string | `""` | OpenAI 兼容服务地址(`/v1` 之前的主机部分,如 `https://api.example.com`);请求经扩展自带 `fetch` 发到 `{baseUrl}/v1/chat/completions`(零新依赖)。留空且宿主也无语言模型时,全部 AI 命令都不注册——功能完全关闭,激活零成本 |
| `kbengine.ai.model` | string | `""` | 请求的模型名(如 `gpt-4o-mini` 或本地模型名);留空=由服务端默认模型决定 |
| `kbengine.ai.temperature` | number | `0.2` | 采样温度(0~2);仅 OpenAI 兼容路线生效 |
| `kbengine.ai.maxTokens` | number | `1024` | 单次回复最大 token 数;仅 OpenAI 兼容路线生效 |
| `kbengine.ai.requestTimeoutMs` | number | `30000` | 单次请求超时毫秒数;超时中止并报错,不悬挂 |
| `kbengine.ai.maxRetries` | number | `1` | 只对可重试失败设重试上限(HTTP 429/5xx 与网络错误;0=不重试);其它 4xx 立即失败 |

AI 面的工作方式:

- **自愿开启,默认全关。** 未配置 `kbengine.ai.baseUrl` 且宿主 VS Code 没有暴露语言模型(如 Copilot BYOK provider)时,一个 AI 命令都不注册;两者皆无,激活零成本。
- **回退链。** 配置了 `baseUrl` 走 OpenAI 兼容路线;未配置则用宿主 `vscode.lm` 语言模型 API(运行时 feature-detect——扩展引擎范围早于该 API,从不硬依赖)。
- **API key 绝不落 settings.json。** 上表刻意没有 key 字段:用 `kbengine.ai.setApiKey`(密码形态输入框)把 key 存进 VS Code SecretStorage,`kbengine.ai.clearApiKey` 删除;免 key 的本地服务(Ollama/LM Studio 类)不配 key 直接可用。
- **每次请求带超时/取消/重试上限**;取消从调用方 UI token 贯穿传播。
- **遥测零、负载最小。** 除用户显式触发 AI 命令外零代码外发,且只发该命令所需片段。对话面板、快速修复、stub/架构助手属后续 AI 批次,目前均不存在。

## 调试配置文件(`.kbengine/debug.json`)

这个文件只服务调试流程与快速执行动作。telnet 探测、telnet 面板、状态灯、telnet 树视图都不读它。

文件是 **JSONC,不是 JSON5**:注释合法(解析端用 `stripJsonComments` 剥掉),单引号/无引号键/尾逗号不认——写了会静默当坏配置处理,和以前一样。为让注释不在 json 模式下划红线,kode 激活时把该文件接进 `files.associations` 标成 `jsonc`(`kbengine.jsoncAssociation`,默认开,WorkspaceFolder 级 `.vscode/settings.json`):只写自己那一个 glob 键、已有值永不覆盖,`kbengine.jsoncAssociation.off` 命令只回收本扩展写入的键。

### 快速执行动作(`quickActions` 键)

动作是**顶层 `quickActions` 数组**(不进 `debug` 段:动作不是调试配置),跟着 KBEngine 工程走,不新增 `kbengine.*` 设置项。

**编辑器侧校验**:kode 随包贡献了该文件的 JSON Schema(`.kbengine/debug.json` 一路匹配,含各级子文件夹),VS Code 的 JSON 扩展在编辑时直接标红——后端类型写错、`telnetPort` 写成字符串、`pathMappings` 条目缺 `localRoot`/`remoteRoot`、`method` 不在白名单等,都在保存前暴露,不必等执行才发现。Schema 由解析器口径生成(后端枚举与方法枚举取 `quickActionConfig.ts` 的常量),与 `package.json` 内联对象逐字节同源、由测试锁定防漂移。校验是提示,不是门禁:解析器仍然逐条剔除坏条目、逐字段的类型回落规则不变。

| 字段 | 适用类型 | 说明 |
|------|------|------|
| `name` | 全部 | 显示名,必填 |
| `type` | 全部 | `command` / `script` / `http`,白名单外整条剔除 |
| `command` | command | VS Code 命令 id,必填 |
| `args` | command | 参数数组,字符串项走变量替换,缺省 `[]` |
| `script` | script | 脚本路径,必填,支持变量 |
| `cwd` | script | 工作目录,支持变量,缺省工作区根 |
| `venv` | script | 可选 `{ "enabled": true, "path": "${workspaceFolder}/.venv" }`;启用后把环境的 `bin`（Windows 为 `Scripts`）放到子进程 `PATH` 前面并设置 `VIRTUAL_ENV`;省略 `path` 按 `kbengine.python.venvDirectories`(默认 `.venv` / `venv` / `.kbenv`)在脚本目录及配置根逐名自动查找 |
| `background` | script | `true` 表示起服类不等退出码,缺省 `false` |
| `url` | http | URL,必填,支持变量;只发配置里写死的地址,不接受运行时拼接 |
| `method` | http | `GET` / `POST` / `PUT` / `PATCH` / `HEAD` / `OPTIONS`,缺省 `POST` |
| `body` | http | 请求体(非空才随请求发送),支持变量 |
| `confirm` | 全部 | 执行前 modal 确认框,缺省 `true` |
| `source` | 全部 | `manual` / `scan`,首装扫描生成的条目自动记 `scan` |
| `category` | 全部 | `server` / `export`,仅扫描生成且命中词表时写(词表外脚本省略该字段) |

变量(执行时替换,只作用于配置字面串):

| 变量 | 含义 |
|------|------|
| `${workspaceFolder}` | 快速动作使用生效配置根(通常是首个工作区根) |
| `${workspaceFolder:名字}` | 按视图名取工作区根(多根工程) |
| `${env:变量名}` | 进程环境变量 |

未知变量直接报错中止并指名变量——静默空串替换会把脚本跑成「路径为空」的假成功,比报错更糟。

示例:

```json
{
  "version": "1.0.0",
  "quickActions": [
    { "name": "重启 BaseApp", "type": "command",
      "command": "kbengine.server.restart", "args": ["baseapp"] },
    { "name": "启动全部组件", "type": "script",
      "script": "${workspaceFolder}/start_server.bat", "background": true },
    { "name": "导配置表", "type": "script",
      "script": "${workspaceFolder}/export_tables.bat" },
    { "name": "本地热更", "type": "http",
      "url": "http://127.0.0.1:9000/reload", "method": "POST", "confirm": false }
  ]
}
```

首次缺配置时扫描生效配置根与 `assetsRoot` 顶层的 `.bat` / `.ps1`;命令 `Rescan Scripts for Quick Actions` 可随时重新扫描。扫描生成的路径与 `cwd` 都指向脚本所在目录；脚本默认不启用 venv，可在对应动作里设置 `"venv": { "enabled": true }`，或指定 `path`。重新扫描只替换 `source: "scan"` 动作，保留手工动作和 `debug` 设置。

### 调试字段(`debug` 段)

| 字段 | 用途 |
| --- | --- |
| `debug.defaultTelnetHost` / `defaultTelnetPort` | `Start Debugging` 提示语里的 telnet 地址(仅提示,不参与实际探测) |
| `debug.components.<组件>.telnetHost` / `telnetPort` | 同上,按组件覆盖 |
| `debug.components.<组件>.telnetEnableCommands` | 提示语里列出的「开启调试命令」,提醒你先经 telnet 输入项目实际使用的命令 |
| `debug.components.<组件>.debugpyHost` / `debugpyPort` | IDE-PDBG-001:`debugpyPort` > 0 即该组件走端口模式——直连 `debugpyHost:debugpyPort`(host 缺省 `127.0.0.1`),`Start Debugging` 也不再弹 telnet 简报。未配置时按记住的模式走;端口模式下未配端口用组件默认表(baseapp 5678 / cellapp 5679 / loginapp 5680 / dbmgr 5681 / logger 5682,表外 5678)。引擎不会自己起监听——内嵌 Python 得先跑到 `debugpy.listen(port)`(autoDebugpy 注入、waitAtStartup 引导或你自己的代码)。端口模式每次附加都会把该组件 `host:port` 的 connect 条目幂等写进 `.vscode/launch.json`(与 `Update launch.json` 生成的条目同名同体,保留用户条目),端口仍不开时给「起监听并附加 / 重试附加 / 起监听指引」三个下一步控件 |
| `debug.components.<组件>.pathMappings` | `Update launch.json` 生成 attach 配置时写入的路径映射 |
| `debug.defaultSshHost` | IDE-PDBG-004:全局连接声明——组件自己没声明时 debug 与 py-spy 经哪台 ssh 主机执行(`'local'`/缺省 = 本地直接执行)。组件级 `sshHost` 覆盖它 |
| `debug.components.<组件>.sshHost` | IDE-PDBG-004:组件级连接声明——填 ssh 别名(按 `~/.ssh/config` 解析 HostName/User/Port/ProxyJump;别名不在 config 里按裸主机名连),该组件的 debug 附加走 `ssh -N -L` 隧道、py-spy 经 `ssh <host> -- …` 远端执行;`'local'`/缺省 = 依次看 `debug.defaultSshHost`、Remote Servers 视图选中,最后本地 |

本地 attach 不从这里拿进程号:未配置 `debugpyPort` 时,`Attach to Component` 列出本机进程(匹配组件名的置顶标 ✓),选中即以 PID 组装配置(模式第一次会问并记住;`kbengine.debug.resetAttachMode` 清除)。远程附加的目标来自设置 `kbengine.debug.remoteTargets`,也不读这个文件。

推荐结构:

```json
{
  "version": "1.0.0",
  "debug": {
    "defaultTelnetHost": "127.0.0.1",
    "defaultTelnetPort": 0,
    "components": {
      "baseapp": {
        "telnetHost": "127.0.0.1",
        "telnetPort": 0,
        "telnetEnableCommands": [
          "# 先连接 telnet",
          "# 再输入项目实际使用的开启调试命令"
        ],
        "pathMappings": [
          {
            "localRoot": "${workspaceFolder}",
            "remoteRoot": "${workspaceFolder}"
          }
        ]
      }
    }
  }
}
```

#### 缺失即自动生成（批143）

工作区里找不到 `.kbengine/debug.json` 时,扩展激活期直接生成一份带注释的骨架,不用用户先建文件再猜字段含义:

- 骨架按 **JSONC** 写,允许 `//` 与块注释(同 `tsconfig.json` 口径),每个字段都带一行说明;kode 读配置前会剥注释,所以你自己写的注释不会让配置读不动
- 路径示例一律 `${workspaceFolder}/...` 形态,打开即可编辑
- 同时按既有扫描规则(工作目录一层的 `.bat`/`.ps1`,词表只定分类不过滤)把扫到的脚本写进 `quickActions`;一个都没扫到就留空数组
- **已存在的文件绝不覆盖**:重复激活、用户改过的内容都原样保留;目录不可写时只在「KBEngine 配置」输出通道如实说明,不影响其余能力

#### 工作目录与环境变量

生成位置与 `.pyi` 存根目录取同一个「生效工作目录」,优先级从高到低:

| 档位 | 来源 | 说明 |
| --- | --- | --- |
| 1 | 环境变量 `KBENGINE_WORKSPACE` | 支持 VS Code 官方变量替换,如 `${workspaceFolder}/server`;变量名沿用本仓 `KBENGINE_*` 命名风格 |
| 2 | 配置文件顶层 `workspaceRoot` | 骨架里以注释形态给出,取消注释即可接管 |
| 3 | 默认值 | 首个工作区根 |

取值先过变量替换;替换后为空串视作没写,顺位回落下一档。生效值与来源、被盖掉的来源逐条写进骨架注释和「KBEngine 配置」输出通道,不静默取某一档。

## 路径类配置的自动发现(批125)

设计约束:**尽量减少配置项,能自动发现的就自动发现**。核心功能(打开 `.def` → 实体浏览器/依赖图/属性面板/数据库 schema/悬停存储信息)在干净工作区零配置即可用——下面五项路径配置全部退化为「可选覆盖」:配置了就照配置,没配就按发现链找。

发现链(按序取第一个命中):

1. **显式配置**:`kbengine.assetsRoot` 的设置值(支持 `${workspaceFolder}`;退役的 `kbengine.binPath` 仍作隐藏覆盖生效);def 侧布局不再是配置项(由 `kbengine.assetsRoot` 计算,见上);
2. **约定路径**:引擎/官方资产固定布局,如 `entity_defs`、`scripts/entity_defs`、`assets/scripts/entity_defs`、`server_assets/scripts/entity_defs`;
3. **有界深扫描**:约定全 miss 时扫工作区找锚点(目录名 `entity_defs`、文件名 `entities.xml`/`types.xml`/`messages_fixed.xml`/`messages_fixed_defaults.xml`(批129 双名)、引擎源码锚点 `entitydef.cpp`/`entity_table_mysql.cpp`),限深 7 层、限 2 万条目,剪掉 `node_modules`/`.git`/`out`/`dist`/点目录,结果按工作区缓存;
4. **唯一命中即用,多候选不猜**:同步读路径只认唯一命中——多个候选时宁缺勿猜(猜测会连带改写 interfaces/components/user_type 全套根目录),改由激活期弹**一次** quick pick 让你选,选择按工作区记忆(`workspaceState`),之后不再询问。

能从已存在文件推断的子路径一律不进配置:def 根推出 `interfaces/`、`components/`、`user_type/` 子目录;`types.xml` 优先取 def 根之下;`entities.xml` 优先取 def 根同父;`messages_fixed(_defaults).xml` 批129 起四级优先级对齐引擎装载序(kbemain.h:71-74,defaults 先载打底、用户副本后载覆盖):工作区用户副本 `messages_fixed.xml` → 引擎源码根用户副本 → 工作区 `messages_fixed_defaults.xml` → 引擎源码根缺省;用户副本与缺省各在各的树里(引擎注释 kbemain.h:133-137:defaults 在引擎 res 树、用户副本在资产树),四级独立取用不要求同目录;纯资产工作区两者皆有或皆无为常态,皆无时发现报告标信息性不计问题。

**三类完全无配置项、纯自动发现的资源**(自批125 起):`types.xml`、`messages_fixed(_defaults).xml`、引擎 `kbengine_defaults.xml`(binPath 推导不出时经引擎源码根锚点兜底再推)。

### 全量配置项对照表(批125 盘点 32 项;此后持续增删,新设置见上面「kbengine.* 设置项总览(按功能分区)」各分区)

`现在怎么用` = 当前实际取值方式;`能否自动发现` = 该值是否可以从工作区/环境推导;`处置` = 本轮落地的结论与理由。

| 配置项 | 现在怎么用 | 能否自动发现 | 处置 |
| --- | --- | --- | --- |
| `kbengine.entityDefsPath` | **已删(2026-11-23)**:按 `{assetsRoot}/scripts/entity_defs` 计算 | **能**(由 assetsRoot 推导) | **删除**;引擎固定布局无需按目录设配置 |
| `kbengine.entitiesXmlPath` | **已删(2026-11-23)**:按 `{assetsRoot}/scripts/entities.xml` 计算 | **能** | **删除**;同上 |
| `kbengine.binPath` | 显式配置(权威;显式值不在盘也保留,交启动检查链报)→ 默认 `${workspaceFolder}/kbe/bin/server` 在盘即用(CFG-01)→ 引擎源码根锚点推 `kbe/bin/server` → 逐个猜兄弟目录/环境变量;全落空返回空串由启动检查链报警 | **能**(源码根锚点 `entitydef.cpp`/`entity_table_mysql.cpp`) | **自动发现**,配置只作覆盖(2026-11-23 起从声明配置退役——保留隐藏覆盖,行为不变) |
| `kbengine.generator.defOutputPath` | 默认值即走发现出的 def 根(`resolveDefOutputPath`) | **能**(复用 def 根发现) | **自动发现**,配置只作覆盖 |
| `kbengine.generator.pythonOutputPath` | 默认值 `scripts` 时从发现出的 def 根父目录推导;推出工作区/空段保持默认 | **能**(def 根父目录) | **自动发现**,配置只作覆盖 |
| `kbengine.assetsRoot` | 显式配置(默认空 = 自动发现);批128 起原值未过 `res/server/kbengine.xml` 探针时自动发现:约定链(工作区根、`assets/`、`server_assets/`,批129 起含工作区一级 `*_assets` 目录如 `flyff_assets`)→ 记忆选择 → 深扫描唯一命中,多候选激活期询问 | **能**(引擎装载探针验收,批128 已做) | **自动发现**,配置只作覆盖;探针口径 = 引擎真实装载位置,猜错起不来的风险由探针验收消除 |
| `kbengine.telnet.port` | 显式 >0 锁定;0 = 按元件段 → 引擎 defaults 链(批112) | **能**(配置链,批112 已做) | **自动取值**,配置只作覆盖 |
| `kbengine.telnet.password` | 设置 → 元件段 → defaults → 空(批112) | **能**(同上) | **自动取值**,配置只作覆盖 |
| `kbengine.telnet.configXmlPath` | 空 = 按 3 个约定位置自动找 `kbengine.xml` | **能**(已是覆盖式) | **自动发现**,配置只作覆盖 |
| `kbengine.enableDiagnostics` | 开关,默认开 | 否(用户偏好,非可发现事实) | **保留**,默认开即零配置可用 |
| `kbengine.enableStructureDiagnostics` | 同上 | 否 | **保留**,理由同上 |
| `kbengine.diagnostics.checkUnknownTypes` | 开关,默认开 | 否 | **保留**(偏好开关,5 项诊断细分同理) |
| `kbengine.diagnostics.checkUnknownFlags` | 同上 | 否 | **保留** |
| `kbengine.diagnostics.checkUnknownDetailLevels` | 同上 | 否 | **保留** |
| `kbengine.diagnostics.checkDuplicateDefinitions` | 同上 | 否 | **保留** |
| `kbengine.diagnostics.checkMissingPropertyFields` | 同上 | 否 | **保留** |
| `kbengine.hover.showTagDocs` | 开关,默认开 | 否 | **保留**(偏好开关,3 项悬停细分同理) |
| `kbengine.hover.showValueDocs` | 同上 | 否 | **保留** |
| `kbengine.hover.showSymbolDocs` | 同上 | 否 | **保留** |
| `kbengine.showFinalConfigOnOpen` | 开关,默认关闭;定位不到 defaults 静默跳过 | 否 | **保留**,默认关闭 |
| `kbengine.autoRefreshFinalConfig` | 开关,默认开 | 否 | **保留** |
| `kbengine.autoStart` | 组件名列表,默认 `["machine","logger","dbmgr"]` | 否(启动策略是决策不是事实) | **保留**,默认即官方最小可跑组合 |
| `kbengine.loggerPort` | 默认固定 20022;隐藏覆盖仍生效(引擎 logger 的日志监听端口启动时分配——引擎侧无 20022) | 否(运行时网络端口,工作区无痕迹) | **已删**(2026-11-23);隐藏覆盖保留 |
| `kbengine.logAutoConnect` | 开关,默认开 | 否 | **保留** |
| `kbengine.webviewConsoleLogs` | 开关,默认开 | 否 | **保留**(页面诊断无须额外步骤即可到达) |
| `kbengine.maxLogEntries` | 数值 10000 | 否 | **保留**(内存/历史的权衡偏好) |
| `kbengine.debug.remoteTargets` | 空列表;远端机器+端口 | 否(远端基础设施,工作区不存在) | **保留**,默认空 = 功能不用即不配 |
| `kbengine.generator.generatePython` | 开关,默认开 | 否 | **保留** |
| `kbengine.generator.registerInEntitiesXml` | 开关,默认开 | 否 | **保留** |
| `kbengine.telnet.host` | 默认 `127.0.0.1` | 否(远端填 IP 是用户知识) | **保留**,本地默认开箱即用 |
| `kbengine.telnet.enableCommands` | 空白名单 = 只放行内置只读快捷命令 | 否(安全策略,放行范围是决策) | **保留**,默认全禁是安全底线,不可代猜 |
| `kbengine.telnet.probeIntervalSeconds` | 数值 5 | 否 | **保留**(频率偏好) |
| `kbengine.httpRequests` | 默认一条停用示例(`enabled: false`) | 否(用户业务接口) | **保留**,示例默认停用不产生副作用 |

计数(批125 盘点口径):**32 项全部保留,0 项删除**(删项会破坏既有用户设置,不做)。2026-11-23 更新:其后已删 6 项——`kbengine.entityDefsPath`/`kbengine.entitiesXmlPath`(引擎固定布局,由 `kbengine.assetsRoot` 计算)与 `kbengine.binPath`/`kbengine.engineVersion`/`kbengine.loggerPort`/`kbengine.console.discoveryHost`(引擎推导值或本就 localhost-only);各项读取均保留为隐藏覆盖,既有 `settings.json` 值继续生效;其中 5 项路径配置从「必须配对」降级为「可选覆盖」,3 项 telnet/取值类本就是覆盖式,21 项是偏好/安全/业务开关(默认值即零配置语义)。另新增 3 类**无配置项**的纯发现资源(types.xml、messages_fixed(_defaults).xml、引擎 defaults 的源码根兜底)。批126 起在此表之外新增 12 项设置(`kbengine.db.tablePrefix`、`kbengine.hotReload.*` 4 项、`kbengine.clientSdk.outputDir`、`kbengine.python.extraPathsSync`/`stubExport`/`stubDir`/`stubSourceMode`、`kbengine.python.enableMroJump`、`kbengine.engineVersion`),均已在总览分区表登记。2026-11-11 静态模板桩车道起,`kbengine.python.stubSourceMode` 与 `kbengine.python.stubEngineTypings` 退役,新增 `kbengine.python.proxyInternalAttrHints`(三项均已在总览分区表对账)。2026-11-16 起新增 `kbengine.python.stubCopy`,作为内置桩包复制这一步的窄闸(当前默认值见上方总览分区表)。

## 配置数据保护(kbengine.configData)

Excel 生成的配置表/配置类(dict 绑定与 `*Config`/`*Data` 类)是只允许热更新入口修改的数据。kode 用同一条全工作区扫描的两个面守护它们:

1. **意外写诊断**(`kbengine.configDataMutation`):配置绑定的全部写点——属性(`x.f = v`)、下标(`x[k] = v`)、`del`、增强赋值(`x += v`)、变异方法(`append`/`pop`/`update`/`clear`/`sort`/……)——只要不在热更新入口函数(`reload*`/`hotUpdate*`)内、也不在 `mutationExclude` 白名单路径里,就出警告诊断。配置目录文件自身永不报。
2. **schema 悬停**:悬停配置绑定/类名,直接展示从其定义直读的类型文本(schema 直读,非推断)。成员访问走同一份 schema:悬停 `Config.MOBILES[0].hp` 里的 `hp`(模块根链)、`TABLE["warrior"]["hp"]` 里的键名、或模块级别名(`TBL = MOBILES` 后用 `TBL[0].hp`),都会出该成员的直读类型与源绑定位置。容器方法名(`.get` 等)永不命中。

识别依据是配置驱动而非启发式:配置目录(`configDirGlobs`,默认 `scripts/config/**`、`scripts/data/config/**`、`scripts/data/**`)、配置类名(`configClassPatterns`,默认 `*Config`/`*Data`)、热更新入口(`reloadFunctionPatterns`,默认 `reload*`/`hotUpdate*`)、有意修改豁免(`mutationExclude`,默认空)。功能只在 KBEngine 工作区(发现到实体 .def 根)激活;激活首扫、Python 文件打开/保存(800 ms 防抖合并)、设置变更即重扫。`kbengine.configData.enabled` 设 `false` 可整体关闭两个面。

把 kode 指向自己的工程布局:配置表不在默认目录、或类名不叫 `*Config`/`*Data` 时,扩设置而不是改代码命名:

```json
{
  "kbengine.configData": {
    "configDirGlobs": ["assets/config_data/**", "scripts/config/**"],
    "configClassPatterns": ["*Config", "*Data", "TABLE_*", "Cfg*"]
  }
}
```

功能开着但 schema 扫出来是空时,悬停一个形似配置类的名字会出一发引导 notice,列出当前生效的 `configDirGlobs`/`configClassPatterns`——目录或模式没中是可见的,不再静默。

诚实边界:行级扫描(跨行拆写的写语句不识别);消费面按绑定名匹配,不做模块路径解析;消费文件里模块级同名重绑定会遮蔽配置绑定,该点之后不再报。

### 配置管理器对象的声明式类型

用管理器对象取配置(`config.getXXX()`、`config[key]`)的工程,静态推断没有抓手:管理器看起来就是 `dict`,成员类型推不出来,也出不了补全。与其推断,不如声明键集合——`kbengine.configData.schemas` 把「管理器对象表达式 → 表键集合」写进声明,声明即存根键集合与类型文本的单一真源:

```json
{
  "kbengine.configData.schemas": {
    "config": {
      "keys": {},
      "source": "config_tables/items.xlsx#items"
    }
  }
}
```

自动提键时把 `keys` 留空,并将 `source` 指向工作区相对 `.xlsx` 文件;可追加 `#工作表名` 指定工作表,省略时取第一张表。普通数据表取首个非空行作为字段名,按数据行推导每列的值类型。两列(或更多列)的 `key`/`value` 表则把 key 列的数据行作为键名,推导对应 value 类型。混合值会合并为 `Union`,空单元格会加入 `None`;不支持或无法读取的工作簿只跳过该管理器。表名/键名必须是 Python 标识符。手写 schema 时,在 `keys` 中填 `键: 注解`;此时 `source` 可选,仅作为来源信息。注解须为纯文本(`int`、`str`、`list[str]`、……),不带引号、换行、反斜杠。畸形条目逐条跳过,不致命:一条坏声明不会让整份存根空白。

生成存根的形状:每个声明的管理器出一个表类——`get`/`__getitem__` 每键一个 `@overload`(键字面量 + 声明类型)、object 兜底 overload、直读属性注解与 `@dataclass` 式属性类,外加管理器名的模块级绑定——于是 `config.get("hp")`、`config["hp"]`、`config.hp` 在 Pylance/pyright 下都带声明类型。

声明落地:扩展把声明物化成生成存根 `config_gen.pyi`,落在解析出的存根目录里(kode 管理默认 `.kbengine/stubs`,或你自己的 `kbengine.python.stubDir`),走与 KBEngine 存根包、配置 TypedDict 模块同一条车道。写盘面受 `kbengine.python.stubExport` 主开关约束,只在内容漂移时重写(内容一致→零写,产物不会再次触发自己的 watcher),**永不覆盖**用户自有目录里的同名文件(那个文件归你)。声明为空或整体畸形时,一条文件都不落。改声明即重新物化(工作区配置监听覆盖 `kbengine.configData.schemas`、`kbengine.python.stubDir`、`kbengine.python.stubExport`);保存声明的工作簿会刷新自动推导的键。

诚实边界:存根只改类型检查器与 Pylance 看到的东西,运行期行为不变。自动键反映导出时选定工作簿的内容,不会验证管理器在运行时是否真的绑定到该工作簿。声明被清空后,上一次生成的文件会保留(本车道不删自己产物,与 TypedDict 车道一致),想彻底去掉提示请手动删该文件。

## 常见问题

### 为什么设置改了没有立刻生效?

扩展监听 `kbengine.*` 配置变化,正常即时生效。没刷新时:确认改的是当前工作区或用户设置;确认当前打开的是 `.def` 文件;极端情况关闭再打开文件。

### 哪些配置最值得先调?

嫌提示多,先关这四项:

```json
{
  "kbengine.hover.showTagDocs": false,
  "kbengine.diagnostics.checkDuplicateDefinitions": false,
  "kbengine.diagnostics.checkUnknownDetailLevels": false,
  "kbengine.diagnostics.checkMissingPropertyFields": false
}
```

## 调试模型说明

KBEngine 组件是 C++ 进程内嵌 Python 运行时,不是扩展直接启动一个 Python 脚本。调试固定两步:

1. 先通过 telnet 向组件输入项目实际使用的开启调试命令(telnet 地址/端口/密码按「telnet 端口/密码怎么读」的三层链确认)
2. 再附加进程:本地组件用 `Attach to Component`(进程列表,匹配组件名的置顶标 ✓),远程组件用 `Attach to Remote Component`(目标来自 `kbengine.debug.remoteTargets`,debugpy `connect` 模式)

### Attach 报错排查

按这个顺序查:

1. 目标组件是否已经通过 telnet 真正开启调试(telnet 参数按三层链确认,与 `.kbengine/debug.json` 无关)
2. 进程列表里选的是否就是目标组件本身,而不是 machine/logger 等辅助进程
3. `.kbengine/debug.json` 中的 `telnetEnableCommands` 是否与项目真实命令一致(只影响提示语)
4. `.kbengine/debug.json` 中的 `pathMappings` 是否映射到当前源码目录(远程 connect 模式只在目标条目带成对 `localRoot`/`remoteRoot` 时写 `pathMappings`)
5. 本机是否已安装 `ms-python.debugpy`,VS Code 能否正常通过它附加进程

旧的 `kbengine.pythonPath`、`kbengine.debugPort`、`kbengine.autoAttachDebug` 已移除,`kbengine.pythonDefsPath`、`kbengine.enablePythonNavigation` 也已移除(导航走 `.def` 定义体系,见实体浏览器)。

## 怎么看索引工作状态(WARM-VISIBILITY-004)

插件激活后会在后台索引实体定义、Python 类与事件调用。观测索引在不在工作,
看两个面:

1. **状态栏进度**——后台预热期间状态栏显示 `KBEngine 后台索引预热`,悬停可见
   当前阶段;长阶段内部现在会报中间计数(`实体发现链 def 23/87`、
   `事件/方法索引 145/612 文件`),节流上限为每 500ms / 每 10 个文件一条,
   分钟级首扫期间也能看到推进,不再像卡死。
2. **输出面板 → `KBEngine Index`**——统一且常开的索引工作日志通道:发现链/
   事件索引/Python 类索引的起扫与完成、Python 索引的分块进度、磁盘缓存命中与
   恢复、慢文件记录、扫描失败重试。每行带相对时间戳(`[+12.3s]`)与来源标签
   (`discovery` / `event-index` / `python-index` / `cache` / `server`)。
   `server` 标签覆盖 Rust kode-server 辅助进程本身:`spawned` / `ready` /
   `exit` 行与重启循环取证(崩溃 → 自动重启代际);该进程真正跑起来才有行。

说明:

- `KBEngine Index` 通道没有开关:只出关键事实行(每轮扫描几条),不出逐决策
  的调试流量;`kbengine.jumpLog` 仍然只控制 `KBEngine Navigation` 通道。
- 若状态栏一直不动且 `KBEngine Index` 没有起扫行,多半是工作区没被识别为
  KBEngine 工程(先核对上文扫描根相关设置)。
- 工作区里包含 KBEngine 引擎仓本身时(比如打开引擎仓与 assets 的上层目录),
  引擎子树会自动剔出业务索引——按引擎身份锚(`<安装根>/res/server/kbengine_defaults.xml`,
  2026-11-24 语义,结构特征不认目录名)或 `kbengine.engineRoot` 设置识别,起扫行会标注
  (`已剔引擎仓子树 N 处`)。引擎侧语料走专用通道;只打开引擎仓时业务索引
  为空属于设计行为。
- 后台全量扫描按 4 文件一块解析,每块开始前核对交互冷却窗(新近的用户
  交互会把下一块最多顺延 50ms),大型首扫期间保持界面响应,不会冻结 UI。
