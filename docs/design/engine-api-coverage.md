# Engine API coverage gaps

**2026-12-15 · Baseline d62af9bd**. Eight roles export 502 role/name pairs and 123 distinct names. Of the 47 curated `KBE_SYMBOLS` entries, 45 match manifest names. The other two are the `KBEntity` compatibility alias and the `FixedDict` runtime model. **78 names lack curated entries**, spanning 379 role/name pairs.

**All 502 role-aware TypeScript lookups returned the manifest signatures**. The audit also checked membership in `filterKbeSymbols("", role)` and explicit re-exports in each `__init__.pyi`. Entries without curated descriptions still have signatures and generic role summaries. All 78 miss in the unqualified `getKbeSymbol(name)` path. Shared scripts must not inherit a union of all roles.

Scope is the top-level module exports in `typings/process-api.json`. This does not audit C++ completeness, class members, editor behavior or live Rust results. Rust embeds the same manifest in `crates/kode-server/src/python_process.rs`. A name match alone does not prove documentation quality or identical signatures.

## Coverage by role

| Role | Manifest | Curated | Uncurated | Missing in role lookup |
| --- | ---: | ---: | ---: | ---: |
| base | 102 | 38 | 64 | 0 |
| cell | 94 | 33 | 61 | 0 |
| bots | 36 | 14 | 22 | 0 |
| client | 34 | 14 | 20 | 0 |
| dbmgr | 68 | 6 | 62 | 0 |
| interfaces | 73 | 6 | 67 | 0 |
| logger | 28 | 6 | 22 | 0 |
| loginapp | 67 | 6 | 61 | 0 |

## Enrichment order

Review database callbacks, timers, file descriptors and `urlopen` overloads first, then resources, role operations and constants. Share descriptions by name while preserving role signatures. `executeRawDatabaseCommand` has three textual variants and each file descriptor registration function has two.

Each row pairs a name with one signature text. Repeated names denote role differences. Line breaks separate overloads.

## Functions (27)

| Name | Roles | Signature or declaration |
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
| `genUUID64` | All eight | `def genUUID64() -> int` |
| `getResFullPath` | All eight | `def getResFullPath(__res: str) -> str` |
| `hasRes` | All eight | `def hasRes(__res: str) -> bool` |
| `kbassert` | base, cell, bots, client | `def kbassert() -> None` |
| `listPathRes` | All eight | `def listPathRes(__path: str, __extension: Union[str, Sequence[str]]='*') -> Tuple[str, ...]` |
| `matchPath` | All eight | `def matchPath(__res: str) -> str` |
| `open` | All eight | `def open(__res: str, __mode: str='r') -> Union[IO[Any], TextIO, BinaryIO]` |
| `player` | bots, client | `def player() -> Union[Entity, None]` |
| `publish` | All eight | `def publish() -> int` |
| `registerReadFileDescriptor` | base, cell | `def registerReadFileDescriptor(__fileDescriptor: int, __callback: Callback) -> None` |
| `registerReadFileDescriptor` | dbmgr, interfaces, logger, loginapp | `def registerReadFileDescriptor(__fileDescriptor: int, __callback: FileDescriptorCallback) -> None` |
| `registerWriteFileDescriptor` | base, cell | `def registerWriteFileDescriptor(__fileDescriptor: int, __callback: Callback) -> None` |
| `registerWriteFileDescriptor` | dbmgr, interfaces, logger, loginapp | `def registerWriteFileDescriptor(__fileDescriptor: int, __callback: FileDescriptorCallback) -> None` |
| `scriptLogType` | All eight | `def scriptLogType(__logType: int) -> None` |
| `urlopen` | All eight | `def urlopen(__url: str) -> None`<br>`def urlopen(__url: str, __callback: Callable[[int, str, str, bool, str], Any]) -> None`<br>`def urlopen(__url: str, __callback: Callable[[int, str, str, bool, str], Any], __data: Union[bytes, Dict[str, str]]) -> None`<br>`def urlopen(__url: str, __callback: Callable[[int, str, str, bool, str], Any], __postData: bytes, __headers: Dict[str, str]) -> None` |

## Data and type aliases (3)

| Name | Roles | Signature or declaration |
| --- | --- | --- |
| `DatabaseCommandCallback` | interfaces | `DatabaseCommandCallback: TypeAlias = Callable[[DatabaseCommandResult, int \| None, int \| None, str \| None], Any]` |
| `DatabaseCommandResult` | interfaces | `DatabaseCommandResult: TypeAlias = list[list[str]] \| None` |
| `bots` | bots | `bots: PyBots` |

## Login, logging and control constants (9)

| Name | Roles | Signature or declaration |
| --- | --- | --- |
| `LOG_ON_ACCEPT` | base | `LOG_ON_ACCEPT: int` |
| `LOG_ON_REJECT` | base | `LOG_ON_REJECT: int` |
| `LOG_ON_WAIT_FOR_DESTROY` | base | `LOG_ON_WAIT_FOR_DESTROY: int` |
| `LOG_TYPE_DBG` | All eight | `LOG_TYPE_DBG: int` |
| `LOG_TYPE_ERR` | All eight | `LOG_TYPE_ERR: int` |
| `LOG_TYPE_INFO` | All eight | `LOG_TYPE_INFO: int` |
| `LOG_TYPE_NORMAL` | All eight | `LOG_TYPE_NORMAL: int` |
| `LOG_TYPE_WAR` | All eight | `LOG_TYPE_WAR: int` |
| `NEXT_ONLY` | base, cell, dbmgr, interfaces, logger, loginapp | `NEXT_ONLY: int` |

## Server result codes (39)

| Name | Roles | Signature or declaration |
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

## Reproducing the comparison

1. Extract explicit re-export aliases from each `typings/<role>/KBEngine/__init__.pyi` and compare both set differences against its role manifest.
2. Read the actual `KBE_SYMBOLS` export from `src/kbeModuleIndex.ts`. Subtract curated names from the union of manifest names. Group by name and signature and report the reverse difference separately.
3. Check role-specific candidates, signatures and unqualified lookups. Refresh counts after manifest or catalog changes and review additions and removals.

Back to [unified inference and value hints](./python-typings-strategy.md).
