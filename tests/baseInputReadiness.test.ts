import { describe, expect, it } from 'vitest';
import { BaseInputReadinessStore } from '../src/backend/baseInputReadiness';

describe('base input readiness', () => {
  it('records no-config, disabled, failed and cancelled states without caching full inputs', () => {
    const store = new BaseInputReadinessStore<{ stub: string }>();
    const states = [
      { status: 'no-config', version: 1 } as const,
      { status: 'disabled', version: 2 } as const,
      { status: 'failed', version: 3, reason: 'generator exited with error' } as const,
      { status: 'cancelled', version: 4 } as const
    ];
    states.forEach(state => {
      expect(store.publish('workspace|base', state)).toBe(true);
      expect(store.getState('workspace|base')).toEqual(state);
      expect(store.readComplete('workspace|base', state.version)).toBeNull();
    });
  });

  it('caches only ready snapshots and a failed retry evicts same-version completion', () => {
    const store = new BaseInputReadinessStore<{ stub: string }>();
    const snapshot = { stub: 'types.pyi' };
    expect(store.publish('workspace|cell', { status: 'ready', version: 7, snapshot })).toBe(true);
    expect(store.readComplete('workspace|cell', 7)).toBe(snapshot);
    expect(store.publish('workspace|cell', { status: 'ready', version: 8, snapshot: { stub: 'new.pyi' } })).toBe(true);
    expect(store.publish('workspace|cell', { status: 'failed', version: 8, reason: 'retry failed' })).toBe(true);
    expect(store.readComplete('workspace|cell', 7)).toBeNull();
    expect(store.readComplete('workspace|cell', 8)).toBeNull();
  });

  it('rejects older completion after a newer state has been published', () => {
    const store = new BaseInputReadinessStore<string>();
    expect(store.publish('workspace', { status: 'disabled', version: 10 })).toBe(true);
    expect(store.publish('workspace', { status: 'ready', version: 9, snapshot: 'stale' })).toBe(false);
    expect(store.readComplete('workspace', 9)).toBeNull();
    expect(store.getState('workspace')).toEqual({ status: 'disabled', version: 10 });
  });
});
