/*
 * bundle:webview build script (esbuild API flavour):
 * bundles src/webview/defCallChainViewer.ts into a single offline IIFE — no
 * code splitting, no CDN, no runtime dynamic loading; the offline package
 * works as is.
 *
 * mermaid uses the official small dist @mermaid-js/tiny (about half the full
 * build): no KaTeX/Mindmap/Architecture/ELK/lazy loading, flowchart layout
 * falls back to dagre — exactly the rendering face the call-chain graph needs.
 * tiny is a plain IIFE loaded with ordinary <script> semantics per the official
 * usage, assigning globalThis.mermaid, with no default export; its top-level
 * vars rely on the global script scope, so esbuild must not wrap it in another
 * IIFE (observed: "Cannot read properties of undefined"). Hence:
 *   1) esbuild bundles the entry only (the entry merely imports type mermaid,
 *      it does not pull in tiny);
 *   2) tiny's dist/mermaid.tiny.js is prepended as is to the bundle output,
 *      semantically identical to the official
 *      "<script src=tiny><script src=app>" pair, still a single offline file.
 * The hand-written stub-trimming plugin route of 266af5a was replaced by the
 * official tiny build and removed.
 */
import { build } from 'esbuild';
import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const require = createRequire(import.meta.url);

/** CLI: node scripts/build-call-chain-viewer.mjs --entry=... --outfile=... */
function parseArgs(argv) {
  const args = { entry: 'src/webview/defCallChainViewer.ts', outfile: 'media/defCallChainViewer.js' };
  for (const arg of argv.slice(2)) {
    const match = /^--([a-z]+)=(.+)$/.exec(arg);
    if (match) args[match[1]] = match[2];
  }
  return {
    entry: path.resolve(repoRoot, args.entry),
    outfile: path.resolve(repoRoot, args.outfile)
  };
}

async function main() {
  const { entry, outfile } = parseArgs(process.argv);
  const previousSize = await stat(outfile).then((s) => s.size).catch(() => 0);
  const staged = `${outfile}.staging`;

  const result = await build({
    entryPoints: [entry],
    outfile: staged,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minify: true,
    legalComments: 'none',
    logLevel: 'info',
    metafile: true
  });

  // tiny dist prepended as is (official <script> semantics; its last line ends with ;, add \n to avoid gluing)
  const tinyDist = require.resolve('@mermaid-js/tiny/dist/mermaid.tiny.js');
  const tinySource = await stat(tinyDist).then(() => readFile(tinyDist, 'utf8'));
  const entryBundle = await readFile(staged, 'utf8');
  await writeFile(outfile, `${tinySource}\n${entryBundle}`);
  const { unlink } = await import('node:fs/promises');
  await unlink(staged);

  const newSize = (await stat(outfile)).size;
  const fmt = (n) => `${(n / 1024 / 1024).toFixed(2)}MB (${n} bytes)`;
  console.log(`call-chain viewer bundle (@mermaid-js/tiny): ${fmt(previousSize)} -> ${fmt(newSize)}`);
  const outputs = Object.values(result.metafile.outputs);
  const stagedOutput = outputs.find((o) => o.outfile === staged) ?? outputs[0];
  const bySize = Object.entries(stagedOutput.inputs ?? {})
    .sort((a, b) => b[1].bytesInOutput - a[1].bytesInOutput)
    .slice(0, 8);
  console.log('top inputs (entry bundle, tiny dist 前置另计):');
  for (const [file, meta] of bySize) {
    console.log(`  ${(meta.bytesInOutput / 1024).toFixed(0)}KB  ${file}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
