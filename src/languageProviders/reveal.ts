// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as vscode from 'vscode';
import { EntityMappingManager } from '../entityMapping';
/**
 * Batch 159 (user order 2026-10-26 "after clicking a codelens to jump to def, alt+left goes back, clicking again does nothing"):
 * the mirror chain no longer uses the built-in vscode.open -- for a target that is "already open and already
 * positioned" it often skips reveal, so after going back to the original file a click does nothing at all.
 * Own open chain: showTextDocument with selection, then an explicit revealRange on the active editor (if hit),
 * so a click after going back also forces the scroll back. Command arguments are exactly the same shape as
 * the old arguments (uri, { selection }); zero migration cost for tests/call sites.
 */

export interface KbengineSourceRevealArgs {
  uri: vscode.Uri;
  options?: { selection?: vscode.Range };
}

export async function revealSourceCommand(
  uriArg?: vscode.Uri,
  options?: { selection?: vscode.Range }
): Promise<void> {
  if (!uriArg) {
    return;
  }
  const document = await vscode.workspace.openTextDocument(uriArg);
  const selection = options?.selection;
  const editor = await vscode.window.showTextDocument(document, selection ? { selection } : undefined);
  // revealRange timing: the editor must finish layout in the frame it returns. After going back (alt+left) the focus
  // lands back at the original position while the tab is not yet really activated/rendered, and a revealRange in the same tick is ignored --
  // showing up as "one click does nothing, has to be clicked twice" (the MRO chain jump the user reported on 2026-11-23 is this shape).
  // So: reveal once on the first frame, then once more when the editor switch settles (onDidChangeActiveTextEditor) and
  // once more in the next microtask, so the scroll-into-view really takes effect; all three happen within the same command, no perceived delay.
  const reveal = (editor: unknown): void => {
    if (!selection || !editor || typeof (editor as vscode.TextEditor).revealRange !== 'function') {
      return;
    }
    // when TextEditorRevealType is missing (fake environment / enum not ready) fall back to 0 (Default), do not blow up
    const revealDefault =
      (vscode as unknown as { TextEditorRevealType?: { Default?: number } }).TextEditorRevealType?.Default ?? 0;
    (editor as vscode.TextEditor).revealRange(selection, revealDefault);
  };
  reveal(editor);
  revealOnActiveEditorChange(reveal);
  revealOnNextMicrotask(reveal);
}

/** Wait for the editor switch to settle, then scroll into view once more; unsubscribes once settled, no leftover listener. */
function revealOnActiveEditorChange(reveal: (editor: unknown) => void): void {
  if (!vscode.window?.onDidChangeActiveTextEditor) {
    return;
  }
  let settled = false;
  const subscription = vscode.window.onDidChangeActiveTextEditor((active: unknown) => {
    if (settled) {
      return;
    }
    settled = true;
    reveal(active);
    subscription.dispose();
  });
}

/** Scroll into view once more in the next microtask: the common case where layout is later than the command's return. */
function revealOnNextMicrotask(reveal: (editor: unknown) => void): void {
  const active = (): unknown => (vscode.window?.activeTextEditor as unknown) ?? null;
  Promise.resolve().then(() => {
    reveal(active());
    setTimeout(() => reveal(active()), 0);
  });
}

/** Open-time warm-up (batch 159): opening a Python file triggers the targeted first parse of the corresponding entity's .def, so the
 * first hover/CodeLens no longer eats the cold-start wait. Backfilled in the background when the index is not ready; failures
 * are silent (warm-up is an optimisation, not a feature, and must not surface failures). */
export function prewarmKbengineIndex(
  manager: EntityMappingManager,
  document: vscode.TextDocument
): void {
  if (document.languageId !== 'python') {
    return;
  }
  void manager.resolveMethodDefinition(document.fileName, '__prewarm__').catch(() => undefined);
}
