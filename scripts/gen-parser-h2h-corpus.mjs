#!/usr/bin/env node
// "Large file / throughput" corpus generator for the parser-level head-to-head (docs/perf/2026-parser-head2head.md).
//
// Isomorphic to the synthetic large sample in docs/kode2/pr-005.md section bench (same gen_def text shape, to reconcile
// against PR-005's 2001 files / 10.5MB / 19.9MB/s figures):
//   N Def*.def files (P properties each) + 1 MEGA.def (M properties)
//
// Run: node scripts/gen-parser-h2h-corpus.mjs --out /tmp/kode-h2h/synth [--files 2000] [--props 64] [--mega 20000]
// Output is deterministic (file names/content fixed); the same arguments reproduce the same byte count on any machine.

import fs from 'node:fs';
import path from 'node:path';

const argValue = (name, fallback) => {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
};

const outDir = path.resolve(argValue('out', '/tmp/kode-h2h/synth'));
const copyFrom = argValue('unique-copy', null);
const fileCount = Number(argValue('files', '2000'));
const propCount = Number(argValue('props', '64'));
const megaProps = Number(argValue('mega', '20000'));

// Mode two: --unique-copy <src> copies an existing corpus, appending one unique header comment line to every .def/alias.xml.
// Purpose: real asset sets contain hundreds of byte-identical .def files, which make the TS side's parseDefDocument full-text cache
// (src/backend/defParser.ts:69) hit entirely, so the FULL/single-file measure no longer measures parsing cost. Uniquification only changes comments,
// not the parsed face (props/methods counts unchanged, checked on both sides by the SURFACE line).
if (copyFrom) {
  const src = path.resolve(copyFrom);
  const walk = (dir, rel) => {
    fs.mkdirSync(path.join(outDir, rel), { recursive: true });
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const from = path.join(dir, entry.name);
      const relPath = path.join(rel, entry.name);
      if (entry.isDirectory()) { walk(from, relPath); continue; }
      const unique = entry.name.endsWith('.def') || entry.name === 'alias.xml';
      const body = fs.readFileSync(from, 'utf8');
      const text = unique ? `<!-- h2h ${relPath.split(path.sep).join('/')} -->\n${body}` : body;
      fs.writeFileSync(path.join(outDir, relPath), text);
      copied += Buffer.byteLength(text, 'utf8');
    }
  };
  let copied = 0;
  fs.mkdirSync(outDir, { recursive: true });
  walk(src, '');
  console.log(`unique-copy src=${src} out=${outDir} bytes=${copied}`);
  process.exit(0);
}

// byte-identical in shape to crates/kode-parser/examples/bench_parse.rs::gen_def, but each file gets one unique
// header comment: the TS parseDefDocument has an 8-entry document cache keyed by "full text" (src/backend/defParser.ts:69),
// and N files with exactly identical content would degrade the TS side to cache hits, not measuring parsing cost. Real DEFs are all different;
// the header comment (real DEFs often have one too) only gives the corpus this property.
function genDef(props, id) {
  let s = `<!-- Def${id} -->\n<root>\n\t<Properties>\n`;
  for (let i = 0; i < props; i += 1) {
    s += `\t<p${i}>\n\t\t<Type> UINT32 </Type>\n\t\t<Flags> ALL_CLIENTS </Flags>\n\t</p${i}>\n`;
  }
  return `${s}\t</Properties>\n</root>\n`;
}

fs.mkdirSync(outDir, { recursive: true });
let bytes = 0;
const small = genDef(propCount, 0);
for (let i = 0; i < fileCount; i += 1) {
  const name = `Def${String(i).padStart(4, '0')}.def`;
  const body = i === 0 ? small : genDef(propCount, i);
  fs.writeFileSync(path.join(outDir, name), body);
  bytes += Buffer.byteLength(body, 'utf8');
}
const mega = genDef(megaProps, 'MEGA');
fs.writeFileSync(path.join(outDir, 'MEGA.def'), mega);
bytes += Buffer.byteLength(mega, 'utf8');

console.log(
  `generated dir=${outDir} files=${fileCount + 1} bytes=${bytes}`
  + ` (small=${fileCount}x${propCount}props mega=1x${megaProps}props)`
);
