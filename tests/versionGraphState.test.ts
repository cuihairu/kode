// IDXRECON-20: version graph as data -- the one-line graph and every consumer
// (offline test / dump runner) read one state object; a query answered without
// the python index counts as an L3 miss, so a non-completing scan is visible
// in the graph instead of silent.
import { describe, expect, it } from 'vitest';

import { PythonClassIndex } from '../src/backend/pythonClassIndex';

describe('IDXRECON-20 version graph state', () => {
  it('starts at L1 v0 with every layer absent and L4 none', () => {
    const index = new PythonClassIndex();
    const state = index.versionGraphState();
    expect(state).toEqual({
      l1: 0,
      l2: { classes: 0, bases: 0, methods: 0 },
      l3: { version: 0, misses: 0 },
      l4: { version: 0, fingerprint: 'none', state: 'absent' },
      l5: 'n/a'
    });
    expect(index.getVersionGraph()).toBe(
      'L1 v0 L2 v0/0/0 L3(v0,miss=0) L4 v0 fp=none absent L5 n/a');
  });

  it('one-line graph prints exactly the state object', () => {
    const index = new PythonClassIndex() as unknown as {
      selfResolution: (candidates: unknown[], layers: Map<string, boolean | null>) => unknown;
    };
    index.selfResolution([], new Map([['python-index', false], ['composition-roots', true]]));
    const state = (index as unknown as PythonClassIndex).versionGraphState();
    expect(state.l3.misses).toBe(1);
    expect((index as unknown as PythonClassIndex).getVersionGraph()).toContain('L3(v0,miss=1)');
  });
});
