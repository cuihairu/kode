// RUST-055: the single implementation rendering protocol TS types (shared by the script and the gate test, options are not duplicated).
// generate-protocol-types.mjs (writes to disk) and tests/protocolSchema.test.ts
// (byte reconciliation) both call this function; changing an option means changing it here only.
import { compile } from 'json-schema-to-typescript';

export async function renderProtocolTypes(schema) {
  if (schema['x-kode-protocol-version'] === undefined) {
    throw new Error('schema 缺 x-kode-protocol-version 头;请用 dump-protocol-schema 再生');
  }
  const banner = [
    '/* eslint-disable */',
    '/**',
    ' * GENERATED FILE — DO NOT EDIT.',
    ' * 源:crates/kode-protocol/protocol.schema.json(kode-protocol wire DTO 单一真源)。',
    ` * 协议版本:${schema['x-kode-protocol-version']}`,
    ' * 再生:pnpm gen:protocol(schema 本身由 cargo run -q -p kode-protocol --bin dump-protocol-schema 再生)。',
    ' * 门禁:tests/protocolSchema.test.ts 三锁对账,漂移即红。',
    ' */'
  ].join('\n');
  return compile(schema, 'KodeProtocol', {
    bannerComment: banner,
    style: { singleQuote: true },
    additionalProperties: false
  });
}
