import { projectFolders, projectRoots } from '../projectContext';
// SRC-001 L7: generators/project layer (KODE-ARCH-002 pure move). The region contains the Python ecosystem
// wiring (stub export / extraPaths sync), debug.json bootstrap and managed-dir watcher, code
// generators and project wizards, client SDK generation, and profile switching feeding index inputs. Assembly order is
// preserved at the composition root call sites; registrations go straight into context.subscriptions (dispose ownership unchanged);
// entityMappingManager/quickActionManager (coreServices and views L5 handles) and
// pythonClassIndex/watchPythonIndex (L2 languageServices handles) are injected via
// deps; isPythonMroJumpEnabled is a direct pure-module import. Besides codeGenerator,
// (disposed at deactivate) the region has no backward consumers and returns only codeGenerator.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { DEBUG_CONFIG_CHANNEL_NAME, ensureDebugConfig, fileSystemBootstrapDeps, type EnsureDebugConfigResult } from '../backend/debugConfigBootstrap';
import { GeneratedSourceCodeLensProvider } from '../generatedSourceLenses';
import { KBEngineCodeGenerator } from '../codeGenerator';
import { exportKbeStubs, fileSystemStubExportDeps, PYTHON_STUB_EXPORT_ENABLED_DEFAULT, PYTHON_STUB_EXPORT_SETTING, readManagedDirSetting, resetKbeStubs, resolveKbengineStubTemplateRoot, resolveManagedDirName } from '../pythonStubExport'
import { legacyInferredMirrorPaths } from '../backend/managedDir';
import { confineAbsolutePath } from '../backend/pathConfine';
import { activateInferPipeline } from '../inferPipeline';
import { bindSdkGenerationToProfile } from '../sdk-gen/sdkGenerationProfile';
import { buildEntityTypeMethodReturns, buildEntityTypeStubLineMap, buildEntityTypeStubPlan, exportEntityTypeStubs } from '../entityTypeStubs';
import type { EntityMethodReturnResolution } from '../backend/entityMethodTypeFacts';
import { bumpRootConfigGeneration } from '../rootConfigGeneration';
import { createDemoGameProject, createMinimalProject } from '../projectCreate';
import { disableJsoncAssociation, syncJsoncAssociation } from '../jsoncAssociation';
import { buildPythonTypeStubPlan, exportPythonTypeStubs } from '../pythonTypeStubs';
import { fileSystemScriptRootDeps, syncPythonExtraPaths } from '../pythonExtraPaths';
import { getCustomTypeInfos } from '../definitionWorkspace';
import { getDefinitionWorkspaceLayout, getRegisteredEntities, readWorkspaceTextFile } from '../definitionWorkspace';
import { getExternalScanRoots, resetScanRootCache, resolveAssetsRootForWorkspace, setActiveProfileScanRoot } from '../scanRoots';
import { getIndexScanRoots } from '../scanRoots';
import { importExistingProject } from '../projectImport';
import { runProjectWizard } from '../projectWizard';
import { ProjectProfileStore } from '../projectProfiles';
import {
  IMPORT_SHARED_PROFILE_COMMAND,
  SHARE_DEV_PROFILE_COMMAND,
  runImportSharedDevProfileCommand,
  runShareDevProfileCommand,
  type SharedDevProfileCommandDeps
} from '../sharedDevProfileCommands';
import { SHARED_DEV_PROFILES_RELATIVE_PATH } from '../backend/sharedDevProfile';
import { isPythonMroJumpEnabled } from '../languageProviders';
import { registerTypePreviewView, openTypePreviewSource, buildTypePreviewModel } from '../typePreviewView';
import { makeSdkEngineTrace } from '../sdk-gen/sdkGenerationTrace';
import { offerDemoGameScaffoldFromVscode } from '../demoGameScaffoldPrompt';
import { onDidChangeActiveProfile, resolveActiveProfile, selectActiveProfile } from '../activeProfile';
import { readEngineApiMetadata } from '../backend/engineApiMetadata';
import { resolveDemoGameTemplateRoot } from '../demoGameTemplate';
import { runClientSdkGenerateCommand } from '../sdk-gen/clientSdkGenerator';
import { runGeneratorFormWizard } from '../generatorForms';
import { registerEntityCreateCommands } from '../entityCreateCommands';
import { shouldStartKbEngineIndexing } from '../workspaceGate';
import type { EntityMapping, EntityMappingManager } from '../entityMapping';
import type { QuickActionManager } from '../quickActions';
import type { PythonClassIndex } from '../backend/pythonClassIndex';
import {
  isManagedDirPath,
  managedDirDeletionRequiresRegeneration,
  managedDirRoots,
  ManagedDirRegenScheduler
} from '../backend/managedDirSelfWrites';

export interface GeneratorsDeps {
  context: vscode.ExtensionContext;
  entityMappingManager: EntityMappingManager;
  quickActionManager: QuickActionManager;
  pythonClassIndex: PythonClassIndex;
  pythonDocumentSelector: ReadonlyArray<vscode.DocumentFilter | string>;
  watchPythonIndex: () => void;
  prepareConfigTypeStubs: (root?: string) => Promise<void>;
}

export interface GeneratorsShared {
  codeGenerator: KBEngineCodeGenerator;
}

export function activateGenerators(deps: GeneratorsDeps): GeneratorsShared {
  const { context, entityMappingManager, quickActionManager, pythonClassIndex, pythonDocumentSelector, watchPythonIndex, prepareConfigTypeStubs } = deps;
  const templateRoot = resolveKbengineStubTemplateRoot(context.extensionPath);
  const generatePythonStubs = async (manual = false, root?: string): Promise<boolean> => {
    const enabled = vscode.workspace.getConfiguration('kbengine', root ? vscode.Uri.file(root) : undefined)
      .get<boolean>(PYTHON_STUB_EXPORT_SETTING, PYTHON_STUB_EXPORT_ENABLED_DEFAULT);
    const roots = manual ? undefined : root ? new Set([root]) : projectRoots();
    if (roots?.size === 0) { return false; }
    const shouldExport = manual || enabled;
    if (shouldExport) {
      await exportKbeStubs(fileSystemStubExportDeps, { roots, manual, silent: !manual, templateRoot });
      await exportPythonTypeStubs(fileSystemStubExportDeps, { roots, silent: true });
    }
    await syncPythonExtraPaths(context, fileSystemScriptRootDeps, { roots, silent: !manual });
    if (shouldExport && enabled && vscode.workspace.workspaceFolders?.length) {
      await entityMappingManager.waitForInitialScan();
      await exportEntityTypeStubs(entityMappingManager, fileSystemStubExportDeps, {
        roots, silent: !manual, validateInBackground: !manual,
        methodReturnResolver: async workspaceRoot => (await resolveMethodReturns(workspaceRoot)).returns
      });
    }
    return shouldExport && enabled;
  };
  // Python ecosystem wiring (inventory G1/G2): first export .kbengine/stubs/KBEngine.pyi
  // (triggers symbol indexing, inventory G2), then sync python.analysis.extraPaths (scripts root
  // + stub dir, inventory G1) — the order guarantees stubs land in extraPaths on first activation.
  // Zero prompts during activation so window open stays undisturbed; the command palette keeps a manual rerun entry (the stub export command
  // chains one sync after export, so new dirs take effect immediately).
  const syncPythonExtraPathsCommand = vscode.commands.registerCommand(
    'kbengine.python.syncExtraPaths',
    () => syncPythonExtraPaths(context)
  );
  context.subscriptions.push(syncPythonExtraPathsCommand);
  // jsonc association for debug.json (user order 2026-10-27 item 2): wired silently once during activation,
  // the command palette only keeps a disable entry (reclaim managed keys + flip the switch; re-enable = set back to true and reload)
  const jsoncAssociationOffCommand = vscode.commands.registerCommand(
    'kbengine.jsoncAssociation.off',
    () => disableJsoncAssociation(context)
  );
  context.subscriptions.push(jsoncAssociationOffCommand);
  // DEF-RETURN-STUB follow-up: the two consumer faces (type preview tree + generated-source
  // lenses) share the export's method-return annotation set — resolved once per workspace,
  // cached against declaration and implementation file versions, best-effort (a miss degrades to
  // unknown/Any exactly like the export). The plan consumers below build the
  // same plan shape as the export, so the displayed `-> T` matches entity_types.pyi on disk.
  const methodReturnsCache = new Map<string, { key: string; returns: ReadonlyMap<string, EntityMethodReturnResolution> }>();
  const methodReturnsInFlight = new Map<string, { key: string; promise: Promise<ReadonlyMap<string, EntityMethodReturnResolution>> }>();
  // Fingerprint method declarations plus the source files that can contribute return evidence;
  // edits to ReturnType or an implementation body must invalidate the shared TypeFact snapshot.
  const methodReturnsKey = (mappings: readonly EntityMapping[]): string => mappings.map(mapping => {
    const directory = path.dirname(mapping.defFile);
    const files = new Set([mapping.defFile, mapping.pythonFile, ...mapping.pythonFiles,
      path.join(directory, 'types.xml'), path.join(directory, 'alias.xml')]);
    const fileVersions = [...files].sort().map(file => {
      try {
        const stat = fs.statSync(file);
        return `${file}:${stat.size}:${stat.mtimeMs}`;
      } catch {
        return `${file}:missing`;
      }
    });
    return JSON.stringify([mapping.name, mapping.methods, fileVersions]);
  }).sort().join('|');
  const resolveMethodReturns = async (
    workspaceRoot: string
  ): Promise<{ key: string; returns: ReadonlyMap<string, EntityMethodReturnResolution> }> => {
    const roots = [...new Set([workspaceRoot, resolveAssetsRootForWorkspace(workspaceRoot)].filter(Boolean))];
    const mappings = entityMappingManager.getAllMappings().filter(mapping =>
      [mapping.defFile, mapping.pythonFile, ...mapping.pythonFiles].some(file => roots.some(root => {
        const relative = path.relative(root, file);
        return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
      }))
    );
    if (mappings.length === 0) {
      return { key: '', returns: new Map() };
    }
    const key = `${path.resolve(workspaceRoot)}\n${methodReturnsKey(mappings)}`;
    if (methodReturnsCache.get(workspaceRoot)?.key === key) {
      return { key, returns: methodReturnsCache.get(workspaceRoot)!.returns };
    }
    if (methodReturnsInFlight.get(workspaceRoot)?.key === key) {
      return methodReturnsInFlight.get(workspaceRoot)!.promise.then(returns => ({ key, returns }));
    }
    const flight: { key: string; promise: Promise<ReadonlyMap<string, EntityMethodReturnResolution>> } = {
      key,
      promise: Promise.resolve(new Map())
    };
    const promise = (async (): Promise<ReadonlyMap<string, EntityMethodReturnResolution>> => {
      try {
        const returns = await buildEntityTypeMethodReturns(
          workspaceRoot,
          mappings,
          entityMappingManager,
          fileSystemStubExportDeps
        );
        if (methodReturnsInFlight.get(workspaceRoot) === flight) { methodReturnsCache.set(workspaceRoot, { key, returns }); }
        return returns;
      } catch {
        // enrichment is best-effort: a failed set is not cached; the plan renders unknown as Any
        // and the next view refresh retries instead of poisoning the cache forever
        return new Map();
      } finally {
        if (methodReturnsInFlight.get(workspaceRoot) === flight) { methodReturnsInFlight.delete(workspaceRoot); }
      }
    })();
    flight.promise = promise;
    methodReturnsInFlight.set(workspaceRoot, flight);
    return promise.then(returns => ({ key, returns }));
  };
  // Refresh relay set right after the preview handle exists (the resolution promise may
  // settle before this function's synchronous tail finishes only via microtasks — never
  // before — but going through the relay keeps the reference order explicit).
  let refreshTypePreview: () => void = () => undefined;
  // The enrichment refresh must not re-trigger itself: only the first application of a
  // given fingerprint refreshes, later getModel calls with the same key stay quiet.
  let appliedMethodReturnsKey: string | null = null;
  const exportKbeStubsCommand = vscode.commands.registerCommand(
    'kbengine.python.exportStubs',
    async () => {
      await generatePythonStubs(true);
      await prepareConfigTypeStubs();
      typePreviewHandle.refresh();
    }
  );
  context.subscriptions.push(exportKbeStubsCommand);
  // Batch 3 (user order 2026-11-11): under the copy-if-absent iron rule, overwriting only happens via the explicit reset command
  // and requires user confirmation — same-named template files are deleted then re-copied from templates; files outside templates are untouched
  const resetKbeStubsCommand = vscode.commands.registerCommand(
    'kbengine.python.resetStubs',
    async () => {
      await resetKbeStubs(fileSystemStubExportDeps, {
        templateRoot
      });
      await syncPythonExtraPaths(context);
    }
  );
  context.subscriptions.push(resetKbeStubsCommand);
  // types.xml custom type stubs (docs/design/def-pyi-stubs.md §6): the kbe_types.pyi split file and
  // KBEngine.pyi share one switch and one dir; after the command exports, it chains one sync so the new dir takes effect immediately
  const exportPythonTypeStubsCommand = vscode.commands.registerCommand(
    'kbengine.python.exportTypeStubs',
    async () => {
      await exportPythonTypeStubs();
      await syncPythonExtraPaths(context);
      typePreviewHandle.refresh();
    }
  );
  context.subscriptions.push(exportPythonTypeStubsCommand);
  // RUST-167 type preview (API type tree / typing coverage / missing mappings / source jump): data is not
  // cached — getChildren and the refresh command compute via getModel (entity registry + custom type
  // registry); the export command chains one refresh at the end; jumps always target real source lines; if unresolvable, honestly skip the jump
  const typePreviewHandle = registerTypePreviewView({
    registerTreeDataProvider: (viewId, provider) => vscode.window.registerTreeDataProvider(viewId, provider),
    registerCommand: (id, callback) => vscode.commands.registerCommand(id, callback as never),
    openSource: openTypePreviewSource,
    getModel: () => {
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
      const customTypes = getCustomTypeInfos(workspaceRoot);
      const plan = buildPythonTypeStubPlan(customTypes);
      // DEF-RETURN-STUB follow-up: method leaves carry the resolved `-> T`; the entity
      // face is built synchronously and enriched best-effort — a still-pending or failed
      // resolution keeps unknown as Any until the shared return facts are available.
      const entityPlan = buildEntityTypeStubPlan(entityMappingManager.getAllMappings(), customTypes, { workspaceRoot });
      if (workspaceRoot) {
        void resolveMethodReturns(workspaceRoot).then(({ key, returns }) => {
          if (returns.size === 0 || appliedMethodReturnsKey === key) { return; }
          appliedMethodReturnsKey = key;
          const enriched = buildEntityTypeStubPlan(
            entityMappingManager.getAllMappings(),
            getCustomTypeInfos(workspaceRoot),
            { workspaceRoot, methodReturns: returns }
          ).entries;
          entityPlan.entries.splice(0, entityPlan.entries.length, ...enriched);
          refreshTypePreview();
        }).catch(() => undefined);
      }
      return buildTypePreviewModel({
        entities: entityPlan.entries,
        entityDefFiles: new Map(
          entityMappingManager.getAllMappings().map(mapping => [mapping.name, mapping.defFile])
        ),
        customTypes,
        typeEntries: plan.entries,
        typeSkipped: plan.skipped,
        typesXmlPath: customTypes.find(info => info.filePath.endsWith('/types.xml'))?.filePath
      });
    }
  });
  context.subscriptions.push(typePreviewHandle);
  refreshTypePreview = () => typePreviewHandle.refresh();
  const generatedEntityPlanEntries = buildEntityTypeStubPlan(
    entityMappingManager.getAllMappings(),
    getCustomTypeInfos(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '')
  ).entries;
  const generatedEntitySourceLensProviderImpl = new GeneratedSourceCodeLensProvider(
    'entity_types.pyi',
    [],
    generatedEntityPlanEntries,
    null,
    // KR-AUD-78: same as the python side — real line mapping recorded at render time
    buildEntityTypeStubLineMap(generatedEntityPlanEntries),
    // RUST-160: the def source mirror resolves the jump target from the entity registry defFile (old behavior always jumped
    // to types.xml, putting scalar property .def line numbers in the wrong file)
    new Map(entityMappingManager.getAllMappings().map(mapping => [mapping.name, mapping.defFile]))
  );
  const generatedEntitySourceLensProvider = vscode.languages.registerCodeLensProvider(
    pythonDocumentSelector,
    generatedEntitySourceLensProviderImpl
  );
  context.subscriptions.push(generatedEntitySourceLensProvider);
  // DEF-RETURN-STUB follow-up: the source-mirror lens shows the method face of the export;
  // once the annotation set settles, swap in the enriched plan + line map (updateEntityPlan
  // fires so an already-open entity_types.pyi re-queries its lenses immediately).
  if (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath) {
    const lensWorkspaceRoot = vscode.workspace.workspaceFolders[0].uri.fsPath;
    void resolveMethodReturns(lensWorkspaceRoot).then(({ returns }) => {
      if (returns.size === 0) { return; }
      const enrichedEntries = buildEntityTypeStubPlan(
        entityMappingManager.getAllMappings(),
        getCustomTypeInfos(lensWorkspaceRoot),
        { workspaceRoot: lensWorkspaceRoot, methodReturns: returns }
      ).entries;
      generatedEntitySourceLensProviderImpl.updateEntityPlan(
        enrichedEntries,
        buildEntityTypeStubLineMap(enrichedEntries)
      );
    }).catch(() => undefined);
  }
  const generateProjectStubs = activateInferPipeline(context, async root => {
    await generatePythonStubs(false, root);
    if (await shouldStartKbEngineIndexing()) {
      await prepareConfigTypeStubs(root);
    }
  }, projectRoots);
  void (async () => {
    await runStubExportChainSteps(
      [
        { label: 'JSONC 关联', run: async () => { if (projectRoots().size) { await syncJsoncAssociation(context, { silent: true }); } } },
        // The infer pipeline ignition (generateProjectStubs) must fire even
        // when an earlier step throws: it has its own master switch
        // (kbengine.infer.enabled, default on) and used to be swallowed by the
        // old single try-chain whenever generatePythonStubs threw, leaving
        // projectReady=false so the watcher path idled forever with zero
        // pyrefly calls (2026-12-02 user report). Ordering still holds on the
        // happy path: python stubs complete before pyrefly (search paths
        // ready); with stubExport=false the missing search-path dirs are
        // already skipped downstream.
        { label: '基础桩与配置类型后启动项目推断', run: async () => { await generateProjectStubs(); } }
      ],
      (label, error) => {
        console.error(`[kbengine] stub export step failed (${label}):`, error);
        void Promise.resolve(
          vscode.window.showWarningMessage(`KBEngine ${label}失败: ${(error as Error).message}`)
        ).catch(() => undefined);
      }
    );
  })();
  // Batch 143 (user ticket kode-debug-json.md): if `.kbengine/debug.json` is missing, generate an annotated
  // skeleton and fill quickActions from the script scan. Placed before the first-install scan — when the skeleton already has actions,
  // the first-install scan no longer asks the user again. The effective working directory and source land on the OUTPUT channel.
  const debugConfigChannel = vscode.window.createOutputChannel(DEBUG_CONFIG_CHANNEL_NAME);
  context.subscriptions.push(debugConfigChannel);
  let bootstrap: EnsureDebugConfigResult = {
    status: 'no-workspace',
    workspaceRoot: '',
    workspaceSource: null,
    scannedActions: 0
  };
  const bootstrapForKbEngineWorkspace = async (): Promise<void> => {
    if (!projectFolders().length) { return; }
    bootstrap = ensureDebugConfig(
      { ...fileSystemBootstrapDeps, log: (line: string): void => debugConfigChannel.appendLine(line) },
      {
        workspaceFolders: projectFolders().map(folder => ({
          name: folder.name,
          fsPath: folder.uri.fsPath
        })),
        scanRoots: projectFolders()
          .map(folder => resolveAssetsRootForWorkspace(folder.uri.fsPath))
          .filter((root): root is string => root.length > 0),
        managedDirName: resolveManagedDirName(readManagedDirSetting()).name
        // resolveManagedDirName rejects traversing values (audit 2026-12-27);
        // ensureDebugConfig re-checks the joined path against the workspace
        // root before any mkdir/write, so a rejected value can never escape.
      }
    );
    const firstRoot = projectFolders()[0]?.uri.fsPath ?? '';
    const assetsRoot = firstRoot ? resolveAssetsRootForWorkspace(firstRoot) : '';
    quickActionManager.setConfigurationRoots(bootstrap.workspaceRoot, assetsRoot ? [assetsRoot] : []);
    if (context.workspaceState) { void quickActionManager.offerScanOnActivate(); }
  };
  void bootstrapForKbEngineWorkspace().catch(error =>
    console.error('[kbengine] project bootstrap probe failed:', error)
  );
  // Managed dir auto-rebuild (task B, user order 2026-10-21): after the .kbengine dir (kbengine.managedDir
  // is configurable) is deleted, no window reload is needed; the next related event rebuilds the whole chain — KBEngine.pyi /
  // kbe_types.pyi / entity_types.pyi / debug.json are all content-compared with zero-write, or generated when missing,
  // so repeated triggers have no side effects. The watcher watches the managed dir itself and its contents, so deleting the dir still fires events.
  const bootstrapOptions = () => ({
    workspaceFolders: projectFolders().map(folder => ({
      name: folder.name,
      fsPath: folder.uri.fsPath
    })),
    scanRoots: projectFolders()
      .map(folder => resolveAssetsRootForWorkspace(folder.uri.fsPath))
      .filter((root): root is string => root.length > 0),
    managedDirName: resolveManagedDirName(readManagedDirSetting()).name
  });
  const regenerateManagedDirAssets = async (): Promise<void> => {
    if (!(await shouldStartKbEngineIndexing())) { return; }
    // RED-LINE-NO-USER-CODE-MIRROR (docs/red-lines.md): the deleted inferred/
    // mirror feature copied user source trees under the managed dir; workspaces
    // touched by old builds may still carry those copies. Sweep them before the
    // stub chain runs — the managed dir must hold only tool-derived artifacts.
    //
    // Audit 2026-12-27 (out-of-bounds delete, P0): `managedDir: ".."` used to make this loop
    // recursively delete `<workspace>/../inferred` — a directory outside every
    // workspace folder, never nominated by the user. Two independent guards now
    // stand between the setting and `fs.rmSync`: resolveManagedDirName rejects
    // traversing names (falls back to `.kbengine`), and every delete target must
    // re-prove it is inside one of the open workspace folders. A target that
    // fails either check is skipped with an honest log line — zero deletion
    // always wins over "cleaned up".
    const resolvedManagedDir = resolveManagedDirName(readManagedDirSetting());
    if (resolvedManagedDir.rejected) {
      debugConfigChannel.appendLine(
        `[kbengine] managedDir 配置值已拒绝并回退默认 ${resolvedManagedDir.name}: ${resolvedManagedDir.rejectedRaw ?? ''}(不得含 .. / 绝对路径 / 盘符 / UNC)`
      );
    }
    const workspaceRoots = [...projectRoots()];
    for (const legacyTree of legacyInferredMirrorPaths(
      workspaceRoots,
      resolvedManagedDir.name,
      candidate => fs.existsSync(candidate)
    )) {
      // Second, independent gate: the resolved absolute path must still be
      // inside a currently-open workspace folder (belt and braces — the list
      // builder already confines, this catches any future caller regression).
      const confinedTo = workspaceRoots
        .map(root => confineAbsolutePath(root, legacyTree))
        .find(candidate => candidate !== null);
      if (!confinedTo) {
        debugConfigChannel.appendLine(
          `[kbengine] 跳过疑似越界的 legacy 镜像清理(不在任何工作区内,零删除): ${legacyTree}`
        );
        continue;
      }
      try {
        fs.rmSync(confinedTo, { recursive: true, force: true });
        debugConfigChannel.appendLine(`[kbengine] removed legacy user-code mirror tree (red line): ${confinedTo}`);
      } catch (error) {
        console.error('[kbengine] legacy mirror sweep failed:', error);
      }
    }
    ensureDebugConfig(
      { ...fileSystemBootstrapDeps, log: (line: string): void => debugConfigChannel.appendLine(line) },
      bootstrapOptions()
    );
    await generatePythonStubs();
  };
  const managedRegenScheduler = new ManagedDirRegenScheduler({
    regenerate: regenerateManagedDirAssets,
    shouldRegenerate: deletedPaths => {
      const roots = managedDirRoots([...projectRoots()], readManagedDirSetting());
      return deletedPaths.some(deletedPath => roots.some(managedRoot =>
        isManagedDirPath(deletedPath, [managedRoot])
        && managedDirDeletionRequiresRegeneration(deletedPath, managedRoot, fs.existsSync)
      ));
    },
    onError: error => console.error('[kbengine] managed-dir regeneration failed:', error)
  });
  const createManagedDirWatcher = (): vscode.Disposable => {
    // The name is already confined by resolveManagedDirName (audit 2026-12-27);
    // a rejected value falls back to `.kbengine`, so the glob can never be used
    // to watch (and react to) a directory outside the workspace.
    const name = resolveManagedDirName(readManagedDirSetting()).name;
    // Watch both patterns: `**/<dir>` (the dir itself deleted) + `**/<dir>/**` (files inside added/removed/changed)
    const watchers = [`**/${name}`, `**/${name}/**`].map(pattern =>
      vscode.workspace.createFileSystemWatcher(pattern)
    );
    for (const watcher of watchers) {
      watcher.onDidDelete(uri => { managedRegenScheduler.scheduleDelete(uri.fsPath); });
    }
    return { dispose: (): void => watchers.forEach(watcher => watcher.dispose()) };
  };
  let managedDirWatcher = createManagedDirWatcher();
  context.subscriptions.push({ dispose: () => managedDirWatcher.dispose() });
  // KODE-PYRIGHT-001: changing stub-location settings triggers rebuild + sync — kbengine.managedDir /
  // kbengine.python.stubDir changes first re-export the stub chain at the new location, then silently sync
  // the Python analysis wiring (extraPaths/stubPath/pyrightconfig.json rewritten to the new dir),
  // no longer waiting for the next manual command or window reload to catch up with the new location.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(event => {
      const touchesManagedDir = event.affectsConfiguration('kbengine.managedDir');
      if (!touchesManagedDir && ![
        'kbengine.python.stubDir', 'kbengine.python.stubCopy', 'kbengine.python.stubExport',
        'kbengine.python.entityStubMethods'
      ].some(key => event.affectsConfiguration(key))) {
        return;
      }
      if (touchesManagedDir) {
        managedDirWatcher.dispose();
        managedDirWatcher = createManagedDirWatcher();
      }
      void managedRegenScheduler.runNow().catch(error => console.error('[kbengine] stub export chain failed:', error));
    })
  );
  context.subscriptions.push({ dispose: () => managedRegenScheduler.dispose() });
  // Initialize the code generator
  const codeGenerator = new KBEngineCodeGenerator(context);

  // Register code generator commands
  const showGeneratorWizardCommand = vscode.commands.registerCommand(
    'kbengine.generator.wizard',
    () => codeGenerator.showWizard()
  );
  context.subscriptions.push(showGeneratorWizardCommand);

  // GEN-DEF-2 new entity wizard: right-click an entity_defs dir in the explorer or the command palette
  // "New KBEngine Entity"; 3 steps produce a directly loadable entity (def + per-section py + registration)
  const newEntityWizardCommand = vscode.commands.registerCommand(
    'kbengine.entity.new',
    (folderUri?: vscode.Uri) => codeGenerator.runNewEntityWizard(folderUri?.fsPath)
  );
  context.subscriptions.push(newEntityWizardCommand);

  const showTemplatesCommand = vscode.commands.registerCommand(
    'kbengine.generator.templates',
    () => codeGenerator.showTemplates()
  );
  context.subscriptions.push(showTemplatesCommand);

  // RUST-179 four creation wizard commands: RPC append / component / type alias + undo the last generation,
  // insertion math lives in the entityCreateWizard pure core; writing and undo use codeGenerator's same ledger
  registerEntityCreateCommands(context, codeGenerator);

  // Definition-shape generation (inventory G7): wizards for the four shapes proxy/space/component/fixed dict, beyond the entity wizard,
  // covering the definition surface (previously hand-written only). Pre-decided: land as "emit skeleton first + incidental rewrites per engine loading semantics"
  const showGeneratorFormWizardCommand = vscode.commands.registerCommand(
    'kbengine.generator.formWizard',
    () => runGeneratorFormWizard({ workspaceState: context.workspaceState })
  );
  context.subscriptions.push(showGeneratorFormWizardCommand);

  // Existing KBEngine project import (IDE-PRJ-003): pick an asset root -> identify by convention chain
  // across entities/defs/scripts/engine -> preview confirm -> create the project profile (stable identity storage)
  const importProjectCommand = vscode.commands.registerCommand(
    'kbengine.project.import',
    () => importExistingProject(context)
  );
  context.subscriptions.push(importProjectCommand);

  // Minimal project creation (IDE-PRJ-008): write the template manifest to disk to create an empty project; conflict rejection / preview confirm /
  // failure cleanup all go through generator protection; on success, file creation follows the same chain as import
  const createProjectCommand = vscode.commands.registerCommand(
    'kbengine.project.create',
    () => createMinimalProject(context)
  );
  context.subscriptions.push(createProjectCommand);

  // Demo game project creation (DEMO-GAME-006): templates/assets (fixture game subset,
  // Training/Elite navigation test assets trimmed) loaded from disk, same protection surface as the minimal project;
  // both the empty-project prompt surface (demoGameScaffoldPrompt) and the command palette land on this command
  const createDemoGameProjectCommand = vscode.commands.registerCommand(
    'kbengine.project.createDemoGame',
    () =>
      createDemoGameProject(context, {
        templateRoot: resolveDemoGameTemplateRoot(context.extensionPath)
      })
  );
  context.subscriptions.push(createDemoGameProjectCommand);

  // Empty-project proactive prompt (DEMO-GAME-006): when an empty dir is opened, propose creating the first project from the demo game
  // template; strict conditions (single folder + no non-dot entry), silent on failure so activation stays undisturbed.
  // Requires onStartupFinished activation (workspaceContains cannot express "empty")
  offerDemoGameScaffoldFromVscode();

  // Active profile selection (IDE-PRJ-010): stable ID persistence; a real switch fires exactly one event
  const selectActiveProfileCommand = vscode.commands.registerCommand(
    'kbengine.project.selectActive',
    () => selectActiveProfile(context)
  );
  context.subscriptions.push(selectActiveProfileCommand);

  // Project wizard (RUST-172): five steps cover resource roots / engine version / script environment / component
  // paths / server startup; each step persists immediately, Esc stops it (finished steps are kept). The action surface
  // reuses existing commands (syncExtraPaths/createConfig/updateLaunchJson); the wizard only orchestrates
  const projectWizardCommand = vscode.commands.registerCommand(
    'kbengine.project.wizard',
    () => runProjectWizard(context)
  );
  context.subscriptions.push(projectWizardCommand);

  // IDE-CHANGE-005/006 shared dev profiles: the repo-declared relative-path
  // declaration (.kode/dev-profiles.json) materializes into each checkout as
  // a LOCAL personal profile (machine engine-root setting overrides the
  // declaration hint), and sharing writes back through the non-sensitive
  // whitelist only — credentials stay in the local profile.
  const sharedProfileStore = (): ProjectProfileStore => new ProjectProfileStore(context.workspaceState);
  const checkoutRoot = (): string | null => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
  const readSharedDevProfilesFile = (): string | null => {
    const root = checkoutRoot();
    if (!root) {
      return null;
    }
    try {
      return fs.readFileSync(path.join(root, SHARED_DEV_PROFILES_RELATIVE_PATH), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  };
  const writeSharedDevProfilesFile = async (content: string): Promise<void> => {
    const root = checkoutRoot();
    if (!root) {
      return;
    }
    const target = path.join(root, SHARED_DEV_PROFILES_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  };
  const sharedProfileCommandDeps = (): SharedDevProfileCommandDeps => ({
    checkoutRoot,
    localEngineRootSetting: () =>
      vscode.workspace.getConfiguration('kbengine').get<string>('engineRoot', '') ?? '',
    listPersonalProfiles: () => sharedProfileStore().list(),
    createProfile: input => sharedProfileStore().create(input),
    readSharedFile: readSharedDevProfilesFile,
    writeSharedFile: writeSharedDevProfilesFile,
    showQuickPick: (items, options) => vscode.window.showQuickPick(items, options),
    showInformationMessage: message => vscode.window.showInformationMessage(message),
    showWarningMessage: message => vscode.window.showWarningMessage(message),
    showErrorMessage: message => vscode.window.showErrorMessage(message)
  });
  const importSharedProfileCommand = vscode.commands.registerCommand(
    IMPORT_SHARED_PROFILE_COMMAND,
    () => runImportSharedDevProfileCommand(sharedProfileCommandDeps())
  );
  context.subscriptions.push(importSharedProfileCommand);
  const shareDevProfileCommand = vscode.commands.registerCommand(
    SHARE_DEV_PROFILE_COMMAND,
    () => runShareDevProfileCommand(sharedProfileCommandDeps())
  );
  context.subscriptions.push(shareDevProfileCommand);

  // Language index reacts to profile switching (IDE-PRJ-011): the active profile's asset root becomes the index
  // input (taking precedence over the assetsRoot setting / auto-discovery, see scanRoots); on switch, the old external root is first
  // surgically removed (SNP-009 semantics); generation advances so in-flight scan batches from the old input are stopped by the generation gate
  // from writing into the current snapshot (entityMapping.performScanEntityMappings), and the Python index
  // surface is rebuilt as a whole
  const applyActiveProfileToIndexInput = (): void => {
    const profile = resolveActiveProfile(context.workspaceState);
    for (const oldRoot of getExternalScanRoots()) {
      entityMappingManager.removeRoot(oldRoot);
    }
    bumpRootConfigGeneration('profile-switch');
    setActiveProfileScanRoot(profile && profile.assetsRoot ? profile.assetsRoot : null);
    resetScanRootCache();
    pythonClassIndex.invalidate();
    watchPythonIndex();
    entityMappingManager.refreshExternalRootWatchers();
    if (isPythonMroJumpEnabled()) { pythonClassIndex.scheduleBackgroundScan(); }
  };
  context.subscriptions.push(onDidChangeActiveProfile(() => { applyActiveProfileToIndexInput(); }));
  // During activation: the persisted choice lands on the index input first (the initial scan then starts from the selected root; with zero index
  // surface at this moment, no removal/invalidation sequence from the switch path is needed, and no bump)
  const startupProfile = resolveActiveProfile(context.workspaceState);
  setActiveProfileScanRoot(startupProfile && startupProfile.assetsRoot ? startupProfile.assetsRoot : null);

  // Client entity SDK generation (inventory G4): generate client-language skeletons from entities.xml registered entities;
  // the language list is picked inside the command (pre-decided first batch: TS + C#). IDE-SDK-003 generation binds the active
  // profile: registration order and type data come from the selected profile's asset root (getRegisteredEntities/
  // getCustomTypeInfos share one resolution surface); same-named entities from other scan roots are rejected via the bound module
  // by name (no silent overwrite); with no active profile, fall back to the workspace's first root (old semantics).
  const clientSdkGenerateCommand = vscode.commands.registerCommand(
    'kbengine.clientSdk.generate',
    async () => {
      const profile = resolveActiveProfile(context.workspaceState);
      const profileRoot = profile?.assetsRoot || undefined;
      // IDE-SDK-004 engine provenance: probe surface = readEngineApiMetadata (version macros + git);
      // prefer the profile record when the engine root has one; if probing fails, write unknown inside the module.
      const generationRoot = profileRoot
        ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
        ?? '';
      const engineMetadata = await readEngineApiMetadata(
        generationRoot,
        profile ? { engineRoot: profile.engineRoot || undefined } : {}
      );
      const engineTrace = makeSdkEngineTrace(engineMetadata);
      if (!profileRoot) {
        return runClientSdkGenerateCommand(undefined, undefined, engineTrace);
      }
      const binding = bindSdkGenerationToProfile(profileRoot, {
        listRegistrations: root => getRegisteredEntities(root),
        readTypesXml: root => {
          const layout = getDefinitionWorkspaceLayout(root);
          return layout.typesXmlPath ? readWorkspaceTextFile(layout.typesXmlPath) : null;
        },
        listOtherRootEntityNames: root => {
          const names = new Set<string>();
          for (const otherRoot of getIndexScanRoots()) {
            if (otherRoot === root) {
              continue;
            }
            for (const info of getRegisteredEntities(otherRoot)) {
              names.add(info.name);
            }
          }
          return [...names];
        }
      });
      return runClientSdkGenerateCommand(profileRoot, binding.skippedSameNameFromOtherRoots, engineTrace);
    }
  );
  context.subscriptions.push(clientSdkGenerateCommand);
  return { codeGenerator };
}

/**
 * Activation stub-export chain runner: steps run sequentially, a failing step
 * degrades alone (onError) and later steps still fire — the infer pipeline
 * ignition must never depend on the python stub export succeeding.
 */
export async function runStubExportChainSteps(
  steps: ReadonlyArray<{ label: string; run: () => Promise<void> }>,
  onError: (label: string, error: unknown) => void
): Promise<void> {
  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      onError(step.label, error);
    }
  }
}
