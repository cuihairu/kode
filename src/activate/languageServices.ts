import { getWorkspaceImportList, workspaceImportIndex } from '../workspaceImportList';
import { jumpLog } from '../navigationLog';
import { localMethod, moduleBinding, pylanceActive } from '../languageProviders/pythonLocalNavigation';
import { stopProjectionWorker } from '../backend/configProjectionHost';
import { prioritizeInteraction, prioritizeDebugAttach } from '../backend/hostResponsiveness';
// SRC-001 L2 abstraction layer (KODE-ARCH pure move, zero behavior change): language service activator of the composition root.
// Responsibilities (analysis doc docs/design/src-001-extension-abstraction-layers.md L2):
// completion/signature help/hover/definition/references/rename/CodeLens/inlay/callHierarchy/
// documentSymbol/workspaceSymbol/implementations — assembling 20+ language providers in total,
// plus pythonClassIndex, the python index watcher/file event merger/root removal notification,
// the WorkspaceIndex shared event index, and other assembly-time mechanisms.
// Shape: deps injected explicitly (L0 selectors and engine API catalog getters, L1 shared instances, PR1
// instrumentation helpers); registration pushes directly onto the composition root context.subscriptions — startKbEngine
// Indexing's schema warmup and the WorkspaceIndex staggered grace push happen inside async
// callbacks with late binding; handing them to a local disposables array would lose the handles, so no return-value channel —
// disposal ownership stays solely with the composition root context.subscriptions; shared
// instances produced at assembly time go back via the return value for the composition root to inject into later layers (event wiring/commands/probes).
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CallChainController } from '../defCallChainProvider';
import { CALL_CHAIN_VIEW, supportsDiagnosticsSidebar } from '../diagnosticsSidebar';
import { DefParamInlayHintsProvider } from '../defParamInlayHints';
import { DefPropsInlayHintsProvider } from '../defPropsInlayHints';
import { EngineSpiCodeLensProvider } from '../engineSpiCodeLens';
import { SemanticTokensProvider, buildSemanticTokensLegend } from '../semanticTokensProvider';
import { getCustomTypeInfos, getRegisteredEntities } from '../definitionWorkspace';
import { provideAliasXmlCompletionItems, provideAliasXmlDefinition } from '../languageProviders/aliasAssist';
import { createFileChangeMetaResolver } from '../backend/fileChangeMeta';
import { logIndexFileChangeMeta } from '../backend/fileChangeMetaLog';
import { createLinkedCancellationToken, raceWithBudget } from '../hoverBudget';
import { readManagedDirSetting, readStubDirSetting, resolveManagedDirName, resolveStubDir } from '../pythonStubExport';
import { IndexTaskPriority } from '../backend/indexScheduler';
import {
  createWatcherPathFilter,
  isManagedDirSourceDocument,
  watcherPatternSignature
} from '../indexWatcherScope';
import type { OperationStatus } from '../languageServiceMetrics';
import { startLanguageServiceOperation } from '../languageServiceMetrics';
import {
  EventCodeLensProvider,
  GeneratedStubTypeInlayHintsProvider,
  KBEngineBuiltinTypeInlayHintsProvider,
  KBEngineCallHierarchyProvider,
  KBEngineCompletionProvider,
  KBEngineDefinitionProvider,
  KBEngineDocumentSymbolProvider,
  KBEngineHoverProvider,
  provideHoverWithNotes,
  KBEngineImplementationProvider,
  KBEngineProxyInternalAttrHintsProvider,
  PROXY_INTERNAL_PYE_FILE_NAME,
  KBEnginePropertyShadowInlayHintsProvider,
  KBEngineReferencesProvider,
  KBEngineRenameProvider,
  KBEngineSignatureHelpProvider,
  KBEngineWorkspaceSymbolProvider,
  ProcessBreadcrumbPythonSymbolProvider,
  ProcessOwnershipSwitchCodeLensProvider,
  registerProcessOwnershipSwitchCommands,
  registerProcessOwnershipTitleContext,
  MroChainCodeLensProvider,
  PropertyCodeLensProvider,
  PythonCompletionProvider,
  PythonDefinitionProvider,
  isPythonMroJumpEnabled,
  revealSourceCommand,
  RpcCodeLensProvider,
  revealMroChainCommand,
  revealEntityCreateMissCommand,
  EntityCreateCodeLensProvider,
  TypesXmlCodeLensProvider,
  UserTypeSerializationCodeLensProvider
} from '../languageProviders';
import { MRO_CHAIN_COMMAND } from '../backend/mroChainLens';
import { ENTITY_CREATE_MISS_COMMAND } from '../backend/entityCreateCallSites';
import { StartupScriptCompletionProvider, StartupScriptHoverProvider } from '../kbengineStartupScript';
import { ConfigCompletionProvider, CONFIG_COMPLETION_SELECTORS } from '../configCompletionProvider';
import { ConfigDefinitionProvider, CONFIG_DEFINITION_SELECTORS } from '../configDefinitionProvider';
import { PythonClassIndex } from '../backend/pythonClassIndex';
import { resolveBackendMode } from '../backend/kodeCoreGate';
import { createIndexEventCoalescer, type IndexEventCoalescer } from '../backend/indexEventCoalescer';
import { INDEX_CACHE_DIR_NAME } from '../backend/indexDiskCache';
import { SCAN_PROGRESS_DIR_NAME, ScanProgressController } from '../backend/scanProgress';
import { PYTHON_TYPE_STUB_FILE_NAME, buildPythonTypeStubLineMap, buildPythonTypeStubPlan } from '../pythonTypeStubs';
import { bumpRootConfigGeneration } from '../rootConfigGeneration';
import { createRootRemovalNotifier } from '../backend/rootRemovalEvents';
import { getExternalScanRoots, resetScanRootCache, resolveAssetsRootForWorkspace } from '../scanRoots';
import { scheduleBackgroundSchemaWarmup } from '../backend/schemaWarmup';
import { createSharedFileEventMerger } from '../backend/sharedFileEvents';
import { KBENGINE_SOURCE_REVEAL_COMMAND } from '../sourceRevealCommand';
import { SERVER_CONFIG_SELECTOR, ServerConfigHoverProvider } from '../serverConfigHover';
import { registerTypeStorageIndexWatchers } from '../typeStorageIndexWatchers';
import { PythonTypeInlayHintsProvider } from '../typeInlayHints';
import { setupKbengineDomainMarkers } from '../kbengineDomainMarkers';
import { shouldStartKbEngineIndexing } from '../workspaceGate';
import { WorkspaceIndex } from '../workspaceIndex';
import { preheatDiscoveryScanActivation } from '../workspaceDiscovery';
import { releaseDocumentsUnderRoot } from '../backend/documentStore';
import { readTempEditReloadSettings, tempEditSectionReader } from '../backend/hotReloadTempEdit';
import { GeneratedSourceCodeLensProvider } from '../generatedSourceLenses';
import type { CoreServicesShared } from './coreServices';
import type { InfrastructureShared } from './infrastructure';
import { DictValueTypeStore } from '../dictValueTypes';
import { LocalizedTextInlayHintsProvider, type LocalizedTextReferenceResolver } from '../languageProviders/localizedTextInlay';
import { LocalizedTextHoverProvider, type LocalizedTextHoverResolver } from '../languageProviders/localizedTextHover';
import { LocalizedTextDefinitionProvider, type LocalizedTextDefinitionResolver } from '../languageProviders/localizedTextDefinition';

export interface LanguageServicesDeps
  extends Pick<InfrastructureShared, 'getEngineApiCatalog' | 'defDocumentSelector' | 'definitionNavigationSelector' | 'pythonDocumentSelector'>,
    Pick<CoreServicesShared, 'entityMappingManager' | 'dataDictIndex' | 'indexScheduler'> {
  context: vscode.ExtensionContext;
  /** PR1 instrumentation: empty-result state (composition root perf helper block, shared by this layer's provider wrappers) */
  emptyResultStatus(result: unknown): OperationStatus;
  /** Configured by localization binding assembly; absent = safely no localized hints. */
  localizedTextResolver?: LocalizedTextReferenceResolver;
  localizedTextHoverResolver?: LocalizedTextHoverResolver;
  localizedTextDefinitionResolver?: LocalizedTextDefinitionResolver;
  localizedTextChanged?: vscode.Event<void>;
}

/** Shared instances/handles produced by L2 assembly — event wiring, commands, and probe surfaces consume them via composition-root injection */
export interface LanguageServicesShared {
  kbengineHoverImpl: KBEngineHoverProvider;
  pythonDefinitionImpl: PythonDefinitionProvider;
  pythonClassIndex: PythonClassIndex;
  /** INDEX-DISCIPLINE-001 (1): index rescan event merger (single funnel for saves and external writes). */
  indexEventCoalescer: IndexEventCoalescer;
  startKbEngineIndexing(): void;
  watchPythonIndex(): void;
  fileChangeMetaResolver: ReturnType<typeof createFileChangeMetaResolver>;
  callChainController: CallChainController;
  sharedWorkspaceIndex: WorkspaceIndex;
  rpcCodeLensProviderImpl: RpcCodeLensProvider;
  propertyCodeLensProviderImpl: PropertyCodeLensProvider;
  mroChainCodeLensProviderImpl: MroChainCodeLensProvider;
  entityCreateCodeLensProviderImpl: EntityCreateCodeLensProvider;
  engineSpiCodeLensProviderImpl: EngineSpiCodeLensProvider;
  eventCodeLensProviderImpl: EventCodeLensProvider;
  typesXmlCodeLensProviderImpl: TypesXmlCodeLensProvider;
  userTypeSerializationCodeLensProviderImpl: UserTypeSerializationCodeLensProvider;
}

export function activateLanguageServices(deps: LanguageServicesDeps): LanguageServicesShared {
  const {
    context,
    entityMappingManager,
    dataDictIndex,
    indexScheduler,
    getEngineApiCatalog,
    defDocumentSelector,
    definitionNavigationSelector,
    pythonDocumentSelector,
    emptyResultStatus
  } = deps;

  // KODE-DICTTYPE-001: per-document-version cached analysis (store) for the plain dict key type surface.
  // providers share one instance; queries lazily sync by version (same version = zero re-analysis, a new version
  // invalidates immediately), and closing the document drops the cache (zero cross-file guessing).
  const dictValueTypes = new DictValueTypeStore();

  // Register intellisense providers (.def structure completion + Python hot-reload API completion; completion instrumentation since PR1)
  const kbengineCompletionImpl = new KBEngineCompletionProvider(
    entityMappingManager,
    dataDictIndex,
    dictValueTypes
  );
  const completionProvider = vscode.languages.registerCompletionItemProvider(
    [
      ...defDocumentSelector,
      ...pythonDocumentSelector
    ],
    {
      async provideCompletionItems(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken,
        _context: vscode.CompletionContext
      ) {
        const operation = startLanguageServiceOperation('completion', {
          fileKind: document.languageId,
          documentVersion: document.version
        });
        try {
          const result = await kbengineCompletionImpl.provideCompletionItems(document, position, token);
          if (token.isCancellationRequested) {
            operation.end('cancelled');
            return null;
          }
          operation.end(emptyResultStatus(result));
          return result;
        } catch (error) {
          operation.end('error');
          throw error;
        }
      },
      // RUST-135: resolve lazily fills in details (Rust entries → completionItem/resolve
      // documentation surface; TS entries are returned as-is, documentation already assembled at provide time).
      async resolveCompletionItem(item: vscode.CompletionItem, token: vscode.CancellationToken) {
        return kbengineCompletionImpl.resolveCompletionItem(item, token);
      }
    },
    '<', ' ', '\t', '>', '/', ':', '.'
  );
  context.subscriptions.push(completionProvider, { dispose: stopProjectionWorker });
  // resolveDebugConfiguration runs before command-variable substitution.
  if (vscode.debug?.registerDebugConfigurationProvider) {
    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider('debugpy', {
      resolveDebugConfiguration(_folder, config) {
        return prioritizeDebugAttach(config);
      }
    }));
  }

  // Batch 159: mirror-chain jumps go through the custom reveal command uniformly (not vscode.open): showTextDocument
  // with selection followed by an explicit revealRange, forcing even already-open, already-located targets to scroll back —
  // the root cause of "jump to def → go back → click again does nothing" is exactly vscode.open skipping reveal for such targets.
  context.subscriptions.push(
    vscode.commands.registerCommand(
      KBENGINE_SOURCE_REVEAL_COMMAND,
      revealSourceCommand
    )
  );

  // Batch 159: signature help (def-declared methods, triggered by parens/comma, resolved inside the budget gate).
  const kbengineSignatureHelpImpl = new KBEngineSignatureHelpProvider(entityMappingManager);
  const signatureHelpProvider = vscode.languages.registerSignatureHelpProvider(
    pythonDocumentSelector,
    {
      async provideSignatureHelp(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
      ) {
        const operation = startLanguageServiceOperation('signature-help', {
          fileKind: document.languageId,
          documentVersion: document.version
        });
        try {
          const result = await kbengineSignatureHelpImpl.provideSignatureHelp(document, position, token);
          operation.end(emptyResultStatus(result));
          return result;
        } catch (error) {
          operation.end('error');
          throw error;
        }
      }
    },
    '(', ',',
  );
  context.subscriptions.push(signatureHelpProvider);

  // Register hover documentation provider (hook docs viewable in .def/xml and Python entity scripts;
  // with the entity mapping manager injected, the "method X declared by entity def" annotation on a python def declaration line
  // goes through the same formal-parameter gate as the RPC CodeLens; hover instrumentation since PR1; since GLOBDATA-002
  // the data dictionary key index is injected for key type hovers)
  const kbengineHoverImpl = new KBEngineHoverProvider(
    entityMappingManager,
    dataDictIndex,
    dictValueTypes
  );
  const hoverProvider = vscode.languages.registerHoverProvider(
    [
      ...definitionNavigationSelector,
      ...pythonDocumentSelector
    ],
    {
      async provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
      ) {
        prioritizeInteraction();
        const operation = startLanguageServiceOperation('hover', {
          fileKind: document.languageId,
          documentVersion: document.version
        });
        try {
          // IDE-MET-003: hover branch timings are passed straight into the provider via a per-request timer,
          // landing in operation.subPhases (total time still carried by operation.elapsedMs).
          // C-23/CELL-14 annotation attachment goes through the shared entry — calling provideHoverTimed directly would bypass
          // both annotation layers (assembly drift confirmed by the 2026-11-12 real-machine acceptance, do not revert).
          const result = await provideHoverWithNotes(
            kbengineHoverImpl.provideHoverTimed(document, position, token, {
              start: label => operation.startSubPhase(label)
            }),
            document,
            position
          );
          operation.end(emptyResultStatus(result));
          return result;
        } catch (error) {
          operation.end('error');
          throw error;
        }
      }
    }
  );
  context.subscriptions.push(hoverProvider);

  // Hover docs for component kbengine.xml / engine kbengine_defaults.xml fields (batch 112 user order:
  // hovering a config field shows a curated explanation of its purpose from engine source comments)
  const serverConfigHoverProvider = vscode.languages.registerHoverProvider(
    SERVER_CONFIG_SELECTOR,
    new ServerConfigHoverProvider()
  );
  context.subscriptions.push(serverConfigHoverProvider);

  // KBEXP-1 startup argument hover/completion (user order 2026-11-02; KB-001 chapter 6): --cid/--gus/--hide/--KBE_* in the
  // .sh/.bat startup script chain plus KBE_ROOT/KBE_RES_PATH/
  // KBE_BIN_PATH/KBE_TIMING_METHOD/UID/UUID doc hover and completion; switch
  // kbengine.hover.startupScript (default on), registered at assembly (provider reads the switch itself).
  const startupScriptHoverProvider = vscode.languages.registerHoverProvider(
    [{ language: 'shellscript' }, { language: 'bat' }],
    new StartupScriptHoverProvider()
  );
  context.subscriptions.push(startupScriptHoverProvider);
  const startupScriptCompletionProvider = vscode.languages.registerCompletionItemProvider(
    [{ language: 'shellscript' }, { language: 'bat' }],
    new StartupScriptCompletionProvider()
  );
  context.subscriptions.push(startupScriptCompletionProvider);

  // Config XML key/enum completion (KSEM-CFG-04; kbengine*.xml / messages_fixed*.xml,
  // selectors disjoint from the def/python/shell completions above; switch kbengine.configCompletion).
  const configCompletionProvider = vscode.languages.registerCompletionItemProvider(
    CONFIG_COMPLETION_SELECTORS,
    new ConfigCompletionProvider()
  );
  context.subscriptions.push(configCompletionProvider);

  // Config origin jump (KSEM-CFG-06; config key → defaults declaration line + the effective value line in the final-config virtual
  // document; read-only, no switch, selector same as the completion surface)
  const configDefinitionProvider = vscode.languages.registerDefinitionProvider(
    CONFIG_DEFINITION_SELECTORS,
    new ConfigDefinitionProvider()
  );
  context.subscriptions.push(configDefinitionProvider);

  // Register definition provider (.def files)
  // PR1 instrumentation: definition (.def navigation surface). Results passed through unchanged.
  const kbengineDefinitionImpl = new KBEngineDefinitionProvider(entityMappingManager);
  const definitionProvider = vscode.languages.registerDefinitionProvider(
    definitionNavigationSelector,
    {
      async provideDefinition(document: vscode.TextDocument, position: vscode.Position) {
        prioritizeInteraction();
        const operation = startLanguageServiceOperation('definition', {
          fileKind: document.languageId,
          documentVersion: document.version
        });
        try {
          const result = await kbengineDefinitionImpl.provideDefinition(document, position);
          operation.end(emptyResultStatus(result));
          return result;
        } catch (error) {
          operation.end('error');
          throw error;
        }
      }
    }
  );
  context.subscriptions.push(definitionProvider);

  // Python method usage prefers jumping to the implementation; keep .def navigation when the property, declaration, or implementation is missing.
  // PR5: shared scheduler injection + first scan moved to the background (scheduled at activation, the first Definition query does not wait for the full scan).
  // SCAN-RESUME-001: checkpoint controller attached to index-cache/scan-progress (same root as the BG-WARM disk
  // cache); construction does zero IO, checkpoint read/write only happens inside the full scan (the scan surface after the gate opens).
  const scanProgressDir = context.globalStorageUri?.fsPath
    ? path.join(context.globalStorageUri.fsPath, INDEX_CACHE_DIR_NAME, SCAN_PROGRESS_DIR_NAME)
    : null;
  const pythonClassIndex = new PythonClassIndex(
    indexScheduler,
    scanProgressDir
      ? new ScanProgressController(
          scanProgressDir,
          String(context.extension?.packageJSON?.version ?? 'dev')
        )
      : undefined,
    // INDEX-DISCIPLINE-001 (3): syntax gate config (kbengine.index.syntaxGate, default on).
    () => vscode.workspace.getConfiguration('kbengine.index').get<boolean>('syntaxGate', true)
  );
  // INDEX-DISCIPLINE-001 (1): index rescan merger — the push surface only accepts "already on disk" signals
  // (onDidSave + watcher external writes); the decision core is the Rust main path, the TS thin shell holds state.
  const indexEventCoalescer = createIndexEventCoalescer({
    isDirty: file => vscode.workspace.textDocuments.find(d => d.fileName === file)?.isDirty ?? false,
    enqueueReindex: file => { void pythonClassIndex.onFileChanged(file); }
  });
  context.subscriptions.push({ dispose: () => indexEventCoalescer.dispose() });
  // Book PR-002 gated startup surface: once the feature is confirmed, entityMapping first scan + python background full scan
  // are released together (matching pre-gate activation behavior); in the negative case (no feature) neither starts.
  const startKbEngineIndexing = (): void => {
    entityMappingManager.ensureStartup();
    // RUST-TRACK-FREEZE-007 cut 2: under the rust service track, the pythonClassIndex full first scan
    // no longer self-starts — the rust track's language service surface is handled by kode-server, and TS full scan + Rust
    // mirror engines running together was a second main cause of "getting slower and slower". The TS surface remains the fallback track when rust fails:
    // pythonClassIndex's first query was already an idempotent lazy catch-up scan, the fallback semantics are unchanged; we only move
    // from "full scan at activation" to "catch up on the first TS query". The shadow/ts track still self-starts as before.
    if (
      resolveBackendMode(
        vscode.workspace.getConfiguration('kbengine.core').get<string>('backend')
      ).mode !== 'rust' &&
      vscode.workspace.getConfiguration('kbengine.python').get<boolean>('enableMroJump', true)
    ) {
      pythonClassIndex.scheduleBackgroundScan();
    }
    // Book PR-002 (3): deep-scan cache warmed at activation — the first query no longer pays a bounded
    // 20000-entry walk at interaction time (measured 40.5ms per walk on a huge repo); results come from the same scanCache, only the timing moves, not the semantics.
    // RUST-001: the activation phase must not run a full-repo walk synchronously — warmup moves to the Rust bounded scanner
    // (async, 5s timeout, generation/fresh-cache-value guards); if Rust is unavailable, leave it to the interactive path's
    // existing cold-scan fallback, never blocking the host event loop on the activation chain.
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const rootPath = folder?.uri?.fsPath;
      if (rootPath) {
        void preheatDiscoveryScanActivation(rootPath).catch(() => undefined);
      }
    }
    // IDE-SCH-006: background schema snapshot warmup — after the first scan finishes, entities are queued one by one at non-interactive priority,
    // so cold schema computation no longer happens on first hover/open; interactive tasks take priority (yielding during editing peaks),
    // one task per entity chunks work naturally, and dispose cancels.
    void entityMappingManager.waitForInitialScan().then(() => {
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const rootPath = folder?.uri?.fsPath;
        if (!rootPath) { continue; }
        const entityNames = getRegisteredEntities(rootPath).map(entry => entry.name);
        if (entityNames.length === 0) { continue; }
        const warmup = scheduleBackgroundSchemaWarmup(indexScheduler, rootPath, entityNames);
        context.subscriptions.push({ dispose: () => warmup.cancel('extension-dispose') });
      }
    }).catch(() => undefined);
  };
  const pythonDefinitionImpl = new PythonDefinitionProvider(
    entityMappingManager,
    pythonClassIndex,
    dataDictIndex
  );
  const navigationIndex = (doc: vscode.TextDocument) =>
    indexingGatePassed && vscode.workspace.getWorkspaceFolder(doc.uri) ? pythonClassIndex : undefined;
  const pythonDefinitionProvider = vscode.languages.registerDefinitionProvider(
    { language: 'python', scheme: 'file' },
    {
      async provideDefinition(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken) {
        prioritizeInteraction();
        const requestCancellation = createLinkedCancellationToken(token);
        const operation = startLanguageServiceOperation('definition', {
          fileKind: 'python',
          documentVersion: document.version
        });
        try {
          const started = Date.now();
          let source = 'engine';
          const query = async () => {
            if (token.isCancellationRequested) return null;
            const call = /^\w*\s*\(/.test(document.lineAt(position.line).text.slice(position.character));
            const local = call && isPythonMroJumpEnabled() && localMethod(document, position, false);
            if (local && local.declaration.range.start.line !== position.line) {
              source = pylanceActive() ? 'pylance-delegated' : 'local-method';
              return source === 'local-method'
                ? new vscode.Location(local.declaration.uri, local.declaration.range.start) : null;
            }
            const result = await pythonDefinitionImpl.provideDefinition(document, position, requestCancellation.token);
            if (result || requestCancellation.token.isCancellationRequested) return result;
            const binding = pylanceActive() ? undefined : await moduleBinding(document, position, requestCancellation.token, navigationIndex(document), false);
            source = binding ? 'local-' + binding.kind : 'no-kode-binding';
            return binding ? new vscode.Location(binding.declaration.uri, binding.declaration.range.start) : null;
          };
          const result = await raceWithBudget('definition:request', query(),
            600, token, requestCancellation.cancel);
          const status = token.isCancellationRequested ? 'cancelled'
            : requestCancellation.token.isCancellationRequested ? 'timeout' : emptyResultStatus(result);
          jumpLog('info', () => `definition source=${source} status=${status} elapsed=${Date.now() - started}ms`);
          operation.end(requestCancellation.token.isCancellationRequested ? 'cancelled' : emptyResultStatus(result));
          return result;
        } catch (error) {
          jumpLog('info', () => 'definition error=' + String(error));
          operation.end('error');
          throw error;
        } finally {
          requestCancellation.dispose();
        }
      }
    }
  );
  context.subscriptions.push(pythonDefinitionProvider);
  let pythonIndexWatchers: vscode.Disposable[] = [];
  // IDE-SNP-008: raw watcher notifications enter this index's merger first (duplicate notifications with the same URI and kind
  // apply once; a kind change inside the window delivers the final state), pythonClassIndex receives them via subscription.
  const pythonIndexFileEvents = createSharedFileEventMerger();
  // File-change metadata (plan B): hot-reload audit and the python index log share the same line format.
  // scriptRoot takes tempEdit's script resource root (same alignment as dual-name resolution); when empty, the resolver
  // falls back to the `<assetsRoot>/scripts` convention; assetsRoot is read fresh each time (hot config switching).
  const fileChangeMetaResolver = createFileChangeMetaResolver({
    scriptRoot: () =>
      readTempEditReloadSettings(
        tempEditSectionReader(vscode.workspace.getConfiguration('kbengine').get<unknown>('hotReload', undefined))
      ).scriptRoot,
    assetsRoot: () => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
      return root ? resolveAssetsRootForWorkspace(root) : '';
    }
  });
  context.subscriptions.push(
    { dispose: () => pythonIndexFileEvents.dispose() },
    { dispose: pythonIndexFileEvents.subscribe(event => {
      if (event.kind === 'delete') {
        workspaceImportIndex().remove(event.fsPath);
        pythonClassIndex.invalidate(event.fsPath);
        return;
      }
      // INDEX-DISCIPLINE-001 (1)(2): external writes are funneled through the merger (no longer fed straight into the index) —
      // same-file events coalesce within the 300ms window, dirty (mid-edit) ones trail and defer, flush lands at the tail by most recent modification,
      // and reindexing goes through onFileChanged uniformly (same surface as the syntax gate).
      indexEventCoalescer.push(event.fsPath);
    }) },
    // INDEX-DISCIPLINE-001 (2): the save-to-disk is the actual reindex trigger (edit events only register dirty in
    // pythonClassIndex.onDocumentChanged, zero reindexing); save signals
    // also go through the merger (format-on-save multi-streaks and save+watcher double reports coalesce to one).
    vscode.workspace.onDidSaveTextDocument(document => {
      if (!isManagedDirSourceDocument(document)
        && (document.languageId === 'python' || document.fileName.toLowerCase().endsWith('.py'))) {
        indexEventCoalescer.push(document.fileName);
      }
    }),
    // File-change metadata (plan B): metadata lines for index events reuse the existing jumpLog switch and
    // channel (default off → zero IO when off, no new setting). Separate subscribers from the index wiring above:
    // the legacy consumers' synchronous receipt stays untouched, while metadata parsing is lazy and async.
    { dispose: pythonIndexFileEvents.subscribe(event => {
      logIndexFileChangeMeta(fileChangeMetaResolver, event);
    }) }
  );
  // KODE-PERF duplicate scan suppression (KB-GC-001): the watcher set is a pure function of patterns,
  // rebuilding with the same signature is wasted work (with an invalidate + full rescan attached). Two facets:
  // (1) signature guard: when patterns (workspace globs + external root RelativePattern set) are unchanged,
  //    skip tearing down and rebuilding the whole group — empty foldersChanged events / duplicate same-config notifications no longer trigger rescans;
  // (2) excluded-directory exit filter: path events hitting PY_SCAN_EXCLUDED_DIRS (node_modules/.git/out/dist, etc.)
  //    are dropped right at the watcher exit, never reaching the merger or the consuming indexes (each consumer already
  //    filters the same way internally; this blocks the wasted work at the very upstream).
  let lastWatcherSignature: string | null = null;
  const watchPythonIndex = () => {
    const patterns: vscode.GlobPattern[] = [
      '**/*.{py,def,xml}',
      ...getExternalScanRoots().map(root => new vscode.RelativePattern(root, '**/*.{py,def,xml}'))
    ];
    const signature = watcherPatternSignature(patterns);
    if (signature === lastWatcherSignature) {
      return;
    }
    lastWatcherSignature = signature;
    pythonIndexWatchers.forEach(watcher => watcher.dispose());
    pythonIndexWatchers = [];
    for (const pattern of patterns) {
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      const isExcluded = createWatcherPathFilter(pattern);
      pythonIndexWatchers.push(watcher,
        watcher.onDidCreate(uri => { if (!isExcluded(uri.fsPath)) pythonIndexFileEvents.emit(uri.fsPath, 'create'); }),
        watcher.onDidChange(uri => { if (!isExcluded(uri.fsPath)) pythonIndexFileEvents.emit(uri.fsPath, 'change'); }),
        watcher.onDidDelete(uri => { if (!isExcluded(uri.fsPath)) pythonIndexFileEvents.emit(uri.fsPath, 'delete'); }));
    }
  };
  watchPythonIndex();
  // IDE-SNP-009: unified root-removal notification — the removal event is broadcast once, and each consuming index subscribes to
  // surgically remove its entries (entities/semantics use removeRoot (IDX-015 path), the Python index uses removeRoot
  // to drop files individually), no more whole-store invalidation waiting for a rescan to self-heal
  // Activation gate pass flag (ADVREV-R2): the activation-time gate is
  // evaluated once and a no-folder window always fails it; a folder added
  // later gets one re-evaluation against the new folder set (never re-run
  // after a pass; the new folder itself is re-armed by
  // entityMappingManager.addRoot). The gate check is async, so the
  // activation evaluation and a late-folder one can be in flight together
  // and both pass: the start chain itself runs once per window (a second
  // run doubles the discovery preheat and the schema warmup).
  let indexingGatePassed = false;
  let indexingStarted = false;
  const startIndexingIfGated = (): void => {
    void shouldStartKbEngineIndexing().then(gated => {
      if (!gated) { return; }
      indexingGatePassed = true;
      if (indexingStarted) { return; }
      indexingStarted = true;
      startKbEngineIndexing();
      // Share import discovery with dict/call analysis. Never start a second full class scan.
      if (vscode.window.onDidChangeVisibleTextEditors) {
        const warm = (editors: readonly vscode.TextEditor[]) => {
          if (!editors.some(({ document: d }) => d.languageId === 'python' && d.uri.scheme === 'file'
            && !isManagedDirSourceDocument(d) && vscode.workspace.getWorkspaceFolder(d.uri))) return;
          listener.dispose();
          if (!pythonClassIndex.scanPromise) {
            void getWorkspaceImportList().catch(error => jumpLog('info', () => 'import discovery: ' + String(error)));
          }
        };
        const listener = vscode.window.onDidChangeVisibleTextEditors(warm);
        context.subscriptions.push(listener);
        warm(vscode.window.visibleTextEditors);
      }
    });
  };
  const rootRemovals = createRootRemovalNotifier();
  context.subscriptions.push(
    { dispose: () => rootRemovals.dispose() },
    { dispose: rootRemovals.subscribe(event => { entityMappingManager.removeRoot(event.rootPath); }) },
    { dispose: rootRemovals.subscribe(event => { pythonClassIndex.removeRoot(event.rootPath); }) },
    // IDE-RES-008: root removal also releases documentStore-derived caches — document snapshots under that root
    // (source text/line index) and entities/def parse caches are no longer held across long sessions (the document may
    // still be open; the next access rebuilds from an empty snapshot and re-parses)
    { dispose: rootRemovals.subscribe(event => { releaseDocumentsUnderRoot(event.rootPath); }) },
    { dispose: () => pythonIndexWatchers.forEach(watcher => watcher.dispose()) },
    vscode.workspace.onDidCloseTextDocument(document => pythonClassIndex.onDocumentClosed(document)),
    // KODE-DICTTYPE-001: closing the document drops the plain dict analysis cache (same lifecycle as the globalData index)
    vscode.workspace.onDidCloseTextDocument(document => dictValueTypes.close(document)),
    vscode.workspace.onDidChangeWorkspaceFolders(event => {
      resetScanRootCache();
      // IDE-IDX-015/IDE-SNP-009: removed roots are stripped whole from every index via the unified notification (surviving roots kept as-is)
      const removedFolders = (event as { removed?: ReadonlyArray<{ uri: { fsPath: string } }> }).removed ?? [];
      for (const folder of removedFolders) {
        rootRemovals.emit(folder.uri.fsPath);
      }
      // Added roots keep the existing discovery surface: full invalidation triggers incremental discovery; pure removal events no longer invalidate the whole store
      const addedFolders = (event as { added?: ReadonlyArray<{ uri: { fsPath: string } }> }).added ?? [];
      if (addedFolders.length > 0) {
        pythonClassIndex.invalidate();
      }
      // IDE-SNP-010: the root set is a hidden snapshot input; advancing generation makes consumers holding older snapshots see them as stale
      if (removedFolders.length > 0 || addedFolders.length > 0) {
        bumpRootConfigGeneration('workspace-folders');
      }
      // ADVREV-R2: a folder added later re-arms the entity mapping chain
      // (watchers, negative caches, .def rescan, python def index feed).
      // ensureStartup is a one-shot latch; without this a folder opened
      // after a no-folder startup is never indexed. Kept after the
      // generation bump so the rescan reads the new generation and its
      // batches are not dropped by the generation gate.
      for (const folder of addedFolders) {
        void entityMappingManager.addRoot(folder.uri.fsPath);
      }
      // The gate never passed (typical: activation in a no-folder window)
      // and the new folder may carry the KBEngine signal: evaluate it once
      // more against the new folder set; a pass takes the same startup
      // chain as activation.
      if (addedFolders.length > 0 && !indexingGatePassed) {
        startIndexingIfGated();
      }
      watchPythonIndex();
    })
  );
  // Activation-time gate evaluation (PR-002): a pass starts the indexing
  // machinery; the late-folder re-evaluation lives in the folder handler above.
  startIndexingIfGated();

  // RPC method markers (batch 126 user order: from the Python side you cannot tell which functions are declared by a def
  // RPC): above a def method declaration line hit in the implementation script, emit one clickable CodeLens line
  // (block/Exposed/source def, click to jump back to the declaration); plain functions get none; since batch 154 an independent
  // switch kbengine.codeLens.rpc, with the instance kept in a named variable for the config listener to fire
  const rpcCodeLensProviderImpl = new RpcCodeLensProvider(entityMappingManager);
  const rpcCodeLensProvider = vscode.languages.registerCodeLensProvider(
    pythonDocumentSelector,
    rpcCodeLensProviderImpl
  );
  context.subscriptions.push(rpcCodeLensProvider);

  const callChainController = new CallChainController(entityMappingManager, context);
  if (supportsDiagnosticsSidebar()) {
    context.subscriptions.push(vscode.window.registerWebviewViewProvider(CALL_CHAIN_VIEW, callChainController));
  }
  const callChainLensProvider = vscode.languages.registerCodeLensProvider(
    pythonDocumentSelector,
    callChainController
  );
  context.subscriptions.push(callChainLensProvider);
  const showCallChainCommand = vscode.commands.registerCommand(
    'kbengine.python.showCallChain',
    (uri?: vscode.Uri, line?: number, methodName?: string) =>
      callChainController.showForActiveEditor(uri, line, methodName)
  );
  context.subscriptions.push(showCallChainCommand);
  context.subscriptions.push(callChainController);

  // Property access markers (batch 135 user order: types.xml can jump to code, but code had no equivalent reverse
  // marker): emit one CodeLens line at self.<property> accesses, showing the def-declared type and visibility domains,
  // clicking jumps back to the def declaration line; only the self.<property> form is recognized, same alignment as property F12; since batch 154
  // an independent switch kbengine.codeLens.property
  const propertyCodeLensProviderImpl = new PropertyCodeLensProvider(entityMappingManager);
  const propertyCodeLensProvider = vscode.languages.registerCodeLensProvider(
    pythonDocumentSelector,
    propertyCodeLensProviderImpl
  );
  context.subscriptions.push(propertyCodeLensProvider);

  // MRO-CHAIN (user order 2026-11-18): mixin chain execution-order mirror — a method's def declaration line shows
  // "chain N: A → B → C" (the MRO-order filter of defining classes = the real execution order of traversal/super() relaying),
  // clicking opens a QuickPick that jumps to every site by position. Batch 154 alignment: independent switch
  // kbengine.codeLens.mroChain, taking effect immediately when the config listener fires
  const mroChainCodeLensProviderImpl = new MroChainCodeLensProvider(pythonClassIndex);
  const mroChainCodeLensProvider = vscode.languages.registerCodeLensProvider(
    pythonDocumentSelector,
    mroChainCodeLensProviderImpl
  );
  context.subscriptions.push(mroChainCodeLensProvider);
  const mroChainRevealCommand = vscode.commands.registerCommand(
    MRO_CHAIN_COMMAND,
    revealMroChainCommand
  );
  context.subscriptions.push(mroChainRevealCommand);

  // CREATE-SITE-001 (user order 2026-12-10): entity-creation call-site mirror — the entityType
  // string literal of KBEngine.createEntity("Swim", ...) family calls shows `创建实体 Swim →
  // Hero.def:1` and click reveals the landing (.def first / entity script class second);
  // unregistered names mirror `未注册` with no command. Batch 154 alignment: independent switch
  // kbengine.codeLens.entityCreate, taking effect immediately when the config listener fires
  const entityCreateCodeLensProviderImpl = new EntityCreateCodeLensProvider();
  const entityCreateCodeLensProvider = vscode.languages.registerCodeLensProvider(
    pythonDocumentSelector,
    entityCreateCodeLensProviderImpl
  );
  context.subscriptions.push(entityCreateCodeLensProvider);
  // miss-mirror click explains the unregistered entityType (the create-family lens's
  // unregistered arm has no jump target; a dead click would be a fake affordance)
  const entityCreateMissCommand = vscode.commands.registerCommand(
    ENTITY_CREATE_MISS_COMMAND,
    revealEntityCreateMissCommand
  );
  context.subscriptions.push(entityCreateMissCommand);

  // Process ownership surface (PROC-TAG-001 → PROC-BREADCRUMB-001, user order 2026-11-18):
  // the header CodeLens render surface is removed (the breadcrumb synthetic root is always visible, so a header mirror is duplicate display);
  // the python-side synthetic root provider (nodes only when the scripts/<role> layout matches, zero
  // interference with Pylance when undetectable) and the def side (references.ts KBEngineDocumentSymbolProvider
  // inserting the root in the header) share one pure-core decision chain
  const processBreadcrumbPythonSymbolProvider = vscode.languages.registerDocumentSymbolProvider(
    pythonDocumentSelector,
    new ProcessBreadcrumbPythonSymbolProvider()
  );
  context.subscriptions.push(processBreadcrumbPythonSymbolProvider);
  // base↔cell hotkey toggle command (FILE-TIME-001 batch, user order 2026-11-17): the same
  // decision chain as the breadcrumb, keybindings in package.json (ctrl+alt+shift+b/c)
  registerProcessOwnershipSwitchCommands(context);
  // Title-bar peer jump button (PROC-BREADCRUMB-002 title-bar carrier, user ruling): sets
  // the canOpenCell/canOpenBase context keys, consumed by the editor/title menu when clause
  registerProcessOwnershipTitleContext(context);
  // Breadcrumb peer jump button (PROC-BREADCRUMB-002, user order 2026-11-25 "clicking cannot
  // jump to the corresponding same-named file"): DocumentSymbol has no command surface, so a first-line CodeLens
  // button runs the registered openCell/openBase; laid flat on the same line as the hot-reload status mirror
  const processSwitchLensProviderImpl = new ProcessOwnershipSwitchCodeLensProvider();
  const processSwitchLensProvider = vscode.languages.registerCodeLensProvider(
    pythonDocumentSelector,
    processSwitchLensProviderImpl
  );
  context.subscriptions.push(processSwitchLensProvider);

  // The file-top modified-time mirror has merged into the hot-reload status mirror (FILE-TIME-001, 2026-11-25 user ruling:
  // the two first-line mirrors merge, modified time becomes a tail segment of the hot-reload mirror, no longer its own line). The independent
  // kbengine.codeLens.fileModifiedTime switch key retires (CONFIG-DEDUP style: key deleted,
  // docs notes merged into the destination; shared.ts readers keep the hidden override so no dead switch remains)

  // Engine SPI function marker mirror (KODE-CFG-015, user order 2026-11-03): module-level entry functions invoked by the engine in SPI
  // mode (the getEntryScript() 36-method table, KODE-CFG-012)
  // get a "Engine SPI · <method> · <trigger point>" label on the declaration line; the component role derives from the config's
  // entryScripts (falling back to path heuristics while derivation is not ready); plain functions and off-table methods get none;
  // independent switch kbengine.codeLens.engineSpi
  const engineSpiCodeLensProviderImpl = new EngineSpiCodeLensProvider();
  const engineSpiCodeLensProvider = vscode.languages.registerCodeLensProvider(
    pythonDocumentSelector,
    engineSpiCodeLensProviderImpl
  );
  context.subscriptions.push(engineSpiCodeLensProvider, engineSpiCodeLensProviderImpl);
  // Mirror click only shows info (the engine-side call sites are not in this repo, no source to jump to): displays the SPI identity and trigger point
  const showEngineSpiCommand = vscode.commands.registerCommand(
    'kbengine.python.showEngineSpi',
    (uri?: vscode.Uri, _line?: number, methodName?: string, title?: string) => {
      void vscode.window.showInformationMessage(
        title ?? `引擎 SPI · ${methodName ?? ''}`
      );
    }
  );
  context.subscriptions.push(showEngineSpiCommand);

  // Event callback markers (batch 154 split out of the RPC mirror chain's return value into an independent registration): at addEvent/
  // registerEvent callback def declarations label "event callback · EV_X", at emitEvent label the
  // listener count; independent switch kbengine.codeLens.eventCallbacks, independent of RPC
  // IDE-EVT-012: event CodeLens reuses the unified file index (exactly one full-repo scan entry)
  // Pre-start stagger window: after activation, wait for the cold window (first query/first scan/Pylance init) to pass before queueing the full scan
  const WORKSPACE_PRESTART_GRACE_MS = 8_000;
  const sharedWorkspaceIndex = new WorkspaceIndex();
  const eventCodeLensProviderImpl = new EventCodeLensProvider(sharedWorkspaceIndex);
  const eventCodeLensProvider = vscode.languages.registerCodeLensProvider(
    pythonDocumentSelector,
    eventCodeLensProviderImpl
  );
  context.subscriptions.push(eventCodeLensProvider, eventCodeLensProviderImpl);
  context.subscriptions.push(sharedWorkspaceIndex);
  // IDE-AUD-036: the shared event index (WorkspaceIndex) also receives the unified root-removal notification — cache entries under that root
  // are surgically removed, in-flight B replies are invalidated by version, other roots kept as-is (R2-F11 covers the shared event index).
  context.subscriptions.push(
    { dispose: rootRemovals.subscribe(event => { sharedWorkspaceIndex.removeRoot(event.rootPath); }) }
  );
  // EVT-012 cold path (2026-10-28 audit remediation; revised same day by joint on-site re-verification): the shared index's
  // first scan moved up to the startup-time background queue (same gating and scan alignment as the KBEngine feature), so the first interaction
  // CodeLens is no longer the trigger for a full-repo scan. Queueing at the instant of activation would make that task collide with the python first scan
  // /file discovery inside the same cold window (joint on-site re-verification: cold first query 1189ms→2526ms with 0
  // targets in budget), hence the 8s stagger delay — the first-use interactive scan (RequestLocal) goes first, and pre-start only
  // fills in after the cold window. Workspaces outside the gate stay lazy: a pure Python repo without event calls gets zero background scanning.
  void shouldStartKbEngineIndexing().then(gated => {
    if (!gated) { return; }
    const grace = setTimeout(() => {
      void indexScheduler.enqueue({
        kind: 'non-interactive',
        priority: IndexTaskPriority.NonInteractive,
        run: async () => {
          try {
            await sharedWorkspaceIndex.ensureStarted();
          } catch {
            // A failed first scan does not drag down startup: the interactive side can still rescan on demand at first use (idempotent)
          }
        }
      }).wait.catch(() => undefined);
    }, WORKSPACE_PRESTART_GRACE_MS);
    context.subscriptions.push({ dispose: (): void => clearTimeout(grace) });
  });

  // Reverse reference scan mirror for types.xml type declaration lines (batch 134 user ruling "shape + reference back-scan
  // CodeLens"): real usages listed above the declaration line (entity.property → persisted table.column), clicking opens
  // the schema document at that column; an independent switch kbengine.codeLens.typesXml since batch 154.
  // IDE-ARC-005: the def/types.xml/entities.xml full-repo watchers belong to the assembly module for unified
  // creation/disposal (providers never build a second set of full-repo services), with impl instances also going into subscriptions
  const typesXmlCodeLensProviderImpl = new TypesXmlCodeLensProvider();
  const typesXmlCodeLensProvider = vscode.languages.registerCodeLensProvider(
    [{ language: 'xml', scheme: 'file', pattern: '**/types.xml' }],
    typesXmlCodeLensProviderImpl
  );
  context.subscriptions.push(typesXmlCodeLensProvider, typesXmlCodeLensProviderImpl);
  context.subscriptions.push(
    registerTypeStorageIndexWatchers(() => typesXmlCodeLensProviderImpl.fireConfigurationChanged())
  );

  const userTypeSerializationCodeLensProviderImpl = new UserTypeSerializationCodeLensProvider();
  const userTypeSerializationCodeLensProvider = vscode.languages.registerCodeLensProvider(
    pythonDocumentSelector,
    userTypeSerializationCodeLensProviderImpl
  );
  context.subscriptions.push(userTypeSerializationCodeLensProvider, userTypeSerializationCodeLensProviderImpl);
  context.subscriptions.push(vscode.commands.registerCommand(
    'kbengine.userTypeSerialization.show',
    async (title?: string, xmlFile?: string, xmlLine?: number) => {
      if (!xmlFile) {
        void vscode.window.showInformationMessage(title ?? 'user_type 序列化契约');
        return;
      }
      // CustomTypeInfo.line is 1-based (same as TypesXmlRuntimeClassReference.line;
      // pythonDefinition navigates with `reference.line - 1`) → convert to 0-based Position.
      const line = Math.max(0, (xmlLine ?? 1) - 1);
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(xmlFile));
      const pos = new vscode.Position(Math.min(line, doc.lineCount - 1), 0);
      await vscode.window.showTextDocument(doc, {
        selection: new vscode.Range(pos, pos),
        preview: true
      });
    }
  ));

  // Source mirror for generated stubs (T-05): the original types.xml line is kept above declaration/field lines; clicking
  // jumps straight to the original declaration; deriving the source from generated line numbers is forbidden.
  const generatedSourceLensProviderImpl = new GeneratedSourceCodeLensProvider(
    PYTHON_TYPE_STUB_FILE_NAME,
    buildPythonTypeStubPlan(
      getCustomTypeInfos(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '')
    ).entries,
    [],
    // KR-AUD-78: the source mirror uses the real line mapping recorded at render time, no longer hardcoding 0/2
    buildPythonTypeStubLineMap(
      buildPythonTypeStubPlan(
        getCustomTypeInfos(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '')
      ).entries
    )
  );
  const generatedSourceLensProvider = vscode.languages.registerCodeLensProvider(
    pythonDocumentSelector,
    generatedSourceLensProviderImpl
  );
  context.subscriptions.push(generatedSourceLensProvider);

  // types.xml data type inlay hints (batch 154 user order todo:7): on the python side,
  // self.<property> accesses render the def-declared <Type> value in place, same index as property F12;
  // one independent switch kbengine.inlayHints.typeData (default on); inlay has no change event,
  // the provider reads config fresh and it applies on the next render — no config listener fire needed
  const typeInlayHintsProviderInstance = new PythonTypeInlayHintsProvider(
    entityMappingManager, dataDictIndex, dictValueTypes
  );
  const typeInlayHintsProvider = vscode.languages.registerInlayHintsProvider(
    pythonDocumentSelector,
    typeInlayHintsProviderInstance
  );
  context.subscriptions.push(typeInlayHintsProvider);
  // Root fix for slow first display (2026-11-27 user feedback): cold-start first answer degrades under a 1s budget while the index
  // finishes in the background and fires onDidChangeInlayHints — VS Code automatically re-pulls visible-range hints, no
  // need for the user to move the cursor. Notify as soon as initialScan completes (idempotent; also on failure, to avoid waiting forever).
  void entityMappingManager.onIndexReady().finally(() => {
    typeInlayHintsProviderInstance.notifyIndexReady();
  });

  // KODE-SYN-005: optional domain markers for KBEngine symbols (lightweight decoration pilot) — four surfaces: def properties/
  // RPC receivers/lifecycle hooks/identified data dictionary keys; the editor decoration layer coexists layered with
  // Pylance (no semantic token namespace used; the RUST-148 default-off decision
  // is preserved); independent switch kbengine.domainMarkers.enabled (default off, optional pilot);
  // a parse miss or a not-ready index always means zero decoration, no guessing
  setupKbengineDomainMarkers(context, { entityMappingManager, dataDictIndex });

  // Built-in property inline type hints (user order 2026-10-21 shape-upgrade item (3)): self.<builtin property>
  // accesses get a `: <type>` inlay on the same hit base as hover; independent switch
  // kbengine.python.builtinTypeInlayHints (default on), further double-gated by
  // kbengine.entity.builtinProperties; the provider reads config fresh and it applies on the next render
  const builtinTypeInlayHintsProvider = vscode.languages.registerInlayHintsProvider(
    pythonDocumentSelector,
    new KBEngineBuiltinTypeInlayHintsProvider(entityMappingManager)
  );
  context.subscriptions.push(builtinTypeInlayHintsProvider);

  // def function parameter inlay (at the definition point, user order 2026-10-27 task 2): inside entity script blocks,
  // unannotated parameters after `def foo(self, a, b):` render the def <Arg> type, direction flipped to the definition point;
  // independent switch kbengine.inlayHints.defParams (default on), provider reads config fresh
  // and it applies on the next render, no config listener fire needed
  const defParamInlayHintsProvider = vscode.languages.registerInlayHintsProvider(
    pythonDocumentSelector,
    new DefParamInlayHintsProvider(entityMappingManager)
  );
  context.subscriptions.push(defParamInlayHintsProvider);

  // C-22 def property read-only view inlay (comment-anchor form): the whole-line comment anchor
  // `# kode:props-from-def` gets the entity's def root-level property list rendered at end of line (pure render, source of truth
  // = the .def); independent switch kbengine.inlayHints.defProps (default on), provider reads
  // config fresh and it applies on the next render, no config listener fire needed
  const defPropsInlayHintsProvider = vscode.languages.registerInlayHintsProvider(
    pythonDocumentSelector,
    new DefPropsInlayHintsProvider(entityMappingManager)
  );
  context.subscriptions.push(defPropsInlayHintsProvider);

  // RUST-144 batch 4 semantic tokens: python structural symbols (class/function/method/
  // parameter/macro+declaration/async) handed to VSCode semantic highlighting; the decision core is in
  // backend/semanticTokens.ts (same source as the Rust golden comparison), types/modifiers all use
  // standard builtin names with no contributes declaration surface; independent switch kbengine.semanticTokens.
  // enabled defaults off (python semantic tokens usually come from Pylance; per the conflict matrix
  // this stays opt-in until the RUST-148 ruling), cached per document version inside the provider (batch 3 cost evaluation
  // conclusion: recompute only happens on version change); reads config fresh and applies on the next request
  const semanticTokensProvider = vscode.languages.registerDocumentSemanticTokensProvider(
    pythonDocumentSelector,
    new SemanticTokensProvider(),
    buildSemanticTokensLegend()
  );
  context.subscriptions.push(semanticTokensProvider);

  // KODE-CFG-017-R inferred stub inlay hints: where a source line lacks an
  // annotation but the pyrefly-generated stub (stubs/generated) carries
  // `: <type>` / `-> <type>`; gate = infer.enabled, stubs read-only
  const inferredTypeInlayHintsProvider = vscode.languages.registerInlayHintsProvider(
    pythonDocumentSelector,
    new GeneratedStubTypeInlayHintsProvider()
  );
  context.subscriptions.push(inferredTypeInlayHintsProvider);

  // cellData copied-property hints (folded in from the 2026-11-10 user bug report): on the base side,
  // the y in self.y = self.cellData["x"] is a copy of the cell-side def field x; the assignment line and
  // bare accesses show faint small text "copied property x: <type> · <domains>"; at cellData["key"]
  // render the key's def face. The analysis core is shared with the direction-violation diagnostics; never underlined (user order),
  // independent switch kbengine.inlayHints.propertyShadow (default on), further gated by
  // kbengine.propertyDirectionDiagnostics; provider reads config fresh
  // and it applies on the next render, no config listener fire needed
  const propertyShadowInlayHintsProvider = vscode.languages.registerInlayHintsProvider(
    pythonDocumentSelector,
    new KBEnginePropertyShadowInlayHintsProvider(entityMappingManager)
  );
  context.subscriptions.push(propertyShadowInlayHintsProvider);

  // KVAL-08: translation inlays are read-only and operate on the visible Python range. Until a
  // workspace supplies an explicit localization binding resolver, this provider returns no hints.
  const localizedTextInlayProviderInstance = new LocalizedTextInlayHintsProvider(
    deps.localizedTextResolver, deps.localizedTextChanged, document => {
      const config = vscode.workspace.getConfiguration('kbengine.localization', document.uri);
      return config.get<boolean>('enabled', false) && config.get<boolean>('inlayHints', true);
    }
  );
  const localizedTextInlayHintsProvider = vscode.languages.registerInlayHintsProvider(
    pythonDocumentSelector,
    localizedTextInlayProviderInstance
  );
  context.subscriptions.push(localizedTextInlayHintsProvider);
  context.subscriptions.push({ dispose: () => localizedTextInlayProviderInstance.dispose() });
  const localizedTextHoverProvider = vscode.languages.registerHoverProvider(
    pythonDocumentSelector,
    new LocalizedTextHoverProvider(deps.localizedTextHoverResolver)
  );
  context.subscriptions.push(localizedTextHoverProvider);
  const localizedTextDefinitionProvider = vscode.languages.registerDefinitionProvider(
    pythonDocumentSelector,
    new LocalizedTextDefinitionProvider(deps.localizedTextDefinitionResolver)
  );
  context.subscriptions.push(localizedTextDefinitionProvider);

  // Batch (3): Proxy internal property hints (__ACCOUNT_NAME__/__PASSWORD__ → "internal property ·
  // Proxy" + navigation to the project copy Proxy.pyi). The jump surface uses batch 142's three-tier source resolution chain
  // (settings > environment variables > managed default); copies under a user-designated directory are equally jumpable
  const proxyInternalAttrHintsProvider = vscode.languages.registerInlayHintsProvider(
    pythonDocumentSelector,
    new KBEngineProxyInternalAttrHintsProvider({
      resolveProxyPyiPath: (document: vscode.TextDocument): string | null => {
        const folder = vscode.workspace.getWorkspaceFolder(document.uri);
        if (!folder) {
          return null;
        }
        const resolved = resolveStubDir(folder.uri.fsPath, {
          setting: readStubDirSetting(),
          managedDir: resolveManagedDirName(readManagedDirSetting()).name
        });
        const proxyPyiPath = `${resolved.dir}/KBEngine/${PROXY_INTERNAL_PYE_FILE_NAME}`;
        return fs.existsSync(proxyPyiPath) ? proxyPyiPath : null;
      }
    })
  );
  context.subscriptions.push(proxyInternalAttrHintsProvider);

  const callHierarchyProvider = vscode.languages.registerCallHierarchyProvider(
    [
      ...definitionNavigationSelector,
      { language: 'python', scheme: 'file' }
    ],
    new KBEngineCallHierarchyProvider(entityMappingManager)
  );
  context.subscriptions.push(callHierarchyProvider);

  // IDE-NAV-001: def-native references query (Shift+F12) — reuses the unified symbol identity chain,
  // reference sites = python call sites (the existing getIncomingPythonMethodCalls surface)
  const referencesImpl = new KBEngineReferencesProvider(entityMappingManager, dataDictIndex);
  const referencesProvider = vscode.languages.registerReferenceProvider(
    defDocumentSelector,
    referencesImpl
  );
  context.subscriptions.push(referencesProvider);
  // Python references share the engine resolver and add scoped Python bindings.
  const pythonReferencesProvider = vscode.languages.registerReferenceProvider(
    { language: 'python', scheme: 'file' },
    {
      async provideReferences(document, position, context, token) {
        prioritizeInteraction();
        const started = Date.now();
        const request = createLinkedCancellationToken(token);
        let source = 'engine';
        try {
          const query = async () => {
            if (token.isCancellationRequested) return null;
            const method = localMethod(document, position, true);
            if (!method) {
              const result = await referencesImpl.provideReferences(document, position, context, request.token);
              if (result?.length || request.token.isCancellationRequested) return result;
            }
            // Activation alone does not prove Pylance returned any references.
            // VS Code merges matching ranges from the registered providers.
            const binding = method ?? await moduleBinding(document, position, request.token, navigationIndex(document));
            if (!binding) {
              source = pylanceActive() ? 'no-kode-binding/pylance-active' : 'unresolved';
              return null;
            }
            source = 'local-' + binding.kind;
            return context.includeDeclaration ? [binding.declaration, ...binding.references] : binding.references;
          };
          const result = await raceWithBudget('references:request', query(), 950, token, request.cancel);
          const status = token.isCancellationRequested ? 'cancelled'
            : request.token.isCancellationRequested ? 'timeout' : result?.length ? 'hit' : 'empty';
          jumpLog('info', () => `references source=${source} status=${status} count=${result?.length ?? 0} elapsed=${Date.now() - started}ms`);
          return result;
        } catch (error) {
          jumpLog('info', () => `references source=${source} error=${String(error)} elapsed=${Date.now() - started}ms`);
          throw error;
        } finally {
          request.dispose();
        }
      }
    }
  );
  context.subscriptions.push(pythonReferencesProvider);
  // IDE-NAV-017: types.xml symbol reference query (Shift+F12) — same
  // instance reused, selector pinned to types.xml only (entities.xml goes
  // through the IDE-REF-005 registration face below, not this face).
  const typesXmlReferencesProvider = vscode.languages.registerReferenceProvider(
    { language: 'xml', scheme: 'file', pattern: '**/types.xml' },
    referencesImpl
  );
  context.subscriptions.push(typesXmlReferencesProvider);
  // IDE-REF-005/006: entities.xml entity-registration references and
  // alias.xml alias-declaration references (Shift+F12) — same instance
  // dispatches by document face (registration face for entities.xml,
  // declaration-bound use sites for alias.xml).
  const entitiesXmlReferencesProvider = vscode.languages.registerReferenceProvider(
    { language: 'xml', scheme: 'file', pattern: '**/entities.xml' },
    referencesImpl
  );
  context.subscriptions.push(entitiesXmlReferencesProvider);
  const aliasXmlReferencesProvider = vscode.languages.registerReferenceProvider(
    { language: 'xml', scheme: 'file', pattern: '**/alias.xml' },
    referencesImpl
  );
  context.subscriptions.push(aliasXmlReferencesProvider);

  // KODE-SYN-003: direct alias.xml editing — type completion and jump at an entry's target position.
  // Resolvable domain = builtins + types.xml registered surface + entries declared earlier in this file (same alignment as the engine's single-pass load order;
  // later text / forward references are not served); the structural diagnostics surface lives in the diagnostics lane at
  // scheduleAliasDiagnostics; this spot only attaches the completion/jump provider pair.
  const aliasXmlCompletionProvider = vscode.languages.registerCompletionItemProvider(
    { language: 'xml', scheme: 'file', pattern: '**/alias.xml' },
    {
      async provideCompletionItems(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
      ) {
        const operation = startLanguageServiceOperation('completion', {
          fileKind: 'alias',
          documentVersion: document.version
        });
        try {
          if (token.isCancellationRequested) {
            operation.end('cancelled');
            return null;
          }
          const items = await provideAliasXmlCompletionItems(document, position);
          operation.end('ok');
          return items;
        } catch (error) {
          operation.end('error');
          throw error;
        }
      }
    }
  );
  context.subscriptions.push(aliasXmlCompletionProvider);
  const aliasXmlDefinitionProvider = vscode.languages.registerDefinitionProvider(
    { language: 'xml', scheme: 'file', pattern: '**/alias.xml' },
    {
      async provideDefinition(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
      ) {
        prioritizeInteraction();
        const operation = startLanguageServiceOperation('definition', {
          fileKind: 'alias',
          documentVersion: document.version
        });
        try {
          if (token.isCancellationRequested) {
            operation.end('cancelled');
            return null;
          }
          const locations = await provideAliasXmlDefinition(document, position);
          operation.end('ok');
          return locations;
        } catch (error) {
          operation.end('error');
          throw error;
        }
      }
    }
  );
  context.subscriptions.push(aliasXmlDefinitionProvider);

  // IDE-NAV-005: def document symbols (Outline) — Properties/three-method section containers plus declarations within sections
  const documentSymbolProvider = vscode.languages.registerDocumentSymbolProvider(
    defDocumentSelector,
    new KBEngineDocumentSymbolProvider()
  );
  context.subscriptions.push(documentSymbolProvider);

  // IDE-NAV-006: workspace symbols (Ctrl+T) — prefix query over indexed def symbols, zero full-repo scanning
  const workspaceSymbolProvider = vscode.languages.registerWorkspaceSymbolProvider(
    new KBEngineWorkspaceSymbolProvider(entityMappingManager)
  );
  context.subscriptions.push(workspaceSymbolProvider);

  // IDE-NAV-007: Go to Implementations — def methods produce the implementation list by exact declaration identity
  const implementationProvider = vscode.languages.registerImplementationProvider(
    defDocumentSelector,
    new KBEngineImplementationProvider(entityMappingManager)
  );
  context.subscriptions.push(implementationProvider);

  // Register rename provider (F2 rename of .def properties/methods; for the references surface see the defRenamer header comment)
  // IDE-NAV-011: property rename rewrites resolved python self accesses, injecting the manager
  const renameProvider = vscode.languages.registerRenameProvider(
    defDocumentSelector,
    new KBEngineRenameProvider(entityMappingManager)
  );
  context.subscriptions.push(renameProvider);

  // Register intellisense providers for Python files (properties and methods coming from the .def)
  // PR1 instrumentation: completion (python surface).
  const pythonCompletionImpl = new PythonCompletionProvider(entityMappingManager, getEngineApiCatalog());
  const pythonCompletionProvider = vscode.languages.registerCompletionItemProvider(
    { language: 'python', scheme: 'file' },
    {
      async provideCompletionItems(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken,
        _context: vscode.CompletionContext
      ) {
        const operation = startLanguageServiceOperation('completion', {
          fileKind: 'python',
          documentVersion: document.version
        });
        try {
          const version = document.version;
          const result = await pythonCompletionImpl.provideCompletionItems(document, position, token);
          if (token.isCancellationRequested || document.version !== version) {
            operation.end('cancelled');
            return null;
          }
          operation.end(emptyResultStatus(result));
          return result;
        } catch (error) {
          operation.end('error');
          throw error;
        }
      }
    },
    '.' // Triggered when typing .
  );
  context.subscriptions.push(pythonCompletionProvider);
  return {
    kbengineHoverImpl,
    pythonDefinitionImpl,
    pythonClassIndex,
    indexEventCoalescer,
    startKbEngineIndexing,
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
  };
}
