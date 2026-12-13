/**
 * KBEngine entity script callback data
 *
 * Every entry is evidenced against the local KBEngine source:
 * each callback's sourceLocation points at the exact spot the engine invokes that script callback;
 * signature args come from the call site's Py_BuildValue / SCRIPT_OBJECT_CALL_ARGS format string.
 * Callbacks absent from the source are never included.
 */

export interface KBEngineHook {
  /** The callback name */
  name: string;
  /** The callback category */
  category: HookCategory;
  /** The short description (Chinese; the zh-cn hover face) */
  description: string;
  /** The short description (English; the en hover face) */
  descriptionEn: string;
  /** The detailed explanation (Chinese; the zh-cn hover face) */
  documentation: string;
  /** The detailed explanation (English; the en hover face) */
  documentationEn: string;
  /** The function signature */
  signature: string;
  /** When it is invoked (Chinese; the zh-cn hover face) */
  timing: string;
  /** When it is invoked (English; the en hover face) */
  timingEn: string;
  /** A usage example */
  example?: string;
  /** The engine source call site (file:line) */
  sourceLocation?: string;
}

// The hook hover/completion copy pairs: a bilingual field pair and the language
// that selects it. The interface above pins both sides required at the type
// level, so a hook can never render one language from a missing field.
export type HookCopyPair = { zh: string; en: string };
export type HookBilingualPick = 'description' | 'documentation' | 'timing';

/** zh-cn takes the Chinese field, en the English field (missing side falls back to the other, defensive only) */
export function pickHookCopy(
  language: string | undefined,
  pair: HookCopyPair
): string {
  if (language?.startsWith('zh')) {
    return pair.zh || pair.en;
  }
  return pair.en || pair.zh;
}

/** The paired fields of one hook copy face */
export function hookCopyPair(
  hook: KBEngineHook,
  field: HookBilingualPick
): HookCopyPair {
  const pair =
    field === 'description'
      ? { zh: hook.description, en: hook.descriptionEn }
      : field === 'documentation'
        ? { zh: hook.documentation, en: hook.documentationEn }
        : { zh: hook.timing, en: hook.timingEn };
  return pair;
}

export type HookCategory =
  | 'lifecycle'      // entity lifecycle
  | 'database'       // database and archival
  | 'movement'       // movement
  | 'space'          // space
  | 'teleport'       // teleport
  | 'trap'           // traps
  | 'cell'           // Cell
  | 'witness'        // view
  | 'control'        // control
  | 'client';        // client

export const KBENGINE_HOOKS: KBEngineHook[] = [
  // ==================== entity lifecycle ====================
  {
    name: 'onDestroy',
    category: 'lifecycle',
    description: '实体销毁时调用',
    descriptionEn: 'Called when the entity is destroyed',
    documentation: '实体被销毁前由引擎调用，用于清理定时器、保存数据等收尾工作。baseapp 与 cellapp 侧的实体销毁都会触发。',
    documentationEn: 'Invoked by the engine before the entity is destroyed, for cleanup such as cancelling timers and saving data. Fires on both baseapp and cellapp entity destruction.',
    signature: 'def onDestroy(self):',
    timing: '实体销毁前',
    timingEn: 'Before entity destruction',
    example: `def onDestroy(self):
    INFO_MSG(f"{self.__class__.__name__} destroyed")
    self.delTimer(self.timerID)`,
    sourceLocation: 'kbe/src/server/baseapp/entity.cpp:169; kbe/src/server/cellapp/entity.cpp:211'
  },
  {
    name: 'onTimer',
    category: 'lifecycle',
    description: '实体定时器触发时调用',
    descriptionEn: 'Called when an entity timer fires',
    documentation: 'addTimer 注册的定时器到期时调用。cellapp 与 baseapp 实体都支持；第二参数为注册时传入的用户整数。',
    documentationEn: 'Invoked when a timer registered via addTimer expires. Supported by both cellapp and baseapp entities; the second argument is the user integer passed at registration.',
    signature: 'def onTimer(self, timerID, userArg=None):',
    timing: '定时器到期时',
    timingEn: 'When a timer expires',
    example: `def onTimer(self, timerID, userArg=None):
    INFO_MSG(f"timer {timerID} fired with userArg={userArg}")
    self.delTimer(timerID)`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:4358; kbe/src/server/baseapp/entity.cpp:1662'
  },
  {
    name: 'onRestore',
    category: 'lifecycle',
    description: '实体从存档恢复时调用',
    descriptionEn: 'Called when the entity is restored from a DB record or snapshot',
    documentation: 'app 进程重启后实体从数据库或内存快照恢复完成时调用，可用于重新初始化运行期状态。',
    documentationEn: 'Invoked after an app process restart once the entity has been restored from the database or an in-memory snapshot; use it to rebuild runtime state.',
    signature: 'def onRestore(self):',
    timing: '实体恢复后',
    timingEn: 'After entity restore',
    example: `def onRestore(self):
    INFO_MSG("Entity restored")
    self.rebuildRuntimeState()`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:3871; kbe/src/server/baseapp/entity.cpp:1083'
  },

  // ==================== database and archival ====================
  {
    name: 'onWriteToDB',
    category: 'database',
    description: '实体写入数据库时调用',
    descriptionEn: 'Called when the entity is written to the database',
    documentation: '实体数据落库时调用。baseapp 侧调用时附带一个 EntityDBContext 参数；cellapp 侧无参数。',
    documentationEn: 'Invoked when entity data is persisted. The baseapp side passes one EntityDBContext argument; the cellapp side takes no arguments.',
    signature: 'def onWriteToDB(self, dbContext=None):',
    timing: '写入数据库前',
    timingEn: 'Before writing to the database',
    example: `def onWriteToDB(self, dbContext=None):
    INFO_MSG("Writing to database")
    self.lastSavedAt = time.time()`,
    sourceLocation: 'kbe/src/server/baseapp/entity.cpp:1405; kbe/src/server/cellapp/entity.cpp:1262'
  },
  {
    name: 'onPreArchive',
    category: 'database',
    description: '实体归档前调用',
    descriptionEn: 'Called before entity archiving',
    documentation: 'baseapp 按归档间隔把脏属性写入归档缓冲前调用，可用于整理需要持久化的数据。',
    documentationEn: 'Invoked on baseapp right before dirty properties are flushed into the archiving buffer at each archive interval; use it to prepare data that must persist.',
    signature: 'def onPreArchive(self):',
    timing: '每次归档前',
    timingEn: 'Before every archive',
    example: `def onPreArchive(self):
    if self.dirty:
        self.checksum = self.computeChecksum()`,
    sourceLocation: 'kbe/src/server/baseapp/entity.cpp:1298'
  },

  // ==================== movement ====================
  {
    name: 'onMove',
    category: 'movement',
    description: '寻路移动过程中每步调用',
    descriptionEn: 'Called on every step while pathfinding movement is in progress',
    documentation: '实体通过 addProximity/addNavigator 相关的移动控制器沿路径移动时，每到一点触发一次。第二参数为注册控制器时传入的用户整数。',
    documentationEn: 'Invoked each time the entity advances to a point while moving along a path via controllers registered with addProximity/addNavigator. The second argument is the user integer passed at controller registration.',
    signature: 'def onMove(self, controllerID, userArg=None):',
    timing: '移动控制器每次推进时',
    timingEn: 'On every movement controller step',
    example: `def onMove(self, controllerID, userArg=None):
    DEBUG_MSG(f"moving, controller={controllerID}")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:2946'
  },
  {
    name: 'onMoveOver',
    category: 'movement',
    description: '一段路径移动完成时调用',
    descriptionEn: 'Called when a path segment finishes',
    documentation: '移动控制器走完注册的整条路径后调用。',
    documentationEn: 'Invoked after the movement controller has walked the entire path it was registered for.',
    signature: 'def onMoveOver(self, controllerID, userArg=None):',
    timing: '路径走完时',
    timingEn: 'When the path is complete',
    example: `def onMoveOver(self, controllerID, userArg=None):
    INFO_MSG("arrived at destination")
    self.cancelController(controllerID)`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:2964'
  },
  {
    name: 'onMoveFailure',
    category: 'movement',
    description: '移动失败时调用',
    descriptionEn: 'Called when movement fails',
    documentation: '移动控制器推进失败（如目标不可达）时调用。',
    documentationEn: 'Invoked when the movement controller fails to advance (e.g. the target is unreachable).',
    signature: 'def onMoveFailure(self, controllerID, userArg=None):',
    timing: '移动失败时',
    timingEn: 'When movement fails',
    example: `def onMoveFailure(self, controllerID, userArg=None):
    WARNING_MSG("move failed")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:2982'
  },
  {
    name: 'onTurn',
    category: 'movement',
    description: '转向控制器完成转向时调用',
    descriptionEn: 'Called when the turn controller finishes rotating',
    documentation: '实体使用转向控制器旋转到目标朝向后调用。',
    documentationEn: 'Invoked after the entity has rotated to the target facing using the turn controller.',
    signature: 'def onTurn(self, controllerID, userArg=None):',
    timing: '转向完成时',
    timingEn: 'When the turn completes',
    example: `def onTurn(self, controllerID, userArg=None):
    DEBUG_MSG(f"facing new direction, controller={controllerID}")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:3098'
  },

  // ==================== space ====================
  {
    name: 'onEnterSpace',
    category: 'space',
    description: '实体进入空间时调用',
    descriptionEn: 'Called when the entity enters a space',
    documentation: '实体在 cellapp 上完成空间初始化后调用。源码调用时不带参数。',
    documentationEn: 'Invoked on cellapp after the entity finishes space initialization. The engine calls it without arguments.',
    signature: 'def onEnterSpace(self):',
    timing: '进入空间后',
    timingEn: 'After entering the space',
    example: `def onEnterSpace(self):
    INFO_MSG("Entered space")
    self.currentSpaceID = self.spaceID`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:3823'
  },
  {
    name: 'onLeaveSpace',
    category: 'space',
    description: '实体离开空间时调用',
    descriptionEn: 'Called when the entity leaves a space',
    documentation: '实体即将从当前空间移除时调用。源码调用时不带参数。',
    documentationEn: 'Invoked just before the entity is removed from its current space. The engine calls it without arguments.',
    signature: 'def onLeaveSpace(self):',
    timing: '离开空间前',
    timingEn: 'Before leaving the space',
    example: `def onLeaveSpace(self):
    INFO_MSG("Left space")
    self.currentSpaceID = None`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:3831'
  },
  {
    name: 'onSpaceGone',
    category: 'space',
    description: '所在空间消失时调用',
    descriptionEn: 'Called when the space the entity is in disappears',
    documentation: '实体所在空间被回收（如 cellapp 下线）时调用，之后实体通常会被销毁或迁移。',
    documentationEn: 'Invoked when the entity\'s space is reclaimed (e.g. the cellapp goes down); the entity is usually destroyed or migrated afterwards.',
    signature: 'def onSpaceGone(self):',
    timing: '空间消失时',
    timingEn: 'When the space is gone',
    example: `def onSpaceGone(self):
    WARNING_MSG("space has gone")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:387'
  },

  // ==================== teleport ====================
  {
    name: 'onTeleport',
    category: 'teleport',
    description: '实体开始传送时调用',
    descriptionEn: 'Called when the entity starts teleporting',
    documentation: 'teleportSpaceID/teleport 等传送流程启动后、实体从当前 cell 移除前调用。源码调用时不带参数。',
    documentationEn: 'Invoked after the teleportSpaceID/teleport flow starts and before the entity is removed from its current cell. The engine calls it without arguments.',
    signature: 'def onTeleport(self):',
    timing: '传送开始时',
    timingEn: 'When the teleport starts',
    example: `def onTeleport(self):
    INFO_MSG(f"teleporting to space {self.teleportSpaceID}")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:3786'
  },
  {
    name: 'onTeleportSuccess',
    category: 'teleport',
    description: '传送完成时调用',
    descriptionEn: 'Called when the teleport completes',
    documentation: 'cellapp 侧完成传送后回调并附带目标点附近的实体（可能为 None）；baseapp 侧流程结束时无参调用。',
    documentationEn: 'On the cellapp side, invoked after the teleport finishes with the entities near the destination point (may be None); on the baseapp side, invoked without arguments when the flow ends.',
    signature: 'def onTeleportSuccess(self, nearbyEntity=None):',
    timing: '传送成功后',
    timingEn: 'After a successful teleport',
    example: `def onTeleportSuccess(self, nearbyEntity=None):
    INFO_MSG("teleport success")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:3814; kbe/src/server/baseapp/entity.cpp:1567'
  },
  {
    name: 'onTeleportFailure',
    category: 'teleport',
    description: '传送失败时调用',
    descriptionEn: 'Called when the teleport fails',
    documentation: '传送目标空间或目标点无法到达时调用。baseapp 与 cellapp 侧均无参数。',
    documentationEn: 'Invoked when the destination space or point cannot be reached. Neither the baseapp nor the cellapp side passes arguments.',
    signature: 'def onTeleportFailure(self):',
    timing: '传送失败时',
    timingEn: 'When the teleport fails',
    example: `def onTeleportFailure(self):
    ERROR_MSG("teleport failed")`,
    sourceLocation: 'kbe/src/server/baseapp/entity.cpp:1558; kbe/src/server/cellapp/entity.cpp:3797'
  },

  // ==================== traps ====================
  {
    name: 'onEnterTrap',
    category: 'trap',
    description: '其他实体进入本实体陷阱范围时调用',
    descriptionEn: 'Called when another entity enters this entity\'s trap range',
    documentation: 'addTrapRange 注册的陷阱区域有实体进入时调用。参数依次为进入的实体、xz 平面半径、y 轴半径、控制器 ID 与用户整数。',
    documentationEn: 'Invoked when an entity enters a trap area registered via addTrapRange. Arguments are the entering entity, the xz-plane radius, the y-axis radius, the controller ID and the user integer.',
    signature: 'def onEnterTrap(self, entity, range_xz, range_y, controllerID, userArg=None):',
    timing: '实体进入陷阱时',
    timingEn: 'When an entity enters the trap',
    example: `def onEnterTrap(self, entity, range_xz, range_y, controllerID, userArg=None):
    INFO_MSG(f"{entity.className} entered trap")
    self.engage(entity)`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:1759'
  },
  {
    name: 'onLeaveTrap',
    category: 'trap',
    description: '其他实体离开本实体陷阱范围时调用',
    descriptionEn: 'Called when another entity leaves this entity\'s trap range',
    documentation: 'addTrapRange 注册的陷阱区域有实体离开时调用，参数与 onEnterTrap 相同。',
    documentationEn: 'Invoked when an entity leaves a trap area registered via addTrapRange; arguments are the same as onEnterTrap.',
    signature: 'def onLeaveTrap(self, entity, range_xz, range_y, controllerID, userArg=None):',
    timing: '实体离开陷阱时',
    timingEn: 'When an entity leaves the trap',
    example: `def onLeaveTrap(self, entity, range_xz, range_y, controllerID, userArg=None):
    DEBUG_MSG(f"{entity.className} left trap")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:1768'
  },
  {
    name: 'onLeaveTrapID',
    category: 'trap',
    description: '实体通过 ID 离开陷阱范围时调用',
    descriptionEn: 'Called when an entity leaves the trap range by ID',
    documentation: '与 onLeaveTrap 类似，但第一个参数是离开实体的 ID 而非实体对象。',
    documentationEn: 'Like onLeaveTrap, but the first argument is the ID of the leaving entity instead of the entity object.',
    signature: 'def onLeaveTrapID(self, entityID, range_xz, range_y, controllerID, userArg=None):',
    timing: '实体离开陷阱时（实体已不可用时）',
    timingEn: 'When an entity leaves the trap (entity no longer available)',
    example: `def onLeaveTrapID(self, entityID, range_xz, range_y, controllerID, userArg=None):
    DEBUG_MSG(f"entity {entityID} left trap")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:1777'
  },

  // ==================== Cell ====================
  {
    name: 'onGetCell',
    category: 'cell',
    description: 'baseapp 侧实体拿到 cell 实体时调用',
    descriptionEn: 'Called on the baseapp side when the entity obtains its cell entity',
    documentation: 'createCell 流程完成、baseapp 侧实体收到 cell 创建结果后调用。源码调用时不带参数。',
    documentationEn: 'Invoked once the createCell flow finishes and the baseapp-side entity receives the cell creation result. The engine calls it without arguments.',
    signature: 'def onGetCell(self):',
    timing: 'cell 实体创建完成后',
    timingEn: 'After the cell entity is created',
    example: `def onGetCell(self):
    INFO_MSG("cell entity created")
    self.cell.ready()`,
    sourceLocation: 'kbe/src/server/baseapp/entity.cpp:1032'
  },
  {
    name: 'onCreateCellFailure',
    category: 'cell',
    description: 'cell 实体创建失败时调用',
    descriptionEn: 'Called when cell entity creation fails',
    documentation: 'createCell / createCellAnywhere 等流程失败时调用。源码调用时不带参数。',
    documentationEn: 'Invoked when createCell / createCellAnywhere and similar flows fail. The engine calls it without arguments.',
    signature: 'def onCreateCellFailure(self):',
    timing: 'cell 创建失败时',
    timingEn: 'When cell creation fails',
    example: `def onCreateCellFailure(self):
    ERROR_MSG("create cell failed")
    self.giveClientToFallback()`,
    sourceLocation: 'kbe/src/server/baseapp/entity.cpp:884'
  },
  {
    name: 'onEnteredCell',
    category: 'cell',
    description: '实体进入新 cell 后调用',
    descriptionEn: 'Called after the entity enters a new cell',
    documentation: '实体（含迁移）完成进入新 cell 后调用。源码调用时不带参数。',
    documentationEn: 'Invoked after the entity (including migration) finishes entering a new cell. The engine calls it without arguments.',
    signature: 'def onEnteredCell(self):',
    timing: '进入 cell 后',
    timingEn: 'After entering the cell',
    example: `def onEnteredCell(self):
    DEBUG_MSG("entered new cell")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:3839'
  },
  {
    name: 'onEnteringCell',
    category: 'cell',
    description: '实体即将进入新 cell 时调用',
    descriptionEn: 'Called just before the entity enters a new cell',
    documentation: '实体进入新 cell 之前调用，可在此做迁移前的最后准备。源码调用时不带参数。',
    documentationEn: 'Invoked before the entity enters a new cell; use it for last-minute preparation before migration. The engine calls it without arguments.',
    signature: 'def onEnteringCell(self):',
    timing: '进入 cell 前',
    timingEn: 'Before entering the cell',
    example: `def onEnteringCell(self):
    DEBUG_MSG("about to enter new cell")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:3847'
  },
  {
    name: 'onLeavingCell',
    category: 'cell',
    description: '实体即将离开当前 cell 时调用',
    descriptionEn: 'Called just before the entity leaves its current cell',
    documentation: '实体离开当前 cell 之前调用。源码调用时不带参数。',
    documentationEn: 'Invoked before the entity leaves its current cell. The engine calls it without arguments.',
    signature: 'def onLeavingCell(self):',
    timing: '离开 cell 前',
    timingEn: 'Before leaving the cell',
    example: `def onLeavingCell(self):
    DEBUG_MSG("about to leave cell")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:3855'
  },
  {
    name: 'onLeftCell',
    category: 'cell',
    description: '实体离开当前 cell 后调用',
    descriptionEn: 'Called after the entity leaves its current cell',
    documentation: '实体完成离开当前 cell 后调用。源码调用时不带参数。',
    documentationEn: 'Invoked after the entity finishes leaving its current cell. The engine calls it without arguments.',
    signature: 'def onLeftCell(self):',
    timing: '离开 cell 后',
    timingEn: 'After leaving the cell',
    example: `def onLeftCell(self):
    DEBUG_MSG("left cell")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:3863'
  },

  // ==================== view ====================
  {
    name: 'onGetWitness',
    category: 'witness',
    description: '实体首次被观察者看到时调用',
    descriptionEn: 'Called when the entity is first seen by an observer',
    documentation: '本实体开始被至少一个拥有视野的实体观察时调用（ witness 计数从 0 变为 1）。源码调用时不带参数。',
    documentationEn: 'Invoked when the entity starts being observed by at least one witness-holding entity (the witness count goes from 0 to 1). The engine calls it without arguments.',
    signature: 'def onGetWitness(self):',
    timing: '获得第一个观察者时',
    timingEn: 'When the first observer appears',
    example: `def onGetWitness(self):
    DEBUG_MSG("entity is now witnessed")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:2180'
  },
  {
    name: 'onLoseWitness',
    category: 'witness',
    description: '实体不再被任何观察者看到时调用',
    descriptionEn: 'Called when the entity is no longer seen by any observer',
    documentation: '所有观察者都离开视野后调用（witness 计数归零）。源码调用时不带参数。',
    documentationEn: 'Invoked after all observers have left the view range (the witness count drops to zero). The engine calls it without arguments.',
    signature: 'def onLoseWitness(self):',
    timing: '失去全部观察者时',
    timingEn: 'When all observers are gone',
    example: `def onLoseWitness(self):
    DEBUG_MSG("entity has no witnesses")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:2218'
  },
  {
    name: 'onWitnessed',
    category: 'witness',
    description: '实体观察状态变化时调用',
    descriptionEn: 'Called when the entity\'s observation state changes',
    documentation: '实体被观察状态发生变化时调用，参数为当前是否被观察的布尔值。',
    documentationEn: 'Invoked when the entity\'s observed state changes; the argument is a boolean for whether it is currently observed.',
    signature: 'def onWitnessed(self, isWitnessed):',
    timing: '观察状态变化时',
    timingEn: 'When the observation state changes',
    example: `def onWitnessed(self, isWitnessed):
    if isWitnessed:
        self.playAppearAnimation()`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:1486; kbe/src/server/cellapp/entity.cpp:1531'
  },
  {
    name: 'onEnteredView',
    category: 'witness',
    description: '其他实体进入本实体视野时调用',
    descriptionEn: 'Called when another entity enters this entity\'s view',
    documentation: '另一个实体进入本实体（或本实体挂接的观察机制）的视野范围时调用，参数为进入的实体对象。',
    documentationEn: 'Invoked when another entity enters the view range of this entity (or the observation mechanism attached to it); the argument is the entering entity object.',
    signature: 'def onEnteredView(self, entity):',
    timing: '实体进入视野时',
    timingEn: 'When an entity enters the view',
    example: `def onEnteredView(self, entity):
    INFO_MSG(f"{entity.className} entered view")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:1786'
  },
  {
    name: 'onUpdateBegin',
    category: 'witness',
    description: '视野同步开始时调用',
    descriptionEn: 'Called when view synchronization starts',
    documentation: 'cellapp 的 witness 机制向客户端推送本轮视野属性更新前调用。源码调用时不带参数。',
    documentationEn: 'Invoked on cellapp before the witness mechanism pushes this round of view property updates to the client. The engine calls it without arguments.',
    signature: 'def onUpdateBegin(self):',
    timing: '每轮视野同步开始前',
    timingEn: 'Before each view sync round',
    example: `def onUpdateBegin(self):
    self.bufferClientUpdates = True`,
    sourceLocation: 'kbe/src/server/cellapp/witness.cpp:753'
  },
  {
    name: 'onUpdateEnd',
    category: 'witness',
    description: '视野同步结束时调用',
    descriptionEn: 'Called when view synchronization ends',
    documentation: 'cellapp 的 witness 机制完成本轮视野属性更新推送后调用。源码调用时不带参数。',
    documentationEn: 'Invoked on cellapp after the witness mechanism finishes pushing this round of view property updates. The engine calls it without arguments.',
    signature: 'def onUpdateEnd(self):',
    timing: '每轮视野同步结束后',
    timingEn: 'After each view sync round',
    example: `def onUpdateEnd(self):
    self.flushPendingClientLogic()`,
    sourceLocation: 'kbe/src/server/cellapp/witness.cpp:899'
  },

  // ==================== control ====================
  {
    name: 'onLoseControlledBy',
    category: 'control',
    description: '实体失去被控制权时调用',
    descriptionEn: 'Called when the entity loses its controlled-by binding',
    documentation: '本实体被其他实体控制、之后控制关系解除时调用，参数为原控制者的实体 ID。',
    documentationEn: 'Invoked after this entity was controlled by another entity and the control relationship is released; the argument is the controlling entity\'s ID.',
    signature: 'def onLoseControlledBy(self, controllerID):',
    timing: '失去被控制权时',
    timingEn: 'When control is lost',
    example: `def onLoseControlledBy(self, controllerID):
    WARNING_MSG(f"no longer controlled by {controllerID}")`,
    sourceLocation: 'kbe/src/server/cellapp/entity.cpp:1513'
  },

  // ==================== client ====================
  {
    name: 'onClientEnabled',
    category: 'client',
    description: '客户端就绪可以通信时调用',
    descriptionEn: 'Called when the client is ready to communicate',
    documentation: 'Proxy 实体绑定的客户端完成握手、可以开始收发消息后调用。源码调用时不带参数。',
    documentationEn: 'Invoked after the client bound to the Proxy entity completes the handshake and can start sending/receiving messages. The engine calls it without arguments.',
    signature: 'def onClientEnabled(self):',
    timing: '客户端就绪后',
    timingEn: 'After the client is ready',
    example: `def onClientEnabled(self):
    INFO_MSG("client enabled")
    self.client.onInitDone()`,
    sourceLocation: 'kbe/src/server/baseapp/proxy.cpp:178'
  },
  {
    name: 'onLogOnAttempt',
    category: 'client',
    description: '客户端重复登录尝试时调用',
    descriptionEn: 'Called on a duplicate client login attempt',
    documentation: '已有实体在用时又有客户端尝试以同一账号登录时调用，返回 False 拒绝新连接、返回 True 允许顶替。',
    documentationEn: 'Invoked when another client tries to log in with the same account while an entity is already in use; return False to reject the new connection, True to allow the takeover.',
    signature: 'def onLogOnAttempt(self, clientIP, clientPort, clientID):',
    timing: '登录尝试被转发到已存在实体时',
    timingEn: 'When a login attempt reaches an existing entity',
    example: `def onLogOnAttempt(self, clientIP, clientPort, clientID):
    INFO_MSG(f"relogon attempt from {clientIP}:{clientPort}")
    return True`,
    sourceLocation: 'kbe/src/server/baseapp/proxy.cpp:189; kbe/src/server/baseapp/proxy.cpp:205'
  },
  {
    name: 'onClientDeath',
    category: 'client',
    description: '客户端断开连接时调用',
    descriptionEn: 'Called when the client disconnects',
    documentation: 'Proxy/baseapp 实体的客户端网络断开时调用。引擎默认随后销毁实体；如需保留可在其中返回处理。',
    documentationEn: 'Invoked when the network connection of the Proxy/baseapp entity\'s client drops. The engine destroys the entity afterwards by default; return a value to keep it if needed.',
    signature: 'def onClientDeath(self):',
    timing: '客户端断开时',
    timingEn: 'When the client disconnects',
    example: `def onClientDeath(self):
    WARNING_MSG("client disconnected")
    self.writeToDB()`,
    sourceLocation: 'kbe/src/server/baseapp/entity.cpp:1048; kbe/src/server/baseapp/proxy.cpp:237'
  },
  {
    name: 'onClientGetCell',
    category: 'client',
    description: '客户端切换到 cell 实体前调用',
    descriptionEn: 'Called before the client is handed over to the cell entity',
    documentation: 'giveClientTo 等流程把客户端控制权交给 cell 实体前，在 baseapp 侧调用。源码调用时不带参数。',
    documentationEn: 'Invoked on the baseapp side before giveClientTo and similar flows hand client control to the cell entity. The engine calls it without arguments.',
    signature: 'def onClientGetCell(self):',
    timing: '客户端即将被交给 cell 实体时',
    timingEn: 'Just before the client is handed to the cell entity',
    example: `def onClientGetCell(self):
    DEBUG_MSG("client will be handed to cell")`,
    sourceLocation: 'kbe/src/server/baseapp/proxy.cpp:248'
  },
  {
    name: 'onStreamComplete',
    category: 'client',
    description: '二进制数据流下载完成时调用',
    descriptionEn: 'Called when a binary data stream download completes',
    documentation: '通过 streamToClient 发起的资源流传输结束（无论成功与否）时调用，参数为流 ID 与是否成功。',
    documentationEn: 'Invoked when a resource stream transfer started with streamToClient ends (regardless of success); arguments are the stream ID and whether it succeeded.',
    signature: 'def onStreamComplete(self, streamID, success):',
    timing: '数据流传输结束时',
    timingEn: 'When the data stream transfer ends',
    example: `def onStreamComplete(self, streamID, success):
    if success:
        INFO_MSG(f"stream {streamID} finished")`,
    sourceLocation: 'kbe/src/server/baseapp/proxy.cpp:832'
  }
];

/** The hook category labels (English source strings; Chinese goes out via vscode.l10n, see languageProviders' presentation face) */
export const HOOK_CATEGORY_NAMES: Record<HookCategory, string> = {
  lifecycle: 'Entity Lifecycle',
  database: 'Database & Archiving',
  movement: 'Movement',
  space: 'Space',
  teleport: 'Teleport',
  trap: 'Trap',
  cell: 'Cell',
  witness: 'Witness',
  control: 'Control',
  client: 'Client'
};

// get hooks by category
export function getHooksByCategory(category: HookCategory): KBEngineHook[] {
  return KBENGINE_HOOKS.filter(hook => hook.category === category);
}

// find a hook by name
export function getHookByName(name: string): KBEngineHook | undefined {
  return KBENGINE_HOOKS.find(hook => hook.name === name);
}
