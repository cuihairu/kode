// RUST-055: protocol schema single source of truth -- TS type generator (disk-writing entry point).
//
// Input = crates/kode-protocol/protocol.schema.json (exported by the Rust side via
// `cargo run -q -p kode-protocol --bin dump-protocol-schema`),
// output = src/generated/protocolTypes.ts (committed, do not edit by hand).
//
// Three-way lock chain: Rust types -> schema -> TS types; tests/protocolSchema.test.ts
// reconciles byte-for-byte level by level (always-run arm: TS regenerates from schema and diffs the committed
// file; cargo arm: Rust regenerates schema and diffs the committed file); any drift on either side turns red.
// The only implementation of the rendering options lives in protocol-schema-codegen.mjs (shared by this script and the tests).
//
// Usage: pnpm gen:protocol
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderProtocolTypes } from './protocol-schema-codegen.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const schemaPath = join(repoRoot, 'crates', 'kode-protocol', 'protocol.schema.json');
const outPath = join(repoRoot, 'src', 'generated', 'protocolTypes.ts');

const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
const ts = await renderProtocolTypes(schema);
writeFileSync(outPath, ts);
console.log(`wrote ${outPath} (${ts.length} bytes)`);
