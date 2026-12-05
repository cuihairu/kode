/**
 * Memory-leak slope detection for the memory monitor panel (MEMMON-RELIA-001
 * defect 5): least-squares linear regression of RSS over time on two sliding
 * windows (5 min short + 15 min long). An alarm needs BOTH windows to confirm
 * sustained growth, with the long window requiring 5 minutes of span so a
 * deliberately-grown series trips within ~5 minutes (todo acceptance) while
 * transient bumps that only span the short window stay silent.
 *
 * Pure module (no vscode, no I/O): the controller feeds it window entries and
 * owns hysteresis (alarm on/off transitions, banner + optional host warning).
 */

export interface LeakPoint {
  /** Epoch seconds. */
  ts: number;
  /** Resident set in KB. */
  rssKb: number;
}

export interface LeakWindowVerdict {
  /** Window length in seconds (300 short / 900 long). */
  windowS: number;
  /** Regression slope in KB/min (0 when the window lacks data). */
  slopeKbPerMin: number;
  /** Points inside the window. */
  points: number;
  /** Newest-minus-oldest time span of the points actually used, in seconds. */
  spanS: number;
  /** True when this window alone confirms sustained growth. */
  triggered: boolean;
}

export interface LeakVerdict {
  /** Both windows confirm — the controller may raise the banner. */
  alarmed: boolean;
  short: LeakWindowVerdict;
  long: LeakWindowVerdict;
}

export interface LeakDetectOptions {
  /** Alarm threshold in KB/min (default derives from 10 MB per 5 min = 2048). */
  thresholdKbPerMin: number;
  /** Short sliding window seconds (default 300). */
  shortWindowS?: number;
  /** Long sliding window seconds (default 900). */
  longWindowS?: number;
  /** "Now" for window slicing; default = newest point ts. */
  nowTs?: number;
}

/** Minimum samples for a regression to mean anything (noise floor guard). */
export const LEAK_MIN_POINTS = 10;
/** Short window must span at least half its length to judge. */
const SHORT_MIN_SPAN_RATIO = 0.5;
/**
 * Long window span floor: 300s (5 min). Requiring the full 15 min span would
 * delay the first alarm past the todo acceptance ("within 5 minutes"); five
 * minutes of positive slope on the long face plus a fully-triggered short
 * face is the dual confirmation.
 */
const LONG_MIN_SPAN_S = 300;

/** Least-squares slope in KB per minute; 0 when fewer than two distinct ts. */
export function linearSlopeKbPerMin(points: readonly LeakPoint[]): number {
  if (points.length < 2) {
    return 0;
  }
  // x is minutes relative to the FIRST point, never raw epoch: with ts ~1.7e9
  // the normal equations suffer catastrophic cancellation (n*sumXX - sumX^2
  // on ~1e17 terms) and return garbage slopes. Shift-invariant statistic.
  const x0 = points[0]!.ts;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (const point of points) {
    const x = (point.ts - x0) / 60;
    const y = point.rssKb;
    sumX += x;
    sumY += y;
    sumXY += x * y;
    sumXX += x * x;
  }
  const n = points.length;
  const denominator = n * sumXX - sumX * sumX;
  if (denominator === 0) {
    return 0;
  }
  return (n * sumXY - sumX * sumY) / denominator;
}

function windowVerdict(
  points: readonly LeakPoint[],
  windowS: number,
  minSpanS: number,
  thresholdKbPerMin: number,
  nowTs: number
): LeakWindowVerdict {
  const fromTs = nowTs - windowS;
  const inside = points.filter(point => point.ts > fromTs && point.ts <= nowTs);
  const slope = linearSlopeKbPerMin(inside);
  const spanS = inside.length >= 2 ? inside[inside.length - 1].ts - inside[0].ts : 0;
  const triggered =
    inside.length >= LEAK_MIN_POINTS &&
    spanS >= minSpanS &&
    slope >= thresholdKbPerMin;
  return { windowS, slopeKbPerMin: slope, points: inside.length, spanS, triggered };
}

/**
 * Dual-window leak verdict: alarm = short window fully triggered (span ≥
 * half its length, slope ≥ threshold) AND long window slope positive with
 * at least 5 minutes of span. `nowTs` defaults to the newest point so the
 * call site can stamp scans with its own clock in tests.
 */
export function detectLeak(points: readonly LeakPoint[], options: LeakDetectOptions): LeakVerdict {
  const nowTs = options.nowTs ?? (points.length > 0 ? points[points.length - 1].ts : 0);
  const shortWindowS = options.shortWindowS ?? 300;
  const longWindowS = options.longWindowS ?? 900;
  const short = windowVerdict(points, shortWindowS, shortWindowS * SHORT_MIN_SPAN_RATIO, options.thresholdKbPerMin, nowTs);
  const long = windowVerdict(points, longWindowS, LONG_MIN_SPAN_S, 0, nowTs);
  // Long face confirms DIRECTION only (slope > 0); the magnitude gate stays
  // on the short face so a slow old ramp cannot keep the alarm alive after
  // growth stops.
  const alarmed = short.triggered && long.slopeKbPerMin > 0 && long.points >= LEAK_MIN_POINTS;
  return { alarmed, short, long };
}
