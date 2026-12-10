// IDXRECON-20: version graph as data -- the one-line graph and every consumer
// (offline test / dump runner) read one state object; a query answered without
// the python index counts as an L3 miss, so a non-completing scan is visible
// in the graph instead of silent.
//
// Backend-neutral golden: tests/fixtures/version-graph/snapshot.json pins the
// state shape every track must produce. `backendFaces.ts` is the TS face this
// suite fills from `versionGraphState()`; `backendFaces.rust` is the key set the
// Rust `$/kode/versionGraph` reply must cover (checked by
// crates/kode-server/tests/version_graph_dispatch.rs against the same file).
// Seed:  SNAPSHOT_SEED=1 vitest run tests/versionGraphState.test.ts
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { PythonClassIndex } from '../src/backend/pythonClassIndex';
import {
  versionGraphFingerprint,
  versionGraphRow,
  versionGraphShape,
  type VersionGraphSnapshot
} from '../src/backend/rootsFingerprint';

const GOLDEN_PATH = path.resolve(__dirname, 'fixtures', 'version-graph', 'snapshot.json');

const zeroState = (): VersionGraphSnapshot => ({
  l1: 0,
  l2: { classes: 0, bases: 0, methods: 0 },
  l3: { version: 0, misses: 0 },
  l4: { version: 0, fingerprint: 'none', state: 'absent' },
  l5: 'n/a'
});

/** Every state key as a dotted path (the granularity of a cross-track pin). */
const flatten = (value: unknown, prefix = ''): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) { return { [prefix]: value }; }
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    Object.assign(out, flatten(inner, prefix ? `${prefix}.${key}` : key));
  }
  return out;
};

describe('IDXRECON-20 version graph state', () => {
  it('starts at L1 v0 with every layer absent and L4 none', () => {
    const index = new PythonClassIndex();
    expect(index.versionGraphState()).toEqual(zeroState());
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

  it('golden pins the backend-neutral shape and the TS face values', () => {
    const golden = {
      state: zeroState(),
      // Each face maps every leaf of the state to its own value (the TS face
      // is read live; the Rust face is the zero-start key set it must cover).
      backendFaces: {
        ts: flatten(new PythonClassIndex().versionGraphState()),
        rust: flatten(zeroState())
      }
    };
    if (process.env.SNAPSHOT_SEED === '1') {
      fs.mkdirSync(path.dirname(GOLDEN_PATH), { recursive: true });
      fs.writeFileSync(GOLDEN_PATH, JSON.stringify(golden, null, 1) + '\n', 'utf8');
      return;
    }
    const stored = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));
    expect(stored).toEqual(golden);
  });

  it('shape validator accepts the golden and names every missing layer', () => {
    const stored = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));
    expect(versionGraphShape(stored.state)).toEqual([]);
    expect(versionGraphShape({ l1: 0 })).toEqual(['layers [l1] (expected [l1,l2,l3,l4,l5])', 'l5', 'l2', 'l3', 'l4']);
    expect(versionGraphShape({ l1: 0, l2: {}, l3: {}, l4: { state: 'gone' }, l5: 'n/a' })).toEqual([
      'l2 []',
      'l3 []',
      'l4 [state]',
      'l4.version',
      'l4.fingerprint',
      'l4.state'
    ]);
  });

  it('fingerprint helper feeds the shared definition from (file, item) rows', () => {
    // Same rows as the joined token, in a different order: one value.
    const a: Array<readonly [string, string]> = [['b.py', 'x=Y'], ['a.py', 'z=W']];
    const b: Array<readonly [string, string]> = [['a.py', 'z=W'], ['b.py', 'x=Y']];
    const meta: Array<readonly [string, string]> = [['e.def', '0123456789abcdef']];
    expect(versionGraphFingerprint(a, meta)).toBe(versionGraphFingerprint(b, meta));
    expect(versionGraphFingerprint(a, meta)).toMatch(/^[0-9a-f]{16}$/);
    expect(versionGraphFingerprint(a, [])).not.toBe(versionGraphFingerprint(a, meta));
  });

  it('the comparer row prints both tracks in one table', () => {
    const ts = versionGraphRow('ts', zeroState());
    expect(ts.split('\t')).toHaveLength(6);
    expect(ts).toContain('L4(v0,fp=none,absent)');
    expect(versionGraphRow('rust', null)).toBe('rust\t(none)');
  });
});
