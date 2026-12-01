/**
 * Default deployment profile (user order 2026-11-10 "create a default one", closed out): when there
 * are zero profiles, the hot-reload channel switch / configuration face no longer blocks people --
 * a default profile is created and activated automatically. The seed takes the workspace discovery
 * chain: assetsRoot = selected root / configuration / auto-discovery (resolveAssetsRootForWorkspace,
 * honestly empty string when undecidable), engineRoot = identifyProjectLayout decision (empty
 * string when undecidable; short-circuited without calling when assetsRoot is empty --
 * firstExistingPath joins a relative path onto an empty base and would misprobe with the process
 * cwd), interpreter resolved per profile interpreter (missing is honestly recorded). When any
 * profile already exists nothing is created (returns null, leaving it to the existing
 * "select/activate" flow -- auto-creation only covers the true blank of "not a single one", it
 * never decides for the user between multiple profiles). A successful creation is activated
 * immediately (via setActiveProfile, persist + exactly one switch event; channel lights and other
 * subscribers refresh on their own).
 */

import { ProjectProfileStore, type ProjectProfile } from './projectProfiles';
import { identifyProjectLayout } from './projectImport';
import { resolveProfileInterpreter } from './profileInterpreter';
import { resolveAssetsRootForWorkspace } from './scanRoots';

export interface EnsureDefaultDeploymentProfileDeps {
  readonly store: ProjectProfileStore;
  /** Activation face: injected wrapper around setActiveProfile(memento, id) */
  readonly activateProfile: (profileId: string) => Promise<string | null>;
  /** Current workspace root; when null (no folder) the seed honestly falls empty (assetsRoot/engineRoot='') */
  readonly workspaceRoot: string | null;
  /** Default resolveAssetsRootForWorkspace (discovery chain: selected root -> configuration -> auto-discovery) */
  readonly resolveAssetsRoot?: (workspaceRoot: string) => string;
  /** Default identifyProjectLayout (engineRoot decision) */
  readonly identifyLayout?: (assetsRoot: string) => { engineRoot?: string | null };
  /** Default resolveProfileInterpreter */
  readonly resolveInterpreter?: (workspaceRoot?: string) => {
    interpreterPath: string | null;
    interpreterSource: string;
  };
}

/**
 * When there are zero profiles, create and activate a default profile and return the new record; when
 * profiles already exist return null (nothing created). Creation/activation is honest throughout:
 * undecidable fields land as empty string / missing, nothing is invented.
 */
export async function ensureDefaultDeploymentProfile(
  deps: EnsureDefaultDeploymentProfileDeps
): Promise<ProjectProfile | null> {
  if (deps.store.list().length > 0) {
    return null;
  }
  const assetsRoot = deps.workspaceRoot
    ? (deps.resolveAssetsRoot ?? resolveAssetsRootForWorkspace)(deps.workspaceRoot)
    : '';
  // short-circuit when assetsRoot is empty: joining onto an empty base yields a relative path and would misprobe with cwd (see header)
  const identification = assetsRoot
    ? (deps.identifyLayout ?? identifyProjectLayout)(assetsRoot)
    : null;
  const interpreter = (deps.resolveInterpreter ?? resolveProfileInterpreter)(
    deps.workspaceRoot ?? undefined
  );
  const profile = await deps.store.create({
    displayName: 'default',
    assetsRoot,
    engineRoot: identification?.engineRoot ?? '',
    interpreterPath: interpreter.interpreterPath,
    interpreterSource: interpreter.interpreterSource
  });
  await deps.activateProfile(profile.id);
  return profile;
}
