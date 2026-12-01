/**
 * Drift check evidence wiring (IDE-REV-020): connects databaseDriftEvidence's recording/classification
 * to the real drift report -- evidence is recorded only for real executions (checked=true, the
 * database was actually queried); nothing is recorded when unchecked (no trustworthy query face;
 * the simulated face exists on its own and never passes as an integration result). The engine
 * version comes in through injected detection (null = not detectable, recorded as 'unknown' --
 * the classification side suspends the conclusion for unknown-version and never claims
 * compatibility). The recheck face renders stored evidence per version; the conclusion always
 * goes through classifyDriftEvidence, the rendering layer never decides on its own.
 */

import {
  classifyDriftEvidence,
  type DriftEvidenceRecord,
  type DriftEvidenceVerdict
} from './backend/databaseDriftEvidence';
import type { DriftReport } from './backend/databaseDrift';

/** workspaceState persistence key (same shape as DATABASE_CONNECTIONS_STATE_KEY) */
export const DRIFT_EVIDENCE_STATE_KEY = 'kbengine.databaseDriftEvidence.v1';

export interface DriftEvidenceRecordingDeps {
  /** Engine version detection (null = not detectable); same criteria as engineCompatibility's version macro read */
  resolveEngineVersion(): string | null;
  now(): number;
}

/**
 * Real execution -> evidence record: the queried face records the real query summary, the simulated face
 * states clearly that the baseline is def-derived (not measured). Unchecked (checked=false, cannot
 * connect / table read failed) returns null -- without a trustworthy query face no evidence is
 * recorded, and a pure simulation never passes as an integration result.
 */
export function recordDriftEvidenceFromReport(
  report: DriftReport,
  deps: DriftEvidenceRecordingDeps
): DriftEvidenceRecord | null {
  if (!report.checked) {
    return null;
  }
  return {
    engineVersion: deps.resolveEngineVersion() ?? 'unknown',
    queried: {
      summary: `真实查询 ${report.databaseName}:${report.entityName},发现 ${report.findings.length} 项`
    },
    simulated: {
      summary: `def 推导虚拟 schema ${report.entityName}(对比基准面,非实测)`
    },
    driftSummary:
      report.findings.length === 0
        ? ''
        : `${report.findings.length} 项:${report.findings
            .map(finding => finding.message)
            .slice(0, 3)
            .join(';')}${report.findings.length > 3 ? '…' : ''}`,
    recordedAt: deps.now()
  };
}

/** Recheck rendering: one entry per version, conclusion via classifyDriftEvidence (no separate judgement) */
export function renderDriftEvidenceRecords(records: readonly DriftEvidenceRecord[]): string {
  if (records.length === 0) {
    return [
      '===== KBEngine 漂移校验证据 =====',
      '(尚无已保存证据——真实执行 checkDrift / checkAllDrift 后按引擎版本落证据;未校验与纯模拟面不落)'
    ].join('\n');
  }
  const lines = ['===== KBEngine 漂移校验证据 =====', ''];
  for (const record of records) {
    const verdict = classifyDriftEvidence(record);
    lines.push(`引擎版本 ${record.engineVersion} → ${verdict.verdict}`);
    lines.push(`  结论:${verdict.detail}`);
    lines.push(`  实际查询面:${record.queried?.summary ?? '无(未连接——纯模拟面,未验证)'}`);
    lines.push(`  模拟 schema 面:${record.simulated.summary}`);
    lines.push(`  记录时间:${new Date(record.recordedAt).toISOString()}`);
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

/** Channel tail line after real execution records evidence: carries the conclusion and a recheck entry point */
export function formatDriftEvidenceSaveLine(
  record: DriftEvidenceRecord,
  verdict: DriftEvidenceVerdict
): string {
  return `证据已按引擎版本 ${record.engineVersion} 保存:${verdict.verdict}(${verdict.detail});kbengine.database.showDriftEvidence 可重新查看`;
}

/** Channel tail line when unchecked: honestly explains why no evidence is recorded */
export function formatDriftEvidenceSkipLine(reason: string): string {
  return `本次未校验(${reason}),不落证据——未查询过库,模拟面单独存在也不冒充联调结果`;
}

export interface ShowDriftEvidenceDeps {
  loadRecords(): DriftEvidenceRecord[];
  channel: { clear(): void; appendLine(line: string): void; show(preserveFocus?: boolean): void };
  showInformationMessage(message: string): unknown;
}

/** Recheck command: stored evidence is rendered per version into the drift channel; no evidence honestly says so, nothing is fabricated */
export function runShowDriftEvidenceCommand(deps: ShowDriftEvidenceDeps): void {
  const records = deps.loadRecords();
  deps.channel.clear();
  deps.channel.appendLine(renderDriftEvidenceRecords(records));
  deps.channel.show(true);
  if (records.length === 0) {
    deps.showInformationMessage(
      '尚无已保存的漂移校验证据:真实执行漂移校验(checkDrift / checkAllDrift)后会按引擎版本保存'
    );
  }
}
