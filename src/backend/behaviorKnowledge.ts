/**
 * C-23 delivery (1): KB-001 knowledge entry structuring (the single source of truth of the
 * trap -> lint/code action/hover pipeline). Each entry carries appliesTo (applicable property types/APIs) / detection (statically
 * detectable code patterns; entries with non-empty detection automatically become lint rule candidates) / fix (the correct
 * posture); Chinese/English copy feeds the hover note (delivery (3)) rendered once under the "bilingual" criteria.
 *
 * Entries correspond one to one to the data rows of docs/knowledge/traps-index.md (en) / docs/zh/knowledge/traps-index.md
 * (zh) (trapZh/trapEn are the original text of the table's Trap column), locked line by line by tests/
 * behaviorKnowledge.test.ts -- adding an entry to this module must change both tree index pages in the same stroke,
 * and vice versa; the index pages never introduce claims this module lacks (the machine-readable face of the KB-001 bucket (4) discipline).
 *
 * detection non-empty <-> a static detection face exists (src/behaviorLints.ts reconciles by stable code);
 * detection semantics are always governed by the KB article grounding; shapes conflicting with the knowledge are never reported (zero misleading).
 */

/** Static detection description: entries with non-empty detection automatically become lint rule candidates */
export interface BehaviorDetection {
  /** Stable diagnostic code (same source as the behaviorLints.ts constants, reconciled by tests) */
  code: string;
}

/** Structured behaviour knowledge entry (machine-readable form of a KB-001 trap index row) */
export interface BehaviorKnowledgeEntry {
  /** Stable id (kebab-case; referenced by tests and diagnostic messages) */
  id: string;
  /** Original text of the index page's Trap column (zh tree; lock-step reconciliation face) */
  trapZh: string;
  /** Original text of the index page's Trap column (en tree; lock-step reconciliation face) */
  trapEn: string;
  /** Applicability: property type/API/callback name (Chinese description) */
  appliesToZh: string;
  appliesToEn: string;
  /** Lexical symbol the hover note can attach to (method/attribute name; empty = no symbol-based attachment) */
  symbols: readonly string[];
  /** Symptom (Chinese) = body of the hover note */
  symptomZh: string;
  symptomEn: string;
  /** Correct posture (Chinese) = fix section of the hover note */
  fixZh: string;
  fixEn: string;
  /** Static detection face; null = the entry is not statically detectable (hover/doc channel only) */
  detection: BehaviorDetection | null;
  /** Basis: engine source anchor or KB article citation */
  sources: readonly string[];
}

/** Stable diagnostic codes of the C-23 delivery (2) three rules (same source as behaviorLints.ts, reconciled) */
export const FIXED_DICT_NESTED_MUTATION_CODE = 'kbengine.fixedDictNestedMutation';
export const DESTROYED_ENTITY_REFERENCE_CODE = 'kbengine.destroyedEntityReference';
export const TIMER_LEAK_ON_DESTROY_CODE = 'kbengine.timerLeakOnDestroy';

export const BEHAVIOR_KNOWLEDGE_ENTRIES: readonly BehaviorKnowledgeEntry[] = [
  {
    id: 'destroyed-entity-held',
    trapZh: '闭包/列表持有已销毁实体',
    trapEn: 'Holding a destroyed entity in a closure/list',
    appliesToZh: '实体引用存入模块级容器/闭包',
    appliesToEn: 'Entity references stored into module-level containers/closures',
    symbols: [],
    symptomZh: '`garbages` 不清空;3600 秒后引擎记泄漏警告',
    symptomEn: '`garbages` is not emptied; after 3600 s the engine logs a leak warning',
    fixZh: '在 `onDestroy` 清引用;用 `KBEngine.entities.garbages.items()` 定位持有者',
    fixEn: 'Drop references in `onDestroy`; query `KBEngine.entities.garbages.items()` to find holders',
    detection: { code: DESTROYED_ENTITY_REFERENCE_CODE },
    sources: ['entity-lifecycle-reference.md §注册表/Registry']
  },
  {
    id: 'destroy-during-init',
    trapZh: '`__init__` 期间 `destroy()`',
    trapEn: '`destroy()` during `__init__`',
    appliesToZh: '实体 destroy 调用时序',
    appliesToEn: 'Entity destroy call timing',
    symbols: [],
    symptomZh: 'AssertionError "initing, reject the request"',
    symptomEn: 'AssertionError "initing, reject the request"',
    fixZh: '销毁推迟到初始化之后',
    fixEn: 'Defer destruction to after init',
    detection: null,
    sources: ['entity-lifecycle-reference.md §守卫/Guards']
  },
  {
    id: 'method-call-on-destroyed',
    trapZh: '对已销毁实体调方法(本地)',
    trapEn: 'Method call on a destroyed entity (local)',
    appliesToZh: '本地实体引用的方法调用',
    appliesToEn: 'Method calls on local entity references',
    symbols: ['isDestroyed'],
    symptomZh: 'AssertionError "is destroyed"',
    symptomEn: 'AssertionError "is destroyed"',
    fixZh: '先查 `entity.isDestroyed`',
    fixEn: 'Guard with `entity.isDestroyed`',
    detection: null,
    sources: ['entity-lifecycle-reference.md §守卫/Guards']
  },
  {
    id: 'remote-call-to-destroyed',
    trapZh: '远程调用发往已销毁实体',
    trapEn: 'Remote call targeting a destroyed entity',
    appliesToZh: 'EntityCall 远程方法调用',
    appliesToEn: 'EntityCall remote method calls',
    symbols: [],
    symptomZh: '调用方无异常——接收端记 `ERROR_MSG`/`WARNING_MSG`,消息丢弃',
    symptomEn: 'No exception at the caller — a logged `ERROR_MSG`/`WARNING_MSG` at the receiver, message dropped',
    fixZh: '远程调用按尽力而为对待;重要结果走回调确认',
    fixEn: 'Treat remote fire-and-forget as best-effort; confirm via callback if it matters',
    detection: null,
    sources: ['entity-lifecycle-reference.md §守卫/Guards', 'entity-migration-and-cross-process-references.md §规则/Rules']
  },
  {
    id: 'functor-worry',
    trapZh: '担心 BigWorld 式「Functor」引用泄漏',
    trapEn: 'Worrying about BigWorld-style "Functor" reference leaks',
    appliesToZh: '引擎侧异步回调持有机制',
    appliesToEn: 'Engine-side async callback holding mechanism',
    symbols: [],
    symptomZh: 'KBEngine 无 `Functor` 类;异步回调持有者是 `PY_CALLBACKMGR`——每条未决回调一个强引用,应答/超时/终结即释放',
    symptomEn: 'No `Functor` class exists in KBEngine; the async-callback holder is `PY_CALLBACKMGR` — one strong ref per pending callback, released on answer/timeout/finalise',
    fixZh: '未决回调活不过超时,也保活不了已销毁实体',
    fixEn: 'Pending callbacks cannot outlive the timeout nor keep a destroyed entity alive',
    detection: null,
    sources: ['entity-lifecycle-reference.md §Functor']
  },
  {
    id: 'ghost-teleport',
    trapZh: 'ghost 不能 `teleport`',
    trapEn: 'Ghost cannot `teleport`',
    appliesToZh: 'cell 面 teleport 调用',
    appliesToEn: 'cell-side teleport calls',
    symbols: ['teleport'],
    symptomZh: 'AssertionError "not is real entity"',
    symptomEn: 'AssertionError "not is real entity"',
    fixZh: '从 real 实体发起传送',
    fixEn: 'Teleport from the real entity',
    detection: null,
    sources: ['entity-migration-and-cross-process-references.md §teleport']
  },
  {
    id: 'trap-micro-jump',
    trapZh: 'trap 内微跳',
    trapEn: 'Micro-jump inside a trap',
    appliesToZh: 'trap 区域内的传送/瞬移',
    appliesToEn: 'Teleports/micro-jumps inside a trap area',
    symbols: ['onEnterTrap', 'onLeaveTrap'],
    symptomZh: 'trap 离开**和**进入回调都触发(teleport 一律按瞬移处理)',
    symptomEn: 'Trap leave **and** enter callbacks both fire (teleport counts as instant move)',
    fixZh: '任何传送都预期两个回调,与距离无关',
    fixEn: 'Expect both callbacks on any teleport, regardless of distance',
    detection: null,
    sources: ['entity-migration-and-cross-process-references.md §teleport']
  },
  {
    id: 'teleport-wrong-ref',
    trapZh: '`teleport` 传错引用类型(如 base EntityCall)',
    trapEn: 'Wrong ref type to `teleport` (e.g. a base EntityCall)',
    appliesToZh: 'teleport 目标引用参数',
    appliesToEn: 'teleport target reference argument',
    symbols: ['teleport'],
    symptomZh: '`onTeleportFailure`',
    symptomEn: '`onTeleportFailure`',
    fixZh: '传 **cell-real** 的 EntityCall(或实体本身 / None)',
    fixEn: 'Pass a **cell-real** EntityCall (or the entity itself / None)',
    detection: null,
    sources: ['entity-migration-and-cross-process-references.md §teleport']
  },
  {
    id: 'old-cell-ondestroy-after-teleport',
    trapZh: '以为跨 cellapp 传送后旧 cell 会跑 `onDestroy`',
    trapEn: 'Assuming old cell\'s `onDestroy` runs after cross-cellapp teleport',
    appliesToZh: '跨 cellapp 传送后的清理时机',
    appliesToEn: 'Cleanup timing after a cross-cellapp teleport',
    symbols: ['onTeleportSuccess', 'onTeleportFailure'],
    symptomZh: '永不触发——旧实体以 `callScript=false` 销毁;`onTeleportSuccess` 在**新** cell 触发,`onTeleportFailure` 在**旧** cell 恢复',
    symptomEn: 'It never fires — the old entity is destroyed with `callScript=false`; `onTeleportSuccess` fires on the **new** cell, `onTeleportFailure` restores the **old** one',
    fixZh: '按 space 的清理放 `onLeaveSpace`,不要押注 `onDestroy`',
    fixEn: 'Put per-space cleanup in `onLeaveSpace`, not `onDestroy`-assumptions',
    detection: null,
    sources: ['entity-migration-and-cross-process-references.md §收尾/Completion']
  },
  {
    id: 'stale-entitycall-copy',
    trapZh: '迁移后单独持有的 EntityCall 副本过期',
    trapEn: 'Stale separately-held EntityCall copy after migration',
    appliesToZh: '缓存的 EntityCall 句柄',
    appliesToEn: 'Cached EntityCall handles',
    symbols: [],
    symptomZh: '消息在旧 cellapp 被静默丢弃(`WARNING_MSG entityID ... not found`)',
    symptomEn: 'Message silently dropped at the old cellapp (`WARNING_MSG entityID ... not found`)',
    fixZh: '用时现读 `self.cell`/`self.base`,不缓存句柄',
    fixEn: 'Re-read `self.cell`/`self.base` at use time instead of caching the handle',
    detection: null,
    sources: ['entity-migration-and-cross-process-references.md §规则/Rules']
  },
  {
    id: 'celldata-while-cell-alive',
    trapZh: 'cell 存活期间读 `self.cellData`',
    trapEn: 'Reading `self.cellData` while the cell lives',
    appliesToZh: 'base 面 cellData 属性',
    appliesToEn: 'base-side cellData attribute',
    symbols: ['cellData'],
    symptomZh: 'AttributeError(属性已删;值本就是默认值或最后一次脏备份)',
    symptomEn: 'AttributeError (attribute is deleted; values are defaults or last dirty backup anyway)',
    fixZh: '走 `self.cell.<方法>` 调用;`cellData` 只当无 cell 期快照',
    fixEn: 'Use `self.cell.<method>` calls; treat `cellData` as a no-cell-era snapshot only',
    detection: null,
    sources: ['entity-migration-and-cross-process-references.md §cellData']
  },
  {
    id: 'deltimer-stale-id',
    trapZh: '`delTimer` 传过期 id 以为会报错',
    trapEn: '`delTimer` with a stale id expecting an error',
    appliesToZh: '实体/模块 delTimer 调用',
    appliesToEn: 'Entity/module delTimer calls',
    symbols: ['delTimer'],
    symptomZh: '静默返回 `-1`(fork);3.7 材料称会报错',
    symptomEn: 'Returns `-1` silently (fork); the 3.7 material claims an error',
    fixZh: '检查返回值',
    fixEn: 'Check the return value',
    detection: null,
    sources: ['api-cellapp.md §偏差表/deviations', 'entity_macro.h:1478-1482']
  },
  {
    id: 'cancel-timers-in-ondestroy-unnecessary',
    trapZh: '以为要在 `onDestroy` 里注销定时器',
    trapEn: 'Expecting to cancel timers in `onDestroy`',
    appliesToZh: '实体级 addTimer 的销毁语义',
    appliesToEn: 'Entity-level addTimer destroy semantics',
    symbols: ['addTimer'],
    symptomZh: '没必要——`destroy()` 全量取消(`scriptTimers_.cancelAll()`)',
    symptomEn: 'Unnecessary — `destroy()` cancels all timers (`scriptTimers_.cancelAll()`)',
    fixZh: '`delTimer` 只在存活期内提前取消时用',
    fixEn: 'Only `delTimer` matters for early cancel while alive',
    detection: null,
    sources: ['entity-lifecycle-reference.md §定时器/Timers', 'cellapp/entity.cpp:4002']
  },
  {
    id: 'cancelcontroller-string',
    trapZh: '`cancelController("SomeType")`',
    trapEn: '`cancelController("SomeType")`',
    appliesToZh: 'cell 面 cancelController 参数',
    appliesToEn: 'cell-side cancelController argument',
    symbols: ['cancelController'],
    symptomZh: 'TypeError——只认精确字符串 `"Movement"`',
    symptomEn: 'TypeError — only the exact string `"Movement"` is accepted',
    fixZh: '其他控制器按句柄取消',
    fixEn: 'Cancel by handle for other controllers',
    detection: null,
    sources: ['api-cellapp.md §偏差表/deviations']
  },
  {
    id: 'trackentity-turntoyaw-missing',
    trapZh: '调 `trackEntity` / `turnToYaw`',
    trapEn: 'Calling `trackEntity` / `turnToYaw`',
    appliesToZh: 'cell 面移动/转向 API',
    appliesToEn: 'cell-side movement/turn APIs',
    symbols: ['trackEntity', 'turnToYaw'],
    symptomZh: 'fork 里没有这两个方法',
    symptomEn: 'No such methods in the fork',
    fixZh: '用 `moveToEntity` / `addYawRotator`',
    fixEn: 'Use `moveToEntity` / `addYawRotator`',
    detection: null,
    sources: ['api-cellapp.md §偏差表/deviations']
  },
  {
    id: 'entitycall-engine-method',
    trapZh: '经 EntityCall 调引擎方法',
    trapEn: 'Calling an engine method through an EntityCall',
    appliesToZh: 'EntityCall 可达面',
    appliesToEn: 'EntityCall reachability',
    symbols: [],
    symptomZh: '不可达——EntityCall 只能调 `.def` 文件声明的方法',
    symptomEn: 'Not reachable — an EntityCall only invokes methods declared in the `.def` file',
    fixZh: '方法进 def,或引擎 API 用本地实体引用调',
    fixEn: 'Declare the method in def, or use a local entity reference for engine APIs',
    detection: null,
    sources: ['api-core-concepts.md §1.1']
  },
  {
    id: 'project-onxxx-not-engine',
    trapZh: '项目自定义 `onXxx` 被当成引擎回调',
    trapEn: 'Project-defined `onXxx` handlers mistaken for engine callbacks',
    appliesToZh: 'onXxx 命名回调认定',
    appliesToEn: 'onXxx-named callback attribution',
    symbols: [],
    symptomZh: '真实树中约 1/3 的 `def onXxx` 是项目约定,引擎从不调用',
    symptomEn: '~1/3 of `def onXxx` definitions in real trees are project conventions; the engine never calls them',
    fixZh: '先对照回调表再认定名字是引擎调用',
    fixEn: 'Check the callback tables before assuming a name is engine-called',
    detection: null,
    sources: ['api-usage-stats.md', 'entry-script-spi-methods.md']
  },
  {
    id: 'onreadyforlogin-return',
    trapZh: '`onReadyForLogin` 返回值语义',
    trapEn: '`onReadyForLogin` return-value semantics',
    appliesToZh: 'loginapp onReadyForLogin 回调',
    appliesToEn: 'loginapp onReadyForLogin callback',
    symbols: ['onReadyForLogin'],
    symptomZh: '不是「≥ 1.0 即就绪」——`True` 即就绪;浮点到 `>= 0.9999` 完成;无回调则立即完成',
    symptomEn: 'Not "≥ 1.0 means ready" — `True` → ready; float completes at `>= 0.9999`; no callback → immediately complete',
    fixZh: '按 fork 语义返回 `True`/浮点进度',
    fixEn: 'Return a `True`/float progress per the fork semantics',
    detection: null,
    sources: ['api-cellapp.md §偏差表/deviations']
  },
  {
    id: 'embedded-client-ondestroy',
    trapZh: '期望内嵌客户端触发 `onDestroy`',
    trapEn: 'Expecting `onDestroy` on the embedded client',
    appliesToZh: '内嵌 client/bots 实体销毁回调',
    appliesToEn: 'Embedded client/bots entity destroy callback',
    symbols: [],
    symptomZh: '永不分发(C++ 覆写为空;远程销毁 `callScript=false`)',
    symptomEn: 'Never dispatched (empty C++ override, `callScript=false` on remote destroy)',
    fixZh: '客户端侧清理放别处',
    fixEn: 'Handle client-side cleanup elsewhere',
    detection: null,
    sources: ['api-client.md §偏差表/deviations']
  },
  {
    id: 'kbengine-login-client-functions',
    trapZh: '把 `KBEngine.login/createAccount/...` 当客户端 Python 函数',
    trapEn: '`KBEngine.login/createAccount/...` as client Python functions',
    appliesToZh: '客户端 KBEngine 模块面',
    appliesToEn: 'Client-side KBEngine module surface',
    symbols: [],
    symptomZh: '`kbe/src` 任何 Python 面都未注册(插件层,本仓库之外)',
    symptomEn: 'Not registered on any Python surface in `kbe/src` (plugin-layer, outside this repo)',
    fixZh: '用插件 SDK 的函数,不是引擎模块',
    fixEn: 'Use the plugin SDK\'s functions, not the engine module',
    detection: null,
    sources: ['api-client.md §偏差表/deviations']
  },
  {
    id: 'kbengine-findentity',
    trapZh: '`KBEngine.findEntity(id)`',
    trapEn: '`KBEngine.findEntity(id)`',
    appliesToZh: '客户端实体查找',
    appliesToEn: 'Client-side entity lookup',
    symbols: ['findEntity'],
    symptomZh: '无此注册',
    symptomEn: 'No such registration',
    fixZh: '`KBEngine.entities[entityID]`',
    fixEn: '`KBEngine.entities[entityID]`',
    detection: null,
    sources: ['api-client.md §偏差表/deviations']
  },
  {
    id: 'chm-python2-examples',
    trapZh: '照抄 3.7 CHM 示例',
    trapEn: 'Copying examples from the 3.7 CHM',
    appliesToZh: '3.7 官方材料示例代码',
    appliesToEn: '3.7 official-material example code',
    symbols: [],
    symptomZh: 'Python 2 语法(`print "..."`)在 3.12 跑不起来',
    symptomEn: 'Python 2 syntax (`print "..."`) does not run on 3.12',
    fixZh: '示例重写;材料表格当线索,fork 源码当事实',
    fixEn: 'Rewrite snippets; treat material tables as leads, the fork source as truth',
    detection: null,
    sources: ['api-cellapp.md §偏差表/deviations']
  },
  {
    id: 'fixed-dict-nested-mutation',
    trapZh: 'FIXED_DICT 属性子键赋值不同步',
    trapEn: 'FIXED_DICT sub-key assignment does not sync',
    appliesToZh: 'FIXED_DICT 类型 def 属性',
    appliesToEn: 'FIXED_DICT-typed def properties',
    symbols: [],
    symptomZh: '`self.<FIXED_DICT属性>[子键] = 值` 只改本地 pyDict_,引擎无通知面,不触发属性同步(客户端/其他侧看不到)',
    symptomEn: '`self.<FIXED_DICT property>[subKey] = value` only mutates the local pyDict_; the engine has no notification hook there, so the property never syncs',
    fixZh: '整体重赋习语:`d = self.<属性>` → 改子键 → `self.<属性> = d`(顶层赋值才走同步)',
    fixEn: 'Whole-reassign idiom: `d = self.<prop>` → mutate sub-key → `self.<prop> = d` (only top-level assignment syncs)',
    detection: { code: FIXED_DICT_NESTED_MUTATION_CODE },
    sources: ['fixeddict.cpp:272-308 mp_ass_subscript(仅 PyDict_SetItem 本地字典,无 owner 通知)', 'api-core-concepts.md §1.5']
  },
  {
    id: 'kbengine-module-timer-leak',
    trapZh: '模块级 `KBEngine.addTimer` 自绑定回调泄漏',
    trapEn: 'Module-level `KBEngine.addTimer` with a self-bound callback leaks',
    appliesToZh: '模块级 KBEngine.addTimer(interval, repeat, callback)',
    appliesToEn: 'Module-level KBEngine.addTimer(interval, repeat, callback)',
    symbols: ['addTimer'],
    symptomZh: 'app 级 timer 强持回调对象(`self.onTick` 即强持实体),实体 `destroy()` 只取消实体自身 scriptTimers_,**不会**取消它——回调持续触发/实体进 garbages 泄漏',
    symptomEn: 'The app-level timer holds a strong reference to the callback object (`self.onTick` strongly refs the entity); entity `destroy()` cancels only the entity\'s own scriptTimers_, never this one — the callback keeps firing / the entity leaks into garbages',
    fixZh: '句柄存成员,`onDestroy` 里 `KBEngine.delTimer(句柄)`(实体级 `self.addTimer` 无此问题,destroy 自动全量取消)',
    fixEn: 'Store the handle and call `KBEngine.delTimer(handle)` in `onDestroy` (entity-level `self.addTimer` is safe — destroy auto-cancels all)',
    detection: { code: TIMER_LEAK_ON_DESTROY_CODE },
    sources: ['python_app.cpp:721-748 __py_addTimer(ScriptTimerHandler 强持 pyCallback)', 'cellapp/entity.cpp:4002(destroy 仅 scriptTimers_.cancelAll)', 'entity-lifecycle-reference.md §定时器/Timers']
  }
];

/** Entries with non-empty detection (non-empty detection automatically makes lint rule candidates) */
export const DETECTABLE_BEHAVIOR_ENTRIES: readonly BehaviorKnowledgeEntry[] =
  BEHAVIOR_KNOWLEDGE_ENTRIES.filter(entry => entry.detection !== null);

/** detection code -> entry (behaviorLints message copy fetched from here, single source of truth) */
export function behaviorEntryByCode(code: string): BehaviorKnowledgeEntry | undefined {
  return BEHAVIOR_KNOWLEDGE_ENTRIES.find(entry => entry.detection?.code === code);
}

/** Lexical symbol -> note entries (one symbol may carry several, e.g. addTimer carries two: entity-level safety / module-level leak) */
export function behaviorEntriesForSymbol(word: string): readonly BehaviorKnowledgeEntry[] {
  return BEHAVIOR_KNOWLEDGE_ENTRIES.filter(entry => entry.symbols.includes(word));
}

/**
 * hover behaviour note section (C-23 delivery (3), bilingual): Chinese and English side by side, rendered once, independent of the
 * environment language (acceptance criteria "bilingual hover note"). Attached to the existing hover tail (`---` separated).
 */
export function behaviorNoteMarkdown(entry: BehaviorKnowledgeEntry): string {
  return `\n\n---\n\n⚠ 行为注记:${entry.symptomZh}\n\nBehavior note: ${entry.symptomEn}`
    + `\n\n正确姿势: ${entry.fixZh}\n\nCorrect pattern: ${entry.fixEn}`
    + `\n\n依据/Evidence: ${entry.sources.join('; ')}`;
}

/** FIXED_DICT property hover note (attached when the owning property's defTypeName === FIXED_DICT) */
export function fixedDictBehaviorNoteMarkdown(): string {
  const entry = behaviorEntryByCode(FIXED_DICT_NESTED_MUTATION_CODE);
  return entry ? behaviorNoteMarkdown(entry) : '';
}

/** Several notes merged (several notes on the same symbol concatenated in order) */
export function behaviorNotesMarkdown(entries: readonly BehaviorKnowledgeEntry[]): string {
  return entries.map(behaviorNoteMarkdown).join('');
}

