import { publishedMethod } from '../backend/entityMethodTypeFacts';
// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as nodeFs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import * as vscode from 'vscode';
import { documentEventCacheKey, findEventCallsCached } from '../eventApi';
import { EntityMappingManager } from '../entityMapping';
import { getDocumentLines } from '../backend/documentStore';
import { getTypeStorageShape } from '../databaseSchema';
import { getWorkspaceRootForDocument, getDefinitionWorkspaceLayout, findDefinitionTextByCategory, defBufferStampForRoot, resolveEntityAnnotationType, resolveEntityAnnotationTypeWithReason, resolveEntityFixedDictMember, runtimeClassDisplayAnnotationForTypeName, findRuntimeClassDefinitionForCustomType, getEntityCustomTypesSnapshot } from '../definitionWorkspace';
import { getHookByName } from '../hooks';
import { getEntryHookByName, isComponentEntryScriptFile } from '../backend/entryHooks';
import { renderDefPropertyTimingNote } from '../backend/hookSequencing';
import { DETAIL_LEVELS, KBENGINE_FLAGS, KBENGINE_RELOAD_FUNCTIONS, KBENGINE_TYPES } from '../backend/kbengineMetadata';
import { resolveEntityBuiltinPropertyHit, resolveEntityComponentFaceFromPath, type EntityComponentFace } from '../backend/entityBuiltinProperties';
import { formatBuiltinPropertyHover, formatEntityDefMethodHover, formatEventStatsHover, formatFixedDictKeyHover, formatImplementedBySubscriptNoteHover, formatInferredReturnHover, formatSelfPropertyTypeHover } from '../backend/hoverMarkdown';
import { apiDocDomainsForFace, formatApiDocHover, formatApiDocSupplement, getKbengineApiAccessAtPosition, getPythonCallbackDefinitionAtPosition, lookupApiDoc } from '../backend/pythonApiHoverDocs';
import { currentHoverLanguageEnv, readHoverLanguageSetting, resolveHoverLanguage } from '../hoverLocale';
import { hasLocalReturnCandidate, matchingAssignments, resolveLocalVariableReturnTypeFromSnapshot } from '../backend/pythonReturnTypeInference';
import { collectModuleDictRecords, moduleDictAnnotation } from '../backend/moduleDictTypedDicts';
import type { ConfigTypedDict } from '../backend/configTypedDict';
import { inferDefReturnFromBody } from '../backend/functionReturnBodyInference';
import {
  annotationFromTypeExpression,
  createImportedCallTypeResolver,
  typeExpressionFromAnnotation,
  uniqueQualifiedFunctionName,
  type FunctionBodyInferenceResolvers,
  type ImportedPythonModule
} from '../backend/functionBodyTypeAdapter';
import { pyreflyTypeQueries } from '../backend/pyreflyTypeFacts';
import type { TypeFact } from '../backend/typeFact';
import type { TypeQueryKey } from '../backend/typeQueryKey';
import { inferLocalReturnTypeFromRust } from '../backend/localReturnTypeRust';
import { serveSignatureHelpFromRust } from '../backend/kodeCoreShadowFaces';
import { flowVersionKeyForDocument } from '../flowVersionKey';
import { resolveAnnotationTypeWithReason } from '../pythonTypeStubs';
import { resolveSelfPropertyAnnotation, type DefPropertyLocator } from '../backend/selfPropertyTypeInference';
import {
  fixedDictChainRootType,
  fixedDictSubscriptContextAt,
  implementedByFixedDictOfAnnotation,
  resolveFixedDictSubscriptKey,
  resolveWireDictSubscriptKeyFromContainer,
  type FixedDictKeyResolution,
  type FixedDictSubscriptChainContext
} from '../backend/fixedDictSubscript';
import {
  implBindingsForDocument,
  resolveCreateObjFromDictInputBindings,
  resolveCreateObjFromDictInputReceiver
} from '../backend/createObjFromDictInput';
import { behaviorEntriesForSymbol, behaviorNotesMarkdown, fixedDictBehaviorNoteMarkdown } from '../backend/behaviorKnowledge';
import { isFixedDictTypeName } from '../backend/behaviorLints';
import { getPythonReceiverCallAtPosition, type PythonReceiverCall, getPythonSelfAccessAtPosition, getPythonCallAtPosition, type PythonCallAtPosition } from '../backend/pythonLanguageUtils';
import { cellScriptRoleAndEntity, collectCellDataDefUniverse, fetchCellDataKeys, type CellDataKeyEntry } from '../backend/cellDataCompletion';
import { cellDataProvenStateAtLine } from '../backend/cellDataCallbackCheck';
import { cellDataHoverMarkdown } from '../backend/cellDataHover';
import { collectCreationParamsKeys, createNamespaceTimelineMarkdown } from '../backend/createNamespaceTimeline';
import { getKbeAliases, resolveKbeAccessAtPosition, buildEntityTypeRuntimeHints } from '../kbeModuleIndex';
import {
  getMathAliases,
  getMathSymbol,
  resolveMathAccessAtPosition,
  resolveMathImportedSymbolAtPosition
} from '../mathModuleIndex';
import { engineApiAdapter } from '../backend/engineApiAdapter';
import { dataDictProcessDomain, dataDictSiteInDomain, pythonProcessFromPath } from '../backend/pythonProcess';
import { GlobalDataDictIndex, getDataDictAccessInCodeContext, getKbeDataDictAccessAtPosition, inferDataDictValueType, isKeyInsideLineComment, queryDataDictSitesForAccess, resolveScopeRoot } from '../globalDataIndex';
import type { DictValueTypeStore } from '../dictValueTypes';
import { getCallArgTypeStore } from '../callArgTypes';
import { resolveEntityTypeOfName } from '../entityFlowTypes';
import { createHoverRequestDeadline, createWaiterUnionToken, raceWithBudget } from '../hoverBudget';
import { TAG_HOVER_DOCS, getLanguageFeatureConfig } from './shared';
import { getKodeCoreShadowGate, serveHoverFromRust } from '../backend/kodeCoreShadowFaces';
import { formatDefMethodParameter, formatDefMethodSignature } from './completion';
import { awaitDataDictIndexReady, getPythonDataDictIndexGeneration, isPythonDataDictIndexEnabled } from './pythonDefinition';
import { getPythonMethodDeclarationAtPosition } from './callHierarchy';
import { wireMethodSignatureHoverNote } from '../backend/runtimeWireSignature';
import { createGeneratedStubHover } from '../generatedStubLookup';
/**
 * Batch 159 (user order "hover still needs a long loading"): concurrent hovers at the same position each re-ran
 * the entire async resolution chain. Deduplicate in-flight by (file+version+line+column): a second concurrent hover
 * directly shares the first's in-flight Promise. In-flight only, no settled-result caching — warm-path speedup is
 * carried by the manager's own mtime/parse cache (hoverBudget contract: repeated hovers must still go through
 * the def parse cache and count as hits); caching settled results would freeze annotations over the TTL window,
 * missing index updates, and blind the cache hit counter. Document edits (version change) invalidate naturally; stored
 * on the provider instance: production single-instance semantics unchanged, tests building a provider per case isolate naturally.
 */
export const HOVER_MEMO_LIMIT = 256;

export interface HoverMemoEntry {
  documentVersion: number;
  promise: Promise<vscode.Hover | null>;
  /** IDE-BUD-008: waiters registered on the merged request (the shared computation cancels only when everyone cancels) */
  addWaiter(waiterToken: vscode.CancellationToken | undefined): () => void;
}

export function hoverMemoKey(document: vscode.TextDocument, position: vscode.Position): string {
  return `${document.fileName}#${document.version}#${position.line}#${position.character}`;
}

/** IDE-MET-003: hover branch-level timing surface — start(label) returns a segment-ending stop */
export interface HoverPhaseTimer {
  start(label: string): () => void;
}

/** IDE-REV-032: test-surface in-flight gate — the window between the provider passing the entry guard (request truly
 * started) and any result being produced (not yet done) where a hit is certain. Always null in production, zero
 * behavior difference; the test side releases it (idiom = set setHoverInFlightGateForTests(null) when releasing,
 * recursive reentry then takes the original path). */
export let hoverInFlightGateForTests: (() => Promise<void>) | null = null;

export function setHoverInFlightGateForTests(gate: (() => Promise<void>) | null): void {
  hoverInFlightGateForTests = gate;
}

/** Workspace types.xml registry path for any document (py/def alike); null
 * when no workspace layout is resolvable, which leaves getTypeStorageShape
 * alias-free instead of XML-parsing the document itself. */
function typesXmlPathForDocument(document: vscode.TextDocument): string | null {
  const root = getWorkspaceRootForDocument(document);
  return root ? getDefinitionWorkspaceLayout(root).typesXmlPath : null;
}

/**
 * C-23 (delivery 3) exit annotation attachment: when the hovered word hits the symbols of a KB-001 structured entry,
 * append the bilingual "symptom + correct usage + evidence" segment to the existing hover tail; with no existing hover,
 * build an annotation-only hover (the knowledge presentation channel). When the existing contents is a single MarkdownString,
 * **rebuild a new instance** before appending (the memo cache shares one Hover instance across requests, in-place append
 * stacks up repeatedly with request count); array/unknown shapes are returned untouched. For non-python documents / switch
 * off / no hit, behavior is bit-identical to before attachment.
 */
function attachBehaviorNotesToHoverResult(
  result: vscode.ProviderResult<vscode.Hover>,
  document: vscode.TextDocument,
  position: vscode.Position
): vscode.ProviderResult<vscode.Hover> {
  // Synchronous results stay synchronously returned (existing test alignment: provideHover returns a Hover directly; only
  // the async surface (self-managed property budget leg) goes through the Promise chain)
  if (result && typeof (result as { then?: unknown }).then === 'function') {
    return (result as Promise<vscode.Hover | null | undefined>)
      .then(hover => applyBehaviorNotes(hover, document, position));
  }
  return applyBehaviorNotes(result as vscode.Hover | null, document, position);
}

function applyBehaviorNotes(
  hover: Awaited<vscode.ProviderResult<vscode.Hover>>,
  document: vscode.TextDocument,
  position: vscode.Position
): vscode.Hover | null {
  if (document.languageId !== 'python') {
    return hover ?? null;
  }
  if (!getLanguageFeatureConfig().hoverBehaviorNotes) {
    return hover ?? null;
  }
  const wordRange = document.getWordRangeAtPosition(position, /\w+/);
  if (!wordRange) {
    return hover ?? null;
  }
  const entries = behaviorEntriesForSymbol(document.getText(wordRange));
  if (entries.length === 0) {
    return hover ?? null;
  }
  const notes = behaviorNotesMarkdown(entries);
  const contents = hover?.contents as unknown;
  if (contents && typeof contents === 'object' && 'value' in contents
    && typeof (contents as vscode.MarkdownString).value === 'string') {
    const markdown = new vscode.MarkdownString(
      `${(contents as vscode.MarkdownString).value}${notes}`
    );
    return new vscode.Hover(markdown);
  }
  if (hover) {
    return hover; // Unknown contents shape: no guessing, return as-is
  }
  // No existing hover: the annotation becomes its own hover (drop the leading separator)
  return new vscode.Hover(new vscode.MarkdownString(notes.replace(/^\n\n---\n\n/, '')));
}

/**
 * KSEM-CELL-14: cellData lifecycle annotation attachment — when the cursor lands on a `self.cellData` receiver
 * token, provide the bilingual segment covering "field origin (def key universe) / snapshot meaning (base snapshot dict vs
 * cellapp not installing properties) / currently provable state (onGetCell two-state flow)". Reuses the C-23 knowledge
 * presentation master switch (hoverBehaviorNotes): both are static knowledge annotation surfaces, no extra switch; the key universe
 * RPC is cached keyed by document version (same alignment as typeInlayHints, bounded against bloat).
 */
const CELL_DATA_HOVER_KEYS_CACHE_MAX = 8;
const cellDataHoverKeysCache = new Map<string, CellDataKeyEntry[] | null>();

/**
 * Unified hover-exit attachment (C-23 behavior annotations + KSEM-CELL-14 cellData lifecycle annotation).
 * The class provideHover and the languageServices timing assembly must both use this entry — previously the assembly
 * called provideHoverTimed directly and bypassed both annotation layers (confirmed by the 2026-11-12 real-machine full-chain
 * acceptance: the lifecycle annotation's production assembly surface was always missing, unit cases via class provideHover masked it).
 */
export function provideHoverWithNotes(
  timed: vscode.ProviderResult<vscode.Hover>,
  document: vscode.TextDocument,
  position: vscode.Position
): vscode.ProviderResult<vscode.Hover> {
  // C-23 (delivery 3): attach behavior annotations uniformly at the exit — KB-001 structured entries attach by hovered word,
  // covering every hover branch exit (annotations are purely static knowledge, zero index queries, outside the budget gate)
  const noted = attachBehaviorNotesToHoverResult(timed, document, position);
  // KSEM-CELL-14: take over only `self.cellData` receiver tokens (the sync probe runs first; other
  // positions keep the existing synchronous-return alignment); only on a hit does the result chain go async with the lifecycle annotation attached
  if (!cellDataLifecycleProbe(document, position)) {
    return noted;
  }
  return Promise.resolve(noted).then(hover =>
    attachCellDataLifecycleNote(hover, document, position)
  );
}

/** Sync probe: takes over only `self.cellData` single-segment receivers; only on a hit does the result chain go async. */
function cellDataLifecycleProbe(
  document: vscode.TextDocument,
  position: vscode.Position
): { role: 'cell' | 'base'; entity: string } | null {
  if (document.languageId !== 'python') {
    return null;
  }
  if (!getLanguageFeatureConfig().hoverBehaviorNotes) {
    return null;
  }
  const access = getPythonSelfAccessAtPosition(
    document.lineAt(position.line).text,
    position.character
  );
  if (!access || access.currentSymbol !== 'cellData' || access.fullPath !== 'cellData') {
    return null;
  }
  return cellScriptRoleAndEntity(document.fileName);
}

async function attachCellDataLifecycleNote(
  hover: vscode.Hover | null | undefined,
  document: vscode.TextDocument,
  position: vscode.Position
): Promise<vscode.Hover | null> {
  const role = cellDataLifecycleProbe(document, position);
  if (!role) {
    return hover ?? null;
  }
  // KSEM-CELL-15: the cache key carries the def buffer generation (same alignment as typeInlayHints) — an open def's
  // unsaved edit/save/close invalidates the cache, refreshing the lifecycle annotation's key universe.
  const hoverRoot = getWorkspaceRootForDocument(document);
  const cacheKey =
    `${flowVersionKeyForDocument(document)}#${role.entity}#${hoverRoot ? defBufferStampForRoot(hoverRoot) : ''}`;
  let keys = cellDataHoverKeysCache.get(cacheKey);
  if (keys === undefined) {
    const defs = collectCellDataDefUniverse(role.entity, (name, category) =>
      findDefinitionTextByCategory(name, category, document));
    try {
      keys = await fetchCellDataKeys(role.entity, defs);
    } catch {
      keys = null; // Transport failure degradation: lifecycle semantics remain, no key invented
    }
    if (cellDataHoverKeysCache.size >= CELL_DATA_HOVER_KEYS_CACHE_MAX) {
      cellDataHoverKeysCache.clear();
    }
    cellDataHoverKeysCache.set(cacheKey, keys);
  }
  const proven = cellDataProvenStateAtLine(document.getText(), position.line);
  const note = cellDataHoverMarkdown({
    role: role.role,
    entity: role.entity,
    keys,
    inWindow: proven.inWindow,
    state: proven.state
  });
  // contents normalization (confirmed on real machines 2026-11-12): a real vscode.Hover's contents is always an array
  // (a single MarkdownString at construction is normalized too), accepting only a single object misjudges → annotations silently lost; array/
  // single-object shapes both rebuild the first segment before appending. Rebuild a new instance to append (the memo cache shares one Hover
  // instance across requests, in-place append stacks up repeatedly).
  const rawContents = hover?.contents as unknown;
  const parts: unknown[] = Array.isArray(rawContents) ? rawContents : [rawContents];
  const first = parts[0] as { value?: string } | undefined;
  if (first && typeof first === 'object' && typeof first.value === 'string') {
    const rebuilt = parts.slice();
    rebuilt[0] = new vscode.MarkdownString(`${first.value}${note}`);
    return new vscode.Hover(rebuilt as vscode.MarkdownString[]);
  }
  if (hover) {
    return hover; // Unknown contents shape: no guessing, return as-is
  }
  // No existing hover: the annotation becomes its own hover (drop the leading separator)
  return new vscode.Hover(new vscode.MarkdownString(note.replace(/^\n\n---\n\n/, '')));
}

const importedTypeSourceVersions = new Map<string, { digest: string; version: number }>();

// MODULE-DICT-TYPEDDICT-001: per-document cache of module-level dict records
// (literal + write-site derived). One entry per file, keyed by document
// version — a hover reparse only happens after an edit.
const moduleDictRecordsCache = new Map<string, { version: number; records: ReturnType<typeof collectModuleDictRecords> }>();

function moduleDictRecordsFor(document: vscode.TextDocument) {
  const version = Number.isInteger(document.version) ? document.version : 0;
  const cached = moduleDictRecordsCache.get(document.fileName);
  if (cached && cached.version === version) {
    return cached.records;
  }
  const records = collectModuleDictRecords(document.getText(), document.fileName);
  moduleDictRecordsCache.set(document.fileName, { version, records });
  return records;
}

export class KBEngineHoverProvider implements vscode.HoverProvider {
  // The entity def method annotation surface (user order: marking KBEngine functions by name alone is unsound) needs the
  // def index, injected the same way as RpcCodeLensProvider; optional parameters keep the existing no-argument test alignment.
  // GLOBDATA-002: data dictionary key index injection (optional) for key type hovers; skipped when not injected.
  constructor(
    private readonly entityMappingManager?: EntityMappingManager,
    private readonly dataDictIndex?: GlobalDataDictIndex,
    // KODE-DICTTYPE-001: ordinary dict container store (optional; absent →
    // this face is skipped and the ordinary chain answers unchanged)
    private readonly dictValueTypes?: DictValueTypeStore
  ) {}

  // Batch 159: dedupe in-flight hovers at the same position (provider-instance level; production single-instance semantics unchanged,
  // tests building a provider per case isolate naturally).
  private readonly hoverMemo = new Map<string, HoverMemoEntry>();

  /**
   * In-flight sharing: concurrent hovers with the same key and version reuse one Promise; settled entries deregister immediately.
   * IDE-BUD-008: the shared computation's token = the union of all registered waiters (cancel only when everyone cancels),
   * a single waiter's cancel affects only its own respond, never severing a computation others still await; waiters'
   * unregister functions are called when their own respond settles.
   */
  private memoizedHover(
    key: string,
    documentVersion: number,
    run: (sharedToken: vscode.CancellationToken) => Promise<vscode.Hover | null>,
    waiterToken?: vscode.CancellationToken
  ): Promise<vscode.Hover | null> {
    const inflight = this.hoverMemo.get(key);
    if (inflight && inflight.documentVersion === documentVersion) {
      inflight.addWaiter(waiterToken); // Unregistration is cleaned up uniformly as the shared promise settles
      return inflight.promise;
    }
    const union = createWaiterUnionToken();
    const unregister = union.addWaiter(waiterToken);
    const promise = run(union.token);
    const entry: HoverMemoEntry = {
      documentVersion,
      promise,
      addWaiter: nextToken => union.addWaiter(nextToken)
    };
    this.hoverMemo.set(key, entry);
    if (this.hoverMemo.size > HOVER_MEMO_LIMIT) {
      const oldest = this.hoverMemo.keys().next().value;
      if (oldest !== undefined) {
        this.hoverMemo.delete(oldest);
      }
    }
    // Settle means deregister (success or failure alike): settled results are not reused, later hovers re-walk the manager's warm cache
    const drop = () => {
      const memoEntry = this.hoverMemo.get(key);
      if (memoEntry && memoEntry.promise === promise) {
        this.hoverMemo.delete(key);
      }
      unregister();
      union.dispose();
    };
    promise.then(drop, drop);
    return promise;
  }

  provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.Hover> {
    return provideHoverWithNotes(this.provideHoverTimed(document, position, token), document, position);
  }

  /**
   * IDE-MET-003: hover branch-level timing records — the timer is injected by the adapter layer (per-request
   * operation.startSubPhase), concurrent requests attribute separately; with no timing surface passed it costs zero, behavior
   * identical to provideHover. Four branch labels: annotation-query (annotation query),
   * def-mapping (def mapping/def attribution), schema (signature/param gate/property table), render;
   * total time is carried by operation.elapsedMs.
   */
  provideHoverTimed(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken,
    timer?: HoverPhaseTimer,
    // Flip the reentry flag directly: true = the Rust leg already tried (miss), this round goes straight down the existing TS chain
    rustHoverAttempted?: boolean,
    // Batch D reentry flag: true = the local-return annotation surface (Rust receiver pinning) already tried (miss),
    // this round goes straight down the downstream existing chain (TYP-ARRAY/data dictionary/self properties, etc.)
    localReturnAttempted?: boolean
  ): vscode.ProviderResult<vscode.Hover> {
    if (token?.isCancellationRequested) { return null; }
    if (hoverInFlightGateForTests) {
      // IDE-REV-032: gate a deterministic in-flight window; the releasing side clears the gate, re-entry follows the original path
      const gate = hoverInFlightGateForTests;
      return gate().then(() => this.provideHoverTimed(document, position, token, timer, rustHoverAttempted, localReturnAttempted));
    }
    // 2026-11-08 user directive "switch directly to rust": under the service track, corpus documents (.def + the three
    // XML kinds) hover goes to Rust first (kode-server textDocument/hover); a Rust hit is used immediately,
    // a miss (null: unknown word/non-corpus/any failure) re-enters the existing TS chain below (rustHover-
    // Attempted guards re-entry). Python docs pass straight through to TS with zero requests. This branch sits before the deadline
    // is established: the Rust leg carries its own end-to-end interaction budget (INTERACTIVE_SERVE_BUDGET_MS;
    // KBUG-TIME); after a miss, re-entry goes through the TS budget gate again and does not consume TS budget.
    if (
      !rustHoverAttempted &&
      document.languageId !== 'python' &&
      getKodeCoreShadowGate()?.serveFromRust()
    ) {
      return serveHoverFromRust(document, position).then(value =>
        value !== null
          ? new vscode.Hover(new vscode.MarkdownString(value))
          : this.provideHoverTimed(document, position, token, timer, true, localReturnAttempted)
      );
    }
    const featureConfig = getLanguageFeatureConfig();
    // IDE-BUD-001: one deadline context per request -- absolute deadline + linked token
    // shared across all branches: each layer's raceWithBudget uses remainingMs() instead of starting its own full budget window;
    // parent cancellation or budget expiry cancels the linked token; async layers and the cancel gate observe it in the same instant.
    const deadline = createHoverRequestDeadline(token, featureConfig.hoverAsyncBudgetMs);
    const respond = (work: Promise<vscode.Hover | null>): Promise<vscode.Hover | null> =>
      raceWithBudget('hover:cancel', work, 0, deadline.token)
        .finally(() => deadline.dispose());
    const range = document.getWordRangeAtPosition(position, /\w+/);
    if (!range) {
      deadline.dispose();
      return null;
    }

    const word = document.getText(range);

    // Entity def method declaration annotation (user directive: in the Python implementation you cannot tell which functions are
    // def-declared methods): when the cursor lands on a method name of a python def declaration line, first ask whether the def index hits;
    // after a hit, pass the same parameter gate as RPC CodeLens/project-wide fallback (when def declares <Arg>,
    // the count/annotation types must match); on mismatch no annotation. On a miss or when manager is not injected, falls
    // back to the plain hover chain, existing sync behavior unchanged (no injection means no async face).
    const manager = this.entityMappingManager;
    // KODE-ENTITYFLOW-001: entity receiver/variable hover, ahead of the
    // self.* receiver-call branch (which would otherwise swallow
    // `avatar.reqAttack` and miss). Precheck is synchronous; unresolved
    // names continue through the original chain untouched.
    if (document.languageId === 'python' && this.hasEntityFlowCandidate(document, position)) {
      return respond(this.buildEntityFlowHover(document, position).then(entityHover =>
        entityHover ?? this.provideKnownHover(document, position, featureConfig, range, word)
      ));
    }
    // MODULE-DICT-TYPEDDICT-001: module-level dict TypedDict face (sync,
    // per-version cached) — runs before the async faces so a derived record
    // answers immediately; a miss falls through to the original chain.
    if (document.languageId === 'python') {
      const dictHover = this.buildModuleDictHover(document, position, word);
      if (dictHover) {
        return dictHover;
      }
    }
    if (manager && document.languageId === 'python') {
      // Batch159: in-flight dedup of concurrent hovers at the same position (sharing one Promise); only a hit on any async face
      // enters the memo; a miss falls back to the sync chain below (local variable return type inference etc.), consistent with
      // the pre-Batch159 end-to-end semantics.
      const memoKey = hoverMemoKey(document, position);
      const methodName = getPythonMethodDeclarationAtPosition(
        document.lineAt(position.line).text,
        position.character
      );
      // CREATE-06: the `__init__` declaration line hosts a createNamespace timeline panel (def properties
      // default load -> params key by key -> only then `__init__`; engine source line numbers as evidence).
      // User directive "every new feature needs a config switch": kbengine.hover.createNamespaceTimeline
      // is the master switch; off means falling back to the plain hover chain. It must run before the def method annotation branch (`__init__`
      // is not a def-declared method, so the annotation chain would always miss and fall back, wasting an async budget).
      if (
        methodName === '__init__' &&
        featureConfig.hoverCreateNamespaceTimeline &&
        !deadline.token.isCancellationRequested
      ) {
        return respond(this.memoizedHover(memoKey, document.version, sharedToken =>
          raceWithBudget(
            'hover:create-namespace-timeline',
            this.resolveCreateNamespaceTimeline(manager, document, sharedToken, timer)
              .then(markdown => {
                if (markdown) {
                  return new vscode.Hover(new vscode.MarkdownString(markdown));
                }
                const stop = timer?.start('annotation-query');
                try {
                  return this.provideKnownHover(document, position, featureConfig, range, word);
                } finally { stop?.(); }
              }),
            deadline.remainingMs(),
            sharedToken,
            // R2-F18: propagate cancellation on budget expiry (see the def-method branch)
            () => deadline.cancel()
          )
        , deadline.token));
      }
      if (methodName) {
        // Async chain master budget gate (user directive 2026-10-22): when the underlying index is slow (first scan takes seconds+), never
        // spin into loading forever; on budget overrun return an empty hover and log to LogHub (layer name + elapsed).
        // IDE-BUD-001: budget = the remaining share of the shared deadline, no longer a fresh full window per layer.
        return respond(this.memoizedHover(memoKey, document.version, sharedToken =>
          raceWithBudget(
            'hover:def-method',
            this.resolveDefMethodAnnotation(manager, document, position.line, methodName, sharedToken, timer, featureConfig.hoverApiDocs)
              .then(async annotation => {
                if (annotation) { return annotation; }
                // Wire↔memory signature note for implementedBy conversion methods
                // (asDict/createFromDict): same index as the generated .pyi so
                // Kode hover and Pylance agree. Only when the def-method layer missed.
                const wireRoot = getWorkspaceRootForDocument(document);
                const wireNote = wireRoot
                  ? wireMethodSignatureHoverNote(wireRoot, document.fileName, methodName)
                  : null;
                if (wireNote) {
                  return new vscode.Hover(new vscode.MarkdownString(wireNote));
                }
                const stop = timer?.start('annotation-query');
                try {
                  return this.provideKnownHover(document, position, featureConfig, range, word);
                } finally { stop?.(); }
              }),
            deadline.remainingMs(),
            sharedToken,
            // R2-F18: propagate cancellation on budget expiry -- cancel this request's linked token; if it is the last remaining one
            // of the waiter union, the shared computation is cancelled with it (no new reads/queueing); while
            // others still wait it is not cancelled (the shared computation continues).
            () => deadline.cancel()
          )
        , deadline.token));
      }
      // Receiver awareness (user directive 2026-10-21): when the cursor lands on a method name of self.cell./self.base./self.client.
      // resolve through the section gate first (only def candidates of the matching section pass; a section mismatch gives no annotation,
      // falling back to the plain hover chain); section filtering runs before the parameter gate (after a hit, the same signature reconciliation is reused).
      // With kbengine.entity.receiverSections=false, revert to the old section-unaware resolution
      // (straight to provideKnownHover); the parameter/type gates are unaffected by this switch.
      const receiverCall = featureConfig.entityReceiverSections
        ? getPythonReceiverCallAtPosition(
            document.lineAt(position.line).text,
            position.character
          )
        : null;
      if (receiverCall) {
        return respond(this.memoizedHover(memoKey, document.version, sharedToken =>
          raceWithBudget(
            'hover:receiver-call',
            this.resolveReceiverCallAnnotation(manager, document, position.line, receiverCall, sharedToken, timer)
              .then(annotation => {
                if (annotation) { return annotation; }
                const stop = timer?.start('annotation-query');
                try {
                  return this.provideKnownHover(document, position, featureConfig, range, word);
                } finally { stop?.(); }
              }),
            deadline.remainingMs(),
            sharedToken,
            // R2-F18: propagate cancellation on budget expiry (see the def-method branch)
            () => deadline.cancel()
          )
        , deadline.token));
      }
      // Built-in properties (user directive 2026-10-21 builtin-property ticket (2)): a single-segment self.<property> access
      // (fullPath has no second segment, no overlap with self.cell.X receiver calls) hitting the facet table
      // -> builtin property annotation; a miss or a non-entity script falls back to the plain hover chain.
      // With kbengine.entity.builtinProperties=false the whole face yields and never enters the async face.
      const selfAccess = getPythonSelfAccessAtPosition(
        document.lineAt(position.line).text,
        position.character
      );
      if (
        featureConfig.entityBuiltinProperties &&
        selfAccess &&
        !selfAccess.fullPath.includes('.')
      ) {
        return respond(this.memoizedHover(memoKey, document.version, sharedToken =>
          raceWithBudget(
            'hover:builtin-property',
            this.resolveBuiltinPropertyAnnotation(manager, document, selfAccess.currentSymbol, sharedToken, timer, featureConfig.hoverApiDocs)
              .then(annotation => {
                if (annotation) { return annotation; }
                // TYP-ARRAY: builtin property miss -> try the def property container annotation at the same position
                // (declared type of self.<def property>, alias snapped to builtin; same chain as inlay/stubs);
                // only when that still misses does it fall to the plain hover chain. Reuses the entityBuiltinProperties master gate
                // (this branch is already inside that gate).
                return this.resolveSelfPropertyAnnotationHover(
                  manager, document, position, word, selfAccess, sharedToken, timer
                ).then(selfHover => selfHover ?? this.provideKnownHover(document, position, featureConfig, range, word));
              }),
            deadline.remainingMs(),
            sharedToken,
            // R2-F18: propagate cancellation on budget expiry (see the def-method branch)
            () => deadline.cancel()
          )
        , deadline.token));
      }
      // All three async faces missed: fall back to the sync chain below (pre-Batch159 semantics, no memo entry)
      // IDE-BUD-001: the sync segment is non-preemptible -- only a cooperative deadline check at the segment boundary (parent cancelled or
      // budget exhausted means not entering the sync chain); do not claim the sync path is thereby preemptible.
      if (deadline.token.isCancellationRequested || deadline.isExpired()) {
        deadline.dispose();
        return null;
      }
    }

    // Local variable return type inference (user directive 2026-10-21: "data = activity_data.get_data()
    // -> data: JSONDATA"): when the cursor lands on the variable name, infer from the callee's return annotation on the right side.
    // Only surface it with its source when resolved; when unresolved show no type at all (no Any, no empty type,
    // fall back to the plain hover chain).
    // Batch D (precision main lane, riding with the 2026-11-08 user directive "switch directly to rust"): Rust-first
    // receiver typing (the localReturnType face: same-file def calls/self methods/class-qualified/chained/
    // alias chains, hasLocalReturnCandidate as a same-scope existence precheck) -- the TS cascade fallback (global method-name guessing,
    // cross-class misbinding) was removed; the TS chain keeps only the import binding path. The Rust leg carries its own end-to-end interaction budget
    // (LOCAL_RETURN_RUST_BUDGET_MS, covering start/queue/response; KBUG-TIME),
    // not consuming TS budget; provider cancellation ends it early. miss/failure/timeout/kill switch
    // (kbengine.core.backend=ts) falls back to the existing TS chain, returning a promise (awaited inside the face, semantics unchanged).
    if (document.languageId === 'python' && vscode.workspace.getConfiguration('kbengine').get<boolean>('hover.returnTypeInference', true)) {
      // PR2 snapshot hookup: local variable inference reuses snapshot line data (no re-split on the same version)
      // IDE-MET-003: the whole inference segment belongs to the annotation-query face (the Rust leg is measured in the same segment)
      // KBUG-GATE precheck (existence-based, shape-agnostic): no same-name write site in scope = both the Rust and TS
      // chains must be empty; skip this segment at zero cost while downstream existing faces (TYP-ARRAY/data dictionary/own properties) keep
      // their original sync route (no async entry, no re-entry); pseudo-assignments (strings/comments, masked) and illegal queries fast-skip.
      // Do not clone Rust's RHS shape decision on the TS side with a "single call" regex -- before the fix, alias chains
      // (x = alias) and chained calls (x = build().load()) were swallowed at the production entry and Rust
      // never received the query at all; shape inferability and answer honesty are ruled by the Rust face.
      const docLines = getDocumentLines(document);
      if (!localReturnAttempted && hasLocalReturnCandidate(docLines, position.line, word)) {
        const stopQuery = timer?.start('annotation-query');
        const resolveRaw = async (): Promise<ReturnType<typeof resolveLocalVariableReturnTypeFromSnapshot>> => {
          try {
            const fromRust = await inferLocalReturnTypeFromRust(
              docLines,
              position.line,
              word,
              flowVersionKeyForDocument(document),
              // KBUG-TIME-04: provider cancellation (cursor moved away/document update/token cancelled)
              // ends the Rust wait immediately; a late response never publishes a stale hover
              () => token?.isCancellationRequested ?? false,
              // KBUG-ORDER-04: same-line cursor column pass-through (0-based UTF-16, same convention as VSCode;
              // same-line reads/writes are decided by column; with the column missing the Rust side conservatively falls back to the first non-blank column)
              position.character
            );
            if (fromRust) {
              return fromRust;
            }
          } finally {
            stopQuery?.();
          }
          // miss/failure/kill switch -> existing TS chain (import binding path; cascade guessing removed)
          const stopInfer = timer?.start('annotation-query');
          let tsResult: ReturnType<typeof resolveLocalVariableReturnTypeFromSnapshot>;
          try {
            tsResult = resolveLocalVariableReturnTypeFromSnapshot(
              docLines,
              position.line,
              word,
              getWorkspaceRootForDocument(document),
              {
                fileKey: document.uri.toString(),
                version: document.version,
                source: () => document.getText()
              }
            );
          } finally { stopInfer?.(); }
          if (tsResult) {
            return tsResult;
          }
          // DEF-RETURN-BODY (task #75): the annotation index only carries `->` signatures;
          // when the callee has no annotation, infer the return type from its body return
          // expressions (TYP-DICTGET / TYP-DICTVIEW / list-comp / tuple / arithmetic / multi-return).
          const bodyManager = this.entityMappingManager;
          const bodyRoot = getWorkspaceRootForDocument(document);
          if (!bodyManager || !bodyRoot) {
            return null;
          }
          const candidates = matchingAssignments(docLines, position.line, word);
          for (const candidate of candidates) {
            const bodyResolversFor = (sourceFile: string): FunctionBodyInferenceResolvers => ({
              locator: (fullPath, rootSymbol) =>
                typeof bodyManager.resolvePropertyDefinitionInfo !== 'function'
                  ? Promise.resolve(null)
                  : bodyManager.resolvePropertyDefinitionInfo(sourceFile, fullPath, rootSymbol),
              annotate: raw => resolveEntityAnnotationTypeWithReason(bodyRoot, raw),
              resolveDictValue: (containerAnnotation, keyLiteral) => {
                if (keyLiteral != null) {
                  const fieldType = resolveEntityFixedDictMember(bodyRoot, containerAnnotation, keyLiteral, false);
                  if (fieldType !== null) { return fieldType; }
                }
                const withNone = resolveEntityFixedDictMember(bodyRoot, containerAnnotation, 'get', true);
                return withNone !== null && withNone.endsWith(' | None')
                  ? withNone.slice(0, -' | None'.length)
                  : null;
              }
            });
            const bodyResolvers = bodyResolversFor(document.fileName);
            const callerProcess = queryKey.process;
            const moduleProvider = async (_importer: TypeQueryKey, importName: string): Promise<ImportedPythonModule | null> => {
              const relative = importName.replace(/\\/g, '/').replace(/^\.+/, '').split('/').filter(Boolean);
              if (relative.length === 0) { return null; }
              const moduleFile = relative.join(path.sep);
              const moduleRoots = [path.join(scriptsRoot, 'data'), scriptsRoot, path.join(scriptsRoot, 'common')];
              let importedFile: string | undefined;
              for (const importRoot of moduleRoots) {
                for (const candidateFile of [
                  path.join(importRoot, `${moduleFile}.py`),
                  path.join(importRoot, moduleFile, '__init__.py')
                ]) {
                  if (nodeFs.existsSync(candidateFile)) { importedFile = candidateFile; break; }
                }
                if (importedFile) { break; }
              }
              if (!importedFile) { return null; }
              const role = pythonProcessFromPath(importedFile);
              if (role && role !== callerProcess) { return null; }
              const openDocument = vscode.workspace.textDocuments.find(item =>
                path.resolve(item.uri.fsPath).toLowerCase() === path.resolve(importedFile!).toLowerCase()
              );
              const source = openDocument?.getText() ?? nodeFs.readFileSync(importedFile, 'utf8');
              const versionKey = `${queryKey.workspaceRoot}\u0000${callerProcess}\u0000${importedFile}`;
              const digest = createHash('sha1').update(source).digest('hex');
              const prior = importedTypeSourceVersions.get(versionKey);
              const editorVersion = openDocument && Number.isInteger(openDocument.version) ? openDocument.version : 0;
              const version = prior && prior.digest === digest
                ? Math.max(prior.version, editorVersion)
                : Math.max((prior?.version ?? 0) + 1, editorVersion);
              importedTypeSourceVersions.set(versionKey, { digest, version });
              const moduleName = relative.join('.');
              return {
                key: { ...queryKey, moduleName, qualifiedSymbol: '' },
                version: openDocument ? Math.max(version, openDocument.version) : version,
                lines: source.split(/\r?\n/),
                uri: openDocument?.uri.toString() ?? vscode.Uri.file(importedFile).toString(),
                resolvers: bodyResolversFor(importedFile)
              };
            };
            const importedCall = createImportedCallTypeResolver(
              pyreflyTypeQueries, queryKey, docLines, bodyResolvers, moduleProvider
            );
            const qualifiedMethod = uniqueQualifiedFunctionName(docLines, candidate.methodName);
            if (!qualifiedMethod) { continue; }
            const bodyInferred = await inferDefReturnFromBody(
              docLines, candidate.methodName,
              bodyResolvers.locator, bodyResolvers.annotate,
              bodyResolvers.resolveDictValue,
              undefined,
              qualifiedMethod,
              importedCall
            );
            if (bodyInferred && bodyInferred.annotation !== 'Any') {
              return {
                target: word,
                annotation: bodyInferred.annotation,
                methodName: candidate.methodName,
                sourceUri: document.uri.toString(),
                sourceLine: bodyInferred.returnLines[0]
              };
            }
          }
          return null;
        };
        const workspaceRoot = getWorkspaceRootForDocument(document) ?? path.dirname(document.fileName);
        const configuredAssetsRoot = (vscode.workspace.getConfiguration('kbengine').get<string>('assetsRoot', '') ?? '').trim();
        let scriptsRoot = path.dirname(document.fileName);
        while (path.basename(scriptsRoot).toLowerCase() !== 'scripts') {
          const parent = path.dirname(scriptsRoot);
          if (parent === scriptsRoot) { scriptsRoot = workspaceRoot; break; }
          scriptsRoot = parent;
        }
        const relativeModule = path.relative(scriptsRoot, document.fileName).replace(/\\/g, '/').replace(/\.py$/i, '');
        const moduleName = relativeModule.split('/').filter(Boolean).join('.') || path.basename(document.fileName, '.py');
        const assetsRoot = configuredAssetsRoot
          ? path.resolve(workspaceRoot, configuredAssetsRoot)
          : scriptsRoot;
        const queryKey: TypeQueryKey = {
          workspaceRoot,
          assetsRoot,
          process: pythonProcessFromPath(document.fileName) ?? 'base',
          moduleName,
          qualifiedSymbol: `hover-return:${word}:${position.line}:${position.character}:v${Number.isInteger(document.version) ? document.version : 0}:${createHash('sha1').update(document.getText()).digest('hex')}`
        };
        const queryVersion = Number.isInteger(document.version) ? Math.max(0, document.version) : 0;
        const resolveInferred = async (): Promise<ReturnType<typeof resolveLocalVariableReturnTypeFromSnapshot>> => {
          const fact = await pyreflyTypeQueries.query(queryKey, queryVersion, async (): Promise<TypeFact | null> => {
            const inferred = await resolveRaw();
            if (!inferred) { return null; }
            return {
              type: typeExpressionFromAnnotation(inferred.annotation),
              evidence: [{
                source: 'inference',
                uri: inferred.sourceUri ?? document.uri.toString(),
                line: inferred.sourceLine ?? position.line,
                version: queryVersion,
                detail: inferred.methodName
              }]
            };
          });
          if (!fact) { return null; }
          const annotation = annotationFromTypeExpression(fact.type);
          if (!annotation) { return null; }
          return {
            target: word,
            annotation,
            methodName: fact.evidence.find(item => item.detail)?.detail ?? '',
            sourceUri: fact.evidence[0]?.uri,
            sourceLine: fact.evidence[0]?.line
          };
        };
        return resolveInferred().then(inferred => {
          deadline.dispose();
          if (!inferred) {
            // Neither chain can infer (receiver unknown) -> an honest untyped segment; re-enter the downstream existing chain
            // (same re-entry convention as the corpus branch; localReturnAttempted guards re-entry)
            return this.provideHoverTimed(document, position, token, timer, rustHoverAttempted, true);
          }
          const markdown = new vscode.MarkdownString();
          const sourceName = inferred.sourceUri
            ? `${path.basename(inferred.sourceUri)}:${(inferred.sourceLine ?? 0) + 1}`
            : undefined;
          markdown.appendMarkdown(formatInferredReturnHover(
            inferred.target, inferred.annotation, inferred.methodName, sourceName
          ));
          return new vscode.Hover(markdown);
        });
      }
    }

    // TYP-ARRAY: type inference for def property access and array element types (hover face; 2026-10-30
    // user feedback: self.<def property> was still Any). self.<def property> -> declared type (alias snapped to
    // builtin); for x in self.<attr> / x = self.<attr>[i] -> the <of> element type; assigned local
    // variables continue the inference; empty <of>/cycle/missing -> Any + reason (honest, no fabrication). A shape mismatch
    // (not a def property/element position) returns null fast, falling back to the plain hover chain below (show only what can be inferred).
    // GLOBDATA-002 data dictionary key hover is owned by that face below: if this face does not exclude dict access positions,
    // a failed resolution falls back to provideKnownHover and short-circuits the data dictionary face below (losing same-key write-site
    // types). It declines to take over only when the data dictionary index is assembled and a dict access position is hit (same gate as below).
    // KR-AUD-65 (UI-16) unified convention: data dictionary landing-spot detection shares its source with definition/references
    // -- line-level quick filter (cheap; most landing spots miss here) -> getDataDictAccessInCodeContext
    // full-text lexical context recheck (expensive; the mask is built only on a real hit). Deciding on the line-level convention alone would treat
    // pseudo-accesses inside cross-line triple quotes/outer strings as real: hover takes over at the same spot while F12 does not jump.
    // One resolution, shared by the own-property face gate and the data dictionary face below.
    const dictDocumentText = document.getText();
    const dictLineText = document.lineAt(position.line).text;
    const dictAliases = getKbeAliases(dictDocumentText);
    const dictAccess =
      this.dataDictIndex &&
      isPythonDataDictIndexEnabled() &&
      getKbeDataDictAccessAtPosition(dictLineText, position.character, dictAliases)
        ? getDataDictAccessInCodeContext(
          dictDocumentText,
          position.line,
          position.character,
          dictAliases
        )
        : null;
    const isDataDictPosition = dictAccess !== null;
    // RUST-229 disabled annotation: with the key index switch off, the dictAccess decision above is always null (shared
    // convention untouched); this spot recomputes the landing spot locally -- a cursor hitting a key position no longer silently falls to the plain chain,
    // and gets a mechanism note (results partially unavailable + re-enable entry); non-key positions get zero noise. The disabled state need not
    // wait for index readiness and does not trigger lazy building.
    if (
      document.languageId === 'python' &&
      this.dataDictIndex &&
      !isPythonDataDictIndexEnabled()
    ) {
      const disabledAccess = getKbeDataDictAccessAtPosition(dictLineText, position.character, dictAliases)
        ? getDataDictAccessInCodeContext(
          dictDocumentText,
          position.line,
          position.character,
          dictAliases
        )
        : null;
      if (disabledAccess && !isKeyInsideLineComment(dictLineText, disabledAccess.keyStart)) {
        const keyLabel = disabledAccess.callFn ? `${disabledAccess.callFn}(...)` : disabledAccess.keySignature;
        const markdown = new vscode.MarkdownString();
        markdown.appendMarkdown(`**KBEngine.${disabledAccess.dict}\`${keyLabel}\`**\n\n`);
        markdown.appendMarkdown(
          '数据字典键索引已禁用（kbengine.python.enableDataDictIndex=false）：本键的类型/写点位置结果不可用，相关视图可能部分不可用。在设置中启用该索引后恢复。'
        );
        deadline.dispose();
        return new vscode.Hover(markdown);
      }
    }
    // KSEM-STRUCT-02: FIXED_DICT sub-field subscript chain key type hover -- when the landing spot is on the key string of a subscript chain,
    // show the key's types.xml field annotation and declaration position (nested layers resolved segment by segment; what the engine actually
    // supports for reading = string subscript + dict methods; property pass-through is not an engine face, and this face follows the same convention).
    // Unresolvable (not an FD root/broken chain/undeclared key/annotation Any) -> fall back to the own-property/data dictionary/
    // plain chain below (show only what can be inferred); the master gate reuses entity script property hover (same as TYP-ARRAY).
    const fdKeyHoverContext =
      document.languageId === 'python' && featureConfig.entityBuiltinProperties && !isDataDictPosition
        ? fixedDictSubscriptContextAt(dictLineText, position.character)
        : null;
    if (manager && fdKeyHoverContext?.cursor === 'key') {
      return respond(this.memoizedHover(hoverMemoKey(document, position), document.version, sharedToken =>
        raceWithBudget(
          'hover:fixeddict-key',
          this.resolveFixedDictKeyHover(manager, document, position, fdKeyHoverContext, sharedToken, timer)
            // KODE-DICTTYPE-001 restore: a non-FD container key (module/self/
            // local dict literal) must reach the ordinary dict key-value face
            // before the plain chain -- it used to be shadowed here because
            // this branch returns unconditionally when a manager is wired.
            .then(hover => hover
              ?? this.buildDictValueTypeHover(document, position)
              ?? this.provideKnownHover(document, position, featureConfig, range, word)),
          deadline.remainingMs(),
          sharedToken,
          // R2-F18: propagate cancellation on budget expiry (see the def-method branch)
          () => deadline.cancel()
        )
      , deadline.token));
    }
    if (
      manager &&
      document.languageId === 'python' &&
      // Own-property type hover reuses the entity script property hover master gate (see getLanguageFeatureConfig)
      featureConfig.entityBuiltinProperties &&
      !isDataDictPosition
    ) {
      const selfAccess = getPythonSelfAccessAtPosition(
        document.lineAt(position.line).text,
        position.character
      );
      // This face sits outside the manager block and memoKey is out of scope: compute fresh per (position, version) under the same convention
      const selfPropertyMemoKey = hoverMemoKey(document, position);
      return respond(this.memoizedHover(selfPropertyMemoKey, document.version, sharedToken =>
        raceWithBudget(
          'hover:self-property-type',
          this.resolveSelfPropertyAnnotationHover(
            manager, document, position, word, selfAccess, sharedToken, timer
          ).then(hover => hover
            // KODE-DICTTYPE-001 restore: this branch fires for every py hover
            // when a manager is wired, so an inference miss here used to
            // shadow the ordinary dict key-value face below entirely.
            ?? this.buildDictValueTypeHover(document, position)
            ?? this.provideKnownHover(document, position, featureConfig, range, word)),
          deadline.remainingMs(),
          sharedToken,
          // R2-F18: propagate cancellation on budget expiry (see the def-method branch)
          () => deadline.cancel()
        )
      , deadline.token));
    }

    // GLOBDATA-002: data dictionary key type hover -- when the landing spot is on a key expression: a write site shows the RHS
    // type; a read site shows the value type (union) of same-key write sites + the first write-site position; when nothing can be inferred and there is no write site,
    // hand back to the plain hover chain (show only what can be inferred). The first index query triggers lazy building (same source as
    // definition), later queries are zero cost.
    if (document.languageId === 'python' && this.dataDictIndex && isPythonDataDictIndexEnabled()) {
      const dataDictIndex = this.dataDictIndex;
      // dictAccess was already computed above under the definition-sourced convention (no line-level re-decision here);
      // in-line comments are still excluded by isKeyInsideLineComment (double guard with the lexical mask)
      if (dictAccess && !isKeyInsideLineComment(dictLineText, dictAccess.keyStart)) {
        // AUD-073: recheck the enabled generation before publishing -- if the switch changed while waiting, do not publish the stale result
        const enabledGeneration = getPythonDataDictIndexGeneration();
        // AUD-075 (R4-F10): source document identity/version recheck (same convention as definition/references)
        const sourceUri = document.uri.toString();
        const sourceVersion = document.version;
        return respond(
          // AUD-072+RUST-004-W1: cancellation releases null; on budget exhaustion (pending) continue with partial
          // real index content (the existing convention of handing unresolvable cases back to the plain hover chain is unchanged); never wait unboundedly
          // for the full first scan; background warm-up proceeds as usual
          awaitDataDictIndexReady(dataDictIndex, token).then(readiness => {
            if (
              readiness === 'cancelled' ||
              getPythonDataDictIndexGeneration() !== enabledGeneration
            ) {
              return null;
            }
            if (
              document.uri.toString() !== sourceUri ||
              document.version !== sourceVersion ||
              document.isClosed
            ) {
              return null;
            }
            const hover = this.buildDataDictHover(dictAccess, dataDictIndex, resolveScopeRoot(document.uri.fsPath), document);
            if (hover) {
              return hover;
            }
            // Cannot infer (no same-key write site/unknown type) -> hand back to the plain hover chain (same deadline)
            return this.provideKnownHover(document, position, featureConfig, range, word);
          })
        );
      }
    }

    // KODE-DICTTYPE-001: ordinary dict container read hover (module CONFIG /
    // self.config / function-local dicts). Purely synchronous on the cached
    // per-document analysis; a miss falls through to the ordinary chain
    // (honest null: dynamic key / unknown key / untypeable value).
    if (document.languageId === 'python' && this.dictValueTypes && !isDataDictPosition) {
      const containerHover = this.buildDictValueTypeHover(document, position);
      if (containerHover) {
        deadline.dispose();
        return containerHover;
      }
    }

    // KODE-CALLARG-001: def parameter hover from call-site argument types
    // (the inverse of return-annotation inference). Only fires on an
    // un-annotated parameter name with inferable argument facts; everything
    // else falls through to the ordinary chain (honest null).
    if (document.languageId === 'python') {
      const paramHover = this.buildCallArgParamHover(document, position);
      if (paramHover) {
        deadline.dispose();
        return paramHover;
      }
    }

    const stopKnown = timer?.start('annotation-query');
    let known: vscode.Hover | null;
    try {
      known = this.provideKnownHover(document, position, featureConfig, range, word);
    } finally { stopKnown?.(); }
    deadline.dispose();
    return known;
  }

  /**
   * GLOBDATA-002 data dictionary key type hover (same style as local variable inference): a write site shows the
   * inferred RHS type; a read site shows the value type (union) of same-key write sites plus the first write site
   * position. Write-site type unresolvable -> null (handed back to the plain chain); read site with no same-key
   * write site -> null; read site with write sites whose type cannot be inferred -> only the write-site position.
   *
   * KSEM-DATA-04 additions: (1) process domain -- when the query file leaves the domain (a base process reading
   * cellAppData etc.) the module attribute does not exist at runtime, so give a mechanism note rather than a type;
   * in-domain write sites behave as usual; cross-process-domain write sites stay out of the type face and are counted
   * honestly. (2) Availability -- finding a write site does not mean it existed at read time: read sites always
   * carry a runtime-ordering caveat; delete sites are counted with a hint the read may land after the delete.
   * (3) get default -- the effective type of a `.get(K, D)` read site = write-site type union ∪ the default type.
   */
  private buildDataDictHover(
    access: NonNullable<ReturnType<typeof getKbeDataDictAccessAtPosition>>,
    index: GlobalDataDictIndex,
    scopeRoot: string,
    document: vscode.TextDocument
  ): vscode.Hover | null {
    const keyLabel = access.callFn ? `${access.callFn}(...)` : access.keySignature;
    // KSEM-DATA-04 process domain: query file out of domain = the attribute does not exist at runtime (AttributeError),
    // a mechanism note takes priority over the type union (see dataDictProcessDomain for the engine's real domain)
    const domain = dataDictProcessDomain(access.dict);
    const docRole = pythonProcessFromPath(document.fileName);
    if (domain && docRole && !domain.has(docRole)) {
      const markdown = new vscode.MarkdownString();
      markdown.appendMarkdown(`**KBEngine.${access.dict}\`${keyLabel}\`**\n\n`);
      markdown.appendMarkdown(
        `本字典仅 ${[...domain].join('/')} 进程注册;本文件属 ${docRole} 进程——运行期无此属性,读取会抛 AttributeError`
      );
      return new vscode.Hover(markdown);
    }
    // Same as AUD-068 (same convention as definition/references): the query carries root identity --
    // the index commits under the workspace root identity key; a query without a root lands on the '' empty root key and always comes up empty
    const allSites = queryDataDictSitesForAccess(index, access, scopeRoot);
    // KSEM-DATA-04 delete-site no-value face: a del position never produces a "read site" annotation (misleading); the delete count
    // is carried by same-key read-site hover (del x.get(k) is illegal syntax and not judged; delete is always in subscript form)
    if (access.kind === 'delete') {
      return null;
    }
    // Cross-process-domain write sites (a base file writing cellAppData) stay out of the type face (the key does not exist in that process at runtime)
    const writeSites = allSites.filter(
      site => site.kind === 'write' && dataDictSiteInDomain(site.file, access.dict)
    );
    const excludedByDomain = allSites.filter(
      site => site.kind === 'write' && !dataDictSiteInDomain(site.file, access.dict)
    ).length;
    const deleteCount = allSites.filter(site => site.kind === 'delete').length;
    const types: string[] = [];
    // KSEM-DATA-03 source note: union members record their origin write site per type (type -> file:line label),
    // write sites whose type cannot be inferred stay out of the union and are counted honestly instead
    const byType = new Map<string, string[]>();
    let inferredSiteCount = 0;
    for (const write of writeSites) {
      const type = inferDataDictValueType(write.valueText);
      if (!type) {
        continue;
      }
      inferredSiteCount += 1;
      if (!types.includes(type)) {
        types.push(type);
      }
      const label = `${path.basename(write.file)}:${write.line + 1}`;
      const labels = byType.get(type) ?? [];
      if (!labels.includes(label)) {
        labels.push(label);
      }
      byType.set(type, labels);
    }
    // KSEM-DATA-04 get default: the read-site effective type absorbs the default type (it is returned when missing)
    const defaultType =
      access.kind === 'read' && access.defaultText
        ? inferDataDictValueType(access.defaultText)
        : null;
    if (defaultType && !types.includes(defaultType)) {
      types.push(defaultType);
    }
    if (access.kind === 'write' && types.length === 0) {
      return null;
    }
    if (access.kind === 'read' && writeSites.length === 0 && !defaultType) {
      return null;
    }
    const markdown = new vscode.MarkdownString();
    const headline =
      `**KBEngine.${access.dict}\`${keyLabel}\`${types.length > 0 ? `: ${types.join(' | ')}` : ''}**`;
    if (access.kind === 'write') {
      markdown.appendMarkdown(`${headline}\n\n推导自本写点右侧表达式`);
    } else {
      markdown.appendMarkdown(`${headline}\n\n读点 · 同键写点 ${writeSites.length} 处`);
      if (writeSites.length > 0) {
        const first = writeSites[0];
        markdown.appendMarkdown(`\n\n首个写点 ${path.basename(first.file)}:${first.line + 1}`);
      }
      // KSEM-DATA-04 availability: finding a write site does not mean it existed at read time (runtime ordering is statically unknowable)
      markdown.appendMarkdown(`\n\n写点运行时可能晚于本读点执行——键可能尚未存在`);
      if (deleteCount > 0) {
        markdown.appendMarkdown(`\n\n同键删除点 ${deleteCount} 处(读取可能落在删除之后)`);
      }
      if (excludedByDomain > 0) {
        markdown.appendMarkdown(`\n\n另有 ${excludedByDomain} 处跨进程域写点不入类型(该进程不注册本字典)`);
      }
      // Multi-member unions (>=2 types) list origins per type -- normal polymorphism (int|str) is presented side by side honestly,
      // with no adjudication and no error (shared data keys have no declared contract face; type divergence is not an error)
      if (types.length >= 2) {
        for (const [type, labels] of byType) {
          markdown.appendMarkdown(`\n\n- ${type} ← ${labels.join(', ')}`);
        }
        if (defaultType) {
          markdown.appendMarkdown(`\n\n- ${defaultType} ← 本读点 .get 默认值`);
        }
        if (inferredSiteCount < writeSites.length) {
          markdown.appendMarkdown(`\n\n- 另有 ${writeSites.length - inferredSiteCount} 处写点类型不可推(不入联合)`);
        }
      } else if (defaultType && writeSites.length > 0) {
        // When a single write-site type + default make up the union, add a source line too (otherwise the default's origin is nowhere to see)
        markdown.appendMarkdown(`\n\n- ${defaultType} ← 本读点 .get 默认值`);
      }
    }
    return new vscode.Hover(markdown);
  }

  /**
   * KODE-DICTTYPE-001 ordinary dict read hover: same format family as the
   * data-dict face (type headline + write-site provenance). frozen containers
   * (single literal init, no later mutation in-file; after the store's
   * KODE-DICTTYPE-002 merge, no later mutation in any known importer file)
   * add the config read-only tag, scoped by query.frozenScope. Union members
   * list their own write sites (cross-file sites carry their own file:line);
   * untypeable writes and deletes are counted honestly, never guessed into
   * the union.
   */
  private buildDictValueTypeHover(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.Hover | null {
    const lineText = document.lineAt(position.line).text;
    const query = this.dictValueTypes?.queryAt(
      document,
      lineText,
      position.line,
      position.character
    );
    if (!query) {
      return null;
    }
    const typesLabel = query.types.join(' | ');
    const keyLabel = query.nestedKey ?? query.entry.key;
    const markdown = new vscode.MarkdownString();
    markdown.appendMarkdown(`**${query.container.name}\`${keyLabel}\`: ${typesLabel}**`);
    markdown.appendMarkdown(`\n\n读点 · 同键写点 ${query.entry.sites.length} 处`);
    const first = query.entry.sites[0];
    if (first) {
      markdown.appendMarkdown(`\n\n首个写点 ${path.basename(first.file)}:${first.line + 1}`);
    }
    if (query.entry.types.length >= 2) {
      const byType = new Map<string, string[]>();
      for (const site of query.entry.sites) {
        const label = `${path.basename(site.file)}:${site.line + 1}`;
        const labels = byType.get(site.type) ?? [];
        if (!labels.includes(label)) {
          labels.push(label);
        }
        byType.set(site.type, labels);
      }
      for (const [type, labels] of byType) {
        markdown.appendMarkdown(`\n\n- ${type} ← ${labels.join(', ')}`);
      }
    }
    if (query.frozen && query.types.length === 1) {
      // KODE-DICTTYPE-002: frozenScope='workspace' (store merged, import scan
      // converged) upgrades the claim to every importer file; otherwise the
      // claim honestly stays scoped to this file.
      markdown.appendMarkdown(
        query.frozenScope === 'workspace'
          ? '\n\n固定类型(config 只写,本文件及全部导入文件内无再写)'
          : '\n\n固定类型(config 只写,本文件内无再写)'
      );
    }
    if (query.entry.untypedWrites > 0) {
      markdown.appendMarkdown(
        `\n\n另有 ${query.entry.untypedWrites} 处写点类型不可推(不入联合)`
      );
    }
    if (query.entry.deletes > 0) {
      markdown.appendMarkdown(
        `\n\n同键删除点 ${query.entry.deletes} 处(读取可能落在删除之后)`
      );
    }
    return new vscode.Hover(markdown);
  }

  /**
   * KODE-CALLARG-001: parameter hover fed by call-site arguments. Shows the
   * inferred union, the per-type argument provenance (file:line), the honest
   * unknown-argument count, and — while the workspace import scan is cold —
   * a partial-real scope note (indexed call sites only, GLOBDATA contract).
   */
  private buildCallArgParamHover(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.Hover | null {
    const query = getCallArgTypeStore().queryParameterAt(document, position.line, position.character);
    if (!query) {
      return null;
    }
    const owner = query.className ? `${query.className}.${query.functionName}` : query.functionName;
    const markdown = new vscode.MarkdownString();
    markdown.appendMarkdown(
      `**\`${owner}\` 参数 \`${query.param.name}\`: ${query.types.join(' | ')}**`
    );
    markdown.appendMarkdown(`\n\n调用实参推导 · ${query.sites.length} 处可推实参`);
    const byType = new Map<string, string[]>();
    for (const site of query.sites) {
      const label = `${path.basename(site.file)}:${site.line + 1}`;
      const labels = byType.get(site.type) ?? [];
      if (!labels.includes(label)) {
        labels.push(label);
      }
      byType.set(site.type, labels);
    }
    for (const [type, labels] of byType) {
      markdown.appendMarkdown(`\n\n- ${type} ← ${labels.join(', ')}`);
    }
    if (query.unknownArgs > 0) {
      markdown.appendMarkdown(`\n\n另有 ${query.unknownArgs} 处实参类型不可推(不入联合)`);
    }
    if (!query.scanReady) {
      markdown.appendMarkdown('\n\n工作区扫描中,仅含已索引调用点');
    }
    return new vscode.Hover(markdown);
  }

  /** Synchronous precheck for the entity-flow arm (keeps the ordinary chain
   *  untouched when no receiver/bare name resolves to an entity class). */
  private hasEntityFlowCandidate(
    document: vscode.TextDocument,
    position: vscode.Position
  ): boolean {
    const lineText = document.lineAt(position.line).text;
    const memberPattern = /([A-Za-z_]\w*)\.([A-Za-z_]\w*)/g;
    let match: RegExpExecArray | null;
    while ((match = memberPattern.exec(lineText)) !== null) {
      const method = match[2];
      const methodStart = match.index + match[0].length - method.length;
      if (position.character >= methodStart && position.character <= methodStart + method.length) {
        return resolveEntityTypeOfName(document, match[1], position.line) !== null;
      }
    }
    const wordPattern = /[A-Za-z_]\w*/g;
    while ((match = wordPattern.exec(lineText)) !== null) {
      const name = match[0];
      if (position.character >= match.index && position.character <= match.index + name.length) {
        return resolveEntityTypeOfName(document, name, position.line) !== null;
      }
    }
    return false;
  }

  /**
   * KODE-ENTITYFLOW-001: entity receiver/variable hover. `x.method` resolves
   * x through creation bindings (or CALLARG-inferred entity params) and
   * renders the def method signature + section + declaration; a bare
   * entity-bound name shows its entity class. Everything unresolved is null.
   */
  /**
   * MODULE-DICT-TYPEDDICT-001 (user requirement, repeated): module-level dict
   * bindings derive a TypedDict from their literal AND their write sites
   * (`X['k'] = v` / `.update({...})` / `setdefault`) — for ANY python module,
   * not just config-dir sources. Two faces:
   *  - cursor on the binding name (any reference): the derived TypedDict;
   *  - cursor on a string key inside `X['key']`: that field's derived type.
   * Sync + per-version cached (parse only after edits); a miss returns null
   * and the original chain proceeds untouched.
   */
  private buildModuleDictHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    word: string
  ): vscode.Hover | null {
    const records = moduleDictRecordsFor(document);
    if (records.length === 0) {
      return null;
    }
    const lineText = document.lineAt(position.line).text;
    const byBinding = new Map(records.map(record => [record.sourceVar, record] as const));
    // Field-key face: `binding['<cursor word>']` — the key's derived field type.
    const keyMatch = new RegExp(`([A-Za-z_]\\w*)\\[\\s*['"]${word.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}['"]`).exec(lineText);
    if (keyMatch) {
      const record = byBinding.get(keyMatch[1]);
      const field = record?.fields.find(candidate => candidate.name === word);
      if (record && field) {
        const markdown = new vscode.MarkdownString();
        markdown.appendMarkdown(`**${keyMatch[1]}["${word}"]**: \`${field.type.replace(/^NotRequired\[(.*)\]$/, '$1')}\``);
        markdown.appendMarkdown(`\n\n${field.type.startsWith('NotRequired') ? '可选字段' : '字段'} · 来自 \`${record.name}\`(写入点推导)`);
        return new vscode.Hover(markdown);
      }
    }
    // Binding face: cursor on a reference to a module-level dict binding.
    const wordPattern = /[A-Za-z_]\w*/g;
    let match: RegExpExecArray | null;
    while ((match = wordPattern.exec(lineText)) !== null) {
      if (position.character < match.index || position.character > match.index + match[0].length) {
        continue;
      }
      const record: ConfigTypedDict | undefined = byBinding.get(match[0]);
      if (!record) {
        return null;
      }
      const markdown = new vscode.MarkdownString();
      markdown.appendMarkdown(`**${record.sourceVar}: ${moduleDictAnnotation(record)}**`);
      if (record.fields.length > 0) {
        markdown.appendCodeblock(
          record.fields
            .map(field => `${field.name}: ${field.type}`)
            .join('\n'),
          'python'
        );
      }
      markdown.appendMarkdown(`\n\n${record.kind === 'table' ? '索引表' : 'TypedDict'}(字面量/写入点推导) · ${path.basename(record.file)}:${record.line + 1}`);
      return new vscode.Hover(markdown);
    }
    return null;
  }

  private async buildEntityFlowHover(
    document: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.Hover | null> {
    const lineText = document.lineAt(position.line).text;
    const memberPattern = /([A-Za-z_]\w*)\.([A-Za-z_]\w*)/g;
    let match: RegExpExecArray | null;
    while ((match = memberPattern.exec(lineText)) !== null) {
      const receiver = match[1];
      const method = match[2];
      const methodStart = match.index + match[0].length - method.length;
      if (position.character < methodStart || position.character > methodStart + method.length) {
        continue;
      }
      if (!this.entityMappingManager) {
        return null;
      }
      const entityType = resolveEntityTypeOfName(document, receiver, position.line);
      if (!entityType) {
        return null;
      }
      const location = await this.entityMappingManager.resolveMethodDefinitionForClass(
        entityType,
        method,
        undefined,
        document.fileName
      );
      if (!location) {
        return null;
      }
      const root = getWorkspaceRootForDocument(document) ?? undefined;
      const signature = formatDefMethodSignature(root, method, location.declaredArgs ?? []);
      const markdown = new vscode.MarkdownString();
      markdown.appendMarkdown(`**${entityType}.${method}** · ${location.section}`);
      markdown.appendMarkdown(`\n\n\`\`\`python\n${signature}\n\`\`\``);
      const publication = root && !document.isDirty && !vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.fileName === location.defFile)
        ? publishedMethod(root, entityType, location.section, method) : undefined;
      if (publication) {
        markdown.appendMarkdown('\n\n返回类型 \x60' + publication.annotation + '\x60 · ' +
          publication.fact.evidence[0].source + ' v' + publication.version);
      } else if (location.declaredReturnType) {
        markdown.appendMarkdown(`\n\n返回类型 \`${location.declaredReturnType}\``);
      }
      markdown.appendMarkdown(`\n\n声明于 ${path.basename(location.defFile)}:${location.line + 1}`);
      return new vscode.Hover(markdown);
    }
    // bare entity-bound variable/parameter name
    const wordPattern = /[A-Za-z_]\w*/g;
    while ((match = wordPattern.exec(lineText)) !== null) {
      const name = match[0];
      if (position.character < match.index || position.character > match.index + name.length) {
        continue;
      }
      const entityType = resolveEntityTypeOfName(document, name, position.line);
      if (!entityType) {
        return null;
      }
      const markdown = new vscode.MarkdownString();
      markdown.appendMarkdown(`**${name}: ${entityType}**`);
      markdown.appendMarkdown('\n\n实体类型(创建绑定/实参推导)');
      return new vscode.Hover(markdown);
    }
    return null;
  }

  /**
   * CREATE-06: `__init__` declaration-line timeline. Resolves the owning
   * entity via the def index; entity scripts only (no index -> null, falls
   * back to the plain hover chain). Params keys come from creation-API dict
   * literals in the same file; nothing here claims runtime observation.
   */
  private async resolveCreateNamespaceTimeline(
    manager: EntityMappingManager,
    document: vscode.TextDocument,
    token?: vscode.CancellationToken,
    timer?: HoverPhaseTimer
  ): Promise<string | null> {
    const stop = timer?.start('annotation-query');
    try {
      const index = manager.getIndexForPythonFile(document.fileName);
      if (!index || !index.rootName) {
        return null;
      }
      const properties = (index.propertyDefinitions ?? []).map(property => ({
        name: property.identity.symbolName,
        typeName: property.typeName,
        defaultValue: property.defaultValue,
        domains: property.domains,
        defFile: property.defFile,
        defLine: property.line
      }));
      if (properties.some(property => !property.name)) {
        return null;
      }
      const paramsKeys = collectCreationParamsKeys(document.getText(), index.rootName);
      return createNamespaceTimelineMarkdown({
        entity: index.rootName,
        properties,
        paramsKeys
      });
    } finally {
      stop?.();
    }
  }

  /**
   * "This function is method X declared by the entity def" annotation (same source as the parameter gate): only
   * annotate when resolveMethodDefinition hits; when def declares <Arg>, this line's signature must pass
   * pythonSignatureMatchesDeclaredArgs, returning null on mismatch (caller falls back to plain hover).
   */
  private async resolveDefMethodAnnotation(
    manager: EntityMappingManager,
    document: vscode.TextDocument,
    line: number,
    methodName: string,
    token?: vscode.CancellationToken,
    timer?: HoverPhaseTimer,
    apiDocsEnabled = false
  ): Promise<vscode.Hover | null> {
    // IDE-MET-003 segments: def-mapping (def index mapping) -> schema (parameter gate + signature) ->
    // render (markdown assembly); the timer costs zero when absent.
    let location: Awaited<ReturnType<EntityMappingManager['resolveMethodDefinition']>>;
    const stopMapping = timer?.start('def-mapping');
    try {
      location = await manager.resolveMethodDefinition(document.fileName, methodName, undefined, token);
    } catch {
      return null;
    } finally { stopMapping?.(); }
    if (!location) {
      return null;
    }
    const declaredArgTypes =
      location.declaredArgs && location.declaredArgs.length > 0 ? location.declaredArgs : undefined;
    // Parameter gate and signature on one chain (user directive 2026-10-21): annotations are reconciled through the unified resolution chain, types.xml
    // custom types snap to builtins (e.g. TIMESTAMP->int), same source as the formatter output.
    const workspaceRoot = getWorkspaceRootForDocument(document);
    const resolveAnnotation = (raw: string): string =>
      resolveEntityAnnotationType(workspaceRoot ?? '', raw);
    const stopSchema = timer?.start('schema');
    let signatureMatched = true;
    let signature: string;
    try {
      if (
        declaredArgTypes &&
        !EntityMappingManager.pythonSignatureMatchesDeclaredArgs(
          declaredArgTypes,
          [...getDocumentLines(document)],
          line,
          resolveAnnotation
        )
      ) {
        signatureMatched = false;
      }
      signature = formatDefMethodSignature(workspaceRoot ?? undefined, methodName, location.declaredArgs);
    } finally { stopSchema?.(); }
    if (!signatureMatched) {
      return null;
    }
    const stopRender = timer?.start('render');
    let hover: vscode.Hover;
    try {
      const markdown = new vscode.MarkdownString();
      markdown.appendMarkdown(formatEntityDefMethodHover({
        methodName,
        section: location.section,
        signature,
        defFile: location.defFile,
        defLine: location.line,
        exposed: location.exposed
      }));
      // C-21 deliverable (2), fourth trigger point: when a def-declared method has a separate entry in the API doc library (entity methods/
      // callback semantics), append a docs segment (non-empty only on a hit; does not override the def annotation)
      if (apiDocsEnabled) {
        const locale = resolveHoverLanguage(readHoverLanguageSetting(), currentHoverLanguageEnv());
        markdown.appendMarkdown(formatApiDocSupplement(
          methodName,
          apiDocDomainsForFace(resolveEntityComponentFaceFromPath(document.fileName)),
          locale
        ));
      }
      hover = new vscode.Hover(markdown);
    } finally { stopRender?.(); }
    return hover;
  }

  /**
   * Receiver call annotation (user directive 2026-10-21): on the method name of a self.cell./self.base./self.client.
   * call, resolve through the section gate (third argument of resolveMethodDefinition; a section mismatch is null);
   * after a hit, share the parameter gate with the declaration face (reconcile when def declares <Arg>; no annotation on mismatch).
   */
  private async resolveReceiverCallAnnotation(
    manager: EntityMappingManager,
    document: vscode.TextDocument,
    line: number,
    receiverCall: PythonReceiverCall,
    token?: vscode.CancellationToken,
    timer?: HoverPhaseTimer
  ): Promise<vscode.Hover | null> {
    // IDE-MET-003 segments: same structure as the declaration face, def-mapping -> schema -> render.
    let location: Awaited<ReturnType<EntityMappingManager['resolveMethodDefinition']>>;
    const stopMapping = timer?.start('def-mapping');
    try {
      location = await manager.resolveMethodDefinition(
        document.fileName,
        receiverCall.methodName,
        receiverCall.section,
        token
      );
    } catch {
      return null;
    } finally { stopMapping?.(); }
    if (!location) {
      return null;
    }
    const declaredArgTypes =
      location.declaredArgs && location.declaredArgs.length > 0 ? location.declaredArgs : undefined;
    // Parameter gate and signature on one chain (user directive 2026-10-21): resolveEntityAnnotationType is shared with the declaration face
    const workspaceRoot = getWorkspaceRootForDocument(document);
    const resolveAnnotation = (raw: string): string =>
      resolveEntityAnnotationType(workspaceRoot ?? '', raw);
    const stopSchema = timer?.start('schema');
    let signatureMatched = true;
    let signature: string;
    try {
      if (
        declaredArgTypes &&
        !EntityMappingManager.pythonSignatureMatchesDeclaredArgs(
          declaredArgTypes,
          [...getDocumentLines(document)],
          line,
          resolveAnnotation
        )
      ) {
        signatureMatched = false;
      }
      signature = formatDefMethodSignature(
        workspaceRoot ?? undefined,
        receiverCall.methodName,
        location.declaredArgs
      );
    } finally { stopSchema?.(); }
    if (!signatureMatched) {
      return null;
    }
    const stopRender = timer?.start('render');
    let hover: vscode.Hover;
    try {
      const markdown = new vscode.MarkdownString();
      markdown.appendMarkdown(formatEntityDefMethodHover({
        methodName: receiverCall.methodName,
        section: location.section,
        signature,
        defFile: location.defFile,
        defLine: location.line,
        exposed: location.exposed,
        receiver: receiverCall.receiver
      }));
      hover = new vscode.Hover(markdown);
    } finally { stopRender?.(); }
    return hover;
  }

  /**
   * Built-in property annotation (user directive 2026-10-21, builtin-property ticket (2)(4)): a single-segment
   * self.<property> access hitting the facet property table -> "KBEngine builtin property (<component> face) -
   * read-only/writable - type". Component face decision: directory domain first (same source as
   * collectAllPythonMethodHits's base/cell/client directory gate); if undecided, ask def ownership
   * (owner file segment); both undecided = non-entity script -> no takeover; entity but ambiguous def face ->
   * only the macro-public 3. Miss inside the face -> null (no shadowing of def properties/plain symbols; plain hover chain).
   */
  private async resolveBuiltinPropertyAnnotation(
    manager: EntityMappingManager,
    document: vscode.TextDocument,
    attributeName: string,
    token?: vscode.CancellationToken,
    timer?: HoverPhaseTimer,
    apiDocsEnabled = false
  ): Promise<vscode.Hover | null> {
    // IDE-MET-003 segments: def-mapping (face ownership decision + property hit) -> render; this face has no
    // schema segment (does not read the def declared signature).
    const stopMapping = timer?.start('def-mapping');
    const pathFace = resolveEntityComponentFaceFromPath(document.fileName);
    let defFaces: readonly EntityComponentFace[] | null = null;
    if (!pathFace) {
      try {
        defFaces = await manager.getEntityComponentFacesForPythonFile(document.fileName, token);
      } catch {
        defFaces = null;
      }
    }
    let hit: ReturnType<typeof resolveEntityBuiltinPropertyHit>;
    try {
      hit = resolveEntityBuiltinPropertyHit(attributeName, pathFace, defFaces);
    } finally { stopMapping?.(); }
    if (!hit) {
      return null;
    }
    const stopRender = timer?.start('render');
    let hover: vscode.Hover;
    try {
      const markdown = new vscode.MarkdownString();
      // First-line compact form (user directive 2026-10-21 form-upgrade ticket (1)): the type sits right after the property name's colon
      // (**self.databaseID: int** -- baseapp face, read-only); the detail segment goes through a single formatter
      markdown.appendMarkdown(formatBuiltinPropertyHover(hit));
      // C-21 trigger point B: append when the builtin property has a separate semantics segment in the API doc library (non-empty only on a hit,
      // no signature duplication, does not override the existing annotation)
      if (apiDocsEnabled) {
        const locale = resolveHoverLanguage(readHoverLanguageSetting(), currentHoverLanguageEnv());
        markdown.appendMarkdown(formatApiDocSupplement(
          hit.property.name,
          apiDocDomainsForFace(hit.face),
          locale
        ));
      }
      hover = new vscode.Hover(markdown);
    } finally { stopRender?.(); }
    return hover;
  }

  /**
   * TYP-ARRAY: def property/element type hover (the same resolvePropertyDefinitionInfo
   * + resolveEntityAnnotationTypeWithReason resolution chain as inlay/stubs). The def-mapping segment locates the
   * def property; the render segment assembles the annotation; a shape mismatch (not a def property/element
   * position) returns null (caller falls back to provideKnownHover; show only what can be inferred).
   */
  private async resolveSelfPropertyAnnotationHover(
    manager: EntityMappingManager,
    document: vscode.TextDocument,
    position: vscode.Position,
    word: string,
    selfAccess: ReturnType<typeof getPythonSelfAccessAtPosition>,
    sharedToken: vscode.CancellationToken,
    timer?: HoverPhaseTimer
  ): Promise<vscode.Hover | null> {
    const stopMapping = timer?.start('def-mapping');
    const workspaceRoot = getWorkspaceRootForDocument(document);
    let resolved: Awaited<ReturnType<typeof resolveSelfPropertyAnnotation>>;
    try {
      const locator: DefPropertyLocator = (fullPath, rootSymbol) =>
        // No directory-domain path (no workspace root)/manager face decision not injected (the test double
        // lacks the method) -> treat as no def property position and fall back to the plain hover chain (show only what can be inferred, no crash)
        !manager || typeof manager.resolvePropertyDefinitionInfo !== 'function'
          ? Promise.resolve(null)
          : sharedToken.isCancellationRequested
            ? Promise.resolve(null)
            : manager.resolvePropertyDefinitionInfo(document.fileName, fullPath, rootSymbol);
      const annotate = (raw: string) =>
        workspaceRoot
          ? resolveEntityAnnotationTypeWithReason(workspaceRoot, raw)
          : resolveAnnotationTypeWithReason(raw, []);
      // TYP-DICTGET: a FIXED_DICT TypedDict name -> the get value type (same source as the floating .get method face,
      // resolveEntityFixedDictMember). A bare string-literal key `.get("key")` resolves the exact field type via the
      // 'field' face (member=keyLiteral, isCall=false -> returns the field annotation with no `| None` tail); a non-literal
      // key (keyLiteral null) or a key that is not a FIXED_DICT field falls back to the whole value union (`| None` tail
      // stripped). not a FIXED_DICT / no workspace root -> null, honest, no guessing.
      const dictValue = (containerAnnotation: string, keyLiteral?: string | null) => {
        if (!workspaceRoot) {
          return null;
        }
        if (keyLiteral != null) {
          const fieldType = resolveEntityFixedDictMember(workspaceRoot, containerAnnotation, keyLiteral, false);
          if (fieldType !== null) {
            return fieldType;
          }
        }
        const withNone = resolveEntityFixedDictMember(workspaceRoot, containerAnnotation, 'get', true);
        return withNone !== null && withNone.endsWith(' | None')
          ? withNone.slice(0, -' | None'.length)
          : null;
      };
      resolved = await resolveSelfPropertyAnnotation(
        getDocumentLines(document),
        position.line,
        word,
        selfAccess,
        locator,
        annotate,
        dictValue,
        typeName => runtimeClassDisplayAnnotationForTypeName(workspaceRoot ?? '', typeName)
      );
    } finally { stopMapping?.(); }
    if (!resolved) {
      return null;
    }
    if (selfAccess && selfAccess.currentSymbol !== selfAccess.rootSymbol && resolved.typeName) {
      const member = selfAccess.fullPath.slice(selfAccess.rootSymbol.length + 1);
      const line = document.lineAt(position.line).text;
      const isCall = /^\w*\s*\(/.test(line.slice(position.character));
      const annotation = resolveEntityFixedDictMember(workspaceRoot ?? '', resolved.typeName, member, isCall);
      if (annotation) {
        return new vscode.Hover(new vscode.MarkdownString().appendCodeblock(`${member}: ${annotation}`, 'python'));
      }
      return null;
    }
    // The XML `<Type>` is the wire/storage type. Once a runtime class is proven, show that class on
    // the Python object instead of an XML alias or its structural Dict approximation.
    if (resolved.kind === 'def-property' && resolved.typeName) {
      const runtimeDisplay = resolved.runtimeTypeName ??
        runtimeClassDisplayAnnotationForTypeName(workspaceRoot ?? '', resolved.typeName);
      if (runtimeDisplay) {
        resolved = { ...resolved, annotation: runtimeDisplay };
      }
    }
    const stopRender = timer?.start('render');
    try {
      const markdown = new vscode.MarkdownString();
      markdown.appendMarkdown(formatSelfPropertyTypeHover(resolved));
      // C-23 deliverable (3) hover behavior note: a FIXED_DICT-shaped def property carries the KB-001 bilingual
      // behavior warning segment. Shape detection runs on two coexisting tracks (C-23 once had two implementations, merged convention): prefer
      // the getTypeStorageShape type graph (same source as stubs/hover), with direct builtin-name detection as fallback -- in test
      // fixtures/environments without types.xml the annotation is still attached when the type graph cannot resolve a literal FIXED_DICT;
      // the text = behaviorNoteMarkdown as the single source of truth (symptom/correct usage/rationale, bilingual segments).
      if (resolved.kind === 'def-property' && resolved.typeName) {
        // IDX-REL-004: an inline FIXED_DICT's typeName is synthetic; the literal text lives in
        // rawTypeName -- shape detection prefers the literal (inputs to both tracks unchanged)
        const shapeTypeName = resolved.rawTypeName ?? resolved.typeName;
        // The registry path must be the workspace types.xml, never the
        // document itself: py documents handed to getTypeStorageShape used to
        // be XML-parsed (a `=` in Python source threw "Failed to locate XML
        // token" and killed the whole self-property hover face).
        const shape = getTypeStorageShape(typesXmlPathForDocument(document), shapeTypeName);
        if (shape.kind === 'fixedDict' || isFixedDictTypeName(shapeTypeName, [])) {
          markdown.appendMarkdown(fixedDictBehaviorNoteMarkdown());
        }
        // XML is the wire/storage schema, not the Python object's class. Keep the boundary explicit
        // while showing the runtime class as the object's type above.
        const runtime = findRuntimeClassDefinitionForCustomType(workspaceRoot ?? '', resolved.typeName);
        if (runtime) {
          const pythonUri = vscode.Uri.file(runtime.pythonFilePath).toString();
          const xmlUri = vscode.Uri.file(runtime.filePath).toString();
          markdown.appendMarkdown(
            `\n\n内存类型 [\`${runtime.runtimeClass}\`](<${pythonUri}#L${runtime.runtimeClassLine + 1}>)` +
            ` · wire 类型 [\`${runtime.typeName}\`](<${xmlUri}#L${runtime.line}>)`
          );
        }
        // HOOK-TIMING-001: def property injection timing note (.def defaults/params keys come before script
        // logic; the cell part is staged through cellData and takes effect when the cell is created).
        markdown.appendMarkdown('\n\n' + renderDefPropertyTimingNote());
      }
      return new vscode.Hover(markdown);
    } finally { stopRender?.(); }
  }

  /**
   * KSEM-STRUCT-02: FIXED_DICT subscript chain key type hover -- when the key segment hits a types.xml field,
   * show the value annotation + declaration position. Honest boundaries: test-double manager with no location face,
   * receiver root not FIXED_DICT, broken chain, undeclared key, annotation Any -> null (handed to the plain chain).
   */
  private async resolveFixedDictKeyHover(
    manager: EntityMappingManager,
    document: vscode.TextDocument,
    position: vscode.Position,
    ctx: FixedDictSubscriptChainContext,
    sharedToken: vscode.CancellationToken,
    timer?: HoverPhaseTimer
  ): Promise<vscode.Hover | null> {
    const lastSegment = ctx.segments[ctx.segments.length - 1];
    if (!lastSegment || lastSegment.kind !== 'key' || lastSegment.keyEnd === null) {
      return null; // Outside the cursor-state contract (defensive): in the key state the context's last segment is always a closed key segment
    }
    const stopMapping = timer?.start('def-mapping');
    let resolution: FixedDictKeyResolution | null;
    try {
      if (sharedToken.isCancellationRequested) {
        return null;
      }
      const workspaceRoot = getWorkspaceRootForDocument(document);
      // KSEM-STRUCT-03: the registry is hoisted forward for receiver typing (iteration targets/subscript RHS element types)
      const customTypes = getEntityCustomTypesSnapshot(workspaceRoot ?? '');
      // KSEM-SER-04: createObjFromDict's argument is a wire-shaped FD (receiver = the argument name,
      // key positions = types.xml declared fields) -- takes over before the memory-shape root resolution (STRUCT-07's
      // mechanism note is the property memory-shape convention; wire-form arguments are outside its jurisdiction)
      const documentText = document.getText();
      const inputContainer = resolveCreateObjFromDictInputReceiver(
        documentText,
        resolveCreateObjFromDictInputBindings(
          documentText,
          implBindingsForDocument(customTypes, document.fileName)
        ),
        position.line,
        ctx.receiver
      );
      if (inputContainer && !sharedToken.isCancellationRequested) {
        resolution = resolveWireDictSubscriptKeyFromContainer(
          inputContainer,
          ctx.segments.slice(0, -1),
          lastSegment.key,
          customTypes
        );
        if (!resolution?.field || !resolution.annotation) {
          return null; // Undeclared key/annotation Any: show only what can be inferred (same convention as the memory shape)
        }
        const renderMd = new vscode.MarkdownString();
        renderMd.appendMarkdown(formatFixedDictKeyHover({
          containerName: resolution.container.name,
          key: lastSegment.key,
          annotation: resolution.annotation,
          file: resolution.container.filePath,
          line: resolution.field.line
        }));
        return new vscode.Hover(renderMd);
      }
      const rootTypeName = await fixedDictChainRootType(
        ctx.receiver,
        getDocumentLines(document),
        position.line,
        async propertyName => {
          // The test double lacks this face (same defense as own-property hover) -> treat as no def property position
          if (
            sharedToken.isCancellationRequested ||
            typeof manager.resolvePropertyDefinitionInfo !== 'function'
          ) {
            return null;
          }
          const location = await manager.resolvePropertyDefinitionInfo(
            document.fileName,
            propertyName,
            propertyName
          );
          return location?.typeName ?? null;
        },
        customTypes
      );
      if (!rootTypeName || sharedToken.isCancellationRequested) {
        return null;
      }
      // KSEM-STRUCT-07: the receiver is an implementedBy FD -- the memory form is the implementing class's structure
      // (key positions defined by the implementing class); FIXED_DICT Properties key positions belong to the transport/storage form,
      // so memory subscripts are not decided by them (never treat the implementing object as a TypedDict). Give a mechanism note;
      // an implementedBy field mid-chain still breaks the chain honestly via the resolution chain (resolve -> null).
      const rootAnnotation = resolveAnnotationTypeWithReason(rootTypeName, customTypes).annotation;
      const implContainer = implementedByFixedDictOfAnnotation(rootAnnotation, customTypes) ??
        implementedByFixedDictOfAnnotation(rootTypeName, customTypes);
      if (implContainer && !sharedToken.isCancellationRequested) {
        return new vscode.Hover(
          new vscode.MarkdownString(formatImplementedBySubscriptNoteHover({
            containerName: implContainer.name,
            implementedBy: implContainer.implementedBy ?? ''
          }))
        );
      }
      resolution = resolveFixedDictSubscriptKey(
        rootTypeName,
        ctx.segments.slice(0, -1),
        lastSegment.key,
        customTypes
      );
    } finally {
      stopMapping?.();
    }
    if (!resolution?.field || !resolution.annotation) {
      return null; // Undeclared key/annotation Any: show only what can be inferred
    }
    const stopRender = timer?.start('render');
    try {
      const markdown = new vscode.MarkdownString();
      markdown.appendMarkdown(formatFixedDictKeyHover({
        containerName: resolution.container.name,
        key: lastSegment.key,
        annotation: resolution.annotation,
        file: resolution.container.filePath,
        line: resolution.field.line
      }));
      return new vscode.Hover(markdown);
    } finally {
      stopRender?.(); }
  }

  private provideKnownHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    featureConfig: ReturnType<typeof getLanguageFeatureConfig>,
    range: vscode.Range,
    word: string
  ): vscode.Hover | null {
    if (document.languageId === 'python' && featureConfig.hoverEventStats) {
      // KR-AUD-65 (UI-16): one full-text scan shared per document+version (previously every hover re-scanned),
      // a version bump or document change naturally changes the key
      const calls = findEventCallsCached(
        document.getText(),
        documentEventCacheKey(document)
      );
      const current = calls.find(call => position && document.offsetAt(position) >= call.eventOffset && document.offsetAt(position) <= call.eventOffset + call.event.length);
      if (current) {
        const registrations = calls.filter(call => (call.api === 'addEvent' || call.api === 'registerEvent') && call.event === current.event).length;
        const emits = calls.filter(call => call.api === 'emitEvent' && call.event === current.event).length;
        return new vscode.Hover(formatEventStatsHover(current.event, registrations, emits));
      }
    }
    if (featureConfig.hoverTypeStorage) {
      const typeValueHover = getTypeValueHover(document, position, word);
      if (typeValueHover) {
        return typeValueHover;
      }

      const customTypeHover = getCustomTypeHover(document, position, word);
      if (customTypeHover) {
        return customTypeHover;
      }
    }

    if (featureConfig.hoverImplementedBy) {
      const implementedByReverseHover = getImplementedByReverseHover(document, position, word);
      if (implementedByReverseHover) {
        return implementedByReverseHover;
      }
    }

    if (featureConfig.hoverEntityRegistration) {
      const entityRegistrationHover = getEntityRegistrationHover(document, position, word);
      if (entityRegistrationHover) {
        return entityRegistrationHover;
      }
    }

    if (featureConfig.hoverDefChain) {
      const defChainHover = getDefChainHover(document, position);
      if (defChainHover) {
        return defChainHover;
      }
      // def method parent-chain implementation face (implementation landing spots + inheritance chain), same switch as the Parent chain face
      const methodInheritanceHover = getDefMethodInheritanceHover(document, position);
      if (methodInheritanceHover) {
        return methodInheritanceHover;
      }
    }

    if (featureConfig.hoverShowValueDocs) {
      // SP-5: cellappIndex / createCellEntityInNewSpace semantics hover
      const cellappIdxHover = createCellappIndexHover(word);
      if (cellappIdxHover) {
        return cellappIdxHover;
      }
      // Built-in Math vectors share the KBEngine vector catalog, but require an explicit Math import.
      if (document.languageId === 'python') {
        const sourceText = document.getText();
        const lineText = document.lineAt(position.line).text;
        const mathAccess = resolveMathAccessAtPosition(
          lineText,
          position.character,
          getMathAliases(sourceText)
        );
        const importedMathAccess = mathAccess
          ? null
          : resolveMathImportedSymbolAtPosition(sourceText, lineText, position.character);
        const mathSymbol = mathAccess?.symbol ?? importedMathAccess?.symbol;
        const mathEntry = mathSymbol ? getMathSymbol(mathSymbol) : null;
        if (mathEntry) {
          return createKbeSymbolHover(mathEntry);
        }
      }
      // SP-2: kbe/KBEngine module symbol hover (alias.Symbol access positions) --
      // space/navigation and similar module functions attach knowledge summaries; no takeover when the alias is not imported.
      if (document.languageId === 'python') {
        const kbeAccess = resolveKbeAccessAtPosition(
          document.lineAt(position.line).text,
          position.character,
          getKbeAliases(document.getText())
        );
        if (kbeAccess) {
          const kbeEntry = engineApiAdapter.getSymbol(kbeAccess.symbol, pythonProcessFromPath(document.fileName));
          if (kbeEntry) {
            // API-PARAM-HOVER-001: the create-entity family (entityTypeHint) attaches
            // the entityType->runtime class mapping (workspace entity registry + on-disk class file existence).
            const hints = kbeEntry.returns?.entityTypeHint && this.entityMappingManager
              ? buildEntityTypeRuntimeHints(
                  this.entityMappingManager.getAllMappings(),
                  candidate => nodeFs.existsSync(candidate)
                )
              : undefined;
            return createKbeSymbolHover(kbeEntry, { entityTypeHints: hints });
          }
        }
      }
      // SP-1: entry script SPI hover -- only on kbemain.py paths, avoiding pollution of entity scripts.
      // Entity hooks (getHookByName) do not overlap entry SPI names, so the ordering has no conflict.
      if (
        document.languageId === 'python' &&
        isComponentEntryScriptFile(document.fileName, 'cellapp')
      ) {
        const entryHook = getEntryHookByName(word);
        if (entryHook) {
          return createEntryHookHover(entryHook);
        }
      }
      const earlyHook = getHookByName(word);
      if (earlyHook) {
        return createHookHover(earlyHook);
      }
    }

    // C-21: KBEngine Python API doc hover (knowledge-page extraction library; A. KBEngine.<api>
    // member accesses, C. lifecycle callback def declaration lines). Ordered after the kbe module symbols (SP-2) and
    // the entity hooks face: symbols that already have richer hovers are not overridden; this face covers the remaining members.
    if (document.languageId === 'python' && featureConfig.hoverApiDocs) {
      const lineText = document.lineAt(position.line).text;
      const apiAccess = getKbengineApiAccessAtPosition(lineText, position.character);
      const callbackDef = apiAccess ? null : getPythonCallbackDefinitionAtPosition(lineText, position.character);
      const name = apiAccess?.member ?? callbackDef?.name;
      if (name) {
        const face = pythonProcessFromPath(document.fileName) ?? resolveEntityComponentFaceFromPath(document.fileName);
        const locale = resolveHoverLanguage(readHoverLanguageSetting(), currentHoverLanguageEnv());
        const lookup = lookupApiDoc(name, apiDocDomainsForFace(face), locale);
        if (lookup.kind !== 'miss') {
          return new vscode.Hover(formatApiDocHover(lookup));
        }
      }
    }

    if (featureConfig.hoverShowSymbolDocs) {
      const knownHook = getHookByName(word);
      if (!knownHook) {
        const symbolHover = getSymbolHover(document, position, word);
        if (symbolHover) {
          return symbolHover;
        }
      }
    }

    if (featureConfig.hoverShowTagDocs) {
      const tagDoc = TAG_HOVER_DOCS[word];
      if (tagDoc) {
        const markdown = new vscode.MarkdownString();
        markdown.appendMarkdown(`**${word}**\n\n`);
        markdown.appendMarkdown(`${tagDoc.detail}\n\n`);
        markdown.appendMarkdown(tagDoc.documentation);
        // Root-fix directive (3): the implementation position gets the real resolution path, not a curly-brace template.
        const implementationNote = describeImplementationForHover(document, word);
        if (implementationNote) {
          markdown.appendMarkdown(`\n\n${implementationNote}`);
        }
        return new vscode.Hover(markdown);
      }
    }

    if (featureConfig.hoverShowValueDocs) {
      const type = KBENGINE_TYPES.find(t => t.name === word);
      if (type) {
        const markdown = new vscode.MarkdownString();
        markdown.appendMarkdown(`**${type.name}**\n\n`);
        markdown.appendMarkdown(`${type.detail}\n\n`);
        markdown.appendMarkdown('**说明**:\n');
        markdown.appendMarkdown(type.documentation);
        return new vscode.Hover(markdown);
      }

      if (DETAIL_LEVELS.includes(word)) {
        const markdown = new vscode.MarkdownString();
        markdown.appendMarkdown(`**${word}**\n\n`);
        markdown.appendMarkdown('KBEngine 属性细节级别。\n\n');
        markdown.appendMarkdown('可用于 `<DetailLevel>` 标签，表示属性同步的重要程度。');
        return new vscode.Hover(markdown);
      }

      const flag = KBENGINE_FLAGS.find(f => f.name === word);
      if (flag) {
        const markdown = new vscode.MarkdownString();
        markdown.appendMarkdown(`**${flag.name}**\n\n`);
        markdown.appendMarkdown(`${flag.detail}\n\n`);
        markdown.appendMarkdown('**说明**:\n');
        markdown.appendMarkdown(flag.documentation);
        return new vscode.Hover(markdown);
      }

      // Unreachable (characterized in Batch62): under the same hoverShowValueDocs switch, the earlier earlyHook
      // hit has already returned, so by the time we get here getHookByName(word) must be false.
      const hook = getHookByName(word);
      /* istanbul ignore start */
      if (hook) {
        return createHookHover(hook);
      }
      /* istanbul ignore stop */

      const reloadFunc = KBENGINE_RELOAD_FUNCTIONS.find(f => f.name.endsWith(word) || word === f.name);
      if (reloadFunc) {
        const markdown = new vscode.MarkdownString();
        markdown.appendMarkdown(`**${reloadFunc.name}**\n\n`);
        markdown.appendMarkdown(`${reloadFunc.detail}\n\n`);
        markdown.appendMarkdown(reloadFunc.documentation);
        return new vscode.Hover(markdown);
      }
    }

    if (document.languageId === 'python' && featureConfig.hoverShowSymbolDocs) {
      const mirrorHover = createGeneratedStubHover(document, word, position.line);
      if (mirrorHover) {
        return mirrorHover;
      }
    }

    return null;
  }
}

/**
 * Signature help (Batch159): when the cursor is on the method name or inside the argument list of
 * self.base/cell/client.X(...) or an object avatar.X(...) call, produce the def signature via the same resolution
 * chain as hover (resolveMethodDefinition + parameter gate); the active parameter is highlighted by its top-level
 * comma index at the call site (paren/comma triggers). Resolution goes through the budget gate (reusing
 * hoverAsyncBudgetMs), timeouts never block typing; argN names match the stub generator, types share the declaration-face hover source (formatDefMethodParameter).
 */
export class KBEngineSignatureHelpProvider implements vscode.SignatureHelpProvider {
  constructor(private readonly entityMappingManager?: EntityMappingManager) {}

  async provideSignatureHelp(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken
  ): Promise<vscode.SignatureHelp | null> {
    if (document.languageId !== 'python' || !this.entityMappingManager) {
      return null;
    }
    // The entry version baseline is captured before any await: a document changed during the handoff is drift, and both arms discard it.
    // (if the baseline moved after this await it would read the already-bumped version, making the drift recheck pointless)
    const version = document.version;
    // RUST-140 batch 3: the signature decision face prefers the rust service (python_call_at call-site ownership +
    // owner chain closure + receiver section hard gate; the decision core is isomorphic to the TS chain). Non-service track/cancellation/
    // malformed reply -> null back to the existing TS implementation (no partial adoption); the vscode object construction stays on this side
    // as a thin shell, with documentation assembled by Rust (concatenation byte-identical to TS appendMarkdown).
    const rustFace = await serveSignatureHelpFromRust(
      document,
      position,
      () => token?.isCancellationRequested === true
    );
    if (rustFace && document.version === version) {
      const signature = new vscode.SignatureInformation(rustFace.signature.label);
      signature.parameters = rustFace.signature.parameters.map(
        parameterLabel => new vscode.ParameterInformation(parameterLabel)
      );
      const documentation = new vscode.MarkdownString();
      documentation.appendMarkdown(rustFace.signature.documentation);
      signature.documentation = documentation;
      const help = new vscode.SignatureHelp();
      help.signatures = [signature];
      help.activeSignature = 0;
      help.activeParameter = rustFace.activeParameter;
      return help;
    }
    const call = getPythonCallAtPosition(
      document.lineAt(position.line).text,
      position.character
    );
    if (!call) {
      return null;
    }
    const featureConfig = getLanguageFeatureConfig();
    const result = await raceWithBudget(
      'signatureHelp:def-method',
      this.resolveSignatureHelp(this.entityMappingManager, document, call),
      featureConfig.hoverAsyncBudgetMs,
      token
    );
    return document.version === version ? result : null;
  }

  private async resolveSignatureHelp(
    manager: EntityMappingManager,
    document: vscode.TextDocument,
    call: PythonCallAtPosition
  ): Promise<vscode.SignatureHelp | null> {
    let location: Awaited<ReturnType<EntityMappingManager['resolveMethodDefinition']>>;
    try {
      location = await manager.resolveMethodDefinition(
        document.fileName,
        call.methodName,
        call.section
      );
    } catch {
      return null;
    }
    if (!location) {
      return null;
    }
    // The parameter gate does not apply to call lines (in-repo CodeLens call-line precedent): the gate reconciles the def declaration line's
    // signature; signature help is exactly the surface for "fix the call against it", so gating it would be backwards.
    const workspaceRoot = getWorkspaceRootForDocument(document);
    const parameterLabels = (location.declaredArgs ?? []).map((arg, index) =>
      formatDefMethodParameter(workspaceRoot ?? undefined, arg, index)
    );
    const signature = new vscode.SignatureInformation(
      formatDefMethodSignature(workspaceRoot ?? undefined, call.methodName, location.declaredArgs)
    );
    signature.parameters = parameterLabels.map(
      parameterLabel => new vscode.ParameterInformation(parameterLabel)
    );
    const documentation = new vscode.MarkdownString();
    documentation.appendMarkdown(`此调用是实体 def 声明的 ${location.section} 方法`);
    if (call.section) {
      documentation.appendMarkdown(`(接收者 self.${call.section})`);
    }
    if (location.exposed) {
      documentation.appendMarkdown(' · **Exposed**: 可被客户端远程调用');
    }
    signature.documentation = documentation;
    const help = new vscode.SignatureHelp();
    help.signatures = [signature];
    help.activeSignature = 0;
    help.activeParameter =
      parameterLabels.length > 0
        ? Math.min(call.activeArgument, parameterLabels.length - 1)
        : 0;
    return help;
  }
}

// SRC-012: module-level hover builder/value-docs faces live in hoverBuilders.ts
// (moved verbatim). Re-exports keep every existing './hover' import path intact.
import {
  createCellappIndexHover,
  createEntryHookHover,
  createHookHover,
  createKbeSymbolHover,
  describeImplementationForHover,
  getCustomTypeHover,
  getDefChainHover,
  getDefMethodInheritanceHover,
  getEntityRegistrationHover,
  getImplementedByReverseHover,
  getSymbolHover,
  getTypeValueHover,
} from './hoverBuilders';

export type { SymbolHoverInfo } from './hoverBuilders';
export {
  buildSymbolHoverInfo,
  createCellappIndexHover,
  createCustomTypeHover,
  createDefinitionReferenceHover,
  createEntryHookHover,
  createHookHover,
  createKbeSymbolHover,
  describeImplementationForHover,
  describePropertyDatabaseStorageHover,
  describeTypeStorageElement,
  describeTypeStorageShape,
  getCustomTypeHover,
  getDefChainHover,
  getDefMethodInheritanceHover,
  getEntityRegistrationHover,
  getEntityRuntimeHoverLines,
  getEntityUtypeLine,
  getImplementedByReverseHover,
  getRegisteredEntityInfo,
  getSymbolHover,
  getTypeStorageShapeMarkdown,
  getTypeValueHover,
  resolveImplementedByBindingSection,
  resolveUserTypeContractSection,
} from './hoverBuilders';
