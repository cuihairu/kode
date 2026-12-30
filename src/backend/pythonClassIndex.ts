import { PythonImportIndex } from './pythonImportIndex';
import * as path from 'path';
import { performance } from 'perf_hooks';
import * as vscode from 'vscode';
import type { CompositionRootMap } from '../compositionRoots';
import { parsePythonFile } from './pythonParser';
import type { PythonClassDef, ParsedPythonFile } from './pythonParser';
import { IndexScheduler } from './indexScheduler';
import { SemanticDependencyGraph } from './dependencyGraph';
import { ScanProgressController } from './scanProgress';
import { coldIndexPendingSummary } from '../coldIndexReadiness';
import { readinessFace, type ReadinessFace, type ReadinessState } from './queryReadinessContract';
import { metadataFileHash, versionGraphFingerprint as sharedVersionGraphFingerprint } from './rootsFingerprint';
import type { VersionGraphSnapshot } from './rootsFingerprint';
import { jumpLog, jumpTimeStart } from '../navigationLog';
import { recordLanguageServiceOperation } from '../languageServiceMetrics';
import { INTERACTIVE_INDEX_WAIT_MS } from '../hoverBudget';
import {
  invalidate as pythonIndexAdoptionInvalidate,
  removeRoot as pythonIndexAdoptionRemoveRoot,
  resetForRescan as pythonIndexAdoptionResetForRescan,
  onFileChanged as pythonIndexAdoptionOnFileChanged,
  onDocumentClosed as pythonIndexAdoptionOnDocumentClosed,
  onDocumentChanged as pythonIndexAdoptionOnDocumentChanged,
  commitParsedFile as pythonIndexAdoptionCommitParsedFile,
  updateFileResponsive as pythonIndexAdoptionUpdateFileResponsive,
  updateFile as pythonIndexAdoptionUpdateFile,
  unindexFile as pythonIndexAdoptionUnindexFile
} from './pythonIndexAdoption';
import {
  ensureScanned as pythonScanEngineEnsureScanned,
  schedulePendingScanRetry as pythonScanEngineSchedulePendingScanRetry,
  loadFileOnDemand as pythonScanEngineLoadFileOnDemand,
  loadFileNow as pythonScanEngineLoadFileNow,
  stageRequestFiles as pythonScanEngineStageRequestFiles,
  stageClassNameFiles as pythonScanEngineStageClassNameFiles,
  ensureDiscovered as pythonScanEngineEnsureDiscovered,
  loadFile as pythonScanEngineLoadFile
} from './pythonScanEngine';
import {
  resetRoots as pythonCompositionRootsResetRoots,
  assignmentsToken as pythonCompositionRootsAssignmentsToken,
  resolveRootClassName as pythonCompositionRootsResolveRootClassName,
  ensureCompositionRoots as pythonCompositionRootsEnsure,
  rootsContaining as pythonCompositionRootsContaining
} from './pythonCompositionRoots';

/**
 * Python class hierarchy index (root-cause fix for mixin / cross-class jumps).
 *
 * The existing jump logic handed method ownership to the `.def` derived index
 * (entityMapping.ts:573 returns null outright for a non-`.def` mapped file, and
 * when a `.def` exists it only looks up the declaration by treating the file's
 * basename as the owner), so that "methods provided by a base class / mixin and
 * present in no .def" cannot be resolved at all. This module adds the layer
 * that is genuinely missing: **read the Python class definitions and their
 * bases, and resolve the real implementation site of `self.<method>` by the C3
 * MRO**. Jumping and CodeLens share this index.
 */

/**
 * Scan exclusion face: beyond the official three-piece set, also exclude the
 * engine's build / dependency / temporary trees.
 * Basis (measured on this machine on 2026-10-16, D:\workspaces\kbengine):
 * excluding only node_modules/ third_party/ and .git still hits 14,245 .py
 * files (vcpkg 10,108 + build 3,614 + ...), and sequential reading at an
 * average of 10.13ms per file comes out to ~144 seconds -- which is the
 * "loads for a long time before a jump" the user actually observed; after
 * narrowing, the same repo's 117 files take ~1.2 seconds. Business scripts
 * (scripts/tools etc.) are unaffected.
 */
export { PY_SCAN_EXCLUDE } from './pythonScanRules';

export { parsePythonFile, isPythonCodePosition, getPythonBaseExpressionAtPosition } from './pythonParser';
export type { PythonClassDef, ParsedPythonFile } from './pythonParser';

/** C3 linearization (the real Python3 MRO): l(X) = X + merge(l(B1), l(B2), …, [B1,B2,…]) */
/**
 * Import module name -> candidate file paths (single source of truth; was a
 * private class method, lifted out on 2026-11-24 for pythonBaseChain to reuse on
 * the same criterion -- parent-class chain resolution and the index staging
 * must not drift apart).
 * Relative imports resolve from the file's directory; absolute imports try in
 * order: the file's directory -> the scripts directory of the same role ->
 * scripts/common -> scripts/user_type -> scripts -> each ancestor directory in
 * turn. Every root yields the two candidates `<module>.py` and
 * `<module>/__init__.py`, order preserved.
 */
export function pythonImportModuleCandidates(filePath: string, rawModuleName: string): string[] {
  let moduleName = rawModuleName;
  const roots: string[] = [];
  const relative = /^\.+/.exec(moduleName)?.[0].length ?? 0;
  if (relative) {
    let root = path.dirname(filePath);
    for (let i = 1; i < relative; i += 1) { root = path.dirname(root); }
    roots.push(root);
    moduleName = moduleName.slice(relative);
  } else {
    roots.push(path.dirname(filePath));
    const scripts = filePath.replace(/\\/g, '/').match(/^(.*\/scripts)(?:\/|$)/)?.[1];
    if (scripts) {
      const role = filePath.slice(scripts.length).split(/[\\/]/)[1];
      roots.push(path.join(scripts, role), path.join(scripts, 'common'), path.join(scripts, 'user_type'), scripts);
    }
    for (let root = path.dirname(filePath); ; root = path.dirname(root)) {
      roots.push(root);
      if (root === path.dirname(root)) { break; }
    }
  }
  const targets: string[] = [];
  for (const root of [...new Set(roots)]) {
    const modulePath = path.join(root, ...moduleName.split('.').filter(Boolean));
    targets.push(modulePath + '.py', path.join(modulePath, '__init__.py'));
  }
  return targets;
}

export function linearizeC3(name: string, resolve: (base: string) => PythonClassDef[]): string[] {
  const c3merge = (lists: string[][]): string[] => {
    const out: string[] = [];
    const work = lists.filter(list => list.length > 0).map(list => list.slice());
    let guard = 0;
    while (work.some(list => list.length > 0) && guard < 5000) {
      guard += 1;
      let chosen = '';
      let found = false;
      for (const list of work) {
        if (list.length === 0) {
          continue; // a list emptied out by splice must be skipped: list[0] is undefined
        }
        const candidate = list[0];
        // a candidate must not appear in the tail of any list (apart from the first position)
        const inTail = work.some(other => other.length > 0 && other.indexOf(candidate) > 0);
        if (!inTail) {
          chosen = candidate;
          found = true;
          break;
        }
      }
      if (!found) {
        // Not linearizable (an illegal inheritance graph): flatten the remainder with de-duplication, losing no class
        for (const list of work) {
          for (const n of list) {
            if (!out.includes(n)) {
              out.push(n);
            }
          }
        }
        return out;
      }
      out.push(chosen);
      for (let i = 0; i < work.length; i += 1) {
        const idx = work[i].indexOf(chosen);
        if (idx >= 0) {
          work[i].splice(idx, 1);
        }
      }
    }
    return out;
  };

  const memo = new Map<string, string[]>();
  const inProgress = new Set<string>();
  const lin = (n: string): string[] => {
    const cached = memo.get(n);
    if (cached) {
      return cached;
    }
    if (inProgress.has(n)) {
      return [n]; // circular-inheritance guardrail: degrade to self only, no infinite recursion
    }
    inProgress.add(n);
    const defs = resolve(n);
    const bases = defs.length > 0 ? defs[0].bases : [];
    const seqs = bases.map(b => lin(b));
    if (bases.length > 0) {
      seqs.push(bases.slice());
    }
    const result = [n, ...c3merge(seqs)];
    inProgress.delete(n);
    memo.set(n, result);
    return result;
  };

  return lin(name);
}

export interface PythonMethodLocation {
  filePath: string;
  line: number;
  character: number;
  /** Name of the class providing this method (the first hit in the MRO) */
  className: string;
  /** The MRO order (for CodeLens / multiple-implementation presentation) */
  mro: string[];
  /** The class the resolution anchored on: resolved to an ancestor = the static class itself; resolved in reverse = a class inheriting the static class (the primary form) */
  anchorClass?: string;
  /** The composition root hit (entities.xml × .def × Python inheritance cross-derived; ① direct ancestor resolution may omit it) */
  compositionRoot?: string;
}

/**
 * IDE-IDX-018: the result of resolving a self method. partial=true means the
 * budget expired or the work was cancelled, so the enumeration is incomplete
 * (only ① the static MRO targets or an empty set, with ② the composition roots
 * and ③ the reverse descendants not fully searched) -- the consumer must not
 * publish an authoritative negative verdict of "a complete enumeration found
 * nothing" on that basis; only partial=false is the fully-searched criterion.
 * IDXRECON-17: `readiness` is the shared ready/partial face (same shape as the
 * Rust `semantics/query` answer); `partial === !readiness.authoritative`.
 */
export interface SelfMethodResolution {
  readonly candidates: PythonMethodLocation[];
  readonly partial: boolean;
  readonly readiness: ReadinessFace;
}

// ---------------------------------------------------------------------------
// IDXRECON-12(P3 查询收编 ①)ready/partial 两态协议(R4:查询只声明依赖,索引回
// 「就绪/缺哪层」;查询不再自证就绪):
//  - 查询入口声明 needs(L3 python-index / L4 composition-roots),readinessFor
//    返回 ready | partial(缺哪层显式)。就绪 ≠ 新鲜:SWR stale 快照也算「可作答」
//    (P2 既定语义),新鲜度由 IDXRECON-15 版本图另行声明。
//  - QueryLayerReadiness:resolveSelfMethodResolution / resolveMroMethodChains
//    腰部 arm 的判据替代旧的 raceWithBudget null(就绪态探询,不再登记 hover-budget
//    超时记录——「就绪态回答」与「预算失败」分开;l3Missing/l4Missing 即缺哪层)。
// ---------------------------------------------------------------------------
/** 查询依赖层命名:L3 = 全仓类索引(python-index,③ 反向后代口径);L4 = 组合根 */
export type IndexReadinessLayer = 'python-index' | 'composition-roots';

/**
 * IDXRECON-17: the readiness face of the shared contract
 * (`queryReadinessContract.ts`), with the layer names typed to this index.
 */
export interface IndexLayerReadiness extends Omit<ReadinessFace, 'missing'> {
  /** partial 时缺哪层(显式声明);ready 时为空 */
  readonly missing: readonly IndexReadinessLayer[];
}

/** 查询腰部 arm 的就绪态:l3/l4 true = 该层可作答(含 SWR stale 供答);null = 到截止期仍缺 */
export interface QueryLayerReadiness {
  readonly l3Ready: boolean | null;
  readonly l4Ready: boolean | null;
  readonly l3Missing: IndexReadinessLayer | null;
  readonly l4Missing: IndexReadinessLayer | null;
}

/** One defining class on the MRO-CHAIN chain (class + the method definition's landing point) */
export interface MroChainEntry {
  readonly className: string;
  readonly filePath: string;
  readonly line: number;
  readonly character: number;
}

/**
 * MRO-CHAIN (user order 2026-11-18, "deriving the execution order of mixin
 * traversal calls"): one chain = the complete set of defining classes for
 * methodName along the MRO order, from one root class's viewpoint. The
 * execution order of both `for cls in __mro__` traversal dispatch and super()
 * relay equals "the MRO order filtered down to the classes that define that
 * method" -- statically derivable (C3 is determined by the base declaration
 * order); the chain order is the execution order, and the first entry is the
 * most-derived definer.
 */
export interface MroMethodChain {
  /** The viewpoint root class (the composition root itself / its descendants, or the static class itself) */
  readonly rootClassName: string;
  readonly entries: ReadonlyArray<MroChainEntry>;
}

/**
 * Workspace Python class index: scans *.py on demand to build
 * className -> definition lists, invalidating per file on change. Every query
 * goes through the cache, with no repeated parsing on hot paths.
 *
 * PR5 (removing the whole-repo block):
 * - file discovery / parsing moved into the IndexScheduler: the first scan is
 *   a background full task (a keyed discovery task + chunked full-reindex
 *   tasks), subject to interactive throttling, so the first request no longer
 *   waits for the full scan to complete;
 * - Definition first consults the snapshot + the built index, and the files a
 *   request needs (the query file / the same directory / import candidates /
 *   same-named class files) are parsed on demand as RequestLocal single-file
 *   tasks, with the background filling in the full scan;
 * - composition root derivation carries an mtime content cache (re-deriving
 *   unchanged XML/def does not re-read them) and records the source files in
 *   the SemanticDependencyGraph (PR4), so invalidation is cut off per graph
 *   and never triggers a whole-repo rebuild;
 * - explicit version numbers: the five axes
 *   classes/bases/methods/mro/compositionRoots increment independently, so
 *   tests and callers can assert "which kind of change moved which derivation
 *   layer".
 */
export type PythonIndexVersionKey =
  | 'classes'
  | 'bases'
  | 'methods'
  | 'mro'
  | 'compositionRoots';

export type PythonIndexVersions = Record<PythonIndexVersionKey, number>;

/** Node key of the composition-root derived product in the dependency graph (PR4 SemanticDependencyGraph; body in pythonCompositionRoots.ts) */
import { assignmentsByName, COMPOSITION_ROOTS_NODE } from './pythonCompositionRoots';
export { COMPOSITION_ROOTS_NODE };

/** Scan-chunk shape constants: bodies in pythonScanEngine.ts (tests import through this facade) */
export { SCAN_CHUNK_SIZE, SCAN_INTERACTIVE_COOLDOWN_MS, scanChunkYieldDelayMs } from './pythonScanEngine';
import { SCAN_RETRY_BACKOFF_MS } from './pythonScanEngine';

/**
 * RUST-031: the explicit-degradation face for oversized files / a backlog over
 * budget. A parse-backlog byte budget (IDE-RES-002, 8MiB on the host side)
 * rejection is a capability limit rather than a fault -- the file does not
 * enter the index this round, hover / definition / completion may be missing or
 * stale, and the user must be able to see that; it must not land only in a log
 * that is off by default. Only one warning per file within a session (bounded
 * at 50, evicting the oldest beyond that); non-capability-limit errors such as
 * worker shutdown (a full rejection while disposing in the window-closing
 * phase) raise no warning, zero noise.
 */
const DEGRADED_NOTICE_LIMIT = 50;
const degradedNoticed = new Set<string>();
const DEGRADED_BUDGET_PREFIX = 'Python parse backlog byte budget exceeded';

/** For tests: clear the degradation-warning de-duplication table (does not touch the index instance itself) */
export function resetDegradedParseNoticeForTests(): void {
  degradedNoticed.clear();
}

function noteDegradedParse(filePath: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.startsWith(DEGRADED_BUDGET_PREFIX)) { return; }
  if (degradedNoticed.has(filePath)) { return; }
  degradedNoticed.add(filePath);
  if (degradedNoticed.size > DEGRADED_NOTICE_LIMIT) {
    const oldest = degradedNoticed.values().next().value;
    if (oldest !== undefined) { degradedNoticed.delete(oldest); }
  }
  void vscode.window.showWarningMessage(
    `KBEngine: ${path.basename(filePath)} 超出解析积压预算,该文件的索引解析已降级`
    + '(悬停/定义/补全可能缺失或不更新);后续编辑会自动重试。'
  );
}

export class PythonClassIndex {
  readonly importIndex = new PythonImportIndex();
  fileCache = new Map<string, { version: number; parsed: ParsedPythonFile }>();
  byName = new Map<string, PythonClassDef[]>();
  /** Coordinating promise for the background full scan (discovery + chunked parsing; a failure clears it to allow a retry, never caching an illusion) */
  scanPromise: Promise<void> | null = null;
  /** Completed generation of the background full scan (single-flight terminal state; body in pythonScanEngine.ts) */
  scanCompletedGeneration = -1;
  /** PR3/PR5: injected scheduler (an extension-shared instance; builds its own when constructed standalone) */
  scheduler: IndexScheduler;
  /** PR4: the Python-side dependency graph (composition-root derived products -> xml / def / py sources carrying instance assignment) */
  readonly dependencyGraph = new SemanticDependencyGraph();
  /** Composition root derivation results (lazily built; cleared and re-derived when entity registration / types / entity definitions change) */
  rootsMap: CompositionRootMap | null = null;
  rootsByScope = new Map<string, CompositionRootMap>();
  rootsPromise: Promise<void> | null = null;
  /**
   * IDXRECON-09 stale-while-revalidate: 输入变更(resetRoots)不再立即清空派生结果——
   * 旧值继续供查询(stale 可答),后台重推完成后原子切换。rootsMap/rootsByScope 保留
   * 上一代快照,rootsStale 标记「已过期待重推」;真删除场景(全量 invalidate/
   * removeRoot)才硬清。
   */
  rootsStale = false;
  /**
   * IDXRECON-09 真删除代:仅全量 invalidate / removeRoot 清时 +1。在途派生
   * 落地前复核此代——硬清后不得把已摘除根的结果复活(与软失效的 stale 供值分流)。
   */
  rootsHardGeneration = 0;
  /** IDXRECON-08: 自上次落地以来失效过的元数据文件(resetRoots('metadata') 入账;stale 复用只核这批) */
  rootsDirtyMetaFiles = new Set<string>();
  /** IDXRECON-08: 自上次落地以来赋值桥是否失效过(resetRoots('assignments') 入账) */
  rootsAssignmentsDirty = false;
  /** IDXRECON-08: 落地时的元数据内容哈希表(路径 -> FNV-1a(内容)),stale 复用逐文件比对 */
  rootsLandedMetaHashes = new Map<string, string>();
  /**
   * IDXRECON-08: 派生输入指纹 = 实例赋值桥(assignmentsToken) + 元数据读入内容
   * (entities.xml/.def/types.xml 路径+内容哈希)。落地时记录;重推前比对,
   * 指纹未变 = 零重算直接复用旧快照(重读 0、derive 0)。
   */
  rootsLandedFingerprint: string | null = null;
  /** IDXRECON-08 快速通道:上一次落地时的赋值桥 token(纯 py 赋值复位的零成本判定) */
  rootsLandedAssignments: string | null = null;
  /** IDXRECON-20: the assignment bridge as `(file, variable=class)` rows recorded at landing (input of the shared fingerprint). */
  rootsLandedAssignmentRows: Array<readonly [string, string]> = [];
  /** IDXRECON-09: 最近一次 resetRoots 的成因(py 赋值桥变 / 元数据变 / 其他),决定指纹判定走哪条通道 */
  rootsResetReason: 'assignments' | 'metadata' | 'other' = 'other';
  /** IDXRECON-08/10: 派生落地计数(验收:单次派生尝试 ≤2,真机日志无「第 N 次尝试落地」N>2) */
  compositionRootsLanded = 0;
  /** IDXRECON-08: 零重算复用次数(未失效快步返回 + stale 指纹比对命中) */
  compositionRootReuses = 0;
  /** IDXRECON-08: stale 重推前指纹比对命中(元数据失效但内容未变)的子集计数 */
  compositionRootFingerprintReuses = 0;
  /** IDXRECON-10 收敛面:每次落地的 { landing: 第几次落地, attempts: 生尝试轮数 }(attempts ≤2) */
  compositionRootLands: Array<{ landing: number; attempts: number }> = [];
  /** IDXRECON-12: 就绪态变更订阅方(partial↔ready 翻转广播) */
  private readinessListeners = new Set<() => void>();
  /** IDXRECON-12: 上次广播的就绪态(仅翻转才发通知,不发逐文件噪声);构造态=partial(两层皆缺) */
  private lastNotifiedReadiness: ReadinessState = 'partial';
  revisions = new Map<string, number>();
  generation = 0;
  scanGeneration = 0;
  documents = new Map<string, Pick<vscode.TextDocument, 'fileName' | 'version' | 'getText'>>();
  /**
   * IDXRECON-03/04: MRO 缓存条目版本戳化（读时校验、惰性失效，替代写路径逐条删）。
   * 每条缓存记录计算时的判据快照（解析途经/候选文件 -> 文件版本戳；名字回退名字 ->
   * 名字版本戳）。读取时判据失配即弃用并顺手删除——写路径（commitParsedFile/
   * unindexFile/invalidate/removeRoot）只 bump 对应版本戳（O(1)），不再调用任何
   * 定向失效函数：`invalidateMroForFile`/`invalidateMroForNames`/`mroDeps`/
   * `mroIncomplete`/`mroNameDeps` 全部退役（原单次冷请求 1008 次失效刷屏即消失）。
   * `invalidateMroForFile` 计数探针保留（IDXRECON-02 口径），恒为 0 即达标。
   */
  private mroCache = new Map<string, {
    mro: PythonClassDef[];
    /** 判据: 解析途经文件（trace.files ∪ 链上节点文件 ∪ 名字回退候选文件）-> 计算时文件版本戳 */
    critFiles: Map<string, number>;
    /** 判据: 名字回退解析涉及的名字 -> 计算时名字版本戳 */
    critNames: Map<string, number>;
    /** IDXRECON-06: LRU 时间戳（最近一次命中/写入;容量超限时按 usedAtMs 淘汰最旧） */
    usedAtMs: number;
  }>();
  /**
   * IDXRECON-06: mroCache 容量上限（条目数）。惰性失效会滞留过期条目,由
   * LRU 溢出淘汰 + `compactMroCache()` 有界清扫回收;风暴期绝不触发全量清
   * （clearMro 只由全量 invalidate 走）。上限取 8192:大仓 MRO 热集远小于此,
   * 真正的兜底是「溢出淘汰最旧」而非卡住内存（对齐 defParser MAX_PARSED_
   * DOCUMENT_CACHE_ENTRIES 的 LRU 判例,IDE-REV-031/ADVREV-20 口径）。
   */
  private static MRO_CACHE_MAX_ENTRIES = 8192;
  /** IDXRECON-06: 单次有界清扫的最大删除量（避免在请求路径上做 O(缓存) 全扫） */
  private static MRO_COMPACT_MAX_SWEEP = 256;
  /** IDXRECON-06: 每 N 次 mroCache 写入摊还一轮有界压缩清扫 */
  private static MRO_COMPACT_SWEEP_INTERVAL = 64;
  private mroCompactSweptTotal = 0;
  private mroCacheWritesSinceCompact = 0;
  /** 文件版本戳: 该文件索引状态结构性变化（签名门内提交/首扫/移除）即 +1 */
  private mroFileEpochs = new Map<string, number>();
  /** 名字版本戳: 该名字的 byName 候选集合变化（增删同名类）即 +1 */
  private mroNameVersions = new Map<string, number>();
  /** IDXRECON-02: invalidateMroForFile invocation counter -- the new model never calls it (恒 0 = 刷屏消失的证明); kept for the real-machine anchor assertion */
  private invalidateMroCallCount = 0;

  clearMro(): void {
    this.mroCache.clear();
    this.mroFileEpochs.clear();
    this.mroNameVersions.clear();
  }

  /** 文件结构性变化（替代旧 invalidateMroForFile 的写路径职责：只 bump 版本戳） */
  bumpMroFileEpoch(filePath: string): void {
    this.mroFileEpochs.set(filePath, (this.mroFileEpochs.get(filePath) ?? 0) + 1);
  }

  /** byName 候选集合变化（替代旧 invalidateMroForNames 的写路径职责） */
  bumpMroNameVersions(names: Iterable<string>): void {
    for (const name of names) {
      this.mroNameVersions.set(name, (this.mroNameVersions.get(name) ?? 0) + 1);
    }
  }

  /** 读时校验: 判据快照与当前版本戳逐一比对，任一失配即过期 */
  private mroEntryValid(entry: { critFiles: Map<string, number>; critNames: Map<string, number> }): boolean {
    for (const [file, epoch] of entry.critFiles) {
      if ((this.mroFileEpochs.get(file) ?? 0) !== epoch) { return false; }
    }
    for (const [name, epoch] of entry.critNames) {
      if ((this.mroNameVersions.get(name) ?? 0) !== epoch) { return false; }
    }
    return true;
  }

  /**
   * IDXRECON-06: 容量上限 LRU 淘汰（对齐 defParser evictParsedDocumentCacheOverflow 判例）。
   * 只在写入后触发;淘汰最旧 usedAtMs 的条目直到回到上限内,保留至少 1 条
   * （防单条大缓存被拖死的口径同 IDE-SNP-007）。风暴期(编辑中连续写入)只是
   * 淘汰最旧,绝不触发全量清。
   */
  private evictMroOverflow(): void {
    while (this.mroCache.size > 1 && this.mroCache.size > PythonClassIndex.MRO_CACHE_MAX_ENTRIES) {
      let oldestKey: string | null = null;
      let oldestUsedAtMs = Number.POSITIVE_INFINITY;
      for (const [key, entry] of this.mroCache) {
        if (entry.usedAtMs < oldestUsedAtMs) {
          oldestKey = key;
          oldestUsedAtMs = entry.usedAtMs;
        }
      }
      if (!oldestKey) { break; }
      this.mroCache.delete(oldestKey);
    }
  }

  /**
   * IDXRECON-06: 有界压缩清扫——回收「已过期但再也没被读到」的滞留条目
   * （读时校验只删被读到的过期条目,冷条目滞留靠这里回收）。每次至多扫
   * MRO_COMPACT_MAX_SWEEP 条（插入序≈最旧优先,近似 LRU 顺序）,删判据失配
   * 条目;O(sweep) 有界,绝不 O(缓存) 全扫。由写路径按摊还节奏触发
   * （每 MRO_COMPACT_SWEEP_INTERVAL 次写入扫一轮）,等价「低优先级压缩任务」
   * 而无需占调度器槽位。
   */
  private compactMroCache(): void {
    let swept = 0;
    for (const key of this.mroCache.keys()) {
      if (swept >= PythonClassIndex.MRO_COMPACT_MAX_SWEEP) { break; }
      swept += 1;
      const entry = this.mroCache.get(key);
      if (entry && !this.mroEntryValid(entry)) {
        this.mroCache.delete(key);
        this.mroCompactSweptTotal += 1;
      }
    }
  }

  /** IDXRECON-06: IDE-REV-031 口径容量量规（条目数/上限/累计清扫数;长会话内存曲线稳定性的断言面） */
  getMroCacheGauge(): { entries: number; maxEntries: number; sweptTotal: number } {
    return {
      entries: this.mroCache.size,
      maxEntries: PythonClassIndex.MRO_CACHE_MAX_ENTRIES,
      sweptTotal: this.mroCompactSweptTotal
    };
  }

  /**
   * IDXRECON-08/10: 组合根派生面量规(真机验收/测试断言面)。
   * - landed: 地次数;landAttempts: 每次落地的尝试轮数(IDXRECON-10 ≤2)
   * - reuses: 零重算复用次数;fingerprintReuses: 其中 stale 纹比对命中
   * - stale: 当前是否处于「已过期待重推」(SWR 供值中)
   */
  getCompositionRootsGauge(): {
    landed: number;
    landAttempts: number[];
    reuses: number;
    fingerprintReuses: number;
    stale: boolean;
  } {
    return {
      landed: this.compositionRootsLanded,
      landAttempts: this.compositionRootLands.map(item => item.attempts),
      reuses: this.compositionRootReuses,
      fingerprintReuses: this.compositionRootFingerprintReuses,
      stale: this.rootsStale
    };
  }

  // ------------------------- IDXRECON-12 ready/partial 两态接口 -------------------------

  /**
   * R4 查询只声明依赖:needs(composition-roots / python-index) → 回 ready | partial
   * (缺哪层显式声明)。无参 = 两层都查。就绪 ≠ 新鲜:SWR stale 快照也算就绪(可作答),
   * 新鲜度由 IDXRECON-15 版本图另行声明。
   */
  readinessFor(needs?: { compositionRoots?: boolean; pythonIndex?: boolean }): IndexLayerReadiness {
    return readinessFace(new Map<IndexReadinessLayer, boolean | null>([
      ['python-index', this.scanCompletedGeneration === this.scanGeneration],
      ['composition-roots', this.rootsMap !== null]
    ]), { needs }) as IndexLayerReadiness;
  }

  /**
   * 就绪态变更通知(partial→ready / ready→partial):消费方订阅后按需重发请求
   * (CodeLens 链、诊断等自愈),替代「查询里死等」。
   */
  onReadinessChanged(listener: () => void): vscode.Disposable {
    this.readinessListeners.add(listener);
    return { dispose: () => { this.readinessListeners.delete(listener); } };
  }

  /**
   * 就绪态翻转检测(唯一发通知的口):任何落地/失效/扫描代前进后调用,只在
   * ready|partial 真翻转时广播(不发逐文件噪声)。
   */
  notifyReadinessIfFlipped(): void {
    const now = this.readinessFor();
    // L3-miss counter: a partial transition where the python index is the missing layer.
    if (now.missing.includes('python-index')) { this.readinessMisses += 1; }
    const before = this.lastNotifiedReadiness;
    this.lastNotifiedReadiness = now.state;
    if (before === now.state) { return; }
    for (const listener of [...this.readinessListeners]) {
      try { listener(); } catch { /* 单个订阅方异常不得影响其余订阅方 */ }
    }
  }

  /**
   * IDXRECON-12 查询腰部就绪态探询:②组合根 / ③全仓扫描两层在**同一截止期**内并联
   * 等待(墙钟 = max 不是 sum,旧的串行双 raceWithBudget 各开全窗 = 预算堆叠,退役)。
   * 就绪即返回 true;到截止期仍缺 = null(l3Missing/l4Missing 显式),调用方按
   * 「缺哪层」标 partial(IDE-IDX-018:partial 不得当权威否定)。就绪态探询不登记
   * hover-budget 超时记录(「就绪态回答」与「预算失败」分开;各窄窗计时层仍保留)。
   */
  private async waitForLayers(
    label: string,
    needs: { compositionRoots?: boolean; pythonIndex?: boolean },
    deadlineMs: number,
    token?: vscode.CancellationToken
  ): Promise<QueryLayerReadiness> {
    const startedAt = Date.now();
    const remaining = (): number => Math.max(0, deadlineMs - (Date.now() - startedAt));
    const unbounded = deadlineMs <= 0; // 对齐 raceWithBudget 的 no-gate 判据:预算不设闸 = 等到完成
    const wait = async (
      run: () => Promise<void>,
      ready: () => boolean
    ): Promise<boolean | null> => {
      if (token?.isCancellationRequested) { return null; }
      if (ready()) {
        // 就绪即答,但不得吞掉 run() 的后台推进:就绪判据是落地态,SWR stale
        // 快照也算就绪——若短路连 run() 都不发,stale 快照的重推永远不起跑
        // (ensureCompositionRoots 是唯一重推触发点;2026-12-10 G4 红根因:
        // 赋值桥文件晚入库后根名快照停在实例符号,查询永远读旧快照)。
        // fire-and-forget:原子切换后下一次查询自动见新值。
        void Promise.resolve(run()).catch(() => undefined);
        return true;
      }
      const ms = unbounded ? 0 : remaining();
      if (!unbounded && ms <= 0) { return null; }
      let timer: NodeJS.Timeout | undefined;
      let onStopped: vscode.Disposable | undefined;
      try {
        await Promise.race([
          run(),
          new Promise<void>(resolve => {
            if (!unbounded) { timer = setTimeout(resolve, ms); }
            onStopped = token?.onCancellationRequested?.(() => resolve());
          })
        ]);
      } catch {
        // 索引侧异常 = 该层本轮不可作答,与超时同口径(partial)
      } finally {
        if (timer) { clearTimeout(timer); }
        onStopped?.dispose();
      }
      return ready() ? true : null;
    };
    // 两层并联共享同一截止期(墙钟 = max 不是 sum):任一层先就绪即用,缺层由
    // l3Missing/l4Missing 显式带出
    const l4Task = needs.compositionRoots !== false
      ? wait(() => this.ensureCompositionRoots(), () => this.rootsMap !== null)
      : Promise.resolve(true as boolean | null);
    const l3Task = needs.pythonIndex !== false
      ? wait(() => this.ensureScanned(), () => this.scanCompletedGeneration === this.scanGeneration)
      : Promise.resolve(true as boolean | null);
    const [l3, l4] = await Promise.all([l3Task, l4Task]);
    jumpLog('debug', () =>
      `查询就绪态探询 ${label}: l3=${l3 === true ? 'ready' : 'missing'} l4=${l4 === true ? 'ready' : 'missing'} ${Date.now() - startedAt}ms`);
    return {
      l3Ready: l3,
      l4Ready: l4,
      l3Missing: l3 === true ? null : 'python-index',
      l4Missing: l4 === true ? null : 'composition-roots'
    };
  }
  // IDXRECON-13: in-flight load/reload de-duplication and the close-reload
  // bookkeeping live in IndexScheduler's keyed singletons (load:* / reload:*);
  // the old stagedRequests / closeReloads Map+Promise gates are retired.
  /** Composition root derivation epoch: increments on each resetRoots (used to judge stability under concurrent derivation) */
  rootsEpoch = 0;
  /** The whole-repo .py list from the most recent discovery task (in discovery order; shared by staging sorting and the scan) */
  discoveredFiles: vscode.Uri[] | null = null;
  /** The scan generation discoveredFiles belongs to (a new generation forces re-discovery) */
  discoveredGeneration = -1;
  /**
   * RESP-002: single-flight discovery (keyed by generation). Waiting on
   * discovery does not occupy a scheduler execution slot -- if the scheduler's
   * single concurrency slot were held by the await of a repo-wide findFiles, a
   * RequestLocal known-path fill-up could only queue up too (it yields the event
   * loop asynchronously, but not the execution slot). A generation guard keeps
   * a late result out of the cache; a failure is not cached (the next call
   * re-discovers).
   */
  discoveredInFlight: { generation: number; promise: Promise<void> } | null = null;
  /**
   * File discovery order (a synchronous mark taken at the load entry point):
   * used for cross-file ordering of ③'s reverse candidates. Chunked loading is
   * Promise.all concurrency (:837), so completion order flips with IO timing --
   * without the mark the candidate order is indeterminate (the CI 40470720225
   * red case: the same two candidates differed only in order). The discovery
   * order settles it.
   */
  fileOrder = new Map<string, number>();
  nextFileOrder = 0;
  /**
   * Files left behind by chunks cancelled / failed during a full scan ->
   * attempts so far. A chunk failure is no longer swallowed silently while the
   * scan generation is still marked complete (that would leave this batch
   * permanently absent without ever being parsed and with no later retry);
   * later queries use this table for a targeted fill-up parse, re-running only
   * these few files instead of rescanning the whole repo.
   */
  pendingScanRetries = new Map<string, number>();
  /** Whether a chunk for the pending retry is already queued (prevents re-queueing on every query) */
  /** NAV-BURST-001: retry backoff base (ms); overridable by tests */
  static SCAN_RETRY_BACKOFF_MS = SCAN_RETRY_BACKOFF_MS;
  /** NAV-BURST-001: earliest Date.now() at which the next pending-retry round may be booked */
  scanRetryNotBefore = 0;
  /**
   * Query-side cap for waiting on a booked disk reload after a document closes.
   * A slow/re-queued reload must never stall an interactive F12: the query
   * continues against the already-indexed files, and the reload converges in
   * the background (the next query naturally sees the fresh content).
   */
  /**
   * IDXRECON-09 stale-while-revalidate:已有旧值可答时,对组合根重推的等待
   * 上限(ms)。超时旧值先供(查询不停摆),重推后台完成原子切换,下一次查询
   * 见新值;无旧值(冷首推)不适用此帽——首推仍全量等待。
   */
  /**
   * F12 (Alt+<- round trip) must never sit silently in front of the on-demand
   * staging queue. Every staging phase (target file, import candidates, sibling
   * files) is bounded by this budget: on timeout the query proceeds with the
   * cache it already has; the enqueued loads keep running in the scheduler and
   * the next query sees them. Without this, one slow background chunk puts the
   * second jump behind up to 64 file loads with no log line at all.
   */
  // (close reloads: scheduler keyed `reload:<file>` singletons; queries wait
  // on the in-flight set with the same CLOSE_RELOAD_QUERY_BUDGET_MS cap)
  /**
   * SCAN-RESUME-001: full-scan checkpoint controller (optional; the wiring
   * layer injects the index-cache directory). A checkpoint is written when a
   * chunk completes, so after an interruption files whose fingerprints match are
   * adopted straight away (the direct-take path) and only the rest is scanned.
   */
  scanProgress?: ScanProgressController;
  /** SCAN-RESUME-001 test face: resume statistics from the last full scan (adopted / actually scanned counts) */
  lastScanResumeStats: { adopted: number; scanned: number } | null = null;
  /** Content cache of composition root sources (mtime+size fingerprint; re-deriving an unchanged file does not re-read it) */
  rootsContentCache = new Map<string, { mtimeMs: number; size: number; content: string }>();
  /** INDEX-DISCIPLINE-001 ③: syntax gate switch (injected at the wiring point; on by default) */
  syntaxGateEnabled: () => boolean;
  /** INDEX-DISCIPLINE-001 ③: running total of syntax-gate interceptions (how often a broken file was kept out of the index) */
  syntaxGateSkipped = 0;
  /** Explicit derivation version axes (④): to assert "which kind of change moved which layer" */
  indexVersions: PythonIndexVersions = {
    classes: 0, bases: 0, methods: 0, mro: 0, compositionRoots: 0
  };

  constructor(scheduler?: IndexScheduler, scanProgress?: ScanProgressController,
    /** INDEX-DISCIPLINE-001 ③: reading the syntax gate switch (on by default; the wiring point injects the real configuration). */
    syntaxGateEnabled?: () => boolean
  ) {
    this.scheduler = scheduler ?? new IndexScheduler();
    this.scanProgress = scanProgress;
    this.syntaxGateEnabled = syntaxGateEnabled ?? (() => true);
  }

  /** INDEX-DISCIPLINE-001 ③: running total of syntax-gate interceptions (a status-bar tooltip observation face). */
  getSyntaxGateSkippedCount(): number {
    return this.syntaxGateSkipped;
  }

  /** SCAN-RESUME-001: checkpoint-resume statistics from the last full scan (adopted / actually scanned; a test assertion face) */
  getScanResumeStatsForTests(): { adopted: number; scanned: number } | null {
    return this.lastScanResumeStats;
  }

  /** Explicit version query (tests / telemetry): asserting that a change touched only the affected derivation layer */
  getIndexVersion(key: PythonIndexVersionKey): number {
    return this.indexVersions[key];
  }

  getIndexVersions(): PythonIndexVersions {
    return { ...this.indexVersions };
  }

  /** IDXRECON-02: invalidateMroForFile running total (invalidation-storm counter; test/telemetry face, zero cost beyond one increment per call) */
  getInvalidateMroCallCount(): number {
    return this.invalidateMroCallCount;
  }

  /**
   * INDEX-READY-FASTPATH observability: a one-line snapshot of the index's
   * live state, emitted at the definition entry so a slow jump can be
   * attributed to one concrete axis (a scan that keeps restarting, a root
   * derivation that keeps being reset, files being withdrawn, or a scheduler
   * queue that never drains) instead of guessed from silence.
   */
  getHealthSnapshot(): string {
    // The counters stay first and unchanged, so readers pinned to `files=...`
    // keep matching; the IDXRECON-15 version graph trails as `graph=<...>`.
    const sched = this.scheduler.getStatus();
    const counters = `files=${this.fileCache.size} mro=${this.mroCache.size} ` +
      `scan=${this.scanGeneration}/${this.scanCompletedGeneration}${this.scanPromise ? '/running' : ''} ` +
      `epoch=${this.rootsEpoch} roots=${this.rootsMap ? (this.rootsStale ? 'stale' : 'ready') : this.rootsPromise ? 'deriving' : 'none'} ` +
      `reload=${this.scheduler.inflightKeys('reload:').length} staged=${this.scheduler.inflightKeys('load:').length} ` +
      `queue=${sched.queued}${sched.running ? `+running:${sched.running.kind}` : ''}`;
    // IDXRECON-15: answers served from a cold index (budget exhausted) are countable here, so a
    // partial-first-press pattern stays visible after the per-request logs rotate out.
    const partial = coldIndexPendingSummary();
    return `${counters} graph=[${this.getVersionGraph()}]${partial ? ` partial=${partial}` : ''}`;
  }

  /** Times the python index was missing (query answers + readiness broadcasts) -- the L3-miss counter of the version graph */
  private readinessMisses = 0;

  /**
   * IDXRECON-15 version graph (R5): one line per derivation layer, so "who waits
   * on whom / what went stale" reads off directly instead of being re-derived
   * from jumpLog:
   *  - L1 v   content parse version (file revisions committed);
   *  - L2 v   class-graph version (classes/bases/methods/imports);
   *  - L3(v,miss) MRO version and how many times the python index was missing
   *           since start -- a query answer or a readiness broadcast that came
   *           back without it (a non-completing scan shows up as misses);
   *  - L4 root composition version + input fingerprint + reuse state; the
   *           fingerprint is an FNV-1a digest of the derivation inputs unless
   *           nothing landed yet (none);
   *  - L5     consumer caches (CodeLens chains) are not held by this index.
   */
  getVersionGraph(): string {
    const g = this.versionGraphState();
    const l4 = `L4 v${g.l4.version} fp=${g.l4.fingerprint} ` +
      (g.l4.state === 'absent' ? 'absent' : g.l4.state);
    return `L1 v${g.l1} L2 v${g.l2.classes}/${g.l2.bases}/${g.l2.methods} ` +
      `L3(v${g.l3.version},miss=${g.l3.misses}) ${l4} L5 n/a`;
  }

  /** IDXRECON-20: the version graph as data (the same values the one-line graph prints). */
  versionGraphState(): VersionGraphSnapshot {
    const versions = this.indexVersions;
    // L1 has no explicit axis: the newest file revision is the L1 read version.
    let l1 = 0;
    for (const revision of this.revisions.values()) { if (revision > l1) { l1 = revision; } }
    return {
      l1,
      l2: { classes: versions.classes, bases: versions.bases, methods: versions.methods },
      l3: { version: versions.mro, misses: this.readinessMisses },
      l4: {
        version: versions.compositionRoots,
        fingerprint: this.versionGraphFingerprint(),
        state: this.rootsMap === null ? 'absent' : this.rootsStale ? 'stale' : 'fresh'
      },
      l5: 'n/a'
    };
  }

  /**
   * IDXRECON-20: the L4 fingerprint cell, from the shared definition fed both
   * L4 faces -- the landing record (when one exists) and the live inputs; a
   * differing live value means the input moved since landing.
   */
  private versionGraphFingerprint(): string {
    if (this.rootsLandedAssignments === null) {
      if (this.fileCache.size === 0 && this.rootsContentCache.size === 0) { return 'none'; }
      return sharedVersionGraphFingerprint(this.liveAssignmentRows(), this.liveMetadataHashes());
    }
    const landed = sharedVersionGraphFingerprint(this.rootsLandedAssignmentRows, [...this.rootsLandedMetaHashes]);
    const current = sharedVersionGraphFingerprint(this.liveAssignmentRows(), this.liveMetadataHashes());
    return current === landed ? landed : `${landed}/${current}`;
  }

  liveAssignmentRows(): Array<readonly [string, string]> {
    const rows: Array<readonly [string, string]> = [];
    for (const [file, { parsed }] of this.fileCache) {
      for (const item of parsed.instanceAssignments) {
        rows.push([file, `${item.variable}=${item.className}`]);
      }
    }
    return rows;
  }

  /** IDXRECON-20: metadata content hashes, from the landing record once it exists, else the live read cache. */
  private liveMetadataHashes(): Array<readonly [string, string]> {
    if (this.rootsLandedAssignments !== null) { return [...this.rootsLandedMetaHashes]; }
    const live: Array<readonly [string, string]> = [];
    for (const [file, entry] of this.rootsContentCache) {
      if (/\.(xml|def)$/i.test(file)) { live.push([file, metadataFileHash(entry.content)]); }
    }
    return live;
  }

  /** PR4 dependency graph access face (invalidation-plan forensics / tests) */
  getDependencyGraph(): SemanticDependencyGraph {
    return this.dependencyGraph;
  }

  /** Entry point for backgrounding the first scan: the scheduler takes over discovery + chunked parsing, returning immediately without waiting for completion */
  scheduleBackgroundScan(): void {
    void this.ensureScanned();
  }

  /** Full-scan progress detail sink (the same shape as WARM-VISIBILITY-004):
   * injected by waitForInitialScan(onProgress) and read live when pyProgress is
   * emitted; null = no waiter, zero overhead. Cleared when attached emission
   * reaches a terminal state (an identity comparison prevents wiping out a new
   * waiter's injection by mistake). */
  scanDetailSink: ((detail: string) => void) | null = null;

  /**
   * Wait for the full scan to finish (the acceptance checklist / test face;
   * aligned with EntityMappingManager.waitForInitialScan semantics). The
   * production request path does not call it -- a Definition's first query does
   * not wait for the full scan; only callers needing whole-repo-criterion
   * results (acceptance assertions / class-name enumeration / the background
   * warm-up phase) wait. onProgress passes through a per-file throttled
   * "python class index N/M" progress (user order 2026-11-23: the class index
   * enters the status bar).
   */
  waitForInitialScan(onProgress?: (detail: string) => void): Promise<void> {
    if (onProgress) {
      this.scanDetailSink = onProgress;
    }
    return this.ensureScanned().finally(() => {
      if (this.scanDetailSink === onProgress) {
        this.scanDetailSink = null;
      }
    });
  }

  classKey(cls: PythonClassDef): string {
    return `${cls.filePath}::${cls.qualifiedName ?? cls.name}::${cls.startLine}`;
  }

  private compatibleContext(candidate: PythonClassDef, context: PythonClassDef): boolean {
    const parts = (file: string) => file.replace(/\\/g, '/').match(/^(.*\/scripts)\/([^/]+)\//);
    const left = parts(candidate.filePath), right = parts(context.filePath);
    if (left && right) {
      if (left[1] !== right[1]) { return false; }
      const roles = new Set(['base', 'cell', 'client', 'bots']);
      if (roles.has(left[2]) && roles.has(right[2])) { return left[2] === right[2]; }
    }
    return true;
  }

  /** Resolve an import against module paths, never against unrelated class names. */
  private resolveSymbol(filePath: string, expression: string, seen = new Set<string>(), owner?: PythonClassDef,
    trace?: { files: Set<string>; names: Set<string> }): PythonClassDef | null {
    const key = `${filePath}::${expression}`;
    if (seen.has(key)) { return null; }
    seen.add(key);
    // MRO dependency tracking: every file the resolution passed (including re-export intermediates) is a dependency
    trace?.files.add(filePath);
    const importedLookup = seen.size > 1;
    const parsed = this.fileCache.get(filePath)?.parsed;
    if (!parsed) { return null; }
    const scope = owner?.qualifiedName?.split('.').slice(0, -1).join('.');
    const localNames = scope ? [`${scope}.${expression}`, expression] : [expression];
    for (const localName of localNames) {
      const local = parsed.classes.filter(cls => cls !== owner &&
        (!owner || cls.startLine < owner.startLine) && (cls.qualifiedName ?? cls.name) === localName).pop();
      if (local) { return local; }
    }
    const [head, ...tail] = expression.split('.');
    const binding = parsed.imports?.get(head);
    if (binding) {
      let symbolTail = tail;
      if (!binding.symbol) {
        // Plain `import a.b.c` binds the top package `a` to the full dotted module
        // `a.b.c` (no `from` symbol). When the looked-up expression walks that same
        // module path (`a.b.c.Class`), the segments after the head that belong to the
        // module are not part of the class symbol -- strip them so the symbol is the
        // bare class name (`Class`), matching Python's `a.b.c.Class` access.
        const moduleSegments = binding.module.split('.').filter(Boolean);
        const headSegment = moduleSegments[0];
        if (head === headSegment) {
          const modulePathTail = moduleSegments.slice(1);
          let strip = 0;
          while (strip < symbolTail.length && strip < modulePathTail.length && symbolTail[strip] === modulePathTail[strip]) {
            strip += 1;
          }
          symbolTail = symbolTail.slice(strip);
        }
      }
      const symbol = [binding.symbol, ...symbolTail].filter(Boolean).join('.');
      // Python imports the first matching module; an absent symbol must not
      // fall through to another role's module with the same basename.
      for (const target of this.importModuleCandidates(filePath, binding.module)) {
        // Candidates not yet loaded before the hit are registered too: their first commit would win ahead and change the result
        trace?.files.add(target);
        if (!this.fileCache.has(target)) { continue; }
        const resolved = this.resolveSymbol(target, symbol, seen, undefined, trace);
        return resolved ?? null;
      }
      return null;
    }
    // A package may expose a child module without re-exporting its classes:
    // `import pkg.mix` and `from pkg import mix` both bind a module receiver.
    if (path.basename(filePath) === '__init__.py' && tail.length) {
      const child = path.join(path.dirname(filePath), head);
      for (const target of [child + '.py', path.join(child, '__init__.py')]) {
        trace?.files.add(target);
        if (this.fileCache.has(target)) { return this.resolveSymbol(target, tail.join('.'), seen, undefined, trace); }
      }
    }
    // Compatibility for implicit KBEngine script bindings: only an unambiguous
    // definition in this runtime context is eligible.
    if (importedLookup) { return null; }
    // Name fallback: the result depends on how many same-name candidates byName holds, so register a name dependency
    trace?.names.add(expression);
    const context = parsed.classes[0];
    const candidates = (this.byName.get(expression) ?? []).filter(cls => cls !== owner &&
      (!context || this.compatibleContext(cls, context)));
    const nearby = candidates.filter(cls => path.dirname(cls.filePath) === path.dirname(filePath));
    return nearby.length === 1 ? nearby[0] : candidates.length === 1 ? candidates[0] : null;
  }

  /** Import module name -> candidate file paths (resolution and on-demand staging share one criterion, order preserved) */
  importModuleCandidates(filePath: string, rawModuleName: string): string[] {
    return pythonImportModuleCandidates(filePath, rawModuleName);
  }

  mroClasses(cls: PythonClassDef): PythonClassDef[] {
    // IDE-RST-009: MRO-segment timing (python-mro-resolve) -- both the
    // cache-hit arm and the C3-linearization arm are counted, with no bypass of
    // the real query criterion
    const mroStartedAt = performance.now();
    const finish = (result: PythonClassDef[]): PythonClassDef[] => {
      recordLanguageServiceOperation('python-mro-resolve', performance.now() - mroStartedAt, {
        fileKind: 'python'
      });
      return result;
    };
    const selfKey = this.classKey(cls);
    const cached = this.mroCache.get(selfKey);
    // IDXRECON-03 读时校验: 判据（途经文件/名字版本戳）失配即弃用并顺手删除,
    // 之后走重算——写路径不再逐条删, 过期条目在读取时自动过期
    if (cached) {
      if (this.mroEntryValid(cached)) {
        cached.usedAtMs = Date.now(); // IDXRECON-06: LRU 命中即触碰
        return finish(cached.mro);
      }
      this.mroCache.delete(selfKey);
    }
    const graph = new Map<string, PythonClassDef>();
    let incomplete = false;
    const trace = { files: new Set<string>(), names: new Set<string>() };
    const visit = (current: PythonClassDef): void => {
      const key = this.classKey(current);
      if (graph.has(key)) { return; }
      const resolved = current.bases.map(base => this.resolveSymbol(current.filePath, base, new Set(), current, trace));
      if (resolved.some(base => !base)) { incomplete = true; }
      const bases = resolved.filter((base): base is PythonClassDef => !!base);
      graph.set(key, { ...current, bases: bases.map(base => this.classKey(base)) });
      bases.forEach(visit);
    };
    visit(cls);
    const result = linearizeC3(this.classKey(cls), key => graph.has(key) ? [graph.get(key)!] : [])
      .map(key => graph.get(key)!).filter(Boolean);
    // 判据快照: 解析途经文件（trace.files ∪ 链上节点文件）+ 名字回退名字。
    // 途经候选文件即使未加载也在 trace.files（其首扫提交 bump 文件版本戳即失效本条）;
    // 未解析 base 的名字在 trace.names（新类出现 bump 名字版本戳即失效本条,等价
    // 旧 mroIncomplete 全量清的语义但不再 O(缓存) 扫描）
    const critFiles = new Map<string, number>();
    for (const file of trace.files) { critFiles.set(file, this.mroFileEpochs.get(file) ?? 0); }
    for (const node of graph.values()) { critFiles.set(node.filePath, this.mroFileEpochs.get(node.filePath) ?? 0); }
    const critNames = new Map<string, number>();
    for (const name of trace.names) { critNames.set(name, this.mroNameVersions.get(name) ?? 0); }
    this.mroCache.set(selfKey, { mro: result, critFiles, critNames, usedAtMs: Date.now() });
    void incomplete; // 不完整态经 critNames/critFiles 表达, 不再需要独立旗标
    // IDXRECON-06: 写入后有界 LRU 淘汰 + 摊还压缩清扫（低优先级压缩任务的写路径等价物）
    this.evictMroOverflow();
    this.mroCacheWritesSinceCompact += 1;
    if (this.mroCacheWritesSinceCompact >= PythonClassIndex.MRO_COMPACT_SWEEP_INTERVAL) {
      this.mroCacheWritesSinceCompact = 0;
      this.compactMroCache();
    }
    return finish(result);
  }

  private lookupClass(cls: PythonClassDef, methodName: string): PythonMethodLocation | null {
    const mro = this.mroClasses(cls);
    for (const provider of mro) {
      const loc = provider.methods.get(methodName);
      if (loc) { return { ...loc, filePath: provider.filePath, className: provider.name,
        mro: mro.map(item => item.name), anchorClass: cls.name }; }
    }
    return null;
  }

  /** Filesystem/configuration events invalidate the scan; open buffers survive. */
  /** Invalidation delegate: body in pythonIndexAdoption.ts (invalidate(index, ...)). */
  invalidate(filePath?: string, changeKind: 'change' | 'create' | 'delete' = 'change'): void {
    pythonIndexAdoptionInvalidate(this, filePath, changeKind);
  }

  /** Root-removal delegate: body in pythonIndexAdoption.ts (removeRoot(index, rootPath)). */
  removeRoot(rootPath: string): number {
    return pythonIndexAdoptionRemoveRoot(this, rootPath);
  }

  /** Re-scan hook delegate: body in pythonIndexAdoption.ts (resetForRescan(index)). */
  resetForRescan(): void {
    pythonIndexAdoptionResetForRescan(this);
  }

  /**
   * Composition-root reset delegate: body in pythonCompositionRoots.ts
   * (resetRoots(index, ...)). Public = the adoption / scan-engine modules call
   * it back through the index (no module-to-module imports).
   */
  resetRoots(reason: 'assignments' | 'metadata' | 'other' = 'other',
    mode: 'soft' | 'hard' = 'soft', sourceFile?: string): void {
    pythonCompositionRootsResetRoots(this, reason, mode, sourceFile);
  }

  /** Disk-change reindex entry delegate: body in pythonIndexAdoption.ts (onFileChanged(index, filePath)). */
  async onFileChanged(filePath: string): Promise<void> {
    return pythonIndexAdoptionOnFileChanged(this, filePath);
  }

  /** Document-close lifecycle delegate: body in pythonIndexAdoption.ts (onDocumentClosed(index, document)). */
  onDocumentClosed(document: vscode.TextDocument): void {
    pythonIndexAdoptionOnDocumentClosed(this, document);
  }

  /** Edit-event registration delegate: body in pythonIndexAdoption.ts (onDocumentChanged(index, document)). */
  async onDocumentChanged(document: vscode.TextDocument): Promise<void> {
    return pythonIndexAdoptionOnDocumentChanged(this, document);
  }

  /** Parse commit delegate: body in pythonIndexAdoption.ts (commitParsedFile(index, ...)). Public = the scan-engine module commits through it. */
  commitParsedFile(filePath: string, parsed: ParsedPythonFile, version: number,
    parseMs: number): void {
    pythonIndexAdoptionCommitParsedFile(this, filePath, parsed, version, parseMs);
  }

  /** Responsive parse commit delegate: body in pythonIndexAdoption.ts (updateFileResponsive(index, ...)). Public = the scan-engine module commits through it. */
  async updateFileResponsive(filePath: string, content: string, version: number,
    revision: number): Promise<void> {
    return pythonIndexAdoptionUpdateFileResponsive(this, filePath, content, version, revision);
  }

  /** Synchronous parse commit delegate: body in pythonIndexAdoption.ts (updateFile(index, ...)); test face. */
  private updateFile(filePath: string, content: string, version: number): void {
    pythonIndexAdoptionUpdateFile(this, filePath, content, version);
  }

  /** Class un-indexing delegate: body in pythonIndexAdoption.ts (unindexFile(index, ...)). Public = the scan-engine module withdraws through it. */
  unindexFile(filePath: string, options: { invalidateNames?: boolean } = {}): void {
    pythonIndexAdoptionUnindexFile(this, filePath, options);
  }

  /** Full scan on the first query (idempotent; a failure does not throw) */
  /** Assignment-bridge token delegate: body in pythonCompositionRoots.ts (test face) */
  assignmentsToken(): string {
    return pythonCompositionRootsAssignmentsToken(this);
  }

  /**
   * Assignment bridge (variable -> class name) delegate: body in
   * pythonCompositionRoots.ts. Public = the composition-roots module resolves
   * root names through it.
   */
  resolveRootClassName(root: string): string {
    return pythonCompositionRootsResolveRootClassName(this, root);
  }


  /**
   * Composition-root derivation delegate: body in pythonCompositionRoots.ts
   * (ensureCompositionRoots(index, ...)). Public = the query face's
   * waitForLayers and the module's rootsContaining both call it.
   */
  async ensureCompositionRoots(): Promise<void> {
    return pythonCompositionRootsEnsure(this);
  }

  /**
   * "Which composition roots include class X" delegate: body in
   * pythonCompositionRoots.ts (rootsContaining(index, className)).
   */
  async rootsContaining(className: string): Promise<string[]> {
    return pythonCompositionRootsContaining(this, className);
  }

  /**
   * Whole-store scan single-flight delegate: body in pythonScanEngine.ts
   * (ensureScanned(index)). Public = the facade's own query faces
   * (scheduleBackgroundScan / waitForInitialScan / findClassesByName ...)
   * and the composition-roots module both call it.
   */
  async ensureScanned(): Promise<void> {
    return pythonScanEngineEnsureScanned(this);
  }

  /** Targeted pending-retry fill-up delegate: body in pythonScanEngine.ts (test face). */
  private schedulePendingScanRetry(): void {
    pythonScanEngineSchedulePendingScanRetry(this);
  }

  /** Generation-keyed discovery delegate: body in pythonScanEngine.ts (ensureDiscovered(index, generation)); monkey-patch face for tests. */
  async ensureDiscovered(scanGeneration: number): Promise<vscode.Uri[]> {
    return pythonScanEngineEnsureDiscovered(this, scanGeneration);
  }

  /** On-demand load delegate: body in pythonScanEngine.ts (test face). */
  loadFileOnDemand(filePath: string): Promise<void> {
    return pythonScanEngineLoadFileOnDemand(this, filePath);
  }

  /** In-place interactive load delegate: body in pythonScanEngine.ts. */
  loadFileNow(filePath: string): Promise<void> {
    return pythonScanEngineLoadFileNow(this, filePath);
  }

  /** Definition-request staging delegate: body in pythonScanEngine.ts. */
  private async stageRequestFiles(filePath: string, token?: vscode.CancellationToken): Promise<void> {
    return pythonScanEngineStageRequestFiles(this, filePath, token);
  }

  /** Class-name backstop fill-up delegate: body in pythonScanEngine.ts. */
  private async stageClassNameFiles(names: string[], token?: vscode.CancellationToken): Promise<void> {
    return pythonScanEngineStageClassNameFiles(this, names, token);
  }

  /** Disk/parse load delegate: body in pythonScanEngine.ts (loadFile(index, ...)). */
  async loadFile(filePath: string, version: number): Promise<boolean> {
    return pythonScanEngineLoadFile(this, filePath, version);
  }

  /** Version-keyed read-only face: a parse result is given only on a cache hit
   * with a matching version, otherwise null (an old generation is never used as
   * the current version; an unknown version (undefined) also gets nothing) */
  getParsedForVersion(filePath: string, version: number | undefined): ParsedPythonFile | null {
    if (version === undefined) { return null; }
    const cached = this.fileCache.get(filePath);
    return cached && cached.version === version ? cached.parsed : null;
  }

  /**
   * INDEX-DISCIPLINE-001 ②: on-demand buffer parsing for the path-keyed query
   * face -- edit events no longer feed the index, so when a query entry sees a
   * registered document whose version is out of step with the cache it parses
   * once on demand (a same-version hit parses nothing; unregistered = a pure
   * disk file passes through at zero cost). This is the compensating face that
   * keeps unsaved-buffer navigation from breaking under "only trust what landed
   * on disk": the index body = the truth on disk, and the queried file itself
   * stays fresh on demand.
   */
  private async ensureBufferFresh(filePath: string): Promise<void> {
    const registered = this.documents.get(filePath);
    if (!registered) { return; }
    if (this.getParsedForVersion(filePath, registered.version) !== null) { return; }
    await this.asyncDocumentParse(registered);
  }

  /** IDE-DIA-003 shared parse face: a same-version hit returns the cached object
   * directly (zero parsing); a miss parses synchronously and books it in the
   * cache by version -- receiver diagnostics and the class index consume the same
   * parse, and a later onDocumentChanged deduplicates the same version instead of
   * each performing a full parse */
  syncDocumentParse(document: Pick<vscode.TextDocument, 'fileName' | 'version' | 'getText'>): ParsedPythonFile {
    const hit = this.getParsedForVersion(document.fileName, document.version);
    if (hit) { return hit; }
    // IDE-REV-001: synchronously committing a new version must synchronously
    // advance the version-generation token and the current document identity --
    // otherwise a following same-version edit notification hits the cache and
    // returns early (without incrementing the token), while an in-flight old
    // version's worker revision guard still compares against the old token and
    // its reply overwrites the published new generation back to the old one; an
    // unregistered identity also makes an on-demand load fall back to stale disk
    // content
    this.revisions.set(document.fileName, (this.revisions.get(document.fileName) ?? 0) + 1);
    this.documents.set(document.fileName, document);
    const parsed = parsePythonFile(document.getText(), document.fileName);
    this.commitParsedFile(document.fileName, parsed, document.version ?? -1, 0);
    return parsed;
  }

  /** IDE-REV-009 asynchronous shared parse face: the consumer face of the
   * receiver diagnostics' asynchronous entry -- a same-version hit is taken
   * directly (zero parsing); a miss goes through updateFileResponsive (256KiB
   * and up enters pythonParserWorker, so the host does not fall into a
   * synchronous whole-file parse), and after the version-keyed commit the same
   * parse is read back for the index's same-version de-duplication. A parse
   * failure (worker disabled / rejected at the backlog byte cap) registers a
   * bounded pending retry exactly as loadFile does and returns null -- the
   * caller aborts this round and never falls back to a host-side synchronous
   * whole-file parse. The revision token and document identity advance
   * synchronously before dispatch (the REV-001 discipline): a concurrent edit
   * advances the token, the in-flight reply is dropped by the
   * updateFileResponsive guard, and a null read-back likewise aborts this
   * round. */
  async asyncDocumentParse(
    document: Pick<vscode.TextDocument, 'fileName' | 'version' | 'getText'>
  ): Promise<ParsedPythonFile | null> {
    const hit = this.getParsedForVersion(document.fileName, document.version);
    if (hit) { return hit; }
    this.revisions.set(document.fileName, (this.revisions.get(document.fileName) ?? 0) + 1);
    const revision = this.revisions.get(document.fileName)!;
    this.documents.set(document.fileName, document);
    try {
      await this.updateFileResponsive(
        document.fileName, document.getText(), document.version ?? -1, revision
      );
    } catch (error) {
      if (!this.pendingScanRetries.has(document.fileName)) {
        this.pendingScanRetries.set(document.fileName, 1);
      }
      // The same capability limit is made explicit only once (sharing the
      // de-duplication table with onDocumentChanged); an oversized file that is
      // only opened and never edited goes through this face and still becomes
      // visible to the user.
      noteDegradedParse(document.fileName, error);
      jumpLog('info', () => `py 异步共享解析未入索引(保留旧索引,已登记待补重试): ${document.fileName}`);
      return null;
    }
    return this.getParsedForVersion(document.fileName, document.version ?? -1);
  }

  async resolveClassBase(document: vscode.TextDocument, expression: string, line?: number,
    token?: vscode.CancellationToken): Promise<PythonClassDef | null> {
    if (token?.isCancellationRequested) { return null; }
    // INDEX-DISCIPLINE-001 ②: buffer freshness for the query face now goes through the on-demand parse face (edit events no longer feed the index; here a same-version hit parses nothing, and a miss parses + commits by version).
    await this.asyncDocumentParse(document);
    // ② PR5: consult the snapshot + the built index first, and parse the files a
    // request needs as on-demand single files; the full scan fills in in the
    // background, so a base-class jump no longer waits for a 107s-class cold-start
    // scan.
    this.scheduleBackgroundScan();
    const owner = line === undefined ? undefined : await this.findEnclosingClass(document.fileName, line) ?? undefined;
    await this.stageRequestFiles(document.fileName, token);
    if (token?.isCancellationRequested) { return null; }
    const resolved = this.resolveSymbol(document.fileName, expression, new Set(), owner);
    if (resolved) {
      return resolved;
    }
    // Targeted backstop: under a one-class-per-file layout, fill in `**/<Name>.py` by class name and retry once
    await this.stageClassNameFiles([expression.split('.')[0]], token);
    if (token?.isCancellationRequested) { return null; }
    return this.resolveSymbol(document.fileName, expression, new Set(), owner);
  }

  /** Class name -> definition list (several places may share the same name) */
  async findClassesByName(name: string): Promise<PythonClassDef[]> {
    await this.ensureScanned();
    return this.byName.get(name) ?? [];
  }

  /**
   * Resolve a member through the class's C3 MRO, with the file owning the class
   * as the preferred candidate when several classes share a name. Used by
   * callers that already know the concrete class (e.g. a runtime dict value's
   * element type) but need inherited methods to resolve as well.
   */
  async resolveMethodOnClassHierarchy(
    className: string,
    methodName: string,
    preferredFilePath?: string,
    token?: vscode.CancellationToken
  ): Promise<PythonMethodLocation | null> {
    if (token?.isCancellationRequested) { return null; }
    const hierarchyStartedAt = Date.now();
    jumpLog('debug', () => `按类层级查询进入 ${className}.${methodName} preferred=${preferredFilePath ? path.basename(preferredFilePath) : 'none'}`);
    if (preferredFilePath) {
      await this.stageRequestFiles(preferredFilePath, token);
    } else {
      await this.ensureScanned();
    }
    if (token?.isCancellationRequested) { return null; }
    const candidates = this.byName.get(className) ?? [];
    jumpLog('debug', () => `按类层级查询 ${className}.${methodName}: ${Date.now() - hierarchyStartedAt}ms byName=${candidates.length}, preferred=${preferredFilePath ? path.basename(preferredFilePath) : 'none'}`);
    const preferredFromPath = preferredFilePath
      ? (this.fileCache.get(preferredFilePath)?.parsed.classes ?? [])
        .find(cls => (cls.qualifiedName ?? cls.name) === className &&
          (path.resolve(cls.filePath) === path.resolve(preferredFilePath)))
      : undefined;
    // A clean close only drops the live TextDocument identity; a dirty close
    // strips and reloads the file. In both cases the preferred runtime file is
    // now cached, but byName can still be mid-reconciliation. Resolve from the
    // exact file first instead of declaring a miss solely from byName.
    const byNamePreferred = preferredFilePath
      ? candidates.find(cls => path.resolve(cls.filePath) === path.resolve(preferredFilePath))
      : undefined;
    if (!byNamePreferred && preferredFromPath) {
      jumpLog('debug', () => `按类层级查询回退到已缓存首选文件: ${path.basename(preferredFilePath!)}`);
    }
    const preferred = preferredFilePath
      ? byNamePreferred ?? preferredFromPath
      : undefined;
    if (!preferred && candidates.length === 0) { return null; }
    return this.lookupClass(preferred ?? candidates[0]!, methodName);
  }

  /** Find the inner class definition for a file line (used to locate the class a call site sits in) */
  async findEnclosingClass(filePath: string, line: number): Promise<PythonClassDef | null> {
    // ② PR5: a file-local query -- an on-demand single-file parse suffices; it does not wait for the whole-repo scan
    let cached = this.fileCache.get(filePath);
    if (!cached) {
      await this.loadFileOnDemand(filePath);
      cached = this.fileCache.get(filePath);
    }
    if (!cached) {
      return null;
    }
    // The inner one wins (when endLine is equal, take the larger startLine)
    const hits = cached.parsed.classes.filter(cls => line >= cls.startLine && line < cls.endLine);
    if (hits.length === 0) {
      return null;
    }
    return hits.reduce((a, b) => (b.startLine > a.startLine ? b : a));
  }

  /** Compute a class's MRO (including itself), resolving base classes across files */
  async computeMRO(className: string): Promise<string[]> {
    await this.ensureScanned();
    const definitions = this.byName.get(className) ?? [];
    return definitions.length === 1 ? this.mroClasses(definitions[0]).map(cls => cls.name) : [];
  }

  /** All descendants of the class named `name` (the transitive closure of direct subclasses, with a cycle guardrail) */
  async descendantsOf(name: string): Promise<PythonClassDef[]> {
    await this.ensureScanned();
    const seeds = new Set((this.byName.get(name) ?? []).map(cls => this.classKey(cls)));
    const out: PythonClassDef[] = [];
    for (const defs of this.byName.values()) {
      for (const cls of defs) {
        if (!seeds.has(this.classKey(cls)) && this.mroClasses(cls).some(base => seeds.has(this.classKey(base)))) { out.push(cls); }
      }
    }
    return out;
  }

  /**
   * The primary-form resolution: start from `self`'s **static class**, resolve
   * the C3 MRO, and hit mixin definitions across files.
   * ① the static class's own MRO (its ancestors) -- covers "a subclass calls a
   *    base class";
   * ② the static class's MRO comes up empty -> look in reverse for **classes
   *    inheriting the static class** (sibling mixins through a common subclass,
   *    e.g. MixinB.self.x() only lands on MixinA through the MRO of
   *    Avatar = (MixinA, MixinB)).
   * After de-duplication all candidates are returned in the order ancestors
   * first -> descendants in declaration order (for picking from the Location[]
   * list).
   * IDE-IDX-018: the result carries a partial marker -- when the budget expires
   * or is cancelled the enumeration is incomplete, and the consumer must not take
   * an empty set as an authoritative negative verdict of a complete
   * enumeration.
   */
  /**
   * IDXRECON-17: attach the shared readiness face to a query answer. The layers
   * that were not searched this round (cancelled / early return) are `null` =
   * missing; `partial` stays `!readiness.authoritative` (IDE-IDX-018).
   */
  private selfResolution(
    candidates: PythonMethodLocation[],
    layers: ReadonlyMap<IndexReadinessLayer, boolean | null>
  ): SelfMethodResolution {
    // IDXRECON-15: the L3-miss the version graph shows happens here as well --
    // a query that comes back without the python index has not searched it
    // (the scan did not converge inside the request window).
    if (layers.get('python-index') !== true) { this.readinessMisses += 1; }
    const readiness = readinessFace(layers);
    return { candidates, partial: !readiness.authoritative, readiness };
  }

  async resolveSelfMethodResolution(
    filePath: string,
    line: number,
    methodName: string,
    document?: vscode.TextDocument,
    token?: vscode.CancellationToken,
    /** Budget (ms) for composition roots / full readiness; tests inject a small budget to reproduce the timeout path deterministically */
    budgetMs: number = INTERACTIVE_INDEX_WAIT_MS
  ): Promise<SelfMethodResolution> {
    if (token?.isCancellationRequested) { return this.selfResolution([], new Map([['python-index', null], ['composition-roots', null]])); }
    const queryTimer = jumpTimeStart();
    jumpLog('info', () => `py 查询 ${path.basename(filePath)}:${line + 1} 方法=${methodName}`);
    // INDEX-DISCIPLINE-001 ②: as with resolveClassBase -- the query face goes through on-demand parsing.
    if (document) { await this.asyncDocumentParse(document); }
    await this.ensureBufferFresh(filePath);
    // ② PR5: a first query no longer blocks on the full scan -- the snapshot /
    // built index answers first, and the files a request needs (the query file /
    // the same directory / import candidates) are parsed on demand as single
    // files, with the full scan filling in the background.
    this.scheduleBackgroundScan();
    const enclosing = await this.findEnclosingClass(filePath, line);
    if (token?.isCancellationRequested) { return this.selfResolution([], new Map([['python-index', null], ['composition-roots', null]])); }
    if (!enclosing) {
      jumpLog('info', () => 'py 查询落空: 光标不在任何类内(或文件未入索引)');
      return this.selfResolution([], new Map([['python-index', this.scanCompletedGeneration === this.scanGeneration], ['composition-roots', this.rootsMap !== null]]));
    }
    await this.stageRequestFiles(filePath, token);
    if (token?.isCancellationRequested) { return this.selfResolution([], new Map([['python-index', null], ['composition-roots', null]])); }
    const seen = new Set<string>();
    const push = (loc: PythonMethodLocation | null, out: PythonMethodLocation[]): void => {
      if (!loc) {
        return;
      }
      const key = `${loc.filePath}::${loc.line}::${loc.character}`;
      if (seen.has(key)) {
        // The same landing point arrives first in an unannotated form (① the
        // static MRO) and later in a composition-root-annotated form (②): when
        // the position is equal the richer annotation wins -- e.g. an entity
        // script class inherits a parent implementation through Python
        // inheritance, so ① hits directly and ② hits the same line via the
        // composition root, and the unannotated version must not swallow the
        // composition-root annotation.
        const idx = out.findIndex(item =>
          `${item.filePath}::${item.line}::${item.character}` === key);
        if (idx >= 0 && !out[idx].compositionRoot && loc.compositionRoot) {
          out[idx] = loc;
        }
        return;
      }
      seen.add(key);
      out.push(loc);
    };

    const out: PythonMethodLocation[] = [];
    // ①② two-pass query: the second pass runs only when the first pass missed
    // and the background scan has not converged -- it first waits for full
    // readiness and then re-queries (③'s reverse-form descendant set cannot be
    // targeted on demand and needs a whole-repo criterion; if ①② hit, the
    // first query does not wait for the full scan -- which is exactly the
    // de-blocking main path of PR5).
    // (① 的已命中量在超时臂日志里要如实报数,故等待仍在 ① push 之后;判据提升到
    // 循环外,循环末的 partial 判定要用同一个 scanReady。)
    let rootsReady = false;
    let scanReady = false;
    for (let pass = 0; pass < 2; pass += 1) {
    // ① Record the static class's MRO hit first, but do not return early here.
    // The same mixin can be composed by several entities, and those entities'
    // MROs may override the method; for example CombatMixin.self.compute_damage
    // hits CriticalDamageMixin, DamageMixin and EliteDamageMixin on
    // TrainingAvatar, TrainingMonster and EliteMonster respectively. Returning
    // only the static MRO would miss every target valid at runtime.
    push(this.lookupClass(enclosing, methodName), out);
    if (out.length === 0 && pass === 0) { jumpLog('debug', () => `py ①静态类 MRO 未命中(enclosing=${enclosing.name})`); }

    // ② Composition roots (user 2026-10-16: every entity in the entity roster,
    // its field objects, and its components are all composition roots, not just
    // a single entry class): which composition roots include the static class ->
    // search inside every composition root's MRO.
    // Each root first goes through exact Python class identity, then through the
    // current asset project's .declared mixins (Parent -> Interfaces ->
    // Components); every hit across multiple roots / multiple places is kept
    // (the push above de-duplicates), and the provider emits a Location[] list
    // rather than jumping to the first one for the user.
    //
    // IDXRECON-12 ready/partial 两态:②组合根与 ③全仓扫描**共享同一截止期**并联
    // 探询(旧口径 = 两个 raceWithBudget 串联各开全窗,墙钟 2× 叠加;退役)。到截止
    // 期仍缺 → 缺哪层由 readyNow 显式带出,① 已命中的静态目标照常返回并标 partial
    // (IDE-IDX-018);两层都就绪 → ②③ 一趟走完,中间不再各自开窗。
    const readyNow = await this.waitForLayers(
      'self-method', { compositionRoots: true, pythonIndex: true }, budgetMs, token);
    rootsReady = readyNow.l4Ready === true;
    scanReady = readyNow.l3Ready === true;
    if (!rootsReady) {
      // Composition root derivation over budget: the already hit ① static MRO
      // targets must be returned as usual; a wait timeout must not discard the
      // valid targets along with them (otherwise a self jump misses in its
      // entirety on cold / slow assets).
      // The composition-root side is not filled in this round; by the next query
      // the derivation results are ready / still being waited on and it
      // completes naturally.
      if (out.length > 0) {
        jumpLog('info', () =>
          `py 组合根等待超时(${budgetMs}ms),先返回已命中 ${out.length} 个静态目标 ${queryTimer()}ms`);
      } else {
        jumpLog('info', () => `py 组合根等待超时(${budgetMs}ms),无静态目标,返回空集(partial) ${queryTimer()}ms`);
      }
      // IDE-IDX-018: ②③ were not fully searched, so the result must be marked
      // partial -- the consumer must not publish this empty set / static subset
      // as an authoritative negative verdict of a complete enumeration.
      return this.selfResolution(out, new Map([['python-index', null], ['composition-roots', false]]));
    }
    const scope = [...this.rootsByScope.keys()].filter(root => filePath.startsWith(root + path.sep))
      .sort((left, right) => right.length - left.length)[0];
    const composition = scope ? this.rootsByScope.get(scope) : undefined;
    const rootNames = composition?.roots ?? [];
    for (const rootName of rootNames) {
      if (token?.isCancellationRequested) { return this.selfResolution([], new Map([['python-index', null], ['composition-roots', null]])); }
      // 根名经当前赋值桥归一到类名(SWR stale 快照的根名可能停留在归一前的
      // 实例符号,resolveRootClassName 幂等自愈;组合根标注用归一后的名字——
      // 用户视角的组合根就是类名,与 rootsContaining 同口径)
      const root = this.resolveRootClassName(rootName);
      const roots = (this.byName.get(root) ?? []).filter(cls => this.compatibleContext(cls, enclosing));
      for (const rootClass of roots) {
        const contains = this.mroClasses(rootClass).some(cls => this.classKey(cls) === this.classKey(enclosing));
        const declared = composition?.defMixins.get(rootName) ?? composition?.defMixins.get(root) ?? [];
        // PR5: compare by the stable classKey rather than an object reference -- staging / background scanning may re-parse the query file, so the old reference and the re-indexed class object are no longer the same instance.
        const declaredEnclosing = declared.some(name => {
          const resolved = this.resolveSymbol(rootClass.filePath, name);
          return !!resolved && this.classKey(resolved) === this.classKey(enclosing);
        });
        if (!contains && !declaredEnclosing) { continue; }
        const implementation = this.lookupClass(rootClass, methodName);
        if (implementation) { push({ ...implementation, compositionRoot: root }, out); }
        else {
          for (const name of declared) {
            const mixin = this.resolveSymbol(rootClass.filePath, name);
            if (mixin) {
              const hit = this.lookupClass(mixin, methodName);
              if (hit) { push({ ...hit, compositionRoot: root }, out); }
            }
          }
        }
      }
    }
    if (out.length > 0 || pass === 1) { break; }
    // Both ①② missed: the shared-deadline scan readiness (IDXRECON-12, computed
    // once above together with the composition roots) decides the second pass --
    // no second budget window here (the old serial double wait stacked 2×).
    // The full scan over budget: ①② came back empty on the first query and the
    // second-pass query never ran -- the enumeration is incomplete, so mark partial too.
    if (!scanReady) { return this.selfResolution([], new Map([['python-index', false], ['composition-roots', true]])); }
    }
    // IDXRECON-12: ①② hit while L3 (python-index) is still missing = ③ reverse
    // descendants were never searched this round, so the enumeration is
    // incomplete -- return the hits as usual but label partial (IDE-IDX-018:
    // a partial set must never be read as an authoritative complete set). With
    // both layers ready the old verdict stands (partial=false).
    if (out.length > 0) { return this.selfResolution(out, new Map([['python-index', scanReady], ['composition-roots', true]])); }

    // Reverse lookup uses exact class identities as well, so unrelated same-name
    // classes in another role/package cannot become sibling mixin providers.
    const descendants: Array<{ order: number; sub: PythonClassDef }> = [];
    for (const defs of this.byName.values()) {
      if (token?.isCancellationRequested) { return this.selfResolution([], new Map([['python-index', null], ['composition-roots', null]])); }
      for (const sub of defs) {
        if (!this.compatibleContext(sub, enclosing)) { continue; }
        if (this.mroClasses(sub).some(cls => this.classKey(cls) === this.classKey(enclosing))) {
          descendants.push({ order: this.fileOrder.get(sub.filePath) ?? Number.MAX_SAFE_INTEGER, sub });
        }
      }
    }
    // Candidate order is settled by the file discovery order: the completion
    // order of chunked Promise.all concurrent loading flips with IO timing
    // (concurrent completion order != discovery order), so without sorting the
    // same two candidates differ only in order (the CI 40470720225 red case).
    // Stable sort: several descendants in one file keep their index appearance
    // order; entries with no sequence number go last.
    descendants.sort((left, right) => left.order - right.order);
    for (const { sub } of descendants) {
      push(this.lookupClass(sub, methodName), out);
    }
    if (out.length > 0) {
      jumpLog('info', () =>
        `py 命中(③反向后代) ${out[0].className} → ${path.basename(out[0].filePath)}:${out[0].line + 1} ${queryTimer()}ms`
      );
    } else {
      jumpLog('info', () => `py 落空: 静态类/组合根/反向后代均无 ${methodName}(${queryTimer()}ms)`);
    }
    return this.selfResolution(out, new Map([['python-index', true], ['composition-roots', true]]));
  }

  /** Compatibility entry: the candidate array only (tests / older call faces); use resolveSelfMethodResolution when the partial state is needed */
  async resolveSelfMethodCandidates(
    filePath: string,
    line: number,
    methodName: string,
    document?: vscode.TextDocument,
    token?: vscode.CancellationToken,
    budgetMs: number = INTERACTIVE_INDEX_WAIT_MS
  ): Promise<PythonMethodLocation[]> {
    const { candidates } = await this.resolveSelfMethodResolution(
      filePath, line, methodName, document, token, budgetMs);
    return candidates;
  }

  /** Compatibility entry: the first candidate (in the single-implementation case it is the unique answer) */
  async resolveSelfMethod(
    filePath: string,
    line: number,
    methodName: string
  ): Promise<PythonMethodLocation | null> {
    const candidates = await this.resolveSelfMethodCandidates(filePath, line, methodName);
    return candidates.length > 0 ? candidates[0] : null;
  }

  /** Which base classes / mixins provide to a given class (for CodeLens): the MRO with itself removed */
  async mixinsProvidingTo(className: string): Promise<string[]> {
    const mro = await this.computeMRO(className);
    return mro.filter(name => name !== className);
  }

  /** Which classes in the MRO provide a given method name (for CodeLens / multiple implementations) */
  async providersOfMethod(className: string, methodName: string): Promise<PythonMethodLocation[]> {
    await this.ensureScanned();
    const out: PythonMethodLocation[] = [];
    for (const definition of this.byName.get(className) ?? []) {
      const chain = this.mroClasses(definition);
      for (const cls of chain) {
        const loc = cls.methods.get(methodName);
        if (loc) { out.push({ ...loc, filePath: cls.filePath, className: cls.name, mro: chain.map(item => item.name) }); }
      }
    }
    return out;
  }

  /**
   * MRO-CHAIN: the execution chains of methodName from the viewpoint of the
   * "class the cursor is in" and of every composition root / descendant that
   * includes it. Chain order = the MRO order filtered down to the definers =
   * the real execution order of `for cls in __mro__` traversal / super()
   * relay (matching the runtime C3, pinned by a real python3 run-off in
   * tests/mroChainLens.test.ts). Viewpoint collection shares the same source as
   * resolveSelfMethodResolution ②: a composition root includes the class
   * directly (its Python MRO contains it) or declares it as a mixin in its .def
   * (Parent / Interfaces / Components); when the composition-root wait goes
   * over budget the already collected chains are returned (a chain is a hint
   * face and never an authoritative negative verdict).
   */
  async resolveMroMethodChains(
    filePath: string,
    line: number,
    methodName: string,
    document?: vscode.TextDocument,
    token?: vscode.CancellationToken,
    budgetMs: number = INTERACTIVE_INDEX_WAIT_MS,
    /**
     * CODE-LENS-STORM: one CodeLens refresh asks for every method in the file.
     * Document-wide preparation (buffer parse/sync, background scan scheduling,
     * on-demand staging of the file + its imports + siblings) is identical for
     * all of them and must run once per refresh, not once per method. The
     * caller passes true for the first declaration and false afterwards; the
     * per-line work (findEnclosingClass + MRO chain derivation) still runs for
     * every method. Default true keeps every other caller's semantics intact.
     */
    warmup = true,
    refresh?: Map<PythonClassDef, { stamp: string; orders: PythonClassDef[][] }>
  ): Promise<MroMethodChain[]> {
    if (token?.isCancellationRequested) { return []; }
    if (warmup) {
      if (document) { await this.asyncDocumentParse(document); }
      await this.ensureBufferFresh(filePath);
      this.scheduleBackgroundScan();
    }
    const enclosing = await this.findEnclosingClass(filePath, line);
    if (token?.isCancellationRequested || !enclosing) { return []; }
    if (warmup) {
      await this.stageRequestFiles(filePath, token);
      if (token?.isCancellationRequested) { return []; }
    }

    // A class has the same set of candidate MROs for every method in one
    // CodeLens refresh. Reuse the orders only, never the method locations.
    const stamp = () => {
      const v = this.indexVersions;
      return [v.classes, v.bases, v.methods, v.mro, v.compositionRoots,
        this.rootsEpoch, this.scanGeneration, this.scanCompletedGeneration].join(':');
    };
    const project = (orders: PythonClassDef[][]): MroMethodChain[] => {
      const chains: MroMethodChain[] = [];
      for (const order of orders) {
        const entries: MroChainEntry[] = [];
        for (const cls of order) {
          const loc = cls.methods.get(methodName);
          if (loc) {
            entries.push({ className: cls.name, filePath: cls.filePath, line: loc.line, character: loc.character });
          }
        }
        if (entries.length > 0) { chains.push({ rootClassName: order[0].name, entries }); }
      }
      return chains;
    };
    const previous = refresh?.get(enclosing);
    if (previous && previous.stamp === stamp()) { return project(previous.orders); }
    const orders: PythonClassDef[][] = [];
    const seenRoots = new Set<string>();
    const addRoot = (root: PythonClassDef): void => {
      const key = this.classKey(root);
      if (seenRoots.has(key)) { return; }
      seenRoots.add(key);
      orders.push(this.mroClasses(root));
    };

    // ② Composition root viewpoint: the same inclusion decision as
    // resolveSelfMethodResolution ②.
    // Both reverse descendants (③) and composition roots need a whole-repo
    // criterion: wait for full convergence within budget, and on a timeout return
    // the chains already collected first
    // (a chain is a hint face, no authoritative negative verdict is published, and
    // the next query fills the rest in naturally). The ① static arm is also
    // computed only after the wait: under a degraded parse state a base class
    // reachable only indirectly (a package __init__ alias re-export and the
    // like) resolves to null and gets dropped, and mroClasses's mroCache does
    // not go stale on a later parse -- the first degraded MRO would be cached
    // for good, so every chain starts from the whole-repo criterion.
    // IDXRECON-12: both layers share ONE deadline (wall clock = max, not sum;
    // the old serial pair of raceWithBudget calls each opened a full window =
    // stacked budgets, retired). Timed-out layer = missing, and the arms below
    // degrade exactly as before (chain is a hint face).
    const readyNow = await this.waitForLayers(
      'mro-chains', { compositionRoots: true, pythonIndex: true }, budgetMs, token);
    const rootsReady = readyNow.l4Ready === true;
    const scanReady = readyNow.l3Ready === true;
    if (token?.isCancellationRequested) { return []; }

    // ① The static class's own viewpoint (small roots not in the entity roster get a chain too)
    addRoot(enclosing);

    if (rootsReady) {
      const scope = [...this.rootsByScope.keys()].filter(root => filePath.startsWith(root + path.sep))
        .sort((left, right) => right.length - left.length)[0];
      const composition = scope ? this.rootsByScope.get(scope) : undefined;
      const assignments = composition ? assignmentsByName(this) : undefined;
      for (const rootName of composition?.roots ?? []) {
        if (token?.isCancellationRequested) { break; }
        // 根名经当前赋值桥归一(SWR stale 快照的根名可能停留在 implementedBy
        // 实例符号;与 resolveSelfMethodResolution ② / rootsContaining 同口径)
        const root = assignments?.get(rootName) ?? rootName;
        for (const rootClass of this.byName.get(root) ?? []) {
          if (!this.compatibleContext(rootClass, enclosing)) { continue; }
          const contains = this.mroClasses(rootClass).some(cls => this.classKey(cls) === this.classKey(enclosing));
          const declared = composition?.defMixins.get(rootName) ?? composition?.defMixins.get(root) ?? [];
          const declaredEnclosing = declared.some(name => {
            const resolved = this.resolveSymbol(rootClass.filePath, name);
            return !!resolved && this.classKey(resolved) === this.classKey(enclosing);
          });
          if (contains) { addRoot(rootClass); }
          if (!contains && !declaredEnclosing) { continue; }
          // When a .def-declared mixin (Parent / Interfaces / Components) is not
          // among the Python bases, the mixin's own MRO also gets a chain
          // (root name = that mixin class). The mixin loop sits behind the
          // containment gate: an unrelated roster root must not inject its
          // def-mixin chains into an unrelated class's query (2026-11-26 user
          // report: in a multi-class file every class was tagged with the
          // entity's interface chain). The two preserved faces: the entity's
          // own view (contains) and editing a mixin file (declaredEnclosing).
          for (const name of declared) {
            const mixin = this.resolveSymbol(rootClass.filePath, name);
            if (mixin) { addRoot(mixin); }
          }
        }
      }
      // ③ Reverse descendants: a same-named hook in the mixin file, and each descendant root's (subclass's) own chain (needs the full index)
      if (scanReady) {
        for (const defs of this.byName.values()) {
          if (token?.isCancellationRequested) { break; }
          for (const sub of defs) {
            if (!this.compatibleContext(sub, enclosing)) { continue; }
            if (this.mroClasses(sub).some(cls => this.classKey(cls) === this.classKey(enclosing))) {
              addRoot(sub);
            }
          }
        }
      }
    }
    if (rootsReady && scanReady && !token?.isCancellationRequested) {
      refresh?.set(enclosing, { stamp: stamp(), orders });
    }
    return project(orders);
  }
}

/** Display relativized under the workspace root (for tests and logs) */
export function displayPath(filePath: string): string {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (folder && filePath.startsWith(folder)) {
    return path.relative(folder, filePath).replace(/\\/g, '/');
  }
  return filePath;
}
