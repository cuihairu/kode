/**
 * IDXRECON-18: the L4 derivation input fingerprint, one definition for both
 * index tracks.
 *
 * The Rust twin lives in `crates/kode-server/src/roots_fingerprint.rs`: same
 * function, same byte face, same serialization. The shared fixture
 * `tests/fixtures/roots-fingerprint/cases.json` is seeded by
 * `tests/rootsFingerprintParity.test.ts` and checked by
 * `crates/kode-server/tests/roots_fingerprint_parity.rs`, so the two
 * implementations cannot drift apart silently.
 *
 * - Content hash: FNV-1a 64 with the byte length folded in via
 *   `hash ^ (len << 32)` -- the formula a peer track's ParseCache used to key
 *   (VFS-011), adopted here verbatim so both tracks derive the same number for
 *   the same bytes instead of each inventing its own.
 * - Text is hashed as its UTF-8 bytes: JS strings may contain lone surrogates,
 *   which `Buffer.from` replaces with U+FFFD; Rust input is valid UTF-8, where
 *   U+FFFD is the same three bytes -- both tracks agree on every real file.
 * - Values are shown as fixed-width lowercase hex (64-bit values do not fit a
 *   JS number, and a decimal string round trip would lose precision).
 * - Input fingerprint: the byte stream `token U+0001` followed by every
 *   derivation input in ascending path order, one row each as
 *   `path U+0000 hash U+0001` (paths may contain '\n', so rows are separated
 *   by U+0001 instead), hashed once with the content hash.
 *
 * "Fingerprint unchanged = zero recomputation" holds on both tracks: a file
 * whose content hash is unchanged is never re-read off disk, and the TS
 * composition-root derivation only re-derives when this fingerprint moves.
 *
 * Note on the TS composition roots: this fingerprint is recorded at each
 * landing (bridge token + metadata hashes) and only a stale snapshot is judged
 * against it; in the no-assignment .py storm below the snapshot stays fresh,
 * so no stale judgement runs and the reuse it counts is the fresh path.
 */

/**
 * 64-bit state as `[hi, lo]` 32-bit halves. The extension TS target is ES2019
 * (no BigInt literals), so the product `state * 0x100000001b3 mod 2^64` goes
 * through `BigInt()` constructor calls; the low 32 bits are then read with a
 * modulo, not a mask operator.
 */
const MOD64 = BigInt(2) ** BigInt(64);
const MOD32 = BigInt(2) ** BigInt(32);
const PRIME = BigInt(0x100000001b3);

/** FNV-1a 64 with the length fold (`hash ^ (len << 32)`) -- the shared content hash of one input. */
export function fnv1a64Bytes(bytes: Uint8Array): [number, number] {
  let state = BigInt(0xcbf29ce4) * MOD32 + BigInt(0x84222325);
  for (let index = 0; index < bytes.length; index++) {
    state = ((state ^ BigInt(bytes[index] as number)) * PRIME) % MOD64;
  }
  state = (state ^ (BigInt(bytes.length) * MOD32)) % MOD64;
  return [Number(state / MOD32), Number(state % MOD32)];
}

/** Content hash of one derivation input as a UTF-8 byte face. */
export function contentFingerprint(text: string): [number, number] {
  return fnv1a64Bytes(Buffer.from(text, 'utf8'));
}

const pad = (word: number): string => Math.floor(word).toString(16).padStart(8, '0');

/** Fixed-width lowercase hex (16 chars) of a 64-bit `[hi, lo]` value. */
export function hex64(value: [number, number]): string {
  return `${pad(value[0])}${pad(value[1])}`;
}

/** Content hash in the display form both tracks record. */
export function metadataFileHash(text: string): string {
  return hex64(contentFingerprint(text));
}

/**
 * L4 input fingerprint: the bridge token plus every `(path, content hash)`
 * pair, sorted by path and hashed as one byte stream (see the module header
 * for the row encoding).
 */
export function rootsInputFingerprint(
  assignmentsToken: string,
  inputs: ReadonlyArray<readonly [string, string]>
): string {
  const rows = [...inputs].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [encoder.encode(assignmentsToken), encoder.encode('\u0001')];
  for (const [file, hash] of rows) {
    parts.push(encoder.encode(file), encoder.encode('\u0000'), encoder.encode(hash), encoder.encode('\u0001'));
  }
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const all = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    all.set(part, offset);
    offset += part.length;
  }
  return hex64(fnv1a64Bytes(all));
}

/**
 * L4 input fingerprint of the version graph from its parts: the assignment
 * bridge token plus a content-hash row per metadata input. Both tracks feed
 * their own state into this one definition (IDXRECON-20).
 */
export function versionGraphFingerprint(
  assignmentRows: ReadonlyArray<readonly [string, string]>,
  metadataHashes: ReadonlyArray<readonly [string, string]>
): string {
  const token = assignmentRows
    .map(([file, item]) => `${file}#${item}`)
    .sort()
    .join('|');
  return rootsInputFingerprint(token, metadataHashes);
}

/** IDXRECON-20: the version graph as data -- the same shape on both tracks. */
export interface VersionGraphSnapshot {
  l1: number;
  l2: { classes: number; bases: number; methods: number };
  l3: { version: number; misses: number };
  l4: { version: number; fingerprint: string; state: 'absent' | 'stale' | 'fresh' };
  l5: 'n/a';
}

const VERSION_GRAPH_KEYS = ['l1', 'l2', 'l3', 'l4', 'l5'] as const;
const LAYER_KEYS: Record<string, readonly string[]> = {
  l2: ['classes', 'bases', 'methods'],
  l3: ['version', 'misses'],
  l4: ['version', 'fingerprint', 'state']
};

/**
 * IDXRECON-20 drift check: the layer keys of a snapshot, or the reason it is
 * not the shared shape. `undefined` at the top = a snapshot with no layers.
 */
export function versionGraphShape(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) { return ['<not an object>']; }
  const record = value as Record<string, unknown>;
  const problems: string[] = [];
  const keys = Object.keys(record).sort();
  const expectedKeys = [...VERSION_GRAPH_KEYS].sort();
  if (keys.join(',') !== expectedKeys.join(',')) {
    problems.push(`layers [${keys.join(',')}] (expected [${expectedKeys.join(',')}])`);
  }
  if (typeof record.l1 !== 'number') { problems.push('l1'); }
  if (record.l5 !== 'n/a') { problems.push('l5'); }
  for (const layer of ['l2', 'l3', 'l4']) {
    const inner = record[layer];
    if (typeof inner !== 'object' || inner === null) {
      problems.push(layer);
      continue;
    }
    const innerRecord = inner as Record<string, unknown>;
    const innerKeys = Object.keys(innerRecord).sort();
    if (innerKeys.join(',') !== [...LAYER_KEYS[layer]].sort().join(',')) {
      problems.push(`${layer} [${innerKeys.join(',')}]`);
    }
    if (layer !== 'l4') {
      for (const [key, field] of Object.entries(innerRecord)) {
        if (typeof field !== 'number' || !Number.isFinite(field)) { problems.push(`${layer}.${key}`); }
      }
    } else {
      if (typeof innerRecord.version !== 'number') { problems.push('l4.version'); }
      if (typeof innerRecord.fingerprint !== 'string' || !/^([0-9a-f]{16}|none)$/.test(innerRecord.fingerprint)) {
        problems.push('l4.fingerprint');
      }
    }
  }
  const l4 = record.l4 as { state?: unknown } | undefined;
  if (l4 && l4.state !== 'absent' && l4.state !== 'stale' && l4.state !== 'fresh') { problems.push('l4.state'); }
  return problems;
}

/** IDXRECON-20: one l4 fingerprint cell printed as a cross-track comparer row. */
export function versionGraphRow(track: string, snapshot: VersionGraphSnapshot | null | undefined): string {
  if (!snapshot) { return `${track}\t(none)`; }
  const g = snapshot;
  return [
    track,
    `L1 v${g.l1}`,
    `L2 v${g.l2.classes}/${g.l2.bases}/${g.l2.methods}`,
    `L3(v${g.l3.version},miss=${g.l3.misses})`,
    `L4(v${g.l4.version},fp=${g.l4.fingerprint},${g.l4.state})`,
    `L5 ${g.l5}`
  ].join('\t');
}
