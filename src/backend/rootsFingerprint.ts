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
