// SRC-001 L5 abstraction layer (KODE-ARCH pure move, zero behavior change): the composition root's view activator group.
// Duty (analysis doc docs/design/src-001-extension-abstraction-layers.md L5):
// six view domains each become an activator, called in place by the composition root to keep the wiring order and the watcher-creation
// order contract -- (1) entity browser tree + open/refresh commands; (2) HTTP quick request service and commands;
// (3) final config synthesis (content provider/open/manual commands); (4) file-history/scope-history tree views,
// the version virtual document provider and six commands (query gate/toggle gates per domain); (5) the final config resident tree +
// the kbengine*.xml linkage watcher; (6) the quick action tree view and four commands.
// Shape: cross-domain consumers go through returned handles (Q1→Q2's httpRequestService/quickActionManagerRef,
// FC1→FC2's finalConfigProvider, the root tail command's openFinalConfig, hot-reload/monitoring/
// temp-edit's quickActionManager/httpRequestChannel); the hotReloadVersionRefresh
// forward-reference holder is passed in via deps (call sites come after its declaration); region text unchanged.

import * as vscode from 'vscode';
import { l10nText } from '../nlsRuntime';
import * as fs from 'fs';
import * as path from 'path';
import { DefinitionSymbolIdentity, EntityMethodSection } from '../entityMapping';
import { EntityExplorerProvider, entityExplorerBadgeOf, type EntityTreeNode } from '../explorerProviders';
import { parseHttpRequestEntries } from '../backend/httpRequests';
import { HttpRequestService } from '../backend/httpRequestService';
import {
  analyzeRawLegacyModuleEntries,
  buildRequestPreviewRows,
  hasConfiguredDualNameScriptRoot,
  rewriteRawEntryLegacyModule,
  spliceMigratedEntry
} from '../backend/hotReloadRequestPreview';
import { hotReloadSectionReader, readHotReloadSettings } from '../hotReload';
import { QuickActionManager } from '../quickActions';
import { QuickActionTreeProvider } from '../quickActionTree';
import { setupTypeStubRegeneration } from '../pythonTypeStubs';
import {
  activateFolderColorDecorations,
  folderColorGroupIconPath,
  folderColorsEnabledFromConfig,
  folderColorsGateNow,
  type FolderColorGroupCategory
} from './folderColors';
import { ConfigVisualizerPanel } from '../configVisualizerPanel';
import {
  findEntityDefinitionFile,
  getDefinitionEntries,
} from '../definitionWorkspace';
import { activateExplorerRootDecorations } from './explorerRoots';
import {
  GIT_HISTORY_CONTEXT_KEY,
  GIT_HISTORY_ENABLED_SETTING,
  GIT_HISTORY_SHOW_COMMAND,
  GIT_HISTORY_SHOW_RANGE_COMMAND,
  readGitHistoryEnabled,
  runGitHistoryWhenEnabled,
  rangeHistoryDirtyGuard,
} from '../backend/gitHistory';
import {
  GitHistoryTreeProvider,
  defaultGitHistoryDeps,
  historyViewTitle,
  type GitHistoryItem,
} from '../gitHistoryTree';
import {
  GIT_HISTORY_VERSION_SCHEME,
  GitHistoryVersionContentProvider,
  defaultVersionQueryDeps,
  makeVersionUri,
  openVersionContent,
  openVersionDiff,
} from '../gitHistoryDiff';
import {
  GitRangeHistoryTreeProvider,
  defaultRangeHistoryDeps,
  rangeHistoryViewTitle,
  type RangeHistoryItem,
} from '../gitRangeHistoryTree';
import { editorSelectionToRange } from '../backend/gitSelectionMap';
import { sharedGitQueryGate } from '../backend/gitQueryGate';
import {
  KBE_CONFIG_SCHEME,
  KBE_CONFIG_VIRTUAL_PATH,
  FinalConfigContentProvider,
  FinalConfigTreeProvider,
  buildFinalServerConfig,
  resetDatabaseInterfaceConfigCache,
} from '../serverConfigMerge';
import { ensureConfigResolved, type ConfigResolvedState } from '../serverConfigResolve';
import type { EntityMappingManager } from '../entityMapping';

export interface EntityExplorerViewsDeps {
  context: vscode.ExtensionContext;
  entityMappingManager: EntityMappingManager;
}

export interface ViewsDeps {
  context: vscode.ExtensionContext;
}

export interface HttpRequestViewsDeps {
  context: vscode.ExtensionContext;
}

/** Q1 shared handle: Q2 wiring and the temp-edit hot-reload log are consumed through this */
export interface HttpRequestViewsShared {
  httpRequestService: HttpRequestService;
  quickActionManagerRef: { current?: QuickActionManager };
  httpRequestChannel: vscode.OutputChannel;
}

export interface FinalConfigViewsDeps {
  context: vscode.ExtensionContext;
}

/** FC1 shared handle: the activation-tail default-on command/resident tree/linkage watcher are consumed through this */
export interface FinalConfigViewsShared {
  openFinalConfig: (auto: boolean) => Promise<void>;
  finalConfigProvider: FinalConfigContentProvider;
  /** Opens the visualization panel (GUI); the activation tail picks between the two per the finalConfigView setting */
  showFinalConfigGui: () => Promise<void>;
}

/**
 * Default view for the final config (`kbengine.finalConfigView`; 2026-11-12 user order: final config
 * opens the graphical interface by default). gui = visualization panel (default); text = text merged view.
 */
export function finalConfigViewPreference(): 'gui' | 'text' {
  return vscode.workspace.getConfiguration('kbengine').get<'gui' | 'text'>('finalConfigView', 'gui');
}

export interface FinalConfigTreeViewsDeps {
  context: vscode.ExtensionContext;
  finalConfigProvider: FinalConfigContentProvider;
}

export interface QuickActionTreeViewsDeps {
  context: vscode.ExtensionContext;
  httpRequestService: HttpRequestService;
  quickActionManagerRef: { current?: QuickActionManager };
  hotReloadVersionRefresh: { refresh?: (forceRender?: boolean) => void };
}

export interface QuickActionTreeViewsShared {
  quickActionManager: QuickActionManager;
}

export function activateEntityExplorerViews(deps: EntityExplorerViewsDeps): void {
  const { context, entityMappingManager } = deps;

  // Register sidebar views. UX-REVIEW-011 (1) pinned to top (package.json) + (3) title count badge:
  // getRootGroups reports counts only on a real run (lazy view does not pre-scan); the host sets TreeView.badge from it;
  // restricted hosts (fake-vscode without createTreeView) degrade to registerTreeDataProvider,
  // so the badge face is absent with it (same guard precedent as gitHistory).
  const entityTreeViewRef: { view?: vscode.TreeView<EntityTreeNode> } = {};
  // FOLDER-COLOR-001 folder coloring: group icons read a two-condition gate at render time (switch + Kode theme family,
  // either missing = default ThemeIcon); gate flips through activateFolderColorDecorations'
  // onGateChanged callback to swap/remove icons by refreshing the tree, with zero polling on the config side.
  const folderColorGroupIcons = (category: FolderColorGroupCategory) =>
    folderColorGroupIconPath(
      context.extensionUri,
      category,
      folderColorsGateNow(
        folderColorsEnabledFromConfig(vscode.workspace.getConfiguration('kbengine')),
        vscode.workspace.getConfiguration('workbench').get<string>('colorTheme', '')
      )
    );
  const entityExplorerProvider = new EntityExplorerProvider(counts => {
    const badge = entityExplorerBadgeOf(counts);
    if (entityTreeViewRef.view) {
      entityTreeViewRef.view.badge = badge ?? undefined;
    }
  }, folderColorGroupIcons);
  if (typeof vscode.window.createTreeView === 'function') {
    const entityTreeView = vscode.window.createTreeView('kbengine.entityExplorer', {
      treeDataProvider: entityExplorerProvider,
      showCollapseAll: false
    });
    entityTreeViewRef.view = entityTreeView;
    context.subscriptions.push(entityTreeView);
  } else {
    context.subscriptions.push(
      vscode.window.registerTreeDataProvider('kbengine.entityExplorer', entityExplorerProvider)
    );
  }
  // FOLDER-COLOR-001: file tree decoration provider (native Explorer file level; no output for directories)
  activateFolderColorDecorations({
    context,
    onGateChanged: () => entityExplorerProvider.refresh()
  });
  // Dual-root decoration (2026-11-24): marks the active profile's engineRoot/assetsRoot directories in Explorer
  activateExplorerRootDecorations(context);

  // Command that refreshes the entity browser
  const refreshCommand = vscode.commands.registerCommand(
    'kbengine.refreshExplorer',
    () => entityExplorerProvider.refresh()
  );
  context.subscriptions.push(refreshCommand);

  const openEntityCommand = vscode.commands.registerCommand(
    'kbengine.entity.open',
    async (entityName?: string) => {
      let definitionPath: string | undefined | null;
      if (entityName) {
        definitionPath = findEntityDefinitionFile(entityName);
      } else {
        const folders = vscode.workspace.workspaceFolders ?? [];
        const entries = folders.flatMap(folder => getDefinitionEntries(folder.uri.fsPath, 'entity')
          .filter(entry => entry.exists)
          .map(entry => ({ label: entry.name, description: folder.name, filePath: entry.filePath })));
        if (entries.length === 0) {
          void vscode.window.showInformationMessage(l10nText('No entity definitions found in this workspace.'));
          return;
        }
        const picked = await vscode.window.showQuickPick(entries, {
          placeHolder: l10nText('Pick an entity definition and open it')
        });
        if (!picked) return;
        definitionPath = picked.filePath;
      }
      if (!definitionPath) {
        vscode.window.showWarningMessage(
          `打开实体定义失败: ${entityName}.def (未找到定义文件)`
        );
        return;
      }

      try {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(definitionPath));
        await vscode.window.showTextDocument(document);
      } catch (error) {
        vscode.window.showWarningMessage(
          `打开实体定义失败: ${entityName}.def (${error})`
        );
      }
    }
  );
  context.subscriptions.push(openEntityCommand);

  const openEntityMethodCommand = vscode.commands.registerCommand(
    'kbengine.entity.method.open',
    async (
      identityOrEntityName: DefinitionSymbolIdentity | string,
      methodName?: string,
      section?: EntityMethodSection
    ) => {
      // The empty-target early return must precede label concatenation: the original implementation read identityOrEntityName.ownerName first,
      // so a call without arguments (command palette) threw TypeError before the guard -- a real defect pinned by assembly tests
      if (!identityOrEntityName) {
        return;
      }

      const label = typeof identityOrEntityName === 'string'
        ? `${identityOrEntityName}.${methodName || ''} (${section || ''})`
        : `${identityOrEntityName.ownerName}.${identityOrEntityName.symbolName} (${identityOrEntityName.section || ''})`;

      try {
        const didOpen = typeof identityOrEntityName === 'string'
          ? await entityMappingManager.openMethodTarget(identityOrEntityName, methodName, section)
          : await entityMappingManager.openMethodTarget(identityOrEntityName);
        // Unreachable (classified in batch 71): the implicit else arm of this if (recorded by v8-to-istanbul as arm#1
        // with armLoc=undefined) is a negative artifact. Real behavior is pinned by the existing cases:
        // - "method.open silent on the success side" (extension.test.ts) and
        // - 4 cases across the two extensionBranches.test.ts files call with string/identity
        // forms and assert no warning, i.e. didOpen=true takes the implicit else.
        // For if statements without an explicit else block, v8 does not increment the implicit else counter with execution
        // (see the batch 71 section of TESTING.md); this is a known toolchain defect and does not reflect real reachability.
        /* istanbul ignore start */
        if (!didOpen) {
        /* istanbul ignore stop */
          vscode.window.showWarningMessage(
            `打开实体方法失败: ${label}`
          );
        }
      } catch (error) {
        vscode.window.showWarningMessage(
          `打开实体方法失败: ${label} (${error})`
        );
      }
    }
  );
  context.subscriptions.push(openEntityMethodCommand);

}


export function activateHttpRequestViews(deps: HttpRequestViewsDeps): HttpRequestViewsShared {
  const { context } = deps;

  // HTTP quick request (batch 105): OUTPUT channel log + list quick pick + named run
  // (bind actual shortcuts to args.name for this command via Keyboard Shortcuts)
  const quickActionManagerRef: { current?: QuickActionManager } = {};
  const httpRequestChannel = vscode.window.createOutputChannel(l10nText('KBEngine HTTP Quick Requests'));
  const httpRequestService = new HttpRequestService({
    getEntries: () =>
      parseHttpRequestEntries(vscode.workspace.getConfiguration('kbengine').get('httpRequests')),
    // RUST-422 (HR-QA-010): assembly injects the trust probe, read at execution time (the user can change Trust Workspace)
    isWorkspaceTrusted: () => vscode.workspace.isTrusted,
    // RUST-420 (HR-QA-008): explicit grant for non-loopback endpoints, read at execution time (same stance as the trust gate)
    allowNonLoopback: () =>
      vscode.workspace.getConfiguration('kbengine').get<boolean>('http.allowNonLoopback', false),
    log: line => httpRequestChannel.appendLine(line),
    notifyError: message => {
      void vscode.window.showErrorMessage(message);
    },
    getTemplateContext: () => {
      const editor = vscode.window.activeTextEditor;
      return {
        filePath: editor?.document.uri.fsPath,
        cursorLineZeroBased: editor?.selection.active.line,
        selection: editor ? editor.document.getText(editor.selection) : undefined,
        workspaceRoots: (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath),
        // HR-MOD-012 both name faces share a source: the same scriptRoot setting as the default hotfix, so templates can use
        // ${reloadModule}/${fullModule}; when unset, both placeholders expand to an empty string as-is.
        // RUST-441/HR-DOD-002: the manual command face takes the same args as the automatic face -- allowRootLevelStem
        // follows the same tolerance, so with root-level single-layer script keys on, both template names match the automatic face.
        scriptRoot: vscode.workspace.getConfiguration('kbengine').get<string>('hotReload.tempEdit.scriptRoot', ''),
        allowRootLevelStem: readHotReloadSettings(hotReloadSectionReader()).allowRootLevelStem
      };
    },
    // ${module} package boundary probe: a directory counts as a package segment only with __init__.py (base/cell etc.
    // role directories without __init__.py are not modules; batch 153 user order)
    isPackageDir: dirPath => fs.existsSync(path.join(dirPath, '__init__.py'))
  });
  const runHttpQuickPickCommand = vscode.commands.registerCommand(
    'kbengine.httpRequests.run',
    async () => {
      const combined = quickActionManagerRef.current
        ? (await quickActionManagerRef.current.getTreeData()).httpRequests
        : [];
      const entries = combined;
      const configuredEntries = parseHttpRequestEntries(vscode.workspace.getConfiguration('kbengine').get('httpRequests'));
      if (entries.length === 0) {
        void vscode.window.showInformationMessage(
          '没有已启用的 HTTP 快捷请求(可配置于 .kbengine/debug.json 或设置 kbengine.httpRequests)'
        );
        return;
      }
      const picked = await vscode.window.showQuickPick(
        entries.map(entry => ({
          label: entry.name,
          description: `${entry.method} ${entry.target}`,
          detail: `${entry.requestSource === 'settings' ? '来源：kbengine.httpRequests 设置' : '来源：.kbengine/debug.json'}${entry.requestSource === 'settings' && configuredEntries[entry.requestIndex]?.keybinding ? ` · 键位: ${configuredEntries[entry.requestIndex].keybinding}` : ''}`,
          entry
        })),
        { placeHolder: '选择要运行的 HTTP 快捷请求' }
      );
      if (picked) {
        await quickActionManagerRef.current?.runByName(`@http:${picked.entry.requestSource}:${picked.entry.requestIndex}`);
      }
    }
  );
  const runNamedHttpCommand = vscode.commands.registerCommand(
    'kbengine.httpRequest.run',
    async (args?: { name?: string }) => {
      const name = args?.name;
      if (!name) {
        void vscode.window.showWarningMessage(
          'kbengine.httpRequest.run 需要 args.name(在键盘快捷方式里以 args 传入);或改用 kbengine.httpRequests.run 从合并列表选择'
        );
        return;
      }
      const manager = quickActionManagerRef.current;
      if (manager) {
        const entry = (await manager.getTreeData()).httpRequests.find(item => item.name === name);
        if (entry) await manager.runByName(`@http:${entry.requestSource}:${entry.requestIndex}`);
        else await httpRequestService.runByName(name);
      }
    }
  );
  // HR-MOD-013 user-visible commands: request preview (build only, never send) + legacy config ${module} compatibility
  // migration (analyze/suggest/write only after explicit confirmation; never silently alter saved templates = pure check only touches confirmed entries).
  const activeFile = (): string => vscode.window.activeTextEditor?.document.uri.fsPath ?? '';
  const hotReloadScriptRoot = (): string =>
    vscode.workspace.getConfiguration('kbengine').get<string>('hotReload.tempEdit.scriptRoot', '');
  const previewHttpRequestCommand = vscode.commands.registerCommand(
    'kbengine.httpRequest.preview',
    () => {
      const file = activeFile();
      if (file.length === 0) {
        void vscode.window.showInformationMessage('请求预览需要活动编辑器(打开一个 .py 文件后再试)');
        return;
      }
      const editor = vscode.window.activeTextEditor;
      const rows = buildRequestPreviewRows({
        file,
        entries: parseHttpRequestEntries(vscode.workspace.getConfiguration('kbengine').get('httpRequests')),
        scriptRoot: hotReloadScriptRoot(),
        isPackageDir: dirPath => fs.existsSync(path.join(dirPath, '__init__.py')),
        allowRootLevelStem: readHotReloadSettings(hotReloadSectionReader()).allowRootLevelStem,
        cursorLineZeroBased: editor?.selection.active.line,
        selection: editor ? editor.document.getText(editor.selection) : undefined,
        workspaceRoots: (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath)
      });
      if (rows.length === 0) {
        httpRequestChannel.appendLine('请求预览:无可预览请求(未配置 kbengine.httpRequests 条目)');
      }
      for (const row of rows) {
        httpRequestChannel.appendLine(`── ${row.name}(${row.source}${row.skippedReason ? ` · ${row.skippedReason}` : ''})`);
        httpRequestChannel.appendLine(`    双名: fullModule=${row.moduleNames.fullModule || '(不可解)'} · requestModule=${row.moduleNames.requestModule || '(不可解)'} · legacy ${'${module}'}=${row.moduleNames.legacyModule}`);
        httpRequestChannel.appendLine(`    ${row.method} ${row.url}`);
        for (const [key, value] of Object.entries(row.headers)) {
          httpRequestChannel.appendLine(`    ${key}: ${value}`);
        }
        if (row.body.length > 0) {
          httpRequestChannel.appendLine(`    body: ${row.body}`);
        }
      }
      httpRequestChannel.show(true);
    }
  );
  const migrateLegacyModuleCommand = vscode.commands.registerCommand(
    'kbengine.httpRequests.migrateLegacyModule',
    async () => {
      const configuration = vscode.workspace.getConfiguration('kbengine');
      const raw = configuration.get<unknown>('httpRequests', undefined);
      const analysis = analyzeRawLegacyModuleEntries(raw);
      if (analysis.usages.length === 0) {
        void vscode.window.showInformationMessage(
          '没有条目使用旧 ${module} 占位,无需迁移(kbengine.httpRequests)'
        );
        return;
      }
      const picked = await vscode.window.showQuickPick(
        analysis.usages.map(usage => ({
          label: usage.name,
          description: `${usage.total} 处 ${'${module}'}(${usage.fields.map(field => `${field.field}${field.key ? `:${field.key}` : ''}×${field.count}`).join(', ')})`,
          usage
        })),
        { placeHolder: '选择要迁移的条目(旧 ${module} → ${fullModule},双名面)' }
      );
      if (!picked) {
        return;
      }
      if (!analysis.canSuggest) {
        return;
      }
      if (!hasConfiguredDualNameScriptRoot(
        configuration.get<unknown>('hotReload.tempEdit.scriptRoot', ''),
        configuration.get<unknown>('hotReload.tempEdit.scriptRoots', undefined)
      )) {
        void vscode.window.showWarningMessage(
          '未配置 kbengine.hotReload.tempEdit.scriptRoot/scriptRoots,迁移后 ${fullModule} 会展开空串——先配脚本资源根再迁移'
        );
        return;
      }
      const confirmed = await vscode.window.showQuickPick(
        [
          { label: `迁移 '${picked.usage.name}':${'${module}'} → ${'${fullModule}'}(写入工作区设置)` },
          { label: '取消(不改任何配置)' }
        ],
        { placeHolder: '确认写入?其余条目逐字保留,仅改确认条目的模板字符串' }
      );
      if (!confirmed || !confirmed.label.startsWith('迁移')) {
        return;
      }
      const rawArray = Array.isArray(raw) ? raw : [];
      const target = rawArray[picked.usage.index];
      if (typeof target !== 'object' || target === null) {
        return;
      }
      const { next } = rewriteRawEntryLegacyModule(target as Record<string, unknown>);
      const updated = spliceMigratedEntry(rawArray, picked.usage.index, next);
      await configuration.update('httpRequests', updated, vscode.ConfigurationTarget.Workspace);
      void vscode.window.showInformationMessage(
        `已迁移 '${picked.usage.name}'(${picked.usage.total} 处 ${'${module}'} → ${'${fullModule}'});其余条目逐字保留`
      );
    }
  );
  context.subscriptions.push(httpRequestChannel, runHttpQuickPickCommand, runNamedHttpCommand, previewHttpRequestCommand, migrateLegacyModuleCommand);

  return {
    httpRequestService,
    quickActionManagerRef,
    httpRequestChannel
  };
}


export function activateFinalConfigViews(deps: FinalConfigViewsDeps): FinalConfigViewsShared {
  const { context } = deps;

  // Final server config merge (batch 112 user order: load defaults first, then component kbengine.xml overrides).
  // Default-on order: available on activation (background preview does not steal focus), persistent sidebar node, refresh on file save,
  // and the command entry is kept.
  const finalConfigProvider = new FinalConfigContentProvider();
  const finalConfigContentProvider = vscode.workspace.registerTextDocumentContentProvider(
    KBE_CONFIG_SCHEME,
    finalConfigProvider
  );
  context.subscriptions.push(finalConfigContentProvider);

  // Open the merged view. auto = activation automatic path: on locate failure skip silently with no error, background tab;
  // manual command = explicit error and normal focused open.
  // KODE-CFG-009: merged values go through core resolve (`$/kode/config/resolve`). During activation the gate
  // may not be ready yet (core service cold start / test double installed only after activate), so when the first read is unavailable
  // the auto path does one bounded delayed retry -- if wiring completes meanwhile the view appears, otherwise it stays
  // silently skipped; the manual command does not retry (the user is present, so failure is reported explicitly).
  // Final config location log (user order: the paths of the two config files found are visible): text view and GUI
  // panel share the channel name; the failure arm also logs null and the reason, so auto stays silent with no popup yet remains checkable in OUTPUT.
  const finalConfigLog = vscode.window.createOutputChannel(l10nText('KBEngine Final Config'));
  context.subscriptions.push(finalConfigLog);
  let lastLoggedMark = '';
  const logResolvedConfig = (state: ConfigResolvedState | null): void => {
    const defaults = state?.defaultsPath ?? l10nText('(not found)');
    const custom = state?.customPath ?? l10nText('(not found)');
    const mark = `${defaults}\n${custom}\n${state?.reason ?? ''}`;
    if (mark === lastLoggedMark) {
      return;
    }
    lastLoggedMark = mark;
    finalConfigLog.appendLine(
      l10nText('Final config resolved: defaults={defaults}, custom={custom}', { defaults, custom })
    );
    if (state?.reason) {
      finalConfigLog.appendLine(l10nText('Resolution reason: {reason}', { reason: state.reason }));
    } else if (state?.resolver) {
      finalConfigLog.appendLine(l10nText('Resolver: {resolver}', { resolver: state.resolver }));
    }
  };
  const FINAL_CONFIG_AUTO_RETRY_MS = 300;
  const openFinalConfig = async (auto: boolean): Promise<void> => {
    let state = await ensureConfigResolved().catch(() => null);
    logResolvedConfig(state);
    if (auto && buildFinalServerConfig().text.length === 0) {
      await new Promise(resolve => setTimeout(resolve, FINAL_CONFIG_AUTO_RETRY_MS));
      state = await ensureConfigResolved().catch(() => null);
      logResolvedConfig(state);
    }
    if (buildFinalServerConfig().text.length === 0) {
      if (!auto) {
        vscode.window.showErrorMessage(
          l10nText(
            'Cannot locate engine defaults kbengine_defaults.xml (check that kbengine.binPath points at the engine kbe/bin/server)'
          )
        );
      }
      return;
    }
    const uri = vscode.Uri.parse(`${KBE_CONFIG_SCHEME}:${KBE_CONFIG_VIRTUAL_PATH}`);
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(
      document,
      auto ? { preview: true, preserveFocus: true } : undefined
    );
  };

  // Regenerate type stubs automatically after types.xml is written (§4 phase 2): silent, with the zero-write discipline as fallback,
  // the export function self-gates when stubExport is off, so the watcher effectively idles. Hooked before the final-config watcher
  // because the watcher creation order during activate is an implicit contract of the existing probe tests
  setupTypeStubRegeneration(context);

  const showFinalConfigCommand = vscode.commands.registerCommand(
    'kbengine.config.showFinal',
    () => {
      // 2026-11-12 user order: final config opens the graphical interface by default; when finalConfigView=text
      // fall back to the text merged view (previous behavior).
      if (finalConfigViewPreference() === 'text') {
        return openFinalConfig(false);
      }
      return configVisualizer.show();
    }
  );
  context.subscriptions.push(showFinalConfigCommand);

  // Explicit entry to the text merged view (does not follow the finalConfigView setting).
  const showFinalTextCommand = vscode.commands.registerCommand(
    'kbengine.config.showFinalText',
    () => openFinalConfig(false)
  );
  context.subscriptions.push(showFinalTextCommand);

  // KODE-CFG-VIZ-001: config merge visualization panel (docs/design/config-visualization.md
  // §10). Singleton; reopening reveals + re-fetches resolve. The "Text View" button calls back to the final config
  // text merged view (manual path, explicit errors).
  const configVisualizer = new ConfigVisualizerPanel(() => {
    void openFinalConfig(false);
  });
  const visualizeCommand = vscode.commands.registerCommand(
    'kbengine.config.visualize',
    () => configVisualizer.show()
  );
  context.subscriptions.push(visualizeCommand, {
    dispose: () => configVisualizer.dispose()
  });

  return {
    openFinalConfig,
    finalConfigProvider,
    showFinalConfigGui: async () => {
      if ((await ensureConfigResolved()).defaultsPath) await configVisualizer.show(true);
    }
  };
}


export function activateGitHistoryViews(deps: ViewsDeps): void {
  const { context } = deps;

  // IDE-GIT-001: file history feature switch (on by default). Entry visibility is driven by a context key,
  // set once on activation and refreshed immediately on switch changes; queries (IDE-GIT-002..005) are wired later,
  // in this milestone command bodies never touch Git (user constraint 2026-10-29: query on demand, zero prefetch).
  const refreshGitHistoryContext = () => {
    const enabled = readGitHistoryEnabled(
      vscode.workspace.getConfiguration('kbengine')
    );
    void vscode.commands.executeCommand('setContext', GIT_HISTORY_CONTEXT_KEY, enabled);
    // IDE-GIT-011: disabling the setting cancels in-flight/queued history queries and clears the cache (the gate stays usable and recovers when re-enabled).
    if (!enabled) {
      sharedGitQueryGate.cancelAll();
    }
  };
  refreshGitHistoryContext();
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration(GIT_HISTORY_ENABLED_SETTING)) {
        refreshGitHistoryContext();
      }
    })
  );
  // IDE-GIT-005: file history sidebar view (kbengine.gitHistory) and command body wiring.
  // The view lives in the existing kbengine-explorer container; commands query only from a user entry (on demand,
  // zero Git calls when idle). The view title refreshes with state (file name @ base commit).
  const gitHistoryProvider = new GitHistoryTreeProvider(defaultGitHistoryDeps());
  // IDE-GIT-011: disposing/closing the view cancels all in-flight history queries for it (no leftover child processes).
  context.subscriptions.push({ dispose: () => gitHistoryProvider.dispose() });
  if (typeof vscode.window.createTreeView === 'function') {
    // Real host: TreeView can set its title dynamically (file name @ base commit) and can be focused
    const gitHistoryTree = vscode.window.createTreeView('kbengine.gitHistory', {
      treeDataProvider: gitHistoryProvider,
      showCollapseAll: false,
    });
    context.subscriptions.push(gitHistoryTree);
    // IDE-GIT-011: hiding the view cancels its in-flight queries (no leftover Git child processes; usable again when reopened).
    gitHistoryTree.onDidChangeVisibility?.(event => {
      if (!event.visible) gitHistoryProvider.cancelInFlight();
    });
    gitHistoryTree.title = historyViewTitle(gitHistoryProvider.getState());
    context.subscriptions.push(
      gitHistoryProvider.onDidChangeTreeData(() => {
        gitHistoryTree.title = historyViewTitle(gitHistoryProvider.getState());
      })
    );
  } else {
    // Restricted host (unit-test fake-vscode has no createTreeView): degrade to registering only the data
    // provider -- the view still renders, keeps the static package.json title, and activation is unaffected.
    context.subscriptions.push(
      vscode.window.registerTreeDataProvider('kbengine.gitHistory', gitHistoryProvider)
    );
  }

  const resolveHistoryTarget = (uri?: vscode.Uri): vscode.Uri | null => {
    if (uri instanceof vscode.Uri) return uri;
    const active = vscode.window.activeTextEditor?.document.uri;
    return active ?? null;
  };

  const showFileHistoryCommand = vscode.commands.registerCommand(
    GIT_HISTORY_SHOW_COMMAND,
    (uri?: vscode.Uri) => runGitHistoryWhenEnabled(
      readGitHistoryEnabled(vscode.workspace.getConfiguration('kbengine')),
      async () => {
        const target = resolveHistoryTarget(uri);
        if (!target) {
          void vscode.window.showInformationMessage('无活动文件可查看历史。');
          return;
        }
        await gitHistoryProvider.showHistory(target.fsPath, true);
        void vscode.commands.executeCommand('kbengine.gitHistory.focus');
      }
    )
  );
  // IDE-GIT-010: selection range history sidebar view (kbengine.gitRangeHistory) and command body wiring.
  // Runs only when the user starts it from the editor selection context menu or command palette; switching editors does not re-query or mismatch.
  const gitRangeHistoryProvider = new GitRangeHistoryTreeProvider(defaultRangeHistoryDeps());
  // IDE-GIT-011: disposing/closing this view cancels all its in-flight history queries (no leftover child processes).
  context.subscriptions.push({ dispose: () => gitRangeHistoryProvider.dispose() });
  if (typeof vscode.window.createTreeView === 'function') {
    const gitRangeHistoryTree = vscode.window.createTreeView('kbengine.gitRangeHistory', {
      treeDataProvider: gitRangeHistoryProvider,
      showCollapseAll: false,
    });
    context.subscriptions.push(gitRangeHistoryTree);
    // IDE-GIT-011: hiding the view cancels its in-flight queries (no leftover Git child processes; usable again when reopened).
    gitRangeHistoryTree.onDidChangeVisibility?.(event => {
      if (!event.visible) gitRangeHistoryProvider.cancelInFlight();
    });
    gitRangeHistoryTree.title = rangeHistoryViewTitle(gitRangeHistoryProvider.getState());
    context.subscriptions.push(
      gitRangeHistoryProvider.onDidChangeTreeData(() => {
        gitRangeHistoryTree.title = rangeHistoryViewTitle(gitRangeHistoryProvider.getState());
      })
    );
  } else {
    context.subscriptions.push(
      vscode.window.registerTreeDataProvider('kbengine.gitRangeHistory', gitRangeHistoryProvider)
    );
  }
  const showRangeHistoryCommand = vscode.commands.registerCommand(
    GIT_HISTORY_SHOW_RANGE_COMMAND,
    () => runGitHistoryWhenEnabled(
      readGitHistoryEnabled(vscode.workspace.getConfiguration('kbengine')),
      async () => {
        // Selection range history: take the active editor selection (0-based -> 1-based), map it to HEAD line ranges, then query the timeline.
        const editor = vscode.window.activeTextEditor;
        const sel = editor?.selection;
        if (!editor || !sel || sel.isEmpty) {
          // No selection: do not query, show a select-code hint (the context menu entry is already hidden by editorHasSelection).
          gitRangeHistoryProvider.showNoSelection();
          void vscode.commands.executeCommand('kbengine.gitRangeHistory.focus');
          return;
        }
        // Unsaved content does not participate in mapping (found in review): the disk diff and the editor buffer may disagree,
        // making the mapped HEAD line ranges wrong. Refuse as-is and ask the user to save and retry.
        const dirtyReason = rangeHistoryDirtyGuard(editor.document.isDirty);
        if (dirtyReason !== null) {
          gitRangeHistoryProvider.showUnavailable(dirtyReason);
          void vscode.commands.executeCommand('kbengine.gitRangeHistory.focus');
          return;
        }
        const range = editorSelectionToRange(sel.start.line, sel.end.line);
        await gitRangeHistoryProvider.showSelectionHistory(
          editor.document.uri.fsPath,
          range,
          readGitHistoryEnabled(vscode.workspace.getConfiguration('kbengine'))
        );
        void vscode.commands.executeCommand('kbengine.gitRangeHistory.focus');
      }
    )
  );
  const gitHistoryNextPageCommand = vscode.commands.registerCommand(
    'kbengine.git.historyNextPage',
    () => {
      void gitHistoryProvider.loadNextPage();
    }
  );
  // IDE-GIT-006: virtual document content provider (read-only, version content isolated by the repo/commit/path triple key).
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      GIT_HISTORY_VERSION_SCHEME,
      new GitHistoryVersionContentProvider(defaultVersionQueryDeps())
    )
  );
  // Clicking a commit record: open a read-only diff of that version vs its parent in the main editor area (args = hash/file/repo)
  const gitOpenVersionDiffCommand = vscode.commands.registerCommand(
    'kbengine.git.openVersionDiff',
    (commit: string, filePath: string, repoRoot: string, parentFilePath?: string) => runGitHistoryWhenEnabled(
      readGitHistoryEnabled(vscode.workspace.getConfiguration('kbengine')),
      async () => {
        if (typeof commit !== 'string' || typeof filePath !== 'string' || typeof repoRoot !== 'string') {
          void vscode.window.showInformationMessage('打开版本差异:参数不完整(缺少提交/文件/仓库)。');
          return;
        }
        await openVersionDiff(filePath, repoRoot, commit, defaultVersionQueryDeps(), parentFilePath);
      }
    )
  );
  // Commit row context menu: open that version's content read-only (virtual document, does not overwrite workspace files)
  const gitOpenVersionContentCommand = vscode.commands.registerCommand(
    'kbengine.git.openVersionContent',
    (item: GitHistoryItem) => runGitHistoryWhenEnabled(
      readGitHistoryEnabled(vscode.workspace.getConfiguration('kbengine')),
      async () => {
        if (!item || item.kind !== 'commit') {
          void vscode.window.showInformationMessage('打开版本内容:上下文不是提交记录。');
          return;
        }
        await openVersionContent(item.filePath, item.repoRoot, item.entry.hash);
      }
    )
  );
  // IDE-GIT-010: clicking a range history entry -- open a read-only diff of that version vs its parent, and in that version
  // content locate the history line ranges (virtual document read-only, never written; the range comes from the position traced by -L in that version).
  const gitOpenRangeHistoryDiffCommand = vscode.commands.registerCommand(
    'kbengine.git.openRangeHistoryDiff',
    (item: RangeHistoryItem, filePath: string, repoRoot: string, parentFilePath: string) =>
      runGitHistoryWhenEnabled(
        readGitHistoryEnabled(vscode.workspace.getConfiguration('kbengine')),
        async () => {
          if (!item || item.kind !== 'entry') {
            void vscode.window.showInformationMessage('打开版本差异:上下文不是修改记录。');
            return;
          }
          await openVersionDiff(
            filePath,
            repoRoot,
            item.entry.hash,
            defaultVersionQueryDeps(),
            parentFilePath
          );
          const uri = makeVersionUri(repoRoot, item.entry.hash, filePath);
          const doc = await vscode.workspace.openTextDocument(uri);
          await vscode.window.showTextDocument(doc, {
            preview: false,
            selection: new vscode.Range(
              item.entry.rangeStart - 1,
              0,
              item.entry.rangeEnd - 1,
              0
            ),
          });
        }
      )
  );
  context.subscriptions.push(
    showFileHistoryCommand,
    showRangeHistoryCommand,
    gitHistoryNextPageCommand,
    gitOpenVersionDiffCommand,
    gitOpenVersionContentCommand,
    gitOpenRangeHistoryDiffCommand
  );

}


export function activateFinalConfigTreeViews(deps: FinalConfigTreeViewsDeps): void {
  const { context, finalConfigProvider } = deps;

  // Persistent sidebar entry: always visible and returnable, not gated by config
  const finalConfigTreeRegistration = vscode.window.registerTreeDataProvider(
    'kbengine.config',
    new FinalConfigTreeProvider()
  );
  context.subscriptions.push(finalConfigTreeRegistration);

  // Change linkage: recompute open merged documents after defaults / component kbengine.xml are saved, added, or removed
  if (
    vscode.workspace.getConfiguration('kbengine').get<boolean>('autoRefreshFinalConfig', true)
  ) {
    const finalConfigWatcher = vscode.workspace.createFileSystemWatcher('**/kbengine*.xml');
    // Adding/removing/editing kbengine*.xml also affects database connection values (batch 131): invalidate consumer state,
    // re-fetch core resolve (`$/kode/config/resolve`, KODE-CFG-009), then relink
    finalConfigWatcher.onDidChange(() => {
      resetDatabaseInterfaceConfigCache();
      void ensureConfigResolved().then(() => finalConfigProvider.refresh()).catch(() => {});
    });
    finalConfigWatcher.onDidCreate(() => {
      resetDatabaseInterfaceConfigCache();
      void ensureConfigResolved().then(() => finalConfigProvider.refresh()).catch(() => {});
    });
    finalConfigWatcher.onDidDelete(() => {
      resetDatabaseInterfaceConfigCache();
      void ensureConfigResolved().then(() => finalConfigProvider.refresh()).catch(() => {});
    });
    context.subscriptions.push(finalConfigWatcher);
  }

}


export function activateQuickActionTreeViews(deps: QuickActionTreeViewsDeps): QuickActionTreeViewsShared {
  const { context, httpRequestService, quickActionManagerRef, hotReloadVersionRefresh } = deps;

  // Quick action execution (batch 126): the action list is driven by quickActions in .kbengine/debug.json,
  // a separate tree view runs them row by row; Servers and the editor title bar keep the list entry.
  // The first-install one-level .bat/.ps1 scan hint runs once at the end of activation (not awaited, does not block activation).
  // Batch 136: keep the runDefault command so the command palette can rerun the last executed action in one click.
  const quickActionManager = new QuickActionManager(context, {
    getSettingHttpEntries: () => parseHttpRequestEntries(vscode.workspace.getConfiguration('kbengine').get('httpRequests')),
    // AUD-054 (R2-F27): pass through entry/execute/onHttpResponse -- @http:debug/
    // the settings entry's response observer reaches httpRequestService directly and records real HTTP facts
    runHttpEntry: (entry, execute, onHttpResponse) => httpRequestService.runEntry(entry, execute, onHttpResponse)
  });
  quickActionManagerRef.current = quickActionManager;
  const quickActionTreeProvider = new QuickActionTreeProvider({
    getActions: () => quickActionManager.getTreeData()
  });
  context.subscriptions.push(vscode.window.registerTreeDataProvider('kbengine.quickActions', quickActionTreeProvider));
  // HOT-VER: after one manual action run (context menu/command palette), re-sample versions and redraw the badge -- even with monitoring
  // switched off: the version register is independent of the watcher, and the manual path uses the same stance and ledger as the watcher.
  const runQuickActionByNameCommand = vscode.commands.registerCommand(
    'kbengine.quickActions.runByName',
    (name: string) =>
      Promise.resolve(quickActionManager.runByName(name)).finally(() => hotReloadVersionRefresh.refresh?.(true))
  );
  context.subscriptions.push(runQuickActionByNameCommand);
  const showQuickActionsCommand = vscode.commands.registerCommand('kbengine.quickActions.show', () =>
    quickActionManager.show()
  );
  context.subscriptions.push(showQuickActionsCommand);
  const rescanQuickActionScriptsCommand = vscode.commands.registerCommand(
    'kbengine.quickActions.scanScripts',
    async () => {
      await quickActionManager.scanScriptsAndRefresh();
      quickActionTreeProvider.refresh();
    }
  );
  context.subscriptions.push(rescanQuickActionScriptsCommand);
  const runDefaultQuickActionCommand = vscode.commands.registerCommand(
    'kbengine.quickActions.runDefault',
    () => Promise.resolve(quickActionManager.runDefault()).finally(() => hotReloadVersionRefresh.refresh?.(true))
  );
  context.subscriptions.push(runDefaultQuickActionCommand);

  return {
    quickActionManager
  };
}
