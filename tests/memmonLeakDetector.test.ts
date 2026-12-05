import { describe, expect, it } from 'vitest';
import { detectLeak, LEAK_MIN_POINTS, linearSlopeKbPerMin, type LeakPoint } from '../src/backend/memmonLeakDetector';

// Leak slope detector (MEMMON-RELIA-001 defect 5): least-squares RSS slope
// over dual sliding windows. Pure module — the controller owns hysteresis.
// Cadence used throughout: 15s samples, +1024KB per step = 4096 KB/min,
// exactly 20MB/5min and comfortably over the default 2048 KB/min threshold.

const ramp = (count: number, stepS = 15): LeakPoint[] => {
  const points: LeakPoint[] = [];
  for (let i = 0; i < count; i++) {
    points.push({ ts: 1000 + i * stepS, rssKb: 51200 + i * 1024 });
  }
  return points;
};

describe('linearSlopeKbPerMin', () => {
  it('recovers the exact ramp rate in KB per minute', () => {
    expect(linearSlopeKbPerMin(ramp(30))).toBeCloseTo(4096, 6);
  });

  it('flat series slope to zero; degenerate inputs slope to zero', () => {
    expect(linearSlopeKbPerMin(ramp(30).map(point => ({ ...point, rssKb: 51200 })))).toBe(0);
    expect(linearSlopeKbPerMin([])).toBe(0);
    expect(linearSlopeKbPerMin([{ ts: 100, rssKb: 1 }])).toBe(0);
    // two points sharing a ts: zero denominator, not a division blow-up
    expect(linearSlopeKbPerMin([{ ts: 100, rssKb: 1 }, { ts: 100, rssKb: 2 }])).toBe(0);
  });
});

describe('detectLeak', () => {
  it('sustained growth alarms with both windows confirming', () => {
    const verdict = detectLeak(ramp(30), { thresholdKbPerMin: 2048 });
    // short window: last 300s = 20 points, span 285s, slope 4096
    expect(verdict.short).toMatchObject({ points: 20, spanS: 285, triggered: true });
    expect(verdict.short.slopeKbPerMin).toBeCloseTo(4096, 6);
    expect(verdict.long.slopeKbPerMin).toBeGreaterThan(0);
    expect(verdict.alarmed).toBe(true);
  });

  it('a steep burst shorter than half the short window stays silent', () => {
    // 10 points at 15s = 135s of span: huge slope, not enough history
    const verdict = detectLeak(ramp(10), { thresholdKbPerMin: 100 });
    expect(verdict.short.spanS).toBe(135);
    expect(verdict.short.slopeKbPerMin).toBeGreaterThan(100);
    expect(verdict.short.triggered).toBe(false);
    expect(verdict.alarmed).toBe(false);
  });

  it('the 10-point noise floor gates even long spans', () => {
    // 9 points at 20s = 160s span (over the span floor), under the point floor
    const points: LeakPoint[] = [];
    for (let i = 0; i < 9; i++) {
      points.push({ ts: 1000 + i * 20, rssKb: 51200 + i * 4096 });
    }
    const verdict = detectLeak(points, { thresholdKbPerMin: 100 });
    expect(verdict.short.points).toBe(LEAK_MIN_POINTS - 1);
    expect(verdict.short.triggered).toBe(false);
    expect(verdict.alarmed).toBe(false);
  });

  it('flat and noisy-flat series never alarm', () => {
    const flat = detectLeak(ramp(30).map(point => ({ ...point, rssKb: 51200 })), { thresholdKbPerMin: 2048 });
    expect(flat.alarmed).toBe(false);
    const noisy = detectLeak(
      ramp(30).map((point, i) => ({ ...point, rssKb: 51200 + (i % 5) * 200 })),
      { thresholdKbPerMin: 2048 }
    );
    expect(noisy.alarmed).toBe(false);
  });

  it('growth that ended clears: the magnitude gate rides the short window only', () => {
    // 100 ramp steps then 30 flat steps: the long window still reaches back
    // into the ramp (slope stays positive, stale), the short window is all
    // plateau -> no alarm
    const points: LeakPoint[] = [];
    for (let i = 0; i < 130; i++) {
      const rssKb = i < 100 ? 51200 + i * 1024 : 51200 + 99 * 1024;
      points.push({ ts: 1000 + i * 15, rssKb });
    }
    const verdict = detectLeak(points, { thresholdKbPerMin: 2048 });
    expect(verdict.long.slopeKbPerMin).toBeGreaterThan(0);
    expect(verdict.short.triggered).toBe(false);
    expect(verdict.alarmed).toBe(false);
  });

  it('a declining overall history vetoes an alarmed short window (long = direction gate)', () => {
    // first 40 points fall steeply, last 20 rise gently: the short window
    // triggers, the long regression slopes negative -> no alarm
    const points: LeakPoint[] = [];
    for (let i = 0; i < 60; i++) {
      const rssKb = i < 40 ? 512000 - i * 8192 : 184320 + (i - 40) * 1024;
      points.push({ ts: 1000 + i * 15, rssKb });
    }
    const verdict = detectLeak(points, { thresholdKbPerMin: 2048 });
    expect(verdict.short.triggered).toBe(true);
    expect(verdict.long.slopeKbPerMin).toBeLessThan(0);
    expect(verdict.alarmed).toBe(false);
  });

  it('nowTs slices the windows: points outside both windows count nowhere', () => {
    // series "ended" long ago relative to the supplied now
    const verdict = detectLeak(ramp(30), { thresholdKbPerMin: 2048, nowTs: 1435 + 10_000 });
    expect(verdict.short.points).toBe(0);
    expect(verdict.long.points).toBe(0);
    expect(verdict.alarmed).toBe(false);
  });
});
