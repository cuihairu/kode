#!/usr/bin/env node
// Recalibrate the hook sourceLocation anchors in src/hooks.ts to the real call lines in the local engine source.
//
// Background: changes to the KBEngine engine source (entity.cpp etc.) shift the callback call lines, making
// tests/hooks.test.ts "KBEngine hooks vs engine source" red locally --
// this is not a kode defect, it is anchor drift relative to the engine tree. This script recomputes and writes back by
// "group per ref file -> take the real call lines in that file containing "hookname" -> match old lines to the nearest unused real line".
// Idempotent: a second run when already calibrated makes zero changes.
//
// Engine root resolution is the same as tests/helpers/engineRoot.ts:
//   the KBENGINE_ROOT environment variable, otherwise the sibling ../kbengine checkout;
//   KBENGINE_ROOT=off explicitly disables (nothing to calibrate without an engine, exit directly).
//
// Usage: node scripts/recalibrate-hook-anchors.mjs
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// ---- engine root resolution ----
function resolveEngineRoot() {
  if (process.env.KBENGINE_ROOT === 'off') {
    return null;
  }
  const candidates = [
    process.env.KBENGINE_ROOT,
    path.resolve(repoRoot, '..', 'kbengine')
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'kbe', 'src', 'lib', 'entitydef'))) {
      return c;
    }
  }
  return null;
}

const engineRoot = resolveEngineRoot();
if (!engineRoot) {
  console.log('no engine root (KBENGINE_ROOT=off or missing checkout); nothing to calibrate');
  process.exit(0);
}

// ---- read hooks.ts ----
const hooksPath = path.join(repoRoot, 'src', 'hooks.ts');
let src = fs.readFileSync(hooksPath, 'utf8');

const locRe = /sourceLocation:\s*['"]([^'"]+)['"]/g;
const nameRe = /(?:^|\n)\s*name:\s*['"](\w+)['"]/g;
const matches = [];
let m;
while ((m = locRe.exec(src))) {
  const before = src.slice(0, m.index);
  const nm = [...before.matchAll(nameRe)].pop();
  matches.push({ name: nm ? nm[1] : '?', raw: m[1], start: m.index, end: locRe.lastIndex });
}

const fileCache = new Map();
const linesOf = (rel) => {
  if (!fileCache.has(rel)) {
    fileCache.set(rel, fs.readFileSync(path.join(engineRoot, rel), 'utf8').split('\n'));
  }
  return fileCache.get(rel);
};

const edits = [];
const log = [];
for (const { name, raw, start, end } of matches) {
  const refs = raw.split(';').map((s) => s.trim());
  const byFile = new Map();
  for (const ref of refs) {
    const mm = /^(.+):(\d+)$/.exec(ref);
    if (!mm) continue;
    if (!byFile.has(mm[1])) byFile.set(mm[1], []);
    byFile.get(mm[1]).push(Number(mm[2]));
  }
  const newRefs = [];
  let changed = false;
  for (const [file, oldLines] of byFile) {
    const lines = linesOf(file);
    const trueLines = [];
    lines.forEach((ln, i) => { if (ln.includes('"' + name + '"')) trueLines.push(i + 1); });
    const used = new Set();
    for (const ol of oldLines) {
      let best = null;
      let bestD = Infinity;
      for (const tl of trueLines) {
        if (used.has(tl)) continue;
        const d = Math.abs(tl - ol);
        if (d < bestD) { bestD = d; best = tl; }
      }
      const chosen = best !== null ? best : ol;
      used.add(chosen);
      newRefs.push(`${file}:${chosen}`);
      if (chosen !== ol) {
        changed = true;
        log.push(`${name}\t${file}:${ol} -> ${file}:${chosen}`);
      }
    }
  }
  if (changed) edits.push({ start, end, newStr: newRefs.join('; ') });
}

if (edits.length === 0) {
  console.log('anchors already match engine tree (0 changes)');
  process.exit(0);
}

edits.sort((a, b) => b.start - a.start);
for (const e of edits) {
  src = src.slice(0, e.start) + `sourceLocation: '${e.newStr}'` + src.slice(e.end);
}
fs.writeFileSync(hooksPath, src, 'utf8');
console.log(`calibrated ${edits.length} sourceLocation(s):`);
for (const line of log) console.log('  ' + line);
