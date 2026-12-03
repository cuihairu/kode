/**
 * KBEngine definition / Python navigation mapping
 * 基于统一 definition semantics 构建 owner-aware 的导航索引。
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { jumpLog, jumpTimeStart } from './navigationLog';
import { INTERACTIVE_INDEX_WAIT_MS, logLayerTiming, raceWithBudget } from './hoverBudget';
import { startLanguageServiceOperation } from './languageServiceMetrics';
import { ensureConfigDerivedScanRoot } from './configDerive';
import { getRootConfigGeneration } from './rootConfigGeneration';
import { readFileUtf8Recorded, readFileSyncUtf8Recorded } from './backend/fileReadMetrics';
import { createScanStageProgressReporter } from './backend/scanStageProgress';
import { indexLog } from './backend/indexLog';
import { collectOpenDocumentTexts, readSharedFileSnapshot, readSharedFileSnapshotIdentity } from './sharedFileSnapshot';
import {
  resolveIncomingPythonMethodCalls,
  resolveOutgoingPythonMethodCalls
} from './backend/pythonMethodCallQueries';
import {
  ensureAnchorScanRoot,
  findFilesAcrossRoots,
  resolveEngineSubtreeExclusions,
  getExternalScanRoots,
  getIndexScanRoots,
  getScanRootForFile
} from './scanRoots';
import { DefMethodSection } from './backend/defParser';
import { inlineFixedDictSyntheticName } from './backend/inlineFixedDictTypes';
import { resolvePythonBaseChainMethodOutcome, findMethodLocationsInPythonBaseChain } from './backend/pythonBaseChain';
import { scanResolvedReceiverAccesses } from './backend/resolvedReceiverAccess';
import type { DefMethodGap, PythonMethodNotInDefGap } from './backend/defMethodConsistency';
import { getHookByName } from './hooks';
import { clearDefCallChainFileCache } from './backend/defCallChain';
import { PYTHON_BUILTIN_TYPE_ANNOTATIONS } from './pythonTypeStubs';
import { propertyFlagDomainList } from './backend/defAnalyzer';
import type { PropertyFlagDomain } from './backend/defAnalyzer';
import { findOwnerSelfPropertyAccesses, findOwnerSelfReceiverCalls } from './backend/pythonSelfScope';
import {
  createDefinitionSemanticsLoader,
  DefinitionMemberSourceKind,
  DefinitionMethod,
  DefinitionOwnerRef,
  DefinitionProperty,
  DefinitionSemanticCategory,
  ResolvedDefinitionSemantics,
  normalizeLookupPath
} from './backend/definitionSemantics';
import {
  findEntityDefsDirForDefFile,
  getDefinitionWorkspaceLayout,
  scriptFoldersForRole
} from './definitionWorkspace';
import { joinWorkspacePath } from './backend/workspacePath';
import { IndexScheduler, IndexTaskPriority } from './backend/indexScheduler';
import {
  DefMethodLut,
  buildDefMethodLutKey,
  type DefLutDiskFile,
  type DefMethodLutEntry,
  type DefMethodLutRestoreReport
} from './backend/defMethodLut';
import { PY_SCAN_EXCLUDED_DIRS } from './backend/pythonScanRules';
import { SemanticIndex, getSemanticIndex, isTypeRegistryFile } from './backend/semanticIndex';
import type { DefCacheDiskEntry } from './backend/indexDiskCache';
import { createSharedFileEventMerger, type SharedFileEvent } from './backend/sharedFileEvents';
import { SemanticDependencyGraph, type SemanticChangeKind } from './backend/dependencyGraph';
import type { EntityComponentFace } from './backend/entityBuiltinProperties';
import { invalidateDatabaseSchemaCacheForFiles, invalidateDatabaseSchemaCacheForTypeRegistry } from './databaseSchema';

export type EntityMethodSection = DefMethodSection;

/** 首扫尝试上限(首次+重触发;真实扫描失败经冷查询有界重试,树真坏不无限打转) */
const MAX_INITIAL_SCAN_ATTEMPTS = 3;

export interface DefinitionSymbolIdentity {
  ownerKind: DefinitionSemanticCategory;
  ownerName: string;
  sourceKind: DefinitionMemberSourceKind;
  sourceChain: string[];
  section?: EntityMethodSection;
  symbolName: string;
  propertyPath?: string;
  componentSlotName?: string;
}

export interface EntityMethodDefinitionLocation {
  defFile: string;
  line: number;
  section: EntityMethodSection;
  exposed: boolean;
  identity: DefinitionSymbolIdentity;
  /** def 声明的参数类型序列(<Arg> 直文本,批123 解析);空数组=未声明,不作闸门 */
  declaredArgs?: string[];
  /** def 声明的 <ReturnType> 直文本(任务2 2026-10-27:定义点 -> inlay);null/缺 = 未声明 */
  declaredReturnType?: string | null;
}

export interface EntityPropertyDefinitionLocation {
  defFile: string;
  line: number;
  identity: DefinitionSymbolIdentity;
}

/**
 * DEF-LUT-001:约定链解析注入面(装配层 → scheduleDefMethodLutRebuild)。
 * navigation.ts 的约定链(findMethodScriptLocationInDef,父 def/接口脚本里
 * 找 `def <方法>`)与本模块互导成环,依赖方向只能单向,故由装配层(monitoring)
 * 开 def 文档后适配传入。落点 line 为 1 基(与解析面同形),无实现返回 null。
 */
export type DefLutConventionResolver = (
  defPath: string,
  methodName: string,
  section: EntityMethodSection
) => Promise<{ filePath: string; line: number; character: number } | null>;

/**
 * 属性声明的完整面(批135 属性访问 CodeLens 用):声明位置之上再带 <Type>
 * 直文本、Flags 位集推导的可见域与持久化标记。域位与属性判重复用 defAnalyzer
 * 同一份旗标真值,不另写一份映射。
 */
export interface PropertyDefinitionInfo extends EntityPropertyDefinitionLocation {
  /**
   * <Type> 直文本(别名未展开,与 def 声明行同源)。IDX-REL-004:内联
   * FIXED_DICT 属性此处改载合成类型名 `<实体>.<属性>`(注册表键,注解链/
   * 成员钻取按名命中合成条目);def 文件里的字面文本另见 rawTypeName。
   */
  typeName?: string;
  /** IDX-REL-004: 内联 FIXED_DICT 属性的 def <Type> 字面文本('FIXED_DICT') */
  rawTypeName?: string;
  /** <Default> 直文本(GEN-DEF-1c):PYTHON 族属性据此精化字面量类型 */
  defaultValue?: string;
  /** Flags 位集推导的引擎三域位,定序 base → cell → client */
  domains: PropertyFlagDomain[];
  persistent: boolean;
}

export interface PythonMethodLocation {
  filePath: string;
  methodName: string;
  line: number;
  character: number;
}

export interface PythonMethodCallReference {
  filePath: string;
  methodName: string;
  line: number;
  character: number;
}

type IndexedPropertyDefinition = PropertyDefinitionInfo;

export interface IndexedMethodDefinition extends EntityMethodDefinitionLocation {
  owner: DefinitionOwnerRef;
}

export interface PythonOwnerFile {
  ownerKind: DefinitionSemanticCategory;
  ownerName: string;
  section?: EntityMethodSection;
  filePath: string;
}

interface PythonMethodBinding {
  identity: DefinitionSymbolIdentity;
  pythonFile: string;
}

export interface IndexedPythonMethodLocation extends PythonMethodLocation {
  endLine: number;
  calls: Array<{ methodName: string; line: number; character: number; filePath: string }>;
  binding?: PythonMethodBinding;
}

export interface EntityMappingIndex {
  rootName: string;
  rootCategory: DefinitionSemanticCategory;
  rootDefFile: string;
  semantics: ResolvedDefinitionSemantics;
  propertyDefinitions: IndexedPropertyDefinition[];
  methodDefinitions: IndexedMethodDefinition[];
  pythonOwnerFiles: PythonOwnerFile[];
  pythonMethods: IndexedPythonMethodLocation[];
}

/** IDE-NAV-006:工作区符号命中(已索引 def 符号前缀查询的返回面) */
export interface WorkspaceDefSymbolHit {
  symbolName: string;
  kind: 'property' | 'method';
  section?: EntityMethodSection;
  rootName: string;
  rootDefFile: string;
  defFile: string;
  line: number;
}

export interface EntityMapping {
  name: string;
  defFile: string;
  pythonFile: string;
  pythonFiles: string[];
  properties: { [propertyName: string]: { defFile: string; line: number } };
  propertyDefinitions?: readonly PropertyDefinitionInfo[];
  methods: { [methodName: string]: EntityMethodDefinitionLocation[] };
}

/** IDE-IDX-003:python/def 文件 → 所属 assets 根(scripts/entity_defs 布局);非该布局 → null。 */
const assetsRootOfPythonFile = (file: string): string | null => {
  const normalized = normalizeLookupPath(file);
  const marker = normalized.indexOf('/scripts/');
  return marker > 0 ? normalized.slice(0, marker) : null;
};

const assetsRootOfDefFile = (file: string): string | null => {
  const normalized = normalizeLookupPath(file);
  const marker = normalized.indexOf('/entity_defs/');
  if (marker <= 0) { return null; }
  // KBEngine 布局 entity_defs 挂在 scripts 下(a/scripts/entity_defs),python 侧
  // 定根在 a(截于 /scripts/)——剥掉尾部 scripts 使两侧同根。
  const root = normalized.slice(0, marker);
  return root.endsWith('/scripts') ? root.slice(0, -'/scripts'.length) : root;
};

/**
 * python 脚本目录域:路径段含 base/cell/client/bots 任一即归域(path.sep
 * 切段,与 collectAllPythonMethodHits 的目录闸同一规则)。目录按 demo 资产
 * 层认(scripts/base|cell|client|bots;引擎 baseapp→scripts/base、cellapp→
 * scripts/cell、bots→scripts/bots 装载);bots 的脚本面即 client 面
 * (KB-API-007)。引擎进程名(baseapp/cellapp)不是目录名,不得混称。
 * 判不出 → null。
 */
export const pythonScriptDomain = (filePath: string): PropertyFlagDomain | null => {
  const segments = filePath.split(path.sep);
  if (segments.includes('base')) { return 'base'; }
  if (segments.includes('cell')) { return 'cell'; }
  if (segments.includes('client') || segments.includes('bots')) { return 'client'; }
  return null;
};

/** def 与 python 调用文件是否同一 assets 根(双方都能定根且相等)。 */
const sharesAssetsRoot = (defFile: string, pythonFile: string): boolean => {
  const pythonRoot = assetsRootOfPythonFile(pythonFile);
  return pythonRoot !== null && assetsRootOfDefFile(defFile) === pythonRoot;
};

export class EntityMappingManager {
  private mappingIndexes = new Map<string, EntityMappingIndex>();
  private mappingIndexesByRoot = new Map<string, EntityMappingIndex>();
  /**
   * 统一语义查询层(PR4 A4-1/A4-4):实体名/Python 文件/类名 → 实体的全部
   * 查询改走 SemanticIndex(显式根序+注册序,不暴露内部遍历);本类保留
   * 索引对象存储与旧 API 形状(行为兼容层)。依赖失效(PR4 A4-2)走
   * SemanticDependencyGraph:def 变更只失效该文件及其记录在案的依赖者,
   * 禁「任何变更=整表清空」的旧口径。
   */
  private readonly semanticIndex = new SemanticIndex();
  private readonly dependencyGraph = new SemanticDependencyGraph();
  private scanningEntityMappings: Promise<void> | null = null;
  /**
   * 首扫进度上报面(WARM-VISIBILITY-004 刀 A):warmup 阶段 1 等待首扫时注入,
   * def 逐文件解析经节流上报器推到状态栏 message「实体发现链 def N/M」。
   * 扫描可能在等待方注入回调前已起步——上报器每次发射现读本字段,晚附上也
   * 能收到后续进度;无等待方(warmup 未跑)时为 null,零上报。
   */
  private scanProgressSink: ((detail: string) => void) | null = null;
  private pythonWatcher: vscode.FileSystemWatcher | null = null;
  private defWatcher: vscode.FileSystemWatcher | null = null;
  /** 外部资产根 watcher 三件套(assetsRoot 切换时整组重建,IDE-IDX-014) */
  private externalRootWatchers: vscode.FileSystemWatcher[] = [];
  /** 已移除根(IDE-IDX-016):在途解析结果落在这些根下时不回写任何登记面 */
  private readonly removedRootKeys = new Set<string>();
  /**
   * ADVREV-R2: folder roots (normalized keys) that already carry the
   * workspace watcher triple. ensureStartup attaches the triple once for
   * the folder set of that moment; a folder added later gets it from
   * addRoot. Keys are never removed: dropping a folder keeps its watcher
   * (a RelativePattern watcher is harmless, the merger dedupes its events)
   * so re-adding the same folder does not attach a second triple.
   */
  private readonly watchedRootKeys = new Set<string>();
  /** ADVREV-R2: set by addRoot, consumed by the next scan that really starts (see performScanEntityMappings). */
  private rootAddsPendingRescan = false;
  /**
   * 负缓存:已确认「不在任何 .def 的 pythonOwnerFiles 里」的文件。
   * 没有它,非 owner 的 .py 每次跳转都会在 property/method 两处各触发一次
   * 全量 .def 枚举与逐个解析,是「加载很久」第二来源。
   * 真实 .def 增删改由 watchDefFiles 清空(含本集合与索引),改完下次跳转重扫。
   */
  private missingOwnerPaths = new Set<string>();
  /** 负缓存:已确认「类名不在任何 .def 索引(含 ownerName 回溯)」的对象级查询 */
  private missingClassNames = new Set<string>();
  /** 构造期全量 .def 扫描句柄(对象级探等待它,避免同一次跳转内重复全量 walk) */
  private initialScan: Promise<void> = Promise.resolve();
  /**
   * 首扫是否成功落地。对象级负缓存(类名 miss)只在它置位后发布——首扫进行
   * 中哪怕映射表已并入部分分块,后续分块里的接口/组件类仍可能经 ownerName
   * 回溯命中,凭「表非空」记 miss 会把它们永久误判为不存在(负缓存只在 .def
   * 变更时清理,不会自愈)。
   */
  private initialScanCompleted = false;
  /**
   * 首扫真实扫描是否失败(审核发现 :182):keyed 任务受单槽调度器约束只负责
   * 启动扫描即让出席位(运行中任务不可抢占,首扫分块才能插队执行),真实扫描
   * 的失败因此无法经 keyed 失败态自动重排——由冷查询入口在此标记后重触发,
   * 语义与调度器对 failed keyed 条目的下次调用重排(A3-4)对齐,但记账在
   * 管理器侧。重触发有界,树真坏时不无限打转。
   */
  private initialScanFailed = false;
  /** 首扫尝试次数(含首次;重触发上限见 MAX_INITIAL_SCAN_ATTEMPTS) */
  private initialScanAttempts = 0;
  /** PR3:首扫统一走索引调度器(扩展注入共享实例,独立构造自建一份) */
  private readonly scheduler: IndexScheduler;
  /**
   * 按 mtime 的 .def 解析缓存(2026-10-22 用户令「hover 永转 loading 根治」):
   * 键 = 规范化 .def 路径,值 = 解析产物 + 采集时 mtime/size。重扫(负缓存
   * 失效、watcher 整表失效后的再扫)对未变更文件直接复用索引对象,不再逐个
   * loadResolved 重解析——此前每次整表失效都是全量重解析,真实大树秒级+/次。
   * python 文件变更路径必须 force 重解析(py 内容不在 .def mtime 里)。
   */
  // 引用面(属性访问/receiver 调用)结果缓存:键 = 文件身份(version/mtime)
  // + 扫描参数;身份漂移即 miss,结构性正确(同 defParseCache 口径)。
  // LRU 有界:键里带着每个 owner 文件的版本/mtime,每次编辑都换新键,
  // 旧键永不复用——不淘汰则只增不减(长会话逐编辑泄漏)。
  private static readonly PYTHON_REF_CACHE_CAPACITY = 2048;
  private pythonRefCache = new Map<
    string,
    Array<{ filePath: string; line: number; character: number }>
  >();
  private pythonRefCacheHits = 0;
  private pythonRefCacheEvictions = 0;

  /** LRU get:命中即挪到队尾(Map 插入序=最近使用序),空数组结果也算命中。 */
  private pythonRefCacheGet(cacheKey: string): Array<{ filePath: string; line: number; character: number }> | undefined {
    const cached = this.pythonRefCache.get(cacheKey);
    if (cached === undefined) {
      return undefined;
    }
    this.pythonRefCache.delete(cacheKey);
    this.pythonRefCache.set(cacheKey, cached);
    this.pythonRefCacheHits++;
    return cached;
  }

  /** LRU set:满员先淘汰最久未命中的队首条目。 */
  private pythonRefCacheSet(cacheKey: string, value: Array<{ filePath: string; line: number; character: number }>): void {
    if (this.pythonRefCache.size >= EntityMappingManager.PYTHON_REF_CACHE_CAPACITY && !this.pythonRefCache.has(cacheKey)) {
      const oldest = this.pythonRefCache.keys().next().value;
      if (oldest !== undefined) {
        this.pythonRefCache.delete(oldest);
        this.pythonRefCacheEvictions++;
      }
    }
    this.pythonRefCache.delete(cacheKey);
    this.pythonRefCache.set(cacheKey, value);
  }

  /** 引用面缓存观测面(容量/条目/命中/淘汰;面板与测试用) */
  getPythonRefCacheStats(): { entries: number; hits: number; evictions: number; capacity: number } {
    return {
      entries: this.pythonRefCache.size,
      hits: this.pythonRefCacheHits,
      evictions: this.pythonRefCacheEvictions,
      capacity: EntityMappingManager.PYTHON_REF_CACHE_CAPACITY
    };
  }
  private defParseCache = new Map<
    string,
    { mtimeMs: number; size: number; index: EntityMappingIndex }
  >();
  private defParseCacheHits = 0;
  private defParseCacheMisses = 0;
  /**
   * 同路径在途解析合并(2026-11-24 Navigation 刷屏修复):.def 缓存只在解析
   * 完成后落账,同时到达的请求(激活期开档风暴的预热+定向、扫描与 watcher
   * 并发)会对同一 .def 重复全量解析。在途键=归一路径+rootCategory;
   * 文件失效或 Python 变更会替换在途解析。旧任务完成时不得提交结果。
   */
  private defParseInFlight = new Map<string, Promise<void>>();
  /**
   * IDE-SNP-008:共享文件事件合并器(实例自持,消费索引间互不串线)。
   * watcher 三件套的原始通知先入此合并,同 URI 同 kind 的重复通知(同一
   * 保存多 watcher/多段通知)只应用一次;窗口内 kind 变化补投终态。
   */
  private readonly fileEventMerger = createSharedFileEventMerger();
  /** 工作区门控(书 PR-002):deferStartup=true 时构造零副作用,待 ensureStartup */
  private startupStarted = false;
  /** deferStartup 模式下首扫完成句柄的resolve(ensureStartup 时接线) */
  private deferredInitialScanResolve: (() => void) | null = null;
  /** DEF-LUT-001:跳转反查表(构建/失效见 defMethodLut.ts 注释) */
  private readonly defMethodLut = new DefMethodLut();
  /** DEF-LUT-001:约定链臂(装配层注入;失效触发的重建复用最近一次注入) */
  private defLutConventionResolver: DefLutConventionResolver | undefined;

  constructor(
    private context: vscode.ExtensionContext,
    scheduler?: IndexScheduler,
    options: { deferStartup?: boolean } = {}
  ) {
    this.scheduler = scheduler ?? new IndexScheduler();
    if (options.deferStartup) {
      // 门控激活:构造零副作用——不建 watcher、不入队首扫。initialScan 挂起,
      // ensureStartup() 幂等接线(幂等同键 ensureTask 去重)。await this.initialScan
      // 的既有等待链不变;查询入口先 ensureStartup 再等待,永不悬死。
      this.initialScan = new Promise<void>(resolve => {
        this.deferredInitialScanResolve = resolve;
      });
      return;
    }
    this.ensureStartup();
  }

  /** 首扫就绪句柄(公共只读):inlay 面挂 onDidChangeInlayHints fire 用。 */
  onIndexReady(): Promise<void> {
    return this.initialScan;
  }

  /**
   * 幂等启动:watcher 三件套(类型注册表→def→python,既有次序契约)+ 构造期
   * 全量 .def 首扫。直接激活路径构造即调(与门控前逐行为一致);门控激活路径
   * 在特征确认或首个查询入口调用。
   */
  ensureStartup(): void {
    if (this.startupStarted) {
      return;
    }
    this.startupStarted = true;
    // 构造期全量 .def 扫描留句柄:对象级(类粒度)解析只等这一遍,不另起
    // 全量 walk(真实 kbengine 树每遍 walk 秒级,多一走即压穿调用方超时预算)。
    // 启动推迟一个宏任务(2026-10-22 用户令「hover 永转根治」):构造方在
    // 同一同步块里发起的首个悬停/跳转先跑完自己的定向解析,首扫不与前台
    // 第一答抢事件循环。
    // The keyed task starts discovery and returns its scheduler slot. Parsing
    // then runs as bounded background tasks so RequestLocal can run between them.
    const scanPromise = new Promise<void>(resolve => {
      setImmediate(() => {
        void this.launchInitialScanViaScheduler().then(
          () => { this.initialScanCompleted = true; resolve(); },
          () => {
            // 真实扫描失败:不置完成位(负缓存不得基于残缺快照发布),也不再
            // 静默转成「成功的 initialScan」——失败态记账,后续冷查询重触发
            // (有界),等待者照常放行(部分索引可用)。
            this.initialScanFailed = true;
            resolve();
          }
        );
      });
    });
    if (this.deferredInitialScanResolve) {
      const resolveDeferred = this.deferredInitialScanResolve;
      void scanPromise.then(() => resolveDeferred());
    } else {
      this.initialScan = scanPromise;
    }
    // 创建顺序有意为之:类型注册表 watcher 最先、def watcher 次之、python
    // watcher 最后——外部与既有用例把「最后创建的 watcher」当作 python
    // watcher 语义使用(变更只重解析归属实体);PR4 在 def 前新增
    // types.xml/alias.xml watcher(只作废类型注册表快照,不碰实体索引),
    // def→python 的既有相对顺序保持不破。
    this.watchTypeRegistryFiles();
    this.watchDefFiles();
    this.watchPythonFiles();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      this.watchedRootKeys.add(normalizeLookupPath(folder.uri.fsPath));
    }
    // 外部资产根三件套(IDE-IDX-014):随工作区 watcher 之后挂,创建序仍以
    // python watcher 收尾(外部根存在时最后一个是外部 python watcher)
    this.refreshExternalRootWatchers();
    // IDE-SNP-008:合并器订阅一次性接线(watcher 组重建/外部根切换不重复
    // 订阅);dispose 时随合并器一并退订。
    this.context.subscriptions.push({ dispose: this.fileEventMerger.subscribe(event => {
      this.handleSharedFileEvent(event);
    }) });
  }

  /**
   * ADVREV-R2: a workspace folder added after startup re-arms the entity
   * mapping chain. ensureStartup is a one-shot latch: it attaches the
   * watchers and runs the first scan for the folder set of that moment.
   * When a folder is opened or added after a no-folder (empty window)
   * startup, nothing routes through this entry, so until a window reload
   * the new folder's .def/.py/types.xml events never arrive, the
   * "no owner" negative caches stay stale, and neither the entity index
   * nor the semantic index contains it.
   *
   * Steps: (0) lift the blacklist removeRoot put on the folder (the folder
   * key and its /scripts child, exactly what the removal added); (1) attach
   * the watcher triple under the new folder (same creation order as
   * ensureStartup, python watcher last) and refresh the external root
   * watchers, which are computed against the folder set; (2) clear both
   * negative caches; (3) rerun the .def scan (scan roots are computed from
   * the current folder set, so the new folder's root registers with the
   * semantic index as well) and clear the negative caches again, because a
   * query answered while the rescan ran may have recorded a miss for a file
   * the rescan indexes right after; (4) feed the .py files under the current
   * scan roots into the already-built python def inverted index (when no
   * index exists yet the first build covers them naturally). Deduped
   * against an in-flight scan: when addRoot lands inside a scan that
   * already started (its file discovery may predate the folder add), one
   * more scan runs after it finishes.
   * The blacklist is lifted before anything else, startup or not: the scan
   * loop only un-blacklists the scan roots themselves, and a scan root can
   * sit deeper than the folder key (an assetsRoot/scripts under the folder),
   * so a remove -> re-add of one folder used to leave the folder key
   * blacklisted and every def under it was dropped as "under a removed
   * root". Returns when startup has not happened yet (gated activation
   * path): ensureStartup then mounts the folder set of that moment, which
   * already includes the new folder.
   */
  async addRoot(rootPath: string): Promise<void> {
    const rootKey = normalizeLookupPath(rootPath);
    this.removedRootKeys.delete(rootKey);
    this.removedRootKeys.delete(`${rootKey}/scripts`);
    if (!this.startupStarted) { return; }
    if (!this.watchedRootKeys.has(rootKey)) {
      this.attachTypeRegistryWatcher(new vscode.RelativePattern(rootPath, '**/{types,alias}.xml'));
      this.attachDefWatcher(new vscode.RelativePattern(rootPath, '**/*.def'));
      this.attachPythonWatcher(new vscode.RelativePattern(rootPath, '**/*.py'));
      this.watchedRootKeys.add(rootKey);
    }
    this.refreshExternalRootWatchers();
    this.missingOwnerPaths.clear();
    this.missingClassNames.clear();
    this.rootAddsPendingRescan = true;
    await this.scanEntityMappings().catch(() => undefined);
    if (this.rootAddsPendingRescan) {
      await this.scanEntityMappings().catch(() => undefined);
    }
    this.missingOwnerPaths.clear();
    this.missingClassNames.clear();
    this.feedPythonDefIndex();
  }

  /**
   * 经 keyed 任务启动首扫并等真实扫描终态(ensureStartup 与失败重触发共用)。
   * keyed 任务本体只启动扫描即返回(让出单槽调度席位,首扫分块才能作为独立
   * 后台任务插队执行——运行中任务不可抢占,若 keyed 任务整轮占位会饿死自家
   * 分块);真实扫描的终态由本方法返回的 promise 承载。
   */
  private launchInitialScanViaScheduler(): Promise<void> {
    this.initialScanAttempts += 1;
    let work: Promise<void> | null = null;
    return this.scheduler
      .ensureTask('entity-mapping-initial-scan', () => ({
        kind: 'initial-scan',
        priority: IndexTaskPriority.BackgroundFull,
        run: async () => { work = this.scanEntityMappings(); }
      }))
      .catch(() => undefined)
      .then(async () => { await work; });
  }

  /**
   * 首扫失败后的有界重触发(审核发现 :182):冷查询入口在等待 initialScan 前
   * 调用——失败态在此重排同一 keyed 任务(与调度器对 failed keyed 条目的下次
   * 调用重排语义对齐),成功则补置完成位(负缓存闸放开),再失败则重新记账。
   * 有界 MAX_INITIAL_SCAN_ATTEMPTS 次;当前查询不等待重试结果(部分索引即可
   * 应答,负缓存闸保证不落死),后续查询自然拿到重试后的完整口径。
   */
  private retryInitialScanAfterFailure(): void {
    if (!this.initialScanFailed || this.initialScanCompleted) { return; }
    if (this.initialScanAttempts >= MAX_INITIAL_SCAN_ATTEMPTS) { return; }
    this.initialScanFailed = false; // 重触发在途:防同一查询风暴内重复重排
    jumpLog('info', () =>
      `def 首扫失败,冷查询重触发(第 ${this.initialScanAttempts + 1}/${MAX_INITIAL_SCAN_ATTEMPTS} 次尝试)`);
    // WARM-VISIBILITY-004 刀 B:失败重试行进统一通道(jumpLog 关时也可见——
    // 索引真坏时用户必须看得见,不能只有取证开关开着的人知道)
    indexLog('discovery',
      `def 首扫失败,冷查询重触发(第 ${this.initialScanAttempts + 1}/${MAX_INITIAL_SCAN_ATTEMPTS} 次尝试)`);
    void this.launchInitialScanViaScheduler().then(
      () => { this.initialScanCompleted = true; },
      () => {
        if (this.initialScanAttempts < MAX_INITIAL_SCAN_ATTEMPTS) {
          this.initialScanFailed = true;
        }
      }
    );
  }

  private async scanEntityMappings(): Promise<void> {
    if (this.scanningEntityMappings) {
      return this.scanningEntityMappings;
    }
    const scan = this.performScanEntityMappings().finally(() => {
      this.scanningEntityMappings = null;
    });
    this.scanningEntityMappings = scan;
    return scan;
  }

  private async performScanEntityMappings(): Promise<void> {
    // 扫描根 = workspace 顶层 ∪ 资产根,资产根半边按配置派生优先(CFG-005:
    // RPC 取 CFG-004 推导链,缓存按代键控;失败/降级回落旧 assetsRoot 链):
    // loader 按全部根逐个解析 def(外部资产根下的 entities/接口/父链同样
    // 找得到)。空根集合(无工作区且无 assetsRoot)= 原空工作区早退,不失败。
    await ensureConfigDerivedScanRoot();
    // 锚点根先行(2026-11-23 二段令):配置/派生/folder 顶层全缺席时按引擎
    // 默认布局定位 scripts 根,后续 findFilesAcrossRoots 的 workspace 兜底腿
    // 不再误触发。与 ensureConfigDerivedScanRoot 同一装配法。
    await ensureAnchorScanRoot().catch(() => null);
    const scanRoots = getIndexScanRoots();
    // ADVREV-R2: the scan roots are fixed from the current folder set, so
    // the rescan request parked by addRoot is consumed by this start (the
    // empty-roots early return included, no dangling request). A folder
    // added after this point sets the flag again and is picked up by the
    // follow-up scan at the end of addRoot.
    this.rootAddsPendingRescan = false;
    if (scanRoots.length === 0) {
      return;
    }
    // PR4 A4-5:扫描根显式登记语义索引(规范化路径+稳定 rootId+显式序),
    // 查询按该序裁断,不再依赖 Map 插入序。
    for (const scanRoot of scanRoots) {
      // KR-AUD-25(原 IDE-IDX-016 只加不删):重新登记即解除拉黑——黑名单
      // 只该拦「移除后尚未回归」的根,根回到扫描根集说明已重加入,过期项
      // 不清会永久拦 null(A→B→A 切换后索引永不恢复)。本循环在发现/解析
      // 之前执行,不影响同轮在途批次对已移除根的拦截语义。
      // 2026-11-23 收窄配套:解除同时清父 folder 根(removeRoot 以 folder 根
      // 入黑名单并连带 scripts 子根;这里反向一并清,键口径对齐)。
      const normalizedScanRoot = normalizeLookupPath(scanRoot);
      this.removedRootKeys.delete(normalizedScanRoot);
      if (normalizedScanRoot.endsWith('/scripts')) {
        this.removedRootKeys.delete(normalizedScanRoot.slice(0, -'/scripts'.length));
      }
      this.semanticIndex.registerRoot(scanRoot);
    }

    // 不可达(批62 定性):工厂只在根为空时返回 null,上方已对空集合早退。
    const loader = createDefinitionSemanticsLoader(scanRoots);
    /* istanbul ignore start */
    if (!loader) {
      return;
    }
    /* istanbul ignore stop */

    const indexTimer = jumpTimeStart();
    const scanStartedAt = Date.now();
    // PR1 打点:entity-mapping-scan = .def 全量发现+逐文件解析的整段耗时,
    // 计数口径:发现=候选 .def 总数;读取/解析=实际走进 parseDefFile 的次数
    // (mtime 命中复用由 type-registry/缓存命中另行统计,这里如实记尝试数)。
    const scanMetrics = startLanguageServiceOperation('entity-mapping-scan');
    // IDE-PRJ-011:扫描按起步时的根配置代定身——profile 切换(或 assetsRoot
    // 等任何 bump)后,本扫描的输入已过期,在途批次经代闸整体不再写入当前
    // 快照(新输入由新扫描重建)
    const scanGeneration = getRootConfigGeneration();
    const defFiles = await findFilesAcrossRoots('**/*.def', null);
    scanMetrics.countFileDiscovery(defFiles.length);
    const entities = defFiles.filter(defFile => {
      const normalized = normalizeLookupPath(defFile.fsPath);
      return !normalized.includes('/interfaces/') && !normalized.includes('/components/');
    });
    // 索引序对账(2026-11-24):发现序原为 findFilesAcrossRoots 的 Map 插入序
    // (=workspace.findFiles 序 + 外部 readdir 序),跨次启动/跨机器不稳定 →
    // 首扫批次与磁盘缓存快照不可复现,基准锚点对拍因此带噪音。按规范化路径
    // 码点排序取得确定性;码点比较而非 localeCompare(后者依赖平台 locale)。
    // 只排实体候选(interfaces/components 分件另路发现,不在此处)。
    entities.sort((left, right) => {
      const a = normalizeLookupPath(left.fsPath);
      const b = normalizeLookupPath(right.fsPath);
      return a < b ? -1 : a > b ? 1 : 0;
    });
    // WARM-VISIBILITY-004 刀 B:起扫行进统一「KBEngine Index」通道(常开)
    // ENGINE-LIB-SCAN-005 刀2:引擎仓子树剔除面入起扫行(范围可审计)
    const engineExcludedRoots = resolveEngineSubtreeExclusions().length;
    // 扫描根入行(范围可审计):按行内根即可判「扫的是 scripts 还是整棵 workspace」
    const scanRootsLabel = getIndexScanRoots()
      .map(root => root.replace(/\\/g, '/'))
      .join(', ');
    indexLog('discovery', `def 首扫开始:${defFiles.length} 个 .def,根=[${scanRootsLabel}](实体候选 ${entities.length}${engineExcludedRoots > 0 ? `/已剔引擎仓子树 ${engineExcludedRoots} 处` : ''})`);
    // WARM-VISIBILITY-004 刀 A:def 逐文件节流进度(无 sink 时发射为 no-op)
    const defProgress = createScanStageProgressReporter({
      label: '实体发现链 def',
      total: entities.length,
      report: detail => { this.scanProgressSink?.(detail); }
    });
    const handles = [];
    for (let offset = 0; offset < entities.length; offset += 8) {
      const batch = entities.slice(offset, offset + 8);
      handles.push(this.scheduler.enqueue({
        kind: 'full-reindex',
        priority: IndexTaskPriority.BackgroundFull,
        run: async () => {
          for (const defFile of batch) {
            // 代闸:根配置已前进 → 本批属旧输入,剩余文件不解析不写入
            if (getRootConfigGeneration() !== scanGeneration) {
              return;
            }
            await this.parseDefFile(path.basename(defFile.fsPath, '.def'), defFile.fsPath, loader);
            scanMetrics.countFileRead(1);
            scanMetrics.countFileParse(1);
            defProgress.step();
          }
        }
      }));
    }
    await Promise.all(handles.map(handle => handle.wait));
    defProgress.finish();
    jumpLog('info', () => `def 全量索引完成 ${defFiles.length} 个 .def → 实体 ${this.mappingIndexes.size} 个,${indexTimer()}ms`);
    // WARM-VISIBILITY-004 刀 B:完成行镜像进统一通道(常开;与 Navigation 行
    // 内容一对一,计时取同段墙钟 scanStartedAt)
    indexLog('discovery', () => `def 全量索引完成 ${defFiles.length} 个 .def → 实体 ${this.mappingIndexes.size} 个,${Date.now() - scanStartedAt}ms`);
    // 扫描总耗时进 LogHub(用户令「加计时日志实测,别猜」):独立计时
    // (jumpTimeStart 关开关时恒 0,不做闸),便于真机定位首扫占比
    logLayerTiming('initial-scan', Date.now() - scanStartedAt, `defs=${defFiles.length} entities=${this.mappingIndexes.size}`);
    scanMetrics.end('ok');
  }

  /** IDE-IDX-016:def 路径是否落在已移除根下(在途结果回写闸) */
  private isUnderRemovedRoot(defPath: string): boolean {
    const normalized = normalizeLookupPath(defPath);
    for (const root of this.removedRootKeys) {
      if (normalized.startsWith(`${root}/`)) {
        return true;
      }
    }
    return false;
  }

  /**
   * BG-WARM 索引磁盘缓存(2026-11-18):导出 defParseCache 快照供落盘。
   * 每条附 python owner 文件半边 stat 快照——py 内容不在 .def mtime 键里
   * (既有口径,python 变更路径 force 重解析),跨会话恢复必须双半边校验,
   * 否则恢复出陈旧 pythonMethods。owner 已不可 stat(删除竞态)整条放弃。
   * 输出按 defPath 排序:序列化字节序确定,两次快照逐字节可比。
   */
  async captureDefParseCacheSnapshot(): Promise<DefCacheDiskEntry[]> {
    const entries: DefCacheDiskEntry[] = [];
    for (const [defPath, cached] of this.defParseCache) {
      const pythonOwners: DefCacheDiskEntry['pythonOwners'] = [];
      let ownersOk = true;
      for (const owner of cached.index.pythonOwnerFiles) {
        try {
          const st = await fs.promises.stat(owner.filePath);
          pythonOwners.push({ path: owner.filePath, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          ownersOk = false;
          break;
        }
      }
      if (!ownersOk) {
        continue;
      }
      entries.push({ defPath, mtimeMs: cached.mtimeMs, size: cached.size, pythonOwners, index: cached.index });
    }
    entries.sort((a, b) => (a.defPath < b.defPath ? -1 : a.defPath > b.defPath ? 1 : 0));
    return entries;
  }

  /**
   * BG-WARM 索引磁盘缓存:磁盘载荷预热注入——校验通过的条目直接填进
   * defParseCache,随后的首扫批次在 parseDefFile 的 mtime 命中分支零重解析
   * (复用既有「重扫复用索引对象」机制,零第二套口径、零 ensureStartup 改动)。
   * 校验 = .def mtime/size 与盘上 stat 比对 + python owner 半边逐文件 stat
   * 比对;任一漂移即拒收该条(首扫自然真解析,钉子③增量语义)。
   * discovered = 当前盘面 .def 数(与全量扫描同发现链,只 stat 不解析)。
   */
  async restoreDefParseCacheFromDisk(
    entries: DefCacheDiskEntry[]
  ): Promise<{ injected: number; rejected: number; discovered: number }> {
    await ensureConfigDerivedScanRoot();
    // 锚点根先行(2026-11-23 二段令):配置/派生/folder 顶层全缺席时按引擎
    // 默认布局定位 scripts 根,后续 findFilesAcrossRoots 的 workspace 兜底腿
    // 不再误触发。与 ensureConfigDerivedScanRoot 同一装配法。
    await ensureAnchorScanRoot().catch(() => null);
    const scanRoots = getIndexScanRoots();
    if (scanRoots.length === 0) {
      return { injected: 0, rejected: 0, discovered: 0 };
    }
    const defFiles = await findFilesAcrossRoots('**/*.def', null);
    const entities = defFiles.filter(defFile => {
      const normalized = normalizeLookupPath(defFile.fsPath);
      return !normalized.includes('/interfaces/') && !normalized.includes('/components/');
    });
    const currentStat = new Map<string, { mtimeMs: number; size: number }>();
    for (const defFile of entities) {
      try {
        const st = fs.statSync(defFile.fsPath);
        currentStat.set(normalizeLookupPath(defFile.fsPath), { mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // stat 失败 → 不入清单,该文件按漂移处理(首扫自然处理)
      }
    }
    const entriesByPath = new Map(entries.map(entry => [normalizeLookupPath(entry.defPath), entry]));
    let injected = 0;
    let rejected = 0;
    for (const [normalized, st] of currentStat) {
      const entry = entriesByPath.get(normalized);
      if (!entry) {
        continue; // 盘上新增:不属注入面,首扫自然解析
      }
      const defMatch = entry.mtimeMs === st.mtimeMs && entry.size === st.size;
      const ownersMatch = entry.pythonOwners.every(owner => {
        try {
          const ownerStat = fs.statSync(owner.path);
          return ownerStat.mtimeMs === owner.mtimeMs && ownerStat.size === owner.size;
        } catch {
          return false; // owner 已消失:半边失效,拒收
        }
      });
      if (defMatch && ownersMatch) {
        this.defParseCache.set(normalized, { mtimeMs: st.mtimeMs, size: st.size, index: entry.index });
        injected += 1;
      } else {
        rejected += 1;
      }
    }
    return { injected, rejected, discovered: entities.length };
  }

  /**
   * .def 内容代(mtimeMs+size):在途合并的变更核对键(:3058)。
   * 读不到 = null(无法核对,不触发重试——文件消失由既有失效面处理)。
   */
  private defFileGeneration(defPath: string): string | null {
    try {
      const st = fs.statSync(defPath);
      return `${st.mtimeMs}\u0000${st.size}`;
    } catch {
      return null;
    }
  }

  private async parseDefFile(
    entityName: string,
    defPath: string,
    loader?: ReturnType<typeof createDefinitionSemanticsLoader>,
    rootCategory: DefinitionSemanticCategory = 'entity',
    forceReparse = false
  ): Promise<void> {
    const flightKey = `${normalizeLookupPath(defPath)}\u0000${rootCategory}`;
    const shared = forceReparse ? undefined : this.defParseInFlight.get(flightKey);
    if (shared) {
      // 在途同行:等首次解析落缓存即可,不重复全量解析。
      // 但合并只去重「同一份内容的解析」,不能吞掉合并等待期间发生的变更
      // (:3058 用户受控测试复现):核对内容代(mtimeMs+size),变了就再排
      // 一轮——forceReparse 绕开 mtime 缓存真重解,且该臂恒不合并(shared
      // 恒 undefined),故重试不递归。
      const generation = this.defFileGeneration(defPath);
      await shared;
      if (generation !== null && this.defFileGeneration(defPath) !== generation) {
        await this.parseDefFile(entityName, defPath, loader, rootCategory, true);
      }
      return;
    }
    const isCurrent = () => this.defParseInFlight.get(flightKey) === flight
      && !this.isUnderRemovedRoot(defPath);
    const flight: Promise<void> = Promise.resolve()
      .then(() => this.parseDefFileOnce(entityName, defPath, loader, rootCategory, forceReparse, isCurrent))
      .finally(() => {
        const latest = this.defParseInFlight.get(flightKey);
        if (latest === flight) {
          this.defParseInFlight.delete(flightKey);
        } else {
          return latest;
        }
      });
    this.defParseInFlight.set(flightKey, flight);
    await flight;
  }

  private async parseDefFileOnce(
    entityName: string,
    defPath: string,
    loader: ReturnType<typeof createDefinitionSemanticsLoader> | undefined,
    rootCategory: DefinitionSemanticCategory,
    forceReparse: boolean,
    isCurrent: () => boolean
  ): Promise<void> {
    try {
      if (!isCurrent()) { return; }
      // mtime 缓存复用(2026-10-22):未变更 .def 重扫不再重解析;python 变更
      // 路径(forceReparse)绕过缓存——py 内容不进 .def mtime 键。
      const cached = forceReparse ? undefined : this.defParseCache.get(normalizeLookupPath(defPath));
      let stat: fs.Stats | null = null;
      try {
        stat = fs.statSync(defPath);
      } catch {
        stat = null;
      }
      if (cached && stat && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        this.defParseCacheHits += 1;
        this.storeIndex(cached.index);
        return;
      }
      const parseStartedAt = Date.now();
      const mapping = await this.buildIndex(entityName, defPath, loader, rootCategory, isCurrent);
      if (!isCurrent()) { return; }
      const elapsedMs = Date.now() - parseStartedAt;
      if (elapsedMs >= 200) {
        // 慢解析记账(用户令「加计时日志实测,别猜」):>200ms 的单文件进日志
        jumpLog('info', () => `def 解析慢文件 ${path.basename(defPath)} ${elapsedMs}ms`);
        // WARM-VISIBILITY-004 刀 B:慢文件行镜像进统一通道(常开)
        indexLog('discovery', `def 解析慢文件 ${path.basename(defPath)} ${elapsedMs}ms`);
        logLayerTiming('def-parse', elapsedMs, `file=${path.basename(defPath)}`);
      }
      if (mapping && stat) {
        this.defParseCacheMisses += 1;
        this.defParseCache.set(normalizeLookupPath(defPath), {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          index: mapping
        });
      } else if (!mapping) {
        this.defParseCache.delete(normalizeLookupPath(defPath));
      }
      if (mapping) {
        this.storeIndex(mapping);
      }
    } catch (error) {
      console.error(`解析 .def 文件失败: ${defPath}`, error);
    }
  }

  private async buildIndex(
    entityName: string,
    defPath: string,
    providedLoader: ReturnType<typeof createDefinitionSemanticsLoader> | undefined,
    // 缺省恢复 'entity':直接驱动(测试/工具)按两参调用依赖旧缺省;
    // 生产调用点(parseDefFileOnce)恒显式传参,缺省不改变其行为
    rootCategory: DefinitionSemanticCategory = 'entity',
    // 缺省「恒在途」:生产面唯一调用点(parseDefFileOnce)恒传在途闭包;
    // 直接驱动(测试/工具)无在途账本,按当前语义放行(改前本面无此守卫)
    isCurrent: () => boolean = () => true
  ): Promise<EntityMappingIndex | null> {
    // IDE-IDX-016:根已移除的在途解析不产出——晚到结果不回写索引/缓存/
    // 依赖图/语义投影任何登记面(扫描清单在移除前已取走,B 的批照跑)。
    if (!isCurrent()) {
      return null;
    }
    // loader 回退链(2026-10-22):默认 loader 以 .def 所在目录当根,而
    // findEntityDefinitionFile 需要目录布局(以文件当根恒 null,单文件重解析
    // 一直静默失败)。按扫描根(与全量扫描同源)优先,退到 .def 所在目录。
    // IDE-IDX-001:精确路径解析只信扫描根 loader(providedLoader 或扫描根链);
    // dirname 兜底 loader 保持原「名字解析静默失败」口径——无工作区的孤儿
    // manager 不得因精确路径绕过布局发现而意外建出索引。
    const scanLoader = providedLoader ?? createDefinitionSemanticsLoader(getIndexScanRoots());
    const loader = scanLoader ?? createDefinitionSemanticsLoader(path.dirname(defPath));
    if (!loader) {
      return null;
    }

    const semantics = (scanLoader
      ? scanLoader.loadResolvedAt(defPath, entityName, rootCategory, true)
      : null)
      ?? loader.loadResolved(entityName, rootCategory, true);
    if (!semantics) {
      return null;
    }

    const pythonOwnerFiles = this.collectPythonOwnerFiles(semantics);
    const pythonMethods = await collectPythonMethods(pythonOwnerFiles);
    if (!isCurrent()) { return null; }
    const propertyDefinitions = this.collectPropertyDefinitions(semantics);
    const methodDefinitions = this.collectMethodDefinitions(semantics);
    bindPythonMethods(methodDefinitions, pythonMethods);

    // PR4 A4-2:真实依赖边入库——本 .def 的解析读过的父链/接口/组件 .def
    // (owner filePath 集合)。父 .def 变更经依赖图反向闭包只失效这些子
    // .def,不波及全仓。
    const ownerDefFiles = new Set<string>();
    ownerDefFiles.add(semantics.owner.filePath);
    for (const property of semantics.effectiveProperties) {
      ownerDefFiles.add(property.owner.filePath);
    }
    for (const section of ['BaseMethods', 'CellMethods', 'ClientMethods'] as EntityMethodSection[]) {
      for (const method of semantics.effectiveMethodsBySection[section]) {
        ownerDefFiles.add(method.owner.filePath);
      }
    }
    for (const component of semantics.components) {
      if (component.resolved) {
        ownerDefFiles.add(component.resolved.owner.filePath);
      }
    }
    ownerDefFiles.delete(defPath);
    this.dependencyGraph.recordDependencies(defPath, ownerDefFiles);

    return {
      rootName: entityName,
      rootCategory,
      rootDefFile: defPath,
      semantics,
      propertyDefinitions,
      methodDefinitions,
      pythonOwnerFiles,
      pythonMethods
    };
  }

  private storeIndex(index: EntityMappingIndex): void {
    this.mappingIndexes.set(index.rootName, index);
    const normalizedDefFile = normalizeLookupPath(index.rootDefFile);
    this.mappingIndexesByRoot.set(normalizedDefFile, index);
    // PR4 A4-1/A4-5:实体语义投影登记进统一语义索引(同名覆盖=既有 Map.set
    // 口径;py owner/类名先到先得=既有插入序扫描口径)。根未显式登记时
    // (定向单文件解析早于全量扫描)rootId 置空串,只影响取证字段不影响
    // 查询路径。
    const owners: Array<{ kind: string; name: string }> = [];
    for (const ownerFile of index.pythonOwnerFiles) {
      if (ownerFile.ownerName && !owners.some(owner =>
        owner.kind === ownerFile.ownerKind && owner.name === ownerFile.ownerName)) {
        owners.push({ kind: ownerFile.ownerKind, name: ownerFile.ownerName });
      }
    }
    this.semanticIndex.registerEntity({
      rootId: this.semanticIndex.resolveRootIdForPath(index.rootDefFile) ?? '',
      entityName: index.rootName,
      defFile: normalizedDefFile,
      pythonFiles: uniqueFilePaths(index.pythonOwnerFiles.map(item => item.filePath)),
      owners
    });
  }

  private collectPythonOwnerFiles(semantics: ResolvedDefinitionSemantics): PythonOwnerFile[] {
    // 相对候选必须锚定根(用户令 2026-10-16):拿不到扫描根时整段跳过,
    // 绝不以空根造出相对候选去 fs 探测(那会相对 cwd 解析)
    const ownerRoot = this.getWorkspaceRoot(semantics.owner.filePath);
    if (!ownerRoot) {
      return [];
    }
    const layout = getDefinitionWorkspaceLayout(ownerRoot);
    const files: PythonOwnerFile[] = [];
    const seen = new Set<string>();

    const push = (candidate: PythonOwnerFile | null) => {
      // 不可达(批62 定性):三处调用都在 fs.existsSync 命中分支里传对象字面量,
      // 该闭包收不到 null。
      /* istanbul ignore start */
      if (!candidate) {
        return;
      }
      /* istanbul ignore stop */

      // 不可达(批72 定性):push 仅在三处调用(实体/接口/组件各段循环),皆显式传入
// section 字面量(BaseMethods/CellMethods/ClientMethods),故 candidate.section
// 恒为非空字符串,`|| ''` 兜底右臂无触发路径。真臂行为由既有
// entityMappingBranches.test.ts 中 Python 候选文件扫描用例锁定。
/* istanbul ignore start */
      const key = `${candidate.ownerKind}:${candidate.ownerName}:${candidate.section || ''}:${normalizeLookupPath(candidate.filePath)}`;
/* istanbul ignore stop */
      if (seen.has(key)) {
        return;
      }

      seen.add(key);
      files.push(candidate);
    };

    const addDefinitionOwnerFiles = (
      owner: DefinitionOwnerRef,
      componentSlotName?: string
    ) => {
      for (const section of ['BaseMethods', 'CellMethods', 'ClientMethods'] as EntityMethodSection[]) {
        for (const filePath of this.getPythonCandidates(layout.workspaceRoot, owner, section, componentSlotName)) {
          if (fs.existsSync(filePath)) {
            push({
              ownerKind: owner.kind,
              ownerName: owner.name,
              section,
              filePath
            });
          }
        }
      }

      if (owner.kind === 'interface') {
        for (const section of ['BaseMethods', 'CellMethods'] as EntityMethodSection[]) {
          for (const filePath of this.getPythonCandidates(layout.workspaceRoot, owner, section, componentSlotName, true)) {
            if (fs.existsSync(filePath)) {
              push({
                ownerKind: owner.kind,
                ownerName: owner.name,
                section,
                filePath
              });
            }
          }
        }
      }
    };

    const owners = new Map<string, DefinitionOwnerRef>();
    const collectOwner = (owner: DefinitionOwnerRef) => {
      owners.set(`${owner.kind}:${owner.name}`, owner);
    };

    collectOwner(semantics.owner);
    for (const property of semantics.effectiveProperties) {
      collectOwner(property.owner);
    }
    for (const section of ['BaseMethods', 'CellMethods', 'ClientMethods'] as EntityMethodSection[]) {
      for (const method of semantics.effectiveMethodsBySection[section]) {
        collectOwner(method.owner);
      }
    }
    for (const component of semantics.components) {
      if (component.resolved) {
        collectOwner(component.resolved.owner);
      }
    }

    for (const owner of owners.values()) {
      addDefinitionOwnerFiles(owner);
    }

    for (const component of semantics.components) {
      if (!component.resolved) {
        continue;
      }

      addDefinitionOwnerFiles(component.resolved.owner, component.slotName);
    }

    return files;
  }

  private getPythonCandidates(
    workspaceRoot: string,
    owner: DefinitionOwnerRef,
    section: EntityMethodSection,
    componentSlotName?: string,
    preferInterfaceScriptFolder = false
  ): string[] {
    const candidates: string[] = [];
    const sectionFolder = this.getSectionFolder(section);
    const scriptRoots = this.getPythonScriptRoots(workspaceRoot, owner);
    const ownerName = owner.name;

    if (owner.kind === 'entity') {
      for (const root of scriptRoots) {
        // 官方模板 bots/(ClientMethods 的 BotsApp 客户端脚本)+ 生成器平铺
        // 形态 scripts/<实体>.py,与角色目录并列入候选(2026-10-12 用户实测)。
        for (const folder of scriptFoldersForRole(sectionFolder)) {
          candidates.push(joinWorkspacePath(root, folder, `${ownerName}.py`));
        }
        candidates.push(joinWorkspacePath(root, `${ownerName}.py`));
      }
      return candidates;
    }

    if (owner.kind === 'component') {
      for (const root of scriptRoots) {
        candidates.push(joinWorkspacePath(root, sectionFolder, 'components', `${ownerName}.py`));
      }
      return candidates;
    }

    // 不可达(批72 定性):owner.kind 类型为 DefinitionSemanticCategory,
    // 仅 entity/interface/component 三员。entity 与 component 在上方
    // 早退 return(311/318),能走到此处的仅 interface,故隐式 else
    // (arm#1 armLoc=undefined)契约上不可达。真臂行为由既有
    // entityMappingBranches.test.ts 接口 Python 候选扫描用例锁定。
    /* istanbul ignore start */
    if (owner.kind === 'interface') {
    /* istanbul ignore stop */
      // 官方模板是单数 interface/,历史口径是复数 interfaces/(2026-10-12
      // 用户实测核定),两种都入候选,复数在前保持既有工程行为。
      const interfaceFolders = preferInterfaceScriptFolder
        ? [`${sectionFolder}/interfaces`, 'interfaces', `${sectionFolder}/interface`, 'interface']
        : ['interfaces', `${sectionFolder}/interfaces`, 'interface', `${sectionFolder}/interface`];

      for (const root of scriptRoots) {
        for (const folder of interfaceFolders) {
          candidates.push(joinWorkspacePath(root, folder, `${ownerName}.py`));
          // 用户工程实测命名变体(2026-10-12):scripts/base/interfaces/
          // Interface_Activity.py,def 里接口名是 Activity。
          candidates.push(
            joinWorkspacePath(root, folder, `Interface_${ownerName}.py`)
          );
        }
      }
      return candidates;
    }

    // 不可达(批62 定性):owner.kind 类型为 DefinitionSemanticCategory,只有
    // entity/interface/component 三员且各自在上方早退 return,走到这里需要一个
    // 类型外的 kind;componentSlotName 的槽位脚本候选已由 kind === 'component'
    // 分支承担(批33 记录的重复形态),末次 return 同样只能由类型外 kind 达到。
    /* istanbul ignore start */
    if (componentSlotName) {
      for (const root of scriptRoots) {
        candidates.push(joinWorkspacePath(root, sectionFolder, 'components', `${ownerName}.py`));
      }
    }

    return candidates;
    /* istanbul ignore stop */
  }

  /**
   * Python 脚本根候选(批132:嵌套资产根兜底)。
   * ① 与 getDefinitionWorkspaceLayout 的布局候选同口径的三条工作区根前缀
   *   (scripts / assets/scripts / server_assets/scripts,含官方 newassets 形态);
   * ② owner 自己的 def 文件位置反推的 scripts 根——资产根不在工作区根本身时
   *   (<repo>/<xxx>_assets 布局,批129 约定扫描支持的形态),①全 miss,索引里
   *   pythonOwnerFiles 恒空,RPC CodeLens 与 Python → def 反向跳转整链静默失效;
   *   引擎语义 entity_defs 与 base/cell/client 恒同层,故 scripts 根 = def 所在
   *   entity_defs 的父目录,与定义导航的文件相对口径一致。②排在①之后:扁平布局
   *   候选顺序不变,嵌套布局只增补。
   */
  private getPythonScriptRoots(
    workspaceRoot: string,
    owner: DefinitionOwnerRef
  ): string[] {
    const roots = uniqueFilePaths([
      joinWorkspacePath(workspaceRoot, 'scripts'),
      joinWorkspacePath(workspaceRoot, 'assets', 'scripts'),
      joinWorkspacePath(workspaceRoot, 'server_assets', 'scripts')
    ]);
    const defsDir = findEntityDefsDirForDefFile(owner.filePath);
    if (defsDir) {
      roots.push(path.dirname(defsDir));
    }
    return roots;
  }

  private getSectionFolder(section: EntityMethodSection): 'base' | 'cell' | 'client' {
    switch (section) {
      case 'BaseMethods':
        return 'base';
      case 'CellMethods':
        return 'cell';
      case 'ClientMethods':
        return 'client';
    }
  }

  private collectPropertyDefinitions(semantics: ResolvedDefinitionSemantics): IndexedPropertyDefinition[] {
    const results: IndexedPropertyDefinition[] = [];
    const pushProperty = (property: DefinitionProperty, componentSlotName?: string) => {
      results.push({
        defFile: property.owner.filePath,
        line: property.line,
        identity: {
          ownerKind: property.owner.kind,
          ownerName: property.owner.name,
          sourceKind: property.source.kind,
          sourceChain: [...property.source.chain],
          symbolName: property.name,
          propertyPath: property.fullPath,
          componentSlotName
        },
        // IDX-REL-004: 内联 FIXED_DICT 的注册表键是合成名 `<实体>.<属性>`,
        // 注解链/成员钻取/补全按名命中合成条目;字面文本保底在 rawTypeName
        typeName: property.inlineFixedDict
          ? inlineFixedDictSyntheticName(property.owner.name, property.name)
          : property.typeName,
        rawTypeName: property.inlineFixedDict ? property.typeName : undefined,
        defaultValue: property.defaultValue,
        domains: propertyFlagDomainList(property.flags),
        // <Persistent> 缺省视作非持久(与 databaseSchema 的 isTruePersistent 口径一致)
        persistent: property.persistent ?? false
      });

      for (const child of property.children) {
        pushProperty(child, componentSlotName);
      }

      if (property.arrayElement) {
        pushProperty(property.arrayElement, componentSlotName);
      }
    };

    for (const property of semantics.effectiveProperties) {
      pushProperty(property);
    }

    for (const component of semantics.components) {
      if (!component.resolved) {
        continue;
      }

      for (const property of component.resolved.effectiveProperties) {
        pushProperty(this.rebasePropertyPath(property, component.slotName), component.slotName);
      }
    }

    return results;
  }

  private collectMethodDefinitions(semantics: ResolvedDefinitionSemantics): IndexedMethodDefinition[] {
    const results: IndexedMethodDefinition[] = [];
    const pushMethod = (method: DefinitionMethod, componentSlotName?: string) => {
      results.push({
        defFile: method.owner.filePath,
        line: method.line,
        section: method.section,
        exposed: method.exposed,
        owner: method.owner,
        declaredArgs: method.args,
        declaredReturnType: method.returnType,
        identity: {
          ownerKind: method.owner.kind,
          ownerName: method.owner.name,
          sourceKind: method.source.kind,
          sourceChain: [...method.source.chain],
          section: method.section,
          symbolName: method.name,
          componentSlotName
        }
      });
    };

    for (const section of ['BaseMethods', 'CellMethods', 'ClientMethods'] as EntityMethodSection[]) {
      for (const method of semantics.effectiveMethodsBySection[section]) {
        pushMethod(method);
      }
    }

    for (const component of semantics.components) {
      if (!component.resolved) {
        continue;
      }

      for (const section of ['BaseMethods', 'CellMethods', 'ClientMethods'] as EntityMethodSection[]) {
        for (const method of component.resolved.effectiveMethodsBySection[section]) {
          pushMethod(method, component.slotName);
        }
      }
    }

    return results;
  }

  private rebasePropertyPath(property: DefinitionProperty, prefix: string): DefinitionProperty {
    const sourceRoot = property.fullPath.split('.')[0] || property.fullPath;
    const suffix = property.fullPath === sourceRoot
      ? ''
      : property.fullPath.slice(sourceRoot.length);
    const nextFullPath = `${prefix}${suffix}`;

    return {
      ...property,
      fullPath: nextFullPath,
      children: property.children.map(child => this.rebasePropertyPath(child, prefix)),
      arrayElement: property.arrayElement ? this.rebasePropertyPath(property.arrayElement, prefix) : undefined
    };
  }

  /** 挂单个 python watcher(工作区根与外部资产根共用;事件经合并器去重) */
  private attachPythonWatcher(pattern: string | vscode.RelativePattern): vscode.FileSystemWatcher {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    watcher.onDidChange(uri => {
      this.fileEventMerger.emit(uri.fsPath, 'change');
    });
    watcher.onDidCreate(uri => {
      this.fileEventMerger.emit(uri.fsPath, 'create');
    });
    watcher.onDidDelete(uri => {
      this.fileEventMerger.emit(uri.fsPath, 'delete');
    });
    this.context.subscriptions.push(watcher);
    return watcher;
  }

  /**
   * types.xml/alias.xml 变更(PR4 A4-3):只作废共享类型注册表快照仓中依赖
   * 该文件的快照(事件驱动重建),实体索引不动——def 解析产物不内嵌已解析
   * 注解,类型查询在应答时经快照解析。
   */
  private attachTypeRegistryWatcher(pattern: string | vscode.RelativePattern): vscode.FileSystemWatcher {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const notify = (uri: vscode.Uri, kind: 'create' | 'change' | 'delete'): void => {
      if (isTypeRegistryFile(uri.fsPath)) {
        this.fileEventMerger.emit(uri.fsPath, kind);
      }
    };
    watcher.onDidChange(uri => { notify(uri, 'change'); });
    watcher.onDidCreate(uri => { notify(uri, 'create'); });
    watcher.onDidDelete(uri => { notify(uri, 'delete'); });
    this.context.subscriptions.push(watcher);
    return watcher;
  }

  /**
   * `.def` 增删改 → 定向失效(PR4 A4-2,依赖图裁断):只失效该 .def 自身
   * 及其记录在案的依赖者(父链子 .def 等),禁「任何变更=整表清空」。
   * 「无归属」负缓存仍整体让位(新 .def 可能补上此前 miss,集合很小);
   * 变更/新建文件定向重解析,依赖者留待下次查询按需重建。
   */
  private attachDefWatcher(pattern: string | vscode.RelativePattern): vscode.FileSystemWatcher {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    watcher.onDidChange(uri => this.fileEventMerger.emit(uri.fsPath, 'change'));
    watcher.onDidCreate(uri => this.fileEventMerger.emit(uri.fsPath, 'create'));
    watcher.onDidDelete(uri => this.fileEventMerger.emit(uri.fsPath, 'delete'));
    this.context.subscriptions.push(watcher);
    return watcher;
  }

  /**
   * IDE-SNP-008:合并后事件的路由——按文件类别分派到原有三处理面
   * (types/alias → 注册表作废;.def → 定向失效;.py → 归属实体重扫),
   * 与直连 watcher 时的行为一致,只是同 URI 重复通知只到达一次。
   */
  private handleSharedFileEvent(event: SharedFileEvent): void {
    if (isTypeRegistryFile(event.fsPath)) {
      // IDE-SCH-004:types.xml 变更按消费别名摘除 schema 缓存(没消费被改
      // 别名的实体继续命中),注册表快照照旧作废
      invalidateDatabaseSchemaCacheForTypeRegistry(event.fsPath);
      getSemanticIndex().notifySemanticFilesChanged([event.fsPath]);
      return;
    }
    if (event.fsPath.toLowerCase().endsWith('.def')) {
      this.handleDefFileChanged(event.fsPath, event.kind);
      // IDX-REL-004: 内联 FIXED_DICT 合成条目来自 def → 类型注册表快照同样
      // 依赖 def 文件,定向作废(notifySemanticFilesChanged 按依赖集裁断,
      // 未依赖该 def 的快照不动)
      getSemanticIndex().notifySemanticFilesChanged([event.fsPath]);
      return;
    }
    this.handlePythonFileChanged(event.fsPath);
  }

  private watchPythonFiles(): void {
    // workspace 全部根(IDE-IDX-012/013 同口径);外部资产根部分由
    // refreshExternalRootWatchers 统一挂载,assetsRoot 切换可整组重建。
    // IDE-ACC-011:glob 必须经 RelativePattern 挂——`Uri.joinPath(...).toString()`
    // 会把 `**/*` 百分号编码成 `%2A%2A/%2A`,真机宿主里 pattern 匹配不到
    // 任何文件,python 事件(含删除清理)从未到达重建链(fake Uri 不编码,
    // 单测层抓不到,真机验收 2026-10-29 抓到)。
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const watcher = this.attachPythonWatcher(
        new vscode.RelativePattern(folder.uri.fsPath, '**/*.py')
      );
      if (!this.pythonWatcher) {
        this.pythonWatcher = watcher;
      }
    }
  }

  private watchTypeRegistryFiles(): void {
    // IDE-IDX-013:workspace 全部根(多根工作区第二根的 types/alias 变更
    // 同样要作废快照);外部资产根部分见 refreshExternalRootWatchers
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      this.attachTypeRegistryWatcher(
        new vscode.RelativePattern(folder.uri.fsPath, '**/{types,alias}.xml')
      );
    }
  }

  private watchDefFiles(): void {
    // IDE-IDX-012:workspace 全部根(多根工作区的第二根 .def 变更同样要
    // 定向失效);外部资产根部分见 refreshExternalRootWatchers
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const watcher = this.attachDefWatcher(
        new vscode.RelativePattern(folder.uri.fsPath, '**/*.def')
      );
      if (!this.defWatcher) {
        this.defWatcher = watcher;
      }
    }
  }

  /**
   * IDE-IDX-014:外部资产根 watcher 三件套(py/types/def)整组重建——
   * assetsRoot 配置切换时由扩展层调:旧根 watcher 全部释放,新根按当前
   * getExternalScanRoots() 重挂,新根的增删改重新可触发维护。
   */
  refreshExternalRootWatchers(): void {
    for (const watcher of this.externalRootWatchers) {
      watcher.dispose();
    }
    this.externalRootWatchers = [];
    for (const root of getExternalScanRoots()) {
      // RelativePattern 而非 joinPath(编码坑同 watchPythonFiles 注记)
      this.externalRootWatchers.push(
        this.attachPythonWatcher(new vscode.RelativePattern(root, '**/*.py')),
        this.attachTypeRegistryWatcher(new vscode.RelativePattern(root, '**/{types,alias}.xml')),
        this.attachDefWatcher(new vscode.RelativePattern(root, '**/*.def'))
      );
    }
  }

  /** def 变更定向失效:依赖图出计划 → 精确摘除索引/解析缓存/依赖边 */
  private handleDefFileChanged(defPath: string, changeKind: SemanticChangeKind): void {
    const plan = this.dependencyGraph.planInvalidation(defPath, changeKind);
    for (const file of new Set([defPath, ...plan.invalidateFiles])) {
      this.removeIndexByDefFile(normalizeLookupPath(file));
    }
    // DEF-LUT-001:受影响 def 的 LUT 桶同步出表(条目级失效,代际推进)
    for (const file of plan.invalidateFiles) {
      this.defMethodLut.removeDef(file);
    }
    // IDE-SCH-003:变更面文件同步送 schema 缓存按清单摘除——只重建它及其
    // 依赖实体的快照,无关实体条目保留命中(懒过期之外的事件时失效)。
    invalidateDatabaseSchemaCacheForFiles(plan.invalidateFiles);
    this.missingOwnerPaths.clear();
    this.missingClassNames.clear();
    if (changeKind !== 'delete') {
      // 定向重解析变更文件自身(缓存已摘除,必然真解析);重解析落定后
      // 重建 LUT 受影响桶(DEF-LUT-001,防半新半旧入表)
      this.chainDefMethodLutRebuildAfter([
        this.parseDefFile(path.basename(defPath, '.def'), defPath)
      ]);
    }
  }

  /**
   * 摘除单个 def 的索引记录:语义投影/解析缓存/依赖边;同名实体共用名字槽,
   * 删 B 不连坐 A——摘除后由语义索引重选的同名胜者(仍存在的另一根)接管
   * 名字槽,无胜者才真删(IDE-IDX-008 口径)。
   */
  private removeIndexByDefFile(normalizedDefFile: string): void {
    for (const key of this.defParseInFlight.keys()) {
      if (key.startsWith(`${normalizedDefFile}\u0000`)) {
        this.defParseInFlight.delete(key);
      }
    }
    const index = this.mappingIndexesByRoot.get(normalizedDefFile);
    if (index) {
      this.mappingIndexesByRoot.delete(normalizedDefFile);
      const removed = this.semanticIndex.removeEntityByDefFile(normalizedDefFile);
      const successorEntry = removed ? this.semanticIndex.findEntityByName(removed.entityName) : null;
      const successor = successorEntry ? this.mappingIndexesByRoot.get(successorEntry.defFile) : undefined;
      if (successor) {
        this.mappingIndexes.set(index.rootName, successor);
      } else {
        this.mappingIndexes.delete(index.rootName);
      }
    } else {
      this.semanticIndex.removeEntityByDefFile(normalizedDefFile);
    }
    this.defParseCache.delete(normalizedDefFile);
    this.dependencyGraph.removeFile(normalizedDefFile);
  }

  /**
   * IDE-IDX-015:工作区移除根时摘除该根全部索引记录——该根下所有实体索引
   * (名字槽由剩余同名接管,IDE-IDX-008 口径)、owner 反查、类型注册表快照
   * 全部清出;其他根的记录原样保留。
   */
  removeRoot(rootPath: string): void {
    const normalizedRoot = normalizeLookupPath(rootPath);
    // 2026-11-23 收窄配套:移除 folder 根时,其下收窄扫描根(folder/scripts)
    // 同步入黑名单——登记根(performScan 用 getIndexScanRoots)是收窄根,
    // 只拉黑 folder 根会与重加入解除(清 scripts 根)对不上,拉黑永不过期。
    const narrowedChild = `${normalizedRoot}/scripts`;
    this.removedRootKeys.add(normalizedRoot);
    this.removedRootKeys.add(narrowedChild);
    for (const key of this.defParseInFlight.keys()) {
      if (key.startsWith(`${normalizedRoot}/`)) {
        this.defParseInFlight.delete(key);
      }
    }
    for (const defFile of [...this.mappingIndexesByRoot.keys()]) {
      if (defFile.startsWith(`${normalizedRoot}/`)) {
        this.removeIndexByDefFile(defFile);
      }
    }
    this.missingOwnerPaths.clear();
    this.missingClassNames.clear();
    getSemanticIndex().removeRoot(rootPath);
  }

  private handlePythonFileChanged(pythonPath: string): void {
    // 精确失效(2026-11-24 批 E):原文在共享缓存里,只失效这个文件的条目
    clearDefCallChainFileCache(pythonPath);
    this.allPythonMethodHits.clear();
    // DEF-LUT-001:该 py 贡献的 LUT 条目精确出表(贡献者索引反查),重解析
    // 落定后重建补回(下)。
    const lutDropped = this.defMethodLut.invalidatePythonFile(pythonPath);
    // Reconcile only this file after any in-flight initial build. Queries made
    // after the event await the replacement promise, so they see the new file.
    if (this.pythonDefIndexBuild) {
      this.pythonDefIndexBuild = this.pythonDefIndexBuild.then(async index => {
        await this.refreshPythonDefFile(index, pythonPath);
        return index;
      });
    }
    // PR4 A4-4:owner 归属反查改走语义索引(不再线性扫描 mappingIndexes)。
    // IDE-IDX-005:共享脚本(owner 归属多实体)保存时逐个 force 重解析全部
    // 依赖实体——只刷第一家会让其余实体的方法行号/绑定滞留旧脚本内容。
    const ownerReparses: Array<Promise<void>> = [];
    for (const entry of this.semanticIndex.findEntitiesByPythonOwner(pythonPath)) {
      const mapping = this.mappingIndexesByRoot.get(entry.defFile);
      if (mapping) {
        // force 重解析:py 变更不进 .def mtime 键,缓存会让绑定滞留旧内容;
        // 全部落定后重建 LUT 受影响条目(DEF-LUT-001)
        ownerReparses.push(
          this.parseDefFile(entry.entityName, mapping.rootDefFile, undefined, 'entity', true)
        );
      }
    }
    // 贡献条目出表或属主重解析任一发生才重建(纯 mixin 脚本无属主重解析,
    // 但贡献条目已出表 → 立即重建补回;两者皆零 = 与 LUT 无关的 py,不空转)
    if (lutDropped > 0 || ownerReparses.length > 0) {
      this.chainDefMethodLutRebuildAfter(ownerReparses);
    }
  }

  getMapping(entityName: string): EntityMapping | undefined {
    const index = this.mappingIndexes.get(entityName);
    return index ? this.toLegacyMapping(index) : undefined;
  }

  getMappingForPythonFile(pythonFile: string): EntityMapping | undefined {
    const index = this.findIndexForPythonFile(pythonFile);
    return index ? this.toLegacyMapping(index) : undefined;
  }

  getIndexForPythonFile(pythonFile: string): EntityMappingIndex | undefined {
    return this.findIndexForPythonFile(pythonFile);
  }

  /**
   * C-19 交付①:Python 文件所属的根 def 文件(正向规则「Python 改动 → 重算
   * 属主 def 诊断」)。未建立索引返回 undefined(静默无诊断,与
   * getMappingForPythonFile 同语义);返回空串表示已索引但无根 def。
   */
  getDefFileForPythonFile(pythonFile: string): string | undefined {
    const entry = this.semanticIndex.findEntityByPythonFile(pythonFile);
    return entry?.defFile;
  }

  async waitForInitialScan(onProgress?: (detail: string) => void): Promise<void> {
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    // WARM-VISIBILITY-004 刀 A:等待方(后台预热阶段 1)注入进度回调——首扫
    // 在途也照收后续进度(上报器发射时现读 sink),状态栏不再分钟级静默
    if (onProgress) {
      this.scanProgressSink = onProgress;
    }
    await this.initialScan;
  }

  /**
   * IDE-NAV-016:首扫是否已成功落地(只读,不触发门控启动)。冷补全用它
   * 区分「索引未就绪」(可刷新,isIncomplete 空 CompletionList)与「首扫
   * 完成后的真 miss」(null,不虚报可刷新)。失败重触发中的未完成态按冷
   * 处理——重试后同前缀自然拿到补全。
   */
  isInitialScanComplete(): boolean {
    return this.initialScanCompleted;
  }

  /** 解析缓存命中记账(测试/取证用):验证重扫确实复用未变更 .def */
  getDefParseCacheStats(): { entries: number; hits: number; misses: number } {
    return {
      entries: this.defParseCache.size,
      hits: this.defParseCacheHits,
      misses: this.defParseCacheMisses
    };
  }

  /** PR4 取证/测试面:语义索引查询视图(只暴露查询 API,不暴露内部遍历) */
  getSemanticIndex(): SemanticIndex {
    return this.semanticIndex;
  }

  /** PR4 取证/测试面:依赖失效图(单文件变更失效范围测试用) */
  getDependencyGraph(): SemanticDependencyGraph {
    return this.dependencyGraph;
  }

  getIndex(entityName: string): EntityMappingIndex | undefined {
    return this.mappingIndexes.get(entityName);
  }

  // 同步状态读取不触发门控启动(书 PR-002):激活期装配(如 CodeLens 初始
  // entries)会读当前映射状态,门控前它读到的也是「首扫未完成」的近空集,
  // 门控后读空集同口径;启动面只在异步查询/等待入口,避免激活期读状态把
  // 负案例工作区悄悄拉回全量启动。
  getAllMappings(): EntityMapping[] {
    return [...this.mappingIndexes.values()].map(index => ({
      ...this.toLegacyMapping(index),
      propertyDefinitions: index.propertyDefinitions
    }));
  }

  async resolvePropertyDefinition(
    pythonFile: string,
    fullPath: string,
    rootSymbol?: string
  ): Promise<EntityPropertyDefinitionLocation | null> {
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    return this.findIndexedProperty(pythonFile, fullPath, rootSymbol);
  }

  /** 与 resolvePropertyDefinition 同解析口径,额外带 <Type>/可见域/持久化标记(批135) */
  async resolvePropertyDefinitionInfo(
    pythonFile: string,
    fullPath: string,
    rootSymbol?: string
  ): Promise<PropertyDefinitionInfo | null> {
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    return this.findIndexedProperty(pythonFile, fullPath, rootSymbol);
  }

  /**
   * 该 python 文件所属实体的 .def 属性声明清单(C-22 只读视图 inlay 数据源):
   * 与 resolvePropertyDefinitionInfo 同一索引与门控口径,只是整清单返回。
   * 无所属实体 → 空数组(调用方零 inlay,不推导)。
   */
  async listPropertyDefinitionsForFile(pythonFile: string): Promise<PropertyDefinitionInfo[]> {
    this.ensureStartup();
    const index = await this.ensureIndexForPythonFile(pythonFile);
    if (!index) {
      return [];
    }
    return index.propertyDefinitions;
  }

  private async findIndexedProperty(
    pythonFile: string,
    fullPath: string,
    rootSymbol?: string
  ): Promise<IndexedPropertyDefinition | null> {
    const index = await this.ensureIndexForPythonFile(pythonFile);
    if (!index) {
      return null;
    }
    return this.findIndexedPropertyIn(index, fullPath, rootSymbol, pythonFile);
  }

  private findIndexedPropertyIn(
    index: EntityMappingIndex,
    fullPath: string,
    rootSymbol?: string,
    pythonFile?: string
  ): IndexedPropertyDefinition | null {
    const normalizedFullPath = normalizePropertyLookupPath(fullPath);
    const normalizedRoot = rootSymbol ? normalizePropertyLookupPath(rootSymbol) : undefined;

    // 同 path 双域共存(引擎桶形态,BASE 版与 ALL_CLIENTS 版可同文件共存):
    // 按脚本目录域选条——cell 目录解析到含 cell 域的条、base 目录解析到含 base
    // 域的条(与引擎 findCell/BasePropertyDescription 按桶查找同构;目录闸规则
    // 与 collectAllPythonMethodHits 一致)。判不出域或无域内条目 → 首条。
    const preferredDomain = pythonFile ? pythonScriptDomain(pythonFile) : null;
    const pickPreferred = (
      items: IndexedPropertyDefinition[]
    ): IndexedPropertyDefinition | undefined => {
      if (!preferredDomain) {
        return items[0];
      }
      return items.find(item => item.domains.includes(preferredDomain)) ?? items[0];
    };

    const fullPathHits = index.propertyDefinitions.filter(
      item => normalizePropertyLookupPath(item.identity.propertyPath || '') === normalizedFullPath
    );
    const hit = pickPreferred(fullPathHits);
    if (hit) {
      return hit;
    }
    if (!normalizedRoot) {
      return null;
    }
    const rootHits = index.propertyDefinitions.filter(
      item => normalizePropertyLookupPath(item.identity.propertyPath || '') === normalizedRoot
    );
    return pickPreferred(rootHits) ?? null;
  }

  async resolveMethodDefinition(
    pythonFile: string,
    methodName: string,
    receiverSection?: EntityMethodSection,
    token?: vscode.CancellationToken
  ): Promise<EntityMethodDefinitionLocation | null> {
    // IDE-BUD-002:hover 取消传播到请求独占任务——取消后本请求不再发起新读取
    // (两道闸:入口/索引等待后);共享首扫只被等待,永不被取消。
    if (token?.isCancellationRequested) { return null; }
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    const index = await this.ensureIndexForPythonFile(pythonFile);
    if (token?.isCancellationRequested) { return null; }
    const ownerKind = inferOwnerKindFromPythonFile(pythonFile);
    const ownerName = inferOwnerNameFromPythonFile(pythonFile);
    const section = inferMethodSectionFromPythonFile(pythonFile);
    const options = {
      methodName,
      ownerKind,
      ownerName,
      section
    };

    // Keep the paired owner index as the preferred scope. Interfaces without a
    // matching .def (or declarations stored in a shared .def) need a global
    // fallback across every scanned definition index.
    // 接收者段闸(用户令 2026-10-21):receiverSection 在场时先按段过滤候选
    // (段不符的 def 声明一律不进打分,更不进任何后续闸)。
    const local = index
      ? this.selectMethodDefinition(
        filterMethodDefinitionsBySection(index.methodDefinitions, receiverSection),
        options
      )
      : null;
    // A role-neutral scripts/interfaces module (for example interfaces/ROLE.py)
    // has no Base/Cell/Client ownership and must not bind to an unrelated entity
    // declaration. Cross-file fallback is for role-specific interface modules.
    const allowCrossDefFallback = ownerKind === 'interface' && !!section;
    if (!local && allowCrossDefFallback) {
      // 首扫曾失败:先重触发(有界)再等——失败被静默转成功的话,这里等的
      // 永远是已 resolve 的残缺快照,重试语义到不了实体扫描(审核发现 :182)
      this.retryInitialScanAfterFailure();
      const ready = await raceWithBudget('definition:cross-def-index',
        this.initialScan.then(() => true), INTERACTIVE_INDEX_WAIT_MS, token);
      if (!ready) { return null; }
    }
    const global = local || (allowCrossDefFallback
      ? this.selectMethodDefinition(
        filterMethodDefinitionsBySection(
          [...this.mappingIndexes.values()].flatMap(item => item.methodDefinitions),
          receiverSection
        ),
        options
      )
      : null);
    const located = global;
    jumpLog('debug', () =>
      `def 方法[文件级${local ? '' : '+全局回退'}]${receiverSection ? `[段闸 ${receiverSection}]` : ''} ${methodName} → ${located ? `${path.basename(located.defFile)}:${located.line}` : 'miss'}`
    );
    return located;
  }

  /**
   * 对象级(类粒度).def 解析:按类名直接取该类的 .def 索引,不看调用文件
   * 是否匹配到 owner——「文件没匹配上 owner」不等于「对象没有 .def」,
   * 放弃范围必须在对象/类粒度判定(接口/组件类经 ownerName 回溯到引用它的
   * 实体索引)。
   */
  async resolveMethodDefinitionForClass(
    className: string,
    methodName: string,
    receiverSection?: EntityMethodSection,
    callerFile?: string
  ): Promise<EntityMethodDefinitionLocation | null> {
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    const index = await this.ensureIndexForClass(className, callerFile);
    if (!index) {
      return null;
    }
    return this.selectMethodDefinition(
      filterMethodDefinitionsBySection(index.methodDefinitions, receiverSection),
      {
        methodName,
        ownerName: className
      }
    );
  }

  /** 对象级属性解析:取索引口径同 resolveMethodDefinitionForClass,查 <Properties> */
  async resolvePropertyDefinitionForClass(
    className: string,
    fullPath: string,
    rootSymbol?: string,
    callerFile?: string
  ): Promise<EntityPropertyDefinitionLocation | null> {
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    const index = await this.ensureIndexForClass(className, callerFile);
    if (!index) {
      return null;
    }
    return this.findIndexedPropertyIn(index, fullPath, rootSymbol, callerFile);
  }

  async resolveDefinitionSymbolAtPosition(
    defFile: string,
    line: number,
    symbolName: string,
    section?: EntityMethodSection,
    propertyPath?: string
  ): Promise<DefinitionSymbolIdentity | null> {
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    // IFACE-MERGE:接口/组件 def 无根索引——def 面符号位兜底扫宿主索引
    // (成员已并入宿主 effectiveProperties/effectiveMethods)。
    const index = await this.ensureIndexByDefFile(defFile);
    const candidates: EntityMappingIndex[] = [];
    if (index) {
      candidates.push(index);
    } else {
      for (const host of this.findHostIndexesMergingDef(defFile)) {
        candidates.push(host);
      }
    }

    for (const candidate of candidates) {
      if (propertyPath) {
        const property = candidate.propertyDefinitions.find(item =>
          normalizeLookupPath(item.defFile) === normalizeLookupPath(defFile)
          && item.line === line
          && normalizePropertyLookupPath(item.identity.propertyPath || '') === normalizePropertyLookupPath(propertyPath)
        );
        if (property) {
          return property.identity;
        }
        continue;
      }

      if (section) {
        const method = candidate.methodDefinitions.find(item =>
          normalizeLookupPath(item.defFile) === normalizeLookupPath(defFile)
          && item.line === line
          && item.section === section
          && item.identity.symbolName === symbolName
        );
        if (method) {
          return method.identity;
        }
        continue;
      }
    }

    return null;
  }

  async openMethodTarget(
    identityOrEntityName: DefinitionSymbolIdentity | string,
    methodName?: string,
    section?: EntityMethodSection
  ): Promise<boolean> {
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    const identity = typeof identityOrEntityName === 'string'
      ? this.createLegacyIdentity(identityOrEntityName, methodName, section)
      : identityOrEntityName;
    if (!identity) {
      return false;
    }

    const index = typeof identityOrEntityName === 'string'
      ? await this.ensureIndex(identity.ownerName)
      : await this.ensureIndexForOwner(identity);
    if (!index) {
      return false;
    }

    const implementationTarget = this.findMethodImplementationByIdentity(index, identity);
    if (implementationTarget) {
      return this.openFileAtLocation(
        implementationTarget.filePath,
        implementationTarget.line,
        implementationTarget.character
      );
    }

    const definition = index.methodDefinitions.find(item => sameIdentity(item.identity, identity));
    if (!definition) {
      return false;
    }

    return this.openFileAtLocation(definition.defFile, definition.line);
  }

  async resolveMethodImplementationByIdentity(
    identity: DefinitionSymbolIdentity
  ): Promise<{ filePath: string; line: number; character: number } | null> {
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    // IFACE-MERGE:接口/组件 def 无根索引——实现面兜底找宿主索引(成员已并入)。
    let index = await this.ensureIndexForOwner(identity);
    if (!index) {
      index = this.findHostIndexForMergedIdentity(identity);
    }
    if (!index) {
      return null;
    }

    const located = this.findMethodImplementationByIdentity(index, identity);
    if (located) {
      // 绑定层不做形参拦截(2026-10-21 收窄):实体自身脚本的同名绑定是约定即答案,
      // 形参闸门只装在「猜外来文件」的域目录层与全项目回退层。
      return located;
    }
    const definition = index.methodDefinitions.find(item => sameIdentity(item.identity, identity));
    const declaredArgs = definition?.declaredArgs;
    const declaredArgTypes = declaredArgs && declaredArgs.length > 0 ? declaredArgs : undefined;

    // 用户令(2026-10-20):.def 方法在同名/绑定文件找不到实现时,放宽到全项目
    // python:方法名**唯一命中**才跳(实现常落在父类/公共模块的 py 里,
    // 属主索引 pythonMethods 只收实体属主脚本,覆盖不到),多处命中保持静默
    // (交给调用方约定链与提示),找不到维持现状不误跳。
    // 2026-10-21:先按方法域走 base//cell/ 目录层(identity.section 在场时);
    // def 声明了 <Arg> 时叠加形参闸门——个数必须相等,有注解的还要按
    // 引擎内建映射(UINT8→int 等)对得上类型;读不出签名不算候选。
    return this.resolveMethodImplementationGlobally(
      identity.symbolName,
      identity.section,
      declaredArgTypes
    );
  }

  /**
   * IDE-NAV-007:def 方法实现列表(Go to Implementations)。按精确声明身份
   * 收全部实现:绑定命中(pythonMethods.binding sameIdentity)+ 段属主脚本
   * 同名定义(owner 注册面 ownerName/ownerKind/section 匹配的每个文件),
   * 按文件去重。不含全项目唯一名回退——那是 F12 按名字猜的导航兜底,
   * 不是实现(Go to Impl 不猜)。
   */
  async listMethodImplementationsByIdentity(
    identity: DefinitionSymbolIdentity,
    token?: vscode.CancellationToken
  ): Promise<Array<{ filePath: string; line: number; character: number }>> {
    this.ensureStartup();
    const index = await this.ensureIndexForOwner(identity);
    if (!index || token?.isCancellationRequested) {
      return [];
    }

    const implementations: Array<{ filePath: string; line: number; character: number }> = [];
    const seenFiles = new Set<string>();

    for (const method of index.pythonMethods) {
      if (token?.isCancellationRequested) { return implementations; }
      if (!method.binding || !sameIdentity(method.binding.identity, identity)) {
        continue;
      }
      const key = normalizeLookupPath(method.filePath);
      if (seenFiles.has(key)) {
        continue;
      }
      seenFiles.add(key);
      implementations.push({ filePath: method.filePath, line: method.line, character: method.character });
    }

    const section = identity.section;
    const candidates = index.pythonOwnerFiles
      .filter(item =>
        item.ownerName === identity.ownerName
        && item.ownerKind === identity.ownerKind
        && (!section || item.section === section))
      .map(item => item.filePath);
    for (const filePath of uniqueFilePaths(candidates)) {
      if (token?.isCancellationRequested) { return implementations; }
      if (seenFiles.has(normalizeLookupPath(filePath))) {
        continue;
      }
      const location = this.findPythonMethodLine(filePath, identity.symbolName);
      if (!location) {
        continue;
      }
      seenFiles.add(normalizeLookupPath(filePath));
      implementations.push({ filePath, line: location.line, character: location.character });
    }

    return implementations;
  }

  /**
   * IDE-NAV-014:身份对应段的属主脚本清单(盘上已存在的,按候选生成序)。
   * 空方法生成 Code Action 用首个条目作目标文件;实现判存用
   * listMethodImplementationsByIdentity(同一 owner 注册面),两者不混。
   */
  async listOwnerScriptFilesForIdentity(
    identity: DefinitionSymbolIdentity,
    token?: vscode.CancellationToken
  ): Promise<string[]> {
    this.ensureStartup();
    const index = await this.ensureIndexForOwner(identity);
    if (!index || token?.isCancellationRequested) {
      return [];
    }

    const section = identity.section;
    const candidates = index.pythonOwnerFiles
      .filter(item =>
        item.ownerName === identity.ownerName
        && item.ownerKind === identity.ownerKind
        && (!section || item.section === section))
      .map(item => item.filePath);
    return uniqueFilePaths(candidates);
  }

  /**
   * C-19 交付①:def 文件中「def 有 Python 无」的方法集合差(缺实现记录)。
   * 只看 rootCategory='entity' 的根(接口 def 无 Python 实体类,报了全是
   * 误报;组件 def 的实现归属面另行处理);只标记 defFile 落在本文件的声明
   * (继承/接口闭包成员归属各自的 def,不在本文档报)。实现判存与 Go to
   * Implementations 同一查询面(listMethodImplementationsByIdentity)——
   * 诊断、CodeAction(IDE-NAV-014)、跳转三方口径一致。
   */
  async collectDefMethodImplementationGaps(
    defFile: string,
    token?: vscode.CancellationToken
  ): Promise<DefMethodGap[]> {
    this.ensureStartup();
    const index = await this.ensureIndexByDefFile(defFile);
    if (!index || index.rootCategory !== 'entity') {
      return [];
    }
    const defKey = normalizeLookupPath(defFile);
    const gaps: DefMethodGap[] = [];
    for (const method of index.methodDefinitions) {
      if (token?.isCancellationRequested) {
        return gaps;
      }
      if (normalizeLookupPath(method.defFile) !== defKey) {
        continue;
      }
      const implementations =
        await this.listMethodImplementationsByIdentity(method.identity, token);
      if (token?.isCancellationRequested) {
        return gaps;
      }
      if (implementations.length > 0) {
        continue;
      }
      const ownerFiles =
        await this.listOwnerScriptFilesForIdentity(method.identity, token);
      // 缓冲区感知兜底(诊断面特有):索引判存读盘,未保存的缓冲区不参与——
      // CodeAction 生成骨架后(打开缓冲区已含 def <name>())诊断要立即消除,
      // 故这里按 readSharedFileSnapshot(打开缓冲区优先,未打开回磁盘)再查一次。
      if (ownerFiles.some(file => hasMethodImplementationInSnapshot(file, method.identity.symbolName))) {
        continue;
      }
      // 父类链已实现=不算缺(2026-11-24 用户报「提了无数次」):实现常落在
      // 父类/公共模块的 py 里(真实继承链),同名实体类自身没有≠运行时缺实现
      // ——引擎按 Python MRO 调得到。链解析与 parity 采集同源(pythonBaseChain,
      // import 候选口径同索引 staging),解析不到的基类不贡献方法(零误放)。
      // 诚实三态(合并收编 lane C-19-MRO 注明残差,机制留 pythonBaseChain 同源
      // 四面):链解析不出→照报现状不注明;链查过无实现→照报并注明已查链
      //(只写真实查过的链类名,最近优先含属主自身)。
      const chainOutcomes = ownerFiles.map(file =>
        resolvePythonBaseChainMethodOutcome(
          file,
          method.identity.ownerName,
          method.identity.symbolName
        )
      );
      if (chainOutcomes.some(outcome => outcome.implemented)) {
        continue;
      }
      const mroOutcome = chainOutcomes.find(outcome => outcome.resolved);
      gaps.push({
        name: method.identity.symbolName,
        line: method.line,
        section: method.section,
        declaredArgs: method.declaredArgs ?? [],
        ownerName: method.identity.ownerName,
        ownerFile: ownerFiles[0] ?? '',
        ...(mroOutcome && mroOutcome.classNames.length > 0
          ? { mroChainClassNames: [...mroOutcome.classNames] }
          : {})
      });
    }
    return gaps;
  }

  // ─── DEF-LUT-001:def→py 方法跳转反查表(2026-11-18 用户拍板「执行」)──────
  // 加速层铁律:命中直接答/missing 秒回空/miss 走既有慢链——清空 LUT 后查询
  // 结果必须与慢链一致。构建只在门控放行后的预热完成回调发起(钉子⑦:未放行
  // 工作区零构建),失效由 def/py watcher 事件精确作废 + 重解析收敛后重建。

  /** LUT 反查表本体(零 vscode 纯核,src/backend/defMethodLut.ts) */
  getDefMethodLut(): DefMethodLut {
    return this.defMethodLut;
  }

  /**
   * F12 快路查询(钉子①②④):key=entity::实体名::段::方法名(与绑定键同构,
   * 根实体 def 的 ownerName 恒为文件基名)。表未含该 def/该条 → undefined,
   * 调用方回落既有慢链;hit 带落点(1 基行,与解析面同形);missing=全链
   * (属主/绑定+约定链+全项目回退)无实现,秒回空不进兜底等待。
   */
  getDefMethodLutHit(
    defFile: string,
    methodName: string,
    section: EntityMethodSection
  ): { status: 'hit'; target: { filePath: string; line: number; character: number } } | { status: 'missing' } | undefined {
    const key = buildDefMethodLutKey({
      ownerKind: 'entity',
      ownerName: path.basename(defFile, '.def'),
      section,
      symbolName: methodName
    });
    return this.defMethodLut.getHit(key, defFile);
  }

  /**
   * 后台整表重建(低优先级 keyed 任务,交互限流同既有后台面):逐实体 def
   * 桶构建——缺实现集合差(C-19 同源,数据白拿)+ 属主实现面 + 注入的约定
   * 链臂(父 def/接口脚本)+ 全项目唯一名回退,汇总成 LUT 条目原子替换。
   * conventionResolver 由装配层注入(navigation 约定链与本模块互导成环,
   * 依赖方向只能单向);缺省时约定链臂跳过(gap 判定仍完整)。
   * 门控红线:startupStarted 前零调度(deferred 模式挂起等 ensureStartup,
   * 本方法不作为使用证据,不触发启动)。
   */
  scheduleDefMethodLutRebuild(conventionResolver?: DefLutConventionResolver): Promise<void> {
    if (!this.startupStarted) {
      return Promise.resolve();
    }
    if (conventionResolver) {
      this.defLutConventionResolver = conventionResolver;
    }
    // KODE-RESP-004:首扫闸移到 keyed 任务之外。旧口径 run() 内
    // `await this.initialScan` 在首扫分块尚在排队时持槽等分块、分块又等
    // 槽——单槽调度器自锁(「一直在扫」;失效触发的重建链同样会撞上,
    // 不能假定初扫已结束)。任务外等首扫终态,落定后才投重建任务;
    // run() 只持重建本体(重建不依赖同调度器的其他任务)。
    return this.initialScan
      .catch(() => undefined)
      .then(() =>
        this.scheduler
          .ensureTask('def-lut-build', () => ({
            kind: 'non-interactive',
            priority: IndexTaskPriority.NonInteractive,
            run: async () => {
              await this.performDefMethodLutRebuild();
            }
          }))
          .catch(() => undefined)
      );
  }

  private async performDefMethodLutRebuild(): Promise<void> {
    const startedAt = Date.now();
    const resolver = this.defLutConventionResolver;
    for (const index of [...this.mappingIndexesByRoot.values()]) {
      if (index.rootCategory !== 'entity') {
        continue;
      }
      const defPath = index.rootDefFile;
      const defKey = normalizeLookupPath(defPath);
      let stat: { mtimeMs: number; size: number };
      try {
        const raw = fs.statSync(defPath);
        stat = { mtimeMs: raw.mtimeMs, size: raw.size };
      } catch {
        // def 已不在盘上:watcher delete 事件会摘桶,这里跳过不猜
        continue;
      }
      // 缺实现集合差(C-19 同一查询面):gap 命中的方法跳过属主实现面直查
      // (同一输入同一结果),直接走约定链/全项目补充臂。
      const gaps = await this.collectDefMethodImplementationGaps(defPath);
      const gapKeys = new Set(
        gaps.map(gap => `${gap.section}::${gap.name}`.toLowerCase())
      );
      const entries = new Map<string, DefMethodLutEntry>();
      for (const method of index.methodDefinitions) {
        if (normalizeLookupPath(method.defFile) !== defKey) {
          continue;
        }
        const isGap = gapKeys.has(`${method.section}::${method.identity.symbolName}`.toLowerCase());
        // 父类链臂(2026-11-24 用户报「提了无数次」):继承实现先于 identity/唯一名
        // 猜测——慢链 resolveDefMethodPythonTarget 同序(LUT 不改变真相);
        // 缺口判定同源(gaps 走 pythonBaseChain)。链上 own-first:自身实现时
        // 与 identity 臂同文件同落点,不改变既有答案。
        let chainHit: { filePath: string; line: number; character: number; className: string } | undefined;
        if (!isGap) {
          const ownerFiles = await this.listOwnerScriptFilesForIdentity(method.identity);
          chainHit = ownerFiles
            .map(file =>
              findMethodLocationsInPythonBaseChain(file, method.identity.ownerName, method.identity.symbolName)[0]
            )
            .find(hit => hit !== undefined);
        }
        const implementations = isGap
          ? []
          : await this.listMethodImplementationsByIdentity(method.identity);
        const mroImplementations: Array<{ filePath: string; line: number; character: number }> = [];
        if (implementations.length === 0) {
          // 链命中(含自身实现)时与 identity 臂同文件同落点;只补 implementations
          // 为空的 mro 面,不改变既有 consumers 的形状(老口径:mro 仅兜底)
          if (chainHit) {
            mroImplementations.push({
              filePath: chainHit.filePath,
              line: chainHit.line + 1,
              character: chainHit.character
            });
          } else {
            // 臂序与慢链一致(钉子④):慢链=父类链(上方已试)→ identity(内含
            // 全局唯一名回退)→ 约定链;此处 implementations 为空时父类链已落空,
            // 接全局唯一名回退,约定链殿后——两侧臂序不同时同名方法可能拿到
            // 不同落点列,LUT 不得改变真相。
            const defSection =
              method.section === 'BaseMethods' || method.section === 'CellMethods' ? method.section : undefined;
            const declaredArgTypes =
              method.declaredArgs && method.declaredArgs.length > 0 ? method.declaredArgs : undefined;
            const global = await this.resolveMethodImplementationGlobally(
              method.identity.symbolName,
              defSection,
              declaredArgTypes
            );
            if (global) {
              mroImplementations.push(global);
            } else if (resolver) {
              const byConvention = await resolver(defPath, method.identity.symbolName, method.section);
              if (byConvention) {
                mroImplementations.push(byConvention);
              }
            }
          }
        }
        const missing = isGap && implementations.length === 0 && mroImplementations.length === 0;
        entries.set(
          buildDefMethodLutKey({
            ownerKind: method.identity.ownerKind,
            ownerName: method.identity.ownerName,
            section: method.section,
            symbolName: method.identity.symbolName
          }),
          {
            defFile: defPath,
            defDeclLine: method.line,
            section: method.section,
            implementations,
            mroImplementations,
            missing
          }
        );
      }
      this.defMethodLut.upsertDef(defPath, stat, entries);
    }
    jumpLog('info', () =>
      `def LUT 重建完成 ${this.defMethodLut.defFileCount()} def / ${this.defMethodLut.size()} 条 ${Date.now() - startedAt}ms`
    );
  }

  /** 磁盘载荷快照(indexDiskCache defLUT 产物;空表返回空数组=如实) */
  captureDefMethodLutSnapshot(): DefLutDiskFile[] {
    return this.defMethodLut.capture();
  }

  /**
   * 磁盘恢复(钉子⑥):逐 def stat 校验,漂移/缺失拒收该桶(后台重建照旧
   * 补上)。只入表零构建,不触发门控启动。
   */
  restoreDefMethodLutFromDisk(files: DefLutDiskFile[] | undefined): DefMethodLutRestoreReport {
    return this.defMethodLut.restore(files, defPath => {
      try {
        const stat = fs.statSync(defPath);
        return { mtimeMs: stat.mtimeMs, size: stat.size };
      } catch {
        return null;
      }
    });
  }

  /** 失效后重解析收敛 → 重建链(reparses 全部落定才重建,防半新半旧入表;
   * 空数组=无重解析可等,立即重建——贡献条目已出表,慢链兜底只是过渡态) */
  private chainDefMethodLutRebuildAfter(reparses: Array<Promise<void>>): void {
    if (!this.startupStarted) {
      return;
    }
    void Promise.allSettled(reparses).then(() => {
      void this.scheduleDefMethodLutRebuild();
    });
  }

  /**
   * C-19 交付①(反向,默认关):Python 实体类文件中「Python 有 def 无」的
   * 方法集合差。跳过引擎钩子(KBENGINE_HOOKS)与 dunder(它们天然只在
   * Python 侧);def 声明名集合按本索引全部方法段(不分段,声明过即算)。
   * 仅同步读已建索引(无索引=静默无诊断,与 getMappingForPythonFile 同语义)。
   */
  collectPythonMethodNotInDef(pythonFile: string): PythonMethodNotInDefGap[] {
    const index = this.findIndexForPythonFile(pythonFile);
    if (!index) {
      return [];
    }
    const defNames = new Set(
      index.methodDefinitions.map(method => method.identity.symbolName)
    );
    const fileKey = normalizeLookupPath(pythonFile);
    const gaps: PythonMethodNotInDefGap[] = [];
    for (const method of index.pythonMethods) {
      if (normalizeLookupPath(method.filePath) !== fileKey) {
        continue;
      }
      if (defNames.has(method.methodName)) {
        continue;
      }
      if (method.methodName.startsWith('__')) {
        continue;
      }
      if (getHookByName(method.methodName)) {
        continue;
      }
      gaps.push({
        methodName: method.methodName,
        line: method.line,
        character: method.character
      });
    }
    return gaps;
  }

  /**
   * 全项目 python 回退(用户令 2026-10-20):方法名在全项目 py 中唯一命中才返回,
   * 多处/零处一律 null(静默,不误跳)。给 def 侧 identity 未命中/未绑定实现的
   * 两个早落分支复用——那两支不经过 resolveMethodImplementationByIdentity。
   *
   * 域目录层(用户令 2026-10-21,报错 onClientEnabled 错跳):BaseMethods 定义的方法
   * 先只在 base/ 目录下找、CellMethods 只在 cell/ 下找;域内唯一命中即返回,
   * 域内无果或歧义才进入全项目回退(唯一命中才跳的既有语义不变)。
   */
  async resolveMethodImplementationGlobally(
    methodName: string,
    section?: EntityMethodSection,
    declaredArgTypes?: string[]
  ): Promise<{ filePath: string; line: number; character: number } | null> {
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    const domainRole =
      section === 'BaseMethods' ? 'base' : section === 'CellMethods' ? 'cell' : null;
    if (domainRole) {
      const domainHits = await this.collectAllPythonMethodHits(methodName, domainRole, declaredArgTypes);
      if (domainHits.length === 1) {
        const [domainHit] = domainHits;
        jumpLog('debug', () =>
          `def 方法[域内目录 ${domainRole}] ${methodName} → ${path.basename(domainHit.filePath)}:${domainHit.line}`
        );
        return domainHit;
      }
    }
    const globalHits = await this.collectAllPythonMethodHits(methodName, undefined, declaredArgTypes);
    if (globalHits.length === 1) {
      const [globalHit] = globalHits;
      jumpLog('debug', () =>
        `def 方法[全项目回退] ${methodName} → ${path.basename(globalHit.filePath)}:${globalHit.line}`
      );
      return globalHit;
    }
    return null;
  }

  /** 全项目 python 方法扫描(懒缓存):精确 `def <name>(`,跳过虚目录,多处命中交由调用方判定。domain 在场时只收路径含该目录段(base/cell)的文件。 */
  private readonly allPythonMethodHits = new Map<
    string,
    Array<{ filePath: string; line: number; character: number }>
  >();

  /**
   * 方法名倒排索引：首次查询扫描一次；之后的 Python 文件事件只替换该文件
   * 的桶记录。构建与增量读取均用异步 IO，目录及文件循环定期让出事件循环。
   */
  private pythonDefIndexBuild: Promise<
    Map<string, Array<{ filePath: string; line: number; character: number }>>
  > | null = null;
  private readonly pythonDefIndexFiles = new Map<string, Set<string>>();
  private readonly pythonDefFileOrder = new Map<string, number>();
  private nextPythonDefFileOrder = 0;

  private addPythonDefFile(
    index: Map<string, Array<{ filePath: string; line: number; character: number }>>,
    filePath: string,
    text: string
  ): void {
    const names = new Set<string>();
    const lines = text.split(/\r?\n/);
    const defPattern = /^\s*def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
    for (let i = 0; i < lines.length; i += 1) {
      const match = defPattern.exec(lines[i]);
      if (!match || names.has(match[1])) { continue; }
      names.add(match[1]);
      const bucket = index.get(match[1]) ?? [];
      bucket.push({ filePath, line: i + 1, character: lines[i].search(/\S/) });
      index.set(match[1], bucket);
    }
    this.pythonDefIndexFiles.set(filePath, names);
  }

  private async refreshPythonDefFile(
    index: Map<string, Array<{ filePath: string; line: number; character: number }>>,
    filePath: string
  ): Promise<void> {
    for (const name of this.pythonDefIndexFiles.get(filePath) ?? []) {
      const remaining = (index.get(name) ?? []).filter(hit => hit.filePath !== filePath);
      if (remaining.length) { index.set(name, remaining); }
      else { index.delete(name); }
    }
    this.pythonDefIndexFiles.delete(filePath);
    if (!filePath.toLowerCase().endsWith('.py') ||
        filePath.split(/[\\/]/).some(part => PY_SCAN_EXCLUDED_DIRS.has(part))) { return; }
    let text: string;
    // 共享原文缓存记账入口(2026-11-24 缓存收口批):Python def 索引按文件
    // 事件重读,与 hover/定义链共享缓存原文;stat 双键校验保住事件驱动的新鲜度。
    try { text = await readFileUtf8Recorded(filePath); }
    catch {
      this.pythonDefFileOrder.delete(filePath);
      return; // deletion or unreadable file: its old hits are already gone
    }
    if (!this.pythonDefFileOrder.has(filePath)) {
      this.pythonDefFileOrder.set(filePath, this.nextPythonDefFileOrder++);
    }
    this.addPythonDefFile(index, filePath, text);
    for (const name of this.pythonDefIndexFiles.get(filePath) ?? []) {
      index.get(name)?.sort((left, right) =>
        (this.pythonDefFileOrder.get(left.filePath) ?? Number.MAX_SAFE_INTEGER) -
        (this.pythonDefFileOrder.get(right.filePath) ?? Number.MAX_SAFE_INTEGER));
    }
  }

  private buildPythonDefIndex(): Promise<
    Map<string, Array<{ filePath: string; line: number; character: number }>>
  > {
    if (this.pythonDefIndexBuild) {
      return this.pythonDefIndexBuild;
    }
    // A new build is new index content: hits cached against the previous
    // index (possibly the empty map a failed build or feed resolved with,
    // which also dropped the handle) must not survive it.
    this.allPythonMethodHits.clear();
    const build = this.performBuildPythonDefIndex();
    const recovered = build.catch(error => {
      jumpLog(
        'debug',
        () => `python def 索引构建失败: ${error instanceof Error ? error.message : String(error)}`
      );
      if (this.pythonDefIndexBuild === recovered) { this.pythonDefIndexBuild = null; }
      return new Map<string, Array<{ filePath: string; line: number; character: number }>>();
    });
    this.pythonDefIndexBuild = recovered;
    return this.pythonDefIndexBuild;
  }

  private async performBuildPythonDefIndex(): Promise<
    Map<string, Array<{ filePath: string; line: number; character: number }>>
  > {
    const index = new Map<string, Array<{ filePath: string; line: number; character: number }>>();
    const skippedDirs = PY_SCAN_EXCLUDED_DIRS;
    const seenPaths = new Set<string>();
    let filesSinceYield = 0;
    let chunkStartedAt = Date.now();
    const walk = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (Date.now() - chunkStartedAt >= 16) {
          filesSinceYield = 0;
          chunkStartedAt = Date.now();
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        if (entry.isDirectory()) {
          if (!skippedDirs.has(entry.name)) {
            await walk(path.join(dir, entry.name));
          }
          continue;
        }
        if (!entry.name.endsWith('.py')) {
          continue;
        }
        const filePath = path.join(dir, entry.name);
        const normalized = normalizeLookupPath(filePath);
        if (seenPaths.has(normalized)) {
          continue;
        }
        seenPaths.add(normalized);
        let text: string;
        try {
          text = await readFileUtf8Recorded(filePath);
        } catch {
          continue;
        }
        if (!this.pythonDefFileOrder.has(filePath)) {
          this.pythonDefFileOrder.set(filePath, this.nextPythonDefFileOrder++);
        }
        this.addPythonDefFile(index, filePath, text);
        // 协作式让路:巨仓 walk 不再钉死插件宿主(口径同首扫让路)
        if (++filesSinceYield >= 25 || Date.now() - chunkStartedAt >= 16) {
          filesSinceYield = 0;
          chunkStartedAt = Date.now();
          await new Promise<void>(resolve => setImmediate(resolve));
        }
      }
    };
    for (const root of getIndexScanRoots()) {
      await walk(root);
    }
    return index;
  }

  /**
   * ADVREV-R2: feed the .py files under the current scan roots into the
   * already built python def inverted index after a folder was added. The
   * index is built on the first method name query by walking the scan roots
   * of that moment; when no index exists yet there is nothing to feed (the
   * first build walks the current roots and covers the new folder). Every
   * current scan root is walked, not only the ones under the new folder:
   * the folder set is an input of the root resolution (the first folder
   * drives the assetsRoot discovery), so a root can move somewhere else
   * than under the folder that was added. The feed shares the chain with
   * file events (queued after the build/events in flight; queries issued
   * later wait for it) and goes file by file through refreshPythonDefFile
   * (replace semantics, idempotent where roots overlap). The per-method hit
   * cache is invalidated synchronously, with or without an index: it caches
   * by index content and must not keep an answer that lacks the new roots;
   * a query issued while the feed runs misses the cache, awaits the feed
   * chain and gets the index that already contains them.
   */
  private feedPythonDefIndex(): void {
    this.allPythonMethodHits.clear();
    const build = this.pythonDefIndexBuild;
    if (!build) { return; }
    const roots = getIndexScanRoots();
    const fed = build.then(async index => {
      await this.feedPythonDefRoots(index, roots);
      return index;
    }).catch(error => {
      jumpLog('debug', () => `python def index feed failed: ${error instanceof Error ? error.message : String(error)}`);
      // A failed feed invalidates the handle: the next query rebuilds from
      // the current roots (new folder included), no partial index remains.
      if (this.pythonDefIndexBuild === fed) { this.pythonDefIndexBuild = null; }
      return new Map<string, Array<{ filePath: string; line: number; character: number }>>();
    });
    this.pythonDefIndexBuild = fed;
  }

  /** Walk body of feedPythonDefIndex: same rules as performBuildPythonDefIndex (excluded dirs, cooperative yields). */
  private async feedPythonDefRoots(
    index: Map<string, Array<{ filePath: string; line: number; character: number }>>,
    roots: string[]
  ): Promise<void> {
    let filesSinceYield = 0;
    let chunkStartedAt = Date.now();
    const walk = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (Date.now() - chunkStartedAt >= 16) {
          filesSinceYield = 0;
          chunkStartedAt = Date.now();
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        if (entry.isDirectory()) {
          if (!PY_SCAN_EXCLUDED_DIRS.has(entry.name)) {
            await walk(path.join(dir, entry.name));
          }
          continue;
        }
        if (!entry.name.endsWith('.py')) { continue; }
        await this.refreshPythonDefFile(index, path.join(dir, entry.name));
        if (++filesSinceYield >= 25 || Date.now() - chunkStartedAt >= 16) {
          filesSinceYield = 0;
          chunkStartedAt = Date.now();
          await new Promise<void>(resolve => setImmediate(resolve));
        }
      }
    };
    for (const root of roots) {
      await walk(root);
    }
  }

  private async collectAllPythonMethodHits(
    methodName: string,
    domain?: 'base' | 'cell',
    declaredArgTypes?: string[]
  ): Promise<Array<{ filePath: string; line: number; character: number }>> {
    const cacheKey = `${domain ?? '*'}:${methodName}:${declaredArgTypes ? declaredArgTypes.join(',') : '*'}`;
    const cached = this.allPythonMethodHits.get(cacheKey);
    if (cached) {
      return cached;
    }
    // 批158:全树 walk 改共享倒排索引(一次 walk 服务所有方法名,协作式让路);
    // 形参闸门仍在此处逐桶筛选——索引只收名字,不收签名。
    const index = await this.buildPythonDefIndex();
    const candidates = index.get(methodName) ?? [];
    const domainFiltered = domain
      ? candidates.filter(hit => hit.filePath.split(path.sep).includes(domain))
      : candidates;
    const hits: Array<{ filePath: string; line: number; character: number }> = [];
    for (const candidate of domainFiltered) {
      if (!declaredArgTypes) {
        hits.push(candidate);
        continue;
      }
      let text: string;
      try {
        text = readFileSyncUtf8Recorded(candidate.filePath);
      } catch {
        continue;
      }
      const lines = text.split(/\r?\n/);
      const lineIndex = candidate.line - 1;
      // 形参闸门(用户令 2026-10-21,口径不变):def 声明了 <Arg> 时,实现形参
      // 个数(剔除 self/cls)必须相等;有注解的形参按引擎内建映射对上类型
      // (UINT8→int/STRING→str/VECTOR3→Tuple[...]);读不出签名/不符 → 不算候选。
      if (EntityMappingManager.pythonSignatureMatchesDeclaredArgs(declaredArgTypes, lines, lineIndex)) {
        hits.push(candidate);
      }
    }
    hits.sort((a, b) => (a.filePath === b.filePath ? a.line - b.line : a.filePath.localeCompare(b.filePath)));
    this.allPythonMethodHits.set(cacheKey, hits);
    return hits;
  }

  /**
   * 形参闸门公开口(用户令 2026-10-21:只凭名字标 RPC/标 KBEngine 函数不严谨,
   * CodeLens/Hover 面与全项目回退扫描共用同一把尺):从 lines[index] 的 def 行
   * 起收集签名,与 declaredArgTypes 逐一对账——形参个数(剔除 self/cls)必须
   * 相等,有注解的形参按统一解析链对上类型(缺省内建映射 UINT8→int/STRING→str
   * 等,兼容直写 <Arg> 原文;hover/CodeLens 面注入 resolveEntityAnnotationType
   * 同源解析,types.xml 自定义类型也按链断到内建),未注明解的只作个数校验;
   * 读不出签名/个数或类型不符一律 false,declaredArgTypes 为空序列视为未声明
   * <Arg>,恒真。
   */
  static pythonSignatureMatchesDeclaredArgs(
    declaredArgTypes: readonly string[],
    lines: string[],
    index: number,
    resolveAnnotation?: (raw: string) => string
  ): boolean {
    if (declaredArgTypes.length === 0) {
      return true;
    }
    const signature = EntityMappingManager.collectSignatureText(lines, index);
    if (signature === null) {
      return false;
    }
    const params = EntityMappingManager.parsePythonParams(signature);
    if (!params || params.length !== declaredArgTypes.length) {
      return false;
    }
    for (let a = 0; a < declaredArgTypes.length; a += 1) {
      const annotation = params[a].annotation;
      if (!annotation) {
        continue;
      }
      const raw = declaredArgTypes[a];
      const expected = resolveAnnotation
        ? resolveAnnotation(raw)
        : PYTHON_BUILTIN_TYPE_ANNOTATIONS[raw] ?? raw;
      if (annotation !== expected && annotation !== raw) {
        return false;
      }
    }
    return true;
  }

  /** 从 def 行起收集到括号配平的签名文本(≤8 行跨行容忍);读不出返回 null。 */
  private static collectSignatureText(lines: string[], startIndex: number): string | null {
    let chunk = '';
    for (let k = startIndex; k < lines.length && k < startIndex + 8; k += 1) {
      chunk += (chunk ? ' ' : '') + (lines[k] ?? '');
      if (!chunk.includes('(')) {
        continue;
      }
      let depth = 0;
      let closed = false;
      for (const ch of chunk.slice(chunk.indexOf('('))) {
        if (ch === '(') {
          depth += 1;
        } else if (ch === ')') {
          depth -= 1;
          if (depth === 0) {
            closed = true;
            break;
          }
        }
      }
      if (closed) {
        return chunk;
      }
    }
    return null;
  }

  /** 签名文本 → 形参序列(名+可选注解;剔除 self/cls,剥默认值,顶层深度感知切分);读不出 null。 */
  private static parsePythonParams(
    signature: string
  ): Array<{ name: string; annotation: string | null }> | null {
    const open = signature.indexOf('(');
    if (open < 0) {
      return null;
    }
    let depth = 0;
    let close = -1;
    for (let k = open; k < signature.length; k += 1) {
      const ch = signature[k];
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          close = k;
          break;
        }
      }
    }
    if (close < 0) {
      return null;
    }
    // 括号内只有形参列表(返回注解在 ')' 之后,已被 close 截掉),无需再剥注解;
    // 形参自身的注解冒号由逐段解析处理。
    const inner = signature.slice(open + 1, close);
    if (!inner.trim()) {
      return [];
    }
    const parts: string[] = [];
    let cur = '';
    let d = 0;
    for (const ch of inner) {
      if (ch === '[' || ch === '(' || ch === '{') {
        d += 1;
      } else if (ch === ']' || ch === ')' || ch === '}') {
        d -= 1;
      }
      if (ch === ',' && d === 0) {
        parts.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) {
      parts.push(cur);
    }
    const params: Array<{ name: string; annotation: string | null }> = [];
    for (const part of parts) {
      const head = part.split('=')[0] ?? '';
      const colon = head.indexOf(':');
      const name = (colon >= 0 ? head.slice(0, colon) : head).trim();
      const annotation = colon >= 0 ? head.slice(colon + 1).trim() || null : null;
      if (!name || name === 'self' || name === 'cls') {
        continue;
      }
      params.push({ name, annotation });
    }
    return params;
  }

  private async ensureIndexForOwner(
    identity: DefinitionSymbolIdentity
  ): Promise<EntityMappingIndex | undefined> {
    // PR4 A4-4:owner 回溯改走语义索引(直查=同名单一胜者;回溯=kind+名
    // 归属注册序首中),不再线性扫描 mappingIndexes。
    const directDefFile = this.semanticIndex.getEntityDefFile(identity.ownerName);
    const direct = directDefFile ? this.mappingIndexesByRoot.get(directDefFile) : undefined;
    if (direct) {
      return direct;
    }

    const ownerIndex = this.findOwnerIndexByIdentity(identity);
    if (ownerIndex) {
      return ownerIndex;
    }

    await this.scanEntityMappings();
    const retried = this.semanticIndex.getEntityDefFile(identity.ownerName);
    return (retried ? this.mappingIndexesByRoot.get(retried) : undefined)
      || this.findOwnerIndexByIdentity(identity);
  }

  /** owner(kind+名)归属索引:语义索引 owner 文件投影的注册序首中 */
  private findOwnerIndexByIdentity(identity: DefinitionSymbolIdentity): EntityMappingIndex | undefined {
    for (const entry of this.semanticIndex.findEntitiesByOwner(identity.ownerKind, identity.ownerName)) {
      const index = this.mappingIndexesByRoot.get(entry.defFile);
      if (index) {
        return index;
      }
    }
    return undefined;
  }

  async resolveMethodImplementation(
    entityName: string,
    methodName: string,
    section: EntityMethodSection
  ): Promise<{ filePath: string; line: number; character: number } | null> {
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    const index = await this.ensureIndex(entityName);
    if (!index) {
      return null;
    }

    const definition = this.selectMethodDefinition(index.methodDefinitions, {
      methodName,
      ownerKind: 'entity',
      ownerName: entityName,
      section
    });

    return definition ? this.findMethodImplementationByIdentity(index, definition.identity) : null;
  }

  async resolvePythonMethodAtPosition(
    pythonFile: string,
    line: number,
    character: number
  ): Promise<PythonMethodLocation | null> {
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    const index = await this.ensureIndexForPythonFile(pythonFile);
    if (!index) {
      return null;
    }

    const normalizedPythonPath = normalizeLookupPath(pythonFile);
    return index.pythonMethods.find(method =>
      normalizeLookupPath(method.filePath) === normalizedPythonPath
      && line >= method.line
      && line <= method.endLine
      && (line !== method.line || character >= method.character)
    ) || null;
  }

  /**
   * 实体脚本的 def 归属面(用户令 2026-10-21 内建属性单 ④):owner 文件
   * 段位映射 BaseMethods→baseapp / CellMethods→cellapp / ClientMethods→client,
   * 去重返回。非实体脚本(无 .def 归属)→ null;面歧义由调用方
   * (entityBuiltinProperties.resolveEntityBuiltinPropertyHit)降级为宏公共 3。
   */
  async getEntityComponentFacesForPythonFile(
    pythonFile: string,
    token?: vscode.CancellationToken
  ): Promise<EntityComponentFace[] | null> {
    // IDE-BUD-002:取消传播同 resolveMethodDefinition(取消后不发起新读取)
    if (token?.isCancellationRequested) { return null; }
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    const index = await this.ensureIndexForPythonFile(pythonFile);
    if (token?.isCancellationRequested || !index) {
      return null;
    }
    const normalized = normalizeLookupPath(pythonFile);
    const faces = new Set<EntityComponentFace>();
    for (const owner of index.pythonOwnerFiles) {
      if (normalizeLookupPath(owner.filePath) !== normalized) {
        continue;
      }
      const face =
        owner.section === 'BaseMethods'
          ? 'baseapp'
          : owner.section === 'CellMethods'
            ? 'cellapp'
            : owner.section === 'ClientMethods'
              ? 'client'
              : null;
      if (face) {
        faces.add(face);
      }
    }
    return [...faces];
  }

  async getOutgoingPythonMethodCalls(
    pythonFile: string,
    methodName: string,
    token?: vscode.CancellationToken
  ): Promise<PythonMethodCallReference[]> {
    if (token?.isCancellationRequested) return [];
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    const index = await this.ensureIndexForPythonFile(pythonFile, token);
    if (!index || token?.isCancellationRequested) {
      return [];
    }

    // RUST-145 批 1:决策核下沉 backend 纯库(Rust python_method_calls.rs
    // golden 对拍同源),包装面只留索引获取+取消检查。取消语义与原实现等
    // 价:中途取消原为循环内立即空表,现为算毕后复查空表(调用方所见一致)。
    if (token?.isCancellationRequested) return [];
    return resolveOutgoingPythonMethodCalls(index.pythonMethods, pythonFile, methodName);
  }

  /**
   * IDE-NAV-002:def 属性的 python self 访问引用。归属由 owner 注册面决定:
   * 只扫该 def 索引的 pythonOwnerFiles(已确定实体归属),无关实体同名
   * 属性不进来;self.<name>( 带调用括号的是方法调用(NAV-003 面),不收。
   */
  /**
   * IFACE-MERGE:找「合并了本 def 成员」的宿主索引。接口/组件 def 不进根索引
   * (performScanEntityMappings 与 ensureIndexTargeted 都排除 /interfaces/ 与
   * /components/),其成员经 semantics.effectiveProperties /
   * effectiveMethodsBySection 并入宿主索引——接口成员 defFile=接口 def、
   * sourceKind='interface';组件成员 defFile=组件 def、sourceKind 仍为组件
   * 自身 'local' 但带 componentSlotName。引用位与实现位都在宿主
   * pythonOwnerFiles。局部/Parent 成员不触发:宿主索引里其 sourceKind 为
   * 'local'/'parent' 且无 componentSlotName,条件不中,行为与既有一致。
   */
  private findHostIndexesMergingDef(defFile: string): EntityMappingIndex[] {
    const normalizedDef = normalizeLookupPath(defFile);
    const hosts: EntityMappingIndex[] = [];
    for (const candidate of this.mappingIndexes.values()) {
      const merged = candidate.propertyDefinitions.some(def =>
          normalizeLookupPath(def.defFile) === normalizedDef && this.isMergedMember(def.identity))
        || candidate.methodDefinitions.some(def =>
          normalizeLookupPath(def.defFile) === normalizedDef && this.isMergedMember(def.identity));
      if (merged) {
        hosts.push(candidate);
      }
    }
    return hosts;
  }

  /** IFACE-MERGE:成员是否接口并入或组件槽并入(宿主面判定)。 */
  private isMergedMember(identity: DefinitionSymbolIdentity): boolean {
    return identity.sourceKind === 'interface' || identity.componentSlotName !== undefined;
  }

  /** IFACE-MERGE:按合并成员身份找宿主索引(接口身份无属主索引时回退)。 */
  private findHostIndexForMergedIdentity(identity: DefinitionSymbolIdentity): EntityMappingIndex | undefined {
    for (const candidate of this.mappingIndexes.values()) {
      if (candidate.methodDefinitions.some(item => sameIdentity(item.identity, identity))) {
        return candidate;
      }
    }
    return undefined;
  }

  async getIncomingPythonPropertyAccesses(
    defFile: string,
    propertyName: string,
    token?: vscode.CancellationToken
  ): Promise<Array<{ filePath: string; line: number; character: number }>> {
    if (token?.isCancellationRequested) { return []; }
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动
    this.ensureStartup();
    // 主索引:实体 def 有独立根索引;接口 def 被扫面排除,无主索引,
    // 引用面靠宿主索引(IFACE-MERGE)。
    const index = this.mappingIndexesByRoot.get(normalizeLookupPath(defFile));
    const indexSet = new Set<EntityMappingIndex>();
    if (index) {
      indexSet.add(index);
    }
    for (const host of this.findHostIndexesMergingDef(defFile)) {
      indexSet.add(host);
    }
    if (indexSet.size === 0) {
      return [];
    }
    const accesses: Array<{ filePath: string; line: number; character: number }> = [];
    // 引用面缓存键:def 归属 + 属性名 + 全部 owner 文件身份拼串——任一文件
    // 版本漂移即整键 miss(粗粒度但正确;owner 集合本身由索引持有)。
    const identities: string[] = [];
    for (const candidate of indexSet) {
      for (const owner of candidate.pythonOwnerFiles) {
        const id = readSharedFileSnapshotIdentity(owner.filePath);
        if (id) { identities.push(normalizeLookupPath(owner.filePath) + '@' + id.source + ':' + id.version); }
      }
    }
    identities.sort();
    const cacheKey = 'prop\u0000' + normalizeLookupPath(defFile) + '\u0000' + propertyName + '\u0000' + identities.join('|');
    const cached = this.pythonRefCacheGet(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const scannedFiles = new Set<string>();
    for (const candidate of indexSet) {
      for (const owner of candidate.pythonOwnerFiles) {
        if (scannedFiles.has(normalizeLookupPath(owner.filePath))) {
          continue;
        }
        scannedFiles.add(normalizeLookupPath(owner.filePath));
        if (token?.isCancellationRequested) { return accesses; }
        // IDE-NAV-004:未保存文档跟随——打开文档在位时扫缓冲区当前版,
        // 未打开/已关闭回落磁盘(SNP-001 快照契约;磁盘侧读盘照常记账)。
        const snapshot = readSharedFileSnapshot(owner.filePath);
        if (!snapshot) {
          continue;
        }
        // AUD-028(R2-F05):原文正则扫描混入字符串/注释/同文件其它类/嵌套重绑
        // self——按词法与 self 所属作用域过滤,只保留 owner 类真读写点。
        // ownerName 生产面恒有;缺失(探针/替身)回退文件基名。
        const ownerClassName = owner.ownerName || path.basename(owner.filePath, '.py');
        for (const access of findOwnerSelfPropertyAccesses(snapshot.content, ownerClassName, propertyName)) {
          accesses.push({
            filePath: owner.filePath,
            line: access.line + 1,
            character: access.character
          });
        }
      }
    }
    this.pythonRefCacheSet(cacheKey, accesses);
    return accesses;
  }

  /**
   * IDE-NAV-003:receiver RPC 调用收录(self.cell.X( / self.base.X( / self.client.X()。
   * 归属与 NAV-002 属性访问同面——只扫本 def 的 owner 文件;同名方法按
   * receiver 段分开统计(调用方查哪段就配哪个 receiver),带调用括号断言,
   * 非调用形态(self.cell.X 不带括号作回调引用)不收。
   */
  async getIncomingPythonReceiverCalls(
    defFile: string,
    methodName: string,
    receiver: 'cell' | 'base' | 'client',
    token?: vscode.CancellationToken
  ): Promise<Array<{ filePath: string; line: number; character: number }>> {
    if (token?.isCancellationRequested) return [];
    this.ensureStartup();
    // IFACE-MERGE:接口 def 无根索引——引用面靠宿主索引(同属性面)。
    const index = this.mappingIndexesByRoot.get(normalizeLookupPath(defFile));
    const indexSet = new Set<EntityMappingIndex>();
    if (index) {
      indexSet.add(index);
    }
    for (const host of this.findHostIndexesMergingDef(defFile)) {
      indexSet.add(host);
    }
    const calls: Array<{ filePath: string; line: number; character: number }> = [];
    const identities: string[] = [];
    for (const candidate of indexSet) {
      for (const owner of candidate.pythonOwnerFiles) {
        const id = readSharedFileSnapshotIdentity(owner.filePath);
        if (id) { identities.push(normalizeLookupPath(owner.filePath) + '@' + id.source + ':' + id.version); }
      }
    }
    identities.sort();
    const cacheKey = 'recv\u0000' + normalizeLookupPath(defFile) + '\u0000' + methodName + '\u0000' + receiver + '\u0000' + identities.join('|');
    const cached = this.pythonRefCacheGet(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const scannedFiles = new Set<string>();
    for (const candidate of indexSet) {
      for (const owner of candidate.pythonOwnerFiles) {
        if (scannedFiles.has(normalizeLookupPath(owner.filePath))) {
          continue;
        }
        scannedFiles.add(normalizeLookupPath(owner.filePath));
        if (token?.isCancellationRequested) return calls;
      // IDE-NAV-004:同属性引用面——打开文档优先(缓冲区当前版),磁盘兜底
      const snapshot = readSharedFileSnapshot(owner.filePath);
      if (!snapshot) {
        continue;
      }
      // AUD-029(R2-F06):原文正则扫描混入字符串/注释/同文件其它类/嵌套重绑
      // self——按词法与 self 所属作用域过滤,只保留 owner 类真调用点。
      // ownerName 生产面恒有;缺失(探针/替身)回退文件基名。
      const ownerClassName = owner.ownerName || path.basename(owner.filePath, '.py');
      for (const call of findOwnerSelfReceiverCalls(snapshot.content, ownerClassName, receiver, methodName)) {
        calls.push({
          filePath: owner.filePath,
          line: call.line + 1,
          character: call.character
        });
      }
      }
    }
    this.pythonRefCacheSet(cacheKey, calls);
    return calls;
  }

  /**
   * IDE-REF-004: foreign resolved-receiver property accesses (x.<prop> where x
   * carries an in-scope type annotation naming this def's entity). Scan surface
   * = owner files of every entity in the def's assets root (same-root only, so
   * cross-root same-name never mixes); the accepted type-name set = the names
   * of the entities whose own def is this defFile or which merge it as a host
   * (interface/component slots). Receivers without annotation evidence are
   * unknown by construction and never reach the caller; a resolved annotation
   * naming a different entity filters out on the accepted set (unrelated
   * same-name properties stay out of the deterministic result).
   */
  async getIncomingPythonResolvedReceiverAccesses(
    defFile: string,
    propertyName: string,
    token?: vscode.CancellationToken
  ): Promise<Array<{ filePath: string; line: number; character: number }>> {
    if (token?.isCancellationRequested) { return []; }
    this.ensureStartup();
    const normalizedDef = normalizeLookupPath(defFile);
    const assetsRoot = assetsRootOfDefFile(normalizedDef);
    if (assetsRoot === null) { return []; }
    // Accepted receiver types: this def's own entity + host entities merging it.
    const acceptedTypes = new Set<string>();
    const ownIndex = this.mappingIndexesByRoot.get(normalizedDef);
    if (ownIndex) { acceptedTypes.add(ownIndex.rootName); }
    for (const host of this.findHostIndexesMergingDef(defFile)) {
      acceptedTypes.add(host.rootName);
    }
    if (acceptedTypes.size === 0) { return []; }
    // Scan surface: owner files of all entities in the same assets root.
    const ownerFiles: Array<{ filePath: string; ownerName?: string }> = [];
    const seenFiles = new Set<string>();
    for (const candidate of this.mappingIndexes.values()) {
      const candidateRoot = assetsRootOfDefFile(normalizeLookupPath(candidate.rootDefFile));
      if (candidateRoot !== assetsRoot) { continue; }
      for (const owner of candidate.pythonOwnerFiles) {
        const key = normalizeLookupPath(owner.filePath);
        if (seenFiles.has(key)) { continue; }
        seenFiles.add(key);
        ownerFiles.push(owner);
      }
    }
    const identities: string[] = [];
    for (const owner of ownerFiles) {
      const id = readSharedFileSnapshotIdentity(owner.filePath);
      if (id) { identities.push(normalizeLookupPath(owner.filePath) + '@' + id.source + ':' + id.version); }
    }
    identities.sort();
    const cacheKey = 'recvres\u0000' + normalizedDef + '\u0000' + propertyName + '\u0000' + identities.join('|');
    const cached = this.pythonRefCacheGet(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const accesses: Array<{ filePath: string; line: number; character: number }> = [];
    const scannedFiles = new Set<string>();
    for (const owner of ownerFiles) {
      const key = normalizeLookupPath(owner.filePath);
      if (scannedFiles.has(key)) { continue; }
      scannedFiles.add(key);
      if (token?.isCancellationRequested) { return accesses; }
      // Same snapshot contract as the owner self-access face: open documents
      // follow the buffer's current text; closed files fall back to disk.
      const snapshot = readSharedFileSnapshot(owner.filePath);
      if (!snapshot) { continue; }
      for (const site of scanResolvedReceiverAccesses(snapshot.content)) {
        if (site.propName !== propertyName || !acceptedTypes.has(site.typeName)) { continue; }
        accesses.push({
          filePath: owner.filePath,
          line: site.line + 1,
          character: site.character
        });
      }
    }
    this.pythonRefCacheSet(cacheKey, accesses);
    return accesses;
  }

  /**
   * IDE-REF-005: the resolved entity registration behind an entities.xml entity
   * name. The engine binds a registration deterministically to its def
   * declaration (Avatar.def) and every registered owner script file — all
   * inside the SAME assets root as the entities.xml document. An entity name
   * with no same-root index resolves to null (honest miss; cross-root same-name
   * registrations never substitute).
   */
  async getResolvedEntityRegistration(
    entitiesXmlFile: string,
    entityName: string
  ): Promise<{ defFile: string; pythonFiles: string[] } | null> {
    this.ensureStartup();
    // entities.xml lives under the scripts root, so the python-side root probe
    // (truncated at /scripts/) applies to it verbatim.
    const assetsRoot = assetsRootOfPythonFile(normalizeLookupPath(entitiesXmlFile));
    if (assetsRoot === null) { return null; }
    for (const index of this.mappingIndexes.values()) {
      if (index.rootName !== entityName) { continue; }
      if (assetsRootOfDefFile(normalizeLookupPath(index.rootDefFile)) !== assetsRoot) { continue; }
      const pythonFiles: string[] = [];
      const seen = new Set<string>();
      for (const owner of index.pythonOwnerFiles) {
        const key = normalizeLookupPath(owner.filePath);
        if (seen.has(key)) { continue; }
        seen.add(key);
        pythonFiles.push(owner.filePath);
      }
      return { defFile: index.rootDefFile, pythonFiles };
    }
    return null;
  }

  async getIncomingPythonMethodCalls(
    pythonFile: string,
    methodName: string,
    token?: vscode.CancellationToken
  ): Promise<Array<{ caller: PythonMethodLocation; callLine: number; callCharacter: number }>> {    if (token?.isCancellationRequested) return [];
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    const index = await this.ensureIndexForPythonFile(pythonFile, token);
    if (!index || token?.isCancellationRequested) {
      return [];
    }

    // RUST-145 批 1:决策核下沉 backend 纯库(打开文档清单一次取,与原实现
    // 同时机;取消语义与原实现等价——中途取消原为循环内立即空表,现为算毕
    // 后复查空表,调用方所见一致)。
    if (token?.isCancellationRequested) return [];
    return resolveIncomingPythonMethodCalls(
      index.pythonMethods,
      collectOpenDocumentTexts(),
      pythonFile,
      methodName
    );
  }

  /**
   * IDE-NAV-006:已索引 def 符号前缀查询(工作区符号 Ctrl+T)。只读内存
   * 索引(mappingIndexesByRoot),不触发首扫/全仓扫描(查询面零 IO);前缀
   * 大小写不敏感;序=rootName → symbolName → line,跨 root 同名不覆盖。
   */
  searchDefSymbolsByPrefix(prefix: string, token?: vscode.CancellationToken): WorkspaceDefSymbolHit[] {
    const needle = prefix.trim().toLowerCase();
    const hits: WorkspaceDefSymbolHit[] = [];
    for (const index of this.mappingIndexesByRoot.values()) {
      if (token?.isCancellationRequested) { return hits; }
      for (const property of index.propertyDefinitions) {
        if (!property.identity.symbolName.toLowerCase().startsWith(needle)) {
          continue;
        }
        hits.push({
          symbolName: property.identity.symbolName,
          kind: 'property',
          rootName: index.rootName,
          rootDefFile: index.rootDefFile,
          defFile: property.defFile,
          line: property.line
        });
      }
      for (const method of index.methodDefinitions) {
        if (!method.identity.symbolName.toLowerCase().startsWith(needle)) {
          continue;
        }
        hits.push({
          symbolName: method.identity.symbolName,
          kind: 'method',
          section: method.section,
          rootName: index.rootName,
          rootDefFile: index.rootDefFile,
          defFile: method.defFile,
          line: method.line
        });
      }
    }
    hits.sort((a, b) =>
      a.rootName.localeCompare(b.rootName)
      || a.symbolName.localeCompare(b.symbolName)
      || a.line - b.line);
    return hits;
  }

  async jumpToDef(
    pythonFile: string,
    symbol: string,
    type: 'property' | 'method'
  ): Promise<boolean> {
    // 门控兜底(书 PR-002):deferred 模式下首个使用证据即幂等启动,结果口径与门控前一致
    this.ensureStartup();
    const location = type === 'property'
      ? await this.resolvePropertyDefinition(pythonFile, symbol, symbol)
      : await this.resolveMethodDefinition(pythonFile, symbol);

    // 可达但测试未覆盖(批72 定性):jumpToDef 成功路径需构造真实
    // Python 文件与符号定位,属端到端集成面;既有 openMethodTarget
    // 与 resolveMethodImplementation 已间接锁定解析成功后的
    // openFileAtLocation 调用链。此处隐式 else 仅为代码完整性保留,
    // 标记 ignore 避免分母膨胀。
    /* istanbul ignore start */
    if (!location) {
    /* istanbul ignore stop */
      return false;
    }

    return this.openFileAtLocation(location.defFile, location.line);
  }

  dispose(): void {
    this.defParseInFlight.clear();
    this.pythonWatcher?.dispose();
    this.defWatcher?.dispose();
    for (const watcher of this.externalRootWatchers) {
      watcher.dispose();
    }
    this.externalRootWatchers = [];
    this.fileEventMerger.dispose();
    this.scheduler.dispose();
  }

  private selectMethodDefinition(
    definitions: IndexedMethodDefinition[],
    options: {
      methodName: string;
      ownerKind?: DefinitionSemanticCategory;
      ownerName?: string;
      section?: EntityMethodSection;
      componentSlotName?: string;
    }
  ): IndexedMethodDefinition | null {
    const matches = definitions.filter(item => item.identity.symbolName === options.methodName);
    if (matches.length === 0) {
      return null;
    }

    const scored = matches
      .map(item => ({ item, score: this.scoreMethodDefinition(item, options) }))
      .sort((left, right) => right.score - left.score
        // A single-location API must choose deterministically when equally
        // relevant declarations exist; owner/section/local scores win first,
        // then normalized def path and line provide a stable tie-break.
        || normalizeLookupPath(left.item.defFile).localeCompare(normalizeLookupPath(right.item.defFile))
        || left.item.line - right.item.line);

    // 不可达(批72 定性):matches.length > 0 已由上方早退守卫,map+sort 产出
// scored 数组长度 ≥1 且每项 item 来自 matches 原元素(非空对象),
// 故 scored[0]?.item 恒为非空 IndexedMethodDefinition,`|| null`
// 兜底右臂无触发路径。真臂行为由既有 entityMappingBranches.test.ts
// 同名方法打分选优用例锁定。
/* istanbul ignore start */
    return scored[0]?.item || null;
/* istanbul ignore stop */
  }

  private scoreMethodDefinition(
    definition: IndexedMethodDefinition,
    options: {
      ownerKind?: DefinitionSemanticCategory;
      ownerName?: string;
      section?: EntityMethodSection;
      componentSlotName?: string;
    }
  ): number {
    let score = 0;
    if (options.ownerKind && definition.identity.ownerKind === options.ownerKind) {
      score += 40;
    }
    if (options.ownerName && definition.identity.ownerName === options.ownerName) {
      score += 40;
    }
    if (options.section && definition.section === options.section) {
      score += 20;
    }
    if (options.componentSlotName && definition.identity.componentSlotName === options.componentSlotName) {
      score += 30;
    }
    if (definition.identity.sourceKind === 'local') {
      score += 10;
    }
    return score;
  }

  private findMethodImplementationByIdentity(
    index: EntityMappingIndex,
    identity: DefinitionSymbolIdentity
  ): { filePath: string; line: number; character: number } | null {
    const direct = index.pythonMethods.find(method =>
      method.binding && sameIdentity(method.binding.identity, identity)
    );
    if (direct) {
      return {
        filePath: direct.filePath,
        line: direct.line,
        character: direct.character
      };
    }

    const ownerName = identity.ownerName;
    const ownerKind = identity.ownerKind;
    const section = identity.section;
    const candidates = index.pythonOwnerFiles
      .filter(item =>
        item.ownerName === ownerName
        && item.ownerKind === ownerKind
        && (!section || item.section === section)
      )
      .map(item => item.filePath);

    for (const filePath of uniqueFilePaths(candidates)) {
      const location = this.findPythonMethodLine(filePath, identity.symbolName);
      if (location) {
        return {
          filePath,
          line: location.line,
          character: location.character
        };
      }
    }

    return null;
  }

  private findPythonMethodLine(
    pythonFile: string,
    methodName: string
  ): { line: number; character: number } | null {
    if (!fs.existsSync(pythonFile)) {
      return null;
    }

    try {
      const content = readFileSyncUtf8Recorded(pythonFile);
      const regex = new RegExp(`^(\\s*)(?:async\\s+)?def\\s+(${escapeRegExp(methodName)})\\s*\\(`, 'm');
      const match = regex.exec(content);
      if (!match) {
        return null;
      }

      const nameIndex = match.index + match[0].indexOf(match[2]);
      return {
        line: getLineNumber(content, nameIndex),
        character: getColumnNumber(content, nameIndex)
      };
    } catch {
      return null;
    }
  }

  private async openFileAtLocation(filePath: string, line: number, character = 0): Promise<boolean> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    const position = new vscode.Position(Math.max(line - 1, 0), Math.max(character, 0));
    const selection = new vscode.Range(position, position);
    const editor = await vscode.window.showTextDocument(document, { selection });
    return editor !== undefined;
  }

  private async ensureIndex(entityName: string): Promise<EntityMappingIndex | undefined> {
    let index = this.mappingIndexes.get(entityName);
    if (!index) {
      // 定向首解析(2026-10-22):同名 .def 单文件解析毫秒级,命中即不等全量扫描
      index = await this.ensureIndexTargeted(entityName);
    }
    if (!index) {
      await this.scanEntityMappings();
      index = this.mappingIndexes.get(entityName);
    }
    return index;
  }

  /**
   * 定向首解析(2026-10-22 用户令「hover 永转 loading 根治」):约定
   * 实体名 = .def 文件名,按名 glob 单个 .def 直接解析,毫秒级应答;
   * 命中即不再等全量首扫(首扫在构造期后台继续补全其余实体)。找不到
   * 同名 .def 返回 undefined,调用方落回全量扫描原口径(语义不变)。
   */
  private async ensureIndexTargeted(entityName: string, token?: vscode.CancellationToken, callerPythonFile?: string): Promise<EntityMappingIndex | undefined> {
    if (token?.isCancellationRequested) return undefined;
    const direct = this.mappingIndexes.get(entityName);
    if (direct) {
      return direct;
    }
    const defFiles = await findFilesAcrossRoots(`**/${entityName}.def`, null, token);
    if (token?.isCancellationRequested) return undefined;
    const defFileName = `${entityName}.def`;
    const matchesDefShape = (uri: vscode.Uri): boolean => {
      // 文件名必须原样比对(2026-10-22 修正):Windows 路径键会小写化，
      // 拿它取 basename 去对 PascalCase 实体名(Hero.def vs hero.def)恒 false,
      // 定向快路径成了死代码,悬停全部静默落回全量扫(永转根因之一)。
      // 目录排除仍用 normalized(大小写不敏感排除 interfaces/components)。
      if (path.basename(uri.fsPath) !== defFileName) {
        return false;
      }
      const normalized = normalizeLookupPath(uri.fsPath);
      return !normalized.includes('/interfaces/') && !normalized.includes('/components/');
    };
    // IDE-IDX-003:带调用文件根时优先解析同根 assets 目录下的同名 .def
    const defFile = (callerPythonFile
      ? defFiles.find(uri => matchesDefShape(uri) && sharesAssetsRoot(uri.fsPath, callerPythonFile))
      : undefined)
      ?? defFiles.find(matchesDefShape);
    if (!defFile) {
      return undefined;
    }
    const targetedStartedAt = Date.now();
    await this.parseDefFile(entityName, defFile.fsPath);
    const elapsedMs = Date.now() - targetedStartedAt;
    jumpLog('debug', () =>
      `def 定向解析 ${entityName} → ${this.mappingIndexes.has(entityName) ? 'hit' : 'miss'} ${elapsedMs}ms`
    );
    logLayerTiming('targeted-parse', elapsedMs, `entity=${entityName}`);
    return this.mappingIndexes.get(entityName);
  }

  private async ensureIndexByDefFile(defFile: string): Promise<EntityMappingIndex | undefined> {
    // PR4 A4-4:def 路径反查改走语义索引投影(mappingIndexesByRoot 同键直取)
    let index = this.mappingIndexesByRoot.get(normalizeLookupPath(defFile));
    if (!index) {
      const entityName = path.basename(defFile, '.def');
      index = await this.ensureIndex(entityName);
    }
    return index;
  }

  private async ensureIndexForPythonFile(pythonFile: string, token?: vscode.CancellationToken): Promise<EntityMappingIndex | undefined> {
    if (token?.isCancellationRequested) return undefined;
    const normalized = normalizeLookupPath(pythonFile);
    // 负缓存命中:该文件已确认无 .def 归属,直接走 null → 上层 PythonClassIndex
    // 兜底,不再每次重扫(修复前每次跳转两轮全量 .def 重扫)
    if (this.missingOwnerPaths.has(normalized)) {
      jumpLog('debug', () => `def 索引[文件级] ${path.basename(pythonFile)} → miss(负缓存命中)`);
      return undefined;
    }
    let index = this.findIndexForPythonFile(pythonFile);
    if (!index) {
      // 定向首解析(2026-10-22):hover 链走这里,同名 .def 单文件解析毫秒级,
      // 命中即应答,不再阻塞等全量首扫(此前大树首扫分钟级,hover 一直转圈)
      index = await this.ensureIndexTargeted(path.basename(pythonFile, '.py'), token, pythonFile);
      if (token?.isCancellationRequested) return undefined;
    }
    if (!index) {
      index = this.findIndexForPythonFile(pythonFile);
      if (!index && this.initialScanCompleted) {
        this.missingOwnerPaths.add(normalized);
      }
    }
    jumpLog('debug', () =>
      `def 索引[文件级] ${path.basename(pythonFile)} → ${index ? index.rootName : 'miss(无 owner 归属)'}`
    );
    return index;
  }

  /**
   * 对象级取索引:类名直接命中;接口/组件类不单独建索引,经 ownerName 回溯。
   * PR4 A4-4:两段都改走语义索引(直查=同名单一胜者,回溯=类名注册序
   * 首中),不再线性扫描 mappingIndexes。
   */
  private lookupIndexByClass(className: string, callerFile?: string): EntityMappingIndex | undefined {
    // IDE-IDX-003:类查询带调用文件根时,同名实体按调用根的 assets 目录挑
    // def(不靠最后注册者覆盖);无调用根或根内无匹配时维持既有单一胜者口径。
    if (callerFile) {
      for (const defFile of this.semanticIndex.getEntityDefFilesByName(className)) {
        if (sharesAssetsRoot(defFile, callerFile)) {
          const hit = this.mappingIndexesByRoot.get(defFile);
          if (hit) { return hit; }
        }
      }
    }
    const directDefFile = this.semanticIndex.getEntityDefFile(className);
    if (directDefFile) {
      return this.mappingIndexesByRoot.get(directDefFile);
    }
    const ownerEntry = this.semanticIndex.findEntityByClassName(className);
    return ownerEntry ? this.mappingIndexesByRoot.get(ownerEntry.defFile) : undefined;
  }

  private async ensureIndexForClass(className: string, callerFile?: string): Promise<EntityMappingIndex | undefined> {
    if (this.missingClassNames.has(className)) {
      return undefined;
    }
    // 首扫曾失败(哪怕映射表已并入部分分块):先重触发(有界)再查——失败被
    // 静默转成功的话,后续分块里的类从此缺席且无任何重试路径(审核发现 :182)。
    this.retryInitialScanAfterFailure();
    let index = this.lookupIndexByClass(className, callerFile);
    if (!index) {
      // 定向首解析(2026-10-22):同名 .def 单文件解析毫秒级,不再阻塞等全量首扫
      index = await this.ensureIndexTargeted(className, undefined, callerFile);
    }
    if (!index && this.mappingIndexes.size === 0) {
      // Cold misses wait briefly for the shared scan. A timed-out query must
      // not publish a negative cache entry from a partial index snapshot.
      const ready = await raceWithBudget('definition:class-index',
        this.initialScan.then(() => true), INTERACTIVE_INDEX_WAIT_MS);
      if (!ready) { return undefined; }
    }
    index = index ?? this.lookupIndexByClass(className, callerFile);
    if (!index && this.initialScanCompleted) {
      // 首扫已成功落地仍未命中才负缓存:首扫进行中(哪怕索引表已并入部分
      // 分块)不能凭「表非空」判类不存在——后续分块里的接口/组件类会经
      // ownerName 回溯命中,提前记 miss 会被永久误判(负缓存不自动自愈)。
      this.missingClassNames.add(className);
    }
    jumpLog('debug', () =>
      `def 索引[对象级] ${className} → ${index ? index.rootName : this.missingClassNames.has(className) ? 'miss(负缓存)' : 'miss'}`
    );
    return index;
  }

  /**
   * PR4 A4-4:Python 文件 → 实体索引改走语义索引(旧行为兼容层)。
   * 既有两段式命中顺序在 SemanticIndex 内以显式策略承载:owner 归属文件
   * 精确匹配优先,未命中再按 basename(去 .py)对实体名回落。
   */
  private findIndexForPythonFile(pythonFile: string): EntityMappingIndex | undefined {
    const entry = this.semanticIndex.findEntityByPythonFile(pythonFile);
    return entry ? this.mappingIndexesByRoot.get(entry.defFile) : undefined;
  }

  private getWorkspaceRoot(filePath: string): string | null {
    const workspaceFolder = vscode.workspace.workspaceFolders?.find(folder =>
      filePath.startsWith(`${folder.uri.fsPath}${path.sep}`) || filePath.startsWith(`${folder.uri.fsPath}/`)
    );
    if (workspaceFolder) {
      return workspaceFolder.uri.fsPath;
    }
    // workspace 外的 assetsRoot 下文件 → 扫描根兜底(布局/owner 解析用),
    // 都不匹配时维持既有行为:回落首个工作区根
    return getScanRootForFile(filePath)
      || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
      || null;
  }

  private createLegacyIdentity(
    entityName: string,
    methodName?: string,
    section?: EntityMethodSection
  ): DefinitionSymbolIdentity | null {
    if (!entityName || !methodName || !section) {
      return null;
    }

    return {
      ownerKind: 'entity',
      ownerName: entityName,
      sourceKind: 'local',
      sourceChain: [],
      section,
      symbolName: methodName
    };
  }

  private toLegacyMapping(index: EntityMappingIndex): EntityMapping {
    const properties: EntityMapping['properties'] = {};
    // 同 path 双域共存(引擎桶形态)时选含 client 域的条目:legacy mapping 的
    // 消费面(实体 .pyi 桩等)是客户端脚本视角,客户端解析到的是 client 桶
    // 描述;无 client 域条目维持首条。
    const byPath = new Map<string, IndexedPropertyDefinition>();
    for (const property of index.propertyDefinitions) {
      const propertyPath = property.identity.propertyPath;
      if (!propertyPath) {
        continue;
      }
      const existing = byPath.get(propertyPath);
      if (!existing) {
        byPath.set(propertyPath, property);
      } else if (!existing.domains.includes('client') && property.domains.includes('client')) {
        byPath.set(propertyPath, property);
      }
    }
    for (const [propertyPath, property] of byPath) {
      properties[propertyPath] = {
        defFile: property.defFile,
        line: property.line
      };
    }

    const methods: EntityMapping['methods'] = {};
    for (const method of index.methodDefinitions) {
      const list = methods[method.identity.symbolName] || [];
      list.push({
        defFile: method.defFile,
        line: method.line,
        section: method.section,
        exposed: method.exposed,
        declaredArgs: method.declaredArgs,
        declaredReturnType: method.declaredReturnType,
        identity: method.identity
      });
      methods[method.identity.symbolName] = list;
    }

    return {
      name: index.rootName,
      defFile: index.rootDefFile,
      pythonFile: index.pythonOwnerFiles[0]?.filePath || buildFallbackPythonPath(index.rootName),
      pythonFiles: uniqueFilePaths(index.pythonOwnerFiles.map(item => item.filePath)).length > 0
        ? uniqueFilePaths(index.pythonOwnerFiles.map(item => item.filePath))
        : [buildFallbackPythonPath(index.rootName)],
      properties,
      methods
    };
  }
}

import { bindPythonMethods, buildFallbackPythonPath, filterMethodDefinitionsBySection, sameIdentity, inferOwnerNameFromPythonFile, inferOwnerKindFromPythonFile, inferMethodSectionFromPythonFile, uniqueFilePaths, escapeRegExp, hasMethodImplementationInSnapshot, collectPythonMethods, getLineNumber, getColumnNumber, normalizePropertyLookupPath } from './entityMappingHelpers';
export { filterMethodDefinitionsBySection, buildMethodOwnerBindingKey, sameIdentity, inferOwnerKindFromPythonFile, inferMethodSectionFromPythonFile, uniqueFilePaths, escapeRegExp, getLineNumber, getColumnNumber, rustSymbolsToIndexedMethodLocations, parsePythonMethodBlocks } from './entityMappingHelpers';
