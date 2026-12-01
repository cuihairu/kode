import * as vscode from 'vscode';

import { PY_SCAN_EXCLUDED_DIRS } from './backend/pythonScanRules';

// KODE-PERF duplicate scan suppression: watchPythonIndex is torn down and rebuilt as a whole group in two places --
// workspace folders changes and assetsRoot/enableMroJump configuration changes. Both kinds of events may fire repeatedly
// (repeated notifications of the same configuration, folders events with no substantive change), and every rebuild comes with
// invalidate + a full background rescan -- what the user sees is "scanning and loading all the time".
// Two suppression faces:
// 1) Signature guard: when patterns (workspace glob + external root RelativePattern set) are unchanged,
//    skip the whole-group rebuild -- the watcher set is a pure function of patterns, rebuilding with the same signature is idle work;
// 2) Excluded-directory egress filter: path events hitting PY_SCAN_EXCLUDED_DIRS such as node_modules/.git/out/dist
//    are dropped right at the watcher egress, never reaching the merger/consuming index (the consuming faces
//    each already had the same-criteria filter internally; this blocks the idle work at the most upstream point).

/** patterns signature: string globs as is, RelativePattern joined with base::pattern */
export function watcherPatternSignature(
  patterns: ReadonlyArray<vscode.GlobPattern>
): string {
  return patterns
    .map(pattern => {
      if (typeof pattern === 'string') {
        return pattern;
      }
      const relative = pattern as vscode.RelativePattern;
      return `${relative.base}::${relative.pattern}`;
    })
    .join('|');
}

/** Whether any path segment hits a scan-excluded directory (node_modules/.git/out/dist etc., same criteria) */
export function isExcludedScanPath(fsPath: string): boolean {
  return fsPath
    .split(/[\\/]/)
    .some(part => PY_SCAN_EXCLUDED_DIRS.has(part));
}
