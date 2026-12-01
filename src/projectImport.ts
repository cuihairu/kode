/**
 * Existing KBEngine project import (IDE-PRJ-003): after choosing the asset
 * root, recognize the entities/defs/scripts/engine sides along the
 * convention chain, preview the recognition result (missing sides honestly
 * shown as unrecognized), and after confirmation create the project profile
 * (the stable identity storage of IDE-PRJ-001); Esc cancels with zero
 * writes. Recognition only probes existence and never changes disk; when
 * entities/defs/scripts are all empty (unlike a KBEngine asset root) the
 * import is refused — rather missing than guessed. The convention chain
 * shares its source with workspaceDiscovery.DISCOVERY_CONVENTIONS, no second
 * convention set.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { l10nText } from './nlsRuntime';
import { DISCOVERY_CONVENTIONS } from './workspaceDiscovery';
import { ProjectProfileStore } from './projectProfiles';
import {
  describeInterpreterState,
  resolveProfileInterpreter,
  type InterpreterResolution
} from './profileInterpreter';

/** Result of one import recognition: each side reports its exact path, null = unrecognized (honest preview) */
export interface ProjectLayoutIdentification {
  assetsRoot: string;
  entitiesXml: string | null;
  entityDefsRoot: string | null;
  scriptsRoot: string | null;
  engineRoot: string | null;
}

function firstExistingPath(base: string, relatives: readonly string[]): string | null {
  for (const relative of relatives) {
    const candidate = path.join(base, relative);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Engine source root: the kbe anchor files under the asset root, the parent
 * directory and the grandparent directory — the engine repo is usually a
 * sibling of the asset root (e.g. <repo>/kbe + <repo>/demo/assets). The
 * anchor files all sit under the kbe/ segment; a hit means engine root =
 * <base>/kbe; all miss = null (the normal case of a pure asset directory).
 */
function identifyEngineRoot(assetsRoot: string): string | null {
  const bases = [assetsRoot, path.dirname(assetsRoot), path.dirname(path.dirname(assetsRoot))];
  for (const base of bases) {
    const hit = DISCOVERY_CONVENTIONS.kbeSourceAnchors.some(anchor =>
      fs.existsSync(path.join(base, anchor))
    );
    if (hit) {
      return path.join(base, 'kbe');
    }
  }
  return null;
}

/**
 * Recognize the four sides from the chosen asset root: entities.xml/
 * entity_defs follow the convention chain; scripts takes the directory of
 * entities.xml (when entities.xml is at the root, scripts is the root
 * itself; when entities.xml is not hit, fall back to the existence of
 * <root>/scripts); engine goes through the sibling-repo anchors.
 */
export function identifyProjectLayout(assetsRoot: string): ProjectLayoutIdentification {
  const entitiesXml = firstExistingPath(assetsRoot, DISCOVERY_CONVENTIONS.entitiesXml);
  const entityDefsRoot = firstExistingPath(assetsRoot, DISCOVERY_CONVENTIONS.entityDefs);
  const scriptsRoot = entitiesXml ? path.dirname(entitiesXml) : firstExistingPath(assetsRoot, ['scripts']);
  return {
    assetsRoot,
    entitiesXml,
    entityDefsRoot,
    scriptsRoot,
    engineRoot: identifyEngineRoot(assetsRoot)
  };
}

/** Preview item: one row per side, description is the exact path or unrecognized */
export interface ImportPreviewItem {
  label: string;
  description: string;
}

export function buildImportPreviewItems(identification: ProjectLayoutIdentification): ImportPreviewItem[] {
  const face = (label: string, value: string | null): ImportPreviewItem => ({
    label,
    description: value ?? l10nText('Not identified')
  });
  return [
    face('entities', identification.entitiesXml),
    face('defs', identification.entityDefsRoot),
    face('scripts', identification.scriptsRoot),
    face('engine', identification.engineRoot)
  ];
}

/**
 * Import command body: choose the asset root -> recognize the four sides ->
 * preview and confirm -> create the project profile (including the Python
 * interpreter resolution and source record, IDE-PRJ-004: settings first ->
 * PATH -> missing). Cancelling any step (Esc / closing the dialog) means zero
 * writes; all four sides empty refuses directly without a preview.
 * deps.resolveInterpreter is the test injection side; production goes through
 * the real resolution chain.
 */
export async function importExistingProject(
  context: {
    workspaceState?: vscode.Memento;
  },
  deps?: {
    resolveInterpreter?: () => InterpreterResolution;
  }
): Promise<void> {
  const pickedFolders = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectMany: false,
    canSelectFiles: false,
    openLabel: l10nText('Select asset root')
  });
  const assetsRoot = pickedFolders?.[0]?.fsPath;
  if (!assetsRoot) {
    return;
  }

  const identification = identifyProjectLayout(assetsRoot);
  if (!identification.entitiesXml && !identification.entityDefsRoot && !identification.scriptsRoot) {
    await vscode.window.showWarningMessage(
      l10nText('No KBEngine asset structure identified (entities/defs/scripts all missed); nothing imported: {root}', { root: assetsRoot })
    );
    return;
  }

  // Same convention as 010d: the confirmation item label and the comparison share the same call-time l10n value, so the judgement does not drift in either language
  const importLabel = l10nText('Import');
  const picked = await vscode.window.showQuickPick(
    [
      { label: importLabel, description: l10nText('Create the project profile from the identified layout') },
      ...buildImportPreviewItems(identification)
    ],
    { placeHolder: l10nText('Review the identified layout ({root}); pick "Import" to continue, Esc to cancel', { root: assetsRoot }) }
  );
  if (picked?.label !== importLabel) {
    return;
  }

  const interpreter = (deps?.resolveInterpreter ?? resolveProfileInterpreter)();
  const store = new ProjectProfileStore(context.workspaceState);
  const profile = await store.create({
    displayName: path.basename(assetsRoot) || assetsRoot,
    assetsRoot,
    engineRoot: identification.engineRoot ?? '',
    interpreterPath: interpreter.interpreterPath,
    interpreterSource: interpreter.interpreterSource
  });
  await vscode.window.showInformationMessage(
    l10nText('Project profile imported: {name} ({id}); {state}', { name: profile.displayName, id: profile.id, state: describeInterpreterState(profile) })
  );
}
