/**
 * Shared dev profile commands (IDE-CHANGE-005 / IDE-CHANGE-006):
 * kbengine.project.importSharedProfile materializes the repo-declared
 * `.kode/dev-profiles.json` into a LOCAL personal profile of this checkout
 * (relative paths resolve against this checkout root; the machine-local
 * engine-root setting overrides the declaration hint), and
 * kbengine.project.shareDevProfile writes a personal profile into the shared
 * file through the strict non-sensitive whitelist (credentials never leave
 * the local profile). Orchestration only — file IO and UI are injected.
 */

import { l10nText } from './nlsRuntime';
import type { ProjectProfile, ProjectProfileInput } from './projectProfiles';
import {
  SHARED_DEV_PROFILES_RELATIVE_PATH,
  applyLocalEngineOverride,
  mergeSharedDevProfileEntry,
  parseSharedDevProfiles,
  resolveSharedDevProfileAt,
  toShareableDeclaration,
  type SharedDevProfileDeclaration
} from './backend/sharedDevProfile';

export const IMPORT_SHARED_PROFILE_COMMAND = 'kbengine.project.importSharedProfile';
export const SHARE_DEV_PROFILE_COMMAND = 'kbengine.project.shareDevProfile';

export interface SharedDevProfileCommandDeps {
  /** This checkout's root (workspace folder); null = no folder open. */
  checkoutRoot(): string | null;
  /** Machine-local kbengine.engineRoot setting value (override face). */
  localEngineRootSetting(): string;
  listPersonalProfiles(): ProjectProfile[];
  createProfile(input: ProjectProfileInput): Promise<ProjectProfile>;
  /** Shared file content; null = not present. */
  readSharedFile(): string | null;
  writeSharedFile(content: string): Promise<void>;
  /** UI face typed as unknown (SchemaImpactCommandDeps convention). */
  showQuickPick(items: Array<{ label: string }>, options: { placeHolder: string }): unknown;
  showInformationMessage(message: string): unknown;
  showWarningMessage(message: string): unknown;
  showErrorMessage(message: string): unknown;
}

/** IDE-CHANGE-005: repo declaration -> local profile of THIS checkout. */
export async function runImportSharedDevProfileCommand(deps: SharedDevProfileCommandDeps): Promise<void> {
  const root = deps.checkoutRoot();
  if (!root) {
    deps.showInformationMessage(l10nText('Shared dev profiles need an open workspace folder'));
    return;
  }
  const content = deps.readSharedFile();
  if (content === null) {
    deps.showInformationMessage(
      l10nText('No shared dev-profile declaration in this repo ({file})', { file: SHARED_DEV_PROFILES_RELATIVE_PATH })
    );
    return;
  }
  const parsed = parseSharedDevProfiles(content);
  if (parsed.kind === 'unparsable') {
    deps.showErrorMessage(
      l10nText('Shared dev-profile file is unreadable ({file}): {reason}', {
        file: SHARED_DEV_PROFILES_RELATIVE_PATH,
        reason: parsed.reason
      })
    );
    return;
  }
  if (parsed.parsed.profiles.length === 0) {
    deps.showWarningMessage(
      l10nText('Shared dev-profile file has no importable profile ({file})', { file: SHARED_DEV_PROFILES_RELATIVE_PATH })
    );
    return;
  }
  const resolvedByName = new Map(
    parsed.parsed.profiles.map(declaration => [
      declaration,
      resolveSharedDevProfileAt(declaration, root)
    ])
  );
  const picked = (await deps.showQuickPick(
    parsed.parsed.profiles.map(declaration => ({
      label: declaration.displayName,
      description: resolvedByName.get(declaration)?.assetsRoot ?? '',
      declaration
    })),
    { placeHolder: l10nText('Pick the shared dev profile to import (paths resolve against this checkout)') }
  )) as { label: string; declaration: SharedDevProfileDeclaration } | undefined;
  if (!picked) {
    return;
  }
  const resolved = resolvedByName.get(picked.declaration);
  if (!resolved) {
    return;
  }
  const engineRoot = applyLocalEngineOverride(resolved.engineRoot, deps.localEngineRootSetting());
  const created = await deps.createProfile({
    displayName: picked.declaration.displayName,
    assetsRoot: resolved.assetsRoot,
    engineRoot,
    interpreterPath: resolved.interpreterPath,
    interpreterSource: resolved.interpreterPath ? 'shared-declaration' : 'missing'
  });
  deps.showInformationMessage(
    l10nText('Imported shared profile {name} as a local profile ({id}); engine root: {engine}', {
      name: created.displayName,
      id: created.id,
      engine: engineRoot.length > 0 ? engineRoot : l10nText('unset')
    })
  );
}

/** IDE-CHANGE-006: personal profile -> shared file, non-sensitive whitelist only. */
export async function runShareDevProfileCommand(deps: SharedDevProfileCommandDeps): Promise<void> {
  const root = deps.checkoutRoot();
  if (!root) {
    deps.showInformationMessage(l10nText('Shared dev profiles need an open workspace folder'));
    return;
  }
  const profiles = deps.listPersonalProfiles();
  if (profiles.length === 0) {
    deps.showInformationMessage(l10nText('No personal dev profile to share'));
    return;
  }
  const picked = (await deps.showQuickPick(
    profiles.map(profile => ({ label: profile.displayName, description: profile.id, profile })),
    { placeHolder: l10nText('Pick the personal dev profile to share (non-sensitive fields only)') }
  )) as { label: string; profile: ProjectProfile } | undefined;
  if (!picked) {
    return;
  }
  // Whitelist build, field by field: the hot-reload channel config (the
  // credential-bearing face) enters only as a boolean, never as data.
  const outcome = toShareableDeclaration(
    {
      displayName: picked.profile.displayName,
      assetsRoot: picked.profile.assetsRoot,
      engineRoot: picked.profile.engineRoot,
      interpreterPath: picked.profile.interpreterPath,
      hasHotReloadConfig: picked.profile.hotReload !== undefined
    },
    root
  );
  if (outcome.kind === 'unshareable') {
    deps.showErrorMessage(
      l10nText('Profile not shareable: {reason}', { reason: outcome.reason })
    );
    return;
  }
  const declaration: SharedDevProfileDeclaration = outcome.declaration;
  const merged = mergeSharedDevProfileEntry(deps.readSharedFile(), declaration);
  if (merged.kind === 'unparsable') {
    deps.showErrorMessage(
      l10nText('Existing shared dev-profile file is unreadable ({file}): {reason}', {
        file: SHARED_DEV_PROFILES_RELATIVE_PATH,
        reason: merged.reason
      })
    );
    return;
  }
  await deps.writeSharedFile(merged.json);
  const droppedNote = outcome.dropped.length > 0
    ? ` ${outcome.dropped.join(' ')}`
    : '';
  deps.showInformationMessage(
    l10nText('Shared profile written to {file} ({mode}); credentials keep coming from your local profile.{dropped}', {
      file: SHARED_DEV_PROFILES_RELATIVE_PATH,
      mode: merged.replaced
        ? l10nText('replaced entry of the same name')
        : l10nText('new entry'),
      dropped: droppedNote
    })
  );
}
