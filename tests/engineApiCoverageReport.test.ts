import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');

describe('engine API coverage report', () => {
  it('reproduces the checked-in report from the manifest and curated table', () => {
    const generated = execFileSync(process.execPath, ['scripts/report-engine-api-coverage.mjs'], {
      cwd: root,
      encoding: 'utf8'
    });
    const checkedIn = fs.readFileSync(path.join(root, 'docs/generated/engine-api-coverage.md'), 'utf8');

    expect(generated).toBe(checkedIn);
    expect(generated).toContain('- Role/name pairs: 502');
    expect(generated).toContain('- Distinct manifest names: 123');
    expect(generated).toContain('- Curated names in manifest: 104');
    expect(generated).toContain('- Uncurated manifest names: 19');
    expect(generated).toContain('## Curated signature differences');
    expect(generated).toContain('## Uncurated names and role signatures');
  });
});
