/**
 * RUST-400 (HR-HASH-013) (1): `.def` editor CodeLens -- the root element line shows the file fingerprint
 * (sha256 raw byte hash + normalised semantic fingerprint short hash); clicking opens the existing
 * Hash Inspector.
 *
 * Criteria:
 * - lazy loading (huge projects): the fingerprint is computed on demand only when a `.def` document
 *   is visible (the editor triggers provideCodeLenses per active document); the whole project is
 *   never scanned/precomputed; the fingerprint read face reuses VFS bytes (same DefFingerprintDeps
 *   as the Inspector) and does not reread the disk for display.
 * - the semantic fingerprint scope is honestly labelled (file-only): the line only shows the short
 *   hash; full details, the algorithm profile and the three-way verdict are shown in the Inspector
 *   panel (not implemented twice, one click opens it).
 * - the restart-required state is not duplicated here: the file lifecycle state (including
 *   RESTART_REQUIRED) already has HotReloadFileStateCodeLensProvider mounting a status dot at the
 *   top of the document; responsibilities do not overlap.
 * - content unreadable = no fingerprint enumeration mounted (honestly missing, never faked).
 *
 * Pure logic decoupled from the host: the provider only takes injected dependencies (compute), tests
 * provide in-memory stand-ins; host wiring lives in activate/infrastructure.ts (same place as the
 * Inspector, deps from the same source).
 */

import * as vscode from 'vscode';
import { DEF_FINGERPRINT_INSPECTOR_COMMAND, type DefFingerprintDeps, computeDefFingerprintSnapshot } from './defFingerprintInspector';
import type { DefFingerprintSnapshot } from './backend/hotReloadDefFingerprintLedger';

/** languageId of `.def` documents (kbengine-def in package.json) */
export const DEF_FINGERPRINT_CODE_LENS_LANGUAGE = 'kbengine-def';

/** Display length of the fingerprint short hash (full hash in the Inspector panel; the line only gives a matchable prefix) */
const SHORT_HASH = 12;

export interface DefFingerprintCodeLensDeps {
  /** Compute this file's fingerprint on demand (unreadable = null, no fingerprint enumeration shown on the line, never faked) */
  compute: (fsPath: string) => DefFingerprintSnapshot | null;
}

/** Default dependencies: reuse the Inspector's read face (VFS bytes), same source as the panel */
export function defaultDefFingerprintCodeLensDeps(
  fingerprintDeps: DefFingerprintDeps
): DefFingerprintCodeLensDeps {
  return {
    compute: fsPath => computeDefFingerprintSnapshot(fingerprintDeps, fsPath)
  };
}

/**
 * `.def` root element start line: the first non-prolog / non-comment / non-blank line starting with `<`;
 * none at all = line 0 (placeholder, the CodeLens is never left dangling). Pure function for unit tests.
 */
export function findDefRootLine(text: string): number {
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (line.startsWith('<') && !line.startsWith('<?') && !line.startsWith('<!--')) {
      return index;
    }
  }
  return 0;
}

export class DefFingerprintCodeLensProvider implements vscode.CodeLensProvider {
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this._onDidChange.event;

  constructor(private readonly deps: DefFingerprintCodeLensDeps) {}

  /** Manual refresh after content changes (driven by save events; a CodeLens change triggers an automatic refetch) */
  refresh(): void {
    this._onDidChange.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (document.languageId !== DEF_FINGERPRINT_CODE_LENS_LANGUAGE) {
      return [];
    }
    const fsPath = document.uri.fsPath;
    // lazy loading: the fingerprint is computed on demand only for the currently visible document; when it cannot be computed (unreadable) no enumeration is mounted
    const snapshot = this.deps.compute(fsPath);
    if (snapshot === null) {
      return [];
    }
    const rootLine = findDefRootLine(document.getText());
    const semantic =
      snapshot.semanticHash === null ? '解析失败' : `${snapshot.semanticHash.slice(0, SHORT_HASH)}…`;
    return [
      new vscode.CodeLens(new vscode.Range(rootLine, 0, rootLine, 0), {
        title: `指纹 sha256:${snapshot.fileHash.slice(0, SHORT_HASH)}… · 语义:${semantic} · Hash 详情`,
        command: DEF_FINGERPRINT_INSPECTOR_COMMAND
      })
    ];
  }
}

/** Wiring: register the CodeLens provider (lifetime torn down with the context) */
export function setupDefFingerprintCodeLens(
  context: vscode.ExtensionContext,
  deps: DefFingerprintCodeLensDeps
): DefFingerprintCodeLensProvider {
  const provider = new DefFingerprintCodeLensProvider(deps);
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider(
      { language: DEF_FINGERPRINT_CODE_LENS_LANGUAGE },
      provider
    )
  );
  return provider;
}
