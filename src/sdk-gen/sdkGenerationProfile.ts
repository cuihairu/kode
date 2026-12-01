/**
 * SDK generation bound to the target profile (IDE-SDK-003): the input faces of SDK generation (the
 * entity registration manifest and the type data) are all taken from the selected profile root --
 * registration order = the registration order in that root's entities.xml (parsing reuses
 * definitionWorkspace.getRegisteredEntities, including the section and first-entry-retained
 * criteria), type source = that root's types.xml; same-named entities from other roots never
 * override the selected root (rejected one by one, named), and entities unique to other roots are
 * not mixed into the registration either. IO is fully injected; wiring lives in extension.ts.
 */

/** Single entity registration: name + registration order in the selected root's entities.xml (0-based) */
export interface EntityRegistration {
  name: string;
  order: number;
}

export interface SdkGenerationBinding {
  /** Registration manifest: only from the selected root, in entities.xml registration order */
  registrations: EntityRegistration[];
  /** Raw text of the selected root's types.xml; null = that root lacks types.xml (honest, no guessing) */
  typesXml: string | null;
  /** Entity names in other roots that collide with the selected root (rejected, not overridden, named one by one); lexicographic order */
  skippedSameNameFromOtherRoots: string[];
}

export interface SdkGenerationProfileDeps {
  /** Registration order of the selected root's entities.xml (wiring = getRegisteredEntities, missing file = []) */
  listRegistrations(profileRoot: string): Array<{ name: string }>;
  /** Read the raw text of the selected root's types.xml; null = missing */
  readTypesXml(profileRoot: string): string | null;
  /** Entity names registered by other roots (used for same-name override detection) */
  listOtherRootEntityNames(profileRoot: string): string[];
}

export function bindSdkGenerationToProfile(
  profileRoot: string,
  deps: SdkGenerationProfileDeps
): SdkGenerationBinding {
  const registrations: EntityRegistration[] = deps
    .listRegistrations(profileRoot)
    .map((registration, order) => ({ name: registration.name, order }));
  const registeredNames = new Set(registrations.map(reg => reg.name));
  const skippedSameNameFromOtherRoots = [
    ...new Set(deps.listOtherRootEntityNames(profileRoot))
  ]
    .filter(name => registeredNames.has(name))
    .sort((a, b) => a.localeCompare(b));
  return {
    registrations,
    typesXml: deps.readTypesXml(profileRoot),
    skippedSameNameFromOtherRoots
  };
}
