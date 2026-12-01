/**
 * Final acceptance latency verdict (IDE-AUD-020): hoverPass and definitionPass are judged independently,
 * with a pre-registered sampling protocol -- 2026-10-30 deep review F17 counter-example: the old suite only
 * logged the computed pass, asserted only the hit count at the end, so a latency overrun did not fail; the
 * "best P95 of three rounds" was cherry-picked after the fact to pass as the overall P95.
 *
 * Pre-registered protocol (not a tunable knob after the fact):
 * 1. Contention gate: each burst samples the host 1-minute load at start (startLoad1); bursts above
 *    loadLimit (pre-registered, set by host core count) do not enter pooling -- exclusions must leave a trace
 *    (the excluded array), not be silently dropped;
 * 2. P95 = the pooled percentile over the included bursts (overall measure), not the best round;
 * 3. Verdict: hits must be full and the pooled P95 <= threshold; no usable burst (all gated out) =
 *    not-assessed (not measured); failed / not measured stay open, never passing as passed;
 * 4. The hover and definition metrics are fully independent; either failing fails the whole thing, no mutual fallback.
 *
 * Pure functions with zero dependencies; unit tests can inject arbitrary latency sequences to prove independent failure
 * (the live suite feeds real samples).
 */

export interface BurstRun {
  /** Raw latency samples of this burst (ms, for pooling) */
  samples: number[];
  /** P95 of this burst (= 95th percentile of samples, quoted directly by the evidence line) */
  p95Ms: number;
  /** P50 of this burst (for the evidence line; not read by the verdict) */
  p50Ms?: number;
  /** Max latency of this burst (for the evidence line; not read by the verdict) */
  maxMs?: number;
  /** Hit count */
  hits: number;
  /** Burst request count */
  reps: number;
  /** Host 1-minute load at burst start (contention gate sampling point) */
  startLoad1: number;
}

export interface FinalMarksPolicy {
  hoverBoundMs: number;
  definitionBoundMs: number;
  /** Contention gate: a burst whose 1-minute load at start exceeds it does not enter pooling (pre-registered) */
  loadLimit: number;
}

export interface MetricVerdict {
  verdict: 'assessed' | 'not-assessed';
  pass: boolean;
  /** Failure reason (empty string when pass=true) */
  reason: string;
  /** P95 of the pooled set (overall measure; null when not-assessed) */
  pooledP95Ms: number | null;
  /** Bursts excluded by the contention gate (trace kept, not silently dropped) */
  excluded: BurstRun[];
  hitsOk: boolean;
}

export function pooledP95(samples: number[]): number {
  if (samples.length === 0) {
    return NaN;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(0.95 * sorted.length))];
}

function evaluateMetric(
  bursts: BurstRun[],
  boundMs: number,
  label: string,
  policy: FinalMarksPolicy
): MetricVerdict {
  const included = bursts.filter(burst => burst.startLoad1 <= policy.loadLimit);
  const excluded = bursts.filter(burst => burst.startLoad1 > policy.loadLimit);
  const hitsOk = included.length > 0 && included.every(burst => burst.hits === burst.reps);
  if (included.length === 0) {
    return {
      verdict: 'not-assessed',
      pass: false,
      reason: `${label}:全部突发被争用闸排除(startLoad1>${policy.loadLimit}),未测保留开放`,
      pooledP95Ms: null,
      excluded,
      hitsOk
    };
  }
  const pooled = pooledP95(included.flatMap(burst => burst.samples));
  if (!hitsOk) {
    const miss = included.find(burst => burst.hits !== burst.reps)!;
    return {
      verdict: 'assessed',
      pass: false,
      reason: `${label}:命中 ${miss.hits}/${miss.reps}(非全命中)`,
      pooledP95Ms: pooled,
      excluded,
      hitsOk
    };
  }
  if (pooled > boundMs) {
    return {
      verdict: 'assessed',
      pass: false,
      reason: `${label}:池化 P95 ${pooled.toFixed(3)}ms 超门槛 ${boundMs}ms`,
      pooledP95Ms: pooled,
      excluded,
      hitsOk
    };
  }
  return {
    verdict: 'assessed',
    pass: true,
    reason: '',
    pooledP95Ms: pooled,
    excluded,
    hitsOk
  };
}

export function evaluateFinalMarks(
  hoverBursts: BurstRun[],
  definitionBursts: BurstRun[],
  policy: FinalMarksPolicy
): { hover: MetricVerdict; definition: MetricVerdict } {
  return {
    hover: evaluateMetric(hoverBursts, policy.hoverBoundMs, 'hover', policy),
    definition: evaluateMetric(definitionBursts, policy.definitionBoundMs, 'definition', policy)
  };
}
