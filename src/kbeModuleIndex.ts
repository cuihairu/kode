// kbe module symbol index (batch 108, kbe.KBEntity navigation missing fix):
// User projects inherit built-in base classes as `class GameObject(kbe.KBEntity)`, but the kbe
// module symbols previously had no source -- kode had no built-in index, and the python extension only recognizes real import
// paths, so go-to-definition/completion all missed. This module provides kode's built-in
// kbe/KBEngine module symbol index (stub document jump source + completion table):
// - symbol face uses the KBEngine engine source typings package as sole source of truth (each entry carries
//   sourceFile:sourceLine; tests/kbeModuleIndex.test.ts engine-source conditional
//   cases verify each entry; when engine checkout is absent this case group skips, same semantics as hooks/metadata);
// - KBEntity is an alias entry provided by kode (aligns with project-side `kbe.KBEntity` base class convention,
//   entity points to engine Entity base class); honestly labeled in stub doc, not disguised as an engine native symbol;
// - pure module, does not import vscode; jump target handed as { scheme, path, line } to
//   languageProviders assembled into vscode.Location; stub content provided by extension.ts's
//   TextDocumentContentProvider keyed by scheme.

export const KBE_SCHEME = 'kbe-stub';
export const KBE_STUB_PATH = '/KBEngine.pyi';

import { processApiSymbols, PYTHON_PROCESSES, type PythonProcess } from './backend/pythonProcess';

export type KbeSymbolKind = 'class' | 'function' | 'variable';

export interface KbeSymbolEntry {
  name: string;
  kind: KbeSymbolKind;
  /** Signature shown in stub documents and completion details */
  signature: string;
  /** One-line description, Chinese (reused by stub docstring and completion documentation) */
  summary: string;
  /** One-line description, English (GEN-DEF-1d: bilingual mandatory, neither can be missing, TS build checks) */
  summaryEn: string;
  /** Anchor file within engine typings (relative to engine repo root) */
  sourceFile: string;
  /** class/def declaration line within engine typings (1-based) */
  sourceLine: number;
  /** Official symbol name kode alias entry points to (KBEntity -> Entity) */
  aliasOf?: string;
  /**
   * C++ class name when the Python-exposed name != C++ class name (e.g. Vector3 -> ScriptVector3).
   * Engine source anchor re-validation matches the `class <cppClassName>` declaration line by this name.
   */
  cppClassName?: string;
  /**
   * KB-VER-002 version tier attribution: official 3.7.3 baseline / fork 3.12+ new / pending evidence.
   * Default (omitted) = baseline -- 3.7.3 baseline. Non-baseline entries must be explicitly labeled; the basis
   * is the "3.7 source material vs fork 3.12 deviations" table in each api-*.md,
   * no re-labeling by guesswork.
   */
  version?: EngineApiVersion;
  /** API-PARAM-HOVER-001: parameter-level docs (cover create-entity family first, other symbols later in batches). */
  params?: KbeParamDoc[];
  /** API-PARAM-HOVER-001: return value docs. */
  returns?: KbeReturnsDoc;
}

/**
 * API-PARAM-HOVER-001: parameter-level docs. Description extracted only from docs/knowledge corpus
 * (create-entity family = api-baseapp.md section 2); where corpus lacks it, honestly write "not documented by engine";
 * no invented semantics.
 */
export interface KbeParamDoc {
  name: string;
  /** Parameter description, Chinese */
  description: string;
  /** Parameter description, English (GEN-DEF-1d bilingual discipline, neither may be missing) */
  descriptionEn: string;
  /** Signature carries default value (optional parameter). */
  optional: boolean;
}

/** API-PARAM-HOVER-001: return value docs (includes entity type hint layer). */
export interface KbeReturnsDoc {
  /** Return type text (same source as signature tail). */
  type: string;
  description: string;
  descriptionEn: string;
  /**
   * true = object produced/delivered by callback of this function is the runtime entity class named by the entityType parameter
   * (create-entity family); the hover return section attaches the entityType -> runtime class mapping based on this
   * (mapping comes from workspace entities.xml registry + scripts class table; missing class file honestly marked
   * not-found, not fabricated).
   */
  entityTypeHint?: boolean;
}

/** Three-tier values of KB-VER-002 version tier labeling (see KbeSymbolEntry.version) */
export type EngineApiVersion = 'baseline' | 'fork' | 'pending';

const COMMON_STUB = 'typings/_KBEngine_common.pyi';
const BASEAPP_STUB = 'typings/_KBEngine_baseapp.pyi';
const CELLAPP_STUB = 'typings/_KBEngine_cellapp.pyi';

// -- API-PARAM-HOVER-001: create-entity family parameter docs (corpus = docs/knowledge/
// api-baseapp.md section 2 extracted entry by entry: shared params convention, each callback parameter, dbID/baseMB semantics;
// no invented semantics) --
const PARAM_ENTITY_TYPE: KbeParamDoc = {
  name: 'entityType',
  description: '实体类型名(entities.xml 注册名);本函数创建/交付的对象即该类型的运行时实体类。',
  descriptionEn: 'Entity type name (as registered in entities.xml); the created/delivered object is that type\'s runtime entity class.',
  optional: false
};
const PARAM_PROPS_DICT: KbeParamDoc = {
  name: 'params',
  description: '属性初始化字典:键初始化 base 属性;指名 cell 属性的键被路由进实体的 cellData,cell 实体创建时才生效;未指定的属性保持 .def 默认值。',
  descriptionEn: 'Property-initialization dict: keys initialize base properties; keys naming cell properties are routed into the entity\'s cellData and only take effect when the cell entity is later created; unspecified properties keep their .def defaults.',
  optional: true
};
const PARAM_CALLBACK_ENTITYCALL: KbeParamDoc = {
  name: 'callback',
  description: '完成回调,形如 callback(entityCall | None)。',
  descriptionEn: 'Completion callback: callback(entityCall | None).',
  optional: true
};
const PARAM_BASE_MB: KbeParamDoc = {
  name: 'baseMB',
  description: '目标 base 实体的 EntityCall;创建被钉在该 EntityCall 所在的 baseapp。',
  descriptionEn: 'EntityCall of the target base entity; creation is pinned to the baseapp owning it.',
  optional: false
};
const PARAM_DB_ID: KbeParamDoc = {
  name: 'dbID',
  description: '数据库中归档实体的 ID。',
  descriptionEn: 'Database ID of the archived entity.',
  optional: false
};
const PARAM_CALLBACK_DBID_LOAD: KbeParamDoc = {
  name: 'callback',
  description: '回调形如 (baseRef, databaseID, wasActive);失败时 (None, 0, False)。',
  descriptionEn: 'Callback: (baseRef, databaseID, wasActive); on failure (None, 0, False).',
  optional: true
};
const PARAM_DB_INTERFACE: KbeParamDoc = {
  name: 'dbInterfaceName',
  description: '数据库接口名(默认 "default")。',
  descriptionEn: 'Database interface name (defaults to "default").',
  optional: true
};

export const KBE_SYMBOLS: KbeSymbolEntry[] = [
  {
    name: 'KBEntity',
    kind: 'class',
    signature: 'class KBEntity(Entity)',
    summary:
      'kode 内置别名:对齐项目侧 `kbe.KBEntity` 基类习惯,实体指向引擎 Entity 基类(非引擎原生符号)。' +
      '实体脚本继承它即可获得 id/className/cell/base 等实体属性与生命周期钩子。',
    summaryEn: 'kode built-in alias: aligns with the project-side `kbe.KBEntity` base-class convention, pointing entities at the engine Entity base (not an engine-native symbol). Inheriting from it in an entity script gives id/className/cell/base attributes and lifecycle hooks.',
    sourceFile: COMMON_STUB,
    sourceLine: 67,
    aliasOf: 'Entity'
  },
  {
    name: 'Entity',
    kind: 'class',
    signature: 'class Entity',
    summary:
      '引擎实体基类(baseapp/cellapp 侧实体脚本基类):id/className/client/cell/base/databaseID 属性与 ' +
      'addTimer/destroy 等实体方法,以及 onDestroy 等生命周期钩子。',
    summaryEn: 'Engine entity base class (base class for entity scripts on baseapp/cellapp): id/className/client/cell/base/databaseID attributes, entity methods like addTimer/destroy, and lifecycle hooks like onDestroy.',
    sourceFile: COMMON_STUB,
    sourceLine: 67
  },
  {
    name: 'Proxy',
    kind: 'class',
    signature: 'class Proxy(Entity)',
    summary: '账号代理实体基类,携带 __ACCOUNT_NAME__/__ACCOUNT_PASSWORD__ 协议字段。',
    summaryEn: 'Base class for account proxy entities, carrying the __ACCOUNT_NAME__/__ACCOUNT_PASSWORD__ protocol fields.',
    sourceFile: COMMON_STUB,
    sourceLine: 204
  },
  {
    name: 'Space',
    kind: 'class',
    signature: 'class Space(Entity)',
    summary: '空间实体基类。',
    summaryEn: 'Base class for space entities.',
    sourceFile: COMMON_STUB,
    sourceLine: 224
  },
  {
    name: 'EntityComponent',
    kind: 'class',
    signature: 'class EntityComponent',
    summary: '实体组件基类:client/cell/base EntityCall 引用与实体生命周期钩子。',
    summaryEn: 'Base class for entity components: client/cell/base EntityCall references and entity lifecycle hooks.',
    sourceFile: COMMON_STUB,
    sourceLine: 227
  },
  {
    name: 'Entities',
    kind: 'class',
    signature: 'class Entities(Dict[int, Entity])',
    summary: '实体表:entityID → Entity 映射。',
    summaryEn: 'Entity table: entityID → Entity mapping.',
    sourceFile: COMMON_STUB,
    sourceLine: 240
  },
  {
    name: 'GlobalDataClient',
    kind: 'class',
    signature: 'class GlobalDataClient(Dict[str, Any])',
    summary: '全局数据广播客户端:Dict[str, Any] 映射面,写入即向相关进程广播,' +
      '并触发入口脚本 onGlobalData/onGlobalDataDel 回调。',
    summaryEn: 'Global-data broadcast client: a Dict[str, Any] mapping face whose writes ' +
      'broadcast to the relevant processes and fire the entry-script onGlobalData / onGlobalDataDel callbacks.',
    sourceFile: COMMON_STUB,
    sourceLine: 64,
    cppClassName: 'GlobalDataClient'
  },
  {
    name: 'EntityCall',
    kind: 'class',
    signature: 'class EntityCall',
    summary: '实体远程调用句柄基类:getComponent 取组件 EntityCall。',
    summaryEn: 'Base class for entity remote-call handles: getComponent returns a component EntityCall.',
    sourceFile: COMMON_STUB,
    sourceLine: 32
  },



  {
    name: 'EntityComponentCall',
    kind: 'class',
    signature: 'class EntityComponentCall(EntityCall)',
    summary: '实体组件远程调用句柄。',
    summaryEn: 'Entity component remote-call handle.',
    sourceFile: COMMON_STUB,
    sourceLine: 43
  },
  {
    name: 'MemoryStream',
    kind: 'class',
    signature: 'class MemoryStream',
    summary: '二进制流:append/pop 按 dataType 读写,常用于自定义协议打包。',
    summaryEn: 'Binary stream: append/pop read-write by dataType, commonly used for custom protocol packing.',
    sourceFile: COMMON_STUB,
    sourceLine: 45,
    // KB-VER-002: api-baseapp.md deviation table actual-tested baseapp (EntityApp) registration chain
    // lacks this constructor; only PythonApp toolchain registers it (python_app.cpp:271 present,
    // entity_app.h:407-453 absent) -- runtime attribution pending evidence.
    version: 'pending'
  },
  {
    name: 'DatabaseCommandResult',
    kind: 'variable',
    signature: 'DatabaseCommandResult: TypeAlias = list[list[str]] | None',
    summary: '数据库命令回调的结果字段类型别名：二维行列表或 None。引擎运行时的结果单元可能是 bytes，需按接口数据解码。',
    summaryEn: 'Type alias for a database callback result: a two-dimensional row list or None. Runtime result cells may be bytes and should be decoded according to the API data.',
    sourceFile: 'typings/_KBEngine_interfaces.pyi',
    sourceLine: 9
  },
  {
    name: 'DatabaseCommandCallback',
    kind: 'variable',
    signature: 'DatabaseCommandCallback: TypeAlias = Callable[[DatabaseCommandResult, int | None, int | None, str | None], Any]',
    summary: '数据库命令完成回调类型，参数依次为结果、受影响行数、插入 ID 和错误文本；具体值按结果形态可为 None。',
    summaryEn: 'Callback type for database command completion. Arguments are result, affected-row count, insert ID, and error text; values may be None for result shapes where they do not apply.',
    sourceFile: 'typings/_KBEngine_interfaces.pyi',
    sourceLine: 10
  },
  {
    name: 'address',
    kind: 'function',
    signature: 'def address() -> Address',
    summary: '当前组件进程的监听地址。',
    summaryEn: 'Listen address of the current component process.',
    sourceFile: BASEAPP_STUB,
    sourceLine: 21
  },
  {
    name: 'time',
    kind: 'function',
    signature: 'def time() -> int',
    summary: '引擎游戏时间(秒,游戏节拍)。',
    summaryEn: 'Engine game time (seconds, game tick).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 22
  },
  {
    name: 'isShuttingDown',
    kind: 'function',
    signature: 'def isShuttingDown() -> bool',
    summary: '进程是否正在关闭。',
    summaryEn: 'Whether the process is shutting down.',
    sourceFile: BASEAPP_STUB,
    sourceLine: 23
  },
  {
    name: 'getWatcher',
    kind: 'function',
    signature: 'def getWatcher(path: str) -> WatcherValue',
    summary: '读取 watcher 指标值(监控面板数据源同款)。',
    summaryEn: 'Read a watcher metric value (same data source as the monitoring panel).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 24
  },
  {
    name: 'getWatcherDir',
    kind: 'function',
    signature: 'def getWatcherDir(path: str) -> Tuple[str, ...]',
    summary: '列出 watcher 目录下的组件/路径。',
    summaryEn: 'List components/paths under a watcher directory.',
    sourceFile: BASEAPP_STUB,
    sourceLine: 25
  },
  {
    name: 'addWatcher',
    kind: 'function',
    signature: 'def addWatcher(path: str, dataType: str, getFunction: Callable[[], WatcherValue]) -> None',
    summary: '注册自定义 watcher 指标。',
    summaryEn: 'Register a custom watcher metric.',
    sourceFile: BASEAPP_STUB,
    sourceLine: 26
  },
  {
    name: 'delWatcher',
    kind: 'function',
    signature: 'def delWatcher(path: str) -> None',
    summary: '注销自定义 watcher 指标。',
    summaryEn: 'Unregister a custom watcher metric.',
    sourceFile: BASEAPP_STUB,
    sourceLine: 31
  },
  {
    name: 'setAppFlags',
    kind: 'function',
    signature: 'def setAppFlags(flags: int) -> None',
    summary: '设置进程 flags 位。',
    summaryEn: 'Set process flags bits.',
    sourceFile: BASEAPP_STUB,
    sourceLine: 32
  },
  {
    name: 'getAppFlags',
    kind: 'function',
    signature: 'def getAppFlags() -> int',
    summary: '读取进程 flags 位。',
    summaryEn: 'Read process flags bits.',
    sourceFile: BASEAPP_STUB,
    sourceLine: 33
  },
  {
    name: 'reloadScript',
    kind: 'function',
    signature: 'def reloadScript(fullReload: bool = False) -> None',
    summary: '热更脚本(与 kode 热更新支持面板同一入口)。',
    summaryEn: 'Hot-reload scripts (same entry as the kode hot-update support panel).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 34
  },
  {
    name: 'quantumPassedPercent',
    kind: 'function',
    signature: 'def quantumPassedPercent() -> int',
    summary: '当前时间片推进百分比。',
    summaryEn: 'Current time-slice advancement percentage.',
    sourceFile: BASEAPP_STUB,
    sourceLine: 35
  },
  {
    name: 'createEntity',
    kind: 'function',
    signature: 'def createEntity(entityType: str, params: Union[Dict[str, Any], None] = None) -> Union[Entity, None]',
    summary: '本地创建实体(同步返回)。',
    summaryEn: 'Create an entity locally (returns synchronously).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 36,
    params: [PARAM_ENTITY_TYPE, PARAM_PROPS_DICT],
    returns: {
      type: 'Union[Entity, None]',
      description: '同步返回新实体的直接对象(无回调、无往返);与 createEntityLocally 同一处理器(baseapp.cpp:431-432)。',
      descriptionEn: 'Returns the direct entity object synchronously (no callback, no round trip); same handler as createEntityLocally (baseapp.cpp:431-432).',
      entityTypeHint: true
    }
  },
  {
    name: 'createEntityLocally',
    kind: 'function',
    signature: 'def createEntityLocally(entityType: str, params: Union[Dict[str, Any], None] = None) -> Union[Entity, None]',
    summary: '在本进程创建实体(同步返回)。',
    summaryEn: 'Create an entity in this process (returns synchronously).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 40,
    params: [PARAM_ENTITY_TYPE, PARAM_PROPS_DICT],
    returns: {
      type: 'Union[Entity, None]',
      description: '同步返回直接实体对象。需要自管生命周期(control destroy 时机)或访问 EntityCall 未暴露的属性时用它;部分 API 要求直接引用(如 Proxy.giveClientTo)。',
      descriptionEn: 'Returns the direct entity object synchronously. Use it when you must manage the life cycle (control when destroy happens) or touch attributes not exposed through EntityCall; some APIs require a direct reference (e.g. Proxy.giveClientTo).',
      entityTypeHint: true
    }
  },
  {
    name: 'createEntityAnywhere',
    kind: 'function',
    signature: 'def createEntityAnywhere(entityType: str, params: Union[Dict[str, Any], None] = None, callback: Union[Callback, None] = None) -> None',
    summary: '在任意合适进程创建实体(回调返回)。',
    summaryEn: 'Create an entity in any suitable process (returns via callback).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 44,
    params: [PARAM_ENTITY_TYPE, PARAM_PROPS_DICT, PARAM_CALLBACK_ENTITYCALL],
    returns: {
      type: 'None',
      description: '本函数无返回值;实体经回调的 entityCall 交付,由 baseappmgr 选定合适的 baseapp(负载均衡上优选本函数)。',
      descriptionEn: 'No return value; the entity is delivered via the callback\'s entityCall, with baseappmgr picking a suitable baseapp (prefer this over createEntityLocally for load balancing).',
      entityTypeHint: true
    }
  },
  {
    name: 'createEntityRemotely',
    kind: 'function',
    signature: 'def createEntityRemotely(entityType: str, baseMB: EntityCall, params: Union[Dict[str, Any], None] = None, callback: Union[Callback, None] = None) -> None',
    summary: '在指定 base 实体所在进程创建实体(回调返回)。',
    summaryEn: 'Create an entity in the process hosting a specified base entity (returns via callback).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 49,
    params: [PARAM_ENTITY_TYPE, PARAM_BASE_MB, PARAM_PROPS_DICT, PARAM_CALLBACK_ENTITYCALL],
    returns: {
      type: 'None',
      description: '本函数无返回值;实体经回调的 entityCall 交付,创建钉在 baseMB 所在的 baseapp(与 createEntityAnywhere 同形,仅目标被钉定)。',
      descriptionEn: 'No return value; the entity is delivered via the callback\'s entityCall, pinned to the baseapp owning baseMB (like createEntityAnywhere but pinned).',
      entityTypeHint: true
    }
  },
  {
    name: 'createEntityFromDBID',
    kind: 'function',
    signature: 'def createEntityFromDBID(entityType: str, dbID: int, callback: Union[Callback, None] = None, dbInterfaceName: str = "default") -> None',
    summary: '按数据库 ID 创建实体(回调返回)。',
    summaryEn: 'Create an entity by database ID (returns via callback).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 55,
    params: [PARAM_ENTITY_TYPE, PARAM_DB_ID, PARAM_CALLBACK_DBID_LOAD, PARAM_DB_INTERFACE],
    returns: {
      type: 'None',
      description: '本函数无返回值;从数据库装载归档实体到本 baseapp,经回调 (baseRef, databaseID, wasActive) 交付;实体已被检出时回调收到既有实体的引用。',
      descriptionEn: 'No return value; loads the archived entity from the database onto this baseapp, delivered via callback (baseRef, databaseID, wasActive); if already checked out, the callback receives a reference to the existing entity.',
      entityTypeHint: true
    }
  },
  {
    name: 'createEntityAnywhereFromDBID',
    kind: 'function',
    signature: 'def createEntityAnywhereFromDBID(entityType: str, dbID: int, callback: Union[Callback, None] = None, dbInterfaceName: str = "default") -> None',
    summary: '按数据库 ID 在任意进程创建实体(回调返回)。',
    summaryEn: 'Create an entity by database ID in any process (returns via callback).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 61,
    params: [PARAM_ENTITY_TYPE, PARAM_DB_ID, PARAM_CALLBACK_DBID_LOAD, PARAM_DB_INTERFACE],
    returns: {
      type: 'None',
      description: '本函数无返回值;与 createEntityFromDBID 同形,但由 baseappmgr 选定目标 baseapp。',
      descriptionEn: 'No return value; same as createEntityFromDBID but baseappmgr chooses the target baseapp.',
      entityTypeHint: true
    }
  },
  {
    name: 'createEntityRemotelyFromDBID',
    kind: 'function',
    signature: 'def createEntityRemotelyFromDBID(entityType: str, dbID: int, baseMB: EntityCall, callback: Union[Callback, None] = None, dbInterfaceName: str = "default") -> None',
    summary: '按数据库 ID 在指定 base 实体所在进程创建实体(回调返回)。',
    summaryEn: 'Create an entity by database ID in the process hosting a specified base entity (returns via callback).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 67,
    params: [PARAM_ENTITY_TYPE, PARAM_DB_ID, PARAM_BASE_MB, PARAM_CALLBACK_DBID_LOAD, PARAM_DB_INTERFACE],
    returns: {
      type: 'None',
      description: '本函数无返回值;从数据库装载到 baseMB 所在的 baseapp,回调形同 (baseRef, databaseID, wasActive)。',
      descriptionEn: 'No return value; loads from the database onto the baseapp owning baseMB, callback shaped (baseRef, databaseID, wasActive).',
      entityTypeHint: true
    }
  },
  {
    name: 'charge',
    kind: 'function',
    signature: 'def charge(ordersID: str, dbID: int, byteDatas: bytes, pycallback: Union[Callback, None] = None) -> None',
    summary: '提交计费订单(回调返回计费结果)。',
    summaryEn: 'Submit a billing order (returns the billing result via callback).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 75
  },
  {
    name: 'executeRawDatabaseCommand',
    kind: 'function',
    signature: "def executeRawDatabaseCommand(__command: str, __callback: Union[Callback, None]=None, __threadID: int=0, __dbInterfaceName: str='default') -> None",
    summary: '经 dbmgr 执行原始数据库命令并通过回调返回结果。直接 SQL 修改实体数据可能被后续实体归档覆盖；实体数据优先使用实体数据库 API。',
    summaryEn: 'Execute a raw database command through dbmgr and receive its result through a callback. Direct SQL edits to entity data may be overwritten by a later entity archive; prefer the entity database API for entity data.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 280
  },
  {
    name: 'registerReadFileDescriptor',
    kind: 'function',
    signature: 'def registerReadFileDescriptor(fileDescriptor: int, callback: Callback) -> None',
    summary: '将文件描述符注册到引擎网络分发器；可读时调用回调并传入该描述符。',
    summaryEn: 'Register a file descriptor with the engine network dispatcher; the callback receives that descriptor when it becomes readable.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 272
  },
  {
    name: 'registerWriteFileDescriptor',
    kind: 'function',
    signature: 'def registerWriteFileDescriptor(fileDescriptor: int, callback: Callback) -> None',
    summary: '将文件描述符注册到引擎网络分发器；可写时调用回调并传入该描述符。',
    summaryEn: 'Register a file descriptor with the engine network dispatcher; the callback receives that descriptor when it becomes writable.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 275
  },
  {
    name: 'deregisterReadFileDescriptor',
    kind: 'function',
    signature: 'def deregisterReadFileDescriptor(fileDescriptor: int) -> None',
    summary: '从引擎网络分发器注销文件描述符的可读通知。',
    summaryEn: 'Remove read notifications for a file descriptor from the engine network dispatcher.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 278
  },
  {
    name: 'deregisterWriteFileDescriptor',
    kind: 'function',
    signature: 'def deregisterWriteFileDescriptor(fileDescriptor: int) -> None',
    summary: '从引擎网络分发器注销文件描述符的可写通知。',
    summaryEn: 'Remove write notifications for a file descriptor from the engine network dispatcher.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 279
  },
  {
    name: 'urlopen',
    kind: 'function',
    signature: 'def urlopen(url: str, callback: Union[Callback, None] = None, postData: Union[bytes, None] = None, headers: Union[Dict[str, str], None] = None) -> None',
    summary: '异步发送 HTTP/HTTPS 请求；回调参数为状态码、响应数据、响应头、成功标记和最终 URL。提供 postData 时发送 POST，可附加请求头。',
    summaryEn: 'Send an HTTP/HTTPS request asynchronously. The callback receives status code, response data, response headers, success flag, and final URL. Supplying postData sends POST; custom request headers are supported.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 303
  },
  {
    name: 'addTimer',
    kind: 'function',
    signature: 'def addTimer(initialOffset: float, repeatOffset: float, callbackObj: TimerCallback) -> int',
    summary: '注册一次性或重复的进程级定时器并返回 timer ID；回调接收 timer ID。仅在接口清单列出的服务进程提供。',
    summaryEn: 'Register a one-shot or repeating process-level timer and return its timer ID; the callback receives the timer ID. Available only in the server roles listed in the process catalog.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 267
  },
  {
    name: 'delTimer',
    kind: 'function',
    signature: 'def delTimer(id: int) -> int',
    summary: '按 `addTimer` 返回的 timer ID 注销进程级定时器；返回整数状态。',
    summaryEn: 'Cancel a process-level timer by the ID returned from `addTimer`; returns an integer status.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 271
  },
  {
    name: 'callback',
    kind: 'function',
    signature: 'def callback(initialOffset: float, callbackObj: Callable[[], Any]) -> int',
    summary: '在 bots/client 脚本中注册无参数回调并返回 callback ID；初始延迟和重复间隔由 initialOffset 指定。',
    summaryEn: 'Register a no-argument callback in bots/client scripts and return its callback ID; initialOffset controls its delay and repeat interval.',
    sourceFile: 'typings/_KBEngine_bots.pyi',
    sourceLine: 79
  },
  {
    name: 'cancelCallback',
    kind: 'function',
    signature: 'def cancelCallback(id: int) -> None',
    summary: '按 `callback` 返回的 callback ID 取消 bots/client 回调。',
    summaryEn: 'Cancel a bots/client callback by the ID returned from `callback`.',
    sourceFile: 'typings/_KBEngine_bots.pyi',
    sourceLine: 82
  },
  {
    name: 'getResFullPath',
    kind: 'function',
    signature: 'def getResFullPath(__res: str) -> str',
    summary: '在 KBE_RES_PATH 中解析资源路径；找不到资源时返回 None，虽然桩签名标为 str。',
    summaryEn: 'Resolve a resource path through KBE_RES_PATH; returns None when no resource matches, although the stub signature is str.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 258
  },
  {
    name: 'hasRes',
    kind: 'function',
    signature: 'def hasRes(__res: str) -> bool',
    summary: '检查资源路径是否能在 KBE_RES_PATH 中匹配到文件。',
    summaryEn: 'Check whether a resource path resolves to a file through KBE_RES_PATH.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 259
  },
  {
    name: 'listPathRes',
    kind: 'function',
    signature: "def listPathRes(__path: str, __extension: Union[str, Sequence[str]]='*') -> Tuple[str, ...]",
    summary: '列出资源目录下符合扩展名过滤条件的资源路径；扩展名可用字符串或字符串序列。',
    summaryEn: 'List resource paths under a resource directory, filtered by extension; the extension may be a string or a sequence of strings.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 260
  },
  {
    name: 'matchPath',
    kind: 'function',
    signature: 'def matchPath(__res: str) -> str',
    summary: '将相对资源路径映射到第一个匹配的资源根；无匹配时原样返回输入路径。',
    summaryEn: 'Map a relative resource path to the first matching resource root; return the input path unchanged when none matches.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 261
  },
  {
    name: 'open',
    kind: 'function',
    signature: "def open(__res: str, __mode: str='r') -> Union[IO[Any], TextIO, BinaryIO]",
    summary: '按引擎资源路径规则打开文件；仅支持资源名和 mode 两个参数，不提供 Python 内置 open 的 encoding 参数。',
    summaryEn: 'Open a file using engine resource-path rules. The API takes only the resource name and mode; it does not expose Python built-in open’s encoding argument.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 287
  },
  {
    name: 'bots',
    kind: 'variable',
    signature: 'bots: PyBots',
    summary: 'bots 进程中的全局机器人注册表对象，提供已连接 ClientObject 集合。',
    summaryEn: 'Global bot registry object in the bots process, exposing its connected ClientObject collection.',
    sourceFile: 'typings/_KBEngine_bots.pyi',
    sourceLine: 98
  },
  {
    name: 'addBots',
    kind: 'function',
    signature: 'def addBots(__reqCreateAndLoginTotalCount: int, __reqCreateAndLoginTickCount: int=0, __reqCreateAndLoginTickTime: float=0.0) -> None',
    summary: '向 bots 进程累计提交创建和登录客户端的请求；实际创建由定时器分批执行，返回 None。',
    summaryEn: 'Accumulate a request for the bots process to create and log in clients; actual creation is rate-limited in timer batches. Returns None.',
    sourceFile: 'typings/_KBEngine_bots.pyi',
    sourceLine: 100
  },
  {
    name: 'accountLoginResponse',
    kind: 'function',
    signature: 'def accountLoginResponse(commitName: str, realAccountName: str, extraDatas: bytes, errorCode: int) -> None',
    summary: '提交第三方账号登录校验结果；参数依次为请求 commitName、映射后的真实账号名、附加字节数据和错误码。该接口会转发 extraDatas。',
    summaryEn: 'Submit the third-party account-login verdict. Arguments are request commitName, mapped real account name, extra bytes, and error code. This endpoint forwards extraDatas.',
    sourceFile: 'typings/_KBEngine_interfaces.pyi',
    sourceLine: 14
  },
  {
    name: 'createAccountResponse',
    kind: 'function',
    signature: 'def createAccountResponse(commitName: str, realAccountName: str, extraDatas: bytes, errorCode: int) -> None',
    summary: '提交第三方账号创建结果；参数顺序与 accountLoginResponse 相同。当前引擎实现接受 extraDatas，但不会转发它。',
    summaryEn: 'Submit the third-party account-creation verdict. Arguments follow the same order as accountLoginResponse. The engine accepts extraDatas but does not forward it.',
    sourceFile: 'typings/_KBEngine_interfaces.pyi',
    sourceLine: 17
  },
  {
    name: 'chargeResponse',
    kind: 'function',
    signature: 'def chargeResponse(orderID: str, extraDatas: bytes, errorCode: int) -> None',
    summary: '提交订单计费校验结果；参数依次为订单 ID、附加字节数据和错误码，错误码需小于 SERVER_ERR_MAX。',
    summaryEn: 'Submit the billing verdict for an order. Arguments are order ID, extra bytes, and error code; the code must be below SERVER_ERR_MAX.',
    sourceFile: 'typings/_KBEngine_interfaces.pyi',
    sourceLine: 20
  },
  {
    name: 'fireEvent',
    kind: 'function',
    signature: 'def fireEvent(__eventName: str, *args: Any) -> None',
    summary: 'bots/client 模块事件发送函数；首参为事件名，事件负载按引擎接口使用字符串。',
    summaryEn: 'bots/client module event dispatch; the first argument is the event name and the event payload uses a string as required by the engine API.',
    sourceFile: 'typings/_KBEngine_bots.pyi',
    sourceLine: 51
  },
  {
    name: 'player',
    kind: 'function',
    signature: 'def player() -> Union[Entity, None]',
    summary: '返回当前受控实体；尚无受控实体时返回 None。',
    summaryEn: 'Return the currently controlled entity, or None when there is no controlled entity.',
    sourceFile: 'typings/_KBEngine_bots.pyi',
    sourceLine: 77
  },
  {
    name: 'disconnect',
    kind: 'function',
    signature: 'def disconnect() -> None',
    summary: '断开当前 bots/client 客户端连接。',
    summaryEn: 'Disconnect the current bots/client connection.',
    sourceFile: 'typings/_KBEngine_bots.pyi',
    sourceLine: 85
  },
  {
    name: 'debugTracing',
    kind: 'function',
    signature: 'def debugTracing() -> None',
    summary: '打印引擎跟踪的扩展对象计数；进程干净退出时计数非零可提示包装对象泄漏。',
    summaryEn: 'Print engine-tracked extended-object counters; non-zero counts at clean shutdown can indicate leaked wrapped objects.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 263
  },
  {
    name: 'genUUID64',
    kind: 'function',
    signature: 'def genUUID64() -> int',
    summary: '生成 64 位唯一 ID；跨进程唯一性依赖有效的组件全局序号。',
    summaryEn: 'Generate a 64-bit ID; cross-process uniqueness depends on a valid component global order.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 264
  },
  {
    name: 'kbassert',
    kind: 'function',
    signature: 'def kbassert() -> None',
    summary: '客户端与 base/cell 实体应用注册的调试断言钩子；不在 thin server roles 注册。',
    summaryEn: 'Debug assertion hook registered on client and base/cell entity applications; it is absent from thin server roles.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 291
  },
  {
    name: 'publish',
    kind: 'function',
    signature: 'def publish() -> int',
    summary: '返回当前引擎进程的发布模式标记：0 为 debug，1 为 release。',
    summaryEn: 'Return the current engine process publish-mode flag: 0 for debug and 1 for release.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 256
  },
  {
    name: 'scriptLogType',
    kind: 'function',
    signature: 'def scriptLogType(logType: int) -> None',
    summary: '设置脚本 print 输出使用的日志级别；logType 应为 LOG_TYPE_* 常量之一。',
    summaryEn: 'Set the log level used for script print output; logType should be one of the LOG_TYPE_* constants.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 257
  },
  {
    name: 'LOG_ON_ACCEPT',
    kind: 'variable',
    signature: 'LOG_ON_ACCEPT: int',
    summary: 'Proxy.onLogOnAttempt 返回值 1：允许新登录接管账号并替换旧连接。',
    summaryEn: 'Return value 1 for Proxy.onLogOnAttempt: accept the new login and replace the existing connection.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 244
  },
  {
    name: 'LOG_ON_REJECT',
    kind: 'variable',
    signature: 'LOG_ON_REJECT: int',
    summary: 'Proxy.onLogOnAttempt 返回值 0：拒绝新的重复登录并保留当前连接。',
    summaryEn: 'Return value 0 for Proxy.onLogOnAttempt: reject the duplicate login and keep the current connection.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 245
  },
  {
    name: 'LOG_ON_WAIT_FOR_DESTROY',
    kind: 'variable',
    signature: 'LOG_ON_WAIT_FOR_DESTROY: int',
    summary: 'Proxy.onLogOnAttempt 的值 2；当前 fork 的处理分支与默认拒绝同支，实际不会独立排队等待销毁。',
    summaryEn: 'Value 2 for Proxy.onLogOnAttempt. In the current fork its branch falls through to the same handling as the default rejection; it does not queue a separate wait-for-destroy flow.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 246
  },
  {
    name: 'LOG_TYPE_NORMAL',
    kind: 'variable',
    signature: 'LOG_TYPE_NORMAL: int',
    summary: '传给 scriptLogType 的普通脚本输出日志级别。',
    summaryEn: 'Normal script-output log level accepted by scriptLogType.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 247
  },
  {
    name: 'LOG_TYPE_INFO',
    kind: 'variable',
    signature: 'LOG_TYPE_INFO: int',
    summary: '传给 scriptLogType 的信息级脚本输出日志级别。',
    summaryEn: 'Informational script-output log level accepted by scriptLogType.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 248
  },
  {
    name: 'LOG_TYPE_ERR',
    kind: 'variable',
    signature: 'LOG_TYPE_ERR: int',
    summary: '传给 scriptLogType 的错误级脚本输出日志级别。',
    summaryEn: 'Error script-output log level accepted by scriptLogType.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 249
  },
  {
    name: 'LOG_TYPE_DBG',
    kind: 'variable',
    signature: 'LOG_TYPE_DBG: int',
    summary: '传给 scriptLogType 的调试级脚本输出日志级别。',
    summaryEn: 'Debug script-output log level accepted by scriptLogType.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 250
  },
  {
    name: 'LOG_TYPE_WAR',
    kind: 'variable',
    signature: 'LOG_TYPE_WAR: int',
    summary: '传给 scriptLogType 的警告级脚本输出日志级别。',
    summaryEn: 'Warning script-output log level accepted by scriptLogType.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 251
  },
  {
    name: 'NEXT_ONLY',
    kind: 'variable',
    signature: 'NEXT_ONLY: int',
    summary: 'shouldAutoArchive/shouldAutoBackup 的单次执行哨兵：下一个调度周期执行后自动置为 False。',
    summaryEn: 'One-shot sentinel for shouldAutoArchive/shouldAutoBackup: run on the next scheduled pass, then automatically change to False.',
    sourceFile: 'typings/_KBEngine_common.pyi',
    sourceLine: 252
  },
  {
    name: 'SERVER_ERR_ACCOUNT_CREATE_FAILED',
    kind: 'variable',
    signature: 'SERVER_ERR_ACCOUNT_CREATE_FAILED: int = 7',
    summary: '错误码 7：创建账号失败。',
    summaryEn: 'Error code 7: account creation failed.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi',
    sourceLine: 11
  },
  {
    name: 'SERVER_ERR_ACCOUNT_LOGIN_ANOTHER',
    kind: 'variable',
    signature: 'SERVER_ERR_ACCOUNT_LOGIN_ANOTHER: int = 9',
    summary: '错误码 9：当前账号已在另一处登录。',
    summaryEn: 'Error code 9: the account is already logged in elsewhere.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi',
    sourceLine: 13
  },
  {
    name: 'SERVER_ERR_ACCOUNT_IS_ONLINE',
    kind: 'variable',
    signature: 'SERVER_ERR_ACCOUNT_IS_ONLINE: int = 10',
    summary: '错误码 10：当前用户已登录，服务器拒绝再次登录。',
    summaryEn: 'Error code 10: the user is already logged in, so the server rejects another login.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi',
    sourceLine: 14
  },
  {
    name: 'SERVER_ERR_ACCOUNT_LOCK',
    kind: 'variable',
    signature: 'SERVER_ERR_ACCOUNT_LOCK: int = 15',
    summary: '错误码 15：账号被冻结。',
    summaryEn: 'Error code 15: the account is locked.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi',
    sourceLine: 19
  },
  {
    name: 'SERVER_ERR_ACCOUNT_DEADLINE',
    kind: 'variable',
    signature: 'SERVER_ERR_ACCOUNT_DEADLINE: int = 16',
    summary: '错误码 16：账号已过期。',
    summaryEn: 'Error code 16: the account has expired.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi',
    sourceLine: 20
  },
  {
    name: 'SERVER_ERR_ACCOUNT_NOT_ACTIVATED',
    kind: 'variable',
    signature: 'SERVER_ERR_ACCOUNT_NOT_ACTIVATED: int = 17',
    summary: '错误码 17：账号尚未激活。',
    summaryEn: 'Error code 17: the account is not activated.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi',
    sourceLine: 21
  },
  {
    name: 'SERVER_ERR_ACCOUNT_REGISTER_NOT_AVAILABLE',
    kind: 'variable',
    signature: 'SERVER_ERR_ACCOUNT_REGISTER_NOT_AVAILABLE: int = 21',
    summary: '错误码 21：账号注册功能未开放。',
    summaryEn: 'Error code 21: account registration is not available.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi',
    sourceLine: 25
  },
  {
    name: 'SERVER_ERR_ACCOUNT_RESET_PASSWORD_NOT_AVAILABLE',
    kind: 'variable',
    signature: 'SERVER_ERR_ACCOUNT_RESET_PASSWORD_NOT_AVAILABLE: int = 36',
    summary: '错误码 36：账号密码重置功能未开放。',
    summaryEn: 'Error code 36: account password reset is not available.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi',
    sourceLine: 40
  },
  {
    name: 'SERVER_ERR_ACCOUNT_LOGIN_ANOTHER_SERVER',
    kind: 'variable',
    signature: 'SERVER_ERR_ACCOUNT_LOGIN_ANOTHER_SERVER: int = 37',
    summary: '错误码 37：当前账号已在另一台服务器登录，与同服务器重复登录的错误码区分。',
    summaryEn: 'Error code 37: the account is logged in on another server; distinct from the duplicate-login code for another location on this server.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi',
    sourceLine: 41
  },
  {
    name: 'SERVER_SUCCESS', kind: 'variable', signature: 'SERVER_SUCCESS: int = 0',
    summary: '成功结果码 0；例如接口进程可用它提交登录校验通过。',
    summaryEn: 'Success result code 0; for example, the interfaces process uses it to accept an account-login verdict.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 4
  },
  {
    name: 'SERVER_ERR_USER1', kind: 'variable', signature: 'SERVER_ERR_USER1: int = 25',
    summary: '值 25 的游戏自定义错误码；具体含义由项目定义。',
    summaryEn: 'Game-defined error code 25; its meaning is defined by the project.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 29
  },
  {
    name: 'SERVER_ERR_USER2', kind: 'variable', signature: 'SERVER_ERR_USER2: int = 26',
    summary: '值 26 的游戏自定义错误码；具体含义由项目定义。',
    summaryEn: 'Game-defined error code 26; its meaning is defined by the project.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 30
  },
  {
    name: 'SERVER_ERR_USER3', kind: 'variable', signature: 'SERVER_ERR_USER3: int = 27',
    summary: '值 27 的游戏自定义错误码；具体含义由项目定义。',
    summaryEn: 'Game-defined error code 27; its meaning is defined by the project.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 31
  },
  {
    name: 'SERVER_ERR_USER4', kind: 'variable', signature: 'SERVER_ERR_USER4: int = 28',
    summary: '值 28 的游戏自定义错误码；具体含义由项目定义。',
    summaryEn: 'Game-defined error code 28; its meaning is defined by the project.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 32
  },
  {
    name: 'SERVER_ERR_USER5', kind: 'variable', signature: 'SERVER_ERR_USER5: int = 29',
    summary: '值 29 的游戏自定义错误码；具体含义由项目定义。',
    summaryEn: 'Game-defined error code 29; its meaning is defined by the project.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 33
  },
  {
    name: 'SERVER_ERR_USER6', kind: 'variable', signature: 'SERVER_ERR_USER6: int = 30',
    summary: '值 30 的游戏自定义错误码；具体含义由项目定义。',
    summaryEn: 'Game-defined error code 30; its meaning is defined by the project.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 34
  },
  {
    name: 'SERVER_ERR_USER7', kind: 'variable', signature: 'SERVER_ERR_USER7: int = 31',
    summary: '值 31 的游戏自定义错误码；具体含义由项目定义。',
    summaryEn: 'Game-defined error code 31; its meaning is defined by the project.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 35
  },
  {
    name: 'SERVER_ERR_USER8', kind: 'variable', signature: 'SERVER_ERR_USER8: int = 32',
    summary: '值 32 的游戏自定义错误码；具体含义由项目定义。',
    summaryEn: 'Game-defined error code 32; its meaning is defined by the project.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 36
  },
  {
    name: 'SERVER_ERR_USER9', kind: 'variable', signature: 'SERVER_ERR_USER9: int = 33',
    summary: '值 33 的游戏自定义错误码；具体含义由项目定义。',
    summaryEn: 'Game-defined error code 33; its meaning is defined by the project.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 37
  },
  {
    name: 'SERVER_ERR_USER10', kind: 'variable', signature: 'SERVER_ERR_USER10: int = 34',
    summary: '值 34 的游戏自定义错误码；具体含义由项目定义。',
    summaryEn: 'Game-defined error code 34; its meaning is defined by the project.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 38
  },
  {
    name: 'SERVER_ERR_SRV_NO_READY', kind: 'variable', signature: 'SERVER_ERR_SRV_NO_READY: int = 1',
    summary: '服务器尚未就绪。', summaryEn: 'The server is not ready.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 5
  },
  {
    name: 'SERVER_ERR_SRV_OVERLOAD', kind: 'variable', signature: 'SERVER_ERR_SRV_OVERLOAD: int = 2',
    summary: '服务器负载过重。', summaryEn: 'The server is overloaded.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 6
  },
  {
    name: 'SERVER_ERR_ILLEGAL_LOGIN', kind: 'variable', signature: 'SERVER_ERR_ILLEGAL_LOGIN: int = 3',
    summary: '登录请求不合法。', summaryEn: 'The login request is illegal.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 7
  },
  {
    name: 'SERVER_ERR_NAME_PASSWORD', kind: 'variable', signature: 'SERVER_ERR_NAME_PASSWORD: int = 4',
    summary: '用户名或密码不正确。', summaryEn: 'The username or password is incorrect.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 8
  },
  {
    name: 'SERVER_ERR_NAME', kind: 'variable', signature: 'SERVER_ERR_NAME: int = 5',
    summary: '用户名不正确。', summaryEn: 'The username is incorrect.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 9
  },
  {
    name: 'SERVER_ERR_PASSWORD', kind: 'variable', signature: 'SERVER_ERR_PASSWORD: int = 6',
    summary: '密码不正确。', summaryEn: 'The password is incorrect.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 10
  },
  {
    name: 'SERVER_ERR_BUSY', kind: 'variable', signature: 'SERVER_ERR_BUSY: int = 8',
    summary: '操作过于繁忙；引擎举例包括前一请求未完成时重复创建账号。',
    summaryEn: 'The operation is too busy; the engine gives repeated account creation while a previous request is pending as an example.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 12
  },
  {
    name: 'SERVER_ERR_PROXY_DESTROYED', kind: 'variable', signature: 'SERVER_ERR_PROXY_DESTROYED: int = 11',
    summary: '与客户端关联的 Proxy 已在服务器销毁。',
    summaryEn: 'The Proxy associated with the client has been destroyed on the server.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 15
  },
  {
    name: 'SERVER_ERR_ENTITYDEFS_NOT_MATCH', kind: 'variable', signature: 'SERVER_ERR_ENTITYDEFS_NOT_MATCH: int = 12',
    summary: '客户端与服务器的 EntityDefs 不匹配。', summaryEn: 'The client and server EntityDefs do not match.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 16
  },
  {
    name: 'SERVER_ERR_IN_SHUTTINGDOWN', kind: 'variable', signature: 'SERVER_ERR_IN_SHUTTINGDOWN: int = 13',
    summary: '服务器正在关闭。', summaryEn: 'The server is shutting down.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 17
  },
  {
    name: 'SERVER_ERR_NAME_MAIL', kind: 'variable', signature: 'SERVER_ERR_NAME_MAIL: int = 14',
    summary: '邮箱地址无效。', summaryEn: 'The email address is invalid.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 18
  },
  {
    name: 'SERVER_ERR_VERSION_NOT_MATCH', kind: 'variable', signature: 'SERVER_ERR_VERSION_NOT_MATCH: int = 18',
    summary: '客户端版本与服务器版本不匹配。', summaryEn: 'The client version does not match the server version.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 22
  },
  {
    name: 'SERVER_ERR_OP_FAILED', kind: 'variable', signature: 'SERVER_ERR_OP_FAILED: int = 19',
    summary: '操作失败。', summaryEn: 'The operation failed.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 23
  },
  {
    name: 'SERVER_ERR_SRV_STARTING', kind: 'variable', signature: 'SERVER_ERR_SRV_STARTING: int = 20',
    summary: '服务器正在启动。', summaryEn: 'The server is starting.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 24
  },
  {
    name: 'SERVER_ERR_CANNOT_USE_MAIL', kind: 'variable', signature: 'SERVER_ERR_CANNOT_USE_MAIL: int = 22',
    summary: '该邮箱地址不能使用。', summaryEn: 'This email address cannot be used.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 26
  },
  {
    name: 'SERVER_ERR_NOT_FOUND_ACCOUNT', kind: 'variable', signature: 'SERVER_ERR_NOT_FOUND_ACCOUNT: int = 23',
    summary: '找不到该账号。', summaryEn: 'The account cannot be found.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 27
  },
  {
    name: 'SERVER_ERR_DB', kind: 'variable', signature: 'SERVER_ERR_DB: int = 24',
    summary: '数据库错误；引擎提示检查 dbmgr 日志和数据库。',
    summaryEn: 'Database error; the engine advises checking the dbmgr log and database.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 28
  },
  {
    name: 'SERVER_ERR_LOCAL_PROCESSING', kind: 'variable', signature: 'SERVER_ERR_LOCAL_PROCESSING: int = 35',
    summary: '本地处理结果，表示由 KBE 服务器自行处理，而非交给第三方。',
    summaryEn: 'Local processing result, indicating KBE handles the matter itself instead of delegating it to a third party.',
    sourceFile: 'typings/_KBEngine_server_errors.pyi', sourceLine: 39
  },
  {
    name: 'deleteEntityByDBID',
    kind: 'function',
    signature: 'def deleteEntityByDBID(entityType: str, dbID: int, callback: Union[Callback, None] = None, dbInterfaceName: str = "default") -> None',
    summary: '按数据库 ID 删除实体(回调返回)。',
    summaryEn: 'Delete an entity by database ID (returns via callback).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 81
  },
  {
    name: 'lookUpEntityByDBID',
    kind: 'function',
    signature: 'def lookUpEntityByDBID(entityType: str, dbID: int, callback: Callback, dbInterfaceName: str = "default") -> None',
    summary: '按数据库 ID 查找已存在实体(回调返回 EntityCall)。',
    summaryEn: 'Look up an existing entity by database ID (returns an EntityCall via callback).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 87
  },
  // ---- SP-2: cellapp space/navigation module functions (api-cellapp.md line summaries) ----
  {
    name: 'addSpaceGeometryMapping',
    kind: 'function',
    signature:
      'def addSpaceGeometryMapping(spaceID: int, mapper: Any, path: str, shouldLoadOnServer: bool = True, params: Union[Dict[int, str], None] = None) -> None',
    summary:
      '为空间绑定 navmesh/几何数据;params 为 layer→navmesh 文件映射(如 {0:"xx.navmesh"});' +
      'shouldLoadOnServer=True 时经线程池异步加载,完成回调 onSpaceGeometryLoaded/onAllSpaceGeometryLoaded' +
      '(cellapp.cpp:180 → SpaceMemory::__py_AddSpaceGeometryMapping)。',
    summaryEn:
      'Bind navmesh/geometry to a space; params maps layers to navmesh files (e.g. {0:"xx.navmesh"}); ' +
      'with shouldLoadOnServer=True loads async on the thread pool, completion callbacks ' +
      'onSpaceGeometryLoaded/onAllSpaceGeometryLoaded (cellapp.cpp:180 → SpaceMemory::__py_AddSpaceGeometryMapping).',
    sourceFile: CELLAPP_STUB,
    sourceLine: 40
  },
  {
    name: 'getSpaceGeometryMapping',
    kind: 'function',
    signature: 'def getSpaceGeometryMapping(spaceID: int) -> str',
    summary: '查询空间当前绑定的几何映射路径(cellapp.cpp:181)。',
    summaryEn: "Query the space's current geometry mapping path (cellapp.cpp:181).",
    sourceFile: CELLAPP_STUB,
    sourceLine: 47
  },
  {
    name: 'setSpaceData',
    kind: 'function',
    signature: 'def setSpaceData(spaceID: int, key: str, value: str) -> None',
    summary:
      '写入空间键值字符串(SpaceData);变更经 SpaceMemory::onSpaceDataChanged 广播,' +
      '入口脚本回调 onSpaceData(cellapp.cpp:182)。',
    summaryEn:
      'Write a space key/value string (SpaceData); changes broadcast via SpaceMemory::onSpaceDataChanged, ' +
      'entry-script callback onSpaceData (cellapp.cpp:182).',
    sourceFile: CELLAPP_STUB,
    sourceLine: 48
  },
  {
    name: 'getSpaceData',
    kind: 'function',
    signature: 'def getSpaceData(spaceID: int, key: str) -> str',
    summary: '读取空间键值字符串(cellapp.cpp:183)。',
    summaryEn: 'Read a space key/value string (cellapp.cpp:183).',
    sourceFile: CELLAPP_STUB,
    sourceLine: 49
  },
  {
    name: 'delSpaceData',
    kind: 'function',
    signature: 'def delSpaceData(spaceID: int, key: str) -> None',
    summary:
      '删除空间键值;变更同样经 onSpaceDataChanged 广播(del 路径 value 为 None),' +
      '入口脚本回调 onSpaceData(cellapp.cpp:184)。',
    summaryEn:
      'Delete a space key; the change also broadcasts via onSpaceDataChanged (delete path passes value=None), ' +
      'entry-script callback onSpaceData (cellapp.cpp:184).',
    sourceFile: CELLAPP_STUB,
    sourceLine: 50
  },
  {
    name: 'raycast',
    kind: 'function',
    signature:
      'def raycast(spaceID: int, layer: int, src: Vector3Like, dst: Vector3Like) -> Tuple[Vector3Like, ...]',
    summary:
      '几何射线检测(3 或 4 参,3 参形式 layer 默认 0);要求空间已经 addSpaceGeometryMapping 装载几何' +
      '(cellapp.cpp:187,实现 cellapp.cpp:2158)。',
    summaryEn:
      'Geometry ray cast (3 or 4 args; the 3-arg form defaults layer to 0); requires the space to have ' +
      'geometry loaded via addSpaceGeometryMapping (cellapp.cpp:187, impl cellapp.cpp:2158).',
    sourceFile: CELLAPP_STUB,
    sourceLine: 54
  },
  {
    name: 'FixedArray',
    kind: 'class',
    signature: 'class FixedArray(Generic[T])',
    summary: 'def ARRAY 属性的运行时容器(script::Sequence):元素类型受检,append/extend/insert/remove 返回 bool,pop 返回被弹出元素。',
    summaryEn: 'Runtime container for def ARRAY properties (script::Sequence): element types are checked, append/extend/insert/remove return bool, pop returns the popped element.',
    sourceFile: 'src/lib/entitydef/fixedarray.h',
    sourceLine: 13
  },
  {
    name: 'FixedDict',
    kind: 'class',
    signature: 'class FixedDict(Mapping[str, Any])',
    summary: 'def FIXED_DICT 属性的运行时容器(script::Map):键集合按 def 固定,属性注解用 TypedDict 精确表达,本类是它的容器基面。',
    summaryEn: 'Runtime container for def FIXED_DICT properties (script::Map): the key set is fixed by def; the property annotation is expressed precisely as a TypedDict; this class is its container base surface.',
    sourceFile: 'src/lib/entitydef/fixeddict.h',
    sourceLine: 15
  },
  {
    name: 'Vector2',
    kind: 'class',
    signature: 'class Vector2',
    summary: 'KBEngine 二维向量(ScriptVector2,pyscript/vector2.h):x/y 分量、length/lengthSquared 只读、distTo/distSqrTo/cross2D/dot/scale/normalise/tuple/list/set,序列与算术协议。def VECTOR2 属性注解用本类。',
    summaryEn: 'KBEngine 2D vector (ScriptVector2, pyscript/vector2.h): x/y components, read-only length/lengthSquared, distTo/distSqrTo/cross2D/dot/scale/normalise/tuple/list/set, sequence and arithmetic protocols. def VECTOR2 property annotations use this class.',
    sourceFile: 'src/lib/pyscript/vector2.h',
    sourceLine: 12,
    cppClassName: 'ScriptVector2'
  },
  {
    name: 'Vector3',
    kind: 'class',
    signature: 'class Vector3',
    summary: 'KBEngine 三维向量(ScriptVector3,pyscript/vector3.h):x/y/z 分量、length/lengthSquared 只读、flatDistTo/flatDistSqrTo/distTo/distSqrTo/cross2D/dot/scale/normalise/tuple/list/set,序列与算术协议。def VECTOR3 属性注解用本类。',
    summaryEn: 'KBEngine 3D vector (ScriptVector3, pyscript/vector3.h): x/y/z components, read-only length/lengthSquared, flatDistTo/flatDistSqrTo/distTo/distSqrTo/cross2D/dot/scale/normalise/tuple/list/set, sequence and arithmetic protocols. def VECTOR3 property annotations use this class.',
    sourceFile: 'src/lib/pyscript/vector3.h',
    sourceLine: 12,
    cppClassName: 'ScriptVector3'
  },
  {
    name: 'Vector4',
    kind: 'class',
    signature: 'class Vector4',
    summary: 'KBEngine 四维向量(ScriptVector4,pyscript/vector4.h):x/y/z/w 分量、length/lengthSquared 只读、distTo/distSqrTo/dot/scale/normalise/tuple/list/set,序列与算术协议。def VECTOR4 属性注解用本类。',
    summaryEn: 'KBEngine 4D vector (ScriptVector4, pyscript/vector4.h): x/y/z/w components, read-only length/lengthSquared, distTo/distSqrTo/dot/scale/normalise/tuple/list/set, sequence and arithmetic protocols. def VECTOR4 property annotations use this class.',
    sourceFile: 'src/lib/pyscript/vector4.h',
    sourceLine: 12,
    cppClassName: 'ScriptVector4'
  },
// Module-level variables: the engine registers these on the process module
// (entities/globalData/baseAppData/cellAppData) or as a module constant
// (component); anchors point at the .pyi declaration lines in engine typings.
  {
    name: 'entities',
    kind: 'variable',
    signature: 'entities: Entities',
    summary: '实体表:进程内 entityID → Entity 实体映射,baseapp/cellapp/client 各自持有本进程面;' +
      'garbages 子映射暂存已移出表、待释放的实体(erase/clear 时入列,entities.h:285,307,337)。',
    summaryEn: 'Entity table: the in-process entityID → Entity map each process owns (baseapp/cellapp/client faces); ' +
      'the garbages sub-map holds entities already erased from the table until they can be released (entities.h:285,307,337).',
    sourceFile: BASEAPP_STUB,
    sourceLine: 14
  },
  {
    name: 'globalData',
    kind: 'variable',
    signature: 'globalData: GlobalDataClient',
    summary: '全局数据广播客户端:跨进程共享键值,baseapp/cellapp 写入即广播,入口脚本收 onGlobalData/onGlobalDataDel 回调。',
    summaryEn: 'Global-data broadcast client: cross-process shared key/values; baseapp/cellapp writes broadcast, entry scripts receive onGlobalData/onGlobalDataDel.',
    sourceFile: BASEAPP_STUB,
    sourceLine: 15
  },
  {
    name: 'baseAppData',
    kind: 'variable',
    signature: 'baseAppData: GlobalDataClient',
    summary: 'baseapp 进程专属共享数据:仅 baseapp 面写入/广播,入口脚本收 onBaseAppData/onBaseAppDataDel 回调。',
    summaryEn: 'Baseapp-process shared data: baseapp-face writes broadcast only within baseapp; entry scripts receive onBaseAppData/onBaseAppDataDel.',
    sourceFile: BASEAPP_STUB,
    sourceLine: 16
  },
  {
    name: 'cellAppData',
    kind: 'variable',
    signature: 'cellAppData: GlobalDataClient',
    summary: 'cellapp 进程专属共享数据:仅 cellapp 面写入,经 onBroadcastCellAppDataChanged 广播到同进程其他 cellapp。',
    summaryEn: 'Cellapp-process shared data: cellapp-face writes broadcast to other cellapps in-process via onBroadcastCellAppDataChanged.',
    sourceFile: CELLAPP_STUB,
    sourceLine: 15
  },
  {
    name: 'component',
    kind: 'variable',
    signature: 'component: str',
    summary: '当前进程组件名常量:str,由 Script::install 按 COMPONENT_NAME_EX 注入(如 baseapp/cellapp)。',
    summaryEn: 'Current component-name constant: str, injected by Script::install via COMPONENT_NAME_EX (e.g. baseapp/cellapp).',
    sourceFile: COMMON_STUB,
    sourceLine: 254
  }
];

export const KBE_SYMBOL_CATALOG = 'partial';
export const KBE_SYMBOL_CATALOG_NOTE =
  'KBE_SYMBOLS is a curated engine subset, not a complete engine API catalog.';

const KBE_SYMBOL_BY_NAME = new Map(KBE_SYMBOLS.map(entry => [entry.name, entry]));
const PROCESS_SHARED_SYMBOL_NAMES = new Set(
  processApiSymbols(PYTHON_PROCESSES[0]).map(symbol => symbol.name)
    .filter(name => PYTHON_PROCESSES.every(role => processApiSymbols(role).some(symbol => symbol.name === name)))
);
const isVisibleWithoutRole = (entry: KbeSymbolEntry): boolean =>
  PROCESS_SHARED_SYMBOL_NAMES.has(entry.name) || entry.name === 'FixedDict' ||
  Boolean(entry.aliasOf && PROCESS_SHARED_SYMBOL_NAMES.has(entry.aliasOf));

export function getKbeSymbol(name: string, process?: PythonProcess | null): KbeSymbolEntry | null {
  if (process) { return filterKbeSymbols(name, process).find(entry => entry.name === name) ?? null; }
  // Unqualified access retrieves curated documentation. It is not a claim
  // that the symbol is visible in every process; completions use the shared
  // visibility intersection below.
  return KBE_SYMBOL_BY_NAME.get(name) ?? null;
}

/**
 * GEN-DEF-1d: select API entry summary text by IDE display language. zh prefix (zh-cn/
 * zh-tw etc.) takes Chinese, others take English; any absence falls back to English (dual-field type-level enforced,
 * this is only defensive). Pass in `vscode.env.language`.
 */
export function summaryForLanguage(
  entry: Pick<KbeSymbolEntry, 'summary' | 'summaryEn'>,
  ideLanguage?: string
): string {
  if (ideLanguage?.startsWith('zh')) {
    return entry.summary || entry.summaryEn;
  }
  return entry.summaryEn || entry.summary;
}

/**
 * API-PARAM-HOVER-001: parameter semantics corpus anchor for create-entity family (hover parameter section
 * footnote, complements entry-level typings anchor -- parameter semantics come from knowledge base, not stub file).
 */
export const KBE_PARAM_DOC_SOURCE_ANCHOR = 'docs/knowledge/api-baseapp.md §2';

/** API-PARAM-HOVER-001: bilingual description retrieval (zh IDE takes Chinese, missing one falls to the other). */
export function descriptionForLanguage(
  text: { description: string; descriptionEn: string },
  ideLanguage?: string
): string {
  if (ideLanguage?.startsWith('zh')) {
    return text.description || text.descriptionEn;
  }
  return text.descriptionEn || text.description;
}

/**
 * API-PARAM-HOVER-001: single mapping from entityType -> runtime entity class.
 * scriptPath = the entity script file resolved in the workspace (base side preferred; create-entity
 * family creates base entities); found=false honestly marked not-found, not fabricated.
 */
export interface EntityTypeRuntimeHint {
  entityType: string;
  /** Script path in relative display form (workspace-root-relative or absolute as-is). */
  scriptPath: string;
  /** Script file exists on disk; false = registry has name but class file missing (not-found). */
  found: boolean;
}

/**
 * Build entityType runtime class hints from the entity registry mapping (entities.xml -> script class table).
 * Pure function: existence check injected via fileExists (assembly layer provides fs.existsSync, tests provide
 * literal tables); does not import vscode, does not touch disk.
 */
export function buildEntityTypeRuntimeHints(
  mappings: ReadonlyArray<{ name: string; pythonFiles: readonly string[] }>,
  fileExists: (path: string) => boolean
): EntityTypeRuntimeHint[] {
  const hints: EntityTypeRuntimeHint[] = [];
  for (const mapping of mappings) {
    // create-entity family creates base entities: script with /base/ segment in path preferred,
    // when no side hint, take the first owner file (honestly presents registry resolution result).
    const files = mapping.pythonFiles;
    const baseSide = files.find(file => /(^|\/)base\//.test(file.replace(/\\/g, '/')));
    const scriptPath = baseSide ?? files[0];
    if (!scriptPath) {
      hints.push({ entityType: mapping.name, scriptPath: '', found: false });
      continue;
    }
    hints.push({ entityType: mapping.name, scriptPath, found: fileExists(scriptPath) });
  }
  return hints;
}

/** API-PARAM-HOVER-001: hover parameter section; returns null when no params data. */
export function renderKbeParamsSection(
  entry: Pick<KbeSymbolEntry, 'params' | 'name'>,
  ideLanguage?: string
): string | null {
  if (!entry.params || entry.params.length === 0) {
    return null;
  }
  const zh = ideLanguage?.startsWith('zh') ?? true;
  const lines: string[] = [];
  lines.push(zh ? '**参数**' : '**Parameters**');
  for (const param of entry.params) {
    const optionalMark = param.optional ? (zh ? '(可选) ' : '(optional) ') : '';
    lines.push(`- \`${param.name}\` ${optionalMark}— ${descriptionForLanguage(param, ideLanguage)}`);
  }
  lines.push('');
  lines.push(zh ? `参数语义锚: \`${KBE_PARAM_DOC_SOURCE_ANCHOR}\`` : `Param semantics anchor: \`${KBE_PARAM_DOC_SOURCE_ANCHOR}\``);
  return lines.join('\n');
}

/**
 * API-PARAM-HOVER-001: hover return value section; returns null when no returns data.
 * when entityTypeHint and hints are given, attach entityType -> runtime class mapping list
 * (not-found entries honestly labeled).
 */
export function renderKbeReturnsSection(
  entry: Pick<KbeSymbolEntry, 'returns' | 'name'>,
  ideLanguage?: string,
  entityTypeHints?: ReadonlyArray<EntityTypeRuntimeHint>
): string | null {
  const returns = entry.returns;
  if (!returns) {
    return null;
  }
  const zh = ideLanguage?.startsWith('zh') ?? true;
  const lines: string[] = [];
  lines.push(zh ? `**返回** \`${returns.type}\`` : `**Returns** \`${returns.type}\``);
  lines.push(descriptionForLanguage(returns, ideLanguage));
  if (returns.entityTypeHint && entityTypeHints && entityTypeHints.length > 0) {
    lines.push('');
    lines.push(zh ? 'entityType → 运行时实体类(工作区 entities.xml 注册表+scripts 类表):' : 'entityType → runtime entity class (workspace entities.xml registry + scripts class table):');
    for (const hint of entityTypeHints.slice(0, 30)) {
      if (hint.found) {
        lines.push(`- \`${hint.entityType}\` → \`${hint.scriptPath}\``);
      } else {
        lines.push(`- \`${hint.entityType}\` → ${zh ? '未找到类文件(not-found)' : 'class file not found (not-found)'}`);
      }
    }
    if (entityTypeHints.length > 30) {
      lines.push(zh ? `…(共 ${entityTypeHints.length} 个注册实体)` : `…(${entityTypeHints.length} registered entities in total)`);
    }
  }
  return lines.join('\n');
}

/**
 * KB-VER-002: compute version label for completion/hover by entry version attribution and current engine version setting.
 * Returns label text (per IDE language) or null (no label).
 * - baseline: no label (baseline symbols make no noise).
 * - pending: always labeled "pending evidence" -- attribution undecided, unrelated to engine version.
 * - fork: labeled only when current engine version is not fork- prefixed (default 3.7.3 official baseline)
 *   "needs fork"; fork- prefix presets (fork-3.12 etc.) treat the modified fork as already containing the symbol.
 *   When a custom fork version lacks the fork- prefix, still label per conservative semantics (rather over-flag than under-report),
 *   see configuration.md.
 */
export function engineApiVersionAnnotation(
  entry: Pick<KbeSymbolEntry, 'version'>,
  engineVersion: string,
  ideLanguage?: string
): string | null {
  const version = entry.version ?? 'baseline';
  if (version === 'pending') {
    return ideLanguage?.startsWith('zh')
      ? '版本归属待取证(官方 3.7.3 基线与 fork 3.12 间尚未定案)'
      : 'version attribution to be evidenced (not yet settled between official 3.7.3 and fork 3.12)';
  }
  if (version === 'fork') {
    if (engineVersion.trim().toLowerCase().startsWith('fork')) {
      return null;
    }
    return ideLanguage?.startsWith('zh')
      ? '需 fork(fork-3.12 新增,官方 3.7.3 基线无此符号)'
      : 'requires fork (added in fork 3.12; absent from the official 3.7.3 baseline)';
  }
  return null;
}

/**
 * KB-VER-002: single assembly point for completion documentation -- summary (per language) + original
 * declaration anchor + version label (KB-VER-002). Shared by provider and unit tests, ensuring completion face
 * version label and unit tests share the same source.
 */
export function kbeCompletionDocumentation(
  entry: KbeSymbolEntry,
  ideLanguage: string | undefined,
  engineVersion: string
): string {
  const base = `${summaryForLanguage(entry, ideLanguage)}\n\n原始声明: \`${entry.sourceFile}:${entry.sourceLine}\``;
  const note = engineApiVersionAnnotation(entry, engineVersion, ideLanguage);
  return note ? `${base}\n\n${note}` : base;
}

/**
 * KB-VER-002: version attribution note in stub document (.pyi) docstring -- the stub is static documentation
 * with no engine version context; label attribution directly (same source as api-*.md deviation table),
 * visible on hover over the stub.
 */
function engineApiVersionStubNote(entry: Pick<KbeSymbolEntry, 'version'>): string | null {
  const version = entry.version ?? 'baseline';
  if (version === 'pending') {
    return '待取证 / to be evidenced: 该符号在 baseapp 注册链的归属未实证(见 api-baseapp deviation 表)';
  }
  if (version === 'fork') {
    return 'fork-3.12 新增 / fork-3.12 addition: 官方 3.7.3 基线无此符号';
  }
  return null;
}

/**
 * Recognize kbe/KBEngine module aliases introduced in this document (import X / import X as Y),
 * return the alias set. When nothing is imported return empty set -- then do not take over navigation/completion, hand back to python
 * extension to avoid swallowing ordinary identifiers.
 * R4-F12 (AUD-077): from KBEngine import X only imports symbol X, does not bind a module alias
 * -- the module name of from-import is a source, not a binding name; must not be used as alias (otherwise accepting a nonexistent
 * KBEngine.globalData access). from-import symbols go through
 * getKbeFromImportedSymbols, unrelated to this set.
 */
export function getKbeAliases(documentText: string): Set<string> {
  const aliases = new Set<string>();
  // KR-AUD-33: first take the whole import name list (commas may mix other modules), then identify kbe/ name by name
  // KBEngine -- old regex required kbe immediately after `import`, so `import os, kbe` missed the whole line.
  const importPattern = /^\s*import\s+([^\n#]+)/gm;
  let match: RegExpExecArray | null;
  while ((match = importPattern.exec(documentText)) !== null) {
    for (const part of match[1].split(',')) {
      const name = /^\s*(KBEngine|kbe)(?:\s+as\s+(\w+))?\s*$/.exec(part);
      if (name) {
        aliases.add(name[2] ?? name[1]);
      }
    }
  }
  return aliases;
}

/**
 * Recognize kbe/KBEngine symbol names introduced by from-import (from kbe import KBEntity,
 * supports comma multi-names and bracket multi-name literal), used for stub location of bare names
 * in class inheritance head (`class X(KBEntity)`). Engine class-name registration semantics require entity classes to
 * extend KBEngine base-class descendants (entitydef.cpp:2317-2325, see docs/source-analysis.md),
 * so bare kbe names in the inheritance head are resolved as module symbols.
 */
export function getKbeFromImportedSymbols(documentText: string): Set<string> {
  const symbols = new Set<string>();
  const collect = (raw: string): void => {
    for (const rawName of raw.replace(/[()\\]/g, '').split(',')) {
      const name = rawName.trim();
      if (/^[A-Za-z_]\w*$/.test(name)) {
        symbols.add(name);
      }
    }
  };

  // Bracket literal (may span lines): from kbe import (A,\n  B)
  const parenPattern = /^\s*from\s+(?:KBEngine|kbe)\s+import\s*\(([^)]*)\)/gm;
  let match: RegExpExecArray | null;
  while ((match = parenPattern.exec(documentText)) !== null) {
    collect(match[1]);
  }

  // Single-line form: from kbe import A, B
  const linePattern = /^\s*from\s+(?:KBEngine|kbe)\s+import\s+(.+)$/gm;
  while ((match = linePattern.exec(documentText)) !== null) {
    collect(match[1]);
  }

  return symbols;
}

/**
 * Class inheritance head base-class location: on a class X(A, B) line, when position falls on a base-class identifier (inclusive columns),
 * return that base-class name; on the class name or outside brackets return null. Single-line semantics -- multi-line inheritance tables
 * are not on this line; hand back to python extension.
 */
export function getPythonClassBaseAtPosition(
  lineText: string,
  character: number
): string | null {
  const header = /^\s*class\s+[A-Za-z_]\w*\s*\(([^()]*)\)/.exec(lineText);
  if (!header) {
    return null;
  }

  const basesStart = header.index + header[0].length - header[1].length - 1;
  const identPattern = /[A-Za-z_]\w*/g;
  let ident: RegExpExecArray | null;
  while ((ident = identPattern.exec(header[1])) !== null) {
    const start = basesStart + ident.index;
    const end = start + ident[0].length;
    if (character >= start && character <= end) {
      return ident[0];
    }
  }
  return null;
}

export interface KbeAccess {
  alias: string;
  symbol: string;
  /** 0-based column range of the symbol within the line (for position hit check and hover range) */
  symbolStart: number;
  symbolEnd: number;
}

/**
 * Resolve in-line `alias.Symbol` access: alias must be in the imported set, and position must fall
 * on the symbol's first segment (KBEntity of kbe.KBEntity). Nested segments (id of kbe.Entity.id) do not belong
 * to the module face; return null and hand back to normal chain.
 */
export function resolveKbeAccessAtPosition(
  lineText: string,
  character: number,
  aliases: Set<string>
): KbeAccess | null {
  if (aliases.size === 0) {
    return null;
  }
  const accessPattern = /\b(\w+)\.(\w+(?:\.\w+)*)/g;
  let match: RegExpExecArray | null;
  while ((match = accessPattern.exec(lineText)) !== null) {
    const alias = match[1];
    if (!aliases.has(alias)) {
      continue;
    }
    // If a '.' precedes the alias, it is attribute access like self.kbe rather than module access; do not take over
    if (match.index > 0 && lineText[match.index - 1] === '.') {
      continue;
    }
    const symbol = match[2].split('.')[0];
    const symbolStart = match.index + alias.length + 1;
    const symbolEnd = symbolStart + symbol.length;
    if (character >= symbolStart && character <= symbolEnd) {
      return { alias, symbol, symbolStart, symbolEnd };
    }
  }
  return null;
}

/**
 * Completion context: hit when line prefix ends with an imported alias plus '.' (may carry an unfinished symbol segment),
 * return the partial symbol to filter; otherwise null.
 */
export function getKbeCompletionContext(
  linePrefix: string,
  aliases: Set<string>
): { alias: string; partialSymbol: string } | null {
  for (const alias of aliases) {
    const pattern = new RegExp(`\\b${alias}\\.(\\w*)$`);
    const match = pattern.exec(linePrefix);
    // If a '.' precedes the alias, it is attribute access like self.kbe rather than module access; do not take over
    // (\b still holds between '.' and first letter, same guard as resolveKbeAccessAtPosition)
    if (match && !(match.index > 0 && linePrefix[match.index - 1] === '.')) {
      return { alias, partialSymbol: match[1] };
    }
  }
  return null;
}

/** Filter index by partial symbol (prefix match, case-insensitive; empty string returns all) */
export function filterKbeSymbols(partialSymbol: string, process?: PythonProcess | null): KbeSymbolEntry[] {
  const partialLower = partialSymbol.toLowerCase();
  if (process) {
    const entries = processApiSymbols(process)
      .filter(entry => entry.name.toLowerCase().startsWith(partialLower))
      .map(entry => {
        const known = KBE_SYMBOLS.find(symbol => symbol.name === entry.name);
        return {
          ...known, ...entry,
          summary: known?.summary ?? `KBEngine ${process} 进程 API`,
          summaryEn: known?.summaryEn ?? `KBEngine ${process} process API`,
          sourceFile: entry.sourceFile ?? `typings/${process}/KBEngine/${entry.name.startsWith('Vector') ? '_vectors.pyi' : `${entry.name}.pyi`}`,
          sourceLine: entry.sourceLine ?? 1
        };
      });
    // KBEntity is a documented kode/kbe compatibility alias, not a native
    // KBEngine export. Keep its navigation when its target exists on this role.
    const aliases = KBE_SYMBOLS.filter(entry => entry.aliasOf &&
      processApiSymbols(process).some(symbol => symbol.name === entry.aliasOf) &&
      entry.name.toLowerCase().startsWith(partialLower));
    return [...entries, ...aliases];
  }
  return KBE_SYMBOLS.filter(entry => isVisibleWithoutRole(entry) && entry.name.toLowerCase().startsWith(partialLower));
}

export interface KbeStubDocument {
  content: string;
  /** Symbol name -> class/def declaration line within stub document (0-based) */
  symbolLines: Record<string, number>;
}

/** Emit stub body per symbol (class/def + docstring + engine typings anchor),
 *  virtual stub document and exported .pyi (inventory G2) share the same emitter; content guaranteed same source */
/** Container types (KBE_CONTAINER_CLASSES) do not go through normal symbol emission; they are
 *  emitted by emitKbeContainerStubClasses with full method bodies (completion/hover use KBE_SYMBOLS
 *  entries; stub document and exported .pyi use method bodies; both share the same signature-aligned declaration lines). */
const KBE_CONTAINER_CLASSES = new Set(['FixedArray', 'FixedDict']);
/** Runtime vector types (GEN-DEF-1c): like containers, do not go through normal symbol emission; they are
 *  emitted by emitKbeVectorStubClasses with full method bodies. */
const KBE_VECTOR_CLASSES = new Set(['Vector2', 'Vector3', 'Vector4']);

function emitKbeStubBody(lines: string[]): Record<string, number> {
  const symbolLines: Record<string, number> = {};
  let lastKind: KbeSymbolKind | null = null;
  for (const entry of KBE_SYMBOLS) {
    if (KBE_CONTAINER_CLASSES.has(entry.name) || KBE_VECTOR_CLASSES.has(entry.name)) {
      continue;
    }
    if (lastKind !== entry.kind) {
      lines.push('');
      lastKind = entry.kind;
    }
    symbolLines[entry.name] = lines.length;
    // variable signature already reads `name: Type`; appending `:` would yield an illegal
    // `name: Type:` line (process branch above keeps the same rule).
    lines.push(entry.kind === 'variable' ? entry.signature : `${entry.signature}:`);
    // module-level statements (variables) take an unindented docstring; class/def bodies indent to 4.
    const indent = entry.kind === 'variable' ? '' : '    ';
    // GEN-DEF-1d: bilingual docstring -- Chinese section followed by blank line + `EN:` section (Pylance static stub
    // has no IDE language context, both languages presented side by side; dynamic hover/completion face selects by language)
    for (const docLine of wrapSummary(entry.summary)) {
      lines.push(`${indent}"""${docLine}"""`);
    }
    lines.push(`${indent}""""""`);
    const enDoc = wrapSummary(entry.summaryEn);
    enDoc.forEach((docLine, index) => {
      lines.push(`${indent}"""${index === 0 ? 'EN: ' : ''}${docLine}"""`);
    });
    // KB-VER-002: non-baseline entries append version attribution note at end of stub docstring
    const versionNote = engineApiVersionStubNote(entry);
    if (versionNote) {
      lines.push(`${indent}"""版本标注 / version: ${versionNote}"""`);
    }
    if (entry.aliasOf) {
      lines.push(`${indent}# kode 别名:实体指向 ${entry.aliasOf}`);
    }
    lines.push(`${indent}# 源码: ${entry.sourceFile}:${entry.sourceLine}`);
  }
  return symbolLines;
}

/** Emit KBEngine runtime container types line by line (script::Sequence / script::Map semantics):
 *  FixedArray[T] and FixedDict are the real Python-side runtime types of def containers
 *  (fixedarray.h / fixeddict.h); def property annotations use them instead of lossy list/dict; method
 *  signatures align with engine py interface entry by entry (append/extend/insert/remove return bool, pop returns
 *  the popped element -- not Python list's None semantics). Only in stub document and exported .pyi; same source as
 *  KBE_SYMBOLS, both share the same emitter; declaration line is exactly `${entry.signature}:`,
 *  upholding buildKbeStubDocument's "each symbol declaration line is its signature" discipline. */
function emitKbeContainerStubClasses(
  lines: string[],
  symbolLines: Record<string, number>
): void {
  lines.push('');
  lines.push('# KBEngine 运行时容器类型(script::Sequence / script::Map 语义)');
  lines.push('# 方法签名逐条对齐 kbe/src/lib/entitydef/fixedarray.h、fixeddict.h 的 py 接口。');
  lines.push('# FixedArray 元素类型受检:创建/装载线由引擎灌入,恒非 None。');
  lines.push('');
  lines.push('T = TypeVar(\'T\')');
  lines.push('');
  symbolLines['FixedArray'] = lines.length;
  lines.push('class FixedArray(Generic[T]):');
  lines.push('    """KBEngine 固定数组(script::Sequence 语义)。');
  lines.push('    元素类型受检(isSameItemType);append/extend/insert/remove 返回 bool,');
  lines.push('    pop 返回被弹出元素;支持整数/切片下标、迭代与成员检测。"""');
  lines.push('    def append(self, item: T) -> bool: ...');
  lines.push('    def count(self, item: T) -> int: ...');
  lines.push('    def extend(self, iterable: Iterable[T]) -> bool: ...');
  lines.push('    def index(self, item: T) -> int: ...');
  lines.push('    def insert(self, index: int, item: T) -> bool: ...');
  lines.push('    def pop(self, index: int = -1) -> T: ...');
  lines.push('    def remove(self, item: T) -> bool: ...');
  lines.push('    def clear(self) -> None: ...');
  lines.push('    @overload');
  lines.push('    def __getitem__(self, index: int) -> T: ...');
  lines.push('    @overload');
  lines.push('    def __getitem__(self, index: slice) -> List[T]: ...');
  lines.push('    def __setitem__(self, index: int, value: T) -> None: ...');
  lines.push('    def __len__(self) -> int: ...');
  lines.push('    def __iter__(self) -> Iterator[T]: ...');
  lines.push('    def __contains__(self, item: T) -> bool: ...');
  lines.push('    def __add__(self, other: Iterable[T]) -> FixedArray[T]: ...');
  lines.push('    def __mul__(self, count: int) -> FixedArray[T]: ...');
  lines.push('    def __iadd__(self, other: Iterable[T]) -> FixedArray[T]: ...');
  lines.push('    def __imul__(self, count: int) -> FixedArray[T]: ...');
  lines.push('');
  symbolLines['FixedDict'] = lines.length;
  lines.push('class FixedDict(Mapping[str, Any]):');
  lines.push('    """KBEngine 固定字典(script::Map 语义):键集合按 def 固定。');
  lines.push('    def 属性注解用 TypedDict(固定键精确),本类是它的运行时容器基面;');
  lines.push('    keys/values/items/get/update 逐条对齐 fixeddict.h。"""');
  lines.push('    def has_key(self, key: str) -> bool: ...');
  lines.push('    def keys(self) -> KeysView[str]: ...');
  lines.push('    def values(self) -> ValuesView[Any]: ...');
  lines.push('    def items(self) -> ItemsView[str, Any]: ...');
  lines.push('    def get(self, key: str, default: Any = None) -> Any: ...');
  lines.push('    def update(self, *args: Any, **kwargs: Any) -> None: ...');
  lines.push('    def __getitem__(self, key: str) -> Any: ...');
  lines.push('    def __setitem__(self, key: str, value: Any) -> None: ...');
  lines.push('    def __len__(self) -> int: ...');
  lines.push('    def __iter__(self) -> Iterator[str]: ...');
  lines.push('    def __contains__(self, key: str) -> bool: ...');
}

/** Emit KBEngine runtime vector types line by line (GEN-DEF-1c): Vector2/3/4 are the real Python-side
 *  runtime types of def VECTOR2/3/4 properties (pyscript/vectorN.h;
 *  Python exposed names registered via tp_name, different from C++ class names ScriptVectorN). Method face
 *  aligns with engine py interface entry by entry: scale returns new vector (not in place), normalise/set in place
 *  return None, distTo/distSqrTo/cross2D/dot return float, tuple()/list() return
 *  fixed-length tuple/list; sequence (__len__/__getitem__/__setitem__) and arithmetic protocol
 *  (nb_add/subtract/multiply/divide/negative/positive/nonzero/inplace_*)
 *  are also exported. Only in stub document and exported .pyi; declaration line is exactly `${entry.signature}:`. */
/** Runtime vector types (Vector2/3/4) not covered by official typings; appended when concatenating engine checkout;
 *  official typings only has Vector3Like alias, no Vector2/3/4 classes. */
export function emitKbeVectorStubClasses(
  lines: string[],
  symbolLines: Record<string, number>
): void {
  lines.push('');
  lines.push('# KBEngine 运行时向量类型(pyscript/vector2.h、vector3.h、vector4.h)');
  lines.push('# 方法签名逐条对齐引擎 py 接口;def VECTOR2/3/4 属性注解用本组类。');
  lines.push('');
  symbolLines['Vector2'] = lines.length;
  lines.push('class Vector2:');
  lines.push('    """KBEngine 二维向量(ScriptVector2):x/y 分量;');
  lines.push('    scale 返回新向量,normalise/set 就地返回 None。"""');
  lines.push('    x: float');
  lines.push('    y: float');
  lines.push('    length: float');
  lines.push('    lengthSquared: float');
  lines.push('    def __init__(self, x: float, y: float) -> None: ...');
  lines.push('    def distTo(self, other: Vector2) -> float: ...');
  lines.push('    def distSqrTo(self, other: Vector2) -> float: ...');
  lines.push('    def cross2D(self, other: Vector2) -> float: ...');
  lines.push('    def scale(self, factor: float) -> Vector2: ...');
  lines.push('    def dot(self, other: Vector2) -> float: ...');
  lines.push('    def normalise(self) -> None: ...');
  lines.push('    def tuple(self) -> Tuple[float, float]: ...');
  lines.push('    def list(self) -> List[float]: ...');
  lines.push('    def set(self, *args: float) -> None: ...');
  lines.push('    def __len__(self) -> int: ...');
  lines.push('    def __getitem__(self, index: int) -> float: ...');
  lines.push('    def __setitem__(self, index: int, value: float) -> None: ...');
  lines.push('    def __add__(self, other: Vector2) -> Vector2: ...');
  lines.push('    def __sub__(self, other: Vector2) -> Vector2: ...');
  lines.push('    def __mul__(self, factor: float) -> Vector2: ...');
  lines.push('    def __rmul__(self, factor: float) -> Vector2: ...');
  lines.push('    def __truediv__(self, factor: float) -> Vector2: ...');
  lines.push('    def __neg__(self) -> Vector2: ...');
  lines.push('    def __pos__(self) -> Vector2: ...');
  lines.push('    def __bool__(self) -> bool: ...');
  lines.push('    def __iadd__(self, other: Vector2) -> Vector2: ...');
  lines.push('    def __isub__(self, other: Vector2) -> Vector2: ...');
  lines.push('    def __imul__(self, factor: float) -> Vector2: ...');
  lines.push('    def __itruediv__(self, factor: float) -> Vector2: ...');
  lines.push('');
  symbolLines['Vector3'] = lines.length;
  lines.push('class Vector3:');
  lines.push('    """KBEngine 三维向量(ScriptVector3):x/y/z 分量;');
  lines.push('    flatDistTo/flatDistSqrTo 是 XZ 平面距离。"""');
  lines.push('    x: float');
  lines.push('    y: float');
  lines.push('    z: float');
  lines.push('    length: float');
  lines.push('    lengthSquared: float');
  lines.push('    def __init__(self, x: float, y: float, z: float) -> None: ...');
  lines.push('    def flatDistTo(self, other: Vector3) -> float: ...');
  lines.push('    def flatDistSqrTo(self, other: Vector3) -> float: ...');
  lines.push('    def distTo(self, other: Vector3) -> float: ...');
  lines.push('    def distSqrTo(self, other: Vector3) -> float: ...');
  lines.push('    def cross2D(self, other: Vector3) -> float: ...');
  lines.push('    def scale(self, factor: float) -> Vector3: ...');
  lines.push('    def dot(self, other: Vector3) -> float: ...');
  lines.push('    def normalise(self) -> None: ...');
  lines.push('    def tuple(self) -> Tuple[float, float, float]: ...');
  lines.push('    def list(self) -> List[float]: ...');
  lines.push('    def set(self, *args: float) -> None: ...');
  lines.push('    def __len__(self) -> int: ...');
  lines.push('    def __getitem__(self, index: int) -> float: ...');
  lines.push('    def __setitem__(self, index: int, value: float) -> None: ...');
  lines.push('    def __add__(self, other: Vector3) -> Vector3: ...');
  lines.push('    def __sub__(self, other: Vector3) -> Vector3: ...');
  lines.push('    def __mul__(self, factor: float) -> Vector3: ...');
  lines.push('    def __rmul__(self, factor: float) -> Vector3: ...');
  lines.push('    def __truediv__(self, factor: float) -> Vector3: ...');
  lines.push('    def __neg__(self) -> Vector3: ...');
  lines.push('    def __pos__(self) -> Vector3: ...');
  lines.push('    def __bool__(self) -> bool: ...');
  lines.push('    def __iadd__(self, other: Vector3) -> Vector3: ...');
  lines.push('    def __isub__(self, other: Vector3) -> Vector3: ...');
  lines.push('    def __imul__(self, factor: float) -> Vector3: ...');
  lines.push('    def __itruediv__(self, factor: float) -> Vector3: ...');
  lines.push('');
  symbolLines['Vector4'] = lines.length;
  lines.push('class Vector4:');
  lines.push('    """KBEngine 四维向量(ScriptVector4):x/y/z/w 分量。"""');
  lines.push('    x: float');
  lines.push('    y: float');
  lines.push('    z: float');
  lines.push('    w: float');
  lines.push('    length: float');
  lines.push('    lengthSquared: float');
  lines.push('    def __init__(self, x: float, y: float, z: float, w: float) -> None: ...');
  lines.push('    def distTo(self, other: Vector4) -> float: ...');
  lines.push('    def distSqrTo(self, other: Vector4) -> float: ...');
  lines.push('    def scale(self, factor: float) -> Vector4: ...');
  lines.push('    def dot(self, other: Vector4) -> float: ...');
  lines.push('    def normalise(self) -> None: ...');
  lines.push('    def tuple(self) -> Tuple[float, float, float, float]: ...');
  lines.push('    def list(self) -> List[float]: ...');
  lines.push('    def set(self, *args: float) -> None: ...');
  lines.push('    def __len__(self) -> int: ...');
  lines.push('    def __getitem__(self, index: int) -> float: ...');
  lines.push('    def __setitem__(self, index: int, value: float) -> None: ...');
  lines.push('    def __add__(self, other: Vector4) -> Vector4: ...');
  lines.push('    def __sub__(self, other: Vector4) -> Vector4: ...');
  lines.push('    def __mul__(self, factor: float) -> Vector4: ...');
  lines.push('    def __rmul__(self, factor: float) -> Vector4: ...');
  lines.push('    def __truediv__(self, factor: float) -> Vector4: ...');
  lines.push('    def __neg__(self) -> Vector4: ...');
  lines.push('    def __pos__(self) -> Vector4: ...');
  lines.push('    def __bool__(self) -> bool: ...');
  lines.push('    def __iadd__(self, other: Vector4) -> Vector4: ...');
  lines.push('    def __isub__(self, other: Vector4) -> Vector4: ...');
  lines.push('    def __imul__(self, factor: float) -> Vector4: ...');
  lines.push('    def __itruediv__(self, factor: float) -> Vector4: ...');
}

function appendCatalogFootnote(lines: string[]): void {
  lines.push('');
  lines.push(`# Coverage: ${KBE_SYMBOL_CATALOG_NOTE}`);
  lines.push(`# Engine typings anchors: ${KBE_SYMBOLS.length} curated symbols.`);
}

/** Append engine identity when a source checkout is available; `unknown` stays explicit. */
export function appendEngineApiMetadata(
  content: string,
  metadata: { version: string; commit: string; describe: string }
): string {
  const header = [
    `# Engine version: ${metadata.version}`,
    `# Source commit: ${metadata.commit}`,
    `# Source describe: ${metadata.describe}`,
    ''
  ].join('\n');
  const [firstLine, ...rest] = content.split('\n');
  return [firstLine, ...header.split('\n'), ...rest].join('\n');
}

/** Unified typing imports at generated artifact head: container classes (Generic/Iterable/ItemsView/Iterator/
 *  KeysView/Mapping/ValuesView/overload) + vector classes (List/Tuple) + body common names
 *  (Any) + signature reference face (Callable/Dict/Union, used by createEntity series/addWatcher etc.
 *  signatures) covered in one statement. Multi-line via parentheses implicit continuation (no trailing backslash -- PEP8 prefers bracket continuation,
 *  and backslash easily lets editors swallow trailing whitespace); imports placed as the artifact's first statement to avoid "use before import". */
const TYPING_IMPORT_LINES: string[] = [
  'from typing import (Any, BinaryIO, Callable, Dict, Generic, IO, Iterable, ItemsView, Iterator, KeysView,',
  '    List, Mapping, Sequence, TextIO, Tuple, TypeVar, TypedDict, Union, ValuesView, overload)',
  ''
];

/** Engine-domain public type aliases (user ruling 2026-11-09): symbol signatures reference Address/Callback/
 *  WatcherValue/Vector3Like, previously referenced but undefined; generated .pyi was full of unbound names
 *  (Pylance/mypy reported undefined entry by entry, incomplete type face). Aliases placed uniformly after the vector classes
 *  (Vector3Like's RHS directly references Vector3; emission order ensures definition precedes use, not relying on
 *  forward-reference evaluation within stubs); semantics aligned with engine: Address is integer address value, Callback is
 *  callback with no return, WatcherValue is any value read by watcher, Vector3Like accepts
 *  Vector3 or same-shape three-element sequence. */
function emitKbeDomainAliases(lines: string[]): void {
  lines.push('');
  lines.push('# KBEngine 引擎域公共类型别名(签名引用面,自洽定义)');
  lines.push('Address = int');
  lines.push('Callback = Callable[..., None]');
  lines.push('TimerCallback = Callable[[int], Any]');
  lines.push('FileDescriptorCallback = Callable[[int], Any]');
  lines.push('DatabaseCommandResult = Union[List[List[str]], None]');
  lines.push('DatabaseCommandCallback = Callable[[DatabaseCommandResult, Union[int, None], Union[int, None], Union[str, None]], Any]');
  lines.push('PyBots = Any');
  lines.push('WatcherValue = Any');
  lines.push('Vector3Like = Union[Vector3, Tuple[float, float, float], List[float]]');
}

/** Signature aliases used by role-specific module APIs; kept local to the
 * generated view so entries such as TimerCallback never become visible in a
 * different process catalog. */
function emitKbeProcessApiAliases(lines: string[], role: PythonProcess): void {
  lines.push('Callback = Callable[..., Any]');
  lines.push('TimerCallback = Callable[[int], Any]');
  lines.push('FileDescriptorCallback = Callable[[int], Any]');
  lines.push('DatabaseCommandResult = Union[List[List[str]], None]');
  lines.push('DatabaseCommandCallback = Callable[[DatabaseCommandResult, Union[int, None], Union[int, None], Union[str, None]], Any]');
  if (role === 'bots') { lines.push('PyBots = Any'); }
}

/** Generate read-only stub document: per-symbol class/def + docstring + engine typings anchor */
export function buildKbeStubDocument(process?: PythonProcess | null): KbeStubDocument {
  if (process) {
    const lines = [`# KBEngine process: ${process}`, ...TYPING_IMPORT_LINES];
    emitKbeProcessApiAliases(lines, process);
    const symbolLines: Record<string, number> = {};
    for (const symbol of filterKbeSymbols('', process)) {
      lines.push('');
      const signatures = symbol.signature.split('\n');
      if (signatures.length > 1) { lines.push('@overload'); }
      symbolLines[symbol.name] = lines.length;
      signatures.forEach((signature, index) => {
        if (index > 0) { lines.push('@overload'); }
        lines.push(symbol.kind === 'variable' ? signature : `${signature}: ...`);
      });
    }
    return { content: lines.join('\n'), symbolLines };
  }
  const lines: string[] = [
    '# KBEngine Python API 内置桩(kode 提供,只读)',
    '#',
    '# 跳转目标为本桩文档;各符号下方标注引擎源码 typings 锚点',
    '# (sourceFile:sourceLine,逐条可回验)。',
    '# KBEntity 为 kode 内置别名(= Entity),对齐项目侧 kbe.KBEntity 基类习惯。',
    `# Coverage: ${KBE_SYMBOL_CATALOG_NOTE}`,
    '',
    ...TYPING_IMPORT_LINES
  ];
  const symbolLines = emitKbeStubBody(lines);
  emitKbeContainerStubClasses(lines, symbolLines);
  emitKbeVectorStubClasses(lines, symbolLines);
  emitKbeDomainAliases(lines);
  appendCatalogFootnote(lines);
  return { content: lines.join('\n'), symbolLines };
}

/** Summary wraps at fixed width to keep stub document readable at normal window width */
function wrapSummary(summary: string, width = 72): string[] {
  const words = summary.split(' ');
  const wrapped: string[] = [];
  let current = '';
  for (const word of words) {
    if (current && current.length + 1 + word.length > width) {
      wrapped.push(current);
      current = word;
      continue;
    }
    current = current ? `${current} ${word}` : word;
  }
  // Unreachable (batch 109 determination): summaries all come from KBE_SYMBOLS literals and are all non-empty,
  // split(' ') produces at least one word; at loop end current is always non-empty, so the false arm never triggers
  // path (sole caller buildKbeStubDocument, no external input source).
  /* istanbul ignore start */
  if (current) {
    wrapped.push(current);
  }
  /* istanbul ignore stop */
  return wrapped;
}

/** URI string of jump target (assembly side vscode.Uri.parse into Location) */
export function buildKbeStubUriString(process?: PythonProcess | null): string {
  return `${KBE_SCHEME}:${KBE_STUB_PATH}${process ? `?process=${process}` : ''}`;
}

export function kbeStubProcessFromQuery(query: string | undefined): PythonProcess | null {
  const role = query?.startsWith('process=') ? query.slice('process='.length) : '';
  return PYTHON_PROCESSES.includes(role as PythonProcess) ? role as PythonProcess : null;
}
