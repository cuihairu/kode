# 引擎 API 覆盖差异

**2026-12-15 · 基线 d62af9bd**　八个进程共导出 502 个「角色与名称」组合，去重后 123 个名称。精选表 `KBE_SYMBOLS` 有 47 项，其中 45 个与进程清单同名，另有兼容别名 `KBEntity` 和运行时容器模型 `FixedDict`。剩余 **78 个名称缺少精选条目**，涉及 379 个角色与名称组合。

**指定进程时，502 项均能从 TypeScript 查询取得对应签名**。逐项调用 `getKbeSymbol(name, role)` 并在 `filterKbeSymbols("", role)` 中检查名称。每个角色的 `__init__.pyi` 显式再导出集合与清单一致。缺少精选条目时仍有进程签名，说明退为通用文案。未指定角色时，78 项均未命中 `getKbeSymbol(name)`。共享脚本不应获得所有进程的 API 并集。

范围限仓库 `typings/process-api.json` 的模块顶层名称。未检查引擎 C++ 是否还有未导出符号、类成员、真实编辑器显示或 Rust 运行结果。Rust 在 `crates/kode-server/src/python_process.rs` 嵌入同一清单。命中名称不等于说明完整或各角色签名相同。

## 按进程统计

| 角色 | 清单 | 精选命中 | 缺精选 | 有角色查询缺失 |
| --- | ---: | ---: | ---: | ---: |
| base | 102 | 38 | 64 | 0 |
| cell | 94 | 33 | 61 | 0 |
| bots | 36 | 14 | 22 | 0 |
| client | 34 | 14 | 20 | 0 |
| dbmgr | 68 | 6 | 62 | 0 |
| interfaces | 73 | 6 | 67 | 0 |
| logger | 28 | 6 | 22 | 0 |
| loginapp | 67 | 6 | 61 | 0 |

## 补齐顺序

先核对数据库回调、定时器、文件描述符和 `urlopen` 重载，再补资源、进程操作和常量说明。按角色读取真实签名，公共说明可以按名称共享。`executeRawDatabaseCommand` 有三种签名文本，两个注册文件描述符函数各有两种。不要将不同角色的回调强制统一。

下面每行对应一个名称和一种签名文本。同名多行表示角色差异，换行分隔同一角色的重载。

## 函数 (27)

| 名称 | 进程 | 签名或声明 |
| --- | --- | --- |
| `accountLoginResponse` | interfaces | `def accountLoginResponse(__commitName: str, __realAccountName: str, __extraDatas: bytes, __errorCode: int) -> None` |
| `addBots` | bots | `def addBots(__reqCreateAndLoginTotalCount: int, __reqCreateAndLoginTickCount: int=0, __reqCreateAndLoginTickTime: float=0.0) -> None` |
| `addTimer` | dbmgr, interfaces, logger, loginapp | `def addTimer(__initialOffset: float, __repeatOffset: float, __callbackObj: TimerCallback) -> int` |
| `callback` | bots, client | `def callback(__initialOffset: float, __callbackObj: Callable[[], Any]) -> int` |
| `cancelCallback` | bots, client | `def cancelCallback(__id: int) -> None` |
| `chargeResponse` | interfaces | `def chargeResponse(__orderID: str, __extraDatas: bytes, __errorCode: int) -> None` |
| `createAccountResponse` | interfaces | `def createAccountResponse(__commitName: str, __realAccountName: str, __extraDatas: bytes, __errorCode: int) -> None` |
| `debugTracing` | base, cell, dbmgr, interfaces, logger, loginapp | `def debugTracing() -> None` |
| `delTimer` | dbmgr, interfaces, logger, loginapp | `def delTimer(__id: int) -> int` |
| `deregisterReadFileDescriptor` | base, cell, dbmgr, interfaces, logger, loginapp | `def deregisterReadFileDescriptor(__fileDescriptor: int) -> None` |
| `deregisterWriteFileDescriptor` | base, cell, dbmgr, interfaces, logger, loginapp | `def deregisterWriteFileDescriptor(__fileDescriptor: int) -> None` |
| `disconnect` | bots, client | `def disconnect() -> None` |
| `executeRawDatabaseCommand` | base, cell | `def executeRawDatabaseCommand(__command: str, __callback: Union[Callback, None]=None, __threadID: int=0, __dbInterfaceName: str='default') -> None` |
| `executeRawDatabaseCommand` | dbmgr | `def executeRawDatabaseCommand(__command: str, __callback: Union[DatabaseCommandCallback, None]=None, __threadID: int=0, __dbInterfaceName: str='default') -> None` |
| `executeRawDatabaseCommand` | interfaces | `def executeRawDatabaseCommand(__command: str, __callback: DatabaseCommandCallback \| None=None, __threadID: int=0, __dbInterfaceName: str='default') -> None` |
| `fireEvent` | bots, client | `def fireEvent(__eventName: str, *args: Any) -> None` |
| `genUUID64` | 全部八个 | `def genUUID64() -> int` |
| `getResFullPath` | 全部八个 | `def getResFullPath(__res: str) -> str` |
| `hasRes` | 全部八个 | `def hasRes(__res: str) -> bool` |
| `kbassert` | base, cell, bots, client | `def kbassert() -> None` |
| `listPathRes` | 全部八个 | `def listPathRes(__path: str, __extension: Union[str, Sequence[str]]='*') -> Tuple[str, ...]` |
| `matchPath` | 全部八个 | `def matchPath(__res: str) -> str` |
| `open` | 全部八个 | `def open(__res: str, __mode: str='r') -> Union[IO[Any], TextIO, BinaryIO]` |
| `player` | bots, client | `def player() -> Union[Entity, None]` |
| `publish` | 全部八个 | `def publish() -> int` |
| `registerReadFileDescriptor` | base, cell | `def registerReadFileDescriptor(__fileDescriptor: int, __callback: Callback) -> None` |
| `registerReadFileDescriptor` | dbmgr, interfaces, logger, loginapp | `def registerReadFileDescriptor(__fileDescriptor: int, __callback: FileDescriptorCallback) -> None` |
| `registerWriteFileDescriptor` | base, cell | `def registerWriteFileDescriptor(__fileDescriptor: int, __callback: Callback) -> None` |
| `registerWriteFileDescriptor` | dbmgr, interfaces, logger, loginapp | `def registerWriteFileDescriptor(__fileDescriptor: int, __callback: FileDescriptorCallback) -> None` |
| `scriptLogType` | 全部八个 | `def scriptLogType(__logType: int) -> None` |
| `urlopen` | 全部八个 | `def urlopen(__url: str) -> None`<br>`def urlopen(__url: str, __callback: Callable[[int, str, str, bool, str], Any]) -> None`<br>`def urlopen(__url: str, __callback: Callable[[int, str, str, bool, str], Any], __data: Union[bytes, Dict[str, str]]) -> None`<br>`def urlopen(__url: str, __callback: Callable[[int, str, str, bool, str], Any], __postData: bytes, __headers: Dict[str, str]) -> None` |

## 数据对象与类型别名 (3)

| 名称 | 进程 | 签名或声明 |
| --- | --- | --- |
| `DatabaseCommandCallback` | interfaces | `DatabaseCommandCallback: TypeAlias = Callable[[DatabaseCommandResult, int \| None, int \| None, str \| None], Any]` |
| `DatabaseCommandResult` | interfaces | `DatabaseCommandResult: TypeAlias = list[list[str]] \| None` |
| `bots` | bots | `bots: PyBots` |

## 登录、日志与控制常量 (9)

| 名称 | 进程 | 签名或声明 |
| --- | --- | --- |
| `LOG_ON_ACCEPT` | base | `LOG_ON_ACCEPT: int` |
| `LOG_ON_REJECT` | base | `LOG_ON_REJECT: int` |
| `LOG_ON_WAIT_FOR_DESTROY` | base | `LOG_ON_WAIT_FOR_DESTROY: int` |
| `LOG_TYPE_DBG` | 全部八个 | `LOG_TYPE_DBG: int` |
| `LOG_TYPE_ERR` | 全部八个 | `LOG_TYPE_ERR: int` |
| `LOG_TYPE_INFO` | 全部八个 | `LOG_TYPE_INFO: int` |
| `LOG_TYPE_NORMAL` | 全部八个 | `LOG_TYPE_NORMAL: int` |
| `LOG_TYPE_WAR` | 全部八个 | `LOG_TYPE_WAR: int` |
| `NEXT_ONLY` | base, cell, dbmgr, interfaces, logger, loginapp | `NEXT_ONLY: int` |

## 服务器结果码 (39)

| 名称 | 进程 | 签名或声明 |
| --- | --- | --- |
| `SERVER_ERR_ACCOUNT_CREATE_FAILED` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_ACCOUNT_CREATE_FAILED: int = 7` |
| `SERVER_ERR_ACCOUNT_DEADLINE` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_ACCOUNT_DEADLINE: int = 16` |
| `SERVER_ERR_ACCOUNT_IS_ONLINE` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_ACCOUNT_IS_ONLINE: int = 10` |
| `SERVER_ERR_ACCOUNT_LOCK` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_ACCOUNT_LOCK: int = 15` |
| `SERVER_ERR_ACCOUNT_LOGIN_ANOTHER` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_ACCOUNT_LOGIN_ANOTHER: int = 9` |
| `SERVER_ERR_ACCOUNT_LOGIN_ANOTHER_SERVER` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_ACCOUNT_LOGIN_ANOTHER_SERVER: int = 37` |
| `SERVER_ERR_ACCOUNT_NOT_ACTIVATED` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_ACCOUNT_NOT_ACTIVATED: int = 17` |
| `SERVER_ERR_ACCOUNT_REGISTER_NOT_AVAILABLE` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_ACCOUNT_REGISTER_NOT_AVAILABLE: int = 21` |
| `SERVER_ERR_ACCOUNT_RESET_PASSWORD_NOT_AVAILABLE` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_ACCOUNT_RESET_PASSWORD_NOT_AVAILABLE: int = 36` |
| `SERVER_ERR_BUSY` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_BUSY: int = 8` |
| `SERVER_ERR_CANNOT_USE_MAIL` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_CANNOT_USE_MAIL: int = 22` |
| `SERVER_ERR_DB` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_DB: int = 24` |
| `SERVER_ERR_ENTITYDEFS_NOT_MATCH` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_ENTITYDEFS_NOT_MATCH: int = 12` |
| `SERVER_ERR_ILLEGAL_LOGIN` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_ILLEGAL_LOGIN: int = 3` |
| `SERVER_ERR_IN_SHUTTINGDOWN` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_IN_SHUTTINGDOWN: int = 13` |
| `SERVER_ERR_LOCAL_PROCESSING` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_LOCAL_PROCESSING: int = 35` |
| `SERVER_ERR_MAX` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_MAX: int = 38` |
| `SERVER_ERR_NAME` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_NAME: int = 5` |
| `SERVER_ERR_NAME_MAIL` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_NAME_MAIL: int = 14` |
| `SERVER_ERR_NAME_PASSWORD` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_NAME_PASSWORD: int = 4` |
| `SERVER_ERR_NOT_FOUND_ACCOUNT` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_NOT_FOUND_ACCOUNT: int = 23` |
| `SERVER_ERR_OP_FAILED` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_OP_FAILED: int = 19` |
| `SERVER_ERR_PASSWORD` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_PASSWORD: int = 6` |
| `SERVER_ERR_PROXY_DESTROYED` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_PROXY_DESTROYED: int = 11` |
| `SERVER_ERR_SRV_NO_READY` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_SRV_NO_READY: int = 1` |
| `SERVER_ERR_SRV_OVERLOAD` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_SRV_OVERLOAD: int = 2` |
| `SERVER_ERR_SRV_STARTING` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_SRV_STARTING: int = 20` |
| `SERVER_ERR_USER1` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_USER1: int = 25` |
| `SERVER_ERR_USER10` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_USER10: int = 34` |
| `SERVER_ERR_USER2` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_USER2: int = 26` |
| `SERVER_ERR_USER3` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_USER3: int = 27` |
| `SERVER_ERR_USER4` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_USER4: int = 28` |
| `SERVER_ERR_USER5` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_USER5: int = 29` |
| `SERVER_ERR_USER6` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_USER6: int = 30` |
| `SERVER_ERR_USER7` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_USER7: int = 31` |
| `SERVER_ERR_USER8` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_USER8: int = 32` |
| `SERVER_ERR_USER9` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_USER9: int = 33` |
| `SERVER_ERR_VERSION_NOT_MATCH` | base, cell, dbmgr, interfaces, loginapp | `SERVER_ERR_VERSION_NOT_MATCH: int = 18` |
| `SERVER_SUCCESS` | base, cell, dbmgr, interfaces, loginapp | `SERVER_SUCCESS: int = 0` |

## 复核方法

1. 读取八份 `typings/<role>/KBEngine/__init__.pyi`，提取显式导入的公开别名，与各角色清单双向差集比较。
2. 用 `src/kbeModuleIndex.ts` 的实际导出构造精选名称集合。以进程名称并集减去精选名称，按名称和签名分组。反向差集单列，避免误计别名。
3. 逐角色验证补全候选、查找签名及无角色查询。变更清单或精选表时重新生成统计，并核实新增和移除项。

返回[统一类型推导与配置值提示](./python-typings-strategy.md)。
