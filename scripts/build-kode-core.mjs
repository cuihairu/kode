#!/usr/bin/env node
// kode2 PR-003: build/package entry for the kode-server binary (BUILD-003 companion).
// Usage:
//   node scripts/build-kode-core.mjs            # debug build (dev/e2e)
//   node scripts/build-kode-core.mjs --release  # release build (packaging)
// Output: absolute path of the binary (for the extension setting kbengine.coreServerPath to point at).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const repoRoot = join(new URL('..', import.meta.url).pathname);
const release = process.argv.includes('--release');
const profile = release ? 'release' : 'debug';

const result = spawnSync('cargo', ['build', '-p', 'kode-server', ...(release ? ['--release'] : [])], {
  cwd: repoRoot,
  stdio: 'inherit',
});
if (result.error) {
  console.error(`cargo not available: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
const binary = join(repoRoot, 'target', profile, 'kode-server');
if (!existsSync(binary)) {
  console.error(`binary missing after build: ${binary}`);
  process.exit(1);
}
console.log(binary);
