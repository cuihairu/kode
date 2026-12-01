/**
 * Drift cross-check evidence saved per engine version (IDE-DB-006): the record keeps the "actual
 * query face" (obtained from real MySQL queries) and the "simulated schema face" (derived from the
 * virtual table structure) apart, and the conclusion classification never passes one off as the
 * other -- an unknown engine version only yields unknown-version (compatibility is never claimed);
 * without an actual query (queried=null) only unverified; a measured no-drift yields
 * compatible-verified; a real drift is honestly drift-found. Saved per version; re-recording the
 * same version overwrites with the latest; persistence goes through injected load/save
 * (workspaceState shape).
 */

export interface DriftEvidenceFace {
  summary: string;
}

export interface DriftEvidenceRecord {
  /** Engine version identifier; recorded as 'unknown' when it cannot be detected */
  engineVersion: string;
  /** Actual query face: summary obtained from real MySQL queries; null when not connected / not queried */
  queried: DriftEvidenceFace | null;
  /** Simulated schema face: virtual table structure derivation summary (always present -- the baseline side of the drift comparison) */
  simulated: DriftEvidenceFace;
  /** Drift conclusion summary; empty string = no drift found */
  driftSummary: string;
  recordedAt: number;
}

export type DriftEvidenceVerdict =
  | { verdict: 'compatible-verified'; detail: string }
  | { verdict: 'unverified'; detail: string }
  | { verdict: 'unknown-version'; detail: string }
  | { verdict: 'drift-found'; detail: string };

/** Conclusion classification: unknown version never claims compatibility, a pure simulation never passes as measured */
export function classifyDriftEvidence(recorded: DriftEvidenceRecord): DriftEvidenceVerdict {
  if (recorded.engineVersion === 'unknown' || recorded.engineVersion.trim().length === 0) {
    return { verdict: 'unknown-version', detail: `引擎版本 unknown:不宣称兼容(证据与哪个版本对不上,结论悬置)` };
  }
  if (recorded.queried === null) {
    return { verdict: 'unverified', detail: `仅模拟 schema 面(虚拟表结构推导),无实际查询:未验证,不冒充实测` };
  }
  if (recorded.driftSummary.length > 0) {
    return { verdict: 'drift-found', detail: `实测发现漂移:${recorded.driftSummary}` };
  }
  return { verdict: 'compatible-verified', detail: `实测无漂移(${recorded.queried.summary})` };
}

export interface DriftEvidenceStoreDeps {
  now(): number;
  load?(): unknown;
  save?(data: unknown): void;
}

interface StoredEvidence {
  byVersion: DriftEvidenceRecord[];
}

const isRecordShape = (value: unknown): value is DriftEvidenceRecord => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.engineVersion === 'string' &&
    (candidate.queried === null || (typeof candidate.queried === 'object' && candidate.queried !== null)) &&
    typeof candidate.simulated === 'object' &&
    candidate.simulated !== null &&
    typeof candidate.driftSummary === 'string' &&
    typeof candidate.recordedAt === 'number'
  );
};

/** Saved per version: the same version is overwritten with the latest; persistence injected */
export class DriftEvidenceStore {
  private readonly now: () => number;
  private readonly persist?: (data: unknown) => void;
  private readonly byVersionMap = new Map<string, DriftEvidenceRecord>();

  constructor(deps: DriftEvidenceStoreDeps) {
    this.now = deps.now;
    this.persist = deps.save;
    const payload = deps.load?.();
    if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
      const list = (payload as StoredEvidence).byVersion;
      if (Array.isArray(list)) {
        for (const entry of list) {
          if (isRecordShape(entry)) {
            this.byVersionMap.set(entry.engineVersion, entry);
          }
        }
      }
    }
  }

  save(recorded: DriftEvidenceRecord): DriftEvidenceRecord {
    const entry = { ...recorded, recordedAt: recorded.recordedAt || this.now() };
    this.byVersionMap.set(entry.engineVersion, entry);
    this.persist?.({ byVersion: [...this.byVersionMap.values()] });
    return entry;
  }

  /** Latest entry per version (sorted by recordedAt descending) */
  byVersion(): DriftEvidenceRecord[] {
    return [...this.byVersionMap.values()].sort((a, b) => b.recordedAt - a.recordedAt);
  }

  /** The latest entry across all versions; undefined when there are no records */
  latest(): DriftEvidenceRecord | undefined {
    return this.byVersion()[0];
  }
}
