import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { PY_SCAN_EXCLUDED_DIRS, isEnginePythonLibPath } from './pythonScanRules';
import { parsePythonFile } from './pythonParser';
import type { ParsedPythonFile, PythonClassDef } from './pythonParser';
import { parsePythonFileResponsive } from './pythonParserWorkerHost';
import { checkSyntaxGate } from './syntaxGate';
import { IndexTaskPriority } from './indexScheduler';
import { jumpLog } from '../navigationLog';
import { getSharedFileTextCache } from './sharedFileTextCache';
import { recordLanguageServiceOperation } from '../languageServiceMetrics';
import { COMPOSITION_ROOTS_NODE } from './pythonCompositionRoots';
import type { PythonClassIndex } from './pythonClassIndex';

/**
 * Index-adoption face of the python class index (extracted from
 * pythonClassIndex.ts, 2026-12-25): the commit/invalidate bookkeeping that
 * turns a parse result into index state -- commitParsedFile (cache booking,
 * class indexing, three-layer signature reconciliation, composition-root
 * bridge registration), invalidation / root removal / document lifecycle,
 * and the syntax-gate entry. Functions take the index instance explicitly:
 * shared state stays on `PythonClassIndex` (tests reach the fields through
 * the instance), only the logic moved out. The facade keeps one-line
 * delegates; modules never import each other -- cross-module calls route
 * through the index's delegates, so there is no module-cycle surface.
 */

export function invalidate(index: PythonClassIndex, filePath?: string,
  changeKind: 'change' | 'create' | 'delete' = 'change'): void {
  // An unindexed Python file has no class/MRO entry to remove. In particular,
  // create/change notifications during discovery must not restart the scan.
  if (filePath?.toLowerCase().endsWith('.py') && !index.fileCache.has(filePath)) { return; }
  index.generation += 1;
  if (!filePath) {
    // Full invalidation (workspace root switch / shutdown face): all five axes increment
    for (const key of Object.keys(index.indexVersions) as Array<keyof typeof index.indexVersions>) {
      index.indexVersions[key] += 1;
    }
    index.resetRoots('other', 'hard');
    index.rootsContentCache.clear();
  }
  if (filePath && !filePath.toLowerCase().endsWith('.py')) {
    // ④ Explicit invalidation condition: only sources recorded in the
    // dependency graph (entities.xml / .def / types.xml / py files carrying
    // instance assignments) invalidate the composition roots; changes to
    // unrelated files no longer ripple into the derived results.
    const plan = index.dependencyGraph.planInvalidation(filePath, changeKind);
    if (plan.invalidateFiles.includes(COMPOSITION_ROOTS_NODE)) {
      index.indexVersions.compositionRoots += 1;
      index.resetRoots('metadata', 'soft', filePath);
    }
    return;
  }
  index.scanGeneration += 1;
  if (filePath) { index.bumpMroFileEpoch(filePath); } else { index.clearMro(); }
  index.scheduler.cancelKeyed('load:', 'index-invalidated');
  index.indexVersions.mro += 1;
  if (filePath) {
    index.revisions.set(filePath, (index.revisions.get(filePath) ?? 0) + 1);
    unindexFile(index, filePath, { invalidateNames: true });
    index.fileCache.delete(filePath);
    index.fileOrder.delete(filePath);
    index.indexVersions.classes += 1;
  } else {
    for (const file of index.revisions.keys()) {
      index.revisions.set(file, (index.revisions.get(file) ?? 0) + 1);
    }
    index.importIndex.clear();
    index.fileCache.clear(); index.byName.clear(); index.fileOrder.clear(); index.nextFileOrder = 0;
  }
  index.scanPromise = null;
  // 量失效(无 filePath)= 删除面硬清;单 .py 失效 = 赋值桥可能变,软失效供 stale 用判定(指纹未变即零重算)
  index.resetRoots(filePath ? 'assignments' : 'other', filePath ? 'soft' : 'hard');
}

/**
 * IDE-SNP-009: the consumer face of the unified root-removal notice --
 * surgically strips every record under that root while all other roots are
 * kept as they are (distinct from a whole-store invalidate + rescan
 * self-heal). Returns the number of py files stripped; an unknown root is a
 * no-op that advances no version.
 */
export function removeRoot(index: PythonClassIndex, rootPath: string): number {
  if (!rootPath) { return 0; }
  // Prefix comparison carries the separator: /ws does not accidentally match /wsX; both separators are recognized (keys may be spelled either way)
  const underRoot = (filePath: string): boolean =>
    filePath === rootPath ||
    filePath.startsWith(rootPath + '/') ||
    filePath.startsWith(rootPath + '\\');
  const removedFiles: string[] = [];
  for (const filePath of index.fileCache.keys()) {
    if (underRoot(filePath)) { removedFiles.push(filePath); }
  }
  let removedContentKeys = 0;
  for (const key of index.rootsContentCache.keys()) {
    if (underRoot(key)) { removedContentKeys += 1; }
  }
  if (removedFiles.length === 0 && removedContentKeys === 0) {
    return 0;
  }
  for (const filePath of removedFiles) {
    unindexFile(index, filePath, { invalidateNames: true });
    index.fileCache.delete(filePath);
    index.fileOrder.delete(filePath);
    index.revisions.delete(filePath);
    index.documents.delete(filePath);
    index.dependencyGraph.removeFile(filePath);
  }
  for (const key of [...index.rootsContentCache.keys()]) {
    if (underRoot(key)) { index.rootsContentCache.delete(key); }
  }
  index.scheduler.cancelKeyed('load:', 'root-removed',
    key => underRoot(key.slice('load:'.length)));
  for (const key of [...index.pendingScanRetries.keys()]) {
    if (underRoot(key)) { index.pendingScanRetries.delete(key); }
  }
  // The removal is an explicit version event (consumers can decide it is
  // stale), not a silent TTL expiry; the scan generation bump naturally
  // invalidates in-flight scan / discovery caches (the discoveredGeneration
  // criterion)
  index.generation += 1;
  index.scanGeneration += 1;
  for (const filePath of removedFiles) { index.bumpMroFileEpoch(filePath); }
  index.indexVersions.classes += 1;
  index.indexVersions.bases += 1;
  index.indexVersions.methods += 1;
  index.indexVersions.mro += 1;
  index.scanPromise = null;
  index.resetRoots('other', 'hard');
  return removedFiles.length;
}

/**
 * IDXRECON-14 re-scan hook (harness / acceptance face): a full-generation
 * invalidation that keeps the discovered file list -- re-discovery of an
 * unchanged tree would only repeat the same walk and race the backlog
 * measurement -- and re-parses every file through the scheduler instead of
 * adopting it from the checkpoint.
 */
export function resetForRescan(index: PythonClassIndex): void {
  index.scanCompletedGeneration = index.scanGeneration;
  invalidate(index);
}

export async function onFileChanged(index: PythonClassIndex, filePath: string): Promise<void> {
  if (!filePath.toLowerCase().endsWith('.py')) {
    invalidate(index, filePath);
    return;
  }
  if (!index.fileCache.has(filePath) &&
      (filePath.split(/[\\/]/).some(part => PY_SCAN_EXCLUDED_DIRS.has(part)) ||
        isEnginePythonLibPath(filePath))) { return; }
  // INDEX-DISCIPLINE-001 ③: syntax gate -- the sole reindex entry point
  // (saves / external disk writes funnel into this face through the merger)
  // passes through the gate uniformly. A broken file does not enter the index
  // and is not bound (the index keeps the symbols of the last healthy version,
  // so navigation stays alive while editing); it only counts + logs, and the
  // diagnostics face keeps reporting the syntax error through the existing
  // diagnostics chain. The gated text and loadFile share one source (the open
  // document buffer first, disk as fallback) -- what is intercepted is exactly
  // the content about to enter the index.
  if (index.syntaxGateEnabled()) {
    // The gated text and loadFile share one source and one order (workspace
    // open document first, internal registry as fallback) -- what is
    // intercepted is exactly the content about to enter the index; a different
    // fetch order in the two places = the gate intercepting the wrong text.
    const open = vscode.workspace.textDocuments?.find(doc => doc.fileName === filePath) ?? index.documents.get(filePath);
    let text: string;
    try {
      // 2026-11-24: the disk leg goes through the shared raw-text cache (read
      // once, fanned out many times); a failure is thrown as-is and folded by
      // the existing catch below into empty text (the missing-file criterion
      // is unchanged).
      text = open
        ? open.getText()
        : (await getSharedFileTextCache().readThroughAsync(filePath, p => fs.promises.readFile(p, 'utf8'))).text;
    } catch {
      // Unreadable (an external file-delete race etc.): left to loadFile's
      // existing missing-file criterion, not intercepted here
      text = '';
    }
    if (text !== '') {
      const verdict = await checkSyntaxGate(text);
      if (!verdict.ok) {
        index.syntaxGateSkipped += 1;
        jumpLog('info', () =>
          `py 语法门拦下(保留上次健康索引): ${filePath} — ${verdict.reasons.slice(0, 2).join('; ')}`);
        return;
      }
    }
  }
  index.revisions.set(filePath, (index.revisions.get(filePath) ?? 0) + 1);
  await index.loadFile(filePath, -1);
}

export function onDocumentClosed(index: PythonClassIndex, document: vscode.TextDocument): void {
  index.documents.delete(document.fileName);
  // F (Alt+<- back-navigation stall): closing a preview tab / clean document
  // means buffer === disk. The indexed parse is already the disk truth, so
  // clearing the file cache + the whole mroCache and booking a blocking
  // closeReload (which every later ensureScanned awaits, followed by a full
  // re-staging of imports/siblings) was pure redundant rebuild. External
  // disk writes still arrive through onFileChanged, so nothing is lost.
  // Only a dirty (unsaved) buffer diverges from disk and needs the reload.
  const wasIndexed = index.fileCache.has(document.fileName);
  if (!document.isDirty && wasIndexed) {
    jumpLog('debug', () => `py 关闭未修改文档, 保留索引: ${path.basename(document.fileName)}`);
    return;
  }
  // INDEX-READY-FASTPATH: a document that was never indexed has no buffered
  // version to reconcile with disk. Booking a reload here only enqueues a
  // redundant loadFile (and, if it carries instance assignments, resets the
  // composition roots) for a file no query was using. Skip it.
  if (!wasIndexed) { return; }
  // KR-AUD-28: what closed is the editor document while the file is still on
  // disk -- reload only that file from disk and do not advance the scan
  // generation (the old invalidate implementation invalidated the entire scan
  // generation, so the next query triggered repo-wide re-discovery + re-parse).
  // The disk is the source of truth: first synchronously strip the buffered
  // version (otherwise instant queries still see the in-memory buffer), then
  // asynchronously reload from disk; when loadFile cannot find a document it
  // falls back to a disk read. The reload promise is booked so later queries
  // (ensureScanned) wait for it to settle first, keeping instant queries from
  // seeing an empty window or a stale buffer.
  if (index.fileCache.has(document.fileName)) {
    jumpLog('debug', () => `py 关闭未保存文档, 撤下并重载: ${path.basename(document.fileName)}`);
    unindexFile(index, document.fileName, { invalidateNames: true });
    index.fileCache.delete(document.fileName);
    index.fileOrder.delete(document.fileName);
    index.bumpMroFileEpoch(document.fileName);
    index.indexVersions.classes += 1;
  }
  // One reload per file: repeated Alt+<- round trips must not chain another
  // loadFile behind an already-pending reload -- that queue was the stall.
  // IDXRECON-13: the "one in-flight reload per file" gate is the scheduler's
  // keyed table now (an already-queued/running `reload:<file>` singleton is
  // reused), replacing the closeReloads Map+boolean idempotent marker.
  void index.scheduler
    .ensureTask(`reload:${document.fileName}`, () => ({
      kind: 'single-file-update',
      priority: IndexTaskPriority.RequestLocal,
      filePath: document.fileName,
      version: index.revisions.get(document.fileName) ?? 0,
      run: async () => { await index.loadFile(document.fileName, -1); }
    }), { transient: true })
    .catch(() => undefined);
}

export function updateFile(index: PythonClassIndex, filePath: string, content: string, version: number): void {
  const parseStartedAt = performance.now();
  const parsed = parsePythonFile(content, filePath);
  commitParsedFile(index, filePath, parsed, version, performance.now() - parseStartedAt);
}

export async function updateFileResponsive(index: PythonClassIndex, filePath: string, content: string, version: number,
  revision: number): Promise<void> {
  const parseStartedAt = performance.now();
  const result = await parsePythonFileResponsive(content, filePath, revision, version === -1);
  if (result.revision !== (index.revisions.get(filePath) ?? 0)) { return; }
  commitParsedFile(index, filePath, result.parsed, version, performance.now() - parseStartedAt);
}

export function commitParsedFile(index: PythonClassIndex, filePath: string, parsed: ParsedPythonFile, version: number,
  parseMs: number): void {
  // IDE-RST-009: commit-segment timing (document-commit) -- cache booking /
  // class indexing / three-layer signature reconciliation / composition-root
  // bridge dependency registration, listed separately from the parse segment
  // (document-parse) to compose the full edit face
  const commitStartedAt = performance.now();
  const previous = index.fileCache.get(filePath)?.parsed;
  index.generation += 1;
  // MRO invalidation waits until after signature comparison (signature gate): only a structural change propagates
  unindexFile(index, filePath);
  // PR1 instrumentation: per-file parse timing (document-parse), with the
  // document version recorded alongside each sample; parse results and order
  // stay untouched (observation only, no behavior change).
  recordLanguageServiceOperation('document-parse', parseMs, {
    fileKind: 'python',
    documentVersion: version,
    fileParseCount: 1
  });
  index.fileCache.set(filePath, { version, parsed });
  index.importIndex.add(filePath, parsed);
  for (const cls of parsed.classes) { indexClass(index, cls); }
  // Name-fallback deps: multiset diff of class names (first parse = every name is new) invalidates directly, independent of the gate
  const nameCounts = (classes: PythonClassDef[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const cls of classes) { counts.set(cls.name, (counts.get(cls.name) ?? 0) + 1); }
    return counts;
  };
  const namesBefore = nameCounts(previous?.classes ?? []);
  const namesAfter = nameCounts(parsed.classes);
  const changedNames = new Set<string>();
  for (const [name, count] of namesAfter) { if (namesBefore.get(name) !== count) { changedNames.add(name); } }
  for (const name of namesBefore.keys()) { if (!namesAfter.has(name)) { changedNames.add(name); } }
  if (changedNames.size) { index.bumpMroNameVersions(changedNames); }
  // ④ Explicit version axes: a single traversal builds the class / bases /
  // methods three-layer signatures (on the 30k-file scan path JSON
  // serialization is an observable cost, so they are fused into one loop),
  // and whichever layer changed bumps its axis.
  let classesChanged = false;
  let basesChanged = false;
  let methodsChanged = false;
  if (previous) {
    const byKey = new Map(previous.classes.map(cls => [index.classKey(cls), cls]));
    if (byKey.size !== parsed.classes.length) {
      classesChanged = true;
    }
    for (const cls of parsed.classes) {
      const before = byKey.get(index.classKey(cls));
      if (!before) {
        classesChanged = true;
      }
      if (!before || before.bases.join('\u0000') !== cls.bases.join('\u0000')) {
        basesChanged = true;
      }
      if (!before || before.methods.size !== cls.methods.size ||
          [...cls.methods.entries()].some(([name, loc]) => {
            const prev = before.methods.get(name);
            return !prev || prev.line !== loc.line || prev.character !== loc.character;
          })) {
        methodsChanged = true;
      }
    }
    if (classesChanged) {
      index.indexVersions.classes += 1;
    }
    if (basesChanged) {
      index.indexVersions.bases += 1;
    }
    if (methodsChanged) {
      index.indexVersions.methods += 1;
    }
    // Signature gate: imports decide which module a base resolves to (unchanged base text may still change target),
    // so they join classes/bases/methods in the MRO structural signature. When none changes (e.g. body-only edits)
    // the shallow-copied nodes in the MRO cache (name/filePath/startLine/methods rows) stay accurate; no propagation.
    const importSignature = (file: ParsedPythonFile): string =>
      JSON.stringify([...(file.imports ?? new Map<string, { module: string; symbol?: string }>()).entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
    const importsChanged = importSignature(previous) !== importSignature(parsed);
    if (classesChanged || basesChanged || methodsChanged || importsChanged) {
      // IDXRECON-03/04: 写路径只 bump 文件版本戳（O(1)）,依赖该文件的 MRO 条目在
      // 下次读取时经判据校验自动过期并重算——不再逐条删缓存（刷屏主体已除）
      index.bumpMroFileEpoch(filePath);
      index.indexVersions.mro += 1;
    } else {
      jumpLog('debug', () => `MRO 签名未变, 跳过失效: ${path.basename(filePath)}`);
    }
  } else {
    // First parse: a new file may supply a missing base of an incomplete entry;
    // the file-epoch bump makes any entry whose critFiles/critNames reference it
    // revalidate on next read (equivalent to the old "invalidate as usual")
    index.bumpMroFileEpoch(filePath);
    index.indexVersions.classes += 1;
    index.indexVersions.bases += 1;
    index.indexVersions.methods += 1;
  }
  // ④ The composition root's "implementation object -> class" bridging source
  // is recorded in the dependency graph: only py files carrying module-level
  // instance assignments are composition-root derivation sources, so other py
  // changes never trigger a composition-root rebuild (precise invalidation).
  if (parsed.instanceAssignments.length > 0) {
    index.dependencyGraph.recordDependencies(COMPOSITION_ROOTS_NODE, [filePath]);
  }
  // Composition roots depend on entities.xml/.def/types.xml and the relatively
  // rare module-level `instance = Class()` bridge. Ordinary method/class edits
  // change MRO lookup data but do not require another three workspace-wide
  // metadata scans. Rebuild roots only when that bridge changes.
  // PR5: after the first scan is backgrounded, composition-root derivation and
  // chunked parsing run concurrently -- a first parse (previous is null)
  // invalidates the derived results only when it really brings instance
  // assignments, otherwise a background-scanned file would wash away a freshly
  // built composition root.
  const assignmentSignature = (items: ParsedPythonFile['instanceAssignments']): string =>
    JSON.stringify(items.map(item => [item.variable, item.className]));
  const assignmentsChanged = !previous
    ? parsed.instanceAssignments.length > 0
    : assignmentSignature(previous.instanceAssignments) !== assignmentSignature(parsed.instanceAssignments);
  if (assignmentsChanged) {
    // Only a real change to the "implementation object -> class" bridge invalidates the composition roots (a first parse with no assignment leaves the derivation untouched)
    // IDXRECON-09: 软失效——旧值先供,后台重推完成原子切换(纯 py 编辑风暴经指纹判定 0 重推)
    index.resetRoots('assignments', 'soft');
  }
  recordLanguageServiceOperation('document-commit', performance.now() - commitStartedAt, {
    fileKind: 'python',
    documentVersion: version
  });
}

function indexClass(index: PythonClassIndex, cls: PythonClassDef): void {
  const list = index.byName.get(cls.name) ?? [];
  list.push(cls);
  index.byName.set(cls.name, list);
}

export function unindexFile(index: PythonClassIndex, filePath: string,
  options: { invalidateNames?: boolean } = {}): void {
  const previous = index.fileCache.get(filePath)?.parsed;
  if (!previous) { return; }
  index.importIndex.remove(filePath);
  // Removal paths (file delete / removeRoot / dirty close / read failure): these names leave byName,
  // so name-fallback MRO entries depending on them revalidate via the name-version criterion.
  // commitParsedFile does not pass it; it handles its own names via the old/new multiset diff.
  if (options.invalidateNames) {
    index.bumpMroNameVersions(new Set(previous.classes.map(cls => cls.name)));
  }
  for (const name of new Set(previous.classes.map(cls => cls.name))) {
    const list = index.byName.get(name);
    if (!list) { continue; }
    const filtered = list.filter(item => item.filePath !== filePath);
    if (filtered.length === 0) {
      index.byName.delete(name);
    } else {
      index.byName.set(name, filtered);
    }
  }
}

/**
 * The registration face for edit events (INDEX-DISCIPLINE-001 ② only trusts
 * what landed on disk; the signature is kept for the existing call sites):
 * - .def/.xml: dependency-graph invalidation as before (the def face is not a
 *   python batch index and is outside this discipline face);
 * - .py: **only the document identity is registered; no reindex is triggered** --
 *   reindexing funnels uniformly into onFileChanged (saves / external disk
 *   writes through the merger); buffer freshness for the query face (completion
 *   / hover) is carried by on-demand parsing in syncDocumentParse /
 *   asyncDocumentParse.
 */
export async function onDocumentChanged(index: PythonClassIndex, document: vscode.TextDocument): Promise<void> {
  if (!/\.(py|def|xml)$/i.test(document.fileName)) { return; }
  // IDE-DIA-003: a same version already in the cache is a zero-cost skip
  // (after diagnostics' syncDocumentParse parses into the cache first, this
  // debounced feed hits there, so each side no longer performs a full parse);
  // only the version number counts -- the cached entry is the parse of that
  // version's buffer and has nothing to do with the document object's
  // identity; an unknown version (undefined) is never judged equal (a
  // vacuous hit on an empty cache would swallow the first parse)
  const cachedVersion = index.fileCache.get(document.fileName)?.version;
  if (cachedVersion !== undefined && cachedVersion === document.version) { return; }
  index.documents.set(document.fileName, document);
  if (!document.fileName.toLowerCase().endsWith('.py')) {
    index.generation += 1;
    const plan = index.dependencyGraph.planInvalidation(document.fileName, 'change');
    if (plan.invalidateFiles.includes(COMPOSITION_ROOTS_NODE)) {
      index.resetRoots('metadata', 'soft', document.fileName);
    }
    return;
  }
  // py: only trust what landed on disk -- an edit event triggers zero reindexing (buffer queries go through the on-demand parse face).
}
