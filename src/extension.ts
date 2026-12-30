import { diagnosticDocument, onFirstDisplay } from './diagnosticVisibility';
import { getExternalScanRoots, resetScanRootCache } from './scanRoots';

import { bumpRootConfigGeneration } from './rootConfigGeneration';
import { disposePythonParserWorker, getPythonParserWorkerGauge } from './backend/pythonParserWorkerHost';
import { disposeDefParserWorker } from './backend/defParserWorkerHost';
import { flushActivateProfile, markActivateStage } from './backend/activationProfile';
import { discoverNativeBinaryReport } from './backend/nativeBinary';
import { activationTraceLine, readBuildCommit, readPackageVersion } from './backend/buildCommit';




import { resolveActiveProfile } from './activeProfile';
import { ensureActiveProfileEngineRoot } from './engineRootAutoFill';


import { clearRecentJumpLogs, getRecentJumpLogs, isJumpLogEnabled, setJumpLogEnabled, setBootTraceEnabled, setBootTraceDetailed } from './navigationLog';
import { clearRecentHoverTimeouts, getRecentHoverTimeouts } from './hoverBudget';
import { setAnnotationSourceLogEnabled } from './backend/annotationSourceLog';
import { activateInfrastructure } from './activate/infrastructure';
import { isManagedDirSourceDocument } from './indexWatcherScope';
import { FingerprintStats } from './backend/hotReloadFingerprintStats';
import { LocalizedTextRuntime } from './backend/localizedTextRuntime';

import { OperationStatus } from './languageServiceMetrics';
import { releaseAllDocumentSnapshots, releaseDocument, updateDocumentSnapshot } from './backend/documentStore';
import * as vscode from 'vscode';

import * as fs from 'fs';
import * as path from 'path';
import { BUILD_TASK_TYPE, buildScriptCheckTaskSpec, formatBuildTaskPreview } from './backend/buildTaskSpec';
import { KbengineBuildTaskProvider } from './buildTaskProvider';
import { discoverProjectPythonTests, showPythonTestList } from './pythonTestDiscovery';
import {
  extractPytestFailureLocation,
  matchesDiscoveredTarget,
  parseRpcTestMapping,
  resolveMappedCasePath,
  resolveRpcRegressionTargets,
  rpcMappingCandidatesForFile,
} from './rpcTestMapping';
import {
  buildPythonTestSessionReport,
  describePythonTestExecIssue,
  runPythonTests,
  selectSessionFailures,
  spawnTestProcess,
} from './pythonTestRunner';
import {
  captureTaskRunContext,
  prepareTestRun,
  taskContextScriptsRoot,
  TEST_TASK_CONTEXT_STORAGE_KEY,
} from './backend/taskContext';
import { showEntityMessageTablePreview } from './backend/messageTablePreview';
import { exportEntityMessageTable } from './backend/messageTableExport';
import { renderMessageTableJson, renderMessageTableMarkdown, type MessageTable } from './backend/messageTable';
import { buildEntityMessageTableShared } from './backend/messageTableEntity';
import { createDefinitionSemanticsLoader } from './backend/definitionSemantics';
import { getIndexScanRoots } from './scanRoots';
import { readSharedFileSnapshot } from './sharedFileSnapshot';
import { ProjectProfileStore } from './projectProfiles';
import { wireDatabase } from './databaseWiring';
import { wireLogging } from './loggingWiring';
import {
  LogErrorScanView,
  realLogErrorScanDeps,
  runLogErrorScanCommand,
  scanRawLogErrorsWithProgress,
} from './logErrorScan';






import { activateCoreServices } from './activate/coreServices';
import { activateLanguageServices } from './activate/languageServices';
import { activateDiagnostics } from './activate/diagnostics';
import { activateServerControls } from './activate/serverControls';
import { activateEntityExplorerViews, activateFinalConfigTreeViews, activateFinalConfigViews, activateGitHistoryViews, finalConfigViewPreference } from './activate/views';
import { activateHttpRequestViews, activateQuickActionTreeViews } from './activate/views';
import { activateHotReload } from './activate/hotReload';
import { activateGenerators } from './activate/generators';
import { activateMonitoring } from './activate/monitoring';
import { activateConsole } from './activate/console';
import { activateUtilityCommands } from './activate/utilityCommands';
export { setProcessTopologySchedulerForTests, getProcessTopologySchedulerForTests } from './activate/diagnostics';








import { registerRustFileChangeConsumer } from './backend/fileChangeBypass';
import { getKodeCoreShadowGate, shadowMirrorCorpusDocument, shadowReleaseCorpusDocument } from './backend/kodeCoreShadowFaces';







import { getWorkspaceRootForDocument } from './definitionWorkspace';
import { getParsedDocumentCacheGauge } from './backend/defParser';
import {
  applySavedFileAnnotations,
  getAnnotationBuildWorkload,
  getPendingDocumentUpdateCount,
  getReturnAnnotationCacheGauge,
  removeSavedFileAnnotations,
  renameSavedFileAnnotations,
  queueDocumentReturnAnnotations,
  releaseDocumentReturnAnnotations,
} from './backend/pythonReturnTypeInference';

import {
  KBEngineTypeCodeActionProvider,
  KBEngineMethodImplementationCodeActionProvider,
  KBEngineDefPythonParityCodeActionProvider,
  KBEngineReceiverNoneGuardCodeActionProvider,
  prewarmKbengineIndex,
  isPythonMroJumpEnabled,
  setPythonMroJumpEnabled,
  setPythonDataDictIndexEnabled,
  setHoverInFlightGateForTests,
  setDefinitionInFlightGateForTests,
  setDefinitionDispatchGateForTests,
} from './languageProviders';
import { setSpaceDataIndexEnabled } from './spaceDataIndex';
import { registerAiCommands } from './ai/aiRegistration';







import { isTypeRegistryFile } from './backend/semanticIndex';
import {
  invalidateDatabaseSchemaCacheForFiles,
  invalidateDatabaseSchemaCacheForTypeRegistry,
  getDatabaseSchemaCacheGauge,
  getPendingTypeStorageColdBuildCount,
} from './databaseSchema';
import { getDefinitionWorkspaceLayout } from './definitionWorkspace';






import { sharedGitQueryGate } from './backend/gitQueryGate';
import { isStartupScriptDocument } from './kbengineStartupScript';
import { buildMergedConfigTree, resetDatabaseInterfaceConfigCache } from './serverConfigMerge';
import { ensureConfigResolved } from './serverConfigResolve';






import { getFileReadTotals } from './backend/fileReadMetrics';
/**
 * Kode - KBEngine Development Environment
 * Main entry of the KBEngine VSCode extension
 */

export function activate(context: vscode.ExtensionContext) {
  // ACT-TRACE: console-level activation trace, visible in exthost.log
  // without the Output panel. Enter-point line carries the extension version
  // (read from the installed package.json, same source as the manifest, never
  // hardcoded), the build commit (from the shipped buildCommit.json), host
  // platform and the extension path, so an installed artifact's log
  // reconciles with its manifest and build metadata (IDE-UX-015).
  console.log(activationTraceLine(
    readPackageVersion(context.extensionUri.fsPath),
    readBuildCommit(context.extensionUri.fsPath),
    process.platform,
    process.arch,
    context.extensionUri.fsPath
  ));
  try {
    const binReport = discoverNativeBinaryReport(context.extensionUri.fsPath, 'kode-mcp');
    console.log(
      `[kode-trace] bin discover kode-mcp -> '${binReport.path || '(not found)'}' ` +
      `rejected=${binReport.rejectedReason ?? 'none'}`
    );
  } catch (traceError) {
    console.log(`[kode-trace] bin discover threw: ${String(traceError)}`);
  }
  // RUST-022: resident staged-timing probes in the activate() sync body — markActivateStage drops labels,
  // before return flushActivateProfile persists them (step/total per stage). Only when the caller set
  // KODE_ACTIVATE_PROFILE_OUT (the output file path) does anything happen; unset, every call
  // passes through at zero cost (no impact on steady-state gating or production). Stage names map one-to-one to the assembly order below.
  markActivateStage('enter');
  // RUST-403 shared fingerprint stats ledger: owned by the composition root; the Inspector save trigger/fingerprint command and
  // the hot-reload types.xml dependency traversal both record one ledger (bytes read / rehashed files /
  // affected dependency nodes accumulate observably; session lifetime, not persisted).
  const fingerprintStats = new FingerprintStats();
  // SRC-001 L0 infrastructure layer (pure move per KODE-ARCH): startup placeholder view, engine API catalog,
  // read-only virtual document provider, log switches, kode core gate, document selector and document-shape predicates
  // assembled in src/activate/infrastructure.ts, order kept by this call site (activate
  // first); teardown handles are registered centrally with the composition root via the return value.
  const {
    disposables: infrastructureDisposables,
    kodeCoreGate,
    databaseSchemaProvider,
    databaseSimulationProvider,
    defDocumentSelector,
    definitionNavigationSelector,
    pythonDocumentSelector,
    getEngineApiCatalog,
    isDefDocument,
    isEntitiesXmlDocument,
    isTypesXmlDocument,
    isAliasXmlDocument,
    isPythonDocument,
    isProcessTopologyManifestDocument
  } = activateInfrastructure({ context, fingerprintStats });
  context.subscriptions.push(...infrastructureDisposables);
  markActivateStage('l0-infrastructure');

  // PR1 perf observation: request-level timing judges ok/miss only by whether the result is empty (vscode Hover /
  // Location / CompletionItem[] convention); result objects pass through as-is, no semantics changed.
  const emptyResultStatus = (result: unknown): OperationStatus => {
    if (result === null || result === undefined) {
      return 'miss';
    }
    if (Array.isArray(result)) {
      return result.length === 0 ? 'miss' : 'ok';
    }
    if (typeof result === 'object') {
      const contents = (result as { contents?: unknown[] }).contents;
      return Array.isArray(contents) && contents.length === 0 ? 'miss' : 'ok';
    }
    return 'ok';
  };


  let diagnosticFlushTimer: ReturnType<typeof setTimeout> | undefined;
  context.subscriptions.push({
    dispose: () => {
      if (diagnosticFlushTimer !== undefined) {
        clearTimeout(diagnosticFlushTimer);
        diagnosticFlushTimer = undefined;
      }
    }
  });

  // SRC-001 L1 shared core service layer (pure move per KODE-ARCH): indexScheduler/
  // entityMappingManager/dataDictIndex assembled in src/activate/coreServices.ts,
  // order kept by this call site (ahead of the diagnostics scheduling block and language provider assembly); teardown handles
  // go to the composition root for central registration via the return value.
  const {
    disposables: coreServicesDisposables,
    indexScheduler,
    entityMappingManager,
    dataDictIndex
  } = activateCoreServices({ context });
  context.subscriptions.push(...coreServicesDisposables);
  markActivateStage('l1-core-services');

  const localizedTextRuntime = new LocalizedTextRuntime();
  context.subscriptions.push(localizedTextRuntime);

  // AI-001 (plan C): lazy registration of the AI base — with no endpoint configured and no lm model on the host,
  // zero commands and zero cost; a failed registration stays silent and does not block the main chain.
  void registerAiCommands(context, context.secrets).catch(() => undefined);

  // 2026-11-18 P0 (user-reported "after scanning it says engine missing, engine root not recorded"): when the active profile
  // has an empty engine root, at startup probe upward once for the dual marker and persist — the probing capability and
  // saveRoots interface already existed, just unwired. Placed before L2: the cache/breakpoint version
  // eviction key is resolved lazily from the engine major version, so late backfill still works; a failed probe writes nothing, engine-missing
  // is still reported as before (the missing state stays honest).
  void ensureActiveProfileEngineRoot(context.workspaceState).catch(() => undefined);


  // SRC-001 L2 language service layer (pure move per KODE-ARCH): 20+ language provider assembly and
  // the pythonClassIndex/watcher mechanism live in src/activate/languageServices.ts,
  // order kept by this call site (ahead of the diagnostics collection and event wiring); the registration surface goes straight to
  // context.subscriptions (teardown ownership unchanged); shared instances flow back to the composition root via the return value, injecting
  // the event wiring/commands/probe surfaces.
  const {
    kbengineHoverImpl,
    pythonDefinitionImpl,
    pythonClassIndex,
    indexEventCoalescer,
    watchPythonIndex,
    fileChangeMetaResolver,
    callChainController,
    sharedWorkspaceIndex,
    rpcCodeLensProviderImpl,
    propertyCodeLensProviderImpl,
    mroChainCodeLensProviderImpl,
    entityCreateCodeLensProviderImpl,
    engineSpiCodeLensProviderImpl,
    eventCodeLensProviderImpl,
    typesXmlCodeLensProviderImpl,
    userTypeSerializationCodeLensProviderImpl
  } = activateLanguageServices({
    context,
    entityMappingManager,
    dataDictIndex,
    indexScheduler,
    getEngineApiCatalog,
    defDocumentSelector,
    definitionNavigationSelector,
    pythonDocumentSelector,
    emptyResultStatus,
    localizedTextResolver: localizedTextRuntime.inlayResolver,
    localizedTextHoverResolver: localizedTextRuntime.hoverResolver,
    localizedTextDefinitionResolver: localizedTextRuntime.definitionResolver,
    localizedTextChanged: localizedTextRuntime.onDidChange
  });
  markActivateStage('l2-language-services');

  // Python class index input discipline (INDEX-DISCIPLINE-001 ②): edit events do zero reindexing
  // (only the document identity is registered); reindexing is unified at save/external-write time — both the merger and the watcher
  // live in src/activate/languageServices.ts; the composition root no longer holds edit-merge state.

  // SRC-001 L3 diagnostics scheduling layer (pure move per KODE-ARCH): main collection/PR1 timing helper/
  // unified scheduler/config-contract diagnostics block/7 independent scheduler pipelines live in
  // src/activate/diagnostics.ts `activateDiagnostics(deps)`, order kept by this
  // call site (ahead of code-action registration and document event wiring); the registration surface goes straight to
  // context.subscriptions (teardown ownership unchanged); scheduling handles return to the composition root for
  // event-side calls; the flush timer is written by the didChange event face (the pythonIndex merge
  // of three same-shape siblings) stays in the composition root scope; the flush closure references the returned scheduler handle as-is.
  const {
    diagnostics,
    diagnosticScheduler,
    scheduleDefDiagnostics,
    scheduleEntitiesDiagnostics,
    scheduleTypesDiagnostics,
    scheduleAliasDiagnostics,
    scheduleReceiverNoneDiagnostics,
    scheduleStartupScriptDiagnostics,
    scheduleDefMethodConsistencyDiagnostics,
    scheduleUserTypeContractDiagnostics,
    rescheduleUserTypeContractForRegistryChange,
    schedulePropertyDirectionDiagnostics,
    scheduleReadOnlyWriteDiagnostics,
    scheduleRoleMisuseDiagnostics,
    schedulePostDestroyDiagnostics,
    scheduleEntityScriptBaseClassDiagnostics,
    scheduleProxySessionDiagnostics,
    scheduleCellDataWriteDiagnostics,
    scheduleRpcReturnValueDiagnostics,
    scheduleSpaceDataProtectedKeyDiagnostics,
    scheduleFixedDictConstructDiagnostics,
    rescheduleFixedDictConstructForRegistryChange,
    scheduleScalarAssignDiagnostics,
    rescheduleScalarAssignForRegistryChange,
    rescheduleDefForTypesRegistryChange,
    scheduleProcessTopologyDiagnostics,
    defMethodConsistencyDiagnostics,
    defMethodConsistencyScheduler,
    userTypeContractDiagnostics,
    userTypeContractScheduler,
    propertyDirectionDiagnostics,
    propertyDirectionScheduler,
    readOnlyWriteDiagnostics,
    readOnlyWriteScheduler,
    roleMisuseDiagnostics,
    roleMisuseScheduler,
    postDestroyDiagnostics,
    postDestroyScheduler,
    cellDataWriteDiagnostics,
    cellDataWriteScheduler,
    spaceDataProtectedKeyDiagnostics,
    spaceDataProtectedKeyScheduler,
    scheduleCellDataWrongKeyDiagnostics,
    cellDataWrongKeyDiagnostics,
    cellDataWrongKeyScheduler,
    scheduleCellDataCallbackDiagnostics,
    cellDataCallbackDiagnostics,
    cellDataCallbackScheduler,
    fixedDictConstructDiagnostics,
    fixedDictConstructScheduler,
    scalarAssignDiagnostics,
    scalarAssignScheduler,
    retriggerCellDataDiagnosticsForDefChange,
    processTopologyDiagnostics,
    processTopologyScheduler,
    prepareConfigTypeStubs
  } = activateDiagnostics({
    context,
    entityMappingManager,
    pythonClassIndex,
    isDefDocument,
    isPythonDocument,
    isTypesXmlDocument,
    isAliasXmlDocument
  });
  markActivateStage('l3-diagnostics');


  // IDE-NAV-013: QuickFix replacement candidates for unknown-type diagnostics (only near-miss suggestions for registered types)
  const typeCodeActionProvider = vscode.languages.registerCodeActionsProvider(
    defDocumentSelector,
    new KBEngineTypeCodeActionProvider()
  );
  context.subscriptions.push(typeCodeActionProvider);

  // IDE-NAV-014: missing-impl def method generates an empty method (inserted into the owning script; no duplicate if an implementation exists)
  const methodImplementationCodeActionProvider = vscode.languages.registerCodeActionsProvider(
    defDocumentSelector,
    new KBEngineMethodImplementationCodeActionProvider(entityMappingManager)
  );
  context.subscriptions.push(methodImplementationCodeActionProvider);

  // C-19: one-click method skeleton for the def-method-missing-in-python diagnostic (signature per def
  // type mapping, target from the diagnostic's bidirectional location face; consistency recomputed after generation, diagnostic cleared)
  const defPythonParityCodeActionProvider = vscode.languages.registerCodeActionsProvider(
    defDocumentSelector,
    new KBEngineDefPythonParityCodeActionProvider()
  );
  context.subscriptions.push(defPythonParityCodeActionProvider);

  // B-7 (2026-10-29 user directive): None-guard quick fix for the receiver-none diagnostic
  // (python face, early-exit guard inserted before the use line; code reconciled with kbengine.receiverNone)
  const receiverNoneGuardCodeActionProvider = vscode.languages.registerCodeActionsProvider(
    pythonDocumentSelector,
    new KBEngineReceiverNoneGuardCodeActionProvider()
  );
  context.subscriptions.push(receiverNoneGuardCodeActionProvider);

  // Listen for document changes and check in real time
  // Document lifecycle listeners register unconditionally (no-folder windows
  // included): a single-file window still gets diagnostics on open/edit, and a
  // folder added later gets the activation-time pass for its open documents
  // (see rootRemovalWatcher below). Root-dependent work resolves the root per
  // document and simply yields nothing when there is none.
  // PR2 snapshot hookup: document open/change feeds documentStore first (memory-first, snapshot and buffer share a version);
  // closing a document releases the snapshot (no memory leak). Stale disk content has no path into the snapshot.
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(document => {
    if (isManagedDirSourceDocument(document)) {
      teardownDocumentState(document);
      return;
    }
    updateDocumentSnapshot(document);
    // E-1: the corpus mirror leg is independent of the diagnostics switch (does not take validateDocument's early return)
    shadowMirrorCorpusDocument(document);
  }));
  const scheduleEditorRules = (document: vscode.TextDocument) => {
    // GEN-DEF-1e: opening an impl file queues the user_type contract diagnostics (no diagnostic face while unopened)
    scheduleUserTypeContractDiagnostics(document, 'immediate');
    // GEN-DEF-1e ④: opening a python file queues direction-violation diagnostics (property face)
    schedulePropertyDirectionDiagnostics(document, 'immediate');
    // IDE-LINT-007: opening a python file queues read-only-write diagnostics
    scheduleReadOnlyWriteDiagnostics(document, 'immediate');
    // IDE-LINT-009: opening a python file queues role-misuse diagnostics
    scheduleRoleMisuseDiagnostics(document, 'immediate');
    // IDE-LINT-010: opening a python file queues post-destroy access diagnostics
    schedulePostDestroyDiagnostics(document, 'immediate');
    // QA-001a: opening a python file queues entity-script base-class face diagnostics (class name consistency + base class validity)
    scheduleEntityScriptBaseClassDiagnostics(document, 'immediate');
    // QA-001b: opening a python file queues the two divergent Proxy session semantics diagnostics
    scheduleProxySessionDiagnostics(document, 'immediate');
    // KSEM-CELL-08: opening a python file queues cellData write-type diagnostics
    scheduleCellDataWriteDiagnostics(document, 'immediate');
    // KBE-PY-032: opening a python file queues RPC return-value diagnostics
    scheduleRpcReturnValueDiagnostics(document, 'immediate');
    // KSEM-STRUCT-04: opening a python file queues FIXED_DICT construction-site diagnostics
    scheduleFixedDictConstructDiagnostics(document, 'immediate');
    // KSEM-STRUCT-05: opening a python file queues def property scalar-assignment diagnostics
    scheduleScalarAssignDiagnostics(document, 'immediate');
    // KSEM-CELL-10: opening a python document queues wrong-key diagnostics (immediate)
    scheduleCellDataWrongKeyDiagnostics(document, 'immediate');
    // KSEM-CELL-12: opening a python document queues callback-entry access diagnostics (immediate)
    scheduleCellDataCallbackDiagnostics(document, 'immediate');
    // KSEM-DATA-06: opening a python document queues spaceData protected-key write diagnostics (immediate)
    scheduleSpaceDataProtectedKeyDiagnostics(document, 'immediate');
  };
  // RUST-149 batch 2: terminal-state teardown for documents, shared by close and workspace folder removal —
  // per-family diagnostics+scheduler, Rust mirror overlay/version ledger, annotation buckets, schema cache — same convention
  // as close (after teardown each face is rebuildable via the existing edit/reopen chains, idempotent and safe).
  const teardownDocumentState = (document: vscode.TextDocument): void => {
    releaseDocument(document);
    diagnosticScheduler.releaseDocument(document);
    // C-19: document close synchronously tears down this rule's diagnostics and consistency scheduler state (follows the document lifecycle)
    defMethodConsistencyDiagnostics.delete(document.uri);
    defMethodConsistencyScheduler.releaseDocument(document);
    // C-17: process-topology collection/scheduler follows the document lifecycle (torn down when a manifest or def closes).
    processTopologyDiagnostics.delete(document.uri);
    processTopologyScheduler.releaseDocument(document);
    // GEN-DEF-1e: user_type contract diagnostics follow the document lifecycle (torn down when the impl file closes).
    userTypeContractDiagnostics.delete(document.uri);
    userTypeContractScheduler.releaseDocument(document);
    // GEN-DEF-1e ④: direction-violation diagnostics follow the document lifecycle (torn down on close).
    propertyDirectionDiagnostics.delete(document.uri);
    propertyDirectionScheduler.releaseDocument(document);
    // IDE-LINT-007: read-only-write diagnostics follow the document lifecycle (torn down on close).
    readOnlyWriteDiagnostics.delete(document.uri);
    readOnlyWriteScheduler.releaseDocument(document);
    // IDE-LINT-009: role-misuse diagnostics follow the document lifecycle (torn down on close).
    roleMisuseDiagnostics.delete(document.uri);
    roleMisuseScheduler.releaseDocument(document);
    // IDE-LINT-010: post-destroy access diagnostics follow the document lifecycle (torn down on close).
    postDestroyDiagnostics.delete(document.uri);
    postDestroyScheduler.releaseDocument(document);
    // KSEM-CELL-08: cellData write-type diagnostics follow the document lifecycle (torn down on close).
    cellDataWriteDiagnostics.delete(document.uri);
    cellDataWriteScheduler.releaseDocument(document);
    // KSEM-CELL-10: cellData wrong-key diagnostics follow the document lifecycle (torn down on close).
    cellDataWrongKeyDiagnostics.delete(document.uri);
    cellDataWrongKeyScheduler.releaseDocument(document);
    // KSEM-CELL-12: callback-entry access diagnostics share the same lifecycle.
    cellDataCallbackDiagnostics.delete(document.uri);
    cellDataCallbackScheduler.releaseDocument(document);
    // KSEM-DATA-06: spaceData protected-key diagnostics follow the document lifecycle (torn down on close).
    spaceDataProtectedKeyDiagnostics.delete(document.uri);
    spaceDataProtectedKeyScheduler.releaseDocument(document);
    // KSEM-STRUCT-04: FIXED_DICT construction-site diagnostics follow the document lifecycle (torn down on close; aligned with
    // the same close face per family; previously the panel kept stale diagnostics of closed documents).
    fixedDictConstructDiagnostics.delete(document.uri);
    fixedDictConstructScheduler.releaseDocument(document);
    // KSEM-STRUCT-05: def property scalar-assignment diagnostics follow the document lifecycle (torn down on close).
    scalarAssignDiagnostics.delete(document.uri);
    scalarAssignScheduler.releaseDocument(document);
    // E-4: retract the Rust-side mirror overlay and version ledger (no accumulation across repeated open/close)
    shadowReleaseCorpusDocument(document);
    // IDE-HOV-011: discard the current file's annotation bucket (unsaved edits vanish on close, back to the disk convention)
    if (isPythonDocument(document)) {
      releaseDocumentReturnAnnotations(
        getWorkspaceRootForDocument(document),
        document.uri.toString()
      );
    }
    // IDE-REV-011: a schema cache hot hit no longer lazily re-reads the input file (invalidation lives on the event face) —
    // closing a dirty def/types/alias document = the document-domain input disappears (disk content and buffer
    // are not necessarily identical), so synchronously tear down the cache entries that consumed that file
    if (isDefDocument(document) || isTypeRegistryFile(document.uri.fsPath)) {
      invalidateDatabaseSchemaCacheForFiles([document.uri.fsPath]);
    }
  };
  const closeWatcher = vscode.workspace.onDidCloseTextDocument(document => {
    teardownDocumentState(document);
  });
  context.subscriptions.push(closeWatcher);
  // publish on open (immediate channel: open/activate/after-root-add share one entry, three isomorphic call sites, no scattered copies)
  const runOpenDocumentDiagnostics = (document: vscode.TextDocument): void => {
    if (isManagedDirSourceDocument(document)) return;
    scheduleEditorRules(document);
    if (isDefDocument(document)) {
      scheduleDefDiagnostics(document, 'immediate');
      scheduleDefMethodConsistencyDiagnostics(document, 'immediate');
      // C-17: def open → topology validation (that def is one of the global inputs).
      scheduleProcessTopologyDiagnostics(document, 'immediate');
    } else if (isEntitiesXmlDocument(document)) {
      scheduleEntitiesDiagnostics(document, 'immediate');
      scheduleProcessTopologyDiagnostics(document, 'immediate');
    } else if (isTypesXmlDocument(document)) {
      // RUST-177: opening types.xml publishes structural-integrity diagnostics (immediate channel)
      scheduleTypesDiagnostics(document, 'immediate');
    } else if (isAliasXmlDocument(document)) {
      // KODE-SYN-003: opening alias.xml publishes structural-integrity diagnostics (immediate channel)
      scheduleAliasDiagnostics(document, 'immediate');
    } else if (isProcessTopologyManifestDocument(document)) {
      // C-17: manifest open → full re-sort (topology is a global input).
      scheduleProcessTopologyDiagnostics(document, 'immediate');
    } else if (isPythonDocument(document)) {
      scheduleReceiverNoneDiagnostics(document, 'immediate');
      scheduleDefMethodConsistencyDiagnostics(document, 'immediate');
    } else if (isStartupScriptDocument(document)) {
      // KBEXP-1: opening a startup-script file publishes startup-parameter diagnostics (immediate channel).
      scheduleStartupScriptDiagnostics(document, 'immediate');
    }
    // batch159: opening a Python file prewarms the entity def directed first parse, so the first hover/CodeLens/
    // signature help no longer pay cold-start latency (failures silent; prewarming is an optimization, not a feature).
    prewarmKbengineIndex(entityMappingManager, document);
  };
  // RUST-149 batch 2: finalize the root-removal diagnostic fan-out teardown — VSCode does not close tabs on root removal,
  // and languageServices on the same event face already dismantles the mapping chains (entityMapping/classIndex/shared
  // index/documentStore snapshots); documents still open carry published diagnostics and scheduler state that are
  // stale semantics (a later edit recomputes with empty mappings = zero output, but within the lingering window they mislead);
  // torn down with the same close convention.
  const rootRemovalWatcher = vscode.workspace.onDidChangeWorkspaceFolders(event => {
    for (const folder of event.removed) {
      const rootPath = folder.uri.fsPath;
      for (const document of vscode.workspace.textDocuments) {
        const fsPath = document.uri.scheme === 'file' ? document.uri.fsPath : '';
        if (fsPath === rootPath || fsPath.startsWith(rootPath + path.sep)) {
          teardownDocumentState(document);
        }
      }
    }
    // A folder added after activation (empty window -> Add Folder to Workspace):
    // its already-open documents never fired onDidOpen under a root, so they
    // get the same activation-time pass (mirror + immediate diagnostics).
    for (const folder of event.added) {
      const rootPath = folder.uri.fsPath;
      for (const document of vscode.workspace.textDocuments) {
        const fsPath = document.uri.scheme === 'file' ? document.uri.fsPath : '';
        if (fsPath === rootPath || fsPath.startsWith(rootPath + path.sep)) {
          if (isManagedDirSourceDocument(document)) {
            teardownDocumentState(document);
            continue;
          }
          shadowMirrorCorpusDocument(document);
          if (diagnosticDocument(document)) runOpenDocumentDiagnostics(document);
        }
      }
    }
  });
  context.subscriptions.push(rootRemovalWatcher);
  const watcher = vscode.workspace.onDidChangeTextDocument(event => {
    if (event.contentChanges?.length === 0) return;
    if (isManagedDirSourceDocument(event.document)) {
      teardownDocumentState(event.document);
      return;
    }
    updateDocumentSnapshot(event.document);
    shadowMirrorCorpusDocument(event.document);
    // IDE-HOV-011: unsaved return-annotation changes enter that file's bucket keyed by document version.
    // 2026-10-28 audit fix: whole-file annotation extraction moves out of the edit-sync path (merged to
    // the latest version, yielded async extraction at macro-task flush, no longer 120ms of sync work inside the edit event).
    if (isPythonDocument(event.document)) {
      queueDocumentReturnAnnotations(getWorkspaceRootForDocument(event.document), {
        fileKey: event.document.uri.toString(),
        version: event.document.version,
        source: () => event.document.getText()
      });
    }
    // PR6 A6-1: consecutive edits go through the queued channel — per URI only the latest-version task is kept, older
    // versions merge on dequeue (coalescedStale), the version token is rechecked before publish at macro-task flush boundaries,
    // and expired results never land in the collection. First-publish semantics unchanged (the compute face is still sync
    // validateDocument/validateEntitiesXmlDocument, only the publish moment deferred by one beat).
    if (isDefDocument(event.document)) {
      scheduleDefDiagnostics(event.document, 'queued');
      scheduleDefMethodConsistencyDiagnostics(event.document, 'queued');
      // C-17: def change → topology validation (that def is one of the global inputs).
      scheduleProcessTopologyDiagnostics(event.document, 'queued');
      // KSEM-CELL-15: def buffer change (including unsaved edits) → re-sort the sibling entity scripts'
      // three cellData diagnostics (the key-universe input changed, published diagnostics refresh with it).
      retriggerCellDataDiagnosticsForDefChange(event.document);
    } else if (isEntitiesXmlDocument(event.document)) {
      scheduleEntitiesDiagnostics(event.document, 'queued');
      // C-17: entities.xml change → topology validation (entity registration info is an input).
      scheduleProcessTopologyDiagnostics(event.document, 'queued');
    } else if (isTypesXmlDocument(event.document)) {
      // RUST-177: types.xml structural-integrity diagnostics (load-order sensitive/ARRAY/FIXED_DICT face)
      scheduleTypesDiagnostics(event.document, 'queued');
    } else if (isAliasXmlDocument(event.document)) {
      // KODE-SYN-003: alias.xml structural-integrity diagnostics (types.xml preload context)
      scheduleAliasDiagnostics(event.document, 'queued');
    } else if (isProcessTopologyManifestDocument(event.document)) {
      // C-17: manifest change → topology validation (full re-sort; topology is a global input).
      scheduleProcessTopologyDiagnostics(event.document, 'queued');
    } else if (isPythonDocument(event.document)) {
      scheduleReceiverNoneDiagnostics(event.document, 'queued');
      // C-19: a Python change fans out two ways — reverse diagnostics (present in Python, absent in def) and forward recompute
      // (missing impl in the owning def document, cleared once the implementation is added manually; index unavailable skips silently)
      scheduleDefMethodConsistencyDiagnostics(event.document, 'queued');
      // GEN-DEF-1e: impl file change → re-sort this file's user_type contract diagnostics
      // (a missing method is generated and the diagnostic clears immediately, no need to wait for a types.xml change).
      scheduleUserTypeContractDiagnostics(event.document, 'queued');
      // GEN-DEF-1e ④: python change → re-sort this file's direction-violation diagnostics (property face)
      schedulePropertyDirectionDiagnostics(event.document, 'queued');
      // IDE-LINT-007: python change → re-sort this file's read-only-write diagnostics
      scheduleReadOnlyWriteDiagnostics(event.document, 'queued');
      // IDE-LINT-009: python change → re-sort this file's role-misuse diagnostics
      scheduleRoleMisuseDiagnostics(event.document, 'queued');
      // IDE-LINT-010: python change → re-sort this file's post-destroy access diagnostics
      schedulePostDestroyDiagnostics(event.document, 'queued');
      // QA-001a: python change → re-sort this file's entity-script base-class face diagnostics
      scheduleEntityScriptBaseClassDiagnostics(event.document, 'queued');
      // QA-001b: python change → re-sort this file's Proxy session semantics diagnostics
      scheduleProxySessionDiagnostics(event.document, 'queued');
      // KSEM-CELL-08: python change → re-sort this file's cellData write-type diagnostics
      scheduleCellDataWriteDiagnostics(event.document, 'queued');
      // KBE-PY-032: python change → re-sort this file's RPC return-value diagnostics
      scheduleRpcReturnValueDiagnostics(event.document, 'queued');
      // KSEM-STRUCT-04: python change → re-sort this file's FIXED_DICT construction-site diagnostics
      scheduleFixedDictConstructDiagnostics(event.document, 'queued');
      // KSEM-STRUCT-05: python change → re-sort this file's def property scalar-assignment diagnostics
      scheduleScalarAssignDiagnostics(event.document, 'queued');
      // KSEM-CELL-10: edit queued recompute (queued)
      scheduleCellDataWrongKeyDiagnostics(event.document, 'queued');
      // KSEM-CELL-12: edit queued recompute (queued)
      scheduleCellDataCallbackDiagnostics(event.document, 'queued');
      // KSEM-DATA-06: python change → re-sort this file's spaceData protected-key diagnostics
      scheduleSpaceDataProtectedKeyDiagnostics(event.document, 'queued');
      const owningDefFile = entityMappingManager.getDefFileForPythonFile(
        event.document.uri.fsPath
      );
      if (owningDefFile) {
        const owningDefDoc = vscode.workspace.textDocuments.find(
          candidate => candidate.uri.fsPath === owningDefFile
        );
        if (owningDefDoc && isDefDocument(owningDefDoc)) {
          scheduleDefMethodConsistencyDiagnostics(owningDefDoc, 'queued');
        }
      }
    } else if (isTypeRegistryFile(event.document.uri.fsPath)) {
      // GEN-DEF-1e: a types.xml/alias.xml change = the user_type contract input changed,
      // re-sort the contract diagnostics of every open impl file.
      rescheduleUserTypeContractForRegistryChange();
      // KSEM-STRUCT-04: types.xml field-set change → FD construction-site diagnostics re-sorted
      rescheduleFixedDictConstructForRegistryChange();
      // KSEM-STRUCT-05: types.xml registry change → scalar-assignment diagnostics re-sorted
      rescheduleScalarAssignForRegistryChange();
      // RUST-177: types.xml registry change → def property Persistent×ENTITYCALL face
      // re-sorted (alias-chain end resolution input changed, all open def documents)
      rescheduleDefForTypesRegistryChange();
    } else if (isStartupScriptDocument(event.document)) {
      // KBEXP-1: startup-script change → re-sort this file's startup-parameter diagnostics (line-level plain-text scan).
      scheduleStartupScriptDiagnostics(event.document, 'queued');
    }
    // IDE-REV-011: a schema cache hot hit no longer lazily re-reads the input file (invalidation lives on the event face) —
    // editing a dirty def/types/alias document synchronously tears down consumed entries (disk-domain changes are already
    // covered by the entityMapping watcher; this covers the document domain)
    if ((event.contentChanges?.length ?? 0) > 0) {
      const editedFsPath = event.document.uri.fsPath;
      if (isDefDocument(event.document)) {
        invalidateDatabaseSchemaCacheForFiles([editedFsPath]);
      } else if (isTypeRegistryFile(editedFsPath)) {
        invalidateDatabaseSchemaCacheForTypeRegistry(editedFsPath);
      }
    }
    if (diagnosticFlushTimer === undefined) {
      diagnosticFlushTimer = setTimeout(() => {
        diagnosticFlushTimer = undefined;
        // IDE-DIA-006: flush is time-sliced per round (heavy batches yield to the host and continue), not awaited —
        // the edit event face does not wait for diagnostics to finish; publish cadence and version guards all live in the scheduler
        void diagnosticScheduler.flushQueued();
        // C-19 consistency pipeline's independent scheduler flushes on the same beat (guard semantics as above)
        void defMethodConsistencyScheduler.flushQueued();
        // GEN-DEF-1e: the user_type contract scheduler flushes on the same beat (guard semantics as above)
        void userTypeContractScheduler.flushQueued();
        // GEN-DEF-1e ④: the direction-violation scheduler flushes on the same beat (guard semantics as above)
        void propertyDirectionScheduler.flushQueued();
        // IDE-LINT-007: the read-only-write scheduler flushes on the same beat (guard semantics as above)
        void readOnlyWriteScheduler.flushQueued();
        // IDE-LINT-009: the role-misuse scheduler flushes on the same beat (guard semantics as above)
        void roleMisuseScheduler.flushQueued();
        // IDE-LINT-010: the post-destroy access scheduler flushes on the same beat (guard semantics as above)
        void postDestroyScheduler.flushQueued();
        // KODE-AUD-001: the process-topology diagnostics scheduler flushes on the same beat — previously the edit event face only
        // called requestQueued without flushing, so queued tasks lingered unpublished and edit-time diagnostics never refreshed
        void processTopologyScheduler.flushQueued();
        // KSEM-CELL-15: the three cellData schedulers flush on the same beat — the python-edit re-sort and
        // the def-change re-sort both only call requestQueued; lingering unpublished meant edit-time/def-change-time
        // the three diagnostics (write-type/wrong-key/callback-entry) never refreshed (same shape as AUD-001).
        void cellDataWriteScheduler.flushQueued();
        void cellDataWrongKeyScheduler.flushQueued();
        void cellDataCallbackScheduler.flushQueued();
        // KSEM-STRUCT-04: the FD construction-site scheduler flushes on the same beat — the python-edit re-sort and
        // the def/types.xml change re-sort both only call requestQueued; lingering unpublished meant edit-time
        // construction-site diagnostics never refreshed (same shape as CELL-15/AUD-001).
        void fixedDictConstructScheduler.flushQueued();
        // KSEM-STRUCT-05: the scalar-assignment scheduler flushes on the same beat (same shape as CELL-15/AUD-001)
        void scalarAssignScheduler.flushQueued();
      }, 0);
    }
    // Python class index input discipline (INDEX-DISCIPLINE-001 ②, persisted state only): edit events
    // only register the document identity (for the query face to resolve and recognize buffers on demand), zero reindexing — reindexing is unified
    // at save/external-write time (the merger lives in languageServices); with layer2 off the index takes no part
    // in jumps; registration would be pure idle background churn, so skip it too.
    if (isPythonMroJumpEnabled() && event.document.languageId === 'python' &&
        (event.contentChanges?.length ?? 0) > 0) {
      void pythonClassIndex.onDocumentChanged(event.document);
    }
  });
  context.subscriptions.push(watcher);
  // IDE-HOV-012: save only replaces that file's annotation bucket (swap buckets from document text purely in memory, no re-reading other files)
  const annotationSaveWatcher = vscode.workspace.onDidSaveTextDocument(document => {
    if (isManagedDirSourceDocument(document)) return;
    if (isPythonDocument(document)) {
      applySavedFileAnnotations(
        getWorkspaceRootForDocument(document),
        document.fileName,
        document.getText()
      );
    }
  });
  context.subscriptions.push(annotationSaveWatcher);
  // IDE-HOV-014: file deletion removes that file's annotation bucket (drop bucket + re-merge purely in memory, zero file reads)
  const annotationDeleteWatcher = vscode.workspace.onDidDeleteFiles(event => {
    for (const uri of event.files) {
      if (uri.fsPath.endsWith('.py')) {
        removeSavedFileAnnotations(getWorkspaceRootForDocument({ fileName: uri.fsPath }), uri.fsPath);
      }
    }
  });
  context.subscriptions.push(annotationDeleteWatcher);
  // IDE-HOV-015: rename migrates annotation sources (old key swapped for the new key in place; .py changed to non-.py counts as removal)
  const annotationRenameWatcher = vscode.workspace.onDidRenameFiles(event => {
    for (const { oldUri, newUri } of event.files) {
      const wasPython = oldUri.fsPath.endsWith('.py');
      if (!wasPython) { continue; }
      if (newUri.fsPath.endsWith('.py')) {
        renameSavedFileAnnotations(
          getWorkspaceRootForDocument({ fileName: oldUri.fsPath }),
          oldUri.fsPath,
          newUri.fsPath
        );
      } else {
        removeSavedFileAnnotations(getWorkspaceRootForDocument({ fileName: oldUri.fsPath }), oldUri.fsPath);
      }
    }
  });
  context.subscriptions.push(annotationRenameWatcher);

  // Keep background snapshots independent of editor diagnostics.

  vscode.workspace.textDocuments.forEach(document => {
    if (isManagedDirSourceDocument(document)) {
      teardownDocumentState(document);
      return;
    }
    shadowMirrorCorpusDocument(document);
  });
  context.subscriptions.push(onFirstDisplay(runOpenDocumentDiagnostics));

  const configWatcher = vscode.workspace.onDidChangeConfiguration(event => {
    if (!event.affectsConfiguration('kbengine')) {
      return;
    }

    // jump log switch changes take effect immediately (no window reload)
    if (event.affectsConfiguration('kbengine.jumpLog')) {
      setJumpLogEnabled(vscode.workspace.getConfiguration('kbengine').get<boolean>('jumpLog', false));
    }

    // annotation-source log switch changes take effect immediately (IDE-REV-037, no window reload)
    if (event.affectsConfiguration('kbengine.annotationLog')) {
      setAnnotationSourceLogEnabled(vscode.workspace.getConfiguration('kbengine').get<boolean>('annotationLog', false));
    }

    // layer2 python-mro (mixin function navigation) switch changes take effect immediately (no window reload)
    if (event.affectsConfiguration('kbengine.python.enableMroJump')) {
      const enabled = vscode.workspace.getConfiguration('kbengine.python').get<boolean>('enableMroJump', true);
      setPythonMroJumpEnabled(enabled);
    }
    // GLOBDATA-001: data dictionary key index switch changes take effect immediately (definition/references read the index fresh before lookup)
    if (event.affectsConfiguration('kbengine.python.enableDataDictIndex')) {
      setPythonDataDictIndexEnabled(
        vscode.workspace.getConfiguration('kbengine.python').get<boolean>('enableDataDictIndex', true)
      );
    }
    // KSEM-DATA-06: spatial data key index switch changes take effect immediately (completion/definition/references read the index fresh before lookup)
    if (event.affectsConfiguration('kbengine.python.enableSpaceDataIndex')) {
      setSpaceDataIndexEnabled(
        vscode.workspace.getConfiguration('kbengine.python').get<boolean>('enableSpaceDataIndex', true)
      );
    }

    // CodeLens feature switches take effect immediately (batch154): the four mirror-chain providers read
    // config on every call; here each just needs its own fire so VS Code re-fetches; the hover face (including
    // serverConfig) reads fresh too, no fire needed
    if (event.affectsConfiguration('kbengine.codeLens')) {
      rpcCodeLensProviderImpl.fireConfigurationChanged();
      callChainController.fireConfigurationChanged();
      eventCodeLensProviderImpl.fireConfigurationChanged();
      propertyCodeLensProviderImpl.fireConfigurationChanged();
      mroChainCodeLensProviderImpl.fireConfigurationChanged();
      entityCreateCodeLensProviderImpl.fireConfigurationChanged();
      typesXmlCodeLensProviderImpl.fireConfigurationChanged();
      userTypeSerializationCodeLensProviderImpl.fireConfigurationChanged();
      engineSpiCodeLensProviderImpl.fireConfigurationChanged();
    }

    // entity-face switch changes take effect immediately (user directive 2026-10-21): the hover/completion/jump providers
    // read config on every call, no fire needed; the RPC mirror chain's receiver segment mirror is a cached face, re-fetch once
    if (event.affectsConfiguration('kbengine.entity')) {
      rpcCodeLensProviderImpl.fireConfigurationChanged();
    }

    if (event.affectsConfiguration('kbengine.python.callChainHints')) {
      callChainController.fireConfigurationChanged();
    }

    if (event.affectsConfiguration('kbengine.assetsRoot') ||
        event.affectsConfiguration('kbengine.python.enableMroJump')) {
      // IDE-SNP-010: an assetsRoot switch = root-set input change — old external-root records are torn down first in a targeted way
      // (the entity/semantics faces keep no queryable old-root results, the SNP-009 route), and generation advances so consumers
      // holding old snapshots judge them stale; enableMroJump is just a switch, no root-set change, no bump and no root teardown
      if (event.affectsConfiguration('kbengine.assetsRoot')) {
        for (const oldRoot of getExternalScanRoots()) {
          entityMappingManager.removeRoot(oldRoot);
        }
        bumpRootConfigGeneration('assetsRoot');
      }
      resetScanRootCache();
      pythonClassIndex.invalidate();
      // AUD-071: an assetsRoot/profile switch = root-set change → full rebuild of the dictionary key index (old external roots no longer contribute)
      dataDictIndex.invalidate();
      watchPythonIndex();
      // IDE-IDX-014: the entity-face external-root watcher trio is rebuilt as a whole group (old roots released, new roots attached)
      entityMappingManager.refreshExternalRootWatchers();
      // IDE-AUD-035: the event-index external-root watcher is rebuilt the same way as a whole group (old roots released, new roots attached)
      sharedWorkspaceIndex.refreshExternalWatchers();
      if (isPythonMroJumpEnabled()) { pythonClassIndex.scheduleBackgroundScan(); }
    }

    // IDE-SNP-010: a runtime-domain config change (table prefix/database connection) → the root config generation advances,
    // and consumers holding old snapshots judge them stale (the re-read values themselves are invalidated by resetDatabaseInterfaceConfigCache below)
    if (event.affectsConfiguration('kbengine.db') ||
        event.affectsConfiguration('kbengine.binPath') ||
        event.affectsConfiguration('kbengine.configPath')) {
      bumpRootConfigGeneration('db-config');
      // IDE-SCH-005: a table prefix/connection config switch → open schema previews and mock documents
      // re-fetch immediately (new table names do not wait for file save; the snapshot face goes stale on the tablePrefix/generation axis)
      databaseSchemaProvider.refresh();
      databaseSimulationProvider.refresh();
    }

    // a binPath/configPath change affects the database connection values read (batch131): only the cache itself is invalidated;
    // whether the diagnostics face recomputes is decided by the diagnostics-related config handling below (A6-2 closure: the old
    // behavior of rescanning everything on any kbengine.* change is abolished; unrelated config changes recompute nothing)
    resetDatabaseInterfaceConfigCache();

    // PR6 A6-4: diagnostics switch toggles clean up/recompute correctly — turning off empties the collection and stops computing,
    // turning it back on forces a recompute of every published document; sub-switch/structure switch changes invalidate published markers then recompute.
    if (event.affectsConfiguration('kbengine.enableDiagnostics')) {
      const enabled = vscode.workspace.getConfiguration('kbengine')
        .get<boolean>('enableDiagnostics', true);
      diagnosticScheduler.setEnabled(enabled, () => diagnostics.clear());
      // C-19: the consistency pipeline shares the master switch gate (off → clear the consistency collection, on → force recompute of published documents)
      defMethodConsistencyScheduler.setEnabled(enabled, () =>
        defMethodConsistencyDiagnostics.clear()
      );
      // C-17: the process-topology pipeline shares the master switch gate (off → clear the topology collection, on → force recompute)
      processTopologyScheduler.setEnabled(enabled, () =>
        processTopologyDiagnostics.clear()
      );
      // GEN-DEF-1e: the user_type contract pipeline shares the master switch gate (off → clear the contract collection, on → force recompute)
      userTypeContractScheduler.setEnabled(enabled, () =>
        userTypeContractDiagnostics.clear()
      );
      // GEN-DEF-1e ④: the direction-violation pipeline shares the master switch gate (off → clear the collection, on → force recompute)
      propertyDirectionScheduler.setEnabled(enabled, () =>
        propertyDirectionDiagnostics.clear()
      );
      // IDE-LINT-007: the read-only-write pipeline shares the master switch gate (off → clear the collection, on → force recompute)
      readOnlyWriteScheduler.setEnabled(enabled, () =>
        readOnlyWriteDiagnostics.clear()
      );
      // IDE-LINT-009: the role-misuse pipeline shares the master switch gate (off → clear the collection, on → force recompute)
      roleMisuseScheduler.setEnabled(enabled, () =>
        roleMisuseDiagnostics.clear()
      );
      // IDE-LINT-010: the post-destroy access pipeline shares the master switch gate (off → clear the collection, on → force recompute)
      postDestroyScheduler.setEnabled(enabled, () =>
        postDestroyDiagnostics.clear()
      );
      // KSEM-CELL-08: the cellData write-type pipeline shares the master switch gate (off → clear the collection, on → force recompute)
      cellDataWriteScheduler.setEnabled(enabled, () =>
        cellDataWriteDiagnostics.clear()
      );
      // KSEM-CELL-10: the cellData wrong-key pipeline shares the master switch gate (off → clear the collection, on → force recompute)
      cellDataWrongKeyScheduler.setEnabled(enabled, () =>
        cellDataWrongKeyDiagnostics.clear()
      );
      // KSEM-CELL-12: the callback-entry access pipeline shares the master switch gate (off → clear the collection, on → force recompute)
      cellDataCallbackScheduler.setEnabled(enabled, () =>
        cellDataCallbackDiagnostics.clear()
      );
    }
    const diagnosticsInputsChanged =
      event.affectsConfiguration('kbengine.enableStructureDiagnostics') ||
      event.affectsConfiguration('kbengine.diagnostics') ||
      event.affectsConfiguration('kbengine.enableDiagnostics') ||
      event.affectsConfiguration('kbengine.receiverNoneDiagnostics') ||
      event.affectsConfiguration('kbengine.attributeNoneDiagnostics') ||
      event.affectsConfiguration('kbengine.propertyDirectionDiagnostics') ||
      event.affectsConfiguration('kbengine.readOnlyWriteDiagnostics') ||
      event.affectsConfiguration('kbengine.roleMisuseDiagnostics') ||
      event.affectsConfiguration('kbengine.postDestroyDiagnostics') ||
      event.affectsConfiguration('kbengine.cellDataWriteDiagnostics') ||
      event.affectsConfiguration('kbengine.cellDataWrongKeyDiagnostics') ||
      event.affectsConfiguration('kbengine.cellDataCallbackDiagnostics') ||
      event.affectsConfiguration('kbengine.startupScriptDiagnostics');
    // C-19: the two def↔Python consistency switches + skeleton body config — any change recomputes open documents.
    const defMethodConsistencyInputsChanged =
      event.affectsConfiguration('kbengine.diagnostics.checkDefMethodMissingInPython') ||
      event.affectsConfiguration('kbengine.diagnostics.checkPythonMethodNotInDef') ||
      event.affectsConfiguration('kbengine.entity.methodStubBody');
    // C-17: a process-topology switch change → the topology scheduler recomputes.
    const processTopologyInputsChanged =
      event.affectsConfiguration('kbengine.diagnostics.checkProcessTopology');
    // GEN-DEF-1e: the user_type contract diagnostics have no independent sub-switch (a broken engine load must always light up),
    // they only recompute with the master enableDiagnostics switch.
    const userTypeContractInputsChanged =
      event.affectsConfiguration('kbengine.enableDiagnostics');
    if ((diagnosticsInputsChanged || defMethodConsistencyInputsChanged || processTopologyInputsChanged) &&
        diagnosticScheduler.isEnabled()) {
      if (event.affectsConfiguration('kbengine.enableStructureDiagnostics') ||
          event.affectsConfiguration('kbengine.diagnostics') ||
          event.affectsConfiguration('kbengine.receiverNoneDiagnostics') ||
          event.affectsConfiguration('kbengine.attributeNoneDiagnostics') ||
          event.affectsConfiguration('kbengine.startupScriptDiagnostics')) {
        diagnosticScheduler.invalidateAll();
      }
      // C-19: a consistency input switch/skeleton body change → the consistency scheduler's input generation bumps, published documents recompute
      if (defMethodConsistencyInputsChanged && defMethodConsistencyScheduler.isEnabled()) {
        defMethodConsistencyScheduler.invalidateAll();
      }
      // C-17: a topology switch change → the topology scheduler's input generation bumps, published documents recompute.
      if (processTopologyInputsChanged && processTopologyScheduler.isEnabled()) {
        processTopologyScheduler.invalidateAll();
      }
      // toggling the receiverNoneDiagnostics switch recomputes immediately (task 1, user directive 2026-10-27):
      // compute reads config fresh every time, invalidates the version marker, then re-invokes open documents.
      vscode.workspace.textDocuments.filter(diagnosticDocument).forEach(doc => {
        if (isDefDocument(doc)) {
          scheduleDefDiagnostics(doc, 'immediate');
          if (defMethodConsistencyInputsChanged) {
            scheduleDefMethodConsistencyDiagnostics(doc, 'immediate');
          }
          if (processTopologyInputsChanged) {
            scheduleProcessTopologyDiagnostics(doc, 'immediate');
          }
        } else if (isEntitiesXmlDocument(doc)) {
          scheduleEntitiesDiagnostics(doc, 'immediate');
          if (processTopologyInputsChanged) {
            scheduleProcessTopologyDiagnostics(doc, 'immediate');
          }
        } else if (isTypesXmlDocument(doc)) {
          // RUST-177: a config switch recomputes the types.xml structural diagnostics face.
          scheduleTypesDiagnostics(doc, 'immediate');
        } else if (isAliasXmlDocument(doc)) {
          // KODE-SYN-003: a config switch recomputes the alias.xml structural diagnostics face.
          scheduleAliasDiagnostics(doc, 'immediate');
        } else if (isProcessTopologyManifestDocument(doc)) {
          if (processTopologyInputsChanged) {
            scheduleProcessTopologyDiagnostics(doc, 'immediate');
          }
        } else if (isPythonDocument(doc)) {
          scheduleReceiverNoneDiagnostics(doc, 'immediate');
          if (defMethodConsistencyInputsChanged) {
            scheduleDefMethodConsistencyDiagnostics(doc, 'immediate');
          }
          if (userTypeContractInputsChanged) {
            scheduleUserTypeContractDiagnostics(doc, 'immediate');
          }
          // GEN-DEF-1e ④: a direction-violation switch change → immediately recompute open python documents
          if (event.affectsConfiguration('kbengine.propertyDirectionDiagnostics')) {
            schedulePropertyDirectionDiagnostics(doc, 'immediate');
          }
          // IDE-LINT-007: a read-only-write switch change → immediately recompute open python documents
          if (event.affectsConfiguration('kbengine.readOnlyWriteDiagnostics')) {
            scheduleReadOnlyWriteDiagnostics(doc, 'immediate');
          }
          // IDE-LINT-009: a role-misuse switch change → immediately recompute open python documents
          if (event.affectsConfiguration('kbengine.roleMisuseDiagnostics')) {
            scheduleRoleMisuseDiagnostics(doc, 'immediate');
          }
          // IDE-LINT-010: a post-destroy access switch change → immediately recompute open python documents
          if (event.affectsConfiguration('kbengine.postDestroyDiagnostics')) {
            schedulePostDestroyDiagnostics(doc, 'immediate');
          }
          // QA-001a: an entity-script base-class face switch change → immediately recompute open python documents
          if (event.affectsConfiguration('kbengine.entityScriptBaseClassDiagnostics')) {
            scheduleEntityScriptBaseClassDiagnostics(doc, 'immediate');
          }
          // QA-001b: a Proxy session semantics switch change → immediately recompute open python documents
          if (event.affectsConfiguration('kbengine.proxySessionSemanticsDiagnostics')) {
            scheduleProxySessionDiagnostics(doc, 'immediate');
          }
          // KSEM-CELL-08: a cellData write-type switch change → immediately recompute open python documents
          if (event.affectsConfiguration('kbengine.cellDataWriteDiagnostics')) {
            scheduleCellDataWriteDiagnostics(doc, 'immediate');
          }
          // KSEM-STRUCT-04: an FD construction-site switch change → immediately recompute open python documents
          if (event.affectsConfiguration('kbengine.fixedDictConstructDiagnostics')) {
            scheduleFixedDictConstructDiagnostics(doc, 'immediate');
          }
          // KSEM-STRUCT-05: a scalar-assignment switch change → immediately recompute open python documents
          if (event.affectsConfiguration('kbengine.scalarAssignDiagnostics')) {
            scheduleScalarAssignDiagnostics(doc, 'immediate');
          }
          // KSEM-CELL-10: a cellData wrong-key switch change → immediately recompute open python documents
          if (event.affectsConfiguration('kbengine.cellDataWrongKeyDiagnostics')) {
            scheduleCellDataWrongKeyDiagnostics(doc, 'immediate');
          }
          // KSEM-CELL-12: a callback-entry access switch change → immediately recompute open python documents
          if (event.affectsConfiguration('kbengine.cellDataCallbackDiagnostics')) {
            scheduleCellDataCallbackDiagnostics(doc, 'immediate');
          }
        } else if (isStartupScriptDocument(doc)) {
          // KBEXP-1: a startup-script diagnostics switch change → immediately recompute open startup scripts (compute
          // reads config fresh every time; off clears, on republishes).
          scheduleStartupScriptDiagnostics(doc, 'immediate');
        }
      });
    }
  });
  context.subscriptions.push(configWatcher);

  // SRC-001 L5: the entity browser tree view and open/refresh commands move to activate/views.ts
  // (pure move, order kept by this call site; entityMappingManager injected via deps,
  // command callbacks reference the shared manager verbatim).
  activateEntityExplorerViews({ context, entityMappingManager });

  // KODE-ARCH-002: database domain assembly (schema open/mock/drift/table preview/schema impact/
  // player data clone and connection profiles) moves wholesale to databaseWiring.ts — pure move, order kept by this
  // call site (positioned after openEntityMethodCommand and before serverManager construction).
  wireDatabase(context, { databaseSchemaProvider });

  // SRC-001 L4: server/debug domain assembly (serverManager/telnet/player data/remote server/
  // debug sessions and targets/server control commands/debug config and py-spy commands/status bar) moves wholesale to
  // activate/serverControls.ts — pure move, order kept by this call site (after wireDatabase
  // and before the build task preview); serverManager/telnetService/telnetWebView/
  // debugConfigManager are returned as shared handles; logging wiring/discovery report/release closures are consumed via
  // the handles (subscriptions push moves over verbatim, teardown ownership unchanged).
  const { serverManager, telnetService, telnetWebView, debugConfigManager } =
    activateServerControls({ context });
  markActivateStage('l4-server-controls');

  // IDE-TSK-001 build task description preview: the active profile → the script compile check task's
  // command/args/cwd/env four elements previewed verbatim (what you see is what runs; from TSK-002 the task
  // list registers with the same description). With no active profile the user is honestly prompted to pick one.
  const previewBuildTaskCommand = vscode.commands.registerCommand(
    'kbengine.build.previewTask',
    () => {
      const profile = resolveActiveProfile(context.workspaceState);
      if (!profile) {
        void vscode.window.showInformationMessage(
          '尚未选择活动 profile:先在 Profiles 里选一套 assets/engine 组合,再预览构建任务'
        );
        return;
      }
      void vscode.window.showInformationMessage(
        formatBuildTaskPreview(buildScriptCheckTaskSpec(profile)),
        { modal: true }
      );
    }
  );
  context.subscriptions.push(previewBuildTaskCommand);

  // IDE-TSK-002 build TaskProvider: the task list (Run Task → kode source) lists
  // a build entry per profile; resolveTask reverses hand-written tasks.json entries; execution goes through
  // ProcessExecution — cancel/stop kills the process tree natively via the VS Code task system
  const buildTaskProvider = new KbengineBuildTaskProvider({
    getProfiles: () => new ProjectProfileStore(context.workspaceState).list()
  });
  context.subscriptions.push(
    vscode.tasks.registerTaskProvider(BUILD_TASK_TYPE, buildTaskProvider)
  );

  // IDE-TSK-004 discover the project's declared Python tests: scan only the selected profile's scripts
  // root (test_*.py / *_test.py recursive); other asset roots and the engine repo (dependency
  // libraries) structurally never enter the list; QuickPick lists files, selecting one opens the source file
  const listPythonTestsCommand = vscode.commands.registerCommand(
    'kbengine.tests.list',
    () => {
      const profile = resolveActiveProfile(context.workspaceState);
      if (!profile) {
        void vscode.window.showInformationMessage(
          '尚未选择活动 profile:先在 Profiles 里选一套 assets/engine 组合,再列出 Python 测试'
        );
        return;
      }
      showPythonTestList(profile, {
        pick: items =>
          Promise.resolve(
            vscode.window.showQuickPick(items, {
              placeHolder: `${items.length} 个测试文件(范围:所选 profile 的 scripts 根)`
            })
          ),
        open: absolutePath => {
          void vscode.window.showTextDocument(vscode.Uri.file(absolutePath));
        },
        notify: message => {
          void vscode.window.showInformationMessage(message);
        }
      });
      // the list face doubles as the discovery face: it refreshes the testing panel tree along the way (after a profile or file change,
      // running the command once syncs; refreshHandler is still a proposed API in 1.64, not used)
      refreshPythonTestItems();
    }
  );
  context.subscriptions.push(listPythonTestsCommand);

  // IDE-SDK-001/002 single-entity messageTable: preview (markdown view) and JSON export
  // share one build face — def sourcing uses the same scanRoots/loader formula as the index scan;
  // a missing declaration (build returns null) prompts clearly in both commands alike — no empty preview shown, no empty file written.
  // the build main path goes through the Rust core (buildMessageTableInRust, text passed verbatim); when Rust is unavailable
  // (no gate/serverPath/call failure) it falls back to the pure TS implementation — same shape as clientSdkGenerator's
  // main path/fallback face split.
  // IDE-AUD-060: the type registry plugs in by "selected root" — the full types.xml text of the root owning the entity
  // (custom aliases like MY_INT→UINT32) is fed to both build routes, so method parameters no longer misreport
  // unknown-arg-type; the entitydefAliasID engine setting honestly drives the aliasID switch.
  const scanRoots = getIndexScanRoots();
  const readEntityTypesXml = (entityName: string): string | null => {
    const loader = createDefinitionSemanticsLoader(scanRoots);
    if (!loader) {
      return null;
    }
    const raw = loader.loadLocalRaw(entityName, 'entity');
    if (!raw) {
      return null;
    }
    // the root owning an entity = the most specific scan root containing the def file path (prefix match; nested roots pick the longest).
    // same convention as the loader's originRootOf, guaranteeing types.xml and def resolve under the same root.
    const entityRoot = scanRoots
      .filter(candidate => raw.filePath === candidate || raw.filePath.startsWith(`${candidate}${path.sep}`))
      .sort((left, right) => right.length - left.length)[0];
    if (!entityRoot) {
      return null;
    }
    const layout = getDefinitionWorkspaceLayout(entityRoot);
    if (!layout.typesXmlPath) {
      return null;
    }
    // shared snapshot: open dirty buffers first (unsaved alias changes enter the registry immediately), disk backfill for the unopened
    const content = readSharedFileSnapshot(layout.typesXmlPath)?.content ?? null;
    return content !== null && content.length > 0 ? content : null;
  };
  const readAliasIdEnabled = (): boolean => {
    // entitydefAliasID is a global engine switch (bare key in kbengine_defaults.xml, off by default);
    // Missing config tree (no engine defaults / parse failure) or a non-true value is handled as false.
    try {
      const merged = buildMergedConfigTree().merged;
      const aliasNode = merged?.children.find(child => child.name === 'entitydefAliasID');
      if (!aliasNode) {
        return false;
      }
      const value = aliasNode.text.trim().toLowerCase();
      return value === '1' || value === 'true';
    } catch {
      return false;
    }
  };
  const buildEntityMessageTable = async (entityName: string): Promise<MessageTable | null> => {
    // The alias switch reads the core config consumption cache (KODE-CFG-009), ensuring it is fresh first
    await ensureConfigResolved().catch(() => {});
    const loader = createDefinitionSemanticsLoader(scanRoots);
    if (!loader) {
      return null;
    }
    return buildEntityMessageTableShared(entityName, {
      loadDefRaw: (name, kind) => loader.loadLocalRaw(name, kind),
      loadDef: (name, kind) => loader.loadLocal(name, kind)
    }, {
      readEntityTypesXml,
      readAliasIdEnabled
    });
  };
  const entityMessageTableDeps = {
    listEntityNames: () => entityMappingManager.getAllMappings().map(mapping => mapping.name),
    pick: (items: string[]) =>
      Promise.resolve(
        vscode.window.showQuickPick(items, {
          placeHolder: `${items.length} 个实体(选择实体的 messageTable)`
        })
      ),
    notifyWarning: (message: string) => {
      void vscode.window.showWarningMessage(message);
    },
    notifyInformation: (message: string) => {
      void vscode.window.showInformationMessage(message);
    }
  };
  const previewMessageTableCommand = vscode.commands.registerCommand(
    'kbengine.messagetable.preview',
    async () => {
      await entityMappingManager.waitForInitialScan();
      await showEntityMessageTablePreview({
        ...entityMessageTableDeps,
        buildTableMarkdown: async entityName => {
          const table = await buildEntityMessageTable(entityName);
          return table === null ? null : renderMessageTableMarkdown(table);
        },
        show: async markdown => {
          const document = await vscode.workspace.openTextDocument({
            content: markdown,
            language: 'markdown'
          });
          await vscode.window.showTextDocument(document, { preview: true });
        }
      });
    }
  );
  context.subscriptions.push(previewMessageTableCommand);

  // IDE-SDK-002 message table JSON export:renderMessageTableJson's existing surface (preserved
  // method segment/utype/alias config/issue list); canceling the save dialog creates no file
  const exportMessageTableCommand = vscode.commands.registerCommand(
    'kbengine.messagetable.export',
    async () => {
      await entityMappingManager.waitForInitialScan();
      await exportEntityMessageTable({
        ...entityMessageTableDeps,
        buildTableJson: async entityName => {
          const table = await buildEntityMessageTable(entityName);
          return table === null ? null : renderMessageTableJson(table);
        },
        chooseSavePath: defaultFileName =>
          Promise.resolve(
            vscode.window.showSaveDialog({
              defaultUri: vscode.Uri.file(defaultFileName),
              filters: { JSON: ['json'] }
            })
          ).then(uri => uri?.fsPath),
        writeFile: async (savePath, content) => {
          await vscode.workspace.fs.writeFile(
            vscode.Uri.file(savePath),
            new TextEncoder().encode(content)
          );
        }
      });
    }
  );
  context.subscriptions.push(exportMessageTableCommand);

  // IDE-TSK-005 test panel:TSK-004's discovery surface becomes a TestController tree (file->
  // cases, case entries range=the line/column at discovery time — pass/fail map to source positions);
  // Run tier runs <interpreter> -m pytest per entry (cancel = intercepted before the next hop dispatch, acceptance: canceled
  // does not continue to the next test); an inactive profile tree is cleared. Test API surface = baseline
  // (1.59+)+appendOutput(1.61),engines accordingly ^1.61.0.
  const testController = vscode.tests.createTestController('kbengine-python-tests', 'KBEngine Python 测试');
  const testRunTargets = new Map<string, { file: string; caseName?: string; item: vscode.TestItem }>();
  const refreshPythonTestItems = (): void => {
    testController.items.replace([]);
    testRunTargets.clear();
    const profile = resolveActiveProfile(context.workspaceState);
    if (!profile) {
      return;
    }
    const result = discoverProjectPythonTests(profile);
    // TSK-006:the discovery surface re-captures the task context too (the only explicit entry for changing roots)
    void context.workspaceState.update(TEST_TASK_CONTEXT_STORAGE_KEY, JSON.stringify(captureTaskRunContext(profile)));
    for (const file of result.files) {
      const absolutePath = path.join(result.scriptsRoot, file.relativePath);
      const fileItem = testController.createTestItem(
        file.relativePath,
        file.relativePath,
        vscode.Uri.file(absolutePath)
      );
      testRunTargets.set(file.relativePath, { file: absolutePath, item: fileItem });
      for (const testCase of file.cases) {
        const caseId = `${file.relativePath}::${testCase.className ? `${testCase.className}.` : ''}${testCase.name}`;
        const item = testController.createTestItem(caseId, testCase.name, vscode.Uri.file(absolutePath));
        item.range = new vscode.Range(
          testCase.line - 1,
          testCase.column,
          testCase.line - 1,
          testCase.column + testCase.name.length
        );
        fileItem.children.add(item);
        testRunTargets.set(caseId, {
          file: absolutePath,
          caseName: testCase.className ? `${testCase.className}::${testCase.name}` : testCase.name,
          item
        });
      }
      testController.items.add(fileItem);
    }
  };
  refreshPythonTestItems();
  testController.createRunProfile(
    '运行',
    vscode.TestRunProfileKind.Run,
    async (request, token) => {
      // TSK-006:reruns pin the task context saved in workspaceState (captured on first run,
      // re-captured by kbengine.tests.list); active profile drift only warns, no root change
      const pinnedJson = context.workspaceState.get<string>(TEST_TASK_CONTEXT_STORAGE_KEY);
      const prepared = prepareTestRun(resolveActiveProfile(context.workspaceState), pinnedJson, {
        exists: candidate => fs.existsSync(candidate)
      });
      if (prepared.outcome === 'refuse') {
        void vscode.window.showWarningMessage(prepared.message);
        return;
      }
      const runContext = prepared.context;
      if (pinnedJson === undefined) {
        // First run: store the captured context; later reruns all pin it
        void context.workspaceState.update(TEST_TASK_CONTEXT_STORAGE_KEY, JSON.stringify(runContext));
      }
      if (prepared.notes.length > 0) {
        void vscode.window.showInformationMessage(prepared.notes.join(';'));
      }
      const interpreterPath = runContext.interpreterPath ?? 'python3';
      // Request entries: empty include = all; file entries expand to per-case (single-test execution semantics)
      const targets: Array<{ id: string; file: string; caseName?: string }> = [];
      const pushTarget = (item: vscode.TestItem): void => {
        const target = testRunTargets.get(item.id);
        if (target) {
          targets.push({ id: item.id, file: target.file, caseName: target.caseName });
        }
        item.children.forEach(child => pushTarget(child));
      };
      if (request.include && request.include.length > 0) {
        request.include.forEach(item => pushTarget(item));
      } else {
        testController.items.forEach(item => pushTarget(item));
      }
      if (targets.length === 0) {
        return;
      }
      const run = testController.createTestRun(request);
      let cancelled = false;
      token.onCancellationRequested(() => {
        cancelled = true;
      });
      const entries = await runPythonTests(
        {
          interpreterPath,
          cwd: taskContextScriptsRoot(runContext),
          items: targets
        },
        { exec: spawnTestProcess, isCancelled: () => cancelled }
      );
      const entriesById = new Map(entries.map(entry => [entry.id, entry]));
      for (const target of targets) {
        const registered = testRunTargets.get(target.id);
        if (!registered) {
          continue;
        }
        const entry = entriesById.get(target.id);
        if (!entry) {
          // Canceled before running: the panel marks it skipped truthfully, not as passed
          run.skipped(registered.item);
          continue;
        }
        run.appendOutput(entry.output, undefined, registered.item);
        if (entry.outcome === 'passed') {
          run.passed(registered.item);
        } else if (entry.outcome === 'skipped') {
          run.skipped(registered.item);
        } else {
          run.failed(registered.item, new vscode.TestMessage(entry.message ?? entry.outcome));
        }
      }
      // R2-F19: the node body's true results are booked (passed nodes still marked passed), but the process exit
      // nonzero/killed by signal/missing interpreter are no longer dropped — reported as session errors + stderr,
      // the whole run never pretends success. Nonzero exits of failed/error nodes are already explained by the node, not duplicated.
      const sessionFailures = selectSessionFailures(entries);
      if (sessionFailures.length > 0) {
        run.appendOutput(`${buildPythonTestSessionReport(sessionFailures)}\n`);
        const causes = sessionFailures
          .map(entry => `${entry.id}: ${describePythonTestExecIssue(entry.exec!)}`)
          .join('; ');
        void vscode.window.showErrorMessage(`测试会话失败(节点结果仍如实保留): ${causes};详见测试输出面板`);
      }
      run.end();
    },
    true
  );
  context.subscriptions.push(testController);

  // IDE-CHANGE-004: run the regressions mapped to the RPC at the cursor
  // through the same TestController face (TSK-004..006 reuse: pinned task
  // context, per-case pytest spawn, Testing-view results). The mapping is
  // project-declared (`scripts/rpc_tests.json` in the owning assets root);
  // the command never invents cases. Failures carry a jumpable location
  // (first --tb=line frame); a missing mapping or entry says so instead of
  // guessing.
  const runRpcRegressionsCommand = vscode.commands.registerCommand(
    'kbengine.rpc.runRegressions',
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage(vscode.l10n.t('No active editor'));
        return;
      }
      // Mapping file candidates: the assets root owning the document first,
      // then the workspace folder root (single-root projects).
      const candidates = rpcMappingCandidatesForFile(editor.document.fileName);
      const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
      const defaultCandidate = folder
        ? `${folder.uri.fsPath.replace(/\\/g, '/')}/scripts/rpc_tests.json`
        : '';
      const ordered = candidates.includes(defaultCandidate)
        ? candidates
        : [...candidates, defaultCandidate];
      const existing = ordered.find(candidate => candidate !== '' && fs.existsSync(candidate));
      if (!existing) {
        void vscode.window.showInformationMessage(vscode.l10n.t(
          'No RPC-to-test mapping found (expected {path})',
          { path: ordered[0] ?? defaultCandidate }
        ));
        return;
      }
      const parsed = parseRpcTestMapping(fs.readFileSync(existing, 'utf8'));
      if (!parsed.ok) {
        void vscode.window.showErrorMessage(vscode.l10n.t(
          'Invalid RPC test mapping ({path}): {error}',
          { path: existing, error: parsed.error }
        ));
        return;
      }
      const wordRange = editor.document.getWordRangeAtPosition(editor.selection.active);
      const rpcName = wordRange ? editor.document.getText(wordRange) : '';
      if (rpcName === '') {
        void vscode.window.showInformationMessage(vscode.l10n.t('No RPC name at the cursor'));
        return;
      }
      // Entity qualification: def/py files carry the entity name as the
      // basename (`Avatar.def` / `Avatar.py` -> `Avatar.reqPos` beats `reqPos`).
      const entityName = path.basename(editor.document.fileName).replace(/\.(def|py)$/i, '');
      const targets = resolveRpcRegressionTargets(parsed.rpcs, rpcName, entityName);
      if (targets === null || targets.length === 0) {
        void vscode.window.showInformationMessage(vscode.l10n.t(
          'No test cases mapped for RPC {rpc} in {path}',
          { rpc: rpcName, path: existing }
        ));
        return;
      }

      const pinnedJson = context.workspaceState.get<string>(TEST_TASK_CONTEXT_STORAGE_KEY);
      const prepared = prepareTestRun(resolveActiveProfile(context.workspaceState), pinnedJson, {
        exists: candidate => fs.existsSync(candidate)
      });
      if (prepared.outcome === 'refuse') {
        void vscode.window.showWarningMessage(prepared.message);
        return;
      }
      const runContext = prepared.context;
      const cwd = taskContextScriptsRoot(runContext);
      const interpreterPath = runContext.interpreterPath ?? 'python3';

      // TestItems: reuse discovered tree items when the mapping points into
      // the discovery tree; undeclared cases get ad-hoc items under one
      // synthetic root so the results still surface in the Testing view.
      const rootId = 'kbengine-rpc-regressions';
      let rootItem = testController.items.get(rootId);
      if (!rootItem) {
        rootItem = testController.createTestItem(rootId, vscode.l10n.t('RPC regressions'));
        testController.items.add(rootItem);
      }
      const itemsById = new Map<string, vscode.TestItem>();
      for (const target of targets) {
        let item: vscode.TestItem | undefined;
        for (const discovered of testRunTargets.values()) {
          if (matchesDiscoveredTarget(discovered, target)) {
            item = discovered.item;
            break;
          }
        }
        if (!item) {
          const child = rootItem.children.get(target.nodeId)
            ?? testController.createTestItem(target.nodeId, target.nodeId, vscode.Uri.file(resolveMappedCasePath(cwd, target.file)));
          if (!rootItem.children.get(target.nodeId)) {
            rootItem.children.add(child);
          }
          item = child;
        }
        itemsById.set(target.nodeId, item);
      }

      const run = testController.createTestRun(new vscode.TestRunRequest());
      const items = targets.map(target => ({
        id: target.nodeId,
        file: target.file,
        caseName: target.caseName
      }));
      const entries = await runPythonTests(
        { interpreterPath, cwd, items },
        { exec: spawnTestProcess, isCancelled: () => false }
      );
      const entriesById = new Map(entries.map(entry => [entry.id, entry]));
      for (const target of targets) {
        const item = itemsById.get(target.nodeId)!;
        const entry = entriesById.get(target.nodeId);
        if (!entry) {
          run.skipped(item);
          continue;
        }
        run.appendOutput(entry.output, undefined, item);
        if (entry.outcome === 'passed') {
          run.passed(item);
          continue;
        }
        if (entry.outcome === 'skipped') {
          run.skipped(item);
          continue;
        }
        const message = new vscode.TestMessage(entry.message ?? entry.outcome);
        // Jumpable failure: the first --tb=line frame is this case's location
        // (the runner spawns one pytest process per case, so the frame is
        // unambiguous).
        const failureLocation = extractPytestFailureLocation(entry.output);
        if (failureLocation) {
          message.location = new vscode.Location(
            vscode.Uri.file(resolveMappedCasePath(cwd, failureLocation.file)),
            new vscode.Range(failureLocation.line - 1, 0, failureLocation.line - 1, 0)
          );
        }
        run.failed(item, message);
      }
      const sessionFailures = selectSessionFailures(entries);
      if (sessionFailures.length > 0) {
        run.appendOutput(`${buildPythonTestSessionReport(sessionFailures)}\n`);
        const causes = sessionFailures
          .map(entry => `${entry.id}: ${describePythonTestExecIssue(entry.exec!)}`)
          .join('; ');
        void vscode.window.showErrorMessage(`测试会话失败(节点结果仍如实保留): ${causes};详见测试输出面板`);
      }
      run.end();
    }
  );
  context.subscriptions.push(runRpcRegressionsCommand);

  // SRC-001 L5:HTTP quick request service and commands move to activate/views.ts (pure move);
  // httpRequestService/quickActionManagerRef/httpRequestChannel are returned to
  // quickAction assembly, transient-edit hot-reload logs and other downstream consumers.
  const { httpRequestService, quickActionManagerRef, httpRequestChannel } =
    activateHttpRequestViews({ context });

  // Log collector/viewer/LogHub and language service panel wiring (home in ./loggingWiring,KODE-ARCH-002 pure move);
  // indexScheduler injected for the performance panel to take index scheduler snapshots (RUST-220)
  const { logCollector, logViewer, logHub } = wireLogging(context, serverManager, indexScheduler);

  // Raw log ERROR scan (inventory G6):scan ERROR/CRITICAL lines in offline aggregated log files;
  // Rescans rerun over the previous batch's files, no dialog;RUST-222 progress + cancel wrapper
  const logErrorScanView = new LogErrorScanView(context, previous =>
    scanRawLogErrorsWithProgress(
      previous.files.map(file => file.uri),
      realLogErrorScanDeps
    ).then(({ report }) => report)
  );
  const scanRawLogErrorsCommand = vscode.commands.registerCommand(
    'kbengine.logs.scanErrors',
    () => runLogErrorScanCommand(logErrorScanView)
  );
  context.subscriptions.push(scanRawLogErrorsCommand);

  // SRC-001 L5:final config composite view (content provider/open/manual commands) moves
  // to activate/views.ts (pure move);openFinalConfig serves the activation-tail default-on command,
  // finalConfigProvider serves the persistent tree and linked watcher consumers;
  // showFinalConfigGui serves the activation-tail command to take the GUI surface per the finalConfigView setting.
  const { openFinalConfig, finalConfigProvider, showFinalConfigGui } =
    activateFinalConfigViews({ context });

  // SRC-001 L5:file history/scope history tree views, version virtual document provider and six commands move
  // to activate/views.ts (pure move, query gate/toggle gate follow the domain, assembly order kept by this call site).
  activateGitHistoryViews({ context });

  // SRC-001 L5:final config persistent tree + kbengine*.xml linked watcher move
  // to activate/views.ts (pure move;call site stays after the stub-regeneration watcher,
  // the activation-period watcher creation order contract is unchanged;watcher census follows the move, see
  // provider-data-sources §5)。
  activateFinalConfigTreeViews({ context, finalConfigProvider });
  markActivateStage('l5-views');

  // SRC-001 L9:console layer (machined discovery shared-chain hub, live log tail,
  // component status panel) moves to activate/console.ts (pure move, assembly order kept by this call site);
  // The region depends only on context; the registration surface pushes straight into context.subscriptions.
  activateConsole({ context });

  // SRC-001 L8:monitoring/panel layer (monitoring panel collector+webview, runtime query
  // profile/spaces/runtimeQuery, exception-source/compatibility/workbench commands, BG-WARM background
  // warmup controller and dependency/entity-flow panel/python call-graph commands) moves to activate/monitoring.ts
  // (pure move, assembly order kept by this call site);entityMappingManager,indexScheduler
  // (coreServices L1)/sharedWorkspaceIndex(languageServices L2) injected via deps;
  // Panel instances and the region create their own outputChannel, returned to the composition root for deactivate to close out dispose.
  const { monitoringCollector, monitoringWebView, watcherTreeWebView, networkProfileWebView, eventProfileWebView, cProfileWebView, dependencyWebView, flowWebView, outputChannel } = activateMonitoring({
    context,
    entityMappingManager,
    indexScheduler,
    sharedWorkspaceIndex,
    pythonClassIndex
  });


  // Auto hot reload (inventory G5):file save/watch → trigger quick action by name. Gate off by default
  // to prevent misfires;the unattended channel skips the confirmation dialog, and an unfindable name only logs to OUTPUT without a popup.
  // IDE-REV-021:every send is booked in the two-dimensional ledger of "rootId x targetId"——targetId =
  // the service instance target resolved by the action (the registered action's resolved target;@script: take directly the embedded
  // path;@http:debug/settings sources align tree data by index, mismatches are honestly not booked),rootId =
  // the workspace scan root the file belongs to;an action completed without a receipt is still only logged as sent-unverified, never as
  // success — sends to different instances of the same file each get their own entry, and switching targets never reuses the previous target's state.
  // IDE-HOT-100:ledger booking immediately refreshes the presentation surface (corner badge/status dot follow the receipt, no waiting for the next
  // save);the presentation provider is built later, so this holds a forward reference
  const hotReloadStateViewRefresh: { refresh?: () => void } = {};
  // HOT-VER:forward reference to the version ledger——booking receipts/sampling changes → resample the version and re-render the status bar
  const hotReloadVersionRefresh: { refresh?: (forceRender?: boolean) => void } = {};
  // SRC-001 L5:quick action tree view and four commands move to activate/views.ts (pure move);
  // The call site is after the hotReloadVersionRefresh declaration——the command callback's original text references that forward
  // reference holder, sharing the same object;quickActionManager is returned for hot-reload auto-trigger/
  // monitoring/transient-edit hot reload/activation-tail scan consumers.
  const { quickActionManager } = activateQuickActionTreeViews({
    context,
    httpRequestService,
    quickActionManagerRef,
    hotReloadVersionRefresh
  });
  // SRC-001 L6:hot reload domain (state machine/ledger/version ledger/channel quick-switch/presentation surface/transient edit
  // hot update) moves to activate/hotReload.ts (pure move, assembly order kept by this call site);
  // The two forward-reference holders declared by the composition root come in via deps, and the module writes back through `.refresh =`
  // the shared object;quickActionManager (handle returned at views L5)/httpRequestChannel (views
  // Q1)/fileChangeMetaResolver(languageServices L2) injected via deps;
  // fileChangeRouter is returned to the rust file-change consumer wiring.
  const { fileChangeRouter, pipelineQueue } = activateHotReload({
    context,
    quickActionManager,
    hotReloadStateViewRefresh,
    hotReloadVersionRefresh,
    httpRequestChannel,
    fileChangeMetaResolver,
    // RUST-403:shared fingerprint stats (types.xml dependency-traversal hit counts go into the same ledger)
    fingerprintStats
  });

  // SRC-001 L7:generator/project layer (Python ecosystem wiring/stub export,debug.json bootstrap and
  // managed-directory watcher, code generator/project wizard, client SDK generation, profile-switch landing
  // index input) moves to activate/generators.ts (pure move, assembly order kept by this call site);
  // entityMappingManager(coreServices)/quickActionManager(views L5)/
  // pythonClassIndex、watchPythonIndex(languageServices L2)/
  // pythonDocumentSelector(infrastructure) injected via deps (isPythonMroJumpEnabled
  // is a pure module import, referenced directly within the module);codeGenerator is returned to the composition root for deactivate
  // to close out dispose.
  const { codeGenerator } = activateGenerators({
    context,
    entityMappingManager,
    quickActionManager,
    pythonClassIndex,
    pythonDocumentSelector,
    watchPythonIndex,
    prepareConfigTypeStubs
  });
  // SRC-001 L10:utility command layer (.def static-analysis suggestions, semantic doctor, symbol reference graph,
  // snippet generation, discovery report, extension identity, dual-activation warning, reproduction summary, service status, profile
  // health, interpreter status bar and selection, ruff lint/install and other 10+ standalone commands) move
  // to activate/utilityCommands.ts (pure move, assembly order kept by this call site);
  // entityMappingManager、indexScheduler(coreServices L1)/serverManager
  // (serverControls L4) injected via deps; the region has no backward consumer.
  activateUtilityCommands({
    context,
    entityMappingManager,
    serverManager,
    indexScheduler,
    // KODE-SYN-006:the .def format provider's document selector (same source as the other .def language services)
    defDocumentSelector,
    // RW-REFS-001:the data-dictionary key index singleton is handed to the read/write grouped commands (same source as the reference provider)
    dataDictIndex,
    // INDEX-DISCIPLINE-001:status bar tooltip input-discipline observation lines (pending merge + syntax gate)
    indexDisciplineStats: () => ({
      coalescerPending: indexEventCoalescer.getPendingCount(),
      syntaxGateSkipped: pythonClassIndex.getSyntaxGateSkippedCount()
    })
  });
  markActivateStage('l5-tools');

  // Automatic config display is opt-in and requires resolvable engine defaults.
  if (vscode.workspace.getConfiguration('kbengine').get<boolean>('showFinalConfigOnOpen', false)) {
    if (finalConfigViewPreference() === 'text') {
      void openFinalConfig(true);
    } else {
      void showFinalConfigGui();
    }
  }

  // Clean up resources
  context.subscriptions.push({
    dispose: async () => {
      telnetService.dispose();
      telnetWebView.dispose();
      // KR-AUD-57:serverManager.dispose is called only once (await)——the original site had an extra
      // bare call (promise discarded), so the process-table cleanup ran twice
      await serverManager.dispose();
      logHub.dispose();
      logCollector.dispose();
      logViewer.dispose();
      debugConfigManager.dispose();
      monitoringWebView.dispose();
      watcherTreeWebView.dispose();
      networkProfileWebView.dispose();
      eventProfileWebView.dispose();
      cProfileWebView.dispose();
      monitoringCollector.dispose();
      entityMappingManager.dispose();
      dependencyWebView.dispose();
      flowWebView.dispose();
      codeGenerator.dispose();
      outputChannel.dispose();
    }
  });

  // End of the activate synchronous body:entering the probe surface after persisting the section table (assembly is fully done,
  // from here on only the activate return value is constructed).
  markActivateStage('end');
  flushActivateProfile();

  // P0-4b/4c audit reopen (2026-10-28) acceptance surface:the activate return value is the live probe API——
  // 1.probeHover:request-level hover cancel path, going through the same KBEngineHoverProvider as the registered provider
  //    instance, caller token canceled via a cancelAfterMs timer (true request-level cancel semantics, no longer
  //    burst-responsiveness approximation);2.pendingWork:residual task gauge, aggregating diagnostics queued/in-flight, edit path
  //    debounce annotations, index tasks, schema cold builds — in-flight counts across the four background surfaces. via
  //    vscode.extensions.getExtension(...).exports consumption;no command-palette entry, no registration behavior change.
  const previewOf = (item: unknown): string => {
    if (item === null || item === undefined) { return ''; }
    if (typeof item === 'string') { return item; }
    const value = (item as { value?: unknown }).value;
    return value === undefined ? String(item) : String(value);
  };
  return {
    /**
     * §11.3 registration port for non-py bypass rust consumers (public API):by extension/path prefix
     * registration wires up `$/kode/fileChanged` → existing LSP stdio (KodeCoreGate);registering no
     * consumer = log only, no delivery (design §11.2 default semantics).Returns an unsubscribe port.
     */
    registerFileChangeConsumer: (selectors: {
      readonly id?: string;
      readonly extensions?: readonly string[];
      readonly pathPrefixes?: readonly string[];
    }): { dispose(): void } =>
      registerRustFileChangeConsumer(fileChangeRouter, kodeCoreGate, selectors),
    probeHover: async (
      target: { file: string; line: number; character: number },
      cancelAfterMs?: number,
      preCancel?: boolean
    ) => {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target.file));
      const canceller = new vscode.CancellationTokenSource();
      let cancelled = false;
      if (preCancel) {
        // Pre-cancel surface:the request enters the provider with an already-canceled token (when the user types quickly/loses focus
        // VS Code hands the provider its real semantics)——the entry guard should return empty with zero work.
        cancelled = true;
        canceller.cancel();
      }
      const timer = cancelAfterMs === undefined ? undefined : setTimeout(() => {
        cancelled = true;
        canceller.cancel();
      }, cancelAfterMs);
      const startedAt = Date.now();
      try {
        const hover = await kbengineHoverImpl.provideHover(
          document,
          new vscode.Position(target.line, target.character),
          canceller.token
        );
        return {
          elapsedMs: Date.now() - startedAt,
          cancelled,
          returnedHover: hover !== null && hover !== undefined,
          preview: previewOf(hover?.contents?.[0]).slice(0, 120)
        };
      } finally {
        if (timer !== undefined) { clearTimeout(timer); }
        canceller.dispose();
      }
    },
    // IDE-REV-033:def-jump deterministic in-flight cancel probe——same structure as the REV-032 hover probe,
    // but goes through PythonDefinitionProvider.provideDefinition (navigation surface; must not use hover or
    // pre-cancel instead):gate-internal token kill = canceled after start, before completion;kill settledBeforeCancel
    // and freeze immediately,false is the structural proof of "no late result published".
    probeDefinitionGatedCancel: async (target: { file: string; line: number; character: number }) => {
      let markEntered!: () => void;
      let releaseGate!: () => void;
      const enteredSignal = new Promise<void>(resolve => { markEntered = resolve; });
      const release = new Promise<void>(resolve => { releaseGate = resolve; });
      setDefinitionInFlightGateForTests(() => {
        markEntered();
        return release.then(() => { setDefinitionInFlightGateForTests(null); });
      });
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target.file));
      const canceller = new vscode.CancellationTokenSource();
      const startedAt = Date.now();
      let gateEnteredAtMs = -1;
      const definitionPromise = pythonDefinitionImpl.provideDefinition(
        document,
        new vscode.Position(target.line, target.character),
        canceller.token
      );
      let definitionSettled = false;
      void Promise.resolve(definitionPromise).then(() => { definitionSettled = true; }, () => { definitionSettled = true; });
      await enteredSignal;
      gateEnteredAtMs = Date.now() - startedAt;
      // Deterministic in-flight kill:the request is in-flight right now (started, not completed)
      canceller.cancel();
      const cancelledAtMs = Date.now() - startedAt;
      // Freeze immediately after the kill:results settling from this point on are normal (release closure);the frozen value is the "before completion" proof
      const settledBeforeCancel = definitionSettled;
      releaseGate();
      const definition = await Promise.resolve(definitionPromise);
      const elapsedMs = Date.now() - startedAt;
      canceller.dispose();
      return {
        gateEnteredAtMs,
        cancelledAtMs,
        settledBeforeCancel,
        elapsedMs,
        cancelled: true,
        returnedDefinition: definition !== null && definition !== undefined,
        location: definition
          ? (Array.isArray(definition) ? definition[0] : definition)?.uri?.toString() ?? null
          : null
      };
    },
    // IDE-AUD-016 (F14/IDE-REV-033 deep review):cancel probe after def dependency-chain dispatch——with
    // probeDefinitionGatedCancel (entry gate, proving "zero work after entering the provider on cancel")
    // complementary:this gate runs after the layer-1 entity-def method probe returns (the real def dependency chain has dispatched:targeted
    // glob/parse/index-parse executed and returned),cancel landing in this window = "after real work has started
    // aborted".Request-owned IO is recorded as the diff of disk snapshots around the request window (readsBefore/readsAtCancel),
    // this request is the only in-flight request in the window (the caller drains background first).gateReached=false means the request
    // already settled before the method probe (fixture/layer-order mismatch);reported truthfully to explain assertion failures.
    probeDefinitionDispatchCancel: async (target: { file: string; line: number; character: number }) => {
      let markEntered!: () => void;
      let releaseGate!: () => void;
      const enteredSignal = new Promise<void>(resolve => { markEntered = resolve; });
      const release = new Promise<void>(resolve => { releaseGate = resolve; });
      setDefinitionDispatchGateForTests(() => {
        markEntered();
        return release.then(() => { setDefinitionDispatchGateForTests(null); });
      });
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target.file));
      const canceller = new vscode.CancellationTokenSource();
      const readsBefore = getFileReadTotals();
      const startedAt = Date.now();
      let gateEnteredAtMs = -1;
      const definitionPromise = pythonDefinitionImpl.provideDefinition(
        document,
        new vscode.Position(target.line, target.character),
        canceller.token
      );
      let definitionSettled = false;
      void Promise.resolve(definitionPromise).then(() => { definitionSettled = true; }, () => { definitionSettled = true; });
      // Gate-reached probe:the request reaches it after the method probe;not reaching within 30s means it settled before the method probe
      let gateTimer: NodeJS.Timeout | undefined;
      const gateTimeout = new Promise<boolean>(resolve => { gateTimer = setTimeout(() => resolve(false), 30_000); });
      const gateReached = await Promise.race([enteredSignal.then(() => true), gateTimeout]);
      if (gateTimer !== undefined) { clearTimeout(gateTimer); }
      if (gateReached) {
        gateEnteredAtMs = Date.now() - startedAt;
        // Real chain dispatched:the snapshot at this point is this request's dispatched IO ownership (the only in-flight request in the window)
        const readsAtCancel = getFileReadTotals();
        // Deterministic in-flight kill:the request is in-flight right now (real chain dispatched, not completed)
        canceller.cancel();
        const cancelledAtMs = Date.now() - startedAt;
        // Freeze immediately after the kill:"before completion" proof (settling after release is normal closure)
        const settledBeforeCancel = definitionSettled;
        releaseGate();
        const definition = await Promise.resolve(definitionPromise);
        const elapsedMs = Date.now() - startedAt;
        const readsAfter = getFileReadTotals();
        canceller.dispose();
        return {
          gateReached,
          gateEnteredAtMs,
          cancelledAtMs,
          settledBeforeCancel,
          elapsedMs,
          cancelled: true,
          returnedDefinition: definition !== null && definition !== undefined,
          location: definition
            ? (Array.isArray(definition) ? definition[0] : definition)?.uri?.toString() ?? null
            : null,
          readsBefore: readsBefore.reads,
          readsAtCancel: readsAtCancel.reads,
          readsAfter: readsAfter.reads
        };
      }
      // Gate not reached:release the gate (clear the install) and report truthfully;test assertions explain the fixture/layer-order mismatch
      releaseGate();
      const definition = await Promise.resolve(definitionPromise);
      canceller.dispose();
      return {
        gateReached: false,
        gateEnteredAtMs: -1,
        cancelledAtMs: -1,
        settledBeforeCancel: definitionSettled,
        elapsedMs: Date.now() - startedAt,
        cancelled: false,
        returnedDefinition: definition !== null && definition !== undefined,
        location: definition
          ? (Array.isArray(definition) ? definition[0] : definition)?.uri?.toString() ?? null
          : null,
        readsBefore: readsBefore.reads,
        readsAtCancel: readsBefore.reads,
        readsAfter: getFileReadTotals().reads
      };
    },
    // IDE-REV-032:deterministic in-flight cancel probe——the gate holds the provider "past the entry guard, no result yet"
    // in its in-flight window;gate-internal token kill (canceled after start, before completion, no longer relying on a 2ms race),on release
    // close out per cancel semantics.gateEnteredAtMs>=0 proves the request started,cancelAtMs>gateEnteredAtMs
    // proves the cancel landed inside the in-flight window (before completion).
    probeHoverGatedCancel: async (target: { file: string; line: number; character: number }) => {
      let markEntered!: () => void;
      let releaseGate!: () => void;
      const enteredSignal = new Promise<void>(resolve => { markEntered = resolve; });
      const release = new Promise<void>(resolve => { releaseGate = resolve; });
      setHoverInFlightGateForTests(() => {
        markEntered();
        return release.then(() => { setHoverInFlightGateForTests(null); });
      });
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target.file));
      const canceller = new vscode.CancellationTokenSource();
      const startedAt = Date.now();
      let gateEnteredAtMs = -1;
      const hoverPromise = kbengineHoverImpl.provideHover(
        document,
        new vscode.Position(target.line, target.character),
        canceller.token
      );
      // In-flight proof:results cannot settle before the gate releases;freeze this flag immediately after the kill,if at freeze time it has
      // flipped, the gate did not truly block the result (proof breached)
      let hoverSettled = false;
      void Promise.resolve(hoverPromise).then(() => { hoverSettled = true; }, () => { hoverSettled = true; });
      await enteredSignal;
      gateEnteredAtMs = Date.now() - startedAt;
      // Deterministic in-flight kill:the request is in-flight right now (started, not completed)
      canceller.cancel();
      const cancelledAtMs = Date.now() - startedAt;
      // Freeze immediately after the kill:results settling from this point on are normal (release closure);the frozen value is the "before completion" proof
      const settledBeforeCancel = hoverSettled;
      releaseGate();
      const hover = await Promise.resolve(hoverPromise);
      const elapsedMs = Date.now() - startedAt;
      canceller.dispose();
      return {
        gateEnteredAtMs,
        cancelledAtMs,
        settledBeforeCancel,
        elapsedMs,
        cancelled: true,
        returnedHover: hover !== null && hover !== undefined,
        preview: previewOf(hover?.contents?.[0]).slice(0, 120)
      };
    },
    hotReloadQueue: pipelineQueue,
    // NAV-REAL-001: jump-decision log + index health snapshot for the local
    // stall-repro harness (real extension host). The ring buffer and the health
    // gauge were always there; this surfaces them through the activate exports
    // so the harness can read them without touching internal modules.
    getRecentJumpLogs,
    clearRecentJumpLogs,
    isJumpLogEnabled,
    setJumpLogEnabled,
    // Budget-timeout ring buffer (hoverBudget): layer name + elapsed for every
    // budget that ran out -- the designed "locate the guilty layer" evidence.
    getRecentHoverTimeouts,
    clearRecentHoverTimeouts,
    getIndexHealth: () => pythonClassIndex.getHealthSnapshot(),
    // IDXRECON-19: the dual-track A/B readback -- effective backend mode, the
    // serving mode the definition face really uses, and whether the Rust
    // client is alive (a rust leg that fell back to ts must not pass silently).
    getCoreTrack: () => {
      const gate = getKodeCoreShadowGate();
      return gate
        ? { mode: gate.mode, servingMode: gate.servingMode, clientAlive: gate.state.clientAlive }
        : null;
    },
    // IDXRECON-15: boot-phase marks on/off (harness attribution; off by default)
    setBootTrace: (enabled: boolean) => setBootTraceEnabled(enabled === true),
    setBootTraceDetailed: (enabled: boolean) => setBootTraceDetailed(enabled === true),
    // IDXRECON-14: the realNavBurst backlog A/B -- resetForRescan() drops the
    // index (checkpoint included) and waitForIndexScan() settles the re-scan.
    rescanForTests: () => { pythonClassIndex.resetForRescan(); return pythonClassIndex.waitForInitialScan(); },
    // IDXRECON-02: invalidation-storm counter (invalidateMroForFile total).
    // The real-machine case reads the delta around one cold request; baseline
    // 148/request must become 0 after the L3 redesign (design doc §6).
    getInvalidateMroCallCount: () => pythonClassIndex.getInvalidateMroCallCount(),
    // IDXRECON-06: mroCache 容量量规（IDE-REV-031 口径;长会话内存曲线断言面）
    getMroCacheGauge: () => pythonClassIndex.getMroCacheGauge(),
    // IDXRECON-19: raw server probe for the serve faces the TS definition chain
    // never reaches (corpus .def / XML). Tracks the requests/responses/errors;
    // `null` result = the server answered without a landing. Throws when the
    // gate has no Rust client (a ts track has nothing to probe).
    probeCoreServer: async (method: string, uri: string, text: string, line: number, character: number) => {
      const gate = getKodeCoreShadowGate();
      if (!gate || !gate.serveFromRust()) {
        throw new Error('no rust serve track');
      }
      const languageId = uri.toLowerCase().endsWith('.def') ? 'kbengine-def' : 'xml';
      await gate.mirrorDocument(uri, languageId, 1, text);
      const p0 = Date.now();
      try {
        const result = await gate.serveInRust<{ uri?: string } | null>(
          method,
          { textDocument: { uri }, position: { line, character } },
          null,
          { timeoutMs: 5000 }
        );
        return {
          ms: Date.now() - p0,
          answered: true,
          location: result && typeof result.uri === 'string' ? result.uri : null
        };
      } catch (error) {
        return { ms: Date.now() - p0, answered: false, error: String((error as Error)?.message ?? error) };
      }
    },
    // Timed definition request through the exact chain the registered provider
    // uses (PythonDefinitionProvider.provideDefinition), so the harness measures
    // the same budget/cancellation semantics as a real F12.
    probeDefinitionTimed: async (target: { file: string; line: number; character: number }) => {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target.file));
      const canceller = new vscode.CancellationTokenSource();
      const startedAt = Date.now();
      try {
        const definition = await pythonDefinitionImpl.provideDefinition(
          document,
          new vscode.Position(target.line, target.character),
          canceller.token
        );
        return {
          elapsedMs: Date.now() - startedAt,
          returnedDefinition: definition !== null && definition !== undefined,
          location: definition
            ? (Array.isArray(definition) ? definition[0] : definition)?.uri?.fsPath ?? null
            : null
        };
      } finally {
        canceller.dispose();
      }
    },
    pendingWork: () => ({
      diagnosticsQueued: diagnosticScheduler.pendingWorkload().queued +
        defMethodConsistencyScheduler.pendingWorkload().queued +
        userTypeContractScheduler.pendingWorkload().queued +
        propertyDirectionScheduler.pendingWorkload().queued,
      diagnosticsInFlight: diagnosticScheduler.pendingWorkload().inFlight +
        defMethodConsistencyScheduler.pendingWorkload().inFlight +
        userTypeContractScheduler.pendingWorkload().inFlight +
        propertyDirectionScheduler.pendingWorkload().inFlight,
      annotationUpdates: getPendingDocumentUpdateCount(),
      caches: {
        parsedDocuments: getParsedDocumentCacheGauge(),
        databaseSchemas: getDatabaseSchemaCacheGauge(),
        annotationIndex: getReturnAnnotationCacheGauge()
      },
      worker: getPythonParserWorkerGauge(),
      annotationBuilds: getAnnotationBuildWorkload(),
      indexTasksQueued: indexScheduler.getStatus().queued,
      schemaColdBuilds: getPendingTypeStorageColdBuildCount()
    })
  };
}

export function deactivate() {
  disposePythonParserWorker();
  // IDE-REV-039:def parse worker is disabled too (in-flight parses rejected, caller falls back synchronously)
  disposeDefParserWorker();
  // PR2:disabling releases all document snapshots (no buffer copies left before process recycling)
  releaseAllDocumentSnapshots();
  // IDE-GIT-011:unload cancels all in-flight/queued history queries and clears caches (no leftover Git subprocesses)
  sharedGitQueryGate.dispose();
  console.log('KBEngine Language Extension is now deactivated!');
}
