/**
 * Per-file Pyrefly stub consumption state (IDE-UX-014): the file-top status
 * lens tells the user, for the CURRENT Python file, which of the three
 * consumption states its module is in — stubs available (generated stub exists
 * and is at least as new as the source), not generated (no stub file for the
 * module), or stale (the stub predates the latest source edit, so the next
 * infer run will regenerate). The click runs kbengine.infer.run, which is the
 * actionable follow-up for all three states (reuse=true skips unchanged
 * inputs). The generated-stub path derivation reuses generatedStubPath so the
 * lens and the pipeline never disagree about where a stub lives.
 */

import * as vscode from 'vscode';

import { generatedStubPath } from './backend/inferredEnrichment';
import { l10nText } from './nlsRuntime';

export type PythonStubState = 'available' | 'missing' | 'stale';

export interface PythonStubStateDeps {
  /** infer master switch (kbengine.infer.enabled); false = no lens at all */
  enabled(): boolean;
  /** workspace root for the open document; null = no lens */
  resolveWorkspaceRoot(file: string): string | null;
  /** managed dir name (kbengine.managedDir) */
  managedDir(): string;
  exists(file: string): boolean | Promise<boolean>;
  stat(file: string): Promise<{ mtimeMs: number }>;
}

export interface PythonFileStubState {
  state: PythonStubState;
  stubPath?: string;
}

/**
 * The consumption state for one source file: the generated stub path comes from
 * the same derivation the pipeline's reuse check uses; staleness is the plain
 * mtime comparison (stub older than source = the source changed after the stub
 * was written). Reading failures are honest facts: an unreadable source or
 * stub falls back to 'missing' (no fabrication of availability).
 */
export async function pythonFileStubState(
  source: string,
  deps: PythonStubStateDeps
): Promise<PythonFileStubState | null> {
  const workspaceRoot = deps.resolveWorkspaceRoot(source);
  if (workspaceRoot === null) {
    return null;
  }
  const stubPath = generatedStubPath(workspaceRoot, deps.managedDir(), source);
  if (stubPath === null) {
    return null;
  }
  if (!(await deps.exists(stubPath))) {
    return { state: 'missing', stubPath };
  }
  let stubMtime: number;
  let sourceMtime: number;
  try {
    stubMtime = (await deps.stat(stubPath)).mtimeMs;
    sourceMtime = (await deps.stat(source)).mtimeMs;
  } catch {
    return { state: 'missing', stubPath };
  }
  return stubMtime >= sourceMtime
    ? { state: 'available', stubPath }
    : { state: 'stale', stubPath };
}

/** Lens text: state first, then the one fact that decides it */
export function formatPythonStubStateLens(state: PythonStubState): string {
  switch (state) {
    case 'available':
      return l10nText('Stubs: pyrefly stubs available for this file');
    case 'missing':
      return l10nText('Stubs: no generated stub for this file');
    case 'stale':
      return l10nText('Stubs: the generated stub is stale (the source changed after it was written)');
  }
}

/**
 * CodeLens provider for Python files: one file-top lens with the consumption
 * state; infer disabled or the file outside a workspace = no lens. Refresh
 * rides onDidGenerateInferredStubs (infer runs, config flips) so the state
 * follows the pipeline without a watcher of its own.
 */
export class PythonStubStateCodeLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;

  constructor(private readonly deps: PythonStubStateDeps) {}

  async provideCodeLenses(
    document: vscode.TextDocument,
    _token: vscode.CancellationToken
  ): Promise<vscode.CodeLens[]> {
    if (!this.deps.enabled()) {
      return [];
    }
    const result = await pythonFileStubState(document.uri.fsPath, this.deps);
    if (result === null) {
      return [];
    }
    return [
      new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
        title: formatPythonStubStateLens(result.state),
        command: 'kbengine.infer.run'
      })
    ];
  }

  refresh(): void {
    this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
