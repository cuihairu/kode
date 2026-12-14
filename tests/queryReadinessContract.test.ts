// IDXRECON-17 (one ready/partial/answer contract for both index tracks).
//
// Fixture: tests/fixtures/query-readiness/contract.json. Every case declares
// what a request needs (`needs`), what each layer answered (`layers`: true =
// can answer incl. from a stale snapshot, null = not searched), an optional
// degradation (`degraded`) and the freshen `budget`; the fixture stores the
// face both tracks must produce. This side computes it with the real TS
// contract (`readinessFace`, driven through `PythonClassIndex.readinessFor`
// with the layer states injected), the real index answer (`selfResolution`,
// the `resolveSelfMethodResolution` tail) and the real freshen budget
// (`interactiveIndexFreshenBudget`). The TS lane owns `face` (reseeds).
//
// Seed:   pnpm run query:fixture:seed   (TS writes face + tsSource hash; the Rust columns are kept)
// Rust:   cargo test -p kode-server --test query_readiness_contract   (same cases through query_contract.rs;
//         `count` cases additionally run the real request-entry freshen on an IndexQueue)
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import {
  PythonClassIndex,
  type IndexReadinessLayer,
  type PythonMethodLocation,
  type SelfMethodResolution
} from '../src/backend/pythonClassIndex';
import { interactiveIndexFreshenBudget } from '../src/hoverBudget';
import {
  readinessFace,
  type ReadinessBudget,
  type ReadinessFace,
  type ReadinessNeeds
} from '../src/backend/queryReadinessContract';

const REPO_ROOT = path.resolve(__dirname, '..');
const CASES_PATH = path.join(REPO_ROOT, 'tests', 'fixtures', 'query-readiness', 'contract.json');
/** The TS contract sources; their hash is pinned so a shape move forces a reseed. */
const TS_SOURCE = [
  'src/backend/queryReadinessContract.ts',
  'src/backend/pythonClassIndex.ts',
  'src/hoverBudget.ts'
];

interface ContractCase {
  /** What the request declares it needs (absent = not needed). */
  needs: ReadinessNeeds;
  /** Per layer: true = can answer (incl. stale snapshot), null = not searched this round. */
  layers: Partial<Record<IndexReadinessLayer, boolean | null>>;
  /** Degradation reason (the face cannot answer at all). */
  degraded: string | null;
  /** The bounded request-entry freshen window that produced the face. */
  budget: ReadinessBudget | null;
  /** `readinessFor` answer (the query face; no budget). */
  face: ReadinessFace | null;
  /** `resolveSelfMethodResolution` tail answer (face flattened + `partial`). */
  answer: ReadinessFace | null;
  /** Rust: the query answer of the `stream`/`count` cases. */
  rust: ReadinessFace | null;
  /** Rust: how many entries the request-entry freshen runs (absent = not an ingest case). */
  count?: number;
}

interface ReadinessFixture {
  cases: Record<string, ContractCase>;
  tsSource: { sources: string[]; sha256: string } | null;
}

/** Drive the real `readinessFor` with the layer states injected (the layer flags simulated on the instance). */
const readinessForWith = (item: ContractCase): ReadinessFace => {
  const index = Object.create(PythonClassIndex.prototype) as PythonClassIndex;
  const target = index as unknown as Record<string, unknown>;
  target.rootsMap = item.layers['composition-roots'] === true ? new Map() : null;
  target.scanGeneration = 0;
  target.scanCompletedGeneration = item.layers['python-index'] === true ? 0 : 1;
  return index.readinessFor(item.needs);
};

/** The real answer tail (`selfResolution` = every return of `resolveSelfMethodResolution`). */
const answerWith = (layers: Map<IndexReadinessLayer, boolean | null>): SelfMethodResolution => {
  const index = Object.create(PythonClassIndex.prototype) as PythonClassIndex;
  const candidates: PythonMethodLocation[] = [];
  return (index as unknown as {
    selfResolution(candidates: PythonMethodLocation[], layers: Map<IndexReadinessLayer, boolean | null>): SelfMethodResolution;
  }).selfResolution(candidates, layers);
};

const flat = (resolution: SelfMethodResolution): ReadinessFace => ({
  ...resolution.readiness,
  authoritative: !resolution.partial
});

/**
 * The answer tail as the entry produces it: the ingest cases answer from the
 * freshened state itself (per-layer flags not tracked by the queue), every
 * other case from the layers it was driven with.
 */
const ingestAnswer = (item: ContractCase, face: ReadinessFace): ReadinessFace => {
  if (item.count === undefined) {
    return { ...flat(answerWith(layerMap(item))), budget: null };
  }
  return { ...face, authoritative: face.state === 'ready' };
};

const layerMap = (item: ContractCase): Map<IndexReadinessLayer, boolean | null> =>
  new Map<IndexReadinessLayer, boolean | null>([
    ['python-index', item.layers['python-index'] ?? null],
    ['composition-roots', item.layers['composition-roots'] ?? null]
  ]);

const sourceHash = (): string => {
  const hash = crypto.createHash('sha256');
  for (const source of TS_SOURCE) {
    // Line-ending normalization: the pin must be identical on Windows
    // (autocrlf=true working tree = CRLF) and on the Linux CI checkout (LF).
    // Hashing raw bytes made the pin OS-specific — a Windows reseed went red
    // on CI and vice versa (observed 2026-12-14 on 8cdc643d/a3f48170).
    const body = fs.readFileSync(path.join(REPO_ROOT, source), 'utf8').replace(/\r\n/g, '\n');
    hash.update(source).update('\0').update(body);
  }
  return hash.digest('hex');
};

const readFixture = (): ReadinessFixture => JSON.parse(fs.readFileSync(CASES_PATH, 'utf8')) as ReadinessFixture;

/** The TS lane this fixture build produces (no assertions: safe to reseed from). */
const computeRows = (): ReadinessFixture => {
  const fixture = readFixture();
  return {
    cases: Object.fromEntries(Object.entries(fixture.cases).map(([name, item]) => {
      if (!/^(probe|budget|answer)-/.test(name)) {
        throw new Error(`case ${name}: name must start with probe- / budget- / answer-`);
      }
      // The face the entry produces (readinessFor is the same fold with the budget attached); the answer tail flattens it.
      const face = readinessFace(layerMap(item), { needs: item.needs, degraded: item.degraded, budget: item.budget });
      return [name, {
        ...item,
        rust: item.rust === undefined ? null : item.rust,
        face,
        // Cases without a freshen window are the query tail (budget null); the ingest cases carry theirs.
        answer: ingestAnswer(item, face)
      }];
    })),
    tsSource: { sources: TS_SOURCE, sha256: sourceHash() }
  };
};

describe('IDXRECON-17 ready/partial/answer contract fixture', () => {
  it('stores the TS contract answers (pnpm run query:fixture:seed)', () => {
    const rows = computeRows();
    if (process.env.QUERY_SEED === '1') {
      fs.writeFileSync(CASES_PATH, `${JSON.stringify(rows, null, 1)}\n`);
    }
    const stored = readFixture();
    expect(Object.keys(rows.cases).length).toBeGreaterThanOrEqual(12);
    for (const [name, item] of Object.entries(stored.cases)) {
      expect(item.face, `${name}: reseed with pnpm run query:fixture:seed`).toEqual(rows.cases[name]?.face);
      expect(item.answer, name).toEqual(rows.cases[name]?.answer);
      // The probe cases assert the real `readinessFor` entry, not only the shared fold.
      if (name.startsWith('probe-') && item.degraded === null) {
        expect(readinessForWith(item), `${name}: PythonClassIndex.readinessFor`).toEqual(item.face);
      }
    }
    expect(stored.tsSource?.sources).toEqual(TS_SOURCE);
    expect(stored.tsSource?.sha256, 'the TS contract moved: reseed, then rerun the cargo contract test').toBe(rows.tsSource?.sha256);
    // Table sanity: the (state, missing) split the contract takes on these inputs.
    const table = Object.fromEntries(Object.entries(stored.cases).map(([name, item]) => [name,
      `${item.face?.state}:${item.face?.missing.join(',')}`]));
    expect({ ...table }).toEqual({
      'probe-cold-start': 'partial:python-index,composition-roots',
      'probe-scan-only-missing': 'partial:python-index',
      'probe-roots-only-missing': 'partial:composition-roots',
      'probe-ready': 'ready:',
      'probe-needs-roots-only': 'ready:',
      'probe-needs-scan-only': 'partial:python-index',
      'probe-stale-snapshot-ready': 'ready:',
      'probe-cancelled-not-searched': 'partial:python-index,composition-roots',
      'probe-degraded-service-absent': 'degraded:',
      'answer-cancelled': 'partial:python-index,composition-roots',
      'answer-roots-timeout': 'partial:composition-roots',
      'answer-scan-timeout': 'partial:python-index',
      'answer-static-only-scan-missing': 'partial:python-index',
      'answer-ready': 'ready:',
      'budget-ingest-leftover': 'partial:python-index',
      'budget-ingest-settled': 'ready:'
    });
  });

  it('fills the real request-entry freshen budget from hoverBudget / index_queue', () => {
    const stored = readFixture();
    const cases = Object.values(stored.cases).filter(item => item.budget !== null);
    expect(cases.length).toBeGreaterThanOrEqual(2);
    for (const item of cases) {
      expect(item.budget).toEqual(interactiveIndexFreshenBudget());
    }
  });
});
