/**
 * Live watcher path query, cross-verification execution face (IDE-LIV-003): issue one watcher path query
 * against a startable real engine component and freeze the raw reply frame, the component identity, the request
 * time and the protocol citation (engine commit + source file line from the LIV-002 audit table) into an evidence
 * record; reconcileWatcherEvidence reconciles the panel-side rows (watcherResultRows) against the
 * engine-console-side reference values path by path -- consistent or not, every path is named; a mismatch is
 * never written as consistent. This module only executes and records: component discovery still goes through
 * discoverLocalComponents, rendering stays in the panel.
 */

import {
  WATCHER_MESSAGE_PROTOCOL_AUDIT,
  WATCHER_PROTOCOL_AUDIT_VERSION
} from './watcherProtocolAudit';
import type { RuntimeQueryProtocol, WatcherResultRow } from './runtimeQueryWebView';
import { watcherResultRows } from './runtimeQueryWebView';
import { COMPONENT_NAMES, type KBEngineComponentInfo, type WatcherQueryResult } from './backend/kbengineProtocol';

/** Component identity segment in the cross-verification evidence (all real values from broadcast discovery, no guessing) */
export interface LiveVerificationIdentity {
  componentType: number;
  componentName: string;
  componentID: string;
  fullName: string;
  address: string;
  pid: number;
}

export interface LiveWatcherVerificationRecord {
  kind: 'watcher';
  identity: LiveVerificationIdentity;
  path: string;
  /** Raw reply frame (parser-layer product, wire order preserved, not reordered) -- the raw face of the cross-verification evidence */
  frames: WatcherQueryResult[];
  /** Panel-side rows (same source as the runtimeQueryWebView table) */
  rows: WatcherResultRow[];
  queriedAt: string;
  ok: boolean;
  error?: string;
  /** Protocol citation: engine source of the request/reply numbers (LIV-002 audit table) */
  protocolSource: string;
}

/** Component identity takes only the real fields of the discovery result, nothing synthesised */
export function liveVerificationIdentity(component: KBEngineComponentInfo): LiveVerificationIdentity {
  return {
    componentType: component.componentType,
    componentName: COMPONENT_NAMES[component.componentType] ?? `component_${component.componentType}`,
    componentID: component.componentID.toString(),
    fullName: component.fullName,
    address: `${component.intaddr}:${component.intport}`,
    pid: component.pid
  };
}

/** Request number citation (LIV-002 audit table); honestly stated when the component type is not in the audit table */
export function watcherProtocolSourceFor(componentType: number): string {
  const entry = WATCHER_MESSAGE_PROTOCOL_AUDIT.find(candidate => candidate.componentType === componentType);
  if (!entry) {
    return `组件类型 ${componentType} 不在 watcher 协议审计表(WATCHER_MESSAGE_PROTOCOL_AUDIT),未发请求`;
  }
  return `${entry.requestSource};回包 65502 kbe/src/lib/helper/console_helper.h:11;引擎 ${WATCHER_PROTOCOL_AUDIT_VERSION.repoUrl}@${WATCHER_PROTOCOL_AUDIT_VERSION.commit}`;
}

/**
 * Execute one real watcher path query and freeze the evidence. protocol is injected (tests pass a simulation,
 * live cross-verification passes defaultRuntimeQueryProtocol); a query that throws is honestly recorded as ok=false,
 * never a fabricated frame.
 */
export async function runLiveWatcherPathVerification(
  protocol: Pick<RuntimeQueryProtocol, 'queryWatcherPath'>,
  component: KBEngineComponentInfo,
  path: string,
  timeoutMs = 1200
): Promise<LiveWatcherVerificationRecord> {
  const identity = liveVerificationIdentity(component);
  const protocolSource = watcherProtocolSourceFor(component.componentType);
  try {
    const frames = await protocol.queryWatcherPath(component, path, timeoutMs);
    return {
      kind: 'watcher',
      identity,
      path,
      frames,
      rows: watcherResultRows(frames),
      queriedAt: new Date().toISOString(),
      ok: true,
      protocolSource
    };
  } catch (error) {
    return {
      kind: 'watcher',
      identity,
      path,
      frames: [],
      rows: [],
      queriedAt: new Date().toISOString(),
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      protocolSource
    };
  }
}

/** Single-path reconciliation result: consistent / inconsistent / missing reference -- all three honestly named */
export interface WatcherReconciliationLine {
  path: string;
  panelValue: string;
  referenceValue?: string;
  verdict: 'match' | 'mismatch' | 'no-reference';
}

export interface WatcherReconciliation {
  ok: boolean;
  lines: WatcherReconciliationLine[];
}

/**
 * Panel-side rows <-> engine-console-side reference values, reconciled path by path. reference key = full path,
 * value = the engine-side reading of the same path (console / second implementation collection); panel rows with
 * kind!=='value' (directory entries) have no reading and do not take part in the reconciliation.
 */
export function reconcileWatcherEvidence(
  record: LiveWatcherVerificationRecord,
  reference: Record<string, string>
): WatcherReconciliation {
  const lines: WatcherReconciliationLine[] = [];
  for (const row of record.rows) {
    if (row.kind !== 'value') {
      continue;
    }
    const referenceValue = reference[row.path];
    if (referenceValue === undefined) {
      lines.push({ path: row.path, panelValue: row.value, verdict: 'no-reference' });
      continue;
    }
    lines.push({
      path: row.path,
      panelValue: row.value,
      referenceValue,
      verdict: row.value === referenceValue ? 'match' : 'mismatch'
    });
  }
  return { ok: lines.every(line => line.verdict === 'match'), lines };
}

/** Evidence text (archivable line by line under docs/evidence; raw frame values all preserved) */
export function formatLiveWatcherEvidence(
  record: LiveWatcherVerificationRecord,
  reconciliation?: WatcherReconciliation
): string {
  const lines: string[] = [];
  lines.push(`[LIV-003] watcher 路径联验 ${record.queriedAt}`);
  lines.push(
    `组件身份: ${record.identity.fullName} (type=${record.identity.componentType}/${record.identity.componentName}, id=${record.identity.componentID}, pid=${record.identity.pid}, addr=${record.identity.address})`
  );
  lines.push(`查询路径: ${record.path} → ok=${record.ok}${record.error ? ` error=${record.error}` : ''}`);
  for (const frame of record.frames) {
    lines.push(
      `原始帧: type=${frame.type} path='${frame.path}' values=${JSON.stringify(frame.values)} keys=${JSON.stringify(frame.keys)}`
    );
  }
  for (const row of record.rows) {
    lines.push(`面板行: ${row.path} kind=${row.kind}${row.kind === 'value' ? ` value=${row.value}` : ''}`);
  }
  lines.push(`协议引据: ${record.protocolSource}`);
  if (reconciliation) {
    for (const line of reconciliation.lines) {
      const verdictText =
        line.verdict === 'match'
          ? '一致'
          : line.verdict === 'mismatch'
            ? `不一致(引擎控制台参考=${line.referenceValue})`
            : '无引擎控制台参考(未对账)';
      lines.push(`对账: ${line.path} 面板=${line.panelValue} → ${verdictText}`);
    }
    lines.push(`对账结论: ${reconciliation.ok ? '全部一致' : '存在不一致/缺参考'}`);
  }
  return lines.join('\n');
}
