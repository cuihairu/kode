import { describe, expect, it } from 'vitest';
import {
  pooledPercentile,
  runFirstCompletionMeasurement,
  runJumpTailSequence,
  summarizeFirstCompletion,
  type FirstCompletionProbe,
  type JumpTailStep
} from '../src/backend/latencyHarness';
import { pooledP95 } from '../src/backend/finalMarksVerdict';

// IDE-UX-016/017 harness contracts: empty completion results are misses in
// their own bucket (never fast hits), timed-out jumps stay in the latency
// population at the capped elapsed, percentiles pool every probe. These are
// the F17 precedents from IDE-AUD-020, pinned here so the final-VSIX leg
// cannot regress them.

const syntheticClock = (stepMs = 5) => {
  let t = 0;
  return () => {
    t += stepMs;
    return t;
  };
};

// real macrotask sleep (bounded) — injected sleeps that resolve on the
// microtask queue would settle the timeout leg before the jump leg in every
// race, which is exactly the ordering the production tagged race must survive
const macrotaskSleep = async (ms: number) => {
  await new Promise(resolve => setTimeout(resolve, Math.min(ms, 1)));
};

describe('pooledPercentile(与 finalMarksVerdict 同式)', () => {
  it('nearest-rank formula matches pooledP95', () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(pooledPercentile(samples, 0.95)).toBe(pooledP95(samples));
    // floor(0.95*100)=95 -> sorted[95] (0-indexed) = 96
    expect(pooledPercentile(samples, 0.95)).toBe(96);
  });

  it('p99 and max; empty window is NaN like pooledP95', () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(pooledPercentile(samples, 0.99)).toBe(100);
    expect(pooledPercentile(samples, 1)).toBe(100);
    expect(pooledPercentile([], 0.95)).toBeNaN();
  });
});

describe('summarizeFirstCompletion(016:空结果单列未命中)', () => {
  it('counts misses separately; firstValid is the earliest non-empty probe', () => {
    const probes: FirstCompletionProbe[] = [
      { symbol: 'Avatar', returned: [], elapsedMs: 10 },
      { symbol: 'BaseApp', returned: ['BaseApp'], elapsedMs: 20 },
      { symbol: 'CellApp', returned: [], elapsedMs: 30 },
      { symbol: 'Entity', returned: ['Entity'], elapsedMs: 40 }
    ];
    const report = summarizeFirstCompletion(probes);
    expect(report.hits).toBe(2);
    expect(report.misses).toBe(2);
    expect(report.firstValid?.symbol).toBe('BaseApp');
    expect(report.firstValid?.elapsedMs).toBe(20);
  });

  it('an all-miss run has no firstValid (null, not a fabricated hit)', () => {
    const report = summarizeFirstCompletion([
      { symbol: 'Ghost', returned: [], elapsedMs: 1 }
    ]);
    expect(report.hits).toBe(0);
    expect(report.misses).toBe(1);
    expect(report.firstValid).toBeNull();
  });

  it('runner records symbol and elapsed even for a miss', async () => {
    const now = syntheticClock(7);
    const report = await runFirstCompletionMeasurement(
      ['Avatar', 'Missing'],
      async symbol => (symbol === 'Avatar' ? ['Avatar'] : []),
      now
    );
    expect(report.probes).toHaveLength(2);
    expect(report.probes[1].symbol).toBe('Missing');
    expect(report.probes[1].elapsedMs).toBe(7);
    expect(report.misses).toBe(1);
    expect(report.firstValid?.symbol).toBe('Avatar');
  });
});

describe('runJumpTailSequence(017:保存/索引并发下的跳转尾延迟)', () => {
  const steps: JumpTailStep[] = [
    { kind: 'edit', file: 'scripts/base/Avatar.py', content: 'x = 1\n' },
    { kind: 'jump', file: 'scripts/base/Avatar.py', symbol: 'Avatar', expectedTarget: 'Avatar.py' },
    { kind: 'edit', file: 'scripts/base/Mob.py', content: 'y = 2\n' },
    { kind: 'jump', file: 'scripts/base/Mob.py', symbol: 'Mob', expectedTarget: 'Mob.py' },
    { kind: 'jump', file: 'scripts/base/Mob.py', symbol: 'Wrong', expectedTarget: 'Mob.py' }
  ];

  it('runs edits inline and judges correct hits by expected target', async () => {
    const edits: string[] = [];
    const report = await runJumpTailSequence(steps, {
      jump: async (_file, symbol) => (symbol === 'Wrong' ? ['Elsewhere.py'] : [`${symbol}.py`]),
      edit: async file => {
        edits.push(file);
      },
      timeoutMs: 1000,
      now: syntheticClock(3),
      sleep: macrotaskSleep
    });
    expect(edits).toEqual(['scripts/base/Avatar.py', 'scripts/base/Mob.py']);
    expect(report.samples).toHaveLength(3);
    expect(report.correctHits).toBe(2);
    expect(report.incorrect).toBe(1);
    expect(report.timeouts).toBe(0);
    expect(report.correctHits + report.incorrect + report.timeouts).toBe(3);
  });

  it('a slow jump times out: own bucket, capped elapsed stays in the population', async () => {
    let releaseSlowJump!: () => void;
    const slowJump = new Promise<string[]>(resolve => {
      releaseSlowJump = () => resolve(['Slow.py']);
    });
    const now = syntheticClock(500);
    const report = await runJumpTailSequence(
      [
        { kind: 'jump', file: 'a.py', symbol: 'Slow', expectedTarget: 'Slow.py' },
        { kind: 'jump', file: 'a.py', symbol: 'Fast', expectedTarget: 'Fast.py' }
      ],
      {
        jump: (_file, symbol) => (symbol === 'Slow' ? slowJump : Promise.resolve([`${symbol}.py`])),
        edit: async () => undefined,
        timeoutMs: 1000,
        now,
        sleep: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 1)))
      }
    );
    releaseSlowJump();
    expect(report.timeouts).toBe(1);
    expect(report.correctHits).toBe(1);
    // the timed-out probe's elapsed is still pooled into P95/P99 (finite, not dropped)
    const slow = report.samples[0];
    expect(slow.timedOut).toBe(true);
    expect(slow.correct).toBe(false);
    expect(report.p95Ms).toBe(slow.elapsedMs);
    expect(report.p99Ms).toBeGreaterThanOrEqual(report.p95Ms);
    // bucket invariant: every probe lands in exactly one bucket
    expect(report.correctHits + report.incorrect + report.timeouts).toBe(2);
  });

  it('a rejecting provider is incorrect, not a timeout and not a crash', async () => {
    const report = await runJumpTailSequence(
      [{ kind: 'jump', file: 'a.py', symbol: 'Boom', expectedTarget: 'a.py' }],
      {
        jump: async () => {
          throw new Error('provider down');
        },
        edit: async () => undefined,
        timeoutMs: 1000,
        now: syntheticClock(2),
        sleep: macrotaskSleep
      }
    );
    expect(report.incorrect).toBe(1);
    expect(report.timeouts).toBe(0);
    expect(report.correctHits).toBe(0);
  });

  it('percentiles pool every sample (P99 >= P95 over equal latencies)', async () => {
    const report = await runJumpTailSequence(
      Array.from({ length: 20 }, (_, i) => ({
        kind: 'jump' as const,
        file: `f${i}.py`,
        symbol: `S${i}`,
        expectedTarget: `S${i}.py`
      })),
      {
        jump: async (_file, symbol) => [`${symbol}.py`],
        edit: async () => undefined,
        timeoutMs: 100000,
        now: syntheticClock(10),
        sleep: macrotaskSleep
      }
    );
    expect(report.samples).toHaveLength(20);
    expect(report.correctHits).toBe(20);
    expect(report.timeouts).toBe(0);
    // every probe elapsed is exactly one clock step; the pooled percentile reads it back
    expect(report.p95Ms).toBe(10);
    expect(report.p99Ms).toBe(10);
  });
});
