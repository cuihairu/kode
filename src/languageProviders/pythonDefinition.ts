// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as path from 'path';
import * as vscode from 'vscode';
import { eventDefinitionAt } from '../eventApi';
import { getScanRootForFile } from '../scanRoots';
import { parsePythonFile, linearizeC3, isPythonCodePosition, getPythonBaseExpressionAtPosition, PythonClassIndex, PythonClassDef, PythonMethodLocation } from '../backend/pythonClassIndex';
import { EntityMappingManager, type DefinitionSymbolIdentity } from '../entityMapping';
import { findRuntimeClassDefinitionForCustomType, findRuntimeClassReferenceByRuntimeClass, findTypesXmlImplementedByReference, findTypesXmlRuntimeClassReference, findEntityDefinitionFile, getEntityRuntimeProfile, getWorkspaceRootForDocument, findDefinitionFileByCategory, findDefinitionTextByCategory, getEntityCustomTypesSnapshot, readWorkspaceTextFile, resolveEntityAnnotationTypeWithReason, resolveEntityFixedDictMember, runtimeClassDisplayAnnotationForTypeName, runtimeDictAnnotationForTypeName } from '../definitionWorkspace';
import { resolveDefMethodPythonTarget } from './navigation';
import { resolveSelfPropertyAnnotation } from '../backend/selfPropertyTypeInference';
import { cellScriptRoleAndEntity, collectCellDataDefUniverseWithCategory, fetchCellDataKeys } from '../backend/cellDataCompletion';
import { cellDataKeyAccessAtPosition, isCellDataKeyInsideLineComment } from '../backend/cellDataKeyAccess';
import { fixedDictChainRootType, fixedDictSubscriptContextAt, resolveFixedDictSubscriptKey, resolveWireDictSubscriptKeyFromContainer } from '../backend/fixedDictSubscript';
import { implBindingsForDocument, resolveCreateObjFromDictInputBindings, resolveCreateObjFromDictInputReceiver } from '../backend/createObjFromDictInput';
import { extractModuleIntConstantBindings, findKbeSpaceDataCallAtPosition, type KbeSpaceDataCall } from '../backend/spaceDataIndexCore';
import { getSpaceDataIndex, isSpaceDataIndexEnabled, type SpaceDataFamilySite, type SpaceDataIndex } from '../spaceDataIndex';
import { jumpLog, jumpTimeStart, bootTrace } from '../navigationLog';
import { startLanguageServiceOperation } from '../languageServiceMetrics';
import { getPythonReceiverCallAtPosition, type PythonReceiverCall, getPythonSelfAccessAtPosition, getPythonMemberAccessAtPosition, type PythonMemberAccess } from '../backend/pythonLanguageUtils';
import { engineApiAdapter } from '../backend/engineApiAdapter';
import { entityCreateCallAtPosition, findEntityCreateCallSites, resolveEntityCreateTargets } from '../backend/entityCreateCallSites';
import { buildKbeStubDocument, buildKbeStubUriString, getKbeAliases, getKbeFromImportedSymbols, getPythonClassBaseAtPosition, resolveKbeAccessAtPosition } from '../kbeModuleIndex';
import {
  buildMathStubDocument,
  buildMathStubUriString,
  getMathAliases,
  getMathSymbol,
  resolveMathAccessAtPosition,
  resolveMathImportedSymbolAtPosition
} from '../mathModuleIndex';
import { pythonProcessFromPath } from '../backend/pythonProcess';
import { GlobalDataDictIndex, getDataDictAccessInCodeContext, getKbeDataDictAccessAtPosition, isKeyInsideLineComment, queryDataDictSitesForAccessMarked, resolveScopeRoot, type KbeDataDictSite } from '../globalDataIndex';
import { withInteractiveScanBudget, createLinkedCancellationToken, INTERACTIVE_INDEX_WAIT_MS } from '../hoverBudget';
import {
  raceColdIndexReadiness,
  resolveColdIndexReadyBudgetMs,
  recordColdIndexReadiness,
  type ColdIndexReadiness
} from '../coldIndexReadiness';
import { getLanguageFeatureConfig } from './shared';
import { getPythonMethodDeclarationAtPosition } from './callHierarchy';
/**
 * layer-2 python-mro switch (kbengine.python.enableMroJump, default on; user 2026-10-17:
 * mixin function navigation must be toggleable — when the last round's live behavior was abnormal, turn this layer off first to isolate it, then investigate).
 * read at extension activation, refreshed on configuration change (same wiring as kbengine.jumpLog);
 * when off, layer 2 only records skip and does not trigger a full-repo scan.
 */
export let pythonMroJumpEnabled = true;

export function setPythonMroJumpEnabled(enabled: boolean): void {
  pythonMroJumpEnabled = enabled;
}

export function isPythonMroJumpEnabled(): boolean {
  return pythonMroJumpEnabled;
}

/**
 * GLOBDATA-001 data-dict key index switch (kbengine.python.enableDataDictIndex,
 * default on; the globalData/baseAppData/cellAppData key reference/jump face from the 2026-10-30 user order).
 * read at extension activation, refreshed on configuration change (same wiring as enableMroJump);
 * when off, the definition prerequisite layer and the python reference branch do not consult the index.
 */
export let pythonDataDictIndexEnabled = true;
// AUD-073 (R4-F08): enablement generation — advances each time the switch actually flips; in-flight cold queries use it to judge
// whether the switch changed during the wait; if changed, old results are not published (both off and off→on generations are intercepted).
export let pythonDataDictIndexGeneration = 0;

export function setPythonDataDictIndexEnabled(enabled: boolean): void {
  if (pythonDataDictIndexEnabled !== enabled) {
    pythonDataDictIndexEnabled = enabled;
    pythonDataDictIndexGeneration += 1;
  }
}

export function isPythonDataDictIndexEnabled(): boolean {
  return pythonDataDictIndexEnabled;
}

export function getPythonDataDictIndexGeneration(): number {
  return pythonDataDictIndexGeneration;
}

// RUST-004-W1: requests must not block unboundedly on the full-initialization prerequisite. The three-state decision/budget race/
// cancellation semantics live in src/coldIndexReadiness.ts's shared core (data dict/SpaceData/event
// index three faces share the same criterion and budget KODE_DATA_DICT_READY_BUDGET_MS).
export async function awaitDataDictIndexReady(
  index: GlobalDataDictIndex,
  token?: vscode.CancellationToken,
  budgetMs = resolveColdIndexReadyBudgetMs()
): Promise<ColdIndexReadiness> {
  if (token?.isCancellationRequested) {
    return 'cancelled';
  }
  // ready fast path: no timer started, zero-overhead return (many common requests run on this line)
  if (index.isReady) {
    return 'ready';
  }
  const starting = index.ensureStarted();
  if (!token) {
    await starting;
    return 'ready';
  }
  return recordColdIndexReadiness(await raceColdIndexReadiness(starting, token, budgetMs), 'data-dict');
}

/**
 * SpaceData cold index wait (RUST-004-W2; same criterion and budget as awaitDataDictIndexReady):
 * 'ready' initial scan done / 'pending' budget exhausted (initial scan keeps running in background)/
 * 'cancelled' cancelled; no token = offline programmatic semantics, ignores the budget and waits for the full scan.
 */
export async function awaitSpaceDataIndexReady(
  index: SpaceDataIndex,
  token?: vscode.CancellationToken,
  budgetMs = resolveColdIndexReadyBudgetMs()
): Promise<ColdIndexReadiness> {
  if (token?.isCancellationRequested) {
    return 'cancelled';
  }
  // ready fast path: no timer started, zero-overhead return (many common requests run on this line)
  if (index.isReady) {
    return 'ready';
  }
  const starting = index.ensureStarted();
  if (!token) {
    await starting;
    return 'ready';
  }
  return recordColdIndexReadiness(await raceColdIndexReadiness(starting, token, budgetMs), 'spacedata');
}

/**
 * shared implementation of data-dict key locating: when the landing point hits a dict key access, the same key
 * family's full write+read points come from the signature-normalized index. definition (jumps to the first heterogeneous point) and references (full) share one source;
 * returns null when the index is not assembled or not enabled.
 */
export async function resolveDataDictSitesAtPosition(
  dataDictIndex: GlobalDataDictIndex | undefined,
  document: vscode.TextDocument,
  position: vscode.Position,
  token?: vscode.CancellationToken
): Promise<{ access: NonNullable<ReturnType<typeof getKbeDataDictAccessAtPosition>>; sites: KbeDataDictSite[]; ready: boolean } | null> {
  if (!dataDictIndex || !isPythonDataDictIndexEnabled()) {
    return null;
  }
  // AUD-073: recheck the enablement generation before publishing — if the switch changed during the wait (off, or off→on) the
  // result is stale and is not released (in-flight queries publish no old results).
  const enabledGeneration = getPythonDataDictIndexGeneration();
  // AUD-075 (R4-F10): capture the source document identity/version at query time — rechecked after the cold index wait; if the source was
  // edited (version advanced), closed (isClosed) or swapped (URI changed) the current context is stale,
  // and no jump is published from the old cursor context.
  const sourceUri = document.uri.toString();
  const sourceVersion = document.version;
  // AUD-066: verify the lexical context of the source access before cold queries — an alias.dict section must be in full-text code domain;
  // pseudo-accesses inside triple quotes/outer strings/comments neither start the full index nor return definitions/references.
  const access = getDataDictAccessInCodeContext(
    document.getText(),
    position.line,
    position.character,
    getKbeAliases(document.getText())
  );
  if (!access) {
    return null;
  }
  // AUD-072+RUST-004-W1: cancellation releases immediately without consulting the index; on budget exhaustion (pending) no unbounded wait for
  // the full initial scan — proceed with the marked query for the partially indexed real content (partial-real),
  // and when the key family query is empty the consumer degrades per the existing "hand back to the regular chain" caliber; the initial scan's background warm-up proceeds as usual.
  // IDXRECON-15: the lexical access decided above; a code position without a dict access (the common
  // jump) does not start or wait on the cold index before returning null.
  if (!access) {
    return null;
  }
  if ((await awaitDataDictIndexReady(dataDictIndex, token, coldBudget(token))) === 'cancelled' || token?.isCancellationRequested) {
    return null;
  }
  if (getPythonDataDictIndexGeneration() !== enabledGeneration) {
    return null;
  }
  if (
    document.uri.toString() !== sourceUri ||
    document.version !== sourceVersion ||
    document.isClosed
  ) {
    return null;
  }
  // AUD-068: queries carry root identity — cross-process dicts do not share a namespace across projects; links stay within the same root.
  // function call keys (callFn) → resolve the signature fresh and take the union; plain keys use a single-key query. RUST-004-W1:
  // marked routing — ready=false means the initial scan is still in flight (partial real content); consumers can tell
  // "the partial set from a not-ready index" from "the genuinely empty set after readiness".
  return {
    access,
    ...queryDataDictSitesForAccessMarked(
      dataDictIndex,
      access,
      resolveScopeRoot(document.uri.fsPath)
    )
  };
}

/**
 * shared implementation of spaceData key locating (KSEM-DATA-06): when the landing point hits the key literal of a
 * spaceData call, the space data index supplies all sites of the same (spaceID, key) family. Jump (first
 * heterogeneous point) and references (full, including self) share one source; switch off/cold index cancelled/dynamic spaceID/
 * non-literal key → null. The lexical mask has already stripped comment/string pseudo-calls in the pure core; no inline-comment
 * recheck face. RUST-004-W2: ready returns with the result (honestly false while the initial scan is unfinished), and site content
 * always flows out genuinely (partial-real; the cold empty set is never packaged as a complete empty result).
 */
export async function resolveSpaceDataSitesAtPosition(
  document: vscode.TextDocument,
  position: vscode.Position,
  token?: vscode.CancellationToken
): Promise<{ call: KbeSpaceDataCall; sites: SpaceDataFamilySite[]; ready: boolean } | null> {
  if (!isSpaceDataIndexEnabled()) {
    return null;
  }
  const index = getSpaceDataIndex();
  // IDXRECON-15: the lexical context decides first -- a cursor that is not on a spaceData key literal never
  // starts or waits on the cold index (the first-press chain paid the budget here for every jump).
  const text = document.getText();
  const call = findKbeSpaceDataCallAtPosition(
    text,
    position.line,
    position.character,
    getKbeAliases(text),
    extractModuleIntConstantBindings(text)
  );
  if (!call || call.spaceIdSignature === null || call.keySignature === null) {
    return null; // dynamic space/non-literal key: no family built, no navigation (dynamics are not merged)
  }
  // RUST-004-W2: cancellation stops immediately; on budget exhaustion (pending) no unbounded wait for the initial scan — use
  // queryFamilySitesMarked for partial real sites, with ready honestly labeled.
  if ((await awaitSpaceDataIndexReady(index, token, coldBudget(token))) === 'cancelled' || token?.isCancellationRequested) {
    return null;
  }
  index.syncDocument(document); // current document edits enter the index immediately; zero staleness for the file itself
  if (token?.isCancellationRequested) {
    return null;
  }
  const marked = index.queryFamilySitesMarked(call.spaceIdSignature, call.keySignature);
  return { call, sites: marked.sites, ready: marked.ready };
}

/**
 * jump layer-by-layer tracing (user 2026-10-16 "when giving up, the range must shrink tier by tier; per object, not per file"):
 * records every tier this jump queried and its hit/miss reason; on total miss it explains "which tiers were queried".
 */
export interface JumpLayerTrace {
  /**
   * entity-def = .def-derived index (object-level class granularity → file-level owner attribution, two sub-probes);
   * python-mro = PythonClassIndex cross-file C3-MRO + composition root;
   * file-scope = current file's class scope / this file's MRO;
   * kbe-stub / class-base / types-reverse / user-type-runtime / globaldata-key / cellData-key /
   * fixeddict-key / spacedata-key = prerequisite contract branches (a hit is the terminus); user-type-runtime =
   * a wire type's implementedBy runtime class member; globaldata-key = data-dict key
   * cross-process interlinking (GLOBDATA-001); cellData-key = cellData string key origin def jump
   * (KSEM-CELL-05); spacedata-key = spaceData key-family interlinking (KSEM-DATA-06);
   * fixeddict-key = FIXED_DICT subscript-chain key → types.xml field declaration
   * jump (KSEM-STRUCT-02);
   * member-access = non-self receiver member calls (avatar.SendErrorInfo, batch 158);
   * local-runtime-dict-value = a local written from a converted dict's .get(), resolved to the
   * element runtime class (equipInfo.getItemID());
   * context = argument-form decision (neither a self access/member call nor a method declaration).
   */
  layer:
    | 'kbe-stub'
    | 'class-base'
    | 'types-reverse'
    | 'user-type-runtime'
    | 'globaldata-key'
    | 'cellData-key'
    | 'fixeddict-key'
    | 'spacedata-key'
    | 'entity-create'
    | 'entity-def'
    | 'python-mro'
    | 'file-scope'
    | 'member-access'
    | 'local-runtime-dict-value'
    | 'context';
  /** the symbol queried by this layer (for the method layer, the segment/declaration name at the cursor, not the root symbol) */
  query: string;
  /** partial = budget-expired enumeration incomplete (IDE-IDX-018, python-mro layer), not an authoritative miss */
  status: 'hit' | 'miss' | 'skip' | 'partial';
  /** hit landing point or miss reason (object=<class name>/file=<file name> sub-probe results, exceptions, etc.) */
  detail?: string;
}

export interface TracedDefinitionResult {
  location: vscode.Location | vscode.Location[] | null;
  layers: JumpLayerTrace[];
}

export const cancelledDefinitionResult = (): TracedDefinitionResult => ({
  location: null,
  layers: [{ layer: 'context', query: '', status: 'skip', detail: 'cancelled' }]
});

export const layerErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * #69: minimal vscode.TextDocument face over a .def declaration file, for the
 * unified python-target chain (resolveDefMethodPythonTarget). The chain only
 * reads fileName + getText (candidate-script closure, parent chain), so a
 * disk-read shim answers without workspace.openTextDocument — opening a document
 * per jump would register it (the F12 stall root cause recorded in eventApi.ts);
 * an already-open buffer stays authoritative for unsaved edits.
 */
const defDocumentShim = (defFile: string): vscode.TextDocument => {
  const open = vscode.workspace.textDocuments.find(doc => doc.fileName === defFile);
  if (open) {
    return open;
  }
  return {
    fileName: defFile,
    uri: vscode.Uri.file(defFile),
    getText: () => readWorkspaceTextFile(defFile)
  } as unknown as vscode.TextDocument;
};

export const describeMethodLocation = (candidate: PythonMethodLocation): string =>
  `${path.basename(candidate.filePath)}:${candidate.line + 1}` +
  (candidate.compositionRoot ? ` (root=${candidate.compositionRoot})` : '');

export const toDefinitionLocation = (candidate: PythonMethodLocation): vscode.Location =>
  new vscode.Location(
    vscode.Uri.file(candidate.filePath),
    new vscode.Position(candidate.line, candidate.character)
  );

/** IDE-REV-033: test-face in-flight gate — the deterministic in-flight window after the definition jump provider passes the entry guard and before
 * any result is produced (semantics identical to the REV-032 hover gate: always null in production, zero behavior
 * difference; the releaser clears the gate along the way). The provider is an async method; awaiting directly inside the gate; after release the
 * re-query is cancelled — a late cancellation triggers no further lookup work (no late result published). */
export let definitionInFlightGateForTests: (() => Promise<void>) | null = null;

export function setDefinitionInFlightGateForTests(gate: (() => Promise<void>) | null): void {
  definitionInFlightGateForTests = gate;
}

/** IDE-AUD-016 (F14/IDE-REV-033 deep audit): test-face post-dispatch gate — the deterministic window after the layer-1 entity-def method
 * probe's `await probe.run()` returns and before the cancellation recheck. At this moment the real def dependency
 * chain has been dispatched (targeted glob/parse/index resolution executed inside the probe and returned); holding the gate = the in-flight
 * proof face that "real work has started"; after release the existing cancellation recheck closes it out (cancel = no further layers/
 * late results). Complementary to the entry gate (definitionInFlightGateForTests): the entry gate proves "after entering the
 * provider, cancellation does zero work"; this gate proves "after the real chain is dispatched, cancellation stops the chain at the next observation point".
 * Always null in production, zero behavior difference. */
export let definitionDispatchGateForTests: (() => Promise<void>) | null = null;

export function setDefinitionDispatchGateForTests(gate: (() => Promise<void>) | null): void {
  definitionDispatchGateForTests = gate;
}

function coldBudget(token?: vscode.CancellationToken) {
  const configured = resolveColdIndexReadyBudgetMs();
  return token && deadlines.has(token) ? Math.max(1, Math.min(configured, remaining(token))) : configured;
}

async function waitForDefinitionScan(scan: () => Promise<void>, token?: vscode.CancellationToken) {
  const ms = remaining(token);
  if (ms <= 0 || token?.isCancellationRequested) { return false; }
  return withInteractiveScanBudget(scan(), token, ms);
}

const deadlines = new WeakMap<vscode.CancellationToken, number>();
function remaining(token?: vscode.CancellationToken) {
  const deadline = token && deadlines.get(token);
  return deadline === undefined ? INTERACTIVE_INDEX_WAIT_MS : deadline - Date.now();
}

export class PythonDefinitionProvider implements vscode.DefinitionProvider {
  constructor(
    private entityMappingManager: EntityMappingManager,
    // mixin/cross-class jump root-cause fix: when the .def-derived index cannot resolve (non-entity file or method in no
    // .def), fall back to Python class hierarchy C3-MRO resolution — entityMapping.ts:573
    // returns null directly for non-.def mapping files, exactly losing the locating spot.
    private pythonClassIndex?: PythonClassIndex,
    // GLOBDATA-001: data-dictionary key index (singleton, wired by the extension); skipped by the front layer when not injected
    private dataDictIndex?: GlobalDataDictIndex
  ) {}

  /**
   * VS Code definition entry point: the landing spot is the first hit of the layered resolution (layer order in provideDefinitionTraced).
   */
  async provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken
  ): Promise<vscode.Location | vscode.Location[] | null> {
    if (token?.isCancellationRequested) { return null; }
bootTrace('entry');
    const traceExit = (mark: 'exit' | 'exit-cancel'): void => bootTrace(mark);
    jumpLog('info', () =>
      `定义请求进入 ${path.basename(document.fileName)}:${position.line + 1}:${position.character + 1} ` +
      `v${document.version}${document.isClosed ? ' [已关闭文档]' : ''}${token?.isCancellationRequested ? ' [已取消]' : ''}`);
    if (definitionInFlightGateForTests) {
      // IDE-REV-033: gate the deterministic in-flight window; after release a re-check cancel returns with zero work
      await definitionInFlightGateForTests();
      if (token?.isCancellationRequested) { traceExit('exit-cancel'); return null; }
    }
    const eventStartedAt = jumpTimeStart();
    const eventLocation = await eventDefinitionAt(document, position, this.entityMappingManager);
    jumpLog('debug', () => `前置事件层结束: ${eventStartedAt()}ms → ${eventLocation ? 'hit' : 'miss'}`);
    if (token?.isCancellationRequested) { traceExit('exit-cancel'); return null; }
    if (eventLocation) { traceExit('exit'); return eventLocation; }
    const traced = await this.provideDefinitionTraced(document, position, token);
    jumpLog('info', () => `定义请求返回 ${path.basename(document.fileName)}:${position.line + 1}:` +
      `${position.character + 1} ${traced.location ? 'hit' : 'miss'}`);
    // IDXRECON-15: paired with the entry mark -- what lies between two
    // marks is the in-chain share of a press, the rest is the framework.
    // IDXRECON-15 follow-up: cancellations leave too (exit-cancel), so every
    // entry has exactly one exit and marks cannot pair across requests.
    traceExit('exit');
    return traced.location;
  }

  /**
   * Layered tracing entry point. Scope-narrowing per layer is abandoned (user 2026-10-16):
   * After the pre-contract branches (kbe stub / class base / types implementedBy reverse lookup, a hit is the endpoint),
   * layer 1 entity-def: .def derived index, object-level (class granularity) first then file-level (owner attribution);
   * layer 2 python-mro: PythonClassIndex cross-file C3-MRO + composition root (on exception degrade to a miss, never break the chain);
   * layer 3 file-scope: current file class scope / this file's MRO;
   * attribute access and method declarations prefer .def; method usage prefers the Python implementation, falling back to .def when not found;
   * each layer's hit/miss/not-run and the reason are recorded in layers, for tests and troubleshooting to say "which layers were probed".
   */
  async provideDefinitionTraced(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken
  ): Promise<TracedDefinitionResult> {
    // PR1 telemetry: semantic-query = full-chain layered semantic resolution elapsed time (layer order implemented in
    // provideDefinitionTracedImpl), location hit -> ok, miss -> miss;
    // The telemetry changes no lookup order or return value.
    const metrics = startLanguageServiceOperation('semantic-query', {
      fileKind: 'python',
      documentVersion: document.version
    });
    const request = createLinkedCancellationToken(token);
    deadlines.set(request.token, Date.now() + INTERACTIVE_INDEX_WAIT_MS);
    try {
      const traced = await this.provideDefinitionTracedImpl(document, position, request.token);
      if (token?.isCancellationRequested) {
        metrics.end('cancelled');
        return cancelledDefinitionResult();
      }
      metrics.end(traced.location ? 'ok' : 'miss');
      return traced;
    } catch (error) {
      metrics.end('error');
      throw error;
    } finally { request.dispose(); }
  }

  private async provideDefinitionTracedImpl(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken
  ): Promise<TracedDefinitionResult> {
    jumpLog('info', () => `分层定义链开始 ${path.basename(document.fileName)}:${position.line + 1}:${position.character + 1}`);
    // 健康快照是旁路面:注入的索引缺该口(轻量桩/测试替身)时如实记 disabled,
    // 不得让日志闭包把整条跳转链炸掉
    jumpLog('info', () =>
      `索引健康快照 ${typeof this.pythonClassIndex?.getHealthSnapshot === 'function'
        ? this.pythonClassIndex.getHealthSnapshot()
        : 'disabled'}`);
    if (token?.isCancellationRequested) {
      return cancelledDefinitionResult();
    }
    const line = document.lineAt(position.line);

    // GLOBDATA-001: KBEngine.globalData/baseAppData/cellAppData dictionary keys are cross-process
    // interlinked. Placed before the isPythonCodePosition guard: the key expression may be a string literal
    // (get("cfg")'s cfg), that guard would judge a position inside the string as skip, so the dictionary key
    // never reaches the layer chain; the fake access in the comment is excluded by the inline-comment check. When the landing spot hits the key expression,
    // the signature-normalized index interlinks the write/read points within the key family: a read point F12 -> first write point; a write point F12
    // -> first same-key different-kind point; if none, the first same-key same-kind point; the key family has no points (only itself)
    // falls back to the regular chain.
    // Classify against the whole buffer so multiline key accesses still participate.
    const text = document.getText();
    const dictionary = /\b(?:globalData|baseAppData|cellAppData)\b/.test(text);
    const space = /\b(?:get|set|del)SpaceData\b/.test(text);
    if (dictionary && isPythonDataDictIndexEnabled() && this.dataDictIndex) {
      const dataDictHit = await resolveDataDictSitesAtPosition(
        this.dataDictIndex,
        document,
        position,
        token
      );
      if (dataDictHit && !isKeyInsideLineComment(line.text, dataDictHit.access.keyStart)) {
        const { access, sites } = dataDictHit;
        const keyLabel = access.callFn ? `${access.callFn}(...)` : access.keySignature;
        const otherKind = access.kind === 'write' ? 'read' : 'write';
        const target =
          sites.find(site => site.kind === otherKind) ??
          sites.find(site => site.kind === access.kind);
        if (target) {
          jumpLog('info', () =>
            `前置命中 globaldata-key:${access.dict}[${keyLabel}] ${access.kind} → ` +
            `${path.basename(target.file)}:${target.line + 1}`
          );
          return {
            location: new vscode.Location(
              vscode.Uri.file(target.file),
              new vscode.Position(target.line, target.keyStart)
            ),
            layers: [{
              layer: 'globaldata-key',
              query: `${access.dict}[${keyLabel}]`,
              status: 'hit',
              detail: `${access.kind} → ${path.basename(target.file)}:${target.line + 1}`
            }]
          };
        }
      }
    }

    // KSEM-DATA-06: spaceData(spaceID,key) key family interlinked. Placed before isPythonCodePosition
    // (the key is a string literal, same reason as globaldata-key). The engine stores per space,
    // key identity = (spaceID, key) full equality; get/del F12 -> first write point (set), set F12 ->
    // first different-kind point (get/del); if none, the first same-kind point (including itself, same as the
    // globaldata-key fallback). Dynamic spaceID / non-literal keys build no family and navigate no way (dynamic spaces are not merged).
    if (token?.isCancellationRequested) { return cancelledDefinitionResult(); }
    if (space && isSpaceDataIndexEnabled()) {
      const spaceHit = await resolveSpaceDataSitesAtPosition(document, position, token);
      if (spaceHit) {
        const { call, sites } = spaceHit;
        const otherFn = sites.find(site => site.fn !== call.fn) ?? sites.find(site => site.fn === call.fn);
        if (otherFn) {
          const keyLabel = `${call.spaceIdSignature}, ${call.keySignature}`;
          jumpLog('info', () =>
            `前置命中 spacedata-key:${call.fn}(${keyLabel}) → ` +
            `${path.basename(otherFn.file)}:${otherFn.line + 1}`
          );
          return {
            location: new vscode.Location(
              vscode.Uri.file(otherFn.file),
              new vscode.Position(otherFn.line, otherFn.keyStart)
            ),
            layers: [{
              layer: 'spacedata-key',
              query: `${call.fn}(${keyLabel})`,
              status: 'hit',
              detail: `${path.basename(otherFn.file)}:${otherFn.line + 1}`
            }]
          };
        }
      }
    }

    // KSEM-CELL-05: cellData string key F12 -> the key source def declaration (def field / component
    // slot). Same as GLOBDATA-001, placed before the isPythonCodePosition guard (the key is a
    // string literal, that guard would judge positions inside it as skip). Honest boundary: built-in
    // keys (engine files, not in the workspace) do not navigate and do not fabricate declarations; unknown
    // keys / non-entity script surfaces / unavailable key universe -> fall back to the regular chain.
    const cellKeyHit = cellDataKeyAccessAtPosition(line.text, position.character);
    if (cellKeyHit && !isCellDataKeyInsideLineComment(line.text, cellKeyHit.keyStart)) {
      const cellRole = cellScriptRoleAndEntity(document.fileName);
      if (cellRole) {
        // KSEM-CELL-15: def text is read through the dirty overlay — unsaved def edits enter the key
        // universe immediately (the jump landing line is taken from the dirty buffer parse result, the open def editor is the true position).
        const cellDefs = collectCellDataDefUniverseWithCategory(cellRole.entity, (name, category) =>
          findDefinitionTextByCategory(name, category, document));
        const cellKeys = await fetchCellDataKeys(cellRole.entity, cellDefs);
        if (token?.isCancellationRequested) {
          return cancelledDefinitionResult();
        }
        if (cellKeys) {
          const keyEntry = cellKeys.find(entry => entry.key === cellKeyHit.key);
          if (keyEntry && keyEntry.kind !== 'builtin' && keyEntry.sourceFile) {
            const fromName = keyEntry.sourceFile.replace(/\.def$/, '');
            const sourceDef = cellDefs.find(def => def.name === fromName);
            if (sourceDef) {
              const targetPath = findDefinitionFileByCategory(fromName, sourceDef.category, document);
              if (targetPath) {
                const targetLine = Math.max(0, (keyEntry.sourceLine ?? 1) - 1);
                jumpLog('info', () =>
                  `前置命中 cellData-key:${cellKeyHit.key} → ${path.basename(targetPath)}:${targetLine + 1}`
                );
                return {
                  location: new vscode.Location(
                    vscode.Uri.file(targetPath),
                    new vscode.Position(targetLine, 0)
                  ),
                  layers: [{
                    layer: 'cellData-key',
                    query: cellKeyHit.key,
                    status: 'hit',
                    detail: `${path.basename(targetPath)}:${targetLine + 1}`
                  }]
                };
              }
            }
          }
        }
      }
    }

    // KSEM-STRUCT-02: FIXED_DICT subfield subscript-chain key F12 -> types.xml field declaration line
    // (Properties subelement tag = field name). Same as cellData-key, placed before the
    // isPythonCodePosition guard (the key is a string literal, that guard judges skip);
    // inline-comment positions are excluded within the probe. The cellData first-level key position is already
    // taken over by the RPC universe jump surface above (def declaration / built-in / component slot); this surface handles
    // the nested layers and other FIXED_DICT-shaped def attributes.
    const fdKeyHit = fixedDictSubscriptContextAt(line.text, position.character);
    if (fdKeyHit?.cursor === 'key') {
      const lastSegment = fdKeyHit.segments[fdKeyHit.segments.length - 1];
      if (lastSegment && lastSegment.kind === 'key' && lastSegment.keyEnd !== null) {
        const documentText = document.getText();
        const documentLines = documentText.split(/\r?\n/);
        // KSEM-STRUCT-03: registry moved earlier for the receiver to shape (iteration target / subscript RHS element type)
        const customTypes = getEntityCustomTypesSnapshot(getWorkspaceRootForDocument(document) ?? '');
        // KSEM-SER-04: createObjFromDict argument = wire-form FD (receiver = argument name,
        // key position = types.xml declared field) — takes over before the in-memory-form root resolution
        const inputContainer = resolveCreateObjFromDictInputReceiver(
          documentText,
          resolveCreateObjFromDictInputBindings(
            documentText,
            implBindingsForDocument(customTypes, document.fileName)
          ),
          position.line,
          fdKeyHit.receiver
        );
        if (!token?.isCancellationRequested && inputContainer) {
          const inputResolution = resolveWireDictSubscriptKeyFromContainer(
            inputContainer,
            fdKeyHit.segments.slice(0, -1),
            lastSegment.key,
            customTypes
          );
          if (inputResolution?.field) {
            const targetLine = Math.max(0, inputResolution.field.line - 1);
            jumpLog('info', () =>
              `前置命中 fixeddict-wire-input:${inputResolution.container.name}.${lastSegment.key} → ` +
              `${path.basename(inputResolution.container.filePath)}:${targetLine + 1}`
            );
            return {
              location: new vscode.Location(
                vscode.Uri.file(inputResolution.container.filePath),
                new vscode.Position(targetLine, 0)
              ),
              layers: [{
                layer: 'fixeddict-key',
                query: `${inputResolution.container.name}.${lastSegment.key}`,
                status: 'hit',
                detail: `${path.basename(inputResolution.container.filePath)}:${targetLine + 1}`
              }]
            };
          }
        }
        const rootTypeName = await fixedDictChainRootType(
          fdKeyHit.receiver,
          documentLines,
          position.line,
          async propertyName => {
            if (token?.isCancellationRequested) {
              return null;
            }
            const location = await this.entityMappingManager.resolvePropertyDefinitionInfo(
              document.fileName,
              propertyName,
              propertyName
            );
            return location?.typeName ?? null;
          },
          customTypes
        );
        if (!token?.isCancellationRequested && rootTypeName) {
          const resolution = resolveFixedDictSubscriptKey(
            rootTypeName,
            fdKeyHit.segments.slice(0, -1),
            lastSegment.key,
            customTypes
          );
          if (resolution?.field) {
            const targetLine = Math.max(0, resolution.field.line - 1);
            jumpLog('info', () =>
              `前置命中 fixeddict-key:${resolution.container.name}.${lastSegment.key} → ` +
              `${path.basename(resolution.container.filePath)}:${targetLine + 1}`
            );
            return {
              location: new vscode.Location(
                vscode.Uri.file(resolution.container.filePath),
                new vscode.Position(targetLine, 0)
              ),
              layers: [{
                layer: 'fixeddict-key',
                query: `${resolution.container.name}.${lastSegment.key}`,
                status: 'hit',
                detail: `${path.basename(resolution.container.filePath)}:${targetLine + 1}`
              }]
            };
          }
        }
      }
    }

    // AUD-072 (R4-F07): a cold-query cancel stops immediately — after the initial scan waits for the cancel and
    // returns null, it no longer continues searching along the heavy layers such as entity-def/python-mro (returned before the gate, zero continued work).
    if (token?.isCancellationRequested) {
      return cancelledDefinitionResult();
    }

    // CREATE-SITE-001 (user order 2026-12-10): entity-creation call-site jump.
    // `KBEngine.createEntity("Swim", ...)`'s first argument is the entity type
    // name — a STRING literal, so this probe sits before the isPythonCodePosition
    // guard (which judges string positions as skip, same as globaldata-key).
    // entityType literal -> .def declaration AND entity script class (both
    // landing points for a registered entity, user order 2026-12-12);
    // an unregistered name falls through to the regular chain (no fake jump).
    if (document.fileName.toLowerCase().endsWith('.py') || document.languageId === 'python') {
      const createSites = findEntityCreateCallSites(document.getText());
      const createHit = entityCreateCallAtPosition(createSites, position.line, position.character);
      if (createHit) {
        const targets = resolveEntityCreateTargets(createHit.entityType, document);
        if (targets.length > 0) {
          jumpLog('info', () =>
            `前置命中 entity-create:${createHit.api}("${createHit.entityType}") → ` +
            targets.map(t => `${path.basename(t.filePath)}:${t.line + 1}`).join(' / '));
          return {
            location: targets.map(t => new vscode.Location(
              vscode.Uri.file(t.filePath),
              new vscode.Position(t.line, t.character)
            )),
            layers: targets.map(t => ({
              layer: 'entity-create',
              query: `${createHit.api}("${createHit.entityType}")`,
              status: 'hit' as const,
              detail: `${t.detail} ${path.basename(t.filePath)}:${t.line + 1}`
            }))
          };
        }
        jumpLog('info', () =>
          `前置 entity-create 落空:${createHit.entityType} 未注册(entities.xml/.def/实体脚本均无)`);
        return {
          location: null,
          layers: [{
            layer: 'entity-create',
            query: `${createHit.api}("${createHit.entityType}")`,
            status: 'miss',
            detail: `entity type ${createHit.entityType} is not registered (no .def / entity script)`
          }]
        };
      }
    }

    if (!isPythonCodePosition(document.getText(), position.line, position.character)) {
      return { location: null, layers: [{ layer: 'context', query: '', status: 'skip', detail: 'comment or string literal' }] };
    }
    jumpLog('info', () =>
      `F12 ${document.fileName}:${position.line + 1}:${position.character + 1} ` +
        `行="${line.text.trim().slice(0, 160)}"`
    );

    // Built-in Math module navigation. Imported bare names decline to Pylance if any local shadow is possible.
    const sourceText = document.getText();
    const mathAccess = resolveMathAccessAtPosition(
      line.text,
      position.character,
      getMathAliases(sourceText)
    );
    const importedMathAccess = mathAccess
      ? null
      : resolveMathImportedSymbolAtPosition(sourceText, line.text, position.character);
    const mathSymbol = mathAccess?.symbol ?? importedMathAccess?.symbol;
    if (mathSymbol && getMathSymbol(mathSymbol)) {
      const stub = buildMathStubDocument();
      jumpLog('info', () => `前置命中 kbe-stub:Math.${mathSymbol} → 内置桩`);
      return {
        location: new vscode.Location(
          vscode.Uri.parse(buildMathStubUriString()),
          new vscode.Position(stub.symbolLines[mathSymbol], 0)
        ),
        layers: [{ layer: 'kbe-stub', query: `Math.${mathSymbol}`, status: 'hit', detail: 'built-in Math module stub' }]
      };
    }

    // kbe/KBEngine module symbols (batch 108): once the alias is documented in the doc and the position lands on a
    // module symbol, jump to the corresponding declaration line of the built-in stub document. When not imported or a non-module
    // access (like self.kbe), fall back to the lower entity attribute/method chain.
    const kbeAccess = resolveKbeAccessAtPosition(
      line.text,
      position.character,
      getKbeAliases(document.getText())
    );
    const process = pythonProcessFromPath(document.fileName);
    if (kbeAccess && engineApiAdapter.getSymbol(kbeAccess.symbol, process)) {
      const stub = buildKbeStubDocument(process);
      jumpLog('info', () => `前置命中 kbe-stub:${kbeAccess.symbol} → 内置桩`);
      return {
        location: new vscode.Location(
          vscode.Uri.parse(buildKbeStubUriString(process)),
          new vscode.Position(stub.symbolLines[kbeAccess.symbol], 0)
        ),
        layers: [{ layer: 'kbe-stub', query: kbeAccess.symbol, status: 'hit', detail: 'kbe module stub' }]
      };
    }

    // class-inheritance header base (batch 109): on a class X(Base) line, when the cursor is on the base identifier, resolve along
    // the registration chain — ① from-import-introduced kbe symbols go through the built-in stub document; ② registered entities go
    // through the entities.xml chain (def files preferred, pure-script entities fall back to scripts/{base,cell,
    // client}/<Name>.py, matching the engine's same-named class registration rule, see docs/source-analysis.md
    // section five D5/D7). If all miss, fall back to the lower self attribute/method chain and the python extension.
    const classBase = getPythonClassBaseAtPosition(line.text, position.character);
    const pythonBase = getPythonBaseExpressionAtPosition(document.getText(), position.line, position.character);
    const baseImports = pythonBase ? parsePythonFile(document.getText(), document.fileName).imports : undefined;
    const explicitlyImportedBase = !!pythonBase && baseImports?.has(pythonBase.split('.')[0]) === true;
    if (classBase) {
      const fromImports = getKbeFromImportedSymbols(document.getText());
      if (fromImports.has(classBase) && engineApiAdapter.getSymbol(classBase, process)) {
        const stub = buildKbeStubDocument(process);
        jumpLog('info', () => `前置命中 class-base:${classBase} → kbe from-import 桩`);
        return {
          location: new vscode.Location(
            vscode.Uri.parse(buildKbeStubUriString(process)),
            new vscode.Position(stub.symbolLines[classBase], 0)
          ),
          layers: [{ layer: 'class-base', query: classBase, status: 'hit', detail: 'kbe from-import stub' }]
        };
      }

    }

    // An explicit Python import binds the class name to that module. Resolve it
    // before KBEngine's basename-based .def/entity fallback, which can otherwise
    // send an aliased mixin to an unrelated entity with the same name.
    if (pythonBase && explicitlyImportedBase && this.pythonClassIndex && isPythonMroJumpEnabled()) {
      try {
        const base = await this.pythonClassIndex.resolveClassBase(document, pythonBase, position.line, token);
        if (base) {
          return {
            location: new vscode.Location(vscode.Uri.file(base.filePath), new vscode.Position(base.startLine, 0)),
            layers: [{ layer: 'class-base', query: pythonBase, status: 'hit', detail: `Python class ${base.qualifiedName ?? base.name}` }]
          };
        }
      } catch (error) {
        jumpLog('debug', () => `Python base lookup failed: ${layerErrorMessage(error)}`);
      }
    }

    if (classBase && !explicitlyImportedBase) {
      const baseDefPath = findEntityDefinitionFile(classBase, document);
      if (baseDefPath) {
        jumpLog('info', () => `前置命中 class-base:${classBase} → 实体 def ${path.basename(baseDefPath)}`);
        return {
          location: new vscode.Location(vscode.Uri.file(baseDefPath), new vscode.Position(0, 0)),
          layers: [{ layer: 'class-base', query: classBase, status: 'hit', detail: `entity def ${path.basename(baseDefPath)}` }]
        };
      }

      const baseProfile = getEntityRuntimeProfile(classBase, document);
      const baseScriptPath =
        baseProfile?.base.scriptPath || baseProfile?.cell.scriptPath || baseProfile?.client.scriptPath;
      if (baseScriptPath) {
        jumpLog('info', () => `前置命中 class-base:${classBase} → 实体脚本 ${path.basename(baseScriptPath)}`);
        return {
          location: new vscode.Location(vscode.Uri.file(baseScriptPath), new vscode.Position(0, 0)),
          layers: [{ layer: 'class-base', query: classBase, status: 'hit', detail: `entity script ${path.basename(baseScriptPath)}` }]
        };
      }
    }

    if (pythonBase && !explicitlyImportedBase && this.pythonClassIndex && isPythonMroJumpEnabled()) {
      try {
        const base = await this.pythonClassIndex.resolveClassBase(document, pythonBase, position.line, token);
        if (base) {
          return {
            location: new vscode.Location(vscode.Uri.file(base.filePath), new vscode.Position(base.startLine, 0)),
            layers: [{ layer: 'class-base', query: pythonBase, status: 'hit', detail: `Python class ${base.qualifiedName ?? base.name}` }]
          };
        }
      } catch (error) {
        jumpLog('debug', () => `Python base lookup failed: ${layerErrorMessage(error)}`);
      }
    }

    // types.xml implementedBy reverse jump: when the cursor is on a symbol referenced by types.xml
    // (class/def/assignment or any usage), jump back to the implementedBy line — the forward jump can reach
    // it, the reverse jump can come back. The module is determined by the snapshot pythonFilePath comparison, never guessing the file name.
    const reverseWorkspaceRoot =
      getWorkspaceRootForDocument(document) || getScanRootForFile(document.fileName);
    if (reverseWorkspaceRoot) {
      const reverseWordRange = document.getWordRangeAtPosition(position, /\w+/);
      if (reverseWordRange) {
        const reverseWord = document.getText(reverseWordRange);
        const reference =
          findTypesXmlImplementedByReference(reverseWorkspaceRoot, document.fileName, reverseWord) ??
          findTypesXmlRuntimeClassReference(reverseWorkspaceRoot, document.fileName, reverseWord);
        if (reference) {
          jumpLog('info', () => `前置命中 types-reverse:${reverseWord} → ${reference.filePath}:${reference.line}`);
          return {
            location: new vscode.Location(
              vscode.Uri.file(reference.filePath),
              new vscode.Position(reference.line - 1, 0)
            ),
            layers: [{
              layer: 'types-reverse',
              query: reverseWord,
              status: 'hit',
              detail: `${path.basename(reference.filePath)}:${reference.line}`
            }]
          };
        }
      }
    }

    const access = getPythonSelfAccessAtPosition(line.text, position.character);
    const declaredMethodName = getPythonMethodDeclarationAtPosition(line.text, position.character);
    // receiver-aware (user order 2026-10-21): when the cursor is on a method name after self.cell./self.base./self.client.
    // the candidates are first filtered by segment (CellMethods/BaseMethods/ClientMethods); a non-matching segment
    // does not jump; the chain prefix only recognizes the self. form, resolved from the self-call line text.
    // kbengine.entity.receiverSections=false -> regresses to the old non-segment-aware resolution (no
    // receiver passed); the parameter/type gate is a correction not an enhancement and does not turn off with this switch.
    const receiverCall =
      access && getLanguageFeatureConfig().entityReceiverSections
        ? getPythonReceiverCallAtPosition(line.text, position.character)
        : null;
    if (access) {
      const accessResult = await this.runDefinitionLayers(document, position, access, null, receiverCall ?? undefined, token);
      if (accessResult.location) {
        return accessResult;
      }
      // when the cursor line is simultaneously an overlapping form of a method declaration: walk the declaration layer order again, merging
      // layer records (the two judgments take mutually exclusive positions, the overlapping arm has no trigger input: the declaration surface getPythonMethodDeclarationAtPosition
      // requires the cursor to be on the def-name token (rpcCodeLens.ts:49 anchors the `def\s+name` pattern),
      // the self-access surface getPythonSelfAccessAtPosition requires the cursor to be inside a self.member segment,
      // the same cursor cannot satisfy both at once; tests/pythonLanguageUtils.test.ts locks the self-access position bounds)
      /* istanbul ignore start */
      if (declaredMethodName) {
        const declaredResult = await this.runDefinitionLayers(document, position, null, declaredMethodName, undefined, token);
        return {
          location: declaredResult.location,
          layers: [...accessResult.layers, ...declaredResult.layers]
        };
      }
      /* istanbul ignore stop */
      return accessResult;
    }
    if (declaredMethodName) {
      return this.runDefinitionLayers(document, position, null, declaredMethodName, undefined, token);
    }
    // batch 158 (user order 2026-10-26): member calls on a non-self receiver avatar.SendErrorInfo(...)
    // no longer give up directly. The old path returned null at the context layer (the root cause of the user's measured "precise jump doesn't work");
    // adds a member-access layer: receiver name -> the unique same-named .def entity across the project -> method declaration line;
    // with no same-named entity it does not misjump, staying null (only the layer record differs).
    const memberAccess = getPythonMemberAccessAtPosition(line.text, position.character);
    if (memberAccess) {
      return this.resolveMemberAccess(document, memberAccess, position, token);
    }
    jumpLog('info', () => '跳转放弃: 光标既非 self 访问/成员调用也非方法声明(context)');
    const wordRange = document.getWordRangeAtPosition(position, /\w+/);
    return {
      location: null,
      layers: [
        {
          layer: 'context',
          query: wordRange ? document.getText(wordRange) : '',
          status: 'miss',
          detail: 'position is neither self access nor method declaration'
        }
      ]
    };
  }

  /**
   * Definition resolution for a call on a local variable written from a runtime dict value:
   * `equipInfo = self.equipPlusList.get(uuid); equipInfo.getItemID()`.
   * The receiver is neither an entity nor a class name, so the ordinary member-access layers
   * cannot see it. This reuses the hover/inlay inference face and lands on the converted
   * element's Python runtime class, not on the XML wire FIXED_DICT.
   */
  private async resolveLocalRuntimeDictValueMember(
    document: vscode.TextDocument,
    position: vscode.Position,
    receiverName: string,
    memberName: string,
    token?: vscode.CancellationToken
  ): Promise<TracedDefinitionResult | null> {
    if (token?.isCancellationRequested) {
      jumpLog('info', () => `[rdv] ${receiverName}.${memberName} 入口已取消`);
      return null;
    }
    const workspaceRoot = getWorkspaceRootForDocument(document) || getScanRootForFile(document.fileName);
    if (!workspaceRoot) {
      jumpLog('info', () => `[rdv] ${receiverName}.${memberName} 无 workspaceRoot: ${document.fileName}`);
      return null;
    }

    const lines = document.getText().split(/\r?\n/);
    const escapedReceiver = receiverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const assignmentPattern = new RegExp(
      `^\\s*${escapedReceiver}\\s*(?::[^=]+)?=\\s*self\\.([A-Za-z_]\\w*)\\.get\\s*\\(`
    );
    let assignmentLine = -1;
    let propertyName = '';
    for (let line = Math.min(position.line, lines.length - 1); line >= 0; line -= 1) {
      const match = assignmentPattern.exec(lines[line] ?? '');
      if (match?.[1]) {
        assignmentLine = line;
        propertyName = match[1];
        break;
      }
    }
    if (assignmentLine < 0 || !propertyName) {
      jumpLog('info', () => `[rdv] 找不到赋值行 ${receiverName}=self.<prop>.get(...) (光标行 ${position.line + 1}, 共 ${lines.length} 行)`);
      return null;
    }

    let property = await this.entityMappingManager.resolvePropertyDefinitionInfo(
      document.fileName,
      propertyName,
      propertyName
    );
    if (!property && !token?.isCancellationRequested) {
      const managerWithScan = this.entityMappingManager as EntityMappingManager & {
        waitForInitialScan?: () => Promise<void>;
      };
      if (managerWithScan.waitForInitialScan) {
        const ready = await waitForDefinitionScan(() => managerWithScan.waitForInitialScan!(), token);
        if (token?.isCancellationRequested) { return null; }
        if (ready) {
          property = await this.entityMappingManager.resolvePropertyDefinitionInfo(
            document.fileName,
            propertyName,
            propertyName
          );
        }
      }
    }
    if (token?.isCancellationRequested) {
      jumpLog('info', () => `[rdv] 属性二次解析期间被取消`);
      return null;
    }
    if (!property?.typeName) {
      jumpLog('info', () => `[rdv] 属性 ${propertyName} 解析失败或无 <Type> (在 ${path.basename(document.fileName)})`);
      return null;
    }
    jumpLog('info', () => `[rdv] 属性 ${propertyName} → wire ${property?.typeName}`);

    const annotate = (raw: string) => resolveEntityAnnotationTypeWithReason(workspaceRoot, raw);
    const dictValue = (containerAnnotation: string, keyLiteral?: string | null): string | null => {
      if (keyLiteral != null) {
        const fieldType = resolveEntityFixedDictMember(workspaceRoot, containerAnnotation, keyLiteral, false);
        if (fieldType !== null) { return fieldType; }
      }
      const withNone = resolveEntityFixedDictMember(workspaceRoot, containerAnnotation, 'get', true);
      return withNone !== null && withNone.endsWith(' | None')
        ? withNone.slice(0, -' | None'.length)
        : null;
    };
    const resolved = await resolveSelfPropertyAnnotation(
      lines,
      assignmentLine,
      receiverName,
      null,
      () => Promise.resolve(property),
      annotate,
      dictValue,
      typeName => runtimeClassDisplayAnnotationForTypeName(workspaceRoot, typeName)
    );
    if (token?.isCancellationRequested || !resolved) {
      jumpLog('info', () => `[rdv] 类型推断失败 resolved=${!!resolved} cancelled=${!!token?.isCancellationRequested}`);
      return null;
    }

    const candidate = resolved.valueTypeName
      ?? (resolved.annotation?.endsWith(' | None')
        ? resolved.annotation.slice(0, -' | None'.length)
        : resolved.annotation);
    if (!candidate || !/^[A-Za-z_]\w*$/.test(candidate)) {
      jumpLog('info', () => `[rdv] valueType 候选无效: ${candidate ?? 'null'} (annotation=${resolved.annotation})`);
      return null;
    }

    const runtime = findRuntimeClassDefinitionForCustomType(workspaceRoot, candidate)
      ?? findRuntimeClassReferenceByRuntimeClass(workspaceRoot, candidate);
    if (!runtime) {
      jumpLog('info', () => `[rdv] 找不到 ${candidate} 的 runtime 类(implementedBy/引用)`);
      return null;
    }
    jumpLog('info', () => `[rdv] ${candidate} → runtime ${runtime.runtimeClass} @ ${path.basename(runtime.pythonFilePath)}`);

    // The method may be inherited. Prefer the global MRO (cross-file bases);
    // the file-local linearization is a dependency-free fallback.
    let methodLocation: PythonMethodLocation | null = null;
    if (this.pythonClassIndex) {
      try {
        const mroStartedAt = Date.now();
        methodLocation = await this.pythonClassIndex.resolveMethodOnClassHierarchy(
          runtime.runtimeClass, memberName, runtime.pythonFilePath, token
        );
        jumpLog('info', () => `runtime dict value MRO ${runtime.runtimeClass}.${memberName} ${Date.now() - mroStartedAt}ms hit=${!!methodLocation}`);
      } catch (error) {
        jumpLog('debug', () => `local runtime dict value MRO lookup failed: ${layerErrorMessage(error)}`);
      }
    }
    if (!methodLocation) {
      const source = readWorkspaceTextFile(runtime.pythonFilePath);
      if (!source) { return null; }
      const parsed = parsePythonFile(source, runtime.pythonFilePath);
      const mro = linearizeC3(runtime.runtimeClass, name =>
        parsed.classes.filter(cls => (cls.qualifiedName ?? cls.name) === name));
      for (const name of mro) {
        const cls = parsed.classes.find(item => (item.qualifiedName ?? item.name) === name);
        const method = cls?.methods.get(memberName);
        if (!method || !cls) { continue; }
        methodLocation = {
          ...method,
          filePath: runtime.pythonFilePath,
          className: cls.name,
          mro,
          anchorClass: runtime.runtimeClass
        };
        break;
      }
    }
    if (!methodLocation) { return null; }

    const chain = methodLocation.mro?.length ? ` (MRO ${methodLocation.mro.join(' > ')})` : '';
    return {
      location: new vscode.Location(
        vscode.Uri.file(methodLocation.filePath),
        new vscode.Position(methodLocation.line, methodLocation.character)
      ),
      layers: [{
        layer: 'local-runtime-dict-value',
        query: `${receiverName} = self.${propertyName}.get(...); ${runtime.runtimeClass}.${memberName}`,
        status: 'hit',
        detail: `wire ${property.typeName} → value ${candidate} → runtime ${runtime.runtimeClass}${chain}; ` +
          `${methodLocation.className}.${memberName} @ ` +
          `${path.basename(methodLocation.filePath)}:${methodLocation.line + 1}`
      }]
    };
  }

  /**
   * batch 158 member-access layer: definition resolution for member calls on a non-self receiver
   * (avatar.SendErrorInfo). The receiver name is the entity name in KBEngine semantics (the entity-variable
   * naming convention shares the entity name, e.g. avatar: Avatar); the resolution chain:
   * ① the unique same-named .def entity across the project (Avatar.def) -> the method declaration line within that def (segments not filtered,
   *   a method in any of the Base/Cell/Client segments counts as a hit);
   * ② the receiver name is simultaneously a Python class name visible in the current file (same file/import) and that class has a same-named
   *   method -> the class declaration site.
   * When no same-named entity/class is found, do not misjump (return null + layer record), never silently land on a different entity.
   */
  private async resolveMemberAccess(
    document: vscode.TextDocument,
    access: PythonMemberAccess,
    position: vscode.Position,
    token?: vscode.CancellationToken
  ): Promise<TracedDefinitionResult> {
    const query = access.memberName;
    jumpLog('info', () => `member-access 层: ${access.fullPath}(接收者=${access.receiverName})`);

    const runtimeValueHit = await this.resolveLocalRuntimeDictValueMember(
      document, position, access.receiverName, query, token
    );
    if (runtimeValueHit) { return runtimeValueHit; }

    // ① receiver name -> same-named entity def method declaration (object-level, reuses the class-granularity API).
    // KBEngine variable naming convention: entity variable in lowerCamelCase (avatar) and the entity name in PascalCase (Avatar)
    // are the same shape; when the exact name does not hit, try the capitalized-letter variant once more; if neither hits, do not misjump.
    const entityCandidates = [access.receiverName];
    const capitalized = access.receiverName.charAt(0).toUpperCase() + access.receiverName.slice(1);
    if (capitalized !== access.receiverName) {
      entityCandidates.push(capitalized);
    }
    let defHit: { defFile: string; line: number } | null = null;
    let matchedEntity = access.receiverName;
    for (const candidate of entityCandidates) {
      const hit = await this.entityMappingManager.resolveMethodDefinitionForClass(
        candidate,
        query,
        undefined,
        document.fileName
      );
      if (hit) {
        defHit = hit;
        matchedEntity = candidate;
        break;
      }
    }
    if (defHit) {
      const hitFile = defHit.defFile;
      const hitLine = defHit.line;
      jumpLog('info', () =>
        `member-access 命中 def: ${path.basename(hitFile)}:${hitLine}`
      );
      return {
        location: new vscode.Location(
          vscode.Uri.file(hitFile),
          new vscode.Position(Math.max(hitLine - 1, 0), 0)
        ),
        layers: [
          {
            layer: 'member-access',
            query,
            status: 'hit',
            detail: `entity=${matchedEntity} def=${path.basename(hitFile)}:${hitLine}`
          }
        ]
      };
    }

    // ② the receiver name is also a type name visible inside this document -> the same-named method declaration (document-local scope).
    // IDE-IDX-017: the answer already comes only from the current document (the old path took the index for same-file classes then re-parsed
    // the current document for re-verification), so switch to a direct query of the current file snapshot — no
    // ensureScanned via findClassesByName, so a same-file Class.method jump is not dragged down when the whole-repo scan is suspended.
    if (this.pythonClassIndex) {
      try {
        const parsed = parsePythonFile(document.getText(), document.fileName);
        const cls = parsed.classes.find(item => item.name === access.receiverName);
        const method = cls?.methods.get(query);
        if (method) {
          jumpLog('info', () =>
            `member-access 命中类: ${access.receiverName}.${query} @ ${path.basename(document.fileName)}:${method.line + 1}`
          );
          return {
            location: new vscode.Location(
              vscode.Uri.file(document.fileName),
              new vscode.Position(method.line, method.character)
            ),
            layers: [
              {
                layer: 'member-access',
                query,
                status: 'hit',
                detail: `class=${access.receiverName}.${query}`
              }
            ]
          };
        }
      } catch (error) {
        jumpLog('debug', () => `member-access 类回退失败: ${layerErrorMessage(error)}`);
      }
    }

    jumpLog('info', () => `member-access 落空: ${access.fullPath}(无同名实体/类方法)`);
    return {
      location: null,
      layers: [
        {
          layer: 'member-access',
          query,
          status: 'miss',
          detail: `receiver=${access.receiverName} has no matching entity def or class method`
        }
      ]
    };
  }

  /**
   * A def property's `<Type>` is the wire/storage type, not necessarily the Python object's class. When the
   * implementedBy picker's createObjFromDict return is known, `self.<property>.<member>` resolves against that
   * runtime class (e.g. ITEMINFO_LIST → TItemInfoList.asDict), never against XML wire fields or the .def property
   * declaration. Only nested self access is considered, so `self.equipPlusList` itself keeps the existing def jump.
   */
  private async resolveRuntimeClassMember(
    document: vscode.TextDocument,
    access: { rootSymbol: string; currentSymbol: string; fullPath: string },
    symbol: string,
    token?: vscode.CancellationToken
  ): Promise<TracedDefinitionResult | null> {
    if (access.currentSymbol === access.rootSymbol || token?.isCancellationRequested) { return null; }
    const workspaceRoot = getWorkspaceRootForDocument(document) || getScanRootForFile(document.fileName);
    if (!workspaceRoot) { return null; }
    const property = await this.entityMappingManager.resolvePropertyDefinitionInfo(
      document.fileName,
      access.rootSymbol,
      access.rootSymbol
    );
    if (token?.isCancellationRequested || !property?.typeName) { return null; }
    const runtime = findRuntimeClassDefinitionForCustomType(workspaceRoot, property.typeName);
    if (!runtime) { return null; }
    const source = readWorkspaceTextFile(runtime.pythonFilePath);
    if (!source) { return null; }
    const parsed = parsePythonFile(source, runtime.pythonFilePath);
    const targets: Array<{ className: string; file: string; line: number; character: number }> = [];
    const addMember = (className: string, file: string, member: string): void => {
      const cls = parsed.classes.find(item => item.name === className);
      const method = cls?.methods.get(member);
      if (method) {
        targets.push({ className, file, line: method.line, character: method.character });
      }
    };
    addMember(runtime.runtimeClass, runtime.pythonFilePath, symbol);
    // The runtime dict's element can itself be a converted user type: `self.<dict>.get(k).<member>`
    // must land on that element's runtime class, not on the wire FIXED_DICT.
    const customTypes = getEntityCustomTypesSnapshot(workspaceRoot);
    const dictValue = runtimeDictAnnotationForTypeName(property.typeName, customTypes);
    const elementMatch = dictValue ? /^Dict\[[A-Za-z_][\w.]*, (?:[A-Za-z_][\w.]*\|)?([A-Za-z_]\w*)\]$/.exec(dictValue) : null;
    const elementName = elementMatch?.[1];
    if (elementName) {
      const element = customTypes.find(type => type.name === elementName);
      const ref = element ? findRuntimeClassDefinitionForCustomType(workspaceRoot, element.name) : null;
      if (ref) {
        const elementSource = readWorkspaceTextFile(ref.pythonFilePath);
        if (elementSource) {
          const elementParsed = parsePythonFile(elementSource, ref.pythonFilePath);
          const cls = elementParsed.classes.find(item => item.name === ref.runtimeClass);
          const method = cls?.methods.get(symbol);
          if (method) {
            targets.push({
              className: ref.runtimeClass,
              file: ref.pythonFilePath,
              line: method.line,
              character: method.character
            });
          }
        }
      }
    }
    if (targets.length === 0) { return null; }
    return {
      location: targets.map(target => new vscode.Location(
        vscode.Uri.file(target.file),
        new vscode.Position(target.line, target.character)
      )),
      layers: [{
        layer: 'user-type-runtime',
        query: `${targets.map(target => `${target.className}.${symbol}`).join(' | ')}`,
        status: 'hit',
        detail: `wire ${runtime.typeName} → runtime ${runtime.runtimeClass} (${runtime.shape}); ` +
          targets.map(target => `${path.basename(target.file)}:${target.line + 1}`).join('; ')
      }]
    };
  }

  /**
   * attribute declarations take priority; method usage first tries the Python implementation, then falls back to the .def declaration.
   * multi-segment access must have receiver-type evidence; obj.method must not be treated as self.method.
   */
  private async runDefinitionLayers(
    document: vscode.TextDocument,
    position: vscode.Position,
    access: { rootSymbol: string; currentSymbol: string; fullPath: string } | null,
    declaredMethodName: string | null,
    receiver?: PythonReceiverCall,
    token?: vscode.CancellationToken
  ): Promise<TracedDefinitionResult> {
    if (token?.isCancellationRequested) { return cancelledDefinitionResult(); }
    const manager = this.entityMappingManager;
    // the queried symbol = the segment under the cursor (the method layer no longer queries the root symbol — when the root object is not in .def, the chain does not break with it);
    // the full access path of the attribute sub-probe (possibly multiple segments) is recorded in detail.
    const symbol = access ? access.currentSymbol : (declaredMethodName as string);
    const query = symbol;
    const basename = path.basename(document.fileName);
    const layers: JumpLayerTrace[] = [];
    const totalTimer = jumpTimeStart();

    // object context: the class under the cursor — input for the object-level .def judgment. Resolve the current document
    // text directly (single file, does not trigger PythonClassIndex's whole-repo scan: the .def hit path therefore
    // stays the same order of magnitude as the old implementation, not slower due to the object-level probe); when it cannot be obtained, degrade to file-level.
    let enclosingName: string | undefined;
    let enclosingNote = '';
    try {
      const parsed = parsePythonFile(document.getText(), document.fileName);
      const enclosing = parsed.classes
        .filter(cls => position.line >= cls.startLine && position.line < cls.endLine)
        .sort((left, right) => right.startLine - left.startLine)[0];
      if (enclosing) {
        enclosingName = enclosing.name;
      } else {
        enclosingNote = 'no enclosing class';
      }
    } catch (error) {
      enclosingNote = `enclosing class error: ${layerErrorMessage(error)}`;
    }
    jumpLog('info', () =>
      `解析开始 query=${symbol} 文件=${basename}:${position.line + 1} ` +
        `对象类=${enclosingName ?? `(无:${enclosingNote})`}`
    );
    const defTimer = jumpTimeStart();

    // ── Tier-0 receiver-section gate (user order 2026-10-21): self.cell./self.base./self.client.
    // call candidates accept only def declarations from the matching section
    // (CellMethods/BaseMethods/ClientMethods); a mismatch skips; no property sub-probe (receiver
    // section is not a property); the section filter precedes all later gates.
    // #69 (2026-12-10): two gaps closed — ① a section hit no longer returns the .def
    // declaration directly: it runs the unified resolveDefMethodPythonTarget chain
    // (identity binding → parent chain → convention chain → whole-project unique name)
    // and prefers the Python implementation, falling back to the .def declaration;
    // ② a full probe miss no longer hard-returns: it continues down to the
    // python-mro / file-scope layers like the ordinary chain.
    if (receiver) {
      const receiverParts: string[] = [`receiver=self.${receiver.receiver} → ${receiver.section}`];
      // Tier-0 only gates which .def declaration the probes may hit; every later arm of
      // the chain is section-unaware, so the whole rest of the ladder (implementation
      // chain first, .def declaration as the final fallback) is shared with the
      // non-receiver path below — one fall-through instead of a hard return.
      let receiverDeclLocation: vscode.Location | null = null;
      const receiverProbes: Array<{
        via: string;
        run: () => Promise<{ defFile: string; line: number; identity?: DefinitionSymbolIdentity } | null>;
      }> = [];
      if (enclosingName) {
        receiverProbes.push({
          via: `object=${enclosingName}`,
          run: () =>
            manager.resolveMethodDefinitionForClass(
              enclosingName as string,
              symbol,
              receiver.section,
              document.fileName
            )
        });
      }
      receiverProbes.push({
        via: `file=${basename}`,
        run: () => manager.resolveMethodDefinition(document.fileName, symbol, receiver.section)
      });
      for (const probe of receiverProbes) {
        if (token?.isCancellationRequested) { return cancelledDefinitionResult(); }
        let hit: { defFile: string; line: number; identity?: DefinitionSymbolIdentity } | null;
        try {
          hit = await probe.run();
        } catch (error) {
          receiverParts.push(`method ${probe.via} error=${layerErrorMessage(error)}`);
          continue;
        }
        if (token?.isCancellationRequested) { return cancelledDefinitionResult(); }
        if (hit) {
          receiverDeclLocation = new vscode.Location(
            vscode.Uri.file(hit.defFile),
            new vscode.Position(hit.line - 1, 0)
          );
          receiverParts.push(`method ${probe.via} hit ${path.basename(hit.defFile)}:${hit.line}`);
          jumpLog('info', () =>
            `层0 接收者段闸命中(${receiver.section}) → ${receiverDeclLocation?.uri.fsPath}:${(receiverDeclLocation?.range.start.line ?? 0) + 1} ${defTimer()}ms`
          );
          // Implementation-first (IDE-NAV-015): same chain as F12/call-hierarchy — the
          // .def declaration above only seeds identity; the Python implementation wins
          // when any chain arm finds one, the declaration below is the honest fallback.
          try {
            const pythonTarget = await resolveDefMethodPythonTarget(
              defDocumentShim(hit.defFile),
              symbol,
              receiver.section,
              manager,
              hit.identity ?? null
            );
            if (token?.isCancellationRequested) { return cancelledDefinitionResult(); }
            if (pythonTarget) {
              receiverParts.push(`python impl ${path.basename(pythonTarget.filePath)}:${pythonTarget.line}`);
              jumpLog('info', () =>
                `层0 接收者段闸实现命中(${receiver.section}) → ${pythonTarget.filePath}:${pythonTarget.line} ${defTimer()}ms`
              );
              return {
                location: new vscode.Location(
                  vscode.Uri.file(pythonTarget.filePath),
                  new vscode.Position(Math.max(pythonTarget.line - 1, 0), pythonTarget.character)
                ),
                layers: [{ layer: 'entity-def', query, status: 'hit', detail: receiverParts.join('; ') }]
              };
            }
            receiverParts.push('python impl miss');
          } catch (error) {
            receiverParts.push(`python impl error=${layerErrorMessage(error)}`);
          }
          layers.push({ layer: 'entity-def', query, status: 'hit', detail: receiverParts.join('; ') });
          jumpLog('info', () =>
            `层0 接收者段闸无实现回落 .def 声明(${receiver.section}) ${defTimer()}ms`
          );
          return { location: receiverDeclLocation, layers };
        }
        receiverParts.push(`method ${probe.via} miss`);
      }

      // Gap ② (#69): the section declaration is unprobeable — do not hard-return.
      // Seed the same unified chain without identity (parent chain → convention chain
      // `scripts/<role>/<Entity>.py` → whole-project unique name); on a miss the
      // python-mro / file-scope layers below stay section-unaware and keep answering.
      const guessName = enclosingName ?? path.basename(document.fileName, '.py');
      const missDefFile =
        findEntityDefinitionFile(guessName, document) ??
        findDefinitionFileByCategory(guessName, 'interface', document) ??
        findDefinitionFileByCategory(guessName, 'component', document);
      if (missDefFile) {
        try {
          const pythonTarget = await resolveDefMethodPythonTarget(
            defDocumentShim(missDefFile),
            symbol,
            receiver.section,
            manager,
            null
          );
          if (token?.isCancellationRequested) { return cancelledDefinitionResult(); }
          if (pythonTarget) {
            receiverParts.push(`python impl ${path.basename(pythonTarget.filePath)}:${pythonTarget.line}`);
            jumpLog('info', () =>
              `层0 接收者段闸落空后约定链命中(${receiver.section}) → ${pythonTarget.filePath}:${pythonTarget.line} ${defTimer()}ms`
            );
            return {
              location: new vscode.Location(
                vscode.Uri.file(pythonTarget.filePath),
                new vscode.Position(Math.max(pythonTarget.line - 1, 0), pythonTarget.character)
              ),
              layers: [{ layer: 'entity-def', query, status: 'hit', detail: receiverParts.join('; ') }]
            };
          }
          receiverParts.push('python impl miss');
        } catch (error) {
          receiverParts.push(`python impl error=${layerErrorMessage(error)}`);
        }
      }
      jumpLog('info', () =>
        `层0 接收者段闸落空(${receiver.section} 无候选),续落实现层 ${defTimer()}ms`
      );
      layers.push({ layer: 'entity-def', query, status: 'miss', detail: receiverParts.join('; ') });
    }

    // ── layer 1 entity-def: object-level (class granularity) -> file-level (owner attribution); attribute sub-probe first (contract) ──
    const defParts: string[] = [];
    let defLocation: vscode.Location | null = null;
    let propertyHit = false;

    // #69 receiver fall-through: tier-0 already ran the section-gated probes (and the
    // unified chain) above; a receiver call is a method call, never a property probe,
    // and re-probing here without the section filter would resurrect a wrong-section
    // declaration — skip straight to the section-unaware implementation layers.
    if (access && !receiver) {
      const propertyProbes: Array<{
        via: string;
        run: () => Promise<{ defFile: string; line: number } | null>;
      }> = [];
      if (enclosingName) {
        propertyProbes.push({
          via: `object=${enclosingName}`,
          run: () =>
            manager.resolvePropertyDefinitionForClass(
              enclosingName as string,
              access.fullPath,
              access.rootSymbol,
              document.fileName
            )
        });
      }
      propertyProbes.push({
        via: `file=${basename}`,
        run: () => manager.resolvePropertyDefinition(document.fileName, access.fullPath, access.rootSymbol)
      });
      // Fault C (2026-11-18 P0 user-reported "index all unusable during a scan"): the index is
      // incrementally accumulated; queries check the existing index first and return on a hit — no longer
      // requiring a "full scan complete" as a query precondition (the old version waited here 5s for the first scan, even though symbols of already-parsed files were clearly in memory and not queried).
      const runPropertyProbes = async (tag: string): Promise<boolean> => {
        for (const probe of propertyProbes) {
          if (token?.isCancellationRequested) { return false; }
          let hit: { defFile: string; line: number } | null;
          try {
            hit = await probe.run();
          } catch (error) {
            defParts.push(`property(${access.fullPath}) ${probe.via} error=${layerErrorMessage(error)}`);
            continue;
          }
          if (hit) {
            defLocation = new vscode.Location(
              vscode.Uri.file(hit.defFile),
              new vscode.Position(hit.line - 1, 0)
            );
            // the definition of an attribute access = the def's attribute declaration line (defLocation); the declaration
            // of its type (types.xml) is not the definition of the attribute access — only when looking up the type name in def should one go there,
            // so type declarations are no longer prioritized (corrected by user feedback 2026-11-04).
            defParts.push(
              `property(${access.fullPath}) ${probe.via}${tag} hit ${path.basename(hit.defFile)}:${hit.line}`
            );
            return true;
          }
          defParts.push(`property(${access.fullPath}) ${probe.via}${tag} miss`);
        }
        return false;
      };

      propertyHit = await runPropertyProbes('');
      if (token?.isCancellationRequested) { return cancelledDefinitionResult(); }
      if (!propertyHit) {
        // IDXRECON-15: the full scan runs on the single-slot scheduler; a
        // targeted glob fired mid-scan queues at its true cost (measured
        // 0.5-1s once the first press is ~1.3s in). So one probe before the
        // scan lands yields to the scan instead; token waiters keep the old
        // path (cancellation must reach the probe chain directly).
        const managerWithScan = manager as EntityMappingManager & {
          isInitialScanComplete?: () => boolean;
          waitForInitialScan?: () => Promise<void>;
        };
        if (!token && managerWithScan.isInitialScanComplete?.() === false && managerWithScan.waitForInitialScan) {
          if (await waitForDefinitionScan(() => managerWithScan.waitForInitialScan!(), token)) {
            propertyHit = await runPropertyProbes('');
          }
        } else {
          // incremental miss and the first scan may still be running -> an interactive-budget fallback wait (1s, cancellable by token)
          // then re-query once; only when still a miss is it judged a miss. When the first scan is already complete the wait returns immediately,
          // zero extra cost — the timeout gate is kept but is no longer the normal 5s delay.
          if (managerWithScan.waitForInitialScan) {
            const ready = await waitForDefinitionScan(() => managerWithScan.waitForInitialScan!(), token);
            if (token?.isCancellationRequested) { return cancelledDefinitionResult(); }
            if (ready) { propertyHit = await runPropertyProbes(' retry'); }
          }
        }
      }
      if (token?.isCancellationRequested) { return cancelledDefinitionResult(); }
    }

    // The `<Type>` in a .def is the wire/storage type. Before handing a nested self access to the
    // .def property declaration (or giving up as an unknown receiver), check whether the
    // implementedBy picker proves a concrete runtime class with this member.
    if (access && !receiver) {
      const runtimeHit = await this.resolveRuntimeClassMember(document, access, symbol, token);
      if (runtimeHit) {
        return { location: runtimeHit.location, layers: [...layers, ...runtimeHit.layers] };
      }
    }

    // A member of self.component is not a method on self. Until its receiver
    // type is known, leave it to the Python language server rather than guessing.
    // Receiver calls are exempt (#69): the section gate above already ruled, and a
    // receiver access always has currentSymbol !== rootSymbol (cell vs method).
    if (!defLocation && !receiver && access && access.currentSymbol !== access.rootSymbol) {
      return { location: null, layers: [{ layer: 'entity-def', query, status: 'miss',
        detail: 'nested receiver type is unknown; ' + defParts.join('; ') }] };
    }

    // #69 receiver fall-through: never re-probe here without the section filter — a
    // section-mismatched declaration must not resurrect; the tier-0 gate already
    // pushed the entity-def record, so only the section-unaware layers run below.
    if (!defLocation && !receiver) {
      const methodProbes: Array<{
        via: string;
        run: () => Promise<{ defFile: string; line: number } | null>;
      }> = [];
      if (enclosingName) {
        methodProbes.push({
          via: `object=${enclosingName}`,
          run: () => manager.resolveMethodDefinitionForClass(enclosingName as string, symbol, undefined, document.fileName)
        });
      }
      methodProbes.push({
        via: `file=${basename}`,
        run: () => manager.resolveMethodDefinition(document.fileName, symbol)
      });
      for (const probe of methodProbes) {
        if (token?.isCancellationRequested) { return cancelledDefinitionResult(); }
        let hit: { defFile: string; line: number } | null;
        try {
          hit = await probe.run();
        } catch (error) {
          defParts.push(`method ${probe.via} error=${layerErrorMessage(error)}`);
          continue;
        }
        if (definitionDispatchGateForTests) {
          // IDE-AUD-016: once the real def dependency chain is dispatched (the probe's await returns) the gate is held; release is taken over by
          // the existing cancel re-check below — a cancel landing in this window = "abort after real work has started"
          await definitionDispatchGateForTests();
        }
        if (token?.isCancellationRequested) { return cancelledDefinitionResult(); }
        if (hit) {
          defLocation = new vscode.Location(
            vscode.Uri.file(hit.defFile),
            new vscode.Position(hit.line - 1, 0)
          );
          defParts.push(`method ${probe.via} hit ${path.basename(hit.defFile)}:${hit.line}`);
          break;
        }
        defParts.push(`method ${probe.via} miss`);
      }
    }

    const implementationFirst = !!access && !propertyHit;
    if (defLocation && !implementationFirst) {
      const detail = defParts.join('; ');
      // inside the closure, TS does not narrow the let: the hit position is first fixed as a const before entering the logging closure
      const hitLocation = defLocation;
      layers.push({ layer: 'entity-def', query, status: 'hit', detail });
      jumpLog('info', () =>
        `层1 entity-def 命中 → ${hitLocation.uri.fsPath}:${hitLocation.range.start.line + 1}` +
          `(${detail.slice(0, 200)}) ${defTimer()}ms`
      );
      return { location: defLocation, layers };
    }
    // #69 receiver fall-through: the entity-def record was already pushed by the
    // tier-0 gate — do not double-report a second entity-def miss here.
    if (!receiver) {
      const defDetail = defParts.join('; ') || enclosingNote || 'no .def index';
      layers.push({
        layer: 'entity-def',
        query,
        status: defLocation ? 'skip' : 'miss',
        detail: defLocation ? `deferred method declaration; ${defDetail}` : defDetail
      });
      jumpLog('info', () => `层1 entity-def ${defLocation ? '暂存方法声明，先查实现' : '落空'}(${defDetail.slice(0, 200)}) ${defTimer()}ms`);
    }
    const pyTimer = jumpTimeStart();

    // ── layer 2 python-mro: cross-file MRO + composition root; exception degrades to a miss, never breaking the chain at this layer ──
    if (!isPythonMroJumpEnabled()) {
      layers.push({ layer: 'python-mro', query: symbol, status: 'skip', detail: 'disabled by kbengine.python.enableMroJump' });
      jumpLog('info', () => '层2 python-mro 跳过(设置关闭)');
    } else if (!this.pythonClassIndex) {
      layers.push({ layer: 'python-mro', query: symbol, status: 'skip', detail: 'python class index unavailable' });
      jumpLog('info', () => '层2 python-mro 跳过(索引未注入)');
    } else {
      try {
        // IDE-IDX-018: take the full result with the partial marker — when the budget expires with only a static target,
        // that (possibly empty) candidate set must not be published as an authoritative negative enumeration.
        const resolution = await this.pythonClassIndex.resolveSelfMethodResolution(
          document.fileName,
          position.line,
          symbol,
          document,
          token
        );
        const resolved = resolution.candidates;
        // IDXRECON-17: the note names the missing layers (same readiness face as the Rust query track).
        const partialNote = resolution.partial
          ? ` (partial: ${resolution.readiness?.missing?.join(', ') || 'budget expired'})` : '';
        const candidates = declaredMethodName ? resolved.filter(candidate =>
          candidate.filePath !== document.fileName || candidate.line !== position.line) : resolved;
        if (candidates.length === 1) {
          const detail = describeMethodLocation(candidates[0]) + partialNote;
          layers.push({ layer: 'python-mro', query: symbol, status: 'hit', detail });
          jumpLog('info', () =>
            `层2 python-mro 命中 → ${candidates[0].filePath}:${candidates[0].line + 1}` +
              `(${detail.slice(0, 160)}) ${pyTimer()}ms`
          );
          return { location: toDefinitionLocation(candidates[0]), layers };
        }
        if (candidates.length > 1) {
          layers.push({
            layer: 'python-mro',
            query: symbol,
            status: 'hit',
            detail: `${candidates.length} candidates: ${candidates.map(describeMethodLocation).join(', ')}${partialNote}`
          });
          jumpLog('info', () =>
            `层2 python-mro 命中 ${candidates.length} 候选 → [${candidates
              .map(describeMethodLocation)
              .join(' | ')
              .slice(0, 300)}] ${pyTimer()}ms`
          );
          return { location: candidates.map(toDefinitionLocation), layers };
        }
        if (resolution.partial) {
          // IDE-IDX-018: budget-expired enumeration is incomplete — a miss is not an authoritative negative conclusion; record partial,
          // continue to the lower layers as a fallback; the next query naturally fills it in once budget/index is ready.
          layers.push({
            layer: 'python-mro',
            query: symbol,
            status: 'partial',
            detail: 'budget expired before full enumeration'
          });
          jumpLog('info', () => `层2 python-mro 预算到期,记 partial 不作权威落空 ${pyTimer()}ms`);
        } else {
          const missDetail = enclosingName
            ? 'no provider in mro/composition-roots/descendants'
            : enclosingNote || 'no enclosing class';
          layers.push({ layer: 'python-mro', query: symbol, status: 'miss', detail: missDetail });
          jumpLog('info', () => `层2 python-mro 落空(${missDetail}) ${pyTimer()}ms`);
        }
      } catch (error) {
        const missDetail = `error: ${layerErrorMessage(error)}`;
        layers.push({ layer: 'python-mro', query: symbol, status: 'miss', detail: missDetail });
        jumpLog('info', () => `层2 python-mro 异常降级为落空(${missDetail.slice(0, 160)})`);
      }
    }
    const fileScopeTimer = jumpTimeStart();

    // ── layer 3 file-scope: current file class scope / this file's MRO (fallback when the index lacks this file) ──
    try {
      const fileScope = this.resolveFileScope(document, position.line, symbol, declaredMethodName !== null);
      layers.push({
        layer: 'file-scope',
        query: symbol,
        status: fileScope.location ? 'hit' : 'miss',
        detail: fileScope.detail
      });
      if (fileScope.location) {
        // inside the closure, TS does not narrow: the hit line is first fixed as a const before entering the logging closure
        const hitLine = (Array.isArray(fileScope.location) ? fileScope.location[0] : fileScope.location).range.start.line;
        jumpLog('info', () =>
          `层3 file-scope 命中 → ${document.fileName}:${hitLine + 1}` +
            `(${fileScope.detail.slice(0, 160)}) ${fileScopeTimer()}ms`
        );
        return { location: fileScope.location, layers };
      }
      jumpLog('info', () => `层3 file-scope 落空(${fileScope.detail.slice(0, 200)}) ${fileScopeTimer()}ms`);
    } catch (error) {
      layers.push({
        layer: 'file-scope',
        query: symbol,
        status: 'miss',
        detail: `parse error: ${layerErrorMessage(error)}`
      });
    }

    if (defLocation) {
      layers.push({ layer: 'entity-def', query, status: 'hit', detail: 'Python implementation unavailable; use declaration' });
      jumpLog('info', () => `Python 实现未找到，回退 .def 声明(query=${symbol})`);
      return { location: defLocation, layers };
    }
    jumpLog('info', () => `跳转放弃: 三层全落空(query=${symbol}) 总耗时 ${totalTimer()}ms`);
    return { location: null, layers };
  }

  /**
   * layer 3: parse the current document text directly (does not depend on index scanning). Order: the cursor's own class first →
   * base classes within the same file (this file's MRO) → all real descendant candidates; exclude unrelated classes and the self-declaration line.
   */
  private resolveFileScope(
    document: vscode.TextDocument,
    line: number,
    symbol: string,
    excludeSelfLine: boolean
  ): { location: vscode.Location | vscode.Location[] | null; detail: string } {
    const parsed = parsePythonFile(document.getText(), document.fileName);
    const enclosing = parsed.classes
      .filter(cls => line >= cls.startLine && line < cls.endLine)
      .sort((left, right) => right.startLine - left.startLine)[0];
    const chain: Array<{ cls: PythonClassDef; how: string }> = [];
    if (enclosing) {
      const mro = linearizeC3(enclosing.qualifiedName ?? enclosing.name, name =>
        parsed.classes.filter(cls => (cls.qualifiedName ?? cls.name) === name));
      for (const name of mro) {
        const cls = parsed.classes.find(item => (item.qualifiedName ?? item.name) === name);
        if (cls) { chain.push({ cls, how: cls === enclosing ? 'same class' : `file-local base ${name}` }); }
      }
    }
    for (const item of chain) {
      const loc = item.cls.methods.get(symbol);
      if (!loc) {
        continue;
      }
      if (excludeSelfLine && loc.line === line) {
        continue;
      }
      return {
        location: new vscode.Location(
          vscode.Uri.file(document.fileName),
          new vscode.Position(loc.line, loc.character)
        ),
        detail: `${item.how}: ${item.cls.name}`
      };
    }
    if (enclosing) {
      const locations = new Map<string, vscode.Location>();
      for (const cls of parsed.classes) {
        if (cls === enclosing) { continue; }
        const mro = linearizeC3(cls.qualifiedName ?? cls.name, name =>
          parsed.classes.filter(item => (item.qualifiedName ?? item.name) === name));
        if (!mro.includes(enclosing.qualifiedName ?? enclosing.name)) { continue; }
        for (const name of mro) {
          const provider = parsed.classes.find(item => (item.qualifiedName ?? item.name) === name);
          const loc = provider?.methods.get(symbol);
          if (!loc || (excludeSelfLine && loc.line === line)) { continue; }
          locations.set(`${loc.line}:${loc.character}`, new vscode.Location(vscode.Uri.file(document.fileName), new vscode.Position(loc.line, loc.character)));
          break;
        }
      }
      if (locations.size) {
        const candidates = [...locations.values()];
        return { location: candidates.length === 1 ? candidates[0] : candidates,
          detail: `file-local descendants: ${candidates.length} implementation(s)` };
      }
    }
    return {
      location: null,
      detail: enclosing
        ? `class ${enclosing.name} (of ${parsed.classes.length} classes in file) does not define ${symbol}`
        : `no enclosing class; no class in file defines ${symbol}`
    };
  }
}
