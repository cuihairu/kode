/**
 * The CLONE-P5 skeleton (user order 2026-11-06): a dedicated **read-only** "player data" panel.
 *
 * Hard constraints (user order, not suggestions):
 * - No generic MySQL client; the UI has **zero editable fields** — connection essentials come only
 *   from the engine's **final merged config** (resolve dbInterface: defaults + component kbengine.xml
 *   same-key override truth, same source as a real engine run; user order 2026-11-09); no hand-typed
 *   or overridden values are accepted;
 * - Query only: connection test (SELECT 1) and per-dbid player query (read-only SELECT);
 *   every query runs through the databaseDrift read-only executor (statement whitelist +
 *   READ ONLY session, double insurance);
 * - Passwords never echo: the panel shows only masks/ciphertext markers; plaintext exists only during
 *   the connection window, read in place by serverConfigMerge (same source as engine config; RSA
 *   ciphertext is not interpreted).
 *
 * Write operations (import/writeback) are not this face — they go only through the dedicated Import
 * boundary of the plan document §2 (kode-db-clone apply), kept read-only like the existing database panel.
 */
import * as vscode from 'vscode';

import { l10nText } from './nlsRuntime';
import { ensureConfigDerivedScanRoot, getDerivedDatabaseProfile } from './configDerive';
import { createMysqlDriftExecutor, type DriftQueryExecutor } from './backend/databaseDrift';
import {
  PLAYER_TASK_OUTCOME_LABELS,
  PlayerTaskStatusStore,
  formatPlayerTaskTime,
  type PlayerTaskKind,
  type PlayerTaskOutcome
} from './backend/playerTaskStatus';
import {
  buildConfigTreePair,
  resolveDatabaseInterfaceConfig,
  type DatabaseInterfaceConfig
} from './serverConfigMerge';
import { maskConnectionSecrets } from './backend/reproductionSummary';

/** The read-only query result output channel (a display face, not editable; value = the l10n English source string) */
export const PLAYER_DATA_CHANNEL_NAME = 'KBEngine Player Data (read-only)';

/**
 * UX-REVIEW-008a the latest status ledger (one entry each for query/connection check; reviewable:
 * result summary + result time + result entry all live in the tree, so a flashing info message is no
 * longer the only presentation).
 */
export const playerTaskStatusStore = new PlayerTaskStatusStore();

/** The result output channel (VS Code reuses the same instance by name; details land in the channel = a reviewable result entry) */
function playerDataChannel(): vscode.OutputChannel {
  return vscode.window.createOutputChannel(l10nText(PLAYER_DATA_CHANNEL_NAME));
}

/** UX-REVIEW-008a result entry: opens the result details channel (shared by tree node command and command palette) */
export function showPlayerDataResult(): void {
  playerDataChannel().show(true);
}

/** The structured run result: the message goes to the info prompt, the result state to the status ledger (008a's six states);
 *  reason = a language-independent failure reason code; the action face offers buttons per reason (010d: comparison never depends
 *  on fixed language text), never matching against translated text. */
export interface PlayerTaskRunResult {
  message: string;
  outcome: Extract<PlayerTaskOutcome, 'empty' | 'success' | 'failed'>;
  reason?: 'missing-config' | 'password-unreadable';
}

/**
 * UX-REVIEW-008b action labels matching the real reason: failure gets "Retry" (re-entrant),
 * every failure/refusal gets "View details" (raw diagnostics land in the channel); missing config additionally
 * gets "Locate config" (the discovery report). Actions point only at real executable commands, no invented buttons.
 * UX-REVIEW-010d: labels resolve their words at call time (same convention as the English 'Run' — the selected
 * value and the compared value take the same translation, comparison never depends on fixed language text).
 */
export const playerTaskRetryLabel = (): string => l10nText('Retry');
export const playerTaskShowDetailLabel = (): string => l10nText('View details');

/** The raw error for diagnostics but never exposing the password: assignment forms/URL userinfo are always masked (008b) */
export function maskPlayerTaskErrorText(text: string): string {
  return maskConnectionSecrets(text);
}

interface PlayerDataNodeItem {
  label: string;
  description?: string;
  tooltip?: string | vscode.MarkdownString;
  collapsibleState?: vscode.TreeItemCollapsibleState;
  children?: PlayerDataNodeItem[];
  /** The existing command id executed on click (the 004a task entry; default = a plain informational entry) */
  commandId?: string;
  contextValue?: string;
}

/**
 * UX-REVIEW-004a player data task entries (a pure function, unit-test friendly): three real executable
 * paths — read-only query / export players / import to a local or test database; the description text
 * states "data comes from the persisted database and does not represent online state". Every entry points
 * at an existing real command; no non-executable buttons are added.
 */
export function buildPlayerDataTaskEntries(): PlayerDataNodeItem[] {
  return [
    {
      label: l10nText('Read-only query (DBID)'),
      description: l10nText('Reads persisted account rows (not the live state)'),
      tooltip: l10nText(
        'Read-only SELECT tbl_Account; connection facts come from the engine config derivation, unrelated to clone Source/Target profiles.'
      ),
      commandId: 'kbengine.playerData.queryByDbid',
      contextValue: 'playerDataTaskQuery'
    },
    {
      label: l10nText('Export players (Export)'),
      description: l10nText('Read-only export of persisted data to .kdpclone; not the live state'),
      tooltip: l10nText(
        'The read-only session runs the export plan; the archive is a persisted copy of the database (Persisted copy), not the live state (Live state).'
      ),
      commandId: 'kbengine.clone.export',
      contextValue: 'playerDataTaskExport'
    },
    {
      label: l10nText('Import to local or test database (Import)'),
      description: l10nText('local/test only; writes a persisted copy, not the live state'),
      tooltip: l10nText(
        'Two-pass plan preview and a local environment double-check before writing; cancel rolls back; re-import is fail-closed.'
      ),
      commandId: 'kbengine.clone.import',
      contextValue: 'playerDataTaskImport'
    }
  ];
}

// UX-REVIEW-004d: the read-only query missing-config gate (a pure function). The degraded text states that connection essentials come only
// from engine config derivation (dbmgr/databaseInterfaces/default); the clone Source/Target ledger is never
// treated as the read-only query's config source; recovery actions point at the real discovery report and connection check commands.
// UX-REVIEW-010d: text/labels resolve at call time; action decisions use the language-independent reason code
// (PlayerTaskRunResult.reason), never matching translated text.
export const readOnlyQueryMissingConfigMessage = (): string =>
  l10nText(
    'Read-only query needs the engine database config (derived from dbmgr/databaseInterfaces/default; unrelated to clone Source/Target profiles) — not found.'
  );
export const readOnlyQueryOpenReportLabel = (): string =>
  l10nText('Open discovery and location report');
export const readOnlyQueryCheckConnectionLabel = (): string =>
  l10nText('Re-derive and check connection');

export function readOnlyQueryConfigGate(
  profile?: ReturnType<typeof getDerivedDatabaseProfile>
): string | null {
  // 2026-11-27 user order: the final config is the primary truth source — when the derived profile is absent but the merged config
  // has dbInterface, it is admitted all the same (the caller first awaits ensureConfigResolved to warm the cache).
  // The profile parameter is kept for compatibility with existing tests/call sites; an absent profile never vetoes the final config.
  if (profile || resolveDatabaseInterfaceConfig()) {
    return null;
  }
  return readOnlyQueryMissingConfigMessage();
}

/**
 * The connection profile panel view (user order 2026-11-09): connection essentials always follow the
 * **final merged config** (resolve dbInterface, defaults+custom same-key override truth) — this is what
 * a real engine run reads; the Rust derived profile (the configDerive cache) only supplements dbType and
 * serves as an honest fallback when core is unavailable. The defaults and custom cache faces invalidate at
 * different times; with a single primary truth source, the mixed-source combination "host from the derived
 * cache, password from the resolve cache" can no longer appear.
 *
 * defaultsOnly = no component kbengine.xml discovered (the discovery chain's customTree is empty): then
 * the final config is the engine defaults and the connection likely fails — labeled honestly, never posing
 * as actual connection values.
 */
export interface PlayerDatabaseView {
  available: boolean;
  dbType: string;
  host: string;
  port: number;
  username: string;
  databaseName: string;
  encrypt: boolean;
  characterSet: string;
  /** The plaintext password (extracted by the resolve face only when encrypt=false; RSA ciphertext is not interpreted) */
  plainPassword?: string;
  /** true = no component kbengine.xml discovered, current values are engine defaults (not final deployment truth) */
  defaultsOnly: boolean;
}

/** The panel view assembly (reads both caches synchronously; async entry points must first ensureConfigDerivedScanRoot) */
export function buildPlayerDatabaseView(): PlayerDatabaseView | null {
  const final = resolveDatabaseInterfaceConfig();
  if (final) {
    const defaultsOnly = buildConfigTreePair().customTree === null;
    const profile = getDerivedDatabaseProfile();
    return {
      available: true,
      dbType: profile?.dbType || 'mysql',
      host: final.host,
      port: final.port,
      username: final.username,
      databaseName: final.databaseName,
      encrypt: final.encrypt,
      characterSet: final.characterSet,
      plainPassword: final.plainPassword,
      defaultsOnly
    };
  }
  // resolve has no dbInterface (core unavailable/RPC failure): the derived profile falls back honestly
  // (the password is not on the derived face; plaintextUnavailable is handled as no-password by the caller).
  const profile = getDerivedDatabaseProfile();
  if (!profile) {
    return null;
  }
  return {
    available: true,
    dbType: profile.dbType,
    host: profile.host,
    port: profile.port,
    username: profile.username,
    databaseName: profile.databaseName,
    encrypt: profile.encrypt,
    characterSet: profile.characterSet,
    defaultsOnly: true
  };
}

/** The defaults-only warning text (shared by panel description/tooltip and command results; user order: engine defaults
 * must never pose as the final config; UX-REVIEW-010d call-time wording) */
export const playerDatabaseDefaultsOnlyWarning = (): string =>
  l10nText(
    'Component kbengine.xml was not found; the values above are engine defaults (kbengine_defaults.xml), not the final merged config. If your deployment uses a custom database address, place kbengine.xml under assetsRoot res/server/ (or check the kbengine.assetsRoot setting) and retry.'
  );

/**
 * Connection profile nodes (a pure function, unit-test friendly): the password only ever appears as a
 * mask marker, never as a value.
 */
export function buildPlayerDataTreeNodes(
  view: PlayerDatabaseView | null
): PlayerDataNodeItem[] {
  if (!view || !view.available) {
    return [
      {
        label: l10nText('Database config section not found'),
        description: 'dbmgr/databaseInterfaces/default',
        tooltip: l10nText(
          'No dbmgr/databaseInterfaces/default section found in the engine kbengine.xml / kbengine_defaults.xml. Check that assetsRoot/binPath points at engine assets.'
        ),
        collapsibleState: vscode.TreeItemCollapsibleState.None
      }
    ];
  }
  // KODE-REDIS-UI-001: the connection face supports mysql/redis dual backends; redis's connection essentials
  // share the mysql source (the engine dbInterface); only keyspace/preview go through the redis face.
  const kind = view.dbType === 'mysql' ? 'mysql' : view.dbType === 'redis' ? 'redis' : `${view.dbType}${l10nText(' (unknown)')}`;
  const password = view.encrypt
    ? l10nText('●●●●●● (RSA ciphertext, not decrypted)')
    : view.plainPassword
      ? l10nText('●●●●●● (plaintext, connection only)')
      : l10nText('(not configured)');
  const sourceNote = view.defaultsOnly
    ? l10nText('Source: engine defaults (component kbengine.xml not found) — {warning}', { warning: playerDatabaseDefaultsOnlyWarning() })
    : l10nText('Source: final merged config (engine defaults + component kbengine.xml same-key override, read-only)');
  return [
    {
      label: `${kind} default`,
      description: view.defaultsOnly
        ? `${view.host}:${view.port}/${view.databaseName}${l10nText(' (engine default)')}`
        : `${view.host}:${view.port}/${view.databaseName}`,
      tooltip: new vscode.MarkdownString(
        [
          '```',
          `type         ${view.dbType}`,
          `host         ${view.host}`,
          `port         ${view.port}`,
          `username     ${view.username}`,
          `password     ${password}`,
          `database     ${view.databaseName}`,
          `charset      ${view.characterSet}`,
          '```',
          sourceNote
        ].join('\n')
      ),
      collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
      children: [
        { label: l10nText('Type'), description: view.dbType },
        { label: l10nText('Host'), description: view.host },
        { label: l10nText('Port'), description: String(view.port) },
        { label: l10nText('Account'), description: view.username },
        { label: l10nText('Password'), description: password },
        { label: l10nText('Database'), description: view.databaseName },
        { label: l10nText('Charset'), description: view.characterSet }
      ]
    }
  ];
}

interface PlayerDataNode extends vscode.TreeItem {
  children?: PlayerDataNodeItem[];
}

function toItem(item: PlayerDataNodeItem): PlayerDataNode {
  const node = new vscode.TreeItem(
    item.label,
    item.collapsibleState ?? vscode.TreeItemCollapsibleState.None
  );
  node.description = item.description;
  node.tooltip = item.tooltip;
  if (item.contextValue) {
    node.contextValue = item.contextValue;
  }
  if (item.commandId) {
    node.command = { command: item.commandId, title: item.label, arguments: [] };
  }
  return { ...node, children: item.children };
}

export class PlayerDataTreeProvider implements vscode.TreeDataProvider<PlayerDataNode> {
  private readonly emitter = new vscode.EventEmitter<PlayerDataNode | undefined | null>();
  readonly onDidChangeTreeData = this.event;

  get event(): vscode.Event<PlayerDataNode | undefined | null> {
    return this.emitter.event;
  }

  refresh(): void {
    this.emitter.fire(null);
  }

  getTreeItem(element: PlayerDataNode): vscode.TreeItem {
    return element;
  }

  getChildren(element?: PlayerDataNode): PlayerDataNode[] {
    if (element?.children) {
      return element.children.map(toItem);
    }
    // The first fetch conveniently triggers derivation (idempotent); when not ready this frame honestly shows "not found", the next refresh fills it.
    void ensureConfigDerivedScanRoot().catch(() => {
      /* Derivation failed: the panel degrades honestly to not-found */
    });
    // Top level = task entries (004a) + connection profile + the latest status (008a reviewable);
    // task entries point at existing real commands.
    return [
      ...buildPlayerDataTaskEntries().map(toItem),
      ...buildPlayerDataTreeNodes(buildPlayerDatabaseView()).map(toItem),
      ...buildPlayerTaskStatusNodes().map(toItem)
    ];
  }
}

/** Final config view -> read-only connection (the password aggregates only here, never lands in any log/display) */
function buildConnectionConfig(): {
  config: DatabaseInterfaceConfig;
  plaintextUnavailable: boolean;
  defaultsOnly: boolean;
} | null {
  const view = buildPlayerDatabaseView();
  if (!view) {
    return null;
  }
  return {
    config: {
      host: view.host,
      port: view.port,
      username: view.username,
      databaseName: view.databaseName,
      encrypt: view.encrypt,
      characterSet: view.characterSet,
      plainPassword: view.plainPassword
    },
    plaintextUnavailable: !view.plainPassword,
    defaultsOnly: view.defaultsOnly
  };
}

/**
 * Connection test (read-only SELECT 1): success reports the elapsed time, failure degrades honestly
 * (no password echo). The structured result feeds the 008a status ledger; the result line lands in the
 * output channel synchronously (reviewable).
 */
export async function runPlayerConnectionTest(): Promise<PlayerTaskRunResult> {
  const built = buildConnectionConfig();
  if (!built) {
    const message = l10nText(
      'Database config section not found (dbmgr/databaseInterfaces/default) — not tested'
    );
    return { message, outcome: 'failed', reason: 'missing-config' };
  }
  if (built.config.encrypt && !built.config.plainPassword) {
    const message = l10nText(
      'Password is engine RSA ciphertext, not decrypted — not tested (set encrypt=false explicitly in the engine config to enable testing)'
    );
    return { message, outcome: 'failed', reason: 'password-unreadable' };
  }
  const startedAt = Date.now();
  let executor: DriftQueryExecutor | null = null;
  try {
    executor = await createMysqlDriftExecutor(built.config);
    await executor.runQuery('SELECT 1 AS ok');
    const note = built.defaultsOnly ? l10nText('(note: {warning})', { warning: playerDatabaseDefaultsOnlyWarning() }) : '';
    const message = l10nText(
      'Connection OK ({host}:{port}/{database}, {elapsed}ms, read-only session){note}',
      {
        host: built.config.host,
        port: built.config.port,
        database: built.config.databaseName,
        elapsed: Date.now() - startedAt,
        note
      }
    );
    playerDataChannel().appendLine(l10nText('[Connection check {time}] {message}', { time: formatPlayerTaskTime(Date.now()), message }));
    return { message, outcome: 'success' };
  } catch (error) {
    const note = built.defaultsOnly ? l10nText('(note: {warning})', { warning: playerDatabaseDefaultsOnlyWarning() }) : '';
    const message = l10nText(
      'Connection failed: {error} (read-only fallback; other features unaffected){note}',
      { error: maskPlayerTaskErrorText(error instanceof Error ? error.message : String(error)), note }
    );
    playerDataChannel().appendLine(l10nText('[Connection check {time}] {message}', { time: formatPlayerTaskTime(Date.now()), message }));
    return { message, outcome: 'failed' };
  } finally {
    await executor?.close().catch(() => {
      /* A close failure never masks the main result */
    });
  }
}

/** Connection test (string presentation; status accounting and channel landing live in runPlayerConnectionTest) */
export async function testPlayerDatabaseConnection(): Promise<string> {
  return (await runPlayerConnectionTest()).message;
}

/** dbid input validation: decimal positive integers only (inlined for safety; non-parameter faces go through the whitelist executor) */
export function buildPlayerQuerySql(dbid: string, tablePrefix: string): string | null {
  if (!/^\d+$/.test(dbid.trim())) {
    return null;
  }
  const prefix = tablePrefix.trim() || 'tbl_';
  return 'SELECT * FROM `' + prefix.replace(/`/g, '') + 'Account` WHERE `id` = ' + dbid.trim();
}

/**
 * Player query by dbid (read-only): the result lands in the output channel as a whole-table JSON
 * display, zero edits. The structured result distinguishes empty/success/failure for 008a ledger accounting.
 */
export async function runPlayerQueryByDbid(dbid: string): Promise<PlayerTaskRunResult> {
  const sql = buildPlayerQuerySql(
    dbid,
    vscode.workspace.getConfiguration('kbengine').get<string>('db.tablePrefix', '')
  );
  if (!sql) {
    return { message: l10nText('dbid accepts decimal positive integers only'), outcome: 'failed' };
  }
  const built = buildConnectionConfig();
  if (!built) {
    return {
      message: l10nText('Database config section not found — not queried'),
      outcome: 'failed',
      reason: 'missing-config'
    };
  }
  if (!built.config.plainPassword) {
    return {
      message: l10nText('Password unreadable (engine RSA ciphertext or not configured) — not queried'),
      outcome: 'failed',
      reason: 'password-unreadable'
    };
  }
  let executor: DriftQueryExecutor | null = null;
  try {
    executor = await createMysqlDriftExecutor(built.config);
    const result = await executor.runQuery(sql);
    const channel = playerDataChannel();
    channel.appendLine(`[dbid ${dbid.trim()}] ${sql}`);
    if (built.defaultsOnly) {
      channel.appendLine(l10nText('(note: {warning})', { warning: playerDatabaseDefaultsOnlyWarning() }));
    }
    if (result.rows.length === 0) {
      channel.appendLine(l10nText('(0 rows — this dbid does not exist or the account table is empty)'));
    }
    for (const row of result.rows) {
      channel.appendLine(JSON.stringify(row));
    }
    channel.show();
    const note = built.defaultsOnly ? l10nText('(note: {warning})', { warning: playerDatabaseDefaultsOnlyWarning() }) : '';
    const message = l10nText('Query finished: {count} rows (results in the output channel, read-only){note}', { count: result.rows.length, note });
    return { message, outcome: result.rows.length === 0 ? 'empty' : 'success' };
  } catch (error) {
    const note = built.defaultsOnly ? l10nText('(note: {warning})', { warning: playerDatabaseDefaultsOnlyWarning() }) : '';
    const message = l10nText('Query failed: {error}{note}', {
      error: maskPlayerTaskErrorText(error instanceof Error ? error.message : String(error)),
      note
    });
    return { message, outcome: 'failed' };
  } finally {
    await executor?.close().catch(() => {
      /* A close failure never masks the main result */
    });
  }
}

/** Player query by dbid (string presentation; status accounting lives in runPlayerQueryByDbid) */
export async function queryPlayerByDbid(dbid: string): Promise<string> {
  return (await runPlayerQueryByDbid(dbid)).message;
}

/**
 * UX-REVIEW-008a latest-status nodes (pure assembly, unit-test friendly): one entry each for query/
 * connection check, six-state rendering — not-run (no time, no entry, no non-executable buttons invented)/
 * in-progress/terminal (with result time and result entry). summary goes in the tooltip, not the tree
 * row (tree rows stay one readable line).
 */
export function buildPlayerTaskStatusNodes(): PlayerDataNodeItem[] {
  const tasks: Array<{ task: PlayerTaskKind; label: string }> = [
    { task: 'query', label: l10nText('Player query') },
    { task: 'connection', label: l10nText('Connection check') }
  ];
  return tasks.map(({ task, label }) => {
    const status = playerTaskStatusStore.get(task);
    const kindLabel = l10nText(PLAYER_TASK_OUTCOME_LABELS[status?.outcome ?? 'not-run']);
    const hasDetail = Boolean(status?.detailCommandId);
    return {
      label: `${label}:${kindLabel}`,
      description: status?.finishedAt ? formatPlayerTaskTime(status.finishedAt) : undefined,
      tooltip: status
        ? `${status.summary}${status.finishedAt ? l10nText(' (finished at {time})', { time: formatPlayerTaskTime(status.finishedAt) }) : ''}`
        : l10nText('Not run in this session yet; the result entry appears after a run.'),
      commandId: hasDetail ? status?.detailCommandId : undefined,
      contextValue: hasDetail ? `playerTaskStatus${task}` : undefined
    };
  });
}
