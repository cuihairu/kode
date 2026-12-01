/**
 * Redis keyspace read-only preview command (KODE-REDIS-UI-001 (2)(4)): enumerate `kbe_*` keys ->
 * pick one key -> HGETALL hash preview -> shown in the output channel, zero editing.
 *
 * Criteria: this face is used only when the derived profile has dbType='redis'; connection elements
 * share their source with the engine dbInterface (the password is only read in place through
 * resolveDatabaseInterfaceConfig and never echoed). No redis / connection failure / empty keyspace ->
 * honest degraded message (graceful empty state, no crash).
 *
 * Test face: openSession and showQuickPick are injected; unit tests send no real network packets.
 */

import * as vscode from 'vscode';

import { getDerivedDatabaseProfile } from './configDerive';
import { resolveDatabaseInterfaceConfig } from './serverConfigMerge';
import { openRedisSession, type RedisConnectionConfig, type RedisSession } from './backend/redisDrift';
import { buildRedisKeyTree, formatRedisHashPreview } from './backend/redisKeySpace';

/** Read-only output channel name (same style as the mysql preview; the display face is not editable). */
export const REDIS_KEYSPACE_CHANNEL_NAME = 'KBEngine Redis 键空间(只读)';

/** SCAN page cap; cap on the number of enumerated pages (guards against a runaway large keyspace; truncation honestly marked). */
export const REDIS_SCAN_PAGE_LIMIT = 1000;

export interface RedisKeyspaceOutput {
  appendLine(line: string): void;
  show(): void;
}

export interface RedisKeyspaceDeps {
  /** Session opening (injected for tests; default goes through the real openRedisSession). */
  openSession?: (config: RedisConnectionConfig) => Promise<RedisSession>;
  /** Key selection (injected for tests; default vscode quickPick). */
  showQuickPick?: (items: string[], options: { placeHolder: string }) => Promise<string | undefined>;
  createOutputChannel?: (name: string) => RedisKeyspaceOutput;
}

const defaultCreateOutput = (name: string): RedisKeyspaceOutput => {
  const channel = vscode.window.createOutputChannel(name);
  return {
    appendLine: (line: string) => channel.appendLine(line),
    show: () => channel.show()
  };
};

/** Derived profile -> redis connection configuration (password only read in place, never lands in the display). */
export function buildRedisConnectionConfig(): {
  config: RedisConnectionConfig;
  passwordUnavailable: boolean;
} | null {
  const profile = getDerivedDatabaseProfile();
  if (!profile || profile.dbType !== 'redis') {
    return null;
  }
  const plain = resolveDatabaseInterfaceConfig()?.plainPassword;
  const index = Number.parseInt(String(profile.databaseName || '0'), 10);
  return {
    config: {
      host: profile.host,
      port: profile.port,
      password: plain,
      dbIndex: Number.isFinite(index) ? index : 0
    },
    passwordUnavailable: !plain
  };
}

/**
 * Enumerate all `kbe_*` keys (SCAN loop, page-cap truncation honestly marked).
 * Failures throw; an empty keyspace returns an empty array (the caller decides the empty-state copy).
 */
export async function enumerateRedisKeys(
  session: RedisSession,
  pattern: string
): Promise<{ keys: string[]; truncated: boolean }> {
  const keys: string[] = [];
  let cursor = '0';
  let pages = 0;
  do {
    const page = await session.scanKeys(cursor, pattern);
    keys.push(...page.keys);
    cursor = page.cursor;
    pages += 1;
    if (pages >= REDIS_SCAN_PAGE_LIMIT && cursor !== '0') {
      return { keys, truncated: true };
    }
  } while (cursor !== '0');
  return { keys, truncated: false };
}

/** Keyspace tree text (for the output channel; an empty keyspace is honestly stated, no fabricated table structure). */
export function renderRedisKeyTreeText(keys: string[], truncated: boolean): string {
  if (keys.length === 0) {
    return '(键空间为空:无 kbe_* 键——引擎未写入或后端无数据;只读枚举,不模拟 mysql 表结构)';
  }
  const nodes = buildRedisKeyTree(keys);
  const lines: string[] = [];
  const walk = (node: { label: string; description: string; children?: unknown[] }, depth: number): void => {
    lines.push(`${'  '.repeat(depth)}${node.label}  ${node.description}`);
    node.children?.forEach(child => walk(child as typeof node, depth + 1));
  };
  nodes.forEach(node => walk(node, 0));
  if (truncated) {
    lines.push(`(枚举达到 ${REDIS_SCAN_PAGE_LIMIT} 页上限,已截断——完整键空间可能更大)`);
  }
  return lines.join('\n');
}

/**
 * Command body: open redis session -> enumerate keys -> tree key selection -> HGETALL preview -> output channel.
 * Returns the user-facing conclusion string (success / degradation reason); never throws.
 */
export async function runRedisKeyspacePreviewCommand(deps: RedisKeyspaceDeps = {}): Promise<string> {
  const openSession = deps.openSession ?? openRedisSession;
  const showQuickPick = deps.showQuickPick ?? (async (items, options) => {
    const picked = await vscode.window.showQuickPick(items, options);
    return picked;
  });
  const createOutput = deps.createOutputChannel ?? defaultCreateOutput;

  const built = buildRedisConnectionConfig();
  if (!built) {
    return '当前后端不是 redis(仅 mysql/redis 双后端)——未预览';
  }
  if (built.passwordUnavailable) {
    return '密码不可读(引擎 RSA 密文或未配置)——未预览';
  }

  let session: RedisSession | null = null;
  try {
    session = await openSession(built.config);
    const { keys, truncated } = await enumerateRedisKeys(session, 'kbe_*');
    if (keys.length === 0) {
      return renderRedisKeyTreeText([], false);
    }
    const picked = await showQuickPick(
      keys.map(key => key),
      { placeHolder: '选择要预览的 redis 键(只读 HGETALL)' }
    );
    if (!picked) {
      return '已取消(未选择键)';
    }
    if (truncated) {
      return `键空间达到 ${REDIS_SCAN_PAGE_LIMIT} 页上限已截断,未完整枚举——请缩小预览面或走运维通道`;
    }
    const hash = await session.hashGetAll(picked);
    const output = createOutput(REDIS_KEYSPACE_CHANNEL_NAME);
    output.appendLine(formatRedisHashPreview(picked, hash));
    output.show();
    return `预览完成:${picked}(${Object.keys(hash).length} 字段,结果见输出通道,只读)`;
  } catch (error) {
    return `键空间预览失败:${error instanceof Error ? error.message : String(error)}(只读降级,不影响其他功能)`;
  } finally {
    session?.close();
  }
}
