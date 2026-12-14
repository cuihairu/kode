#!/usr/bin/env node
// IDXRECON-20: one command prints the TS / Rust version graph side by side.
//
//   pnpm run version:graph:contrast            (builds the kode-server debug binary if missing)
//   KODE_SERVER_BIN=/path/to/kode-server pnpm run version:graph:contrast
//   pnpm run version:graph:contrast -- --json  (both raw snapshots for tooling)
//
// TS face: PythonClassIndex.versionGraphState() (the data behind getVersionGraph).
// Rust face: a real kode-server over LSP stdio, "$/kode/versionGraph" after initialize.
// Both are fed through the shared definition (src/backend/rootsFingerprint.ts). Exit
// 1 when any cell differs, or when either track has no snapshot -- a face that did
// not run is never reported as a match.
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import Module from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Node spawnSync output of scripts/build-kode-core.mjs -> the binary's last stderr line. */
export function binaryFromDiscoveryLine(output) {
  const lines = String(output ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (/^(\/|[A-Za-z]:\\)/.test(line) && /kode-server(\.exe)?$/.test(line)) { return line; }
  }
  return '';
}

export function discoverBinary() {
  if (process.env.KODE_SERVER_BIN) { return process.env.KODE_SERVER_BIN; }
  const exe = process.platform === 'win32' ? 'kode-server.exe' : 'kode-server';
  // A binary older than any crate source has no $/kode/versionGraph yet: treat it as absent.
  const newestSource = (dir) => Math.max(0, ...fs.readdirSync(dir, { recursive: true })
    .filter((name) => /\.rs$/.test(name) && !String(name).includes(`${path.sep}target${path.sep}`))
    .map((name) => fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0));
  const sources = path.join(REPO_ROOT, 'crates');
  const newest = fs.existsSync(sources) ? newestSource(sources) : 0;
  for (const profile of ['debug', 'release']) {
    const candidate = path.join(REPO_ROOT, 'target', profile, exe);
    if (fs.existsSync(candidate) && fs.statSync(candidate).mtimeMs >= newest) { return candidate; }
    if (fs.existsSync(candidate) && process.env.VERSION_GRAPH_DEBUG) {
      console.error(`stale binary ${candidate} (older than crates/): rebuilding`);
    }
  }
  const built = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-kode-core.mjs')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: process.env
  });
  const discovered = binaryFromDiscoveryLine(`${built.stdout ?? ''}\n${built.stderr ?? ''}`);
  if (!discovered && process.env.VERSION_GRAPH_DEBUG) {
    console.error(`build-kode-core: status=${built.status} ${(built.stderr ?? '').slice(-400)}`);
  }
  return discovered;
}

/** Cell map of a raw snapshot (Rust reply or a TS state object), nested objects flattened. */
export function flattenState(state) {
  const flat = (value, prefix = '') => {
    if (typeof value !== 'object' || value === null) { return { [prefix]: value }; }
    const out = {};
    for (const [key, inner] of Object.entries(value)) { Object.assign(out, flat(inner, prefix ? `${prefix}.${key}` : key)); }
    return out;
  };
  return flat(state);
}

/** TS face: the live index state; problems name any deviation from the shared shape. */
export function tsSnapshot(shared, index) {
  const snapshot = index.versionGraphState();
  return { snapshot, cells: flattenState(snapshot), problems: shared.versionGraphShape(snapshot) };
}

const attributionKeys = {
  ingestSignature: 'ingest.signature',
  ingestBodyOnly: 'ingest.bodyOnly',
  ingestIdentical: 'ingest.identical',
  ingestRemoved: 'ingest.removed',
  generationBumps: 'generationBumps',
  bodyOnlySkips: 'bodyOnlySkips'
};

/** stderr attribution lines of the Rust legs (index counters the L4 face reuses). */
export function readRustAttribution(stderr) {
  const out = {};
  for (const line of String(stderr ?? '').split('\n')) {
    if (!line.includes('IDXRECON-20 rust:')) { continue; }
    for (const pair of line.split('IDXRECON-20 rust:')[1].trim().split(/\s+/)) {
      const [key, value] = pair.split('=');
      if (key && /^\d+$/.test(value ?? '')) { out[key] = value; }
    }
  }
  return out;
}

// Capability the TS side gates on: only a server that announces the version graph
// schema is queried (RUST-075-W serve track), so a stale binary is named, not guessed.
export const VERSION_GRAPH_CAPABILITY = 'kode/versionGraph';
export const VERSION_GRAPH_SCHEMA = 'idxrecon-20';

const frame = (message) => {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
};

/** Rust face: a real kode-server stdio session; answers with the parsed snapshot or a named failure. */
export function requestRustSnapshot(binary, workspaceDir, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = Buffer.alloc(0);
    let stderr = '';
    let nextId = 1;
    const pending = new Map();
    let settled = false;
    const finish = (answer) => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolve(answer);
    };
    const timer = setTimeout(() => finish({ snapshot: null, problems: ['timeout'], attribution: readRustAttribution(stderr), raw: null }), timeoutMs);
    child.on('error', (error) => finish({ snapshot: null, problems: [`spawn: ${error.message}`], attribution: {}, raw: null }));
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.stdout.on('data', (chunk) => {
      stdout = Buffer.concat([stdout, chunk]);
      for (;;) {
        const headerEnd = stdout.indexOf('\r\n\r\n');
        if (headerEnd < 0) { return; }
        const match = /Content-Length:\s*(\d+)/i.exec(stdout.subarray(0, headerEnd).toString());
        if (!match) { stdout = stdout.subarray(headerEnd + 4); continue; }
        const length = Number(match[1]);
        if (stdout.length < headerEnd + 4 + length) { return; }
        const body = JSON.parse(stdout.subarray(headerEnd + 4, headerEnd + 4 + length).toString());
        stdout = stdout.subarray(headerEnd + 4 + length);
        const waiter = pending.get(body.id);
        if (!waiter) { continue; }
        if (body.error) {
          finish({ snapshot: null, problems: [`${waiter.method}: ${body.error.message}`], attribution: readRustAttribution(stderr), raw: body });
          return;
        }
        try { waiter.onResult(body.result); } catch (error) { finish({ snapshot: null, problems: [error.message], attribution: {}, raw: body.result }); return; }
      }
    });
    const call = (method, params, onResult) => {
      const id = nextId++;
      pending.set(id, { method, onResult });
      child.stdin.write(frame({ jsonrpc: '2.0', id, method, params }));
    };
    call('initialize', {
      processId: process.pid,
      capabilities: {},
      workspaceFolders: [{ uri: `file://${workspaceDir}`, name: path.basename(workspaceDir) }]
    }, (initResult) => {
      const shared = initResult?.capabilities?.experimental?.[VERSION_GRAPH_CAPABILITY];
      if (!shared || shared.schema !== VERSION_GRAPH_SCHEMA) {
        finish({
          snapshot: null,
          problems: [`server does not announce ${VERSION_GRAPH_CAPABILITY}=${VERSION_GRAPH_SCHEMA}`],
          attribution: {},
          raw: initResult
        });
        return;
      }
      call('$/kode/versionGraph', {}, (result) => {
        // version_graph_report eprintln!s the attribution line *before* writing
        // the reply frame, but the stderr chunk can land a tick after the reply
        // on a loaded runner — freezing the capture (and killing the child) at
        // the reply instant observed an empty attribution in CI 49228183160.
        // Give the already-written line a short window to arrive; a binary
        // without the line still settles after the window, as before.
        const settle = () => finish({
          snapshot: result ? flattenState(result) : null,
          problems: result ? [] : ['empty reply'],
          attribution: readRustAttribution(stderr),
          raw: result
        });
        const attributionDeadline = Date.now() + 300;
        const pump = () => {
          if (stderr.includes('IDXRECON-20 rust:') || Date.now() >= attributionDeadline) {
            settle();
            return;
          }
          setTimeout(pump, 20);
        };
        pump();
      });
    });
  });
}

/** Cell-level diffs: `layer.field ts=<v> rust=<v>`, or the missing face named once. */
export function compareRows(ts, rust) {
  if (!rust) { return ['rust face did not answer']; }
  const problems = [];
  const keys = new Set([...Object.keys(ts.cells), ...Object.keys(rust)]);
  for (const key of [...keys].sort()) {
    const left = JSON.stringify(ts.cells[key]);
    const right = JSON.stringify(rust[key]);
    if (left !== right) { problems.push(`${key} ts=${left} rust=${right}`); }
  }
  return problems;
}

/** One track's table row from its cell map (track, L1, L2, L3, L4, L5). */
export function trackRow(track, cells) {
  if (!cells) { return `${track}\t(none)`; }
  const cell = (key) => cells[key];
  return [
    track,
    `L1 v${cell('l1')}`,
    `L2 v${cell('l2.classes')}/${cell('l2.bases')}/${cell('l2.methods')}`,
    `L3(v${cell('l3.version')},miss=${cell('l3.misses')})`,
    `L4(v${cell('l4.version')},fp=${cell('l4.fingerprint')},${cell('l4.state')})`,
    `L5 ${cell('l5')}`
  ].join('\t');
}

/** The comparison table: verdict line, one row per track, the Rust attribution counters. */
export function contrastTable(ts, rust, attribution = {}) {
  const mismatches = compareRows(ts, rust);
  const verdict = mismatches.length === 0 ? 'match' : `mismatch: ${mismatches.join('; ')}`;
  const lines = [verdict, trackRow('ts', ts.cells), rust ? trackRow('rust', rust) : 'rust\t(none)'];
  const attributed = Object.entries(attributionKeys)
    .filter(([label]) => attribution[label] !== undefined)
    .map(([label, name]) => `${name}=${attribution[label]}`);
  if (attributed.length) { lines.push(`rust counters\t${attributed.join('\t')}`); }
  return lines.join('\n');
}

/** Map a repo source path to the file the loader should load: itself, or its one-pass TS transpile. */
const loaderFile = (file) => (/\.(ts|tsx)$/.test(file) ? `${file}.contrast.cjs` : file);

/**
 * TS face compiled by the TypeScript compiler CLI (transpile-only, the same
 * emit as the extension build) into the repo-local cache `.cache/contrast-ts`,
 * loaded by a Node sync-hook resolver: `vscode` -> the test stub, inside .ts
 * files any module specifier -> its transpile. If the hooks or the one-pass
 * transpile are unavailable, the run fails with the reason instead of guessing.
 */
async function loadTsFace() {
  const { createRequire, registerHooks, syncBuiltinESMExports, stripTypeScriptTypes } = await import('node:module');
  const { pathToFileURL, fileURLToPath } = await import('node:url');
  if (typeof registerHooks !== 'function' || typeof stripTypeScriptTypes !== 'function') {
    throw new Error(`node ${process.version} lacks module.registerHooks / stripTypeScriptTypes`);
  }
  const outDir = path.join(REPO_ROOT, '.cache', 'contrast-ts');
  fs.rmSync(outDir, { recursive: true, force: true });
  const tsc = spawnSync(process.execPath, [
    path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
    '--outDir', outDir,
    '--module', 'commonjs',
    '--target', 'es2020',
    '--moduleResolution', 'node',
    '--esModuleInterop',
    '--skipLibCheck',
    '--resolveJsonModule',
    '--baseUrl', REPO_ROOT,
    '--rootDir', REPO_ROOT,
    '--allowJs',
    path.join(REPO_ROOT, 'tests', 'helpers', 'vscodeStub.ts'),
    path.join(REPO_ROOT, 'src', 'backend', 'pythonClassIndex.ts'),
    ...fs.readdirSync(path.join(REPO_ROOT, 'tests', 'fake-vscode')).filter((name) => name.endsWith('.ts'))
      .map((name) => path.join(REPO_ROOT, 'tests', 'fake-vscode', name))
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 240000, maxBuffer: 64 * 1024 * 1024 });
  const indexJs = path.join(outDir, 'src', 'backend', 'pythonClassIndex.js');
  if (process.env.VERSION_GRAPH_DEBUG) {
    console.error('outDir', outDir, tsc.stdout, tsc.stderr);
    console.error(tsc.stderr.split('\n').filter((line) => /TS[0-9]/.test(line)).slice(0, 3).join('\n'));
  }
  if (!fs.existsSync(indexJs)) {
    throw new Error(`tsc emitted no ${indexJs}: ${tsc.stderr.slice(0, 400)}`);
  }
  const stub = path.join(outDir, 'tests', 'helpers', 'vscodeStub.js');
  const toRepo = (file) => path.join(REPO_ROOT, path.relative(outDir, file));
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'vscode') { return { url: pathToFileURL(stub).href, format: 'commonjs', shortCircuit: true }; }
      const parentFile = context.parentURL?.startsWith('file:') ? fileURLToPath(context.parentURL) : '';
      const inEmit = parentFile.startsWith(outDir) && /\.(js|json)$/.test(parentFile);
      const repoTarget = /^\.\.?\//.test(specifier) ? path.resolve(path.dirname(inEmit ? toRepo(parentFile) : parentFile), specifier) : '';
      // Host data files live only in the repo; everything else inside the emit stays there.
      if (repoTarget && fs.existsSync(repoTarget) && /\.(cjs|json)$/.test(repoTarget)) {
        return { url: pathToFileURL(loaderFile(repoTarget)).href, format: path.extname(repoTarget) === '.json' ? 'json' : 'commonjs', shortCircuit: true };
      }
      if (inEmit && !specifier.startsWith('node:') && !/^\.\.?\//.test(specifier) && !Module.isBuiltin(specifier)) {
        return { url: pathToFileURL(repoRequire.resolve(specifier)).href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith('file:') || !url.endsWith('.contrast.cjs')) { return nextLoad(url, context); }
      const repoFile = fileURLToPath(url).slice(0, -'.contrast.cjs'.length);
      const source = stripTypeScriptTypes(fs.readFileSync(repoFile, 'utf8'), { mode: 'transform' });
      return { format: 'commonjs', source, shortCircuit: true };
    }
  });
  const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
  const realLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'vscode') { return createRequire(stub)(stub); }
    return realLoad.call(this, request, parent, isMain);
  };
  syncBuiltinESMExports();
  try {
    try {
      createRequire(indexJs).resolve(path.join(outDir, 'src', 'backend', 'rootsFingerprint.js'));
    } catch (error) {
      if (process.env.VERSION_GRAPH_DEBUG) { console.error('resolve shared failed', error.message); }
    }
    const shared = createRequire(indexJs)(path.join(outDir, 'src', 'backend', 'rootsFingerprint.js'));
    const loaded = createRequire(indexJs)(indexJs);
    return { shared, PythonClassIndex: loaded.PythonClassIndex };
  } finally {
    hooks.deregister();
    Module._load = realLoad;
    syncBuiltinESMExports();
    if (!process.env.VERSION_GRAPH_DEBUG) { fs.rmSync(outDir, { recursive: true, force: true }); }
  }
}

async function main() {
  let face;
  try {
    face = await loadTsFace();
  } catch (error) {
    console.error(`TS face could not load: ${error.message}`);
    if (process.env.VERSION_GRAPH_DEBUG) { console.error(error.stack); }
    process.exit(2);
  }
  const ts = tsSnapshot(face.shared, new face.PythonClassIndex());
  const binary = discoverBinary();
  const answer = binary
    ? await requestRustSnapshot(binary, process.cwd())
    : { snapshot: null, problems: ['kode-server binary not found'], attribution: {} };
  const rustCells = answer.snapshot;
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ts: ts.snapshot, rust: rustCells, attribution: answer.attribution }, null, 1));
  } else {
    console.log(contrastTable(ts, rustCells, answer.attribution));
  }
  for (const problem of answer.problems) { console.error(problem); }
  process.exit(compareRows(ts, rustCells).length === 0 ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
