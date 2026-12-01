// KODE-CFG-006: automatic breakpoint on entryScriptFile.
//
// When an attach/port-mode debug target starts, prefill the initial breakpoint on the entryScriptFile module file derived
// per configuration (the CFG-004 derivation chain, through the configDerive cache) -- the debug target
// is generated with that breakpoint, no manual clicking. Entry file missing -> no prefill and an honest diagnostic
// (the derived debug.reasons already contains "entry script missing"); never crashes, never fakes a fill.
//
// The derivation source of truth is the Rust core (CFG-004 `$/kode/config/derive`); this module only consumes
// the cached state of configDerive, does not re-derive, does not touch launch arguments -- the breakpoint is a derivation
// target, not a launch command argument. Prefill only happens when the derivation result is available (ok); RPC failure /
// not refreshed -> honestly no prefill (status unavailable), no side effects for consumers.
import * as vscode from 'vscode';
import { getConfigDerivedScanRootState } from './configDerive';

export type EntryScriptPrefillStatus = 'prefilled' | 'missing' | 'unavailable';

export interface EntryScriptPrefillResult {
  status: EntryScriptPrefillStatus;
  /** Entry script path of the prefilled breakpoint (only when prefilled is non-empty) */
  path: string | null;
  /** Reason for no prefill (missing/unavailable), for the diagnostics face to read */
  reason: string | null;
}

/** Diagnostic exit for a missing entry (tests can inject a recorder; production goes through a warning message) */
export function defaultReportMissing(reason: string): void {
  void vscode.window.showWarningMessage(`入口脚本缺失,未预填初始断点:${reason}`);
}

/**
 * Prefill the entry script breakpoint per the configuration derivation result (idempotent: reads the cached state, triggers no RPC).
 *
 * - derivation result available and entry script present -> add a breakpoint on line 0 of that file, return prefilled.
 * - entry script missing -> zero breakpoints + emit a diagnostic (reportMissing), return missing.
 * - derivation not ready / RPC failure -> zero breakpoints, return unavailable (no side effects for consumers).
 */
export function prefillEntryScriptBreakpoints(
  onMissing: (reason: string) => void = defaultReportMissing
): EntryScriptPrefillResult {
  const state = getConfigDerivedScanRootState();
  if (!state || !state.ok) {
    return {
      status: 'unavailable',
      path: null,
      reason: state ? state.reason : 'no derived state'
    };
  }
  const target = state.entryScripts.find(s => s.path && s.exists);
  if (target && target.path) {
    vscode.debug.addBreakpoints([
      new vscode.SourceBreakpoint(
        new vscode.Location(vscode.Uri.file(target.path), new vscode.Position(0, 0))
      )
    ]);
    return { status: 'prefilled', path: target.path, reason: null };
  }
  // entry script missing: the derived debug.reasons already contains "entry script missing: p/m".
  const reason =
    state.debug.reasons.find(r => r.startsWith('entry script missing')) ??
    'entry script not resolved';
  onMissing(reason);
  return { status: 'missing', path: null, reason };
}
