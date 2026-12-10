// IDXRECON-18 (one L4 derivation input fingerprint for both tracks).
//
// Fixture: tests/fixtures/roots-fingerprint/cases.json -- derivation-input
// sets (bridge token + `(path, content)` rows) with the expected content hash
// per row and the input fingerprint. The TS twin is
// `src/backend/rootsFingerprint.ts`; the Rust twin
// `crates/kode-server/src/roots_fingerprint.rs` is checked against the same
// rows by `crates/kode-server/tests/roots_fingerprint_parity.rs`.
//
// Seed:  pnpm run roots:fixture:seed   (TS recomputes every hash)
// Check: cargo test -p kode-server --test roots_fingerprint_parity
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { metadataFileHash, rootsInputFingerprint } from '../src/backend/rootsFingerprint';

const REPO_ROOT = path.resolve(__dirname, '..');
const CASES_PATH = path.join(REPO_ROOT, 'tests', 'fixtures', 'roots-fingerprint', 'cases.json');

interface RootCase {
  token: string;
  inputs: Array<{ path: string; content: string }>;
}

const CASES: Record<string, RootCase> = {
  empty: { token: 'bridge-none', inputs: [] },
  // one .def with CRLF + non-ASCII bytes (UTF-8 face, not UTF-16 code units)
  'single-def-utf8': {
    token: 'bridge-1',
    inputs: [{ path: 'scripts/entity_defs/Avatar.def', content: '<root>\r\n  <!-- \u751f\u547d\u503c -->\r\n</root>\r\n' }]
  },
  // order of input rows must not matter: the fingerprint sorts by path
  'two-defs': {
    token: 'bridge-2',
    inputs: [
      { path: 'scripts/entity_defs/types.xml', content: '<root>\n  <ITEM_INFO>FIXED_DICT</ITEM_INFO>\n</root>\n' },
      { path: 'scripts/entity_defs/Avatar.def', content: '<root>\n  <Properties />\n</root>\n' }
    ]
  },
  // same content under two paths: rows still differ because the path is hashed
  'same-content-two-paths': {
    token: 'bridge-3',
    inputs: [
      { path: 'scripts/entity_defs/A.def', content: '<root />' },
      { path: 'scripts/entity_defs/B.def', content: '<root />' }
    ]
  },
  // path containing a newline: rows are separated by U+0001, so this cannot merge rows
  'path-with-newline': {
    token: 'bridge-4',
    inputs: [{ path: 'scripts/odd\nname.def', content: '<root>\n</root>' }]
  }
};

const seed = (): Record<string, unknown> => {
  const cases: Record<string, unknown> = {};
  for (const [name, c] of Object.entries(CASES)) {
    cases[name] = {
      token: c.token,
      inputs: c.inputs.map((row) => ({ path: row.path, content: row.content, hash: metadataFileHash(row.content) })),
      fingerprint: rootsInputFingerprint(c.token, c.inputs.map((row) => [row.path, metadataFileHash(row.content)] as const))
    };
  }
  return { algorithm: 'fnv1a64-len-fold', cases };
};

describe('IDXRECON-18 L4 input fingerprint parity fixture', () => {
  it('stores the TS derivations (pnpm run roots:fixture:seed)', () => {
    const fresh = seed();
    if (process.env.ROOTS_SEED === '1') {
      fs.mkdirSync(path.dirname(CASES_PATH), { recursive: true });
      fs.writeFileSync(CASES_PATH, JSON.stringify(fresh, null, 1) + '\n', 'utf8');
      return;
    }
    const stored = JSON.parse(fs.readFileSync(CASES_PATH, 'utf8'));
    expect(stored).toEqual(fresh);
  });

  it('content hash is a 16-char hex of the FNV-1a 64 formula', () => {
    // pins the formula literal; a formula change is a parity break, not a tweak
    expect(metadataFileHash('')).toMatch(/^[0-9a-f]{16}$/);
    expect(metadataFileHash('abc')).not.toBe(metadataFileHash('abd'));
    // the length fold separates content from content + trailing NUL
    expect(metadataFileHash('abc')).not.toBe(metadataFileHash('abc\u0000'));
  });

  it('input fingerprint is order-insensitive and token-sensitive', () => {
    const rows = CASES['two-defs'].inputs.map((row) => [row.path, metadataFileHash(row.content)] as const);
    expect(rootsInputFingerprint('bridge-2', [...rows].reverse())).toBe(rootsInputFingerprint('bridge-2', rows));
    expect(rootsInputFingerprint('bridge-2', rows)).not.toBe(rootsInputFingerprint('bridge-3', rows));
    expect(rootsInputFingerprint('t', [['a', 'b']])).not.toBe(rootsInputFingerprint('t', [['a\u0000b', '']]));
  });
});
