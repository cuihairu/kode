/**
 * Generation plan confirmation (IDE-GEN-008): the one confirmation face shared
 * by the entity wizard and the form wizard. The confirmation row lists the
 * targets and exact paths that will be added/rewritten; only picking "confirm
 * generation" continues; Esc, picking a plan row or cancel all count as not
 * confirmed and the caller aborts as a whole without writing to disk.
 */

import * as vscode from 'vscode';
import { l10nText } from './nlsRuntime';

export interface GenerationPlanItem {
  label: string;
  description: string;
}

export async function confirmGenerationPlanItems(items: readonly GenerationPlanItem[]): Promise<boolean> {
  const picked = await vscode.window.showQuickPick(
    [{ label: l10nText('Confirm generation'), description: l10nText('Write files per the manifest') }, ...items],
    { placeHolder: l10nText('Review the files to generate (pick Confirm generation to continue, Esc to cancel)') }
  );

  return picked?.label === l10nText('Confirm generation');
}
