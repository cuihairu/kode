/**
 * The KBEngine database management WebView (SRC-012's split-half criteria:
 * the controller half).
 *
 * Duties: the panel lifecycle / createWebviewPanel / message handling / data
 * fetching / backend branching. The MySQL half reuses the read-only drift
 * executor (a READ ONLY session + per-statement whitelist as double
 * insurance); the Redis half reuses the read-only RedisSession (the
 * SCAN/HGETALL read-only command set); the panel branches on its own dbType
 * (mysql/redis/none) and never introduces a clone-specific write path — the
 * whole face writes nothing.
 *
 * Connection lifecycle: open-per-operation (connect per operation -> work ->
 * finally close), no long-lived connection held; switching tabs/dispose only
 * bumps the generation so in-flight results are discarded at the write face
 * (a light KODE-PERF-005 guard).
 */

import * as vscode from 'vscode';
import {
  createMysqlDriftExecutor,
  type DriftQueryExecutor
} from './backend/databaseDrift';
import { buildTablePreviewStatement, previewTableData } from './backend/databaseTablePreview';
import { listPreviewTables } from './databaseTablePreviewCommand';
import {
  openRedisSession,
  type RedisConnectionConfig,
  type RedisSession
} from './backend/redisDrift';
import { enumerateRedisKeys } from './redisKeyspaceCommand';
import { formatRedisHashPreview } from './backend/redisKeySpace';
import { getDerivedDatabaseProfile } from './configDerive';
import { resolveDatabaseInterfaceConfig, type DatabaseInterfaceConfig } from './serverConfigMerge';
import { randomNonce } from './webviewSecurity';
import { resolvePanelLocale, strings } from './webviewStrings';
import {
  renderDatabaseManagementWebview,
  type DatabaseBackendType,
  type DatabaseManagementProfileSummary
} from './databaseManagementWebViewHtml';

/** The derived database profile (the true source is Rust derive_database). */
type DerivedDatabaseProfile = NonNullable<ReturnType<typeof getDerivedDatabaseProfile>>;

/** The dependency-injection face (unit tests inject fakes; without injection the real implementations wire up). */
export interface DatabaseManagementDeps {
  /** The derived profile; null = nothing read (the panel shows "no profile" and disables backend tabs). */
  resolveProfile(): DerivedDatabaseProfile | null;
  /** The plaintext connection config (plainPassword only when encrypt=false); null = unreadable. */
  resolveConfig(): DatabaseInterfaceConfig | null;
  /** The mysql executor factory (default createMysqlDriftExecutor; it dynamically loads mysql2 into the existing wrapper). */
  createMysqlExecutor?(config: DatabaseInterfaceConfig): Promise<DriftQueryExecutor>;
  /** The redis session factory (default openRedisSession). */
  openRedisSession?(config: RedisConnectionConfig): Promise<RedisSession>;
  /** The connect-timeout backstop (default 10_000ms; 0 = no time limit). */
  connectTimeoutMs?: number;
}

/** Derived profile -> the panel summary (the display fields minus available/dbType). */
function toProfileSummary(profile: DerivedDatabaseProfile): DatabaseManagementProfileSummary {
  return {
    host: profile.host,
    port: profile.port,
    username: profile.username,
    databaseName: profile.databaseName,
    characterSet: profile.characterSet,
    encrypt: profile.encrypt,
    passwordAvailable: profile.passwordAvailable
  };
}

/** Derived profile -> the panel's backend type ('none' = no profile/unknown backend). */
function toBackendType(profile: DerivedDatabaseProfile | null): DatabaseBackendType {
  if (!profile) {
    return 'none';
  }
  return profile.dbType === 'mysql' ? 'mysql' : profile.dbType === 'redis' ? 'redis' : 'none';
}

export class DatabaseManagementWebView {
  private panel: vscode.WebviewPanel | null = null;
  /** The generation guard: switching tabs/dispose discards in-flight results at the write face (keeps old results out of the new tab). */
  private generation = 0;
  private readonly deps: DatabaseManagementDeps;

  constructor(
    private context: vscode.ExtensionContext,
    deps: Partial<DatabaseManagementDeps> = {}
  ) {
    this.deps = {
      resolveProfile: deps.resolveProfile ?? (() => getDerivedDatabaseProfile()),
      resolveConfig: deps.resolveConfig ?? (() => resolveDatabaseInterfaceConfig()),
      createMysqlExecutor: deps.createMysqlExecutor ?? createMysqlDriftExecutor,
      openRedisSession: deps.openRedisSession ?? openRedisSession,
      connectTimeoutMs: deps.connectTimeoutMs ?? 10_000
    };
  }

  /** Shows the panel (idempotent: already open -> reveal; not open -> createWebviewPanel + render). */
  show(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    const profile = this.deps.resolveProfile();
    const dbType = toBackendType(profile);
    const title = strings(resolvePanelLocale()).databaseManagement.title;
    this.panel = vscode.window.createWebviewPanel(
      'kbengine.databaseManagement',
      title,
      vscode.ViewColumn.Two,
      {
        enableScripts: true,
        retainContextWhenHidden: true
      }
    );

    this.panel.onDidDispose(() => {
      this.panel = null;
      // The KODE-PERF-005 criteria: closing the panel discards in-flight results
      this.generation += 1;
    });

    this.panel.webview.onDidReceiveMessage(
      message => {
        void this.handleMessage(message);
      },
      undefined,
      this.context.subscriptions
    );

    this.panel.webview.html = this.getWebviewContent(dbType, profile);
  }

  /** Defensive cleanup (the same criteria as the existing panels). */
  dispose(): void {
    if (this.panel) {
      this.panel.dispose();
      this.panel = null;
    }
  }

  /** Gets the webview content (a thin delegation; SRC-012: adds the panel-state argument then calls the HTML half). */
  private getWebviewContent(
    dbType: DatabaseBackendType,
    profile: DerivedDatabaseProfile | null
  ): string {
    return renderDatabaseManagementWebview({
      dbType,
      profile: profile ? toProfileSummary(profile) : null,
      nonce: randomNonce(),
      cspSource: this.panel?.webview.cspSource ?? 'vscode-webview:'
    });
  }

  /** Message dispatch (frontend -> extension). */
  private async handleMessage(message: {
    command?: string;
    table?: unknown;
    key?: unknown;
    tab?: unknown;
  }): Promise<void> {
    switch (message?.command) {
      case 'setTab':
        // The frontend already switched tabs locally; here we only discard stale in-flight backend results (keeps old results out of the new tab)
        this.generation += 1;
        break;
      case 'loadTables':
        await this.handleLoadTables();
        break;
      case 'previewTable':
        await this.handlePreviewTable(String(message.table ?? ''));
        break;
      case 'scanKeys':
        await this.handleScanKeys();
        break;
      case 'previewKey':
        await this.handlePreviewKey(String(message.key ?? ''));
        break;
    }
  }

  /** MySQL connection-essentials parsing (a four-fold gate of profile/backend/password/config; error strings are user-facing). */
  private resolveMysqlConfig(): { config: DatabaseInterfaceConfig } | { error: string } {
    const profile = this.deps.resolveProfile();
    if (!profile) {
      return { error: '未读取到引擎数据库档案' };
    }
    if (toBackendType(profile) !== 'mysql') {
      return { error: '当前数据库后端不是 MySQL' };
    }
    if (!profile.passwordAvailable) {
      return { error: '密码不可读(引擎 RSA 密文或未配置)——无法连接' };
    }
    const config = this.deps.resolveConfig();
    if (!config) {
      return { error: '未读取到连接配置' };
    }
    return { config };
  }

  /** Redis connection-essentials parsing (the same criteria as buildRedisConnectionConfig: dbIndex comes from databaseName). */
  private resolveRedisConfig(): { config: RedisConnectionConfig } | { error: string } {
    const profile = this.deps.resolveProfile();
    if (!profile) {
      return { error: '未读取到引擎数据库档案' };
    }
    if (toBackendType(profile) !== 'redis') {
      return { error: '当前数据库后端不是 Redis' };
    }
    if (!profile.passwordAvailable) {
      return { error: '密码不可读(引擎 RSA 密文或未配置)——无法连接' };
    }
    const config = this.deps.resolveConfig();
    if (!config) {
      return { error: '未读取到连接配置' };
    }
    const index = Number.parseInt(String(profile.databaseName || '0'), 10);
    return {
      config: {
        host: profile.host,
        port: profile.port,
        password: config.plainPassword,
        dbIndex: Number.isFinite(index) ? index : 0
      }
    };
  }

  /** The connect-timeout backstop: reject on timeout; late-landing executors/sessions close via onLate to prevent leaks. */
  private async connectWithTimeout<T>(
    factory: () => Promise<T>,
    onLate: (value: T) => void,
    errorMessage: string
  ): Promise<T> {
    const ms = this.deps.connectTimeoutMs ?? 10_000;
    const promise = factory();
    if (!ms) {
      return promise;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(errorMessage));
      }, ms);
    });
    // Close late-landing (resolved after the timeout) handles to prevent leaks; a late reject has no handle to close
    promise.then(
      value => {
        if (timedOut) {
          onLate(value);
        }
      },
      () => {
        // ignore: a late-landing reject
      }
    );
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /** The MySQL table list. */
  private async handleLoadTables(): Promise<void> {
    const gen = this.generation;
    const resolved = this.resolveMysqlConfig();
    if ('error' in resolved) {
      this.post({ command: 'tablesLoaded', result: { ok: false, error: resolved.error } });
      return;
    }
    let executor: DriftQueryExecutor | null = null;
    try {
      executor = await this.connectWithTimeout(
        () => this.deps.createMysqlExecutor!(resolved.config),
        ex => {
          void ex.close().catch(() => {});
        },
        `连接 MySQL 超时(${resolved.config.host}:${resolved.config.port})`
      );
      const result = await listPreviewTables(sql => executor!.runQuery(sql));
      if (gen !== this.generation) {
        return;
      }
      this.post({
        command: 'tablesLoaded',
        result: result.ok ? { ok: true, tables: result.tables } : { ok: false, error: result.reason }
      });
    } catch (error) {
      if (gen !== this.generation) {
        return;
      }
      this.post({ command: 'tablesLoaded', result: { ok: false, error: this.errorText(error) } });
    } finally {
      if (executor) {
        await executor.close().catch(() => {});
      }
    }
  }

  /** The MySQL table data preview (a whitelisted SELECT * LIMIT, read-only). */
  private async handlePreviewTable(table: string): Promise<void> {
    const gen = this.generation;
    const resolved = this.resolveMysqlConfig();
    if ('error' in resolved) {
      this.post({ command: 'tablePreview', result: { kind: 'error', message: resolved.error } });
      return;
    }
    // Table-name pre-check: an illegal table name (only letters/digits/underscore/dollar) never opens a connection — reject directly
    const statement = buildTablePreviewStatement(table);
    if ('error' in statement) {
      this.post({ command: 'tablePreview', result: { kind: 'error', message: statement.error } });
      return;
    }
    let executor: DriftQueryExecutor | null = null;
    try {
      executor = await this.connectWithTimeout(
        () => this.deps.createMysqlExecutor!(resolved.config),
        ex => {
          void ex.close().catch(() => {});
        },
        `连接 MySQL 超时(${resolved.config.host}:${resolved.config.port})`
      );
      const result = await previewTableData(table, {
        runQuery: sql => executor!.runQuery(sql)
      });
      if (gen !== this.generation) {
        return;
      }
      this.post({ command: 'tablePreview', result });
    } catch (error) {
      if (gen !== this.generation) {
        return;
      }
      this.post({ command: 'tablePreview', result: { kind: 'error', message: this.errorText(error) } });
    } finally {
      if (executor) {
        await executor.close().catch(() => {});
      }
    }
  }

  /** Redis key-space enumeration (a SCAN loop; page-cap truncation marked honestly). */
  private async handleScanKeys(): Promise<void> {
    const gen = this.generation;
    const resolved = this.resolveRedisConfig();
    if ('error' in resolved) {
      this.post({ command: 'keysLoaded', result: { ok: false, error: resolved.error } });
      return;
    }
    let session: RedisSession | null = null;
    try {
      session = await this.connectWithTimeout(
        () => this.deps.openRedisSession!(resolved.config),
        s => {
          s.close();
        },
        `连接 Redis 超时(${resolved.config.host}:${resolved.config.port})`
      );
      const { keys, truncated } = await enumerateRedisKeys(session, 'kbe_*');
      if (gen !== this.generation) {
        return;
      }
      this.post({ command: 'keysLoaded', result: { ok: true, keys, truncated } });
    } catch (error) {
      if (gen !== this.generation) {
        return;
      }
      this.post({ command: 'keysLoaded', result: { ok: false, error: this.errorText(error) } });
    } finally {
      if (session) {
        session.close();
      }
    }
  }

  /** The Redis key hash preview (HGETALL, read-only). */
  private async handlePreviewKey(key: string): Promise<void> {
    const gen = this.generation;
    const resolved = this.resolveRedisConfig();
    if ('error' in resolved) {
      this.post({ command: 'keyPreview', result: { ok: false, error: resolved.error } });
      return;
    }
    let session: RedisSession | null = null;
    try {
      session = await this.connectWithTimeout(
        () => this.deps.openRedisSession!(resolved.config),
        s => {
          s.close();
        },
        `连接 Redis 超时(${resolved.config.host}:${resolved.config.port})`
      );
      const fields = await session.hashGetAll(key);
      if (gen !== this.generation) {
        return;
      }
      this.post({
        command: 'keyPreview',
        result: { ok: true, key, fields, text: formatRedisHashPreview(key, fields) }
      });
    } catch (error) {
      if (gen !== this.generation) {
        return;
      }
      this.post({ command: 'keyPreview', result: { ok: false, error: this.errorText(error) } });
    } finally {
      if (session) {
        session.close();
      }
    }
  }

  /** Pushes to the frontend (sent only while the panel lives). */
  private post(message: unknown): void {
    if (this.panel) {
      void this.panel.webview.postMessage(message);
    }
  }

  private errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
