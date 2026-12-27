// KODE-ARCH-002: extension.ts assembly module -- database domain (schema open/simulate/drift/
// table preview/schema impact/player data clone and connection profiles). Pure move: command bodies/channels/caches line by line
// moved out of activate, with wiring order preserved by the caller.
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { l10nText } from './nlsRuntime';
import { joinConfinedPath, isSafeNameSegment } from './backend/pathConfine';
import { onDidChangeActiveProfile, resolveActiveProfile } from './activeProfile';
import { findEngineRoot } from './backend/engineCompatibility';
import { getRegisteredEntities, getWorkspaceRootForDocument } from './definitionWorkspace';
import {
  getDatabaseSchemaSnapshot,
  locateDatabaseSchemaLine,
  resolveEntityTableName,
  resolveSchemaTablePrefix
} from './databaseSchema';
import { createDatabaseSchemaUri, KBEngineDatabaseSchemaProvider } from './databaseSchemaPresentation';
import {
  checkDatabaseDrift,
  checkDatabaseDriftForSnapshots,
  createMysqlDriftExecutor,
  databaseDriftChannelName,
  publishDriftReport,
  type DriftReport
} from './backend/databaseDrift';
import { classifyDriftEvidence, DriftEvidenceStore } from './backend/databaseDriftEvidence';
import {
  DRIFT_EVIDENCE_STATE_KEY,
  formatDriftEvidenceSaveLine,
  formatDriftEvidenceSkipLine,
  recordDriftEvidenceFromReport,
  runShowDriftEvidenceCommand
} from './databaseDriftEvidenceIntegration';
import { runTablePreviewCommand } from './databaseTablePreviewCommand';
import { createPreviewColumnSourceTableResolver } from './backend/databasePreviewColumnSource';
import { runSchemaImpactCommand } from './databaseSchemaImpactCommand';
import { runDatabaseBaselineCompareCommand } from './databaseBaselineCompareCommand';
import {
  CLONE_PROBE_TIMEOUT_MS_DEFAULT,
  cloneBackendProbe,
  cloneSourceConnectionProbe,
  runConfigureCloneProfileCommand,
  runExportCloneCommand,
  runImportCloneCommand,
  runInspectCloneArchiveCommand,
  runShowCloneAuditCommand,
  runTestCloneConnectionCommand,
  type PlayerCloneCommandDeps
} from './backend/playerDataCloneCommands';
import { CloneProfileStore } from './backend/playerDataCloneProfiles';
import { guardConnectionFactoryWithQueryLifecycle, type QueryGuard } from './databaseQueryLifecycleIntegration';
import {
  createDatabaseSimulationUri,
  getSimulationEntityName,
  isDatabaseSimulationDocument
} from './databaseSimulator';
import { readEngineVersionMarker } from './backend/engineApiMetadata';
import { getEngineVersion } from './engineVersion';
import { detectEngineVersionMarker, engineVersionSuggestion } from './backend/engineVersionDetect';
import {
  resolveDatabaseInterfaceConfig,
  type DatabaseInterfaceConfig
} from './serverConfigMerge';
import { getDerivedDatabaseProfile } from './configDerive';
import { ensureConfigResolved } from './serverConfigResolve';
import { DatabaseConnectionRegistry, DatabaseQueryResultCache } from './backend/databaseConnectionRegistry';
import {
  DATABASE_CONNECTIONS_STATE_KEY,
  ProfileDatabaseConnectionService,
  WORKSPACE_DEFAULT_DATABASE_PROFILE_ID,
  createProfileScopedDriftExecutor,
  getProfileDatabaseConnections,
  installProfileDatabaseConnections,
  resolveProfileDatabaseInterfaceConfig,
  profileConfigResolveOverrides
} from './backend/profileDatabaseConnection';

export interface DatabaseWiringDeps {
  databaseSchemaProvider: KBEngineDatabaseSchemaProvider;
}

/**
 * UX-2026-11-22 rework 2: probes read a separate short timeout tier (kbengine.clone.probeTimeoutMs,
 * default 5s). The export execution timeout is unaffected by this setting (probe and execution have independent tiers).
 */
/**
 * Audit 2026-12-27 (out-of-bounds write/read, P1): the clone-audit file name is built from `plan.entity_name`,
 * which originates in an archive / user input. `vscode.Uri.joinPath(dir, name)` followed `../../`
 * straight out of `.kode/clone-runs` (and an absolute / drive-letter name escaped the audit dir
 * altogether). The name must now be a plain file name (no separators, no `..`, no drive letter) and
 * the joined path is confined to the audit directory. `null` = refuse to touch the disk.
 */
export function resolveAuditFilePath(dirFsPath: string, name: unknown): string | null {
  if (!isSafeNameSegment(name) || (typeof name === 'string' && name.includes('..'))) {
    return null;
  }
  return joinConfinedPath(dirFsPath, String(name));
}

export const cloneProbeTimeoutMs = (): number =>
  vscode.workspace
    .getConfiguration('kbengine.clone')
    .get<number>('probeTimeoutMs', CLONE_PROBE_TIMEOUT_MS_DEFAULT);

export function wireDatabase(context: vscode.ExtensionContext, deps: DatabaseWiringDeps): void {
  const { databaseSchemaProvider } = deps;

  const openDatabaseSchemaCommand = vscode.commands.registerCommand(
    'kbengine.database.open',
    async (entityName?: string, tableName?: string, fieldName?: string, workspaceRoot?: string) => {
      // Opening from the command palette without args infers the entity from the active .def, same stance as simulate; if still no entity
      // report honestly -- previously the command body just returned, so the palette click did nothing and the database schema entry
      // could not be found (the database item in the Entities view is the only reachable path)
      const resolvedEntityName = entityName ?? resolveActiveDefEntityName();
      if (!resolvedEntityName) {
        vscode.window.showInformationMessage('请先打开一个实体 .def 文件');
        return;
      }
      // AUD-055: root identity carried through -- an explicitly passed root from view/CodeLens wins; direct palette open uses the active
      // document's parse root (same-named entities in A/B can each open their own root, no cross-root bleed)
      const resolvedRoot = workspaceRoot
        ?? getWorkspaceRootForDocument(vscode.window.activeTextEditor?.document);

      try {
        const uri = createDatabaseSchemaUri(resolvedEntityName, resolvedRoot);
        const document = await vscode.workspace.openTextDocument(uri);
        // IDE-SCH-010: prefer the "current on-screen generation" render location (display and jump share a source, so during await
        // def/config changes do not tear line numbers); only fall back to the standalone snapshot stance when never published
        const publishedSnapshot = databaseSchemaProvider.getPublishedSnapshot(uri);
        const line = publishedSnapshot !== undefined
          ? databaseSchemaProvider.locateInPublishedContent(
              uri,
              tableName || resolveEntityTableName(resolvedEntityName, publishedSnapshot),
              fieldName
            ) ?? 1
          : (() => {
              const snapshot = getDatabaseSchemaSnapshot(resolvedEntityName, resolvedRoot ?? undefined);
              return snapshot
                ? locateDatabaseSchemaLine(snapshot, tableName || resolveEntityTableName(resolvedEntityName, snapshot), fieldName)
                : 1;
            })();
        const position = new vscode.Position(Math.max(line - 1, 0), 0);
        const selection = new vscode.Range(position, position);
        await vscode.window.showTextDocument(document, { selection });
      } catch (error) {
        vscode.window.showWarningMessage(
          `打开数据库结构失败: ${resolvedEntityName}${tableName ? ` (${tableName}${fieldName ? `.${fieldName}` : ''})` : ''} (${error})`
        );
      }
    }
  );
  context.subscriptions.push(openDatabaseSchemaCommand);

  // An active editor .def path yields the entity name; non-.def returns undefined (batch 122)
  function resolveActiveDefEntityName(): string | undefined {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'kbengine-def') {
      return undefined;
    }
    return path.basename(editor.document.uri.fsPath, '.def');
  }

  // Database simulation (batch 122): open a simulation document for the active .def entity; with no active .def report honestly,
  // never spin silently
  const simulateDatabaseCommand = vscode.commands.registerCommand(
    'kbengine.database.simulate',
    async (entityName?: string) => {
      const resolvedEntityName = entityName ?? resolveActiveDefEntityName();
      if (!resolvedEntityName) {
        vscode.window.showInformationMessage('请先打开一个实体 .def 文件');
        return;
      }
      try {
        const uri = createDatabaseSimulationUri(resolvedEntityName);
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
      } catch (error) {
        vscode.window.showWarningMessage(`打开数据库模拟失败: ${resolvedEntityName} (${error})`);
      }
    }
  );
  context.subscriptions.push(simulateDatabaseCommand);

  // Database simulation export (batch 122): write the full current simulation document via showSaveDialog; cancel returns
  // immediately, and a write failure goes to the error channel instead of being thrown raw
  const exportDatabaseSimulationCommand = vscode.commands.registerCommand(
    'kbengine.database.exportSimulation',
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || !isDatabaseSimulationDocument(editor.document)) {
        vscode.window.showWarningMessage('请先打开数据库模拟文档');
        return;
      }
      const defaultUri = vscode.Uri.file(
        `${getSimulationEntityName(editor.document.uri)}-simulation.md`
      );
      const target = await vscode.window.showSaveDialog({
        defaultUri,
        filters: { Markdown: ['md'] }
      });
      if (!target) {
        return;
      }
      try {
        await vscode.workspace.fs.writeFile(target, Buffer.from(editor.document.getText(), 'utf8'));
      } catch (error) {
        vscode.window.showErrorMessage(`导出数据库模拟失败: ${error}`);
      }
    }
  );
  context.subscriptions.push(exportDatabaseSimulationCommand);

  // Database drift check (batch C): validate the def-derived virtual table structure against the real table structure --
  // the only place a wrong property-to-field mapping surfaces. Connection details come from engine config with no new settings;
  // statement whitelist + read-only session as double insurance; when the connection fails, degrade to "unchecked" without erroring
  //
  // IDE-REV-015: connection config comes from the profile ledger -- the active profile's engine root/asset root
  // each derive dbmgr connection details into DatabaseConnectionRegistry, and commands trust only the ledger;
  // no ledger record = honestly "config unreadable", never falling back to a neighbor profile/workspace settings.
  // Switching the active profile immediately releases the old profile's result cache; query results are cached per profile
  // (the same SQL within TTL does not open another connection).
  const databaseDriftChannel = vscode.window.createOutputChannel(databaseDriftChannelName());
  context.subscriptions.push(databaseDriftChannel);
  const databaseConnectionRegistry = new DatabaseConnectionRegistry({
    now: () => Date.now(),
    load: () => context.workspaceState?.get(DATABASE_CONNECTIONS_STATE_KEY),
    save: data => { void context.workspaceState?.update(DATABASE_CONNECTIONS_STATE_KEY, data); }
  });
  const databaseQueryResultCache = new DatabaseQueryResultCache({ now: () => Date.now() });
  const databaseConnections = new ProfileDatabaseConnectionService({
    registry: databaseConnectionRegistry,
    queryResultCache: databaseQueryResultCache,
    resolveConfig: resolveProfileDatabaseInterfaceConfig
  });
  installProfileDatabaseConnections(databaseConnections);
  context.subscriptions.push({
    dispose: () => {
      // Dispose only our own: services installed by a later activation are not disposed by the old context
      if (getProfileDatabaseConnections() === databaseConnections) {
        installProfileDatabaseConnections(null);
      }
    }
  });
  // Release on switch: clear the old profile's session face the moment the active profile changes (no waiting for the next command)
  context.subscriptions.push(
    onDidChangeActiveProfile(() => {
      const profile = resolveActiveProfile(context.workspaceState);
      // KODE-CFG-009: on profile switch, prefetch core resolve for its root combination (consumer cache)
      void ensureConfigResolved(profileConfigResolveOverrides(profile)).catch(() => {});
      databaseConnections.selectActive(
        profile?.id ?? WORKSPACE_DEFAULT_DATABASE_PROFILE_ID,
        profile
      );
    })
  );
  // KODE-CFG-009: connection values consume the core resolve cache -- the command execution face first, per the current active
  // profile's root combination, waits for core resolve readiness before reading the cache (the old sync-resolve "first read wins" semantics
  // are kept; the IDE-REV-015 two-project two-config test pins first-execution effectiveness, while a fire-and-forget
  // version would wrongly degrade the first execution to "config unreadable" when the first read is not ready)
  const ensureCommandConfigResolved = async (): Promise<void> => {
    const profile = resolveActiveProfile(context.workspaceState);
    await ensureConfigResolved(profileConfigResolveOverrides(profile)).catch(() => {});
  };
  /**
   * Command gets a connection: reselect per current active profile on every run (engine config changes take effect immediately),
   * trusting only the ledger. IDE-AUD-011: attach asset-root scope -- column origins/entity table reverse lookup are limited
   * to the current connection's asset root, never first-hit across the workspace (same-named tables in two projects only see the connected project).
   * Scope root = the active profile's asset root; when the profile has no root of its own (empty string/no profile
   * = workspace default chain, connection config via the resolveDatabaseInterfaceConfig global settings chain)
   * fall back to the first workspace folder -- the asset root of the workspace default project, consistent with the schema snapshot's
   * workspace-folder-key stance (the schema snapshot looks for scripts/ under a given root and can build without an engine
   * probe; the discovery chain needs kbengine.xml to accept a root, too strict for a pure asset fixture).
   */
  const resolveCommandDatabaseConnection = (): {
    profileId: string;
    config: DatabaseInterfaceConfig;
    assetsRoot: string | null;
  } | null => {
    const profile = resolveActiveProfile(context.workspaceState);
    const profileId = profile?.id ?? WORKSPACE_DEFAULT_DATABASE_PROFILE_ID;
    // KODE-CFG-009: connection values consume the core resolve cache, refreshed before reading (inside the async command
    // a fire-and-forget does not block; if the first read is not ready this command degrades honestly and takes effect on the next run)
    void ensureConfigResolved(profileConfigResolveOverrides(profile)).catch(() => {});
    databaseConnections.selectActive(profileId, profile);
    const config = databaseConnections.getActiveConfig(profileId);
    if (!config) {
      return null;
    }
    const profileRoot = profile?.assetsRoot ?? '';
    if (profileRoot) {
      return { profileId, config, assetsRoot: profileRoot };
    }
    const firstRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
    return { profileId, config, assetsRoot: firstRoot || null };
  };
  // IDE-REV-017 query lifecycle wiring: the real database entry of drift check/table preview (connect +
  // each read-only query) all pass through databaseQueryLifecycle -- the deadline uses kbengine.databaseQueryTimeoutMs
  // (0 or negative = unlimited, same stance as attach-debug), and cancellation uses the withProgress notification token;
  // on timeout/cancel return immediately with a reason, and let the connection settle at the low level (capped at min(5s, deadline)) then close/
  // destroy exactly once, closing it even if the connection lands late.
  const DATABASE_QUERY_TIMEOUT_DEFAULT_MS = 10000;
  const readDatabaseQueryTimeoutMs = (): number => {
    const raw = vscode.workspace.getConfiguration('kbengine').get<number>('databaseQueryTimeoutMs');
    if (raw === undefined) {
      return DATABASE_QUERY_TIMEOUT_DEFAULT_MS;
    }
    return raw > 0 ? raw : Number.POSITIVE_INFINITY;
  };
  const runDatabaseQueryCommand = <T>(
    title: string,
    work: (guard: QueryGuard) => Promise<T>
  ): Thenable<T> =>
    vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      (_progress, token) => {
        const timeoutMs = readDatabaseQueryTimeoutMs();
        return work({
          timeoutMs,
          isCancelled: () => token.isCancellationRequested,
          releaseDeadlineMs: timeoutMs < 5000 ? timeoutMs : undefined
        });
      }
    );
  const lifecycleGuardedFactory = (
    guard: QueryGuard,
    profileId: string
  ): ReturnType<typeof createProfileScopedDriftExecutor> =>
    guardConnectionFactoryWithQueryLifecycle(
      createProfileScopedDriftExecutor(profileId, databaseQueryResultCache, createMysqlDriftExecutor),
      guard
    );
  // IDE-REV-020 drift check evidence: a real run (checked=true, the database was actually queried) is stored by engine
  // version into workspaceState, and review goes through the showDriftEvidence command; unchecked runs are not stored
  // (a simulation-only face does not pass as an integration result either); an undetected version is recorded as unknown -- the classification face
  // suspends the conclusion on unknown versions and never claims compatibility. The version stance shares a source with engineCompatibility
  // (readEngineVersionMarker version macro read; engine root = active profile root -> settings root
  // -> workspace tree probe).
  const driftEvidenceStore = new DriftEvidenceStore({
    now: () => Date.now(),
    load: () => context.workspaceState?.get(DRIFT_EVIDENCE_STATE_KEY),
    save: data => { void context.workspaceState?.update(DRIFT_EVIDENCE_STATE_KEY, data); }
  });
  const resolveActiveEngineVersion = (): string | null => {
    const profile = resolveActiveProfile(context.workspaceState);
    const explicitRoot =
      profile?.engineRoot?.trim() ||
      vscode.workspace.getConfiguration('kbengine').get<string>('engineRoot', '').trim() ||
      undefined;
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const root = findEngineRoot(folder.uri.fsPath, explicitRoot);
      if (root) {
        return readEngineVersionMarker(root, probe => fs.readFileSync(probe, 'utf8'));
      }
    }
    return null;
  };
  // KB-VER-004 automatic version detection: on project open, read the version marker from the engine install directory and "suggest"
  // a kbengine.engineVersion value, never changing user settings automatically. Ignoring records the detected version value
  // into workspaceState (can suggest again when the version changes); detection failure is silent and does not block activation.
  const ENGINE_VERSION_SUGGEST_DISMISS_KEY = 'kbengine.engineVersionSuggestionDismissed';
  const maybeSuggestEngineVersion = (): void => {
    void (async () => {
      try {
        const folders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
        if (!folders.length) return;
        const profile = resolveActiveProfile(context.workspaceState);
        const explicitRoot =
          profile?.engineRoot?.trim() ||
          vscode.workspace.getConfiguration('kbengine').get<string>('engineRoot', '').trim() ||
          undefined;
        const detected = detectEngineVersionMarker(folders, explicitRoot, {
          findRoot: findEngineRoot,
          readMarker: root => readEngineVersionMarker(root, probe => fs.readFileSync(probe, 'utf8'))
        });
        const dismissed = context.workspaceState?.get<string>(ENGINE_VERSION_SUGGEST_DISMISS_KEY);
        const decision = engineVersionSuggestion(getEngineVersion(), detected, dismissed);
        if (decision.kind !== 'suggest') return;
        const set = '设置';
        const ignore = '忽略';
        const pick = await vscode.window.showInformationMessage(
          `检测到引擎版本标记 ${decision.version}(${detected!.engineRoot});是否将 kbengine.engineVersion 设为 ${decision.version}?`,
          set,
          ignore
        );
        if (pick === set) {
          await vscode.workspace.getConfiguration('kbengine').update(
            'engineVersion',
            decision.version,
            vscode.ConfigurationTarget.Workspace
          );
        } else if (pick === ignore) {
          await context.workspaceState?.update(ENGINE_VERSION_SUGGEST_DISMISS_KEY, decision.version);
        }
      } catch {
        // If the detect/suggest face is unavailable, stay silent -- never block activation because a suggestion failed
      }
    })();
  };
  maybeSuggestEngineVersion();
  const appendDriftEvidenceForReport = (report: DriftReport): void => {
    const evidence = recordDriftEvidenceFromReport(report, {
      resolveEngineVersion: resolveActiveEngineVersion,
      now: () => Date.now()
    });
    if (evidence) {
      const saved = driftEvidenceStore.save(evidence);
      databaseDriftChannel.appendLine(formatDriftEvidenceSaveLine(saved, classifyDriftEvidence(saved)));
    } else {
      databaseDriftChannel.appendLine(formatDriftEvidenceSkipLine(report.reason ?? '未知原因'));
    }
  };
  const checkDatabaseDriftCommand = vscode.commands.registerCommand(
    'kbengine.database.checkDrift',
    async (entityName?: string) => {
      const resolvedEntityName = entityName ?? resolveActiveDefEntityName();
      if (!resolvedEntityName) {
        vscode.window.showInformationMessage('请先打开一个实体 .def 文件');
        return;
      }
      const snapshot = getDatabaseSchemaSnapshot(resolvedEntityName);
      if (!snapshot) {
        vscode.window.showWarningMessage(`读取实体定义失败: ${resolvedEntityName}(未找到 .def 文件)`);
        return;
      }
      await ensureCommandConfigResolved();
      const connection = resolveCommandDatabaseConnection();
      if (!connection) {
        vscode.window.showInformationMessage(
          '数据库漂移未校验:读不到引擎数据库配置(检查活动 profile 的引擎根/资产根,或 kbengine.binPath / assetsRoot 设置)'
        );
        return;
      }
      const report = await runDatabaseQueryCommand('KBEngine 数据库漂移校验', guard =>
        checkDatabaseDrift(
          snapshot,
          connection.config,
          resolveSchemaTablePrefix(),
          lifecycleGuardedFactory(guard, connection.profileId)
        )
      );
      publishDriftReport(databaseDriftChannel, vscode.window, report);
      appendDriftEvidenceForReport(report);
    }
  );
  context.subscriptions.push(checkDatabaseDriftCommand);

  const checkAllDatabaseDriftCommand = vscode.commands.registerCommand(
    'kbengine.database.checkAllDrift',
    async () => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      const snapshots = folders.flatMap(folder =>
        getRegisteredEntities(folder.uri.fsPath)
          .map(entity => getDatabaseSchemaSnapshot(entity.name, folder.uri.fsPath))
          .filter((snapshot): snapshot is NonNullable<typeof snapshot> => snapshot !== null)
      );
      if (snapshots.length === 0) {
        vscode.window.showInformationMessage('数据库漂移未校验:工作区没有可检查的实体定义');
        return;
      }
      await ensureCommandConfigResolved();
      const connection = resolveCommandDatabaseConnection();
      if (!connection) {
        vscode.window.showInformationMessage(
          '数据库漂移未校验:读不到引擎数据库配置(检查活动 profile 的引擎根/资产根,或 kbengine.binPath / assetsRoot 设置)'
        );
        return;
      }
      const report = await runDatabaseQueryCommand('KBEngine 数据库全量漂移校验', guard =>
        checkDatabaseDriftForSnapshots(
          snapshots,
          connection.config,
          resolveSchemaTablePrefix(),
          lifecycleGuardedFactory(guard, connection.profileId)
        )
      );
      publishDriftReport(databaseDriftChannel, vscode.window, report);
      appendDriftEvidenceForReport(report);
    }
  );
  context.subscriptions.push(checkAllDatabaseDriftCommand);

  // IDE-REV-020 evidence review: stored evidence is rendered by version into the drift channel, and the conclusion goes through
  // classifyDriftEvidence (unknown version suspended/simulation-only unverified/live-run two states); with no evidence, say so honestly
  const showDriftEvidenceCommand = vscode.commands.registerCommand(
    'kbengine.database.showDriftEvidence',
    () =>
      runShowDriftEvidenceCommand({
        loadRecords: () => driftEvidenceStore.byVersion(),
        channel: databaseDriftChannel,
        showInformationMessage: message => vscode.window.showInformationMessage(message)
      })
  );
  context.subscriptions.push(showDriftEvidenceCommand);

  // IDE-REV-016 single-table read-only preview: take the connection from the same profile connection ledger, SHOW TABLES
  // pick a table (fall back to manual input if unavailable) -> whitelisted limited SELECT -> render in a dedicated output channel; cancelling table selection
  // sends no preview query, and a failed connection reports honestly. IDE-REV-017: connect/query pass the lifecycle guard,
  // the progress notification is cancellable, and timeout/cancel returns with a reason and releases the connection.
  const tablePreviewChannel = vscode.window.createOutputChannel(l10nText('KBEngine Database Preview'));
  context.subscriptions.push(tablePreviewChannel);
  const previewTableCommand = vscode.commands.registerCommand(
    'kbengine.database.previewTable',
    async () => {
      // KODE-CFG-009: the runner takes the connection synchronously, first waiting for core resolve readiness (first read wins)
      await ensureCommandConfigResolved();
      return runDatabaseQueryCommand('KBEngine 数据库预览', guard =>
        runTablePreviewCommand({
          resolveConnection: resolveCommandDatabaseConnection,
            createConnection: (profileId, config) => lifecycleGuardedFactory(guard, profileId)(config),
          showQuickPick: (items, options) => vscode.window.showQuickPick(items, options),
          showInputBox: options => vscode.window.showInputBox(options),
          showInformationMessage: message => vscode.window.showInformationMessage(message),
          showErrorMessage: message => vscode.window.showErrorMessage(message),
          channel: tablePreviewChannel,
          // IDE-REV-018: reverse-look up the preview table name in the virtual schema (per registered entity including subtables),
          // the column origin section provides a click-to-locate target at the def/type declaration
          resolveColumnSourceTable: createPreviewColumnSourceTableResolver({
            listEntityRoots: () =>
              (vscode.workspace.workspaceFolders ?? []).flatMap(folder =>
                getRegisteredEntities(folder.uri.fsPath).map(entity => ({
                  rootPath: folder.uri.fsPath,
                  entityName: entity.name
                }))
              ),
            getSnapshot: (entityName, rootPath) => getDatabaseSchemaSnapshot(entityName, rootPath)
          })
        }));
    }
  );
  context.subscriptions.push(previewTableCommand);

  // IDE-REV-019 single-entity structure impact preview: real database structure (read-only SHOW FULL COLUMNS)
  // compared against the def-derived virtual schema, outputting added/removed/type-changed lists -- a pure read-only report,
  // with no DDL/write path at all; entity selection = command arg / active .def / registered entity
  // picker; connect and query both pass the IDE-REV-017 guard.
  const schemaImpactChannel = vscode.window.createOutputChannel(l10nText('KBEngine Schema Impact Preview'));
  context.subscriptions.push(schemaImpactChannel);
  const previewSchemaImpactCommand = vscode.commands.registerCommand(
    'kbengine.database.previewSchemaImpact',
    async (entityName?: string) => {
      // KODE-CFG-009: the runner takes the connection synchronously, first waiting for core resolve readiness (first read wins)
      await ensureCommandConfigResolved();
      return runDatabaseQueryCommand('KBEngine 结构影响预览', guard =>
        runSchemaImpactCommand({
          resolveEntityName: () => entityName ?? resolveActiveDefEntityName(),
          // IDE-AUD-011/012: reverse lookup of all entity tables is limited by the current connection's scope root (scopeRootPath
          // = asset root) -- only declarations inside that root count; no root/no hit yields null honestly, with no cross-
          // workspace first hit; returns all tables in the snapshot (root table + ARRAY/component subtables), and subtable
          // changes enter the report without being masked by an unchanged root table
          resolveEntityTables: (name, scopeRootPath) => {
            if (!scopeRootPath) {
              return null;
            }
            const snapshot = getDatabaseSchemaSnapshot(name, scopeRootPath);
            return snapshot ? snapshot.tables : null;
          },
          resolveConnection: resolveCommandDatabaseConnection,
          createConnection: (profileId, config) => lifecycleGuardedFactory(guard, profileId)(config),
          listEntityNames: () =>
            (vscode.workspace.workspaceFolders ?? []).flatMap(folder =>
              getRegisteredEntities(folder.uri.fsPath).map(entity => entity.name)
            ),
          showQuickPick: (items, options) => vscode.window.showQuickPick(items, options),
          showInformationMessage: message => vscode.window.showInformationMessage(message),
          showWarningMessage: message => vscode.window.showWarningMessage(message),
          showErrorMessage: message => vscode.window.showErrorMessage(message),
          channel: schemaImpactChannel
        }));
    }
  );
  context.subscriptions.push(previewSchemaImpactCommand);

  // IDE-CHANGE-003 offline database baseline compare: baseline assets root
  // (user-picked folder) vs current workspace def, both sides through the
  // existing getDatabaseSchemaSnapshot derivation — zero database connection
  // anywhere (reuse contract of the acceptance: derivation + impact preview).
  const baselineCompareChannel = vscode.window.createOutputChannel(l10nText('KBEngine Database Baseline Compare'));
  context.subscriptions.push(baselineCompareChannel);
  const compareDatabaseBaselineCommand = vscode.commands.registerCommand(
    'kbengine.database.compareBaseline',
    async () => {
      const activeDocument = vscode.window.activeTextEditor?.document;
      return runDatabaseBaselineCompareCommand({
        resolveEntityName: resolveActiveDefEntityName,
        resolveCurrentRoot: () => getWorkspaceRootForDocument(activeDocument),
        resolveEntityTables: (name, rootPath) => getDatabaseSchemaSnapshot(name, rootPath)?.tables ?? null,
        pickBaselineRoot: async () => {
          const picked = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: l10nText('Select baseline assets root')
          });
          return picked?.[0]?.fsPath;
        },
        showInformationMessage: message => vscode.window.showInformationMessage(message),
        showWarningMessage: message => vscode.window.showWarningMessage(message),
        showErrorMessage: message => vscode.window.showErrorMessage(message),
        channel: baselineCompareChannel
      });
    }
  );
  context.subscriptions.push(compareDatabaseBaselineCommand);

  // CLONE-P5 player data clone (export/import/archive browse/audit): the orchestration face lives in
  // playerDataCloneCommands (UI/connection/file all injected; unit tests drive pure orchestration); here we connect the
  // real vscode face. Profile ledger = workspaceState + SecretStorage (passwords are not
  // stored in config); entity table derivation = databaseSchema snapshot, first hit per workspace root;
  // audit written to .kode/clone-runs (first workspace root). The Rust bridge ($/kode/dbClone/*)
  // has no TS fallback, so when the gate is absent the command layer reports "Rust backend required". deps are assembled lazily
  // (ledger/channel created only on the first clone command) -- the minimal test-double context has no
  // workspaceState/secrets, so eager construction during activate would break assembly.
  let playerCloneDeps: PlayerCloneCommandDeps | null = null;
  const getPlayerCloneDeps = (): PlayerCloneCommandDeps => {
    if (playerCloneDeps) {
      return playerCloneDeps;
    }
    const playerCloneChannel = vscode.window.createOutputChannel('KBEngine Player Clone');
    context.subscriptions.push(playerCloneChannel);
    const cloneRunsDir = (): vscode.Uri | null => {
      const folder = vscode.workspace.workspaceFolders?.[0];
      return folder ? vscode.Uri.joinPath(folder.uri, '.kode', 'clone-runs') : null;
    };
    playerCloneDeps = {
    localize: (message, args) => l10nText(message, args),
    profiles: new CloneProfileStore({
      load: () => context.workspaceState.get('kode.playerClone.profiles'),
      save: data => {
        void context.workspaceState.update('kode.playerClone.profiles', data);
      },
      secrets: {
        get: async key => context.secrets.get(key),
        store: async (key, value) => context.secrets.store(key, value),
        delete: async key => context.secrets.delete(key)
      }
    }),
    listEntityNames: () =>
      (vscode.workspace.workspaceFolders ?? []).flatMap(folder =>
        getRegisteredEntities(folder.uri.fsPath).map(entity => entity.name)
      ),
    resolveEntityTables: entityName => {
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const snapshot = getDatabaseSchemaSnapshot(entityName, folder.uri.fsPath);
        if (snapshot && snapshot.tables.length > 0) {
          return snapshot.tables;
        }
      }
      return null;
    },
    showQuickPick: async (items, options) => vscode.window.showQuickPick(items, options),
    showInputBox: async options => vscode.window.showInputBox(options),
    showInformationMessage: async message => vscode.window.showInformationMessage(message),
    showWarningMessage: async (message, ...items) => vscode.window.showWarningMessage(message, ...items),
    showErrorMessage: async message => vscode.window.showErrorMessage(message),
    withProgress: async (options, task) =>
      vscode.window.withProgress(
        { ...options, location: vscode.ProgressLocation.Notification },
        (_progress, token) => Promise.resolve(task(token))
      ),
    pickArchiveSavePath: async (defaultName, defaultDir) => {
      const picked = await vscode.window.showSaveDialog({
        // UX-2026-11-22 rework 1: the save starting point lands in the last export directory instead of searching from the workspace root each time.
        defaultUri: vscode.Uri.file(defaultDir ? path.join(defaultDir, defaultName) : defaultName),
        filters: { 'KBEngine Player Data Clone': ['kdpclone'] }
      });
      return picked?.fsPath;
    },
    pickArchiveOpenPath: async () => {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        openLabel: '选择归档(Select archive)',
        filters: { 'KBEngine Player Data Clone': ['kdpclone'] }
      });
      return picked?.[0]?.fsPath;
    },
    writeAuditFile: async (name, content) => {
      const dir = cloneRunsDir();
      if (!dir) {
        throw new Error('Player Clone 审计需要至少一个工作区文件夹(.kode/clone-runs)。');
      }
      const confined = resolveAuditFilePath(dir.fsPath, name);
      if (confined === null) {
        throw new Error(`审计文件名不合法或路径越界，已拒绝写入: ${String(name)}`);
      }
      await vscode.workspace.fs.createDirectory(dir);
      await vscode.workspace.fs.writeFile(vscode.Uri.file(confined), Buffer.from(content, 'utf8'));
      return confined;
    },
    listAuditFiles: async () => {
      const dir = cloneRunsDir();
      if (!dir) {
        return [];
      }
      try {
        const entries = await vscode.workspace.fs.readDirectory(dir);
        return entries
          .filter(([name, type]) => type === vscode.FileType.File && name.endsWith('.json'))
          .map(([name]) => name)
          .sort()
          .reverse();
      } catch {
        return [];
      }
    },
    readAuditFile: async name => {
      const dir = cloneRunsDir();
      if (!dir) {
        return null;
      }
      // Audit 2026-12-27: read face of the same traversal — the name must stay
      // inside the audit directory (and not be a path at all).
      const confined = resolveAuditFilePath(dir.fsPath, name);
      if (confined === null) {
        return null;
      }
      try {
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(confined));
        return Buffer.from(bytes).toString('utf8');
      } catch {
        return null;
      }
    },
    // Archive encryption key root (clone-keys under globalStorage: machine scope, never in workspace/VCS,
    // so moving the archive to another machine does not carry the key -> the read side reports the missing key honestly). The directory is created on demand by Rust;
    // key material stays in Rust throughout (FileKeyStore 0600); TS passes only the directory path.
    getKeyRoot: () => vscode.Uri.joinPath(context.globalStorageUri, 'clone-keys').fsPath,
    // Encryption default reads settings (PDC-0609): window scope, plain = cross-machine transfer scenario; the export confirm page
    // can toggle it each time; this only supplies the initial state. The read face is unaffected (encryption-flag detection decides).
    getArchiveEncryptionDefault: () =>
      vscode.workspace.getConfiguration('kbengine.clone').get<string>('archiveEncryption') ===
      'plain'
        ? 'plain'
        : 'encrypted',
    // UX-2026-11-23 user order: export dialog "read from config" -- kbengine.clone.defaultEntity /
    // the effective defaultDbId value (same settings layer as archiveEncryption); empty string = not configured,
    // and the caller does not invent a config item (no guessing). After trim, an empty value honestly becomes undefined.
    getCloneExportConfigDefaults: () => {
      const cloneCfg = vscode.workspace.getConfiguration('kbengine.clone');
      return {
        defaultEntity: cloneCfg.get<string>('defaultEntity')?.trim() || undefined,
        defaultDbId: cloneCfg.get<string>('defaultDbId')?.trim() || undefined
      };
    },
    // UX-REVIEW-004b export precheck: light backend gate probe + real connect test on the source connection (SELECT
    // VERSION() then close) -- both report the reason and recovery entry honestly before entity/DBID collection.
    probeCloneBackend: cloneBackendProbe(),
    // UX-2026-11-22 rework 2: probes use a separate short timeout tier (kbengine.clone.probeTimeoutMs,
    // default 5s; the probe tier reads config at fire time); the export execution timeout is unaffected by this setting.
    probeSourceConnection: cloneSourceConnectionProbe(undefined, cloneProbeTimeoutMs),
    // UX-2026-11-22 rework 1: remember the last successful export selection (workspaceState; a lightweight single key like
    // the profiles mechanism; a bad shape honestly means no history).
    getLastExportSelection: () => {
      const stored = context.workspaceState.get<unknown>('kode.playerClone.lastExport');
      if (!stored || typeof stored !== 'object') {
        return null;
      }
      const shape = stored as Record<string, unknown>;
      if (
        typeof shape.entityName !== 'string' ||
        typeof shape.dbid !== 'string' ||
        typeof shape.savePath !== 'string' ||
        typeof shape.encrypt !== 'boolean'
      ) {
        return null;
      }
      return {
        entityName: shape.entityName,
        dbid: shape.dbid,
        savePath: shape.savePath,
        encrypt: shape.encrypt
      };
    },
    rememberExportSelection: selection => {
      void context.workspaceState.update('kode.playerClone.lastExport', selection);
    },
    // UX-2026-11-23 user order: the export source connection can "read from final config" -- same
    // derivation chain as read-only queries (resolveDatabaseInterfaceConfig -> getDerivedDatabaseProfile fallback),
    // the value is shown inside the quickpick item; defaults-only (kbengine.xml absent) is labeled honestly.
    resolveFinalConfigSourceConnection: async () => {
      // Cold-cache self-warm (2026-11-27 user report "the export dropdown only has the config-source connection item"):
      // the resolveDatabaseInterfaceConfig below only reads the resolve cache -- if ensureConfigResolved never ran in this session
      // (final config view/telnet etc. never opened) it is always null, so the final
      // config item never appears. Resolve once in place first (idempotent, cached; on failure fall back honestly to the derived
      // profile arm), then read the final face.
      await ensureConfigResolved().catch(() => null);
      const final = resolveDatabaseInterfaceConfig();
      if (final) {
        // The defaults-only decision uses the same stance as read-only queries: the final face is itself the final config face, so
        // kbengine.xml absence is not judged here (the display face is labeled by playerDataCloneCommands defaultsOnly
        // to mark the derived-profile fallback scenario).
        return {
          config: {
            host: final.host,
            port: final.port,
            user: final.username,
            password: final.plainPassword,
            database: final.databaseName
          },
          defaultsOnly: false
        };
      }
      const profile = getDerivedDatabaseProfile();
      if (!profile) {
        return null;
      }
      return {
        config: {
          host: profile.host,
          port: profile.port,
          user: profile.username,
          // The derived profile face has no password (plaintext passwords are read only in place in serverConfigMerge);
          // a connection without a password fails honestly at openCloneSession and is not fabricated.
          password: undefined,
          database: profile.databaseName
        },
        defaultsOnly: true
      };
    },
    channel: playerCloneChannel,
    now: () => Date.now()
    };
    return playerCloneDeps;
  };
  const cloneCommandEntries: Array<[string, (uri?: vscode.Uri) => Promise<void>]> = [
    ['kbengine.clone.configureSource', () => runConfigureCloneProfileCommand(getPlayerCloneDeps(), 'source')],
    ['kbengine.clone.configureTarget', () => runConfigureCloneProfileCommand(getPlayerCloneDeps(), 'target')],
    ['kbengine.clone.testSource', () => runTestCloneConnectionCommand(getPlayerCloneDeps(), 'source')],
    ['kbengine.clone.testTarget', () => runTestCloneConnectionCommand(getPlayerCloneDeps(), 'target')],
    [
      'kbengine.clone.inspectArchive',
      uri => runInspectCloneArchiveCommand(getPlayerCloneDeps(), uri?.fsPath)
    ],
    ['kbengine.clone.export', () => runExportCloneCommand(getPlayerCloneDeps())],
    ['kbengine.clone.import', uri => runImportCloneCommand(getPlayerCloneDeps(), uri?.fsPath)],
    ['kbengine.clone.showAudit', () => runShowCloneAuditCommand(getPlayerCloneDeps())]
  ];
  for (const [id, run] of cloneCommandEntries) {
    context.subscriptions.push(vscode.commands.registerCommand(id, run));
  }
}
