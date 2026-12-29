import { interactiveActivityBeacon } from './indexScheduler';
// Only static call-site labels belong here. Never log document contents or arguments.
let report: ((message: string) => void) | undefined;
const last = new Map<string, number>();
function warn(key: string, message: string) {
  const now = performance.now();
  if (!report || now - (last.get(key) ?? -Infinity) < 5000) { return; }
  last.set(key, now);
  try { report(message); } catch { /* An output channel may already be disposed. */ }
}
export function monitorHost(log: (message: string) => void, clock = () => performance.now()) {
  report = log;
  let due = clock() + 250;
  const timer = setInterval(() => {
    const now = clock();
    const late = now - due;
    due = now + 250;
    if (late >= 100) { warn('lag', 'Host lag=' + Math.round(late) + 'ms'); }
  }, 250);
  timer.unref?.();
  return { dispose() {
    clearInterval(timer);
    if (report === log) { report = undefined; last.clear(); }
  } };
}

export function measureSync<T>(site: string, fn: () => T): T {
  const start = performance.now();
  try { return fn(); }
  finally {
    const ms = performance.now() - start;
    if (ms > 8 && process.env.KODE_BENCH_R2 === '1') { report?.('sync8 site=' + site + ' ms=' + Math.round(ms)); }
    if (ms > 50) { warn(site, 'Host slow sync site=' + site + ' elapsed=' + Math.round(ms) + 'ms'); }
  }
}

let until = 0;
export function prioritizeInteraction(ms = 300) {
  interactiveActivityBeacon.lastAt = performance.now();
  until = Math.max(until, interactiveActivityBeacon.lastAt + ms);
}
export function prioritizeDebugAttach<T extends { request?: string }>(config: T): T {
  if (config.request === 'attach') { prioritizeInteraction(1500); }
  return config;
}
export function interactionActive() { return performance.now() < until; }

// Shared admission for bulk reads only. Foreground reads never queue here.
// Leave one lane open during interaction so sustained hovering cannot starve scans.
export class BackgroundPool {
  private active = 0;
  private readonly pending: (() => void)[] = [];
  private readonly foreground: (() => void)[] = [];
  private burst = 0;
  constructor(private readonly busy = interactionActive, private readonly limit = 6) {}
  private release = () => {
    this.active--;
    while (this.active < this.limit) {
      if (this.foreground.length && (!this.pending.length || this.burst < 4 || (this.busy() && this.active))) {
        this.burst++;
        this.foreground.shift()!();
      } else if (this.pending.length && (!this.busy() || !this.active)) {
        this.burst = 0;
        this.pending.shift()!();
      } else { break; }
    }
  };
  private start<T>(task: () => Promise<T>): Promise<T> {
    this.active++;
    // Preserve the original promise for immediately admitted diagnostics.
    let work: Promise<T>;
    try { work = task(); }
    catch (error) { work = Promise.reject(error); }
    void work.then(this.release, this.release);
    return work;
  }
  run<T>(task: () => Promise<T>, immediate = false): Promise<T> {
    if ((immediate || !this.pending.length) && this.active < (!immediate && this.busy() ? 1 : this.limit)) {
      return this.start(task);
    }
    return new Promise<T>((resolve, reject) => {
      (immediate ? this.foreground : this.pending).push(() => { void this.start(task).then(resolve, reject); });
    });
  }
}
export const background = new BackgroundPool();
