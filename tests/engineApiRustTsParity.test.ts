import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';

const root = path.resolve(__dirname, '..');

describe('Rust and TypeScript engine API parity report', () => {
  it('reproduces role name/signature comparison and separate alias inventory', () => {
    const generated = execFileSync(process.execPath, ['scripts/report-engine-api-rust-ts-parity.mjs'], {
      cwd: root,
      encoding: 'utf8'
    });
    const checkedIn = fs.readFileSync(path.join(root, 'docs/generated/engine-api-rust-ts-parity.md'), 'utf8');

    expect(generated).toBe(checkedIn);
    expect(generated).toContain('- Role/name pairs: 502');
    expect(generated).toContain('- Name differences: 0');
    expect(generated).toContain('- Signature differences: 0');
    expect(generated).toContain('| `KBEntity` | `Entity` | No; compatibility/model alias |');
  });

  it('keeps every TypeScript role list equal to the manifest embedded by Rust', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'typings/process-api.json'), 'utf8'));
    const rustSource = fs.readFileSync(path.join(root, 'crates/kode-server/src/python_process.rs'), 'utf8');
    expect(rustSource).toContain('include_str!("../../../typings/process-api.json")');
    expect(rustSource).toContain('detail: Some(entry.signature.clone())');

    for (const role of PYTHON_PROCESSES) {
      expect(processApiSymbols(role).map(({ name, kind, signature }) => ({ name, kind, signature })), role)
        .toEqual(manifest[role].symbols.map(({ name, kind, signature }: { name: string; kind: string; signature: string }) => ({ name, kind, signature })));
    }
  });
});
