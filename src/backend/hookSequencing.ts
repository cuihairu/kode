/**
 * The KBEngine hook sequencing data core (HOOK-TIMING-001)
 *
 * Every entity callback (all 36 in src/hooks.ts, plus onLoseCell which the
 * corpus names but hooks.ts never listed) is annotated with a lifecycle
 * phase and predecessor/successor sequencing edges; non-hook timing anchors
 * (def property injection, cellData landing/deletion, a teleport's new space
 * landing, etc.) get their own table.
 *
 * Anchor discipline: engine file:line anchors come only from existing
 * corpus — the per-entry sourceLocation in src/hooks.ts plus the line numbers
 * already pinned in docs/knowledge/entity-lifecycle-reference.md "Cell state
 * table" / api-baseapp.md section 2 "Entity creation family" / the
 * api-core-concepts.md section 3 lifecycle overview; no new anchors are
 * invented. Edges record only precedences the corpus supports; anything not
 * derivable stays empty (an honest boundary).
 */

import { KBENGINE_HOOKS } from '../hooks';

/** Lifecycle phases (cross-cutting callbacks get their own entry; never force-filed under a phase). */
export type HookPhase =
  | 'creation'      // creation and def property/cellData injection
  | 'cell-attach'   // the cell attach chain (create/fail/lose/enter-leave)
  | 'space'         // space enter/leave and destruction
  | 'witness-view'  // view range and observation
  | 'movement'      // movement and turning
  | 'teleport'      // teleporting
  | 'trap'          // traps
  | 'persistence'   // restore/archive/DB write
  | 'client-link'   // the client connection family (Proxy)
  | 'destruction'   // destruction
  | 'cross-cutting'; // cross-cutting (timers etc., triggerable at any phase)

/** The hook's host side. */
export type HookSide = 'base' | 'cell' | 'both' | 'proxy';

/**
 * Lifecycle phase display labels (en hover face). The zh-cn face keeps the raw
 * phase key (hookSequencing.test pins `cell-attach` / `movement` verbatim in
 * the section), so only the English side needs a display form.
 */
export const HOOK_PHASE_LABELS_EN: Record<HookPhase, string> = {
  'creation': 'creation',
  'cell-attach': 'cell attach',
  'space': 'space',
  'witness-view': 'witness / view',
  'movement': 'movement',
  'teleport': 'teleport',
  'trap': 'trap',
  'persistence': 'persistence',
  'client-link': 'client link',
  'destruction': 'destruction',
  'cross-cutting': 'cross-cutting'
};

/** One hook's sequencing annotation. */
export interface HookSequencing {
  phase: HookPhase;
  side: HookSide;
  /** Predecessors: a hook name or a TIMING_ANCHORS key (hyphenated `-` keys are anchors). */
  before: string[];
  /** Successors: same. Branch semantics (success/failure) lists only the branch endpoints as edges, no probabilities. */
  after: string[];
  /** The trigger source (an engine-action description; Chinese, the zh-cn hover face). */
  trigger: string;
  /** The trigger source (English, the en hover face). */
  triggerEn: string;
  /** The corpus anchor: hooks.ts's sourceLocation text or a knowledge doc's pinned line number. */
  anchors: string[];
}

/** Non-hook timing anchors (def property injection etc.); nodes shared by hover and the timing graph. */
export interface TimingAnchor {
  label: string;
  labelEn: string;
  anchors: string[];
}

/**
 * The non-hook anchor table.
 * Anchor sources: api-baseapp.md section 2 (the params dict key routing / the
 * .def defaults), entity-lifecycle-reference.md (the Cell state table's
 * baseapp/entity.cpp line numbers, cellData deletion/never-resurrect
 * semantics, Timers holding no strong reference), api-core-concepts.md
 * section 3 (cellData keeps the would-be cell attributes, onGetCell fires on
 * the base when it lands).
 */
export const TIMING_ANCHORS: Record<string, TimingAnchor> = {
  'def-属性注入': {
    label: 'def 属性注入',
    labelEn: 'def property injection',
    anchors: [
      'docs/knowledge/api-baseapp.md §2 Entity creation family(params dict 键初始化 base 属性;未指定键保持 .def 默认)',
      'docs/knowledge/api-core-concepts.md §3(创建分层:not atomic)',
    ],
  },
  'cellData-就位': {
    label: 'cellData 就位(cell 属性暂存)',
    labelEn: 'cellData in place (cell property staging)',
    anchors: [
      'docs/knowledge/api-baseapp.md §2(cell 属性键路由进 cellData,cell 创建时才生效)',
      'docs/knowledge/api-core-concepts.md §3(baseapp/Entity.md:359-369 转述:cellData keeps the would-be cell attributes)',
    ],
  },
  'cellData-删除': {
    label: 'cellData 属性删除(cell 就位即刻)',
    labelEn: 'cellData property deleted (right after the cell lands)',
    anchors: [
      'kbe/src/server/baseapp/entity.cpp:1024(destroyCellData;docs/knowledge/entity-lifecycle-reference.md Cell state table)',
    ],
  },
  'cellData-永不复活': {
    label: 'cellData 在 onLoseCell 后不复活',
    labelEn: 'cellData never comes back after onLoseCell',
    anchors: [
      'docs/knowledge/entity-lifecycle-reference.md Cell state table(nothing reinstates cellData;Python attribute stays deleted)',
    ],
  },
  'teleport-新space就位': {
    label: '传送目标 space/位置就位',
    labelEn: 'teleport target space/position in place',
    anchors: [
      'kbe/src/server/cellapp/entity.cpp:3814(onTeleportSuccess 附带目标点附近实体;src/hooks.ts 该条 sourceLocation)',
    ],
  },
  '定时器-无强引用': {
    label: 'addTimer 不持实体强引用',
    labelEn: 'addTimer holds no strong entity reference',
    anchors: [
      'docs/knowledge/entity-lifecycle-reference.md Timers(no strong reference, cancelled on destroy)',
    ],
  },
  'restore-cell到达': {
    label: 'restore 流程 cell 先到',
    labelEn: 'restore flow: the cell arrives first',
    anchors: [
      'kbe/src/server/baseapp/restore_entity_handler.cpp:173,266(onRestore 在 cell 到达后触发;docs/knowledge/entity-lifecycle-reference.md Cell state table)',
    ],
  },
};

/**
 * The hook sequencing table. Keyed by hook name; covers all 36 KBENGINE_HOOKS
 * plus the recorded onLoseCell (a corpus anchor from
 * entity-lifecycle-reference.md's Cell state table; a known gap in hooks.ts's
 * listing, patched in a separate batch).
 */
export const HOOK_SEQUENCING: Record<string, HookSequencing> = {
  // ==================== creation / cell-attach ====================
  onGetCell: {
    phase: 'cell-attach',
    side: 'base',
    before: ['def-属性注入', 'cellData-就位'],
    after: ['cellData-删除', 'onLoseCell', 'onClientGetCell'],
    trigger: 'createCellEntity / createCellEntityInNewSpace / restoreCell 的异步请求完成,cell 实体落地',
    triggerEn: 'async createCellEntity / createCellEntityInNewSpace / restoreCell request finished, the cell entity landed',
    anchors: [
      'kbe/src/server/baseapp/entity.cpp:1032(src/hooks.ts)',
      'kbe/src/server/baseapp/entity.cpp:1028,1030-1032(docs/knowledge/entity-lifecycle-reference.md Cell state table)',
    ],
  },
  onCreateCellFailure: {
    phase: 'cell-attach',
    side: 'base',
    before: ['def-属性注入'],
    after: [],
    trigger: 'createCellEntity 请求失败(分支端,与 onGetCell 二选一)',
    triggerEn: 'createCellEntity request failed (branch end, mutually exclusive with onGetCell)',
    anchors: ['kbe/src/server/baseapp/entity.cpp:884(src/hooks.ts)'],
  },
  onLoseCell: {
    phase: 'cell-attach',
    side: 'base',
    before: ['onGetCell'],
    after: ['cellData-永不复活'],
    trigger: 'cell 实体释放(S_RELEASE);base 侧仍存活',
    triggerEn: 'cell entity released (S_RELEASE); the base side is still alive',
    anchors: [
      'kbe/src/server/baseapp/entity.cpp:1059,1065(docs/knowledge/entity-lifecycle-reference.md Cell state table;补录条目,hooks.ts 未收录)',
    ],
  },
  onEnteringCell: {
    phase: 'cell-attach',
    side: 'cell',
    before: [],
    after: ['onEnteredCell'],
    trigger: 'cell 实体进入新 cell 之前(创建或跨 cellapp 迁移)',
    triggerEn: 'just before the cell entity enters a new cell (creation or cross-cellapp migration)',
    anchors: ['kbe/src/server/cellapp/entity.cpp:3847(src/hooks.ts)'],
  },
  onEnteredCell: {
    phase: 'cell-attach',
    side: 'cell',
    before: ['onEnteringCell'],
    after: [],
    trigger: 'cell 实体(含迁移)完成进入新 cell 之后',
    triggerEn: 'after the cell entity (including migration) finished entering a new cell',
    anchors: ['kbe/src/server/cellapp/entity.cpp:3839(src/hooks.ts)'],
  },
  onLeavingCell: {
    phase: 'cell-attach',
    side: 'cell',
    before: [],
    after: ['onLeftCell'],
    trigger: 'cell 实体离开当前 cell 之前(迁移/销毁)',
    triggerEn: 'just before the cell entity leaves its current cell (migration/destruction)',
    anchors: ['kbe/src/server/cellapp/entity.cpp:3855(src/hooks.ts)'],
  },
  onLeftCell: {
    phase: 'cell-attach',
    side: 'cell',
    before: ['onLeavingCell'],
    after: [],
    trigger: 'cell 实体完成离开当前 cell 之后',
    triggerEn: 'after the cell entity finished leaving its current cell',
    anchors: ['kbe/src/server/cellapp/entity.cpp:3863(src/hooks.ts)'],
  },

  // ==================== space ====================
  onEnterSpace: {
    phase: 'space',
    side: 'cell',
    before: [],
    after: [],
    trigger: 'cell 实体进入 space 之后',
    triggerEn: 'after the cell entity enters the space',
    anchors: ['kbe/src/server/cellapp/entity.cpp:3823(src/hooks.ts)'],
  },
  onLeaveSpace: {
    phase: 'space',
    side: 'cell',
    before: [],
    after: [],
    trigger: 'cell 实体离开 space 之前',
    triggerEn: 'just before the cell entity leaves the space',
    anchors: ['kbe/src/server/cellapp/entity.cpp:3831(src/hooks.ts)'],
  },
  onSpaceGone: {
    phase: 'space',
    side: 'cell',
    before: [],
    after: [],
    trigger: '所在 space 被销毁(与 onLeaveSpace 不同源:不是实体离开,是空间消失)',
    triggerEn: 'the space itself is destroyed (a different source than onLeaveSpace: not the entity leaving, the space vanishing)',
    anchors: ['kbe/src/server/cellapp/entity.cpp:387(src/hooks.ts)'],
  },

  // ==================== witness-view ====================
  onGetWitness: {
    phase: 'witness-view',
    side: 'cell',
    before: [],
    after: ['onUpdateBegin', 'onEnteredView'],
    trigger: '实体获得第一个观察者(witness 建立)',
    triggerEn: 'the entity gained its first observer (witness established)',
    anchors: ['kbe/src/server/cellapp/entity.cpp:2180(src/hooks.ts)'],
  },
  onLoseWitness: {
    phase: 'witness-view',
    side: 'cell',
    before: ['onUpdateEnd'],
    after: [],
    trigger: '实体失去全部观察者',
    triggerEn: 'the entity lost all observers',
    anchors: ['kbe/src/server/cellapp/entity.cpp:2218(src/hooks.ts)'],
  },
  onWitnessed: {
    phase: 'witness-view',
    side: 'cell',
    before: [],
    after: [],
    trigger: '实体被观察状态变化(isWitnessed 翻转,参数为布尔)',
    triggerEn: 'the entity\'s observed state changed (isWitnessed flipped; the argument is a boolean)',
    anchors: [
      'kbe/src/server/cellapp/entity.cpp:1486; kbe/src/server/cellapp/entity.cpp:1531(src/hooks.ts)',
    ],
  },
  onEnteredView: {
    phase: 'witness-view',
    side: 'cell',
    before: ['onGetWitness'],
    after: [],
    trigger: '实体进入某 witness 的视野(进入即被同步给客户端)',
    triggerEn: 'the entity entered some witness view (synchronized to the client upon entry)',
    anchors: ['kbe/src/server/cellapp/entity.cpp:1786(src/hooks.ts)'],
  },
  onUpdateBegin: {
    phase: 'witness-view',
    side: 'cell',
    before: ['onGetWitness'],
    after: ['onUpdateEnd'],
    trigger: '每轮视野同步开始(witness 持有期间循环触发)',
    triggerEn: 'each view sync round begins (fires in a loop while the witness is held)',
    anchors: ['kbe/src/server/cellapp/witness.cpp:753(src/hooks.ts)'],
  },
  onUpdateEnd: {
    phase: 'witness-view',
    side: 'cell',
    before: ['onUpdateBegin'],
    after: ['onLoseWitness'],
    trigger: '每轮视野同步结束',
    triggerEn: 'each view sync round ends',
    anchors: ['kbe/src/server/cellapp/witness.cpp:899(src/hooks.ts)'],
  },
  onLoseControlledBy: {
    phase: 'witness-view',
    side: 'cell',
    before: [],
    after: [],
    trigger: '实体失去被控制权(giveClientTo 控制绑定解除)',
    triggerEn: 'the entity lost its controlled-by binding (giveClientTo control released)',
    anchors: ['kbe/src/server/cellapp/entity.cpp:1513(src/hooks.ts)'],
  },

  // ==================== movement ====================
  onMove: {
    phase: 'movement',
    side: 'cell',
    before: [],
    after: ['onMoveOver', 'onMoveFailure'],
    trigger: '移动控制器每次推进(路径行进中反复触发)',
    triggerEn: 'the movement controller advances a step (fires repeatedly while walking the path)',
    anchors: ['kbe/src/server/cellapp/entity.cpp:2946(src/hooks.ts)'],
  },
  onMoveOver: {
    phase: 'movement',
    side: 'cell',
    before: ['onMove'],
    after: [],
    trigger: '路径走完(成功端,与 onMoveFailure 分支)',
    triggerEn: 'the path is walked to the end (success branch, split with onMoveFailure)',
    anchors: ['kbe/src/server/cellapp/entity.cpp:2964(src/hooks.ts)'],
  },
  onMoveFailure: {
    phase: 'movement',
    side: 'cell',
    before: ['onMove'],
    after: [],
    trigger: '移动失败(分支端)',
    triggerEn: 'movement failed (branch end)',
    anchors: ['kbe/src/server/cellapp/entity.cpp:2982(src/hooks.ts)'],
  },
  onTurn: {
    phase: 'movement',
    side: 'cell',
    before: [],
    after: [],
    trigger: '转向完成',
    triggerEn: 'the turn completed',
    anchors: ['kbe/src/server/cellapp/entity.cpp:3098(src/hooks.ts)'],
  },

  // ==================== teleport ====================
  onTeleport: {
    phase: 'teleport',
    side: 'cell',
    before: [],
    after: ['onTeleportSuccess', 'onTeleportFailure'],
    trigger: 'teleport 请求发出,传送开始',
    triggerEn: 'the teleport request went out, teleporting begins',
    anchors: ['kbe/src/server/cellapp/entity.cpp:3786(src/hooks.ts)'],
  },
  onTeleportSuccess: {
    phase: 'teleport',
    side: 'both',
    before: ['onTeleport', 'teleport-新space就位'],
    after: [],
    trigger: 'cellapp 侧完成传送并附带目标点附近实体(可能为 None);baseapp 侧流程收尾无参调用',
    triggerEn: 'the cellapp side finished the teleport with nearby entities at the destination (may be None); the baseapp side fires parameterless at flow end',
    anchors: [
      'kbe/src/server/cellapp/entity.cpp:3814; kbe/src/server/baseapp/entity.cpp:1567(src/hooks.ts)',
    ],
  },
  onTeleportFailure: {
    phase: 'teleport',
    side: 'both',
    before: ['onTeleport'],
    after: [],
    trigger: '传送失败(分支端,baseapp 与 cellapp 双侧)',
    triggerEn: 'teleport failed (branch end, both baseapp and cellapp sides)',
    anchors: [
      'kbe/src/server/baseapp/entity.cpp:1558; kbe/src/server/cellapp/entity.cpp:3797(src/hooks.ts)',
    ],
  },

  // ==================== trap ====================
  onEnterTrap: {
    phase: 'trap',
    side: 'cell',
    before: [],
    after: ['onLeaveTrap', 'onLeaveTrapID'],
    trigger: '实体进入陷阱范围',
    triggerEn: 'the entity entered the trap range',
    anchors: ['kbe/src/server/cellapp/entity.cpp:1759(src/hooks.ts)'],
  },
  onLeaveTrap: {
    phase: 'trap',
    side: 'cell',
    before: ['onEnterTrap'],
    after: [],
    trigger: '实体离开陷阱范围(实体仍可用)',
    triggerEn: 'the entity left the trap range (entity still usable)',
    anchors: ['kbe/src/server/cellapp/entity.cpp:1768(src/hooks.ts)'],
  },
  onLeaveTrapID: {
    phase: 'trap',
    side: 'cell',
    before: ['onEnterTrap'],
    after: [],
    trigger: '离开陷阱但离开的实体已不可用(拿不到对象只给 ID)',
    triggerEn: 'the entity left the trap but is no longer usable (no object to hand over, only the ID)',
    anchors: ['kbe/src/server/cellapp/entity.cpp:1777(src/hooks.ts)'],
  },

  // ==================== persistence ====================
  onRestore: {
    phase: 'persistence',
    side: 'base',
    before: ['restore-cell到达'],
    after: [],
    trigger: 'baseapp 崩溃后恢复:onRestore 在恢复的 cell 到达之后触发',
    triggerEn: 'baseapp crash recovery: onRestore fires after the restored cell arrives',
    anchors: [
      'kbe/src/server/cellapp/entity.cpp:3871; kbe/src/server/baseapp/entity.cpp:1083(src/hooks.ts);docs/knowledge/entity-lifecycle-reference.md Cell state table(onRestore 在 cell 到达后)',
    ],
  },
  onPreArchive: {
    phase: 'persistence',
    side: 'base',
    before: [],
    after: ['onWriteToDB'],
    trigger: '每次归档前',
    triggerEn: 'before every archive',
    anchors: ['kbe/src/server/baseapp/entity.cpp:1298(src/hooks.ts)'],
  },
  onWriteToDB: {
    phase: 'persistence',
    side: 'both',
    before: ['onPreArchive'],
    after: [],
    trigger: '写入数据库前(归档周期或销毁写库)',
    triggerEn: 'before writing to the database (archive cycle or destruction write)',
    anchors: [
      'kbe/src/server/baseapp/entity.cpp:1405; kbe/src/server/cellapp/entity.cpp:1262(src/hooks.ts)',
    ],
  },

  // ==================== client-link (Proxy) ====================
  onClientEnabled: {
    phase: 'client-link',
    side: 'proxy',
    before: [],
    after: [],
    trigger: '客户端就绪(登入完成后可交互)',
    triggerEn: 'the client is ready (interactive after login completes)',
    anchors: ['kbe/src/server/baseapp/proxy.cpp:178(src/hooks.ts)'],
  },
  onClientDeath: {
    phase: 'client-link',
    side: 'both',
    before: [],
    after: ['onLogOnAttempt'],
    trigger: '客户端断开(连接死;实体不一定销毁,等重连或超时)',
    triggerEn: 'the client disconnected (the connection died; the entity is not necessarily destroyed, waiting for reconnect or timeout)',
    anchors: [
      'kbe/src/server/baseapp/entity.cpp:1048; kbe/src/server/baseapp/proxy.cpp:237(src/hooks.ts)',
    ],
  },
  onLogOnAttempt: {
    phase: 'client-link',
    side: 'proxy',
    before: ['onClientDeath'],
    after: [],
    trigger: '重复登录尝试被转发到已存在实体(在此仲裁踢旧/拒新)',
    triggerEn: 'a duplicate login attempt was forwarded to an existing entity (arbitrate kick-old/reject-new here)',
    anchors: [
      'kbe/src/server/baseapp/proxy.cpp:189; kbe/src/server/baseapp/proxy.cpp:205(src/hooks.ts)',
    ],
  },
  onClientGetCell: {
    phase: 'client-link',
    side: 'proxy',
    before: ['onGetCell'],
    after: [],
    trigger: '客户端即将被交给 cell 实体(视野接管前)',
    triggerEn: 'the client is about to be handed to the cell entity (before view takeover)',
    anchors: ['kbe/src/server/baseapp/proxy.cpp:248(src/hooks.ts)'],
  },
  onStreamComplete: {
    phase: 'client-link',
    side: 'proxy',
    before: [],
    after: [],
    trigger: '数据流(文件/字符串)传输结束',
    triggerEn: 'the data stream (file/string) transfer ended',
    anchors: ['kbe/src/server/baseapp/proxy.cpp:832(src/hooks.ts)'],
  },

  // ==================== cross-cutting / destruction ====================
  onTimer: {
    phase: 'cross-cutting',
    side: 'both',
    before: ['定时器-无强引用'],
    after: [],
    trigger: 'addTimer 注册的定时器到期(任何阶段可触发;销毁时全部取消)',
    triggerEn: 'an addTimer-registered timer expired (can fire in any phase; all cancelled on destroy)',
    anchors: [
      'kbe/src/server/cellapp/entity.cpp:4358; kbe/src/server/baseapp/entity.cpp:1662(src/hooks.ts)',
    ],
  },
  onDestroy: {
    phase: 'destruction',
    side: 'both',
    before: [],
    after: [],
    trigger: '实体销毁前(baseapp 与 cellapp 侧销毁都会触发;收尾清理定时器/保存)',
    triggerEn: 'before entity teardown (fires on both baseapp and cellapp sides)',
    anchors: [
      'kbe/src/server/baseapp/entity.cpp:169; kbe/src/server/cellapp/entity.cpp:211(src/hooks.ts)',
    ],
  },
};

/** Fetches a hook's sequencing annotation by name; unlisted returns undefined. */
export function sequencingForHook(name: string): HookSequencing | undefined {
  return HOOK_SEQUENCING[name];
}

/**
 * The entry-script SPI sequencing (src/backend/entryHooks.ts's 3 cellapp
 * space/navigation entries). Anchors pinned in entry-script-spi-methods.md —
 * the geometry load chain onSpaceGeometryLoaded -> onAllSpaceGeometryLoaded
 * (sequenced inside the same callback), while onSpaceData fires
 * independently per set/del change (no fixed ordering with the geometry
 * chain, so no edge).
 */
export const ENTRY_SPI_SEQUENCING: Record<string, { before: string[]; after: string[]; anchors: string[] }> = {
  onSpaceGeometryLoaded: {
    before: [],
    after: ['onAllSpaceGeometryLoaded'],
    anchors: [
      'kbe/src/server/cellapp/spacememory.cpp:308(src/backend/entryHooks.ts)',
      'docs/knowledge/entry-script-spi-methods.md(随后同一函数内会继续触发 onAllSpaceGeometryLoaded)',
    ],
  },
  onAllSpaceGeometryLoaded: {
    before: ['onSpaceGeometryLoaded'],
    after: [],
    anchors: ['kbe/src/server/cellapp/spacememory.cpp:336(src/backend/entryHooks.ts)'],
  },
  onSpaceData: {
    before: [],
    after: [],
    anchors: [
      'kbe/src/server/cellapp/spacememory.cpp:613; kbe/src/server/cellapp/spacememory.cpp:619(src/backend/entryHooks.ts)',
      'docs/knowledge/entry-script-spi-methods.md(set/del 路径独立触发;同一变更随后广播给空间内有 Witness 的实体)',
    ],
  },
};

/** Whether all 36 KBENGINE_HOOKS have sequencing annotations (listing completeness). */
export function coversAllKnownHooks(): boolean {
  return KBENGINE_HOOKS.every(hook => HOOK_SEQUENCING[hook.name] !== undefined);
}

/**
 * Renders the hover sequencing section (a monospace arrow chain). The entry
 * SPI (entryHooks.ts) and entity callbacks belong to different call faces;
 * this table covers entity callbacks only — the entry SPI's seven phases are
 * in docs/knowledge/entry-script-spi-methods.md Lifecycle.
 *
 * Bilingual: zh-cn (default, also the fallback when no language is given)
 * renders Chinese labels/trigger; en renders the *En fields and English
 * phase/side wording. The arrow chain itself is language-neutral hook names.
 */
export function renderHookSequencingSection(name: string, language: string = 'zh-cn'): string | null {
  const seq = HOOK_SEQUENCING[name];
  if (!seq) {
    return null;
  }
  const zh = language.startsWith('zh');
  const label = (key: string): string => {
    const anchor = TIMING_ANCHORS[key];
    if (!anchor) {
      return key;
    }
    return zh ? anchor.label : anchor.labelEn;
  };
  const beforePart = seq.before.length > 0 ? seq.before.map(label).join(' → ') + ' → ' : '';
  const afterPart = seq.after.length > 0 ? ' → ' + seq.after.map(label).join(' / ') : '';
  const sideNote = zh
    ? seq.side === 'both'
      ? 'base/cell 双侧'
      : seq.side + ' 侧'
    : seq.side === 'both'
      ? 'both baseapp and cellapp'
      : seq.side + ' side';
  const phaseLabel = zh ? seq.phase : HOOK_PHASE_LABELS_EN[seq.phase];
  const lines: string[] = [];
  lines.push(
    zh
      ? '**时序**(阶段: ' + seq.phase + ', ' + sideNote + '):'
      : '**Sequencing** (phase: ' + phaseLabel + ', ' + sideNote + '):'
  );
  lines.push('');
  lines.push('```');
  lines.push(beforePart + name + afterPart);
  lines.push('```');
  lines.push('');
  lines.push((zh ? '触发: ' : 'Trigger: ') + (zh ? seq.trigger : seq.triggerEn));
  if (seq.anchors.length > 0) {
    lines.push('');
    lines.push(seq.anchors.map(a => '`' + a + '`').join('  \n'));
  }
  return lines.join('\n');
}

/** Renders the entry SPI's sequencing section; unlisted returns null (same bilingual rule as renderHookSequencingSection). */
export function renderEntrySpiSequencingSection(name: string, language: string = 'zh-cn'): string | null {
  const seq = ENTRY_SPI_SEQUENCING[name];
  if (!seq) {
    return null;
  }
  const zh = language.startsWith('zh');
  const beforePart = seq.before.length > 0 ? seq.before.join(' → ') + ' → ' : '';
  const afterPart = seq.after.length > 0 ? ' → ' + seq.after.join(' / ') : '';
  const lines: string[] = [];
  lines.push(zh ? '**时序**(入口脚本 cellapp 空间/导航链):' : '**Sequencing** (entry script cellapp space/navigation chain):');
  lines.push('');
  lines.push('```');
  lines.push(beforePart + name + afterPart);
  lines.push('```');
  if (seq.anchors.length > 0) {
    lines.push('');
    lines.push(seq.anchors.map(a => '`' + a + '`').join('  \n'));
  }
  return lines.join('\n');
}

/**
 * The def property hover sequencing note (HOOK-TIMING-001): the property
 * injection timing (the .def default / the params key before script logic)
 * and cellData routing semantics. Anchors = the def-property-injection and
 * cellData-landing TIMING_ANCHORS keys; no base/cell attribution distinction
 * (attribution is a separate data face; this note gives only the generic
 * timing).
 */
export function renderDefPropertyTimingNote(): string {
  const injection = TIMING_ANCHORS['def-属性注入'];
  const cellData = TIMING_ANCHORS['cellData-就位'];
  const lines: string[] = [];
  lines.push('---');
  lines.push('**注入时序**: 此属性由引擎在实体脚本逻辑运行前按 `.def` 注入——未指定键保持 `.def` 默认值,`createEntity*` 的 params dict 键可覆盖;cell 部分属性的值经 `cellData` 暂存,cell 实体创建时才生效。');
  lines.push('');
  lines.push(injection.anchors.map(a => '`' + a + '`').join('  \n'));
  lines.push('');
  lines.push(cellData.anchors.map(a => '`' + a + '`').join('  \n'));
  return lines.join('\n');
}
