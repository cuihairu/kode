export type BaseInputReadiness<T> =
  | { status: 'ready'; version: number; snapshot: T }
  | { status: 'no-config'; version: number }
  | { status: 'disabled'; version: number }
  | { status: 'failed'; version: number; reason: string }
  | { status: 'cancelled'; version: number };

/** Version-fenced state for the prerequisite input stage; only ready inputs enter the full cache. */
export class BaseInputReadinessStore<T> {
  private readonly states = new Map<string, BaseInputReadiness<T>>();
  private readonly complete = new Map<string, { version: number; snapshot: T }>();

  publish(key: string, state: BaseInputReadiness<T>): boolean {
    if (!Number.isInteger(state.version) || state.version < 0) {
      throw new RangeError('Base input version must be a non-negative integer');
    }
    if (state.status === 'failed' && !state.reason.trim()) {
      throw new TypeError('Failed base input state requires a reason');
    }
    const current = this.states.get(key);
    if (current && current.version > state.version) { return false; }
    this.states.set(key, state);
    if (state.status === 'ready') {
      const cached = this.complete.get(key);
      if (!cached || cached.version < state.version) {
        this.complete.set(key, { version: state.version, snapshot: state.snapshot });
      }
    } else if (this.complete.get(key)?.version === state.version) {
      this.complete.delete(key);
    }
    return true;
  }

  getState(key: string): BaseInputReadiness<T> | null {
    return this.states.get(key) ?? null;
  }

  readComplete(key: string, version: number): T | null {
    const cached = this.complete.get(key);
    return cached?.version === version ? cached.snapshot : null;
  }
}
