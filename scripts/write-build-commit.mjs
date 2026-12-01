// IDE-MET-002: write the source commit into the artifact at build time. Runs before npm compile:
//   node scripts/write-build-commit.mjs [--out out/buildCommit.json]
// When `git rev-parse HEAD` fails (a packaging environment without git) write unknown; the build is not blocked.
import { execSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';

const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const outPath = resolve(
  outIndex >= 0 && args[outIndex + 1] ? args[outIndex + 1] : 'out/buildCommit.json'
);

let commit = 'unknown';
try {
  commit = execSync('git rev-parse HEAD', { cwd: process.cwd() })
    .toString()
    .trim();
} catch {
  // No git environment: honestly write unknown (the runtime report shows unknown, nothing is guessed)
}

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify({ commit }, null, 2)}\n`);
process.stdout.write(`build commit ${commit} -> ${outPath}\n`);
