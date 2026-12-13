// 生成的 API 文档库 TS 镜像(C-21)。禁手工编辑——
// 由 scripts/generate-api-docs.mjs 从 docs/knowledge/api-*.md 抽取,
// 与 crates/kode-server/assets/api-docs.json 同源(tests/apiDocsParity.test.ts 锁一致)。

/** 单条 API 文档条目(与 kode-server assets/api-docs.json 同 schema) */
export interface ApiDocEntry {
  readonly member: string;
  readonly owner: string;
  readonly domain: string;
  readonly kind: 'method' | 'callback' | 'attr' | 'constant';
  readonly signature: string;
  readonly qualifier: string;
  readonly summaryEn: string;
  readonly summaryZh: string;
  readonly sourceRefs: readonly string[];
  readonly page: string;
}

export const API_DOC_LIBRARY_VERSION = 1;
export const API_DOC_ENTRY_COUNT = 288;

export const API_DOC_ENTRIES: readonly ApiDocEntry[] = [
  {
    "member": "addTimer",
    "owner": "entity",
    "domain": "base",
    "kind": "method",
    "signature": "entity.addTimer(initialOffset, repeatOffset=0, userArg=0) -> int",
    "qualifier": "",
    "summaryEn": "Registers a timer: first fire after initialOffset seconds, then every repeatOffset seconds (repeat <= 0 means fire once). Each fire invokes entity.onTimer(timerID, userArg); userArg must be an int. Returns the timer id for delTimer. Shared impl: entity_macro.h:1387 (CLASS::pyAddTimer → ScriptTimersUtil::addTimer, :1391).",
    "summaryZh": "注册定时器：initialOffset 秒后首次触发，之后每 repeatOffset 秒一次 （repeat <= 0 表示只触发一次）。每次触发调用 entity.onTimer(timerID, userArg)；userArg 必须为整数。返回供 delTimer 使用的定时器 id。共享实现：entity_macro.h:1387 （CLASS::pyAddTimer → ScriptTimersUtil::addTimer，:1391）。",
    "sourceRefs": [
      "entity_macro.h:1387"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "cell",
    "owner": "entity",
    "domain": "base",
    "kind": "attr",
    "signature": "entity.cell",
    "qualifier": "read-only attr",
    "summaryEn": "EntityCall to the cell part, None until a cell exists. Getter entity.cpp:750 (pyGetCellEntityCall), table :36.",
    "summaryZh": "cell 部分的 EntityCall；尚无 cell 时为 None。getter entity.cpp:750（pyGetCellEntityCall），方法表 :36。",
    "sourceRefs": [
      "entity.cpp:750"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "cellData",
    "owner": "entity",
    "domain": "base",
    "kind": "attr",
    "signature": "entity.cellData",
    "qualifier": "dict attr",
    "summaryEn": "Holds the cell properties while no cell exists (.def defaults plus position, direction, spaceID); the dict is consumed (deleted) when the cell entity is created. Installed as a real instance attribute via PyObject_SetAttrString(this, \"cellData\", ...) — entity.cpp:238-241 (installCellDataAttr), dict lifecycle :221-236.",
    "summaryZh": "cell 未创建期间暂存 cell 属性（.def 默认值加 position、direction、 spaceID）；cell 实体创建后该 dict 被消费（删除）。以真实实例属性形式 安装：PyObject_SetAttrString(this, \"cellData\", ...)—— entity.cpp:238-241（installCellDataAttr），dict 生命周期 :221-236。",
    "sourceRefs": [
      "entity.cpp:238-241"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "className",
    "owner": "entity",
    "domain": "base",
    "kind": "attr",
    "signature": "entity.className",
    "qualifier": "read-only, int32",
    "summaryEn": "Shared entity id (same across base/cell/client views), class name, and destroyed flag. From the shared macro: entity_macro.h:33-35 (table), getters :689 (pyGetID), :1491 (pyGetIsDestroyed), :1496 (pyGetClassName).",
    "summaryZh": "共享实体 id（base/cell/client 三侧一致）、类名、已销毁标志。来自共享宏： entity_macro.h:33-35（方法表），getter :689（pyGetID）、:1491 （pyGetIsDestroyed）、:1496（pyGetClassName）。",
    "sourceRefs": [
      "entity_macro.h:33-35"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "client",
    "owner": "entity",
    "domain": "base",
    "kind": "attr",
    "signature": "entity.client",
    "qualifier": "read-only attr",
    "summaryEn": "EntityCall to the attached client, None when no client is bound. On the base Entity this getter exists (entity.cpp:800, table :37) but is only populated for Proxy-carried clients (see §7).",
    "summaryZh": "挂接客户端的 EntityCall；无客户端绑定时为 None。base Entity 上该 getter 存在（entity.cpp:800，方法表 :37），但只有 Proxy 携带的客户端 才会填充它（见 §7）。",
    "sourceRefs": [
      "entity.cpp:800"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "createCellEntity",
    "owner": "entity",
    "domain": "base",
    "kind": "method",
    "signature": "entity.createCellEntity(cellEntityCall)",
    "qualifier": "",
    "summaryEn": "Asks cellapp to create this entity's cell part in the space of cellEntityCall (must be a **direct** cell EntityCall — you cannot pass someBaseRef.cell across a base ref; route it through a base method that carries the direct call). Creation info comes from cellData (.def defaults + position/direction/spaceID). Impl entity.cpp:1416; type checks :1435-1439 (arg must be a direct ENTITYCALL_TYPE_CELL call) → Baseapp::createCellEntity (:1464). Failure raises onCreateCellFailure.",
    "summaryZh": "请求 cellapp 在 cellEntityCall 所在 space 创建本实体的 cell 部分 （必须传**直接** cell EntityCall——不能跨 base 引用传 someBaseRef.cell；须经携带直接调用的 base 方法中转）。创建信息取自 cellData（.def 默认值 + position/direction/spaceID）。实现 entity.cpp:1416；类型检查 :1435-1439（参数必须是直接 ENTITYCALL_TYPE_CELL 调用）→ Baseapp::createCellEntity （:1464）。失败触发 onCreateCellFailure。",
    "sourceRefs": [
      "entity.cpp:1416"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "createCellEntityInNewSpace",
    "owner": "entity",
    "domain": "base",
    "kind": "method",
    "signature": "entity.createCellEntityInNewSpace(cellappIndex=None)",
    "qualifier": "",
    "summaryEn": "Creates a brand-new space (via cellappmgr) and puts this entity's cell into it. cellappIndex=None/0 → engine load balancer picks the cellapp; >0 targets cellapp index N (overflowing indices wrap: with 3 running cellapps, index 4 → cellapp 1). Works well combined with KBEngine.APP_FLAGS_NOT_PARTCIPATING_LOAD_BALANCING to pin large maps. entity.cpp:28 (table), impl :1487-1508 → Baseapp::createCellEntityInNewSpace (:1507).",
    "summaryZh": "（经 cellappmgr）新建 space 并把本实体的 cell 放入其中。 cellappIndex=None/0 → 引擎负载均衡器选 cellapp；>0 指定 cellapp 序号 （索引溢出回绕：3 个存活 cellapp 时，索引 4 → cellapp 1）。与 KBEngine.APP_FLAGS_NOT_PARTCIPATING_LOAD_BALANCING 组合可将大地图固定 在指定 cellapp。方法表 entity.cpp:28，实现 :1487-1508 → Baseapp::createCellEntityInNewSpace（:1507）。",
    "sourceRefs": [
      "entity.cpp:28"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "databaseID",
    "owner": "entity",
    "domain": "base",
    "kind": "attr",
    "signature": "entity.databaseID",
    "qualifier": "read-only, uint64",
    "summaryEn": "Permanent id; 0 means never archived. Getter entity.cpp:769 (pyGetDBID).",
    "summaryZh": "永久 id；0 表示从未归档。getter entity.cpp:769（pyGetDBID）。",
    "sourceRefs": [
      "entity.cpp:769"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "databaseInterfaceName",
    "owner": "entity",
    "domain": "base",
    "kind": "attr",
    "signature": "entity.databaseInterfaceName",
    "qualifier": "read-only, str",
    "summaryEn": "Name of the dbmgr interface this entity persists through; empty string when databaseID == 0. Getter entity.cpp:783, table :38.",
    "summaryZh": "本实体持久化所经的 dbmgr 接口名；databaseID == 0 时为空串。getter entity.cpp:783，方法表 :38。",
    "sourceRefs": [
      "entity.cpp:783"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "delTimer",
    "owner": "entity",
    "domain": "base",
    "kind": "method",
    "signature": "entity.delTimer(id)",
    "qualifier": "",
    "summaryEn": "Removes a timer (\"All\" string removes all). Single-shot timers self-remove — delTimer on an already-removed id raises. entity_macro.h:18, impl :1407; invalid id path :1478 (ScriptTimersUtil::delTimer returns false → error).",
    "summaryZh": "移除定时器（字符串 \"All\" 移除全部）。单次定时器自动移除——对已移除的 id 调用会报错。entity_macro.h:18，实现 :1407；无效 id 路径 :1478 （ScriptTimersUtil::delTimer 返回 false → 报错）。",
    "sourceRefs": [
      "entity_macro.h:18"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "deregisterEvent",
    "owner": "entity",
    "domain": "base",
    "kind": "method",
    "signature": "entity.deregisterEvent(eventName, callback)",
    "qualifier": "",
    "summaryEn": "Per-entity event dispatch (engine events like onCreateCellFailure-style notifications and user events). entity_macro.h:21-23 (table), impls :1126 (pyRegisterEvent), :1162 (pyDeregisterEvent), :1198 (pyFireEvent).",
    "summaryZh": "实体级事件分发（引擎事件与用户事件）。entity_macro.h:21-23（方法表）， 实现 :1126（pyRegisterEvent）、:1162（pyDeregisterEvent）、:1198 （pyFireEvent）。",
    "sourceRefs": [
      "entity_macro.h:21-23"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "destroy",
    "owner": "entity",
    "domain": "base",
    "kind": "method",
    "signature": "entity.destroy(deleteFromDB=False, writeToDB=True)",
    "qualifier": "",
    "summaryEn": "Destroys the base part. If a cell part exists it must be destroyed first (destroyCellEntity); destroying while the cell is still being created is deferred until onGetCell (entity.cpp:641 warning). deleteFromDB=True removes the DB record; writeToDB=True (default) archives before teardown, ignored when deleteFromDB is True. Keyword or positional args accepted (METH_VARARGS | METH_KEYWORDS, entity_macro.h:20; parse entity.cpp:663-676; teardown Entity::onDestroyEntity entity.cpp:698-731). Object-reference semantics after destroy (garbages, strong refs) are covered once in [entity-lifecycle-referen",
    "summaryZh": "销毁 base 部分。若 cell 部分尚存必须先 destroyCellEntity；cell 仍在 创建中时销毁被**推迟**到 onGetCell 之后（entity.cpp:641 告警）。 deleteFromDB=True 删除数据库记录；writeToDB=True（默认）在拆除前 归档，deleteFromDB=True 时被忽略。支持关键字或位置参数 （METH_VARARGS | METH_KEYWORDS，entity_macro.h:20；解析 entity.cpp:663-676；拆除 Entity::onDestroyEntity entity.cpp:698-731）。销毁后的对象引用语义（garbages、强引用）统一 记载于 [entity-lifecycle-reference](entity-lifecycle-reference.md)。",
    "sourceRefs": [
      "entity.cpp:641",
      "entity_macro.h:20",
      "entity.cpp:663-676"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "destroyCellEntity",
    "owner": "entity",
    "domain": "base",
    "kind": "method",
    "signature": "entity.destroyCellEntity()",
    "qualifier": "",
    "summaryEn": "Requests destruction of the cell part; errors when there is no cell. Table entity.cpp:29, entry entity.cpp:593 (pyDestroyCellEntity), cellapp message :586 (CellappInterface::onDestroyCellEntityFromBaseapp).",
    "summaryZh": "请求销毁 cell 部分；无 cell 时报错。方法表 entity.cpp:29，入口 entity.cpp:593（pyDestroyCellEntity），cellapp 消息 :586 （CellappInterface::onDestroyCellEntityFromBaseapp）。",
    "sourceRefs": [
      "entity.cpp:29",
      "entity.cpp:593"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "fireEvent",
    "owner": "entity",
    "domain": "base",
    "kind": "method",
    "signature": "entity.fireEvent(eventName, *args)",
    "qualifier": "",
    "summaryEn": "Per-entity event dispatch (engine events like onCreateCellFailure-style notifications and user events). entity_macro.h:21-23 (table), impls :1126 (pyRegisterEvent), :1162 (pyDeregisterEvent), :1198 (pyFireEvent).",
    "summaryZh": "实体级事件分发（引擎事件与用户事件）。entity_macro.h:21-23（方法表）， 实现 :1126（pyRegisterEvent）、:1162（pyDeregisterEvent）、:1198 （pyFireEvent）。",
    "sourceRefs": [
      "entity_macro.h:21-23"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "getComponent",
    "owner": "entity",
    "domain": "base",
    "kind": "method",
    "signature": "entity.getComponent(componentName, all=False)",
    "qualifier": "",
    "summaryEn": "Returns attached component instance(s) of the given type; all=True returns every instance, otherwise the first (or an empty result). entity_macro.h:24,1276-1355 (pyGetComponent; all parsed from a bool kwarg :1354).",
    "summaryZh": "返回挂接在实体上的指定类型组件实例；all=True 返回全部实例，否则返回 第一个（或空）。entity_macro.h:24,1276-1355（pyGetComponent；all 由布尔 kwarg 解析 :1354）。",
    "sourceRefs": [
      "entity_macro.h:24"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "id",
    "owner": "entity",
    "domain": "base",
    "kind": "attr",
    "signature": "entity.id",
    "qualifier": "read-only, int32",
    "summaryEn": "Shared entity id (same across base/cell/client views), class name, and destroyed flag. From the shared macro: entity_macro.h:33-35 (table), getters :689 (pyGetID), :1491 (pyGetIsDestroyed), :1496 (pyGetClassName).",
    "summaryZh": "共享实体 id（base/cell/client 三侧一致）、类名、已销毁标志。来自共享宏： entity_macro.h:33-35（方法表），getter :689（pyGetID）、:1491 （pyGetIsDestroyed）、:1496（pyGetClassName）。",
    "sourceRefs": [
      "entity_macro.h:33-35"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "isDestroyed",
    "owner": "entity",
    "domain": "base",
    "kind": "attr",
    "signature": "entity.isDestroyed",
    "qualifier": "read-only, int32",
    "summaryEn": "Shared entity id (same across base/cell/client views), class name, and destroyed flag. From the shared macro: entity_macro.h:33-35 (table), getters :689 (pyGetID), :1491 (pyGetIsDestroyed), :1496 (pyGetClassName).",
    "summaryZh": "共享实体 id（base/cell/client 三侧一致）、类名、已销毁标志。来自共享宏： entity_macro.h:33-35（方法表），getter :689（pyGetID）、:1491 （pyGetIsDestroyed）、:1496（pyGetClassName）。",
    "sourceRefs": [
      "entity_macro.h:33-35"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onCreateCellFailure",
    "owner": "entity",
    "domain": "base",
    "kind": "callback",
    "signature": "entity.onCreateCellFailure()",
    "qualifier": "callback",
    "summaryEn": "Cell creation request failed. entity.cpp:877-884.",
    "summaryZh": "cell 创建请求失败。entity.cpp:877-884。",
    "sourceRefs": [
      "entity.cpp:877-884"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onDestroy",
    "owner": "entity",
    "domain": "base",
    "kind": "callback",
    "signature": "entity.onDestroy()",
    "qualifier": "callback",
    "summaryEn": "Fired after the base part is actually destroyed. entity.cpp:164-169.",
    "summaryZh": "base 部分真正销毁之后触发。entity.cpp:164-169。",
    "sourceRefs": [
      "entity.cpp:164-169"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onGetCell",
    "owner": "entity",
    "domain": "base",
    "kind": "callback",
    "signature": "entity.onGetCell()",
    "qualifier": "callbacks",
    "summaryEn": "Cell part attached (onGetCell, entity.cpp:1014-1032; auto-destroy fallback :1037) / cell part detached (onLoseCell, entity.cpp:1052-1065; auto-destroy fallback :1069). The source material's advice stands: a self.destroy() in onLoseCell is the reliable place to tear down the base part.",
    "summaryZh": "cell 部分挂接（onGetCell，entity.cpp:1014-1032；自动销毁兜底 :1037）/ cell 部分卸下（onLoseCell，entity.cpp:1052-1065；自动销毁 兜底 :1069）。源料的建议成立：在 onLoseCell 里 self.destroy() 是 拆除 base 部分的可靠时机。",
    "sourceRefs": [
      "entity.cpp:1014-1032",
      "entity.cpp:1052-1065"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onLoseCell",
    "owner": "entity",
    "domain": "base",
    "kind": "callback",
    "signature": "entity.onLoseCell()",
    "qualifier": "callbacks",
    "summaryEn": "Cell part attached (onGetCell, entity.cpp:1014-1032; auto-destroy fallback :1037) / cell part detached (onLoseCell, entity.cpp:1052-1065; auto-destroy fallback :1069). The source material's advice stands: a self.destroy() in onLoseCell is the reliable place to tear down the base part.",
    "summaryZh": "cell 部分挂接（onGetCell，entity.cpp:1014-1032；自动销毁兜底 :1037）/ cell 部分卸下（onLoseCell，entity.cpp:1052-1065；自动销毁 兜底 :1069）。源料的建议成立：在 onLoseCell 里 self.destroy() 是 拆除 base 部分的可靠时机。",
    "sourceRefs": [
      "entity.cpp:1014-1032",
      "entity.cpp:1052-1065"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onPreArchive",
    "owner": "entity",
    "domain": "base",
    "kind": "callback",
    "signature": "entity.onPreArchive() -> bool",
    "qualifier": "callback",
    "summaryEn": "Called before an archive write; returning False aborts this write, True (or absence of the callback) proceeds. Invoked inside Entity::onCellWriteToDBCompleted before the write — entity.cpp:1294-1305.",
    "summaryZh": "归档写入前调用；返回 False 中止本次写入，返回 True（或未实现该回调）则 继续。在 Entity::onCellWriteToDBCompleted 内、写入前触发—— entity.cpp:1294-1305。",
    "sourceRefs": [
      "entity.cpp:1294-1305"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onRestore",
    "owner": "entity",
    "domain": "base",
    "kind": "callback",
    "signature": "entity.onRestore()",
    "qualifier": "callback",
    "summaryEn": "Called when this entity is recreated on another baseapp after the original baseapp crashed (backup/restore flow; handlers in kbe/src/server/baseapp/restore_entity_handler.cpp). entity.cpp:1077-1083.",
    "summaryZh": "原 baseapp 崩溃后本实体在别的 baseapp 上重建（备份/恢复流程，处理器见 kbe/src/server/baseapp/restore_entity_handler.cpp）时触发。 entity.cpp:1077-1083。",
    "sourceRefs": [
      "entity.cpp:1077-1083"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onTimer",
    "owner": "entity",
    "domain": "base",
    "kind": "callback",
    "signature": "entity.onTimer(timerHandle, userData)",
    "qualifier": "callback",
    "summaryEn": "Timer callback; must be defined on the base part. Raised from Entity::onTimer (kbe/src/server/baseapp/entity.cpp:1658-1662).",
    "summaryZh": "定时器回调；必须定义在 base 部分。由 Entity::onTimer 触发 （kbe/src/server/baseapp/entity.cpp:1658-1662）。",
    "sourceRefs": [
      "kbe/src/server/baseapp/entity.cpp:1658-1662"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onWriteToDB",
    "owner": "entity",
    "domain": "base",
    "kind": "callback",
    "signature": "entity.onWriteToDB(cellData)",
    "qualifier": "callback",
    "summaryEn": "The last mutation point before the DB write: fires in Entity::onCellWriteToDBCompleted after onPreArchive, **before** serialization for dbmgr (entity.cpp:1295-1310); the write-completion callback is the callback of writeToDB(callback) (entity.cpp:1239-1289). cellData binds to the internal snapshot dict cellDataDict_ (entity.h:276), not the self.cellData attribute (deleted in onGetCell :1024); None iff the script module has no cell face, else the last backup snapshot or defaults — never live cellapp values. Calling writeToDB inside loops forever.",
    "summaryZh": "base 侧入库前的最后变更点：Entity::onCellWriteToDBCompleted 在 onPreArchive 之后、序列化送 dbmgr **之前**触发（entity.cpp:1295-1310）； 写库完成回调是 writeToDB(callback) 的 callback （onWriteToDBCallback entity.cpp:1239-1289）。cellData 绑定内部快照 dict cellDataDict_（entity.h:276），不是 self.cellData 属性 （onGetCell 即删 :1024）；脚本模块无 cell 面时为 None，否则是最后一 次备份快照或构造默认值——绝非 cellapp 活值。回调内再调 writeToDB 会无限循环。",
    "sourceRefs": [
      "entity.cpp:1295-1310",
      "entity.cpp:1239-1289",
      "entity.h:276"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "registerEvent",
    "owner": "entity",
    "domain": "base",
    "kind": "method",
    "signature": "entity.registerEvent(eventName, callback)",
    "qualifier": "",
    "summaryEn": "Per-entity event dispatch (engine events like onCreateCellFailure-style notifications and user events). entity_macro.h:21-23 (table), impls :1126 (pyRegisterEvent), :1162 (pyDeregisterEvent), :1198 (pyFireEvent).",
    "summaryZh": "实体级事件分发（引擎事件与用户事件）。entity_macro.h:21-23（方法表）， 实现 :1126（pyRegisterEvent）、:1162（pyDeregisterEvent）、:1198 （pyFireEvent）。",
    "sourceRefs": [
      "entity_macro.h:21-23"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "shouldAutoArchive",
    "owner": "entity",
    "domain": "base",
    "kind": "attr",
    "signature": "entity.shouldAutoArchive",
    "qualifier": "get/set",
    "summaryEn": "Auto-archive / auto-backup strategy: True, False, or KBEngine.NEXT_ONLY (one scheduled pass, then flips to False). The archiver periodically sweeps entities using these flags — kbe/src/server/baseapp/archiver.cpp (sweep timer; flag handling entity.cpp:842-899 getters/setters, table entity.cpp:40-41).",
    "summaryZh": "自动归档 / 自动备份策略：True、False 或 KBEngine.NEXT_ONLY （下一调度周期执行一次后自动翻转为 False）。归档器周期性按这些标志扫描 实体——kbe/src/server/baseapp/archiver.cpp（扫描定时器；标志处理见 getter/setter entity.cpp:842-899，方法表 entity.cpp:40-41）。",
    "sourceRefs": [
      "entity.cpp:842-899",
      "entity.cpp:40-41"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "shouldAutoBackup",
    "owner": "entity",
    "domain": "base",
    "kind": "attr",
    "signature": "entity.shouldAutoBackup",
    "qualifier": "get/set",
    "summaryEn": "Auto-archive / auto-backup strategy: True, False, or KBEngine.NEXT_ONLY (one scheduled pass, then flips to False). The archiver periodically sweeps entities using these flags — kbe/src/server/baseapp/archiver.cpp (sweep timer; flag handling entity.cpp:842-899 getters/setters, table entity.cpp:40-41).",
    "summaryZh": "自动归档 / 自动备份策略：True、False 或 KBEngine.NEXT_ONLY （下一调度周期执行一次后自动翻转为 False）。归档器周期性按这些标志扫描 实体——kbe/src/server/baseapp/archiver.cpp（扫描定时器；标志处理见 getter/setter entity.cpp:842-899，方法表 entity.cpp:40-41）。",
    "sourceRefs": [
      "entity.cpp:842-899",
      "entity.cpp:40-41"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "writeToDB",
    "owner": "entity",
    "domain": "base",
    "kind": "method",
    "signature": "entity.writeToDB(callback=None, shouldAutoLoad=False, dbInterfaceName=\"default\")",
    "qualifier": "",
    "summaryEn": "Archives the entity to the database. callback(success, baseEntity) fires when the dbmgr write completes (onWriteToDBCallback, entity.cpp:1239-1290). shouldAutoLoad=True marks the record for auto-load at server start (then onAutoLoadEntityCreate / createEntityAnywhereFromDBID runs — see [api-baseapp](api-baseapp.md) §8). Core write path Entity::writeToDB entity.cpp:1141-1185; script entry entity_macro.h:19,832.",
    "summaryZh": "把实体归档进数据库。dbmgr 写入完成后触发 callback(success, baseEntity)（onWriteToDBCallback， entity.cpp:1239-1290）。shouldAutoLoad=True 把记录标记为开服自动加载 （届时走 onAutoLoadEntityCreate / createEntityAnywhereFromDBID——见 [api-baseapp](api-baseapp.md) §8）。核心写路径 Entity::writeToDB entity.cpp:1141-1185；脚本入口 entity_macro.h:19,832。",
    "sourceRefs": [
      "entity.cpp:1239-1290",
      "entity.cpp:1141-1185",
      "entity_macro.h:19"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "address",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.address() -> (ip, port)",
    "qualifier": "",
    "summaryEn": "Address of the **internal** network interface as a (uint32 ip, uint32 port) tuple (numeric, network byte order). Impl baseapp.cpp:5179.",
    "summaryZh": "**内部**网络接口地址，(uint32 ip, uint32 port) 元组（数值、网络字节 序）。实现 baseapp.cpp:5179。",
    "sourceRefs": [
      "baseapp.cpp:5179"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "addWatcher",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.addWatcher(path, dataType, getFunction)",
    "qualifier": "",
    "summaryEn": "Register/remove a watched variable under scripts/... for the monitoring system (GUIConsole/telnet). dataType is a basetype string (e.g. UINT32). getFunction is called with no args each time the watcher samples the value. kbe/src/lib/pyscript/pywatcher.cpp:184-185.",
    "summaryZh": "向监控系统（GUIConsole/telnet）注册/删除 scripts/... 下的监视变量。 dataType 为基础类型字符串（如 UINT32）。每次采样时无参调用 getFunction 取值。kbe/src/lib/pyscript/pywatcher.cpp:184-185。",
    "sourceRefs": [
      "kbe/src/lib/pyscript/pywatcher.cpp:184-185"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "baseAppData",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "attr",
    "signature": "KBEngine.baseAppData",
    "qualifier": "",
    "summaryEn": "Dict-like object **replicated across all baseapps**. Top-level assignments broadcast to every baseapp; mutations of a value's internals do **not** broadcast (the classic [1,2,3] vs [1,7,3] pitfall from the source material stands). Keys/values must be serializable by the engine. Writes trigger onBaseAppData / onBaseAppDataDel everywhere. Installed baseapp.cpp:461 (GlobalDataClient(DBMGR_TYPE, GlobalDataServer::BASEAPP_DATA), :457); change ingestion baseapp.cpp:3654+.",
    "summaryZh": "**跨所有 baseapp 复制**的 dict 型对象。顶层赋值向全部 baseapp 广播；修改 值内部**不会**广播（源料的 [1,2,3] vs [1,7,3] 陷阱成立）。键值须经 引擎序列化。写入在所有进程触发 onBaseAppData / onBaseAppDataDel。 安装 baseapp.cpp:461 （GlobalDataClient(DBMGR_TYPE, GlobalDataServer::BASEAPP_DATA)，:457）； 变更接收 baseapp.cpp:3654+。",
    "sourceRefs": [
      "baseapp.cpp:461",
      "baseapp.cpp:3654"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "charge",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.charge(ordersID, dbID, byteDatas, pycallback)",
    "qualifier": "",
    "summaryEn": "Billing request forwarded to the interfaces process. pycallback prototype: (orderID, dbID, success, datas), invoked when interfaces calls chargeResponse. Entry baseapp.cpp:3435; the loss/unknown-order path raises the entry-script callback onLoseChargeCB (baseapp.cpp:3603).",
    "summaryZh": "计费请求转发到 interfaces 进程。pycallback 原型： (orderID, dbID, success, datas)，interfaces 调用 chargeResponse 时触发。 入口 baseapp.cpp:3435；订单丢失/未知路径触发入口脚本回调 onLoseChargeCB（baseapp.cpp:3603）。",
    "sourceRefs": [
      "baseapp.cpp:3435",
      "baseapp.cpp:3603"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "component",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "attr",
    "signature": "KBEngine.component",
    "qualifier": "",
    "summaryEn": "Read-only string naming the running component type — 'baseapp' on this process. kbe/src/lib/pyscript/script.cpp:248.",
    "summaryZh": "只读字符串，标明当前运行的组件类型——本进程为 'baseapp'。 kbe/src/lib/pyscript/script.cpp:248。",
    "sourceRefs": [
      "kbe/src/lib/pyscript/script.cpp:248"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "createEntity",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.createEntity(entityType, params=None) -> Entity",
    "qualifier": "",
    "summaryEn": "Alias of createEntityLocally — same handler (baseapp.cpp:431).",
    "summaryZh": "createEntityLocally 的别名——同一处理函数（baseapp.cpp:431）。",
    "sourceRefs": [
      "baseapp.cpp:431"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "createEntityAnywhere",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.createEntityAnywhere(entityType, params=None, callback=None)",
    "qualifier": "",
    "summaryEn": "Asks baseappmgr to pick a suitable baseapp and create the entity there; preferred over createEntityLocally for load balancing. callback(entityCall | None) fires on completion. Entry baseapp.cpp:986 (sends onCreateEntityAnywhere to baseappmgr); the chosen baseapp executes it via the interface handler (baseapp_interface.h:116), callback delivered through onCreateEntityAnywhereCallback (baseapp_interface.h:119).",
    "summaryZh": "请求 baseappmgr 挑选合适的 baseapp 创建实体；出于负载均衡优先于 createEntityLocally。完成后 callback(entityCall | None) 触发。入口 baseapp.cpp:986（向 baseappmgr 发 onCreateEntityAnywhere）；被选中的 baseapp 经接口处理函数执行（baseapp_interface.h:116），回调经 onCreateEntityAnywhereCallback 送回（baseapp_interface.h:119）。",
    "sourceRefs": [
      "baseapp.cpp:986",
      "baseapp_interface.h:116",
      "baseapp_interface.h:119"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "createEntityAnywhereFromDBID",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.createEntityAnywhereFromDBID(entityType, dbID, callback=None, dbInterfaceName=\"default\")",
    "qualifier": "",
    "summaryEn": "Same as above but baseappmgr chooses the target baseapp. Entry baseapp.cpp:1440.",
    "summaryZh": "同上，但由 baseappmgr 选择目标 baseapp。入口 baseapp.cpp:1440。",
    "sourceRefs": [
      "baseapp.cpp:1440"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "createEntityFromDBID",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.createEntityFromDBID(entityType, dbID, callback=None, dbInterfaceName=\"default\")",
    "qualifier": "",
    "summaryEn": "Loads the archived entity from the database **onto this baseapp**. If the entity is already checked out, the callback receives a reference to the existing entity. Callback: (baseRef, databaseID, wasActive); on failure (None, 0, False). Entry baseapp.cpp:1088.",
    "summaryZh": "从数据库加载已归档实体，落在本 baseapp 上。若实体已被检出（checked out），回调返回既有实体的引用。回调：(baseRef, databaseID, wasActive)； 失败时 (None, 0, False)。入口 baseapp.cpp:1088。",
    "sourceRefs": [
      "baseapp.cpp:1088"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "createEntityLocally",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.createEntityLocally(entityType, params=None) -> Entity",
    "qualifier": "",
    "summaryEn": "Creates a new base entity **on this baseapp** and returns the direct entity object immediately — no callback, no round trip. Use when you must manage the life cycle (control when destroy happens) or touch attributes not exposed through EntityCall; some APIs require a direct reference (e.g. Proxy.giveClientTo). Registration maps both createEntity and createEntityLocally to the same handler (baseapp.cpp:431-432; entry baseapp.cpp:959).",
    "summaryZh": "在**本 baseapp** 上新建 base 实体，立即返回直接实体对象——无回调、无网络 往返。需要掌管生命周期（控制 destroy 时机）或访问 EntityCall 未暴露的 属性时使用；部分 API 只接受直接引用（如 Proxy.giveClientTo）。 注册处将 createEntity 与 createEntityLocally 映射到同一处理函数 （baseapp.cpp:431-432；入口 baseapp.cpp:959）。",
    "sourceRefs": [
      "baseapp.cpp:431-432",
      "baseapp.cpp:959"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "createEntityRemotely",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.createEntityRemotely(entityType, baseMB, params=None, callback=None)",
    "qualifier": "",
    "summaryEn": "Like createEntityAnywhere but pinned to the baseapp owning baseMB (a base EntityCall). Entry baseapp.cpp:1028; remote path baseapp_interface.h:122-125.",
    "summaryZh": "同 createEntityAnywhere，但固定在 baseMB（base EntityCall）所属的 baseapp 上创建。入口 baseapp.cpp:1028；远端路径 baseapp_interface.h:122-125。",
    "sourceRefs": [
      "baseapp.cpp:1028",
      "baseapp_interface.h:122-125"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "createEntityRemotelyFromDBID",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.createEntityRemotelyFromDBID(entityType, dbID, baseMB, callback=None, dbInterfaceName=\"default\")",
    "qualifier": "",
    "summaryEn": "Loads from the database onto the baseapp owning baseMB. Entry baseapp.cpp:1966.",
    "summaryZh": "从数据库加载，落到 baseMB 所属 baseapp。入口 baseapp.cpp:1966。",
    "sourceRefs": [
      "baseapp.cpp:1966"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "debugTracing",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.debugTracing()",
    "qualifier": "",
    "summaryEn": "Prints the engine-tracked extended-object counters (FixedArray, FixedDict, Entity, EntityCall, ...). Non-zero counters at clean shutdown mean leaked engine-wrapped Python objects. entity_app.h:453 → kbe/src/lib/pyscript/py_gc.cpp:224 (PyGC::__py_debugTracing). For leaked entity instances see KBEngine.entities.garbages — [entity-lifecycle-reference](entity-lifecycle-reference.md).",
    "summaryZh": "输出引擎跟踪的扩展对象计数器（FixedArray、FixedDict、Entity、 EntityCall 等）。正常关服时计数非零即存在引擎封装对象的泄漏。 entity_app.h:453 → kbe/src/lib/pyscript/py_gc.cpp:224 （PyGC::__py_debugTracing）。泄漏实体实例另见 KBEngine.entities.garbages——[entity-lifecycle-reference](entity-lifecycle-reference.md)。",
    "sourceRefs": [
      "kbe/src/lib/pyscript/py_gc.cpp:224"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "deleteEntityByDBID",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.deleteEntityByDBID(entityType, dbID, callback=None, dbInterfaceName=\"default\")",
    "qualifier": "",
    "summaryEn": "Deletes the archived entity (and child-table rows) from the database. If the entity is currently checked out, deletion fails and the callback receives its entityCall; otherwise True. Entry baseapp.cpp:5189.",
    "summaryZh": "从数据库删除已归档实体（含属性生成的子表数据）。若实体正被检出，删除 失败且回调收到其 entityCall；成功则回调 True。入口 baseapp.cpp:5189。",
    "sourceRefs": [
      "baseapp.cpp:5189"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "delWatcher",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.delWatcher(path)",
    "qualifier": "",
    "summaryEn": "Register/remove a watched variable under scripts/... for the monitoring system (GUIConsole/telnet). dataType is a basetype string (e.g. UINT32). getFunction is called with no args each time the watcher samples the value. kbe/src/lib/pyscript/pywatcher.cpp:184-185.",
    "summaryZh": "向监控系统（GUIConsole/telnet）注册/删除 scripts/... 下的监视变量。 dataType 为基础类型字符串（如 UINT32）。每次采样时无参调用 getFunction 取值。kbe/src/lib/pyscript/pywatcher.cpp:184-185。",
    "sourceRefs": [
      "kbe/src/lib/pyscript/pywatcher.cpp:184-185"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "deregisterReadFileDescriptor",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.deregisterReadFileDescriptor(fileDescriptor)",
    "qualifier": "",
    "summaryEn": "Hooks a raw fd/socket into the engine's network dispatcher: callback(fd) fires on readability / writability. Baseapp registration baseapp.cpp:441-444 → kbe/src/lib/server/py_file_descriptor.cpp:35 and :22-31 (register/deregister against Components' dispatcher).",
    "summaryZh": "把裸 fd/socket 挂进引擎网络分发器：可读/可写时 callback(fd) 触发。 baseapp 注册 baseapp.cpp:441-444 → kbe/src/lib/server/py_file_descriptor.cpp:35 及 :22-31 （对 Components 的分发器 register/deregister）。",
    "sourceRefs": [
      "kbe/src/lib/server/py_file_descriptor.cpp:35"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "entities",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "attr",
    "signature": "KBEngine.entities",
    "qualifier": "",
    "summaryEn": "Live-entity registry for this process (ENTITY_ID → strong-ref PyObjectPtr). Lifetime/garbage semantics are documented once in [entity-lifecycle-reference](entity-lifecycle-reference.md); installed at kbe/src/lib/server/entity_app.h:411.",
    "summaryZh": "本进程存活实体注册表（ENTITY_ID → 强引用 PyObjectPtr）。生命周期/垃圾 语义统一记载于 [entity-lifecycle-reference](entity-lifecycle-reference.md)；安装位置 kbe/src/lib/server/entity_app.h:411。",
    "sourceRefs": [
      "kbe/src/lib/server/entity_app.h:411"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "executeRawDatabaseCommand",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.executeRawDatabaseCommand(command, callback=None, threadID=0, dbInterfaceName=\"default\")",
    "qualifier": "",
    "summaryEn": "Sends a raw DB command (SQL for MySQL) through dbmgr. Callback: (result, rows, insertid, error) — result is None when the command has no result set or errors; rows counts affected rows; insertid is mysql_insert_id()-like, MySQL-only; error is None unless failed. The source material's warning stands and is structural: if the entity is checked out, later archiving **overwrites** direct SQL edits — do not read/modify entity data this way. Entry baseapp.cpp:3214.",
    "summaryZh": "经 dbmgr 执行裸数据库命令（MySQL 即 SQL）。回调： (result, rows, insertid, error)——无结果集或出错时 result 为 None； rows 为受影响行数；insertid 类似 mysql_insert_id()，仅 MySQL 有意义； error 仅失败时非 None。源料的警告成立且是结构性的：实体被检出时，后续 归档会**覆盖**直接 SQL 写入——不要用它读写实体数据。入口 baseapp.cpp:3214。",
    "sourceRefs": [
      "baseapp.cpp:3214"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "genUUID64",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.genUUID64() -> uint64",
    "qualifier": "",
    "summaryEn": "Generates a 64-bit unique id: seconds-since-epoch plus a per-second 16-bit counter (kbe/src/lib/common/platform.h:738-770). Cross-process uniqueness needs the component global order in 1..65535 — the first call warns otherwise (kbe/src/lib/pyscript/script.cpp:96-101, registration :258). The 3.7 text attributes this to a baseapp startup parameter gus; at HEAD the guard reads g_componentGlobalOrder (see deviation table).",
    "summaryZh": "生成 64 位唯一 id：秒级时间戳 + 每秒循环的 16 位计数器 （kbe/src/lib/common/platform.h:738-770）。跨进程唯一性要求组件 global order 处于 1..65535，否则首次调用告警 （kbe/src/lib/pyscript/script.cpp:96-101，注册 :258）。3.7 文本把这一 前提归于 baseapp 启动参数 gus；HEAD 处守卫读的是 g_componentGlobalOrder（见差异表）。",
    "sourceRefs": [
      "kbe/src/lib/common/platform.h:738-770",
      "kbe/src/lib/pyscript/script.cpp:96-101"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "getAppFlags",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.getAppFlags() -> int",
    "qualifier": "",
    "summaryEn": "Process flags bitmask. Only two values exist at HEAD: APP_FLAGS_NONE = 0, APP_FLAGS_NOT_PARTCIPATING_LOAD_BALANCING = 0x1 (kbe/src/lib/common/common.h:348-352); set/get handlers baseapp.cpp:5785,5779. Compose with |. A baseapp flagged not-participating reports load differently to baseappmgr (onUpdateLoad sends flags_, baseapp.cpp:497-511).",
    "summaryZh": "进程标志位。HEAD 处仅两个取值：APP_FLAGS_NONE = 0、 APP_FLAGS_NOT_PARTCIPATING_LOAD_BALANCING = 0x1 （kbe/src/lib/common/common.h:348-352）；set/get 处理函数 baseapp.cpp:5785,5779。用 | 组合。不参与负载均衡的 baseapp 向 baseappmgr 上报的负载信息不同（onUpdateLoad 发送 flags_， baseapp.cpp:497-511）。",
    "sourceRefs": [
      "kbe/src/lib/common/common.h:348-352"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "getResFullPath",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.getResFullPath(res) -> str|None",
    "qualifier": "",
    "summaryEn": "Resource-path utilities over KBE_RES_PATH; matchPath/getResFullPath resolve a relative res path to absolute (getResFullPath returns None on miss), listPathRes filters by extension (str like \"txt|py\" or a tuple). All registered in entity_app.h:432-443. Path-resolution rules are covered in [fixed-directories-and-path-resolution](fixed-directories-and-path-resolution.md).",
    "summaryZh": "基于 KBE_RES_PATH 的资源路径工具；matchPath/getResFullPath 将相对 资源路径解析为绝对路径（getResFullPath 未命中返回 None）， listPathRes 按扩展名过滤（\"txt|py\" 形式的字符串或元组）。注册均在 entity_app.h:432-443。路径解析规则详见 [fixed-directories-and-path-resolution](fixed-directories-and-path-resolution.md)。",
    "sourceRefs": [
      "entity_app.h:432-443"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "getWatcher",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.getWatcher(path) -> value",
    "qualifier": "",
    "summaryEn": "Read one watcher value / list a watcher directory's entries from the engine's watcher tree. entity_app.h:447,450; impls :757,896.",
    "summaryZh": "读单个 watcher 值 / 列出 watcher 目录的条目。entity_app.h:447,450； 实现 :757,896。",
    "sourceRefs": [
      "entity_app.h:447"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "getWatcherDir",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.getWatcherDir(path) -> tuple",
    "qualifier": "",
    "summaryEn": "Read one watcher value / list a watcher directory's entries from the engine's watcher tree. entity_app.h:447,450; impls :757,896.",
    "summaryZh": "读单个 watcher 值 / 列出 watcher 目录的条目。entity_app.h:447,450； 实现 :757,896。",
    "sourceRefs": [
      "entity_app.h:447"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "globalData",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "attr",
    "signature": "KBEngine.globalData",
    "qualifier": "",
    "summaryEn": "Same contract as baseAppData but replicated across **baseapps and cellapps**; changes raise onGlobalData / onGlobalDataDel. kbe/src/lib/server/entity_app.h:419, callbacks :1308,1290.",
    "summaryZh": "契约同 baseAppData，但复制范围是 **baseapp + cellapp**；变更触发 onGlobalData / onGlobalDataDel。kbe/src/lib/server/entity_app.h:419， 回调 :1308,1290。",
    "sourceRefs": [
      "kbe/src/lib/server/entity_app.h:419"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "hasRes",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.hasRes(res) -> bool",
    "qualifier": "",
    "summaryEn": "Resource-path utilities over KBE_RES_PATH; matchPath/getResFullPath resolve a relative res path to absolute (getResFullPath returns None on miss), listPathRes filters by extension (str like \"txt|py\" or a tuple). All registered in entity_app.h:432-443. Path-resolution rules are covered in [fixed-directories-and-path-resolution](fixed-directories-and-path-resolution.md).",
    "summaryZh": "基于 KBE_RES_PATH 的资源路径工具；matchPath/getResFullPath 将相对 资源路径解析为绝对路径（getResFullPath 未命中返回 None）， listPathRes 按扩展名过滤（\"txt|py\" 形式的字符串或元组）。注册均在 entity_app.h:432-443。路径解析规则详见 [fixed-directories-and-path-resolution](fixed-directories-and-path-resolution.md)。",
    "sourceRefs": [
      "entity_app.h:432-443"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "isShuttingDown",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.isShuttingDown() -> bool",
    "qualifier": "",
    "summaryEn": "True once shutdown started. Impl baseapp.cpp:5173 (reads Baseapp::isShuttingdown); the shutdown state machine runs in onShutdownBegin/onShutdown/onShutdownEnd (baseapp.cpp:321,334,383).",
    "summaryZh": "关服开始后返回 True。实现 baseapp.cpp:5173（读 Baseapp::isShuttingdown）；关服状态机在 onShutdownBegin/onShutdown/onShutdownEnd（baseapp.cpp:321,334,383）。",
    "sourceRefs": [
      "baseapp.cpp:5173",
      "baseapp.cpp:321"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "listPathRes",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.listPathRes(path, extension=None) -> tuple",
    "qualifier": "",
    "summaryEn": "Resource-path utilities over KBE_RES_PATH; matchPath/getResFullPath resolve a relative res path to absolute (getResFullPath returns None on miss), listPathRes filters by extension (str like \"txt|py\" or a tuple). All registered in entity_app.h:432-443. Path-resolution rules are covered in [fixed-directories-and-path-resolution](fixed-directories-and-path-resolution.md).",
    "summaryZh": "基于 KBE_RES_PATH 的资源路径工具；matchPath/getResFullPath 将相对 资源路径解析为绝对路径（getResFullPath 未命中返回 None）， listPathRes 按扩展名过滤（\"txt|py\" 形式的字符串或元组）。注册均在 entity_app.h:432-443。路径解析规则详见 [fixed-directories-and-path-resolution](fixed-directories-and-path-resolution.md)。",
    "sourceRefs": [
      "entity_app.h:432-443"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "lookUpEntityByDBID",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.lookUpEntityByDBID(entityType, dbID, callback=None, dbInterfaceName=\"default\")",
    "qualifier": "",
    "summaryEn": "Query-only: callback gets True if the entity is **not** checked out, its entityCall if it is. Entry baseapp.cpp:5361.",
    "summaryZh": "纯查询：回调收到 True 表示**未**被检出；被检出则收到其 entityCall。 入口 baseapp.cpp:5361。",
    "sourceRefs": [
      "baseapp.cpp:5361"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "matchPath",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.matchPath(res) -> str",
    "qualifier": "",
    "summaryEn": "Resource-path utilities over KBE_RES_PATH; matchPath/getResFullPath resolve a relative res path to absolute (getResFullPath returns None on miss), listPathRes filters by extension (str like \"txt|py\" or a tuple). All registered in entity_app.h:432-443. Path-resolution rules are covered in [fixed-directories-and-path-resolution](fixed-directories-and-path-resolution.md).",
    "summaryZh": "基于 KBE_RES_PATH 的资源路径工具；matchPath/getResFullPath 将相对 资源路径解析为绝对路径（getResFullPath 未命中返回 None）， listPathRes 按扩展名过滤（\"txt|py\" 形式的字符串或元组）。注册均在 entity_app.h:432-443。路径解析规则详见 [fixed-directories-and-path-resolution](fixed-directories-and-path-resolution.md)。",
    "sourceRefs": [
      "entity_app.h:432-443"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "MemoryStream",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.MemoryStream()",
    "qualifier": "",
    "summaryEn": "Binary serializer following engine packing rules. **Resolved against the fork at HEAD 6d12b8f** (no runtime probe needed): MemoryStream is a module-level **function** appended by EntityDef::installScript (kbe/src/lib/entitydef/entitydef.cpp:2448-2467, APPEND_SCRIPT_MODULE_METHOD(mod, MemoryStream, script::PyMemoryStream::py_new, METH_VARARGS, 0) at :2455), reached on the baseapp chain from EntityApp::installEntityDef (kbe/src/lib/server/entity_app.h:330-335 → EntityDef::installScript(this->getScript().getModule())). The PyMemoryStream **type** is registered type-only (PyMemoryStream::installSc",
    "summaryZh": "3.7 源料在 baseapp 模块下列出该构造器（按引擎打包规则的二进制序列化 对象）。**已对 fork HEAD 6d12b8f 裁定**：MemoryStream 是模块级**函数**，由 EntityDef::installScript 追加（kbe/src/lib/entitydef/entitydef.cpp:2448-2467， :2455 处 APPEND_SCRIPT_MODULE_METHOD(mod, MemoryStream, script::PyMemoryStream::py_new, METH_VARARGS, 0)），baseapp 链经 EntityApp::installEntityDef（entity_app.h:330-335 → EntityDef::installScript(this->getScript().getModule())）达。PyMemoryStream **类型**仅 type-only（entitydef.cpp:2453 installScript(NULL)）。此前读 EntityApp::installPyModules（entity_app.h:407-453）未见注册系**假阴性**——该函数走 installEntityDef 而非 installPyModules。真机跑 KBEngine.Memory",
    "sourceRefs": [
      "kbe/src/lib/entitydef/entitydef.cpp:2448-2467",
      "kbe/src/lib/server/entity_app.h:330-335"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "onAutoLoadEntityCreate",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onAutoLoadEntityCreate(entityType, dbID)",
    "qualifier": "",
    "summaryEn": "An auto-load entity (writeToDB with shouldAutoLoad) is created at startup. If implemented, script-side creation replaces the engine default createEntityAnywhereFromDBID. Runs before onBaseAppReady",
    "summaryZh": "启动时自动加载实体（writeToDB 带 shouldAutoLoad）。若脚本实现此回调，则由脚本侧创建，替代引擎默认的 createEntityAnywhereFromDBID。先于 onBaseAppReady 执行",
    "sourceRefs": [
      "kbe/src/server/baseapp/entity_autoloader.cpp:90-97"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "onBaseAppData",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onBaseAppData(key, value)",
    "qualifier": "",
    "summaryEn": "KBEngine.baseAppData was written / deleted on any baseapp",
    "summaryZh": "KBEngine.baseAppData 在任一 baseapp 上被写入 / 删除",
    "sourceRefs": [
      "baseapp.cpp:3707"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "onBaseAppDataDel",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onBaseAppDataDel(key)",
    "qualifier": "",
    "summaryEn": "KBEngine.baseAppData was written / deleted on any baseapp",
    "summaryZh": "KBEngine.baseAppData 在任一 baseapp 上被写入 / 删除",
    "sourceRefs": [
      "baseapp.cpp:3707"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "onBaseAppReady",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onBaseAppReady(isBootstrap)",
    "qualifier": "",
    "summaryEn": "Baseapp finished loading scripts and entities; isBootstrap is True for the first baseapp (group order 1)",
    "summaryZh": "baseapp 加载完脚本与实体；isBootstrap 在首个 baseapp（group order 1）为 True",
    "sourceRefs": [
      "kbe/src/server/baseapp/initprogress_handler.cpp:179-190"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "onBaseAppShutDown",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onBaseAppShutDown(state)",
    "qualifier": "",
    "summaryEn": "Shutdown phases: state=0 begin (before client disconnect, baseapp.cpp:321-328), 1 before entities are archived (:334-343), 2 after archiving completes (:383-390)",
    "summaryZh": "关服阶段：state=0 开始（断开客户端前，baseapp.cpp:321-328）、1 实体归档前（:334-343）、2 归档完成（:383-390）",
    "sourceRefs": [],
    "page": "api-baseapp"
  },
  {
    "member": "onCellAppDeath",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onCellAppDeath(addr)",
    "qualifier": "",
    "summaryEn": "A cellapp died (addr = (ip, port) tuple, numeric network order); suppressed while this baseapp is itself shutting down",
    "summaryZh": "某 cellapp 宕机（addr = (ip, port) 元组，数值网络字节序）；本 baseapp 自身正在关服时不触发",
    "sourceRefs": [
      "baseapp.cpp:673-700"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "onFini",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onFini()",
    "qualifier": "",
    "summaryEn": "3.7 source material: \"after the engine is officially shut down\". **Not found at fork HEAD** — no onFini symbol exists anywhere in kbe/src (only onFinish in client_lib/bots). **待取证**: confirm upstream intent (possibly never wired for baseapp) before relying on it",
    "summaryZh": "3.7 源料称\"引擎正式关服后触发\"。**fork HEAD 未找到**——kbe/src 全库无 onFini 符号（client_lib/bots 只有 onFinish）。**待取证**：确认上游意图（可能从未在 baseapp 接线）后再依赖",
    "sourceRefs": [],
    "page": "api-baseapp"
  },
  {
    "member": "onGlobalData",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onGlobalData(key, value)",
    "qualifier": "",
    "summaryEn": "KBEngine.globalData written / deleted cluster-wide",
    "summaryZh": "KBEngine.globalData 全集群写入 / 删除",
    "sourceRefs": [
      "kbe/src/lib/server/entity_app.h:1308"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "onGlobalDataDel",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onGlobalDataDel(key)",
    "qualifier": "",
    "summaryEn": "KBEngine.globalData written / deleted cluster-wide",
    "summaryZh": "KBEngine.globalData 全集群写入 / 删除",
    "sourceRefs": [
      "kbe/src/lib/server/entity_app.h:1308"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "onInit",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onInit(isReload)",
    "qualifier": "",
    "summaryEn": "After onDbmgrInitCompleted at startup (isReload=0, baseapp.cpp:3636-3647), and again with True after reloadScript (entity_app.h:1461)",
    "summaryZh": "启动时 onDbmgrInitCompleted 之后（isReload=0，baseapp.cpp:3636-3647）；reloadScript 完成后再以 True 触发（entity_app.h:1461）",
    "sourceRefs": [],
    "page": "api-baseapp"
  },
  {
    "member": "onLoseChargeCB",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onLoseChargeCB(orderID, dbID, success, datas)",
    "qualifier": "",
    "summaryEn": "charge() order lost or unknown when interfaces responds",
    "summaryZh": "interfaces 应答时订单丢失或未知",
    "sourceRefs": [
      "baseapp.cpp:3603"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "onReadyForLogin",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onReadyForLogin(isBootstrap)",
    "qualifier": "",
    "summaryEn": "Polled while init progresses; return True (or a float >= 0.9999) to let loginapp accept clients; the float is reported to baseappmgr as init-progress percent",
    "summaryZh": "初始化推进过程中被轮询；返回 True（或浮点 >= 0.9999）则 loginapp 放行客户端；浮点值作为初始化进度百分比上报 baseappmgr",
    "sourceRefs": [
      "initprogress_handler.cpp:200-233"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "onReadyForShutDown",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "callback",
    "signature": "onReadyForShutDown()",
    "qualifier": "",
    "summaryEn": "Before process exit; returning True permits exit, anything else re-asks later",
    "summaryZh": "进程退出前；返回 True 允许退出，其他值稍后重新询问",
    "sourceRefs": [
      "baseapp.cpp:275-285"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "open",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.open(res, mode='r', encoding=None) -> file",
    "qualifier": "",
    "summaryEn": "Resource-path utilities over KBE_RES_PATH; matchPath/getResFullPath resolve a relative res path to absolute (getResFullPath returns None on miss), listPathRes filters by extension (str like \"txt|py\" or a tuple). All registered in entity_app.h:432-443. Path-resolution rules are covered in [fixed-directories-and-path-resolution](fixed-directories-and-path-resolution.md).",
    "summaryZh": "基于 KBE_RES_PATH 的资源路径工具；matchPath/getResFullPath 将相对 资源路径解析为绝对路径（getResFullPath 未命中返回 None）， listPathRes 按扩展名过滤（\"txt|py\" 形式的字符串或元组）。注册均在 entity_app.h:432-443。路径解析规则详见 [fixed-directories-and-path-resolution](fixed-directories-and-path-resolution.md)。",
    "sourceRefs": [
      "entity_app.h:432-443"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "publish",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.publish() -> int8",
    "qualifier": "",
    "summaryEn": "Release mode: 0 debug, 1 release. entity_app.h:426 (__py_getAppPublish).",
    "summaryZh": "发布模式：0 调试、1 发布。entity_app.h:426（__py_getAppPublish）。",
    "sourceRefs": [
      "entity_app.h:426"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "quantumPassedPercent",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.quantumPassedPercent() -> int",
    "qualifier": "",
    "summaryEn": "Percentage of the current tick already consumed (thread scheduling headroom probe). baseapp.cpp:439, impl :510.",
    "summaryZh": "当前 tick 已消耗的百分比（线程调度余量探针）。baseapp.cpp:439， 实现 :510。",
    "sourceRefs": [
      "baseapp.cpp:439"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "registerReadFileDescriptor",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.registerReadFileDescriptor(fileDescriptor, callback)",
    "qualifier": "",
    "summaryEn": "Hooks a raw fd/socket into the engine's network dispatcher: callback(fd) fires on readability / writability. Baseapp registration baseapp.cpp:441-444 → kbe/src/lib/server/py_file_descriptor.cpp:35 and :22-31 (register/deregister against Components' dispatcher).",
    "summaryZh": "把裸 fd/socket 挂进引擎网络分发器：可读/可写时 callback(fd) 触发。 baseapp 注册 baseapp.cpp:441-444 → kbe/src/lib/server/py_file_descriptor.cpp:35 及 :22-31 （对 Components 的分发器 register/deregister）。",
    "sourceRefs": [
      "kbe/src/lib/server/py_file_descriptor.cpp:35"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "reloadScript",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.reloadScript(fullReload=True) -> bool",
    "qualifier": "",
    "summaryEn": "Reloads entity script modules and (with fullReload=True) entity defs; live entities get their __class__ swapped to the reloaded class. Dev-time only. The caller is told completion via onInit(True) (kbe/src/lib/server/entity_app.h:1461). Entry baseapp.cpp:5129 → Baseapp::reloadScript (:5148 region) → per-entity reload() (:5165-5168).",
    "summaryZh": "重载实体脚本模块；fullReload=True 时连实体定义一起重载，存活实体的 __class__ 被替换为新类。仅限开发期使用。完成时以 onInit(True) 通知 （kbe/src/lib/server/entity_app.h:1461）。入口 baseapp.cpp:5129 → Baseapp::reloadScript（:5148 一带）→ 逐实体 reload() （:5165-5168）。",
    "sourceRefs": [
      "kbe/src/lib/server/entity_app.h:1461"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "scriptLogType",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.scriptLogType(logType)",
    "qualifier": "",
    "summaryEn": "Sets the log level used for print output; logType is one of the LOG_TYPE_* constants. entity_app.h:429 (impl :925-940 region).",
    "summaryZh": "设置 print 输出使用的日志级别；logType 取 LOG_TYPE_* 常量之一。 entity_app.h:429（实现约 :925-940）。",
    "sourceRefs": [
      "entity_app.h:429"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "setAppFlags",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.setAppFlags(flags)",
    "qualifier": "",
    "summaryEn": "Process flags bitmask. Only two values exist at HEAD: APP_FLAGS_NONE = 0, APP_FLAGS_NOT_PARTCIPATING_LOAD_BALANCING = 0x1 (kbe/src/lib/common/common.h:348-352); set/get handlers baseapp.cpp:5785,5779. Compose with |. A baseapp flagged not-participating reports load differently to baseappmgr (onUpdateLoad sends flags_, baseapp.cpp:497-511).",
    "summaryZh": "进程标志位。HEAD 处仅两个取值：APP_FLAGS_NONE = 0、 APP_FLAGS_NOT_PARTCIPATING_LOAD_BALANCING = 0x1 （kbe/src/lib/common/common.h:348-352）；set/get 处理函数 baseapp.cpp:5785,5779。用 | 组合。不参与负载均衡的 baseapp 向 baseappmgr 上报的负载信息不同（onUpdateLoad 发送 flags_， baseapp.cpp:497-511）。",
    "sourceRefs": [
      "kbe/src/lib/common/common.h:348-352"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "time",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.time() -> uint32",
    "qualifier": "",
    "summaryEn": "Current game time in ticks; tick length is 1 / gameUpdateHertz (kbengine.xml / kbengine_defaults.xml). Registered under the name time but bound to handler __py_gametime (baseapp.cpp:430, impl :504).",
    "summaryZh": "当前游戏时间（tick 数）；tick 长度为 1 / gameUpdateHertz （kbengine.xml / kbengine_defaults.xml）。注册名是 time，绑定处理 函数 __py_gametime（baseapp.cpp:430，实现 :504）。",
    "sourceRefs": [
      "baseapp.cpp:430"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "urlopen",
    "owner": "KBEngine",
    "domain": "base",
    "kind": "method",
    "signature": "KBEngine.urlopen(url, callback=None, postData=None, headers=None)",
    "qualifier": "",
    "summaryEn": "Async HTTP/HTTPS request off the main thread. Callback: (httpcode, data, headers, success, url); provide postData (bytes) to switch GET→POST; headers is a dict. Registered at kbe/src/lib/pyscript/pyurl.cpp:23, impl :69 (PyUrl::__py_urlopen).",
    "summaryZh": "主线程外的异步 HTTP/HTTPS 请求。回调： (httpcode, data, headers, success, url)；提供 postData（bytes）即由 GET 转 POST；headers 为 dict。注册 kbe/src/lib/pyscript/pyurl.cpp:23， 实现 :69（PyUrl::__py_urlopen）。",
    "sourceRefs": [
      "kbe/src/lib/pyscript/pyurl.cpp:23"
    ],
    "page": "api-baseapp"
  },
  {
    "member": "disconnect",
    "owner": "proxy",
    "domain": "base",
    "kind": "method",
    "signature": "proxy.disconnect()",
    "qualifier": "",
    "summaryEn": "Disconnects the bound client: condemns the client channel. proxy.cpp:70-78 (pyDisconnect), table :27.",
    "summaryZh": "断开绑定的客户端：将客户端 channel 标记为 condemn。 proxy.cpp:70-78（pyDisconnect），方法表 :27。",
    "sourceRefs": [
      "proxy.cpp:70-78"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "getClientDatas",
    "owner": "proxy",
    "domain": "base",
    "kind": "method",
    "signature": "proxy.getClientDatas() -> (bytes, bytes)",
    "qualifier": "",
    "summaryEn": "The opaque bytes the client attached to **login** and to **register** (passed through the interfaces process for third-party account systems). proxy.cpp:258; populated at account creation (setLoginDatas/setCreateDatas, baseapp.cpp:4166-4167).",
    "summaryZh": "客户端**登录**与**注册**时附带的透传 bytes（经 interfaces 进程转发给第 三方账号系统）。proxy.cpp:258；账号实体创建时写入 （setLoginDatas/setCreateDatas，baseapp.cpp:4166-4167）。",
    "sourceRefs": [
      "proxy.cpp:258",
      "baseapp.cpp:4166-4167"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "getClientType",
    "owner": "proxy",
    "domain": "base",
    "kind": "method",
    "signature": "proxy.getClientType() -> int",
    "qualifier": "",
    "summaryEn": "Client type enum: 0 unknown, 1 mobile, 2 Windows, 3 Linux, 4 Mac, 5 browser, 6 bots, 7 mini, 8 end. proxy.cpp:252; set from login metadata (pEntity->setClientType(...), baseapp.cpp:4165).",
    "summaryZh": "客户端类型枚举：0 未知、1 手机、2 Windows、3 Linux、4 Mac、5 浏览器、 6 bots、7 mini、8 end。proxy.cpp:252；由登录元数据写入 （pEntity->setClientType(...)，baseapp.cpp:4165）。",
    "sourceRefs": [
      "proxy.cpp:252",
      "baseapp.cpp:4165"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "giveClientTo",
    "owner": "proxy",
    "domain": "base",
    "kind": "method",
    "signature": "proxy.giveClientTo(otherProxy)",
    "qualifier": "",
    "summaryEn": "Transfers client control to another Proxy on the same baseapp. Preconditions enforced at proxy.cpp:311-380: current proxy alive and has a client (:328-331), target alive (:342-347), not self (:354-359), target has no client (:366-373); any violation raises onGiveClientToFailure instead of an exception. Script entry :274-299 (pyGiveClientTo, type-check error :287); table :22. This is the canonical reason to need a direct entity reference rather than an EntityCall.",
    "summaryZh": "把客户端控制权移交给同一 baseapp 上的另一个 Proxy。前置条件在 proxy.cpp:311-380 强制：当前 proxy 存活且持有客户端（:328-331）、目标 存活（:342-347）、不能是自身（:354-359）、目标无客户端（:366-373）； 任一违反即触发 onGiveClientToFailure 而非抛异常。脚本入口 :274-299 （pyGiveClientTo，类型检查错误 :287）；方法表 :22。这是\"必须持有 直接实体引用而非 EntityCall\"的典型场景。",
    "sourceRefs": [
      "proxy.cpp:311-380"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onClientDeath",
    "owner": "proxy",
    "domain": "base",
    "kind": "callback",
    "signature": "proxy.onClientDeath()",
    "qualifier": "callback",
    "summaryEn": "Client disconnected; typically destroy the proxy account entity here. proxy.cpp:217-237.",
    "summaryZh": "客户端断开；通常在此销毁 proxy 账号实体。proxy.cpp:217-237。",
    "sourceRefs": [
      "proxy.cpp:217-237"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onClientEnabled",
    "owner": "proxy",
    "domain": "base",
    "kind": "callback",
    "signature": "proxy.onClientEnabled()",
    "qualifier": "callback",
    "summaryEn": "The entity is fully usable and can talk to the client; also fired after giveClientTo hands control over. proxy.cpp:174-178.",
    "summaryZh": "实体完全可用、可与客户端通信；giveClientTo 移交控制权后也会触发。 proxy.cpp:174-178。",
    "sourceRefs": [
      "proxy.cpp:174-178"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onClientGetCell",
    "owner": "proxy",
    "domain": "base",
    "kind": "callback",
    "signature": "proxy.onClientGetCell()",
    "qualifier": "callback",
    "summaryEn": "Fires when the client gains access to the entity's cell attribute. proxy.cpp:241-248.",
    "summaryZh": "客户端获得实体 cell 属性访问权时触发。proxy.cpp:241-248。",
    "sourceRefs": [
      "proxy.cpp:241-248"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onGiveClientToFailure",
    "owner": "proxy",
    "domain": "base",
    "kind": "callback",
    "signature": "proxy.onGiveClientToFailure()",
    "qualifier": "callback",
    "summaryEn": "proxy.cpp:304-307.",
    "summaryZh": "proxy.cpp:304-307。",
    "sourceRefs": [
      "proxy.cpp:304-307"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onLogOnAttempt",
    "owner": "proxy",
    "domain": "base",
    "kind": "callback",
    "signature": "proxy.onLogOnAttempt(ip, port, password) -> int",
    "qualifier": "callback",
    "summaryEn": "A second client is trying to bind to this (already live) account entity — the classic double-login. Return KBEngine.LOG_ON_ACCEPT (kick the old client, bind the new), LOG_ON_REJECT (keep current binding), or LOG_ON_WAIT_FOR_DESTROY (queue the new login until this entity is destroyed — call destroy/destroyCellEntity from the callback first). Engine: proxy.cpp:182-205 (script call :189), decision interpreted in baseapp.cpp:3919-3962 (LOG_ON_ACCEPT kick :3926-3933, wait-for-destroy :3960). Note the header-level constants are 0/1/2 (proxy.h:24-26) and are re-exported to the module at baseapp.cpp:4",
    "summaryZh": "第二个客户端试图绑定本（已在内存中的）账号实体——典型顶号场景。返回 KBEngine.LOG_ON_ACCEPT（踢掉旧客户端、绑新客户端）、LOG_ON_REJECT （维持当前绑定）或 LOG_ON_WAIT_FOR_DESTROY（新登录排队至本实体销毁—— 先在回调内调 destroy/destroyCellEntity）。引擎侧：proxy.cpp:182-205 （脚本调用 :189），返回值在 baseapp.cpp:3919-3962 解释 （LOG_ON_ACCEPT 踢人 :3926-3933，wait-for-destroy :3960）。注意头 文件级常量为 0/1/2（proxy.h:24-26），模块级再导出见 baseapp.cpp:463-476。",
    "sourceRefs": [
      "proxy.cpp:182-205",
      "baseapp.cpp:3919-3962",
      "proxy.h:24-26"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "onStreamComplete",
    "owner": "proxy",
    "domain": "base",
    "kind": "callback",
    "signature": "proxy.onStreamComplete(id, success)",
    "qualifier": "callback",
    "summaryEn": "proxy.cpp:829-832.",
    "summaryZh": "proxy.cpp:829-832。",
    "sourceRefs": [
      "proxy.cpp:829-832"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "streamFileToClient",
    "owner": "proxy",
    "domain": "base",
    "kind": "method",
    "signature": "proxy.streamFileToClient(resourceName, desc=\"\", id=-1) -> id",
    "qualifier": "",
    "summaryEn": "Push a string / a resource file to the bound client on worker threads (main thread not blocked). id is caller-chosen 16-bit, -1 → engine allocates; completion raises onStreamComplete(id, success). Table :25-26; impls :649 (string), :560 (file); download queue in kbe/src/server/baseapp/data_downloads.h; completion proxy.cpp:829-832.",
    "summaryZh": "向绑定的客户端推送字符串 / 资源文件，发送在工作线程进行（不阻塞主线程）。 id 为调用方自定的 16 位标识，-1 → 引擎分配；完成时触发 onStreamComplete(id, success)。方法表 :25-26；实现 :649（字符串）、 :560（文件）；下载队列在 kbe/src/server/baseapp/data_downloads.h； 完成回调 proxy.cpp:829-832。",
    "sourceRefs": [
      "proxy.cpp:829-832"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "streamStringToClient",
    "owner": "proxy",
    "domain": "base",
    "kind": "method",
    "signature": "proxy.streamStringToClient(data, desc=\"\", id=-1) -> id",
    "qualifier": "",
    "summaryEn": "Push a string / a resource file to the bound client on worker threads (main thread not blocked). id is caller-chosen 16-bit, -1 → engine allocates; completion raises onStreamComplete(id, success). Table :25-26; impls :649 (string), :560 (file); download queue in kbe/src/server/baseapp/data_downloads.h; completion proxy.cpp:829-832.",
    "summaryZh": "向绑定的客户端推送字符串 / 资源文件，发送在工作线程进行（不阻塞主线程）。 id 为调用方自定的 16 位标识，-1 → 引擎分配；完成时触发 onStreamComplete(id, success)。方法表 :25-26；实现 :649（字符串）、 :560（文件）；下载队列在 kbe/src/server/baseapp/data_downloads.h； 完成回调 proxy.cpp:829-832。",
    "sourceRefs": [
      "proxy.cpp:829-832"
    ],
    "page": "api-baseapp-entity"
  },
  {
    "member": "moveToPoint",
    "owner": "entity",
    "domain": "bots",
    "kind": "method",
    "signature": "moveToPoint",
    "qualifier": "",
    "summaryEn": "accepts either a numeric controller ID or the string \"Movement\" in cancelController (entity.cpp:787-830).",
    "summaryZh": "配套的 cancelController 接受数字 controller ID 或字符串 \"Movement\"（entity.cpp:787-830）。",
    "sourceRefs": [
      "entity.cpp:787-830"
    ],
    "page": "api-bots"
  },
  {
    "member": "addBots",
    "owner": "KBEngine",
    "domain": "bots",
    "kind": "method",
    "signature": "addBots(totalCount) or addBots(totalCount, tickCount, tickTime)",
    "qualifier": "",
    "summaryEn": "requests totalCount simulated clients on this bots process; tickCount/tickTime override the per-batch size and interval **only when > 0**; totals accumulate across calls; arity other than 1 or 3 raises TypeError",
    "summaryZh": "请求在本 bots 进程创建 totalCount 个模拟客户端；tickCount/tickTime **仅在 > 0 时**覆盖每批数量与间隔；多次调用计数累加；参数个数非 1 或 3 时抛 TypeError",
    "sourceRefs": [
      "bots.cpp:182",
      "bots.cpp:344-387",
      "bots.cpp:321-342"
    ],
    "page": "api-bots"
  },
  {
    "member": "bots",
    "owner": "KBEngine",
    "domain": "bots",
    "kind": "attr",
    "signature": "bots",
    "qualifier": "",
    "summaryEn": "PyBots mapping over the process client registry, installed at bots.cpp:179-180; see §4.1",
    "summaryZh": "进程客户端注册表的 PyBots 映射，安装于 bots.cpp:179-180；见 §4.1",
    "sourceRefs": [
      "bots.cpp:179-180"
    ],
    "page": "api-bots"
  },
  {
    "member": "cancelCallback",
    "owner": "KBEngine",
    "domain": "bots",
    "kind": "method",
    "signature": "cancelCallback(id)",
    "qualifier": "",
    "summaryEn": "shared",
    "summaryZh": "共享",
    "sourceRefs": [
      "clientapp.cpp:196"
    ],
    "page": "api-bots"
  },
  {
    "member": "component",
    "owner": "KBEngine",
    "domain": "bots",
    "kind": "attr",
    "signature": "component",
    "qualifier": "",
    "summaryEn": "equals 'bots' on this process: Script::install writes COMPONENT_NAME_EX(componentType) (script.cpp:247-251), the bots main sets BOTS_TYPE (main.cpp:60-62), and COMPONENT_NAME[11] == \"bots\" (kbe/src/lib/common/common.h:110) — see §6 for the relation to api-client's component verdict",
    "summaryZh": "本进程取值 'bots'：Script::install 写入 COMPONENT_NAME_EX(componentType)（script.cpp:247-251），bots main 设 BOTS_TYPE（main.cpp:60-62），且 COMPONENT_NAME[11] == \"bots\"（kbe/src/lib/common/common.h:110）——与 api-client 的 component 判定之关系见 §6",
    "sourceRefs": [
      "kbe/src/lib/common/common.h:110"
    ],
    "page": "api-bots"
  },
  {
    "member": "entities",
    "owner": "KBEngine",
    "domain": "bots",
    "kind": "attr",
    "signature": "entities",
    "qualifier": "",
    "summaryEn": "Entities<client::Entity> map for the process (clientapp.cpp:266; same object as the client face)",
    "summaryZh": "进程的 Entities<client::Entity> 映射（clientapp.cpp:266；与 client 面同一对象）",
    "sourceRefs": [
      "clientapp.cpp:266"
    ],
    "page": "api-bots"
  },
  {
    "member": "getWatcher",
    "owner": "KBEngine",
    "domain": "bots",
    "kind": "method",
    "signature": "getWatcher(path)",
    "qualifier": "",
    "summaryEn": "shared watcher queries",
    "summaryZh": "共享 watcher 查询",
    "sourceRefs": [
      "clientapp.cpp:197-198"
    ],
    "page": "api-bots"
  },
  {
    "member": "getWatcherDir",
    "owner": "KBEngine",
    "domain": "bots",
    "kind": "method",
    "signature": "getWatcherDir(path)",
    "qualifier": "",
    "summaryEn": "shared watcher queries",
    "summaryZh": "共享 watcher 查询",
    "sourceRefs": [
      "clientapp.cpp:197-198"
    ],
    "page": "api-bots"
  },
  {
    "member": "onFinish",
    "owner": "KBEngine",
    "domain": "bots",
    "kind": "callback",
    "signature": "onFinish()",
    "qualifier": "",
    "summaryEn": "called during process finalisation, before clients are torn down and the telnet server stops (bots.cpp:121-141)",
    "summaryZh": "进程终结时调用，先于客户端清理与 telnet 停机（bots.cpp:121-141）",
    "sourceRefs": [
      "bots.cpp:121-141"
    ],
    "page": "api-bots"
  },
  {
    "member": "onInit",
    "owner": "KBEngine",
    "domain": "bots",
    "kind": "callback",
    "signature": "onInit(isReload)",
    "qualifier": "",
    "summaryEn": "called on the entry script once all scripts are loaded; the bots process always passes isReload = 0 — there is no reload path that passes 1 (bots.cpp:99-113)",
    "summaryZh": "全部脚本加载完成后在入口脚本上调用；bots 进程恒传 isReload = 0——不存在传 1 的重载路径（bots.cpp:99-113）",
    "sourceRefs": [
      "bots.cpp:99-113"
    ],
    "page": "api-bots"
  },
  {
    "member": "onTargetChanged",
    "owner": "KBEngine",
    "domain": "bots",
    "kind": "callback",
    "signature": "onTargetChanged",
    "qualifier": "",
    "summaryEn": "invoked on the entry script when the client's target entity changes (clientapp.cpp:455-475)",
    "summaryZh": "客户端目标实体变化时在入口脚本上调用（clientapp.cpp:455-475）",
    "sourceRefs": [
      "clientapp.cpp:455-475"
    ],
    "page": "api-bots"
  },
  {
    "member": "scriptLogType",
    "owner": "KBEngine",
    "domain": "bots",
    "kind": "method",
    "signature": "scriptLogType(logType)",
    "qualifier": "",
    "summaryEn": "sets print output level; on bots this name is registered **twice** (bots-side and ClientApp-side, same arg contract)",
    "summaryZh": "设置 print 输出级别；bots 上该名字**被注册两次**（bots 侧与 ClientApp 侧，参数约定相同）",
    "sourceRefs": [
      "bots.cpp:185",
      "bots.cpp:389-411",
      "clientapp.cpp:240"
    ],
    "page": "api-bots"
  },
  {
    "member": "urlopen",
    "owner": "KBEngine",
    "domain": "bots",
    "kind": "method",
    "signature": "urlopen(url, callback, postData, headers)",
    "qualifier": "",
    "summaryEn": "shared async HTTP(S); POST body must be bytes, callback receives (httpcode, data, headers, success, url)",
    "summaryZh": "共享异步 HTTP(S)；POST 体必须为 bytes，回调收到 (httpcode, data, headers, success, url)",
    "sourceRefs": [
      "pyurl.cpp:23",
      "pyurl.cpp:162"
    ],
    "page": "api-bots"
  },
  {
    "member": "NEXT_ONLY",
    "owner": "constant",
    "domain": "cell",
    "kind": "constant",
    "signature": "NEXT_ONLY",
    "qualifier": "",
    "summaryEn": "defined as KBE_NEXT_ONLY (python_app.cpp:323); no cellapp consumer — matches the material's \"currently unused\" note",
    "summaryZh": "定义为 KBE_NEXT_ONLY（python_app.cpp:323）；cellapp 无消费者——与源料「当前未用」一致",
    "sourceRefs": [
      "python_app.cpp:323"
    ],
    "page": "api-cellapp"
  },
  {
    "member": "accelerate",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "accelerate(type, acceleration)",
    "qualifier": "",
    "summaryEn": "Scales speed of the active movement/turn controller",
    "summaryZh": "缩放当前移动/转向控制器速度",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "addProximity",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "addProximity(rangeXZ, rangeY, userArg)",
    "qualifier": "",
    "summaryEn": "Area trigger via ProximityController + trap triggers (proximity_controller.cpp, trap_trigger.cpp); returns controller id; rangeY only manages Y when cellapp/coordinate_system/rangemgr_y is enabled",
    "summaryZh": "经 ProximityController + trap 触发器的区域触发（proximity_controller.cpp、trap_trigger.cpp）；返回控制器 id；rangeY 仅在 cellapp/coordinate_system/rangemgr_y 开启时生效",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "addYawRotator",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "addYawRotator(targetYaw, velocity, userArg)",
    "qualifier": "",
    "summaryEn": "Turn controller via RotatorHandler (rotator_handler.cpp); completion → onTurn",
    "summaryZh": "经 RotatorHandler 的转向控制器（rotator_handler.cpp）；完成 → onTurn",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "allClients",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "allClients",
    "qualifier": "",
    "summaryEn": "entity.cpp:76-77 — see §4",
    "summaryZh": "entity.cpp:76-77——见 §4",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "base",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "base",
    "qualifier": "",
    "summaryEn": "entity.cpp:74-75",
    "summaryZh": "entity.cpp:74-75",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "cancelController",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "cancelController(controllerID | \"Movement\")",
    "qualifier": "",
    "summaryEn": "Real-entity only (:1676 AssertionError). Fork-verified contract: the **only** accepted string is exactly \"Movement\" → stopMove() (:1706-1711); any other string is a TypeError; integer ids cancel the matching move/turn controller (:1746-1750)",
    "summaryZh": "仅 real 实体（:1676 AssertionError）。fork 取证契约：**唯一**接受的字符串是精确的 \"Movement\" → stopMove()（:1706-1711）；其他字符串抛 TypeError；整数 id 取消匹配的移动/转向控制器（:1746-1750）",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "canNavigate",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "canNavigate()",
    "qualifier": "",
    "summaryEn": "True only when the space's navigation data is loaded and usable",
    "summaryZh": "仅当空间导航数据已装载可用时为 True",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "className",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "className",
    "qualifier": "",
    "summaryEn": "entity_macro.h:39",
    "summaryZh": "entity_macro.h:39",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "client",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "client",
    "qualifier": "",
    "summaryEn": "entity.cpp:74-75",
    "summaryZh": "entity.cpp:74-75",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "clientEntity",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "clientEntity(destID)",
    "qualifier": "",
    "summaryEn": "wraps a view entity's client-side method for calling **through this entity's own client**.",
    "summaryZh": "（组件面 entity_component.cpp:14；主实体与 cell 方法表共用 entity.cpp:53）：包装 view 内实体在**本实体自己的客户端** 上的方法调用。",
    "sourceRefs": [
      "entity_component.cpp:14",
      "entity.cpp:53"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "controlledBy",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "controlledBy",
    "qualifier": "",
    "summaryEn": "entity.cpp:87 — see §5",
    "summaryZh": "entity.cpp:87——见 §5",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "debugView",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "debugView()",
    "qualifier": "",
    "summaryEn": "Dumps view state (size/seen/pending/radius) to the cellapp log",
    "summaryZh": "把 view 状态（size/seen/pending/radius）打到 cellapp 日志",
    "sourceRefs": [
      "entity.cpp:3149"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "delTimer",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "delTimer(id | \"All\")",
    "qualifier": "",
    "summaryEn": "\"All\" cancels everything (entity_macro.h:1447-1451); an invalid/non-int argument raises TypeError, but **an unknown id returns -1 silently** — no Python exception (entity_macro.h:1478-1482). The material's \"an error will be generated\" for stale ids does **not** match this fork (§8).",
    "summaryZh": "\"All\" 全部取消（entity_macro.h:1447-1451）； 参数非 int 抛 TypeError，但**未知 id 静默返回 -1**——不抛 Python 异常（entity_macro.h:1478-1482）。源料「失效 id 会报错」与本 fork 不符（§8）。",
    "sourceRefs": [
      "entity_macro.h:1447-1451",
      "entity_macro.h:1478-1482"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "destroySpace",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "destroySpace()",
    "qualifier": "",
    "summaryEn": "destroys the space this entity occupies.",
    "summaryZh": "（entity.cpp:342）：销毁本实体所在空间。",
    "sourceRefs": [
      "entity.cpp:342"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "direction",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "direction",
    "qualifier": "",
    "summaryEn": "entity.cpp:84 — (roll, pitch, yaw) radians",
    "summaryZh": "entity.cpp:84——(roll, pitch, yaw) 弧度",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "entitiesInAOI",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "entitiesInAOI",
    "qualifier": "",
    "summaryEn": "**Absent**: no such method anywhere in kbe/src (grep over the cell Entity method table = 0 hits); the AOI query surface is entitiesInRange / entitiesInView (entity.cpp:62-63)",
    "summaryZh": "**不存在**：kbe/src 全树无此方法（grep cell Entity 方法表 = 0 命中）；AOI 查询面是 entitiesInRange / entitiesInView（entity.cpp:62-63）",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "entitiesInRange",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "entitiesInRange(range, entityType, position)",
    "qualifier": "",
    "summaryEn": "Spherical range query; can find entities outside the view but never across cells",
    "summaryZh": "球形范围查询；可查到 view 之外、但绝不跨 cell",
    "sourceRefs": [
      "entity.cpp:62"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "entitiesInView",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "entitiesInView(pending)",
    "qualifier": "",
    "summaryEn": "pending=false → entities already synchronized to the client; pending=true → server-visible but not yet synchronized",
    "summaryZh": "pending=false → 已同步到客户端的实体；pending=true → 服务端可见但未同步",
    "sourceRefs": [
      "entity.cpp:63"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "getRandomPoints",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "getRandomPoints(centerPos, maxRadius, maxPoints, layer)",
    "qualifier": "",
    "summaryEn": "Random reachable points (spawn/AI helpers)",
    "summaryZh": "可达随机点（刷怪/AI 辅助）",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "getViewHystArea",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "getViewHystArea()",
    "qualifier": "",
    "summaryEn": "Read from the bound witness (pWitness_->viewRadius()); **0.0 when no witness is bound** (:2465-2466)",
    "summaryZh": "从已绑 witness 读（pWitness_->viewRadius()）；**未绑 witness 时为 0.0**（:2465-2466）",
    "sourceRefs": [
      "entity.cpp:2462"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "getViewRadius",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "getViewRadius()",
    "qualifier": "",
    "summaryEn": "Read from the bound witness (pWitness_->viewRadius()); **0.0 when no witness is bound** (:2465-2466)",
    "summaryZh": "从已绑 witness 读（pWitness_->viewRadius()）；**未绑 witness 时为 0.0**（:2465-2466）",
    "sourceRefs": [
      "entity.cpp:2462"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "getWitnesses",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "getWitnesses()",
    "qualifier": "",
    "summaryEn": "The set of entities observing this one (the broadcast audience, §4)",
    "summaryZh": "正在观察本实体的实体集合（即 §4 的广播受众）",
    "sourceRefs": [
      "entity.cpp:2468"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "hasWitness",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "hasWitness",
    "qualifier": "",
    "summaryEn": "entity.cpp:78-79",
    "summaryZh": "entity.cpp:78-79",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "id",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "id",
    "qualifier": "",
    "summaryEn": "entity_macro.h:37",
    "summaryZh": "entity_macro.h:37",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "isDestroyed",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "isDestroyed",
    "qualifier": "",
    "summaryEn": "entity_macro.h:38, impl :1489-1493",
    "summaryZh": "entity_macro.h:38，实现 :1489-1493",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "isOnGround",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "isOnGround",
    "qualifier": "",
    "summaryEn": "entity.cpp:80 — present in the material's attribute prose but **missing from its summary table** (§8)",
    "summaryZh": "entity.cpp:80——源料属性正文有述但其摘要表**漏列**（§8）",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "isReal",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "isReal()",
    "qualifier": "",
    "summaryEn": "real vs ghost; ghosts proxy def-method calls over RPC (entity_component.cpp:42-49).",
    "summaryZh": "（entity.cpp:1446）：real 还是 ghost；ghost 的 def 方法调用 经 RPC 代理（entity_component.cpp:42-49）。",
    "sourceRefs": [
      "entity.cpp:1446",
      "entity_component.cpp:42-49"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "isWitnessed",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "isWitnessed",
    "qualifier": "",
    "summaryEn": "entity.cpp:78-79",
    "summaryZh": "entity.cpp:78-79",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "layer",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "layer",
    "qualifier": "",
    "summaryEn": "entity.cpp:82 — navmesh layer selection (:2242)",
    "summaryZh": "entity.cpp:82——navmesh 层选择（:2242）",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "moveToEntity",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "moveToEntity(destEntityID, velocity, distance, userData, faceMovement, moveVertically, offsetPos)",
    "qualifier": "",
    "summaryEn": "Chases a target entity; offsetPos shifts the approach point",
    "summaryZh": "追逐目标实体；offsetPos 偏移接近点",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "moveToPoint",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "moveToPoint(destination, velocity, distance, userData, faceMovement, moveVertically)",
    "qualifier": "",
    "summaryEn": "Straight-line move via MoveToPointHandler (moveto_point_handler.cpp); real-entity only; returns controller id",
    "summaryZh": "经 MoveToPointHandler 直线移动（moveto_point_handler.cpp）；仅 real 实体；返回控制器 id",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "navigate",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "navigate(destination, velocity, distance, maxMoveDistance, maxSearchDistance, faceMovement, layer, userData)",
    "qualifier": "",
    "summaryEn": "Navmesh path move via NavigateHandler (navigate_handler.cpp); layer selects the navmesh layer",
    "summaryZh": "经 NavigateHandler 沿 navmesh 移动（navigate_handler.cpp）；layer 选 navmesh 层",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "navigatePathPoints",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "navigatePathPoints(destination, maxSearchDistance, layer)",
    "qualifier": "",
    "summaryEn": "Query-only: path points, no controller created",
    "summaryZh": "纯查询：返回路径点，不创建控制器",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "onEnteredView",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "onEnteredView(entity)",
    "qualifier": "",
    "summaryEn": "An entity entered this entity's view",
    "summaryZh": "有实体进入本实体 view",
    "sourceRefs": [
      "entity.cpp:1779-1783"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "onEnterTrap",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "onEnterTrap",
    "qualifier": "",
    "summaryEn": "Proximity trigger crossings (addProximity); also onLeaveTrapID by id (:1770)",
    "summaryZh": "区域触发器进出（addProximity）；另有按 id 的 onLeaveTrapID（:1770）",
    "sourceRefs": [
      "entity.cpp:1752-1765"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "onGetWitness",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "onGetWitness()",
    "qualifier": "",
    "summaryEn": "Witness bound/unbound; readable via hasWitness getset (entity.cpp:79)",
    "summaryZh": "witness 绑定/解绑；状态可经 hasWitness getset 读（entity.cpp:79）",
    "sourceRefs": [
      "entity.cpp:2177"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "onLeaveTrap",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "onLeaveTrap",
    "qualifier": "",
    "summaryEn": "Proximity trigger crossings (addProximity); also onLeaveTrapID by id (:1770)",
    "summaryZh": "区域触发器进出（addProximity）；另有按 id 的 onLeaveTrapID（:1770）",
    "sourceRefs": [
      "entity.cpp:1752-1765"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "onLoseWitness",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "onLoseWitness()",
    "qualifier": "",
    "summaryEn": "Witness bound/unbound; readable via hasWitness getset (entity.cpp:79)",
    "summaryZh": "witness 绑定/解绑；状态可经 hasWitness getset 读（entity.cpp:79）",
    "sourceRefs": [
      "entity.cpp:2177"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "onRestore",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "onRestore()",
    "qualifier": "",
    "summaryEn": "cellapp crash recovery re-creation hook.",
    "summaryZh": "（entity.cpp:3864-3868，由 cellapp.cpp:1067/:1231 在 baseapp 恢复空间时驱动）：cellapp 崩溃恢复重建挂点。",
    "sourceRefs": [
      "entity.cpp:3864-3868",
      "cellapp.cpp:1067"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "onSpaceGone",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "onSpaceGone()",
    "qualifier": "",
    "summaryEn": "the containing space was destroyed.",
    "summaryZh": "（entity.cpp:381-384；由 spacememory.cpp:510 对每实体 广播）：所在空间被销毁。",
    "sourceRefs": [
      "entity.cpp:381-384",
      "spacememory.cpp:510"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "onUpdateBegin",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "onUpdateBegin()",
    "qualifier": "",
    "summaryEn": "Bracket each witness update sweep (only called when the script defines them)",
    "summaryZh": "包住每轮 witness 更新（脚本定义了才调用）",
    "sourceRefs": [
      "witness.cpp:749-753"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "onUpdateEnd",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "onUpdateEnd()",
    "qualifier": "",
    "summaryEn": "Bracket each witness update sweep (only called when the script defines them)",
    "summaryZh": "包住每轮 witness 更新（脚本定义了才调用）",
    "sourceRefs": [
      "witness.cpp:749-753"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "onWitnessed",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "onWitnessed(isWitnessed)",
    "qualifier": "",
    "summaryEn": "This entity entered/left *someone's* view — the canonical AI on/off switch",
    "summaryZh": "本实体进入/离开**他人**的 view——AI 开关的规范挂点",
    "sourceRefs": [
      "entity.cpp:1483"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "otherClients",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "otherClients",
    "qualifier": "",
    "summaryEn": "entity.cpp:76-77 — see §4",
    "summaryZh": "entity.cpp:76-77——见 §4",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "position",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "position",
    "qualifier": "",
    "summaryEn": "entity.cpp:83; writes go through the position-update path (witness/volatile machinery)",
    "summaryZh": "entity.cpp:83；写入走位置更新路径（witness/volatile 机制）",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "setViewRadius",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "setViewRadius(radius, hyst)",
    "qualifier": "",
    "summaryEn": "Real-entity only (:2441 AssertionError); forwards to the witness/view triggers; hyst is the leave-lag band so enter/leave don't flicker",
    "summaryZh": "仅 real 实体（:2441 AssertionError）；转发给 witness/view 触发器；hyst 是离开滞回带，防进/出抖动",
    "sourceRefs": [
      "entity.cpp:2439"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "spaceID",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "spaceID",
    "qualifier": "",
    "summaryEn": "entity.cpp:81",
    "summaryZh": "entity.cpp:81",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "teleport",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "teleport(nearbyMBRef, position, direction)",
    "qualifier": "",
    "summaryEn": "cross-space jump. nearbyMBRef=None teleports within the current cell. Failure paths call onTeleportFailure() (entity.cpp:3471, :3481, :3490, :3522, :3544, :3557, :3591, :3769); success calls onTeleportSuccess(nearbyEntity, lastSpaceID) (:3530, :3706). onTeleport() (entity.cpp:3778-3783) fires at the pre-transfer moment of the teleport flow.",
    "summaryZh": "（entity.cpp:3392）：跨空间 传送。nearbyMBRef=None 在当前 cell 内传送。失败路径调用 onTeleportFailure()（entity.cpp:3471、:3481、:3490、:3522、 :3544、:3557、:3591、:3769）；成功调用 onTeleportSuccess(nearbyEntity, lastSpaceID)（:3530、:3706）。 onTeleport()（entity.cpp:3778-3783）在传送流程的传输前时刻触发。",
    "sourceRefs": [
      "entity.cpp:3392",
      "entity.cpp:3471",
      "entity.cpp:3778-3783"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "topSpeed",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "topSpeed",
    "qualifier": "",
    "summaryEn": "entity.cpp:85-86 — server-side movement legality bound",
    "summaryZh": "entity.cpp:85-86——服务端移动合法性上界",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "topSpeedY",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "topSpeedY",
    "qualifier": "",
    "summaryEn": "entity.cpp:85-86 — server-side movement legality bound",
    "summaryZh": "entity.cpp:85-86——服务端移动合法性上界",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "volatileInfo",
    "owner": "entity",
    "domain": "cell",
    "kind": "attr",
    "signature": "volatileInfo",
    "qualifier": "",
    "summaryEn": "entity.cpp:88 (:2297) — per-axis volatile sync policy; also declarable in .def <Volatile>",
    "summaryZh": "entity.cpp:88（:2297）——分轴 volatile 同步策略；也可在 .def <Volatile> 声明",
    "sourceRefs": [],
    "page": "api-cellapp-entity"
  },
  {
    "member": "writeToDB",
    "owner": "entity",
    "domain": "cell",
    "kind": "method",
    "signature": "writeToDB(shouldAutoLoad, dbInterfaceName)",
    "qualifier": "",
    "summaryEn": "archives the entity to dbmgr (base+cell data); onWriteToDB fires on the script side when implemented — and on the cellapp it fires with **zero arguments** (entity.cpp:1238, immediately followed by backupCellData() :1239 and serialization). The same entity class's base-side callback of the same name takes one cellData snapshot argument (cellDataDict_, see [api-baseapp-entity](api-baseapp-entity.md)); write the signature as def onWriteToDB(self, cellData=None) to work on both. A cellapp entity has no cellData attribute (installCellDataAttr is never installed here) — cell properties are plain ins",
    "summaryZh": "（entity_macro.h:18）：把 实体（base+cell 数据）归档到 dbmgr；脚本定义了 onWriteToDB 会在落库前 触发，且 cellapp 侧以 **0 参**触发（entity.cpp:1238，紧接 backupCellData() :1239 再序列化）——同一实体类在 base 侧的同名回调 却带 1 个 cellData 快照参数（cellDataDict_，见 [api-baseapp-entity](api-baseapp-entity.md)），签名须写 def onWriteToDB(self, cellData=None) 两头兼容；cellapp 实体没有 cellData 属性（不装 installCellDataAttr），cell 属性就是普通实例属性。",
    "sourceRefs": [
      "entity_macro.h:18",
      "entity.cpp:1238"
    ],
    "page": "api-cellapp-entity"
  },
  {
    "member": "address",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "address()",
    "qualifier": "",
    "summaryEn": "Internal network interface address",
    "summaryZh": "内网接口地址",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "addSpaceGeometryMapping",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "addSpaceGeometryMapping(spaceID, mapper, path, shouldLoadOnServer, params)",
    "qualifier": "",
    "summaryEn": "Binds navmesh/geometry to a space; params maps layers→navmesh files; completion callbacks §3",
    "summaryZh": "为空间绑定 navmesh/几何；params 做 layer→navmesh 映射；完成回调见 §3",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "addWatcher",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "addWatcher(path, dataType, getFunction)",
    "qualifier": "",
    "summaryEn": "Register/remove a watched variable",
    "summaryZh": "注册/删除观察变量",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "cellAppData",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "attr",
    "signature": "cellAppData",
    "qualifier": "",
    "summaryEn": "cellapp.cpp:199 (pCellAppData_) — replicated across cellapps",
    "summaryZh": "cellapp.cpp:199（pCellAppData_）——跨 cellapp 复制",
    "sourceRefs": [
      "cellapp.cpp:199"
    ],
    "page": "api-cellapp"
  },
  {
    "member": "component",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "attr",
    "signature": "component",
    "qualifier": "",
    "summaryEn": "script.cpp:248 — 'cellapp' on this process",
    "summaryZh": "script.cpp:248——本进程为 'cellapp'",
    "sourceRefs": [
      "script.cpp:248"
    ],
    "page": "api-cellapp"
  },
  {
    "member": "createEntity",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "createEntity(entityType, spaceID, position, direction, params)",
    "qualifier": "",
    "summaryEn": "Creates a **cell-local** entity in a space that already exists on this cellapp. Failure raises TypeError: empty entityType (:488), spaceID not found on this cellapp (:496), app shutting down (:503); arg-shape errors (:480). Returns the entity object; a note in the impl (:521-527) documents that an entity destroyed during addEntityAndEnterWorld is still returned with isDestroyed = true",
    "summaryZh": "在**本 cellapp 已存在**的空间里创建 cell 本地实体。失败抛 TypeError：entityType 为空（:488）、本进程找不到 spaceID（:496）、正在关服（:503）；参数形状错误（:480）。返回实体对象；实现内注（:521-527）说明：实体若在 addEntityAndEnterWorld 中被销毁，仍会返回给脚本且 isDestroyed = true",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "createSpace",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "createSpace",
    "qualifier": "",
    "summaryEn": "**Absent**: the cellapp source material does not document it, and the fork registers no cellapp-side createSpace (grep over server/cellapp/ + lib/server/ = 0 hits). Space creation happens via the baseapp→cellappmgr path (Cellapp::onCreateCellEntityInNewSpaceFromBaseapp handles the resulting entity creation, cellapp.cpp:875)",
    "summaryZh": "**不存在**：cellapp 源料未记载，fork 也没有 cellapp 侧 createSpace 注册（grep server/cellapp/ + lib/server/ = 0 命中）。空间创建走 baseapp→cellappmgr 路径（Cellapp::onCreateCellEntityInNewSpaceFromBaseapp 处理随后的实体创建，cellapp.cpp:875）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "debugTracing",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "debugTracing()",
    "qualifier": "",
    "summaryEn": "PyGC extension-object leak counters",
    "summaryZh": "PyGC 扩展对象泄漏计数",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "delSpaceData",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "delSpaceData",
    "qualifier": "",
    "summaryEn": "Space key/value strings; string-only, _mapping write-protected — full contract below (§2 spaceData contract); change broadcast → callback onSpaceData (§3)",
    "summaryZh": "空间键值字符串；变更广播 → 回调 onSpaceData（§3）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "delWatcher",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "delWatcher(path)",
    "qualifier": "",
    "summaryEn": "Register/remove a watched variable",
    "summaryZh": "注册/删除观察变量",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "deregisterReadFileDescriptor",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "deregisterReadFileDescriptor",
    "qualifier": "",
    "summaryEn": "FD callbacks; shared impl lib/server/py_file_descriptor.cpp",
    "summaryZh": "FD 回调；共享实现 lib/server/py_file_descriptor.cpp",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "deregisterWriteFileDescriptor",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "deregisterWriteFileDescriptor",
    "qualifier": "",
    "summaryEn": "FD callbacks; shared impl lib/server/py_file_descriptor.cpp",
    "summaryZh": "FD 回调；共享实现 lib/server/py_file_descriptor.cpp",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "entities",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "attr",
    "signature": "entities",
    "qualifier": "",
    "summaryEn": "entity_app.h:410-411 — all entities in this process **including ghosts**; .garbages leak inspection documented in [entity lifecycle](entity-lifecycle-reference.md)",
    "summaryZh": "entity_app.h:410-411——本进程全部实体**含 ghost**；.garbages 泄漏排查见[实体生命周期篇](entity-lifecycle-reference.md)",
    "sourceRefs": [
      "entity_app.h:410-411"
    ],
    "page": "api-cellapp"
  },
  {
    "member": "executeRawDatabaseCommand",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "executeRawDatabaseCommand(command, callback, threadID, dbInterfaceName)",
    "qualifier": "",
    "summaryEn": "Raw DB command via dbmgr; callback signature (result, rows, insertid, error); same overwriting caveat as the baseapp face",
    "summaryZh": "经 dbmgr 执行原始 DB 命令；回调签名 (result, rows, insertid, error)；与 baseapp 面同样的覆写风险告警",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "genUUID64",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "genUUID64()",
    "qualifier": "",
    "summaryEn": "64-bit UUID; **emits a warning** when the process's global order is outside 0~65535 (script.cpp:99) because cross-process uniqueness then degrades to per-process",
    "summaryZh": "64 位 UUID；进程 global order 不在 0~65535 时**发运行时警告**（script.cpp:99），跨进程唯一性退化为进程内唯一",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "getAppFlags",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "getAppFlags",
    "qualifier": "",
    "summaryEn": "e.g. opt out of load balancing",
    "summaryZh": "例如退出负载均衡",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "getResFullPath",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "getResFullPath",
    "qualifier": "",
    "summaryEn": "Resource access bounded to KBE_RES_PATH — see [fixed directories](fixed-directories-and-path-resolution.md)",
    "summaryZh": "资源访问限定在 KBE_RES_PATH——见 [fixed 目录篇](fixed-directories-and-path-resolution.md)",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "getSpaceData",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "getSpaceData",
    "qualifier": "",
    "summaryEn": "Space key/value strings; string-only, _mapping write-protected — full contract below (§2 spaceData contract); change broadcast → callback onSpaceData (§3)",
    "summaryZh": "空间键值字符串；变更广播 → 回调 onSpaceData（§3）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "getSpaceGeometryMapping",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "getSpaceGeometryMapping(spaceID)",
    "qualifier": "",
    "summaryEn": "Current mapping name of a space",
    "summaryZh": "查询空间当前绑定名",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "getWatcher",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "getWatcher",
    "qualifier": "",
    "summaryEn": "Watcher tree read",
    "summaryZh": "读 Watcher 树",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "getWatcherDir",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "getWatcherDir",
    "qualifier": "",
    "summaryEn": "Watcher tree read",
    "summaryZh": "读 Watcher 树",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "globalData",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "attr",
    "signature": "globalData",
    "qualifier": "",
    "summaryEn": "entity_app.h:418-419 — dict-like, replicated to all baseapps+cellapps (server side is dbmgr-anchored; cellapp constructs a GlobalDataClient(DBMGR_TYPE, …))",
    "summaryZh": "entity_app.h:418-419——dict 式，向所有 baseapp+cellapp 复制（服务端锚在 dbmgr；cellapp 构造 GlobalDataClient(DBMGR_TYPE, …)）",
    "sourceRefs": [
      "entity_app.h:418-419"
    ],
    "page": "api-cellapp"
  },
  {
    "member": "hasRes",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "hasRes",
    "qualifier": "",
    "summaryEn": "Resource access bounded to KBE_RES_PATH — see [fixed directories](fixed-directories-and-path-resolution.md)",
    "summaryZh": "资源访问限定在 KBE_RES_PATH——见 [fixed 目录篇](fixed-directories-and-path-resolution.md)",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "isShuttingDown",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "isShuttingDown()",
    "qualifier": "",
    "summaryEn": "Shutdown state; also checked inside createEntity (cellapp.cpp:505-508)",
    "summaryZh": "关服状态；createEntity 内部也检查（cellapp.cpp:505-508）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "listPathRes",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "listPathRes",
    "qualifier": "",
    "summaryEn": "Resource access bounded to KBE_RES_PATH — see [fixed directories](fixed-directories-and-path-resolution.md)",
    "summaryZh": "资源访问限定在 KBE_RES_PATH——见 [fixed 目录篇](fixed-directories-and-path-resolution.md)",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "matchPath",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "matchPath",
    "qualifier": "",
    "summaryEn": "Resource access bounded to KBE_RES_PATH — see [fixed directories](fixed-directories-and-path-resolution.md)",
    "summaryZh": "资源访问限定在 KBE_RES_PATH——见 [fixed 目录篇](fixed-directories-and-path-resolution.md)",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "MemoryStream",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "MemoryStream()",
    "qualifier": "",
    "summaryEn": "KBEngine-serialization byte buffer; module **function** (not class — the PyMemoryStream type is type-only at :2453)",
    "summaryZh": "KBEngine 序列化字节缓冲；模块级**函数**（非 class——PyMemoryStream 类型仅 type-only，entitydef.cpp:2453）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "onAllSpaceGeometryLoaded",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "callback",
    "signature": "onAllSpaceGeometryLoaded(spaceID, isBootstrap, mapping)",
    "qualifier": "",
    "summaryEn": "All cells' geometry for the space done (spacememory.cpp:336); isBootstrap distinguishes the originating cell",
    "summaryZh": "该空间全部 cell 的几何完成（spacememory.cpp:336）；isBootstrap 标记发起 cell",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "onCellAppData",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "callback",
    "signature": "onCellAppData(key, value)",
    "qualifier": "",
    "summaryEn": "Cellapp::onBroadcastCellAppDataChanged after a successful remote write (cellapp.cpp:864)",
    "summaryZh": "Cellapp::onBroadcastCellAppDataChanged 中远端写入成功后（cellapp.cpp:864）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "onCellAppDataDel",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "callback",
    "signature": "onCellAppDataDel(key)",
    "qualifier": "",
    "summaryEn": "Same path after a successful remote delete (cellapp.cpp:844)",
    "summaryZh": "同路径远端删除成功后（cellapp.cpp:844）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "onGlobalData",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "callback",
    "signature": "onGlobalData(key, value)",
    "qualifier": "",
    "summaryEn": "EntityApp::onBroadcastGlobalDataChanged (lib/server/entity_app.h:1308) — shared by baseapp+cellapp",
    "summaryZh": "EntityApp::onBroadcastGlobalDataChanged（lib/server/entity_app.h:1308）——baseapp+cellapp 共用",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "onGlobalDataDel",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "callback",
    "signature": "onGlobalDataDel(key)",
    "qualifier": "",
    "summaryEn": "same file entity_app.h:1290",
    "summaryZh": "同文件 entity_app.h:1290",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "onInit",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "callback",
    "signature": "onInit(isReload)",
    "qualifier": "",
    "summaryEn": "Entry script, after all scripts loaded (initprogress_handler.cpp:132-143; the initial call passes 0; reloadScript triggers the reload call)",
    "summaryZh": "入口脚本，全部脚本加载后（initprogress_handler.cpp:132-143；首次调用传 0；reloadScript 触发 reload 调用）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "onReadyForLogin",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "callback",
    "signature": "onReadyForLogin(isBootstrap)",
    "qualifier": "",
    "summaryEn": "Cellapp init-progress poller (initprogress_handler.cpp:153-160). Return contract, fork-verified: return True → ready (:163, :177); otherwise a float, and progress counts as complete at >= 0.9999 (:194-196); no callback defined → immediately complete (:184-191). Material's \"≥ 1.0\" is close but the fork threshold is 0.9999 (§5)",
    "summaryZh": "cellapp 初始化进度轮询（initprogress_handler.cpp:153-160）。返回契约，fork 取证：返回 True → 就绪（:163、:177）；否则取浮点值，>= 0.9999 视为完成（:194-196）；未定义该回调 → 立即完成（:184-191）。源料「≥ 1.0」接近但 fork 阈值是 0.9999（§5）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "onSpaceData",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "callback",
    "signature": "onSpaceData(spaceID, key, value)",
    "qualifier": "",
    "summaryEn": "SpaceMemory::onSpaceDataChanged — set and delete both dispatch here with the delete carrying an empty value (spacememory.cpp:607-619)",
    "summaryZh": "SpaceMemory::onSpaceDataChanged——set 与 del 都派发到此，删除时 value 为空串（spacememory.cpp:607-619）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "onSpaceGeometryLoaded",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "callback",
    "signature": "onSpaceGeometryLoaded(spaceID, mapping)",
    "qualifier": "",
    "summaryEn": "Per-space geometry done (spacememory.cpp:308)",
    "summaryZh": "单空间几何装载完成（spacememory.cpp:308）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "open",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "open",
    "qualifier": "",
    "summaryEn": "Resource access bounded to KBE_RES_PATH — see [fixed directories](fixed-directories-and-path-resolution.md)",
    "summaryZh": "资源访问限定在 KBE_RES_PATH——见 [fixed 目录篇](fixed-directories-and-path-resolution.md)",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "publish",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "publish()",
    "qualifier": "",
    "summaryEn": "0 debug / 1 release",
    "summaryZh": "0 debug / 1 release",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "raycast",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "raycast(spaceID, layer, src, dst)",
    "qualifier": "",
    "summaryEn": "Geometry ray cast; requires the space to have geometry loaded via addSpaceGeometryMapping",
    "summaryZh": "几何射线；要求空间已 addSpaceGeometryMapping 装载几何",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "registerReadFileDescriptor",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "registerReadFileDescriptor",
    "qualifier": "",
    "summaryEn": "FD callbacks; shared impl lib/server/py_file_descriptor.cpp",
    "summaryZh": "FD 回调；共享实现 lib/server/py_file_descriptor.cpp",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "registerWriteFileDescriptor",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "registerWriteFileDescriptor",
    "qualifier": "",
    "summaryEn": "FD callbacks; shared impl lib/server/py_file_descriptor.cpp",
    "summaryZh": "FD 回调；共享实现 lib/server/py_file_descriptor.cpp",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "reloadScript",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "reloadScript(fullReload)",
    "qualifier": "",
    "summaryEn": "Reload entity scripts; completion triggers KBEngine.onInit(True); development-mode only",
    "summaryZh": "重载实体脚本；完成后触发 KBEngine.onInit(True)；仅限开发模式",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "scriptLogType",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "scriptLogType(logType)",
    "qualifier": "",
    "summaryEn": "Sets what print maps to (LOG_TYPE_*)",
    "summaryZh": "设定 print 映射的日志类型（LOG_TYPE_*）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "setAppFlags",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "setAppFlags",
    "qualifier": "",
    "summaryEn": "e.g. opt out of load balancing",
    "summaryZh": "例如退出负载均衡",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "setSpaceData",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "setSpaceData",
    "qualifier": "",
    "summaryEn": "Space key/value strings; string-only, _mapping write-protected — full contract below (§2 spaceData contract); change broadcast → callback onSpaceData (§3)",
    "summaryZh": "空间键值字符串；变更广播 → 回调 onSpaceData（§3）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "spaces",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "spaces",
    "qualifier": "",
    "summaryEn": "**Absent**: no KBEngine.spaces module attribute is registered in any process (grep registerPyObjectToScript(\"spaces\" over kbe/src = 0 hits); spaces are addressed per entity via spaceID, and creation follows the createSpace absence row above",
    "summaryZh": "**不存在**：任何进程都没有注册 KBEngine.spaces 模块属性（grep kbe/src 的 registerPyObjectToScript(\"spaces\" = 0 命中）；空间按实体的 spaceID 寻址，创建走上表 createSpace 缺席行所述路径",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "time",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "time()",
    "qualifier": "",
    "summaryEn": "Game tick count; tick length from gameUpdateHertz config",
    "summaryZh": "游戏tick计数；tick 长度由 gameUpdateHertz 配置决定",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "urlopen",
    "owner": "KBEngine",
    "domain": "cell",
    "kind": "method",
    "signature": "urlopen(url, callback, postData, headers)",
    "qualifier": "",
    "summaryEn": "Async HTTP(S); raises AssertionError on bad headers/postData/callback (pyurl.cpp:98, :116, :162, :174)",
    "summaryZh": "异步 HTTP(S)；headers/postData/callback 不合法抛 AssertionError（pyurl.cpp:98, :116, :162, :174）",
    "sourceRefs": [],
    "page": "api-cellapp"
  },
  {
    "member": "base",
    "owner": "entity",
    "domain": "client",
    "kind": "attr",
    "signature": "base",
    "qualifier": "",
    "summaryEn": "endpoints for base/cell parts; None until the server grants them",
    "summaryZh": "base/cell 部分的端点；服务端授予前为 None",
    "sourceRefs": [
      "entity.cpp:41-42",
      "entity.cpp:110-131"
    ],
    "page": "api-client"
  },
  {
    "member": "cell",
    "owner": "entity",
    "domain": "client",
    "kind": "attr",
    "signature": "cell",
    "qualifier": "",
    "summaryEn": "endpoints for base/cell parts; None until the server grants them",
    "summaryZh": "base/cell 部分的端点；服务端授予前为 None",
    "sourceRefs": [
      "entity.cpp:41-42",
      "entity.cpp:110-131"
    ],
    "page": "api-client"
  },
  {
    "member": "className",
    "owner": "entity",
    "domain": "client",
    "kind": "attr",
    "signature": "className",
    "qualifier": "",
    "summaryEn": "entity type name from its def module",
    "summaryZh": "def 模块中的实体类型名",
    "sourceRefs": [
      "entity_macro.h:61"
    ],
    "page": "api-client"
  },
  {
    "member": "clientapp",
    "owner": "entity",
    "domain": "client",
    "kind": "attr",
    "signature": "clientapp",
    "qualifier": "",
    "summaryEn": "the owning client app object",
    "summaryZh": "所属客户端 app 对象",
    "sourceRefs": [
      "entity.cpp:43"
    ],
    "page": "api-client"
  },
  {
    "member": "direction",
    "owner": "entity",
    "domain": "client",
    "kind": "attr",
    "signature": "direction",
    "qualifier": "",
    "summaryEn": "(roll, pitch, yaw) in radians; same sync discipline as position",
    "summaryZh": "（roll, pitch, yaw）弧度；同步纪律同 position",
    "sourceRefs": [
      "entity.cpp:45"
    ],
    "page": "api-client"
  },
  {
    "member": "id",
    "owner": "entity",
    "domain": "client",
    "kind": "attr",
    "signature": "id",
    "qualifier": "",
    "summaryEn": "entity ID; the getter macro returns id_",
    "summaryZh": "实体 ID；getter 宏返回 id_",
    "sourceRefs": [
      "entity_macro.h:58"
    ],
    "page": "api-client"
  },
  {
    "member": "isDestroyed",
    "owner": "entity",
    "domain": "client",
    "kind": "attr",
    "signature": "isDestroyed",
    "qualifier": "",
    "summaryEn": "destruction flag (not in the CHM material)",
    "summaryZh": "销毁标志（CHM 源料未记载）",
    "sourceRefs": [
      "entity_macro.h:60"
    ],
    "page": "api-client"
  },
  {
    "member": "onDestroy",
    "owner": "entity",
    "domain": "client",
    "kind": "callback",
    "signature": "onDestroy",
    "qualifier": "",
    "summaryEn": "CHM: \"called when the entity is destroyed\"",
    "summaryZh": "源料：「实体被销毁时调用」",
    "sourceRefs": [
      "entity.h:144",
      "entity_macro.h:1010-1032",
      "clientobjectbase.cpp:204-215"
    ],
    "page": "api-client"
  },
  {
    "member": "onEnterSpace",
    "owner": "entity",
    "domain": "client",
    "kind": "callback",
    "signature": "onEnterSpace",
    "qualifier": "",
    "summaryEn": "controlled entity enters a space",
    "summaryZh": "受控实体进入新 space",
    "sourceRefs": [
      "entity.cpp:580-586",
      "clientobjectbase.cpp:1034"
    ],
    "page": "api-client"
  },
  {
    "member": "onEnterWorld",
    "owner": "entity",
    "domain": "client",
    "kind": "callback",
    "signature": "onEnterWorld",
    "qualifier": "",
    "summaryEn": "entity enters the world; for the player entity it also becomes player first",
    "summaryZh": "实体进入世界；玩家实体则先成为 player",
    "sourceRefs": [
      "entity.cpp:561-568",
      "clientobjectbase.cpp:930-935"
    ],
    "page": "api-client"
  },
  {
    "member": "onLeaveSpace",
    "owner": "entity",
    "domain": "client",
    "kind": "callback",
    "signature": "onLeaveSpace",
    "qualifier": "",
    "summaryEn": "controlled entity leaves its space",
    "summaryZh": "受控实体离开当前 space",
    "sourceRefs": [
      "entity.cpp:588-594",
      "clientobjectbase.cpp:1055"
    ],
    "page": "api-client"
  },
  {
    "member": "onLeaveWorld",
    "owner": "entity",
    "domain": "client",
    "kind": "callback",
    "signature": "onLeaveWorld",
    "qualifier": "",
    "summaryEn": "entity leaves the world / view scope",
    "summaryZh": "实体离开世界/视野范围",
    "sourceRefs": [
      "entity.cpp:570-577",
      "clientobjectbase.cpp:969-972"
    ],
    "page": "api-client"
  },
  {
    "member": "onTimer",
    "owner": "entity",
    "domain": "client",
    "kind": "callback",
    "signature": "onTimer(timerID, userArg)",
    "qualifier": "",
    "summaryEn": "addTimer expiry",
    "summaryZh": "addTimer 到期",
    "sourceRefs": [
      "entity.cpp:894-898"
    ],
    "page": "api-client"
  },
  {
    "member": "position",
    "owner": "entity",
    "domain": "client",
    "kind": "attr",
    "signature": "position",
    "qualifier": "",
    "summaryEn": "world position; synced from server, client-side writes feed updatePlayerToServer",
    "summaryZh": "世界坐标；由服务端同步，客户端侧写入经 updatePlayerToServer 上送",
    "sourceRefs": [
      "entity.cpp:44",
      "clientobjectbase.cpp:1193-1275"
    ],
    "page": "api-client"
  },
  {
    "member": "spaceID",
    "owner": "entity",
    "domain": "client",
    "kind": "attr",
    "signature": "spaceID",
    "qualifier": "",
    "summaryEn": "ID of the space the entity is in",
    "summaryZh": "fork 的 Entities<T> 脚本类型上不存在这些子属性；作为客户端脚本的便捷变量属于插件层",
    "sourceRefs": [
      "entity_macro.h:59"
    ],
    "page": "api-client"
  },
  {
    "member": "velocity",
    "owner": "entity",
    "domain": "client",
    "kind": "attr",
    "signature": "velocity",
    "qualifier": "",
    "summaryEn": "movement speed used by moveToPoint (not in the CHM material)",
    "summaryZh": "moveToPoint 使用的移动速度（CHM 源料未记载）",
    "sourceRefs": [
      "entity.cpp:46"
    ],
    "page": "api-client"
  },
  {
    "member": "addTimer",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "addTimer",
    "qualifier": "",
    "summaryEn": "script timers → onTimer callback",
    "summaryZh": "脚本定时器 → onTimer 回调",
    "sourceRefs": [
      "entity.cpp:32-33",
      "entity.cpp:894-898"
    ],
    "page": "api-client"
  },
  {
    "member": "baseCall",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "baseCall(methodName: str, *args)",
    "qualifier": "",
    "summaryEn": "remote call to the entity's base part; no return (remote)",
    "summaryZh": "远程调用实体 base 部分；无返回值（远程调用）",
    "sourceRefs": [],
    "page": "api-client"
  },
  {
    "member": "bindAccountEmail",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "bindAccountEmail(emailaddress)",
    "qualifier": "",
    "summaryEn": "ask baseapp to bind an email to the account no kbe/src implementation found",
    "summaryZh": "请求 baseapp 为账号绑定邮箱 kbe/src 未找到实现",
    "sourceRefs": [],
    "page": "api-client"
  },
  {
    "member": "callback",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "callback(time: float, callbackObj) -> int",
    "qualifier": "",
    "summaryEn": "",
    "summaryZh": "",
    "sourceRefs": [
      "clientapp.cpp:195",
      "clientobjectbase.cpp:254-284"
    ],
    "page": "api-client"
  },
  {
    "member": "cancelCallback",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "cancelCallback(callbackID: int)",
    "qualifier": "",
    "summaryEn": "",
    "summaryZh": "",
    "sourceRefs": [
      "clientapp.cpp:196",
      "clientobjectbase.cpp:287-309"
    ],
    "page": "api-client"
  },
  {
    "member": "cancelController",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "cancelController",
    "qualifier": "",
    "summaryEn": "cancel an active movement/controller",
    "summaryZh": "取消进行中的移动/控制器",
    "sourceRefs": [
      "entity.cpp:30"
    ],
    "page": "api-client"
  },
  {
    "member": "cellCall",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "cellCall(methodName: str, *args)",
    "qualifier": "",
    "summaryEn": "remote call to the entity's cell part; no return (remote)",
    "summaryZh": "远程调用实体 cell 部分；无返回值（远程调用）",
    "sourceRefs": [],
    "page": "api-client"
  },
  {
    "member": "createAccount",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "createAccount(username, password)",
    "qualifier": "",
    "summaryEn": "request account creation on the server; UI fires \"createAccount\" protocol path: ClientObjectBase::createAccount() (clientobjectbase.cpp:449-459) — no Python registration",
    "summaryZh": "请求在服务器上创建账号；UI 触发 \"createAccount\" 协议路径：ClientObjectBase::createAccount()（clientobjectbase.cpp:449-459）——无 Python 注册",
    "sourceRefs": [],
    "page": "api-client"
  },
  {
    "member": "delTimer",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "delTimer",
    "qualifier": "",
    "summaryEn": "script timers → onTimer callback",
    "summaryZh": "脚本定时器 → onTimer 回调",
    "sourceRefs": [
      "entity.cpp:32-33",
      "entity.cpp:894-898"
    ],
    "page": "api-client"
  },
  {
    "member": "deregisterEvent",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "deregisterEvent(eventName: str, callbackObj)",
    "qualifier": "",
    "summaryEn": "remove a previously stored callback",
    "summaryZh": "移除已存回调",
    "sourceRefs": [
      "entity_macro.h:48"
    ],
    "page": "api-client"
  },
  {
    "member": "disconnect",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "disconnect()",
    "qualifier": "",
    "summaryEn": "",
    "summaryZh": "",
    "sourceRefs": [
      "clientapp.cpp:199"
    ],
    "page": "api-client"
  },
  {
    "member": "findEntity",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "findEntity(entityID)",
    "qualifier": "",
    "summaryEn": "look up an entity instance by ID **no registration point in client_lib at all** — client-side lookup in-script is spelled KBEngine.entities[entityID] against the fork-registered entities object (§3)",
    "summaryZh": "按 ID 查找实体实例 **client_lib 中完全无注册点**——fork 侧的等价写法是对已注册的 entities 对象做 KBEngine.entities[entityID]（§3）",
    "sourceRefs": [],
    "page": "api-client"
  },
  {
    "member": "fireEvent",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "fireEvent(eventName, data)",
    "qualifier": "",
    "summaryEn": "Module-level event dispatch: wraps the args into an EventData_Script and fires it into the client event handler (clientapp.cpp:493+). Note the fork's signature: args[1] is converted with PyUnicode_AsUTF8AndSize, i.e. the payload is a **string**, not arbitrary objects. Entity-scoped events use Entity.fireEvent (§4) instead; the CHM material documents only the entity-level one.",
    "summaryZh": "模块级事件派发：把参数包成 EventData_Script 后向客户端事件处理器派发 （clientapp.cpp:493+）。注意 fork 的签名：args[1] 经 PyUnicode_AsUTF8AndSize 转换，即载荷是**字符串**而非任意对象。实体范围的 事件用 Entity.fireEvent（§4）；CHM 源料只记载了实体级的那一个。",
    "sourceRefs": [
      "clientapp.cpp:493"
    ],
    "page": "api-client"
  },
  {
    "member": "getComponent",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "getComponent(componentName: str, all: bool = False)",
    "qualifier": "",
    "summaryEn": "returns the attached entity component by type name; all=True returns a tuple of all instances, False the first or None",
    "summaryZh": "按类型名取挂接的实体组件；all=True 返回全部实例的元组，False 返回第一个或 None",
    "sourceRefs": [
      "entity.cpp:34",
      "entity_macro.h:1276-1355"
    ],
    "page": "api-client"
  },
  {
    "member": "getResFullPath",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "getResFullPath",
    "qualifier": "",
    "summaryEn": "resource-path helpers",
    "summaryZh": "资源路径辅助",
    "sourceRefs": [
      "clientapp.cpp:204-215"
    ],
    "page": "api-client"
  },
  {
    "member": "getSpaceData",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "getSpaceData(key)",
    "qualifier": "",
    "summaryEn": "Returns the space-data string for key. Space data arrives from the server (setSpaceData on the server side); the client keeps it in the spacedatas_ map. __py_GetSpaceData raises TypeError when the argument count is wrong and when the key is not present — **missing keys are an exception, not None** (kbe/src/lib/client_lib/clientobjectbase.cpp:2420-2450).",
    "summaryZh": "返回 key 对应的 space 数据字符串。space 数据由服务端下发（服务端 setSpaceData），客户端存于 spacedatas_ 映射。__py_GetSpaceData 在参数 个数不对、以及 key 不存在时抛 TypeError——**key 缺失是异常，不是 None**（kbe/src/lib/client_lib/clientobjectbase.cpp:2420-2450）。",
    "sourceRefs": [
      "kbe/src/lib/client_lib/clientobjectbase.cpp:2420-2450"
    ],
    "page": "api-client"
  },
  {
    "member": "getWatcher",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "getWatcher",
    "qualifier": "",
    "summaryEn": "watcher queries",
    "summaryZh": "watcher 查询",
    "sourceRefs": [
      "clientapp.cpp:197-198"
    ],
    "page": "api-client"
  },
  {
    "member": "getWatcherDir",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "getWatcherDir",
    "qualifier": "",
    "summaryEn": "watcher queries",
    "summaryZh": "watcher 查询",
    "sourceRefs": [
      "clientapp.cpp:197-198"
    ],
    "page": "api-client"
  },
  {
    "member": "hasRes",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "hasRes",
    "qualifier": "",
    "summaryEn": "resource-path helpers",
    "summaryZh": "资源路径辅助",
    "sourceRefs": [
      "clientapp.cpp:204-215"
    ],
    "page": "api-client"
  },
  {
    "member": "isPlayer",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "isPlayer() -> bool",
    "qualifier": "",
    "summaryEn": "true when the entity's ID equals the client's controlled entityID_",
    "summaryZh": "实体 ID 等于客户端控制的 entityID_ 时为真",
    "sourceRefs": [
      "entity.cpp:31",
      "entity.cpp:840-853"
    ],
    "page": "api-client"
  },
  {
    "member": "kbassert",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "kbassert",
    "qualifier": "",
    "summaryEn": "debug assert hook",
    "summaryZh": "调试断言挂点",
    "sourceRefs": [
      "clientapp.cpp:200"
    ],
    "page": "api-client"
  },
  {
    "member": "listPathRes",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "listPathRes",
    "qualifier": "",
    "summaryEn": "resource-path helpers",
    "summaryZh": "资源路径辅助",
    "sourceRefs": [
      "clientapp.cpp:204-215"
    ],
    "page": "api-client"
  },
  {
    "member": "login",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "login(username, password)",
    "qualifier": "",
    "summaryEn": "login to the KBEngine server via loginapp; UI layers are told to fire a \"login\" event instead of calling directly protocol path exists: ClientObjectBase::login() sends LoginappInterface::login (clientobjectbase.cpp:604-632) — no Python registration",
    "summaryZh": "经 loginapp 登录 KBEngine 服务器；UI 层被告知改为触发 \"login\" 事件而非直接调用 协议路径存在：ClientObjectBase::login() 发送 LoginappInterface::login（clientobjectbase.cpp:604-632）——无 Python 注册",
    "sourceRefs": [],
    "page": "api-client"
  },
  {
    "member": "matchPath",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "matchPath",
    "qualifier": "",
    "summaryEn": "resource-path helpers",
    "summaryZh": "资源路径辅助",
    "sourceRefs": [
      "clientapp.cpp:204-215"
    ],
    "page": "api-client"
  },
  {
    "member": "moveToPoint",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "moveToPoint",
    "qualifier": "",
    "summaryEn": "movement request handled by moveto_point_handler",
    "summaryZh": "移动请求，由 moveto_point_handler 处理",
    "sourceRefs": [
      "entity.cpp:29"
    ],
    "page": "api-client"
  },
  {
    "member": "newPassword",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "newPassword(oldpassword, newpassword)",
    "qualifier": "",
    "summaryEn": "set a new password for the account no kbe/src implementation found (no Python registration)",
    "summaryZh": "为账号设置新密码 kbe/src 未找到实现（无 Python 注册）",
    "sourceRefs": [],
    "page": "api-client"
  },
  {
    "member": "open",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "open",
    "qualifier": "",
    "summaryEn": "resource-path helpers",
    "summaryZh": "资源路径辅助",
    "sourceRefs": [
      "clientapp.cpp:204-215"
    ],
    "page": "api-client"
  },
  {
    "member": "player",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "player()",
    "qualifier": "",
    "summaryEn": "Returns the entity the client controls, or None when there is none (e.g. before login). The C++ path is ClientObjectBase::pPlayer() — a direct lookup of the client's entityID_ in the live registry (kbe/src/lib/client_lib/clientobjectbase.cpp:1153-1156) — wrapped by __py_getPlayer which INCREFs and returns the entity or S_Return (→ None) (clientobjectbase.cpp:1159-1171). The registry behind it is the same Entities<T> map documented in [Entity lifecycle](entity-lifecycle-reference.md).",
    "summaryZh": "返回当前客户端控制的实体；不存在时（如未登录）返回 None。C++ 路径是 ClientObjectBase::pPlayer()——用客户端的 entityID_ 在活跃注册表里直接 查找（kbe/src/lib/client_lib/clientobjectbase.cpp:1153-1156）——再由 __py_getPlayer 包装，INCREF 后返回实体或 S_Return（→ None） （clientobjectbase.cpp:1159-1171）。背后的注册表正是 [Entity 生命周期](entity-lifecycle-reference.md)所述的同一个 Entities<T> 映射。",
    "sourceRefs": [
      "kbe/src/lib/client_lib/clientobjectbase.cpp:1153-1156"
    ],
    "page": "api-client"
  },
  {
    "member": "publish",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "publish",
    "qualifier": "",
    "summaryEn": "app publish state",
    "summaryZh": "应用 publish 状态",
    "sourceRefs": [
      "clientapp.cpp:191"
    ],
    "page": "api-client"
  },
  {
    "member": "registerEvent",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "registerEvent(eventName: str, callbackObj)",
    "qualifier": "",
    "summaryEn": "store a callback in the entity's events_ map",
    "summaryZh": "向实体 events_ 映射存入回调",
    "sourceRefs": [
      "entity_macro.h:47"
    ],
    "page": "api-client"
  },
  {
    "member": "reloginBaseapp",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "reloginBaseapp()",
    "qualifier": "",
    "summaryEn": "re-login to baseapp after a drop, faster than full login; UI fires \"reloginBaseapp\" protocol path: ClientObjectBase::reloginBaseapp() sends BaseappInterface::reloginBaseapp with name/password/rndUUID/entityID (clientobjectbase.cpp:655-668) — no Python registration",
    "summaryZh": "掉线后向 baseapp 重登录，比完整登录快；UI 触发 \"reloginBaseapp\" 协议路径：ClientObjectBase::reloginBaseapp() 携 name/password/rndUUID/entityID 发送 BaseappInterface::reloginBaseapp（clientobjectbase.cpp:655-668）——无 Python 注册",
    "sourceRefs": [],
    "page": "api-client"
  },
  {
    "member": "resetPassword",
    "owner": "KBEngine",
    "domain": "client",
    "kind": "method",
    "signature": "resetPassword(username)",
    "qualifier": "",
    "summaryEn": "ask loginapp to email a password reset no kbe/src implementation found",
    "summaryZh": "请求 loginapp 发送密码重置邮件 kbe/src 未找到实现",
    "sourceRefs": [],
    "page": "api-client"
  },
  {
    "member": "base",
    "owner": "entity",
    "domain": "core",
    "kind": "method",
    "signature": "base",
    "qualifier": "",
    "summaryEn": "are read-only EntityCall attributes, None when the part does not exist (base side: baseapp/Entity.md:346-384; cell side: cellapp/Entity.md:963-1163 for the client broadcast family).",
    "summaryZh": "都是只读 EntityCall 属性，对应部分不存在时为 None（base 侧：baseapp/Entity.md:346-384；cell 侧客户端广播族：cellapp/Entity.md:963-1163）。",
    "sourceRefs": [],
    "page": "api-core-concepts"
  },
  {
    "member": "cell",
    "owner": "entity",
    "domain": "core",
    "kind": "method",
    "signature": "cell",
    "qualifier": "",
    "summaryEn": "are read-only EntityCall attributes, None when the part does not exist (base side: baseapp/Entity.md:346-384; cell side: cellapp/Entity.md:963-1163 for the client broadcast family).",
    "summaryZh": "都是只读 EntityCall 属性，对应部分不存在时为 None（base 侧：baseapp/Entity.md:346-384；cell 侧客户端广播族：cellapp/Entity.md:963-1163）。",
    "sourceRefs": [],
    "page": "api-core-concepts"
  },
  {
    "member": "client",
    "owner": "entity",
    "domain": "core",
    "kind": "method",
    "signature": "client",
    "qualifier": "",
    "summaryEn": "are read-only EntityCall attributes, None when the part does not exist (base side: baseapp/Entity.md:346-384; cell side: cellapp/Entity.md:963-1163 for the client broadcast family).",
    "summaryZh": "都是只读 EntityCall 属性，对应部分不存在时为 None（base 侧：baseapp/Entity.md:346-384；cell 侧客户端广播族：cellapp/Entity.md:963-1163）。",
    "sourceRefs": [],
    "page": "api-core-concepts"
  },
  {
    "member": "id",
    "owner": "entity",
    "domain": "core",
    "kind": "method",
    "signature": "id",
    "qualifier": "",
    "summaryEn": "is the same integer on the base, cell, and client sides of the same entity (baseapp/Entity.md:423-431, cellapp/Entity.md:1075-1083, client/Entity.md:35).",
    "summaryZh": "在同一实体的 base、cell、client 侧是同一个整数（baseapp/Entity.md:423-431、cellapp/Entity.md:1075-1083、client/Entity.md:35）。",
    "sourceRefs": [],
    "page": "api-core-concepts"
  },
  {
    "member": "accountLoginResponse",
    "owner": "KBEngine",
    "domain": "interfaces",
    "kind": "method",
    "signature": "KBEngine.accountLoginResponse(commitName, realAccountName, extraDatas, errorCode)",
    "qualifier": "",
    "summaryEn": "Submits the script's verdict for an onRequestAccountLogin callback. **Trigger timing**: call it after your third-party platform check finishes; the engine is parked on the pending-request map until then.",
    "summaryZh": "提交脚本对 onRequestAccountLogin 回调的处理结论。**触发时机**：第三方 平台核验完成后调用；在此之前引擎把请求挂起在 pending-request 表上。",
    "sourceRefs": [
      "interfaces.cpp:187",
      "interfaces.cpp:651-695",
      "interfaces.cpp:704"
    ],
    "page": "api-interfaces"
  },
  {
    "member": "addTimer",
    "owner": "KBEngine",
    "domain": "interfaces",
    "kind": "method",
    "signature": "KBEngine.addTimer(initialOffset, repeatOffset, callbackObj)",
    "qualifier": "",
    "summaryEn": "Registers a timer on the interfaces main loop. **Trigger timing**: the callback first fires after initialOffset seconds of game time, then every repeatOffset seconds while it is set.",
    "summaryZh": "在 interfaces 主循环上注册定时器。**触发时机**：回调先在 initialOffset 秒游戏时间后执行一次，之后每 repeatOffset 秒执行一次（只要未移除）。",
    "sourceRefs": [
      "lib/server/script_timers.cpp:40-89"
    ],
    "page": "api-interfaces"
  },
  {
    "member": "chargeResponse",
    "owner": "KBEngine",
    "domain": "interfaces",
    "kind": "method",
    "signature": "KBEngine.chargeResponse(orderID, extraDatas, errorCode)",
    "qualifier": "",
    "summaryEn": "Submits the billing verdict for an onRequestCharge callback.",
    "summaryZh": "提交脚本对 onRequestCharge 回调的计费结论。",
    "sourceRefs": [
      "interfaces.cpp:186",
      "interfaces.cpp:766-839",
      "interfaces.cpp:848"
    ],
    "page": "api-interfaces"
  },
  {
    "member": "createAccountResponse",
    "owner": "KBEngine",
    "domain": "interfaces",
    "kind": "method",
    "signature": "KBEngine.createAccountResponse(commitName, realAccountName, extraDatas, errorCode)",
    "qualifier": "",
    "summaryEn": "Submits the script's verdict for an onRequestCreateAccount callback.",
    "summaryZh": "提交脚本对 onRequestCreateAccount 回调的处理结论。",
    "sourceRefs": [
      "interfaces.cpp:188",
      "interfaces.cpp:539-581",
      "interfaces.cpp:592"
    ],
    "page": "api-interfaces"
  },
  {
    "member": "delTimer",
    "owner": "KBEngine",
    "domain": "interfaces",
    "kind": "method",
    "signature": "KBEngine.delTimer(id)",
    "qualifier": "",
    "summaryEn": "Removes a registered timer.",
    "summaryZh": "移除已注册的定时器。",
    "sourceRefs": [
      "python_app.cpp:330",
      "python_app.cpp:755-775",
      "script_timers.cpp:96-105"
    ],
    "page": "api-interfaces"
  },
  {
    "member": "executeRawDatabaseCommand",
    "owner": "KBEngine",
    "domain": "interfaces",
    "kind": "method",
    "signature": "KBEngine.executeRawDatabaseCommand(command, callback, threadID, dbInterfaceName)",
    "qualifier": "",
    "summaryEn": "Executes a raw DB command through dbmgr. The material's caveat stands and is structural: entity data written this way can be overwritten by a later entity archive — prefer the entity DB API for entity data.",
    "summaryZh": "经 dbmgr 执行原始数据库命令。源料的告诫是结构性的：用本函数改实体数据， 可能被实体后续归档覆盖——实体数据请走实体 DB API。",
    "sourceRefs": [
      "interfaces.cpp:189",
      "interfaces.cpp:240-283",
      "dbmgr.cpp:803-810"
    ],
    "page": "api-interfaces"
  },
  {
    "member": "onInterfaceAppReady",
    "owner": "KBEngine",
    "domain": "interfaces",
    "kind": "callback",
    "signature": "onInterfaceAppReady()",
    "qualifier": "",
    "summaryEn": "Interfaces::initializeEnd, after script load, main-tick timer and dbmgr-less init — before the telnet server starts (interfaces.cpp:151-158; timer :141-142)",
    "summaryZh": "Interfaces::initializeEnd，脚本加载、主 tick 定时器与无 dbmgr 的 init 之后、telnet server 启动之前（interfaces.cpp:151-158；定时器 :141-142）",
    "sourceRefs": [],
    "page": "api-interfaces"
  },
  {
    "member": "onInterfaceAppShutDown",
    "owner": "KBEngine",
    "domain": "interfaces",
    "kind": "callback",
    "signature": "onInterfaceAppShutDown()",
    "qualifier": "",
    "summaryEn": "Interfaces::onShutdownBegin (interfaces.cpp:73-80)",
    "summaryZh": "Interfaces::onShutdownBegin（interfaces.cpp:73-80）",
    "sourceRefs": [],
    "page": "api-interfaces"
  },
  {
    "member": "onRequestAccountLogin",
    "owner": "KBEngine",
    "domain": "interfaces",
    "kind": "callback",
    "signature": "onRequestAccountLogin(loginName, password, datas)",
    "qualifier": "",
    "summaryEn": "Interfaces::onAccountLogin (interfaces.cpp:605-650); dbmgr→interfaces login check. Duplicate in-flight name ignored (:612-617). Profiled (profile.cpp:8)",
    "summaryZh": "Interfaces::onAccountLogin（interfaces.cpp:605-650）；dbmgr→interfaces 登录核验。同名在途请求忽略（:612-617）。已计名（profile.cpp:8）",
    "sourceRefs": [],
    "page": "api-interfaces"
  },
  {
    "member": "onRequestCharge",
    "owner": "KBEngine",
    "domain": "interfaces",
    "kind": "callback",
    "signature": "onRequestCharge(ordersID, entityDBID, datas)",
    "qualifier": "",
    "summaryEn": "Interfaces::charge (interfaces.cpp:717-763); fired when baseapp's KBEngine.charge is relayed dbmgr→interfaces (baseapp entry baseapp.cpp:3435). Duplicate order id rejected with ERROR_MSG (:736-741). Profiled (profile.cpp:9)",
    "summaryZh": "Interfaces::charge（interfaces.cpp:717-763）；baseapp 的 KBEngine.charge 经 dbmgr→interfaces 中转后触发（baseapp 入口 baseapp.cpp:3435）。重复订单号 ERROR_MSG 后拒绝（:736-741）。已计名（profile.cpp:9）",
    "sourceRefs": [],
    "page": "api-interfaces"
  },
  {
    "member": "onRequestCreateAccount",
    "owner": "KBEngine",
    "domain": "interfaces",
    "kind": "callback",
    "signature": "onRequestCreateAccount(registerName, password, datas)",
    "qualifier": "",
    "summaryEn": "Interfaces::reqCreateAccount (interfaces.cpp:488-533); called when dbmgr forwards a client register request. Duplicate in-flight name is silently ignored (:501-506). Profiled as onRequestCreateAccount (profile.cpp:7)",
    "summaryZh": "Interfaces::reqCreateAccount（interfaces.cpp:488-533）；dbmgr 转发客户端注册请求时调用。同名在途请求静默忽略（:501-506）。计名为 onRequestCreateAccount（profile.cpp:7）",
    "sourceRefs": [],
    "page": "api-interfaces"
  },
  {
    "member": "urlopen",
    "owner": "KBEngine",
    "domain": "interfaces",
    "kind": "method",
    "signature": "KBEngine.urlopen(url, callback, postData, headers)",
    "qualifier": "",
    "summaryEn": "Asynchronous HTTP(S) request, backed by libcurl (lib/network/http_utility.h:86, SSL options :127+). The request runs off the main thread; the callback is invoked on the main loop.",
    "summaryZh": "异步 HTTP(S) 请求，底层 libcurl（lib/network/http_utility.h:86，SSL 选项 :127+）。请求在主线程之外执行，回调回到主循环。",
    "sourceRefs": [
      "lib/network/http_utility.h:86",
      "lib/pyscript/pyurl.cpp:15-25"
    ],
    "page": "api-interfaces"
  },
  {
    "member": "addTimer",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "method",
    "signature": "addTimer(initialOffset, repeatOffset=0, callbackObj=None)",
    "qualifier": "",
    "summaryEn": "/ delTimer(id) — shared face, §2.1 of [api-baseapp](api-baseapp.md) applies; anchors python_app.cpp:329-330 (registration), :721-753 (__py_addTimer), :755-771 (__py_delTimer). Fork detail: __py_addTimer parses \"ffO\" — the callback argument is **required**, not optional with a None default (deviation row D1). Repeat offsets ≤ 0 produce a single-shot timer (kbe/src/lib/server/script_timers.cpp:56-66: repeatTicks stays 0 unless repeatOffset > 0); negative initialOffset is clamped to 0 with a warning (script_timers.cpp:43-49), rather than \"ignored\" as the material says.",
    "summaryZh": "/ delTimer(id) —— 共享面，适用 [api-baseapp](../knowledge/api-baseapp.md) §2.1；锚点 python_app.cpp:329-330（注册）、:721-753（__py_addTimer）、 :755-771（__py_delTimer）。fork 细节：__py_addTimer 按 \"ffO\" 解析——callback 参数是**必填**，并非默认 None 的可选参 （偏离表 D1 行）。repeatOffset ≤ 0 得到单次 timer （kbe/src/lib/server/script_timers.cpp:56-66：仅当 repeatOffset > 0 时 repeatTicks 才非 0）；负的 initialOffset 会钳到 0 并告警（script_timers.cpp:43-49）， 而非源料所称\"忽略\"。",
    "sourceRefs": [
      "kbe/src/lib/server/script_timers.cpp:56-66"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "delTimer",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "method",
    "signature": "delTimer",
    "qualifier": "",
    "summaryEn": "identical to loginapp (§2).",
    "summaryZh": "— 与 loginapp 相同（§2）。",
    "sourceRefs": [],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "executeRawDatabaseCommand",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "method",
    "signature": "executeRawDatabaseCommand(command, callback, threadID, dbInterfaceName)",
    "qualifier": "",
    "summaryEn": "the only app-specific KBEngine method dbmgr registers: dbmgr.cpp:355 (APPEND_SCRIPT_MODULE_METHOD inside Dbmgr::installPyModules, which otherwise just chains PythonApp::installPyModules + EntityDef module installation, dbmgr.cpp:331-333).",
    "summaryZh": "— dbmgr 注册的唯一 app 专属 KBEngine 方法： dbmgr.cpp:355（位于 Dbmgr::installPyModules 内；该函数其余部分 只是串联 PythonApp::installPyModules 与 EntityDef 模块安装， dbmgr.cpp:331-333）。",
    "sourceRefs": [
      "dbmgr.cpp:355",
      "dbmgr.cpp:331-333"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onCreateAccountCallbackFromDB",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onCreateAccountCallbackFromDB(accountName, errorno, datas)",
    "qualifier": "",
    "summaryEn": "invoked at loginapp.cpp:588-594; the pending record is removed at :609.",
    "summaryZh": "— loginapp.cpp:588-594 调用；pending 记录在 :609 移除。",
    "sourceRefs": [
      "loginapp.cpp:588-594"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onDBMgrReady",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onDBMgrReady()",
    "qualifier": "",
    "summaryEn": "end of Dbmgr::initializeEnd (dbmgr.cpp:306-313).",
    "summaryZh": "— Dbmgr::initializeEnd 末尾 （dbmgr.cpp:306-313）。",
    "sourceRefs": [
      "dbmgr.cpp:306-313"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onDBMgrShutDown",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onDBMgrShutDown()",
    "qualifier": "",
    "summaryEn": "Dbmgr::onShutdownBegin (dbmgr.cpp:153-156).",
    "summaryZh": "— Dbmgr::onShutdownBegin （dbmgr.cpp:153-156）。",
    "sourceRefs": [
      "dbmgr.cpp:153-156"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onLoggerAppReady",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onLoggerAppReady()",
    "qualifier": "",
    "summaryEn": "end of Logger::initializeEnd (logger.cpp:126-135).",
    "summaryZh": "— Logger::initializeEnd 末尾 （logger.cpp:126-135）。",
    "sourceRefs": [
      "logger.cpp:126-135"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onLoggerAppShutDown",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onLoggerAppShutDown()",
    "qualifier": "",
    "summaryEn": "Logger::onShutdownBegin (logger.cpp:215-218).",
    "summaryZh": "— Logger::onShutdownBegin （logger.cpp:215-218）。",
    "sourceRefs": [
      "logger.cpp:215-218"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onLoginAppReady",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onLoginAppReady()",
    "qualifier": "",
    "summaryEn": "invoked at the end of Loginapp::initializeEnd with format \"\" (loginapp.cpp:170-180; call at :174-175).",
    "summaryZh": "— 在 Loginapp::initializeEnd 末尾以格式 \"\" 调用（loginapp.cpp:170-180；调用点 :174-175）。",
    "sourceRefs": [
      "loginapp.cpp:170-180"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onLoginAppShutDown",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onLoginAppShutDown()",
    "qualifier": "",
    "summaryEn": "invoked from Loginapp::onShutdownBegin (loginapp.cpp:59-62).",
    "summaryZh": "— Loginapp::onShutdownBegin 调用 （loginapp.cpp:59-62）。",
    "sourceRefs": [
      "loginapp.cpp:59-62"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onLoginCallbackFromDB",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onLoginCallbackFromDB(loginName, accountName, errorno, datas)",
    "qualifier": "",
    "summaryEn": "the dbmgr round-trip callback, invoked at loginapp.cpp:1229-1235 while resolving the pending record (:1222).",
    "summaryZh": "— dbmgr 回程回调，loginapp.cpp:1229-1235 调用，处理中的 pending 记录在 :1222 查找。",
    "sourceRefs": [
      "loginapp.cpp:1229-1235"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onLogWrote",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onLogWrote(datas)",
    "qualifier": "",
    "summaryEn": "invoked for every log item when the entry script defines it (logger.cpp:286-316; detection is cached in a function static at :287). datas is the fully formatted log line passed as bytes (\"y#\" format, :290-294). The fork's return-value contract goes beyond the material: returning False marks the item non-persistent (:297-301), returning a str/bytes **rewrites the persisted line** (:303-316), any other truthy return persists the original. The material documents only the argument, not these return semantics.",
    "summaryZh": "— 入口脚本实现该函数时，每条日志都会调用 （logger.cpp:286-316；检测在函数级 static 缓存，:287）。 datas 是完整格式化后的日志行，以 bytes 传入（\"y#\" 格式， :290-294）。fork 的返回值契约超出源料：返回 False 则该条不落盘 （:297-301）；返回 str/bytes 会**改写落盘内容** （:303-316）；其余真值按原样落盘。源料只记载了参数， 未记载这些返回语义。",
    "sourceRefs": [
      "logger.cpp:286-316"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onReadyForShutDown",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onReadyForShutDown()",
    "qualifier": "",
    "summaryEn": "polled from Dbmgr::canShutdown when the entry script defines it (dbmgr.cpp:77-95): the process exits only if the callback returns exactly Py_True; anything else yields CAN_SHUTDOWN_STATE_USER_FALSE and shutdown is re-asked later — matching the material's \"return True to allow exit\".",
    "summaryZh": "— 入口脚本实现该函数时由 Dbmgr::canShutdown 轮询（dbmgr.cpp:77-95）：仅当回调恰好返回 Py_True 才允许退出；其余返回值得 CAN_SHUTDOWN_STATE_USER_FALSE，稍后再次询问——与源料 \"返回 True 允许退出\"一致。",
    "sourceRefs": [
      "dbmgr.cpp:77-95"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onRequestCreateAccount",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onRequestCreateAccount(accountName, password, datas)",
    "qualifier": "",
    "summaryEn": "invoked with format \"ssy#\" (loginapp.cpp:367-373). Return contract: bare error code or tuple (errorno, accountName, password, datas) — violations are logged at loginapp.cpp:386 and :409 (which spells out the tuple shape). Requests tracked in pendingCreateMgr_ (find :348, insert :512).",
    "summaryZh": "— 以格式 \"ssy#\" 调用（loginapp.cpp:367-373）。返回契约：裸错误码或元组 (errorno, accountName, password, datas)——违约在 loginapp.cpp:386 与 :409 记日志（:409 明确写出元组形状）。请求记入 pendingCreateMgr_（find :348，insert :512）。",
    "sourceRefs": [
      "loginapp.cpp:367-373",
      "loginapp.cpp:386"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onRequestLogin",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onRequestLogin(loginName, password, clientType, datas)",
    "qualifier": "",
    "summaryEn": "invoked from Loginapp::login with format \"ssby#\" (loginapp.cpp:1012-1018). Return contract verified: the C++ side accepts either a bare error code or a **5-tuple** parsed with \"H|s|s|b|y#\" (errorno, loginName, password, clientType, datas; parse at loginapp.cpp:1024-1029, non-sequence / wrong-size results rejected at :1065-1072). A non-SERVER_SUCCESS code routes to _loginFailed (:1052-1056); an empty loginName fails with SERVER_ERR_NAME (:1058-1064). Successful requests are tracked in pendingLoginMgr_ (pendingLoginMgr.h; find/insert at loginapp.cpp:1086-1094), which is the queue the material's ",
    "summaryZh": "— 由 Loginapp::login 以格式 \"ssby#\" 调用 （loginapp.cpp:1012-1018）。返回契约已核验：C++ 侧接受裸错误码或 **五元组**，按 \"H|s|s|b|y#\" 解析 （errorno, loginName, password, clientType, datas；解析在 loginapp.cpp:1024-1029，非序列/长度不符在 :1065-1072 拒绝）。 非 SERVER_SUCCESS 错误码走 _loginFailed（:1052-1056）；空 loginName 以 SERVER_ERR_NAME 失败（:1058-1064）。成功的请求 记入 pendingLoginMgr_（pendingLoginmgr.h；find/insert 在 loginapp.cpp:1086-1094），即源料行文所指的排队。",
    "sourceRefs": [
      "loginapp.cpp:1012-1018",
      "loginapp.cpp:1024-1029",
      "loginapp.cpp:1086-1094"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "onSelectAccountDBInterface",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "callback",
    "signature": "onSelectAccountDBInterface(accountName)",
    "qualifier": "",
    "summaryEn": "invoked from Dbmgr::selectAccountDBInterfaceName with format \"s\" (dbmgr.cpp:1240-1267): the returned string selects the databaseInterfaces entry; an empty/unknown result is rejected with an error and falls back to \"default\" (:1254-1258). The material's \"returns the interface name\" contract is accurate; it is also called for *every* account-scoped dbmgr operation, not only logins (call sites include accountNewPassword routing, dbmgr.cpp:1230-1235).",
    "summaryZh": "— 由 Dbmgr::selectAccountDBInterfaceName 以格式 \"s\" 调用 （dbmgr.cpp:1240-1267）：返回的字符串选择 databaseInterfaces 条目；空/未知结果报错并回退 \"default\" （:1254-1258）。源料\"返回接口名\"的契约准确；且该回调对**所有** 账号类 dbmgr 操作都会触发，不限于登录（调用点含 accountNewPassword 路由，dbmgr.cpp:1230-1235）。",
    "sourceRefs": [
      "dbmgr.cpp:1240-1267",
      "dbmgr.cpp:1230-1235"
    ],
    "page": "api-loginapp-dbmgr-logger"
  },
  {
    "member": "urlopen",
    "owner": "KBEngine",
    "domain": "server",
    "kind": "method",
    "signature": "urlopen(url, callback, postData, headers)",
    "qualifier": "",
    "summaryEn": "shared face; registration pyurl.cpp:23, implementation PyUrl::__py_urlopen (pyurl.cpp:69+, five-arg callback (httpcode, data, headers, success, url)). Same semantics on all PythonApp processes.",
    "summaryZh": "— 共享面；注册 pyurl.cpp:23，实现 PyUrl::__py_urlopen（pyurl.cpp:69+， 五参回调 (httpcode, data, headers, success, url)）。所有 PythonApp 进程语义一致。",
    "sourceRefs": [
      "pyurl.cpp:23",
      "pyurl.cpp:69"
    ],
    "page": "api-loginapp-dbmgr-logger"
  }
];
