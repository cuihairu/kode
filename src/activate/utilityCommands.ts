// SRC-001 L10: utility command layer (KODE-ARCH-002 pure move). Region contains .def static analysis
// suggestions, cross-file semantic doctor, symbol reference graph, snippet generation, discovery report, extension identity, dual activation
// warning, reproduction summary, Python service status, profile health check, interpreter status bar and picker,
// ruff lint/install (IDE-RUST-005 option A shell out), discovery report prompts, and 10+ more independent commands.
// Assembly order is kept by the composition root call sites; registration faces push straight into context.subscriptions (disposal ownership
// unchanged); entityMappingManager (coreServices L1) / serverManager (serverControls
// L4) / indexScheduler (coreServices L1) are injected via deps; the region has no backward consumers,
// and returns no shared handle.

import * as vscode from 'vscode';
import { l10nText } from '../nlsRuntime';
// RW-REFS-001: grouped read/write/delete references command; dataDictIndex
// comes from coreServices L1 via deps (the same instance the reference
// provider uses), so key-family grouping needs no second resolver chain.
import { registerRwReferencesCommand } from '../rwReferencesCommand';
import { registerTypeImpactCommand } from '../typeImpactCommand';
import { registerFieldChannelsCommand } from '../fieldChannelCommand';
import { CUSTOM_SNIPPETS_RELATIVE_PATH, mergeSnippetEntry, selectionToSnippetBody } from '../backend/snippetGenerator';
import { DiscoveryKey, DiscoveryLayoutFacts, DiscoveryPromptDeps } from '../workspaceDiscovery';
import { MergeSnippetResult } from '../backend/snippetGenerator';
import { RUFF_MAX_FILES, runInstallRuffCommand, runRuffLintCommand, ruffExePathForInterpreter, RuffDiag } from '../backend/ruffLint';
import { ensureRuffFormatterRegistered, runRuffFormat, runRuffFormatCommand } from '../backend/ruffFormat';
import { ensureRuffConfigShared, wireSharedRuffConfigEnsure } from '../backend/ruffConfigEnsure';
import { buildDefReferenceGraphFromFile, buildProjectDoctorReport, formatDefReferenceGraphPreview, formatProjectDoctorReport } from '../backend/defReferenceGraph';
import { KBEngineDefFormatProvider } from '../languageProviders/defFormatProvider';
import { buildDiscoveryReport, renderDiscoveryReport, runWorkspaceDiscovery } from '../workspaceDiscovery';
import { classifyPythonService, collectPythonServiceFacts, renderPythonServiceMessage } from '../pythonLanguageServiceStatus';
import {
  createVenvFlow,
  interpreterStatusBarText,
  probePythonVersion,
  PYTHON_INTERPRETER_EXTENSION_ID,
  runVenvModuleProcess,
  selectInterpreter,
  shouldShowInterpreterStatusBar
} from '../backend/venvInterpreterPicker';
import { detectDualActivation, formatDualActivationWarning } from '../backend/dualActivationConflict';
import { readEngineApiMetadata } from '../backend/engineApiMetadata';
import { engineApiAdapter } from '../backend/engineApiAdapter';
import { buildEngineProfileReport, renderEngineProfileReport } from '../backend/engineProfile';
import { getEngineVersion } from '../engineVersion';
import { findEngineRoot } from '../backend/engineCompatibility';
import {
  describeEngineApiConstraint,
  resolveEngineCppDefinition,
  resolveEnginePythonDefinition
} from '../backend/engineSourceBinding';
import { pythonProcessFromPath } from '../backend/pythonProcess';
import {
  buildKbeStubDocument,
  buildKbeStubUriString,
  getKbeAliases,
  resolveKbeAccessAtPosition
} from '../kbeModuleIndex';
import { KBENGINE_SOURCE_REVEAL_COMMAND } from '../sourceRevealCommand';
import {
  auditEntitiesRegistration,
  collectAuditStats,
  renderEntitiesRegistrationAudit
} from '../backend/entitiesRegistrationAudit';
import { execFile } from 'child_process';
import type { ChildProcess } from 'child_process';
import { findFilesAcrossRoots, findFilesForKbengineSurfaces } from '../scanRoots';
import { getActiveOperationCounts } from '../languageServiceMetrics';
import { getAnnotationBuildWorkload, getPendingDocumentUpdateCount, getReturnAnnotationCacheGauge, resetPythonReturnAnnotationCache } from '../backend/pythonReturnTypeInference';
import { clearDatabaseSchemaCache, getDatabaseSchemaCacheGauge, getPendingTypeStorageColdBuildCount } from '../databaseSchema';
import { getDefinitionWorkspaceLayout } from '../definitionWorkspace';
import { getDiagnosticScheduler } from '../backend/diagnosticScheduler';
import { getIndexScanRoots } from '../scanRoots';
import { clearParsedDocumentCache, getParsedDocumentCacheGauge } from '../backend/defParser';
import { getPythonParserWorkerGauge } from '../backend/pythonParserWorkerHost';
import { hostLabel, renderExtensionIdentityReport, sideLabel } from '../backend/extensionIdentity';
import { joinWorkspacePath } from '../backend/workspacePath';
import { renderCacheClearConfirmation, renderCacheClearedReport } from '../backend/cacheMaintenance';
import { LanguageServiceStatusController } from '../backend/languageServiceStatus';
import {
  locateInterpreterOnPath,
  resolveInterpreterWith,
  resolveProfileInterpreter,
  resolveProfileInterpreterAsync
} from '../profileInterpreter';
import { normalizeVenvDirectoryNames } from '../backend/quickActionConfig';
import { readBuildCommit } from '../backend/buildCommit';
import { renderReproductionSummary } from '../backend/reproductionSummary';
import { onDidChangeActiveProfile, resolveActiveProfile } from '../activeProfile';
import { deriveRunReadiness, StartEntryController } from '../startEntry';
import { resolveDatabaseInterfaceConfig } from '../serverConfigMerge';
import { discoverVenvsCached, verifyVenvDirectory } from '../backend/venvDiscovery';
import { showProfileHealthSummary } from '../profileHealth';
import { wireDefAnalysis } from '../defAnalysisWiring';
import { wireTrapLintDiagnostics } from '../trapDiagnosticsWiring';
import { wireEntityReferenceCacheDiagnostics } from '../entityReferenceWiring';
import { wireConfigValueDiagnostics } from '../configValueDiagnosticsWiring';
import * as fs from 'fs';
import * as path from 'path';
import type { EntityMappingManager } from '../entityMapping';
import type { KBEngineServerManager } from '../serverManager';
import { ProjectProfileStore } from '../projectProfiles';
import type { IndexScheduler } from '../backend/indexScheduler';

export interface UtilityCommandsDeps {
  context: vscode.ExtensionContext;
  entityMappingManager: EntityMappingManager;
  serverManager: KBEngineServerManager;
  indexScheduler: IndexScheduler;
  /** Selector for the .def format provider (KODE-SYN-006; same selector as the rest of the .def language services). */
  defDocumentSelector: ReadonlyArray<vscode.DocumentFilter | string>;
  /** RW-REFS-001:shared GlobalDataDictIndex (coreServices L1) for the key-family face. */
  dataDictIndex?: unknown;
  /** INDEX-DISCIPLINE-001: index input discipline observation face (merger pending-merge count + syntax gate block count);
   * optional injection; when absent the status bar tooltip omits this line (the face never pretends). */
  indexDisciplineStats?: () => { coalescerPending: number; syntaxGateSkipped: number } | null;
}

export function activateUtilityCommands(deps: UtilityCommandsDeps): void {
  const { context, entityMappingManager, serverManager, indexScheduler, defDocumentSelector, dataDictIndex } = deps;
  // .def static analysis suggestions (performance analysis): scan all workspace .def files, report written to the output panel
  // and surfaced as diagnostics in the problems list (assembly body in ./defAnalysisWiring, KODE-ARCH-002 pure move)
  const defAnalysis = wireDefAnalysis();
  context.subscriptions.push(defAnalysis.command);

  // Cross-file semantic doctor: reuses the same rename parser and engine
  // alignment as F2 so diagnostics and refactor decisions cannot diverge.
  const projectDoctorChannel = vscode.window.createOutputChannel('KBEngine Project Doctor');
  const projectDoctorCommand = vscode.commands.registerCommand(
    'kbengine.project.doctor',
    async () => {
      const targetUri = vscode.window.activeTextEditor?.document.uri;
      const candidateUri = targetUri?.fsPath.endsWith('.def')
        ? targetUri
        : (await findFilesAcrossRoots('**/*.def'))[0];
      if (!candidateUri) {
        vscode.window.showInformationMessage(l10nText('No .def files found; Project Doctor needs a .def file to run'));
        return;
      }

      const graph = await buildDefReferenceGraphFromFile(candidateUri.fsPath);
      if (!graph) {
        vscode.window.showWarningMessage(l10nText('entity_defs root not found; Project Doctor only supports the standard definition layout'));
        return;
      }

      const report = buildProjectDoctorReport(graph);
      projectDoctorChannel.clear();
      projectDoctorChannel.appendLine(formatProjectDoctorReport(report));
      projectDoctorChannel.show(true);
      if (report.errors.length > 0) {
        vscode.window.showWarningMessage(l10nText('Project Doctor found {count} errors; see the output panel', { count: report.errors.length }));
      } else if (report.warnings.length > 0) {
        vscode.window.showInformationMessage(l10nText('Project Doctor finished: {count} warnings', { count: report.warnings.length }));
      } else {
        vscode.window.showInformationMessage(l10nText('Project Doctor finished: no cross-file semantic errors'));
      }
    }
  );
  context.subscriptions.push(projectDoctorCommand, projectDoctorChannel);

  const symbolReferencesChannel = vscode.window.createOutputChannel('KBEngine Symbol References');
  const symbolReferencesCommand = vscode.commands.registerCommand(
    'kbengine.symbolReferences.show',
    async () => {
      const targetUri = vscode.window.activeTextEditor?.document.uri;
      const candidateUri = targetUri?.fsPath.endsWith('.def')
        ? targetUri
        : (await findFilesAcrossRoots('**/*.def'))[0];
      if (!candidateUri) {
        vscode.window.showInformationMessage(l10nText('No .def files found; cannot build the symbol reference graph'));
        return;
      }

      const graph = await buildDefReferenceGraphFromFile(candidateUri.fsPath);
      if (!graph) {
        vscode.window.showWarningMessage(l10nText('entity_defs root not found; the symbol reference graph only supports the standard definition layout'));
        return;
      }

      const preview = formatDefReferenceGraphPreview(graph);
      symbolReferencesChannel.clear();
      symbolReferencesChannel.appendLine('Mermaid');
      symbolReferencesChannel.appendLine(preview.mermaid);
      symbolReferencesChannel.appendLine('\nText');
      symbolReferencesChannel.appendLine(preview.text);
      symbolReferencesChannel.show(true);
    }
  );
  context.subscriptions.push(symbolReferencesCommand, symbolReferencesChannel);
  // RW-REFS-001: READ/WRITE/DELETE grouped references; same dataDictIndex as
  // the built-in reference provider, but outputs a QuickPick instead of
  // changing Shift+F12 behavior.
  context.subscriptions.push(registerRwReferencesCommand(
    context,
    dataDictIndex,
    // IDE-REF-008: distinguish a cold DEF index from a settled empty result.
    () => entityMappingManager.isInitialScanComplete()
  ));
  // IDX-REL-001: custom type reverse impact panel (types.xml/alias.xml entry
  // -> def properties -> .py access points). Uses the same entityMapping
  // runtime access face RUST-138 leaves on the TS side.
  context.subscriptions.push(registerTypeImpactCommand(context, entityMappingManager));
  context.subscriptions.push(registerFieldChannelsCommand(context));
  context.subscriptions.push(defAnalysis.outputChannel, defAnalysis.diagnostics);

  // Custom code snippet generator: escape selection text for snippet syntax (\$ and \\) and strip common indentation
  // as the snippet body, then after name/prefix/description three-step prompts merge the write into the workspace
  // .vscode/kbengine-custom.code-snippets; a hand-edited snippet file holding comments/invalid JSON
  // is never silently rewritten; report the error and let the user tidy it first
  const generateSnippetCommand = vscode.commands.registerCommand(
    'kbengine.snippets.generateFromSelection',
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        vscode.window.showInformationMessage(l10nText('Select some text in the editor first to generate a snippet'));
        return;
      }

      const snippetName = await vscode.window.showInputBox({
        prompt: l10nText('Enter the snippet name'),
        placeHolder: 'MyDefTemplate',
        validateInput: (value) => (!value || value.trim() === '' ? l10nText('Snippet name cannot be empty') : null)
      });
      if (!snippetName) {
        return;
      }

      const prefix = await vscode.window.showInputBox({
        prompt: l10nText('Enter the trigger prefix'),
        placeHolder: `kbe-${snippetName.toLowerCase()}`,
        value: `kbe-${snippetName.toLowerCase()}`,
        validateInput: (value) => (!value || value.trim() === '' ? l10nText('Trigger prefix cannot be empty') : null)
      });
      if (!prefix) {
        return;
      }

      // Description is optional: cancel (Esc) counts as continue per the repo's existing convention, record empty string and omit the field
      const description = await vscode.window.showInputBox({
        prompt: l10nText('Enter a snippet description (optional)'),
        value: ''
      }) ?? '';

      // tabSize column semantics participates in common-indent stripping: with mixed tabs/spaces in a selection the char-count basis
      // cannot preserve relative levels (audit block 18 legacy 1); the d.ts declares tabSize as string|number,
      // non-numeric falls back to the default 4
      const editorTabSize = typeof editor.options.tabSize === 'number'
        ? editor.options.tabSize
        : 4;
      const body = selectionToSnippetBody(
        editor.document.getText(editor.selection),
        editorTabSize
      );
      if (body.length === 0) {
        vscode.window.showInformationMessage(l10nText('Selection has no usable text; no snippet generated'));
        return;
      }

      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      if (!workspaceFolder) {
        vscode.window.showErrorMessage(l10nText('No workspace open; cannot save custom snippets'));
        return;
      }

      const snippetsFilePath = joinWorkspacePath(
        workspaceFolder.uri.fsPath,
        CUSTOM_SNIPPETS_RELATIVE_PATH
      );
      // Underlying IO failures on read/write (permissions, path occupied by a file, etc.) are not thrown raw at the host;
      // they land on the error channel with the snippet file path
      let existingContent: string | null;
      try {
        existingContent = fs.existsSync(snippetsFilePath)
          ? fs.readFileSync(snippetsFilePath, 'utf8')
          : null;
      } catch (error) {
        vscode.window.showErrorMessage(
          l10nText('Cannot read the custom snippets file: {path} ({reason})', { path: snippetsFilePath, reason: (error as Error).message })
        );
        return;
      }

      let merged: MergeSnippetResult;
      try {
        merged = mergeSnippetEntry(existingContent, snippetName, {
          prefix,
          body,
          description,
          scope: editor.document.languageId
        });
      } catch {
        vscode.window.showErrorMessage(
          l10nText('The custom snippets file is not valid object JSON; tidy it up by hand first, then retry: {path}', { path: snippetsFilePath })
        );
        return;
      }

      try {
        fs.mkdirSync(path.dirname(snippetsFilePath), { recursive: true });
        fs.writeFileSync(snippetsFilePath, merged.content, 'utf8');
      } catch (error) {
        vscode.window.showErrorMessage(
          l10nText('Cannot write the custom snippets file: {path} ({reason})', { path: snippetsFilePath, reason: (error as Error).message })
        );
        return;
      }

      if (merged.overwritten) {
        vscode.window.showWarningMessage(
          l10nText('Overwrote the existing snippet {name}: {path}', { name: snippetName, path: snippetsFilePath })
        );
      } else {
        vscode.window.showInformationMessage(
          l10nText('Generated custom snippet {name} (prefix {prefix}): {path}', { name: snippetName, prefix, path: snippetsFilePath })
        );
      }
    }
  );
  context.subscriptions.push(generateSnippetCommand);

  // Batch 125 auto discovery: at activation inventory the workspace anchors (entities.xml/entity_defs/types.xml/
  // kbe source root); with multiple candidates show a quick pick once and remember it (replayed from workspaceState, later
  // sessions never ask again); single candidate / zero hits are zero-interruption. Explicit config always wins over discovery.
  // When workspaceState is missing (test doubles/embedded scenarios) skip silently; no disk-level memory.

  // Batch 127 discovery and location diagnostics: location failure is no longer silent — the report lays out each key's explicit config/
  // convention chain/deep scan/remembered choice and the final pick, written to the output channel for copy-back.
  const DISCOVERY_REPORT_CHANNEL_NAME = 'KBEngine Discovery Report';
  const discoveryReportChannel = vscode.window.createOutputChannel(DISCOVERY_REPORT_CHANNEL_NAME);
  const writeDiscoveryReport = (workspaceRoot: string): number => {
    const config = vscode.workspace.getConfiguration('kbengine');
    const layout = getDefinitionWorkspaceLayout(workspaceRoot);
    const facts: DiscoveryLayoutFacts = {
      // Unreachable (batch 64 qualification): layout.entityDefsRoot is always a non-empty string (see
      // definitionWorkspace.ts, same-basis span); the empty-value arm has no source; the guard is kept to prevent layout
      // contract changes from failing silently.
      /* istanbul ignore start */
      entityDefsRoot: layout.entityDefsRoot || '',
      /* istanbul ignore stop */
      entityScriptsRoot: layout.entityScriptsRoot,
      interfacesRoot: layout.interfacesRoot,
      componentsRoot: layout.componentsRoot,
      entitiesXmlPath: layout.entitiesXmlPath,
      typesXmlPath: layout.typesXmlPath,
      configPath: config.get<string>('assetsRoot', ''),
      engineRootSetting: config.get<string>('engineRoot', ''),
      engineRoot: findEngineRoot(workspaceRoot) || '',
      // Effective asset root uses the manager basis (original-value probe hit first, otherwise discovery fallback, batch 128)
      configPathEffective: serverManager.getConfigPath(),
      binPathSetting: config.get<string>('binPath', ''),
      binPath: serverManager.getBinPath()
      // entityDefsPath/entitiesXmlPath explicit config rows deleted (2026-11-23 user order:
      // fixed dirs are computed from assetsRoot); the report's three explicit slots stay empty strings
    };
    const report = buildDiscoveryReport(workspaceRoot, facts);
    discoveryReportChannel.clear();
    discoveryReportChannel.appendLine(renderDiscoveryReport(report));
    return report.issues.length;
  };
  const discoveryReportCommand = vscode.commands.registerCommand(
    'kbengine.discovery.report',
    () => {
      const currentWorkspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!currentWorkspaceRoot) {
        vscode.window.showWarningMessage(l10nText('No workspace open; cannot generate the discovery report'));
        return;
      }
      const issueCount = writeDiscoveryReport(currentWorkspaceRoot);
      discoveryReportChannel.show(true);
      if (issueCount > 0) {
        vscode.window.showWarningMessage(
          l10nText('{count} discovery issues found; see the "{channel}" output panel', { count: issueCount, channel: DISCOVERY_REPORT_CHANNEL_NAME })
        );
      } else {
        vscode.window.showInformationMessage(l10nText('Discovery report: all clear'));
      }
    }
  );
  context.subscriptions.push(discoveryReportCommand, discoveryReportChannel);

  // IDE-MET-001: active extension identity report — distinguishes "install dir exists" (filesystem check) from
  // "activated in the current window" (isActive); lists host location (remote(name)/local) and
  // extension host side (workspace/ui); render pure functions live in extensionIdentity.ts.
  const identityChannel = vscode.window.createOutputChannel('Kode Extension Identity');
  const identityCommand = vscode.commands.registerCommand('kbengine.extension.identity', () => {
    const entries = vscode.extensions.all
      .filter(extension => extension.id.toLowerCase().startsWith('cuihairu.'))
      .map(extension => ({
        id: extension.id,
        version: String(extension.packageJSON?.version ?? 'unknown'),
        extensionPath: extension.extensionPath ?? '',
        installExists: Boolean(extension.extensionPath) && fs.existsSync(extension.extensionPath),
        isActive: extension.isActive,
        extensionKind: String(extension.extensionKind ?? 'unknown')
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
    identityChannel.clear();
    identityChannel.appendLine(renderExtensionIdentityReport(entries, {
      remoteName: vscode.env.remoteName,
      appName: vscode.env.appName
    }, readBuildCommit(context.extensionPath)));
    identityChannel.show(true);
  });
  context.subscriptions.push(identityCommand, identityChannel);

  // RUST-173 Engine profile: official version/category (fork·custom)/version macro probing/git
  // commit+describe/KB-VER-002 feature layering aggregated into one screen; unknown faces are written truthfully as
  // "not probed/unknown", never placeholder fabrication (pure model engineProfile.ts, pinnable).
  const engineProfileChannel = vscode.window.createOutputChannel('Kode Engine Profile');
  const engineProfileCommand = vscode.commands.registerCommand('kbengine.engine.profile', async () => {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
    const metadata = await readEngineApiMetadata(workspaceRoot);
    const report = buildEngineProfileReport({ settingVersion: getEngineVersion(), metadata });
    engineProfileChannel.clear();
    engineProfileChannel.appendLine(renderEngineProfileReport(report, vscode.env.language));
    engineProfileChannel.show(true);
  });
  context.subscriptions.push(engineProfileCommand, engineProfileChannel);

  // RUST-174 API metadata bound to the real engine source: navigate curated KBE symbols to
  // definitions on a real engine checkout (Python = engine typings declaration line, anchor re-verified at runtime;
  // C++ = bounded scan for cppClassName in kbe/src/lib headers). Targets are resolved by the pure core
  // (engineSourceBinding): anchor drift yields file only, never a claimed line; with the engine checkout absent go straight to
  // the built-in stub and say so truthfully, never fabricate a location. version constraints annotations render with the panel.
  interface EngineSourcePickItem extends vscode.QuickPickItem {
    target?: { file: string; line: number | null };
    stub?: boolean;
  }
  const engineSourceCommand = vscode.commands.registerCommand(
    'kbengine.api.engineSource',
    async (symbolArg?: string) => {
      const editor = vscode.window.activeTextEditor;
      let symbolName = typeof symbolArg === 'string' && symbolArg.trim() ? symbolArg.trim() : undefined;
      if (!symbolName && editor) {
        const aliases = getKbeAliases(editor.document.getText());
        const active = editor.selection.active;
        const access = resolveKbeAccessAtPosition(
          editor.document.lineAt(active.line).text,
          active.character,
          aliases
        );
        symbolName = access?.symbol;
      }
      const stubProcess = editor ? pythonProcessFromPath(editor.document.fileName) : null;
      const entry = symbolName ? engineApiAdapter.getSymbol(symbolName, stubProcess) : null;
      if (!entry) {
        void vscode.window.showWarningMessage(
          l10nText('No KBEngine module symbol here; run from a KBEngine access or pass a symbol name')
        );
        return;
      }
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
      const engineRoot = workspaceRoot ? findEngineRoot(workspaceRoot) : null;
      const fsDeps = {
        existsSync: (candidate: string) => fs.existsSync(candidate),
        readFileSync: (candidate: string) => fs.readFileSync(candidate, 'utf8')
      };
      const pythonTarget = resolveEnginePythonDefinition(entry, engineRoot, fsDeps);
      const cppTarget = resolveEngineCppDefinition(entry, engineRoot, {
        ...fsDeps,
        readdirSync: (candidate: string) => fs.readdirSync(candidate, { withFileTypes: true })
      });
      const constraint = describeEngineApiConstraint(entry, getEngineVersion(), vscode.env.language);

      const items: EngineSourcePickItem[] = [];
      if (pythonTarget.kind === 'engine-typings') {
        // Vector2/3/4 curated anchors land directly in engine C++ headers (not .pyi), labels type them truthfully
        items.push({
          label: entry.sourceFile.endsWith('.pyi')
            ? l10nText('Engine Python definition (typings)')
            : l10nText('Engine source anchor (header)'),
          description: `${pythonTarget.file}:${pythonTarget.line}`,
          target: { file: pythonTarget.file, line: pythonTarget.line }
        });
      } else if (pythonTarget.kind === 'engine-typings-drifted') {
        items.push({
          label: l10nText('Engine typings file (anchor drifted; line not claimed)'),
          description: pythonTarget.file,
          target: { file: pythonTarget.file, line: null }
        });
      }
      if (cppTarget.kind === 'engine-cpp') {
        items.push({
          label: l10nText('Engine C++ declaration'),
          description: `${cppTarget.file}:${cppTarget.line}`,
          target: { file: cppTarget.file, line: cppTarget.line }
        });
      }
      const stubUriString = buildKbeStubUriString(stubProcess);
      const placeholderParts = [
        l10nText('Engine source for {name} (layer: {layer})', { name: entry.name, layer: constraint.layer })
      ];
      if (constraint.annotation) {
        placeholderParts.push(constraint.annotation);
      }
      if (items.length === 0) {
        // Engine checkout absent / all targets missed: built-in stub fallback, the absence is stated truthfully, never silently install the engine
        void vscode.window.showInformationMessage(
          l10nText('No engine checkout detected; opening the built-in stub document')
        );
        const stubLine = buildKbeStubDocument(stubProcess).symbolLines[entry.name] ?? 0;
        await vscode.commands.executeCommand(KBENGINE_SOURCE_REVEAL_COMMAND, vscode.Uri.parse(stubUriString), {
          selection: new vscode.Range(stubLine, 0, stubLine, 0)
        });
        return;
      }
      items.push({ label: l10nText('Built-in stub document'), description: stubUriString, stub: true });
      const picked = (await vscode.window.showQuickPick(items, { placeHolder: placeholderParts.join(' — ') })) as
        | EngineSourcePickItem
        | undefined;
      if (!picked) {
        return;
      }
      if (picked.stub) {
        const stubLine = buildKbeStubDocument(stubProcess).symbolLines[entry.name] ?? 0;
        await vscode.commands.executeCommand(KBENGINE_SOURCE_REVEAL_COMMAND, vscode.Uri.parse(stubUriString), {
          selection: new vscode.Range(stubLine, 0, stubLine, 0)
        });
        return;
      }
      if (picked.target) {
        await vscode.commands.executeCommand(
          KBENGINE_SOURCE_REVEAL_COMMAND,
          vscode.Uri.file(picked.target.file),
          picked.target.line !== null
            ? { selection: new vscode.Range(picked.target.line - 1, 0, picked.target.line - 1, 0) }
            : undefined
        );
      }
    }
  );
  context.subscriptions.push(engineSourceCommand);

  // RUST-175 entities.xml registration integrity audit: manifest↔.def pairing and base/cell face
  // scripts on disk (engine true-source anchor see the entitiesRegistrationAudit.ts header comment). Report face;
  // records facts only, emits no diagnostics — method consistency goes through existing C-19 diagnostics, duplicate entries through KBE-DEF-009.
  const entityRegistrationChannel = vscode.window.createOutputChannel('Kode Entity Registration');
  const entityRegistrationCommand = vscode.commands.registerCommand(
    'kbengine.entities.checkRegistration',
    () => {
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
      if (!workspaceRoot) {
        void vscode.window.showWarningMessage(
          l10nText('Entity registration check needs an open workspace folder')
        );
        return;
      }
      const layout = getDefinitionWorkspaceLayout(workspaceRoot);
      const zh = vscode.env.language?.startsWith('zh');
      if (!layout.entitiesXmlPath || !fs.existsSync(layout.entitiesXmlPath)) {
        entityRegistrationChannel.clear();
        entityRegistrationChannel.appendLine(
          zh
            ? '未见 entities.xml(纯脚本定义资产可无此文件,引擎允许缺省:entitydef.cpp:2261-2263)'
            : 'entities.xml not found (pure-script assets may omit it; the engine allows absence: entitydef.cpp:2261-2263)'
        );
        entityRegistrationChannel.show(true);
        return;
      }
      const entitiesXmlText = fs.readFileSync(layout.entitiesXmlPath, 'utf8');
      const defNames = layout.entityDefsRoot && fs.existsSync(layout.entityDefsRoot)
        ? fs.readdirSync(layout.entityDefsRoot)
          .filter(name => name.endsWith('.def'))
          .map(name => name.slice(0, -4))
        : [];
      // Scripts-on-disk basis is isomorphic to the engine's matchRes: both <Name>.py and <Name>.pyc count as on disk
      const faceScriptNames = (face: 'base' | 'cell'): Set<string> => {
        const names = new Set<string>();
        const directory = layout.entityScriptsRoot
          ? path.join(layout.entityScriptsRoot, face)
          : null;
        if (!directory || !fs.existsSync(directory)) {
          return names;
        }
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          if (!entry.isFile()) {
            continue;
          }
          if (entry.name.endsWith('.py')) {
            names.add(entry.name.slice(0, -3));
          } else if (entry.name.endsWith('.pyc')) {
            names.add(entry.name.slice(0, -4));
          }
        }
        return names;
      };
      const input = {
        entitiesXmlText,
        defNames,
        baseScriptNames: faceScriptNames('base'),
        cellScriptNames: faceScriptNames('cell')
      };
      const findings = auditEntitiesRegistration(input);
      entityRegistrationChannel.clear();
      entityRegistrationChannel.appendLine(
        renderEntitiesRegistrationAudit(findings, collectAuditStats(input), vscode.env.language)
      );
      entityRegistrationChannel.show(true);
    }
  );
  context.subscriptions.push(entityRegistrationCommand, entityRegistrationChannel);

  // IDE-REL-001 dual Kode ID co-activation detection: at activation check once the current host window's
  // Kode-family extensions (ids under cuihairu. containing kode); only "actually co-activated" (both
  // isActive) prompts a conflict; installed-but-not-active/disabled (disabled ones do not enter
  // extensions.all, the collection face naturally cannot see them) do not count; zero false positives, zero interruption.
  const kodeFamilyFacts = vscode.extensions.all
    .filter(extension => {
      const id = extension.id.toLowerCase();
      return id.startsWith('cuihairu.') && id.includes('kode');
    })
    .map(extension => ({ id: extension.id, isActive: extension.isActive }));
  const dualActivationWarning = formatDualActivationWarning(detectDualActivation(kodeFamilyFacts));
  if (dualActivationWarning !== null) {
    void vscode.window.showWarningMessage(dualActivationWarning);
  }

  // IDE-REL-007 reproduction config summary: one-page export of "what the environment looks like" for diagnostics — active
  // versions (cuihairu. id@version + build commit)/roots (workspace/index scan roots/
  // active profile dual roots)/host role (local|remote + extension host side)/switches (every
  // kbengine.* boolean in our own package.json, growing automatically with the contribution face)/queue data
  // (diagnostics queued/in-flight, annotations, index tasks, schema cold build + language service registered operations).
  // Connection info comes from the engine dbmgr database interface config; username/password are masked at the render layer,
  // and the whole text goes through maskConnectionSecrets as a backstop; render pure functions live in reproductionSummary.ts.
  const reproSummaryChannel = vscode.window.createOutputChannel('Kode Reproduction Summary');
  const reproSummaryCommand = vscode.commands.registerCommand(
    'kbengine.diagnostics.exportReproSummary',
    () => {
      const configuration = vscode.workspace.getConfiguration('kbengine');
      const contributed = JSON.parse(
        fs.readFileSync(path.join(context.extensionPath, 'package.json'), 'utf8')
      ) as {
        contributes?: {
          configuration?:
            | { properties?: Record<string, { type?: string }> }
            | Array<{ properties?: Record<string, { type?: string }> }>;
        };
      };
      // Since RUST-228 configuration is an array of grouped blocks; aggregate then enumerate boolean switches (grows automatically with the contribution face)
      const configurationBlocks = contributed.contributes?.configuration;
      const contributedProperties = Object.assign(
        {},
        ...(Array.isArray(configurationBlocks)
          ? configurationBlocks
          : configurationBlocks
            ? [configurationBlocks]
            : []
      ).map(block => block.properties ?? {})) as Record<string, { type?: string }>;
      const switchKeys = Object.entries(contributedProperties)
        .filter(([, schema]) => schema.type === 'boolean')
        .map(([key]) => key)
        .sort();
      const activeProfile = resolveActiveProfile(context.workspaceState);
      const database = resolveDatabaseInterfaceConfig();
      reproSummaryChannel.clear();
      reproSummaryChannel.appendLine(renderReproductionSummary({
        host: {
          label: hostLabel({ remoteName: vscode.env.remoteName, appName: vscode.env.appName }),
          side: sideLabel(String(context.extension.extensionKind ?? 'unknown'))
        },
        extensions: vscode.extensions.all
          .filter(extension => extension.id.toLowerCase().startsWith('cuihairu.'))
          .map(extension => ({
            id: extension.id,
            version: String(extension.packageJSON?.version ?? 'unknown'),
            active: extension.isActive,
            side: sideLabel(String(extension.extensionKind ?? 'unknown'))
          }))
          .sort((left, right) => left.id.localeCompare(right.id)),
        buildCommit: readBuildCommit(context.extensionPath),
        workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath),
        scanRoots: getIndexScanRoots(),
        profile: activeProfile
          ? {
              name: activeProfile.displayName,
              assetsRoot: activeProfile.assetsRoot,
              engineRoot: activeProfile.engineRoot
            }
          : null,
        switches: switchKeys.map(key => ({ key, on: Boolean(configuration.get<boolean>(key)) })),
        queue: {
          diagnosticsQueued: getDiagnosticScheduler().pendingWorkload().queued,
          diagnosticsInFlight: getDiagnosticScheduler().pendingWorkload().inFlight,
          annotationUpdates: getPendingDocumentUpdateCount(),
          annotationBuilds: getAnnotationBuildWorkload(),
          worker: getPythonParserWorkerGauge(),
          caches: {
            parsedDocuments: getParsedDocumentCacheGauge(),
            databaseSchemas: getDatabaseSchemaCacheGauge(),
            annotationIndex: getReturnAnnotationCacheGauge()
          },
          indexTasksQueued: indexScheduler.getStatus().queued,
          schemaColdBuilds: getPendingTypeStorageColdBuildCount()
        },
        activeOperations: getActiveOperationCounts(),
        connections: database
          ? [{
              source: 'engine-dbmgr',
              host: database.host,
              port: database.port,
              username: database.username,
              databaseName: database.databaseName,
              encrypt: database.encrypt
            }]
          : []
      }));
      reproSummaryChannel.show(true);
    }
  );
  context.subscriptions.push(reproSummaryCommand, reproSummaryChannel);

  // Python language service three-state check (IDE-PRJ-005): not installed/not enabled/activated; the verdict only looks at
  // extension facts (collection collectPythonServiceFacts, same source as the profile health summary);
  // the extraPaths write is config-only, carries a warning, and does not join the availability verdict
  const pythonServiceStatusCommand = vscode.commands.registerCommand('kbengine.python.serviceStatus', () => {
    const facts = collectPythonServiceFacts();
    vscode.window.showInformationMessage(
      renderPythonServiceMessage(classifyPythonService(facts), facts)
    );
  });
  context.subscriptions.push(pythonServiceStatusCommand);

  // Cache maintenance (RUST-221, old UI-004): three in-memory caches (parsed documents/database schema/
  // return annotation index) cleared in one click — modal confirm lists scope and impact (in-memory caches rebuilt, disk and
  // workspace files untouched, no data loss; reloading the window is not step one); after clearing the summary reports each delta,
  // and says so truthfully when caches were already empty. Scope/impact copy rendered by the pure core (cacheMaintenance).
  const clearCachesCommand = vscode.commands.registerCommand(
    'kbengine.diagnostics.clearCaches',
    async () => {
      const gauges = [
        { label: '解析文档缓存', entries: getParsedDocumentCacheGauge().entries },
        { label: '数据库 schema 缓存', entries: getDatabaseSchemaCacheGauge().entries },
        { label: '返回注解索引', entries: getReturnAnnotationCacheGauge().entries }
      ];
      const confirmLabel = l10nText('Clear caches');
      const choice = await vscode.window.showWarningMessage(
        renderCacheClearConfirmation(gauges),
        { modal: true },
        confirmLabel
      );
      if (choice !== confirmLabel) {
        return;
      }
      const before = gauges.map(gauge => gauge.entries);
      clearParsedDocumentCache();
      clearDatabaseSchemaCache();
      resetPythonReturnAnnotationCache();
      const after = [
        getParsedDocumentCacheGauge().entries,
        getDatabaseSchemaCacheGauge().entries,
        getReturnAnnotationCacheGauge().entries
      ];
      await vscode.window.showInformationMessage(renderCacheClearedReport(
        gauges.map((gauge, i) => ({ label: gauge.label, before: before[i], after: after[i] }))
      ));
    }
  );
  context.subscriptions.push(clearCachesCommand);

  // Profile health status summary (IDE-PRJ-009): missing engine/missing interpreter/missing language service/ambiguous roots/
  // stalled indexing each carry a locate entry; the active profile resolves by stable ID (IDE-PRJ-010);
  // index status shares the source with the scheduler face (indexScheduler.getStatus, RUST-187)
  const profileHealthCommand = vscode.commands.registerCommand(
    'kbengine.profile.health',
    () =>
      showProfileHealthSummary(context, {
        indexStatus: () => indexScheduler.getStatus()
      })
  );
  context.subscriptions.push(profileHealthCommand);

  // Language service status bar (RUST-219, old UI-002): Core/index lifecycle + engine profile +
  // resource roots + index progress in a single status bar item. The verdict shares the source with the profile health summary (index count =
  // indexScheduler.getStatus, RUST-187 same-source probe; profile=resolveActiveProfile,
  // IDE-PRJ-010). Priority 92 slot (server 100/telnet 99/hot reload 98/interpreter 97/
  // hot reload channel 96/log tail 95/core 94/MCP 93). Triggers = activation + active profile switch +
  // kbengine.* config changes + file saves (index enqueue driven) + root changes; during busy periods the controller
  // keeps a keepalive poll (stops once settled), no per-keystroke refresh. partial (partially indexed) has no data face,
  // the pure core never fakes that state (truthful three counts).
  const languageServiceStatusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    92
  );
  const languageServiceStatus = new LanguageServiceStatusController({
    createItem: () => languageServiceStatusBarItem,
    collectInputs: () => {
      const profile = resolveActiveProfile(context.workspaceState);
      const status = indexScheduler.getStatus();
      return {
        profileName: profile?.displayName ?? null,
        resourceRoot: profile ? path.basename(profile.assetsRoot) : null,
        // SchedulerStatus.running is the active task object (not a count), normalized to 0/1;
        // failed/queued keep the original counts (verdict same basis as the profile health summary)
        index: {
          failed: status.failed,
          queued: status.queued,
          running: status.running ? 1 : 0
        },
        // Index build time row (batch B): scheduler round timestamp passed through from the same source; the pure core only formats
        lastBuildStartedAt: status.lastBuildStartedAt,
        lastBuildCompletedAt: status.lastBuildCompletedAt,
        // INDEX-DISCIPLINE-001: input discipline observation row (merger pending + syntax gate blocks)
        indexDiscipline: deps.indexDisciplineStats ? deps.indexDisciplineStats() : null
      };
    },
    timers: {
      setInterval: (handler, ms) => setInterval(handler, ms),
      clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>)
    }
  });
  context.subscriptions.push(languageServiceStatus);
  context.subscriptions.push(
    onDidChangeActiveProfile(() => languageServiceStatus.refresh()),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('kbengine')) {
        languageServiceStatus.refresh();
      }
    }),
    vscode.workspace.onDidSaveTextDocument(() => languageServiceStatus.refresh()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => languageServiceStatus.refresh())
  );

  // Interpreter status bar and picker (PY-ENV phase 2): the status bar item shows the current interpreter (venv name/
  // version/badge auto|configured|PATH|missing); clicking opens a QuickPick — the selection writes
  // kbengine.python.interpreterPath (workspace level) and takes effect immediately (the resolution chain reads
  // live config every time); the list tail "Create new venv…" goes through the creation flow (pick the parent dir to place the venv, target
  // fixed to .venv; base interpreter = settings → PATH chain, missing is truthfully rejected; after creation the target is directly
  // verified before use).
  const interpreterStatusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    97
  );
  interpreterStatusBarItem.command = 'kbengine.python.selectInterpreter';
  context.subscriptions.push(interpreterStatusBarItem);

  const venvPreferredNames = (): string[] =>
    normalizeVenvDirectoryNames(
      vscode.workspace.getConfiguration('kbengine').get('python.venvDirectories')
    );
  const refreshInterpreterStatusBar = async (): Promise<void> => {
    // venv/Pylance dedup (2026-11-10 user order; tightened 2026-11-17 to yield once installed):
    // ms-python.python shows its own interpreter picker in the status bar; hide this item once it is installed —
    // judging by isActive would miss lazily activated windows (while it is inactive we show first, after it activates there are two copies;
    // onDidChange does not fire on activation, no hook to compensate); venv pick/create still goes through the command palette,
    // no functionality lost.
    const pythonExtInstalled =
      vscode.extensions.getExtension(PYTHON_INTERPRETER_EXTENSION_ID) !== undefined;
    if (!shouldShowInterpreterStatusBar(pythonExtInstalled)) {
      interpreterStatusBarItem.hide();
      return;
    }
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    // KODE-RESP-010: resolution runs on the async chain — venv scanning never blocks the extension host main thread; with the picker/
    // profile resolution it shares one in-flight discovery and cache (hot cache values return immediately, refresh does not rescan).
    const resolution = await resolveProfileInterpreterAsync(root);
    interpreterStatusBarItem.text = interpreterStatusBarText(resolution);
    interpreterStatusBarItem.tooltip = resolution.interpreterPath
      ? resolution.interpreterPath
      : l10nText('Python interpreter missing (click to select or create one)');
    interpreterStatusBarItem.show();
    // On version probe failure omit the version segment truthfully; badge and path display unaffected
    if (resolution.interpreterPath) {
      const version = await probePythonVersion(resolution.interpreterPath);
      if (version) {
        interpreterStatusBarItem.text = interpreterStatusBarText(resolution, version);
      }
    }
  };

  const runCreateVenvFlow = (): Promise<'created' | null> =>
    createVenvFlow({
      workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      // The dialog only picks existing directories: choose the parent dir for the venv (defaults to the workspace root),
      // target fixed to the .venv inside it (python -m venv creates the dir itself)
      pickTargetParentDir: async defaultDir => {
        const picks = await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectMany: false,
          defaultUri: vscode.Uri.file(defaultDir),
          openLabel: l10nText('Select the parent directory for the venv')
        });
        return picks?.[0]?.fsPath ?? null;
      },
      // Base interpreter: adopt only if the setting exists → PATH chain (skip workspace discovery — that may
      // be the very environment being rebuilt); consistent with the remediation entry in the missing prompt
      baseInterpreter: () => {
        const configured = vscode.workspace
          .getConfiguration('kbengine')
          .get<string>('python.interpreterPath', '');
        return resolveInterpreterWith({
          interpreterSetting: configured,
          pathEnv: process.env.PATH,
          platform: process.platform
        }).interpreterPath;
      },
      targetDirectoryExistsNonEmpty: dir => {
        try {
          return fs.readdirSync(dir).length > 0;
        } catch {
          return false;
        }
      },
      // withProgress returns a Thenable; await normalizes it into a Promise (dependency face signature);
      // RUST-222 adds cancellation: token wired to the child process handle, cancel = kill (a half-built venv is truthfully rejected by the verification face)
      runVenvModule: async (base, target) =>
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: l10nText('Creating venv: python -m venv {target}', { target }), cancellable: true },
          (_progress, token) =>
            new Promise<{ exitCode: number | null; stderr: string }>(resolve => {
              let child: ChildProcess | null = null;
              token.onCancellationRequested(() => child?.kill());
              runVenvModuleProcess(base, target, spawned => {
                child = spawned;
              }).then(resolve, resolve);
            })
        ),
      // Verify the target directly (no dependence on scan scope; deep/out-of-workspace targets are still usable)
      verifyTarget: dir => verifyVenvDirectory(dir, process.platform),
      writeInterpreterSetting: async value =>
        await vscode.workspace
          .getConfiguration('kbengine')
          .update('python.interpreterPath', value, vscode.ConfigurationTarget.Workspace),
      report: async message => {
        await vscode.window.showInformationMessage(message);
      }
    });

  const selectInterpreterCommand = vscode.commands.registerCommand(
    'kbengine.python.selectInterpreter',
    async () => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      await selectInterpreter({
        // KODE-RESP-010: current/discovered use cached async discovery — the same key (root + convention name
        // manifest) shares one in-flight scan with the status bar refresh; hot cache values return immediately, the QuickPick shows
        // existing candidates first; a cold start is just one budgeted/yielding async scan, never blocking the command thread.
        current: () => resolveProfileInterpreterAsync(root),
        discovered: () =>
          root ? discoverVenvsCached(root, { preferredNames: venvPreferredNames() }) : [],
        pathInterpreter: () => locateInterpreterOnPath(process.env.PATH, process.platform),
        showQuickPick: async items =>
          await vscode.window.showQuickPick(items, {
            placeHolder: l10nText('Select a Python interpreter (writes kbengine.python.interpreterPath, takes effect immediately)')
          }),
        writeInterpreterSetting: async value =>
          await vscode.workspace
            .getConfiguration('kbengine')
            .update('python.interpreterPath', value, vscode.ConfigurationTarget.Workspace),
        report: async message => {
          await vscode.window.showInformationMessage(message);
        },
        createVenv: () => runCreateVenvFlow()
      });
      await refreshInterpreterStatusBar();
    }
  );

  const createVenvCommand = vscode.commands.registerCommand('kbengine.python.createVenv', async () => {
    await runCreateVenvFlow();
    await refreshInterpreterStatusBar();
  });

  const interpreterConfigListener = vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('kbengine.python.interpreterPath')) {
      void refreshInterpreterStatusBar();
    }
  });
  // venv/Pylance dedup: the Python extension's install/uninstall/enable/disable (onDidChange's fired domain,
  // without activation) all change install facts; re-evaluate hiding/restoring this item; the criterion is install state, and an
  // active window never produces a double.
  const interpreterExtListener = vscode.extensions.onDidChange(() => {
    void refreshInterpreterStatusBar();
  });
  context.subscriptions.push(
    selectInterpreterCommand,
    createVenvCommand,
    interpreterConfigListener,
    interpreterExtListener
  );
  void refreshInterpreterStatusBar();

  // .py lint via ruff (IDE-RUST-005, option A shell out): the Rust side's
  // `$/kode/ruff/lint` always with --target-version py37 + --no-cache (never writes the workspace); when ruff is missing → available:false
  // → here an opt-in pip install (selected interpreter); on failure light the manual command
  // (user order 2026-11-06), never silently install.
  const ruffChannel = vscode.window.createOutputChannel('KBEngine Ruff');
  const ruffDiagnostics = vscode.languages.createDiagnosticCollection('kode-ruff');
  context.subscriptions.push(ruffChannel, ruffDiagnostics);

  // Batch A2 (inspection sheet kode-ruff-format-statusbar.md): the workspace root pyproject.toml
  // [tool.ruff] bootstrap — detect once before lint/format's first run (idempotent within a session: after a refusal
  // don't ask again, when ready don't re-check). On by default, `kbengine.ruff.ensureConfig` can turn it off;
  // the red line = never touch an existing [tool.ruff]; on doubt the append face is honestly marked unsafe and skipped.
  const ruffConfigEnsureDeps = {
    getSettingEnabled: () =>
      vscode.workspace.getConfiguration('kbengine.ruff').get<boolean>('ensureConfig', true),
    workspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null,
    rootFileExists: (name: string) => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      return root !== undefined && fs.existsSync(path.join(root, name));
    },
    readFileText: (name: string) => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (root === undefined) {
        return null;
      }
      try {
        return fs.readFileSync(path.join(root, name), 'utf8');
      } catch {
        return null;
      }
    },
    writeFileText: (name: string, content: string) => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (root === undefined) {
        return false;
      }
      try {
        fs.writeFileSync(path.join(root, name), content, 'utf8');
        return true;
      } catch {
        return false;
      }
    },
    showInformationMessage: (message: string, ...items: string[]) =>
      vscode.window.showInformationMessage(message, ...items)
  };
  // Shared wiring: the command entry (lint/format) and the generator entry (codeGenerator) share one
  // session ("remember once asked"); the generator's activation order comes first, and by its generation-phase calls it is already wired.
  wireSharedRuffConfigEnsure(ruffConfigEnsureDeps);
  const ensureRuffConfigOnce = () => ensureRuffConfigShared();

  // C-23 behavior knowledge pipeline (pit→lint/code action/hover): three rules (KBE-PY-015/
  // 016/017) each own their independent diagnostic set and quick fix provider with self-owned assembly (trapDiagnosticsWiring
  // with its own event listening, not entering the main scheduling chain); the hover behavior note is wired in
  // languageProviders/hover.ts self-attribute hover face. Registration points go after all existing diagnostic sets (set creation
  // order = registry order, consumers take sets in order, not stealing existing indices)
  wireTrapLintDiagnostics(context, entityMappingManager);
  // KODE-IDXREL-001 / KBE-PY-031 entity reference cache diagnostics: independent set, self-owned event listening
  // (not into the trap Rust aggregation — the response face only recognizes three codes); registration point is after trap
  wireEntityReferenceCacheDiagnostics(context, entityMappingManager);
  // KSEM-CFG-05 config value validation diagnostics (independent set kbengine-config-value, self-owned listening,
  // evidence-grading types Error/Warning enum/Unknown Information); registration point is after all existing diagnostic
  // sets — set creation order = registry order, consumers take sets in order)
  wireConfigValueDiagnostics(context);
  const ruffLintDeps = {
    getWorkspacePythonFiles: async () => {
      // 2026-11-23 narrowing order propagated: when the KBEngine scan root exists only collect py under scripts;
      // with no root (a real non-KBEngine python project) keep the full workspace, the ruff general face unchanged.
      // P2 closure (2026-11-24): unify on findFilesForKbengineSurfaces — the anchor-root
      // precheck and the misconfiguration zero-file gate are folded into the shared entry; the local triple falls back to
      // a bare workspace full-glob scan when misconfigured, masking the config error. legacyMaxResults only applies to
      // the old bare glob leg (RUFF_MAX_FILES+1 existing semantics); the narrowing leg's truncation is kept by the slice.
      return (await findFilesForKbengineSurfaces('**/*.py', '**/node_modules/**', {
        legacyMaxResults: RUFF_MAX_FILES + 1
      }))
        .slice(0, RUFF_MAX_FILES + 1)
        .map(uri => uri.fsPath);
    },
    getInterpreterPath: () => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      return resolveProfileInterpreter(root).interpreterPath || null;
    },
    runPipInstall: (interpreterPath: string) =>
      new Promise<{ ok: boolean; output: string }>(resolve => {
        execFile(interpreterPath, ['-m', 'pip', 'install', 'ruff'], (error, stdout, stderr) => {
          resolve({ ok: !error, output: `${stdout ?? ''}\n${stderr ?? ''}`.trim() });
        });
      }),
    showInformationMessage: (message: string, ...items: string[]) =>
      vscode.window.showInformationMessage(message, ...items),
    showErrorMessage: async (message: string) => {
      await vscode.window.showErrorMessage(message);
    },
    setDiagnostics: (entries: Array<{ file: string; diags: RuffDiag[] }>) => {
      ruffDiagnostics.clear();
      for (const { file, diags } of entries) {
        ruffDiagnostics.set(
          vscode.Uri.file(file),
          diags.map(
            d =>
              new vscode.Diagnostic(
                new vscode.Range(d.line - 1, d.col - 1, d.endLine - 1, d.endCol - 1),
                `${d.code ? `${d.code}: ` : ''}${d.message}`,
                d.severity === 'error'
                  ? vscode.DiagnosticSeverity.Error
                  : vscode.DiagnosticSeverity.Warning
              )
          )
        );
      }
    },
    channel: ruffChannel
  };
  const ruffLintCommand = vscode.commands.registerCommand('kbengine.python.ruffLint', async () => {
    await ensureRuffConfigOnce();
    const summary = await runRuffLintCommand(ruffLintDeps);
    ruffChannel.appendLine(`[ruff] ${summary}`);
    ruffChannel.show(true);
    await vscode.window.showInformationMessage(summary);
  });
  const installRuffCommand = vscode.commands.registerCommand(
    'kbengine.python.installRuff',
    async () => {
      const summary = await runInstallRuffCommand(ruffLintDeps);
      ruffChannel.appendLine(`[ruff] ${summary}`);
      await vscode.window.showInformationMessage(summary);
    }
  );
  context.subscriptions.push(ruffLintCommand, installRuffCommand);

  // Batch A (2026-11-18 inspection sheet kode-ruff-format-statusbar.md): ruff format one-click
  // formatting + automatic provider registration (not stealing the default). Bridge = backend/ruffFormat.ts
  // (`$/kode/ruff/format`), zero vscode in the orchestration core, only assembly here. ruff resolution is
  // sourced the same as ruffLint: prefer under the selected interpreter bin (ruffExePathForInterpreter),
  // PATH fallback on the Rust side. Probe/format/provider all go through getRuffPath, to prevent the half-usable state where
  // the probe hits but formatting misses.
  const ruffFormatDeps = {
    getActivePythonFile: () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== 'python' || editor.document.isClosed) {
        return null;
      }
      return { fileName: editor.document.fileName, content: editor.document.getText() };
    },
    applyFormattedText: (text: string) => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return;
      }
      void editor.edit(builder => {
        const full = new vscode.Range(
          editor.document.positionAt(0),
          editor.document.positionAt(editor.document.getText().length)
        );
        builder.replace(full, text);
      });
    },
    getInterpreterPath: ruffLintDeps.getInterpreterPath,
    getRuffPath: () => {
      const interpreter = ruffLintDeps.getInterpreterPath();
      return interpreter ? ruffExePathForInterpreter(interpreter) : undefined;
    },
    runPipInstall: ruffLintDeps.runPipInstall,
    showInformationMessage: (message: string, ...items: string[]) =>
      vscode.window.showInformationMessage(message, ...items),
    showErrorMessage: async (message: string) => {
      await vscode.window.showErrorMessage(message);
    },
    channel: ruffChannel
  };
  const ruffFormatCommand = vscode.commands.registerCommand('kbengine.python.ruffFormat', async () => {
    await ensureRuffConfigOnce();
    await runRuffFormatCommand(ruffFormatDeps);
  });
  context.subscriptions.push(ruffFormatCommand);

  // Probe and register at activation time (non-blocking activation): with ruff → document/range two providers;
  // only when editor.defaultFormatter is unset, prompt once "set as default", write only on click, never auto-change.
  void ensureRuffFormatterRegistered({
    probeRuffAvailable: async () => {
      const call = await runRuffFormat(
        'x = 1\n',
        '/__kode_ruff_format_probe__.py',
        ruffFormatDeps.getRuffPath()
      );
      return call.status === 'ok' && call.result.available;
    },
    registerDocumentFormattingEditProvider: (selector, provider) => {
      context.subscriptions.push(
        vscode.languages.registerDocumentFormattingEditProvider(
          selector as vscode.DocumentSelector,
          provider as vscode.DocumentFormattingEditProvider
        )
      );
    },
    registerDocumentRangeFormattingEditProvider: (selector, provider) => {
      context.subscriptions.push(
        vscode.languages.registerDocumentRangeFormattingEditProvider(
          selector as vscode.DocumentSelector,
          provider as vscode.DocumentRangeFormattingEditProvider
        )
      );
    },
    getDefaultFormatter: () =>
      vscode.workspace.getConfiguration('editor').get<string | undefined>('defaultFormatter'),
    setDefaultFormatter: () => {
      void vscode.workspace
        .getConfiguration('editor')
        .update('defaultFormatter', 'cuihairu.kode-kbengine', vscode.ConfigurationTarget.Global);
    },
    getRuffPath: ruffFormatDeps.getRuffPath,
    showInformationMessage: (message: string, ...items: string[]) =>
      vscode.window.showInformationMessage(message, ...items)
  }).catch(() => undefined);

  // KODE-SYN-006: .def native formatting (both whole-document and selection faces, core at the Rust precise-span
  // face). Register both providers unconditionally, not stealing editor.defaultFormatter;
  // when Rust is unavailable the provider honestly returns empty edits, never guesses or half-changes.
  const defFormatProvider = new KBEngineDefFormatProvider();
  context.subscriptions.push(
    vscode.languages.registerDocumentFormattingEditProvider(
      defDocumentSelector,
      defFormatProvider
    ),
    vscode.languages.registerDocumentRangeFormattingEditProvider(
      defDocumentSelector,
      defFormatProvider
    )
  );

  // After discovery finishes at activation, auto-drop one report; when there are issues prompt the user to view/copy back the report in the output panel.
  // UX-REVIEW-002b/002c: the same flow feeds the sidebar "Start" entry's observable state (identifying/
  // not-found/failed/ready, and stale root results are discarded outright), recognition failure is no longer a
  // silent unhandled rejection — the old code voided the promise without catch, the failure path all dark.
  const makeDiscoveryDeps = (root: string): DiscoveryPromptDeps | null => {
    const workspaceState = context.workspaceState;
    if (!workspaceState) {
      return null; // Test doubles/embedded scenarios: skip silently, no disk-level memory (existing convention)
    }
    const discoveryStateKey = `kbengine.discovery.${root}`;
    return {
      showQuickPick: (items, title) =>
        vscode.window.showQuickPick(items, { placeHolder: title, ignoreFocusOut: true }),
      recall: () =>
        workspaceState.get<Partial<Record<DiscoveryKey, string>>>(discoveryStateKey),
      remember: (_root, choices) =>
        void workspaceState.update(discoveryStateKey, choices)
    };
  };
  const startEntryController = new StartEntryController({
    getWorkspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null,
    runDiscovery: async root => {
      const discoveryDeps = makeDiscoveryDeps(root);
      if (!discoveryDeps) {
        return; // No workspaceState: skip the question flow, state derived directly from the scan cache
      }
      await runWorkspaceDiscovery(discoveryDeps, root);
    },
    onDiscoverySettled: (root, kind) => {
      // Existing convention restored: when context.workspaceState is missing the old code skips the whole
      // discovery face (questioning+report+warning) entirely — here too it is skipped, else a host without
      // workspaceState would get a spurious discovery warning (the extension test double is exactly that shape).
      if (!makeDiscoveryDeps(root)) {
        return;
      }
      // failed does not drop a report — the scan itself just threw, scanning again only throws a second time; details are in the
      // "Start" view, after the fix go through "Re-identify".
      if (kind === 'failed') {
        return;
      }
      // After identification lands, auto-drop the report, prompt if there are issues (root guard kept, 002a-1)
      if (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath !== root) { return; }
      const issueCount = writeDiscoveryReport(root);
      if (issueCount > 0) {
        vscode.window.showWarningMessage(
          l10nText('{count} discovery issues found; see the "{channel}" output panel', { count: issueCount, channel: DISCOVERY_REPORT_CHANNEL_NAME })
        );
      }
    },
    onDidChangeWorkspaceFolders: vscode.workspace.onDidChangeWorkspaceFolders,
    // IDE-UX-001/002: run readiness probed live (engine binary then config,
    // first missing named); fixing binPath/configPath re-checks in place via
    // the controller's tree refresh
    getRunReadiness: () => deriveRunReadiness(serverManager.getBinPath(), serverManager.getConfigPath()),
    onDidChangeRunConfiguration: vscode.workspace.onDidChangeConfiguration,
    registerTreeDataProvider: provider =>
      vscode.window.registerTreeDataProvider('kbengine.start', provider),
    subscriptions: context.subscriptions
  });
  const fixRunPath = vscode.commands.registerCommand('kbengine.start.fixRunPath', async (setting: string) => {
    if (setting !== 'kbengine.engineRoot' && setting !== 'kbengine.assetsRoot') return;
    const active = resolveActiveProfile(context.workspaceState);
    const folder = vscode.workspace.workspaceFolders?.[0];
    const picks = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false, defaultUri: folder?.uri
    });
    const selected = picks?.[0]?.fsPath;
    if (!selected || active?.id !== resolveActiveProfile(context.workspaceState)?.id) return;
    const engine = setting === 'kbengine.engineRoot';
    const candidates = engine ? [selected, path.join(selected, 'kbe'), path.resolve(selected, '../..')] : [selected];
    const root = candidates.find(candidate => fs.existsSync(engine
      ? path.join(candidate, 'bin', 'server', process.platform === 'win32' ? 'machine.exe' : 'machine')
      : path.join(candidate, 'res', 'server', 'kbengine.xml')));
    if (!root) {
      void vscode.window.showWarningMessage(l10nText(engine
        ? 'Select a KBEngine installation containing bin/server/machine.'
        : 'Select an assets directory containing res/server/kbengine.xml.'));
      return;
    }
    try {
      const key = engine ? 'engineRoot' : 'assetsRoot';
      if (active) {
        await new ProjectProfileStore(context.workspaceState).saveRoots(active.id, { [key]: root });
      } else {
        const configuration = vscode.workspace.getConfiguration('kbengine', folder?.uri);
        await configuration.update(key, root, vscode.ConfigurationTarget.Workspace);
      }
      startEntryController.refreshRunReadiness();
    } catch {
      void vscode.window.showErrorMessage(l10nText('Could not save the selected KBEngine directory.'));
    }
  });
  context.subscriptions.push(fixRunPath, onDidChangeActiveProfile(() => startEntryController.refreshRunReadiness()));
  const retryDiscoveryCommand = vscode.commands.registerCommand(
    'kbengine.start.retryDiscovery',
    async () => {
      await startEntryController.retry();
    }
  );
  context.subscriptions.push(retryDiscoveryCommand);

  // Real-machine NLS probe (UX-REVIEW-010f / KODE-I18N real-machine acceptance gate): returns the next runtime string pick
  // from the current extension context. Not in contributes declaration = no command panel entry,
  // only for the real-machine suite to verify via executeCommand that "the command callback runs in the tested extension context,
  // l10nText = the same product string pick path" (--bundlefallback missing-key fallback walkthrough).
  const l10nProbeCommand = vscode.commands.registerCommand(
    'kbengine.l10nProbe',
    (message: string, args?: Record<string, string | number | boolean>) => l10nText(message, args)
  );
  context.subscriptions.push(l10nProbeCommand);
  startEntryController.begin();
}
