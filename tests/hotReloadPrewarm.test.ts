import { describe, expect, it } from 'vitest';
import {
  HotReloadPrewarmScheduler,
  type HotReloadPrewarmTimerDeps
} from '../src/backend/hotReloadPrewarm';

/** Deterministic virtual clock: callbacks fire in due order during tick. */
class ManualClock {
  private seq = 0;
  private timers: Array<{ id: number; due: number; callback: () => void }> = [];
  now = 0;

  readonly deps: HotReloadPrewarmTimerDeps = {
    set: (callback, delayMs) => {
      const id = ++this.seq;
      this.timers.push({ id, due: this.now + delayMs, callback });
      return id;
    },
    clear: handle => {
      this.timers = this.timers.filter(entry => entry.id !== handle);
    }
  };

  tick(ms: number): void {
    this.now += ms;
    for (;;) {
      let best: { id: number; due: number; callback: () => void } | undefined;
      for (const entry of this.timers) {
        if (entry.due <= this.now && (!best || entry.due < best.due)) {
          best = entry;
        }
      }
      if (!best) {
        return;
      }
      this.timers = this.timers.filter(entry => entry.id !== best.id);
      best.callback();
    }
  }

  pending(): number {
    return this.timers.length;
  }
}

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('HotReloadPrewarmScheduler', () => {
  it('reads after the debounce settle, not on the event itself', async () => {
    const clock = new ManualClock();
    const reads: string[] = [];
    const scheduler = new HotReloadPrewarmScheduler({
      read: async file => {
        reads.push(file);
      },
      timerDeps: clock.deps
    });
    scheduler.notify('/demo/a.py');
    expect(reads).toHaveLength(0);
    clock.tick(119);
    expect(reads).toHaveLength(0);
    clock.tick(1);
    await flush();
    expect(reads).toEqual(['/demo/a.py']);
    scheduler.dispose();
  });

  it('collapses repeated events within the debounce window into one read', async () => {
    const clock = new ManualClock();
    const reads: string[] = [];
    const scheduler = new HotReloadPrewarmScheduler({
      read: async file => {
        reads.push(file);
      },
      timerDeps: clock.deps
    });
    scheduler.notify('/demo/a.py');
    clock.tick(50);
    scheduler.notify('/demo/a.py');
    clock.tick(50);
    scheduler.notify('/demo/a.py');
    clock.tick(120);
    await flush();
    expect(reads).toEqual(['/demo/a.py']);
    scheduler.dispose();
  });

  it('re-reads when an event arrives while the read is in flight', async () => {
    const clock = new ManualClock();
    const gate = deferred();
    const reads: string[] = [];
    const scheduler = new HotReloadPrewarmScheduler({
      read: async file => {
        reads.push(file);
        await gate.promise;
      },
      timerDeps: clock.deps
    });
    scheduler.notify('/demo/a.py');
    clock.tick(120);
    await flush();
    expect(reads).toEqual(['/demo/a.py']); // first read in flight
    scheduler.notify('/demo/a.py'); // changed again mid-read
    gate.resolve();
    await flush();
    expect(scheduler.stats().inflight).toBe(0);
    clock.tick(120);
    await flush();
    expect(reads).toEqual(['/demo/a.py', '/demo/a.py']); // the re-read happened
    scheduler.dispose();
  });

  it('caps parallel reads and drains the queue on completion', async () => {
    const clock = new ManualClock();
    const started: string[] = [];
    const completed: string[] = [];
    const releases: Array<() => void> = [];
    let hold = true;
    const scheduler = new HotReloadPrewarmScheduler({
      read: async file => {
        started.push(file);
        if (hold) {
          await new Promise<void>(resolve => releases.push(resolve));
        }
        completed.push(file);
      },
      maxConcurrent: 2,
      timerDeps: clock.deps
    });
    for (const name of ['a', 'b', 'c', 'd']) {
      scheduler.notify(`/demo/${name}.py`);
    }
    clock.tick(120);
    await flush();
    expect(started).toHaveLength(2); // cap holds: only a and b in flight
    expect(scheduler.stats().inflight).toBe(2);
    expect(scheduler.stats().queued).toBe(2);
    releases.shift()?.();
    await flush();
    expect(completed).toEqual(['/demo/a.py']);
    expect(started).toHaveLength(3); // c took the freed slot
    expect(scheduler.stats().queued).toBe(1);
    hold = false;
    for (const release of releases) {
      release();
    }
    await flush();
    expect(completed).toHaveLength(4);
    expect(scheduler.stats().prewarmed).toBe(4);
    scheduler.dispose();
  });

  it('dispose cancels pending timers and stops future reads', async () => {
    const clock = new ManualClock();
    const reads: string[] = [];
    const scheduler = new HotReloadPrewarmScheduler({
      read: async file => {
        reads.push(file);
      },
      timerDeps: clock.deps
    });
    scheduler.notify('/demo/a.py');
    scheduler.notify('/demo/b.py');
    expect(clock.pending()).toBe(2);
    scheduler.dispose();
    expect(clock.pending()).toBe(0);
    clock.tick(500);
    await flush();
    expect(reads).toHaveLength(0);
    scheduler.notify('/demo/c.py'); // after dispose: ignored
    clock.tick(500);
    await flush();
    expect(reads).toHaveLength(0);
  });

  it('a failed prewarm read is swallowed and later prewarms still work', async () => {
    const clock = new ManualClock();
    let fail = true;
    const reads: string[] = [];
    const scheduler = new HotReloadPrewarmScheduler({
      read: async file => {
        if (fail) {
          throw new Error('EACCES');
        }
        reads.push(file);
      },
      timerDeps: clock.deps
    });
    scheduler.notify('/demo/a.py');
    clock.tick(120);
    await flush(); // must not reject unhandled
    expect(reads).toHaveLength(0);
    fail = false;
    scheduler.notify('/demo/a.py');
    clock.tick(120);
    await flush();
    expect(reads).toEqual(['/demo/a.py']);
    scheduler.dispose();
  });
});
