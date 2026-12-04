/**
 * Minimal project-create command body (IDE-PRJ-008): wires the IDE-PRJ-007
 * template list onto the command face, honoring the generator protections
 * throughout — conflicts with existing targets reject outright without a
 * preview (the GEN-003 abort-whole-run contract), confirmation uses the
 * generator's own QuickPick (GEN-008), files land via atomic writes
 * (GEN-005), and any failed step rolls back this run's additions in reverse
 * order (delete files first, then empty directories in reverse; the GEN-006
 * contract). On success a profile is built through the same identification
 * chain and profile store as the import command (IDE-PRJ-003
 * identifyProjectLayout + PRJ-001 ProjectProfileStore); the engine repo is
 * not part of the template, so engineRoot is faithfully empty. Cancelling at
 * any step (Esc / closing the dialog) writes nothing.
 *
 * DEMO-GAME-006: the protection flow was sunk into the shared
 * createProjectFromTemplate, so the demo game template (templates/assets,
 * disk-loaded) is created through the same face as the minimal list.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { l10nText } from './nlsRuntime';
import { buildProjectCreationPreviewItems, listMinimalProjectTemplate, planProjectCreation } from './backend/projectTemplate';
import type { ProjectTemplateEntry } from './backend/projectTemplate';
import { loadDemoGameTemplateEntries } from './demoGameTemplate';
import { confirmGenerationPlanItems } from './generationConfirm';
import { writeFileAtomic } from './backend/atomicFileWrite';
import { identifyProjectLayout } from './projectImport';
import { ProjectProfileStore } from './projectProfiles';
import {
  describeInterpreterState,
  resolveProfileInterpreter,
  type InterpreterResolution
} from './profileInterpreter';

/** Test injection face: interpreter resolution and disk-write primitives (the product face uses the real implementations) */
export interface ProjectCreateDeps {
  resolveInterpreter?: () => InterpreterResolution;
  writeFile?: (filePath: string, content: string) => void;
  mkdir?: (dirPath: string) => void;
}

/** Ledger of files created this run (including written bytes, for rollback byte comparison) */
interface CreatedFileRecord {
  filePath: string;
  content: string;
}

/** Failure rollback: delete this run's files in reverse order first, then this run's directories in reverse order (reverse order guarantees children before parents, so deletion succeeds) */
function rollbackCreation(
  createdFiles: readonly CreatedFileRecord[],
  createdDirs: readonly string[],
  implicitRoot: string | null
): void {
  for (const { filePath, content } of [...createdFiles].reverse()) {
    try {
      // AUD-032 (R2-F08): reclaim only when the bytes on disk are still what this run wrote; if a concurrent actor
      // has replaced them (content changed), they are faithfully left alone — never overstep and delete someone else's additions
      if (fs.readFileSync(filePath, 'utf8') === content) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // File already gone or unreadable: nothing else is touched
    }
  }
  for (const dirPath of [...createdDirs].reverse()) {
    try {
      fs.rmdirSync(dirPath);
    } catch {
      // Directory non-empty or already deleted: nothing else is touched
    }
  }
  // The target root created as a side effect of recursively creating scripts (a mkdir-side artifact, absent from the list): reclaimed only
  // when it did not exist before this run, and only when already empty can it be removed — an empty
  // directory the user picked beforehand is not part of this run's additions and is never overstepped into deletion
  if (implicitRoot !== null) {
    try {
      fs.rmdirSync(implicitRoot);
    } catch {
      // The root still holds other content: faithfully left alone
    }
  }
}

export async function createMinimalProject(
  context: {
    workspaceState?: vscode.Memento;
  },
  deps: ProjectCreateDeps = {}
): Promise<void> {
  await createProjectFromTemplate(
    context,
    // Defensive copy of the minimal template entries (the standing 008 contract: the list is insulated from caller mutations)
    { entries: listMinimalProjectTemplate(), successNoun: l10nText('Minimal project') },
    deps
  );
}

/**
 * Demo game project creation (DEMO-GAME-006): after templates/assets (the
 * fixture game subset) loads, it runs the exact same protection face as the
 * minimal project. A failed/empty template read reports the error and
 * returns — never writes half a set; on success a profile is built through
 * the import identification chain just the same.
 */
export async function createDemoGameProject(
  context: {
    workspaceState?: vscode.Memento;
  },
  options: { templateRoot: string },
  deps: ProjectCreateDeps = {}
): Promise<void> {
  let entries: ProjectTemplateEntry[];
  try {
    entries = loadDemoGameTemplateEntries(options.templateRoot);
  } catch (error) {
    await vscode.window.showErrorMessage(
      l10nText('Failed to read the demo game template ({root}): {reason}', { root: options.templateRoot, reason: error instanceof Error ? error.message : String(error) })
    );
    return;
  }
  if (entries.length === 0) {
    await vscode.window.showErrorMessage(l10nText('Demo game template is empty; refusing to create: {root}', { root: options.templateRoot }));
    return;
  }
  await createProjectFromTemplate(context, { entries, successNoun: l10nText('Demo game') }, deps);
}

/** Shared creation flow: pick root -> pre-check -> confirm -> write (atomic) -> failure rollback -> build profile (the 008 face) */
async function createProjectFromTemplate(
  context: {
    workspaceState?: vscode.Memento;
  },
  options: { entries: readonly ProjectTemplateEntry[]; successNoun: string },
  deps: ProjectCreateDeps = {}
): Promise<void> {
  const pickedFolders = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectMany: false,
    canSelectFiles: false,
    openLabel: l10nText('Select the project root directory')
  });
  const targetRoot = pickedFolders?.[0]?.fsPath;
  if (!targetRoot) {
    return;
  }

  const plan = planProjectCreation(targetRoot, { exists: candidate => fs.existsSync(candidate) }, options.entries);
  if (plan.conflicts.length > 0) {
    for (const conflict of plan.conflicts) {
      await vscode.window.showErrorMessage(l10nText('Target already exists; refusing to create: {path}', { path: conflict.absolutePath }));
    }
    return;
  }

  if (!(await confirmGenerationPlanItems(buildProjectCreationPreviewItems(plan)))) {
    return;
  }

  // AUD-032 (R2-F08): re-check after confirmation, before writing — if any target (say entities.xml) is added/replaced by another source
  // during the preview, the whole run is rejected: no half-written sets, no overwriting files that appeared concurrently
  const landedConflicts = plan.entries.filter(({ absolutePath }) => fs.existsSync(absolutePath));
  if (landedConflicts.length > 0) {
    for (const { absolutePath } of landedConflicts) {
      await vscode.window.showErrorMessage(l10nText('Target already exists; refusing to create: {path}', { path: absolutePath }));
    }
    return;
  }

  const writeFile =
    deps.writeFile ?? ((filePath: string, content: string) => writeFileAtomic(filePath, content, { noClobber: true }));
  const mkdir = deps.mkdir ?? ((dirPath: string) => fs.mkdirSync(dirPath, { recursive: true }));
  const createdFiles: CreatedFileRecord[] = [];
  const createdDirs: string[] = [];
  // When the target root did not exist beforehand, the first recursive mkdir creates it too — the rollback face covers it
  const targetRootPreexisting = fs.existsSync(targetRoot);
  const implicitRoot = targetRootPreexisting ? null : targetRoot;
  try {
    for (const { entry, absolutePath } of plan.entries) {
      if (entry.kind === 'directory') {
        mkdir(absolutePath);
        createdDirs.push(absolutePath);
      } else {
        // File entries imply parent directories: in disk-loaded templates (demo game) file and directory entries
        // interleave by name, and parents-before-children is not guaranteed by sorting — ensure the parent directory exists before writing (the same mkdir
        // primitive as directory entries, recorded into the rollback face; already-existing ones are not double-booked)
        const parentDir = path.dirname(absolutePath);
        if (!fs.existsSync(parentDir)) {
          mkdir(parentDir);
          createdDirs.push(parentDir);
        }
        writeFile(absolutePath, entry.content);
        createdFiles.push({ filePath: absolutePath, content: entry.content });
      }
    }
  } catch (error) {
    rollbackCreation(createdFiles, createdDirs, implicitRoot);
    await vscode.window.showErrorMessage(
      l10nText('Creation failed; new files from this run were rolled back: {reason}', { reason: error instanceof Error ? error.message : String(error) })
    );
    return;
  }

  const identification = identifyProjectLayout(targetRoot);
  const interpreter = (deps.resolveInterpreter ?? resolveProfileInterpreter)();
  const store = new ProjectProfileStore(context.workspaceState);
  const profile = await store.create({
    displayName: path.basename(targetRoot) || targetRoot,
    assetsRoot: targetRoot,
    engineRoot: identification.engineRoot ?? '',
    interpreterPath: interpreter.interpreterPath,
    interpreterSource: interpreter.interpreterSource
  });
  await vscode.window.showInformationMessage(
    l10nText('Created {noun} profile: {name} ({id}); {state}', { noun: options.successNoun, name: profile.displayName, id: profile.id, state: describeInterpreterState(profile) })
  );
}
