import type {
  EntityTypeStubEntry,
  EntityTypeStubLineMap
} from '../entityTypeStubs';
import type {
  PythonTypeStubEntry,
  PythonTypeStubLineMap
} from '../pythonTypeStubs';

export interface GeneratedSourceLocation {
  origin: string;
  line: number;
  /** Source file family: a types.xml custom type declaration, or a .def entity declaration (RUST-160 discriminator face) */
  sourceKind: 'types.xml' | 'def';
  /** Carries the property name on an entity-face hit (so the lens can resolve the jump target per-property via defFile) */
  propertyName?: string;
}

/**
 * KR-AUD-78: map the source by the real lines of the generated document — the
 * python-side line map comes from buildPythonTypeStubLineMap (recorded at
 * render time), no more hard-coded line 0/2, and the same-name key overwrite
 * problem disappears with it.
 */
export function resolvePythonTypeStubSource(
  entries: readonly PythonTypeStubEntry[],
  lineMap: PythonTypeStubLineMap | null,
  documentLine: number
): GeneratedSourceLocation | null {
  if (!lineMap) {
    return null;
  }
  for (const entry of entries) {
    const declaredLine = lineMap.entryLines.get(entry.name);
    if (declaredLine === documentLine && entry.sourceLine !== null && entry.sourceLine !== undefined) {
      return { origin: entry.name, line: entry.sourceLine, sourceKind: 'types.xml' };
    }
    if (entry.kind !== 'class') {
      continue;
    }
    const propertyLines = lineMap.propertyLines.get(entry.name);
    if (!propertyLines) {
      continue;
    }
    for (const property of entry.properties) {
      if (propertyLines[property.name] !== documentLine) {
        continue;
      }
      const sourceLine = entry.propertySourceLines?.[property.name];
      if (sourceLine !== null && sourceLine !== undefined) {
        return { origin: entry.name, line: sourceLine, sourceKind: 'types.xml' };
      }
    }
  }
  return null;
}

export function resolveEntityTypeStubSource(
  entries: readonly EntityTypeStubEntry[],
  lineMap: EntityTypeStubLineMap | null,
  documentLine: number
): GeneratedSourceLocation | null {
  if (!lineMap) {
    return null;
  }
  for (const entry of entries) {
    const propertyLines = lineMap.propertyLines.get(entry.entity);
    if (!propertyLines) {
      continue;
    }
    for (const property of entry.properties) {
      if (propertyLines[property.name] !== documentLine) {
        continue;
      }
      return property.customTypeLine !== undefined
        ? { origin: entry.entity, line: property.customTypeLine, sourceKind: 'types.xml', propertyName: property.name }
        : { origin: entry.entity, line: property.sourceLine, sourceKind: 'def', propertyName: property.name };
    }
  }
  return null;
}
