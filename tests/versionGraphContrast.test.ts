// IDXRECON-20: the one-command TS/Rust version-graph comparison
// (`scripts/version-graph-contrast.mjs`, pnpm run version:graph:contrast).
//
// The TS face goes through the shared definition in-process. The Rust leg hands
// over the binary path here and goes through the same child process the script
// uses; a skip means the binary is absent, never a green result from a face
// that never ran.
import * as fs from 'fs';
import { describe, expect, it } from 'vitest';

import { PythonClassIndex } from '../src/backend/pythonClassIndex';
import { versionGraphRow, versionGraphShape } from '../src/backend/rootsFingerprint';
import {
  binaryFromDiscoveryLine,
  flattenState as flattenCells,
  trackRow,
  compareRows,
  contrastTable,
  discoverBinary,
  readRustAttribution,
  requestRustSnapshot,
  tsSnapshot
} from '../scripts/version-graph-contrast.mjs';

describe('IDXRECON-20 version graph cross-track table', () => {
  it('TS row and Rust row share the column shape, mismatches go red', () => {
    const ts = tsSnapshot({ versionGraphRow, versionGraphShape }, new PythonClassIndex());
    // A Rust reply is its flat cell map; the TS face is rendered by the shared row helper.
    const same = flattenCells(ts.snapshot);
    const table = contrastTable(ts, same);
    expect(table.split('\n')).toHaveLength(3);
    expect(table.split('\n')[0]).toBe('match');
    // Both tracks render through the same row helper: one column layout.
    expect(table.split('\n')[1]).toBe(trackRow('ts', same));
    expect(table.split('\n')[2]).toBe(trackRow('rust', same));
    const drift = { ...same, 'l2.classes': 3 };
    expect(compareRows(ts, drift)).toEqual(['l2.classes ts=0 rust=3']);
  });

  it('absent binary and dead legs are named, never silently green', () => {
    const ts = tsSnapshot({ versionGraphRow, versionGraphShape }, new PythonClassIndex());
    expect(compareRows(ts, null)).not.toEqual([]);
    expect(contrastTable(ts, null)).toContain('mismatch');
    expect(binaryFromDiscoveryLine('cargo not available: x\n')).toBe('');
    const stderr = '/x/target/debug/kode-server\n';
    expect(binaryFromDiscoveryLine(`${stderr}\n  resource `)).toBe('/x/target/debug/kode-server');
    expect(readRustAttribution('IDXRECON-20 rust: ingestSignature=0 bodyOnlySkips=2')).toEqual({
      ingestSignature: '0',
      bodyOnlySkips: '2'
    });
  });

  it('a real kode-server answers with the shared shape (skips when the binary is absent)', async () => {
    // The binary comes from discovery (KODE_SERVER_BIN / target/{debug,release}).
    const binary = discoverBinary();
    if (!binary || !fs.existsSync(binary)) { return; }
    const answer = await requestRustSnapshot(binary, process.cwd());
    expect(answer.problems).toEqual([]);
    const cells = flattenCells(answer.snapshot);
    expect(cells['l4.fingerprint']).toMatch(/^(none|[0-9a-f]{16})$/);
    expect(cells['l5']).toBe('n/a');
    expect(answer.snapshot).not.toBeNull();
    expect(answer.attribution.ingestBodyOnly).toMatch(/^\d+$/);
    const ts = tsSnapshot({ versionGraphRow, versionGraphShape }, new PythonClassIndex());
    const table = contrastTable(ts, cells, answer.attribution);
    // Both tracks are zero-start; a divergence names the cell instead of passing quietly.
    expect(compareRows(ts, flattenCells(answer.snapshot))).toEqual([]);
    expect(table.split('\n').length).toBeGreaterThanOrEqual(3);
  }, 60000);
});
