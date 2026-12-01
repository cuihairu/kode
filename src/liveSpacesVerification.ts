/**
 * Live space list query, cross-verification execution face (IDE-LIV-004): issues one
 * Cellappmgr::querySpaces (50003) against the running cellappmgr and freezes the space snapshot and
 * component identities into evidence; the reconciliation face = every snapshot's cellappID must be
 * found among the broadcast-discovered cellapp component identities (named whether it matches or
 * not); geomappingPath / scriptModuleName / cells are honestly marked "unknown" when missing, and
 * neighbour values are never guessed. Engine basis: request number 50003 comes from
 * messages_fixed_defaults.xml <Cellappmgr::querySpaces><id>50003, the reply goes through the
 * CONSOLE_PROFILE_CB channel (65503).
 */

import { CELLAPPMGR_QUERY_SPACES_MSG_ID, COMPONENT_NAMES, type KBEngineComponentInfo, type SpaceQueryResult } from './backend/kbengineProtocol';
import type { RuntimeQueryProtocol } from './runtimeQueryWebView';
import { liveVerificationIdentity, type LiveVerificationIdentity } from './liveWatcherVerification';
import { WATCHER_PROTOCOL_AUDIT_VERSION } from './watcherProtocolAudit';

/** Unified marker for missing fields: an explicit "unknown", neither an empty string nor a guessed value */
export const SPACES_UNKNOWN_FIELD = '未知';

export interface LiveSpaceSnapshotRecord {
  spaceID: string;
  cellappID: string;
  geomappingPath: string;
  scriptModuleName: string;
  cells: string;
  /** Component identity reconciliation result: cellappID found among the discovered cellapp components = matched, otherwise unknown-cellapp */
  cellappVerdict: 'matched' | 'unknown-cellapp';
  /** When matched, the reconciled cellapp identity (fullName@addr); not filled in and not guessed when unmatched */
  matchedCellapp?: string;
}

export interface LiveSpacesVerificationRecord {
  kind: 'spaces';
  /** The cellappmgr's own identity (query target) */
  manager: LiveVerificationIdentity;
  snapshots: LiveSpaceSnapshotRecord[];
  /** Raw query result (parser-layer product, wire order preserved) */
  raw: SpaceQueryResult;
  queriedAt: string;
  ok: boolean;
  error?: string;
  protocolSource: string;
}

export function spacesProtocolSource(): string {
  // the request number directly references the verified constant in kbengineProtocol (50003); not re-copied in this module
  return `kbe/res/server/messages_fixed_defaults.xml <Cellappmgr::querySpaces><id>${CELLAPPMGR_QUERY_SPACES_MSG_ID};回包 65503 kbe/src/lib/helper/console_helper.h;引擎 ${WATCHER_PROTOCOL_AUDIT_VERSION.repoUrl}@${WATCHER_PROTOCOL_AUDIT_VERSION.commit}`;
}

/**
 * Execute one real space list query and freeze the evidence. discoveredComponents = all components
 * discovered by the same-round broadcast (for reconciliation); a query that throws is honestly recorded
 * as ok=false, no fabricated snapshot.
 */
export async function runLiveSpacesVerification(
  protocol: Pick<RuntimeQueryProtocol, 'querySpaces'>,
  cellappmgr: KBEngineComponentInfo,
  discoveredComponents: KBEngineComponentInfo[],
  timeoutMs = 1200
): Promise<LiveSpacesVerificationRecord> {
  const manager = liveVerificationIdentity(cellappmgr);
  const protocolSource = spacesProtocolSource();
  try {
    const raw = await protocol.querySpaces(cellappmgr, timeoutMs);
    const cellapps = discoveredComponents.filter(component => component.componentType === 5);
    const snapshots = raw.spaces.map(space => {
      const matched = cellapps.find(
        component => component.componentID.toString() === space.cellappID.toString()
      );
      return {
        spaceID: space.spaceID >= 0 ? String(space.spaceID) : SPACES_UNKNOWN_FIELD,
        cellappID: space.cellappID.toString(),
        geomappingPath: space.geomappingPath || SPACES_UNKNOWN_FIELD,
        scriptModuleName: space.scriptModuleName || SPACES_UNKNOWN_FIELD,
        cells: space.cells.length > 0 ? space.cells.join(',') : SPACES_UNKNOWN_FIELD,
        cellappVerdict: matched ? ('matched' as const) : ('unknown-cellapp' as const),
        ...(matched
          ? {
              matchedCellapp: `${COMPONENT_NAMES[matched.componentType] ?? '?'}${matched.groupOrderID}@${matched.intaddr}:${matched.intport}`
            }
          : {})
      };
    });
    return {
      kind: 'spaces',
      manager,
      snapshots,
      raw,
      queriedAt: new Date().toISOString(),
      ok: true,
      protocolSource
    };
  } catch (error) {
    return {
      kind: 'spaces',
      manager,
      snapshots: [],
      raw: { componentType: cellappmgr.componentType, componentID: cellappmgr.componentID, spaces: [] },
      queriedAt: new Date().toISOString(),
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      protocolSource
    };
  }
}

/** Evidence text (line by line archivable; missing fields explicitly "unknown") */
export function formatLiveSpacesEvidence(record: LiveSpacesVerificationRecord): string {
  const lines: string[] = [];
  lines.push(`[LIV-004] 空间列表联验 ${record.queriedAt}`);
  lines.push(
    `查询目标身份: ${record.manager.fullName} (type=${record.manager.componentType}/${record.manager.componentName}, id=${record.manager.componentID}, addr=${record.manager.address})`
  );
  if (!record.ok) {
    lines.push(`查询失败: ${record.error}(未伪造快照)`);
  }
  for (const snapshot of record.snapshots) {
    const verdictText =
      snapshot.cellappVerdict === 'matched'
        ? `cellapp 对账一致(${snapshot.matchedCellapp})`
        : 'cellapp 对不上:发现的 cellapp 组件里没有该 cellappID → 标未知归属';
    lines.push(
      `空间: spaceID=${snapshot.spaceID} cellappID=${snapshot.cellappID} geomapping=${snapshot.geomappingPath} scriptModule=${snapshot.scriptModuleName} cells=${snapshot.cells} → ${verdictText}`
    );
  }
  lines.push(`协议引据: ${record.protocolSource}`);
  lines.push(`快照数: ${record.snapshots.length}`);
  return lines.join('\n');
}

export type { LiveVerificationIdentity };
