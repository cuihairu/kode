/**
 * Active profile selection (IDE-PRJ-010): the active face of the project model. The
 * selection is persisted by stable ID (workspaceState key kbengine.activeProfileId.v1)
 * -- the display name is only a mutable field, so renaming does not lose the selection;
 * every real switch (new ID != old ID) fires exactly one event, re-selecting the same
 * entry does not count as a switch and fires nothing; unknown IDs are rejected (nothing
 * persisted, no event); the read path resolves by ID through the store, and honestly
 * returns null when the record for the selection has been deleted (a stale selection is
 * never disguised as valid).
 */

import * as vscode from 'vscode';
import { l10nText } from './nlsRuntime';
import { ProjectProfileStore, type ProjectProfile } from './projectProfiles';

export const ACTIVE_PROFILE_STATE_KEY = 'kbengine.activeProfileId.v1';

const activeProfileChangeEmitter = new vscode.EventEmitter<string>();

/** Subscribe to active profile switches (exactly once per real switch, payload is the new stable ID) */
export const onDidChangeActiveProfile = activeProfileChangeEmitter.event;

/** Real switch count (IDE-PRJ-013): long-running interaction faces such as generation preview use it to detect selection changes while open */
let activeProfileSwitchCountValue = 0;

/** Current real switch count (re-selecting the same entry / rejected writes are not counted) */
export function activeProfileSwitchCount(): number {
  return activeProfileSwitchCountValue;
}

/** Stable ID of the current selection (minimal wiring without workspaceState: no selection) */
export function readActiveProfileId(memento?: vscode.Memento): string | null {
  if (!memento) {
    return null;
  }
  const value = memento.get<string>(ACTIVE_PROFILE_STATE_KEY);
  return typeof value === 'string' && value ? value : null;
}

/** Resolve the current active profile by stable ID; honestly null when the record was deleted / nothing selected */
export function resolveActiveProfile(memento?: vscode.Memento): ProjectProfile | null {
  const id = readActiveProfileId(memento);
  if (!id) {
    return null;
  }
  return new ProjectProfileStore(memento).get(id);
}

/**
 * Write the selection: unknown ID returns null (nothing persisted, no event); new ID == old ID
 * is not a switch (return directly, no event); a real switch persists first, then fires exactly
 * one event.
 */
export async function setActiveProfile(
  memento: vscode.Memento | undefined,
  profileId: string
): Promise<string | null> {
  const store = new ProjectProfileStore(memento);
  if (!store.get(profileId)) {
    return null;
  }
  const previous = readActiveProfileId(memento);
  if (previous === profileId) {
    return profileId;
  }
  if (memento) {
    await memento.update(ACTIVE_PROFILE_STATE_KEY, profileId);
  }
  activeProfileSwitchCountValue += 1;
  activeProfileChangeEmitter.fire(profileId);
  return profileId;
}

/**
 * Selection command body: a QuickPick lists every profile (display name + stable ID each in
 * their place), picking one goes through setActiveProfile (persist + switch event); Esc writes
 * nothing. When there are no profiles, say so honestly and skip the picker without nagging.
 */
export async function selectActiveProfile(context: {
  workspaceState?: vscode.Memento;
}): Promise<void> {
  const store = new ProjectProfileStore(context.workspaceState);
  const profiles = store.list();
  if (profiles.length === 0) {
    await vscode.window.showInformationMessage(
      l10nText('No project profiles to choose from; import or create a project first')
    );
    return;
  }
  const picked = await vscode.window.showQuickPick(
    profiles.map(profile => ({
      label: profile.displayName,
      description: profile.id,
      profile
    })),
    { placeHolder: l10nText('Pick the active project profile (remembered by stable ID; renames do not matter)') }
  );
  if (!picked) {
    return;
  }
  const activeId = await setActiveProfile(context.workspaceState, picked.profile.id);
  if (activeId) {
    await vscode.window.showInformationMessage(
      l10nText('Active profile: {label} ({id})', { label: picked.label, id: activeId })
    );
  }
}
