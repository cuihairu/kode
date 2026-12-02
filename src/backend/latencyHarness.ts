// IDE-UX-016/017: measurement harness cores for the final-VSIX acceptance
// legs. Pure cores with injected effects, same shape as finalMarksVerdict —
// unit tests pin the contracts here; the final VSIX batch wires the real
// completion/definition providers and runs the fixed corpus.
//
// Precedents honored (IDE-AUD-020 F17 counter-example):
// - an empty completion result is a MISS counted in its own bucket, never a
//   zero-latency hit;
// - a timed-out jump probe stays in the latency population at its
//   budget-capped elapsed — dropping it would flatter the tail;
// - percentiles pool every probe, never the best round.
// Run the 016 runner at activation entry so its first elapsedMs is anchored
// to cold start.

import { performance } from 'perf_hooks';

/** Nearest-rank percentile, same formula as finalMarksVerdict.pooledP95 */
export function pooledPercentile(samples: number[], q: number): number {
  if (samples.length === 0) {
    return NaN;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

// ---------------------------------------------------------------------------
// IDE-UX-016: cold start -> first valid completion
// ---------------------------------------------------------------------------

export interface FirstCompletionProbe {
  /** Target symbol the completion was asked for */
  readonly symbol: string;
  /** Labels actually returned; empty = miss */
  readonly returned: readonly string[];
  readonly elapsedMs: number;
}

export interface FirstCompletionReport {
  readonly probes: readonly FirstCompletionProbe[];
  /** Probes whose completion returned at least one item */
  readonly hits: number;
  /** Empty results, counted separately — never merged into the hit bucket */
  readonly misses: number;
  /** Earliest probe with a non-empty result; null when nothing ever hit */
  readonly firstValid: FirstCompletionProbe | null;
}

export function summarizeFirstCompletion(
  probes: readonly FirstCompletionProbe[]
): FirstCompletionReport {
  const hits = probes.filter(probe => probe.returned.length > 0);
  return {
    probes,
    hits: hits.length,
    misses: probes.length - hits.length,
    firstValid: hits[0] ?? null
  };
}

export async function runFirstCompletionMeasurement(
  symbols: readonly string[],
  complete: (symbol: string) => Promise<readonly string[]>,
  now: () => number = () => performance.now()
): Promise<FirstCompletionReport> {
  const probes: FirstCompletionProbe[] = [];
  for (const symbol of symbols) {
    const started = now();
    const returned = await complete(symbol);
    probes.push({ symbol, returned, elapsedMs: now() - started });
  }
  return summarizeFirstCompletion(probes);
}

// ---------------------------------------------------------------------------
// IDE-UX-017: jump tail latency under save/index concurrency
// ---------------------------------------------------------------------------

export type JumpTailStep =
  | {
      readonly kind: 'jump';
      readonly file: string;
      readonly symbol: string;
      /** The jump counts as a correct hit only when it resolves to this target */
      readonly expectedTarget: string;
    }
  | { readonly kind: 'edit'; readonly file: string; readonly content: string };

export interface JumpProbeOutcome {
  readonly file: string;
  readonly symbol: string;
  readonly elapsedMs: number;
  /** Resolved to expectedTarget within the budget */
  readonly correct: boolean;
  /** Exceeded timeoutMs; latency stays in the population at the capped elapsed */
  readonly timedOut: boolean;
}

export interface JumpTailReport {
  readonly samples: readonly JumpProbeOutcome[];
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly correctHits: number;
  readonly timeouts: number;
  readonly incorrect: number;
}

export interface JumpTailDeps {
  jump(file: string, symbol: string): Promise<readonly string[]>;
  /** One save+index churn step of the fixed operation sequence */
  edit(file: string, content: string): Promise<void>;
  timeoutMs: number;
  now?(): number;
  sleep?(ms: number): Promise<void>;
}

export async function runJumpTailSequence(
  steps: readonly JumpTailStep[],
  deps: JumpTailDeps
): Promise<JumpTailReport> {
  const samples: JumpProbeOutcome[] = [];
  const now = deps.now ?? (() => performance.now());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (const step of steps) {
    if (step.kind === 'edit') {
      await deps.edit(step.file, step.content);
      continue;
    }
    const started = now();
    // The race winner is decided once, atomically via tagged results — a
    // late timeout tag must never poison an already-decided probe (a shared
    // timedOut flag was mislabeled by any sleep that resolved before the
    // awaiting continuation resumed). A rejecting provider is an incorrect
    // probe, not a timeout and not a crash.
    type JumpRace = { kind: 'jump'; targets: readonly string[] } | { kind: 'timeout' };
    const jumpPromise = deps
      .jump(step.file, step.symbol)
      .then((targets): JumpRace => ({ kind: 'jump', targets }))
      .catch((): JumpRace => ({ kind: 'jump', targets: [] }));
    const timeoutPromise = sleep(deps.timeoutMs).then((): JumpRace => ({ kind: 'timeout' }));
    const raced = await Promise.race([jumpPromise, timeoutPromise]);
    const elapsedMs = now() - started;
    const timedOut = raced.kind === 'timeout';
    const targets = raced.kind === 'jump' ? raced.targets : [];
    samples.push({
      file: step.file,
      symbol: step.symbol,
      elapsedMs,
      correct: !timedOut && targets.includes(step.expectedTarget),
      timedOut
    });
  }
  // Timeouts deliberately stay in the pooled population at their capped
  // elapsed: excluding them would bias the tail downward (F17 precedent).
  const latencies = samples.map(sample => sample.elapsedMs);
  return {
    samples,
    p95Ms: pooledPercentile(latencies, 0.95),
    p99Ms: pooledPercentile(latencies, 0.99),
    correctHits: samples.filter(sample => sample.correct).length,
    timeouts: samples.filter(sample => sample.timedOut).length,
    incorrect: samples.filter(sample => !sample.correct && !sample.timedOut).length
  };
}
