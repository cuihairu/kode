// IDXRECON-16 (one L2 structural signature definition for both tracks).
//
// Fixture: tests/fixtures/l2-signature/cases.json -- before/after source per
// case. The TS L2 definition is the MRO signature gate inside
// `PythonClassIndex.commitParsedFile` (classes / bases / methods / imports).
// Here that real path runs for each pair: the index must keep exactly the state
// it reaches on the fresh `after`, and `.py` rows whose text differs must split
// by those faces into body-only vs signature (`tsVerdict`). `verdict` is the
// Rust judgement of the same bytes. The content fingerprints the rebuild cache
// keys on sit in `fnv`. The Rust twin
// (crates/kode-corpus/tests/l2_signature_parity.rs) reclassifies the same
// bytes with `kode_corpus::signature` and must give the same `verdict`.
//
// Seed:   pnpm run l2:fixture:seed   (TS recomputes tsVerdict + fnv, Rust `verdict` is left null)
// Check:  cargo test -p kode-corpus --test l2_signature_parity   (same bytes: Rust verdict == tsVerdict on .py rows)
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { PythonClassIndex } from '../src/backend/pythonClassIndex';
import { parsePythonFile } from '../src/backend/pythonParser';

const REPO_ROOT = path.resolve(__dirname, '..');
const CASES_PATH = path.join(REPO_ROOT, 'tests', 'fixtures', 'l2-signature', 'cases.json');
/** The TS L2 definition; its hash is pinned in the fixture so a gate move forces a reseed. */
const TS_GATE_SOURCE = 'src/backend/pythonClassIndex.ts';

type L2Verdict = 'identical' | 'body-only' | 'signature';

interface L2Case {
  file: string;
  before: string;
  after: string;
  /** Rust `kode_corpus::signature` verdict, written by the cargo parity test. */
  verdict: L2Verdict | null;
  /** FNV-1a 64 of the bytes, as decimal strings (64-bit values do not fit a JS number). */
  fnv: [string, string];
  /** TS verdict (`null` = non-.py body change, left to Rust). */
  tsVerdict: L2Verdict | 'changed';
}

interface L2Fixture {
  cases: Record<string, L2Case>;
  tsGate: { source: string; sha256: string } | null;
}

/**
 * Formula twin of the fingerprint the TS rebuild cache keys on (IDXRECON-08
 * metadata hashes, IDXRECON-18 cached parsing across tracks): FNV-1a 64 over the
 * UTF-8 bytes, then the byte length rotated into both halves and XORed in. Rust
 * computes it from its own code (`kode_vfs::parse_cache::content_fingerprint`) in
 * `crates/kode-corpus/tests/l2_signature_parity.rs`; neither side carries a
 * hand-kept magic value.
 */
const l2Fingerprint = (text: string): bigint => {
  const bytes = Buffer.from(text, 'utf8');
  const mask = (1n << 64n) - 1n;
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & mask;
  }
  const length = BigInt(bytes.length);
  return hash ^ ((((length >> 32n) | (length << 32n)) & 0xffffffffn) * 0x100000000n);
};

const parse = (file: string, text: string): ReturnType<typeof parsePythonFile> => parsePythonFile(text, file);

/**
 * Faces of one parsed file as `commitParsedFile` sees them (class key, bases,
 * method name -> line/character, imports). Compared here so both the index
 * result and the diffed faces have to agree on every pair.
 */
const faces = (parsed: ReturnType<typeof parsePythonFile>): Map<string, string> => {
  const out = new Map<string, string>();
  for (const cls of parsed.classes) {
    out.set(`class ${cls.filePath}::${cls.qualifiedName ?? cls.name}::${cls.startLine}`,
      JSON.stringify([cls.bases, [...cls.methods.entries()]]));
  }
  out.set('imports', JSON.stringify([...(parsed.imports ?? new Map<string, { module: string; symbol?: string }>()).entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))));
  return out;
};

const sameFaces = (before: ReturnType<typeof parsePythonFile>, after: ReturnType<typeof parsePythonFile>): boolean => {
  const left = faces(before);
  const right = faces(after);
  return left.size === right.size && [...left].every(([key, value]) => right.get(key) === value);
};

/** Replay one commit of `after` on top of a committed `before`; true = the file's content is still current. */
const commitKeepsFile = (file: string, before: string, after: string): boolean => {
  const index = new PythonClassIndex({} as never);
  // The commit path is private; this test is the TS half of the parity gate and has to drive the real one.
  const commit = (index as unknown as {
    commitParsedFile(filePath: string, parsed: ReturnType<typeof parsePythonFile>, version: number, parseMs: number): void;
  }).commitParsedFile.bind(index);
  commit(file, parse(file, before), 1, 0);
  commit(file, parse(file, after), 2, 0);
  const cache = (index as unknown as { fileCache: Map<string, { parsed: ReturnType<typeof parsePythonFile> }> }).fileCache;
  return JSON.stringify(cache.get(file)?.parsed) === JSON.stringify(parse(file, after));
};

/**
 * TS L2 verdict. `.py`: the index must keep exactly the state it reaches on
 * the fresh `after` (`identical` only when the text is unchanged); any other
 * outcome is judged by the four faces `commitParsedFile` diffs. `.def` /
 * entities.xml have no TS L2 hash: same-bytes is `identical`, anything else is
 * `changed` and the body/signature split is the Rust record track's judgement.
 */
const tsVerdict = (file: string, before: string, after: string): L2Verdict | 'unsynced' | 'changed' => {
  if (before === after) {
    return 'identical';
  }
  if (!file.endsWith('.py')) {
    return 'changed';
  }
  if (!commitKeepsFile(file, before, after)) {
    return 'unsynced';
  }
  return sameFaces(parse(file, before), parse(file, after)) ? 'body-only' : 'signature';
};

const gateHash = (): string =>
  // git eol conversion (CRLF on Windows checkout, LF on Linux CI) must not
  // read as "gate moved" — hash the content with line endings normalized.
  crypto.createHash('sha256')
    .update(fs.readFileSync(path.join(REPO_ROOT, TS_GATE_SOURCE), 'utf8').replace(/\r\n/g, '\n'))
    .digest('hex');

const readFixture = (): L2Fixture => JSON.parse(fs.readFileSync(CASES_PATH, 'utf8')) as L2Fixture;

/** Verdict rows the TS commit path gives this fixture build (no assertions: safe to reseed from). */
const computeRows = (): L2Fixture => {
  const fixture = readFixture();
  return {
    cases: Object.fromEntries(Object.entries(fixture.cases).map(([name, item]) => [name, {
      ...item,
      // the Rust judge's own column survives reseeds; only it fills it
      verdict: item.verdict === undefined ? null : item.verdict,
      tsVerdict: tsVerdict(item.file, item.before, item.after),
      fnv: [l2Fingerprint(item.before).toString(), l2Fingerprint(item.after).toString()] as [string, string],
    }])),
    // test-only fields: the Rust judge's verdict stays null until the cargo parity test fills its own row
    tsGate: { source: TS_GATE_SOURCE, sha256: gateHash() },
  };
};

describe('IDXRECON-16 L2 structural signature parity fixture', () => {
  it('stores the TS commit-path verdicts (pnpm run l2:fixture:seed)', () => {
    const rows = computeRows();
    if (process.env.L2_SEED === '1') {
      fs.writeFileSync(CASES_PATH, `${JSON.stringify(rows, null, 1)}\n`);
    }
    const stored = readFixture();
    expect(Object.keys(rows.cases).length).toBeGreaterThanOrEqual(10);
    for (const [name, item] of Object.entries(rows.cases)) {
      expect(stored.cases[name]?.tsVerdict, `${name}: reseed with pnpm run l2:fixture:seed`).toBe(item.tsVerdict);
      expect(stored.cases[name]?.fnv, name).toEqual(item.fnv);
    }
    expect(stored.tsGate?.source).toBe(TS_GATE_SOURCE);
    expect(stored.tsGate?.sha256, 'pythonClassIndex.ts moved: reseed, then rerun the cargo parity test').toBe(rows.tsGate?.sha256);
    // Table sanity: the exact body/signature split the gate takes on these inputs.
    const table = Object.fromEntries(Object.entries(stored.cases).map(([name, item]) => [name, item.tsVerdict]));
    expect(table).toEqual({
      'py-identical': 'identical',
      'py-body-write': 'body-only',
      'py-body-reorder-lines': 'signature',
      'py-method-insert': 'signature',
      'py-method-rename': 'signature',
      'py-base-change': 'signature',
      'py-import-change': 'signature',
      'py-two-classes-body': 'body-only',
      'py-two-classes-drop': 'signature',
      // `async def m` / `def m` put the method name at different columns on both parsers
      'py-async-flip': 'signature',
      'def-property-type': 'changed',
      'def-identical': 'identical',
      'def-whitespace': 'changed',
      'entities-add': 'changed',
    });
  });
});
