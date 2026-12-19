#!/usr/bin/env node
// Fast, byte-equivalent VSIX packaging for this repo.
//
// Why this exists: `vsce package` collects files with glob('**') over the WHOLE
// repository and only then filters by .vscodeignore. On this checkout that is
// ~126k files (target/ alone is ~94k files, dist/ ~60MB of release VSIXes), and
// the scan alone costs 60-100s+ of wall time on a slow-IO box and is highly
// variance-prone (sometimes >10min) because of antivirus / hard-link churn. The
// packaged result is tiny (~1400 files / ~22MB) because target/, dist/, .git/,
// src/, tests/, crates/ ... are ALL ignored anyway.
//
// This script reproduces vsce's EXACT collection semantics (same glob version,
// same minimatch version + options, same default ignore list, same directory
// `/**` expansion, same negate handling) to compute the wanted file list, but
// PRUNES wholesale-ignored top-level directory subtrees at the glob stage so
// they are never traversed at all. PRUNE is derived dynamically from
// .vscodeignore and is skipped for any directory that a `!negate` pattern could
// reach into (e.g. out/ is `out/**`-ignored but `!out/extension.js` resurrects
// files, so out/ is never pruned). The selected files are copied into a private
// temp staging dir, and vsce itself then does the real pack() from there —
// producing the same VSIX it would have produced from the repo root.
//
// The one deliberate difference vs `vsce package`: vsce.pack() does not fire
// `vscode:prepublish`, so this script runs the build step first (compile +
// bundle), unless --skip-build is passed (use it when out/ is already fresh).

import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');

// Resolve glob + minimatch + vsce's own package.js through vsce, so we use the
// exact same dependency versions vsce links against (do NOT resolve from REPO).
const vsceMain = createRequire(import.meta.url).resolve('@vscode/vsce');
const vsceRequire = createRequire(vsceMain);
const vsceOutDir = path.dirname(vsceMain); // .../@vscode/vsce/out
const { glob } = vsceRequire('glob');
const minimatchMod = vsceRequire('minimatch');
const minimatch = minimatchMod.minimatch ?? minimatchMod.default ?? minimatchMod;
const vsce = vsceRequire(path.join(vsceOutDir, 'package.js'));

// Copied verbatim from @vscode/vsce/out/package.js `defaultIgnore`.
const DEFAULT_IGNORE = [
  '.vscodeignore', 'package-lock.json', 'npm-debug.log', 'yarn.lock',
  'yarn-error.log', 'npm-shrinkwrap.json', '.editorconfig', '.npmrc', '.yarnrc',
  '.gitattributes', '*.todo', 'tslint.yaml', '.eslintrc*', '.babelrc*',
  '.prettierrc*', '.cz-config.js', '.commitlintrc*', 'webpack.config.js',
  'ISSUE_TEMPLATE.md', 'CONTRIBUTING.md', 'PULL_REQUEST_TEMPLATE.md',
  'CODE_OF_CONDUCT.md', '.github', '.travis.yml', 'appveyor.yml', '**/.git',
  '**/.git/**', '**/*.vsix', '**/.DS_Store', '**/*.vsixmanifest',
  '**/.vscode-test/**', '**/.vscode-test-web/**',
];

const MINIMATCH_OPTS = { dot: true }; // verbatim from vsce `MinimatchOptions`

function parseArgs(argv) {
  const opts = { skipBuild: false, out: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--skip-build') { opts.skipBuild = true; }
    else if (a === '-o' || a === '--out') { opts.out = argv[++i]; }
    else if (a.startsWith('--out=')) { opts.out = a.slice('--out='.length); }
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node scripts/pack-vsix.mjs [--skip-build] [-o <file.vsix>]');
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

// Parse .vscodeignore into the final { ignore, negate } sets, EXACTLY like vsce
// (package.js lines ~1245-1277): trim, drop blanks/comments, expand bare folder
// names to `/**`, prepend the default ignore list, append the forced-include
// negations for package.json/README.md.
function buildIgnoreSets(cwd) {
  let raw = '';
  try {
    raw = fs.readFileSync(path.join(cwd, '.vscodeignore'), 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') { throw err; }
  }
  const parsed = raw
    .split(/[\n\r]/)
    .map((s) => s.trim())
    .filter((s) => !!s)
    .filter((i) => !/^\s*#/.test(i));
  const expanded = [
    ...parsed,
    ...parsed
      .filter((i) => !/(^|\/)[^/]*\*[^/]*$/.test(i))
      .map((i) => (/\/$/.test(i) ? `${i}**` : `${i}/**`)),
  ];
  const notIgnored = ['!package.json', '!README.md'];
  const combined = [...DEFAULT_IGNORE, ...expanded, ...notIgnored];
  return {
    ignore: combined.filter((e) => !/^\s*!/.test(e)),
    negate: combined.filter((e) => /^\s*!/.test(e)),
  };
}

// Derive the top-level directory subtrees that are (a) fully ignored and (b) not
// reachable by any negate pattern, so the glob can skip them entirely. This is
// purely a performance optimisation: a wrong "prune" (dropping a wanted file) is
// prevented by the negate-reachability guard; a missed prune only costs speed.
function computePruneGlobs(cwd, { ignore, negate }) {
  let entries;
  try {
    entries = fs.readdirSync(cwd, { withFileTypes: true });
  } catch {
    return [];
  }
  const negatePatterns = negate.map((e) => e.slice(1));
  const prune = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) { continue; }
    const d = entry.name;

    // Does some ignore pattern cover the WHOLE subtree rooted at d?
    const subtreeIgnored = ignore.some((p) =>
      p === d || p === `${d}/` ||
      minimatch(d, p, MINIMATCH_OPTS) ||
      minimatch(`${d}/__probe__/__probe__`, p, MINIMATCH_OPTS),
    );
    if (!subtreeIgnored) { continue; }

    // Would any negate pattern re-include a file somewhere under d?
    const negThreatens = negatePatterns.some((pat) => {
      if (!pat.includes('/')) { return false; } // no-slash negate only matches root entries
      return pat.startsWith(`${d}/`) || minimatch(`${d}/__probe__`, pat, MINIMATCH_OPTS);
    });
    if (negThreatens) { continue; }

    prune.push(`${d}/**`);
  }
  return prune;
}

// Reproduce vsce collectFiles() -> final list of '/'-separated relative paths.
async function collectPackagedFiles(cwd) {
  const sets = buildIgnoreSets(cwd);
  const pruneGlobs = computePruneGlobs(cwd, sets);

  const globbed = await glob('**', {
    cwd,
    nodir: true,
    follow: false,
    dot: true,
    ignore: ['node_modules/**', ...pruneGlobs],
  });
  let files = globbed
    .map((f) => path.relative(cwd, path.join(cwd, f)))
    .map((f) => f.replace(/\\/g, '/'));
  files = files.filter((f) => !/\r$/m.test(f));

  return files.filter(
    (f) =>
      !sets.ignore.some((i) => minimatch(f, i, MINIMATCH_OPTS)) ||
      sets.negate.some((i) => minimatch(f, i.substr(1), MINIMATCH_OPTS)),
  );
}

function rmrf(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  const outFile = path.resolve(
    REPO,
    opts.out ?? `${manifest.name}-${manifest.version}.vsix`,
  );

  if (!opts.skipBuild) {
    console.log('[pack] building (compile + bundle) ...');
    execSync('pnpm run compile && pnpm run bundle', { cwd: REPO, stdio: 'inherit' });
  } else {
    console.log('[pack] --skip-build: using existing out/ bundle');
  }

  const started = Date.now();
  console.log('[pack] collecting packaged file list (pruned, vsce-equivalent) ...');
  const files = await collectPackagedFiles(REPO);
  console.log(`[pack] ${files.length} files selected in ${Date.now() - started}ms`);

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-vsix-stage-'));
  try {
    for (const rel of files) {
      const src = path.resolve(REPO, rel);
      const dst = path.join(stage, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    console.log(`[pack] staged into ${stage}; running vsce pack() ...`);

    const res = await vsce.pack({ cwd: stage, dependencies: false, packagePath: outFile });
    const sizeMb = (fs.statSync(outFile).size / 1048576).toFixed(1);
    console.log(`[pack] DONE ${res.packagePath} (${res.files.length} files, ${sizeMb} MB)`);
  } finally {
    rmrf(stage);
  }
}

main().catch((err) => {
  console.error('[pack] FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
