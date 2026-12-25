import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { deriveCompositionRoots, type CompositionRootMap } from '../compositionRoots';
import { findFilesAcrossRoots } from '../scanRoots';
import { PY_SCAN_EXCLUDE } from './pythonScanRules';
import { metadataFileHash as sharedMetadataFileHash, rootsInputFingerprint } from './rootsFingerprint';
import { jumpLog, jumpTimeStart } from '../navigationLog';
import { raceWithBudget } from '../hoverBudget';
import {
  recordLanguageServiceOperation,
  startLanguageServiceOperation
} from '../languageServiceMetrics';
import type { PythonClassIndex } from './pythonClassIndex';

/**
 * Composition-root derivation face of the python class index (extracted from
 * pythonClassIndex.ts, 2026-12-25). Functions here take the index instance
 * explicitly: the shared state stays on `PythonClassIndex` (tests reach the
 * fields through the instance), only the logic moved out. The facade keeps
 * one-line delegates; modules never import each other -- cross-module calls
 * route through the index's delegates, so there is no module-cycle surface.
 */

/** The dependency-graph node every composition-root derivation source hangs off (entities.xml / .def / types.xml / assignment-bearing .py) */
export const COMPOSITION_ROOTS_NODE = 'python:composition-roots';

/**
 * IDXRECON-09 stale-while-revalidate:已有旧值可答时,对组合根重推的等待
 * 上限(ms)。超时旧值先供(查询不停摆),重推后台完成原子切换,下一次查询
 * 见新值;无旧值(冷首推)不适用此帽——首推仍全量等待。
 */
const ROOTS_REVALIDATE_WAIT_MS = 250;

/**
 * Reset the composition-root derivation state + explicit version increment
 * (every reset path funnels through here, for easy assertion).
 *
 * IDXRECON-09 stale-while-revalidate: 除真删除场景(`hard` = 全量 invalidate /
 * removeRoot / 读失败撤件)外不再立即清空派生结果——旧值继续供查询(stale 可答),
 * 台重推完成后原子切换;根保证:rootsPromise 在途者为旧输入的派生,其产出
 * 不得覆盖新输入,故照旧让其结束失效(epoch 核),不与之赛跑。
 */
export function resetRoots(index: PythonClassIndex,
  reason: 'assignments' | 'metadata' | 'other' = 'other',
  mode: 'soft' | 'hard' = 'soft', sourceFile?: string): void {
  index.rootsEpoch += 1;
  if (index.rootsMap || index.rootsByScope.size > 0 || index.rootsPromise) {
    index.indexVersions.compositionRoots += 1;
  }
  index.rootsResetReason = reason;
  if (mode === 'hard') {
    index.rootsHardGeneration += 1;
    index.rootsMap = null;
    index.rootsByScope.clear();
    index.rootsPromise = null;
    index.rootsStale = false;
    index.rootsLandedFingerprint = null;
    index.rootsLandedAssignments = null;
    index.rootsLandedAssignmentRows = [];
    index.rootsLandedMetaHashes.clear();
    index.rootsDirtyMetaFiles.clear();
    index.rootsAssignmentsDirty = false;
    index.notifyReadinessIfFlipped();
    return;
  }
  // 软失效:旧值保留供答,标记过期;首推场景(尚无旧值)rootsMap 仍为 null,
  // 下一次 ensureCompositionRoots 常起推,不引入半程状态。
  // 用判据入账:赋值桥/元数据各自记「自上次落地以来动过什么」,stale
  // 复用只核这批(逐文件 stat+哈希,通常 1 个文件,不做全量指纹)。
  if (reason === 'assignments') { index.rootsAssignmentsDirty = true; }
  if (reason === 'metadata' && sourceFile) { index.rootsDirtyMetaFiles.add(sourceFile); }
  index.rootsStale = index.rootsMap !== null;
  index.notifyReadinessIfFlipped();
}

/**
 * Input fingerprint for composition root derivation: all module-level
 * instance assignments in the fileCache (the implementation object -> class
 * bridge). The fingerprint changing during derivation = the inputs changed,
 * which triggers a re-derivation (the concurrency face of ④'s explicit
 * invalidation condition).
 */
export function assignmentsToken(index: PythonClassIndex): string {
  const items: string[] = [];
  for (const [file, { parsed }] of index.fileCache) {
    for (const item of parsed.instanceAssignments) {
      items.push(`${file}#${item.variable}=${item.className}`);
    }
  }
  return items.sort().join('|');
}

/**
 * 赋值桥归一表(变量 → 类名,跨 scope 合并;同名变量后者覆盖,与派生侧
 * assignments 收集同口径)。
 */
export function assignmentsByName(index: PythonClassIndex): Map<string, string> {
  const byName = new Map<string, string>();
  for (const [, { parsed }] of index.fileCache) {
    for (const item of parsed.instanceAssignments) {
      byName.set(item.variable, item.className);
    }
  }
  return byName;
}

/**
 * 组合根名 → 类名(查询期归一)。派生侧 roots 经「赋值桥(variable → class)」
 * 把 types.xml 的 implementedBy 实例符号归一成类名(weapon_skill_slot_list_inst
 * → weapon_skill_slot_list);SWR stale 供答期间根名快照可能停留在归一前的
 * 实例符号(赋值桥文件首扫提交晚于组合根首次派生时),②组合根按类名查 byName
 * 就永远落空(2026-12-10 G4 红例)。查询期用当前桥对根名再归一一次——与派生
 * 侧同函数,幂等;桥自愈(stale 快照的实例符号名经当前桥直接映到现行类名)。
 */
export function resolveRootClassName(index: PythonClassIndex, root: string): string {
  return assignmentsByName(index).get(root) ?? root;
}

/**
 * IDXRECON-08: per-file content hash of one derivation input: the open buffer
 * is hashed in place; a disk file hits rootsContentCache via mtime+size with
 * zero reads and is only read on a miss (the read is written back).
 * Unreadable (deleted / permission) = null = "differs from the landing".
 * IDXRECON-18: both tracks call the same FNV-1a 64 function (the Rust
 * ParseCache formula in `backend/rootsFingerprint.ts`), never a local copy.
 */
async function metadataFileHash(index: PythonClassIndex, filePath: string): Promise<string | null> {
  const document = vscode.workspace.textDocuments?.find(doc => doc.fileName === filePath)
    ?? index.documents.get(filePath);
  if (document) { return sharedMetadataFileHash(document.getText()); }
  try {
    const stat = await fs.promises.stat(filePath);
    const cached = index.rootsContentCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return sharedMetadataFileHash(cached.content);
    }
    const content = await fs.promises.readFile(filePath, 'utf8');
    index.rootsContentCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
    return sharedMetadataFileHash(content);
  } catch {
    return null;
  }
}

/**
 * IDXRECON-08 stale reuse check: whether any derivation input touched since
 * the last landing actually changed. The assignment bridge is a whole-table
 * token compare (O(assignment files), no IO); metadata only re-checks the
 * dirty set (usually one file's stat / hash). Nothing changed = reuse the
 * old snapshot with zero recomputation.
 *
 * IDXRECON-18: the dirty bookkeeping is not maintained per reset reason but
 * derived from the landing record: a bridge reset (any `.py` edit) counts
 * only when the bridge token itself moved, so a pure `.py` edit storm over
 * non-assignment code re-derives zero times on both tracks (the Rust
 * ParseCache re-parses the changed file only, its key unchanged). The
 * metadata face hashes the dirty files plus every recorded input that is no
 * longer in the content cache (removed = landed without it).
 */
async function rootsInputsUnchangedSinceLanding(index: PythonClassIndex): Promise<boolean> {
  // A null record can never match: a landing never runs without recording
  // the bridge it saw (a hard-cleared record means the snapshot is void).
  if (index.rootsLandedAssignments === null || assignmentsToken(index) !== index.rootsLandedAssignments) {
    return false;
  }
  const landed = index.rootsLandedMetaHashes;
  const candidates = new Set<string>(index.rootsDirtyMetaFiles);
  for (const file of landed.keys()) {
    if (!index.rootsContentCache.has(file)) { candidates.add(file); }
  }
  for (const file of candidates) {
    const hash = await metadataFileHash(index, file);
    if (hash === null || hash !== landed.get(file)) { return false; }
  }
  return true;
}

/**
 * Composition root derivation (lazy): every entity in entities.xml + each
 * entity's .def (parent / interfaces / components / field types) + types.xml
 * (the implementedBy field object classes). A failure clears the cache so it
 * can be retried (the same criterion as the scan).
 *
 * IDXRECON-08/09/10 (P2):
 *  ① 新鲜快照(未失效)直接供值——零成本;
 *   stale(输入变更)时先比对派生输入指纹:赋值桥 token 快速通道 / 元数据
 *    内容指纹(rootsContentCache 现有 mtime+size+内容,校验=IO,读=0);
 *    未变 = 零重算复用旧快照(compositionRootFingerprintReuses),变了
 *    才重推(后台重推完成原子切换 = SWR);
 *  ③ 让位收敛:单次派生至多 2 次落地尝试,风暴末次快照落地(KR-AUD-26 语义
 *    保留:rootsMap 落地 + metrics end + rootsPromise 清理)。
 */
export async function ensureCompositionRoots(index: PythonClassIndex): Promise<void> {
  if (index.rootsMap && !index.rootsStale) {
    index.compositionRootReuses += 1;
    return;
  }
  if (index.rootsMap && index.rootsStale && index.rootsLandedAssignments !== null) {
    // stale 用判定(IDXRECON-08):只核自上次落地以来动过的输入——
    // 赋值桥整表 token 对(0 IO)+ dirty 元数据逐文件哈希(通常 1 个 stat)。
    // 未变 = 1~2 个文件的浅 IO,远小于重推的全量 glob+读+derive(150~240ms)。
    const reused = await rootsInputsUnchangedSinceLanding(index);
    if (reused) {
      index.compositionRootReuses += 1;
      index.compositionRootFingerprintReuses += 1;
      index.rootsStale = false;
      index.rootsDirtyMetaFiles.clear();
      index.rootsAssignmentsDirty = false;
      // 指纹复用 = 派生层缓存命中(0ms 0 读):入同一指标面,PR5 ③ 的
      // 「cacheHits > 0」口径在新模型下由复用贡献,而不是靠重推吃内容缓存
      recordLanguageServiceOperation('python-composition-roots', 0, {
        status: 'ok',
        cacheHits: 1
      });
      jumpLog('debug', () =>
        `组合根输入指纹未变(${index.rootsResetReason} 路),零重算复用旧快照`);
      return;
    }
  }
  if (index.rootsPromise) {
    // PR1 instrumentation: joining an in-progress composition root derivation = this request is waiting on index initialization
    const inFlight = index.rootsPromise;
    const joinWait = startLanguageServiceOperation('python-composition-roots', {
      waitedForInit: true,
      indexGeneration: index.generation
    });
    if (index.rootsMap) {
      // IDXRECON-09 SWR:有旧值可答时只做有界等待——超时旧值先供(查询
      // 不停摆),在途重推后台完成原子切换,下一次查询自动见新值。
      await raceWithBudget('composition-roots:revalidate', inFlight,
        ROOTS_REVALIDATE_WAIT_MS);
      joinWait.end('ok');
      return;
    }
    try {
      await inFlight;
      joinWait.end('ok');
    } catch {
      // The join arm's rejection branch has no triggering input -- the
      // rootsPromise's building IIFE carries its own full catch (a derivation
      // failure only clears the cache and does not throw): the IIFE always
      // resolves, so the await never reaches the rejection branch.
      /* istanbul ignore start */
      joinWait.end('error');
      /* istanbul ignore stop */
    }
    return inFlight;
  }
  let buildingSlot: Promise<void> | null = null;
  buildingSlot = (async () => {
    // IDXRECON-09: hard-generation witness -- a full invalidate / removeRoot
    // during the derivation voids its landing (the removed roots must not be
    // resurrected from an in-flight run).
    const hardGenBefore = index.rootsHardGeneration;
    const rootsTimer = jumpTimeStart();
    const compositionMetrics = startLanguageServiceOperation('python-composition-roots', {
      indexGeneration: index.generation
    });
    // PR5: no longer waits for the full .py scan -- the "implementation
    // object -> class" bridge uses the instance-assignment table of the index
    // built so far (a partial derivation until the scan completes, and once an
    // assigning file enters the index the assignment-signature comparison in
    // updateFile re-derives automatically); the first scan itself is already
    // backgrounded, so this only needs to make sure it is progressing.
    void index.ensureScanned();
    const readText = async (uri: vscode.Uri): Promise<string> => {
      const document = vscode.workspace.textDocuments?.find(doc => doc.fileName === uri.fsPath) ?? index.documents.get(uri.fsPath);
      if (document) {
        index.rootsContentCache.set(uri.fsPath, {
          mtimeMs: 0, size: document.getText().length, content: document.getText()
        });
        return document.getText();
      }
      // ③ Composition root build cache: the same batch of XML/def files is
      // really re-read only when mtime/size changes, so a re-derivation (the
      // common path after a partial invalidation of entities.xml/.def) hits
      // the cache and produces no IO.
      try {
        const stat = await fs.promises.stat(uri.fsPath);
        const cached = index.rootsContentCache.get(uri.fsPath);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          compositionMetrics.countCacheHit(1);
          return cached.content;
        }
        const content = await fs.promises.readFile(uri.fsPath, 'utf8');
        index.rootsContentCache.set(uri.fsPath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
        return content;
      } catch (error) {
        index.rootsContentCache.delete(uri.fsPath);
        throw error;
      }
    };
    let epochBefore = index.rootsEpoch;
    // IDXRECON-10: 位末次落地的输入快照(fall-through 能带着「输入又动了」
    // 的已知滞后落地——记下快照并标 stale,下一次查询的指纹比对必然纠正)
    let lastAssignmentsBefore = '';
    try {
        let scoped = new Map<string, CompositionRootMap>();
        let resolvedRoots: string[] = [];
        let combinedMixins = new Map<string, string[]>();
      // PR5 concurrency guardrail: once the first scan is backgrounded, chunked
      // parsing and derivation advance concurrently. Derivation inputs =
      // metadata file contents + a fileCache instance-assignment snapshot. Note
      // index.generation must not be used to judge stability -- every single-file
      // parse increments it, which would cause a pointless re-derivation storm
      // during a background scan; here stability is judged by the dual condition
      // "composition root epoch (resetRoots) + assignment bridge fingerprint",
      // and only a changed input re-derives through the content cache (zero
      // re-reads), never dropped silently.
      // IDXRECON-10: 收敛为至多 2 次落地尝试(原 8 次)——风暴期让位后按最后
      // 一次快照收尾(KR-AUD-26),后续真实输入变更经 resetRoots/赋值桥比对
      // 重新起推,不再在单次派生里内卷重试。
      for (let attempt = 0; attempt < 2; attempt += 1) {
      epochBefore = index.rootsEpoch;
      const assignmentsBefore = assignmentsToken(index);
      lastAssignmentsBefore = assignmentsBefore;
      const [entityXmlFiles, defFiles, typeXmlFiles] = await Promise.all([
        findFilesAcrossRoots('**/entities.xml', PY_SCAN_EXCLUDE),
        findFilesAcrossRoots('**/*.def', PY_SCAN_EXCLUDE),
        findFilesAcrossRoots('**/types.xml', PY_SCAN_EXCLUDE)
      ]);
      compositionMetrics.countFileDiscovery(entityXmlFiles.length + defFiles.length + typeXmlFiles.length);
      // ④ The composition root's derivation sources are recorded in the PR4
      // dependency graph: entities.xml/types.xml in full and .def in full
      // (parent chains / interfaces / components are read across files, so
      // per-file dependency edges are not worth it); invalidation is cut off
      // per graph.
      index.dependencyGraph.recordDependencies(COMPOSITION_ROOTS_NODE, [
        ...entityXmlFiles.map(uri => uri.fsPath),
        ...defFiles.map(uri => uri.fsPath),
        ...typeXmlFiles.map(uri => uri.fsPath)
      ]);
      const scopes = [...new Set(entityXmlFiles.map(uri => path.dirname(uri.fsPath)))];
      const scopeFor = (file: string): string => scopes
        .filter(scope => file.startsWith(scope + path.sep))
        .sort((left, right) => right.length - left.length)[0]
        ?? file.replace(/\\/g, '/').match(/^(.*?)\/(?:scripts|entity_defs)(?:\/|$)/)?.[1]
        ?? path.dirname(file);
      const groups = new Map<string, {
        entitiesXmlContents: string[]; typesXmlContents: string[];
        entityDefs: Array<{ entity: string; content: string }>;
        interfaceDefs: Array<{ name: string; content: string }>;
      }>();
      const readGroup = async (uri: vscode.Uri, kind: 'entities' | 'types' | 'def'): Promise<void> => {
        try {
          const scope = scopeFor(uri.fsPath);
          const group = groups.get(scope)
            ?? { entitiesXmlContents: [], typesXmlContents: [], entityDefs: [], interfaceDefs: [] };
          groups.set(scope, group);
          const content = await readText(uri);
          compositionMetrics.countFileRead(1);
          compositionMetrics.countFileParse(1);
          if (kind === 'entities') { group.entitiesXmlContents.push(content); }
          else if (kind === 'types') { group.typesXmlContents.push(content); }
          else if (/[\\/]interfaces[\\/]/i.test(uri.fsPath)) {
            // Interface defs merge into their declaring entities
            // (entitydef.cpp loadInterfaces); they are not roots
            // themselves, so they ride a separate roster.
            group.interfaceDefs.push({ name: path.basename(uri.fsPath, '.def'), content });
          } else if (!/[\\/]components[\\/]/i.test(uri.fsPath)) {
            group.entityDefs.push({ entity: path.basename(uri.fsPath, '.def'), content });
          }
        } catch {
          // A missing file cannot prevent other asset projects from resolving.
        }
      };
      // Preserve discovery order; derived root order is also candidate order.
      for (const uri of entityXmlFiles) { await readGroup(uri, 'entities'); }
      for (const uri of typeXmlFiles) { await readGroup(uri, 'types'); }
      for (const uri of defFiles) { await readGroup(uri, 'def'); }
      scoped = new Map<string, CompositionRootMap>();
      resolvedRoots = [];
      combinedMixins = new Map<string, string[]>();
      for (const [scope, group] of groups) {
        const derived = deriveCompositionRoots(group);
        const assignments = new Map<string, string>();
        for (const [file, { parsed }] of index.fileCache) {
          if (scopeFor(file) !== scope) { continue; }
          for (const item of parsed.instanceAssignments) { assignments.set(item.variable, item.className); }
        }
        const roots = [...new Set(derived.roots.map(root => assignments.get(root) ?? root))];
        scoped.set(scope, { roots, defMixins: derived.defMixins });
        for (const root of roots) { if (!resolvedRoots.includes(root)) { resolvedRoots.push(root); } }
        for (const [root, mixins] of derived.defMixins) {
          combinedMixins.set(root, [...new Set([...(combinedMixins.get(root) ?? []), ...mixins])]);
        }
      }
      if (index.rootsEpoch !== epochBefore || assignmentsToken(index) !== assignmentsBefore) {
        continue; // the inputs changed during derivation (or the derived result was invalidated): re-derive (metadata goes through the content cache, zero IO)
      }
      landCompositionRoots(index, scoped, resolvedRoots, combinedMixins,
        assignmentsBefore, attempt + 1, hardGenBefore, false);
      compositionMetrics.end('ok');
      jumpLog('info', () =>
        `组合根派生 ${resolvedRoots.length} 根: [${resolvedRoots.join(', ')}] ${rootsTimer()}ms(第 ${attempt + 1} 次尝试落地)`
      );
      return;
      }
      // The inputs are still changing after the bounded attempts (an edit
      // storm): wrap up correctly on the last snapshot -- land rootsMap, end
      // the metrics, and clear rootsPromise (KR-AUD-26: the old implementation
      // only logged, and the join arm spun waiting on a long-resolved stale
      // promise, leaving composition root queries permanently empty; once
      // landed, a real invalidation is still corrected normally through
      // resetRoots / the updateFile assignment-signature comparison).
      landCompositionRoots(index, scoped, resolvedRoots, combinedMixins,
        lastAssignmentsBefore, 2, hardGenBefore, true);
      compositionMetrics.end('ok');
      index.rootsPromise = null;
      jumpLog('info', () => `组合根派生连续让位 2 次,按最后一次输入落地 ${rootsTimer()}ms`);
    } catch {
      compositionMetrics.end('error');
      // Derivation failure: not cached as a success, retried on the next jump;
      // the already built index is unaffected. IDXRECON-09: 旧快照保留继续
      // 供答(SWR),标 stale;在途单飞指针必须无条件释放——否则后续查询
      // 会 join 一份已终态的 promise 永远不再重推(硬清场景 map 已为
      // null,这里 stale 自然为 false)。只释放自己的单飞指针:硬清后可能
      // 有新派生在途,不得覆盖。
      if (index.rootsPromise === buildingSlot) { index.rootsPromise = null; }
      index.rootsStale = index.rootsMap !== null;
    }
  })();
  index.rootsPromise = buildingSlot;
  if (index.rootsMap) {
    // IDXRECON-09 SWR:stale-miss 推时有旧值可答——有界等待,超时旧值先供
    await raceWithBudget('composition-roots:revalidate', buildingSlot,
      ROOTS_REVALIDATE_WAIT_MS);
    return;
  }
  return buildingSlot;
}

/**
 * IDXRECON-08/09/10 落地面:统一收尾(快照原子切换 + 指纹记录 + 计数)。
 * - 硬清代前进(全量失效 / removeRoot 中途发生)→ 本次产出作废,不落地
 *   (已摘除的根不得由在途派生复活);epoch 失配的软失效则照常落地——SWR
 *   的 stale 供值正需要这份快照,后续真实输入变更经 resetRoots 纠正。
 * - 落地即记录完整输入指纹(赋值桥 token + 元数据 FNV-1a),供 stale 复用判定。
 */
function landCompositionRoots(
  index: PythonClassIndex,
  scoped: Map<string, CompositionRootMap>,
  resolvedRoots: string[],
  combinedMixins: Map<string, string[]>,
  assignmentsAtLanding: string,
  attempts: number,
  hardGenBefore: number,
  markStale: boolean
): void {
  if (index.rootsHardGeneration !== hardGenBefore) {
    // 真删除场景中作废:保留硬清后的空态,下一次查询重新起推
    index.rootsMap = null;
    index.rootsByScope.clear();
    index.rootsStale = false;
    return;
  }
  index.rootsByScope = scoped;
  index.rootsMap = { roots: resolvedRoots, defMixins: combinedMixins };
  // 落地即终态:rootsPromise 零,后续 stale-miss 新推(不得误 join 一份
  // 早已 resolve 的旧 promise 而永远不重推)
  index.rootsPromise = null;
  // markStale = 让位末次落地:快照已知可能滞后于最新输入——标 stale,下一次
  // 查询指纹比对失配即纠正(KR-AUD-26「随后真实重推必须能纠正」的实现面)
  index.rootsStale = markStale;
  index.rootsLandedAssignments = assignmentsAtLanding;
  // Landing records the per-file hash of every metadata input (for the stale
  // incremental compare); dirty flags are cleared
  index.rootsLandedMetaHashes.clear();
  for (const [file, entry] of index.rootsContentCache) {
    if (/\.(xml|def)$/i.test(file)) {
      index.rootsLandedMetaHashes.set(file, sharedMetadataFileHash(entry.content));
    }
  }
  // IDXRECON-18: one FNV-1a 64 over the landed inputs; the stale-reuse
  // decision over dirty files is what must agree with the Rust track, and
  // every reuse keeps this value (no landing happened).
  index.rootsLandedFingerprint = rootsInputFingerprint(assignmentsAtLanding, [...index.rootsLandedMetaHashes]);
  index.rootsLandedAssignmentRows = index.liveAssignmentRows();
  index.rootsDirtyMetaFiles.clear();
  index.rootsAssignmentsDirty = false;
  index.compositionRootsLanded += 1;
  index.compositionRootLands.push({ landing: index.compositionRootsLanded, attempts });
  index.notifyReadinessIfFlipped();
}

/**
 * "Which composition roots include class X" -- a cross of the three inputs:
 * the root's own Python MRO (including same-named classes in several files),
 * or the mixin (Parent / interfaces / components) roster declared by the
 * root's .def, hits X.
 * Returned in composition root derivation order (the entities.xml entity
 * order comes first).
 */
export async function rootsContaining(index: PythonClassIndex, className: string): Promise<string[]> {
  await ensureCompositionRoots(index);
  const map = index.rootsMap;
  if (!map) {
    return [];
  }
  const hits: string[] = [];
  for (const rootName of map.roots) {
    // 根名经当前赋值桥归一(与 resolveSelfMethodResolution ② 同口径:
    // SWR stale 快照的根名可能停留在 implementedBy 实例符号,经现行桥
    // 映到类名后照常收录)
    const root = resolveRootClassName(index, rootName);
    if (root === className || rootName === className) {
      hits.push(root);
      continue;
    }
    if (index.byName.has(root)) {
      const contains = (index.byName.get(root) ?? []).some(cls =>
        index.mroClasses(cls).some(base => base.name === className));
      if (contains) {
        hits.push(root);
        continue;
      }
    }
    if ((map.defMixins.get(rootName) ?? map.defMixins.get(root) ?? []).includes(className)) {
      hits.push(root);
    }
  }
  return hits;
}
